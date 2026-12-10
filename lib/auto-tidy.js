/**
 * v0.9 自动整理：宿主侧巡检上下文占用，到阈值就起一个**独立会话**去跑整理。
 *
 * 只做四件事：
 *   1. 每 60 秒读一遍「整理设置.json」和每个根会话的 contextPressure；
 *   2. 到阈值（默认 85%）且不在冷却里，按 autoTidyNewSession 决定：
 *      - 开（默认）：ctx.agents.create 新会话（cwd/模型沿用旧会话，effort 用设置里的），
 *        把整理提示词 followup 到**新会话**；旧会话一条消息都不收；
 *      - 关：退回 v0.8 老行为，enqueueTidy 排给当前会话；
 *   3. 新会话起不来（服务缺失 / create 抛错 / followup 失败）→ 记日志 + 退回老行为，巡检不挂；
 *   4. 把状态留给 mem_auto_tidy_status / GET /api/tabularium/auto-tidy 排查。
 *
 * 红线：不 cancel 任何 turn；不自动执行删除；只排提示词，删不删仍由人点。
 */

import { randomUUID } from 'node:crypto'
import { join } from 'node:path'
import { readText, writeTextAtomic } from './archive/longpath.js'
import {
  loadSettings, normalizeEffort, EFFORT_LEVELS, DEFAULT_EFFORT, normalizeWorkspaceId,
} from './archive/settings.js'
import { childTidyPrompt, enqueueTidy, sendTidy } from './command.js'
import { listSessions } from './archive/plan.js'

export const TICK_INTERVAL_MS = 60_000
export const LOG_MAX_LINES = 200
export const AUTO_DEFAULTS = Object.freeze({
  on: true,
  percent: 85,
  cooldownMin: 180,
  newSession: true,
  effort: DEFAULT_EFFORT,
  allOthers: false,
  // v2.0.3：压缩后占比会掉回 20%，所以再加一条按日志体积 / 轮数的触发
  byVolume: true,
  minMB: 8,
  minTurns: 150,
  // v2.0.4：累计 token（压缩不会把它压小；0 = 不按 token 判）
  minTotalTokens: 1500000,
  // v2.1.0：整理会话挂到哪个工作区（'' = 不挂，落「未分组」）
  workspaceId: '',
})
export const MB = 1024 * 1024
/** DSH 自己的会话 id 形态（dsh-api-session-controller: brand(`session-${randomUUID()}`)） */
export const SESSION_ID_PREFIX = 'session-'
export { EFFORT_LEVELS, DEFAULT_EFFORT }

/** 判定原因 → 中文（状态文案用；面板 client.js 里有一份同样的）。 */
export const REASON_TEXT = Object.freeze({
  ok: '可以',
  'below-threshold': '没到阈值',
  'task-in-progress': '有大任务在跑，等你确认',
  cooldown: '冷却中',
  'no-context-window': '读不到占用',
  volume: '按体积触发',
})

function clampInt(v, lo, hi, dflt) {
  const n = Number.parseInt(String(v ?? ''), 10)
  if (!Number.isFinite(n)) return dflt
  return Math.min(hi, Math.max(lo, n))
}

function asBool(v, dflt) {
  if (typeof v === 'boolean') return v
  if (v === 0 || v === 1) return v === 1
  if (typeof v === 'string') {
    const s = v.trim().toLowerCase()
    if (s === 'true' || s === '1' || s === 'on' || s === 'yes') return true
    if (s === 'false' || s === '0' || s === 'off' || s === 'no') return false
  }
  return dflt
}

/** 设置对象 → 判定用的五个数；两种键名都认，缺的用默认值。 */
export function tidySettingsOf(settings) {
  const s = settings && typeof settings === 'object' ? settings : {}
  const on = s.autoTidyOn !== undefined
    ? asBool(s.autoTidyOn, AUTO_DEFAULTS.on)
    : s.on !== undefined ? asBool(s.on, AUTO_DEFAULTS.on) : AUTO_DEFAULTS.on
  const percentRaw = s.autoTidyPercent !== undefined ? s.autoTidyPercent : s.percent
  const cooldownRaw = s.autoTidyCooldownMin !== undefined ? s.autoTidyCooldownMin : s.cooldownMin
  const newSession = s.autoTidyNewSession !== undefined
    ? asBool(s.autoTidyNewSession, AUTO_DEFAULTS.newSession)
    : s.newSession !== undefined ? asBool(s.newSession, AUTO_DEFAULTS.newSession) : AUTO_DEFAULTS.newSession
  const effortRaw = s.autoTidyEffort !== undefined ? s.autoTidyEffort : s.effort
  // v0.11.0：整理用的模型（两个都非空才生效；空 = 沿用旧会话）
  const provider = typeof s.autoTidyProvider === 'string' ? s.autoTidyProvider.trim() : ''
  const model = typeof s.autoTidyModel === 'string' ? s.autoTidyModel.trim() : ''
  // v0.9.2 整理范围（键就叫 tidyAllOthers，别跟 autoTidy 前缀混）
  const allOthers = s.tidyAllOthers !== undefined
    ? asBool(s.tidyAllOthers, AUTO_DEFAULTS.allOthers)
    : s.allOthers !== undefined ? asBool(s.allOthers, AUTO_DEFAULTS.allOthers) : AUTO_DEFAULTS.allOthers
  // v2.0.3：体积触发（默认开；阈值默认 20 MB / 300 轮）
  const byVolume = s.autoTidyByVolume !== undefined
    ? asBool(s.autoTidyByVolume, AUTO_DEFAULTS.byVolume)
    : AUTO_DEFAULTS.byVolume
  // v2.1.0：工作区只认 36 位 uuid；手改坏了当「不挂」，不拦整理
  const workspaceId = normalizeWorkspaceId(s.autoTidyWorkspaceId)
  return {
    on,
    percent: clampInt(percentRaw, 1, 99, AUTO_DEFAULTS.percent),
    cooldownMin: clampInt(cooldownRaw, 5, 1440, AUTO_DEFAULTS.cooldownMin),
    newSession,
    effort: normalizeEffort(effortRaw, AUTO_DEFAULTS.effort),
    allOthers,
    provider,
    model,
    byVolume,
    minMB: clampInt(s.autoTidyMinMB, 1, 10240, AUTO_DEFAULTS.minMB),
    minTurns: clampInt(s.autoTidyMinTurns, 1, 100000, AUTO_DEFAULTS.minTurns),
    minTotalTokens: clampInt(s.autoTidyMinTotalTokens, 0, 1000000000000, AUTO_DEFAULTS.minTotalTokens),
    workspaceId,
  }
}

/** 百万 / 千 的短写法，状态文字用：2104863 → 2.1M */
export function fmtTokens(n) {
  const v = Number(n) || 0
  if (v >= 1_000_000) return (v / 1_000_000).toFixed(1) + 'M'
  if (v >= 1_000) return Math.round(v / 1_000) + 'k'
  return String(v)
}

