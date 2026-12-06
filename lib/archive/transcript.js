/**
 * 会话转写与 digest。
 *
 * 原文 .md：用户/助手正文全文；工具输出每条截 800 字并标原长度；
 * 非用户来源的注入消息与思考放进 <details>，避免淹没正文。
 * digest：给模型写摘要用的压缩素材，按事件数算每条上限，压到 budgetBytes 以内。
 *
 * 两边都按行流式 append，不把整个会话拼成一个字符串。
 */

import { close, openWrite, writeStr } from './longpath.js'
import { iterateLines } from './zstd.js'

const TOOL_OUTPUT_CAP = 800
const CONTEXT_CAP = 600
const REASONING_CAP = 600

/** 从 content 数组里取文本 */
export function contentText(content) {
  if (!Array.isArray(content)) return ''
  const parts = []
  for (const c of content) {
    if (!c || typeof c !== 'object') continue
    if (c.type === 'text') parts.push(String(c.text ?? ''))
    else if (c.type === 'image') parts.push('[图片]')
  }
  return parts.join('\n')
}

function collapse(s, max) {
  const t = String(s ?? '').replace(/\s+/g, ' ').trim()
  return t.length > max ? t.slice(0, max) + '…' : t
}

function argsText(args) {
  if (typeof args === 'string') return args
  try { return JSON.stringify(args ?? '') } catch { return String(args ?? '') }
}

function clip(text, cap) {
  const t = String(text ?? '')
  if (t.length <= cap) return { text: t, truncated: false, chars: t.length }
  return { text: t.slice(0, cap), truncated: true, chars: t.length }
}

function details(summary, body, note) {
  return '<details><summary>' + summary + '</summary>\n\n' + body + (note ? '\n' + note : '') + '\n\n</details>\n\n'
}

function blockquote(s) {
  return s.split('\n').map((line) => '> ' + line).join('\n') + '\n\n'
}

/** 第一遍：数事件、轮数、各类条数（不写文件） */
export function countSession(logPath) {
  const stats = {
    events: 0, badLines: 0, turns: 0, users: 0, userChars: 0,
    assistantTexts: 0, assistantChars: 0, reasonings: 0, reasoningChars: 0,
    toolCalls: 0, toolResults: 0, toolChars: 0, systemMessages: 0,
    createdAt: 0, userIds: [],
  }
  for (const line of iterateLines(logPath)) {
    let ev
    try { ev = JSON.parse(line) } catch { stats.badLines += 1; continue }
    if (!ev || typeof ev !== 'object') { stats.badLines += 1; continue }
    stats.events += 1
    const turn = Number(ev?.data?.turn)
    if (Number.isFinite(turn) && turn > stats.turns) stats.turns = turn
    switch (ev.type) {
      case 'turn/start': {
        const t = Number(ev?.data?.turn)
        if (Number.isFinite(t) && t > stats.turns) stats.turns = t
        break
      }
      case 'user/message': {
        const text = contentText(ev?.data?.content)
        stats.users += 1
        stats.userChars += text.length
        if (ev?.data?.source?.kind === 'user' && ev?.data?.id) stats.userIds.push(String(ev.data.id))
        break
      }
      case 'assistant/message': {
        for (const c of ev?.data?.message?.content || []) {
          if (c?.type === 'text') { stats.assistantTexts += 1; stats.assistantChars += String(c.text ?? '').length }
          else if (c?.type === 'reasoning') { stats.reasonings += 1; stats.reasoningChars += String(c.text ?? '').length }
        }
        break
      }
      case 'tool/call':
        stats.toolCalls += 1
        break
      case 'tool/result': {
        stats.toolResults += 1
        stats.toolChars += contentText(ev?.data?.message?.content).length
        break
      }
      case 'system/message':
        stats.systemMessages += 1
        break
      case 'session': {
        const t = Number(ev?.createdAt)
        if (t > 0) stats.createdAt = t
        break
      }
      default:
        break
    }
  }
  return stats
}

/**
 * 写 .md 转写。返回字节数。
 * @param {string} logPath
 * @param {string} outPath
 * @param {{id:string,title:string,shortId:string,cwd:string,createdAt:number,bytes:number,stats:object}} meta
 */
