/**
 * v1.1.1 危险区：归档成功后，按设置决定要不要紧接着把"这一个"会话移进隔离区。
 *
 * 走的是完整的 v1.1 apply 流程（锁 → journal → move → verify → refs → commit），
 * 不抄近路。三道硬闸（不管开关）：
 *   1) 在保留集合里 → 跳过，note 写「在保留集合，未移动」
 *   2) 在 protectSessionIds / 当前执行会话里 → 跳过
 *   3) 有未完成 journal → 拒绝，提示先 mem_archive_recover
 */

import { applyArchive, CONFIRM_WORD } from './apply.js'
import { pendingJournals } from './journal.js'

/**
 * @param {object} o
 * @param {string} o.root
 * @param {object} o.cfg
 * @param {object} o.settings loadSettings 的结果
 * @param {string} o.sessionId
 * @param {string} o.sessionsRoot
 * @param {string} o.projcacheRoot
 * @param {string[]} [o.protectSessionIds] 显式保护 + 当前执行会话
 * @returns {{autoQuarantined:boolean, quarantineDir:string, note:string, result?:object}}
 */
export function maybeQuarantineArchived(o) {
  const skip = (note) => ({ autoQuarantined: false, quarantineDir: '', note })
  const settings = o.settings || {}
  if (settings.autoQuarantineArchived !== true) return skip('')

  const keeps = Array.isArray(settings.keepSessionIds) ? settings.keepSessionIds : []
  if (keeps.includes(o.sessionId)) return skip('在保留集合，未移动')

  const protect = new Set((o.protectSessionIds || []).map(String).filter(Boolean))
  if (protect.has(o.sessionId)) return skip('在保护集合（正在运行的会话），未移动')

  const pending = pendingJournals(o.root)
  if (pending.length) {
    return skip('还有未完成的 journal（' + pending.length + ' 份），先跑 mem_archive_recover（confirm:"恢复"）再自动隔离')
  }

  const result = applyArchive({
    root: o.root,
    cfg: o.cfg,
    sessionsRoot: o.sessionsRoot,
    projcacheRoot: o.projcacheRoot,
    keepSessionIds: keeps,
    sessionIds: [o.sessionId],
    confirm: CONFIRM_WORD,
    protectSessionIds: [...protect],
  })
  return {
    autoQuarantined: result.ok === true,
    quarantineDir: result.quarantineDir || '',
    note: result.note || '',
    result,
  }
}
