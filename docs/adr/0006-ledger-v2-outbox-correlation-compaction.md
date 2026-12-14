# ADR-0006 后台任务账本 v2：Outbox 解耦、宿主显式关联与原子压缩

- 状态：已落地实施（C1.1 的后续裁定见 [ADR-0011](0011-unified-outbox-playback-settlement.md)）
- 替代：[ADR-0005 持久化后台任务账本与子代理续作](./0005-persistent-background-task-ledger.md)

- 对应切片规格（Slice 1–7 实施记录，纯文本摘要，不链接到未跟踪的规格目录）：
  - Slice 1：执行与投递解耦 + 独立 Announcement Outbox + Schema v2。
  - Slice 2：账本唯一真相 + 统一播报结算 + 退役 v1 与 `announce.jsonl`。
  - Slice 3：显式宿主关联 + Per-Child Single-Flight。
  - Slice 4：原子账本压缩（Bounded WAL）。
  - Slice 5：Web 自发轮证据透传与离线直连。
  - Slice 6：原生 settled 即时落账 + 零回退 + 执行状态并集。
  - Slice 7：bench 迁移与隔离、播报媒体时间分级、早段重播与 clear 结算、账本写失败不推进内存、CLI/Web 解析与归属原语共享。
- 适用范围：后台任务执行账本、播报投递、宿主回调归属、子代理续作与账本压缩

> 注（2026-12-10）：第二轮 S5 不改本文的执行 / 投递分离，也不把已移交 attempt 写成用户 `cancelled`。生产装配把 `VOICE_ASYNC_TIMEOUT_MS`（默认 `180000`；`0` 或非正值在总线上等于不设硬超时）传入 `LiveOrchestrator`。`dispose` 仍只停本地跟踪。正文不改。

> 注（2026-12-14）：C1.1 的兼容裁定与后续路线以 [ADR-0011](0011-unified-outbox-playback-settlement.md) 为准。`attempt.speech_claimed` / `claimAttemptSpeech` 冻结为历史 WAL 回放兼容，生产唯一入队写路径是 `announce.enqueued`；Neon C1 片 2–4 已正式暂停 / 替代。前台按 2-gram 文本覆盖写 `covered_foreground` / `mark_source_covered` 的核销已取消（零例外）。本文其余执行 / 投递分离结论不变。

> 注（2026-12-14，单写者锁）：`<file>.lock` 现支持同主机已死亡进程陈旧锁的安全回收——按 `(dev, ino)` 竞争短期回收标记，并在摘除前双重核对 inode 与 `{ processEpoch, pid }`；活进程、同 PID、跨主机、符号链接及损坏 / 超大锁仍一律 fail-closed（保留原路径）。CLI 进程在 `SIGTERM` / `SIGINT` 下先优雅释放账本锁再以 `0` 退出。

本 ADR 保留 ADR-0005 关于跨进程事实、attempt 级身份、`unknown` 状态、单写者锁和显式取消的结论；改变的是执行与投递的建模、真相源数量、回调归属协议以及 WAL 的生命周期。

## 1. 问题背景

### 1.1 执行与投递混绑

ADR-0005 把投递身份定义为 `deliveryId = taskId + ":" + attemptId`。这等于把「用户是否听到」压进「哪一次执行」里，隐含三个实际不成立的假设：一次 attempt 只产生一条播报；一条播报只覆盖一个 attempt；投递状态可以回写到执行记录。

- **合批 N:1 没有稳定身份。** 同一 turn 两个 job 结束，要么各自入队，要么临时拼一个不属于任何 attempt 的 `deliveryId`；后续无法用统一身份表达「这两份结果已经一起播过」。
- **1:N 无法表达。** 同一结果需要先播摘要再补细节，或重连后再次播报时，同一个 `deliveryId` 会被当成重复而吞掉。
- **分级补播与部分覆盖困难。** 打断后要按 `early` / `substantial` 决定自动重播还是保留剩余文本，但 `deliveryId` 绑死 attempt；执行重试就改变投递身份，旧 `pending` 无法独立留存。前台已经代播一部分时，也没有字段能在同一个投递身份上记录 `coveredRefs`。

### 1.2 账本不是唯一真相

在 ADR-0005 的实现里，`BackgroundTaskBus` 维护任务与尝试的内存投影，`AnnounceScheduler` 维护播报队列，`LiveOrchestrator` 另持有 `settledSkipKeys`、`directSpokenKeys`、`legacyInjectedIds` 等结算缓存，`AnnounceStore` 又把待播条目写进 `announce.jsonl`。

结果是至少两条写路径：`attempt.result` 落账本，同时把播报写入 `announce.jsonl`；重连补播、`clear()`、队列淘汰、前台代播覆盖等出口有的只改内存，有的只改 `announce.jsonl`，不回写账本。崩溃、换车道或进程重启后，内存、账本与 `announce.jsonl` 三者可以给出不同答案：同一结果可能重复播，也可能在账本里永远停在 `pending`。

### 1.3 归属靠猜测且 WAL 无界增长

