/**
 * v2.0 可选本地向量检索（零依赖）。
 *
 * 默认嵌入：对文本的 bigram/词集合做 256 维 hashing（FNV-1a），L2 归一化。
 * 这是词面相似，不是语义嵌入——同义词只靠 synonyms.json 那层，别把它吹成 embedding。
 *
 * 可选外部嵌入：TABU_EMBED_CMD 环境变量或设置 vectorEmbedCmd，命令从 stdin 读文本、
 * stdout 回 JSON 数字数组（必须 256 个）。调用失败自动退回 hashing，并在缓存/状态里记
 * fallbacks 次数。外部命令是本地可信输入；插件不会把文本发到网络。
 *
 * 索引缓存：<记忆根>/.work/vectors.json
 *   { version, dim, source, embedCmd, builtAt, mtime, fallbacks, items:[{id, vec}] }
 * 记忆.jsonl 的 mtime 变了就重建；source / embedCmd 变了也重建。
 */

import { closeSync, existsSync, fsyncSync, mkdirSync, openSync, readFileSync, renameSync, statSync, writeSync } from 'node:fs'
import { dirname, join } from 'node:path'
import { spawnSync } from 'node:child_process'

import { memoryFilePath } from '../core/paths.js'
import { readJsonl } from '../core/files.js'
import { normalizeRecord } from '../core/schema.js'
import { tokenize } from './tokenize.js'

export const VECTOR_DIM = 256
export const VECTOR_VERSION = 1
export const VECTOR_MIN_COSINE = 0.35

function fnv1a(str) {
  let h = 0x811c9dc5
  for (let i = 0; i < str.length; i += 1) {
    h ^= str.charCodeAt(i)
    h = Math.imul(h, 0x01000193) >>> 0
  }
  return h >>> 0
}

function l2norm(vec) {
  let sum = 0
  for (const v of vec) sum += v * v
  const n = Math.sqrt(sum)
  if (!(n > 0)) return new Array(vec.length).fill(0)
  return vec.map((v) => Math.round((v / n) * 1e6) / 1e6)
}

/** 词面 hashing 向量：同一个词固定落在同一维，符号由哈希位决定 */
export function hashingEmbed(text) {
  const vec = new Array(VECTOR_DIM).fill(0)
  for (const tok of tokenize(text)) {
    const h = fnv1a(tok)
    const idx = h % VECTOR_DIM
    const sign = (h >>> 8) & 1 ? 1 : -1
    vec[idx] += sign
  }
  return l2norm(vec)
}

/** 两个已归一化向量的余弦；长度不同按 0 处理 */
export function cosine(a, b) {
  if (!Array.isArray(a) || !Array.isArray(b) || a.length !== b.length) return 0
  let dot = 0
  for (let i = 0; i < a.length; i += 1) dot += a[i] * b[i]
  return Math.max(-1, Math.min(1, dot))
}

function validVec(v) {
  if (!Array.isArray(v) || v.length !== VECTOR_DIM) return null
  for (const x of v) if (typeof x !== 'number' || !Number.isFinite(x)) return null
  const n = l2norm(v)
  let sum = 0
  for (const x of n) sum += x * x
  return sum > 0.5 ? n : null
}

/** 跑外部嵌入命令；失败返回 null（调用方回退 hashing） */
export function embedWithCommand(cmd, text) {
  const c = String(cmd || '').trim()
  if (!c) return null
  try {
    const r = spawnSync(c, {
      shell: true,
      input: String(text ?? ''),
      encoding: 'utf8',
      timeout: 10000,
      windowsHide: true,
      maxBuffer: 4 * 1024 * 1024,
    })
    if (r.error || r.status !== 0) return null
    const out = String(r.stdout || '').trim()
    if (!out) return null
    return validVec(JSON.parse(out))
  } catch {
    return null
  }
}

export function vectorCachePath(root) {
  return join(root, '.work', 'vectors.json')
}

function readCache(path) {
  try { return JSON.parse(readFileSync(path, 'utf8')) } catch { return null }
}

function writeAtomic(path, data) {
  mkdirSync(dirname(path), { recursive: true })
  const tmp = path + '.tmp-' + process.pid
  const fd = openSync(tmp, 'w')
  try {
    writeSync(fd, JSON.stringify(data), null, 'utf8')
    fsyncSync(fd)
  } finally {
    closeSync(fd)
  }
  renameSync(tmp, path)
}

function memoryMtime(root) {
  const file = memoryFilePath(root)
  try { return statSync(file).mtimeMs } catch { return 0 }
}

/**
 * 读/建索引。返回 { index, rebuilt, fallbacks }。
 * @param {string} root
 * @param {{embedCmd?:string, force?:boolean}} [opts]
 */
export function loadOrBuildIndex(root, opts = {}) {
  const embedCmd = String(opts.embedCmd || '').trim()
  const path = vectorCachePath(root)
  const mtime = memoryMtime(root)
  const cache = readCache(path)
  const same = cache
    && cache.version === VECTOR_VERSION
    && cache.dim === VECTOR_DIM
    && cache.mtime === mtime
    && (cache.embedCmd || '') === embedCmd
    && Array.isArray(cache.items)
  if (!opts.force && same) {
    return { index: cache, rebuilt: false, fallbacks: Number(cache.fallbacks) || 0 }
  }

  const { rows } = readJsonl(memoryFilePath(root))
  const items = []
  let fallbacks = 0
  let usedCmd = false
  for (const raw of rows) {
    const rec = normalizeRecord(raw)
    if (rec.status !== 'active' || !rec.text) continue
    let vec = null
    if (embedCmd) {
      vec = embedWithCommand(embedCmd, rec.text)
      if (vec) usedCmd = true
      else fallbacks += 1
    }
    if (!vec) vec = hashingEmbed(rec.text)
    items.push({ id: rec.id, vec })
  }

  const index = {
    version: VECTOR_VERSION,
    dim: VECTOR_DIM,
    source: usedCmd ? 'cmd' : 'hashing',
    embedCmd,
    builtAt: new Date().toISOString(),
    mtime,
    fallbacks,
    items,
  }
  writeAtomic(path, index)
  return { index, rebuilt: true, fallbacks }
}

/** 只读看一眼缓存状态（面板/测试用） */
export function vectorStatus(root) {
  const index = readCache(vectorCachePath(root))
  if (!index) return { exists: false, path: vectorCachePath(root) }
  return {
    exists: true,
    path: vectorCachePath(root),
    version: index.version,
    dim: index.dim,
    source: index.source,
    embedCmd: index.embedCmd || '',
    builtAt: index.builtAt,
    mtime: index.mtime,
    items: Array.isArray(index.items) ? index.items.length : 0,
    fallbacks: Number(index.fallbacks) || 0,
  }
}

/** 查询向量：索引用的外部命令失败时退回 hashing（此时结果降级，不报错） */
export function queryVector(text, { embedCmd = '', source = 'hashing' } = {}) {
  if (embedCmd) {
    const v = embedWithCommand(embedCmd, text)
    if (v) return { vec: v, fallback: false }
    if (source !== 'cmd') return { vec: hashingEmbed(text), fallback: true }
    return { vec: hashingEmbed(text), fallback: true }
  }
  return { vec: hashingEmbed(text), fallback: false }
}
