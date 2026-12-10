/**
 * v2.4.0：归档后自动校验（行数 vs 事件、md 大小随事件数缩放），不通过就抛错、不动原会话；
 * apply 的归档前置检查只拦"有内容、不是子代理"的会话。
 * 全部在 %TEMP% 里跑。
 */

import { test } from 'node:test'
import assert from 'node:assert/strict'
import {
  existsSync, mkdtempSync, mkdirSync, readFileSync, readdirSync, rmSync, statSync, writeFileSync,
} from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { zstdCompressSync } from 'node:zlib'

import { archiveSession, verifyArchive, minMdBytes } from '../lib/archive/archive.js'
import { applyArchive, archiveNeedOf } from '../lib/archive/apply.js'
import { makeArchiveFixture, makeLog, sessionEvent, turnStart, userEvent, assistantEvent } from './fixture-archive.mjs'
import { makeApplyFixture, MAIN, CHILD, KEEP } from './fixture-apply.mjs'
import { resolveConfig } from '../lib/config.js'

const created = []
test.after(() => created.forEach((fx) => { try { fx.cleanup() } catch { /* 算了 */ } }))

const SLUG = '--C-fake-ws--'

/** 手搓一份日志：events 是合法事件，garbage 是几行不是 JSON 的脏行 */
function makeMessyLog(events, garbage) {
  const lines = [...events.map((e) => JSON.stringify(e)), ...garbage]
  return zstdCompressSync(Buffer.from(lines.join('\n') + '\n', 'utf8'))
}

/** 一个最小会话夹具：sessionsRoot/slug/<id>/session.v4.jsonl.zstd（可选 projcache） */
function makeSession(id, log, proj = null) {
  const base = mkdtempSync(join(tmpdir(), 'tabu-v24-verify-'))
  const root = join(base, 'memory')
  const sessionsRoot = join(base, 'sessions')
  const projcacheRoot = join(base, 'projcache')
  mkdirSync(join(root, '原文'), { recursive: true })
  mkdirSync(join(sessionsRoot, SLUG, id), { recursive: true })
  const logPath = join(sessionsRoot, SLUG, id, 'session.v4.jsonl.zstd')
  writeFileSync(logPath, log)
  if (proj) {
    mkdirSync(projcacheRoot, { recursive: true })
    writeFileSync(join(projcacheRoot, id + '.json'), JSON.stringify(proj), 'utf8')
  }
  const fx = {
    root,
    sessionsRoot,
    projcacheRoot,
    sessionDir: join(sessionsRoot, SLUG, id),
    logPath,
    cleanup: () => rmSync(base, { recursive: true, force: true }),
  }
  created.push(fx)
  return fx
}

/** projcache：title + turns（可选 parentSession） */
function proj(title, turns, parentSession = '') {
  const record = {
    identity: { formatVersion: 4, createdAt: 1796516510000, cwd: 'C:\\fake\\ws' },
    rows: {
      title: { ver: 1, seq: 1, val: title },
      sessionStats: { ver: 1, seq: 1, val: { turns } },
    },
  }
  if (parentSession) record.identity.parentSession = parentSession
  return { version: 7, record }
}

const cfgOf = (fx) => resolveConfig({ root: fx.root, sessionsRoot: fx.sessionsRoot, projcacheRoot: fx.projcacheRoot })

/** applyArchive 的参数（keep 用一个不存在的合法 id，免得把被测会话自己保下来） */
function applyArgs(fx, ids) {
  return {
    root: fx.root,
    cfg: cfgOf(fx),
    sessionsRoot: fx.sessionsRoot,
    projcacheRoot: fx.projcacheRoot,
    keepSessionIds: ['session-keep-000000'],
    sessionIds: ids,
    confirm: '删除',
  }
}

/** 老归档的假 jsonl：够宽检（> 1024 字节）就行 */
function legacyFiles(root, short) {
  const base = '2026-12-06_老归档_' + short
  const lines = ['{"type":"session"}']
  for (let i = 0; i < 40; i += 1) lines.push('{"type":"user/message","seq":' + i + ',"text":"老归档内容"}')
  writeFileSync(join(root, '原文', base + '.jsonl'), lines.join('\n') + '\n', 'utf8')
  writeFileSync(join(root, '原文', base + '.md'), '# 老归档转写\n\n' + short + '\n', 'utf8')
}

