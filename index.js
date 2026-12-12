/**
 * think-strip —— 自识别剥离正文里的思考标签，并把内容转投 reasoning 通道。
 *
 * 形态：DSH 纯 cordis 插件（waterfall `llm/stream`）。
 * 原则：fail-open —— 插件自身任何异常都退化为「原样透传」。
 *
 * 关键实现（对应需求规格 v1.0）：
 *  · FR-1 标签规则数据表（xml / 特殊 token / 方括号 / 中文全角 / 行首冒号 / extraPatterns）
 *  · FR-2 每 index 残留缓冲 + 逐字符状态机 + ``` / ~~~ 围栏保护
 *  · FR-3 标签内文本 → reasoning-delta；block-end 同步改写
 *  · FR-4 首块可整块改写为 reasoning；正文中夹标签则拆块并分配新 index
 *  · FR-5 provider/model 判类 + 本地缓存 + overrides
 *  · FR-7 日志与内存计数
 *  · FR-8 幂等、绝不改 argumentsDelta / usage / finish
 */

import { readFileSync, writeFileSync, mkdirSync } from 'node:fs'
import path from 'node:path'

const PACKAGE = JSON.parse(readFileSync(new URL('./package.json', import.meta.url), 'utf8'))

export const name = 'think-strip'

/** 只读诊断路由；不依赖任何第三方包。 */
export const inject = ['webServer']

const DEFAULTS = {
  enabled: true,
  maxTagHoldChars: 64,
  probeChars: 512,
  cacheTtlMs: 604800000,
  stripInCodeFence: false,
  dropThinkingInsteadOfMove: false,
  requestWrap: false,
  overrides: {},
  extraPatterns: [],
  promptInjection: {
    enabled: true,
    when: 'b-only', // always | b-only | off
    order: 60,
    text: '',
  },
}

/** 默认注入文案（强化版）：明确禁止、给出反例、指向 reasoning 通道。 */
const DEFAULT_INJECTION = [
  '【输出约束】回复正文里不要出现任何思考标记，包括但不限于：',
  '<thinking>…</thinking>、<reasoning>…</reasoning>、<summary>…</summary>、',
  '[think]…[/think]、【思考】、【摘要】、行首 "思考：" / "Thinking:"。',
  '需要推理时请使用独立的 reasoning 通道；正文只保留给用户的最终答复。',
  '不要用代码围栏或引号包裹这些标签来绕过本约束。',
].join('')

