/**
 * v0.6 删除与引用清理：mem_archive_apply（面板「整理 → 危险区」的同一个后端）。
 *
 * 两段式：
 *   confirm 不是「删除」→ 只算不动（dryRun: true），把每一步「会做什么」列出来；
 *   confirm === '删除'   → 真执行：会话目录与 projcache 移进 <记忆根>\_quarantine\<YYYYMMDD-HHmmss>\，
 *                          workspace.json / schedule.json / 五个插件配置里的旧引用改到 keepSessionId。
 *
 * 红线：
 *   - keepSessionId 永远不动；sessionIds 里混进 keepSessionId 整次拒绝；
 *   - 关系.md / 日记 / 摘要 / 原文 / 记忆库 一律不碰（隔离区只在 _quarantine 下）；
 *   - profiles\desktop\cordis.patch.yml 默认不碰，只有 includePatch === true 才改，并标记需要重启；
 *   - 所有会话/projcache 路径必须落在 sessionsRoot / projcacheRoot 里，越界拒绝；
 *   - 写文件一律 UTF-8 无 BOM、同目录临时文件 + rename；改之前先备份。
 */

import { copyFileSync, readdirSync, renameSync, rmSync } from 'node:fs'
import { dirname, join, parse, resolve, sep } from 'node:path'
import { ensureDir, exists, lp, readText, writeTextAtomic } from './longpath.js'
import { scanSessionDirs } from './meta.js'
import { validSessionId } from './archive.js'
import { normalizeSessionIdList } from './settings.js'

export const CONFIRM_WORD = '删除'
export const QUARANTINE_DIR = '_quarantine'

/* 五个插件配置（相对 DSH 家目录；家目录由 sessionsRoot 的上一级推出来） */
export const CONFIG_RELS = [
  join('bili-duty', 'config.json'),
  join('feiyu-mood', 'config.json'),
  'speak-up-config.json',
  'tts-bridge.json',
  'tts-bridge-diag.json',
]

export const PATCH_REL = join('profiles', 'desktop', 'cordis.patch.yml')

/** 20261206-201500（本地时区，秒级；隔离区目录名用） */
export function stampSecond(ms = Date.now()) {
  const d = new Date(Number(ms) > 0 ? Number(ms) : Date.now())
  const p = (n) => String(n).padStart(2, '0')
  return '' + d.getFullYear() + p(d.getMonth() + 1) + p(d.getDate()) + '-' + p(d.getHours()) + p(d.getMinutes()) + p(d.getSeconds())
}

function emptySummary() {
  return { movedDirs: 0, movedProjcache: 0, changedRefs: 0, backups: [], needRestart: false, failed: 0, total: 0 }
}

function refuse(note, keep = '', keepIds = null) {
  const ids = Array.isArray(keepIds) ? keepIds : (keep ? [keep] : [])
  return {
    ok: false,
    dryRun: true,
    note,
    keepSessionId: keep || (ids[0] || ''),
    keepSessionIds: ids,
    quarantineDir: '',
    actions: [],
    summary: emptySummary(),
  }
}

function msg(e) {
  return String(e && e.message ? e.message : e)
}

function canon(p) {
  const abs = resolve(String(p ?? ''))
  return process.platform === 'win32' ? abs.toLowerCase() : abs
}

/** 路径是否在 base 之内（含 base 本身）；Windows 下不分大小写 */
export function within(base, p) {
  const b = canon(base)
  const a = canon(p)
  return a === b || a.startsWith(b.endsWith(sep) ? b : b + sep)
}

function sameVolume(a, b) {
  return parse(resolve(a)).root.toLowerCase() === parse(resolve(b)).root.toLowerCase()
}

function copyTree(src, dest) {
  ensureDir(dest)
  for (const ent of readdirSync(lp(src), { withFileTypes: true })) {
    const s = join(src, ent.name)
    const d = join(dest, ent.name)
    if (ent.isDirectory()) copyTree(s, d)
    else if (ent.isFile()) copyFileSync(lp(s), lp(d))
    else if (ent.isSymbolicLink()) {
      try { copyFileSync(lp(s), lp(d)) } catch { /* 链接目标不在，跳过 */ }
    }
  }
}

