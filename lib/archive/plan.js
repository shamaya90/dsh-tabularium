/**
 * mem_archive_plan：整理准备层的第 1 步，**只读**。
 *
 * 扫 sessionsRoot 下每个会话目录，读 projcache + 日志第一帧，给出
 * id / 标题 / 轮数 / 大小 / 分类（保留 / 空会话 / 子代理 / 主线），
 * 并在记忆根 .work\plan-<YYYYMMDD-HHmm>.json 落一份机器可读清单。
 *
 * 红线：不删目录、不动 projcache、不动 workspace.json——只写 .work 下这一份 JSON。
 */

import { join } from 'node:path'
import { ensureDir, ensureRoot, writeTextAtomic } from './longpath.js'
import {
  classifySession, dateTimeOf, firstUserPrompt, readLogHeader, readProjcache,
  safeTitle, scanSessionDirs, shortId, stampMinute,
} from './meta.js'

export const CLASS_ORDER = ['保留', '主线', '子代理', '空会话']
export const PLAN_NOTE = '这一版只给清单，不删任何东西。'

/** 扫一遍，返回结构化清单（不写文件）；keepSessionIds 是数组，老的单数 keepSessionId 也认 */
export function buildPlan({ root, cfg, sessionsRoot, keepSessionId, keepSessionIds, now = Date.now() }) {
  const keeps = Array.isArray(keepSessionIds)
    ? keepSessionIds.map((v) => String(v ?? '').trim()).filter(Boolean)
    : []
  const single = typeof keepSessionId === 'string' ? keepSessionId.trim() : ''
  if (single && !keeps.includes(single)) keeps.push(single)
  const dirs = scanSessionDirs(sessionsRoot)
  const rows = []
  for (const s of dirs) {
    const projcache = readProjcache(cfg.projcacheRoot, s.id)
    const header = readLogHeader(s.log)
    let title = projcache && projcache.title ? projcache.title : ''
    if (!title && header && header.origin !== 'subagent') title = firstUserPrompt(s.dir)
    const cls = classifySession({
      id: s.id,
      keepSessionIds: keeps,
      bytes: s.bytes,
      header,
      projcache,
      dir: s.dir,
      title,
    })
    const turns = projcache && Number.isFinite(projcache.turns) ? projcache.turns : 0
    const createdAt = (header && header.createdAt) || (projcache && projcache.createdAt) || s.mtimeMs || 0
    rows.push({
      id: s.id,
      shortId: shortId(s.id),
      title: title || '（无标题）',
      turns,
      bytes: s.bytes,
      events: cls.events,
      class: cls.class,
      reason: cls.reason,
      createdAt: createdAt ? dateTimeOf(createdAt) : '',
      slug: s.slug,
      dir: s.dir,
      log: s.log,
      projcache: projcache ? projcache.path : '',
    })
  }
  rows.sort(compareRows)
  const counts = {
    total: rows.length,
    keep: rows.filter((r) => r.class === '保留').length,
    main: rows.filter((r) => r.class === '主线').length,
    subagent: rows.filter((r) => r.class === '子代理').length,
    empty: rows.filter((r) => r.class === '空会话').length,
    bytes: rows.reduce((n, r) => n + r.bytes, 0),
  }
  return {
    version: 1,
    kind: 'archive-plan',
    generatedAt: new Date(now).toISOString(),
    note: PLAN_NOTE,
    keepSessionIds: keeps,
    // 老字段：主保留会话（数组第一个），只为兼容旧读取方
    keepSessionId: keeps[0] || '',
    sessionsRoot,
    counts,
    sessions: rows,
  }
}

function compareRows(a, b) {
  const ra = CLASS_ORDER.indexOf(a.class)
  const rb = CLASS_ORDER.indexOf(b.class)
  if (ra !== rb) return ra - rb
  if (a.turns !== b.turns) return b.turns - a.turns
  return b.bytes - a.bytes
}

/** 写 .work\plan-<YYYYMMDD-HHmm>.json（UTF-8 无 BOM，原子写） */
export function writePlan(root, plan, now = Date.now()) {
  const dir = join(root, '.work')
  ensureRoot(root)
  const path = join(dir, 'plan-' + stampMinute(now) + '.json')
  writeTextAtomic(path, JSON.stringify(plan, null, 2) + '\n')
  return path
}

