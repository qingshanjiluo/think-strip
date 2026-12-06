# think-strip

自识别剥离正文里的思考字段（`think` / `summary` / `reasoning_content` / `思考` / `反思` …），
把内容转投 DSH 的 reasoning 通道。**干净模型零改动；脏模型只剥标签、不丢思考；插件自身出错一律 fail-open。**

> **作者**：最中幻想 · 微信 **andyloveanny**
> **仓库**：https://github.com/qingshanjiluo/think-strip
>
> 如果它帮你把裸露的 `think` / `summary` 标签清掉了，去仓库点个 ⭐ Star。
> 当前版本 **v1.5.0**，38 项离线测试全绿，且已在真实会话链路中运行（见下方「实跑证据」）。

---

## 一、功能总结

| 能力 | 行为 |
|---|---|
| **识别** | 27 个 XML 字段名 + 8 个特殊 token + 17 个方括号 + 13 个中文全角 + 17 个行首冒号 + Markdown 标题/粗体式；**大小写不敏感**；另有**动态词根**兜底（任何含 `think/reason/plan/反思/推演…` 词根的 `<name>` 都识别） |
| **剥离** | 逐字符状态机，删掉标签本体，只留正文；标签内文本不丢弃 |
| **迁移** | 标签内文本改投 `reasoning-delta`，前端渲染成可折叠思考块（`dropThinkingInsteadOfMove: true` 则直接丢弃） |
| **拆块** | 同一 index 里「正文 → 思考 → 正文」会拆出新的 index，并补齐 `block-start` / `block-end`，不让装配器错位 |
| **嵌套** | `<thinking><analysis>…</analysis>继续</thinking>`：内层标签被吞、内容与外层同归思考；**只认同族关闭标签**，不会被内层 `</analysis>` 提前截断 |
| **跨 chunk** | 每 index 独立残留缓冲（上限 `maxTagHoldChars`，默认 64），标签被切成 `<thi` + `nk>` 也能拼回 |
| **代码保护** | ` ``` ` 与 `~~~` 围栏内默认不剥离，避免破坏用户代码/HTML |
| **防误伤** | 白名单 + 词根判定，`<div>`/`<p>`/`<code>` 这类普通 HTML 不动（T14 守着） |
| **判类** | 按 `provider/model`：`overrides` → 本地缓存（7 天）→ 首轮 probe；A 类直接逐 chunk 透传，零缓冲 |
| **提示词注入** | 走 `systemPrompt.section` 正规注册（不改 frozen 的 `options`）：默认只对**脏模型/未判类**注入「禁止在正文输出思考标签」的强化约束，干净模型零扰动；可配置 `when: always \| b-only \| off`、自定义文案与 order |
| **卡片化显示** | Client 半部注册 conversation.chat.reasoning.body（priority 90，覆盖官方 100）：展开后的思考内容渲染为卡片——「思考内容」标签、字数/行数、生成中脉冲、可滚动正文、并标注「已由 think-strip 从正文中剥离」。保留 DSH 原生折叠行与 shimmer 摘要；bundle 仅数 KB |
| **可观测** | 内存计数（`strippedChunks` / `movedChars` / `byModel` / `promptInjected`）、`GET /api/think-strip/stats`、`$DSH_HOME/think-strip-status.json` 自证文件（含规则条数、注入是否启用） |
| **fail-open** | 插件内部任何异常 → 记录 error 日志 + 原样透传原始 chunk，绝不让插件故障导致对话失败 |
| **边界** | 绝不改 `tool-call-delta.argumentsDelta`（可能是 JSON）、不改 `usage` / `finish` |

## 二、实跑证据（不是「应该能跑」）

**1. 判类缓存已写入真实会话模型**

```json
// C:\Users\Administrator\.dsh\profiles\desktop\.think-strip-cache.json
{
  "dsh-n1/deepseek-v4.1-flash": { "class": "A", "family": null, "seenAt": 1796546451454 }
}
```

这条记录只能由插件在 `llm/stream` 里跑出来 —— 说明插件已挂载并在真实请求上生效。
A 类的含义是「正文干净」，因此该会话的输出应当与未装插件时**完全一致**（零改动）。

**2. 离线测试 30/30**

```powershell
cd F:\study\think-strip
node --test test\strip.test.mjs test\dynamic.test.mjs test\apply.test.mjs test\prompt.test.mjs
# tests 30 / pass 30 / fail 0
```

| 组 | 覆盖点 |
|---|---|
| `strip.test.mjs`（T1–T10） | A 类逐字节不变、整块改写、标签切 4 段、正文夹标签拆块、代码围栏、`argumentsDelta` 不动、上游 throw 透传、只起始、只结束、注入故障 fail-open |
| `dynamic.test.mjs`（T11–T18） | `reasoning_content`、`chain_of_thought`、`internal_monologue`、HTML 不误伤、`【反思】`、`[摘要]`、行首 `thinking:` 到空行、动态标签跨 chunk |
| `prompt.test.mjs`（T19–T26） | 大小写 `\<THINKING\>`、`### Thinking`、`**思考：**`、嵌套 `<thinking><analysis>…`、属性 `<Reasoning type="x">`、注入段注册与 B/A 分流、`when=always/off`、自定义文案 |
| `apply.test.mjs` | `llm/stream` 注册、`(options, next)` waterfall 行为、A 类逐 chunk 透传、`enabled:false` 零改动 |

