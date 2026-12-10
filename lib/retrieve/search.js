/**
 * 三路检索：关键词 / 日期 / 文件名。只读。
 * 命中一定带出处（文件 + 行号或日期），预算不够就说还剩多少，不假装搜完。
 */

import { basename } from 'node:path'
import { readLines, readText, readJsonl } from '../core/files.js'
import { docPaths, memoryFilePath, diaryPath, dateFromDiaryPath, resolveInside } from '../core/paths.js'
import { listDiaryEntries, stripInline } from '../core/index.js'
import { listFiles } from '../archive/longpath.js'
import { normalizeRecord, effectiveClarity } from '../core/schema.js'
import { matchScore } from './tokenize.js'
import { cosine, loadOrBuildIndex, queryVector, VECTOR_MIN_COSINE } from './vector.js'

const PER_FILE_HITS = 3
const CARD_HITS = 5
const SNIPPET_CHARS = 120

/**
 * v1.2 hybrid 排名（纯本地，只作用于记忆卡片）：
 *   0.55 × 匹配分（bigram + 同义词）
 * + 0.20 × 时间新近（半衰期 30 天，按 updated_at → created_at → touched_at）
 * + 0.15 × 可信度（A=1 / B=0.7 / C=0.4）
 * + 0.10 × 清晰度（effectiveClarity）
 * 文档命中不参与重排，保持原来的文件顺序，且排在卡片之后。
 */
const HYBRID = { match: 0.55, recency: 0.20, confidence: 0.15, clarity: 0.10 }
const RECENCY_HALF_LIFE_DAYS = 30
const CONF_SCORE = { A: 1, B: 0.7, C: 0.4 }

function recencyOf(rec, nowSec) {
  const at = rec.updatedAt || rec.createdAt || rec.touchedAt
  if (!(at > 0)) return 0
  const days = Math.max(0, (nowSec - at) / 86400)
  return Math.pow(0.5, days / RECENCY_HALF_LIFE_DAYS)
}

function rankOf(rec, score, nowSec) {
  return HYBRID.match * score
    + HYBRID.recency * recencyOf(rec, nowSec)
    + HYBRID.confidence * (CONF_SCORE[rec.confidence] ?? 0.4)
    + HYBRID.clarity * effectiveClarity(rec)
}

function clampText(s, n = SNIPPET_CHARS) {
  const t = String(s ?? '').replace(/\s+/g, ' ').trim()
  return t.length > n ? t.slice(0, n) + '…' : t
}

function matchLine(line, q) {
  if (!q) return false
  return String(line).toLowerCase().includes(q.toLowerCase())
}

/**
 * @param {object} opts
 * @param {string} opts.root 记忆根目录
 * @param {string} [opts.q] 关键词
 * @param {string} [opts.date] YYYY-MM-DD
 * @param {string} [opts.file] 文件名片段
 * @param {string} [opts.kind] 记忆卡片类型
 * @param {string} [opts.confidence] 记忆卡片可信度
 * @param {number} [opts.budget] 字数上限
 */