const FENCE = /^(```|~~~)/

// ── 规则表（数据驱动，不写死在 if 分支里） ──────────────────────────────────
// 静态词表：常见思考字段名（覆盖 OpenAI 兼容网关、Claude 系、国产中转）
const XML_TAGS = [
  'think', 'thinking', 'thought', 'thoughts', 'reasoning', 'reasoning_content', 'analysis',
  'summary', 'reflection', 'consideration', 'deliberation', 'plan', 'planning', 'draft',
  'scratchpad', 'internal_monologue', 'chain_of_thought', 'cot', 'rationale', 'explanation',
  'brainstorm', 'notes', 'workings', 'self_reflection', 'metacognition', 'hidden_notes', 'inner',
]
const SPECIAL_TAGS = ['think', 'thinking', 'reasoning', 'reasoning_content', 'analysis', 'summary', 'reflection', 'plan']
const BRACKET_TAGS = [
  'think', 'thinking', 'reasoning', 'summary', 'analysis', 'reflection', 'plan', 'draft',
  '思考', '思维', '摘要', '推理', '分析', '反思', '草稿', '计划', '推演', '思路',
]
const CJK_TAGS = ['思考', '思维', '摘要', '推理', '分析', '反思', '草稿', '计划', '推演', '思路', '论证', '自省', '内心独白']
const LINE_TAGS = ['think', 'thinking', 'summary', 'reasoning', 'analysis', 'reflection', 'plan', 'draft']
const LINE_CJK_TAGS = ['思考', '摘要', '推理', '分析', '反思', '草稿', '计划', '推演', '思路']

/**
 * 动态词根：不依赖白名单，任何看起来是「思考字段」的标签名都能被识别。
 * 例：<chain_of_thought> / <internal_monologue> / <reasoning_content> / <deliberation>
 */
const THINK_ROOT = /(think|thought|reason|analys|summar|reflect|deliberat|consider|plan|draft|scratchpad|rationale|monologue|cognition|deliberat|思考|思维|推理|分析|摘要|反思|草稿|计划|推演|思路|论证|自省|内省|独白)/i

function isThinkingName(name) {
  return typeof name === 'string' && THINK_ROOT.test(name.replace(/[-_.]/g, ''))
}

function buildRules(extraPatterns = []) {
  const opens = []
  const closes = []

  for (const tag of XML_TAGS) {
    opens.push({ token: `<${tag}`, style: 'xml', family: `xml-${tag}` })
    closes.push({ token: `</${tag}`, style: 'xml', family: `xml-${tag}` })
  }
  for (const tag of SPECIAL_TAGS) {
    opens.push({ token: `<|${tag}|>`, style: 'exact', family: `special-${tag}` })
    closes.push({ token: `<|/${tag}|>`, style: 'exact', family: `special-${tag}` })
  }
  for (const tag of BRACKET_TAGS) {
    opens.push({ token: `[${tag}]`, style: 'exact', family: `bracket-${tag}` })
    closes.push({ token: `[/${tag}]`, style: 'exact', family: `bracket-${tag}` })
  }
  for (const tag of CJK_TAGS) {
    opens.push({ token: `【${tag}】`, style: 'exact', family: `cjk-${tag}`, stopAtEnd: true })
  }
  for (const tag of LINE_TAGS) {
    opens.push({ token: `${tag}:`, style: 'exact', family: `line-${tag}`, lineStart: true, stopAtBlank: true })
  }
  for (const tag of LINE_CJK_TAGS) {
    opens.push({ token: `${tag}：`, style: 'exact', family: `line-${tag}`, lineStart: true, stopAtBlank: true })
  }

  // Markdown 标题 / 粗体式（行首，到空行）
  opens.push({
    regex: /^#{1,6}[ \t]*(thinking|reasoning|analysis|summary|reflection|plan|思考|分析|摘要|反思|计划)[ \t]*[:：]?[ \t]*\r?\n?/i,
    style: 'regex', family: 'md-heading', lineStart: true, stopAtBlank: true,
  })
  opens.push({
    regex: /^\*\*[ \t]*(thinking|reasoning|analysis|summary|reflection|plan|思考|分析|摘要|反思|计划)[ \t]*[:：][ \t]*\*\*[ \t]*\r?\n?/i,
    style: 'regex', family: 'md-bold', lineStart: true, stopAtBlank: true,
  })

  // 长 token 优先（避免 <think 先于 <thinking 命中）
  opens.sort((a, b) => b.token?.length - a.token?.length)
  closes.sort((a, b) => b.token.length - a.token.length)

  const extras = []
  for (const source of Array.isArray(extraPatterns) ? extraPatterns : []) {
    if (typeof source !== 'string' || source.length === 0) continue
    try {
      extras.push({ regex: new RegExp(source), source, style: 'regex', family: 'extra', lineStart: false })
    } catch {
      /* 非法正则忽略 */
    }
  }

  return { opens, closes, extras }
}

/** 在 pos 处尝试匹配起始/结束标签。allowPrefix 时把「可能是某 token 前缀」也报告出来。 */
function matchRule(list, text, pos, allowPrefix, atLineStart, direction = 'open') {
  const rest = text.slice(pos)
  if (rest.length === 0) return null
  const lower = rest.toLowerCase()

  for (const rule of list) {
    if (rule.lineStart === true && !atLineStart) continue
    if (rule.style === 'regex') continue

    // 大小写不敏感：<THINKING> 与 <thinking> 等价
    if (lower.startsWith(rule.token)) {
      if (rule.style === 'xml') {
        const gt = lower.indexOf('>')
        if (gt !== -1 && gt <= 200 && !lower.slice(0, gt).includes('\n')) {
          return { kind: 'complete', length: gt + 1, rule }
        }
        if (!allowPrefix) continue
        if (gt === -1 && lower.length < 200 && !lower.includes('\n')) return { kind: 'prefix' }
        return null
      }
      return { kind: 'complete', length: rule.token.length, rule }
    }

    // 行首冒号式标签不做「前缀持有」：否则普通英文单词开头（如 "a"、"and"）
// 会被当成 `analysis:` 的前缀而卡住，破坏干净流的 chunk 边界。
    // 行首标签通常在同一个 chunk 里整段到达；拆开时会按普通文本放行（保守）。
    if (allowPrefix && rule.lineStart !== true && rule.token.startsWith(lower)) return { kind: 'prefix' }
  }

  for (const rule of list) {
    if (rule.style !== 'regex') continue
    if (rule.lineStart === true && !atLineStart) continue
    const hit = rule.regex.exec(rest)
    if (hit !== null && hit.index === 0 && hit[0].length > 0) {
      return { kind: 'complete', length: hit[0].length, rule }
    }
  }

  // 动态识别：任意 <name> / </name>，只要 name 像「思考字段」
  const dynamic = matchDynamic(direction, rest, allowPrefix)
  if (dynamic !== null) return dynamic

  return null
}

/** 动态标签匹配（不依赖白名单，只依赖词根语义）。 */
function matchDynamic(direction, rest, allowPrefix) {
  const head = rest[0]
  if (head !== '<') return null

  if (direction === 'open') {
    const open = /^<\s*([A-Za-z][\w.-]{0,40})\s*(?:\s[^>]*)?>/.exec(rest)
    if (open !== null && isThinkingName(open[1])) {
      return { kind: 'complete', length: open[0].length, rule: { family: 'dynamic', dynamic: true, name: open[1] } }
    }
  } else {
    const close = /^<\/\s*([A-Za-z][\w.-]{0,40})\s*>/.exec(rest)
    if (close !== null && isThinkingName(close[1])) {
      return { kind: 'complete', length: close[0].length, rule: { family: 'dynamic', dynamic: true, name: close[1] } }
    }
  }

  if (allowPrefix) {
    // 「<」或「<名」仍可能长成动态标签 → 继续持有（上限保护见调用方）
    if (rest.length === 1) return { kind: 'prefix' }
    const partial = /^<\s*([A-Za-z][\w.-]{0,40})?$/.exec(rest)
    if (partial !== null && (partial[1] === undefined || isThinkingName(partial[1]) || looksLikeNamePrefix(partial[1]))) {
      return { kind: 'prefix' }
    }
  }
  return null
}

/** 名字是否还是「可能成为思考字段」的前缀（如 chain_of_tho -> chain_of_thought）。 */
function looksLikeNamePrefix(name) {
  const normalized = name.replace(/[-_.]/g, '')
  return THINK_ROOT.source
    .split('|')
    .some((piece) => {
      const clean = piece.replace(/\\/g, '').replace(/\(.*?\)/g, '')
      if (clean.length === 0) return false
      return clean.startsWith(normalized) || normalized.startsWith(clean)
    })
}

function isCandidateChar(ch) {
  return ch === '<' || ch === '[' || ch === '【' || ch === '`' || ch === '~' || ch === '\n'
}

