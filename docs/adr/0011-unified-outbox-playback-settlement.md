# ADR-0011 统一 Outbox 投递与播放结算：自然语言不再推进投递状态

- 状态：已落地（U1、U2、U3、U4 已落地；U4 落地 `63f1779`，S1/S2/S3 修复 `c5b6c01`；设备级播放游标仍为后续独立切片）
- 关系：延续并贯彻 [ADR-0006](0006-ledger-v2-outbox-correlation-compaction.md) 的执行与投递分离；修订 [ADR-0010](0010-remove-async-text-protocol.md) 中 K6 关于混合轮重复播报、后续走向 Neon C1 片 2–4 的路线；正式暂停 / 替代 Neon C1 片 2–4 的前台认领状态机方案（`pendingForegroundClaims`、`claimToken`、`hold/confirm/release`、2-gram 逐目标认领、合批句级拆分去重）。[ADR-0009](0009-dual-context-resume.md) §2.4 的「前台 2-gram 覆盖剩余正文」只保留为历史描述，其核销语义由本文 §6 停用；ADR-0009 的续播双上下文（`spokenText` / `remainingText`）不变。
- 实现（U1）：`src/engine-contract.ts`、`src/kernel.ts`、`src/kernel-runtime.ts`、`src/turn-runner.ts`、`src/engines/live-voice-engine.ts`、`src/engines/cascade-voice-engine.ts`、`src/pipelines/cascade-agent.ts`、`src/providers.ts`、`src/app/dialog.ts`、`src/announcement-outbox.ts`、`src/pipelines/live-session-store.ts`、`src/pipelines/live-orchestrator.ts`；契约测试 `tests/slice-u1-playback-settlement-and-no-text-writeoff.test.ts`。
- 实现（U2）：`src/playback-delivery-binder.ts`（无状态机共享薄模块）、`src/pipelines/live-orchestrator.ts`、`src/pipelines/cascade-ledger-bridge.ts`、`src/session.ts`、`src/session/types.ts`、`src/pipelines/live-session-store.ts`（删除孤儿 `mark_source_covered` effect）、`src/providers.ts`（U2 暂留 `@deprecated` 字段，U3 已删除）；契约测试 `tests/slice-u2-unified-foreground-outbox-binding.test.ts`。
- 实现（U3）：`packages/dsh-voice-web/src/in-process-agent.ts`、`src/providers.ts`；契约测试 `packages/dsh-voice-web/tests/slice-u3-web-multitarget-alignment.test.ts`。
- 实现（U4）：`src/background-task-bus.ts`（按结构化条目逐项入队与零漏播兜底）、`src/playback-delivery-binder.ts`（多条连续音频保守结算）、`src/pipelines/live-orchestrator.ts` / `src/pipelines/cascade-ledger-bridge.ts`（前台 Path A 结构化绑定）、`src/app/announce-scheduler.ts` / `src/voice/connection.ts`（`resumeFront` 续播）；宿主校验与透传在 `mcp/mcp-subagent-guard.mjs`、`src/session/turn-router.ts`、`src/session.ts`、`src/providers.ts`；契约测试 `tests/slice-u4-structured-voice-report-and-playback-batching.test.ts`。落地 `63f1779`，后续 S1/S2/S3 修复 `c5b6c01`。
- U2 事实：根管线已拔除 `asyncConsumedInTurn` 静默裁决 —— `DshSession.ask` 不再产出该字段，`LiveOrchestrator` 与 `CascadeLedgerBridge` 不再据此置 `silent: true`；`src/providers.ts` 的 `AgentReplyView.asyncConsumedInTurn` 当时仅作 `@deprecated` 兼容字段保留，U3 已将其与 Web 侧同步彻底删除。前台显式绑定公告经 `PlaybackDeliveryBinder` 接入 `reconcileTurnOutcome` 的 U1 播放结算，并在当前连接投影给 `AnnounceScheduler` 空窗补播；孤儿 `mark_source_covered` effect 与 `coverSources` 解释器已删除（Outbox 的 `markSourceCovered` / `coveredRefs` 接口保留；U4 实际走 `PlaybackDeliveryBinder` + `recordAttempt`，该接口至今无生产调用方）。
- U3 事实：Web `InProcessDshAgent.toView()` / `TurnState.legalAsyncTargets()` 已按**首次出现顺序**输出完整、去重的 `asyncDispatches`（含 `childId` / `parentSessionId` / `label`），并保留既有单目标兼容字段（`asyncTargetId` / `asyncKind` / `asyncChildId` / `asyncParentSessionId`），根治原 C1-03 的多目标丢失；混合轮（A 本轮终局、B 仍在运行）也同时输出两个目标，不再被压成单目标。`asyncConsumedInTurn` 已从仓根 `src/providers.ts` 与 Web `in-process-agent.ts` **彻底下线**（Web 的 `consumedInTurn` / `allLegalTargetsConsumedInTurn` 一并删除），任何视图都不再产出该键。
- U4 事实：`voice_report` 的结构化 `entries` 由宿主校验后才转成 `reportItems[].targetIds`（模型自报的 `taskId` / `attemptId` 与未登记目标一律剥离）；总线按条目拆分入 Outbox（见 §4.6），前台 Path A 复用已有 `pending` 或按 Phase A 入队后绑定当前票据，多条连续音频未播完时逐条保守按 `early` 结算，续播条目以 `resumeFront: true` 排回普通待播之前。设备级播放游标仍是后续独立硬件 / 协议切片。

## 1 核心不变量

> **投递状态只能由具有明确投递身份的播放结算事件，或者明确的用户控制事件推进。自然语言内容不得直接改变投递状态。**

这句话有三个可检查的部分：

