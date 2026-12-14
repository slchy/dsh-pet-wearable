# 状态机一览

以**当前代码**为准（2026-12-14）。设计决策见 [ADR-0001](adr/0001-app-layer-and-pet.md)、
[ADR-0002](adr/0002-virtual-time-simulator.md)、[ADR-0003](adr/0003-deterministic-kernel.md)、
[ADR-0004](adr/0004-flattened-pipelines.md)、[ADR-0005](adr/0005-persistent-background-task-ledger.md)（v1 归档）与
[ADR-0006](adr/0006-ledger-v2-outbox-correlation-compaction.md)（现行后台账本 v2）、
[ADR-0011](adr/0011-unified-outbox-playback-settlement.md)（统一 Outbox 投递与播放结算）；
与本文件冲突的地方已在各自文件里标注取代关系。

这份文档回答四个问题：每台机器有哪些状态、什么事件推动它、转移条件是什么、
**谁持有它、谁驱动它**。第 6 节是一条对话从开口到播完的完整时序。
第 7–11 节是后来收成显式相位的几台机器，以及它们共同守的不变量。

## 0 唯一真相

同一件事只允许有一个模块持有；其他模块通过下面这些入口**读**，不复制。

| 事实 | 唯一持有者 | 读法 |
|---|---|---|
| 话筒归谁 | `AppSession.floor`（`FloorArbiter.owner`） | `floor.busy` / `floor.owner`；宠物经 `PetWorld.floorBusy` 与 `floorTaken` 输入得知 |
| 当前相位 / 轮次 / 代次 | `kernel.ts` 的 `dialog` 区域（`KernelRuntime.state.dialog`）；`DialogFsm` 只是它的**薄门面** | `DialogFsm.ticket()` 读 `runtime.state.dialog.ticket` → `{no, gen, baseCommitSeq?, startedAtMs?}`；上游取消、迟到回调一律拿票据比对（`isStale` / `isCurrent`）。内核意图的唯一执行路径是 `KernelRuntime.dispatchAndApply` + `DialogRuntime.attachPorts`（`stopDeviceAudio` / `invalidateTurn` / `abortEngine` / `settleTurn`）；`SessionCore` 不另发插话的 `audio.stop` |
| 播放进度 | 内核 `playback`（`sentMediaMs` / `playedAtMs`） | `devicePlayed` 写入 `playedAtMs`，但只在本轮**已经出过回答音频**（或此前从未有任何一轮出过回答音频）时认领；开轮后、首块音频前收到的回执是上一轮迟到的，丢弃。`TurnRunner.playedSeen` 只打断「等到估算时长下限」的等待环，不算第二套 heard。结算仍只走 `settleTurn`；`DialogFsm` 只收 `audioDone(ticket)` |
| 这一轮听到多少 / 少听没少听 / 该不该回注 | `kernel.ts`（`step()` 的 `settleTurn` 意图；`stale` 归 `dialog` 区域、`truncated` 归 `playback` 区域） | `TurnRunner` 只喂事实（`audioSent` / `devicePlayed` / `ticketInvalidated` / `turnEnded`），结算数字**不许自己再算一遍**；回注口气 `inject` 三态（`spoken` / `unspoken` / `none`）也**只在这里算一次**；历史档案对账用 `scripts/kernel-replay.ts`。**因果旧段拦截唯一归口在 `kernel.ts::isPreTurnCommit`**（`kernel.isCausallyStale` 与 `SessionCore` 都调它；`voice-session.ts` 不再保留 `fromPreTurnSegment` 副本） |
| 这一轮先由谁答 | `turn-router.ts::routeTurn()`（纯函数，判据与引擎实现无关）；`live` 另由车道健康度与 omni 自己的 `tool_call` 决定 | `CascadeAgent` / `FrontedAgent` 问 `routeTurn()`。`TurnRunner` 不判，也不按 `reply.audio` 分叉：它只消费 `respond()` 的 `EngineEvent` |
| 上一轮谁答的 / 少听没少听（路由与回注要读） | `FrontedAgent.ledger`（`ConversationLedger`，只记已结束的轮次） | `lastAnsweredLane()` 给 `routeTurn()` 的 `lastLane`；`pet` 轮不算"答过用户"。`KernelPorts.settleTurn` 把后验的 `truncated` 与 `endedAtMs` 按 `{no, gen}` 精确回写（`ConversationLedger.reconcileOutcome`）；重连时 `DialogRuntime` 用 `agent.lastLedgerLane()` 播种 `initialKernelState` 的 `lastLane`，两份账不漂 |
| 判停中的文本 | `UtteranceAssembler`（`pendingText`） | 上层只在 `onUtterance` 拿到整句，拿不到半句 |
| 快车道闸门 | `FrontedAgent.innerMode`（`pass` / `buffer` / `drop`） | dsh 的流式增量按闸门决定直通、缓冲还是丢弃 |
| 委派回执 | `TurnRunner.receipt`（+ `receiptPlaying` / `firstAudioSeen`） | 出声前锁存票据，`receiptStarted(ticket)` / `receiptEnded(ticket)` 由内核按 `{no, gen}` 核对。自然播完先在 `this.receipt === current` 时把引用清掉，再 `receiptEnded`。过期票是空操作 |
| 宠物状态 | `PetSession.state`（`PetState`） | 纯函数 `brain.step` 产出；执行器无判断 |
| 后台汇报什么时候开口 | `AnnounceScheduler`（[`src/app/announce-scheduler.ts`](../src/app/announce-scheduler.ts)）的队列 + `AnnounceFsm.phase`（`empty` / `queued` / `opening_mic` / `speaking` / `deferred`）+ 四道闸；持久化唯一真相在 `AnnouncementOutbox`（`FileBackgroundTaskLedgerV2.outbox` / `InMemoryAnnouncementOutbox`，见 [ADR-0006](adr/0006-ledger-v2-outbox-correlation-compaction.md)）；Pure Live 的开口结果在 `speakAnnounce`。**播报状态机与调度已从 `src/app/dialog.ts` 独立抽取**（`AnnounceFsm` + `AnnounceScheduler`），`DialogRuntime` 只作对外门面委托 | `queue.length > 0` → 宠物闸门 `floorFree` 不通过（`announcePending`），宠物自己不说话；`announce` 抢不动 `reply`。开口三态见 §5.7：`spoken` / `defer`（排回队首）/ `fallback`（`allowTtsFallback !== false` 时逐字 TTS，再静默回注；Pure Live 只展示文字）；清空时尚未开始的条目另结算 `dropped`，`speakAnnounce` 抛错只记失败并保持 `pending`，所有播报出口统一经 `outbox.recordAttempt` 回写。`AnnounceFsm`、纯决策函数与耦合不变量由 [`tests/announce-fsm-verify.ts`](../tests/announce-fsm-verify.ts) 和 [`tests/fsm-verify.ts`](../tests/fsm-verify.ts) 纳入 `npm run verify:formal` 穷举验证（可达状态空间 + **INV-A1..A9** + **INV-S1-5** + **INV-S7-1..3**）。见 §5.5 |
| 后台任务跑到哪 | 持久化唯一真相在 `FileBackgroundTaskLedgerV2`（[ADR-0006](adr/0006-ledger-v2-outbox-correlation-compaction.md)），内存投影在 `BackgroundTaskBus`，由 `ledger.subscribe` 在批提交后驱动（单一六态 `TaskExecutionState`：`src/task-identity.ts`） | `queued → running → completed \| failed \| cancelled \| unknown`。同一 `turnNo` 上 `early_rule` 与 `tool_call` 去重，还在排队时 `tool_call` 升级查询；`fallbackDsh` 异步移交经 `adoptDispatched` 收编；宿主原生 `job/settled` / `subagent.finished` 的完成或失败按策略 A1 立即落执行终态（`enqueue: false`），`aborted` / `cancelled` / `canceled` 与 `job/settled` 的 `kill` / `killed` 走 `onNativeCancelled`，不进 A1；自发轮正文 Phase B 入 Outbox；结果入队由单一持久标记 `speechEnqueued` 表示，生产唯一写路径是 `announce.enqueued`；`attempt.speech_claimed` / `claimAttemptSpeech` 冻结为历史 WAL 回放兼容（[ADR-0011](adr/0011-unified-outbox-playback-settlement.md)），已念目标仍可能兜底一次（U2 起不再读 `asyncConsumedInTurn`，U3 已彻底删除该字段，按非静默收编）；`memory_silent` 不进去重表也不播报。插话不取消，显式取消才停，迟到结果不再汇报。见 §5.7 |
| 后台播报投递到哪 | `AnnouncementOutbox`（`pending` / `partially_delivered` / `delivered` / `dismissed`） | 目标口径为只由带明确投递身份的播放结算事件或显式用户控制事件推进；U1 已落地 `PlaybackSettlement`（含 `generationComplete`）与 `settlePlaybackToDeliveryOutcome` 纯函数并彻底移除全部纯文本永久核销（前台正文、2-gram 覆盖、逐字复述均不改投递态）。U2 已落地前台显式绑定：`PlaybackDeliveryBinder` 按 `{no, gen}` 把 `announceId` 绑定到本轮，`reconcileTurnOutcome` 用同一份 `PlaybackSettlement` 结算，`pending` 公告同时投影到当前连接 `AnnounceScheduler` 空窗补播；根管线拔除 `asyncConsumedInTurn` 静默裁决，并删除孤儿 `mark_source_covered` effect 与 `coverSources` 解释器。空窗调度本身仍沿用既有无票据 `recordAttempt` 结算（见 §5.5、§5.7）；`markSourceCovered` / `coveredRefs` 仅保留接口与单测、无生产调用方，U4 实际走 Outbox `enqueue` + `sourceRefs` + `PlaybackDeliveryBinder` + `recordAttempt` 闭环（结构化 `voice_report.entries[].source_ids` / `reportItems`、逐条独立 Outbox 拆分、Live/Cascade 路径 A 前台绑定、`resumeFront` 续播均已落地；仅设备级 `playback_progress` 播放游标仍为后续规划）。U3 已把 Web `InProcessDshAgent.toView()` / `legalAsyncTargets()` 的 `asyncDispatches` 对齐仓根口径（首次出现顺序、完整去重、带 `childId` / `parentSessionId` / `label`，保留单目标兼容字段），并彻底删除仓根与 Web 的 `asyncConsumedInTurn`。见 [ADR-0011](adr/0011-unified-outbox-playback-settlement.md) |
| 这一轮的出话泵 | `TurnRunner` 持有的那一个 `FastVoiceEngine` | `run()` 只 `for await` `respond()`。`VOICE_PIPELINE=live\|cascade` 启动时二选一，会话内不换泵。见 §5.9 与 [ADR-0004](adr/0004-flattened-pipelines.md) |
| omni 车道状态 | `VoiceConnection.omni`（`OmniShadow.state`：`idle`/`connecting`/`ready`/`busy`/`broken`） | `FrontedAgent.audioLane.willServe()` / `explain()`；宿主只经这两个入口读，不复制状态 |
| omni 那一份音频归谁 | `OmniShadow.claimedResp`（认领时绑定） | `AgentAudioAnswer.chunks` / `transcript()` 的闭包；**不许事后去 `resp` 里找**（见 §5.6） |
| 有声 / 连续静音 | `EnergyGate` 产出的 `AudioFrame`（`voiced` / `silenceMs` / `tsMs`） | 生产装配 `voiceDebounceFrames: 2`。`addFrame` 把这三字段原样交给 `SilenceTriggers`（`alreadyDebounced: true`），不再做第二套两帧去抖。见 §4 |
| 句边界相位 | `UtteranceAssembler._phase` + `evalEpoch` | 上层只在 `onUtterance` 拿到整句。`disposed` 是唯一吸收态。见 §4 |
| 开麦 | `VoiceConnection.micPhase` | 只经 `enterMic`。`closed` 之后不再出来。见 §8 |
| 浏览器客户端 | `createVoiceClient` 里的 `ClientPhase` + `startGen` | 清理只走一次 `teardown()`。见 §10 |
| DSH 主会话 | `DshSession.openSessionId` + `turnPhase` | 对不上主会话的事件只进 `TaskBoard`。进程代次是 `procGen`。见 §7 |
| 后台总线的会话代 | `BackgroundTaskBus.sessionEpoch` | 重连后同号 `turnNo` 不互相挡住 |

> **两个「封段」旋钮不是一回事**：`VOICE_COMMIT_MS`（20 ms）只让 **omni 车道**起跑
> （`omni.seal()`），`VOICE_STT_COMMIT_MS`（150 ms）才请 **ASR** 封段解码
> （`stt.commit()`）。两份档案事件用 `asr.commit.lane_seq` 配对，序号不混用。

> 播放口径：**估算时长是下限，设备回执只能延后**。真机上见过设备在「最后一批字节收到」
> 就报 `played`（4.58 s 音频 1 s 回执），按它收尾会把尾音那段插话窗口关掉。

> 「话筒」这条有三个历史坑，都已经收进 `FloorArbiter`：①`user` 不可抢占，所以
> `userFinal()` 里直接 `claim('reply')` 永远失败，话筒会卡死在 `user`（改用
> `handoff('user','reply')`）；②`AppSession.speaker` 曾是一份影子状态，与仲裁器重复；
> ③`syncFloor()` 曾试图「同步」两者，但它只是恒等式，什么都没做。②③已删除。

### 时钟与代次

三把尺子不混用（[ADR-0003](adr/0003-deterministic-kernel.md)）：

| 尺子 | 载体 | 用来判 |
|---|---|---|
| 因果 / 代次 | 下表这些序号 | 先后、过期、跨连接串台 |
| 媒体时间 | `AudioFrame.tsMs`、字节 / 采样率 | 起止、静音累计、`heardMs`、`truncated` |
| 墙钟 | 注入的 `clock.now()` / `clock.after` | 网络、RPC、握手、拍照、看门狗 |

跨 `await`、定时器、socket 回调、子进程 stdout 的恢复点，第一行核对「出生代次还在，且没进吸收态」。对不上就返回。

| 代次 | 持有者 | 挡住什么 |
|---|---|---|
| `procGen` | `DshSession` | 旧进程的 `close` / `error` / 2 s 强杀 |
| `openSessionId` | `DshSession` | 子会话事件写进主轮 `assistantText` 或提前 `idle` |
| `tailSwallow` | `DshSession` | 旧轮那条不带轮号的 `idle` / `turn/start` |
| 票据 `{no, gen, baseCommitSeq?}` | 内核 `dialog.ticket` | 上一轮迟到回调；插话作废排队轮 |
| `commitSeq` | 内核 `input` | 开轮前旧段（`isPreTurnCommit`） |
| `evalEpoch` + `seq` | `UtteranceAssembler` | 挂起的 `evaluate` / `rearmFromSpeakingMore` |
| `wsGen` | `QwenRealtimeAsr` / `AliyunAsr` / `OmniTts` | 旧 socket 的 open / message / close |
| `startGen` | 浏览器 `VoiceClient` | `start()` 里还停在 `await` 的那一次 |
| `sessionEpoch` | `BackgroundTaskBus` | 重连后的同号后台任务 |

`OmniShadow` 这条连接不重连。吸收态是 `broken`，清理只走 `teardown()`，没有自己的 `wsGen`。

### 接线检查清单

「唯一真相」成立的前提是**包装层不吞东西**。2026-11-16 的只读审计抓到三处断点，
当时单测全绿、生产没接上，所以这三条各要有一条按生产装配跑的测试：

| 断点 | 现状 | 测试 |
|---|---|---|
| `beginTurn` / `audioStarted` / `audioDone` 都在 `TurnRunner.run` 里发生，`DialogRuntime.dispatch` 看不到 | `TurnRunnerOptions.onState` 在这三次转移后各回调一次，`DialogRuntime` 接到 `notifyState()` | `tests/wiring-floor-cancel.test.ts` 第一条 |
| `trackActivity` 只在方法存在时透传，内层没有 `cancelTurn` 就整条断面 | 已改成 `Proxy` 自动转发（`reply` 单独包一层，第四参 `turn` 原样带上） | 同文件第二条 |
| 票据在 `FrontedAgent` 内部换成 `localGen` 就丢了 | `delegate` / `abandon` / `startInner` 都带票据，`inner.reply(..., { ticket })` | 同文件第二条 |
| 内核声明的意图没人执行（端口没绑），或旁路又发一份 | `DialogRuntime` 用 `KernelRuntime.attachPorts()` 绑生产端口，`DialogFsm` / `TurnRunner` 全走 `dispatchAndApply()`；`commitSeq` 因果屏障单通道；`settleTurn` 按 `{no, gen}` 回写账本 | `tests/kernel-effects-wiring.test.ts` |

## 1 DialogFsm —— 一轮对话的生命周期（内核门面）

**持有**：`SessionCore.fsm`，但它只是 [`kernel.ts`](../src/kernel.ts) +
[`kernel-runtime.ts`](../src/kernel-runtime.ts) 的**薄门面** —— 真正的状态在
`KernelRuntime.state.dialog`，本类不再持有 `turn` / `gen` / `endAfterSpeech` /
`receiptOnly` / `lastWhy` 的第二份，只把方法调用翻译成 `KernelEvent` 并读快照。

**驱动**：`SessionCore`（ASR 整句、插话、模型要求结束）与 `TurnRunner`
（开轮、首块音频、音频结束）。两者都只是往**同一个** `KernelRuntime.dispatchAndApply()` 喂事件，
所以相位与账本不会各算一份。

### 状态

| 状态 | 含义 |
|---|---|
| `listening` | 话筒在手，等用户说话 |
| `awaiting_shot` | 已答应「拍张高清的」，等图到手再开这一轮 |
| `thinking` | 一轮已开，等上游（dsh / 快车道）出结果 |
| `speaking` | **有声音在播**。可能是答案的首块音频，也可能只是委派轮的回执（靠 `receiptOnly` 区分） |
| `ending` | 要收尾了（模型说了再见），本轮播完就关 |
| `closed` | 吸收态：连接已断，任何迟到回调都不得把状态拉回去 |

> `speaking` 的含义是「**用户这会儿听得见东西**」，不是「答案开始了」。委派轮那句回执
> （「我看看。」）也占这个状态 —— 判据是**有没有声音**，不是「有没有在等模型」，否则
> 用户听完回执说「不用了」会被当成同一句的下文合并，而不是插话。

### 事件与转移

| 事件 | 从 | 到 | 条件 / 副作用 |
|---|---|---|---|
| `beginTurn()` | `listening`、`awaiting_shot`、**`thinking`** | `thinking` | 内核铸新票（`no = turn + 1`，`gen` 不变，锁存 `baseCommitSeq` / `startedAtMs`）；在 `ending`/`closed` 时返回 `null`，调用方放弃这一轮 |
| | | | **`thinking` 是合法前驱**：用户在模型还在跑的时候又说了一句 → 新票据让旧票过期，旧轮的结果被 `isStale` 丢弃。**这就是「出声前吸收窗口」的实现方式**，真机上一半的句中停顿都走这条路。以前这里记成「⚠ 调度 bug」（注释写着「串行队列保证不会到这里」），是**错的** —— 按注释去「修」它，等于取消吸收窗口 |
| `beginAwaitShot()` | `listening` | `awaiting_shot` | 不在 `listening` 时返回 `null` |
| `abortAwaitShot()` | `awaiting_shot` | `listening` | 代次不变 |
| **`receiptStarted(ticket?)`** | `thinking` | `speaking` | 置 `receiptOnly`。带了票据时内核 `acceptsReceiptTicket`：当前票非空，且 `causal.isStaleTicket` 为假（`no` 与 `gen` 一起比）。过期票、或不在 `thinking`，返回 `false`，这一轮不出声。`beginTurn` 开新轮时无条件把 `receiptOnly` 清成 `false` |
| **`receiptEnded(ticket?)`** | `speaking` 且 `receiptOnly` | `thinking` | 过期票，或 `receiptOnly` 已经清掉：空操作，相位不动。回执被真音频顶掉后再调也是空操作 |
| `audioStarted(t)` | `thinking` | `speaking` | 票据须 `{no, gen}` 都对上当前轮；**清 `receiptOnly`**（真音频接管）。**触发点是首块音频要下发的那一刻**（`turn-runner` 的 `emit()` 里，紧挨着 `sendAudio`），不是回复文本到达时 |
| `audioDone(t)` | `thinking`、`speaking` | `endAfterSpeech ? ending : listening` | 本轮相位的收尾出口。票据对上才走，并清掉 `receiptOnly`。回执自己播完走 `receiptEnded`（回 `thinking`），不走这里。`turnEnded` **不改** `dialog.phase`，只结算 `playback` 与 `ledger` |
| `requestEnd()` | `listening`、`awaiting_shot` | `ending` | 在 `speaking`/`thinking` 只置标志，让告别语播完 |
| `bargeIn(why, commitSeq?)` | **仅** `speaking`（含回执那段） | `listening` | 先过因果屏障：带 `commitSeq` 时 `kernel.ts::isPreTurnCommit` 判「开轮前录的旧段」，是旧段就不算插话（相位不动、返回 `false`）。成立时 `gen += 1`（作废排队轮次）→ 清 `receiptOnly` → 内核按序声明 `stopDeviceAudio`、`invalidateTurn(ticket, 'bargeIn')`、`abortEngine('barge_in')`；播放区还挂着这一轮时再追加 `settleTurn`（当场按媒体游标结算），由 `KernelRuntime.dispatchAndApply()` 经 `KernelPorts` 各执行一次 —— 没有播放残留时只有前三条 |
| `close()` | 任意 | `closed` | 宣告这一轮作废（内核发 `invalidateTurn(ticket, 'closed')`）→ 清票 |