function lineStartCandidates(text, pos) {
  // 行首的 ASCII/中文标签起点
  const rest = text.slice(pos)
  return /^(think|thinking|summary|reasoning|analysis|思考|摘要|推理|分析)/.test(rest)
}

// ── 单块状态 ────────────────────────────────────────────────────────────────
class BlockState {
  constructor(base, engine) {
    this.engine = engine
    this.base = base
    this.mode = 'undecided' // undecided | text | thinking
    this.hold = ''
    this.lastChar = '\n'
    this.fence = null
    this.baseKind = 'text'
    this.activeIndex = base
    this.activeKind = 'text'
    this.startSent = false
    this.pendingStart = null
    this.thinkText = ''
    this.textAccum = ''
    this.thinkOpen = false
    this.thinkDepth = 0
    this.thinkStack = []
    this.extraOpen = null // { index, kind }
    this.stripped = false
    this.disabled = false
    this.finished = false
  }
}

// ── 引擎 ────────────────────────────────────────────────────────────────────
class Engine {
  constructor(config = {}, logger = null) {
    this.config = { ...DEFAULTS, ...(config ?? {}) }
    this.logger = logger
    this.rules = buildRules(this.config.extraPatterns)
    this.maxIndex = -1
    this.blocks = new Map()
    this.dropped = new Map()
    this.stats = { strippedChunks: 0, movedChars: 0, byModel: {} }
    this.cache = this.loadCache()
    this.pendingStarts = new Map()
  }

  // ---- 缓存（FR-5） ----
  cachePath() {
    const home = process.env.DSH_HOME || path.join(process.env.USERPROFILE || process.env.HOME || '.', '.dsh')
    const argv = process.argv.join(' ')
    const hit = /profiles[\\/]([^\\/\s]+)/.exec(argv)
    return hit === null
      ? path.join(home, '.think-strip-cache.json')
      : path.join(home, 'profiles', hit[1], '.think-strip-cache.json')
  }

  loadCache() {
    try {
      const raw = JSON.parse(readFileSync(this.cachePath(), 'utf8'))
      return raw !== null && typeof raw === 'object' ? raw : {}
    } catch {
      return {}
    }
  }

  saveCache() {
    try {
      const file = this.cachePath()
      mkdirSync(path.dirname(file), { recursive: true })
      writeFileSync(file, JSON.stringify(this.cache, null, 2), 'utf8')
    } catch {
      /* 缓存写失败不影响主链路 */
    }
  }

  resolveClass(key) {
    const override = this.config.overrides?.[key]
    if (override === 'A' || override === 'B') return override
    const entry = this.cache[key]
    if (entry === undefined || entry === null) return null
    const age = Date.now() - Number(entry.seenAt ?? 0)
    if (!Number.isFinite(age) || age > this.config.cacheTtlMs) return null
    return entry.class === 'A' || entry.class === 'B' ? entry.class : null
  }

  remember(key, cls, family) {
    if (typeof key !== 'string' || key.length === 0) return
    this.cache[key] = { class: cls, family: family ?? null, seenAt: Date.now() }
    this.saveCache()
  }

  note(key, movedChars) {
    this.stats.strippedChunks += 1
    if (typeof key === 'string') {
      this.stats.byModel[key] = (this.stats.byModel[key] ?? 0) + movedChars
    }
  }

  log(level, message) {
    try {
      const logger = this.logger
      if (logger === null || logger === undefined) return
      const fn = logger[level] ?? logger.info
      if (typeof fn === 'function') fn.call(logger, message)
    } catch {
      /* 日志失败不影响主链路 */
    }
  }

  allocIndex() {
    this.maxIndex += 1
    return this.maxIndex
  }

  block(index) {
    let state = this.blocks.get(index)
    if (state === undefined) {
      state = new BlockState(index, this)
      this.blocks.set(index, state)
    }
    return state
  }

  // ---- chunk 入口 ----
  push(chunk) {
    if (chunk === null || typeof chunk !== 'object') return [chunk]
    if (typeof chunk.index === 'number' && chunk.index > this.maxIndex) this.maxIndex = chunk.index
    if (chunk.type === 'text-delta') return this.onTextDelta(this.block(chunk.index), chunk)
    if (chunk.type === 'block-start') return this.onBlockStart(this.block(chunk.index), chunk)
    if (chunk.type === 'block-end') return this.onBlockEnd(this.block(chunk.index), chunk)
    if (chunk.type === 'finish') {
      const out = []
      this.flushThinkingAll(out)
      return [chunk, ...out]
    }
    return [chunk]
  }

