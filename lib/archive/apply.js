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
 *   - v2.4.0 起：有内容的会话（有轮数、不是子代理 / 空会话）必须有**合格**归档件才许删：
 *     清单 verified=true → 核对当前产物；老归档（无 verified）→ 宽检；检查不通过则整次拒绝；
 *   - profiles\desktop\cordis.patch.yml 默认不碰，只有 includePatch === true 才改，并标记需要重启；
 *   - 所有会话/projcache 路径必须落在 sessionsRoot / projcacheRoot 里，越界拒绝；
 *   - 写文件一律 UTF-8 无 BOM、同目录临时文件 + rename；改之前先备份。
 */

import { copyFileSync, readdirSync, renameSync, rmSync, statSync } from 'node:fs'
import { dirname, join, parse, resolve, sep } from 'node:path'
import { ensureDir, exists, isFile, lp, readJson, readText, sizeOf, writeTextAtomic } from './longpath.js'
import { classifySession, firstUserPrompt, readLogHeader, readProjcache, scanSessionDirs, shortId } from './meta.js'
import { validSessionId } from './archive.js'
import { normalizeSessionIdList } from './settings.js'
import { acquireLock } from '../core/lock.js'
import { startJournal, pendingJournals, fileStats } from './journal.js'

export const CONFIRM_WORD = '删除'
export const QUARANTINE_DIR = '_quarantine'
/** 归档产物的目录（相对记忆根） */
export const ARCHIVE_DIR = '原文'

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
    // v1.0.5：符号链接不再静默跳过（跳过之后再删源等于丢数据），直接拒绝整次搬移
    if (ent.isSymbolicLink()) throw new Error('目录里有符号链接，跨盘搬移暂不支持：' + s)
    if (ent.isDirectory()) copyTree(s, d)
    else if (ent.isFile()) copyFileSync(lp(s), lp(d))
  }
}

function rmTree(p) {
  rmSync(lp(p), { recursive: true, force: true })
}

/** 目录统计：文件数 + 总字节（不跟符号链接；与 quarantine 的 treeStats 同一口径） */
export function treeStats(dir) {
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
      let size = 0
      try { size = statSync(lp(p)).size } catch { size = 0 }
      bytes += size
      files += 1
    }
  }
  return { bytes, files }
}

/** 跨盘复制后的校验：文件数 + 总字节，不一致就不许删源 */
export function verifyTreeStats(src, dest) {
  const a = treeStats(src)
  const b = treeStats(dest)
  if (a.bytes !== b.bytes || a.files !== b.files) {
    return {
      ok: false,
      error: '跨盘复制后校验不一致（源 ' + a.files + ' 个文件 / ' + a.bytes + ' 字节，目标 '
        + b.files + ' 个 / ' + b.bytes + ' 字节），源一个字节都没删',
      src: a,
      dest: b,
    }
  }
  return { ok: true, src: a, dest: b }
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
  // v1.0.5：复制失败或校验不一致时，清掉半截目标、保留源
  try {
    copyTree(src, dest)
  } catch (e) {
    try { rmTree(dest) } catch { /* 目标清不掉也不能动源 */ }
    throw e
  }
  const v = verifyTreeStats(src, dest)
  if (!v.ok) {
    try { rmTree(dest) } catch { /* 同上 */ }
    throw new Error(v.error)
  }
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
  // v1.0.5：跨盘复制单个文件也要先校验大小，不一致就删目标、留源
  let srcSize = 0
  let destSize = 0
  try { srcSize = statSync(lp(src)).size } catch { srcSize = -1 }
  try { destSize = statSync(lp(dest)).size } catch { destSize = -1 }
  if (srcSize !== destSize) {
    try { rmSync(lp(dest), { force: true }) } catch { /* 目标删不掉也不能删源 */ }
    throw new Error('跨盘复制后大小不一致（源 ' + srcSize + ' 字节 / 目标 ' + destSize + ' 字节），源没删')
  }
  rmSync(lp(src), { force: true })
}

