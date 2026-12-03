/**
 * Pure Live 的后台任务总线。
 *
 * 前台对话和 dsh 执行拆开：`dispatch` 收的是本轮要交给 dsh 的查询（早规则、
 * tool_call、识图、静默记忆），`ingestExternalAnnouncement` 收的是 dsh 自己
 * `run_in_background` / 子代理跑完后的 `onAnnounce`。两条路都收成
 * `BackgroundTaskReport`，由唯一前台决定什么时候说。
 *
 * 工人循环一次只跑一个 `runner.execute`，避免单会话 dsh RPC 叠在一起。
 * 循环晚一个微任务才取队列，这样同一个同步回合里先到的 `early_rule` 和后到的
 * `tool_call` 能合成一次调用，而不是打成两轮。
 */
import { cleanForSpeech } from './agent.ts';
import {
  InMemoryAnnouncementOutbox,
  type AnnouncementOutbox,
  type PersistedAnnouncement,
} from './announcement-outbox.ts';
import { SystemClock, type Cancel, type Clock } from './app/clock.ts';
import type {
  BackgroundTaskLedgerV2,
  PersistedAttemptV2,
  PersistedExecutionResult,
  PersistedHandoffBinding,
  RecordResultV2Outcome,
} from './background-task-ledger-v2.ts';
import {
  isTerminalBusPhase,
  lifecycleStateOf,
  transitionBusTask,
  type BusTaskEvent,
  type BusTaskPhase,
} from './background-task-state.ts';
import { asEpoch, nextEpoch, type Epoch } from './causal.ts';
import { asEmotion, DEFAULT_EMOTION, parseEmotion } from './emotion.ts';
import {
  AwaitingSpeechRegistry,
  buildBatchIdempotencyKey,
  enqueueWithConflictScope,
  findNativeSettledCandidates,
  isAwaitingAttemptLive,
  isUniqueChildTargetInLedger,
  recordResultWithConflictScope,
  resolveEvidenceStatus,
  settleNativeCandidateToLedger,
} from './ledger-spontaneous-bridge.ts';
import { parseTaskResultEnvelope } from './task-envelope.ts';
import type { HostCancelledEvent, HostSettledEvent, HostSettledStatus } from './session/types.ts';
import { attemptRefKey } from './task-identity.ts';
import type { AttemptRef, TaskExecutionState } from './task-identity.ts';
import type {
  AgentImage,
  AgentProvider,
  AnnounceMeta,
  BackgroundRetryOutcome,
  BackgroundTaskReport,
  BackgroundTaskSource,
} from './providers.ts';

/** 给前台的逐字稿超过这个长度时，`summary` 只留这么多码点，全文在 `verbatim`。 */
const SUMMARY_LIMIT = 160;
const DEFAULT_MAX_QUEUE = 16;
const DEFAULT_MAX_ASYNC_PENDING = 32;
/**
 * 记住多少个已超时/取消的异步目标，用来丢掉迟到回调。
 *
 * 注意：这里没有「等待上限的默认值」。缺省不设硬上限，长任务一直 `running`
 * 等 dsh 真实回调；只有显式有限正值才挂计时器（见 `BackgroundTaskBusOptions`）。
 */
const MAX_EXPIRED_ASYNC_TARGETS = 256;
/** 原生 settled 已落账、等待自发轮正文的登记表上限。 */
const NATIVE_SETTLED_AWAITING_SPEECH_CAPACITY = 256;
/** 早于 handoff 落盘到达的宿主原生取消事件暂存上限。 */
const PENDING_NATIVE_CANCELLED_CAPACITY = 64;
const FAILURE_SUMMARY = '刚才那个任务没跑成，稍后可以再让我试一次。';

const VERBATIM_TAG = /[\[【]\s*VERBATIM\s*[\]】]/;
/**
 * 首行原意标签。只认文本开头那一个，标签本身必须在同一行。
 *
 * 括号、冒号中英文都行，标签内外允许空白。后面的一个换行或空格是分隔，
 * 不算进正文。内容 trim 后为空则当作没有原意。
 */
const CANONICAL_USER_TAG =
  /^\s*[\[【][^\S\r\n]*原意[^\S\r\n]*[:：][^\S\r\n]*([^\r\n\]】]*?)[^\S\r\n]*[\]】][^\S\r\n]*(?:\r?\n)?/u;
const LONG_DIGITS = /\d{5,}/;
const IPV4 = /\b\d{1,3}(?:\.\d{1,3}){3}\b/;
/** 订单号一类：1–4 个大写字母接至少 4 位数字，例如 `W8665881`、`AB1234`。 */
const ORDER_ID = /[A-Z]{1,4}\d{4,}/;
/**
 * 显式端口：`端口 8766`、`端口:8080`、`port=80`、`:8766`。
 * 不把 `2026年` 或 `晚上8点15分` 当成端口（冒号后至少 4 位，才避开钟点）。
 */
const EXPLICIT_PORT = /(?:端口|port)\s*[:：=]?\s*\d{2,5}\b|:\d{4,5}\b/iu;
/** semver：`v2.3.1`、`2.3.1`、`1.0.0-beta.1`。 */
const SEMVER = /\bv?\d+\.\d+\.\d+(?:-[A-Za-z0-9.-]+)?\b/u;
const CODE_EXT = 'ts|tsx|js|jsx|mjs|cjs|py|yml|yaml|json|toml|md|go|rs|sh|java|kt|swift|css|html|vue|c|cpp|h';
/** 至少含一个 `/` 或 `\` 的代码路径。单独的 `main.ts` 不算。 */
const CODE_PATH = new RegExp(
  `(?:[\\w+@-]+[/\\\\])+[\\w+@.-]+\\.(?:${CODE_EXT})\\b|(?:[A-Za-z]:[/\\\\])[\\w+@.-]+\\.(?:${CODE_EXT})\\b`,
);

/**
 * 后台结果里有没有必须逐字念的字面量。
 *
 * 普通短句（天气、闹钟、年份、钟点）返回 false，交给全双工自己说。
 * 端口、版本号、订单号、路径、显式 `[VERBATIM]`、超长正文返回 true，走逐字朗读。
 */
export function needsVerbatimRead(text: string): boolean {
  if (VERBATIM_TAG.test(text)) return true;
  if (LONG_DIGITS.test(text)) return true;
  if (IPV4.test(text)) return true;
  if (CODE_PATH.test(text)) return true;
  if (ORDER_ID.test(text)) return true;
  if (EXPLICIT_PORT.test(text)) return true;
  if (SEMVER.test(text)) return true;
  const trimmed = text.trim();
  // 码元数 ≤ 180 时码点数只可能更少，不必把字符串展开。
  if (trimmed.length <= 180) return false;
  return [...trimmed].length > 180;
}

/** 去掉 `[VERBATIM]` / `【VERBATIM】`，其余字符原样留下。 */
export function stripVerbatimTag(text: string): string {
  return text.replace(/[\[【]\s*VERBATIM\s*[\]】]/g, '');
}

/** dsh 异步移交后只回这一行：`[ASYNC]` / `【ASYNC】`。 */
const ASYNC_DISPATCH_TAG = /^\s*[\[【]\s*ASYNC\s*[\]】]\s*$/iu;

/**
 * 文本剥掉可选情绪标签后是不是纯异步移交标记。
 *
 * `[ASYNC]` 有 5 个字，`parseEmotion` 的标签括号只认 1–4 个字，不会把它当情绪；
 * 但 `[开心][ASYNC]` 会先剥掉 `[开心]`。这里按剥完的结果判断。
 */
export function isAsyncDispatchTag(text: string): boolean {
  if (typeof text !== 'string') return false;
  const { rest } = parseEmotion(text);
  return ASYNC_DISPATCH_TAG.test(rest.trim());
}

/**
 * 剥掉开头的 `[原意: …]` / `【原意：…】`。
 *
 * 没有这个标签时原样返回 `{ body: text }`。标签里的字 trim 后为空，
 * 就只剥标签、不带 `canonicalUser`。
 */
export function parseCanonicalUserTag(text: string): {
  readonly canonicalUser?: string;
  readonly body: string;
} {
  const match = CANONICAL_USER_TAG.exec(text);
  if (match === null) return { body: text };
  const matched = match[0] ?? '';
  if (matched === '') return { body: text };
  const canonicalUser = (match[1] ?? '').trim();
  const body = text.slice(matched.length);
  if (canonicalUser === '') return { body };
  return { canonicalUser, body };
}

/** 按码点截断。没超过上限时返回原字符串。 */
export function clipSummary(text: string, max: number): string {
  const chars = [...text];
  if (chars.length <= max) return text;
  return chars.slice(0, Math.max(0, max)).join('');
}

/**
 * 后台任务状态（全仓统一的 `TaskExecutionState`）。
 *
 * 只允许：
 * - queued → running | cancelled
 * - running → completed | failed | cancelled
 *
 * completed / failed / cancelled 是终态。取消或 `dispose` 之后 runner 才回来的
 * 结果直接丢掉，不再发 `BackgroundTaskReport`。
 */
export type BackgroundTaskState = TaskExecutionState;

export interface BackgroundTaskRequest {
  /** 关联的对话轮次号（用于 early_rule 与 tool_call 去重；可选） */
  readonly turnNo?: number;
  readonly query: string;
  readonly source: BackgroundTaskSource;
  readonly image?: AgentImage;
  readonly note?: string;
  /** 触发这条任务那一整句的高精度人声 PCM，可选透传给执行器。 */
  readonly utterancePcm?: Buffer;
  /** 派发时刻冻结的 ASR 精转上下文（已确认热词 + 当前任务相关已核实实体）。 */
  readonly asrContext?: string;
  /** 为真时不触发任何播报/前台汇报（用于 `memory_silent` 后台静默写入 MEMORY.md） */
  readonly silent?: boolean;
}

export interface BackgroundTaskHandle {
  readonly taskId: string;
  /** 带 ledger 时的执行身份；legacy 无 ledger 不伪造。 */
  readonly attemptId?: string;
  readonly turnNo?: number;
  readonly source: BackgroundTaskSource;
  readonly silent: boolean;
  readonly deduplicated: boolean;
  /** `false` = 被总线拒绝（如队列已满或已释放）；缺省或 `true` = 已接受。 */
  readonly accepted?: boolean;
  state(): BackgroundTaskState;
}

/** 外部（如 `fallbackDsh`）已异步移交后台的宿主目标证据。 */
export interface AdoptedAsyncHandoff {
  readonly asyncTargetId?: string;
  readonly asyncChildId?: string;
  readonly asyncParentSessionId?: string;
  readonly asyncDshSessionId?: string;
  readonly asyncKind?: 'job' | 'continuable_subagent';
}

export interface BackgroundTaskRunner {
  /**
   * 跑一条任务。`signal` abort 或 `cancelRunning` 之后这个 Promise 必须 settle，
   * 总线要等它结束才取下一条；settle 时任务若已不是 running，结果会被丢掉。
   */
  execute(req: {
    readonly taskId: string;
    /** 带 ledger 时的尝试身份；legacy 执行器看不到这个键。 */
    readonly attemptId?: string;
    readonly query: string;
    readonly image?: AgentImage;
    readonly note?: string;
    readonly silent: boolean;
    /** 整句高精度人声；调用方没给就不带这个键。 */
    readonly utterancePcm?: Buffer;
    /** 派发时刻冻结的 ASR 精转上下文；调用方没给就不带这个键。 */
    readonly asrContext?: string;
    readonly signal: AbortSignal;
  }): Promise<{
    readonly text: string;
    readonly speech?: string;
    readonly emotion?: string;
    /**
     * dsh 已把这条任务异步派给 `subagent` / 后台 `job`，本轮只是「已接下」而非终态。
     * 工人循环必须立刻放开，等 dsh 自己的回调轮经 `ingestExternalAnnouncement` 结算。
     */
    readonly asyncDispatched?: boolean;
    /** 异步移交的底层目标 id（`subagent` 的 `childId`/`agent_id` 或 `jobId`）。 */
    readonly asyncTargetId?: string;
    /** `subagent` 的 child id；continuable 结算时与 target 一起核对。 */
    readonly asyncChildId?: string;
    /** child 所属主会话 id；持久化 handoff 的会话索引。 */
    readonly asyncParentSessionId?: string;
    /** 本轮 dsh 主会话 id；与 parent 一起构成可续作的会话索引（S15.6）。 */
    readonly asyncDshSessionId?: string;
    /** 本次异步移交是 job 还是可续作 child。 */
    readonly asyncKind?: 'job' | 'continuable_subagent';
  }>;
  /** 显式取消正在运行的底层 dsh 轮次/后台任务 */
  cancelRunning?(reason: string): void;
}

/**
 * 总线状态迁移。监听抛错会被吃掉，不能打断工人循环。
 *
 * `completed` / `failed` 的 `report` 只在这条任务要播报时带上：
 * 静默任务、以及洗完没有可说正文的完成，都不带。
 */
export type BackgroundTaskLifecycleEvent =
  | {
      readonly type: 'queued';
      readonly taskId: string;
      readonly attemptId?: string;
      readonly turnNo?: number;
      readonly source: BackgroundTaskSource;
      readonly query: string;
      readonly silent: boolean;
    }
  | {
      readonly type: 'upgraded';
      readonly taskId: string;
      readonly attemptId?: string;
      readonly turnNo?: number;
      readonly source: BackgroundTaskSource;
      readonly query: string;
      readonly silent: boolean;
    }
  | {
      readonly type: 'running';
      readonly taskId: string;
      readonly attemptId?: string;
      readonly turnNo?: number;
      readonly source: BackgroundTaskSource;
      readonly query: string;
      readonly silent: boolean;
    }
  | {
      readonly type: 'completed';
      readonly taskId: string;
      readonly attemptId?: string;
      readonly turnNo?: number;
      readonly source: BackgroundTaskSource;
      readonly query: string;
      readonly silent: boolean;
      readonly report?: BackgroundTaskReport;
    }
  | {
      readonly type: 'failed';
      readonly taskId: string;
      readonly attemptId?: string;
      readonly turnNo?: number;
      readonly source: BackgroundTaskSource;
      readonly query: string;
      readonly silent: boolean;
      readonly error: string;
      readonly report?: BackgroundTaskReport;
    }
  | {
      readonly type: 'cancelled';
      readonly taskId: string;
      readonly attemptId?: string;
      readonly turnNo?: number;
      readonly source: BackgroundTaskSource;
      readonly query: string;
      readonly silent: boolean;
      readonly reason: string;
    }
  | {
      /**
       * 本地等待超时/归属不明：账本已是 unknown，对外不得声称失败。
       * 没有 `report` —— 未知结果没有可朗读的结论。
       */
      readonly type: 'unknown';
      readonly taskId: string;
      readonly attemptId?: string;
      readonly turnNo?: number;
      readonly source: BackgroundTaskSource;
      readonly query: string;
      readonly silent: boolean;
      readonly reason: string;
    };

export interface BackgroundTaskBusOptions {
  readonly runner: BackgroundTaskRunner;
  readonly onReport: (report: BackgroundTaskReport) => void;
  /**
   * ADR-0006 持久账本端口（Schema v2，唯一持久化真相）。
   */
  readonly ledger?: BackgroundTaskLedgerV2;
  /** 统一播报 Outbox（可选；挂 ledger 时默认使用 ledger.outbox）。 */
  readonly outbox?: AnnouncementOutbox;
  /** 状态迁移通知。抛错只记日志，不影响入队、执行和播报。 */
  readonly onLifecycle?: (event: BackgroundTaskLifecycleEvent) => void;
  /**
   * 等待上限使用的时钟。缺省 `SystemClock`；测试可注入手工时钟，
   * 让 `asyncTimeoutMs` 完全由推进时钟触发。
   */
  readonly clock?: Clock;
  readonly now?: () => number;
  readonly log?: (line: string) => void;
  /**
   * `asyncDispatched` 后等 dsh 回调的上限（毫秒）。缺省**不设上限**。
   *
   * 只有有限正值才挂一次性计时器；0、负数、NaN/Infinity 与缺省同义，
   * 任务一直 `running`，等 dsh 的真实回调。只约束已移交的等待，
   * 不影响 `maxQueue` 的排队语义。
   */
  readonly asyncTimeoutMs?: number;
  /** 队列上限（防异常洪峰，默认 16）。只数还在排队的，不算正在跑的那条。 */
  readonly maxQueue?: number;
  /** 未决异步移交任务上限（默认 32）；超限时淘汰并超时结算最早的一条。 */
  readonly maxAsyncPending?: number;
  /** 外部（如 `fallbackDsh`）是否正有在途同步调用等待 `adoptDispatched` 移交。 */
  readonly hasPendingExternalHandoff?: () => boolean;
}

interface TaskRecord {
  /** 账本两项（taskId / attemptId）或 legacy 的 taskId；身份是必填字段。 */
  readonly identity: TaskIdentity;
  /** 恒等于 `identity.taskId`，保留给日志和按轮查询。 */
  readonly taskId: string;
  readonly turnNo?: number;
  /** 创建时的 `sessionEpoch`。上一代的轮次不能挡住重连后的同号轮。 */
  readonly epoch: Epoch;
  query: string;
  readonly source: BackgroundTaskSource;
  image?: AgentImage;
  note?: string;
  utterancePcm?: Buffer;
  /** 派发时刻冻结的 ASR 精转上下文；排队期间不被后续前台对话改写。 */
  asrContext?: string;
  readonly silent: boolean;
  /** 唯一状态。所有迁移都经 `transitionBusTask`，不得直接改。 */
  phase: BusTaskPhase;
  controller: AbortController | null;
  /**
   * 显式重试的账本尝试已经由重试入口 `start` 过；工人起跑时不得再写一次
   * `attempt.started`。普通 `dispatch` 没有这个标记，仍在工人里落 `start`。
   */
  ledgerStarted?: boolean;
  /**
   * `ledger.start` 抛错、账本仍停在 `queued`：本地投影保持 queued 与账本一致，
   * 但工人循环必须跳过它，否则会在同一个永远起不来的任务上死循环。
   */
  startFailed?: boolean;
  /**
   * runner 返回之前早到的第一份回调（S15.1 / R2-H6）。
   *
   * 只在 running_local 存在；handoff 落盘后立即复核，离开该相位时清除。
   */
  pendingCallback?: StagedCallback;
  /** 等待 dsh 回调的一次性上限；只在 handed_off 或取消待确认时保留。 */
  asyncTimer?: Cancel;
}

/** 见 `TaskRecord.pendingCallback`。只留路由与正文，不做二次解析。 */
interface StagedCallback {
  readonly rawText: string;
  readonly emotion?: string;
  readonly query?: string;
  readonly targetId?: string;
  readonly meta?: AnnounceMeta;
}

interface Spoken {
  readonly clean: string;
  readonly emotion: string;
  readonly verbatim: boolean;
  /** 模型纠正后的用户原话。没有 `[原意]`，或标签是空的，就不带。 */
  readonly canonicalUser?: string;
}

/** 汇报可携带的投递身份（独立 announceId + 它覆盖的执行引用）。 */
interface ReportAnnouncement {
  readonly announceId?: string;
  readonly sourceRefs?: readonly AttemptRef[];
}

/** 账本写结果的三态；`recorded` 带上同一次原子提交里的 announcement。 */
type LedgerWriteOutcome =
  | { readonly outcome: 'recorded'; readonly announcement?: PersistedAnnouncement }
  | { readonly outcome: 'deferred' }
  | { readonly outcome: 'failed' };

function isSilentRequest(req: BackgroundTaskRequest): boolean {
  return req.silent === true || req.source === 'memory_silent';
}

/**
 * 本地登记表的键。
 *
 * Schema v2 里一个 task 只有一条 active attempt（重试会 supersede 旧 attempt），
 * 所以 taskId 就是唯一键；legacy 本来也只有 taskId。
 */
function taskKeyOf(task: TaskRecord): string {
  return task.taskId;
}

/** 本层使用的执行身份：v2 账本只有 taskId + attemptId，legacy 只有 taskId。 */
type TaskIdentity =
  | { readonly kind: 'ledger'; readonly taskId: string; readonly attemptId: string }
  | { readonly kind: 'legacy'; readonly taskId: string };

type LedgerTaskIdentity = Extract<TaskIdentity, { readonly kind: 'ledger' }>;

function ledgerIdentityOf(task: TaskRecord): LedgerTaskIdentity | undefined {
  return task.identity.kind === 'ledger' ? task.identity : undefined;
}

function attemptIdOf(task: TaskRecord): string | undefined {
  return task.identity.kind === 'ledger' ? task.identity.attemptId : undefined;
}

/**
 * 已经移交（或取消待确认的已移交）目标。`null` 表示「移交了但没有宿主目标」，
 * 与 legacy 的「没有这个字段」区分开。
 */
