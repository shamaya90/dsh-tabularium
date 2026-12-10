/**
 * dsh-tabularium v1.0.3 —— DeepSeek Harness 的本地长期记忆插件
 *
 * 五件事：
 *   1. 工具：mem_list / mem_search / mem_stats / mem_read / mem_add / mem_verify /
 *      mem_supersede / mem_forget / mem_restore / mem_archive_plan / mem_archive_session /
 *      mem_archive_apply / mem_quarantine_list / mem_quarantine_restore /
 *      mem_auto_tidy_status
 *   2. 每轮注入一段 ≤300 字的「记忆导航」
 *   3. 一个面板（/api/tabularium/*）
 *   4. 会话清单与归档产物；会话移进隔离区 + 引用清理（confirm 必须是「删除」）；
 *      隔离区列表与还原（confirm 必须是「恢复」）
 *   5. 每 60 秒巡检测量根会话 contextPressure，到阈值排一条整理提示词（冷却可配）；
 *      排之前先按 ctx.agents.create 新开一个会话（cwd / 模型 / 推理等级按设置），
 *      把提示词排到新会话，当前这个已经到阈值的会话不再多收一条；开不出来就退回原来的行为
 *
 * 红线：keepSessionId 不动；关系.md / 日记 / 摘要 / 原文 / 记忆库 不动；
 *       cordis.patch.yml 默认不动；会话目录只进 _quarantine，不硬删；
 *       还原只把目录/文件搬回去，只 rmdir 空目录；
 *       自动整理只排提示词，不 cancel 任何 turn，绝不自动执行删除。
 */

import { join, resolve, sep } from 'node:path'
import { resolveConfig } from './config.js'
import { readJsonl } from './core/files.js'
import { memoryFilePath } from './core/paths.js'
import { normalizeRecord, effectiveClarity, formatClarity, KINDS, CONFIDENCE } from './core/schema.js'
import { search, renderSearch } from './retrieve/search.js'
import { readArchive } from './retrieve/read.js'
import { buildNav } from './retrieve/inject.js'
import { registerApi } from './ui/api.js'
import { addRecord, verifyRecord, supersedeRecord, forgetRecord, restoreRecord } from './govern/write.js'
import { findConflicts, conflictsForDraft, CATEGORY_LABELS } from './govern/conflict.js'
import { dismissedPairs, pairKey } from './govern/conflict-dismiss.js'
import { archivePlan } from './archive/plan.js'
import { archiveSession } from './archive/archive.js'
import { applyArchive } from './archive/apply.js'
import { maybeQuarantineArchived } from './archive/auto-quarantine.js'
import { listQuarantine, restoreQuarantine } from './archive/quarantine.js'
import { loadSettings, normalizeSessionIdList, SESSION_ID_RE } from './archive/settings.js'
import { pendingJournals, recoverJournal, RECOVER_CONFIRM } from './archive/journal.js'
import { enqueueTidy, TIDY_PROMPT } from './command.js'
import { createAutoTidyService, tidySettingsOf } from './auto-tidy.js'

export const name = 'dsh-tabularium'

const num = { type: 'number' }
const str = { type: 'string' }

function cfgOf(raw) {
  return resolveConfig(raw)
}

/** 十七个工具（给宿主注册，也方便 selftest 用假 ctx 直接调） */
export function createTools(root, cfg, autoTidy) {
  return [
    listTool(root, cfg), searchTool(root, cfg), statsTool(root),
    addTool(root), verifyTool(root), supersedeTool(root), forgetTool(root), restoreTool(root),
    readTool(root, cfg), archivePlanTool(root, cfg), archiveSessionTool(root, cfg), archiveApplyTool(root, cfg),
    archiveRecoverTool(root, cfg),
    quarantineListTool(root, cfg), quarantineRestoreTool(root, cfg),
    conflictsTool(root, cfg),
    autoTidyStatusTool(root, cfg, autoTidy),
  ]
}

/** 0 B / 1.2 KB / 3.40 MB（面板和工具文案共用一套写法） */
function humanBytes(n) {
  const v = Number(n) || 0
  if (v < 1024) return v + ' B'
  if (v < 1048576) return (v / 1024).toFixed(1) + ' KB'
  return (v / 1048576).toFixed(2) + ' MB'
}

function rowsOf(root) {
  const { rows, badLines } = readJsonl(memoryFilePath(root))
  return { rows: rows.map(normalizeRecord), badLines }
}

function listTool(root, cfg) {
  return {
    name: 'mem_list',
    description: '列出记忆库条目（默认只看 active）。返回 id、文本、类型、可信度、清晰度。只读。',
    parameters: {
      type: 'object',
      additionalProperties: false,
      properties: {
        kind: { type: 'string', description: '过滤类型：计划/进度/偏好/目标/事件/知识' },
        confidence: { type: 'string', description: '过滤可信度：A/B/C' },
        limit: { type: 'number', description: '最多几条，默认 ' + cfg.listLimit },
      },
    },
    output: {
      schema: {
        type: 'object',
        additionalProperties: false,
        required: ['total', 'shown', 'text'],
        properties: {
          total: num, shown: num, badLines: num,
          text: str,
          rows: {
            type: 'array',
            items: {
              type: 'object',
              properties: {
                id: str, text: str, kind: str, tier: str, confidence: str, clarity: str, pinned: { type: 'boolean' },
              },
            },
          },
        },
      },
      render: (_a, v) => [{ type: 'text', text: String(v?.text ?? '') }],
    },
    execute: async (args) => {
      const kind = String(args?.kind ?? '').trim()
      const confidence = String(args?.confidence ?? '').trim().toUpperCase()
      const limit = Number(args?.limit) > 0 ? Number(args.limit) : cfg.listLimit
      if (kind && !KINDS.includes(kind)) return { total: 0, shown: 0, text: '类型只能是：' + KINDS.join(' / '), rows: [] }
      if (confidence && !CONFIDENCE.includes(confidence)) return { total: 0, shown: 0, text: '可信度只能是 A / B / C', rows: [] }

      const { rows, badLines } = rowsOf(root)
      const active = rows.filter((r) => r.status === 'active')
      const filtered = active.filter((r) => (!kind || r.kind === kind) && (!confidence || r.confidence === confidence))
      filtered.sort((a, b) => effectiveClarity(b) - effectiveClarity(a))
      const picked = filtered.slice(0, limit)

      const lines = picked.map((r) => {
        const star = r.pinned ? '★' : ' '
        return star + ' ' + r.id + ' ' + r.confidence + '/' + r.kind + '/' + r.tier + ' 清晰 ' + formatClarity(effectiveClarity(r)) + ' — ' + r.text
      })
      const head = '记忆库 ' + rows.length + ' 条，有效 ' + active.length + ' 条' + (kind ? '，类型 ' + kind : '') + (confidence ? '，可信度 ' + confidence : '')
      const tail = picked.length < filtered.length ? '（还有 ' + (filtered.length - picked.length) + ' 条没显示，调 limit）' : ''
      const text = [head, ...lines, tail].filter(Boolean).join('\n')
      return {
        total: rows.length,
        shown: picked.length,
        badLines,
        text,
        rows: picked.map((r) => ({
          id: r.id, text: r.text, kind: r.kind, tier: r.tier, confidence: r.confidence,
          clarity: formatClarity(effectiveClarity(r)), pinned: r.pinned,
        })),
      }
    },
  }
}

