/**
 * v0.11.0：自动整理用哪个模型。
 *
 * 覆盖：设置 roundtrip、spawn 用自定义模型 / 只填一半就回退旧会话、
 * /models 的探测顺序（llm / modelCatalog.list / modelCatalog.models / models.list / agents / none）、
 * 状态文案与字段。假 agents / 假服务，不建真会话。
 */

import { test } from 'node:test'
import assert from 'node:assert/strict'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

import { loadSettings, saveSettings } from '../lib/archive/settings.js'
import { createAutoTidyService, tidySettingsOf } from '../lib/auto-tidy.js'
import { collectModels, normalizeModelList, effortIdsFrom } from '../lib/models.js'

const CFG = {
  sessionsRoot: 'C:\\fake\\sessions',
  projcacheRoot: 'C:\\fake\\projcache',
  digestBudget: 204800,
}

function tempRoot() {
  return mkdtempSync(join(tmpdir(), 'tabu-model-'))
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

// ───────── 设置 ─────────

test('settings：两个模型键默认空，roundtrip 保留空 / 非空', () => {
  const root = tempRoot()
  let s = loadSettings(root, CFG)
  assert.equal(s.autoTidyProvider, '')
  assert.equal(s.autoTidyModel, '')

  saveSettings(root, { autoTidyProvider: 'openai-custom', autoTidyModel: 'gpt-6.2-sol' }, CFG)
  s = loadSettings(root, CFG)
  assert.equal(s.autoTidyProvider, 'openai-custom')
  assert.equal(s.autoTidyModel, 'gpt-6.2-sol')

  // 清空要真的清空（不能拿默认值兜）
  saveSettings(root, { autoTidyProvider: '  ', autoTidyModel: '' }, CFG)
  s = loadSettings(root, CFG)
  assert.equal(s.autoTidyProvider, '')
  assert.equal(s.autoTidyModel, '')
  rmSync(root, { recursive: true, force: true })
})

test('settings：模型 + 等级三个字段一起写、一起读', () => {
  const root = tempRoot()
  const w = saveSettings(root, {
    autoTidyProvider: 'openai-custom',
    autoTidyModel: 'gpt-6.2-sol',
    autoTidyEffort: 'high',
  }, CFG)
  assert.equal(w.ok, true)
  const s = loadSettings(root, CFG)
  assert.equal(s.autoTidyProvider, 'openai-custom')
  assert.equal(s.autoTidyModel, 'gpt-6.2-sol')
  assert.equal(s.autoTidyEffort, 'high')
  assert.deepEqual(w.settings.autoTidyProvider, 'openai-custom')
  rmSync(root, { recursive: true, force: true })
})

test('tidySettingsOf：两个都非空才算自定义；只填一半当沿用', () => {
  assert.deepEqual(
    { provider: tidySettingsOf({ autoTidyProvider: 'p', autoTidyModel: 'm' }).provider, model: tidySettingsOf({ autoTidyProvider: 'p', autoTidyModel: 'm' }).model },
    { provider: 'p', model: 'm' },
  )
  assert.equal(tidySettingsOf({}).provider, '')
  assert.equal(tidySettingsOf({ autoTidyProvider: 'p' }).model, '')
})

// ───────── spawn 用哪个模型 ─────────

function fakeAgent(id, pressure, model) {
  return {
    id,
    status: 'idle',
    model: { current: () => model },
    session: {
      id,
      header: { cwd: 'C:\\fake\\ws' },
      projections: { faceOf: (k) => ({ getSnapshot: () => (k === 'contextPressure' ? pressure : undefined) }) },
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
      const child = fakeAgent(opts.sessionId, { pressureTokens: 10, contextWindow: 1000 }, { provider: 'x', model: 'y' })
      children.push(child)
      list.push(child)
      return { agent: child, dispose: async () => {} }
    },
  }
}

function service(root, agents) {
  return createAutoTidyService({
    root,
    cfg: { ...CFG, projcacheRoot: join(root, 'none') },
    getAgents: () => agents,
    logPath: join(root, 'auto-tidy.log'),
    now: () => 1_700_000_000_000,
  })
}

const OLD_MODEL = { provider: 'deepseek', model: 'deepseek-chat' }

test('spawn：设置里 provider/model 都填了就用它', async () => {
  const root = tempRoot()
  saveSettings(root, settingsOf({ autoTidyProvider: 'openai-custom', autoTidyModel: 'gpt-6.2-sol' }), CFG)
  const old = fakeAgent('session-old', { pressureTokens: 900, contextWindow: 1000 }, OLD_MODEL)
  const agents = fakeAgents([old])
  const svc = service(root, agents)
  await svc.tickOnce()

  assert.equal(agents.calls.length, 1)
  assert.equal(agents.calls[0].agentOptions.provider, 'openai-custom')
  assert.equal(agents.calls[0].agentOptions.model, 'gpt-6.2-sol')
  rmSync(root, { recursive: true, force: true })
})

test('spawn：只填一半（或都不填）就沿用旧会话的模型', async () => {
  const root = tempRoot()
  saveSettings(root, settingsOf({ autoTidyProvider: 'openai-custom' }), CFG)
  const old = fakeAgent('session-old', { pressureTokens: 900, contextWindow: 1000 }, OLD_MODEL)
  const agents = fakeAgents([old])
  await service(root, agents).tickOnce()
  assert.equal(agents.calls[0].agentOptions.provider, 'deepseek')
  assert.equal(agents.calls[0].agentOptions.model, 'deepseek-chat')
  rmSync(root, { recursive: true, force: true })
})

test('状态：provider/model 字段 + 文案（沿用 / 自定义）', async () => {
  const root = tempRoot()
  saveSettings(root, settingsOf(), CFG)
  const old = fakeAgent('session-a', { pressureTokens: 500, contextWindow: 1000 }, OLD_MODEL)
  const agents = fakeAgents([old])
  const svc = service(root, agents)
  await svc.tickOnce()
  let st = svc.getStatus()
  assert.equal(st.provider, '')
  assert.equal(st.model, '')
  assert.match(st.text, /整理模型：沿用旧会话 · low/)

  saveSettings(root, settingsOf({ autoTidyProvider: 'openai-custom', autoTidyModel: 'gpt-6.2-sol' }), CFG)
  await svc.tickOnce()
  st = svc.getStatus()
  assert.equal(st.provider, 'openai-custom')
  assert.equal(st.model, 'gpt-6.2-sol')
  assert.match(st.text, /整理模型：openai-custom\/gpt-6\.2-sol · low/)
  rmSync(root, { recursive: true, force: true })
})

// ───────── /models 探测 ─────────

test('collectModels：llm 优先（listProviders + listModels）', async () => {
  const r = await collectModels({
    llm: {
      listProviders: () => [{ id: 'deepseek', name: 'DeepSeek' }],
      listModels: async (p) => [{ provider: p, id: 'deepseek-chat', name: 'chat' }],
    },
    modelCatalog: { list: () => [{ provider: 'ignored', id: 'ignored' }] },
    agents: { list: () => [] },
  })
  assert.equal(r.ok, true)
  assert.equal(r.source, 'llm')
  assert.equal(r.effortsSource, 'none')
  assert.deepEqual(r.models, [{ provider: 'deepseek', model: 'deepseek-chat', efforts: [] }])
})

test('collectModels：llm 拿不到时退 modelCatalog.list', async () => {
  const r = await collectModels({
    modelCatalog: { list: () => [{ provider: 'openai-custom', id: 'gpt-6.2-sol' }] },
    models: { list: () => [{ provider: 'ignored', id: 'ignored' }] },
  })
  assert.equal(r.source, 'modelCatalog.list')
  assert.deepEqual(r.models, [{ provider: 'openai-custom', model: 'gpt-6.2-sol', efforts: [] }])
})

test('collectModels：再退 modelCatalog.models（数组和函数都认）', async () => {
  const asArray = await collectModels({ modelCatalog: { models: [{ provider: 'p', model: 'm' }] } })
  assert.equal(asArray.source, 'modelCatalog.models')
  assert.deepEqual(asArray.models, [{ provider: 'p', model: 'm', efforts: [] }])

  const asFn = await collectModels({ modelCatalog: { models: () => [{ provider: 'p2', model: 'm2' }] } })
  assert.equal(asFn.source, 'modelCatalog.models')
  assert.deepEqual(asFn.models, [{ provider: 'p2', model: 'm2', efforts: [] }])
})

test('collectModels：退 models.list', async () => {
  const r = await collectModels({ models: { list: async () => [{ provider: 'q', id: 'mm' }] } })
  assert.equal(r.source, 'models.list')
  assert.deepEqual(r.models, [{ provider: 'q', model: 'mm', efforts: [] }])
})

test('collectModels：最后用 agents.model.current() 兜底并去重', async () => {
  const r = await collectModels({
    agents: {
      list: () => [
        { agent: { model: { current: () => ({ provider: 'a', model: 'm1' }) } } },
        { model: { current: () => ({ provider: 'a', model: 'm1' }) } },
        { agent: { model: { current: () => ({ provider: 'b', model: 'm2' }) } } },
        { agent: { model: { current: () => undefined } } },
      ],
    },
  })
  assert.equal(r.source, 'agents')
  assert.deepEqual(r.models, [
    { provider: 'a', model: 'm1', efforts: [] },
    { provider: 'b', model: 'm2', efforts: [] },
  ])
})

test('collectModels：全都没有 → source none', async () => {
  assert.deepEqual(await collectModels({}), { ok: true, source: 'none', effortsSource: 'none', models: [] })
  assert.deepEqual(
    await collectModels({ llm: { listProviders: () => [], listModels: async () => [] }, agents: { list: () => [] } }),
    { ok: true, source: 'none', effortsSource: 'none', models: [] },
  )
})

test('collectModels：某个 provider 枚举失败不影响别的', async () => {
  const r = await collectModels({
    llm: {
      listProviders: () => [{ id: 'bad' }, { id: 'good' }],
      listModels: async (p) => { if (p === 'bad') throw new Error('boom'); return [{ provider: p, id: 'm' }] },
    },
  })
  assert.equal(r.source, 'llm')
  assert.deepEqual(r.models, [{ provider: 'good', model: 'm', efforts: [] }])
})

// ───────── v0.12.0：推理等级 ─────────

test('collectModels：listModels 条目自带 efforts 就透出', async () => {
  const r = await collectModels({
    llm: {
      listProviders: () => [{ id: 'p' }],
      listModels: async () => [
        { provider: 'p', id: 'm1', reasoningEfforts: ['low', 'high'], defaultReasoningEffort: 'high' },
        { provider: 'p', id: 'm2', reasoning: { efforts: [{ id: 'medium' }], defaultEffort: 'medium' } },
      ],
    },
  })
  assert.equal(r.effortsSource, 'listModels')
  assert.deepEqual(r.models, [
    { provider: 'p', model: 'm1', efforts: ['low', 'high'], defaultEffort: 'high' },
    { provider: 'p', model: 'm2', efforts: ['medium'], defaultEffort: 'medium' },
  ])
})

test('collectModels：条目没带 efforts 就退 resolveModelInfo', async () => {
  const asked = []
  const r = await collectModels({
    llm: {
      listProviders: () => [{ id: 'p' }],
      listModels: async () => [{ provider: 'p', id: 'm1' }, { provider: 'p', id: 'm2' }],
      resolveModelInfo: async (provider, model) => {
        asked.push(provider + '/' + model)
        if (model === 'm2') return {} // 没有 reasoning 元数据 → 留空
        return { reasoning: { efforts: [{ id: 'low', name: 'Low' }, { id: 'max', name: 'Max' }], defaultEffort: 'max' } }
      },
    },
  })
  assert.equal(r.effortsSource, 'resolveModelInfo')
  assert.deepEqual(asked, ['p/m1', 'p/m2'])
  assert.deepEqual(r.models, [
    { provider: 'p', model: 'm1', efforts: ['low', 'max'], defaultEffort: 'max' },
    { provider: 'p', model: 'm2', efforts: [] },
  ])
})

test('collectModels：resolveModelInfo 抛错 / 不存在都不崩，efforts 为空', async () => {
  const threw = await collectModels({
    llm: {
      listProviders: () => [{ id: 'p' }],
      listModels: async () => [{ provider: 'p', id: 'm' }],
      resolveModelInfo: async () => { throw new Error('boom') },
    },
  })
  assert.equal(threw.effortsSource, 'none')
  assert.deepEqual(threw.models, [{ provider: 'p', model: 'm', efforts: [] }])

  const missing = await collectModels({
    llm: { listProviders: () => [{ id: 'p' }], listModels: async () => [{ provider: 'p', id: 'm' }] },
  })
  assert.equal(missing.effortsSource, 'none')
  assert.deepEqual(missing.models, [{ provider: 'p', model: 'm', efforts: [] }])
})

test('effortIdsFrom：字符串 / 对象 / 数组都拍平去重', () => {
  assert.deepEqual(effortIdsFrom(['low', { id: 'high' }, { name: 'max' }, 'low']), ['low', 'high', 'max'])
  assert.deepEqual(effortIdsFrom(undefined), [])
  assert.deepEqual(effortIdsFrom({ efforts: ['a'] }), ['a'])
})

test('normalizeModelList：分组 / 字符串 / 对象都拍平去重', () => {
  assert.deepEqual(
    normalizeModelList([
      { provider: 'p', models: [{ id: 'a' }, { id: 'b' }] },
      'p/c',
      { provider: 'p', model: 'a' },
    ]),
    [{ provider: 'p', model: 'a' }, { provider: 'p', model: 'b' }, { provider: 'p', model: 'c' }],
  )
})
