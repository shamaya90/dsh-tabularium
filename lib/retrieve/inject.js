/**
 * 每轮注入的「记忆导航」：≤560 字，五样东西：
 *   1. 索引里「四类东西去哪找」的压缩版（一行）
 *   2. 最近三天日记：日期 + 首行一句（最多 3 行，续行用全角空格缩进）
 *   3. 关系.md「## 他是谁」的头 3 条（一行，≤120 字）
 *   4. 记忆库里清晰度最低的一条 active（清晰度 < 0.5 才出现，一行）
 *   5. 一句「要细节用 mem_search / mem_list」
 * 最近三天只有 1 篇时输出跟旧版（只给最近一篇）完全一致。
 * 不注入会话记录、原文、历史对话片段——这一版是导航，不是内容。
 */

import { readJsonl, readText } from '../core/files.js'
import { indexPath, memoryFilePath, relationPath } from '../core/paths.js'
import { parseNavTable, parseSections, stripInline, listDiaryEntries, diaryFirstLine, readDiary } from '../core/index.js'
import { normalizeRecord, effectiveClarity, formatClarity } from '../core/schema.js'

const MAX_NAV_CHARS = 140
/** 最多列几篇日记（最近三天） */
const RECENT_DIARY = 3
/** 每篇日记首行截多少字 */
const DIARY_LINE_CHARS = 40
/** 关系.md 里「他是谁」那一节的标题 */
const RELATION_SECTION = '他是谁'
/** 取前几条 */
const RELATION_ITEMS = 3
/** 每条截多少字 */
const RELATION_ITEM_CHARS = 26
/** 整行上限 */
const RELATION_LINE_CHARS = 120
/** 清晰度低于这个值才算待复核 */
const PENDING_BELOW = 0.5
/** 待复核文本截多少字 */
const PENDING_TEXT_CHARS = 40

function navLine(rows) {
  if (!rows.length) return '· 去哪找：索引读不到，按文件名直接找'
  const items = []
  for (const r of rows) {
    const what = r.what.replace(/（.*?）/g, '').trim()
    const where = r.where.replace(/（.*?）/g, '').trim()
    if (!what || !where) continue
    items.push(what + '→' + where)
    if (items.join('；').length > MAX_NAV_CHARS) break
  }
  const line = '· 去哪找：' + items.join('；')
  return line.length > MAX_NAV_CHARS ? line.slice(0, MAX_NAV_CHARS) + '…' : line
}

/**
 * 最近三篇日记：首行以「· 最近日记：」开头，续行用全角空格缩进。
 * 某篇读不到就跳过那一行（不抛错）；只有一篇时保持旧输出（哪怕读不到，也只给日期）。
 */
function diaryLines(root) {
  const all = listDiaryEntries(root)
  // listDiaryEntries 按日期升序，取末尾三篇再倒过来 = 最近三天，新的在前
  const recent = all.slice(-RECENT_DIARY).reverse()
  const out = []
  for (const e of recent) {
    let text = null
    try {
      text = readDiary(root, e.date)
    } catch {
      text = null
    }
    if (text === null) {
      if (recent.length === 1) out.push('· 最近日记：' + e.date)
      continue
    }
    const one = stripInline(diaryFirstLine(text, DIARY_LINE_CHARS))
    out.push((out.length ? '　' : '· 最近日记：') + e.date + (one ? ' — ' + one : ''))
  }
  return out
}

/**
 * 关系.md「## 他是谁」那一节的前 max 条列表项：去掉 markdown 记号，截 26 字。
 * 找不到这一节 / 文件不存在 → 空数组，不抛错。
 */
function relationItems(mdText, max) {
  const text = String(mdText ?? '')
  if (!text) return []
  const lines = text.split(/\r?\n/)
  const heads = parseSections(text, 2)
  const i = heads.findIndex((h) => h.title === RELATION_SECTION)
  if (i < 0) return []
  // 标题是 1-based 第 line 行（0-based line-1）：正文从 0-based line 开始，到下一个同级标题前一行
  const from = heads[i].line
  const to = heads[i + 1] ? heads[i + 1].line - 1 : lines.length
  const out = []
  for (let n = from; n < to; n += 1) {
    const row = (lines[n] || '').trim()
    if (!/^[-*]\s+/.test(row)) continue
    const s = stripInline(row.replace(/^[-*]\s+/, ''))
    if (!s) continue
    // 截到 26 字；截完再 trim 一次，别让「；」前面留个空格
    out.push(s.length > RELATION_ITEM_CHARS ? s.slice(0, RELATION_ITEM_CHARS).trim() : s)
    if (out.length >= max) break
  }
  return out
}

/** 一行「· 他是谁：…」；总长 ≤120 字，超了从第三条开始丢 */
function relationLine(root) {
  try {
    const text = readText(relationPath(root))
    if (!text) return ''
    const items = relationItems(text, RELATION_ITEMS)
    if (!items.length) return ''
    const kept = []
    for (const item of items) {
      const next = '· 他是谁：' + kept.concat(item).join('；')
      if (kept.length && next.length > RELATION_LINE_CHARS) break
      kept.push(item)
    }
    return kept.length ? '· 他是谁：' + kept.join('；') : ''
  } catch {
    return ''
  }
}

/** 一行「· 待复核：…」：记忆库里清晰度最低的一条 active，< 0.5 才给；没有就返回 '' */
function pendingLine(root) {
  try {
    const { rows } = readJsonl(memoryFilePath(root))
    let best = null
    for (const raw of rows) {
      const rec = normalizeRecord(raw)
      if (rec.status !== 'active') continue
      const c = effectiveClarity(rec)
      if (c >= PENDING_BELOW) continue
      if (!best || c < best.c) best = { rec, c }
    }
    if (!best) return ''
    const text = String(best.rec.text ?? '').replace(/\s+/g, ' ').trim()
    const chars = Array.from(text)
    const shown = chars.length > PENDING_TEXT_CHARS ? chars.slice(0, PENDING_TEXT_CHARS).join('') + '…' : text
    return '· 待复核：' + shown + '（清晰度 ' + formatClarity(best.c) + '）'
  } catch {
    return ''
  }
}

/**
 * @returns {{text:string, chars:number, truncated:boolean}}
 */
export function buildNav(root, budget = 560) {
  const idx = readText(indexPath(root))
  const rows = idx ? parseNavTable(idx) : []

  const parts = [navLine(rows), ...diaryLines(root)]

  // v2.4.1：关系和待复核都插在「需要细节」之前
  const relation = relationLine(root)
  if (relation) parts.push(relation)
  const pending = pendingLine(root)
  if (pending) parts.push(pending)

  // v1.2：分层提示只加在这行，不动机器人设 / 日记 / 索引内容
  const hint = '· 需要细节：mem_search（关键词/日期/文件名）或 mem_list；tier：long 偏好/知识 · short 事件/进度 · project 计划/目标。'
  const shortHint = '· 查记忆：mem_search 或 mem_list'

  let text = [...parts, hint].join('\n')
  let truncated = false
  if (text.length > budget) {
    const mark = '…（已截断）'
    const available = budget - mark.length - shortHint.length - 1
    text = available > 0
      ? parts.join('\n').slice(0, available) + mark + '\n' + shortHint
      : shortHint.slice(0, Math.max(0, budget))
    truncated = true
  }
  return { text, chars: text.length, truncated }
}
