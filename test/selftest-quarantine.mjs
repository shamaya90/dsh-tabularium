/**
 * v0.7 自检：假 home 造两批隔离区 → 列表 → 还原一个 → 再列表。
 * 跑法：node test/selftest-quarantine.mjs
 * 全程只写 %TEMP%，结束时删干净；不碰真实 sessions / storages / 记忆根。
 */

import { existsSync, readFileSync, readdirSync, statSync } from 'node:fs'
import { join, relative } from 'node:path'

import { makeApplyFixture } from './fixture-apply.mjs'
import { applyArchive, stampSecond } from '../lib/archive/apply.js'
import { listQuarantine, restoreQuarantine } from '../lib/archive/quarantine.js'
import { resolveConfig } from '../lib/config.js'

const NOW1 = new Date(2026, 11, 6, 20, 15, 0).getTime()
const NOW2 = new Date(2026, 11, 6, 21, 30, 0).getTime()
const S1 = stampSecond(NOW1)
const S2 = stampSecond(NOW2)

const fx = makeApplyFixture()
const cfg = resolveConfig({ root: fx.root, sessionsRoot: fx.sessionsRoot, projcacheRoot: fx.projcacheRoot })

let failed = false
const check = (cond, msg) => {
  if (!cond) { failed = true; console.log('  ✗ ' + msg) } else console.log('  ✓ ' + msg)
}

function tree(dir, prefix = '') {
  let entries = []
  try { entries = readdirSync(dir, { withFileTypes: true }) } catch { return }
  entries.sort((a, b) => (a.isDirectory() === b.isDirectory() ? a.name.localeCompare(b.name) : a.isDirectory() ? -1 : 1))
  entries.forEach((ent, i) => {
    const last = i === entries.length - 1
    const p = join(dir, ent.name)
    if (ent.isDirectory()) {
      console.log(prefix + (last ? '└─ ' : '├─ ') + ent.name + '/')
      tree(p, prefix + (last ? '   ' : '│  '))
    } else {
      console.log(prefix + (last ? '└─ ' : '├─ ') + ent.name + '  ' + statSync(p).size + ' B')
    }
  })
}

function printList(title) {
  const list = listQuarantine(fx.root)
  console.log('\n=== ' + title + ' ===')
  if (!list.length) console.log('（空）')
  for (const b of list) {
    console.log('· ' + b.stamp + '  ' + b.sessions.length + ' 个会话 / ' + b.bytes + ' B / ' + b.files + ' 个文件')
    for (const s of b.sessions) {
      console.log('   - ' + s.id + '  ' + s.bytes + ' B / ' + s.files + ' 个文件' + (s.projcache ? ' · 含 projcache' : ''))
    }
  }
  return list
}

function printRestore(title, r) {
  const s = r.summary || {}
  console.log('\n=== ' + title + ' ===')
  console.log('ok=' + r.ok + '  dryRun=' + r.dryRun + '  stamp=' + (r.stamp || '—') + '  session=' + (r.sessionId || '—'))
  console.log('摘要：目录 ' + s.movedDirs + ' / projcache ' + s.movedProjcache + ' / 清掉空目录 ' + s.removedDirs
    + ' / 失败 ' + s.failed + ' / 动作 ' + s.total)
  console.log('目标：' + (r.targetDir || '（无）'))
  console.log('动作：')
  for (const a of r.actions) {
    console.log('  ' + (a.ok ? '✓' : '✗') + ' ' + a.kind.padEnd(16) + ' ' + a.path)
    console.log('      ' + a.detail)
  }
}

function move(ids, now) {
  const r = applyArchive({
    root: fx.root, cfg, sessionsRoot: fx.sessionsRoot, projcacheRoot: fx.projcacheRoot,
    keepSessionId: fx.ids.keep, sessionIds: ids, confirm: '删除', now,
  })
  if (!r.ok) throw new Error('造隔离区失败：' + r.note)
  return r
}

const q = (...p) => join(fx.root, '_quarantine', ...p)

