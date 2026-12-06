/**
 * v0.9.5「有大任务在跑」判定：plan.active / 未完成 todos → 不自动触发。
 *
 * 信号是机械可读的投影，不猜语气；两路都读不到就不拦。
 * 假 agents / 假投影，不建真会话、不启动定时器。
 */

import { test } from 'node:test'
import assert from 'node:assert/strict'
import { mkdtempSync, rmSync, readFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

import {
  canTidyNow, taskSignalOf, createAutoTidyService, REASON_TEXT, TIDY_REASONS,
} from '../lib/auto-tidy.js'
import { enqueueTidy } from '../lib/command.js'
import { saveSettings } from '../lib/archive/settings.js'

const CFG = {
  sessionsRoot: 'C:\\fake\\sessions',
  projcacheRoot: 'C:\\fake\\projcache',
  digestBudget: 204800,
}

function tempRoot() {
  return mkdtempSync(join(tmpdir(), 'tabu-task-'))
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

const OK = { ratio: 0.9, percent: 85, now: 1_700_000_000_000, lastFired: null, cooldownMin: 180 }

// ───────── 纯判定 ─────────

test('canTidyNow：task-in-progress 拦，且排在阈值之后、冷却之前', () => {
  assert.deepEqual(canTidyNow({ ...OK, taskActive: true }), { ok: false, reason: 'task-in-progress' })
  assert.equal(canTidyNow({ ...OK, taskActive: false }).reason, 'ok')
  // 没到阈值时先报阈值
  assert.equal(canTidyNow({ ...OK, ratio: 0.5, taskActive: true }).reason, 'below-threshold')
  // 有大任务时先报大任务（比冷却更该让人知道）
  assert.equal(canTidyNow({ ...OK, taskActive: true, lastFired: OK.now - 1000 }).reason, 'task-in-progress')
  assert.equal(canTidyNow({ ...OK, lastFired: OK.now - 1000 }).reason, 'cooldown')
  assert.ok(TIDY_REASONS.includes('task-in-progress'))
  assert.equal(REASON_TEXT['task-in-progress'], '有大任务在跑，等你确认')
})

// ───────── 读投影 ─────────

/** 造一个假的 session.projections 门面 */
function fakeStore(values) {
  return {
    faceOf(key) {
      if (!(key in values)) return undefined
      return { getSnapshot: () => values[key] }
    },
  }
}

test('taskSignalOf：plan.active === true 就算有大任务', () => {
  const s = taskSignalOf({ projections: fakeStore({ plan: { active: true, pending: false } }) })
  assert.equal(s.active, true)
  assert.equal(s.plan, true)
  assert.equal(s.known, true)
  assert.equal(s.source, 'session.projections')
})

test('taskSignalOf：todos 还有 pending / in_progress 就算', () => {
  for (const status of ['pending', 'in_progress']) {
    const s = taskSignalOf({
      projections: fakeStore({ plan: { active: false }, todos: [{ content: 'x', status }] }),
    })
    assert.equal(s.active, true, status)
    assert.equal(s.todos, true)
    assert.equal(s.known, true)
  }
})

test('taskSignalOf：todos 全 completed 不算', () => {
  const s = taskSignalOf({
    projections: fakeStore({
      plan: { active: false },
      todos: [{ content: 'a', status: 'completed' }, { content: 'b', status: 'completed' }],
    }),
  })
  assert.equal(s.active, false)
  assert.equal(s.known, true)
  assert.equal(s.todoCount, 2)
})

test('taskSignalOf：todos 为 null（还没写过）不算，但算读到了', () => {
  const s = taskSignalOf({ projections: fakeStore({ plan: { active: false }, todos: null }) })
  assert.equal(s.active, false)
  assert.equal(s.known, true)
})

test('taskSignalOf：两路都读不到 → 不拦，known=false', () => {
  assert.equal(taskSignalOf({}).known, false)
  assert.equal(taskSignalOf({ projections: { faceOf: () => undefined } }).known, false)
  assert.equal(taskSignalOf(null).known, false)
  const broken = { projections: { faceOf: () => { throw new Error('boom') } } }
  const s = taskSignalOf(broken)
  assert.equal(s.active, false)
  assert.equal(s.known, false)
})

test('taskSignalOf：退回 ctx.sessionProjections.snapshot(session, keys)', () => {
  const session = { id: 's1' }
  const svc = {
    snapshot(_s, keys) {
      assert.deepEqual(keys, ['plan', 'todos'])
      return { asOfSeq: 1, values: { plan: { active: true, pending: false }, todos: null } }
    },
  }
  const s = taskSignalOf(session, { sessionProjections: svc })
  assert.equal(s.active, true)
  assert.equal(s.source, 'sessionProjections')
})

test('taskSignalOf：snapshot 抛错当读不到', () => {
  const svc = { snapshot() { throw new Error('nope') } }
  const s = taskSignalOf({ id: 's' }, { sessionProjections: svc })
  assert.equal(s.active, false)
  assert.equal(s.known, false)
})

test('taskSignalOf：todos 被包成 { items } 也认', () => {
  const s = taskSignalOf({ projections: fakeStore({ todos: { items: [{ status: 'pending' }] } }) })
  assert.equal(s.active, true)
})

// ───────── 巡检 ─────────

function fakeAgent(id, pressure, task) {
  const plan = task && task.plan !== undefined ? { active: task.plan } : undefined
  const todos = task && task.todos !== undefined ? task.todos : undefined
  return {
    id,
    status: 'idle',
    model: { current: () => ({ provider: 'deepseek', model: 'deepseek-chat' }) },
    session: {
      id,
      header: { cwd: 'C:\\fake\\ws' },
      projections: {
        faceOf(key) {
          if (key === 'contextPressure') return { getSnapshot: () => pressure }
          if (key === 'plan' && plan !== undefined) return { getSnapshot: () => plan }
          if (key === 'todos' && todos !== undefined) return { getSnapshot: () => todos }
          return undefined
        },
      },
    },
    sent: [],
    followup(msg) { this.sent.push(msg) },
  }
}

function fakeAgents(list) {
  const calls = []
  const children = []
  return {
    list: () => list,
    get: (id) => list.find((a) => a.id === id),
    calls,
    children,
    async create(opts) {
      calls.push(opts)
      const child = fakeAgent(opts.sessionId, { pressureTokens: 10, contextWindow: 1000 })
      children.push(child)
      list.push(child)
      return { agent: child, dispose: async () => {} }
    },
  }
}

const PRESSURE = { pressureTokens: 900, contextWindow: 1000 }

async function tick(root, task) {
  saveSettings(root, settingsOf(), CFG)
  const agent = fakeAgent('session-task', PRESSURE, task)
  const agents = fakeAgents([agent])
  const svc = createAutoTidyService({
    root,
    cfg: { ...CFG, projcacheRoot: join(root, 'none') },
    getAgents: () => agents,
    logPath: join(root, 'auto-tidy.log'),
    now: () => 1_700_000_000_000,
  })
  const r = await svc.tickOnce()
  return { r, svc, agents, agent }
}

test('巡检：plan.active=true → 不发，状态写「有大任务在跑，等你确认」', async () => {
  const root = tempRoot()
  const { r, svc, agents } = await tick(root, { plan: true })
  assert.equal(r.fired, 0)
  assert.equal(agents.calls.length, 0)
  const row = svc.getStatus().sessions.find((s) => s.sessionId === 'session-task')
  assert.equal(row.canTidy, false)
  assert.equal(row.reason, 'task-in-progress')
  assert.equal(row.task, true)
  assert.equal(row.taskKnown, true)
  assert.match(svc.getStatus().text, /有大任务在跑，等你确认/)
  assert.match(svc.getStatus().text, /大任务在跑（来源 session\.projections，等你确认）/)
  rmSync(root, { recursive: true, force: true })
})

test('巡检：todos 还有 pending → 不发', async () => {
  const root = tempRoot()
  const { r, svc } = await tick(root, { plan: false, todos: [{ content: 'x', status: 'pending' }] })
  assert.equal(r.fired, 0)
  assert.equal(svc.getStatus().sessions.find((s) => s.sessionId === 'session-task').reason, 'task-in-progress')
  rmSync(root, { recursive: true, force: true })
})

test('巡检：todos 全 completed → 照常触发', async () => {
  const root = tempRoot()
  const { r, agents } = await tick(root, { plan: false, todos: [{ content: 'x', status: 'completed' }] })
  assert.equal(r.fired, 1)
  assert.equal(agents.calls.length, 1)
  rmSync(root, { recursive: true, force: true })
})

test('巡检：读不到 plan/todos → 不拦，状态可查（taskKnown=false）', async () => {
  const root = tempRoot()
  const { r, svc, agents } = await tick(root, undefined)
  assert.equal(r.fired, 1, '读不到就不拦')
  assert.equal(agents.calls.length, 1)
  const row = svc.getStatus().sessions.find((s) => s.sessionId === 'session-task')
  assert.equal(row.taskKnown, false)
  assert.equal(row.task, false)
  assert.match(svc.getStatus().text, /任务信号未知（不拦）/)
  rmSync(root, { recursive: true, force: true })
})

test('大任务在跑时，手动「自动整理」那条路照常能排（不算绕开本人）', async () => {
  const root = tempRoot()
  const { agent, agents } = await tick(root, { plan: true })
  assert.equal(agents.calls.length, 0, '自动触发被拦')
  assert.equal(agent.sent.length, 0)
  // 手动命令走的是 enqueueTidy，不经过 canTidyNow
  const r = enqueueTidy(agents, 'session-task')
  assert.equal(r.ok, true)
  assert.equal(agent.sent.length, 1)
  rmSync(root, { recursive: true, force: true })
})