/** 清单里这个会话的归档条目（新的日子优先）；没有返回 null */
function manifestEntryFor(root, sessionId) {
  const workDir = join(root, '.work')
  let names = []
  try { names = readdirSync(lp(workDir)) } catch { names = [] }
  // manifest-<YYYYMMDD>.json，新的日子优先
  const manifests = names.filter((n) => /^manifest-\d{8}\.json$/.test(n)).sort().reverse()
  for (const n of manifests) {
    const m = readJson(join(workDir, n))
    const entries = m && Array.isArray(m.entries) ? m.entries : []
    const hit = entries.find((e) => e && String(e.sessionId) === sessionId)
    if (hit) return hit
  }
  return null
}

/** 没有清单时按归档命名规则兜底：原文/<日期>_<标题>_<id 后 6 位>.jsonl */
function namedJsonlFor(root, sessionId) {
  const dir = join(root, ARCHIVE_DIR)
  let files = []
  try { files = readdirSync(lp(dir)) } catch { return '' }
  const suffix = '_' + shortId(sessionId) + '.jsonl'
  const hit = files.filter((n) => n.endsWith(suffix)).sort()[0]
  if (!hit) return ''
  const p = join(dir, hit)
  return within(root, p) && exists(p) ? p : ''
}

/** 宽检（老归档没做过自检）：jsonl 存在且 > 1024 字节、md 存在且非空 */
function wideCheck(jsonl, md) {
  if (!jsonl || !exists(jsonl)) return { ok: false, reason: '原文 jsonl 不在' }
  const jb = sizeOf(jsonl)
  if (jb <= 1024) return { ok: false, reason: '原文 jsonl 只有 ' + jb + ' 字节（≤ 1024），不像完整归档' }
  if (!md || !exists(md)) return { ok: false, reason: '原文 md 不在' }
  if (sizeOf(md) <= 0) return { ok: false, reason: '原文 md 是空文件' }
  return { ok: true, reason: '' }
}

/**
 * v2.4.0：归档件状态，三种情况分开看：
 *   verified —— 自检通过，两个原文文件仍存在、非空，并匹配清单记录的字节数；
 *   legacy   —— 老归档：清单里没这个会话 / entry 里没有 verified 字段，降级宽检（jsonl > 1024、md 非空）；
 *   bad      —— 自检没过、已自检的文件缺失或尺寸变化、或宽检失败。
 * @returns {{state:'verified'|'legacy'|'bad', jsonl:string, md:string, reason:string}}
 */
export function archiveStateFor(root, sessionId) {
  const entry = manifestEntryFor(root, sessionId)
  if (entry) {
    const files = entry.files && typeof entry.files === 'object' ? entry.files : {}
    const jsonl = files.jsonl ? join(root, String(files.jsonl)) : ''
    const md = files.md ? join(root, String(files.md)) : ''
    if (entry.verified === true) {
      if (!jsonl || !within(root, jsonl) || !isFile(jsonl)) {
        return { state: 'bad', jsonl, md, reason: '清单说自检过了，但原文 jsonl 找不到了' }
      }
      if (!md || !within(root, md) || !isFile(md)) {
        return { state: 'bad', jsonl, md, reason: '清单说自检过了，但原文 md 找不到了' }
      }
      for (const [kind, path] of [['jsonl', jsonl], ['md', md]]) {
        const size = sizeOf(path)
        const expected = entry.bytes?.[kind]
        if (size <= 0 || (Number.isSafeInteger(expected) && size !== expected)) {
          return { state: 'bad', jsonl, md, reason: '原文 ' + kind + ' 字节数与自检时不一致，请重新归档' }
        }
      }
      return { state: 'verified', jsonl, md, reason: '' }
    }
    if (Object.prototype.hasOwnProperty.call(entry, 'verified')) {
      return { state: 'bad', jsonl, md, reason: '归档自检没过（清单里 verified=false），归档不完整' }
    }
    // 老归档：entry 里没有 verified 字段
    const wide = wideCheck(jsonl, md)
    return { state: wide.ok ? 'legacy' : 'bad', jsonl, md, reason: wide.reason }
  }
  // 连清单都没有：按命名规则找 jsonl，同名 .md 一起看
  const jsonl = namedJsonlFor(root, sessionId)
  const md = jsonl ? jsonl.replace(/\.jsonl$/i, '.md') : ''
  const wide = wideCheck(jsonl, md)
  return { state: wide.ok ? 'legacy' : 'bad', jsonl, md, reason: wide.reason }
}

