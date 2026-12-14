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
  SpeechAlreadyClaimedError,
  type AnnouncementOutbox,
  type PersistedAnnouncement,
} from './announcement-outbox.ts';
import { SystemClock, type Cancel, type Clock } from './app/clock.ts';
import {
  BACKEND_FAILURE_SPEECH,
  classifyBackendError,
} from './backend-error.ts';
import { isAttemptSpeechPending } from './background-task-ledger-v2.ts';
import type {
  BackgroundTaskLedgerV2,
  LedgerV2Event,
  PersistedAttemptV2,
  PersistedBackgroundTaskV2,
  PersistedExecutionResult,
  PersistedHandoffBinding,
  PersistentAttemptStateV2,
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
import { parseCanonicalUserTag } from './control-tags.ts';
import { asEmotion, DEFAULT_EMOTION, parseEmotion, stripLegacyAsyncMarker } from './emotion.ts';
import {
  buildBatchIdempotencyKey,
  enqueueWithConflictScope,
  findAwaitingSpeechCandidates,
  findNativeCancelledCandidates,
  hasCancelledAttemptForTarget,
  isAttemptAwaitingSpeech,
  isUniqueChildTargetForCancel,
  isUniqueChildTargetInLedger,
  recordResultWithConflictScope,
  resolveEvidenceStatus,
  settleNativeCandidateToLedger,
  type AwaitingSpeechCandidate,
} from './ledger-spontaneous-bridge.ts';
import {
  hasBareTaskEnvelopeHeader,
  parseTaskResultEnvelope,
  stripBareTaskEnvelopeForSpeech,
  type TaskResultEnvelope,
} from './task-envelope.ts';
import {
  normalizeDispatchLabel,
  type AsyncDispatchTarget,
  type HostCancelledEvent,
  type HostProgressEvent,
  type HostSettledEvent,
  type HostSettledStatus,
} from './session/types.ts';
import type { AttemptRef, TaskExecutionState } from './task-identity.ts';
import {
  describeUnboundHostEvent,
  UNBOUND_HOST_EVENT_INBOX_CAPACITY,
  UnboundHostEventInbox,
  type UnboundHostEvent,
} from './unbound-host-event-inbox.ts';
import type {
  AgentImage,
  AgentProvider,
  AnnounceMeta,
  BackgroundRetryOutcome,
  BackgroundTaskReport,
  BackgroundTaskSource,
  StructuredReportItem,
} from './providers.ts';

export { parseCanonicalUserTag };

/** 给前台的逐字稿超过这个长度时，`summary` 只留这么多码点，全文在 `verbatim`。 */
const SUMMARY_LIMIT = 160;
const DEFAULT_MAX_QUEUE = 16;
const DEFAULT_MAX_ASYNC_PENDING = 32;
/** 缓存原生进度完整正文的容量；超出时按 Map 插入顺序淘汰最早一条。 */
const NATIVE_PROGRESS_SPEECH_CAPACITY = 64;
/** 原生终局事件（`subagent.finished` / `job/settled`）落账后等待主会话自发轮正文的默认宽限（毫秒）。 */
export const DEFAULT_NATIVE_SPEECH_FALLBACK_MS = 2_500;
/** 子代理进入 `handed_off` 时的默认阶段词（S5-2）。 */
export const HANDED_OFF_PROGRESS_STAGE = '已派后台查询';
/** 后台命令 job 进入 `handed_off` 时的默认阶段词（S5-2）。 */
export const HANDED_OFF_JOB_PROGRESS_STAGE = '已派后台执行';
/** S5-2：进入 `handed_off` 的默认阶段词按宿主目标类型二选一。 */
function handoffStageFor(kind: 'job' | 'continuable_subagent'): string {
  return kind === 'job' ? HANDED_OFF_JOB_PROGRESS_STAGE : HANDED_OFF_PROGRESS_STAGE;
}
/** 外部同步调用同时最多保留的移交令牌数；超出时淘汰最早的预登记。 */
const EXTERNAL_HANDOFF_CAPACITY = 64;

const VERBATIM_TAG = /[\[【]\s*VERBATIM\s*[\]】]/;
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
/** 具体阿拉伯数字月日：`12月30日`、`4 月 16 日`、`6月13号`、`2020年8月20日`。 */
const ARABIC_CALENDAR_DATE =
  /(?:\d{2,4}\s*年\s*)?(?:1[0-2]|0?[1-9])\s*月\s*(?:3[01]|[12]\d|0?[1-9])\s*[日号]/u;
/** 完整 ISO / 斜杠日期：`2020-08-20`、`2020/08/20`（也认不补零的 `2020-8-20`）。 */
const NUMERIC_FULL_DATE = /\b\d{4}([-/])(?:0?[1-9]|1[0-2])\1(?:0?[1-9]|[12]\d|3[01])\b/u;
/** 中文数字月日：`十二月三十日`、`四月十六日`、`六月十三日`。 */
const CHINESE_CALENDAR_DATE =
  /[一二三四五六七八九十]{1,2}\s*月\s*[一二三四五六七八九十]{1,3}\s*[日号]/u;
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
  // 具体日历日期要逐字念准；纯年份、纯年月、钟点与温度不算。
  if (ARABIC_CALENDAR_DATE.test(text)) return true;
  if (NUMERIC_FULL_DATE.test(text)) return true;
  if (CHINESE_CALENDAR_DATE.test(text)) return true;
  const trimmed = text.trim();
  // 码元数 ≤ 180 时码点数只可能更少，不必把字符串展开。
  if (trimmed.length <= 180) return false;
  return [...trimmed].length > 180;
}

/** 去掉 `[VERBATIM]` / `【VERBATIM】`，其余字符原样留下。 */
export function stripVerbatimTag(text: string): string {
  return text.replace(/[\[【]\s*VERBATIM\s*[\]】]/g, '');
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
  /** 被接受的句柄必带真实账本 `attemptId`；只有死句柄没有。 */
  readonly attemptId?: string;
  readonly turnNo?: number;
  readonly source: BackgroundTaskSource;
  readonly silent: boolean;
  readonly deduplicated: boolean;
  /** `false` = 被总线拒绝（如队列已满或已释放）；缺省或 `true` = 已接受。 */
  readonly accepted?: boolean;
  state(): BackgroundTaskState;
}

/** 外部（如 `fallbackDsh` / Cascade）已异步移交后台的宿主目标证据。 */
export interface AdoptedAsyncHandoff {
  readonly taskId?: string;
  readonly attemptId?: string;
  readonly asyncTargetId?: string;
  readonly asyncChildId?: string;
  readonly asyncParentSessionId?: string;
  readonly asyncDshSessionId?: string;
  readonly asyncKind?: 'job' | 'continuable_subagent';
  /** 单轮并发派发多个异步目标时的全部目标列表。 */
  readonly asyncDispatches?: readonly AsyncDispatchTarget[];
  /** 与 `beginExternalHandoff()` 配对的令牌，确保重叠外部移交乱序完成时各自按起始序号隔离。 */
  readonly handoffToken?: number;
}

/** 外部调用以非异步或失败结束时，用于精确清理收件箱暂存条目的提示。 */
export interface ExternalHandoffDropHint {
  readonly reason?: string;
  readonly kind?: 'job' | 'continuable_subagent';
  readonly asyncTargetId?: string;
}

/** 显式重试的异步移交收养输入（attempt 已由 `BackgroundTaskRetrier` 落 `retry` + `start`）。 */
export interface AdoptedRetryHandoffInput {
  readonly taskId: string;
  readonly attemptId: string;
  readonly query: string;
  readonly source: BackgroundTaskSource;
  readonly silent: boolean;
  readonly previousHandoff?: PersistedHandoffBinding;
}

export type AdoptedRetryHandoffOutcome =
  | { readonly ok: true }
  | { readonly ok: false; readonly reason: string };

/**
 * 续作重试已 `start` 且已把复制的 handoff descriptor 落盘后，交回总线接管的输入。
 *
 * 续作不在本进程 `runner.execute` 队列里：总线只补一条 `handed_off` 投影、
 * 挂同一条一次性上限并投影初始阶段，绝不再次 create/start/bind。
 */
export interface AdoptedContinuationHandoffInput {
  readonly taskId: string;
  readonly attemptId: string;
  readonly query: string;
  readonly source: BackgroundTaskSource;
  readonly silent: boolean;
  readonly handoff: PersistedHandoffBinding;
}

/** 把多行任务结果信封要求并入给 dsh 的注记（Bus 与 Cascade 共用同一口径）。 */
export function formatTaskResultEnvelopeNote(
  ref: AttemptRef,
  note: string | undefined,
): string {
  const instruction = [
    '完成后必须向主会话回报，并原样保留下面这个多行信封（字段名与顺序不要变，身份不要留空）：',
    '【TASK_RESULT】',
    `taskId=${ref.taskId}`,
    `attemptId=${ref.attemptId}`,
    'childId=<本次 child 的 id>',
    'body=<完整结果，可跨多行>',
    '信封只用于路由，不是给用户念的正文。',
  ].join('\n');
  return note === undefined || note.trim() === '' ? instruction : `${note}\n\n${instruction}`;
}

export type CancelTaskStatus =
  | 'cancelled'
  | 'already_completed'
  | 'already_failed'
  | 'already_cancelled'
  | 'not_found'
  | 'rejected';

export interface CancelTaskResult {
  readonly taskId: string;
  readonly attemptId?: string;
  readonly query?: string;
  readonly status: CancelTaskStatus;
  readonly phase?: BusTaskPhase['kind'];
  readonly reason?: string;
}

export interface BackgroundCancelTarget {
  readonly taskId: string;
  readonly attemptId?: string;
  readonly phase: 'running_local' | 'handed_off' | 'unknown';
  readonly asyncTargetId?: string;
  readonly asyncChildId?: string;
  readonly asyncKind?: 'job' | 'continuable_subagent';
}