function asyncTargetOf(task: TaskRecord): string | undefined {
  if (task.phase.kind === 'handed_off') return task.phase.asyncTargetId ?? undefined;
  if (task.phase.kind === 'cancelling' && task.phase.prior.kind === 'handed_off') {
    return task.phase.prior.asyncTargetId ?? undefined;
  }
  return undefined;
}

function phaseHasLocalExecution(phase: BusTaskPhase): boolean {
  return phase.kind === 'running_local'
    || (phase.kind === 'cancelling' && phase.prior.kind === 'running_local');
}

function phaseHasHandoff(phase: BusTaskPhase): boolean {
  return phase.kind === 'handed_off'
    || (phase.kind === 'cancelling' && phase.prior.kind === 'handed_off');
}

/** 从账本返回的 `(taskId, attemptId)` 构造本地身份；畸形即抛。 */
function makeLedgerIdentity(taskId: string, attemptId: string): LedgerTaskIdentity {
  if (taskId === '' || attemptId === '') {
    throw new Error(`非法账本身份 ${taskId}:${attemptId}`);
  }
  return { kind: 'ledger', taskId, attemptId };
}

function lifecycleIdentityFields(identity: TaskIdentity): {
  readonly taskId: string;
  readonly attemptId?: string;
} {
  if (identity.kind === 'legacy') return { taskId: identity.taskId };
  return { taskId: identity.taskId, attemptId: identity.attemptId };
}

function errorText(err: unknown): string {
  if (err instanceof Error) return err.message;
  return String(err);
}

/** 上游因宿主侧取消抛出的错（`InProcessDshAgent` 的 `TURN_ABORTED` 走这里）。 */
function isAbortError(err: unknown): boolean {
  if (!(err instanceof Error)) return false;
  if (err.name === 'AbortError') return true;
  const code = (err as { code?: unknown }).code;
  return code === 'ABORT_ERR' || code === 'TURN_ABORTED';
}

function preview(text: string): string {
  const flat = text.replace(/\s+/g, ' ').trim();
  return JSON.stringify(flat.length <= 60 ? flat : `${flat.slice(0, 60)}…`);
}

/**
 * S7.2：只含中间进度、没有终局证据的回调。
 *
 * `isProgress === true` 是宿主标记；若同一轮 `evidences` 里已经带上了
 * `isProgress !== true` 的终局证据（同轮 progress → settled 升级），仍按终局处理。
 */
export function isProgressOnlyAnnouncement(meta: AnnounceMeta | undefined): boolean {
  if (meta?.isProgress !== true) return false;
  const evidences = meta?.evidences;
  if (evidences === undefined) return true;
  return !evidences.some((evidence) => evidence.isProgress !== true);
}

/** S7.3：同一自发轮里可结算的终局宿主目标（按 targetId 去重保序）。 */
interface TerminalEvidences {
  readonly targetIds: readonly string[];
  readonly batchKey?: string;
  /** 每个目标自己的终局态；不是通配符，缺省按 completed。 */
  readonly statuses: ReadonlyMap<string, HostSettledStatus>;
}

interface BatchMatch {
  readonly targetId: string;
  /** running 匹配时仍有本地记录；原生预结算只留账本与待播登记表。 */
  readonly task?: TaskRecord;
  readonly taskId: string;
  readonly attemptId: string;
  readonly status: HostSettledStatus;
  readonly native: boolean;
  readonly nativeKey?: string;
  readonly queryText: string;
  readonly source: BackgroundTaskSource;
  readonly silent: boolean;
  readonly turnNo?: number;
}

/** 原生 settled 已落执行账、等待自发轮正文入 Outbox 的条目（有界登记）。 */
interface NativeSettledAwaitingSpeech {
  readonly taskId: string;
  readonly attemptId: string;
  readonly targetId: string;
  readonly kind: 'job' | 'continuable_subagent';
  readonly childId?: string;
  readonly status: HostSettledStatus;
  readonly silent: boolean;
  readonly query: string;
}

interface NativeSettledMatch {
  readonly key: string;
  readonly entry: NativeSettledAwaitingSpeech;
}

/** 收集终局 evidence；全都有非空 noticeId 时按排序去重拼稳定幂等键。 */
function collectTerminalEvidences(meta: AnnounceMeta | undefined): TerminalEvidences {
  const targetIds: string[] = [];
  const seenTargets = new Set<string>();
  const noticeIds: string[] = [];
  const statuses = new Map<string, HostSettledStatus>();
  let allHaveNoticeId = true;
  for (const evidence of meta?.evidences ?? []) {
    if (evidence.isProgress === true) continue;
    const targetId = typeof evidence.targetId === 'string' ? evidence.targetId.trim() : '';
    if (targetId === '') continue;
    const noticeId = typeof evidence.noticeId === 'string' ? evidence.noticeId.trim() : '';
    if (noticeId === '') allHaveNoticeId = false;
    else noticeIds.push(noticeId);
    if (!seenTargets.has(targetId)) {
      seenTargets.add(targetId);
      statuses.set(
        targetId,
        evidence.status ?? meta?.status ?? 'completed',
      );
      targetIds.push(targetId);
    }
  }
  if (!allHaveNoticeId || noticeIds.length === 0) return { targetIds, statuses };
  return { targetIds, statuses, batchKey: buildBatchIdempotencyKey(noticeIds, allHaveNoticeId) };
}

function readResult(result: unknown): { text: string; speech?: string; emotion?: string } {
  if (typeof result !== 'object' || result === null) return { text: '' };
  const record = result as { text?: unknown; speech?: unknown; emotion?: unknown };
  return {
    text: typeof record.text === 'string' ? record.text : '',
    speech: typeof record.speech === 'string' ? record.speech : undefined,
    emotion: typeof record.emotion === 'string' ? record.emotion : undefined,
  };
}

function readAsyncDispatched(result: unknown): boolean {
  if (typeof result !== 'object' || result === null) return false;
  return (result as { asyncDispatched?: unknown }).asyncDispatched === true;
}

/** 异步移交的目标 id（去空白；空串 / 非字符串都当没有）。 */
function readAsyncTargetId(result: unknown): string | undefined {
  if (typeof result !== 'object' || result === null) return undefined;
  const value = (result as { asyncTargetId?: unknown }).asyncTargetId;
  if (typeof value !== 'string') return undefined;
  const trimmed = value.trim();
  return trimmed === '' ? undefined : trimmed;
}

function readAsyncString(result: unknown, key: string): string | undefined {
  if (typeof result !== 'object' || result === null) return undefined;
  const value = (result as Record<string, unknown>)[key];
  if (typeof value !== 'string') return undefined;
  const trimmed = value.trim();
  return trimmed === '' ? undefined : trimmed;
}

function readAsyncKind(result: unknown): 'job' | 'continuable_subagent' | undefined {
  if (typeof result !== 'object' || result === null) return undefined;
  const value = (result as { asyncKind?: unknown }).asyncKind;
  return value === 'job' || value === 'continuable_subagent' ? value : undefined;
}

/** 同目标的多条任务合并成一条播报时，查询按派发顺序去重后用 `；` 连起来。 */
function combineQueries(tasks: readonly TaskRecord[]): string {
  return combineQueryTexts(tasks.map((task) => task.query));
}

function combineQueryTexts(queries: readonly string[]): string {
  const seen = new Set<string>();
  const parts: string[] = [];
  for (const raw of queries) {
    const query = raw.trim();
    if (query === '' || seen.has(query)) continue;
    seen.add(query);
    parts.push(query);
  }
  return parts.join('；');
}

/**
 * `[原意]` 和 `[VERBATIM]` 都比情绪标签长，`parseEmotion` 的括号只认 1–4 个字，剥不掉。
 * 原意若留在正文里会被朗读，也会混进 `summary` / `verbatim`；逐字标签若挡在
 * `[开心]` 前面，情绪会丢。所以先剥原意，再剥逐字标签，然后解析情绪。
 * 原意优先用 `text` 里非空的那条，没有再看 `speech`。
 */
function speakable(text: string, speech: string | undefined, emotionHint: string | undefined): Spoken {
  const fromText = parseCanonicalUserTag(text);
  const fromSpeech = speech === undefined ? undefined : parseCanonicalUserTag(speech);
  const canonicalUser = fromText.canonicalUser ?? fromSpeech?.canonicalUser;
  const textBody = fromText.body;
  const speechBody = fromSpeech?.body;
  const parsed = parseEmotion(stripVerbatimTag(textBody));
  let body = parsed.rest;
  let emotion = parsed.emotion;
  if (speechBody !== undefined && speechBody.trim() !== '') {
    const parsedSpeech = parseEmotion(stripVerbatimTag(speechBody));
    body = parsedSpeech.rest;
    if (parsedSpeech.emotion !== DEFAULT_EMOTION) emotion = parsedSpeech.emotion;
  }
  if (emotionHint !== undefined) emotion = asEmotion(emotionHint);
  const verbatim = needsVerbatimRead(textBody)
    || (speechBody !== undefined && speechBody !== textBody && needsVerbatimRead(speechBody));
  const clean = cleanForSpeech(body);
  if (canonicalUser === undefined) return { clean, emotion, verbatim };
  return { clean, emotion, verbatim, canonicalUser };
}

export class BackgroundTaskBus {
  private readonly runner: BackgroundTaskRunner;
  private readonly onReport: (report: BackgroundTaskReport) => void;
  private readonly ledger: BackgroundTaskLedgerV2 | undefined;
  private readonly outboxImpl: AnnouncementOutbox;
  private readonly onLifecycle: ((event: BackgroundTaskLifecycleEvent) => void) | undefined;
  private readonly clock: Clock;
  private readonly now: () => number;
  private readonly log: (line: string) => void;
  private readonly maxQueue: number;
  /** 未决异步移交任务上限；超出时淘汰最早的一条。 */
  private readonly maxAsyncPending: number;
  /** 只有显式有限正值才挂计时器；`undefined` = 不设硬上限。 */
  private readonly asyncTimeoutMs: number | undefined;
  private readonly hasPendingExternalHandoff: (() => boolean) | undefined;

  /**
   * 工人循环相位。三个平级布尔收成这一份，避免「已释放但仍在排空」。
   *
   * 合法迁移只有：`idle → scheduled → draining → idle|scheduled`，
   * 以及任意态 → `disposed`（吸收态，不可再离开）。
   */
  private cycle: 'idle' | 'scheduled' | 'draining' | 'disposed' = 'idle';
  private seq = 0;
  /**
   * 唯一的任务登记表，按创建顺序排列。
   *
   * 排队顺序、本进程执行槽、已移交等待、unknown 等待和按轮去重全部从这里
   * 按 phase/silent/turnNo/epoch 派生，不再维护第二套调度集合。
   */
  private readonly tasks = new Map<string, TaskRecord>();
  /**
   * 已超时/取消的异步目标 id。迟到回调通常还带着目标 id，命中就直接丢掉，
   * 不复活终态、不再造一条 `dsh_background` 汇报。
   *
   * 有界：只为迟到回调留一小段记忆，满了淘汰最早的一条；`resetSession` /
   * `dispose` 会清空。
   */
  private readonly expiredAsyncTargets = new Set<string>();
  /**
   * 原生 settled（`job/settled` / `subagent.finished`）已把执行账落成终态、
   * 但自发轮正文还没到的 attempt。Phase B 只消费这里登记过的条目入 Outbox；
   * 不在表里的旧终态 attempt 继续严格拒绝，绝不二次入队。
   *
   * 有界 256：满了淘汰最早一条并记审计，避免长会话泄漏。
   */
  private readonly nativeSettledAwaitingSpeech =
    new AwaitingSpeechRegistry<NativeSettledAwaitingSpeech>({
      capacity: NATIVE_SETTLED_AWAITING_SPEECH_CAPACITY,
      onEvict: (oldest) => {
        this.writeLog(`  后台    原生结算待播登记容量淘汰 ${oldest}，仅审计`);
      },
    });
  /** 离线阶段由宿主 agent 预入队的 announceId 去重集合（重连桥接，防二次投递）。 */
  private readonly deliveredPreEnqueued = new Set<string>();
  /** 早于 `bindHandoff` 落盘到达的宿主原生取消事件暂存表（仅当存在 `running_local` 时接收）。 */
  private readonly pendingNativeCancelled = new Map<string, HostCancelledEvent>();
  /** 每次 `resetSession()` 加一。去重只认当前这一代。 */
  private sessionEpoch: Epoch = asEpoch(0);

  constructor(options: BackgroundTaskBusOptions) {
    this.runner = options.runner;
    this.onReport = options.onReport;
    this.onLifecycle = options.onLifecycle;
    this.ledger = options.ledger;
    // 挂账本时投递域与执行域共用同一条 WAL；没有账本（Web 非持久化 / 单测）
    // 也必须走同一个 Outbox 接口，不能各自再留一份内存播报队列。
    this.outboxImpl = options.outbox
      ?? options.ledger?.outbox
      ?? new InMemoryAnnouncementOutbox();
    this.clock = options.clock ?? new SystemClock();
    this.now = options.now ?? (() => Date.now());
    this.log = options.log ?? (() => {});
    const requested = options.maxQueue;
    this.maxQueue = requested !== undefined && requested > 0 ? requested : DEFAULT_MAX_QUEUE;
    const requestedAsyncPending = options.maxAsyncPending;
    this.maxAsyncPending = requestedAsyncPending !== undefined
      && Number.isFinite(requestedAsyncPending)
      && requestedAsyncPending > 0
      ? Math.max(1, Math.floor(requestedAsyncPending))
      : DEFAULT_MAX_ASYNC_PENDING;
    const requestedAsyncTimeout = options.asyncTimeoutMs;
    this.asyncTimeoutMs = requestedAsyncTimeout !== undefined
      && Number.isFinite(requestedAsyncTimeout)
      && requestedAsyncTimeout > 0
      ? requestedAsyncTimeout
      : undefined;
    this.hasPendingExternalHandoff = options.hasPendingExternalHandoff;
  }

  /** 统一播报结算汇点；与账本共用同一个实例（挂账本时）。 */
  get outbox(): AnnouncementOutbox {
    return this.outboxImpl;
  }

  dispatch(req: BackgroundTaskRequest): BackgroundTaskHandle {
    if (this.cycle === 'disposed') return this.deadHandle(req);
    const existing = this.findLive(req);
    if (existing !== undefined) {
      // 已经 running / completed 的查询冻住。tool_call 的改写只在还排队时生效，
      // 所以调用方不能先把 early_rule 推进微任务再等 Omni。
      const upgraded = existing.phase.kind === 'queued' && req.source === 'tool_call';
      if (upgraded) {
        existing.query = req.query;
        if (req.note !== undefined) existing.note = req.note;
        if (req.utterancePcm !== undefined) existing.utterancePcm = req.utterancePcm;
        if (req.asrContext !== undefined) existing.asrContext = req.asrContext;
      }
      this.writeLog(
        `  后台    去重 ${existing.taskId} turn=${String(req.turnNo)}${upgraded ? ' 升级查询' : ''}`,
      );
      if (upgraded) {
        this.emitLifecycle({ type: 'upgraded', ...this.taskLifecycle(existing) });
      }
      return this.toHandle(existing, true);
    }
    if (this.queuedCount() >= this.maxQueue) {
      this.writeLog(`  后台    队列已满（${this.maxQueue}），丢弃`);
      return this.deadHandle(req);
    }
    let task: TaskRecord;
    try {
      task = this.create(req);
    } catch (err) {
      this.writeLog(`  后台    创建任务失败：${errorText(err)}`);
      return this.deadHandle(req);
    }
    this.tasks.set(taskKeyOf(task), task);
    this.writeLog(
      `  后台    入队 ${task.taskId} ${task.source}${task.silent ? ' 静默' : ''} turn=${task.turnNo ?? '-'}`,
    );
    this.emitLifecycle({ type: 'queued', ...this.taskLifecycle(task) });
    this.kick();
    return this.toHandle(task, false);
  }

  /**
   * 显式重试的派发入口（ADR-0005 §8「重试」）。
   *
   * 与 {@link dispatch} 的区别只有一件事：task/attempt 身份已经在账本里存在，
   * 且重试入口先写过 `attempt.retry_started` 与 `attempt.started`。这里只把
   * 已有的 attempt 接进本地工人队列，不再 `ledger.create`/`ledger.start`；
   * 其余生命周期、取消、回调配对、播报结算与普通任务完全同一条路。
   *
   * 前置不成立（任务/尝试不在账本、不是 active、state 不是 running）时返回
   * `accepted: false` 的死句柄，调用方不得声明 `dispatched`。
   */
  dispatchLedgerRetry(
    key: { readonly taskId: string; readonly attemptId: string },
    req: BackgroundTaskRequest,
  ): BackgroundTaskHandle {
    if (this.cycle === 'disposed') return this.deadHandle(req);
    const ledger = this.ledger;
    if (ledger === undefined) return this.deadHandle(req);
    let persisted: ReturnType<BackgroundTaskLedgerV2['get']> = undefined;
    try {
      persisted = ledger.get(key.taskId);
    } catch {
      return this.deadHandle(req);
    }
    const attempt = persisted?.attempts.find(
      (entry) => entry.attemptId === key.attemptId,
    );
    if (
      persisted === undefined
      || attempt === undefined
      || persisted.activeAttemptId !== key.attemptId
      || attempt.state !== 'running'
      || attempt.supersededBy !== undefined
    ) {
      this.writeLog(`  后台    重试派发被拒 ${key.taskId}:${key.attemptId}（账本前置不成立）`);
      return this.deadHandle(req);
    }
    const silent = persisted.silent;
    let identity: LedgerTaskIdentity;
    try {
      identity = makeLedgerIdentity(key.taskId, key.attemptId);
    } catch {
      return this.deadHandle(req);
    }
    const task: TaskRecord = {
      identity,
      taskId: identity.taskId,
      ...(req.turnNo === undefined ? {} : { turnNo: req.turnNo }),
      query: persisted.query,
      source: persisted.source,
      ...(req.image === undefined ? {} : { image: req.image }),
      ...(req.note === undefined ? {} : { note: req.note }),
      ...(req.utterancePcm === undefined ? {} : { utterancePcm: req.utterancePcm }),
      ...(req.asrContext === undefined ? {} : { asrContext: req.asrContext }),
      silent,
      epoch: this.sessionEpoch,
      phase: { kind: 'queued' },
      controller: null,
      ledgerStarted: true,
    };
    this.tasks.set(taskKeyOf(task), task);
    this.writeLog(`  后台    重试派发 ${task.taskId}:${identity.attemptId} ${task.source}`);
    this.emitLifecycle({ type: 'queued', ...this.taskLifecycle(task) });
    this.kick();
    return this.toHandle(task, false);
  }

  /**
   * 宿主原生终局事件（`job/settled` / `subagent.finished`）到达时即时落执行终态
   * （`enqueue: false`），并登记待 Phase B 自发轮正文入队 Outbox。
   */
  settleNativeExecution(event: HostSettledEvent): boolean {
    if (this.cycle === 'disposed') return false;
    const ledger = this.ledger;
    if (ledger === undefined) return false;
    const targetId = typeof event.targetId === 'string' ? event.targetId.trim() : '';
    if (targetId === '') return false;
    const outcome = settleNativeCandidateToLedger(ledger, event, {
      filterCandidate: (candidate) => {
        const local = this.findTaskByIdentity(candidate.task.taskId, candidate.attemptId);
        // 归属只在本地 handed_off 投影上推进；账本里的其他执行不归这条总线管。
        return local !== undefined && local.phase.kind === 'handed_off';
      },
    });
    if (outcome.kind === 'no_match') {
      this.writeLog(
        `  后台    原生结算目标 ${targetId}（${event.kind}）对应 ${outcome.matchCount} 条执行，仅审计`,
      );
      return false;
    }
    if (outcome.kind === 'rejected_not_unique') {
      this.writeLog(
        `  后台    原生结算目标 ${targetId} 的 child/target 在账本中不唯一，仅审计`,
      );
      return false;
    }
    if (outcome.kind === 'ledger_error') {
      this.writeLog(
        outcome.taskId === undefined || outcome.attemptId === undefined
          ? `  后台    原生结算读取账本失败 ${targetId}（${event.kind}）：${errorText(outcome.error)}`
          : `  后台    原生结算账本写入失败 ${outcome.taskId}:${outcome.attemptId}：${errorText(outcome.error)}`,
      );
      return false;
    }
    if (outcome.kind === 'deferred') {
      this.writeLog(
        `  后台    原生结算暂存 ${outcome.taskId}:${outcome.attemptId}（取消待决，不推进本地相位）`,
      );
      return false;
    }
    const persisted = outcome.task;
    const attemptId = outcome.attemptId;
    const summary = outcome.summary;
    const task = this.findTaskByIdentity(persisted.taskId, attemptId);
    if (task === undefined) {
      this.writeLog(
        `  后台    原生结算无法推进本地相位 ${persisted.taskId}:${attemptId}，仅审计`,
      );
      return false;
    }
    const bindingChildId = outcome.bindingChildId;
    this.clearAsyncTimer(task);
    const applied = this.applyPhase(
      task,
      event.status === 'failed' ? { type: 'fail' } : { type: 'complete' },
    );
    if (!applied) {
      this.writeLog(
        `  后台    原生结算无法推进本地相位 ${persisted.taskId}:${attemptId}，仅审计`,
      );
    }
    if (applied) {
      if (event.status === 'failed') {
        this.emitLifecycle({
          type: 'failed',
          ...this.taskLifecycle(task),
          error: summary,
        });
      } else {
        this.emitLifecycle({ type: 'completed', ...this.taskLifecycle(task) });
      }
    }
    this.nativeSettledAwaitingSpeech.remember(
      attemptRefKey({ taskId: persisted.taskId, attemptId }),
      {
        taskId: persisted.taskId,
        attemptId,
        targetId,
        kind: event.kind,
        ...(bindingChildId === undefined ? {} : { childId: bindingChildId }),
        status: event.status,
        silent: persisted.silent,
        query: persisted.query,
      },
    );
    this.writeLog(
      `  后台    原生结算 ${persisted.taskId}:${attemptId} → ${event.status}（等待自发轮正文播报）`,
    );
    return true;
  }

