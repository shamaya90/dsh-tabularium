#!/usr/bin/env node
/**
 * v1.1 场景验证：只碰 tmpdir，绝不碰真实记忆根。
 *
 * 用法：node scripts/scenarios.mjs
 * 七组：整理 / 恢复 / 手动删除 / 并发写入与锁 / 崩溃注入 → recover / 自动隔离 / 检索质量。
 * 子进程模式由本文件自己复用（--child-write / --child-lock / --child-crash）。
 */

import { existsSync, mkdirSync, readFileSync, readdirSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { spawnSync } from 'node:child_process'
import { fileURLToPath } from 'node:url'

import { makeApplyFixture, KEEP, MAIN, CHILD, EMPTY, SLUG } from '../test/fixture-apply.mjs'
import { resolveConfig } from '../lib/config.js'
import { archivePlan, listSessions } from '../lib/archive/plan.js'
import { archiveSession } from '../lib/archive/archive.js'
import { applyArchive } from '../lib/archive/apply.js'
import { listQuarantine, restoreQuarantine } from '../lib/archive/quarantine.js'
import { pendingJournals, recoverJournal, hashPath } from '../lib/archive/journal.js'
import { acquireLock } from '../lib/core/lock.js'
import { addRecord, forgetRecord, supersedeRecord } from '../lib/govern/write.js'
import { search } from '../lib/retrieve/search.js'
import { createTools } from '../lib/index.js'
import { saveSettings } from '../lib/archive/settings.js'

const SELF = fileURLToPath(import.meta.url)
const mode = process.argv[2] || ''

// ── 子进程模式 ────────────────────────────────────────

if (mode === '--child-write') {
  const [root, tag, n] = process.argv.slice(3)
  for (let i = 0; i < Number(n || 50); i += 1) {
    const r = addRecord(root, { text: 'conc-' + tag + '-' + i, kind: '知识', confidence: 'B' })
    if (!r.ok) { console.error(r.note); process.exit(2) }
  }
  process.exit(0)
}

if (mode === '--child-lock') {
  try {
    const lock = acquireLock(process.argv[3], { purpose: 'child', ttlMs: 5000, heartbeatMs: 0 })
    console.log('GOT')
    lock.release()
  } catch (e) {
    console.log('LOCKED:' + e.message)
  }
  process.exit(0)
}

if (mode === '--child-crash') {
  const cfgJson = JSON.parse(process.argv[3])
  const cfg = resolveConfig({ root: cfgJson.root, sessionsRoot: cfgJson.sessionsRoot, projcacheRoot: cfgJson.projcacheRoot })
  applyArchive({
    root: cfgJson.root,
    cfg,
    sessionsRoot: cfgJson.sessionsRoot,
    projcacheRoot: cfgJson.projcacheRoot,
    keepSessionIds: cfgJson.keepSessionIds,
    sessionIds: cfgJson.sessionIds,
    confirm: '删除',
  })
  process.exit(0)
}

// ── 主流程 ────────────────────────────────────────────

let pass = 0
let fail = 0
function check(ok, label, detail = '') {
  if (ok) { pass += 1; console.log('  PASS ' + label) } else { fail += 1; console.log('  FAIL ' + label + (detail ? ' — ' + detail : '')) }
}

function tmpRoot(prefix) {
  const d = join(tmpdir(), prefix + '-' + Math.random().toString(36).slice(2, 10))
  mkdirSync(d, { recursive: true })
  return d
}

function cfgOf(fx) {
  return resolveConfig({ root: fx.root, sessionsRoot: fx.sessionsRoot, projcacheRoot: fx.projcacheRoot })
}

const fixtures = []
function fixture() {
  const fx = makeApplyFixture()
  fixtures.push(fx.base)
  return fx
}

console.log('=== Scenario 1: 整理（plan → archive_session → apply 预演 → apply 真执行） ===')
{
  const fx = fixture()
  const cfg = cfgOf(fx)
  const plan = archivePlan(fx.root, cfg, { sessionsRoot: fx.sessionsRoot, keepSessionIds: [KEEP] })
  check(plan.plan.counts.total >= 3, 'plan 扫到 3 个以上会话', String(plan.plan.counts.total))

  const ar = archiveSession(fx.root, cfg, { sessionId: MAIN, confirm: true })
  check(ar.ok === true, 'archive_session 成功', ar.note)
  check(existsSync(ar.files[0].path), '归档产物落盘', ar.files[0].path)

  const dry = applyArchive({ root: fx.root, cfg, sessionsRoot: fx.sessionsRoot, projcacheRoot: fx.projcacheRoot, keepSessionIds: [KEEP], sessionIds: [MAIN, CHILD], confirm: '' })
  check(dry.ok === true && dry.dryRun === true, 'apply 预演 ok', dry.note && dry.note.slice(0, 120))

  const run = applyArchive({ root: fx.root, cfg, sessionsRoot: fx.sessionsRoot, projcacheRoot: fx.projcacheRoot, keepSessionIds: [KEEP], sessionIds: [MAIN, CHILD], confirm: '删除' })
  check(run.ok === true, 'apply 真执行 ok', run.note && run.note.slice(0, 160))
  check(existsSync(fx.sessionDir(MAIN)) === false, '主会话目录已离开 sessionsRoot')
  const qDir = join(fx.root, '_quarantine', run.quarantineDir.split(/[\\/]/).pop(), MAIN)
  check(existsSync(qDir) === true, '隔离区里有主会话目录', qDir)
  const ws = readFileSync(fx.paths.workspace, 'utf8')
  check(ws.includes(MAIN) === false, 'workspace.json 里主会话引用已移除')
  const storages = readdirSync(join(fx.home, 'storages'))
  check(storages.some((n) => n.startsWith('workspace.json.bak-delete-')), 'workspace.json 备份存在', storages.join(','))
  check(pendingJournals(fx.root).length === 0, 'apply 后没有未完成 journal')
}

console.log('=== Scenario 2: 恢复（mem_quarantine_restore 预演 + 执行） ===')
{
  const fx = fixture()
  const cfg = cfgOf(fx)
  applyArchive({ root: fx.root, cfg, sessionsRoot: fx.sessionsRoot, projcacheRoot: fx.projcacheRoot, keepSessionIds: [KEEP], sessionIds: [MAIN], confirm: '删除' })
  const batches = listQuarantine(fx.root)
  check(batches.length === 1, '隔离区有 1 个批次', String(batches.length))
  const stamp = batches[0] && batches[0].stamp
  const dry = restoreQuarantine(fx.root, cfg, { stamp, sessionId: MAIN, confirm: '', slug: SLUG })
  check(dry.ok === true && dry.dryRun === true, 'restore 预演 ok')
  const run = restoreQuarantine(fx.root, cfg, { stamp, sessionId: MAIN, confirm: '恢复', slug: SLUG })
  check(run.ok === true, 'restore 执行 ok', run.note && run.note.slice(0, 160))
  check(existsSync(fx.sessionDir(MAIN)) === true, '会话目录回原位')
  check(existsSync(fx.projcachePath(MAIN)) === true, 'projcache 回位')
  check(existsSync(join(fx.root, '_quarantine', stamp)) === false, '空批次已清理')
}

console.log('=== Scenario 3: 手动删除（plan 后外部删掉一个会话目录） ===')
{
  const fx = fixture()
  const cfg = cfgOf(fx)
  const plan = archivePlan(fx.root, cfg, { sessionsRoot: fx.sessionsRoot, keepSessionIds: [KEEP] })
  check(plan.plan.sessions.some((s) => s.id === CHILD), 'plan 里有 CHILD')
  rmSync(fx.sessionDir(CHILD), { recursive: true, force: true })
  const run = applyArchive({ root: fx.root, cfg, sessionsRoot: fx.sessionsRoot, projcacheRoot: fx.projcacheRoot, keepSessionIds: [KEEP], sessionIds: [MAIN, CHILD], confirm: '删除' })
  check(run.note.includes('找不到'), 'note 说明缺失', run.note && run.note.slice(0, 160))
  const qRoot = join(fx.root, '_quarantine')
  const moved = existsSync(qRoot) && readdirSync(qRoot).some((stamp) => existsSync(join(qRoot, stamp, MAIN)))
  check(moved === true, '其他会话（MAIN）照常处理')
  check(existsSync(join(qRoot, readdirSync(qRoot)[0] || 'x', CHILD)) === false, '缺失的 CHILD 没被伪造')
}

console.log('=== Scenario 4: 并发写入 + 锁互斥 ===')
{
  const root = tmpRoot('tabu-sc-conc')
  fixtures.push(root)
  mkdirSync(join(root, '记忆库'), { recursive: true })
  const a = spawnSync(process.execPath, [SELF, '--child-write', root, 'A', '50'], { encoding: 'utf8', timeout: 120000 })
  const b = spawnSync(process.execPath, [SELF, '--child-write', root, 'B', '50'], { encoding: 'utf8', timeout: 120000 })
  check(a.status === 0 && b.status === 0, '两个子进程都退出 0', (a.stderr || '') + (b.stderr || ''))
  const rows = readFileSync(join(root, '记忆库', '记忆.jsonl'), 'utf8').trim().split('\n').filter(Boolean).map(JSON.parse)
  check(rows.length === 100, '总条数 100', String(rows.length))
  check(new Set(rows.map((r) => r.id)).size === 100, '没有重复 id')
  check(new Set(rows.map((r) => r.text)).size === 100, '没有丢行')

  const dir = join(root, '记忆库')
  const held = acquireLock(dir, { purpose: 'parent', ttlMs: 5000, heartbeatMs: 0 })
  try {
    const locked = spawnSync(process.execPath, [SELF, '--child-lock', dir], { encoding: 'utf8', timeout: 60000 })
    check(locked.stdout.includes('LOCKED:'), '持锁期间子进程拿不到锁', locked.stdout)
  } finally {
    held.release()
  }
  const free = spawnSync(process.execPath, [SELF, '--child-lock', dir], { encoding: 'utf8', timeout: 60000 })
  check(free.stdout.includes('GOT'), '释放后子进程能拿到锁', free.stdout)
}

console.log('=== Scenario 5: 崩溃注入（第 1 个 move 后 exit 9）→ recover ===')
{
  const fx = fixture()
  const cfg = cfgOf(fx)
  const payload = JSON.stringify({
    root: fx.root, sessionsRoot: fx.sessionsRoot, projcacheRoot: fx.projcacheRoot,
    keepSessionIds: [KEEP], sessionIds: [MAIN, CHILD],
  })
  const crashed = spawnSync(process.execPath, [SELF, '--child-crash', payload], {
    encoding: 'utf8', timeout: 120000, env: { ...process.env, TABU_CRASH_AFTER_MOVES: '1' },
  })
  check(crashed.status === 9, '子进程按预期 exit 9（实际 ' + crashed.status + '）', crashed.stderr)
  const pend = pendingJournals(fx.root)
  check(pend.length === 1, '留下一份未完成 journal', String(pend.length))

  const recovered = recoverJournal(pend[0].path, { confirm: '恢复' })
  check(recovered.ok === true, 'recover 成功', recovered.text && recovered.text.slice(0, 200))
  check(recovered.status === 'committed', 'journal 已 commit')

  const qRoot = join(fx.root, '_quarantine')
  const moved = []
  if (existsSync(qRoot)) {
    for (const stamp of readdirSync(qRoot)) {
      for (const id of readdirSync(join(qRoot, stamp))) moved.push(id)
    }
  }
  for (const id of [MAIN, CHILD]) {
    const inSrc = existsSync(fx.sessionDir(id))
    const inQ = moved.includes(id)
    check((inSrc ? 1 : 0) + (inQ ? 1 : 0) === 1, id + ' 只在源或目标之一（无半份）', 'src=' + inSrc + ' q=' + inQ)
    if (inQ) {
      const h = hashPath(join(qRoot, readdirSync(qRoot)[0], id))
      check(h.startsWith('sha256:'), id + ' 目标完整可哈希')
    }
  }
  check(pendingJournals(fx.root).length === 0, '恢复后没有未完成 journal')
}

console.log('=== Scenario 6: 自动隔离（危险区开关 → 归档 → 进 _quarantine） ===')
{
  const fx = fixture()
  const cfg = cfgOf(fx)
  const saved = saveSettings(fx.root, { keepSessionIds: [KEEP], autoQuarantineArchived: true }, cfg)
  check(saved.ok === true, '设置写入成功')
  const tool = createTools(fx.root, cfg).find((t) => t.name === 'mem_archive_session')
  const r = await tool.execute({ sessionId: MAIN, confirm: true }, {})
  check(r.ok === true, '归档成功', r.note && r.note.slice(0, 160))
  check(r.autoQuarantined === true, 'autoQuarantined = true', r.note)
  check(existsSync(fx.sessionDir(MAIN)) === false, '会话目录已离开 sessionsRoot')
  const qRoot = join(fx.root, '_quarantine')
  const inQ = existsSync(qRoot) && readdirSync(qRoot).some((stamp) => existsSync(join(qRoot, stamp, MAIN)))
  check(inQ === true, '目录进 _quarantine')
  const yuanwen = join(fx.root, '原文')
  check(existsSync(yuanwen) && readdirSync(yuanwen).length > 0, '原文还在')
  check(existsSync(fx.sessionDir(KEEP)) === true, 'keep 里那个没被动')
  check(pendingJournals(fx.root).length === 0, 'journal 已 commit')
}

console.log('=== Scenario 7: 检索质量（20 条卡片，含遗忘 / 覆盖 / 同义） ===')
{
  const root = tmpRoot('tabu-sc-search')
  fixtures.push(root)
  mkdirSync(join(root, '记忆库'), { recursive: true })
  const add = (text, kind, confidence) => {
    const r = addRecord(root, { text, kind, confidence })
    if (!r.ok) throw new Error(r.note)
    return r.id
  }
  const pc = add('电脑每天凌晨自动备份到 D 盘', '知识', 'A')
  const slow = add('机器很慢的时候先看负载', '知识', 'B')
  const err = add('报错日志在 install.log 里', '知识', 'A')
  const code = add('错误码 502 要重启网关', '知识', 'B')
  const path = add('记忆根在 D:/归档/deepseek记忆', '知识', 'A')
  const searchCard = add('检索改成 bigram 切词了', '进度', 'A')
  const tierCard = add('分层：long / short / project', '计划', 'B')
  const recall = add('Recall@5 要到 0.8', '目标', 'A')
  for (let i = 0; i < 9; i += 1) add('填充卡片 ' + i + '：今天没有特别的事', '事件', 'C')
  const staleGone = add('忘掉的事：旧路径在 C 盘', '知识', 'B')
  const staleOld = add('旧事实：日志是明文', '知识', 'B')
  const current = add('现行事实：日志用 zstd 压缩', '知识', 'A')
  forgetRecord(root, { key: staleGone })
  supersedeRecord(root, { old: staleOld, new: current })
  check(true, '造了 20 条卡片（含 2 条过时）')

  const top = (q) => search({ root, q, scope: 'memory', budget: 4000 }).hits
    .filter((h) => h.kind === 'memory').slice(0, 5)
  const idsOf = (q) => top(q).map((h) => h.id)

  check(idsOf('电脑').includes(pc), '中文二字查询「电脑」命中')
  check(idsOf('机器').includes(pc), '同义词「机器」能命中「电脑」那张')
  check(idsOf('报错').includes(err), '「报错」命中错误卡')
  check(idsOf('检索').includes(searchCard), '二字查询「检索」命中')
  check(idsOf('分层').includes(tierCard), '「分层」命中计划卡')
  check(idsOf('Recall').includes(recall), '英文整词 Recall 命中')

  const staleIds = new Set([staleGone, staleOld])
  const queries = ['电脑', '机器', '报错', '日志', '路径', '错误码', '检索', '分层']
  let leaked = 0
  for (const q of queries) if (idsOf(q).some((id) => staleIds.has(id))) leaked += 1
  check(leaked === 0, 'top5 不含遗忘 / 被覆盖的卡片', 'leaked=' + leaked)

  const scored = top('电脑')
  check(scored.length > 0 && scored.every((h) => typeof h.score === 'number' && h.score >= 0 && h.score <= 1), 'hits 带 0–1 的 score')
  check(idsOf('完全不存在的东西').length === 0, '无关查询不硬凑结果')
}

for (const p of fixtures) { try { rmSync(p, { recursive: true, force: true }) } catch { /* 清不掉算了 */ } }

console.log('\n结果：PASS ' + pass + ' / FAIL ' + fail)
process.exit(fail ? 1 : 0)
