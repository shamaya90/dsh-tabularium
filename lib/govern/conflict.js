/**
 * v1.3 冲突识别：只给建议，不改数据。
 *
 * 相似度：tokenize 的 bigram 词集 Dice 系数（2·交集 / 两边大小和），阈值 0.45。
 * 四类规则都是"笨规则"，按顺序判，命中就停；注释里写清为什么，不装聪明：
 *
 *   1) project_progress：进度/计划卡，旧的更早、新的文本是推进（已/完成/下一步/现在…，
 *      或数字变大）→ 不算冲突，建议追加一条，旧的不动。
 *   2) preference_change：两张都是偏好，主题相近但取向相反（肯定↔否定）或取值变了
 *      （A→B）→ 建议 supersede，note 写「偏好变了，不是错」。
 *   3) contradiction：否定词相反（有/没有、是/不是、能/不能、可以/不可以），
 *      或数值矛盾且判断不了新旧（created_at 缺失/相同）→ needs_human，不自动覆盖。
 *   4) fact_update：同一实体（共享英文词/数字/路径等），但数值/日期/版本号/路径不同，
 *      且能判断新旧 → 建议用新的 supersede 旧的，保留历史。
 *
 * 排除：
 *   - 同一 id；
 *   - tier 不同且没有共同实体（两条讲的是不同层的事，只是用词像）；
 *   - 纯时间戳差异（去掉日期/时间后文本相同）。
 */

import { normalize, tokenize } from '../retrieve/tokenize.js'
import { normalizeRecord } from '../core/schema.js'

export const SIMILARITY_THRESHOLD = 0.45
export const CATEGORY_LABELS = {
  fact_update: '事实更新',
  preference_change: '偏好变化',
  project_progress: '进度推进',
  contradiction: '疑似矛盾',
}
export const MAX_FULL_SCAN = 200
export const MAX_PAIRS = 500

// 否定对：先长后短，避免「不是」里的「是」被当成肯定
const NEG_PAIRS = [
  ['不可以', '可以'], ['不支持', '支持'], ['不需要', '需要'], ['不喜欢', '喜欢'],
  ['不是', '是'], ['没有', '有'], ['不能', '能'], ['不会', '会'], ['不要', '要'],
]
const NEGATIVE_WORDS = new Set(['不', '没', '无', '未', '别', '莫'])

const PROGRESS_RE = /已(?:经)?|完成|做完|下一步|现在|刚刚|刚|又|推进|搞定|通过|好了|上线/
const TIME_RE = /\d{4}[-/]\d{1,2}[-/]\d{1,2}|\d{1,2}[-/]\d{1,2}|\d{1,2}:\d{2}(?::\d{2})?/g

function bigrams(text) {
  return new Set(tokenize(text))
}

/** Dice 系数：只比 bigram 词集，不做语义 */
export function similarityOf(a, b) {
  const A = bigrams(a)
  const B = bigrams(b)
  if (!A.size || !B.size) return 0
  let inter = 0
  for (const t of A) if (B.has(t)) inter += 1
  return Math.round((2 * inter / (A.size + B.size)) * 10000) / 10000
}

function stripTime(text) {
  return normalize(text).replace(TIME_RE, '').replace(/\s+/g, ' ').trim()
}

/** 抽实体：版本号、日期、路径、数字、英文词；只用来判"是不是同一件事" */
export function entitiesOf(text) {
  const t = normalize(text)
  const out = new Set()
  for (const m of t.matchAll(/\d+(?:\.\d+)+/g)) out.add('v:' + m[0])
  for (const m of t.matchAll(/\d{4}-\d{1,2}-\d{1,2}|\d{1,2}-\d{2}/g)) out.add('d:' + m[0])
  for (const m of t.matchAll(/[a-z]:\\[^\s，。；;]+/g)) out.add('p:' + m[0])
  for (const m of t.matchAll(/(?:^|\s)(\/[^\s，。；;]+)/g)) out.add('p:' + m[1])
  for (const m of t.matchAll(/\d+(?:\.\d+)?%?/g)) out.add('n:' + m[0])
  for (const m of t.matchAll(/[a-z]{2,}/g)) out.add('w:' + m[0])
  return out
}

