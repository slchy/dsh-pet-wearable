# ADR-0007 三平面解耦：qwen3.8-flash 统一任务控制面

- 状态：已落地（2026-12-10 按代码核对）
- 关系：修订 [ADR-0004](0004-flattened-pipelines.md) §2.3 里「整句取消词 / 暂停词」作为 Pure Live **唯一**控制入口的写法。路由器未注入时，那条本地同步回退仍在。不改 [ADR-0003](0003-deterministic-kernel.md) 的因果、播放与结算尺子，也不改 [ADR-0006](0006-ledger-v2-outbox-correlation-compaction.md) 的执行 / 投递分离。
- 实现：`src/task-control-router.ts`、`src/runtime/pipeline-assembly.ts`、`src/pipelines/live-orchestrator.ts`、`src/omni/socket.ts`、`src/omni/shadow.ts`、`src/app/announce-scheduler.ts`、`src/semantic-endpoint.ts`。`src/selective-cancel.ts` 与 `src/priority-promote.ts` 仍被编排器引用，只在路由器为 `null` 时走热路径。

## 1 背景

Pure Live 的前台仍是一副 omni 嗓子（ADR-0004）。用户对**已经在跑或待播的任务**说「别查了 / 先别念 / 先报那条 / 查到哪了」，曾经靠 `isCancelRequest`、`isPauseRequest` 和选择性取消、提优两套正则。口语同音和混合句（停旧的同时提出新请求）会让词表和 2-gram 各判各的。

执行面仍是 dsh 与子代理，呈现面仍是 omni。缺的是中间一层：只在有任务或播报可管时，把一句转写判成结构化控制，再由本地状态机执行。判停用的轻量文本模型与这层不是同一条调用，但默认模型名已经同为 `qwen3.8-flash`。

## 2 决策

### 2.1 三个平面，控制面可整段关掉

| 平面 | 谁 | 不做什么 |
|:--|:--|:--|
| 呈现 | omni realtime，仍是对用户出声的那一副嗓子 | 不因本决策再加第二个工具；已有的 `cancel_background_task` 在路由器启用时不再拥有取消权 |
| 控制 | `TaskControlRouter` | 不写账本、不取消、不播报。解析失败的唯一安全落点是 `{ kind: 'none' }` 或 `ambiguous` |
| 执行 | dsh 与后台任务账本 / Outbox | 不自己决定这句是不是「别查了」 |

`assemble` 路径里，显式传入的 `taskControlRouter` 优先（`null` 表示关闭）。没传入时 `autoTaskControlRouter`：

- `TASK_CONTROL_ROUTER=0` → `null`
- 否则密钥取 `TASK_CONTROL_API_KEY`，空则回退 `DASHSCOPE_API_KEY`；两边都空 → `null`
- 模型取 `TASK_CONTROL_MODEL`，空则 `DEFAULT_TASK_CONTROL_MODEL`（`qwen3.8-flash`）
- `TASK_CONTROL_BASE_URL` 非空才覆盖默认端点 `https://dashscope.aliyuncs.com/compatible-mode/v1`

`null` 时 `LiveOrchestrator.reply` / `respond` 继续用既有本地同步判据（含 `isCancelRequest`）。离线单测不触网。

### 2.2 只在有控制上下文时调用模型

`resolve` 对空白整句直接 `{ kind: 'none' }`。候选、可暂停/可续播公告、正在播报三者都没有时，路由器自己也不发请求。编排器另外把 `inner.hasActiveBackgroundWork()` 为真算进「有上下文」，因此「快照候选为空」不等于「本轮零调用」。

有上下文时，`prefetch(text)` 在 ASR 定稿钩子上按 `(trim 后的文本, snapshot.version)` 起一条在途 `resolve`。文本或版本变了就中止上一条。这个方法**固定返回 `false`**，不触发外部 TTS 预热。`respond` 命中同一键就复用该 Promise，否则取消旧投机再判一次。

快照里的候选是 1-based 短编号，按创建时间再按出现顺序排序。静默任务（投影 `memory_silent` / `delivered === 'silent'`，或账本 `silent` / `source === 'memory_silent'`）不进候选。共享 N:1 合批公告不把首个 `taskId` 伪装成可单条取消的 `pending_announce`。发给模型的 user 文本只有编号、状态和截断后的 query，不放 `taskId`。

