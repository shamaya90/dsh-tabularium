/**
 * v0.7 隔离区管理：列出 _quarantine 里的批次，把某一批里的会话搬回原位。
 *
 * 为什么单独一个文件：v0.6 把会话目录和 projcache 移进
 * <记忆根>\_quarantine\<YYYYMMDD-HHmmss>\<sessionId>\ 之后没有回滚入口；
 * 这一层只做「看」和「搬回去」——不碰隔离区之外的东西，也不硬删任何日志
 * （只在目录确实空的时候 rmdir）。
 *
 * 两段式（照 apply.js）：
 *   confirm 不是「恢复」→ 只算不动（dryRun: true），返回会做什么；
 *   confirm === '恢复'   → 真搬：<批次>\<sessionId>\ → sessionsRoot\<sessionId>，
 *                          里面的 <sessionId>.json → projcacheRoot\<sessionId>.json。
 *
 * 红线：
 *   - 目标已存在 → 拒绝，不覆盖（会话目录、projcache 都算）；
 *   - 所有路径必须落在 _quarantine / sessionsRoot / projcacheRoot 之内，越界拒绝；
 *   - 不硬删：只 rmdir 空目录，日志一个字节都不删（跨盘搬移 = 复制 + 校验 + 删源，和 apply 一致）；
 *   - 绝不碰 关系.md / 日记 / 摘要 / 原文 / 记忆库。
 */

import { copyFileSync, readdirSync, renameSync, rmSync, rmdirSync } from 'node:fs'
import { dirname, join, parse, resolve } from 'node:path'
import { ensureDir, exists, isDir, isFile, listDirs, lp, sizeOf } from './longpath.js'
import { QUARANTINE_DIR, within } from './apply.js'
import { validSessionId } from './archive.js'

export const RESTORE_CONFIRM = '恢复'

/** 批次目录名：20261206-201500（本地时区，秒级，和 apply.js 的 stampSecond 同一枚） */
export const STAMP_RE = /^\d{8}-\d{6}$/

/** 工作区 slug：DSH 的目录名是 --C-Users-...--，允许打头的连字符，但不许有分隔符 */
const SLUG_RE = /^[A-Za-z0-9._-]+$/

/**
 * 没给 slug 时的兜底：sessionsRoot 下若只有一个工作区目录（形如 --C-...--），就用它。
 * 真实 DSH 的会话在 sessionsRoot\<slug>\<sessionId>，直接放 sessionsRoot 下会被扫不到。
 */
export function pickSlug(sessionsRoot) {
  try {
    const dirs = listDirs(sessionsRoot)
      .map((d) => (typeof d === 'string' ? d : d && d.name))
      .filter((name) => typeof name === 'string' && name.startsWith('--'))
    return dirs.length === 1 ? dirs[0] : ''
  } catch {
    return ''
  }
}

function msg(e) {
  return String(e && e.message ? e.message : e)
}

function emptySummary() {
  return { movedDirs: 0, movedProjcache: 0, removedDirs: 0, failed: 0, total: 0 }
}

function refuse(note) {
  return {
    ok: false,
    dryRun: true,
    note,
    stamp: '',
    sessionId: '',
    batchDir: '',
    targetDir: '',
    projcacheTarget: '',
    actions: [],
    summary: emptySummary(),
  }
}

function sameVolume(a, b) {
  return parse(resolve(a)).root.toLowerCase() === parse(resolve(b)).root.toLowerCase()
}

/** 递归数一个目录：字节数 + 文件数（不跟链接） */
function treeStats(dir) {
  let bytes = 0
  let files = 0
  let ents = []
  try { ents = readdirSync(lp(dir), { withFileTypes: true }) } catch { return { bytes, files } }
  for (const ent of ents) {
    const p = join(dir, ent.name)
    if (ent.isDirectory()) {
      const sub = treeStats(p)
      bytes += sub.bytes
      files += sub.files
    } else if (ent.isFile()) {
      bytes += sizeOf(p)
      files += 1
    }
  }
  return { bytes, files }
}

function copyTree(src, dest) {
  ensureDir(dest)
  for (const ent of readdirSync(lp(src), { withFileTypes: true })) {
    const s = join(src, ent.name)
    const d = join(dest, ent.name)
    if (ent.isDirectory()) copyTree(s, d)
    else if (ent.isFile()) copyFileSync(lp(s), lp(d))
  }
}

