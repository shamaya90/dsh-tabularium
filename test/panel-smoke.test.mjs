/**
 * v0.10.0 面板冒烟：保留会话多选（可展开）。
 *
 * 用一套有状态的假 React（useState 会重渲染、useEffect 按 deps 只跑一次）把
 * 「记忆 → 整理」页真正渲染出来：先看到折叠行和已选数量，点开能看到会话列表和复选框，
 * 勾一个数量跟着变。语法/结构错了这里会炸。
 */

import { test } from 'node:test'
import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import vm from 'node:vm'
import { fileURLToPath } from 'node:url'

const SRC = readFileSync(fileURLToPath(new URL('../client.js', import.meta.url)), 'utf8')

const SETTINGS = {
  sessionsRoot: 'C:\\fake\\sessions',
  projcacheRoot: 'C:\\fake\\proj',
  digestBudget: 204800,
  keepSessionIds: ['session-keep-1'],
  keepSessionId: 'session-keep-1',
  autoTidyOn: true,
  autoTidyPercent: 85,
  autoTidyCooldownMin: 180,
  autoTidyNewSession: true,
  autoTidyEffort: 'low',
  tidyAllOthers: false,
  autoProtectCurrent: true,
  autoQuarantineArchived: false,
  vectorSearch: false,
  autoTidyByVolume: true,
  autoTidyMinMB: 8,
  autoTidyMinTurns: 150,
  autoTidyMinTotalTokens: 1500000,
  file: 'C:\\fake\\整理设置.json',
  exists: true,
}

const WORKSPACES = [
  { id: '3f1c2b9a-7d4e-4a51-9b0c-2e6f5a7c8d90', path: 'D:\\ws\\alpha', title: '工作区甲', sessionCount: 2 },
  { id: 'a1b2c3d4-e5f6-4a7b-8c9d-0e1f2a3b4c5d', path: 'D:\\ws\\beta', title: '', sessionCount: 0 },
]

const SESSIONS = [
  { id: 'session-keep-1', shortId: 'session-keep…1', title: '甲会话', turns: 3, bytes: 2048, class: '主线', reason: '无子代理线索' },
  { id: 'session-keep-2', shortId: 'session-keep…2', title: '乙会话', turns: 1, bytes: 512, class: '子代理', reason: '日志 origin=subagent' },
]

const ENTRIES = [
  { id: 'm-1', text: '他喜欢把复杂的事拆成小块做。', kind: '偏好', tier: 'long', confidence: 'B', clarity: 0.8, pinned: false },
  { id: 'm-2', text: '12-05 修好了插件。', kind: '事件', tier: 'short', confidence: 'A', clarity: 0.6, pinned: true },
]

const HITS = [
  { id: 'm-1', source: '记忆卡片', line: 3, kind: '偏好', kindLabel: '记忆卡片', confidence: 'B', text: '他喜欢把复杂的事拆成小块做。' },
  { source: '日记/2026-12/2026-12-05.md', line: 12, date: '2026-12-05', text: '机器又修了一次。' },
]

const OVERVIEW = {
  ok: true,
  root: 'C:\\fake\\mem',
  pluginDir: 'C:\\fake\\plugin',
  files: [
    { key: 'root', label: '记忆根', path: 'C:\\fake\\mem', kind: 'dir', exists: true },
    { key: 'memory', label: '记忆库/记忆.jsonl', path: 'C:\\fake\\mem\\记忆库\\记忆.jsonl', kind: 'file', exists: true, bytes: 2048 },
    { key: 'relation', label: '关系.md', path: 'C:\\fake\\mem\\关系.md', kind: 'file', exists: true, bytes: 512 },
    { key: 'index', label: '记忆索引.md', path: 'C:\\fake\\mem\\记忆索引.md', kind: 'file', exists: false },
    { key: 'diary', label: '日记/', path: 'C:\\fake\\mem\\日记', kind: 'dir', exists: false },
  ],
}

