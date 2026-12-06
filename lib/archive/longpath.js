/**
 * 文件操作的薄封装。
 *
 * 两件事是硬要求：
 *   1. 路径可能超过 260 字符（工作区 slug 很长），Windows 下所有读写都走 \\?\ 前缀；
 *   2. 写文件一律 UTF-8 无 BOM、同目录临时文件 + rename，不留半截文件。
 *
 * v0.4 只写归档产物（原文/、.work/），不碰任何会话目录。
 */

import {
  appendFileSync, closeSync, existsSync, mkdirSync, openSync, readFileSync, readdirSync,
  renameSync, statSync, writeFileSync, writeSync,
} from 'node:fs'
import { basename, dirname, join, resolve } from 'node:path'

const IS_WIN = process.platform === 'win32'

/** Windows 长路径前缀；已经是前缀或 UNC 的原样返回。非 Windows 原样返回（POSIX 没这层，加了反而打不开） */
export function lp(p) {
  const s = String(p ?? '')
  if (!s || !IS_WIN) return s
  if (s.startsWith('\\\\?\\')) return s
  if (s.startsWith('\\\\')) return '\\\\?\\UNC\\' + s.slice(2)
  return '\\\\?\\' + resolve(s)
}

export function isDir(p) {
  try { return statSync(lp(p)).isDirectory() } catch { return false }
}

export function isFile(p) {
  try { return statSync(lp(p)).isFile() } catch { return false }
}

export function sizeOf(p) {
  try { return statSync(lp(p)).size } catch { return 0 }
}

export function mtimeMsOf(p) {
  try { return statSync(lp(p)).mtimeMs } catch { return 0 }
}

/** 列子目录（名字 + 绝对路径） */
export function listDirs(dir) {
  try {
    return readdirSync(lp(dir), { withFileTypes: true })
      .filter((d) => d.isDirectory())
      .map((d) => ({ name: d.name, path: join(dir, d.name) }))
  } catch {
    return []
  }
}

/** 列文件（名字 + 绝对路径；不递归） */
export function listFiles(dir) {
  try {
    return readdirSync(lp(dir), { withFileTypes: true })
      .filter((d) => d.isFile())
      .map((d) => ({ name: d.name, path: join(dir, d.name) }))
  } catch {
    return []
  }
}

/** 列目录里的全部名字（文件 + 目录），计划扫描找 parent 线索用 */
export function listNames(dir) {
  try {
    return readdirSync(lp(dir))
  } catch {
    return []
  }
}

/** 读文本，去 BOM；不存在返回 null */
export function readText(p) {
  try {
    const s = readFileSync(lp(p), 'utf8')
    return s.charCodeAt(0) === 0xfeff ? s.slice(1) : s
  } catch {
    return null
  }
}

/** 读 JSON；不存在或坏掉返回 null */
export function readJson(p) {
  const text = readText(p)
  if (text === null) return null
  try {
    return JSON.parse(text)
  } catch {
    return null
  }
}

export function ensureDir(p) {
  mkdirSync(lp(p), { recursive: true })
  return p
}

/** 记忆根的固定子目录：首次写入时一起建出来，空环境也能直接用 */
export const ROOT_SUBDIRS = ['原文', '摘要', '.work']

/** 建 root 和它的固定子目录（已存在就什么都不做），返回 root */
export function ensureRoot(root) {
  ensureDir(root)
  for (const d of ROOT_SUBDIRS) ensureDir(join(root, d))
  return root
}

/** 原子写：同目录临时文件 → rename。文本一律 UTF-8 无 BOM。 */
export function writeTextAtomic(p, text) {
  ensureDir(dirname(p))
  const tmp = join(dirname(p), '.' + basename(p) + '.tmp-' + process.pid)
  writeFileSync(lp(tmp), String(text ?? ''), { encoding: 'utf8' })
  renameSync(lp(tmp), lp(p))
  return p
}

/** 同目录临时文件落盘后 rename；大文件用流式句柄时自己 close 再调 renameTmp */
export function tmpPathFor(p) {
  return join(dirname(p), '.' + basename(p) + '.tmp-' + process.pid)
}

export function openWrite(p) {
  ensureDir(dirname(p))
  return openSync(lp(p), 'w')
}

export function writeChunk(fd, chunk) {
  writeSync(fd, chunk)
}

export function writeStr(fd, s) {
  writeSync(fd, Buffer.from(String(s ?? ''), 'utf8'))
}

export function close(fd) {
  try { closeSync(fd) } catch { /* 已关 */ }
}

export function renameOver(tmp, target) {
  renameSync(lp(tmp), lp(target))
}

/** 追加一段文本（UTF-8 无 BOM）；文件不存在就建 */
export function appendText(p, text) {
  ensureDir(dirname(p))
  appendFileSync(lp(p), String(text ?? ''), { encoding: 'utf8' })
}

export function exists(p) {
  return existsSync(lp(p))
}