function searchTool(root, cfg) {
  return {
    name: 'mem_search',
    description:
      '在记忆档案里检索（只读）。关键词 q、日期 date（YYYY-MM-DD 查那天日记）、文件名片段 file；'
      + 'scope 选范围（all 含摘要，排在文档之后）。命中带出处（文件 + 行号或日期）；'
      + '预算不够会返回 truncated=true 和剩余文件数。什么都不给时返回一份档案目录。',
    parameters: {
      type: 'object',
      additionalProperties: false,
      properties: {
        q: { type: 'string', description: '关键词，中文两字以上效果最好' },
        date: { type: 'string', description: 'YYYY-MM-DD，查那一天的日记' },
        file: { type: 'string', description: '文件名片段，比如 关系 / 2026-12-05 / 记忆.jsonl' },
        budget: { type: 'number', description: '返回字数上限，默认 ' + cfg.searchBudget },
        scope: {
          type: 'string',
          enum: ['all', 'index', 'relation', 'info', 'map', 'diary', 'memory', 'summary'],
          description: '搜索范围，默认 all（含摘要）；summary 只扫 摘要/*.md',
        },
        includeClosed: {
          type: 'boolean',
          description: 'v1.0.4：默认只搜 active（遗忘 / 被覆盖的卡片不出现）；置 true 才把历史状态也搜出来',
        },
        vector: {
          type: 'boolean',
          description: 'v2.0：临时覆盖设置里的 vectorSearch（本地向量融合，默认跟着设置走）',
        },
      },
    },
    output: {
      schema: {
        type: 'object',
        additionalProperties: false,
        required: ['text', 'truncated', 'count'],
        properties: {
          text: str,
          truncated: { type: 'boolean' },
          count: num,
          remaining: num,
          matchedFiles: num,
          used: num,
          mode: str,
          vectorUsed: { type: 'boolean' },
          hits: {
            type: 'array',
            items: {
              type: 'object',
              properties: {
                kind: str, source: str, line: num, date: str, id: str, text: str, score: num,
              },
            },
          },
        },
      },
      render: (_a, v) => [{ type: 'text', text: String(v?.text ?? '') }],
    },
    execute: async (args) => {
      const q = String(args?.q ?? '').trim()
      const date = String(args?.date ?? '').trim()
      const file = String(args?.file ?? '').trim()
      if (date && !/^\d{4}-\d{2}-\d{2}$/.test(date)) {
        return { text: '日期格式应为 YYYY-MM-DD：' + date, truncated: false, count: 0 }
      }
      const budget = Number(args?.budget) > 0 ? Number(args.budget) : cfg.searchBudget
      const scope = String(args?.scope ?? 'all')
      const includeClosed = args?.includeClosed === true
      const st = loadSettings(root, cfg)
      const useVec = args?.vector === undefined ? st.vectorSearch === true : args?.vector === true
      const r = search({
        root, q, date, file, budget, scope, includeClosed,
        vector: useVec, vectorWeight: st.vectorWeight, embedCmd: st.vectorEmbedCmd,
      })
      return {
        mode: r.mode,
        text: renderSearch(r),
        truncated: Boolean(r.truncated),
        count: r.hits ? r.hits.length : 0,
        remaining: r.remaining ?? 0,
        matchedFiles: r.matchedFiles ?? 0,
        used: r.used ?? 0,
        vectorUsed: Boolean(r.vectorUsed),
        hits: (r.hits || []).slice(0, 40),
      }
    },
  }
}


// ───────── v0.2 写工具 ─────────

const writeOut = {
  schema: {
    type: 'object',
    additionalProperties: false,
    required: ['ok', 'id', 'note'],
    properties: { ok: { type: 'boolean' }, id: str, note: str },
  },
  render: (_a, v) => [{ type: 'text', text: String(v?.note ?? '') }],
}

const addOut = {
  schema: {
    type: 'object',
    additionalProperties: false,
    required: ['ok', 'id', 'note'],
    properties: {
      ok: { type: 'boolean' }, id: str, note: str,
      conflicts: {
        type: 'array',
        items: {
          type: 'object',
          additionalProperties: false,
          properties: {
            id: str, text: str, kind: str, similarity: num, suggestion: str,
            needs_human: { type: 'boolean' }, category: str,
          },
        },
      },
    },
  },
  render: (_a, v) => [{ type: 'text', text: String(v?.note ?? '') }],
}

function addTool(root) {
  return {
    name: 'mem_add',
    description: '写一条记忆卡片。同内容已存在就不重复写，返回已有 id。会先备份、原子写、写完校验。',
    parameters: {
      type: 'object',
      additionalProperties: false,
      properties: {
        text: { type: 'string', description: '一句话事实，别写长段落' },
        kind: { type: 'string', enum: KINDS, description: '计划/进度/偏好/目标/事件/知识' },
        confidence: { type: 'string', enum: CONFIDENCE, description: 'A 他明确说过 / B 多次观察 / C 推测' },
        source: { type: 'string', description: '出处，比如 日记/2026-12-05、用户原话、关系.md' },
        tags: { type: 'array', items: { type: 'string' }, description: '标签' },
        pin: { type: 'boolean', description: '置顶（不衰减）' },
        half_life_days: { type: 'number', description: '自定义半衰期；不填按类型默认' },
        tier: { type: 'string', enum: ['long', 'short', 'project'], description: '可选：覆盖分层（long 偏好/知识 · short 事件/进度 · project 计划/目标）；不填按 kind 推' },
      },
      required: ['text', 'kind', 'confidence'],
    },
    output: addOut,
    execute: async (args) => {
      try {
        const r = addRecord(root, {
          text: args?.text, kind: args?.kind, confidence: args?.confidence,
          source: args?.source, tags: args?.tags, pin: args?.pin, halfLifeDays: args?.half_life_days,
          tier: args?.tier,
        })
        if (r.ok) {
          // v1.3：给建议、不阻断写入
          r.conflicts = conflictsForDraft(rowsOf(root).rows, {
            text: args?.text, kind: args?.kind, confidence: args?.confidence,
            tier: args?.tier, created_at: Date.now() / 1000,
          }, 3)
        } else {
          r.conflicts = []
        }
        return r
      } catch (e) {
        return { ok: false, id: '', note: '写入失败：' + (e?.message ?? e), conflicts: [] }
      }
    },
  }
}

function verifyTool(root) {
  return {
    name: 'mem_verify',
    description: '确认一条记忆，升级可信度并写 verified_at。C 级升 A 级必须 by_user=true。',
    parameters: {
      type: 'object',
      additionalProperties: false,
      properties: {
        key: { type: 'string', description: 'id，或唯一关键词' },
        to: { type: 'string', enum: CONFIDENCE, description: '升到哪一级，默认 B' },
        by_user: { type: 'boolean', description: 'C→A 时必须为 true（表示本人亲口说的）' },
      },
      required: ['key'],
    },
    output: writeOut,
    execute: async (args) => {
      try {
        return verifyRecord(root, { key: args?.key, to: args?.to ?? 'B', byUser: args?.by_user === true })
      } catch (e) {
        return { ok: false, id: '', note: '确认失败：' + (e?.message ?? e) }
      }
    },
  }
}

function supersedeTool(root) {
  return {
    name: 'mem_supersede',
    description: '新事实覆盖旧事实：旧的标 superseded、文本保留，默认列表不再显示。',
    parameters: {
      type: 'object',
      additionalProperties: false,
      properties: {
        old: { type: 'string', description: '旧记录 id 或唯一关键词' },
        new: { type: 'string', description: '新记录 id 或唯一关键词' },
      },
      required: ['old', 'new'],
    },
    output: writeOut,
    execute: async (args) => {
      try {
        return supersedeRecord(root, { old: args?.old, new: args?.new })
      } catch (e) {
        return { ok: false, id: '', note: '覆盖失败：' + (e?.message ?? e) }
      }
    },
  }
}

