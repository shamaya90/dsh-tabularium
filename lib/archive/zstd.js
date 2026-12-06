/**
 * zstd 多帧解码。
 *
 * 为什么自己走帧：`zlib.zstdDecompressSync` 只解第一帧，而 DSH 的会话日志是
 * **每次追加压一帧**（一条 16 MB 的日志能有几千帧）。直接喂整个 Buffer 会静默
 * 只拿到第一帧——上一次归档就踩过这个坎（见 _整理规则.md 第 1 节）。
 *
 * 走法（RFC 8878）：
 *   magic `28 B5 2F FD`
 *   → Frame_Header_Descriptor（FCS flag / Single_Segment / Checksum / DictID）
 *   → [Window_Descriptor] [Dict_ID] [Frame_Content_Size]
 *   → 逐 block：3 字节 header（last 1 bit / type 2 bits / size 21 bits）
 *       type 0 Raw / 1 RLE（占 1 字节）/ 2 Compressed（占 size 字节）
 *   → [4 字节 checksum]
 * 遇到 skippable frame（magic 0x184D2A5?）按长度跳过。
 *
 * 只读：这个文件不写任何东西。
 */

import { readFileSync, statSync } from 'node:fs'
import { zstdDecompressSync } from 'node:zlib'
import { StringDecoder } from 'node:string_decoder'

export const ZSTD_MAGIC = 0xfd2fb528
const ZSTD_MAGIC_BYTES = Buffer.from([0x28, 0xb5, 0x2f, 0xfd])
const SKIPPABLE_MASK = 0xfffffff0
const SKIPPABLE_MAGIC = 0x184d2a50
const MAX_FRAME_BYTES = 512 * 1024 * 1024

/**
 * 只解析帧边界，不解压。用于分批解压和大文件流式处理。
 * 返回 [{ start, end, skippable }]；尾部不完整的帧不返回（宁少不炸）。
 * @param {Buffer} buf
 */
export function frameBounds(buf) {
  const frames = []
  let p = 0
  while (p + 4 <= buf.length) {
    const magic = buf.readUInt32LE(p)
    if ((magic & SKIPPABLE_MASK) === SKIPPABLE_MAGIC) {
      if (p + 8 > buf.length) break
      const size = buf.readUInt32LE(p + 4)
      const end = p + 8 + size
      if (end > buf.length) break
      frames.push({ start: p, end, skippable: true })
      p = end
      continue
    }
    if (magic !== ZSTD_MAGIC) {
      // 正常日志里不会出现；真出现了就往后找下一个 magic，别把后面全丢
      const next = buf.indexOf(ZSTD_MAGIC_BYTES, p + 1)
      if (next < 0) break
      p = next
      continue
    }
    const end = frameEnd(buf, p)
    if (end < 0) break
    frames.push({ start: p, end, skippable: false })
    p = end
  }
  return frames
}

/** 返回这一帧的结束偏移；不完整返回 -1 */
function frameEnd(buf, start) {
  if (start + 5 > buf.length) return -1
  const fhd = buf[start + 4]
  const fcsFlag = fhd >> 6
  const singleSegment = (fhd >> 5) & 1
  const checksum = (fhd >> 2) & 1
  const dictFlag = fhd & 3

  let q = start + 5
  if (!singleSegment) q += 1 // Window_Descriptor
  q += [0, 1, 2, 4][dictFlag] // Dictionary_ID
  let fcsSize
  if (fcsFlag === 0) fcsSize = singleSegment ? 1 : 0
  else if (fcsFlag === 1) fcsSize = 2
  else if (fcsFlag === 2) fcsSize = 4
  else fcsSize = 8
  q += fcsSize
  if (q > buf.length) return -1

  for (let guard = 0; guard < 2000000; guard++) {
    if (q + 3 > buf.length) return -1
    const header = buf[q] | (buf[q + 1] << 8) | (buf[q + 2] << 16)
    const last = (header & 1) === 1
    const type = (header >> 1) & 3
    const size = header >>> 3
    q += 3
    if (type === 3) return -1 // reserved：别猜，整帧放弃
    q += type === 1 ? 1 : size
    if (q > buf.length || q - start > MAX_FRAME_BYTES) return -1
    if (last) break
  }
  if (checksum) q += 4
  return q <= buf.length ? q : -1
}

/** 解压全部完整帧，按顺序拼成一个 Buffer */
export function decodeAll(buf) {
  const frames = frameBounds(buf)
  if (!frames.length) return { data: Buffer.alloc(0), frames: 0, skipped: 0 }
  const parts = []
  let skipped = 0
  for (const f of frames) {
    if (f.skippable) continue
    try {
      parts.push(zstdDecompressSync(buf.subarray(f.start, f.end)))
    } catch {
      skipped += 1
    }
  }
  return { data: Buffer.concat(parts), frames: frames.filter((f) => !f.skippable).length, skipped }
}

/**
 * 逐帧解压，产出解压后的 Buffer 块（不拼成一个大字符串）。
 * @param {string} file
 */
export function* iterateChunks(file) {
  const buf = readFileSync(file)
  for (const f of frameBounds(buf)) {
    if (f.skippable) continue
    yield zstdDecompressSync(buf.subarray(f.start, f.end))
  }
}

/**
 * 逐行读日志：跨帧保留半行，跨块用 StringDecoder 防止多字节字符被切断。
 * 产出原始行字符串（不含换行）。
 */
export function* iterateLines(file) {
  const decoder = new StringDecoder('utf8')
  let rest = ''
  for (const chunk of iterateChunks(file)) {
    rest += decoder.write(chunk)
    let idx
    while ((idx = rest.indexOf('\n')) >= 0) {
      const line = rest.slice(0, idx).replace(/\r$/, '')
      rest = rest.slice(idx + 1)
      if (line) yield line
    }
  }
  rest += decoder.end()
  if (rest) {
    const line = rest.replace(/\r$/, '')
    if (line) yield line
  }
}

/** 压缩文件里有多少个数据帧（不含 skippable） */
export function countFrames(file) {
  try {
    return frameBounds(readFileSync(file)).filter((f) => !f.skippable).length
  } catch {
    return 0
  }
}

/**
 * 读日志的第一条事件（会话 header）。只解第一帧，计划扫描时用。
 * @returns {object|null}
 */
export function readFirstEvent(file, headBytes = 64 * 1024) {
  let buf
  try {
    const fd = readFileSync(file)
    buf = fd.length > headBytes ? fd.subarray(0, headBytes) : fd
  } catch {
    return null
  }
  const frames = frameBounds(buf)
  if (!frames.length) return null
  const first = frames[0]
  if (first.skippable) return null
  try {
    const text = zstdDecompressSync(buf.subarray(first.start, first.end)).toString('utf8')
    const line = text.split('\n').find((l) => l.trim())
    if (!line) return null
    const ev = JSON.parse(line)
    return ev && typeof ev === 'object' ? ev : null
  } catch {
    return null
  }
}

/** 文件大小（不存在返回 0） */
export function fileSize(file) {
  try { return statSync(file).size } catch { return 0 }
}
