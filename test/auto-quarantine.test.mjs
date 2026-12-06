/**
 * v1.1.1：危险区开关 autoQuarantineArchived（归档完自动隔离）。
 * 全部在 %TEMP%；走真实 archive → apply 流程，不碰真实记忆根。
 */

import { test } from 'node:test'
import assert from 'node:assert/strict'
import { existsSync, mkdtempSync, mkdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

import { makeApplyFixture, KEEP, MAIN } from './fixture-apply.mjs'
import { resolveConfig } from '../lib/config.js'
import { createTools } from '../lib/index.js'
import { loadSettings, saveSettings } from '../lib/archive/settings.js'
import { pendingJournals, startJournal } from '../lib/archive/journal.js'

const created = []
function fixture() {
  const fx = makeApplyFixture()
  created.push(fx)
  return fx
}
test.after(() => created.forEach((fx) => { try { fx.cleanup() } catch { /* 算了 */ } }))

function boot(fx, patch) {
  const cfg = resolveConfig({ root: fx.root, sessionsRoot: fx.sessionsRoot, projcacheRoot: fx.projcacheRoot })
  const w = saveSettings(fx.root, { keepSessionIds: [KEEP], ...patch }, cfg)
  assert.equal(w.ok, true)
  const tool = createTools(fx.root, cfg).find((t) => t.name === 'mem_archive_session')
  assert.ok(tool)
  return { cfg, tool }
}

test('设置：autoQuarantineArchived 默认 false，能存 true，能存回 false', () => {
  const root = mkdtempSync(join(tmpdir(), 'tabu-aq-'))
  const cfg = resolveConfig({ root })
  assert.equal(loadSettings(root, cfg).autoQuarantineArchived, false)
  saveSettings(root, { autoQuarantineArchived: true }, cfg)
  assert.equal(loadSettings(root, cfg).autoQuarantineArchived, true)
  saveSettings(root, { autoQuarantineArchived: false }, cfg)
  assert.equal(loadSettings(root, cfg).autoQuarantineArchived, false)
  rmSync(root, { recursive: true, force: true })
})

test('默认关：归档完不移动，会话还在 sessionsRoot', async () => {
  const fx = fixture()
  const { tool } = boot(fx, {})
  const r = await tool.execute({ sessionId: MAIN, confirm: true }, {})
  assert.equal(r.ok, true)
  assert.equal(r.autoQuarantined, false)
  assert.equal(existsSync(fx.sessionDir(MAIN)), true, '默认关时不能动会话目录')
})

test('开：归档后立刻进隔离区（journal 已 commit、引用已改写）', async () => {
  const fx = fixture()
  const { tool } = boot(fx, { autoQuarantineArchived: true })
  const r = await tool.execute({ sessionId: MAIN, confirm: true }, {})
  assert.equal(r.ok, true)
  assert.equal(r.autoQuarantined, true, r.note)
  assert.match(r.quarantineDir, /_quarantine/)
  assert.equal(existsSync(fx.sessionDir(MAIN)), false, '目录应已移走')
  assert.equal(existsSync(r.quarantineDir), true, '隔离区目录要在')
  assert.equal(readFileSync(fx.paths.workspace, 'utf8').includes(MAIN), false, '引用要改写')
  assert.equal(pendingJournals(fx.root).length, 0, 'journal 要 commit')
})

test('保留集合里的会话：开着也不动，note 说清楚', async () => {
  const fx = fixture()
  const { tool } = boot(fx, { keepSessionIds: [MAIN], autoQuarantineArchived: true })
  const r = await tool.execute({ sessionId: MAIN, confirm: true }, {})
  assert.equal(r.ok, true)
  assert.equal(r.autoQuarantined, false)
  assert.match(r.note, /在保留集合，未移动/)
  assert.equal(existsSync(fx.sessionDir(MAIN)), true)
})

test('保护集合里的会话：开着也不动', async () => {
  const fx = fixture()
  const { tool } = boot(fx, { autoQuarantineArchived: true })
  const r = await tool.execute({ sessionId: MAIN, confirm: true, protectSessionIds: [MAIN] }, {})
  assert.equal(r.ok, true)
  assert.equal(r.autoQuarantined, false)
  assert.match(r.note, /在保护集合/)
  assert.equal(existsSync(fx.sessionDir(MAIN)), true)
})

test('有未完成 journal：拒绝自动隔离，提示先 recover', async () => {
  const fx = fixture()
  const { tool } = boot(fx, { autoQuarantineArchived: true })
  const dir = join(fx.root, '.work')
  mkdirSync(dir, { recursive: true })
  const j = startJournal(fx.root)
  j.append({ step: 1, op: 'move', source: join(fx.root, 'nope'), target: join(fx.root, 'nope2'), status: 'pending' })
  const r = await tool.execute({ sessionId: MAIN, confirm: true }, {})
  assert.equal(r.ok, true, '归档本身应成功')
  assert.equal(r.autoQuarantined, false)
  assert.match(r.note, /未完成的 journal/)
  assert.equal(existsSync(fx.sessionDir(MAIN)), true, '没恢复前不能动')
})
