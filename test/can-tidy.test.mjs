/**
 * v0.9.4 自动整理：插件只判机械条件（读不到占用 / 阈值 / 冷却）。
 *
 * 「会话在跑」「已有整理在跑」不再拦触发，交给新会话里的模型自己判断；
 * 状态里只做展示。假 agents：不建真会话、不启动定时器。
 */

import { test } from 'node:test'
import assert from 'node:assert/strict'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

import { canTidyNow, busyOf, aliveTidySessions, createAutoTidyService, REASON_TEXT, TIDY_REASONS, TIDY_IDLE_MS } from '../lib/auto-tidy.js'
import { saveSettings } from '../lib/archive/settings.js'

const CFG = {
  sessionsRoot: 'C:\\fake\\sessions',
  projcacheRoot: 'C:\\fake\\projcache',
  digestBudget: 204800,
}

function tempRoot() {
  return mkdtempSync(join(tmpdir(), 'tabu-cantidy-'))
}

function settingsOf(over = {}) {
  return {
    autoTidyOn: true,
    autoTidyPercent: 85,
    autoTidyCooldownMin: 180,
    autoTidyNewSession: true,
    autoTidyEffort: 'low',
    ...over,
  }
}

const OK = { ratio: 0.9, percent: 85, now: 1_000_000, lastFired: null, cooldownMin: 180, busy: false, tidyRunning: false }

// ───────── 判定表 ─────────

test('canTidyNow：机械原因 + v0.9.5 的大任务', () => {
  assert.deepEqual(canTidyNow(OK), { ok: true, reason: 'ok' })
  assert.equal(canTidyNow({ ...OK, ratio: 0.5 }).reason, 'below-threshold')
  assert.equal(canTidyNow({ ...OK, lastFired: OK.now - 60_000 }).reason, 'cooldown')
  assert.equal(canTidyNow({ ...OK, ratio: null }).reason, 'no-context-window')
  // v0.9.5：有大任务在跑也不自动整理
  assert.equal(canTidyNow({ ...OK, taskActive: true }).reason, 'task-in-progress')
  assert.deepEqual([...TIDY_REASONS].sort(), ['below-threshold', 'cooldown', 'no-context-window', 'ok', 'task-in-progress'])
})

test('canTidyNow：阈值边界（刚好等于算到）和默认值', () => {
  assert.equal(canTidyNow({ ...OK, ratio: 0.85 }).ok, true)
  assert.equal(canTidyNow({ ...OK, ratio: 0.8499 }).ok, false)
  assert.equal(canTidyNow({ ...OK, percent: undefined, ratio: 0.84 }).reason, 'below-threshold')
  assert.equal(canTidyNow({ ...OK, percent: 70, ratio: 0.72 }).ok, true)
  // 冷却默认 180 分钟（用真实量级的时间戳，lastFired 必须 > 0）
  const NOW = 1_700_000_000_000
  assert.equal(canTidyNow({ ...OK, now: NOW, cooldownMin: undefined, lastFired: NOW - 179 * 60_000 }).reason, 'cooldown')
  assert.equal(canTidyNow({ ...OK, now: NOW, cooldownMin: undefined, lastFired: NOW - 181 * 60_000 }).ok, true)
})

test('canTidyNow：读不到占用不猜（null / NaN / 负数）', () => {
  assert.equal(canTidyNow({ ...OK, ratio: null }).reason, 'no-context-window')
  assert.equal(canTidyNow({ ...OK, ratio: Number.NaN }).reason, 'no-context-window')
  assert.equal(canTidyNow({ ...OK, ratio: -0.1 }).reason, 'no-context-window')
  assert.equal(canTidyNow({ ...OK, ratio: undefined }).reason, 'no-context-window')
})

test('canTidyNow：优先级 —— 没到阈值先说阈值，冷却依旧拦', () => {
  assert.equal(canTidyNow({ ...OK, ratio: 0.3, busy: true, tidyRunning: true }).reason, 'below-threshold')
  assert.equal(canTidyNow({ ...OK, lastFired: OK.now - 1000 }).reason, 'cooldown')
})

test('canTidyNow：busy / tidyRunning 传进来也不影响判定（交给模型）', () => {
  assert.equal(canTidyNow({ ...OK, busy: true }).ok, true)
  assert.equal(canTidyNow({ ...OK, tidyRunning: true }).ok, true)
  assert.equal(canTidyNow({ ...OK, busy: true, tidyRunning: true }).reason, 'ok')
})

test('REASON_TEXT：每个判定原因都有中文', () => {
  for (const r of TIDY_REASONS) assert.equal(typeof REASON_TEXT[r], 'string')
})