/**
 * v2.0.4：从 projcache 读累计 token 和「压缩次数近似值」。
 * 累计 = uncachedInputTokens + outputTokens（cacheRead 不算，压缩也不会把它清零）。
 * 读不到 / JSON 坏 / 字段缺失 → 0，不抛错。
 * @returns {{totalTokens:number, compactCount:number, known:boolean}}
 */
export function readTokenUsage(projcacheRoot, sessionId) {
  const empty = { totalTokens: 0, compactCount: 0, known: false }
  if (!projcacheRoot || !sessionId) return empty
  try {
    const text = readText(join(projcacheRoot, String(sessionId) + '.json'))
    if (!text) return empty
    const data = JSON.parse(text)
    const rows = data && data.record && data.record.rows ? data.record.rows : {}
    const totals = rows.tokenUsage && rows.tokenUsage.val && rows.tokenUsage.val.totals
    if (!totals || typeof totals !== 'object') return empty
    const uncached = Number(totals.uncachedInputTokens) || 0
    const output = Number(totals.outputTokens) || 0
    const systems = rows.contextBreakdown && rows.contextBreakdown.val
      ? rows.contextBreakdown.val.systems
      : null
    return {
      totalTokens: Math.max(0, uncached + output),
      compactCount: Array.isArray(systems) ? systems.length : 0,
      known: true,
    }
  } catch {
    return empty
  }
}

/**
 * 纯判定：该不该排这条整理提示词（给调用方和测试用，返回布尔）。
 *
 * @param {object} input
 * @param {number|null|undefined} input.ratio 上下文占用比例（0–1+）；null = 缺 contextWindow
 * @param {number} input.now 当前时间（毫秒）
 * @param {number|null} input.lastFired 上次触发时间（毫秒）
 * @param {object} input.settings 整理设置（autoTidyOn / autoTidyPercent / autoTidyCooldownMin）
 * @returns {boolean}
 */
export function shouldAutoTidy(input = {}) {
  return decideAutoTidy(input).fire
}

/** 判定原因的封闭集合：机械条件 + 大任务在跑（忙闲 / 整理占用不在这里）。 */
export const TIDY_REASONS = Object.freeze([
  'ok',
  'below-threshold',
  'task-in-progress',
  'cooldown',
  'no-context-window',
])

/**
 * 核心判定：**机械条件上现在能不能整理**。
 *
 * 只判插件读得懂的机械事实：读不到占用、没到阈值、还在冷却，外加一条
 * 「会话里还有大任务在跑」（v0.9.5：plan 投影 active，或 todos 里还有 pending / in_progress）——
 * 那种时候模型只是刚输出完、这一刻没在算，自动整理会打断它，所以要等人确认。
 *
 * 「旧会话有没有正在跑的 turn」「是不是已经有整理会话在跑」仍然交给**模型**判断——
 * 新会话的提示词第一句就是让它先看这两件事，不合适就只回「先等」；这两条在状态里只做展示。
 *
 * 判定顺序：
 *   1. 读不到占用 → no-context-window（不猜）
 *   2. 没到阈值   → below-threshold
 *   3. 有大任务在跑 → task-in-progress（v0.9.5：plan.active 或 todos 还有没做完的）
 *   4. 同一个会话还在冷却 → cooldown
 *   5. 都过了 → ok
 *
 * @param {object} input
 * @param {number|null|undefined} input.ratio 上下文占用比例（0–1+）；null = 缺 contextWindow
 * @param {number} [input.percent] 阈值百分比，默认 85
 * @param {number} [input.now] 当前时间（毫秒）
 * @param {number|null} [input.lastFired] 上次触发时间（毫秒）
 * @param {number} [input.cooldownMin] 冷却分钟，默认 180
 * @param {boolean} [input.taskActive] 会话里是否还有大任务在跑（plan.active / 未完成 todos）；读不到传 false
 * @returns {{ok: boolean, reason: string}}
 */
export function canTidyNow({ ratio, percent, now, lastFired, cooldownMin, taskActive, volume } = {}) {
  const pct = clampInt(percent, 1, 99, AUTO_DEFAULTS.percent)
  const cool = clampInt(cooldownMin, 5, 1440, AUTO_DEFAULTS.cooldownMin)
  const vol = volume && typeof volume === 'object' ? volume : {}

  // v2.0.3：两条任一满足就触发——
  //   1) pressureTokens / contextWindow ≥ autoTidyPercent（老路）
  //   2) 日志 ≥ autoTidyMinMB MB 或 轮数 ≥ autoTidyMinTurns（按体积；开关关掉就不参与）
  const byVolume = vol.byVolume === true
  const minMB = Number(vol.minMB) > 0 ? Number(vol.minMB) : AUTO_DEFAULTS.minMB
  const minTurns = Number(vol.minTurns) > 0 ? Number(vol.minTurns) : AUTO_DEFAULTS.minTurns
  const minTotalTokens = Number(vol.minTotalTokens) >= 0 ? Number(vol.minTotalTokens) : AUTO_DEFAULTS.minTotalTokens
  const logBytes = Number(vol.logBytes) || 0
  const turns = Number(vol.turns) || 0
  const totalTokens = Number(vol.totalTokens) || 0
  const tokenHit = minTotalTokens > 0 && totalTokens >= minTotalTokens
  // v2.0.4：累计 token 也算体积触发（压缩后占比掉下来、日志不大，但累计用量很大）
  const volumeHit = byVolume && (logBytes >= minMB * MB || turns >= minTurns || tokenHit)

  const r = Number(ratio)
  const contextKnown = ratio !== null && ratio !== undefined && Number.isFinite(r) && r >= 0
  const contextHit = contextKnown && r >= pct / 100
  if (!contextHit && !volumeHit) {
    // 读不到占用时，如果体积也没到，仍然报「读不到占用」——不猜
    if (!contextKnown) return { ok: false, reason: 'no-context-window' }
    return { ok: false, reason: 'below-threshold' }
  }
  if (taskActive === true) return { ok: false, reason: 'task-in-progress' }

  const at = Number.isFinite(Number(now)) ? Number(now) : Date.now()
  const last = Number(lastFired)
  if (Number.isFinite(last) && last > 0 && at - last < cool * 60_000) {
    return { ok: false, reason: 'cooldown' }
  }
  // 占比也到线就还是 ok；只有体积把它顶上来的才报 volume
  return { ok: true, reason: volumeHit && !contextHit ? 'volume' : 'ok' }
}

/**
 * 会话忙不忙：优先读 agent.status（'running' = 正在跑 turn，等审批/等回答也算）。
 * v1.0.5：未知状态一律按"忙"算（busy:true, known:false）——未知不得默认成空闲；
 * 要不要动手仍由 canTidyNow 决定，这个值只做展示。
 * @returns {{busy: boolean, known: boolean}}
 */
export function busyOf(agent) {
  const status = agent && agent.status
  if (status === 'running') return { busy: true, known: true }
  if (status === 'idle') return { busy: false, known: true }
  return { busy: true, known: false }
}

