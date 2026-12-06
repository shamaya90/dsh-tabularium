/**
 * 按「文件 / 日期 / 整篇」读一段，带字数预算。只读。
 * 和三路检索配合：先搜到出处，再用这个把整篇拿来看。
 *
 * v0.4 加 readArchive：读 摘要\、原文\*.md、日记\，支持 session:<id后6位>、
 * offset / limit / budget，并带出处（文件 + 行号）。
 */

import { relative, sep } from 'node:path'
import { readText as readTextLegacy } from '../core/files.js'
import { docPaths, diaryPath, memoryFilePath, normRoot, resolveInside } from '../core/paths.js'
import { stripInline } from '../core/index.js'
import { isDir, listFiles, readText as readTextLong } from '../archive/longpath.js'

const DEFAULT_BUDGET = 4000
const READABLE_TOP = ['摘要', '原文', '日记']

function clip(text, budget) {
  const t = String(text ?? '')
  if (t.length <= budget) return { text: t, chars: t.length, truncated: false }
  return { text: t.slice(0, budget) + '\n…（已截断，原文 ' + t.length + ' 字）', chars: t.length, truncated: true }
}

/** 按文件名片段读四个固定文档之一 */
export function readDoc(root, fragment) {
  const key = String(fragment ?? '').toLowerCase()
  const doc = docPaths(root).find((d) => d.label.toLowerCase().includes(key) || d.key === key)
  if (!doc) return { ok: false, error: '找不到这个文档：' + fragment }
  const text = readTextLegacy(doc.path)
  if (text === null) return { ok: false, error: '文件读不到：' + doc.label }
  return { ok: true, title: doc.label, ...clip(text, DEFAULT_BUDGET) }
}

/** 按日期读当天日记 */
export function readDiaryByDate(root, date, budget = DEFAULT_BUDGET) {
  const text = readTextLegacy(diaryPath(root, date))
  if (text === null) return { ok: false, error: '那天没有日记：' + date }
  return { ok: true, title: '日记/' + date, ...clip(text, budget) }
}

/** 目录摘要：有哪些文件、多大 */
export function overview(root) {
  const docs = docPaths(root).map((d) => {
    const t = readTextLegacy(d.path)
    return { label: d.label, exists: t !== null, chars: t ? t.length : 0 }
  })
  const mem = readTextLegacy(memoryFilePath(root))
  return {
    docs,
    memoryExists: mem !== null,
    memoryChars: mem ? mem.length : 0,
  }
}

/** 一行兜底摘要（注入用） */
export function oneLineSummary(text, maxChars = 60) {
  for (const raw of String(text ?? '').split(/\r?\n/)) {
    const line = raw.trim()
    if (!line || line.startsWith('#') || line.startsWith('>') || line.startsWith('|')) continue
    const s = stripInline(line.replace(/^[-*]\s+/, ''))
    if (s) return s.length > maxChars ? s.slice(0, maxChars) + '…' : s
  }
  return ''
}

/**
 * 把 file 解析成可读的绝对路径。
 * @returns {{abs:string, rel:string}|{error:string}}
 */
export function resolveReadTarget(root, file) {
  const f = String(file ?? '').trim()
  if (!f) return { error: '要给 file：摘要/…、原文/….md、日记/…，或 session:<id后6位>' }

  if (/^session:/i.test(f)) {
    const short = f.slice('session:'.length).trim()
    if (!/^[A-Za-z0-9-]{4,24}$/.test(short)) return { error: 'session 后面要跟 id 后 6 位，比如 session:75e2d7' }
    const dir = resolveInside(root, '原文')
    const hit = listFiles(dir).find((x) => x.name.toLowerCase().endsWith('_' + short.toLowerCase() + '.md'))
    if (!hit) return { error: '原文/ 里没有 ' + short + ' 的转写；先跑 mem_archive_session' }
    return { abs: hit.path, rel: '原文/' + hit.name }
  }

  let abs
  try {
    abs = resolveInside(root, f)
  } catch (e) {
    return { error: String(e?.message ?? e) }
  }
  const rel = relative(normRoot(root), abs).split(sep).join('/')
  const top = rel.split('/')[0]
  if (!READABLE_TOP.includes(top)) {
    return { error: 'mem_read 只读 摘要/、原文/*.md、日记/；不读 ' + rel }
  }
  if (isDir(abs)) return { abs, rel, isDir: true }
  if (!/\.md$/i.test(abs)) return { error: '只读 .md：' + rel }
  return { abs, rel }
}

/**
 * 读档案里的一段，带出处和预算。
 * @param {string} root
 * @param {{file:string, offset?:number, limit?:number, budget?:number}} args
 */
export function readArchive(root, args = {}) {
  const budget = clamp(Number(args.budget) > 0 ? Number(args.budget) : DEFAULT_BUDGET, 100, 200000)
  const target = resolveReadTarget(root, args.file)
  if (target.error) return { ok: false, file: String(args.file ?? ''), text: target.error, totalLines: 0, lineStart: 0, lineEnd: 0, chars: 0, truncated: false, nextOffset: 0 }

  // 目录：给一份文件列表
  if (target.isDir) {
    const files = listFiles(target.abs)
    const lines = files.slice(0, 100).map((f) => '· ' + f.name)
    const text = ['【' + target.rel + '】' + files.length + ' 个文件', ...lines].join('\n')
    return { ok: true, file: target.rel, text, totalLines: 0, lineStart: 0, lineEnd: 0, chars: text.length, truncated: files.length > 100, nextOffset: 0 }
  }

  const text = readTextLong(target.abs)
  if (text === null) {
    return { ok: false, file: target.rel, text: '读不到：' + target.rel, totalLines: 0, lineStart: 0, lineEnd: 0, chars: 0, truncated: false, nextOffset: 0 }
  }
  const lines = text.split(/\r?\n/)
  if (lines.length > 1 && lines[lines.length - 1] === '') lines.pop()
  const total = lines.length
  const offset = clamp(Number(args.offset) > 0 ? Math.floor(Number(args.offset)) : 1, 1, Math.max(1, total))
  const limit = Number(args.limit) > 0 ? Math.floor(Number(args.limit)) : 0

  const out = []
  let used = 0
  let i = offset - 1
  let truncated = false
  let byLimit = false
  for (; i < lines.length; i++) {
    if (limit && out.length >= limit) { truncated = true; byLimit = true; break }
    const one = (i + 1) + '| ' + lines[i]
    if (out.length && used + one.length + 1 > budget) { truncated = true; break }
    out.push(one)
    used += one.length + 1
  }
  const lineStart = offset
  const lineEnd = out.length ? offset + out.length - 1 : offset - 1
  const head = '【' + target.rel + '】第 ' + lineStart + '–' + lineEnd + ' 行 / 共 ' + total + ' 行'
  const parts = [head, ...out]
  if (truncated) {
    parts.push('')
    parts.push(byLimit
      ? '（limit ' + limit + ' 行，截到第 ' + lineEnd + ' 行；下一段 offset=' + (lineEnd + 1) + '）'
      : '（预算 ' + budget + ' 字，截到第 ' + lineEnd + ' 行；下一段 offset=' + (lineEnd + 1) + '）')
  }
  const rendered = parts.join('\n')
  return {
    ok: true,
    file: target.rel,
    text: rendered,
    totalLines: total,
    lineStart,
    lineEnd,
    chars: rendered.length,
    truncated,
    nextOffset: truncated ? lineEnd + 1 : 0,
  }
}

function clamp(v, lo, hi) {
  const n = Number(v)
  if (!Number.isFinite(n)) return lo
  return Math.min(hi, Math.max(lo, n))
}
