/**
 * v0.4 测试夹具：假记忆根 + 假 sessionsRoot + 假 projcache。
 * 只写 %TEMP%；会话日志是真的 zstd 多帧（含 checksum 帧），不是假文本。
 */

import { mkdtempSync, mkdirSync, writeFileSync, rmSync } from 'node:fs'
import { join } from 'node:path'
import { tmpdir } from 'node:os'
import { constants, zstdCompressSync } from 'node:zlib'
import { makeFixture } from './fixture.mjs'

/** 把若干对象做成多帧 zstd；偶数帧带 checksum，覆盖 FHD 的 checksum 位 */
export function makeLog(events, frameCount = 2) {
  // 帧必须是**连续的**流切片：第 1 帧装前一段，第 2 帧接后一段。
  // 交错分帧会把事件顺序打乱（真日志是追加写，不会这样）。
  const n = Math.max(1, frameCount)
  const per = Math.ceil(events.length / n)
  const buckets = Array.from({ length: n }, (_, i) =>
    events.slice(i * per, (i + 1) * per).map((e) => JSON.stringify(e) + '\n').join('')
  )
  const parts = buckets.filter(Boolean).map((text, i) =>
    zstdCompressSync(Buffer.from(text, 'utf8'), i % 2 === 1 ? { params: { [constants.ZSTD_c_checksumFlag]: 1 } } : undefined)
  )
  return Buffer.concat(parts)
}

export function sessionEvent(id, extra = {}) {
  return {
    type: 'session', version: 4, id,
    createdAt: 1796516510000,
    cwd: 'C:\\fake\\ws',
    isSeeded: false,
    ...extra,
  }
}

export function userEvent(turn, text, source = 'user') {
  return { type: 'user/message', seq: 0, time: 1796516510639, data: { content: [{ type: 'text', text }], source: { kind: source }, role: 'user', id: 'u' + turn } }
}

export function assistantEvent(turn, text, reasoning = '') {
  const content = []
  if (reasoning) content.push({ type: 'reasoning', text: reasoning })
  if (text) content.push({ type: 'text', text })
  return { type: 'assistant/message', seq: 0, time: 1796516511914, data: { turn, step: 1, message: { role: 'assistant', content } } }
}

export function toolCallEvent(turn, callId, name, args) {
  return { type: 'tool/call', seq: 0, time: 1796516511917, data: { turn, step: 1, callId, name, arguments: args } }
}

export function toolResultEvent(turn, callId, text, isError = false) {
  return {
    type: 'tool/result', seq: 0, time: 1796516512424,
    data: { turn, step: 1, message: { role: 'tool', source: { kind: 'tool', callId }, toolCallId: callId, content: [{ type: 'text', text }], isError } },
  }
}

export function turnStart(turn) {
  return { type: 'turn/start', seq: 0, time: 1796516510549, data: { turn } }
}

const MAIN_ID = 'session-main-000003'
const CHILD_ID = 'session-child-000002'
const EMPTY_ID = 'session-empty-000001'
const MAIN2_ID = 'session-main2-000004'
const HEADER_CHILD_ID = 'session-hchild-000005'

