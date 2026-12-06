/**
 * v0.12.0：给「自动整理用哪个模型 + 推理等级」找候选。
 *
 * 模型列表的探测顺序（source 会写清楚走的是哪一条）：
 *   1. ctx.llm —— dsh-llm 的 LlmService（super(ctx, 'llm')），
 *      listProviders() → [{ id, name }]，再对每个 provider 调 async listModels(id) → [{ provider, id, name, ... }]
 *   2. ctx.modelCatalog?.list?.() / ctx.modelCatalog?.models（有些版本/插件会挂，本机没有）
 *   3. ctx.models?.list?.()（同上，本机没有）
 *   4. 兜底：遍历 ctx.agents.list() 的 agent.model.current()，去重
 * 全都拿不到 → { ok: true, source: 'none', models: [] }
 *
 * 推理等级（efforts）的来源：
 *   - 先看 listModels 的条目自己带不带 reasoningEfforts / efforts / reasoning.efforts（本机没有）；
 *   - 没有就用 llm.resolveModelInfo(provider, model) 的 reasoning.efforts[].id（dsh-llm 会归一这段，
 *     本机是这条能拿到）；查不到 / 超时 / 抛错就留空数组，不编。
 *   effortsSource: 'listModels' | 'resolveModelInfo' | 'none'。
 */

/** 把一条模型元数据归一成 {provider, model}；认不出来返回 null */
export function normalizeModelEntry(entry) {
  if (!entry) return null
  if (typeof entry === 'string') {
    const i = entry.indexOf('/')
    if (i <= 0 || i === entry.length - 1) return null
    return { provider: entry.slice(0, i).trim(), model: entry.slice(i + 1).trim() }
  }
  if (typeof entry !== 'object' || Array.isArray(entry)) return null
  const provider = entry.provider ?? entry.providerId ?? entry.adapter
  const model = entry.model ?? entry.id ?? entry.modelId ?? entry.name
  if (typeof provider !== 'string' || typeof model !== 'string') return null
  const p = provider.trim()
  const m = model.trim()
  return p && m ? { provider: p, model: m } : null
}

/**
 * 把各种形状的返回值拍平成去重后的 [{provider, model}]：
 * 数组 / 字符串 "provider/model" / {provider, models:[...]} 分组 / {provider,id}。
 */
export function normalizeModelList(rows) {
  const out = []
  const push = (p, m) => {
    if (!p || !m) return
    if (out.some((x) => x.provider === p && x.model === m)) return
    out.push({ provider: p, model: m })
  }
  const visit = (entry) => {
    if (entry === null || entry === undefined) return
    if (Array.isArray(entry)) { for (const e of entry) visit(e); return }
    if (typeof entry === 'string') { const e = normalizeModelEntry(entry); if (e) push(e.provider, e.model); return }
    if (typeof entry !== 'object') return
    const provider = entry.provider ?? entry.providerId ?? entry.adapter
    if (Array.isArray(entry.models)) {
      for (const m of entry.models) {
        if (m && typeof m === 'object') visit({ provider: m.provider ?? provider, ...m })
        else if (provider) visit({ provider, model: String(m) })
      }
      return
    }
    const e = normalizeModelEntry(entry)
    if (e) push(e.provider, e.model)
  }
  visit(rows)
  return out
}

/** 把 efforts 的各种形状（字符串 / {id,name} / 数组 / {reasoning:{efforts}}）拍平成 id 数组 */
export function effortIdsFrom(value) {
  const out = []
  const push = (v) => {
    const s = typeof v === 'string' ? v.trim() : ''
    if (s && !out.includes(s)) out.push(s)
  }
  const visit = (v) => {
    if (v === null || v === undefined) return
    if (typeof v === 'string') { push(v); return }
    if (Array.isArray(v)) { for (const x of v) visit(x); return }
    if (typeof v === 'object') {
      if (Array.isArray(v.efforts)) { visit(v.efforts); return }
      const id = v.id ?? v.effort ?? v.level ?? v.value
      if (typeof id === 'string') push(id)
      else if (typeof v.name === 'string') push(v.name)
    }
  }
  visit(value)
  return out
}

/** 从一条 listModels 条目里抠 efforts / 默认等级（没有就是空） */
export function effortsOfEntry(entry) {
  if (!entry || typeof entry !== 'object') return { efforts: [], defaultEffort: '' }
  const raw = entry.reasoningEfforts ?? entry.efforts ?? (entry.reasoning && entry.reasoning.efforts)
  const efforts = effortIdsFrom(raw)
  const defRaw = entry.defaultReasoningEffort ?? entry.defaultEffort ?? (entry.reasoning && entry.reasoning.defaultEffort)
  const defaultEffort = typeof defRaw === 'string' && defRaw.trim() ? defRaw.trim() : ''
  return { efforts, defaultEffort }
}

function safe(fn, fallback) {
  try { return fn() } catch { return fallback }
}

const emptyEntry = (e) => ({ provider: e.provider, model: e.model, efforts: [], defaultEffort: '' })

