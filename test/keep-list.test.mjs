/**
 * v0.10.0：保留会话改成数组（keepSessionIds）。
 *
 * 覆盖：设置读写（数组 / 旧单数兼容 / 只写数组）、plan 多个保留都标「保留」、
 * apply 与任一保留冲突整次拒绝、老单数参数仍可用。
 * 全部在 %TEMP% 假 home 里跑。
 */

import { test } from 'node:test'
import assert from 'node:assert/strict'
import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

import { makeApplyFixture, KEEP, MAIN, CHILD } from './fixture-apply.mjs'
import { resolveConfig } from '../lib/config.js'
import { createTools } from '../lib/index.js'
import {
  loadSettings, saveSettings, settingsPath, normalizeSessionIdList,
} from '../lib/archive/settings.js'
import { buildPlan, listSessions } from '../lib/archive/plan.js'
import { applyArchive } from '../lib/archive/apply.js'

const CFG = {
  sessionsRoot: 'C:\\fake\\sessions',
  projcacheRoot: 'C:\\fake\\projcache',
  digestBudget: 204800,
}

const created = []
function fixture() {
  const fx = makeApplyFixture()
  created.push(fx)
  return fx
}
test.after(() => created.forEach((fx) => fx.cleanup()))

function tempRoot() {
  return mkdtempSync(join(tmpdir(), 'tabu-keep-'))
}

// ───────── 设置 ─────────

test('settings：数组 roundtrip，只写 keepSessionIds 不写旧的单数', () => {
  const root = tempRoot()
  const w = saveSettings(root, { keepSessionIds: ['session-a', 'session-b'] }, CFG)
  assert.equal(w.ok, true)
  const s = loadSettings(root, CFG)
  assert.deepEqual(s.keepSessionIds, ['session-a', 'session-b'])
  assert.equal(s.keepSessionId, 'session-a', '派生的主保留会话还在')

  const raw = JSON.parse(readFileSync(settingsPath(root), 'utf8'))
  assert.deepEqual(raw.keepSessionIds, ['session-a', 'session-b'])
  assert.equal(Object.prototype.hasOwnProperty.call(raw, 'keepSessionId'), false, '旧的单数键不再落盘')
  rmSync(root, { recursive: true, force: true })
})

test('settings：旧文件只有 keepSessionId（单数）时并进数组', () => {
  const root = tempRoot()
  writeFileSync(settingsPath(root), JSON.stringify({ keepSessionId: 'session-old' }), 'utf8')
  const s = loadSettings(root, CFG)
  assert.deepEqual(s.keepSessionIds, ['session-old'])
  // 再存一次（不传 keep 键）→ 沿用并只写数组
  saveSettings(root, { digestBudget: 300000 }, CFG)
  const raw = JSON.parse(readFileSync(settingsPath(root), 'utf8'))
  assert.deepEqual(raw.keepSessionIds, ['session-old'])
  assert.equal(Object.prototype.hasOwnProperty.call(raw, 'keepSessionId'), false)
  rmSync(root, { recursive: true, force: true })
})

test('settings：新旧两个键同时存在时合并去重', () => {
  const root = tempRoot()
  writeFileSync(settingsPath(root), JSON.stringify({
    keepSessionIds: ['session-a', 'session-b'],
    keepSessionId: 'session-b',
  }), 'utf8')
  assert.deepEqual(loadSettings(root, CFG).keepSessionIds, ['session-a', 'session-b'])
  rmSync(root, { recursive: true, force: true })
})

test('settings：逗号 / 空白分隔的字符串也认，重复的去重', () => {
  const root = tempRoot()
  const w = saveSettings(root, { keepSessionIds: 'session-a, session-b，session-a session-c' }, CFG)
  assert.equal(w.ok, true)
  assert.deepEqual(loadSettings(root, CFG).keepSessionIds, ['session-a', 'session-b', 'session-c'])
  rmSync(root, { recursive: true, force: true })
})

test('settings：非法 id 整次拒绝，文件不落', () => {
  const root = tempRoot()
  const w = saveSettings(root, { keepSessionIds: ['session-ok', '..\\evil'] }, CFG)
  assert.equal(w.ok, false)
  assert.match(w.note, /不合法|只能有字母/)
  assert.equal(existsSync(settingsPath(root)), false)
  rmSync(root, { recursive: true, force: true })
})

test('normalizeSessionIdList：数组 / 字符串 / 单值 都归一', () => {
  assert.deepEqual(normalizeSessionIdList(['a', 'b', 'a']).ids, ['a', 'b'])
  assert.deepEqual(normalizeSessionIdList('a,b c').ids, ['a', 'b', 'c'])
  assert.deepEqual(normalizeSessionIdList('a').ids, ['a'])
  assert.deepEqual(normalizeSessionIdList('  ').ids, [])
  assert.deepEqual(normalizeSessionIdList(null).ids, [])
  assert.deepEqual(normalizeSessionIdList(['a', 'b c']).bad, ['b c'])
})

// ───────── plan ─────────

test('plan：多个保留会话都标「保留」，counts.keep 跟着数', () => {
  const fx = fixture()
  const cfg = resolveConfig({ root: fx.root, sessionsRoot: fx.sessionsRoot, projcacheRoot: fx.projcacheRoot })
  const plan = buildPlan({ root: fx.root, cfg, sessionsRoot: fx.sessionsRoot, keepSessionIds: [MAIN, CHILD] })
  const byId = Object.fromEntries(plan.sessions.map((s) => [s.id, s]))
  assert.equal(byId[MAIN].class, '保留')
  assert.equal(byId[CHILD].class, '保留')
  assert.equal(byId[KEEP].class, '主线', '没勾的照常分类')
  assert.equal(plan.counts.keep, 2)
  assert.deepEqual(plan.keepSessionIds, [MAIN, CHILD])
})

