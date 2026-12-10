/**
 * v2.4.1：注入加「· 待复核：」——记忆库里清晰度最低的一条 active（< 0.5 才给）。
 * 全部在 %TEMP% 的临时记忆根里跑。
 */

import { test } from 'node:test'
import assert from 'node:assert/strict'
import { mkdtempSync, mkdirSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

import { buildNav } from '../lib/retrieve/inject.js'

const created = []
test.after(() => created.forEach((d) => { try { rmSync(d, { recursive: true, force: true }) } catch { /* 算了 */ } }))

const NOW = Math.floor(Date.now() / 1000)

function rec(id, text, clarity, extra = {}) {
  return {
    id, text, kind: '知识', status: 'active', confidence: 'A', clarity,
    created_at: NOW, touched_at: NOW, half_life_days: 365, tags: [], ...extra,
  }
}

function withMemory(rows) {
  const d = mkdtempSync(join(tmpdir(), 'tabu-v241-pending-'))
  mkdirSync(join(d, '记忆库'), { recursive: true })
  writeFileSync(join(d, '记忆库', '记忆.jsonl'), rows.map((x) => JSON.stringify(x)).join('\n') + '\n', 'utf8')
  created.push(d)
  return d
}

test('有 0.4 的记录：输出「· 待复核：」，挑的是最低那条', () => {
  const d = withMemory([
    rec('high', '这条很清楚', 0.9),
    rec('mid', '这条有点糊', 0.4),
    rec('low', '这条最糊：插件配置要备份', 0.2),
  ])
  const nav = buildNav(d)
  assert.ok(nav.chars <= 560, '实际 ' + nav.chars)
  const line = nav.text.split('\n').find((l) => l.startsWith('· 待复核：'))
  assert.ok(line, nav.text)
  assert.ok(line.includes('这条最糊'), line)
  assert.equal(line.includes('这条有点糊'), false, '只给最低的一条')
  assert.match(line, /（清晰度 0\.2/)
})

test('只有清晰度 0.9 的记录：这行不出现', () => {
  const d = withMemory([rec('high', '这条很清楚', 0.9)])
  const nav = buildNav(d)
  assert.equal(nav.text.includes('· 待复核：'), false)
  assert.ok(nav.text.includes('需要细节'))
})

test('0.5 正好不算：低于 0.5 才给', () => {
  // touched_at 放未来 60 秒，有效清晰度就正好是 0.5（不然会被半衰期拖到 0.5 以下）
  const d = withMemory([rec('edge', '正好半清楚', 0.5, { touched_at: NOW + 60 })])
  const nav = buildNav(d)
  assert.equal(nav.text.includes('· 待复核：'), false)
})