  onBlockStart(state, chunk) {
    if (state.disabled) return [chunk]
    if (chunk.blockType !== 'text') {
      // 非文本块：真实块类型已知，直接放行
      state.baseKind = chunk.blockType === 'reasoning' ? 'reasoning' : 'other'
      state.startSent = true
      state.mode = 'text'
      return [chunk]
    }
    // 文本块：延迟发出，等首个 delta 判类（FR-4）
    state.pendingStart = chunk
    state.startSent = false
    return []
  }

  emitStart(state, out, kind, index) {
    out.push({ type: 'block-start', index, blockType: kind })
  }

  emitEnd(state, out, kind, index, text) {
    out.push({ type: 'block-end', index, block: { type: kind, text } })
  }

  flushPendingStart(state, out) {
    if (state.pendingStart !== null && !state.startSent) {
      out.push(state.pendingStart)
      state.startSent = true
      state.pendingStart = null
    }
  }

  onTextDelta(state, chunk) {
    if (state.disabled) return [chunk]
    if (state.finished) return [chunk]
    state.hold += chunk.text
    const out = []
    this.drain(state, out, false)
    return out
  }

  onBlockEnd(state, chunk) {
    if (state.disabled) {
      return [chunk]
    }
    const out = []
    this.settle(state, out)

    // 收尾：关闭临时块
    if (state.mode === 'thinking') this.closeThinking(state, out, false)

    if (state.activeKind === 'reasoning' && state.activeIndex !== state.base) {
      this.emitEnd(state, out, 'reasoning', state.activeIndex, state.thinkText)
      state.thinkOpen = false
    } else if (state.activeKind === 'text' && state.activeIndex !== state.base) {
      this.emitEnd(state, out, 'text', state.activeIndex, state.textAccum)
    }

    this.flushPendingStart(state, out)

    let rewritten = chunk
    if (state.baseKind === 'reasoning') {
      rewritten = { ...chunk, block: { type: 'reasoning', text: state.thinkText } }
    } else if (state.stripped) {
      rewritten = { ...chunk, block: { type: 'text', text: state.textAccum } }
    }
    out.push(rewritten)
    state.finished = true
    return out
  }

  // ---- 核心：把 hold 里的内容推进状态机 ----
  drain(state, out, flush) {
    if (state.mode === 'undecided') this.decide(state, out, flush)
    if (state.mode === 'undecided') return

    if (state.mode === 'thinking') this.drainThinking(state, out, flush)
    if (state.mode === 'text') this.drainText(state, out, flush)
  }

  decide(state, out, flush) {
    const text = state.hold
    if (text.length === 0) return

    const atLineStart = state.lastChar === '\n'
    const overLimit = text.length > this.config.maxTagHoldChars

    const open = matchRule(this.rules.opens, text, 0, !flush && !overLimit, atLineStart, 'open')
    if (open !== null && open.kind === 'prefix') return // 继续等
    if (open !== null && open.kind === 'complete') {
      state.mode = 'thinking'
      state.stripped = true
      state.baseKind = 'reasoning'
      state.activeKind = 'reasoning'
      state.activeIndex = state.base
      state.familyStopAtBlank = open.rule?.stopAtBlank === true
      state.thinkFamily = open.rule?.family ?? null
      state.thinkName = open.rule?.name ?? null
      state.thinkStack = [this.ruleKey(open.rule)]
      this.emitStart(state, out, 'reasoning', state.base)
      state.startSent = true
      state.thinkOpen = true
      state.pendingStart = null
      state.hold = text.slice(open.length)
      if (state.hold.startsWith(' ')) state.hold = state.hold.slice(1)
      return
    }

    const close = matchRule(this.rules.closes, text, 0, !flush && !overLimit, atLineStart, 'close')
    if (close !== null && close.kind === 'prefix') return
    if (close !== null && close.kind === 'complete') {
      // 只有结束标签：close 之前（这里为空）整段算思考（FR-1 / T9）
      state.mode = 'thinking'
      state.stripped = true
      state.baseKind = 'reasoning'
      state.activeKind = 'reasoning'
      state.activeIndex = state.base
      state.thinkOpen = true
      if (state.pendingStart !== null) state.pendingStart = { ...state.pendingStart, blockType: 'reasoning' }
      this.flushPendingStart(state, out)
      state.hold = text.slice(close.length)
      this.closeThinking(state, out, true)
      return
    }

    // 普通文本：不在这里 flush block-start，交给 drainText（它还要做一次「只有结束标签」的回溯）
    state.mode = 'text'
  }

  /** 标签身份：静态用 family，动态用名字，用于嵌套栈比对。 */
  ruleKey(rule) {
    if (rule === undefined || rule === null) return null
    if (typeof rule.name === 'string' && rule.name.length > 0) return 'dyn:' + rule.name.toLowerCase()
    return rule.family ?? null
  }

  /** 判断某个关闭标签是否只是「嵌套关闭」，不应结束当前思考块。 */
  isNestedClose(state, rule) {
    if (rule === undefined || rule === null) return false
    if (state.thinkFamily !== null && state.thinkFamily !== undefined) {
      if (rule.family !== undefined && rule.family !== state.thinkFamily) return true
    }
    if (state.thinkName !== null && state.thinkName !== undefined && typeof rule.name === 'string') {
      if (rule.name.toLowerCase() !== String(state.thinkName).toLowerCase()) return true
    }
    return false
  }