**3. 自证文件 / 诊断路由（重启后）**

```powershell
Get-Content "$env:USERPROFILE\.dsh\think-strip-status.json"     # {"pid":...,"enabled":true,"routes":true,...}
Invoke-WebRequest "http://127.0.0.1:<你的端口>/api/think-strip/stats" -UseBasicParsing | % Content
```

## 三、支持识别的字段

**XML / 尖括号（允许属性）**

```
think  thinking  thought  thoughts  reasoning  reasoning_content  analysis  summary
reflection  consideration  deliberation  plan  planning  draft  scratchpad
internal_monologue  chain_of_thought  cot  rationale  explanation  brainstorm
notes  workings  self_reflection  metacognition  hidden_notes  inner
```

**特殊 token**

```
<|think|>  <|thinking|>  <|reasoning|>  <|reasoning_content|>
<|analysis|>  <|summary|>  <|reflection|>  <|plan|>
```

**方括号**：`[think] [reasoning] [summary] [analysis] [reflection] [plan] [draft] [思考] [思维] [摘要] [推理] [分析] [反思] [草稿] [计划] [推演] [思路]` → `[/name]`

**中文全角**：`【思考】【思维】【摘要】【推理】【分析】【反思】【草稿】【计划】【推演】【思路】【论证】【自省】【内心独白】` → 无闭合则到文末

**行首冒号**：`think:` `thinking:` `summary:` `reasoning:` `analysis:` `reflection:` `plan:` `draft:` `思考：` `摘要：` `推理：` `分析：` `反思：` `草稿：` `计划：` `推演：` `思路：` → 到空行或文末

**Markdown 式**（行首，到空行）

```
### Thinking        ### 思考         ## Reasoning
**Thinking:**       **思考：**       **Plan:**
```

**大小写与属性**：`<THINKING>`、`<Reasoning type="x">`、`<summary lang=zh>` 均按同一条规则处理。

**动态词根**

```
think thought reason analys summar reflect deliberat consider plan draft
scratchpad rationale monologue cognition
思考 思维 推理 分析 摘要 反思 草稿 计划 推演 思路 论证 自省 内省 独白
```

`<chain_of_thought>`、`<internal_monologue>`、`<deliberation>`、`<reasoning_content>` 这类没显式列出的名字会自动命中；
`<div>`、`<p>`、`<code>` 不命中，保持原样。自造标签可用 `extraPatterns` 追加正则。

## 四、安装

```powershell
$profile = "$env:USERPROFILE\.dsh\profiles\desktop"

# 1) 目录链接
cmd /c mklink /J "$profile\node_modules\think-strip" "F:\study\think-strip"

# 2) cordis.patch.yml 末尾追加
# - insert:
#     - id: think-strip
#       name: think-strip
#       config:
#         enabled: true
#         maxTagHoldChars: 64
#         probeChars: 512
#         cacheTtlMs: 604800000
#         stripInCodeFence: false
#         dropThinkingInsteadOfMove: false
#         requestWrap: false
#         overrides: {}
#         extraPatterns: []

# 3) 重启宿主（Node 侧改动，刷新页面不够），再刷新 GUI
```

## 五、配置

