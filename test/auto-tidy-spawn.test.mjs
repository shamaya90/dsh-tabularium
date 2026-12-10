/**
 * v0.9 自动整理：到阈值时**新开一个会话**跑整理（绝不真的开会话）。
 *
 * 全部用假 agents：create 只记录调用、返回假 handle；旧/新 agent 的 followup 都只往数组里塞。
 * 断言的重点是「旧会话一条都没收到」「effort / cwd / sessionId 传对了」「开不出来要退回老路径」。
 */

import { test } from 'node:test'
import assert from 'node:assert/strict'
import { mkdtempSync, rmSync, readFileSync, existsSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

import { createAutoTidyService, tidySettingsOf, spawnTidySession } from '../lib/auto-tidy.js'
import { createTools } from '../lib/index.js'
import { saveSettings, loadSettings, normalizeEffort, EFFORT_LEVELS } from '../lib/archive/settings.js'
import { TIDY_PROMPT } from '../lib/command.js'

const CFG = {
  sessionsRoot: 'C:\\fake\\sessions',
  projcacheRoot: 'C:\\fake\\projcache',
  digestBudget: 204800,
}

function tempRoot() {
  return mkdtempSync(join(tmpdir(), 'tabu-spawn-'))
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

/** 假 agent：session.projections 给 contextPressure，model.current 给路由 */
function fakeAgent(id, pressure, { cwd, origin, model } = {}) {
  const agent = {
    id,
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
  return agent
}

/**
 * 假 agents：create 记下参数、造一个子 agent 并返回 { agent, dispose }。
 * failCreate 抛错；failFollowup 让子 agent 的 followup 抛错。
 */
function fakeAgents(list, { failCreate, failFollowup } = {}) {
  const calls = []
  const children = []
  const disposed = []
  const api = {
    list: () => list,
    get: (id) => list.find((a) => a.id === id),
    calls,
    children,
    disposed,
    async create(opts) {
      calls.push(opts)
      if (failCreate) throw new Error(failCreate)
      const child = fakeAgent(opts.sessionId, { pressureTokens: 10, contextWindow: 1000 }, {
        model: { provider: 'deepseek', model: 'deepseek-chat' },
      })
      if (failFollowup) {
        child.followup = () => { throw new Error(failFollowup) }
      }
      children.push(child)
      list.push(child)
      return {
        agent: child,
        dispose: async () => { disposed.push(child.id) },
      }
    },
  }
  return api
}

function service(root, agents, extra = {}) {
  return createAutoTidyService({
    root,
    cfg: { ...CFG, projcacheRoot: join(root, 'none') },
    getAgents: () => agents,
    logPath: join(root, 'auto-tidy.log'),
    now: () => 1_700_000_000_000,
    ...extra,
  })
}

// ───────── 1) 新开会话：提示词进新会话，旧会话一条都没有 ─────────

test('到阈值：新开一个会话，followup 只发给新 handle', async () => {
  const root = tempRoot()
  saveSettings(root, settingsOf(), CFG)
  const old = fakeAgent('session-old', { pressureTokens: 900, contextWindow: 1000 }, {
    cwd: 'C:\\fake\\ws',
    model: { provider: 'deepseek', model: 'deepseek-chat', reasoningEffort: 'max' },
  })
  const agents = fakeAgents([old])
  const svc = service(root, agents)
  const r = await svc.tickOnce()

  assert.equal(r.fired, 1)
  assert.equal(agents.calls.length, 1, '应该只调一次 create')

  const opts = agents.calls[0]
  assert.match(opts.sessionId, /^session-[0-9a-f-]{36}$/, 'sessionId 要照 DSH 的 session-<uuid>')
  assert.equal(opts.agentOptions.provider, 'deepseek')
  assert.equal(opts.agentOptions.model, 'deepseek-chat')
  assert.equal(opts.agentOptions.reasoningEffort, 'low', '等级要用设置里的 low，不是旧会话的 max')
  assert.equal(opts.meta.cwd, 'C:\\fake\\ws', 'cwd 沿用旧会话 header 的 cwd')
  assert.equal(opts.meta.parentSession, 'session-old', 'v2.3.0：整理会话是旧会话的子代理')
  assert.equal(opts.meta.origin, 'subagent', 'v2.3.0：标成子代理，主会话只收完成通知')
  assert.equal(opts.meta.delegationDepth, 1, '根会话派出的子代理深度 = 1')

  assert.equal(old.sent.length, 0, '旧会话一条消息都不能收到')
  assert.equal(agents.children.length, 1)
  const child = agents.children[0]
  assert.equal(child.sent.length, 1)

  const msg = child.sent[0]
  assert.equal(msg.role, 'user')
  assert.match(String(msg.id || ''), /^[0-9a-f-]{36}$/)
  assert.equal(msg.source.kind, 'user')
  assert.equal(msg.content[0].type, 'text')
  const text = msg.content[0].text
  assert.ok(text.includes('session-old'), '提示词里要点名旧会话 id')
  assert.ok(text.includes(opts.sessionId), '提示词里要给出新会话自己的 id')
  assert.ok(text.includes('keepSessionId'), '要交代 keepSessionId 用自己')
  assert.ok(text.includes(TIDY_PROMPT), '基础流程还是 TIDY_PROMPT')

  const status = svc.getStatus()
  assert.equal(status.newSession, true)
  assert.equal(status.effort, 'low')
  assert.equal(status.sessions[0].spawnedSessionId, opts.sessionId)
  assert.equal(status.sessions[0].reason, 'ok', '判定说的是「能整理」')
  assert.equal(status.sessions[0].canTidy, true)
  assert.equal(status.sessions[0].note, 'fired-new-session', '动作结果在 note 里')
  assert.equal(status.runningTidySession, opts.sessionId, '刚开出来的整理会话还活着')
  rmSync(root, { recursive: true, force: true })
})

// ───────── 2) 开关关：退回老路径，不调 create ─────────

test('autoTidyNewSession=false：不建会话，提示词排给当前会话', async () => {
  const root = tempRoot()
  saveSettings(root, settingsOf({ autoTidyNewSession: false }), CFG)
  const old = fakeAgent('session-legacy', { pressureTokens: 900, contextWindow: 1000 }, {
    cwd: 'C:\\fake\\ws', model: { provider: 'deepseek', model: 'deepseek-chat' },
  })
  const agents = fakeAgents([old])
  const svc = service(root, agents)
  const r = await svc.tickOnce()

  assert.equal(r.fired, 1)
  assert.equal(agents.calls.length, 0, '关掉就不该碰 agents.create')
  assert.equal(old.sent.length, 1)
  assert.equal(old.sent[0].content[0].text, TIDY_PROMPT, '老路径的内容一个字都不变')
  assert.equal(svc.getStatus().newSession, false)
  assert.equal(svc.getStatus().sessions[0].spawnedSessionId, '')
  rmSync(root, { recursive: true, force: true })
})

// ───────── 3) create 抛错：退回老路径 + 日志有记录 ─────────

test('create 抛错：退回老路径，旧会话收到提示词，日志里有失败记录', async () => {
  const root = tempRoot()
  saveSettings(root, settingsOf(), CFG)
  const old = fakeAgent('session-boom', { pressureTokens: 900, contextWindow: 1000 }, {
    cwd: 'C:\\fake\\ws', model: { provider: 'deepseek', model: 'deepseek-chat' },
  })
  const agents = fakeAgents([old], { failCreate: 'agent factory 不在' })
  const svc = service(root, agents)
  const r = await svc.tickOnce()

  assert.equal(r.fired, 1, '退回老路径也算触发成功')
  assert.equal(agents.calls.length, 1)
  assert.equal(old.sent.length, 1, '退回后旧会话要收到')
  assert.equal(old.sent[0].content[0].text, TIDY_PROMPT)
  assert.equal(svc.getStatus().sessions[0].reason, 'ok', '判定没错，是执行没成')
  assert.equal(svc.getStatus().sessions[0].note, 'fired-fallback')

  const log = readFileSync(join(root, 'auto-tidy.log'), 'utf8')
  assert.match(log, /新建整理会话失败/)
  assert.match(log, /agent factory 不在/)
  assert.match(log, /退回旧路径/)
  rmSync(root, { recursive: true, force: true })
})

// ───────── 4) agents 没有 create：退回老路径 ─────────

test('宿主没有 agents.create：退回老路径，不抛', async () => {
  const root = tempRoot()
  saveSettings(root, settingsOf(), CFG)
  const old = fakeAgent('session-nocreate', { pressureTokens: 900, contextWindow: 1000 }, {
    model: { provider: 'deepseek', model: 'deepseek-chat' },
  })
  const agents = { list: () => [old], get: (id) => (id === old.id ? old : undefined) }
  const svc = service(root, agents)
  const r = await svc.tickOnce()

  assert.equal(r.fired, 1)
  assert.equal(old.sent.length, 1)
  assert.match(readFileSync(join(root, 'auto-tidy.log'), 'utf8'), /agents\.create/)
  rmSync(root, { recursive: true, force: true })
})

// ───────── 5) 建出来但 followup 抛错：退回老路径，并且收拾掉那个空会话 ─────────

test('新会话 followup 抛错：dispose 掉，退回老路径', async () => {
  const root = tempRoot()
  saveSettings(root, settingsOf(), CFG)
  const old = fakeAgent('session-halffail', { pressureTokens: 900, contextWindow: 1000 }, {
    model: { provider: 'deepseek', model: 'deepseek-chat' },
  })
  const agents = fakeAgents([old], { failFollowup: 'inbox closed' })
  const svc = service(root, agents)
  const r = await svc.tickOnce()

  assert.equal(r.fired, 1)
  assert.equal(agents.children.length, 1)
  assert.deepEqual(agents.disposed, [agents.children[0].id], '半成品会话要 dispose')
  assert.equal(old.sent.length, 1)
  assert.match(readFileSync(join(root, 'auto-tidy.log'), 'utf8'), /往新会话排提示词失败/)
  rmSync(root, { recursive: true, force: true })
})

// ───────── 6) effort=auto：不传 reasoningEffort ─────────

test('effort=auto：agentOptions 里不带 reasoningEffort', async () => {
  const root = tempRoot()
  saveSettings(root, settingsOf({ autoTidyEffort: 'auto' }), CFG)
  const old = fakeAgent('session-auto', { pressureTokens: 900, contextWindow: 1000 }, {
    model: { provider: 'deepseek', model: 'deepseek-chat' },
  })
  const agents = fakeAgents([old])
  const svc = service(root, agents)
  await svc.tickOnce()

  assert.equal(agents.calls.length, 1)
  assert.equal('reasoningEffort' in agents.calls[0].agentOptions, false)
  rmSync(root, { recursive: true, force: true })
})

// ───────── 7) 设置：默认值 / 白名单 / 非法夹回 low ─────────

test('settings：autoTidyNewSession 默认 true，autoTidyEffort 默认 low', () => {
  const root = tempRoot()
  const st = loadSettings(root, CFG)
  assert.equal(st.autoTidyNewSession, true)
  assert.equal(st.autoTidyEffort, 'low')
  rmSync(root, { recursive: true, force: true })
})

test('settings：两个新键 roundtrip，false 不被默认值吃掉', () => {
  const root = tempRoot()
  const w = saveSettings(root, { autoTidyNewSession: false, autoTidyEffort: 'medium' }, CFG)
  assert.equal(w.ok, true)
  const st = loadSettings(root, CFG)
  assert.equal(st.autoTidyNewSession, false)
  assert.equal(st.autoTidyEffort, 'medium')
  rmSync(root, { recursive: true, force: true })
})

test('settings：非法 effort 夹回 low（保存和读盘两条路）', () => {
  const root = tempRoot()
  saveSettings(root, { autoTidyEffort: 'ULTRA' }, CFG)
  assert.equal(loadSettings(root, CFG).autoTidyEffort, 'low')
  saveSettings(root, { autoTidyEffort: '  MINIMAL ' }, CFG)
  assert.equal(loadSettings(root, CFG).autoTidyEffort, 'minimal', '大小写/空格要归一')
  const raw = readFileSync(join(root, '整理设置.json'), 'utf8')
  assert.match(raw, /"autoTidyEffort": "minimal"/)
  rmSync(root, { recursive: true, force: true })
})

test('effort 白名单就是那七个，normalizeEffort 认大小写', () => {
  assert.deepEqual([...EFFORT_LEVELS], ['off', 'minimal', 'low', 'medium', 'high', 'max', 'auto'])
  assert.equal(normalizeEffort('HIGH'), 'high')
  assert.equal(normalizeEffort('bogus'), 'low')
  assert.equal(normalizeEffort(undefined), 'low')
  assert.equal(normalizeEffort('', 'medium'), 'medium')
})

test('tidySettingsOf：认两种键名，未知 effort 夹回 low', () => {
  assert.equal(tidySettingsOf({ autoTidyNewSession: false }).newSession, false)
  assert.equal(tidySettingsOf({ newSession: false }).newSession, false)
  assert.equal(tidySettingsOf({}).newSession, true)
  assert.equal(tidySettingsOf({ autoTidyEffort: 'max' }).effort, 'max')
  assert.equal(tidySettingsOf({ effort: 'minimal' }).effort, 'minimal')
  assert.equal(tidySettingsOf({ autoTidyEffort: 'nope' }).effort, 'low')
})

// ───────── 8) 状态工具把两个新字段吐出来 ─────────

test('mem_auto_tidy_status：newSession / effort / spawnedSessionId', async () => {
  const root = tempRoot()
  saveSettings(root, settingsOf({ autoTidyEffort: 'medium' }), CFG)
  const old = fakeAgent('session-tool', { pressureTokens: 900, contextWindow: 1000 }, {
    cwd: 'C:\\fake\\ws', model: { provider: 'deepseek', model: 'deepseek-chat' },
  })
  const agents = fakeAgents([old])
  const svc = service(root, agents)
  await svc.tickOnce()

  const tool = createTools(root, CFG, svc).find((t) => t.name === 'mem_auto_tidy_status')
  const out = await tool.execute({})
  assert.equal(out.ok, true)
  assert.equal(out.newSession, true)
  assert.equal(out.effort, 'medium')
  assert.equal(out.sessions[0].spawnedSessionId, agents.calls[0].sessionId)
  assert.match(out.text, /新开一个会话/)
  rmSync(root, { recursive: true, force: true })
})

// ───────── 9) v0.9.4：整理会话自己再满也会触发，由模型判断要不要动 ─────────

test('整理会话自己再满：机械条件满足就触发，提示词让它先自己判断', async () => {
  const root = tempRoot()
  saveSettings(root, settingsOf(), CFG)
  const old = fakeAgent('session-root', { pressureTokens: 900, contextWindow: 1000 }, {
    model: { provider: 'deepseek', model: 'deepseek-chat' },
  })
  const agents = fakeAgents([old])
  const svc = service(root, agents)
  await svc.tickOnce()
  assert.equal(agents.calls.length, 1)

  const child = agents.children[0]
  child.session.projections = {
    faceOf(key) {
      return { getSnapshot: () => (key === 'contextPressure' ? { pressureTokens: 950, contextWindow: 1000 } : undefined) }
    },
  }
  const r2 = await svc.tickOnce()
  assert.equal(r2.fired, 1, '「有整理在跑」不再是插件拦触发的理由')
  assert.equal(agents.calls.length, 2)
  const grandchild = agents.children[1]
  assert.match(grandchild.sent[0].content[0].text, /^先自己判断现在能不能整理/)
  const status2 = svc.getStatus()
  assert.equal(status2.runningTidySession, agents.children[0].id, '状态里仍然看得到在跑的整理会话')
  rmSync(root, { recursive: true, force: true })
})

// ───────── 10) 纯函数：只有绝对路径才进 meta.cwd ─────────

test('spawnTidySession：相对 cwd 不塞进 meta；没有路由就不建会话', async () => {
  let created = 0
  const agents = {
    list: () => [],
    async create() { created += 1; return { agent: { followup() {} } } },
  }
  const r1 = await spawnTidySession({
    agents,
    oldAgent: { session: { header: { cwd: 'relative\\dir' } }, model: { current: () => ({ provider: 'p', model: 'm' }) } },
    oldSessionId: 'session-a',
    settings: { autoTidyEffort: 'low' },
  })
  assert.equal(r1.ok, true)
  assert.equal(created, 1)

  const r2 = await spawnTidySession({
    agents,
    oldAgent: { session: { header: {} } },
    oldSessionId: 'session-b',
    settings: {},
  })
  assert.equal(r2.ok, false)
  assert.match(r2.note, /provider\/model/)
  assert.equal(created, 1, '没有路由就不该 create')
})