  pushThinking(state, out, text) {
    if (text.length === 0) return
    state.thinkText += text
    this.stats.movedChars += text.length
    out.push({ type: 'reasoning-delta', index: state.thinkOpen ? state.activeIndex : state.base, text })
    state.lastChar = text[text.length - 1]
  }

  drainThinking(state, out, flush) {
    const text = state.hold
    if (text.length === 0) return
    const atLineStartBase = state.lastChar === '\n'
    let index = 0
    let emitted = ''

    while (index < text.length) {
      const ch = text[index]

      // 空行终止（行首冒号式 / 到空行）
      if (state.familyStopAtBlank === true && ch === '\n' && text[index + 1] === '\n') {
        this.pushThinking(state, out, emitted)
        state.hold = text.slice(index + 2)
        this.closeThinking(state, out, true)
        state.familyStopAtBlank = false
        return
      }

      const atLineStart = index === 0 ? atLineStartBase : text[index - 1] === '\n'
      if (ch === '<' || ch === '[') {
        const hit = matchRule(this.rules.closes, text, index, !flush, atLineStart, 'close')
        if (hit !== null && hit.kind === 'prefix') {
          this.pushThinking(state, out, emitted)
          state.hold = text.slice(index)
          return
        }
        if (hit !== null && hit.kind === 'complete') {
          // 嵌套栈：只有关闭栈顶才出层；栈空了才结束整个思考块
          const closeKey = this.ruleKey(hit.rule)
          const top = state.thinkStack.length > 0 ? state.thinkStack[state.thinkStack.length - 1] : null
          if (top !== null && closeKey !== null && top === closeKey) {
            state.thinkStack.pop()
            this.pushThinking(state, out, emitted)
            state.hold = text.slice(index + hit.length)
            if (state.thinkStack.length > 0) {
              state.thinkDepth = state.thinkStack.length - 1
              this.drainThinking(state, out, flush)
              return
            }
            if (state.hold.startsWith(' ')) state.hold = state.hold.slice(1)
            this.closeThinking(state, out, true)
            if (state.mode === 'text') this.drainText(state, out, flush)
            return
          }
          if (top !== null) {
            // 非栈顶关闭：当作嵌套里的冗余标签吞掉
            this.pushThinking(state, out, emitted)
            state.hold = text.slice(index + hit.length)
            this.drainThinking(state, out, flush)
            return
          }
          // 理论上不会走到这（thinking 模式必有栈顶）：按普通文本吞掉该标签
          emitted += text.slice(index, index + hit.length)
          index += hit.length
          continue
        }
        // 嵌套开始标签：只吞标签、内容仍算思考，并记一层深度
        const nested = matchRule(this.rules.opens, text, index, !flush, atLineStart, 'open')
        if (nested !== null && nested.kind === 'complete') {
          this.pushThinking(state, out, emitted)
          const key = this.ruleKey(nested.rule)
          if (key !== null) state.thinkStack.push(key)
          state.thinkDepth = state.thinkStack.length - 1
          state.hold = text.slice(index + nested.length)
          this.drainThinking(state, out, flush)
          return
        }
      }

      // 普通字符：批量吸收到下一个候选
      let next = index + 1
      while (next < text.length && text[next] !== '<' && text[next] !== '[' && !(state.familyStopAtBlank === true && text[next] === '\n')) {
        next += 1
      }
      emitted += text.slice(index, next)
      index = next
    }

    state.hold = ''
    if (emitted.length > 0) this.pushThinking(state, out, emitted)
  }

