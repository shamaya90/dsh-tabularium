/**
 * v0.6 自检：假 home + 假记忆根，dryRun → 执行 → 打印摘要与隔离区树。
 * 跑法：node test/selftest-apply.mjs
 * 全程只写 %TEMP%，结束时删干净；不碰真实 sessions / storages / 配置。
 */

import { existsSync, readFileSync, readdirSync, statSync } from 'node:fs'
import { join, relative } from 'node:path'

import { makeApplyFixture } from './fixture-apply.mjs'
import { applyArchive, stampSecond } from '../lib/archive/apply.js'
import { resolveConfig } from '../lib/config.js'

const NOW = new Date(2026, 11, 6, 20, 15, 0).getTime()
const STAMP = stampSecond(NOW)
const fx = makeApplyFixture()
const cfg = resolveConfig({ root: fx.root, sessionsRoot: fx.sessionsRoot, projcacheRoot: fx.projcacheRoot })
const ids = [fx.ids.main, fx.ids.child]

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

function printResult(title, r) {
  const s = r.summary || {}
  console.log('\n=== ' + title + ' ===')
  console.log('ok=' + r.ok + '  dryRun=' + r.dryRun + '  keep=' + r.keepSessionId)
  console.log('摘要：目录 ' + s.movedDirs + ' / projcache ' + s.movedProjcache + ' / 引用 ' + s.changedRefs
    + ' / 备份 ' + (s.backups || []).length + ' / 失败 ' + s.failed + ' / 需要重启 ' + s.needRestart)
  console.log('隔离区：' + (r.quarantineDir || '（无）'))
  console.log('动作：')
  for (const a of r.actions) {
    console.log('  ' + (a.ok ? '✓' : '✗') + ' ' + a.kind.padEnd(14) + ' ' + a.path)
    console.log('      ' + a.detail)
  }
}

try {
  console.log('=== 假 home ===')
  console.log('记忆根  ' + fx.root)
  console.log('DSH 家  ' + fx.home)
  console.log('sessions ' + fx.sessionsRoot)
  console.log('projcache ' + fx.projcacheRoot)

  console.log('\n=== 预演（confirm 留空） ===')
  const dry = applyArchive({
    root: fx.root, cfg, sessionsRoot: fx.sessionsRoot, projcacheRoot: fx.projcacheRoot,
    keepSessionId: fx.ids.keep, sessionIds: ids, confirm: '', includePatch: false, now: NOW,
  })
  printResult('dryRun', dry)
  check(dry.ok === true && dry.dryRun === true, '预演返回 dryRun: true')
  check(existsSync(join(fx.root, '_quarantine')) === false, '预演没有建隔离区')
  check(existsSync(fx.sessionDir(fx.ids.main)), '预演后会话目录还在')
  check(readFileSync(fx.paths.workspace, 'utf8') === fx.original.workspace, '预演后 workspace.json 没变')

  console.log('\n=== 执行（confirm =「删除」） ===')
  const run = applyArchive({
    root: fx.root, cfg, sessionsRoot: fx.sessionsRoot, projcacheRoot: fx.projcacheRoot,
    keepSessionId: fx.ids.keep, sessionIds: ids, confirm: '删除', includePatch: false, now: NOW,
  })
  printResult('执行', run)

  console.log('\n=== 隔离区树（' + relative(fx.root, run.quarantineDir) + '） ===')
  tree(run.quarantineDir)

  console.log('\n=== 改完的引用 ===')
  const ws = JSON.parse(readFileSync(fx.paths.workspace, 'utf8'))
  console.log('workspace.sessionIds        ' + JSON.stringify(ws.tables.workspaces['ws-1'].sessionIds))
  console.log('workspace.archivedSessionIds ' + JSON.stringify(ws.global.archivedSessionIds))
  console.log('workspace.pinnedSessionIds   ' + JSON.stringify(ws.global.pinnedSessionIds))
  const sch = JSON.parse(readFileSync(fx.paths.schedule, 'utf8'))
  for (const [tid, t] of Object.entries(sch.tables.tasks)) {
    console.log(tid + '.target.sessionId      ' + t.target.sessionId)
    console.log(tid + '.involvedSessionIds    ' + JSON.stringify(t.involvedSessionIds))
  }
  const bili = JSON.parse(readFileSync(fx.paths.bili, 'utf8'))
  const feiyu = JSON.parse(readFileSync(fx.paths.feiyu, 'utf8'))
  const speak = JSON.parse(readFileSync(fx.paths.speak, 'utf8'))
  const tts = JSON.parse(readFileSync(fx.paths.tts, 'utf8'))
  console.log('bili-duty.targetSession     ' + bili.targetSession)
  console.log('feiyu-mood.targetSession    ' + feiyu.targetSession + ' / slots ' + JSON.stringify(feiyu.slots[0].sessions))
  console.log('speak-up.sessionId          ' + speak.sessionId)
  console.log('tts-bridge.target           ' + tts.target)

  console.log('\n=== 备份文件 ===')
  for (const b of run.summary.backups) console.log('  ' + b)

  console.log('\n=== 检查 ===')
  check(run.ok === true && run.dryRun === false, '执行成功')
  check(run.summary.movedDirs === 2 && run.summary.movedProjcache === 2, '移走 2 个目录 / 2 个 projcache')
  check(run.summary.failed === 0, '没有失败动作')
  check(!existsSync(fx.sessionDir(fx.ids.main)) && !existsSync(fx.sessionDir(fx.ids.child)), '原会话目录已让位')
  check(existsSync(join(run.quarantineDir, fx.ids.main, 'session.v4.jsonl.zstd')), '主线日志在隔离区')
  check(existsSync(join(run.quarantineDir, fx.ids.main, fx.ids.main + '.json')), 'projcache 在隔离区同名目录')
  check(existsSync(fx.sessionDir(fx.ids.keep)), 'keep 会话原地不动')
  check(readFileSync(fx.paths.relation, 'utf8') === fx.original.relation, '关系.md 不动')
  check(readFileSync(fx.paths.patch, 'utf8') === fx.original.patch, 'cordis.patch.yml 默认不动')
  check(run.summary.backups.length === 6, '6 个备份（workspace + schedule + 4 个有引用的配置）')

  console.log('\n自检结论：' + (failed ? '不通过' : '通过'))
} finally {
  fx.cleanup()
}
process.exit(failed ? 1 : 0)