/**
 * 整理会话「空闲多久就不算在跑」。
 *
 * 为什么需要它：本机 DSH 不会因为关会话/整理结束就 dispose agent（grep 过
 * dsh-api-session-controller，没有 handle.dispose；workspace/session-stop 只 cancel turn），
 * 所以 agents.get(整理会话) 会一直拿得到。只按「还活着」判，第一次整理之后自动整理就永远被挡住。
 * 折中：真的在跑（status='running'）就一直算；空闲超过这个时长，当成「整理跑完在等人」，不再挡。
 * 想回到字面规则就把这个值改成 Infinity。
 */
export const TIDY_IDLE_MS = 30 * 60_000

/** todos 里这两种状态算「还没做完」 */
export const TASK_TODO_STATES = Object.freeze(['pending', 'in_progress'])

/** todos 的 wire 形状是数组（也可能被包成 {items}/{todos}）；统一成数组 */
export function normalizeTodos(v) {
  if (Array.isArray(v)) return v
  if (v && typeof v === 'object') {
    if (Array.isArray(v.items)) return v.items
    if (Array.isArray(v.todos)) return v.todos
  }
  return []
}

/** 从 projection 门面读一个键：face.getSnapshot() 或 face.get(key)；读不到返回 null */
function faceValueOf(store, key) {
  if (!store || typeof store.faceOf !== 'function') return null
  try {
    const face = store.faceOf(key)
    if (!face) return null
    if (typeof face.getSnapshot === 'function') {
      const v = face.getSnapshot()
      if (v !== undefined && v !== null) return v
    }
    if (typeof face.get === 'function') {
      const v = face.get(key)
      if (v !== undefined && v !== null) return v
    }
  } catch {
    /* 门面坏了就当没有，下一层兜底 */
  }
  return null
}

/**
 * 读「这个会话里还有没有大任务在跑」。
 *
 * 机械信号（不猜语气）：
 *   - plan 投影：active === true（plan-mode 的 wire 视图就是 { active, pending }）
 *   - todos 投影：任一条 status 是 pending / in_progress（全 completed 就不算）
 *
 * 读法照 contextPressure 那套兜底：先 session.projections.faceOf(key)，
 * 再 ctx.sessionProjections.snapshot(session, ['plan','todos'])，都没有就当**读不到 → 不拦**。
 *
 * @param {object|null} session
 * @param {{sessionProjections?: object}} [options]
 * @returns {{active:boolean, plan:boolean, todos:boolean, known:boolean, source:string, todoCount:number}}
 */
export function taskSignalOf(session, options = {}) {
  let plan = null
  let todos = null
  let source = ''

  const store = session && session.projections
  if (store && typeof store.faceOf === 'function') {
    plan = faceValueOf(store, 'plan')
    todos = faceValueOf(store, 'todos')
    if (plan !== null || todos !== null) source = 'session.projections'
  }

  const svc = options.sessionProjections
  if (plan === null && todos === null && svc && typeof svc.snapshot === 'function') {
    try {
      const cut = svc.snapshot(session, ['plan', 'todos'])
      const values = cut && typeof cut === 'object' && cut.values && typeof cut.values === 'object'
        ? cut.values
        : cut
      if (values && typeof values === 'object') {
        if (values.plan !== undefined && values.plan !== null) plan = values.plan
        if (values.todos !== undefined && values.todos !== null) todos = values.todos
        if (plan !== null || todos !== null) source = 'sessionProjections'
      }
    } catch {
      /* 服务不可用就按读不到处理 */
    }
  }

  const planActive = Boolean(plan && typeof plan === 'object' && plan.active === true)
  const list = normalizeTodos(todos)
  const todoActive = list.some((t) => t && TASK_TODO_STATES.includes(String(t.status)))
  return {
    active: planActive || todoActive,
    plan: planActive,
    todos: todoActive,
    known: plan !== null || todos !== null,
    source,
    todoCount: list.length,
  }
}

/**
 * 本进程 spawn 出去的整理会话里，还有哪些算「正在跑」。
 * - agents.get 拿不到 → 已经没了，从集合里删掉（自然消失，不用额外清理）
 * - 还活着但空闲超过 idleMs → 不算在跑（整理已结束，在等人回话）
 * - 没报 status 的（假 agent / 旧宿主）→ 当在跑，只靠「活着」判断
 *
 * @param {Set<string>} ids
 * @param {object|null} agentsSvc
 * @param {{now?:number, idleMs?:number, lastActive?:Map<string,number>}} [opts]
 * @returns {string[]}
 */
export function aliveTidySessions(ids, agentsSvc, opts = {}) {
  const alive = []
  if (!(ids instanceof Set)) return alive
  const now = Number.isFinite(Number(opts.now)) ? Number(opts.now) : Date.now()
  const idleMs = opts.idleMs === undefined ? TIDY_IDLE_MS : opts.idleMs
  const lastActive = opts.lastActive instanceof Map ? opts.lastActive : null
  for (const id of [...ids]) {
    let agent = null
    try {
      agent = agentsSvc && typeof agentsSvc.get === 'function' ? agentsSvc.get(id) : null
    } catch {
      agent = null
    }
    if (!agent) {
      ids.delete(id)
      if (lastActive) lastActive.delete(id)
      continue
    }
    const status = agent && agent.status
    if (lastActive && status === 'running') lastActive.set(id, now)
    if (status === 'idle' && Number.isFinite(idleMs) && lastActive && lastActive.has(id)) {
      if (now - lastActive.get(id) >= idleMs) continue
    }
    alive.push(id)
  }
  return alive
}

/**
 * v0.8 的老入口（开着/关着 + 触发与否）；v0.9.1 起内部走 canTidyNow，
 * 只是把开关和『ok』映射回 {fire, reason}，老调用方和测试不用改。
 * @returns {{fire:boolean, reason:string}}
 */
export function decideAutoTidy({ ratio, now, lastFired, settings, volume } = {}) {
  const s = tidySettingsOf(settings)
  if (!s.on) return { fire: false, reason: 'off' }
  // 体积开关 / 阈值以设置对象为准；volume 只提供这一轮的日志事实
  const v = { logBytes: 0, turns: 0, totalTokens: 0, ...(volume || {}) }
  v.byVolume = s.byVolume
  v.minMB = s.minMB
  v.minTurns = s.minTurns
  v.minTotalTokens = s.minTotalTokens
  const d = canTidyNow({
    ratio,
    percent: s.percent,
    now,
    lastFired,
    cooldownMin: s.cooldownMin,
    taskActive: false,
    volume: v,
  })
  return { fire: d.ok, reason: d.ok ? 'fire' : d.reason }
}

function numOrNull(v) {
  if (v === null || v === undefined || v === '') return null
  const n = Number(v)
  return Number.isFinite(n) ? n : null
}

function unwrapProjection(v) {
  if (v === null || v === undefined) return null
  if (typeof v !== 'object' || Array.isArray(v)) return null
  // 有的实现把值包在 { value } 或 { values: { contextPressure } } 里
  if (v.contextPressure && typeof v.contextPressure === 'object') return v.contextPressure
  if (v.values && typeof v.values === 'object') {
    return v.values.contextPressure && typeof v.values.contextPressure === 'object'
      ? v.values.contextPressure
      : null
  }
  if (v.value && typeof v.value === 'object') return unwrapProjection(v.value)
  return v
}

