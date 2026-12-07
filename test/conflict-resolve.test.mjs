/**
 * v2.0.1：POST /conflicts/resolve —— supersede / keep-both / forget-old。
 * 假 webServer + 假 req/res；数据全在 %TEMP%。
 */

import { test } from 'node:test'
import assert from 'node:assert/strict'
import { existsSync, mkdtempSync, mkdirSync, readFileSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

import { resolveConfig } from '../lib/config.js'
import { registerApi } from '../lib/ui/api.js'
import { addRecord, restoreRecord } from '../lib/govern/write.js'
import { search } from '../lib/retrieve/search.js'

const created = []
function root() {
  const d = mkdtempSync(join(tmpdir(), 'tabu-resolve-'))
  mkdirSync(join(d, '记忆库'), { recursive: true })
  created.push(d)
  return d
}
test.after(() => created.forEach((d) => { try { rmSync(d, { recursive: true, force: true }) } catch { /* 算了 */ } }))

function boot(r) {
  const cfg = resolveConfig({ root: r })
  let reg = null
  const fakeRoot = {
    inject(_deps, fn) {
      fn({ webServer: { register: (x) => { reg = x; return () => {} } }, effect: (f) => f() })
    },
  }
  registerApi(fakeRoot, cfg, () => null, undefined, () => ({}))
  assert.ok(reg, '要注册 /api/tabularium')
  return (method, p, body) => new Promise((resolve) => {
    const handlers = {}
    const req = {
      method,
      url: '/api/tabularium' + p,
      on(ev, fn) { handlers[ev] = fn },
    }
    const res = {
      statusCode: 0,
      headers: {},
      setHeader(k, v) { this.headers[k] = v },
      end(text) {
        let parsed = text
        try { parsed = JSON.parse(text) } catch { /* 原样 */ }
        resolve({ code: this.statusCode, body: parsed })
      },
    }
    reg.handler(req, res)
    setTimeout(() => {
      if (body !== undefined && handlers.data) handlers.data(JSON.stringify(body))
      if (handlers.end) handlers.end()
    }, 0)
  })
}

function seedPair(r) {
  const add = (text, kind) => {
    const x = addRecord(r, { text, kind, confidence: 'A' })
    assert.equal(x.ok, true)
    return x.id
  }
  const oldId = add('项目的默认模型是 gpt-6', '知识')
  const newId = add('项目的默认模型改成 gpt-7', '知识')
  const other = add('今天下雨了', '事件')
  return { oldId, newId, other }
}

function rowsOf(r) {
  return readFileSync(join(r, '记忆库', '记忆.jsonl'), 'utf8').trim().split('\n').map(JSON.parse)
}

test('校验：非法 action / 不存在的 id / 同一条 → 400', async () => {
  const r = root()
  const { oldId, newId } = seedPair(r)
  const call = boot(r)
  const bad1 = await call('POST', '/conflicts/resolve', { oldId, newId, action: 'merge' })
  assert.equal(bad1.code, 400)
  assert.match(bad1.body.note, /action 只能是/)
  const bad2 = await call('POST', '/conflicts/resolve', { oldId: 'nope', newId, action: 'supersede' })
  assert.equal(bad2.code, 400)
  assert.match(bad2.body.note, /不存在/)
  const bad3 = await call('POST', '/conflicts/resolve', { oldId, newId: oldId, action: 'supersede' })
  assert.equal(bad3.code, 400)
  const bad4 = await call('POST', '/conflicts/resolve', { oldId, newId, action: 'supersede' })
  // 上面 bad4 是合法请求，应该成功；这里只确认返回 200
  assert.equal(bad4.code, 200, JSON.stringify(bad4.body))
})

test('supersede：旧卡 superseded、history 追加、新的仍 active；搜索结果跟着变', async () => {
  const r = root()
  const { oldId, newId } = seedPair(r)
  const call = boot(r)
  const res = await call('POST', '/conflicts/resolve', { oldId, newId, action: 'supersede' })
  assert.equal(res.code, 200, JSON.stringify(res.body))
  assert.equal(res.body.ok, true)
  assert.equal(res.body.category, 'fact_update')

  const rows = rowsOf(r)
  const old = rows.find((x) => x.id === oldId)
  const neu = rows.find((x) => x.id === newId)
  assert.equal(old.status, 'superseded')
  assert.equal(old.superseded_by, newId)
  assert.ok(Array.isArray(old.history) && old.history.some((h) => h.action === 'supersede' && h.to === newId))
  assert.equal(neu.status, 'active')

  const def = search({ root: r, q: '默认模型', scope: 'memory' })
  assert.equal(def.hits.filter((h) => h.kind === 'memory').some((h) => h.id === oldId), false, '默认搜索看不到旧卡')
  const all = search({ root: r, q: '默认模型', scope: 'memory', includeClosed: true })
  assert.equal(all.hits.filter((h) => h.kind === 'memory').some((h) => h.id === oldId), true, 'includeClosed 能看到')

  const again = await call('POST', '/conflicts/resolve', { oldId, newId, action: 'supersede' })
  assert.equal(again.code, 400, '旧卡不再 active，要拒')
  assert.match(again.body.note, /已经是 superseded/)

  const list = await call('GET', '/conflicts')
  assert.equal(list.code, 200)
  assert.equal((list.body.groups || []).length, 0, '处理完不再出现')
})

test('keep-both：写忽略文件，后续 /conflicts 跳过这一对', async () => {
  const r = root()
  const { oldId, newId } = seedPair(r)
  const call = boot(r)
  const before = await call('GET', '/conflicts')
  assert.ok(before.body.total >= 1)

  const res = await call('POST', '/conflicts/resolve', { oldId, newId, action: 'keep-both' })
  assert.equal(res.code, 200, JSON.stringify(res.body))
  assert.match(res.body.note, /都保留/)
  const file = join(r, '.work', 'conflict-dismissed.jsonl')
  assert.ok(existsSync(file), '忽略文件要存在')
  const lines = readFileSync(file, 'utf8').trim().split('\n').map(JSON.parse)
  assert.equal(lines.length, 1)
  assert.equal(lines[0].old, oldId)
  assert.equal(lines[0].new, newId)
  assert.ok(lines[0].at)

  const after = await call('GET', '/conflicts')
  const pairStillThere = (after.body.groups || []).some((g) => g.items.some((it) =>
    (it.a.id === oldId && it.b.id === newId) || (it.a.id === newId && it.b.id === oldId)))
  assert.equal(pairStillThere, false, '忽略的对不该再返回')

  // 数据没动
  const rows = rowsOf(r)
  assert.equal(rows.find((x) => x.id === oldId).status, 'active')
  assert.equal(rows.find((x) => x.id === newId).status, 'active')
})

test('forget-old：旧卡 forgotten，可恢复', async () => {
  const r = root()
  const { oldId, newId } = seedPair(r)
  const call = boot(r)
  const res = await call('POST', '/conflicts/resolve', { oldId, newId, action: 'forget-old' })
  assert.equal(res.code, 200, JSON.stringify(res.body))
  assert.equal(res.body.ok, true)
  const old = rowsOf(r).find((x) => x.id === oldId)
  assert.equal(old.status, 'forgotten')
  assert.ok(old.history.some((h) => h.action === 'forget'))

  const back = restoreRecord(r, { key: oldId })
  assert.equal(back.ok, true)
  assert.equal(rowsOf(r).find((x) => x.id === oldId).status, 'active')
})
