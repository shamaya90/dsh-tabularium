import test from 'node:test'
import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import { join } from 'node:path'

import { makeFixture } from './fixture.mjs'
import { readJsonl } from '../lib/core/files.js'
import { diaryPath, resolveInside, monthOf } from '../lib/core/paths.js'
import { search } from '../lib/retrieve/search.js'
import { buildNav } from '../lib/retrieve/inject.js'
import { parseNavTable, latestDiary } from '../lib/core/index.js'
import { normalizeRecord, effectiveClarity } from '../lib/core/schema.js'

const fx = makeFixture()
test.after(() => fx.cleanup())

test('jsonl 解析：3 条好行 + 1 条坏行', () => {
  const { rows, badLines, missing } = readJsonl(join(fx.root, '记忆库', '记忆.jsonl'))
  assert.equal(missing, false)
  assert.equal(rows.length, 3)
  assert.equal(badLines, 1)
  assert.equal(rows[0].id, 'aaa111')
})

test('日记按月定位：2026-12-06 -> 日记/2026-12/2026-12-06.md', () => {
  assert.equal(monthOf('2026-12-06'), '2026-12')
  const p = diaryPath(fx.root, '2026-12-06')
  assert.ok(p.endsWith(join('日记', '2026-12', '2026-12-06.md')), p)
  assert.throws(() => diaryPath(fx.root, '2026/12/06'))
})

test('路径越界被拒', () => {
  assert.throws(() => resolveInside(fx.root, join('..', 'evil.txt')), /路径越界/)
  assert.throws(() => resolveInside(fx.root, '../../../etc/passwd'), /路径越界/)
  assert.doesNotThrow(() => resolveInside(fx.root, join('日记', '2026-12', '2026-12-05.md')))
})

test('关键词搜索：命中日记和记忆库，带出处', () => {
  const r = search({ root: fx.root, q: '耳机', budget: 4000 })
  assert.ok(r.hits.length >= 2, '至少命中日记和记忆库各一条')
  const diaryHit = r.hits.find((hh) => hh.kind === 'diary')
  const memHit = r.hits.find((hh) => hh.kind === 'memory')
  assert.ok(diaryHit && diaryHit.line > 0)
  assert.equal(diaryHit.date, '2026-12-05')
  assert.ok(memHit && memHit.id === 'bbb222')
  assert.equal(r.truncated, false)
})

test('预算不够时截断并报剩余', () => {
  const r = search({ root: fx.root, q: '的', budget: 60 })
  assert.equal(r.truncated, true)
  assert.ok(r.remaining >= 1 || r.hits.length === 0)
})

test('注入 ≤560 字，且不注入会话记录/原文', () => {
  const nav = buildNav(fx.root)
  // v2.4.1：默认预算 400 → 560，注入多了「他是谁 / 待复核」两块
  assert.ok(nav.chars <= 560, '实际 ' + nav.chars)
  assert.equal(nav.text.includes('jsonl'), false)
  assert.equal(nav.text.includes('原文'), false)
  assert.equal(nav.text.includes('对话'), false)
  assert.ok(nav.text.includes('去哪找'))
  assert.ok(nav.text.includes('2026-12-06'))
  assert.ok(nav.text.includes('关系.md'))
  // v2.4.1：夹具里有「## 他是谁」，多一行；这里只卡"别把正文灌进来"，放宽到 6 行
  assert.ok(nav.text.split('\n').length <= 6, '行数：' + nav.text.split('\n').length)
  assert.equal(nav.truncated, false)

  const tight = buildNav(fx.root, 60)
  assert.ok(tight.chars <= 60, '实际 ' + tight.chars)
  assert.equal(tight.truncated, true)
  assert.ok(tight.text.includes('（已截断）'))
})

test('索引导航表解析 + 最新日记', () => {
  const rows = parseNavTable(readFileSync(join(fx.root, '记忆索引.md'), 'utf8'))
  assert.ok(rows.length >= 3)
  assert.equal(rows[0].where.includes('关系.md'), true)
  const last = latestDiary(fx.root)
  assert.equal(last.date, '2026-12-06')
})

test('记录归一化与有效清晰度', () => {
  const rec = normalizeRecord({ id: 'x', text: 't', clarity: 1, touched_at: Date.now() / 1000, half_life_days: 30, kind: '进度', confidence: 'A' })
  assert.equal(rec.kind, '进度')
  assert.ok(effectiveClarity(rec) > 0.99)
  const pinned = normalizeRecord({ id: 'y', text: 't', pinned: true, clarity: 0.1 })
  assert.equal(effectiveClarity(pinned), 1)
})

test('搜索默认只返回 active：遗忘 / 被覆盖的卡片不出现', async () => {
  const { mkdtempSync, mkdirSync, writeFileSync, rmSync } = await import('node:fs')
  const { tmpdir } = await import('node:os')
  const root = mkdtempSync(join(tmpdir(), 'tabu-closed-'))
  try {
    mkdirSync(join(root, '记忆库'), { recursive: true })
    const now = Date.now() / 1000
    const rows = [
      { id: 'act1', text: '现行事实：用 zstd 解日志', status: 'active', kind: '知识', confidence: 'A', clarity: 1, created_at: now, touched_at: now, half_life_days: 365, tags: [] },
      { id: 'old1', text: '过期事实：日志是明文', status: 'superseded', superseded_by: 'act1', kind: '知识', confidence: 'A', clarity: 1, created_at: now, touched_at: now, half_life_days: 365, tags: [] },
      { id: 'gone1', text: '忘掉的事：旧路径在 D 盘', status: 'forgotten', kind: '知识', confidence: 'B', clarity: 1, created_at: now, touched_at: now, half_life_days: 365, tags: [] },
    ]
    writeFileSync(join(root, '记忆库', '记忆.jsonl'), rows.map((o) => JSON.stringify(o)).join('\n') + '\n', 'utf8')

    const plain = search({ root, q: '事实' })
    const ids = plain.hits.filter((hh) => hh.kind === 'memory').map((hh) => hh.id)
    assert.deepEqual(ids, ['act1'], '默认只给 active')

    const gone = search({ root, q: '忘掉' })
    assert.equal(gone.hits.length, 0, '遗忘的卡片查不到')

    const hist = search({ root, q: '事实', includeClosed: true })
    const histIds = hist.hits.filter((hh) => hh.kind === 'memory').map((hh) => hh.id).sort()
    assert.deepEqual(histIds, ['act1', 'old1'], '显式要历史时旧卡片才回来')
  } finally {
    rmSync(root, { recursive: true, force: true })
  }
})
