/**
 * 配置：全部有默认值，cordis.patch.yml 里不写也能跑。
 *
 * v1.0.0：默认路径全部推导，不再有任何本机绝对路径。
 *   root            = $TABULARIUM_ROOT 或 ~/.dsh/tabularium
 *   sessionsRoot    = ~/.dsh/sessions
 *   projcacheRoot   = ~/.dsh/storages/session_projcache/sessions
 *   autoTidyLog     = <root>/auto-tidy.log
 */

import { homedir } from 'node:os'
import { join } from 'node:path'

/** 记忆根：环境变量 TABULARIUM_ROOT 优先，否则 ~/.dsh/tabularium */
export function defaultRoot(env = process.env) {
  const fromEnv = env && typeof env.TABULARIUM_ROOT === 'string' ? env.TABULARIUM_ROOT.trim() : ''
  return fromEnv || join(homedir(), '.dsh', 'tabularium')
}

export const DEFAULTS = {
  /** 记忆根目录 */
  root: defaultRoot(),
  /** 每轮注入的字数上限（硬预算）；v2.4.1 起 560，装得下导航 + 三天日记 + 他是谁 + 待复核 + 提示 */
  injectBudget: 560,
  /** mem_search / mem_list / mem_read 的默认字数上限 */
  searchBudget: 4000,
  /** 注入挂在上下文的哪个位置 */
  order: 9240,
  /** 注入开关 */
  context: true,
  /** mem_list 默认返回条数 */
  listLimit: 40,
  /** 会话日志根（mem_archive_plan / mem_archive_session 扫描用） */
  sessionsRoot: join(homedir(), '.dsh', 'sessions'),
  /** projcache 根（只读：标题 / 轮数 / parentSession） */
  projcacheRoot: join(homedir(), '.dsh', 'storages', 'session_projcache', 'sessions'),
  /** digest 的硬上限（字节） */
  digestBudget: 204800,
  /** v0.8 自动整理的巡检日志（最多 200 行，滚动截断） */
  autoTidyLog: join(defaultRoot(), 'auto-tidy.log'),
}

export function resolveConfig(raw) {
  const cfg = { ...DEFAULTS, ...(raw && typeof raw === 'object' ? raw : {}) }
  cfg.injectBudget = clampInt(cfg.injectBudget, 200, 4000, DEFAULTS.injectBudget)
  cfg.searchBudget = clampInt(cfg.searchBudget, 200, 20000, DEFAULTS.searchBudget)
  cfg.listLimit = clampInt(cfg.listLimit, 1, 500, DEFAULTS.listLimit)
  cfg.digestBudget = clampInt(cfg.digestBudget, 20480, 2 * 1024 * 1024, DEFAULTS.digestBudget)
  if (typeof cfg.root !== 'string' || !cfg.root.trim()) cfg.root = defaultRoot()
  if (typeof cfg.sessionsRoot !== 'string' || !cfg.sessionsRoot.trim()) cfg.sessionsRoot = DEFAULTS.sessionsRoot
  if (typeof cfg.projcacheRoot !== 'string' || !cfg.projcacheRoot.trim()) cfg.projcacheRoot = DEFAULTS.projcacheRoot
  // 日志默认跟着 root 走：root 换到别处（环境变量 / 面板设置）时不要还写老地方
  if (typeof raw?.autoTidyLog !== 'string' || !raw.autoTidyLog.trim()) cfg.autoTidyLog = join(cfg.root, 'auto-tidy.log')
  return cfg
}

function clampInt(v, lo, hi, dflt) {
  const n = Number.parseInt(String(v ?? ''), 10)
  if (!Number.isFinite(n)) return dflt
  return Math.min(hi, Math.max(lo, n))
}
