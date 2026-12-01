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
import { SystemClock, type Cancel, type Clock } from './app/clock.ts';
import {
  isTerminalBusPhase,
  lifecycleStateOf,
  transitionBusTask,
  type BusTaskEvent,
  type BusTaskPhase,
} from './background-task-state.ts';
import {
  parseTaskResultEnvelope,
  type BackgroundTaskLedger,
  type HandoffInput,
  type PersistedAttempt,
  type PersistedResult,
} from './background-task-ledger.ts';
import { asEpoch, nextEpoch, type Epoch } from './causal.ts';
import { asEmotion, DEFAULT_EMOTION, parseEmotion } from './emotion.ts';
import {
  readTaskIdentity,
  type LedgerTaskIdentity,
  type TaskIdentity,
} from './task-identity.ts';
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
 * 后台任务状态。
 *
 * 只允许：
 * - queued → running | cancelled
 * - running → completed | failed | cancelled
 *
 * completed / failed / cancelled 是终态。取消或 `dispose` 之后 runner 才回来的
 * 结果直接丢掉，不再发 `BackgroundTaskReport`。
 */
export type BackgroundTaskState =
  | 'queued'
  | 'running'
  | 'completed'
  | 'failed'
  | 'cancelled'
  /** 本地等待结束、结果未知（只有带账本时使用；不是执行失败）。 */
  | 'unknown';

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
  /** `taskId + ':' + attemptId`；带 ledger 时从创建那一刻就确定。 */
  readonly deliveryId?: string;
  readonly turnNo?: number;
  readonly source: BackgroundTaskSource;
  readonly silent: boolean;
  readonly deduplicated: boolean;
  /** `false` = 被总线拒绝（如队列已满或已释放）；缺省或 `true` = 已接受。 */
  readonly accepted?: boolean;
  state(): BackgroundTaskState;
}

