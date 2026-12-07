#!/usr/bin/env node
/**
 * v1.2 检索评测（只碰 tmpdir）；v2.0 加 --vector 对比。
 *
 * 15 条评测集：问题 → 应有卡片 → 标准答案要点（用于人工核对，不参与打分）。
 * 指标：
 *   Recall@5     前 5 条里出现应有卡片（也认 also 里的合理命中）
 *   MRR          应有卡片第一次出现的倒数排名（1-based）
 *   过时误召回    默认搜索下 forgotten / superseded 出现在 top5 的比例（阈值 0）
 *   无关注入率    top5 里既不是应有卡片、也不在 also 白名单的条数 / 5
 *   字符成本      每条命中平均字符数（text.length）
 *
 * 阈值（写死，不因结果调整）：
 *   Recall@5 ≥ 0.8 ｜ MRR ≥ 0.6 ｜ 过时误召回 = 0
 *
 * 用法：
 *   node scripts/eval-recall.mjs            只跑基线（与 1.3 同路）
 *   node scripts/eval-recall.mjs --vector   同一评测集跑基线 + 本地向量，出对比表
 */

import { mkdirSync, mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

import { addRecord, forgetRecord, supersedeRecord } from '../lib/govern/write.js'
import { search } from '../lib/retrieve/search.js'

const THRESHOLDS = { recall5: 0.8, mrr: 0.6, stale: 0 }
const WITH_VECTOR = process.argv.includes('--vector')
const VECTOR_WEIGHT = 0.25

const root = mkdtempSync(join(tmpdir(), 'tabu-eval-'))
mkdirSync(join(root, '记忆库'), { recursive: true })

const ids = {}
function add(key, text, kind, confidence, extra = {}) {
  const r = addRecord(root, { text, kind, confidence, ...extra })
  if (!r.ok) throw new Error(key + ': ' + r.note)
  ids[key] = r.id
  return r.id
}

// ── 造数据（20 条有效 + 1 条覆盖 + 2 条遗忘） ──
add('backup', '电脑每天凌晨自动备份到 D 盘', '知识', 'A')
add('backup2', '记忆库写入前会先备份一份', '知识', 'A')
add('error', '插件报错时先去看 install.log', '知识', 'B')
add('path', '记忆根在 D:/归档/deepseek记忆 这个目录', '知识', 'A')
add('delete', '会话删除前要先进隔离区', '知识', 'A')
add('tidy', '整理流程是先归档再删除，不直接删', '计划', 'B')
add('goal', '目标：这个月把检索评测跑通', '目标', 'A')
add('progress', '进度：v1.2 检索改成 bigram 切词', '进度', 'A')
add('report', '偏好：报告要短、要点式，不要长篇', '偏好', 'A')
add('crash', '事件：12-06 修好了桌面崩溃', '事件', 'A')
add('plugin', 'DeepSeek Harness 用 cordis 插件机制', '知识', 'B')
add('zstd', 'zstd 多帧日志要先解码才能读', '知识', 'A')
add('vague', '不喜欢「还行」这种模糊判断，要给数据理由', '偏好', 'A')
add('tier', '计划：下周做记忆分层', '计划', 'B')
add('lock', '锁和 journal 已经写完了', '进度', 'A')
add('scenario', '事件：昨天跑了五个场景', '事件', 'B')
add('quarantine', '隔离区在记忆根的 _quarantine 下', '知识', 'A')
add('backup3', '改插件前先备份，再动手', '偏好', 'A')
add('recall', '目标：Recall@5 要到 0.8', '目标', 'A')
add('synonym', '同义词表在 synonyms.json 里', '知识', 'B')

const staleOld = add('oldPlain', '旧事实：记忆文件是明文存的', '知识', 'B')
const staleGone = add('oldPath', '忘掉的事：旧路径在 C 盘', '知识', 'B')
const staleLock = add('oldLock', '忘掉的事：旧版本没有锁', '进度', 'B')
const newFact = add('newZstd', '现行事实：日志用 zstd 压缩', '知识', 'A')
supersedeRecord(root, { old: staleOld, new: newFact })
forgetRecord(root, { key: staleGone })
forgetRecord(root, { key: staleLock })

// ── 15 条评测集 ──
const CASES = [
  { q: '机器 备份', expect: 'backup', also: ['backup2'], answer: '电脑每天凌晨备份到 D 盘' },
  { q: '报错 日志', expect: 'error', also: [], answer: '报错先看 install.log' },
  { q: '删除 会话', expect: 'delete', also: [], answer: '删除前先进隔离区' },
  { q: '整理 流程', expect: 'tidy', also: [], answer: '先归档再删除' },
  { q: '评测 目标', expect: 'goal', also: [], answer: '这个月跑通检索评测' },
  { q: '检索 bigram', expect: 'progress', also: [], answer: 'v1.2 用 bigram' },
  { q: '报告 偏好', expect: 'report', also: [], answer: '报告短、要点式' },
  { q: '桌面 崩溃', expect: 'crash', also: [], answer: '12-06 修好桌面崩溃' },
  { q: '插件 cordis', expect: 'plugin', also: [], answer: 'Harness 用 cordis 插件' },
  { q: 'zstd 解码', expect: 'zstd', also: ['newZstd'], answer: '多帧日志先解码' },
  { q: '模糊 判断', expect: 'vague', also: [], answer: '不要「还行」' },
  { q: '分层 计划', expect: 'tier', also: [], answer: '下周做分层' },
  { q: '锁 journal', expect: 'lock', also: [], answer: '锁和 journal 写完了' },
  { q: '隔离区', expect: 'quarantine', also: ['delete'], answer: '_quarantine 下' },
  { q: '同义词 synonyms', expect: 'synonym', also: [], answer: '同义词表在 synonyms.json' },
]

const STALE = new Set([staleOld, staleGone, staleLock])

function runOnce(useVector) {
  const rows = []
  let recallHit = 0
  let rrSum = 0
  let staleInDefault = 0
  let staleInClosed = 0
  let irrelevantSum = 0
  let charsSum = 0
  let hitCount = 0

  for (const c of CASES) {
    const opts = { root, q: c.q, scope: 'memory', budget: 4000 }
    if (useVector) { opts.vector = true; opts.vectorWeight = VECTOR_WEIGHT }
    const res = search(opts)
    const hits = (res.hits || []).filter((h) => h.kind === 'memory').slice(0, 5)
    const relevant = new Set([ids[c.expect], ...(c.also || []).map((k) => ids[k])])
    const rank = hits.findIndex((h) => relevant.has(h.id)) + 1
    if (rank > 0) { recallHit += 1; rrSum += 1 / rank }
    const irrelevant = hits.filter((h) => !relevant.has(h.id)).length
    irrelevantSum += irrelevant / 5
    charsSum += hits.length ? hits.reduce((n, h) => n + h.text.length, 0) / hits.length : 0
    hitCount += 1
    if (hits.some((h) => STALE.has(h.id))) staleInDefault += 1

    const closedOpts = { ...opts, includeClosed: true }
    const closed = search(closedOpts)
    const closedHits = (closed.hits || []).filter((h) => h.kind === 'memory').slice(0, 5)
    if (closedHits.some((h) => STALE.has(h.id))) staleInClosed += 1

    rows.push({
      q: c.q,
      rank,
      top1: hits[0] ? hits[0].id : '—',
      score: hits[0] ? hits[0].score : 0,
      irrelevant,
      stale: hits.some((h) => STALE.has(h.id)),
      answer: c.answer,
    })
  }

  return {
    recall5: recallHit / CASES.length,
    mrr: rrSum / CASES.length,
    staleRecall: staleInDefault / CASES.length,
    staleInIncludeClosedTop5: staleInClosed / CASES.length,
    irrelevantRate: irrelevantSum / CASES.length,
    avgCharsPerHit: hitCount ? charsSum / hitCount : 0,
    rows,
  }
}

const pad = (s, n) => String(s).padEnd(n)
const padL = (s, n) => String(s).padStart(n)
const fmt = (m) => ({
  recall5: Number(m.recall5.toFixed(3)),
  mrr: Number(m.mrr.toFixed(3)),
  staleRecall: Number(m.staleRecall.toFixed(3)),
  staleInIncludeClosedTop5: Number(m.staleInIncludeClosedTop5.toFixed(3)),
  irrelevantRate: Number(m.irrelevantRate.toFixed(3)),
  avgCharsPerHit: Number(m.avgCharsPerHit.toFixed(1)),
  queries: CASES.length,
})

const base = runOnce(false)

if (!WITH_VECTOR) {
  console.log(pad('query', 18) + padL('rank', 5) + padL('score', 8) + padL('irr', 5) + padL('stale', 6) + '  answer')
  for (const r of base.rows) {
    console.log(pad(r.q, 18) + padL(r.rank || '—', 5) + padL(Number(r.score || 0).toFixed(2), 8)
      + padL(r.irrelevant, 5) + padL(r.stale ? 'yes' : 'no', 6) + '  ' + r.answer)
  }
  const b = fmt(base)
  console.log('')
  console.log('Recall@5 ' + b.recall5 + ' ｜ MRR ' + b.mrr + ' ｜ 过时误召回 ' + b.staleRecall
    + '（阈值 ' + THRESHOLDS.recall5 + ' / ' + THRESHOLDS.mrr + ' / ' + THRESHOLDS.stale + '）')
  console.log('附带：includeClosed top5 旧卡出现率 ' + b.staleInIncludeClosedTop5
    + ' ｜ 无关注入率 ' + b.irrelevantRate + ' ｜ 平均每条命中 ' + b.avgCharsPerHit + ' 字')
  console.log(JSON.stringify(b))
  rmSync(root, { recursive: true, force: true })
  const pass = base.recall5 >= THRESHOLDS.recall5 && base.mrr >= THRESHOLDS.mrr && base.staleRecall <= THRESHOLDS.stale
  process.exit(pass ? 0 : 1)
}

// ── --vector：同一评测集跑两遍 ──
const vec = runOnce(true)
const b = fmt(base)
const v = fmt(vec)
const vb = new Map(base.rows.map((r) => [r.q, r]))
console.log(pad('query', 18) + padL('base', 6) + padL('vec', 6) + padL('Δirr', 7) + '  answer')
for (const r of vec.rows) {
  const br = vb.get(r.q)
  console.log(pad(r.q, 18) + padL(br.rank || '—', 6) + padL(r.rank || '—', 6)
    + padL(r.irrelevant - br.irrelevant, 7) + '  ' + r.answer)
}
console.log('')
console.log('基线：Recall@5 ' + b.recall5 + ' ｜ MRR ' + b.mrr + ' ｜ 过时 ' + b.staleRecall
  + ' ｜ 无关注入 ' + b.irrelevantRate + ' ｜ 平均 ' + b.avgCharsPerHit + ' 字')
console.log('向量：Recall@5 ' + v.recall5 + ' ｜ MRR ' + v.mrr + ' ｜ 过时 ' + v.staleRecall
  + ' ｜ 无关注入 ' + v.irrelevantRate + ' ｜ 平均 ' + v.avgCharsPerHit + ' 字')
console.log('对比：ΔRecall ' + Number((v.recall5 - b.recall5).toFixed(3))
  + ' ｜ ΔMRR ' + Number((v.mrr - b.mrr).toFixed(3))
  + ' ｜ Δ无关注入 ' + Number((v.irrelevantRate - b.irrelevantRate).toFixed(3)))
console.log(JSON.stringify({ baseline: b, vector: v }))
console.log('阈值：' + JSON.stringify(THRESHOLDS))
rmSync(root, { recursive: true, force: true })
const pass = [base, vec].every((m) => m.recall5 >= THRESHOLDS.recall5 && m.mrr >= THRESHOLDS.mrr && m.staleRecall <= THRESHOLDS.stale)
if (!pass) console.log('不达标：基线或向量有一项低于阈值（不改评测集）。')
process.exit(pass ? 0 : 1)
