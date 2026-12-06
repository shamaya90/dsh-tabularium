/**
 * 解析 Markdown 侧的东西：索引的导航表、关系.md 的分节、日记的日期列表。
 * 这一层不懂语义，只懂格式；语义在 retrieve 里。
 */

import { join } from 'node:path'
import { readText, listDirs, listFiles } from './files.js'
import { DIARY_DIR, dateFromDiaryPath, resolveInside } from './paths.js'

/** 把 markdown 里的 [文字](链接) 还原成文字 */
export function stripLinks(s) {
  return String(s ?? '').replace(/\[([^\]]*)\]\([^)]*\)/g, '$1').trim()
}

/** 去掉行内反引号、加粗记号 */
export function stripInline(s) {
  return stripLinks(String(s ?? '').replace(/\*\*/g, '').replace(/`/g, '')).trim()
}

/** 把一行表格拆成单元格（不处理转义竖线，够用） */
export function splitRow(line) {
  const s = String(line ?? '').trim()
  if (!s.startsWith('|')) return null
  const cells = s.replace(/^\|/, '').replace(/\|$/, '').split('|').map((c) => c.trim())
  if (cells.every((c) => /^:?-{2,}:?$/.test(c) || c === '')) return null // 分隔行
  return cells
}

/**
 * 从 记忆索引.md 里找「去哪找」那张表。
 * 找不到标题就退回「全文第一张表」。
 */
export function parseNavTable(mdText) {
  const text = String(mdText ?? '')
  const lines = text.split(/\r?\n/)
  const start = lines.findIndex((l) => l.includes('四类东西去哪找') || l.includes('要查什么'))
  const from = start >= 0 ? start : 0
  const rows = []
  for (let i = from; i < lines.length; i++) {
    const cells = splitRow(lines[i])
    if (cells && cells.length >= 2) {
      const what = stripInline(cells[0])
      const where = stripInline(cells[1])
      if (what === '要查什么') continue // 表头
      if (what && where) rows.push({ what, where })
      continue
    }
    if (rows.length && !lines[i].trim()) break // 表结束
  }
  return rows
}

/** 导航表的压缩版：一行一条，「· 什么 → 去哪」 */
export function compactNavLines(rows, maxLines = 8) {
  const out = []
  for (const r of rows) {
    if (out.length >= maxLines) break
    const what = r.what.length > 22 ? r.what.slice(0, 22) + '…' : r.what
    const where = r.where.replace(/（.*?）/g, '').trim()
    out.push('· ' + what + ' → ' + where)
  }
  return out
}

/** 关系.md 的分节标题 */
export function parseSections(mdText, level = 2) {
  const mark = '#'.repeat(level) + ' '
  const out = []
  String(mdText ?? '').split(/\r?\n/).forEach((line, i) => {
    if (line.startsWith(mark)) out.push({ title: line.slice(mark.length).trim(), line: i + 1 })
  })
  return out
}

/** 全部日记：按月目录扫，返回按日期升序 */
export function listDiaryEntries(root) {
  const base = resolveInside(root, DIARY_DIR)
  const out = []
  for (const dir of listDirs(base)) {
    for (const f of listFiles(dir.path)) {
      const date = dateFromDiaryPath(f.path)
      if (date) out.push({ date, path: f.path })
    }
  }
  out.sort((a, b) => a.date.localeCompare(b.date))
  return out
}

export function latestDiary(root) {
  const all = listDiaryEntries(root)
  return all.length ? all[all.length - 1] : null
}

/** 读日记里第一块非空正文，压成一句话 */
export function diaryFirstLine(mdText, maxChars = 80) {
  const lines = String(mdText ?? '').split(/\r?\n/)
  for (const raw of lines) {
    const line = raw.trim()
    if (!line) continue
    if (line.startsWith('#')) continue
    if (line.startsWith('>')) continue
    const s = stripInline(line.replace(/^[-*]\s+/, ''))
    if (!s) continue
    return s.length > maxChars ? s.slice(0, maxChars) + '…' : s
  }
  return ''
}

/** 直接读一个日记文件 */
export function readDiary(root, date) {
  const base = resolveInside(root, DIARY_DIR)
  const p = join(base, date.slice(0, 7), date + '.md')
  return readText(p)
}
