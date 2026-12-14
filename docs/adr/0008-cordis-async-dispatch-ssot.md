# ADR-0008 主会话 Cordis 收口与异步移交的宿主真源

- 状态：已落地（2026-12-10 按代码核对）
- 关系：修订 [ADR-0005](0005-persistent-background-task-ledger.md) 里把「正文 `[ASYNC]` + 宿主观察」一起当成**初次**移交证明的段落（§4.1）。续作接受条件（ADR-0005 §6.2 第 4 条、§10 第 9 条）没有被本决策删掉。不替代 [ADR-0006](0006-ledger-v2-outbox-correlation-compaction.md) 的账本与 Outbox。
- 实现：`mcp/mcp-subagent-guard.mjs`、`mcp/profile.cordis.yml`、`src/control-tags.ts`、`src/agent.ts`、`src/session.ts`、`src/session/turn-router.ts`、`src/background-task-bus.ts`、`src/subagent-continuation.ts`、`src/persona.ts`

> 注（2026-12-10）：文首「关系」行中续作接受条件仍有效、以及 §2.3 末段、§2.3 表格前三行与 §2.4 的表述，已被 [ADR-0010](0010-remove-async-text-protocol.md) 取代；§2.1、§2.2 与 §3 的 effort 句不变。

## 1 背景

语音主会话曾经同时做两件会打架的事：自己看见外部 `mcp__*` 工具，又被守卫拒绝；后台跑完之后，主模型再用自由文本写结论，夹杂寒暄和免责。异步「已经派出去了」则靠模型正文里的一行 `[ASYNC]`，三处各写一套剥离。

dsh 的 Cordis 插件可以在 `agent/created` 时改工具可见性并注册工具。宿主事件（`subagent/catalog`、`job/registered`、配对成功的 `send_message`）已经能列出本轮真实派发的目标。绑定应该跟这些事件走，而不是跟模型有没有把标记写对。

## 2 决策

### 2.1 根会话隐藏外部 MCP，子代理保留工具面

`mcp-subagent-guard.mjs` 只认 `session.header` 上的子代理标记。`delegationDepth` 缺失或非法时按主对话处理。

根会话（`delegationDepth === 0`）：

- 对非白名单外部 `mcp__*` 调用 `tools.restrict({ deny })`。白名单是 `camera`、`session`、`memory`、`sessions`。
- `tools/change` 时按当前工具表重算 deny。新限制挂上之后才释放旧的。
- 动态 system prompt context 列出「这些服务在，但要经 subagent」，不把目录写进静态前缀。
- 只给根会话注册 `voice_report`。

子代理不注册 `voice_report`、不 restrict。`profile.cordis.yml` 的 `tool-subagent` 使用单一 `spawn` / 工具名 `subagent`，`agentOptions.reasoningEffort` 为 `max`（2026-12-10 用户决定）。独立人设不写在该 YAML 块里：`SUBAGENT_PERSONA` 在插件里，只对 `isSeeded !== true` 的独立 spawn 用 `deployment:persona-prefix` 盖住主会话人设，并把 `deployment:persona-suffix` 置空。`subagent_fork` 不改这段，以免拆掉共享前缀缓存。

### 2.2 `voice_report` 是汇报的权威正文

工具参数：`items`（非空字符串数组）、可选 `emotion`（与插件内八个情绪字面量一致）、可选 `canonical_user`、可选 `needs_confirm`。`execute` 校验后调用 `exec.concludeTurn()`，并用 `presentationMeta` 写出 `kind: 'voice_report'`。

> 注（U4 + `c5b6c01` 修订）：`parameters.required` 现为 `[]`，不再强制 `items`。汇报后台结果优先使用 `entries: [{ speech, source_ids? }]`：`source_ids` 直接照抄完成通知首行 `Background subagent <UUID> finished` 或派发返回的真实 ID，严禁编造；旧版 `items` 仍兼容。工具结果经 `reportItems` 原样透传至 `TurnRouter`。

`TurnRouter` 只消费本轮登记过的 `voice_report` 调用。`tool/result` 有 `meta` 时必须 `kind === 'voice_report'`，非法则拒绝，不退回自由文本。缺省 `meta` 才解析同一 `callId` 的 JSON。通过后 `speech` 由 `items` 按行拼接，并置 `foregroundStructuredReport`，避免后续空白或纯 `[ASYNC]` 把这份正文冲掉。

没调用该工具的短回复仍可以是普通文本。`NO_OP_META_REMARK` 与 `isRedundantSpontaneousRecap` 已不在 `src/session/turn-router.ts`。

### 2.3 初次移交以宿主目标为准

`TurnRouter.readAsyncDispatches` 的顺序：

1. 本轮配对成功的 `send_message`（有结果、非错误、`accepted !== false`）。call/result 目标冲突则整轮返回空数组。若同时还有 `job/registered`，也返回空数组。
2. 否则用本轮 `subagent/catalog` 的 child。与 job 混在一起则返回空数组。
3. 否则用本轮 `job/registered`。