/** 从会话对象上的 projection store 读 contextPressure；读不到返回 null。 */
export function snapshotFromStore(store) {
  if (!store || typeof store !== 'object') return null
  try {
    if (typeof store.faceOf === 'function') {
      const face = store.faceOf('contextPressure')
      if (face && typeof face.getSnapshot === 'function') {
        const v = unwrapProjection(face.getSnapshot())
        if (v) return v
      }
      if (face && typeof face.get === 'function') {
        const v = unwrapProjection(face.get('contextPressure'))
        if (v) return v
      }
    }
    if (typeof store.getSnapshot === 'function') {
      const v = unwrapProjection(store.getSnapshot())
      if (v) return v
    }
    if (typeof store.get === 'function') {
      const v = unwrapProjection(store.get('contextPressure'))
      if (v) return v
    }
  } catch {
    /* 投影坏了就当没有，下一层兜底 */
  }
  return null
}

/**
 * 读一个会话的上下文占用。
 *
 * 顺序：session.projections → sessionProjections.snapshot（wire 视图）→ tokenMeter
 * → 最后用 session_projcache 里的 contextPressure 状态补 surfaceTokens。
 * 返回 ratio 为 null 表示不能判定（缺 contextWindow / 缺投影），调用方跳过。
 */
export function readPressure(agent, options = {}) {
  const session = options.session || agent?.session || agent?.agent?.session
  if (!session) return { ratio: null, reason: 'no-session' }
  const sessionId = String(session.id || session.header?.id || agent?.id || '')
  const projectionService = options.sessionProjections
  const tokenMeter = options.tokenMeter

  let snap = null
  let source = ''

  // 1) 需求里写的那条路：agent.session.projections.faceOf('contextPressure')
  snap = snapshotFromStore(session.projections) || snapshotFromStore(agent?.projections)
  if (snap) source = 'session.projections'

  // 2) 宿主真实的服务：ctx.sessionProjections.snapshot(session)（这是 wire 视图）
  if (!snap && projectionService && typeof projectionService.snapshot === 'function') {
    try {
      const cut = projectionService.snapshot(session, ['contextPressure'])
      const v = unwrapProjection(cut)
      if (v) { snap = v; source = 'sessionProjections' }
    } catch {
      /* 服务不可用就继续往下 */
    }
  }

  // 3) tokenMeter.contextPressure(session)：只有 pressureTokens / contextWindow
  if (!snap && tokenMeter && typeof tokenMeter.contextPressure === 'function') {
    try {
      const v = unwrapProjection(tokenMeter.contextPressure(session))
      if (v) { snap = v; source = 'tokenMeter' }
    } catch {
      /* 同上 */
    }
  }

  // 4) 缓存兜底：session_projcache 的 contextPressure.val 是状态，带 surfaceTokens。
  //    只有 live 缺 contextWindow 或一个 token 数都拿不到时才读盘，别每分钟把每个会话的缓存都读一遍。
  let cached = null
  const liveHasContext = snap && numOrNull(snap.contextWindow) !== null && numOrNull(snap.contextWindow) > 0
  const liveHasTokens = snap && (numOrNull(snap.pressureTokens) !== null || numOrNull(snap.surfaceTokens) !== null)
  if ((!liveHasContext || !liveHasTokens) && options.projcacheRoot && sessionId) {
    try {
      const text = readText(join(options.projcacheRoot, sessionId + '.json'))
      if (text) {
        const data = JSON.parse(text)
        const v = data?.record?.rows?.contextPressure?.val
        if (v && typeof v === 'object') cached = v
      }
    } catch {
      /* 缓存坏了就只靠 live */
    }
  }

  const live = snap || {}
  const merged = { ...(cached || {}) }
  for (const [key, value] of Object.entries(live)) {
    if (value !== undefined) merged[key] = value
  }
  if (!snap && cached) source = 'projcache'
  else if (cached && (live.pressureTokens === undefined || live.surfaceTokens === undefined)) {
    source = source ? source + '+projcache' : 'projcache'
  }

  const contextWindow = numOrNull(merged.contextWindow)
  const pressureTokens = numOrNull(merged.pressureTokens)
  const surfaceTokens = numOrNull(merged.surfaceTokens)
  const projectedTokens = numOrNull(merged.projectedTokens)

  const base = { sessionId, contextWindow, pressureTokens, surfaceTokens, projectedTokens, source }
  if (contextWindow === null || contextWindow <= 0) {
    return { ...base, ratio: null, reason: 'no-context-window' }
  }
  const numerator = pressureTokens !== null ? pressureTokens : surfaceTokens
  if (numerator === null) return { ...base, ratio: null, reason: 'no-tokens' }
  const ratio = numerator / contextWindow
  return {
    ...base,
    ratio,
    percent: ratio * 100,
    tokensSource: pressureTokens !== null ? 'pressureTokens' : 'surfaceTokens',
    reason: 'ok',
  }
}

/** 把日志截到最多 200 行（滚动覆盖），任何异常都吞掉：日志不能拖垮巡检。 */
export function appendLog(logPath, line) {
  if (!logPath) return
  try {
    const old = readText(logPath) || ''
    const lines = old.replace(/^\uFEFF/, '').split('\n').map((s) => s.replace(/\r$/, '')).filter((s) => s.length > 0)
    lines.push(String(line ?? ''))
    writeTextAtomic(logPath, lines.slice(-LOG_MAX_LINES).join('\n') + '\n')
  } catch {
    /* 日志写不进去也不影响巡检 */
  }
}

function shortId(id) {
  const s = String(id || '')
  return s.length > 28 ? s.slice(0, 22) + '…' : s
}

function fmtPercent(v) {
  const n = Number(v)
  return Number.isFinite(n) && n >= 0 ? (n * 100).toFixed(1) + '%' : '—'
}

/** Windows 盘符路径 / UNC / POSIX 绝对路径才算数；相对路径不塞进 meta.cwd（DSH 只收绝对的）。 */
export function isAbsolutePath(p) {
  const s = typeof p === 'string' ? p.trim() : ''
  if (!s) return false
  if (/^[A-Za-z]:[\\/]/.test(s)) return true
  if (s.startsWith('\\\\')) return true
  return s.startsWith('/')
}

/** agent.model.current() → { provider, model }；拿不到返回 null（不猜）。 */
export function selectionOf(agent) {
  try {
    const model = agent && agent.model
    const sel = model && typeof model.current === 'function' ? model.current() : null
    if (sel && sel.provider && sel.model) {
      return { provider: String(sel.provider), model: String(sel.model) }
    }
  } catch {
    /* 路由读不出来就当没有 */
  }
  return null
}

/** 当前旧会话没有可用路由时：从活着的根会话里随机挑一个有的（只挑，不改任何会话）。 */
export function pickLiveSelection(agents, random = Math.random) {
  const list = agents && typeof agents.list === 'function' ? agents.list() : null
  if (!Array.isArray(list)) return null
  const candidates = []
  for (const entry of list) {
    const agent = entry && entry.agent ? entry.agent : entry
    const sel = selectionOf(agent)
    if (sel) candidates.push(sel)
  }
  if (!candidates.length) return null
  const i = Math.floor(random() * candidates.length) % candidates.length
  return candidates[i]
}