  drainText(state, out, flush) {
    const text = state.hold
    if (text.length === 0) {
      if (state.pendingStart !== null && !state.startSent) this.flushPendingStart(state, out)
      return
    }

    // 只有结束标签、没有起始标签（T9）：整段到 close 之前都算思考。
    // 仅当本块还没输出过任何正文、且「最早出现的标签」就是 close 时才可回溯。
    if (state.textAccum === '' && state.activeIndex === state.base && state.pendingStart !== null) {
      const scan = this.findFirstTag(text, flush)
      if (scan !== null && scan.kind === 'prefix') {
        state.hold = text
        return
      }
      if (scan !== null && scan.tag === 'close' && scan.kind === 'complete') {
        state.baseKind = 'reasoning'
        state.stripped = true
        state.activeKind = 'reasoning'
        state.activeIndex = state.base
        state.thinkOpen = true
        state.pendingStart = { ...state.pendingStart, blockType: 'reasoning' }
        this.pushThinking(state, out, text.slice(0, scan.pos))
        state.hold = text.slice(scan.pos + scan.length)
        state.mode = 'thinking'
        this.flushPendingStart(state, out)
        this.closeThinking(state, out, true)
        return
      }
    }

    let index = 0
    let emitted = ''

    // 没有回溯需求时，先把挂起的 block-start 发出，保证「start 在 delta 之前」
    this.flushPendingStart(state, out)

    const emit = () => {
      if (emitted.length === 0) return
      const target = state.activeIndex
      out.push({ type: 'text-delta', index: target, text: emitted })
      state.textAccum += emitted
      state.lastChar = emitted[emitted.length - 1]
      emitted = ''
    }

    while (index < text.length) {
      // 围栏
      if (state.fence !== null) {
        const end = text.indexOf(state.fence, index)
        if (end === -1) {
          emitted += text.slice(index)
          index = text.length
          break
        }
        emitted += text.slice(index, end + state.fence.length)
        state.lastChar = state.fence[state.fence.length - 1]
        state.fence = null
        index = end + state.fence.length
        continue
      }
      if (this.config.stripInCodeFence !== true) {
        const fenceHit = /```|~~~/.exec(text.slice(index))
        if (fenceHit !== null && fenceHit.index === 0) {
          state.fence = fenceHit[0]
          emitted += state.fence
          state.lastChar = state.fence[state.fence.length - 1]
          index += state.fence.length
          continue
        }
      }

      const ch = text[index]
      const atLineStart = index === 0 ? state.lastChar === '\n' : text[index - 1] === '\n'

      if (ch === '<' || ch === '[' || ch === '【' || (atLineStart && lineStartCandidates(text, index))) {
        const hit = matchRule(this.rules.opens, text, index, !flush, atLineStart, 'open')
        if (hit !== null && hit.kind === 'prefix') {
          emit()
          state.hold = text.slice(index)
          return
        }
        if (hit !== null && hit.kind === 'complete') {
          emit()
          state.hold = text.slice(index + hit.length)
          if (state.hold.startsWith(' ')) state.hold = state.hold.slice(1)
          this.openThinking(state, out, hit.rule)
          return
        }
      }

      // 普通字符：吸收到下一个候选
      let next = index + 1
      while (next < text.length) {
        const c = text[next]
        if (c === '<' || c === '[' || c === '【' || c === '`' || c === '~') break
        if (this.config.stripInCodeFence !== true && c === '`') break
        if (c === '\n') break
        next += 1
      }
      emitted += text.slice(index, next)
      index = next
    }

    emit()
    state.hold = ''
    if (state.pendingStart !== null && !state.startSent) this.flushPendingStart(state, out)
  }

  openThinking(state, out, rule) {
    state.mode = 'thinking'
    state.thinkStack = [this.ruleKey(rule)]
    state.thinkText = ''
    state.stripped = true
    state.familyStopAtBlank = rule?.stopAtBlank === true
    this.flushPendingStart(state, out)
    // 若当前是 base text 块且尚未结束 → 新 index 承载思考
    this.allocIndexForThinking(state, out)
  }

  allocIndexForThinking(state, out) {
    if (state.activeKind === 'reasoning' && state.thinkOpen) return
    const index = this.allocIndex()
    state.activeKind = 'reasoning'
    state.activeIndex = index
    state.thinkOpen = true
    this.emitStart(state, out, 'reasoning', index)
  }

  closeThinking(state, out, closeBlock) {
    if (state.mode !== 'thinking') return
    state.mode = 'text'
    state.familyStopAtBlank = false
    state.thinkDepth = 0
    state.thinkStack = []
    state.thinkFamily = null
    state.thinkName = null
    if (state.thinkOpen && closeBlock) {
      this.emitEnd(state, out, 'reasoning', state.activeIndex, state.thinkText)
      state.thinkOpen = false
      state.thinkText = ''
      state.activeKind = 'text'
      // 之后的正文必须落到新 index（base 若是 text 则可用 base？base 已被思考占用则不能）
      state.activeIndex = state.baseKind === 'text' ? state.base : this.allocIndex()
      if (state.activeIndex !== state.base) {
        this.emitStart(state, out, 'text', state.activeIndex)
      }
    }
  }

  openTextAfterThinking(state, out) {
    if (state.thinkOpen) this.closeThinking(state, out, true)
  }

  /** 在文本中找最早出现的标签（起始或结束），用来决定首块是否要走「只有结束标签」回溯。 */
  findFirstTag(text, flush) {
    for (let index = 0; index < text.length; index += 1) {
      const ch = text[index]
      if (ch !== '<' && ch !== '[') continue
      const atLineStart = index === 0 ? (this.lastCharCache ?? '\n') === '\n' : text[index - 1] === '\n'
      const open = matchRule(this.rules.opens, text, index, !flush, atLineStart, 'open')
      const close = matchRule(this.rules.closes, text, index, !flush, atLineStart, 'close')
      if (open !== null && open.kind === 'complete') {
        return { tag: 'open', kind: 'complete', pos: index, length: open.length }
      }
      if (close !== null && close.kind === 'complete') {
        return { tag: 'close', kind: 'complete', pos: index, length: close.length }
      }
      if (open !== null && open.kind === 'prefix') return { tag: 'open', kind: 'prefix' }
      if (close !== null && close.kind === 'prefix') return { tag: 'close', kind: 'prefix' }
    }
    return null
  }

  lastCharFor(text, index) {
    return index === 0 ? this.lastCharCache ?? '\n' : text[index - 1]
  }

