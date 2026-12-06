import test from 'node:test'
import assert from 'node:assert/strict'
import { existsSync, readFileSync, readdirSync, statSync } from 'node:fs'
import { join } from 'node:path'

import { makeArchiveFixture, makeLog } from './fixture-archive.mjs'
import { decodeAll, frameBounds, iterateLines } from '../lib/archive/zstd.js'
import { buildPlan, writePlan, archivePlan } from '../lib/archive/plan.js'
import { archiveSession, validSessionId } from '../lib/archive/archive.js'
import { lp } from '../lib/archive/longpath.js'
import { countSession, writeDigest } from '../lib/archive/transcript.js'
import { readArchive } from '../lib/retrieve/read.js'
import { search } from '../lib/retrieve/search.js'
import { resolveConfig } from '../lib/config.js'

const fx = makeArchiveFixture()
const cfg = resolveConfig({ root: fx.root, sessionsRoot: fx.sessionsRoot, projcacheRoot: fx.projcacheRoot })
test.after(() => fx.cleanup())

const sessionDir = (id) => join(fx.sessionsRoot, fx.slug, id)
const logOf = (id) => join(sessionDir(id), 'session.v4.jsonl.zstd')
const byId = (plan) => Object.fromEntries(plan.sessions.map((s) => [s.id, s]))

test('多帧解码：两帧样本按顺序拼回，帧边界与 checksum 位都对', () => {
  const log = makeLog([{ a: 1 }, { b: 2 }, { c: 3 }], 2)
  const bounds = frameBounds(log)
  assert.equal(bounds.length, 2)
  assert.equal(bounds[0].start, 0)
  assert.equal(bounds[1].end, log.length)
  assert.notEqual(log[bounds[1].start + 4] & 4, 0, '第二帧要带 checksum 位')

  const { data, frames, skipped } = decodeAll(log)
  assert.equal(frames, 2)
  assert.equal(skipped, 0)
  const rows = data.toString('utf8').trim().split('\n').map((l) => JSON.parse(l))
  assert.deepEqual(rows, [{ a: 1 }, { b: 2 }, { c: 3 }])
})

test('空会话判定：<1 KB 且 0 条对话事件（启动事件不算）', () => {
  const plan = buildPlan({ root: fx.root, cfg, sessionsRoot: fx.sessionsRoot, keepSessionId: fx.ids.main })
  const s = byId(plan)[fx.ids.empty]
  assert.equal(s.class, '空会话')
  assert.match(s.reason, /0 条对话事件/)
  assert.equal(s.turns, 0)
  assert.ok(s.bytes < 1024)
})

test('子代理识别：projcache 的 parentSession 与 header 的 parentSession 都认', () => {
  const plan = buildPlan({ root: fx.root, cfg, sessionsRoot: fx.sessionsRoot, keepSessionId: fx.ids.main })
  const rows = byId(plan)
  assert.equal(rows[fx.ids.child].class, '子代理')
  assert.match(rows[fx.ids.child].reason, /projcache parentSession=/)
  assert.equal(rows[fx.ids.headerChild].class, '子代理')
  assert.match(rows[fx.ids.headerChild].reason, /日志 parentSession=/)
  assert.equal(rows[fx.ids.main].class, '保留')
  assert.equal(rows[fx.ids.main2].class, '主线')
  assert.equal(plan.counts.total, 5)
  assert.equal(plan.counts.subagent, 2)
})

test('计划清单：keepSessionId 永不列入删除，JSON 落 .work，原目录一个不少', () => {
  const before = readdirSync(join(fx.sessionsRoot, fx.slug)).sort()
  const r = archivePlan(fx.root, cfg, { sessionsRoot: fx.sessionsRoot, keepSessionId: fx.ids.main })
  assert.equal(r.plan.note, '这一版只给清单，不删任何东西。')
  assert.equal(r.plan.keepSessionId, fx.ids.main)
  assert.ok(r.planPath.includes(join('.work', 'plan-')))
  assert.ok(existsSync(r.planPath))
  const j = JSON.parse(readFileSync(r.planPath, 'utf8'))
  assert.equal(j.note, '这一版只给清单，不删任何东西。')
  assert.equal(j.counts.keep, 1)
  assert.equal(j.sessions.find((s) => s.id === fx.ids.main).reason, '勾选的保留会话')
  assert.equal(readdirSync(join(fx.sessionsRoot, fx.slug)).sort().join(','), before.join(','))
  assert.ok(r.text.includes('这一版只给清单，不删任何东西'))
  assert.ok(r.text.includes('分类'))
})