`BackgroundTaskBus` 曾用 `pickByOverlap` / `overlapScore` / `bigramsOf` 按字符二元组重合度挑任务；无目标时用 FIFO；只剩一个候选时直接认领。真实宿主事件流里，这三招都会误归属：

- 活跃 child 的 `agent-message` 进度消息先到，`subagent.finished` 后到；进度消息被当成终局，任务提前结算。
- 同一 turn 两个 `tool-jobs` 先后结束；FIFO 或单候选把第二份结果记到第一个任务上。
- 迟到回调文本相似或 `childId` 相同；重合度把旧尝试或别的任务的结果写进当前账本。

误归属不是日志噪声：错误结果会以正确任务的名义播出，真正的结果则永远丢失。

同时，ADR-0005 明确只追加、不压缩。长期运行的账本只增不减，启动回放随事件数线性变慢，磁盘占用没有上界；而压缩又不能简单截断，因为 `pending` 公告、活跃 / `unknown` 任务和被公告引用的任务都必须保留。

## 2. 核心架构决策

### 2.1 执行域与投递域解耦（Schema v2 单文件账本 + `AnnouncementOutbox`）

**单一文件与严格版本。** 全仓唯一持久化账本为 `~/.voice-agent/background-tasks.jsonl`，事件常量 `LEDGER_SCHEMA_VERSION = 2`。打开文件时，任何完整行 `schema !== 2`（包括旧 `schema: 1`）立即抛 `LedgerSchemaMismatchError`，不做迁移、不跳行、不降级。多事件事务由 `tx: { id, index, total }` 信封标识；尾部未凑齐的事务整体回滚，并截断到 `tx.index === 0` 的起始字节偏移。

**执行域不携带投递字段。** `PersistedBackgroundTaskV2` 与 `PersistedAttemptV2` 只记录任务、尝试、状态、绑定、结果、取消与 `deferredResult` 等执行事实；`PersistedAttemptV2.state` 为 `queued | running | completed | failed | cancelled | unknown`。任何 `delivery`、`deliveryId` 字段都不再出现在执行记录中。

**投递域独立建模。** `AnnouncementOutbox` / `PersistedAnnouncement` 以独立随机 `announceId` 标识一条播报，`sourceRefs: AttemptRef[]` 关联来源，`coveredRefs` 记录显式结构化来源的已覆盖部分（U1 起不再由前台文本匹配写入），`idempotencyKey` 承接宿主通知重放。关系不再是一对一：

| 关系 | 含义 | 典型场景 |
| --- | --- | --- |
| `1:1` | 一个 attempt 一条公告 | 单个后台任务结果 |
| `N:1` | 多个 attempt 合成一条公告 | 同 turn 两个 `tool-jobs` 合批 |
| `1:N` | 一个 attempt 多条公告 | 结果、补充说明、独立进度通告 |
| `0` | `sourceRefs: []` 的系统播报 | 无任务来源的通告 |

`payload.speech` 必填非空；`summary` / `verbatim` / `emotion` / `query` / `needsConfirm` / `verbatimRequired` 可选保真透传。`sourceRefs` 为空表示纯系统播报；同一 `(taskId, attemptId)` 可以对应多条不同 `announceId`，不会被去重吞掉；只有显式 `idempotencyKey` 才做幂等。

**原子提交。** `recordResult` 在正常路径上以单次 `appendBatch` 原子写入 `[attempt.result, announce.enqueued]`，二者同生共死。`cancelRequested === true` 时只写 `[attempt.result_deferred]`；`rejectCancel` 在存在 `deferredResult` 且非静默时再原子补写 `[attempt.cancel_rejected, announce.enqueued]`。`silent` 任务或显式 `{ enqueue: false }` 只写 `[attempt.result]`，不产生 Outbox 条目。

**分级中断。** `classifyInterruptProgress` 的判定是：未确认出声为 `none`；已确认出声且有进度时，`>= 0.5` 为 `substantial`，否则为 `early`；有出声但无进度数据时保守判 `early`。`none` / `early` 且 `earlyInterruptCount <= maxEarlyRetries`（默认 `2`）保持 `pending`，由调度器在下个安静窗自动重播；`substantial` 或超出早断限额转 `partially_delivered`，保留 `remainingText`（优先取打断结果，依次回退 `verbatim` / `summary` / `speech`），由 `listPartialNotes()` 注入前台上下文，不再自动重播。

**旧路径退役。** `AnnounceStore`、`announce.jsonl` 与环境变量 `MIAI_ANNOUNCE_MAX` 全部删除；Web、测试和无持久化账本的环境统一使用 `InMemoryAnnouncementOutbox`，接口与持久实现相同。

### 2.2 Ledger-first 单一真相源与统一播报结算

**共享结算口。** `BackgroundTaskBus`、`LiveOrchestrator`、`AnnounceScheduler`、`CascadeAgent`（经 `CascadeLedgerBridge`）与 `VoiceConnection` 接入同一个 `AnnouncementOutbox`。`AnnounceScheduler` 只按 `announceId` / `sourceRefs` 调度，并把打断结果交回统一结算口，不维护第二份持久化待播状态。