function makeFetch() {
  const calls = []
  const fetch = async (url, opts) => {
    const u = String(url)
    calls.push({ u, method: (opts && opts.method) || 'GET', body: opts && opts.body ? JSON.parse(opts.body) : undefined })
    const reply = (v) => ({ ok: true, status: 200, json: async () => v })
    if (u.includes('/tabularium/overview')) return reply(OVERVIEW)
    if (u.includes('/tabularium/entries')) return reply({ ok: true, rows: ENTRIES, total: ENTRIES.length })
    if (u.includes('/tabularium/search')) return reply({ ok: true, hits: HITS, truncated: true, remaining: 4, used: 900 })
    if (u.includes('/stats')) return reply({ ok: true, total: 2, active: 2, forgotten: 0, superseded: 0, byKind: { 偏好: 1, 事件: 1 }, byConf: { A: 1, B: 1 }, avgClarity: 0.7, conflicts: { total: 2, byCategory: { fact_update: 2 } } })
    if (u.includes('/conflicts/resolve')) return reply({ ok: true, note: '已用新的覆盖旧的（supersede）', category: 'fact_update' })
    if (u.includes('/tabularium/conflicts')) {
      return reply({
        ok: true,
        total: 2,
        byCategory: { fact_update: 2 },
        groups: [{
          category: 'fact_update',
          label: '事实更新',
          items: [{
            a: { id: 'm-1', text: '默认模型是 gpt-6', kind: '知识' },
            b: { id: 'm-2', text: '默认模型改成 gpt-7', kind: '知识' },
            similarity: 0.8,
            suggestion: '建议用新的覆盖旧的（supersede），历史保留',
            needs_human: false,
            reason: '同一实体',
          }],
        }, {
          category: 'contradiction',
          label: '疑似矛盾',
          items: [{
            a: { id: 'c-1', text: '服务器上可以跑 Docker', kind: '知识' },
            b: { id: 'c-2', text: '服务器上不可以跑 Docker', kind: '知识' },
            similarity: 0.9,
            suggestion: '疑似矛盾（否定词相反）：先人工确认，别自动覆盖',
            needs_human: true,
            reason: '否定词相反',
          }],
        }],
      })
    }
    if (u.includes('/archive/settings')) return reply({ ok: true, settings: SETTINGS })
    if (u.includes('/archive/plan')) {
      return reply({ ok: true, plan: { counts: { total: 2, bytes: 4096 }, sessions: SESSIONS } })
    }
    if (u.includes('/archive/session')) return reply({ ok: true, events: 3, files: [] })
    if (u.includes('/archive/apply')) {
      return reply({ ok: true, dryRun: true, actions: [{ ok: true, kind: '会话', path: '预演目标' }] })
    }
    if (u.includes('/tabularium/sessions')) return reply({ ok: true, sessions: SESSIONS })
    // v2.1.0：工作区下拉的数据源（接口按需求直接返回数组）
    if (u.includes('/tabularium/workspaces')) return reply(WORKSPACES)
    if (u.includes('/tabularium/models')) {
      return reply({
        ok: true,
        source: 'modelCatalog.list',
        effortsSource: 'listModels',
        models: [
          { provider: 'openai-custom', model: 'gpt-6.2-sol', efforts: ['low', 'high'], defaultEffort: 'high' },
          { provider: 'deepseek', model: 'deepseek-chat', efforts: [] },
        ],
      })
    }
    if (u.includes('/archive')) return reply({ ok: true, settings: SETTINGS })
    if (u.includes('/quarantine')) return reply({ ok: true, batches: [] })
    if (u.includes('/auto-tidy')) return reply({ ok: true, sessions: [], runningTidySession: '', tidyAllOthers: false, keepSessionIds: SETTINGS.keepSessionIds, text: '' })
    if (u.includes('/prompt')) return reply({ ok: true, text: '整理' })
    return reply({})
  }
  return { fetch, calls }
}

