/**
 * 客户端模块冒烟：在假 window / 假 React 里加载 client.js，
 * 依次验证 加载 → factory → apply → 渲染面板。语法或结构错了这里就会炸。
 * 用法：node test/client.smoke.mjs [路径]
 */
import { readFileSync } from 'node:fs'
import vm from 'node:vm'
import { fileURLToPath } from 'node:url'

const file = process.argv[2] || fileURLToPath(new URL('../client.js', import.meta.url))
const src = readFileSync(file, 'utf8')

let cap = null
const React = {
  createElement: (...a) => ({ type: a[0], props: a[1], children: a.slice(2) }),
  useState: (v) => [typeof v === 'function' ? v() : v, () => {}],
  useEffect: () => {},
}
const ctx = {
  window: { __ModuleLoader__: { load: (m) => { cap = m } } },
  fetch: async () => ({ ok: true, json: async () => ({}) }),
  console,
}
vm.createContext(ctx)
vm.runInContext(src, ctx)
if (!cap) throw new Error('没有调用 __ModuleLoader__.load')
const mod = cap.factory((n) => (n === 'react' ? React : {}))
if (!mod || typeof mod.apply !== 'function') throw new Error('factory 没返回 apply')

let registered = null
let contributed = null
const slots = { inject: (n, fn) => fn(), register: (d, f) => { registered = { d, f } } }
const commandUi = { register: (c) => { contributed = c; return () => {} } }
const c2 = {
  get: () => slots,
  effect: (f) => f(),
  inject: (deps, fn) => fn({ get: (n) => (n === 'commandUi' ? commandUi : slots), effect: (f) => f() }),
}
mod.apply(c2)
if (!contributed) throw new Error('没有注册「自动整理」命令')
if (!/^[a-z][a-z0-9_-]*$/.test(contributed.name)) throw new Error('命令名不是宿主允许的形状：' + contributed.name)
if (contributed.ui.kind !== 'action') throw new Error('命令不是 action')
if (typeof contributed.label() !== 'string' || !contributed.label()) throw new Error('命令没有标签')
if (!registered) throw new Error('apply 没注册 settings.section')
const el = registered.f()
if (!el) throw new Error('面板没渲染出元素')
// 检查元素类型：React 只认字符串标签或函数组件，传对象会直接白屏
const badTypes = []
const walk = (n) => {
  if (!n || typeof n !== 'object') return
  if (Array.isArray(n)) { n.forEach(walk); return }
  const t = n.type
  if (t !== undefined && typeof t !== 'string' && typeof t !== 'function') badTypes.push(String(t))
  ;(n.children || []).forEach(walk)
}
walk(el)
if (badTypes.length) throw new Error('元素类型非法（会白屏）：' + badTypes.join(','))

console.log('ok | id=' + cap.id + ' | section=' + registered.d.label + ' | 渲染=' + (el.type?.name || 'fn'))