  /**
   * 宿主原生取消/中止事件到达时即时闭环账本与本地任务相位。
   *
   * 只处理「本进程代次、未取代、活跃 delegated 尝试」里能被 `(targetId, kind)`
   * 唯一命中的那一条，且本地投影必须还在可取消的活动相位。已终态、无匹配、
   * 多匹配、外会话目标一律幂等返回 `false`，不报错。
   */
  cancelNativeExecution(event: HostCancelledEvent): boolean {
    if (this.cycle === 'disposed') return false;
    const ledger = this.ledger;
    if (ledger === undefined) return false;
    const targetId = typeof event.targetId === 'string' ? event.targetId.trim() : '';
    if (targetId === '') return false;
    let matches: ReturnType<typeof findNativeSettledCandidates> = [];
    try {
      matches = findNativeSettledCandidates(ledger, { targetId, kind: event.kind });
    } catch (err) {
      this.writeLog(
        `  后台    原生取消读取账本失败 ${targetId}（${event.kind}）：${errorText(err)}`,
      );
      return false;
    }
    // 账本候选还要有对应的本地非终态投影；别的进程/别条总线上的执行不归这里管。
    const candidates = matches.filter((candidate) => {
      const local = this.findTaskByIdentity(candidate.task.taskId, candidate.attemptId);
      return local !== undefined
        && (local.phase.kind === 'handed_off'
          || local.phase.kind === 'cancelling'
          || local.phase.kind === 'unknown');
    });
    if (candidates.length !== 1) {
      if (
        matches.length === 0
        && candidates.length === 0
        && (this.hasRunningLocalTasks() || this.hasPendingExternalHandoff?.() === true)
      ) {
        const stagedKey = `${event.kind}\u0000${targetId}`;
        this.pendingNativeCancelled.delete(stagedKey);
        this.pendingNativeCancelled.set(stagedKey, event);
        while (this.pendingNativeCancelled.size > PENDING_NATIVE_CANCELLED_CAPACITY) {
          const oldest = this.pendingNativeCancelled.keys().next().value;
          if (oldest === undefined) break;
          this.pendingNativeCancelled.delete(oldest);
        }
        this.writeLog(
          `  后台    原生取消早于 handoff 到达，暂存 ${targetId}（${event.kind}）`,
        );
        return false;
      }
      this.writeLog(
        `  后台    原生取消目标 ${targetId}（${event.kind}）对应 ${candidates.length} 条执行，仅审计`,
      );
      return false;
    }
    const candidate = candidates[0]!;
    const persisted = candidate.task;
    const attemptId = candidate.attemptId;
    const task = this.findTaskByIdentity(persisted.taskId, attemptId);
    if (task === undefined) return false;
    const attempt = persisted.attempts.find((entry) => entry.attemptId === attemptId);
    if (attempt === undefined) {
      this.writeLog(
        `  后台    原生取消缺少账本尝试 ${persisted.taskId}:${attemptId}，仅审计`,
      );
      return false;
    }
    if (!isUniqueChildTargetInLedger(ledger, attempt)) {
      this.writeLog(
        `  后台    原生取消目标 ${targetId} 的 child/target 在账本中不唯一，仅审计`,
      );
      return false;
    }
    const reason = typeof event.reason === 'string' && event.reason.trim() !== ''
      ? event.reason.trim()
      : 'host_cancelled';
    try {
      if (!ledger.requestCancel(persisted.taskId, attemptId, reason)) {
        this.writeLog(
          `  后台    原生取消请求被拒 ${persisted.taskId}:${attemptId}，仅审计`,
        );
        return false;
      }
    } catch (err) {
      this.writeLog(
        `  后台    原生取消请求写入失败 ${persisted.taskId}:${attemptId}：${errorText(err)}`,
      );
      return false;
    }
    if (task.phase.kind !== 'cancelling') {
      this.advance(task, { type: 'cancel_requested' });
    }
    try {
      ledger.confirmCancelled(persisted.taskId, attemptId, reason);
    } catch (err) {
      this.writeLog(
        `  后台    原生取消确认写入失败 ${persisted.taskId}:${attemptId}：${errorText(err)}`,
      );
      if (this.tryRecordUnknown(
        task,
        attemptId,
        'cancel_confirm_failed',
        '  后台    原生取消确认失败后 markUnknown 失败',
      )) {
        this.finishUnknown(task, 'cancel_confirm_failed');
      }
      return false;
    }
    // 账本已经是 cancelled，下面只做本地资源/相位收尾，不再接受迟到回调。
    this.clearAsyncTimer(task);
    this.rememberExpiredTarget(task);
    this.advance(task, { type: 'cancel_confirmed' });
    this.dropTurn(task);
    this.writeLog(`  后台    原生取消 ${persisted.taskId}:${attemptId}（${reason}）`);
    this.emitLifecycle({ type: 'cancelled', ...this.taskLifecycle(task), reason });
    return true;
  }

  /** 当总线无本地在跑任务且外部无待移交同步轮时，清空残留的早到原生取消暂存。 */
  clearStagedNativeCancellationsIfIdle(): void {
    if (!this.hasRunningLocalTasks() && this.hasPendingExternalHandoff?.() !== true) {
      this.pendingNativeCancelled.clear();
    }
  }

  /**
   * 登记外部同步调用（如 `LiveOrchestrator.fallbackDsh`）返回 `asyncDispatched: true`
   * 的已移交后台任务，使其进入账本与总线挂起集合，后续回调能唯一命中结算。
   *
   * 这条路径没有本进程 `runner.execute`：任务已经由外部宿主移交，所以只写
   * `queued` → `running_local` → `handed_off` 的账本/投影，绝不 `kick()` 工人。
   */
  adoptDispatched(
    req: BackgroundTaskRequest,
    handoff: AdoptedAsyncHandoff,
  ): BackgroundTaskHandle {
    if (this.cycle === 'disposed') return this.deadHandle(req);

    let task: TaskRecord;
    try {
      task = this.create(req);
    } catch (err) {
      this.writeLog(`  后台    外部移交创建任务失败：${errorText(err)}`);
      return this.deadHandle(req);
    }
    const ledger = this.ledger;
    const attemptId = attemptIdOf(task);
    if (ledger !== undefined && attemptId !== undefined) {
      // 先落 `attempt.started` 再登记本地并派发 queued/running：失败时不留本地幽灵任务或悬空 queued 投影。
      try {
        ledger.start(task.taskId, attemptId);
      } catch (err) {
        this.writeLog(
          `  后台    外部移交账本 start 失败 ${task.taskId}：${errorText(err)}`,
        );
        return this.deadHandle(req);
      }
    }
    this.tasks.set(taskKeyOf(task), task);
    this.writeLog(
      `  后台    外部移交入队 ${task.taskId} ${task.source} turn=${task.turnNo ?? '-'}`,
    );
    this.emitLifecycle({ type: 'queued', ...this.taskLifecycle(task) });
    this.advance(task, { type: 'start' });
    this.emitLifecycle({ type: 'running', ...this.taskLifecycle(task) });

    let adoptedKind: 'job' | 'continuable_subagent' | undefined;
    const asyncTargetId = handoff.asyncTargetId?.trim() || undefined;
    if (ledger !== undefined && attemptId !== undefined) {
      if (asyncTargetId === undefined) {
        // fail-closed：外部说已移交，却没有宿主目标可绑定；账本收 unknown，
        // 本地也离开 running，绝不进入一个永远等不到回调的 handed_off。
        // 账本写失败时本地投影必须停在原相位（S25）。
        const reason = '外部异步移交缺少宿主目标';
        if (this.tryRecordUnknown(
          task,
          attemptId,
          reason,
          '  后台    外部移交缺少目标后账本 unknown 写入失败',
        ) && this.advance(task, { type: 'mark_unknown' })) {
          this.writeLog(`  后台    外部移交缺少目标 ${task.taskId}：结果未知`);
          this.emitLifecycle({ type: 'unknown', ...this.taskLifecycle(task), reason });
        }
        return this.toHandle(task, false);
      }

      const asyncChildId = handoff.asyncChildId?.trim() || undefined;
      // 显式 kind 优先；否则有非空 childId 才按可续作子代理，其余都是 job。
      const kind = handoff.asyncKind
        ?? (asyncChildId !== undefined ? 'continuable_subagent' : 'job');
      adoptedKind = kind;
      // 可续作场景 childId 必须落盘；childId 缺省时回退到 target。
      const childId = asyncChildId
        ?? (kind === 'continuable_subagent' ? asyncTargetId : undefined);
      const parentSessionId = handoff.asyncParentSessionId?.trim() || undefined;
      const dshSessionId = handoff.asyncDshSessionId?.trim() || undefined;
      try {
        ledger.bindHandoff(task.taskId, attemptId, {
          kind,
          asyncTargetId,
          delegated: true,
          ...(childId === undefined ? {} : { childId }),
          ...(parentSessionId === undefined ? {} : { parentSessionId }),
          ...(dshSessionId === undefined ? {} : { dshSessionId }),
        });
      } catch (err) {
        this.writeLog(
          `  后台    外部移交账本 handoff 写入失败 ${task.taskId}:${attemptId}：${errorText(err)}`,
        );
        const reason = '外部异步移交目标落盘失败';
        if (this.tryRecordUnknown(
          task,
          attemptId,
          reason,
          '  后台    外部移交 handoff 失败后账本 unknown 写入失败',
        ) && this.advance(task, { type: 'mark_unknown' })) {
          this.writeLog(`  后台    外部移交 handoff 失败 ${task.taskId}：结果未知`);
          this.emitLifecycle({ type: 'unknown', ...this.taskLifecycle(task), reason });
        }
        return this.toHandle(task, false);
      }
    }

    // 同目标被重新派单时清掉旧墓碑，避免新任务自身的真实回调被旧墓碑误杀。
    if (asyncTargetId !== undefined) this.expiredAsyncTargets.delete(asyncTargetId);
    // 与 runner 异步移交同一套待决容量：超出时淘汰最早的已移交任务。
    while (this.handedOffCount() >= this.maxAsyncPending) {
      const oldest = this.firstHandedOff();
      if (oldest === undefined) break;
      this.writeLog(
        `  后台    异步待决已满（${this.maxAsyncPending}），淘汰 ${oldest.taskId}`,
      );
      this.expireAsync(oldest);
    }
    if (!this.advance(task, { type: 'handoff', asyncTargetId: asyncTargetId ?? null })) {
      this.writeLog(`  后台    外部移交相位推进失败 ${task.taskId}`);
      return this.toHandle(task, false);
    }
    // 一次性上限，不轮询、不重试；正常回调/取消会把它清掉。
    this.armAsyncTimeout(task);
    this.writeLog(`  后台    外部移交 ${task.taskId}（等待 dsh 后台回调）`);
    if (adoptedKind !== undefined && asyncTargetId !== undefined) {
      const stagedCancelKey = `${adoptedKind}\u0000${asyncTargetId}`;
      const stagedCancel = this.pendingNativeCancelled.get(stagedCancelKey);
      if (stagedCancel !== undefined) {
        this.pendingNativeCancelled.delete(stagedCancelKey);
        this.writeLog(`  后台    重放暂存原生取消 ${asyncTargetId}（外部移交已落盘）`);
        this.cancelNativeExecution(stagedCancel);
      }
    }
    return this.toHandle(task, false);
  }

  /**
   * dsh 自己的后台作业 / 子代理跑完了。不进队列（那边已经执行完），
   * 只把正文收成和 `dispatch` 一样的汇报。
   *
   * `targetId` 是回调轮带回来的目标 id（`subagent` 的 `senderSessionId` 或 `jobId`）：
   * 同一次回调可能对应多条挂起任务（同一个可续写子代理被 `send_message` 连续唤醒），
   * 带 id 时按 id 精确归并结算；不带 id 时只在「未绑定目标的挂起任务恰好一条」时
   * 结算那一条，绝不按查询重合度或 FIFO 猜人。
   */
  ingestExternalAnnouncement(
    rawText: string,
    emotion?: string,
    query?: string,
    targetId?: string,
    meta?: AnnounceMeta,
  ): void {
    if (this.cycle === 'disposed') {
      // S15.3 / R2-H8：dispose 之后到达的回调只审计，不写账、不汇报。
      if (this.ledger !== undefined) {
        this.writeLog('  后台    已释放，回调仅审计（不写账、不汇报）');
      }
      return;
    }
    if (typeof rawText !== 'string' || rawText.trim() === '') {
      this.writeLog('  后台    外部播报为空，忽略');
      return;
    }
    // S7.2：中间进度不是终局证据，任何一条路径都不得结算账本 attempt 或运行中任务。
    if (isProgressOnlyAnnouncement(meta)) {
      this.writeLog('  后台    中间进度回调不结算任何运行中任务，仅审计');
      return;
    }
    if (this.ledger !== undefined) {
      this.ingestLedgerAnnouncement(rawText, emotion, query, targetId, meta);
      return;
    }
    // dsh 派发后的 `[ASYNC]` 回执不是结论，绝不能当成一次播报
    if (isAsyncDispatchTag(rawText)) {
      this.writeLog('  后台    异步移交标记，忽略');
      return;
    }
    const spoken = speakable(rawText, undefined, emotion);
    if (spoken.clean.trim() === '') {
      this.writeLog('  后台    外部播报为空，忽略');
      return;
    }
    const normalizedTarget = typeof targetId === 'string' ? targetId.trim() : '';
    if (normalizedTarget !== '') {
      if (this.settleByTarget(normalizedTarget, spoken)) return;
      // 目标已经因超时/取消结算过：回调迟到时不能再走「未知来源公告」那条路。
      if (this.expiredAsyncTargets.has(normalizedTarget)) {
        this.writeLog(`  后台    迟到回调 ${normalizedTarget} 已结算，忽略`);
        return;
      }
    }
    // 无 targetId 才允许认领「唯一未绑定目标」的挂起任务；显式 target 走精确匹配，
    // 匹配失败时不得回头拿一条未绑定的任务顶包。
    if (normalizedTarget === '' && this.hasHandedOffTasks()) {
      const task = this.takeMatchingAsyncPending();
      if (task !== undefined && this.advance(task, { type: 'complete' })) {
        this.dropTurn(task);
        const announcement = this.enqueueLegacyAnnouncement(task.query, spoken);
        const report = this.toReport(
          task.taskId,
          task.source,
          task.query,
          spoken,
          task.turnNo,
          attemptIdOf(task),
          announcement,
        );
        this.writeLog(`  后台    异步回调完成 ${task.taskId} → ${preview(report.summary)}`);
        this.emitLifecycle({ type: 'completed', ...this.taskLifecycle(task), report });
        this.deliver(report);
        return;
      }
    }
    const taskId = this.allocateId();
    this.writeLog(`  后台    外部播报 ${taskId} → ${preview(spoken.clean)}`);
    const announcement = this.enqueueLegacyAnnouncement(query ?? '', spoken);
    this.deliver(this.toReport(
      taskId,
      'dsh_background',
      query ?? '',
      spoken,
      undefined,
      undefined,
      announcement,
    ));
  }

