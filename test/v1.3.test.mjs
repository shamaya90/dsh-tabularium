/**
 * v1.3：冲突识别四分类 + mem_add 建议 + mem_conflicts / stats。
 * 纯函数用内存记录；写路径全在 %TEMP%。
 */

import { test } from 'node:test'
import assert from 'node:assert/strict'
import { createHash } from 'node:crypto'
import { mkdtempSync, mkdirSync, readFileSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

import { findConflicts, conflictsForDraft, similarityOf } from '../lib/govern/conflict.js'
import { resolveConfig } from '../lib/config.js'
import { createTools } from '../lib/index.js'

const created = []
function root() {
  const d = mkdtempSync(join(tmpdir(), 'tabu-v13-'))
  mkdirSync(join(d, '记忆库'), { recursive: true })
  created.push(d)
  return d
}
test.after(() => created.forEach((d) => { try { rmSync(d, { recursive: true, force: true }) } catch { /* 算了 */ } }))

const T = (n) => 1700000000 + n
function rec(id, text, kind, t, extra = {}) {
  return { id, text, kind, status: 'active', confidence: 'A', clarity: 1, created_at: t, touched_at: t, half_life_days: 365, tags: [], ...extra }
}

test('四分类：事实更新 / 偏好变化 / 进度推进 / 矛盾', () => {
  const fact = findConflicts([
    rec('f1', '项目的默认模型是 gpt-6', '知识', T(1)),
    rec('f2', '项目的默认模型改成 gpt-7', '知识', T(2)),
  ])
  assert.equal(fact.length, 1)
  assert.equal(fact[0].category, 'fact_update')
  assert.equal(fact[0].needs_human, false)
  assert.equal(fact[0].isConflict, true)
  assert.match(fact[0].suggestion, /supersede/)
  assert.ok(fact[0].similarity >= 0.45 && fact[0].similarity <= 1, String(fact[0].similarity))

  const pref = findConflicts([
    rec('p1', '喜欢用深色主题', '偏好', T(1)),
    rec('p2', '不喜欢用深色主题', '偏好', T(2)),
  ])
  assert.equal(pref[0].category, 'preference_change')
  assert.match(pref[0].suggestion, /偏好变了，不是错/)
  assert.equal(pref[0].needs_human, false)

  const prog = findConflicts([
    rec('g1', '进度：检索改造中', '进度', T(1)),
    rec('g2', '进度：检索改造完成', '进度', T(2)),
  ])
  assert.equal(prog.length, 1)
  assert.equal(prog[0].category, 'project_progress')
  assert.equal(prog[0].isConflict, false, '进度推进不算冲突')
  assert.equal(prog[0].needs_human, false)
  assert.match(prog[0].suggestion, /追加一条新进度/)

  const contra = findConflicts([
    rec('c1', '服务器上可以跑 Docker', '知识', T(1)),
    rec('c2', '服务器上不可以跑 Docker', '知识', T(2)),
  ])
  assert.equal(contra[0].category, 'contradiction')
  assert.equal(contra[0].needs_human, true)
  assert.match(contra[0].suggestion, /人工确认/)
})

test('不相关 / 同一 id / 不同 tier 无共同实体 / 纯时间戳差异都不报', () => {
  assert.equal(findConflicts([
    rec('a', '今天下雨了', '事件', T(1)),
    rec('b', '默认模型是 gpt-6', '知识', T(2)),
  ]).length, 0)

  assert.equal(findConflicts([
    rec('same', '项目的默认模型是 gpt-6', '知识', T(1)),
    rec('same', '项目的默认模型是 gpt-6', '知识', T(1)),
  ]).length, 0)

  const tiers = findConflicts([
    rec('t1', '今天适合出门散步', '知识', T(1)),
    rec('t2', '今天适合出门跑步', '事件', T(2)),
  ])
  assert.equal(tiers.length, 0, '不同 tier 且无共同实体应排除')

  const times = findConflicts([
    rec('d1', '2026-12-05 做了备份', '知识', T(1)),
    rec('d2', '2026-12-06 做了备份', '知识', T(2)),
  ])
  assert.equal(times.length, 0, '纯时间戳差异应排除')
})

test('similarityOf：0–1，相同文本为 1，完全无关接近 0', () => {
  assert.equal(similarityOf('检索质量', '检索质量'), 1)
  const s = similarityOf('检索质量通过 bigram 提升', '检索质量通过 bigram 提升（旧）')
  assert.ok(s > 0.8 && s < 1, String(s))
  assert.ok(similarityOf('今天下雨', '服务器模型 gpt') < 0.2)
})

test('mem_add：返回 conflicts（最多 3 条），不阻断写入、不改旧卡', async () => {
  const r = root()
  const cfg = resolveConfig({ root: r })
  const tools = createTools(r, cfg)
  const add = tools.find((t) => t.name === 'mem_add')
  for (let i = 1; i <= 4; i += 1) {
    const x = await add.execute({ text: '项目的默认模型是 gpt-' + i, kind: '知识', confidence: 'A' })
    assert.equal(x.ok, true)
  }
  const file = join(r, '记忆库', '记忆.jsonl')
  const before = readFileSync(file, 'utf8').trim().split('\n').map(JSON.parse)
  const hashes = new Map(before.map((x) => [x.id, createHash('sha256').update(JSON.stringify(x)).digest('hex')]))

  const out = await add.execute({ text: '项目的默认模型改成 gpt-9', kind: '知识', confidence: 'B' })
  assert.equal(out.ok, true, '不阻断写入')
  assert.ok(Array.isArray(out.conflicts))
  assert.ok(out.conflicts.length > 0 && out.conflicts.length <= 3, String(out.conflicts.length))
  assert.ok(out.conflicts.every((c) => typeof c.suggestion === 'string' && typeof c.id === 'string'))

  const after = readFileSync(file, 'utf8').trim().split('\n').map(JSON.parse)
  for (const row of after.filter((x) => hashes.has(x.id))) {
    assert.equal(createHash('sha256').update(JSON.stringify(row)).digest('hex'), hashes.get(row.id), '旧卡不能被改：' + row.id)
  }
})

test('mem_conflicts / mem_stats：分组清单与冲突计数', async () => {
  const r = root()
  const cfg = resolveConfig({ root: r })
  const tools = createTools(r, cfg)
  const add = tools.find((t) => t.name === 'mem_add')
  const pairs = [
    ['项目的默认模型是 gpt-6', '知识'],
    ['项目的默认模型改成 gpt-7', '知识'],
    ['喜欢用深色主题', '偏好'],
    ['不喜欢用深色主题', '偏好'],
    ['服务器上可以跑 Docker', '知识'],
    ['服务器上不可以跑 Docker', '知识'],
    ['进度：检索改造中', '进度'],
    ['进度：检索改造完成', '进度'],
  ]
  for (const [text, kind] of pairs) await add.execute({ text, kind, confidence: 'A' })

  const cfTool = tools.find((t) => t.name === 'mem_conflicts')
  const out = await cfTool.execute({ limit: 20 })
  assert.equal(out.ok, true)
  assert.ok(out.total >= 3, String(out.total))
  const cats = out.groups.map((g) => g.category)
  assert.ok(cats.includes('fact_update'))
  assert.ok(cats.includes('preference_change'))
  assert.ok(cats.includes('contradiction'))
  assert.equal(cats.includes('project_progress'), false, '进度推进不进冲突清单')
  assert.match(out.text, /事实更新/)

  const stats = await tools.find((t) => t.name === 'mem_stats').execute({})
  assert.ok(stats.conflicts.total >= 3)
  assert.ok(stats.conflicts.byCategory.fact_update >= 1)
  assert.match(stats.text, /冲突：/)
})
