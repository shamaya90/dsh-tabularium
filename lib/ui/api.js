/**
 * 面板接口。宿主没有 webServer 就静默跳过，不影响工具和注入。
 * 只读：/api/tabularium/{status,overview,entries,search,stats}、/prompt（自动整理提示词）；overview = v1.0.1 的「文件在哪」
 * 整理：/archive（设置）、/archive/plan（扫描）、/archive/session（归档）、
 *      /archive/apply（v0.6 删除与引用清理，confirm 必须是「删除」）
 * 隔离区：/quarantine（列批次）、/quarantine/restore（v0.7 还原，confirm 必须是「恢复」）
 * 自动整理：/auto-tidy（v0.8 巡检状态，只读；v0.9 多 newSession / effort；v0.9.2 多 tidyAllOthers）；
 * 会话列表：/sessions（v0.10.0 只读，给面板「保留会话」多选）
 * 模型列表：/models（v0.11.0 只读，按优先级探测；source 写清楚来源）
 * 工作区列表：/workspaces（v2.1.0 只读，给面板「整理会话挂到哪个工作区」下拉）
 */

import { readJsonl } from '../core/files.js'
import { memoryFilePath } from '../core/paths.js'
import { normalizeRecord, effectiveClarity, formatClarity } from '../core/schema.js'
import { search } from '../retrieve/search.js'
import { verifyRecord } from '../govern/write.js'
import { findConflicts, CATEGORY_LABELS } from '../govern/conflict.js'
import { resolveConflict } from '../govern/conflict-resolve.js'
import { dismissedPairs, pairKey } from '../govern/conflict-dismiss.js'
import { loadSettings, saveSettings, normalizeSessionIdList } from '../archive/settings.js'
import { archivePlan, listSessions, renderPlanTable } from '../archive/plan.js'
import { archiveSession } from '../archive/archive.js'
import { enqueueTidy, TIDY_PROMPT } from '../command.js'
import { applyArchive } from '../archive/apply.js'
import { maybeQuarantineArchived } from '../archive/auto-quarantine.js'
import { listQuarantine, pickSlug, restoreQuarantine } from '../archive/quarantine.js'
import { collectModels } from '../models.js'
import { lp } from '../archive/longpath.js'
import { statSync } from 'node:fs'
import { dirname, join } from 'node:path'
import { fileURLToPath } from 'node:url'

// v1.0.2：插件包自己的目录（lib/ui/api.js → lib/ui → lib → 包根），只用来展示「代码在哪」
const PLUGIN_DIR = dirname(dirname(dirname(fileURLToPath(import.meta.url))))

// v1.0.1：记忆根里到底有哪些东西。只读 stat，不建目录、不抛错
const FILE_ROWS = [
  { key: 'root', label: '记忆根', rel: '', kind: 'dir' },
  { key: 'memory', label: '记忆库/记忆.jsonl', rel: join('记忆库', '记忆.jsonl'), kind: 'file' },
  { key: 'relation', label: '关系.md', rel: '关系.md', kind: 'file' },
  { key: 'info', label: '01-重要信息.md', rel: '01-重要信息.md', kind: 'file' },
  { key: 'map', label: '02-文件与路径地图.md', rel: '02-文件与路径地图.md', kind: 'file' },
  { key: 'index', label: '记忆索引.md', rel: '记忆索引.md', kind: 'file' },
  { key: 'settings', label: '整理设置.json', rel: '整理设置.json', kind: 'file' },
  { key: 'diary', label: '日记/', rel: '日记', kind: 'dir' },
  { key: 'summary', label: '摘要/', rel: '摘要', kind: 'dir' },
  { key: 'raw', label: '原文/', rel: '原文', kind: 'dir' },
  { key: 'work', label: '.work/', rel: '.work', kind: 'dir' },
]

function describeFiles(root) {
  return FILE_ROWS.map((row) => {
    const path = row.rel ? join(root, row.rel) : root
    const out = { key: row.key, label: row.label, path, kind: row.kind, exists: false }
    try {
      const st = statSync(lp(path))
      out.exists = true
      if (st.isFile()) out.bytes = st.size
      out.mtime = st.mtimeMs
    } catch {
      /* 不存在 / 没权限：exists:false，不创建、不抛 */
    }
    return out
  })
}