  /**
   * ADR-0005 严格回调。只有 task/attempt/target（continuable 还要求 child）全部
   * 与账本中的当前活动 attempt 匹配，才允许原子写结果；其余只写审计日志。
   * 恢复路径不认没有 attempt 身份的回调，也不走 legacy 的 target FIFO。
   */
  private ingestLedgerAnnouncement(
    rawText: string,
    emotion: string | undefined,
    query: string | undefined,
    targetId: string | undefined,
    meta: AnnounceMeta | undefined,
  ): void {
    const ledger = this.ledger;
    if (ledger === undefined) return;
    // S7.2：早到暂存后的重放同样不能把中间进度当终局结算。
    if (isProgressOnlyAnnouncement(meta)) {
      this.writeLog('  后台    中间进度回调不结算任何账本尝试，仅审计');
      return;
    }
    const envelope = parseTaskResultEnvelope(rawText);
    if (envelope === null && rawText.trimStart().startsWith('【TASK_RESULT】')) {
      this.writeLog('  后台    任务结果信封不合法，仅审计');
      return;
    }
    const body = envelope?.body ?? rawText;
    if (isAsyncDispatchTag(body)) {
      this.writeLog('  后台    异步移交标记，忽略');
      return;
    }
    // 重连桥接：离线阶段已由宿主原生预结算并由 agent 补入 Outbox 的 pending 公告，
    // 这里核验真实 Outbox 条目与终态 sourceRefs 后直接投递一次，不重算也不二次入队。
    const preAnnounceId = typeof meta?.announceId === 'string' ? meta.announceId.trim() : '';
    if (preAnnounceId !== '' && this.tryDeliverPreEnqueuedAnnouncement(preAnnounceId, body, emotion, query)) {
      return;
    }
    const terminal = collectTerminalEvidences(meta);
    // S7.3：同一自发轮的多条终局证据按 targetId 确定性合批结算，绝不猜。
    if (envelope === null && terminal.targetIds.length >= 2) {
      this.settleLedgerEvidenceBatch(body, emotion, query, terminal);
      return;
    }
    const taskId = envelope?.taskId ?? meta?.taskId;
    const attemptId = envelope?.attemptId ?? meta?.attemptId;
    if (taskId === undefined || taskId === '' || attemptId === undefined || attemptId === '') {
      // S15.5 / R2-M4：无信封回调只保留受限兼容路径；身份不明的回调绝不按
      // target/FIFO 猜测（恢复路径更是如此）。
      if (envelope === null && meta?.taskId === undefined && meta?.attemptId === undefined) {
        const explicitTarget = (targetId ?? meta?.targetId ?? '').trim();
        const evidenceTarget = terminal.targetIds.length === 1
          ? terminal.targetIds[0] ?? ''
          : '';
        const resolvedTarget = explicitTarget !== '' ? explicitTarget : evidenceTarget;
        this.ingestCompatibleLedgerAnnouncement(
          body,
          emotion,
          query,
          resolvedTarget === '' ? undefined : resolvedTarget,
          meta,
        );
        return;
      }
      this.writeLog('  后台    回调缺少 task/attempt 身份，仅审计（不按 target 猜测）');
      return;
    }
    const task = ledger.get(taskId);
    if (task === undefined) {
      this.writeLog(`  后台    回调指向未知任务 ${taskId}，仅审计`);
      return;
    }
    const attempt = task.attempts.find((entry) => entry.attemptId === attemptId);
    if (attempt === undefined) {
      this.writeLog(`  后台    回调指向未知尝试 ${taskId}:${attemptId}，仅审计`);
      return;
    }
    if (task.activeAttemptId !== attemptId) {
      this.writeLog(`  后台    回调属于旧尝试 ${taskId}:${attemptId}，仅审计`);
      return;
    }
    if (attempt.supersededBy !== undefined) {
      this.writeLog(`  后台    回调属于已取代尝试 ${taskId}:${attemptId}，仅审计`);
      return;
    }
    const nativeKey = attemptRefKey({ taskId, attemptId });
    const nativeEntry = attempt.state === 'completed' || attempt.state === 'failed'
      ? this.nativeSettledAwaitingSpeech.get(nativeKey)
      : undefined;
    if (attempt.state !== 'running'
      && attempt.state !== 'unknown'
      && nativeEntry === undefined) {
      this.writeLog(`  后台    回调尝试状态 ${attempt.state} 不接受结果，仅审计`);
      return;
    }
    const callbackChild = envelope?.childId ?? meta?.childId;
    const callbackTarget = (targetId ?? meta?.targetId ?? '').trim();
    const binding = attempt.binding;
    if (binding === undefined) {
      // S15.1 / R2-H6：回调可能早于 runner 返回与 bindHandoff 落盘。只有本进程
      // 里 `execute` 还没返回的那条 attempt 才暂存；每 attempt 至多一份。
      const local = this.findLocalAttempt(taskId, attemptId);
      if (local !== undefined
        && local.phase.kind === 'running_local'
        && local.controller !== null) {
        if (local.pendingCallback !== undefined) {
          this.writeLog(`  后台    重复早到回调 ${taskId}:${attemptId}，仅审计`);
          return;
        }
        local.pendingCallback = {
          rawText,
          ...(emotion === undefined ? {} : { emotion }),
          ...(query === undefined ? {} : { query }),
          ...(targetId === undefined ? {} : { targetId }),
          ...(meta === undefined ? {} : { meta }),
        };
        this.writeLog(`  后台    早到回调暂存 ${taskId}:${attemptId}（等 handoff 落盘后复核）`);
        return;
      }
      this.writeLog(`  后台    回调缺少持久 handoff ${taskId}:${attemptId}，仅审计`);
      return;
    }
    // S6 全判据：持久目标必须存在且与宿主证据一致。target 缺失按不匹配处理，
    // 被拒日志只含身份与原因，不含回调正文（S16.6）。
    if (binding.asyncTargetId === '') {
      this.writeLog(`  后台    回调 target 不匹配 ${taskId}:${attemptId}，仅审计`);
      return;
    }
    if (binding.kind === 'continuable_subagent') {
      if (
        binding.childId === undefined
        || binding.childId === ''
        || callbackChild === undefined
        || callbackChild !== binding.childId
      ) {
        this.writeLog(`  后台    回调 child 不匹配 ${taskId}:${attemptId}，仅审计`);
        return;
      }
    }
    if (callbackTarget !== binding.asyncTargetId) {
      this.writeLog(`  后台    回调 target 不匹配 ${taskId}:${attemptId}，仅审计`);
      return;
    }
    const spoken = speakable(body, undefined, emotion);
    if (spoken.clean.trim() === '') {
      this.writeLog('  后台    外部播报为空，忽略');
      return;
    }
    if (nativeEntry !== undefined) {
      if (nativeEntry.targetId !== binding.asyncTargetId) {
        this.writeLog(`  后台    回调 target 不匹配 ${taskId}:${attemptId}，仅审计`);
        return;
      }
      this.settleNativeAwaitingSpeech(nativeKey, nativeEntry, spoken, query, meta);
      return;
    }
    const status = resolveEvidenceStatus(meta, callbackTarget);
    const result: PersistedExecutionResult = {
      attemptId,
      status,
      summary: spoken.verbatim ? clipSummary(spoken.clean, SUMMARY_LIMIT) : spoken.clean,
      ...(spoken.verbatim ? { verbatim: spoken.clean } : {}),
      speech: spoken.clean,
      emotion: spoken.emotion,
      ...(spoken.canonicalUser === undefined ? {} : { canonicalUser: spoken.canonicalUser }),
      ...(query === undefined || query === '' ? { query: task.query } : { query }),
    };
    const noticeId = meta?.noticeId?.trim();
    let recorded: RecordResultV2Outcome;
    try {
      recorded = recordResultWithConflictScope(
        ledger,
        taskId,
        attemptId,
        result,
        noticeId === undefined || noticeId === '' ? undefined : { idempotencyKey: noticeId },
      );
    } catch (err) {
      this.writeLog(`  后台    账本回调结算被拒 ${taskId}:${attemptId}：${errorText(err)}`);
      return;
    }
    if (recorded.outcome === 'deferred') {
      this.writeLog(`  后台    回调结果暂存 ${taskId}:${attemptId}（取消待决，不播报）`);
      return;
    }
    const announcement = recorded.announcement;
    const local = this.findLocalAttempt(taskId, attemptId);
    if (local !== undefined) {
      // S23.5.7：取消待确认期间的回调只交给账本；recordResult 会把它暂存为
      // deferred，本地 phase、lifecycle 与汇报都不动。
      if (local.phase.kind === 'cancelling') {
        this.writeLog(`  后台    取消待确认，回调只写入账本 ${taskId}:${attemptId}`);
        return;
      }
      if (this.advance(local, status === 'failed' ? { type: 'fail' } : { type: 'complete' })) {
        this.dropTurn(local);
        const report = local.silent
          ? undefined
          : this.toReport(
              local.taskId,
              local.source,
              local.query,
              spoken,
              local.turnNo,
              attemptId,
              announcement,
            );
        this.writeLog(
          `  后台    异步回调${status === 'failed' ? '失败' : '完成'} ${taskId}:${attemptId}${report === undefined ? '' : ` → ${preview(report.summary)}`}`,
        );
        if (status === 'failed') {
          this.emitLifecycle(
            report === undefined
              ? { type: 'failed', ...this.taskLifecycle(local), error: result.summary }
              : { type: 'failed', ...this.taskLifecycle(local), error: result.summary, report },
          );
        } else {
          this.emitLifecycle(
            report === undefined
              ? { type: 'completed', ...this.taskLifecycle(local) }
              : { type: 'completed', ...this.taskLifecycle(local), report },
          );
        }
        if (report !== undefined) this.deliver(report);
        return;
      }
    }
    if (task.silent) {
      this.writeLog(`  后台    静默回调完成 ${taskId}:${attemptId}（不播报）`);
      return;
    }
    const report = this.toReport(
      task.taskId,
      task.source,
      query === undefined || query === '' ? task.query : query,
      spoken,
      undefined,
      attemptId,
      announcement,
    );
    this.writeLog(`  后台    外部回调完成 ${taskId}:${attemptId} → ${preview(report.summary)}`);
    this.deliver(report);
  }

  /**
   * S15.5 / R2-M4：带 ledger 时的受限兼容路径。
   *
   * 只有当前进程派发、无恢复记录、未重试、且同一 child/target 在账本里只有
   * 一个 attempt 的挂起任务，才允许按显式宿主目标结算。缺目标时只审计，
   * 绝不靠文本重合度或 FIFO 从多条运行中任务里挑一条。
   */
  private ingestCompatibleLedgerAnnouncement(
    body: string,
    emotion: string | undefined,
    query: string | undefined,
    targetId: string | undefined,
    meta: AnnounceMeta | undefined,
  ): void {
    const ledger = this.ledger;
    if (ledger === undefined) return;
    if (isProgressOnlyAnnouncement(meta)) {
      this.writeLog('  后台    中间进度回调不结算任何账本尝试，仅审计');
      return;
    }
    const spoken = speakable(body, undefined, emotion);
    if (spoken.clean.trim() === '') {
      this.writeLog('  后台    外部播报为空，忽略');
      return;
    }
    const normalizedTarget = (targetId ?? '').trim();
    if (normalizedTarget === '') {
      this.writeLog('  后台    无信封回调缺少显式宿主目标，仅审计（不按文本重合或 FIFO 猜测）');
      return;
    }
    const candidates = this.handedOffTasks().filter((task) => {
      const taskAttemptId = attemptIdOf(task);
      if (taskAttemptId === undefined) return false;
      const persisted = ledger.get(task.taskId);
      const entry = persisted?.attempts.find(
        (attempt) => attempt.attemptId === taskAttemptId,
      );
      if (entry?.binding?.asyncTargetId !== normalizedTarget) return false;
      return this.isCompatibleLedgerTask(task);
    });
    const natives = this.nativeSettledForTarget(normalizedTarget);
    if (candidates.length + natives.length !== 1) {
      this.writeLog(
        `  后台    无信封回调目标 ${normalizedTarget} 对应 ${candidates.length} 条运行中与 ${natives.length} 条原生预结算，仅审计（不猜测）`,
      );
      return;
    }
    if (natives.length === 1) {
      // Phase B：原生 settled 已把 attempt 落成终态、本地相位也离开了 handed_off。
      // 只认本进程登记过、且同目标无冲突运行中尝试的唯一一条；重复通知已消费即拒绝。
      const native = natives[0];
      if (native === undefined) return;
      this.settleNativeAwaitingSpeech(native.key, native.entry, spoken, query, meta);
      return;
    }
    const target = candidates[0];
    const targetAttemptId = target === undefined ? undefined : attemptIdOf(target);
    if (target === undefined || targetAttemptId === undefined) {
      this.writeLog('  后台    无信封回调无法唯一归属，仅审计');
      return;
    }
    const persisted = ledger.get(target.taskId);
    const attempt = persisted?.attempts.find((entry) => entry.attemptId === targetAttemptId);
    if (persisted === undefined || attempt === undefined) {
      this.writeLog(`  后台    无信封回调缺少账本尝试 ${target.taskId}，仅审计`);
      return;
    }
    if (persisted.activeAttemptId !== targetAttemptId || attempt.state !== 'running') {
      this.writeLog(`  后台    无信封回调属于旧尝试 ${target.taskId}:${targetAttemptId}，仅审计`);
      return;
    }
    const resultQuery = query === undefined || query === '' ? target.query : query;
    const status = resolveEvidenceStatus(meta, normalizedTarget);
    const result: PersistedExecutionResult = {
      attemptId: targetAttemptId,
      status,
      summary: spoken.verbatim ? clipSummary(spoken.clean, SUMMARY_LIMIT) : spoken.clean,
      ...(spoken.verbatim ? { verbatim: spoken.clean } : {}),
      speech: spoken.clean,
      emotion: spoken.emotion,
      ...(spoken.canonicalUser === undefined ? {} : { canonicalUser: spoken.canonicalUser }),
      ...(resultQuery === '' ? {} : { query: resultQuery }),
    };
    const noticeId = typeof meta?.noticeId === 'string' ? meta.noticeId.trim() : '';
    let recorded: RecordResultV2Outcome;
    try {
      recorded = recordResultWithConflictScope(
        ledger,
        target.taskId,
        targetAttemptId,
        result,
        noticeId === '' ? undefined : { idempotencyKey: noticeId },
      );
    } catch (err) {
      this.writeLog(
        `  后台    无信封回调账本结算被拒 ${target.taskId}:${targetAttemptId}：${errorText(err)}`,
      );
      return;
    }
    if (recorded.outcome === 'deferred') {
      this.writeLog(
        `  后台    无信封回调结果暂存 ${target.taskId}:${targetAttemptId}（取消待决，不播报）`,
      );
      return;
    }
    if (!this.advance(target, status === 'failed' ? { type: 'fail' } : { type: 'complete' })) return;
    this.dropTurn(target);
    const report = target.silent
      ? undefined
      : this.toReport(
        target.taskId,
        target.source,
        resultQuery === '' ? target.query : resultQuery,
        spoken,
        target.turnNo,
        targetAttemptId,
        recorded.announcement,
      );
    this.writeLog(
      `  后台    无信封回调${status === 'failed' ? '失败' : '完成'} ${target.taskId}:${targetAttemptId}${report === undefined ? '' : ` → ${preview(report.summary)}`}`,
    );
    if (status === 'failed') {
      this.emitLifecycle(
        report === undefined
          ? { type: 'failed', ...this.taskLifecycle(target), error: result.summary }
          : { type: 'failed', ...this.taskLifecycle(target), error: result.summary, report },
      );
    } else {
      this.emitLifecycle(
        report === undefined
          ? { type: 'completed', ...this.taskLifecycle(target) }
          : { type: 'completed', ...this.taskLifecycle(target), report },
      );
    }
    if (report !== undefined) this.deliver(report);
  }

  /** 受限兼容路径的前置：当进程、运行中、未重试、同 child/target 唯一。 */
  private isCompatibleLedgerTask(task: TaskRecord): boolean {
    const ledger = this.ledger;
    const taskAttemptId = attemptIdOf(task);
    if (ledger === undefined || taskAttemptId === undefined) return false;
    const persisted = ledger.get(task.taskId);
    if (persisted === undefined || persisted.activeAttemptId !== taskAttemptId) return false;
    if (persisted.attempts.length !== 1) return false;
    const attempt = persisted.attempts[0];
    if (attempt === undefined || attempt.attemptId !== taskAttemptId) return false;
    if (attempt.state !== 'running' || attempt.supersededBy !== undefined) return false;
    if (attempt.binding === undefined || attempt.binding.asyncTargetId === '') return false;
    return isUniqueChildTargetInLedger(ledger, attempt);
  }

  /**
   * S7.3 / S16.3：同一自发轮的多条终局 evidences 按 targetId 确定性合批结算。
   *
   * 每个 targetId 先找唯一 running 匹配；没有 running 时再找本进程原生 settled
   * 预结算、等正文的唯一登记。running 结果逐条 `recordResult(..., { enqueue: false })`，
   * 原生条目不再写账；最后只产出一条带全部 sourceRefs 的 N:1 公告并只播报一次。
   */
  private settleLedgerEvidenceBatch(
    body: string,
    emotion: string | undefined,
    query: string | undefined,
    terminal: TerminalEvidences,
  ): void {
    const ledger = this.ledger;
    if (ledger === undefined) return;
    const spoken = speakable(body, undefined, emotion);
    if (spoken.clean.trim() === '') {
      this.writeLog('  后台    外部播报为空，忽略');
      return;
    }
    const matches: BatchMatch[] = [];
    const seenTasks = new Set<string>();
    for (const targetId of terminal.targetIds) {
      const status = terminal.statuses.get(targetId) ?? 'completed';
      const running = this.handedOffTasks().filter((task) => {
        const taskAttemptId = attemptIdOf(task);
        if (taskAttemptId === undefined) return false;
        const persisted = ledger.get(task.taskId);
        const entry = persisted?.attempts.find(
          (attempt) => attempt.attemptId === taskAttemptId,
        );
        if (entry?.binding?.asyncTargetId !== targetId) return false;
        return this.isCompatibleLedgerTask(task);
      });
      const natives = this.nativeSettledForTarget(targetId);
      if (running.length + natives.length > 1) {
        this.writeLog(
          `  后台    合批回调目标 ${targetId} 对应 ${running.length} 条运行中与 ${natives.length} 条原生预结算，仅审计（不猜测）`,
        );
        return;
      }
      if (running.length === 1) {
        const task = running[0];
        if (task === undefined) return;
        const attemptId = attemptIdOf(task);
        if (attemptId === undefined) {
          this.writeLog(`  后台    合批回调目标 ${targetId} 缺少账本尝试，仅审计`);
          return;
        }
        if (seenTasks.has(task.taskId)) {
          this.writeLog(`  后台    合批回调多个目标指向同一个任务 ${task.taskId}，仅审计`);
          return;
        }
        const persisted = ledger.get(task.taskId);
        const attempt = persisted?.attempts.find((entry) => entry.attemptId === attemptId);
        if (
          persisted === undefined
          || attempt === undefined
          || persisted.activeAttemptId !== attemptId
          || attempt.state !== 'running'
          || attempt.cancelRequested === true
          || attempt.deferredResult !== undefined
          || attempt.result !== undefined
        ) {
          this.writeLog(`  后台    合批回调目标 ${targetId} 的尝试不可结算，仅审计`);
          return;
        }
        seenTasks.add(task.taskId);
        matches.push({
          targetId,
          task,
          taskId: task.taskId,
          attemptId,
          status,
          native: false,
          queryText: task.query,
          source: task.source,
          silent: task.silent,
          ...(task.turnNo === undefined ? {} : { turnNo: task.turnNo }),
        });
        continue;
      }
      const native = natives[0];
      if (native === undefined) {
        this.writeLog(`  后台    合批回调目标 ${targetId} 没有可结算执行，仅审计（不猜测）`);
        continue;
      }
      if (seenTasks.has(native.entry.taskId)) {
        this.writeLog(
          `  后台    合批回调多个目标指向同一个任务 ${native.entry.taskId}，仅审计`,
        );
        continue;
      }
      seenTasks.add(native.entry.taskId);
      const local = this.findTaskByIdentity(native.entry.taskId, native.entry.attemptId);
      matches.push({
        targetId,
        ...(local === undefined ? {} : { task: local }),
        taskId: native.entry.taskId,
        attemptId: native.entry.attemptId,
        status: native.entry.status,
        native: true,
        nativeKey: native.key,
        queryText: local?.query ?? native.entry.query,
        source: local?.source ?? 'dsh_background',
        silent: native.entry.silent,
        ...(local?.turnNo === undefined ? {} : { turnNo: local.turnNo }),
      });
    }
    if (matches.length < 2) {
      this.writeLog('  后台    合批回调终局目标不足两条，仅审计');
      return;
    }
    const summary = spoken.verbatim
      ? clipSummary(spoken.clean, SUMMARY_LIMIT)
      : spoken.clean;
    const resultFor = (match: BatchMatch): PersistedExecutionResult => ({
      attemptId: match.attemptId,
      status: match.status,
      summary,
      ...(spoken.verbatim ? { verbatim: spoken.clean } : {}),
      speech: spoken.clean,
      emotion: spoken.emotion,
      ...(spoken.canonicalUser === undefined ? {} : { canonicalUser: spoken.canonicalUser }),
      query: query === undefined || query === '' ? match.queryText : query,
    });
    const recorded: BatchMatch[] = [];
    let partialBatch = false;
    for (const match of matches) {
      // 原生 settled 已在执行层原子落账，这一轮只等正文入 Outbox，绝不二次写。
      if (match.native) continue;
      let outcome: RecordResultV2Outcome;
      try {
        outcome = ledger.recordResult(
          match.taskId,
          match.attemptId,
          resultFor(match),
          { enqueue: false },
        );
      } catch (err) {
        this.writeLog(
          `  后台    合批回调账本结算被拒 ${match.taskId}:${match.attemptId}：${errorText(err)}`,
        );
        partialBatch = true;
        break;
      }
      if (outcome.outcome === 'deferred') {
        this.writeLog(
          `  后台    合批回调结果暂存 ${match.taskId}:${match.attemptId}（取消待决，不入队）`,
        );
        partialBatch = true;
        continue;
      }
      recorded.push(match);
    }
    const settled = matches.filter((match) =>
      !match.silent && (match.native || recorded.includes(match)));
    if (settled.length === 0) {
      for (const match of matches) {
        if (match.nativeKey !== undefined) this.nativeSettledAwaitingSpeech.delete(match.nativeKey);
      }
      this.completeBatchLocally(recorded, 'batch_all_silent', summary);
      return;
    }
    const combinedQuery = combineQueryTexts(settled.map((match) => match.queryText));
    const enqueueKey = partialBatch ? undefined : terminal.batchKey;
    let announcement: PersistedAnnouncement | undefined;
    try {
      announcement = enqueueWithConflictScope(ledger.outbox, {
        sourceRefs: settled.map((match) => ({
          taskId: match.taskId,
          attemptId: match.attemptId,
        })),
        ...(enqueueKey === undefined
          ? {}
          : { idempotencyKey: enqueueKey }),
        payload: {
          speech: spoken.clean,
          summary,
          ...(spoken.verbatim ? { verbatim: spoken.clean } : {}),
          ...(spoken.emotion === '' ? {} : { emotion: spoken.emotion }),
          ...(combinedQuery === '' ? {} : { query: combinedQuery }),
        },
      });
    } catch (err) {
      this.writeLog(`  后台    合批播报入队失败：${errorText(err)}`);
      this.completeBatchLocally(recorded, 'batch_enqueue_failed', summary);
      return;
    }
    if (announcement === undefined) return;
    // 入队成功才消费原生待播登记：失败时留给后续重试，绝不吞掉真实正文。
    for (const match of matches) {
      if (match.nativeKey !== undefined) this.nativeSettledAwaitingSpeech.delete(match.nativeKey);
    }
    const primary = settled[0];
    if (primary === undefined) return;
    const batchQuery = combinedQuery === '' ? primary.queryText : combinedQuery;
    const report = this.toReport(
      primary.taskId,
      primary.source,
      batchQuery,
      spoken,
      primary.turnNo,
      primary.attemptId,
      {
        announceId: announcement.announceId,
        sourceRefs: announcement.sourceRefs,
      },
    );
    for (const match of recorded) {
      this.finishRunningBatchMatch(
        match,
        match === primary ? batchQuery : undefined,
        match === primary ? report : undefined,
        summary,
      );
    }
    this.writeLog(
      `  后台    合批回调完成 ${settled.length} 条（含原生预结算）→ ${preview(report.summary)}`,
    );
    this.deliver(report);
  }

  /** 合批中途失败：已落账的 running 尝试只收本地终态，不另发公告/汇报。 */
  private completeBatchLocally(
    matches: readonly BatchMatch[],
    reason: string,
    summary: string,
  ): void {
    for (const match of matches) {
      this.finishRunningBatchMatch(match, undefined, undefined, summary);
    }
    if (matches.length > 0) {
      this.writeLog(`  后台    合批中止（${reason}），已结算 ${matches.length} 条仅落本地不播报`);
    }
  }