**所有出口回写。** Omni `speakBackgroundReport`、Cascade / 回落 `speakCanned`、仅文字降级 `emitAnnounceText`、重连 `VoiceConnection.start()`、`clear()` / `trimQueueToLimit`、结构化来源的 `markSourceCovered`（U1 起无生产调用方）、显式取消 `dismissPending` 都必须结算 Outbox；任何一条出口不得只改内存或只改队列。

**重连零搬运。** `VoiceConnection.start()` 直接读取 `outbox.listPending()` 投影进播报队列；没有 `claim()` / `commit()`，条目在真正出声或覆盖前保持 `pending`。`evict()` / `onClose()` 只终止本连接的在途协程，不把队列回灌文件；下次重连自然补播。未带 `announceId` 的独立播报先 `outbox.enqueue({ sourceRefs, payload })` 取得身份，再进入调度。

**Ledger-first。** `BackgroundTaskBus` 的 `create` / `start` / `bindHandoff` / `recordResult` / `markUnknown` / `cancel` / `retry` 一律先写账本，再更新内存投影；`ledger.start()` 失败时不得单方面推进内存或伪造终态，异步移交缺少 `asyncTargetId` 时直接 `markUnknown`。挂载持久账本后，`pruneCompleted` / `trimUnknownTasks` 不得删掉账本未剪枝的活跃或待播任务。`shouldSkipBackgroundReport` 只以 Outbox 为准，`settledSkipKeys` / `directSpokenKeys` / `legacyInjectedIds` 与 `dropPendingDeliveries` 均已删除；`LiveSessionState.partialNotes` 与 Omni 快照直接投影 `listPartialNotes()` 和 `unknown` 任务。

**失败语义。** 写路径使用只记录本次触及 key 的 O(1) 增量视图 `LedgerOverlay`；`appendBatch` 失败时立即截断回 `sizeBefore`，delta 从未提交，内存视图保持原样；若截断也无法确认，账本转 `readOnly` 并抛错（fail-closed），绝不带着半写状态继续。静默任务严格使用 `{ enqueue: false }`，不向 Outbox 泄漏播报。

### 2.3 宿主显式关联与 Per-Child Single-Flight

**宿主生命周期。** `DshSession` 消费宿主 RPC 通知 `subagent.started` / `subagent.finished`，只在 `parentSessionId === openSessionId` 时送入 `TurnRouter.observeSubagentLifecycle(...)`，按当前主会话和 SDK 代次维护 `activeSubagents`；`clearTurnState()` / `reset()` / 换代清空。`TurnRouter.isChildActive(childSessionId)` 回答 child 是否仍在运行，`DshSession.isChildBusy(childId)` 转发同一判定。

前台 turn 窗口内观察到的 `subagent.started` 与 `subagent/catalog` 一样构成 `continuable_subagent` 的派发证据；指向同一 `childSessionId` 时合并去重，不判冲突。

**证据透传。** `AnnounceEvidence` 携带 `sourceKind`（`tool-jobs` / `agent-message` / `subagent-settled`）、`noticeId`（宿主 `user/message.data.id`）与 `isProgress`；`AnnounceMeta` 透传这些字段，并携带本轮全部证据 `evidences[]`。`noticeId` 作为 `recordResult` / Outbox 的幂等键；多源合批用排序后的 `noticeId` 组合键，防止同一宿主通知重放导致重复入队。

**进度不结算。** 活跃 child 的 `agent-message` 标 `isProgress: true`，`BackgroundTaskBus` / `CascadeLedgerBridge` 收到后只记审计或发独立进度通告（`sourceRefs: []`），绝不写 `attempt.result`、绝不提前结清任务。同一 turn 后续 `subagent-settled` 将同一 sender 的进度记录升级为终结证据；主证据优先选非进度的终局证据，`evidences[]` 保留本轮全部宿主通知。

**作业精确关联。** `tool-jobs` 优先用显式 `source.jobId`；否则从 `data.content` 提取宿主固定格式 `background job <jobId>`，并与当前主会话、当前 SDK 代次的 `settledJobs` 交叉校验。未在 `settledJobs` 中的 ID 视为伪造，不绑定；没有显式 `source.jobId` 且正文提取不到 `background job <jobId>` 时不绑定任何任务，只记审计。同一 turn 的多条终局 `tool-jobs` 若各自唯一对应一个运行中的账本 attempt，则逐个结算并产出 `sourceRefs: [ref1, ref2, ...]` 的 N:1 合批播报；任一目标缺失或歧义则不猜、只审计。

**删除猜测。** `BackgroundTaskBus` 的 `pickByOverlap`、`overlapScore` 与归属用 `bigramsOf` 已删除；`live-session-store` 内部供实体匹配 / query 去重使用的 `compactOverlapText` / `bigramsOf` 保留（[ADR-0011](0011-unified-outbox-playback-settlement.md) §6）。挂账本时，无显式 `targetId` 且无 `evidences` 的回调一律只记审计，不结算任何 attempt；legacy 路径有 `targetId` 才精确匹配，无 `targetId` 且只有一个挂起任务时才结算该唯一任务，多于一个时按独立外部公告（`dsh_background`）发出，不再按重合度或 FIFO 分配。