export function writeTranscript(logPath, outPath, meta) {
  const fd = openWrite(outPath)
  let bytes = 0
  const w = (s) => {
    const text = String(s ?? '')
    if (!text) return
    writeStr(fd, text)
    bytes += Buffer.byteLength(text, 'utf8')
  }
  try {
    w('# 会话原文转写 · ' + meta.title + '\n\n')
    w('- 会话 ID：`' + meta.id + '`（短 id ' + meta.shortId + '）\n')
    w('- 时间：' + meta.createdAtText + '\n')
    w('- 工作目录：`' + meta.cwd + '`\n')
    w('- 事件 ' + meta.stats.events + ' ／ 轮数 ' + meta.stats.turns + ' ／ 日志 ' + meta.bytes + ' 字节\n')
    if (meta.stats.badLines) w('- 坏行 ' + meta.stats.badLines + '（已跳过）\n')
    w('\n---\n\n')

    let turn = 0
    let printedTurn = 0
    const calls = new Map()
    const ensureTurn = (n) => {
      const t = Number(n) > 0 ? Number(n) : turn
      if (!t || t === printedTurn) return
      turn = t
      printedTurn = t
      w('## 第 ' + t + ' 轮\n\n')
    }

    for (const line of iterateLines(logPath)) {
      let ev
      try { ev = JSON.parse(line) } catch { continue }
      if (!ev || typeof ev !== 'object') continue
      const t = Number(ev?.data?.turn)
      if (Number.isFinite(t) && t > 0) turn = t

      switch (ev.type) {
        case 'turn/start':
          ensureTurn(ev?.data?.turn)
          break
        case 'user/message': {
          ensureTurn(t)
          const src = ev?.data?.source?.kind || 'user'
          const text = contentText(ev?.data?.content)
          if (!text) break
          if (src === 'user') {
            w('**用户**（user）\n\n' + text + '\n\n')
          } else {
            const c = clip(text, CONTEXT_CAP)
            w(details('上下文 · ' + src + '（' + c.chars + ' 字符）', c.text, c.truncated ? '…（原文 ' + c.chars + ' 字符）' : ''))
          }
          break
        }
        case 'assistant/message': {
          ensureTurn(t)
          const content = ev?.data?.message?.content || []
          const text = content.filter((c) => c?.type === 'text').map((c) => String(c.text ?? '')).join('\n\n')
          if (text) w('**助手**\n\n' + text + '\n\n')
          for (const c of content) {
            if (c?.type !== 'reasoning') continue
            const r = clip(c.text, REASONING_CAP)
            if (!r.text.trim()) continue
            w(details('思考（' + r.chars + ' 字符）', r.text, r.truncated ? '…（原文 ' + r.chars + ' 字符）' : ''))
          }
          break
        }
        case 'tool/call': {
          ensureTurn(t)
          const name = String(ev?.data?.name || 'tool')
          const args = argsText(ev?.data?.arguments)
          if (ev?.data?.callId) calls.set(String(ev.data.callId), name)
          w(blockquote('调用 ' + name + '（参数 ' + args.length + ' 字符）: ' + collapse(args, 300)))
          break
        }
        case 'tool/result': {
          ensureTurn(t)
          const callId = String(ev?.data?.message?.toolCallId || '')
          const name = calls.get(callId) || 'tool'
          const text = contentText(ev?.data?.message?.content)
          const isError = ev?.data?.message?.isError === true
          const c = clip(text, TOOL_OUTPUT_CAP)
          const summary = '工具输出 ' + (isError ? '（报错）' : '') + c.chars + ' 字符'
          const body = '```\n' + c.text + '\n```'
          w(details(summary, body, c.truncated ? '\n…（原文 ' + c.chars + ' 字符）' : ''))
          break
        }
        default:
          break
      }
    }
  } finally {
    close(fd)
  }
  return bytes
}

function digestCaps(stats, budgetBytes) {
  const items = stats.users + stats.assistantTexts + stats.reasonings + stats.toolCalls + stats.toolResults
  const overhead = 3000 + stats.turns * 40
  let caps = { user: 1200, context: 500, assistant: 1600, reasoning: 500, toolArgs: 160, toolOut: 400 }
  const estimate = () =>
    overhead + 3 * (
      stats.users * (caps.user * 0.75 + caps.context * 0.25) +
      stats.assistantTexts * caps.assistant +
      stats.reasonings * caps.reasoning +
      stats.toolCalls * caps.toolArgs +
      stats.toolResults * caps.toolOut
    )
  let est = estimate()
  if (est > budgetBytes && items > 0) {
    const scale = Math.max(0.08, budgetBytes / est)
    caps = {
      user: Math.max(200, Math.floor(caps.user * scale)),
      context: Math.max(120, Math.floor(caps.context * scale)),
      assistant: Math.max(300, Math.floor(caps.assistant * scale)),
      reasoning: Math.max(120, Math.floor(caps.reasoning * scale)),
      toolArgs: Math.max(60, Math.floor(caps.toolArgs * scale)),
      toolOut: Math.max(100, Math.floor(caps.toolOut * scale)),
    }
  }
  return caps
}