票据 `{no, gen, baseCommitSeq?, startedAtMs?}` 是**唯一的轮次令牌**：`no` 每轮 +1，
用来丢上一轮迟到的回调；`gen` 只在插话时 +1，用来作废还排着队的轮次；
`baseCommitSeq` 是开轮瞬间锁存的因果水位线（见 `causal.ts`）。

**上游取消只有一个落点，入口按装配分两种**：

| 装配 | `invalidateTurn` 怎么走到 `agent.cancelTurn` |
|---|---|
| 生产（`DialogRuntime`） | `KernelRuntime.attachPorts()` 绑的 `ports.invalidateTurn(ticket, reason)` → `TurnRunner.invalidateTurn(ticket, reason)` → `agent.cancelTurn(ticket)`。看见 `fsm.runtime.ports !== null` 时 `TurnRunner` **不再订阅** `fsm.onInvalidate` —— 两条都订就是同一条意图解释两遍（`cancelTurn` 联动 `detachTurn` 会让 dsh 丢答案） |
| 裸跑 `TurnRunner`（单测 / 离线，没有端口） | 没人执行内核意图，`TurnRunner` 退回订阅 `fsm.onInvalidate`。它本身也只由内核那条 `invalidateTurn` 意图触发（`DialogFsm` 的订阅只看 `effects`，不按事件名重算） |

两条入口都落在同一个 `TurnRunner.invalidateTurn`：严格按 `{no, gen}` 比对 + 幂等。
所以「插话」和「连接结束」走的是同一条取消管道。**「快车道胜出后掐掉慢车道」不走这条**
——那是 `FrontedAgent.commit()` 里的 `cancelInner(ticket)`，属于同一轮内部的分支切换，
不是轮次作废。

### 出声前的吸收窗口 = `thinking → thinking`

用户说完一句、模型还在跑（`thinking`），这期间他**又开口**，实际发生的是：

1. ASR 定稿 → `SessionCore.dispatch` 的 `utterance` 分支 —— 它**不检查当前相位**
2. `fsm.beginTurn()`（生产里的调用点在 `TurnRunner.run` 开头）→ 内核 `beginTurn` 铸新票
   （`no + 1`，`gen` 不变；同一轮谱系内沿用上一张票的 `baseCommitSeq` / `startedAtMs`），
   顺手结算还留在播放区里的上一轮（有残留音频时才发 `settleTurn`）→ `thinking → thinking`
3. 旧票不再是「当前轮」：`isCurrent(ticket)`（`no` 已前进）为假，旧轮的结果回来时
   一个字都不下发。`DialogFsm.isStale` 只比 `gen`，插话那次才 +1，这里不动 ——
   **`beginTurn` 自己不发 `invalidateTurn`**（只有 `bargeIn` 与 `closed` 发），
   所以它只让旧轮的输出作废，不去取消旧轮的上游。下发侧用 `TurnRunner.isTurnDead`：
   `isStale(ticket) || !isCurrent(ticket)`，`no` 或 `gen` 对不上都停
4. 快车道也不会走 `commit` → **不写进对话历史**

效果等价于「合并后重答」，但**实现是新轮取代旧轮**，不是把两段文本拼起来。

**为什么这条值得单列**：它就是「延迟越低、越容易被句中停顿切开」的那个吸收窗口本身，
却长期只在一句话里被提到，既没进事件表也没进审计。`beginTurn()` 里那句
「串行队列保证不会到这里」的注释曾经把这条正常路径记成调度 bug —— 按它去「修」，
等于取消吸收窗口。

**还没做的审计**（`fsm-trace`）：被取代的轮次（票 `no` 小于当前轮、且没有 `turn.end`）
不得出现 `tts.first` 或下行音频。真机上「半句当整句答」如果还在发生，先查这里。

### TurnRunner：回执、死票、旁白

`speakReceipt` 出声前读 `fsm.ticket()`，`receiptStarted` 失败就一句都不发。
`holdReceipt` 按音频时长占住 `speaking`，循环里看见 `cancelled` 或 `fsm.state === 'closed'` 就停。
醒来之后：

1. 仅当 `this.receipt === current` 时把它置成 `null`。悬空的旧回执不能清掉下一轮的引用，
   也不能让几秒后的正式回答误判「回执还在念」再发一条 `audio.stop`。
2. `receiptEnded(receiptTicket)`。票是出声时锁存的那张；内核按 `{no, gen}` 丢掉过期票。

`run()` 的 `finally` 先 `cancelActiveReceipt()`，再 `audioDone`。这样晚醒的 `holdReceipt`
只能拿旧票去 `receiptEnded`。失败轮也走同一个 `finish('failed')` 出口：`turnEnded` 与
`turn.report` 照发，不会把 `ledger.lastSettled` 停在上一轮，也不会让播放区挂着旧票。

`isTurnDead` 用在 `emit`、`respond` 循环和播完等待上。`speakCanned` 的合成循环与播完等待
同样看见 `fsm.state === 'closed'` 就停，不再往已关的连接上送字节。

**`played` 回执没有轮次号，归属只能按播放事实判。** `devicePlayed()` 先要求设备声明
`played` 且有在途轮次；本轮还没出过回答音频、而此前已经有轮次出过回答音频时，这条回执
只可能是上一轮的迟到回执，直接丢弃。它只置 `playedSeen` 让等待环在估算时长之后提前结束，
并只在 `ownsPlayback(ticket)` 时喂内核 `devicePlayed`。`turnEnded` 清空播放区之前，
`finish()` 已经把这一轮的 `played_ms` 读走，所以迟到的回执不会写进下一轮的报告。

**旁白令牌的所有权只在真正开始执行时转移。** `speakCanned` / `speakAudioAnswer` 先把
令牌放进 `queuedCanned`，轮到它在 `speechChain` 上执行时才认领 `this.canned`。
`cancelCanned()` 会标记所有排队项，但只有活动令牌负责 `audio.stop`、已播时长与残句；
排队项轮到执行时看见 `cancelled` 直接退出，不调 TTS，也不冒领残句。活动令牌已经
`cancelled` 后重复取消是空操作，不会重复发 `audio.stop`。`speakReceipt()` 同样把
`queuedCanned` 当同一条下行通道占用，避免回执插进排队旁白前面。

### PhotoInbox

**持有**：`DialogRuntime.photos`。`dispose()` 把 `disposed` 置上，取消在等的那一张
（`cancelled`），并拆掉兜底定时器。之后 `request()` 直接返回 `cancelled`，不再武装新定时器。
`DialogRuntime.dispose()` 会调到它；`enqueueTurn` 的串行链入口同时看 `disposed` 和
`fsm.state === 'closed'`。

```mermaid
stateDiagram-v2
    [*] --> listening
    listening --> awaiting_shot : beginAwaitShot()
    awaiting_shot --> listening : abortAwaitShot()
    listening --> thinking : beginTurn()
    awaiting_shot --> thinking : beginTurn()
    thinking --> thinking : beginTurn()（用户又说了一句 → 新票取代旧轮）
    thinking --> speaking : audioStarted(t)
    speaking --> listening : audioDone(t) / bargeIn()
    thinking --> listening : audioDone(t)
    thinking --> ending : audioDone(t) [endAfterSpeech]
    speaking --> ending : audioDone(t) [endAfterSpeech]
    listening --> ending : requestEnd()
    awaiting_shot --> ending : requestEnd()
    ending --> [*]
    listening --> closed : close()
    thinking --> closed : close()
    speaking --> closed : close()
    awaiting_shot --> closed : close()
```

## 2 FloorArbiter —— 话筒

**持有**：`AppSession.floor`（`src/app/session.ts`），无论宠物开不开都建。
**驱动**：`TurnRunner.onState`（每轮的三次转移后回调）→ `DialogRuntime.notifyState` →
`AppSession.onDialogState(state)`；`turnStart()`/`turnEnd()` 留给模拟器与直接调用方；
`PetSession` 只管申请，不参与仲裁。

> `notifyState` 有去重（状态没变就不回调），所以**必须**在那三次转移之后各通知一次。
> 只在 `dispatch` 末尾和 `onTurnFinished` 通知时，一轮从头到尾只看到 `listening` 一个状态，
> `release('reply')` 永远不执行 —— 这是审计抓到的 P0-1。

状态就是「谁占着」：`null | user | reply | announce | pet | reflex`。

| 占用者 | 可被谁抢 |
|---|---|
| `user` | 无（用户永远优先） |
| `reply` | `user` |
| `announce` | `user`、敲击（应用层转成 `reflex`/`dismiss`） |
| `pet` | `user`、敲击；`announce` 不抢（等它播完） |
| `reflex` | 任何人 |

| 事件 | 条件 | 结果 |
|---|---|---|
| `acquire(who)` | 空着，或已是同一个人 | 拿到，`true` |
| `acquire(who)` | 按上表可抢 | 换人，`true` |
| `acquire(who)` | 不可抢 | `false`，调用方按 `floorTaken` 处理 |
| `handoff(from, to)` | 当前确实是 `from` | 直接换成 `to`，**不走抢占表** |
| `release(who)` | 当前是 `who` | 清空；不是则 `false` |

`handoff` 存在的唯一理由：`user` 不可抢占，而一轮结束时话筒必须从 `user` 交到 `reply`。
没有它就只能靠影子状态糊过去，那正是被删掉的 `speaker`。

`userPartial()`（`src/app/session.ts`）在 `claim('user')` 成功后调用 `armUserFloorLease()`：`clock.after(5_000)`。到期时若会话未关且话筒仍是 `user`，就 `release('user')`。已经是 `user` 时 `acquire` 仍返回 `true`，后续 partial 会先清再重挂这 5 秒。`userFinal()` 以及话筒离开 `user` 时清掉租约。超时是字面量 `5_000`，没有单独的命名常量。

FSM 状态到话筒的映射（`AppSession.onDialogState`）：

| FSM 状态 | 话筒 |
|---|---|
| `thinking` | `reply`（从 `user` 移交） |
| `speaking` | `reply`（整段播放都算应答在说话） |
| `listening` / `ending` / `closed` | 释放 `reply` |
| `awaiting_shot` | 不动（用户随时可以说话，话筒本来就该空着） |

```mermaid
stateDiagram-v2
    [*] --> 空闲
    空闲 --> user : acquire(user)
    空闲 --> reply : acquire(reply)
    空闲 --> pet : acquire(pet)
    空闲 --> announce : acquire(announce)
    空闲 --> reflex : acquire(reflex)
    user --> reply : handoff(user, reply)
    user --> 空闲 : release(user)
    reply --> user : acquire(user)
    reply --> 空闲 : release(reply)
    announce --> user : acquire(user)
    announce --> reflex : acquire(reflex)
    announce --> 空闲 : release(announce)
    pet --> user : acquire(user)
    pet --> reflex : acquire(reflex)
    pet --> 空闲 : release(pet)
    reflex --> user : acquire(user)
    reflex --> reply : acquire(reply)
    reflex --> pet : acquire(pet)
    reflex --> announce : acquire(announce)
    reflex --> 空闲 : release(reflex)
```

## 3 PetBrain —— 主动开口

**持有**：`PetSession.state`（`PetState`，不可变，`brain.step(state, input)` 换成新值）。
**驱动**：设备事件与定时器经 `PetSession` 归一成 `PetInput`；`PetExecutor` 只执行
状态机产出的命令，不做判断。

`PetState` 四个字段：`world`（时钟、在戴、离场、话筒忙不忙、最近记录）、`engagement`
（当前这次主动开口，`null` = 没在开口）、`fired`（已触发候选的去重键）、`seq`（编号）。

主动开口是一个**阶段子机**：`look`（看一眼）→ `compose`（想说什么）→ `listen`（开麦等首帧）
→ `speak`（说）→ `await`（等回话）。每个阶段都有隐含的 `timeout`，报回结局用 `next`/`end`。

| 层 | 内容 |
|---|---|
| L1 顶层 | 戴上了吗、话筒空不空、够不够久 → 这次要不要开口 |
| L2 阶段子机 | 上面五段，每段登记「什么输入、什么结局」 |
| L3 决断表 | 阶段 × 打断（用户开口、敲击、话筒被占、离场）→ 继续 / 跳过 / 结束 |

```mermaid
stateDiagram-v2
    [*] --> 闲置
    闲置 --> 看一眼 : 候选触发（戴上、久无对话、话筒空闲）
    看一眼 --> 想说什么 : 图到手 / 不需要图
    想说什么 --> 开麦 : 想说的话要等回应
    想说什么 --> 说话 : 有话说
    开麦 --> 说话 : 首帧上行（用户在）
    开麦 --> 结束 : 超时没等到人
    说话 --> 等回话 : 说完
    说话 --> 结束 : 被用户打断 / 话筒被抢
    等回话 --> 结束 : 回话结束 / 超时
    看一眼 --> 结束 : 用户开口
    想说什么 --> 结束 : 用户开口
    结束 --> 闲置
```

## 4 UtteranceAssembler —— 判停

**持有**：`voice-session` 的 `assembler`（`src/utterance-assembler.ts`）。
**驱动**：ASR 定稿（`addSentence`）、声学帧（`addFrame`）、预测器入口（`src/turn-judge.ts`；默认把 PCM transfer 到 `src/turn-judge-worker.ts` 的 Worker 线程做 ONNX 声学判停，`TURN_JUDGE_MODE` 缺省为 `worker`，显式 `inline` 时回退主线程）、定时器。
预测器特征在 `src/whisper-features.ts`，模型由 `src/runtime/turn-judge-bootstrap.ts` 的
`loadSharedTurnJudge()` 进程级加载并预热；`TURN_JUDGE_MODEL`（兼容 `SMART_TURN_MODEL`）指定路径。
相位只有 `setPhase` 能写；`disposed` 写进去之后 `setPhase` 直接返回。

| 状态 | 含义 |
|---|---|
| `idle` | 没有待判文本。`flush()` 把整句交出去之后回到这里 |
| `armed` | `addSentence` 已并入文本，静候窗定时器在走 |
| `judging` | `evaluate(seq, evalEpoch)` 正在跑 |
| `extending` | 静音闸 / 短碎片 / `p` 说没说完，再等一拍 |
| `speaking_more` | 缓冲文本还在，又收到去抖后的有声帧。在途 `evaluate` 必须让位 |
| `rearming` | 离开 `speaking_more` 之后，先等在途 ASR 解码，再决定要不要 `evaluate` |
| `disposed` | 吸收态。`addFrame` / `addAudio` / `notePartial` / `addSentence` / `flush` 入口直接返回 |

`seq` 在 `addSentence` / `flush` / `dispose` 加一，只跟文本边界走。
`evalEpoch` 在 `handleVoiced` / `addSentence` / `flush` / `dispose` 加一：重新开口不改 `seq`，
但必须作废已经挂在 `await` 上的那一趟。每次 `await` 之后走 `isStaleEval`：
`disposed`、`speaking_more`、`idle`、`seq` 变了、`evalEpoch` 变了、或缓冲被清空，都退出。
`rearming` 本身不算失效相位 —— 旧协程靠对不上锁存的 `evalEpoch` 让位。

| 事件 | 条件 | 结果 |
|---|---|---|
| `addSentence(text)` | 非 `disposed` | `seq++`、`evalEpoch++`，`extensions` / `waitedMs` / `unsureExtensions` 清零，相位 `armed`，到点 `evaluate(seq, epoch)` |
| `notePartial(text)` | 非 `disposed` | 只更新 `lastPartialText`。**静音满 `speculateMs`（默认 100 ms；显式 `≤ 0` 关闭）时**拿它投机，见 §5 |
| `addFrame` 有声 | 缓冲非空，且不是 `idle` / `disposed` | `evalEpoch++`，取消定时器，进入 `speaking_more`，武装断流看门狗 |
| 静音到 `rearmSilenceMs`，或看门狗 | 仍在 `speaking_more` 且 `seq` 没变 | 先入 `rearming`，`waitPendingDecode`；解码带回新定稿或代次过期就返回，否则 `evaluate` |
| `evaluate` 要再等 | 静音不够、短碎片、或 `p` 说没说完，且预算没满 | `extending`，定时器再到点重新 `evaluate`（同一 `seq` / `epoch`） |
| `evaluate` 收下 | 闸都过了 | `flush()`：`seq++`、`evalEpoch++`，`onUtterance`，相位回 `idle` |
| `dispose()` | 任意 | 直接写成 `disposed`，`evalEpoch++`，清定时器、缓冲和语义缓存 |

`rearmSilenceMs` 取 `openQuietMs` 与 `sttCommitAfterMs` 的较大者；两个都没配时退回
`quietMs` / `extendMs` / 100 ms 的较大者。看门狗比这个门槛再多 100 ms，并且不低于 350 ms。

### 声学事实：能量门、上行管道、静音触发

生产链路上「有没有声、静音多久」只从 `EnergyGate.process` 出来：

| 字段 | 含义 |
|---|---|
| `voiced` | 连续 `voiceDebounceFrames` 块过门限才为真。生产在 `VoiceConnection` 里传 **2**。不够数的尖峰保持原来的 `silenceMs`，不归零 |
| `silenceMs` | 自最后一块确认有声起的连续静音。有声块本身是 0 |
| `tsMs` | 这一帧读一次注入时钟。`AudioFrame.tsMs` 与能量门用同一个时刻 |
| `prerollFrames` | 开门时交出的预卷，每块已经标好 `voiced`。下游不再跑第二遍 `pcm16PeakDbfs` |

`UplinkPipeline.end()` 把 `closed` 置上。之后 `push` 与 ffmpeg 的 `onPcm` 直接丢弃，
断连尾包不再进门、不再触发 `onFrame` / `onSpeechClose`。

`SilenceTriggers.noteFrame` 在 `alreadyDebounced === true` 且带了 `frontSilenceMs` 时
（`addFrame` 就是这条），有声帧立刻推进 `lastVoicedAt`，四个阈值读 `frontSilenceMs`。
`addAudio` 老路径不带这个标志，仍自己做两帧去抖，并用 `atMs - lastVoicedAt` 算静音。
`commitAfterMs` / `sttCommitAfterMs` / `pauseDetectMs`：`undefined` 用各自默认，**显式 `≤ 0` 关闭**。
`speculateMs` 缺省 100；显式 `≤ 0` 关闭。`assemblerSilenceFromGate` 把配置里的 `0` 原样传下去。

**三个新增的门（2026-11-18 起，只在「端点由我们控」的 ASR 上生效）**：

| 门 | 何时 | 做什么 |
|---|---|---|
| `commitAfterMs`（`VOICE_COMMIT_MS`，默认 **20**） | 上行静音到点、且这段有音频 | 让 **omni 车道**起跑（`omni.seal()`，只封车道、不碰 ASR）。封早了多一段碎片，并段照拼 |
| `sttCommitAfterMs`（`VOICE_STT_COMMIT_MS`，默认 **150**） | 同上，但门槛更晚 | 让 **ASR 封段开始解码**（`SttSession.commit()`），一段只封一次。比车道晚，是为了不把同一个字切成两半；两份档案事件用 `asr.commit.lane_seq` 配对 |
| `openQuietMs` / `openQuietShortMs`（`VOICE_OPEN_QUIET_MS`，300 / 200；p ≥ 0.8 走短档） | 定稿到达时 | 要求「**截至此刻**」的连续静音 ≥ 门槛才允许 `accept`；不够就 `extend` 差额（`why=silence`）。防的是「换气被当成句尾」 |

> **短档不是死代码**（2026-11-19 核对四份真机档案，69 次判停）：静音门整体只触发 5 次（7%），
> 其中短档 2 次 —— `080409` 的 `p=0.981 / 静音 196ms / 实等 4ms`、`094025` 的
> `p=0.823 / 静音 137ms / 实等 63ms`。**这两次都靠 200 而不是 300 才只等了 4 / 63 ms**，
> 删掉短档会让它们各多等 100 ms。触发率低是真的，「从不生效」不成立。