**Per-Child Single-Flight。** `SubagentContinuationAdapter.continue()` 先查 `host.isChildBusy?.(childId)`，并在适配器内按 `childId` 维护在途集合；同一 child 已有续作在途或仍在运行，立即返回 `{ outcome: 'rejected', reason: 'child_busy' }`，在 `finally` 中释放锁。`BackgroundTaskRetrier.retry()` 在调用 `ledger.retry()` 前检查是否有其他任务的 `queued` / `running` attempt 绑定同一 `childId`，有则拒绝，不新建 attempt。`resumeForContinuation` 返回的 `leaseId` 必须是非空字符串，否则返回 `missing_lease` 且不调用 `askContinuation`。

**租约硬约束。** `continuationLegacyParent` 与无租约兼容分支已删除；`DshSession.askContinuation(prompt, leaseId?)` 只接受存在、未消费且未被 `reset()` / `stop()` / SDK 换代清理的租约。缺失、未知或已消费时直接返回 `{ text: '', sessionId: openSessionId, resumed: false, toolReceipts: [] }`，绝不发出 `session/prompt`。

### 2.4 原子账本压缩（Bounded WAL）

`FileBackgroundTaskLedgerV2.compact(options?: CompactLedgerV2Options): CompactLedgerV2Result` 把 WAL 折叠成一条 `ledger.snapshot`。`CompactLedgerV2Options` 包含 `retainCompletedTasks`（默认 `0`）、`retainContinuableRefs`（默认 `16`）、`retainTerminalAnnouncements`（默认 `0`）与 `atMs`。

**五条必留不变量（不可裁剪）：**

1. 所有 `status === 'pending' || status === 'partially_delivered'` 的 Outbox 公告；
2. 所有包含 `queued` / `running` / `unknown` attempt，或包含 `cancelRequested === true` / `deferredResult !== undefined` attempt 的任务；
3. 所有被留存公告的 `sourceRefs` 引用的 `taskId` 对应任务；
4. `retainContinuableRefs` 限额内最新的终结态 `continuable_subagent` 任务；
5. 至少一条 attempt 满足 `isAttemptSpeechPending(task, attempt, processEpoch)` 的任务（C1 INV-4：本代次仍待播的 Phase A，不受 `retainCompletedTasks` / `retainContinuableRefs` 限额裁剪）。

**崩溃原子性。** 压缩先 `assertWritable()`，在账本同目录写 `${file}.compact.${process.pid}.${randomUUID()}.tmp` 并 `fsync`，再以 `renameSync` 原子替换原 WAL；全过程持有 `<file>.lock`。临时文件写入或 `renameSync` 任一步失败：原 WAL 逐字节不变、内存视图与 `ledgerSeq` 不变、异常原样抛出、账本不转 `readOnly`，并尽力删除临时文件。`LedgerV2Io` 的 `writeTempSync` / `renameSync` 钩子用于在不注入真实文件系统的情况下验证这些失败窗口。

**单调序号与回放。** 快照行使用当前 `nextSeq`，成功后 `nextSeq += 1`，绝不把 `ledgerSeq` 倒退回 `1`。`replayLedger` 允许首行为 `ledger.snapshot` 且 `ledgerSeq >= 1`；非快照首行仍严格要求 `ledgerSeq === 1`，后续追加行继续严格 `ledgerSeq > lastSeq`。压缩后内存 `tasks`、`announcements` 与 `idempotencyIndex` 收敛为留存集合，后续事件从 `snapshotSeq + 1` 追加，关闭重开可无损重放。

**自动压缩。** `open({ autoCompact })` 默认 `enabled: true`、`maxBytes: 1_048_576`（1 MiB）、`maxEvents: 2_000`；`0` 表示该维度不触发。回放并处理完尾部半行 / 未完成事务后，事件数或字节数超阈值即调用一次 `compact(...)`。自动压缩失败只记录日志，不阻断 `open()`：原 WAL 完整保留，内存保持回放态。

**压缩后的入队防重标记 `speechEnqueued`（C1.1）。** `PersistedAttemptV2` 带可选单调标记 `readonly speechEnqueued?: true`，含义是该 attempt 的结果已进入投递系统（仅表示入队防重，绝不表示用户已听到）。它是这一事实的唯一持久真相：生产写入只有 `announce.enqueued` 一条路径，`attempt.speech_claimed` 仅保留历史 WAL 回放兼容（见 [ADR-0011](0011-unified-outbox-playback-settlement.md)）。实时写入、WAL 回放与 `compact()` 生成的 `ledger.snapshot` 共用同一解析，所以标记随快照保留：

- `applyEvent` 处理 `announce.enqueued` 时遍历公告的 `sourceRefs`，把对应 `(taskId, attemptId)` 的 attempt 置为 `speechEnqueued: true`；
- 新事件 `attempt.speech_claimed`（信封带 `taskId` / `attemptId` / `processEpoch`，payload 只有 `{ atMs }`）在 `applyEvent` 里把该 attempt 置为 `speechEnqueued: true`。`atMs` 必须有限非负，非法 WAL 回放即失败且错误含 `attempt.speech_claimed`；task/attempt 不存在也失败。该事件允许作用于 running、非 active 或已 superseded 的现存 attempt（裁定 10），不要求已有 `result` 或处于终态。公开写入口是 `BackgroundTaskLedgerV2.claimAttemptSpeech(taskId, attemptId, atMs?)`：首次 +1 WAL；已认领返回 `false` 且零 WAL、`ledgerSeq` 不变。该事件与入口冻结为历史 WAL 回放兼容，U1 起禁止新增生产调用方。

