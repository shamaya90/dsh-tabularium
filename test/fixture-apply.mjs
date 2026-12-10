/**
 * v0.6 测试夹具：假 DSH 家目录 + 假记忆根，全部落在 %TEMP%。
 *
 *   <base>/home/                        ← DSH 家目录（由 sessionsRoot 的上一级推出来）
 *     sessions/<slug>/<session-id>/session.v4.jsonl.zstd
 *     storages/workspace.json
 *     storages/schedule.json
 *     bili-duty/config.json, feiyu-mood/config.json,
 *     speak-up-config.json, tts-bridge.json, tts-bridge-diag.json
 *     profiles/desktop/cordis.patch.yml
 *   <base>/memory/                      ← 记忆根
 *     关系.md / 日记 / 摘要 / 原文 / 记忆库
 *
 * 绝不碰真实目录。
 */

import { mkdtempSync, mkdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { tmpdir } from 'node:os'
import { makeLog, sessionEvent, userEvent, assistantEvent, turnStart } from './fixture-archive.mjs'

export const KEEP = 'session-keep-0a0a0a'
export const MAIN = 'session-main-1b1b1b'
export const CHILD = 'session-child-2c2c2c'
export const EMPTY = 'session-empty-3d3d3d'
export const SLUG = '--C-fake-ws--'

export function makeApplyFixture() {
  const base = mkdtempSync(join(tmpdir(), 'dsh-apply-fixture-'))
  const home = join(base, 'home')
  const sessionsRoot = join(home, 'sessions')
  const projcacheRoot = join(home, 'storages', 'session_projcache', 'sessions')
  const root = join(base, 'memory')

  mkdirSync(join(sessionsRoot, SLUG), { recursive: true })
  mkdirSync(projcacheRoot, { recursive: true })
  mkdirSync(join(home, 'storages'), { recursive: true })
  mkdirSync(join(home, 'bili-duty'), { recursive: true })
  mkdirSync(join(home, 'feiyu-mood'), { recursive: true })
  mkdirSync(join(home, 'profiles', 'desktop'), { recursive: true })
  mkdirSync(join(root, '日记', '2026-12'), { recursive: true })
  mkdirSync(join(root, '摘要'), { recursive: true })
  mkdirSync(join(root, '原文'), { recursive: true })
  mkdirSync(join(root, '记忆库'), { recursive: true })

  const putSession = (id, text) => {
    const dir = join(sessionsRoot, SLUG, id)
    mkdirSync(dir, { recursive: true })
    writeFileSync(join(dir, 'session.v4.jsonl.zstd'), makeLog([
      sessionEvent(id),
      turnStart(1),
      userEvent(1, text),
      assistantEvent(1, '收到：' + text),
    ], 2))
    writeFileSync(join(projcacheRoot, id + '.json'), JSON.stringify({
      version: 7,
      record: {
        identity: { formatVersion: 4, createdAt: 1796516510000 },
        rows: {
          title: { ver: 1, seq: 1, val: '假会话 ' + text },
          sessionStats: { ver: 1, seq: 1, val: { turns: 1 } },
        },
      },
    }, null, 1), 'utf8')
  }
  putSession(KEEP, '保留会话')
  putSession(MAIN, '要删的主线')
  putSession(CHILD, '要删的子代理')
  putSession(EMPTY, '要删的空会话')

  // v2.4.0：apply 对有内容的会话要求归档件合格。这里放的是"老归档"（没有 manifest、没有 verified），
  // 走宽检：jsonl > 1024 字节、md 非空；文件名按归档命名规则 <日期>_<标题>_<id 后 6 位>.jsonl
  for (const id of [KEEP, MAIN, CHILD, EMPTY]) {
    const short = id.slice(-6)
    const base = '2026-12-06_假归档_' + short
    const lines = [JSON.stringify(sessionEvent(id)), JSON.stringify(turnStart(1))]
    for (let i = 0; i < 40; i += 1) lines.push(JSON.stringify(userEvent(1, '假归档内容 ' + i)))
    writeFileSync(join(root, '原文', base + '.jsonl'), lines.join('\n') + '\n', 'utf8')
    writeFileSync(join(root, '原文', base + '.md'), '# 假归档转写\n\n' + id + '\n', 'utf8')
  }

  const wsPath = join(home, 'storages', 'workspace.json')
  const schPath = join(home, 'storages', 'schedule.json')
  const biliPath = join(home, 'bili-duty', 'config.json')
  const feiyuPath = join(home, 'feiyu-mood', 'config.json')
  const speakPath = join(home, 'speak-up-config.json')
  const ttsPath = join(home, 'tts-bridge.json')
  const ttsDiagPath = join(home, 'tts-bridge-diag.json')
  const patchPath = join(home, 'profiles', 'desktop', 'cordis.patch.yml')

  writeFileSync(wsPath, JSON.stringify({
    unit: { name: 'workspace', version: 2 },
    global: {
      initialized: true,
      defaultWorkspaceId: 'ws-1',
      workspaceIds: ['ws-1'],
      archivedSessionIds: [MAIN, KEEP],
      pinnedSessionIds: [CHILD],
    },
    tables: {
      workspaces: {
        'ws-1': {
          path: 'C:\\fake\\ws',
          title: '假工作区',
          sessionIds: [KEEP, MAIN, CHILD, EMPTY],
          createdAt: '2026-10-21T02:07:16.862Z',
          updatedAt: '2026-12-06T00:21:22.236Z',
        },
      },
    },
  }, null, 2) + '\n', 'utf8')

  writeFileSync(schPath, JSON.stringify({
    unit: { name: 'schedule', version: 2 },
    global: null,
    tables: {
      tasks: {
        'schedule-a': {
          record: { id: 'schedule-a', kind: 'daily', title: '任务 A' },
          involvedSessionIds: [KEEP, MAIN, CHILD],
          status: 'active',
          target: { kind: 'session', sessionId: MAIN },
        },
        'schedule-b': {
          record: { id: 'schedule-b', kind: 'daily', title: '任务 B' },
          involvedSessionIds: [KEEP],
          status: 'paused',
          target: { kind: 'session', sessionId: KEEP },
        },
        'schedule-c': {
          record: { id: 'schedule-c', kind: 'weekly', title: '任务 C' },
          involvedSessionIds: [CHILD],
          status: 'active',
          target: { kind: 'session', sessionId: CHILD },
        },
        'schedule-d': {
          record: { id: 'schedule-d', kind: 'rrule', title: '任务 D' },
          involvedSessionIds: [MAIN, 'session-other'],
          status: 'active',
          target: { kind: 'session', sessionId: MAIN },
        },
      },
    },
  }, null, 2) + '\n', 'utf8')

  writeFileSync(biliPath, JSON.stringify({ targetSession: MAIN, perDay: 3 }, null, 2) + '\n', 'utf8')
  writeFileSync(feiyuPath, JSON.stringify({
    slots: [{ id: '__default__', sessions: [MAIN, KEEP] }],
    targetSession: CHILD,
    selfName: '长庚',
  }, null, 2) + '\n', 'utf8')
  writeFileSync(speakPath, JSON.stringify({ sessionId: CHILD, injectMode: 'off' }, null, 2) + '\n', 'utf8')
  writeFileSync(ttsPath, JSON.stringify({ target: MAIN, voice: 'x' }, null, 2) + '\n', 'utf8')
  writeFileSync(ttsDiagPath, JSON.stringify({ last: 'ok', at: '2026-12-06' }, null, 2) + '\n', 'utf8')
  writeFileSync(patchPath, [
    '# 假 cordis.patch.yml',
    'plugins:',
    '  - id: demo',
    '    config:',
    '      targetSession: ' + MAIN,
    '      includePatch: false',
    '',
  ].join('\n'), 'utf8')

  const relationPath = join(root, '关系.md')
  const diaryPath = join(root, '日记', '2026-12', '2026-12-06.md')
  const summaryPath = join(root, '摘要', '2026-12-06_假摘要_abc123.md')
  const rawPath = join(root, '原文', '2026-12-06_假原文_abc123.md')
  const memoryPath = join(root, '记忆库', '记忆.jsonl')
  writeFileSync(relationPath, '# 关系\n\n- 锚点：这条不许动。\n', 'utf8')
  writeFileSync(diaryPath, '# 2026-12-06\n\n- 假日记，不许动。\n', 'utf8')
  writeFileSync(summaryPath, '# 假摘要\n\n- 不许动。\n', 'utf8')
  writeFileSync(rawPath, '# 假原文\n\n- 不许动。\n', 'utf8')
  writeFileSync(memoryPath, JSON.stringify({ id: 'aaa111', text: '假记忆', status: 'active' }) + '\n', 'utf8')

  const read = (p) => readFileSync(p, 'utf8')
  const original = {
    workspace: read(wsPath),
    schedule: read(schPath),
    bili: read(biliPath),
    feiyu: read(feiyuPath),
    speak: read(speakPath),
    tts: read(ttsPath),
    ttsDiag: read(ttsDiagPath),
    patch: read(patchPath),
    relation: read(relationPath),
    diary: read(diaryPath),
    summary: read(summaryPath),
    raw: read(rawPath),
    memory: read(memoryPath),
    logs: Object.fromEntries([KEEP, MAIN, CHILD, EMPTY].map((id) => [id, readFileSync(join(sessionsRoot, SLUG, id, 'session.v4.jsonl.zstd'))])),
  }

  return {
    base, home, root, sessionsRoot, projcacheRoot, slug: SLUG,
    ids: { keep: KEEP, main: MAIN, child: CHILD, empty: EMPTY },
    paths: {
      workspace: wsPath, schedule: schPath, bili: biliPath, feiyu: feiyuPath,
      speak: speakPath, tts: ttsPath, ttsDiag: ttsDiagPath, patch: patchPath,
      relation: relationPath, diary: diaryPath, summary: summaryPath, raw: rawPath, memory: memoryPath,
    },
    original,
    sessionDir: (id) => join(sessionsRoot, SLUG, id),
    projcachePath: (id) => join(projcacheRoot, id + '.json'),
    cleanup: () => rmSync(base, { recursive: true, force: true }),
  }
}