两帧去抖的来历：那段录音里 20 ms 的「有声」有 14 处，多是塞音闭塞段。单帧就清零
`silenceMs` 会让开轮门槛永远不成立。生产上这一刀在 `EnergyGate` 里做完
（`VoiceConnection` 传 `voiceDebounceFrames: 2`）。

### 神经 VAD、最短人声、分层预卷

`loadSharedVad`（`src/runtime/vad-bootstrap.ts`）在进程启动时加载一份共享 Silero v5。
`VOICE_VAD=energy|0|off|false` 直接用能量门。其余值（含缺省 `auto`）找到
`models/silero_vad.onnx` 就加载；找不到或加载失败只打一行日志，返回 `null`，不阻断启动。
每条连接 `createStream()`，`UplinkPipeline` 把放大后的 PCM 切成 32 ms（512 点）送进模型，
概率再交给 `EnergyGate.process`。没有流时仍是纯能量门。

神经模式是双阈值滞回，外加底噪：

| 条件 | 判据 |
|---|---|
| 还没进入本段人声 | 概率 ≥ `0.45`，并且峰值 > `−62 dBFS` |
| 已经确认在说话 | 概率 ≥ `0.30`（下沿），峰值仍要过底噪 |
| 相位是 `speaking`、本段人声还没确认 | 起音改成 ≥ `0.65`，并且连续 **4** 帧（`speakingDebounceFrames`，与两帧去抖取较大值） |
| 同一段回声窗、但没有神经概率（纯能量门） | 开门门限再抬 **`+6 dB`**，同样连续 4 帧。已经确认在说话之后不抬，避免把后半句切掉 |

`speaking` 来自 `DialogFsm.state === 'speaking'`，由 `UplinkPipeline` 的 `isSpeaking` 读。

最短有效语音是 `SilenceTriggers.minSpeechMs`。生产由 `DEFAULT_MIN_SPEECH_MS`（**120**）
填进 `gate.minSpeechMs`。本段已确认有声累计不够时，封段、ASR 封段、投机、判停预跑都不开火。
`0` 或缺省不设门槛。这 120 ms 本身不加等待，只挡住短噪声尖峰。

预卷分两层，都从同一次开门的缓冲里切，不各算一遍能量：

| 消费者 | 长度 | 常量 |
|---|---:|---|
| TurnJudge（`assembler.resetAudio`） | 800 ms | `DEFAULT_GATE_PREROLL_MS` |
| ASR 与 Omni（`stt.feed` 预卷、`omni.restart`） | 尾部 320 ms | `DEFAULT_ASR_PREROLL_MS`。大于等于整段预卷时不裁 |

这两个毫秒数是 `src/voice-config.ts` 的源码常量，不读 `VOICE_MIN_SPEECH_MS` / `VOICE_ASR_PREROLL_MS`。

**QoS：`②` 的等待预算（2026-11-18）**

| 旋钮 | 线上值 | 作用 |
|---|---:|---|
| `waitBudgetMs`（`TURN_JUDGE_WAIT_BUDGET_MS`） | **200** | 这一轮为等判停**最多**花多少毫秒，用完就收下。200 是按「模型段 ~184 ms」定的：等待基本藏进模型耗时；模型变慢要重算。取代「分支额度 × 每拍」那种随分支数量漂移的上限（真机 7/29 轮把额度吃干净，单轮白等 1.4 s） |
| `waitBudgetSequenceMs`（`TURN_JUDGE_SEQUENCE_BUDGET_MS`） | 1200 | 句尾像**未完成的序列**（数字 / 字母 / 「然后」…）时给**更大的预算**：这类句尾 p 判「没说完」**是对的**，别被总预算掐掉（真机一句手机号被拆成 3–4 轮）。判据复用 `looksUnfinished()`，纯机械。**只换预算，不换拍数**（原来是 12 倍拍数豁免，一个正则压过所有数值限额 —— 已删） |
| `maxOpenSilenceMs`（`TURN_JUDGE_MAX_OPEN_SILENCE_MS`） | 650 | **统一上限**：开轮时连续静音的天花板。放在所有分支之前，谁都不能绕过 —— 原来静音闸门在预算判断之前 `return`，实测把 ② 顶到 2264 ms。到顶就放行并落 `whyAccept:'cap'` |

`grace`（刚收到中间结果就再等一拍）和 `unfinished`（结尾像没说完的文本正则）已在
`ed87bc7` 删除：真机 2 场 87 次 extend 里命中 0/8 与 0/3，白等 3950 ms。
现在**只有三条**会加拍：静音闸门、短碎片、`p` 说没说完。其余情况一律收下。

落档同时加了三个字段：`silenceMs`（此刻连续静音）、`waitedMs`（这轮已等多久）、
`budgetMs`（这轮的预算）—— 以后要按真实分布做自适应标定，数据先攒着。

「再等一拍」是这里主要的延迟来源，**与状态机无关**：回放里同一句话的
「② 判停→开轮」在 151 ms 和 625 ms 之间跳，就是这一拍要不要等。
（开轮门槛例外：定稿本身就晚于停嘴 ~260 ms，多数轮次它不花时间。）

**这 200 ms 和投机的命中率是同一枚硬币**：判停愿意等满预算的轮次，投机更容易命中
（`agent 段 0–15 ms`）；判停立即收的轮次，投机要么来不及、要么靠 `prefetch` 提前量。
**但这不是硬地板** —— 真正的浪费是「投机已经跑起来又被并段重起」那个 bug
（已修 `830768d`，见 §5），以及「提前量够不够」，两者都与 200 ms 这个数字无关。
实测账见 §5 的「投机什么时候起跑」。

```mermaid
stateDiagram-v2
    [*] --> idle
    idle --> armed : addSentence（seq++，evalEpoch++）
    armed --> judging : 静候窗到点 evaluate
    judging --> extending : 静音闸 / 短碎片 / p=more
    extending --> judging : 延长到点 evaluate
    armed --> speaking_more : 去抖后的有声帧（evalEpoch++）
    judging --> speaking_more : await 期间又开口
    extending --> speaking_more : 延长期间又开口
    speaking_more --> rearming : 静音到门槛或看门狗
    rearming --> armed : 解码期间又来 addSentence
    rearming --> speaking_more : 解码期间又开口
    rearming --> judging : 解码结束且代次仍有效
    judging --> idle : flush / onUtterance
    idle --> disposed : dispose
    armed --> disposed : dispose
    judging --> disposed : dispose
    extending --> disposed : dispose
    speaking_more --> disposed : dispose
    rearming --> disposed : dispose
```

## 5 FrontedAgent 快车道

**持有**：`FrontedAgent.innerMode`（`pass` / `buffer` / `drop`）+ 本地对话窗口。
**驱动**：`TurnRunner` 调 `agent.reply(text, …, {ticket})`；内部先做**形态判据**，再决定
问不问快模型。

> 判据只挡形态，**不判语义**（2026-11-19 起）：空、超 `FAST_LANE_MAX_CHARS`、含阿拉伯数字。
> 这是**级联车道内部**「值不值得问快模型」的判据；「这一轮先由谁答」在
> `turn-router.ts` 的 `routeTurn()`（omni 只看健康度，不吃这几条文本前提）。
> 语义上该不该转交由模型在流里输出 `[[DELEGATE]]` 决定 —— 本地词表判过一版，
> 「你看过星球大战没？」「为什么？」因为含「看」「为什么」被一票判成任务，真机 92 轮里 25 轮白走 dsh。

| 状态 | 含义 |
|---|---|
| 判定 | 超长、带图、像长期事实、上句 dsh 在等回话 → 直接 `delegate` 给 dsh，**不问快模型** |
| 投机起跑 | `speculate` 开：dsh 与快模型同时起跑，dsh 的增量先缓冲（`innerMode=buffer`） |
| 快模型流式 | 只看到开头两个字就能判暗号；`[[DELEGATE]]` 判为委派 |
| 胜出 | `commit`：`innerMode=drop`、掐掉在途 dsh（`cancelTurn`）、把这一轮记进窗口 |
| 让路 | `abandon`：放掉缓冲的 dsh 增量（`innerMode=pass`），转用 dsh 的结果 |

| 事件 | 结果 |
|---|---|
| 首字到达 | 立刻掐掉在途 dsh（不为等它整段答完而拖首字） |
| 暗号 `[[DELEGATE]]` 出现 | 一个字都不推给 TTS，转 `abandon` |
| 超时（首字 1200 ms / 整句 2800 ms） | `abandon`，照实报「交给 dsh」 |
| 空答复（清洗后没有可念的文本） | `abandon`，不能哑 |
| 第一句就说完了 | `commit` |

```mermaid
stateDiagram-v2
    [*] --> 判定
    判定 --> delegate : 超长/带图/像长期事实/接问话
    判定 --> 投机起跑 : 闲聊候选且 speculate
    判定 --> 快模型流式 : 闲聊候选且不投机
    投机起跑 --> 快模型流式 : 第一个字
    快模型流式 --> commit : 首字已推出（掐掉 dsh）
    快模型流式 --> abandon : 暗号 / 超时 / 空答复 / 报错
    commit --> [*]
    abandon --> [*]
    delegate --> [*]
```

`commit` 之后 dsh 那一轮**一定**要接住 rejection：它被掐时经常以「清洗后没有可朗读的
内容」收场，而 `commit`/`abandon` 挂得比「掐」晚，中间这段窗口里没人接就是进程级未捕获
（线上真挂过一次，见 [fsm-align-report](fsm-align-report.md)）。

### 投机什么时候起跑（**别改成「中间结果一到就发」**）

投机由 `UtteranceAssembler.maybeSpeculate` 在**静音满 100 ms**（`VOICE_SPECULATE_MS`）
时触发，用手里已有的 `lastPartialText` 发出去。四条防呆各对应一次真机踩坑：

| 防呆 | 踩过的坑 |
|---|---|
| 这一版 partial 必须属于本段语音（`lastPartialAt > lastUtteranceAt`） | `lastPartialText` 不会跟着语音结束自动清空，上一段最后那版「嗯」被拿去猜下一句 |
| **接收方说发出去了才算一次**（`onPartial` 返回 `boolean`） | 门槛在 `FrontedAgent`、记账在组装器：一句被挡掉的「嗯」把整段语音的机会用光了（`071340` 轮 2/3/11） |
| 同一版 partial 只问一次（`specTriedText`） | 静音帧 20 ms 一个，不去重会每个 tick 刷一遍 |
| 真发出去了就不再问（`lastVoicedAt > specFiredAt`） | 后来补的 partial 重起跑，等于把已经跑掉的作废（`080409` 轮 11 认领时只剩 2 ms） |

每句最多 2 次（`specCount`，`addSentence` 归零）。

**「重试」是前两条的直接后果**（2026-11-19）：静音 100 ms 那一刻 partial 若还不够，
下一个静音 tick 会再问 —— 但只在 partial 变了的时候。三场真机算下来，「有投机」的
轮次从 2/11、5/14、3/17 提到 6/11、9/14、10/17，**但新增的提前量只有 14–30 ms**
（原来那些是 247–261 ms）。所以它改的是覆盖率，不改 p50。

### partial 到底到得有多晚（2026-11-19 实测，`scripts/partial-timeline.py`）

三场 52 轮。**每一档用同一把尺**：去全部标点后的覆盖率，不带字数门槛（原来把
「`acceptsSpeculation`（含 `minChars=6`）」和「覆盖 ≥90%」并列，才会出现
「更严的门槛达标更多」的假矛盾）。

| 判据 | 提前量中位 | p90 | max |
|---|---|---|---|
| 覆盖 ≥60% | 175–472 | 561–751 | 883 |
| 覆盖 ≥90% | 18–22 | 19–423 | 567 |
| 完全一致 | **16** | 19–313 | 423 |

**真正的问题不是「中位低」，是「60% 与 90% 之间隔着 600–750 ms」**：ASR 按语义段吐
partial，段与段之间一个字都不吐（`071340` 轮 4 从 −764 ms 到 −22 ms 有 742 ms 空档），
最后一段紧贴定稿。于是「可认领的 partial」分两类：

- **安全类**：段尾那版已经接近完整（`071340` 轮 1 在 −319 ms 就 90%），认领零风险；
- **陷阱类**：段中那版只有 60–70%，缺的正是**宾语**（`080409` 轮 4 缺「蓝母吗」、
  轮 5 缺「佛拉尼斯」），模型只能反问。

**线上判据已经收紧成「去标点后完全一致」**（`acceptsSpeculation`），陷阱类不再会被
认下来。代价是丢掉一类语义安全但不逐字一致的情形（「…是什么？」对「…是什么来着？」）。
收益几乎不损失：完全一致的提前量中位 16 ms，52 轮里还有 8 轮能白赚 300–423 ms。

**短句（≤6 字）单独看**：停嘴 +100 ms 时 19 轮里只有 3 轮接近完整，90% 覆盖的提前量
中位 12–16 ms —— 降门槛救不了，因为 partial 本身没到。例外是「partial 已等于定稿、
但 `asr.sentence` 还在等静音确认」那一类（`071340` 轮 6/10 各省 313/320 ms）。

**配额是硬约束**：带句末标点即发 + 完全一致认领时，每句 2 次 → 命中 25%，
3 次 → 62%，5 次 → 94%，但**中位提前量始终 6–8 ms**。所以配额保持 2。

认领时投机缺了哪几个字，现在落进 `agent.spec`（`spec` / `final` / `missing`），
事后能查「答非所问」是不是投机认下来的。

2026-11-19 试过两条改法并**全部 revert**，但**这两组数不能直接归因到触发时机**：

| 线上代码 | fast p50 | 档案 |
|---|---|---|
| 静音 100 ms（现状） | **1032** | `20261119-071340`，8 轮 |
| `notePartial` 一到就发（`1272bc1`） | 1176 | `20261119-080409`，11 轮 |
| 再加「说话中变长重来」（`bbf15ae`） | 1172 | `20261119-081608`，8 轮 |

后两场走「等满判停预算」的轮次更多（各 3 轮 ②=476），而那些轮次本来就是 1111–1172 ——
1176 / 1172 更像「那两场判停等得更多」，不是「更早投机有害」。

**逐轮审计查出来的真问题是**：投机已经跑起来之后，ASR 又补一版更长的 partial，
`speculatePartial` 判成「越改越长」→ `startPrefetch` 里 `dropPrefetch` + 重发。
`20261119-080409` 轮 11 的投机提前 **1370 ms**、文本与定稿一字不差，仍被重起，
开轮时那趟只跑了 **2 ms**。

变长且仍是前缀时，不再按覆盖率沿用。`speculatePartial`（`src/fronted-agent.ts`）在每句配额未满（最多 2 次）时重发更长版本；`speculateStarts >= 2` 才留下正在跑的那一趟、不再重发。`SPEC_MIN_COVERAGE` 在 `src/` 中已不存在。认领只走 `acceptsSpeculation`（`src/prefetch-slot.ts`）：去标点后与定稿完全一致，且不少于 `SPEC_MIN_CHARS`（默认 6）。

「发出去的被自己扔了」在配额未满时仍会重发更长版本。它不是有效投机率低的主因：
52 轮里能起跑的只有 2–5/14，且那 250 ms 的提前量里混着「陷阱类」。详见上面那张表。

⚠️ ①（停嘴→定稿）和 TTS 首包之外，**没有一处是物理硬地板**：
按 `partial 到手（~100）+ 模型（270）+ 合成（382）≈ 750 ms` 算，理论下限在那，
只是每一块都还没吃干净。账见 [LATENCY-CLOSURE](LATENCY-CLOSURE.md) §8。

⚠️ `fast p90` 只覆盖走快车道的那 85% 轮次，**整体 p90 由那 15% 的委派轮决定**
（`081608` 整体 p90 = 2525，因为 dsh 轮有 6463 ms 那种）。要「稳」绕不开委派链。

**判不出就给回执**：`delegate` / `abandon` 走到 dsh 时，`FrontedAgent` 叫一次
`setDelegateHook(reason)`，`DialogRuntime` 据此让 `TurnRunner.speakReceipt()` 说一句
四字回执（`我看看。` / `嗯，我想想。`）。它**不排 `speechChain`**（排进去本轮 TTS 要等它
播完才开工），答案的第一块一到就置 `cancelled` + `audio.stop`（否则两句叠在一起），
也不进残句缓冲（它不是「用户没听完的内容」）。真机那轮的空白就是这么补的：dsh 轮
`停嘴→首块 2934 ms`，回执在开轮后立刻出声。

**回执要占 `speaking`**：说不出声的话，用户听完回执再开口，`SessionCore` 会把它当成
「同一句的下文」合并进去（`thinking` 状态下的语音默认是追问/补充），于是「不用了」
顶不掉这一轮。所以出声前先 `fsm.receiptStarted(ticket)`（`thinking → speaking` + 置
`receiptOnly`），那句话播完 `fsm.receiptEnded(ticket)`（`speaking → thinking`）。
`receiptOnly` 标的是「这段 `speaking` 还只是回执」：真答案首块一到，`audioStarted()`
清掉它并留在 `speaking`。回执自然结束走 `receiptEnded`，回到 `thinking` 继续等答案。
过期票据两次调用都是空操作（§1）。回执期间用户开口 → `bargeIn()` 照常生效
（`gen += 1` 掐掉 dsh），这就是「回执可被打断」。

> 这两次转移**净变化为零**时 `notifyState` 会去重、不产生 `dialog.transition` 事件，
> 但 `dialog.state` 事件里的 `why` 能区分（见 `docs/TOOLS.md` §12.1）。

## 5.5 播报队列 —— 后台任务的结论什么时候开口

**持有**：[`src/app/announce-scheduler.ts`](../src/app/announce-scheduler.ts) 的 `AnnounceScheduler`（播报队列、调度时刻、`lastUserSpeechAt` / `lastUserSentenceAt`、单个重试定时器）与 `AnnounceFsm`（`phase`、`generation` / `clearGeneration`、`disposed`、`busy`）。**播报状态机与调度已从 `src/app/dialog.ts` 独立抽取**（`AnnounceFsm` + `AnnounceScheduler`），`DialogRuntime` 只作对外门面：`enqueueAnnounce` / `clearAnnounce` / `onPresenceChanged` / `drainUnsentAnnounces` / `flushAnnounce` 签名与行为不变，`announceTail` 与 `TAIL_TTL_MS` 仍留在门面。
**驱动**：`agent.setAnnouncer` → `DialogRuntime.enqueueAnnounce`（委托 `AnnounceScheduler.enqueue`）；`onTurnFinished`；定时器重试；`clearAnnounce()`（用户清空）/ `dispose()`（断连）。

播报**不属于任何一轮**：默认走 `speakCanned` 的旁白通道，不占轮次票据、不改状态机。
所以「等它该开口了」这件事只能自己判断，四道闸：

| 闸 | 条件 | 不满足时 |
|---|---|---|
| `AnnounceFsm.disposed` / `AnnounceFsm.busy` / 队列空 | — | 直接返回 |
| 没有正题在跑 | `core.phase === 'listening'` | 返回，`onTurnFinished` 会再叫一次 |
| 用户真的安静了 | `now - lastUserSpeechAt ≥ 800 ms` | `scheduleAnnounceRetry(800 - quietFor)`，**只排一个** |
| 开麦窗口没被打断 | `lastUserSentenceAt ≤ mark`（开麦前记的时刻） | 排回**队首**，等下一轮 |

**优先门控（`defer_priority`）** 是 `AnnounceScheduler` 的纯内存 TTL 门控：不写
Outbox / WAL / 账本，也绝不抢占 `opening_mic` / `speaking` 里的在播句子。`decideAnnounceFlush`
的判定顺序固定为 `… → wait_backoff → defer_priority → start`：`priorityRemainingMs > 0` 且队首
不是被提升目标时返回 `{ action: 'defer_priority', nextPhase: 'deferred', retryMs: Math.max(1, priorityRemainingMs) }`；
目标入队 / 播完 / 被跳过、TTL 到期，或目标 `failed` / `cancelled` 时立即自动放行普通队列，
剩余任务仍按原 FIFO 继续。

Pure Live（`VOICE_PIPELINE=live`）过了这四道闸之后不直接合成：挂了 `speakAnnounce`
就先问 omni 同一副嗓子。`spoken` / `defer` / `fallback` 以及 `origin: 'announce'`
的隔离见 §5.7。`verbatim` 仍走下面这条旁白 TTS。