function rmTree(p) {
  rmSync(lp(p), { recursive: true, force: true })
}

/** 整体搬一个目录：同盘 rename，跨盘（EXDEV）复制后删源 */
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
  rmTree(src)
  return 'copy'
}

function moveFile(src, dest) {
  ensureDir(dirname(dest))
  if (exists(dest)) throw new Error('目标已存在：' + dest)
  if (sameVolume(src, dest)) {
    try {
      renameSync(lp(src), lp(dest))
      return
    } catch (e) {
      if (!e || e.code !== 'EXDEV') throw e
    }
  }
  copyFileSync(lp(src), lp(dest))
  rmSync(lp(src), { force: true })
}

/** 备份：复制一份到同目录 <file><suffix>，重名就加 -2、-3 */
function backupFile(file, suffix) {
  let target = file + suffix
  let n = 2
  while (exists(target)) {
    target = file + suffix + '-' + n
    n += 1
  }
  copyFileSync(lp(file), lp(target))
  return target
}

function refsDetail(hits) {
  return 'sessionIds ' + hits.sessionIds + ' / archivedSessionIds ' + hits.archivedSessionIds
    + ' / pinnedSessionIds ' + hits.pinnedSessionIds
}

/** workspace.json：过滤三个 id 数组；先备份 .bak-delete-<ts>，无 BOM 原子写 */
function processWorkspace(file, idSet, dry, stamp) {
  const kind = 'workspace'
  if (!exists(file)) return { action: { kind, path: file, ok: true, detail: '文件不存在，跳过' }, changed: 0, backup: '' }
  const text = readText(file)
  if (text === null) return { action: { kind, path: file, ok: false, detail: '读不出来，未改' }, changed: 0, backup: '' }
  let data
  try {
    data = JSON.parse(text)
  } catch (e) {
    return { action: { kind, path: file, ok: false, detail: 'JSON 解析失败，未改：' + msg(e) }, changed: 0, backup: '' }
  }
  const hits = { sessionIds: 0, archivedSessionIds: 0, pinnedSessionIds: 0 }
  const g = data && data.global
  if (g && typeof g === 'object') {
    for (const key of ['archivedSessionIds', 'pinnedSessionIds']) {
      if (!Array.isArray(g[key])) continue
      const before = g[key].length
      g[key] = g[key].filter((v) => !idSet.has(String(v)))
      hits[key] += before - g[key].length
    }
  }
  const tables = data && data.tables && data.tables.workspaces
  if (tables && typeof tables === 'object') {
    for (const ws of Object.values(tables)) {
      if (!ws || !Array.isArray(ws.sessionIds)) continue
      const before = ws.sessionIds.length
      ws.sessionIds = ws.sessionIds.filter((v) => !idSet.has(String(v)))
      hits.sessionIds += before - ws.sessionIds.length
    }
  }
  const total = hits.sessionIds + hits.archivedSessionIds + hits.pinnedSessionIds
  if (!total) return { action: { kind, path: file, ok: true, detail: '没有引用，未改' }, changed: 0, backup: '' }
  if (dry) {
    return {
      action: { kind, path: file, ok: true, detail: '会移除 ' + total + ' 个引用（' + refsDetail(hits) + '）；备份到 ' + file + '.bak-delete-' + stamp },
      changed: total,
      backup: '',
    }
  }
  const backup = backupFile(file, '.bak-delete-' + stamp)
  writeTextAtomic(file, JSON.stringify(data, null, 2) + '\n')
  return {
    action: { kind, path: file, ok: true, detail: '移除 ' + total + ' 个引用（' + refsDetail(hits) + '）；备份 ' + backup },
    changed: total,
    backup,
  }
}