/** 新会话 id：照 DSH 的 `session-${randomUUID()}`。 */
export function makeSessionId() {
  return SESSION_ID_PREFIX + randomUUID()
}

/** 工作区找不到时，日志里那句「为什么」 */
export const WORKSPACE_MISS_TEXT = Object.freeze({
  none: '设置里没选工作区',
  'no-service': '宿主没挂 workspaceRegistry',
  'list-failed': 'workspaceRegistry.list() 读不出来',
  'not-found': 'workspaceRegistry.list() 里没有这个 id',
  'bad-path': '这个工作区的 path 不是绝对路径',
})

/**
 * v2.1.0：设置里选的工作区 → 实体 + 路径。只从 registry.list() 里找，找不到就退回。
 *
 * 为什么必须从 list() 里拿实体、而不是自己拿 path 去 create：
 * 宿主 attachSession 会校验会话 header 的 cwd（realpath 后）必须等于 entity.path，
 * 所以 cwd 只能用实体上的 path；顺序也只能是「先 create(cwd=path)，再 attach」。
 *
 * @returns {{entity:object|null, path:string, reason:string}} reason = ok / none / no-service / list-failed / not-found / bad-path
 */
export function findWorkspace(registry, workspaceId) {
  const want = normalizeWorkspaceId(workspaceId)
  if (!want) return { entity: null, path: '', reason: 'none' }
  if (!registry || typeof registry.list !== 'function') {
    return { entity: null, path: '', reason: 'no-service' }
  }
  let list = null
  try { list = registry.list() } catch { list = null }
  if (!Array.isArray(list)) return { entity: null, path: '', reason: 'list-failed' }
  const exact = list.find((w) => w && String(w.id) === want)
  const loose = exact || list.find((w) => w && String(w.id).toLowerCase() === want.toLowerCase())
  if (!loose) return { entity: null, path: '', reason: 'not-found' }
  const path = typeof loose.path === 'string' ? loose.path.trim() : ''
  if (!isAbsolutePath(path)) return { entity: null, path: '', reason: 'bad-path' }
  return { entity: loose, path, reason: 'ok' }
}

/**
 * v2.1.0：把刚建出来的会话登记进工作区；失败重试一次（默认隔 100ms），仍失败就返回 ok:false。
 * 只负责「登记这一次」，不抛错——调用方据此写日志、继续整理。
 *
 * 为什么要重试：attachSession 会去读会话 header 校验 cwd，而 create 刚返回时
 * header 可能还没落到 persistence；隔一拍再试通常就过了。
 *
 * @returns {Promise<{ok:boolean, attempts:number, error:string}>}
 */
export async function attachTidyWorkspace(entity, sessionId, { delayMs = 100, sleep } = {}) {
  if (!entity || typeof entity.attachSession !== 'function') {
    return { ok: false, attempts: 0, error: '这个工作区实体没有 attachSession' }
  }
  // 注意别 unref：这条定时器是被 await 的，unref 之后事件循环一空，进程就会带着
  // 「unsettled top-level await」退出（scenarios 就这么挂过）。
  const wait = typeof sleep === 'function'
    ? sleep
    : (ms) => new Promise((resolve) => { setTimeout(resolve, ms) })
  let last = null
  for (let attempt = 1; attempt <= 2; attempt += 1) {
    if (attempt > 1) await wait(delayMs)
    try {
      await entity.attachSession(sessionId)
      return { ok: true, attempts: attempt, error: '' }
    } catch (e) {
      last = e
    }
  }
  return { ok: false, attempts: 2, error: String(last && last.message ? last.message : last) }
}

/**
 * 起一个跑整理的新会话，并把提示词 followup 进去。
 *
 * 真实 API（探针 scripts/probe-agents.mjs 打出来的形状）：
 *   ctx.agents.create({ sessionId, agentOptions: { provider, model, reasoningEffort? }, meta })
 *     → Promise<{ agent, dispose }>
 * v2.3.0 起建的是**子代理**（meta.parentSession = 旧会话、origin='subagent'、
 * delegationDepth = 父深度+1，跟 DSH 的 childSessionMeta 同形）；主会话不收消息，只收完成通知。
 *
 * @returns {Promise<{ok:boolean, note:string, sessionId?:string, agent?:object, handle?:object, provider?:string, model?:string, effort?:string, cwd?:string}>}
 */
/** v2.2.0：读会话的 agentPreset（主会话是 'ptc'）；读不到返回 ''。 */
export function presetOfSession(session) {
  const s = session || null
  const direct = s && typeof s.agentPreset === 'string' ? s.agentPreset : ''
  if (direct) return direct
  try {
    const h = s && s.header
    if (h && typeof h.agentPreset === 'string' && h.agentPreset) return h.agentPreset
    if (s && s.projections && typeof s.projections.faceOf === 'function') {
      const face = s.projections.faceOf('agentPreset')
      const v = face && typeof face.getSnapshot === 'function'
        ? face.getSnapshot()
        : (face && typeof face.get === 'function' ? face.get('agentPreset') : null)
      if (typeof v === 'string' && v) return v
    }
  } catch { /* 投影坏了就当没有 */ }
  return ''
}

