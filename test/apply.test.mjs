process.env.THINK_STRIP_NO_STATUS = '1'
import test from 'node:test'
import assert from 'node:assert/strict'
import plugin, { apply } from '../index.js'

function fakeCtx() {
  const listeners = new Map()
  const routes = []
  return {
    listeners,
    routes,
    logger: { info() {}, debug() {}, error() {} },
    on(name, handler) {
      listeners.set(name, handler)
      return () => listeners.delete(name)
    },
    effect(fn) {
      return fn()
    },
    webServer: {
      register(route) {
        routes.push(route)
        return () => {}
      },
    },
  }
}

const start = (index = 0, blockType = 'text') => ({ type: 'block-start', index, blockType })
const delta = (text, index = 0) => ({ type: 'text-delta', index, text })
const end = (index = 0, text = '') => ({ type: 'block-end', index, block: { type: 'text', text } })

async function collect(iterable) {
  const out = []
  for await (const chunk of iterable) out.push(chunk)
  return out
}

test('apply 注册 llm/stream 与诊断路由', () => {
  const ctx = fakeCtx()
  const config = { overrides: { 'p/m': 'B' } }
  apply(ctx, config)
  assert.ok(ctx.listeners.has('llm/stream'), '应监听 llm/stream')
  assert.ok(ctx.routes.some((r) => r.path === '/api/think-strip'), '应注册诊断路由')
  assert.equal(plugin.name, 'think-strip')
})

test('waterfall 处理器按 (options, next) 工作并剥离标签', async () => {
  const ctx = fakeCtx()
  apply(ctx, { overrides: { 'vendor/dirty': 'B' } })
  const handler = ctx.listeners.get('llm/stream')

  const upstream = (async function* () {
    yield start()
    yield delta('<thinking>想一想</thinking>结论')
    yield end(0, '')
  })()

  const stream = handler({ provider: 'vendor', model: 'dirty' }, () => upstream)
  const out = await collect(stream)

  const text = out.filter((c) => c.type === 'text-delta').map((c) => c.text).join('')
  const think = out.filter((c) => c.type === 'reasoning-delta').map((c) => c.text).join('')
  assert.equal(think, '想一想')
  assert.equal(text, '结论')
})

test('A 类缓存命中时逐 chunk 透传（不缓冲）', async () => {
  const ctx = fakeCtx()
  apply(ctx, { overrides: { 'vendor/clean': 'A' } })
  const handler = ctx.listeners.get('llm/stream')

  const chunks = [start(), delta('a'), delta('b'), delta('c'), end(0, 'abc')]
  const upstream = (async function* () {
    for (const chunk of chunks) yield chunk
  })()

  const out = await collect(handler({ provider: 'vendor', model: 'clean' }, () => upstream))
  assert.deepEqual(out, chunks, 'A 类必须原样透传')
})

test('enabled=false 直接放行（零改动）', async () => {
  const ctx = fakeCtx()
  apply(ctx, { enabled: false })
  const handler = ctx.listeners.get('llm/stream')
  const chunks = [delta('<thinking>x</thinking>')]
  const upstream = (async function* () {
    for (const chunk of chunks) yield chunk
  })()
  const out = await collect(handler({ provider: 'v', model: 'm' }, () => upstream))
  assert.deepEqual(out, chunks)
})