**唯一判据（INV-4）。** `src/background-task-ledger-v2.ts` 导出的 `isAttemptSpeechPending(task, attempt, ledgerProcessEpoch, options?)` 是待播义务的唯一实现：活动 attempt、未取代、同代次、`binding.delegated === true` 且目标非空、`state ∈ {completed, failed}`、有 `result` 且 `result.speech === undefined`、`speechEnqueued !== true`；缺省排除静默任务，只有 `options.includeSilent === true` 才计入。`compact()` 的必留集与 `src/ledger-spontaneous-bridge.ts` 的 `toAwaitingSpeechCandidate` 只调它；导出 `isAttemptAwaitingSpeech(ledger, ref, options?)` 是保持原签名的薄包装，`findAwaitingSpeechCandidates` 的签名也不变。Outbox 不参与「已入队」判断（`collectOutboxSourceRefKeys` / `outboxHasSourceRef` 已删除），公告被压缩丢弃后标记仍阻止重入队。`BackgroundTaskBus.hasAnnouncedTerminalForTarget` 同样只读 `attempt.speechEnqueued`。

**Phase B 硬闸（C1-08 / C1-10）。** `EnqueueAnnouncementInput.requireUnclaimed?: true` 只在 `requireUnclaimed === true` 时由账本 `enqueueAnnouncement` 执行，顺序固定为：① 完整参数校验（`atMs` 有限、`payload.speech` 非空白、`sourceRefs` 规范化、`maxEarlyRetries` 合法）→ ② 幂等键：命中且 `sourceRefs` 相同返回原公告（不抛，即使该 ref 已认领；同键不同 refs 抛原有 `AnnouncementIdempotencyConflictError`）→ ③ 逐个 `sourceRef` 检查（task/attempt 不存在则跳过），任一 attempt 已 `speechEnqueued === true` 即抛 `SpeechAlreadyClaimedError`（`taskId` / `attemptId` 字段、`name` 与 `message` 含 `taskId:attemptId`）→ ④ 写 `announce.enqueued`。拒绝时 `ledgerSeq`、Outbox 与内存视图都不变；`requireUnclaimed` 不进入公告记录。未带闸时顺序与行为保持不变（幂等命中先于参数校验）。所有 Phase B 入队点都传该闸并只对 `SpeechAlreadyClaimedError` 写含「已认领」与 `taskId:attemptId` 的审计日志、不 report、不 deliver；通用 `outbox.enqueue` 的 1:N 补播不传；`InMemoryAnnouncementOutbox` 忽略该字段。

**`recordResult` 降级（裁定 4）。** 默认入队路径（非 `enqueue:false`、非静默）在构造公告前检查该 attempt 是否已认领：命中则只写 1 条 `attempt.result`，不写 `announce.enqueued`、不入 Outbox、不抛错，并保留 `result.speech` 原值；未命中时仍 +2。Phase A（`enqueue:false`）与 Phase B 的 WAL 条数不变。

**合批兄弟可恢复（C1-06 / INV-10）。** `BackgroundTaskBus.settleLedgerEvidenceBatch` 先按 `speechEnqueued` 过滤已认领目标。running 但仍未认领的兄弟先以 Phase A 形状落盘（`recordResult(..., { enqueue: false })`，`result.speech` 不写，每个 +1 WAL），再对未认领集合带 `requireUnclaimed` 入队（+1 WAL）。已认领的 running 目标不得拖死整批：仅当该目标除它以外没有其它 running / 账本 running / 原生候选时，预检把它作为已过滤目标结束并 `continue`（否则仍按原歧义规则仅审计），且它同样写 Phase A `attempt.result`（`enqueue: false`、无 `result.speech`）；全部已认领时不入队、不 report、不挂兜底，但其中 running 目标仍写 Phase A（每条 +1 WAL）。入队遇 `SpeechAlreadyClaimedError` 时只审计、不 report、不 deliver：先取消这些未认领、非静默兄弟在原生 Phase A 时已挂的逐条回退计时器，再为整批只挂 1 个兜底计时器，正文取本批合批全文（`summary` / `verbatim` / `emotion` / `query` 与原公告 payload 一致）。到期用 `isAttemptSpeechPending`（缺省非静默口径）重过滤：为空则 no-op（0 WAL、0 report、0 deliver）；非空则以 `sourceRefs = stillUnclaimed`、`requireUnclaimed: true` 入队 1 条，成功后走既有 Phase B 交付路径 report 1 次、deliver 1 次；再次被拒只记日志后放弃，不重排、不 report、不 deliver，兄弟保持 Phase A 并继续是 INV-4 必留候选。全部 refs 在到期前已结算（认领或入队）时由账本订阅立即清除该计时器；`dispose()` 也会取消。已认领目标的句子仍可能留在合批全文里被再播一次（K-1）。

