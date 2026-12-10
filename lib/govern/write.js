/**
 * 写操作（v0.2）：add / verify / supersede / forget。
 *
 * 每一条写入都走同一个闸门（writeGate）：
 *   1. 路径必须落在记忆根目录内（resolveInside 已在 core/paths 里做过前缀检查）
 *   2. 写前比对 mtime —— 读入之后文件被别人改过就放弃
 *   3. 备份到 记忆.jsonl.bak-<YYYYMMDDHHmmss>，只留最近 10 份
 *   4. 原子写：先写同目录临时文件，再 rename 覆盖
 *   5. 写完回读校验行数，不对就用备份回滚
 *
 * 只碰 记忆.jsonl，不碰关系/日记/索引。
 */

import { closeSync, copyFileSync, existsSync, fsyncSync, openSync, readdirSync, renameSync, rmSync, statSync, writeSync } from 'node:fs'
import { createHash, randomUUID } from 'node:crypto'
import { basename, dirname, join } from 'node:path'
import { acquireLock } from '../core/lock.js'
import { memoryFilePath, normRoot, resolveInside } from '../core/paths.js'
import { readJsonl, stripBom } from '../core/files.js'
import { normalizeRecord, KINDS, CONFIDENCE, KIND_HALF_LIFE, TIERS, KIND_TIER } from '../core/schema.js'

const BACKUP_KEEP = 10

function nowSec() {
  return Date.now() / 1000
}

/** v1.2：追加一条修改历史（不覆盖旧记录；没有 history 的旧记录补成数组） */
function pushHistory(rec, entry) {
  if (!Array.isArray(rec.history)) rec.history = []
  rec.history.push({ at: nowSec(), ...entry })
  rec.updated_at = nowSec()
}

function stamp() {
  const d = new Date()
  const p = (n) => String(n).padStart(2, '0')
  const ms = String(d.getMilliseconds()).padStart(3, '0')
  return d.getFullYear() + p(d.getMonth() + 1) + p(d.getDate()) + p(d.getHours()) + p(d.getMinutes()) + p(d.getSeconds()) + ms
}

/** 记忆文件必须在根目录内；返回绝对路径 */
export function memoryPathOf(root) {
  const abs = memoryFilePath(normRoot(root))
  // resolveInside 已经挡了 ..；这里再确认一次父目录确实在根下
  const file = resolveInside(root, abs.slice(normRoot(root).length).replace(/^[\\/]/, ''))
  return file
}

/** 读入原始行（保留所有字段），同时记下 mtime */
export function readForWrite(root) {
  const file = memoryPathOf(root)
  let stat
  try {
    stat = statSync(file)
  } catch (err) {
    if (err.code !== 'ENOENT') throw err
  }
  const { rows, badLines, missing } = readJsonl(file)
  if (missing && stat) throw new Error('读不出记忆库，本次没写：' + file)
  return { file, rows, badLines, mtimeMs: stat?.mtimeMs ?? 0 }
}

/** 序列化：UTF-8 无 BOM，末尾一个换行 */
function serialize(rows) {
  return rows.map((r) => JSON.stringify(r)).join('\n') + '\n'
}

function pruneBackups(file) {
  const dir = dirname(file)
  const name = basename(file) + '.bak-'
  let list = []
  try {
    list = readdirSync(dir).filter((n) => n.startsWith(name)).sort()
  } catch {
    return []
  }
  const extra = list.slice(0, Math.max(0, list.length - BACKUP_KEEP))
  for (const n of extra) {
    try { rmSync(join(dir, n), { force: true }) } catch {}
  }
  return list.slice(-BACKUP_KEEP)
}

/**
 * 唯一写入口。mutator 收到 rows 副本，返回 { rows, note }。
 * 失败会抛错，调用方转成工具输出。
 */
