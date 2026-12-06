import test from 'node:test'
import assert from 'node:assert/strict'
import { stripStreamForTest } from '../index.js'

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

test('T11 <reasoning_content> 字段名也被识别', async () => {
  const out = await run([start(), delta('<reasoning_content>推理过程</reasoning_content>答案'), end(0, '')])
  assert.equal(thinkOf(out), '推理过程')
  assert.equal(textOf(out), '答案')
})

test('T12 动态词根：<chain_of_thought> 不在白名单也能识别', async () => {
  const out = await run([start(), delta('<chain_of_thought>逐步展开</chain_of_thought>结论'), end(0, '')])
  assert.equal(thinkOf(out), '逐步展开')
  assert.equal(textOf(out), '结论')
})

test('T13 <internal_monologue> 动态闭合', async () => {
  const out = await run([start(), delta('<internal_monologue>自言自语</internal_monologue>对外'), end(0, '')])
  assert.equal(thinkOf(out), '自言自语')
  assert.equal(textOf(out), '对外')
})

test('T14 正文里的普通 HTML 不被误伤', async () => {
  const chunks = [start(), delta('<div class="a">内容</div>'), end(0, '<div class="a">内容</div>')]
  const out = await run(chunks)
  assert.equal(textOf(out), '<div class="a">内容</div>')
  assert.equal(thinkOf(out), '')
  assert.deepEqual(out, chunks, '无思考标签时逐字节不变')
})

test('T15 【反思】中文全角 + 到文末', async () => {
  const out = await run([start(), delta('【反思】我想想'), end(0, '')])
  assert.equal(thinkOf(out), '我想想')
  assert.equal(textOf(out), '')
})

test('T16 [计划] 方括号扩展 + [摘要]', async () => {
  const out = await run([start(), delta('[摘要]要点[/摘要]正文'), end(0, '')])
  assert.equal(thinkOf(out), '要点')
  assert.equal(textOf(out), '正文')
})

test('T17 行首 "thinking:" 到空行', async () => {
  const out = await run([start(), delta('thinking:先想一下\n\n正文开始'), end(0, '')])
  assert.equal(thinkOf(out), '先想一下')
  assert.equal(textOf(out), '正文开始')
})

test('T18 动态标签跨 chunk 切断', async () => {
  const chunks = [
    start(),
    delta('<chain_of_thou'), delta('ght>半句'), delta('</chain_of_thought>答'), delta('案'),
    end(0, ''),
  ]
  const out = await run(chunks)
  assert.equal(thinkOf(out), '半句')
  assert.equal(textOf(out), '答案')
})