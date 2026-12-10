import test from 'node:test'
import assert from 'node:assert/strict'
import { readFileSync, readdirSync, statSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'

import { makeFixture } from './fixture.mjs'
import { readJsonl } from '../lib/core/files.js'
import { addRecord, verifyRecord, supersedeRecord, forgetRecord, restoreRecord, readForWrite, writeGate, idOf } from '../lib/govern/write.js'

const fx = makeFixture()
test.after(() => fx.cleanup())

const file = () => join(fx.root, '记忆库', '记忆.jsonl')
const rows = () => readJsonl(file()).rows
const countBak = () => readdirSync(join(fx.root, '记忆库')).filter((n) => n.startsWith('记忆.jsonl.bak-')).length
// 通用夹具含一条坏行供读取测试使用。写入用例从可写的记忆库开始。
writeFileSync(file(), rows().map((row) => JSON.stringify(row)).join('\n') + '\n', 'utf8')

test('写入闸门保留包含坏行的原始记忆库', (t) => {
  const isolated = makeFixture()
  t.after(() => isolated.cleanup())
  const path = join(isolated.root, '记忆库', '记忆.jsonl')
  const original = readFileSync(path, 'utf8')
  writeFileSync(path, original, 'utf8')
  assert.throws(() => writeGate(isolated.root, (rows) => ({ rows })), /1 行无法解析/)
  assert.equal(readFileSync(path, 'utf8'), original)
})

test('add：写入一行，id = sha1(text) 前 6 位', () => {
  const text = '测试：他喜欢在夜里写代码'
  const r = addRecord(fx.root, { text, kind: '偏好', confidence: 'B', source: 'test' })
  assert.equal(r.ok, true)
  assert.equal(r.id, idOf(text))
  const rec = rows().find((x) => x.id === r.id)
  assert.equal(rec.kind, '偏好')
  assert.equal(rec.confidence, 'B')
  assert.equal(rec.status, 'active')
  assert.equal(rec.verified_at, null)
})

test('add：同文本不重复写', () => {
  const text = '测试：同一条重复写'
  const a = addRecord(fx.root, { text, kind: '知识', confidence: 'A' })
  const before = rows().length
  const b = addRecord(fx.root, { text, kind: '知识', confidence: 'A' })
  assert.equal(a.id, b.id)
  assert.equal(rows().length, before)
  assert.match(b.note, /已存在/)
})

test('verify：C 升 A 没有 by_user 被拒', () => {
  const text = '测试：这是推测的一条'
  const r = addRecord(fx.root, { text, kind: '知识', confidence: 'C' })
  const bad = verifyRecord(fx.root, { key: r.id, to: 'A', byUser: false })
  assert.equal(bad.ok, false)
  assert.match(bad.note, /by_user/)
  assert.equal(rows().find((x) => x.id === r.id).confidence, 'C')
  const good = verifyRecord(fx.root, { key: r.id, to: 'A', byUser: true })
  assert.equal(good.ok, true)
  const rec = rows().find((x) => x.id === r.id)
  assert.equal(rec.confidence, 'A')
  assert.ok(rec.verified_at > 0)
})

test('supersede：旧的标 superseded，active 列表看不到', () => {
  const a = addRecord(fx.root, { text: '测试旧：他在学 Python', kind: '进度', confidence: 'B' })
  const b = addRecord(fx.root, { text: '测试新：他开始学 AI 应用', kind: '进度', confidence: 'A' })
  const r = supersedeRecord(fx.root, { old: a.id, new: b.id })
  assert.equal(r.ok, true)
  const old = rows().find((x) => x.id === a.id)
  assert.equal(old.status, 'superseded')
  assert.equal(old.superseded_by, b.id)
  assert.ok(String(old.text).includes('测试旧'), '正文要保留')
  const active = rows().filter((x) => (x.status ?? 'active') === 'active')
  assert.equal(active.find((x) => x.id === a.id), undefined)
  assert.ok(active.find((x) => x.id === b.id))
})

test('forget：只改状态，行还在', () => {
  const r = addRecord(fx.root, { text: '测试：这条要被忘掉', kind: '知识', confidence: 'B' })
  const before = rows().length
  const f = forgetRecord(fx.root, { key: r.id })
  assert.equal(f.ok, true)
  assert.equal(rows().length, before)
  assert.equal(rows().find((x) => x.id === r.id).status, 'forgotten')
})

test('备份：每次写都留一份，最多 10 份', () => {
  for (let i = 0; i < 13; i++) {
    addRecord(fx.root, { text: '测试：备份轮 ' + i, kind: '知识', confidence: 'B' })
  }
  const n = countBak()
  assert.ok(n <= 10, '备份份数应 ≤10，实际 ' + n)
  assert.ok(n > 0)
})

test('原子写：文件无 BOM、末尾有换行', () => {
  const buf = readFileSync(file())
  assert.notEqual(buf[0], 0xef, '不能有 UTF-8 BOM')
  const text = buf.toString('utf8')
  assert.ok(text.endsWith('\n'))
  assert.ok(!text.startsWith('\uFEFF'))
})

test('mtime 变了就拒写', () => {
  const snap = readForWrite(fx.root)
  // 外部模拟另一个进程改了文件
  writeFileSync(snap.file, readFileSync(snap.file, 'utf8') + JSON.stringify({ id: 'zzz999', text: '外部写入', kind: '知识', confidence: 'C', status: 'active' }) + '\n', 'utf8')
  assert.throws(() => {
    writeGate(fx.root, (list) => ({ rows: list }), { expectedMtimeMs: snap.mtimeMs })
  }, /刚被别处改过/)
})

test('restore：遗忘后能恢复成 active，清晰度回到 0.6', () => {
  const text = '测试：可以被恢复的一条'
  const r = addRecord(fx.root, { text, kind: '知识', confidence: 'A' })
  const f = forgetRecord(fx.root, { key: r.id })
  assert.equal(f.ok, true)
  assert.equal(rows().find((x) => x.id === r.id).status, 'forgotten')
  const back = restoreRecord(fx.root, { key: r.id })
  assert.equal(back.ok, true)
  const rec = rows().find((x) => x.id === r.id)
  assert.equal(rec.status, 'active')
  assert.ok(rec.clarity <= 0.61 && rec.clarity > 0.5)
})

test('restore：对 active 记录会拒绝', () => {
  const r = addRecord(fx.root, { text: '测试：本来就是 active 的', kind: '知识', confidence: 'B' })
  const bad = restoreRecord(fx.root, { key: r.id })
  assert.equal(bad.ok, false)
  assert.match(bad.note, /本来就是 active/)
})