/** 有状态的迷你 React：useState 跨渲染保留并触发重渲染，useEffect 按 deps 只跑一次 */
function makeReact() {
  const states = []
  const deps = []
  const cleanups = []
  let idx = 0
  let effectIdx = 0
  let scheduled = false
  const effects = []

  const React = {
    createElement(type, props, ...children) {
      return { type, props: props || {}, children }
    },
    useState(init) {
      const i = idx++
      if (i >= states.length) states[i] = typeof init === 'function' ? init() : init
      const set = (v) => {
        const next = typeof v === 'function' ? v(states[i]) : v
        if (!Object.is(next, states[i])) {
          states[i] = next
          scheduled = true
        }
      }
      return [states[i], set]
    },
    useEffect(fn, depList) {
      const i = effectIdx++
      const prev = deps[i]
      const same = Array.isArray(depList) && Array.isArray(prev)
        && deps[i].length === depList.length && depList.every((d, j) => Object.is(d, deps[i][j]))
      if (!same) {
        deps[i] = Array.isArray(depList) ? [...depList] : undefined
        effects.push(fn)
      }
    },
  }

  /** 渲染到稳定（最多 40 轮）：每轮跑一遍 effect，flush 一轮宏任务让 fetch 落地 */
  async function settle(Component) {
    let el = null
    for (let round = 0; round < 40; round += 1) {
      idx = 0
      effectIdx = 0
      effects.length = 0
      scheduled = false
      el = Component()
      // 设置页注册的是包了一层的组件（h(Panel)），这里把它展开成真正的元素树
      for (let depth = 0; depth < 5 && el && typeof el.type === 'function'; depth += 1) {
        el = el.type(el.props)
      }
      for (const fn of effects) {
        const d = fn()
        if (typeof d === 'function') cleanups.push(d)
      }
      await Promise.resolve()
      await new Promise((resolve) => setTimeout(resolve, 0))
      if (!scheduled) return el
    }
    throw new Error('渲染 40 轮还没稳定（可能有死循环的 setState）')
  }

  return { React, settle, cleanups }
}

function walk(node, visit) {
  if (node === null || node === undefined) return
  if (Array.isArray(node)) { for (const n of node) walk(n, visit); return }
  if (typeof node === 'string' || typeof node === 'number') { visit(node); return }
  if (typeof node !== 'object') return
  visit(node)
  for (const c of node.children || []) walk(c, visit)
}

function textOf(node) {
  const out = []
  walk(node, (n) => { if (typeof n === 'string' || typeof n === 'number') out.push(String(n)) })
  return out.join(' ')
}

function find(node, pred) {
  const hits = []
  walk(node, (n) => { if (n && typeof n === 'object' && pred(n)) hits.push(n) })
  return hits
}

function boot() {
  let capture = null
  const copied = []
  const { React, settle, cleanups } = makeReact()
  const { fetch, calls } = makeFetch()
  const ctx = {
    window: { __ModuleLoader__: { load: (m) => { capture = m } } },
    fetch,
    console,
    setTimeout,
    navigator: { clipboard: { writeText: (t) => copied.push(String(t)) } },
  }
  vm.createContext(ctx)
  vm.runInContext(SRC, ctx)
  if (!capture) throw new Error('没有调用 __ModuleLoader__.load')
  const mod = capture.factory((n) => (n === 'react' ? React : {}))
  let registered = null
  const slots = { inject: (_n, fn) => fn(), register: (d, f) => { registered = { d, f } } }
  const commandUi = { register: () => () => {} }
  mod.apply({
    get: () => slots,
    effect: (f) => f(),
    inject: (_deps, fn) => fn({ get: (n) => (n === 'commandUi' ? commandUi : slots), effect: (f) => f() }),
  })
  if (!registered || typeof registered.f !== 'function') throw new Error('没有注册设置页 section')
  return { Panel: registered.f, settle, calls, cleanups, copied }
}