function forgetTool(root) {
  return {
    name: 'mem_forget',
    description: '把一条标为遗忘（只改 status，不删行，可恢复）。',
    parameters: {
      type: 'object',
      additionalProperties: false,
      properties: { key: { type: 'string', description: 'id，或唯一关键词' } },
      required: ['key'],
    },
    output: writeOut,
    execute: async (args) => {
      try {
        return forgetRecord(root, { key: args?.key })
      } catch (e) {
        return { ok: false, id: '', note: '遗忘失败：' + (e?.message ?? e) }
      }
    },
  }
}

function restoreTool(root) {
  return {
    name: 'mem_restore',
    description: '把被遗忘或已被覆盖的一条恢复成 active（清晰度回到 0.60）。',
    parameters: {
      type: 'object',
      additionalProperties: false,
      properties: { key: { type: 'string', description: 'id，或唯一关键词（可以是被遗忘/被覆盖的记录）' } },
      required: ['key'],
    },
    output: writeOut,
    execute: async (args) => {
      try {
        return restoreRecord(root, { key: args?.key })
      } catch (e) {
        return { ok: false, id: '', note: '恢复失败：' + (e?.message ?? e) }
      }
    },
  }
}

// ───────── v0.4 整理准备层 ─────────

const archivePlanOut = {
  schema: {
    type: 'object',
    additionalProperties: false,
    required: ['ok', 'text', 'planPath'],
    properties: {
      ok: { type: 'boolean' },
      text: str,
      planPath: str,
      // v0.10.0：保留集合是数组
      keepSessionIds: { type: 'array', items: { type: 'string' } },
      counts: {
        type: 'object',
        additionalProperties: false,
        properties: {
          total: num, keep: num, main: num, subagent: num, empty: num, bytes: num,
        },
      },
      sessions: {
        type: 'array',
        items: {
          type: 'object',
          additionalProperties: false,
          properties: {
            id: str, shortId: str, title: str, turns: num, bytes: num, events: num,
            class: str, reason: str, createdAt: str, dir: str, log: str,
          },
        },
      },
    },
  },
  render: (_a, v) => [{ type: 'text', text: String(v?.text ?? '') }],
}

function archivePlanTool(root, cfg) {
  return {
    name: 'mem_archive_plan',
    description:
      '整理准备层第 1 步（只读）：扫会话目录，逐条给出 id / 标题 / 轮数 / 大小 / 分类'
      + '（保留 / 空会话 / 子代理 / 主线），并在记忆根 .work\\plan-<YYYYMMDD-HHmm>.json 落一份清单。'
      + '这一版只给清单，不删任何东西。',
    parameters: {
      type: 'object',
      additionalProperties: false,
      properties: {
        keepSessionId: { type: 'string', description: '保留会话 id（老名字）；多个用逗号分隔' },
        keepSessionIds: {
          type: 'array',
          items: { type: 'string' },
          description: '保留会话 id 数组（勾选的都不列入删除；可以空 = 全都不保留）；优先于 keepSessionId',
        },
        sessionsRoot: { type: 'string', description: '会话日志根，默认 ' + cfg.sessionsRoot },
      },
      required: [],
    },
    output: archivePlanOut,
    execute: async (args) => {
      // v0.10.0：数组 / 逗号分隔字符串 / 老的单数 id 都认
      const rawKeep = args?.keepSessionIds !== undefined ? args.keepSessionIds : args?.keepSessionId
      const parsed = normalizeSessionIdList(rawKeep)
      if (parsed.bad.length) {
        return {
          ok: false,
          text: '保留会话 id 不合法（只能字母数字点下划线连字符）：' + parsed.bad.join('、'),
          planPath: '', sessions: [], keepSessionIds: [],
        }
      }
      // v1.0.0：保留集合可以为空——就是全都不保留
      const sessionsRoot = String(args?.sessionsRoot || cfg.sessionsRoot)
      try {
        const r = archivePlan(root, cfg, { sessionsRoot, keepSessionIds: parsed.ids })
        return {
          ok: true,
          text: r.text,
          planPath: r.planPath,
          keepSessionIds: r.plan.keepSessionIds,
          counts: r.plan.counts,
          sessions: r.plan.sessions.map((s) => ({
            id: s.id, shortId: s.shortId, title: s.title, turns: s.turns, bytes: s.bytes,
            events: s.events, class: s.class, reason: s.reason, createdAt: s.createdAt,
            dir: s.dir, log: s.log,
          })),
        }
      } catch (e) {
        return { ok: false, text: '扫描失败：' + (e?.message ?? e), planPath: '', sessions: [], keepSessionIds: [] }
      }
    },
  }
}

const archiveSessionOut = {
  schema: {
    type: 'object',
    additionalProperties: false,
    required: ['ok', 'note'],
    properties: {
      ok: { type: 'boolean' },
      note: str,
      sessionId: str,
      title: str,
      events: num,
      turns: num,
      jsonlLines: num,
      digestBytes: num,
      verified: { type: 'boolean' },
      autoQuarantined: { type: 'boolean' },
      quarantineDir: str,
      files: {
        type: 'array',
        items: {
          type: 'object',
          additionalProperties: false,
          properties: { kind: str, path: str, bytes: num },
        },
      },
    },
  },
  render: (_a, v) => [{ type: 'text', text: String(v?.note ?? '') }],
}

function archiveSessionTool(root, cfg) {
  return {
    name: 'mem_archive_session',
    description:
      '整理准备层第 2 步（写入，必须 confirm: true）：把一个会话的 zstd 多帧日志解压成'
      + ' 原文/<日期>_<标题>_<id后6位>.jsonl（无损）、同名 .md（工具输出每条截 800 字）、'
      + ' .work/<同名>.digest.md（≤200 KB）和 .work/manifest-<YYYYMMDD>.json；'
      + 'v2.4.0 起落完文件会自检（jsonl 行数 vs 事件、md 至少"每事件 8 字节"且不少于 64），'
      + '不过就抛错、原文与半成品都留着；自检通过才在清单里记 verified:true。'
      + '默认不删原会话，只落文件；v1.1.1 起若设置里 autoQuarantineArchived 开着，归档成功后会紧接着把该会话移进隔离区'
      + '（走完整 apply：锁 → journal → move → verify → refs → commit），保留集合 / 保护集合里的会话不动。',
    parameters: {
      type: 'object',
      additionalProperties: false,
      properties: {
        sessionId: { type: 'string', description: '会话 id（目录名），例如 session-90a15b8b-...' },
        confirm: { type: 'boolean', description: '必须显式传 true 才会写文件' },
        sessionsRoot: { type: 'string', description: '会话日志根，默认 ' + cfg.sessionsRoot },
        protectSessionIds: {
          type: 'array',
          items: { type: 'string' },
          description: 'v1.1.1：受保护的会话（出现在这里就不自动隔离）；当前执行会话默认算保护',
        },
      },
      required: ['sessionId', 'confirm'],
    },
    output: archiveSessionOut,
    execute: async (args, exec) => {
      try {
        const ar = archiveSession(root, cfg, {
          sessionId: args?.sessionId,
          sessionsRoot: args?.sessionsRoot,
          confirm: args?.confirm === true,
        })
        if (!ar.ok) return { ...ar, autoQuarantined: false, quarantineDir: '' }

        // v1.1.1 危险区：归档成功后按设置决定要不要紧接着隔离（三道硬闸在 helper 里）
        const st = loadSettings(root, cfg)
        const protect = new Set(normalizeSessionIdList(args?.protectSessionIds).ids)
        const cur = String((exec && (exec.session?.id || exec.sessionId || exec.agent?.session?.id)) || '').trim()
        if (cur && SESSION_ID_RE.test(cur)) protect.add(cur)
        const q = maybeQuarantineArchived({
          root,
          cfg,
          settings: st,
          sessionId: ar.sessionId || String(args?.sessionId || ''),
          sessionsRoot: String(args?.sessionsRoot || st.sessionsRoot || cfg.sessionsRoot),
          projcacheRoot: st.projcacheRoot || cfg.projcacheRoot,
          protectSessionIds: [...protect],
        })
        return {
          ...ar,
          autoQuarantined: q.autoQuarantined,
          quarantineDir: q.quarantineDir,
          note: ar.note + (q.note ? '\n' + q.note : ''),
        }
      } catch (e) {
        return { ok: false, note: '归档失败：' + (e?.message ?? e), files: [], autoQuarantined: false, quarantineDir: '' }
      }
    },
  }
}