/**
 * 整体搬一个目录：同盘 rename；跨盘（EXDEV）复制 → 校验文件数/字节数 →
 * 一致才删源（和 apply.js 的 moveTree 同一套；隔离区常在记忆根那块盘，会话在 C:，跨盘是常态）。
 */
function moveTree(src, dest) {
  ensureDir(dirname(dest))
  if (exists(dest)) throw new Error('目标已存在：' + dest)
  if (sameVolume(src, dest)) {
    try {
      renameSync(lp(src), lp(dest))
      return 'rename'
    } catch (e) {
      if (!e || e.code !== 'EXDEV') throw e
    }
  }
  copyTree(src, dest)
  const a = treeStats(src)
  const b = treeStats(dest)
  if (a.bytes !== b.bytes || a.files !== b.files) {
    throw new Error('跨盘复制后校验不一致（源 ' + a.files + ' 个文件 / ' + a.bytes + ' 字节，目标 '
      + b.files + ' 个 / ' + b.bytes + ' 字节），源一个字节都没删')
  }
  rmSync(lp(src), { recursive: true, force: true })
  return 'copy'
}

function moveFile(src, dest) {
  ensureDir(dirname(dest))
  if (exists(dest)) throw new Error('目标已存在：' + dest)
  if (sameVolume(src, dest)) {
    try {
      renameSync(lp(src), lp(dest))
      return 'rename'
    } catch (e) {
      if (!e || e.code !== 'EXDEV') throw e
    }
  }
  copyFileSync(lp(src), lp(dest))
  if (sizeOf(src) !== sizeOf(dest)) {
    throw new Error('跨盘复制后大小不一致（源 ' + sizeOf(src) + ' 字节 / 目标 ' + sizeOf(dest) + ' 字节），源没删')
  }
  rmSync(lp(src), { force: true })
  return 'copy'
}

/** 只在目录确实空的时候删它；非空 / 不存在 / 删不掉都返回 false，绝不递归删 */
function removeIfEmpty(dir) {
  try {
    if (!isDir(dir)) return false
    if (readdirSync(lp(dir)).length) return false
    rmdirSync(lp(dir))
    return true
  } catch {
    return false
  }
}

/**
 * 扫 <记忆根>\_quarantine 下的批次目录，按批次倒序。
 * 空批次、坏批次名、越界路径一律跳过，不抛。
 * @returns {Array<{stamp:string, dir:string, bytes:number, files:number,
 *   sessions:Array<{id:string, dir:string, bytes:number, files:number, projcache:boolean}>}>}
 */
export function listQuarantine(root) {
  const rootText = String(root ?? '').trim()
  if (!rootText) return []
  const base = join(resolve(rootText), QUARANTINE_DIR)
  const out = []
  for (const b of listDirs(base)) {
    if (!STAMP_RE.test(b.name)) continue
    const sessions = []
    for (const s of listDirs(b.path)) {
      if (!validSessionId(s.name)) continue
      if (!within(base, s.path)) continue
      const t = treeStats(s.path)
      if (!t.files) continue
      sessions.push({
        id: s.name,
        dir: s.path,
        bytes: t.bytes,
        files: t.files,
        projcache: isFile(join(s.path, s.name + '.json')),
      })
    }
    if (!sessions.length) continue
    sessions.sort((x, y) => x.id.localeCompare(y.id))
    out.push({
      stamp: b.name,
      dir: b.path,
      sessions,
      bytes: sessions.reduce((n, s) => n + s.bytes, 0),
      files: sessions.reduce((n, s) => n + s.files, 0),
    })
  }
  out.sort((x, y) => (x.stamp === y.stamp ? 0 : x.stamp < y.stamp ? 1 : -1))
  return out
}