test('保留会话：折叠行显示已选数量，点开能渲染会话列表并勾选', async () => {
  const { Panel, settle } = boot()

  // 1) 先切到「整理」页，等设置加载完 → 折叠行 + 已选 1 个
  let el = await settle(Panel)
  const tabs = find(el, (n) => typeof n.props.onClick === 'function' && textOf(n).trim() === '整理')
  assert.ok(tabs.length >= 1, '要有「整理」页签')
  tabs[0].props.onClick({ type: 'click' })
  el = await settle(Panel)
  let text = textOf(el)
  assert.match(text, /保留会话（勾选的不动）/, '要有「保留会话」可展开行')
  // v1.0.6：自动保护当前会话的勾选 + 风险说明
  assert.match(text, /自动保护正在运行的会话（关掉后可以删自己所在的会话）/)
  assert.match(text, /风险自负/)
  // v2.0.3：体积触发开关 + 两个阈值输入
  assert.match(text, /按日志体积也触发/)
  assert.match(text, /日志 ≥（MB）/)
  assert.match(text, /轮数 ≥（轮）/)
  assert.match(text, /累计 token ≥（万）/)
  assert.match(text, /默认 150 万/)
  // v1.1.1：危险区自动隔离的勾选 + 红字后果
  assert.match(text, /整理完自动把会话移进隔离区（不再等我说「删」）/)
  assert.match(text, /归档仍在，但会话会立刻从列表消失；要找回得去隔离区还原/)
  const aqLabel = find(el, (n) => n.type === 'label' && textOf(n).includes('整理完自动把会话移进隔离区'))[0]
  assert.ok(aqLabel, '要有自动隔离的 label')
  const aqBox = find(aqLabel, (n) => n.type === 'input' && n.props.type === 'checkbox')[0]
  assert.ok(aqBox, '要有复选框')
  assert.equal(aqBox.props.checked, false, '默认应该是关的')
  aqBox.props.onChange({ target: { checked: true } })
  el = await settle(Panel)
  const aqLabel2 = find(el, (n) => n.type === 'label' && textOf(n).includes('整理完自动把会话移进隔离区'))[0]
  const aqBox2 = find(aqLabel2, (n) => n.type === 'input' && n.props.type === 'checkbox')[0]
  assert.equal(aqBox2.props.checked, true, '点一下要能勾上')
  text = textOf(el)
  const protectLabel = find(el, (n) => n.type === 'label' && textOf(n).includes('自动保护正在运行的会话'))[0]
  assert.ok(protectLabel, '要有自动保护的 label')
  const protectBox = find(protectLabel, (n) => n.type === 'input' && n.props.type === 'checkbox')[0]
  assert.ok(protectBox, '要有复选框')
  assert.equal(protectBox.props.checked, true, '默认应该是勾上的')
  protectBox.props.onChange({ target: { checked: false } })
  el = await settle(Panel)
  const label2 = find(el, (n) => n.type === 'label' && textOf(n).includes('自动保护正在运行的会话'))[0]
  const box2 = find(label2, (n) => n.type === 'input' && n.props.type === 'checkbox')[0]
  assert.equal(box2.props.checked, false, '点一下要能取消勾选')
  box2.props.onChange({ target: { checked: true } })
  el = await settle(Panel)
  text = textOf(el)
  assert.match(text, /已选 1 个/, '折叠行要带已选数量')
  assert.equal(find(el, (n) => n.type === 'input' && n.props.type === 'checkbox' && textOf(n).includes('甲会话')).length, 0, '折叠时不该渲染会话行')

  // 2) 点开：加载 /sessions 并渲染两行复选框
  const headers = find(el, (n) => typeof n.props.onClick === 'function' && textOf(n).includes('保留会话（勾选的不动）'))
  assert.ok(headers.length >= 1, '折叠行要可点')
  headers[0].props.onClick({ type: 'click' })
  el = await settle(Panel)
  text = textOf(el)
  assert.match(text, /读取会话列表|甲会话/, '展开后要拉会话列表')
  await settle(Panel)
  el = await settle(Panel)
  text = textOf(el)
  assert.match(text, /甲会话/)
  assert.match(text, /乙会话/)
  assert.match(text, /勾选的会话不会被整理/, '要有那行小字')
  assert.match(text, /包括当前会话/)

  const boxes = find(el, (n) => n.type === 'input' && n.props.type === 'checkbox')
  // 危险区里还有一个 includePatch 复选框，所以这里按「附近有会话标题」来找
  const row = (title) => find(el, (n) => n.type === 'label' && textOf(n).includes(title))
  const labelA = row('甲会话')
  const labelB = row('乙会话')
  assert.equal(labelA.length, 1)
  assert.equal(labelB.length, 1)
  const boxA = find(labelA[0], (n) => n.type === 'input' && n.props.type === 'checkbox')[0]
  const boxB = find(labelB[0], (n) => n.type === 'input' && n.props.type === 'checkbox')[0]
  assert.equal(boxA.props.checked, true, '甲会话在 keepSessionIds 里，应勾上')
  assert.equal(boxB.props.checked, false)
  assert.ok(boxes.length >= 2)

  // 3) 勾上乙会话 → 已选 2 个
  boxB.props.onChange({ target: { checked: true } })
  el = await settle(Panel)
  text = textOf(el)
  assert.match(text, /已选 2 个/)

  // 4) v0.11.0：模型下拉（列表来自 /models），第一项是「沿用旧会话」
  assert.match(text, /整理用的模型/)
  const selects = find(el, (n) => n.type === 'select')
  const modelSelect = selects.find((s) => textOf(s).includes('沿用旧会话'))
  assert.ok(modelSelect, '要有「整理用的模型」下拉')
  const optionTexts = find(modelSelect, (n) => n.type === 'option').map((o) => textOf(o))
  assert.ok(optionTexts.includes('沿用旧会话'))
  assert.ok(optionTexts.some((t) => t.includes('openai-custom/gpt-6.2-sol')), '选项要来自 /models')
  assert.match(text, /来源 modelCatalog\.list/)
  assert.match(text, /等级来源 模型条目自带/)

  // 5) v0.12.0：推理等级并排；选模型后等级选项跟着换
  const effortOf = (tree) => find(tree, (n) => n.type === 'select' && n.props.title === '推理等级')[0]
  let effortSelect = effortOf(el)
  assert.ok(effortSelect, '要有推理等级下拉')
  const optTexts = (s) => find(s, (n) => n.type === 'option').map((o) => textOf(o))
  assert.deepEqual(optTexts(effortSelect), ['low', 'medium', 'high'], '没选模型时用兜底三档')
  assert.equal(effortSelect.props.value, 'low')

  // 选 openai-custom：等级切到默认 high，选项变成该模型的 efforts
  modelSelect.props.onChange({ target: { value: 'openai-custom/gpt-6.2-sol' } })
  el = await settle(Panel)
  effortSelect = effortOf(el)
  assert.deepEqual(optTexts(effortSelect), ['low', 'high'])
  assert.equal(effortSelect.props.value, 'high')

  // 换 deepseek（没声明 efforts）：退回 low/medium/high，等级回 low
  const modelSelect2 = find(el, (n) => n.type === 'select' && textOf(n).includes('沿用旧会话'))[0]
  modelSelect2.props.onChange({ target: { value: 'deepseek/deepseek-chat' } })
  el = await settle(Panel)
  effortSelect = effortOf(el)
  assert.deepEqual(optTexts(effortSelect), ['low', 'medium', 'high'])
  assert.equal(effortSelect.props.value, 'low')
})