const archiveApplyOut = {
  schema: {
    type: 'object',
    additionalProperties: false,
    required: ['ok', 'dryRun', 'note', 'actions', 'summary'],
    properties: {
      ok: { type: 'boolean' },
      dryRun: { type: 'boolean' },
      note: str,
      keepSessionId: str,
      keepSessionIds: { type: 'array', items: { type: 'string' } },
      autoProtectCurrent: { type: 'boolean' },
      journalPath: str,
      quarantineDir: str,
      actions: {
        type: 'array',
        items: {
          type: 'object',
          additionalProperties: false,
          required: ['kind', 'path', 'ok', 'detail'],
          properties: {
            kind: str, path: str, ok: { type: 'boolean' }, detail: str,
          },
        },
      },
      summary: {
        type: 'object',
        additionalProperties: false,
        properties: {
          movedDirs: num,
          movedProjcache: num,
          changedRefs: num,
          needRestart: { type: 'boolean' },
          failed: num,
          total: num,
          backups: { type: 'array', items: { type: 'string' } },
        },
      },
    },
  },
  render: (_a, v) => [{ type: 'text', text: String(v?.note ?? '') }],
}

function archiveApplyTool(root, cfg) {
  return {
    name: 'mem_archive_apply',
    description:
      'v0.6 删除与引用清理（危险操作：会话进隔离区、引用被改写）。confirm 必须是「删除」两个字才会真执行；'
      + '留空或不传 = 预演（只算不动，返回 dryRun: true 的清单）；传了别的非空字符串 = 整次拒绝。'
      + '真执行时：把这些会话目录和 projcache 整体移进 <记忆根>\\_quarantine\\<YYYYMMDD-HHmmss>\\（不是硬删），'
      + '改 workspace.json / schedule.json / 五个插件配置里的旧引用（旧 id → keepSessionId），'
      + 'profiles\\desktop\\cordis.patch.yml 默认不碰，includePatch=true 才改并需要重启。'
      + 'keepSessionId 默认从「整理设置.json」读；可以显式传（v0.9.3，自动整理的新会话用它把保留集合换成自己），'
      + '但必须是合法会话 id，且不能出现在 sessionIds 里（混进去整次拒绝）。',
    parameters: {
      type: 'object',
      additionalProperties: false,
      properties: {
        sessionIds: {
          type: 'array',
          items: { type: 'string' },
          description: '要清理的会话目录名（清单里勾选的那些）；不能包含 keepSessionId',
        },
        confirm: { type: 'string', description: '必须正好是「删除」两个字才执行；留空或不传 = 预演' },
        includePatch: { type: 'boolean', description: '是否改 profiles\\desktop\\cordis.patch.yml（默认 false；改完要重启）' },
        keepSessionId: {
          type: 'string',
          description: '可选：显式覆盖「整理设置.json」里的保留会话（v0.9.3）；多个用逗号分隔；必须合法，且不能出现在 sessionIds 里',
        },
        keepSessionIds: {
          type: 'array',
          items: { type: 'string' },
          description: '可选：保留会话 id 数组（v0.10.0），优先于 keepSessionId；任何一个出现在 sessionIds 里都整次拒绝',
        },
        sessionsRoot: { type: 'string', description: '会话日志根，默认「整理设置.json」里的，再默认 ' + cfg.sessionsRoot },
        protectSessionIds: {
          type: 'array',
          items: { type: 'string' },
          description: 'v1.0.5：受保护的会话（正在运行的），出现在 sessionIds 里就整次拒绝；工具层默认会把当前会话加进来',
        },
        allowEmptyKeep: {
          type: 'boolean',
          description: 'v1.0.5：默认拒绝空保留集合；确实要"一个都不保留"才传 true（这时跳过引用改写）',
        },
      },
      required: ['sessionIds', 'confirm'],
    },
    output: archiveApplyOut,
    execute: async (args, exec) => {
      const st = loadSettings(root, cfg)
      // v1.0.6：默认自动保护执行中的会话；设置里关掉后只认显式传的 protectSessionIds
      const autoProtect = st.autoProtectCurrent !== false
      const withAuto = (out) => ({ ...out, autoProtectCurrent: autoProtect })
      // 显式传了就覆盖设置文件里的值（自动整理的新会话传自己）；不传沿用设置里的数组
      const rawKeep = args?.keepSessionIds !== undefined
        ? args.keepSessionIds
        : (args?.keepSessionId !== undefined ? args.keepSessionId : st.keepSessionIds)
      const parsedKeep = normalizeSessionIdList(rawKeep)
      if (parsedKeep.bad.length) {
        return withAuto({
          ok: false,
          dryRun: true,
          note: '保留会话 id 不合法（只能字母数字点下划线连字符）：' + parsedKeep.bad.join('、'),
          keepSessionId: '',
          keepSessionIds: [],
          quarantineDir: '',
          actions: [],
          summary: { movedDirs: 0, movedProjcache: 0, changedRefs: 0, backups: [], needRestart: false, failed: 0, total: 0 },
        })
      }
      const keepIds = parsedKeep.ids
      const keepId = keepIds[0] || ''
      // v1.0.5：受保护会话 = 显式传的 + 当前正在执行的会话（宿主会通过 exec 传进来）
      const protectParsed = normalizeSessionIdList(args?.protectSessionIds !== undefined ? args.protectSessionIds : args?.protectSessionId)
      if (protectParsed.bad.length) {
        return withAuto({
          ok: false,
          dryRun: true,
          note: 'protectSessionIds 里有不合法 id：' + protectParsed.bad.join('、'),
          keepSessionId: '',
          keepSessionIds: [],
          quarantineDir: '',
          actions: [],
          summary: { movedDirs: 0, movedProjcache: 0, changedRefs: 0, backups: [], needRestart: false, failed: 0, total: 0 },
        })
      }
      const protectIds = [...protectParsed.ids]
      const currentId = String(
        (exec && (exec.session?.id || exec.sessionId || exec.agent?.session?.id)) || '',
      ).trim()
      if (autoProtect && currentId && SESSION_ID_RE.test(currentId) && !protectIds.includes(currentId)) {
        protectIds.push(currentId)
      }
      try {
        return withAuto(applyArchive({
          root,
          cfg,
          sessionsRoot: String(args?.sessionsRoot || st.sessionsRoot || cfg.sessionsRoot),
          projcacheRoot: st.projcacheRoot || cfg.projcacheRoot,
          keepSessionIds: keepIds,
          sessionIds: args?.sessionIds,
          confirm: args?.confirm,
          includePatch: args?.includePatch === true,
          protectSessionIds: protectIds,
          allowEmptyKeep: args?.allowEmptyKeep === true,
          autoProtectCurrent: autoProtect,
        }))
      } catch (e) {
        return withAuto({
          ok: false,
          dryRun: true,
          note: '执行失败：' + (e?.message ?? e),
          keepSessionId: keepId || '',
          keepSessionIds: keepIds,
          quarantineDir: '',
          actions: [],
          summary: { movedDirs: 0, movedProjcache: 0, changedRefs: 0, backups: [], needRestart: false, failed: 0, total: 0 },
        })
      }
    },
  }
}