第三条用 `lastUserSpeechAt`（连 partial 也算）是因为用户说话时 FSM 也是 `listening`
（要等整句定稿才进 `thinking`），光看状态会在换气口插进去。第四条只看**整句**：
开麦最长 1.5 s，而且用户已经在说时麦是立刻开的 —— 最该让路的时候反而最快开口；
但一个语气词的 partial 不值得把汇报再推后一轮。`awaitMicOpen` 回来之后
`shouldSpeak` 再查一遍：`!disposed`、相位仍是 `listening`、并且
`lastUserSentenceAt ≤ mark`。

**协程相位**：`AnnounceFsm.phase` 只有 `empty` / `queued` / `opening_mic` / `speaking` /
`deferred` 五个值。`opening_mic` 与 `speaking` 算 `AnnounceFsm.busy`；`queued` / `deferred`
只是在等空窗，不占协程。开麦窗口的 `shouldSpeak` 除了 `disposed`、相位仍是 `listening`、
`lastUserSentenceAt <= mark`，还要核对本次尝试的 `AnnounceFsm.generation` —— 开麦最长 1.5 s，
期间用户可能已经清空了整队。

**佩戴门控**（只对 `caps.presence === true` 的设备；未传 `isWearing` 或 `caps.presence === false`
时不设门控；判据在 `decideAnnounceFlush` 的 `wearGate`：`allow` / `not_wearing` / `grace`）：
`isWearing()` 返回 `false` 时，`enqueueAnnounce()` / `flushAnnounce()` 不开麦、
不调 `speakAnnounce` / `speakCanned`，队列原样保留，`AnnounceFsm.phase` 收成 `deferred`，也不排
800 ms 重试定时器（摘下时零空转）。建连首帧还没报出佩戴（`isWearing() === null`）时，首次播报
先等 `PRESENCE_GRACE_MS`（500 ms）防抢跑：`t = 0` 不出声；期间报来 `presence: true` 立刻取消
静候窗开播，报来 `false` 转入暂缓，满 500 ms 仍未报则按未知放行。`VoiceConnection` 收到 v2
`presence` 事件时**无条件**调 `dialog.onPresenceChanged(wearing)`（宠物关闭也生效），
`onPresenceChanged(true)` 取消暂缓并立刻补播队首。`onClose()` 走 `dispose()` 仅作废本连接的内存调度队列，不再回灌已退役的 `announce.jsonl`（也不触发 `onAnnounceDropped`）：所有尚未确认、且没有被队列溢出淘汰的播报条目以 `pending` 留在统一 `AnnouncementOutbox`（`FileBackgroundTaskLedgerV2.outbox` / `InMemoryAnnouncementOutbox`，保真 `speech` / `verbatim` / `emotion` / `needsConfirm` / `query` / `sourceRefs`）；下次建连 `start()` 直接从 `outbox.listPending()` 恢复进 `enqueueAnnounce`，戴着后按同一 `announceId` 补播并回写 `outbox.recordAttempt`。内存调度队列另有硬上限 `DEFAULT_MAX_ANNOUNCE_QUEUE = 64`（`src/app/announce-scheduler.ts`）：超出时 `trimQueueToLimit` 优先保护未过期 `pinnedPriority` 与 `resumeFront`：先淘汰最旧的非保护普通条目；若全受保护，则从队尾找最旧的非优先目标续播项，仍没有才淘汰队尾 `queue.length - 1`（不再淘汰队首），再 `settleAnnounceDismissed(..., 'queue_overflow')` 经 `onAnnounceOutcome` 把 Outbox 记成 `dismissed`；重连只从 `listPending()` 恢复，这条不再补播。`resumeFront: true` 的续播条目入队时先移除同 `announceId` 的旧排队副本；无未过期 `pinnedPriority` 时插到队首 `index 0`，有则跳过该优先前缀插在其后。显式 `idempotencyKey` 且 `sourceRefs` 集合相同则返回已有公告；同 key、集合不同抛 `AnnouncementIdempotencyConflictError`，再按来源作用域重试，不静默合并。`drainUnsentAnnounces()` 仍保留为无副作用读出未播条目的工具口（跳过 `shouldSkipAnnounce`，不触发 `dropped`）。

**清空与失败是两个不同结局**：

- `clearAnnounce()` 经 `AnnounceFsm.beginClear()` 先递增 `generation` 与 `clearGeneration`，再把
  调度器队列里**还没开始**的条目逐条结算 `dropped`（只结算带 `taskId` 的；优先
  `onAnnounceDropped`，否则 `onAnnounceSettled(item, 'dropped')`，不会双调）。活动条目
  已经 `shift()` 出队、不在数组里，clear 调用**当场**不补 `dropped`；它恢复后按旧代次
  判定（下一条）。
- 旧代次的尝试恢复时按结局分叉：已经出声（`spoken` / `interrupted` / 已走 fallback）
  保持原结局；`speakAnnounce` 抛错只走失败回调，不补 `dropped`，也不排回队列；
  **只有用户主动 `clearAnnounce()`**（`clearGeneration` 也变了）且从未出声
  （开麦窗口没走完，或 `speakAnnounce` 最终返回 `defer`）才补一次 `dropped`。
  仅 `dispose()`（断连）只作废在途尝试并清队，不逐条结算 `dropped` —— 跨重连存活的
  后台任务应保持 `pending`，断连不是用户放弃。
- 普通 `speakAnnounce` 抛错**不是结算**：条目排回队首，`announceRetryNotBefore =
  now + 800 ms` 退避；后台任务保持 `pending`，退避后重试，成功一次才继续下一条。
  失败可观测口优先 `onAnnounceFailed`，否则 `onAnnounceError`（都没有就只记日志）。
- `shouldSkipAnnounce` 命中的条目直接跳过（前台已经代播 / 已结算），不结算 `dropped`、
  不开麦、不记出过声。

**形式验证**：`AnnounceFsm` 与两个纯决策函数 `decideAnnounceFlush` / `decideAnnounceFinish`
已由 [`tests/announce-fsm-verify.ts`](../tests/announce-fsm-verify.ts) 与 [`tests/fsm-verify.ts`](../tests/fsm-verify.ts) 纳入 `npm run verify:formal`
（与 `backchannel-verify` 串行）：黑盒重放穷举 `AnnounceFsm` 的可达状态空间与 `DialogFsm × live-session-store × AnnounceFsm` 耦合状态空间，
并穷举两个决策函数的全部输入组合，检查 **INV-A1..A9** + **INV-S1-5** + **INV-S7-1..3** —— `disposed` 吸收、
未佩戴永不 `start` 且零 800 ms 空转、`grace` 不 `start` 且 `retryMs >= 1`、前台非
`listening` 不 `start`、`busy` 单协程互斥、`beginDrain()` / `dispose()` 不动
`clearGeneration` 因而不误结算 `dropped`、失败或已出声不重复结算 `dropped`、
`clearGeneration <= generation` 且所有迁移受 `canTransitionAnnouncePhase` 守护，以及
**INV-A9**（`bargeIn` / 非取消 `userSpeech` 抢占前台播音时绝不取消已派发后台任务、未播完汇报只推迟至安静窗不静默丢弃；有且仅有显式取消 `isCancelRequest → cancelAll` 路径才允许任务进入 `cancelled` 或推进 `clearGeneration`，同时在 `src/pet/sim/` 虚拟时间仿真场景与 500 轮随机探索中校验）。
**INV-S1-5** 覆盖 hold 下的相位与重试不变量，**INV-S7-1..3** 覆盖优先门控与其余闸门的先后顺序。
违例时打印反例并以退出码 1 失败。

生产装配（`assembleStreamingAgent()` → `VoiceConnection` → `DialogRuntime`）把这两个口
接到 `LiveOrchestrator.settleAnnounceDropped()` / `noteAnnounceFailure()`；只装配不往下传
等于没接，任务会永远停在 `pending`。

已经念到一半被打断：旁白期间 FSM 停在 `listening`，`bargeIn` 对它不成立，所以只有
`dispatch` 里那一次 `interruptCanned()`（非旁听句子才触发）。没念完的部分切成残句，
下一轮作为系统注记交给模型自己判断补不补。**一个字都没发出去时不算残句** ——
否则下一轮会把用户从没听过的整条汇报塞进回答里。

`interruptCanned()` 与两个时间戳都**只认不是旧段的开口**：`DialogRuntime.dispatch()`
先跑 `core.dispatch(event)`，再看返回里有没有 `{ type: 'drop', why: 'pre-turn' }`。
命中的话，开轮前录进去的迟到 `partial` / `sentence` **既不刷新** `lastUserSpeechAt` /
`lastUserSentenceAt`，也**不调** `interruptCanned()` —— 判停抢跑补回来的那半句不该让一条
后台汇报莫名其妙停下，也不该让播报一直让路。

```mermaid
stateDiagram-v2
    [*] --> 排队 : enqueueAnnounce
    排队 --> 等正题 : phase != listening
    排队 --> 等安静 : 用户 800ms 内出过声
    等正题 --> 排队 : onTurnFinished
    等安静 --> 排队 : 重试定时器到期
    排队 --> 暂缓 : 未佩戴（不排重试）
    排队 --> 暂缓 : 首帧 500ms 内未知（排 500ms 静候）
    暂缓 --> 开麦 : onPresenceChanged(true)
    暂缓 --> 开麦 : 满 500 ms 仍未报（按未知放行）
    排队 --> 开麦 : 四道闸全过
    开麦 --> 出声 : 麦开了且没说整句
    开麦 --> 排队 : 说了整句（排回队首）
    出声 --> 播放中
    播放中 --> 排队 : 用户开口（interruptCanned，剩句交给下一轮）
    播放中 --> 排队 : 队列还有下一条
    播放中 --> 空闲 : 队列空了
    空闲 --> [*]
```

## 5.6 OmniShadow —— 音频直出车道

**持有**：`VoiceConnection.omni`（[`src/omni/shadow.ts`](../src/omni/shadow.ts) 的 `OmniShadow`，**按设备连接建、按连接销毁**）。
顶层 [`src/omni-shadow.ts`](../src/omni-shadow.ts) 只重导出这个类和它的选项 / 状态类型。
控制帧在 `src/omni/control-plane.ts`，上行账本在 `src/omni/uplink-ledger.ts`，
协议与 `DELEGATE_TOOL` 在 `src/omni/protocol.ts`，回复相位在 `src/omni/response.ts`，
套接字在 `src/omni/socket.ts`，共享类型在 `src/omni/types.ts`。
**驱动**：`UplinkPipeline` 发出 `onSpeechOpen(preroll)` 和统一的
`onFrame(frame: AudioFrame)`（`pcm` / `voiced` / `silenceMs` / `gateSeq` / `tsMs`）。
`UtteranceAssembler` 把封段拆开：`onCommit`（20 ms，`omni.seal`）与 `onSttCommit`
（150 ms，`stt.commit()`，用 `asr.commit.lane_seq` 配对）。认领与丢弃在
`LiveVoiceEngine`（`FastVoiceEngine.respond` 里面），不在 `TurnRunner`。

> **硬约束：`OMNI_ANSWER=full` 时，快车道每一轮都必须由 omni 答。**
> 一轮退回级联，用户就在同一段对话里听到两副嗓子。验收口径见本节末。
>
> **`VOICE_PIPELINE=live` 之后前台只有这一条。** 文本快车道不加载，后台结论经 §5.7
> 回到同一副嗓子，不再为了汇报退回另一条对话前端。本节的连接态、闭嘴、认领讲的是
> `origin: 'user'`。`origin: 'announce'` 不跟用户的 `next`，用户的 `claim()` 也不拿它。

### 状态

| 状态 | 含义 |
|---|---|
| `idle` | 还没建连（`assert` 之前的一切入口都是空操作） |
| `connecting` | socket 已发握手，等 `session.updated`（实测 ~1.3 s） |
| `ready` | 可发 `commit`+`create` |
| `busy` | 有一份 response 在生成（`resp !== null`） |
| `broken` | **吸收态，不自动重连**。`stop()` 与故障都经唯一的 `teardown()` |

| 事件 | 从 | 到 | 条件 / 副作用 |
|---|---|---|---|
| `start()` | `idle` | `connecting` | 与设备握手**并行**，不占关键路径。握手超时 15 s → `teardown` |
| `session.updated` | `connecting` | `ready` | 握手完成即就绪，**没有「预热 seal」**（发假音频会白花钱 + 往第 0 轮塞脏历史） |
| `seal()` | `ready` | `busy` | `commit` + `create` **连发**（pipe）。create 每推迟 1 ms 首块就晚 1 ms，决策预算只有 ~171 ms |
| `seal()` | `busy` | `busy` | 先 `response.cancel()`，把这一份排进 `pending`（只留一份），`done` 之后补发 |
| `response.done` | `busy` | `ready` | 同时 flush `pending`（→ `busy`）和排队中的回注 |
| `stop()` / 断线 / 协议错 / 30 s 看门狗 | 非 `broken` | `broken` | `teardown(reason, emitSkipped)`。已是 `broken` 则直接返回。30 s 只防挂死，不是性能判据 |

`teardown` 清掉定时器、socket、`resp`、`pending`、`claimReserved`、`claimedResp`、`held`，
再 `wakeAudio` / `wakeLive`。`stop()` 不写档案；故障路径落 `{skipped:'broken', why}`。
这条连接不重连，所以没有 `wsGen`；ASR / TTS 的 socket 代次在 §9。

`willServe()`、`canAnswerText()`、`canSpeakBackground()` 的第一行都要求
`state === 'ready' || state === 'busy'`。`broken` 三个都是 `false`，
`LiveOrchestrator` 因此走 `fallback_dsh`（§5.7），账本记 `dsh`。
`canAnswerText` 还要求此刻就是 `ready`、`resp` 与 `pending` 都空。
`canSpeakBackground` 在这之上再要求发声队列为空、并且 `dirtyBytes === 0`。

```mermaid
stateDiagram-v2
    [*] --> idle
    idle --> connecting : start()
    connecting --> ready : session.updated
    connecting --> broken : 握手超时 / error / close
    ready --> busy : seal()（commit + create 连发）
    busy --> busy : seal()（先 cancel，排队）
    busy --> ready : response.done（并 flush pending）
    ready --> broken : teardown（error / close / stop）
    busy --> broken : teardown（超时 / 协议错）
    broken --> [*]
```

### 子状态一：闭嘴（`muted` + `ring`）

能量门 `holdMs`（2 s）比 `commitMs`（20 ms）长得多，所以**封段之后还会收到 ~2 s 静音**。

| 事件 | `muted` | 动作 |
|---|---|---|
| `seal()` | `true` | 之后一段都不往服务端推 |
| `feed(pcm, voiced=false)` | `true` | 只进 `ring`（上限 150 ms），**一个字节都不发** |
| `feed(pcm, voiced)` | `true` | `muted=false`，先补 `ring` 再追加（软起音不被切掉） |
| `feed(…)` | `false` | 直接追加 |
| `restart(preroll)` | `false` | 新一轮开口：cancel 上一份 → 清 `pending` → 有残留就 `commit`（**不发 create**）→ 补预卷 |

`voiced` 必须由能量门给（`EnergyGateDecision.voiced`），不能自己按能量重算 ——
两处门限一漂移就开始丢字或灌静音，而且从数据上分不出来。

### 子状态二：认领（谁拿走这一份）

| 字段 | 含义 |
|---|---|
| `resp` | 当前这一份（`response.done` 一到就置 `null`） |
| `pending` | 撞 busy 时排队的那一份（只留一份，`SealMeta` 钉住字节数） |
| `claimReserved` | 已经答应给某个消费者，但那一份还没建出来 |
| `claimedResp` | **认领落在哪一份上**（引用，不是事后去 `resp` 里找） |
| `readyResp` | 已经 `response.done`、还没人 `claim()` 的用户回复。TurnJudge 晚到几十毫秒时仍能把音频读走，避免退回 `answerFromText` |

两处容易写错：

1. **`willServe()` 必须看得见 `pending`，并且先看相位。** `broken` 直接 false。
   撞 busy 之后「cancel 掉旧的 + 新的排队」，
   而新的要等旧的 `done` 才建 —— 实测空窗 **92 ms**。只看 `resp` 会在这窗口里判 false，
   整轮退回级联，而 omni 那份 1 s 的回答生成完没人要（真机 2/38 中招）。
2. **`claimedResp` 不能省。** `finish()` 一到就把 `resp` 置 null，而异步 generator 的
   第一个 `next()` 是微任务 —— response 若在消费者开始读之前就 `done`，事后去 `resp` 里
   找只会得到 null，表现是静默等 5 s、零音频。
3. **并段轮里认领要顺着 `next` 跟到真正那份。** 一句话被切几段就几次 `seal()`，
   第一份会被下一段取消（`superseded`）；读端在一个字节都没播的情况下跟到 `next`，
   播过就停在那里（两段回答拼在一起更难听）。跨 `turnEpoch` 的 `next` 不许跟 ——
   那是下一轮的答案（`restart()` 每次 +1）。

### 与主链路的接缝（三处，各管一件事）

| 位置 | 做什么 |
|---|---|
| `voice-session` 接到的回调 | `onSpeechOpen` → `restart(preroll)`；`onFrame` → `feed(frame.pcm, frame.voiced)`；`onCommit`（20 ms）→ `seal(laneSeq, silenceMs)`；`onSttCommit`（150 ms）→ `stt.commit()`（`asr.commit.lane_seq` 配对） |
| `FrontedAgent` | `isPrefetchable()` 里压住投机（不压就是每轮双花 LLM 钱）；`reply()` 认领；`delegate()` 先 `discard()`（omni 已经说过垫话时它落空，见下）；`noteServedTurn()` 写回 `pending`；`injectAnsweredTurn()` 回注委派轮 |
| `TurnRunner` | 只 `for await` `FastVoiceEngine.respond()`。问 `willServeAudio`、认领、直出或流式，都在引擎里（`LiveVoiceEngine` / 级联泵 / `AgentEngineAdapter`）。首块仍在本类 `emit()` 里 `audioStarted` |

三种「不采纳」的语义**不能混**：

| 入口 | 取消 | 删半句 | 为什么 |
|---|:--:|:--:|---|
| `discard()`（走 dsh / 判据否决） | ✅ | ✅ | 一个字都没播 |
| `cancelCurrent()` 且 `!claimed`（同句第二次封段顶掉） | ✅ | ✅ | 那份答的是半句话，没人听过 |
| `interrupt()`（播到一半被插话） | ✅ | ❌ | 用户已经听到了一部分，删了就和 `pending` 里记的半句对不上 |

**第四种情况不在这个表里：委派轮（omni 说过垫话、dsh 在飞）撞上插话 → 谁也取消不了。**

`session/cancel` 只作废**下游输出**，上游的活儿照跑（真机实测：05:08:50 取消，
05:08:52 task-board 才报 `刚结束 bash「nproc; free -h」`）。所以取消省下的只是
最后那一步总结，丢掉的却是用户唯一能听到的那句话 —— 第 9、10 两轮都是这么死的：
dsh 答完了、一个字没播，用户只好重问一遍。

改成 **`detachTurn()`（放手）**：`ask` 立刻收成空答复（这一轮已经作废，不挂住状态机），
dsh 继续跑完；回来的答复交给 `setAnnouncer` —— 与「后台任务结算」同一口播报。
三条硬边界：

- **只在「委派前已经出过声」时才放手**（`receiptSpoken === true`，也就是 omni 说过垫话）。
  那一刻等于**承诺了答案**，得兑现；没出过声的轮次用户插话就是不要了，照旧取消。
- **认轮次用 `turn/end` 的轮号，不用 idle 计数。** `session.status` 只有
  `{sessionId, status}`，没有轮号；而「发了几条 prompt / 收了几条 idle」只要错一格
  （排队的 prompt 被 `outcome:canceled` 取消时压根不会有 turn、也就没有 idle），
  后面每一轮的答案都会交给错的人。`turn/start` / `turn/end` 的 `data.turn` 是
  单调递增的轮号，对得上才结算。
- **放手那一轮的 `idle` 不能唤醒新一轮**。`idle` 不带轮号，只能靠顺序：
  `turn/end` 一定先于同一轮的 `idle`，所以结算时打一个一次性标记把紧随其后的
  那条 idle 吃掉（下一轮 `turn/start` 一到就清掉，防止那条 idle 压根没发时误吃下一轮）。
- **答案回来时用户已经在问新问题**：不补播（会打断他），但**必须回注记忆** ——
  `onDetachedAnswer(userText, answer, spoken)` → `rememberDsh` + `injectAnsweredTurn`。
  跑完的活儿是真的，用户听没听到是另一回事；不记的话他之后提起这件事，
  两条车道都当没发生过。`spoken` 决定回注口径（"已经念过" vs "没来得及念"）。
