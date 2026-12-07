/**
 * v2.0.4：体积触发加「累计 token」判据。
 * 累计 = projcache 里 tokenUsage.totals.uncachedInputTokens + outputTokens。
 */

import { test } from 'node:test'
import assert from 'node:assert/strict'
import { mkdirSync, mkdtempSync, rmSync, truncateSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

import { canTidyNow, readTokenUsage, createAutoTidyService, MB } from '../lib/auto-tidy.js'
import { loadSettings, saveSettings } from '../lib/archive/settings.js'
import { resolveConfig } from '../lib/config.js'

const created = []
function tmp() {
  const d = mkdtempSync(join(tmpdir(), 'tabu-tok-'))
  created.push(d)
  return d
}
test.after(() => created.forEach((d) => { try { rmSync(d, { recursive: true, force: true }) } catch { /* 算了 */ } }))

const vol = (over = {}) => ({
  byVolume: true, minMB: 8, minTurns: 150, minTotalTokens: 1500000,
  logBytes: 0, turns: 0, totalTokens: 0, ...over,
})

function writeProj(root, id, { uncached = 0, output = 0, systems = 0 } = {}) {
  const dir = join(root, 'proj')
  mkdirSync(dir, { recursive: true })
  const data = {
    record: {
      rows: {
        tokenUsage: { val: { totals: { uncachedInputTokens: uncached, outputTokens: output, cacheReadTokens: 0, cacheWriteTokens: 0 } } },
        contextBreakdown: { val: { systems: Array.from({ length: systems }, (_, i) => ({ id: i })) } },
      },
    },
  }
  writeFileSync(join(dir, id + '.json'), JSON.stringify(data), 'utf8')
}

test('readTokenUsage：累计 = uncachedInput + output；压缩次数取 systems.length', () => {
  const r = tmp()
  writeProj(r, 'session-x', { uncached: 1759177, output: 340986, systems: 6 })
  const u = readTokenUsage(join(r, 'proj'), 'session-x')
  assert.equal(u.totalTokens, 2100163)
  assert.equal(u.compactCount, 6)
  assert.equal(u.known, true)
})

test('readTokenUsage：缺文件 / 坏 JSON / 缺字段都按 0，不抛错', () => {
  const r = tmp()
  assert.deepEqual(readTokenUsage(join(r, 'proj'), 'nope'), { totalTokens: 0, compactCount: 0, known: false })
  mkdirSync(join(r, 'proj'), { recursive: true })
  writeFileSync(join(r, 'proj', 'bad.json'), '{not json', 'utf8')
  assert.deepEqual(readTokenUsage(join(r, 'proj'), 'bad'), { totalTokens: 0, compactCount: 0, known: false })
  writeFileSync(join(r, 'proj', 'empty.json'), '{}', 'utf8')
  assert.deepEqual(readTokenUsage(join(r, 'proj'), 'empty'), { totalTokens: 0, compactCount: 0, known: false })
  assert.deepEqual(readTokenUsage('', 'x'), { totalTokens: 0, compactCount: 0, known: false })
})

test('5 MB + 139 轮 + 2.1M token → 触发，reason=volume', () => {
  const d = canTidyNow({ ratio: 0.254, percent: 85, volume: vol({ logBytes: 5 * MB, turns: 139, totalTokens: 2100163 }) })
  assert.deepEqual(d, { ok: true, reason: 'volume' })
})

test('1.4M token（其余都没到）→ 不触发；正好 1.5M 按 >= 触发', () => {
  const under = canTidyNow({ ratio: 0.25, percent: 85, volume: vol({ logBytes: 5 * MB, turns: 139, totalTokens: 1400000 }) })
  assert.deepEqual(under, { ok: false, reason: 'below-threshold' })
  const edge = canTidyNow({ ratio: 0.25, percent: 85, volume: vol({ logBytes: 5 * MB, turns: 139, totalTokens: 1500000 }) })
  assert.deepEqual(edge, { ok: true, reason: 'volume' })
})

test('autoTidyMinTotalTokens=0 时 token 不参与', () => {
  const d = canTidyNow({
    ratio: 0.25, percent: 85,
    volume: vol({ minMB: 20, minTurns: 300, minTotalTokens: 0, logBytes: 5 * MB, turns: 139, totalTokens: 9_000_000 }),
  })
  assert.deepEqual(d, { ok: false, reason: 'below-threshold' })
})

test('tickOnce：5 MB 日志 + 139 轮 + 2.1M token → reason=volume，why 提到 token', async () => {
  const root = tmp()
  const sessionsRoot = join(root, 'sessions')
  const projcacheRoot = join(root, 'proj')
  const sid = 'session-tok-123456'
  const sdir = join(sessionsRoot, 'default-workspace', sid)
  mkdirSync(sdir, { recursive: true })
  const log = join(sdir, 'session.v4.jsonl.zstd')
  writeFileSync(log, '')
  truncateSync(log, 5 * MB)
  writeProj(root, sid, { uncached: 1759177, output: 340986, systems: 6 })

  const cfg = resolveConfig({ root, sessionsRoot, projcacheRoot })
  const saved = saveSettings(root, {
    sessionsRoot, projcacheRoot,
    autoTidyOn: true, autoTidyPercent: 85, autoTidyCooldownMin: 180,
    autoTidyNewSession: false, autoTidyByVolume: true,
    autoTidyMinMB: 8, autoTidyMinTurns: 150, autoTidyMinTotalTokens: 1500000,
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
  svc.setServices({ tokenMeter: { contextPressure: () => ({ pressureTokens: 2540, contextWindow: 10000 }) } })

  const sum = await svc.tickOnce()
  assert.equal(sum.fired, 1, JSON.stringify(sum))
  assert.equal(followed, 1)
  const status = svc.getStatus()
  const row = status.sessions.find((x) => x.sessionId === sid)
  assert.ok(row)
  assert.equal(row.reason, 'volume')
  assert.equal(row.volumeTrigger, true)
  assert.equal(row.totalTokens, 2100163)
  assert.equal(row.compactCount, 6)
  assert.match(row.volumeWhy, /累计 2\.1M token/)
  assert.match(status.text, /累计 2\.1M token/)
  assert.match(status.text, /压缩 ~6 次/)
})

test('设置：默认 150 万 token；0 能存（关掉判据）', () => {
  const root = tmp()
  const cfg = resolveConfig({ root })
  assert.equal(loadSettings(root, cfg).autoTidyMinTotalTokens, 1500000)
  saveSettings(root, { autoTidyMinTotalTokens: 0 }, cfg)
  assert.equal(loadSettings(root, cfg).autoTidyMinTotalTokens, 0)
  saveSettings(root, { autoTidyMinTotalTokens: 2000000 }, cfg)
  assert.equal(loadSettings(root, cfg).autoTidyMinTotalTokens, 2000000)
})
