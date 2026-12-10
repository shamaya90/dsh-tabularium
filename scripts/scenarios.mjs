#!/usr/bin/env node
/**
 * v1.1 场景验证：只碰 tmpdir，绝不碰真实记忆根。
 *
 * 用法：node scripts/scenarios.mjs
 * 十三组：整理 / 恢复 / 手动删除 / 并发写入与锁 / 崩溃注入 → recover / 自动隔离 / 检索质量 / 冲突识别 /
 *         向量旁路 / 面板处理冲突 / 体积触发 / 累计 token 触发 / 选工作区。
 * 子进程模式由本文件自己复用（--child-write / --child-lock / --child-crash）。
 */

import { existsSync, mkdirSync, readFileSync, readdirSync, rmSync, truncateSync, writeFileSync } from 'node:fs'
import { createHash } from 'node:crypto'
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
import { findConflicts } from '../lib/govern/conflict.js'
import { vectorStatus } from '../lib/retrieve/vector.js'
import { registerApi } from '../lib/ui/api.js'
import { createAutoTidyService, MB } from '../lib/auto-tidy.js'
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

function hashJson(obj) {
  return createHash('sha256').update(JSON.stringify(obj)).digest('hex')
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
  // v2.4.0：有内容的会话要先归档，才允许 apply 删除
  check(archiveSession(fx.root, cfg, { sessionId: MAIN, confirm: true }).ok === true, '删之前先归档 MAIN')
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
  // v2.4.0：MAIN 有内容，先归档；CHILD 是子代理，按规矩不归档
  check(archiveSession(fx.root, cfg, { sessionId: MAIN, confirm: true }).ok === true, '删之前先归档 MAIN')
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
  // v2.4.0：子进程里只做 apply，归档件得在这边先备好（CHILD 是子代理，不需要）
  check(archiveSession(fx.root, cfg, { sessionId: MAIN, confirm: true }).ok === true, '崩之前先归档 MAIN')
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

console.log('=== Scenario 8: 冲突识别（12 条卡片：4 对 + 4 条无关） ===')
{
  const root = tmpRoot('tabu-sc-conflict')
  fixtures.push(root)
  mkdirSync(join(root, '记忆库'), { recursive: true })
  const add = (text, kind, confidence = 'A') => {
    const r = addRecord(root, { text, kind, confidence })
    if (!r.ok) throw new Error(r.note)
    return r.id
  }
  const factOld = add('项目的默认模型是 gpt-6', '知识')
  const factNew = add('项目的默认模型改成 gpt-7', '知识')
  const prefOld = add('喜欢用深色主题', '偏好')
  const prefNew = add('不喜欢用深色主题', '偏好')
  const progOld = add('进度：检索改造中', '进度')
  const progNew = add('进度：检索改造完成', '进度')
  const contraA = add('服务器上可以跑 Docker', '知识')
  const contraB = add('服务器上不可以跑 Docker', '知识')
  const unrelated = [
    add('今天下雨了，没出门', '事件'),
    add('冰箱里还有两个鸡蛋', '事件'),
    add('书架的第三层是旧杂志', '知识'),
    add('楼下的咖啡店周一休息', '知识'),
  ]
  check(true, '造了 12 条卡片（4 对 + 4 条无关）')

  const file = join(root, '记忆库', '记忆.jsonl')
  const readRows = () => readFileSync(file, 'utf8').trim().split('\n').filter(Boolean).map(JSON.parse)
  const hashRows = (rows) => new Map(rows.map((r) => [r.id, hashJson(r)]))
  const beforeRows = readRows()
  const beforeHashes = hashRows(beforeRows)

  const pairs = findConflicts(beforeRows)
  const cats = new Set(pairs.filter((x) => x.isConflict).map((x) => x.category))
  check(cats.has('fact_update'), '事实更新被识别')
  check(cats.has('preference_change'), '偏好变化被识别')
  check(cats.has('contradiction'), '矛盾被识别（needs_human）')
  const prog = pairs.find((x) => x.category === 'project_progress')
  check(Boolean(prog) && prog.isConflict === false, '进度推进不算冲突')
  check(pairs.some((x) => x.category === 'contradiction' && x.needs_human === true), '矛盾标 needs_human')
  check(pairs.every((x) => x.similarity >= 0.45 && x.similarity <= 1), '相似度都在 0.45–1')
  for (const id of unrelated) {
    check(pairs.every((x) => x.a.id !== id && x.b.id !== id), '无关卡片不报冲突：' + id.slice(0, 8))
  }

  const cfg = resolveConfig({ root, sessionsRoot: join(root, 'sessions'), projcacheRoot: join(root, 'proj') })
  const addTool = createTools(root, cfg).find((t) => t.name === 'mem_add')
  const draft = await addTool.execute({ text: '项目的默认模型改成 gpt-9', kind: '知识', confidence: 'B' })
  check(draft.ok === true, 'mem_add 照常写入（不阻断）')
  check(Array.isArray(draft.conflicts) && draft.conflicts.length > 0, 'mem_add 返回冲突建议')
  const afterRows = readRows()
  let unchanged = true
  for (const [id, h] of beforeHashes) {
    const row = afterRows.find((x) => x.id === id)
    if (!row || hashJson(row) !== h) { unchanged = false; break }
  }
  check(unchanged, '旧卡一行没改（前后哈希一致）')
  check(afterRows.some((x) => x.id === draft.id), '新卡写进去了')
}

console.log('=== Scenario 9: 向量旁路（关 = 1.3；开 = 不崩、不过时；失败回退） ===')
{
  const root = tmpRoot('tabu-sc-vector')
  fixtures.push(root)
  mkdirSync(join(root, '记忆库'), { recursive: true })
  const add = (text, kind, confidence = 'A') => {
    const r = addRecord(root, { text, kind, confidence })
    if (!r.ok) throw new Error(r.note)
    return r.id
  }
  const rel1 = add('检索质量通过 bigram 提升', '知识')
  const rel2 = add('检索质量要做评测，Recall 和 MRR 都看', '知识')
  const rel3 = add('检索排序用 hybrid，匹配占 0.55', '知识')
  const prog = add('进度：检索改造完成', '进度')
  const pref = add('偏好：报告要短', '偏好')
  const other1 = add('今天下雨了', '事件')
  const other2 = add('冰箱里有两个鸡蛋', '事件')
  const other3 = add('书架的第三层是旧杂志', '知识')
  const other4 = add('楼下的咖啡店周一休息', '知识')
  const other5 = add('插件更新前先备份', '知识')
  const staleGone = add('忘掉的事：旧检索脚本在 C 盘', '知识')
  const staleOld = add('旧事实：检索只能用 includes', '知识')
  forgetRecord(root, { key: staleGone })
  supersedeRecord(root, { old: staleOld, new: rel1 })
  check(true, '造了 12 条卡片（含 2 条过时）')

  const off1 = search({ root, q: '检索', scope: 'memory', budget: 4000 })
  const off2 = search({ root, q: '检索', scope: 'memory', budget: 4000 })
  check(JSON.stringify(off1.hits) === JSON.stringify(off2.hits), '关：两次结果逐字节一致')
  check(off1.vectorUsed === undefined, '关：不带 vectorUsed')
  check(existsSync(join(root, '.work', 'vectors.json')) === false, '关：不建向量缓存')

  const on = search({ root, q: '检索', scope: 'memory', budget: 4000, vector: true, vectorWeight: 0.25 })
  check(on.vectorUsed === true, '开：vectorUsed = true')
  const onIds = on.hits.filter((h) => h.kind === 'memory').slice(0, 5).map((h) => h.id)
  check(onIds.includes(rel1) || onIds.includes(rel2) || onIds.includes(rel3), '开：相关卡仍在 top5')
  check(!onIds.includes(staleGone) && !onIds.includes(staleOld), '开：top5 不含过时卡')
  check(vectorStatus(root).exists === true, '开：建了 .work/vectors.json')

  const fb = search({ root, q: '检索', scope: 'memory', budget: 4000, vector: true, vectorWeight: 0.25, embedCmd: 'definitely-no-such-command-xyz' })
  check(fb.vectorUsed === true, '外部命令失败：仍然返回 vectorUsed')
  const st = vectorStatus(root)
  check(st.source === 'hashing' && st.fallbacks > 0, '外部命令失败：回退 hashing 并记 fallbacks', JSON.stringify(st))
  const fbIds = fb.hits.filter((h) => h.kind === 'memory').slice(0, 5).map((h) => h.id)
  check(!fbIds.includes(staleGone) && !fbIds.includes(staleOld), '失败回退后 top5 仍不含过时卡')
}

console.log('=== Scenario 10: 面板处理冲突（POST /conflicts/resolve） ===')
{
  const root = tmpRoot('tabu-sc-resolve')
  fixtures.push(root)
  mkdirSync(join(root, '记忆库'), { recursive: true })
  const add = (text, kind) => {
    const r = addRecord(root, { text, kind, confidence: 'A' })
    if (!r.ok) throw new Error(r.note)
    return r.id
  }
  const oldId = add('项目的默认模型是 gpt-6', '知识')
  const newId = add('项目的默认模型改成 gpt-7', '知识')
  add('今天下雨了', '事件')
  const file = join(root, '记忆库', '记忆.jsonl')
  const hashOf = () => createHash('sha256').update(readFileSync(file)).digest('hex')

  const cfg = resolveConfig({ root, sessionsRoot: join(root, 'sessions'), projcacheRoot: join(root, 'proj') })
  let reg = null
  registerApi({
    inject(_deps, fn) {
      fn({ webServer: { register: (r) => { reg = r; return () => {} } }, effect: (f) => f() })
    },
  }, cfg, () => null, undefined, () => ({}))
  const callApi = (method, path, body) => new Promise((resolve) => {
    const handlers = {}
    const req = { method, url: '/api/tabularium' + path, on(ev, fn) { handlers[ev] = fn } }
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

  const before = hashOf()
  const res = await callApi('POST', '/conflicts/resolve', { oldId, newId, action: 'supersede' })
  check(res.code === 200 && res.body.ok === true, '接口 supersede 成功', JSON.stringify(res.body))
  check(res.body.category === 'fact_update', '返回 category=fact_update', String(res.body.category))
  const mid = hashOf()
  check(mid !== before, '记忆文件哈希变过（写入了）')
  const rows = readFileSync(file, 'utf8').trim().split('\n').map(JSON.parse)
  const oldRow = rows.find((x) => x.id === oldId)
  check(oldRow.status === 'superseded', '旧卡标 superseded')
  check((oldRow.history || []).some((h) => h.action === 'supersede' && h.to === newId), 'history 有 supersede 记录')

  const def = search({ root, q: '默认模型', scope: 'memory' })
  check(!def.hits.filter((h) => h.kind === 'memory').some((h) => h.id === oldId), '默认搜索看不到旧卡')
  const all = search({ root, q: '默认模型', scope: 'memory', includeClosed: true })
  check(all.hits.filter((h) => h.kind === 'memory').some((h) => h.id === oldId), 'includeClosed 能看到旧卡')

  const list = await callApi('GET', '/conflicts')
  check(list.code === 200 && (list.body.groups || []).length === 0, '处理完 /conflicts 不再返回这一对')
  check(hashOf() === mid, '只读接口不再改文件（哈希稳定）')
}

console.log('=== Scenario 11: 体积触发（占比 10% 但日志 21 MB） ===')
{
  const root = tmpRoot('tabu-sc-volume')
  fixtures.push(root)
  check(root.startsWith(tmpdir()), '根目录在 tmpdir 里（没碰真实记忆根）')
  const sessionsRoot = join(root, 'sessions')
  const projcacheRoot = join(root, 'proj')
  mkdirSync(projcacheRoot, { recursive: true })
  const sid = 'session-vol-scenario'
  const sdir = join(sessionsRoot, 'default-workspace', sid)
  mkdirSync(sdir, { recursive: true })
  const log = join(sdir, 'session.v4.jsonl.zstd')
  writeFileSync(log, '')
  truncateSync(log, 21 * MB)

  const cfg = resolveConfig({ root, sessionsRoot, projcacheRoot })
  const saved = saveSettings(root, {
    sessionsRoot, projcacheRoot,
    autoTidyOn: true, autoTidyPercent: 85, autoTidyCooldownMin: 180,
    autoTidyNewSession: false, autoTidyByVolume: true, autoTidyMinMB: 20, autoTidyMinTurns: 300,
  }, cfg)
  check(saved.ok === true, '设置写入成功')

  let followed = 0
  const agent = {
    status: 'idle',
    session: { id: sid, header: { origin: 'main', cwd: root } },
    model: { current: () => ({ provider: 'p', model: 'm' }) },
    followup: () => { followed += 1 },
  }
  const agents = { list: () => [{ agent }], get: (id) => (id === sid ? agent : null) }
  const svc = createAutoTidyService({ root, cfg, getAgents: () => agents, logPath: join(root, '.work', 'auto-tidy.log') })
  svc.setServices({ tokenMeter: { contextPressure: () => ({ pressureTokens: 1000, contextWindow: 10000 }) } })

  const sum = await svc.tickOnce()
  check(sum.fired === 1, '体积触发：巡检排了提示词', JSON.stringify(sum))
  check(followed === 1, '真的往会话里 followup 了一条')
  const status = svc.getStatus()
  const row = status.sessions.find((x) => x.sessionId === sid)
  check(Boolean(row), '状态里有这个会话')
  check(row.reason === 'volume', 'reason=volume（占比只有 10%）', row.reason)
  check(row.volumeTrigger === true, 'volumeTrigger=true')
  check(row.logBytes >= 20 * MB, 'logBytes ≥ 20 MB', String(row.logBytes))
  check(/按体积触发/.test(status.text), '状态文字说明按体积触发')
}

console.log('=== Scenario 12: 累计 token 触发（5 MB、139 轮、2.1M token） ===')
{
  const root = tmpRoot('tabu-sc-token')
  fixtures.push(root)
  check(root.startsWith(tmpdir()), '根目录在 tmpdir 里（没碰真实记忆根）')
  const sessionsRoot = join(root, 'sessions')
  const projcacheRoot = join(root, 'proj')
  const sid = 'session-token-scenario'
  const sdir = join(sessionsRoot, 'default-workspace', sid)
  mkdirSync(sdir, { recursive: true })
  const log = join(sdir, 'session.v4.jsonl.zstd')
  writeFileSync(log, '')
  truncateSync(log, 5 * MB)
  mkdirSync(projcacheRoot, { recursive: true })
  writeFileSync(join(projcacheRoot, sid + '.json'), JSON.stringify({
    record: {
      rows: {
        tokenUsage: { val: { totals: { uncachedInputTokens: 1759177, outputTokens: 340986, cacheReadTokens: 0, cacheWriteTokens: 0 } } },
        contextBreakdown: { val: { systems: [{ id: 1 }, { id: 2 }, { id: 3 }, { id: 4 }, { id: 5 }, { id: 6 }] } },
      },
    },
  }), 'utf8')

  const cfg = resolveConfig({ root, sessionsRoot, projcacheRoot })
  const baseStg = {
    sessionsRoot, projcacheRoot,
    autoTidyOn: true, autoTidyPercent: 85, autoTidyCooldownMin: 180,
    autoTidyNewSession: false, autoTidyByVolume: true,
    autoTidyMinMB: 8, autoTidyMinTurns: 150, autoTidyMinTotalTokens: 1500000,
  }
  const saved = saveSettings(root, baseStg, cfg)
  check(saved.ok === true, '设置写入成功')

  const makeAgent = () => {
    let followed = 0
    const agent = {
      status: 'idle',
      session: { id: sid, header: { origin: 'main', cwd: root } },
      model: { current: () => ({ provider: 'p', model: 'm' }) },
      followup: () => { followed += 1 },
    }
    return { agent, followed: () => followed }
  }
  const meter = { contextPressure: () => ({ pressureTokens: 2540, contextWindow: 10000 }) }

  const a1 = makeAgent()
  const agents1 = { list: () => [{ agent: a1.agent }], get: (id) => (id === sid ? a1.agent : null) }
  const svc1 = createAutoTidyService({ root, cfg, getAgents: () => agents1, logPath: join(root, '.work', 'auto-tidy.log') })
  svc1.setServices({ tokenMeter: meter })
  const sum1 = await svc1.tickOnce()
  check(sum1.fired === 1, '累计 token 触发：巡检排了提示词', JSON.stringify(sum1))
  const st1 = svc1.getStatus()
  const row1 = st1.sessions.find((x) => x.sessionId === sid)
  check(Boolean(row1), '状态里有这个会话')
  check(row1.reason === 'volume', 'reason=volume（占比只有 25.4%）', row1.reason)
  check(row1.totalTokens === 2100163, 'totalTokens = 2,100,163', String(row1.totalTokens))
  check(row1.compactCount === 6, 'compactCount = 6')
  check(/累计 2\.1M token/.test(row1.volumeWhy), 'volumeWhy 提到累计 token', row1.volumeWhy)
  check(/累计 2\.1M token/.test(st1.text), '状态文字带累计 token')

  // 关掉 token 判据，同时把 MB / 轮数门槛调到肯定够不着：同一会话不再触发
  saveSettings(root, {
    autoTidyMinTotalTokens: 0, autoTidyMinMB: 100, autoTidyMinTurns: 10000,
  }, cfg)
  const a2 = makeAgent()
  const agents2 = { list: () => [{ agent: a2.agent }], get: (id) => (id === sid ? a2.agent : null) }
  const svc2 = createAutoTidyService({ root, cfg, getAgents: () => agents2, logPath: join(root, '.work', 'auto-tidy.log') })
  svc2.setServices({ tokenMeter: meter })
  const sum2 = await svc2.tickOnce()
  check(sum2.fired === 0, '关掉 token 判据后不触发', JSON.stringify(sum2))
  const st2 = svc2.getStatus()
  const row2 = st2.sessions.find((x) => x.sessionId === sid)
  check(row2.reason === 'below-threshold', 'reason=below-threshold', row2.reason)
  check(a2.followed() === 0, '没有往会话里 followup')
}

console.log('=== Scenario 13: 选工作区（cwd = 工作区 path → attach；挂不上也不中断整理） ===')
{
  const root = tmpRoot('tabu-sc-ws')
  fixtures.push(root)
  check(root.startsWith(tmpdir()), '根目录在 tmpdir 里（没碰真实记忆根）')
  const sessionsRoot = join(root, 'sessions')
  const projcacheRoot = join(root, 'proj')
  mkdirSync(sessionsRoot, { recursive: true })
  mkdirSync(projcacheRoot, { recursive: true })
  const cfg = resolveConfig({ root, sessionsRoot, projcacheRoot })

  // 宿主 WorkspaceId(randomUUID()) 的形态
  const WS = '3f1c2b9a-7d4e-4a51-9b0c-2e6f5a7c8d90'
  const WS_OTHER = 'a1b2c3d4-e5f6-4a7b-8c9d-0e1f2a3b4c5d'
  const wsPath = join(root, 'ws-alpha')
  const oldCwd = join(root, 'old-cwd')
  mkdirSync(wsPath, { recursive: true })
  const logPath = join(root, 'auto-tidy.log')

  const save = (patch) => saveSettings(root, {
    sessionsRoot, projcacheRoot,
    autoTidyOn: true, autoTidyPercent: 85, autoTidyCooldownMin: 180,
    autoTidyNewSession: true, autoTidyEffort: 'low',
    ...patch,
  }, cfg)

  /** 到阈值（90%）的旧会话 */
  const makeOld = () => ({
    status: 'idle',
    session: {
      id: 'session-ws-old',
      header: { origin: 'main', cwd: oldCwd },
      projections: {
        faceOf(key) {
          return { getSnapshot: () => (key === 'contextPressure' ? { pressureTokens: 900, contextWindow: 1000 } : undefined) }
        },
      },
    },
    model: { current: () => ({ provider: 'p', model: 'm' }) },
    sent: [],
    followup(msg) { this.sent.push(msg) },
  })

  const makeAgents = (old) => {
    const calls = []
    const children = []
    return {
      calls, children,
      list: () => [old, ...children],
      get: (id) => (id === old.session.id ? old : children.find((c) => c.id === id)),
      async create(opts) {
        calls.push(opts)
        const child = {
          id: opts.sessionId,
          session: { id: opts.sessionId, header: {} },
          sent: [],
          followup(msg) { this.sent.push(msg) },
        }
        children.push(child)
        return { agent: child, dispose: async () => {} }
      },
    }
  }

  // 1) 挂得上：cwd 用工作区 path，attach 收到新会话 id
  {
    const saved = save({ autoTidyWorkspaceId: WS })
    check(saved.ok === true && saved.settings.autoTidyWorkspaceId === WS, '设置里存下工作区 id', saved.note)
    const old = makeOld()
    const agents = makeAgents(old)
    const attached = []
    const ws = {
      id: WS, path: wsPath, title: '工作区甲', sessionIds: [],
      async attachSession(id) { attached.push(id); ws.sessionIds = [id, ...ws.sessionIds] },
    }
    const svc = createAutoTidyService({ root, cfg, getAgents: () => agents, logPath })
    svc.setServices({ workspaces: { list: () => [ws] } })
    const sum = await svc.tickOnce()
    check(sum.fired === 1, '到阈值触发了一次', JSON.stringify(sum))
    check(agents.calls.length === 1 && agents.calls[0].meta.cwd === wsPath,
      'create 的 meta.cwd = 工作区的 path', agents.calls[0] && agents.calls[0].meta.cwd)
    check(attached.length === 1 && attached[0] === agents.calls[0].sessionId,
      'attachSession 收到的是新会话 id', JSON.stringify(attached))
    check(agents.children[0].sent.length === 1, '提示词排进新会话')
    check(old.sent.length === 0, '旧会话一条都不收')
    const st = svc.getStatus()
    check(st.workspaceKnown === true && st.workspacePath === wsPath, '状态里带 workspacePath', String(st.workspacePath))
    check(/整理会话挂到：工作区甲/.test(st.text), '状态文字写清挂到哪个工作区')
    check(/已挂上/.test(readFileSync(logPath, 'utf8')), '日志写「已挂上」')
  }

  // 2) attach 两次都失败：只写日志，整理继续
  {
    save({ autoTidyWorkspaceId: WS })
    const old = makeOld()
    const agents = makeAgents(old)
    let attempts = 0
    const ws = {
      id: WS, path: wsPath, title: '工作区甲',
      async attachSession() { attempts += 1; throw new Error('header 还没落盘') },
    }
    const svc = createAutoTidyService({ root, cfg, getAgents: () => agents, logPath })
    svc.setServices({ workspaces: { list: () => [ws] } })
    const sum = await svc.tickOnce()
    check(sum.fired === 1, 'attach 两次都失败也照常触发整理', JSON.stringify(sum))
    check(attempts === 2, 'attach 试了两次（重试一次）', String(attempts))
    check(agents.children[0].sent.length === 1, '提示词照样排进新会话')
    check(old.sent.length === 0, '旧会话一条都不收')
    const log = readFileSync(logPath, 'utf8')
    check(/挂到工作区/.test(log) && /整理继续/.test(log), '日志写明挂失败但整理继续')
  }

  // 3) 设置里的 id 不在 registry.list() 里：退回旧 cwd，并写清原因
  {
    save({ autoTidyWorkspaceId: WS })
    const old = makeOld()
    const agents = makeAgents(old)
    let otherAttached = 0
    const other = {
      id: WS_OTHER, path: join(root, 'ws-beta'), title: '工作区乙',
      async attachSession() { otherAttached += 1 },
    }
    const svc = createAutoTidyService({ root, cfg, getAgents: () => agents, logPath })
    svc.setServices({ workspaces: { list: () => [other] } })
    const sum = await svc.tickOnce()
    check(sum.fired === 1, '找不到工作区也照常触发', JSON.stringify(sum))
    check(agents.calls[0].meta.cwd === oldCwd, 'cwd 退回沿用旧会话的', agents.calls[0] && agents.calls[0].meta.cwd)
    check(otherAttached === 0, '不会把会话挂到别的工作区', String(otherAttached))
    const log = readFileSync(logPath, 'utf8')
    check(/没有这个 id/.test(log) && /退回沿用旧会话的 cwd/.test(log), '日志写清「registry 里没有这个 id」')
  }

  // 4) 宿主没挂 workspaceRegistry：同样退回旧 cwd，不抛
  {
    save({ autoTidyWorkspaceId: WS })
    const old = makeOld()
    const agents = makeAgents(old)
    const svc = createAutoTidyService({ root, cfg, getAgents: () => agents, logPath })
    const sum = await svc.tickOnce()
    check(sum.fired === 1, '没有 workspaceRegistry 也照常触发', JSON.stringify(sum))
    check(agents.calls[0].meta.cwd === oldCwd, 'cwd 退回沿用旧会话的')
    check(/没挂 workspaceRegistry/.test(readFileSync(logPath, 'utf8')), '日志写清「宿主没挂 workspaceRegistry」')
  }
}

for (const p of fixtures) { try { rmSync(p, { recursive: true, force: true }) } catch { /* 清不掉算了 */ } }

console.log('\n结果：PASS ' + pass + ' / FAIL ' + fail)
process.exit(fail ? 1 : 0)