| 部分 | 允许什么 | 禁止什么 |
|---|---|---|
| **明确投递身份** | 带本轮票据的 `PlaybackSettlement`；结算落到哪条 `announceId` 必须由播放前的结构化绑定或明确的来源关系给出 | 从助手正文、报告正文、ASR 转写或 omni 复述里反推「这条大概是在说哪个任务」 |
| **播放结算事件** | `Kernel` 产出、`TurnRunner` 喂入、`DialogRuntime` 完整转交的 `heardMs` / `totalAudioMs` / `truncated` / `generationComplete` / `inject` | 用前端文本相似度、2-gram 覆盖率、逐字相等或「听起来像」代替播放事实 |
| **明确的用户控制事件** | 显式取消、暂停、续播、清空，分别映射到 `dismissed` / `partially_delivered` / `resumed`（注：调度队满时的 `queue_overflow` 属系统容量淘汰保护，非用户控制，也不由自然语言触发） | 把普通对话里的复述、附和、追问或「刚才那个结果是什么」当成投递结算 |

自然语言内容既不能把 `pending` 改成 `delivered`，也不能把 `pending` 改成 `partially_delivered`，更不能把任务投影的 `delivered` 从 `pending` 改成 `spoken`。一句话是否被用户听见，只由播放事实回答。

## 2 背景

### 2.1 两条纯文本永久核销入口

U1 之前，前台只要「说到」某条后台结论，系统就可能认为它已经播过，并永久核销 Outbox。实际有两条入口：

1. `src/pipelines/live-session-store.ts` 的 `applyRecorded`：处理 `turn.recorded` 时调用 `markForegroundCoveredTasks`，用 `foregroundCoveredReport` / `foregroundCoveredRemaining` 做归一化 2-gram 覆盖判定，命中后产出 `mark_source_covered` 意图，并把任务从 `pending` 结算成 `spoken`。
2. `src/pipelines/live-orchestrator.ts` 的 `coverPendingUnkeyedAnnouncements`：在 `remember()` 里再次按前台文本匹配 Outbox，覆盖 0 源公告与带 `sourceRefs` 的续播尾段，写入 `covered_foreground`。

这两条路径都不是播放事实。它们把「文本相似」当成「用户已经听见」，而文本相似在语义上恰好最容易在否定、数字、实体和结果状态上出错：

| 待播事实 | 前台复述 | 2-gram 看到的重合 | 实际语义 |
|---|---|---|---|
| 明天北京的航班没有取消 | 明天北京的航班已经取消 | 很高 | 相反 |
| 明天上海最高气温是二十六度 | 明天上海最高气温是十六度 | 很高 | 数字不同 |
| 甲订单已成功办理退款 | 乙订单已成功办理退款 | 很高 | 订单不同 |
| 你这笔转账没有成功 | 你这笔转账已经成功 | 很高 | 结果相反 |

即使前台把待播报告 100% 逐字复述，也只能证明「说过相似的话」，不能证明「这条 Outbox 已经被播放结算」。自然语言不是投递收据。

### 2.2 结算事实不完整

U1 之前，`DialogRuntime` 调 `reconcileTurnOutcome` 时只传 `{ ticket, truncated, endedAtMs }`，丢掉 `inject`、`heardMs`、`totalAudioMs`；内核也没有「上游正文与音频是否完整生成」的信号。`turnEnded` 对正常、失败、打断无条件触发；`bargeInTransition` 冻结的 `totalAudioMs` 只是「截至打断已经下发的 `sentMediaMs`」。结果是流式生成到一半被切断时，`1000ms / 1000ms` 会被误算成「听全了」。

`TRUNCATED_EPSILON_MS = 300` 又让普通对话把 `160ms` 音频只播 `10ms` 判成 `truncated: false`。这个容差对「要不要把答案回注到下一轮」是合理的，对「这条后台播报是否已经永久投递」则是灾难：它会把 `10/160` 当成播完。

### 2.3 Neon C1 片 2–4 没有解决身份问题

Neon C1 片 2–4 计划用 `pendingForegroundClaims`、`claimToken`、`hold/confirm/release`、2-gram 逐目标认领与合批句级拆分，给前台播放补一套认领状态机。但它仍然要先回答「前台这句话对应哪条公告」，而这个问题在文本层面没有可靠答案；继续加状态只会把猜测藏得更深，并制造第二套投递真相。

U1 的选择是反过来：先把纯文本核销全部拆掉，再用带票据、带 `generationComplete` 的播放结算作为唯一业务投递判据。C1.1（`d8c4944`）已合入的持久标记继续保留，但冻结为回放兼容；片 2–4 正式暂停并放弃。

## 3 三权边界

```mermaid
flowchart TD
  A["后台任务执行"] --> B["Task Ledger（执行事实）"]
  B -->|"结果就绪 / 2500ms 兜底"| C["Announcement Outbox（投递事实）"]
  C --> D{"播放入口"}
  D -->|"显式来源绑定（U2 已接入）"| E["前台播放（绑定 ticket + announceId）"]
  D -->|"空窗调度"| F["AnnounceScheduler 空窗播放"]
  E -->|"U1 播放结算 + U2 显式绑定"| G["Kernel + TurnRunner（PlaybackSettlement + generationComplete）"]
  F -->|"既有无票据 recordAttempt（U1/U2 现状）"| C
  G -->|"Outbox.recordAttempt(announceId, outcome)"| C
```