function entityDelta(a, b) {
  const ea = entitiesOf(a)
  const eb = entitiesOf(b)
  const shared = []
  const diff = []
  for (const x of ea) {
    if (eb.has(x)) shared.push(x)
    else diff.push(x)
  }
  for (const x of eb) if (!ea.has(x)) diff.push(x)
  return { shared, diff }
}

/** 两条记录在某个否定对上一个否定一个肯定 */
export function polarityOpposite(a, b) {
  for (const [neg, pos] of NEG_PAIRS) {
    const aNeg = normalize(a).includes(neg)
    const bNeg = normalize(b).includes(neg)
    const aPos = normalize(a).includes(pos) && !aNeg
    const bPos = normalize(b).includes(pos) && !bNeg
    if ((aNeg && bPos) || (bNeg && aPos)) return true
  }
  return false
}

function numbersOf(text) {
  const out = []
  for (const m of normalize(text).matchAll(/\d+(?:\.\d+)?/g)) out.push(Number(m[0]))
  return out
}

/** 新的相对旧的：有推进词，或进度数字变大 */
export function isProgress(newer, older) {
  if (PROGRESS_RE.test(newer)) return true
  const a = numbersOf(older)
  const b = numbersOf(newer)
  if (!a.length || !b.length) return false
  return Math.max(...b) > Math.max(...a)
}

function envelope(rec) {
  return {
    id: rec.id, text: rec.text, kind: rec.kind, tier: rec.tier,
    createdAt: rec.createdAt, confidence: rec.confidence,
  }
}

/**
 * @param {object[]} records 卡片（原始行或归一化都行）
 * @param {object} [draft] 即将写入的一条（不落盘的候选）
 * @returns {object[]} 每条 { a, b, similarity, category, suggestion, needs_human, isConflict, reason }
 */
export function findConflicts(records, draft) {
  const recs = []
  for (const raw of Array.isArray(records) ? records : []) {
    const r = normalizeRecord(raw)
    // 兼容 normalizeRecord 的输出（createdAt 驼峰）和原始行（created_at 下划线）
    if (!r.createdAt && Number(raw && (raw.createdAt || raw.updatedAt)) > 0) {
      r.createdAt = Number(raw.createdAt || raw.updatedAt)
    }
    if (r.status !== 'active' || !r.text) continue
    recs.push(r)
  }
  if (draft) {
    const d = normalizeRecord({ ...draft, id: draft.id || '(draft)' })
    if (d.text) recs.push(d)
  }

  const pairs = candidatePairs(recs)
  const out = []
  for (const [i, j] of pairs) {
    const a = recs[i]
    const b = recs[j]
    if (!a || !b) continue
    if (a.id && b.id && a.id === b.id) continue
    const sim = similarityOf(a.text, b.text)
    if (sim < SIMILARITY_THRESHOLD) continue
    if (stripTime(a.text) === stripTime(b.text)) continue // 纯时间戳差异

    const { shared, diff } = entityDelta(a.text, b.text)
    if (a.tier !== b.tier && shared.length === 0) continue // 不同层且无共同实体

    // 同一毫秒写入时按文件顺序判新旧（后写的算新）；两边都没有 created_at 才算判断不了
    const order = compareCreated(a, b, i, j)
    const older = order <= 0 ? a : b
    const newer = order <= 0 ? b : a
    const pol = polarityOpposite(a.text, b.text)
    const knownOrder = order !== 0

    let category = ''
    let suggestion = ''
    let needsHuman = false
    let isConflict = true
    let reason = ''

    if ((a.kind === '进度' || b.kind === '进度' || a.kind === '计划' || b.kind === '计划')
      && knownOrder && isProgress(newer.text, older.text)) {
      category = 'project_progress'
      suggestion = '进度推进，不算冲突：建议追加一条新进度，旧的不动'
      needsHuman = false
      isConflict = false
      reason = '进度/计划 + 旧的更早 + 新的有推进标记或数字变大'
    } else if (a.kind === '偏好' && b.kind === '偏好' && (pol || diff.length > 0)) {
      category = 'preference_change'
      suggestion = '偏好变了，不是错：建议用新的覆盖旧的（supersede），历史保留'
      needsHuman = false
      reason = pol ? '同一主题，取向相反' : '同一主题，取值变了'
    } else if (pol) {
      category = 'contradiction'
      suggestion = '疑似矛盾（否定词相反）：先人工确认，别自动覆盖'
      needsHuman = true
      reason = '有/没有、是/不是、能/不能、可以/不可以 这类相反表述'
    } else if (shared.length > 0 && diff.length > 0 && knownOrder) {
      category = 'fact_update'
      suggestion = '建议用新的覆盖旧的（supersede），历史保留'
      needsHuman = false
      reason = '同一实体，但数值/日期/版本号/路径不同，且能判断新旧'
    } else if (diff.length > 0 && !knownOrder) {
      category = 'contradiction'
      suggestion = '数值矛盾且判断不了新旧：先人工确认，别自动覆盖'
      needsHuman = true
      reason = '实体值不同，created_at 缺失或相同'
    } else {
      continue
    }

    out.push({
      a: envelope(a),
      b: envelope(b),
      similarity: sim,
      category,
      suggestion,
      needs_human: needsHuman,
      isConflict,
      reason,
    })
  }
  out.sort((x, y) => (y.similarity - x.similarity) || String(x.a.id).localeCompare(String(y.a.id)))
  return out
}