  /** 推进一条 running 合批匹配的本地相位；原生预结算条目已推进过，不走这里。 */
  private finishRunningBatchMatch(
    match: BatchMatch,
    queryOverride: string | undefined,
    report: BackgroundTaskReport | undefined,
    summary: string,
  ): void {
    const task = match.task;
    if (task === undefined) return;
    const event: BusTaskEvent = match.status === 'failed'
      ? { type: 'fail' }
      : { type: 'complete' };
    if (!this.advance(task, event)) {
      this.writeLog(`  后台    合批回调无法完成本地任务 ${match.taskId}，仅审计`);
      return;
    }
    this.dropTurn(task);
    const base = this.taskLifecycle(task);
    const scoped = queryOverride === undefined ? base : { ...base, query: queryOverride };
    if (match.status === 'failed') {
      this.emitLifecycle(
        report === undefined
          ? { type: 'failed', ...scoped, error: summary }
          : { type: 'failed', ...scoped, error: summary, report },
      );
      return;
    }
    this.emitLifecycle(
      report === undefined
        ? { type: 'completed', ...scoped }
        : { type: 'completed', ...scoped, report },
    );
  }

  private findLocalAttempt(taskId: string, attemptId: string): TaskRecord | undefined {
    for (const task of this.tasks.values()) {
      const identity = ledgerIdentityOf(task);
      if (identity === undefined) continue;
      if (identity.taskId !== taskId || identity.attemptId !== attemptId) continue;
      const state = lifecycleStateOf(task.phase);
      if (state === 'running' || state === 'unknown') return task;
    }
    return undefined;
  }

  /** 按执行身份找本地记录（含已由原生 settled 推进的终态投影）。 */
  private findTaskByIdentity(taskId: string, attemptId: string): TaskRecord | undefined {
    const direct = this.tasks.get(taskId);
    if (direct !== undefined) {
      const directIdentity = ledgerIdentityOf(direct);
      if (directIdentity !== undefined
        && directIdentity.taskId === taskId
        && directIdentity.attemptId === attemptId) {
        return direct;
      }
    }
    for (const task of this.tasks.values()) {
      const identity = ledgerIdentityOf(task);
      if (identity === undefined) continue;
      if (identity.taskId === taskId && identity.attemptId === attemptId) return task;
    }
    return undefined;
  }

  /** 按宿主目标找唯一可信的原生预结算条目。 */
  private nativeSettledForTarget(targetId: string): NativeSettledMatch[] {
    const ledger = this.ledger;
    if (ledger === undefined) return [];
    const result: NativeSettledMatch[] = [];
    for (const [key, entry] of this.nativeSettledAwaitingSpeech) {
      if (entry.targetId !== targetId) continue;
      if (!isAwaitingAttemptLive(ledger, entry)) continue;
      result.push({ key, entry });
    }
    return result;
  }

  /**
   * S16.3：Phase B 正文到达时，消费原生预结算登记并只做 Outbox 入队 + 播报。
   *
   * 这里绝不再次 `recordResult`；重复通知因登记已消费走拒绝分支。
   */
  private settleNativeAwaitingSpeech(
    key: string,
    entry: NativeSettledAwaitingSpeech,
    spoken: Spoken,
    query: string | undefined,
    meta: AnnounceMeta | undefined,
  ): boolean {
    const ledger = this.ledger;
    if (ledger === undefined) return false;
    const local = this.findTaskByIdentity(entry.taskId, entry.attemptId);
    if (entry.silent) {
      this.nativeSettledAwaitingSpeech.delete(key);
      this.writeLog(`  后台    静默原生结算 ${entry.taskId}:${entry.attemptId}（不播报）`);
      return true;
    }
    const resultQuery = query === undefined || query === '' ? entry.query : query;
    const summary = spoken.verbatim ? clipSummary(spoken.clean, SUMMARY_LIMIT) : spoken.clean;
    const payload = {
      speech: spoken.clean,
      summary,
      ...(spoken.verbatim ? { verbatim: spoken.clean } : {}),
      ...(spoken.emotion === '' ? {} : { emotion: spoken.emotion }),
      ...(resultQuery === '' ? {} : { query: resultQuery }),
    };
    const noticeId = typeof meta?.noticeId === 'string' ? meta.noticeId.trim() : '';
    let announcement: PersistedAnnouncement;
    try {
      announcement = enqueueWithConflictScope(ledger.outbox, {
        sourceRefs: [{ taskId: entry.taskId, attemptId: entry.attemptId }],
        payload,
        ...(noticeId === '' ? {} : { idempotencyKey: noticeId }),
      });
    } catch (err) {
      this.writeLog(
        `  后台    原生结算播报入队失败 ${entry.taskId}:${entry.attemptId}：${errorText(err)}`,
      );
      return false;
    }
    // 入队成功后再消费登记：瞬态写盘失败时保留待播登记，允许后续重试。
    this.nativeSettledAwaitingSpeech.delete(key);
    const report = this.toReport(
      entry.taskId,
      local?.source ?? 'dsh_background',
      resultQuery,
      spoken,
      local?.turnNo,
      entry.attemptId,
      {
        announceId: announcement.announceId,
        sourceRefs: [{ taskId: entry.taskId, attemptId: entry.attemptId }],
      },
    );
    this.writeLog(
      `  后台    原生结算正文到达 ${entry.taskId}:${entry.attemptId} → ${preview(report.summary)}`,
    );
    this.deliver(report);
    return true;
  }

  /**
   * 离线原生预结算 + 重连后正文到达：宿主 agent 已按真实 sourceRefs 写入 Outbox，
   * 总线核验条目仍在 pending 且全部 sourceRefs 指向已终态活动 attempt 后直接播报一次。
   */
  private tryDeliverPreEnqueuedAnnouncement(
    announceId: string,
    body: string,
    emotion: string | undefined,
    query: string | undefined,
  ): boolean {
    const ledger = this.ledger;
    if (ledger === undefined || this.deliveredPreEnqueued.has(announceId)) return false;
    let existing: PersistedAnnouncement | undefined;
    try {
      existing = ledger.outbox.get(announceId);
    } catch {
      return false;
    }
    if (existing === undefined || existing.status !== 'pending' || existing.sourceRefs.length === 0) {
      return false;
    }
    let primaryTask: ReturnType<BackgroundTaskLedgerV2['get']> = undefined;
    for (const ref of existing.sourceRefs) {
      const task = ledger.get(ref.taskId);
      const attempt = task?.attempts.find((entry) => entry.attemptId === ref.attemptId);
      if (
        task === undefined
        || attempt === undefined
        || task.activeAttemptId !== ref.attemptId
        || attempt.supersededBy !== undefined
        || (attempt.state !== 'completed' && attempt.state !== 'failed')
      ) {
        return false;
      }
      if (primaryTask === undefined) primaryTask = task;
    }
    const primaryRef = existing.sourceRefs[0];
    if (primaryTask === undefined || primaryRef === undefined) return false;
    const spoken = speakable(body, existing.payload.speech, emotion ?? existing.payload.emotion);
    if (spoken.clean.trim() === '') return false;
    if (this.deliveredPreEnqueued.size >= MAX_EXPIRED_ASYNC_TARGETS) {
      const oldest = this.deliveredPreEnqueued.values().next().value;
      if (oldest !== undefined) this.deliveredPreEnqueued.delete(oldest);
    }
    this.deliveredPreEnqueued.add(announceId);
    const local = this.findTaskByIdentity(primaryRef.taskId, primaryRef.attemptId);
    const resultQuery = query !== undefined && query !== ''
      ? query
      : (existing.payload.query ?? primaryTask.query);
    const report = this.toReport(
      primaryRef.taskId,
      local?.source ?? primaryTask.source,
      resultQuery,
      spoken,
      local?.turnNo,
      primaryRef.attemptId,
      {
        announceId: existing.announceId,
        sourceRefs: existing.sourceRefs,
      },
    );
    this.writeLog(
      `  后台    重连桥接已入队公告 ${existing.announceId}（${existing.sourceRefs.length} 条）→ ${preview(report.summary)}`,
    );
    this.deliver(report);
    return true;
  }

  /** 原生 settled 已由账本确认终态，本地相位按同一次事件推进。 */
  private applyPhase(task: TaskRecord, event: BusTaskEvent): boolean {
    return this.advance(task, event);
  }

  /**
   * 按目标 id 归并结算。
   *
   * 同一个可续写子代理被 `send_message` 连续唤醒时，语音侧为每卷各排了一条任务；
   * dsh 只回调一次、带回合并后的总结。这里把同目标的任务一次结清：第一条正常播报
   * （`query` 合并成 `'卷一；卷二；卷三'`），其余只发 `completed` 生命周期、
   * 不重复出声，消除幽灵 `running`。
   *
   * @returns true = 这次回调属于这个目标，调用方不要再走普通外部播报。
   */
  private settleByTarget(targetId: string, spoken: Spoken): boolean {
    const matched = this.takeHandedOffByTarget(targetId);
    if (matched.length === 0) return false;
    const running = matched.filter((task) => task.phase.kind === 'handed_off');
    const primary = running[0];
    if (primary === undefined) return true;
    const combinedQuery = combineQueries(running);
    if (!this.advance(primary, { type: 'complete' })) return true;
    this.dropTurn(primary);
    const announcement = this.enqueueLegacyAnnouncement(combinedQuery, spoken);
    const report = this.toReport(
      primary.taskId,
      primary.source,
      combinedQuery,
      spoken,
      primary.turnNo,
      attemptIdOf(primary),
      announcement,
    );
    this.writeLog(
      `  后台    异步回调完成 ${primary.taskId}（同目标 ${running.length} 条） → ${preview(report.summary)}`,
    );
    this.emitLifecycle({ type: 'completed', ...this.taskLifecycle(primary), query: combinedQuery, report });
    this.deliver(report);
    for (const sibling of running.slice(1)) {
      if (!this.advance(sibling, { type: 'complete' })) continue;
      this.dropTurn(sibling);
      this.emitLifecycle({ type: 'completed', ...this.taskLifecycle(sibling) });
    }
    return true;
  }

  /** 按创建顺序取出所有绑到同一个目标的已移交任务，并清掉它们的等待上限。 */
  private takeHandedOffByTarget(targetId: string): TaskRecord[] {
    const matched = this.handedOffTasks().filter((task) => asyncTargetOf(task) === targetId);
    for (const task of matched) this.clearAsyncTimer(task);
    return matched;
  }

  /**
   * 无 targetId 的 legacy 回调只在「未绑定目标的挂起任务恰好一条」时认领。
   *
   * 多条（或零条）一律不猜：调用方会把这条外部通知当成独立的
   * `dsh_background` 公告发出，所有挂起任务继续留在 `running`。
   */
  private takeMatchingAsyncPending(): TaskRecord | undefined {
    const candidates = this.handedOffTasks().filter(
      (task) => task.phase.kind === 'handed_off' && task.phase.asyncTargetId === null,
    );
    if (candidates.length !== 1) return undefined;
    const only = candidates[0];
    if (only === undefined) return undefined;
    this.clearAsyncTimer(only);
    return only;
  }

  /** 丢弃早到暂存并审计；只在失败、离开 running 或释放时调用。 */
  private dropPendingCallback(task: TaskRecord, reason: string): void {
    const staged = task.pendingCallback;
    if (staged === undefined) return;
    task.pendingCallback = undefined;
    this.writeLog(`  后台    早到回调丢弃 ${task.taskId}:${attemptIdOf(task) ?? '-'}（${reason}）`);
  }

  /**
   * 底层明确拒绝取消后，用账本 `rejectCancel` 已原子落盘的结果按正常结果路径
   * 汇报（S15.2 / R2-H7）。独立 announceId / sourceRefs 必须随汇报一起带出。
   */
  private settleFromPersistedResult(
    task: TaskRecord,
    result: PersistedExecutionResult,
    announcement: PersistedAnnouncement | undefined,
    reason: string,
  ): void {
    const attemptId = attemptIdOf(task) ?? result.attemptId;
    const spoken: Spoken = {
      clean: result.verbatim ?? result.speech ?? result.summary,
      emotion: result.emotion === undefined ? DEFAULT_EMOTION : asEmotion(result.emotion),
      verbatim: result.verbatim !== undefined,
      ...(result.canonicalUser === undefined ? {} : { canonicalUser: result.canonicalUser }),
    };
    this.dropPendingCallback(task, reason);
    const terminalEvent: BusTaskEvent = result.status === 'completed'
      ? { type: 'complete' }
      : { type: 'fail' };
    if (!this.advance(task, terminalEvent)) return;
    this.dropTurn(task);
    const report = task.silent
      ? undefined
      : this.toReport(
          task.taskId,
          task.source,
          result.query ?? task.query,
          spoken,
          task.turnNo,
          attemptId,
          announcement,
        );
    this.writeLog(
      `  后台    取消被拒、按结果结算 ${task.taskId}:${attemptId}（${reason}）${report === undefined ? '' : ` → ${preview(report.summary)}`}`,
    );
    if (result.status === 'completed') {
      this.emitLifecycle(
        report === undefined
          ? { type: 'completed', ...this.taskLifecycle(task) }
          : { type: 'completed', ...this.taskLifecycle(task), report },
      );
    } else {
      this.emitLifecycle(
        report === undefined
          ? { type: 'failed', ...this.taskLifecycle(task), error: result.summary }
          : { type: 'failed', ...this.taskLifecycle(task), error: result.summary, report },
      );
    }
    if (report !== undefined) this.deliver(report);
  }

  /** 正在跑的或还在排队的里面，有没有要向用户汇报的任务。 */
  hasActiveReportable(): boolean {
    for (const task of this.tasks.values()) {
      if (task.silent) continue;
      if (task.phase.kind === 'queued') return true;
      if (task.phase.kind === 'handed_off') return true;
      if (task.phase.kind === 'running_local') return true;
    }
    return false;
  }

  /**
   * 排队中 + 本进程执行槽 + 已移交等待。终态和取消待确认都不算。
   *
   * 执行槽直接由 `running_local` 相位派生：取消瞬间 phase 已经离开
   * running_local，不会把刚取消的那条再算成活跃。
   */
  activeCount(): number {
    let n = 0;
    for (const task of this.tasks.values()) {
      if (task.phase.kind === 'queued') n += 1;
      else if (task.phase.kind === 'handed_off') n += 1;
      else if (task.phase.kind === 'running_local') n += 1;
    }
    return n;
  }

  /** 已移交、正在等 dsh 回调的任务，按创建顺序。 */
  private handedOffTasks(): TaskRecord[] {
    const result: TaskRecord[] = [];
    for (const task of this.tasks.values()) {
      if (task.phase.kind === 'handed_off') result.push(task);
    }
    return result;
  }

  private hasHandedOffTasks(): boolean {
    for (const task of this.tasks.values()) {
      if (task.phase.kind === 'handed_off') return true;
    }
    return false;
  }

  private handedOffCount(): number {
    let n = 0;
    for (const task of this.tasks.values()) {
      if (task.phase.kind === 'handed_off') n += 1;
    }
    return n;
  }

  private firstHandedOff(): TaskRecord | undefined {
    for (const task of this.tasks.values()) {
      if (task.phase.kind === 'handed_off') return task;
    }
    return undefined;
  }

  /**
   * 停掉要播报的排队任务和正在跑的那条。
   *
   * `memory_silent` 默认不动：用户说「别查了」取消的是在等的答案，不是后台写记忆。
   * 传入 `includeSilent` 才把静默任务一起停掉。
   * 返回 true 当且仅当至少取消了一条要播报的任务。
   */
  cancelAll(reason = 'user_cancel', options?: { readonly includeSilent?: boolean }): boolean {
    if (this.cycle === 'disposed') return false;
    const n = this.stopTasks(reason, options?.includeSilent === true, true);
    if (n > 0) this.writeLog(`  后台    取消 ${n} 个播报任务（${reason}）`);
    return n > 0;
  }

  /**
   * 设备重连、对话轮次从 1 重新编号时调用。可重复调用。
   *
   * 已完成的 `turnNo` 若一直留在登记表里，新会话的第 1–N 轮会被当成重复任务丢掉。
   * 只清索引并推进代际：在跑的和还在排队的继续跑，不取消，也不释放总线。
   */
  resetSession(): void {
    // 轮次去重只认当前代际：清掉旧 completed 记录，unknown 只用于迟到回调的
    // 本地投影，也不再跨会话保留。在跑/排队/已移交的任务原样继续。
    // 挂账本时账本未 prune 的任务不得被会话换代从投影里删掉。
    if (this.ledger === undefined) {
      for (const task of [...this.tasks.values()]) {
        if (task.phase.kind === 'completed' || task.phase.kind === 'unknown') {
          this.tasks.delete(taskKeyOf(task));
        }
      }
    }
    this.expiredAsyncTargets.clear();
    this.pendingNativeCancelled.clear();
    this.sessionEpoch = nextEpoch(this.sessionEpoch);
  }

  /**
   * 连接断开时调用。幂等。
   *
   * 只停「还往这条连接上送汇报」。在途的 dsh 轮次不在这里 `cancelRunning`：
   * 作业可能还会自己跑完，结果留给离线补播。legacy 路径的信号仍然 abort，
   * 迟到的 resolution 不会再变成这条连接的汇报；带账本时连 abort / 取消写入
   * 都不做（dispose 不是用户取消，见 S15.3），持久状态原样留给下次启动。
   */
  dispose(): void {
    if (!this.moveCycle('disposed')) return;
    if (this.ledger === undefined) {
      // legacy 行为保持不变：本地结算 + 按需取消底层轮次（cancelRunner=false）。
      this.stopTasks('dispose', true, false);
      this.tasks.clear();
    } else {
      // S15.3 / R2-H8：带账本时 dispose 不是用户取消。不 requestCancel /
      // confirmCancelled / rejectCancel，不写结果，也不 abort 在途执行；
      // 账本里的 attempt 保持原状态（running 由下次启动收为 unknown）。
      this.abandonTasksForDispose();
    }
    this.expiredAsyncTargets.clear();
    this.nativeSettledAwaitingSpeech.clear();
    this.deliveredPreEnqueued.clear();
    this.pendingNativeCancelled.clear();
    this.writeLog('  后台    已释放');
  }

  /**
   * 释放时只清本地追踪：计时器、早到暂存与登记表都要收干净，但绝不写账。
   * 在途 attempt 的持久状态原样留在账本里，等下次启动按 epoch 收 unknown。
   */
  private abandonTasksForDispose(): void {
    for (const task of this.tasks.values()) {
      this.clearAsyncTimer(task);
      this.dropPendingCallback(task, 'dispose');
      task.controller = null;
    }
    this.tasks.clear();
  }

  private deadHandle(req: BackgroundTaskRequest): BackgroundTaskHandle {
    const silent = isSilentRequest(req);
    return {
      taskId: this.allocateId(),
      turnNo: req.turnNo,
      source: req.source,
      silent,
      deduplicated: false,
      accepted: false,
      state: () => 'cancelled',
    };
  }

  private create(req: BackgroundTaskRequest): TaskRecord {
    const silent = isSilentRequest(req);
    const created = this.ledger?.create({
      query: req.query,
      source: req.source,
      silent,
    });
    if (this.ledger !== undefined && created === undefined) {
      throw new Error('账本 create 未返回任务身份');
    }
    const identity: TaskIdentity = created === undefined
      ? { kind: 'legacy', taskId: this.allocateId() }
      : makeLedgerIdentity(created.taskId, created.attemptId);
    return {
      identity,
      taskId: identity.taskId,
      turnNo: req.turnNo,
      query: req.query,
      source: req.source,
      image: req.image,
      note: req.note,
      utterancePcm: req.utterancePcm,
      asrContext: req.asrContext,
      silent,
      epoch: this.sessionEpoch,
      phase: { kind: 'queued' },
      controller: null,
    };
  }

  private toHandle(task: TaskRecord, deduplicated: boolean): BackgroundTaskHandle {
    const identity = lifecycleIdentityFields(task.identity);
    return {
      taskId: identity.taskId,
      ...(identity.attemptId === undefined ? {} : { attemptId: identity.attemptId }),
      turnNo: task.turnNo,
      source: task.source,
      silent: task.silent,
      deduplicated,
      accepted: true,
      state: () => lifecycleStateOf(task.phase),
    };
  }

  /**
   * 当前代际里同一轮的最后一条非静默任务。
   *
   * 等价旧实现「one turn → one task」的索引：completed 仍返回（按轮去重），
   * failed/cancelled/unknown 返回 undefined（允许重新派发）。
   */
  private findLive(req: BackgroundTaskRequest): TaskRecord | undefined {
    if (isSilentRequest(req) || req.turnNo === undefined) return undefined;
    let found: TaskRecord | undefined;
    for (const task of this.tasks.values()) {
      if (!task.silent && task.turnNo === req.turnNo) found = task;
    }
    if (found === undefined || found.epoch !== this.sessionEpoch) return undefined;
    // start 失败的任务投影仍是 queued，但不可执行；不能让同轮新派发被它吞掉。
    if (found.startFailed === true) return undefined;
    const state = lifecycleStateOf(found.phase);
    if (state === 'queued' || state === 'running' || state === 'completed') return found;
    return undefined;
  }

