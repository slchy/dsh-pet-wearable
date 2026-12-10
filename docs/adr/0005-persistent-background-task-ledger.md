# ADR-0005 持久化后台任务账本与子代理续作

- 状态：已被 [`ADR-0006`](./0006-ledger-v2-outbox-correlation-compaction.md) 替代（历史状态：已冻结，作为实施基线；独立复审结论：可进入测试设计）

> [!WARNING]
> **历史归档：本文仅作 Schema v1 架构存档。**
>
> ADR-0005 正文保留 v1 时期的设计背景、状态机与实施基线，不再代表现行实现契约。
> 现行后台任务账本、Outbox 投递、宿主相关性、原生 settled 与账本压缩契约，
> 已全部由 [`ADR-0006`](./0006-ledger-v2-outbox-correlation-compaction.md) 定义，
> 并以其为唯一准绳；本文任何与 ADR-0006 冲突的描述均以 ADR-0006 为准。
> 下文原有 v1 历史正文保持原样，请勿据其实现或修改现行代码。

- 替代原因：执行与投递解耦；退役 `announce.jsonl`，以单一账本为唯一真相源；以宿主结构化事件替代 overlap/FIFO 归属猜测；以原子账本压缩约束 WAL 增长
- 目标：跨进程重启保留后台任务事实、未播结果和本地 continuable subagent 的续作入口
- 约束：复用 `BackgroundTaskBus` 现有状态轮转；恢复执行必须生成新的 `attemptId`

## 1. 调查结论

当前后台任务由三份内存状态共同组成。

| 事实 | 当前持有者 | 跨进程能力 |
| --- | --- | --- |
| `queued/running/completed/failed/cancelled` | `BackgroundTaskBus` | 不保留，重启后实例消失 |
| dsh `job`、`subagent/catalog` 观察值 | `TaskBoard` | 不从历史日志重建，主会话下一轮还会清空 child 列表 |
| 未连接时的已形成播报 | `AnnounceStore` | 已具备到播报队列的至少一次交接 |

`DshSession` 目前只在第一次 `ask()` 内执行 `session/resume`，启动时没有独立恢复动作。resume 失败会改开新主会话，因此续作前必须核对预期 `parentSessionId` 与实际恢复后的会话。

local continuable child 的持久 Session 是续作前提；resident activation、inbox、父子所有权图、活动执行和 parent mailbox 不视为跨进程事实。重启后由主会话重新调用 `send_message`。当前仓库没有直接 child delivery API，也没有消费 `send_message` 的 `tool/result`；实现必须补上结构化观察端口，不能只信模型文本 `[ASYNC]`。

> 注（2026-12-10）：初次异步移交的绑定证据已由 [ADR-0008](0008-cordis-async-dispatch-ssot.md) 收口为宿主 `asyncDispatches`（唯一目标时才填单目标字段）。本段正文不改。本段对模型文本 `[ASYNC]` 的依赖已被 [ADR-0010](0010-remove-async-text-protocol.md) 取代：正文不参与移交判定。

普通 bash/pwsh job 的进程和输出 ring 不恢复。持久账本只能记录它进入 `unknown`，由用户明确要求后重新执行。

`asyncTargetId` 能定位 child 或 job，却不能识别同一个 child 的不同执行尝试。重试后必须增加 `attemptId`，回调只按尝试信封结算。`session/fork` 返回值里的 child 是新主会话，不是本文的 subagent `childId`，两者不得混用。

## 2. 决策

### 2.1 两层身份与投递身份

`taskId` 表示用户看到的逻辑任务。一次任务可以拥有多次尝试，但至多一个当前活动尝试。

`attemptId` 表示一次实际执行。每次首次派发、显式重试和续作都生成新的随机值。旧尝试保留在账本中，便于审计、独立补播和迟到回调过滤。

```text
taskId = 用户要完成的那件事
attemptId = 这件事的一次实际执行
deliveryId = taskId + ":" + attemptId
```

`processEpoch` 表示本地进程代次。它用于诊断、单写者锁和恢复分组，不承担回调因果判定。因果判定使用 `ledgerSeq`、`taskId`、`attemptId` 和目标绑定。

### 2.2 运行态继续使用现有五态

`BackgroundTaskBus` 继续使用当前状态和迁移。

```text
queued → running → completed
                  ↘ failed
                  ↘ cancelled
```

`handoff` 记录执行类型和预期目标；`delegated=true` 才表示本地总线已进入 `asyncPending`。后者只在当前进程有 host 接受证据后设置，尝试仍是 `running`。目标绑定本身不证明消息已送达，delegated 也不证明 child 已停止或外部副作用已经发生。

持久账本增加非终态 `unknown`。它表示进程退出或宿主超时/断线后，某次尝试没有可确认的最终事实；不能直接喂回 `BackgroundTaskBus`，也不能据此自动重发。

```text
queued/running --进程退出--> unknown
running --continuation 超时或归属不明--> unknown
unknown --精确匹配的迟到回调--> completed|failed
unknown --用户取消--> cancelled
unknown --用户重试--> unknown（旧尝试保留） + 新 queued 尝试
```