function compareCreated(a, b, i, j) {
  const at = a.createdAt || 0
  const bt = b.createdAt || 0
  if (at === bt) {
    // 同毫秒：文件里靠后的算新；都为 0 才真的判断不了
    if (at > 0) return i < j ? -1 : 1
    return 0
  }
  return at < bt ? -1 : 1
}

/** n ≤ 200 全量两两；超过 200 用 bigram 倒排取候选，最多 500 对 */
function candidatePairs(recs) {
  const pairs = []
  if (recs.length <= MAX_FULL_SCAN) {
    for (let i = 0; i < recs.length; i += 1) {
      for (let j = i + 1; j < recs.length; j += 1) pairs.push([i, j])
    }
    return pairs
  }
  const index = new Map()
  recs.forEach((r, i) => {
    for (const t of bigrams(r.text)) {
      if (!index.has(t)) index.set(t, [])
      index.get(t).push(i)
    }
  })
  const seen = new Set()
  outer:
  for (const list of index.values()) {
    if (list.length > 200) continue
    for (let x = 0; x < list.length; x += 1) {
      for (let y = x + 1; y < list.length; y += 1) {
        const i = Math.min(list[x], list[y])
        const j = Math.max(list[x], list[y])
        const key = i + ':' + j
        if (seen.has(key)) continue
        seen.add(key)
        pairs.push([i, j])
        if (pairs.length >= MAX_PAIRS) break outer
      }
    }
  }
  return pairs
}

/** 给 mem_add / 面板用：把"草稿 vs 旧卡"压成一条建议（旧卡视角） */
export function conflictsForDraft(records, draft, limit = 3) {
  const pairs = findConflicts(records, draft)
  const out = []
  for (const p of pairs) {
    if (!p.isConflict) continue
    const other = p.a.id === '(draft)' ? p.b : p.a
    out.push({
      id: other.id,
      text: other.text,
      kind: other.kind,
      similarity: p.similarity,
      suggestion: p.suggestion,
      needs_human: p.needs_human,
      category: p.category,
    })
    if (out.length >= limit) break
  }
  return out
}