- **只有显式下令才取消**：`isCancelRequest()` 即 `classifyStopRequest(text) === 'cancel'`
  （`src/turn-router.ts`）。去掉空白和标点后合计 1..16 个码点，问号整句拒绝；短口语前导合计不超过 6 个码点、每句不超过 4，每个实义分句必须被指令项完全消费（一个分句里可以连着多条指令）；多种意图取最强：**取消 > 暂停 > 续播**。命中后 → `FrontedAgent.cancelRunningTask()` → `session/cancel`，**连已放手的轮
  一起取消**（`DshSession.cancelTurn` 认 `detached`，`isBusy()` 报有没有活儿）。
  插话 ≠ 取消，这两件事在真机上是完全不同的话术。暂停语（`isPauseRequest`）也不属于
  取消：它只置播报调度器的内存 hold，后台任务照跑。

> **曾经漏了一整条路**：`FrontedAgent` 写的是 `this.inner.detachTurn?.(ticket)`，而
> `DshAgent` **从来没有实现 `detachTurn()`** —— 可选调用遇到 `undefined` 静默空转，
> "放手 / 回注"上线以来一次都没生效过。`keepalive.trackActivity` 现在用 `Proxy`
> 自动转发 `AgentProvider` 上的全部可选方法（`detachTurn` / `dshBusy` /
> `setDetachedAnswerSink` / `dropPrefetch` / `reconcileTurnOutcome` /
> `lastLedgerLane` 等），只有 `reply` 被包一层记账。

> **「用户听到多少」只有一处记着**：`playedSeconds`。`reply.text` / `reply.speech`
> 是**生成**进度（`response.audio_transcript` 累积），被打断时通常是全文。
> 服务端历史同样是全文 —— 两条轨在这一点上是一致的，只是都跟「听到的」不一致。
> `conversation.item.truncate` 实测**静默忽略**（见 `docs/OMNI-LANE.md` §5），
> 所以要对齐只能走 delete + `user` 回注。

**委派轮的第一声是 omni 自己出的**：工具描述里那句「调用之前先用一句话应一声」，
实测 **6/6** 生效（1.4–2.3 s），线序 `function_call_arguments` → `audio.delta` → `done`。
所以 `delegate()` 里那句 `discard()` 在这个形态下**落空**（`done` 已到、`resp` 已置 null），
那条领句不会被删 —— 正确，用户听过它。之后 `receiptSpoken:true` 让 `RECEIPTS` 闭嘴，
不会再叠一句别的声音。见 `docs/OMNI-LANE.md` §10.1。

**`interrupt()` 只动 `claimedResp`，不是 `this.resp`。** 插话的处理常常晚于下一段的封段：
那时 `this.resp` 已经是**新那句话**的回复了（旧的被 cancel、排队那份被 `done` 提升上来），
盲掐 `this.resp` 会把还没开口的新答案一起杀掉 —— 下一轮只能退回级联，用户听到换嗓子。
真机实测**每次插话都中招**（`20261122-200901` 的 TURN n=10 → n=11）。

`item.delete` 只能**延迟**到 `response.done`：要 item id，而 id 在
`response.done.response.output` 里（`assistantItemIds` 含助手项和 `function_call` 项），
discard 当场通常连 `created` 都没到。

### 子状态三：`readyResp` 与删项

`response.output_item.added` 且 `item.type === 'function_call'` 时立刻把 `delegate` 标成 `'delegate'`。
真服务上这条比首块音频早约 150 ms。守卫轮靠它在出声前知道已经委派。

`finish()` 把还没人认领、也没被取消的用户回复放进 `readyResp`，不进 orphans。
`demoteReadyResp(deleteUser)` 再把它降成孤儿：

| 调用 | `deleteUser` | 删什么 |
|---|---|---|
| `discard()`、同句再 `seal()`、`finish()` 顶掉上一份待认领槽 | `false` | 只删助手项。同句前半段用户音频留下 |
| `restart()`、`speakFromText()`、`answerFromText()`、`drainSpeechQueue()` | `true` | 助手项和用户项一起删。新一轮开口，或改走文本 / 播报 |

`deleteOnDone` 在 `finish()` 里按 id 删除。编排器若又 `deleteItems` 排了同一批 id，
`finish()` 把 `pendingDeletes` 里已经发过的拿掉。`deleteItems` 入队时也对空串和重复 id 去重。
同一 id 发两次会连着两条协议错误，车道进入 `broken`。

`flushReady` 的顺序：orphans → `pendingDeletes` → 工具回执 → 整份 `session.update` → 旧回注队列。

`ControlPlaneDeps.send` 的返回值是**本端 socket 写入回执**，不是服务端业务确认：`true`
或旧发送端的 `void` 算写入，`false` 或抛错算未写入并留队。`pendingDeletes`、工具回执、
回注都只移除已经写入的项；工具回执与回注是**有序队列**，队头没写进去就停，后面的
条目不许越过它先发（已确认的前缀不重发）。动态事实只在 `session.update` 写入成功后才
更新 `sentDynamicContext` / 清 `dynamicContextDirty`；首帧 `session.update` 失败走
`markSessionDirty()`，由下一次 `flushReady()` 补发最新一整份。`flushReady` 里前一类
失败不挡后一类，各类只结算自己的成功项。

### 验收：怎么知道硬约束还成立

`agent.lane` 有三种真实形状，按装配与会话形态各落各的：

| 形态 | 写入点 | 字段 |
|---|---|---|
| 旧入口 | `FrontedAgent.willServeAudio()` / `routeTurn()` | `{ has_lane, lane_ok, ok, lane, why, ...explain() }` |
| Cascade | `CascadeAgent.reply()` | `{ lane, why, awaiting, last_lane }`；`why` 含 `force:*` / `cancel-task` / `image` / `not-fast-candidate` / `overcap` / `abandon:*` |
| Live | `LiveOrchestrator.respond()` 每轮决策；守卫拦截时另落一条 | 决策：`{ lane: 'live', decision, awaiting_backend, pending_backend, action, realtime_fact }`；拦截：`{ lane: 'live', decision: 'guard_intercept', delegated: false, dispatched }` |

`text_ok` 已经不在这张单子里。`src/fsm-trace.ts` 的 `isLaneFallback()` 仍认「该 omni 答却
退回级联」的旧路由快照：

- 新档案：`why === 'live-down'`，或者 `has_lane === true && lane_ok === false && lane !== 'dsh'`
- 旧档案（只有 `lane_ok` / `text_ok`）：仍是 `lane_ok:false && text_ok:true`

Live 决策与 `guard_intercept` 形状没有 `why`，Cascade 快照的 `why` 是委派原因、也没有
`has_lane` / `lane_ok`，两者都不计入这个违约数。**这个数必须是 0。** 正常交给 dsh 的
路由（`lane === 'dsh'`，以及旧档案里 `text_ok:false`）不是违约 —— 那种轮次本来就不属于
这条车道。`omni.shadow` 的 `cancelled`/`skipped` 另有口径（影子数据，不是接管）。

## 5.7 扁平 Pure Live —— 后台任务与播报投递

**持有**：每条任务的 `state` 在 `BackgroundTaskBus`；播报队列在
`src/app/announce-scheduler.ts` 的 `AnnounceScheduler`（`DialogRuntime` 只作门面）；
`origin: 'announce'` 那一份回复在 `OmniShadow`。
**驱动**：`LiveOrchestrator` 把 `tool_call` / `early_rule` / `image` /
`memory_silent` 收进总线，dsh 自己的 `onAnnounce` 走
`ingestExternalAnnouncement`；汇报经 `setTaskReporter` → `enqueueAnnounce` →
`flushAnnounce`。`VOICE_PIPELINE=cascade` 不走这一节。
`dispose()` 置 `disposed` 并停总线；之后 `respond` / `speakBackgroundReport` /
`finishLive` 的恢复点都直接返回。

### 前台决策 `decideLiveTurn`

`respond()` 开头先 `flushPendingReports()`（只补投没交出去的汇报）。
若装配了 `TaskControlRouter` 且有控制上下文（快照里有候选、暂停/可续播、正在播报，或内层还有活跃后台）：先 `resolve`
（超时缺省 2500 ms，失败回 `none`），再按 **await 之后**的快照和 attempt 令牌做
`validateControlDecision`。令牌变了、目标不在快照里、或是静默任务，子集取消和提优
降成 `ambiguous` 或 `none`，零副作用。`none` 不劫持。混合句先执行控制副作用，
再用 `remainingRequest` 继续下面这张表。路由器为 `null`（`TASK_CONTROL_ROUTER=0`
或没有 key）时这步零调用，六类控制标志仍由本地正则计算。

注入路由器之后，取消 / 选择性取消 / 暂停 / 续播 / 提优 / 进度**只**由已校验的决策
驱动；下面这张表的行序不变。然后把这一轮收成一张纯函数表，再 `switch`。穷尽，
没有落在表外的分支。表的**行序就是优先级**，第一个命中的行胜出：

`cancel_bg` > `cancel_selective` > `pause_hold` > `resume_partial` > `promote_priority` >
`photo_delegate` / `clock_override` / `progress_inquiry` / `live_with_bg_guard` / `confirm_asr` /
`live_direct` / `fallback_dsh`

| 事实（按这个顺序看） | 决策 | 做什么 |
|---|---|---|
| `isCancelRequest` 且 `cancelActive`（总线还有要汇报的任务，或 Outbox 还有 `pending` / `partially_delivered` 公告） | `cancel_bg` | `cancelReportable()`：停掉要播报的后台任务，待播公告逐条 `dismissed('user_cancel')`（只剩 `partially_delivered` 时也算取消目标），丢掉在途 omni，念取消句。取消前先快照活跃可汇报任务，取消后按账本当前 attempt 的真实状态逐项核验：全部确实取消才用兼容短确认；只要有一条仍是 `queued` / `running` / `unknown`（`rejected`），改用 `buildLiveCancelReceiptPrompt` 如实说哪些没停掉 |
| `selectiveCancelActive === true`（活跃可汇报任务 `>= 2`，且这句带指代取消语；纯全量取消与 0/1 任务不走这里） | `cancel_selective` | `discard()` 丢掉在途 Omni 回复；`resolveSelectiveCancelTargets` 解析目标：`ambiguous` 时零取消、只反问要取消哪一条并列出候选；`matched` 时逐条 `cancelBackgroundTask(taskId)`，用逐项真实结果与剩余活跃任务清单播报回执；一律不派 `memory_silent`。纯全量取消（`cancelActive`）优先走 `cancel_bg`，绝不因为句子里带「取消」二字就误停全部兄弟 |
| `isPauseRequest`（`pauseRequest === true`，如「停一下 / 暂停 / 等一下」） | `pause_hold` | `discard()` 丢掉在途 Omni 回复，以 `{ type: 'done', fullText: '' }` 静默收轮。**不调** `cancelAll`、不写 Outbox / 账本；内存 hold 由 `DialogRuntime` 置在 `AnnounceScheduler` 上 |
| `isResumeRequest` 且 `resumePartial === true`（Outbox 里有可续播的 `partially_delivered`，或有 `pending` 公告） | `resume_partial` | `discard()` 丢掉 Omni 推测回复；不派 `memory_silent`、不写空轮次 `remember`；`resumePartialAnnouncement('user_resume')` 把那条迁回 `pending` 并重新入队；以空 `done` 静默收轮。没有可续播条目时 `resumePartial` 不会置真，照下面的路径放行 |
| `promotePriorityActive === true`（`resolvePriorityPromoteTarget` 对「活跃可汇报任务 + Outbox 待播任务」命中唯一目标或明确歧义；取消 / 选择性取消 / 暂停 / 续播已先行排除） | `promote_priority` | `discard()` 丢掉推测直答；`matched` 时调用 `promoteBackgroundTask(taskId)` 提升纯内存门控，并用 `buildLivePriorityPrompt` 让 Omni 简短确认会先播该条，绝不重复委派；`ambiguous` 时零切换，只列候选反问要优先哪一条。不派 `memory_silent`。目标之后在 `failed` / `cancelled` / `attempt.cancelled` 终态，或全量取消时自动 `releaseBackgroundTaskPriority(...)` 放行普通播报 |
| 本轮带图，且 `photoHandOff`（`willServe()` 或 `canSpeakBackground()`） | `photo_delegate` | `discard()`，派 `image`，念拍照垫话 |
| 带图但车道开不了口 | `fallback_dsh` | 同步 `inner.reply`，再排队让 omni 说；说不了就只留文本 |
| 问钟点，且 `laneCanAnswer`（`willServe()` 或 `canAnswerText()`） | `clock_override` | 立刻 `discard()`，当场 `dispatchEarly`（`early_rule`），前台只念垫话 |
| 问钟点但车道开不了口 | `fallback_dsh` | 同步 dsh，不经 omni |
| `hasActiveReportable` 且 `isProgressInquiry`（如「查好没？」） | `progress_inquiry`（`willServe` / `answerFromText` / `canAnswerText` 全不可用时 `fallback_dsh`） | 读**真实**进度直答：先 `discard()` 推测音频，再把各任务的阶段词拼成 prompt 让 Omni 用自己的嗓子说，绝不另派一条后台任务；车道不能主动口播时退回快照直答（同 `live_direct`） |
| `willServe()` 或有 `answerFromText`，且命中任一守卫：`isActionRequest` / `isRealtimeFactRequest` / `needsBackendVerification` / `awaitingBackendReply` / `pendingBackendQuestion` / `entityGuard` | `live_with_bg_guard` | 先让 omni 开口，首块音频前没标 `delegate` 就丢弃并转后台。`pendingBackendQuestion` 只算「最新一条待播追问 + 用户这句给了实质补参」；`entityGuard` 是未核实专名。条件假设里的天气（「如果…不下雨的话就…」且没有显式问天气）不算实时事实 |
| `willServe()` 或有 `answerFromText`，`hasAsrDivergence` 且没被上面的守卫接走 | `confirm_asr` | 用同一 `commitSeq` 的 partial 与定稿分歧让 Omni 先问一句确认（账本仍记定稿）；没候选就按直答走，车道不可用或没出声则连同双候选交给 dsh |
| `willServe()` 或有 `answerFromText`，其余 | `live_direct` | `playLive`，没有可认领封段时改 `answerFromText` |
| 车道两个入口都没有 | `fallback_dsh` | 同步 dsh。`remember` 把车道写成 `'dsh'`，`lastLedgerLane()` 原样读出来（`pet` 仍当成没答过） |

`looksMemorable` 且决策不是 `cancel_bg` / `cancel_selective` / `pause_hold` / `resume_partial` /
`promote_priority` / `photo_delegate` / `progress_inquiry` / `confirm_asr` / `live_with_bg_guard` /
`fallback_dsh` 时，另派一条
`memory_silent`。它不进 `turnNo` 去重，也不播报。守卫轮与兜底轮已经把原话交给后台，
再补一条静默记忆就是双重提交；暂停 / 续播 / 进度查询本身也不是「值得记住的事实」。

**暂停、续播与 `AnnounceScheduler` 的内存 hold。** `pause_hold` 与 `resume_partial` 都只动
播报，不动后台任务与 Outbox 里的任务投递态：

- 显式暂停（`sentence` / `utterance` 整句是暂停语）在 `DialogRuntime.dispatch()` 里走
  `pauseAnnounce`（未注入时回退 `cancelAnnounce`），让 Outbox 把在途播报记成
  `partially_delivered`（保留 `remainingText`），并 `setHold(true, 'pause' | 'pause_sentence')`。
  `partial`（还没定稿的半句）只算「他还在说」，走普通打断，不置 hold、不标部分投递。
- hold 是**纯内存**状态：不改 Outbox / 账本、不超时、不清队列。置上时撤掉已排的安静窗 /
  退避重试；解除时只 `flush()` 一次，仍受相位与 800 ms 安静窗约束。
- 解除 hold 的两种来路：`utterance` 是纯续播句时记 `reason: 'resume'`，其余普通定稿记
  `next_utterance`；`clear()` 清队时一并复位 hold。
- 显式续播：`resumePartialAnnouncement('user_resume')` 把 `partially_delivered` 迁回
  `pending`（`earlyInterruptCount = 0`，`remainingText` 保留）并重新入队；目标已
  `delivered` / `dismissed` / 已 `pending` 时天然幂等返回 `null`，绝不重复入队。
- 追问后自动续播：前台轮**正常收尾**（`!interrupted`、未 dispose、队列里没有下一轮、
  FSM 已在 `listening`、没有 hold，且本轮不是暂停 / 取消 / 续播句）时 `DialogRuntime` 调
  `onForegroundTurnSettled({ text })`，Pure Live 接到 `resumeAfterInquiry()`；它只挑
  **非降级**的 `partially_delivered`（被更新的播报降级过的不续播），原因记
  `inquiry_resume`。已被播放结算转为 `delivered` / `dismissed` 的条目不在候选集内，自然返回 `null`；前台复述或逐字相同文本自 U1 起不再产生这种迁移，见 [ADR-0011](adr/0011-unified-outbox-playback-settlement.md)。

**宠物负票是旁路，不是前台轮。** 宠物环自己铸的票是 `{ no: < 0, gen: 0 }`，正常对话
永远铸不出这个坐标。`LiveOrchestrator.reply()` 在取消词判定与后台总线之前把负票原样
交给 `inner.reply()`；`cancelTurn()` 在 `foregroundActive` 检查之前把负票原样透传。
否则宠物提示词会被吞成「好，不查了」，或者被当成用户取消去停后台任务。正票语义不变：
只取消当前前台轮。

`live_with_bg_guard` **不在进 omni 之前派单**。工人晚一个微任务就会开跑，
提前派的 `early_rule` 会拿着 ASR 原话跑完，后面的改写查询赶不上。

| Omni 这一段里发生的事 | 派单 |
|---|---|
| 首块音频到达，守卫还开着，字节数仍是 0，`delegateReason()` 仍空 | `discard()`，0 字节外泄。`early_rule` 用原话，`meta.delegate: 'task'`，再排队短应声 |
| 事件流里出现 `delegate`（`output_item.added(function_call)` 可能比音频早约 150 ms） | 当场 `tool_call`。主查询是用户原话；`rewrittenQuery` 只在和原话不同时写进注记 |
| `done` 时还没见过 `delegate`，或流结束仍没有，且上面还没补过 | `dispatchEarly`：`source: 'early_rule'`，查询是原话 |
| `signal.aborted` 或 `disposed` | 不再补派 |

`live_direct` 里 omni 自己吐出 `delegate` 时，同一条 `finishLive` 也按 `tool_call` 派，
只是没有「没调工具就补 `early_rule`」这一步。`detectSubjectHallucination`
（`src/pipelines/entity-divergence.ts`）仍是导出的纯函数；`src/` 里没有生产调用
（只有定义，以及 `turn-router.ts` 里的一行注释），整段结束后不会再因专名听岔派 `early_rule`。

### `LiveSessionStore`

**持有**：`LiveOrchestrator.state`（`src/pipelines/live-session-store.ts`）。
**驱动**：`reduceLiveSession(state, event)`。纯函数，没有 IO。同一串事件得到同一份状态和同一批意图。
编排器 `apply` 之后按意图调用车道 / 汇报口：`sendFunctionCallOutput`、`deleteItems`、
`updateDynamicContext`、`deliver_report`。快照、回执、删项失败只记日志；只有汇报留在
`pendingReports`（见下）。快照字符串没变就不发 `sync_omni_snapshot`。空快照是空串。

| 事件 | 状态 | 意图 |
|---|---|---|
| `lane.replaced` | `epoch++`，清空 `sentToolCallIds`，轮次上的 omni item id 清掉。账本播种的任务重基到新 epoch，**不**把 `pending` 改成 `dropped`，在途任务也不改成 `cancelled` | 无（reducer 不产 effect）。编排器另清 `pendingReports`；快照没变但已有代际或非空快照时再 `syncDesiredSnapshot()` |
| `turn.delegated` | 记下任务和这一轮的工具 id | 有 `call_id` 就 `send_tool_output`：`accepted_running`，`executed: false` |
| `turn.early_guarded` | 记 `early_rule`。未核实助手项只清一次（`unverifiedReplyCleared`） | `delete_omni_items`。同句用户音频不在这张单子里 |
| `turn.recorded` | 写入 `assistantSpoken` 和 `lane`。有正文才更新 `lastAnsweredLane`；**不再按文本核销 Outbox，也不改任何任务投递态**（[ADR-0011](adr/0011-unified-outbox-playback-settlement.md)） | 快照若变了就同步 |
| `turn.reconciled` | 只改票据完全相同的最后一条的 `truncated` | 对不上就连序号都不动 |
| `task.lifecycle` | `queued` / `running` / `cancelled`。`upgraded` 只改还在 `queued` 的查询。终态不再回到排队 | 无 |
| `task.cancelled_all` | 要播报的 `queued` / `running` 进 `cancelled`，投递改 `dropped`。静默任务不动 | 无 |
| `task.completed` | 终态不可逆。取消之后迟到的成功丢掉 | 非静默则 `deliver_report`。`[原意]` 和 ASR 不同时，把 `canonicalUser` 写进轮次；界面纠偏附在这份汇报上，不另发 |
| `task.failed` | 同样不可逆 | 非静默则 `deliver_report` |
| `announce.settled` | `spoken` / `interrupted` 是播出结局；`dropped` 是**从未开始**就被用户 `clearAnnounce()` 清掉的结局（断连 `dispose()` 不产生 `dropped`）。`dropped` 只改仍是 `pending` 的条目，已经 `spoken` / `interrupted` 的不会被迟到的 `dropped` 改写；同一结局重复到达不推进 `seq`；`spoken` / `interrupted` 只来自播放结算或显式用户控制，不再由前台文本匹配产生 | 无额外意图；投影快照变了才由 reducer 结尾追加 `sync_omni_snapshot` |