重试时旧尝试记录 `supersededBy = 新 attemptId`。旧尝试的迟到回调即使带有相同 `childId` 也会被拒绝；已经持久化的旧结果和旧 pending 投递仍可独立补播。

进程重启后，如果用户还没有发起新尝试，带旧 `attemptId` 的迟到回调最多只能把**旧尝试本身**从 `unknown` 结算为终态。它不能被改绑到任何新尝试。`retry` 一旦写入 `supersededBy`，旧尝试的所有后续回调都只进审计日志。

### 2.3 每个尝试各自拥有结果与投递状态

执行结果和用户是否听到结果分别记录，但二者归属于具体 attempt，而不是任务顶层的单槽。

```text
delivery = none → pending → spoken
                         ↘ interrupted
                         ↘ dropped

静默任务：none → silent
```

最终结果与初始投递状态必须由**同一个账本事件**原子产生。不存在最终结果已生效、却尚未写 `delivery.pending|silent` 的合法中间态。取消待决时的 `deferredResult` 是未生效的审计事实，不是执行终态，也没有投递；它只能由随后的 cancel_rejected 原子转正，或由 cancel 确认永久抑制。`pending` 在没有连接、播报入队失败或进程在播报前/播报中退出时保留，直到收到该 `deliveryId` 的最终播报事实。

## 3. 持久化账本

### 3.1 文件、单写者和写入形式

默认文件为 `~/.voice-agent/background-tasks.jsonl`。账本使用追加事件日志，启动时按 `ledgerSeq` 顺序折叠成当前视图。

同一账本文件同一时刻只允许一个写入进程；不支持并发多实例追加。打开账本时以同目录原子硬链接创建 `<file>.lock`，锁文件预先完整写入 `{processEpoch, pid, hostname}` 并 `fsync`，避免“锁已出现但内容未写完”的窗口：

- 任何既有锁都使打开失败，不得退化为双写，也不自动改名/删除旧锁。这样不存在两个恢复进程竞相接管旧锁、后一个误删新锁的 TOCTOU 窗口。
- 正常关闭只允许持锁者按 `processEpoch` 释放自己的锁。
- 崩溃留下的锁由人工确认旧进程已经退出后删除，再重新启动；账本事件恢复仍自动执行。最小版本明确选择这个手动安全动作，不实现 stale 锁自动接管、PID 猜测或租约心跳。

进程内所有公开写 API 经同一串行队列执行，写失败向调用方抛错。`ledgerSeq` 只在成功追加的事件上消耗；失败事件不得占用序号或改变内存视图。

每条事件用同步追加并 `fsync`，以换行结束。启动回放忽略最后一条不完整行，完整行中的非法 schema、重复或逆序 `ledgerSeq` 均使打开失败；不得跳过非法完整行后继续跑，也不得拿空视图覆盖旧文件。事件写入失败时本次状态迁移失败，外部副作用不得继续。

最小版本保留追加日志，不引入定时清理、后台压缩或多实例调度。锁只守护单写者文件完整性，不承担任务租约。

### 3.2 事件外壳

事件使用可判别联合；`payload` 的必填字段由 `type` 决定，不用一组全可选字段模拟所有事件。

```ts
type TaskLedgerEventType =
  | 'task.created'
  | 'attempt.started'
  | 'attempt.handoff'
  | 'attempt.result'
  | 'attempt.result_deferred'
  | 'attempt.recovered_unknown'
  | 'attempt.unknown'
  | 'attempt.cancel_requested'
  | 'attempt.cancel_rejected'
  | 'attempt.cancelled'
  | 'attempt.retry_started'
  | 'delivery.spoken'
  | 'delivery.interrupted'
  | 'delivery.dropped'
  | 'task.pruned';

interface TaskLedgerEvent<T extends TaskLedgerEventType = TaskLedgerEventType> {
  readonly schema: 1;
  readonly ledgerSeq: number;
  readonly type: T;
  readonly taskId: string;
  readonly attemptId: string;
  readonly processEpoch: string;
  readonly payload: LedgerPayloadByType[T];
}
```

`task.pruned` 使用当前 `activeAttemptId` 作为外壳归属，只用于定位任务，不表示修改该尝试。`attempt.result` 的 payload 必须同时携带 `result`、`deliveryId` 和初始 `delivery.state`。`attempt.result_deferred` 只携带暂存结果，不携带投递；`attempt.cancel_rejected` 若有 deferredResult，也必须同时携带其结果、执行终态和初始投递。其余事件不得伪造结果或投递。

`ledgerSeq` 单调递增，只用于账本顺序和重复事件判断。事件中的墙钟时间仅用于诊断展示。

### 3.3 当前视图字段