/**
 * 补 efforts：listModels 的条目没带就逐条问 resolveModelInfo（真实的 reasoning 元数据）。
 * 有总时限和条数上限，避免面板接口被慢 provider 拖死；查不到就留空。
 */
async function enrichEfforts(llm, entries, { deadlineMs = 2500, maxModels = 40 } = {}) {
  if (!llm || typeof llm.resolveModelInfo !== 'function') return false
  const started = Date.now()
  let touched = false
  let attempts = 0
  for (const e of entries) {
    if (e.efforts.length) continue
    if (attempts >= maxModels) break
    if (Date.now() - started > deadlineMs) break
    attempts += 1
    try {
      const info = await llm.resolveModelInfo(e.provider, e.model)
      const reasoning = info && info.reasoning
      if (!reasoning) continue
      const ids = effortIdsFrom(reasoning.efforts)
      if (ids.length) { e.efforts = ids; touched = true }
      if (typeof reasoning.defaultEffort === 'string' && reasoning.defaultEffort) e.defaultEffort = reasoning.defaultEffort
    } catch {
      /* 这个模型查不到就留空，不影响别的 */
    }
  }
  return touched
}

/**
 * 按优先级探测模型列表（每条带 efforts）。
 * @param {{llm?:object, modelCatalog?:object, models?:object, agents?:object, effortDeadlineMs?:number}} sources
 * @returns {Promise<{ok:boolean, source:string, effortsSource:string, models:{provider:string,model:string,efforts:string[],defaultEffort?:string}[]}>}
 */
export async function collectModels(sources = {}) {
  const { llm, modelCatalog, models, agents } = sources

  const finish = async (source, entries) => {
    const fromList = entries.some((e) => e.efforts.length > 0)
    const enriched = await enrichEfforts(llm, entries, {
      deadlineMs: Number(sources.effortDeadlineMs) > 0 ? Number(sources.effortDeadlineMs) : 2500,
    })
    const effortsSource = fromList ? 'listModels' : (enriched ? 'resolveModelInfo' : 'none')
    return {
      ok: true,
      source,
      effortsSource,
      models: entries.map((e) => ({
        provider: e.provider,
        model: e.model,
        efforts: [...e.efforts],
        ...(e.defaultEffort ? { defaultEffort: e.defaultEffort } : {}),
      })),
    }
  }

  // 1) ctx.llm（宿主真实入口）
  if (llm && typeof llm.listProviders === 'function' && typeof llm.listModels === 'function') {
    const providers = safe(() => llm.listProviders(), null)
    if (Array.isArray(providers) && providers.length) {
      const entries = []
      const push = (e) => {
        if (!e) return
        if (entries.some((x) => x.provider === e.provider && x.model === e.model)) return
        entries.push(e)
      }
      for (const p of providers) {
        const id = typeof p === 'string' ? p : (p && p.id)
        if (!id) continue
        try {
          const list = await llm.listModels(id)
          for (const row of Array.isArray(list) ? list : []) {
            const e = normalizeModelEntry(row)
            if (!e) continue
            const eff = effortsOfEntry(row)
            push({ ...e, efforts: eff.efforts, defaultEffort: eff.defaultEffort })
          }
        } catch {
          /* 某个 provider 枚举失败就跳过它，别把整条路拖垮 */
        }
      }
      if (entries.length) return finish('llm', entries)
    }
  }

  // 2) ctx.modelCatalog.list()
  if (modelCatalog && typeof modelCatalog.list === 'function') {
    try {
      const list = normalizeModelList(await modelCatalog.list()).map(emptyEntry)
      if (list.length) return finish('modelCatalog.list', list)
    } catch { /* 下一条 */ }
  }

  // 3) ctx.modelCatalog.models（可能是数组，也可能是函数）
  if (modelCatalog && modelCatalog.models !== undefined) {
    try {
      const raw = typeof modelCatalog.models === 'function' ? await modelCatalog.models() : modelCatalog.models
      const list = normalizeModelList(raw).map(emptyEntry)
      if (list.length) return finish('modelCatalog.models', list)
    } catch { /* 下一条 */ }
  }

  // 4) ctx.models.list()
  if (models && typeof models.list === 'function') {
    try {
      const list = normalizeModelList(await models.list()).map(emptyEntry)
      if (list.length) return finish('models.list', list)
    } catch { /* 下一条 */ }
  }

  // 5) 兜底：活着会话当前用的模型
  if (agents && typeof agents.list === 'function') {
    const rows = []
    const all = safe(() => agents.list(), null)
    for (const entry of Array.isArray(all) ? all : []) {
      const agent = entry && entry.agent ? entry.agent : entry
      const sel = safe(() => (agent && agent.model && typeof agent.model.current === 'function' ? agent.model.current() : null), null)
      if (sel && typeof sel.provider === 'string' && typeof sel.model === 'string') {
        rows.push({ provider: sel.provider, model: sel.model })
      }
    }
    const list = normalizeModelList(rows).map(emptyEntry)
    if (list.length) return finish('agents', list)
  }

  return { ok: true, source: 'none', effortsSource: 'none', models: [] }
}
