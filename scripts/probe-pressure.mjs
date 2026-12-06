/**
 * 探针（调试用）：打印真实的 contextPressure 快照。
 *
 * 数据源不是编的：读 DSH 自己的 session_projcache（每个会话一份 JSON），
 * 里面的 record.rows.contextPressure.val 就是 token-meter 折叠出来的状态。
 *
 * 用法：
 *   node scripts/probe-pressure.mjs                 # 取 seq 最新的一个会话
 *   node scripts/probe-pressure.mjs 3f8e56e2-...   # 指定会话 id（或 .json 路径）
 *
 * 只读，不写任何文件。
 */

import { existsSync, readFileSync, readdirSync, statSync } from 'node:fs'
import { join } from 'node:path'

const home = process.env.DSH_HOME || join(homedir(), '.dsh')
const cacheDir = join(home, 'storages', 'session_projcache', 'sessions')
const arg = process.argv[2] || ''

function findCacheFile() {
  if (arg) {
    const direct = arg.endsWith('.json') ? arg : join(cacheDir, arg)
    if (existsSync(direct)) return direct
    if (existsSync(join(cacheDir, arg + '.json'))) return join(cacheDir, arg + '.json')
    if (existsSync(join(cacheDir, 'session-' + arg + '.json'))) return join(cacheDir, 'session-' + arg + '.json')
    throw new Error('找不到会话缓存：' + arg)
  }
  const rows = []
  for (const name of readdirSync(cacheDir)) {
    if (!name.endsWith('.json')) continue
    const p = join(cacheDir, name)
    try {
      const j = JSON.parse(readFileSync(p, 'utf8'))
      const row = j?.record?.rows?.contextPressure
      if (!row || !row.val) continue
      rows.push({ p, seq: Number(row.seq) || 0, mtime: statSync(p).mtimeMs })
    } catch {
      /* 坏文件跳过 */
    }
  }
  rows.sort((a, b) => (b.seq - a.seq) || (b.mtime - a.mtime))
  if (!rows.length) throw new Error('session_projcache 里没有 contextPressure')
  return rows[0].p
}

const file = findCacheFile()
const data = JSON.parse(readFileSync(file, 'utf8'))
const row = data?.record?.rows?.contextPressure
const val = row?.val
if (!val || typeof val !== 'object') throw new Error('这个文件没有 contextPressure.val')

const ratio = val.pressureTokens != null && val.contextWindow
  ? val.pressureTokens / val.contextWindow
  : val.surfaceTokens != null && val.contextWindow
    ? val.surfaceTokens / val.contextWindow
    : null
const projected = val.pressureTokens != null && val.surfaceTokens != null && val.sampledSurfaceTokens != null
  ? Math.max(0, val.pressureTokens + val.surfaceTokens - val.sampledSurfaceTokens)
  : null

console.log('探针：真实的 contextPressure 快照')
console.log('来源：' + file + '（DSH session_projcache，只读）')
console.log('identity：' + JSON.stringify(data?.record?.identity || {}))
console.log('seq：' + row.seq + ' ｜ ver：' + row.ver)
console.log('\n原始 val：')
console.log(JSON.stringify(val, null, 2))

console.log('\n字段检查：')
for (const key of ['surfaceTokens', 'contextWindow', 'pressureTokens', 'sampledSurfaceTokens']) {
  const ok = val[key] !== undefined
  console.log('  ' + key.padEnd(20) + (ok ? '✓ ' + val[key] : '✗（缺）'))
}
console.log('\n比例（pressureTokens / contextWindow）：' + (ratio === null ? '算不了（缺字段）' : (ratio * 100).toFixed(2) + '%'))
console.log('wire 视图（客户端 getSnapshot 能看到的）：' + JSON.stringify({
  contextWindow: val.contextWindow,
  pressureTokens: val.pressureTokens,
  ...(projected === null ? {} : { projectedTokens: projected }),
}))
console.log('注：wire 视图通常没有 surfaceTokens；插件在 live 快照缺字段时，用本文件的 val 兜底。')