/**
 * 测试夹具：在系统临时目录造一份迷你记忆档案。
 * 只写 %TEMP%，用完删；绝不碰真实记忆目录。
 */

import { mkdtempSync, mkdirSync, writeFileSync, rmSync } from 'node:fs'
import { join } from 'node:path'
import { tmpdir } from 'node:os'

export function makeFixture() {
  const root = mkdtempSync(join(tmpdir(), 'dsh-memory-fixture-'))
  mkdirSync(join(root, '日记', '2026-12'), { recursive: true })
  mkdirSync(join(root, '记忆库'), { recursive: true })

  writeFileSync(join(root, '记忆索引.md'), [
    '# 记忆索引',
    '',
    '## 一、四类东西去哪找',
    '',
    '| 要查什么 | 去哪 |',
    '|---|---|',
    '| 关于这个人（偏好、约定） | [关系.md](关系.md) |',
    '| 机制 / 坑 / 工具 | [01-重要信息.md](01-重要信息.md) |',
    '| 某天发生了什么 | 日记/<YYYY-MM>/<YYYY-MM-DD>.md |',
    '',
    '## 二、别的',
    '无关内容。',
  ].join('\n'), 'utf8')

  writeFileSync(join(root, '关系.md'), [
    '# 关系',
    '',
    '## 他是谁',
    '- 住在杭州，在家。',
    '',
    '## 他在学的',
    '- Python，84 天计划，正在 D15。',
    '',
    '## 情绪这条线',
    '- 2026-11-02 那晚吵过一架。',
  ].join('\n'), 'utf8')

  writeFileSync(join(root, '01-重要信息.md'), '# 重要信息\n\n- 记忆整理用 zstd 多帧解码。\n', 'utf8')
  writeFileSync(join(root, '02-文件与路径地图.md'), '# 路径地图\n\n- 记忆在 C:\\Users\\demo\\memory。\n', 'utf8')

  writeFileSync(join(root, '日记', '2026-12', '2026-12-05.md'), [
    '# 2026-12-05',
    '',
    '## 今天做了什么',
    '',
    '- 试了 ATH-M20X 耳机，板载 3.5 口比十块钱的 USB 声卡干净。',
    '',
    '## 聊了什么',
    '',
    '- 音质档位选到 320k 就够。',
  ].join('\n'), 'utf8')

  writeFileSync(join(root, '日记', '2026-12', '2026-12-06.md'), [
    '# 2026-12-06',
    '',
    '## 今天做了什么',
    '',
    '- 把记忆系统改成插件的第一步：只读工具。',
  ].join('\n'), 'utf8')

  const now = Date.now() / 1000
  const jsonl = [
    { id: 'aaa111', text: '他叫林舟，住杭州', clarity: 1, created_at: now, touched_at: now, half_life_days: 120, pinned: true, tags: ['身份'], source: '关系.md', confidence: 'A', verified_at: now, kind: '偏好', status: 'active' },
    { id: 'bbb222', text: '耳机是铁三角 ATH-M20X', clarity: 0.9, created_at: now, touched_at: now, half_life_days: 365, pinned: false, tags: ['设备'], source: '日记', confidence: 'B', kind: '知识', status: 'active' },
    { id: 'ccc333', text: '他在学 Python', clarity: 0.8, created_at: now, touched_at: now, half_life_days: 30, pinned: false, tags: ['学习'], source: '关系.md', confidence: 'A', kind: '进度', status: 'active' },
  ]
  writeFileSync(join(root, '记忆库', '记忆.jsonl'), jsonl.map((o) => JSON.stringify(o)).join('\n') + '\n{坏行\n', 'utf8')

  return { root, cleanup: () => rmSync(root, { recursive: true, force: true }) }
}
