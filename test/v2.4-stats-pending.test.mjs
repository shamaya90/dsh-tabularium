/**
 * v2.4.0：mem_stats 增加「待复核」（active 且清晰度 < 0.5，按清晰度升序，最多 20 条）。
 * 全部在 %TEMP% 的临时记忆根里跑。
 */

import { test } from 'node:test'
import assert from 'node:assert/strict'
import { mkdtempSync, mkdirSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

import { resolveConfig } from '../lib/config.js'
import { createTools } from '../lib/index.js'

const created = []
function root() {
  const d = mkdtempSync(join(tmpdir(), 'tabu-v24-stats-'))
  mkdirSync(join(d, '记忆库'), { recursive: true })
  created.push(d)
  return d
}
test.after(() => created.forEach((d) => { try { rmSync(d, { recursive: true, force: true }) } catch { /* 算了 */ } }))

const NOW = Math.floor(Date.now() / 1000)
function rec(id, text, kind, clarity, extra = {}) {
  return {
    id, text, kind, status: 'active', confidence: 'A', clarity,
    created_at: NOW, touched_at: NOW, half_life_days: 365, tags: [], ...extra,
  }
}

function writeRows(d, rows) {
  writeFileSync(join(d, '记忆库', '记忆.jsonl'), rows.map((x) => JSON.stringify(x)).join('\n') + '\n', 'utf8')
  return createTools(d, resolveConfig({ root: d })).find((t) => t.name === 'mem_stats')
}

test('两条低清晰度 + 一条高清晰度：pendingReview 只含前两条，按 clarity 升序', async () => {
  const d = root()
  const statsTool = writeRows(d, [
    rec('high', '高清晰度的一条', '知识', 0.9),
    rec('mid', '清晰度 0.4 的一条', '偏好', 0.4, { confidence: 'B' }),
    rec('low', '清晰度 0.2 的一条', '事件', 0.2, { confidence: 'C' }),
  ])
  const s = await statsTool.execute({})
  assert.equal(s.active, 3)
  assert.equal(Array.isArray(s.pendingReview), true)
  assert.deepEqual(s.pendingReview.map((x) => x.id), ['low', 'mid'])
  assert.ok(s.pendingReview[0].clarity <= s.pendingReview[1].clarity)
  assert.equal(s.pendingReview[0].text, '清晰度 0.2 的一条')
  assert.equal(s.pendingReview[0].kind, '事件')
  assert.equal(s.pendingReview[0].confidence, 'C')
  assert.equal(s.pendingReview.some((x) => x.id === 'high'), false)
  assert.match(s.text, /待复核 2 条（清晰度 < 0.5）/)
  // 原有字段不受影响
  assert.equal(s.total, 3)
  assert.ok(s.byKind['事件'] === 1)
})

test('没有低清晰度卡片：pendingReview 为空数组，概要里不加那句', async () => {
  const d = root()
  const statsTool = writeRows(d, [
    rec('a', '都很清楚的一条', '知识', 0.9),
    rec('b', '也很清楚的一条', '偏好', 1),
  ])
  const s = await statsTool.execute({})
  assert.deepEqual(s.pendingReview, [])
  assert.equal(s.text.includes('待复核'), false)
})

test('最多列 20 条，仍然按清晰度升序', async () => {
  const d = root()
  const rows = []
  for (let i = 0; i < 25; i += 1) {
    // 清晰度 0.05–0.45，文本互不相似，免得撞进冲突清单
    rows.push(rec('p' + i, '第 ' + i + ' 张低清晰度卡片，编号 ' + i, '知识', 0.05 + i * 0.015))
  }
  const statsTool = writeRows(d, rows)
  const s = await statsTool.execute({})
  assert.equal(s.pendingReview.length, 20)
  const vals = s.pendingReview.map((x) => x.clarity)
  for (let i = 1; i < vals.length; i += 1) assert.ok(vals[i - 1] <= vals[i], '没按升序：' + vals.join(','))
  assert.equal(s.pendingReview[0].id, 'p0')
  assert.match(s.text, /待复核 25 条（清晰度 < 0.5）/)
})
