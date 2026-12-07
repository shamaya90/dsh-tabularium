/**
 * v0.7 隔离区管理：列表、排序、坏目录、dryRun、确认词、目标冲突、越界、还原回位、批次清理。
 * 全部在 %TEMP% 的假 home 里跑（fixture-apply.mjs），跑完删干净，不碰真实目录。
 */

import test from 'node:test'
import assert from 'node:assert/strict'
import { existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'

import { makeApplyFixture } from './fixture-apply.mjs'
import { applyArchive, stampSecond } from '../lib/archive/apply.js'
import { listQuarantine, restoreQuarantine } from '../lib/archive/quarantine.js'
import { resolveConfig } from '../lib/config.js'
import { createTools } from '../lib/index.js'

const NOW1 = new Date(2026, 11, 6, 20, 15, 0).getTime()
const NOW2 = new Date(2026, 11, 6, 21, 30, 0).getTime()
const S1 = stampSecond(NOW1)
const S2 = stampSecond(NOW2)

const created = []
function fixture() {
  const fx = makeApplyFixture()
  created.push(fx)
  return fx
}
function cfgOf(fx) {
  return resolveConfig({ root: fx.root, sessionsRoot: fx.sessionsRoot, projcacheRoot: fx.projcacheRoot })
}
function move(fx, ids, now) {
  const r = applyArchive({
    root: fx.root, cfg: cfgOf(fx), sessionsRoot: fx.sessionsRoot, projcacheRoot: fx.projcacheRoot,
    keepSessionId: fx.ids.keep, sessionIds: ids, confirm: '删除', now,
  })
  if (!r.ok) throw new Error('夹具搬进隔离区失败：' + r.note)
  return r
}
/** 两批：S1 = main，S2 = child + empty */
function twoBatches() {
  const fx = fixture()
  move(fx, [fx.ids.main], NOW1)
  move(fx, [fx.ids.child, fx.ids.empty], NOW2)
  return fx
}
function restore(fx, stamp, sessionId, extra = {}) {
  return restoreQuarantine(fx.root, cfgOf(fx), {
    stamp, sessionId,
    sessionsRoot: fx.sessionsRoot, projcacheRoot: fx.projcacheRoot,
    ...extra,
  })
}

test.after(() => created.forEach((fx) => fx.cleanup()))

test('列表：按批次倒序，每批给 id / 大小 / 文件数', () => {
  const fx = twoBatches()
  const batches = listQuarantine(fx.root)
  assert.equal(batches.length, 2)
  assert.deepEqual(batches.map((b) => b.stamp), [S2, S1], '晚的批次在前')
  assert.equal(batches[1].dir, join(fx.root, '_quarantine', S1))
  assert.deepEqual(batches[1].sessions.map((s) => s.id), [fx.ids.main])
  const s = batches[1].sessions[0]
  assert.equal(s.dir, join(fx.root, '_quarantine', S1, fx.ids.main))
  assert.ok(s.bytes > 0, '大小要算出来：' + s.bytes)
  assert.equal(s.files, 2, '日志 + projcache 两个文件')
  assert.equal(s.projcache, true)
  assert.deepEqual(batches[0].sessions.map((x) => x.id).sort(), [fx.ids.child, fx.ids.empty].sort())
  assert.ok(batches[0].bytes > batches[1].bytes)
  assert.equal(batches[0].files, 4)
})

test('列表：坏批次名 / 空批次 / 杂物跳过，不抛', () => {
  const fx = twoBatches()
  const base = join(fx.root, '_quarantine')
  writeFileSync(join(base, 'README.txt'), '手写的杂物', 'utf8')
  mkdirSync(join(base, 'not-a-stamp', fx.ids.main), { recursive: true })
  writeFileSync(join(base, 'not-a-stamp', fx.ids.main, 'x.log'), 'x', 'utf8')
  mkdirSync(join(base, '20261207-000000'), { recursive: true })
  mkdirSync(join(base, '20261207-010101', 'not a session id'), { recursive: true })
  writeFileSync(join(base, '20261207-010101', 'not a session id', 'x.log'), 'x', 'utf8')
  const batches = listQuarantine(fx.root)
  assert.deepEqual(batches.map((b) => b.stamp), [S2, S1])
})

test('列表：没有隔离区时返回空数组', () => {
  const fx = fixture()
  assert.deepEqual(listQuarantine(fx.root), [])
  assert.deepEqual(listQuarantine(''), [])
})

test('dryRun：confirm 留空只算不动，动作清单齐全', () => {
  const fx = twoBatches()
  const src = join(fx.root, '_quarantine', S1, fx.ids.main)
  const r = restore(fx, S1, fx.ids.main, { confirm: '' })
  assert.equal(r.ok, true)
  assert.equal(r.dryRun, true)
  assert.equal(r.summary.movedDirs, 1)
  assert.equal(r.summary.failed, 0)
  assert.equal(r.targetDir, join(fx.sessionsRoot, fx.ids.main))
  assert.ok(existsSync(join(src, 'session.v4.jsonl.zstd')), '预演不能搬走隔离区里的日志')
  assert.equal(existsSync(join(fx.sessionsRoot, fx.ids.main)), false, '预演不能建目标目录')
  assert.equal(existsSync(fx.projcachePath(fx.ids.main)), false, '预演不能还原 projcache')
  const kinds = r.actions.map((a) => a.kind)
  for (const k of ['session-restore', 'projcache-restore', 'rmdir']) assert.ok(kinds.includes(k), '清单里要有 ' + k)
  assert.match(r.note, /只算不动/)
})

test('confirm 不对：拒绝，什么都不动', () => {
  const fx = twoBatches()
  const src = join(fx.root, '_quarantine', S1, fx.ids.main)
  for (const bad of ['恢复吧', 'restore', 'true', 'DEL']) {
    const r = restore(fx, S1, fx.ids.main, { confirm: bad })
    assert.equal(r.ok, false, '应当拒绝：' + bad)
    assert.equal(r.dryRun, true, bad)
    assert.match(r.note, /「恢复」/, bad)
  }
  assert.ok(existsSync(join(src, 'session.v4.jsonl.zstd')))
  assert.equal(existsSync(join(fx.sessionsRoot, fx.ids.main)), false)
  assert.equal(existsSync(fx.projcachePath(fx.ids.main)), false)
  assert.ok(existsSync(join(fx.root, '_quarantine', S1)))
})

test('目标已存在：拒绝覆盖（会话目录 / projcache 都算）', () => {
  const fx = twoBatches()
  const target = join(fx.sessionsRoot, fx.ids.main)
  mkdirSync(target, { recursive: true })
  writeFileSync(join(target, '占位.txt'), 'keep me', 'utf8')
  const r = restore(fx, S1, fx.ids.main, { confirm: '恢复' })
  assert.equal(r.ok, false)
  assert.match(r.note, /已存在/)
  assert.equal(readFileSync(join(target, '占位.txt'), 'utf8'), 'keep me', '目标目录不能被覆盖')
  assert.ok(existsSync(join(fx.root, '_quarantine', S1, fx.ids.main, 'session.v4.jsonl.zstd')), '隔离区里的还在')

  const fx2 = twoBatches()
  writeFileSync(join(fx2.projcacheRoot, fx2.ids.child + '.json'), '{"占位":true}', 'utf8')
  const r2 = restore(fx2, S2, fx2.ids.child, { confirm: '恢复' })
  assert.equal(r2.ok, false)
  assert.match(r2.note, /已存在/)
  assert.equal(readFileSync(join(fx2.projcacheRoot, fx2.ids.child + '.json'), 'utf8'), '{"占位":true}')
  assert.ok(existsSync(join(fx2.root, '_quarantine', S2, fx2.ids.child, 'session.v4.jsonl.zstd')))
})

test('越界 sessionId / stamp：拒绝，不动任何东西', () => {
  const fx = twoBatches()
  for (const bad of ['../evil', 'session-ok/../x', 'a\\b', '..', '', 'a b', 'C:/Windows/x']) {
    const r = restore(fx, S1, bad, { confirm: '恢复' })
    assert.equal(r.ok, false, '应当拒绝 sessionId：' + JSON.stringify(bad))
    assert.equal(r.actions.length, 0, '拒绝时不该有动作：' + JSON.stringify(bad))
  }
  for (const bad of ['../' + S1, S1 + '/../../x', '2026-12-06', '', '20261206_201500']) {
    const r = restore(fx, bad, fx.ids.main, { confirm: '恢复' })
    assert.equal(r.ok, false, '应当拒绝 stamp：' + JSON.stringify(bad))
    assert.equal(r.actions.length, 0)
  }
  assert.ok(existsSync(join(fx.root, '_quarantine', S1, fx.ids.main, 'session.v4.jsonl.zstd')))
  assert.equal(existsSync(join(fx.sessionsRoot, fx.ids.main)), false)
})

test('还原：会话目录与 projcache 都回位，日志逐字节不变', () => {
  const fx = twoBatches()
  const r = restore(fx, S1, fx.ids.main, { confirm: '恢复' })
  assert.equal(r.ok, true, r.note)
  assert.equal(r.dryRun, false)
  assert.equal(r.summary.movedDirs, 1)
  assert.equal(r.summary.movedProjcache, 1)
  assert.equal(r.summary.failed, 0)
  assert.deepEqual(
    readFileSync(join(fx.sessionsRoot, fx.ids.main, 'session.v4.jsonl.zstd')),
    fx.original.logs[fx.ids.main],
    '日志字节不能变',
  )
  assert.equal(existsSync(join(fx.sessionsRoot, fx.ids.main, fx.ids.main + '.json')), false, 'projcache 应该搬出会话目录')
  assert.equal(JSON.parse(readFileSync(fx.projcachePath(fx.ids.main), 'utf8')).version, 7)
  assert.equal(existsSync(join(fx.root, '_quarantine', S1, fx.ids.main)), false)
  assert.ok(r.actions.every((a) => a.ok), JSON.stringify(r.actions))
})

test('还原后批次目录清空；别的批次和 _quarantine 跟着状态走', () => {
  const fx = twoBatches()
  const r1 = restore(fx, S1, fx.ids.main, { confirm: '恢复' })
  assert.equal(r1.ok, true)
  assert.equal(existsSync(join(fx.root, '_quarantine', S1)), false, 'S1 空了要清掉')
  assert.equal(existsSync(join(fx.root, '_quarantine', S2)), true, 'S2 还有两个会话，留着')
  assert.equal(r1.summary.removedDirs, 1)

  const r2 = restore(fx, S2, fx.ids.child, { confirm: '恢复' })
  assert.equal(r2.ok, true)
  assert.equal(existsSync(join(fx.root, '_quarantine', S2)), true, '还剩一个，批次留着')
  assert.equal(r2.summary.removedDirs, 0)

  const r3 = restore(fx, S2, fx.ids.empty, { confirm: '恢复' })
  assert.equal(r3.ok, true)
  assert.equal(existsSync(join(fx.root, '_quarantine')), false, '全空连 _quarantine 一起清掉')
  assert.equal(r3.summary.removedDirs, 2)

  for (const id of [fx.ids.main, fx.ids.child, fx.ids.empty]) {
    assert.deepEqual(
      readFileSync(join(fx.sessionsRoot, id, 'session.v4.jsonl.zstd')),
      fx.original.logs[id],
      id + ' 的日志要完好回位',
    )
  }
})

test('还原没有 projcache 的会话也能成功', () => {
  const fx = fixture()
  const stamp = '20261208-000000'
  const dir = join(fx.root, '_quarantine', stamp, 'session-manual-9e9e9e')
  mkdirSync(dir, { recursive: true })
  writeFileSync(join(dir, 'session.v4.jsonl.zstd'), 'fake-log-bytes', 'utf8')
  const list = listQuarantine(fx.root)
  assert.equal(list.length, 1)
  assert.equal(list[0].sessions[0].projcache, false)
  const r = restore(fx, stamp, 'session-manual-9e9e9e', { confirm: '恢复' })
  assert.equal(r.ok, true, r.note)
  assert.equal(r.summary.movedProjcache, 0)
  assert.equal(readFileSync(join(fx.sessionsRoot, 'session-manual-9e9e9e', 'session.v4.jsonl.zstd'), 'utf8'), 'fake-log-bytes')
  assert.equal(existsSync(join(fx.root, '_quarantine')), false)
})

test('工具：17 个，隔离区 / 恢复 / 冲突 / 自动整理状态工具 schema 的 additionalProperties 是布尔', () => {
  const fx = fixture()
  const tools = createTools(fx.root, cfgOf(fx))
  assert.equal(tools.length, 17)
  const names = tools.map((t) => t.name)
  for (const n of ['mem_quarantine_list', 'mem_quarantine_restore', 'mem_auto_tidy_status']) assert.ok(names.includes(n), n)
  assert.equal(new Set(names).size, names.length, '工具名不能重复')

  const walk = (node, path) => {
    if (!node || typeof node !== 'object') return
    if (Array.isArray(node)) { node.forEach((n, i) => walk(n, path + '[' + i + ']')); return }
    for (const [k, v] of Object.entries(node)) {
      if (k === 'additionalProperties') assert.equal(typeof v, 'boolean', path + '.additionalProperties 必须是布尔')
      else walk(v, path + '.' + k)
    }
  }
  for (const t of tools) {
    assert.ok(t.output && t.output.schema, t.name + ' 要有 output.schema')
    assert.equal(t.output.schema.additionalProperties, false, t.name + '.additionalProperties')
    walk(t.output.schema, t.name)
  }
})

test('工具 execute：列表给文本；还原要「恢复」才动', async () => {
  const fx = twoBatches()
  const byName = new Map(createTools(fx.root, cfgOf(fx)).map((t) => [t.name, t]))

  const list = await byName.get('mem_quarantine_list').execute({}, {})
  assert.equal(list.ok, true)
  assert.equal(list.totalBatches, 2)
  assert.equal(list.totalSessions, 3)
  assert.match(list.text, new RegExp(S1))
  assert.match(list.text, new RegExp(S2))
  assert.ok(list.batches.every((b) => b.sessions.length > 0))

  const dry = await byName.get('mem_quarantine_restore').execute({ stamp: S1, sessionId: fx.ids.main, confirm: '' }, {})
  assert.equal(dry.dryRun, true)
  assert.ok(existsSync(join(fx.root, '_quarantine', S1, fx.ids.main, 'session.v4.jsonl.zstd')), '预演不能动')

  const bad = await byName.get('mem_quarantine_restore').execute({ stamp: S1, sessionId: fx.ids.main, confirm: '删' }, {})
  assert.equal(bad.ok, false)
  assert.ok(existsSync(join(fx.root, '_quarantine', S1, fx.ids.main, 'session.v4.jsonl.zstd')))

  const run = await byName.get('mem_quarantine_restore').execute({ stamp: S1, sessionId: fx.ids.main, confirm: '恢复' }, {})
  assert.equal(run.ok, true)
  assert.equal(run.dryRun, false)
  assert.ok(existsSync(join(fx.sessionsRoot, fx.ids.main, 'session.v4.jsonl.zstd')))
  assert.ok(existsSync(fx.projcachePath(fx.ids.main)))
})
