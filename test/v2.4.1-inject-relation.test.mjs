/**
 * v2.4.1：注入加「· 他是谁：」——关系.md 的「## 他是谁」头 3 条。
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
  const d = mkdtempSync(join(tmpdir(), 'tabu-v241-relation-'))
  mkdirSync(join(d, '日记', '2026-12'), { recursive: true })
  mkdirSync(join(d, '记忆库'), { recursive: true })
  created.push(d)
  return d
}
test.after(() => created.forEach((d) => { try { rmSync(d, { recursive: true, force: true }) } catch { /* 算了 */ } }))

const BT = String.fromCharCode(96)

const RELATION = [
  '# 关系',
  '',
  '## 他是谁',
  '',
  '这一节先有一句说明，不是列表项。',
  '',
  '- **大肥鱼**，写代码的那个人，习惯凌晨干活',
  '- 报告要短，先给结论再给数据',
  '- 住在杭州，常用 Windows 和 ' + BT + 'PowerShell' + BT + '，手机是安卓',
  '',
  '## 他在学的',
  '',
  '- 这条不该进注入',
  '',
].join('\n')

function putDiary(d, date, body) {
  writeFileSync(join(d, '日记', '2026-12', date + '.md'), '# ' + date + '\n\n' + body + '\n', 'utf8')
}

test('有「## 他是谁」：三条并成一行，总字数 ≤ 560，这行 ≤ 120', () => {
  const d = root()
  putDiary(d, '2026-12-10', '十号的正文：随便写点什么')
  writeFileSync(join(d, '关系.md'), RELATION, 'utf8')

  const nav = buildNav(d)
  assert.ok(nav.chars <= 560, '实际 ' + nav.chars)
  const line = nav.text.split('\n').find((l) => l.startsWith('· 他是谁：'))
  assert.ok(line, nav.text)

  const items = line.slice('· 他是谁：'.length).split('；')
  assert.equal(items.length, 3, line)
  assert.ok(items[0].includes('大肥鱼'), line)
  assert.equal(items[0].includes('**'), false, 'markdown 记号要去掉：' + items[0])
  assert.equal(items[2].includes(BT), false, '反引号要去掉：' + items[2])
  assert.ok(line.length <= 120, '这行不超过 120 字：' + line.length)
  for (const it of items) assert.ok(it.length <= 26, '每条截到 26 字：' + it)
  // 别的节不混进来
  assert.equal(nav.text.includes('这条不该进注入'), false)
  // 一行两件事都在：日记也还在
  assert.ok(nav.text.includes('· 最近日记：2026-12-10'))
})

test('没有「## 他是谁」：整行不出现，也不抛错', () => {
  const d = root()
  putDiary(d, '2026-12-10', '十号的正文')
  writeFileSync(join(d, '关系.md'), '# 关系\n\n## 现在怎样\n\n- 某条关系\n', 'utf8')

  let nav = null
  assert.doesNotThrow(() => { nav = buildNav(d) })
  assert.equal(nav.text.includes('· 他是谁：'), false)

  // 关系.md 不存在：同样不抛、不出这行
  rmSync(join(d, '关系.md'))
  assert.doesNotThrow(() => { nav = buildNav(d) })
  assert.equal(nav.text.includes('· 他是谁：'), false)
})
