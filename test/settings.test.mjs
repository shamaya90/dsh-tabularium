import { test } from 'node:test'
import assert from 'node:assert/strict'
import { mkdtempSync, writeFileSync, readFileSync, existsSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { loadSettings, saveSettings, settingsPath } from '../lib/archive/settings.js'

const cfg = {
  sessionsRoot: 'C:\\fake\\sessions',
  projcacheRoot: 'C:\\fake\\proj\\sessions',
  digestBudget: 204800,
}
const root = () => mkdtempSync(join(tmpdir(), 'tabu-settings-'))

test('没有文件时给默认值', () => {
  const r = root()
  const s = loadSettings(r, cfg)
  assert.equal(s.exists, false)
  assert.equal(s.sessionsRoot, cfg.sessionsRoot)
  assert.equal(s.keepSessionId, '')
  assert.equal(s.digestBudget, 204800)
  rmSync(r, { recursive: true, force: true })
})

test('保存后能读回来，文件无 BOM', () => {
  const r = root()
  const w = saveSettings(r, { keepSessionId: 'session-abc-123', digestBudget: 300000 }, cfg)
  assert.equal(w.ok, true)
  const s = loadSettings(r, cfg)
  assert.equal(s.keepSessionId, 'session-abc-123')
  assert.equal(s.digestBudget, 300000)
  assert.equal(s.exists, true)
  const raw = readFileSync(settingsPath(r), 'utf8')
  assert.notEqual(raw.charCodeAt(0), 0xfeff)
  assert.match(raw, /keepSessionId/)
  rmSync(r, { recursive: true, force: true })
})

test('非法 keepSessionId 拒绝保存', () => {
  const r = root()
  const w = saveSettings(r, { keepSessionId: '..\\evil' }, cfg)
  assert.equal(w.ok, false)
  assert.equal(existsSync(settingsPath(r)), false)
  rmSync(r, { recursive: true, force: true })
})

test('带 BOM 的文件也能读', () => {
  const r = root()
  writeFileSync(settingsPath(r), '\uFEFF{"keepSessionId":"abc","digestBudget":50000}')
  const s = loadSettings(r, cfg)
  assert.equal(s.keepSessionId, 'abc')
  assert.equal(s.digestBudget, 50000)
  rmSync(r, { recursive: true, force: true })
})

test('坏 JSON 退回默认值，不吃异常', () => {
  const r = root()
  writeFileSync(settingsPath(r), '{ 这不是 json')
  const s = loadSettings(r, cfg)
  assert.equal(s.keepSessionId, '')
  assert.equal(s.sessionsRoot, cfg.sessionsRoot)
  rmSync(r, { recursive: true, force: true })
})

test('digestBudget 超范围被夹住', () => {
  const r = root()
  saveSettings(r, { digestBudget: 1 }, cfg)
  assert.equal(loadSettings(r, cfg).digestBudget, 20480)
  saveSettings(r, { digestBudget: 99999999 }, cfg)
  assert.equal(loadSettings(r, cfg).digestBudget, 2097152)
  rmSync(r, { recursive: true, force: true })
})

test('设置文件为 JSON null 时可回退默认值并重新保存', (t) => {
  const r = root()
  t.after(() => rmSync(r, { recursive: true, force: true }))
  writeFileSync(settingsPath(r), 'null')
  assert.equal(loadSettings(r, cfg).sessionsRoot, cfg.sessionsRoot)
  assert.equal(saveSettings(r, { autoTidyOn: false }, cfg).ok, true)
  assert.equal(loadSettings(r, cfg).autoTidyOn, false)
})