| 问题 | 唯一权威真源 | 只负责 | 不负责 |
|---|---|---|---|
| 任务做完了没有？结果是什么？ | **Task Ledger**（`FileBackgroundTaskLedgerV2`） | attempt 生命周期、结果、失败原因、防重入队；`speechEnqueued` 只表示「结果已进入投递系统」 | 用户听没听到、播到哪、是否该再播 |
| 还有什么需要告诉用户？播完没有？ | **Announcement Outbox**（`AnnouncementOutbox`） | 唯一投递状态机：`pending` / `partially_delivered` / `delivered` / `dismissed`；`announceId`、`sourceRefs`、`coveredRefs`、attempts | 任务执行态、自然语言匹配、从正文猜来源 |
| 刚才播了多少？生成完了吗？被打断了吗？ | **Kernel + TurnRunner** | 票据、媒体时间、`PlaybackSettlement`、`generationComplete`、`inject` / `truncated` 的普通对话语义 | 写 Outbox、写任务投递态、决定哪条公告该被结算 |

三条硬边界：

1. **账本不携带投递字段。** `PersistedAttemptV2` 只有执行事实；`speechEnqueued` 是入队防重标记，不是「已听」标记。
2. **Outbox 不接受文本作为写入口。** `recordAttempt` 只接受播放结算映射出的 `DeliveryAttemptOutcome` 或显式用户控制结果；`markSourceCovered` 只接受显式结构化来源（U1 起无生产调用方，U2 起对应 effect 与 `coverSources` 解释器已删除）。U4 实际通过 `PlaybackDeliveryBinder` + `recordAttempt` 闭环，`markSourceCovered` / `coveredRefs` 目前仅保留接口与单元测试、无生产调用方。
3. **内核不依赖 `announceId`。** 它只产出带票据的结算事实；把结算落到哪条公告是编排层按显式绑定执行的，不是内核从文本里找的。

## 4 结算事实链（U1 播放结算 + U2 显式绑定）

### 4.1 `PlaybackSettlement`

`src/engine-contract.ts` 新增：

```ts
export interface PlaybackSettlement {
  readonly ticket: { readonly no: TurnNo; readonly gen: TurnGen };
  readonly inject: SettlementInject;
  readonly heardMs: number;
  readonly totalAudioMs: number;
  readonly truncated: boolean;
  readonly generationComplete: boolean;
  readonly endedAtMs: number;
}
```

`TurnOutcomeReconciliation`（`src/providers.ts`）接收同一组事实；`PlaybackSettlement` 在结构上可直接赋给它。`DialogRuntime` 调 `reconcileTurnOutcome` 时必须完整传七个字段，不得只留 `{ ticket, truncated, endedAtMs }`；同票 `${no}:${gen}` 只 reconcile 一次的既定语义不变。

`EngineEvent` 的 `done` 增加可选 `audioComplete?: boolean`。它是 fail-closed 的：只有引擎明确确认正文与音频完整生成、未被取消、且确实产出过非零音频字节时才写 `true`；缺失、`false`、中止、车道取消、零字节都不得写 `true`。

### 4.2 `generationComplete` 如何进入内核

- `PlaybackRegion` 增加 `generationComplete: boolean`；`EMPTY_PLAYBACK` 为 `false`；`startTurn` 新建播放区、`bargeInTransition` 清区、`turnEnded` 结算清区后都重置为 `false`。
- `KernelEvent` 增加 `{ type: 'audioComplete'; ticket: TurnTicket }`，归入 `PlaybackKernelEvent`，**不进** `PHASE_EVENTS`，不改变 `dialog.phase`。
- 只有当前播放区票据非空、且 `isStaleTicket` 为假时才置 `true`；过期票或空播放区是纯空操作（状态不变、零 effects）。
- `settle()` 把当前 `playback.generationComplete` 写进 `settleTurn.generationComplete` 与 `ledger.lastSettled.generationComplete`；`turnEnded` 幂等重述 `lastSettled` 时原样透传；迟到且 `!ownsPlayback` 的 `turnEnded` 构造临时空播放区，`generationComplete` 必为 `false`。
- `bargeIn` 在 `audioComplete` 到达之前发生时，当场结算出的 `generationComplete` 必为 `false`，即使此刻 `heardMs === totalAudioMs`；在 `audioComplete` 之后发生时才为 `true`。

`TurnRunner` 收到 `done` 时，仅当 `audioComplete === true` 且本轮未死（`!isTurnDead(ticket)`）、未中止（`!turnAbort.signal.aborted`）才喂 `audioComplete`。各引擎的判定：

| 引擎 | 写 `audioComplete: true` 的条件 |
|---|---|
| `LiveVoiceEngine` / `streamLiveAnswer` | `!signal.aborted && answer.wasCancelled?.() !== true && spokenBytes > 0` |
| `LiveOrchestrator.speakViaOmni` | `!signal.aborted && spokenBytes > 0 && answer.wasCancelled?.() !== true`；基于它的 `done`（含 `fallbackDsh`）只在为 `true` 时透传 |
| `CascadeVoiceEngine` / `CascadeAgent` | 文本与 TTS 音频循环均无异常自然结束、未被 `signal.aborted` 中断、且实际产出过非零音频字节 |
| TTS 半途抛错 / 零音频 / 车道取消 | 一律不得置 `true`（catch 吞错兜底发出的 `done` 也不例外） |

### 4.3 普通对话结算：保留 `TRUNCATED_EPSILON_MS = 300`

`TRUNCATED_EPSILON_MS = 300` 与 `outcomeOf()` 的 `truncated` / `inject` 语义**完全不变**，继续服务普通对话回注。它回答的是「这一轮回答有没有少听、下一轮要不要提」，不是「这条后台播报能不能永久核销」。

真机场景「播放结束后 26ms 插话、`heardMs === totalAudioMs`」仍应判 `truncated: false`；这是普通对话的容差，不是业务投递的完成判据。

