/**
 * mem_archive_session：整理准备层的第 2 步，**只落文件，不删原会话**。
 *
 * 产物（相对记忆根）：
 *   原文\<YYYY-MM-DD>_<标题40字>_<id后6位>.jsonl   解压后的无损事件流
 *   原文\<同名>.md                                可读转写（工具输出每条 800 字 + 原长度）
 *   .work\<同名>.digest.md                        写摘要用的压缩素材（≤ digestBudget）
 *   .work\manifest-<YYYYMMDD>.json                当天归档清单（按 sessionId 幂等合并）
 *
 * v2.4.0：落完文件先自检（jsonl 行数对不上事件、md 转写太小 = 半成品），不过就抛错；
 * 抛错时半成品与半截文件都留着排查，原会话目录一个字节都不动。
 *
 * 不碰 session_projcache / workspace.json / schedule.json / 插件配置，也不删任何目录。
 */

import { StringDecoder } from 'node:string_decoder'
import { dirname, join } from 'node:path'
import { close, ensureDir, ensureRoot, exists, openWrite, readJson, renameOver, sizeOf, tmpPathFor, writeChunk, writeTextAtomic } from './longpath.js'
import { iterateChunks } from './zstd.js'
import { countSession, writeDigest, writeTranscript } from './transcript.js'
import {
  dateOf, dateTimeOf, firstUserPrompt, readLogHeader, readProjcache, safeTitle,
  scanSessionDirs, shortId, stampDay,
} from './meta.js'

const CONFIRM_HINT = '要传 confirm: true 才会落文件；这一版只归档，不删原会话。'

function bad(note) {
  return { ok: false, note, sessionId: '', title: '', files: [], events: 0, turns: 0, jsonlLines: 0, digestBytes: 0 }
}

/** 校验 sessionId，不允许拿它当路径用 */
export function validSessionId(id) {
  const s = String(id ?? '')
  if (!s || s.length > 200) return false
  if (s.includes('..') || s.includes('/') || s.includes('\\')) return false
  return /^[A-Za-z0-9][A-Za-z0-9._-]*$/.test(s)
}

/**
 * 解压写 jsonl（原样字节，不重排、不加行尾），同时数行数。
 * @returns {{lines:number, bytes:number, endsWithNewline:boolean}}
 */
export function writeJsonl(logPath, target) {
  ensureDir(dirname(target))
  const tmp = tmpPathFor(target)
  const fd = openWrite(tmp)
  const decoder = new StringDecoder('utf8')
  let rest = ''
  let lines = 0
  let bytes = 0
  let lastByte = -1
  try {
    for (const chunk of iterateChunks(logPath)) {
      writeChunk(fd, chunk)
      bytes += chunk.length
      if (chunk.length) lastByte = chunk[chunk.length - 1]
      rest += decoder.write(chunk)
      let idx
      while ((idx = rest.indexOf('\n')) >= 0) {
        const line = rest.slice(0, idx).replace(/\r$/, '')
        rest = rest.slice(idx + 1)
        if (line.trim()) lines += 1
      }
    }
    rest += decoder.end()
    if (rest.trim()) lines += 1
  } finally {
    close(fd)
  }
  renameOver(tmp, target)
  return { lines, bytes, endsWithNewline: lastByte === 0x0a }
}

/**
 * 转写 md 的合格线：随事件数线性缩放，不封顶（封顶会放走长会话的截断）。
 * 实测参考：5960 事件的会话转写约 900 KB（≈150 字节/事件），4 事件的小会话约 273 字节；
 * 每事件 8 字节、下限 64，对两边都留了余量，又不会把真截断放过去。
 */
export function minMdBytes(events) {
  const n = Number(events) > 0 ? Number(events) : 0
  return Math.max(64, n * 8)
}

/**
 * 归档后的自检：行数对不上事件（差 > 1）或 md 转写小于 minMdBytes(events) → 抛错。
 * 只看产物，不删任何文件、不动原会话目录——半成品留着排查。
 * 历史上有 events=3573 / 行数=3574 的情况，差 1 算正常，所以阈值是 > 1。
 * @returns {{verified:true, mdBytes:number, minMd:number}}
 */
export function verifyArchive({ sessionId, events, jsonlPath, jsonlLines, mdPath }) {
  const head = '归档不完整，已保留原会话：' + sessionId
    + '（事件 ' + events + '，原文 jsonl 实际 ' + jsonlLines + ' 行）'
  const keepHint = '半成品文件没删，留着排查：'
  const diff = Math.abs(Number(jsonlLines) - Number(events))
  if (diff > 1) {
    throw new Error(head + '，差了 ' + diff + ' 行（> 1，行数与事件对不上）。' + keepHint + jsonlPath)
  }
  const minMd = minMdBytes(events)
  const mdBytes = exists(mdPath) ? sizeOf(mdPath) : -1
  if (mdBytes < minMd) {
    throw new Error(head + '：md 转写' + (mdBytes < 0 ? '不存在' : '只有 ' + mdBytes + ' 字节')
      + '（阈值 ' + minMd + ' 字节 = 每事件 8 字节、下限 64）。' + keepHint + mdPath)
  }
  return { verified: true, mdBytes, minMd }
}

/** manifest 文件（当天） */
export function manifestPath(root, now = Date.now()) {
  return join(root, '.work', 'manifest-' + stampDay(now) + '.json')
}