  /**
   * 终态记录退出登记表。仍要按轮去重的正常 completed 不走这里
   * （`finishOk` 不调用），所以 completed 的 dedupe 语义不变。
   */
  private dropTurn(task: TaskRecord): void {
    if (isTerminalBusPhase(task.phase)) this.deleteTask(task);
  }

  /**
   * 按 taskId 删除投影，但只删「还是这张记录」的那条。
   *
   * v2 同一 taskId 的重试会替换登记表里的记录；旧记录上迟到的收尾绝不能
   * 顺手把新 attempt 的投影删掉。
   */
  private deleteTask(task: TaskRecord): void {
    const key = taskKeyOf(task);
    if (this.tasks.get(key) === task) this.tasks.delete(key);
  }

  /**
   * 正常完成的记录只有在「非静默且有轮次」时才需要留到下一次同轮去重；
   * 其余 completed 立即退出登记表。
   */
  private pruneCompleted(task: TaskRecord): void {
    if (task.phase.kind !== 'completed') return;
    // 挂账本时账本是唯一真相：账本未 prune 的任务，内存投影不得单方面删除。
    if (this.ledger !== undefined) return;
    if (!task.silent && task.turnNo !== undefined) return;
    this.deleteTask(task);
  }

  /** 唯一的状态迁移入口：纯函数判定，接受后才改相位并同步资源字段。 */
  private advance(task: TaskRecord, event: BusTaskEvent): boolean {
    const prior = task.phase;
    const result = transitionBusTask(prior, event);
    if (!result.accepted) return false;
    task.phase = result.phase;
    this.afterPhaseChange(task, prior);
    return true;
  }

  /**
   * 资源字段跟着相位走（S23.4）：
   * - controller 只在 running_local / cancelling{prior:running_local}；
   * - pendingCallback 只在 running_local；
   * - asyncTimer 只在 handed_off / cancelling{prior:handed_off}。
   */
  private afterPhaseChange(task: TaskRecord, prior: BusTaskPhase): void {
    const next = task.phase;
    if (prior.kind === 'running_local' && next.kind !== 'running_local') {
      this.dropPendingCallback(task, 'left_running_local');
    }
    if (!phaseHasLocalExecution(next)) task.controller = null;
    if (!phaseHasHandoff(next)) this.clearAsyncTimer(task);
  }

  private allocateId(): string {
    this.seq += 1;
    return `bg-${this.seq}`;
  }

  private queuedCount(): number {
    let n = 0;
    for (const task of this.tasks.values()) {
      // startFailed 的投影仍是 queued（与账本一致），但工人不能再取它；
      // 若把它计入，drain 的 finally 会永远重新排空。
      if (task.phase.kind === 'queued' && task.startFailed !== true) n += 1;
    }
    return n;
  }

  /** 重新读吸收态。两次检查之间的纯函数调用不会被当成「相位可能变了」。 */
  private isDisposed(): boolean {
    return this.cycle === 'disposed';
  }

  /**
   * 工人循环相位迁移。非法边（含 `disposed` 再离开）直接拒绝，调用方不得继续排空。
   */
  private moveCycle(next: 'idle' | 'scheduled' | 'draining' | 'disposed'): boolean {
    const from = this.cycle;
    if (from === 'disposed' || from === next) return false;
    const allowed = next === 'disposed'
      || (from === 'idle' && next === 'scheduled')
      || (from === 'scheduled' && next === 'draining')
      || (from === 'draining' && (next === 'idle' || next === 'scheduled'));
    if (!allowed) return false;
    this.cycle = next;
    return true;
  }

  private kick(): void {
    // 正在 `draining` 时不能改成 `scheduled`：那会让当前循环提前退出，
    // 并让下一条微任务跟还没结束的 `execute` 叠在一起。新任务留在队列里，
    // 由这一轮循环或 `finally` 接走。
    if (this.cycle !== 'idle') return;
    if (!this.moveCycle('scheduled')) return;
    this.queueDrain();
  }

  private queueDrain(): void {
    queueMicrotask(() => {
      void this.drain().catch((err: unknown) => {
        this.writeLog(`  后台    循环异常：${errorText(err)}`);
      });
    });
  }

  private async drain(): Promise<void> {
    // `dispose()` 若赶在微任务之前把 `scheduled` 收成吸收态，这里进不了 `draining`。
    if (!this.moveCycle('draining')) return;
    try {
      while (this.cycle === 'draining') {
        const task = this.takeNextQueued();
        if (task === undefined) break;
        try {
          await this.runTask(task);
        } catch (err) {
          this.writeLog(`  后台    循环异常：${errorText(err)}`);
        }
      }
    } finally {
      if (this.cycle !== 'draining') return;
      if (this.queuedCount() > 0) {
        if (this.moveCycle('scheduled')) this.queueDrain();
      } else {
        this.moveCycle('idle');
      }
    }
  }

  /** 排队顺序：先按创建顺序取要播报的，再取静默的；start 已失败的跳过。 */
  private takeNextQueued(): TaskRecord | undefined {
    let silent: TaskRecord | undefined;
    for (const task of this.tasks.values()) {
      if (task.phase.kind !== 'queued' || task.startFailed === true) continue;
      if (!task.silent) return task;
      silent ??= task;
    }
    return silent;
  }

  private async runTask(task: TaskRecord): Promise<void> {
    if (this.cycle === 'disposed' || task.phase.kind !== 'queued') return;
    const attemptId = attemptIdOf(task);
    // 账本优先：先落 `attempt.started`，再让 running 观察者/runner 看到。
    // 起跑失败时绝不执行 runner，也不把内存投影推到 failed/running —— 账本仍
    // 停在 queued，本地就保持 queued，并标记 startFailed 让工人循环跳过它。
    // 显式重试的 attempt 已由重试入口 `start` 过，这里不能重复写。
    if (this.ledger !== undefined && attemptId !== undefined && task.ledgerStarted !== true) {
      try {
        this.ledger.start(task.taskId, attemptId);
      } catch (err) {
        this.handleStartFailure(task, err);
        return;
      }
    }
    if (!this.advance(task, { type: 'start' })) return;
    const controller = new AbortController();
    task.controller = controller;
    this.emitLifecycle({ type: 'running', ...this.taskLifecycle(task) });
    try {
      const result = await this.runner.execute({
        taskId: task.taskId,
        ...(attemptId === undefined ? {} : { attemptId }),
        query: task.query,
        image: task.image,
        note: this.runnerNote(task),
        silent: task.silent,
        ...(task.utterancePcm === undefined ? {} : { utterancePcm: task.utterancePcm }),
        ...(task.asrContext === undefined ? {} : { asrContext: task.asrContext }),
        signal: controller.signal,
      });
      if (readAsyncDispatched(result)) {
        this.handoffAsync(
          task,
          readAsyncTargetId(result),
          readAsyncString(result, 'asyncChildId'),
          readAsyncString(result, 'asyncParentSessionId'),
          readAsyncString(result, 'asyncDshSessionId'),
          readAsyncKind(result),
        );
        return;
      }
      this.finishOk(task, result);
    } catch (err) {
      // 宿主侧取消不算失败：不播「刚才那个任务没跑成」。
      if (isAbortError(err)) this.finishCancelled(task, 'host_aborted');
      else this.finishErr(task, err);
    } finally {
      task.controller = null;
    }
  }

  /**
   * `ledger.start` 抛错后的收敛。
   *
   * 账本 append 失败时内存视图没有提交，活动 attempt 仍在 `queued`。此时不能
   * 单方面把投影推进为 running/failed（否则 `handle.state()` 与账本分叉），也
   * 不能发 running 生命周期或写 outbox。保持 queued 并标记 `startFailed`，
   * 工人循环不再重复取它。
   */
  private handleStartFailure(task: TaskRecord, err: unknown): void {
    const message = errorText(err);
    this.writeLog(`  后台    账本 start 失败 ${task.taskId}：${message}`);
    task.controller = null;
    task.startFailed = true;
    // start 抛错几乎只可能发生在 append 之前（appendBatch 先验证、后提交）；
    // 若账本里确实已不是 queued，按账本状态收敛，绝不伪造 running 或报告。
    let state: string | undefined;
    try {
      const persisted = this.ledger?.get(task.taskId);
      state = persisted?.attempts.find(
        (entry) => entry.attemptId === attemptIdOf(task),
      )?.state;
    } catch {
      state = undefined;
    }
    if (state === 'running') {
      try {
        this.ledger?.markUnknown(task.taskId, attemptIdOf(task) ?? '', 'start_failed_after_running');
      } catch (markErr) {
        this.writeLog(
          `  后台    start 失败后账本 unknown 写入失败 ${task.taskId}：${errorText(markErr)}`,
        );
        return;
      }
      task.startFailed = false;
      task.phase = { kind: 'unknown' };
      this.emitLifecycle({ type: 'unknown', ...this.taskLifecycle(task), reason: 'start_failed' });
      return;
    }
    // 账本若已被别的路径推进到终态/unknown，投影按账本收敛；不伪造报告。
    if (state === 'unknown') {
      task.startFailed = false;
      task.phase = { kind: 'unknown' };
    } else if (state === 'completed') {
      task.startFailed = false;
      task.phase = { kind: 'completed' };
    } else if (state === 'failed') {
      task.startFailed = false;
      task.phase = { kind: 'failed' };
    } else if (state === 'cancelled') {
      task.startFailed = false;
      task.phase = { kind: 'cancelled' };
    }
  }

  /**
   * dsh 说这一轮只是「已派出去」。保留 `running`、从活跃槽里摘掉，让 `drain()`
   * 立刻取下一件 —— 主对话零阻塞。真正的结算在 `ingestExternalAnnouncement`。
   *
   * 等待期间被取消 / 总线被释放时什么都不做：那条已经按取消处理了。
   */
  private handoffAsync(
    task: TaskRecord,
    asyncTargetId: string | undefined,
    asyncChildId?: string,
    asyncParentSessionId?: string,
    asyncDshSessionId?: string,
    asyncKind?: 'job' | 'continuable_subagent',
  ): void {
    if (this.isDisposed() || task.phase.kind !== 'running_local') {
      this.dropPendingCallback(task, 'left_running_before_handoff');
      return;
    }
    task.controller = null;
    const attemptId = attemptIdOf(task);
    const target = asyncTargetId?.trim() ?? '';
    // R5 G3：挂账本却缺少非空目标时，绝不能进入 handed_off 死等。账本先收
    // unknown，本地投影再跟着离开 running；不发 running 之外的假终态、不写 outbox。
    if (this.ledger !== undefined && attemptId !== undefined && target === '') {
      this.clearAsyncTimer(task);
      this.dropPendingCallback(task, 'missing_async_target');
      // 账本 unknown 写失败时保留 running 投影（S25），不再单方面 finishUnknown。
      if (this.tryRecordUnknown(
        task,
        attemptId,
        'missing_async_target',
        '  后台    缺少异步目标后账本 unknown 写入失败',
      )) {
        this.finishUnknown(task, 'missing_async_target');
      }
      return;
    }
    if (target !== '') {
      // 同目标被重新派单时清掉旧墓碑，避免新任务自身的真实回调在结算后被旧墓碑误杀。
      this.expiredAsyncTargets.delete(target);
    }
    // 先持久化 handoff 目标，再把异步任务交给回调路由。bind 失败时宁可不收，
    // 也不能让一个没有 durable 目标的 attempt 被迟到回调自动结算。
    let boundKind: 'job' | 'continuable_subagent' | undefined;
    if (this.ledger !== undefined && attemptId !== undefined && target !== '') {
      const kind = asyncKind
        ?? (asyncChildId !== undefined && asyncChildId === target
          ? 'continuable_subagent'
          : 'job');
      boundKind = kind;
      try {
        this.ledger.bindHandoff(task.taskId, attemptId, {
          kind,
          asyncTargetId: target,
          delegated: true,
          ...(kind === 'continuable_subagent' && asyncChildId !== undefined
            ? { childId: asyncChildId }
            : {}),
          ...(asyncParentSessionId === undefined
            ? {}
            : { parentSessionId: asyncParentSessionId }),
          // S15.6：首次派发的可续作 handoff 必须同时落父会话与本轮 dsh 主会话，
          // `canContinue` 才成立；缺一项就不能伪造。
          ...(asyncDshSessionId === undefined
            ? {}
            : { dshSessionId: asyncDshSessionId }),
        });
      } catch (err) {
        this.writeLog(`  后台    账本 handoff 写入失败 ${task.taskId}：${errorText(err)}`);
        this.dropPendingCallback(task, 'handoff_persist_failed');
        // S15.4 / R2-M3：markUnknown 成功时本地任务必须同步离开 running；
        // 失败时也绝不伪造本地 unknown 投影（S25），只留审计。
        if (this.tryRecordUnknown(
          task,
          attemptId,
          'handoff_persist_failed',
          '  后台    handoff 失败后账本 unknown 写入失败',
        )) {
          this.finishUnknown(task, 'handoff_persist_failed');
        }
        if (!this.hasRunningLocalTasks()) this.clearStagedNativeCancellationsIfIdle();
        return;
      }
    }
    const stagedCancelKey = boundKind === undefined || target === ''
      ? undefined
      : `${boundKind}\u0000${target}`;
    const stagedCancel = stagedCancelKey === undefined
      ? undefined
      : this.pendingNativeCancelled.get(stagedCancelKey);
    if (stagedCancel !== undefined && stagedCancelKey !== undefined) {
      this.pendingNativeCancelled.delete(stagedCancelKey);
      this.dropPendingCallback(task, 'staged_native_cancelled');
      if (this.advance(task, { type: 'handoff', asyncTargetId: target })) {
        this.writeLog(`  后台    重放暂存原生取消 ${target}（handoff 已落盘）`);
        this.cancelNativeExecution(stagedCancel);
      }
      if (!this.hasRunningLocalTasks()) this.clearStagedNativeCancellationsIfIdle();
      return;
    }
    // S15.1：bind 落盘后按 S6 全判据复核早到回调；匹配才 recordResult 再汇报。
    if (task.pendingCallback !== undefined && !task.silent) {
      const staged = task.pendingCallback;
      task.pendingCallback = undefined;
      this.ingestLedgerAnnouncement(
        staged.rawText,
        staged.emotion,
        staged.query,
        staged.targetId,
        staged.meta,
      );
      if (this.isDisposed() || task.phase.kind !== 'running_local') return;
    }
    // 静默记忆写入不需要等外部播报回调结算，也不得占用播报任务的回调配对槽。
    if (task.silent) {
      this.dropPendingCallback(task, 'silent_handoff');
      if (this.ledger !== undefined && attemptId !== undefined) {
        const outcome = this.recordLedgerResult(task, 'completed', {
          clean: '',
          emotion: DEFAULT_EMOTION,
          verbatim: false,
        });
        if (outcome.outcome !== 'recorded') return;
      }
      if (!this.advance(task, { type: 'complete' })) return;
      this.dropTurn(task);
      this.writeLog(`  后台    静默异步移交完成 ${task.taskId}`);
      this.emitLifecycle({ type: 'completed', ...this.taskLifecycle(task) });
      return;
    }
    // 防无限堆积：按容量淘汰最早的已移交任务。
    while (this.handedOffCount() >= this.maxAsyncPending) {
      const oldest = this.firstHandedOff();
      if (oldest === undefined) break;
      this.writeLog(
        `  后台    异步待决已满（${this.maxAsyncPending}），淘汰 ${oldest.taskId}`,
      );
      this.expireAsync(oldest);
    }
    if (this.isDisposed() || task.phase.kind !== 'running_local') {
      this.dropPendingCallback(task, 'left_running_during_handoff');
      return;
    }
    if (!this.advance(task, { type: 'handoff', asyncTargetId: target === '' ? null : target })) {
      this.dropPendingCallback(task, 'handoff_transition_rejected');
      return;
    }
    // 一次性上限，不轮询、不重试；正常回调/取消会把它清掉。
    this.armAsyncTimeout(task);
    this.writeLog(`  后台    异步移交 ${task.taskId}（等待 dsh 后台回调）`);
    if (!this.hasRunningLocalTasks()) this.clearStagedNativeCancellationsIfIdle();
  }

  private hasRunningLocalTasks(): boolean {
    for (const task of this.tasks.values()) {
      if (task.phase.kind === 'running_local') return true;
    }
    return false;
  }

  /**
   * 把等待上限挂到注入时钟上；到点只做一次结算。
   *
   * 缺省 / 0 / 非法值不挂计时器：任务一直 `running`，等真实回调。
   */
  private armAsyncTimeout(task: TaskRecord): void {
    const timeoutMs = this.asyncTimeoutMs;
    if (timeoutMs === undefined) return;
    let fired = false;
    let cancel: Cancel;
    try {
      cancel = this.clock.after(timeoutMs, () => {
        if (fired) return;
        fired = true;
        task.asyncTimer = undefined;
        this.expireAsync(task);
      });
    } catch (err) {
      this.writeLog(`  后台    异步等待计时器挂载失败：${errorText(err)}`);
      return;
    }
    // 时钟若在 after() 里同步触发，任务已经结算，不能留下取消句柄。
    if (fired) {
      try {
        cancel();
      } catch (err) {
        this.writeLog(`  后台    异步等待计时器取消失败：${errorText(err)}`);
      }
      return;
    }
    task.asyncTimer = () => {
      if (fired) return;
      fired = true;
      cancel();
    };
  }

  /** 取消一次性上限；重复调用无副作用。 */
  private clearAsyncTimer(task: TaskRecord): void {
    const cancel = task.asyncTimer;
    task.asyncTimer = undefined;
    if (cancel === undefined) return;
    try {
      cancel();
    } catch (err) {
      this.writeLog(`  后台    异步等待计时器取消失败：${errorText(err)}`);
    }
  }

  /**
   * 等待上限到期：先离开已移交相位，再按有没有账本分别收尾。
   *
   * - 带账本：账本尝试收 `unknown`，本地投影也发 `unknown` 生命周期，不发
   *   `FAILURE_SUMMARY`、不记墓碑；严格匹配的迟到回调仍可结算终态并播报。
   * - 无账本（legacy）：保持原行为，按失败结算一次。
   *
   * legacy 同目标多条任务各按自己的期限结算（各自离开 `running`、各发一次
   * `failed` 生命周期），但**目标级失败汇报只发一次**：还有同目标同伴在
   * 已移交相位等回调时，这条既不发 `FAILURE_SUMMARY`，也不把目标记进
   * 墓碑 —— 否则仍在等的同伴会被提前挡住。
   *
   * 最后一条到期时目标已无 running/pending 同伴，才记墓碑并汇报一次。
   * 迟到的 dsh 回调会在 `ingestExternalAnnouncement` 入口被丢掉，不会复活
   * 终态、二次汇报或重跑。
   */
  private expireAsync(task: TaskRecord): void {
    if (this.cycle === 'disposed' || task.phase.kind !== 'handed_off') return;
    this.clearAsyncTimer(task);
    const timeoutMs = this.asyncTimeoutMs ?? 0;
    const error = new Error(`等待 dsh 后台回调超时（${timeoutMs} ms）`);
    // 带账本：超时/断线只说明本地等待结束，账本尝试收为 unknown。对外不得
    // 发 `failed` 生命周期或 FAILURE_SUMMARY —— 持久状态是 unknown，用户不能
    // 听到「失败」这种未确认的事实。
    const ledger = this.ledger;
    const attemptId = attemptIdOf(task);
    if (ledger !== undefined && attemptId !== undefined) {
      try {
        ledger.markUnknown(task.taskId, attemptId, error.message);
      } catch (err) {
        // 账本拒绝/写失败时不能伪造 unknown 投影；但容量淘汰等移除路径
        // 必须清掉计时器与暂存，不能留下一条永远等不到回调的计时器（S15.4）。
        this.writeLog(
          `  后台    账本 unknown 写入失败 ${task.taskId}:${attemptId}：${errorText(err)}`,
        );
        this.dropPendingCallback(task, 'unknown_write_failed');
        // 等价旧实现从等待集合摘掉：本地不再把它当等待中的任务，账本原样保留。
        this.deleteTask(task);
        return;
      }
      // 不记目标墓碑：unknown 仍接受严格匹配的迟到回调，由账本结算终态。
      this.finishUnknown(task, error.message);
      return;
    }
    // 无账本的旧调用：行为保持不变（failed + 失败汇报 + 目标墓碑）。
    const target = asyncTargetOf(task);
    if (target !== undefined && this.hasRunningAsyncPeer(target, task)) {
      this.finishErr(task, error, { report: false, writeLedger: false });
      return;
    }
    this.rememberExpiredTarget(task);
    this.finishErr(task, error, { writeLedger: false });
  }

