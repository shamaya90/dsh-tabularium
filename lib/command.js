/**
 * /整理（菜单里叫「自动整理」）—— 把这一轮记忆整理交给 agent 自己跑。
 *
 * 两条腿：
 *   1. 宿主侧 enqueueTidy(agents, sessionId)：往会话里排一条 user 消息并唤醒 agent；
 *   2. 客户端侧 client.js 用 ctx.commandUi 注册一个动作命令，标签写中文，
 *      点了就 POST /api/tabularium/tidy。
 *
 * 宿主命令名只允许 /^[a-z][a-z0-9_-]*$/（2026-12-06 踩过：中文名被拒，
 * 整条 inject 回调抛 TypeError，菜单里什么都不出现），所以中文标签只能走客户端贡献项。
 */

import { randomUUID } from 'node:crypto'

export const TIDY_NAME = 'tidy'
export const TIDY_LABEL = '自动整理'

export const TIDY_PROMPT = [
  '（这条来自「自动整理」指令，等于我说「做一次记忆整理」。）',
  '',
  '按记忆整理的流程走一遍，别跳步：',
  '1. mem_archive_plan：keepSessionId 用当前会话，先出清单给我看；',
  '2. mem_archive_session：把主线会话归档成 原文 + 转写 + digest；',
  '3. 写今天的日记（已有就追加），长期变化同步到 关系.md / 01 / 02 / 索引；',
  '4. mem_archive_apply 先预演，把清单贴给我，等我回「删」再真跑；',
  '5. 收尾时对 ~/.dsh/AGENTS.md 做一次去重：同一条规则出现两次就合并，已经写进 _整理规则.md / 关系.md / 01 的细节改成指针；禁语、硬规则、删除安全条款一律不删。改前备份 AGENTS.md.bak-<YYYYMMDD>，改完报字数变化。',
  '',
  '拿不准的别猜，先问我。',
].join('\n')

/**
 * v0.9 自动整理新会话用的提示词。
 * 先讲清楚三件事：这是独立会话、旧会话还在用别删、keepSessionId 写自己；
 * 后面原样接 TIDY_PROMPT 的流程，两边的步骤不能走偏。
 *
 * v0.9.2：`allOthers` 打开时换掉中间这段（范围 = 除整理会话自己以外的所有会话）。
 * v0.9.4：最前面加一句「先自己判断」——忙闲 / 有没有别的整理在跑交给模型看，
 * 插件只判机械条件（阈值 / 冷却 / 读不到占用）。
 * @param {{oldSessionId?: string, newSessionId?: string, allOthers?: boolean}} [input]
 * @returns {string}
 */
export function childTidyPrompt({ oldSessionId, newSessionId, allOthers = false } = {}) {
  const oldId = String(oldSessionId || '（读不到）')
  const newId = String(newSessionId || '（本会话）')
  const precheck = '先自己判断现在能不能整理：如果旧会话 ' + oldId + ' 上还有正在进行的 turn，'
    + '或者已经有别的整理会话在跑，就先别动，只回一句『先等』；两个都没有，再按下面流程开始。'
  const head = allOthers
    ? '这是自动整理起的子代理会话。旧会话 ' + oldId + ' 也在这次的整理范围里：整理在子代理里跑，所以旧会话被移走不影响整理本身。\n'
      + '整理范围：除你自己 ' + newId + ' 之外的所有会话，包括旧会话 ' + oldId + '——'
      + 'plan 的 keepSessionId 用你自己；plan 里列出来的全部走 mem_archive_session 归档；'
      + 'mem_archive_apply 时传 keepSessionId:' + newId + '、sessionIds 包含全部其它会话（含 ' + oldId + '）。'
      + '删除仍然等我回「删」，但回「删」之后旧会话也会被移进隔离区、从会话列表消失。'
    : '这是自动整理起的子代理会话。旧会话 ' + oldId + ' 仍然是我在用的，请不要把它列进删除；'
      + 'keepSessionId 用你自己 ' + newId + '。'
      + '整理流程照旧：plan → 归档主线 → 写日记/同步档案 → apply 预演 → 等我回「删」。'
  return precheck + '\n\n' + head + '\n\n' + TIDY_PROMPT
}

/**
 * 造一条完整的 UserMessage。
 * 必须是完整的：漏了 role 会被原样写进 user/message 事件，
 * 请求体里就成了没有 role 的元素，DeepSeek 直接 422（2026-12-06 踩过）。
 */
export function tidyMessage(text = TIDY_PROMPT) {
  return {
    role: 'user',
    id: randomUUID(),
    content: [{ type: 'text', text: String(text ?? '') }],
    source: { kind: 'user' },
  }
}

/**
 * 往一个活着的 agent 排一条整理提示词（不区分老会话/新会话）。
 * @returns {{ok: boolean, note: string}}
 */
export function sendTidy(agent, text = TIDY_PROMPT) {
  if (!agent || typeof agent.followup !== 'function') {
    return { ok: false, note: '这个会话没有活的 agent（可能已经关掉了）' }
  }
  agent.followup(tidyMessage(text))
  return { ok: true, note: '已经排进会话，整理马上开始' }
}

/**
 * 往会话里排一条「做一次记忆整理」（v0.8 的老路径：排给当前会话）。
 * @returns {{ok: boolean, note: string}}
 */
export function enqueueTidy(agents, sessionId) {
  if (!agents || typeof agents.get !== 'function') return { ok: false, note: '拿不到 agents 服务' }
  const id = String(sessionId || '').trim()
  if (!id) return { ok: false, note: '没有 sessionId' }
  const handle = agents.get(id)
  const agent = handle && handle.agent ? handle.agent : handle
  return sendTidy(agent, TIDY_PROMPT)
}