**本片无前台认领调用方。** 生产代码没有任何地方调用 `claimAttemptSpeech`。C1.1 的认领原语只保留历史 WAL 回放兼容与既有测试；Neon C1 片 2–4 已由 [ADR-0011](0011-unified-outbox-playback-settlement.md) 正式暂停 / 替代，`announce.enqueued` 是原始结果进入投递系统的唯一生产写入路径。收编路径也不再按 `consumedInTurn` 提前认领，前台复述不核销 Outbox。因此已念目标在混合轮仍可能兜底一次（at-least-once）。U2/U3 已移除 `asyncConsumedInTurn`：不再有按该字段整轮静默收编的路径；现行 T-A12 断言兜底时 `silent: false` 并保留原生回退（详见 [ADR-0011](0011-unified-outbox-playback-settlement.md)）。允许适度重复，绝不漏播。

`attempt.retry_started` 新建的 attempt 只带 `attemptId`、`state`、`processEpoch` 与 `binding`，不继承旧 attempt 的标记，重试后的新正文仍可入队一次。该标记关闭了同代次压缩后重新武装 Phase B 的 `Inv_NoDup` 缺陷；由 `tests/slice-c1.1-ledger-claim.test.ts` 的 T1/T2/T3/T4/T7/T8/T9/T10/T12 与 `tests/slice-a-async-text-protocol-removal.test.ts` 的 T-A13 验证。

### 2.5 后续演进：Slice 5–6 收口决策

Slice 5–6 在不改变上述执行 / 投递分离、单一账本与宿主显式关联的前提下，补齐 Web 自发轮与离线直连的证据链，并把宿主原生终局事件提升为执行层的即时结算依据。

**Slice 5（Web 自发轮与离线直连）：**

- **F1 完整证据透传。** Web 自发轮把本轮全部宿主证据 `evidences[]`（含 `targetId` / `kind` / `sourceKind` / `noticeId` / `isProgress` / `status`）原样交给播报口与账本，不再只传主证据或单个 `targetId`；同轮多条 `tool-jobs` 才能按各自目标结算并产出 `N:1` 合批公告。
- **F2 离线 `ledger` 直连与真实 `sourceRefs`。** `InProcessDshAgent` 在无播报连接时直接写 `ledger`，按信封 / 单目标 / 多目标三种严格匹配得到真实 `(taskId, attemptId)` 后入队 Outbox，绝不把任务结果降级成 `sourceRefs: []` 的系统公告；未命中或歧义只审计。
- **F3 `agent-message` 恒为中继进度。** `agent-message` 无论 `activeSubagents` 是否为空都标 `isProgress: true`，只允许发独立进度通告，绝不结算 attempt；终局只由 `subagent-settled` / 原生 `subagent.finished` 提供。
- **F4 `BackgroundTaskBus.adoptDispatched`。** 外部同步调用（如 `LiveOrchestrator.fallbackDsh`）返回 `asyncDispatched: true` 时，用 `adoptDispatched` 把已移交任务收编进账本与总线挂起集合（`queued → running → handed_off`，带真实 `binding`），不另造一条绕过账本的旁路。

> 注（2026-12-10）：`asyncDispatched` 已改为由宿主目标推导（见 [ADR-0010](0010-remove-async-text-protocol.md)），正文不参与该标志。

**Slice 6（原生 settled 即时落账与状态收口）：**

- **F5 原生 settled 即时落执行终态（策略 A1）。** 主会话有效 `job/settled`（排除 `teardown` / `kill` / `killed`）与 `subagent.finished`（按 `parentSessionId` 归属，`aborted` / `cancelled` / `canceled` 忽略）到达时，立即以 `recordResult(..., { enqueue: false })` 落执行终态并保留真实 `failed`；只有恰好一条本进程代次、未重试且 `binding` 目标 / 类型全匹配的执行才结算。随后自发轮正文到达时消费「已预结算、等待播报正文」登记，按真实 `sourceRefs` 与 `noticeId` 入队 Outbox（Phase B）。登记有界；重复通知或已消费的旧终态一律只审计，绝不二次入队。

> 注（2026-12-11 对齐 HEAD）：上句「忽略」只说明这些状态不进策略 A1 的 `recordResult`。`observeSubagentLifecycle` 对 `aborted` / `cancelled` / `canceled` 仍返回 `null`；它们改走原生取消通道，见 §2.6。`teardown` 仍不闭环账本。

- **F6 零候选回退。** 彻底删除无 `jobId` 时「`settledJobs` 恰好一条就认领」的 `tool-jobs` 唯一候选回退：正文提取不到 `background job <jobId>` 且没有显式 `source.jobId` 的通知不绑定任何任务；伪造 / 其他会话的 id 继续拒绝。
- **统一执行状态。** `PersistentAttemptStateV2`、`BackgroundTaskState`、`LiveTaskState` 三套重复并集收敛为 `src/task-identity.ts` 的单一 `TaskExecutionState`（`queued | running | completed | failed | cancelled | unknown`）与 `isTerminalTaskState()`；三处仅保留既有导出名作别名，不再各自维护状态表。