```ts
interface PersistedBackgroundTask {
  readonly taskId: string;
  readonly activeAttemptId: string;
  readonly query: string;
  readonly source: BackgroundTaskSource;
  readonly silent: boolean;
  readonly dshSessionId?: string;
  readonly attempts: readonly PersistedAttempt[];
}

interface PersistedAttempt {
  readonly attemptId: string;
  readonly state: 'queued' | 'running' | 'completed' | 'failed' | 'cancelled' | 'unknown';
  readonly cancelRequested?: boolean;
  readonly asyncTargetId?: string;
  readonly handoff?: 'job' | 'continuable_subagent';
  readonly delegated?: boolean;
  readonly childId?: string;
  readonly childLabel?: string;
  readonly childCreatedAt?: number;
  readonly parentSessionId?: string;
  readonly processEpoch: string;
  readonly supersededBy?: string;
  readonly deferredResult?: PersistedResult;
  readonly result?: PersistedResult;
  readonly delivery?: PersistedDelivery;
}

> 注（2026-12-11 对齐 HEAD）：上表是 schema=1 的历史形状，顶层没有 `refinedQuery`。现行 schema=2 写在 `PersistedHandoffBinding.refinedQuery`（`src/background-task-ledger-v2.ts`）：扇出主任务按宿主 label 改写主查询后随 `attempt.handoff` 进 WAL；`copyHandoffBinding` 读回，`mergeBindings` 新值优先、否则保留旧值，`compact()` 的 `ledger.snapshot` 经 `copyAttemptV2` 保留。重启后 `resolveOfflineAttemptQuery` 在它非空时直接用它；`toAwaitingSpeechCandidate` 先用 `result.query`，为空再用它，再空才用 `task.query`。详见 [ADR-0006](0006-ledger-v2-outbox-correlation-compaction.md) §2.6。

interface PersistedResult {
  readonly attemptId: string;
  readonly status: 'completed' | 'failed';
  readonly summary: string;
  readonly verbatim?: string;
  readonly speech?: string;
  readonly emotion?: string;
  readonly canonicalUser?: string;
  readonly query?: string;
}

interface PersistedDelivery {
  readonly deliveryId: string;
  readonly state: 'pending' | 'spoken' | 'interrupted' | 'dropped' | 'silent';
  readonly attemptId: string;
  readonly updatedSeq: number;
}
```

reducer 必须验证 `result.attemptId`、事件 `attemptId`、`delivery.attemptId` 和 `deliveryId === taskId + ':' + attemptId` 全部一致。一个 attempt 至多接受一次最终结果；重复回调由同一串行写入口和终态拒绝规则幂等处理，不再依赖未定义的 `callbackId/resultHash`。

`attempt.result_deferred` 只在取消待决时保存第一份完整匹配的结果，不改变执行态、不创建投递、不触发 Omni/播报。后续重复回调只审计。`attempt.cancel_rejected` 若发现 deferredResult，必须在同一事件里清除取消意图、把该结果收为执行终态并创建初始投递；若取消被确认，deferredResult 只留审计，永不补播。这样取消拒绝不会丢掉待决期间已经到达的结果。

`query`、情绪、逐字朗读和确认话术沿用当前 `BackgroundTaskReport` 与 `AnnounceStore` 字段。精确朗读必须保存 `verbatim`，不能只保存摘要。

local continuable child 的恢复索引至少由 `(childId, parentSessionId, dshSessionId)` 组成。`retry` 创建 continuation 新尝试时就从旧 descriptor 复制并持久化 `handoff=continuable_subagent`、`childId`、`asyncTargetId=childId` 和会话索引，但不设置 `delegated`；因此 unknown 后的迟到回调仍有预期目标可比。目标字段一旦写入不得在同 attempt 内改绑。`childLabel` 和 `childCreatedAt` 只用于查询展示与人工核对，不参与因果判定。child 的 Session 文件路径由 dsh 的既有 workspace/session 规则计算，不复制到语音账本。

### 3.4 账本 API

API 只接受合法状态转移，不开放任意字段更新。

```ts
interface BackgroundTaskLedger {
  create(input: CreateTaskInput): { taskId: string; attemptId: string };
  start(taskId: string, attemptId: string): void;
  bindHandoff(taskId: string, attemptId: string, handoff: HandoffInput): void;
  recordResult(taskId: string, attemptId: string, result: PersistedResult):
    | { readonly outcome: 'recorded'; readonly deliveryId: string }
    | { readonly outcome: 'deferred' };
  recordDelivery(taskId: string, attemptId: string, deliveryId: string, outcome: DeliveryOutcome): void;
  markRecoveredUnknown(processEpoch: string): readonly string[];
  markUnknown(taskId: string, attemptId: string, reason: string): void;
  get(taskId: string): PersistedBackgroundTask | undefined;
  list(filter?: TaskLedgerFilter): readonly PersistedBackgroundTask[];
  requestCancel(taskId: string, attemptId: string, reason: string): boolean;
  rejectCancel(taskId: string, attemptId: string, reason: string):
    | { readonly outcome: 'rejected'; readonly result?: PersistedResult; readonly deliveryId?: string };
  confirmCancelled(taskId: string, attemptId: string): void;
  retry(taskId: string, reason: string): { taskId: string; attemptId: string };
  prune(taskId: string): void;
}
```

`recordResult` 在正常状态原子写入结果、执行终态和初始投递，并返回确定的 `deliveryId`。非静默任务从 `pending` 开始，静默任务直接为 `silent`。取消待决时返回 `deferred`，调用方不得播报；若之后的 `rejectCancel` 返回结果和 deliveryId，调用方再按正常结果路径播报。`recordDelivery` 只接受与 attempt 匹配的 `deliveryId`，不能修改另一个 attempt 的投递。

