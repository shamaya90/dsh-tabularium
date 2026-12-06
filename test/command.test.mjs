import { test } from 'node:test'
import assert from 'node:assert/strict'
import { enqueueTidy, TIDY_NAME, TIDY_LABEL, TIDY_PROMPT } from '../lib/command.js'

function fakeAgents(followup) {
  return {
    get(id) {
      if (id !== 'session-ok') return undefined
      return { agent: { followup } }
    },
  }
}

test('命令名是 ascii、标签是中文', () => {
  assert.match(TIDY_NAME, /^[a-z][a-z0-9_-]*$/)
  assert.equal(TIDY_LABEL, '自动整理')
})

test('enqueueTidy 往会话排一条 user 消息', () => {
  const sent = []
  const r = enqueueTidy(fakeAgents((m) => sent.push(m)), 'session-ok')
  assert.equal(r.ok, true)
  assert.equal(sent.length, 1)
  assert.equal(sent[0].source.kind, 'user')
  assert.equal(sent[0].role, 'user', '缺 role 会被原样写进 user/message 事件，请求体直接 422')
  assert.match(String(sent[0].id || ''), /^[0-9a-f-]{36}$/)
  assert.equal(sent[0].content[0].text, TIDY_PROMPT)
  assert.match(TIDY_PROMPT, /mem_archive_plan/)
})

test('会话不存在时返回 ok=false，不抛', () => {
  const r = enqueueTidy(fakeAgents(() => {}), 'session-gone')
  assert.equal(r.ok, false)
  assert.match(r.note, /活着的|agent/)
})

test('没有 agents 服务或没有 id 都拒绝', () => {
  assert.equal(enqueueTidy(null, 'x').ok, false)
  assert.equal(enqueueTidy(fakeAgents(() => {}), '').ok, false)
})