const archiveRecoverOut = {
  schema: {
    type: 'object',
    additionalProperties: false,
    required: ['ok', 'dryRun', 'status', 'text'],
    properties: {
      ok: { type: 'boolean' },
      dryRun: { type: 'boolean' },
      status: str,
      path: str,
      text: str,
      actions: {
        type: 'array',
        items: {
          type: 'object',
          additionalProperties: false,
          properties: { step: num, action: str, ok: { type: 'boolean' }, detail: str },
        },
      },
    },
  },
  render: (_a, v) => [{ type: 'text', text: String(v?.text ?? '') }],
}

/** v1.1：按 journal 恢复一份被中断的 apply；不带 path 就扫全部未完成的。 */
function archiveRecoverTool(root, cfg) {
  return {
    name: 'mem_archive_recover',
    description:
      'v1.1 崩溃恢复：读 <记忆根>/.work/journal-*.jsonl，按状态机把没做完的 apply 收尾。'
      + 'confirm 必须是「恢复」两个字才真执行；留空或不传 = 预演（只算不动）。'
      + '不带 path 时扫全部未 commit 的 journal。恢复规则：pending 且目标不在、源在 → 重做；'
      + 'pending 且源不在、目标完整 → 标 done；done 且源还在 → 删源；哈希对不上 → 停指标 manual。',
    parameters: {
      type: 'object',
      additionalProperties: false,
      properties: {
        path: { type: 'string', description: '可选：指定 journal 文件（必须在 <记忆根>/.work 下）；不填就扫全部未完成的' },
        confirm: { type: 'string', description: '必须正好是「恢复」两个字才执行；留空或不传 = 预演' },
      },
      required: [],
    },
    output: archiveRecoverOut,
    execute: async (args) => {
      const confirm = String(args?.confirm ?? '').trim()
      const dry = confirm !== RECOVER_CONFIRM
      const explicit = String(args?.path ?? '').trim()
      let targets = []
      if (explicit) {
        const abs = resolve(explicit)
        const baseDir = resolve(join(root, '.work'))
        if (abs !== baseDir && !abs.startsWith(baseDir + sep)) {
          return { ok: false, dryRun: true, status: 'invalid', path: explicit, text: 'path 不在 <记忆根>/.work 下，拒绝：' + explicit, actions: [] }
        }
        if (!/journal-.*\.jsonl$/.test(abs)) {
          return { ok: false, dryRun: true, status: 'invalid', path: explicit, text: 'path 不像 journal 文件：' + explicit, actions: [] }
        }
        targets = [abs]
      } else {
        targets = pendingJournals(root).map((x) => x.path)
      }
      if (!targets.length) {
        return { ok: true, dryRun: dry, status: 'none', path: '', text: '没有未完成的 journal。', actions: [] }
      }
      const results = targets.map((p) => recoverJournal(p, { confirm }))
      const actions = []
      for (const r of results) {
        for (const a of (r.actions || [])) actions.push({ ...a, path: r.path })
      }
      const ok = results.every((r) => r.ok)
      const status = results.some((r) => r.status === 'manual') ? 'manual' : (dry ? 'open' : 'committed')
      return {
        ok,
        dryRun: dry,
        status,
        path: targets.length === 1 ? targets[0] : '',
        text: results.map((r) => r.text).join('\n\n'),
        actions,
      }
    },
  }
}

// ───────── v0.7 隔离区管理 ─────────

const quarantineListOut = {
  schema: {
    type: 'object',
    additionalProperties: false,
    required: ['ok', 'text', 'batches'],
    properties: {
      ok: { type: 'boolean' },
      text: str,
      totalBatches: num,
      totalSessions: num,
      totalBytes: num,
      batches: {
        type: 'array',
        items: {
          type: 'object',
          additionalProperties: false,
          required: ['stamp', 'dir', 'sessions'],
          properties: {
            stamp: str, dir: str, bytes: num, files: num,
            sessions: {
              type: 'array',
              items: {
                type: 'object',
                additionalProperties: false,
                required: ['id', 'dir'],
                properties: {
                  id: str, dir: str, bytes: num, files: num, projcache: { type: 'boolean' },
                },
              },
            },
          },
        },
      },
    },
  },
  render: (_a, v) => [{ type: 'text', text: String(v?.text ?? '') }],
}

function quarantineListTool(root) {
  return {
    name: 'mem_quarantine_list',
    description:
      '列出隔离区（<记忆根>\\_quarantine）里的批次：每批的时间戳、会话 id、大小、文件数，按批次倒序。'
      + '空批次和坏目录跳过；只读，不移动任何文件。',
    parameters: { type: 'object', properties: {}, additionalProperties: false },
    output: quarantineListOut,
    execute: async () => {
      try {
        const batches = listQuarantine(root)
        const totalSessions = batches.reduce((n, b) => n + b.sessions.length, 0)
        const totalBytes = batches.reduce((n, b) => n + b.bytes, 0)
        const lines = []
        if (!batches.length) {
          lines.push('隔离区是空的（没有可还原的批次）。')
        } else {
          lines.push('隔离区：' + batches.length + ' 批 / ' + totalSessions + ' 个会话 / ' + humanBytes(totalBytes) + '（按批次倒序）')
          for (const b of batches) {
            lines.push('· ' + b.stamp + ' ｜ ' + b.sessions.length + ' 个会话 / ' + humanBytes(b.bytes))
            for (const s of b.sessions) {
              lines.push('   - ' + s.id + '  ' + humanBytes(s.bytes) + ' / ' + s.files + ' 个文件'
                + (s.projcache ? ' · 含 projcache' : ''))
            }
          }
          lines.push('还原用 mem_quarantine_restore（stamp + sessionId，confirm 必须是「恢复」）。')
        }
        return { ok: true, text: lines.join('\n'), totalBatches: batches.length, totalSessions, totalBytes, batches }
      } catch (e) {
        return {
          ok: false, text: '读隔离区失败：' + (e?.message ?? e),
          totalBatches: 0, totalSessions: 0, totalBytes: 0, batches: [],
        }
      }
    },
  }
}

const quarantineRestoreOut = {
  schema: {
    type: 'object',
    additionalProperties: false,
    required: ['ok', 'dryRun', 'note', 'actions', 'summary'],
    properties: {
      ok: { type: 'boolean' },
      dryRun: { type: 'boolean' },
      note: str,
      stamp: str,
      sessionId: str,
      batchDir: str,
      targetDir: str,
      projcacheTarget: str,
      actions: {
        type: 'array',
        items: {
          type: 'object',
          additionalProperties: false,
          required: ['kind', 'path', 'ok', 'detail'],
          properties: { kind: str, path: str, ok: { type: 'boolean' }, detail: str },
        },
      },
      summary: {
        type: 'object',
        additionalProperties: false,
        properties: {
          movedDirs: num,
          movedProjcache: num,
          removedDirs: num,
          failed: num,
          total: num,
        },
      },
    },
  },
  render: (_a, v) => [{ type: 'text', text: String(v?.note ?? '') }],
}

