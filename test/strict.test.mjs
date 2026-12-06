process.env.THINK_STRIP_NO_STATUS = '1'
import test from 'node:test'
import assert from 'node:assert/strict'
import { stripStreamForTest, __internals } from '../index.js'

async function run(chunks, config = {}) {
  const { engine, stream } = stripStreamForTest(chunks, config)
  const out = []
  for await (const chunk of stream) out.push(chunk)
  return { out, engine }
}

const start = (index = 0, blockType = 'text') => ({ type: 'block-start', index, blockType })
const delta = (text, index = 0) => ({ type: 'text-delta', index, text })
const end = (index = 0, text = '') => ({ type: 'block-end', index, block: { type: 'text', text } })

const textOf = (out) => out.filter((c) => c.type === 'text-delta').map((c) => c.text).join('')
const thinkOf = (out) => out.filter((c) => c.type === 'reasoning-delta').map((c) => c.text).join('')

test('T27 A 类缓存命中但真的出现标签 → 仍然剥离（不再整体放行）', async () => {
  const { out } = await run(
    [start(), delta('<thinking>缓存说我是干净的</thinking>正文'), end(0, '')],
    { overrides: { 'test/model': 'A' } },
  )
  assert.equal(thinkOf(out), '缓存说我是干净的')
  assert.equal(textOf(out), '正文')
})

test('T28 干净流即使走状态机也不合并 chunk 边界', async () => {
  const chunks = [start(), delta('a'), delta('b'), delta('c'), end(0, 'abc')]
  const { out } = await run(chunks, { overrides: { 'test/model': 'A' } })
  assert.deepEqual(out, chunks)
})

test('T29 行首标签整段到达仍识别；单词开头不被卡住', async () => {
  const a = await run([start(), delta('analysis: 粗算一下\n\n结论'), end(0, '')])
  assert.equal(thinkOf(a.out), '粗算一下')
  assert.equal(textOf(a.out), '结论')

  const b = await run([start(), delta('android 是操作系统'), end(0, '')])
  assert.equal(textOf(b.out), 'android 是操作系统')
  assert.equal(thinkOf(b.out), '')
})

test('T30 B 类判类在真的发生剥离后才写入缓存', async () => {
  const engine = new __internals.Engine({}, null)
  const upstream = (async function* () {
    yield start()
    yield delta('<thinking>x</thinking>y')
    yield end(0, '')
  })()
  const stream = __internals.wrapStream(upstream, engine, 'v/dirty', 'probe')
  for await (const chunk of stream) void chunk
  assert.equal(engine.cache['v/dirty']?.class, 'B', 'probe 出现标签后应记为 B')
})