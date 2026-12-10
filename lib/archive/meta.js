/**
 * 会话元数据：目录扫描、projcache、日志 header、标题/轮数/分类。
 * 只读——这一层不删、不改任何会话。
 */

import { join } from 'node:path'
import { listDirs, listFiles, listNames, readJson, sizeOf, mtimeMsOf } from './longpath.js'
import { iterateLines, readFirstEvent } from './zstd.js'

export const EMPTY_BYTES = 1024
export const EMPTY_EVENTS = 1

/** 会话目录里的日志文件（优先 session.v4.jsonl.zstd） */
export function findSessionLog(dir) {
  const files = listFiles(dir)
  if (!files.length) return null
  const pick =
    files.find((f) => f.name === 'session.v4.jsonl.zstd') ||
    files.find((f) => /\.jsonl\.zstd$/i.test(f.name)) ||
    files.find((f) => /\.zstd$/i.test(f.name))
  return pick || null
}

/** 扫 sessionsRoot/<workspace-slug>/<session-id>/ */
export function scanSessionDirs(sessionsRoot) {
  const out = []
  for (const slug of listDirs(sessionsRoot)) {
    for (const d of listDirs(slug.path)) {
      const log = findSessionLog(d.path)
      if (!log) continue
      out.push({
        id: d.name,
        slug: slug.name,
        dir: d.path,
        log: log.path,
        bytes: sizeOf(log.path),
        mtimeMs: mtimeMsOf(log.path),
      })
    }
  }
  return out
}

/** projcache 的一条；不存在返回 null */
export function readProjcache(projcacheRoot, id) {
  const p = join(projcacheRoot, id + '.json')
  const raw = readJson(p)
  if (!raw || typeof raw !== 'object') return null
  const rec = raw.record && typeof raw.record === 'object' ? raw.record : {}
  const identity = rec.identity && typeof rec.identity === 'object' ? rec.identity : {}
  const rows = rec.rows && typeof rec.rows === 'object' ? rec.rows : {}
  const title = pickVal(rows.title)
  const sessionStats = pickVal(rows.sessionStats)
  // v2.4.0：轮数读不到时不能当成 0（那会让人绕过归档检查）；turnsKnown=false 交给调用方保守处理
  const turnsKnown = Boolean(sessionStats) && Number.isFinite(Number(sessionStats.turns))
  return {
    path: p,
    title: typeof title === 'string' ? title : '',
    turns: turnsKnown ? Number(sessionStats.turns) : 0,
    turnsKnown,
    parentSession: String(identity.parentSession ?? identity.parent ?? rec.parentSession ?? ''),
    cwd: String(identity.cwd ?? ''),
    createdAt: Number(identity.createdAt) > 0 ? Number(identity.createdAt) : 0,
  }
}

function pickVal(cell) {
  if (!cell || typeof cell !== 'object') return null
  return Object.prototype.hasOwnProperty.call(cell, 'val') ? cell.val : cell
}

/** 日志 header（第一条 session 事件）；读不到返回 null */
export function readLogHeader(logPath) {
  const ev = readFirstEvent(logPath)
  if (!ev) return null
  const h = ev.type === 'session' ? ev : (ev.data && typeof ev.data === 'object' ? ev.data : ev)
  return {
    id: String(h.id ?? ''),
    cwd: String(h.cwd ?? ''),
    createdAt: Number(h.createdAt) > 0 ? Number(h.createdAt) : 0,
    parentSession: String(h.parentSession ?? ''),
    origin: String(h.origin ?? ''),
    delegationDepth: Number(h.delegationDepth) > 0 ? Number(h.delegationDepth) : 0,
    isSeeded: h.isSeeded === true,
  }
}

/** 目录里的 parent 线索（文件名） */
export function dirParentClue(dir) {
  const names = listNames(dir)
  return names.find((n) => /parent/i.test(n)) || ''
}

/** 标题里的子代理味道 */
export function titleLooksSubagent(title) {
  const t = String(title ?? '')
  return /(子代理|子智能体|subagent|delegated task|you are an ai agent)/i.test(t)
}

/**
 * 分类：保留 / 空会话 / 子代理 / 主线。
 * @returns {{ class: string, reason: string, events: number }}
 */