### 4.4 业务投递结算：`PlaybackSettlement` + `generationComplete`，零 80%/90% 阈值

`src/announcement-outbox.ts` 新增两个纯函数。

**完成判据 `isPlaybackDeliveryComplete(settlement)`** 返回 `true` 当且仅当以下四条同时成立：

1. `generationComplete === true`；
2. `Number.isFinite(totalAudioMs) && totalAudioMs > 0`；
3. `Number.isFinite(heardMs) && heardMs >= totalAudioMs`；
4. `truncated === false`。

必须返回 `false` 的反例：

| 场景 | 事实 | 结果 |
|---|---|---|
| 零音频 | `totalAudioMs = 0, heardMs = 0, generationComplete = true` | `false` |
| 300ms 容差漏洞 | `totalAudioMs = 160, heardMs = 10, truncated = false, generationComplete = true` | `false` |
| 流式半截切断 | `totalAudioMs = 1000, heardMs = 1000, truncated = false, generationComplete = false` | `false` |
| 完整生成但末尾前打断 | `totalAudioMs = 10000, heardMs = 9500, truncated = true, generationComplete = true` | `false` |
| `NaN` / `Infinity` / 负数 | 任一持续时间非法 | `false` |

必须返回 `true` 的正例：`generationComplete = true, totalAudioMs = 10000, heardMs = 10000, truncated = false`。这覆盖「播放结束后 26ms 插话、`heardMs === totalAudioMs`」的真机场景。

**结算映射 `settlePlaybackToDeliveryOutcome(settlement, context)`**：

- 持续时间非有限、`totalAudioMs <= 0` 或 `heardMs <= 0` → `null`：零音频不写 attempt、不消耗早段重试次数、保持 `pending`。
- `isPlaybackDeliveryComplete` 为真 → `{ kind: 'spoken', ...(spokenText 非空 ? { spokenText } : {}) }`，进入 `delivered`。
- 其余 → `{ kind: 'interrupted', progress, ...(spokenText 非空 ? { spokenText } : {}), remainingText: context.remainingText, ...(explicitPause === true ? { explicitPause: true } : {}) }`，其中 `progress` 分两种：
  - `generationComplete === true`：调用 `classifyInterruptProgress({ audioConfirmed: true, spokenMs: settlement.heardMs, totalMs: settlement.totalAudioMs })`。`< 0.5` 为 `early`，`>= 0.5` 为 `substantial`；`160ms` 只播 `10ms` 是 `early`，`10000ms` 播 `3000ms` 是 `early`，播 `6000ms` 是 `substantial`。
  - `generationComplete === false`：**严禁**把被截断的 `settlement.totalAudioMs` 当成完整总长，否则 `1000/1000` 会被误判成 100%。若 `context.spokenText?.trim()` 与 `context.remainingText.trim()` 均非空，用字数比 `classifyInterruptProgress({ audioConfirmed: true, spokenChars, totalChars })`；否则回退为 `early`（保持 `pending`；`explicitPause === true` 时由 Outbox 转 `partially_delivered`）。
- `early` 按 Outbox 既定规则保持 `pending`，累计 `earlyInterruptCount`；超过 `maxEarlyRetries`（默认 2）或 `substantial` / `explicitPause` 转 `partially_delivered`，保留 `remainingText`。
- 不引入 80% / 90% 的「播得差不多就算投递」阈值。`substantial` 只影响续播分级，不是永久核销。

普通对话与业务投递的分工：

| 维度 | 普通对话 | 业务投递 |
|---|---|---|
| 判据 | `outcomeOf()` | `isPlaybackDeliveryComplete()` / `settlePlaybackToDeliveryOutcome()` |
| 容差 | `TRUNCATED_EPSILON_MS = 300` | 零容差：`heardMs >= totalAudioMs` 且 `truncated === false` |
| 生成完整性 | 不参与 `inject` 判定 | `generationComplete === true` 是硬条件 |
| 结果 | `spoken` / `unspoken` / `none` 回注 | `delivered` / `partially_delivered` / 保持 `pending` |
| 80% / 90% 阈值 | 不使用 | 明确不使用 |

### 4.5 U2 前台显式绑定与当前连接补播

U2 补上「明确投递身份」的可执行部分：**只**把播放前已经由结构化来源给出的 `announceId` 登记到本轮票据上，再用 U1 的播放结算推进 Outbox。它不新建认领状态机，也不从正文反推来源。

`src/playback-delivery-binder.ts` 的 `PlaybackDeliveryBinder` 是无状态机的共享薄模块，只保存「本轮 `ticket → readonly BoundForegroundAnnouncement[]`」临时播放元数据：

- `bind(ticket, entries)` 按 `${ticket.no}:${ticket.gen}` 登记，按 `announceId` 去重并忽略空白 id；同票多次 `bind` 合并去重；超过 `maxTrackedTickets`（缺省 64）按 FIFO 淘汰最旧票据，防止未结算票据泄漏。
- `settle(reconciliation, outbox, onError?)` 消费即删除该票绑定（重复调用返回 `[]` 且 0 写入）。缺少完整 `PlaybackSettlement` 字段（`inject` / `heardMs` / `totalAudioMs` / `generationComplete`）时 fail-closed 返回 `[]`，公告保持原状。对每条绑定：公告不存在或已 `delivered` / `dismissed` 直接跳过；`settlePlaybackToDeliveryOutcome` 返回 `null`（零音频 / 非法时长）时不调 `recordAttempt`、公告保持 `pending`；返回非 `null` 时调 `outbox.recordAttempt(announceId, outcome, settlement.endedAtMs)`。单条写入异常只经 `onError` 上报，不影响同票其他公告。本轮中途打断（`truncated`、`generationComplete: false` 或早段 `160ms/10ms`）时，同票公告全部保守按 `interrupted` 结算，绝不提前转 `delivered`。
- `clear(ticket)` / `clearAll()` 只清内存映射，0 Outbox / WAL 写入。

