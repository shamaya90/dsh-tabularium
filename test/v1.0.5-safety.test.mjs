/**
 * v1.0.5 安全补丁的回归测试。
 *
 * 覆盖五处：
 *   1. apply 默认拒绝空保留集合（显式 allowEmptyKeep 才放行）；
 *   2. apply 拒绝 `sessionIds` 里出现受保护（正在运行）的会话；工具层默认把当前会话加进保护集；
 *   3. 卡片 id 扩到 32 位 hex，碰撞时明确报错而不是静默丢弃；旧 6 位 id 的记录按文本去重；
 *   4. 跨盘复制后的目录校验（treeStats + verifyTreeStats）；
 *   5. cordis.patch.yml 写回前的 YAML 最小校验。
 *
 * 全部在 %TEMP% 的假 home 里跑，不碰真实目录。
 */

import { test } from 'node:test'
import assert from 'node:assert/strict'
import { mkdtempSync, mkdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

import { makeApplyFixture, KEEP, MAIN, CHILD } from './fixture-apply.mjs'
import { resolveConfig } from '../lib/config.js'
import { createTools } from '../lib/index.js'
import { saveSettings } from '../lib/archive/settings.js'
import { applyArchive, treeStats, verifyTreeStats, validateYamlText } from '../lib/archive/apply.js'
import { addRecord, idOf, ID_HEX_LEN } from '../lib/govern/write.js'

const created = []
function fixture() {
  const fx = makeApplyFixture()
  created.push(fx)
  return fx
}
test.after(() => created.forEach((fx) => fx.cleanup()))

function cfgOf(fx) {
  return resolveConfig({ root: fx.root, sessionsRoot: fx.sessionsRoot, projcacheRoot: fx.projcacheRoot })
}

function bootTool(fx) {
  const cfg = cfgOf(fx)
  const w = saveSettings(fx.root, { keepSessionId: KEEP }, cfg)
  assert.equal(w.ok, true)
  const tool = createTools(fx.root, cfg).find((t) => t.name === 'mem_archive_apply')
  assert.ok(tool)
  return tool
}

// ── 1. 空保留集合默认拒绝 ──────────────────────────────

test('apply：空保留集合默认拒绝，给出逃生口提示', () => {
  const fx = fixture()
  const r = applyArchive({
    root: fx.root, cfg: cfgOf(fx), sessionsRoot: fx.sessionsRoot, projcacheRoot: fx.projcacheRoot,
    keepSessionIds: [], sessionIds: [MAIN], confirm: '',
  })
  assert.equal(r.ok, false)
  assert.match(r.note, /保留集合为空/)
  assert.match(r.note, /allowEmptyKeep/)
})

test('apply：显式 allowEmptyKeep 才允许"一个都不保留"（预演）', () => {
  const fx = fixture()
  const r = applyArchive({
    root: fx.root, cfg: cfgOf(fx), sessionsRoot: fx.sessionsRoot, projcacheRoot: fx.projcacheRoot,
    keepSessionIds: [], sessionIds: [MAIN], confirm: '', allowEmptyKeep: true,
  })
  assert.equal(r.ok, true)
  assert.equal(r.dryRun, true)
})

// ── 2. 受保护会话 ──────────────────────────────────────

test('apply：sessionIds 里出现受保护会话就整次拒绝', () => {
  const fx = fixture()
  const r = applyArchive({
    root: fx.root, cfg: cfgOf(fx), sessionsRoot: fx.sessionsRoot, projcacheRoot: fx.projcacheRoot,
    keepSessionIds: [KEEP], sessionIds: [MAIN, CHILD], confirm: '',
    protectSessionIds: [MAIN],
  })
  assert.equal(r.ok, false)
  assert.match(r.note, /受保护/)
})

test('apply 工具：exec 里的当前会话默认受保护', async () => {
  const fx = fixture()
  const tool = bootTool(fx)
  const r = await tool.execute(
    { sessionIds: [MAIN, CHILD], confirm: '' },
    { session: { id: MAIN } },
  )
  assert.equal(r.ok, false)
  assert.match(r.note, /受保护/)
  assert.match(r.note, new RegExp(MAIN))
})

// ── 3. id 扩宽与碰撞 ───────────────────────────────────

test('idOf：32 位十六进制（128 bit）', () => {
  const id = idOf('随便一句话')
  assert.equal(ID_HEX_LEN, 32)
  assert.equal(id.length, 32)
  assert.match(id, /^[0-9a-f]{32}$/)
  assert.notEqual(idOf('甲'), idOf('乙'))
})

test('mem_add：id 被不同文本占用时报错，不静默丢新卡', () => {
  const root = mkdtempSync(join(tmpdir(), 'tabu-id-'))
  const policy = { status: 'active', clarity: 1, created_at: 1, touched_at: 1, half_life_days: 30, pinned: false, tags: [], source: '', confidence: 'B', kind: '知识' }
  const victim = '会被撞的文本'
  const other = '另一条内容'
  // 先把 victim 的 id 占掉，但正文写成 other（模拟碰撞/脏数据）
  mkdirSync(join(root, '记忆库'), { recursive: true })
  writeFileSync(join(root, '记忆库', '记忆.jsonl'),
    JSON.stringify({ ...policy, id: idOf(victim), text: other }) + '\n', 'utf8')

  const r = addRecord(root, { text: victim, kind: '知识', confidence: 'B' })
  assert.equal(r.ok, false)
  assert.match(r.note, /id 冲突/)
  const lines = readFileSync(join(root, '记忆库', '记忆.jsonl'), 'utf8').trim().split('\n')
  assert.equal(lines.length, 1, '不能悄悄多写一条')
  rmSync(root, { recursive: true, force: true })
})

test('mem_add：旧 6 位 id 的记录仍按文本去重', () => {
  const root = mkdtempSync(join(tmpdir(), 'tabu-id-legacy-'))
  mkdirSync(join(root, '记忆库'), { recursive: true })
  writeFileSync(join(root, '记忆库', '记忆.jsonl'),
    JSON.stringify({ id: 'aaa111', text: '老卡片', status: 'active', confidence: 'B', kind: '知识' }) + '\n', 'utf8')
  const r = addRecord(root, { text: '老卡片', kind: '知识', confidence: 'B' })
  assert.equal(r.ok, true)
  assert.match(r.note, /已存在同内容/)
  rmSync(root, { recursive: true, force: true })
})

// ── 4. 跨盘复制校验 ────────────────────────────────────

test('verifyTreeStats：字节或文件数不一致要报错', () => {
  const base = mkdtempSync(join(tmpdir(), 'tabu-tree-'))
  const src = join(base, 'src')
  const dst = join(base, 'dst')
  mkdirSync(src, { recursive: true })
  mkdirSync(dst, { recursive: true })
  writeFileSync(join(src, 'a.txt'), 'AAAA', 'utf8')
  writeFileSync(join(src, 'b.txt'), 'BBBB', 'utf8')
  writeFileSync(join(dst, 'a.txt'), 'AAAA', 'utf8')

  const bad = verifyTreeStats(src, dst)
  assert.equal(bad.ok, false)
  assert.equal(bad.src.files, 2)
  assert.equal(bad.dest.files, 1)

  writeFileSync(join(dst, 'b.txt'), 'BBBB', 'utf8')
  const good = verifyTreeStats(src, dst)
  assert.equal(good.ok, true)
  assert.equal(treeStats(dst).bytes, 8)
  rmSync(base, { recursive: true, force: true })
})

// ── 5. YAML 写回校验 ───────────────────────────────────

test('validateYamlText：合法子集通过，Tab/引号/乱行被拒', () => {
  assert.equal(validateYamlText([
    '# 注释',
    'plugins:',
    '  - id: demo',
    '    config:',
    '      targetSession: session-x',
    '      includePatch: false',
  ].join('\n')).ok, true)

  assert.equal(validateYamlText('plugins:\n\t- id: demo').ok, false)
  assert.equal(validateYamlText('plugins:\n  - id: "demo').ok, false)
  assert.equal(validateYamlText('plugins:\n  ???').ok, false)
})

test('apply：patch 写回前校验不过，文件一个字节都不动', () => {
  const fx = fixture()
  // 放一个含旧 id、但本身已坏（引号不成对）的 patch
  writeFileSync(fx.paths.patch, [
    '# 假 patch',
    'plugins:',
    '  - id: demo',
    '    config:',
    '      targetSession: ' + MAIN,
    '      name: "unclosed',
    '',
  ].join('\n'), 'utf8')
  const before = readFileSync(fx.paths.patch, 'utf8')

  const r = applyArchive({
    root: fx.root, cfg: cfgOf(fx), sessionsRoot: fx.sessionsRoot, projcacheRoot: fx.projcacheRoot,
    keepSessionIds: [KEEP], sessionIds: [MAIN], confirm: '', includePatch: true,
  })
  assert.equal(r.ok, false)
  const patchAction = (r.actions || []).find((a) => a.kind === 'patch')
  assert.ok(patchAction, '要有 patch 动作')
  assert.equal(patchAction.ok, false)
  assert.match(patchAction.detail, /校验失败/)
  assert.equal(readFileSync(fx.paths.patch, 'utf8'), before, '文件不能变')
})
