/**
 * 自测：造一个假的 plugin root，调三个工具，打印真实输出。
 * 只读：不写任何记忆文件。
 */

import { apply } from '../lib/index.js'

const captured = { tools: new Map(), nav: null }

const fakeRoot = {
  inject(_deps, fn) {
    const ctx = {
      effect(run) { run() },
      systemPrompt: { context(cfg) { captured.nav = cfg } },
      tools: { register(tool) { captured.tools.set(tool.name, tool) } },
      commands: { register(def) { captured.command = def; return () => {} } },
    }
    fn(ctx)
  },
}

// v1.0.0：默认记忆根是 ~/.dsh/tabularium（空的），真实内容自测要用参数或环境变量点名
const rootArg = process.argv[2] || process.env.TABULARIUM_ROOT || ''
apply(fakeRoot, rootArg ? { root: rootArg } : {})

const call = async (toolName, args) => {
  const tool = captured.tools.get(toolName)
  if (!tool) throw new Error('工具没注册：' + toolName)
  return tool.execute(args || {}, {})
}

const line = (s) => console.log('\n=== ' + s + ' ===')

line('注册的工具')
console.log([...captured.tools.keys()].join(', '))

if (!rootArg) {
  console.log('没给记忆根（第一个参数或 TABULARIUM_ROOT），跳过真实内容自测。')
  console.log('用法：node test/selftest.mjs <记忆根目录>')
  process.exit(0)
}

line('mem_stats')
const stats = await call('mem_stats')
console.log(stats.text)

line('mem_list limit=5')
const list = await call('mem_list', { limit: 5 })
console.log(list.text)

line('mem_search q=音质')
const searchRes = await call('mem_search', { q: '音质' })
console.log(searchRes.text)
console.log('truncated=' + searchRes.truncated + ' count=' + searchRes.count)

line('mem_search q=耳机（v0.4 起摘要层也能命中）')
const missRes = await call('mem_search', { q: '耳机' })
console.log(missRes.text)

line('mem_search date=2026-12-05')
const byDate = await call('mem_search', { date: '2026-12-05', budget: 600 })
console.log(byDate.text.slice(0, 600))

line('每轮注入的记忆导航')
const navText = captured.nav ? captured.nav.text() : ''
console.log(navText)
console.log('\n字数：' + navText.length + '（上限 560）')

const ok = captured.tools.size === 17 && stats.total > 0 && searchRes.count > 0 && navText.length > 0 && navText.length <= 560
console.log('\n自测结论：' + (ok ? '通过' : '不通过'))
process.exit(ok ? 0 : 1)