function quarantineRestoreTool(root, cfg) {
  return {
    name: 'mem_quarantine_restore',
    description:
      '把隔离区某一批里的一个会话搬回原位（v0.7）：<批次>\\<sessionId>\\ 整体移回 sessionsRoot\\<sessionId>，'
      + '里面带的 <sessionId>.json（projcache）移回 projcacheRoot。confirm 必须是「恢复」两个字才真执行；'
      + '留空或不传 = 预演（只算不动，返回 dryRun: true）。目标已存在就拒绝、不覆盖；'
      + '路径越界拒绝；成功后清掉空目录，不硬删任何日志。',
    parameters: {
      type: 'object',
      additionalProperties: false,
      properties: {
        stamp: { type: 'string', description: '批次目录名，形如 20261206-201500（先用 mem_quarantine_list 看）' },
        sessionId: { type: 'string', description: '隔离区里那个会话目录名（目录名本身就是 id）' },
        confirm: { type: 'string', description: '必须正好是「恢复」两个字才执行；留空或不传 = 预演' },
        sessionsRoot: { type: 'string', description: '会话日志根，默认「整理设置.json」里的，再默认 ' + cfg.sessionsRoot },
        slug: { type: 'string', description: '可选：还原到 sessionsRoot\\<slug>\\<sessionId>（真实 DSH 按工作区 slug 分目录）；不填就平铺到 sessionsRoot\\<sessionId>' },
      },
      required: ['stamp', 'sessionId'],
    },
    output: quarantineRestoreOut,
    execute: async (args) => {
      const st = loadSettings(root, cfg)
      try {
        return restoreQuarantine(root, cfg, {
          stamp: args?.stamp,
          sessionId: args?.sessionId,
          confirm: args?.confirm,
          slug: args?.slug,
          sessionsRoot: String(args?.sessionsRoot || st.sessionsRoot || cfg.sessionsRoot),
          projcacheRoot: st.projcacheRoot || cfg.projcacheRoot,
        })
      } catch (e) {
        return {
          ok: false,
          dryRun: true,
          note: '执行失败：' + (e?.message ?? e),
          stamp: String(args?.stamp ?? ''),
          sessionId: String(args?.sessionId ?? ''),
          batchDir: '',
          targetDir: '',
          projcacheTarget: '',
          actions: [],
          summary: { movedDirs: 0, movedProjcache: 0, removedDirs: 0, failed: 0, total: 0 },
        }
      }
    },
  }
}

const autoTidyStatusOut = {
  schema: {
    type: 'object',
    additionalProperties: false,
    required: ['ok', 'on', 'percent', 'cooldownMin', 'newSession', 'effort', 'provider', 'model', 'tidyAllOthers', 'autoTidyWorkspaceId', 'keepSessionIds', 'runningTidySession', 'sessions', 'text'],
    properties: {
      ok: { type: 'boolean' },
      on: { type: 'boolean' },
      percent: num,
      cooldownMin: num,
      // v0.9：触发后是不是新开会话跑 / 那个会话的推理等级
      newSession: { type: 'boolean' },
      effort: str,
      // v0.11.0：整理用哪个模型（两个都空 = 沿用旧会话）
      provider: str,
      model: str,
      // v0.9.2：整理范围（true = 除旧会话和整理会话自己以外的所有会话都归档）
      tidyAllOthers: { type: 'boolean' },
      // v2.0.3：体积触发（日志 ≥ autoTidyMinMB 或 轮数 ≥ autoTidyMinTurns）
      autoTidyByVolume: { type: 'boolean' },
      autoTidyMinMB: num,
      autoTidyMinTurns: num,
      autoTidyMinTotalTokens: num,
      // v2.1.0：整理会话挂到哪个工作区（空 = 不挂，落「未分组」）
      autoTidyWorkspaceId: str,
      workspacePath: str,
      workspaceTitle: str,
      workspaceKnown: { type: 'boolean' },
      // v0.10.0：保留会话（勾选的不动）
      keepSessionIds: { type: 'array', items: { type: 'string' } },
      // v0.9.1：当前在跑的整理会话（活着的一个），没有就是 ''
      runningTidySession: str,
      intervalMs: num,
      running: { type: 'boolean' },
      lastTickAt: str,
      checked: num,
      fired: num,
      errors: num,
      lastError: str,
      file: str,
      text: str,
      sessions: {
        type: 'array',
        items: {
          type: 'object',
          additionalProperties: false,
          properties: {
            sessionId: str, shortId: str, ratio: num, percent: num,
            pressureTokens: num, surfaceTokens: num, contextWindow: num,
            source: str, reason: str, lastFiredAt: str,
            fired: { type: 'boolean' }, note: str,
            // v0.9.1：现在能不能整理 + 忙闲（busyKnown=false = 读不到 status，当空闲放行）
            canTidy: { type: 'boolean' },
            busy: { type: 'boolean' },
            busyKnown: { type: 'boolean' },
            // v0.9.5：大任务信号（plan.active / 未完成 todos）；taskKnown=false = 两路都读不到，不拦
            task: { type: 'boolean' },
            taskSource: str,
            taskKnown: { type: 'boolean' },
            // v2.0.3：日志体积 / 轮数 / 是否按体积触发
            logBytes: num,
            turns: num,
            totalTokens: num,
            compactCount: num,
            volumeTrigger: { type: 'boolean' },
            volumeWhy: str,
            // 这次触发开出来的新会话（'' = 没开/没开成）
            spawnedSessionId: str,
          },
        },
      },
    },
  },
  render: (_a, v) => [{ type: 'text', text: String(v?.text ?? '') }],
}

function autoTidyStatusTool(root, cfg, autoTidy) {
  return {
    name: 'mem_auto_tidy_status',
    description:
      '只读：自动整理巡检状态。返回开关、阈值、冷却、巡检间隔、最近一次巡检，'
      + '触发方式（newSession = 新开会话跑整理 / effort = 那个会话的推理等级 / provider + model = 整理用的模型，空表示沿用旧会话 / '
      + 'autoTidyWorkspaceId = 新会话挂到哪个工作区，空表示不挂；workspacePath / workspaceTitle / workspaceKnown 是它现在在 registry.list() 里的样子）、'
      + '整理范围（tidyAllOthers：true = 除整理会话自己以外的所有会话都归档，含当前会话）、'
      + '当前在跑的整理会话（runningTidySession），'
      + '以及每个根会话：最新上下文占用比例（ratio / percent；-1 = 缺 contextWindow 或投影读不到）、'
      + '判定（canTidy / reason：ok / below-threshold / task-in-progress / cooldown / no-context-window——'
      + '其中 task-in-progress = 会话里还有大任务在跑（plan 投影 active 或 todos 还有 pending/in_progress），必须等你确认）、'
      + '大任务信号来源（task / taskSource / taskKnown；taskKnown=false 表示 plan 和 todos 都读不到，不拦）、'
      + '忙闲（busy / busyKnown，仅供参考，不拦触发：要不要动手由新会话里的模型自己判断）、'
      + '体积触发（autoTidyByVolume / autoTidyMinMB / autoTidyMinTurns / autoTidyMinTotalTokens；'
      + '每会话 logBytes / turns / totalTokens / compactCount / volumeTrigger / volumeWhy，'
      + 'reason=volume 表示占比没到线但日志 / 轮数 / 累计 token 到了）、'
      + '上次触发时间和这次触发开出来的新会话（spawnedSessionId）。'
      + '排查「为什么没自动整理」时先看这个。',
    parameters: { type: 'object', properties: {}, additionalProperties: false },
    output: autoTidyStatusOut,
    execute: async () => {
      if (autoTidy && typeof autoTidy.getStatus === 'function') {
        try {
          return autoTidy.getStatus()
        } catch (e) {
          return {
            ok: false, on: false, percent: 85, cooldownMin: 180, newSession: true, effort: 'low',
            provider: '', model: '',
            tidyAllOthers: false, autoTidyWorkspaceId: '', workspacePath: '', workspaceTitle: '', workspaceKnown: false,
            keepSessionIds: [], runningTidySession: '', intervalMs: 60000,
            running: false, lastTickAt: '', checked: 0, fired: 0, errors: 1,
            lastError: String(e && e.message ? e.message : e), file: '', sessions: [],
            text: '读自动整理状态失败：' + (e && e.message ? e.message : e),
          }
        }
      }
      const st = loadSettings(root, cfg)
      const t = tidySettingsOf(st)
      return {
        ok: false, on: t.on, percent: t.percent, cooldownMin: t.cooldownMin,
        newSession: t.newSession, effort: t.effort, provider: t.provider, model: t.model,
        tidyAllOthers: t.allOthers,
        autoTidyByVolume: t.byVolume,
        autoTidyMinMB: t.minMB,
        autoTidyMinTurns: t.minTurns,
        autoTidyMinTotalTokens: t.minTotalTokens,
        // v2.1.0：巡检没起来也把设置里的工作区读出来（找不到实体时 workspaceKnown=false）
        autoTidyWorkspaceId: t.workspaceId,
        workspacePath: '', workspaceTitle: '', workspaceKnown: false,
        keepSessionIds: Array.isArray(st.keepSessionIds) ? st.keepSessionIds : [],
        runningTidySession: '', intervalMs: 60000,
        running: false, lastTickAt: '', checked: 0, fired: 0, errors: 0, lastError: '',
        file: st.file || '', sessions: [],
        text: '自动整理巡检还没启动（插件刚起来或拿不到 agents）。设置：'
          + (t.on ? '开' : '关') + '，阈值 ' + t.percent + '%，冷却 ' + t.cooldownMin + ' 分钟，'
          + (t.newSession ? '新开会话跑（' + t.effort + '）' : '排给当前会话') + '。',
      }
    },
  }
}

