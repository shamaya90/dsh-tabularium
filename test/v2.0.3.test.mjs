/**
 * v2.0.3：自动整理按体积触发（日志 ≥ 20 MB 或 轮数 ≥ 300）。
 * 纯判定 + 一次真实 tickOnce；数据全在 %TEMP%。
 */

import { test } from 'node:test'
import assert from 'node:assert/strict'
import { mkdirSync, mkdtempSync, rmSync, truncateSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

import { canTidyNow, decideAutoTidy, tidySettingsOf, MB, createAutoTidyService } from '../lib/auto-tidy.js'
import { loadSettings, saveSettings } from '../lib/archive/settings.js'
import { resolveConfig } from '../lib/config.js'

const created = []
function tmp() {
  const d = mkdtempSync(join(tmpdir(), 'tabu-vol-'))
  created.push(d)
  return d
}
test.after(() => created.forEach((d) => { try { rmSync(d, { recursive: true, force: true }) } catch { /* 算了 */ } }))

const vol = (over = {}) => ({ byVolume: true, minMB: 20, minTurns: 300, logBytes: 0, turns: 0, ...over })

test('10% + 25 MB → 触发，reason=volume', () => {
  const d = canTidyNow({ ratio: 0.10, percent: 85, volume: vol({ logBytes: 25 * MB }) })
  assert.deepEqual(d, { ok: true, reason: 'volume' })
})

test('10% + 5 MB + 10 轮 → 不触发', () => {
  const d = canTidyNow({ ratio: 0.10, percent: 85, volume: vol({ logBytes: 5 * MB, turns: 10 }) })
  assert.deepEqual(d, { ok: false, reason: 'below-threshold' })
})

test('关掉 autoTidyByVolume 后大日志也不触发', () => {
  const d = canTidyNow({ ratio: 0.10, percent: 85, volume: vol({ byVolume: false, logBytes: 200 * MB, turns: 5000 }) })
  assert.deepEqual(d, { ok: false, reason: 'below-threshold' })
})

test('边界：正好 20.0 MB / 正好 300 轮都按 >= 触发', () => {
  assert.deepEqual(canTidyNow({ ratio: 0.1, percent: 85, volume: vol({ logBytes: 20 * MB }) }), { ok: true, reason: 'volume' })
  assert.deepEqual(canTidyNow({ ratio: 0.1, percent: 85, volume: vol({ logBytes: 19.999 * MB, turns: 300 }) }), { ok: true, reason: 'volume' })
  assert.equal(canTidyNow({ ratio: 0.1, percent: 85, volume: vol({ logBytes: 20 * MB - 1 }) }).ok, false)
})

test('占比也到线时 reason=ok；体积和冷却共用同一条 cooldown', () => {
  assert.deepEqual(canTidyNow({ ratio: 0.9, percent: 85, volume: vol({ logBytes: 25 * MB }) }), { ok: true, reason: 'ok' })
  const now = 1_000_000_000
  const cool = canTidyNow({ ratio: 0.1, percent: 85, now, lastFired: now - 60_000, cooldownMin: 180, volume: vol({ logBytes: 25 * MB }) })
  assert.deepEqual(cool, { ok: false, reason: 'cooldown' })
  const task = canTidyNow({ ratio: 0.1, percent: 85, taskActive: true, volume: vol({ logBytes: 25 * MB }) })
  assert.deepEqual(task, { ok: false, reason: 'task-in-progress' })
})

test('decideAutoTidy 认体积；大任务仍在冷却之前挡', () => {
  const d = decideAutoTidy({ ratio: 0.1, settings: { autoTidyPercent: 85 }, volume: vol({ logBytes: 25 * MB }) })
  assert.deepEqual(d, { fire: true, reason: 'fire' })
  const off = decideAutoTidy({ ratio: 0.1, settings: { autoTidyByVolume: false }, volume: vol({ logBytes: 99 * MB }) })
  assert.equal(off.fire, false)
})

test('设置：默认 8 MB / 150 轮 / 开，能存能读', () => {
  const root = tmp()
  const cfg = resolveConfig({ root })
  const st = loadSettings(root, cfg)
  assert.equal(st.autoTidyByVolume, true)
  assert.equal(st.autoTidyMinMB, 8)
  assert.equal(st.autoTidyMinTurns, 150)
  assert.equal(st.autoTidyMinTotalTokens, 1500000, 'v2.0.4 默认 150 万 token')
  saveSettings(root, { autoTidyByVolume: false, autoTidyMinMB: 50, autoTidyMinTurns: 1000 }, cfg)
  const st2 = loadSettings(root, cfg)
  assert.equal(st2.autoTidyByVolume, false)
  assert.equal(st2.autoTidyMinMB, 50)
  assert.equal(st2.autoTidyMinTurns, 1000)
  const t = tidySettingsOf(st2)
  assert.equal(t.byVolume, false)
  assert.equal(t.minMB, 50)
  assert.equal(t.minTurns, 1000)
})

test('tickOnce：占比 10%、日志 21 MB → 触发，reason=volume，状态带 volumeWhy', async () => {
  const root = tmp()
  const sessionsRoot = join(root, 'sessions')
  const projcacheRoot = join(root, 'proj')
  mkdirSync(projcacheRoot, { recursive: true })
  const slug = join(sessionsRoot, 'default-workspace')
  const sid = 'session-vol-123456'
  const sdir = join(slug, sid)
  mkdirSync(sdir, { recursive: true })
  const log = join(sdir, 'session.v4.jsonl.zstd')
  writeFileSync(log, '')
  truncateSync(log, 21 * MB)

  const cfg = resolveConfig({ root, sessionsRoot, projcacheRoot })
  const saved = saveSettings(root, {
    sessionsRoot, projcacheRoot,
    autoTidyOn: true, autoTidyPercent: 85, autoTidyCooldownMin: 180,
    autoTidyNewSession: false, autoTidyByVolume: true, autoTidyMinMB: 20, autoTidyMinTurns: 300,
  }, cfg)
  assert.equal(saved.ok, true)

  let followed = 0
  const agent = {
    status: 'idle',
    session: { id: sid, header: { origin: 'main', cwd: root } },
    model: { current: () => ({ provider: 'p', model: 'm' }) },
    followup: () => { followed += 1 },
  }
  const agents = { list: () => [{ agent }], get: (id) => (id === sid ? agent : null) }
  const svc = createAutoTidyService({ root, cfg, getAgents: () => agents, logPath: join(root, '.work', 'auto-tidy.log') })
  svc.setServices({ tokenMeter: { contextPressure: () => ({ pressureTokens: 1000, contextWindow: 10000 }) } })

  const sum = await svc.tickOnce()
  assert.equal(sum.fired, 1, JSON.stringify(sum))
  assert.equal(followed, 1, '要真的排了提示词')

  const status = svc.getStatus()
  assert.equal(status.autoTidyByVolume, true)
  assert.equal(status.autoTidyMinMB, 20)
  const row = status.sessions.find((x) => x.sessionId === sid)
  assert.ok(row, JSON.stringify(status.sessions))
  assert.equal(row.reason, 'volume')
  assert.equal(row.volumeTrigger, true)
  assert.equal(row.canTidy, true)
  assert.ok(row.logBytes >= 20 * MB, String(row.logBytes))
  assert.match(row.volumeWhy, /21\.0 MB/)
  assert.match(status.text, /按体积触发/)
  assert.match(status.text, /日志 21\.0 MB/)
})