export function readManifest(file) {
  const raw = readJson(file)
  if (raw && Array.isArray(raw.entries)) return raw
  return { version: 1, date: '', generatedAt: '', entries: [] }
}

export function writeManifest(file, manifest) {
  writeTextAtomic(file, JSON.stringify(manifest, null, 2) + '\n')
  return file
}

/**
 * 归档一个会话。
 * @param {string} root 记忆根
 * @param {{sessionsRoot:string, projcacheRoot:string, digestBudget:number}} cfg
 * @param {{sessionId:string, sessionsRoot?:string, confirm:boolean, now?:number}} args
 */
export function archiveSession(root, cfg, args) {
  const sessionId = String(args?.sessionId ?? '').trim()
  const now = Number(args?.now) > 0 ? Number(args.now) : Date.now()
  if (args?.confirm !== true) return bad(CONFIRM_HINT)
  if (!validSessionId(sessionId)) return bad('sessionId 不合法：' + (sessionId || '（空）'))

  const sessionsRoot = String(args?.sessionsRoot || cfg.sessionsRoot)
  const found = scanSessionDirs(sessionsRoot).find((s) => s.id === sessionId)
  if (!found) return bad('在 ' + sessionsRoot + ' 下找不到会话：' + sessionId)

  const projcache = readProjcache(cfg.projcacheRoot, sessionId)
  const header = readLogHeader(found.log)
  let title = (projcache && projcache.title) || ''
  if (!title) title = firstUserPrompt(found.dir) || '无标题'
  const createdAt = (header && header.createdAt) || (projcache && projcache.createdAt) || found.mtimeMs || now
  const short = shortId(sessionId)
  const base = dateOf(createdAt) + '_' + safeTitle(title, 40) + '_' + short
  const outDir = join(root, '原文')
  const workDir = join(root, '.work')
  ensureRoot(root)

  const jsonlPath = join(outDir, base + '.jsonl')
  const mdPath = join(outDir, base + '.md')
  const digestPath = join(workDir, base + '.digest.md')

  const jsonlStat = writeJsonl(found.log, jsonlPath)
  const stats = countSession(found.log)
  if (!stats.createdAt) stats.createdAt = createdAt

  const meta = {
    id: sessionId,
    shortId: short,
    title,
    cwd: (header && header.cwd) || (projcache && projcache.cwd) || '',
    createdAt,
    createdAtText: dateTimeOf(createdAt),
    bytes: found.bytes,
    stats,
  }

  const mdTmp = tmpPathFor(mdPath)
  const mdBytesRaw = writeTranscript(found.log, mdTmp, meta)
  renameOver(mdTmp, mdPath)

  const digestTmp = tmpPathFor(digestPath)
  const digest = writeDigest(found.log, digestTmp, meta, cfg.digestBudget)
  renameOver(digestTmp, digestPath)

  const manifestFile = manifestPath(root, now)
  const manifest = readManifest(manifestFile)
  const entry = {
    sessionId,
    shortId: short,
    title,
    turns: stats.turns,
    events: stats.events,
    badLines: stats.badLines,
    createdAt: new Date(createdAt).toISOString(),
    archivedAt: new Date(now).toISOString(),
    logPath: found.log,
    logBytes: found.bytes,
    jsonlLines: jsonlStat.lines,
    files: {
      jsonl: '原文/' + base + '.jsonl',
      md: '原文/' + base + '.md',
      digest: '.work/' + base + '.digest.md',
    },
    bytes: {
      jsonl: jsonlStat.bytes,
      md: mdBytesRaw,
      digest: digest.bytes,
    },
    digestTruncated: digest.truncated,
    // v2.4.0：先记 false，自检通过再改成 true；自检挂了这里留着 false，apply 会拿它拦住半成品
    verified: false,
  }
  manifest.version = 1
  manifest.date = dateOf(now)
  manifest.generatedAt = new Date(now).toISOString()
  manifest.entries = manifest.entries.filter((e) => e && e.sessionId !== sessionId)
  manifest.entries.push(entry)
  writeManifest(manifestFile, manifest)

  // v2.4.0：三个产物写完再自检；不通过就抛错（半成品留着，原会话不动，清单里留着 verified:false）
  const check = verifyArchive({ sessionId, events: stats.events, jsonlPath, jsonlLines: jsonlStat.lines, mdPath })
  entry.verified = true
  writeManifest(manifestFile, manifest)

  const files = [
    { kind: '原文 jsonl', path: jsonlPath, bytes: jsonlStat.bytes },
    { kind: '原文 md', path: mdPath, bytes: mdBytesRaw },
    { kind: 'digest', path: digestPath, bytes: digest.bytes },
    { kind: 'manifest', path: manifestFile, bytes: 0 },
  ]
  const note = [
    '已归档 ' + title + '（' + sessionId + '）',
    '事件 ' + stats.events + ' ／ 轮数 ' + stats.turns + ' ／ 转写 ' + mdBytesRaw + ' 字节 ／ digest ' + digest.bytes + ' 字节'
      + (digest.truncated ? '（到上限，尾部未收）' : ''),
    '原会话没动：' + found.dir,
  ].join('\n')

  return {
    ok: true,
    note,
    sessionId,
    title,
    files,
    events: stats.events,
    turns: stats.turns,
    jsonlLines: jsonlStat.lines,
    digestBytes: digest.bytes,
    verified: check.verified,
  }
}