两个编排入口同口径：

- `LiveOrchestrator.enqueueAndBindForegroundAnnouncement(ticket, input, opts?)`：先 `announcementOutbox.enqueue(input)`（同 `idempotencyKey` + 同 `sourceRefs` 幂等返回原公告），公告仍 `pending` 时经既有播报出口投影给当前连接的 `AnnounceScheduler`，再绑定 `{ announceId, remainingText, spokenText?, explicitPause? }`。`bindForegroundAnnouncements()` 只登记显式来源给出的条目。`reconcileTurnOutcome(info)` 保留 `turn.reconciled` 的普通对话结算，同时调 `deliveryBinder.settle(...)`，把 `delivered → spoken`、`partially_delivered → interrupted`、`pending` 保持待播投影回 `LiveSessionState` 并刷新 `syncPartialNotes()`。`dispose()` 只清绑定，未结算公告保持 `pending`。
- `CascadeLedgerBridge.enqueueAndBindForegroundAnnouncement(...)` 写 `this.ledger.outbox.enqueue`，`pending` 时经 `emitToAnnouncer` 投影；`reconcileTurnOutcome(info)` 用同一个 binder 结算并返回 `PlaybackDeliverySettleResult[]`；`wrapCascadeWithLedger(inner, bridge)` 的 `reconcileTurnOutcome` **同时**调用 `inner.reconcileTurnOutcome?.(info)` 与 `bridge.reconcileTurnOutcome(info)`。`dispose()` 清空绑定，0 WAL 写入。

端到端结果：前台完整播放 → `delivered`，`shouldSkipBackgroundReport` / `shouldSkipAnnounce` 为真，`AnnounceScheduler` 零重复播报；零音频或首帧前打断 → 保持 `pending`，当前连接在空窗直接补播；实质打断（如 `6s/10s` 或 `explicitPause`）→ `partially_delivered` 并暴露 `partialNotes` 供续播。**空窗调度本身仍走既有无票据 `recordAttempt`**，不伪造 `PlaybackSettlement`；Web 多目标 `asyncDispatches` 已由 U3 对齐仓根口径（见 §8），结构化 `voice_report` 与 Path A 绑定已由 U4 落地（见 §4.6）。

U2 同时清理了 U1 的遗留死代码：`live-session-store.ts` 的 `LiveSessionEffect` 删除已无生产产生方的 `mark_source_covered` 成员，`live-orchestrator.ts` 删除孤儿的 `coverSources` 解释器分支；`AnnouncementOutbox.markSourceCovered` / `coveredRefs` 接口本身保留，但 U4 实际通过 `PlaybackDeliveryBinder` + `recordAttempt` 闭环，`markSourceCovered` 目前仅保留接口与单元测试、无生产调用方。

### 4.6 U4 结构化 `voice_report` 与按项投递

U4 把「来源身份」从自然语言反推改成宿主结构化校验，并把多目标播报拆成条目级投递：

1. **宿主校验**：`voice_report` 支持 `entries: Array<{ speech, source_ids? }>`，`TurnRouter` 只保留属于本轮终局证据（自发轮）或 `observedHostTargets`（前台轮 / 放手租约轮）的目标，输出 `reportItems[].targetIds`；模型编造的 `taskId` / `attemptId` / 未登记目标一律剥离。无 `targetIds` 的自由文本保留为无源条目，不得据此猜归属。
2. **总线按项拆分**（`BackgroundTaskBus.settleLedgerEvidenceBatch`）：本批 `settled` 构建后，只要至少一条结构化条目命中本批实际结算的宿主目标，就按条目独立入 Outbox。每条用自身清洗后的 `speech`、`nonSilentMatches` 反查出的 `sourceRefs`、合并去重 `query` 与确定性幂等键 `${batchKey}::${sortedRefs}`（无 `batchKey` 时省略）以 `requireUnclaimed: true` 入队，并独立 `deliver(report)`；成功项同步清除对应目标的 native fallback 与 fanout sibling。单条撞 `SpeechAlreadyClaimedError` 只跳过已认领目标，不中止循环、不阻塞同轮其余未认领条目。没有任何条目命中时 100% 保持既有 N:1 单条合批。对本批未被成功条目覆盖的非静默目标，用无源条目文本（缺失时回落整段清洗文本）兜底入队，确保零漏播。`c5b6c01` S2 修订：结构化批结算中，若存在未归属条目正文（`unattributedSpeeches.length > 0`），则用其覆盖全部未覆盖目标；若所有条目均已显式归属其他目标且无未归属正文（`unattributedSpeeches.length === 0`），被遗漏的原生 Phase A 兄弟保留 `speechEnqueued === false` 与既有 Phase A 回退计时器（不用其他目标正文认领），仅非原生 running 目标回落整段清洗文本兜底。单目标自发轮 `ingestCompatibleLedgerAnnouncement` 优先采用命中该目标的条目正文；无命中或无 `reportItems` 时原 `body` 一字不改。
3. **前台 Path A 结构化绑定**：`LiveOrchestrator.fallbackDsh` 与 `CascadeLedgerBridge.bindStructuredForegroundReport` 对 `reply.reportItems` 逐项按 `targetIds` 反查账本中非静默、当前 active attempt 的 `binding.asyncTargetId` / `binding.childId`。已有独占 `pending` 公告只复用、重新投影并绑定 `PlaybackDeliveryBinder`，绝不重复入队；处于 Phase A（`isAttemptSpeechPending`）的条目以 `requireUnclaimed: true` 入队后绑定，硬闸拒绝再回退查已有 `pending`；仍在 `queued` / `running` / `unknown`、静默或已 `delivered` / `dismissed` 的任务零绑定、零入队。无 `targetIds` 的自由文本和委派话术同样零绑定。
4. **多条连续音频保守结算**（`PlaybackDeliveryBinder.settle`）：同票绑定 `>= 2` 条公告且 `PlaybackSettlement` 未完整播完时，连续音频无法切分条目边界，逐条一律按 `{ kind: 'interrupted', progress: 'early', remainingText: 本条完整剩余正文 }` 结算，绝不把整轮合并的 `spokenText` 传给单条，也绝不按整轮字数把后项误判为 `substantial` / `delivered`；零音频 / 非法时长仍返回 `null` 保持 `pending`。完整播完（`generationComplete && !truncated && totalAudioMs > 0 && heardMs >= totalAudioMs`）时全部绑定条目正常结算为 `delivered`。
5. **播放层续播**：`LiveOrchestrator.buildResumedReport()` 设置 `resumeFront: true`，`VoiceConnection.onTaskReport()` 透传到 `AnnounceScheduler.enqueue()`。`resumeFront: true` 在无未过期 `pinnedPriority` 时直接插至队首 `index 0`（有未过期 `pinnedPriority` 前缀时紧随其后），并替换同 `announceId` 的旧排队副本；普通重复入队仍严格忽略。`AnnounceFsm` 迁移表零改动。