/** schedule.json：target.sessionId 与 involvedSessionIds 里的旧 id → keepSessionId */
function processSchedule(file, idSet, keep, dry, stamp) {
  const kind = 'schedule'
  if (!exists(file)) return { action: { kind, path: file, ok: true, detail: '文件不存在，跳过' }, changed: 0, backup: '' }
  const text = readText(file)
  if (text === null) return { action: { kind, path: file, ok: false, detail: '读不出来，未改' }, changed: 0, backup: '' }
  let data
  try {
    data = JSON.parse(text)
  } catch (e) {
    return { action: { kind, path: file, ok: false, detail: 'JSON 解析失败，未改：' + msg(e) }, changed: 0, backup: '' }
  }
  const tasks = data && data.tables && data.tables.tasks
  if (!tasks || typeof tasks !== 'object') {
    return { action: { kind, path: file, ok: true, detail: '没有 tasks 表，未改' }, changed: 0, backup: '' }
  }
  let refs = 0
  let touched = 0
  for (const task of Object.values(tasks)) {
    if (!task || typeof task !== 'object') continue
    let hit = 0
    if (task.target && typeof task.target === 'object' && idSet.has(String(task.target.sessionId))) {
      task.target.sessionId = keep
      refs += 1
      hit += 1
    }
    if (Array.isArray(task.involvedSessionIds)) {
      const seen = new Set()
      const next = []
      for (const v of task.involvedSessionIds) {
        let id = String(v)
        if (idSet.has(id)) {
          id = keep
          refs += 1
          hit += 1
        }
        if (seen.has(id)) continue
        seen.add(id)
        next.push(id)
      }
      task.involvedSessionIds = next
    }
    if (hit) touched += 1
  }
  if (!refs) return { action: { kind, path: file, ok: true, detail: '没有引用，未改' }, changed: 0, backup: '' }
  if (dry) {
    return {
      action: { kind, path: file, ok: true, detail: '会替换 ' + refs + ' 处旧 id（' + touched + ' 条任务）→ keepSessionId；备份到 ' + file + '.bak-' + stamp },
      changed: refs,
      backup: '',
    }
  }
  const backup = backupFile(file, '.bak-' + stamp)
  writeTextAtomic(file, JSON.stringify(data, null, 2) + '\n')
  return {
    action: { kind, path: file, ok: true, detail: '替换 ' + refs + ' 处旧 id（' + touched + ' 条任务）→ keepSessionId；备份 ' + backup },
    changed: refs,
    backup,
  }
}

/** 文本替换型（五个配置 + 可选 patch）：整文件字面替换旧 id，保留原格式 */
function processText(file, kind, ids, keep, dry, stamp, extraNote = '') {
  if (!exists(file)) return { action: { kind, path: file, ok: true, detail: '文件不存在，跳过' }, changed: 0, backup: '' }
  const text = readText(file)
  if (text === null) return { action: { kind, path: file, ok: false, detail: '读不出来，未改' }, changed: 0, backup: '' }
  let out = text
  let count = 0
  for (const id of ids) {
    const parts = out.split(id)
    if (parts.length > 1) {
      count += parts.length - 1
      out = parts.join(keep)
    }
  }
  if (!count) return { action: { kind, path: file, ok: true, detail: '没有引用，未改' }, changed: 0, backup: '' }
  if (dry) {
    return {
      action: {
        kind, path: file, ok: true,
        detail: '会替换 ' + count + ' 处旧 id → keepSessionId；备份到 ' + file + '.bak-' + stamp + extraNote,
      },
      changed: count,
      backup: '',
    }
  }
  const backup = backupFile(file, '.bak-' + stamp)
  writeTextAtomic(file, out)
  return {
    action: { kind, path: file, ok: true, detail: '替换 ' + count + ' 处旧 id → keepSessionId；备份 ' + backup + extraNote },
    changed: count,
    backup,
  }
}