### 2.6 现行契约补记（2026-12-11 对齐 HEAD）

下列行为以当前 `src/` 为准，补在 §2.1–§2.5 之上。

**未绑定宿主事件收件箱（`0a08963`）。** `bindHandoff` 落盘前到达、且调用方仍有在途轮次或扇出创建窗口时，`settled` / `cancelled` / `announcement` 进入 `UnboundHostEventInbox`（`src/unbound-host-event-inbox.ts`）。容量 `UNBOUND_HOST_EVENT_INBOX_CAPACITY = 64`；同键首份保留，后来的只审计；满员淘汰最早一条。绑定成功后 `drainFor` 按到达顺序取出，`replayUnboundEvents` 先重放 `settled` / `cancelled`（相对顺序不变），再重放公告。绑定失败 `dropFor`；在途轮次归零且不在扇出窗口时整箱清空。

**批提交通知（`0a08963`）。** `ledger.subscribe()` 只在 `appendBatch` 落盘成功、内存视图与 `nextSeq` 都提交之后通知整批事件（`src/background-task-ledger-v2.ts`）。可重入写入排队，外层按 FIFO 排空；单个订阅者抛错不回滚、不阻断其他订阅者；返回的取消函数幂等。`BackgroundTaskBus` 与 `LiveOrchestrator` 的投影挂在这条通知上。

**原生取消通道（`72cbc47`，迟到取消 `b6ab41f`）。** `HostCancelledEvent`（`src/session/types.ts`）经 `DshSession.onNativeCancelled` → `setNativeCancelledHandler` → `BackgroundTaskBus.cancelNativeExecution`。来源是 `subagent.finished` 的 `aborted` / `cancelled` / `canceled`、`job/settled` 的 `kill` / `killed`，以及 `subagent-settled` 停止通知。恰好一条可取消候选、且 child/target 在账本中唯一时先 `requestCancel` 再 `confirmCancelled`。多条候选或 child/target 不唯一时只审计。确认写入失败则 `markUnknown('cancel_confirm_failed')`。还对不上可取消的已移交尝试、且仍有在途轮次或扇出窗口时先入收件箱；账本里该目标已经取消过则只审计，不再暂存。

**播报幂等冲突（`d1b8c7a`）。** 显式 `idempotencyKey` 且 `sourceRefs` 集合相同则返回已有公告；同 key、集合不同则抛 `AnnouncementIdempotencyConflictError`（`enqueue` 与账本 `enqueueAnnouncement`）。`recordResult` 在该 key 已属于一条不覆盖本次 attempt 的公告时抛同一个错。`ledger-spontaneous-bridge.ts` 的 `scopedIdempotencyKey` 按来源作用域重试，不把两条不同结果静默合并。

**`binding.refinedQuery`（`0188a72`）。** 扇出主任务把宿主 label 写入 `PersistedHandoffBinding.refinedQuery`，随 `attempt.handoff` 进 WAL。`copyHandoffBinding` 读回；`mergeBindings` 新值优先、否则保留旧值；`compact()` 的 `ledger.snapshot` 经 `copyTaskV2` → `copyAttemptV2` 同一解析保留。重启后 `resolveOfflineAttemptQuery` 在它非空时直接用它，不再看传入查询或创建时的 `task.query`；`toAwaitingSpeechCandidate` 先用 `result.query`，为空再用它，再空才用 `task.query`。

**结果写入失败（`c0e8bea`）。** `recordLedgerResult` 抛错后，`finishOk` / `finishErr` / 静默移交补 `markUnknown(..., 'result_record_failed')`。本地相位只由已提交的 `attempt.unknown` 收到 `unknown`；补写也失败则投影保持不动。`rejectCancel` 写失败的原因串是 `cancel_reject_failed`，收敛方式相同。

**部分注记、播报队列与已移交条数。** `MAX_PARTIAL_NOTES = 2`（`439e677`，`src/announcement-outbox.ts`）：`listPartialNotes()` 取最近更新、且 `remainingText` 非空的 `partially_delivered`，再按时间升序返回。降级注记正文按 `DEGRADED_PARTIAL_NOTE_MAX_CHARS = 48` 裁剪（`src/pipelines/live-session-store.ts`；超出时留 47 个码点再加省略号）。调度队列 `DEFAULT_MAX_ANNOUNCE_QUEUE = 64`（`9032dc7`，`src/app/announce-scheduler.ts`）：超出时优先淘汰最旧的非当前优先目标，全是该目标时仍淘汰队首；经 `onAnnounceOutcome` 把 Outbox 记成 `dismissed`，reason 为 `queue_overflow`。重连只恢复 `listPending()`，这条不再补播。未传 `maxAsyncPending` 时已移交任务上限 `DEFAULT_MAX_ASYNC_PENDING = 32`（`5347f47`，`src/background-task-bus.ts`）；再移交就 `expireAsync` 最旧一条并 `markUnknown`，原因串为 `等待 dsh 后台回调超时（${asyncTimeoutMs ?? 0} ms）`。`CascadeLedgerBridge` 传入 `Number.MAX_SAFE_INTEGER`，不按 32 条淘汰。