`DshSession.ask` 把这份列表放进返回值的 `asyncDispatches`。只有恰好一条时才同时填 `asyncTargetId` / `asyncChildId` / `asyncKind`。空正文但列表非空不算失败。

`VoiceAgent.reply` 认定「宿主已经看见目标」只看 `asyncTargetId`、`asyncChildId`、`asyncDispatches`。模型正文里的 `[ASYNC]` 不是绑定证据。

| 本轮形态 | 行为 |
|:--|:--|
| 正文是纯 `[ASYNC]`（可带情绪头或 `[原意: …]`），无工具回执、无宿主目标、未放手 | 用纠正提示再 `ask` 一次 |
| 纠正后仍是无工具、无目标的裸标记 | 返回空 `speech` 且 `asyncDispatched: true`，不附带目标 |
| 正文是纯 `[ASYNC]`，但已有宿主目标或工具回执 | `asyncDispatched: true`，并原样带上观察到的目标 |
| 有宿主目标，剥掉控制头后没有可朗读正文 | 同样视为异步移交，不因「没有可朗读的内容」抛错 |
| 合法任务结果信封 | 按同步结果处理，即使正文里出现 `[ASYNC]` |

`[原意: …]` 与情绪头的剥法只有 `src/control-tags.ts` 这一份。`src/control-tags.ts` 已无 `isAsyncDispatchTag`，遗留 `[ASYNC]` / `【ASYNC】` / `［ASYNC］` 的清洗统一收口在 `src/emotion.ts` 的 `cleanForSpeech`（[ADR-0010](0010-remove-async-text-protocol.md) §2.4）。

`BackgroundTaskBus` 归一化目标时优先用 `asyncDispatches` 里 `targetId` 非空且 `kind` 合法的项。列表缺失或没有任何合法项时，才回退旧的单目标字段。两条都没有则拒绝收养，理由是缺少宿主目标证据。扇出（两个及以上目标）时，兄弟任务的 `query` 优先用该目标的 `label`。

人设仍要求派发后只输出 `[ASYNC]`（`profile.cordis.yml` 与 `LIVE_BACKEND_TASK_DIRECTIVE`）。这是让模型结束本轮的指令，不是绑定算法。

> 注（2026-12-10）：本段「人设仍要求派发后只输出 `[ASYNC]`」与 §2.3 表格前三行已被 [ADR-0010](0010-remove-async-text-protocol.md) 取代：派发后直接结束本轮，不再输出正文。

### 2.4 续作仍要标记加结构化回执

`SubagentContinuationAdapter` 在预期主会话、租约和 `send_message` 成功投递之外，还要求 `askContinuation` 的正文通过 `isAsyncDispatchTag`。缺标记则 `rejected`。续作提示原文仍写「主会话本轮只返回 [ASYNC]」。这条与 §2.3 的初次移交不是同一条判据。

> 注（2026-12-10）：本节（§2.4）已被 [ADR-0010](0010-remove-async-text-protocol.md) 取代：续作接受只看结构化投递回执，正文不再要求任何标记。

## 3 不选的做法

| 方案 | 为什么不选 |
|:--|:--|
| 删掉人设里的 `[ASYNC]`，只留宿主事件 | 模型仍需要一个明确的「本轮结束、不要复述」信号。绑定不读这个信号 |
| 裸 `[ASYNC]` 直接当成移交成功并编一个 child | 没有目标就不能 `bindHandoff`。纠正一次后仍没有，就静默结束 |
| 把子代理人设写进 `tool-subagent.persona` | 现配置写明该字段会被宿主拒绝；人设改由插件按 scope 遮蔽 |
| 子代理 `reasoningEffort: low` | 现配置为 `max`（2026-12-10 用户决定）。注释保留历史顾虑：`low` 会拖成长思考并质疑专用 MCP 结果 |
| 续作也改成「只看 asyncDispatches、不看正文标记」 | 现行续作代码没有这样做。本决策不把它写成已经改完 |

## 4 后果

- 主会话的外部 MCP 从可见工具表里拿掉，子代理仍看得到。白名单四项含 `memory` 与 `sessions`，主会话可以调用对应的本机记忆 / 会话工具；其余外部工具走 subagent。
- 汇报轮若成功调用 `voice_report`，播报正文以 `items` 为准。
- 初次移交能不能绑定，看 `readAsyncDispatches` 的结果。ADR-0005 §4.1 关于「只有 `[ASYNC]` 也可走旧兼容路径」不再适用。
- 续作仍会因为正文不是 `[ASYNC]` 而被拒绝，即使 `send_message` 已经成功。调用续作的人必须同时满足 ADR-0005 留下的那条和本决策的宿主回执。
- 控制标签的正则只维护 `control-tags.ts`。新增一种括号写法要改这一处，并让 agent、总线、续作一起跟着它。

> 注（2026-12-10）：以上两条中依赖正文 `[ASYNC]` 的结论已被 [ADR-0010](0010-remove-async-text-protocol.md) 取代；控制标签的单一真源仍是 `src/control-tags.ts`，但只剩情绪头与 `[原意]`。