/** 一段只有 4 个事件的小会话：md 只有两三百字节，但完整合法 */
function smallSessionLog(id, text = '很小的一问') {
  return makeLog([
    sessionEvent(id),
    turnStart(1),
    userEvent(1, text),
    assistantEvent(1, '很小的一答'),
  ], 2)
}

test('匹配时：归档成功并返回 verified === true', () => {
  const fx = makeArchiveFixture()
  const r = archiveSession(fx.root, cfgOf(fx), { sessionId: fx.ids.main, confirm: true })
  assert.equal(r.ok, true)
  assert.equal(r.verified, true)
  assert.equal(r.jsonlLines, r.events)
  const jsonl = r.files.find((f) => f.kind === '原文 jsonl')
  const md = r.files.find((f) => f.kind === '原文 md')
  assert.ok(existsSync(jsonl.path))
  assert.ok(statSync(md.path).size >= minMdBytes(r.events), String(statSync(md.path).size))
})

test('小会话（4 事件、md 只有两三百字节）不再被当成半成品', () => {
  const id = 'session-small-7a7a7a'
  const fx = makeSession(id, smallSessionLog(id), proj('小会话', 1))
  const r = archiveSession(fx.root, cfgOf(fx), { sessionId: id, confirm: true })
  assert.equal(r.ok, true)
  assert.equal(r.verified, true)
  const md = r.files.find((f) => f.kind === '原文 md')
  const bytes = statSync(md.path).size
  assert.ok(bytes < 1024, '这条本来就是小会话，md 只有 ' + bytes + ' 字节')
  assert.ok(bytes >= minMdBytes(r.events), '但要不低于 minMdBytes(' + r.events + ') = ' + minMdBytes(r.events))
})

test('行数比事件多 > 1：抛错，消息带 id / 事件 / 实际行数，原目录还在、半成品留着', () => {
  const id = 'session-badlines-9f9f9f'
  const events = [
    sessionEvent(id),
    turnStart(1),
    userEvent(1, '这一问只有四件事'),
    assistantEvent(1, '答完了。'),
  ]
  const log = makeMessyLog(events, ['not json 1', 'not json 2', 'not json 3', 'not json 4', 'not json 5', 'not json 6'])
  const fx = makeSession(id, log, proj('脏行会话', 1))
  const before = readFileSync(fx.logPath)

  let err = null
  try {
    archiveSession(fx.root, cfgOf(fx), { sessionId: id, confirm: true })
  } catch (e) {
    err = e
  }
  assert.ok(err, '应当抛错')
  assert.match(err.message, /归档不完整，已保留原会话/)
  assert.ok(err.message.includes(id), err.message)
  assert.match(err.message, /事件 4/)
  assert.match(err.message, /实际 10 行/)
  // 原会话一个字节都不能动
  assert.ok(existsSync(fx.sessionDir))
  assert.deepEqual(readFileSync(fx.logPath), before)
  // 半成品留着排查：原文里已经写出了 jsonl
  const made = readdirSync(join(fx.root, '原文'))
  assert.ok(made.some((n) => n.endsWith('.jsonl')), made.join(','))
})