test('plan 工具：keepSessionIds 数组 / 逗号字符串 / 老单数都认', async () => {
  const fx = fixture()
  const cfg = resolveConfig({ root: fx.root, sessionsRoot: fx.sessionsRoot, projcacheRoot: fx.projcacheRoot })
  const tool = createTools(fx.root, cfg).find((t) => t.name === 'mem_archive_plan')

  const byArray = await tool.execute({ keepSessionIds: [MAIN, CHILD], sessionsRoot: fx.sessionsRoot })
  assert.equal(byArray.ok, true)
  assert.deepEqual(byArray.keepSessionIds, [MAIN, CHILD])
  assert.equal(byArray.sessions.filter((s) => s.class === '保留').length, 2)

  const byString = await tool.execute({ keepSessionId: MAIN + ',' + CHILD, sessionsRoot: fx.sessionsRoot })
  assert.equal(byString.ok, true)
  assert.equal(byString.sessions.filter((s) => s.class === '保留').length, 2)

  const bySingle = await tool.execute({ keepSessionId: MAIN, sessionsRoot: fx.sessionsRoot })
  assert.equal(bySingle.ok, true)
  assert.deepEqual(bySingle.keepSessionIds, [MAIN])

  // v1.0.0：不传保留会话也允许（全都不保留）
  const none = await tool.execute({ sessionsRoot: fx.sessionsRoot })
  assert.equal(none.ok, true)
  assert.deepEqual(none.keepSessionIds, [])
  assert.equal(none.sessions.filter((s) => s.class === '保留').length, 0)
})

test('listSessions：只读清单和 plan 用同一套分类', () => {
  const fx = fixture()
  const cfg = resolveConfig({ root: fx.root, sessionsRoot: fx.sessionsRoot, projcacheRoot: fx.projcacheRoot })
  const r = listSessions({ root: fx.root, cfg, sessionsRoot: fx.sessionsRoot, keepSessionIds: [KEEP] })
  assert.equal(r.sessions.length, 4)
  assert.equal(r.counts.keep, 1)
  assert.equal(existsSync(join(fx.root, '.work')), false, '只读接口不写 .work')
})

// ───────── apply ─────────

test('apply：keepSessionIds 数组，任一保留混进 sessionIds 就整次拒绝', () => {
  const fx = fixture()
  const cfg = resolveConfig({ root: fx.root, sessionsRoot: fx.sessionsRoot, projcacheRoot: fx.projcacheRoot })
  const r = applyArchive({
    root: fx.root, cfg,
    sessionsRoot: fx.sessionsRoot, projcacheRoot: fx.projcacheRoot,
    keepSessionIds: [KEEP, CHILD],
    sessionIds: [MAIN, CHILD],
    confirm: '',
  })
  assert.equal(r.ok, false)
  assert.match(r.note, /混进了保留会话/)
  assert.match(r.note, new RegExp(CHILD))
  assert.deepEqual(r.keepSessionIds, [KEEP, CHILD])
  assert.equal(r.actions.length, 0)
  assert.ok(existsSync(fx.sessionDir(MAIN)))
  assert.ok(existsSync(fx.sessionDir(CHILD)))
})

test('apply：两个保留都不在 sessionIds 里时正常预演', () => {
  const fx = fixture()
  const cfg = resolveConfig({ root: fx.root, sessionsRoot: fx.sessionsRoot, projcacheRoot: fx.projcacheRoot })
  const r = applyArchive({
    root: fx.root, cfg,
    sessionsRoot: fx.sessionsRoot, projcacheRoot: fx.projcacheRoot,
    keepSessionIds: [KEEP, CHILD],
    sessionIds: [MAIN],
    confirm: '',
  })
  assert.equal(r.ok, true)
  assert.equal(r.dryRun, true)
  assert.deepEqual(r.keepSessionIds, [KEEP, CHILD])
  assert.equal(r.keepSessionId, KEEP, '主保留会话是数组第一个')
})

test('apply：老的单数 keepSessionId 仍可用', () => {
  const fx = fixture()
  const cfg = resolveConfig({ root: fx.root, sessionsRoot: fx.sessionsRoot, projcacheRoot: fx.projcacheRoot })
  const r = applyArchive({
    root: fx.root, cfg,
    sessionsRoot: fx.sessionsRoot, projcacheRoot: fx.projcacheRoot,
    keepSessionId: KEEP,
    sessionIds: [MAIN],
    confirm: '',
  })
  assert.equal(r.ok, true)
  assert.equal(r.keepSessionId, KEEP)
  assert.deepEqual(r.keepSessionIds, [KEEP])
})

test('apply 工具：显式 keepSessionIds 数组覆盖设置里的', async () => {
  const fx = fixture()
  const cfg = resolveConfig({ root: fx.root, sessionsRoot: fx.sessionsRoot, projcacheRoot: fx.projcacheRoot })
  saveSettings(fx.root, { keepSessionIds: [MAIN] }, cfg)
  const tool = createTools(fx.root, cfg).find((t) => t.name === 'mem_archive_apply')
  const r = await tool.execute({ sessionIds: [MAIN], confirm: '', keepSessionIds: [KEEP, CHILD] })
  assert.equal(r.ok, true, '设置里 keep 是 MAIN，但显式传了 KEEP/CHILD，MAIN 是普通会话')
  assert.deepEqual(r.keepSessionIds, [KEEP, CHILD])

  const clash = await tool.execute({ sessionIds: [CHILD], confirm: '', keepSessionIds: [KEEP, CHILD] })
  assert.equal(clash.ok, false)
  assert.match(clash.note, /混进了保留会话/)
})
