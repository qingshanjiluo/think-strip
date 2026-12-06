import test from 'node:test'
import assert from 'node:assert/strict'
import { stripStreamForTest, __internals } from '../index.js'

async function run(chunks, config = {}) {
  const { engine, stream } = stripStreamForTest(chunks, config)
  const out = []
  for await (const chunk of stream) out.push(chunk)
  return { out, engine }
}

const textOf = (out, index) => out
  .filter((c) => c.type === 'text-delta' && (index === undefined || c.index === index))
  .map((c) => c.text)
  .join('')

const thinkOf = (out, index) => out
  .filter((c) => c.type === 'reasoning-delta' && (index === undefined || c.index === index))
  .map((c) => c.text)
  .join('')

const start = (index = 0, blockType = 'text') => ({ type: 'block-start', index, blockType })
const delta = (text, index = 0) => ({ type: 'text-delta', index, text })
const end = (index = 0, text = '') => ({ type: 'block-end', index, block: { type: 'text', text } })

test('T1 A 类流逐字节不变', async () => {
  const chunks = [start(), delta('hello'), delta(' world'), end(0, 'hello world')]
  const { out } = await run(chunks)
  assert.deepEqual(out, chunks)
})

test('T2 首字符即 <thinking> → 整块 reasoning', async () => {
  const { out } = await run([start(), delta('<thinking>'), delta('嗯…'), end(0, '<thinking>嗯…')])
  const text = out.filter((c) => c.type === 'text-delta')
  assert.equal(text.length, 0, '不应有 text-delta')
  assert.equal(thinkOf(out), '嗯…')
  const starts = out.filter((c) => c.type === 'block-start')
  assert.equal(starts[0].blockType, 'reasoning')
})

test('T3 标签被切成 4 段', async () => {
  const chunks = [
    start(),
    delta('<thi'), delta('nk>'), delta('内容'), delta('</think'), delta('ing>'),
    end(0, '<thinking>内容</thinking>'),
  ]
  const { out } = await run(chunks)
  assert.equal(textOf(out), '')
  assert.equal(thinkOf(out), '内容')
  assert.ok(!JSON.stringify(out).includes('<think'), '不应有标签残留')
})

test('T4 同块正文 + 标签 → 拆块且正文保留', async () => {
  const chunks = [start(), delta('答案是 9。<thinking>复查</thinking>对，9。'), end(0, '')]
  const { out } = await run(chunks)
  assert.equal(textOf(out), '答案是 9。对，9。')
  assert.equal(thinkOf(out), '复查')
  const indices = new Set(out.filter((c) => c.type === 'block-start').map((c) => c.index))
  assert.equal(indices.size, 2, '应拆成两个块')
})

test('T5 代码围栏内不剥离', async () => {
  const chunks = [start(), delta('```html\n<thinking>保留</thinking>\n```'), end(0, '')]
  const { out } = await run(chunks)
  const text = textOf(out)
  assert.ok(text.includes('<thinking>保留</thinking>'), '围栏内标签应原样保留')
  assert.equal(thinkOf(out), '')
})

test('T6 tool-call-delta 原样透传', async () => {
  const chunks = [
    start(),
    { type: 'tool-call-delta', index: 1, id: 'c1', argumentsDelta: '{"q":"<thinking>"}' },
    { type: 'usage', usage: { inputTokens: 1, outputTokens: 2 } },
    { type: 'finish', reason: { kind: 'stop' } },
  ]
  const { out } = await run(chunks)
  const tool = out.find((c) => c.type === 'tool-call-delta')
  assert.equal(tool.argumentsDelta, '{"q":"<thinking>"}')
  assert.ok(out.some((c) => c.type === 'usage'))
  assert.ok(out.some((c) => c.type === 'finish'))
})

test('T7 上游 throw 透传', async () => {
  const chunks = [start(), delta('a')]
  const { engine } = stripStreamForTest(chunks)
  const boom = (async function* () {
    yield start()
    yield delta('a')
    throw new Error('upstream-boom')
  })()
  const stream = __internals.wrapStream(boom, engine, 'test/model', 'B')
  let caught = null
  try {
    for await (const chunk of stream) void chunk
  } catch (error) {
    caught = error
  }
  assert.equal(caught?.message, 'upstream-boom')
})

test('T8 只有起始无闭合 → 全段 reasoning', async () => {
  const { out } = await run([start(), delta('<thinking>说到一半')])
  assert.equal(textOf(out), '')
  assert.equal(thinkOf(out), '说到一半')
})

test('T9 只有结束无起始 → 结束前全段 reasoning', async () => {
  const chunks = [start(), delta('这是思考内容</thinking>正文'), end(0, '')]
  const { out } = await run(chunks)
  assert.equal(thinkOf(out), '这是思考内容')
  assert.equal(textOf(out), '正文')
})

test('T10 内部抛错 → fail-open 原样输出', async () => {
  const chunks = [start(), delta('<thinking>x</thinking>'), end(0, '')]
  const throwingLogger = {
    debug() { throw new Error('logger-boom') },
    info() { throw new Error('logger-boom') },
    error() {},
  }
  const { engine, stream } = stripStreamForTest(chunks, {}, throwingLogger)
  const out = []
  for await (const chunk of stream) out.push(chunk)
  assert.ok(out.length >= 2)
  assert.ok(out.some((c) => c.type === 'text-delta' || c.type === 'block-start'))
})