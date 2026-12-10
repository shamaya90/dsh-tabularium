/**
 * v2.1.0 自动整理的新会话挂到哪个工作区。
 *
 * 三条主线：
 *   1. 设置 autoTidyWorkspaceId：只收 36 位 uuid 或空串；读盘时坏值当「不挂」；
 *   2. spawnTidySession：cwd 用工作区的 path、create 之后再 attachSession、
 *      attach 两次都失败也只写日志（整理不能断）；
 *   3. GET /api/tabularium/workspaces：只要 registry 在就给出 id/path/title/sessionCount。
 *
 * 全部在 %TEMP% 的临时根里跑；假 agents / 假 registry，不建真会话。
 */

import { test } from 'node:test'
import assert from 'node:assert/strict'
import { mkdtempSync, readFileSync, rmSync, writeFileSync, mkdirSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

import {
  createAutoTidyService, spawnTidySession, findWorkspace, attachTidyWorkspace,
} from '../lib/auto-tidy.js'
import { createTools } from '../lib/index.js'
import { loadSettings, saveSettings, isWorkspaceId, normalizeWorkspaceId, settingsPath } from '../lib/archive/settings.js'
import { registerApi, listWorkspaces } from '../lib/ui/api.js'
import { resolveConfig } from '../lib/config.js'
import { TIDY_PROMPT } from '../lib/command.js'

const CFG = {
  sessionsRoot: 'C:\\fake\\sessions',
  projcacheRoot: 'C:\\fake\\projcache',
  digestBudget: 204800,
}

/** 工作区 id 就是宿主 WorkspaceId(randomUUID()) 的那种 36 位 uuid */
const WS_ID = '3f1c2b9a-7d4e-4a51-9b0c-2e6f5a7c8d90'
const WS_ID_2 = 'a1b2c3d4-e5f6-4a7b-8c9d-0e1f2a3b4c5d'

function tempRoot() {
  const root = mkdtempSync(join(tmpdir(), 'tabu-ws-'))
  return root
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
function fakeAgent(id, pressure, { cwd, model } = {}) {
  return {
    id,
    model: model === undefined ? undefined : { current: () => model },
    session: {
      id,
      header: { ...(cwd ? { cwd } : {}) },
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

/** 假 agents：create 记参数、造子 agent；order 记调用顺序（用来断言 create 在 attach 之前） */
function fakeAgents(list, { order } = {}) {
  const calls = []
  const children = []
  const api = {
    list: () => list,
    get: (id) => list.find((a) => a.id === id),
    calls,
    children,
    async create(opts) {
      if (order) order.push('create')
      calls.push(opts)
      const child = fakeAgent(opts.sessionId, { pressureTokens: 10, contextWindow: 1000 }, {
        model: { provider: 'deepseek', model: 'deepseek-chat' },
      })
      children.push(child)
      list.push(child)
      return { agent: child, dispose: async () => {} }
    },
  }
  return api
}

/**
 * 假工作区实体：attachSession 会按 failQueue 抛错（空 = 成功），并记下调用。
 * matches 宿主的关键约束：attach 校验 header.cwd，代码里靠 cwd === path 保证。
 */
function fakeEntity({ id = WS_ID, path, title = '工作区甲', sessionIds = [], failQueue = [], order } = {}) {
  const entity = {
    id,
    path,
    title,
    sessionIds: sessionIds.slice(),
    attachCalls: [],
    detachCalls: [],
    async attachSession(sessionId) {
      if (order) order.push('attach')
      entity.attachCalls.push(sessionId)
      if (failQueue.length) {
        const err = failQueue.shift()
        if (err) throw err
      }
      if (!entity.sessionIds.includes(sessionId)) entity.sessionIds = [sessionId, ...entity.sessionIds]
    },
    async detachSession(sessionId) {
      entity.detachCalls.push(sessionId)
      entity.sessionIds = entity.sessionIds.filter((x) => x !== sessionId)
    },
  }
  return entity
}

function fakeRegistry(entities) {
  return { list: () => entities }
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

// ───────── 1) 设置：默认 / 落盘 / 拒绝非法 ─────────

test('settings：autoTidyWorkspaceId 默认空串（= 不挂）', () => {
  const root = tempRoot()
  try {
    assert.equal(loadSettings(root, CFG).autoTidyWorkspaceId, '')
  } finally {
    rmSync(root, { recursive: true, force: true })
  }
})

test('settings：合法 uuid 落盘再读回来；空串能改回去', () => {
  const root = tempRoot()
  try {
    const w = saveSettings(root, { autoTidyWorkspaceId: WS_ID }, CFG)
    assert.equal(w.ok, true, w.note)
    assert.equal(loadSettings(root, CFG).autoTidyWorkspaceId, WS_ID)
    const raw = readFileSync(settingsPath(root), 'utf8')
    assert.match(raw, /"autoTidyWorkspaceId": "3f1c2b9a/)

    const back = saveSettings(root, { autoTidyWorkspaceId: '' }, CFG)
    assert.equal(back.ok, true)
    assert.equal(loadSettings(root, CFG).autoTidyWorkspaceId, '')
  } finally {
    rmSync(root, { recursive: true, force: true })
  }
})

test('settings：非法工作区 id 整次拒绝（不静默改成「不挂」）', () => {
  const root = tempRoot()
  try {
    saveSettings(root, { autoTidyWorkspaceId: WS_ID }, CFG)
    for (const bad of ['not-a-uuid', WS_ID + 'x', '3f1c2b9a-7d4e-4a51-9b0c-2e6f5a7c8d9', '  ', 42, {}]) {
      if (typeof bad === 'string' && bad.trim() === '') continue // 空串是合法值，下面单独测
      const r = saveSettings(root, { autoTidyWorkspaceId: bad }, CFG)
      assert.equal(r.ok, false, '应该拒绝：' + JSON.stringify(bad))
      assert.match(r.note, /36 位 uuid/)
    }
    assert.equal(loadSettings(root, CFG).autoTidyWorkspaceId, WS_ID, '拒绝后设置文件不该被动过')
    // null 当空串（面板清空时可能传 null）
    const cleared = saveSettings(root, { autoTidyWorkspaceId: null }, CFG)
    assert.equal(cleared.ok, true)
    assert.equal(loadSettings(root, CFG).autoTidyWorkspaceId, '')
  } finally {
    rmSync(root, { recursive: true, force: true })
  }
})

test('settings：手改文件也认——合法 uuid 生效，坏值当「不挂」', () => {
  const root = tempRoot()
  try {
    mkdirSync(join(root, '记忆库'), { recursive: true })
    writeFileSync(settingsPath(root), JSON.stringify({
      autoTidyOn: true, autoTidyWorkspaceId: WS_ID_2,
    }, null, 2), 'utf8')
    assert.equal(loadSettings(root, CFG).autoTidyWorkspaceId, WS_ID_2)

    writeFileSync(settingsPath(root), JSON.stringify({
      autoTidyOn: true, autoTidyWorkspaceId: 'D:\\随便写的',
    }, null, 2), 'utf8')
    assert.equal(loadSettings(root, CFG).autoTidyWorkspaceId, '', '坏值只当不挂，不炸读盘')
    assert.equal(loadSettings(root, CFG).autoTidyOn, true, '同一份文件里的别的键照常读')

    writeFileSync(settingsPath(root), JSON.stringify({
      autoTidyOn: true, autoTidyWorkspaceId: '  ' + WS_ID + '  ',
    }, null, 2), 'utf8')
    assert.equal(loadSettings(root, CFG).autoTidyWorkspaceId, WS_ID, '前后空格要 trim')
  } finally {
    rmSync(root, { recursive: true, force: true })
  }
})

test('isWorkspaceId / normalizeWorkspaceId：只认 36 位 uuid', () => {
  assert.equal(isWorkspaceId(WS_ID), true)
  assert.equal(isWorkspaceId(WS_ID.toUpperCase()), true)
  assert.equal(isWorkspaceId(''), false)
  assert.equal(isWorkspaceId('session-' + WS_ID), false)
  assert.equal(isWorkspaceId(WS_ID.slice(0, 35)), false)
  assert.equal(normalizeWorkspaceId(' ' + WS_ID + ' '), WS_ID)
  assert.equal(normalizeWorkspaceId('nope'), '')
  assert.equal(normalizeWorkspaceId(undefined), '')
  assert.equal(normalizeWorkspaceId(123), '')
})

// ───────── 2) spawn：cwd 用工作区，create 之后再 attach ─────────

test('spawn：cwd 用工作区 path，create 成功后 attachSession(新会话 id)', async () => {
  const root = tempRoot()
  try {
    const wsPath = join(root, 'ws-alpha')
    mkdirSync(wsPath, { recursive: true })
    const order = []
    const entity = fakeEntity({ path: wsPath, order })
    const old = fakeAgent('session-old', { pressureTokens: 900, contextWindow: 1000 }, {
      cwd: join(root, 'old-cwd'),
      model: { provider: 'deepseek', model: 'deepseek-chat' },
    })
    const agents = fakeAgents([old], { order })

    const r = await spawnTidySession({
      agents,
      oldAgent: old,
      oldSessionId: 'session-old',
      settings: { autoTidyNewSession: true, autoTidyWorkspaceId: WS_ID },
      workspaceRegistry: fakeRegistry([entity]),
    })

    assert.equal(r.ok, true, r.note)
    assert.equal(agents.calls.length, 1)
    assert.equal(agents.calls[0].meta.cwd, wsPath, 'cwd 必须是工作区的 path，不是旧会话的')
    assert.deepEqual(entity.attachCalls, [agents.calls[0].sessionId], '只 attach 这一次，用的是新会话 id')
    assert.deepEqual(entity.sessionIds, [agents.calls[0].sessionId], '实体里真的登记上了')
    assert.deepEqual(order, ['create', 'attach'], '顺序不能反：先 create 再 attach')
    assert.equal(r.attached, true)
    assert.equal(r.workspaceId, WS_ID)
    assert.equal(r.workspacePath, wsPath)
    assert.equal(r.cwd, wsPath)
    assert.equal(agents.children[0].sent.length, 1, '提示词照常排进新会话')
  } finally {
    rmSync(root, { recursive: true, force: true })
  }
})

test('spawn：attach 抛错一次 → 隔一下重试成功（sleep 只睡一次 100ms）', async () => {
  const root = tempRoot()
  try {
    const wsPath = join(root, 'ws-retry')
    mkdirSync(wsPath, { recursive: true })
    const entity = fakeEntity({ path: wsPath, failQueue: [new Error('session persistence holds no such session'), null] })
    const sleeps = []
    const old = fakeAgent('session-old', { pressureTokens: 900, contextWindow: 1000 }, {
      cwd: join(root, 'old-cwd'), model: { provider: 'p', model: 'm' },
    })
    const agents = fakeAgents([old])

    const r = await spawnTidySession({
      agents,
      oldAgent: old,
      oldSessionId: 'session-old',
      settings: { autoTidyWorkspaceId: WS_ID },
      workspaceRegistry: fakeRegistry([entity]),
      sleep: async (ms) => { sleeps.push(ms) },
    })

    assert.equal(r.ok, true, r.note)
    assert.equal(r.attached, true)
    assert.equal(entity.attachCalls.length, 2, '失败一次要重试一次')
    assert.deepEqual(sleeps, [100], '重试前等 100ms')
    assert.deepEqual(entity.sessionIds, [agents.calls[0].sessionId])
    assert.equal(r.attachNote, '')
  } finally {
    rmSync(root, { recursive: true, force: true })
  }
})

test('spawn：attach 两次都失败 → 返回 ok、提示词照排，只记 attachNote（不抛）', async () => {
  const root = tempRoot()
  try {
    const wsPath = join(root, 'ws-broken')
    mkdirSync(wsPath, { recursive: true })
    const entity = fakeEntity({
      path: wsPath,
      failQueue: [new Error('header carries no cwd'), new Error('header carries no cwd')],
    })
    const logs = []
    const old = fakeAgent('session-old', { pressureTokens: 900, contextWindow: 1000 }, {
      cwd: join(root, 'old-cwd'), model: { provider: 'p', model: 'm' },
    })
    const agents = fakeAgents([old])

    const r = await spawnTidySession({
      agents,
      oldAgent: old,
      oldSessionId: 'session-old',
      settings: { autoTidyWorkspaceId: WS_ID },
      workspaceRegistry: fakeRegistry([entity]),
      log: (line) => logs.push(String(line)),
      sleep: async () => {},
    })

    assert.equal(r.ok, true, '挂不上工作区不算整理失败')
    assert.equal(r.attached, false)
    assert.equal(entity.attachCalls.length, 2, '两次都试过')
    assert.equal(r.sessionId, agents.calls[0].sessionId)
    assert.equal(agents.children[0].sent.length, 1, '提示词仍然排进新会话')
    assert.equal(agents.children[0].sent[0].content[0].text.includes(TIDY_PROMPT), true)
    assert.match(r.attachNote, /失败（试了 2 次）/)
    assert.match(r.attachNote, /header carries no cwd/)
    assert.ok(logs.some((l) => /挂到工作区/.test(l) && /整理继续/.test(l)), logs.join('\n'))
    assert.equal(old.sent.length, 0, '旧会话一条都不该收到')
  } finally {
    rmSync(root, { recursive: true, force: true })
  }
})

test('spawn：设置里的 id 不在 registry.list() → 退回旧会话 cwd，日志写清原因', async () => {
  const root = tempRoot()
  try {
    const oldCwd = join(root, 'old-cwd')
    const other = fakeEntity({ id: WS_ID_2, path: join(root, 'ws-beta'), title: '工作区乙' })
    const logs = []
    const old = fakeAgent('session-old', { pressureTokens: 900, contextWindow: 1000 }, {
      cwd: oldCwd, model: { provider: 'p', model: 'm' },
    })
    const agents = fakeAgents([old])

    const r = await spawnTidySession({
      agents,
      oldAgent: old,
      oldSessionId: 'session-old',
      settings: { autoTidyWorkspaceId: WS_ID },
      workspaceRegistry: fakeRegistry([other]),
      log: (line) => logs.push(String(line)),
    })

    assert.equal(r.ok, true)
    assert.equal(agents.calls[0].meta.cwd, oldCwd, '找不到工作区就沿用旧 cwd')
    assert.equal(r.attached, false)
    assert.equal(other.attachCalls.length, 0, '不该把会话挂到别的工作区')
    assert.ok(logs.some((l) => /没有这个 id/.test(l) && /退回/.test(l)), logs.join('\n'))
  } finally {
    rmSync(root, { recursive: true, force: true })
  }
})

test('spawn：宿主没挂 workspaceRegistry → 退回旧会话 cwd，不抛', async () => {
  const root = tempRoot()
  try {
    const oldCwd = join(root, 'old-cwd')
    const old = fakeAgent('session-old', { pressureTokens: 900, contextWindow: 1000 }, {
      cwd: oldCwd, model: { provider: 'p', model: 'm' },
    })
    const agents = fakeAgents([old])
    const r = await spawnTidySession({
      agents,
      oldAgent: old,
      oldSessionId: 'session-old',
      settings: { autoTidyWorkspaceId: WS_ID },
      workspaceRegistry: null,
    })
    assert.equal(r.ok, true)
    assert.equal(agents.calls[0].meta.cwd, oldCwd)
    assert.equal(r.workspaceId, '')
    assert.equal(r.attached, false)
  } finally {
    rmSync(root, { recursive: true, force: true })
  }
})

test('findWorkspace：坏路径 / 读不出 list 都退回，且写明原因', () => {
  assert.deepEqual(findWorkspace(null, WS_ID).reason, 'no-service')
  assert.deepEqual(findWorkspace(null, '').reason, 'none')
  assert.deepEqual(findWorkspace({ list: () => { throw new Error('boom') } }, WS_ID).reason, 'list-failed')
  assert.deepEqual(findWorkspace(fakeRegistry([]), WS_ID).reason, 'not-found')
  assert.deepEqual(findWorkspace(fakeRegistry([{ id: WS_ID, path: 'relative\\dir' }]), WS_ID).reason, 'bad-path')
  const ok = findWorkspace(fakeRegistry([fakeEntity({ id: WS_ID, path: 'C:\\ws' })]), WS_ID)
  assert.equal(ok.reason, 'ok')
  assert.equal(ok.path, 'C:\\ws')
  assert.equal(ok.entity.id, WS_ID)
  // 大小写不同也认（id 来自 uuid，手工填大写过也得能用）
  assert.equal(findWorkspace(fakeRegistry([fakeEntity({ path: 'C:\\ws' })]), WS_ID.toUpperCase()).reason, 'ok')
})

test('attachTidyWorkspace：实体没有 attachSession → ok:false，不抛', async () => {
  const r = await attachTidyWorkspace({ id: WS_ID, path: 'C:\\ws' }, 'session-x')
  assert.equal(r.ok, false)
  assert.equal(r.attempts, 0)
  assert.match(r.error, /attachSession/)
})

// ───────── 3) 巡检：attach 失败也不中断整理 ─────────

test('巡检：attach 两次都失败 → 仍然 fired=1，旧会话不收消息，日志有记录', async () => {
  const root = tempRoot()
  try {
    const sessionRoot = join(root, 'sessions')
    mkdirSync(sessionRoot, { recursive: true })
    saveSettings(root, settingsOf({ autoTidyWorkspaceId: WS_ID }), { ...CFG, sessionsRoot: sessionRoot })
    const wsPath = join(root, 'ws-loop')
    mkdirSync(wsPath, { recursive: true })
    const entity = fakeEntity({
      path: wsPath,
      failQueue: [new Error('header 还没落盘'), new Error('header 还没落盘')],
    })
    const old = fakeAgent('session-loop', { pressureTokens: 900, contextWindow: 1000 }, {
      cwd: join(root, 'old-cwd'), model: { provider: 'deepseek', model: 'deepseek-chat' },
    })
    const agents = fakeAgents([old])
    const svc = service(root, agents)
    svc.setServices({ workspaces: fakeRegistry([entity]) })

    const sum = await svc.tickOnce()
    assert.equal(sum.fired, 1, '挂工作区失败不能拦住这一轮整理')
    assert.equal(sum.errors, 0)
    assert.equal(agents.calls.length, 1)
    assert.equal(agents.calls[0].meta.cwd, wsPath, 'cwd 仍然用工作区 path（会话建在那儿才好挂）')
    assert.equal(agents.children[0].sent.length, 1, '提示词排进了新会话')
    assert.equal(old.sent.length, 0, '旧会话一条都不收')

    const status = svc.getStatus()
    assert.equal(status.autoTidyWorkspaceId, WS_ID)
    assert.equal(status.workspacePath, wsPath)
    assert.equal(status.workspaceTitle, '工作区甲')
    assert.equal(status.workspaceKnown, true)
    assert.match(status.text, /整理会话挂到：工作区甲/)
    assert.match(status.text, /（.*ws-loop.*）/)

    const log = readFileSync(join(root, 'auto-tidy.log'), 'utf8')
    assert.match(log, /挂到工作区/)
    assert.match(log, /整理继续/)
    assert.match(log, /工作区/)
  } finally {
    rmSync(root, { recursive: true, force: true })
  }
})

test('巡检：挂上工作区时日志写「已挂上」，状态里也不报错', async () => {
  const root = tempRoot()
  try {
    const sessionRoot = join(root, 'sessions')
    mkdirSync(sessionRoot, { recursive: true })
    saveSettings(root, settingsOf({ autoTidyWorkspaceId: WS_ID }), { ...CFG, sessionsRoot: sessionRoot })
    const wsPath = join(root, 'ws-ok')
    mkdirSync(wsPath, { recursive: true })
    const entity = fakeEntity({ path: wsPath })
    const old = fakeAgent('session-ok', { pressureTokens: 900, contextWindow: 1000 }, {
      cwd: join(root, 'old-cwd'), model: { provider: 'p', model: 'm' },
    })
    const agents = fakeAgents([old])
    const svc = service(root, agents)
    svc.setServices({ workspaces: fakeRegistry([entity]) })

    const sum = await svc.tickOnce()
    assert.equal(sum.fired, 1)
    assert.deepEqual(entity.attachCalls, [agents.calls[0].sessionId])
    const log = readFileSync(join(root, 'auto-tidy.log'), 'utf8')
    assert.match(log, /已挂上/)

    const tool = createTools(root, CFG, svc).find((t) => t.name === 'mem_auto_tidy_status')
    const out = await tool.execute({})
    assert.equal(out.autoTidyWorkspaceId, WS_ID)
    assert.equal(out.workspaceTitle, '工作区甲')
    assert.equal(out.workspaceKnown, true)
  } finally {
    rmSync(root, { recursive: true, force: true })
  }
})

// ───────── 4) GET /api/tabularium/workspaces ─────────

function bootApi(root, services) {
  const cfg = resolveConfig({ root, sessionsRoot: join(root, 'sessions'), projcacheRoot: join(root, 'proj') })
  let reg = null
  const fakeRoot = {
    inject(_deps, fn) {
      fn({ webServer: { register: (r) => { reg = r; return () => {} } }, effect: (f) => f() })
    },
  }
  registerApi(fakeRoot, cfg, () => null, undefined, () => (services || {}))
  if (!reg) throw new Error('没有注册 /api/tabularium')
  return (method, p, body) => new Promise((resolve) => {
    const handlers = {}
    const req = { method, url: '/api/tabularium' + p, on(ev, fn) { handlers[ev] = fn } }
    const res = {
      statusCode: 0,
      headers: {},
      setHeader(k, v) { this.headers[k] = v },
      end(text) {
        let parsed = text
        try { parsed = JSON.parse(text) } catch { /* 原样返回 */ }
        resolve({ code: this.statusCode, body: parsed })
      },
    }
    reg.handler(req, res)
    // readBody 靠 data/end 两个事件；body 必须在 end 之前送进去
    setTimeout(() => {
      if (body !== undefined && handlers.data) handlers.data(JSON.stringify(body))
      if (handlers.end) handlers.end()
    }, 0)
  })
}

test('GET /workspaces：返回 [{id,path,title,sessionCount}]，顺序跟 registry.list() 一致', async () => {
  const root = tempRoot()
  try {
    const a = fakeEntity({ id: WS_ID, path: 'C:\\ws\\a', title: '甲', sessionIds: ['session-1', 'session-2'] })
    const b = fakeEntity({ id: WS_ID_2, path: '/home/me/b', title: '乙' })
    const call = bootApi(root, { workspaces: fakeRegistry([a, b]) })
    const r = await call('GET', '/workspaces')
    assert.equal(r.code, 200)
    assert.ok(Array.isArray(r.body), '按需求返回数组本身')
    assert.deepEqual(r.body, [
      { id: WS_ID, path: 'C:\\ws\\a', title: '甲', sessionCount: 2 },
      { id: WS_ID_2, path: '/home/me/b', title: '乙', sessionCount: 0 },
    ])
  } finally {
    rmSync(root, { recursive: true, force: true })
  }
})

test('GET /workspaces：没有 workspaceRegistry / list() 抛错 / sessionIds 读不出 → 空数组或 0，不 500', async () => {
  const root = tempRoot()
  try {
    const none = await bootApi(root, {})('GET', '/workspaces')
    assert.equal(none.code, 200)
    assert.deepEqual(none.body, [], '没服务就是空列表')

    const broken = await bootApi(root, { workspaces: { list: () => { throw new Error('not started') } } })('GET', '/workspaces')
    assert.equal(broken.code, 200)
    assert.deepEqual(broken.body, [])

    const weird = await bootApi(root, {
      workspaces: {
        list: () => [
          { id: WS_ID, path: 'C:\\ws', title: '甲', get sessionIds() { throw new Error('boom') } },
          null,
          { path: 'C:\\no-id', title: '没有 id' },
        ],
      },
    })('GET', '/workspaces')
    assert.equal(weird.code, 200)
    assert.deepEqual(weird.body, [{ id: WS_ID, path: 'C:\\ws', title: '甲', sessionCount: 0 }])
  } finally {
    rmSync(root, { recursive: true, force: true })
  }
})

test('listWorkspaces：纯函数对怪形状也不抛', () => {
  assert.deepEqual(listWorkspaces(null), [])
  assert.deepEqual(listWorkspaces({}), [])
  assert.deepEqual(listWorkspaces({ list: () => null }), [])
  assert.deepEqual(listWorkspaces({ list: () => [{ id: WS_ID }] }), [{ id: WS_ID, path: '', title: '', sessionCount: 0 }])
})

// ───────── 5) POST /archive/settings 认这个键 ─────────

test('POST /archive/settings：新键落盘；非法值 400', async () => {
  const root = tempRoot()
  try {
    const call = bootApi(root, {})
    const ok = await call('POST', '/archive/settings', { autoTidyWorkspaceId: WS_ID })
    assert.equal(ok.code, 200)
    assert.equal(ok.body.ok, true)
    assert.equal(ok.body.settings.autoTidyWorkspaceId, WS_ID)

    const get = await call('GET', '/archive')
    assert.equal(get.body.settings.autoTidyWorkspaceId, WS_ID)

    const bad = await call('POST', '/archive/settings', { autoTidyWorkspaceId: 'not-a-uuid' })
    assert.equal(bad.code, 400)
    assert.equal(bad.body.ok, false)
    assert.match(bad.body.note, /36 位 uuid/)
    assert.equal(loadSettings(root, CFG).autoTidyWorkspaceId, WS_ID, '被拒的那次不该改文件')
  } finally {
    rmSync(root, { recursive: true, force: true })
  }
})