任务执行态统一收敛为单一六态 `TaskExecutionState`（`src/task-identity.ts`）：`queued` / `running` / `completed` / `failed` / `cancelled` / `unknown`（详见 [ADR-0006](adr/0006-ledger-v2-outbox-correlation-compaction.md)）。
`[原意: …]` 由 `background-task-bus.ts` 从结论第一行剥下来，写进 `canonicalUser`。
快照里的纠偏行是「已核实说法：第 N 轮「原转写」→「原意」」。静默记忆不进这份快照。

委派被队列拒绝（句柄 `accepted === false` 或已 `cancelled`）时不写 `turn.delegated`，工具回执是 `{"status":"rejected_busy","reason":"background_queue_full"}`。按轮次去重交回已 `completed` / `failed`、但投影里已经没有该任务（`MAX_TERMINAL_TASKS = 64`，`src/pipelines/live-session-store.ts`）时，回执是 `{"status":"already_finished","taskId":...}`，同样不发 `turn.delegated`。成功路径仍是上表的 `accepted_running`。

总线上「排队中的 `early_rule` 可被后到的 `tool_call` 升级」仍然有效
（`clock_override` 就是进 omni 之前就派了 `early_rule`）。守卫轮自己不会在同一同步回合里先派粗查询。

### 前台显式绑定与播放结算（U2/U4）

`PlaybackDeliveryBinder`（[`src/playback-delivery-binder.ts`](../src/playback-delivery-binder.ts)）**不是一台新状态机**，只保存「本轮 `ticket → announceId[]`」临时播放元数据：

| 操作 | 行为 |
|---|---|
| `bind(ticket, entries)` | 按 `${no}:${gen}` 登记；按 `announceId` 去重、忽略空白 id；同票多次绑定合并；超过 `maxTrackedTickets`（缺省 64）按 FIFO 淘汰最旧票据 |
| `settle(reconciliation, outbox, onError?)` | 消费即删除该票绑定（重复调用返回 `[]`、0 写入）；缺 `inject` / `heardMs` / `totalAudioMs` / `generationComplete` 任一项时 fail-closed；公告不存在或已终态跳过；`settlePlaybackToDeliveryOutcome` 返回 `null`（零音频 / 非法时长）时**不** `recordAttempt`、公告保持 `pending`；否则 `recordAttempt(announceId, outcome, endedAtMs)`；单条异常只经 `onError` 上报；同票绑定 `>= 2` 条结构化公告且未完整播完时，连续音频无法切分条目边界，逐条按 `{ kind: 'interrupted', progress: 'early', remainingText: 本条完整剩余正文 }` 保守结算，零音频 / 非法时长仍保持 `pending` |
| `clear(ticket)` / `clearAll()` | 只清内存映射，0 Outbox / WAL 写入 |

Live 的公开路径：`enqueueAndBindForegroundAnnouncement(ticket, input, opts?)` 先做幂等 `outbox.enqueue`，公告仍 `pending` 时经既有播报出口投影给**当前连接**的 `AnnounceScheduler`，再绑定 `{ announceId, remainingText, spokenText?, explicitPause? }`；`reconcileTurnOutcome(info)` 保留 `turn.reconciled` 的普通对话结算，同时用同一份 `PlaybackSettlement` 结算 binder，并把 `delivered → spoken`、`partially_delivered → interrupted`、`pending` 保持待播投影回 `LiveSessionState`。Cascade 同口径（写 `ledger.outbox`、经 `emitToAnnouncer` 投影），`wrapCascadeWithLedger` 同时调用 `inner.reconcileTurnOutcome?.(info)` 与 `bridge.reconcileTurnOutcome(info)`。`dispose()` 只清绑定，未结算公告保持 `pending`。

Live `fallbackDsh` 与 Cascade `wrapCascadeWithLedger` 另走 `bindStructuredForegroundReport`：逐项按 `reply.reportItems[].targetIds` 反查账本中非静默、已终局 active attempt 的 `binding.asyncTargetId` / `childId`；已有独占 `pending` 公告只复用并重新绑定，Phase A 条目以 `requireUnclaimed` 入队后绑定当前 `ticket`，执行未终局（`queued` / `running` / `unknown` / `cancelled`）、静默或已 `delivered` / `dismissed` 的任务零绑定、零入队。总线侧 `settleStructuredBatchItems` 在本批没有未归属正文时保留被遗漏的原生 Phase A 兄弟（不并入 `input.spoken`、不摘其回退计时器），只对没有原生兜底的非原生 running 目标做兜底。

| 前台播放事实 | Outbox | 调度器 |
|---|---|---|
| 完整生成且 `heardMs >= totalAudioMs`、`truncated: false` | `delivered` | `shouldSkipBackgroundReport` / `shouldSkipAnnounce` 为真，零重复播报 |
| 零音频 / 首帧前打断 | 保持 `pending`，不写 attempt | 当前连接空窗补播 |
| 实质打断（如 `6s/10s`）或 `explicitPause` | `partially_delivered`，保留 `remainingText` | 露出 `partialNotes`，由续播接管 |
| `generationComplete: false` / 早段 `10/160ms` | 保守 `interrupted`，按 Outbox 规则保持 `pending` 或转部分投递 | 补播 / 续播接管 |

空窗调度本身仍走既有无票据 `recordAttempt`，不伪造 `PlaybackSettlement`；Web 多目标 `asyncDispatches` 已由 U3 对齐仓根口径（[ADR-0011](adr/0011-unified-outbox-playback-settlement.md) U3）；U4 的结构化 `voice_report`（`entries[].source_ids` / `reportItems` / 逐条 Outbox 拆分 / 路径 A 前台绑定 / `resumeFront` 续播）已落地，仅设备级 `playback_progress` 播放游标仍为后续规划。**无明确结构化来源**的委派话术（如「哥，我已经让他们去查了」）绝不绑定 `announceId`，也不领走任务结果的投递责任。

### effect 的执行：desired 与车道调用分开

`reduceLiveSession` 给出的只是 **desired**。`LiveOrchestrator.runEffect` 当场执行，
不另维持快照 / 工具回执 / 删项三本待补投账：

| 意图 | 做什么 | 失败后 |
|---|---|---|
| `sync_omni_snapshot` | `updateDynamicContext(snapshot)` | 只记日志。控制面自己的脏标记与 FIFO 见 §5.6 |
| `send_tool_output` | `sendFunctionCallOutput(callId, output)` | 只记日志。`callId` 为空、车道 `broken` 或 socket 未开时，控制面直接返回，不入队 |
| `delete_omni_items` | 滤掉空 id 后 `deleteItems` | 只记日志 |
| `deliver_report` | `commitReport` | 按汇报键留在 `pendingReports`；`flushPendingReports()` 在下一次 `respond()` 开头和后台生命周期里再试 |
| `emit_ui_asr_replace` | 不单发 | 纠偏字幕附在 `deliver_report` 上 |

- 一条 effect 抛错**不挡同批其它 effect**（`sendSnapshot` 把同步异常吞进日志）。
- `lane.replaced` 清空 `pendingReports`，不把旧连接上没交出去的汇报带进新车道；
  快照若没变、但 `epoch >= 1` 或本地已有非空快照，再 `syncDesiredSnapshot()` 一次。
- 车道方法缺失时可选调用直接跳过。这里的「发出去」只是本进程调用没抛，
  不是服务端确认。

> U2 起 `LiveSessionEffect` 已无 `mark_source_covered` 成员，`runEffect` 的 `coverSources` 分支一并删除；`AnnouncementOutbox.markSourceCovered` / `coveredRefs` 接口与单测保留、无生产调用方；U4 的结构化来源实际经 Outbox `enqueue` + `sourceRefs` + `PlaybackDeliveryBinder` + `recordAttempt` 闭环，不使用 `markSourceCovered`。

### 每条后台任务

内部相位唯一归 [`src/background-task-state.ts`](../src/background-task-state.ts) 的
`transitionBusTask`。表上没有的边一律拒绝，相位原样留下。`completed` / `failed` /
`cancelled` 是终态；`unknown` 不是，迟到的匹配回调仍可以 `complete` / `fail`。
`cancelling` 对外生命周期仍是 `running`（`lifecycleStateOf`）。

| 事件 | 接受的来源 | 到达 |
|---|---|---|
| `start` | `queued` | `running_local` |
| `handoff` | `running_local` | `handed_off`（带 `asyncTargetId`）。总线在目标为空时不发这条边，改为 `mark_unknown` |
| `complete` / `fail` | `running_local` / `handed_off` / `unknown` | `completed` / `failed` |
| `mark_unknown` | `running_local` / `handed_off` / `cancelling` | `unknown` |
| `cancel_queued` | `queued` | `cancelled` |
| `cancel_requested` | `running_local` / `handed_off` / `unknown` | `cancelling`（记住 `prior`） |
| `cancel_confirmed` | `cancelling` | `cancelled` |
| `cancel_rejected` | `cancelling` | 回到 `prior` |

```mermaid
stateDiagram-v2
    [*] --> queued : dispatch
    queued --> running_local : start
    queued --> cancelled : cancel_queued
    running_local --> handed_off : handoff
    running_local --> completed : complete
    running_local --> failed : fail
    running_local --> unknown : mark_unknown
    running_local --> cancelling : cancel_requested
    handed_off --> completed : complete
    handed_off --> failed : fail
    handed_off --> unknown : mark_unknown
    handed_off --> cancelling : cancel_requested
    unknown --> completed : complete
    unknown --> failed : fail
    unknown --> cancelling : cancel_requested
    cancelling --> cancelled : cancel_confirmed
    cancelling --> unknown : mark_unknown
    completed --> [*]
    failed --> [*]
    cancelled --> [*]
```

`cancel_rejected` 回到进入 `cancelling` 之前的 `prior`（`running_local`、`handed_off` 或 `unknown`），图上不单画。
工人循环的相位是另一台小机器：`idle → scheduled → draining → idle|scheduled`；
`disposed` 进得去、出不来。`dispose()` **不是**上面的取消边：不 `requestCancel`、
不 abort 在途 `execute`、不写账，只清本地追踪、扇出索引和原生回退计时器。
账本里的 attempt 保持原状。缺少非空异步目标时不能进入 `handed_off`，改为
`mark_unknown`（`missing_async_target`）。

**账本提交后才投影。** `BackgroundTaskBus` 与 `LiveOrchestrator` 都 `ledger.subscribe()`（`src/background-task-ledger-v2.ts`）。`appendBatch` 先落盘，成功后才提交内存视图与 `nextSeq`，然后整批通知；订阅者抛错不回滚。`attempt.unknown` / `attempt.cancelled` 由 `onLedgerEvents` 推进本地相位。

**早到宿主事件。** 绑定落盘前、且仍有在途轮次或扇出创建窗口时，`settled` / `cancelled` / `announcement` 进入 `UnboundHostEventInbox`（容量 `UNBOUND_HOST_EVENT_INBOX_CAPACITY = 64`，`src/unbound-host-event-inbox.ts`）。同键首份保留，满员淘汰最早一条。绑定成功后按到达顺序取出，重放时先 `settled` / `cancelled`（相对顺序不变），再公告。绑定失败丢掉匹配条目；在途轮次归零且不在扇出窗口时整箱清空。

**原生取消。** `aborted` / `cancelled` / `canceled` 的 `subagent.finished` 不进 A1 的 `recordResult`。`DshSession.onNativeCancelled`（`src/session.ts`）把 `HostCancelledEvent` 交给 `cancelNativeExecution`：上述子代理状态、`job/settled` 的 `kill` / `killed`（`cause === 'teardown'` 不产生事件），以及 `subagent-settled` 停止通知。恰好一条可取消候选、且 child/target 在账本中唯一时才 `requestCancel` 再 `confirmCancelled`。多条候选或 child/target 不唯一时只审计。确认写失败补 `markUnknown('cancel_confirm_failed')`。还对不上可取消的已移交尝试、且有在途轮次或扇出窗口时先入收件箱；该目标在账本里已经取消过则只审计。

**结果写失败。** `recordLedgerResult` 抛错后，`finishOk` / `finishErr` / 静默移交补 `markUnknown('result_record_failed')`。相位只随已提交的 `attempt.unknown` 进入 `unknown`；补写失败则本地投影不动。`rejectCancel` 写失败的原因是 `cancel_reject_failed`，收敛方式相同。

要播报的失败句走 `classifyBackendError` 的固定中文，不念异常原文。
取消或相位已经离开 `running_local` 之后，工人回来的结果不再另开一条汇报。

工人循环晚一个微任务才取队列。去重键是 `turnNo`，只对要播报的任务。
守卫轮不靠「同一回合里先粗后细」：`tool_call` 在 `delegate` 到达时才派，
`early_rule` 只在整段结束仍没有 `delegate` 时补上（见上一节）。
下面这张升级表留给确实会先入队 `early_rule` 的路径（例如 `clock_override`）。
表里的 `running` 是 `lifecycleStateOf` 的对外态，含 `running_local` / `handed_off` / `cancelling`。
`unknown` 不占这张去重表。

| 规则 | 行为 |
|---|---|
| 同一 `turnNo` 已在 `queued` / `running` / `completed` | 第二次 `dispatch` 记成去重，不再开一条 |
| 已在 `queued`，新来的是 `tool_call` | **升级查询**（以及带了的 `note`）。`early_rule` 不能把已经是 `tool_call` 的查询改回去 |
| 已是 `running` 或 `completed` | 不升级。这一轮已经在跑或跑完 |
| `failed` / `cancelled` | 摘掉这张 `turnNo` 表，同一轮可以再派 |
| `memory_silent`（或 `silent: true`） | **不参与** `turnNo` 去重。单独排在 `silentQueue`，工人先排空要播报的队列再取它。成功和失败都不发汇报。`cancelAll` 默认留着它，只有 `includeSilent` 才一起停 |

`image` 与 `tool_call` / `early_rule` 一样要汇报。dsh 内部
`run_in_background` / 子代理跑完的 `onAnnounce` **不进这条队列**（那边已经执行完），
`ingestExternalAnnouncement` 直接收成 `source: 'dsh_background'` 的
`BackgroundTaskReport`，后面仍走同一条播报投递。

插话和取消是两件事：

| 事件 | 总线 |
|---|---|
| 前台插话（`cancelTurn` / `abortSpeculation('barge_in')`） | **不取消**。`cancelTurn` 只在同步兜底那一次 `inner.reply` 还在等时，才把取消转进那一次 dsh。已经派进总线的任务继续跑，结果仍要说 |
| 显式取消（路由器为 `null` 时看 `isCancelRequest`；有路由器时只认已校验的 `cancel_all`）且还有要汇报的任务或待播/部分播报 | `cancelReportable()`：停掉要播报的排队和在跑任务。`memory_silent` 不动 |
| `dispose()` | 不走取消。总线进 `disposed`，本地任务表清掉，在途 dsh 不被 abort。之后的工人回调看到吸收态就停 |
| 取消确认之后 runner 才 resolve / reject | 相位已经不是 `running_local` 时 `finishOk` / `finishErr` 直接返回。不发汇报 |

已经 `deliver` 进播报队列的汇报不由 `cancelAll` 撤回。没念出去的抑制发生在
「还没变成 `BackgroundTaskReport`」这一侧。

暂停语两者都不是：不 `cancelAll`、也不丢已排队的播报，只置 `AnnounceScheduler` 的
内存 `hold`，下一句普通定稿解除后按序补播；`clear()` 清队时一并复位 hold。

### `origin: 'announce'` 与 `flushAnnounce`

汇报进了 `AnnounceScheduler` 的队列之后，§5.5 的四道闸先过。过了之后，Pure Live 的开口是
一台单独的投递机。`FloorArbiter` 这边：`phase === 'listening'` 时 `reply` 已释放，
`announce` 才占得上话筒（它抢不动 `reply`）；宠物看到 `announcePending` 就不再自己开口。
omni 这边再加一道空闲闸，空闲的定义是 `canSpeakBackground()`，要同时成立：
`serve !== 'off'`、`state === 'ready'`、`resp` 与 `pending` 都空、发声队列为空、`dirtyBytes === 0`。
差一条就在忙时 `response.create`，服务端会拒并且那一次 create 丢失。

`flushAnnounce` 见到 `verbatim !== true` 且挂了 `speakAnnounce` 时，把结果收成三态
（`LiveOrchestrator.speakBackgroundReport`）：

| 结果 | 条件 | 然后 |
|---|---|---|
| `spoken` | `canSpeakBackground()` 为真，`enqueueSpeech` 或 `speakFromText` 非 null，并且播过字节；或 0 字节但已确认打断（车道取消的早期重试耗尽后才走到这里；非车道取消的 0 字节打断直接结算） | `announce.settled` 写成 `spoken` 或 `interrupted`，单槽快照跟着变。真车道不再 `injectAnswer` |
| `defer` | 还没开口就 `disposed`、车道不空闲，或 `speakFromText` 返回 null；开口后 0 字节且已经 `disposed`；0 字节且 `wasCancelled() === true` 且早期重试未耗尽（早段打断，`progress: 'none'`，`defer_cancelled`） | **排回队首**，不立即写 `announce.settled`。`finally` 再排一个 800 ms 重试；重试耗尽后才结算 `interrupted_settled` |
| `fallback` | 车道没有 `enqueueSpeech` / `speakFromText`，或开口后 0 字节、不是打断且未 `disposed` | `allowTtsFallback !== false` 时 `speakCanned`。`VOICE_PIPELINE=live` 关掉这个开关：只展示文字。`noteFallbackAnnounceSpoken` 只把结局写成 `spoken` 或 `interrupted`，不调用 `injectAnswer` |

各出口都记 `announce.outcome`（`outcome` / `spoken_bytes` / `interrupted` /
`cancelled_by_lane`），含 `spoken`、`defer_*`、`fallback_zero_bytes`、
`interrupted_settled`、`skipped_terminal`；排障不靠 `announce.settled` 猜。

出队前的 `shouldSkipAnnounce`（接 `shouldSkipBackgroundReport`）命中的条目不会进这张表：
它已经不再是 `pending`（已 `delivered` / `dismissed`，或已有最终播放结算），直接跳过，
不重新开口、也不写第二条结算。

`needsVerbatimRead` 仍给报告带上 `verbatim`（显式逐字标记、长数字、IPv4、订单号、
带目录分隔符的代码路径、超过 180 个码点）和截到 160 个码点的 `summary`。
`VOICE_PIPELINE=live` 时 `allowTtsFallback` 为 false：`verbatim` 也进 `speakAnnounce`，
由 omni 念，不调用 `speakCanned`。只有这个开关还开着的旧路径，才在 `verbatim` 时跳过
`speakAnnounce`、直接 `speakCanned`。

用户在安静窗到来之前先开口：真车道的未播结论已经在单槽里，靠下一次
`sync_omni_snapshot` 对齐。`LiveOrchestrator` 不再调用 `flushUnspoken`。
`injectAnswer` 仍留在 `OmniShadow`，给按文本回注的调用方，不作为直播编排的第二条结论通道。

```mermaid
stateDiagram-v2
    [*] --> 四道闸 : enqueueAnnounce
    四道闸 --> 四道闸 : 正题未完 / 未满 800 ms / 开麦窗口有整句
    四道闸 --> 开口判定 : 闸全过，且不是逐字稿
    四道闸 --> fallback : verbatim
    开口判定 --> spoken : canSpeakBackground 且播了出去
    开口判定 --> defer : 车道不空闲、speakFromText 为 null，或 0 字节车道取消
    开口判定 --> fallback : 没有 speakFromText，或 0 字节且不是打断
    defer --> 四道闸 : 排回队首
    fallback --> 逐字TTS : speakCanned
    逐字TTS --> 静默回注 : 没被打断且还没注入
    spoken --> [*]
    静默回注 --> [*]
```

