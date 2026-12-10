/**
 * 整理设置：面板「整理」页改的那几项，存在记忆根下的 整理设置.json。
 *
 * 为什么单独一个文件：这些是「整理」这件事的开关和路径，不是插件运行配置；
 * 放在记忆根里，换机器、重装插件都还在，人能打开看、能手改。
 */

import { existsSync, readFileSync } from 'node:fs'
import { join } from 'node:path'
import { ensureRoot, writeTextAtomic } from './longpath.js'

export const SETTINGS_NAME = '整理设置.json'

export function settingsPath(root) {
  return join(root, SETTINGS_NAME)
}

function clampInt(v, lo, hi, dflt) {
  const n = Number.parseInt(String(v ?? ''), 10)
  if (!Number.isFinite(n)) return dflt
  return Math.min(hi, Math.max(lo, n))
}

function str(v, dflt) {
  const s = typeof v === 'string' ? v.trim() : ''
  return s || dflt
}

/** 合法会话 id：字母/数字开头，后接字母数字点下划线连字符 */
/** 浮点设置：坏值/空值用默认，合法值夹在 lo–hi */
function clampFloat(v, lo, hi, dflt) {
  const n = Number(v)
  if (!Number.isFinite(n)) return dflt
  return Math.max(lo, Math.min(hi, n))
}

export const SESSION_ID_RE = /^[A-Za-z0-9][A-Za-z0-9._-]*$/

/**
 * v2.1.0：工作区 id 的形态。宿主（dsh-workspace）用 `WorkspaceId(randomUUID())` 铸 id，
 * 所以只认 36 位 uuid；空串是合法值，意思是「不挂，落未分组」。
 */
export const WORKSPACE_ID_RE = /^[0-9a-fA-F]{8}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{12}$/

/** 是不是一个合法的工作区 id（空串不算：空是「不挂」） */
export function isWorkspaceId(v) {
  const s = typeof v === 'string' ? v.trim() : ''
  return s.length === 36 && WORKSPACE_ID_RE.test(s)
}

/** 归一：合法就给 trim 后的原串，其它一律空串（手改坏了也只当「不挂」，不炸读盘） */
export function normalizeWorkspaceId(v) {
  const s = typeof v === 'string' ? v.trim() : ''
  return isWorkspaceId(s) ? s : ''
}

/**
 * 把「数组 / 逗号(中英文)、空白、换行分隔的字符串 / 单值」归一成去重后的 id 列表。
 * @returns {{ids: string[], bad: string[]}} bad = 格式不合法的那些（保存时要拒）
 */
export function normalizeSessionIdList(v) {
  const raw = Array.isArray(v)
    ? v
    : (typeof v === 'string' ? v.split(/[,，\s]+/) : (v === null || v === undefined ? [] : [v]))
  const ids = []
  const bad = []
  for (const item of raw) {
    const id = String(item ?? '').trim()
    if (!id) continue
    if (!SESSION_ID_RE.test(id)) {
      bad.push(id)
      continue
    }
    if (!ids.includes(id)) ids.push(id)
  }
  return { ids, bad }
}

/** 字符串设置：非字符串/空白都当空串（这两个键「空」有明确含义，不能用默认值兜） */
function strOrEmpty(v, max = 200) {
  const s = typeof v === 'string' ? v.trim() : ''
  return s.length > max ? s.slice(0, max) : s
}

function bool(v, dflt) {
  if (typeof v === 'boolean') return v
  if (v === 0 || v === 1) return v === 1
  if (typeof v === 'string') {
    const s = v.trim().toLowerCase()
    if (s === 'true' || s === '1' || s === 'on') return true
    if (s === 'false' || s === '0' || s === 'off') return false
  }
  return dflt
}

/**
 * v0.9 新会话的推理等级白名单。
 * DSH 自己只校验「非空字符串」（dsh-agent: reasoningEffort: z.string().min(1)），
 * 真正的取值由 adapter 解释，所以白名单由插件这边守。
 * auto = 不传 reasoningEffort，交给模型/adapter 的默认值。
 */