/**
 * 主入口。
 * @param {{
 *   root?:string, cfg?:object, sessionsRoot?:string, projcacheRoot?:string,
 *   keepSessionId?:string, sessionIds?:string[], confirm?:string,
 *   includePatch?:boolean, now?:number,
 * }} args
 */
export function applyArchive(args = {}) {
  const cfg = args.cfg && typeof args.cfg === 'object' ? args.cfg : {}
  const nowMs = Number(args.now) > 0 ? Number(args.now) : Date.now()
  const stamp = stampSecond(nowMs)

  const rootText = String(args.root || cfg.root || '').trim()
  const sessionsText = String(args.sessionsRoot || cfg.sessionsRoot || '').trim()
  const projText = String(args.projcacheRoot || cfg.projcacheRoot || '').trim()
  if (!rootText) return refuse('没有记忆根（root）：不知道隔离区放哪。')
  if (!sessionsText) return refuse('没有 sessionsRoot：不知道会话目录在哪。')
  if (!projText) return refuse('没有 projcacheRoot：不知道会话元数据在哪。')

  const root = resolve(rootText)
  const sessionsRoot = resolve(sessionsText)
  const projcacheRoot = resolve(projText)
  const home = dirname(sessionsRoot)
  if (home === parse(home).root) return refuse('sessionsRoot 太靠上（' + sessionsRoot + '），拒绝在盘根上操作。')

  // v0.10.0：保留集合是数组（也认逗号分隔字符串 / 老的单数 keepSessionId）
  const rawKeep = args.keepSessionIds !== undefined ? args.keepSessionIds : args.keepSessionId
  const keepParsed = normalizeSessionIdList(rawKeep)
  const keepIds = keepParsed.ids
  if (keepParsed.bad.length) {
    return refuse('keepSessionIds 里有不合法 id：' + keepParsed.bad.join('、') + '（只能字母数字点下划线连字符）。整次操作没有动任何东西。')
  }
  // v1.0.0：保留集合可以为空（全都不保留）。这时不写任何引用改写，只搬目录。
  // 引用改写指向主保留会话（数组第一个）
  const keep = keepIds[0] || ''

  const rawList = Array.isArray(args.sessionIds) ? args.sessionIds : []
  if (!rawList.length) return refuse('sessionIds 是空的：没有要清理的会话。', keep, keepIds)
  const ids = []
  const clashes = []
  for (const raw of rawList) {
    const id = String(raw ?? '').trim()
    if (!validSessionId(id)) {
      return refuse('sessionIds 里有不合法 id：' + (id || '（空）') + '（不能含路径分隔符或 ..）。整次操作没有动任何东西。', keep, keepIds)
    }
    if (keepIds.includes(id)) {
      clashes.push(id)
      continue
    }
    if (!ids.includes(id)) ids.push(id)
  }
  if (clashes.length) {
    return refuse('sessionIds 里混进了保留会话（' + clashes.join('、') + '）：整次操作拒绝，什么也没动。', keep, keepIds)
  }

  const confirmText = args.confirm === undefined || args.confirm === null ? '' : String(args.confirm).trim()
  const wantRun = confirmText === CONFIRM_WORD
  if (confirmText && !wantRun) {
    return refuse('confirm 必须是「删除」两个字（收到的是「' + confirmText.slice(0, 20) + '」）。整次操作没有动任何东西。', keep)
  }

  const quarantineBase = join(root, QUARANTINE_DIR)
  const quarantine = join(quarantineBase, stamp)
  if (!within(root, quarantine)) return refuse('隔离区路径越界：' + quarantine, keep)

  const found = new Map()
  for (const s of scanSessionDirs(sessionsRoot)) {
    if (!found.has(s.id)) found.set(s.id, s)
  }
  const items = []
  const missing = []
  for (const id of ids) {
    const s = found.get(id)
    if (!s || !within(sessionsRoot, s.dir)) {
      missing.push(id)
      continue
    }
    const proj = join(projcacheRoot, id + '.json')
    if (!within(projcacheRoot, proj)) {
      missing.push(id + '（projcache 路径越界）')
      continue
    }
    items.push({ id, dir: s.dir, proj, target: join(quarantine, id) })
  }
  if (missing.length) {
    return refuse('在 ' + sessionsRoot + ' 下找不到这些会话（或路径越界）：' + missing.join('、') + '。整次操作没有动任何东西。', keep)
  }

  const conflicts = items.filter((it) => exists(it.target))
  if (conflicts.length) {
    return refuse('隔离区目标已存在，拒绝覆盖：' + conflicts.map((it) => it.target).join('、') + '。整次操作没有动任何东西。', keep)
  }

  const wsFile = join(home, 'storages', 'workspace.json')
  const schFile = join(home, 'storages', 'schedule.json')
  const configFiles = CONFIG_RELS.map((rel) => join(home, rel))
  const patchFile = join(home, PATCH_REL)
  for (const f of [wsFile, schFile, patchFile, ...configFiles]) {
    if (!within(home, f)) return refuse('目标文件越界（不在 DSH 家目录 ' + home + ' 内）：' + f, keep)
  }

  const dry = !wantRun
  const idSet = new Set(ids)
  const actions = []
  const summary = emptySummary()
  const push = (kind, path, ok, detail) => {
    actions.push({ kind, path, ok: Boolean(ok), detail: String(detail) })
    summary.total += 1
    if (!ok) summary.failed += 1
    return Boolean(ok)
  }

  // ── 1) 会话目录 → 隔离区（不是硬删） ──
  for (const it of items) {
    if (dry) {
      summary.movedDirs += 1
      push('session-move', it.dir, true,
        '会整体移到 ' + it.target + (sameVolume(it.dir, it.target) ? '（同盘 rename）' : '（跨盘：先复制再删源）'))
      continue
    }
    try {
      const how = moveTree(it.dir, it.target)
      summary.movedDirs += 1
      push('session-move', it.dir, true, '已移到 ' + it.target + (how === 'copy' ? '（跨盘复制后删源）' : '（rename）'))
    } catch (e) {
      push('session-move', it.dir, false, '移动失败，目录还在原地：' + msg(e))
    }
  }

  // ── 2) projcache → 隔离区同名目录下 ──
  for (const it of items) {
    const pjTarget = join(it.target, it.id + '.json')
    if (!exists(it.proj)) {
      push('projcache-move', it.proj, true, '没有 projcache 文件，跳过')
      continue
    }
    if (dry) {
      summary.movedProjcache += 1
      push('projcache-move', it.proj, true, '会移到 ' + pjTarget)
      continue
    }
    if (!exists(it.target)) {
      push('projcache-move', it.proj, false, '会话目录没移成功，projcache 留在原地：' + it.proj)
      continue
    }
    try {
      if (exists(pjTarget)) throw new Error('目标已存在：' + pjTarget)
      moveFile(it.proj, pjTarget)
      summary.movedProjcache += 1
      push('projcache-move', it.proj, true, '已移到 ' + pjTarget)
    } catch (e) {
      push('projcache-move', it.proj, false, '移动失败，文件还在原地：' + msg(e))
    }
  }

  // 有目录没搬走就停手：目录还在、引用却改到 keep，会留下孤儿会话
  if (!dry && actions.some((a) => a.kind === 'session-move' && !a.ok)) {
    push('abort', quarantine, false, '有会话目录没搬走，引用清理停手；先修好目录再重跑')
    return {
      ok: false,
      dryRun: false,
      note: buildNote({ dry: false, summary, actions, quarantine, keep, includePatch: args.includePatch === true }),
      keepSessionId: keep,
      keepSessionIds: keepIds,
      quarantineDir: quarantine,
      actions,
      summary,
    }
  }

  // ── 3) workspace.json ──
  {
    const r = processWorkspace(wsFile, idSet, dry, stamp)
    summary.changedRefs += r.changed
    if (r.backup) summary.backups.push(r.backup)
    push(r.action.kind, r.action.path, r.action.ok, r.action.detail)
  }

  // ── 4-6) 引用改写：没有保留会话就整段跳过（不把旧 id 替换成空字符串） ──
  if (!keep) {
    push('rewrite-skipped', quarantine, true,
      '没有保留会话（keepSessionIds 为空）：跳过 schedule.json / 插件配置 / cordis.patch.yml 的引用改写')
  } else {
    // ── 4) schedule.json（旧 id → keepSessionId） ──
    {
      const r = processSchedule(schFile, idSet, keep, dry, stamp)
      summary.changedRefs += r.changed
      if (r.backup) summary.backups.push(r.backup)
      push(r.action.kind, r.action.path, r.action.ok, r.action.detail)
    }

    // ── 5) 五个插件配置 ──
    for (const f of configFiles) {
      const r = processText(f, 'config', ids, keep, dry, stamp)
      summary.changedRefs += r.changed
      if (r.backup) summary.backups.push(r.backup)
      push(r.action.kind, r.action.path, r.action.ok, r.action.detail)
    }

    // ── 6) cordis.patch.yml：默认不碰 ──
    if (args.includePatch === true) {
      const r = processText(patchFile, 'patch', ids, keep, dry, stamp, '；改完要重启 DSH，运行中改它有 HMR 恢复风险')
      summary.changedRefs += r.changed
      if (r.backup) summary.backups.push(r.backup)
      if (r.changed) summary.needRestart = true
      push(r.action.kind, r.action.path, r.action.ok, r.action.detail)
    }
  }

  const note = buildNote({ dry, summary, actions, quarantine, keep, includePatch: args.includePatch === true })
  return {
    ok: summary.failed === 0,
    dryRun: dry,
    note,
    keepSessionId: keep,
    keepSessionIds: keepIds,
    quarantineDir: quarantine,
    actions,
    summary,
  }
}