test('archive 不传 confirm 被拒，非法 id 被拒', () => {
  const no = archiveSession(fx.root, cfg, { sessionId: fx.ids.main })
  assert.equal(no.ok, false)
  assert.match(no.note, /confirm/)
  assert.equal(validSessionId('../evil'), false)
  assert.equal(validSessionId('session-ok_1'), true)
  const evil = archiveSession(fx.root, cfg, { sessionId: '../evil', confirm: true })
  assert.equal(evil.ok, false)
  assert.match(evil.note, /不合法/)
})

test('归档产物：原文 jsonl 无损、md 工具输出截 800 字并标原长度', () => {
  const r = archiveSession(fx.root, cfg, { sessionId: fx.ids.main, confirm: true })
  assert.equal(r.ok, true)
  assert.equal(r.turns, 2)
  assert.equal(r.events, 9)

  const jsonl = r.files.find((f) => f.kind === '原文 jsonl')
  const md = r.files.find((f) => f.kind === '原文 md')
  const digest = r.files.find((f) => f.kind === 'digest')
  for (const f of [jsonl, md, digest]) assert.ok(existsSync(f.path), f.path)

  const decoded = decodeAll(readFileSync(logOf(fx.ids.main))).data
  assert.ok(readFileSync(jsonl.path).equals(decoded), 'jsonl 必须和逐帧解压结果逐字节一致')

  const text = readFileSync(md.path, 'utf8')
  assert.ok(text.includes('**用户**（user）'))
  assert.ok(text.includes('主线第一问：海豚是什么'))
  assert.ok(text.includes('工具输出 2000 字符'))
  assert.ok(text.includes('原文 2000 字符'))
  const repeats = text.split('工具输出').length - 1
  assert.ok(repeats <= 201, '800 字上限，实际重复 ' + repeats + ' 次')
  assert.ok(text.indexOf('## 第 1 轮') < text.indexOf('## 第 2 轮'), '轮次顺序不能乱')
  assert.ok(statSync(digest.path).size <= cfg.digestBudget)

  for (const f of [jsonl, md, digest]) {
    const buf = readFileSync(f.path)
    assert.notEqual(buf[0], 0xef, '不能有 UTF-8 BOM：' + f.kind)
  }
  assert.notEqual(readFileSync(r.files.find((f) => f.kind === 'manifest').path)[0], 0xef)

  if (process.platform === 'win32') {
    assert.ok(lp('D:\\a').startsWith('\\\\?\\'), '长路径前缀')
    assert.equal(lp(lp('D:\\a')), lp('D:\\a'), '前缀不能叠两次')
  } else {
    assert.equal(lp('D:\\a'), 'D:\\a', '非 Windows 不加前缀')
  }
})

test('manifest：字段齐全、按 sessionId 幂等合并', () => {
  const child = archiveSession(fx.root, cfg, { sessionId: fx.ids.child, confirm: true })
  assert.equal(child.ok, true)
  const file = child.files.find((f) => f.kind === 'manifest').path
  const first = JSON.parse(readFileSync(file, 'utf8'))
  assert.equal(first.version, 1)
  assert.match(first.date, /^\d{4}-\d{2}-\d{2}$/)
  const e = first.entries.find((x) => x.sessionId === fx.ids.child)
  assert.ok(e)
  assert.equal(e.shortId, '000002')
  assert.equal(e.title, '子代理：查资料')
  assert.equal(e.turns, 1)
  assert.equal(e.events, 4)
  assert.equal(e.jsonlLines, 4)
  assert.ok(e.logBytes > 0)
  assert.ok(e.files.jsonl.endsWith('.jsonl'))
  assert.ok(e.files.md.endsWith('.md'))
  assert.ok(e.files.digest.endsWith('.digest.md'))
  assert.ok(e.bytes.jsonl > 0 && e.bytes.md > 0 && e.bytes.digest > 0)
  assert.match(e.archivedAt, /^\d{4}-\d{2}-\d{2}T/)

  archiveSession(fx.root, cfg, { sessionId: fx.ids.child, confirm: true })
  const second = JSON.parse(readFileSync(file, 'utf8'))
  assert.equal(second.entries.filter((x) => x.sessionId === fx.ids.child).length, 1, '同一会话不能重复记账')
})