test('整理预演不要求确认词，归档新勾选的会话后须重新预演', async () => {
  const { Panel, settle, calls } = boot()
  let el = await settle(Panel)
  const button = (label) => find(el, (n) => n.type === 'button' && textOf(n).trim() === label)[0]
  button('整理').props.onClick()
  el = await settle(Panel)
  button('扫描会话').props.onClick()
  el = await settle(Panel)
  const check = find(el, (n) => n.type === 'label' && textOf(n).trim() === '选')[0]
  find(check, (n) => n.type === 'input')[0].props.onChange()
  el = await settle(Panel)
  const preview = () => button('预演（只算不动）')
  const execute = () => button('执行（真的移走 / 改引用）')
  assert.equal(preview().props.disabled, false)
  preview().props.onClick()
  el = await settle(Panel)
  assert.deepEqual(calls.find((call) => call.u.endsWith('/archive/apply')).body.sessionIds, [SESSIONS[0].id])
  assert.equal(execute().props.disabled, true)
  find(el, (n) => n.type === 'input' && n.props.placeholder?.includes('手打「删除」'))[0]
    .props.onChange({ target: { value: '删除' } })
  el = await settle(Panel)
  assert.equal(execute().props.disabled, false)
  const archiveButtons = find(el, (n) => n.type === 'button' && textOf(n).trim() === '归档')
  archiveButtons[1].props.onClick()
  el = await settle(Panel)
  assert.equal(execute().props.disabled, true)
  assert.doesNotMatch(textOf(el), /预演目标/)
})