`markUnknown` 处理 continuation 已发出但归属/回执不明的运行时路径：只允许 `queued/running → unknown`，写 `attempt.unknown`。该状态接受仍满足严格身份条件的迟到回调，但不自动重发。`markRecoveredUnknown` 只处理进程重启遗留，写 `attempt.recovered_unknown`。

`requestCancel` 只对当前活动尝试生效；结果已先结算时返回 `false`，不写取消请求。`rejectCancel` 用于总线明确拒绝或找不到目标任务；它在同一事件中清除取消意图，并结算可能存在的 deferredResult。

`retry` 只允许从 `unknown/completed/failed/cancelled` 发起。`queued/running` 或带 `cancelRequested` 的尝试必须先经用户取消并确认进入本地 cancelled，不能直接重试；不得让旧执行与新执行在用户未先取消的情况下并行。对有副作用任务，即使旧尝试已 cancelled，重试前的明确确认仍是必需条件。

`prune` 只接受没有活动尝试、所有 attempts 都没有 `pending` 投递、且没有可续作索引的任务，并写入 `task.pruned`。物理删行属于后续手工压缩动作。

## 4. 与现有组件的接线

### 4.1 `BackgroundTaskBus`

总线继续负责内存执行和当前状态机。增加一个账本端口，不在总线内部复制第二套状态机。带账本时，`create()` 返回的 task/attempt 身份进入 `TaskRecord`、`BackgroundTaskHandle` 和逐项 lifecycle 事件；无账本旧调用保持原行为。

| 总线事实 | 账本动作 |
| --- | --- |
| `dispatch()` 创建任务 | `create`，先写 `task.created`，再进入队列 |
| `runTask()` 成功占槽 | `start`，写 `attempt.started` |
| 初始 runner 收到 task | 同时拿到 `taskId/attemptId`，把同一信封要求传进 child 指令 |
| `asyncDispatched` 返回 | `bindHandoff`，确认既有预期目标不变并设置 `delegated=true`；首次派发还须先保存 host 观察到的 child/job 身份 |
| `finishOk` / `finishError` | 正常时一次 `recordResult` 同时写执行终态与初始投递；取消待决时只保存 deferredResult，不播报 |
| `cancelAll` 或单任务取消 | 先写 `attempt.cancel_requested`；仅以带 task/attempt 的逐项 `cancelled` lifecycle 写 `attempt.cancelled` |
| 总线明确拒绝/无此活动任务 | 写 `attempt.cancel_rejected`，不伪报已取消 |
| `resetSession()` | 只推进内存 `sessionEpoch`，不删除持久任务 |

现有 `cancelAll()` 的聚合 boolean 不是 attempt 已取消的凭据，静默任务也不能靠它判断。最小实现增加按 task/attempt 的取消入口，或让全量取消消费逐项事件；两种路径都必须使用同一确认规则。

首次派发和 continuation 都必须在 child 指令中携带相同 `【TASK_RESULT】` 信封要求。结构化 host 观察一旦给出 child/job 目标，必须先把 `attempt.handoff` 持久化，再把对应回调交给路由。只有 `[ASYNC]` 而没有 host child/job 观察值时，可维持当前进程的旧兼容路径，但不得写入伪造的 child 索引，恢复查询的 `canContinue=false`。

> 注（2026-12-10）：已由 [ADR-0008](0008-cordis-async-dispatch-ssot.md) 修订。现行初次移交不再把「只有 `[ASYNC]`」维持成旧兼容绑定：无工具且无宿主目标时先纠正重试一次，仍无目标则静默结束，不写伪造 child/job。本段正文不改。其中「只有 `[ASYNC]`」的兼容路径与纠正重试已被 [ADR-0010](0010-remove-async-text-protocol.md) 取代：无目标且清洗后无可朗读内容时直接显式失败。

若外部派发已经发生而 handoff 尚未落盘就崩溃，该 attempt 只能进入 `unknown` 并等待用户决策；由于缺少持久目标绑定，迟到回调不得自动结算。恢复文档不得承诺这个窗口可凭 task/attempt 单独补结果。

`asyncPending` 仍是当前进程的调度集合。启动恢复不把旧 `unknown` 直接塞进它，而是由续作适配器创建新尝试后再进入总线。

### 4.2 `LiveSessionStore`

它继续作为 Pure Live 的内存投影。账本是重启后的 durable source，`LiveSessionStore` 在启动时由任务视图重新播种。

`LiveTaskRecord` 增加 `attemptId` 和 `deliveryId` 作为当前尝试的投影字段。任务主键仍是 `taskId`，Omni 单槽不按 attempt 分桶；旧 attempt 的结果和 pending 投递由账本与 `AnnounceStore` 保存，不覆盖当前 attempt 的快照。

同一 `taskId` 的新 attempt 必须显式重置当前 Live 投影：

