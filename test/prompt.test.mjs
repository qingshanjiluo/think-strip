process.env.THINK_STRIP_NO_STATUS = '1'
import test from 'node:test'
import assert from 'node:assert/strict'
import { stripStreamForTest, apply } from '../index.js'

async function run(chunks, config = {}) {
  const { stream } = stripStreamForTest(chunks, config)
  const out = []
  for await (const chunk of stream) out.push(chunk)
  return out
}

const start = (index = 0, blockType = 'text') => ({ type: 'block-start', index, blockType })
const delta = (text, index = 0) => ({ type: 'text-delta', index, text })
const end = (index = 0, text = '') => ({ type: 'block-end', index, block: { type: 'text', text } })

const textOf = (out) => out.filter((c) => c.type === 'text-delta').map((c) => c.text).join('')
const thinkOf = (out) => out.filter((c) => c.type === 'reasoning-delta').map((c) => c.text).join('')

test('T19 大小写不敏感 <THINKING>', async () => {
  const out = await run([start(), delta('<THINKING>大写</THINKING>答'), end(0, '')])
  assert.equal(thinkOf(out), '大写')
  assert.equal(textOf(out), '答')
})

test('T20 Markdown 标题 ### Thinking 到空行', async () => {
  const out = await run([start(), delta('### Thinking\n先想一下\n\n答案'), end(0, '')])
  assert.equal(thinkOf(out), '先想一下')
  assert.equal(textOf(out), '答案')
})

test('T21 粗体 **思考：**', async () => {
  const out = await run([start(), delta('**思考：**先算一下\n\n结果'), end(0, '')])
  assert.equal(thinkOf(out), '先算一下')
  assert.equal(textOf(out), '结果')
})

test('T22 嵌套标签：内部标签被吞、内容仍归思考', async () => {
  const out = await run([start(), delta('<thinking><analysis>内层</analysis>继续</thinking>正文'), end(0, '')])
  assert.equal(thinkOf(out), '内层继续')
  assert.equal(textOf(out), '正文')
})

test('T23 大小写混合 + 属性 <Reasoning  type="x">', async () => {
  const out = await run([start(), delta('<Reasoning type="x">推</Reasoning>结论'), end(0, '')])
  assert.equal(thinkOf(out), '推')
  assert.equal(textOf(out), '结论')
})

// ── 提示词注入 ──────────────────────────────────────────────────────────────
function fakeCtx() {
  const listeners = new Map()
  const sections = []
  const routes = []
  return {
    listeners,
    sections,
    routes,
    logger: { info() {}, debug() {}, error() {} },
    on(name, handler) { listeners.set(name, handler); return () => listeners.delete(name) },
    effect(fn) { return fn() },
    systemPrompt: {
      section(def) { sections.push(def); return () => {} },
    },
    webServer: { register(route) { routes.push(route); return () => {} } },
  }
}

test('T24 提示词注入：注册 section，脏模型返回文案、干净模型返回空', () => {
  const ctx = fakeCtx()
  apply(ctx, { overrides: { 'v/dirty': 'B', 'v/clean': 'A' } })
  assert.equal(ctx.sections.length, 1, '应注册一个注入段')
  const def = ctx.sections[0]
  assert.equal(def.name, 'think-strip')

  const dirty = def.text({ modelSelection: { provider: 'v', model: 'dirty' } })
  assert.ok(typeof dirty === 'string' && dirty.includes('不要出现任何思考标记'), '脏模型要注入')

  const clean = def.text({ modelSelection: { provider: 'v', model: 'clean' } })
  assert.equal(clean, '', '干净模型不注入')
})

test('T25 提示词注入可配置 when=always / off 与自定义文案', () => {
  const a = fakeCtx()
  apply(a, { promptInjection: { enabled: true, when: 'always', text: 'CUSTOM-RULE' } })
  assert.equal(a.sections[0].text({}), 'CUSTOM-RULE')

  const b = fakeCtx()
  apply(b, { promptInjection: { enabled: false } })
  // enabled:false 时仍可注册段，但文案为空
  if (b.sections.length > 0) assert.equal(b.sections[0].text({}), '')
})

test('T26 when=off 不注册注入', () => {
  const ctx = fakeCtx()
  apply(ctx, { promptInjection: { when: 'off' } })
  assert.equal(ctx.sections.length, 0)
})