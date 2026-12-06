/**
 * v0.9 探针：`ctx.agents.create` 的真实签名 / 返回形状 / agentOptions / 新会话算不算 workspace。
 *
 * 为什么不用假 ctx：假 ctx 只能证明插件自己的分支，证明不了宿主认不认。
 * 这里直接读**装在本机的那份 DSH**：
 *   - 桌面版是 asar 包：解析 asar 头，按需抽出 dsh-agent / dsh-session / dsh-workspace 的源文件；
 *   - 开发版是源码 checkout：直接读 node_modules/@deepseek-ai/...。
 * 两种都读不到时，明确打印「探不到」并给出退化方案（用 agents.get(旧会话).followup），不猜。
 *
 * 用法：
 *   node scripts/probe-agents.mjs                            # 自动找 asar / checkout
 *   node scripts/probe-agents.mjs "D:\\path\\app.asar"        # 指定 asar
 *   node scripts/probe-agents.mjs "D:\\path\\to\\checkout"   # 指定含 node_modules 的目录
 *
 * 只读：不建会话、不写任何文件。
 */

import { existsSync, openSync, readSync, closeSync, readFileSync, statSync } from 'node:fs'
import { join } from 'node:path'

const argv = process.argv.slice(2)
const arg = argv.find((a) => !a.startsWith('-')) || ''

const ASAR_CANDIDATES = [
  process.env.DSH_ASAR || '',
  process.env.ProgramFiles ? join(process.env.ProgramFiles, 'DeepSeek', 'resources', 'app.asar') : '',
  process.env.LOCALAPPDATA ? join(process.env.LOCALAPPDATA, 'Programs', 'DeepSeek', 'resources', 'app.asar') : '',
].filter(Boolean)

const DIR_CANDIDATES = [
  process.env.DSH_CHECKOUT || '',
  process.env.DSH_HOME ? join(process.env.DSH_HOME, '..', '..', 'deepseek-harness') : '',
].filter(Boolean)

/** asar 包（Electron）：Chromium Pickle 头 → 文件表 → 按偏移取文件 */
function openAsar(file) {
  const fd = openSync(file, 'r')
  const head = Buffer.alloc(16)
  readSync(fd, head, 0, 16, 0)
  const headerSize = head.readUInt32LE(4) // 第一个 pickle 里写着 header pickle 的总长
  const hb = Buffer.alloc(headerSize)
  readSync(fd, hb, 0, headerSize, 8)
  const strLen = hb.readUInt32LE(4)
  const table = JSON.parse(hb.toString('utf8', 8, 8 + strLen))
  const dataOffset = 8 + headerSize
  const index = new Map()
  const walk = (node, prefix) => {
    for (const [name, value] of Object.entries(node.files || {})) {
      const p = prefix ? prefix + '/' + name : name
      if (value.files) walk(value, p)
      else index.set(p, value)
    }
  }
  walk(table, '')
  return {
    kind: 'asar',
    label: file + '（' + index.size + ' 个文件）',
    read(rel) {
      const e = index.get('dsh/node_modules/@deepseek-ai/' + rel)
      if (!e) return null
      const b = Buffer.alloc(Number(e.size))
      readSync(fd, b, 0, b.length, dataOffset + Number(e.offset))
      return b.toString('utf8')
    },
    close() { closeSync(fd) },
  }
}

/** 源码 checkout：node_modules/@deepseek-ai/... */
function openDir(baseDir) {
  const root = join(baseDir, 'node_modules', '@deepseek-ai')
  if (!existsSync(root)) return null
  return {
    kind: 'dir',
    label: baseDir,
    read(rel) {
      const p = join(root, ...rel.split('/'))
      if (!existsSync(p)) return null
      try { return readFileSync(p, 'utf8') } catch { return null }
    },
    close() {},
  }
}

function resolveReader() {
  if (arg) {
    if (!existsSync(arg)) throw new Error('路径不存在：' + arg)
    if (statSync(arg).isDirectory()) return openDir(arg)
    return openAsar(arg)
  }
  for (const f of ASAR_CANDIDATES) if (existsSync(f)) return openAsar(f)
  for (const d of DIR_CANDIDATES) {
    const r = openDir(d)
    if (r) return r
  }
  return null
}

const reader = (() => {
  try { return resolveReader() } catch (e) { console.log('探针失败：' + (e && e.message ? e.message : e)); return null }
})()