test('行数差 1 算正常：差异 > 1 才抛', () => {
  const dir = mkdtempSync(join(tmpdir(), 'tabu-v24-md-'))
  const md = join(dir, 'ok.md')
  // 3573 事件 → 阈值 28584 字节，md 得够长才轮得到看行数
  writeFileSync(md, 'x'.repeat(30000), 'utf8')
  try {
    const r = verifyArchive({ sessionId: 's1', events: 3573, jsonlLines: 3574, jsonlPath: 'x.jsonl', mdPath: md })
    assert.equal(r.verified, true)
    assert.equal(r.minMd, 28584)
    assert.throws(
      () => verifyArchive({ sessionId: 's1', events: 3573, jsonlLines: 3575, jsonlPath: 'x.jsonl', mdPath: md }),
      /归档不完整，已保留原会话：s1（事件 3573，原文 jsonl 实际 3575 行）/,
    )
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
})

test('md 阈值随事件数线性缩放、不封顶，错误里打印实际阈值', () => {
  assert.equal(minMdBytes(0), 64)
  assert.equal(minMdBytes(1), 64)
  assert.equal(minMdBytes(4), 64)
  assert.equal(minMdBytes(12), 96)
  assert.equal(minMdBytes(100), 800)
  assert.equal(minMdBytes(3573), 28584)
  // 不封顶：长会话的截断不能被 1 KB 放过去
  assert.equal(minMdBytes(5960), 47680)

  const dir = mkdtempSync(join(tmpdir(), 'tabu-v24-scale-'))
  const md = join(dir, '273.md')
  writeFileSync(md, 'x'.repeat(273), 'utf8')
  try {
    // 4 个事件 → 门槛 64（下限），273 字符合格
    assert.equal(verifyArchive({ sessionId: 's', events: 4, jsonlLines: 4, jsonlPath: 'x', mdPath: md }).verified, true)
    // 35 个事件 → 门槛 280，273 不够
    assert.throws(
      () => verifyArchive({ sessionId: 's', events: 35, jsonlLines: 35, jsonlPath: 'x', mdPath: md }),
      /只有 273 字节（阈值 280 字节/,
    )
    // 5960 事件的真实长会话：阈值 47680，1 KB 的 md 直接判半成品
    assert.throws(
      () => verifyArchive({ sessionId: 's', events: 5960, jsonlLines: 5960, jsonlPath: 'x', mdPath: md }),
      /阈值 47680 字节/,
    )
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
})

test('md 转写不存在：抛错说清楚，不删任何东西', () => {
  const dir = mkdtempSync(join(tmpdir(), 'tabu-v24-nomd-'))
  try {
    assert.throws(
      () => verifyArchive({ sessionId: 's2', events: 4, jsonlLines: 4, jsonlPath: 'x', mdPath: join(dir, 'nope.md') }),
      /md 转写不存在（阈值 64 字节/,
    )
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
})

test('archiveNeedOf：要有归档件的只有「有轮数、不是子代理 / 空会话」', () => {
  const contentId = 'session-need-aa0001'
  const subId = 'session-need-bb0002'
  const emptyId = 'session-need-cc0003'
  const zeroId = 'session-need-dd0004'

  const fxContent = makeSession(contentId, smallSessionLog(contentId), proj('正常主线会话', 3))
  const content = archiveNeedOf({
    id: contentId, dir: fxContent.sessionDir, log: fxContent.logPath,
    bytes: statSync(fxContent.logPath).size, projcacheRoot: fxContent.projcacheRoot,
  })
  assert.deepEqual(content, { need: true, kind: 'content', turns: 3, turnsKnown: true })

  // 子代理：projcache 里带 parentSession，哪怕有轮数也不要求归档件
  const fxSub = makeSession(subId, smallSessionLog(subId), proj('某个子代理', 3, contentId))
  const sub = archiveNeedOf({
    id: subId, dir: fxSub.sessionDir, log: fxSub.logPath,
    bytes: statSync(fxSub.logPath).size, projcacheRoot: fxSub.projcacheRoot,
  })
  assert.equal(sub.need, false)
  assert.equal(sub.kind, 'subagent')

  // 空会话：只有启动事件，没内容
  const fxEmpty = makeSession(emptyId, makeLog([
    sessionEvent(emptyId),
    { type: 'permission/preset', seq: 0, data: { preset: 'danger-full-access' } },
  ], 1), proj('', 1))
  const empty = archiveNeedOf({
    id: emptyId, dir: fxEmpty.sessionDir, log: fxEmpty.logPath,
    bytes: statSync(fxEmpty.logPath).size, projcacheRoot: fxEmpty.projcacheRoot,
  })
  assert.equal(empty.need, false)
  assert.equal(empty.kind, 'empty')

  // 有内容但 projcache 说 0 轮：不要求（规则是 turns > 0 才要）
  const fxZero = makeSession(zeroId, smallSessionLog(zeroId), proj('零轮的会话', 0))
  const zero = archiveNeedOf({
    id: zeroId, dir: fxZero.sessionDir, log: fxZero.logPath,
    bytes: statSync(fxZero.logPath).size, projcacheRoot: fxZero.projcacheRoot,
  })
  assert.equal(zero.need, false)
  assert.equal(zero.turns, 0)
  assert.equal(zero.turnsKnown, true)

  // 轮数未知（projcache 缺失）：保守按"需要归档"处理，不豁免
  const unknownId = 'session-need-ee0005'
  const fxUnknown = makeSession(unknownId, smallSessionLog(unknownId), null)
  const unknown = archiveNeedOf({
    id: unknownId, dir: fxUnknown.sessionDir, log: fxUnknown.logPath,
    bytes: statSync(fxUnknown.logPath).size, projcacheRoot: fxUnknown.projcacheRoot,
  })
  assert.equal(unknown.need, true, '轮数读不到时不能默认豁免')
  assert.equal(unknown.turnsKnown, false)
  assert.equal(unknown.kind, 'content')
})

test('apply 前置检查：只拦有内容的会话，子代理照常移动', () => {
  const fx = makeApplyFixture()
  created.push(fx)
  // 把主线（有内容）和子代理的归档件都拿掉
  rmSync(join(fx.root, '原文', '2026-12-06_假归档_' + MAIN.slice(-6) + '.jsonl'))
  rmSync(join(fx.root, '原文', '2026-12-06_假归档_' + CHILD.slice(-6) + '.jsonl'))

  const args = {
    root: fx.root,
    cfg: resolveConfig({ root: fx.root, sessionsRoot: fx.sessionsRoot, projcacheRoot: fx.projcacheRoot }),
    sessionsRoot: fx.sessionsRoot,
    projcacheRoot: fx.projcacheRoot,
    keepSessionIds: [KEEP],
    confirm: '删除',
  }

  // 1) 主线缺归档件 + 子代理豁免 → 整次拒绝，消息把两种都数出来
  const blocked = applyArchive({ ...args, sessionIds: [MAIN, CHILD] })
  assert.equal(blocked.ok, false)
  assert.match(blocked.note, /其中 1 个是有内容的会话/)
  assert.match(blocked.note, /1 个是空会话 \/ 子代理（不受此限）/)
  assert.match(blocked.note, /mem_archive_session/)
  assert.equal(blocked.summary.movedDirs, 0)
  assert.ok(existsSync(fx.sessionDir(MAIN)), '会话目录必须还在原地')
  assert.ok(existsSync(fx.sessionDir(CHILD)), '子代理也没动（整次拒绝）')

  // 2) 只动子代理：不受归档件限制，照常进隔离区
  const moved = applyArchive({ ...args, sessionIds: [CHILD] })
  assert.equal(moved.ok, true, moved.note && moved.note.slice(0, 160))
  assert.equal(moved.summary.movedDirs, 1)
  assert.equal(existsSync(fx.sessionDir(CHILD)), false)
  assert.ok(existsSync(fx.sessionDir(MAIN)))
})
test('apply：manifest 里 verified=true 的归档直接放行', () => {
  const id = 'session-verified-aa1111'
  const fx = makeSession(id, smallSessionLog(id), proj('已自检的会话', 1))
  const ar = archiveSession(fx.root, cfgOf(fx), { sessionId: id, confirm: true })
  assert.equal(ar.verified, true)
  const manifestName = readdirSync(join(fx.root, '.work')).find((n) => n.startsWith('manifest-'))
  const entry = JSON.parse(readFileSync(join(fx.root, '.work', manifestName), 'utf8')).entries.find((e) => e.sessionId === id)
  assert.equal(entry.verified, true, '自检过了，清单里要记 verified:true')

  const r = applyArchive(applyArgs(fx, [id]))
  assert.equal(r.ok, true, r.note && r.note.slice(0, 200))
  assert.equal(r.summary.movedDirs, 1)
  assert.equal(existsSync(fx.sessionDir), false)
  assert.equal(r.note.includes('没做过自检'), false, '自检过的不该出现宽检提示')
})

test('apply：自检失败的半成品（清单 verified=false、md 太小）→ 拒绝，原会话不动', () => {
  const id = 'session-half-cc3333'
  // 61 个事件但正文全空：行数对得上，md 只有页头两三百字节 → 自检挂
  // （用空 user/message 是为了不被 classifySession 判成"空会话"而豁免）
  const events = [sessionEvent(id)]
  for (let i = 0; i < 60; i += 1) events.push({ type: 'user/message', seq: i, data: { content: [], source: { kind: 'user' } } })
  const fx = makeSession(id, makeLog(events, 2), proj('半成品会话', 1))

  let err = null
  try {
    archiveSession(fx.root, cfgOf(fx), { sessionId: id, confirm: true })
  } catch (e) {
    err = e
  }
  assert.ok(err, '归档应当抛错')
  assert.match(err.message, /md 转写/)

  // 半成品 jsonl 留着，清单里记的是 verified:false
  const manifestName = readdirSync(join(fx.root, '.work')).find((n) => n.startsWith('manifest-'))
  const entry = JSON.parse(readFileSync(join(fx.root, '.work', manifestName), 'utf8')).entries.find((e) => e.sessionId === id)
  assert.equal(entry.verified, false)
  assert.ok(existsSync(join(fx.root, entry.files.jsonl)), '半成品 jsonl 按设计要留着')

  const r = applyArchive(applyArgs(fx, [id]))
  assert.equal(r.ok, false)
  assert.match(r.note, /归档不合格/)
  assert.match(r.note, /归档自检没过/)
  assert.equal(r.actions.length, 0)
  assert.ok(existsSync(fx.sessionDir), '原会话目录不能动')
})

test('apply：老归档（清单里没这个会话）宽检放行，note 注明没做过自检', () => {
  const id = 'session-legacy-bb2222'
  const fx = makeSession(id, smallSessionLog(id), proj('老归档会话', 1))
  legacyFiles(fx.root, id.slice(-6))

  const r = applyArchive(applyArgs(fx, [id]))
  assert.equal(r.ok, true, r.note && r.note.slice(0, 200))
  assert.match(r.note, /没做过自检/)
  assert.equal(r.summary.movedDirs, 1)
  assert.equal(existsSync(fx.sessionDir), false)
})

test('apply：老归档宽检不过（jsonl 太小）→ 拒绝', () => {
  const id = 'session-legacy-dd4444'
  const fx = makeSession(id, smallSessionLog(id), proj('老归档小文件', 1))
  const base = '2026-12-06_老归档_' + id.slice(-6)
  writeFileSync(join(fx.root, '原文', base + '.jsonl'), '{"type":"session"}\n', 'utf8')
  writeFileSync(join(fx.root, '原文', base + '.md'), '# 老转写\n', 'utf8')

  const r = applyArchive(applyArgs(fx, [id]))
  assert.equal(r.ok, false)
  assert.match(r.note, /原文 jsonl 只有 19 字节/)
  assert.ok(existsSync(fx.sessionDir))
})

test('apply：清单说自检过了、文件却没了 → 也拒绝', () => {
  const id = 'session-gone-ee5555'
  const fx = makeSession(id, smallSessionLog(id), proj('文件丢了', 1))
  const ar = archiveSession(fx.root, cfgOf(fx), { sessionId: id, confirm: true })
  assert.equal(ar.verified, true)
  rmSync(ar.files.find((f) => f.kind === '原文 jsonl').path)

  const r = applyArchive(applyArgs(fx, [id]))
  assert.equal(r.ok, false)
  assert.match(r.note, /清单说自检过了，但原文 jsonl 找不到了/)
  assert.ok(existsSync(fx.sessionDir))
})

test('apply：已自检的归档只剩部分内容或缺少转写时，保留原会话', () => {
  const id = 'session-incomplete-aa5555'
  const fx = makeSession(id, smallSessionLog(id), proj('归档产物不完整', 1))
  const archive = () => archiveSession(fx.root, cfgOf(fx), { sessionId: id, confirm: true })
  const raw = archive().files.find((f) => f.kind === '原文 jsonl').path
  writeFileSync(raw, '{"type":"session"}\n', 'utf8')
  const truncated = applyArchive(applyArgs(fx, [id]))
  assert.equal(truncated.ok, false)
  assert.match(truncated.note, /原文 jsonl 字节数与自检时不一致/)
  assert.ok(existsSync(fx.sessionDir))

  const transcript = archive().files.find((f) => f.kind === '原文 md').path
  rmSync(transcript)
  const missing = applyArchive(applyArgs(fx, [id]))
  assert.equal(missing.ok, false)
  assert.match(missing.note, /原文 md 找不到了/)
  assert.ok(existsSync(fx.sessionDir))
})