- 只有 `task.queued` 携带未见过的新 `attemptId` 且旧投影已终态时，才允许 terminal → queued；同时清空旧 `summary/verbatim/delivered` 等当前尝试字段。
- 旧 `attemptId` 的 lifecycle、结果或 `announce.settled` 不得改写新 attempt 的 Live 记录。
- `announce.settled` 只有 taskId、attemptId、deliveryId 三者都匹配当前投影时才更新它；旧投递仍由账本单独结算。
- 播报队列的去重、`shouldSkipBackgroundReport`、已代播抑制和 dropped/failed 结算都以 `deliveryId` 为身份；只有无 deliveryId 的 legacy 条目才退回 taskId。旧 attempt 先播出不得抑制新 attempt。
- 同 attempt 的重复终态事件仍按现有规则忽略，不能借重试口径重复交付 sentence。

### 4.3 `AnnounceStore`

`AnnounceEntry` 增加可选 `deliveryId` 和 `attemptId`。幂等键优先使用 `deliveryId`，旧文件没有该字段时继续按 `taskId` 兼容。

```text
首次执行：task-17:a-1
用户重试：task-17:a-2
```

这样同一逻辑任务的两次结果可以各自补播。`taskId` 仍保留，便于用户查询和旧调用方兼容。

带 `deliveryId` 的条目是账本托管的 durable 投递，不受 `AnnounceStore.maxItems` 淘汰；上限只约束没有 deliveryId 的 legacy 条目。启动恢复可以为全部 pending 建条目，但不得为了塞进上限而淘汰旧 pending。这样不需要另造调度器或补入定时代码，队列增长只随尚未结算的 durable 结果增长，由最终 `announce.settled` 收敛。

结果回调到达后按以下顺序执行。

1. 账本用一个 `attempt.result` 事件原子写入结果、执行终态和 `delivery=pending|silent`；取消待决时改用 `attempt.result_deferred`，不进入下列播报步骤。
2. 非静默结果以 `deliveryId` 调 `AnnounceStore.push`。
3. 沿用现有 `claim/commit`：commit 只表示成功交给播报队列，不表示用户已听完。
4. `announce.settled` 到达后，按 deliveryId 写 `delivery.spoken`、`delivery.interrupted` 或 `delivery.dropped`。

若取消随后被拒，`attempt.cancel_rejected` 原子接收 deferredResult 并创建 pending，再从第 2 步继续；若取消确认，deferredResult 永不进入播报。

第 1 步之后任意位置退出，启动恢复都会从账本重新执行第 2 步，不依赖 AnnounceStore 条目是否还在。因此“已 commit 到内存播报队列、尚未播报就崩溃”也不会丢：账本的 pending 仍是恢复源。第 2 步之后重试由 deliveryId 幂等；实际播报已发生但第 4 步尚未落盘时允许重复一次。

## 5. 回调信封和旧尝试过滤

### 5.1 回调必须带尝试身份

现有 `targetId` 继续作为目标定位字段。它不能单独完成因果绑定。

`AgentAnnouncer` 的元信息扩展为：

```ts
interface AnnounceMeta {
  readonly targetId?: string;
  readonly taskId?: string;
  readonly attemptId?: string;
  readonly deliveryId?: string;
}
```

首次派发和 continuation adapter 都要求 child 回报机器可解析的信封。

```text
【TASK_RESULT】
taskId=<taskId>
attemptId=<attemptId>
childId=<childId>
body=<报告正文>
```

解析器先验证字段形状，再把正文和完整 meta 交给 `BackgroundTaskBus.ingestExternalAnnouncement`。信封只用于路由，不能进入播报正文；meta 必须穿过 VoiceAgent、LiveOrchestrator、离线 fallback、连接层和 AnnounceStore，不能在某一层静默丢掉。

### 5.2 结算判据

回调先定位事件外壳中的 `taskId/attemptId`，再定位该历史 attempt；不是只查 `activeAttemptId`。回调通过以下全部条件才允许写入结果。

```text
callback.taskId === task.taskId
callback.attemptId === attempt.attemptId
attempt.state ∈ {running, unknown}
attempt.supersededBy 未设置
task.activeAttemptId === callback.attemptId
```

目标绑定还必须满足：

- `continuable_subagent`：attempt 已持久化非空 `childId/asyncTargetId`，且 `callback.childId === attempt.childId`、`callback.targetId === attempt.asyncTargetId`。
- `job`：attempt 已持久化非空 `asyncTargetId`，且 `callback.targetId === attempt.asyncTargetId`；childId 不参与 job 判定。
- 缺少执行类型所需的持久化目标或回调字段：拒绝，不做“两者都有才比较”的宽松匹配。

身份或目标任一条件失败都只写审计日志，不产生结果、deferredResult、播报或 Omni 快照更新。全部匹配且未设置 `cancelRequested` 时才写最终结果；全部匹配但取消待决时只写第一份 `attempt.result_deferred`。同一个 attempt 的重复回调在第一次最终结果落盘后被终态规则拒绝；任务一旦切换到新 `activeAttemptId`，旧回调永久失效。

### 5.3 没有信封的旧回调

恢复路径不接受没有 `attemptId` 的 child 结果自动结算。它可以继续进入诊断日志和 `TaskBoard`，但不能改变任务状态。

当前同进程、没有发生重试且没有恢复记录的旧调用方可以保留现有 `targetId`/FIFO 兼容路径。只要任务存在恢复记录或多个同 child 尝试，必须切换为严格信封模式。