export function writeGate(root, mutator, { expectDelta = 0, expectedMtimeMs = null, lock = true } = {}) {
  // v1.1：整个"读 → 改 → 写"放在文件锁里；mtime 检查保留，作为绕过锁直接写时的二次校验
  const file = memoryPathOf(root)
  const dir = dirname(file)
  let guard = null
  if (lock) {
    try {
      guard = acquireLock(dir, { purpose: 'write-gate', ttlMs: 15000, heartbeatMs: 5000 })
    } catch (e) {
      throw new Error('记忆文件正在被另一个写入占用，本次没写（' + String(e && e.message ? e.message : e) + '）')
    }
  }
  try {
  const { rows, badLines, mtimeMs } = readForWrite(root)
  if (badLines) {
    throw new Error('记忆库有 ' + badLines + ' 行无法解析，本次没写；请先修复记忆.jsonl')
  }
  const before = rows.length
  const out = mutator(rows.map((r) => ({ ...r })))
  if (out && out.skip) {
    return { file, backupPath: '', before, after: before, skipped: true, note: out.note || '' }
  }
  const next = out && Array.isArray(out.rows) ? out.rows : rows
  if (next.length !== before + expectDelta) {
    throw new Error('内部错误：行数增量和预期不符（' + before + ' → ' + next.length + '，预期 ' + expectDelta + '）')
  }

  // 并发保护：read 之后有人动过文件就不写
  const nowMtime = existsSync(file) ? statSync(file).mtimeMs : 0
  const wantMtime = expectedMtimeMs === null ? mtimeMs : expectedMtimeMs
  if (nowMtime !== wantMtime) {
    throw new Error('记忆文件刚被别处改过（mtime 变了），本次没写，重试一次')
  }

  // 备份
  let backupPath = ''
  if (existsSync(file)) {
    backupPath = file + '.bak-' + stamp()
    copyFileSync(file, backupPath)
    pruneBackups(file)
  }

  // 原子写：唯一临时文件 + fsync + rename
  const tmp = join(dirname(file), '.' + basename(file) + '.tmp-' + process.pid + '-' + randomUUID().slice(0, 8))
  const text = stripBom(serialize(next))
  const fd = openSync(tmp, 'w')
  try {
    writeSync(fd, text, null, 'utf8')
    fsyncSync(fd)
  } finally {
    closeSync(fd)
  }
  renameSync(tmp, file)

  // 回读校验
  const check = readJsonl(file)
  if (check.missing || check.badLines || check.rows.length !== next.length) {
    if (backupPath && existsSync(backupPath)) copyFileSync(backupPath, file)
    throw new Error('写后校验失败（行数 ' + check.rows.length + ' ≠ ' + next.length + '），已回滚')
  }
  return { file, backupPath, before, after: next.length, note: out && out.note ? out.note : '' }
  } finally {
    if (guard) guard.release()
  }
}

/** v1.0.5：id = sha256(text) 前 32 位十六进制（128 bit）。旧数据里的 6 位 id 继续可读。 */
export const ID_HEX_LEN = 32

export function idOf(text) {
  return createHash('sha256').update(String(text), 'utf8').digest('hex').slice(0, ID_HEX_LEN)
}

/** 按 id 或唯一关键词找一条；默认只看 active */
export function findOne(rows, key, { includeClosed = false } = {}) {
  const k = String(key ?? '').trim()
  if (!k) return { error: '要给出 id 或关键词' }
  const pool = includeClosed ? rows : rows.filter((r) => (r.status ?? 'active') === 'active')
  const byId = pool.find((r) => r.id === k)
  if (byId) return { rec: byId }
  const hits = pool.filter((r) => String(r.text ?? '').includes(k) || (Array.isArray(r.tags) && r.tags.includes(k)))
  if (hits.length === 1) return { rec: hits[0] }
  if (hits.length === 0) return { error: '找不到：' + k }
  return { error: '关键词命中 ' + hits.length + ' 条，给更具体的词或直接用 id：' + hits.slice(0, 5).map((r) => r.id).join(' / ') }
}

export function addRecord(root, { text, kind, confidence, source = '', tags = [], pin = false, halfLifeDays = 0, tier = '' }) {
  const body = stripBom(String(text ?? '')).trim()
  if (!body) return { ok: false, id: '', note: '文本为空，没有写入' }
  if (!KINDS.includes(kind)) return { ok: false, id: '', note: '类型只能是：' + KINDS.join(' / ') }
  const conf = String(confidence ?? '').toUpperCase()
  if (!CONFIDENCE.includes(conf)) return { ok: false, id: '', note: '可信度只能是 A / B / C' }

  const wantTier = String(tier ?? '').trim()
  if (wantTier && !TIERS.includes(wantTier)) return { ok: false, id: '', note: 'tier 只能是 long / short / project' }
  const id = idOf(body)
  let existed = false
  let conflict = ''
  let res
  try {
    res = writeGate(root, (rows) => {
      // 内容相同就不重复写（旧 6 位 id 的记录也按文本去重）
      const sameText = rows.find((r) => String(r.text ?? '') === body)
      if (sameText) {
        existed = true
        return { rows, skip: true, note: '已存在同内容' }
      }
      const dup = rows.find((r) => r.id === id)
      if (dup) {
        conflict = 'id 冲突：' + id + ' 已被另一条内容占用（' + String(dup.text ?? '').slice(0, 24) + '…），本次没有写入'
        throw new Error(conflict)
      }
      const now = nowSec()
    rows.push({
      id,
      text: body,
      clarity: 1,
      created_at: now,
      touched_at: now,
      half_life_days: Number(halfLifeDays) > 0 ? Number(halfLifeDays) : (KIND_HALF_LIFE[kind] ?? 30),
      pinned: pin === true,
      tags: Array.isArray(tags) ? tags.map(String) : [],
      source: String(source ?? ''),
      confidence: conf,
      verified_at: conf === 'A' ? now : null,
      status: 'active',
      kind,
      tier: wantTier || KIND_TIER[kind] || 'long',
      updated_at: now,
      history: [],
    })
      return { rows, note: '已写入' }
    }, { expectDelta: 1 })
  } catch (e) {
    if (conflict) return { ok: false, id, note: conflict }
    throw e
  }

  if (existed) return { ok: true, id, note: '已存在同内容（' + id + '），没有重复写' }
  return { ok: true, id, note: '已写入 ' + id + (res.backupPath ? '，备份 ' + basename(res.backupPath) : '') }
}

