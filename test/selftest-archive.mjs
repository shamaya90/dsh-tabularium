/**
 * v0.4 归档自检：假记忆根 + 3 个假会话（1 空 / 1 子代理 / 1 正常）。
 * 跑法：node test/selftest-archive.mjs
 * 全程只写 %TEMP%，结束时删干净。
 */

import { mkdirSync, readFileSync, readdirSync, rmSync, statSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { mkdtempSync } from 'node:fs'
import { tmpdir } from 'node:os'

import { makeFixture } from './fixture.mjs'
import {
  assistantEvent, makeLog, sessionEvent, toolCallEvent, toolResultEvent, turnStart, userEvent,
} from './fixture-archive.mjs'
import { createTools } from '../lib/index.js'
import { resolveConfig } from '../lib/config.js'

const fx = makeFixture()
const base = mkdtempSync(join(tmpdir(), 'dsh-selftest-archive-'))
const sessionsRoot = join(base, 'sessions')
const projcacheRoot = join(base, 'projcache')
const slug = '--C-fake-ws--'
mkdirSync(join(sessionsRoot, slug), { recursive: true })
mkdirSync(projcacheRoot, { recursive: true })
mkdirSync(join(fx.root, '摘要'), { recursive: true })
writeFileSync(join(fx.root, '摘要', '2026-12-06_自检_abc123.md'), [
  '# 自检摘要',
  '',
  '- 摘要里的锚点词：海豚。',
].join('\n'), 'utf8')

const EMPTY = 'session-empty-a1b2c3'
const CHILD = 'session-child-d4e5f6'
const MAIN = 'session-normal-0f0f0f'

const put = (id, events, frames = 2) => {
  const dir = join(sessionsRoot, slug, id)
  mkdirSync(dir, { recursive: true })
  writeFileSync(join(dir, 'session.v4.jsonl.zstd'), makeLog(events, frames))
}

put(EMPTY, [
  sessionEvent(EMPTY),
  { type: 'permission/preset', seq: 0, data: { preset: 'danger-full-access' } },
  { type: 'sandbox/mode', seq: 1, data: { mode: 'danger-full-access' } },
  { type: 'approval/policy', seq: 2, data: { policy: 'never' } },
])
put(CHILD, [
  sessionEvent(CHILD, { parentSession: MAIN, origin: 'subagent', delegationDepth: 1 }),
  turnStart(1),
  userEvent(1, '子代理任务：查一下'),
  assistantEvent(1, '查完了。'),
])
put(MAIN, [
  sessionEvent(MAIN),
  turnStart(1),
  userEvent(1, '正常会话：第一问'),
  assistantEvent(1, '第一答。', '想一想再答。'),
  toolCallEvent(1, 'call-1', 'run_code', { code: 'console.log(1)' }),
  toolResultEvent(1, 'call-1', '输出'.repeat(1000)),
  turnStart(2),
  userEvent(2, '第二问'),
  assistantEvent(2, '第二答。'),
])
writeFileSync(join(projcacheRoot, MAIN + '.json'), JSON.stringify({
  version: 7,
  record: {
    identity: { formatVersion: 4, createdAt: 1796516510000, cwd: 'C:\\fake\\ws' },
    rows: {
      title: { ver: 1, seq: 1, val: '正常会话（自检）' },
      sessionStats: { ver: 1, seq: 1, val: { turns: 2 } },
    },
  },
}), 'utf8')
writeFileSync(join(projcacheRoot, EMPTY + '.json'), JSON.stringify({
  version: 7, record: { identity: {}, rows: { title: { val: '' }, sessionStats: { val: { turns: 0 } } } },
}), 'utf8')

const cfg = resolveConfig({ root: fx.root, sessionsRoot, projcacheRoot })
const tools = Object.fromEntries(createTools(fx.root, cfg).map((t) => [t.name, t]))
const call = (name, args) => tools[name].execute(args ?? {}, {})

let failed = false
const check = (cond, msg) => {
  if (!cond) { failed = true; console.log('  ✗ ' + msg) } else console.log('  ✓ ' + msg)
}

try {
  console.log('=== 注册的工具 ===')
  console.log(Object.keys(tools).join(', '))

  console.log('\n=== mem_archive_plan（keepSessionId 用假当前会话，3 个会话都在表里） ===')
  const plan = await call('mem_archive_plan', { keepSessionId: 'session-keep-000000' })
  console.log(plan.text)
  check(plan.ok === true, 'plan 返回 ok')
  check(plan.counts.total === 3, '扫到 3 个会话')
  check(plan.counts.empty === 1 && plan.counts.subagent === 1 && plan.counts.main === 1, '分类 1 空 / 1 子代理 / 1 主线')
  check(plan.text.includes('这一版只给清单，不删任何东西'), '明确写了不删')

  console.log('\n=== mem_archive_session（' + MAIN + '） ===')
  const noConfirm = await call('mem_archive_session', { sessionId: MAIN })
  console.log('不传 confirm：' + noConfirm.note.split('；')[0])
  check(noConfirm.ok === false, '不传 confirm 被拒')

  const arc = await call('mem_archive_session', { sessionId: MAIN, confirm: true })
  console.log(arc.note)
  console.log('产物：')
  for (const f of arc.files) {
    console.log('  ' + f.kind.padEnd(10) + ' ' + f.path + (f.bytes ? '  ' + f.bytes + ' B' : ''))
  }
  check(arc.ok === true, 'archive 返回 ok')
  check(arc.events === 9 && arc.turns === 2, '事件 9 / 轮数 2')
  check(arc.files.every((f) => statSync(f.path).isFile()), '四个产物都落盘')
  check(readdirSync(join(sessionsRoot, slug)).includes(MAIN), '原会话目录还在')

  const jsonl = arc.files.find((f) => f.kind === '原文 jsonl').path
  const md = arc.files.find((f) => f.kind === '原文 md').path
  const mdText = readFileSync(md, 'utf8')
  check(mdText.includes('工具输出 2000 字符') && mdText.includes('原文 2000 字符'), '工具输出截 800 字并标原长度')
  check(statSync(jsonl).size > 0, 'jsonl 已写')
  const manifestPath = arc.files.find((f) => f.kind === 'manifest').path
  const manifest = JSON.parse(readFileSync(manifestPath, 'utf8'))
  console.log('manifest 条目：' + manifest.entries.map((e) => e.shortId + '/' + e.events + ' 事件').join(', '))
  check(manifest.entries.length === 1 && manifest.entries[0].sessionId === MAIN, 'manifest 记账 1 条')

  console.log('\n=== .work 目录 ===')
  for (const n of readdirSync(join(fx.root, '.work')).sort()) {
    const p = join(fx.root, '.work', n)
    console.log('  ' + n + '  ' + statSync(p).size + ' B')
  }

  console.log('\n=== mem_read session:' + MAIN.slice(-6) + ' ===')
  const rd = await call('mem_read', { file: 'session:' + MAIN.slice(-6), limit: 12 })
  console.log(rd.text)
  check(rd.ok === true && rd.text.includes('第 1–'), 'mem_read 带出处')

  console.log('\n=== mem_search q=海豚 scope=summary ===')
  const se = await call('mem_search', { q: '海豚', scope: 'summary' })
  console.log(se.text)
  check(se.count >= 1, '摘要层能被搜到')

  console.log('\n自检结论：' + (failed ? '不通过' : '通过'))
} finally {
  rmSync(base, { recursive: true, force: true })
  fx.cleanup()
}
process.exit(failed ? 1 : 0)