export const EFFORT_LEVELS = Object.freeze(['off', 'minimal', 'low', 'medium', 'high', 'max', 'auto'])
export const DEFAULT_EFFORT = 'low'

/** 等级归一：转小写、去空格；不在白名单里的一律夹回 dflt（默认 low）。 */
export function normalizeEffort(v, dflt = DEFAULT_EFFORT) {
  const s = typeof v === 'string' ? v.trim().toLowerCase() : ''
  return EFFORT_LEVELS.includes(s) ? s : dflt
}

/** 读设置；兼容 BOM，文件缺失或内容不是有效的设置对象时使用默认值。 */
export function loadSettings(root, cfg) {
  const defaults = {
    sessionsRoot: cfg.sessionsRoot,
    projcacheRoot: cfg.projcacheRoot,
    keepSessionIds: [],
    // 派生字段：老调用方还在读；文件里不再写它
    keepSessionId: '',
    digestBudget: cfg.digestBudget,
    // v0.8 自动整理：开关 / 阈值百分比 / 冷却分钟
    autoTidyOn: true,
    autoTidyPercent: 85,
    autoTidyCooldownMin: 180,
    // v0.9 触发后新开一个会话去跑整理（不占用当前会话）+ 那个会话的推理等级
    autoTidyNewSession: true,
    autoTidyEffort: DEFAULT_EFFORT,
    // v0.9.2 整理范围：除当前会话和整理会话自己以外的所有会话都归档（默认只整理主线）
    tidyAllOthers: false,
    // v0.11.0 整理用哪个模型：两个都空 = 沿用旧会话的模型
    autoTidyProvider: '',
    autoTidyModel: '',
    // v1.0.6：apply 时自动把「正在执行的会话」加进保护集（默认开）
    autoProtectCurrent: true,
    // v1.1.1：归档成功后立刻把该会话移进隔离区（默认关，危险区开关）
    autoQuarantineArchived: false,
    // v2.0.3：自动整理除了上下文占比，也按日志体积 / 轮数触发
    //（压缩完 pressureTokens 会掉回 20%，大日志会话永远到不了 85%）
    autoTidyByVolume: true,
    autoTidyMinMB: 8,
    autoTidyMinTurns: 150,
    // v2.0.4：累计 token（压缩也不会把它变小）；0 = 不按 token 判
    autoTidyMinTotalTokens: 1500000,
    // v2.1.0：整理会话挂到哪个工作区（36 位 uuid；空 = 不挂，落「未分组」）
    autoTidyWorkspaceId: '',
    // v2.0：可选本地向量检索（默认关；关着时检索路径与 1.3 完全一致）
    vectorSearch: false,
    vectorWeight: 0.25,
    vectorEmbedCmd: '',
  }
  if (!existsSync(settingsPath(root))) return { ...defaults, file: settingsPath(root), exists: false }
  let data = {}
  try {
    const text = readFileSync(settingsPath(root), 'utf8').replace(/^\uFEFF/, '')
    const parsed = JSON.parse(text)
    if (parsed && typeof parsed === 'object' && !Array.isArray(parsed)) data = parsed
  } catch {
    data = {}
  }
  // 新键是数组；旧文件里的 keepSessionId（单数）并进来，顺序：数组在前，旧的补在后面
  const listed = normalizeSessionIdList(data.keepSessionIds)
  const legacy = normalizeSessionIdList(data.keepSessionId)
  const keepSessionIds = listed.ids.slice()
  for (const id of legacy.ids) if (!keepSessionIds.includes(id)) keepSessionIds.push(id)

  return {
    sessionsRoot: str(data.sessionsRoot, defaults.sessionsRoot),
    projcacheRoot: str(data.projcacheRoot, defaults.projcacheRoot),
    keepSessionIds,
    // 只读派生：老调用方还在读这个字段；写回时不再写它
    keepSessionId: keepSessionIds[0] || '',
    digestBudget: clampInt(data.digestBudget, 20480, 2097152, defaults.digestBudget),
    autoTidyOn: bool(data.autoTidyOn, defaults.autoTidyOn),
    autoTidyPercent: clampInt(data.autoTidyPercent, 1, 99, defaults.autoTidyPercent),
    autoTidyCooldownMin: clampInt(data.autoTidyCooldownMin, 5, 1440, defaults.autoTidyCooldownMin),
    autoTidyNewSession: bool(data.autoTidyNewSession, defaults.autoTidyNewSession),
    autoTidyEffort: normalizeEffort(data.autoTidyEffort, defaults.autoTidyEffort),
    tidyAllOthers: bool(data.tidyAllOthers, defaults.tidyAllOthers),
    autoTidyProvider: strOrEmpty(data.autoTidyProvider),
    autoTidyModel: strOrEmpty(data.autoTidyModel),
    autoProtectCurrent: bool(data.autoProtectCurrent, defaults.autoProtectCurrent),
    autoQuarantineArchived: bool(data.autoQuarantineArchived, defaults.autoQuarantineArchived),
    autoTidyByVolume: bool(data.autoTidyByVolume, defaults.autoTidyByVolume),
    autoTidyMinMB: clampInt(data.autoTidyMinMB, 1, 10240, defaults.autoTidyMinMB),
    autoTidyMinTurns: clampInt(data.autoTidyMinTurns, 1, 100000, defaults.autoTidyMinTurns),
    autoTidyMinTotalTokens: clampInt(data.autoTidyMinTotalTokens, 0, 1000000000000, defaults.autoTidyMinTotalTokens),
    // v2.1.0：手改坏了也只当「不挂」，不回退整份设置
    autoTidyWorkspaceId: normalizeWorkspaceId(data.autoTidyWorkspaceId),
    vectorSearch: bool(data.vectorSearch, defaults.vectorSearch),
    vectorWeight: clampFloat(data.vectorWeight, 0, 0.5, defaults.vectorWeight),
    vectorEmbedCmd: strOrEmpty(data.vectorEmbedCmd),
    file: settingsPath(root),
    exists: true,
  }
}