  /** 反复推进直到稳定：处理「关块后又开新块」留下的残余 hold。 */
  settle(state, out) {
    for (let guard = 0; guard < 64; guard += 1) {
      const snapshot = String(state.mode) + ':' + state.hold.length + ':' + String(state.thinkOpen) + ':' + state.thinkText.length
      this.drain(state, out, true)
      // 只有「没有残余内容」时才收尾未闭合的思考块，否则会掐掉刚打开的块
      if (state.hold.length === 0 && state.mode === 'thinking') this.closeThinking(state, out, true)
      if (state.hold.length === 0 && state.mode === 'text') return
      const next = String(state.mode) + ':' + state.hold.length + ':' + String(state.thinkOpen) + ':' + state.thinkText.length
      if (next === snapshot) return
    }
  }

  flushThinkingAll(out) {
    for (const state of this.blocks.values()) {
      if (state.disabled || state.finished) continue
      this.settle(state, out)
      if (state.mode === 'thinking') this.closeThinking(state, out, true)
      this.flushPendingStart(state, out)
    }
  }

  end() {
    const out = []
    for (const state of this.blocks.values()) {
      if (state.disabled) continue
      if (state.finished) continue
      this.settle(state, out)
      if (state.mode === 'thinking') this.closeThinking(state, out, true)
      if (state.activeKind === 'reasoning' && state.thinkOpen && state.activeIndex !== state.base) {
        this.emitEnd(state, out, 'reasoning', state.activeIndex, state.thinkText)
        state.thinkOpen = false
      }
      if (state.activeKind === 'text' && state.activeIndex !== state.base) {
        this.emitEnd(state, out, 'text', state.activeIndex, state.textAccum)
      }
      this.flushPendingStart(state, out)
      // 上游没给 block-end（流中断）：补一个闭合，避免装配器悬挂
      const closed = { ...(state.pendingStart ?? { type: 'block-start', index: state.base, blockType: 'text' }) }
      const block = state.baseKind === 'reasoning'
        ? { type: 'reasoning', text: state.thinkText }
        : { type: 'text', text: state.textAccum }
      out.push({ type: 'block-end', index: state.base, block })
      state.finished = true
    }
    if (out.length > 0) this.log('debug', `think-strip: flushed ${out.length} chunks`)
    return out
  }
}

// ── 流包装（waterfall） ────────────────────────────────────────────────────
function wrapStream(upstream, engine, key, mode) {
  const state = { disabled: false }

  return (async function* () {
    const movedBefore = engine.stats.movedChars
    let strayed = false

    try {
      for await (const chunk of upstream) {
        let outs
        try {
          outs = engine.push(chunk)
        } catch (error) {
          // fail-open：把原始 chunk 放行，并停用后续改写
          state.disabled = true
          engine.log('error', `think-strip: internal error, fail-open: ${String(error?.message ?? error)}`)
          outs = [chunk]
        }
        if (state.disabled) {
          yield chunk
          continue
        }
        for (const item of outs) yield item
      }
    } catch (error) {
      // 上游异常：先按当前状态 flush，再把错误透传
      try {
        for (const item of engine.end()) yield item
      } catch {
        /* flush 失败不覆盖上游错误 */
      }
      throw error
    }

    if (!state.disabled) {
      for (const item of engine.end()) yield item
    }

    // 判类只影响「要不要学习」，不影响「要不要剥离」：
    // 即使是缓存为 A 的模型，一旦本轮真的出现标签，也必须剥离。
    const moved = engine.stats.movedChars - movedBefore
    if (moved > 0) {
      if (mode !== 'B') engine.remember(key, 'B', null)
      engine.log('debug', `think-strip: provider=${key} model=${key} moved=${moved} chars`)
      engine.note(key, moved)
    } else if (mode === 'probe' && !strayed) {
      engine.remember(key, 'A', null)
    }
  })()
}

// ── 插件入口 ────────────────────────────────────────────────────────────────
/** 当前装配上下文里该不该注入约束。 */
  Engine.prototype.promptModeFor = function promptModeFor(context) {
    const config = this.config.promptInjection ?? {}
    if (this.config.enabled === false || config.enabled === false) return null
    const when = config.when ?? 'b-only'
    if (when === 'off') return null
    if (when === 'always') return 'always'

    // b-only：只有脏模型（或尚未判类）才注入，干净模型零扰动
    const selection = context?.modelSelection ?? context?.resolve?.()
    const provider = selection?.provider
    const model = selection?.model
    if (typeof provider !== 'string' || typeof model !== 'string') {
      const route = context?.agent?.model?.current?.()
      if (typeof route?.provider === 'string' && typeof route?.model === 'string') {
        return this.resolveClass(`${route.provider}/${route.model}`) === 'A' ? null : 'b-only'
      }
      return 'b-only'
    }
    return this.resolveClass(`${provider}/${model}`) === 'A' ? null : 'b-only'
  }

  /** 注册提示词注入段（强化约束），返回 disposer。 */
  function installPromptSection(engine, systemPrompt, ctx) {
    if (systemPrompt === undefined || typeof systemPrompt.section !== 'function') return null
    const config = engine.config.promptInjection ?? {}
    if (engine.config.enabled === false || config.enabled === false) return null
    const when = config.when ?? 'b-only'
    if (when === 'off') return null
    const text = typeof config.text === 'string' && config.text.length > 0 ? config.text : DEFAULT_INJECTION
    const dispose = systemPrompt.section({
      name: 'think-strip',
      order: Number.isFinite(config.order) ? config.order : 60,
      text: (context) => {
        try {
          if (engine.promptModeFor(context) === null) return ''
          engine.stats.promptInjected = (engine.stats.promptInjected ?? 0) + 1
          return text
        } catch {
          return text
        }
      },
    })
    if (typeof ctx?.effect === 'function') ctx.effect(() => dispose, 'think-strip: prompt section')
    return dispose
  }

