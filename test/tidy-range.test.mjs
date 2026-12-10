/**
 * v0.9.2 整理范围：tidyAllOthers。
 *
 * 关着时提示词必须**逐字**跟 v0.9 一样（一个标点都不许变）；
 * 开着时开头换成「除 <旧> 和 <新> 之外的所有会话」，后面还是 TIDY_PROMPT。
 * 假 agents，不建真会话。
 */

import { test } from 'node:test'
import assert from 'node:assert/strict'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

import { childTidyPrompt, TIDY_PROMPT } from '../lib/command.js'
import { loadSettings, saveSettings } from '../lib/archive/settings.js'
import { createAutoTidyService, tidySettingsOf } from '../lib/auto-tidy.js'

const CFG = {
  sessionsRoot: 'C:\\fake\\sessions',
  projcacheRoot: 'C:\\fake\\projcache',
  digestBudget: 204800,
}

const OLD = 'session-old-1111-2222-3333-444455556666'
const NEW = 'session-new-aaaa-bbbb-cccc-ddddeeeeffff'

/** v0.9 那版开头，逐字抄下来当基准 */
const LEGACY_HEAD = '这是自动整理起的子代理会话。旧会话 ' + OLD + ' 仍然是我在用的，请不要把它列进删除；'
  + 'keepSessionId 用你自己 ' + NEW + '。'
  + '整理流程照旧：plan → 归档主线 → 写日记/同步档案 → apply 预演 → 等我回「删」。'

/** v0.9.4 加在最前面的那句：忙闲 / 有没有别的整理在跑，交给模型自己判断 */
const PRECHECK = '先自己判断现在能不能整理：如果旧会话 ' + OLD + ' 上还有正在进行的 turn，'
  + '或者已经有别的整理会话在跑，就先别动，只回一句『先等』；两个都没有，再按下面流程开始。'

function tempRoot() {
  return mkdtempSync(join(tmpdir(), 'tabu-range-'))
}

// ───────── 提示词 ─────────

test('childTidyPrompt：关（默认）时老段落逐字保留，最前面只多「先自己判断」', () => {
  const want = PRECHECK + '\n\n' + LEGACY_HEAD + '\n\n' + TIDY_PROMPT
  assert.equal(childTidyPrompt({ oldSessionId: OLD, newSessionId: NEW }), want)
  assert.equal(childTidyPrompt({ oldSessionId: OLD, newSessionId: NEW, allOthers: false }), want)
  const text = childTidyPrompt({ oldSessionId: OLD, newSessionId: NEW })
  assert.ok(text.startsWith('先自己判断现在能不能整理'), '第一句就是让模型自己判断')
  assert.ok(text.includes(LEGACY_HEAD), '老段落一个字没改')
})

test('childTidyPrompt：开的时候只保留整理会话自己，旧会话也要被移走', () => {
  const text = childTidyPrompt({ oldSessionId: OLD, newSessionId: NEW, allOthers: true })
  assert.ok(text.startsWith('先自己判断现在能不能整理'), '第一句就是让模型自己判断')
  assert.match(text, /只回一句『先等』/)
  assert.ok(text.includes(OLD) && text.includes(NEW), '两个 id 都在最前面那段里')
  assert.match(text, /所有会话/)
  assert.ok(text.includes('除你自己 ' + NEW + ' 之外'), '保留集合只有整理会话自己')
  assert.ok(text.includes('包括旧会话 ' + OLD), '旧会话要在范围里')
  assert.ok(text.includes(OLD) && text.includes(NEW), '两个 id 都要出现')
  assert.match(text, /mem_archive_session/)
  assert.match(text, /mem_archive_apply/)
  assert.ok(text.includes('keepSessionId:' + NEW), 'apply 时要显式传 keepSessionId:<新>')
  assert.ok(text.includes('sessionIds 包含全部其它会话（含 ' + OLD + '）'))
  assert.match(text, /移进隔离区/)
  assert.match(text, /从会话列表消失/)
  assert.match(text, /等我回「删」/)
  assert.ok(!text.includes('请不要把它列进删除'), '开的时候不能再让旧会话留着')
  assert.ok(text.endsWith(TIDY_PROMPT), '后半段还是原样的 TIDY_PROMPT')
  assert.notEqual(text, childTidyPrompt({ oldSessionId: OLD, newSessionId: NEW }), '开关两版必须不一样')
})

test('childTidyPrompt：缺 id 时用兜底文案，不炸', () => {
  const text = childTidyPrompt({ allOthers: true })
  assert.match(text, /（读不到）/)
  assert.match(text, /（本会话）/)
})

// ───────── 设置 ─────────

test('settings：tidyAllOthers 默认 false', () => {
  const root = tempRoot()
  assert.equal(loadSettings(root, CFG).tidyAllOthers, false)
  rmSync(root, { recursive: true, force: true })
})