export interface BackgroundTaskRunner {
  /**
   * 跑一条任务。`signal` abort 或 `cancelRunning` 之后这个 Promise 必须 settle，
   * 总线要等它结束才取下一条；settle 时任务若已不是 running，结果会被丢掉。
   */
  execute(req: {
    readonly taskId: string;
    /** 执行尝试身份；已接受的派发必带。 */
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
    /** 单轮并发派发多个异步目标时的全部目标列表。 */
    readonly asyncDispatches?: readonly AsyncDispatchTarget[];
  }>;
  /** 显式取消正在运行的底层 dsh 轮次/后台任务；带 `target` 时只停该条目标不误杀兄弟任务。 */
  cancelRunning?(reason: string, target?: BackgroundCancelTarget): void;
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
      readonly type: 'label_refined';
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

/** 非终局后台任务阶段进度事件（绝不写账、绝不推进终态）。 */
export interface BackgroundTaskProgressEvent {
  readonly taskId: string;
  readonly attemptId?: string;
  readonly stage: string;
  readonly toolName?: string;
}

export interface BackgroundTaskBusOptions {
  readonly runner: BackgroundTaskRunner;
  readonly onReport: (report: BackgroundTaskReport) => void;
  /**
   * ADR-0006 持久账本端口（Schema v2，唯一持久化真相）。必填：
   * 总线不再有「无账本」双路径，内存账本与持久账本语义完全一致。
   */
  readonly ledger: BackgroundTaskLedgerV2;
  /** 统一播报 Outbox（可选；缺省使用 `ledger.outbox`）。 */
  readonly outbox?: AnnouncementOutbox;
  /** 状态迁移通知。抛错只记日志，不影响入队、执行和播报。 */
  readonly onLifecycle?: (event: BackgroundTaskLifecycleEvent) => void;
  /** 非终局阶段进度通知。抛错只记日志，绝不改账本或推进任务相位。 */
  readonly onProgress?: (event: BackgroundTaskProgressEvent) => void;
  /**
   * 等待上限使用的时钟。缺省 `SystemClock`；测试可注入手工时钟，
   * 让 `asyncTimeoutMs` 完全由推进时钟触发。
   */
  readonly clock?: Clock;
  readonly now?: () => number;
  readonly log?: (line: string) => void;
  /**
   * 已由宿主目标推导为异步移交后，等 dsh 回调的上限（毫秒）。缺省**不设上限**。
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
  /**
   * 原生终局事件（`subagent.finished` / `job/settled`）落账后等待主会话自发轮正文的宽限（毫秒）。
   * 缺省 `DEFAULT_NATIVE_SPEECH_FALLBACK_MS`（2500 ms）；传 `<= 0` 或非有限值时显式关闭定时回退。
   */
  readonly nativeSpeechFallbackMs?: number;
}

interface TaskRecord {
  /** 账本执行身份（taskId + attemptId），两项都必填。 */
  readonly identity: TaskIdentity;
  /** 恒等于 `identity.taskId`，保留给日志和按轮查询。 */
  readonly taskId: string;
  readonly turnNo?: number;
  /** 创建时的 `sessionEpoch`。上一代的轮次不能挡住重连后的同号轮。 */
  readonly epoch: Epoch;
  query: string;
  /** S3-4/S3-6：主任务已在扇出时被宿主标签精化；后续结算不得被旧回调 query 覆盖。 */
  queryRefined?: boolean;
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
   * 本条任务开跑时收件箱的入箱序号下界。排队期间别的轮次留下的目标事件
   * （`settled` / `cancelled` / 无信封公告）不能被后启动的任务吞掉。
   */
  startedUnboundSeq: number;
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
  /** 等待 dsh 回调的一次性上限；只在 handed_off 或取消待确认时保留。 */
  asyncTimer?: Cancel;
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
 * 所以 taskId 就是唯一键。
 */
function taskKeyOf(task: TaskRecord): string {
  return task.taskId;
}

/** 本层使用的执行身份：v2 账本只有 taskId + attemptId，两项都必填。 */
interface TaskIdentity {
  readonly taskId: string;
  readonly attemptId: string;
}

/** 当前任务的执行尝试身份（恒为非空字符串）。 */
function attemptIdOf(task: TaskRecord): string {
  return task.identity.attemptId;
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
function makeLedgerIdentity(taskId: string, attemptId: string): TaskIdentity {
  if (taskId === '' || attemptId === '') {
    throw new Error(`非法账本身份 ${taskId}:${attemptId}`);
  }
  return { taskId, attemptId };
}

function lifecycleIdentityFields(identity: TaskIdentity): {
  readonly taskId: string;
  readonly attemptId: string;
} {
  return { taskId: identity.taskId, attemptId: identity.attemptId };
}

function errorText(err: unknown): string {
  if (err instanceof Error) return err.message;
  try {
    return String(err);
  } catch {
    return '[unprintable error]';
  }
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

/** 已终态时对应的精确取消结果；非终态返回 `undefined`。 */
function alreadyCancelledStatus(
  state: BusTaskPhase['kind'] | PersistentAttemptStateV2 | undefined,
): CancelTaskStatus | undefined {
  switch (state) {
    case 'completed': return 'already_completed';
    case 'failed': return 'already_failed';
    case 'cancelled': return 'already_cancelled';
    default: return undefined;
  }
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
  /** running 匹配时仍有本地记录；原生 Phase A 预结算只落账本。 */
  readonly task?: TaskRecord;
  readonly taskId: string;
  readonly attemptId: string;
  readonly status: HostSettledStatus;
  readonly native: boolean;
  readonly queryText: string;
  readonly source: BackgroundTaskSource;
  readonly silent: boolean;
  readonly turnNo?: number;
}

/**
 * U4-S3：结构化条目按命中目标归组后的待播事实。
 *
 * `matches` 是该组独占的非静默目标；`facts` 保留引用同一目标的多条独立正文
 * （`seq` 为首次出现顺序），入队时按序用 `\n` 拼接，绝不丢后到的事实。
 */
interface StructuredSpeechGroup {
  readonly matches: BatchMatch[];
  readonly facts: { readonly seq: number; readonly speech: string }[];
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

/** 整组异步目标只做形状读取；逐项合法性由 {@link normalizeAsyncDispatchTargets} 复核。 */
function readAsyncDispatches(result: unknown): readonly AsyncDispatchTarget[] | undefined {
  if (typeof result !== 'object' || result === null) return undefined;
  const value = (result as { asyncDispatches?: unknown }).asyncDispatches;
  return Array.isArray(value) ? value as readonly AsyncDispatchTarget[] : undefined;
}

/**
 * S8.2b：宿主已观察到异步目标，即便本轮没有 `asyncDispatched: true` 标记。
 * 有目标就必须走 handoff，绝不能把已创建的子代理/后台作业当成同步完成句丢掉。
 */
function hasObservedAsyncTargets(result: unknown): boolean {
  return (readAsyncDispatches(result)?.length ?? 0) > 0
    || (readAsyncTargetId(result) ?? '') !== '';
}

/**
 * 一次异步移交归一成按首次出现顺序去重的目标数组。
 *
 * 优先采用宿主给出的 `asyncDispatches`（每条都要有非空 `targetId` 与合法 `kind`；
 * 可续作目标的 `childId` 缺省回退到 target）。只有列表缺失或没有任何有效项时，
 * 才回退调用方按旧单目标字段构造的 `fallback`，保证单目标行为一字不变。
 */
function normalizeAsyncDispatchTargets(
  dispatches: readonly AsyncDispatchTarget[] | undefined,
  fallback: AsyncDispatchTarget | undefined,
  fallbackParentSessionId?: string,
): readonly AsyncDispatchTarget[] {
  const targets: AsyncDispatchTarget[] = [];
  const seen = new Set<string>();
  for (const raw of dispatches ?? []) {
    const item = raw as unknown;
    if (item === null || typeof item !== 'object') continue;
    const record = item as Record<string, unknown>;
    const rawTargetId = record['targetId'];
    const targetId = typeof rawTargetId === 'string' ? rawTargetId.trim() : '';
    if (targetId === '' || seen.has(targetId)) continue;
    // 单目标兼容：整组列表里缺的辅助字段可以沿用旧单目标证据。
    const rawKind = record['kind'];
    const kind = rawKind ?? fallback?.kind;
    if (kind !== 'job' && kind !== 'continuable_subagent') continue;
    const rawChildId = record['childId'];
    const rawChild = typeof rawChildId === 'string' ? rawChildId.trim() : '';
    const childId = rawChild === ''
      && kind === 'continuable_subagent'
      && fallback?.kind === 'continuable_subagent'
      ? (fallback?.childId ?? '')
      : rawChild;
    const rawParentSessionId = record['parentSessionId'];
    const ownParentSessionId = typeof rawParentSessionId === 'string'
      ? rawParentSessionId.trim()
      : '';
    const parentSessionId = ownParentSessionId
      || (fallback?.parentSessionId ?? '')
      || (fallbackParentSessionId ?? '');
    const label = normalizeDispatchLabel(record['label']);
    seen.add(targetId);
    targets.push({
      targetId,
      kind,
      ...(kind === 'continuable_subagent'
        ? { childId: childId === '' ? targetId : childId }
        : {}),
      ...(parentSessionId === '' ? {} : { parentSessionId }),
      ...(label === undefined ? {} : { label }),
    });
  }
  if (targets.length > 0) return targets;
  if (fallback === undefined || fallback.targetId.trim() === '') return [];
  const label = normalizeDispatchLabel(fallback.label);
  const { label: _rawLabel, ...rest } = fallback;
  return [label === undefined ? rest : { ...rest, label }];
}

/** 合批播报时，查询按派发顺序去重后用 `；` 连起来。 */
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
function speakable(
  text: string,
  speech: string | undefined,
  emotionHint: string | undefined,
  log?: (line: string) => void,
): Spoken {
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
  const stripped = stripLegacyAsyncMarker(body);
  if (stripped.stripped) log?.('  后台    ⚠ legacy_async_marker_stripped where=bus.speakable');
  const clean = cleanForSpeech(stripped.text);
  if (canonicalUser === undefined) return { clean, emotion, verbatim };
  return { clean, emotion, verbatim, canonicalUser };
}

/**
 * U4-S3：单目标自发轮取命中该目标的结构化正文。
 *
 * 只认宿主已校验的 `reportItems[].targetIds`；无命中、空白目标或无结构化条目时
 * 返回 `undefined`，调用方必须 100% 沿用原 `body`。同目标多条命中去空白后按
 * 首次出现顺序换行拼接，绝不让无源条目的自由文本冒充该目标结论。
 */
function structuredSpeechForTarget(
  meta: AnnounceMeta | undefined,
  targetId: string | undefined,
): string | undefined {
  const target = (targetId ?? '').trim();
  const items = meta?.reportItems;
  if (target === '' || items === undefined || items.length === 0) return undefined;
  const matched: string[] = [];
  for (const candidate of items) {
    const item = candidate as unknown;
    if (item === null || typeof item !== 'object') continue;
    const entry = item as StructuredReportItem;
    const targetIds = entry.targetIds;
    if (!Array.isArray(targetIds)
      || !targetIds.some((id) => typeof id === 'string' && id.trim() === target)) {
      continue;
    }
    const speech = typeof entry.speech === 'string' ? entry.speech.trim() : '';
    if (speech !== '') matched.push(speech);
  }
  if (matched.length === 0) return undefined;
  return matched.join('\n');
}

export class BackgroundTaskBus {
  private readonly runner: BackgroundTaskRunner;
  private readonly onReport: (report: BackgroundTaskReport) => void;
  private readonly ledger: BackgroundTaskLedgerV2;
  private readonly unsubscribeLedger: () => void;
  private readonly outboxImpl: AnnouncementOutbox;
  private readonly onLifecycle: ((event: BackgroundTaskLifecycleEvent) => void) | undefined;
  private readonly onProgress: ((event: BackgroundTaskProgressEvent) => void) | undefined;
  private readonly clock: Clock;
  private readonly now: () => number;
  private readonly log: (line: string) => void;
  private readonly maxQueue: number;
  /** 未决异步移交任务上限；超出时淘汰最早的一条。 */
  private readonly maxAsyncPending: number;
  /** 只有显式有限正值才挂计时器；`undefined` = 不设硬上限。 */
  private readonly asyncTimeoutMs: number | undefined;
  /** 原生终局落账后等待自发轮正文的宽限；`undefined` = 关闭定时回退。 */
  private readonly nativeSpeechFallbackMs: number | undefined;
  /** 原生终局等待期间缓存的完整（未截断）进度正文，键 `${taskId}:${attemptId}`。 */
  private readonly nativeProgressSpeech = new Map<string, Spoken>();
  /** 每个执行身份至多一条一次性原生终局回退计时器。 */
  private readonly nativeSpeechFallbackTimers = new Map<string, Cancel>();
  /**
   * 合批硬闸拒绝后的整批兜底计时器（C11-02）：每批至多一条，到期或全部 refs
   * 结算时摘除，`dispose()` 一并取消。
   */
  private readonly batchSpeechFallbackTimers = new Map<number, {
    readonly refs: readonly AttemptRef[];
    readonly cancel: Cancel;
  }>();
  private nextBatchSpeechFallbackId = 1;
  /**
   * 统一未绑定宿主事件收件箱：早于 `bindHandoff` 落盘到达的 `settled` /
   * `cancelled` / 无信封公告先收在这里，绑定成功后按到达顺序重放。
   */
  private readonly unboundInbox: UnboundHostEventInbox;
  /**
   * 外部（`fallbackDsh` / Cascade）在途同步调用令牌 → 起始收件箱序号与预分配身份表。
   *
   * 重叠轮次可能乱序完成，不能用 LIFO 栈：每次 `beginExternalHandoff()` 发放独立令牌，
   * 仅认同自己开始之后入箱的目标事件，乱序结束时精确摘除自身。Cascade 会在发起
   * `inner.reply()` 前把本轮 `(taskId, attemptId)` 预登记进来，早到的 envelope 回调
   * 才有身份可暂存；容量上限淘汰最早的令牌时连带清掉它的暂存事件。
   */
  private readonly externalHandoffs = new Map<number, {
    readonly seq: number;
    readonly preassigned?: AttemptRef;
  }>();
  private nextExternalHandoffToken = 1;
  /** 当前正在重放的单条事件：只阻止本条事件重新入箱，不误伤重放回调里同步发起的新轮次。 */
  private replayingEvent: UnboundHostEvent | null = null;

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
   * 单轮多目标扇出的内存索引：`${父 taskId}:${父 attemptId}` → 兄弟 targetId →
   * 兄弟 `(taskId, attemptId)`。
   *
   * 父任务按最早策略被 `expireAsync` 淘汰时**不得**连带清掉仍在跑的兄弟映射：
   * 早到的兄弟信封仍带父身份，只能靠这张表确定性换路由，绝不按 FIFO 猜。
   */
  private readonly fanoutSiblings = new Map<string, Map<string, AttemptRef>>();
  /**
   * 正在同步创建扇出兄弟的父任务执行身份。
   *
   * `bindHandoff` 落盘会同步触发账本监听；从父绑定完成到全部兄弟 `bindHandoff`
   * 完成之间的回调不能按「父目标不匹配」提前拒收，必须先按目标暂存，等创建
   * 结束后的统一 drain + replay 确定性结算。
   */
  private readonly pendingFanoutParents = new Set<string>();
  /** 当前是否正在重放未绑定事件：重放中的合批公告不得再次入箱。 */
  private replayingUnbound = false;
  /** 每次 `resetSession()` 加一。去重只认当前这一代。 */
  private sessionEpoch: Epoch = asEpoch(0);

  constructor(options: BackgroundTaskBusOptions) {
    this.runner = options.runner;
    this.onReport = options.onReport;
    this.onLifecycle = options.onLifecycle;
    this.onProgress = options.onProgress;
    this.ledger = options.ledger;
    // 投递域与执行域共用同一条 WAL：显式 outbox 必须就是账本那一条，
    // 否则总线会向一个账本不认识的 Outbox 写公告，重放/去重直接脑裂。
    if (options.outbox !== undefined && options.outbox !== options.ledger.outbox) {
      throw new Error('BackgroundTaskBus outbox must match ledger.outbox');
    }
    this.outboxImpl = options.ledger.outbox;
    this.clock = options.clock ?? new SystemClock();
    this.now = options.now ?? (() => Date.now());
    this.log = options.log ?? (() => {});
    this.unboundInbox = new UnboundHostEventInbox({
      capacity: UNBOUND_HOST_EVENT_INBOX_CAPACITY,
      onEvict: (event) => {
        this.writeLog(
          `  后台    未绑定事件容量淘汰 ${describeUnboundHostEvent(event)}，仅审计`,
        );
      },
      onDrop: (event, reason) => {
        this.writeLog(
          `  后台    未绑定事件丢弃 ${describeUnboundHostEvent(event)}（${reason}）`,
        );
      },
      onDuplicate: (event) => {
        this.writeLog(
          `  后台    未绑定事件重复 ${describeUnboundHostEvent(event)}，仅审计`,
        );
      },
    });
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
    const requestedNativeFallback = options.nativeSpeechFallbackMs;
    this.nativeSpeechFallbackMs = requestedNativeFallback === undefined
      ? DEFAULT_NATIVE_SPEECH_FALLBACK_MS
      : Number.isFinite(requestedNativeFallback) && requestedNativeFallback > 0
        ? Math.floor(requestedNativeFallback)
        : undefined;
    this.unsubscribeLedger = this.ledger.subscribe((events) => {
      this.onLedgerEvents(events);
    });
  }

  /** 统一播报结算汇点；与账本共用同一个实例。 */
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
    let identity: TaskIdentity;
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
      startedUnboundSeq: this.unboundInbox.currentSeq(),
    };
    this.tasks.set(taskKeyOf(task), task);
    this.writeLog(`  后台    重试派发 ${task.taskId}:${identity.attemptId} ${task.source}`);
    this.emitLifecycle({ type: 'queued', ...this.taskLifecycle(task) });
    this.kick();
    return this.toHandle(task, false);
  }

  /** 活跃子代理非终局阶段进度上报：仅转发到 `onProgress`，绝不写账或结算。 */
  reportNativeProgress(event: HostProgressEvent): boolean {
    if (this.cycle === 'disposed') return false;
    const targetId = typeof event.targetId === 'string' ? event.targetId.trim() : '';
    const stage = typeof event.stage === 'string' ? event.stage.trim() : '';
    if (targetId === '' || stage === '') return false;
    const resolved = this.resolveNativeProgressTarget(targetId);
    if (resolved === undefined) return false;
    const toolName = typeof event.toolName === 'string' ? event.toolName.trim() : '';
    this.emitNativeProgress(resolved, stage, toolName === '' ? undefined : toolName);
    return true;
  }

  /**
   * 按宿主 `targetId` 在本地投影与账本里唯一命中的活跃非终态 attempt。
   *
   * 本地投影与账本可能同时命中同一任务，只允许一个候选；任何一条别的任务
   * 也能命中同一个 target 时都算歧义，绝不猜。
   */
  private resolveNativeProgressTarget(targetId: string): AttemptRef | undefined {
    const matches = new Map<string, string>();
    for (const task of this.tasks.values()) {
      if (task.phase.kind !== 'handed_off') continue;
      if (task.phase.asyncTargetId !== targetId) continue;
      matches.set(task.taskId, attemptIdOf(task));
    }
    const ledger = this.ledger;
    let persisted: ReturnType<BackgroundTaskLedgerV2['list']> = [];
    try {
      persisted = ledger.list();
    } catch (err) {
      this.writeLog(`  后台    进度匹配读取账本失败 ${targetId}：${errorText(err)}`);
      return undefined;
    }
    for (const task of persisted) {
      const attempt = task.attempts.find((entry) => entry.attemptId === task.activeAttemptId);
      if (attempt === undefined) continue;
      if (attempt.state !== 'running' || attempt.supersededBy !== undefined) continue;
      const binding = attempt.binding;
      if (binding === undefined) continue;
      if (binding.asyncTargetId !== targetId && binding.childId !== targetId) continue;
      if (!matches.has(task.taskId)) matches.set(task.taskId, attempt.attemptId);
    }
    if (matches.size !== 1) return undefined;
    let taskId = '';
    let attemptId = '';
    for (const [id, attempt] of matches) {
      taskId = id;
      attemptId = attempt;
    }
    if (taskId === '' || attemptId === '') return undefined;
    return { taskId, attemptId };
  }

  private emitNativeProgress(
    ref: AttemptRef,
    stage: string,
    toolName: string | undefined,
  ): void {
    try {
      this.onProgress?.({
        taskId: ref.taskId,
        attemptId: ref.attemptId,
        stage,
        ...(toolName === undefined ? {} : { toolName }),
      });
    } catch (err) {
      this.writeLog(`  后台    进度回调异常 ${ref.taskId}：${errorText(err)}`);
    }
  }

  /**
   * S5-2：非静默任务刚进入 `handed_off` 时立即投影一次默认阶段词。
   *
   * 只在任务确实还停在 `handed_off` 时发射；静默任务绝不发。后续宿主
   * `reportNativeProgress` 与 `agent-message` 中间进度会照常覆盖这一阶段词。
   */
  private emitHandoffProgress(task: TaskRecord, kind: 'job' | 'continuable_subagent'): void {
    if (task.silent) return;
    if (task.phase.kind !== 'handed_off') return;
    this.emitNativeProgress(task.identity, handoffStageFor(kind), undefined);
  }

  /** 显式 `meta.taskId` 指向的活跃非终态 attempt；本地投影优先，其次读账本。 */
  private resolveActiveNativeAttempt(taskId: string): AttemptRef | undefined {
    const local = this.tasks.get(taskId);
    if (local !== undefined && !isTerminalBusPhase(local.phase)) {
      return { taskId, attemptId: attemptIdOf(local) };
    }
    try {
      const persisted = this.ledger.get(taskId);
      const active = persisted === undefined
        ? undefined
        : persisted.attempts.find((entry) => entry.attemptId === persisted.activeAttemptId);
      if (
        active !== undefined
        && active.supersededBy === undefined
        && active.state !== 'completed'
        && active.state !== 'failed'
        && active.state !== 'cancelled'
      ) {
        return { taskId, attemptId: active.attemptId };
      }
    } catch (err) {
      this.writeLog(`  后台    中间进度读取任务 ${taskId} 失败：${errorText(err)}`);
    }
    return undefined;
  }

  /**
   * 宿主原生终局事件（`job/settled` / `subagent.finished`）到达时即时落执行终态
   * （`enqueue: false`）；Phase B 自发轮正文到达时由共享账本直接推导待播候选。
   */
  settleNativeExecution(event: HostSettledEvent): boolean {
    if (this.cycle === 'disposed') return false;
    const ledger = this.ledger;
    const targetId = typeof event.targetId === 'string' ? event.targetId.trim() : '';
    if (targetId === '') return false;
    const outcome = settleNativeCandidateToLedger(ledger, event, {
      filterCandidate: (candidate) => {
        const local = this.findTaskByIdentity(candidate.task.taskId, candidate.attemptId);
        if (local !== undefined) {
          return local.phase.kind === 'handed_off' || local.phase.kind === 'cancelling';
        }
        // 续作重试不在本地任务表里，但仍属本进程账本的活跃 delegated 尝试。
        return candidate.task.attempts.length > 1;
      },
      // S3-6：主任务已被 `label_refined` 更新时，原生结算写账本优先用本地新查询（离线/重试回退 binding.refinedQuery）。
      queryForCandidate: (candidate) =>
        this.findTaskByIdentity(candidate.task.taskId, candidate.attemptId)?.query,
    });
    if (outcome.kind === 'no_match') {
      if (
        outcome.matchCount === 0
        && !this.isReplayingNative('settled', event.kind, targetId)
        && (this.hasInFlightTurn() || this.pendingFanoutParents.size > 0)
      ) {
        if (this.unboundInbox.stage({ type: 'settled', event })) {
          this.writeLog(
            `  后台    原生结算早于 handoff 到达，暂存 settled:${targetId}（${event.kind}）`,
          );
        }
        return false;
      }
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
      // 总线外的续作重试没有本地投影，但账本已经落盘：仍要发生命周期，
      // 宿主才不会只看到账本变了、收不到任何状态。
      const lifecycleBase = {
        taskId: persisted.taskId,
        attemptId,
        source: persisted.source,
        query: outcome.query,
        silent: persisted.silent,
      };
      if (event.status === 'failed') {
        this.emitLifecycle({
          type: 'failed',
          ...lifecycleBase,
          error: summary,
        });
      } else {
        this.emitLifecycle({ type: 'completed', ...lifecycleBase });
      }
      this.writeLog(
        `  后台    原生结算（总线外续作重试）${persisted.taskId}:${attemptId} → ${event.status}（等待自发轮正文播报）`,
      );
      this.scheduleNativeSpeechFallback(
        persisted.taskId,
        attemptId,
        persisted.silent,
        event.detail,
        event.status,
      );
      return true;
    }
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
    this.writeLog(
      `  后台    原生结算 ${persisted.taskId}:${attemptId} → ${event.status}（等待自发轮正文播报）`,
    );
    this.scheduleNativeSpeechFallback(
      persisted.taskId,
      attemptId,
      persisted.silent,
      event.detail,
      event.status,
    );
    return true;
  }

  /**
   * 宿主原生取消/中止事件到达时即时闭环账本与本地任务相位。
   *
   * 只处理「本进程代次、未取代、活跃 delegated 尝试」里能被 `(targetId, kind)`
   * 唯一命中的那一条：本地可取消投影（handed_off / cancelling / unknown），
   * 或同账本总线外续作重试（本地无该 attempt 且账本里已有多个 attempt）。
   * 已终态、无匹配、多匹配、外会话目标一律幂等返回 `false`，不报错。
   */
  cancelNativeExecution(event: HostCancelledEvent): boolean {
    if (this.cycle === 'disposed') return false;
    const ledger = this.ledger;
    const targetId = typeof event.targetId === 'string' ? event.targetId.trim() : '';
    if (targetId === '') return false;
    let matches: ReturnType<typeof findNativeCancelledCandidates> = [];
    try {
      matches = findNativeCancelledCandidates(ledger, { targetId, kind: event.kind });
    } catch (err) {
      this.writeLog(
        `  后台    原生取消读取账本失败 ${targetId}（${event.kind}）：${errorText(err)}`,
      );
      return false;
    }
    // 两类候选：本地仍有可取消投影的任务，或同账本总线外续作重试
    // （本地无该 attempt，但账本里已有多个 attempt）。别的进程/别条总线不归这里管。
    const candidates = matches.filter((candidate) => {
      const local = this.findTaskByIdentity(candidate.task.taskId, candidate.attemptId);
      if (local !== undefined) {
        return local.phase.kind === 'handed_off'
          || local.phase.kind === 'cancelling'
          || local.phase.kind === 'unknown';
      }
      return candidate.task.attempts.length > 1;
    });
    if (candidates.length !== 1) {
      if (matches.length === 0 && candidates.length === 0) {
        /*
         * 目标可能早已被用户取消并闭环，这条原生取消只是迟到。此时它不属于
         * 「早于 handoff」，暂存到未绑定收件箱只会在之后制造幽灵取消。
         */
        let alreadyCancelled = false;
        try {
          alreadyCancelled = hasCancelledAttemptForTarget(ledger, {
            targetId,
            kind: event.kind,
          });
        } catch (err) {
          this.writeLog(
            `  后台    原生取消读取已取消目标失败 ${targetId}（${event.kind}）：${errorText(err)}`,
          );
        }
        if (alreadyCancelled) {
          this.writeLog(
            `  后台    原生取消命中已取消目标 ${targetId}（${event.kind}），仅审计`,
          );
          return false;
        }
      }
      const onlyPendingLocal = matches.length > 0
        && candidates.length === 0
        && matches.every((m) => this.findTaskByIdentity(m.task.taskId, m.attemptId)?.phase.kind === 'running_local');
      if (
        (matches.length === 0 || onlyPendingLocal)
        && candidates.length === 0
        && !this.isReplayingNative('cancelled', event.kind, targetId)
        && (this.hasInFlightTurn() || this.pendingFanoutParents.size > 0)
      ) {
        if (this.unboundInbox.stage({ type: 'cancelled', event })) {
          this.writeLog(
            `  后台    原生取消早于 handoff 到达，暂存 cancelled:${targetId}（${event.kind}）`,
          );
        }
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
    const attempt = persisted.attempts.find((entry) => entry.attemptId === attemptId);
    if (attempt === undefined) {
      this.writeLog(
        `  后台    原生取消缺少账本尝试 ${persisted.taskId}:${attemptId}，仅审计`,
      );
      return false;
    }
    if (!isUniqueChildTargetForCancel(ledger, attempt)) {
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
    if (task !== undefined && task.phase.kind !== 'cancelling') {
      this.advance(task, { type: 'cancel_requested' });
    }
    try {
      ledger.confirmCancelled(persisted.taskId, attemptId, reason);
    } catch (err) {
      this.writeLog(
        `  后台    原生取消确认写入失败 ${persisted.taskId}:${attemptId}：${errorText(err)}`,
      );
      if (task !== undefined) {
        return this.recordUnknown(
          task,
          attemptId,
          'cancel_confirm_failed',
          '  后台    原生取消确认失败后 markUnknown 失败',
        );
      }
      try {
        ledger.markUnknown(persisted.taskId, attemptId, 'cancel_confirm_failed');
        return true;
      } catch (markErr) {
        this.writeLog(
          `  后台    原生取消确认失败后 markUnknown 失败 ${persisted.taskId}:${attemptId}：${errorText(markErr)}`,
        );
        return false;
      }
    }
    // 本地任务由已提交的 attempt.cancelled 经 onLedgerEvents 同步收尾；
    // 总线外续作由 LiveOrchestrator 的账本订阅同步收尾，这里不再手工改相位。
    this.clearNativeFallback(persisted.taskId, attemptId);
    this.writeLog(`  后台    原生取消 ${persisted.taskId}:${attemptId}（${reason}）`);
    return true;
  }

  /** 标记外部同步调用（`fallbackDsh` / Cascade）开始，返回令牌供配对的 `adoptDispatched` / `endExternalHandoff` 使用。 */
  beginExternalHandoff(preassigned?: AttemptRef): number {
    if (this.cycle === 'disposed') return 0;
    let evicted = false;
    while (this.externalHandoffs.size >= EXTERNAL_HANDOFF_CAPACITY) {
      const oldestKey = this.externalHandoffs.keys().next().value;
      if (oldestKey === undefined) break;
      const oldest = this.externalHandoffs.get(oldestKey);
      this.externalHandoffs.delete(oldestKey);
      evicted = true;
      const entry = oldest?.preassigned;
      if (entry === undefined) continue;
      this.writeLog(
        `  后台    外部移交预登记容量淘汰 ${entry.taskId}:${entry.attemptId}，仅审计`,
      );
      this.unboundInbox.dropFor(
        { taskId: entry.taskId, attemptId: entry.attemptId },
        '容量淘汰',
      );
    }
    const token = this.nextExternalHandoffToken;
    this.nextExternalHandoffToken += 1;
    this.externalHandoffs.set(token, {
      seq: this.unboundInbox.currentSeq(),
      ...(preassigned === undefined ? {} : { preassigned }),
    });
    if (evicted) {
      const minSeq = this.minInFlightUnboundSeq();
      if (minSeq !== undefined) this.unboundInbox.pruneTargetAtOrBefore(minSeq, '容量淘汰');
    }
    return token;
  }

  /** 标记外部同步调用结束；按需清理对应暂存，并在途轮次归零时清空收件箱。 */
  endExternalHandoff(token?: number, dropHint?: ExternalHandoffDropHint): void {
    let removed: { readonly seq: number; readonly preassigned?: AttemptRef } | undefined;
    if (token !== undefined) {
      removed = this.externalHandoffs.get(token);
      this.externalHandoffs.delete(token);
    } else if (this.externalHandoffs.size > 0) {
      let lastKey: number | undefined;
      for (const key of this.externalHandoffs.keys()) lastKey = key;
      if (lastKey !== undefined) {
        removed = this.externalHandoffs.get(lastKey);
        this.externalHandoffs.delete(lastKey);
      }
    }
    if (dropHint !== undefined && removed !== undefined) {
      const reason = dropHint.reason?.trim() || 'external_handoff_ended';
      this.dropStagedForExternalHandoff(removed.preassigned, dropHint, reason, removed.seq);
    }
    this.clearUnboundInboxIfIdle();
  }

  /** 收养显式重试的异步移交（校验 descriptor 冲突、合并索引、落 `bindHandoff` 并重放早到事件）。 */
  adoptRetryHandoff(
    input: AdoptedRetryHandoffInput,
    handoff: AdoptedAsyncHandoff,
  ): AdoptedRetryHandoffOutcome {
    const preassigned = { taskId: input.taskId, attemptId: input.attemptId };
    if (this.cycle === 'disposed') {
      this.releaseExternalHandoff(handoff.handoffToken, preassigned);
      this.clearUnboundInboxIfIdle();
      return { ok: false, reason: '已释放，未收养重试移交' };
    }
    const afterSeq = this.peekExternalHandoffSeq(handoff.handoffToken, preassigned);
    const legacyTargetId = handoff.asyncTargetId?.trim() ?? '';
    const legacyKind = handoff.asyncKind;
    const legacyChildId = handoff.asyncChildId?.trim() || undefined;
    const parentSessionId = handoff.asyncParentSessionId?.trim() || undefined;
    const dshSessionId = handoff.asyncDshSessionId?.trim() || undefined;
    const resolvedLegacyKind = legacyKind ?? 'job';
    const dropHint: ExternalHandoffDropHint = {
      ...(legacyTargetId === '' ? {} : { asyncTargetId: legacyTargetId }),
      ...(legacyKind === 'job' || legacyKind === 'continuable_subagent'
        ? { kind: legacyKind }
        : {}),
    };
    const rejectStaged = (reason: string): AdoptedRetryHandoffOutcome => {
      this.releaseExternalHandoff(handoff.handoffToken, preassigned);
      this.dropStagedForExternalHandoff(preassigned, dropHint, reason, afterSeq);
      this.clearUnboundInboxIfIdle();
      return { ok: false, reason };
    };
    const hasDispatchList = (handoff.asyncDispatches?.length ?? 0) > 0;
    // 单目标旧行为原样保留：没有整组目标时仍按旧字段逐项校验。
    if (!hasDispatchList) {
      if (legacyTargetId === '') {
        return rejectStaged('异步移交缺少宿主目标证据');
      }
      if (legacyKind !== 'job' && legacyKind !== 'continuable_subagent') {
        return rejectStaged('异步移交类型不合法');
      }
      if (legacyKind === 'continuable_subagent' && legacyChildId === undefined) {
        return rejectStaged('可续作子代理缺少 child 身份');
      }
    }
    const fallbackTarget: AsyncDispatchTarget | undefined = legacyTargetId === ''
      ? undefined
      : {
          targetId: legacyTargetId,
          kind: resolvedLegacyKind,
          ...(resolvedLegacyKind === 'continuable_subagent' && legacyChildId !== undefined
            ? { childId: legacyChildId }
            : {}),
          ...(parentSessionId === undefined ? {} : { parentSessionId }),
        };
    const targets = normalizeAsyncDispatchTargets(
      handoff.asyncDispatches,
      fallbackTarget,
      parentSessionId,
    );
    const primary = targets[0];
    if (primary === undefined) {
      return rejectStaged('异步移交缺少宿主目标证据');
    }
    const siblingTargets = targets.slice(1);
    const asyncTargetId = primary.targetId;
    const kind = primary.kind;
    const childId = primary.childId;
    const primaryParentSessionId = primary.parentSessionId;
    const cancelSiblings = (reason: string): void => {
      for (const siblingTarget of siblingTargets) {
        this.cancelOrphanedTarget(
          input.taskId,
          input.attemptId,
          siblingTarget,
          reason,
        );
      }
    };
    const primaryRefinedLabel = targets.length >= 2 && !input.silent
      ? this.fanoutRefinedLabel(primary, input.query)
      : undefined;
    const nextBinding: PersistedHandoffBinding = {
      kind,
      asyncTargetId,
      delegated: true,
      ...(kind === 'continuable_subagent' && childId !== undefined ? { childId } : {}),
      ...(primaryRefinedLabel === undefined ? {} : { refinedQuery: primaryRefinedLabel }),
      ...(primaryParentSessionId === undefined
        ? {}
        : { parentSessionId: primaryParentSessionId }),
      ...(dshSessionId === undefined ? {} : { dshSessionId }),
    };
    const conflict = handoffConflict(input.previousHandoff, nextBinding);
    if (conflict !== null) {
      cancelSiblings('retry_handoff_conflict');
      this.releaseExternalHandoff(handoff.handoffToken, preassigned);
      const dropped = this.unboundInbox.dropFor(
        {
          taskId: input.taskId,
          attemptId: input.attemptId,
          kind,
          targetId: asyncTargetId,
          ...(afterSeq === undefined ? {} : { afterSeq }),
        },
        'conflict',
      );
      if (dropped > 0) {
        this.writeLog(
          `  后台    重试 handoff 冲突，丢弃暂存 ${input.taskId}:${input.attemptId} ${dropped} 条（conflict）`,
        );
      }
      this.clearUnboundInboxIfIdle();
      return { ok: false, reason: conflict };
    }
    const merged = mergeHandoff(input.previousHandoff, nextBinding);
    const fanoutKey = siblingTargets.length > 0
      ? this.fanoutKey(input.taskId, input.attemptId)
      : undefined;
    if (fanoutKey !== undefined) this.pendingFanoutParents.add(fanoutKey);
    const drained: UnboundHostEvent[] = [];
    let stillRunning = false;
    let parentRecord: TaskRecord | undefined;
    let primaryHadProgress = false;
    const siblingRefs: {
      readonly ref: AttemptRef;
      readonly target: AsyncDispatchTarget;
    }[] = [];
    try {
      try {
        this.ledger.bindHandoff(input.taskId, input.attemptId, merged);
      } catch (err) {
        cancelSiblings('retry_handoff_persist_failed');
        this.releaseExternalHandoff(handoff.handoffToken, preassigned);
        const dropped = this.unboundInbox.dropFor({
          taskId: input.taskId,
          attemptId: input.attemptId,
          kind: merged.kind,
          targetId: merged.asyncTargetId,
          ...(afterSeq === undefined ? {} : { afterSeq }),
        }, 'retry_handoff_persist_failed');
        if (dropped > 0) {
          this.writeLog(
            `  后台    重试 handoff 落盘失败，丢弃暂存 ${input.taskId}:${input.attemptId} ${dropped} 条`,
          );
        }
        this.clearUnboundInboxIfIdle();
        return { ok: false, reason: `重试 handoff 落盘失败：${errorText(err)}` };
      }
      let identity: TaskIdentity;
      try {
        identity = makeLedgerIdentity(input.taskId, input.attemptId);
      } catch (err) {
        cancelSiblings('retry_handoff_identity_failed');
        this.releaseExternalHandoff(handoff.handoffToken, preassigned);
        this.clearUnboundInboxIfIdle();
        return { ok: false, reason: errorText(err) };
      }
      // 若 bindHandoff 同步订阅者已把该 attempt 推进到终态/unknown，绝不覆盖安装陈旧 handed_off 投影。
      stillRunning = true;
      try {
        const persisted = this.ledger.get(input.taskId);
        const active = persisted?.attempts.find((entry) => entry.attemptId === input.attemptId);
        stillRunning = persisted?.activeAttemptId === input.attemptId && active?.state === 'running';
      } catch {
        stillRunning = true;
      }
      parentRecord = {
        identity,
        taskId: identity.taskId,
        query: input.query,
        source: input.source,
        silent: input.silent,
        epoch: this.sessionEpoch,
        phase: { kind: 'handed_off', asyncTargetId: merged.asyncTargetId },
        controller: null,
        ledgerStarted: true,
        startedUnboundSeq: afterSeq ?? this.unboundInbox.currentSeq(),
      };
      if (stillRunning) {
        // 与 adoptDispatched 同一套未决容量：超出时淘汰最早的已移交任务。
        while (this.handedOffCount() >= this.maxAsyncPending) {
          const oldest = this.firstHandedOff();
          if (oldest === undefined) break;
          this.writeLog(
            `  后台    异步待决已满（${this.maxAsyncPending}），淘汰 ${oldest.taskId}`,
          );
          this.expireAsync(oldest);
        }
        this.tasks.set(taskKeyOf(parentRecord), parentRecord);
        this.writeLog(
          `  后台    重试移交 ${parentRecord.taskId}:${identity.attemptId}（等待 dsh 后台回调）`,
        );
        this.armAsyncTimeout(parentRecord);
      }
      if (siblingTargets.length > 0) {
        const parentFallbackQuery = parentRecord.query;
        if (stillRunning) {
          this.refineFanoutPrimaryQuery(parentRecord, primary, targets.length);
          // 先重放主目标自己的目标级早到事件，防止 `maxAsyncPending === 1` 在建兄弟时
          // 先把主任务淘汰成 unknown 而丢掉其原生结算。
          const primaryTargetEvents = this.unboundInbox.drainFor({
            kind: merged.kind,
            targetId: merged.asyncTargetId,
            ...(afterSeq === undefined ? {} : { afterSeq }),
          });
          primaryHadProgress = primaryTargetEvents.some(
            (item) => item.type === 'announcement' && item.meta?.isProgress === true,
          );
          if (primaryTargetEvents.length > 0) this.replayUnboundEvents(primaryTargetEvents);
        }
        for (const siblingTarget of siblingTargets) {
          if (this.isDisposed()) break;
          const fallbackParentSessionId = merged.parentSessionId;
          const siblingForCreate: AsyncDispatchTarget =
            siblingTarget.parentSessionId === undefined
              && fallbackParentSessionId !== undefined
              ? { ...siblingTarget, parentSessionId: fallbackParentSessionId }
              : siblingTarget;
          const ref = this.createFanoutSibling(
            parentRecord,
            siblingForCreate,
            merged.dshSessionId ?? dshSessionId,
            parentFallbackQuery,
          );
          if (ref === undefined) continue;
          siblingRefs.push({ ref, target: siblingTarget });
        }
      }
      // 先把早到事件摘出来：随后的令牌释放可能触发整箱清理，已摘出的条目不能再丢。
      drained.push(...this.unboundInbox.drainFor({
        taskId: input.taskId,
        attemptId: input.attemptId,
        kind: merged.kind,
        targetId: merged.asyncTargetId,
        ...(afterSeq === undefined ? {} : { afterSeq }),
      }));
      for (const { ref, target: siblingTarget } of siblingRefs) {
        drained.push(...this.unboundInbox.drainFor({
          taskId: ref.taskId,
          attemptId: ref.attemptId,
          kind: siblingTarget.kind,
          targetId: siblingTarget.targetId,
          ...(afterSeq === undefined ? {} : { afterSeq }),
        }));
      }
    } finally {
      if (fanoutKey !== undefined) this.pendingFanoutParents.delete(fanoutKey);
    }
    this.releaseExternalHandoff(handoff.handoffToken, preassigned);
    this.clearUnboundInboxIfIdle();
    this.emitFanoutHandoffProgress(
      stillRunning && !primaryHadProgress && parentRecord !== undefined
        ? { task: parentRecord, kind: merged.kind }
        : undefined,
      siblingRefs,
    );
    if (this.isDisposed()) return { ok: true };
    this.replayUnboundEvents(
      this.filterDuplicateSingleTargetEnvelopes(
        drained,
        input.taskId,
        input.attemptId,
        siblingTargets.length > 0,
      ),
    );
    return { ok: true };
  }

  /**
   * 接管已落盘的续作重试：账本与 handoff 都已由重试入口写好，这里只补一条
   * `handed_off` 本地投影、同一条一次性上限与初始阶段词，绝不重复 create/start/bind。
   */
  adoptContinuationHandoff(input: AdoptedContinuationHandoffInput): void {
    if (this.cycle === 'disposed') return;
    if (this.findTaskByIdentity(input.taskId, input.attemptId) !== undefined) return;
    let identity: TaskIdentity;
    try {
      identity = makeLedgerIdentity(input.taskId, input.attemptId);
    } catch {
      return;
    }
    const ledger = this.ledger;
    const isActiveRunning = (): boolean => {
      try {
        const persisted = ledger.get(input.taskId);
        const attempt = persisted?.attempts.find(
          (entry) => entry.attemptId === input.attemptId,
        );
        return persisted?.activeAttemptId === input.attemptId
          && attempt !== undefined
          && attempt.state === 'running'
          && attempt.supersededBy === undefined
          && attempt.cancelRequested !== true
          && attempt.binding !== undefined;
      } catch {
        return false;
      }
    };
    if (!isActiveRunning()) return;
    const previous = this.tasks.get(input.taskId);
    if (previous !== undefined) {
      this.clearAsyncTimer(previous);
      this.tasks.delete(input.taskId);
    }
    while (this.handedOffCount() >= this.maxAsyncPending) {
      const oldest = this.firstHandedOff();
      if (oldest === undefined) break;
      this.writeLog(
        `  后台    异步待决已满（${this.maxAsyncPending}），淘汰 ${oldest.taskId}`,
      );
      this.expireAsync(oldest);
    }
    // 淘汰回调可能同步释放总线或结算 attempt：必须重新确认后才安装投影。
    if (this.isDisposed()) return;
    if (!isActiveRunning()) return;
    const record: TaskRecord = {
      identity,
      taskId: identity.taskId,
      query: input.query,
      source: input.source,
      silent: input.silent,
      epoch: this.sessionEpoch,
      phase: { kind: 'handed_off', asyncTargetId: input.handoff.asyncTargetId },
      controller: null,
      ledgerStarted: true,
      startedUnboundSeq: this.unboundInbox.currentSeq(),
    };
    this.tasks.set(taskKeyOf(record), record);
    this.writeLog(
      `  后台    续作移交 ${record.taskId}:${identity.attemptId}（等待 dsh 后台回调）`,
    );
    this.armAsyncTimeout(record);
    this.emitHandoffProgress(record, input.handoff.kind);
  }

  /** 是否有在途轮次：本进程存在 `running_local` 任务，或外部同步调用尚未返回。 */
  private hasInFlightTurn(): boolean {
    return this.hasRunningLocalTasks() || this.externalHandoffs.size > 0;
  }

  /** 在途 running_local 任务与本进程外部令牌里最小的入箱序号；没有在途轮次时 `undefined`。 */
  private minInFlightUnboundSeq(): number | undefined {
    let minSeq: number | undefined;
    for (const task of this.tasks.values()) {
      // 扇出父任务可能已进入 unknown（容量淘汰），但它名下兄弟的早到事件仍按
      // 父身份的起始序号暂存；不把父任务的起点算进来会误剪这些目标事件。
      if (
        task.phase.kind !== 'running_local'
        && !this.hasFanoutSiblings(task.taskId, attemptIdOf(task))
      ) {
        continue;
      }
      if (minSeq === undefined || task.startedUnboundSeq < minSeq) {
        minSeq = task.startedUnboundSeq;
      }
    }
    for (const entry of this.externalHandoffs.values()) {
      if (minSeq === undefined || entry.seq < minSeq) minSeq = entry.seq;
    }
    return minSeq;
  }

  /**
   * 在途轮次归零时整箱清空；其余时候静默剪除已经不可能被任何剩余在途轮次
   * 命中的陈旧纯目标事件，防止复用 `targetId` 时阻塞新事件入箱。
   */
  private clearUnboundInboxIfIdle(): void {
    // 扇出创建窗口内即使暂时没有 running_local / 外部令牌，暂存事件也必须
    // 留到统一 drain；否则同步监听重入期间的一次清理会把兄弟回调丢掉。
    if (!this.hasInFlightTurn() && this.pendingFanoutParents.size === 0) {
      this.unboundInbox.clear();
      return;
    }
    const minSeq = this.minInFlightUnboundSeq();
    if (minSeq !== undefined) this.unboundInbox.pruneTargetAtOrBefore(minSeq);
  }

  /** 是否存在为该 `(taskId, attemptId)` 预登记且尚未结束的外部移交令牌。 */
  private hasPreassignedExternalHandoff(taskId: string, attemptId: string): boolean {
    for (const entry of this.externalHandoffs.values()) {
      const preassigned = entry.preassigned;
      if (preassigned === undefined) continue;
      if (preassigned.taskId === taskId && preassigned.attemptId === attemptId) return true;
    }
    return false;
  }

  /**
   * 读取一个外部移交令牌的起始入箱序号（不摘除，保留到落账或退出时再释放，
   * 以便 create/start/bindHandoff 同步订阅期间仍可暂存预分配身份的早到回调）。
   *
   * 给了 `token` 或 `preassigned` 却查不到活动条目（如已被容量淘汰或未登记）时，
   * 返回当前序号：绝不回退到其他在途轮次的 `min`，防窃取早于本轮的纯目标事件。
   */
  private peekExternalHandoffSeq(
    token: number | undefined,
    preassigned?: AttemptRef,
  ): number | undefined {
    if (token !== undefined) {
      const entry = this.externalHandoffs.get(token);
      return entry === undefined ? this.unboundInbox.currentSeq() : entry.seq;
    }
    if (preassigned !== undefined) {
      for (const entry of this.externalHandoffs.values()) {
        const ref = entry.preassigned;
        if (ref !== undefined && ref.taskId === preassigned.taskId && ref.attemptId === preassigned.attemptId) {
          return entry.seq;
        }
      }
      return this.unboundInbox.currentSeq();
    }
    if (this.externalHandoffs.size === 0) return undefined;
    let minSeq: number | undefined;
    for (const entry of this.externalHandoffs.values()) {
      if (minSeq === undefined || entry.seq < minSeq) minSeq = entry.seq;
    }
    return minSeq;
  }

  /** 释放外部移交令牌（幂等）。 */
  private releaseExternalHandoff(token: number | undefined, preassigned?: AttemptRef): void {
    if (token !== undefined) {
      this.externalHandoffs.delete(token);
      return;
    }
    if (preassigned === undefined) return;
    for (const [key, entry] of this.externalHandoffs) {
      const ref = entry.preassigned;
      if (ref !== undefined && ref.taskId === preassigned.taskId && ref.attemptId === preassigned.attemptId) {
        this.externalHandoffs.delete(key);
        return;
      }
    }
  }

  /**
   * 按外部移交结束提示清理暂存：有目标时连纯目标事件一起清，
   * 只有预分配身份时清该身份的信封公告。
   */
  private dropStagedForExternalHandoff(
    preassigned: AttemptRef | undefined,
    dropHint: ExternalHandoffDropHint | undefined,
    reason: string,
    afterSeq?: number,
  ): number {
    if (dropHint === undefined) return 0;
    const targetId = dropHint.asyncTargetId?.trim() ?? '';
    const kind = dropHint.kind;
    const identity = preassigned === undefined
      ? {}
      : { taskId: preassigned.taskId, attemptId: preassigned.attemptId };
    const seqFilter = afterSeq === undefined ? {} : { afterSeq };
    if (targetId !== '' && kind !== undefined) {
      return this.unboundInbox.dropFor({ ...identity, ...seqFilter, kind, targetId }, reason);
    }
    if (targetId !== '') {
      const droppedJob = this.unboundInbox.dropFor(
        { ...identity, ...seqFilter, kind: 'job', targetId },
        reason,
      );
      const droppedChild = this.unboundInbox.dropFor(
        { ...seqFilter, kind: 'continuable_subagent', targetId },
        reason,
      );
      return droppedJob + droppedChild;
    }
    if (preassigned === undefined) return 0;
    return this.unboundInbox.dropFor(
      { taskId: preassigned.taskId, attemptId: preassigned.attemptId },
      reason,
    );
  }

  /**
   * 登记外部同步调用（如 `LiveOrchestrator.fallbackDsh`）的已移交后台任务
   * （由宿主目标推导，而非文本标记），使其进入账本与总线挂起集合，后续回调能唯一命中结算。
   *
   * 这条路径没有本进程 `runner.execute`：任务已经由外部宿主移交，所以只写
   * `queued` → `running_local` → `handed_off` 的账本/投影，绝不 `kick()` 工人。
   */
  adoptDispatched(
    req: BackgroundTaskRequest,
    handoff: AdoptedAsyncHandoff,
  ): BackgroundTaskHandle {
    if (this.cycle === 'disposed') return this.deadHandle(req);

    // 先读取因果起始序号、保持令牌存活到 create/start/bindHandoff 结束，
    // 防止同步账本订阅期间早到回调落空；各退出分支均幂等释放令牌。
    const preassignedTaskId = handoff.taskId?.trim() ?? '';
    const preassignedAttemptId = handoff.attemptId?.trim() ?? '';
    const preassigned = preassignedTaskId !== '' && preassignedAttemptId !== ''
      ? { taskId: preassignedTaskId, attemptId: preassignedAttemptId }
      : undefined;
    const afterSeq = this.peekExternalHandoffSeq(handoff.handoffToken, preassigned);
    const legacyTarget = handoff.asyncTargetId?.trim() || undefined;
    const legacyChildId = handoff.asyncChildId?.trim() || undefined;
    // 单目标旧行为：显式 kind 优先；否则有非空 childId 才按可续作子代理。
    const legacyKind = handoff.asyncKind
      ?? (legacyChildId !== undefined ? 'continuable_subagent' : 'job');
    const legacyResolvedChild = legacyChildId
      ?? (legacyKind === 'continuable_subagent' ? legacyTarget : undefined);
    const legacyParentSessionId = handoff.asyncParentSessionId?.trim() || undefined;
    const fallbackTarget: AsyncDispatchTarget | undefined = legacyTarget === undefined
      ? undefined
      : {
          targetId: legacyTarget,
          kind: legacyKind,
          ...(legacyResolvedChild === undefined ? {} : { childId: legacyResolvedChild }),
          ...(legacyParentSessionId === undefined
            ? {}
            : { parentSessionId: legacyParentSessionId }),
        };
    const targets = normalizeAsyncDispatchTargets(
      handoff.asyncDispatches,
      fallbackTarget,
      legacyParentSessionId,
    );
    const primary = targets[0];
    const dropHint: ExternalHandoffDropHint = {
      ...(primary === undefined ? {} : { asyncTargetId: primary.targetId, kind: primary.kind }),
    };
    let task: TaskRecord;
    try {
      task = this.create(req, {
        taskId: preassignedTaskId,
        attemptId: preassignedAttemptId,
      });
    } catch (err) {
      this.writeLog(`  后台    外部移交创建任务失败：${errorText(err)}`);
      this.releaseExternalHandoff(handoff.handoffToken, preassigned);
      this.dropStagedForExternalHandoff(
        preassigned,
        dropHint,
        'external_handoff_create_failed',
        afterSeq,
      );
      this.clearUnboundInboxIfIdle();
      return this.deadHandle(req);
    }
    const ledger = this.ledger;
    const attemptId = attemptIdOf(task);
    // 先落 `attempt.started` 再登记本地并派发 queued/running：失败时不留本地幽灵任务或悬空 queued 投影。
    try {
      ledger.start(task.taskId, attemptId);
    } catch (err) {
      this.writeLog(
        `  后台    外部移交账本 start 失败 ${task.taskId}：${errorText(err)}`,
      );
      try {
        ledger.markUnknown(task.taskId, attemptId, 'async_start_failed');
      } catch (markErr) {
        this.writeLog(
          `  后台    外部移交 start 失败后账本 unknown 写入失败 ${task.taskId}:${attemptId}：${errorText(markErr)}`,
        );
      }
      this.releaseExternalHandoff(handoff.handoffToken, preassigned);
      this.dropStagedForExternalHandoff(
        { taskId: task.taskId, attemptId },
        dropHint,
        'external_handoff_start_failed',
        afterSeq,
      );
      this.clearUnboundInboxIfIdle();
      return this.deadHandle(req);
    }
    this.tasks.set(taskKeyOf(task), task);
    this.writeLog(
      `  后台    外部移交入队 ${task.taskId} ${task.source} turn=${task.turnNo ?? '-'}`,
    );
    this.emitLifecycle({ type: 'queued', ...this.taskLifecycle(task) });
    this.advance(task, { type: 'start' });
    this.emitLifecycle({ type: 'running', ...this.taskLifecycle(task) });

    if (primary === undefined) {
      // fail-closed：外部说已移交，却没有宿主目标可绑定；账本收 unknown，
      // 本地也离开 running，绝不进入一个永远等不到回调的 handed_off。
      // 账本写失败时本地投影必须停在原相位（S25）。
      const reason = '外部异步移交缺少宿主目标';
      this.releaseExternalHandoff(handoff.handoffToken, preassigned);
      const dropped = this.unboundInbox.dropFor(
        { taskId: task.taskId, attemptId },
        'missing_async_target',
      );
      if (dropped > 0) {
        this.writeLog(
          `  后台    外部移交缺少目标，丢弃暂存 ${task.taskId}:${attemptId} ${dropped} 条`,
        );
      }
      this.recordUnknown(
        task,
        attemptId,
        reason,
        '  后台    外部移交缺少目标后账本 unknown 写入失败',
      );
      this.clearUnboundInboxIfIdle();
      return this.toHandle(task, false);
    }

    const asyncTargetId = primary.targetId;
    const kind = primary.kind;
    // 可续作场景 childId 必须落盘；归一化已保证缺省时回退到 target。
    const childId = primary.childId;
    const parentSessionId = primary.parentSessionId;
    const dshSessionId = handoff.asyncDshSessionId?.trim() || undefined;
    const fanoutKey = targets.length >= 2
      ? this.fanoutKey(task.taskId, attemptId)
      : undefined;
    if (fanoutKey !== undefined) this.pendingFanoutParents.add(fanoutKey);
    let primaryHadProgress = false;
    const siblingDrains: {
      readonly ref: AttemptRef;
      readonly target: AsyncDispatchTarget;
    }[] = [];
    const primaryRefinedLabel = targets.length >= 2 && !task.silent
      ? this.fanoutRefinedLabel(primary, task.query)
      : undefined;
    try {
      try {
        ledger.bindHandoff(task.taskId, attemptId, {
          kind,
          asyncTargetId,
          delegated: true,
          ...(childId === undefined ? {} : { childId }),
          ...(primaryRefinedLabel === undefined ? {} : { refinedQuery: primaryRefinedLabel }),
          ...(parentSessionId === undefined ? {} : { parentSessionId }),
          ...(dshSessionId === undefined ? {} : { dshSessionId }),
        });
      } catch (err) {
        this.writeLog(
          `  后台    外部移交账本 handoff 写入失败 ${task.taskId}:${attemptId}：${errorText(err)}`,
        );
        this.releaseExternalHandoff(handoff.handoffToken, preassigned);
        const dropped = this.unboundInbox.dropFor({
          taskId: task.taskId,
          attemptId,
          kind,
          targetId: asyncTargetId,
          ...(afterSeq === undefined ? {} : { afterSeq }),
        }, 'handoff_persist_failed');
        if (dropped > 0) {
          this.writeLog(
            `  后台    外部移交 handoff 落盘失败，丢弃暂存 ${task.taskId}:${attemptId} ${dropped} 条`,
          );
        }
        const reason = '外部异步移交目标落盘失败';
        this.recordUnknown(
          task,
          attemptId,
          reason,
          '  后台    外部移交 handoff 失败后账本 unknown 写入失败',
        );
        for (const siblingTarget of targets.slice(1)) {
          this.cancelOrphanedTarget(
            task.taskId,
            attemptId,
            siblingTarget,
            'primary_handoff_persist_failed',
          );
        }
        this.clearUnboundInboxIfIdle();
        return this.toHandle(task, false);
      }

      // 与 runner 异步移交同一套待决容量：超出时淘汰最早的已移交任务。
      while (this.handedOffCount() >= this.maxAsyncPending) {
        const oldest = this.firstHandedOff();
        if (oldest === undefined) break;
        this.writeLog(
          `  后台    异步待决已满（${this.maxAsyncPending}），淘汰 ${oldest.taskId}`,
        );
        this.expireAsync(oldest);
      }
      if (!this.advance(task, { type: 'handoff', asyncTargetId })) {
        this.writeLog(`  后台    外部移交相位推进失败 ${task.taskId}`);
        for (const siblingTarget of targets.slice(1)) {
          this.cancelOrphanedTarget(
            task.taskId,
            attemptId,
            siblingTarget,
            'primary_handoff_transition_failed',
          );
        }
        this.releaseExternalHandoff(handoff.handoffToken, preassigned);
        this.clearUnboundInboxIfIdle();
        return this.toHandle(task, false);
      }
      // 一次性上限，不轮询、不重试；正常回调/取消会把它清掉。
      this.armAsyncTimeout(task);
      this.writeLog(`  后台    外部移交 ${task.taskId}（等待 dsh 后台回调）`);
      const parentFallbackQuery = task.query;
      this.refineFanoutPrimaryQuery(task, primary, targets.length);
      if (targets.length >= 2) {
        // 先重放主目标自己的目标级早到事件（不动带父信封的兄弟条目），避免
        // `maxAsyncPending === 1` 在建兄弟时先把主任务淘汰成 unknown 而丢掉其原生结算。
        const primaryTargetEvents = this.unboundInbox.drainFor({
          kind,
          targetId: asyncTargetId,
          ...(afterSeq === undefined ? {} : { afterSeq }),
        });
        primaryHadProgress = primaryTargetEvents.some(
          (item) => item.type === 'announcement' && item.meta?.isProgress === true,
        );
        if (primaryTargetEvents.length > 0) this.replayUnboundEvents(primaryTargetEvents);
      }
      // S3.2：先把全部兄弟任务绑好，再统一 drain 早到事件；最后才释放外部令牌，
      // 保证 create/start/bind 期间到达的兄弟信封仍会被暂存。
      for (const siblingTarget of targets.slice(1)) {
        if (this.isDisposed()) break;
        const ref = this.createFanoutSibling(
          task,
          siblingTarget,
          dshSessionId,
          parentFallbackQuery,
        );
        if (ref === undefined) continue;
        siblingDrains.push({ ref, target: siblingTarget });
      }
    } finally {
      if (fanoutKey !== undefined) this.pendingFanoutParents.delete(fanoutKey);
    }
    this.emitFanoutHandoffProgress(
      primaryHadProgress ? undefined : { task, kind },
      siblingDrains,
    );
    if (this.isDisposed()) {
      this.releaseExternalHandoff(handoff.handoffToken, preassigned);
      return this.toHandle(task, false);
    }
    const drained: UnboundHostEvent[] = [
      ...this.unboundInbox.drainFor({
        taskId: task.taskId,
        attemptId,
        kind,
        targetId: asyncTargetId,
        ...(afterSeq === undefined ? {} : { afterSeq }),
      }),
    ];
    for (const { ref, target: siblingTarget } of siblingDrains) {
      drained.push(...this.unboundInbox.drainFor({
        taskId: ref.taskId,
        attemptId: ref.attemptId,
        kind: siblingTarget.kind,
        targetId: siblingTarget.targetId,
        ...(afterSeq === undefined ? {} : { afterSeq }),
      }));
    }
    this.releaseExternalHandoff(handoff.handoffToken, preassigned);
    this.clearUnboundInboxIfIdle();
    this.replayUnboundEvents(
      this.filterDuplicateSingleTargetEnvelopes(
        drained,
        task.taskId,
        attemptId,
        targets.length >= 2,
      ),
    );
    return this.toHandle(task, false);
  }

  /**
   * dsh 自己的后台作业 / 子代理跑完了。不进队列（那边已经执行完），
   * 只把正文收成和 `dispatch` 一样的汇报。
   *
   * `targetId` 是回调轮带回来的目标 id（`subagent` 的 `senderSessionId` 或 `jobId`）：
   * 同一次回调可能对应多条挂起任务（同一个可续写子代理被 `send_message` 连续唤醒）。
   * 身份只认信封 / meta 里的 `(taskId, attemptId)` 加严格 `(targetId, childId)` 匹配；
   * 缺身份时只审计，绝不按查询重合度或 FIFO 猜人。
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
      this.writeLog('  后台    已释放，回调仅审计（不写账、不汇报）');
      return;
    }
    if (typeof rawText !== 'string' || rawText.trim() === '') {
      this.writeLog('  后台    外部播报为空，忽略');
      return;
    }
    // S7.2：中间进度不是终局证据，任何一条路径都不得结算账本 attempt 或运行中任务。
    if (isProgressOnlyAnnouncement(meta)) {
      this.forwardProgressAnnouncement(rawText, targetId, meta, emotion);
      return;
    }
    this.ingestLedgerAnnouncement(rawText, emotion, query, targetId, meta);
  }

  /**
   * 中间进度只做单行阶段词转发：不结算、不写账、不改任何任务相位。
   * 先按宿主 targetId 汇聚；没有可匹配目标时才用显式 meta.taskId 找唯一活跃任务。
   * 同时缓存完整未截断正文，供原生终局后的有界回退使用（S8.1a）。
   */
  private forwardProgressAnnouncement(
    rawText: string,
    targetId: string | undefined,
    meta: AnnounceMeta | undefined,
    emotion: string | undefined,
  ): void {
    if (typeof rawText !== 'string') return;
    // 结构化 `【TASK_RESULT】` 与裸 `taskId=/attemptId=` 头同样必须先校验再放行：
    // 合法信封还需与解析到的 `(taskId, attemptId)` 一致，畸形或跨尝试信封 fail-closed 整条仅审计（S8.3）。
    let stageSource: string;
    let envelopeIdentity: AttemptRef | undefined;
    const withoutBom = rawText.replace(/^\uFEFF/u, '');
    if (withoutBom.trimStart().startsWith('【TASK_RESULT】')) {
      const envelope = parseTaskResultEnvelope(rawText);
      if (envelope !== null) {
        envelopeIdentity = { taskId: envelope.taskId, attemptId: envelope.attemptId };
        stageSource = envelope.body;
      } else {
        const afterMarker = withoutBom.replace(/【\s*TASK_RESULT\s*】/gu, '');
        if (hasBareTaskEnvelopeHeader(afterMarker) || /(?:^|\r?\n)\s*(?:taskId|attemptId|childId|body)\s*=/iu.test(afterMarker)) {
          this.writeLog('  后台    中间进度任务结果信封不合法，仅审计');
          return;
        }
        stageSource = afterMarker;
      }
    } else {
      const bare = stripBareTaskEnvelopeForSpeech(rawText);
      if (!bare.matched && hasBareTaskEnvelopeHeader(rawText)) {
        this.writeLog('  后台    中间进度裸信封不合法，仅审计');
        return;
      }
      stageSource = bare.matched ? bare.body : rawText;
    }
    const speechSource = stageSource.replace(/^\uFEFF/u, '');
    const stage = clipSummary(
      speechSource.replace(/\s+/gu, ' ').trim(),
      24,
    ).trim();
    const explicitTarget = typeof targetId === 'string' ? targetId.trim() : '';
    const metaTarget = typeof meta?.targetId === 'string' ? meta.targetId.trim() : '';
    const firstEvidence = meta?.evidences?.[0];
    const evidenceTarget = typeof firstEvidence?.targetId === 'string'
      ? firstEvidence.targetId.trim()
      : '';
    const resolvedTarget = metaTarget !== '' ? metaTarget : explicitTarget !== '' ? explicitTarget : evidenceTarget;
    const targetRef = resolvedTarget === ''
      ? undefined
      : this.resolveNativeProgressTarget(resolvedTarget);
    if (targetRef !== undefined) {
      if (
        envelopeIdentity !== undefined
        && (envelopeIdentity.taskId !== targetRef.taskId || envelopeIdentity.attemptId !== targetRef.attemptId)
      ) {
        this.writeLog(
          `  后台    中间进度信封身份不匹配 ${envelopeIdentity.taskId}:${envelopeIdentity.attemptId}，仅审计`,
        );
        return;
      }
      if (stage !== '') {
        this.emitNativeProgress(targetRef, stage, undefined);
        this.writeLog(`  后台    中间进度 ${resolvedTarget} → ${stage}`);
      }
      this.cacheNativeProgressSpeech(targetRef, speechSource, emotion, meta);
      return;
    }

    const taskId = typeof meta?.taskId === 'string' ? meta.taskId.trim() : '';
    if (taskId === '') {
      this.writeLog(stage === ''
        ? '  后台    中间进度正文为空，不转发'
        : '  后台    中间进度无目标可归属，仅审计');
      return;
    }
    const taskRef = this.resolveActiveNativeAttempt(taskId);
    if (taskRef === undefined) {
      this.writeLog(`  后台    中间进度任务 ${taskId} 不是活跃非终态，仅审计`);
      return;
    }
    if (
      envelopeIdentity !== undefined
      && (envelopeIdentity.taskId !== taskRef.taskId || envelopeIdentity.attemptId !== taskRef.attemptId)
    ) {
      this.writeLog(
        `  后台    中间进度信封身份不匹配 ${envelopeIdentity.taskId}:${envelopeIdentity.attemptId}，仅审计`,
      );
      return;
    }
    if (stage !== '') {
      this.emitNativeProgress(taskRef, stage, undefined);
      this.writeLog(`  后台    中间进度 ${taskId}:${taskRef.attemptId} → ${stage}`);
    }
    this.cacheNativeProgressSpeech(taskRef, speechSource, emotion, meta);
  }

  /**
   * S8.1a：缓存完整（未截断）进度正文，供原生终局后的定时回退使用。
   *
   * 多目标进度不能绑定到任何单一目标；同一 attempt 的新正文直接覆盖旧值，
   * 新 attempt 超出容量时按 Map 插入顺序淘汰最早一条。这里只写内存缓存，
   * 绝不碰账本、相位或 Outbox（保留 S7.2）。
   */
  private cacheNativeProgressSpeech(
    ref: AttemptRef,
    speechSource: string,
    emotion: string | undefined,
    meta: AnnounceMeta | undefined,
  ): void {
    const targetIds = new Set<string>();
    for (const evidence of meta?.evidences ?? []) {
      const evidenceTarget = typeof evidence.targetId === 'string'
        ? evidence.targetId.trim()
        : '';
      if (evidenceTarget !== '') targetIds.add(evidenceTarget);
    }
    if (targetIds.size >= 2) return;
    const spoken = speakable(speechSource, undefined, emotion, (line) => this.writeLog(line));
    if (spoken.clean.trim() === '') return;
    const key = `${ref.taskId}:${ref.attemptId}`;
    if (!this.nativeProgressSpeech.has(key)
      && this.nativeProgressSpeech.size >= NATIVE_PROGRESS_SPEECH_CAPACITY) {
      const oldest = this.nativeProgressSpeech.keys().next().value;
      if (oldest !== undefined) this.nativeProgressSpeech.delete(oldest);
    }
    this.nativeProgressSpeech.set(key, spoken);
  }

  /**
   * ADR-0005 严格回调。只有 task/attempt/target（continuable 还要求 child）全部
   * 与账本中的当前活动 attempt 匹配，才允许原子写结果；其余只写审计日志。
   * 恢复路径不认没有 attempt 身份的回调，也不按 target FIFO 猜人。
   */
  private ingestLedgerAnnouncement(
    rawText: string,
    emotion: string | undefined,
    query: string | undefined,
    targetId: string | undefined,
    meta: AnnounceMeta | undefined,
  ): void {
    const ledger = this.ledger;
    // S7.2：早到暂存后的重放同样不能把中间进度当终局结算。
    if (isProgressOnlyAnnouncement(meta)) {
      this.writeLog('  后台    中间进度回调不结算任何账本尝试，仅审计');
      return;
    }
    const envelope = parseTaskResultEnvelope(rawText);
    if (envelope === null
      && rawText.replace(/^\uFEFF/, '').trimStart().startsWith('【TASK_RESULT】')) {
      this.writeLog('  后台    任务结果信封不合法，仅审计');
      return;
    }
    // 没有 `【TASK_RESULT】` 首行的裸头信封：即便能看出正文，也不拿它结算。
    // 身份必须来自完整信封或宿主 meta；裸头里自报的 taskId/attemptId 不进账本、
    // 不进出口播报，也不进 Outbox。
    if (envelope === null && hasBareTaskEnvelopeHeader(rawText)) {
      this.writeLog('  后台    裸任务结果信封缺少完整路由头，仅审计');
      return;
    }
    if (envelope !== null && !this.envelopeMetaMatches(meta, envelope)) {
      this.writeLog(
        `  后台    回调身份与信封冲突 ${envelope.taskId}:${envelope.attemptId}，仅审计`,
      );
      return;
    }
    const body = envelope?.body ?? rawText;
    const terminal = collectTerminalEvidences(meta);
    // S7.3：同一自发轮的多条终局证据按 targetId 确定性合批结算，绝不猜。
    // 信封被拆进 meta 时身份已经明确，不能再走无信封合批，否则会绕过 S6 身份校验。
    const hasMetaIdentity = (meta?.taskId ?? '').trim() !== ''
      || (meta?.attemptId ?? '').trim() !== '';
    if (envelope === null && !hasMetaIdentity && terminal.targetIds.length >= 2) {
      this.settleLedgerEvidenceBatch(rawText, emotion, query, terminal, meta);
      return;
    }
    let taskId = envelope?.taskId ?? meta?.taskId;
    let attemptId = envelope?.attemptId ?? meta?.attemptId;
    if (taskId === undefined || taskId === '' || attemptId === undefined || attemptId === '') {
      // S15.5 / R2-M4：无信封回调只保留受限兼容路径；身份不明的回调绝不按
      // target/FIFO 猜测（恢复路径更是如此）。
      if (
        envelope === null
        && (meta?.taskId ?? '').trim() === ''
        && (meta?.attemptId ?? '').trim() === ''
      ) {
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
    let task = ledger.get(taskId);
    let attempt = task?.attempts.find((entry) => entry.attemptId === attemptId);
    const callbackTarget = (targetId ?? meta?.targetId ?? '').trim();
    const callbackChild = envelope?.childId ?? meta?.childId;
    // 父绑定完成到兄弟绑定完成之间，账本监听会同步重入本入口。此时兄弟索引尚未
    // 登记完，带父身份、目标却是兄弟的回调不能按「target 不匹配」立即拒收，
    // 必须先暂存，等创建结束后的统一 drain + replay 确定性路由。
    if (this.shouldStageDuringFanoutWindow(
      taskId,
      attemptId,
      callbackTarget,
      callbackChild,
    )) {
      const stagedEvent: UnboundHostEvent = {
        type: 'announcement',
        taskId,
        attemptId,
        ...(callbackTarget === '' ? {} : { targetId: callbackTarget }),
        rawText,
        ...(emotion === undefined ? {} : { emotion }),
        ...(query === undefined ? {} : { query }),
        ...(meta === undefined ? {} : { meta }),
      };
      if (this.unboundInbox.stage(stagedEvent)) {
        this.writeLog(`  后台    扇出创建窗口回调暂存 ${taskId}:${attemptId}`);
      } else if (callbackTarget !== '' && this.unboundInbox.stage({
        type: 'announcement',
        targetId: callbackTarget,
        rawText,
        ...(emotion === undefined ? {} : { emotion }),
        ...(query === undefined ? {} : { query }),
        ...(meta === undefined ? {} : { meta }),
      })) {
        this.writeLog(
          `  后台    扇出创建窗口回调按目标暂存 ${taskId}:${attemptId}@${callbackTarget}`,
        );
      }
      return;
    }
    // R6.2：Cascade 在 `inner.reply()` 之前就预分配了 `(taskId, attemptId)`；
    // 此时账本里还没有 task/attempt（或只有尚未确认 `delegated` 的重试副本），
    // 早到的信封/目标回调必须先按该身份暂存，等 adopt 落盘后重放。
    if (this.hasPreassignedExternalHandoff(taskId, attemptId)
      && (task === undefined
        || attempt === undefined
        || attempt.binding === undefined
        || attempt.binding.delegated !== true)
      && !this.isReplayingEnvelope(taskId, attemptId)) {
      const stagedEvent: UnboundHostEvent = {
        type: 'announcement',
        taskId,
        attemptId,
        ...(callbackTarget === '' ? {} : { targetId: callbackTarget }),
        rawText,
        ...(emotion === undefined ? {} : { emotion }),
        ...(query === undefined ? {} : { query }),
        ...(meta === undefined ? {} : { meta }),
      };
      if (this.unboundInbox.stage(stagedEvent)) {
        this.writeLog(`  后台    回调先于 handoff 到达，暂存 ${taskId}:${attemptId}`);
      } else if (callbackTarget !== '' && this.unboundInbox.stage({
        type: 'announcement',
        targetId: callbackTarget,
        rawText,
        ...(emotion === undefined ? {} : { emotion }),
        ...(query === undefined ? {} : { query }),
        ...(meta === undefined ? {} : { meta }),
      })) {
        this.writeLog(`  后台    扇出兄弟早到回调按目标暂存 ${taskId}:${attemptId}@${callbackTarget}`);
      }
      return;
    }
    if (task === undefined) {
      this.writeLog(`  后台    回调指向未知任务 ${taskId}，仅审计`);
      return;
    }
    if (attempt === undefined) {
      this.writeLog(`  后台    回调指向未知尝试 ${taskId}:${attemptId}，仅审计`);
      return;
    }
    // S3.2：同父扇出的兄弟信封仍可能带父任务 `(taskId, attemptId)`。只有
    // `fanoutSiblings`（或重启后按账本绑定的唯一精确匹配）按宿主 callbackTarget
    // 命中的兄弟才换路由；未知/伪造 target/child 不改路由，继续按原身份严格校验。
    // 先换路由再校验 activeAttempt：父任务重试后旧父 attempt 已失活，但仍在跑的
    // 兄弟带旧父身份回调必须仍能命中兄弟自己的活动 attempt。
    const siblingRef = this.routeFanoutSibling(
      taskId,
      attemptId,
      callbackTarget,
      callbackChild,
      attempt.binding,
    );
    if (siblingRef !== undefined) {
      taskId = siblingRef.taskId;
      attemptId = siblingRef.attemptId;
      task = ledger.get(taskId);
      attempt = task?.attempts.find((entry) => entry.attemptId === attemptId);
      if (task === undefined || attempt === undefined) {
        this.writeLog(`  后台    扇出兄弟任务缺失 ${taskId}:${attemptId}，仅审计`);
        return;
      }
      if (task.activeAttemptId !== attemptId) {
        this.writeLog(`  后台    回调属于旧尝试 ${taskId}:${attemptId}，仅审计`);
        return;
      }
    } else if (task.activeAttemptId !== attemptId) {
      this.writeLog(`  后台    回调属于旧尝试 ${taskId}:${attemptId}，仅审计`);
      return;
    }
    if (task === undefined || attempt === undefined) {
      this.writeLog(`  后台    回调缺少任务身份 ${taskId}:${attemptId}，仅审计`);
      return;
    }
    if (attempt.supersededBy !== undefined) {
      this.writeLog(`  后台    回调属于已取代尝试 ${taskId}:${attemptId}，仅审计`);
      return;
    }
    const awaitingNative = (attempt.state === 'completed' || attempt.state === 'failed')
      && isAttemptAwaitingSpeech(ledger, { taskId, attemptId }, { includeSilent: true });
    if (attempt.state !== 'running'
      && attempt.state !== 'unknown'
      && !awaitingNative) {
      this.writeLog(`  后台    回调尝试状态 ${attempt.state} 不接受结果，仅审计`);
      return;
    }
    const binding = attempt.binding;
    if (binding === undefined || (binding.delegated !== true && attempt.state === 'running')) {
      // S15.1 / R2-H6 / R6.4：回调可能早于 runner 返回与 bindHandoff 落盘（含重试副本
      // `delegated: false`）。只有本进程里 `execute` 还没返回的那条 attempt 才暂存；
      // 其余运行中未确认委派拒绝结算，而崩溃恢复为 `unknown` 的重试若带完整身份与
      // 目标/child 匹配仍允许收尾（保留既有恢复契约）。
      const local = this.findLocalAttempt(taskId, attemptId);
      if (!this.isReplayingEnvelope(taskId, attemptId)
        && local !== undefined
        && local.phase.kind === 'running_local'
        && local.controller !== null) {
        const stagedEvent: UnboundHostEvent = {
          type: 'announcement',
          taskId,
          attemptId,
          ...(targetId === undefined ? {} : { targetId }),
          rawText,
          ...(emotion === undefined ? {} : { emotion }),
          ...(query === undefined ? {} : { query }),
          ...(meta === undefined ? {} : { meta }),
        };
        if (this.unboundInbox.stage(stagedEvent)) {
          this.writeLog(`  后台    早到回调暂存 ${taskId}:${attemptId}（等 handoff 落盘后复核）`);
        } else if (callbackTarget !== '' && this.unboundInbox.stage({
          type: 'announcement',
          targetId: callbackTarget,
          rawText,
          ...(emotion === undefined ? {} : { emotion }),
          ...(query === undefined ? {} : { query }),
          ...(meta === undefined ? {} : { meta }),
        })) {
          this.writeLog(`  后台    扇出兄弟早到回调按目标暂存 ${taskId}:${attemptId}@${callbackTarget}`);
        }
        return;
      }
      this.writeLog(
        binding === undefined
          ? `  后台    回调缺少持久 handoff ${taskId}:${attemptId}，仅审计`
          : `  后台    回调 handoff 尚未确认 ${taskId}:${attemptId}，仅审计`,
      );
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
    const spoken = speakable(body, undefined, emotion, (line) => this.writeLog(line));
    if (spoken.clean.trim() === '') {
      this.writeLog('  后台    外部播报为空，忽略');
      return;
    }
    if (awaitingNative) {
      const candidate = findAwaitingSpeechCandidates(ledger, { includeSilent: true })
        .find((entry) => entry.taskId === taskId && entry.attemptId === attemptId);
      if (candidate === undefined) {
        this.writeLog(`  后台    回调缺少待播候选 ${taskId}:${attemptId}，仅审计`);
        return;
      }
      if (candidate.targetId !== binding.asyncTargetId) {
        this.writeLog(`  后台    回调 target 不匹配 ${taskId}:${attemptId}，仅审计`);
        return;
      }
      if (this.settleNativeAwaitingSpeech(candidate, spoken, query, meta)) {
        // Phase B 正文已入队：兄弟路由索引到这里才可摘除。
        this.dropFanoutSibling({ taskId, attemptId });
      }
      return;
    }
    const status = resolveEvidenceStatus(meta, callbackTarget);
    // S3-6：主任务若已被宿主标签精化（内存或持久化 binding.childLabel），精化查询优先于旧回调 query；
    // 未精化任务保持既有口径：账本结果按 incoming ?? local.query，本地汇报用 local.query。
    const local = this.findLocalAttempt(taskId, attemptId);
    const refinedQuery = this.refinedQueryOf(local, attempt);
    const effectiveQuery = refinedQuery !== undefined
      ? refinedQuery
      : (query === undefined || query === '' ? (local?.query ?? task.query) : query);
    const result: PersistedExecutionResult = {
      attemptId,
      status,
      summary: spoken.verbatim ? clipSummary(spoken.clean, SUMMARY_LIMIT) : spoken.clean,
      ...(spoken.verbatim ? { verbatim: spoken.clean } : {}),
      speech: spoken.clean,
      emotion: spoken.emotion,
      ...(spoken.canonicalUser === undefined ? {} : { canonicalUser: spoken.canonicalUser }),
      ...(effectiveQuery === '' ? {} : { query: effectiveQuery }),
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
    // 结果已落账且播报已入队（或静默按既定规则不播）：兄弟路由索引可及时清理。
    this.dropFanoutSibling({ taskId, attemptId });
    const announcement = recorded.announcement;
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
              refinedQuery ?? local.query,
              spoken,
              local.turnNo,
              attemptId,
              announcement,
            );
        this.writeLog(
          `  后台    异步回调${status === 'failed' ? '失败' : '完成'} ${taskId}:${attemptId}`,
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
      effectiveQuery,
      spoken,
      undefined,
      attemptId,
      announcement,
    );
    this.writeLog(`  后台    外部回调完成 ${taskId}:${attemptId}`);
    this.deliver(report);
  }

  /** 信封自报身份只能与宿主元信息互补，不能覆盖已有且不同的值（R6.4）。 */
  private envelopeMetaMatches(
    meta: AnnounceMeta | undefined,
    envelope: TaskResultEnvelope,
  ): boolean {
    if (meta === undefined) return true;
    if (meta.taskId !== undefined && meta.taskId !== '' && meta.taskId !== envelope.taskId) {
      return false;
    }
    if (meta.attemptId !== undefined
      && meta.attemptId !== ''
      && meta.attemptId !== envelope.attemptId) {
      return false;
    }
    if (meta.childId !== undefined && meta.childId !== '' && meta.childId !== envelope.childId) {
      return false;
    }
    return true;
  }

  /**
   * S15.5 / R2-M4：账本受限兼容路径。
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
    if (isProgressOnlyAnnouncement(meta)) {
      this.writeLog('  后台    中间进度回调不结算任何账本尝试，仅审计');
      return;
    }
    // U4-S3：单目标自发轮优先采用命中该目标的结构化条目正文；无命中时 body 一字不改。
    const structuredBody = structuredSpeechForTarget(meta, targetId);
    // [Med #11] 结构化条目可能只剩 `[VERBATIM]` / 原意等标签（清洗后为空）；只有清洗后
    // 仍有正文才采用它，否则必须回退 body，绝不能因结构化条目为空连 body 一起跳过。
    const structuredSpoken = structuredBody === undefined
      ? undefined
      : speakable(structuredBody, undefined, emotion, (line) => this.writeLog(line));
    const bodySpoken = speakable(body, undefined, emotion, (line) => this.writeLog(line));
    const normalizedTargetForReport = (targetId ?? '').trim();
    const allReportItemsForThisTarget = meta?.reportItems !== undefined
      && meta.reportItems.length > 0
      && meta.reportItems.every((entry) =>
        Array.isArray(entry.targetIds)
        && entry.targetIds.some((id) => id.trim() === normalizedTargetForReport));
    // 若整轮结构化条目都归属当前单目标，且渲染后的 body 以其正文开头并带了后续确认句
    //（`renderVoiceReport` 追加的 `needs_confirm` / `[原意]` 头），保留完整 bodySpoken。
    const spoken = structuredSpoken !== undefined && structuredSpoken.clean.trim() !== ''
      ? (allReportItemsForThisTarget && bodySpoken.clean.startsWith(`${structuredSpoken.clean}\n`)
        ? bodySpoken
        : structuredSpoken)
      : bodySpoken;
    if (spoken.clean.trim() === '') {
      this.writeLog('  后台    外部播报为空，忽略');
      return;
    }
    const normalizedTarget = (targetId ?? '').trim();
    if (normalizedTarget === '') {
      this.writeLog('  后台    无信封回调缺少显式宿主目标，仅审计（不按文本重合或 FIFO 猜测）');
      return;
    }
    const callbackChild = (meta?.childId ?? '').trim();
    const candidates = this.handedOffTasks().filter((task) => {
      const taskAttemptId = attemptIdOf(task);
      const persisted = ledger.get(task.taskId);
      const entry = persisted?.attempts.find(
        (attempt) => attempt.attemptId === taskAttemptId,
      );
      if (entry?.binding?.asyncTargetId !== normalizedTarget) return false;
      // meta 带了 child 时必须是同一条可续作绑定的 child；伪造/错配一律拒收。
      if (
        callbackChild !== ''
        && entry?.binding?.kind === 'continuable_subagent'
        && callbackChild !== entry?.binding?.childId
      ) {
        return false;
      }
      return this.isCompatibleLedgerTask(task);
    });
    const extraRunning = this.countLedgerRunningForTarget(
      normalizedTarget,
      new Set(candidates.map((task) => task.taskId)),
    );
    // 优先匹配非静默待播候选：已终态的静默任务绝不进入 Outbox，因此不能干扰
    // 同一 target 被后续非静默任务复用时的归属唯一性；仅当既无运行中又无非静默
    // 候选时，才按静默 Phase A 吸收。
    const audibleNatives = findAwaitingSpeechCandidates(ledger, {
      targetId: normalizedTarget,
    });
    const totalAudible = candidates.length + extraRunning + audibleNatives.length;
    if (totalAudible === 0) {
      const silentNatives = findAwaitingSpeechCandidates(ledger, {
        targetId: normalizedTarget,
        includeSilent: true,
      });
      if (silentNatives.length === 1) {
        this.settleNativeAwaitingSpeech(silentNatives[0]!, spoken, query, meta);
        return;
      }
      if (silentNatives.length > 1) {
        this.writeLog(`  后台    静默原生结算 ${normalizedTarget}（不播报）`);
        return;
      }
      // 早于 bindHandoff 落盘到达的无信封回调：在途轮次内先按目标暂存，绑定后重放。
      if (!this.isReplayingTargetAnnouncement(normalizedTarget)
        && (this.hasInFlightTurn() || this.pendingFanoutParents.size > 0)) {
        const stagedEvent: UnboundHostEvent = {
          type: 'announcement',
          targetId: normalizedTarget,
          rawText: body,
          ...(emotion === undefined ? {} : { emotion }),
          ...(query === undefined ? {} : { query }),
          ...(meta === undefined ? {} : { meta }),
        };
        if (this.unboundInbox.stage(stagedEvent)) {
          this.writeLog(
            `  后台    无信封回调早于 handoff 到达，暂存 announcement:${normalizedTarget}`,
          );
        }
        return;
      }
    }
    if (totalAudible !== 1) {
      this.writeLog(
        `  后台    无信封回调目标 ${normalizedTarget} 对应 ${candidates.length} 条运行中、${extraRunning} 条账本运行中与 ${audibleNatives.length} 条原生预结算，仅审计（不猜测）`,
      );
      return;
    }
    if (audibleNatives.length === 1) {
      // Phase B：原生 Phase A 已把 attempt 落成终态，直接由共享账本推导唯一候选。
      this.settleNativeAwaitingSpeech(audibleNatives[0]!, spoken, query, meta);
      return;
    }
    const target = candidates[0];
    if (target === undefined) {
      this.writeLog('  后台    无信封回调无法唯一归属，仅审计');
      return;
    }
    const targetAttemptId = attemptIdOf(target);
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
    const refinedQuery = this.refinedQueryOf(target, attempt);
    const resultQuery = refinedQuery !== undefined
      ? refinedQuery
      : (query === undefined || query === '' ? target.query : query);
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
      `  后台    无信封回调${status === 'failed' ? '失败' : '完成'} ${target.taskId}:${targetAttemptId}`,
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
   * 当前 epoch 里同目标、已委派且仍 running 的账本任务数（排除已知本地候选）。
   *
   * 用于把「外部直接写进共享账本的同目标运行中任务」也算进归属歧义：只要还有
   * 一条这样的执行，Phase B 就不得在多个候选里挑一个播报。
   */
  private countLedgerRunningForTarget(
    targetId: string,
    excludeTaskIds: ReadonlySet<string>,
  ): number {
    let count = 0;
    for (const task of this.ledger.list()) {
      if (excludeTaskIds.has(task.taskId)) continue;
      const active = task.attempts.find(
        (entry) => entry.attemptId === task.activeAttemptId,
      );
      if (active === undefined) continue;
      if (active.processEpoch !== this.ledger.processEpoch) continue;
      if (active.state !== 'running') continue;
      if (active.supersededBy !== undefined) continue;
      // 正在 `bindHandoff` 同步订阅窗口里尚未推进到 `handed_off` 的本地任务不计为账本外运行候选，
      // 让无信封回调先按早到事件暂存，等主任务推进并精化查询后再重放。
      const local = this.findTaskByIdentity(task.taskId, active.attemptId);
      if (local !== undefined && local.phase.kind === 'running_local') continue;
      const binding = active.binding;
      if (binding === undefined || binding.delegated !== true) continue;
      if (binding.asyncTargetId === targetId) count += 1;
    }
    return count;
  }

  /**
   * S8.1c：该目标是否已有一条未被取代的 completed/failed attempt，且正文已被
   * 认领为口播（`speechEnqueued`）。用于在合批里跳过已由定时回退、更早 Phase B
   * 或本轮正文播过的目标；Outbox 公告是否还在不影响判定。
   */
  private hasAnnouncedTerminalForTarget(targetId: string): boolean {
    let persisted: ReturnType<BackgroundTaskLedgerV2['list']> = [];
    try {
      persisted = this.ledger.list();
    } catch (err) {
      this.writeLog(`  后台    合批回调读取已播目标失败 ${targetId}：${errorText(err)}`);
      return false;
    }
    for (const task of persisted) {
      for (const attempt of task.attempts) {
        if (task.activeAttemptId !== attempt.attemptId) continue;
        if (attempt.supersededBy !== undefined) continue;
        if (attempt.state !== 'completed' && attempt.state !== 'failed') continue;
        const binding = attempt.binding;
        if (binding === undefined || binding.delegated !== true) continue;
        if (binding.asyncTargetId !== targetId && binding.childId !== targetId) continue;
        if (attempt.speechEnqueued === true) return true;
      }
    }
    return false;
  }

  /**
   * S7.3 / S16.3：同一自发轮的多条终局 evidences 按 targetId 确定性合批结算。
   *
   * 每个 targetId 先找唯一 running 匹配；没有 running 时再找账本里已完成 Phase A、
   * 等正文的唯一候选。running 结果逐条 `recordResult(..., { enqueue: false })`，
   * 原生候选不再写账；最后只产出一条带全部 sourceRefs 的 N:1 公告并只播报一次。
   */
  private settleLedgerEvidenceBatch(
    rawText: string,
    emotion: string | undefined,
    query: string | undefined,
    terminal: TerminalEvidences,
    meta: AnnounceMeta | undefined,
  ): void {
    const ledger = this.ledger;
    const spoken = speakable(rawText, undefined, emotion, (line) => this.writeLog(line));
    if (spoken.clean.trim() === '') {
      this.writeLog('  后台    外部播报为空，忽略');
      return;
    }
    const matches: BatchMatch[] = [];
    /** C11-01：running 但已认领的目标；只写 Phase A，不进公告 sourceRefs。 */
    const claimedRunningMatches: BatchMatch[] = [];
    let silentSkipped = 0;
    let alreadyAnnouncedSkipped = 0;
    const seenTasks = new Set<string>();
    // 尚未绑定任何执行身份的目标先收集；整批暂存、整批返回，避免只结算一半。
    const unboundTargets: string[] = [];
    const canStageUnbound = !this.replayingUnbound
      && (this.hasInFlightTurn() || this.pendingFanoutParents.size > 0);
    for (const targetId of terminal.targetIds) {
      const status = terminal.statuses.get(targetId) ?? 'completed';
      const runningCandidates = this.handedOffTasks().filter((task) => {
        const taskAttemptId = attemptIdOf(task);
        const persisted = ledger.get(task.taskId);
        const entry = persisted?.attempts.find(
          (attempt) => attempt.attemptId === taskAttemptId,
        );
        if (entry?.binding?.asyncTargetId !== targetId) return false;
        return this.isCompatibleLedgerTask(task);
      });
      // D9 预检：running 但已认领的目标不再进入本批，避免硬闸拒绝整批。
      const runningTaskIds = new Set(runningCandidates.map((task) => task.taskId));
      const claimedRunningCandidates = runningCandidates.filter((task) => {
        const taskAttemptId = attemptIdOf(task);
        const entry = ledger.get(task.taskId)?.attempts.find(
          (attempt) => attempt.attemptId === taskAttemptId,
        );
        return entry?.speechEnqueued === true;
      });
      const running = runningCandidates.filter((task) => {
        const taskAttemptId = attemptIdOf(task);
        const entry = ledger.get(task.taskId)?.attempts.find(
          (attempt) => attempt.attemptId === taskAttemptId,
        );
        return entry?.speechEnqueued !== true;
      });
      const extraRunning = this.countLedgerRunningForTarget(targetId, runningTaskIds);
      // 优先查非静默待播候选，避免旧静默任务在目标复用时制造伪歧义；
      // 仅当该目标既无运行中又无非静默候选时，允许跳过纯静默 Phase A 兄弟。
      const natives = findAwaitingSpeechCandidates(ledger, { targetId });
      // C11-01：已认领的 running 目标不得拖死整批。仅当该目标除它以外没有
      // running / 账本 running / 原生候选时，才作为已过滤目标结束预检；否则
      // 仍按原歧义规则仅审计，绝不吞掉同目标的其它候选。
      if (claimedRunningCandidates.length > 0) {
        const claimedTask = claimedRunningCandidates[0];
        if (
          running.length > 0
          || extraRunning > 0
          || natives.length > 0
          || claimedRunningCandidates.length !== 1
          || claimedTask === undefined
        ) {
          this.writeLog(
            `  后台    合批回调目标 ${targetId} 对应 ${running.length} 条运行中、${claimedRunningCandidates.length} 条已认领运行中、${extraRunning} 条账本运行中与 ${natives.length} 条原生预结算，仅审计（不猜测）`,
          );
          return;
        }
        const claimedAttemptId = attemptIdOf(claimedTask);
        const claimedPersisted = ledger.get(claimedTask.taskId);
        const claimedAttempt = claimedPersisted?.attempts.find(
          (entry) => entry.attemptId === claimedAttemptId,
        );
        if (
          claimedPersisted === undefined
          || claimedAttempt === undefined
          || claimedPersisted.activeAttemptId !== claimedAttemptId
          || claimedAttempt.state !== 'running'
          || claimedAttempt.cancelRequested === true
          || claimedAttempt.deferredResult !== undefined
          || claimedAttempt.result !== undefined
        ) {
          this.writeLog(`  后台    合批回调目标 ${targetId} 的已认领运行尝试不可结算，仅审计`);
          return;
        }
        if (seenTasks.has(claimedTask.taskId)) {
          this.writeLog(`  后台    合批回调多个目标指向同一个任务 ${claimedTask.taskId}，仅审计`);
          return;
        }
        seenTasks.add(claimedTask.taskId);
        claimedRunningMatches.push({
          targetId,
          task: claimedTask,
          taskId: claimedTask.taskId,
          attemptId: claimedAttemptId,
          status,
          native: false,
          queryText: claimedTask.query,
          source: claimedTask.source,
          silent: claimedTask.silent,
          ...(claimedTask.turnNo === undefined ? {} : { turnNo: claimedTask.turnNo }),
        });
        continue;
      }
      if (extraRunning === 0 && running.length === 0 && natives.length === 0) {
        const silentNatives = findAwaitingSpeechCandidates(ledger, {
          targetId,
          includeSilent: true,
        });
        if (silentNatives.length > 0) {
          silentSkipped += 1;
          continue;
        }
        // S8.1c：该目标已由更早的 Phase B / 定时回退播报过。跳过它并保留
        // 同批其余待播目标，避免一条已播目标把整批结算拖死。
        if (this.hasAnnouncedTerminalForTarget(targetId)) {
          alreadyAnnouncedSkipped += 1;
          continue;
        }
        if (canStageUnbound) {
          unboundTargets.push(targetId);
          continue;
        }
      }
      if (extraRunning > 0 || running.length + extraRunning + natives.length !== 1) {
        this.writeLog(
          `  后台    合批回调目标 ${targetId} 对应 ${running.length} 条运行中、${extraRunning} 条账本运行中与 ${natives.length} 条原生预结算，仅审计（不猜测）`,
        );
        return;
      }
      if (running.length === 1) {
        const task = running[0];
        if (task === undefined) return;
        const attemptId = attemptIdOf(task);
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
        // D9 预检：running 但仍已认领的目标不再进入本批，避免硬闸拒绝整批。
        if (attempt.speechEnqueued === true) {
          alreadyAnnouncedSkipped += 1;
          continue;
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
      if (native === undefined) return;
      if (seenTasks.has(native.taskId)) {
        this.writeLog(
          `  后台    合批回调多个目标指向同一个任务 ${native.taskId}，仅审计`,
        );
        return;
      }
      seenTasks.add(native.taskId);
      const local = this.findTaskByIdentity(native.taskId, native.attemptId);
      matches.push({
        targetId,
        ...(local === undefined ? {} : { task: local }),
        taskId: native.taskId,
        attemptId: native.attemptId,
        status: native.status,
        native: true,
        queryText: local?.query ?? native.query,
        source: local?.source ?? native.task.source,
        silent: native.silent,
        ...(local?.turnNo === undefined ? {} : { turnNo: local.turnNo }),
      });
    }
    // 绑定尚未落盘的合批公告必须整条按目标暂存：等全部目标绑定后由 replay 重新
    // 走同一入口，避免先到的目标被单独结算、后到的目标丢失。
    if (unboundTargets.length > 0) {
      for (const targetId of unboundTargets) {
        if (this.unboundInbox.stage({
          type: 'announcement',
          targetId,
          rawText,
          ...(emotion ? { emotion } : {}),
          ...(query ? { query } : {}),
          ...(meta ? { meta } : {}),
        })) {
          this.writeLog(`  后台    合批回调早于绑定到达，暂存 announcement:${targetId}`);
        }
      }
      return;
    }
    if (
      matches.length
      + claimedRunningMatches.length
      + silentSkipped
      + alreadyAnnouncedSkipped < 2
    ) {
      this.writeLog('  后台    合批回调终局目标不足两条，仅审计');
      return;
    }
    if (matches.length === 0 && claimedRunningMatches.length === 0) {
      this.writeLog('  后台    合批回调全部为静默原生结算，不播报');
      return;
    }
    const summary = spoken.verbatim
      ? clipSummary(spoken.clean, SUMMARY_LIMIT)
      : spoken.clean;
    const hasDistinctBatchQueries = new Set(
      matches.map((match) => match.queryText.trim()).filter((text) => text !== ''),
    ).size > 1;
    const resultFor = (match: BatchMatch): PersistedExecutionResult => {
      const keepOwnQuery = hasDistinctBatchQueries || match.task?.queryRefined === true;
      const resolvedQuery = keepOwnQuery
        ? (match.queryText !== '' ? match.queryText : (query ?? ''))
        : (query === undefined || query === '' ? match.queryText : query);
      return {
        attemptId: match.attemptId,
        status: match.status,
        summary,
        ...(spoken.verbatim ? { verbatim: spoken.clean } : {}),
        emotion: spoken.emotion,
        ...(spoken.canonicalUser === undefined ? {} : { canonicalUser: spoken.canonicalUser }),
        query: resolvedQuery,
      };
    };
    const recorded: BatchMatch[] = [];
    let partialBatch = false;
    // C11-01：已认领的 running 目标也落 Phase A，避免整批被它拖住而永久停在 running。
    for (const match of claimedRunningMatches) {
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
      this.completeBatchLocally(
        recorded,
        claimedRunningMatches.length > 0 ? 'batch_all_claimed' : 'batch_all_silent',
        summary,
      );
      return;
    }
    // U4-S3：结构化 `voice_report` 至少有一条命中本批实际结算目标时，按条目拆成
    // 独立公告逐项入队/交付；没有任何条目命中时 100% 保持既有 N:1 合批语义。
    const structuredItems = meta?.reportItems;
    if (structuredItems !== undefined && structuredItems.length > 0) {
      const settledTargets = new Set(
        settled.map((match) => match.targetId.trim()).filter((targetId) => targetId !== ''),
      );
      const hitsSettledTarget = structuredItems.some((candidate) => {
        const item = candidate as unknown;
        if (item === null || typeof item !== 'object') return false;
        const targetIds = (item as StructuredReportItem).targetIds;
        return Array.isArray(targetIds)
          && targetIds.some((targetId) =>
            typeof targetId === 'string' && settledTargets.has(targetId.trim()));
      });
      if (hitsSettledTarget) {
        // [Med #13] 幂等键只看本组是否含已认领的运行目标，取代笼统的整批计数。
        const claimedKeys = new Set(
          claimedRunningMatches.map((match) => `${match.taskId}:${match.attemptId}`),
        );
        this.settleStructuredBatchItems({
          settled,
          recorded,
          reportItems: structuredItems,
          emotion,
          spoken,
          summary,
          batchKey: terminal.batchKey,
          claimedKeys,
        });
        return;
      }
    }
    const combinedQuery = combineQueryTexts(settled.map((match) => match.queryText));
    // 已播目标被跳过时不能沿用完整合批幂等键：那条键对应的公告并不存在，
    // 沿用会与「上一次完整合批」冲突并吞掉本批剩余目标。
    const enqueueKey = partialBatch
      || alreadyAnnouncedSkipped > 0
      || claimedRunningMatches.length > 0
      ? undefined
      : terminal.batchKey;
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
        requireUnclaimed: true,
      });
    } catch (err) {
      if (err instanceof SpeechAlreadyClaimedError) {
        // C11-02（Neon 方案 A）：入队前被并发认领。只审计、不 report、不 deliver；
        // 取本批未认领、非静默兄弟，取消逐条回退计时器后只挂一条整批兜底。
        this.writeLog(
          `  后台    合批播报已认领 ${err.taskId}:${err.attemptId}（不重复入队、不交付）`,
        );
        const unclaimedNonSilentRefs: AttemptRef[] = [];
        const seenRefs = new Set<string>();
        for (const match of settled) {
          if (match.silent) continue;
          const key = `${match.taskId}:${match.attemptId}`;
          if (seenRefs.has(key)) continue;
          const persistedAttempt = ledger.get(match.taskId)?.attempts.find(
            (entry) => entry.attemptId === match.attemptId,
          );
          if (persistedAttempt?.speechEnqueued === true) continue;
          seenRefs.add(key);
          unclaimedNonSilentRefs.push({
            taskId: match.taskId,
            attemptId: match.attemptId,
          });
        }
        if (unclaimedNonSilentRefs.length > 0) {
          this.scheduleBatchSpeechFallback(
            unclaimedNonSilentRefs,
            settled,
            spoken,
            summary,
            combinedQuery,
          );
        } else {
          this.writeLog('  后台    合批硬闸拒绝后无未认领非静默兄弟，不挂兜底');
        }
        this.completeBatchLocally(recorded, 'batch_speech_claimed', summary);
        return;
      }
      this.writeLog(`  后台    合批播报入队失败：${errorText(err)}`);
      this.completeBatchLocally(recorded, 'batch_enqueue_failed', summary);
      return;
    }
    if (announcement === undefined) return;
    // 合批正文已入队（覆盖全部 settled 的 sourceRefs），Phase B 不再需要兄弟索引。
    for (const match of settled) {
      this.clearNativeFallback(match.taskId, match.attemptId);
      this.dropFanoutSibling({ taskId: match.taskId, attemptId: match.attemptId });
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
      `  后台    合批回调完成 ${settled.length} 条（含原生预结算）`,
    );
    this.deliver(report);
  }

  /**
   * U4-S3：按结构化条目归组入 Outbox、逐组交付。
   *
   * 先按命中目标（含目标集重叠的连通分量）归组：引用同一目标的多条独立事实合并
   * 成同一条公告，绝不因已覆盖而静默丢弃。每条只认宿主 `targetIds` 反查到的本批
   * `settled` 目标（绝不认模型文本自报的 `taskId` / `attemptId`），独立幂等键来自
   * 本批 `batchKey` + 本组 `sourceRefs`，且本组不含已认领运行目标。
   * 单组撞 `SpeechAlreadyClaimedError` 只跳过已认领目标，同轮其余未认领条目照常
   * 入队并交付；最后对本批未被任何已成功条目覆盖的非静默目标兜底，确保零漏播：
   * 有未归属条目正文时用它覆盖全部未覆盖目标；没有未归属正文（正文已被显式条目
   * 占用）时只兜底非原生 running 目标，被遗漏的原生 Phase A 兄弟保留自身回退。
   */
  private settleStructuredBatchItems(input: {
    readonly settled: readonly BatchMatch[];
    readonly recorded: readonly BatchMatch[];
    readonly reportItems: readonly StructuredReportItem[];
    readonly emotion: string | undefined;
    readonly spoken: Spoken;
    readonly summary: string;
    readonly batchKey: string | undefined;
    readonly claimedKeys: ReadonlySet<string>;
  }): void {
    const ledger = this.ledger;
    const byTarget = new Map<string, BatchMatch[]>();
    for (const match of input.settled) {
      if (match.silent) continue;
      const targetId = match.targetId.trim();
      if (targetId === '') continue;
      const bucket = byTarget.get(targetId);
      if (bucket === undefined) {
        byTarget.set(targetId, [match]);
        continue;
      }
      if (!bucket.some((entry) =>
        entry.taskId === match.taskId && entry.attemptId === match.attemptId)) {
        bucket.push(match);
      }
    }
    const matchKey = (match: BatchMatch): string => `${match.taskId}:${match.attemptId}`;
    const coveredKeys = new Set<string>();
    const finalizedKeys = new Set<string>();
    const unattributedSpeeches: string[] = [];
    const finishRecorded = (
      matches: readonly BatchMatch[],
      primary: BatchMatch,
      report: BackgroundTaskReport,
      queryText: string,
    ): void => {
      // 原生预结算条目已在执行层收口，这里只推进本批真正写账的 running 匹配。
      for (const match of matches) {
        if (!input.recorded.includes(match)) continue;
        const key = matchKey(match);
        if (finalizedKeys.has(key)) continue;
        finalizedKeys.add(key);
        this.finishRunningBatchMatch(
          match,
          match === primary ? queryText : undefined,
          match === primary ? report : undefined,
          input.summary,
        );
      }
    };
    // [High #5] 先把结构化条目按命中目标归组：引用同一目标（或目标集有重叠）的
    // 多条独立事实必须合并进同一条公告。绝不能因 `coveredKeys` 已覆盖就静默丢掉
    // 后一条事实，也不能把同组目标拆成多条公告重复补播。
    const groups: StructuredSpeechGroup[] = [];
    let factSeq = 0;
    for (const candidate of input.reportItems) {
      const item = candidate as unknown;
      if (item === null || typeof item !== 'object') continue;
      const entry = item as StructuredReportItem;
      const itemSpeech = typeof entry.speech === 'string' ? entry.speech : '';
      const targets = Array.isArray(entry.targetIds)
        ? entry.targetIds
          .map((targetId) => (typeof targetId === 'string' ? targetId.trim() : ''))
          .filter((targetId) => targetId !== '')
        : [];
      if (targets.length === 0) {
        // 无宿主目标的自由文本只作为未覆盖目标的兜底素材，绝不据此拆目标。
        const cleaned = speakable(itemSpeech, undefined, input.emotion, (line) => this.writeLog(line));
        if (cleaned.clean.trim() !== '') unattributedSpeeches.push(cleaned.clean);
        continue;
      }
      const matched: BatchMatch[] = [];
      const seenMatches = new Set<string>();
      for (const targetId of targets) {
        for (const match of byTarget.get(targetId) ?? []) {
          const key = matchKey(match);
          if (seenMatches.has(key)) continue;
          seenMatches.add(key);
          matched.push(match);
        }
      }
      if (matched.length === 0) continue;
      for (const match of matched) {
        if (!match.silent) continue;
        // 纯静默命中：只标记已覆盖并摘掉回退计时器，零入队、零播报。
        coveredKeys.add(matchKey(match));
        this.clearNativeFallback(match.taskId, match.attemptId);
        this.dropFanoutSibling({ taskId: match.taskId, attemptId: match.attemptId });
      }
      const nonSilent = matched.filter((match) => !match.silent);
      if (nonSilent.length === 0) continue;
      const seq = factSeq;
      factSeq += 1;
      // 与先前的某一组有重叠（同一可续作目标被复用）时，把这条正文并入**第一组**，
      // 并补齐该组尚未包含的新 `ref`；再把被这条事实连通的其它组按连通分量合并，
      // 保证合并后的每组两两不相交。
      let groupIndex = -1;
      for (let index = 0; index < groups.length; index += 1) {
        const group = groups[index];
        if (group === undefined) continue;
        if (group.matches.some((existing) =>
          nonSilent.some((match) => matchKey(existing) === matchKey(match)))) {
          groupIndex = index;
          break;
        }
      }
      if (groupIndex < 0) {
        groups.push({ matches: [...nonSilent], facts: [{ seq, speech: itemSpeech }] });
        continue;
      }
      const group = groups[groupIndex];
      if (group === undefined) continue;
      for (const match of nonSilent) {
        if (group.matches.some((existing) => matchKey(existing) === matchKey(match))) continue;
        group.matches.push(match);
      }
      group.facts.push({ seq, speech: itemSpeech });
      for (let index = groups.length - 1; index > groupIndex; index -= 1) {
        const other = groups[index];
        if (other === undefined) continue;
        if (!other.matches.some((existing) =>
          group.matches.some((match) => matchKey(existing) === matchKey(match)))) continue;
        for (const match of other.matches) {
          if (group.matches.some((existing) => matchKey(existing) === matchKey(match))) continue;
          group.matches.push(match);
        }
        group.facts.push(...other.facts);
        groups.splice(index, 1);
      }
    }
    for (const group of groups) {
      const nonSilentMatches = group.matches;
      if (nonSilentMatches.length === 0) continue;
      const joinedSpeech = group.facts
        .slice()
        .sort((left, right) => left.seq - right.seq)
        .map((fact) => fact.speech)
        .join('\n');
      const itemSpoken = speakable(
        joinedSpeech,
        undefined,
        input.emotion,
        (line) => this.writeLog(line),
      );
      // 清洗后为空：不标记覆盖，交未覆盖兜底接住这些目标。
      if (itemSpoken.clean.trim() === '') continue;
      const sourceRefs: AttemptRef[] = nonSilentMatches.map((match) => ({
        taskId: match.taskId,
        attemptId: match.attemptId,
      }));
      const itemQuery = combineQueryTexts(nonSilentMatches.map((match) => match.queryText));
      // [Med #13] 只在本组不含已认领运行目标时才使用整批幂等键。
      const itemKey = input.batchKey !== undefined
        && !nonSilentMatches.some((match) => input.claimedKeys.has(matchKey(match)))
        ? `${input.batchKey}::${sourceRefs
          .map((ref) => `${ref.taskId}:${ref.attemptId}`)
          .sort()
          .join(',')}`
        : undefined;
      let announcement: PersistedAnnouncement;
      try {
        announcement = enqueueWithConflictScope(ledger.outbox, {
          sourceRefs,
          ...(itemKey === undefined ? {} : { idempotencyKey: itemKey }),
          payload: {
            speech: itemSpoken.clean,
            summary: itemSpoken.verbatim
              ? clipSummary(itemSpoken.clean, SUMMARY_LIMIT)
              : itemSpoken.clean,
            ...(itemSpoken.verbatim ? { verbatim: itemSpoken.clean } : {}),
            ...(itemSpoken.emotion === '' ? {} : { emotion: itemSpoken.emotion }),
            ...(itemQuery === '' ? {} : { query: itemQuery }),
          },
          requireUnclaimed: true,
        });
      } catch (err) {
        if (err instanceof SpeechAlreadyClaimedError) {
          // 单组硬闸拒绝只跳过已认领目标；同组内仍未认领的兄弟留给兜底，绝不中止循环。
          this.writeLog(
            `  后台    结构化条目播报已认领 ${err.taskId}:${err.attemptId}（跳过该组，不阻塞同轮其余条目）`,
          );
          coveredKeys.add(`${err.taskId}:${err.attemptId}`);
          continue;
        }
        this.writeLog(`  后台    结构化条目播报入队失败：${errorText(err)}`);
        continue;
      }
      for (const match of nonSilentMatches) {
        coveredKeys.add(matchKey(match));
        this.clearNativeFallback(match.taskId, match.attemptId);
        this.dropFanoutSibling({ taskId: match.taskId, attemptId: match.attemptId });
      }
      const primary = nonSilentMatches[0];
      if (primary === undefined) continue;
      const reportQuery = itemQuery === '' ? primary.queryText : itemQuery;
      const report = this.toReport(
        primary.taskId,
        primary.source,
        reportQuery,
        itemSpoken,
        primary.turnNo,
        primary.attemptId,
        {
          announceId: announcement.announceId,
          sourceRefs: announcement.sourceRefs,
        },
      );
      finishRecorded(nonSilentMatches, primary, report, reportQuery);
      this.writeLog(
        `  后台    结构化条目播报完成 ${primary.taskId}:${primary.attemptId}`,
      );
      // 幂等命中已核销公告时只收口本地任务，绝不重复 deliver 同一份汇报。
      if (announcement.status === 'pending') this.deliver(report);
    }
    // 未覆盖非静默目标零漏播兜底：优先未归属条目正文；本轮没有未归属正文时
    // 只兜底没有原生回退可等的非原生 running 目标。
    const uncovered = input.settled.filter((match) =>
      !match.silent && !coveredKeys.has(matchKey(match)));
    // S2：本轮所有结构化条目都已显式归属其它目标时，`input.spoken` 已被那些条目
    // 占用。用它认领被遗漏的原生 Phase A 兄弟，等于把别的正文错记到它名下，还会
    // 顺手清掉它自己的回退计时器，让缓存进度 / 原生 detail 永远没有机会交付。
    // 原生兄弟必须保持 `speechEnqueued === false` 与既有 Phase A 计时器，等回退
    // 到期或独立 Phase B 到达时自行交付；只有非原生 running 目标没有原生兜底。
    const preservedNatives = unattributedSpeeches.length === 0
      ? uncovered.filter((match) => match.native)
      : [];
    const fallbackTargets = unattributedSpeeches.length > 0
      ? uncovered
      : uncovered.filter((match) => !match.native);
    if (preservedNatives.length > 0) {
      this.writeLog(
        `  后台    结构化条目保留原生 Phase A 兜底 ${preservedNatives.length} 条（不并入本批正文，待回退到期或独立 Phase B 交付）`,
      );
    }
    if (fallbackTargets.length > 0) {
      const fallbackSpoken = unattributedSpeeches.length > 0
        ? speakable(
          unattributedSpeeches.join('\n'),
          undefined,
          input.emotion,
          (line) => this.writeLog(line),
        )
        : input.spoken;
      if (fallbackSpoken.clean.trim() !== '') {
        const fallbackSummary = fallbackSpoken.verbatim
          ? clipSummary(fallbackSpoken.clean, SUMMARY_LIMIT)
          : fallbackSpoken.clean;
        const deliverFallback = (
          targets: readonly BatchMatch[],
          announcement: PersistedAnnouncement,
          spoken: Spoken,
          queryText: string,
        ): void => {
          const primary = targets[0];
          if (primary === undefined) return;
          for (const match of targets) {
            coveredKeys.add(matchKey(match));
            this.clearNativeFallback(match.taskId, match.attemptId);
            this.dropFanoutSibling({ taskId: match.taskId, attemptId: match.attemptId });
          }
          const reportQuery = queryText === '' ? primary.queryText : queryText;
          const report = this.toReport(
            primary.taskId,
            primary.source,
            reportQuery,
            spoken,
            primary.turnNo,
            primary.attemptId,
            {
              announceId: announcement.announceId,
              sourceRefs: announcement.sourceRefs,
            },
          );
          finishRecorded(targets, primary, report, reportQuery);
          if (announcement.status === 'pending') this.deliver(report);
        };
        const sourceRefs: AttemptRef[] = fallbackTargets.map((match) => ({
          taskId: match.taskId,
          attemptId: match.attemptId,
        }));
        const fallbackQuery = combineQueryTexts(fallbackTargets.map((match) => match.queryText));
        // [Med #13] 只在本组不含已认领运行目标时才使用整批幂等键。
        const fallbackKey = input.batchKey !== undefined
          && !fallbackTargets.some((match) => input.claimedKeys.has(matchKey(match)))
          ? `${input.batchKey}::${sourceRefs
            .map((ref) => `${ref.taskId}:${ref.attemptId}`)
            .sort()
            .join(',')}`
          : undefined;
        let announcement: PersistedAnnouncement | undefined;
        let enqueueError: unknown = undefined;
        try {
          announcement = enqueueWithConflictScope(ledger.outbox, {
            sourceRefs,
            ...(fallbackKey === undefined ? {} : { idempotencyKey: fallbackKey }),
            payload: {
              speech: fallbackSpoken.clean,
              summary: fallbackSummary,
              ...(fallbackSpoken.verbatim ? { verbatim: fallbackSpoken.clean } : {}),
              ...(fallbackSpoken.emotion === '' ? {} : { emotion: fallbackSpoken.emotion }),
              ...(fallbackQuery === '' ? {} : { query: fallbackQuery }),
            },
            requireUnclaimed: true,
          });
        } catch (err) {
          enqueueError = err;
        }
        if (announcement !== undefined) {
          deliverFallback(fallbackTargets, announcement, fallbackSpoken, fallbackQuery);
          this.writeLog(
            `  后台    结构化条目兜底完成 ${fallbackTargets.length} 条未覆盖目标`,
          );
        } else if (enqueueError instanceof SpeechAlreadyClaimedError) {
          this.writeLog(
            `  后台    结构化条目兜底已认领 ${enqueueError.taskId}:${enqueueError.attemptId}（保留剩余未认领目标）`,
          );
          // [High #6] 硬闸只拒绝已认领的那一个，不能把同组其余未认领目标一起丢掉：
          // 按账本 `speechEnqueued` 过滤出仍待播的兄弟，立即再合入一条公告重试。
          const remainingUncovered = fallbackTargets.filter((match) => {
            const persistedAttempt = ledger.get(match.taskId)?.attempts.find(
              (entry) => entry.attemptId === match.attemptId,
            );
            return persistedAttempt?.speechEnqueued !== true;
          });
          if (remainingUncovered.length > 0) {
            const remainingRefs: AttemptRef[] = remainingUncovered.map((match) => ({
              taskId: match.taskId,
              attemptId: match.attemptId,
            }));
            const remainingQuery = combineQueryTexts(
              remainingUncovered.map((match) => match.queryText),
            );
            const remainingKey = input.batchKey !== undefined
              && !remainingUncovered.some((match) => input.claimedKeys.has(matchKey(match)))
              ? `${input.batchKey}::${remainingRefs
                .map((ref) => `${ref.taskId}:${ref.attemptId}`)
                .sort()
                .join(',')}`
              : undefined;
            let retried: PersistedAnnouncement | undefined;
            let retryError: unknown = undefined;
            try {
              retried = enqueueWithConflictScope(ledger.outbox, {
                sourceRefs: remainingRefs,
                ...(remainingKey === undefined ? {} : { idempotencyKey: remainingKey }),
                payload: {
                  speech: fallbackSpoken.clean,
                  summary: fallbackSummary,
                  ...(fallbackSpoken.verbatim ? { verbatim: fallbackSpoken.clean } : {}),
                  ...(fallbackSpoken.emotion === '' ? {} : { emotion: fallbackSpoken.emotion }),
                  ...(remainingQuery === '' ? {} : { query: remainingQuery }),
                },
                requireUnclaimed: true,
              });
            } catch (err) {
              retryError = err;
            }
            if (retried !== undefined) {
              deliverFallback(remainingUncovered, retried, fallbackSpoken, remainingQuery);
              this.writeLog(
                `  后台    结构化条目兜底二次入队完成 ${remainingUncovered.length} 条未覆盖目标`,
              );
            } else if (retryError instanceof SpeechAlreadyClaimedError) {
              this.writeLog(
                `  后台    结构化条目兜底二次入队已认领 ${retryError.taskId}:${retryError.attemptId}（挂整批兜底）`,
              );
              this.scheduleBatchSpeechFallback(
                remainingRefs,
                remainingUncovered,
                fallbackSpoken,
                fallbackSummary,
                fallbackQuery,
              );
            } else {
              this.writeLog(
                `  后台    结构化条目兜底二次入队失败：${errorText(retryError)}`,
              );
            }
          }
        } else {
          this.writeLog(`  后台    结构化条目兜底入队失败：${errorText(enqueueError)}`);
        }
      }
    }
    for (const match of input.recorded) {
      const key = matchKey(match);
      if (finalizedKeys.has(key)) continue;
      finalizedKeys.add(key);
      this.finishRunningBatchMatch(match, undefined, undefined, input.summary);
    }
  }

  /**
   * C11-02：合批硬闸拒绝后的整批兜底。
   *
   * 先取消这些未认领兄弟在原生 Phase A 时已挂的逐条回退计时器，再只挂一条
   * 整批计时器；到期用 `isAttemptSpeechPending`（缺省非静默口径）重过滤，
   * 仍待播的 refs 以 `requireUnclaimed` 入队一次并走既有 Phase B 交付。
   * 到期再次被拒只记日志后放弃，不重排；全部 refs 提前结算时由账本订阅清除。
   */
  private scheduleBatchSpeechFallback(
    refs: readonly AttemptRef[],
    matches: readonly BatchMatch[],
    spoken: Spoken,
    summary: string,
    combinedQuery: string,
  ): void {
    // 先摘掉原生 Phase A 的逐条回退，否则旧计时器会先开口，整批变成多条公告。
    for (const ref of refs) this.clearNativeFallback(ref.taskId, ref.attemptId);
    const fallbackMs = this.nativeSpeechFallbackMs;
    if (fallbackMs === undefined || this.cycle === 'disposed') return;
    const id = this.nextBatchSpeechFallbackId;
    this.nextBatchSpeechFallbackId += 1;
    let fired = false;
    let timer: Cancel | undefined;
    timer = this.clock.after(fallbackMs, () => {
      if (fired) return;
      const registration = this.batchSpeechFallbackTimers.get(id);
      if (registration !== undefined && registration.cancel !== timer) return;
      fired = true;
      this.batchSpeechFallbackTimers.delete(id);
      if (this.cycle === 'disposed') return;
      const stillUnclaimed = this.pendingBatchFallbackRefs(refs);
      if (stillUnclaimed.length === 0) return;
      let announcement: PersistedAnnouncement;
      try {
        announcement = enqueueWithConflictScope(this.ledger.outbox, {
          sourceRefs: stillUnclaimed,
          payload: {
            speech: spoken.clean,
            summary,
            ...(spoken.verbatim ? { verbatim: spoken.clean } : {}),
            ...(spoken.emotion === '' ? {} : { emotion: spoken.emotion }),
            ...(combinedQuery === '' ? {} : { query: combinedQuery }),
          },
          requireUnclaimed: true,
        });
      } catch (err) {
        if (err instanceof SpeechAlreadyClaimedError) {
          // Rei 补充：到期入队仍被拒即放弃，不重排、不 report、不 deliver；
          // 兄弟保持 Phase A，继续由 INV-4 必留候选承接后续轮次。
          this.writeLog(
            `  后台    合批兜底播报已认领 ${err.taskId}:${err.attemptId}（放弃，不重排、不交付）`,
          );
          return;
        }
        this.writeLog(`  后台    合批兜底播报入队失败：${errorText(err)}`);
        return;
      }
      const pendingKeys = new Set(
        stillUnclaimed.map((ref) => `${ref.taskId}:${ref.attemptId}`),
      );
      const primary = matches.find((match) =>
        pendingKeys.has(`${match.taskId}:${match.attemptId}`));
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
      for (const ref of stillUnclaimed) {
        this.clearNativeFallback(ref.taskId, ref.attemptId);
        this.dropFanoutSibling(ref);
      }
      this.writeLog(`  后台    合批兜底播报完成 ${stillUnclaimed.length} 条`);
      this.deliver(report);
    });
    if (!fired) {
      this.batchSpeechFallbackTimers.set(id, { refs, cancel: timer });
    }
  }

  /** 按缺省三参口径过滤合批兜底 refs；任务/attempt 消失也算不再待播。 */
  private pendingBatchFallbackRefs(refs: readonly AttemptRef[]): AttemptRef[] {
    const pending: AttemptRef[] = [];
    const epoch = this.ledger.processEpoch;
    for (const ref of refs) {
      const task = this.ledger.get(ref.taskId);
      const attempt = task?.attempts.find((entry) => entry.attemptId === ref.attemptId);
      if (task === undefined || attempt === undefined) continue;
      if (isAttemptSpeechPending(task, attempt, epoch)) pending.push(ref);
    }
    return pending;
  }

  /** 全部 refs 已认领或不再待播时立刻摘掉整批兜底计时器。 */
  private pruneBatchSpeechFallbacks(): void {
    if (this.batchSpeechFallbackTimers.size === 0) return;
    for (const [id, registration] of [...this.batchSpeechFallbackTimers]) {
      if (this.pendingBatchFallbackRefs(registration.refs).length > 0) continue;
      this.batchSpeechFallbackTimers.delete(id);
      try {
        registration.cancel();
      } catch (err) {
        this.writeLog(`  后台    合批兜底计时器取消失败 ${id}：${errorText(err)}`);
      }
    }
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
      const identity = task.identity;
      if (identity.taskId !== taskId || identity.attemptId !== attemptId) continue;
      const state = lifecycleStateOf(task.phase);
      if (state === 'running' || state === 'unknown') return task;
    }
    return undefined;
  }

  /** 按执行身份找本地记录（含已由原生 settled 推进的终态投影）。 */
  private findTaskByIdentity(taskId: string, attemptId: string): TaskRecord | undefined {
    const direct = this.tasks.get(taskId);
    if (direct !== undefined
      && direct.identity.taskId === taskId
      && direct.identity.attemptId === attemptId) {
      return direct;
    }
    for (const task of this.tasks.values()) {
      const identity = task.identity;
      if (identity.taskId === taskId && identity.attemptId === attemptId) return task;
    }
    return undefined;
  }

  /**
   * S16.3 / C1：Phase B 正文到达时，直接由账本候选只做 Outbox 入队 + 播报。
   *
   * 这里绝不再次 `recordResult`；重复通知因 attempt 已 `speechEnqueued` 不再产生候选。
   * 入队带 `requireUnclaimed` 硬闸：候选读出后若被并发认领，只记审计、不交付。
   * 入队失败时账本的 `speechEnqueued` 仍为 false，后续正文可重试。
   */
  private settleNativeAwaitingSpeech(
    entry: AwaitingSpeechCandidate,
    spoken: Spoken,
    query: string | undefined,
    meta: AnnounceMeta | undefined,
  ): boolean {
    const ledger = this.ledger;
    const local = this.findTaskByIdentity(entry.taskId, entry.attemptId);
    if (entry.silent) {
      this.writeLog(`  后台    静默原生结算 ${entry.taskId}:${entry.attemptId}（不播报）`);
      return true;
    }
    const persistedRefined = this.refinedQueryOf(local, entry.attempt, entry.task.query);
    const resultQuery = persistedRefined !== undefined
      ? persistedRefined
      : (query === undefined || query === '' ? (local?.query ?? entry.query) : query);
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
        requireUnclaimed: true,
      });
    } catch (err) {
      if (err instanceof SpeechAlreadyClaimedError) {
        // C1：候选读出后被并发认领（通用公告先到）。零 WAL、零交付，只记审计。
        this.writeLog(
          `  后台    原生结算正文已认领 ${err.taskId}:${err.attemptId}（不重复入队、不交付）`,
        );
        return false;
      }
      this.writeLog(
        `  后台    原生结算播报入队失败 ${entry.taskId}:${entry.attemptId}：${errorText(err)}`,
      );
      return false;
    }
    // Phase B 已消费这条 attempt：回退定时器与缓存进度都必须同步摘掉，
    // 否则迟到的定时器会对同一条已播 attempt 二次开口。
    this.clearNativeFallback(entry.taskId, entry.attemptId);
    const report = this.toReport(
      entry.taskId,
      local?.source ?? entry.task.source,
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
      `  后台    原生结算正文到达 ${entry.taskId}:${entry.attemptId}`,
    );
    this.deliver(report);
    return true;
  }

  /**
   * S8.1b / S2-3：原生终局落账后挂一条有界回退计时器，等主会话自发轮正文。
   *
   * `completed`：正文默认取缓存中的完整进度，仅当原生 `detail`（先按信封 fail-closed
   * 清理）明显更完整时改用 `detail`；正文为空或畸形时一律不挂计时器，绝不合成占位词。
   *
   * `failed`：忽略缓存进度，正文一律由 {@link classifyBackendError} 生成安全中文
   * 播报；即使 `detail` 缺失、为空或畸形也必能挂上回退，由定时器兜底开口。
   *
   * 静默任务与回退关闭时一律不挂计时器、不入队。
   */
  private scheduleNativeSpeechFallback(
    taskId: string,
    attemptId: string,
    silent: boolean,
    detail: string | undefined,
    status: HostSettledStatus,
  ): void {
    const fallbackMs = this.nativeSpeechFallbackMs;
    if (silent || fallbackMs === undefined || this.cycle === 'disposed') {
      this.clearNativeFallback(taskId, attemptId);
      return;
    }
    const fallbackSpoken = this.resolveNativeFallbackSpeech(taskId, attemptId, detail, status);
    if (fallbackSpoken === undefined) {
      this.clearNativeFallback(taskId, attemptId);
      return;
    }
    const key = `${taskId}:${attemptId}`;
    const existing = this.nativeSpeechFallbackTimers.get(key);
    if (existing !== undefined) {
      this.nativeSpeechFallbackTimers.delete(key);
      try {
        existing();
      } catch (err) {
        this.writeLog(`  后台    原生回退计时器取消失败 ${key}：${errorText(err)}`);
      }
    }
    let fired = false;
    let timer: Cancel | undefined;
    timer = this.clock.after(fallbackMs, () => {
      if (fired) return;
      if (timer !== undefined && this.nativeSpeechFallbackTimers.get(key) !== timer) return;
      fired = true;
      if (timer !== undefined) this.nativeSpeechFallbackTimers.delete(key);
      this.nativeProgressSpeech.delete(key);
      if (this.cycle === 'disposed') return;
      // Phase B 可能已经入队、attempt 可能已被取代/取消；只认账本里仍待播的那条。
      const candidate = findAwaitingSpeechCandidates(this.ledger, { includeSilent: false })
        .find((entry) => entry.taskId === taskId && entry.attemptId === attemptId);
      if (candidate === undefined) return;
      if (this.settleNativeAwaitingSpeech(candidate, fallbackSpoken, undefined, undefined)) {
        this.dropFanoutSibling({ taskId, attemptId });
      }
    });
    if (!fired) {
      this.nativeSpeechFallbackTimers.set(key, timer);
    }
  }

  /**
   * 解析原生终局回退正文。
   *
   * `completed` 保持 S8.1b 契约：畸形信封 fail-closed，返回 `undefined`；
   * 有缓存进度时默认用缓存，仅当清理后的终局 `detail` 明显更完整（至少两倍长、
   * 不短于 40 字且未被缓存包含）才改用 `detail`，保住多项汇总不丢前几项（S4-2/S8.1a）。
   * `failed` 不读缓存进度，先按结构化/已知后端错误分类生成中文口播；若归为 `unknown`
   * 且 `detail` 是干净合法的中文人话说明（不含 `request_id`/堆栈等机器噪声），保留
   * 原生清理后的中文说明（兼容 S8.1b）；其余（缺失/空串/畸形信封/纯英文或带 `request_id`）
   * 一律退回 `BACKEND_FAILURE_SPEECH.unknown`。
   */
  private resolveNativeFallbackSpeech(
    taskId: string,
    attemptId: string,
    detail: string | undefined,
    status: HostSettledStatus,
  ): Spoken | undefined {
    if (status === 'failed') {
      const classified = classifyBackendError(detail);
      if (classified.category !== 'unknown') {
        return speakable(classified.userSpeech, undefined, undefined, (line) => this.writeLog(line));
      }
      const cleanDetail = this.parseCleanNativeDetail(taskId, attemptId, detail);
      // 仅对显式带人设情绪标签且无机器诊断噪声的中文口播说明透传（兼容 S8.1b）；
      // 一切未标注的原始失败详情（含中英混杂错误如「调用失败 Unauthorized」）统一走分类口播。
      if (
        cleanDetail !== undefined
        && cleanDetail.emotion !== undefined
        && /[\u3400-\u9fff]/u.test(cleanDetail.clean)
        && !/\b(?:request_id|trace_id|stack|exception|error\s*code|unauthorized|forbidden|bad\s*request|not\s*found|http\s*\d{3}|(?:status|code|errno)\s*[:=]\s*\S+)\b|https?:\/\/|\{[^}]*"[^"]+"\s*:/i
          .test(cleanDetail.clean)
      ) {
        return cleanDetail;
      }
      return speakable(classified.userSpeech, undefined, undefined, (line) => this.writeLog(line));
    }
    const cached = this.nativeProgressSpeech.get(`${taskId}:${attemptId}`);
    const cleanDetail = this.parseCleanNativeDetail(taskId, attemptId, detail);
    if (cached !== undefined && cached.clean.trim() !== '') {
      // S8.1a 的默认胜者是缓存进度：只有终局 detail 明显更完整（至少两倍长、
      // 不短于 40 字、且未被缓存包含）时才改用它，避免截断尾段或短句反超完整汇总。
      if (
        cleanDetail !== undefined
        && cleanDetail.clean.length >= cached.clean.length * 2
        && cleanDetail.clean.length >= 40
        && !cached.clean.includes(cleanDetail.clean)
      ) {
        return cleanDetail;
      }
      return cached;
    }
    return cleanDetail;
  }

  /** 解析单条原生 `detail`（剥离合法信封与情绪标签；空串或畸形信封 fail-closed 返回 `undefined`）。 */
  private parseCleanNativeDetail(
    taskId: string,
    attemptId: string,
    detail: string | undefined,
  ): Spoken | undefined {
    if (typeof detail !== 'string' || detail.trim() === '') return undefined;
    let body: string;
    const withoutBom = detail.replace(/^\uFEFF/u, '');
    if (withoutBom.trimStart().startsWith('【TASK_RESULT】')) {
      const envelope = parseTaskResultEnvelope(detail);
      if (envelope === null || envelope.taskId !== taskId || envelope.attemptId !== attemptId) {
        return undefined;
      }
      body = envelope.body;
    } else {
      const bare = stripBareTaskEnvelopeForSpeech(detail);
      if (!bare.matched && hasBareTaskEnvelopeHeader(detail)) return undefined;
      body = bare.matched ? bare.body : detail;
    }
    const spoken = speakable(body, undefined, undefined, (line) => this.writeLog(line));
    return spoken.clean.trim() === '' ? undefined : spoken;
  }

  /** 取消某条执行身份的回退计时器并删除缓存进度；幂等。 */
  private clearNativeFallback(taskId: string, attemptId: string): void {
    const key = `${taskId}:${attemptId}`;
    const timer = this.nativeSpeechFallbackTimers.get(key);
    if (timer !== undefined) {
      this.nativeSpeechFallbackTimers.delete(key);
      try {
        timer();
      } catch (err) {
        this.writeLog(`  后台    原生回退计时器取消失败 ${key}：${errorText(err)}`);
      }
    }
    this.nativeProgressSpeech.delete(key);
  }

  /** 原生 settled 已由账本确认终态，本地相位按同一次事件推进。 */
  private applyPhase(task: TaskRecord, event: BusTaskEvent): boolean {
    return this.advance(task, event);
  }

  /** 丢弃某条执行尝试的收件箱条目（只匹配信封身份，不碰按目标暂存的条目）。 */
  private dropUnboundForAttempt(task: TaskRecord, reason: string): void {
    const attemptId = attemptIdOf(task);
    // 扇出父任务的早到兄弟信封也按父身份暂存；父任务自己超时/离开活跃态时
    // 不能连带丢掉仍在跑的兄弟事件（兄弟映射还在，重放时仍能确定性路由）。
    if (this.hasFanoutSiblings(task.taskId, attemptId)) return;
    const dropped = this.unboundInbox.dropFor(
      { taskId: task.taskId, attemptId },
      reason,
    );
    if (dropped > 0) {
      this.writeLog(
        `  后台    未绑定事件丢弃 ${task.taskId}:${attemptId} ${dropped} 条（${reason}）`,
      );
    }
  }

  /**
   * 绑定落盘后重放早到事件：先 `settled` / `cancelled`（保持相对到达顺序），
   * 再 `announcement`，各组内部维持 FIFO。
   *
   * 早到的无信封公告若抢在原生结算前面重放，会因还没有可匹配的执行身份被丢弃；
   * 先把终局事件放前面，公告才有机会按已落盘的绑定重放。
   *
   * 每步都重新检查释放：重放中可能触发 `dispose()`，后续条目不得再动账本。
   */
  private isReplayingNative(
    type: 'settled' | 'cancelled',
    kind: 'job' | 'continuable_subagent',
    targetId: string,
  ): boolean {
    const current = this.replayingEvent;
    return current !== null
      && current.type === type
      && current.event.kind === kind
      && current.event.targetId.trim() === targetId;
  }

  private isReplayingEnvelope(taskId: string, attemptId: string): boolean {
    const current = this.replayingEvent;
    return current !== null
      && current.type === 'announcement'
      && (current.taskId?.trim() ?? '') === taskId
      && (current.attemptId?.trim() ?? '') === attemptId;
  }

  private isReplayingTargetAnnouncement(targetId: string): boolean {
    const current = this.replayingEvent;
    return current !== null
      && current.type === 'announcement'
      && ((current.taskId?.trim() ?? '') === '' || (current.attemptId?.trim() ?? '') === '')
      && (current.targetId?.trim() ?? '') === targetId;
  }

  private replayUnboundEvents(events: readonly UnboundHostEvent[]): void {
    const previous = this.replayingEvent;
    // filter 保持原数组相对顺序，等价于稳定的两段分组。
    const ordered = [
      ...events.filter((item) => item.type !== 'announcement'),
      ...events.filter((item) => item.type === 'announcement'),
    ];
    try {
      this.replayingUnbound = true;
      for (const item of ordered) {
        if (this.isDisposed()) break;
        this.replayingEvent = item;
        if (item.type === 'settled') {
          this.settleNativeExecution(item.event);
          continue;
        }
        if (item.type === 'cancelled') {
          this.cancelNativeExecution(item.event);
          continue;
        }
        this.ingestExternalAnnouncement(
          item.rawText,
          item.emotion,
          item.query,
          item.targetId,
          item.meta,
        );
      }
    } finally {
      this.replayingEvent = previous;
      this.replayingUnbound = false;
    }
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
    const attemptId = attemptIdOf(task);
    const spoken: Spoken = {
      clean: result.verbatim ?? result.speech ?? result.summary,
      emotion: result.emotion === undefined ? DEFAULT_EMOTION : asEmotion(result.emotion),
      verbatim: result.verbatim !== undefined,
      ...(result.canonicalUser === undefined ? {} : { canonicalUser: result.canonicalUser }),
    };
    this.dropUnboundForAttempt(task, reason);
    const terminalEvent: BusTaskEvent = result.status === 'completed'
      ? { type: 'complete' }
      : { type: 'fail' };
    if (!this.advance(task, terminalEvent)) return;
    this.dropTurn(task);
    this.clearUnboundInboxIfIdle();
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

  /** 扇出索引键：父任务的执行身份。 */
  private fanoutKey(taskId: string, attemptId: string): string {
    return `${taskId}:${attemptId}`;
  }

  /** 这条父任务是否仍有已登记的扇出兄弟（父任务自己离场时不清它们）。 */
  private hasFanoutSiblings(taskId: string, attemptId: string): boolean {
    const siblings = this.fanoutSiblings.get(this.fanoutKey(taskId, attemptId));
    return siblings !== undefined && siblings.size > 0;
  }

  private registerFanoutSibling(
    parent: TaskRecord,
    targetId: string,
    sibling: AttemptRef,
  ): void {
    const key = this.fanoutKey(parent.taskId, attemptIdOf(parent));
    const siblings = this.fanoutSiblings.get(key) ?? new Map<string, AttemptRef>();
    siblings.set(targetId, sibling);
    this.fanoutSiblings.set(key, siblings);
  }

  /**
   * 兄弟进入终态后摘掉自己的索引；父任务离场**不能**清兄弟映射，
   * 否则早到信封会失去确定性路由依据。
   */
  private dropFanoutSibling(ref: AttemptRef): void {
    for (const [key, siblings] of this.fanoutSiblings) {
      for (const [targetId, sibling] of siblings) {
        if (sibling.taskId !== ref.taskId || sibling.attemptId !== ref.attemptId) continue;
        siblings.delete(targetId);
      }
      if (siblings.size === 0) this.fanoutSiblings.delete(key);
    }
  }

  /**
   * 是否仍处于「父绑定完成、兄弟尚未全部登记」的同步重入窗口。
   *
   * 回调目标等于已绑定的父目标、或已能确定性命中已登记兄弟时放行；其余带父
   * 身份、目标却是尚未登记兄弟的回调必须先暂存，等窗口关闭后统一重放。
   */
  private shouldStageDuringFanoutWindow(
    taskId: string,
    attemptId: string,
    callbackTarget: string,
    callbackChild: string | undefined,
  ): boolean {
    if (callbackTarget === '') return false;
    if (!this.pendingFanoutParents.has(this.fanoutKey(taskId, attemptId))) return false;
    if (this.isReplayingEnvelope(taskId, attemptId)) return false;
    const task = this.ledger.get(taskId);
    const attempt = task?.attempts.find((entry) => entry.attemptId === attemptId);
    const binding = attempt?.binding;
    if (binding !== undefined && callbackTarget === binding.asyncTargetId) {
      // S3：父任务仍在 `bindHandoff` 同步订阅窗口、尚未 `advance(..., 'handoff')` 时
      // 必须先暂存回调，等主任务推进并精化查询后再重放，绝不提前结算导致兄弟被取消。
      const localParent = this.findTaskByIdentity(taskId, attemptId);
      return localParent !== undefined && localParent.phase.kind === 'running_local';
    }
    // 窗口内只认已经完成 handoff 登记的内存兄弟；账本回退扫描留给重启恢复，
    // 不能在这里把「刚 bind 完、createFanoutSibling 还没推进完」的兄弟提前放行。
    const sibling = this.fanoutSiblings
      .get(this.fanoutKey(taskId, attemptId))
      ?.get(callbackTarget);
    const local = sibling === undefined
      ? undefined
      : this.findTaskByIdentity(sibling.taskId, sibling.attemptId);
    const siblingReady = sibling !== undefined
      && (local === undefined
        || local.phase.kind === 'handed_off'
        || local.phase.kind === 'unknown'
        || isTerminalBusPhase(local.phase));
    if (siblingReady) {
      return this.routeFanoutSibling(
        taskId,
        attemptId,
        callbackTarget,
        callbackChild,
        binding,
        false,
      ) === undefined;
    }
    return true;
  }

  /**
   * 把仍带父任务 `(taskId, attemptId)` 的回调确定性换到同父兄弟任务。
   *
   * 只认索引表里以宿主 `callbackTarget` 精确命中的唯一兄弟，并复核账本活动
   * attempt、绑定目标与（可续作）child；未知或伪造 target/child 一律不改路由，
   * 交给后续严格校验 fail-closed。
   *
   * 仅信任当前进程明确同轮扇出登记的 `fanoutSiblings` 索引：绝不凭同 query / 同 session
   * 跨任务猜测兄弟关系，避免重复提问时一条任务的回调误结另一条无关任务。
   */
  private routeFanoutSibling(
    parentTaskId: string,
    parentAttemptId: string,
    callbackTarget: string,
    callbackChild: string | undefined,
    parentBinding: PersistedHandoffBinding | undefined,
    _allowLedgerFallback = false,
  ): AttemptRef | undefined {
    if (callbackTarget === '' || parentBinding === undefined) return undefined;
    if (callbackTarget === parentBinding.asyncTargetId) return undefined;
    const sibling = this.fanoutSiblings
      .get(this.fanoutKey(parentTaskId, parentAttemptId))
      ?.get(callbackTarget);
    if (sibling === undefined) return undefined;
    const task = this.ledger.get(sibling.taskId);
    const attempt = task?.attempts.find((entry) => entry.attemptId === sibling.attemptId);
    if (task === undefined || attempt === undefined) return undefined;
    if (task.activeAttemptId !== sibling.attemptId) return undefined;
    const binding = attempt.binding;
    if (binding === undefined || binding.asyncTargetId !== callbackTarget) return undefined;
    if (binding.kind === 'continuable_subagent') {
      if (callbackChild === undefined || callbackChild === '' || callbackChild !== binding.childId) {
        return undefined;
      }
    }
    return sibling;
  }

  /**
   * 兄弟建账/绑定失败时定向收尾已启动的宿主目标，绝不无参全停误杀其他兄弟。
   */
  private cancelOrphanedTarget(
    taskId: string,
    attemptId: string | undefined,
    target: AsyncDispatchTarget,
    reason: string,
  ): void {
    try {
      this.runner.cancelRunning?.(reason, {
        taskId,
        ...(attemptId ? { attemptId } : {}),
        phase: 'handed_off',
        asyncTargetId: target.targetId,
        ...(target.childId ? { asyncChildId: target.childId } : {}),
        asyncKind: target.kind,
      });
    } catch (err) {
      this.writeLog(
        `  后台    孤儿宿主目标取消失败 ${taskId}:${target.targetId}：${errorText(err)}`,
      );
    }
  }

  /**
   * 为 `targets[1..N-1]` 建一条独立兄弟任务：`ledger.create → start → bindHandoff`
   * 严格 1 task ↔ 1 attempt ↔ 1 target，再按既有容量/超时策略接进本地投影。
   *
   * 任何一步失败都只影响这条兄弟；已建好的父/其他兄弟保持原样。失败路径必须
   * 定向取消已经启动的宿主目标，不能留下无人认领的孤儿任务。
   */
  private createFanoutSibling(
    parent: TaskRecord,
    target: AsyncDispatchTarget,
    asyncDshSessionId: string | undefined,
    fallbackQuery: string = parent.query,
  ): AttemptRef | undefined {
    if (this.cycle === 'disposed') {
      // ADR-0006：dispose 绝不取消已启动的宿主目标，仅停止本地跟踪。
      return undefined;
    }
    const req: BackgroundTaskRequest = {
      ...(parent.turnNo === undefined ? {} : { turnNo: parent.turnNo }),
      // S3-4：兄弟任务优先用宿主给的独立标签；缺失时才回退父任务的原始查询。
      query: normalizeDispatchLabel(target.label) ?? fallbackQuery,
      source: parent.source,
      ...(parent.image === undefined ? {} : { image: parent.image }),
      ...(parent.note === undefined ? {} : { note: parent.note }),
      ...(parent.utterancePcm === undefined ? {} : { utterancePcm: parent.utterancePcm }),
      ...(parent.asrContext === undefined ? {} : { asrContext: parent.asrContext }),
      ...(parent.silent ? { silent: true } : {}),
    };
    let sibling: TaskRecord;
    try {
      sibling = this.create(req);
    } catch (err) {
      this.writeLog(`  后台    扇出兄弟创建失败（${target.targetId}）：${errorText(err)}`);
      this.cancelOrphanedTarget(
        parent.taskId,
        attemptIdOf(parent),
        target,
        'async_sibling_create_failed',
      );
      return undefined;
    }
    const attemptId = attemptIdOf(sibling);
    try {
      this.ledger.start(sibling.taskId, attemptId);
    } catch (err) {
      this.writeLog(`  后台    扇出兄弟账本 start 失败 ${sibling.taskId}：${errorText(err)}`);
      try {
        this.ledger.markUnknown(sibling.taskId, attemptId, 'async_sibling_start_failed');
      } catch (markErr) {
        this.writeLog(
          `  后台    扇出兄弟 start 失败后 unknown 写入失败 ${sibling.taskId}:${attemptId}：${errorText(markErr)}`,
        );
      }
      this.cancelOrphanedTarget(
        sibling.taskId,
        attemptId,
        target,
        'async_sibling_start_failed',
      );
      return undefined;
    }
    this.tasks.set(taskKeyOf(sibling), sibling);
    this.writeLog(
      `  后台    扇出兄弟入队 ${sibling.taskId} ${sibling.source} target=${target.targetId}`,
    );
    this.emitLifecycle({ type: 'queued', ...this.taskLifecycle(sibling) });
    if (this.isDisposed()) return undefined;
    if (!this.advance(sibling, { type: 'start' })) {
      this.cancelOrphanedTarget(
        sibling.taskId,
        attemptId,
        target,
        'async_sibling_start_transition_failed',
      );
      return undefined;
    }
    this.emitLifecycle({ type: 'running', ...this.taskLifecycle(sibling) });
    if (this.isDisposed()) return undefined;
    try {
      this.ledger.bindHandoff(sibling.taskId, attemptId, {
        kind: target.kind,
        asyncTargetId: target.targetId,
        delegated: true,
        ...(target.kind === 'continuable_subagent' && target.childId !== undefined
          ? { childId: target.childId }
          : {}),
        ...(target.parentSessionId === undefined
          ? {}
          : { parentSessionId: target.parentSessionId }),
        ...(asyncDshSessionId === undefined ? {} : { dshSessionId: asyncDshSessionId }),
      });
    } catch (err) {
      this.writeLog(
        `  后台    扇出兄弟 handoff 落盘失败 ${sibling.taskId}:${attemptId}：${errorText(err)}`,
      );
      this.recordUnknown(
        sibling,
        attemptId,
        'async_sibling_handoff_failed',
        '  后台    扇出兄弟 handoff 失败后 unknown 写入失败',
      );
      this.cancelOrphanedTarget(
        sibling.taskId,
        attemptId,
        target,
        'async_sibling_handoff_failed',
      );
      return undefined;
    }
    // 先登记映射再跑容量淘汰：父任务可能在这一步被 expire，父身份下暂存的
    // 兄弟信封不能被 `dropUnboundForAttempt` 连带清掉。
    const ref = { taskId: sibling.taskId, attemptId };
    this.registerFanoutSibling(parent, target.targetId, ref);
    // 与父任务同一套未决容量：超出时按既定策略淘汰最早的已移交任务。
    while (this.handedOffCount() >= this.maxAsyncPending) {
      const oldest = this.firstHandedOff();
      if (oldest === undefined) break;
      this.writeLog(
        `  后台    异步待决已满（${this.maxAsyncPending}），淘汰 ${oldest.taskId}`,
      );
      this.expireAsync(oldest);
    }
    if (this.isDisposed()) {
      // ADR-0006：dispose 只清本地映射，绝不取消已启动的宿主目标。
      this.dropFanoutSibling(ref);
      return undefined;
    }
    if (!this.advance(sibling, { type: 'handoff', asyncTargetId: target.targetId })) {
      this.writeLog(`  后台    扇出兄弟相位推进失败 ${sibling.taskId}`);
      this.dropFanoutSibling(ref);
      this.cancelOrphanedTarget(
        sibling.taskId,
        attemptId,
        target,
        'async_sibling_handoff_transition_failed',
      );
      return undefined;
    }
    this.armAsyncTimeout(sibling);
    return ref;
  }

  /**
   * S5-2：全部扇出兄弟落账挂表后，按「主目标 → 兄弟」顺序投影初始阶段词。
   *
   * 建账循环中途不得同步触发 `onProgress`：订阅者可能在第一条进度里 `dispose()`，
   * 此时兄弟尚未落账，定向取消会误杀已启动的宿主目标（ADR-0006：dispose 不取消）。
   */
  private emitFanoutHandoffProgress(
    primary: { readonly task: TaskRecord; readonly kind: 'job' | 'continuable_subagent' } | undefined,
    siblings: readonly {
      readonly ref: AttemptRef;
      readonly target: AsyncDispatchTarget;
    }[],
  ): void {
    if (this.isDisposed()) return;
    if (primary !== undefined) {
      this.emitHandoffProgress(primary.task, primary.kind);
    }
    for (const { ref, target } of siblings) {
      if (this.isDisposed()) return;
      const siblingTask = this.findTaskByIdentity(ref.taskId, ref.attemptId);
      if (siblingTask !== undefined) {
        this.emitHandoffProgress(siblingTask, target.kind);
      }
    }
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
   * 按 `taskId` 三相选择性取消单条任务，不触碰兄弟任务。
   *
   * - `queued`：只确认这一条的账本取消并摘出队列，绝不碰宿主/正在跑的兄弟；
   * - `running_local`：只 abort 这条任务自己的 controller，再向宿主确认；
   * - `handed_off` / `unknown`：从账本 handoff 读目标身份后定向调用宿主，
   *   缺目标或宿主拒绝时回滚账本取消请求（fail-closed），绝不无参全停。
   */
  cancelTask(taskId: string, reason = 'user_cancel'): CancelTaskResult {
    if (this.cycle === 'disposed') {
      return { taskId, status: 'rejected', reason: 'disposed' };
    }
    const key = taskId.trim();
    if (key === '') return { taskId, status: 'not_found' };

    const rawLocal = this.tasks.get(key);
    const persisted = this.readPersistedTask(key);
    if (rawLocal === undefined && persisted === undefined) {
      return { taskId, status: 'not_found' };
    }
    const activeAttemptId = persisted?.activeAttemptId;
    const activeAttempt = activeAttemptId === undefined
      ? undefined
      : persisted?.attempts.find((entry) => entry.attemptId === activeAttemptId);
    // 账本已切换到新重试 attempt 时，旧本地终态投影不能遮盖新活跃尝试。
    const local = rawLocal !== undefined
      && activeAttemptId !== undefined
      && attemptIdOf(rawLocal) !== activeAttemptId
      ? undefined
      : rawLocal;
    const attemptId = local === undefined ? activeAttempt?.attemptId : attemptIdOf(local);
    const query = local?.query ?? persisted?.query;
    const resultBase = {
      taskId,
      ...(attemptId === undefined ? {} : { attemptId }),
      ...(query === undefined ? {} : { query }),
    };

    if (activeAttempt !== undefined) {
      const terminal = alreadyCancelledStatus(activeAttempt.state);
      if (terminal !== undefined) return { ...resultBase, status: terminal };
    }
    if (local !== undefined) {
      const terminal = alreadyCancelledStatus(local.phase.kind);
      if (terminal !== undefined) return { ...resultBase, status: terminal };
    }
    if (local?.phase.kind === 'cancelling') {
      return {
        ...resultBase,
        status: 'rejected',
        phase: 'cancelling',
        reason: 'already_cancelling',
      };
    }
    if (attemptId === undefined) {
      return { ...resultBase, status: 'rejected', reason: 'missing_attempt' };
    }

    let requested = false;
    try {
      requested = this.ledger.requestCancel(key, attemptId, reason) === true;
    } catch (err) {
      this.writeLog(`  后台    选择性取消请求失败 ${key}:${attemptId}：${errorText(err)}`);
    }
    if (!requested) {
      const state = this.readAttemptState(key, attemptId);
      const terminal = alreadyCancelledStatus(state);
      if (terminal !== undefined) return { ...resultBase, status: terminal };
      return {
        ...resultBase,
        status: 'rejected',
        ...(local === undefined ? {} : { phase: local.phase.kind }),
        reason: 'cancel_rejected',
      };
    }

    if (local === undefined) {
      return this.cancelLedgerOnlyTask(
        key,
        { taskId, attemptId, ...(query === undefined ? {} : { query }) },
        activeAttempt,
        reason,
      );
    }
    return this.cancelKnownTask(local, activeAttempt, reason, {
      taskId,
      attemptId,
      ...(query === undefined ? {} : { query }),
    });
  }

  /**
   * 账本里有、本地投影已不在（总线外续作重试等）的尝试：只能按账本相位收敛。
   * 没有本地 controller 可 abort，`running` 且无 handoff 目标时拒绝，绝不盲杀。
   */
  private cancelLedgerOnlyTask(
    key: string,
    base: { readonly taskId: string; readonly attemptId: string; readonly query?: string },
    attempt: PersistedAttemptV2 | undefined,
    reason: string,
  ): CancelTaskResult {
    const attemptId = base.attemptId;
    if (attempt?.state === 'queued') {
      try {
        this.ledger.confirmCancelled(key, attemptId, reason);
        return { ...base, status: 'cancelled', phase: 'queued' };
      } catch (err) {
        this.writeLog(`  后台    选择性取消确认失败 ${key}:${attemptId}：${errorText(err)}`);
        this.rollbackCancelRequest(key, attemptId, 'cancel_confirm_failed');
        return { ...base, status: 'rejected', phase: 'queued', reason: 'cancel_confirm_failed' };
      }
    }
    const phase: 'handed_off' | 'unknown' | 'running_local' = attempt?.state === 'unknown'
      ? 'unknown'
      : attempt?.binding === undefined ? 'running_local' : 'handed_off';
    if (phase === 'running_local' || typeof this.runner.cancelRunning !== 'function') {
      this.rollbackCancelRequest(key, attemptId, 'cancel_target_missing');
      return { ...base, status: 'rejected', phase, reason: 'cancel_target_missing' };
    }
    const target = this.buildCancelTarget(key, attemptId, phase, attempt);
    if (target === undefined) {
      this.rollbackCancelRequest(key, attemptId, 'cancel_target_missing');
      return { ...base, status: 'rejected', phase, reason: 'cancel_target_missing' };
    }
    try {
      this.runner.cancelRunning(reason, target);
    } catch (err) {
      this.rollbackCancelRequest(key, attemptId, 'cancel_refused_by_host');
      return { ...base, status: 'rejected', phase, reason: errorText(err) };
    }
    try {
      this.ledger.confirmCancelled(key, attemptId, reason);
      return { ...base, status: 'cancelled', phase };
    } catch (err) {
      this.writeLog(`  后台    选择性取消确认失败 ${key}:${attemptId}：${errorText(err)}`);
      try {
        this.ledger.markUnknown(key, attemptId, 'cancel_confirm_failed');
      } catch (markErr) {
        this.writeLog(`  后台    选择性取消确认失败后 markUnknown 失败 ${key}:${attemptId}：${errorText(markErr)}`);
      }
      return { ...base, status: 'rejected', phase, reason: 'cancel_confirm_failed' };
    }
  }

  /** 本地登记表里的任务按相位取消；兄弟任务与宿主的无参全停都不参与。 */
  private cancelKnownTask(
    task: TaskRecord,
    attempt: PersistedAttemptV2 | undefined,
    reason: string,
    base: { readonly taskId: string; readonly attemptId: string; readonly query?: string },
  ): CancelTaskResult {
    const phase = task.phase.kind;
    if (phase === 'queued') {
      try {
        this.ledger.confirmCancelled(task.taskId, base.attemptId, reason);
        return { ...base, status: 'cancelled', phase: 'queued' };
      } catch (err) {
        this.writeLog(`  后台    选择性取消确认失败 ${task.taskId}:${base.attemptId}：${errorText(err)}`);
        this.rollbackCancelRequest(task.taskId, base.attemptId, 'cancel_confirm_failed');
        return { ...base, status: 'rejected', phase: 'queued', reason: 'cancel_confirm_failed' };
      }
    }
    if (phase === 'running_local') {
      if (!this.advance(task, { type: 'cancel_requested' })) {
        this.rollbackCancelRequest(task.taskId, base.attemptId, 'phase_changed');
        return { ...base, status: 'rejected', phase, reason: 'phase_changed' };
      }
      // 只 abort 这条任务自己的 controller；确认取消后本地相位与槽位由
      // `finishCancelled` 收尾，兄弟任务不受影响。
      task.controller?.abort(reason);
      try {
        this.ledger.confirmCancelled(task.taskId, base.attemptId, reason);
      } catch (err) {
        this.writeLog(`  后台    选择性取消确认失败 ${task.taskId}:${base.attemptId}：${errorText(err)}`);
        this.recordUnknown(
          task,
          base.attemptId,
          'cancel_confirm_failed',
          '  后台    选择性取消确认失败后 markUnknown 失败',
        );
        return { ...base, status: 'rejected', phase: 'running_local', reason: 'cancel_confirm_failed' };
      }
      try {
        this.runner.cancelRunning?.(reason, {
          taskId: task.taskId,
          attemptId: base.attemptId,
          phase: 'running_local',
        });
      } catch (err) {
        // 本地已 abort 且账本已确认；宿主这一路的失败只审计，不能把已停掉的任务说成还在跑。
        this.writeLog(`  后台    选择性取消通知宿主失败 ${task.taskId}：${errorText(err)}`);
      }
      return { ...base, status: 'cancelled', phase: 'running_local' };
    }
    if (phase !== 'handed_off' && phase !== 'unknown') {
      const terminal = alreadyCancelledStatus(phase);
      return terminal === undefined
        ? { ...base, status: 'rejected', phase, reason: 'not_cancellable' }
        : { ...base, status: terminal };
    }

    if (!this.advance(task, { type: 'cancel_requested' })) {
      this.rollbackCancelRequest(task.taskId, base.attemptId, 'phase_changed');
      return { ...base, status: 'rejected', phase, reason: 'phase_changed' };
    }
    const target = this.buildCancelTarget(task.taskId, base.attemptId, phase, attempt);
    if (typeof this.runner.cancelRunning !== 'function' || target === undefined) {
      this.rejectHostCancellation(task, 'cancel_target_missing');
      return { ...base, status: 'rejected', phase, reason: 'cancel_target_missing' };
    }
    try {
      this.runner.cancelRunning(reason, target);
    } catch (err) {
      this.rejectHostCancellation(task, 'cancel_refused_by_host');
      return { ...base, status: 'rejected', phase, reason: errorText(err) };
    }
    try {
      this.ledger.confirmCancelled(task.taskId, base.attemptId, reason);
    } catch (err) {
      this.writeLog(`  后台    选择性取消确认失败 ${task.taskId}:${base.attemptId}：${errorText(err)}`);
      this.recordUnknown(
        task,
        base.attemptId,
        'cancel_confirm_failed',
        '  后台    选择性取消确认失败后 markUnknown 失败',
      );
      return { ...base, status: 'rejected', phase, reason: 'cancel_confirm_failed' };
    }
    return { ...base, status: 'cancelled', phase };
  }

  /** 从账本 active attempt 的 handoff（以及本地 handed_off 目标）构造定向取消目标。 */
  private buildCancelTarget(
    taskId: string,
    attemptId: string,
    phase: 'handed_off' | 'unknown' | 'running_local',
    attempt: PersistedAttemptV2 | undefined,
  ): BackgroundCancelTarget | undefined {
    if (phase === 'running_local') {
      return { taskId, attemptId, phase };
    }
    const boundAttempt = attempt?.attemptId === attemptId
      ? attempt
      : this.readPersistedTask(taskId)?.attempts.find((entry) => entry.attemptId === attemptId);
    const binding = boundAttempt?.binding;
    const localPhase = this.tasks.get(taskId)?.phase;
    let localTarget = '';
    if (localPhase?.kind === 'handed_off') {
      localTarget = localPhase.asyncTargetId ?? '';
    } else if (
      localPhase?.kind === 'cancelling'
      && localPhase.prior.kind === 'handed_off'
    ) {
      localTarget = localPhase.prior.asyncTargetId ?? '';
    }
    const asyncTargetId = (binding?.asyncTargetId ?? localTarget).trim();
    const asyncChildId = binding?.kind === 'continuable_subagent'
      ? binding.childId?.trim()
      : undefined;
    if (asyncTargetId === '' && (asyncChildId === undefined || asyncChildId === '')) {
      return undefined;
    }
    const resolvedTargetId = asyncTargetId === '' ? asyncChildId : asyncTargetId;
    if (resolvedTargetId === undefined || resolvedTargetId === '') return undefined;
    return {
      taskId,
      attemptId,
      phase,
      asyncTargetId: resolvedTargetId,
      ...(asyncChildId === undefined || asyncChildId === ''
        ? {}
        : { asyncChildId }),
      ...(binding?.kind === undefined ? {} : { asyncKind: binding.kind }),
    };
  }

  private readPersistedTask(taskId: string): PersistedBackgroundTaskV2 | undefined {
    try {
      return this.ledger.get(taskId);
    } catch (err) {
      this.writeLog(`  后台    选择性取消读取账本失败 ${taskId}：${errorText(err)}`);
      return undefined;
    }
  }

  private readAttemptState(
    taskId: string,
    attemptId: string,
  ): PersistentAttemptStateV2 | undefined {
    const persisted = this.readPersistedTask(taskId);
    return persisted?.attempts.find((entry) => entry.attemptId === attemptId)?.state;
  }

  private rollbackCancelRequest(taskId: string, attemptId: string, code: string): void {
    try {
      this.ledger.rejectCancel(taskId, attemptId, code);
    } catch (err) {
      this.writeLog(`  后台    选择性取消回滚失败 ${taskId}:${attemptId}：${errorText(err)}`);
    }
  }

  /** 是否存在尚未终结的已移交（`handed_off` / `unknown`）后台任务。 */
  hasHandedOffWork(): boolean {
    if (this.cycle === 'disposed') return false;
    for (const task of this.tasks.values()) {
      if (task.phase.kind === 'handed_off' || task.phase.kind === 'unknown') return true;
      if (
        task.phase.kind === 'cancelling'
        && (task.phase.prior.kind === 'handed_off' || task.phase.prior.kind === 'unknown')
      ) {
        return true;
      }
    }
    // 本地投影可能已不在（总线外续作重试）：账本里仍有已绑定 handoff 的活跃尝试也算。
    try {
      for (const task of this.ledger.list()) {
        const attempt = task.attempts.find((entry) => entry.attemptId === task.activeAttemptId);
        if (attempt === undefined || attempt.supersededBy !== undefined) continue;
        if (attempt.state !== 'running' && attempt.state !== 'unknown') continue;
        if (attempt.binding !== undefined) return true;
      }
    } catch (err) {
      this.writeLog(`  后台    读取已移交任务失败：${errorText(err)}`);
      // 账本不可读时无法排除已移交兄弟存在：fail-closed，阻止无参全停回退。
      return true;
    }
    return false;
  }

  /**
   * 设备重连、对话轮次从 1 重新编号时调用。可重复调用。
   *
   * 已完成的 `turnNo` 若一直留在登记表里，新会话的第 1–N 轮会被当成重复任务丢掉。
   * 只推进代际：在跑的和还在排队的继续跑，不取消，也不释放总线。
   * 账本未 prune 的任务不得被会话换代从投影中删掉。
   */
  resetSession(): void {
    this.clearUnboundInboxIfIdle();
    this.sessionEpoch = nextEpoch(this.sessionEpoch);
  }

  /**
   * 连接断开时调用。幂等。
   *
   * 只停「还往这条连接上送汇报」。在途的 dsh 轮次不在这里 `cancelRunning`：
   * 作业可能还会自己跑完，结果留给离线补播。dispose 不是用户取消（S15.3），
   * 所以不 abort、不向账本写取消，持久状态原样留给下次启动。
   */
  dispose(): void {
    if (!this.moveCycle('disposed')) return;
    this.unsubscribeLedger();
    // S15.3 / R2-H8：dispose 不是用户取消。不 requestCancel /
    // confirmCancelled / rejectCancel，不写结果，也不 abort 在途执行；
    // 账本里的 attempt 保持原状态（running 由下次启动收为 unknown）。
    this.abandonTasksForDispose();
    this.fanoutSiblings.clear();
    this.pendingFanoutParents.clear();
    this.externalHandoffs.clear();
    this.unboundInbox.clear('dispose');
    // S8.3：释放只清内存里的回退计时器与缓存进度，不写账本、不改 attempt 状态。
    for (const [key, cancel] of this.nativeSpeechFallbackTimers) {
      try {
        cancel();
      } catch (err) {
        this.writeLog(`  后台    原生回退计时器取消失败 ${key}：${errorText(err)}`);
      }
    }
    this.nativeSpeechFallbackTimers.clear();
    for (const [id, registration] of this.batchSpeechFallbackTimers) {
      try {
        registration.cancel();
      } catch (err) {
        this.writeLog(`  后台    合批兜底计时器取消失败 ${id}：${errorText(err)}`);
      }
    }
    this.batchSpeechFallbackTimers.clear();
    this.nativeProgressSpeech.clear();
    this.writeLog('  后台    已释放');
  }

  /**
   * 释放时只清本地追踪：计时器、早到暂存与登记表都要收干净，但绝不写账。
   * 在途 attempt 的持久状态原样留在账本里，等下次启动按 epoch 收 unknown。
   *
   * S5-3：放弃追踪前按相位统计未终结任务，只写一条结构化审计日志；空总线
   * 静默，重复 `dispose()` 由吸收态挡住，不会重复打印。
   */
  private abandonTasksForDispose(): void {
    let total = 0;
    const phases: Record<string, number> = {};
    const taskIds: string[] = [];
    for (const task of this.tasks.values()) {
      this.clearAsyncTimer(task);
      this.dropUnboundForAttempt(task, 'dispose');
      task.controller = null;
      const kind = task.phase.kind;
      if (kind === 'queued'
        || kind === 'running_local'
        || kind === 'handed_off'
        || kind === 'cancelling'
        || kind === 'unknown') {
        total += 1;
        phases[kind] = (phases[kind] ?? 0) + 1;
        taskIds.push(task.taskId);
      }
    }
    this.tasks.clear();
    if (total > 0) {
      this.writeLog(
        `  后台    释放时移交未终结任务 ${JSON.stringify({ total, phases, taskIds })}`,
      );
    }
  }

  private deadHandle(req: BackgroundTaskRequest): BackgroundTaskHandle {
    this.seq += 1;
    const silent = isSilentRequest(req);
    return {
      taskId: `rejected-${this.seq}`,
      turnNo: req.turnNo,
      source: req.source,
      silent,
      deduplicated: false,
      accepted: false,
      state: () => 'cancelled',
    };
  }

  private create(
    req: BackgroundTaskRequest,
    preassigned?: { readonly taskId: string; readonly attemptId: string },
  ): TaskRecord {
    const silent = isSilentRequest(req);
    const taskId = preassigned?.taskId.trim() ?? '';
    const attemptId = preassigned?.attemptId.trim() ?? '';
    const created = this.ledger.create({
      ...(taskId === '' ? {} : { taskId }),
      ...(attemptId === '' ? {} : { attemptId }),
      query: req.query,
      source: req.source,
      silent,
    });
    const identity = makeLedgerIdentity(created.taskId, created.attemptId);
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
      startedUnboundSeq: this.unboundInbox.currentSeq(),
    };
  }

  private toHandle(task: TaskRecord, deduplicated: boolean): BackgroundTaskHandle {
    const identity = lifecycleIdentityFields(task.identity);
    return {
      taskId: identity.taskId,
      attemptId: identity.attemptId,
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
   * - 收件箱里的信封条目只在 running_local 有效，转入 handed_off 时保留待重放；
   * - asyncTimer 只在 handed_off / cancelling{prior:handed_off}。
   */
  private afterPhaseChange(task: TaskRecord, prior: BusTaskPhase): void {
    const next = task.phase;
    if (
      prior.kind === 'running_local'
      && next.kind !== 'running_local'
      && next.kind !== 'handed_off'
    ) {
      this.dropUnboundForAttempt(task, 'left_running_local');
    }
    if (!phaseHasLocalExecution(next)) task.controller = null;
    if (!phaseHasHandoff(next)) this.clearAsyncTimer(task);
    // 兄弟进入终态后摘掉自己的索引；原生 settled 只是 Phase A，正文仍可能带着
    // 父身份迟到，必须等待播正文真正入队后才摘。未知仍可被迟到回调结算，因此保留。
    if (next.kind === 'cancelled'
      || (isTerminalBusPhase(next)
        && !isAttemptAwaitingSpeech(
          this.ledger,
          { taskId: task.taskId, attemptId: attemptIdOf(task) },
          { includeSilent: true },
        ))) {
      this.dropFanoutSibling({ taskId: task.taskId, attemptId: attemptIdOf(task) });
    }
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
    if (task.ledgerStarted !== true) {
      try {
        this.ledger.start(task.taskId, attemptId);
      } catch (err) {
        this.handleStartFailure(task, err);
        return;
      }
    }
    if (!this.advance(task, { type: 'start' })) return;
    // 排队期间别的轮次可能又往收件箱里塞了目标事件；本条任务只认启动之后的新事件。
    task.startedUnboundSeq = this.unboundInbox.currentSeq();
    const controller = new AbortController();
    task.controller = controller;
    this.emitLifecycle({ type: 'running', ...this.taskLifecycle(task) });
    try {
      const result = await this.runner.execute({
        taskId: task.taskId,
        attemptId,
        query: task.query,
        image: task.image,
        note: this.runnerNote(task),
        silent: task.silent,
        ...(task.utterancePcm === undefined ? {} : { utterancePcm: task.utterancePcm }),
        ...(task.asrContext === undefined ? {} : { asrContext: task.asrContext }),
        signal: controller.signal,
      });
      if (readAsyncDispatched(result) || hasObservedAsyncTargets(result)) {
        this.handoffAsync(
          task,
          readAsyncTargetId(result),
          readAsyncString(result, 'asyncChildId'),
          readAsyncString(result, 'asyncParentSessionId'),
          readAsyncString(result, 'asyncDshSessionId'),
          readAsyncKind(result),
          readAsyncDispatches(result),
        );
        return;
      }
      this.finishOk(task, result);
    } catch (err) {
      // 宿主侧取消不算失败：不播「刚才那个任务没跑成」。
      if (isAbortError(err)) {
        this.cancelAbortedLocal(task, 'host_aborted');
        return;
      }
      // 派发轮信封正文畸形、但宿主已观测到合法异步目标：丢弃文本按 handoff 继续等
      // 回调；没有任何合法目标时仍 fail-closed，绝不把畸形正文当完成句播出去。
      if (err instanceof Error && err.message === '任务结果信封不合法') {
        const asyncDispatches = readAsyncDispatches(err);
        const rawTargetId = readAsyncTargetId(err);
        const asyncChildId = readAsyncString(err, 'asyncChildId');
        const asyncParentSessionId = readAsyncString(err, 'asyncParentSessionId');
        const asyncDshSessionId = readAsyncString(err, 'asyncDshSessionId');
        const rawKind = readAsyncKind(err);
        const legacyTarget = rawTargetId ?? asyncChildId;
        const legacyKind: 'job' | 'continuable_subagent' = rawKind
          ?? (asyncChildId !== undefined && asyncChildId === legacyTarget
            ? 'continuable_subagent'
            : 'job');
        const fallbackTarget: AsyncDispatchTarget | undefined = legacyTarget === undefined
          ? undefined
          : {
              targetId: legacyTarget,
              kind: legacyKind,
              ...(legacyKind === 'continuable_subagent' && asyncChildId !== undefined
                ? { childId: asyncChildId }
                : {}),
              ...(asyncParentSessionId === undefined
                ? {}
                : { parentSessionId: asyncParentSessionId }),
            };
        const targets = normalizeAsyncDispatchTargets(
          asyncDispatches,
          fallbackTarget,
          asyncParentSessionId,
        );
        if (targets.length > 0) {
          this.writeLog(
            `  后台    派发轮返回畸形信封，丢弃文本并按观测到的异步目标移交 ${task.taskId}`,
          );
          this.handoffAsync(
            task,
            legacyTarget,
            asyncChildId,
            asyncParentSessionId,
            asyncDshSessionId,
            legacyKind,
            asyncDispatches,
          );
          return;
        }
      }
      this.finishErr(task, err);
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
      const persisted = this.ledger.get(task.taskId);
      state = persisted?.attempts.find(
        (entry) => entry.attemptId === attemptIdOf(task),
      )?.state;
    } catch {
      state = undefined;
    }
    if (state === 'running') {
      try {
        this.ledger.markUnknown(task.taskId, attemptIdOf(task), 'start_failed_after_running');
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
    asyncDispatches?: readonly AsyncDispatchTarget[],
  ): void {
    if (this.isDisposed() || task.phase.kind !== 'running_local') {
      this.dropUnboundForAttempt(task, 'left_running_before_handoff');
      this.clearUnboundInboxIfIdle();
      return;
    }
    task.controller = null;
    const attemptId = attemptIdOf(task);
    const legacyTarget = asyncTargetId?.trim() ?? '';
    const legacyKind = asyncKind
      ?? (asyncChildId !== undefined && asyncChildId === legacyTarget
        ? 'continuable_subagent'
        : 'job');
    // 单目标旧行为原样保留；有合法 `asyncDispatches` 时优先采用整组目标。
    const fallbackTarget: AsyncDispatchTarget | undefined = legacyTarget === ''
      ? undefined
      : {
          targetId: legacyTarget,
          kind: legacyKind,
          ...(legacyKind === 'continuable_subagent' && asyncChildId !== undefined
            ? { childId: asyncChildId }
            : {}),
          ...(asyncParentSessionId === undefined
            ? {}
            : { parentSessionId: asyncParentSessionId }),
        };
    const targets = normalizeAsyncDispatchTargets(
      asyncDispatches,
      fallbackTarget,
      asyncParentSessionId?.trim() || undefined,
    );
    const primary = targets[0];
    const target = primary?.targetId ?? '';
    const kind = primary?.kind ?? legacyKind;
    const childId = primary?.childId;
    const parentSessionId = primary?.parentSessionId;
    // R5 G3：缺少非空目标时，绝不能进入 handed_off 死等。账本先收
    // unknown，本地投影再跟着离开 running；不发 running 之外的假终态、不写 outbox。
    if (target === '') {
      this.clearAsyncTimer(task);
      this.dropUnboundForAttempt(task, 'missing_async_target');
      // 账本 unknown 写失败时保留 running 投影（S25）；写成功由已提交
      // attempt.unknown 经 onLedgerEvents 同步推进本地相位。
      this.recordUnknown(
        task,
        attemptId,
        'missing_async_target',
        '  后台    缺少异步目标后账本 unknown 写入失败',
      );
      this.clearUnboundInboxIfIdle();
      return;
    }
    const fanoutKey = targets.length >= 2
      ? this.fanoutKey(task.taskId, attemptId)
      : undefined;
    if (fanoutKey !== undefined) this.pendingFanoutParents.add(fanoutKey);
    let primaryHadProgress = false;
    const siblingDrains: {
      readonly ref: AttemptRef;
      readonly target: AsyncDispatchTarget;
    }[] = [];
    const primaryRefinedLabel = targets.length >= 2 && !task.silent
      ? this.fanoutRefinedLabel(primary, task.query)
      : undefined;
    try {
      // 先持久化 handoff 目标，再把异步任务交给回调路由。bind 失败时宁可不收，
      // 也不能让一个没有 durable 目标的 attempt 被迟到回调自动结算。
      try {
        this.ledger.bindHandoff(task.taskId, attemptId, {
          kind,
          asyncTargetId: target,
          delegated: true,
          ...(kind === 'continuable_subagent' && childId !== undefined
            ? { childId }
            : {}),
          ...(primaryRefinedLabel === undefined ? {} : { refinedQuery: primaryRefinedLabel }),
          ...(parentSessionId === undefined
            ? {}
            : { parentSessionId }),
          // S15.6：首次派发的可续作 handoff 必须同时落父会话与本轮 dsh 主会话，
          // `canContinue` 才成立；缺一项就不能伪造。
          ...(asyncDshSessionId === undefined
            ? {}
            : { dshSessionId: asyncDshSessionId }),
        });
      } catch (err) {
        this.writeLog(`  后台    账本 handoff 写入失败 ${task.taskId}：${errorText(err)}`);
        const dropped = this.unboundInbox.dropFor({
          taskId: task.taskId,
          attemptId,
          kind,
          targetId: target,
        }, 'handoff_persist_failed');
        if (dropped > 0) {
          this.writeLog(
            `  后台    handoff 落盘失败，丢弃暂存 ${task.taskId}:${attemptId} ${dropped} 条`,
          );
        }
        // S15.4 / R2-M3：markUnknown 成功时本地任务由已提交事件同步离开 running；
        // 失败时也绝不伪造本地 unknown 投影（S25），只留审计。
        this.recordUnknown(
          task,
          attemptId,
          'handoff_persist_failed',
          '  后台    handoff 失败后账本 unknown 写入失败',
        );
        for (const siblingTarget of targets.slice(1)) {
          this.cancelOrphanedTarget(
            task.taskId,
            attemptId,
            siblingTarget,
            'primary_handoff_persist_failed',
          );
        }
        this.clearUnboundInboxIfIdle();
        return;
      }
      // 静默记忆写入不需要等外部播报回调结算，也不得占用播报任务的回调配对槽。
      // 多目标时必须先把全部静默兄弟建账并登记，之后统一 drain / 结算，避免泄漏。
      if (task.silent) {
        for (const siblingTarget of targets.slice(1)) {
          if (this.isDisposed()) break;
          const ref = this.createFanoutSibling(task, siblingTarget, asyncDshSessionId);
          if (ref === undefined) continue;
          siblingDrains.push({ ref, target: siblingTarget });
        }
      } else {
        // 防无限堆积：按容量淘汰最早的已移交任务。
        while (this.handedOffCount() >= this.maxAsyncPending) {
          const oldest = this.firstHandedOff();
          if (oldest === undefined) break;
          this.writeLog(
            `  后台    异步待决已满（${this.maxAsyncPending}），淘汰 ${oldest.taskId}`,
          );
          this.expireAsync(oldest);
        }
        if (this.isDisposed()) {
          // ADR-0006：dispose 不取消已启动的兄弟宿主目标。
          this.dropUnboundForAttempt(task, 'bus_disposed');
          this.clearUnboundInboxIfIdle();
          return;
        }
        if (task.phase.kind !== 'running_local') {
          this.dropUnboundForAttempt(task, 'left_running_during_handoff');
          for (const siblingTarget of targets.slice(1)) {
            this.cancelOrphanedTarget(
              task.taskId,
              attemptId,
              siblingTarget,
              'left_running_during_handoff',
            );
          }
          this.clearUnboundInboxIfIdle();
          return;
        }
        if (!this.advance(task, { type: 'handoff', asyncTargetId: target })) {
          this.dropUnboundForAttempt(task, 'handoff_transition_rejected');
          for (const siblingTarget of targets.slice(1)) {
            this.cancelOrphanedTarget(
              task.taskId,
              attemptId,
              siblingTarget,
              'handoff_transition_rejected',
            );
          }
          this.clearUnboundInboxIfIdle();
          return;
        }
        // 一次性上限，不轮询、不重试；正常回调/取消会把它清掉。
        this.armAsyncTimeout(task);
        this.writeLog(`  后台    异步移交 ${task.taskId}（等待 dsh 后台回调）`);
        const parentFallbackQuery = task.query;
        this.refineFanoutPrimaryQuery(task, primary, targets.length);
        if (targets.length >= 2) {
          // 先重放主目标自己的目标级早到事件（不动带父信封的条目），防止
          // `maxAsyncPending === 1` 在建兄弟时先把主任务淘汰成 unknown 而丢掉其原生结算。
          const primaryTargetEvents = this.unboundInbox.drainFor({
            kind,
            targetId: target,
            afterSeq: task.startedUnboundSeq,
          });
          primaryHadProgress = primaryTargetEvents.some(
            (item) => item.type === 'announcement' && item.meta?.isProgress === true,
          );
          if (primaryTargetEvents.length > 0) this.replayUnboundEvents(primaryTargetEvents);
        }
        // S3.2：先把全部兄弟任务建好、绑好并挂上限，再统一 drain/重放早到事件。
        // 早到的兄弟信封常带父 `(taskId, attemptId)`，必须等 `fanoutSiblings` 全部
        // 登记后才能确定性换路由，绝不按 FIFO 猜目标。
        for (const siblingTarget of targets.slice(1)) {
          if (this.isDisposed()) break;
          const ref = this.createFanoutSibling(
            task,
            siblingTarget,
            asyncDshSessionId,
            parentFallbackQuery,
          );
          if (ref === undefined) continue;
          siblingDrains.push({ ref, target: siblingTarget });
        }
      }
    } finally {
      if (fanoutKey !== undefined) this.pendingFanoutParents.delete(fanoutKey);
    }
    this.emitFanoutHandoffProgress(
      primaryHadProgress ? undefined : { task, kind },
      siblingDrains,
    );
    if (this.isDisposed()) return;
    if (task.silent) {
      // 先统一 drain 全部目标，再逐条结算：父任务收尾会触发在途归零清理，
      // 不能把尚未摘出的兄弟早到事件留在收件箱里被一并清掉。
      const silentTargets: {
        readonly task: TaskRecord;
        readonly targetId: string;
        readonly drained: readonly UnboundHostEvent[];
      }[] = [
        {
          task,
          targetId: target,
          drained: this.unboundInbox.drainFor({
            taskId: task.taskId,
            attemptId,
            kind,
            targetId: target,
            afterSeq: task.startedUnboundSeq,
          }),
        },
      ];
      for (const { ref, target: siblingTarget } of siblingDrains) {
        const siblingTask = this.findTaskByIdentity(ref.taskId, ref.attemptId);
        if (siblingTask === undefined) {
          this.writeLog(
            `  后台    静默扇出兄弟缺失 ${ref.taskId}:${ref.attemptId}，仅审计`,
          );
          continue;
        }
        silentTargets.push({
          task: siblingTask,
          targetId: siblingTarget.targetId,
          drained: this.unboundInbox.drainFor({
            taskId: ref.taskId,
            attemptId: ref.attemptId,
            kind: siblingTarget.kind,
            targetId: siblingTarget.targetId,
            afterSeq: task.startedUnboundSeq,
          }),
        });
      }
      for (const silentTarget of silentTargets) {
        this.settleSilentHandoff(
          silentTarget.task,
          silentTarget.targetId,
          silentTarget.drained,
        );
      }
      return;
    }
    // 先 drain 主任务，再逐兄弟 drain；重放统一放到最后，避免早到信封在绑定
    // 完成前被丢弃。
    const drained: UnboundHostEvent[] = [
      ...this.unboundInbox.drainFor({
        taskId: task.taskId,
        attemptId,
        kind,
        targetId: target,
        afterSeq: task.startedUnboundSeq,
      }),
    ];
    for (const { ref, target: siblingTarget } of siblingDrains) {
      drained.push(...this.unboundInbox.drainFor({
        taskId: ref.taskId,
        attemptId: ref.attemptId,
        kind: siblingTarget.kind,
        targetId: siblingTarget.targetId,
        afterSeq: task.startedUnboundSeq,
      }));
    }
    this.clearUnboundInboxIfIdle();
    this.replayUnboundEvents(
      this.filterDuplicateSingleTargetEnvelopes(
        drained,
        task.taskId,
        attemptId,
        targets.length >= 2,
      ),
    );
  }

  /**
   * S15.1 首份胜出守卫：多目标扇出时允许按 target 补暂存同一父 `(taskId, attemptId)`
   * 下的第二份早到兄弟信封；但若该轮最终只是单目标移交（无扇出），补暂存的同身份
   * 第二份信封仍属于重复回调，必须在重放前丢弃，绝不绕过首份复核结果。
   */
  private filterDuplicateSingleTargetEnvelopes(
    events: readonly UnboundHostEvent[],
    taskId: string,
    attemptId: string,
    isFanout: boolean,
  ): readonly UnboundHostEvent[] {
    if (isFanout) return events;
    return events.filter((event) => {
      if (event.type !== 'announcement') return true;
      if ((event.taskId ?? '').trim() !== '' || (event.attemptId ?? '').trim() !== '') return true;
      const envelope = parseTaskResultEnvelope(event.rawText);
      const envTaskId = envelope?.taskId ?? event.meta?.taskId;
      const envAttemptId = envelope?.attemptId ?? event.meta?.attemptId;
      if (envTaskId === taskId && envAttemptId === attemptId) {
        this.writeLog(`  后台    单目标移交忽略重复早到信封 ${taskId}:${attemptId}`);
        return false;
      }
      return true;
    });
  }

  /**
   * 静默移交（含多目标兄弟）的收尾：有原生终态就按到达顺序重放，否则直接落空结果。
   *
   * 父任务还在 `running_local` 时需要先推进 handoff；兄弟由 `createFanoutSibling`
   * 建好时已在 `handed_off`，只需重放原生终态或落完成。
   */
  private settleSilentHandoff(
    task: TaskRecord,
    targetId: string,
    drained: readonly UnboundHostEvent[],
  ): void {
    if (this.isDisposed()) return;
    const nativeTerminal = drained.find(
      (item): item is
        | { readonly type: 'cancelled'; readonly event: HostCancelledEvent }
        | { readonly type: 'settled'; readonly event: HostSettledEvent } =>
        item.type === 'cancelled' || item.type === 'settled',
    );
    for (const item of drained) {
      if (item.type !== 'announcement') continue;
      this.writeLog(
        `  后台    静默移交丢弃暂存 ${describeUnboundHostEvent(item)}（silent_handoff）`,
      );
    }
    if (nativeTerminal !== undefined) {
      if (task.phase.kind === 'running_local') {
        if (this.advance(task, { type: 'handoff', asyncTargetId: targetId })) {
          // 静默分支没有播报结算可依赖：先挂上限，重放失败/被拒也受超时保护；
          // 重放若成功结算或取消，对应处理器会清掉计时器。
          this.armAsyncTimeout(task);
        } else {
          this.clearUnboundInboxIfIdle();
          return;
        }
      } else if (task.phase.kind !== 'handed_off') {
        this.clearUnboundInboxIfIdle();
        return;
      }
      this.clearUnboundInboxIfIdle();
      this.replayUnboundEvents(
        drained.filter((item) => item.type !== 'announcement'),
      );
      // 静默任务没有 Phase B 正文，原生终态结算后索引不再需要。
      if (isTerminalBusPhase(task.phase)) {
        this.dropFanoutSibling({
          taskId: task.taskId,
          attemptId: attemptIdOf(task),
        });
      }
      return;
    }
    const outcome = this.recordLedgerResult(task, 'completed', {
      clean: '',
      emotion: DEFAULT_EMOTION,
      verbatim: false,
    });
    if (outcome.outcome === 'failed') {
      // S11.1：静默分支写失败时同样补一次 unknown；本地相位只由已提交
      // attempt.unknown 经 onLedgerEvents 驱动，不在这里本地推进。
      this.recordUnknown(
        task,
        attemptIdOf(task),
        'result_record_failed',
        '  后台    账本结果写入失败后 markUnknown 失败',
      );
      this.clearUnboundInboxIfIdle();
      return;
    }
    if (outcome.outcome !== 'recorded') {
      this.clearUnboundInboxIfIdle();
      return;
    }
    if (!this.advance(task, { type: 'complete' })) {
      this.clearUnboundInboxIfIdle();
      return;
    }
    // 静默任务永远不会有正文回调，完成即摘除兄弟路由索引。
    this.dropFanoutSibling({ taskId: task.taskId, attemptId: attemptIdOf(task) });
    this.dropTurn(task);
    this.writeLog(`  后台    静默异步移交完成 ${task.taskId}`);
    this.emitLifecycle({ type: 'completed', ...this.taskLifecycle(task) });
    this.clearUnboundInboxIfIdle();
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
    // 只有真正停在 `handed_off` 的等待才挂上限；同步重放/取消已把它带走时不再挂。
    if (task.phase.kind !== 'handed_off') return;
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
   * 等待上限到期：账本尝试收 `unknown`，本地投影也发 `unknown` 生命周期。
   *
   * 绝不发 `failed` 生命周期或失败播报 —— 持久状态是 unknown，用户
   * 不能听到「失败」这种未确认的事实。严格匹配的迟到回调仍可从 `unknown`
   * 结算终态并播报一次。
   */
  private expireAsync(task: TaskRecord): void {
    if (this.cycle === 'disposed' || task.phase.kind !== 'handed_off') return;
    this.clearAsyncTimer(task);
    const timeoutMs = this.asyncTimeoutMs ?? 0;
    const reason = `等待 dsh 后台回调超时（${timeoutMs} ms）`;
    const attemptId = attemptIdOf(task);
    try {
      this.ledger.markUnknown(task.taskId, attemptId, reason);
    } catch (err) {
      // 账本拒绝/写失败时不能伪造 unknown 投影；但容量淘汰等移除路径
      // 必须清掉计时器与暂存，不能留下一条永远等不到回调的计时器（S15.4）。
      this.writeLog(
        `  后台    账本 unknown 写入失败 ${task.taskId}:${attemptId}：${errorText(err)}`,
      );
      this.dropUnboundForAttempt(task, 'unknown_write_failed');
      // 本地不再把它当等待中的任务，账本原样保留。
      this.deleteTask(task);
      this.clearUnboundInboxIfIdle();
      return;
    }
    // 本地相位与生命周期由已提交的 attempt.unknown 经 onLedgerEvents 同步驱动。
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
    failureSpeech?: string,
  ): LedgerWriteOutcome {
    const ledger = this.ledger;
    const attemptId = attemptIdOf(task);
    // S2-2：失败正文永远是分类后的中文口播，原始英文诊断只进日志与生命周期事件。
    const safeFailureSpeech = failureSpeech === undefined || failureSpeech.trim() === ''
      ? BACKEND_FAILURE_SPEECH.unknown
      : failureSpeech;
    const summary = status === 'failed'
      ? safeFailureSpeech
      : spoken === undefined
        ? ''
        : spoken.verbatim
          ? clipSummary(spoken.clean, SUMMARY_LIMIT)
          : spoken.clean;
    const hasSpeech = status === 'completed'
      ? spoken !== undefined && spoken.clean.trim() !== ''
      : true;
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
      ...(status === 'failed' ? { speech: safeFailureSpeech } : {}),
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
    this.dropUnboundForAttempt(task, 'runner_completed_without_handoff');
    const raw = readResult(result);
    const spoken = speakable(raw.text, raw.speech, raw.emotion, (line) => this.writeLog(line));
    if (task.phase.kind !== 'running_local' || this.isDisposed()) return;
    // ADR-0005：正常结果必须在 report / 播报 / 投影之前原子落账本。
    // 取消待决时只写 deferred，调用方不得播报，任务也保持 running。
    const attemptId = attemptIdOf(task);
    const hasSpeakable = spoken.clean.trim() !== '';
    const outcome = this.recordLedgerResult(task, 'completed', spoken);
    if (outcome.outcome === 'deferred') {
      this.writeLog(`  后台    结果暂存 ${task.taskId}（取消待决，不播报）`);
      return;
    }
    if (outcome.outcome === 'failed') {
      // S11.1：瞬时写失败时补一次 unknown，本地相位仍只由已提交
      // attempt.unknown 经 onLedgerEvents 驱动；补写也失败则本地投影不动。
      this.recordUnknown(
        task,
        attemptId,
        'result_record_failed',
        '  后台    账本结果写入失败后 markUnknown 失败',
      );
      return;
    }
    const announcement = outcome.announcement;
    if (!this.advance(task, { type: 'complete' })) return;
    this.clearUnboundInboxIfIdle();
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
   * 本进程 `runner.execute` 抛出 `AbortError` 时的账本收敛：若已由用户取消/外部
   * 事件离开 `running_local` 则幂等忽略；否则先落账本 `requestCancel` +
   * `confirmCancelled`，由已提交 `attempt.cancelled`（或确认失败回落的
   * `attempt.unknown`）驱动本地相位收尾。
   */
  private cancelAbortedLocal(task: TaskRecord, reason: string): void {
    if (this.cycle === 'disposed' || task.phase.kind !== 'running_local') return;
    const attemptId = attemptIdOf(task);
    try {
      if (!this.ledger.requestCancel(task.taskId, attemptId, reason)) return;
    } catch (err) {
      this.writeLog(`  后台    宿主中止取消请求失败 ${task.taskId}：${errorText(err)}`);
      return;
    }
    this.advance(task, { type: 'cancel_requested' });
    try {
      this.ledger.confirmCancelled(task.taskId, attemptId, reason);
    } catch (err) {
      this.writeLog(`  后台    宿主中止取消确认失败 ${task.taskId}：${errorText(err)}`);
      this.recordUnknown(
        task,
        attemptId,
        'cancel_confirm_failed',
        '  后台    宿主中止确认失败后 markUnknown 失败',
      );
    }
  }

  /**
   * 已提交 `attempt.cancelled` 的本地收尾：迁移相位、释放计时器/收件箱/轮次映射，
   * 并发 `cancelled` 生命周期。**不发失败汇报**（用户自己按了停止）。
   */
  private finishCancelled(task: TaskRecord, reason: string): void {
    if (this.cycle === 'disposed') return;
    this.clearNativeFallback(task.taskId, attemptIdOf(task));
    switch (task.phase.kind) {
      case 'queued':
        if (!this.advance(task, { type: 'cancel_queued' })) return;
        break;
      case 'cancelling':
        if (!this.advance(task, { type: 'cancel_confirmed' })) return;
        break;
      case 'running_local':
      case 'handed_off':
      case 'unknown':
        if (!this.advance(task, { type: 'cancel_requested' })) return;
        if (!this.advance(task, { type: 'cancel_confirmed' })) return;
        break;
      default:
        return;
    }
    this.clearAsyncTimer(task);
    this.dropUnboundForAttempt(task, reason);
    this.dropTurn(task);
    this.clearUnboundInboxIfIdle();
    this.emitLifecycle({ type: 'cancelled', ...this.taskLifecycle(task), reason });
  }

  /**
   * 账本已提交事件的唯一总线投影入口。
   *
   * 只在 `persistBatch` 与内存视图提交后收到事件；这里绝不回写账本，
   * 避免把订阅回调变成第二套写路径。
   */
  private onLedgerEvents(events: readonly LedgerV2Event[]): void {
    if (this.cycle === 'disposed') return;
    for (const event of events) {
      if (event.type === 'attempt.unknown') {
        if (event.taskId === undefined || event.attemptId === undefined) continue;
        const task = this.findTaskByIdentity(event.taskId, event.attemptId);
        if (task !== undefined) {
          this.finishUnknown(task, (event.payload as { readonly reason: string }).reason);
        }
        continue;
      }
      if (event.type !== 'attempt.cancelled') continue;
      if (event.taskId === undefined || event.attemptId === undefined) continue;
      // S8.3：取消落账后回退计时器与缓存进度都必须立即失效，
      // 不管本地是否还保留这条任务的投影。
      this.clearNativeFallback(event.taskId, event.attemptId);
      const task = this.findTaskByIdentity(event.taskId, event.attemptId);
      if (task !== undefined) {
        this.finishCancelled(
          task,
          (event.payload as { readonly reason: string }).reason ?? 'cancelled',
        );
      }
    }
    // C11-02：认领/入队事件提交后，全部 refs 已结算的整批兜底立即摘掉。
    this.pruneBatchSpeechFallbacks();
  }

  /**
   * 等待超时/归属不明：本地投影离开 `running` 释放槽位，但只写 `unknown`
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
    this.dropUnboundForAttempt(task, `unknown_${reason}`);
    this.clearAsyncTimer(task);
    if (!this.advance(task, { type: 'mark_unknown' })) return;
    this.clearUnboundInboxIfIdle();
    // unknown 不是终态，仍需为严格匹配的迟到回调保留本地投影；账本才是 durable 事实。
    this.writeLog(`  后台    结果未知 ${task.taskId}（账本 unknown，不按失败汇报）`);
    this.emitLifecycle({ type: 'unknown', ...this.taskLifecycle(task), reason });
  }

  /**
   * S25：记录账本 `unknown` 的唯一入口。
   *
   * 只负责写账本；本地相位与生命周期由已提交 `attempt.unknown` 经
   * `onLedgerEvents` 同步驱动。写失败时返回 `false`，本地投影保持不动。
   */
  private recordUnknown(
    task: TaskRecord,
    attemptId: string,
    reason: string,
    failureLogPrefix: string,
  ): boolean {
    try {
      this.ledger.markUnknown(task.taskId, attemptId, reason);
      return true;
    } catch (markErr) {
      this.writeLog(`${failureLogPrefix} ${task.taskId}:${attemptId}：${errorText(markErr)}`);
      return false;
    }
  }

  private finishErr(task: TaskRecord, err: unknown): void {
    if (this.cycle === 'disposed') return;
    if (task.phase.kind !== 'running_local' && task.phase.kind !== 'handed_off') return;
    const classified = classifyBackendError(err);
    const rawError = classified.rawDetail || errorText(err);
    const userSpeech = classified.userSpeech;
    const statusPart = classified.status === undefined ? '' : ` status=${classified.status}`;
    const codePart = classified.remoteCode === undefined
      ? ''
      : ` code=${String(classified.remoteCode)}`;
    const diagnostic = `[${classified.category}${statusPart}${codePart}]`;
    this.dropUnboundForAttempt(task, 'runner_failed');
    // S2-2：账本 summary / Outbox speech 一律用中文口播；原始错误只留在日志与生命周期。
    const outcome = this.recordLedgerResult(task, 'failed', undefined, userSpeech);
    if (outcome.outcome === 'deferred') {
      this.writeLog(`  后台    失败暂存 ${task.taskId}（取消待决，不播报）`);
      return;
    }
    if (outcome.outcome === 'failed') {
      // S11.1：失败结果同样不能把任务永久卡在运行态；补写 unknown 后
      // 由账本事件收敛，补写失败则严格遵守 S25 保持本地投影不动。
      const attemptId = attemptIdOf(task);
      this.recordUnknown(
        task,
        attemptId,
        'result_record_failed',
        '  后台    账本结果写入失败后 markUnknown 失败',
      );
      return;
    }
    const announcement = outcome.announcement;
    if (!this.advance(task, { type: 'fail' })) return;
    this.clearUnboundInboxIfIdle();
    this.dropTurn(task);
    const report = task.silent
      ? undefined
      : this.failureReport(task, announcement, userSpeech);
    if (task.silent) {
      this.writeLog(`  后台    静默失败 ${task.taskId} ${diagnostic}：${rawError}（不播报）`);
    } else {
      this.writeLog(`  后台    失败 ${task.taskId} ${diagnostic}：${rawError}`);
    }
    this.emitLifecycle(
      report === undefined
        ? { type: 'failed', ...this.taskLifecycle(task), error: rawError }
        : { type: 'failed', ...this.taskLifecycle(task), error: rawError, report },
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
    announcement: ReportAnnouncement | undefined,
    userSpeech: string,
  ): BackgroundTaskReport {
    return this.withMeta({
      taskId: task.taskId,
      source: task.source,
      query: task.query,
      summary: userSpeech,
    }, task.turnNo, undefined, {
      attemptId: attemptIdOf(task),
      ...(announcement?.announceId === undefined
        ? {}
        : { announceId: announcement.announceId }),
      ...(announcement?.sourceRefs === undefined
        ? {}
        : { sourceRefs: announcement.sourceRefs }),
    });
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
   * 首次派发必须在注记里给 child 一份可原样回报的信封；静默任务只保留调用方
   * 自身的注记，不要求向主会话回报。taskId/attemptId 是创建后才知道的，
   * 所以只能在 runner 真正开跑时拼。
   */
  private runnerNote(task: TaskRecord): string | undefined {
    const note = task.note;
    if (task.silent) return note;
    return formatTaskResultEnvelopeNote(
      { taskId: task.taskId, attemptId: attemptIdOf(task) },
      note,
    );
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
      attemptId: identity.attemptId,
      source: task.source,
      query: task.query,
      silent: task.silent,
    };
    if (task.turnNo === undefined) return base;
    return { ...base, turnNo: task.turnNo };
  }

  /**
   * S3-4：扇出主任务改用宿主给它的独立标签。
   *
   * 只在未释放、处于 `handed_off`、确有扇出（≥2 目标）、任务要播报（非静默）、
   * 规范化后的主标签非空且不同于当前查询时生效；在早到事件重放之前完成，保证
   * 早到原生结算也能拿到精化后的主查询，同时兄弟回退仍使用保存好的 `fallbackQuery`。
   */
  private fanoutRefinedLabel(
    primary: AsyncDispatchTarget | undefined,
    currentQuery: string,
  ): string | undefined {
    if (primary === undefined) return undefined;
    const label = normalizeDispatchLabel(primary.label);
    if (label === undefined || label === currentQuery) return undefined;
    return label;
  }

  private refineFanoutPrimaryQuery(
    task: TaskRecord,
    primary: AsyncDispatchTarget | undefined,
    targetCount: number,
  ): void {
    if (this.isDisposed() || task.phase.kind !== 'handed_off') return;
    if (targetCount < 2 || task.silent) return;
    const label = this.fanoutRefinedLabel(primary, task.query);
    if (label === undefined) return;
    task.query = label;
    task.queryRefined = true;
    this.emitLifecycle({ type: 'label_refined', ...this.taskLifecycle(task) });
  }

  /**
   * 读取已精化的主任务查询（内存 `queryRefined`、持久 `attempt.binding.refinedQuery`、
   * 或 Phase A 已写入且不同于原始 `task.query` 的 `attempt.result.query`）。
   */
  private refinedQueryOf(
    local: TaskRecord | undefined,
    attempt: PersistedAttemptV2 | undefined,
    persistedTaskQuery?: string,
  ): string | undefined {
    if (local?.queryRefined === true && local.query !== '') return local.query;
    const bindingRefined = attempt?.binding?.refinedQuery?.trim() ?? '';
    if (bindingRefined !== '') return bindingRefined;
    const phaseAQuery = attempt?.result?.query?.trim() ?? '';
    if (phaseAQuery !== '' && persistedTaskQuery !== undefined && phaseAQuery !== persistedTaskQuery) {
      return phaseAQuery;
    }
    return undefined;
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

  /**
   * ADR-0005 取消（S15.2 / R2-H7）：
   *
   * 1. 先为所有候选逐项写 `cancel_requested`；
   * 2. 排队中与本进程 `execute` 尚未返回的：同步 abort 即宿主对该 attempt 的
   *    逐项确认，可以在 `cancelAll()` 返回前 `confirmCancelled` 并发 cancelled；
   * 3. 已移交 / unknown：先落盘取消请求，再调用
   *    `runner.cancelRunning`。同步正常返回 = 接受 → 逐项 confirm；同步抛错 =
   *    明确拒绝 → `rejectCancel`，它返回的 result/announcement 按正常结果路径汇报。
   *
   * @returns 这次实际取消掉的「要播报」任务数。静默任务不算。
   */
  private stopTasks(reason: string, includeSilent: boolean, cancelRunner: boolean): number {
    const ledger = this.ledger;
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
      const identity = task.identity;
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

    // 排队中：账本确认提交后由 onLedgerEvents 同步推进相位并回收资源（S23.5.2 / R4.2）。
    for (const task of [...visibleQueued, ...queuedSilent]) {
      if (!accepted.has(task) || task.phase.kind !== 'queued') continue;
      const identity = task.identity;
      try {
        ledger.confirmCancelled(task.taskId, identity.attemptId, reason);
      } catch (err) {
        this.writeLog(`  后台    账本取消确认失败 ${task.taskId}：${errorText(err)}`);
        continue;
      }
      if (lifecycleStateOf(task.phase) !== 'cancelled') continue;
      if (!task.silent) reportableCancelled += 1;
    }

    // 本进程 running：S23.5.3 要求先同步 abort（逐项确认），再写 confirm，
    // 成功后才发 cancelled lifecycle。
    let liveAborted = false;
    for (const task of live) {
      if (!accepted.has(task) || task.phase.kind !== 'running_local') continue;
      if (!this.advance(task, { type: 'cancel_requested' })) continue;
      task.controller?.abort(reason);
      const identity = task.identity;
      try {
        ledger.confirmCancelled(task.taskId, identity.attemptId, reason);
      } catch (err) {
        this.writeLog(`  后台    账本取消确认失败 ${task.taskId}：${errorText(err)}`);
        this.recordUnknown(
          task,
          identity.attemptId,
          'cancel_confirm_failed',
          '  后台    确认失败后 markUnknown 失败',
        );
        continue;
      }
      if (lifecycleStateOf(task.phase) !== 'cancelled') continue;
      if (!task.silent) reportableCancelled += 1;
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
            const identity = task.identity;
            try {
              ledger.confirmCancelled(task.taskId, identity.attemptId, reason);
            } catch (err) {
              this.writeLog(`  后台    账本取消确认失败 ${task.taskId}：${errorText(err)}`);
              this.recordUnknown(
                task,
                identity.attemptId,
                'cancel_confirm_failed',
                '  后台    确认失败后 markUnknown 失败',
              );
              continue;
            }
            if (lifecycleStateOf(task.phase) !== 'cancelled') continue;
            if (!task.silent) reportableCancelled += 1;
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

    this.clearUnboundInboxIfIdle();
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
    const identity = task.identity;
    let rejected: ReturnType<BackgroundTaskLedgerV2['rejectCancel']> | undefined;
    try {
      rejected = ledger.rejectCancel(task.taskId, identity.attemptId, code);
    } catch (err) {
      this.writeLog(`  后台    账本取消拒绝结算失败 ${task.taskId}：${errorText(err)}`);
      // S11.2：WAL 仍是取消待决，绝不能本地推进到 cancel_rejected
      // （否则本地跑、WAL 停，后续回调永远 deferred）。补写 unknown：
      // 成功由账本事件收敛到 unknown；失败则保持 cancelling 与 WAL 一致。
      this.recordUnknown(
        task,
        identity.attemptId,
        'cancel_reject_failed',
        '  后台    账本取消拒绝失败后 markUnknown 失败',
      );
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

  private writeLog(line: string): void {
    try {
      this.log(`${this.now()} ${line}`);
    } catch {
      // 日志自己抛错不能把工人循环带走。
    }
  }
}

/** 新宿主证据与旧 descriptor 的归属冲突；`null` = 可以按复制目标移交。 */
function handoffConflict(
  old: PersistedHandoffBinding | undefined,
  next: PersistedHandoffBinding,
): string | null {
  if (old === undefined) return null;
  if (old.kind !== next.kind) return '新宿主证据的 handoff 类型与旧 descriptor 不一致';
  if (old.asyncTargetId !== next.asyncTargetId) return '新宿主证据的目标与旧 descriptor 不一致';
  if (old.kind === 'continuable_subagent'
    && old.childId !== undefined && next.childId !== undefined
    && old.childId !== next.childId) {
    return '新宿主证据的 child 与旧 descriptor 不一致';
  }
  if (old.parentSessionId !== undefined && next.parentSessionId !== undefined
    && old.parentSessionId !== next.parentSessionId) {
    return '新宿主证据的 parent 会话与旧 descriptor 不一致';
  }
  if (old.dshSessionId !== undefined && next.dshSessionId !== undefined
    && old.dshSessionId !== next.dshSessionId) {
    return '新宿主证据的 dsh 会话与旧 descriptor 不一致';
  }
  return null;
}

/** 复制目标不得改绑：新证据缺失的会话索引从旧 descriptor 补齐。 */
function mergeHandoff(
  old: PersistedHandoffBinding | undefined,
  next: PersistedHandoffBinding,
): PersistedHandoffBinding {
  const childId = next.kind === 'continuable_subagent'
    ? (next.childId ?? old?.childId)
    : undefined;
  const parentSessionId = next.parentSessionId ?? old?.parentSessionId;
  const dshSessionId = next.dshSessionId ?? old?.dshSessionId;
  return {
    kind: next.kind,
    asyncTargetId: next.asyncTargetId,
    delegated: true,
    ...(childId === undefined ? {} : { childId }),
    ...(old?.childLabel === undefined ? {} : { childLabel: old.childLabel }),
    ...(next.refinedQuery === undefined ? {} : { refinedQuery: next.refinedQuery }),
    ...(old?.childCreatedAt === undefined ? {} : { childCreatedAt: old.childCreatedAt }),
    ...(parentSessionId === undefined ? {} : { parentSessionId }),
    ...(dshSessionId === undefined ? {} : { dshSessionId }),
  };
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
  /**
   * 续作分支在 `bindHandoff` 落盘成功后通知本层（Live 用它把新 attempt 接进总线，
   * 补挂硬超时并投影初始阶段）。回调抛错只记日志，绝不回退已落盘的续作。
   */
  readonly onContinuationAccepted?: (input: AdoptedContinuationHandoffInput) => void;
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
        current,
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
    current: PersistedBackgroundTaskV2,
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
        // 已落盘就是续作事实：接管回调只做投影/计时器补挂，抛错也不能回退。
        try {
          this.deps.onContinuationAccepted?.({
            taskId,
            attemptId: newAttemptId,
            query,
            source: current.source,
            silent: current.silent,
            handoff,
          });
        } catch (error) {
          this.deps.log?.(
            `续作 ${taskId}:${newAttemptId} 接管回调失败：${errorText(error)}`,
          );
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
