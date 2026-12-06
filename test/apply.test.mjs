import test from 'node:test'
import assert from 'node:assert/strict'
import { existsSync, mkdirSync, readFileSync, readdirSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'

import { makeApplyFixture } from './fixture-apply.mjs'
import { applyArchive, stampSecond } from '../lib/archive/apply.js'
import { resolveConfig } from '../lib/config.js'

const NOW = new Date(2026, 11, 6, 20, 15, 0).getTime()
const STAMP = stampSecond(NOW)
const QDIR = (fx) => join(fx.root, '_quarantine', STAMP)
const created = []
function fixture() {
  const fx = makeApplyFixture()
  created.push(fx)
  return fx
}
function cfgOf(fx) {
  return resolveConfig({ root: fx.root, sessionsRoot: fx.sessionsRoot, projcacheRoot: fx.projcacheRoot })
}
function run(fx, over = {}) {
  return applyArchive({
    root: fx.root,
    cfg: cfgOf(fx),
    sessionsRoot: fx.sessionsRoot,
    projcacheRoot: fx.projcacheRoot,
    keepSessionId: fx.ids.keep,
    sessionIds: [fx.ids.main, fx.ids.child],
    confirm: '删除',
    now: NOW,
    ...over,
  })
}
function snapshot(fx) {
  return {
    sessions: readdirSync(join(fx.sessionsRoot, fx.slug)).sort(),
    projcache: readdirSync(fx.projcacheRoot).sort(),
    ws: readFileSync(fx.paths.workspace, 'utf8'),
    sch: readFileSync(fx.paths.schedule, 'utf8'),
    bili: readFileSync(fx.paths.bili, 'utf8'),
    feiyu: readFileSync(fx.paths.feiyu, 'utf8'),
    speak: readFileSync(fx.paths.speak, 'utf8'),
    tts: readFileSync(fx.paths.tts, 'utf8'),
    patch: readFileSync(fx.paths.patch, 'utf8'),
    quarantine: existsSync(join(fx.root, '_quarantine')),
  }
}

// 一次真执行，多个用例共享（顺序断言，不互相依赖状态）
const fxRun = fixture()
const runResult = run(fxRun)

test.after(() => created.forEach((fx) => fx.cleanup()))

test('dryRun：confirm 不是「删除」时只算不动，清单齐全', () => {
  const fx = fixture()
  const before = snapshot(fx)
  const r = applyArchive({
    root: fx.root, cfg: cfgOf(fx), sessionsRoot: fx.sessionsRoot, projcacheRoot: fx.projcacheRoot,
    keepSessionId: fx.ids.keep, sessionIds: [fx.ids.main, fx.ids.child], confirm: '', now: NOW,
  })
  assert.equal(r.ok, true)
  assert.equal(r.dryRun, true)
  assert.equal(r.summary.movedDirs, 2)
  assert.equal(r.summary.movedProjcache, 2)
  assert.equal(r.summary.failed, 0)
  assert.equal(r.quarantineDir, join(fx.root, '_quarantine', '20261206-201500'))
  assert.deepEqual(snapshot(fx), { ...before, quarantine: false })
  assert.equal(existsSync(join(fx.root, '_quarantine')), false, '预演不能建隔离区')
  const kinds = r.actions.map((a) => a.kind)
  for (const k of ['session-move', 'projcache-move', 'workspace', 'schedule', 'config']) {
    assert.ok(kinds.includes(k), '清单里要有 ' + k)
  }
  assert.ok(r.actions.filter((a) => a.kind === 'session-move').every((a) => a.ok))
  assert.ok(r.actions.some((a) => a.kind === 'workspace' && a.detail.includes('会移除')), 'workspace 要写清会移除几个')
  assert.ok(r.actions.some((a) => a.kind === 'schedule' && a.detail.includes('keepSessionId')))
  assert.match(r.note, /只算不动/)
  assert.match(r.note, /还没执行/)
})

test('confirm 不对：拒绝整次操作，什么都不动', () => {
  const fx = fixture()
  const before = snapshot(fx)
  for (const bad of ['delete', '删除吧', 'true', 'DEL']) {
    const r = run(fx, { confirm: bad })
    assert.equal(r.ok, false, bad)
    assert.match(r.note, /「删除」/, bad)
    assert.equal(r.actions.length, 0)
    assert.equal(r.summary.movedDirs, 0)
  }
  assert.deepEqual(snapshot(fx), before)
  assert.ok(existsSync(fx.sessionDir(fx.ids.main)))
})

test('keep 混进 sessionIds：整次拒绝，keep 的目录和引用都还在', () => {
  const fx = fixture()
  const r = run(fx, { sessionIds: [fx.ids.main, fx.ids.keep] })
  assert.equal(r.ok, false)
  assert.match(r.note, /保留会话/)
  assert.equal(r.actions.length, 0)
  assert.ok(existsSync(fx.sessionDir(fx.ids.keep)))
  assert.ok(existsSync(fx.sessionDir(fx.ids.main)))
  assert.ok(readFileSync(fx.paths.workspace, 'utf8').includes(fx.ids.keep))
})

test('越界 / 不合法 sessionId：逐个拒绝', () => {
  const fx = fixture()
  for (const bad of ['../evil', 'session-ok/../x', 'a/b', '..', '', 'a b', 'C:/Windows/x']) {
    const r = run(fx, { sessionIds: [bad] })
    assert.equal(r.ok, false, '应当拒绝：' + JSON.stringify(bad))
    assert.match(r.note, /不合法/, '应当说明不合法：' + JSON.stringify(bad))
  }
  assert.ok(existsSync(fx.sessionDir(fx.ids.main)))
})

test('执行：会话目录整体进隔离区，不是被删，内容逐字节还在', () => {
  assert.equal(runResult.ok, true)
  assert.equal(runResult.dryRun, false)
  assert.equal(runResult.summary.movedDirs, 2)
  assert.equal(runResult.summary.movedProjcache, 2)
  assert.equal(runResult.summary.failed, 0)
  assert.equal(existsSync(join(fxRun.sessionsRoot, fxRun.slug, fxRun.ids.main)), false)
  assert.equal(existsSync(join(fxRun.sessionsRoot, fxRun.slug, fxRun.ids.child)), false)
  for (const id of [fxRun.ids.main, fxRun.ids.child]) {
    const moved = join(QDIR(fxRun), id, 'session.v4.jsonl.zstd')
    assert.ok(existsSync(moved), '隔离区里要有 ' + id)
    assert.deepEqual(readFileSync(moved), fxRun.original.logs[id], id + ' 的日志字节不能变')
  }
  assert.ok(existsSync(fxRun.sessionDir(fxRun.ids.keep)), 'keep 目录必须还在')
  assert.ok(existsSync(fxRun.sessionDir(fxRun.ids.empty)), '没点名的会话不动')
  assert.deepEqual(readdirSync(QDIR(fxRun)).sort(), [fxRun.ids.child, fxRun.ids.main].sort())
})

test('projcache 也进隔离区同名目录，不是直接抹', () => {
  for (const id of [fxRun.ids.main, fxRun.ids.child]) {
    assert.equal(existsSync(fxRun.projcachePath(id)), false, id + ' 的 projcache 应已移走')
    const q = join(QDIR(fxRun), id, id + '.json')
    assert.ok(existsSync(q), '隔离区里要有 ' + q)
    assert.equal(JSON.parse(readFileSync(q, 'utf8')).version, 7)
  }
  assert.ok(existsSync(fxRun.projcachePath(fxRun.ids.keep)), 'keep 的 projcache 不动')
})

test('workspace / schedule / 五个配置：旧 id 被替换，keep 保留', () => {
  const ws = JSON.parse(readFileSync(fxRun.paths.workspace, 'utf8'))
  assert.deepEqual(ws.tables.workspaces['ws-1'].sessionIds, [fxRun.ids.keep, fxRun.ids.empty])
  assert.deepEqual(ws.global.archivedSessionIds, [fxRun.ids.keep])
  assert.deepEqual(ws.global.pinnedSessionIds, [])
  const wsText = JSON.stringify(ws)
  assert.equal(wsText.includes(fxRun.ids.main), false)
  assert.equal(wsText.includes(fxRun.ids.child), false)

  const sch = JSON.parse(readFileSync(fxRun.paths.schedule, 'utf8'))
  const tasks = sch.tables.tasks
  assert.equal(tasks['schedule-a'].target.sessionId, fxRun.ids.keep)
  assert.deepEqual(tasks['schedule-a'].involvedSessionIds, [fxRun.ids.keep])
  assert.equal(tasks['schedule-c'].target.sessionId, fxRun.ids.keep)
  assert.deepEqual(tasks['schedule-c'].involvedSessionIds, [fxRun.ids.keep])
  assert.equal(tasks['schedule-d'].target.sessionId, fxRun.ids.keep)
  assert.deepEqual(tasks['schedule-d'].involvedSessionIds, [fxRun.ids.keep, 'session-other'])
  assert.equal(tasks['schedule-b'].target.sessionId, fxRun.ids.keep, '本来就指向 keep 的不变')
  const schText = readFileSync(fxRun.paths.schedule, 'utf8')
  for (const id of [fxRun.ids.main, fxRun.ids.child]) assert.equal(schText.includes(id), false)

  for (const p of [fxRun.paths.bili, fxRun.paths.feiyu, fxRun.paths.speak, fxRun.paths.tts]) {
    const t = readFileSync(p, 'utf8')
    assert.equal(t.includes(fxRun.ids.main), false, p)
    assert.equal(t.includes(fxRun.ids.child), false, p)
    assert.ok(t.includes(fxRun.ids.keep), p + ' 要改指 keep')
  }
  assert.equal(readFileSync(fxRun.paths.ttsDiag, 'utf8'), fxRun.original.ttsDiag, '没引用的配置原样不动')
  assert.ok(runResult.summary.changedRefs >= 14, '改引用计数：' + runResult.summary.changedRefs)
})

test('备份文件都生成了，且内容是改之前的原样', () => {
  const wsBak = fxRun.paths.workspace + '.bak-delete-' + STAMP
  const schBak = fxRun.paths.schedule + '.bak-' + STAMP
  assert.ok(existsSync(wsBak), wsBak)
  assert.equal(readFileSync(wsBak, 'utf8'), fxRun.original.workspace)
  assert.ok(existsSync(schBak), schBak)
  assert.equal(readFileSync(schBak, 'utf8'), fxRun.original.schedule)
  for (const key of ['bili', 'feiyu', 'speak', 'tts']) {
    const bak = fxRun.paths[key] + '.bak-' + STAMP
    assert.ok(existsSync(bak), bak)
    assert.equal(readFileSync(bak, 'utf8'), fxRun.original[key])
  }
  assert.equal(existsSync(fxRun.paths.ttsDiag + '.bak-' + STAMP), false, '没改就不备份')
  assert.equal(runResult.summary.backups.length, 6)
  for (const b of runResult.summary.backups) assert.ok(existsSync(b), b)
  const head = readFileSync(fxRun.paths.workspace)
  assert.notEqual(head[0], 0xef, 'workspace.json 不能有 BOM')
  assert.notEqual(readFileSync(fxRun.paths.schedule)[0], 0xef, 'schedule.json 不能有 BOM')
})

test('includePatch 默认关：cordis.patch.yml 一个字节都不变', () => {
  assert.equal(readFileSync(fxRun.paths.patch, 'utf8'), fxRun.original.patch)
  assert.equal(runResult.summary.needRestart, false)
  assert.equal(existsSync(fxRun.paths.patch + '.bak-' + STAMP), false)
  assert.ok(!runResult.actions.some((a) => a.kind === 'patch'))
})

test('includePatch=true：patch 改了、备份了、标了需要重启', () => {
  const fx = fixture()
  const r = run(fx, { includePatch: true })
  assert.equal(r.ok, true)
  const text = readFileSync(fx.paths.patch, 'utf8')
  assert.equal(text.includes(fx.ids.main), false)
  assert.ok(text.includes(fx.ids.keep))
  assert.equal(readFileSync(fx.paths.patch + '.bak-' + STAMP, 'utf8'), fx.original.patch)
  assert.equal(r.summary.needRestart, true)
  assert.ok(r.actions.some((a) => a.kind === 'patch' && a.ok))
  assert.match(r.note, /重启/)
})

test('红线：keep 与 关系.md / 日记 / 摘要 / 原文 / 记忆库 都不动', () => {
  for (const key of ['relation', 'diary', 'summary', 'raw', 'memory']) {
    assert.equal(readFileSync(fxRun.paths[key], 'utf8'), fxRun.original[key], key + ' 不能被动')
    assert.equal(existsSync(fxRun.paths[key] + '.bak-delete-' + STAMP), false, key + ' 不该有备份')
  }
  assert.ok(existsSync(fxRun.sessionDir(fxRun.ids.keep)))
  assert.deepEqual(readFileSync(join(fxRun.sessionDir(fxRun.ids.keep), 'session.v4.jsonl.zstd')), fxRun.original.logs[fxRun.ids.keep])
  assert.equal(existsSync(join(fxRun.root, '_quarantine', STAMP, '关系.md')), false)
})

test('隔离区目标已存在：报错不动（不覆盖）', () => {
  const fx = fixture()
  const target = join(fx.root, '_quarantine', STAMP, fx.ids.main)
  mkdirSync(target, { recursive: true })
  writeFileSync(join(target, '占位.txt'), 'x', 'utf8')
  const r = run(fx)
  assert.equal(r.ok, false)
  assert.match(r.note, /目标已存在/)
  assert.ok(existsSync(fx.sessionDir(fx.ids.main)), '会话目录必须还在原地')
  assert.ok(existsSync(fx.projcachePath(fx.ids.main)), 'projcache 必须还在原地')
})