/**
 * v2.1.0：宿主 workspaceRegistry → [{id,path,title,sessionCount}]。
 * 服务不在 / list() 抛错 / 形状不对，一律返回空数组——面板只画「不挂（未分组）」，不报错。
 */
export function listWorkspaces(registry) {
  if (!registry || typeof registry.list !== 'function') return []
  let list = null
  try { list = registry.list() } catch { return [] }
  if (!Array.isArray(list)) return []
  const rows = []
  for (const w of list) {
    if (!w) continue
    const id = String(w.id ?? '')
    if (!id) continue
    let sessionCount = 0
    try {
      const ids = w.sessionIds
      sessionCount = Array.isArray(ids) ? ids.length : 0
    } catch {
      /* sessionIds 的 getter 会校验 header，坏了就按 0 报，不让列表整体失败 */
    }
    rows.push({
      id,
      path: String(w.path ?? ''),
      title: String(w.title ?? ''),
      sessionCount,
    })
  }
  return rows
}

function sendJson(res, code, body) {
  const text = JSON.stringify(body)
  res.statusCode = code
  res.setHeader('content-type', 'application/json; charset=utf-8')
  res.end(text)
}

function readBody(req) {
  return new Promise((resolve) => {
    let buf = ''
    req.on('data', (c) => { buf += c })
    req.on('end', () => resolve(buf))
  })
}

function entries(root, { kind, confidence, limit, includeClosed } = {}) {
  const { rows, badLines } = readJsonl(memoryFilePath(root))
  const recs = rows.map(normalizeRecord)
  const filtered = recs.filter((r) => {
    if (!includeClosed && r.status !== 'active') return false
    if (kind && r.kind !== kind) return false
    if (confidence && r.confidence !== confidence) return false
    return true
  })
  filtered.sort((a, b) => effectiveClarity(b) - effectiveClarity(a))
  const n = Number(limit) > 0 ? Number(limit) : filtered.length
  return {
    total: recs.length,
    shown: Math.min(n, filtered.length),
    badLines,
    rows: filtered.slice(0, n).map((r) => ({
      id: r.id,
      text: r.text,
      kind: r.kind,
      tier: r.tier,
      confidence: r.confidence,
      clarity: formatClarity(effectiveClarity(r)),
      pinned: r.pinned,
      tags: r.tags,
      source: r.source,
      status: r.status,
    })),
  }
}

