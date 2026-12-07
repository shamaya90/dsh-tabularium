/**
 * v2.0.2：面板配色必须走 DSH 主题变量。
 * 静态扫描 client.js：调色板定义之外不许再有固定颜色字面量。
 */

import { test } from 'node:test'
import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'

const SRC = readFileSync(new URL('../client.js', import.meta.url), 'utf8')

function withoutPalette(src) {
  const start = src.indexOf('const C = {')
  assert.ok(start >= 0, '要有调色板常量 C')
  const end = src.indexOf('\n    }', start) + 6
  return src.slice(0, start) + src.slice(end)
}

test('调色板：用 dsw-alias 变量，且定义里带回退值', () => {
  assert.match(SRC, /var\(--dsw-alias-label-primary/)
  assert.match(SRC, /var\(--dsw-alias-label-secondary/)
  assert.match(SRC, /var\(--dsw-alias-border-l2/)
  assert.match(SRC, /var\(--dsw-alias-state-error-primary/)
  assert.match(SRC, /var\(--dsw-alias-state-success-primary/)
  assert.match(SRC, /color-mix\(in srgb, var\(--dsw-alias-state-success-primary/)
})

test('调色板之外：没有 #hex、rgb/rgba 或 color:inherit', () => {
  const body = withoutPalette(SRC)
  assert.equal((body.match(/#[0-9a-fA-F]{3,8}\b/g) || []).length, 0, '不该有十六进制颜色')
  assert.equal((body.match(/rgba?\(/g) || []).length, 0, '不该有 rgb/rgba 颜色')
  assert.equal((body.match(/color:\s*'inherit'/g) || []).length, 0, '不该再靠 inherit')
  for (const banned of ['#c33', 'rgba(200,80,80', 'rgba(90,160,90', 'rgba(127,127,127']) {
    assert.equal(body.includes(banned), false, '残留：' + banned)
  }
})

test('标题：fontWeight 600/700 的 div 都显式给 color', () => {
  const lines = SRC.split('\n')
  let checked = 0
  for (const line of lines) {
    if (!/fontWeight:\s*(600|700)/.test(line)) continue
    checked += 1
    assert.match(line, /color:/, '标题缺 color：' + line.trim().slice(0, 80))
  }
  assert.ok(checked >= 15, '标题数量看起来不对：' + checked)
})

test('主要文本用 C.text / C.dim / C.faint', () => {
  assert.match(SRC, /color: C\.text/)
  assert.match(SRC, /color: C\.dim/)
  assert.match(SRC, /color: C\.faint/)
})