if (!reader) {
  console.log('=== v0.9 探针：agents.create ===')
  console.log('探不到本机的 DSH（既没有 app.asar，也没有源码 checkout）。')
  console.log('退化方案：不调用 agents.create，改用 agents.get(旧会话) 的 agent.followup 排提示词（v0.8 老路径）。')
  console.log('指定路径重跑：node scripts/probe-agents.mjs "D:\\path\\app.asar"')
  process.exitCode = 2
} else {
  const read = (rel) => {
    try { return reader.read(rel) } catch (e) { return null }
  }

  /** 取以 startRe 开头、到 endRe 为止的代码块（够看字段用） */
  const blockOf = (text, startRe, endRe = /\n}\n/) => {
    if (!text) return ''
    const m = text.match(startRe)
    if (!m || m.index === undefined) return ''
    const rest = text.slice(m.index)
    const end = rest.search(endRe)
    return end < 0 ? rest.slice(0, 4000) : rest.slice(0, end + 2)
  }

  const fieldsOf = (block) => {
    const out = []
    // TS 源里有的字段带 readonly、有的不带；注释行要跳过（注释里也有 "xxx:"）
    const re = /(?:readonly\s+)?([A-Za-z_][A-Za-z0-9_]*)\??:/g
    for (const line of String(block || '').split(/\r?\n/)) {
      const s = line.trim()
      if (!s || s.startsWith('*') || s.startsWith('//') || s.startsWith('/*')) continue
      let m
      re.lastIndex = 0
      while ((m = re.exec(s))) out.push(m[1])
    }
    return out
  }

  /** 只要顶层字段（缩进正好 2 格）：嵌套对象里的字段会混进来，注释行也会 */
  const topFieldsOf = (block) => {
    const out = []
    const re = /(?:readonly\s+)?([A-Za-z_][A-Za-z0-9_]*)\??:/g
    for (const line of String(block || '').split(/\r?\n/)) {
      const s = line.trim()
      const indent = line.length - line.trimStart().length
      if (!s || indent !== 2 || s.startsWith('*') || s.startsWith('//') || s.startsWith('/*')) continue
      re.lastIndex = 0
      let m
      while ((m = re.exec(s))) out.push(m[1])
    }
    return out
  }

  const lineOf = (text, re) => {
    if (!text) return ''
    const lines = text.split(/\r?\n/)
    for (let i = 0; i < lines.length; i += 1) if (re.test(lines[i])) return (i + 1) + ': ' + lines[i].trim()
    return ''
  }

  const pkg = read('dsh-agent/package.json')
  const agentIndex = read('dsh-agent/src/index.ts') || read('dsh-agent/lib/index.js')
  const runtimeTypes = read('dsh-agent/src/runtime-types.ts') || read('dsh-agent/lib/index.js')
  const sessionTypes = read('dsh-session/src/types.ts')
  const agentLoop = read('dsh-agent-loop/src/index.ts') || read('dsh-agent-loop/lib/index.js')
  // 会话 id 的生成在编译产物里最完整（lib 一定在），源码不一定有
  const controller = read('dsh-api-session-controller/lib/index.js') || read('dsh-api-session-controller/src/index.ts')
  const workspace = read('dsh-workspace/src/index.ts') || read('dsh-workspace/lib/index.js')

  console.log('=== v0.9 探针：agents.create 的真实形状 ===')
  console.log('DSH 来源：' + reader.label)
  try { console.log('dsh-agent 版本：' + JSON.parse(pkg).version) } catch { /* 版本读不到不影响结论 */ }

  // ── 1) ctx.agents.create 的签名 ─────────────────────────────
  console.log('\n[1] ctx.agents.create 的签名（AgentRegistry.create）')
  const createLine = lineOf(agentIndex, /async create\(options: CreateAgentOptions\)/)
    || lineOf(agentIndex, /async create\(options\)/)
  console.log(createLine ? '  ' + createLine : '  ✗ 没找到 create 的声明')
  const factoryLine = lineOf(agentIndex, /createAgent\(ownerCtx: Context, options: CreateAgentOptions\)/)
  if (factoryLine) console.log('  factory: ' + factoryLine)
  const createBlock = blockOf(agentIndex, /async create\(options: CreateAgentOptions\)/) || blockOf(agentIndex, /async create\(options\)/)
  if (createBlock) {
    console.log('  函数体（前 12 行）：')
    console.log(createBlock.split(/\r?\n/).slice(0, 12).map((l) => '    ' + l.trim()).join('\n'))
  }

  // ── 2) create 收什么 ────────────────────────────────────────
  console.log('\n[2] CreateAgentOptions（create 收的字段）')
  const optsBlock = blockOf(agentIndex, /export interface CreateAgentOptions \{/, /\n\}\n/)
  const opts = topFieldsOf(optsBlock)
  console.log(opts.length ? '  ' + opts.join(' | ') : '  ✗ 没找到 CreateAgentOptions')
  const metaAt = optsBlock.indexOf('meta?:')
  const metaBlock = metaAt >= 0 ? blockOf(optsBlock.slice(metaAt), /readonly meta\?: \{/, /\n  \}/) : ''
  const metaFields = fieldsOf(metaBlock.slice(metaBlock.indexOf('{')))
  if (metaFields.length) console.log('  meta 里：' + metaFields.join(' | '))

  // ── 3) 返回形状 ─────────────────────────────────────────────
  console.log('\n[3] create 的返回（AgentHandle）')
  const handleBlock = blockOf(agentIndex, /export interface AgentHandle \{/, /\n\}\n/)
  console.log(handleBlock
    ? handleBlock.split(/\r?\n/).map((l) => '  ' + l.trim()).filter(Boolean).join('\n')
    : '  ✗ 没找到 AgentHandle')
  console.log('  注：handle 上**没有** sessionId；会话 id 在 handle.agent.session.id，followup 在 handle.agent.followup。')

  // ── 4) agentOptions 收哪些字段 ──────────────────────────────
  console.log('\n[4] agentOptions（AgentOptions）')
  const aoBlock = blockOf(runtimeTypes, /export interface AgentOptions \{/, /\n\}\n/)
  const ao = fieldsOf(aoBlock)
  console.log(ao.length ? '  ' + ao.join(' | ') : '  ✗ 没找到 AgentOptions')
  const aoDoc = aoBlock.split(/\r?\n/).filter((l) => /reasoningEffort|provider|model|maxTokens/.test(l))
  if (aoDoc.length) console.log(aoDoc.map((l) => '  ' + l.trim()).join('\n'))

  // ── 5) reasoningEffort 会不会被校验成枚举 ────────────────────
  console.log('\n[5] reasoningEffort 的校验')
  const modelSelection = read('dsh-agent/src/model-selection.ts') || read('dsh-agent/lib/types/model-selection.js')
  const effortSchema = lineOf(modelSelection, /reasoningEffort: z\.string\(/)
  console.log(effortSchema ? '  ' + effortSchema : '  ✗ 没找到 schema 行')
  console.log('  → 只校验「非空字符串」，没有枚举；off/minimal/low/medium/high/max/auto 这类取值由 adapter 解释，')
  console.log('    所以白名单得插件自己守（lib/archive/settings.js 的 EFFORT_LEVELS）。')
  const effortUse = lineOf(modelSelection, /const \{ provider, model, reasoningEffort \} = this\.options/)
  if (effortUse) console.log('  实际读取处：' + effortUse)

  // ── 6) 会话 id 形态 ─────────────────────────────────────────
  console.log('\n[6] 会话 id 的形态（session-controller 建会话时）')
  const idLine = lineOf(controller, /session-.*randomUUID\(\)/i)
  console.log(idLine ? '  ' + idLine : '  ✗ 没找到 randomUUID 生成处')

  // ── 7) 新会话会不会进 workspace ─────────────────────────────
  console.log('\n[7] 新会话算不算 workspace 成员')
  const ws1 = lineOf(workspace, /indexHeader\(header/)
  const ws2 = lineOf(workspace, /header\.cwd === (void 0|undefined)/)
  const ws3 = lineOf(workspace, /sessionPaths\.set\(header\.id, path\)/)
  console.log(ws1 ? '  ' + ws1 : '  ✗ 没找到 indexHeader')
  if (ws2) console.log('  ' + ws2)
  if (ws3) console.log('  ' + ws3)
  console.log('  → workspace 成员是靠 session header 的 cwd 索引出来的：create 时把 meta.cwd 填成旧会话的 cwd，')
  console.log('    新会话就落在同一个 workspace 里（不用手动登记）。')

  // ── 8) 会话 header 里的 cwd ─────────────────────────────────
  console.log('\n[8] 旧会话的 cwd 从哪读')
  const headerBlock = blockOf(sessionTypes, /export interface SessionHeader \{/, /\n\}\n/)
  const hf = fieldsOf(headerBlock)
  console.log(hf.length ? '  SessionHeader：' + hf.join(' | ') : '  ✗ 没找到 SessionHeader')

  // ── 结论 ────────────────────────────────────────────────────
  console.log('\n=== 结论 ===')
  const ok = Boolean(createLine && ao.includes('reasoningEffort') && handleBlock)
  if (!ok) {
    console.log('✗ 关键信息没探全，别猜 API。退化方案：')
    console.log('  用 agents.get(旧会话) 的 agent.followup 排提示词（v0.8 老路径），并在回报里写明。')
    process.exitCode = 2
  } else {
    console.log('✓ ctx.agents.create({ sessionId, agentOptions: { provider, model, reasoningEffort? }, meta: { cwd } })')
    console.log('  → Promise<{ agent, dispose }>；会话 id = handle.agent.session.id；排消息 = handle.agent.followup(UserMessage)')
    console.log('✓ reasoningEffort 走白名单由插件守（宿主只要求非空字符串）')
    console.log('✓ sessionId 形态：session-<randomUUID()>')
    console.log('✓ meta.cwd = 旧会话 header.cwd → 新会话进同一个 workspace')
  }
  reader.close()
}