export function search(opts) {
  const root = opts.root
  const q = String(opts.q ?? '').trim()
  const date = String(opts.date ?? '').trim()
  const file = String(opts.file ?? '').trim()
  const budget = Number(opts.budget) > 0 ? Number(opts.budget) : 4000
  const kind = String(opts.kind ?? '').trim()
  const confidence = String(opts.confidence ?? '').trim()
  const cardsOnly = Boolean(kind || confidence)
  const scope = String(opts.scope || 'all')   // all | index | relation | info | map | diary | memory | summary

  const hits = []
  let matchedFiles = 0
  let skippedFiles = 0
  let used = 0
  let truncated = false

  const push = (hit) => {
    const cost = hit.text.length + hit.source.length + 8
    if (used + cost > budget) { truncated = true; return false }
    hits.push(hit)
    used += cost
    return true
  }

  let vectorUsed = false

  // 1) 记忆卡片（先扫：一句话结论比文档里的旧段落更该排前面）
  if ((scope === 'all' || scope === 'memory') && !date && (!file || '记忆.jsonl'.toLowerCase().includes(file.toLowerCase()))) {
    const { rows, badLines } = readJsonl(memoryFilePath(root))
    const includeClosed = opts.includeClosed === true
    const nowSec = Date.now() / 1000
    // v2.0：向量旁路——只有显式开且有关键词时才碰索引；关着完全不读 .work/vectors.json
    const useVec = opts.vector === true && Boolean(q)
    const vecWeight = Number.isFinite(Number(opts.vectorWeight))
      ? Math.max(0, Math.min(0.5, Number(opts.vectorWeight)))
      : 0.25
    let vecMap = null
    let qVec = null
    if (useVec) {
      const built = loadOrBuildIndex(root, { embedCmd: opts.embedCmd || '' })
      const { source, items } = built.index
      const query = queryVector(q, { embedCmd: opts.embedCmd || '', source })
      if (source !== 'cmd' || !query.fallback) {
        vectorUsed = true
        vecMap = new Map(items.map((it) => [it.id, it.vec]))
        qVec = query.vec
      }
    }
    const cards = []
    for (const raw of rows) {
      const rec = normalizeRecord(raw)
      // v1.0.4：默认只返回 active。遗忘 / 被覆盖的卡片混进正常搜索，等于让 AI 继续用过时事实
      if (!includeClosed && rec.status !== 'active') continue
      if (!rec.text) continue
      if (kind && rec.kind !== kind) continue
      if (confidence && rec.confidence !== confidence) continue
      const score = q ? matchScore(rec.text + ' ' + rec.tags.join(' '), q) : 0
      const baseRank = rankOf(rec, score, nowSec)
      let rank = baseRank
      if (vecMap) {
        const cos = cosine(qVec, vecMap.get(rec.id) || [])
        if (score <= 0 && cos < VECTOR_MIN_COSINE) continue
        rank = (1 - vecWeight) * baseRank + vecWeight * cos
      } else if (q && score <= 0) {
        continue
      }
      cards.push({ rec, score, rank })
    }
    cards.sort((a, b) => (b.rank - a.rank) || (b.score - a.score) || String(a.rec.id).localeCompare(String(b.rec.id)))
    let perFile = 0
    let any = false
    for (const c of cards.slice(0, CARD_HITS)) {
      any = true
      const ok = push({
        kind: 'memory', source: '记忆库', line: 0, id: c.rec.id, kindLabel: c.rec.kind,
        confidence: c.rec.confidence, text: clampText(c.rec.text), score: c.score,
      })
      if (ok) perFile += 1
    }
    if (any) { matchedFiles += 1; if (perFile === 0) skippedFiles += 1 }
    if (badLines) hits.push({ kind: 'note', source: '记忆库', line: 0, text: '有 ' + badLines + ' 行 JSON 解析失败，已跳过' })
  }

  // 2) 四个固定文档
  for (const doc of cardsOnly ? [] : docPaths(root)) {
    if (scope !== 'all' && scope !== doc.key) continue
    if (file && !basename(doc.path).toLowerCase().includes(file.toLowerCase())) continue
    const lines = readLines(doc.path)
    if (!lines) continue
    let perFile = 0
    let any = false
    for (let i = 0; i < lines.length && perFile < PER_FILE_HITS; i++) {
      const line = lines[i]
      if (q && !matchLine(line, q)) continue
      if (!q && !file) continue
      any = true
      if (push({ kind: 'doc', source: doc.label, line: i + 1, text: clampText(stripInline(line)) })) perFile += 1
      else { skippedFiles += 0; }
    }
    if (any) { matchedFiles += 1; if (perFile === 0) skippedFiles += 1 }
  }

  // 2.5) 摘要（v0.4 加）：排在四个文档之后、日记之前；字面匹配，带文件 + 行号
  const summaryFiles = !cardsOnly && (scope === 'all' || scope === 'summary') ? listFiles(resolveInside(root, '摘要')) : []
  if (q || file) {
    for (const sf of summaryFiles) {
      if (file && !sf.name.toLowerCase().includes(file.toLowerCase())) continue
      const lines = readLines(sf.path)
      if (!lines) continue
      let perFile = 0
      let any = false
      for (let i = 0; i < lines.length && perFile < PER_FILE_HITS; i++) {
        const line = lines[i]
        if (q && !matchLine(line, q)) continue
        if (!q) {
          const t = line.trim()
          if (!t || t.startsWith('#')) continue
        }
        any = true
        const ok = push({ kind: 'summary', source: '摘要/' + sf.name, line: i + 1, text: clampText(stripInline(line)) })
        if (ok) perFile += 1
      }
      if (any) { matchedFiles += 1; if (perFile === 0) skippedFiles += 1 }
    }
  }

  // 3) 日记
  const diaries = !cardsOnly && (scope === 'all' || scope === 'diary') ? listDiaryEntries(root) : []
  const diaryPick = date ? diaries.filter((d) => d.date === date) : diaries
  for (const d of diaryPick) {
    if (file && !basename(d.path).toLowerCase().includes(file.toLowerCase())) continue
    const lines = readLines(d.path)
    if (!lines) continue
    let perFile = 0
    let any = false
    const perLimit = q ? PER_FILE_HITS : 6
    for (let i = 0; i < lines.length && perFile < perLimit; i++) {
      const line = lines[i]
      if (q && !matchLine(line, q)) continue
      if (!q) {
        const t = line.trim()
        if (!t || t.startsWith('#') || t.startsWith('>')) continue
      }
      any = true
      const ok = push({ kind: 'diary', source: '日记/' + d.date, date: d.date, line: i + 1, text: clampText(stripInline(line)) })
      if (ok) perFile += 1
    }
    if (any) { matchedFiles += 1; if (perFile === 0) skippedFiles += 1 }
  }

  // 什么都没给：给一张目录（多少文件、覆盖哪几天）
  if (!q && !date && !file) {
    return {
      query: { q, date, file, budget },
      mode: 'index',
      hits: [],
      truncated: false,
      remaining: 0,
      index: {
        docs: docPaths(root).map((d) => ({ label: d.label, exists: Boolean(readText(d.path)) })),
        summaryCount: summaryFiles.length,
        diaryCount: diaries.length,
        diaryFrom: diaries.length ? diaries[0].date : '',
        diaryTo: diaries.length ? diaries[diaries.length - 1].date : '',
      },
      used,
      budget,
    }
  }

  const out = {
    query: { q, date, file, budget },
    mode: 'search',
    hits,
    truncated,
    remaining: skippedFiles,
    matchedFiles,
    used,
    budget,
  }
  if (vectorUsed) out.vectorUsed = true
  return out
}

