/**
 * v1.1 事务日志：apply 的每一步都先记 pending、做完记 done，崩溃后按状态机恢复。
 *
 * 日志文件：<记忆根>/.work/journal-<ts>-<rand>.jsonl，一行一个 JSON：
 *   { step, op, source, target, status, sizeBefore, sizeAfter, shaBefore, shaAfter, ts }
 * op: move / copy / unlink / rewrite / verify / commit / start
 * status: pending / done / failed
 *
 * 恢复规则（recoverJournal）：
 *   - pending 且目标不存在、源在 → 重做
 *   - pending 且源不在、目标完整（哈希一致）→ 标 done
 *   - done 且源还在、目标完整 → 删源（前滚收尾）
 *   - 任意一步哈希对不上 / 源和目标都缺失 → 停手，标 manual，不猜
 * 只有 confirm === '恢复' 才真动文件；否则只返回预演清单。
 */

import { appendFileSync, closeSync, cpSync, existsSync, fsyncSync, mkdirSync, openSync, readFileSync, readdirSync, renameSync, rmSync, statSync, writeSync } from 'node:fs'
import { createHash, randomUUID } from 'node:crypto'
import { dirname, join, relative, sep } from 'node:path'

export const RECOVER_CONFIRM = '恢复'
const JOURNAL_DIR = '.work'

function pad(n) { return String(n).padStart(2, '0') }

function stamp(now = new Date()) {
  return now.getFullYear() + pad(now.getMonth() + 1) + pad(now.getDate()) + '-'
    + pad(now.getHours()) + pad(now.getMinutes()) + pad(now.getSeconds())
}

function sha256(buf) {
  return 'sha256:' + createHash('sha256').update(buf).digest('hex')
}

/** 文件 → sha256；目录 → 排序后的「相对路径 + 大小 + 文件哈希」清单的 sha256；不存在 → '' */
export function hashPath(p) {
  return fileStats(p).hash
}

/** @returns {{exists:boolean, size:number, hash:string}} */
export function fileStats(p) {
  let st
  try { st = statSync(p) } catch { return { exists: false, size: 0, hash: '' } }
  if (st.isFile()) {
    let buf
    try { buf = readFileSync(p) } catch { return { exists: false, size: 0, hash: '' } }
    return { exists: true, size: st.size, hash: sha256(buf) }
  }
  if (!st.isDirectory()) return { exists: true, size: st.size, hash: '' }
  let total = 0
  const parts = []
  const walk = (dir) => {
    let ents = []
    try { ents = readdirSync(dir, { withFileTypes: true }) } catch { return }
    ents.sort((a, b) => (a.name < b.name ? -1 : a.name > b.name ? 1 : 0))
    for (const ent of ents) {
      const full = join(dir, ent.name)
      if (ent.isDirectory()) { walk(full); continue }
      if (!ent.isFile()) continue
      let buf
      try { buf = readFileSync(full) } catch { continue }
      total += buf.length
      parts.push(relative(p, full).split(sep).join('/') + ':' + buf.length + ':' + createHash('sha256').update(buf).digest('hex'))
    }
  }
  walk(p)
  return { exists: true, size: total, hash: sha256(Buffer.from(parts.join('\n'), 'utf8')) }
}

function appendLine(path, entry) {
  const line = JSON.stringify({ ts: new Date().toISOString(), ...entry }) + '\n'
  const fd = openSync(path, 'a')
  try {
    writeSync(fd, line, null, 'utf8')
    fsyncSync(fd)
  } finally {
    closeSync(fd)
  }
}

export function journalDirOf(root) {
  return join(root, JOURNAL_DIR)
}

/** 开一份新日志；返回 { id, path, append, commit } */
export function startJournal(root, { kind = 'apply', args = {} } = {}) {
  const dir = journalDirOf(root)
  mkdirSync(dir, { recursive: true })
  const id = stamp() + '-' + randomUUID().slice(0, 6)
  const path = join(dir, 'journal-' + id + '.jsonl')
  appendLine(path, { step: 0, op: 'start', status: 'done', kind, args })
  return {
    id,
    path,
    append(entry) {
      appendLine(path, entry)
      return path
    },
    commit() {
      appendLine(path, { step: 0, op: 'commit', status: 'done' })
      return path
    },
  }
}