function buildNote({ dry, wrongConfirm, confirmText, stamp, sessionId, srcDir, targetDir, projTarget, hasProj, summary, actions }) {
  const lines = []
  if (dry) {
    lines.push(wrongConfirm
      ? 'confirm 不是「恢复」两个字（收到的是「' + confirmText.slice(0, 20) + '」）：整次拒绝，没有动任何东西。下面是本来会做的事。'
      : '预演（confirm 不是「恢复」）：只算不动，下面每一步都还没执行。')
  } else {
    lines.push('已执行（confirm =「恢复」）。')
  }
  lines.push('批次 ' + stamp + ' ｜ 会话 ' + sessionId)
  lines.push((dry ? '会把 ' : '已把 ') + srcDir + ' 整体移回 ' + targetDir)
  lines.push(hasProj
    ? (dry ? '会把 projcache 移回 ' : '已把 projcache 移回 ') + projTarget
    : '隔离区里没有 ' + sessionId + '.json（projcache），跳过')
  lines.push('动作 ' + summary.total + ' 个' + (summary.failed ? '，失败 ' + summary.failed + ' 个（见下面 ✗）' : '，没有失败'))
  lines.push('没有硬删任何日志：搬的是同一个目录/文件，只有空目录才 rmdir。')
  lines.push('引用没有回滚：workspace.json / schedule.json / 插件配置里的旧 id 仍指向当时的 keepSessionId；'
    + 'v0.6 的 .bak-* 备份还在，要还原引用得手动改。')
  lines.push('')
  for (const a of actions) lines.push((a.ok ? '✓ ' : '✗ ') + a.kind + '  ' + a.path + ' — ' + a.detail)
  return lines.join('\n')
}

/**
 * 把隔离区某一批里的一个会话搬回原位。
 * @param {string} root 记忆根
 * @param {{root?:string, sessionsRoot?:string, projcacheRoot?:string}} cfg
 * @param {{stamp?:string, sessionId?:string, sessionsRoot?:string, projcacheRoot?:string,
 *          slug?:string, confirm?:string}} args
 */
