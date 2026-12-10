/**
 * v2.0：可选本地向量检索（旁路）。
 * 关着时必须是 1.3 原路；开着才读/建 .work/vectors.json。
 */

import { test } from 'node:test'
import assert from 'node:assert/strict'
import { existsSync, mkdtempSync, mkdirSync, rmSync, utimesSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

import { hashingEmbed, cosine, loadOrBuildIndex, vectorStatus, VECTOR_DIM, embedWithCommand } from '../lib/retrieve/vector.js'
import { search } from '../lib/retrieve/search.js'
import { resolveConfig } from '../lib/config.js'
import { createTools } from '../lib/index.js'
import { loadSettings, saveSettings } from '../lib/archive/settings.js'

const created = []
function root() {
  const d = mkdtempSync(join(tmpdir(), 'tabu-vec-'))
  mkdirSync(join(d, '记忆库'), { recursive: true })
  created.push(d)
  return d
}
test.after(() => created.forEach((d) => { try { rmSync(d, { recursive: true, force: true }) } catch { /* 算了 */ } }))

const NOW = Math.floor(Date.now() / 1000)
function seed(r) {
  const rows = [
    { id: 'a', text: '检索质量通过 bigram 提升', kind: '知识', confidence: 'A', clarity: 1, created_at: NOW, touched_at: NOW, half_life_days: 365, tags: [] },
    { id: 'b', text: '检索质量通过 bigram 提升（旧）', kind: '知识', confidence: 'C', clarity: 0.5, created_at: NOW - 200 * 86400, touched_at: NOW - 200 * 86400, half_life_days: 365, tags: [] },
    { id: 'c', text: '检索质量通过 bigram 提升（中）', kind: '知识', confidence: 'B', clarity: 1, created_at: NOW - 10 * 86400, touched_at: NOW - 10 * 86400, half_life_days: 365, tags: [] },
    { id: 'd', text: '今天下雨了', kind: '事件', confidence: 'A', clarity: 1, created_at: NOW, touched_at: NOW, half_life_days: 365, tags: [] },
    { id: 'e', text: '忘掉的事：检索质量', kind: '知识', confidence: 'A', clarity: 1, created_at: NOW, touched_at: NOW, half_life_days: 365, tags: [], status: 'forgotten' },
  ]
  writeFileSync(join(r, '记忆库', '记忆.jsonl'), rows.map((x) => JSON.stringify(x)).join('\n') + '\n', 'utf8')
}

test('hashing：256 维、确定、L2=1；cosine 自比 1', () => {
  const a = hashingEmbed('记忆库 备份')
  assert.equal(a.length, VECTOR_DIM)
  assert.deepEqual(a, hashingEmbed('记忆库 备份'))
  const norm = Math.sqrt(a.reduce((s, x) => s + x * x, 0))
  assert.ok(Math.abs(norm - 1) < 1e-6, String(norm))
  assert.ok(cosine(a, hashingEmbed('记忆库 备份')) > 0.999)
  assert.ok(Math.abs(cosine(a, hashingEmbed('今天下雨'))) < 0.2)
  assert.equal(cosine(a, hashingEmbed('短')), cosine(a, hashingEmbed('短')))
})

test('索引缓存：第二次命中，mtime 变了重建', () => {
  const r = root()
  seed(r)
  const first = loadOrBuildIndex(r)
  assert.equal(first.rebuilt, true)
  assert.equal(first.index.items.length, 4, '只索引 active')
  assert.equal(vectorStatus(r).exists, true)

  const second = loadOrBuildIndex(r)
  assert.equal(second.rebuilt, false, '同一 mtime 应命中缓存')

  const file = join(r, '记忆库', '记忆.jsonl')
  const later = new Date(Date.now() + 5000)
  utimesSync(file, later, later)
  const third = loadOrBuildIndex(r)
  assert.equal(third.rebuilt, true, 'mtime 变了要重建')
})

test('外部命令失败：自动回退 hashing，并记 fallbacks', () => {
  const r = root()
  seed(r)
  const out = loadOrBuildIndex(r, { embedCmd: 'definitely-no-such-command-xyz' })
  assert.equal(out.index.source, 'hashing')
  assert.ok(out.fallbacks >= 4, String(out.fallbacks))
  assert.equal(vectorStatus(r).fallbacks, out.fallbacks)
  assert.equal(embedWithCommand('definitely-no-such-command-xyz', 'x'), null)
})

test('外部命令成功：source=cmd、向量生效', () => {
  const r = root()
  seed(r)
  const script = join(r, 'embed.cjs')
  writeFileSync(script, 'let s="";process.stdin.on("data",c=>s+=c);process.stdin.on("end",()=>{process.stdout.write(JSON.stringify(new Array(256).fill(1)))})', 'utf8')
  const cmd = '"' + process.execPath + '" "' + script + '"'
  const out = loadOrBuildIndex(r, { embedCmd: cmd })
  assert.equal(out.index.source, 'cmd')
  assert.equal(out.fallbacks, 0)
  const res = search({ root: r, q: '检索', scope: 'memory', vector: true, vectorWeight: 0.25, embedCmd: cmd })
  assert.equal(res.vectorUsed, true)
})

test('外部嵌入部分失败时，索引和查询保持同一来源', () => {
  const r = root()
  seed(r)
  const script = join(r, 'embed.cjs')
  const cmd = '"' + process.execPath + '" "' + script + '"'
  const fakeEmbedder = (reject) => 'const text = require("node:fs").readFileSync(0, "utf8");'
    + 'if (text.includes(' + JSON.stringify(reject) + ')) process.exit(1);'
    + 'process.stdout.write(JSON.stringify(new Array(256).fill(1)));'

  writeFileSync(script, fakeEmbedder('下雨'), 'utf8')
  const { index, fallbacks } = loadOrBuildIndex(r, { embedCmd: cmd })
  assert.equal(fallbacks, 1)
  assert.equal(index.source, 'hashing')
  assert.deepEqual(index.items.find((item) => item.id === 'a').vec, hashingEmbed('检索质量通过 bigram 提升'))
  const opts = { root: r, q: '检索', scope: 'memory' }
  assert.deepEqual(search({ ...opts, vector: true, embedCmd: cmd }), search({ ...opts, vector: true }))

  writeFileSync(script, fakeEmbedder('下雨前'), 'utf8')
  assert.equal(loadOrBuildIndex(r, { embedCmd: cmd, force: true }).index.source, 'cmd')
  const query = { ...opts, q: '下雨前' }
  assert.deepEqual(search({ ...query, vector: true, embedCmd: cmd }), search(query))
})

test('关时：结果与 1.3 快照一致，且不创建向量缓存', () => {
  const r = root()
  seed(r)
  const off = search({ root: r, q: '检索 bigram', scope: 'memory' })
  assert.deepEqual(off.hits.filter((h) => h.kind === 'memory').map((h) => h.id), ['a', 'c', 'b'])
  assert.equal(off.hits.find((h) => h.kind === 'memory').score > 0, true)
  assert.equal(Object.prototype.hasOwnProperty.call(off, 'vectorUsed'), false)
  assert.equal(existsSync(join(r, '.work', 'vectors.json')), false, '关着不碰索引')

  const explicitOff = search({ root: r, q: '检索 bigram', scope: 'memory', vector: false })
  assert.equal(JSON.stringify(explicitOff), JSON.stringify(off), '显式关 = 不传')
})

test('开时：vectorUsed=true，top5 仍不含过时卡', () => {
  const r = root()
  seed(r)
  const res = search({ root: r, q: '检索 bigram', scope: 'memory', vector: true, vectorWeight: 0.25 })
  assert.equal(res.vectorUsed, true)
  const ids = res.hits.filter((h) => h.kind === 'memory').map((h) => h.id)
  assert.equal(ids.includes('e'), false, '遗忘卡不出现')
  assert.ok(ids.includes('a'))
  assert.ok(existsSync(join(r, '.work', 'vectors.json')), '开时建索引')
})

test('设置：vectorSearch 默认关，权重夹在 0–0.5，命令可存', () => {
  const r = root()
  const cfg = resolveConfig({ root: r })
  const st = loadSettings(r, cfg)
  assert.equal(st.vectorSearch, false)
  assert.equal(st.vectorWeight, 0.25)
  assert.equal(st.vectorEmbedCmd, '')
  saveSettings(r, { vectorSearch: true, vectorWeight: 0.9, vectorEmbedCmd: 'my-embed' }, cfg)
  const st2 = loadSettings(r, cfg)
  assert.equal(st2.vectorSearch, true)
  assert.equal(st2.vectorWeight, 0.5, '超范围夹回 0.5')
  assert.equal(st2.vectorEmbedCmd, 'my-embed')
  saveSettings(r, { vectorSearch: false }, cfg)
  assert.equal(loadSettings(r, cfg).vectorSearch, false)
})

test('mem_search：vector 参数覆盖设置，返回 vectorUsed', async () => {
  const r = root()
  seed(r)
  const cfg = resolveConfig({ root: r })
  const tool = createTools(r, cfg).find((t) => t.name === 'mem_search')
  const off = await tool.execute({ q: '检索 bigram' })
  assert.equal(off.vectorUsed, false)
  const on = await tool.execute({ q: '检索 bigram', vector: true })
  assert.equal(on.vectorUsed, true)
  assert.ok(on.hits.filter((h) => h.kind === 'memory').length >= 1)
})