export function classifySession({ id, keepSessionId, keepSessionIds, bytes, header, projcache, dir, title }) {
  // v0.10.0：保留集合是数组；老的单数 key 也认
  const keeps = new Set()
  if (Array.isArray(keepSessionIds)) for (const k of keepSessionIds) if (k) keeps.add(String(k))
  if (typeof keepSessionId === 'string' && keepSessionId) keeps.add(keepSessionId)
  if (keeps.has(String(id))) {
    return { class: '保留', reason: '勾选的保留会话', events: -1 }
  }
  let events = -1
  if (bytes < EMPTY_BYTES) {
    events = countContentEventsUpTo(dir, EMPTY_EVENTS + 1)
    if (events <= EMPTY_EVENTS) {
      return { class: '空会话', reason: bytes + ' B / ' + events + ' 条对话事件', events }
    }
  }
  if (projcache && projcache.parentSession) {
    return { class: '子代理', reason: 'projcache parentSession=' + shortId(projcache.parentSession), events }
  }
  if (header && header.parentSession) {
    return { class: '子代理', reason: '日志 parentSession=' + shortId(header.parentSession), events }
  }
  if (header && (header.origin === 'subagent' || header.delegationDepth > 0)) {
    return { class: '子代理', reason: '日志 origin=' + (header.origin || 'subagent'), events }
  }
  const clue = dir ? dirParentClue(dir) : ''
  if (clue) return { class: '子代理', reason: '目录线索 ' + clue, events }
  if (titleLooksSubagent(title)) {
    return { class: '子代理', reason: '标题像子代理提示词', events }
  }
  return { class: '主线', reason: '无子代理线索', events }
}

/**
 * 只数前 n 条**对话事件**，够判空就停。
 * DSH v4 的空日志也会带 session / permission / sandbox / approval 这几条启动事件，
 * 所以「空会话」不能按物理行数算——按 user / assistant / tool / turn 这类事件算。
 */
export function countContentEventsUpTo(dir, n) {
  const log = findSessionLog(dir)
  if (!log) return 0
  let count = 0
  try {
    for (const line of iterateLines(log.path)) {
      if (!line.trim()) continue
      let ev
      try { ev = JSON.parse(line) } catch { continue }
      const type = String(ev?.type ?? '')
      if (!/^(user|assistant|tool|turn)\//.test(type)) continue
      count += 1
      if (count >= n) break
    }
  } catch {
    return count
  }
  return count
}

/** 没有 projcache 标题时，从日志里找第一条用户消息当标题 */
export function firstUserPrompt(dir, max = 60) {
  const log = findSessionLog(dir)
  if (!log) return ''
  try {
    for (const line of iterateLines(log.path)) {
      let ev
      try { ev = JSON.parse(line) } catch { continue }
      if (ev?.type !== 'user/message') continue
      if (ev?.data?.source?.kind !== 'user') continue
      const text = (ev.data.content || []).filter((c) => c.type === 'text').map((c) => c.text).join(' ')
      const s = String(text).replace(/\s+/g, ' ').trim()
      if (s) return s.length > max ? s.slice(0, max) : s
    }
  } catch {
    /* 读不动就算了 */
  }
  return ''
}

export function shortId(id) {
  const s = String(id ?? '')
  return s.length <= 6 ? s : s.slice(-6)
}

/** 2026-12-06（本地时区） */
export function dateOf(ms) {
  const d = new Date(Number(ms) > 0 ? Number(ms) : Date.now())
  const p = (n) => String(n).padStart(2, '0')
  return d.getFullYear() + '-' + p(d.getMonth() + 1) + '-' + p(d.getDate())
}

/** 2026-12-06 19:43（本地时区） */
export function dateTimeOf(ms) {
  const d = new Date(Number(ms) > 0 ? Number(ms) : Date.now())
  const p = (n) => String(n).padStart(2, '0')
  return dateOf(ms) + ' ' + p(d.getHours()) + ':' + p(d.getMinutes())
}

/** 20261206-1943（计划文件名用） */
export function stampMinute(ms = Date.now()) {
  const d = new Date(ms)
  const p = (n) => String(n).padStart(2, '0')
  return '' + d.getFullYear() + p(d.getMonth() + 1) + p(d.getDate()) + '-' + p(d.getHours()) + p(d.getMinutes())
}

export function stampDay(ms = Date.now()) {
  return dateOf(ms).replace(/-/g, '')
}

/** 文件名安全化：去非法字符，最多 max 个字符（按码点） */
export function safeTitle(title, max = 40) {
  let s = String(title ?? '')
    .replace(/[\\/:*?"<>|\r\n\t]+/g, ' ')
    .replace(/\s+/g, ' ')
    .trim()
    .replace(/^[. ]+|[. ]+$/g, '')
  if (!s) s = '无标题'
  const chars = Array.from(s)
  if (chars.length > max) s = chars.slice(0, max).join('')
  return s
}