三条独立公告 `[A, B, C]` 的端到端顺序因此固定为：A 完整播完 `delivered`；B 中途打断 `partially_delivered`，只保留 B 自身 `remainingText`；C 未开播保持 `pending`。续播时 B 以 `resumeFront: true` 排回 C 之前，先播完 B 再顺延 C，A 不重播、B 不丢内容、C 不抢跑。

## 5 C1.1（`d8c4944`）兼容性裁定

C1.1 的持久化认领原语不删除，但语义收窄为「回放入口兼容 + 入队防重」，不再承担「用户已听到」的职责。

| 机制 | 最终裁定 |
|---|---|
| `attempt.speech_claimed` | 保留历史 WAL 回放兼容；**冻结生产写入**。旧账本里的该事件仍能重放，不因升级报错 |
| `claimAttemptSpeech()` | 保留接口与既有测试；**禁止新增生产调用方**。重复认领仍返回 `false` 且零 WAL |
| `speechEnqueued` | 只表示「原始结果已进入投递系统（入队防重）」，绝不解释为「用户已听到」 |
| `isAttemptSpeechPending` / `requireUnclaimed` / INV-4 / 合批兄弟保护 | **全部保留**，行为不变 |
| `announce.enqueued` | 今后原始结果进入投递系统的**唯一生产写入路径** |
| `compact()` 的 `ledger.snapshot` | 继续原样保留 `speechEnqueued`，回放语义不变 |

补充裁定：

- `attempt.speech_claimed` 的校验（`atMs` 有限非负、task/attempt 存在、可作用于 running）与 `claimAttemptSpeech` 的首次 +1 WAL / 已认领零 WAL 语义全部保留；U1 契约测试 S8 仍覆盖。
- `isAttemptSpeechPending` 仍是待播义务的唯一实现；`compact()` 必留集与 `ledger-spontaneous-bridge` 只调它。Outbox 不参与「已入队」判断，公告被压缩丢弃后标记仍阻止重入队。
- `requireUnclaimed` 硬闸顺序不变：参数校验 → 幂等键（同键同 refs 返回原公告）→ 逐 ref 检查 → 写 `announce.enqueued`；已认领抛 `SpeechAlreadyClaimedError` 且零 WAL。`recordResult` 遇已认领仍降级为只写 `attempt.result`；合批兄弟的 Phase A / 单兜底计时器行为不变。
- **正式暂停 / 替代 Neon C1 片 2–4**：不再实现 `pendingForegroundClaims`、`claimToken`、`hold/confirm/release`、2-gram 逐目标认领、合批句级拆分去重。前台播放的投递身份由 U2 的显式 `announceId ↔ ticket` 绑定承担，不再新建认领状态机。
- 因没有前台认领调用方，混合轮已念目标仍可能按 at-least-once 兜底一次；这是允许的重复，不是漏播（见 §7）。U2 已拔除 `asyncConsumedInTurn` 的静默收编：`DshSession.ask` 不再产出该字段，`LiveOrchestrator` 与 `CascadeLedgerBridge` 也不再据此置 `silent: true`，混合轮一律按非静默收编；U3 已把该字段从仓根 `src/providers.ts` 与 Web `in-process-agent.ts` 彻底删除。

## 6 彻底取消纯文本永久核销（Path B 选项 1，零例外）

### 6.1 入口一：`live-session-store.ts` 的 `applyRecorded`

`applyRecorded` 处理 `turn.recorded` 时：

- **严禁**调用文本匹配判定后台任务覆盖；
- **严禁**产出 `mark_source_covered` effect（该成员已在 U2 从 `LiveSessionEffect` 删除）；
- **严禁**把 `state.tasks` 中任何任务由 `pending` 直接改成 `spoken`。

删除 `foregroundCoveredReport`、`foregroundCoveredRemaining` 与 `markForegroundCoveredTasks` 的核销路径。**必须保留**私有工具 `compactOverlapText` / `bigramsOf`，它们仍供实体匹配与 query 去重使用。

### 6.2 入口二：`live-orchestrator.ts` 的 `coverPendingUnkeyedAnnouncements`