export interface BackgroundTaskRunner {
  /**
   * 跑一条任务。`signal` abort 或 `cancelRunning` 之后这个 Promise 必须 settle，
   * 总线要等它结束才取下一条；settle 时任务若已不是 running，结果会被丢掉。
   */
  execute(req: {
    readonly taskId: string;
    /** 带 ledger 时的尝试/投递身份；legacy 执行器看不到这两个键。 */
    readonly attemptId?: string;
    readonly deliveryId?: string;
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
      readonly deliveryId?: string;
      readonly turnNo?: number;
      readonly source: BackgroundTaskSource;
      readonly query: string;
      readonly silent: boolean;
    }
  | {
      readonly type: 'upgraded';
      readonly taskId: string;
      readonly attemptId?: string;
      readonly deliveryId?: string;
      readonly turnNo?: number;
      readonly source: BackgroundTaskSource;
      readonly query: string;
      readonly silent: boolean;
    }
  | {
      readonly type: 'running';
      readonly taskId: string;
      readonly attemptId?: string;
      readonly deliveryId?: string;
      readonly turnNo?: number;
      readonly source: BackgroundTaskSource;
      readonly query: string;
      readonly silent: boolean;
    }
  | {
      readonly type: 'completed';
      readonly taskId: string;
      readonly attemptId?: string;
      readonly deliveryId?: string;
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
      readonly deliveryId?: string;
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
      readonly deliveryId?: string;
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
      readonly deliveryId?: string;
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
   * ADR-0005 持久账本端口。给了才生成/透传 attempt 身份并把结果写账；
   * 不给时完全保持旧协议（taskId、target FIFO、无 attempt/delivery）。
   */
  readonly ledger?: BackgroundTaskLedger;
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
}

interface TaskRecord {
  /** 账本三项或 legacy 的 taskId；身份是必填字段，不再用可选字段通配。 */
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

function isSilentRequest(req: BackgroundTaskRequest): boolean {
  return req.silent === true || req.source === 'memory_silent';
}

function taskKeyOf(task: TaskRecord): string {
  // 账本任务按 deliveryId 分开存（同一 taskId 的重试是两条 execution）；
  // legacy 没有 attempt，仍只按 taskId。
  return task.identity.kind === 'ledger' ? task.identity.deliveryId : task.identity.taskId;
}

function ledgerIdentityOf(task: TaskRecord): LedgerTaskIdentity | undefined {
  return task.identity.kind === 'ledger' ? task.identity : undefined;
}

function attemptIdOf(task: TaskRecord): string | undefined {
  return task.identity.kind === 'ledger' ? task.identity.attemptId : undefined;
}

function deliveryIdOfTask(task: TaskRecord): string | undefined {
  return task.identity.kind === 'ledger' ? task.identity.deliveryId : undefined;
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

/** 用冻结的 identity 规则从 task/attempt 推出账本三项；畸形即抛。 */
function makeLedgerIdentity(taskId: string, attemptId: string): LedgerTaskIdentity {
  const identity = readTaskIdentity({ taskId, attemptId });
  if (identity === null || identity.kind !== 'ledger') {
    throw new Error(`非法账本身份 ${taskId}:${attemptId}`);
  }
  return identity;
}

function lifecycleIdentityFields(identity: TaskIdentity): {
  readonly taskId: string;
  readonly attemptId?: string;
  readonly deliveryId?: string;
} {
  if (identity.kind === 'legacy') return { taskId: identity.taskId };
  return {
    taskId: identity.taskId,
    attemptId: identity.attemptId,
    deliveryId: identity.deliveryId,
  };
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

/** 去掉空白后的 2-gram 集合，用来判断两条查询是不是在说同一件事。 */
function bigramsOf(text: string): ReadonlySet<string> {
  const chars = [...text.replace(/\s+/g, '')];
  const grams = new Set<string>();
  for (let i = 0; i + 1 < chars.length; i += 1) {
    grams.add(`${chars[i]}${chars[i + 1]}`);
  }
  return grams;
}

function overlapScore(query: string, haystack: ReadonlySet<string>): number {
  let hits = 0;
  for (const gram of bigramsOf(query)) {
    if (haystack.has(gram)) hits += 1;
  }
  return hits;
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
  const seen = new Set<string>();
  const parts: string[] = [];
  for (const task of tasks) {
    const query = task.query.trim();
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
  private readonly ledger: BackgroundTaskLedger | undefined;
  private readonly onLifecycle: ((event: BackgroundTaskLifecycleEvent) => void) | undefined;
  private readonly clock: Clock;
  private readonly now: () => number;
  private readonly log: (line: string) => void;
  private readonly maxQueue: number;
  /** 未决异步移交任务上限；超出时淘汰最早的一条。 */
  private readonly maxAsyncPending: number;
  /** 只有显式有限正值才挂计时器；`undefined` = 不设硬上限。 */
  private readonly asyncTimeoutMs: number | undefined;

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
  /** 每次 `resetSession()` 加一。去重只认当前这一代。 */
  private sessionEpoch: Epoch = asEpoch(0);

  constructor(options: BackgroundTaskBusOptions) {
    this.runner = options.runner;
    this.onReport = options.onReport;
    this.onLifecycle = options.onLifecycle;
    this.ledger = options.ledger;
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
    let persisted: ReturnType<BackgroundTaskLedger['get']> = undefined;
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
   * dsh 自己的后台作业 / 子代理跑完了。不进队列（那边已经执行完），
   * 只把正文收成和 `dispatch` 一样的汇报。
   *
   * `targetId` 是回调轮带回来的目标 id（`subagent` 的 `senderSessionId` 或 `jobId`）：
   * 同一次回调可能对应多条挂起任务（同一个可续写子代理被 `send_message` 连续唤醒），
   * 带 id 时按 id 精确归并结算；不带时仍按旧的查询重合 / FIFO 配对。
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
    if (spoken.clean === '') {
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
    if (this.hasHandedOffTasks()) {
      const task = this.takeMatchingAsyncPending(
        spoken.clean,
        spoken.canonicalUser,
        query,
        normalizedTarget !== '',
      );
      if (task !== undefined && this.advance(task, { type: 'complete' })) {
        this.dropTurn(task);
        const report = this.toReport(
          task.taskId,
          task.source,
          task.query,
          spoken,
          task.turnNo,
          attemptIdOf(task),
          deliveryIdOfTask(task),
        );
        this.writeLog(`  后台    异步回调完成 ${task.taskId} → ${preview(report.summary)}`);
        this.emitLifecycle({ type: 'completed', ...this.taskLifecycle(task), report });
        this.deliver(report);
        return;
      }
    }
    const taskId = this.allocateId();
    this.writeLog(`  后台    外部播报 ${taskId} → ${preview(spoken.clean)}`);
    this.deliver(this.toReport(taskId, 'dsh_background', query ?? '', spoken));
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
    const taskId = envelope?.taskId ?? meta?.taskId;
    const attemptId = envelope?.attemptId ?? meta?.attemptId;
    if (taskId === undefined || taskId === '' || attemptId === undefined || attemptId === '') {
      // S15.5 / R2-M4：无信封回调只保留受限兼容路径；身份不明的回调绝不按
      // target/FIFO 猜测（恢复路径更是如此）。
      if (envelope === null && meta?.taskId === undefined && meta?.attemptId === undefined) {
        this.ingestCompatibleLedgerAnnouncement(body, emotion, query, targetId);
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
    if (attempt.state !== 'running' && attempt.state !== 'unknown') {
      this.writeLog(`  后台    回调尝试状态 ${attempt.state} 不接受结果，仅审计`);
      return;
    }
    const callbackChild = envelope?.childId ?? meta?.childId;
    const callbackTarget = (targetId ?? meta?.targetId ?? '').trim();
    if (attempt.handoff === undefined) {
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
    if (attempt.asyncTargetId === undefined || attempt.asyncTargetId === '') {
      this.writeLog(`  后台    回调 target 不匹配 ${taskId}:${attemptId}，仅审计`);
      return;
    }
    if (attempt.handoff === 'continuable_subagent') {
      if (
        attempt.childId === undefined
        || attempt.childId === ''
        || callbackChild === undefined
        || callbackChild !== attempt.childId
      ) {
        this.writeLog(`  后台    回调 child 不匹配 ${taskId}:${attemptId}，仅审计`);
        return;
      }
    }
    if (callbackTarget !== attempt.asyncTargetId) {
      this.writeLog(`  后台    回调 target 不匹配 ${taskId}:${attemptId}，仅审计`);
      return;
    }
    const spoken = speakable(body, undefined, emotion);
    if (spoken.clean === '') {
      this.writeLog('  后台    外部播报为空，忽略');
      return;
    }
    const result: PersistedResult = {
      attemptId,
      status: 'completed',
      summary: spoken.verbatim ? clipSummary(spoken.clean, SUMMARY_LIMIT) : spoken.clean,
      ...(spoken.verbatim ? { verbatim: spoken.clean } : {}),
      speech: spoken.clean,
      emotion: spoken.emotion,
      ...(spoken.canonicalUser === undefined ? {} : { canonicalUser: spoken.canonicalUser }),
      ...(query === undefined || query === '' ? { query: task.query } : { query }),
    };
    let recorded: { readonly outcome: 'recorded'; readonly deliveryId: string } | { readonly outcome: 'deferred' };
    try {
      recorded = ledger.recordResult(taskId, attemptId, result);
    } catch (err) {
      this.writeLog(`  后台    账本回调结算被拒 ${taskId}:${attemptId}：${errorText(err)}`);
      return;
    }
    if (recorded.outcome === 'deferred') {
      this.writeLog(`  后台    回调结果暂存 ${taskId}:${attemptId}（取消待决，不播报）`);
      return;
    }
    const local = this.findLocalAttempt(taskId, attemptId);
    if (local !== undefined) {
      // S23.5.7：取消待确认期间的回调只交给账本；recordResult 会把它暂存为
      // deferred，本地 phase、lifecycle 与汇报都不动。
      if (local.phase.kind === 'cancelling') {
        this.writeLog(`  后台    取消待确认，回调只写入账本 ${taskId}:${attemptId}`);
        return;
      }
      if (this.advance(local, { type: 'complete' })) {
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
              recorded.deliveryId,
            );
        this.writeLog(
          `  后台    异步回调完成 ${taskId}:${attemptId}${report === undefined ? '' : ` → ${preview(report.summary)}`}`,
        );
        this.emitLifecycle(
          report === undefined
            ? { type: 'completed', ...this.taskLifecycle(local) }
            : { type: 'completed', ...this.taskLifecycle(local), report },
        );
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
      recorded.deliveryId,
    );
    this.writeLog(`  后台    外部回调完成 ${taskId}:${attemptId} → ${preview(report.summary)}`);
    this.deliver(report);
  }

  /**
   * S15.5 / R2-M4：带 ledger 时仍保留 S6 受限兼容路径。
   *
   * 只有当前进程派发、无恢复记录、未重试、且同一 child/target 在账本里只有
   * 一个 attempt 的挂起任务，才允许无信封回调按旧的 target/FIFO 归属结算。
   * 结算前先 `recordResult` 落账；任何条件不满足只审计。
   */
  private ingestCompatibleLedgerAnnouncement(
    body: string,
    emotion: string | undefined,
    query: string | undefined,
    targetId: string | undefined,
  ): void {
    const ledger = this.ledger;
    if (ledger === undefined) return;
    const spoken = speakable(body, undefined, emotion);
    if (spoken.clean === '') {
      this.writeLog('  后台    外部播报为空，忽略');
      return;
    }
    const normalizedTarget = (targetId ?? '').trim();
    const candidates = this.handedOffTasks().filter((task) => {
      if (attemptIdOf(task) === undefined) return false;
      if (normalizedTarget !== '' && asyncTargetOf(task) !== normalizedTarget) return false;
      return this.isCompatibleLedgerTask(task);
    });
    if (candidates.length === 0) {
      this.writeLog('  后台    无信封回调不属于任何可唯一归属的当进程任务，仅审计');
      return;
    }
    let task: TaskRecord | undefined;
    if (normalizedTarget !== '') {
      if (candidates.length !== 1) {
        this.writeLog(
          `  后台    无信封回调目标 ${normalizedTarget} 对应 ${candidates.length} 条执行，仅审计`,
        );
        return;
      }
      task = candidates[0];
    } else {
      task = this.pickByOverlap(candidates, spoken.clean, spoken.canonicalUser, query);
    }
    const targetAttemptId = task === undefined ? undefined : attemptIdOf(task);
    if (task === undefined || targetAttemptId === undefined) {
      this.writeLog('  后台    无信封回调无法唯一归属，仅审计');
      return;
    }
    const target = task;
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
    const result: PersistedResult = {
      attemptId: targetAttemptId,
      status: 'completed',
      summary: spoken.verbatim ? clipSummary(spoken.clean, SUMMARY_LIMIT) : spoken.clean,
      ...(spoken.verbatim ? { verbatim: spoken.clean } : {}),
      speech: spoken.clean,
      emotion: spoken.emotion,
      ...(spoken.canonicalUser === undefined ? {} : { canonicalUser: spoken.canonicalUser }),
      ...(target.query === '' ? {} : { query: target.query }),
    };
    let recorded:
      | { readonly outcome: 'recorded'; readonly deliveryId: string }
      | { readonly outcome: 'deferred' }
      | undefined = undefined;
    try {
      recorded = ledger.recordResult(target.taskId, targetAttemptId, result);
    } catch (err) {
      this.writeLog(
        `  后台    无信封回调账本结算被拒 ${target.taskId}:${targetAttemptId}：${errorText(err)}`,
      );
      return;
    }
    if (recorded === undefined) return;
    if (recorded.outcome === 'deferred') {
      this.writeLog(
        `  后台    无信封回调结果暂存 ${target.taskId}:${targetAttemptId}（取消待决，不播报）`,
      );
      return;
    }
    if (!this.advance(target, { type: 'complete' })) return;
    this.dropTurn(target);
    const report = target.silent
      ? undefined
      : this.toReport(
        target.taskId,
        target.source,
        target.query,
        spoken,
        target.turnNo,
        targetAttemptId,
        recorded.deliveryId,
      );
    this.writeLog(
      `  后台    无信封回调完成 ${target.taskId}:${targetAttemptId}${report === undefined ? '' : ` → ${preview(report.summary)}`}`,
    );
    this.emitLifecycle(
      report === undefined
        ? { type: 'completed', ...this.taskLifecycle(target) }
        : { type: 'completed', ...this.taskLifecycle(target), report },
    );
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
    if (attempt.handoff === undefined || attempt.asyncTargetId === undefined) return false;
    return this.hasUniqueChildTarget(attempt);
  }

  /** 账本里同一个 child（无 child 时用 target）不存在第二条 attempt。 */
  private hasUniqueChildTarget(attempt: PersistedAttempt): boolean {
    const ledger = this.ledger;
    if (ledger === undefined) return false;
    const key = attempt.childId ?? attempt.asyncTargetId;
    if (key === undefined || key === '') return false;
    let seen = 0;
    for (const task of ledger.list()) {
      for (const entry of task.attempts) {
        if ((entry.childId ?? entry.asyncTargetId) !== key) continue;
        seen += 1;
        if (seen > 1) return false;
      }
    }
    return seen === 1;
  }

  /** 旧 FIFO/重合度挑选逻辑；只看传入的候选，不碰其它在跑任务。 */
  private pickByOverlap(
    candidates: readonly TaskRecord[],
    clean: string,
    canonicalUser: string | undefined,
    query: string | undefined,
  ): TaskRecord | undefined {
    if (candidates.length === 0) return undefined;
    if (candidates.length === 1) return candidates[0];
    const haystack = bigramsOf(`${query ?? ''} ${canonicalUser ?? ''} ${clean}`);
    let best: TaskRecord | undefined;
    let bestScore = 0;
    for (const task of candidates) {
      const score = overlapScore(task.query, haystack);
      if (score > bestScore) {
        bestScore = score;
        best = task;
      }
    }
    return best ?? candidates[0];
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
    const report = this.toReport(
      primary.taskId,
      primary.source,
      combinedQuery,
      spoken,
      primary.turnNo,
      attemptIdOf(primary),
      deliveryIdOfTask(primary),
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
   * 从已移交任务里挑一条最可能是这次回调的任务。
   *
   * 只有一条就直接认领。多条时按 **2-gram 重合度** 打分（查询 vs 回调里的
   * query / 原意 / 正文）；最高分仍为 0（完全不重合）就按 FIFO 取最早那条 ——
   * 回调没带 query 时，dsh 通常按派发顺序结算。
   *
   * `onlyUnbound` 用于「回调带了 targetId、但没有任何任务绑到这个目标」：
   * 此时只能认领未绑定目标的任务，绝不能把已绑到别的目标的在跑任务错算完成。
   */
  private takeMatchingAsyncPending(
    clean: string,
    canonicalUser: string | undefined,
    query: string | undefined,
    onlyUnbound = false,
  ): TaskRecord | undefined {
    const candidates = this.handedOffTasks().filter((task) => {
      if (!onlyUnbound) return true;
      return task.phase.kind === 'handed_off' && task.phase.asyncTargetId === null;
    });
    if (candidates.length === 0) return undefined;
    if (candidates.length === 1) {
      const only = candidates[0];
      if (only === undefined) return undefined;
      this.clearAsyncTimer(only);
      return only;
    }
    const haystack = bigramsOf(`${query ?? ''} ${canonicalUser ?? ''} ${clean}`);
    let best: TaskRecord | undefined;
    let bestScore = 0;
    for (const task of candidates) {
      const score = overlapScore(task.query, haystack);
      if (score > bestScore) {
        bestScore = score;
        best = task;
      }
    }
    const picked = best ?? candidates[0];
    if (picked === undefined) return undefined;
    this.clearAsyncTimer(picked);
    return picked;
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
   * 汇报（S15.2 / R2-H7）。deliveryId 必须随汇报一起带出，不能丢。
   */
  private settleFromPersistedResult(
    task: TaskRecord,
    result: PersistedResult,
    deliveryId: string,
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
          deliveryId,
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
    for (const task of [...this.tasks.values()]) {
      if (task.phase.kind === 'completed' || task.phase.kind === 'unknown') {
        this.tasks.delete(taskKeyOf(task));
      }
    }
    this.expiredAsyncTargets.clear();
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
      ...(identity.deliveryId === undefined ? {} : { deliveryId: identity.deliveryId }),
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
    const state = lifecycleStateOf(found.phase);
    if (state === 'queued' || state === 'running' || state === 'completed') return found;
    return undefined;
  }

  /**
   * 终态记录退出登记表。仍要按轮去重的正常 completed 不走这里
   * （`finishOk` 不调用），所以 completed 的 dedupe 语义不变。
   */
  private dropTurn(task: TaskRecord): void {
    if (isTerminalBusPhase(task.phase)) this.tasks.delete(taskKeyOf(task));
  }

  /**
   * 正常完成的记录只有在「非静默且有轮次」时才需要留到下一次同轮去重；
   * 其余 completed 立即退出登记表。
   */
  private pruneCompleted(task: TaskRecord): void {
    if (task.phase.kind !== 'completed') return;
    if (!task.silent && task.turnNo !== undefined) return;
    this.tasks.delete(taskKeyOf(task));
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
      if (task.phase.kind === 'queued') n += 1;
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

  /** 排队顺序：先按创建顺序取要播报的，再取静默的。 */
  private takeNextQueued(): TaskRecord | undefined {
    let silent: TaskRecord | undefined;
    for (const task of this.tasks.values()) {
      if (task.phase.kind !== 'queued') continue;
      if (!task.silent) return task;
      silent ??= task;
    }
    return silent;
  }

  private async runTask(task: TaskRecord): Promise<void> {
    if (this.cycle === 'disposed' || task.phase.kind !== 'queued') return;
    if (!this.advance(task, { type: 'start' })) return;
    const controller = new AbortController();
    task.controller = controller;
    const attemptId = attemptIdOf(task);
    const deliveryId = deliveryIdOfTask(task);
    // 账本先落 attempt.started，再让 running 观察者/runner 看到。带 ledger 时
    // 起跑失败不能继续执行：外部副作用必须晚于 durable 状态。显式重试的
    // attempt 已由重试入口 `start` 过，这里不能重复写。
    if (this.ledger !== undefined && attemptId !== undefined && task.ledgerStarted !== true) {
      try {
        this.ledger.start(task.taskId, attemptId);
      } catch (err) {
        this.writeLog(`  后台    账本 start 失败 ${task.taskId}：${errorText(err)}`);
        if (!this.advance(task, { type: 'fail' })) {
          task.controller = null;
          return;
        }
        task.controller = null;
        this.dropTurn(task);
        this.emitLifecycle({
          type: 'failed',
          ...this.taskLifecycle(task),
          error: errorText(err),
        });
        return;
      }
    }
    this.emitLifecycle({ type: 'running', ...this.taskLifecycle(task) });
    try {
      const result = await this.runner.execute({
        taskId: task.taskId,
        ...(attemptId === undefined ? {} : { attemptId }),
        ...(deliveryId === undefined ? {} : { deliveryId }),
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
    if (asyncTargetId !== undefined) {
      // 同目标被重新派单时清掉旧墓碑，避免新任务自身的真实回调在结算后被旧墓碑误杀。
      this.expiredAsyncTargets.delete(asyncTargetId);
    }
    const attemptId = attemptIdOf(task);
    // 先持久化 handoff 目标，再把异步任务交给回调路由。bind 失败时宁可不收，
    // 也不能让一个没有 durable 目标的 attempt 被迟到回调自动结算。
    if (this.ledger !== undefined && attemptId !== undefined && asyncTargetId !== undefined) {
      const kind = asyncKind
        ?? (asyncChildId !== undefined && asyncChildId === asyncTargetId
          ? 'continuable_subagent'
          : 'job');
      try {
        this.ledger.bindHandoff(task.taskId, attemptId, {
          kind,
          asyncTargetId,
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
        let unknownRecorded = false;
        try {
          this.ledger.markUnknown(task.taskId, attemptId, 'handoff_persist_failed');
          unknownRecorded = true;
        } catch (markErr) {
          // markUnknown 也失败时不能伪造本地 unknown 投影，只留审计与清理。
          this.writeLog(
            `  后台    handoff 失败后账本 unknown 写入失败 ${task.taskId}:${attemptId}：${errorText(markErr)}`,
          );
        }
        // S15.4 / R2-M3：markUnknown 成功时本地任务必须同步离开 running；
        // 失败时也绝不遗留等待计时器（此路径本来尚未挂表）。
        if (unknownRecorded) this.finishUnknown(task, 'handoff_persist_failed');
        return;
      }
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
        if (outcome !== 'recorded') return;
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
    if (!this.advance(task, { type: 'handoff', asyncTargetId: asyncTargetId ?? null })) {
      this.dropPendingCallback(task, 'handoff_transition_rejected');
      return;
    }
    // 一次性上限，不轮询、不重试；正常回调/取消会把它清掉。
    this.armAsyncTimeout(task);
    this.writeLog(`  后台    异步移交 ${task.taskId}（等待 dsh 后台回调）`);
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
        this.tasks.delete(taskKeyOf(task));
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
 */
private recordLedgerResult(
  task: TaskRecord,
  status: 'completed' | 'failed',
  spoken?: Spoken,
  error?: string,
): 'recorded' | 'deferred' | 'failed' {
  const ledger = this.ledger;
  const attemptId = attemptIdOf(task);
  if (ledger === undefined || attemptId === undefined) return 'recorded';
  const summary = status === 'failed'
    ? FAILURE_SUMMARY
    : spoken === undefined
      ? ''
      : spoken.verbatim
        ? clipSummary(spoken.clean, SUMMARY_LIMIT)
        : spoken.clean;
  const value: PersistedResult = {
    attemptId,
    status,
    summary,
    ...(status === 'completed' && spoken !== undefined && spoken.verbatim
      ? { verbatim: spoken.clean }
      : {}),
    ...(status === 'completed' && spoken !== undefined && spoken.clean !== ''
      ? { speech: spoken.clean }
      : {}),
    ...(spoken === undefined ? {} : { emotion: spoken.emotion }),
    ...(spoken?.canonicalUser === undefined ? {} : { canonicalUser: spoken.canonicalUser }),
    ...(task.query === '' ? {} : { query: task.query }),
    ...(error === undefined ? {} : { speech: error }),
  };
  try {
    const outcome = ledger.recordResult(task.taskId, attemptId, value);
    if (outcome.outcome === 'deferred') return 'deferred';
    return 'recorded';
  } catch (err) {
    this.writeLog(`  后台    账本结果写入失败 ${task.taskId}：${errorText(err)}`);
    return 'failed';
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
    if (this.ledger !== undefined && attemptId !== undefined) {
      const outcome = this.recordLedgerResult(task, 'completed', spoken);
      if (outcome === 'deferred') {
        this.writeLog(`  后台    结果暂存 ${task.taskId}（取消待决，不播报）`);
        return;
      }
      if (outcome === 'failed') return;
    }
    if (!this.advance(task, { type: 'complete' })) return;
    this.pruneCompleted(task);
    const report = task.silent || spoken.clean === ''
      ? undefined
      : this.toReport(
          task.taskId,
          task.source,
          task.query,
          spoken,
          task.turnNo,
          attemptId,
          deliveryIdOfTask(task),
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
        try {
          this.ledger.markUnknown(task.taskId, attemptId, 'cancel_confirm_failed');
        } catch (markErr) {
          this.writeLog(`  后台    账本取消确认失败后 markUnknown 失败 ${task.taskId}：${errorText(markErr)}`);
        }
        this.finishUnknown(task, 'cancel_confirm_failed');
        return;
      }
    } else {
      this.advance(task, { type: 'cancel_requested' });
    }
    if (!this.advance(task, { type: 'cancel_confirmed' })) return;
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
    // unknown 不是终态，但仍要为严格匹配的迟到回调保留本地投影；有界淘汰
    // 最早的一条，账本才是 durable 事实。
    this.trimUnknownTasks();
    this.writeLog(`  后台    等待超时 ${task.taskId}：结果未知（账本 unknown，不按失败汇报）`);
    this.emitLifecycle({ type: 'unknown', ...this.taskLifecycle(task), reason });
  }

  /** unknown 本地投影只留最近 maxAsyncPending 条。 */
  private trimUnknownTasks(): void {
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
      if (task !== undefined) this.tasks.delete(taskKeyOf(task));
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
    if (options?.writeLedger !== false && this.ledger !== undefined && attemptId !== undefined) {
      const outcome = this.recordLedgerResult(task, 'failed', undefined, error);
      if (outcome === 'deferred') {
        this.writeLog(`  后台    失败暂存 ${task.taskId}（取消待决，不播报）`);
        return;
      }
      if (outcome === 'failed') return;
    }
    if (!this.advance(task, { type: 'fail' })) return;
    this.dropTurn(task);
    // 同目标还有同伴时，任务照常离开 running，但目标级失败汇报留到最后一条。
    const report = task.silent || options?.report === false ? undefined : this.failureReport(task);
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
    deliveryId?: string,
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
      attemptId === undefined || deliveryId === undefined
        ? undefined
        : { attemptId, deliveryId },
    );
  }

  private failureReport(task: TaskRecord): BackgroundTaskReport {
    return this.withMeta({
      taskId: task.taskId,
      source: task.source,
      query: task.query,
      summary: FAILURE_SUMMARY,
    }, task.turnNo, undefined, this.taskIdentity(task));
  }

  private taskIdentity(
    task: TaskRecord,
  ): { readonly attemptId: string; readonly deliveryId: string } | undefined {
    const identity = ledgerIdentityOf(task);
    if (identity === undefined) return undefined;
    return { attemptId: identity.attemptId, deliveryId: identity.deliveryId };
  }

  /**
   * `turnNo` / `canonicalUser` 由并行改动加在 `BackgroundTaskReport` 上。
   * 这里只在有值时挂上，避免把空原意或未编号的轮次写成 `undefined`。
   */
  private withMeta(
    report: BackgroundTaskReport,
    turnNo: number | undefined,
    canonicalUser: string | undefined,
    identity?: { readonly attemptId: string; readonly deliveryId: string },
  ): BackgroundTaskReport {
    const meta: {
      turnNo?: number;
      canonicalUser?: string;
      attemptId?: string;
      deliveryId?: string;
    } = {};
    if (turnNo !== undefined) meta.turnNo = turnNo;
    if (canonicalUser !== undefined && canonicalUser !== '') meta.canonicalUser = canonicalUser;
    if (identity !== undefined) {
      meta.attemptId = identity.attemptId;
      meta.deliveryId = identity.deliveryId;
    }
    if (
      meta.turnNo === undefined
      && meta.canonicalUser === undefined
      && meta.attemptId === undefined
    ) {
      return report;
    }
    return Object.assign({}, report, meta);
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
    readonly turnNo?: number;
    readonly source: BackgroundTaskSource;
    readonly query: string;
    readonly silent: boolean;
  } {
    const identity = lifecycleIdentityFields(task.identity);
    const base = {
      taskId: identity.taskId,
      ...(identity.attemptId === undefined ? {} : { attemptId: identity.attemptId }),
      ...(identity.deliveryId === undefined ? {} : { deliveryId: identity.deliveryId }),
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
   *    明确拒绝 → `rejectCancel`，它返回的 result/deliveryId 按正常结果路径汇报。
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
          try {
            ledger.markUnknown(task.taskId, identity.attemptId, 'cancel_confirm_failed');
          } catch (markErr) {
            this.writeLog(`  后台    确认失败后 markUnknown 失败 ${task.taskId}：${errorText(markErr)}`);
          }
          this.finishUnknown(task, 'cancel_confirm_failed');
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
                try {
                  ledger.markUnknown(task.taskId, identity.attemptId, 'cancel_confirm_failed');
                } catch (markErr) {
                  this.writeLog(`  后台    确认失败后 markUnknown 失败 ${task.taskId}：${errorText(markErr)}`);
                }
                this.finishUnknown(task, 'cancel_confirm_failed');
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

    return reportableCancelled;
  }

  /**
   * 已移交任务收到宿主拒绝（或宿主不支持）时收口。
   *
   * S23.5.5：rejectCancel 若带回了暂存结果，先回到取消前相位，再按正常
   * complete/fail 路径汇报，deliveryId 必须随报告一起带出。
   */
  private rejectHostCancellation(task: TaskRecord, code: string): void {
    if (task.phase.kind !== 'cancelling') return;
    const ledger = this.ledger;
    const identity = ledgerIdentityOf(task);
    if (ledger === undefined || identity === undefined) {
      this.advance(task, { type: 'cancel_rejected' });
      return;
    }
    let rejected:
      | { readonly outcome: 'rejected'; readonly result?: PersistedResult; readonly deliveryId?: string }
      | undefined = undefined;
    try {
      rejected = ledger.rejectCancel(task.taskId, identity.attemptId, code);
    } catch (err) {
      this.writeLog(`  后台    账本取消拒绝结算失败 ${task.taskId}：${errorText(err)}`);
      this.advance(task, { type: 'cancel_rejected' });
      return;
    }
    if (rejected?.result !== undefined && rejected.deliveryId !== undefined) {
      if (!this.advance(task, { type: 'cancel_rejected' })) return;
      this.settleFromPersistedResult(task, rejected.result, rejected.deliveryId, code);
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
  readonly handoff: HandoffInput | undefined;
}

export interface BackgroundTaskRetrierDeps {
  readonly ledger: BackgroundTaskLedger;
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
    const unknown = (attemptId: string, why: string): BackgroundRetryOutcome => ({
      outcome: 'unknown',
      taskId,
      attemptId,
      reason: why,
    });
    if (this.deps.isDisposed?.() === true) return rejected(undefined, '已释放，不再派发');
    if (typeof taskId !== 'string' || taskId.trim() === '') {
      return rejected(undefined, 'taskId 为空');
    }
    let task: ReturnType<BackgroundTaskLedger['get']> = undefined;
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
    const canContinue = ledger.canContinue(taskId);
    let fresh: { readonly taskId: string; readonly attemptId: string };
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
        rejected,
        unknown,
      );
    }
    const outcome = await this.deps.dispatch({
      taskId,
      attemptId: fresh.attemptId,
      query: current.query,
      source: current.source,
      silent: current.silent,
      handoff: descriptorForRetry(active),
    });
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

  private async continueExisting(
    taskId: string,
    query: string,
    active: PersistedAttempt,
    newAttemptId: string,
    rejected: (attemptId: string | undefined, why: string) => BackgroundRetryOutcome,
    unknown: (attemptId: string, why: string) => BackgroundRetryOutcome,
  ): Promise<BackgroundRetryOutcome> {
    const ledger = this.deps.ledger;
    const childId = active.childId;
    const parentSessionId = active.parentSessionId;
    if (childId === undefined || parentSessionId === undefined) {
      return rejected(newAttemptId, '缺少可续作的 child/parent 索引');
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
      return unknown(newAttemptId, '续作宿主没有返回三态结果');
    }
    if (result.outcome === 'accepted') {
      const target = active.asyncTargetId;
      if (target === undefined || target === '') {
        return this.markUnknown(taskId, newAttemptId, '缺少旧 descriptor 的持久目标');
      }
      if (result.targetId !== undefined && result.targetId !== '' && result.targetId !== target) {
        // R2 澄清第 3 条：新宿主证据与复制的目标不一致，不得改绑。
        return this.markUnknown(taskId, newAttemptId, '续作目标与复制 descriptor 不一致');
      }
      const handoff: HandoffInput = {
        kind: 'continuable_subagent',
        asyncTargetId: target,
        delegated: true,
        childId,
        ...(active.childLabel === undefined ? {} : { childLabel: active.childLabel }),
        ...(active.childCreatedAt === undefined ? {} : { childCreatedAt: active.childCreatedAt }),
        parentSessionId,
        ...(active.dshSessionId === undefined ? {} : { dshSessionId: active.dshSessionId }),
      };
      try {
        ledger.bindHandoff(taskId, newAttemptId, handoff);
      } catch (error) {
        return this.markUnknown(taskId, newAttemptId, `续作 handoff 落盘失败：${errorText(error)}`);
      }
      return { outcome: 'continuing', taskId, attemptId: newAttemptId };
    }
    if (result.outcome === 'rejected') {
      return this.recordContinuationFailure(
        taskId,
        newAttemptId,
        result.reason?.trim() || '宿主未接受续作',
      );
    }
    if (result.outcome === 'unknown') {
      return this.markUnknown(taskId, newAttemptId, result.reason?.trim() || '续作结果未知');
    }
    return unknown(newAttemptId, '续作宿主返回了未识别的结果');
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
      this.deps.ledger.recordResult(taskId, attemptId, {
        attemptId,
        status: 'failed',
        summary,
      });
    } catch (error) {
      return {
        outcome: 'unknown',
        taskId,
        attemptId,
        reason: `续作被拒但结果落账失败：${errorText(error)}`,
      };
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
function descriptorForRetry(attempt: PersistedAttempt): HandoffInput | undefined {
  if (attempt.handoff === undefined || attempt.asyncTargetId === undefined) return undefined;
  return {
    kind: attempt.handoff,
    asyncTargetId: attempt.asyncTargetId,
    delegated: false,
    ...(attempt.childId === undefined ? {} : { childId: attempt.childId }),
    ...(attempt.childLabel === undefined ? {} : { childLabel: attempt.childLabel }),
    ...(attempt.childCreatedAt === undefined ? {} : { childCreatedAt: attempt.childCreatedAt }),
    ...(attempt.parentSessionId === undefined ? {} : { parentSessionId: attempt.parentSessionId }),
    ...(attempt.dshSessionId === undefined ? {} : { dshSessionId: attempt.dshSessionId }),
  };
}