test('busyOf：读不到 status 时按"忙"算（v1.0.5：未知不得默认空闲）', () => {
  assert.deepEqual(busyOf({ status: 'running' }), { busy: true, known: true })
  assert.deepEqual(busyOf({ status: 'idle' }), { busy: false, known: true })
  assert.deepEqual(busyOf({}), { busy: true, known: false })
  assert.deepEqual(busyOf(null), { busy: true, known: false })
})

test('aliveTidySessions：拿不到的 id 自然清掉', () => {
  const ids = new Set(['a', 'b'])
  const agents = { get: (id) => (id === 'a' ? { id: 'a' } : undefined) }
  assert.deepEqual(aliveTidySessions(ids, agents), ['a'])
  assert.deepEqual([...ids], ['a'], '已经没了的要从集合里删掉')
  assert.deepEqual(aliveTidySessions(ids, null), [], '拿不到服务就都不算在跑')
})

test('aliveTidySessions：running 一直算；空闲超过 TIDY_IDLE_MS 不再挡', () => {
  const now = 1_700_000_000_000
  const agents = { get: (id) => ({ id, status: id === 'run' ? 'running' : 'idle' }) }
  const lastActive = new Map([['run', now - 999 * 60_000], ['idle-long', now - TIDY_IDLE_MS - 1000]])
  const ids = new Set(['run', 'idle-long', 'idle-fresh'])
  lastActive.set('idle-fresh', now - 60_000)

  const alive = aliveTidySessions(ids, agents, { now, lastActive })
  assert.deepEqual(alive.sort(), ['idle-fresh', 'run'], 'running 不看时长，空闲超时才放掉')
  assert.deepEqual([...ids].sort(), ['idle-fresh', 'idle-long', 'run'], 'id 留着，会话还在')
  assert.equal(lastActive.get('run'), now, '看到 running 要刷新活跃时间')

  // 重新动起来的会话又会被算在跑
  const rev = new Map([['idle-long', now - 999 * 60_000]])
  const agents2 = { get: () => ({ status: 'running' }) }
  assert.deepEqual(aliveTidySessions(new Set(['idle-long']), agents2, { now, lastActive: rev }), ['idle-long'])
})

test('aliveTidySessions：没报 status 的（假 agent）只按活着算', () => {
  const ids = new Set(['x'])
  const lastActive = new Map([['x', 0]])
  const agents = { get: () => ({ id: 'x' }) }
  assert.deepEqual(aliveTidySessions(ids, agents, { now: 1_700_000_000_000, lastActive }), ['x'])
})

// ───────── 巡检里的行为 ─────────

function fakeAgent(id, pressure, { cwd, origin, status, model } = {}) {
  return {
    id,
    status,
    model: model === undefined ? undefined : { current: () => model },
    session: {
      id,
      header: { ...(origin ? { origin } : {}), ...(cwd ? { cwd } : {}) },
      projections: {
        faceOf(key) {
          return { getSnapshot: () => (key === 'contextPressure' ? pressure : undefined) }
        },
      },
    },
    sent: [],
    followup(msg) { this.sent.push(msg) },
  }
}

function fakeAgents(list, { failCreate } = {}) {
  const calls = []
  const children = []
  return {
    list: () => list,
    get: (id) => list.find((a) => a.id === id),
    calls,
    children,
    async create(opts) {
      calls.push(opts)
      if (failCreate) throw new Error(failCreate)
      const child = fakeAgent(opts.sessionId, { pressureTokens: 10, contextWindow: 1000 })
      children.push(child)
      list.push(child)
      return { agent: child, dispose: async () => {} }
    },
  }
}

function service(root, agents, clockRef) {
  return createAutoTidyService({
    root,
    cfg: { ...CFG, projcacheRoot: join(root, 'none') },
    getAgents: () => agents,
    logPath: join(root, 'auto-tidy.log'),
    now: () => clockRef.t,
  })
}

const MODEL = { provider: 'deepseek', model: 'deepseek-chat' }

test('会话正在跑（busy）：照常触发，忙闲只做展示', async () => {
  const root = tempRoot()
  saveSettings(root, settingsOf(), CFG)
  const agent = fakeAgent('session-busy', { pressureTokens: 900, contextWindow: 1000 }, { status: 'running', model: MODEL })
  const agents = fakeAgents([agent])
  const clock = { t: 1_700_000_000_000 }
  const svc = service(root, agents, clock)
  const r = await svc.tickOnce()

  assert.equal(r.fired, 1, '忙不拦触发——交给新会话里的模型判断')
  assert.ok(r.checked >= 1)
  assert.equal(agents.calls.length, 1, '新会话照开')
  assert.equal(agent.sent.length, 0, '提示词还是进新会话，不塞给正在跑的旧会话')

  const row = svc.getStatus().sessions.find((s) => s.sessionId === 'session-busy')
  assert.equal(row.canTidy, true)
  assert.equal(row.reason, 'ok')
  assert.equal(row.busy, true)
  assert.equal(row.busyKnown, true)
  assert.match(svc.getStatus().text, /会话在跑（仅供参考，不拦触发）/)
  rmSync(root, { recursive: true, force: true })
})