export function readJournal(path) {
  let text = ''
  try { text = readFileSync(path, 'utf8') } catch { return [] }
  const out = []
  for (const line of text.split(/\r?\n/)) {
    const s = line.trim()
    if (!s) continue
    try { out.push(JSON.parse(s)) } catch { /* 坏行跳过：恢复时以能读到的为准 */ }
  }
  return out
}

export function journalCommitted(lines) {
  return Array.isArray(lines) && lines.some((l) => l && l.op === 'commit')
}

/** 扫 <root>/.work 下未 commit 的日志，按文件名排序 */
export function pendingJournals(root) {
  const dir = journalDirOf(root)
  let names = []
  try { names = readdirSync(dir) } catch { return [] }
  const out = []
  for (const name of names.sort()) {
    if (!/^journal-.*\.jsonl$/.test(name)) continue
    const path = join(dir, name)
    const lines = readJournal(path)
    if (!lines.length) continue
    if (journalCommitted(lines)) continue
    out.push({ path, lines })
  }
  return out
}

function rmPath(p) {
  rmSync(p, { recursive: true, force: true })
}

/** 恢复用的"重做一次搬移"：同盘 rename；跨盘 cpSync + 校验 + 删源 */
function performMove(source, target) {
  mkdirSync(dirname(target), { recursive: true })
  if (existsSync(target)) throw new Error('目标已存在：' + target)
  try {
    renameSync(source, target)
    return 'rename'
  } catch (e) {
    if (!e || e.code !== 'EXDEV') throw e
  }
  cpSync(source, target, { recursive: true })
  const a = fileStats(source)
  const b = fileStats(target)
  if (!a.exists || !b.exists || a.size !== b.size || a.hash !== b.hash) {
    try { rmPath(target) } catch { /* 清不掉也不能删源 */ }
    throw new Error('跨盘复制校验不一致，源保留')
  }
  rmPath(source)
  return 'copy'
}

function emptyResult(path, extra = {}) {
  return { ok: true, dryRun: true, status: 'none', path, text: '', actions: [], ...extra }
}

/**
 * 按状态机恢复一份日志。
 * @param {string} path journal 文件
 * @param {{confirm?:string}} [opts] confirm === '恢复' 才真执行
 */