删除 `coverPendingUnkeyedAnnouncements`、`foregroundCoversAnnouncement`、`lastRecordedForegroundSpoken`，以及 `remember()` 中所有基于前台文本匹配核销 Outbox（含 0 源公告与带 `sourceRefs` 续播尾段）的调用，**不留低风险例外**。

`LiveOrchestrator` 收到 `turn.recorded` 时（含 Omni 自由复述、逐字复述、续播尾段复述、DSH 兜底轮），Outbox 中 `pending` / `partially_delivered` 条目（无论有源或 0 源）全部保持原状态，绝不写入 `covered_foreground`。

U2 进一步删除 `LiveOrchestrator` 中已无生产产生方的 `coverSources` 解释器与 `runEffect` 的 `mark_source_covered` 分支。`AnnouncementOutbox.markSourceCovered` / `coveredRefs` 接口本身不删；U1 起无生产调用方，U2 起连对应 effect 与解释器也不再存在。U4 实际通过 `PlaybackDeliveryBinder` + `recordAttempt` 闭环，`markSourceCovered` 至今仅保留接口与单元测试、无生产调用方。

### 6.3 零例外矩阵

| 前台行为 | 允许改变的投递状态 |
|---|---|
| 与待播报告 100% 逐字相同 | 无 |
| 否定 / 数字 / 实体 / 结果状态与报告相似但相反 | 无 |
| 自由复述报告大意 | 无 |
| 复述带 `sourceRefs` 的续播尾段 | 无 |
| 复述 0 源系统公告 | 无 |
| DSH 兜底轮顺口说出结论 | 无 |
| 用户追问「刚才那个结果是什么」 | 无；仍由播放结算或显式用户控制决定 |

只有两类事件能改变投递状态：

1. **播放结算**：带本轮票据的 `PlaybackSettlement` 经 `settlePlaybackToDeliveryOutcome` 映射后，由 `Outbox.recordAttempt(announceId, outcome)` 写入；
2. **显式用户控制**：`dismissPending`（取消 / 清空 / 队列溢出）、`resumed`（显式续播）、`explicitPause`（显式暂停）。

保留的接口：

- `AnnouncementOutbox.markSourceCovered` 与 `coveredRefs` 完整保留（接口与单元测试）；U1 不新增生产调用方，U2 删除 `mark_source_covered` effect 与 `coverSources` 解释器，U4 实际通过 `PlaybackDeliveryBinder` + `recordAttempt` 闭环，`markSourceCovered` 至今无生产调用方；二者都绝不由文本匹配触发。
- `classifyInterruptProgress` 保留，只用于真实的播放打断分级。
- `recordAttempt`、暂停 / 续播 / 显式取消路径全部保留；它们的输入来自播放结算或用户控制，不是前台正文。

## 7 工程取舍与当前边界

**允许证据不足时适度重复播报。** U4 的结构化 `voice_report` 已落地，但没有 `targetIds` 的自由文本仍不绑定来源；若 Omni 在自由对话中顺口复述了某条待播公告，或快任务在没有结构化绑定下随口答出，后台仍会按 Outbox 再播一次。上限由 `speechEnqueued` 入队防重、Outbox 幂等键与既有队列策略收敛；**宁可重复，不可漏播**。这比用 2-gram 猜「已经说过」安全：猜错一次就是永久漏播，重复一次只是多听一句。

**当前没有设备播放游标。** 设备协议尚未提供 `playback_progress`，播放进度继续依赖内核媒体时间估算（`sentMediaMs` / `playedAtMs` / `heardMs`），`devicePlayed` 只能证明「设备报告播过」，不能证明「尾音真的到了耳朵」。U1 用 `generationComplete + heardMs >= totalAudioMs + !truncated` 堵住 `160ms/10ms` 与流式 `1000/1000` 两个漏洞；真正的设备游标留作 U4 之后的独立硬件 / 协议切片，不阻塞本轮。

**不引入 80% / 90% 核销阈值。** 长段播到 95% 仍应保留剩余正文，而不是按「差不多」永久结清；否则用户听到的最后一句话可能正是被截掉的那句。

**C1.1 冻结而不是删除。** 旧 WAL 仍可回放，`claimAttemptSpeech` 仍可被测试与离线工具调用；但生产代码不新增调用方。这样既避免升级即失败，也避免第二套「已认领」真相继续扩散。

## 8 U3–U4 的落点（U3、U4 均已落地；设备游标规划中）

U2 已按原方向落地（见 §4.5）：拔除 `asyncConsumedInTurn → silent: true` 的提前投递裁决，建立 `Outbox.enqueue → announceId ↔ ticket 显式绑定 → 前台播放 → PlaybackSettlement → Outbox.recordAttempt` 统一通道，并让 `pending` 公告在当前连接 `AnnounceScheduler` 空窗补播。U3 也已落地：Web `InProcessDshAgent.toView()` / `legalAsyncTargets()` 与仓根 `AgentReplyView` 同口径输出完整、有序、去重的 `asyncDispatches`，两处 `asyncConsumedInTurn` 均已彻底删除。U4 见 §4.6。

| 切片 | 状态 | 目标 | 与本文不变量的关系 |
|---|---|---|---|
| **U3** | 已落地 | Web `InProcessDshAgent.toView()` 输出完整 `asyncDispatches`，`legalAsyncTargets()` 保留 `childId` / `parentSessionId` / `label` 元数据，与仓根 `AgentReplyView` 同口径；单目标兼容字段保留 | 多目标不能再被压成单目标；投递身份来自宿主结构化目标 |
| **U4** | 已落地 | `voice_report` 结构化 `sourceRefs`（宿主校验，禁止模型编造）、播放层按项合批与按项结算、`pending` / `partially_delivered` / `delivered` 的条目级推进、`resumeFront` 续播 | 从源头消除「先揉成自然语言再反猜边界」；仍不引入 80% / 90% 阈值 |
| **U4 之后** | 规划中 | 设备级 `playback_progress` 游标协议 | 用真实设备游标替换媒体时间估算；不改变「文本不推进投递状态」 |