test('busy 取不到：按忙展示，但不拦触发（v0.9.4 起判定不看 busy）', async () => {
  const root = tempRoot()
  saveSettings(root, settingsOf(), CFG)
  const unknown = fakeAgent('session-nostatus', { pressureTokens: 900, contextWindow: 1000 }, { model: MODEL })
  const agents = fakeAgents([unknown])
  const svc = service(root, agents, { t: 1_700_000_000_000 })
  const r = await svc.tickOnce()

  assert.equal(r.fired, 1, '读不到忙闲就放行')
  assert.equal(agents.calls.length, 1)
  const row = svc.getStatus().sessions[0]
  assert.equal(row.busyKnown, false, '读不到 status 要标出来')
  assert.equal(row.busy, true, '未知状态按忙算，不能默认成空闲')
  assert.equal(row.canTidy, true, '判定仍不看 busy，所以照样可以整理')
  assert.match(svc.getStatus().text, /忙闲未知（按不空闲处理/)
  rmSync(root, { recursive: true, force: true })
})

test('status=idle：正常触发，busyKnown=true', async () => {
  const root = tempRoot()
  saveSettings(root, settingsOf(), CFG)
  const idle = fakeAgent('session-idle', { pressureTokens: 900, contextWindow: 1000 }, { status: 'idle', model: MODEL })
  const agents = fakeAgents([idle])
  const svc = service(root, agents, { t: 1_700_000_000_000 })
  await svc.tickOnce()

  assert.equal(agents.calls.length, 1)
  const row = svc.getStatus().sessions[0]
  assert.equal(row.busyKnown, true)
  assert.equal(row.busy, false)
  rmSync(root, { recursive: true, force: true })
})

test('已有整理会话在跑：不再拦触发（两个都到阈值就都开）', async () => {
  const root = tempRoot()
  saveSettings(root, settingsOf(), CFG)
  const a = fakeAgent('session-a', { pressureTokens: 900, contextWindow: 1000 }, { model: MODEL })
  const b = fakeAgent('session-b', { pressureTokens: 920, contextWindow: 1000 }, { model: MODEL })
  const agents = fakeAgents([a, b])
  const clock = { t: 1_700_000_000_000 }
  const svc = service(root, agents, clock)
  const r = await svc.tickOnce()

  assert.equal(r.fired, 2, '有整理在跑也不拦，各开各的')
  assert.equal(agents.calls.length, 2)
  assert.equal(a.sent.length + b.sent.length, 0, '两个旧会话都不该收到消息')
  // 每个新会话的提示词第一句都让模型自己判断
  for (const child of agents.children) {
    assert.match(child.sent[0].content[0].text, /^先自己判断现在能不能整理/)
  }
  assert.match(svc.getStatus().text, /整理会话：.*正在跑（仅供参考，不拦触发）/)
  rmSync(root, { recursive: true, force: true })
})

test('整理会话结束后又能触发（不用额外清理）', async () => {
  const root = tempRoot()
  saveSettings(root, settingsOf(), CFG)
  const old = fakeAgent('session-root', { pressureTokens: 900, contextWindow: 1000 }, { model: MODEL })
  const list = [old]
  const agents = fakeAgents(list)
  const clock = { t: 1_700_000_000_000 }
  const svc = service(root, agents, clock)

  await svc.tickOnce()
  assert.equal(agents.calls.length, 1)
  const child = agents.children[0]
  assert.equal(svc.getStatus().runningTidySession, child.id)

  // 整理会话没了（关掉/收掉）：agents.get 拿不到，也从这个列表里消失
  list.splice(list.indexOf(child), 1)
  clock.t += 181 * 60_000

  const r2 = await svc.tickOnce()
  assert.equal(r2.fired, 1, '整理结束后要能再触发')
  assert.equal(agents.calls.length, 2)
  assert.equal(svc.getStatus().runningTidySession, agents.children[1].id)
  rmSync(root, { recursive: true, force: true })
})

test('总开关关掉：不判也不发，sessions 清空', async () => {
  const root = tempRoot()
  saveSettings(root, settingsOf({ autoTidyOn: false }), CFG)
  const agent = fakeAgent('session-off', { pressureTokens: 990, contextWindow: 1000 }, { model: MODEL })
  const agents = fakeAgents([agent])
  const svc = service(root, agents, { t: 1_700_000_000_000 })
  const r = await svc.tickOnce()
  assert.equal(r.fired, 0)
  assert.equal(agent.sent.length, 0)
  assert.equal(agents.calls.length, 0)
  assert.equal(svc.getStatus().on, false)
  assert.equal(svc.getStatus().sessions.length, 0)
  rmSync(root, { recursive: true, force: true })
})