export function makeArchiveFixture() {
  const fx = makeFixture()
  const base = mkdtempSync(join(tmpdir(), 'dsh-archive-fixture-'))
  const sessionsRoot = join(base, 'sessions')
  const projcacheRoot = join(base, 'projcache')
  const slug = '--C-fake-ws--'
  mkdirSync(join(sessionsRoot, slug), { recursive: true })
  mkdirSync(projcacheRoot, { recursive: true })
  mkdirSync(join(fx.root, '摘要'), { recursive: true })
  mkdirSync(join(fx.root, '原文'), { recursive: true })

  writeFileSync(join(fx.root, '摘要', '2026-12-05_起始1.6_666aa3.md'), [
    '# 起始1.6',
    '',
    '## 过程要点',
    '',
    '- 讨论过海豚的声呐，和记忆没关系，但足够当检索靶子。',
    '- 摘要里只出现一次的锚点词：蓝鲸。',
  ].join('\n'), 'utf8')

  const bigOutput = '工具输出'.repeat(500) // 2000 字，测 800 字截断
  const mainEvents = [
    sessionEvent(MAIN_ID),
    turnStart(1),
    userEvent(1, '主线第一问：海豚是什么'),
    assistantEvent(1, '海豚是哺乳动物。', '先回答常识，再查工具。'),
    toolCallEvent(1, 'call-1', 'run_code', { code: 'console.log(1)' }),
    toolResultEvent(1, 'call-1', bigOutput),
    turnStart(2),
    userEvent(2, '第二问：蓝鲸呢'),
    assistantEvent(2, '蓝鲸是最大的动物。'),
  ]
  const childEvents = [
    sessionEvent(CHILD_ID, { parentSession: MAIN_ID, origin: 'subagent', delegationDepth: 1 }),
    turnStart(1),
    userEvent(1, '子代理任务：查一下资料'),
    assistantEvent(1, '查完了。'),
  ]
  const emptyEvents = [
    sessionEvent(EMPTY_ID),
    { type: 'permission/preset', seq: 0, data: { preset: 'danger-full-access' } },
    { type: 'sandbox/mode', seq: 1, data: { mode: 'danger-full-access' } },
    { type: 'approval/policy', seq: 2, data: { policy: 'never' } },
  ]
  const main2Events = [
    sessionEvent(MAIN2_ID),
    turnStart(1),
    userEvent(1, '另一个正常会话'),
    assistantEvent(1, '收到。'),
  ]
  // 只有日志 header 带 parentSession、projcache 里没有：测第二条识别路径
  const headerChildEvents = [
    sessionEvent(HEADER_CHILD_ID, { parentSession: MAIN_ID, origin: 'subagent' }),
    turnStart(1),
    userEvent(1, 'header 里带 parentSession 的子代理'),
    assistantEvent(1, '好。'),
  ]

  const put = (id, events, frames = 2) => {
    const dir = join(sessionsRoot, slug, id)
    mkdirSync(dir, { recursive: true })
    writeFileSync(join(dir, 'session.v4.jsonl.zstd'), makeLog(events, frames))
    return dir
  }
  put(MAIN_ID, mainEvents)
  put(CHILD_ID, childEvents)
  put(EMPTY_ID, emptyEvents)
  put(MAIN2_ID, main2Events)
  put(HEADER_CHILD_ID, headerChildEvents)

  const projcache = (id, { title, turns, parentSession, createdAt = 1796516510000 }) => {
    const record = {
      identity: { formatVersion: 4, createdAt, cwd: 'C:\\fake\\ws' },
      rows: {
        title: { ver: 1, seq: 1, val: title },
        sessionStats: { ver: 1, seq: 1, val: { turns } },
      },
    }
    if (parentSession) record.identity.parentSession = parentSession
    writeFileSync(join(projcacheRoot, id + '.json'), JSON.stringify({ version: 7, record }, null, 1), 'utf8')
  }
  projcache(MAIN_ID, { title: '主线会话', turns: 2 })
  projcache(CHILD_ID, { title: '子代理：查资料', turns: 1, parentSession: MAIN_ID })
  projcache(EMPTY_ID, { title: '', turns: 0 })
  projcache(MAIN2_ID, { title: '另一个主线', turns: 1 })

  return {
    ...fx,
    base,
    sessionsRoot,
    projcacheRoot,
    slug,
    ids: { main: MAIN_ID, child: CHILD_ID, empty: EMPTY_ID, main2: MAIN2_ID, headerChild: HEADER_CHILD_ID },
    bigOutput,
    cleanup: () => {
      rmSync(fx.root, { recursive: true, force: true })
      rmSync(base, { recursive: true, force: true })
    },
  }
}