/** 给渲染用的单行摘要 */
export function renderHit(hit) {
  if (hit.kind === 'doc' || hit.kind === 'diary' || hit.kind === 'summary') {
    return '【' + hit.source + '】第 ' + hit.line + ' 行：' + hit.text
  }
  if (hit.kind === 'memory') {
    return '【记忆 ' + hit.id + '｜' + hit.kindLabel + '/' + hit.confidence + '】' + hit.text
  }
  return '【' + hit.source + '】' + hit.text
}

/** 搜索结果的纯文本渲染 */
export function renderSearch(result) {
  if (result.mode === 'index') {
    const lines = ['这个档案里有：']
    for (const d of result.index.docs) lines.push('· ' + d.label + (d.exists ? '' : '（缺失）'))
    lines.push('· 摘要 ' + (result.index.summaryCount || 0) + ' 篇')
    lines.push('· 日记 ' + result.index.diaryCount + ' 天' + (result.index.diaryCount ? '：' + result.index.diaryFrom + ' ~ ' + result.index.diaryTo : ''))
    lines.push('怎么查：给关键词全文搜、给日期看那天、给文件名看整篇。')
    return lines.join('\n')
  }
  if (!result.hits.length) {
    return '没有命中。' + (result.query.q ? '换个关键词，或用日期 / 文件名再试。' : '')
  }
  const lines = result.hits.map(renderHit)
  lines.push('')
  lines.push('命中 ' + result.hits.length + ' 条，来自 ' + result.matchedFiles + ' 个文件，用掉 ' + result.used + '/' + result.budget + ' 字。')
  if (result.truncated) {
    lines.push('预算不够，还有 ' + result.remaining + ' 个文件也提到，想看就给「文件」参数点名。')
  }
  return lines.join('\n')
}

export { diaryPath, dateFromDiaryPath }