  /** 同一目标是否还有别的已移交任务在等回调。 */
  private hasRunningAsyncPeer(targetId: string, except?: TaskRecord): boolean {
    return this.handedOffTasks().some(
      (task) => task !== except && asyncTargetOf(task) === targetId,
    );
  }

  /** 目标 id 进有界墓碑；没有目标 id 的等待本来就无法和迟到回调对号。 */
  private rememberExpiredTarget(task: TaskRecord): void {
    const target = asyncTargetOf(task);
    if (target === undefined) return;
    this.expiredAsyncTargets.delete(target);
    this.expiredAsyncTargets.add(target);
    if (this.expiredAsyncTargets.size <= MAX_EXPIRED_ASYNC_TARGETS) return;
    const oldest = this.expiredAsyncTargets.values().next().value;
    if (oldest !== undefined) this.expiredAsyncTargets.delete(oldest);
  }

  /**
   * 把本次执行结果原子写进账本。返回 `failed` 表示账本拒绝/写失败：调用方
   * 不得再发 report 或播报，避免出现“用户听到了、账本却没有”的假终态。
   *
   * `recorded` 时把同一次原子提交里生成的 announcement 原样交回调用方，
   * report 的独立 `announceId` / `sourceRefs` 只能从这里取。
   */
  private recordLedgerResult(
  task: TaskRecord,
  status: 'completed' | 'failed',
  spoken?: Spoken,
  error?: string,
): LedgerWriteOutcome {
  const ledger = this.ledger;
  const attemptId = attemptIdOf(task);
  if (ledger === undefined || attemptId === undefined) {
    return { outcome: 'recorded' };
  }
  const summary = status === 'failed'
    ? FAILURE_SUMMARY
    : spoken === undefined
      ? ''
      : spoken.verbatim
        ? clipSummary(spoken.clean, SUMMARY_LIMIT)
        : spoken.clean;
  const hasSpeech = status === 'completed'
    ? spoken !== undefined && spoken.clean.trim() !== ''
    : error !== undefined && error.trim() !== '';
  const value: PersistedExecutionResult = {
    attemptId,
    status,
    summary,
    ...(status === 'completed' && spoken !== undefined && spoken.verbatim && hasSpeech
      ? { verbatim: spoken.clean }
      : {}),
    ...(status === 'completed' && hasSpeech && spoken !== undefined
      ? { speech: spoken.clean }
      : {}),
    ...(spoken === undefined ? {} : { emotion: spoken.emotion }),
    ...(spoken?.canonicalUser === undefined ? {} : { canonicalUser: spoken.canonicalUser }),
    ...(task.query === '' ? {} : { query: task.query }),
    ...(status === 'failed' && hasSpeech && error !== undefined ? { speech: error } : {}),
  };
  try {
    // 静默任务或非静默完成但没有任何可朗读正文时不能入队（静默任务不播报，
    // Outbox payload 也要求非空 speech）；结果仍要落账，显式关闭自动入队。
    const outcome = (task.silent || (status === 'completed' && !hasSpeech))
      ? ledger.recordResult(task.taskId, attemptId, value, { enqueue: false })
      : ledger.recordResult(task.taskId, attemptId, value);
    if (outcome.outcome === 'deferred') return { outcome: 'deferred' };
    return outcome.announcement === undefined
      ? { outcome: 'recorded' }
      : { outcome: 'recorded', announcement: outcome.announcement };
  } catch (err) {
    this.writeLog(`  后台    账本结果写入失败 ${task.taskId}：${errorText(err)}`);
    return { outcome: 'failed' };
  }
}

private finishOk(task: TaskRecord, result: unknown): void {
    if (task.phase.kind !== 'running_local' || this.isDisposed()) return;
    // runner 返回同步结果说明没有异步移交：早到回调不再属于这条 attempt。
    this.dropPendingCallback(task, 'runner_completed_without_handoff');
    const raw = readResult(result);
    const spoken = speakable(raw.text, raw.speech, raw.emotion);
    if (task.phase.kind !== 'running_local' || this.isDisposed()) return;
    // ADR-0005：正常结果必须在 report / 播报 / 投影之前原子落账本。
    // 取消待决时只写 deferred，调用方不得播报，任务也保持 running。
    const attemptId = attemptIdOf(task);
    const hasSpeakable = spoken.clean.trim() !== '';
    let announcement: ReportAnnouncement | undefined;
    if (this.ledger !== undefined && attemptId !== undefined) {
      const outcome = this.recordLedgerResult(task, 'completed', spoken);
      if (outcome.outcome === 'deferred') {
        this.writeLog(`  后台    结果暂存 ${task.taskId}（取消待决，不播报）`);
        return;
      }
      if (outcome.outcome === 'failed') return;
      announcement = outcome.announcement;
    } else if (!task.silent && hasSpeakable) {
      announcement = this.enqueueLegacyAnnouncement(task.query, spoken);
    }
    if (!this.advance(task, { type: 'complete' })) return;
    if (!this.hasRunningLocalTasks()) this.clearStagedNativeCancellationsIfIdle();
    this.pruneCompleted(task);
    const report = task.silent || !hasSpeakable
      ? undefined
      : this.toReport(
          task.taskId,
          task.source,
          task.query,
          spoken,
          task.turnNo,
          attemptId,
          announcement,
        );
    if (task.silent) {
      this.writeLog(`  后台    静默完成 ${task.taskId}（不播报）`);
    } else if (report === undefined) {
      this.writeLog(`  后台    完成 ${task.taskId} 但清洗后为空，不播报`);
    } else {
      this.writeLog(`  后台    完成 ${task.taskId} → ${preview(report.summary)}`);
    }
    this.emitLifecycle(
      report === undefined
        ? { type: 'completed', ...this.taskLifecycle(task) }
        : { type: 'completed', ...this.taskLifecycle(task), report },
    );
    if (report !== undefined) this.deliver(report);
  }

  /**
   * 上游因宿主侧取消收尾：记 `cancelled`、摘掉同轮索引，**不发失败汇报**。
   * 用户自己按了停止，再说「刚才那个任务没跑成」是噪音。
   */
  private finishCancelled(task: TaskRecord, reason: string): void {
    if (task.phase.kind !== 'running_local' || this.cycle === 'disposed') return;
    this.dropPendingCallback(task, `cancelled_${reason}`);
    const attemptId = attemptIdOf(task);
    if (this.ledger !== undefined && attemptId !== undefined) {
      try {
        if (!this.ledger.requestCancel(task.taskId, attemptId, reason)) {
          this.writeLog(`  后台    账本拒绝取消 ${task.taskId}（可能已有结果）`);
          return;
        }
        this.advance(task, { type: 'cancel_requested' });
        task.controller?.abort(reason);
        this.ledger.confirmCancelled(task.taskId, attemptId);
      } catch (err) {
        this.writeLog(`  后台    账本取消确认失败 ${task.taskId}：${errorText(err)}`);
        // S25：只有账本 unknown 写成功才允许本地离开 running。
        if (this.tryRecordUnknown(
          task,
          attemptId,
          'cancel_confirm_failed',
          '  后台    账本取消确认失败后 markUnknown 失败',
        )) {
          this.finishUnknown(task, 'cancel_confirm_failed');
        }
        return;
      }
    } else {
      this.advance(task, { type: 'cancel_requested' });
    }
    if (!this.advance(task, { type: 'cancel_confirmed' })) return;
    this.clearStagedNativeCancellationsIfIdle();
    this.dropTurn(task);
    this.writeLog(`  后台    取消 ${task.taskId}（${reason}）`);
    this.emitLifecycle({ type: 'cancelled', ...this.taskLifecycle(task), reason });
  }

  /**
   * 带账本的等待超时：本地投影离开 `running` 释放槽位，但只写 `unknown`
   * 生命周期，不发失败汇报、不播报。严格匹配的迟到回调会从 `unknown` 直接
   * 结算为终态并正常播报。
   */
  private finishUnknown(task: TaskRecord, reason: string): void {
    if (this.cycle === 'disposed') return;
    if (
      task.phase.kind !== 'running_local'
      && task.phase.kind !== 'handed_off'
      && task.phase.kind !== 'cancelling'
    ) {
      return;
    }
    this.dropPendingCallback(task, `unknown_${reason}`);
    this.clearAsyncTimer(task);
    if (!this.advance(task, { type: 'mark_unknown' })) return;
    this.clearStagedNativeCancellationsIfIdle();
    // unknown 不是终态，但仍要为严格匹配的迟到回调保留本地投影；有界淘汰
    // 最早的一条，账本才是 durable 事实。
    this.trimUnknownTasks();
    this.writeLog(`  后台    等待超时 ${task.taskId}：结果未知（账本 unknown，不按失败汇报）`);
    this.emitLifecycle({ type: 'unknown', ...this.taskLifecycle(task), reason });
  }

  /**
   * S25：所有 `markUnknown` 写失败位点的统一入口。
   *
   * 只有账本确实记下 unknown 时才返回 `true`；调用方**仅在此返回值下**才允许推进
   * 本地内存投影或发 `unknown` 生命周期，绝不能让内存投影跑到账本前面。
   */
  private tryRecordUnknown(
    task: TaskRecord,
    attemptId: string,
    reason: string,
    failureLogPrefix: string,
  ): boolean {
    if (this.ledger === undefined) return false;
    try {
      this.ledger.markUnknown(task.taskId, attemptId, reason);
      return true;
    } catch (markErr) {
      this.writeLog(`${failureLogPrefix} ${task.taskId}:${attemptId}：${errorText(markErr)}`);
      return false;
    }
  }

  /** unknown 本地投影只留最近 maxAsyncPending 条；挂账本时不删（账本未 prune）。 */
  private trimUnknownTasks(): void {
    if (this.ledger !== undefined) return;
    let count = 0;
    const unknown: TaskRecord[] = [];
    for (const task of this.tasks.values()) {
      if (task.phase.kind === 'unknown') {
        count += 1;
        unknown.push(task);
      }
    }
    for (let i = 0; i < count - this.maxAsyncPending; i += 1) {
      const task = unknown[i];
      if (task !== undefined) this.deleteTask(task);
    }
  }

  private finishErr(
    task: TaskRecord,
    err: unknown,
    options?: { readonly report?: boolean; readonly writeLedger?: boolean },
  ): void {
    if (this.cycle === 'disposed') return;
    if (task.phase.kind !== 'running_local' && task.phase.kind !== 'handed_off') return;
    const error = errorText(err);
    this.dropPendingCallback(task, 'runner_failed');
    const attemptId = attemptIdOf(task);
    let announcement: ReportAnnouncement | undefined;
    if (options?.writeLedger !== false && this.ledger !== undefined && attemptId !== undefined) {
      const outcome = this.recordLedgerResult(task, 'failed', undefined, error);
      if (outcome.outcome === 'deferred') {
        this.writeLog(`  后台    失败暂存 ${task.taskId}（取消待决，不播报）`);
        return;
      }
      if (outcome.outcome === 'failed') return;
      announcement = outcome.announcement;
    } else if (
      options?.report !== false
      && !task.silent
      && this.ledger === undefined
    ) {
      announcement = this.enqueueLegacyAnnouncement(task.query, {
        clean: FAILURE_SUMMARY,
        emotion: DEFAULT_EMOTION,
        verbatim: false,
      });
    }
    if (!this.advance(task, { type: 'fail' })) return;
    this.clearStagedNativeCancellationsIfIdle();
    this.dropTurn(task);
    // 同目标还有同伴时，任务照常离开 running，但目标级失败汇报留到最后一条。
    const report = task.silent || options?.report === false
      ? undefined
      : this.failureReport(task, announcement);
    if (task.silent) {
      this.writeLog(`  后台    静默失败 ${task.taskId}：${error}（不播报）`);
    } else {
      this.writeLog(`  后台    失败 ${task.taskId}：${error}`);
    }
    this.emitLifecycle(
      report === undefined
        ? { type: 'failed', ...this.taskLifecycle(task), error }
        : { type: 'failed', ...this.taskLifecycle(task), error, report },
    );
    if (report !== undefined) this.deliver(report);
  }

  private toReport(
    taskId: string,
    source: BackgroundTaskSource,
    query: string,
    spoken: Spoken,
    turnNo?: number,
    attemptId?: string,
    announcement?: ReportAnnouncement,
  ): BackgroundTaskReport {
    const summary = spoken.verbatim ? clipSummary(spoken.clean, SUMMARY_LIMIT) : spoken.clean;
    const report: BackgroundTaskReport = spoken.verbatim
      ? {
          taskId,
          source,
          query,
          summary,
          verbatim: spoken.clean,
          emotion: spoken.emotion,
        }
      : { taskId, source, query, summary, emotion: spoken.emotion };
    return this.withMeta(
      report,
      turnNo,
      spoken.canonicalUser,
      {
        ...(attemptId === undefined ? {} : { attemptId }),
        ...(announcement?.announceId === undefined
          ? {}
          : { announceId: announcement.announceId }),
        ...(announcement?.sourceRefs === undefined
          ? {}
          : { sourceRefs: announcement.sourceRefs }),
      },
    );
  }

  private failureReport(
    task: TaskRecord,
    announcement?: ReportAnnouncement,
  ): BackgroundTaskReport {
    return this.withMeta({
      taskId: task.taskId,
      source: task.source,
      query: task.query,
      summary: FAILURE_SUMMARY,
    }, task.turnNo, undefined, {
      ...(attemptIdOf(task) === undefined ? {} : { attemptId: attemptIdOf(task) }),
      ...(announcement?.announceId === undefined
        ? {}
        : { announceId: announcement.announceId }),
      ...(announcement?.sourceRefs === undefined
        ? {}
        : { sourceRefs: announcement.sourceRefs }),
    });
  }

  /**
   * 无台账（legacy / Web 非持久化）时，汇报身份由统一 Outbox 生成一条独立
   * announcement；report 的 `announceId` / `sourceRefs` 直接取它的返回值。
   */
  private enqueueLegacyAnnouncement(
    query: string,
    spoken: Spoken,
  ): ReportAnnouncement | undefined {
    if (spoken.clean.trim() === '') return undefined;
    const summary = spoken.verbatim ? clipSummary(spoken.clean, SUMMARY_LIMIT) : spoken.clean;
    try {
      const announcement = this.outbox.enqueue({
        sourceRefs: [],
        payload: {
          speech: spoken.clean,
          summary,
          ...(spoken.verbatim ? { verbatim: spoken.clean } : {}),
          ...(spoken.emotion === '' ? {} : { emotion: spoken.emotion }),
          ...(query === '' ? {} : { query }),
        },
      });
      return {
        announceId: announcement.announceId,
        sourceRefs: announcement.sourceRefs,
      };
    } catch (err) {
      this.writeLog(`  后台    播报入队失败：${errorText(err)}`);
      return undefined;
    }
  }

  /**
   * `turnNo` / `canonicalUser` / 投递身份只在有值时挂上，避免把空原意或
   * 未编号的轮次写成 `undefined`。
   */
  private withMeta(
    report: BackgroundTaskReport,
    turnNo: number | undefined,
    canonicalUser: string | undefined,
    identity?: {
      readonly attemptId?: string;
      readonly announceId?: string;
      readonly sourceRefs?: readonly AttemptRef[];
    },
  ): BackgroundTaskReport {
    const meta: {
      turnNo?: number;
      canonicalUser?: string;
      attemptId?: string;
      announceId?: string;
      sourceRefs?: readonly AttemptRef[];
    } = {};
    if (turnNo !== undefined) meta.turnNo = turnNo;
    if (canonicalUser !== undefined && canonicalUser !== '') meta.canonicalUser = canonicalUser;
    if (identity?.attemptId !== undefined) meta.attemptId = identity.attemptId;
    if (identity?.announceId !== undefined) meta.announceId = identity.announceId;
    if (identity?.sourceRefs !== undefined) meta.sourceRefs = identity.sourceRefs;
    if (
      meta.turnNo === undefined
      && meta.canonicalUser === undefined
      && meta.attemptId === undefined
      && meta.announceId === undefined
      && meta.sourceRefs === undefined
    ) {
      return report;
    }
    return { ...report, ...meta };
  }

  /**
   * 带 ledger 的首次派发必须在注记里给 child 一份可原样回报的信封。
   * taskId/attemptId 是创建后才知道的，所以只能在 runner 真正开跑时拼。
   */
  private runnerNote(task: TaskRecord): string | undefined {
    const note = task.note;
    const attemptId = attemptIdOf(task);
    // S15.5 / R2-M4：无 ledger 时缺省注记保持 `undefined`，不能变成空串。
    if (this.ledger === undefined || attemptId === undefined) return note;
    const envelope = [
      '【TASK_RESULT】',
      `taskId=${task.taskId}`,
      `attemptId=${attemptId}`,
      'childId=<本次 child 的 id>',
      'body=<完整结果，可跨多行>',
    ].join('\n');
    const instruction = [
      '完成后必须向主会话回报，并原样保留下面这个多行信封（字段名与顺序不要变，身份不要留空）：',
      envelope,
      '信封只用于路由，不是给用户念的正文。',
    ].join('\n');
    return note === undefined || note.trim() === '' ? instruction : `${note}\n\n${instruction}`;
  }

  private taskLifecycle(task: TaskRecord): {
    readonly taskId: string;
    readonly attemptId?: string;
    readonly turnNo?: number;
    readonly source: BackgroundTaskSource;
    readonly query: string;
    readonly silent: boolean;
  } {
    const identity = lifecycleIdentityFields(task.identity);
    const base = {
      taskId: identity.taskId,
      ...(identity.attemptId === undefined ? {} : { attemptId: identity.attemptId }),
      source: task.source,
      query: task.query,
      silent: task.silent,
    };
    if (task.turnNo === undefined) return base;
    return { ...base, turnNo: task.turnNo };
  }

  private emitLifecycle(event: BackgroundTaskLifecycleEvent): void {
    if (this.onLifecycle === undefined) return;
    try {
      this.onLifecycle(event);
    } catch (err) {
      this.writeLog(`  后台    生命周期回调异常：${errorText(err)}`);
    }
  }

  private deliver(report: BackgroundTaskReport): void {
    try {
      this.onReport(report);
    } catch (err) {
      this.writeLog(`  后台    汇报回调异常：${errorText(err)}`);
    }
  }

  /** @returns 这次实际取消掉的「要播报」任务数。静默任务不算。 */
  private stopTasks(reason: string, includeSilent: boolean, cancelRunner: boolean): number {
    if (this.ledger === undefined) return this.stopTasksLegacy(reason, includeSilent, cancelRunner);
    return this.stopTasksWithLedger(reason, includeSilent, cancelRunner);
  }