export function restoreQuarantine(root, cfg, args = {}) {
  const c = cfg && typeof cfg === 'object' ? cfg : {}
  const a = args && typeof args === 'object' ? args : {}
  const stamp = String(a.stamp ?? '').trim()
  const sessionId = String(a.sessionId ?? '').trim()
  const slugArg = String(a.slug ?? '').trim()
  const rootText = String(root || c.root || '').trim()
  const sessionsText = String(a.sessionsRoot || c.sessionsRoot || '').trim()
  const projText = String(a.projcacheRoot || c.projcacheRoot || '').trim()

  if (!rootText) return refuse('没有记忆根（root）：不知道隔离区放哪。')
  if (!sessionsText) return refuse('没有 sessionsRoot：不知道会话目录该回哪。')
  if (!projText) return refuse('没有 projcacheRoot：不知道会话元数据该回哪。')
  if (!stamp) return refuse('要给 stamp（批次目录名，形如 20261206-201500）；先用 mem_quarantine_list 看有哪些批次。')
  if (!STAMP_RE.test(stamp)) {
    return refuse('stamp 不合法（只能是 YYYYMMDD-HHmmss，不能带路径）：' + stamp.slice(0, 40) + '。整次没有动任何东西。')
  }
  if (!sessionId) return refuse('要给 sessionId（隔离区里那个会话目录名）。')
  if (!validSessionId(sessionId)) {
    return refuse('sessionId 不合法（只能字母数字点下划线连字符，不能含路径分隔符或 ..）：'
      + (sessionId || '（空）') + '。整次没有动任何东西。')
  }
  if (slugArg && (!SLUG_RE.test(slugArg) || slugArg.includes('..'))) {
    return refuse('slug 不合法（工作区目录名，比如 --C-Users-alice-Documents-ws--）：' + slugArg + '。整次没有动任何东西。')
  }

  const rootAbs = resolve(rootText)
  const sessionsRoot = resolve(sessionsText)
  const projcacheRoot = resolve(projText)
  // 只在明确给了 slug 时才落进工作区目录；不给就放 sessionsRoot 下（旧行为，测试与调用方都按这个）
  const slug = slugArg
  const qBase = join(rootAbs, QUARANTINE_DIR)
  const batchDir = join(qBase, stamp)
  const srcDir = join(batchDir, sessionId)
  const projSrc = join(srcDir, sessionId + '.json')
  const targetDir = slug ? join(sessionsRoot, slug, sessionId) : join(sessionsRoot, sessionId)
  const projTarget = join(projcacheRoot, sessionId + '.json')

  if (!within(rootAbs, batchDir) || !within(qBase, srcDir)) {
    return refuse('隔离区路径越界：' + srcDir + '。整次没有动任何东西。')
  }
  if (!within(sessionsRoot, targetDir)) {
    return refuse('还原目标越界（不在 sessionsRoot 内）：' + targetDir + '。整次没有动任何东西。')
  }
  if (!within(projcacheRoot, projTarget)) {
    return refuse('projcache 还原目标越界（不在 projcacheRoot 内）：' + projTarget + '。整次没有动任何东西。')
  }
  if (!isDir(srcDir)) {
    return refuse('隔离区里没有这个会话目录：' + srcDir
      + '（stamp 或 sessionId 可能不对，先用 mem_quarantine_list 看一眼）。整次没有动任何东西。')
  }

  const hasProj = isFile(projSrc)
  const conflicts = []
  if (exists(targetDir)) conflicts.push(targetDir)
  if (hasProj && exists(projTarget)) conflicts.push(projTarget)
  if (conflicts.length) {
    return refuse('还原目标已存在，拒绝覆盖（先自己把它挪开或改名）：' + conflicts.join('、') + '。整次没有动任何东西。')
  }

  const confirmText = a.confirm === undefined || a.confirm === null ? '' : String(a.confirm).trim()
  const wantRun = confirmText === RESTORE_CONFIRM
  const wrongConfirm = Boolean(confirmText) && !wantRun
  const dry = !wantRun

  const actions = []
  const summary = emptySummary()
  const push = (kind, path, ok, detail) => {
    actions.push({ kind: String(kind), path: String(path), ok: Boolean(ok), detail: String(detail) })
    summary.total += 1
    if (!ok) summary.failed += 1
  }

  if (dry) {
    summary.movedDirs = 1
    if (hasProj) summary.movedProjcache = 1
    push('session-restore', srcDir, true, '会整体移回 ' + targetDir
      + (sameVolume(srcDir, targetDir) ? '（同盘 rename）' : '（跨盘：先复制、校验后再删源）'))
    push('projcache-restore', projSrc, true, hasProj ? '会移回 ' + projTarget : '隔离区里没有 projcache 文件，跳过')
    push('rmdir', batchDir, true, '还原成功后清掉空目录（批次空了连 _quarantine 一起）')
    return {
      ok: !wrongConfirm,
      dryRun: true,
      note: buildNote({ dry, wrongConfirm, confirmText, stamp, sessionId, srcDir, targetDir, projTarget, hasProj, summary, actions }),
      stamp,
      sessionId,
      batchDir,
      targetDir,
      projcacheTarget: projTarget,
      actions,
      summary,
    }
  }

  let movedDir = false
  try {
    const how = moveTree(srcDir, targetDir)
    summary.movedDirs += 1
    movedDir = true
    push('session-restore', srcDir, true, '已移到 ' + targetDir + (how === 'copy' ? '（跨盘复制后删源）' : '（rename）'))
  } catch (e) {
    push('session-restore', srcDir, false, '没搬成，隔离区里还在：' + msg(e))
  }

  if (movedDir && hasProj) {
    // 会话目录已经搬走了，projcache 现在在目标目录里，不是 srcDir
    const projNow = join(targetDir, sessionId + '.json')
    try {
      moveFile(projNow, projTarget)
      summary.movedProjcache += 1
      push('projcache-restore', projNow, true, '已移到 ' + projTarget)
    } catch (e) {
      push('projcache-restore', projNow, false,
        'projcache 没搬成，跟着会话目录还在还原后的目录里：' + msg(e))
    }
  } else if (movedDir && !hasProj) {
    push('projcache-restore', projSrc, true, '隔离区里没有 projcache 文件，跳过')
  } else {
    push('projcache-restore', projSrc, false, '会话目录没搬回去，projcache 原地不动：' + projSrc)
  }

  if (summary.failed === 0) {
    const rmBatch = removeIfEmpty(batchDir)
    if (rmBatch) {
      summary.removedDirs += 1
      push('rmdir', batchDir, true, '批次目录空了，已清掉')
    } else {
      push('rmdir', batchDir, true, '批次目录里还有别的会话（或删不掉），留着')
    }
    if (removeIfEmpty(qBase)) {
      summary.removedDirs += 1
      push('rmdir', qBase, true, '隔离区空了，已清掉')
    }
  }

  return {
    ok: summary.failed === 0,
    dryRun: false,
    note: buildNote({ dry, wrongConfirm, confirmText, stamp, sessionId, srcDir, targetDir, projTarget, hasProj, summary, actions }),
    stamp,
    sessionId,
    batchDir,
    targetDir,
    projcacheTarget: projTarget,
    actions,
    summary,
  }
}
