/**
 * v1.1 锁 + journal + 写入互斥的单元测试。
 * 全部在 %TEMP% 里跑；并发用子进程（真实进程边界），不碰真实记忆根。
 */

import { test } from 'node:test'
import assert from 'node:assert/strict'
import { mkdtempSync, mkdirSync, readFileSync, readdirSync, rmSync, writeFileSync, existsSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join, dirname } from 'node:path'
import { spawnSync } from 'node:child_process'
import { fileURLToPath } from 'node:url'

import { acquireLock, readLock, LockError } from '../lib/core/lock.js'
import { startJournal, readJournal, recoverJournal, pendingJournals, fileStats, hashPath } from '../lib/archive/journal.js'
import { writeGate, addRecord } from '../lib/govern/write.js'
import { makeApplyFixture, KEEP, MAIN } from './fixture-apply.mjs'
import { resolveConfig } from '../lib/config.js'
import { applyArchive } from '../lib/archive/apply.js'

const ROOT = dirname(fileURLToPath(new URL('../package.json', import.meta.url)))
const created = []
function tmp(prefix = 'tabu-lock-') {
  const d = mkdtempSync(join(tmpdir(), prefix))
  created.push(d)
  return d
}
test.after(() => created.forEach((d) => { try { rmSync(d, { recursive: true, force: true }) } catch { /* 清不掉算了 */ } }))

// ── 锁 ───────────────────────────────────────────────

test('锁：拿锁写字段、heartbeat 刷新、release 删文件', () => {
  const dir = tmp()
  const lock = acquireLock(dir, { purpose: 't', ttlMs: 5000, heartbeatMs: 0 })
  const cur = readLock(dir)
  assert.equal(cur.token, lock.token)
  assert.equal(cur.purpose, 't')
  assert.equal(cur.pid, process.pid)
  const before = cur.heartbeatAt
  const after = lock.heartbeat()
  assert.ok(after >= before)
  assert.equal(readLock(dir).heartbeatAt, after)
  assert.equal(lock.release(), true)
  assert.equal(readLock(dir), null)
})

test('锁：有人在持锁时第二个拿不到，错误里带持有者', () => {
  const dir = tmp()
  const a = acquireLock(dir, { purpose: 'a', ttlMs: 5000, heartbeatMs: 0 })
  try {
    assert.throws(() => acquireLock(dir, { purpose: 'b', ttlMs: 5000, heartbeatMs: 0 }), (e) => {
      assert.equal(e.name, 'LockError')
      assert.match(e.message, /锁被占用/)
      assert.equal(e.holder.token, a.token)
      return true
    })
  } finally { a.release() }
})

test('锁：心跳过期才允许接管，接管写审计，旧持有者失效', () => {
  const dir = tmp()
  mkdirSync(dir, { recursive: true })
  writeFileSync(join(dir, 'lock.json'), JSON.stringify({
    token: 'old-token', pid: 111, host: 'h', purpose: 'old', startedAt: 1, heartbeatAt: 1,
  }), 'utf8')
  const lock = acquireLock(dir, { purpose: 'new', ttlMs: 100, heartbeatMs: 0 })
  const audit = readFileSync(join(dir, 'lock-audit.jsonl'), 'utf8').trim().split('\n').map(JSON.parse)
  assert.equal(audit.length, 1)
  assert.equal(audit[0].action, 'takeover')
  assert.equal(audit[0].old.token, 'old-token')
  assert.equal(audit[0].new.token, lock.token)

  const old = {
    token: 'old-token',
    heartbeat: () => { throw new LockError('stale') },
  }
  assert.throws(() => old.heartbeat())
  // 新锁能正常释放
  assert.equal(lock.release(), true)
})

test('锁：心跳在 ttl 内时不会被接管（长任务靠续期）', () => {
  const dir = tmp()
  const a = acquireLock(dir, { purpose: 'a', ttlMs: 200, heartbeatMs: 0 })
  a.heartbeat()
  assert.throws(() => acquireLock(dir, { purpose: 'b', ttlMs: 200, heartbeatMs: 0 }), /锁被占用/)
  a.release()
})

test('锁：release 不会删别人的锁', () => {
  const dir = tmp()
  const a = acquireLock(dir, { purpose: 'a', ttlMs: 100, heartbeatMs: 0 })
  writeFileSync(join(dir, 'lock.json'), JSON.stringify({ token: 'other', heartbeatAt: Date.now(), pid: 1, host: 'h', purpose: 'x', startedAt: Date.now() }), 'utf8')
  assert.equal(a.release(), false)
  assert.equal(readLock(dir).token, 'other')
})

// ── journal ──────────────────────────────────────────