export async function spawnTidySession({
  agents,
  oldAgent,
  oldSessionId,
  settings,
  workspaceRegistry = null,
  log = () => {},
  random = Math.random,
  idFactory = makeSessionId,
  attachDelayMs = 100,
  sleep,
} = {}) {
  if (!agents || typeof agents.create !== 'function') {
    const note = '拿不到 agents.create（宿主没挂 agent-loop？）'
    try { log(note) } catch { /* 日志不能拖垮巡检 */ }
    return { ok: false, note }
  }

  const t = tidySettingsOf(settings)
  const effort = t.effort
  const allOthers = t.allOthers
  // v0.11.0：设置里两个都填了就用它，否则沿用旧会话（读不到再随机挑一个活着的）
  const custom = (t.provider && t.model) ? { provider: t.provider, model: t.model } : null
  const sel = custom || selectionOf(oldAgent) || pickLiveSelection(agents, random)
  if (!sel) {
    const note = '旧会话和别的根会话都读不到 provider/model，不能建新会话'
    try { log(note) } catch { /* 同上 */ }
    return { ok: false, note }
  }

  // v2.1.0：设置里选了工作区就用它的 path 建会话（attachSession 会拿它校验 header.cwd）；
  // 找不到实体就退回老行为：沿用旧会话的 cwd。
  const ws = findWorkspace(workspaceRegistry, t.workspaceId)
  if (t.workspaceId && ws.reason !== 'ok') {
    try {
      log('设置里选了工作区 ' + t.workspaceId + '，但'
        + (WORKSPACE_MISS_TEXT[ws.reason] || ws.reason) + '，退回沿用旧会话的 cwd')
    } catch { /* 日志不能拖垮巡检 */ }
  }

  const oldCwd = oldAgent && oldAgent.session && oldAgent.session.header ? oldAgent.session.header.cwd : ''
  const useCwd = ws.path || (isAbsolutePath(oldCwd) ? String(oldCwd).trim() : '')
  const sessionId = idFactory()

  const agentOptions = { provider: sel.provider, model: sel.model }
  // auto = 不传，交给 adapter 的默认；其余按白名单原样传
  if (effort && effort !== 'auto') agentOptions.reasoningEffort = effort
  // v2.2.0：继承旧会话的 agentPreset（主会话是 'ptc'，带完整工具集）；create 不传时新会话 agentPreset=null，工具集不全（写不了文件）。
  // 探针 scripts/probe-agents.mjs 确认：agentPreset 在 meta 里，不是顶层 options 字段。
  const preset = presetOfSession(oldAgent && oldAgent.session)
  // v2.3.0：按用户要求，自动整理改派**子代理**（和 DSH 的 childSessionMeta 同形：
  // parentSession + origin='subagent' + delegationDepth），不再开顶层独立会话。
  // 子代理挂在触发它的旧会话下面，主会话只收完成通知，不亲自跑整理。
  const parentDepth = Number(
    oldAgent && oldAgent.session && oldAgent.session.header
      ? oldAgent.session.header.delegationDepth
      : 0,
  ) || 0
  const meta = {}
  if (useCwd) meta.cwd = useCwd
  if (preset) meta.agentPreset = preset
  meta.parentSession = oldSessionId
  meta.origin = 'subagent'
  meta.delegationDepth = parentDepth + 1
  const options = { sessionId, agentOptions, meta }
  let handle = null
  try {
    handle = await agents.create(options)
  } catch (e) {
    const note = '新建整理会话失败：' + String(e && e.message ? e.message : e)
    try { log(note + '（' + sessionId + '）') } catch { /* 同上 */ }
    return { ok: false, note }
  }

  const child = handle && handle.agent ? handle.agent : handle
  if (!child || typeof child.followup !== 'function') {
    const note = '新会话建出来了但没有 followup，退回旧路径'
    try { log(note + '（' + sessionId + '）') } catch { /* 同上 */ }
    try {
      if (handle && typeof handle.dispose === 'function') await handle.dispose()
    } catch { /* 收拾不掉也不影响巡检 */ }
    return { ok: false, note }
  }

  // v2.1.0：会话建出来就登记进工作区（顺序不能反：attach 要校验 header.cwd === entity.path）。
  // 失败重试一次；两次都失败只写日志，整理继续——挂不上工作区不该让整轮整理断掉。
  let attached = false
  let attachNote = ''
  if (ws.entity) {
    const a = await attachTidyWorkspace(ws.entity, sessionId, { delayMs: attachDelayMs, sleep })
    attached = a.ok
    if (!a.ok) {
      attachNote = '会话 ' + sessionId + ' 挂到工作区 ' + ws.path + ' 失败（试了 ' + a.attempts + ' 次）：' + a.error
      try { log(attachNote + '；整理继续，这个会话会落在「未分组」') } catch { /* 同上 */ }
    }
  }

  try {
    const r = sendTidy(child, childTidyPrompt({ oldSessionId, newSessionId: sessionId, allOthers }))
    if (!r.ok) throw new Error(r.note)
  } catch (e) {
    const note = '往新会话排提示词失败：' + String(e && e.message ? e.message : e)
    try { log(note + '（' + sessionId + '）') } catch { /* 同上 */ }
    try {
      if (handle && typeof handle.dispose === 'function') await handle.dispose()
    } catch { /* 同上 */ }
    return { ok: false, note }
  }

  return {
    ok: true, note: '已在新会话里排好整理', sessionId, agent: child, handle,
    provider: sel.provider, model: sel.model, effort, allOthers, custom: Boolean(custom), cwd: useCwd,
    // v2.1.0：工作区归属（没选 / 找不到时都是空串）
    workspaceId: ws.entity ? String(ws.entity.id) : '',
    workspacePath: ws.path,
    attached,
    attachNote,
  }
}

/**
 * 巡检服务。tickOnce 可单独调用（测试不启动定时器）。
 */