const readOut = {
  schema: {
    type: 'object',
    additionalProperties: false,
    required: ['ok', 'file', 'text'],
    properties: {
      ok: { type: 'boolean' },
      file: str,
      text: str,
      totalLines: num,
      lineStart: num,
      lineEnd: num,
      chars: num,
      truncated: { type: 'boolean' },
      nextOffset: num,
    },
  },
  render: (_a, v) => [{ type: 'text', text: String(v?.text ?? '') }],
}

function readTool(root, cfg) {
  return {
    name: 'mem_read',
    description:
      '按文件读记忆档案的一段（只读）：摘要/、原文/*.md、日记/，或 session:<id后6位>。'
      + '支持 offset（起始行）/ limit（最多几行）/ budget（字数上限），返回带出处的片段。',
    parameters: {
      type: 'object',
      additionalProperties: false,
      properties: {
        file: { type: 'string', description: '相对记忆根的路径（摘要/…、原文/….md、日记/…），或 session:<id后6位>' },
        offset: { type: 'number', description: '起始行，1 起，默认 1' },
        limit: { type: 'number', description: '最多读几行；不填读到预算用完' },
        budget: { type: 'number', description: '字数上限，默认 ' + cfg.searchBudget },
      },
      required: ['file'],
    },
    output: readOut,
    execute: async (args) => {
      try {
        return readArchive(root, {
          file: args?.file,
          offset: args?.offset,
          limit: args?.limit,
          budget: Number(args?.budget) > 0 ? Number(args.budget) : cfg.searchBudget,
        })
      } catch (e) {
        return {
          ok: false, file: String(args?.file ?? ''), text: '读取失败：' + (e?.message ?? e),
          totalLines: 0, lineStart: 0, lineEnd: 0, chars: 0, truncated: false, nextOffset: 0,
        }
      }
    },
  }
}


const conflictsOut = {
  schema: {
    type: 'object',
    additionalProperties: false,
    required: ['ok', 'total', 'text', 'groups'],
    properties: {
      ok: { type: 'boolean' },
      total: num,
      byCategory: { type: 'object', additionalProperties: true },
      groups: {
        type: 'array',
        items: {
          type: 'object',
          additionalProperties: false,
          properties: {
            category: str,
            label: str,
            items: { type: 'array', items: { type: 'object', additionalProperties: true } },
          },
        },
      },
      text: str,
    },
  },
  render: (_a, v) => [{ type: 'text', text: String(v?.text ?? '') }],
}

/** v1.3：只读扫全库 active 卡片，按四类给建议；不自动改任何数据。 */
function conflictsTool(root, cfg) {
  return {
    name: 'mem_conflicts',
    description:
      'v1.3 冲突识别（只读，不改数据）：扫全库 active 卡片，两两比 bigram 相似度（阈值 0.45），'
      + '按 fact_update / preference_change / project_progress / contradiction 分组给建议。'
      + 'project_progress 不算冲突；contradiction 标 needs_human，不建议自动覆盖。'
      + 'limit 限制最多返回几对（默认 ' + cfg.listLimit + '）。',
    parameters: {
      type: 'object',
      additionalProperties: false,
      properties: {
        limit: { type: 'number', description: '最多返回几对，默认 ' + cfg.listLimit },
      },
    },
    output: conflictsOut,
    execute: async (args) => {
      const limit = Number(args?.limit) > 0 ? Number(args.limit) : cfg.listLimit
      const { rows } = rowsOf(root)
      // v2.0.1：「都保留」过的对默认跳过（和 /conflicts 一致）
      const dismissed = dismissedPairs(root)
      const all = findConflicts(rows)
        .filter((x) => x.isConflict)
        .filter((x) => !dismissed.has(pairKey(x.a.id, x.b.id)))
      const byCategory = {}
      for (const x of all) byCategory[x.category] = (byCategory[x.category] || 0) + 1
      const picked = all.slice(0, limit)
      const grouped = new Map()
      for (const x of picked) {
        if (!grouped.has(x.category)) grouped.set(x.category, [])
        grouped.get(x.category).push({
          a: x.a, b: x.b, similarity: x.similarity,
          suggestion: x.suggestion, needs_human: x.needs_human, reason: x.reason,
        })
      }
      const groups = [...grouped.entries()].map(([category, items]) => ({
        category, label: CATEGORY_LABELS[category] || category, items,
      }))
      const lines = ['可能的冲突 ' + all.length + ' 对' + (picked.length < all.length ? '（只显示前 ' + picked.length + ' 对）' : '')]
      for (const g of groups) {
        lines.push('')
        lines.push('【' + g.label + '】' + g.items.length + ' 对')
        for (const it of g.items) {
          lines.push('· ' + it.a.id + ' ↔ ' + it.b.id + '（相似 ' + it.similarity + '）：' + it.suggestion)
          lines.push('  A：' + it.a.text)
          lines.push('  B：' + it.b.text)
        }
      }
      if (!all.length) lines.push('没有发现需要处理的冲突。')
      return {
        ok: true,
        total: all.length,
        byCategory,
        groups,
        text: lines.join('\n'),
      }
    },
  }
}

