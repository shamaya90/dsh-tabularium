/**
 * v0.2 自检：假 ctx 下把七个工具都过一遍（写操作只落在 %TEMP% 的 fixture 上）。
 * 运行：node test/selftest-write.mjs
 */
import { readdirSync, readFileSync } from 'node:fs'
import { makeFixture } from './fixture.mjs'
import { createTools } from '../lib/index.js'
import { resolveConfig } from '../lib/config.js'
import { readJsonl } from '../lib/core/files.js'
import { join } from 'node:path'

const fx = makeFixture()
const cfg = resolveConfig({ root: fx.root })
const tools = Object.fromEntries(createTools(fx.root, cfg).map((t) => [t.name, t]))
console.log('注册的工具：', Object.keys(tools).join(', '))

const call = async (name, args) => {
  const r = await tools[name].execute(args ?? {}, {})
  return r
}

console.log('\n① mem_add 新记录')
const a1 = await call('mem_add', { text: '自检：他习惯熬夜', kind: '偏好', confidence: 'B', tags: ['自检'] })
console.log('  ', JSON.stringify(a1))

console.log('② mem_add 重复同一条（应该返回已有 id、不重复写）')
const a2 = await call('mem_add', { text: '自检：他习惯熬夜', kind: '偏好', confidence: 'B' })
console.log('  ', JSON.stringify(a2))

console.log('③ mem_verify C→A 不带 by_user（应该被拒）')
const c1 = await call('mem_add', { text: '自检：他可能讨厌开会', kind: '知识', confidence: 'C' })
const v1 = await call('mem_verify', { key: c1.id, to: 'A' })
console.log('  ', JSON.stringify(v1))

console.log('④ mem_verify C→A 带 by_user（应该成功）')
const v2 = await call('mem_verify', { key: c1.id, to: 'A', by_user: true })
console.log('  ', JSON.stringify(v2))

console.log('⑤ mem_supersede：新覆盖旧')
const n1 = await call('mem_add', { text: '自检：他在学 SQL', kind: '进度', confidence: 'B' })
const sup = await call('mem_supersede', { old: c1.id, new: n1.id })
console.log('  ', JSON.stringify(sup))

console.log('⑥ mem_forget：只标状态不删行')
const f1 = await call('mem_forget', { key: n1.id })
console.log('  ', JSON.stringify(f1))

console.log('⑦ mem_list 默认看不到已遗忘/已覆盖的')
const list = await call('mem_list', { limit: 20 })
console.log('  ', list.text.split('\n')[0])

console.log('⑧ mem_search scope=relation 只搜关系.md')
const s1 = await call('mem_search', { q: '杭州', scope: 'relation', budget: 500 })
console.log('  ', s1.text.split('\n')[0])

console.log('⑨ 文件状态')
const { rows, badLines } = readJsonl(join(fx.root, '记忆库', '记忆.jsonl'))
const bak = fsCount(join(fx.root, '记忆库'))
console.log('   行数', rows.length, '坏行', badLines, '备份份数', bak)
const buf = readFileSync(join(fx.root, '记忆库', '记忆.jsonl'))
console.log('   首字节', buf[0], '（239 就是 BOM，不能是）')

function fsCount(dir) {
  try {
    return readdirSync(dir).filter((n) => n.includes('.bak-')).length
  } catch { return -1 }
}

fx.cleanup()
console.log('\n自检完成，fixture 已删除')
