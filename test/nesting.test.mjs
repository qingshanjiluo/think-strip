process.env.THINK_STRIP_NO_STATUS = '1'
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

test('T31 多层同名嵌套 <thinking><thinking>…', async () => {
  const out = await run([start(), delta('<thinking>外<thinking>内</thinking>层</thinking>正文'), end(0, '')])
  assert.equal(thinkOf(out), '外内层')
  assert.equal(textOf(out), '正文')
})

test('T32 三层异名嵌套 <thinking><analysis><summary>…', async () => {
  const out = await run(
    [start(), delta('<thinking>A<analysis>B<summary>C</summary>D</analysis>E</thinking>正文'), end(0, '')],
  )
  assert.equal(thinkOf(out), 'ABCDE')
  assert.equal(textOf(out), '正文')
})

test('T33 未闭合的嵌套标签不吞后续正文', async () => {
  const out = await run([start(), delta('<thinking>想<analysis>没闭合'), end(0, '')])
  assert.equal(thinkOf(out), '想没闭合')
  assert.equal(textOf(out), '')
})

test('T34 嵌套 + 多段思考 → 多个 reasoning 块（卡片）', async () => {
  const out = await run(
    [start(), delta('前言<thinking>思考一</thinking>中间<summary>思考二</summary>结论'), end(0, '')],
  )
  const starts = out.filter((c) => c.type === 'block-start' && c.blockType === 'reasoning')
  assert.ok(starts.length >= 2, `应至少两个 reasoning 块，实际 ${starts.length}`)
  assert.equal(thinkOf(out), '思考一思考二')
  assert.equal(textOf(out), '前言中间结论')
})