/**
 * v2.0.1：「都保留」的忽略记录。
 * 文件：<记忆根>/.work/conflict-dismissed.jsonl，一行一对：
 *   { old, new, at }
 * 读写都走同一把 .work 锁（和 apply 区分 purpose）。
 */

import { appendFileSync, existsSync, mkdirSync, readFileSync } from 'node:fs'
import { dirname, join } from 'node:path'
import { acquireLock } from '../core/lock.js'

export function dismissedPath(root) {
  return join(root, '.work', 'conflict-dismissed.jsonl')
}

export function pairKey(a, b) {
  const x = String(a ?? '')
  const y = String(b ?? '')
  return x < y ? x + '|' + y : y + '|' + x
}

/** 读已忽略的对；坏行跳过，不阻塞 /conflicts */
export function dismissedPairs(root) {
  const file = dismissedPath(root)
  const set = new Set()
  if (!existsSync(file)) return set
  let text = ''
  try { text = readFileSync(file, 'utf8') } catch { return set }
  for (const line of text.split(/\r?\n/)) {
    const s = line.trim()
    if (!s) continue
    try {
      const o = JSON.parse(s)
      if (o && o.old && o.new) set.add(pairKey(o.old, o.new))
    } catch { /* 坏行忽略 */ }
  }
  return set
}

/** 追加一条忽略记录（锁内） */
export function addDismissed(root, oldId, newId) {
  const dir = join(root, '.work')
  mkdirSync(dir, { recursive: true })
  const lock = acquireLock(dir, { purpose: 'conflict-dismiss', ttlMs: 15000, heartbeatMs: 5000 })
  try {
    const entry = { old: String(oldId), new: String(newId), at: new Date().toISOString() }
    appendFileSync(dismissedPath(root), JSON.stringify(entry) + '\n', 'utf8')
    return entry
  } finally {
    lock.release()
  }
}
