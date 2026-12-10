/**
 * v0.7 面板接口：GET /quarantine、POST /quarantine/restore（+ GET /prompt 仍在）。
 * 假 webServer + 假 req/res 直接打 registerApi 注册的 handler；假 home 全在 %TEMP%。
 */

import test from 'node:test'
import assert from 'node:assert/strict'
import { existsSync, mkdirSync, statSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'

import { makeApplyFixture } from './fixture-apply.mjs'
import { resolveConfig } from '../lib/config.js'
import { registerApi } from '../lib/ui/api.js'
import { TIDY_PROMPT } from '../lib/command.js'

const created = []
function fixture() {
  const fx = makeApplyFixture()
  created.push(fx)
  return fx
}
test.after(() => created.forEach((fx) => fx.cleanup()))

function boot(fx, autoTidy, services) {
  const cfg = resolveConfig({ root: fx.root, sessionsRoot: fx.sessionsRoot, projcacheRoot: fx.projcacheRoot })
  let reg = null
  const fakeRoot = {
    inject(_deps, fn) {
      fn({
        webServer: { register: (r) => { reg = r; return () => {} } },
        effect: (f) => f(),
      })
    },
  }
  registerApi(fakeRoot, cfg, () => null, autoTidy, () => (services || {}))
  if (!reg) throw new Error('没有注册 /api/tabularium')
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
        try { parsed = JSON.parse(text) } catch { /* 原样返回 */ }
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

/** 手工造一批隔离区（不依赖 apply，省得把引用也改一遍） */
function seedQuarantine(fx) {
  const stamp = '20261209-101010'
  const id = 'session-api-7f7f7f'
  const dir = join(fx.root, '_quarantine', stamp, id)
  mkdirSync(dir, { recursive: true })
  writeFileSync(join(dir, 'session.v4.jsonl.zstd'), 'api-log-bytes', 'utf8')
  writeFileSync(join(dir, id + '.json'), JSON.stringify({ version: 7 }), 'utf8')
  return { stamp, id, dir }
}

test('GET /quarantine：列批次；POST /quarantine/restore：预演 → 还原 → 再还原报错', async () => {
  const fx = fixture()
  const call = boot(fx)
  const { stamp, id, dir } = seedQuarantine(fx)

  const list = await call('GET', '/quarantine')
  assert.equal(list.code, 200)
  assert.equal(list.body.ok, true)
  assert.equal(list.body.totalBatches, 1)
  assert.equal(list.body.batches[0].stamp, stamp)
  assert.equal(list.body.batches[0].sessions[0].id, id)
  assert.equal(list.body.batches[0].sessions[0].files, 2)

  const dry = await call('POST', '/quarantine/restore', { stamp, sessionId: id, confirm: '' })
  assert.equal(dry.code, 200)
  assert.equal(dry.body.ok, true)
  assert.equal(dry.body.dryRun, true)
  assert.ok(existsSync(join(dir, 'session.v4.jsonl.zstd')), '预演不能搬走')

  const run = await call('POST', '/quarantine/restore', { stamp, sessionId: id, confirm: '恢复' })
  assert.equal(run.code, 200)
  assert.equal(run.body.ok, true)
  assert.equal(run.body.dryRun, false)
  // 接口层会补上唯一的工作区 slug，所以落点是 <sessionsRoot>\<slug>\<id>
assert.ok(existsSync(join(fx.sessionsRoot, fx.slug, id, 'session.v4.jsonl.zstd')))
  assert.ok(existsSync(join(fx.projcacheRoot, id + '.json')))
  assert.equal(existsSync(join(fx.root, '_quarantine')), false)

  const again = await call('POST', '/quarantine/restore', { stamp, sessionId: id, confirm: '恢复' })
  assert.equal(again.code, 400)
  assert.equal(again.body.ok, false)
  assert.match(again.body.note, /没有这个会话目录/)

  const badBody = await call('POST', '/quarantine/restore', 'not-json-object')
  assert.equal(badBody.code, 400)
  assert.equal(badBody.body.ok, false)
})

test('POST /archive/settings：认三个自动整理键并夹取范围', async () => {
  const fx = fixture()
  const call = boot(fx)
  const save = await call('POST', '/archive/settings', {
    autoTidyOn: false,
    autoTidyPercent: 0,
    autoTidyCooldownMin: 99999,
  })
  assert.equal(save.code, 200)
  assert.equal(save.body.ok, true)
  assert.equal(save.body.settings.autoTidyOn, false)
  assert.equal(save.body.settings.autoTidyPercent, 1)
  assert.equal(save.body.settings.autoTidyCooldownMin, 1440)

  const get = await call('GET', '/archive')
  assert.equal(get.body.settings.autoTidyOn, false)
  assert.equal(get.body.settings.autoTidyPercent, 1)
  assert.equal(get.body.settings.autoTidyCooldownMin, 1440)
})

test('POST /archive/settings：v0.9 的两个新键也走这个口子，非法 effort 夹回 low', async () => {
  const fx = fixture()
  const call = boot(fx)
  const save = await call('POST', '/archive/settings', {
    autoTidyNewSession: false,
    autoTidyEffort: 'ULTRA',
  })
  assert.equal(save.code, 200)
  assert.equal(save.body.ok, true)
  assert.equal(save.body.settings.autoTidyNewSession, false)
  assert.equal(save.body.settings.autoTidyEffort, 'low')

  const get = await call('GET', '/archive')
  assert.equal(get.body.settings.autoTidyNewSession, false)
  assert.equal(get.body.settings.autoTidyEffort, 'low')
})

test('GET /sessions 与 /archive/plan：认多个保留会话（数组 / 逗号都行）', async () => {
  const fx = fixture()
  const call = boot(fx)

  const list = await call('GET', '/sessions')
  assert.equal(list.code, 200)
  assert.equal(list.body.ok, true)
  assert.equal(list.body.sessions.length, 4)
  assert.ok(list.body.sessions.every((s) => typeof s.shortId === 'string' && typeof s.title === 'string'))

  const plan = await call('GET', '/archive/plan?keepSessionIds=' + fx.ids.main + ',' + fx.ids.child)
  assert.equal(plan.code, 200)
  assert.equal(plan.body.ok, true)
  assert.deepEqual(plan.body.keepSessionIds, [fx.ids.main, fx.ids.child])
  assert.equal(plan.body.plan.counts.keep, 2)

  // v1.0.0：一个保留都不给也能扫（就是全都不保留）
  const none = await call('GET', '/archive/plan?keepSessionIds=')
  assert.equal(none.code, 200)
  assert.equal(none.body.ok, true)
  assert.deepEqual(none.body.keepSessionIds, [])
  assert.equal(none.body.plan.counts.keep, 0)
})

test('POST /archive/settings：keepSessionIds 数组落盘，旧单数键不再写', async () => {
  const fx = fixture()
  const call = boot(fx)
  const save = await call('POST', '/archive/settings', { keepSessionIds: [fx.ids.keep, fx.ids.main] })
  assert.equal(save.code, 200)
  assert.deepEqual(save.body.settings.keepSessionIds, [fx.ids.keep, fx.ids.main])
  assert.equal(save.body.settings.keepSessionId, fx.ids.keep, '派生的主保留会话')

  const bad = await call('POST', '/archive/settings', { keepSessionIds: ['..\\evil'] })
  assert.equal(bad.code, 400)
  assert.equal(bad.body.ok, false)
})

test('GET /models：按优先级探测，source 写清走的哪一条', async () => {
  const fx = fixture()
  const withCatalog = boot(fx, undefined, { modelCatalog: { list: () => [{ provider: 'p', id: 'm' }] } })
  const hit = await withCatalog('GET', '/models')
  assert.equal(hit.code, 200)
  assert.equal(hit.body.ok, true)
  assert.equal(hit.body.source, 'modelCatalog.list')
  assert.equal(hit.body.effortsSource, 'none')
  assert.deepEqual(hit.body.models, [{ provider: 'p', model: 'm', efforts: [] }])

  const empty = boot(fx, undefined, {})
  const none = await empty('GET', '/models')
  assert.equal(none.code, 200)
  assert.deepEqual(none.body, { ok: true, source: 'none', effortsSource: 'none', models: [] })
})

test('GET /search：带 kind / confidence 时只留匹配的命中，并标 filtered', async () => {
  const fx = fixture()
  const call = boot(fx)
  const plain = await call('GET', '/search?q=' + encodeURIComponent('假记忆'))
  assert.equal(plain.code, 200)
  assert.ok((plain.body.hits || []).length >= 1)
  assert.equal(plain.body.filtered, undefined, '没带筛选就不该有 filtered')
  const card = plain.body.hits.find((h) => h.kind === 'memory')
  const matching = await call('GET', '/search?q=假记忆&kind=' + encodeURIComponent(card.kindLabel) + '&confidence=C')
  assert.equal(matching.body.filtered, true)
  assert.deepEqual(matching.body.hits.map((h) => h.id), [card.id])

  const hit = await call('GET', '/search?q=' + encodeURIComponent('假记忆') + '&confidence=C')
  assert.equal(hit.body.filtered, true)
  assert.ok((hit.body.hits || []).length >= 1, 'C 级样本应该留下')

  const miss = await call('GET', '/search?q=' + encodeURIComponent('假记忆') + '&kind=' + encodeURIComponent('事件'))
  assert.equal(miss.body.filtered, true)
  assert.equal((miss.body.hits || []).length, 0, '类型对不上就不该留')
})

test('GET /overview：只读 stat，含 root / 五份文件 / 四个目录，bytes 对得上', async () => {
  const fx = fixture()
  const call = boot(fx)
  const r = await call('GET', '/overview')
  assert.equal(r.code, 200)
  assert.equal(r.body.ok, true)
  assert.equal(r.body.root, fx.root)
  assert.equal(typeof r.body.pluginDir, 'string')
  assert.ok(r.body.pluginDir.length > 3, '要带插件包目录')
  assert.notEqual(r.body.pluginDir, fx.root)

  const byKey = Object.fromEntries(r.body.files.map((f) => [f.key, f]))
  for (const key of ['root', 'memory', 'relation', 'info', 'map', 'index', 'diary', 'summary', 'raw', 'work']) {
    assert.ok(byKey[key], '缺了 ' + key)
  }
  assert.equal(byKey.root.kind, 'dir')
  assert.equal(byKey.memory.kind, 'file')

  const memPath = join(fx.root, '记忆库', '记忆.jsonl')
  assert.equal(byKey.memory.path, memPath)
  assert.equal(byKey.memory.exists, true)
  assert.equal(byKey.memory.bytes, statSync(memPath).size)
  assert.ok(byKey.memory.mtime > 0)

  assert.equal(byKey.relation.exists, true)
  assert.equal(byKey.diary.exists, true)
  assert.equal(byKey.work.exists, false, '没写过就不该有 .work')
})

test('GET /auto-tidy：返回开关 / 阈值 / 冷却和会话占用', async () => {
  const fx = fixture()
  const fake = {
    getStatus: () => ({
      ok: true, on: true, percent: 85, cooldownMin: 180, intervalMs: 60000,
      running: true, lastTickAt: '2026-12-07T00:00:00.000Z', checked: 1, fired: 0,
      errors: 0, lastError: '', file: '整理设置.json',
      sessions: [{ sessionId: 'session-a', shortId: 'session-a', ratio: 0.5, percent: 50 }],
      text: '自动整理：开 ｜ 阈值 85%',
    }),
  }
  const call = boot(fx, fake)
  const res = await call('GET', '/auto-tidy')
  assert.equal(res.code, 200)
  assert.equal(res.body.ok, true)
  assert.equal(res.body.on, true)
  assert.equal(res.body.percent, 85)
  assert.equal(res.body.cooldownMin, 180)
  assert.equal(res.body.sessions[0].percent, 50)
  assert.match(res.body.text, /自动整理/)
})

test('GET /prompt 还在；POST /tidy 保留（没有活 agent 时 400）', async () => {
  const fx = fixture()
  const call = boot(fx)
  const prompt = await call('GET', '/prompt')
  assert.equal(prompt.code, 200)
  assert.equal(prompt.body.ok, true)
  assert.match(prompt.body.text, /记忆整理/)
  // v0.9.2：手动「自动整理」只取提示词，范围开关不能影响它
  assert.equal(prompt.body.text, TIDY_PROMPT)

  const tidy = await call('POST', '/tidy', { sessionId: 'session-x' })
  assert.equal(tidy.code, 400)
  assert.equal(tidy.body.ok, false)
})
