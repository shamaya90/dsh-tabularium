/**
 * v0.7 客户端：「自动整理」只把提示词填进输入框，不发送。
 * 用 vm + 最小 DOM 替身测 insertIntoComposer（contenteditable / textarea），
 * 再模拟点一次命令，确认走的是 GET /prompt 而不是 POST /tidy。
 * 真实的输入框是宿主的 DOM，这里只能验「找框 + 插字 + 不发送」这条链路。
 */

import test from 'node:test'
import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import vm from 'node:vm'
import { fileURLToPath } from 'node:url'

const src = readFileSync(fileURLToPath(new URL('../client.js', import.meta.url)), 'utf8')

function loadClient({ doc = {}, win = {}, fetchImpl } = {}) {
  let cap = null
  const React = {
    createElement: (...a) => ({ type: a[0], props: a[1], children: a.slice(2) }),
    useState: (v) => [typeof v === 'function' ? v() : v, () => {}],
    useEffect: () => {},
  }
  const ctx = {
    window: { __ModuleLoader__: { load: (m) => { cap = m } }, ...win },
    document: doc,
    console,
    fetch: fetchImpl || (async () => ({ ok: true, json: async () => ({}) })),
  }
  vm.createContext(ctx)
  vm.runInContext(src, ctx)
  if (!cap) throw new Error('没有调用 __ModuleLoader__.load')
  return cap.factory((n) => (n === 'react' ? React : {}))
}

/** 最小 contenteditable 替身 + execCommand：只有 insertText 会把字写进去 */
function editableDom() {
  const editable = { text: '', focused: false, focus() { this.focused = true } }
  const calls = []
  const card = { querySelector: (sel) => (sel === '[contenteditable="true"]' ? editable : null) }
  const doc = {
    querySelector: (sel) => (sel === '[data-composer-card]' ? card : null),
    createRange: () => ({ selectNodeContents() {}, collapse() {} }),
    getSelection: () => ({ removeAllRanges() {}, addRange() {} }),
    execCommand: (cmd, ui, text) => { calls.push([cmd, ui, text]); editable.text += text; return true },
  }
  return { doc, editable, calls, card }
}

test('insertIntoComposer：contenteditable 走 execCommand("insertText")，字真进去了', () => {
  const { doc, editable, calls } = editableDom()
  const mod = loadClient({ doc })
  assert.equal(typeof mod.insertIntoComposer, 'function')
  assert.equal(mod.insertIntoComposer('做一次记忆整理'), true)
  assert.equal(editable.text, '做一次记忆整理')
  assert.equal(editable.focused, true)
  assert.deepEqual(calls, [['insertText', false, '做一次记忆整理']])
})

test('insertIntoComposer：没有 contenteditable 时退回 textarea，按选区插入并派发 input', () => {
  const area = {
    value: '前文', selectionStart: 2, selectionEnd: 2, events: [],
    focus() {},
    dispatchEvent(e) { this.events.push(e) },
  }
  const card = { querySelector: (sel) => (sel === '[contenteditable="true"]' ? null : sel === 'textarea' ? area : null) }
  const doc = {
    querySelector: (sel) => (sel === '[data-composer-card]' ? card : null),
    createEvent: () => ({ type: '', initEvent(t) { this.type = t } }),
  }
  const mod = loadClient({ doc })
  assert.equal(mod.insertIntoComposer('尾巴'), true)
  assert.equal(area.value, '前文尾巴')
  assert.equal(area.selectionStart, 4)
  assert.equal(area.events.length, 1)
  assert.equal(area.events[0].type, 'input')
})

test('insertIntoComposer：找不到输入框返回 false 并 alert', () => {
  const alerts = []
  const mod = loadClient({ doc: { querySelector: () => null }, win: { alert: (m) => alerts.push(m) } })
  assert.equal(mod.insertIntoComposer('x'), false)
  assert.deepEqual(alerts, ['没找到输入框'])
})

test('自动整理：GET /prompt 后只填输入框，不 POST /tidy', async () => {
  const { doc, editable } = editableDom()
  const urls = []
  const fetchImpl = async (url, opt) => {
    urls.push(String((opt && opt.method) || 'GET') + ' ' + String(url))
    return { ok: true, json: async () => ({ ok: true, text: 'TIDY-PROMPT' }) }
  }
  const mod = loadClient({ doc, fetchImpl })
  let contributed = null
  const slots = { inject: (n, fn) => fn(), register: () => {} }
  const commandUi = { register: (c) => { contributed = c; return () => {} } }
  const ctx = {
    get: () => slots,
    effect: (f) => f(),
    inject: (deps, fn) => fn({ get: (n) => (n === 'commandUi' ? commandUi : slots), effect: (f) => f() }),
  }
  mod.apply(ctx)
  assert.ok(contributed, '没有注册「自动整理」命令')
  assert.equal(contributed.ui.kind, 'action')
  await contributed.ui.run({ sessionId: 'session-x' })
  assert.deepEqual(urls, ['GET /api/tabularium/prompt'], '只该取提示词，不该排消息')
  assert.equal(editable.text, 'TIDY-PROMPT')
})