test('settings：roundtrip，false 不会被默认值吃掉', () => {
  const root = tempRoot()
  saveSettings(root, { tidyAllOthers: true }, CFG)
  assert.equal(loadSettings(root, CFG).tidyAllOthers, true)
  saveSettings(root, { tidyAllOthers: false }, CFG)
  assert.equal(loadSettings(root, CFG).tidyAllOthers, false)
  // 别的键没被顺手清掉
  saveSettings(root, { autoTidyPercent: 70 }, CFG)
  assert.equal(loadSettings(root, CFG).tidyAllOthers, false)
  rmSync(root, { recursive: true, force: true })
})

test('settings：旧客户端不传 tidyAllOthers 时沿用当前值', () => {
  const root = tempRoot()
  saveSettings(root, { tidyAllOthers: true }, CFG)
  saveSettings(root, { keepSessionId: 'session-keep' }, CFG)
  assert.equal(loadSettings(root, CFG).tidyAllOthers, true)
  rmSync(root, { recursive: true, force: true })
})

test('tidySettingsOf：allOthers 默认 false，两种键名都认', () => {
  assert.equal(tidySettingsOf({}).allOthers, false)
  assert.equal(tidySettingsOf({ tidyAllOthers: true }).allOthers, true)
  assert.equal(tidySettingsOf({ allOthers: true }).allOthers, true)
  assert.equal(tidySettingsOf({ tidyAllOthers: 'off' }).allOthers, false)
})

// ───────── 巡检：开关真能传到新会话的提示词里 ─────────

function fakeAgent(id, pressure) {
  return {
    id,
    status: 'idle',
    model: { current: () => ({ provider: 'deepseek', model: 'deepseek-chat' }) },
    session: {
      id,
      header: { cwd: 'C:\\fake\\ws' },
      projections: {
        faceOf(key) {
          return { getSnapshot: () => (key === 'contextPressure' ? pressure : undefined) }
        },
      },
    },
    sent: [],
    followup(msg) { this.sent.push(msg) },
  }
}

function fakeAgents(list) {
  const children = []
  return {
    list: () => list,
    get: (id) => list.find((a) => a.id === id),
    children,
    async create(opts) {
      const child = fakeAgent(opts.sessionId, { pressureTokens: 0, contextWindow: 1000 })
      children.push(child)
      list.push(child)
      return { agent: child, dispose: async () => {} }
    },
  }
}

function tickWith(root, allOthers) {
  saveSettings(root, {
    autoTidyOn: true,
    autoTidyPercent: 85,
    autoTidyCooldownMin: 180,
    autoTidyNewSession: true,
    autoTidyEffort: 'low',
    tidyAllOthers: allOthers,
  }, CFG)
  const old = fakeAgent(OLD, { pressureTokens: 900, contextWindow: 1000 })
  const agents = fakeAgents([old])
  const svc = createAutoTidyService({
    root,
    cfg: { ...CFG, projcacheRoot: join(root, 'none') },
    getAgents: () => agents,
    logPath: join(root, 'auto-tidy.log'),
    now: () => 1_700_000_000_000,
  })
  return { svc, agents, old }
}

test('巡检：开关开 → 新会话收到「所有会话」那版，状态里也写出来', async () => {
  const root = tempRoot()
  const { svc, agents, old } = tickWith(root, true)
  await svc.tickOnce()

  assert.equal(agents.children.length, 1)
  const text = agents.children[0].sent[0].content[0].text
  assert.ok(text.startsWith('先自己判断现在能不能整理'))
  assert.match(text, /所有会话/)
  assert.ok(text.includes('除你自己 ' + agents.children[0].id + ' 之外'))
  assert.ok(text.includes('包括旧会话 ' + OLD))
  assert.equal(old.sent.length, 0)

  const status = svc.getStatus()
  assert.equal(status.tidyAllOthers, true)
  assert.match(status.text, /整理范围：除整理会话外全部（含当前会话）/)
  rmSync(root, { recursive: true, force: true })
})

test('巡检：开关关 → 新会话收到老版提示词，状态写「按住流程」', async () => {
  const root = tempRoot()
  const { svc, agents } = tickWith(root, false)
  await svc.tickOnce()

  const text = agents.children[0].sent[0].content[0].text
  assert.ok(text.startsWith('先自己判断现在能不能整理'), 'v0.9.4 的第一句')
  assert.ok(text.includes('这是自动整理起的子代理会话。'), '老开头还在，只是排在判断那句后面')
  assert.ok(!text.includes('所有会话'))
  assert.ok(text.endsWith(TIDY_PROMPT))

  const status = svc.getStatus()
  assert.equal(status.tidyAllOthers, false)
  assert.match(status.text, /整理范围：按住流程/)
  rmSync(root, { recursive: true, force: true })
})