export function createAutoTidyService({
  root,
  cfg,
  getAgents,
  logPath,
  now = () => Date.now(),
  intervalMs = TICK_INTERVAL_MS,
} = {}) {
  const lastFired = new Map()
  const seen = new Map()
  /** 旧会话 → 上一次触发时开出来的新会话 id（状态里要看得到） */
  const spawnedFrom = new Map()
  /** 自动整理自己开出来的整理会话（判「有没有整理在跑」就靠它） */
  const tidyChildren = new Set()
  /** 整理会话 id → 最后一次看到它 running 的时间（判断「空闲多久算跑完」） */
  const tidyLastActive = new Map()
  let agents = null
  let sessionProjections = null
  let tokenMeter = null
  // v2.1.0：工作区服务（宿主 ctx.workspaceRegistry）；没挂就是 null，退回老行为
  let workspaces = null
  let timer = null
  let ticking = false
  let lastTickAt = 0
  let lastError = ''
  let lastResult = null

  function log(text) {
    appendLog(logPath, new Date(now()).toISOString() + ' ' + String(text ?? ''))
  }

  function setAgents(next) { agents = next || null }
  function setServices({ sessionProjections: sp, tokenMeter: tm, workspaces: ws } = {}) {
    if (sp !== undefined) sessionProjections = sp || null
    if (tm !== undefined) tokenMeter = tm || null
    if (ws !== undefined) workspaces = ws || null
  }

  function settingsNow() {
    try {
      return loadSettings(root, cfg)
    } catch {
      return null
    }
  }

  /** 读一遍设置 + 所有根会话；到阈值就排提示词。整体和单个会话都各自兜底。 */
  async function tickOnce() {
    if (ticking) return lastResult
    ticking = true
    const summary = { at: 0, checked: 0, fired: 0, errors: 0 }
    try {
      const at = now()
      summary.at = at
      const settings = settingsNow()
      if (!settings) {
        lastError = '读不到整理设置'
        log('巡检失败：读不到整理设置')
        summary.errors += 1
        return summary
      }
      // 判定用的归一值（开关/阈值/冷却/新会话/等级），后面触发时还要用
      const t = tidySettingsOf(settings)
      const currentAgents = (typeof getAgents === 'function' ? getAgents() : null) || agents
      const list = currentAgents && typeof currentAgents.list === 'function' ? currentAgents.list() : null
      if (!Array.isArray(list)) {
        lastError = '拿不到 agents 服务'
        log('巡检失败：拿不到 agents 服务')
        summary.errors += 1
        return summary
      }
      lastError = ''
      if (!t.on) {
        // 总开关关着：一轮都不判，也不碰任何会话
        lastTickAt = at
        seen.clear()
        lastResult = summary
        return summary
      }
      const nextSeen = new Map()
      // v2.0.3：每轮扫一次会话清单拿 bytes / turns；扫不到就当没数据，绝不让巡检抛错
      const volumeMap = new Map()
      try {
        const sr = settings.sessionsRoot || (cfg && cfg.sessionsRoot)
        if (sr) {
          const ls = listSessions({ root, cfg, sessionsRoot: sr, keepSessionIds: [] })
          for (const s of (ls && ls.sessions) || []) {
            const sid = String(s.id || '')
            if (sid) volumeMap.set(sid, { bytes: Number(s.bytes) || 0, turns: Number(s.turns) || 0 })
          }
        }
      } catch {
        volumeMap.clear()
      }
      // 这一轮开始时谁在跑整理——只给状态看，不拦触发（v0.9.4）
      aliveTidySessions(tidyChildren, currentAgents, { now: at, lastActive: tidyLastActive })
      for (const entry of list) {
        try {
          const agent = entry && entry.agent ? entry.agent : entry
          const session = entry?.agent ? entry.agent?.session : (entry?.session || agent?.session)
          if (!session) continue
          if (session.header && session.header.origin === 'subagent') continue
          const id = String(session.id || session.header?.id || agent?.id || '')
          if (!id) continue

          const p = readPressure(agent, {
            session,
            sessionProjections,
            tokenMeter,
            projcacheRoot: settings.projcacheRoot || cfg?.projcacheRoot,
          })
          const previous = lastFired.get(id) || null
          // 忙闲只做展示；「要不要动手」交给新会话里的模型自己判断（v0.9.4）
          const busy = busyOf(agent)
          // v0.9.5：会话里还有大任务在跑（plan.active / 未完成 todos）就不自动整理，等人确认
          const task = taskSignalOf(session, { sessionProjections })
          // v2.0.3：体积数据（读不到就是 0，不满足）
          const vol = volumeMap.get(id) || null
          const logBytes = vol ? vol.bytes : 0
          const turns = vol ? vol.turns : 0
          // v2.0.4：累计 token / 压缩次数从 projcache 读；读不到按 0
          const usage = readTokenUsage(settings.projcacheRoot || (cfg && cfg.projcacheRoot), id)
          const totalTokens = usage.totalTokens
          const compactCount = usage.compactCount
          const volHits = []
          if (logBytes >= t.minMB * MB) volHits.push('日志 ' + (logBytes / MB).toFixed(1) + ' MB ≥ ' + t.minMB + ' MB')
          if (turns >= t.minTurns) volHits.push(turns + ' 轮 ≥ ' + t.minTurns)
          if (t.minTotalTokens > 0 && totalTokens >= t.minTotalTokens) {
            volHits.push('累计 ' + fmtTokens(totalTokens) + ' token ≥ ' + fmtTokens(t.minTotalTokens))
          }
          const volumeTrigger = t.byVolume && volHits.length > 0
          const volumeWhy = volumeTrigger ? volHits.join('，') : ''
          // 判定：两条任一满足（占比 / 体积），再过大任务和冷却
          const decision = canTidyNow({
            ratio: p.ratio,
            percent: t.percent,
            now: at,
            lastFired: previous,
            cooldownMin: t.cooldownMin,
            taskActive: task.active,
            volume: {
              byVolume: t.byVolume,
              minMB: t.minMB,
              minTurns: t.minTurns,
              minTotalTokens: t.minTotalTokens,
              logBytes,
              turns,
              totalTokens,
            },
          })
          let fired = false
          let note = decision.ok ? 'ok' : decision.reason
          let spawnedSessionId = ''
          if (decision.ok) {
            if (t.newSession) {
              const s = await spawnTidySession({
                agents: currentAgents,
                oldAgent: agent,
                oldSessionId: id,
                settings,
                // v2.1.0：设置里选了工作区就传下去；没挂服务时 spawn 自己退回旧 cwd
                workspaceRegistry: workspaces,
                log,
              })
              if (s && s.ok) {
                spawnedSessionId = s.sessionId
                lastFired.set(id, at)
                spawnedFrom.set(id, s.sessionId)
                tidyChildren.add(s.sessionId)
                tidyLastActive.set(s.sessionId, at)
                fired = true
                note = 'fired-new-session'
                summary.fired += 1
                log('触发 ' + id + ' ' + fmtPercent(p.ratio) + ' → 新会话 ' + s.sessionId
                  + '（effort ' + String(s.effort || t.effort) + '，范围 ' + (s.allOthers ? '全部' : '主线')
                  + '，' + s.provider + '/' + s.model
                  + (s.workspacePath ? '，工作区 ' + s.workspacePath + (s.attached ? '（已挂上）' : '（没挂上）') : '')
                  + '）')
              } else {
                // 判定说能整理，只是新会话没开出来：这是执行失败，下面退回老路径
                note = 'spawn-failed'
                log('新会话没起来，退回旧路径 ' + id + '：' + String(s && s.note ? s.note : '未知原因'))
              }
            }
            if (!fired) {
              const r = enqueueTidy(currentAgents, id)
              if (r && r.ok) {
                lastFired.set(id, at)
                if (!spawnedSessionId) spawnedFrom.delete(id)
                fired = true
                note = t.newSession ? 'fired-fallback' : 'fired'
                summary.fired += 1
                log('触发 ' + id + ' ' + fmtPercent(p.ratio) + '（阈值 ' + settings.autoTidyPercent + '%）'
                  + (t.newSession ? '，排给当前会话（新会话没开成）' : ''))
              } else {
                note = 'enqueue-failed'
                summary.errors += 1
                log('排队失败 ' + id + '：' + String(r && r.note ? r.note : '未知原因'))
              }
            }
          }
          nextSeen.set(id, {
            sessionId: id,
            shortId: shortId(id),
            ratio: p.ratio === null || p.ratio === undefined ? -1 : p.ratio,
            percent: p.percent === undefined ? -1 : p.percent,
            pressureTokens: p.pressureTokens === null || p.pressureTokens === undefined ? -1 : p.pressureTokens,
            surfaceTokens: p.surfaceTokens === null || p.surfaceTokens === undefined ? -1 : p.surfaceTokens,
            contextWindow: p.contextWindow === null || p.contextWindow === undefined ? -1 : p.contextWindow,
            source: p.source || '',
            reason: decision.reason,
            canTidy: decision.ok,
            busy: busy.busy,
            busyKnown: busy.known,
            task: task.active,
            taskSource: task.source || '',
            taskKnown: task.known,
            lastFiredAt: lastFired.has(id) ? new Date(lastFired.get(id)).toISOString() : '',
            logBytes,
            turns,
            totalTokens,
            compactCount,
            volumeTrigger,
            volumeWhy,
            fired,
            note,
            spawnedSessionId: spawnedSessionId || spawnedFrom.get(id) || '',
          })
          summary.checked += 1
        } catch (e) {
          summary.errors += 1
          log('单个会话巡检失败：' + String(e && e.stack ? e.stack : e).slice(0, 2000))
        }
      }
      seen.clear()
      for (const [id, row] of nextSeen) seen.set(id, row)
      lastTickAt = at
      lastResult = summary
      return summary
    } catch (e) {
      lastError = String(e && e.message ? e.message : e)
      summary.errors += 1
      log('巡检整体失败：' + String(e && e.stack ? e.stack : e).slice(0, 2000))
      return summary
    } finally {
      ticking = false
    }
  }

  function getStatus() {
    const settings = settingsNow()
    const t = settings ? tidySettingsOf(settings) : { ...AUTO_DEFAULTS }
    const rows = [...seen.values()].sort((a, b) => b.percent - a.percent)
    // v2.1.0：工作区归属（实时查 registry.list()，不在就说明设置里的 id 失效了）
    const wsInfo = findWorkspace(workspaces, t.workspaceId)
    const wsLine = !t.workspaceId
      ? '不挂（未分组）'
      : wsInfo.reason === 'ok'
        ? (String(wsInfo.entity.title || '') || wsInfo.path) + '（' + wsInfo.path + '）'
        : t.workspaceId + '（' + (WORKSPACE_MISS_TEXT[wsInfo.reason] || wsInfo.reason) + '，会退回沿用旧会话的 cwd）'
    // 整理会话是活的还是已经没了：状态是实时算的，不靠上一轮巡检
    const liveAgents = (typeof getAgents === 'function' ? getAgents() : null) || agents
    const runningIds = aliveTidySessions(tidyChildren, liveAgents, { now: now(), lastActive: tidyLastActive })
    const runningTidySession = runningIds[0] || ''
    const lines = [
      '自动整理：' + (t.on ? '开' : '关') + ' ｜ 阈值 ' + t.percent + '% ｜ 冷却 ' + t.cooldownMin + ' 分钟 ｜ 巡检 ' + Math.round(intervalMs / 1000) + ' 秒'
        + ' ｜ 体积触发 ' + (t.byVolume
          ? '开（≥' + t.minMB + ' MB 或 ≥' + t.minTurns + ' 轮或累计 ≥' + fmtTokens(t.minTotalTokens) + ' token）'
          : '关'),
      '触发方式：' + (t.newSession
        ? '新开一个会话去整理（推理等级 ' + t.effort + '），当前会话不收消息'
        : '退回老行为：往当前会话排提示词'),
      '整理模型：' + ((t.provider && t.model) ? t.provider + '/' + t.model : '沿用旧会话') + ' · ' + t.effort,
      '整理范围：' + (t.allOthers
        ? '除整理会话外全部（含当前会话）'
        : '按住流程：归档主线，其余只预演'),
      '整理会话挂到：' + wsLine,
      '整理会话：' + (runningTidySession
        ? shortId(runningTidySession) + ' 正在跑（仅供参考，不拦触发）'
        : (tidyChildren.size
          ? '现在没有（上一个整理会话空闲超过 ' + Math.round(TIDY_IDLE_MS / 60_000) + ' 分钟，仅供参考）'
          : '现在没有')),
      lastTickAt ? '最近巡检：' + new Date(lastTickAt).toISOString() + '（检查 ' + (lastResult?.checked ?? 0) + ' 个，触发 ' + (lastResult?.fired ?? 0) + ' 个）' : '还没巡检过（插件刚起来，最多等 60 秒）',
    ]
    if (lastError) lines.push('上次错误：' + lastError)
    if (!rows.length) lines.push('（没有根会话的占用数据）')
    for (const r of rows) {
      const bits = []
      // r.percent 已经是 0–100（ratio*100）；fmtPercent 收的是 0–1，别乘两次
      if (r.ratio >= 0) bits.push(fmtPercent(r.ratio))
      if (r.pressureTokens >= 0) bits.push('pressure ' + r.pressureTokens)
      if (r.surfaceTokens >= 0) bits.push('surface ' + r.surfaceTokens)
      if (r.contextWindow > 0) bits.push('窗口 ' + r.contextWindow)
      if (r.source) bits.push('来源 ' + r.source)
      if (r.logBytes > 0) bits.push('日志 ' + (r.logBytes / MB).toFixed(1) + ' MB')
      if (r.turns > 0) bits.push(r.turns + ' 轮')
      if (r.totalTokens > 0) bits.push('累计 ' + fmtTokens(r.totalTokens) + ' token')
      if (r.compactCount > 0) bits.push('压缩 ~' + r.compactCount + ' 次')
      if (r.volumeTrigger) bits.push('按体积触发（' + r.volumeWhy + '）')
      if (r.lastFiredAt) bits.push('上次触发 ' + r.lastFiredAt)
      if (r.spawnedSessionId) bits.push('新会话 ' + shortId(r.spawnedSessionId))
      // 忙闲是展示项：v0.9.4 起「要不要动手」由新会话里的模型自己判断
      if (r.busyKnown === false) bits.push('忙闲未知（按不空闲处理，仅供参考，不拦触发）')
      else if (r.busy) bits.push('会话在跑（仅供参考，不拦触发）')
      // 大任务信号（v0.9.5）：有就写来源；两路都读不到就说明不拦
      if (r.task) bits.push('大任务在跑（来源 ' + (r.taskSource || '未知') + '，等你确认）')
      else if (r.taskKnown === false) bits.push('任务信号未知（不拦）')
      bits.push('能不能整理：' + (r.canTidy ? '可以' : '不行（' + (REASON_TEXT[r.reason] || r.reason) + '）'))
      if (r.note === 'enqueue-failed') bits.push('排提示词失败')
      lines.push('· ' + r.shortId + ' ｜ ' + (bits.join(' ｜ ') || '无数据'))
    }
    return {
      ok: !lastError,
      on: t.on,
      percent: t.percent,
      cooldownMin: t.cooldownMin,
      newSession: t.newSession,
      effort: t.effort,
      // v0.11.0：整理用哪个模型（空 = 沿用旧会话）
      provider: t.provider,
      model: t.model,
      tidyAllOthers: t.allOthers,
      // v2.0.3：体积触发
      autoTidyByVolume: t.byVolume,
      autoTidyMinMB: t.minMB,
      autoTidyMinTurns: t.minTurns,
      autoTidyMinTotalTokens: t.minTotalTokens,
      // v2.1.0：整理会话挂到哪个工作区（空 = 不挂）
      autoTidyWorkspaceId: t.workspaceId,
      workspacePath: wsInfo.path,
      workspaceTitle: wsInfo.entity ? String(wsInfo.entity.title || '') : '',
      workspaceKnown: wsInfo.reason === 'ok',
      // v0.10.0：保留集合（面板会显示；数组）
      keepSessionIds: Array.isArray(settings?.keepSessionIds) ? settings.keepSessionIds : [],
      runningTidySession,
      intervalMs,
      running: Boolean(timer),
      lastTickAt: lastTickAt ? new Date(lastTickAt).toISOString() : '',
      checked: lastResult?.checked ?? 0,
      fired: lastResult?.fired ?? 0,
      errors: lastResult?.errors ?? 0,
      lastError,
      file: settings?.file || '',
      sessions: rows,
      text: lines.join('\n'),
    }
  }

  function start() {
    if (timer) return
    timer = setInterval(() => {
      tickOnce().catch((e) => {
        lastError = String(e && e.message ? e.message : e)
        log('巡检整体失败：' + String(e && e.stack ? e.stack : e).slice(0, 2000))
      })
    }, intervalMs)
    if (timer && typeof timer.unref === 'function') timer.unref()
  }

  function stop() {
    if (timer) clearInterval(timer)
    timer = null
  }

  return { tickOnce, getStatus, start, stop, setAgents, setServices, lastFired }
}