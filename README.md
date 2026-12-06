# think-strip

自识别剥离正文里的思考字段（`think` / `summary` / `reasoning_content` / `思考` / `反思` …），
把内容转投 DSH 的 reasoning 通道。
**干净模型零改动；脏模型只剥标签、不丢思考；插件自身出错一律 fail-open（原样透传）。**

> **作者**：最中幻想 · 微信 **andyloveanny**
> **仓库**：https://github.com/qingshanjiluo/think-strip
>
> 如果它帮你把裸露的 `think` / `summary` 标签清掉了，去仓库点个 ⭐ Star。
> 插件自带 `GET /api/think-strip/stats`，重启后可自证它真的在跑。

## 它解决什么

很多 OpenAI 兼容中转把思维链直接塞进 `content`：

```
<thinking>用户问的是递归……</thinking>递归就是函数调用自己。
```

DSH 只剥 `<signature>…</signature>`，其余标签会被当正文渲染，观感破败。
本插件在 `llm/stream` 这一层逐字符识别，把标签内文本改投 `reasoning-delta`。

## 两类流量怎么区分

| 类 | 特征 | 处理 |
|---|---|---|
| A（干净） | 思考走独立 `reasoning-delta`，`content` 无标签 | **字节级原样透传**，零缓冲 |
| B（脏） | 思考混在 `text-delta` 里、带字面标签 | 剥标签 → 转 `reasoning-delta`，正文合并 |

判类按 `provider/model`：`overrides` → 本地缓存（7 天）→ 首轮 probe（行为上照样按白名单剥离，
A 类因为不命中白名单而天然不变）。

## 识别面（v1.1 扩展）

**静态词表**

| 族 | 起始 | 结束 |
|---|---|---|
| XML / 尖括号 | `think` `thinking` `thought` `thoughts` `reasoning` `reasoning_content` `analysis` `summary` `reflection` `consideration` `deliberation` `plan` `planning` `draft` `scratchpad` `internal_monologue` `chain_of_thought` `cot` `rationale` `explanation` `brainstorm` `notes` `workings` `self_reflection` `metacognition` `hidden_notes` `inner`（允许属性） | 对应 `</name>` |
| 特殊 token | `<\|think\|>` `<\|thinking\|>` `<\|reasoning\|>` `<\|reasoning_content\|>` `<\|analysis\|>` `<\|summary\|>` `<\|reflection\|>` `<\|plan\|>` | `<\|/name\|>` |
| 方括号 | `[think]` `[reasoning]` `[summary]` `[analysis]` `[reflection]` `[plan]` `[draft]` `[思考]` `[思维]` `[摘要]` `[推理]` `[分析]` `[反思]` `[草稿]` `[计划]` `[推演]` `[思路]` | `[/name]` |
| 中文全角 | `【思考】` `【思维】` `【摘要】` `【推理】` `【分析】` `【反思】` `【草稿】` `【计划】` `【推演】` `【思路】` `【论证】` `【自省】` `【内心独白】` | 无闭合 → 到文末 |
| 行首冒号 | `think:` `thinking:` `summary:` `reasoning:` `analysis:` `reflection:` `plan:` `draft:` `思考：` `摘要：` `推理：` `分析：` `反思：` `草稿：` `计划：` `推演：` `思路：` | 到空行或文末 |

**动态词根识别（重点）**

不依赖白名单：任何 `<name>` / `</name>`，只要 `name` 命中思考词根就会被识别。

```
词根：think thought reason analys summar reflect deliberat consider plan draft
      scratchpad rationale monologue cognition
      思考 思维 推理 分析 摘要 反思 草稿 计划 推演 思路 论证 自省 内省 独白
```

因此 `<chain_of_thought>`、`<internal_monologue>`、`<deliberation>`、`<reasoning_content>` 这类
没被显式列出的字段名也能自动工作；而 `<div>`、`<p>`、`<code>` 等普通 HTML 因为不命中词根，
**不会被吞**（有 T14 守着）。

`extraPatterns` 仍可追加自定正则，覆盖词根判不了的自造标签。

## 安装

```powershell
$profile = "$env:USERPROFILE\.dsh\profiles\desktop"
cmd /c mklink /J "$profile\node_modules\think-strip" "F:\study\think-strip"

# cordis.patch.yml 末尾追加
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
```

改的是 Node 侧，**需要重启宿主一次**（刷新页面不够）。

## 配置

| 键 | 默认 | 说明 |
|---|---|---|
| `enabled` | `true` | 总开关 |
| `maxTagHoldChars` | `64` | 残留缓冲上限；超出即按普通文本放行 |
| `probeChars` | `512` | probe 观察窗口 |
| `cacheTtlMs` | `604800000` | 判类缓存 TTL |
| `stripInCodeFence` | `false` | 代码围栏内是否也剥离（默认不） |
| `dropThinkingInsteadOfMove` | `false` | `true` 直接丢弃思考 |
| `requestWrap` | `false` | 预留，当前版本不改写请求 |
| `overrides` | `{}` | `{"provider/model": "A" \| "B"}` |
| `extraPatterns` | `[]` | 追加起始标签正则 |

## 验证

```powershell
cd F:\study\think-strip
node --test test\strip.test.mjs test\dynamic.test.mjs test\apply.test.mjs
```

当前：**22 / 22 通过**

| 组 | 覆盖 |
|---|---|
| strip（T1–T10） | A 类零改动、整块改写、跨 chunk 切断、拆块、围栏、工具参数、上游异常、只起始、只结束、故障 fail-open |
| dynamic（T11–T18） | `reasoning_content`、`chain_of_thought`、`internal_monologue`、HTML 不误伤、`【反思】`、`[摘要]`、行首 `thinking:` 到空行、动态标签跨 chunk |
| apply | `llm/stream` 注册、`(options,next)` waterfall、A 类逐 chunk 透传、开关关闭零改动 |

真实环境（重启后）：

```powershell
Invoke-WebRequest "http://127.0.0.1:59452/api/think-strip/stats" -UseBasicParsing | % Content
```

再选一个会把思考写进正文的中转模型问一句，正文里不应再出现 `think` / `summary` 字面标签；
换一个 reasoning 通道正常的模型，输出应与装插件前完全一致。

## 已知限制

- 只处理流式 `llm/stream`，不处理非流式路径。
- 词根识别是白名单式语义判定：名字里含 `think/reason/plan/…` 的**普通**标签（例如
  `<plan-based-approach>`）会被当作思考；用 `overrides` 把该模型排除即可。
- 同一块内「正文 → 思考 → 正文」会拆出额外 block 与 index（DSH 装配器可接受的正常形态）。
- 判类是 per `provider/model`，不按单次请求自适应。

## 兼容性

- 实测基线：dsh `0.2.2-rc.5`（Windows / desktop profile），Node 24。
- 依赖公开面：`llm/stream` waterfall、`StreamChunk` / `ContentBlock` 类型、`ctx.logger`、`webServer`。
- 未测：POSIX、非流式、`llm/complete`。

## License

MIT · Copyright (c) 2026 最中幻想（WeChat: andyloveanny）