/**
 * 写 digest。返回 { bytes, caps, truncated }。
 */
export function writeDigest(logPath, outPath, meta, budgetBytes) {
  const caps = digestCaps(meta.stats, budgetBytes)
  const fd = openWrite(outPath)
  let bytes = 0
  let stopped = false
  const w = (s) => {
    if (stopped) return
    const text = String(s ?? '')
    if (!text) return
    const b = Buffer.byteLength(text, 'utf8')
    if (bytes + b > budgetBytes - 200) {
      stopped = true
      writeStr(fd, '\n…（digest 已到 ' + Math.round(budgetBytes / 1024) + ' KB 上限，余下内容未收录）\n')
      return
    }
    writeStr(fd, text)
    bytes += b
  }
  try {
    w('# ' + meta.title + ' · 摘要素材\n\n')
    w('- 会话 ID：`' + meta.id + '`（短 id ' + meta.shortId + '）\n')
    w('- 时间：' + meta.createdAtText + '\n')
    w('- 工作目录：`' + meta.cwd + '`\n')
    w('- 事件 ' + meta.stats.events + ' ／ 轮数 ' + meta.stats.turns + ' ／ 日志 ' + meta.bytes + ' 字节\n\n')

    let turn = 0
    let printedTurn = 0
    const calls = new Map()
    const ensureTurn = (n) => {
      const t = Number(n) > 0 ? Number(n) : turn
      if (!t || t === printedTurn) return
      turn = t
      printedTurn = t
      w('## 第 ' + t + ' 轮\n\n')
    }

    for (const line of iterateLines(logPath)) {
      if (stopped) break
      let ev
      try { ev = JSON.parse(line) } catch { continue }
      if (!ev || typeof ev !== 'object') continue
      const t = Number(ev?.data?.turn)
      if (Number.isFinite(t) && t > 0) turn = t

      switch (ev.type) {
        case 'turn/start':
          ensureTurn(ev?.data?.turn)
          break
        case 'user/message': {
          ensureTurn(t)
          const src = ev?.data?.source?.kind || 'user'
          const text = contentText(ev?.data?.content)
          if (!text) break
          const cap = src === 'user' ? caps.user : caps.context
          const c = clip(text, cap)
          w('**' + (src === 'user' ? '用户' : '上下文 · ' + src) + '**：' + c.text.replace(/\n+/g, '\n') + (c.truncated ? ' …' : '') + '\n\n')
          break
        }
        case 'assistant/message': {
          ensureTurn(t)
          const content = ev?.data?.message?.content || []
          const text = content.filter((c) => c?.type === 'text').map((c) => String(c.text ?? '')).join('\n\n')
          if (text) {
            const c = clip(text, caps.assistant)
            w('**助手**：' + c.text + (c.truncated ? ' …' : '') + '\n\n')
          }
          const reasoning = content.filter((c) => c?.type === 'reasoning').map((c) => String(c.text ?? '')).join('\n')
          if (reasoning.trim()) {
            const c = clip(reasoning, caps.reasoning)
            w('（思考：' + c.text.replace(/\n+/g, ' ') + (c.truncated ? ' …' : '') + '）\n\n')
          }
          break
        }
        case 'tool/call': {
          ensureTurn(t)
          const name = String(ev?.data?.name || 'tool')
          const args = argsText(ev?.data?.arguments)
          if (ev?.data?.callId) calls.set(String(ev.data.callId), name)
          w('**工具** `' + name + '`：' + collapse(args, caps.toolArgs) + '\n\n')
          break
        }
        case 'tool/result': {
          ensureTurn(t)
          const callId = String(ev?.data?.message?.toolCallId || '')
          const name = calls.get(callId) || 'tool'
          const text = contentText(ev?.data?.message?.content)
          const isError = ev?.data?.message?.isError === true
          const c = clip(text, caps.toolOut)
          w('↳ ' + (isError ? '报错' : '输出') + '（' + name + '，' + c.chars + ' 字符）：' + c.text.replace(/\n+/g, ' ') + (c.truncated ? ' …' : '') + '\n\n')
          break
        }
        default:
          break
      }
    }
  } finally {
    close(fd)
  }
  return { bytes, caps, truncated: stopped }
}