test('v1.2：条目行显示 tier 小标签', async () => {
  const { Panel, settle } = boot()
  let el = await settle(Panel)
  const tab = find(el, (n) => typeof n.props.onClick === 'function' && textOf(n).trim() === '条目')[0]
  assert.ok(tab, '要有「条目」页签')
  tab.props.onClick({ type: 'click' })
  el = await settle(Panel)
  el = await settle(Panel)
  const text = textOf(el)
  assert.match(text, /long/, '偏好卡应显示 long')
  assert.match(text, /short/, '事件卡应显示 short')
})

test('v0.12.1：三个页签；条目页空查询打 /entries，输入打 /search，清空回 /entries', async () => {
  const { Panel, settle, calls } = boot()
  let el = await settle(Panel)

  // 1) 页签只剩三个
  const tabLabels = find(el, (n) => typeof n.props.onClick === 'function' && ['概览', '条目', '搜索', '整理'].includes(textOf(n).trim()))
    .map((n) => textOf(n).trim())
  assert.deepEqual(tabLabels, ['概览', '条目', '整理'], '页签应该是 概览/条目/整理')

  // 2) 切到条目：空查询 → /entries（挂载时已经打过一次），列表渲染出来
  const tab = find(el, (n) => typeof n.props.onClick === 'function' && textOf(n).trim() === '条目')[0]
  tab.props.onClick({ type: 'click' })
  el = await settle(Panel)
  const urls = () => calls.map((c) => c.u)
  assert.ok(urls().some((u) => u.includes('/entries')), '空查询要打 /entries')
  assert.ok(!urls().some((u) => u.includes('/search')), '空查询不该打 /search')
  assert.match(textOf(el), /他喜欢把复杂的事拆成小块做/)
  assert.match(textOf(el), /没有|全部类型/)

  // 3) 输入 → /search（带 q / budget；类型是空的就不该带 kind）
  const searchInput = () => find(el, (n) => n.type === 'input' && String(n.props.placeholder || '').includes('搜关键词'))[0]
  searchInput().props.onChange({ target: { value: '机器' } })
  el = await settle(Panel)
  let last = calls[calls.length - 1].u
  assert.ok(last.includes('/search'), '有输入要打 /search：' + last)
  assert.ok(last.includes('q=' + encodeURIComponent('机器')), '要带 q：' + last)
  assert.ok(last.includes('budget=4000'), '要带 budget：' + last)
  assert.ok(!last.includes('kind='), '没选类型就不该带 kind：' + last)
  assert.match(textOf(el), /命中 2 条/)
  assert.match(textOf(el), /预算不够，还有 4 个文件/)

  // 4) 清空 → 回 /entries
  searchInput().props.onChange({ target: { value: '' } })
  el = await settle(Panel)
  last = calls[calls.length - 1].u
  assert.ok(last.includes('/entries'), '清空要回 /entries：' + last)
  assert.ok(!last.includes('q='), '条目请求不该带 q：' + last)

  // 5) 筛选项改动要带上参数（条目流）
  const kindSelect = () => find(el, (n) => n.type === 'select' && n.props.title === '类型')[0]
  kindSelect().props.onChange({ target: { value: '事件' } })
  el = await settle(Panel)
  last = calls[calls.length - 1].u
  assert.ok(last.includes('/entries'), last)
  assert.ok(last.includes('kind=' + encodeURIComponent('事件')), '类型要带上：' + last)

  // 6) 搜索状态下改可信度 → /search 同时带 kind 和 confidence
  searchInput().props.onChange({ target: { value: '机器' } })
  el = await settle(Panel)
  const confSelect = () => find(el, (n) => n.type === 'select' && n.props.title === '可信度')[0]
  confSelect().props.onChange({ target: { value: 'B' } })
  el = await settle(Panel)
  last = calls[calls.length - 1].u
  assert.ok(last.includes('/search'), last)
  assert.ok(last.includes('confidence=B'), '可信度要带上：' + last)
  assert.ok(last.includes('kind=' + encodeURIComponent('事件')), '原来的类型也要保留：' + last)

  // 7) 出处点一下能展开、复制
  const srcLine = find(el, (n) => typeof n.props.onClick === 'function' && n.props.title === '点一下展开出处')[0]
  assert.ok(srcLine, '命中要有可点的出处行')
  srcLine.props.onClick({ type: 'click' })
  el = await settle(Panel)
  assert.match(textOf(el), /出处：记忆卡片 第 3 行/)
  assert.match(textOf(el), /复制出处/)
})