上图是 `allowTtsFallback` 仍为 true 的旧投递：`verbatim` 直接 `speakCanned`，
静默回注才 `injectAnswer`。`VOICE_PIPELINE=live` 把这个开关关掉，`verbatim` 也走
`开口判定`，fallback 只展示文字，不进「逐字TTS」。

`speakFromText` 开出来的那份回复 `origin` 固定是 `'announce'`，读端**只绑这一份**：

| 隔离 | 规则 |
|---|---|
| 不追用户的 `next` | 音频迭代停在自己的 `cancelled` / `closed` 上。`target.next` 是用户下一段封段，读了就把用户的音频抢走 |
| 用户的 `claim()` 不拿它 | `liveResp()` 见 `origin === 'announce'` 直接当没有。并段跟读只发生在用户那一份上 |
| 0 字节被打断 | `cancelBackgroundSpeech` → `outBytes === 0` 时标 `deleteOnDone`，done 时删助手项和 `function_call` 项。临时 prompt 的 user 项由 `deletePromptUserOnDone` 删掉（出过声的助手项仍留着）。这不是用户真话，不留给下一轮指代 |
| 已经出过声再被打断 | 不标 `deleteOnDone`，助手项留着，与 `interrupt()` 同一口径：用户听过的半句不能从历史上抹掉 |
| 不进 `omni.shadow` | `origin === 'announce'` 的 `response.done` 不发封段事件，避免被当成一次用户开口 |

播报期间 FSM 停在 `listening`，`bargeIn()` 对它不成立。掐断的唯一入口仍是
`DialogRuntime.dispatch` 里对非旧段、非纯语气词的 `partial` / `sentence` /
`utterance`：`interruptCanned()` → `cancelAnnounce()` → `cancelBackgroundSpeech()`。
一个字节都还没出去就走上面的 `deleteOnDone`；已经出声则助手项保留。

## 5.8 怎么验证状态轮转真的对

上面每节写的「转移条件」，代码里对不对不能靠读 —— 跑一场，看档案：

```bash
node --experimental-strip-types scripts/fsm-trace-check.ts <档案目录 | events.jsonl>
```

审计器在 [`src/fsm-trace.ts`](../src/fsm-trace.ts)，判据全部来自本文件与代码里的既有事实：

| 规则 | 违反时的意思 |
|---|---|
| `turn.nested` / `turn.orphanEnd` / `turn.unclosed` | 串行队列漏了，或者某轮被丢下 |
| `state.whitelist` | 有人绕过 `transition` 改状态，或转移表被改动 |
| `state.afterClose` | `closed` 之后还有活的东西在跑 |
| `state.audioBeforeSpeaking` | 先出声后进 `speaking`（插话窗口会错位） |
| `state.turnCovered` | 一轮里没见过 `thinking`/`speaking`（通知链断了，就是 P0-1 那类） |
| `state.settledAfterTurn` | 一轮结束后没落回 `listening`/`ending` |
| `barge.noAudioStop` | 被判插话却没发 `audio.stop`（喇叭停不下来） |
| `turn.tooLong` / `timing.stopToFirst` | 挂住，或者用户等太久 |
| `lane.fallback` | `isLaneFallback()`：`why === 'live-down'`，或 `has_lane === true && lane_ok === false && lane !== 'dsh'`；`lane_ok:false && text_ok:true` 只用于旧档案 —— 该 omni 答却退回级联，**用户会听到两副嗓子**（§5.6） |

状态事件来自 `dialog.state`（`DialogRuntime.notifyState` 落档）。**老档案没有这个事件**时，
状态那几条记「缺仪表」跳过 —— 与 `latency-report` 的 `null` 口径一致，不拿「没记录」冒充「没问题」。

## 5.9 确定性内核 —— 判定层是一台纯 Mealy 机

前面每节都是"哪台机器持有什么状态"。这一节是**它们共同的判定层**：
[`src/kernel.ts`](../src/kernel.ts) 的 `step(state, event) → [state, effects]`。
文件里没有 `await`、没有定时器、没有 socket —— 所以同一串事件在任何机器上 reduce 出
完全一致的结果（`scripts/kernel-replay.ts` 就是它的离线执行体）。

四个**正交区域**（Harel orthogonal regions），跨区只通过带因果戳的事件、只读对方快照：

| 区域 | 回答什么 | 尺子 |
|:--|:--|:--|
| `input` | 这一句说完没、解码在不在途 | 逻辑因果（`commitSeq`） |
| `dialog` | 话筒主权在谁手上 | 逻辑因果（票据 `no`/`gen`） |
| `playback` | 声音播到哪了 | **媒体时间**（字节/采样率） |
| `ledger` | 谁答过、答的什么 | — |

三条交互律（违反任何一条都会回到"灵异 bug"）：

1. **事件自带出生证**：跨异步边界发出的请求出发时盖上 `commitSeq`/票据，结果回来原样带回。
   `isCausallyStale()` / `isPreTurnCommit()`（定义在 [`src/kernel.ts`](../src/kernel.ts)，
   底层序号判据在 [`src/causal.ts`](../src/causal.ts) 的 `isPreTurnSegment`）是所有转移前的统一守门人。
2. **控制权与物理结算拆权**：`stale`（票据被顶掉，瞬时）归 `dialog`；
   `truncated`（少听了，后验）归 `playback`。两者分属不同区域，
   所以「播完瞬间被新轮顶掉」不会互相打架。
3. **跨区只读快照**：判打断只比 `event.commitSeq > dialog.ticket.baseCommitSeq`，
   不回头问 ASR「你是不是还在解」。

边界（**现状**，别搞混）：`step()` 按正交区域拆成 `stepInput` / `stepPlayback` /
`stepDialog`，自己只做因果屏障、吸收态守门和按区域路由。只有 `stepDialog` 改 `dialog.phase`；
`turnEnded` 落在 `stepPlayback`，已结算过的那一轮只原样重述。相位真相在 `dialog` 区域，
`KernelRuntime` 持有**唯一一份** `KernelState`。`DialogRuntime` 用 `attachPorts()` 绑上
生产 `KernelPorts`；`DialogFsm` 与 `TurnRunner` 都经 `dispatchAndApply()` 执行意图，
四条（`stopDeviceAudio` / `invalidateTurn` / `abortEngine` / `settleTurn`）**只跑一次**。
`KernelPorts.settleTurn` 把播完才知道的 `truncated` 与 `endedAtMs` 按 `{no, gen}` 票据
写进 `FrontedAgent` 的账本（`ConversationLedger.reconcileOutcome`）；重连用
`agent.lastLedgerLane()` 播种 `initialKernelState`。`DialogFsm` 仍是薄门面（翻译事件、
读 `runtime.state.dialog`）。`TurnRunner` 仍然 `await` 引擎事件和播放，但它**不再自己算账**，
也不再持有一份私有内核，也不再在 `run()` 里分 `omni` / `stream` / `pump`。出话只有一条泵：
构造时定下的 `FastVoiceEngine`，`run()` 只 `for await` 它的 `respond()`。生产由
`VOICE_PIPELINE` 二选一注入 —— `live` 是 `LiveOrchestrator.toEngine()`（omni 音频经
`LiveVoiceEngine`），`cascade` 是 `CascadeAgent.toEngine()`（同一份 `FastVoiceEngine`
契约；`CascadeVoiceEngine` 是这条约定的端口化实现）。没注入引擎的旧装配由
`AgentEngineAdapter` 把 `{ agent, tts }` 收成同一条 `respond()`。逐轮延迟埋点
（`tts.first` / `turn.end` 的 `dsh_ms` / `audio_s`）仍在 `TurnRunner`：引擎只报事实。
见 [ADR-0004](adr/0004-flattened-pipelines.md)。

**U1 起的播放完整性（`generationComplete`）。** 内核 `playback` 区域新增 `generationComplete`：`EMPTY_PLAYBACK` 与每次 `startTurn` / `bargeInTransition` / `turnEnded` 清区后均为 `false`；`{ type: 'audioComplete', ticket }` 只在播放区仍归这张票且票未过期时置 `true`，不进 `PHASE_EVENTS`、不改 `dialog.phase`，过期票或空播放区是纯空操作。`settleTurn` 把该值带给 `DialogRuntime`，`reconcileTurnOutcome` 必须完整转交 `{ ticket, inject, heardMs, totalAudioMs, truncated, generationComplete, endedAtMs }`；迟到且 `!ownsPlayback` 的 `turnEnded` 临时空播放区必为 `false`。`bargeIn` 在 `audioComplete` 之前发生时为 `false`（即便 `heardMs === totalAudioMs`），之后发生时为 `true`。业务投递完成判据只用它加 `heardMs >= totalAudioMs && !truncated`（[ADR-0011](adr/0011-unified-outbox-playback-settlement.md) §4），与普通对话的 `TRUNCATED_EPSILON_MS = 300` 分开。U2 起 `LiveOrchestrator` / `CascadeLedgerBridge` 把同一份七字段结算交给 `PlaybackDeliveryBinder`，只对 `{no, gen}` 绑定过的 `announceId` 写 Outbox；内核仍不持有 `announceId`，也不从正文反推。

**已知的一次真实事故**：打断那一刻内核就结算了那一轮（用户听到多少是后验事实，
清了播放区就没了），而那条 `async` 协程还会跑到尾巴再报一次 `turnEnded`。
不幂等的话，"少听了一半"会被重算成"听了 0 秒、没少听" → 该吞的答案反而被回注。
现在 `turnEnded` 发现这一轮已结算就**原样重述**同一份结算。

**意图执行失败只影响自己。** `KernelRuntime.applyEffects()` 按内核声明的顺序逐条执行，
单条意图抛错只写 `ports.log`，不阻断同批后面的意图（例如 `stopDeviceAudio` 失败不能把
`settleTurn` 一起带走）。幂等由端口侧守：`TurnRunner.invalidateTurn` 按整张 `{no, gen}`
票据 + `invalidated` 标志只作一次；`settleTurn` 端口只收下内核给的那份快照，执行层不
另算。`turnReport` 只写 `ledger.lastReport`，不产 Effect、不在 `PHASE_EVENTS` 里，
所以连接已进入 `closed` 之后，失败轮的收尾仍能落账。

## 5.10 续播、异步移交、上行水位（2026-12 对齐）

这一节只补 §5.7 / §9 没写到、但代码里已经在跑的转移。数字都来自当前 `src/`。

**双上下文续播。** 被打断或显式暂停的公告把已听片段放在投递记录的 `spokenText` 里。
`speech-residue.ts` 的 `collectAlreadyHeard` 只累计有声打断（`progress !== 'none'`）的非空
`spokenText`。`LiveOrchestrator` 用它决定要不要加「接着刚才说」导语（`resumeLeadIn`）；
正文只取 Outbox 的 `remainingText`，不再按全文倒切剩余。0 字的显式暂停不加导语。
自动续播仍只挑没被更新播报盖过的 `partially_delivered`；显式「继续」才允许回退到最新一条已降级的部分投递。`listPartialNotes()` 最多 `MAX_PARTIAL_NOTES = 2` 条：只取 `remainingText` 非空的 `partially_delivered`，再按时间升序返回（`src/announcement-outbox.ts`）。降级注记正文按 `DEGRADED_PARTIAL_NOTE_MAX_CHARS = 48` 裁剪（`src/pipelines/live-session-store.ts`；超出时留 47 个码点再加省略号）。

**异步移交。** 宿主给出 `asyncDispatches` 时按首次出现顺序去重，每条要有非空 `targetId`
和 `job` / `continuable_subagent`；仓根与 Web `InProcessDshAgent` 同口径（Web 侧由 U3 对齐，
见 [ADR-0011](adr/0011-unified-outbox-playback-settlement.md)），并保留 `childId` / `parentSessionId` / `label`。列表没有合法项才用单目标字段。`adoptDispatched`
不启动工人。缺目标时 `mark_unknown`，不进入 `handed_off`。正文不参与移交判定
（`control-tags.ts` 只管情绪头与 `[原意]`）。扇出至少两个目标、任务要播报、主标签非空且
不同于当前查询时，在 `handed_off` 上把主查询改成该标签并发 `label_refined`；
同一份查询写入 `binding.refinedQuery` 进 WAL，`copyHandoffBinding` 与压缩快照保留。重启后 `resolveOfflineAttemptQuery` 在它非空时直接用它，不再退回创建时的多问合并查询（见 [ADR-0006](adr/0006-ledger-v2-outbox-correlation-compaction.md) §2.6）。
兄弟任务各自建账。原生终局若先于自发轮正文，缺省等 `2500` ms
（`DEFAULT_NATIVE_SPEECH_FALLBACK_MS`）：`completed` 优先用缓存进度，只有清理后的
`detail` 的 `clean` 长度至少是缓存的两倍、且不少于 40、且未被缓存包含时才改用它，避免多项汇总只剩最后一项；
同一 attempt 一旦 Phase B 入队，回退计时器摘掉，不二次开口。`failed` 不读缓存，
口播走 `classifyBackendError`。

待播判定与压缩 INV-4 必留共用 `isAttemptSpeechPending(task, attempt, ledgerProcessEpoch, options?)`（`compact()` 必留只用缺省三参口径；`includeSilent: true` 只出现在 bridge 显式查询静默候选的调用点）。`speechEnqueued` 现在只表示「结果已进入投递系统（入队防重）」，生产唯一写路径是 `announce.enqueued`；`attempt.speech_claimed` 与 `claimAttemptSpeech` 冻结为历史 WAL 回放兼容，U1 起禁止新增生产调用方（[ADR-0011](adr/0011-unified-outbox-playback-settlement.md)）。前台复述、逐字复述、续播尾段复述都不再核销 Outbox；混合轮已念目标仍按上面的 `2500` ms 回退一次（at-least-once，允许适度重复）。U2 已拔除 `asyncConsumedInTurn` 的静默裁决：`DshSession.ask` 不再产出该字段，`LiveOrchestrator` 与 `CascadeLedgerBridge` 不再据此置 `silent: true`，混合轮一律按非静默收编（[ADR-0011](adr/0011-unified-outbox-playback-settlement.md)）；U3 已把 Web `InProcessDshAgent` 的多目标 `asyncDispatches` 对齐仓根口径，并从 `src/providers.ts` 与 Web `in-process-agent.ts` 彻底删除该字段（无遗留清理项）。Phase B 入队按「参数校验 → 幂等键（同键同 refs 返回原公告）→ `requireUnclaimed` 硬闸」执行：任一 `sourceRef` 已认领即抛 `SpeechAlreadyClaimedError`，零 WAL、不产生第二条公告；`recordResult` 默认路径遇已认领自动降级为只写 `attempt.result`（保留 `result.speech`），幂等键冲突不阻止该降级。合批预检中 running 但已认领的目标仍写 Phase A `attempt.result`（仅不入队、不 report、不挂兜底；全部已认领时亦然）。合批被硬闸拒绝时，批内未认领兄弟保持 Phase A 形状；总线先取消原生 Phase A 的逐条回退计时器，再为整批只挂 1 个兜底计时器，到期用 `isAttemptSpeechPending` 重过滤并仅以仍待播 refs 入队一次，全部 refs 结算即清除，再次被拒即放弃（不重排、不交付）。

**等待上限与释放。** 总线缺省不挂 `asyncTimeoutMs`。生产装配传入
`VOICE_ASYNC_TIMEOUT_MS`（缺省 `180000`），只在相位已是 `handed_off` 时挂一次性计时器；
到期记 `unknown`，不发失败播报，严格匹配的迟到回调仍可从 `unknown` 收到终态。
未传 `maxAsyncPending` 时同时最多 `DEFAULT_MAX_ASYNC_PENDING = 32` 条 `handed_off`（`src/background-task-bus.ts`）；再移交就 `expireAsync` 最旧一条，同样 `markUnknown`，原因串用当时的 `asyncTimeoutMs`（未配置则为 0）。`CascadeLedgerBridge` 传入 `Number.MAX_SAFE_INTEGER`，不按 32 条淘汰。
`DialogRuntime` 的前台轮走一条 `serialChain`：排队槽归零且相位回到 `listening` 时
`releaseQueuedSlot` 再 `flushAnnounce()` 一次，避免被跳过的排队轮把待播公告饿死。
`AnnounceScheduler` 在 `opening_mic` / `speaking` 期间的 `flush` 只是重入，不插队；
同一 `announceId` 在途时，续播迁回 `pending` 先放进 `pendingReenqueue`，不并列第二条。
`AnnounceFsm.enter` 在 `disposed` 之后只接受 `'empty'`。

**上行水位（ASR / 车道）。** `AsrFront` 用 `commitVoicedAt` 记下每个 `commitSeq` 封段瞬间的
有声水位（最近 `32` 个号），`lastAcceptedCommitVoicedAtMs` 只随被接受的新号前进，
同号重解码不能把它拖回去。`QwenRealtimeAsr` 在解码窗口里最多暂存 `32 * 8000` 字节
（8 s 16 kHz PCM16，`MAX_HELD_BYTES`），未就绪 backlog 默认同样是
`DEFAULT_MAX_BACKLOG_BYTES`。音频与 `commit` 边界在 backlog / held 里按到达顺序排列，
写失败从失败点起按原序退回，不把后面的段插到前面。服务端 `item_id` 对不上当前在途解码、
或已在 `staleItemIds`（上限 32）里的转写事件直接丢掉。`UtteranceAssembler.waitPendingDecode`
最多等 `decodeWaitMs`（缺省 `DEFAULT_DECODE_WAIT_MS = 400`）。车道侧
`omni/uplink-ledger.ts` 的 `MAX_HELD_BYTES` 同样是 8 s。

**下行音频积压。** `Connection.sendAudio`（`src/transport.ts`）单连接待写上限 `DEFAULT_MAX_AUDIO_BACKLOG_BYTES = 512 * 1024`（512 KiB）。构造参数给出有限数时向下取整且至少 1 字节，否则用该缺省。`socket.writableLength + audioQueueBytes + pcm.length` 超过上限就丢掉当前帧并累加 `droppedAudioFrames`，不把这一帧排进队列。`sendCall` 见到 `audio.stop` / `session.end`，以及 `sendControl('stop')` / `sendControl('end_session')`，会先 `clearAudioQueue()`。

**已知问题（没有复现或没有 PASS 审计，不记成已修复）。**

- 解码期补推时，若本段前面若干帧 `append` 已经写进随后失败的连接，这些已写出的前缀
  不会回到 backlog（`flushHeld` 只从失败的那一帧起重排）。未复现。
- 续作重试是否把等待上限接到新 attempt，以及 `dispose` 期间扇出兄弟会不会被误取消：
  `adoptContinuationHandoff` 里有 `armAsyncTimeout`，扇出循环里有 `isDisposed()` 提前退出，
  两处都没有通过审计。

## 6 一轮对话的完整时序

> **泵已经收成一条（2026-11-23）。** 下面主图里的「投机双轨 / 快车道 / TTS」是
> **cascade 引擎内部**的事，`TurnRunner` 只消费 `EngineEvent`。`live` 不走这张双轨，
> 见 §5.7 与分支 C。分支 C 里的 `willServeAudio` / `claim` 发生在 `LiveVoiceEngine`，
> 不在 `TurnRunner`。

```mermaid
sequenceDiagram
    autonumber
    participant U as 用户（设备）
    participant A as UtteranceAssembler
    participant SC as SessionCore
    participant FSM as DialogFsm（内核门面）
    participant AS as AppSession/FloorArbiter
    participant TR as TurnRunner
    participant FA as FrontedAgent
    participant D as dsh
    participant T as TTS

    U->>A: 上行音频 → ASR 中间结果/整句
    A->>A: 判停（可能要「再等一拍」）
    A->>SC: accept（整句）
    SC->>FSM: bargeIn()? 仅 speaking 成立
    SC->>FSM: beginTurn() → ticket{no, gen}
    SC->>AS: onDialogState('thinking')
    AS->>AS: handoff(user → reply)
    SC->>TR: run(text, ticket)
    TR->>FA: reply(text, …, {ticket})
    par 投机双轨
        FA->>D: 同一句话同时发出
        D-->>FA: 流式增量（缓冲，不推 TTS）
    and
        FA->>FA: 快模型判定
    end
    alt 快车道胜出
        FA->>D: cancelTurn(ticket)（掐掉在途那一轮）
        FA-->>TR: 快车道的答复
    else 交给 dsh
        FA-->>TR: 放掉缓冲 + dsh 的答复
    end
    TR->>T: 首批文本 → continue-task（流式），或逐句合成
    T-->>TR: 首块音频（此刻才发）
    TR->>FSM: audioStarted(ticket) → speaking
    Note over TR,FSM: 顺序是**先拿到首块音频，再进 `speaking`**
    TR->>U: 下发这一块
    TR->>T: 后续文本继续喂（边生成边合成）
    TR->>TR: 播放进度（设备 played 回执 或 时长估算）
    TR->>FSM: audioDone(ticket) → listening
    TR->>AS: onDialogState('listening')
    AS->>AS: release(reply)
```