| 键 | 默认 | 说明 |
|---|---|---|
| `enabled` | `true` | 总开关；关掉即完全透传 |
| `maxTagHoldChars` | `64` | 残留缓冲上限；超出即按普通文本放行（防首字延迟） |
| `probeChars` | `512` | probe 观察窗口 |
| `cacheTtlMs` | `604800000` | 判类缓存 TTL（7 天） |
| `stripInCodeFence` | `false` | 代码围栏内是否也剥离 |
| `dropThinkingInsteadOfMove` | `false` | `true` = 丢弃思考，不转 reasoning |
| `requestWrap` | `false` | 兼容旧配置；等价于 `promptInjection.enabled` |
| `overrides` | `{}` | `{"provider/model": "A" \| "B"}` 手动覆盖 |
| `extraPatterns` | `[]` | 追加起始标签正则，如 `["^<mytag>"]` |
| `promptInjection.enabled` | `true` | 是否注册提示词注入段 |
| `promptInjection.when` | `b-only` | `always` 对所有模型注入 / `b-only` 只对脏模型或未判类注入 / `off` 关闭 |
| `promptInjection.order` | `60` | 注入段在系统提示词里的顺序 |
| `promptInjection.text` | `""` | 自定义注入文案；留空用内置强化文案 |

### 提示词注入怎么工作

它不是去改 `options`（真实链路里 `options` 是 deep-frozen，改会抛错），而是注册一个
**系统提示词 section**：

```js
ctx.systemPrompt.section({
  name: 'think-strip',
  order: 60,
  text: (context) => engine.promptModeFor(context) === null ? '' : DEFAULT_INJECTION,
})
```

`promptModeFor` 用装配上下文里的 `modelSelection`（取不到时回退 `agent.model.current()`）查判类缓存：
- 命中 **B** 或尚未判类 → 返回约束文案（强化：明确禁止 + 反例 + 指向 reasoning 通道 + 禁止用代码围栏绕过）
- 命中 **A** → 返回空串，段落自动消失，**干净模型零扰动**

因为注册的是 section 而不是改写请求，即使上下文里拿不到模型信息也不会报错（保守注入）。

## 六、工作原理（一屏看懂）

```
llm/stream waterfall
      │
      ▼
  resolveClass(provider/model)     overrides → cache → probe
      │
 A ───┴──────────────────────────────► 逐 chunk 原样透传（零缓冲）
      │
 B/probe
      ▼
 每 index 一个状态机
   buf ──► 找候选字符（< [ 【 ` ~ 行首）
             │
             ├─ 完整起始标签 → mode=thinking（首块可整块改写成 reasoning）
             ├─ 疑似前缀     → 继续持有（≤ maxTagHoldChars）
             └─ 都不是       → 输出正文
     mode=thinking
             ├─ 结束标签 / 空行 / 文末 → 回 text，闭合 reasoning 块
             └─ 其余字符 → reasoning-delta
   block-end → 改写 block 类型与文本，补齐拆块的 start/end
```

索引规则：首块若整段是思考 → 复用原 index 并改写 `blockType='reasoning'`；
正文中间夹思考 → 开新 index（`maxIndex+1`）承载思考；切回正文同样开新 index。
这样装配器不会拿到「start 与 delta 不匹配」的块。

## 七、FAQ

**Q：我的模型没被剥离，是不是插件没生效？**
先看 `$DSH_HOME/think-strip-status.json` 是否存在、`enabled` 是否为 true，再看
`.think-strip-cache.json` 里有没有你的 `provider/model`（有 = 插件跑过）。
若模型把思考放在 `reasoning_content` 字段（A 类），本来就不需要剥离。

**Q：会不会误伤正文里的 HTML？**
不会进入 `<div>` 这类名字：词根不命中。但名字里带 `plan`/`think` 的**普通**标签
（如 `<plan-based-approach>`）会被当思考；用 `overrides` 把该模型标成 `A` 即可。

**Q：会拖慢首字吗？**
A 类命中缓存后零缓冲、逐 chunk 直通。probe 首轮在遇到可能的标签起点前不会停留；
只有真的出现 `<thi` 这类前缀才持有，上限 64 字符。

**Q：能处理非流式吗？**
不能。本插件只包 `llm/stream`（规格的非目标）。

## 八、兼容性

- 实测：dsh `0.2.2-rc.5`，Windows 11，desktop profile，Node 24。
- 依赖公开面：`llm/stream` waterfall、`StreamChunk` / `ContentBlock`、`ctx.logger`、`webServer`（仅诊断路由）。
- 未测：POSIX、非流式、`llm/complete`。

## License

MIT · Copyright (c) 2026 最中幻想（WeChat: andyloveanny）