/**
 * 保存设置（只认这十个键；旧客户端少传的键沿用当前值）。
 * keepSessionId 允许为空，非空时必须是合法会话 id。
 * autoTidyEffort 不在白名单里时不报错，直接夹回 low（面板/手改都可能写错，别把整次保存废掉）。
 * @returns {{ok:boolean, note:string, settings?:object}}
 */
export function saveSettings(root, patch, cfg) {
  const cur = loadSettings(root, cfg)
  const p = patch && typeof patch === 'object' ? patch : {}
  // 新键优先；老客户端只传 keepSessionId（单数）也认，合并成数组；不传沿用当前值
  const rawKeep = p.keepSessionIds !== undefined
    ? p.keepSessionIds
    : (p.keepSessionId !== undefined ? p.keepSessionId : cur.keepSessionIds)
  const keep = normalizeSessionIdList(rawKeep)
  if (keep.bad.length) {
    return { ok: false, note: '保留的会话 id 只能有字母、数字、点、下划线、连字符：' + keep.bad.join('、') }
  }
  // v2.1.0：工作区 id 只收 36 位 uuid 或空串。填错整次拒绝——静默改成「不挂」
  // 会让面板上选过的值悄悄消失，比报错更难查。
  let autoTidyWorkspaceId = cur.autoTidyWorkspaceId
  if (p.autoTidyWorkspaceId !== undefined) {
    if (p.autoTidyWorkspaceId !== null && typeof p.autoTidyWorkspaceId !== 'string') {
      return { ok: false, note: 'autoTidyWorkspaceId 只能是 36 位 uuid 或空串' }
    }
    const raw = p.autoTidyWorkspaceId === null ? '' : p.autoTidyWorkspaceId.trim()
    if (raw && !isWorkspaceId(raw)) {
      return { ok: false, note: 'autoTidyWorkspaceId 只能是 36 位 uuid 或空串：' + raw }
    }
    autoTidyWorkspaceId = raw
  }
  const next = {
    sessionsRoot: str(p.sessionsRoot, cur.sessionsRoot),
    projcacheRoot: str(p.projcacheRoot, cur.projcacheRoot),
    digestBudget: clampInt(p.digestBudget, 20480, 2097152, cur.digestBudget),
    // 只写数组；旧的 keepSessionId 不再落盘
    keepSessionIds: keep.ids,
    // 开关必须认 false；不能用 || 兜底
    autoTidyOn: p.autoTidyOn !== undefined ? bool(p.autoTidyOn, cur.autoTidyOn) : cur.autoTidyOn,
    autoTidyPercent: clampInt(p.autoTidyPercent, 1, 99, cur.autoTidyPercent),
    autoTidyCooldownMin: clampInt(p.autoTidyCooldownMin, 5, 1440, cur.autoTidyCooldownMin),
    autoTidyNewSession: p.autoTidyNewSession !== undefined
      ? bool(p.autoTidyNewSession, cur.autoTidyNewSession)
      : cur.autoTidyNewSession,
    autoTidyEffort: p.autoTidyEffort !== undefined
      ? normalizeEffort(p.autoTidyEffort, DEFAULT_EFFORT)
      : cur.autoTidyEffort,
    tidyAllOthers: p.tidyAllOthers !== undefined ? bool(p.tidyAllOthers, cur.tidyAllOthers) : cur.tidyAllOthers,
    // v0.11.0：模型选择（空 = 沿用旧会话；保存时认空串，别用默认值兜）
    autoTidyProvider: p.autoTidyProvider !== undefined ? strOrEmpty(p.autoTidyProvider) : cur.autoTidyProvider,
    autoTidyModel: p.autoTidyModel !== undefined ? strOrEmpty(p.autoTidyModel) : cur.autoTidyModel,
    // v1.0.6：开关必须认 false
    autoProtectCurrent: p.autoProtectCurrent !== undefined
      ? bool(p.autoProtectCurrent, cur.autoProtectCurrent)
      : cur.autoProtectCurrent,
    // v1.1.1：危险区开关，默认关；传 false 必须落成 false
    autoQuarantineArchived: p.autoQuarantineArchived !== undefined
      ? bool(p.autoQuarantineArchived, cur.autoQuarantineArchived)
      : cur.autoQuarantineArchived,
    // v2.0.3：体积触发（开关认 false；阈值夹取）
    autoTidyByVolume: p.autoTidyByVolume !== undefined
      ? bool(p.autoTidyByVolume, cur.autoTidyByVolume)
      : cur.autoTidyByVolume,
    autoTidyMinMB: clampInt(p.autoTidyMinMB, 1, 10240, cur.autoTidyMinMB),
    autoTidyMinTurns: clampInt(p.autoTidyMinTurns, 1, 100000, cur.autoTidyMinTurns),
    // 0 = 关掉 token 判据，必须允许 0
    autoTidyMinTotalTokens: clampInt(p.autoTidyMinTotalTokens, 0, 1000000000000, cur.autoTidyMinTotalTokens),
    // v2.1.0：工作区（空 = 不挂）
    autoTidyWorkspaceId,
    // v2.0：向量检索（默认关；权重夹在 0–0.5）
    vectorSearch: p.vectorSearch !== undefined ? bool(p.vectorSearch, cur.vectorSearch) : cur.vectorSearch,
    vectorWeight: p.vectorWeight !== undefined
      ? clampFloat(p.vectorWeight, 0, 0.5, cur.vectorWeight)
      : cur.vectorWeight,
    vectorEmbedCmd: p.vectorEmbedCmd !== undefined ? strOrEmpty(p.vectorEmbedCmd) : cur.vectorEmbedCmd,
    updatedAt: new Date().toISOString(),
  }
  try {
    // 第一次保存就把 root 和 原文/摘要/.work 一起建出来，空环境下不用手建目录
    ensureRoot(root)
    writeTextAtomic(settingsPath(root), JSON.stringify(next, null, 2) + '\n')
  } catch (e) {
    return { ok: false, note: '写不进去：' + String(e && e.message ? e.message : e) }
  }
  return { ok: true, note: '已保存到 ' + settingsPath(root), settings: loadSettings(root, cfg) }
}