export function verifyRecord(root, { key, to = 'B', byUser = false }) {
  const want = String(to ?? 'B').toUpperCase()
  if (!CONFIDENCE.includes(want)) return { ok: false, id: '', note: '只能升级到 A / B / C' }
  let id = ''
  let msg = ''
  let refused = ''
  writeGate(root, (rows) => {
    const found = findOne(rows, key)
    if (found.error) { refused = found.error; return { rows, skip: true } }
    const rec = found.rec
    id = rec.id
    const cur = String(rec.confidence ?? 'C').toUpperCase()
    if (cur === 'C' && want === 'A' && byUser !== true) {
      refused = 'C 级升到 A 级必须是本人说的：加 by_user=true 再试'
      return { rows, skip: true }
    }
    rec.confidence = want
    rec.verified_at = nowSec()
    pushHistory(rec, { action: 'verify', by: byUser === true ? 'user' : 'agent', from: cur, to: want })
    msg = cur + ' → ' + want
    return { rows, note: msg }
  }, { expectDelta: 0 })
  if (refused) return { ok: false, id, note: refused }
  return { ok: true, id, note: '已确认：' + msg }
}

export function supersedeRecord(root, { old: oldKey, new: newKey }) {
  let oldId = ''
  let refused = ''
  let msg = ''
  writeGate(root, (rows) => {
    const a = findOne(rows, oldKey)
    if (a.error) { refused = '旧记录：' + a.error; return { rows, skip: true } }
    const b = findOne(rows, newKey)
    if (b.error) { refused = '新记录：' + b.error; return { rows, skip: true } }
    if (a.rec.id === b.rec.id) { refused = '新旧是同一条，没法覆盖'; return { rows, skip: true } }
    a.rec.status = 'superseded'
    a.rec.superseded_by = b.rec.id
    a.rec.superseded_at = nowSec()
    pushHistory(a.rec, { action: 'supersede', by: 'agent', from: 'active', to: b.rec.id })
    oldId = a.rec.id
    msg = oldId + ' → ' + b.rec.id
    return { rows, note: msg }
  }, { expectDelta: 0 })
  if (refused) return { ok: false, id: oldId, note: refused }
  return { ok: true, id: oldId, note: '已覆盖：' + msg + '（旧文本保留，默认列表看不到）' }
}

export function forgetRecord(root, { key }) {
  let id = ''
  let refused = ''
  writeGate(root, (rows) => {
    const found = findOne(rows, key)
    if (found.error) { refused = found.error; return { rows, skip: true } }
    id = found.rec.id
    const was = found.rec.status ?? 'active'
    found.rec.status = 'forgotten'
    pushHistory(found.rec, { action: 'forget', by: 'agent', from: was, to: 'forgotten' })
    return { rows, note: '已标为遗忘' }
  }, { expectDelta: 0 })
  if (refused) return { ok: false, id, note: refused }
  return { ok: true, id, note: '已标为遗忘（行还在）。恢复：memory.py restore ' + id + '，或以后给插件加 mem_restore' }
}

export function restoreRecord(root, { key }) {
  let id = ''
  let refused = ''
  let was = ''
  writeGate(root, (rows) => {
    const found = findOne(rows, key, { includeClosed: true })
    if (found.error) { refused = found.error; return { rows, skip: true } }
    id = found.rec.id
    was = found.rec.status ?? 'active'
    if (was === 'active') { refused = id + ' 本来就是 active，不用恢复'; return { rows, skip: true } }
    found.rec.status = 'active'
    found.rec.clarity = 0.6
    found.rec.touched_at = nowSec()
    if (was === 'superseded') found.rec.restored_from = 'superseded'
    pushHistory(found.rec, { action: 'restore', by: 'agent', from: was, to: 'active' })
    return { rows, note: '恢复 ' + id }
  }, { expectDelta: 0 })
  if (refused) return { ok: false, id, note: refused }
  return { ok: true, id, note: '已恢复：' + id + '（原状态 ' + was + '，清晰度回到 0.60）' }
}

export { pruneBackups }