try {
  console.log('=== 假 home ===')
  console.log('记忆根  ' + fx.root)
  console.log('DSH 家  ' + fx.home)
  console.log('sessions ' + fx.sessionsRoot)
  console.log('projcache ' + fx.projcacheRoot)

  // 两批：S1 = main；S2 = child + empty
  move([fx.ids.main], NOW1)
  move([fx.ids.child, fx.ids.empty], NOW2)
  console.log('\n=== 隔离区树（' + relative(fx.root, q()) + '） ===')
  tree(q())

  const l1 = printList('第一次列表')
  console.log('\n=== 检查 · 列表 ===')
  check(l1.length === 2, '两批都被列出来')
  check(l1[0].stamp === S2 && l1[1].stamp === S1, '按批次倒序（晚的在前）')
  check(l1[1].sessions.length === 1 && l1[1].sessions[0].id === fx.ids.main, 'S1 里是 main')
  check(l1[0].sessions.length === 2, 'S2 里是 child + empty')
  check(l1[1].sessions[0].projcache === true, '列得出来这批带 projcache')
  check(l1[1].sessions[0].bytes > 0 && l1[1].sessions[0].files === 2, '大小 / 文件数算得出来')

  const dry = restoreQuarantine(fx.root, cfg, {
    stamp: S1, sessionId: fx.ids.main, confirm: '',
    sessionsRoot: fx.sessionsRoot, projcacheRoot: fx.projcacheRoot,
  })
  printRestore('预演（confirm 留空）', dry)
  console.log('\n=== 检查 · 预演 ===')
  check(dry.ok === true && dry.dryRun === true, '预演返回 dryRun: true')
  check(existsSync(join(q(S1, fx.ids.main), 'session.v4.jsonl.zstd')), '预演后隔离区里的日志还在')
  check(!existsSync(join(fx.sessionsRoot, fx.ids.main)), '预演没有建目标目录')

  const bad = restoreQuarantine(fx.root, cfg, {
    stamp: S1, sessionId: fx.ids.main, confirm: '恢复吧',
    sessionsRoot: fx.sessionsRoot, projcacheRoot: fx.projcacheRoot,
  })
  console.log('\n=== 检查 · confirm 不对 ===')
  check(bad.ok === false && bad.dryRun === true, '非「恢复」两个字 → 拒绝执行')
  check(existsSync(join(q(S1, fx.ids.main), 'session.v4.jsonl.zstd')), '拒绝后一个字节没动')

  const run = restoreQuarantine(fx.root, cfg, {
    stamp: S1, sessionId: fx.ids.main, confirm: '恢复',
    sessionsRoot: fx.sessionsRoot, projcacheRoot: fx.projcacheRoot,
  })
  printRestore('还原（confirm =「恢复」）', run)

  console.log('\n=== 还原后的 sessions 树（' + relative(fx.root, fx.sessionsRoot) + '） ===')
  tree(fx.sessionsRoot)
  console.log('\n=== 还原后的隔离区树 ===')
  tree(q())

  console.log('\n=== 检查 · 还原 ===')
  check(run.ok === true && run.dryRun === false, '还原成功')
  check(run.summary.movedDirs === 1 && run.summary.movedProjcache === 1, '目录 1 / projcache 1')
  check(run.summary.failed === 0, '没有失败动作')
  // 还原会自动落回唯一的工作区目录（fixture 里是 fx.slug）
  const restoredDir = existsSync(join(fx.sessionsRoot, fx.slug, fx.ids.main))
    ? join(fx.sessionsRoot, fx.slug, fx.ids.main)
    : join(fx.sessionsRoot, fx.ids.main)
  check(existsSync(join(restoredDir, 'session.v4.jsonl.zstd')), '会话目录回到 sessionsRoot 的工作区目录下')
  check(readFileSync(join(restoredDir, 'session.v4.jsonl.zstd')).equals(fx.original.logs[fx.ids.main]), '日志逐字节没变')
  check(existsSync(fx.projcachePath(fx.ids.main)), 'projcache 回到 projcacheRoot')
  check(!existsSync(join(restoredDir, fx.ids.main + '.json')), 'projcache 不在会话目录里了')
  check(!existsSync(q(S1)), '空批次目录已清掉')
  check(existsSync(q(S2)), '还有会话的批次留着')

  const l2 = printList('第二次列表')
  console.log('\n=== 检查 · 再列表 ===')
  check(l2.length === 1, '只剩一批')
  check(l2[0] && l2[0].stamp === S2, '剩下的是 S2')
  check(l2[0] && l2[0].sessions.length === 2, 'S2 里两个会话都还在')

  console.log('\n自检结论：' + (failed ? '不通过' : '通过'))
} finally {
  fx.cleanup()
}
process.exit(failed ? 1 : 0)