  /**
   * ADR-0005 取消（S15.2 / R2-H7）：
   *
   * 1. 先为所有候选逐项写 `cancel_requested`；
   * 2. 排队中与本进程 `execute` 尚未返回的：同步 abort 即宿主对该 attempt 的
   *    逐项确认，可以在 `cancelAll()` 返回前 `confirmCancelled` 并发 cancelled；
   * 3. 已移交 / unknown：先落盘取消请求，再调用
   *    `runner.cancelRunning`。同步正常返回 = 接受 → 逐项 confirm；同步抛错 =
   *    明确拒绝 → `rejectCancel`，它返回的 result/announcement 按正常结果路径汇报。
   */
  private stopTasksWithLedger(reason: string, includeSilent: boolean, cancelRunner: boolean): number {
    const ledger = this.ledger;
    if (ledger === undefined) return 0;
    const all = [...this.tasks.values()];
    const visibleQueued = all.filter((task) => task.phase.kind === 'queued' && !task.silent);
    const queuedSilent = includeSilent
      ? all.filter((task) => task.phase.kind === 'queued' && task.silent)
      : [];
    const live = all.filter((task) =>
      task.phase.kind === 'running_local' && (includeSilent || !task.silent));
    // unknown 也是账本里的活动尝试：用户明确取消时同样走 requestCancel →
    // 底层取消，不能因为本地已离开 running 就永远卡在 unknown。
    const handed = all.filter((task) =>
      (task.phase.kind === 'handed_off' || task.phase.kind === 'unknown')
      && (includeSilent || !task.silent));
    const candidates = [...visibleQueued, ...queuedSilent, ...live, ...handed];
    if (candidates.length === 0) return 0;

    const accepted = new Set<TaskRecord>();
    for (const task of candidates) {
      const identity = ledgerIdentityOf(task);
      if (identity === undefined) {
        accepted.add(task);
        continue;
      }
      try {
        if (ledger.requestCancel(task.taskId, identity.attemptId, reason) === true) {
          accepted.add(task);
        } else {
          // S23.5.1：账本拒绝取消时任务原样保留，不得再调用 rejectCancel。
          this.writeLog(`  后台    账本拒绝取消 ${task.taskId}:${identity.attemptId}`);
        }
      } catch (err) {
        this.writeLog(`  后台    账本取消请求失败 ${task.taskId}：${errorText(err)}`);
      }
    }

    let reportableCancelled = 0;
    const markCancelled = (task: TaskRecord): void => {
      this.dropTurn(task);
      this.emitLifecycle({ type: 'cancelled', ...this.taskLifecycle(task), reason });
      if (!task.silent) reportableCancelled += 1;
    };

    // 排队中：先落账本确认，再迁移本地相位并发 lifecycle（S23.5.2）。
    for (const task of [...visibleQueued, ...queuedSilent]) {
      if (!accepted.has(task) || task.phase.kind !== 'queued') continue;
      const identity = ledgerIdentityOf(task);
      if (identity !== undefined) {
        try {
          ledger.confirmCancelled(task.taskId, identity.attemptId);
        } catch (err) {
          this.writeLog(`  后台    账本取消确认失败 ${task.taskId}：${errorText(err)}`);
          continue;
        }
      }
      if (!this.advance(task, { type: 'cancel_queued' })) continue;
      markCancelled(task);
    }

    // 本进程 running：S23.5.3 要求先同步 abort（逐项确认），再写 confirm，
    // 成功后才发 cancelled lifecycle。
    let liveAborted = false;
    for (const task of live) {
      if (!accepted.has(task) || task.phase.kind !== 'running_local') continue;
      if (!this.advance(task, { type: 'cancel_requested' })) continue;
      task.controller?.abort(reason);
      const identity = ledgerIdentityOf(task);
      if (identity !== undefined) {
        try {
          ledger.confirmCancelled(task.taskId, identity.attemptId);
        } catch (err) {
          this.writeLog(`  后台    账本取消确认失败 ${task.taskId}：${errorText(err)}`);
          if (this.tryRecordUnknown(
            task,
            identity.attemptId,
            'cancel_confirm_failed',
            '  后台    确认失败后 markUnknown 失败',
          )) {
            this.finishUnknown(task, 'cancel_confirm_failed');
          }
          continue;
        }
      }
      if (!this.advance(task, { type: 'cancel_confirmed' })) continue;
      markCancelled(task);
      liveAborted = true;
    }

    // 已移交 / unknown：先写本地取消待确认相位，再问宿主。
    const handedAccepted = handed.filter((task) => accepted.has(task));
    for (const task of handedAccepted) {
      this.advance(task, { type: 'cancel_requested' });
    }
    if (handedAccepted.length > 0) {
      const hostCanCancel = typeof this.runner.cancelRunning === 'function';
      if (!hostCanCancel || !cancelRunner) {
        for (const task of handedAccepted) {
          this.rejectHostCancellation(task, 'cancel_not_supported');
        }
      } else {
        let refused = false;
        let refusal: unknown = undefined;
        try {
          this.runner.cancelRunning?.(reason);
        } catch (err) {
          refused = true;
          refusal = err;
        }
        if (!refused) {
          for (const task of handedAccepted) {
            if (task.phase.kind !== 'cancelling') continue;
            const identity = ledgerIdentityOf(task);
            if (identity !== undefined) {
              try {
                ledger.confirmCancelled(task.taskId, identity.attemptId);
              } catch (err) {
                this.writeLog(`  后台    账本取消确认失败 ${task.taskId}：${errorText(err)}`);
                if (this.tryRecordUnknown(
                  task,
                  identity.attemptId,
                  'cancel_confirm_failed',
                  '  后台    确认失败后 markUnknown 失败',
                )) {
                  this.finishUnknown(task, 'cancel_confirm_failed');
                }
                continue;
              }
            }
            this.rememberExpiredTarget(task);
            if (!this.advance(task, { type: 'cancel_confirmed' })) continue;
            markCancelled(task);
          }
        } else {
          this.writeLog(`  后台    底层明确拒绝取消：${errorText(refusal)}`);
          for (const task of handedAccepted) {
            this.rejectHostCancellation(task, 'cancel_refused_by_host');
          }
        }
      }
    }

    // S23.5.6：只有本进程 running 被取消、本批没有已移交任务时，仍在最后
    // 通知一次宿主；错误只审计，不影响任何状态。
    if (liveAborted && handedAccepted.length === 0 && cancelRunner) {
      try {
        this.runner.cancelRunning?.(reason);
      } catch (err) {
        this.writeLog(`  后台    取消底层任务失败：${errorText(err)}`);
      }
    }

    this.clearStagedNativeCancellationsIfIdle();
    return reportableCancelled;
  }

  /**
   * 已移交任务收到宿主拒绝（或宿主不支持）时收口。
   *
   * S23.5.5：rejectCancel 若带回了暂存结果，先回到取消前相位，再按正常
   * complete/fail 路径汇报；独立 announceId / sourceRefs 必须随报告一起带出。
   */
  private rejectHostCancellation(task: TaskRecord, code: string): void {
    if (task.phase.kind !== 'cancelling') return;
    const ledger = this.ledger;
    const identity = ledgerIdentityOf(task);
    if (ledger === undefined || identity === undefined) {
      this.advance(task, { type: 'cancel_rejected' });
      return;
    }
    let rejected: ReturnType<BackgroundTaskLedgerV2['rejectCancel']> | undefined;
    try {
      rejected = ledger.rejectCancel(task.taskId, identity.attemptId, code);
    } catch (err) {
      this.writeLog(`  后台    账本取消拒绝结算失败 ${task.taskId}：${errorText(err)}`);
      this.advance(task, { type: 'cancel_rejected' });
      return;
    }
    if (rejected?.result !== undefined) {
      if (!this.advance(task, { type: 'cancel_rejected' })) return;
      this.settleFromPersistedResult(task, rejected.result, rejected.announcement, code);
      return;
    }
    this.advance(task, { type: 'cancel_rejected' });
    this.writeLog(
      `  后台    底层拒绝取消且无暂存结果 ${task.taskId}:${identity.attemptId}，继续等待回调`,
    );
  }

  private stopTasksLegacy(reason: string, includeSilent: boolean, cancelRunner: boolean): number {
    const all = [...this.tasks.values()];
    let reportableCancelled = 0;

    for (const task of all) {
      if (task.phase.kind !== 'queued') continue;
      if (task.silent && !includeSilent) continue;
      if (!this.advance(task, { type: 'cancel_queued' })) continue;
      this.dropTurn(task);
      this.emitLifecycle({ type: 'cancelled', ...this.taskLifecycle(task), reason });
      if (!task.silent) reportableCancelled += 1;
    }

    let cancelledLive = false;
    for (const task of all) {
      if (task.phase.kind !== 'running_local') continue;
      if (task.silent && !includeSilent) continue;
      if (!this.advance(task, { type: 'cancel_requested' })) continue;
      task.controller?.abort(reason);
      if (!this.advance(task, { type: 'cancel_confirmed' })) continue;
      this.dropTurn(task);
      this.emitLifecycle({ type: 'cancelled', ...this.taskLifecycle(task), reason });
      if (!task.silent) reportableCancelled += 1;
      cancelledLive = true;
    }

    let cancelledPending = 0;
    for (const task of all) {
      if (task.phase.kind !== 'handed_off') continue;
      if (task.silent && !includeSilent) continue;
      if (!this.advance(task, { type: 'cancel_requested' })) continue;
      this.rememberExpiredTarget(task);
      if (!this.advance(task, { type: 'cancel_confirmed' })) continue;
      this.dropTurn(task);
      this.emitLifecycle({ type: 'cancelled', ...this.taskLifecycle(task), reason });
      cancelledPending += 1;
      if (!task.silent) reportableCancelled += 1;
    }

    // 只有真取消了底层活才叫 `cancelRunning`；空取消不打扰 dsh。
    if (!cancelledLive && cancelledPending === 0) return reportableCancelled;
    if (cancelRunner) {
      try {
        this.runner.cancelRunning?.(reason);
      } catch (err) {
        this.writeLog(`  后台    取消底层任务失败：${errorText(err)}`);
      }
    }
    this.clearStagedNativeCancellationsIfIdle();
    return reportableCancelled;
  }

  private writeLog(line: string): void {
    try {
      this.log(`${this.now()} ${line}`);
    } catch {
      // 日志自己抛错不能把工人循环带走。
    }
  }
}

/** 重试新执行分支需要的已持久化事实。`handoff` 是旧 attempt 的 descriptor 副本。 */
export interface BackgroundRetryDispatchInput {
  readonly taskId: string;
  readonly attemptId: string;
  readonly query: string;
  readonly source: BackgroundTaskSource;
  readonly silent: boolean;
  readonly handoff?: PersistedHandoffBinding;
}

export interface BackgroundTaskRetrierDeps {
  readonly ledger: BackgroundTaskLedgerV2;
  readonly inner: AgentProvider;
  readonly log?: (line: string) => void;
  readonly isDisposed?: () => boolean;
  /**
   * 续作分支在 `start` 后通知本层（Live 用它把新 attempt 投影进前台）。
   * 新执行分支不调用：派单由各自的总线/桥自己发生命周期。
   */
  readonly onRetryStarted?: (info: {
    readonly taskId: string;
    readonly attemptId: string;
    readonly source: BackgroundTaskSource;
    readonly silent: boolean;
    readonly query: string;
  }) => void;
  /** 新执行分支：把原 query 以已 start 的新 attempt 派出去。 */
  readonly dispatch: (input: BackgroundRetryDispatchInput) => Promise<BackgroundRetryOutcome>;
}

const RETRYABLE_LEDGER_STATES: ReadonlySet<string> = new Set([
  'unknown',
  'completed',
  'failed',
  'cancelled',
]);

/**
 * 显式重试的唯一状态机（ADR-0005 §8「重试」、S18）。
 *
 * 自动路径绝不调用这里。入口只做三件事：校验前置、落 `retry_started` + `start`、
 * 按旧 descriptor 选择「续作」或「原 query 新执行」。目标字段一旦写进账本就
 * 不得在同 attempt 内改绑：新宿主证据与复制的 descriptor 不一致时收为
 * `unknown`，绝不按新证据覆盖。
 */
export class BackgroundTaskRetrier {
  private readonly deps: BackgroundTaskRetrierDeps;

  constructor(deps: BackgroundTaskRetrierDeps) {
    this.deps = deps;
  }

  async retry(taskId: string, reason?: string): Promise<BackgroundRetryOutcome> {
    const ledger = this.deps.ledger;
    const rejected = (attemptId: string | undefined, why: string): BackgroundRetryOutcome => ({
      outcome: 'rejected',
      taskId,
      ...(attemptId === undefined ? {} : { attemptId }),
      reason: why,
    });
    if (this.deps.isDisposed?.() === true) return rejected(undefined, '已释放，不再派发');
    if (typeof taskId !== 'string' || taskId.trim() === '') {
      return rejected(undefined, 'taskId 为空');
    }
    let task: ReturnType<BackgroundTaskLedgerV2['get']>;
    try {
      task = ledger.get(taskId);
    } catch (error) {
      return rejected(undefined, `读取账本失败：${errorText(error)}`);
    }
    if (task === undefined) return rejected(undefined, '任务不存在');
    const current = task;
    const active = current.attempts.find((entry) => entry.attemptId === current.activeAttemptId);
    if (active === undefined) return rejected(undefined, '活动尝试不存在');
    if (active.cancelRequested === true) {
      return rejected(active.attemptId, '取消待确认，须先完成取消或拒绝取消');
    }
    if (active.supersededBy !== undefined) {
      return rejected(active.attemptId, '旧尝试已被新尝试取代');
    }
    if (!RETRYABLE_LEDGER_STATES.has(active.state)) {
      return rejected(active.attemptId, `活动尝试仍为 ${active.state}，不能重试`);
    }

    const operationReason = (reason ?? '').trim() || '用户明确重试';
    const canContinue = ledger.canContinue(taskId, active.attemptId);
    const binding = active.binding;
    const boundChildId = binding !== undefined
      && binding.kind === 'continuable_subagent'
      && typeof binding.childId === 'string'
      && binding.childId.trim() !== ''
      ? binding.childId.trim()
      : undefined;
    const continueChildId = canContinue
      ? (binding?.childId ?? '').trim()
      : boundChildId;
    // S9.1：可续作任务在写 retry / start 之前先做跨任务 Per-child Single-Flight。
    // 同一 child 还有别的活跃 attempt 时直接拒绝，账本文件必须逐字节不动。
    if (continueChildId !== undefined
      && continueChildId !== ''
      && this.isChildBusyElsewhere(taskId, continueChildId)) {
      return rejected(undefined, 'child_busy');
    }
    let fresh: AttemptRef;
    try {
      fresh = ledger.retry(taskId, operationReason);
    } catch (error) {
      return rejected(active.attemptId, `写 retry 失败：${errorText(error)}`);
    }
    try {
      ledger.start(taskId, fresh.attemptId);
    } catch (error) {
      // S28.2.1：retry 已经把 fresh 写进账本；start 失败时它仍在 queued。
      // 必须落到可重试终态，否则 fresh 永远卡住。
      return this.markUnknown(taskId, fresh.attemptId, `写 start 失败：${errorText(error)}`);
    }

    if (canContinue) {
      this.deps.onRetryStarted?.({
        taskId,
        attemptId: fresh.attemptId,
        source: current.source,
        silent: current.silent,
        query: current.query,
      });
      return await this.continueExisting(
        taskId,
        current.query,
        active,
        fresh.attemptId,
      );
    }
    let outcome: BackgroundRetryOutcome;
    try {
      // dispatch 既可能同步抛错，也可能 reject；两种都必须收为新 attempt 的
      // unknown，不能把已 start 的 attempt 永久留在 running。
      outcome = await this.deps.dispatch({
        taskId,
        attemptId: fresh.attemptId,
        query: current.query,
        source: current.source,
        silent: current.silent,
        handoff: descriptorForRetry(active),
      });
    } catch (error) {
      return this.markUnknown(taskId, fresh.attemptId, `派发重试失败：${errorText(error)}`);
    }
    if (outcome.outcome === 'dispatched') return outcome;
    // S28.2.5：dispatch 没有接受时，fresh 可能仍停在 queued/running。
    // 只有它能被读回且仍由自己持有活动槽时才收为 unknown；dispatch 已
    // 自行结算（failed/completed 等）则原样返回。读账本失败按未结算处理。
    let stillUnsettled = true;
    try {
      const persisted = ledger.get(taskId);
      const attempt = persisted?.attempts.find((entry) => entry.attemptId === fresh.attemptId);
      stillUnsettled = persisted?.activeAttemptId === fresh.attemptId
        && attempt !== undefined
        && (attempt.state === 'queued' || attempt.state === 'running');
    } catch {
      // 读账本失败按“仍未结算”处理：宁可收为 unknown，也不留 running。
    }
    if (!stillUnsettled) return outcome;
    const why = 'reason' in outcome && outcome.reason.trim() !== ''
      ? outcome.reason
      : '派发未接受，结果未知';
    return this.markUnknown(taskId, fresh.attemptId, why);
  }

  /**
   * 账本里是否还有**别的任务**的活跃 attempt 绑在同一个 child 上。
   *
   * 只认 `queued` / `running`；旧 attempt 即使在历史里也早已不是活跃执行。
   */
  private isChildBusyElsewhere(taskId: string, childId: string): boolean {
    for (const other of this.deps.ledger.list()) {
      if (other.taskId === taskId) continue;
      for (const attempt of other.attempts) {
        if (attempt.state !== 'queued' && attempt.state !== 'running') continue;
        const binding = attempt.binding;
        if (binding === undefined) continue;
        if (binding.childId === childId || binding.asyncTargetId === childId) return true;
      }
    }
    return false;
  }

  private async continueExisting(
    taskId: string,
    query: string,
    active: PersistedAttemptV2,
    newAttemptId: string,
  ): Promise<BackgroundRetryOutcome> {
    const ledger = this.deps.ledger;
    const binding = active.binding;
    // R5 G3：新 attempt 已经 start；缺索引时绝不能只返回 rejected 把它留在
    // running。先 markUnknown 收敛，再告诉调用方没派出。
    if (binding === undefined) {
      return this.markUnknown(taskId, newAttemptId, '缺少可续作的 handoff 索引');
    }
    const childId = binding.childId;
    const parentSessionId = binding.parentSessionId;
    if (childId === undefined || parentSessionId === undefined) {
      return this.markUnknown(taskId, newAttemptId, '缺少可续作的 child/parent 索引');
    }
    const continueFn = this.deps.inner.continueSubagent;
    if (typeof continueFn !== 'function') {
      return this.recordContinuationFailure(taskId, newAttemptId, '宿主不支持续作');
    }
    let result:
      | Awaited<ReturnType<NonNullable<AgentProvider['continueSubagent']>>>
      | undefined
      | null;
    try {
      result = await continueFn.call(this.deps.inner, {
        taskId,
        oldAttemptId: active.attemptId,
        newAttemptId,
        childId,
        parentSessionId,
        query,
        reason: 'user_retry',
      });
    } catch (error) {
      return this.markUnknown(taskId, newAttemptId, `续作请求未知：${errorText(error)}`);
    }
    if (result === undefined || result === null) {
      return this.markUnknown(taskId, newAttemptId, '续作宿主没有返回三态结果');
    }
    switch (result.outcome) {
      case 'accepted': {
        const target = binding.asyncTargetId;
        if (target === '') {
          return this.markUnknown(taskId, newAttemptId, '缺少旧 descriptor 的持久目标');
        }
        if (result.targetId !== undefined && result.targetId !== '' && result.targetId !== target) {
          // R2 澄清第 3 条：新宿主证据与复制的目标不一致，不得改绑。
          return this.markUnknown(taskId, newAttemptId, '续作目标与复制 descriptor 不一致');
        }
        const handoff: PersistedHandoffBinding = {
          kind: 'continuable_subagent',
          asyncTargetId: target,
          delegated: true,
          childId,
          ...(binding.childLabel === undefined ? {} : { childLabel: binding.childLabel }),
          ...(binding.childCreatedAt === undefined
            ? {}
            : { childCreatedAt: binding.childCreatedAt }),
          parentSessionId,
          ...(binding.dshSessionId === undefined ? {} : { dshSessionId: binding.dshSessionId }),
          ...(binding.toolCallId === undefined ? {} : { toolCallId: binding.toolCallId }),
        };
        try {
          ledger.bindHandoff(taskId, newAttemptId, handoff);
        } catch (error) {
          return this.markUnknown(taskId, newAttemptId, `续作 handoff 落盘失败：${errorText(error)}`);
        }
        return { outcome: 'continuing', taskId, attemptId: newAttemptId };
      }
      case 'rejected':
        return this.recordContinuationFailure(
          taskId,
          newAttemptId,
          result.reason?.trim() || '宿主未接受续作',
        );
      case 'unknown':
        return this.markUnknown(taskId, newAttemptId, result.reason?.trim() || '续作结果未知');
      default:
        // 运行期的未识别三态（宿主老版本/协议漂移）同样必须收敛。
        return this.markUnknown(taskId, newAttemptId, '续作宿主返回了未识别的结果');
    }
  }

  /**
   * 续作被明确拒绝（或宿主没有续作能力）：为新 attempt 原子写失败结果与
   * 初始投递。调用方拿到 `rejected` 后再自行决定怎么向用户解释。
   */
  private recordContinuationFailure(
    taskId: string,
    attemptId: string,
    summary: string,
  ): BackgroundRetryOutcome {
    try {
      const outcome = this.deps.ledger.recordResult(taskId, attemptId, {
        attemptId,
        status: 'failed',
        summary,
      });
      if (outcome.outcome === 'deferred') {
        return this.markUnknown(taskId, attemptId, `续作被拒但取消待决：${summary}`);
      }
    } catch (error) {
      return this.markUnknown(
        taskId,
        attemptId,
        `续作被拒但结果落账失败：${errorText(error)}`,
      );
    }
    return { outcome: 'rejected', taskId, attemptId, reason: summary };
  }

  private markUnknown(taskId: string, attemptId: string, reason: string): BackgroundRetryOutcome {
    try {
      this.deps.ledger.markUnknown(taskId, attemptId, reason);
    } catch (error) {
      this.deps.log?.(`重试 ${taskId}:${attemptId} markUnknown 失败：${errorText(error)}`);
    }
    return { outcome: 'unknown', taskId, attemptId, reason };
  }
}

/** 旧 attempt 的 continuation descriptor（`delegated` 恒为 false，尚未重新移交）。 */
function descriptorForRetry(attempt: PersistedAttemptV2): PersistedHandoffBinding | undefined {
  const binding = attempt.binding;
  if (binding === undefined) return undefined;
  return { ...binding, delegated: false };
}
