/**
 * v1.0.6：自动保护当前会话的开关（autoProtectCurrent）。
 *
 * 覆盖：设置默认值 / roundtrip、工具层的"自动加"受开关控制、显式 protect 不受开关影响、
 * 返回值带 autoProtectCurrent、dryRun 说明写明开/关。
 */

import { test } from 'node:test'
import assert from 'node:assert/strict'
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

import { makeApplyFixture, KEEP, MAIN } from './fixture-apply.mjs'
import { resolveConfig } from '../lib/config.js'
import { createTools } from '../lib/index.js'
import { loadSettings, saveSettings } from '../lib/archive/settings.js'
import { applyArchive } from '../lib/archive/apply.js'

const created = []
function fixture() {
  const fx = makeApplyFixture()
  created.push(fx)
  return fx
}
test.after(() => created.forEach((fx) => fx.cleanup()))

function bootTool(fx, protect = true) {
  const cfg = resolveConfig({ root: fx.root, sessionsRoot: fx.sessionsRoot, projcacheRoot: fx.projcacheRoot })
  const w = saveSettings(fx.root, { keepSessionId: KEEP, autoProtectCurrent: protect }, cfg)
  assert.equal(w.ok, true)
  const tool = createTools(fx.root, cfg).find((t) => t.name === 'mem_archive_apply')
  assert.ok(tool)
  return tool
}

test('设置：autoProtectCurrent 默认 true，能存 false，旧文件缺键按 true', () => {
  const root = mkdtempSync(join(tmpdir(), 'tabu-ap-'))
  const cfg = resolveConfig({ root })
  assert.equal(loadSettings(root, cfg).autoProtectCurrent, true)

  saveSettings(root, { autoProtectCurrent: false }, cfg)
  assert.equal(loadSettings(root, cfg).autoProtectCurrent, false)

  // 老文件没有这个键：按默认 true
  const settingsPath = join(root, '整理设置.json')
  const data = JSON.parse(readFileSync(settingsPath, 'utf8'))
  delete data.autoProtectCurrent
  writeFileSync(settingsPath, JSON.stringify(data, null, 2) + '\n', 'utf8')
  assert.equal(loadSettings(root, cfg).autoProtectCurrent, true)
  rmSync(root, { recursive: true, force: true })
})

test('默认开：工具把 exec 里的当前会话自动加进保护集，整次拒绝', async () => {
  const fx = fixture()
  const tool = bootTool(fx, true)
  const r = await tool.execute(
    { sessionIds: [MAIN], confirm: '' },
    { session: { id: MAIN } },
  )
  assert.equal(r.ok, false)
  assert.match(r.note, /受保护/)
  assert.equal(r.autoProtectCurrent, true)
})

test('关掉：不再自动加，当前会话可以被列进 sessionIds（预演通过）', async () => {
  const fx = fixture()
  const tool = bootTool(fx, false)
  const r = await tool.execute(
    { sessionIds: [MAIN], confirm: '' },
    { session: { id: MAIN } },
  )
  assert.equal(r.ok, true)
  assert.equal(r.dryRun, true)
  assert.equal(r.autoProtectCurrent, false)
  assert.match(r.note, /自动保护当前会话：关/)
})

test('关掉后显式 protectSessionIds 仍然生效', async () => {
  const fx = fixture()
  const tool = bootTool(fx, false)
  const r = await tool.execute(
    { sessionIds: [MAIN], confirm: '', protectSessionIds: [MAIN] },
    { session: { id: MAIN } },
  )
  assert.equal(r.ok, false)
  assert.match(r.note, /受保护/)
})

test('applyArchive：autoProtectCurrent=false 时 note 与返回值都写明关', () => {
  const fx = fixture()
  const r = applyArchive({
    root: fx.root,
    cfg: resolveConfig({ root: fx.root, sessionsRoot: fx.sessionsRoot, projcacheRoot: fx.projcacheRoot }),
    sessionsRoot: fx.sessionsRoot,
    projcacheRoot: fx.projcacheRoot,
    keepSessionIds: [KEEP],
    sessionIds: [MAIN],
    confirm: '',
    autoProtectCurrent: false,
  })
  assert.equal(r.ok, true)
  assert.equal(r.autoProtectCurrent, false)
  assert.match(r.note, /自动保护当前会话：关/)
})