### 2.3 模型输出不可信，本地再验一次

请求体：`temperature: 0`、`max_tokens: 160`、`enable_thinking: false`、`response_format: { type: 'json_object' }`。默认超时 `DEFAULT_TIMEOUT_MS = 2500`。另有一只 `timeoutMs + 50` 的硬超时，以及调用方 `AbortSignal`。HTTP 失败、超时、JSON 损坏、空正文都返回 `{ kind: 'none' }`，不向热路径抛异常。

系统提示要求 JSON **先写 `reason`（不超过 25 字），再写 `intent`**。`reason` 只约束模型先对照编号说明指代；`parseTaskControlModelOutput` 不读取、不保存该字段。

`intent` 九种：`none`、`cancel_all`、`cancel_subset`、`promote_priority`、`pause`、`resume`、`status_inquiry`、`ambiguous_cancel`、`ambiguous_promote`。编号必须是落在候选范围内的整数；`cancel_subset` 有一项非法则整次变成 `ambiguous(cancel)`，`promote_priority` 不是恰好一个合法编号则变成 `ambiguous(promote)`。不执行「跳过坏项、留下好项」。

编排器在 `await` 之后用**最新**快照再验一遍：静默任务、快照外任务、attempt 令牌已变，都降级为 `ambiguous` 或 `none`，零取消、零提优。`resume` 仅在仍有可续播/待播时保留；`status_inquiry` 仅在仍有进度任务时保留。`remaining_request` 非空时先做控制副作用，再把剩余原话交回本轮常规路由。

路由器非 `null` 时，omni 的 `cancel_task` 事件不执行取消，只把 `reason: 'control_plane_owned'` 的拒收回给那个 `callId`。

### 2.4 同批收口的车道行为

这两条不在 `task-control-router.ts` 里，但是现行热路径的一部分：

- **过期 `call_id` 不判死车道。** `OmniSocket.observeProtocolError` 看到 `Unknown function call id`（以及 `before response.created`）返回 `ignore`，不增加 `protocolErrors`。其它协议错误仍累加，满 2 次把 `disposition` 标成 `broken`。
- **死通道不切外部 TTS。** `isLaneAvailable()` 在 `serve=off`，或状态不是 `ready` / `busy` / `connecting` 时为 false。`speakBackgroundReport` 在车道为空或 `isLaneAvailable() === false` 时返回 `'fallback'`。`VOICE_PIPELINE=live` 把 `allowTtsFallback: false` 交给调度器：回落只 `emitAnnounceText`，日志写明不降级朗读，并把该次记成 `interrupted` / `substantial`，剩余正文留在 Outbox。

语义判停 `semanticEndpoint` 的默认模型同样是 `qwen3.8-flash`，`enable_thinking: false`，默认超时是该文件自己的 `400` ms，与任务控制的 `2500` ms 不是同一个旋钮。

## 3 不选的做法

| 方案 | 为什么不选 |
|:--|:--|
| 给 omni 再加一个控制工具，让它自己取消 | 呈现面继续只负责听和说。取消权在路由器启用后归控制面 |
| 相信模型返回的 `taskId` 或越界编号 | 编号越界整次降级。UUID 不进提示 |
| 超时后沿用正则猜一次 | 失败是 `none`，避免静默取消没点名的任务 |
| 路由器关闭时删掉 `isCancelRequest` | 无 key 与 `TASK_CONTROL_ROUTER=0` 仍要有一条不触网的判据 |

## 4 后果

- 有 DashScope 密钥且未显式关闭时，Pure Live 的任务控制多一次最多约 2500 ms 的文本模型调用；没有控制上下文时这条调用不发生。投机只在 `prefetch` 与本轮文本、快照版本都没变时重叠进判停窗。
- ADR-0004 §2.3 的整句取消 / 暂停词不再是启用路由器后的前台控制定义。插话仍不自动取消后台任务；显式取消要先被控制面判成 `cancel_all` 或 `cancel_subset`，或在路由器缺失时命中原来的 `isCancelRequest`。
- `reason` 不进 `TaskControlDecision`，日志与账本不能事后复盘模型的指代理由。
- 协议错误计数仍然只增不减。`Unknown function call id` 不再把车道推向 `broken`；其它错误满两次仍会。车道已断时播报变成文字，不另开一条 TTS。
