/**
 * v1.0.0 首次安装：空 HOME、没有 整理设置.json、没有目录，也要能直接用。
 *
 * 这个文件在自己的进程里跑（node --test 每个文件一个进程），所以可以先改 USERPROFILE/HOME
 * 再动态 import——config 的默认值是按当时的 home 推导的。
 * 走的是面板接口那一层（/entries /search /archive/plan /sessions /auto-tidy），
 * 也就是用户第一次打开面板时真正会打到的东西。
 */

import test from 'node:test'
import assert from 'node:assert/strict'
import { existsSync, mkdtempSync, readFileSync, readdirSync, rmSync, statSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join, dirname } from 'node:path'
import { fileURLToPath } from 'node:url'

const SRC = dirname(fileURLToPath(import.meta.url))
const HOME = mkdtempSync(join(tmpdir(), 'tabularium-home-'))
process.env.USERPROFILE = HOME
process.env.HOME = HOME
delete process.env.TABULARIUM_ROOT

test.after(() => rmSync(HOME, { recursive: true, force: true }))

const { resolveConfig, defaultRoot } = await import('../lib/config.js')
const { loadSettings, saveSettings } = await import('../lib/archive/settings.js')
const { registerApi } = await import('../lib/ui/api.js')
const { createAutoTidyService } = await import('../lib/auto-tidy.js')

const CFG = resolveConfig({})

function boot() {
  let reg = null
  const autoTidy = createAutoTidyService({
    root: CFG.root,
    cfg: CFG,
    getAgents: () => null,
    logPath: join(CFG.root, '.work', 'auto-tidy.log'),
  })
  const fakeRoot = {
    inject(_deps, fn) {
      fn({
        webServer: { register: (r) => { reg = r; return () => {} } },
        effect: (f) => f(),
      })
    },
  }
  registerApi(fakeRoot, CFG, () => null, autoTidy, () => ({}))
  if (!reg) throw new Error('没有注册 /api/tabularium')
  return (method, p) => new Promise((resolve) => {
    const req = { method, url: '/api/tabularium' + p, on() {} }
    const res = {
      statusCode: 0,
      headers: {},
      setHeader(k, v) { this.headers[k] = v },
      end(text) {
        let body = text
        try { body = JSON.parse(text) } catch { /* 原样 */ }
        resolve({ code: this.statusCode, body })
      },
    }
    reg.handler(req, res)
  })
}

test('默认路径按 home 推导（没有任何本机字面量）', () => {
  assert.equal(CFG.root, join(HOME, '.dsh', 'tabularium'))
  assert.equal(CFG.sessionsRoot, join(HOME, '.dsh', 'sessions'))
  assert.equal(CFG.projcacheRoot, join(HOME, '.dsh', 'storages', 'session_projcache', 'sessions'))
  assert.equal(CFG.autoTidyLog, join(CFG.root, 'auto-tidy.log'))
  const customRoot = join(HOME, 'my-memory')
  const customLog = join(HOME, 'custom.log')
  assert.equal(resolveConfig({ root: customRoot }).autoTidyLog, join(customRoot, 'auto-tidy.log'))
  assert.equal(resolveConfig({ root: customRoot, autoTidyLog: customLog }).autoTidyLog, customLog)

  // 环境变量能覆盖记忆根
  assert.equal(defaultRoot({ TABULARIUM_ROOT: 'D:/tmp/x' }), 'D:/tmp/x')
  assert.equal(defaultRoot({ TABULARIUM_ROOT: '' }), join(HOME, '.dsh', 'tabularium'))
})

test('空环境：/overview 全部 exists:false，且不建任何目录', async () => {
  const call = boot()
  const ov = await call('GET', '/overview')
  assert.equal(ov.code, 200)
  assert.equal(ov.body.ok, true)
  assert.equal(ov.body.root, CFG.root)
  assert.ok(typeof ov.body.pluginDir === 'string' && ov.body.pluginDir.length > 3)
  assert.ok(ov.body.files.length >= 10, '至少覆盖 root / 五份文件 / 四个目录')
  assert.deepEqual(ov.body.files.map((f) => f.exists), ov.body.files.map(() => false))
  assert.equal(existsSync(CFG.root), false, '只读 stat 不该把记忆根建出来')
  assert.equal(existsSync(join(CFG.root, '.work')), false)
})

test('空环境：设置不存在也不报错，第一次保存才落盘', () => {
  assert.equal(existsSync(CFG.root), false, '开始前不该有目录')
  const st = loadSettings(CFG.root, CFG)
  assert.equal(st.exists, false)
  assert.deepEqual(st.keepSessionIds, [])
  assert.equal(existsSync(CFG.root), false, '只读不该建目录')

  const w = saveSettings(CFG.root, { autoTidyOn: true }, CFG)
  assert.equal(w.ok, true)
  assert.equal(existsSync(join(CFG.root, '整理设置.json')), true)
  assert.equal(existsSync(join(CFG.root, '.work')), true)
})

test('空环境：plan / sessions / entries / search / auto-tidy 全部 ok，目录自动建出来', async () => {
  const call = boot()

  const plan = await call('GET', '/archive/plan')
  assert.equal(plan.code, 200)
  assert.equal(plan.body.ok, true)
  assert.equal(existsSync(plan.body.planPath), true)
  for (const d of ['原文', '摘要', '.work']) {
    assert.equal(existsSync(join(CFG.root, d)), true, '要自动建出 ' + d + '/')
  }

  const sessions = await call('GET', '/sessions')
  assert.equal(sessions.code, 200)
  assert.equal(sessions.body.ok, true)
  assert.deepEqual(sessions.body.sessions, [])

  const entries = await call('GET', '/entries')
  assert.equal(entries.code, 200)
  assert.equal(entries.body.ok, true)
  assert.deepEqual(entries.body.rows, [])

  const search = await call('GET', '/search?q=' + encodeURIComponent('随便什么'))
  assert.equal(search.code, 200)
  assert.equal(search.body.ok, true)
  assert.deepEqual(search.body.hits, [])

  const tidy = await call('GET', '/auto-tidy')
  assert.equal(tidy.code, 200)
  assert.equal(tidy.body.ok, true)
  assert.deepEqual(tidy.body.sessions, [])

  const archive = await call('GET', '/archive')
  assert.equal(archive.code, 200)
  assert.equal(archive.body.root, CFG.root, '/archive 要把实际 root 回给面板')
})

test('lib / client.js / cordis.patch.yml 里没有本机绝对路径', () => {
  const bad = []
  const walk = (dir) => {
    for (const name of readdirSync(dir)) {
      const p = join(dir, name)
      if (statSync(p).isDirectory()) { walk(p); continue }
      if (!name.endsWith('.js')) continue
      const text = readFileSync(p, 'utf8')
      text.split('\n').forEach((line, i) => {
        if (/[A-Za-z]:\\/.test(line)) bad.push(p + ':' + (i + 1) + ' 绝对路径：' + line.trim())
        })
    }
  }
  walk(join(SRC, '..', 'lib'))
  for (const rel of ['client.js', 'cordis.patch.yml']) {
    const text = readFileSync(join(SRC, '..', rel), 'utf8')
    text.split('\n').forEach((line, i) => {
      if (/[A-Za-z]:\\/.test(line)) bad.push(rel + ':' + (i + 1) + ' 绝对路径：' + line.trim())
    })
  }
  assert.deepEqual(bad, [])
})