## 6. `SubagentContinuationAdapter`

### 6.1 责任

适配器只负责找到可续作 child、让主 dsh 会话调用 `send_message`、建立新尝试的回调绑定。它不直接执行 child 的内部进程，也不复用旧 `attemptId`。

```ts
interface SubagentContinuationAdapter {
  continue(input: {
    readonly taskId: string;
    readonly oldAttemptId: string;
    readonly newAttemptId: string;
    readonly childId: string;
    readonly parentSessionId: string;
    readonly query: string;
    readonly reason: 'startup_recovery' | 'user_retry';
  }): Promise<{
    readonly outcome: 'accepted' | 'rejected' | 'unknown';
    readonly targetId?: string;
    readonly reason?: string;
  }>;
}
```

三态不可折叠成 boolean：`accepted` 有 host 证据，`rejected` 明确未接受，`unknown` 表示超时/断线后请求可能已被接受。`unknown` 不得自动重发。

### 6.2 最小实现

当前 `DshSession` 没有直接的 child delivery API。适配器通过主会话的一次串行 `ask()` 发送内部恢复指令，让主模型调用 `send_message`。`DshSession` 新增结构化 host 观察端口，记录本次 ask 内的 `tool/call` 与对应 `tool/result`；根链路不能再只读 assistant 文本。

```text
这是内部续作指令，不是用户问题。
taskId: <taskId>
oldAttemptId: <oldAttemptId>
newAttemptId: <newAttemptId>
childId: <childId>

请只调用 send_message，把下面内容发给指定 child：
请继续原任务。完成后向主会话回报，并原样保留
【TASK_RESULT】taskId=<taskId> attemptId=<newAttemptId> childId=<childId>
这一行。不要使用旧 attemptId。主会话本轮只返回 [ASYNC]。
原始查询：<query>
```

`accepted` 必须同时满足：

1. 显式 resume 后的实际主会话 id 等于预期 `parentSessionId`。
2. 本次串行 ask 内观察到目标为该 child 的 `send_message` 工具调用。
3. 对应 `tool/result` 到达，`isError !== true`，且结果没有显式 `accepted:false`；有 callId 时按 callId 配对，无 callId 时仅允许本次 ask 中唯一一条 send_message，禁止猜配并发调用。
4. 主会话最终按指令返回 `[ASYNC]`。

`[ASYNC]` 单独不构成接受证明。host 明确拒绝、工具结果错误、主轮正常结束但没有匹配工具调用，均为 `rejected`；RPC 超时、进程断开或结果归属不明为 `unknown`。

> 注（2026-12-10）：本段是**续作**接受条件，`src/subagent-continuation.ts` 仍同时要求结构化 `send_message` 成功与正文 `isAsyncDispatchTag`。初次派发的接受证明已改由 [ADR-0008](0008-cordis-async-dispatch-ssot.md) 的宿主 `asyncDispatches` 承担，不以本段第 4 条为准。本段正文不改。续作对正文 `[ASYNC]` 的要求（§6.2 提示末行、第 4 条与「`[ASYNC]` 单独不构成接受证明」）已被 [ADR-0010](0010-remove-async-text-protocol.md) 取代：接受只看结构化投递回执，正文不再要求任何标记。

### 6.3 尝试生成时序

1. `ledger.retry(taskId)` 写 `attempt.retry_started`，旧尝试记录 `supersededBy`，生成新的 `attemptId`，并在新尝试上持久化预期 child/target/session 索引。
2. 新尝试先进入 `queued`；适配器开始执行时立即 `start`，使 resume/ask 的在途窗口属于 running。
3. 适配器显式恢复并核对主会话，再调用串行 `ask()`。
4. `accepted` 后写 `attempt.handoff` 设置 `delegated=true`，随后才释放为后台等待；目标绑定不得改变，且必须先于任何回调路由。
5. `rejected` 给新 attempt 原子写入失败结果与 pending 投递，向用户说明未续作；旧 attempt 保持原终态/unknown。
6. `unknown` 调 `markUnknown` 将新 attempt 从 running 写为 unknown；之后仍接受严格匹配该 attempt 的迟到回调，但不自动重发。
7. child 回报携带新 `attemptId`，通过严格判据后原子写结果和投递。

适配器调用前进程退出时，新尝试仍是 `queued`。下次启动把它归为 `unknown`，等待用户再次明确重试。这样不会因为恢复流程本身重复发消息。

### 6.4 能力边界

| 执行对象 | 重启后的动作 |
| --- | --- |
| local continuable subagent | 保留 child 索引；用户要求继续时以新 `attemptId` 调 `send_message` |
| bash/pwsh local job | 标记 `unknown`，用户要求后新建执行尝试 |
| external subagent provider | 标记 `unknown`，重新发起外部执行 |
| 有副作用任务 | 查询展示 `unknown`，重试前要求用户明确确认 |
| 无 host child/job 证据的旧 `[ASYNC]` | `canContinue=false`，只能新建普通任务，不伪造续作 |

