/**
 * v1.2 中文检索：bigram 切词 + 同义词扩展 + 0–1 匹配分。
 *
 * 规则：
 *   - 中文连续片段按 bigram 切（"记忆库" → 记忆 / 忆库）；单字片段保留单字；
 *   - 数字 / 英文按整词保留，小写化；
 *   - 查询扩展读 synonyms.json：命中同义词组的其他说法按 0.7 权重计入；
 *   - matchScore = 0.85 × 命中权重比 + 0.15 × 完整短语加成，夹在 0–1。
 */

import { readFileSync } from 'node:fs'
import { dirname, join } from 'node:path'
import { fileURLToPath } from 'node:url'

const HERE = dirname(fileURLToPath(import.meta.url))
const CJK_RE = /[\u3400-\u9fff\uf900-\ufaff]/
const TOKEN_RE = /[a-z0-9]+|[\u3400-\u9fff\uf900-\ufaff]+/g

let synonymCache = null

export function normalize(s) {
  return String(s ?? '').normalize('NFKC').toLowerCase().replace(/\s+/g, ' ').trim()
}

/** 同义词组：[["电脑","机器"], ...]；文件坏了就当没有，检索还能跑 */
export function loadSynonyms() {
  if (synonymCache) return synonymCache
  try {
    const raw = JSON.parse(readFileSync(join(HERE, 'synonyms.json'), 'utf8'))
    synonymCache = Array.isArray(raw) ? raw.filter((g) => Array.isArray(g) && g.length >= 2).map((g) => g.map(String)) : []
  } catch {
    synonymCache = []
  }
  return synonymCache
}

/** 切词：中文 bigram、英文/数字整词（小写） */
export function tokenize(s) {
  const out = []
  const text = normalize(s)
  let m
  TOKEN_RE.lastIndex = 0
  while ((m = TOKEN_RE.exec(text))) {
    const seg = m[0]
    if (!CJK_RE.test(seg)) { out.push(seg); continue }
    if (seg.length === 1) { out.push(seg); continue }
    for (let i = 0; i < seg.length - 1; i += 1) out.push(seg.slice(i, i + 2))
  }
  return out
}

/**
 * 查询扩展：原词权重 1；同义词组里的其他说法权重 0.7。
 * @returns {Map<string, number>}
 */
export function expandQuery(query) {
  const terms = new Map()
  const add = (t, w) => {
    if (!t) return
    const old = terms.get(t) || 0
    if (w > old) terms.set(t, w)
  }
  for (const t of tokenize(query)) add(t, 1)
  const groups = loadSynonyms()
  for (const [term, weight] of [...terms]) {
    if (weight < 1) continue
    for (const group of groups) {
      if (!group.some((g) => normalize(g) === term)) continue
      for (const other of group) {
        if (normalize(other) === term) continue
        for (const t of tokenize(other)) add(t, 0.7)
      }
    }
  }
  return terms
}

/**
 * 文本对查询的匹配分（0–1）。
 * 0.85 给 bigram/词命中比例，0.15 给"查询作为完整短语出现"的加成。
 */
export function matchScore(text, query) {
  const baseTerms = tokenize(query)
  if (!baseTerms.length) return 0
  const textTerms = new Set(tokenize(text))
  const groups = loadSynonyms()
  let hit = 0
  for (const term of baseTerms) {
    if (textTerms.has(term)) { hit += 1; continue }
    // 原词没中时，才看同义词；命中按 0.7 分算，不稀释原词
    const syn = groups.find((g) => g.some((x) => normalize(x) === term))
    if (syn && syn.some((other) => tokenize(other).some((t) => t !== term && textTerms.has(t)))) hit += 0.7
  }
  const ratio = hit / baseTerms.length
  const phrase = normalize(text).includes(normalize(query)) ? 1 : 0
  const score = Math.min(1, ratio * 0.85 + phrase * 0.15)
  return Math.round(score * 10000) / 10000
}
