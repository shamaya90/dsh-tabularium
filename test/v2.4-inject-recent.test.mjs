/**
 * v2.4.0：注入加长到 400 字，列最近三天日记（v2.4.1 起默认 560）。
 * 全部在 %TEMP% 的临时记忆根里跑。
 */

import { test } from 'node:test'
import assert from 'node:assert/strict'
import { mkdtempSync, mkdirSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

import { buildNav } from '../lib/retrieve/inject.js'

const created = []
function root() {
  const d = mkdtempSync(join(tmpdir(), 'tabu-v24-inject-'))
  mkdirSync(join(d, '日记', '2026-12'), { recursive: true })
  created.push(d)
  return d
}
test.after(() => created.forEach((d) => { try { rmSync(d, { recursive: true, force: true }) } catch { /* 算了 */ } }))

function putDiary(d, date, body) {
  writeFileSync(join(d, '日记', '2026-12', date + '.md'), '# ' + date + '\n\n' + body + '\n', 'utf8')
}

test('三篇日记：三个日期都在，续行用全角空格缩进，默认预算 ≤ 560', () => {
  const d = root()
  putDiary(d, '2026-12-08', '八号的正文：写了点东西')
  putDiary(d, '2026-12-09', '九号的正文：又写了点东西')
  putDiary(d, '2026-12-10', '十号的正文：最近一篇')

  const nav = buildNav(d)
  assert.ok(nav.chars <= 560, '实际 ' + nav.chars)
  for (const date of ['2026-12-10', '2026-12-09', '2026-12-08']) {
    assert.ok(nav.text.includes(date), '缺日期 ' + date)
  }
  const lines = nav.text.split('\n').filter((l) => l.includes('最近日记') || l.startsWith('　'))
  assert.equal(lines.length, 3, lines.join(' | '))
  assert.ok(lines[0].startsWith('· 最近日记：2026-12-10'), lines[0])
  assert.ok(lines[1].startsWith('　2026-12-09'), JSON.stringify(lines[1]))
  assert.ok(lines[2].startsWith('　2026-12-08'), JSON.stringify(lines[2]))
  // 新的在前
  assert.ok(nav.text.indexOf('2026-12-10') < nav.text.indexOf('2026-12-09'))
  assert.equal(nav.text.includes('原文'), false)
})

test('只有一篇：输出跟旧格式完全一致（首行「· 最近日记：日期 — 首行」）', () => {
  const d = root()
  putDiary(d, '2026-12-10', '单篇的正文，第一句')

  const nav = buildNav(d)
  const lines = nav.text.split('\n')
  const diaryLine = lines.find((l) => l.startsWith('· 最近日记：'))
  assert.equal(diaryLine, '· 最近日记：2026-12-10 — 单篇的正文，第一句')
  assert.equal(lines.some((l) => l.startsWith('　')), false, '单篇时不该有续行')
  assert.equal(nav.text.split('\n').length, 3, '导航 + 日记 + 细节提示')
  assert.equal(nav.truncated, false)
})

test('显式传 budget：照旧按预算截断', () => {
  const d = root()
  putDiary(d, '2026-12-10', '一篇够长的正文，用来撞预算')
  const tight = buildNav(d, 60)
  assert.ok(tight.chars <= 60, '实际 ' + tight.chars)
  assert.equal(tight.truncated, true)
  assert.ok(tight.text.includes('（已截断）'))
  assert.match(tight.text, /mem_search 或 mem_list/)
})