test('digest 预算：超过上限会停笔并留说明', () => {
  const logPath = logOf(fx.ids.main)
  const stats = countSession(logPath)
  const out = join(fx.root, '.work', 'tiny.digest.md')
  const r = writeDigest(logPath, out, {
    id: fx.ids.main, shortId: '000003', title: '主线会话', cwd: '', createdAtText: '',
    bytes: statSync(logPath).size, stats,
  }, 500)
  assert.ok(r.bytes <= 500, '实际 ' + r.bytes)
  assert.equal(r.truncated, true)
  const text = readFileSync(out, 'utf8')
  assert.ok(text.includes('上限'))
})

test('mem_read：session 别名 + 预算截断 + offset 续读', () => {
  const short = fx.ids.main.slice(-6)
  const r = readArchive(fx.root, { file: 'session:' + short, budget: 100 })
  assert.equal(r.ok, true)
  assert.match(r.file, /^原文\/.+\.md$/)
  assert.equal(r.truncated, true)
  assert.ok(r.lineEnd >= 1)
  assert.ok(r.nextOffset > 1)
  assert.ok(r.text.includes('第 1–'))

  const next = readArchive(fx.root, { file: r.file, offset: r.nextOffset, budget: 500 })
  assert.equal(next.ok, true)
  assert.equal(next.lineStart, r.nextOffset)

  const dir = readArchive(fx.root, { file: '摘要' })
  assert.equal(dir.ok, true)
  assert.ok(dir.text.includes('个文件'))
})

test('mem_read：路径越界与越界访问都被拒', () => {
  const up = readArchive(fx.root, { file: '../evil.md' })
  assert.equal(up.ok, false)
  assert.match(up.text, /越界|不读/)

  // 跨平台的真越界：绝对路径落在记忆根外面（Windows 上盘符不同，POSIX 上从 / 起）
  const outside = readArchive(fx.root, { file: join(fx.root, '..', 'outside.md') })
  assert.equal(outside.ok, false)
  assert.match(outside.text, /越界|不读/)

  // Windows 盘符样例只在 Windows 上有意义：在 POSIX 上它只是个带冒号的文件名
  if (process.platform === 'win32') {
    const abs = readArchive(fx.root, { file: 'C:\\Windows\\win.ini' })
    assert.equal(abs.ok, false)
    assert.match(abs.text, /越界|不读/)
  }

  const nonArchive = readArchive(fx.root, { file: '记忆库/记忆.jsonl' })
  assert.equal(nonArchive.ok, false)
  assert.match(nonArchive.text, /只读/)
})

test('mem_search：summary 单独可搜，默认 all 里排在文档之后', () => {
  const only = search({ root: fx.root, q: '海豚', scope: 'summary' })
  assert.ok(only.hits.length >= 1)
  assert.ok(only.hits.every((h) => h.kind === 'summary'))
  assert.equal(only.hits[0].source, '摘要/2026-12-05_起始1.6_666aa3.md')

  const all = search({ root: fx.root, q: '记忆', budget: 8000 })
  const lastDoc = all.hits.map((h) => h.kind).lastIndexOf('doc')
  const firstSummary = all.hits.findIndex((h) => h.kind === 'summary')
  assert.ok(lastDoc >= 0, '应该有文档命中')
  assert.ok(firstSummary > lastDoc, '摘要要排在文档之后：doc=' + lastDoc + ' summary=' + firstSummary)
})

test('归档和计划都不删会话目录', () => {
  const dirs = readdirSync(join(fx.sessionsRoot, fx.slug)).filter((n) => n.startsWith('session-') || n.includes('-')).sort()
  assert.ok(dirs.includes(fx.ids.main))
  assert.ok(dirs.includes(fx.ids.child))
  assert.ok(dirs.includes(fx.ids.empty))
  for (const id of [fx.ids.main, fx.ids.child, fx.ids.empty]) {
    assert.ok(existsSync(logOf(id)), id + ' 的日志还在')
  }
})
