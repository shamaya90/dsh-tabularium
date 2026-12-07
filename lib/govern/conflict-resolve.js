/**
 * v2.0.1：面板直接处理冲突。
 *   supersede  → 和 mem_supersede 完全同一条写入路径（writeGate：锁/原子写/备份/history）
 *   keep-both  → 不动数据，只追加 .work/conflict-dismissed.jsonl
 *   forget-old → 和 mem_forget 同一条路径
 * 校验：action 白名单、两个 id 都存在且都是 active。
 */

import { readJsonl } from '../core/files.js'
import { memoryFilePath } from '../core/paths.js'
import { normalizeRecord } from '../core/schema.js'
import { findConflicts } from './conflict.js'
import { supersedeRecord, forgetRecord } from './write.js'
import { addDismissed } from './conflict-dismiss.js'

export const RESOLVE_ACTIONS = ['supersede', 'keep-both', 'forget-old']

function bad(note) {
  return { ok: false, note, category: '' }
}

/**
 * @param {string} root
 * @param {{oldId:string,newId:string,action:string}} args
 * @returns {{ok:boolean, note:string, category:string}}
 */
export function resolveConflict(root, args) {
  const action = String(args?.action ?? '').trim()
  const oldId = String(args?.oldId ?? '').trim()
  const newId = String(args?.newId ?? '').trim()
  if (!RESOLVE_ACTIONS.includes(action)) {
    return bad('action 只能是：' + RESOLVE_ACTIONS.join(' / '))
  }
  if (!oldId || !newId) return bad('oldId / newId 不能为空')
  if (oldId === newId) return bad('oldId 和 newId 是同一条')

  let rows = []
  try { rows = readJsonl(memoryFilePath(root)).rows } catch (e) {
    return bad('读不到记忆库：' + String(e && e.message ? e.message : e))
  }
  const recs = rows.map(normalizeRecord)
  const a = recs.find((r) => r.id === oldId)
  const b = recs.find((r) => r.id === newId)
  if (!a) return bad('旧卡不存在：' + oldId)
  if (!b) return bad('新卡不存在：' + newId)
  if (a.status !== 'active') return bad('旧卡已经是 ' + a.status + '，不能再处理')
  if (b.status !== 'active') return bad('新卡已经是 ' + b.status + '，不能再处理')

  const pair = findConflicts(recs).find((p) => (p.a.id === oldId && p.b.id === newId) || (p.a.id === newId && p.b.id === oldId))
  const category = pair ? pair.category : ''

  if (action === 'keep-both') {
    try {
      addDismissed(root, oldId, newId)
      return { ok: true, note: '已记为「都保留」，这一对以后不再提示（数据没动）', category }
    } catch (e) {
      return bad('写忽略记录失败：' + String(e && e.message ? e.message : e))
    }
  }

  if (action === 'forget-old') {
    const r = forgetRecord(root, { key: oldId })
    return { ok: r.ok, note: r.note, category }
  }

  const r = supersedeRecord(root, { old: oldId, new: newId })
  return { ok: r.ok, note: r.note, category }
}