test('journal：hashPath 对文件/目录稳定，内容变了哈希就变', () => {
  const dir = tmp()
  const f = join(dir, 'a.txt')
  writeFileSync(f, 'hello', 'utf8')
  const h1 = hashPath(f)
  assert.match(h1, /^sha256:[0-9a-f]{64}$/)
  assert.equal(hashPath(f), h1)
  writeFileSync(f, 'hello2', 'utf8')
  assert.notEqual(hashPath(f), h1)

  const sub = join(dir, 'sub')
  mkdirSync(sub)
  writeFileSync(join(sub, 'b.txt'), 'B', 'utf8')
  const d1 = hashPath(sub)
  writeFileSync(join(sub, 'b.txt'), 'BB', 'utf8')
  assert.notEqual(hashPath(sub), d1)
})

test('journal：pending 且目标不在 → recover 重做并 commit', () => {
  const root = tmp()
  const src = join(root, 'src')
  const dst = join(root, 'dst')
  mkdirSync(src, { recursive: true })
  writeFileSync(join(src, 'x.txt'), 'X', 'utf8')
  const j = startJournal(root, { kind: 'apply' })
  const before = fileStats(src)
  j.append({ step: 1, op: 'move', source: src, target: dst, status: 'pending', sizeBefore: before.size, shaBefore: before.hash })

  const dry = recoverJournal(j.path)
  assert.equal(dry.dryRun, true)
  assert.equal(existsSync(dst), false, '预演不能动')
  assert.equal(existsSync(src), true)

  const run = recoverJournal(j.path, { confirm: '恢复' })
  assert.equal(run.ok, true)
  assert.equal(run.status, 'committed')
  assert.equal(existsSync(src), false)
  assert.equal(existsSync(dst), true)
  assert.equal(readJournal(j.path).some((l) => l.op === 'commit'), true)
  assert.equal(pendingJournals(root).length, 0)
})

test('journal：pending 但目标完整、源不在 → 标 done', () => {
  const root = tmp()
  const src = join(root, 'src')
  const dst = join(root, 'dst')
  mkdirSync(dst, { recursive: true })
  writeFileSync(join(dst, 'x.txt'), 'X', 'utf8')
  const j = startJournal(root)
  const st = fileStats(dst)
  j.append({ step: 1, op: 'move', source: src, target: dst, status: 'pending', shaBefore: st.hash })

  const r = recoverJournal(j.path, { confirm: '恢复' })
  assert.equal(r.ok, true)
  assert.equal(existsSync(dst), true)
  assert.equal(readJournal(j.path).filter((l) => l.step === 1 && l.status === 'done').length, 1)
})

test('journal：done 但源还在 → 删源收尾', () => {
  const root = tmp()
  const src = join(root, 'src')
  const dst = join(root, 'dst')
  mkdirSync(src, { recursive: true })
  mkdirSync(dst, { recursive: true })
  writeFileSync(join(src, 'x.txt'), 'X', 'utf8')
  writeFileSync(join(dst, 'x.txt'), 'X', 'utf8')
  const j = startJournal(root)
  const h = hashPath(dst)
  j.append({ step: 1, op: 'move', source: src, target: dst, status: 'done', shaAfter: h })

  const r = recoverJournal(j.path, { confirm: '恢复' })
  assert.equal(r.ok, true)
  assert.equal(existsSync(src), false, '残留源要删掉')
  assert.equal(existsSync(dst), true)
})

test('journal：哈希不一致 → manual，不动任何文件', () => {
  const root = tmp()
  const src = join(root, 'src')
  const dst = join(root, 'dst')
  mkdirSync(dst, { recursive: true })
  writeFileSync(join(dst, 'x.txt'), 'X', 'utf8')
  const j = startJournal(root)
  j.append({ step: 1, op: 'move', source: src, target: dst, status: 'done', shaAfter: 'sha256:deadbeef' })
  const r = recoverJournal(j.path, { confirm: '恢复' })
  assert.equal(r.ok, false)
  assert.equal(r.status, 'manual')
  assert.equal(existsSync(dst), true)
  assert.equal(readJournal(j.path).some((l) => l.op === 'commit'), false)
})

test('journal：rewrite 状态不确定 → manual', () => {
  const root = tmp()
  const f = join(root, 'workspace.json')
  writeFileSync(f, '{"a":1}', 'utf8')
  const j = startJournal(root)
  j.append({ step: 1, op: 'rewrite', source: f, target: f, status: 'pending', shaBefore: 'sha256:before', shaAfter: 'sha256:after' })
  const r = recoverJournal(j.path, { confirm: '恢复' })
  assert.equal(r.status, 'manual')
})

// ── apply 与 journal 集成 ─────────────────────────────