**Omni 工具回执（`5347f47`）。** 队列拒绝委派时回 `{"status":"rejected_busy","reason":"background_queue_full"}`。按轮次去重拿到已 `completed` / `failed`、但 Live 投影里已经没有该任务（`MAX_TERMINAL_TASKS = 64`）时回 `{"status":"already_finished","taskId":...}`。两种都不发 `turn.delegated`。

## 3. 兼容性、约束与不变量

### 3.1 显式不兼容 schema=1 旧账本

本决策**不做** schema 1 到 schema 2 的迁移，也不提供双读兼容。schema 1 的 `deliveryId`、`delivery.*` 事件与 `announce.jsonl` 无法表达独立的 `announceId` / `sourceRefs` / `coveredRefs`，强行迁移会把旧投递状态压进新执行模型。

打开含 `schema: 1` 的账本立即抛 `LedgerSchemaMismatchError`。升级时需停写进程，备份或清理旧 `~/.voice-agent/background-tasks.jsonl` 及遗留 `announce.jsonl`，再以空账本启动。旧 `announce.jsonl` 不再读取，`MIAI_ANNOUNCE_MAX` 不再是有效旋钮。ADR-0005 仅作为历史背景保留；当前实现契约以本 ADR 与各切片规格（Slice 1–7 实施记录）为准。

### 3.2 必须保持的不变量

- **单写者。** 同一账本同一时刻只有一个进程持锁；活进程、同 PID、跨主机、符号链接与损坏锁绝不自动接管，仅同主机已死亡进程陈旧锁经 `(dev, ino)` 互斥标记与双重核对后安全回收，正常关闭及 `SIGTERM`/`SIGINT` 按 `processEpoch` 释放。
- **单文件。** 执行事实与投递义务同写 `background-tasks.jsonl`，不再存在 `announce.jsonl` 双写。
- **执行 / 投递分离。** `PersistedAttemptV2` 不含投递字段；`announceId` 独立生成，不由 `taskId` / `attemptId` 派生。
- **不丢播。** 重启只把遗留 `queued` / `running` 收敛为 `unknown`，不丢弃任何 `pending` / `partially_delivered` 公告；静默任务不产生公告。
- **文本不推进投递。** 投递状态只由带明确身份的播放结算或显式用户控制推进；前台复述、2-gram 覆盖与逐字相同文本都不得写 `covered_foreground` / `mark_source_covered`（[ADR-0011](0011-unified-outbox-playback-settlement.md)）。
- **压缩安全。** 五条必留不变量优先于任何保留数量参数；压缩失败时原 WAL 逐字节不变。
- **INV-A9。** `bargeIn` / 非取消用户输入不取消后台任务、不丢汇报，只推迟到安静窗；仅显式取消（`isCancelRequest → cancelAll`）才允许 `cancelled` / `clearGeneration + 1`。本决策不改变这条边界。

上述边界在形式化验证与仿真中保持零违例；任何新增播报出口、回调归属分支或账本事件，都必须同时证明它不绕过 `AnnouncementOutbox`，也不破坏 `INV-A9`。

### 3.3 关键验证门禁

以下仓内真实命令全部通过（零失败、零违例）才视为合并完成：

| 门禁 | 覆盖 |
| --- | --- |
| `npm run typecheck` | 主仓 TypeScript |
| `npm --prefix packages/dsh-voice-web run typecheck` | Web 同步副本 |
| `python scripts/time-knobs.py --check` | 时间旋钮与 `docs/TIME-KNOBS.md` 一致性 |
| `npm run verify:formal` | `INV-A9` 等形式化验证 |
| `npm run verify:secrets` | 密钥与敏感信息扫描 |
| `npm run mutate` | 变异测试 |
| `npm run test:all` | 根测试、bench 与 web 全量 |
| `npm run sim` | 仿真 |
| `npm run sim -- --explore --runs 500` | 500 轮探索仿真 |

以上列表以仓库当前 `package.json` 与 `scripts/` 为准。若存在与本次变更无关的既有上游失败，必须原样列出并说明归属，不得掩盖或改写为通过。

针对性用例至少覆盖：

- `tests/announcement-outbox-v2.test.ts`：Outbox 状态迁移、合批覆盖与幂等。
- `tests/background-task-ledger-v2.test.ts`：schema、事务、回放与 delta 回滚。
- `tests/ledger-v2-bus-cascade.test.ts`：总线与 Cascade 的原子结算。
- `tests/ledger-v2-outbox-wiring.test.ts`：全部播报出口回写 Outbox。
- `tests/ledger-v2-host-correlation.test.ts`：`subagent.started` / `subagent.finished` 与 `tool-jobs` 关联。
- `tests/ledger-v2-no-guessing-singleflight.test.ts`：删除猜测、single-flight 与租约。
- `tests/ledger-v2-compaction.test.ts`：必留集合、原子替换与自动压缩。

最终以 `npm run test:all` 与上述整仓门禁的全量结果为准；针对性用例只用于定位，不替代整仓终检。
