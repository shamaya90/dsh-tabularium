/**
 * v2.4.1 回归：注入预算有两个来源（buildNav 的默认参数 / 配置 DEFAULTS.injectBudget）。
 * 两者一旦不一致，线上会按配置的旧值截断，「他是谁」「待复核」整行被切掉，
 * 而测试只看 buildNav 默认值就抓不到。这里钉住：配置预算必须装得下那两行。
 */

import { test } from 'node:test'
import assert from 'node:assert/strict'
import { mkdtempSync, mkdirSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

import { buildNav } from '../lib/retrieve/inject.js'
import { resolveConfig } from '../lib/config.js'

const created = []
function root() {
  const d = mkdtempSync(join(tmpdir(), 'tabu-v241-budget-'))
  mkdirSync(join(d, '日记', '2026-12'), { recursive: true })
  mkdirSync(join(d, '记忆库'), { recursive: true })
  created.push(d)
  return d
}
test.after(() => created.forEach((d) => { try { rmSync(d, { recursive: true, force: true }) } catch { /* 算了 */ } }))

const INDEX = [
  '# 记忆索引',
  '',
  '| 要查什么 | 去哪 |',
  '|---|---|',
  '| 关于这个人 | 关系.md |',
  '| 机制 / 坑 / 工具 | 01-重要信息.md 第十四节 |',
  '| 某天发生了什么 | 日记/ |',
  '',
].join('\n')

const RELATION = [
  '# 关系',
  '',
  '## 他是谁',
  '',
  '- 大肥鱼，写代码的那个人，习惯凌晨干活',
  '- 报告要短，先给结论再给数据',
  '- 住在杭州，常用 Windows 和 PowerShell，手机是安卓',
  '',
].join('\n')

test('配置里的 injectBudget 装得下「他是谁」这一行', () => {
  const d = root()
  writeFileSync(join(d, '记忆索引.md'), INDEX, 'utf8')
  writeFileSync(join(d, '关系.md'), RELATION, 'utf8')
  writeFileSync(join(d, '日记', '2026-12', '2026-12-10.md'), '# 2026-12-10\n\n十号正文\n', 'utf8')

  const cfg = resolveConfig({})
  const nav = buildNav(d, cfg.injectBudget)
  assert.ok(nav.text.includes('· 他是谁：'), '按配置预算注入时「他是谁」被截掉了：\n' + nav.text)
  assert.ok(nav.chars <= cfg.injectBudget, '实际 ' + nav.chars + ' / ' + cfg.injectBudget)
})

test('配置默认预算足够装五块内容（≥520）', () => {
  const cfg = resolveConfig({})
  assert.ok(cfg.injectBudget >= 520, '配置预算 ' + cfg.injectBudget + ' 太小')
})