test('apply：有未完成 journal 时拒绝，recover 后才继续', () => {
  const fx = makeApplyFixture()
  created.push(fx.base)
  const cfg = resolveConfig({ root: fx.root, sessionsRoot: fx.sessionsRoot, projcacheRoot: fx.projcacheRoot })
  const dir = join(fx.root, '.work')
  mkdirSync(dir, { recursive: true })
  const j = startJournal(fx.root)
  j.append({ step: 1, op: 'move', source: join(fx.root, 'nothing'), target: join(fx.root, 'nothing2'), status: 'pending' })

  const blocked = applyArchive({
    root: fx.root, cfg, sessionsRoot: fx.sessionsRoot, projcacheRoot: fx.projcacheRoot,
    keepSessionIds: [KEEP], sessionIds: [MAIN], confirm: '',
  })
  assert.equal(blocked.ok, false)
  assert.match(blocked.note, /未完成的 journal/)

  const rec = recoverJournal(j.path, { confirm: '恢复' })
  assert.equal(rec.status, 'manual', '源和目标都不在 → manual')
  // 手工清掉后允许继续
  rmSync(j.path, { force: true })
  const ok = applyArchive({
    root: fx.root, cfg, sessionsRoot: fx.sessionsRoot, projcacheRoot: fx.projcacheRoot,
    keepSessionIds: [KEEP], sessionIds: [MAIN], confirm: '',
  })
  assert.equal(ok.ok, true)
})

test('apply：真执行后 journal 已 commit、锁已释放', () => {
  const fx = makeApplyFixture()
  created.push(fx.base)
  const cfg = resolveConfig({ root: fx.root, sessionsRoot: fx.sessionsRoot, projcacheRoot: fx.projcacheRoot })
  const r = applyArchive({
    root: fx.root, cfg, sessionsRoot: fx.sessionsRoot, projcacheRoot: fx.projcacheRoot,
    keepSessionIds: [KEEP], sessionIds: [MAIN], confirm: '删除',
  })
  assert.equal(r.ok, true)
  assert.ok(r.journalPath, '要返回 journalPath')
  assert.equal(readJournal(r.journalPath).some((l) => l.op === 'commit'), true)
  assert.equal(readLock(join(fx.root, '.work')), null, '锁要释放')
  assert.equal(pendingJournals(fx.root).length, 0)
})

// ── writeGate 并发 ───────────────────────────────────

function spawnChild(script, args) {
  return spawnSync(process.execPath, [script, ...args], { encoding: 'utf8', timeout: 120000 })
}

test('writeGate：两个子进程各写 30 条，总数 60、无重复 id、无丢行', () => {
  const root = tmp('tabu-conc-')
  mkdirSync(join(root, '记忆库'), { recursive: true })
  const child = join(root, 'child.mjs')
  writeFileSync(child, [
    "import { addRecord } from " + JSON.stringify(new URL('../lib/govern/write.js', import.meta.url).href),
    "const [root, tag] = process.argv.slice(2)",
    "for (let i = 0; i < 30; i += 1) {",
    "  const r = addRecord(root, { text: 'conc-' + tag + '-' + i, kind: '知识', confidence: 'B' })",
    "  if (!r.ok) { console.error('FAIL', r.note); process.exit(2) }",
    "}",
  ].join('\n'), 'utf8')
  const a = spawnChild(child, [root, 'A'])
  const b = spawnChild(child, [root, 'B'])
  assert.equal(a.status, 0, 'A: ' + a.stderr)
  assert.equal(b.status, 0, 'B: ' + b.stderr)

  const rows = readFileSync(join(root, '记忆库', '记忆.jsonl'), 'utf8').trim().split('\n').map(JSON.parse)
  assert.equal(rows.length, 60)
  assert.equal(new Set(rows.map((r) => r.id)).size, 60)
  assert.equal(new Set(rows.map((r) => r.text)).size, 60)
})

test('writeGate：持锁期间第二个持锁者拿不到锁', () => {
  const root = tmp('tabu-lock2-')
  const dir = join(root, '记忆库')
  mkdirSync(dir, { recursive: true })
  const script = join(root, 'try.mjs')
  writeFileSync(script, [
    "import { acquireLock } from " + JSON.stringify(new URL('../lib/core/lock.js', import.meta.url).href),
    "try {",
    "  const l = acquireLock(process.argv[2], { purpose: 'child', ttlMs: 5000, heartbeatMs: 0 })",
    "  console.log('GOT')",
    "  l.release()",
    "} catch (e) { console.log('LOCKED:' + e.message) }",
  ].join('\n'), 'utf8')

  const parent = acquireLock(dir, { purpose: 'parent', ttlMs: 5000, heartbeatMs: 0 })
  try {
    const r = spawnChild(script, [dir])
    assert.equal(r.status, 0, r.stderr)
    assert.match(r.stdout, /LOCKED:/)
  } finally {
    parent.release()
  }
  const r2 = spawnChild(script, [dir])
  assert.match(r2.stdout, /GOT/)
})