/**
 * 取一个宿主服务，且绝不抛错。
 *
 * Cordis 在插件未声明对应 inject 时，访问 `ctx.<service>` 会抛
 * "cannot get property ... without inject"，而 `ctx.get(name)` 同样可能抛。
 * 插件必须以「可选能力」姿态出现：服务不在就跳过该能力，不能因此激活失败。
 */
function safeService(ctx, name) {
  try {
    const direct = ctx?.[name]
    if (direct !== undefined) return direct
  } catch {
    /* not injected for this name */
  }
  try {
    const viaGet = typeof ctx?.get === 'function' ? ctx.get(name) : undefined
    if (viaGet !== undefined) return viaGet
  } catch {
    /* not injected for this name */
  }
  return undefined
}

function apply(ctx, config = {}) {
  const engine = new Engine(config, ctx?.logger)
  const webServer = safeService(ctx, 'webServer')
  const systemPrompt = safeService(ctx, 'systemPrompt')

  ctx.on('llm/stream', (options, next) => {
    if (engine.config.enabled === false) return next()
    const upstream = next()
    const provider = typeof options?.provider === 'string' ? options.provider : 'unknown'
    const model = typeof options?.model === 'string' ? options.model : 'unknown'
    const key = `${provider}/${model}`
    const known = engine.resolveClass(key)
    return wrapStream(upstream, engine, key, known === null ? 'probe' : known)
  })

  // 诊断出口：GET /api/think-strip/stats
  if (webServer !== undefined && typeof webServer.register === 'function') {
    const dispose = ctx.webServer.register({
      kind: 'prefix',
      path: '/api/think-strip',
      handler: async (req, res) => {
        const url = new URL(req.url ?? '/', 'http://127.0.0.1')
        const route = url.pathname.slice('/api/think-strip'.length)
        const send = (status, data) => {
          res.writeHead(status, { 'Content-Type': 'application/json; charset=utf-8', 'Cache-Control': 'no-store' })
          res.end(JSON.stringify(data))
        }
        if (req.method === 'GET' && (route === '/stats' || route === '/ping')) {
          send(200, {
            ok: true,
            enabled: engine.config.enabled !== false,
            pid: process.pid,
            stats: engine.stats,
            known: Object.fromEntries(
              Object.entries(engine.cache).map(([key, value]) => [key, { class: value?.class ?? null, seenAt: value?.seenAt ?? null }]),
            ),
            config: {
              maxTagHoldChars: engine.config.maxTagHoldChars,
              stripInCodeFence: engine.config.stripInCodeFence,
              dropThinkingInsteadOfMove: engine.config.dropThinkingInsteadOfMove,
            },
          })
          return
        }
        send(404, { ok: false, error: `unknown route: ${route}` })
      },
    })
    ctx.effect(() => dispose, 'think-strip: stats route')
  }

  engine.log('info', 'think-strip: ready (fail-open)')

  // 提示词注入：走系统提示词的正式 section 注册，按判类动态生效
  const promptDispose = installPromptSection(engine, systemPrompt, ctx)

  // 自证文件：不依赖 HTTP 与日志，重启后看这个文件就知道插件跑没跑
  // 离线测试会设置 THINK_STRIP_NO_STATUS=1，避免测试进程覆盖真实运行态
  try {
    if (process.env.THINK_STRIP_NO_STATUS === '1') throw new Error('status disabled for tests')
    const home = process.env.DSH_HOME || path.join(process.env.USERPROFILE || process.env.HOME || '.', '.dsh')
    writeFileSync(
      path.join(home, 'think-strip-status.json'),
      JSON.stringify({
        pid: process.pid,
        startedAt: Date.now(),
        version: PACKAGE.version,
        enabled: engine.config.enabled !== false,
        routes: webServer !== undefined && typeof webServer.register === 'function',
        promptInjection: promptDispose !== null,
        promptWhen: engine.config.promptInjection?.when ?? 'b-only',
        rules: {
          opens: engine.rules.opens.length,
          closes: engine.rules.closes.length,
          extras: engine.rules.extras.length,
        },
        stats: engine.stats,
        config: {
          maxTagHoldChars: engine.config.maxTagHoldChars,
          stripInCodeFence: engine.config.stripInCodeFence,
          dropThinkingInsteadOfMove: engine.config.dropThinkingInsteadOfMove,
        },
      }, null, 2),
      'utf8',
    )
  } catch {
    /* 自证文件写失败不影响主链路 */
  }

  return { engine }
}

function stripStreamForTest(chunks, config = {}, logger = null) {
  const engine = new Engine(config, logger)
  const upstream = (async function* () {
    for (const chunk of chunks) yield chunk
  })()
  return { engine, stream: wrapStream(upstream, engine, 'test/model', 'B') }
}

export const __internals = { Engine, DEFAULTS, buildRules, matchRule, BlockState, wrapStream, stripStreamForTest }

export default { name, inject, apply }
export { apply, stripStreamForTest }