> 注（2026-12-10）：上表「无 host 证据的旧 `[ASYNC]`」一行与 [ADR-0008](0008-cordis-async-dispatch-ssot.md) 的绑定规则一致。初次移交的证明改为宿主目标列表；本行正文不改。该行对 `[ASYNC]` 的依赖已被 [ADR-0010](0010-remove-async-text-protocol.md) 取代：没有宿主目标的旧标记不再形成任何任务或续作入口。

## 7. 启动恢复顺序

启动入口按以下顺序执行。

1. 生成新的 `processEpoch`。
2. 获取单写者锁，打开账本并完整回放。
3. 将上一进程遗留的 `queued/running` 尝试写为 `attempt.recovered_unknown`；若已有 `cancelRequested`，保留该标记为“取消待确认”，不得仅凭取消意图写最终 cancelled，也不得丢弃 deferredResult。
4. 遍历**所有 attempts** 的 `result + pending delivery`，以 deliveryId 补齐 `AnnounceStore`；静默结果不入播报队列。
5. 安装回调路由、信封解析和 attempt 过滤器。
6. 用各任务的当前 attempt 投影初始化 `LiveSessionStore`；旧 attempt 的 pending 只进播报恢复，不覆盖当前投影。
7. 接受新的语音连接，沿用现有 claim/commit 与播报结算。

dsh 主会话仍在第一次 `ask()` 时惰性 resume；启动不为了账本额外 spawn dsh。只有用户查询续作或明确重试时才调用适配器，适配器内部先显式 resume 并核对 `parentSessionId`。恢复阶段不自动续作 child。查询可以显示 `unknown`、原始查询、child、旧尝试和 `canContinue`。

## 8. 查询、取消、重试和删除

### 查询

查询优先读账本视图。`TaskBoard` 继续提供实时 dsh 事件的补充描述，不能覆盖账本的 `unknown`、`cancelled` 或已结算结果，也不能单独充当持久 child 索引。

### 取消

取消采用两阶段顺序。

1. 对当前 `activeAttemptId` 同步写入幂等的 `attempt.cancel_requested`。从这条事件起，完整匹配的回调结果只写 `attempt.result_deferred`，不播、不改执行终态；身份不匹配的结果仍只审计。
2. 调用目标取消或现有 `BackgroundTaskBus.cancelAll`，触发底层 `cancelRunning`。
3. 只有收到携带相同 taskId/attemptId 的逐项 `cancelled` lifecycle，才写 `attempt.cancelled`。聚合 boolean 不是确认凭据。
4. 总线明确拒绝或确认没有对应活动任务时写 `attempt.cancel_rejected`：清除取消意图，并在同一事件中结算 deferredResult、创建其初始投递；调用方随后按正常结果路径播报。不得让任务永久卡在“取消中”，也不得丢掉取消待决期间的结果。

进程在第 1 步后、收到逐项确认或拒绝前退出时，启动恢复只把执行态收为 `unknown` 并保留 `cancelRequested`，不写最终 cancelled。此后严格匹配的迟到结果仍可写 deferredResult；用户再次明确取消离线 unknown 时才 `confirmCancelled` 并抑制 deferred，明确继续/取消被拒时才 `rejectCancel` 并原子补结算。取消待确认期间不允许 retry 或自动续作。

进程重启前已经收到逐项 cancelled lifecycle 的，最终 `attempt.cancelled` 已由该事件落盘；若确认事件已到达但最终事件尚未落盘，当前进程必须在同一同步调用中完成确认写账，不把未落盘的内存事件当成恢复证据。

对未处于取消待决的离线 `unknown`，用户明确取消时在同一同步路径写 `attempt.cancel_requested` 和 `attempt.cancelled`，不调用总线；之后到达的回调按 attemptId 丢弃。

这里的 `cancelled` 是**语音任务的本地终态和结果拒收边界**，不是 child/job 外部副作用已经停止的证明。现有底层取消若能停止主会话轮次，只说明该轮次被处理；已移交 child 的外部副作用是否停止未知，查询和文案不得声称已回滚或已终止外部动作。

取消与结果回调按 `ledgerSeq` 排序。结果已经先被接受时，后到的取消不生效，不把终态改回 cancelled。取消意图先落盘时，后到结果先 deferred；确认取消则永久拒收，拒绝取消则按 deferred 的 ledgerSeq 补结算。`confirmCancelled` 只允许作用于仍活动且带 `cancelRequested` 的尝试。

### 重试

重试永远创建新尝试，只允许旧 attempt 为 `unknown/completed/failed/cancelled`。queued/running 或取消待决必须先完成取消，不能直接 retry。重试沿用 `taskId`、query、source 和 continuation descriptor，生成新的 `attemptId` 与 `deliveryId`。旧尝试不能被重置、覆盖或重新标记为运行中；旧 pending 投递不被新结果覆盖。

### 删除

只允许删除没有活动尝试、所有 attempts 都没有 `pending` 播报、且没有可续作索引的任务。删除写 `task.pruned`，查询不再返回。物理日志压缩留给手工维护。

## 9. 关键崩溃窗口