test('v1.3：条目页冲突提示，点开走 /conflicts', async () => {
  const { Panel, settle, calls } = boot()
  let el = await settle(Panel)
  const tab = find(el, (n) => typeof n.props.onClick === 'function' && textOf(n).trim() === '条目')[0]
  assert.ok(tab, '要有「条目」页签')
  tab.props.onClick({ type: 'click' })
  el = await settle(Panel)
  el = await settle(Panel)
  assert.match(textOf(el), /2 条可能是冲突，点这里看/)

  const hint = find(el, (n) => typeof n.props.onClick === 'function' && textOf(n).includes('条可能是冲突'))[0]
  assert.ok(hint, '提示行要可点')
  hint.props.onClick({ type: 'click' })
  el = await settle(Panel)
  assert.match(textOf(el), /事实更新/)
  assert.match(textOf(el), /建议用新的覆盖旧的/)
  assert.ok(calls.some((c) => c.u.includes('/conflicts')), '要点 /conflicts')
})

test('v2.0：条目页向量检索勾选，默认关，点开写设置', async () => {
  const { Panel, settle, calls } = boot()
  let el = await settle(Panel)
  const tab = find(el, (n) => typeof n.props.onClick === 'function' && textOf(n).trim() === '条目')[0]
  assert.ok(tab, '要有「条目」页签')
  tab.props.onClick({ type: 'click' })
  el = await settle(Panel)
  el = await settle(Panel)
  assert.match(textOf(el), /向量检索（本地，默认关）/)
  const label = find(el, (n) => n.type === 'label' && textOf(n).includes('向量检索（本地，默认关）'))[0]
  assert.ok(label, '要有向量检索的 label')
  const box = find(label, (n) => n.type === 'input' && n.props.type === 'checkbox')[0]
  assert.ok(box, '要有复选框')
  assert.equal(box.props.checked, false, '默认关')
  box.props.onChange({ target: { checked: true } })
  el = await settle(Panel)
  assert.ok(calls.some((c) => c.method === 'POST' && c.u.includes('/archive/settings')), '要写设置')
  const label2 = find(el, (n) => n.type === 'label' && textOf(n).includes('向量检索（本地，默认关）'))[0]
  const box2 = find(label2, (n) => n.type === 'input' && n.props.type === 'checkbox')[0]
  assert.equal(box2.props.checked, true, '点开要变勾上')
})

test('v2.0.1：冲突条目三个按钮，内联确认后走 /conflicts/resolve', async () => {
  const { Panel, settle, calls } = boot()
  let el = await settle(Panel)
  const tab = find(el, (n) => typeof n.props.onClick === 'function' && textOf(n).trim() === '条目')[0]
  tab.props.onClick({ type: 'click' })
  el = await settle(Panel)
  const hint = find(el, (n) => typeof n.props.onClick === 'function' && textOf(n).includes('条可能是冲突'))[0]
  assert.ok(hint, '要先有冲突提示')
  hint.props.onClick({ type: 'click' })
  el = await settle(Panel)

  const text = textOf(el)
  assert.match(text, /用新的覆盖旧的/)
  assert.match(text, /都保留/)
  assert.match(text, /忘掉旧的/)
  assert.match(text, /事实更新/)
  assert.match(text, /建议先自己看一眼/)

  const overwrite = find(el, (n) => typeof n.props.onClick === 'function' && textOf(n).trim() === '用新的覆盖旧的')[0]
  assert.ok(overwrite, '要有覆盖按钮')
  overwrite.props.onClick({ type: 'click' })
  el = await settle(Panel)
  assert.match(textOf(el), /旧卡会标为已覆盖/, '要先弹确认文案')

  const yes = find(el, (n) => typeof n.props.onClick === 'function' && textOf(n).trim() === '确认执行')[0]
  assert.ok(yes, '要有确认执行')
  yes.props.onClick({ type: 'click' })
  el = await settle(Panel)
  const posted = calls.find((c) => c.method === 'POST' && c.u.includes('/conflicts/resolve'))
  assert.ok(posted, '要发 resolve 请求')
  assert.equal(posted.body.action, 'supersede')
  assert.equal(posted.body.oldId, 'm-1')
  assert.equal(posted.body.newId, 'm-2')
  assert.match(textOf(el), /已用新的覆盖旧的/)
})