export function registerApi(root, cfg, getAgents, autoTidy, getServices) {
  root.inject(['webServer'], (ctx) => {
    const server = ctx.webServer || (typeof ctx.get === 'function' ? ctx.get('webServer') : undefined)
    if (!server || typeof server.register !== 'function') return

    const handler = async (req, res) => {
      try {
        const url = new URL(req.url || '/', 'http://127.0.0.1')
        const p = url.pathname.replace(/^\/api\/tabularium/, '') || '/'
        // 唯一写入口：面板上改可信度。点击本来就是本人操作，按 by_user 处理。
        if (req.method === 'POST' && (p === '/confidence' || p === '/verify')) {
          const raw = await new Promise((resolve) => {
            let buf = ''
            req.on('data', (c) => { buf += c })
            req.on('end', () => resolve(buf))
          })
          let body = {}
          try { body = JSON.parse(raw || '{}') } catch { return sendJson(res, 400, { ok: false, error: 'body 不是 JSON' }) }
          const r = verifyRecord(cfg.root, { key: body.id || body.key, to: body.to, byUser: true })
          return sendJson(res, r.ok ? 200 : 400, r)
        }
        // ── 整理页：设置 / 扫描 / 归档（这一页的写操作只落「整理设置.json」和 原文/，不删任何会话）
        if (req.method === 'POST' && p === '/archive/settings') {
          let body = {}
          try { body = JSON.parse((await readBody(req)) || '{}') } catch { return sendJson(res, 400, { ok: false, note: 'body 不是 JSON' }) }
          const r = saveSettings(cfg.root, body, cfg)
          return sendJson(res, r.ok ? 200 : 400, r)
        }
        if (req.method === 'POST' && p === '/archive/session') {
          let body = {}
          try { body = JSON.parse((await readBody(req)) || '{}') } catch { return sendJson(res, 400, { ok: false, note: 'body 不是 JSON' }) }
          const st = loadSettings(cfg.root, cfg)
          const r = archiveSession(cfg.root, cfg, {
            sessionId: body.sessionId,
            sessionsRoot: st.sessionsRoot,
            confirm: body.confirm === true,
          })
          if (!r.ok) return sendJson(res, 400, { ...r, autoQuarantined: false, quarantineDir: '' })
          // v1.1.1 危险区：面板归档成功后也走同一套自动隔离（三道硬闸在 helper 里）
          const protect = normalizeSessionIdList(body.protectSessionIds !== undefined ? body.protectSessionIds : body.protectSessionId).ids
          const q = maybeQuarantineArchived({
            root: cfg.root,
            cfg,
            settings: st,
            sessionId: r.sessionId || String(body.sessionId || ''),
            sessionsRoot: st.sessionsRoot || cfg.sessionsRoot,
            projcacheRoot: st.projcacheRoot || cfg.projcacheRoot,
            protectSessionIds: protect,
          })
          return sendJson(res, 200, {
            ...r,
            autoQuarantined: q.autoQuarantined,
            quarantineDir: q.quarantineDir,
            note: r.note + (q.note ? '\n' + q.note : ''),
          })
        }
        if (req.method === 'POST' && p === '/archive/apply') {
          let body = {}
          try { body = JSON.parse((await readBody(req)) || '{}') } catch { return sendJson(res, 400, { ok: false, note: 'body 不是 JSON', actions: [], summary: {} }) }
          const st = loadSettings(cfg.root, cfg)
          const autoProtect = st.autoProtectCurrent !== false
          const result = applyArchive({
            root: cfg.root,
            cfg,
            sessionsRoot: st.sessionsRoot || cfg.sessionsRoot,
            projcacheRoot: st.projcacheRoot || cfg.projcacheRoot,
            // v0.9.3：body.keepSessionId 显式覆盖设置文件里的值；不传沿用老行为
            // v0.10.0：数组 / 逗号分隔字符串 / 老的单数 keepSessionId 都认
            keepSessionIds: body.keepSessionIds !== undefined
              ? body.keepSessionIds
              : (body.keepSessionId !== undefined ? body.keepSessionId : st.keepSessionIds),
            sessionIds: body.sessionIds,
            confirm: body.confirm,
            includePatch: body.includePatch === true,
            // v1.0.5：受保护会话与空保留逃生口（面板/脚本显式传）
            protectSessionIds: body.protectSessionIds !== undefined ? body.protectSessionIds : body.protectSessionId,
            allowEmptyKeep: body.allowEmptyKeep === true,
            autoProtectCurrent: autoProtect,
          })
          return sendJson(res, result.ok ? 200 : 400, { ...result, autoProtectCurrent: autoProtect })
        }
        // ── v0.7 隔离区：列批次 / 还原（confirm 必须是「恢复」）
        if (req.method === 'GET' && p === '/quarantine') {
          const batches = listQuarantine(cfg.root)
          return sendJson(res, 200, {
            ok: true,
            batches,
            totalBatches: batches.length,
            totalSessions: batches.reduce((n, b) => n + b.sessions.length, 0),
          })
        }
        if (req.method === 'POST' && p === '/quarantine/restore') {
          let body = {}
          try { body = JSON.parse((await readBody(req)) || '{}') } catch { return sendJson(res, 400, { ok: false, dryRun: true, note: 'body 不是 JSON', actions: [], summary: {} }) }
          const st = loadSettings(cfg.root, cfg)
          const sessionsRoot = st.sessionsRoot || cfg.sessionsRoot
          // 面板不传 slug 时，按 sessionsRoot 下唯一的工作区目录兜底（真实 DSH 的会话在 <slug>\<id>）
          const slug = String(body.slug || '').trim() || pickSlug(sessionsRoot)
          const result = restoreQuarantine(cfg.root, cfg, {
            stamp: body.stamp,
            sessionId: body.sessionId,
            confirm: body.confirm,
            slug,
            sessionsRoot,
            projcacheRoot: st.projcacheRoot || cfg.projcacheRoot,
          })
          return sendJson(res, result.ok ? 200 : 400, result)
        }
        if (req.method === 'GET' && p === '/debug') {
          const agents = typeof getAgents === 'function' ? getAgents() : null
          const ids = url.searchParams.getAll('id')
          return sendJson(res, 200, {
            ok: true,
            hasAgents: Boolean(agents),
            methods: agents ? Object.keys(agents).slice(0, 20) : [],
            handles: ids.map((id) => {
              let handle = null
              try { handle = agents ? agents.get(id) : null } catch (e) { return { id, error: String(e && e.message ? e.message : e) } }
              const agent = handle && handle.agent ? handle.agent : handle
              return {
                id,
                found: Boolean(handle),
                keys: handle ? Object.keys(handle).slice(0, 30) : [],
                hasAgent: Boolean(handle && handle.agent),
                hasFollowup: Boolean(agent && typeof agent.followup === 'function'),
                hasSteer: Boolean(agent && typeof agent.steer === 'function'),
              }
            }),
          })
        }
        if (req.method === 'POST' && p === '/tidy') {
          let body = {}
          try { body = JSON.parse((await readBody(req)) || '{}') } catch { return sendJson(res, 400, { ok: false, note: 'body 不是 JSON' }) }
          const r = enqueueTidy(typeof getAgents === 'function' ? getAgents() : null, body.sessionId)
          return sendJson(res, r.ok ? 200 : 400, r)
        }
        // v0.7：客户端「自动整理」只取提示词填进输入框，不排消息（POST /tidy 保留给旧客户端）
        if (p === '/prompt') {
          return sendJson(res, 200, { ok: true, text: TIDY_PROMPT })
        }
        if (req.method === 'GET' && p === '/auto-tidy') {
          if (autoTidy && typeof autoTidy.getStatus === 'function') {
            try {
              return sendJson(res, 200, autoTidy.getStatus())
            } catch {
              /* 状态读失败也走下面的兜底，不让整个接口 500 */
            }
          }
          const st = loadSettings(cfg.root, cfg)
          return sendJson(res, 200, {
            ok: false,
            on: st.autoTidyOn !== false,
            percent: st.autoTidyPercent,
            cooldownMin: st.autoTidyCooldownMin,
            // v0.9：新开会话跑 / 推理等级（巡检没起来时也把设置读出来，面板才画得对）
            newSession: st.autoTidyNewSession !== false,
            effort: st.autoTidyEffort || 'low',
            // v0.9.2：整理范围（默认只归档主线）
            tidyAllOthers: st.tidyAllOthers === true,
            // v2.1.0：整理会话挂到哪个工作区（巡检没起来时只回设置里的值，不查 registry）
            autoTidyWorkspaceId: st.autoTidyWorkspaceId || '',
            workspacePath: '', workspaceTitle: '', workspaceKnown: false,
            runningTidySession: '',
            intervalMs: 60000,
            running: false,
            lastTickAt: '',
            checked: 0,
            fired: 0,
            errors: 0,
            lastError: '',
            file: st.file || '',
            sessions: [],
            text: '自动整理巡检还没启动。',
          })
        }
        if (req.method === 'GET' && p === '/archive') {
          // v1.0.0：把实际 root 一起回给面板，帮助文案就不用写死路径了
          return sendJson(res, 200, { ok: true, root: cfg.root, settings: loadSettings(cfg.root, cfg) })
        }
        if (req.method === 'GET' && p === '/archive/plan') {
          const st = loadSettings(cfg.root, cfg)
          // keepSessionIds 可以重复传，也可以用老参数 keepSessionId（逗号分隔）
          const repeated = url.searchParams.getAll('keepSessionIds')
          const rawKeep = repeated.length
            ? repeated.join(',')
            : (url.searchParams.get('keepSessionIds') || url.searchParams.get('keepSessionId') || '')
          const listed = normalizeSessionIdList(rawKeep).ids
          // v1.0.0：保留集合可以为空（就是全都不保留）
          const keepIds = listed.length ? listed : st.keepSessionIds
          const r = archivePlan(cfg.root, cfg, { sessionsRoot: st.sessionsRoot, keepSessionIds: keepIds })
          return sendJson(res, 200, { ok: true, planPath: r.planPath, text: r.text, plan: r.plan, keepSessionIds: r.plan.keepSessionIds })
        }
        // v2.1.0：面板「整理会话挂到哪个工作区」下拉的数据源。宿主没有 workspaceRegistry 就是空数组
        if (req.method === 'GET' && p === '/workspaces') {
          const svc = typeof getServices === 'function' ? (getServices() || {}) : {}
          return sendJson(res, 200, listWorkspaces(svc.workspaces))
        }
        // v0.11.0：面板「整理用的模型」下拉的数据源。source 写清楚走的是哪一条探测
        if (req.method === 'GET' && p === '/models') {
          const svc = typeof getServices === 'function' ? (getServices() || {}) : {}
          const live = (typeof getAgents === 'function' ? getAgents() : null) || svc.agents || null
          const r = await collectModels({ ...svc, agents: live })
          return sendJson(res, 200, { ok: r.ok, source: r.source, effortsSource: r.effortsSource, models: r.models })
        }
        // v0.10.0：面板「保留会话」多选列表的数据源（只读，不写 .work 清单）
        if (req.method === 'GET' && p === '/sessions') {
          const st = loadSettings(cfg.root, cfg)
          const listed = normalizeSessionIdList(url.searchParams.get('keepSessionIds') || url.searchParams.get('keepSessionId') || '').ids
          const keepIds = listed.length ? listed : st.keepSessionIds
          const r = listSessions({ root: cfg.root, cfg, sessionsRoot: st.sessionsRoot, keepSessionIds: keepIds })
          return sendJson(res, 200, {
            ok: true,
            sessionsRoot: r.sessionsRoot,
            keepSessionIds: r.keepSessionIds,
            counts: r.counts,
            sessions: r.sessions.map((s) => ({
              id: s.id, shortId: s.shortId, title: s.title, turns: s.turns, bytes: s.bytes,
              class: s.class, reason: s.reason, createdAt: s.createdAt,
            })),
          })
        }
        if (p === '/conflicts/resolve' && req.method === 'POST') {
          let body = {}
          try { body = JSON.parse((await readBody(req)) || '{}') } catch { return sendJson(res, 400, { ok: false, note: 'body 不是 JSON', category: '' }) }
          const r = resolveConflict(cfg.root, body)
          return sendJson(res, r.ok ? 200 : 400, r)
        }
        if (req.method !== 'GET') return sendJson(res, 405, { ok: false, error: 'method not allowed' })

        if (p === '/' || p === '/status') {
          return sendJson(res, 200, {
            ok: true,
            root: cfg.root,
            budget: cfg.injectBudget,
            counts: entries(cfg.root, {}).total,
          })
        }
        if (p === '/overview') {
          return sendJson(res, 200, { ok: true, root: cfg.root, pluginDir: PLUGIN_DIR, files: describeFiles(cfg.root) })
        }
        if (p === '/entries') {
          return sendJson(res, 200, { ok: true, ...entries(cfg.root, {
            kind: url.searchParams.get('kind') || '',
            confidence: url.searchParams.get('confidence') || '',
            limit: Number(url.searchParams.get('limit')) || 40,
            includeClosed: url.searchParams.get('all') === '1',
          }) })
        }
        if (p === '/search') {
          const kind = url.searchParams.get('kind') || ''
          const confidence = url.searchParams.get('confidence') || ''
          const st = loadSettings(cfg.root, cfg)
          // v2.0：面板传 vector=1 才走向量；否则与 1.3 完全同路
          const useVec = url.searchParams.get('vector') === '1'
          const r = search({
            root: cfg.root,
            q: url.searchParams.get('q') || '',
            date: url.searchParams.get('date') || '',
            file: url.searchParams.get('file') || '',
            budget: Number(url.searchParams.get('budget')) || cfg.searchBudget,
            scope: url.searchParams.get('scope') || 'all',
            includeClosed: url.searchParams.get('all') === '1',
            vector: useVec,
            vectorWeight: st.vectorWeight,
            embedCmd: st.vectorEmbedCmd,
          })
          // v0.12.1：面板把「类型 / 可信度」一起发过来；只筛带这两个字段的命中（记忆卡片），
          // 文档命中没有 kind，筛了就按筛选条件的字面意思丢掉。
          if (!kind && !confidence) return sendJson(res, 200, { ok: true, ...r })
          const hits = (r.hits || []).filter((hit) => (!kind || hit.kind === kind) && (!confidence || hit.confidence === confidence))
          return sendJson(res, 200, { ok: true, ...r, hits, filtered: true })
        }
        if (p === '/stats') {
          const { rows } = readJsonl(memoryFilePath(cfg.root))
          const recs = rows.map(normalizeRecord)
          const active = recs.filter((r) => r.status === 'active')
          const byKind = {}
          const byConf = {}
          let sum = 0
          for (const r of active) {
            byKind[r.kind] = (byKind[r.kind] || 0) + 1
            byConf[r.confidence] = (byConf[r.confidence] || 0) + 1
            sum += effectiveClarity(r)
          }
          // v1.3：冲突计数（只算真冲突；进度推进不算）
          const cf = findConflicts(active).filter((x) => x.isConflict)
          const cfBy = {}
          for (const x of cf) cfBy[x.category] = (cfBy[x.category] || 0) + 1
          return sendJson(res, 200, {
            ok: true,
            total: recs.length,
            active: active.length,
            forgotten: recs.filter((r) => r.status === 'forgotten').length,
            superseded: recs.filter((r) => r.status === 'superseded').length,
            byKind, byConf,
            avgClarity: active.length ? Number((sum / active.length).toFixed(3)) : 0,
            conflicts: { total: cf.length, byCategory: cfBy },
          })
        }
        if (p === '/conflicts') {
          const limit = Number(url.searchParams.get('limit')) || 50
          const { rows } = readJsonl(memoryFilePath(cfg.root))
          // v2.0.1：「都保留」过的对默认跳过
          const dismissed = dismissedPairs(cfg.root)
          const all = findConflicts(rows.map(normalizeRecord))
            .filter((x) => x.isConflict)
            .filter((x) => !dismissed.has(pairKey(x.a.id, x.b.id)))
          const byCategory = {}
          for (const x of all) byCategory[x.category] = (byCategory[x.category] || 0) + 1
          const grouped = new Map()
          for (const x of all.slice(0, limit)) {
            if (!grouped.has(x.category)) grouped.set(x.category, [])
            grouped.get(x.category).push({
              a: x.a, b: x.b, similarity: x.similarity,
              suggestion: x.suggestion, needs_human: x.needs_human, reason: x.reason,
            })
          }
          return sendJson(res, 200, {
            ok: true,
            total: all.length,
            byCategory,
            groups: [...grouped.entries()].map(([category, items]) => ({
              category, label: CATEGORY_LABELS[category] || category, items,
            })),
          })
        }
        return sendJson(res, 404, { ok: false, error: 'not found' })
      } catch (e) {
        return sendJson(res, 500, { ok: false, error: String(e && e.message ? e.message : e) })
      }
    }

    try {
      ctx.effect(
        () => server.register({
          kind: 'prefix',
          path: '/api/tabularium',
          handler: (req, res) => {
            Promise.resolve(handler(req, res)).catch((e) => {
              try { sendJson(res, 500, { ok: false, error: String(e && e.message ? e.message : e) }) } catch { /* 已发过 */ }
            })
          },
        }),
        'dsh-tabularium: /api/tabularium',
      )
    } catch {
      /* 面板不是必需的 */
    }
  })
}
