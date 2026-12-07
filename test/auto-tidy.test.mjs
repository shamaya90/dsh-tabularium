/**
 * v0.8 自动整理：纯判定 + 设置 + 巡检（假 agents，不碰真实目录、不启动定时器）。
 */

import { test } from 'node:test'
import assert from 'node:assert/strict'
import { mkdtempSync, mkdirSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

import { shouldAutoTidy, decideAutoTidy, createAutoTidyService, readPressure } from '../lib/auto-tidy.js'
import { createTools } from '../lib/index.js'
import { saveSettings, loadSettings } from '../lib/archive/settings.js'
import { TIDY_PROMPT } from '../lib/command.js'

const CFG = {
  sessionsRoot: 'C:\\fake\\sessions',
  projcacheRoot: 'C:\\fake\\projcache',
  digestBudget: 204800,
}

function tempRoot() {
  return mkdtempSync(join(tmpdir(), 'tabu-autotidy-'))
}

function settingsOf(over = {}) {
  return { autoTidyOn: true, autoTidyPercent: 85, autoTidyCooldownMin: 180, ...over }
}

/** 假 agent：session.projections.faceOf('contextPressure').getSnapshot() */
function fakeAgent(id, pressure, origin) {
  return {
    id,
    session: {
      id,
      header: { origin },
      projections: {
        faceOf(key) {
          return {
            getSnapshot: () => (key === 'contextPressure' ? pressure : undefined),
          }
        },
      },
    },
    followup(msg) { this.sent.push(msg) },
    sent: [],
  }
}

function fakeAgents(agents) {
  return {
    list: () => agents,
    get: (id) => agents.find((a) => a.id === id),
  }
}

// ───────── 纯判定：至少 6 个用例 ─────────

/** shouldAutoTidy 返回布尔；decideAutoTidy 带原因。两边一起断言。 */
function check(input, want, reason) {
  assert.equal(shouldAutoTidy(input), want)
  const d = decideAutoTidy(input)
  assert.equal(d.fire, want)
  if (reason) assert.equal(d.reason, reason)
}

test('shouldAutoTidy：比例不够不触发', () => {
  check({ ratio: 0.84, now: 1000, lastFired: null, settings: settingsOf() }, false, 'below-threshold')
})

test('shouldAutoTidy：刚好等于阈值也触发', () => {
  check({ ratio: 0.85, now: 1000, lastFired: null, settings: settingsOf() }, true, 'fire')
})

test('shouldAutoTidy：开关关掉一次都不触发', () => {
  check({ ratio: 0.99, now: 1000, lastFired: null, settings: settingsOf({ autoTidyOn: false }) }, false, 'off')
})

test('shouldAutoTidy：冷却中不触发', () => {
  const now = 10_000_000
  check({ ratio: 0.9, now, lastFired: now - 10 * 60_000, settings: settingsOf() }, false, 'cooldown')
})

test('shouldAutoTidy：冷却过了就触发', () => {
  const now = 10_000_000
  check({ ratio: 0.9, now, lastFired: now - 181 * 60_000, settings: settingsOf() }, true)
})

test('shouldAutoTidy：缺 contextWindow（ratio=null）不触发', () => {
  check({ ratio: null, now: 1000, lastFired: null, settings: settingsOf() }, false, 'no-context-window')
})

test('shouldAutoTidy：没给设置时按默认 85% / 180 分钟', () => {
  check({ ratio: 0.84, now: 1000, lastFired: null }, false)
  check({ ratio: 0.85, now: 1000, lastFired: null }, true)
})

// ───────── 设置：三个键 ─────────

test('settings：三个新键有默认值（开 / 85 / 180）', () => {
  const root = tempRoot()
  const s = loadSettings(root, CFG)
  assert.equal(s.autoTidyOn, true)
  assert.equal(s.autoTidyPercent, 85)
  assert.equal(s.autoTidyCooldownMin, 180)
  rmSync(root, { recursive: true, force: true })
})

test('settings：三个键 roundtrip，false 不会被默认值吃掉', () => {
  const root = tempRoot()
  const w = saveSettings(root, {
    keepSessionId: 'session-abc',
    autoTidyOn: false,
    autoTidyPercent: 70,
    autoTidyCooldownMin: 30,
  }, CFG)
  assert.equal(w.ok, true)
  const s = loadSettings(root, CFG)
  assert.equal(s.autoTidyOn, false)
  assert.equal(s.autoTidyPercent, 70)
  assert.equal(s.autoTidyCooldownMin, 30)
  assert.equal(s.keepSessionId, 'session-abc')
  rmSync(root, { recursive: true, force: true })
})

test('settings：阈值 / 冷却超范围被夹到 1–99、5–1440', () => {
  const root = tempRoot()
  saveSettings(root, { autoTidyPercent: 0, autoTidyCooldownMin: 1 }, CFG)
  let s = loadSettings(root, CFG)
  assert.equal(s.autoTidyPercent, 1)
  assert.equal(s.autoTidyCooldownMin, 5)
  saveSettings(root, { autoTidyPercent: 100, autoTidyCooldownMin: 99999 }, CFG)
  s = loadSettings(root, CFG)
  assert.equal(s.autoTidyPercent, 99)
  assert.equal(s.autoTidyCooldownMin, 1440)
  rmSync(root, { recursive: true, force: true })
})

test('settings：旧客户端只传四个键时，三个新键保持原值', () => {
  const root = tempRoot()
  saveSettings(root, { autoTidyOn: false, autoTidyPercent: 60, autoTidyCooldownMin: 20 }, CFG)
  saveSettings(root, { keepSessionId: 'session-keep' }, CFG)
  const s = loadSettings(root, CFG)
  assert.equal(s.autoTidyOn, false)
  assert.equal(s.autoTidyPercent, 60)
  assert.equal(s.autoTidyCooldownMin, 20)
  rmSync(root, { recursive: true, force: true })
})

// ───────── 读占用：三层兜底 ─────────

test('readPressure：session.projections 直接给 state', () => {
  const agent = fakeAgent('s1', { pressureTokens: 900, surfaceTokens: 910, contextWindow: 1000 })
  const p = readPressure(agent)
  assert.equal(p.ratio, 0.9)
  assert.equal(p.tokensSource, 'pressureTokens')
})

test('readPressure：没有 pressureTokens 时退到 surfaceTokens', () => {
  const agent = fakeAgent('s1', { surfaceTokens: 900, contextWindow: 1000 })
  const p = readPressure(agent)
  assert.equal(p.ratio, 0.9)
  assert.equal(p.tokensSource, 'surfaceTokens')
})

test('readPressure：sessionProjections 的 wire 视图（没有 surfaceTokens）也能算', () => {
  const session = { id: 's2', header: {}, projections: undefined }
  const p = readPressure({ session }, {
    sessionProjections: {
      snapshot: () => ({ values: { contextPressure: { pressureTokens: 900, contextWindow: 1000 } } }),
    },
  })
  assert.equal(p.ratio, 0.9)
  assert.equal(p.source, 'sessionProjections')
})

test('readPressure：live 没有 surfaceTokens 时从 projcache 状态兜底', () => {
  const root = tempRoot()
  const dir = join(root, 'projcache')
  mkdirSync(dir, { recursive: true })
  writeFileSync(join(dir, 's3.json'), JSON.stringify({
    version: 7,
    record: { rows: { contextPressure: { ver: 5, seq: 10, val: { surfaceTokens: 900, contextWindow: 1000 } } } },
  }), 'utf8')
  const session = { id: 's3', header: {} }
  const p = readPressure({ session }, { projcacheRoot: dir })
  assert.equal(p.ratio, 0.9)
  assert.equal(p.source, 'projcache')
  rmSync(root, { recursive: true, force: true })
})

test('readPressure：contextWindow 缺失返回 ratio=null', () => {
  const agent = fakeAgent('s4', { pressureTokens: 900 })
  const p = readPressure(agent)
  assert.equal(p.ratio, null)
  assert.equal(p.reason, 'no-context-window')
})

// ───────── 巡检：假 agents，不启动定时器 ─────────

// 注意：这里的假 agents 没有 create，所以 v0.9 会退回老路径（提示词排给当前会话）；
// 新会话那条路径在 test/auto-tidy-spawn.test.mjs 里单独测。
test('tickOnce：到阈值时 followup 收到带 role 的完整消息', async () => {
  const root = tempRoot()
  saveSettings(root, settingsOf(), CFG)
  const agent = fakeAgent('session-ok', { pressureTokens: 900, contextWindow: 1000 }, undefined)
  const agents = fakeAgents([agent])
  const svc = createAutoTidyService({
    root, cfg: { ...CFG, projcacheRoot: join(root, 'none') },
    getAgents: () => agents, logPath: join(root, 'auto-tidy.log'),
    now: () => 1_700_000_000_000,
  })
  const r = await svc.tickOnce()
  assert.equal(r.checked, 1)
  assert.equal(r.fired, 1)
  assert.equal(agent.sent.length, 1)

  const msg = agent.sent[0]
  assert.equal(msg.role, 'user', '缺 role 会被原样写进事件，请求体 422')
  assert.match(String(msg.id || ''), /^[0-9a-f-]{36}$/)
  assert.equal(msg.source.kind, 'user')
  assert.equal(msg.content[0].type, 'text')
  assert.equal(msg.content[0].text, TIDY_PROMPT)

  const status = svc.getStatus()
  assert.equal(status.on, true)
  assert.equal(status.percent, 85)
  assert.equal(status.cooldownMin, 180)
  assert.equal(status.sessions.length, 1)
  assert.equal(status.sessions[0].percent, 90)
  rmSync(root, { recursive: true, force: true })
})

test('tickOnce：没到阈值不发', async () => {
  const root = tempRoot()
  saveSettings(root, settingsOf(), CFG)
  const agent = fakeAgent('session-low', { pressureTokens: 500, contextWindow: 1000 })
  const agents = fakeAgents([agent])
  const svc = createAutoTidyService({
    root, cfg: CFG, getAgents: () => agents, logPath: join(root, 'auto-tidy.log'),
    now: () => 1_700_000_000_000,
  })
  const r = await svc.tickOnce()
  assert.equal(r.fired, 0)
  assert.equal(agent.sent.length, 0)
  assert.equal(svc.getStatus().sessions[0].reason, 'below-threshold')
  rmSync(root, { recursive: true, force: true })
})

test('tickOnce：同一会话冷却内只发一次，冷却过了再发', async () => {
  const root = tempRoot()
  saveSettings(root, settingsOf(), CFG)
  const agent = fakeAgent('session-cd', { pressureTokens: 900, contextWindow: 1000 })
  const agents = fakeAgents([agent])
  let clock = 1_700_000_000_000
  const svc = createAutoTidyService({
    root, cfg: CFG, getAgents: () => agents, logPath: join(root, 'auto-tidy.log'),
    now: () => clock,
  })
  await svc.tickOnce()
  assert.equal(agent.sent.length, 1)
  clock += 60_000
  await svc.tickOnce()
  assert.equal(agent.sent.length, 1, '冷却中不能重复发')
  clock += 181 * 60_000
  await svc.tickOnce()
  assert.equal(agent.sent.length, 2, '冷却过了可以再发')
  rmSync(root, { recursive: true, force: true })
})

test('tickOnce：开关关掉一次都不发', async () => {
  const root = tempRoot()
  saveSettings(root, settingsOf({ autoTidyOn: false }), CFG)
  const agent = fakeAgent('session-off', { pressureTokens: 990, contextWindow: 1000 })
  const agents = fakeAgents([agent])
  const svc = createAutoTidyService({
    root, cfg: CFG, getAgents: () => agents, logPath: join(root, 'auto-tidy.log'),
    now: () => 1_700_000_000_000,
  })
  await svc.tickOnce()
  assert.equal(agent.sent.length, 0)
  assert.equal(svc.getStatus().on, false)
  rmSync(root, { recursive: true, force: true })
})

test('tickOnce：子代理会话跳过', async () => {
  const root = tempRoot()
  saveSettings(root, settingsOf(), CFG)
  const agent = fakeAgent('session-sub', { pressureTokens: 990, contextWindow: 1000 }, 'subagent')
  const agents = fakeAgents([agent])
  const svc = createAutoTidyService({
    root, cfg: CFG, getAgents: () => agents, logPath: join(root, 'auto-tidy.log'),
    now: () => 1_700_000_000_000,
  })
  const r = await svc.tickOnce()
  assert.equal(r.checked, 0)
  assert.equal(agent.sent.length, 0)
  rmSync(root, { recursive: true, force: true })
})

test('tickOnce：没有 agents 服务只记错误，不抛', async () => {
  const root = tempRoot()
  saveSettings(root, settingsOf(), CFG)
  const svc = createAutoTidyService({
    root, cfg: CFG, getAgents: () => null, logPath: join(root, 'auto-tidy.log'),
    now: () => 1_700_000_000_000,
  })
  const r = await svc.tickOnce()
  assert.equal(r.errors, 1)
  assert.match(svc.getStatus().lastError, /agents/)
  rmSync(root, { recursive: true, force: true })
})

test('mem_auto_tidy_status 是只读工具，返回开关 / 阈值 / 各会话比例', async () => {
  const root = tempRoot()
  saveSettings(root, settingsOf(), CFG)
  const agent = fakeAgent('session-status', { pressureTokens: 900, contextWindow: 1000 })
  const agents = fakeAgents([agent])
  const svc = createAutoTidyService({
    root, cfg: CFG, getAgents: () => agents, logPath: join(root, 'auto-tidy.log'),
    now: () => 1_700_000_000_000,
  })
  await svc.tickOnce()
  const tool = createTools(root, CFG, svc).find((t) => t.name === 'mem_auto_tidy_status')
  assert.ok(tool, 'mem_auto_tidy_status 注册了吗')
  const out = await tool.execute({})
  assert.equal(out.ok, true)
  assert.equal(out.on, true)
  assert.equal(out.percent, 85)
  assert.equal(out.cooldownMin, 180)
  assert.equal(out.sessions[0].sessionId, 'session-status')
  assert.equal(out.sessions[0].percent, 90)
  assert.match(out.text, /自动整理/)
  rmSync(root, { recursive: true, force: true })
})

test('日志超过 200 行会滚动截断', async () => {
  const root = tempRoot()
  const logPath = join(root, 'auto-tidy.log')
  const { appendLog } = await import('../lib/auto-tidy.js')
  for (let i = 0; i < 260; i += 1) appendLog(logPath, 'line-' + i)
  const { readFileSync } = await import('node:fs')
  const lines = readFileSync(logPath, 'utf8').trim().split(/\r?\n/)
  assert.equal(lines.length, 200)
  assert.equal(lines.at(-1), 'line-259')
  assert.equal(lines[0], 'line-60')
  rmSync(root, { recursive: true, force: true })
})