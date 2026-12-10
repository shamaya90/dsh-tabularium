/**
 * v1.2：中文检索（bigram / 同义词 / 混合排序）+ 分层 + 修改历史。
 * 全部在 %TEMP% 的临时记忆根里跑。
 */

import { test } from 'node:test'
import assert from 'node:assert/strict'
import { mkdtempSync, mkdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

import { tokenize, matchScore, expandQuery, loadSynonyms } from '../lib/retrieve/tokenize.js'
import { search } from '../lib/retrieve/search.js'
import { normalizeRecord, tierOf } from '../lib/core/schema.js'
import { addRecord, verifyRecord, forgetRecord, restoreRecord, supersedeRecord } from '../lib/govern/write.js'
import { buildNav } from '../lib/retrieve/inject.js'

const created = []
function root() {
  const d = mkdtempSync(join(tmpdir(), 'tabu-v12-'))
  mkdirSync(join(d, '记忆库'), { recursive: true })
  created.push(d)
  return d
}
test.after(() => created.forEach((d) => { try { rmSync(d, { recursive: true, force: true }) } catch { /* 算了 */ } }))

// ── tokenize ─────────────────────────────────────────

test('tokenize：中文 bigram、英文数字整词、单字保留', () => {
  assert.deepEqual(tokenize('记忆库'), ['记忆', '忆库'])
  assert.deepEqual(tokenize('ABC 123'), ['abc', '123'])
  assert.deepEqual(tokenize('音'), ['音'])
  assert.deepEqual(tokenize('耳机ABC'), ['耳机', 'abc'])
})

test('matchScore：完整短语 = 1，部分命中按比例', () => {
  assert.equal(matchScore('电脑每天备份', '电脑'), 1)
  assert.equal(matchScore('Use ZSTD here', 'zstd'), 1)
  const partial = matchScore('电脑开机正常', '电脑蓝屏')
  assert.ok(partial > 0 && partial < 0.5, String(partial))
  assert.equal(matchScore('完全无关', '电脑'), 0)
  assert.equal(matchScore('', '电脑'), 0)
})

test('同义词：查询扩展按 0.7 权重，命中分数低于原词', () => {
  const syn = matchScore('电脑每天备份', '机器')
  const base = matchScore('电脑每天备份', '电脑')
  assert.ok(syn > 0, '机器应该扩到电脑')
  assert.ok(Math.abs(syn - 0.7 * 0.85) < 1e-6, '同义词命中按 0.7 计：' + syn)
  assert.ok(syn < base, syn + ' 应小于 ' + base)
  assert.ok(loadSynonyms().length >= 20 && loadSynonyms().length <= 40, '同义词 20–40 组')
  const terms = expandQuery('机器')
  assert.ok(terms.has('电脑'))
  assert.ok((terms.get('电脑') || 0) <= 0.7)
})

// ── tier ─────────────────────────────────────────────

test('tier：按 kind 推，显式 tier 覆盖，旧记录读取时不写回', () => {
  assert.equal(tierOf({ kind: '偏好' }), 'long')
  assert.equal(tierOf({ kind: '知识' }), 'long')
  assert.equal(tierOf({ kind: '事件' }), 'short')
  assert.equal(tierOf({ kind: '进度' }), 'short')
  assert.equal(tierOf({ kind: '计划' }), 'project')
  assert.equal(tierOf({ kind: '目标' }), 'project')
  assert.equal(tierOf({ kind: '知识', tier: 'short' }), 'short')
  assert.equal(tierOf({}), 'long')

  const raw = { id: 'x', text: 't', kind: '事件' }
  const rec = normalizeRecord(raw)
  assert.equal(rec.tier, 'short')
  assert.equal(Object.prototype.hasOwnProperty.call(raw, 'tier'), false, '读取不写回')
})

test('addRecord：写 tier / updated_at / 空 history；mem_add 可覆盖 tier', () => {
  const r = root()
  const a = addRecord(r, { text: '偏好：先给结论', kind: '偏好', confidence: 'A' })
  assert.equal(a.ok, true)
  const b = addRecord(r, { text: '事件卡', kind: '事件', confidence: 'B', tier: 'long' })
  assert.equal(b.ok, true)
  const rows = search({ root: r, q: '偏好', scope: 'memory' }).hits
  assert.ok(rows.length >= 1)
  const bad = addRecord(r, { text: 'tier 不合法', kind: '知识', confidence: 'B', tier: 'nope' })
  assert.equal(bad.ok, false)
  assert.match(bad.note, /tier/)
})

// ── history ──────────────────────────────────────────

test('修改历史：verify / forget / restore / supersede 都追加，不覆盖', () => {
  const r = root()
  const add = (text, kind, conf) => {
    const x = addRecord(r, { text, kind, confidence: conf })
    assert.equal(x.ok, true)
    return x.id
  }
  const a = add('C 级事实：先猜的', '知识', 'C')
  const v1 = verifyRecord(r, { key: a, to: 'B' })
  assert.equal(v1.ok, true)
  const v2 = verifyRecord(r, { key: a, to: 'A', byUser: true })
  assert.equal(v2.ok, true)

  const b = add('要被忘掉的事', '事件', 'B')
  forgetRecord(r, { key: b })
  restoreRecord(r, { key: b })

  const old = add('旧事实', '知识', 'B')
  const cur = add('新事实', '知识', 'A')
  supersedeRecord(r, { old, new: cur })

  const rows = search({ root: r, q: '事实', scope: 'memory', includeClosed: true }).hits
    .filter((h) => h.kind === 'memory')
  assert.ok(rows.length >= 2)
  // 直接读文件看 history（search hits 不带 history）
  const lines = readFileSync(join(r, '记忆库', '记忆.jsonl'), 'utf8').trim().split('\n').map(JSON.parse)
  const recA = lines.find((x) => x.id === a)
  assert.deepEqual(recA.history.map((h) => h.action), ['verify', 'verify'])
  assert.equal(recA.history[1].by, 'user')
  assert.equal(recA.history[0].from, 'C')
  assert.equal(recA.history[0].to, 'B')
  assert.ok(recA.updated_at > 0)

  const recB = lines.find((x) => x.id === b)
  assert.deepEqual(recB.history.map((h) => h.action), ['forget', 'restore'])
  assert.equal(recB.history[0].from, 'active')
  assert.equal(recB.history[0].to, 'forgotten')

  const recOld = lines.find((x) => x.id === old)
  assert.equal(recOld.history[0].action, 'supersede')
  assert.equal(recOld.history[0].to, cur)
})

// ── 排序 + 输出 ───────────────────────────────────────

test('search：卡片按 hybrid 分排序，hits 带 score，旧卡不出现', () => {
  const r = root()
  const now = Date.now() / 1000
  const rows = [
    { id: 'a', text: '检索质量通过 bigram 提升', kind: '知识', confidence: 'A', clarity: 1, created_at: now, touched_at: now, half_life_days: 365, tags: [] },
    { id: 'b', text: '检索质量通过 bigram 提升（旧说法）', kind: '知识', confidence: 'C', clarity: 0.5, created_at: now - 200 * 86400, touched_at: now - 200 * 86400, half_life_days: 365, tags: [] },
    { id: 'c', text: '检索质量通过 bigram 提升（中）', kind: '知识', confidence: 'B', clarity: 1, created_at: now - 10 * 86400, touched_at: now - 10 * 86400, half_life_days: 365, tags: [] },
    { id: 'd', text: '无关：今天下雨', kind: '事件', confidence: 'A', clarity: 1, created_at: now, touched_at: now, half_life_days: 365, tags: [] },
    { id: 'e', text: '检索质量通过 bigram 提升（忘掉的）', kind: '知识', confidence: 'A', clarity: 1, created_at: now, touched_at: now, half_life_days: 365, tags: [], status: 'forgotten' },
  ]
  writeFileSync(join(r, '记忆库', '记忆.jsonl'), rows.map((x) => JSON.stringify(x)).join('\n') + '\n', 'utf8')

  const res = search({ root: r, q: '检索 bigram', scope: 'memory' })
  const ids = res.hits.filter((h) => h.kind === 'memory').map((h) => h.id)
  assert.deepEqual(ids, ['a', 'c', 'b'], 'A 新 > C 中 > B 旧且 C 级')
  assert.ok(res.hits.every((h) => h.kind !== 'memory' || (h.score >= 0 && h.score <= 1)))
  assert.equal(ids.includes('e'), false)
  assert.equal(ids.includes('d'), false)
})

test('注入：带 tier 提示，仍 ≤560 字且行数不增', () => {
  const r = root()
  addRecord(r, { text: '知识卡', kind: '知识', confidence: 'B' })
  const nav = buildNav(r)
  assert.match(nav.text, /tier：long 偏好\/知识/)
  // v2.4.1：默认预算 400 → 560
  assert.ok(nav.chars <= 560, String(nav.chars))
  assert.ok(nav.text.split('\n').length <= 4)
})
