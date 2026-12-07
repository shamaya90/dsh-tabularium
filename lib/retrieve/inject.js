/**
 * 每轮注入的「记忆导航」：≤300 字，只三样东西：
 *   1. 索引里「四类东西去哪找」的压缩版（一行）
 *   2. 最近一篇日记的日期 + 一句话标题
 *   3. 一句「要细节用 mem_search / mem_list」
 * 不注入会话记录、原文、历史对话片段——这一版是导航，不是内容。
 */

import { readText } from '../core/files.js'
import { indexPath } from '../core/paths.js'
import { parseNavTable, stripInline, latestDiary, diaryFirstLine, readDiary } from '../core/index.js'

const MAX_NAV_CHARS = 140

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
 * @returns {{text:string, chars:number, truncated:boolean}}
 */
export function buildNav(root, budget = 300) {
  const idx = readText(indexPath(root))
  const rows = idx ? parseNavTable(idx) : []

  const parts = [navLine(rows)]

  const last = latestDiary(root)
  if (last) {
    const text = readDiary(root, last.date)
    const one = text ? diaryFirstLine(text, 40) : ''
    parts.push('· 最近日记：' + last.date + (one ? ' — ' + stripInline(one) : ''))
  }

  // v1.2：分层提示只加在这行，不动机器人设 / 日记 / 索引内容
  parts.push('· 需要细节：mem_search（关键词/日期/文件名）或 mem_list；tier：long 偏好/知识 · short 事件/进度 · project 计划/目标。')

  let text = parts.join('\n')
  let truncated = false
  if (text.length > budget) {
    const mark = '…（已截断）'
    text = text.slice(0, Math.max(0, budget - mark.length)) + mark
    truncated = true
  }
  return { text, chars: text.length, truncated }
}