/** 扫描 + 落盘，返回工具用的结果 */
export function archivePlan(root, cfg, { sessionsRoot, keepSessionId, keepSessionIds, now = Date.now() }) {
  const plan = buildPlan({ root, cfg, sessionsRoot, keepSessionId, keepSessionIds, now })
  const planPath = writePlan(root, plan, now)
  return { plan, planPath, text: renderPlanTable(plan, planPath) }
}

/**
 * 只读：给面板「保留会话」多选列表用，**不写** .work 清单。
 * 和 plan 用同一套扫描/分类，免得面板和清单对不上。
 */
export function listSessions({ root, cfg, sessionsRoot, keepSessionId, keepSessionIds, now = Date.now() }) {
  const plan = buildPlan({ root, cfg, sessionsRoot, keepSessionId, keepSessionIds, now })
  return {
    sessionsRoot: plan.sessionsRoot,
    keepSessionIds: plan.keepSessionIds,
    counts: plan.counts,
    sessions: plan.sessions,
  }
}

/** 表格文本：分类 / 会话 ID / 标题 / 轮数 / 大小 / 依据 */
export function renderPlanTable(plan, planPath) {
  const head = '扫描 ' + plan.sessionsRoot + '，共 ' + plan.counts.total + ' 个会话'
  if (!plan.sessions.length) {
    return [head, '没扫到会话目录。', '清单：' + planPath, PLAN_NOTE].join('\n')
  }
  const table = [
    ['分类', '会话 ID', '标题', '轮数', '大小', '依据'],
    ...plan.sessions.map((r) => [
      r.class,
      r.id,
      clipDisplay(r.title, 34),
      String(r.turns),
      formatBytes(r.bytes),
      r.reason,
    ]),
  ]
  const widths = table[0].map((_, i) => Math.max(...table.map((row) => displayWidth(row[i]))))
  const lines = table.map((row) => row.map((cell, i) => padDisplay(cell, widths[i])).join('  ').replace(/\s+$/, ''))
  const summary = '共 ' + plan.counts.total + ' 个会话：保留 ' + plan.counts.keep + ' ｜ 主线 ' + plan.counts.main
    + ' ｜ 子代理 ' + plan.counts.subagent + ' ｜ 空会话 ' + plan.counts.empty
    + ' ｜ 日志合计 ' + formatBytes(plan.counts.bytes)
  return [head, '', ...lines, '', summary, '清单：' + planPath, PLAN_NOTE].join('\n')
}

export function formatBytes(n) {
  const v = Number(n) || 0
  if (v < 1024) return v + ' B'
  if (v < 1024 * 1024) return (v / 1024).toFixed(1) + ' KB'
  return (v / 1024 / 1024).toFixed(2) + ' MB'
}

/** 东亚宽字符按 2 列算，表格才对得齐 */
export function displayWidth(s) {
  let w = 0
  for (const ch of String(s)) {
    const c = ch.codePointAt(0)
    if (
      c >= 0x1100 && (
        c <= 0x115f || c === 0x2329 || c === 0x232a ||
        (c >= 0x2e80 && c <= 0xa4cf) ||
        (c >= 0xac00 && c <= 0xd7a3) ||
        (c >= 0xf900 && c <= 0xfaff) ||
        (c >= 0xfe30 && c <= 0xfe4f) ||
        (c >= 0xff00 && c <= 0xff60) ||
        (c >= 0xffe0 && c <= 0xffe6) ||
        (c >= 0x20000 && c <= 0x3fffd)
      )
    ) w += 2
    else w += 1
  }
  return w
}

export function padDisplay(s, width) {
  const t = String(s)
  return t + ' '.repeat(Math.max(0, width - displayWidth(t)))
}

export function clipDisplay(s, max) {
  const t = String(s)
  if (displayWidth(t) <= max) return t
  let out = ''
  for (const ch of t) {
    if (displayWidth(out + ch) > max - 1) break
    out += ch
  }
  return out + '…'
}