U2、U3、U4 已落地，不再列为规划；只有设备级播放游标在代码与协议落地前仍只记为方向。

## 9 验收与后果

U1 的针对性验收至少覆盖：

- `tests/slice-u1-playback-settlement-and-no-text-writeoff.test.ts` 的 S1–S8：`generationComplete` 初始化 / 清区 / 迟到结算、`applyEffects` 透传、各引擎 fail-closed `audioComplete`、`160ms/10ms` 与流式半截切断反例、`isPlaybackDeliveryComplete` 全矩阵、`settlePlaybackToDeliveryOutcome` 的 `early` / `substantial` / `explicitPause` / `null`、两条纯文本入口零核销、四组反义 / 数字 / 实体样本、C1.1 保留、结构化 `markSourceCovered`、后台暂停 / 续播 / 取消。
- `TRUNCATED_EPSILON_MS === 300` 与 `outcomeOf()` 的普通对话语义零回归。
- 全仓 9/9 门禁（`typecheck`、`typecheck-web`、`time-knobs`、`formal`、`secrets`、`mutate`、`test`、`test-web`、`test-bench`）保持 PASS。

U2 的针对性验收覆盖：

- `tests/slice-u2-unified-foreground-outbox-binding.test.ts`：`fallbackDsh` 零音频后仍非静默收编、Cascade `settleAsync` / `dispatchRetry` 不再读 `asyncConsumedInTurn`、`AskResult` 不再暴露该字段、binder 的票据隔离 / FIFO 淘汰 / 单次消费 / fail-closed / 零音频不写 attempt / 同票多公告保守结算 / 单条异常隔离、Live 与 Cascade 的当前连接补播与完整播放零重复、三顺序 × 四结局 12 组合、Live L2 / 离线 / 重试不绑定前台票据、C1.1 与 INV-4 保留。
- 根管线源码不再出现 `reply.asyncConsumedInTurn` / `value.asyncConsumedInTurn` 读取；`src/session.ts` 的 `ask` 与 `AskResult` 不再产出该键。

U3 的针对性验收覆盖：

- `packages/dsh-voice-web/tests/slice-u3-web-multitarget-alignment.test.ts`：job / 子代理混合登记保留首次出现顺序、重复登记补齐缺失 `label` 且不产生重复项、单目标兼容字段完整、混合轮（A 本轮终局 + B 运行中）完整输出两个目标、全部目标同轮终局仍保留两项派发、Web Cascade 同轮收编两个非静默目标且运行中的目标经原生回退独立播报、普通同步轮与空白目标不产出异步字段。
- `packages/dsh-voice-web/src/in-process-agent.ts` 与 `src/providers.ts` 均不再出现 `asyncConsumedInTurn`；Web 侧 `consumedInTurn` / `allLegalTargetsConsumedInTurn` 同步删除。

U4 的针对性验收覆盖：

- `tests/slice-u4-structured-voice-report-and-playback-batching.test.ts`：`voice_report` 结构化 `entries` 严格校验与旧 `items` 兼容、`TurnRouter` 只保留宿主登记的 `targetIds`、结构化条目经 session / agent 全程透传；两个已结算目标拆成两条独立 Outbox 公告且重放同批不增播、单条已认领不阻塞未认领兄弟、无源条目正文兜底未覆盖目标、无任何命中时仍保持 N:1 合批、单目标命中覆盖 legacy 正文且无命中时原正文不变；Live / Cascade 前台 Path A 仅绑定 Phase A 或已有 `pending` 的目标（运行中与无源条目零绑定、已有公告不重复创建）、零音频保持 `pending` / 完整播放转 `delivered`；同票多条连续音频未播完时逐条按 `early` 保守保持 `pending` 与完整 `remainingText`、完整播完全部 `delivered`；`resumeFront` 越过普通待播但不越过未过期优先门控，三条公告 A 送达 / B 部分送达 / C 待播后 B 续播先于 C 且 A 不重播。`AnnounceFsm` 迁移表零扩张。

后果：

- 前台复述不再能「替」Outbox 结清，后台可能重复播一次；这是用可控重复换「绝不因文本猜测而永久漏播」。
- U2 拔除 `asyncConsumedInTurn` 静默裁决后，混合轮不再因为正文「已消耗」而整轮静默，已念目标允许按 at-least-once 再兜底一次；宁可重复，不可漏播。U3 删除该字段后，仓根与 Web 都没有第二套「本轮已消耗」判据可回退。
- Web 多目标不再被压成单目标：`asyncDispatches` 保留全部兄弟目标及 `childId` / `parentSessionId` / `label`，单目标兼容字段只作既有调用方的投影，不再是唯一事实。
- 前台显式绑定的公告在完整播放后直接结清；零音频 / 首帧前打断保持 `pending` 并由当前连接空窗补播，不再依赖重连。
- 流式生成被切断时不再被误判为 100% 播完；剩余正文留在 `remainingText`，由续播 / 补播接管。
- `attempt.speech_claimed` 保留但冻结，旧 WAL 不炸；新代码不再依赖前台认领状态机。
- Neon C1 片 2–4 的认领状态机不再实施；相关设计只作为历史背景保留。
- 设备的真实播放进度仍不如「设备游标」精确；在协议补齐前，这一上限被明确接受，而不是用文本覆盖率掩盖。