> **`audioStarted` 的位置别画错**（2026-11-19 核对）：它在 `turn-runner.ts` 的 `emit()`
> 里，紧挨着 `downlink.sendAudio()` —— 也就是**首块音频真要下发的那一刻**，不是回复
> 文本到达时。`fsm-trace.ts` 的审计规则「`tts.first` 必须落在本轮、且在 `speaking`
> 之后」就是靠这个顺序成立的。
>
> 一张画早了的图会让人以为「进入 `speaking` 到出声之间有 380 ms 空窗、吸收窗口因此
> 缩水」——**不成立**。那张图如果真搬到代码里，`speaking` 就会在用户听不见东西的时候
> 成立，插话窗口反而错位。

### 分支 A：用户插话

```mermaid
sequenceDiagram
    autonumber
    participant U as 用户
    participant SC as SessionCore
    participant FSM as DialogFsm（内核门面）
    participant KR as KernelRuntime
    participant KP as KernelPorts
    participant TR as TurnRunner
    participant FA as FrontedAgent
    participant D as dsh

    U->>SC: 说话（speaking 期间，带 commitSeq）
    SC->>SC: isPreTurnCommit(commitSeq)
    alt 开轮前的旧段
        Note over SC: 返回 drop，why 为 pre-turn，不调用 bargeIn
    else 这一段算数
        SC->>FSM: bargeIn(text, commitSeq)
        FSM->>KR: dispatchAndApply
        KR->>KP: 三条固定 + 有播放残留时 settleTurn，各一次
        KP->>U: stopDeviceAudio，设备 audio.stop
        KP->>TR: invalidateTurn
        TR->>D: cancelTurn(ticket)
        KP->>FA: abortEngine(barge_in)，dropPrefetch
        KP->>FA: settleTurn，reconcileTurnOutcome
        Note over FSM: gen + 1，回到 listening
        Note over D: 迟到的增量按票据 no 与 gen 丢弃，打不到下一轮
        SC->>FSM: beginTurn，新票据（gen 已 +1）
    end
```

### 分支 B：快车道胜出

```mermaid
sequenceDiagram
    autonumber
    participant TR as TurnRunner
    participant FA as FrontedAgent
    participant D as dsh
    participant T as TTS

    TR->>FA: reply(text, …, {ticket})
    FA->>D: 投机起跑
    FA->>FA: 快模型推出第一个字
    FA->>D: cancelTurn(ticket)
    FA->>FA: innerMode = drop（丢掉 dsh 的缓冲增量）
    FA-->>TR: 快车道的整句
    TR->>T: 合成并下发
    D-->>FA: rejection（被掐后没文本）／或已作废
    Note over FA: 起跑时就挂了 catch，迟到的结局不会带走进程
```

### 分支 C：omni 直出（`OMNI_ANSWER=full` / `VOICE_PIPELINE=live`）

omni **不等定稿**：封段在 `onCommit`（20 ms）先跑，早于 `onSttCommit`（150 ms）的 `stt.commit()`，用 `asr.commit.lane_seq` 配对。
图里的 `willServeAudio` / `claim` 是这条车道的时序；生产调用点在 `LiveOrchestrator`
（`playOmni` / `playLive`），`LiveVoiceEngine` 是同一契约的端口化实现，`TurnRunner`
只收 `EngineEvent`。Pure Live 这一轮走哪条分支由 `decideLiveTurn` 决定（§5.7），
不在 `TurnRunner` 里再分一次。后台结论的开口也见 §5.7。

```mermaid
sequenceDiagram
    autonumber
    participant U as 用户（设备）
    participant P as UplinkPipeline
    participant A as UtteranceAssembler
    participant VS as VoiceConnection
    participant OS as OmniShadow
    participant SC as SessionCore
    participant TR as TurnRunner
    participant FA as FrontedAgent

    U->>P: 上行音频
    P->>VS: onSpeechOpen(preroll)
    VS->>A: resetAudio(preroll)
    VS->>OS: restart(preroll)（cancel 上一份 + 解除闭嘴）
    P->>VS: onFrame(AudioFrame)
    VS->>OS: feed(frame.pcm, frame.voiced)（静音只进 ring，不发）
    Note over A: 静音 20 ms
    A->>VS: onCommit(silenceMs)
    VS->>OS: seal(laneSeq, silenceMs) —— 车道 20 ms 起跑
    OS->>OS: commit + create 连发 → busy
    Note over A: 静音到 150 ms
    A->>VS: onSttCommit(silenceMs)
    VS->>VS: stt.commit()，用 asr.commit.lane_seq 与 laneSeq 配对
    rect rgb(235,245,255)
    Note over A,VS: 判停 / 定稿（①b，~210 ms）与 omni 生成并行
    end
    A->>SC: accept（整句）
    SC->>TR: run(text, ticket)
    TR->>FA: willServeAudio(text)  ← 起流式 TTS **之前**
    FA->>FA: routeTurn()（live 只看 willServe 健康度）
    FA-->>TR: true → 不开 TTS task
    TR->>FA: reply(text, …, {ticket})
    FA->>OS: claim()
    Note over OS: 首块通常还没到（认领约 220 ms，首块约 640 ms）。手里那份被顶掉时，认领排队中的下一份
    FA-->>TR: AgentAudioAnswer（text/speech 是**活 getter**）
    loop 每个音频块
        TR->>OS: chunks.next()
        OS-->>TR: PCM 24 kHz
        TR->>U: 下发（首块前 fsm.audioStarted → speaking）
    end
    TR->>FA: interrupt() / discard()
    TR->>FA: noteServedTurn(text, speech, truncated)（内核结算；仅 !delegated 时记）
    TR->>FA: 委派轮 injectAnsweredTurn(text, speech, inject)（settleTurn.inject：spoken / unspoken）
```

三条与 §6 主图不同的地方，都是有意的：

| 差异 | 为什么 |
|---|---|
| omni 在 `onCommit` 起跑，早于 `beginTurn()` | 推迟 241 ms 到定稿才 `create`，首块从 664 掉到 887，输给级联的 835 |
| `willServeAudio()` 在流式 TTS 之前问 | 那一步会真开一个合成 task，而 omni 轮没文本可送，服务端拒空文本 → 整轮退化 |
| `speech` 在 drain 之后才读 | 它是活 getter；被打断时当前值正好是「已播出去的部分」，审计与续话要的就是它 |

## 7 DshSession —— 进程代次与主轮相位

**持有**：`DshSession`（`src/session.ts`）。进程机和轮次机正交：`procGen` 管子进程，
`turnPhase` 管主会话这一轮。

### 轮次 `DshTurnPhase`

| 状态 | 含义 |
|---|---|
| `idle` | 没有在等的主轮，也没有放手后还在跑的委派轮。`isBusy()` 为假 |
| `prompting_rpc` | 正在等 `session/prompt` 的响应 |
| `awaiting_idle` | prompt 已被接受，在等这条主会话的 `idle` |
| `detached_running` | 调用方已经 `detachTurn`，dsh 那一轮还在跑 |

`askSdk` 从写 `activeTicket` / `onIdle` / `turnPhase` **之前**进入 `try`。
`finally` 清掉等待者和票据，相位落到 `detached ? detached_running : idle`。
`session/prompt` 抛错不会把 `isBusy()` 锁死。

`detachTurn(ticket)` / 取消侧的票据核对：`activeTicket === null`，或 `{no, gen}` 对不上，
直接丢掉。放手轮的文本在 `detachedText`，和下一轮的 `assistantText` 分开。
`turn/end` 对上 `detachedTurn` 时，若相位还是 `detached_running` 就回到 `idle`；
新一轮已经在 `prompting_rpc` / `awaiting_idle` 时不动它。

```mermaid
stateDiagram-v2
    [*] --> idle
    idle --> prompting_rpc : askSdk 写入票据
    prompting_rpc --> awaiting_idle : session/prompt 成功
    prompting_rpc --> idle : RPC 抛错（finally）
    awaiting_idle --> idle : 主会话 idle，且没有放手
    awaiting_idle --> detached_running : detachTurn 之后 finally
    detached_running --> idle : 本轮 turn/end，或显式取消
```

### `tailSwallow`

`idle` 不带轮号。上一轮的尾巴用三态挡住，避免叫醒新一轮的 `onIdle`，
也避免旧 `assistant/message` 写进新一轮：

| 相位 | 何时进入 | 下一步 |
|---|---|---|
| `none` | 没有旧尾巴 | — |
| `awaiting_old_turn_start` | `askSdk` 时自发轮还活着，而且旧 `turn/start` 还没到 | 吃掉那条 `turn/start`，改成 `awaiting_old_idle` |
| `awaiting_old_idle` | 旧 `turn/start` 已过（含放手轮刚 `turn/end`） | 吃掉紧随的那条 `status=idle`，回到 `none`。其间若先来了新的 `turn/start`，说明旧 `idle` 不会来了，直接 `none`。两条吞噬相位见到 `idle` 都回到 `none` |

`tailSwallow !== 'none'` 时，主轮的 `assistant/message` 不写入 `assistantText`。

### `procGen` 与 `openSessionId`

每次 `handshake` spawn 时 `procGen++`，`close` / `error` / `stop()` 的 2 s 强杀都抓住自己那一代。
`myGen !== procGen` 就返回：不 reject 新进程的 pending，不写新的 `exitError`，也不 `kill` 新进程。

`isMainSession` 要求事件上的 `sessionId` 非空且等于 `openSessionId`。
`session.event` 先喂 `TaskBoard`，对不上主会话就返回：不写 `assistantText`，不推 `turn/start` / `turn/end`。
`session.status` 同样先过这道门，子会话的 `idle` 不唤醒主轮。

## 8 VoiceConnection —— 开麦 `MicPhase`

**持有**：`VoiceConnection` 的 `MicController`（`src/voice/mic-phase.ts`）。唯一写入点是
`enterMic`；非法迁移打日志并保持原状。连接就绪**不再自动开麦**，没有 1.5 s 宽限观察窗，
也不再有宽限定时器。

| 状态 | 含义 |
|---|---|
| `idle` | 没在等设备开麦（连接就绪、或 `listen.stop` 已收回） |
| `opening` | 显式 `listen.start` **已经发出去**，在等第一帧非空上行 |
| `open` | 看到了非空上行音频，麦确实在采集 |
| `closed` | 吸收态。`onClose` / `absorb()` 进入，等麦的人一律 `false` |

`canEnterMic`：`idle → opening`，`opening → open | idle`，`open → opening | idle`，
任意状态 → `closed`；`closed` 不能再出去。**没有 `idle → open`**：连接就绪后设备自己推流
不算「开麦成功」，那些帧不推进相位，也不触发 `onOpened()`。

`listen.start` 只由播报 / 宠物显式发起。设备层把字节真交出去之后才调
`noteListenSent({ op: 'listen.start' })` 进入 `opening`；发送失败留在原相位。
`noteUplinkAudio()` 只在 `opening` 时进入 `open`、叫醒 `awaitMicOpen` 并触发 `onOpened()`。
`listen.stop` 成功且当时是 `opening` / `open` 时回到 `idle`，并放开等麦的人；回到 `idle`
后的尾包不得把相位翻回 `open`。

`closing`（`linkClosing`）或连接已关时，`listenStartBlocked` 拒绝再发 `listen.start`，
`noteListenSent` 也不再推进相位。`beginClose()` 只挡后续开麦；`absorb()` 进入 `closed`，
清掉等麦超时并立刻以 `false` 结算全部等待者。

```mermaid
stateDiagram-v2
    [*] --> idle
    idle --> opening : 显式 listen.start 已发出
    opening --> open : 首帧非空上行
    opening --> idle : listen.stop 已发出
    open --> idle : listen.stop 已发出
    open --> opening : 再次显式 listen.start 已发出
    idle --> closed : onClose / absorb
    opening --> closed : onClose / absorb
    open --> closed : onClose / absorb
```

## 9 ASR / TTS —— `wsGen`

`QwenRealtimeAsr`、`AliyunAsr`、`OmniTts` 各自持有 `wsGen`。
`connect` 时先 `++wsGen` 并记住 `myGen`；`open` / `message` / `close` / `error`
以及 `await` 之后的第一行都核对 `myGen === wsGen`（再加「是不是这一条 socket」）。
对不上就返回，必要时把那条旧 socket 关掉。

`close()` 与 `drop()` 都再 `++wsGen`，让还挂在建连 `await` 上的那一次失效。
Qwen 的 `drop` 与 `close` 共用 `resetSessionState`：清 `dirty`、`awaitingDecode`、
`pendingVoice`、`holdActive`、`commitDeferred`、`commitWhenReady`、`discardLeft`、
积压缓冲，并 `resolveDecode()`，`whenDecoded()` 不会一直挂着。
未就绪时 Qwen 的 `backlog` 是音频帧或 `commit` 边界，`session.updated` 置就绪后按到达顺序补发；
套接字中途不再 `OPEN` 时，剩余条目放回队尾，不在死连接上继续推。
解码窗口的暂存上限和 `item_id` 隔离见 §5.10。
Aliyun 的积压是裸 PCM；`TranscriptionStarted` 里先按到达顺序刷完，再把 `ready` 置上。

`OmniShadow` 不在这张表里：它的吸收态是 `broken`，清理只走 `teardown()`（§5.6）。

## 10 浏览器 VoiceClient —— `ClientPhase` + `startGen`

**持有**：`packages/dsh-voice-web` 的 `createVoiceClient`。清理只有 `teardown(emitClose)`。

| 状态 | 含义 |
|---|---|
| `idle` | 还没 `start` |
| `starting` | 正在 `resume` / `getUserMedia`。这一次的 `startGen` 已加一 |
| `connecting` | 媒体就绪，WebSocket 还没 `open` |
| `open` | Hello 已发出，可以上下行 |
| `closed` | 吸收态。`start()` 再调用直接抛错，要换一个实例 |

`teardown` 在已经是 `closed` 时返回。否则：相位写成 `closed`，`startGen++`，
停采集、停播放、摘掉 socket 监听并关闭，关掉 `AudioContext`。
`emitClose === true` 时只发一次 `close`（页面自己的结束按钮传 `false`，避免和 `onclose` 套娃）。
`FrameDecoder` 超长、`onerror`、`onclose` 都进这一个入口。

`start()` 在每次 `await` 之后看 `phase === 'starting' && myGen === startGen`。
对不上就停掉这次才拿到的麦和 context，然后返回。`closed` 之后 `send` 与下行帧都丢弃。

```mermaid
stateDiagram-v2
    [*] --> idle
    idle --> starting : start（startGen++）
    starting --> connecting : 媒体就绪且代次未变
    starting --> closed : close / 权限失败 → teardown
    connecting --> open : ws.onopen，代次仍是这一次
    connecting --> closed : onclose / onerror / close
    open --> closed : onclose / onerror / 帧超长 / close
```

## 11 不变量

这些是上面几台机器在当前代码里守着的边界。序号与重构验收单对齐。

| 编号 | 代码里怎么守 |
|---|---|
| **INV-1** | `evaluate` / `rearmFromSpeakingMore` 每次 `await` 之后走 `isStaleEval`。期间有过 `onVoiced` 则 `evalEpoch` 已加一，旧协程退出，不 `flush` |
| **INV-2** | 生产帧的 `voiced` / `silenceMs` 只来自 `EnergyGate`（`voiceDebounceFrames: 2`）。`addFrame` 把同一份交给 `SilenceTriggers`。`speculateMs` 与封段门槛显式 `≤ 0` 时关闭 |
| **INV-3** | 只有 `stepDialog` 改 `dialog.phase`。`turnEnded` 只结算播放区与账本。`receiptEnded` 对过期票是空操作 |
| **INV-4** | 内核 `isStaleTicket` / `ticketMatches` 同时比 `no` 与 `gen`。`TurnRunner.isTurnDead` 把 `DialogFsm.isStale`（只比 `gen`）和 `isCurrent`（只比 `no`）合在一起 |
| **INV-5** | `UplinkPipeline.closed`、`UtteranceAssembler.disposed`、`MicPhase.closed`、`PhotoInbox.disposed`、`OmniShadow.broken`、`VoiceClient.closed`、`LiveOrchestrator.disposed` 进入后不再接新帧、新定时器或新一轮 |
| **INV-6** | `OmniShadow` 离开 `ready`/`busy` 后，`willServe` / `canAnswerText` / `canSpeakBackground` 为假。下一轮 `decideLiveTurn` 落到 `fallback_dsh`，账本车道是 `dsh` |
| **INV-7** | Qwen / Aliyun / OmniTts 的旧 socket 回调被 `wsGen` 挡住。Qwen `resetSessionState` 解开 `whenDecoded`，积压按 FIFO 补发并保留 `voiced` |
| **INV-8** | 子会话事件过不了 `openSessionId`。旧 `procGen` 的退出不碰新进程。`askSdk` 的 `finally` 把相位归回 `idle` 或 `detached_running`。过期票据的 `detachTurn` 是空操作。`tailSwallow` 吃掉旧轮那条不带轮号的 `idle` |
| **INV-9** | `live_with_bg_guard` 在首块音频前没有 `delegate` 就 `discard` 并补 `early_rule`；已经标了 `delegate` 才派 `tool_call`，主查询是用户原话。`announce.settled` 的 `spoken` / `interrupted` 在 `playAudio` 确认之后才写，`announce.settled` 的 `dropped` 只由 clear 清掉的 `pending` 条目写，失败不写结算（§5.5、§5.7）。真车道用单槽快照，不靠 `injectAnswer` 堆结论 |
| **INV-10** | 话筒只写在 `AppSession.floor`。宠物经 `acquireFloor` / `releaseFloor` 看到同一份。`DialogRuntime.dispose` 取消旁白并 `photos.dispose`；`onClose` 先把开麦收成 `closed` |
| **INV-11** | 生产上行只在 `VoiceConnection` 构造管道时传入 `voiceDebounceFrames: 2`。能量门自己的缺省仍是 1，给不走这条装配的调用方。`assemblerSilenceFromGate` 把配置里的 `0` 原样传下去 |
| **INV-12** | `appendToken` 只把 `ENOENT` 当成空表，其它读失败原样抛出。帧超长、连接错误、主动关闭都进 `VoiceClient.teardown` 一次 |

## 12 插件启动与桌宠（索引）

语音栈仍是仓根那一套。下面只索引 `packages/dsh-voice-web` 里两台小机器，转移细节以源码为准。

**启动**（`src/driver.ts` 的 `apply`，相位在 `src/driver-policy.ts`）：

| 机器 | 状态 | 转移 |
|---|---|---|
| `HostPhase` | `discovering` / `host` / `standalone` / `stopped` | 只有 `discovering` 能进 `host` 或 `standalone`。卸载从任意相位进 `stopped`。晚到的 `webServer` 不能把已经退回独立桥的进程再挂一次 |
| `StackPhase` | `waiting` / `booting` / `up` / `stopped` | `boot` 只从 `waiting` 进入 `booting`。`booted` 在 `booting` 时留下 `release`；若当时已经 `stopped`，这份 `release` 立刻执行 |
| `VoiceBackendState` | `starting` / `ready` / `failed` / `stopped` | 面板上的 `voiceReady` / `voiceError` / `pipelineMode` 只从这一份派生 |

`bootVoiceStack`（`src/boot-voice-stack.ts`）在栈起来时调用同步副本里的 `loadSharedVad`。
模型缺失或加载失败退回能量门，不阻断插件启动。`mode: 'host'` 先挂桌宠 UI，不等语音栈预热完。

**桌宠**没有单独的 `src/pet/` 目录，都在 `src/browser/pet-*.ts`：

| 文件 | 状态 |
|---|---|
| `pet-sprites.ts` | `SpritePhase`：`idle` / `listening` / `thinking` / `speaking`。选图顺序是说话、倾听、预览、保持中的情绪，其余是 `calm`。`thinking` 没有自己的图。情绪保持 `EMOTION_HOLD_MS`（4500 ms） |
| `pet-ui.ts` | `reducePetUi` 把相位、字幕、链路收成界面状态。气泡空闲 `BUBBLE_IDLE_MS`（7000 ms） |
| `pet-talk.ts` | `stepTalk` 按底轴 RMS 更新倾斜和缩放。没有说话时回到 `idleTalkPose` |
| `pet-widget.ts` | 把上面几份接到 DOM。点击区域在 `pet-hit.ts`，松手吸附在 `pet-drag.ts` / `pet-geometry.ts` |