function statsTool(root) {
  return {
    name: 'mem_stats',
    description: '记忆库概览：总数、有效、已遗忘、已覆盖、按类型、按可信度、平均清晰度、待复核（清晰度 < 0.5）。只读。',
    parameters: { type: 'object', properties: {}, additionalProperties: false },
    output: {
      schema: {
        type: 'object',
        additionalProperties: false,
        required: ['total', 'active', 'text'],
        properties: {
          total: num, active: num, forgotten: num, superseded: num,
          avgClarity: num,
          byKind: { type: 'object', additionalProperties: true },
          byConf: { type: 'object', additionalProperties: true },
          fading: num,
          conflicts: { type: 'object', additionalProperties: true },
          pendingReview: {
            type: 'array',
            items: {
              type: 'object',
              additionalProperties: false,
              properties: { id: str, text: str, clarity: num, kind: str, confidence: str },
            },
          },
          text: str,
        },
      },
      render: (_a, v) => [{ type: 'text', text: String(v?.text ?? '') }],
    },
    execute: async () => {
      const { rows, badLines } = rowsOf(root)
      const active = rows.filter((r) => r.status === 'active')
      const byKind = {}
      const byConf = {}
      let sum = 0
      let fading = 0
      for (const r of active) {
        byKind[r.kind] = (byKind[r.kind] || 0) + 1
        byConf[r.confidence] = (byConf[r.confidence] || 0) + 1
        const c = effectiveClarity(r)
        sum += c
        if (c < 0.6 && !r.pinned) fading += 1
      }
      const avg = active.length ? sum / active.length : 0
      // v2.4.0：待复核 = 有效卡里清晰度 < 0.5 的，按清晰度升序（最糊的排最前），最多列 20 条
      const pendingAll = active
        .map((r) => ({ r, c: effectiveClarity(r) }))
        .filter((x) => x.c < 0.5)
        .sort((a, b) => a.c - b.c)
      const pendingReview = pendingAll.slice(0, 20).map((x) => ({
        id: x.r.id,
        text: x.r.text,
        clarity: Number(x.c.toFixed(3)),
        kind: x.r.kind,
        confidence: x.r.confidence,
      }))
      const cf = findConflicts(active).filter((x) => x.isConflict)
      const cfBy = {}
      for (const x of cf) cfBy[x.category] = (cfBy[x.category] || 0) + 1
      const lines = [
        '总数 ' + rows.length + ' ｜ 有效 ' + active.length + ' ｜ 已遗忘 ' + rows.filter((r) => r.status === 'forgotten').length
          + ' ｜ 已覆盖 ' + rows.filter((r) => r.status === 'superseded').length,
        '类型：' + (Object.entries(byKind).map(([k, v]) => k + ' ' + v).join(' ｜ ') || '（空）'),
        '可信度：' + (Object.entries(byConf).map(([k, v]) => k + ' ' + v).join(' ｜ ') || '（空）'),
        '平均清晰度 ' + avg.toFixed(3) + (fading ? '，快忘 ' + fading + ' 条' : ''),
      ]
      if (pendingAll.length) lines.push('待复核 ' + pendingAll.length + ' 条（清晰度 < 0.5）')
      if (cf.length) {
        lines.push('冲突：' + cf.length + ' 条（' + Object.entries(cfBy).map(([k, v]) => (CATEGORY_LABELS[k] || k) + ' ' + v).join(' · ') + '）')
      }
      if (badLines) lines.push('（有 ' + badLines + ' 行 JSON 解析失败，已跳过）')
      return {
        total: rows.length,
        active: active.length,
        forgotten: rows.filter((r) => r.status === 'forgotten').length,
        superseded: rows.filter((r) => r.status === 'superseded').length,
        avgClarity: Number(avg.toFixed(3)),
        byKind, byConf, fading,
        conflicts: { total: cf.length, byCategory: cfBy },
        pendingReview,
        text: lines.join('\n'),
      }
    },
  }
}

export function apply(root, config = {}) {
  const cfg = cfgOf(config)

  // v0.8 自动整理：先建服务，工具和接口都拿同一个实例；agents 到了再开巡检
  let agentsRef = null
  // v0.11.0：面板「整理用哪个模型」要列模型，能拿到哪些服务就传哪些
  let llmRef = null
  let modelCatalogRef = null
  let modelsRef = null
  // v2.1.0：整理会话挂到哪个工作区（宿主 ctx.workspaceRegistry；拿不到就退回旧 cwd）
  let workspacesRef = null
  const autoTidy = createAutoTidyService({
    root: cfg.root,
    cfg,
    getAgents: () => agentsRef,
    logPath: cfg.autoTidyLog,
  })

  // 1) 每轮注入记忆导航（只读，硬预算）
  root.inject(['systemPrompt'], (ctx) => {
    ctx.effect(
      () => ctx.systemPrompt.context({
        name: 'tabularium:nav',
        order: cfg.order,
        interpolate: false,
        text: () => {
          if (!cfg.context) return ''
          try {
            return buildNav(cfg.root, cfg.injectBudget).text
          } catch {
            return ''
          }
        },
      }),
      'dsh-tabularium: 每轮记忆导航',
    )
  })

  // 2) 全部工具（服务依赖只从 inject 拿，不兜底 root.tools）
  root.inject(['tools'], (ctx) => {
    for (const tool of createTools(cfg.root, cfg, autoTidy)) ctx.tools.register(tool)
  })

  // 3) 「自动整理」的宿主半边：拿到 agents，面板接口要用它往会话里排提示词
  root.inject(['agents'], (ctx) => {
    agentsRef = ctx.agents || null
    autoTidy.setAgents(agentsRef)
    // contextPressure 的投影服务 / tokenMeter 都是可选兜底；拿不到不影响主路径
    let sp
    let tm
    try { sp = typeof ctx.get === 'function' ? ctx.get('sessionProjections') : undefined } catch { sp = undefined }
    try { tm = typeof ctx.get === 'function' ? ctx.get('tokenMeter') : undefined } catch { tm = undefined }
    autoTidy.setServices({ sessionProjections: sp, tokenMeter: tm })
    // v0.11.0：模型列表的真实入口是 ctx.llm（dsh-llm 的 LlmService）；
    // modelCatalog / models 是别的版本可能挂的服务，有就一起交给探针
    try { llmRef = typeof ctx.get === 'function' ? ctx.get('llm') : undefined } catch { llmRef = undefined }
    try { modelCatalogRef = typeof ctx.get === 'function' ? ctx.get('modelCatalog') : undefined } catch { modelCatalogRef = undefined }
    try { modelsRef = typeof ctx.get === 'function' ? ctx.get('models') : undefined } catch { modelsRef = undefined }
    if (typeof ctx.effect === 'function') {
      ctx.effect(() => {
        autoTidy.start()
        return () => autoTidy.stop()
      }, 'dsh-tabularium: 自动整理巡检')
    } else {
      autoTidy.start()
    }
  })

  // 3b) v2.1.0：工作区服务。宿主没挂这个服务时不报错，注入永远不触发，
  //     设置里选了工作区也只会「退回沿用旧会话的 cwd」——不能因为可选服务缺了就废掉整条链路。
  root.inject(['workspaceRegistry'], (ctx) => {
    // 注入声明了就直接读；老宿主上服务名对不上时退回 ctx.get，拿不到就当没挂
    let ws = null
    try { ws = ctx.workspaceRegistry } catch { ws = null }
    if (!ws && typeof ctx.get === 'function') {
      try { ws = ctx.get('workspaceRegistry') } catch { ws = null }
    }
    workspacesRef = ws || null
    autoTidy.setServices({ workspaces: workspacesRef })
  })

  // 4) 面板接口（没有 webServer 就跳过）
  try {
    registerApi(root, cfg, () => agentsRef, autoTidy, () => ({
      llm: llmRef, modelCatalog: modelCatalogRef, models: modelsRef, agents: agentsRef,
      workspaces: workspacesRef,
    }))
  } catch {
    /* 面板不是必需的 */
  }
}