export function recoverJournal(path, opts = {}) {
  const lines = readJournal(path)
  if (!lines.length) return emptyResult(path, { ok: false, text: '读不到 journal：' + path })
  const dry = String(opts.confirm ?? '').trim() !== RECOVER_CONFIRM
  if (journalCommitted(lines)) {
    return emptyResult(path, { status: 'committed', text: '这份 journal 已经 commit，不需要恢复：' + path })
  }

  const stepEntries = new Map()
  for (const line of lines) {
    if (!line || typeof line.step !== 'number' || line.step <= 0) continue
    if (line.op === 'commit') continue
    const list = stepEntries.get(line.step) || []
    list.push(line)
    stepEntries.set(line.step, list)
  }
  const steps = [...stepEntries.keys()].sort((a, b) => a - b)
  const actions = []
  let manual = false
  let changed = false

  const push = (step, action, ok, detail) => {
    actions.push({ step, action, ok: Boolean(ok), detail })
  }

  for (const step of steps) {
    const list = stepEntries.get(step)
    const last = list[list.length - 1]
    const op = String(last.op || '')
    const source = String(last.source || '')
    const target = String(last.target || '')

    if (op === 'rewrite') {
      const cur = hashPath(target || source)
      if (last.shaAfter && cur === last.shaAfter) { push(step, 'rewrite', true, '已是写后状态'); continue }
      manual = true
      push(step, 'rewrite', false, '引用改写状态不确定（当前哈希对不上写前/写后），需要人工确认：' + (target || source))
      continue
    }

    const srcExists = source ? existsSync(source) : false
    const tgtExists = target ? existsSync(target) : false
    const src = srcExists ? fileStats(source) : { exists: false, size: 0, hash: '' }
    const tgt = tgtExists ? fileStats(target) : { exists: false, size: 0, hash: '' }

    if (String(last.status) === 'done') {
      if (!tgtExists && srcExists) {
        if (dry) { push(step, 'move', true, '会重做：源还在、目标不在'); continue }
        try {
          const how = performMove(source, target)
          appendLine(path, { step, op, source, target, status: 'done', shaAfter: hashPath(target) })
          changed = true
          push(step, 'move', true, '重做完成（' + how + '）')
        } catch (e) {
          manual = true
          push(step, 'move', false, '重做失败：' + String(e && e.message ? e.message : e))
        }
        continue
      }
      if (tgtExists && !srcExists) {
        if (last.shaAfter && tgt.hash !== last.shaAfter) {
          manual = true
          push(step, 'move', false, '目标在、源不在，但目标哈希对不上：' + target)
        } else {
          push(step, 'done', true, '目标在、源不在，已一致')
        }
        continue
      }
      if (tgtExists && srcExists) {
        if (last.shaAfter && tgt.hash === last.shaAfter) {
          if (dry) { push(step, 'cleanup-source', true, '会删掉残留源：' + source); continue }
          try {
            rmPath(source)
            changed = true
            push(step, 'cleanup-source', true, '删掉残留源：' + source)
          } catch (e) {
            manual = true
            push(step, 'cleanup-source', false, '删源失败：' + String(e && e.message ? e.message : e))
          }
          continue
        }
        manual = true
        push(step, 'move', false, '源和目标同时存在且目标哈希对不上，需要人工判断：' + target)
        continue
      }
      manual = true
      push(step, 'move', false, '源和目标都不存在：' + source + ' / ' + target)
      continue
    }

    // pending
    if (!tgtExists && srcExists) {
      if (dry) { push(step, 'move', true, '会重做：源还在、目标不在'); continue }
      try {
        const how = performMove(source, target)
        appendLine(path, { step, op, source, target, status: 'done', shaAfter: hashPath(target) })
        changed = true
        push(step, 'move', true, '重做完成（' + how + '）')
      } catch (e) {
        manual = true
        push(step, 'move', false, '重做失败：' + String(e && e.message ? e.message : e))
      }
      continue
    }
    if (tgtExists && !srcExists) {
      const complete = !last.shaAfter || tgt.hash === last.shaAfter
      if (dry) { push(step, 'mark-done', true, complete ? '会标 done：目标完整、源不在' : '目标哈希对不上，会标 manual'); continue }
      if (complete) {
        appendLine(path, { step, op, source, target, status: 'done', shaAfter: tgt.hash })
        changed = true
        push(step, 'mark-done', true, '目标完整，标 done')
      } else {
        manual = true
        push(step, 'move', false, '目标存在但哈希对不上：' + target)
      }
      continue
    }
    if (tgtExists && srcExists) {
      manual = true
      push(step, 'move', false, '源和目标同时存在，无法判断该保留哪个：' + target)
      continue
    }
    manual = true
    push(step, 'move', false, '源和目标都不存在：' + source + ' / ' + target)
  }

  if (!manual && !dry) {
    appendLine(path, { step: 0, op: 'commit', status: 'done' })
    changed = true
  }

  const status = manual ? 'manual' : 'committed'
  const head = manual
    ? '恢复停手：有步骤需要人工确认（见下面）。'
    : (dry ? '预演：只算不动；下面是要做的事。' : '恢复完成，已 commit。')
  const text = [head, 'journal：' + path]
    .concat(actions.map((a) => (a.ok ? '✓ ' : '✗ ') + 'step ' + a.step + ' ' + a.action + ' — ' + a.detail))
    .join('\n')
  return { ok: !manual, dryRun: dry, status, path, changed, actions, text }
}

export { JOURNAL_DIR }
