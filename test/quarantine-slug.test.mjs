import { test } from 'node:test'
import assert from 'node:assert/strict'
import { mkdtempSync, mkdirSync, writeFileSync, existsSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { restoreQuarantine, pickSlug } from '../lib/archive/quarantine.js'

function fixture() {
  const base = mkdtempSync(join(tmpdir(), 'tabu-slug-'))
  const root = join(base, 'memory')
  const home = join(base, 'home')
  const slug = '--C-fake-ws--'
  const sessionsRoot = join(home, 'sessions')
  const projcacheRoot = join(home, 'storages', 'session_projcache', 'sessions')
  const id = 'session-slug-1a2b3c'
  const batch = '20261206-201500'
  mkdirSync(join(sessionsRoot, slug), { recursive: true })
  mkdirSync(projcacheRoot, { recursive: true })
  const qdir = join(root, '_quarantine', batch, id)
  mkdirSync(qdir, { recursive: true })
  writeFileSync(join(qdir, 'session.v4.jsonl.zstd'), 'log-bytes')
  writeFileSync(join(qdir, id + '.json'), '{"x":1}')
  return { base, root, sessionsRoot, projcacheRoot, slug, id, batch }
}

const cfg = (f) => ({ sessionsRoot: f.sessionsRoot, projcacheRoot: f.projcacheRoot })

test('pickSlug：只有一个工作区目录时返回它', () => {
  const f = fixture()
  assert.equal(pickSlug(f.sessionsRoot), f.slug)
  rmSync(f.base, { recursive: true, force: true })
})

test('显式给 slug：落到工作区目录下，DSH 才扫得到', () => {
  const f = fixture()
  const r = restoreQuarantine(f.root, cfg(f), { stamp: f.batch, sessionId: f.id, confirm: '恢复', slug: f.slug })
  assert.equal(r.ok, true, r.note)
  assert.equal(existsSync(join(f.sessionsRoot, f.slug, f.id, 'session.v4.jsonl.zstd')), true)
  assert.equal(existsSync(join(f.sessionsRoot, f.id)), false)
  assert.equal(existsSync(join(f.projcacheRoot, f.id + '.json')), true)
  rmSync(f.base, { recursive: true, force: true })
})

test('有两个工作区目录时不猜，仍放 sessionsRoot 下', () => {
  const f = fixture()
  mkdirSync(join(f.sessionsRoot, '--other-ws--'))
  assert.equal(pickSlug(f.sessionsRoot), '')
  const r = restoreQuarantine(f.root, cfg(f), { stamp: f.batch, sessionId: f.id, confirm: '恢复' })
  assert.equal(r.ok, true, r.note)
  assert.equal(existsSync(join(f.sessionsRoot, f.id)), true)
  rmSync(f.base, { recursive: true, force: true })
})