function buildNote({ dry, summary, actions, quarantine, keep, includePatch }) {
  const lines = []
  lines.push(dry ? '预演（confirm 不是「删除」）：只算不动，下面每一步都还没执行。' : '已执行（confirm =「删除」）。')
  const counts = (dry ? '会移动' : '移动') + '会话目录 ' + summary.movedDirs + ' 个 / projcache ' + summary.movedProjcache
    + ' 个 / ' + (dry ? '会改' : '改') + '引用 ' + summary.changedRefs + ' 处'
  lines.push(counts + (summary.failed ? '；有 ' + summary.failed + ' 个动作失败（见下面 ✗）' : ''))
  lines.push('隔离区：' + quarantine + (dry ? '（还没建）' : ''))
  lines.push(dry
    ? '备份：执行时会先备份 ' + (summary.backups.length ? summary.backups.length : '（待定）') + ' 个文件'
    : '备份：' + (summary.backups.length ? summary.backups.length + ' 个文件（见各行动作）' : '没有改动，没备份'))
  if (includePatch) {
    lines.push(summary.needRestart
      ? '⚠️ 改了 profiles\\desktop\\cordis.patch.yml：要重启 DSH 才生效；运行中改它有 HMR 致命恢复风险。'
      : 'cordis.patch.yml 开关开着，但里面没有旧 id，未改，不需要重启。')
  } else {
    lines.push('cordis.patch.yml 默认不动（includePatch=false）。')
  }
  lines.push(keep
    ? 'keepSessionId ' + keep + ' 没动；关系.md / 日记 / 摘要 / 原文 / 记忆库 都没碰。'
    : '没有保留会话（keepSessionIds 为空）：引用改写整段跳过，schedule.json / 插件配置 / cordis.patch.yml 原样不动；关系.md / 日记 / 摘要 / 原文 / 记忆库 都没碰。')
  lines.push('')
  for (const a of actions) lines.push((a.ok ? '✓ ' : '✗ ') + a.kind + '  ' + a.path + ' — ' + a.detail)
  return lines.join('\n')
}