test('v1.0.1：概览「文件在哪」列出路径、大小、还没建和迁移提示', async () => {
  const { Panel, settle, copied } = boot()
  const el = await settle(Panel)
  const text = textOf(el)

  assert.match(text, /文件在哪/)
  assert.match(text, /C:\\fake\\mem/, '要渲染实际记忆根')
  for (const label of ['记忆根', '记忆库/记忆.jsonl', '关系.md', '记忆索引.md', '日记/']) {
    assert.ok(text.includes(label), '缺了 ' + label)
  }
  assert.match(text, /2\.0 KB/, '有大小就显示')
  assert.match(text, /还没建/, '不存在的标灰')
  assert.match(text, /这些文件就是全部记忆/)
  assert.match(text, /先列清单再搬/)
  // v1.0.2：卸载不删记忆 + 插件代码在哪
  assert.match(text, /卸载或重装插件不会动它们/)
  assert.match(text, /指回同一个目录（或保持默认）就能接着用/)
  assert.match(text, /插件代码在 C:\\fake\\plugin/, '要标出 pluginDir')
  assert.match(text, /这里只放代码；记忆都在上面记忆根里/)

  // 点路径 = 复制
  const pathNode = find(el, (n) => typeof n.props.onClick === 'function' && n.props.title === '点一下复制路径')[0]
  assert.ok(pathNode, '路径要可点')
  pathNode.props.onClick({ type: 'click' })
  assert.ok(copied.includes('C:\\fake\\mem'), '点一下要把路径复制走：' + JSON.stringify(copied))
})
test('v2.1.0：自动整理区块的工作区下拉——先「不挂」，再列工作区，选了走设置保存', async () => {
  const { Panel, settle, calls } = boot()
  let el = await settle(Panel)
  const tabs = find(el, (n) => typeof n.props.onClick === 'function' && textOf(n).trim() === '整理')
  assert.ok(tabs.length >= 1, '要有「整理」页签')
  tabs[0].props.onClick({ type: 'click' })
  el = await settle(Panel)
  el = await settle(Panel)

  const text = textOf(el)
  assert.match(text, /整理会话挂到哪个工作区/, '自动整理区块要有工作区下拉')
  assert.match(text, /只在「新开会话跑」开着时生效/, '要写清什么时候生效')

  const fieldOf = () => find(el, (n) => n.type === 'select' && n.props.title === '整理会话挂到哪个工作区')[0]
  const select = fieldOf()
  assert.ok(select, '要有工作区下拉')
  assert.equal(select.props.value, '', '设置里没选时回显空串')

  const options = find(select, (n) => n.type === 'option').map((o) => textOf(o))
  assert.equal(options[0], '不挂（未分组）', '第一项必须是不挂')
  assert.ok(options.some((t) => t.includes('工作区甲') && t.includes('D:\\ws\\alpha')), '要有标题 + 路径：' + options.join(' | '))
  assert.ok(options.some((t) => t.includes('2 个会话')), '带会话数：' + options.join(' | '))
  assert.ok(options.some((t) => t.includes('D:\\ws\\beta')), '没有标题时用路径兜底：' + options.join(' | '))

  // 选一个 → 值回显 → 点「保存自动整理」带上这个键
  const wsId = '3f1c2b9a-7d4e-4a51-9b0c-2e6f5a7c8d90'
  select.props.onChange({ target: { value: wsId } })
  el = await settle(Panel)
  assert.equal(fieldOf().props.value, wsId, '选完要回显')

  const save = find(el, (n) => typeof n.props.onClick === 'function' && textOf(n).trim() === '保存自动整理')[0]
  assert.ok(save, '要有「保存自动整理」按钮')
  save.props.onClick({ type: 'click' })
  el = await settle(Panel)
  el = await settle(Panel)
  const posted = calls.find((c) => c.method === 'POST' && c.u.includes('/archive/settings'))
  assert.ok(posted, '要写设置')
  assert.equal(posted.body.autoTidyWorkspaceId, wsId, '保存时带上工作区 id')
  assert.match(textOf(el), /设置已保存/)
})