/**
 * v2.4.0：这个会话要不要归档件？
 * 只有「有轮数且不是子代理 / 空会话」的才要——子代理只留 digest、空会话没内容，
 * 它们按规矩不归档，不能因为没归档件就拦掉。判定直接复用 plan 那套 classifySession，别另起一套。
 * 轮数读不到时算"未知"，按需要归档处理（保守），不默认豁免。
 * @returns {{need:boolean, kind:'content'|'empty'|'subagent', turns:number, turnsKnown:boolean}}
 */
export function archiveNeedOf({ id, dir, log, bytes, projcacheRoot }) {
  const projcache = readProjcache(projcacheRoot, id)
  const header = readLogHeader(log)
  // v2.4.0：轮数只认 projcache 里读到的数字；读不到（缺文件 / 坏 JSON / 没 sessionStats）算"未知"，
  // 未知按"需要归档"处理（保守），只有明确读到 0 或者是子代理 / 空会话才豁免
  const turnsKnown = Boolean(projcache && projcache.turnsKnown)
  const turns = projcache ? projcache.turns : 0
  let title = projcache && projcache.title ? projcache.title : ''
  if (!title && header && header.origin !== 'subagent') title = firstUserPrompt(dir)
  const cls = classifySession({ id, bytes, header, projcache, dir, title })
  if (cls.class === '空会话') return { need: false, kind: 'empty', turns, turnsKnown }
  if (cls.class === '子代理') return { need: false, kind: 'subagent', turns, turnsKnown }
  return { need: !turnsKnown || turns > 0, kind: 'content', turns, turnsKnown }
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

/**
 * 最小 YAML 校验：只覆盖 cordis.patch.yml 这类「列表 + 键值」子集。
 * 不引依赖；目的不是完整解析，而是拦住写回后明显坏掉的文件（Tab 缩进、引号不成对、行结构不像 YAML）。
 * @returns {{ok:boolean, error?:string}}
 */
export function validateYamlText(text) {
  const lines = String(text ?? '').split(/\r?\n/)
  for (let i = 0; i < lines.length; i += 1) {
    const raw = lines[i]
    if (!raw.trim()) continue
    if (/^[ \t]*#/.test(raw)) continue
    if (/^\s*\t/.test(raw)) return { ok: false, error: '第 ' + (i + 1) + ' 行用 Tab 缩进' }
    // 去掉行尾注释再检查引号（不处理引号内的 #，够用）
    const body = raw.replace(/\s+#.*$/, '')
    const singles = (body.match(/'/g) || []).length
    const doubles = (body.match(/"/g) || []).length
    if (singles % 2 !== 0 || doubles % 2 !== 0) return { ok: false, error: '第 ' + (i + 1) + ' 行引号不成对' }
    const t = body.trim()
    if (!t) continue
    if (t === '---' || t === '...') continue
    if (/^-\s*(\S.*)?$/.test(t)) continue
    if (/^[A-Za-z0-9_.-]+:(\s.*)?$/.test(t)) continue
    return { ok: false, error: '第 ' + (i + 1) + ' 行不像 YAML 的键值或列表项：' + t.slice(0, 40) }
  }
  return { ok: true }
}

/** 文本替换型（五个配置 + 可选 patch）：整文件字面替换旧 id，保留原格式 */
function processText(file, kind, ids, keep, dry, stamp, extraNote = '', validate = null) {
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
  // v1.0.5：写回前先校验（目前只给 cordis.patch.yml 用）；校验不过文件一个字节都不动
  if (typeof validate === 'function') {
    const v = validate(out)
    if (!v || v.ok !== true) {
      return {
        action: { kind, path: file, ok: false, detail: '写回前校验失败，文件没动：' + (v && v.error ? v.error : '未知原因') },
        changed: 0,
        backup: '',
      }
    }
  }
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
 *   protectSessionIds?:string[]|string,   // 受保护（正在运行）的会话，出现在 sessionIds 里就整次拒绝
 *   allowEmptyKeep?:boolean,              // 显式允许"一个保留都没有"（默认拒绝）
 *   autoProtectCurrent?:boolean,          // v1.0.6：工具层是否自动把执行中的会话加进保护集（只在 note 里说明）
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
  const autoProtectCurrent = args.autoProtectCurrent !== false
  if (home === parse(home).root) return refuse('sessionsRoot 太靠上（' + sessionsRoot + '），拒绝在盘根上操作。')

  // v0.10.0：保留集合是数组（也认逗号分隔字符串 / 老的单数 keepSessionId）
  const rawKeep = args.keepSessionIds !== undefined ? args.keepSessionIds : args.keepSessionId
  const keepParsed = normalizeSessionIdList(rawKeep)
  const keepIds = keepParsed.ids
  if (keepParsed.bad.length) {
    return refuse('keepSessionIds 里有不合法 id：' + keepParsed.bad.join('、') + '（只能字母数字点下划线连字符）。整次操作没有动任何东西。')
  }
  // 引用改写指向主保留会话（数组第一个）
  const keep = keepIds[0] || ''
  // v1.0.5：空保留默认拒绝（v1.0.0 放行过，风险太大）；显式 allowEmptyKeep 才走"全不保留、跳过引用改写"的老路
  if (!keep && args.allowEmptyKeep !== true) {
    return refuse('保留集合为空（keepSessionIds 为空）：默认拒绝，至少要留一个会话。确实要全不保留，显式传 allowEmptyKeep:true。')
  }
  // v1.0.5：受保护会话（正在运行的会话）不许出现在 sessionIds 里
  const protectParsed = normalizeSessionIdList(args.protectSessionIds !== undefined ? args.protectSessionIds : args.protectSessionId)
  if (protectParsed.bad.length) {
    return refuse('protectSessionIds 里有不合法 id：' + protectParsed.bad.join('、') + '。整次操作没有动任何东西。')
  }
  const protectIds = protectParsed.ids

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
  if (protectIds.length) {
    const hits = ids.filter((id) => protectIds.includes(id))
    if (hits.length) {
      return refuse('sessionIds 里包含受保护的会话（' + hits.join('、') + '）：它们正在运行，整次拒绝，什么也没动。', keep, keepIds)
    }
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
    items.push({ id, dir: s.dir, log: s.log, bytes: s.bytes, proj, target: join(quarantine, id) })
  }
  // v1.1：缺失的会话不再整次拒绝——记一条，其他照常处理（Scenario 3）
  if (!items.length) {
    return refuse('这些会话都找不到（或路径越界）：' + missing.join('、') + '。整次操作没有动任何东西。', keep, keepIds)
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

  // v1.1：有未完成的 journal（上次崩溃）就先恢复，不叠着跑
  const pending = pendingJournals(root)
  if (pending.length) {
    return refuse('还有未完成的 journal（' + pending.length + ' 份）：先跑 mem_archive_recover（confirm:"恢复"）再 apply。\n'
      + pending.map((x) => '· ' + x.path).join('\n'), keep, keepIds)
  }

  // v2.4.0：删除前先确认归档件合格（自检过 / 老归档宽检）；只有有内容的会话才要，空会话 / 子代理不归档
  const needCount = { content: 0, exempt: 0 }
  const archiveProblems = []
  const legacyPassed = []
  for (const it of items) {
    const info = archiveNeedOf({ id: it.id, dir: it.dir, log: it.log, bytes: it.bytes, projcacheRoot })
    if (!info.need) {
      needCount.exempt += 1
      continue
    }
    needCount.content += 1
    const st = archiveStateFor(root, it.id)
    if (st.state === 'verified') continue
    if (st.state === 'legacy') {
      legacyPassed.push(it.id)
      continue
    }
    archiveProblems.push(it.id + '（' + st.reason + '）')
  }
  if (archiveProblems.length) {
    return refuse('这次要移动 ' + items.length + ' 个会话：其中 ' + needCount.content + ' 个是有内容的会话（要有合格归档件）、'
      + needCount.exempt + ' 个是空会话 / 子代理（不受此限）。有内容的会话里有 ' + archiveProblems.length + ' 个的归档不合格：'
      + archiveProblems.join('；') + '。先跑 mem_archive_session 重新归档，再回来删除；整次操作没有动任何东西。', keep, keepIds)
  }

  const moveIds = items.map((it) => it.id)
  const idSet = new Set(moveIds)
  const actions = []
  const summary = emptySummary()
  const push = (kind, path, ok, detail) => {
    actions.push({ kind, path, ok: Boolean(ok), detail: String(detail) })
    summary.total += 1
    if (!ok) summary.failed += 1
    return Boolean(ok)
  }
  if (legacyPassed.length) {
    push('archive-check', join(root, ARCHIVE_DIR), true,
      '这些归档没做过自检（清单里没有 verified，按宽检放行）：' + legacyPassed.join('、'))
  }
  if (missing.length) {
    push('session-missing', missing.join('、'), false,
      '在 ' + sessionsRoot + ' 下找不到这些会话，跳过（不影响其他会话）')
  }

  let lock = null
  let journal = null
  let step = 0
  let movedCount = 0
  const crashAfter = Number(process.env.TABU_CRASH_AFTER_MOVES || 0)
  const jStep = (op, source, target, status, before, after, extra = {}) => {
    if (!journal) return
    step += 1
    const entry = { step, op, source, target, status }
    if (before) { entry.sizeBefore = before.size; entry.shaBefore = before.hash }
    if (after) { entry.sizeAfter = after.size; entry.shaAfter = after.hash }
    journal.append({ ...entry, ...extra })
  }

  try {
    if (!dry) {
      try {
        lock = acquireLock(join(root, '.work'), { purpose: 'apply', ttlMs: 120000, heartbeatMs: 20000 })
      } catch (e) {
        return refuse('拿不到 apply 锁（另一个整理 / 写入正在进行）：' + msg(e), keep, keepIds)
      }
      journal = startJournal(root, { kind: 'apply', args: { sessionIds: moveIds, keepSessionIds: keepIds, stamp } })
    }

    // ── 1) 会话目录 → 隔离区（不是硬删；每步先 pending 再 done） ──
    for (const it of items) {
      if (dry) {
        summary.movedDirs += 1
        push('session-move', it.dir, true,
          '会整体移到 ' + it.target + (sameVolume(it.dir, it.target) ? '（同盘 rename）' : '（跨盘：先复制再删源）'))
        continue
      }
      const before = fileStats(it.dir)
      step += 1
      const thisStep = step
      if (journal) {
        journal.append({ step: thisStep, op: 'move', source: it.dir, target: it.target, status: 'pending', sizeBefore: before.size, shaBefore: before.hash })
      }
      try {
        const how = moveTree(it.dir, it.target)
        const after = fileStats(it.target)
        if (journal) {
          journal.append({ step: thisStep, op: 'move', source: it.dir, target: it.target, status: 'done', sizeBefore: before.size, shaBefore: before.hash, sizeAfter: after.size, shaAfter: after.hash })
        }
        summary.movedDirs += 1
        push('session-move', it.dir, true, '已移到 ' + it.target + (how === 'copy' ? '（跨盘复制后删源）' : '（rename）'))
        movedCount += 1
        // 测试专用崩溃注入：跑完第 N 个 move 直接退出（Scenario 5）
        if (crashAfter > 0 && movedCount >= crashAfter) process.exit(9)
      } catch (e) {
        if (journal) {
          journal.append({ step: thisStep, op: 'move', source: it.dir, target: it.target, status: 'failed', sizeBefore: before.size, shaBefore: before.hash, error: msg(e) })
        }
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
      const before = fileStats(it.proj)
      step += 1
      const thisStep = step
      if (journal) {
        journal.append({ step: thisStep, op: 'move', source: it.proj, target: pjTarget, status: 'pending', sizeBefore: before.size, shaBefore: before.hash })
      }
      try {
        if (exists(pjTarget)) throw new Error('目标已存在：' + pjTarget)
        moveFile(it.proj, pjTarget)
        const after = fileStats(pjTarget)
        if (journal) {
          journal.append({ step: thisStep, op: 'move', source: it.proj, target: pjTarget, status: 'done', sizeBefore: before.size, shaBefore: before.hash, sizeAfter: after.size, shaAfter: after.hash })
        }
        summary.movedProjcache += 1
        push('projcache-move', it.proj, true, '已移到 ' + pjTarget)
      } catch (e) {
        if (journal) {
          journal.append({ step: thisStep, op: 'move', source: it.proj, target: pjTarget, status: 'failed', sizeBefore: before.size, shaBefore: before.hash, error: msg(e) })
        }
        push('projcache-move', it.proj, false, '移动失败，文件还在原地：' + msg(e))
      }
    }

    // 有目录没搬走就停手：目录还在、引用却改到 keep，会留下孤儿会话
    if (!dry && actions.some((a) => a.kind === 'session-move' && !a.ok)) {
      push('abort', quarantine, false, '有会话目录没搬走，引用清理停手；先修好目录再重跑（journal 已留着，可 recover）')
      return {
        ok: false,
        dryRun: false,
        note: buildNote({ dry: false, summary, actions, quarantine, keep, includePatch: args.includePatch === true, autoProtectCurrent }),
        keepSessionId: keep,
        keepSessionIds: keepIds,
        quarantineDir: quarantine,
        actions,
        summary,
        autoProtectCurrent,
      }
    }

    if (journal) {
      step += 1
      journal.append({ step, op: 'verify', status: 'done', detail: { moved: summary.movedDirs, proj: summary.movedProjcache } })
    }

    // v1.1：引用改写也记 journal（写前 pending、写后 done；崩溃后 recover 会判 manual）
    const runRef = (file, fn) => {
      if (!journal) return fn()
      const before = fileStats(file)
      step += 1
      const thisStep = step
      journal.append({ step: thisStep, op: 'rewrite', source: file, target: file, status: 'pending', sizeBefore: before.size, shaBefore: before.hash })
      const r = fn()
      const ok = r && r.action ? r.action.ok !== false : true
      const after = fileStats(file)
      journal.append({ step: thisStep, op: 'rewrite', source: file, target: file, status: ok ? 'done' : 'failed', sizeAfter: after.size, shaAfter: after.hash })
      return r
    }

    // ── 3) workspace.json ──
    {
      const r = runRef(wsFile, () => processWorkspace(wsFile, idSet, dry, stamp))
      summary.changedRefs += r.changed
      if (r.backup) summary.backups.push(r.backup)
      push(r.action.kind, r.action.path, r.action.ok, r.action.detail)
    }

    // ── 4-6) 引用改写：没有保留会话就整段跳过（不把旧 id 替换成空字符串） ──
    if (!keep) {
      push('rewrite-skipped', quarantine, true,
        '没有保留会话（keepSessionIds 为空）：跳过 schedule.json / 插件配置 / cordis.patch.yml 的引用改写')
    } else {
      {
        const r = runRef(schFile, () => processSchedule(schFile, idSet, keep, dry, stamp))
        summary.changedRefs += r.changed
        if (r.backup) summary.backups.push(r.backup)
        push(r.action.kind, r.action.path, r.action.ok, r.action.detail)
      }
      for (const f of configFiles) {
        const r = runRef(f, () => processText(f, 'config', moveIds, keep, dry, stamp))
        summary.changedRefs += r.changed
        if (r.backup) summary.backups.push(r.backup)
        push(r.action.kind, r.action.path, r.action.ok, r.action.detail)
      }
      if (args.includePatch === true) {
        const r = runRef(patchFile, () => processText(patchFile, 'patch', moveIds, keep, dry, stamp, '；改完要重启 DSH，运行中改它有 HMR 恢复风险', validateYamlText))
        summary.changedRefs += r.changed
        if (r.backup) summary.backups.push(r.backup)
        if (r.changed) summary.needRestart = true
        push(r.action.kind, r.action.path, r.action.ok, r.action.detail)
      }
    }

    // 只有全部成功才 commit；有失败就留着 journal，等 recover 或人工
    if (journal && summary.failed === 0) journal.commit()

    const note = buildNote({ dry, summary, actions, quarantine, keep, includePatch: args.includePatch === true, autoProtectCurrent })
      + (journal && summary.failed ? '\n\njournal 未 commit：' + journal.path + '（先 mem_archive_recover）' : '')
    return {
      ok: summary.failed === 0,
      dryRun: dry,
      note,
      keepSessionId: keep,
      keepSessionIds: keepIds,
      quarantineDir: quarantine,
      actions,
      summary,
      autoProtectCurrent,
      journalPath: journal ? journal.path : '',
    }
  } finally {
    if (lock) lock.release()
  }
}

function buildNote({ dry, summary, actions, quarantine, keep, includePatch, autoProtectCurrent = true }) {
  const lines = []
  lines.push(dry ? '预演（confirm 不是「删除」）：只算不动，下面每一步都还没执行。' : '已执行（confirm =「删除」）。')
  lines.push('自动保护当前会话：' + (autoProtectCurrent
    ? '开（工具会把正在执行的会话加进保护集）'
    : '关（执行中的会话不会自动保护；把它列进 sessionIds 会把正在跑的日志搬走）'))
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
