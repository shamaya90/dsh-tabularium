/**
 * v0.9.3：mem_archive_apply 的 keepSessionId 显式覆盖。
 *
 * 场景是「整理范围 = 除整理会话外全部」：保留集合换成新会话自己，旧会话（设置里那个 keep）
 * 也要进 sessionIds、也要被移进隔离区。
 *
 * 全部在 %TEMP% 的假 home 里跑，绝不碰真实目录。
 */

import { test } from 'node:test'
import assert from 'node:assert/strict'
import { existsSync, readFileSync } from 'node:fs'
import { join } from 'node:path'

import { makeApplyFixture, KEEP, MAIN, CHILD } from './fixture-apply.mjs'
import { resolveConfig } from '../lib/config.js'
import { createTools } from '../lib/index.js'
import { saveSettings } from '../lib/archive/settings.js'

const TIDY = 'session-tidy-9f9f9f'

const created = []
function fixture() {
  const fx = makeApplyFixture()
  created.push(fx)
  return fx
}
test.after(() => created.forEach((fx) => fx.cleanup()))

function boot(fx, keepInSettings = KEEP) {
  const cfg = resolveConfig({ root: fx.root, sessionsRoot: fx.sessionsRoot, projcacheRoot: fx.projcacheRoot })
  const w = saveSettings(fx.root, { keepSessionId: keepInSettings }, cfg)
  assert.equal(w.ok, true)
  const tool = createTools(fx.root, cfg).find((t) => t.name === 'mem_archive_apply')
  assert.ok(tool, 'mem_archive_apply 注册了吗')
  return tool
}

test('不传 keepSessionId：沿用「整理设置.json」里的值', async () => {
  const fx = fixture()
  const tool = boot(fx, KEEP)
  const r = await tool.execute({ sessionIds: [MAIN, CHILD], confirm: '' })
  assert.equal(r.ok, true)
  assert.equal(r.dryRun, true)
  assert.equal(r.keepSessionId, KEEP)
})

test('显式 keepSessionId：覆盖设置值，旧 keep 变成可清理的普通会话', async () => {
  const fx = fixture()
  const tool = boot(fx, KEEP)
  const r = await tool.execute({ sessionIds: [MAIN, CHILD, KEEP], confirm: '', keepSessionId: TIDY })
  assert.equal(r.ok, true)
  assert.equal(r.dryRun, true)
  assert.equal(r.keepSessionId, TIDY)
  assert.equal((r.actions || []).length > 0, true)
})

test('非法 keepSessionId：整次拒绝', async () => {
  const fx = fixture()
  const tool = boot(fx, KEEP)
  const r = await tool.execute({ sessionIds: [MAIN], confirm: '', keepSessionId: '..\\evil' })
  assert.equal(r.ok, false)
  assert.match(r.note, /不合法/)
  assert.deepEqual(r.actions, [])
})

test('keepSessionId 混进 sessionIds：整次拒绝，什么也没动', async () => {
  const fx = fixture()
  const tool = boot(fx, KEEP)
  const before = readFileSync(fx.paths.workspace, 'utf8')
  const r = await tool.execute({ sessionIds: [MAIN, TIDY], confirm: '', keepSessionId: TIDY })
  assert.equal(r.ok, false)
  assert.match(r.note, /混进了保留会话/)
  assert.deepEqual(r.actions, [])
  assert.equal(readFileSync(fx.paths.workspace, 'utf8'), before)
  assert.ok(existsSync(fx.sessionDir(MAIN)), '拒绝时一个目录都不能动')
})

test('真执行：旧 keep 也进隔离区，引用改到新 keep', async () => {
  const fx = fixture()
  const tool = boot(fx, KEEP)
  const r = await tool.execute({
    sessionIds: [MAIN, CHILD, KEEP],
    confirm: '删除',
    keepSessionId: TIDY,
  })
  assert.equal(r.ok, true)
  assert.equal(r.dryRun, false)
  assert.equal(r.keepSessionId, TIDY)

  // 三个会话目录都搬走了，包括设置里原来那个 keep
  for (const id of [MAIN, CHILD, KEEP]) {
    assert.equal(existsSync(fx.sessionDir(id)), false, id + ' 应该被移走')
    assert.ok(existsSync(join(r.quarantineDir, id)), id + ' 应该躺在隔离区里')
  }

  // workspace 里是「移除旧引用」（不插 keep）；schedule 里是「旧 id → 显式传的 keep」
  const ws = readFileSync(fx.paths.workspace, 'utf8')
  for (const id of [MAIN, CHILD, KEEP]) {
    assert.ok(!ws.includes(id), id + ' 的引用要从 workspace 里清掉')
  }
  const sch = readFileSync(fx.paths.schedule, 'utf8')
  assert.ok(sch.includes(TIDY), 'schedule 的旧引用要改到显式传的 keep')

  // 红线：记忆根里的文件一个字节没动
  assert.equal(readFileSync(fx.paths.relation, 'utf8'), fx.original.relation)
  assert.equal(readFileSync(fx.paths.diary, 'utf8'), fx.original.diary)
  assert.equal(readFileSync(fx.paths.memory, 'utf8'), fx.original.memory)
})