| 崩溃位置 | 重启后的事实 | 处理 |
| --- | --- | --- |
| `task.created` 前 | 没有账本任务 | 不产生外部副作用 |
| dsh 派发前 | `queued` | 归为 `unknown`，用户明确重试 |
| dsh 已接受、handoff 未落盘 | `running` 或 `unknown`，没有持久目标绑定 | 迟到回调只审计，不自动结算；等待用户决策，不伪造续作索引 |
| 取消意图落盘、总线尚未确认/拒绝 | `unknown + cancelRequested`，可能继续收 deferredResult | 不写最终 cancelled；用户明确确认才抑制，明确拒绝才原子补结算 |
| 总线逐项取消确认已收到 | 同一同步调用写 `attempt.cancelled` | 已落盘则为本地 cancelled；未落盘的内存确认不算恢复证据 |
| 结果原子落盘、AnnounceStore 未入队 | `delivery=pending` | 重启重新 `push(deliveryId)` |
| AnnounceStore 已 commit、实际播报前退出 | 账本仍 `delivery=pending` | 从账本重新补播，不把 commit 当播放确认 |
| 播报入队、`announce.settled` 未落盘 | `delivery=pending` | 允许重复一次，避免丢播 |
| 重试事件已落盘、适配器未调用 | 新尝试 `queued/unknown` | 不自动再发，用户再次重试 |
| continuation 请求超时/断线 | 新 attempt 经 `attempt.unknown` 收为 unknown | 接受严格匹配的迟到回调；不自动重发，等待用户决策 |
| 旧 child 结果晚到 | 旧 `attemptId` | 若已 `supersededBy`，只审计不结算；旧 pending 不受影响 |

## 10. 回放验收

最小验收集不需要真机和联网。

1. 事件回放能重建任务、所有 attempts、各自结果和投递状态。
2. 每次重试都产生新的 `attemptId` 和 `deliveryId`，旧 pending 不被覆盖。
3. 旧尝试回调在新尝试存在时永远不能改变新尝试状态。
4. 同一 `deliveryId` 重复入队只保留一条播报。
5. `attempt.result` 单事件落盘后退出，启动能补齐 AnnounceStore；不存在 result 已落盘但无初始投递的视图。
6. AnnounceStore 已 commit 但 announce.settled 未落盘的崩溃仍从账本补播。
7. `unknown` 查询展示 child、parent session 和可续作能力；缺 host 证据时 `canContinue=false`。
8. 首次派发与 continuation 的 prompt 都含 task/attempt 身份，并要求 child 回报同一身份。
9. continuation 只有匹配的成功 `tool/result + [ASYNC]` 才 accepted；仅文本、tool/call、错误结果、目标不符分别拒绝。

> 注（2026-12-10）：本条仍是续作口径（见 [ADR-0008](0008-cordis-async-dispatch-ssot.md) §2.4）。初次移交不再以「正文 `[ASYNC]` + 宿主观察」为接受证明。本条正文不改。续作接受对正文 `[ASYNC]` 的要求已被 [ADR-0010](0010-remove-async-text-protocol.md) 取代：配对 `send_message` 成功即 accepted，与正文内容无关。
10. continuation 超时/断线归 unknown，不自动重发。
11. child 回调缺信封、childId 不符或 targetId 缺失/不符时不结算。
12. 取消确认后的迟到回调不会产生播报或 Omni 快照更新。
13. 取消待决期间的第一份匹配结果写 deferred；确认取消则只留审计，拒绝取消则原子结算并补播，后续重复不翻倍。崩溃恢复只得到 unknown + cancelRequested，不擅自确认或拒绝。
14. 聚合 cancelAll=false/true 不直接确认取消；逐项 attempt 事件才确认，明确拒绝会写 cancel_rejected。
15. 同 taskId 新 attempt 能重置 Live 当前投影，旧 attempt 事件和投递结算不污染新投影。
16. 旧 pending 先播出后，新 attempt 的不同 deliveryId 仍能通过去重/抑制门控并播报。
17. queued/running/cancelRequested 不允许 retry；unknown/completed/failed/cancelled 才允许。
18. pending 数量超过 AnnounceStore maxItems 时，durable 条目不被淘汰，全部仍可按 deliveryId 恢复。
19. handoff 尚未落盘就崩溃时，迟到结果不得仅凭 task/attempt 自动结算。
20. 账本事件顺序经过重复投递和重放后得到同一视图；非法完整行、重复/逆序 ledgerSeq 打开失败。
21. 同一文件第二个写进程打开失败；既有锁永不自动接管，人工确认并删除后才能重开，非持锁者不能释放锁。

## 11. 实施边界

最小实现包含 `PersistentTaskLedger`、`SubagentContinuationAdapter`、结构化 send_message 结果观察、回调信封解析和 `AnnounceStore.deliveryId`。它不引入队列服务、调度器、多实例任务租约、自动重试、自动清理或后台迁移。

实现时先写账本 reducer、严格身份过滤、结构化 continuation 回执和崩溃窗口回放测试，再接 `BackgroundTaskBus`、`LiveSessionStore` 与 `LiveOrchestrator`。根目录 `src/` 是唯一源码；Web 同步副本只由既有同步脚本生成，不手改。

冻结后，字段、状态迁移、accepted 三态、取消确认和恢复顺序的变更必须重新审计；不得以“实现方便”为由在编码阶段静默改口径。
