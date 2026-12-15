/**
 * 进程内 dsh agent：直接调宿主 `SessionController`，不再拉起 `dsh` 子进程。
 *
 * 跟 `VoiceAgent` 对齐的只有策略（提示词、情绪、清洗、放手后的播报/回注）。
 * 会话指针是用户看得见的那一条，撤回**不会**偷偷 fork 走。
 *
 * follow 必须先于 prompt 拉开，并等到开场 `snapshot` 记下 `cursor`，
 * 否则 prompt 触发的早到增量会在没人读流的窗口里丢掉。
 */
import { randomUUID } from 'node:crypto';

import type { AnnouncementOutbox } from './voice/announcement-outbox.ts';
import type { BackgroundTaskLedgerV2 } from './voice/background-task-ledger-v2.ts';
import { isAbortBackendError } from './voice/backend-error.ts';
import { hasSubstantivePrefix, splitLeadingControlTags } from './voice/control-tags.ts';
import type { TurnTicket } from './voice/dialog-fsm.ts';
import { cleanForSpeech, containsLegacyAsyncMarker, parseEmotion } from './voice/emotion.ts';
import { extractBackgroundJobIdsFromNotice } from './voice/host-notice-parser.ts';
import { LedgerSpontaneousSettlement } from './voice/ledger-spontaneous-bridge.ts';
import type {
  AgentAnnouncer,
  AgentImage,
  AgentProvider,
  AgentReplyView,
  AnnounceMeta,
  TurnContext,
} from './voice/providers.ts';
import { isLegalHostAsyncTarget, normalizeDispatchLabel } from './voice/session/types.ts';
import type {
  AnnounceEvidence,
  AsyncDispatchTarget,
  HostSettledEvent,
  HostSettledStatus,
} from './voice/session/types.ts';
import { parseTaskResultEnvelope, splitTrailingTaskResultBlock } from './voice/task-envelope.ts';

/**
 * 空闲看门狗默认时长：这么久没有任何属于本轮的帧才判死。
 *
 * 不能再看墙钟总时长：跑一次 3–20 分钟的 `pwsh` 编译/构建时宿主一直在干活，
 * 只是不往 follow 里吐帧。60 s 死等会把正在编译的轮次掐掉，语音侧报失败、
 * dsh 网页端还在跑（脑裂）。
 */
const DEFAULT_IDLE_TIMEOUT_MS = 120_000;
/** 总时长硬上限默认关闭，长编译/长构建才能跑完。 */
const DEFAULT_MAX_DURATION_MS = 0;

/**
 * 常驻自发轮看门口断线后的重连间隔。短到用户察觉不到，又不至于在宿主重启时
 * 打出一串重连。
 */
const WATCHER_RETRY_MS = 500;

/**
 * 记住多少个语音侧 `requestId`。只用来认出「这一轮是我们自己 prompt 的」——
 * 太久以前的 id 不可能再出现在 in-flight 的轮次里，留 32 条足够。
 */
const VOICE_RPC_CAP = 32;

/**
 * 用户取消过的子代理墓碑上限。
 *
 * 宿主取消子代理后仍可能补一条 `subagent-settled` 自发轮（它先跑完再收到中断），
 * 记下 `childId` 把它拦住。只留最近 64 个：太老的 id 不可能再冒出来。
 */
const CANCELLED_CHILD_CAP = 64;

/** 宿主侧取消这一轮时抛的错。上游据此记 `cancelled` 而不是 `failed`。 */
export function createTurnAbortedError(): Error {
  const error = new Error('任务已在宿主侧取消');
  error.name = 'AbortError';
  (error as Error & { code?: string }).code = 'TURN_ABORTED';
  return error;
}

export function isTurnAbortedError(error: unknown): boolean {
  if (typeof error !== 'object' || error === null) return false;
  const name = (error as { name?: unknown }).name;
  const code = (error as { code?: unknown }).code;
  return name === 'AbortError' && code === 'TURN_ABORTED';
}

const EMPTY_REPLY: AgentReplyView = {
  text: '',
  speech: '',
  emotion: 'calm',
  path: 'dsh',
};

/** 浏览器提交的 prompt 片段。图片字节由宿主提升成持久引用。 */
export type HostPromptPart =
  | { readonly type: 'text'; readonly text: string }
  | { readonly type: 'image'; readonly mediaType: string; readonly data: string; readonly name?: string };

/** `session.list` 的一行。`origin === 'subagent'` 的不进用户可见列表。 */
export interface HostSessionSummary {
  readonly sessionId: string;
  readonly updatedAt: number;
  readonly origin?: string;
  readonly agentAvailable?: boolean;
  readonly running?: boolean;
  readonly blank?: boolean;
  readonly parentSessionId?: string;
  readonly cwd?: string;
  readonly projections?: {
    readonly kind?: 'cached' | 'sequenced';
    readonly asOfSeq?: number;
    readonly values?: Readonly<Record<string, unknown>>;
  };
}

/**
 * `follow` 的一帧。
 *
 * 正规形状是 `snapshot` / `event` / `assistant-stream`（见 session-controller 的
 * `SessionFollowFrame`）。这里把字段留宽，是为了同时认 `assistant/stream`、
 * `assistantStream`、`turn/done`、`idle` 这些线上会漂的别名。
 */
export interface HostSessionFollowFrame {
  readonly type: string;
  readonly cursor?: number;
  readonly seq?: number;
  readonly time?: number;
  readonly header?: unknown;
  readonly records?: readonly unknown[];
  readonly hasMore?: boolean;
  readonly projections?: unknown;
  readonly assistantStream?: unknown;
  readonly event?: unknown;
  readonly frame?: unknown;
  readonly data?: unknown;
  readonly chunk?: unknown;
  readonly delta?: string;
  readonly text?: string;
  readonly status?: string;
  readonly sessionId?: string;
}

/** 宿主 `SessionController` 里语音这条链路真正会碰到的方法。不依赖那个包。 */
export interface HostSessionController {
  list(
    request: Record<string, never>,
    signal: AbortSignal,
  ): Promise<{ readonly items: readonly HostSessionSummary[] }>;
  create(
    request: { readonly cwd?: string; readonly sessionId?: string; readonly agentPreset?: string },
  ): Promise<{ readonly sessionId: string }>;
  prompt(
    request: {
      readonly requestId: string;
      readonly sessionId: string;
      readonly mode: 'queue' | 'steer';
      readonly content: readonly HostPromptPart[];
      readonly clientTimeZone?: string;
    },
    signal: AbortSignal,
  ): Promise<{ readonly accepted: true }>;
  cancel(
    request: { readonly sessionId: string },
  ): { readonly accepted: true } | Promise<{ readonly accepted: true }>;
  follow(
    request: {
      readonly address: { readonly kind: 'session'; readonly sessionId: string };
      readonly activate?: boolean;
      readonly assistantStream?: true;
      readonly maxMessages?: number;
    },
    signal: AbortSignal,
  ): AsyncIterable<HostSessionFollowFrame>;
}

/**
 * 宿主 `jobController`：只认「杀掉一个后台 `job`」这一件事。
 *
 * `cancelTurn()` 拿它停 `bash` / `pwsh` 的 `run_in_background` 作业；没有这个
 * 服务时任务会继续在宿主机上跑，但语音侧至少不会假装已经停掉。
 */
export interface HostJobController {
  kill(request: { readonly sessionId: string; readonly jobId: string }): unknown;
}

/** 可选底层 `ctx.jobs` 服务（`jobController` 不可用时的 0.3 回退）。 */
export interface HostJobsService {
  kill(id: string, caller?: string, reason?: string): unknown;
}

/** 宿主 `subagents` 服务：负责按子会话 id 真正中断运行中的子代理（DSH 0.3 入口）。 */
export interface HostSubagentController {
  interrupt?(
    childSessionId: string,
    authority?: { readonly kind: 'user' },
  ): unknown;
  interruptByUser?(childSessionId: string): unknown;
}

export interface InProcessDshAgentOptions {
  readonly controller: HostSessionController;
  /** 传给 `session.create` 的 cwd。 */
  readonly workDir: string;
  /**
   * 可选的固定 id。不是「已经绑定」——第一次 `ensureSession` 时交给
   * `create({ cwd, sessionId })` 幂等收养，再用返回值绑定。
   * 显式 `bindSession` / 成功收养之后作废，不能再被「新建会话」收养回来。
   */
  readonly sessionId?: string;
  readonly log?: (line: string) => void;
  readonly outbox?: AnnouncementOutbox | null;
  /** 可选持久账本：离线自发终局回调直结账本并携带真实 `sourceRefs` 入队 Outbox。 */
  readonly ledger?: BackgroundTaskLedgerV2 | null;
  /** 可选：停后台 `job` 用。缺了只影响「取消得干不干净」。 */
  readonly jobController?: HostJobController | null;
  /** 可选：延迟读取宿主 `jobController`，兼容晚注册服务。 */
  readonly jobControllerOf?: () => HostJobController | null;
  /** 可选：底层 `ctx.jobs` 服务（`jobController` 缺失时的 0.3 回退）。 */
  readonly jobsService?: HostJobsService | null;
  /** 可选：延迟读取宿主 `ctx.jobs`。 */
  readonly jobsServiceOf?: () => HostJobsService | null;
  /** 可选：停运行中 `subagent` 用（宿主 `ctx.subagents`）。 */
  readonly subagentController?: HostSubagentController | null;
  /** 可选：延迟读取宿主 `ctx.subagents`，兼容晚注册服务。 */
  readonly subagentControllerOf?: () => HostSubagentController | null;
  /**
   * 常驻「自发轮」看门狗：dsh 把 `subagent` / 后台 `job` 跑完之后会自己开一轮
   * 把结果说出来，那一轮没有语音侧发起的 prompt。开了这个开关才会把它的正文
   * 转成播报。
   *
   * 默认 `false`：单测每轮只备一条 `follow` 脚本，多一条常驻 follow 会打乱脚本队列。
   */
  readonly watchSpontaneous?: boolean;
  /**
   * 空闲看门狗：这么久没有任何属于本轮的帧、也没有活跃的 `job` / `subagent`
   * 才判死。默认 2 分钟；`<= 0` 关闭。
   */
  readonly idleTimeoutMs?: number;
  /**
   * 可选的轮次总时长硬上限。默认 `0` = 不设短墙钟上限，长编译/长构建稳过；
   * 只有调用方显式传 `> 0` 才启用。
   */
  readonly maxDurationMs?: number;
  /** 可选时钟，单测用来把看门狗压到毫秒级。 */
  readonly now?: () => number;
}

interface NormalizedEvent {
  readonly type: string;
  readonly seq: number | null;
  readonly data: Record<string, unknown> | undefined;
  readonly sessionId: string | null;
}

/**
 * 一轮 in-flight。`reply` 在等的是 `active`；放手之后挪到 `background`，
 * 调用方先返回，帧继续读到 `turn/end`。
 */
class TurnState {
  readonly abort = new AbortController();
  readonly startedAt: number;
  readonly sessionId: string;
  readonly userText: string;
  readonly ticket: TurnTicket | null;
  readonly opened: Promise<void>;
  readonly early: Promise<void>;
  readonly done: Promise<void>;

  /** 最近一次收到属于本轮的非 `snapshot` 帧的时刻。看门狗只认它。 */
  lastActivityAt: number;
  baseline = -1;
  sawSnapshot = false;
  streamed = '';
  committed: string | null = null;
  /**
   * 本轮已有实质正文之后，宿主又在主会话里夹入了一条通知
   * （`subagent-settled` / `agent-message` / `tool-jobs`）。尾步可能只回
   * 一个遗留标记（宿主为拼接通知另起的 step），那是通知的收尾，不是新答案。
   */
  noticeSplicedAfterCommitted = false;
  firstTokenMs: number | null = null;
  detached = false;
  cancelled = false;
  settled = false;
  /** 宿主侧取消（`turn/end` `reason.kind === 'aborted' | 'cancelled'`）。 */
  hostAborted = false;
  /** 已经把 `prompt` 交给宿主。这之前收到的终态帧属于上一轮。 */
  promptDispatched = false;
  /** 打开 follow 时会话还忙：先到的终态帧可能是队列里上一轮的收尾。 */
  awaitingPriorTurnEnd = false;
  sawTurnStart = false;
  /** 尚未拿齐 `subagent/catalog` childId 的 `subagent` / `subagent_fork` 调用计数。 */
  pendingSubagentToolCalls = 0;
  /** 无 childId 的匿名子代理派发标记（无法按 id 逐条结算）。 */
  spawnedAnonymousSubagent = false;
  /** 这一轮派过（或续写过）的子代理 id。 */
  readonly startedSubagentIds = new Set<string>();
  /** 本轮内已经收到 `subagent-settled` 通知的子代理 id。 */
  readonly settledSubagentIds = new Set<string>();
  /** 已发出 `interrupt_agent`、尚未收到匹配 `tool/result` 的调用（callId → targetId）。 */
  readonly pendingInterruptCalls = new Map<string, string>();
  /** 这一轮注册过的后台 `job`（`run_in_background: true`）。 */
  readonly startedJobIds = new Set<string>();
  /** 已经结算的后台 `job`；`job/settled` 可能永远不来（aborted）。 */
  readonly settledJobIds = new Set<string>();
  /**
   * 异步移交绑定的目标 id：`subagent/catalog` 的 `childId`、`send_message` 的
   * `agent_id`，或第一个注册的后台 `jobId`。回调时用它精确归并结算。
   */
  asyncTargetId: string | null = null;
  /** 异步移交是后台 `job` 还是可续作子代理；与 `asyncTargetId` 一起交给宿主。 */
  asyncKind: 'job' | 'continuable_subagent' | null = null;
  /** 可续作子代理的 child id（job 场景为 null）。 */
  asyncChildId: string | null = null;
  /**
   * 本轮观测到的全部合法宿主异步目标，按**首次出现顺序**保存。
   *
   * 键是 `${kind}:${targetId}`；重复登记不改变首次顺序，只补齐先前缺失的标签。
   * `legalAsyncTargets()` 只从这里取值，不再按类型把 subagent 硬排在 job 前面。
   */
  readonly observedAsyncTargets = new Map<string, AsyncDispatchTarget>();
  error: Error | null = null;
  /** 当前续期中的看门狗句柄，`finally` 里清掉。 */
  watchdog: ReturnType<typeof setTimeout> | null = null;

  private openResolve: (() => void) | null = null;
  private earlyResolve: (() => void) | null = null;
  private doneResolve: (() => void) | null = null;

  constructor(
    sessionId: string,
    userText: string,
    ticket: TurnTicket | null,
    now: () => number,
  ) {
    this.sessionId = sessionId;
    this.userText = userText;
    this.ticket = ticket;
    this.startedAt = now();
    this.lastActivityAt = this.startedAt;
    this.opened = new Promise((resolve) => {
      this.openResolve = resolve;
    });
    this.early = new Promise((resolve) => {
      this.earlyResolve = resolve;
    });
    this.done = new Promise((resolve) => {
      this.doneResolve = resolve;
    });
  }

  touch(at: number): void {
    if (at > this.lastActivityAt) this.lastActivityAt = at;
  }

  /** 主轮结束时还有没结算的异步活：`subagent` 没回结果，或 `job` 还没 `job/settled`。 */
  hasUnsettledAsyncWork(): boolean {
    if (this.spawnedAnonymousSubagent || this.pendingSubagentToolCalls > 0) return true;
    for (const childId of this.startedSubagentIds) {
      if (!this.settledSubagentIds.has(childId)) return true;
    }
    for (const jobId of this.startedJobIds) {
      if (!this.settledJobIds.has(jobId)) return true;
    }
    return false;
  }

  /**
   * 登记一个本轮观测到的宿主异步目标。
   *
   * 非法目标（空白 id / 未知 kind）直接忽略；同一目标重复出现时保留首次顺序，
   * 先前缺 `label` 而这次带了合法标签才补齐，已有合法标签则保留第一个。
   */
  recordAsyncTarget(target: AsyncDispatchTarget): void {
    if (!isLegalHostAsyncTarget(target)) return;
    const { label: rawLabel, ...rest } = target;
    const label = normalizeDispatchLabel(rawLabel);
    const key = `${target.kind}:${target.targetId}`;
    const existing = this.observedAsyncTargets.get(key);
    if (existing === undefined) {
      this.observedAsyncTargets.set(key, {
        ...rest,
        ...(label === undefined ? {} : { label }),
      });
      return;
    }
    if (existing.label !== undefined || label === undefined) return;
    this.observedAsyncTargets.set(key, { ...existing, label });
  }

  /**
   * 本轮观测到的全部合法宿主异步目标（A-S2.9 统一判据），按首次出现顺序去重。
   *
   * 只认本轮的 catalog / send_message / job 注册 id；没有 childId 的匿名派发
   * 无法按 id 匹配终局，不是合法目标。
   */
  legalAsyncTargets(): readonly AsyncDispatchTarget[] {
    return [...this.observedAsyncTargets.values()];
  }

  /**
   * 本轮异步移交绑定的目标：优先未结算的精确目标，否则依次取首个未结算子代理或后台 job。
   * 全部已结算时仍返回本轮观测到的目标 —— `asyncDispatched` 只看宿主目标，不看结算状态。
   * 候选一律来自 {@link legalAsyncTargets}，目标合法性只走统一判据。
   */
  resolvedAsyncTargetId(): string | undefined {
    const targets = this.legalAsyncTargets();
    const primary = this.asyncTargetId;
    const settled = (target: AsyncDispatchTarget): boolean => (target.kind === 'job'
      ? this.settledJobIds.has(target.targetId)
      : this.settledSubagentIds.has(target.targetId));
    const primaryTarget = primary === null
      ? undefined
      : targets.find((target) => target.targetId === primary);
    if (primaryTarget !== undefined && !settled(primaryTarget)) return primaryTarget.targetId;
    // 兼容既有单目标优先级：未结算子代理优先于未结算 job，再按首次出现顺序。
    const unsettled = targets.find((target) => target.kind === 'continuable_subagent' && !settled(target))
      ?? targets.find((target) => !settled(target));
    if (unsettled !== undefined) {
      this.asyncKind = unsettled.kind;
      this.asyncChildId = unsettled.kind === 'continuable_subagent' ? unsettled.targetId : null;
      return unsettled.targetId;
    }
    if (primaryTarget !== undefined) return primaryTarget.targetId;
    const first = targets[0];
    if (first !== undefined) {
      this.asyncKind = first.kind;
      this.asyncChildId = first.kind === 'continuable_subagent' ? first.targetId : null;
      return first.targetId;
    }
    this.asyncKind = null;
    this.asyncChildId = null;
    return undefined;
  }

  releaseOpened(): void {
    const resolve = this.openResolve;
    if (resolve === null) return;
    this.openResolve = null;
    resolve();
  }

  releaseEarly(): void {
    const resolve = this.earlyResolve;
    if (resolve === null) return;
    this.earlyResolve = null;
    resolve();
  }

  releaseDone(): void {
    const resolve = this.doneResolve;
    if (resolve === null) return;
    this.doneResolve = null;
    resolve();
  }
}

interface JobFact {
  readonly jobId: string;
  readonly kind: string;
  readonly label: string;
  readonly startedAt: number;
  readonly owner: string;
}

interface SettledFact {
  readonly kind: string;
  readonly label: string;
  readonly settledAt: number;
}

/** 主会话观察到的有效 `job/settled`：正文通知靠它交叉校验并透传成败态。 */
interface SettledJobFact {
  readonly status: HostSettledStatus;
  readonly detail?: string;
}

interface ChildFact {
  readonly childId: string;
  readonly label: string;
  readonly at: number;
}

interface SnapshotCatalogEntry {
  readonly sessionId: string | null;
  readonly childId: string;
  readonly name: string;
  readonly data: Record<string, unknown>;
}

const TASK_RECENT_MS = 120_000;
const TASK_RECENT_MAX = 4;
const TASK_LABEL_MAX = 28;

/** 从 follow 帧里的 `job/*`、`subagent/catalog` 攒一句给快车道的事实。 */
class TaskMemo {
  private readonly running = new Map<string, JobFact>();
  private readonly recent: SettledFact[] = [];
  private readonly children = new Map<string, ChildFact>();
  private readonly mainSessionId: () => string | null;
  /** 会话级 `subagent/catalog` 别名表：同一名称可能对应多个 childId（重名歧义）。 */
  private readonly subagentNameToIds = new Map<string, Set<string>>();
  /** 已在 `subagent/catalog` 登记过的规范 childId。 */
  private readonly knownSubagentIds = new Set<string>();

  constructor(mainSessionId: () => string | null) {
    this.mainSessionId = mainSessionId;
  }

  /** 宿主还有在跑的 `job` / 派出去没回结果的子代理。看门狗据此续命。 */
  hasActiveWork(): boolean {
    return this.running.size > 0 || this.children.size > 0;
  }

  /** 在跑的 `job`（按开始时间，早的在前）。取消时按它逐个 `kill`。 */
  activeJobList(): readonly JobFact[] {
    return [...this.running.values()].sort((a, b) => a.startedAt - b.startedAt);
  }

  /** 还没回结果的子代理会话 id。取消时按它走宿主 `subagents.interrupt`。 */
  activeChildIds(): readonly string[] {
    return [...this.children.keys()];
  }

  forgetChildren(childIds: readonly string[]): void {
    for (const childId of childIds) this.children.delete(childId);
  }

  forgetJobs(jobIds: readonly string[]): void {
    for (const jobId of jobIds) this.running.delete(jobId);
  }

  /**
   * 把工具参数里的目标引用解析为规范 childId。
   *
   * 规范 ID 优先：已登记的 `knownSubagentIds` 原样保留，绝不被另一子代理的
   * 同名别名改写；未登记的引用按会话内唯一名称解析，重名歧义 fail-closed 返回
   * 空串；完全未知的原始值原样保留（兼容既有显式 childId 参数）。
   */
  resolveSubagentTarget(reference: string): string {
    const raw = reference.trim();
    if (raw === '') return '';
    if (this.knownSubagentIds.has(raw)) return raw;
    const ids = this.subagentNameToIds.get(raw);
    if (ids === undefined) return raw;
    if (ids.size !== 1) return '';
    const only = ids.values().next();
    return only.done === true ? '' : only.value;
  }

  /**
   * 事件是否归属于当前绑定的主会话：显式父会话必须一致，事件自身的
   * sessionId 只能是空（主会话流）或主会话 id；孙代/异父 catalog 不得污染别名表。
   */
  private catalogOwnedByMain(
    eventSessionId: string | null,
    data: Record<string, unknown> | undefined,
    mainOverride?: string,
  ): boolean {
    const main = (mainOverride ?? this.mainSessionId() ?? '').trim();
    if (main === '') return false;
    const rawParent = data?.['parentSessionId'];
    if (rawParent !== undefined && rawParent !== null) {
      if (typeof rawParent !== 'string') return false;
      const parent = rawParent.trim();
      if (parent !== '') return parent === main;
    }
    if (eventSessionId !== null && eventSessionId.trim() !== main) return false;
    return true;
  }

  private registerSubagentAlias(childId: string, name: string): void {
    if (childId === '') return;
    this.knownSubagentIds.add(childId);
    if (name === '') return;
    let ids = this.subagentNameToIds.get(name);
    if (ids === undefined) {
      ids = new Set<string>();
      this.subagentNameToIds.set(name, ids);
    }
    ids.add(childId);
  }

  /** 从开场 / 恢复 snapshot 预热子代理别名表（历史 catalog 不算活跃任务）。 */
  prewarmSnapshot(mainSessionId: string, frame: HostSessionFollowFrame): void {
    const main = (this.mainSessionId() ?? mainSessionId).trim();
    if (main === '') return;
    for (const entry of catalogEntriesFromSnapshotRecords(frame.records)) {
      if (!this.catalogOwnedByMain(entry.sessionId, entry.data, main)) continue;
      this.registerSubagentAlias(entry.childId, entry.name);
    }
    const projections = asRecord(frame.projections);
    const values = projections === null ? null : asRecord(projections['values']);
    const catalog = values?.['subagentCatalog'] ?? projections?.['subagentCatalog'];
    for (const entry of catalogEntriesFromProjection(catalog)) {
      if (!this.catalogOwnedByMain(entry.sessionId, entry.data, main)) continue;
      this.registerSubagentAlias(entry.childId, entry.name);
    }
  }

  /** 换绑 / 重置 / 关闭：旧会话上的事实全部作废。 */
  clearAll(): void {
    this.running.clear();
    this.recent.length = 0;
    this.children.clear();
    this.subagentNameToIds.clear();
    this.knownSubagentIds.clear();
  }

  /**
   * @param aborted 这条终态帧是宿主侧取消。只有 aborted 才清「还在跑」的事实 ——
   *   正常 `completed` 的 `turn/end` 之后，后台 `job` / 子代理往往还在跑
   *   （dsh 的 async-first 模式），清掉就会让看门狗以为活干完了。
   */
  observe(
    sessionId: string,
    type: string,
    data: Record<string, unknown> | undefined,
    aborted = false,
    eventSessionId: string | null = sessionId,
  ): void {
    if (type === 'job/registered') {
      const jobId = typeof data?.['jobId'] === 'string' ? data['jobId'] : '';
      if (jobId === '') return;
      this.running.set(jobId, {
        jobId,
        kind: typeof data?.['kind'] === 'string' ? data['kind'] : 'job',
        label: typeof data?.['label'] === 'string' ? data['label'] : '(无描述)',
        startedAt: typeof data?.['startedAt'] === 'number' ? data['startedAt'] : Date.now(),
        owner: sessionId,
      });
      return;
    }
    if (type === 'job/settled') {
      const jobId = typeof data?.['jobId'] === 'string' ? data['jobId'] : '';
      const job = this.running.get(jobId);
      if (job === undefined) return;
      this.running.delete(jobId);
      const finishedAt = data?.['finishedAt'];
      const settledAt = data?.['settledAt'];
      this.recent.unshift({
        kind: job.kind,
        label: job.label,
        settledAt: typeof finishedAt === 'number' && Number.isFinite(finishedAt)
          ? finishedAt
          : typeof settledAt === 'number' && Number.isFinite(settledAt)
            ? settledAt
            : Date.now(),
      });
      if (this.recent.length > TASK_RECENT_MAX) this.recent.length = TASK_RECENT_MAX;
      return;
    }
    if (type === 'subagent/catalog') {
      // 只有 catalog 带真正的 `childId`（= 子代理会话 id，取消时要按它 `interrupt`）。
      // `tool/call` 里没有这个 id，所以不在这里造占位：用假 id 取消会打到不存在的会话。
      const childId = typeof data?.['childId'] === 'string' ? data['childId'].trim() : '';
      if (childId === '') return;
      // 孙代 / 异父子代理的 catalog 不属于当前绑定主会话：忽略，避免同名污染别名表。
      if (!this.catalogOwnedByMain(eventSessionId, data)) return;
      const rawName = typeof data?.['name'] === 'string' ? data['name'].trim() : '';
      this.registerSubagentAlias(childId, rawName);
      const label = typeof data?.['label'] === 'string' ? data['label'] : rawName;
      this.children.set(childId, {
        childId,
        label,
        at: typeof data?.['childCreatedAt'] === 'number' ? data['childCreatedAt'] : Date.now(),
      });
      return;
    }
    /*
     * 可续写子代理被 `send_message` 重新唤醒时不会再发 `subagent/catalog`。
     * 这里补一条占位，用户说「别查了」时才能按 `sessionId` 取消到它。
     */
    if (type === 'tool/call' && sessionId === this.mainSessionId() && toolNameOf(data) === 'send_message') {
      const targetId = this.resolveSubagentTarget(subagentTargetReferenceFromToolCall(data));
      if (targetId === '' || targetId === this.mainSessionId() || this.children.has(targetId)) return;
      this.children.set(targetId, { childId: targetId, label: '继续子代理', at: Date.now() });
      return;
    }
    /*
     * DSH 0.3 宿主内建 `interrupt_agent` 工具：解析到的规范目标已由宿主停掉，
     * 从活跃子代理集合里移除；重名歧义 / 未解析时什么也不删，绝不误停。
     */
    if (type === 'tool/call' && sessionId === this.mainSessionId() && toolNameOf(data) === 'interrupt_agent') {
      // 带 callId 的调用要等匹配 tool/result 确认成功后才移出活跃集合；
      // 无 callId 的极简夹具保持原有即时收敛。
      if (toolCallIdOf(data) !== '') return;
      const targetId = this.resolveSubagentTarget(subagentTargetReferenceFromToolCall(data));
      if (targetId !== '' && targetId !== this.mainSessionId()) this.children.delete(targetId);
      return;
    }
    if (type === 'subagent/settled' || type === 'subagent/end') {
      const childId = typeof data?.['childId'] === 'string' ? data['childId'] : '';
      if (childId !== '') this.children.delete(childId);
      return;
    }
    /*
     * dsh 唤醒主会话时会把「谁回来了」写进 `source`：那正是子代理交结果的时刻。
     * 以前这里靠「主会话下一次 `turn/start`」清，会把**还在跑**的兄弟子代理一起忘掉。
     */
    if (type === 'user/message' && sessionId === this.mainSessionId()) {
      const source = asRecord(data?.['source']);
      const kind = typeof source?.['kind'] === 'string' ? source['kind'] : '';
      if (kind !== 'subagent-settled' && kind !== 'agent-message') return;
      const childId = typeof source?.['senderSessionId'] === 'string' ? source['senderSessionId'] : '';
      if (childId !== '') this.children.delete(childId);
      return;
    }
    /*
     * 宿主 aborted 时主会话的 `job/settled` 可能永远不来；只清主会话自己名下的 job，
     * 不清空独立运行的子代理（子代理需走 `subagents.interrupt` 显式取消，同步失败时还要保留重试）。
     */
    if (type === 'turn/end' && sessionId === this.mainSessionId() && aborted) {
      for (const [jobId, job] of this.running) {
        if (job.owner === sessionId) this.running.delete(jobId);
      }
    }
  }

  describe(): string {
    const now = Date.now();
    const jobs = [...this.running.values()].sort((a, b) => a.startedAt - b.startedAt);
    const main = this.mainSessionId();
    const parts: string[] = [];
    for (const job of jobs) {
      const who = job.owner === main ? '' : '子代理的 ';
      parts.push(`${who}${job.kind}「${clipTask(job.label)}」已跑 ${taskSeconds(now - job.startedAt)}`);
    }
    for (const child of this.children.values()) {
      parts.push(`子代理「${clipTask(child.label)}」已派出、还没回结果`);
    }
    if (parts.length > 0) {
      return `后台任务：在跑 ${parts.length} 个 —— ${parts.join('；')}。`;
    }
    const last = this.recent[0];
    if (last !== undefined && now - last.settledAt <= TASK_RECENT_MS) {
      return `后台任务：现在没有在跑的；刚结束 ${last.kind}「${clipTask(last.label)}」`
        + `（${taskSeconds(now - last.settledAt)}前）。`;
    }
    return '后台任务：现在没有任何后台任务在跑，也没刚结束的。';
  }
}

/** 自发轮是谁开的。只有 `spontaneous`（以及无主轮在跑的 `unknown`）才播报。 */
type WatcherOrigin = 'unknown' | 'voice_prompt' | 'web_user' | 'spontaneous';

/**
 * 常驻看门狗里「当前这一轮」的累加器。
 *
 * 与 `TurnState` 分开：这里不做看门狗 / 票据，只回答「这一轮结束时该不该念」。
 */
interface WatcherTurn {
  seq: number;
  /** 本轮见过 `turn/start` 才算一次真正的回调轮；单条 `idle` 只是收尾帧。 */
  sawTurnStart: boolean;
  origin: WatcherOrigin;
  /** 唤醒这一轮的用户消息类型：`agent-message` / `subagent-settled` / `tool-jobs` / `schedule`。 */
  sourceKind: string;
  /** 这次唤醒来自哪个子代理 / 后台 job；空串 = 没有具体目标。 */
  sourceTargetId: string;
  /** 本轮全部宿主通知证据（按 targetId 原地升级，终局证据不被进度降级）。 */
  evidences: AnnounceEvidence[];
  /** 最近一条 `tool-jobs` 通知的 `data.id`，供同轮 `job_output` 显式绑定复用。 */
  lastToolJobNoticeId: string;
  /** 本轮 `tool-jobs` 通知是否已给出显式 jobId 或正文 jobId（即使校验被拒也不再回退 `job_output`）。 */
  toolJobNoticeNamed: boolean;
  /** `schedule` 等非任务系统通知的 `data.id`，用于离线幂等键。 */
  scheduleNoticeId: string;
  /** 当前 step 因晚到进度或已取消/重复结算被屏蔽：不得覆盖已有终局正文。 */
  stepIgnored: boolean;
  /** 当前 step 的整段正文 / 流式增量；step 边界或 turn 结束时封存。 */
  stepCommitted: string;
  stepStreamed: string;
  /**
   * 已封存但只有控制头（情绪头 / `[原意]`）的 step。
   *
   * 与仓根 `mergeSpontaneousAssistantText` 同语义：这种 step 不丢弃，而是把
   * 头部并进下一个有实质正文的 step，避免下一步把情绪/原意整条盖掉。
   */
  pendingStepHeader: string;
  /** 本轮已封存的最新有效可播报结果；空串 = 还没念得出口的正文。 */
  substantiveText: string;
  spawnedSubagent: boolean;
  readonly startedJobIds: Set<string>;
  readonly settledJobIds: Set<string>;
  /** 已发出 `interrupt_agent`、尚未收到匹配 `tool/result` 的调用（callId → targetId）。 */
  readonly pendingInterruptCalls: Map<string, string>;
}

function newWatcherTurn(seq: number): WatcherTurn {
  return {
    seq,
    sawTurnStart: false,
    origin: 'unknown',
    sourceKind: '',
    sourceTargetId: '',
    evidences: [],
    lastToolJobNoticeId: '',
    toolJobNoticeNamed: false,
    scheduleNoticeId: '',
    stepIgnored: false,
    stepCommitted: '',
    stepStreamed: '',
    pendingStepHeader: '',
    substantiveText: '',
    spawnedSubagent: false,
    startedJobIds: new Set<string>(),
    settledJobIds: new Set<string>(),
    pendingInterruptCalls: new Map<string, string>(),
  };
}

function watcherHasUnsettledAsync(turn: WatcherTurn): boolean {
  if (turn.spawnedSubagent) return true;
  for (const jobId of turn.startedJobIds) {
    if (!turn.settledJobIds.has(jobId)) return true;
  }
  return false;
}

export class InProcessDshAgent implements AgentProvider {
  readonly name = 'dsh';

  private readonly controller: HostSessionController;
  private readonly workDir: string;
  private readonly log: (line: string) => void;
  private readonly outbox: AnnouncementOutbox | null;
  /** 可选持久账本：离线自发终局回调直结账本并携带真实 `sourceRefs` 入队 Outbox。 */
  private readonly ledger: BackgroundTaskLedgerV2 | null;
  private readonly jobController: HostJobController | null;
  private readonly jobControllerOf: (() => HostJobController | null) | null;
  private readonly jobsService: HostJobsService | null;
  private readonly jobsServiceOf: (() => HostJobsService | null) | null;
  private readonly subagentController: HostSubagentController | null;
  private readonly subagentControllerOf: (() => HostSubagentController | null) | null;
  /**
   * 用户取消过的子代理墓碑（有界）。它们的 `subagent-settled` 自发轮不再播报，
   * 也不进离线待补播 —— 用户已经说「别查了」，再念一遍结果就是幽灵播报。
   */
  private readonly cancelledChildren = new Set<string>();
  /**
   * 已经完整发出过终局 `subagent-settled` 的子代理去重表（仅抑制重复结算，绝不因 `agent-message` 抑制首次结算）。
   */
  private readonly recentSettledChildren = new Map<string, number>();
  /** 宿主原生结算事件钩子（S16.1）：由总线 / Cascade 桥 / 测试注入。 */
  private nativeSettledHandler: ((event: HostSettledEvent) => void) | null = null;
  /**
   * 自发终局结算协调器（S16.2 策略 A1 / S26）：原生 settled 预结算、Phase B 正文
   * 入队 Outbox、离线→重连桥接的唯一状态机。CLI 与 Web 共用同一份实现。
   */
  private readonly spontaneousSettlement: LedgerSpontaneousSettlement;
  private readonly watchSpontaneous: boolean;
  private readonly tasks: TaskMemo;
  private readonly idleTimeoutMs: number;
  private readonly maxDurationMs: number;
  private readonly now: () => number;

  /** 构造时带来的 id，仅用于首次未绑定时的初始收养；显式指定或清空后作废。 */
  private configuredId: string | null;
  private boundSessionId: string | null = null;
  /** 换绑或销毁时 +1。在途 open 只有 epoch 仍等于进入时的值才可以写回 `boundSessionId`。 */
  private openEpoch = 0;
  private opening: Promise<string> | null = null;
  private active: TurnState | null = null;
  private background: TurnState | null = null;
  private tail: Promise<void> = Promise.resolve();
  private liveSink: ((text: string) => void) | null = null;
  private announcer: AgentAnnouncer | null = null;
  private detachedSink: ((userText: string, answer: string, spoken: boolean) => void) | null = null;
  /** 语音侧自己发起的 prompt id：看门狗据此认出「这一轮不是自发轮」。 */
  private readonly voiceRpcIds = new Set<string>();
  private watcherAbort: AbortController | null = null;
  private watcherSessionId: string | null = null;
  private watcherRetry: ReturnType<typeof setTimeout> | null = null;
  private disposed = false;

  constructor(options: InProcessDshAgentOptions) {
    this.controller = options.controller;
    this.workDir = options.workDir;
    const configured = options.sessionId?.trim();
    this.configuredId = configured === undefined || configured === '' ? null : configured;
    this.log = options.log ?? (() => {});
    this.ledger = options.ledger ?? null;
    this.outbox = options.outbox === undefined ? (this.ledger?.outbox ?? null) : options.outbox;
    this.jobController = options.jobController ?? null;
    this.jobControllerOf = options.jobControllerOf ?? null;
    this.jobsService = options.jobsService ?? null;
    this.jobsServiceOf = options.jobsServiceOf ?? null;
    this.subagentController = options.subagentController ?? null;
    this.subagentControllerOf = options.subagentControllerOf ?? null;
    this.watchSpontaneous = options.watchSpontaneous === true;
    this.idleTimeoutMs = options.idleTimeoutMs ?? DEFAULT_IDLE_TIMEOUT_MS;
    this.maxDurationMs = options.maxDurationMs ?? DEFAULT_MAX_DURATION_MS;
    this.now = options.now ?? (() => Date.now());
    this.tasks = new TaskMemo(() => this.boundSessionId);
    this.spontaneousSettlement = new LedgerSpontaneousSettlement({
      log: (line) => this.log(line),
    });
  }

  /** 当前绑定的会话。还没 `ensureSession` / `bindSession` 时是 null。 */
  get sessionId(): string | null {
    return this.boundSessionId;
  }

  /** 对 UI 暴露的目标会话：优先返回已绑定 ID，启动首轮前返回待收养的持久化 ID。 */
  get targetSessionId(): string | null {
    return this.boundSessionId ?? this.configuredId;
  }

  /**
   * 已绑定就直接返回。否则 `create({ cwd })`，构造时给过 id 就一并带上让宿主收养。
   * 进入时记下 `openEpoch`：中途换绑或销毁则丢掉这次结果，不把过期 id 交出去。
   */
  async ensureSession(): Promise<string> {
    if (this.disposed) throw new Error('InProcessDshAgent 已关闭');
    if (this.boundSessionId !== null) return this.boundSessionId;
    const pending = this.opening;
    if (pending !== null) return pending;
    const myEpoch = this.openEpoch;
    const created = this.openBoundSession();
    this.opening = created;
    try {
      const id = await created;
      if (this.disposed || this.openEpoch !== myEpoch) {
        throw new Error(this.disposed ? 'InProcessDshAgent 已关闭' : '会话绑定已变更');
      }
      return id;
    } finally {
      if (this.opening === created) this.opening = null;
    }
  }

  /**
   * 换绑定的会话。在途的那一轮（含已经放手、还在后台收尾的）按旧 id 取消，
   * 避免下一轮还挂在旧 follow 上。
   * `null` 是解绑：即使当前还没绑上，也必须丢掉构造时的 id，不能再收养回来。
   */
  bindSession(sessionId: string | null): void {
    const trimmed = sessionId === null ? '' : sessionId.trim();
    const next = trimmed === '' ? null : trimmed;
    if (next === this.boundSessionId && this.configuredId === null) return;
    this.openEpoch += 1;
    this.opening = null;
    this.stopWatcher();
    this.cancelInFlight();
    this.boundSessionId = next;
    this.configuredId = null;
    this.tasks.clearAll();
    this.recentSettledChildren.clear();
    if (next !== null) this.ensureWatcher(next);
  }

  /** 用户可见会话：去掉子代理，按 `updatedAt` 从新到旧，最多 `limit` 条。 */
  async listSessions(limit = 30): Promise<readonly HostSessionSummary[]> {
    if (this.disposed) throw new Error('InProcessDshAgent 已关闭');
    const page = await this.controller.list({}, new AbortController().signal);
    const visible = page.items.filter((item) => item.origin !== 'subagent');
    visible.sort((left, right) => right.updatedAt - left.updatedAt);
    const cap = Number.isFinite(limit) ? Math.max(0, Math.trunc(limit)) : 0;
    return visible.slice(0, cap);
  }

  setAnnouncer(cb: AgentAnnouncer | null): void {
    this.announcer = cb;
  }

  setDetachedAnswerSink(
    cb: ((userText: string, answer: string, spoken: boolean) => void) | null,
  ): void {
    this.detachedSink = cb;
  }

  attachLiveSink(sink: ((text: string) => void) | null): void {
    this.liveSink = sink;
  }

  /** 注册宿主原生结算事件钩子（S16.1）。已销毁后不再接受新钩子。 */
  setNativeSettledHandler(cb: ((event: HostSettledEvent) => void) | null): void {
    this.nativeSettledHandler = this.disposed ? null : cb;
  }

  /**
   * 票据对不上当前在途轮就丢掉，避免迟到的取消杀掉下一轮。
   *
   * 没有票据 = 用户明说「别查了 / 取消任务」：除了停主轮，还要把这一轮派出去的
   * 子代理和后台 `job` 一并停掉 —— 主轮早就结束了（async-first），只停主轮等于
   * 什么都没停。
   */
  cancelTurn(ticket?: TurnTicket): void {
    const turn = this.matchTurn(ticket);
    if (ticket === undefined) this.cancelBackgroundWork();
    if (turn === null) {
      if (ticket !== undefined) {
        this.log(`  取消    票据过期（#${ticket.no}/${ticket.gen}）→ 丢弃`);
      }
      return;
    }
    this.cancelTurnNow(turn);
  }

  /**
   * 不取消宿主那一轮，只放开正在等的调用方。答完后走播报 / 回注，跟 `VoiceAgent` 同一条口。
   */
  detachTurn(ticket?: TurnTicket): void {
    const turn = this.matchTurn(ticket);
    if (turn === null) {
      if (ticket !== undefined) {
        this.log(`  放手    票据过期（#${ticket.no}/${ticket.gen}）→ 丢弃`);
      }
      return;
    }
    if (turn.detached || turn.settled) return;
    turn.detached = true;
    if (this.active === turn) {
      this.background = turn;
      this.active = null;
    }
    this.log('  放手    调用方已摘掉，答案之后从播报口出');
    turn.releaseEarly();
  }

  dshBusy(): boolean {
    return this.active !== null || this.background !== null;
  }

  hasActiveBackgroundWork(): boolean {
    return this.tasks.hasActiveWork();
  }

  taskStatus(): string {
    return this.tasks.describe();
  }

  /**
   * 固定会话上不 fork。快车道抢答成功时，历史里会留下没被听到的一轮；
   * 调用方用 `'none'` 决定补上下文的措辞。
   */
  rollbackTurn(ticket?: TurnTicket): void {
    const who = ticket === undefined ? '' : ` #${ticket.no}/${ticket.gen}`;
    this.log(`  回溯    跳过：固定绑定的会话不静默 fork${who}`);
  }

  takeRollbackOutcome(): 'ok' | 'failed' | 'none' {
    return 'none';
  }

  /** 丢掉绑定。下一次 `ensureSession` 重新 create，不再收养构造时的 id。 */
  reset(): void {
    this.openEpoch += 1;
    this.opening = null;
    this.stopWatcher();
    this.cancelInFlight();
    this.boundSessionId = null;
    this.configuredId = null;
    this.tasks.clearAll();
    this.recentSettledChildren.clear();
    this.log('  会话    已重置，下一轮重新创建');
  }

  /** 取消在途轮并摘掉回调。重复调用无事。 */
  dispose(): void {
    if (this.disposed) return;
    this.disposed = true;
    this.openEpoch += 1;
    this.opening = null;
    this.stopWatcher();
    this.cancelInFlight();
    this.tasks.clearAll();
    this.recentSettledChildren.clear();
    this.voiceRpcIds.clear();
    this.nativeSettledHandler = null;
    this.liveSink = null;
    this.announcer = null;
    this.detachedSink = null;
    this.log('  会话    已关闭');
  }

  reply(
    asrText: string,
    image?: AgentImage,
    note?: string,
    turn?: TurnContext,
  ): Promise<AgentReplyView> {
    const run = this.tail.then(
      () => this.replyOnce(asrText, image, note, turn),
      () => this.replyOnce(asrText, image, note, turn),
    );
    this.tail = run.then(() => undefined, () => undefined);
    return run;
  }

  private async openBoundSession(): Promise<string> {
    const myEpoch = this.openEpoch;
    const configured = this.configuredId;
    if (configured !== null) {
      // `sessionController.create({ cwd, sessionId })` 只允许复用「同 cwd 且空白」的会话；
      // 跨目录或已有历史轮次的会话直接走 `follow()` / `prompt()` 即可自动恢复，不能再调 `create`。
      let exists = false;
      try {
        const page = await this.controller.list({}, new AbortController().signal);
        exists = page.items.some((item) => item.sessionId === configured && item.origin !== 'subagent');
      } catch {
        exists = false;
      }
      if (exists) {
        if (this.disposed || this.openEpoch !== myEpoch) {
          throw new Error(this.disposed ? 'InProcessDshAgent 已关闭' : '会话绑定已变更');
        }
        if (this.boundSessionId === null) this.boundSessionId = configured;
        this.configuredId = null;
        const bound = this.boundSessionId ?? configured;
        this.ensureWatcher(bound);
        this.log(`  会话    采用已有 ${bound}`);
        return bound;
      }
    }
    if (this.disposed || this.openEpoch !== myEpoch) {
      throw new Error(this.disposed ? 'InProcessDshAgent 已关闭' : '会话绑定已变更');
    }
    const created = await this.controller.create(
      configured === null
        ? { cwd: this.workDir }
        : { cwd: this.workDir, sessionId: configured },
    );
    const id = created.sessionId.trim();
    if (id === '') throw new Error('session.create 没有返回 sessionId');
    if (this.disposed || this.openEpoch !== myEpoch) {
      throw new Error(this.disposed ? 'InProcessDshAgent 已关闭' : '会话绑定已变更');
    }
    if (this.boundSessionId === null) this.boundSessionId = id;
    this.configuredId = null;
    const bound = this.boundSessionId ?? id;
    this.ensureWatcher(bound);
    this.log(`  会话    ${configured === null ? '新建' : '采用'} ${bound}`);
    return bound;
  }

  private async replyOnce(
    asrText: string,
    image: AgentImage | undefined,
    note: string | undefined,
    turnContext: TurnContext | undefined,
  ): Promise<AgentReplyView> {
    if (this.disposed) throw new Error('InProcessDshAgent 已关闭');
    const promptText = formatPrompt(asrText, note);
    const sessionId = await this.ensureSession();
    if (this.disposed) throw new Error('InProcessDshAgent 已关闭');
    // 已经绑好的会话不会走 `openBoundSession`，这里再保一次常驻看门狗。
    this.ensureWatcher(sessionId);
    const turn = new TurnState(sessionId, promptText, turnContext?.ticket ?? null, this.now);
    this.active = turn;
    this.armWatchdog(turn, this.initialWatchdogDelay(turn));
    try {
      return await this.runTurn(turn, promptText, image);
    } finally {
      this.clearWatchdog(turn);
      if (this.active === turn) this.active = null;
    }
  }

  private initialWatchdogDelay(turn: TurnState): number | null {
    const idle = this.idleTimeoutMs > 0 ? this.idleTimeoutMs : null;
    const max = this.maxDurationMs > 0
      ? Math.max(1, this.maxDurationMs - (this.now() - turn.startedAt))
      : null;
    if (idle === null) return max;
    if (max === null) return idle;
    return Math.min(idle, max);
  }

  /** 续期看门狗。每次到期自己决定「再排一次」还是判死。 */
  private armWatchdog(turn: TurnState, delay: number | null): void {
    this.clearWatchdog(turn);
    if (delay === null) return;
    // 不调用 unref()：`replyOnce` 的 `finally` 一定会 `clearWatchdog(turn)`，不会挂住进程；
    // 若 unref，Node 22 单文件隔离测试里 mock follow 挂在纯 Promise 上时，
    // 事件循环会因零活跃句柄提前退出而报 Promise pending。
    const timer = setTimeout(() => {
      turn.watchdog = null;
      this.onWatchdogExpired(turn);
    }, Math.max(10, delay));
    turn.watchdog = timer;
  }

  private clearWatchdog(turn: TurnState): void {
    if (turn.watchdog === null) return;
    clearTimeout(turn.watchdog);
    turn.watchdog = null;
  }

  /**
   * 看门狗到期。只有「既没有活跃 job/subagent，又持续 `idleTimeoutMs` 零事件」
   * 才是真卡死；真卡死时先把宿主那一轮也取消，避免语音侧报失败而网页端还在跑。
   */
  private onWatchdogExpired(turn: TurnState): void {
    if (turn.detached || turn.settled || turn.cancelled) return;
    if (this.maxDurationMs > 0 && this.now() - turn.startedAt >= this.maxDurationMs) {
      this.cancelHostBestEffort(turn.sessionId);
      turn.error = new Error(`等待 turn 总时长超时（${this.maxDurationMs} ms）`);
      this.log(`  dsh     ${turn.error.message}`);
      this.markDone(turn);
      return;
    }
    if (this.tasks.hasActiveWork()) {
      // 长编译/长构建还在跑，只是不吐帧。续命，不判超时。
      turn.touch(this.now());
      this.armWatchdog(turn, this.initialWatchdogDelay(turn));
      return;
    }
    if (this.idleTimeoutMs <= 0) {
      // 空闲看门狗关着，只剩总时长上限；没到上限就按剩余时间再排一次。
      this.armWatchdog(turn, this.initialWatchdogDelay(turn));
      return;
    }
    const idleFor = this.now() - turn.lastActivityAt;
    if (idleFor < this.idleTimeoutMs) {
      const remainingIdle = Math.max(10, this.idleTimeoutMs - idleFor);
      const remainingMax = this.maxDurationMs > 0
        ? Math.max(10, this.maxDurationMs - (this.now() - turn.startedAt))
        : remainingIdle;
      this.armWatchdog(turn, Math.min(remainingIdle, remainingMax));
      return;
    }
    this.cancelHostBestEffort(turn.sessionId);
    turn.error = new Error(`等待 turn 空闲超时（${this.idleTimeoutMs} ms）`);
    this.log(`  dsh     ${turn.error.message}`);
    this.markDone(turn);
  }

  private cancelHostBestEffort(sessionId: string): void {
    try {
      void Promise.resolve(this.controller.cancel({ sessionId })).catch(() => {});
    } catch {
      // 取消本身失败也不能把看门狗带走。
    }
  }

  private async runTurn(
    turn: TurnState,
    promptText: string,
    image: AgentImage | undefined,
  ): Promise<AgentReplyView> {
    const gate = { live: false };
    const pending: HostSessionFollowFrame[] = [];
    let iterable: AsyncIterable<HostSessionFollowFrame>;
    try {
      iterable = this.controller.follow({
        address: { kind: 'session', sessionId: turn.sessionId },
        activate: true,
        assistantStream: true,
        maxMessages: 1,
      }, turn.abort.signal);
    } catch (error) {
      if (isAbortBackendError(error)) {
        turn.cancelled = true;
        turn.hostAborted = true;
        turn.error = createTurnAbortedError();
        this.markDone(turn);
        throw turn.error;
      }
      turn.error = asError(error);
      this.markDone(turn);
      throw turn.error;
    }

    const iterator = iterable[Symbol.asyncIterator]();
    void this.pump(turn, iterator, gate, pending).catch((error: unknown) => {
      if (turn.settled) return;
      if (isAbortBackendError(error)) {
        turn.cancelled = true;
        if (!hasSubstantivePrefix((turn.committed ?? turn.streamed).trim())) turn.hostAborted = true;
        this.markDone(turn);
        return;
      }
      turn.error = asError(error);
      this.markDone(turn);
    });

    await turn.opened;
    if (turn.hostAborted) throw createTurnAbortedError();
    if (turn.cancelled) return EMPTY_REPLY;
    if (!turn.sawSnapshot) {
      throw turn.error ?? new Error('follow 在收到 snapshot 之前结束');
    }

    // 先开始认帧，再 prompt。prompt 返回前主机就已经把增量推进 follow 了。
    gate.live = true;
    const early = pending.splice(0, pending.length);
    for (const frame of early) {
      if (turn.settled) break;
      this.consumeFrame(turn, frame);
    }

    if (!turn.cancelled && !turn.settled) {
      // 从这一帧起，终态帧才算本轮的；之前的都属于队列里上一轮。
      turn.promptDispatched = true;
      // 记在 prompt 之前：常驻看门狗靠它认出「这一轮是我们自己发起的」。
      const requestId = randomUUID();
      this.rememberVoiceRpc(requestId);
      try {
        await this.controller.prompt({
          requestId,
          sessionId: turn.sessionId,
          mode: 'queue',
          content: promptContent(promptText, image),
        }, turn.abort.signal);
      } catch (error) {
        if (!turn.settled) {
          if (turn.cancelled) this.markDone(turn);
          else if (isAbortBackendError(error)) {
            // 宿主侧取消错误：与宿主中止路径一致，先置位取消标记再 markDone，
            // 让 reply() 抛标准 TURN_ABORTED 而不是退化成普通空响应错误。
            turn.cancelled = true;
            turn.hostAborted = true;
            this.markDone(turn);
          } else {
            turn.error = asError(error);
            this.markDone(turn);
          }
        } else if (turn.error === null && !isAbortBackendError(error)) {
          turn.error = asError(error);
        }
      }
    }

    if (turn.hostAborted) throw createTurnAbortedError();
    if (turn.cancelled) return EMPTY_REPLY;
    if (turn.detached) return EMPTY_REPLY;
    if (turn.error !== null) throw turn.error;
    if (!turn.settled) await this.waitCaller(turn);
    if (turn.hostAborted) throw createTurnAbortedError();
    if (turn.cancelled) return EMPTY_REPLY;
    if (turn.detached) return EMPTY_REPLY;
    if (turn.error !== null) throw turn.error;
    return this.toView(turn);
  }

  private async pump(
    turn: TurnState,
    iterator: AsyncIterator<HostSessionFollowFrame>,
    gate: { live: boolean },
    pending: HostSessionFollowFrame[],
  ): Promise<void> {
    try {
      while (!turn.settled) {
        let next: IteratorResult<HostSessionFollowFrame>;
        try {
          next = await iterator.next();
        } catch (error) {
          if (turn.settled || turn.cancelled || isAbortBackendError(error)) {
            if (!turn.settled && !turn.cancelled && isAbortBackendError(error)) {
              // 尚未产出实质正文时按宿主中止抛标准 TURN_ABORTED；已有实质正文时
              // 保留已累计回复（不置 cancelled），防止尾段中断吞掉可播内容。
              if (!hasSubstantivePrefix((turn.committed ?? turn.streamed).trim())) {
                turn.cancelled = true;
                turn.hostAborted = true;
              }
            }
            if (!turn.settled) this.markDone(turn);
            return;
          }
          throw error;
        }
        if (next.done === true) {
          if (!turn.settled) {
            if (!turn.sawSnapshot && turn.error === null && !turn.cancelled) {
              turn.error = new Error('follow 在收到 snapshot 之前结束');
            }
            this.markDone(turn);
          }
          return;
        }
        const frame = next.value;
        if (!turn.sawSnapshot) {
          if (frame.type !== 'snapshot') continue;
          this.applySnapshot(turn, frame);
          // 先唤醒 runTurn（它要把 live 置上），再拉下一帧。
          // 反过来的话，紧跟着的增量会在 live 还是 false 时被推进 pending，
          // 而 runTurn 已经开始 prompt，那一截就再也不会被当成本轮的增量。
          turn.releaseOpened();
          continue;
        }
        if (frame.type !== 'snapshot') turn.touch(this.now());
        if (!gate.live) {
          pending.push(frame);
          continue;
        }
        this.consumeFrame(turn, frame);
      }
    } catch (error) {
      if (!turn.settled) {
        if (isAbortBackendError(error)) {
          turn.cancelled = true;
          if (!hasSubstantivePrefix((turn.committed ?? turn.streamed).trim())) {
            turn.hostAborted = true;
          }
        } else {
          turn.error = asError(error);
        }
        this.markDone(turn);
      }
    } finally {
      try {
        await iterator.return?.();
      } catch {
        // 流已经因 abort 结束
      }
    }
  }

  private waitCaller(turn: TurnState): Promise<void> {
    if (turn.settled || turn.detached) return Promise.resolve();
    return new Promise((resolve) => {
      let settled = false;
      const finish = (): void => {
        if (settled) return;
        settled = true;
        resolve();
      };
      void turn.done.then(finish);
      void turn.early.then(finish);
    });
  }

  private consumeFrame(turn: TurnState, frame: HostSessionFollowFrame): void {
    if (turn.settled) return;
    if (frame.type === 'snapshot') {
      this.applySnapshot(turn, frame);
      return;
    }
    if (isAssistantType(frame.type)) {
      turn.touch(this.now());
      // 队列前面还有旧轮在收尾：不要把旧轮的流式正文混进本轮。
      if (turn.awaitingPriorTurnEnd && !turn.sawTurnStart) return;
      this.consumeAssistant(turn, frame);
      return;
    }
    const event = readEvent(frame);
    if (event === null) return;
    if (event.seq !== null && event.seq <= turn.baseline) return;
    const owner = event.sessionId ?? turn.sessionId;
    this.tasks.observe(
      owner,
      event.type,
      event.data,
      isAbortedTerminal(event.type, event.data),
      event.sessionId,
    );
    this.noteAsyncWork(turn, event);
    if (event.sessionId !== null && event.sessionId !== turn.sessionId) return;
    turn.touch(this.now());
    if (turn.promptDispatched && (event.type === 'turn/start' || event.type === 'user/message')) {
      turn.sawTurnStart = true;
    }
    if (event.type === 'user/message') {
      this.noteHostNoticeSpliced(turn, event.data);
    }
    if (event.type === 'assistant/message') {
      if (turn.awaitingPriorTurnEnd && !turn.sawTurnStart) return;
      const text = textFromAssistantData(event.data);
      // 纯空白消息不得覆盖先前已提交的正文（否则 toView 会回退到流式缓冲）。
      if (text.trim() !== '') {
        const previous = turn.committed;
        /*
         * 宿主把 `subagent-settled` / `agent-message` / `tool-jobs` 通知拼进本轮
         * 之后，可能再补一个清洗后无可播内容的尾步。那只是通知收尾，不能把已经
         * 产出的正文（或合法任务信封）冲成空答复。
         */
        if (
          !hasSubstantivePrefix(text)
          && !turn.hasUnsettledAsyncWork()
          && previous !== null
          && hasSubstantivePrefix(previous)
          && (turn.noticeSplicedAfterCommitted || hasResolvableTaskEnvelope(previous))
        ) {
          return;
        }
        turn.committed = text;
        if (turn.streamed === '') this.pushFullText(turn, text);
      }
      return;
    }
    if (!isTerminalEvent(event.type, event.data)) return;
    if (!turn.promptDispatched) {
      // prompt 还没发出去，这是宿主上一轮的收尾帧，与本次无关。
      turn.awaitingPriorTurnEnd = false;
      return;
    }
    if (turn.awaitingPriorTurnEnd && !turn.sawTurnStart) {
      // 队列前面那轮刚收尾。继续等本轮的 turn/start / 正文 / turn/end。
      turn.awaitingPriorTurnEnd = false;
      return;
    }
    if (isAbortedTerminal(event.type, event.data) && !turn.cancelled) {
      turn.hostAborted = true;
      // 同时置 cancelled，确保 markDone 不会走 handout 的播报 / 回注。
      turn.cancelled = true;
    }
    this.markDone(turn);
  }

  /**
   * 本轮已有实质正文之后，主会话又夹入了宿主通知。
   *
   * 宿主会把「子代理结算 / 中继消息 / 后台作业结果」拼进当前轮，再为它们补一个
   * 尾步；尾步常常只有一个遗留标记。记下这个事实，避免把通知的收尾当成新答案。
   */
  private noteHostNoticeSpliced(
    turn: TurnState,
    data: Record<string, unknown> | undefined,
  ): void {
    const source = asRecord(data?.['source']);
    const kind = typeof source?.['kind'] === 'string' ? source['kind'] : '';
    if (kind !== 'subagent-settled' && kind !== 'agent-message' && kind !== 'tool-jobs') {
      return;
    }
    if (kind === 'subagent-settled') {
      const senderId = typeof source?.['senderSessionId'] === 'string'
        ? source['senderSessionId'].trim()
        : '';
      if (senderId !== '') turn.settledSubagentIds.add(senderId);
    }
    const committed = turn.committed;
    if (committed === null || !hasSubstantivePrefix(committed)) return;
    turn.noticeSplicedAfterCommitted = true;
  }

  /**
   * dsh 的 async-first：主轮可以派完活立刻结束，结果之后由它自己开一轮说。
   * 这一轮只要留下「还没结算的 subagent / job」，就不能当成终态答案播出去 ——
   * 否则用户只听到一句「已启动后台任务」，真正的结果再也没人念。
   */
  private noteAsyncWork(turn: TurnState, event: NormalizedEvent): void {
    // prompt 之前的帧属于队列里上一轮；开场 snapshot 忙碌时同理，等本轮 turn/start。
    if (!turn.promptDispatched) return;
    if (turn.awaitingPriorTurnEnd && !turn.sawTurnStart) return;
    if (event.type === 'subagent/catalog') {
      // catalog 可能挂在主会话上，也可能带子代理自己的 sessionId，两种都算派过活；
      // 但若显式声明了属于其他父会话（如孙代子代理），watcher 只会转发当前主会话的
      // `subagent.finished`，绝不能把其他父会话的目标收进本轮。
      const explicitParent = typeof event.data?.['parentSessionId'] === 'string'
        ? event.data['parentSessionId'].trim()
        : '';
      const turnSessionId = turn.sessionId.trim();
      if (explicitParent !== '' && turnSessionId !== '' && explicitParent !== turnSessionId) {
        return;
      }
      // 又派了新活：之前夹入的通知不再代表本轮的收尾，尾步的遗留标记应恢复覆盖。
      turn.noticeSplicedAfterCommitted = false;
      const childId = typeof event.data?.['childId'] === 'string' ? event.data['childId'].trim() : '';
      if (childId !== '') {
        if (turn.pendingSubagentToolCalls > 0) turn.pendingSubagentToolCalls -= 1;
        const catalogParentSessionId = explicitParent || turnSessionId;
        const catalogLabel = normalizeDispatchLabel(event.data?.['label']);
        turn.recordAsyncTarget({
          targetId: childId,
          kind: 'continuable_subagent',
          childId,
          ...(catalogParentSessionId === '' ? {} : { parentSessionId: catalogParentSessionId }),
          ...(catalogLabel === undefined ? {} : { label: catalogLabel }),
        });
        turn.startedSubagentIds.add(childId);
        turn.settledSubagentIds.delete(childId);
        turn.asyncTargetId = childId;
        turn.asyncKind = 'continuable_subagent';
        turn.asyncChildId = childId;
        this.recentSettledChildren.delete(childId);
        // 不删 cancelledChildren，避免延迟重放的 catalog 误清取消墓碑（仅 send_message 续写时清墓碑）。
      } else {
        turn.spawnedAnonymousSubagent = true;
      }
      return;
    }
    if (event.type === 'subagent.finished') {
      const parentSessionId = typeof event.data?.['parentSessionId'] === 'string'
        ? event.data['parentSessionId'].trim()
        : '';
      const childId = subagentChildSessionIdOf(event.data);
      const belongsToTurn = parentSessionId !== ''
        ? parentSessionId === turn.sessionId
        : (event.sessionId === null || event.sessionId === turn.sessionId || turn.startedSubagentIds.has(childId));
      if (belongsToTurn && childId !== '') {
        turn.settledSubagentIds.add(childId);
      }
      return;
    }
    if (event.sessionId !== null && event.sessionId !== turn.sessionId) return;
    if (event.type === 'tool/call') {
      const name = toolNameOf(event.data);
      if (name === 'subagent' || name === 'subagent_fork') {
        turn.pendingSubagentToolCalls += 1;
        turn.noticeSplicedAfterCommitted = false;
      } else if (name === 'send_message') {
        // 可续写子代理：`send_message` 是同一目标的下一波任务，绑定 id 便于回调归并。
        const targetId = this.tasks.resolveSubagentTarget(subagentTargetReferenceFromToolCall(event.data));
        if (targetId !== '') {
          const resumedLabel = normalizeDispatchLabel(parseToolArgs(event.data)['label']);
          turn.recordAsyncTarget({
            targetId,
            kind: 'continuable_subagent',
            childId: targetId,
            ...(turn.sessionId.trim() === '' ? {} : { parentSessionId: turn.sessionId.trim() }),
            ...(resumedLabel === undefined ? {} : { label: resumedLabel }),
          });
          turn.startedSubagentIds.add(targetId);
          turn.settledSubagentIds.delete(targetId);
          turn.asyncTargetId = targetId;
          turn.asyncKind = 'continuable_subagent';
          turn.asyncChildId = targetId;
          turn.noticeSplicedAfterCommitted = false;
          this.cancelledChildren.delete(targetId);
          this.recentSettledChildren.delete(targetId);
        } else {
          turn.spawnedAnonymousSubagent = true;
        }
      } else if (name === 'interrupt_agent') {
        // DSH 0.3 宿主内建工具：只把解析到的规范目标移出活跃集合并记取消墓碑，
        // 绝不制造新的异步工作、也不置匿名子代理标记（已有正文不得被吞）。
        const targetId = this.tasks.resolveSubagentTarget(subagentTargetReferenceFromToolCall(event.data));
        if (targetId !== '') {
          const callId = toolCallIdOf(event.data);
          if (callId !== '') {
            // 工具失败不得误删活跃目标 / 打墓碑：先挂起，等匹配 tool/result 确认。
            turn.pendingInterruptCalls.set(callId, targetId);
          } else {
            this.tasks.forgetChildren([targetId]);
            this.rememberCancelledChild(targetId);
            if (turn.startedSubagentIds.has(targetId)) turn.settledSubagentIds.add(targetId);
          }
        }
      }
      return;
    }
    if (event.type === 'tool/result') {
      this.resolveForegroundInterruptResult(turn, event.data);
      return;
    }
    if (event.type === 'job/registered') {
      const jobId = jobIdOf(event.data);
      if (jobId !== '') {
        const jobLabel = normalizeDispatchLabel(
          event.data?.['label'] ?? event.data?.['description'] ?? event.data?.['command'],
        );
        turn.recordAsyncTarget({
          targetId: jobId,
          kind: 'job',
          ...(jobLabel === undefined ? {} : { label: jobLabel }),
        });
        turn.startedJobIds.add(jobId);
        turn.noticeSplicedAfterCommitted = false;
        if (turn.asyncTargetId === null) {
          turn.asyncTargetId = jobId;
          turn.asyncKind = 'job';
        }
      }
      return;
    }
    if (event.type === 'job/settled') {
      const jobId = jobIdOf(event.data);
      if (jobId !== '') turn.settledJobIds.add(jobId);
    }
  }

  /** 开场与运行中的 snapshot：只更新基线，以及「打开时会话是否还忙」。 */
  private applySnapshot(turn: TurnState, frame: HostSessionFollowFrame): void {
    // 恢复会话时开场 snapshot 可能自带历史 subagent/catalog：先预热别名表，
    // 后续 send_message / interrupt_agent 无需等新的 catalog 事件即可按名称解析。
    this.tasks.prewarmSnapshot(turn.sessionId, frame);
    if (!turn.sawSnapshot) {
      turn.baseline = cursorOf(frame);
      turn.sawSnapshot = true;
    }
    if (!turn.promptDispatched) turn.awaitingPriorTurnEnd = isSnapshotBusy(frame);
  }

  /** 前台 `interrupt_agent` 的 `tool/result`：成功才移出活跃集合并记墓碑。 */
  private resolveForegroundInterruptResult(
    turn: TurnState,
    data: Record<string, unknown> | undefined,
  ): void {
    const callId = toolResultCallIdOf(data);
    if (callId === '') return;
    const targetId = turn.pendingInterruptCalls.get(callId);
    if (targetId === undefined) return;
    turn.pendingInterruptCalls.delete(callId);
    if (toolResultFailed(data)) {
      this.log(`  取消    ✗ interrupt_agent(${callId}) 失败，保留活跃子代理 ${targetId}`);
      return;
    }
    this.tasks.forgetChildren([targetId]);
    this.rememberCancelledChild(targetId);
    if (turn.startedSubagentIds.has(targetId)) turn.settledSubagentIds.add(targetId);
  }

  private consumeAssistant(turn: TurnState, frame: HostSessionFollowFrame): void {
    const payload = frame.frame ?? frame.chunk ?? frame.data;
    if (payload !== undefined) {
      this.consumeStreamPayload(turn, payload);
      return;
    }
    if (typeof frame.delta === 'string') {
      this.pushDelta(turn, frame.delta);
      return;
    }
    if (typeof frame.text === 'string') this.pushDelta(turn, frame.text);
  }

  private consumeStreamPayload(turn: TurnState, payload: unknown): void {
    walkStreamPayload(
      payload,
      0,
      (text) => { this.pushDelta(turn, text); },
      (text) => { this.pushFullText(turn, text); },
      () => turn.settled,
    );
  }

  private pushDelta(turn: TurnState, delta: string): void {
    if (delta === '' || turn.settled || turn.cancelled) return;
    turn.streamed += delta;
    if (turn.firstTokenMs === null && delta.trim() !== '') {
      turn.firstTokenMs = this.now() - turn.startedAt;
    }
    // 放手之后这条流不再属于当前 TTS，别把后半句灌进下一轮的 sink。
    if (!turn.detached) this.liveSink?.(delta);
  }

  /** 整段文本：只补 sink 还没见过的后缀，避免和 text-delta 各念一遍。 */
  private pushFullText(turn: TurnState, text: string): void {
    if (text === '' || turn.settled) return;
    if (text.startsWith(turn.streamed)) {
      const extra = text.slice(turn.streamed.length);
      if (extra !== '') this.pushDelta(turn, extra);
      return;
    }
    if (turn.streamed === '') this.pushDelta(turn, text);
  }

  private toView(turn: TurnState): AgentReplyView {
    const raw = (turn.committed !== null && turn.committed.trim() !== ''
      ? turn.committed
      : turn.streamed).trim();
    if (containsLegacyAsyncMarker(raw)) {
      this.log('  dsh     ⚠ legacy_async_marker_stripped where=web.view');
    }
    const parsed = parseEmotion(raw);
    const speech = cleanForSpeech(parsed.rest);
    /*
     * 宿主已经观测到异步目标 ⇒ 这一轮就是派活，立刻放开主对话；正文有可播内容时
     * 照常播报，只有清洗后无可播正文才置空。目标只认结构化 id，不看正文里写了什么。
     */
    const asyncDispatches = turn.legalAsyncTargets();
    if (asyncDispatches.length > 0) {
      this.log('  dsh     已异步派发后台（subagent/job），立即释放主对话');
      const substantive = hasSubstantivePrefix(raw);
      // 先取完整目标列表再解析单目标兼容字段：后者会改写 `asyncKind`，不能反过来污染前者。
      const asyncTargetId = turn.resolvedAsyncTargetId();
      const asyncKind = turn.asyncKind ?? undefined;
      const asyncChildId = turn.asyncChildId ?? undefined;
      return {
        text: substantive ? raw : '',
        speech: substantive ? speech : '',
        emotion: parsed.emotion,
        path: 'dsh',
        asyncDispatched: true,
        asyncDispatches,
        ...(asyncTargetId === undefined ? {} : { asyncTargetId }),
        ...(asyncKind === undefined ? {} : { asyncKind }),
        ...(asyncChildId === undefined ? {} : { asyncChildId }),
        ...(turn.sessionId.trim() === '' ? {} : { asyncParentSessionId: turn.sessionId }),
      };
    }
    if (!hasSubstantivePrefix(raw)) throw new Error('清洗后没有可朗读的内容');
    if (turn.firstTokenMs === null) {
      return { text: raw, speech, emotion: parsed.emotion, path: 'dsh' };
    }
    return {
      text: raw,
      speech,
      emotion: parsed.emotion,
      path: 'dsh',
      firstTokenMs: turn.firstTokenMs,
    };
  }

  private markDone(turn: TurnState): void {
    if (turn.settled) return;
    turn.settled = true;
    const deliver = turn.detached && !turn.cancelled;
    if (this.background === turn) this.background = null;
    turn.releaseOpened();
    turn.releaseDone();
    turn.releaseEarly();
    if (deliver) this.deliverDetached(turn);
    if (!turn.abort.signal.aborted) turn.abort.abort();
  }

  private deliverDetached(turn: TurnState): void {
    const raw = (turn.committed !== null && turn.committed.trim() !== ''
      ? turn.committed
      : turn.streamed).trim();
    if (raw === '') return;
    const parsed = parseEmotion(raw);
    const speech = cleanForSpeech(parsed.rest);
    // 清洗后无可播正文的轮次没有内容可念；结果之后由看门狗转播。
    const noSpeechable = !hasSubstantivePrefix(raw);
    const willSpeak = !noSpeechable && this.announcer !== null && this.active === null && speech !== '';
    try {
      this.detachedSink?.(turn.userText, raw, willSpeak);
    } catch (error) {
      this.log(`  放手    ✗ 回注失败：${asError(error).message}`);
    }
    if (speech === '' || noSpeechable) return;
    if (this.active !== null) {
      this.log('  放手    答案回来时用户已经问了新问题 → 不补播（已回注记忆）');
      return;
    }
    if (this.announcer === null) {
      if (this.outbox !== null) {
        this.outbox.enqueue({
          sourceRefs: [],
          payload: {
            speech,
            ...(parsed.emotion === undefined ? {} : { emotion: parsed.emotion }),
          },
        });
      }
      const backlog = this.outbox?.listPending().length ?? 0;
      this.log(`  后台    没有连接，存入待补播（积压 ${backlog} 条）`);
      return;
    }
    this.log('  放手    委派轮跑完了 → 答案转成播报');
    try {
      this.announcer(speech, parsed.emotion);
    } catch (error) {
      this.log(`  放手    ✗ 播报失败：${asError(error).message}`);
    }
  }

  private matchTurn(ticket: TurnTicket | undefined): TurnState | null {
    const turns = [this.active, this.background].filter((turn): turn is TurnState => (
      turn !== null && !turn.settled && !turn.cancelled
    ));
    if (ticket === undefined) return turns[0] ?? null;
    for (const turn of turns) {
      if (turn.ticket !== null && turn.ticket.no === ticket.no && turn.ticket.gen === ticket.gen) {
        return turn;
      }
    }
    return null;
  }

  private cancelTurnNow(turn: TurnState): void {
    if (turn.cancelled || turn.settled) return;
    turn.cancelled = true;
    turn.detached = false;
    const sessionId = turn.sessionId;
    try {
      const result = this.controller.cancel({ sessionId });
      void Promise.resolve(result).then(
        () => { this.log(`  取消    已请求取消 ${sessionId} 的在途一轮`); },
        (error: unknown) => { this.log(`  取消    ✗ ${asError(error).message}`); },
      );
    } catch (error) {
      this.log(`  取消    ✗ ${asError(error).message}`);
    }
    this.markDone(turn);
  }

  private cancelInFlight(): void {
    if (this.active !== null) this.cancelTurnNow(this.active);
    if (this.background !== null) this.cancelTurnNow(this.background);
  }

  /** 优先用构造时的快照；快照不是 null 就不再读宿主（避免同一服务两份形状）。 */
  private resolveSubagentController(): HostSubagentController | null {
    if (this.subagentController !== null) return this.subagentController;
    return this.subagentControllerOf?.() ?? null;
  }

  /** 同上：宿主服务常在语音栈启动之后才注册，取消瞬间再读一次才能拿到。 */
  private resolveJobController(): HostJobController | null {
    if (this.jobController !== null) return this.jobController;
    return this.jobControllerOf?.() ?? null;
  }

  /** `jobController` 缺失时的 0.3 回退：读取底层 `ctx.jobs` 服务（同样支持晚注册）。 */
  private resolveJobsService(): HostJobsService | null {
    if (this.jobsService !== null) return this.jobsService;
    return this.jobsServiceOf?.() ?? null;
  }

  /** 记下有界墓碑：最旧的先淘汰，重复取消同一个 id 时挪到最新。 */
  private rememberCancelledChild(childId: string): void {
    this.recentSettledChildren.delete(childId);
    this.cancelledChildren.delete(childId);
    this.cancelledChildren.add(childId);
    while (this.cancelledChildren.size > CANCELLED_CHILD_CAP) {
      const oldest = this.cancelledChildren.values().next().value;
      if (oldest === undefined) break;
      this.cancelledChildren.delete(oldest);
    }
  }

  /** 判断同子代理是否在去重窗内已发出过终局 `subagent-settled`。 */
  private isRecentlySettled(childId: string): boolean {
    const lastAt = this.recentSettledChildren.get(childId);
    if (lastAt === undefined) return false;
    if (this.now() - lastAt > 60_000) {
      this.recentSettledChildren.delete(childId);
      return false;
    }
    return true;
  }

  /** 仅在真正发出终局 `subagent-settled` 后登记去重（有界 64 条）。 */
  private recordSettledChild(childId: string): void {
    this.recentSettledChildren.delete(childId);
    this.recentSettledChildren.set(childId, this.now());
    while (this.recentSettledChildren.size > CANCELLED_CHILD_CAP) {
      const oldest = this.recentSettledChildren.keys().next().value;
      if (oldest === undefined) break;
      this.recentSettledChildren.delete(oldest);
    }
  }

  /**
   * 用户明说取消：把这一轮派出去、还在跑的子代理和后台 `job` 一并停掉。
   *
   * async-first 模式下主轮早就结束了，`matchTurn()` 找不到东西可取消 —— 真正
   * 该停的是 `subagent` 会话和 `run_in_background` 作业。
   *
   * 子代理必须走宿主 `ctx.subagents`（DSH 0.3 `interrupt` / `interruptByUser`）；
   * 缺失 `subagents` 服务时绝不回退 `sessionController.cancel`，按未取消处理并
   * 保留活跃状态，失败一律留日志、不吞 Promise 拒绝。
   */
  private cancelBackgroundWork(): void {
    const childIds = this.tasks.activeChildIds();
    const jobs = this.tasks.activeJobList();
    if (childIds.length === 0 && jobs.length === 0) return;
    const subagentController = this.resolveSubagentController();
    const jobController = this.resolveJobController();
    const jobsService = jobController === null ? this.resolveJobsService() : null;
    const cancelledChildren: string[] = [];
    for (const childId of childIds) {
      try {
        let result: unknown;
        if (subagentController !== null && typeof subagentController.interrupt === 'function') {
          result = subagentController.interrupt(childId, { kind: 'user' });
        } else if (
          subagentController !== null
          && typeof subagentController.interruptByUser === 'function'
        ) {
          result = subagentController.interruptByUser(childId);
        } else if (subagentController === null) {
          // DSH 0.3：缺少 `subagents` 服务时绝不回退 `sessionController.cancel`，
          // 那对子代理会话注定被拒；按未取消处理，留它在活跃集合里等下一次重试。
          this.log(`  取消    ✗ 子代理 ${childId}：宿主没有 subagents 服务`);
          continue;
        } else {
          // 控制器存在却没有可用入口：留它在活跃集合里等下一次重试。
          this.log(`  取消    ✗ 子代理 ${childId}：宿主 subagents 没有可用的中断入口`);
          continue;
        }
        // 同步返回值立即落账；异步 Promise 等结算成功后再忘掉并记墓碑，
        // 若异步拒绝则保留活跃状态可重试、绝不误报已停掉。
        if (isThenable(result)) {
          void Promise.resolve(result).then(
            () => {
              this.tasks.forgetChildren([childId]);
              this.rememberCancelledChild(childId);
              this.log(`  取消    已停掉子代理 ${childId}`);
            },
            (error: unknown) => {
              this.log(`  取消    ✗ 子代理 ${childId}：${asError(error).message}`);
            },
          );
        } else {
          cancelledChildren.push(childId);
          this.rememberCancelledChild(childId);
        }
      } catch (error) {
        this.log(`  取消    ✗ 子代理 ${childId}：${asError(error).message}`);
      }
    }
    const cancelledJobs: string[] = [];
    if (jobs.length > 0) {
      if (jobController === null && jobsService === null) {
        this.log(`  取消    ✗ 宿主没有 jobController 或 jobs 服务，停不掉 ${jobs.length} 个后台任务`);
      } else {
        for (const job of jobs) {
          try {
            let result: unknown;
            if (jobController !== null) {
              result = jobController.kill({ sessionId: job.owner, jobId: job.jobId });
            } else if (jobsService !== null) {
              result = jobsService.kill(job.jobId, job.owner, 'cancelled by user');
            } else {
              continue;
            }
            if (isThenable(result)) {
              void Promise.resolve(result)
                .then(
                  (value: unknown) => {
                    if (jobKillOutcomeIsAlreadyFinished(value)) {
                      this.tasks.forgetJobs([job.jobId]);
                      this.log(`  取消    后台任务 ${job.jobId} 已结束，移出活跃集合`);
                      return;
                    }
                    this.tasks.forgetJobs([job.jobId]);
                    this.log(`  取消    已停掉后台任务 ${job.jobId}`);
                  },
                  (error: unknown) => {
                    if (isDeadJobError(error)) {
                      this.tasks.forgetJobs([job.jobId]);
                      this.log(`  取消    后台任务 ${job.jobId} 已结束（${asError(error).message}），移出活跃集合`);
                      return;
                    }
                    this.log(`  取消    ✗ 后台任务 ${job.jobId}：${asError(error).message}`);
                  },
                )
                .catch((error: unknown) => {
                  try {
                    this.log(`  取消    ✗ 后台任务 ${job.jobId}：${asError(error).message}`);
                  } catch {
                    // 日志本身失败也不能逃逸成未捕获拒绝。
                  }
                });
            } else if (jobKillOutcomeIsAlreadyFinished(result)) {
              this.tasks.forgetJobs([job.jobId]);
              this.log(`  取消    后台任务 ${job.jobId} 已结束，移出活跃集合`);
            } else {
              cancelledJobs.push(job.jobId);
            }
          } catch (error) {
            if (isDeadJobError(error)) {
              this.tasks.forgetJobs([job.jobId]);
              this.log(`  取消    后台任务 ${job.jobId} 已结束（${asError(error).message}），移出活跃集合`);
            } else {
              this.log(`  取消    ✗ 后台任务 ${job.jobId}：${asError(error).message}`);
            }
          }
        }
      }
    }
    this.tasks.forgetChildren(cancelledChildren);
    this.tasks.forgetJobs(cancelledJobs);
    if (cancelledChildren.length > 0 || cancelledJobs.length > 0) {
      this.log(`  取消    已停掉 ${cancelledChildren.length} 个子代理、${cancelledJobs.length} 个后台任务`);
    }
    if (
      this.active === null
      && this.background === null
      && this.boundSessionId !== null
      && (cancelledChildren.length > 0 || cancelledJobs.length > 0)
    ) {
      this.log('  取消    主对话空闲，后台工作已按用户要求停掉');
    }
  }

  /** 记下语音侧发起的 prompt id；只留最近 `VOICE_RPC_CAP` 条。 */
  private rememberVoiceRpc(requestId: string): void {
    this.voiceRpcIds.add(requestId);
    while (this.voiceRpcIds.size > VOICE_RPC_CAP) {
      const oldest = this.voiceRpcIds.values().next().value;
      if (oldest === undefined) break;
      this.voiceRpcIds.delete(oldest);
    }
  }

  /** 起常驻看门狗（幂等）。只在 `watchSpontaneous` 打开并且已绑定会话时生效。 */
  private ensureWatcher(sessionId: string): void {
    if (!this.watchSpontaneous || this.disposed) return;
    if (this.watcherAbort !== null && this.watcherSessionId === sessionId) return;
    this.stopWatcher();
    const abort = new AbortController();
    this.watcherAbort = abort;
    this.watcherSessionId = sessionId;
    void this.runWatcher(sessionId, abort);
  }

  private stopWatcher(): void {
    const abort = this.watcherAbort;
    this.watcherAbort = null;
    this.watcherSessionId = null;
    if (this.watcherRetry !== null) {
      clearTimeout(this.watcherRetry);
      this.watcherRetry = null;
    }
    if (abort !== null && !abort.signal.aborted) abort.abort();
  }

  /** 流自己结束（宿主重启 / 连接掉了）不能把自发播报永久掐死，短退避后重连。 */
  private scheduleWatcherRetry(sessionId: string, abort: AbortController): void {
    if (this.disposed || abort.signal.aborted) return;
    if (this.watcherAbort !== abort || this.boundSessionId !== sessionId) return;
    if (this.watcherRetry !== null) return;
    const timer = setTimeout(() => {
      this.watcherRetry = null;
      if (this.disposed || abort.signal.aborted) return;
      if (this.watcherAbort !== abort || this.boundSessionId !== sessionId) return;
      void this.runWatcher(sessionId, abort);
    }, WATCHER_RETRY_MS);
    timer.unref?.();
    this.watcherRetry = timer;
  }

  /**
   * 常驻看门狗：只认「dsh 自己开的轮次」。
   *
   * 三种不该念：我们自己 prompt 的轮（`voice_prompt`，正文已经由 `reply()` 出）、
   * 用户在网页里打的字（`web_user`）、以及又一次派活但没有正文的轮。
   * 其余 `agent-message` / `subagent-settled` / `tool-jobs` / `schedule` 唤醒的
   * 轮次，就是后台任务的结果，念出来。
   */
  private async runWatcher(sessionId: string, abort: AbortController): Promise<void> {
    let iterable: AsyncIterable<HostSessionFollowFrame>;
    try {
      iterable = this.controller.follow({
        address: { kind: 'session', sessionId },
        activate: true,
        assistantStream: true,
        maxMessages: 1,
      }, abort.signal);
    } catch {
      this.scheduleWatcherRetry(sessionId, abort);
      return;
    }
    let baseline = -1;
    let opened = false;
    let turnSeq = 0;
    let turn = newWatcherTurn(0);
    /**
     * 主会话里宿主明确结算过的 job，供 `tool-jobs` 正文交叉校验。
     *
     * 只收 `owner === 主会话`、且不是被 teardown / kill / killed 收尾的结算；
     * 正文里出现的 id 必须在这里面才认，伪造 id 一律拒绝。同时保留成败态，
     * 让自发轮播报与离线账本都能拿到真实的 `completed` / `failed`。
     */
    const settledJobs = new Map<string, SettledJobFact>();
    const iterator = iterable[Symbol.asyncIterator]();
    try {
      while (!abort.signal.aborted) {
        let next: IteratorResult<HostSessionFollowFrame>;
        try {
          next = await iterator.next();
        } catch {
          break;
        }
        if (next.done === true) break;
        if (abort.signal.aborted || this.disposed || this.boundSessionId !== sessionId) break;
        const frame = next.value;
        // 打开时还没拿到 snapshot：此刻的帧都是「历史」，别当成新播报。
        if (!opened) {
          if (frame.type !== 'snapshot') continue;
          this.tasks.prewarmSnapshot(sessionId, frame);
          baseline = cursorOf(frame);
          opened = true;
          continue;
        }
        if (frame.type === 'snapshot') {
          this.tasks.prewarmSnapshot(sessionId, frame);
          continue;
        }
        if (isAssistantType(frame.type)) {
          this.consumeWatcherAssistant(turn, frame);
          continue;
        }
        const event = readEvent(frame);
        if (event === null) continue;
        if (event.seq !== null && event.seq <= baseline) continue;
        const owner = event.sessionId ?? sessionId;
        const aborted = isAbortedTerminal(event.type, event.data);
        this.tasks.observe(owner, event.type, event.data, aborted, event.sessionId);
        // `subagent/catalog` 可能带子代理自己的 sessionId；先记进本轮异步标记，再按主会话过滤。
        // 不在此处删 cancelledChildren：双流延迟送达的 catalog 不得抹掉已记下的取消墓碑（续写由 send_message 清墓碑）。
        if (event.type === 'subagent/catalog') {
          turn.spawnedSubagent = true;
          const catalogChildId = typeof event.data?.['childId'] === 'string'
            ? event.data['childId'].trim()
            : '';
          if (catalogChildId !== '') this.recentSettledChildren.delete(catalogChildId);
        }
        if (event.type === 'tool/call' && owner === sessionId) {
          const toolName = toolNameOf(event.data);
          if (toolName === 'send_message') {
            const resumedId = this.tasks.resolveSubagentTarget(
              subagentTargetReferenceFromToolCall(event.data),
            );
            if (resumedId !== '') {
              this.cancelledChildren.delete(resumedId);
              this.recentSettledChildren.delete(resumedId);
            }
          } else if (toolName === 'interrupt_agent') {
            const targetId = this.tasks.resolveSubagentTarget(
              subagentTargetReferenceFromToolCall(event.data),
            );
            if (targetId !== '') {
              const callId = toolCallIdOf(event.data);
              if (callId !== '') {
                // 等匹配的 tool/result 确认成功后才打墓碑；失败则保留活跃目标。
                turn.pendingInterruptCalls.set(callId, targetId);
              } else {
                this.rememberCancelledChild(targetId);
              }
            }
          }
        }
        // 某些宿主把 `subagent.finished` 的 `event.sessionId` 写成主会话或 childSessionId。
        // 它不能只靠通用会话过滤：这里先按 `parentSessionId` 显式核对，再决定是否跳过后续主会话处理。
        if (event.type === 'subagent.finished') {
          this.dispatchWatcherSubagentFinished(event, sessionId);
          if (event.sessionId !== null && event.sessionId !== sessionId) continue;
        }
        // 子代理的事件只喂 TaskMemo（它自己的 `job/*` 也要记），不参与本轮累加。
        if (event.sessionId !== null && event.sessionId !== sessionId) continue;
        if (event.type === 'tool/result') {
          this.resolveWatcherInterruptResult(turn, event.data);
          continue;
        }
        // 一步结束 / 下一步开始：先封存当前步，后一步的遗留标记才不会盖掉正文。
        if (event.type === 'step/start' || event.type === 'step/end') {
          this.sealWatcherStep(turn);
          continue;
        }
        if (event.type === 'job/settled') {
          const settledJobId = jobIdOf(event.data);
          const settledOwner = typeof event.data?.['owner'] === 'string'
            ? event.data['owner'].trim()
            : '';
          const cause = typeof event.data?.['cause'] === 'string' ? event.data['cause'] : '';
          const rawStatus = typeof event.data?.['status'] === 'string' ? event.data['status'] : '';
          if (
            settledJobId !== ''
            && settledOwner === sessionId
            && cause !== 'teardown'
            && cause !== 'kill'
            && rawStatus !== 'killed'
          ) {
            const normalizedStatus = normalizeJobSettledStatus(rawStatus);
            const detail = jobSettledDetail(event.data);
            settledJobs.set(settledJobId, {
              status: normalizedStatus,
              ...(detail === '' ? {} : { detail }),
            });
            // S16.2：宿主原生终局即时落执行账，不等自发轮正文。
            this.dispatchNativeSettled({
              targetId: settledJobId,
              kind: 'job',
              status: normalizedStatus,
              ...(detail === '' ? {} : { detail }),
            });
          }
        }
        if (event.type === 'turn/start') {
          turnSeq += 1;
          turn = newWatcherTurn(turnSeq);
          turn.sawTurnStart = true;
          continue;
        }
        if (event.type === 'user/message') {
          // 先封存上一步，再让新来源改写 turn.sourceKind / sourceTargetId 并累积宿主证据。
          this.sealWatcherStep(turn);
          this.observeWatcherOrigin(turn, event.data, settledJobs);
          continue;
        }
        if (event.type === 'assistant/message') {
          if (turn.origin === 'voice_prompt' || turn.origin === 'web_user') continue;
          this.commitWatcherStep(turn, textFromAssistantData(event.data));
          continue;
        }
        this.observeWatcherAsync(turn, event);
        if (!isTerminalEvent(event.type, event.data)) continue;
        if (aborted) {
          turn = newWatcherTurn(turnSeq);
          continue;
        }
        // 本轮正常结束还是错误结束，只看这条终态事件本身（与仓根错误口径一致）。
        const turnError = isErrorTerminalEnd(event.type, event.data);
        this.sealWatcherStep(turn);
        this.emitWatcherTurn(turn, sessionId, turnError);
        turn = newWatcherTurn(turnSeq);
      }
    } finally {
      try {
        await iterator.return?.();
      } catch {
        // 流已经因 abort 结束
      }
    }
    if (!abort.signal.aborted && !this.disposed && this.boundSessionId === sessionId) {
      this.scheduleWatcherRetry(sessionId, abort);
    }
  }

  private observeWatcherOrigin(
    turn: WatcherTurn,
    data: Record<string, unknown> | undefined,
    settledJobs: Map<string, SettledJobFact>,
  ): void {
    const source = asRecord(data?.['source']);
    const kind = typeof source?.['kind'] === 'string' ? source['kind'] : '';
    const rpcId = typeof source?.['rpcId'] === 'string' ? source['rpcId'] : '';
    if (kind === 'user') {
      turn.stepIgnored = false;
      turn.origin = rpcId !== '' && this.voiceRpcIds.has(rpcId) ? 'voice_prompt' : 'web_user';
      return;
    }
    if (kind === 'agent-message' || kind === 'subagent-settled') {
      turn.origin = 'spontaneous';
      const senderSessionId = typeof source?.['senderSessionId'] === 'string'
        ? source['senderSessionId'].trim()
        : '';
      if (kind === 'agent-message') {
        // 同轮已有终局结算证据时，后到的中继进度既不得降级证据，也不得覆盖已封存的终局正文。
        const hasTerminal = turn.evidences.some((evidence) =>
          evidence.targetId === senderSessionId && evidence.sourceKind === 'subagent-settled');
        if (hasTerminal) {
          turn.stepIgnored = true;
          return;
        }
      }
      let stopReason = '';
      if (kind === 'subagent-settled') {
        stopReason = typeof source?.['stopReason'] === 'string'
          ? source['stopReason'].trim().toLowerCase()
          : '';
        if (isAbortReason(stopReason)) {
          // DSH 0.3 宿主明确回报子代理被中止：按取消过滤，不结算、不播报。
          turn.stepIgnored = true;
          if (turn.evidences.length === 0) {
            turn.sourceKind = kind;
            turn.sourceTargetId = senderSessionId;
          }
          if (senderSessionId !== '') this.rememberCancelledChild(senderSessionId);
          return;
        }
      }
      if (
        kind === 'subagent-settled'
        && senderSessionId !== ''
        && (
          this.cancelledChildren.has(senderSessionId)
          || this.isRecentlySettled(senderSessionId)
        )
      ) {
        // 已取消或已结算过的重复结算只屏蔽本 step，不污染同轮其他有效子代理的证据与来源。
        turn.stepIgnored = true;
        if (turn.evidences.length === 0) {
          turn.sourceKind = kind;
          turn.sourceTargetId = senderSessionId;
        }
        return;
      }
      turn.stepIgnored = false;
      turn.sourceKind = kind;
      turn.sourceTargetId = senderSessionId;
      if (senderSessionId === '') return;
      const settledStatus: HostSettledStatus = stopReason === 'error'
        || stopReason === 'refusal'
        || stopReason === 'failed'
        ? 'failed'
        : 'completed';
      if (kind === 'subagent-settled') {
        const summary = typeof source?.['summary'] === 'string' ? source['summary'].trim() : '';
        this.dispatchNativeSettled({
          targetId: senderSessionId,
          kind: 'continuable_subagent',
          status: settledStatus,
          ...(summary === '' ? {} : { detail: summary }),
        });
      }
      const noticeId = noticeIdOf(data);
      if (kind === 'agent-message') {
        upsertWatcherEvidence(turn, {
          targetId: senderSessionId,
          kind: 'continuable_subagent',
          sourceKind: 'agent-message',
          isProgress: true,
          ...(noticeId === '' ? {} : { noticeId }),
        });
        return;
      }
      upsertWatcherEvidence(turn, {
        targetId: senderSessionId,
        kind: 'continuable_subagent',
        sourceKind: 'subagent-settled',
        isProgress: false,
        status: settledStatus,
        ...(noticeId === '' ? {} : { noticeId }),
      });
      return;
    }
    if (kind === 'tool-jobs') {
      turn.stepIgnored = false;
      turn.origin = 'spontaneous';
      turn.sourceKind = kind;
      const noticeId = noticeIdOf(data);
      turn.lastToolJobNoticeId = noticeId;
      const explicitJobId = typeof source?.['jobId'] === 'string' ? source['jobId'].trim() : '';
      if (explicitJobId !== '') {
        turn.toolJobNoticeNamed = true;
        turn.sourceTargetId = explicitJobId;
        const candidate = settledJobs.get(explicitJobId);
        upsertWatcherEvidence(turn, {
          targetId: explicitJobId,
          kind: 'job',
          sourceKind: 'tool-jobs',
          isProgress: false,
          ...(candidate === undefined ? {} : { status: candidate.status }),
          ...(noticeId === '' ? {} : { noticeId }),
        });
        settledJobs.delete(explicitJobId);
        return;
      }
      /*
       * 没有显式 `source.jobId` 时，只认正文里点名、且主会话确实观察过
       * `job/settled` 的 id。伪造 / 其他会话的 id 一律拒绝，不再拿最近一次
       * `job/settled` 无校验兜底。DSH 0.3 通知正文可能解析不到 id，回退从
       * `source.summary` 解析（仍委托共享 `host-notice-parser`）。
       */
      let bodyJobIds: readonly string[] = extractBackgroundJobIdsFromNotice(data);
      if (bodyJobIds.length === 0) {
        const summary = typeof source?.['summary'] === 'string' ? source['summary'] : '';
        if (summary.trim() !== '') {
          bodyJobIds = extractBackgroundJobIdsFromNotice({
            content: [{ type: 'text', text: summary }],
          });
        }
      }
      if (bodyJobIds.length > 0) turn.toolJobNoticeNamed = true;
      for (const jobId of bodyJobIds) {
        const candidate = settledJobs.get(jobId);
        if (candidate === undefined) continue;
        settledJobs.delete(jobId);
        upsertWatcherEvidence(turn, {
          targetId: jobId,
          kind: 'job',
          sourceKind: 'tool-jobs',
          isProgress: false,
          status: candidate.status,
          ...(noticeId === '' ? {} : { noticeId }),
        });
      }
      return;
    }
    if (kind === 'schedule') {
      turn.stepIgnored = false;
      turn.origin = 'spontaneous';
      turn.sourceKind = kind;
      turn.scheduleNoticeId = noticeIdOf(data);
    }
  }

  /**
   * 把主会话自己的 `subagent.finished` 转成宿主原生结算事件。
   *
   * 只认 `parentSessionId === 当前主会话` 且带 child 会话 id 的帧；`aborted` /
   * `cancelled` / `canceled` 不写终态（用户已取消，不存在「完成/失败」可播报）。
   */
  private dispatchWatcherSubagentFinished(event: NormalizedEvent, sessionId: string): void {
    const data = event.data;
    const parentSessionId = typeof data?.['parentSessionId'] === 'string'
      ? data['parentSessionId'].trim()
      : '';
    const childSessionId = subagentChildSessionIdOf(data);
    if (parentSessionId !== sessionId || childSessionId === '') return;
    const rawStatus = typeof data?.['status'] === 'string' ? data['status'].toLowerCase() : '';
    const stopReason = typeof data?.['stopReason'] === 'string'
      ? data['stopReason'].toLowerCase()
      : '';
    if (isAbortReason(rawStatus) || isAbortReason(stopReason)) return;
    const status: HostSettledStatus = rawStatus === 'failed'
      || rawStatus === 'error'
      || stopReason === 'error'
      || stopReason === 'failed'
      || stopReason === 'refusal'
      ? 'failed'
      : 'completed';
    const detail = subagentLastMessage(data);
    this.dispatchNativeSettled({
      targetId: childSessionId,
      kind: 'continuable_subagent',
      status,
      ...(detail === '' ? {} : { detail }),
    });
  }

  /** 看门狗里 `interrupt_agent` 的 `tool/result`：成功才忘掉目标并记墓碑。 */
  private resolveWatcherInterruptResult(
    turn: WatcherTurn,
    data: Record<string, unknown> | undefined,
  ): void {
    const callId = toolResultCallIdOf(data);
    if (callId === '') return;
    const targetId = turn.pendingInterruptCalls.get(callId);
    if (targetId === undefined) return;
    turn.pendingInterruptCalls.delete(callId);
    if (toolResultFailed(data)) {
      this.log(`  取消    ✗ interrupt_agent(${callId}) 失败，保留活跃子代理 ${targetId}`);
      return;
    }
    this.tasks.forgetChildren([targetId]);
    this.rememberCancelledChild(targetId);
  }

  /** 自发轮自己又派了活：这一轮只是转手，不是结果，别念。 */
  private observeWatcherAsync(turn: WatcherTurn, event: NormalizedEvent): void {
    if (event.type === 'subagent/catalog') {
      turn.spawnedSubagent = true;
      return;
    }
    if (event.type === 'tool/call') {
      const name = toolNameOf(event.data);
      if (isSubagentTool(name)) turn.spawnedSubagent = true;
      // 仅当 `tool-jobs` 通知本身未携带显式 jobId 且正文未匹配已结算 job 时，才接受同轮
      // `job_output`/`job_status` 的显式 `job_id`；已有明确 tool-jobs 目标时绝不顺手结算别的在跑 job。
      if (
        (name === 'job_output' || name === 'job_status')
        && turn.sourceKind === 'tool-jobs'
        && !turn.toolJobNoticeNamed
        && turn.evidences.every((evidence) => evidence.sourceKind !== 'tool-jobs')
      ) {
        const jobId = jobIdFromJobOutputCall(event.data);
        if (jobId !== '') {
          upsertWatcherEvidence(turn, {
            targetId: jobId,
            kind: 'job',
            sourceKind: 'tool-jobs',
            isProgress: false,
            ...(turn.lastToolJobNoticeId === ''
              ? {}
              : { noticeId: turn.lastToolJobNoticeId }),
          });
        }
      }
      return;
    }
    if (event.type === 'job/registered') {
      const jobId = jobIdOf(event.data);
      if (jobId !== '') turn.startedJobIds.add(jobId);
      return;
    }
    if (event.type === 'job/settled') {
      const jobId = jobIdOf(event.data);
      if (jobId !== '') turn.settledJobIds.add(jobId);
    }
  }

  /** 同一 step 内的整段正文：清洗后无可播内容的尾步只允许填空，不得覆盖已有正文。 */
  private commitWatcherStep(turn: WatcherTurn, text: string): void {
    if (text === '') return;
    const previous = turn.stepCommitted;
    if (!hasSubstantivePrefix(text)) {
      if (previous.trim() !== '') return;
      turn.stepCommitted = text;
      return;
    }
    if (previous !== '' && splitLeadingControlTags(previous).header !== ''
      && !hasSubstantivePrefix(previous)) {
      // 同一 step 内先来一个只有控制头的整段、再来正文：与跨 step 同样并入。
      turn.stepCommitted = mergeWatcherHeader(previous, text);
      return;
    }
    turn.stepCommitted = text;
  }

  /**
   * 把当前 step 的缓冲封存成「本轮最新有效正文」。
   *
   * 同一次宿主 turn 内可能连续跑多个 step：先是 `agent-message` 的正文，随后
   * `subagent-settled` 只回一句遗留标记。封存时只认可播报的正文；已取消的
   * 结算不算，绝不能把前序有效正文覆盖掉。`agent-message` / `subagent-settled`
   * 都是合法来源，结算来源不再强行改回中继来源。
   */
  private sealWatcherStep(turn: WatcherTurn): void {
    if (turn.origin === 'voice_prompt' || turn.origin === 'web_user' || turn.stepIgnored) {
      turn.stepCommitted = '';
      turn.stepStreamed = '';
      turn.pendingStepHeader = '';
      return;
    }
    if (
      turn.sourceKind === 'subagent-settled'
      && turn.sourceTargetId !== ''
      && (
        this.cancelledChildren.has(turn.sourceTargetId)
        || this.isRecentlySettled(turn.sourceTargetId)
      )
    ) {
      turn.stepCommitted = '';
      turn.stepStreamed = '';
      turn.pendingStepHeader = '';
      return;
    }
    const raw = (turn.stepCommitted.trim() !== '' ? turn.stepCommitted : turn.stepStreamed).trim();
    turn.stepCommitted = '';
    turn.stepStreamed = '';
    const tags = splitLeadingControlTags(raw);
    if (tags.header !== '' && !hasSubstantivePrefix(raw)) {
      // 只有控制头的一步：并入下一个有实质正文的 step（A-S3.7）。
      turn.pendingStepHeader = combineWatcherHeaders(turn.pendingStepHeader, tags.header);
      return;
    }
    if (!hasSubstantivePrefix(raw)) return;
    const merged = mergeWatcherHeader(turn.pendingStepHeader, raw);
    turn.pendingStepHeader = '';
    if (watcherUtterance(merged) === null) return;
    turn.substantiveText = merged;
  }

  private consumeWatcherAssistant(turn: WatcherTurn, frame: HostSessionFollowFrame): void {
    if (turn.origin === 'voice_prompt' || turn.origin === 'web_user') return;
    const payload = frame.frame ?? frame.chunk ?? frame.data;
    if (payload !== undefined) {
      walkStreamPayload(
        payload,
        0,
        (text) => { turn.stepStreamed += text; },
        (text) => { this.commitWatcherStep(turn, text); },
        () => false,
      );
      return;
    }
    if (typeof frame.delta === 'string') {
      turn.stepStreamed += frame.delta;
      return;
    }
    if (typeof frame.text === 'string') turn.stepStreamed += frame.text;
  }

  /**
   * 主轮结束（`turn/end`）时决定这一轮要不要念。
   *
   * `origin === 'unknown'` 只在完全没有主轮在跑时才算自发 —— 那多半是看门狗
   * 连上时错过 `user/message` 的那一小段，宁可少念一句，也不要把用户刚问的
   * 那一轮重复播一遍。
   *
   * 清洗后无可播正文时按仓根同一口径记一条 `callback_turn_empty_noop`：只有
   * 正常结束才记；带错误的轮次沿用错误日志。单条 `idle` 收尾帧（没有
   * `turn/start`）不是一轮回调，不在这里记。
   */
  private emitWatcherTurn(turn: WatcherTurn, sessionId: string, turnError: boolean): void {
    if (turn.origin === 'voice_prompt' || turn.origin === 'web_user') return;
    if (turn.origin === 'unknown' && (this.active !== null || this.background !== null)) return;

    /*
     * 本轮主证据：优先第一条终局（isProgress !== true）证据；全是进度才退回第一条。
     * 同一轮 relay → settled 已在 evidences 里原地升级，这里拿到的就是终局来源。
     */
    const primaryEvidence = turn.evidences.find((evidence) => evidence.isProgress !== true)
      ?? turn.evidences[0];
    /*
     * 用户取消过的子代理：宿主可能仍补一条 `subagent-settled` 自发轮。那已经
     * 不是用户要的结果，实时播报和离线待补播都要拦住（墓碑只留最近 64 个）。
     */
    if (
      turn.evidences.length === 0
      && turn.sourceKind === 'subagent-settled'
      && turn.sourceTargetId !== ''
    ) {
      if (this.cancelledChildren.has(turn.sourceTargetId)) {
        this.log(`  自发    跳过已取消子代理的结算通知（${turn.sourceTargetId}）`);
        return;
      }
      if (this.isRecentlySettled(turn.sourceTargetId)) {
        this.log(`  自发    跳过同子代理重复结算通知（${turn.sourceTargetId}）`);
        return;
      }
    }

    const raw = (turn.substantiveText !== ''
      ? turn.substantiveText
      : (turn.stepCommitted.trim() !== '' ? turn.stepCommitted : turn.stepStreamed)).trim();

    // 路由头只进信封，绝不进语音正文；非法信封整条丢弃。
    const envelope = parseTaskResultEnvelope(raw);
    if (envelope === null && raw.trimStart().startsWith('【TASK_RESULT】')) {
      this.log('  自发    任务结果信封不合法，整条丢弃');
      return;
    }
    const effectiveRaw = envelope?.body ?? raw;
    if (containsLegacyAsyncMarker(effectiveRaw)) {
      this.log('  自发    ⚠ legacy_async_marker_stripped where=web.watcher');
    }
    if (!hasSubstantivePrefix(effectiveRaw)) {
      // 与仓根同一口径：正常结束才记 noop；带错误或只是单条 idle 收尾帧都不记。
      if (turnError || !(turn.sawTurnStart || turn.origin === 'spontaneous')) return;
      this.log(`  自发    callback_turn_empty_noop session=${sessionId}`);
      return;
    }
    if (watcherHasUnsettledAsync(turn)) return;
    const utterance = watcherUtterance(effectiveRaw);
    if (utterance === null) return;
    const { speech, emotion, canonicalPrefix } = utterance;
    const out = canonicalPrefix !== '' ? `${canonicalPrefix.trimEnd()}\n${speech}` : speech;

    for (const evidence of turn.evidences) {
      if (evidence.sourceKind === 'subagent-settled' && evidence.isProgress !== true) {
        this.recordSettledChild(evidence.targetId);
      }
    }

    const primaryTargetId = primaryEvidence?.targetId;
    const primarySourceKind = primaryEvidence?.sourceKind;
    const primaryNoticeId = primaryEvidence?.noticeId;
    const primaryIsProgress = primaryEvidence?.isProgress;
    const primaryStatus = primaryEvidence?.status;
    const hostMeta: AnnounceMeta = {
      ...(primaryTargetId === undefined ? {} : { targetId: primaryTargetId }),
      ...(primarySourceKind === undefined ? {} : { sourceKind: primarySourceKind }),
      ...(primaryNoticeId === undefined || primaryNoticeId === ''
        ? {}
        : { noticeId: primaryNoticeId }),
      ...(primaryIsProgress === undefined ? {} : { isProgress: primaryIsProgress }),
      ...(primaryStatus === undefined ? {} : { status: primaryStatus }),
      ...(turn.evidences.length > 0 ? { evidences: [...turn.evidences] } : {}),
    };
    // 既无信封又无宿主证据（如 schedule）→ 不伪造任务归属。
    const meta: AnnounceMeta | undefined = envelope !== null
      ? {
        taskId: envelope.taskId,
        attemptId: envelope.attemptId,
        childId: envelope.childId,
        ...hostMeta,
      }
      : (turn.evidences.length === 0
        ? (turn.scheduleNoticeId === '' ? undefined : { noticeId: turn.scheduleNoticeId })
        : hostMeta);
    this.deliverSpontaneous(out, speech, emotion, meta, turn.sourceKind);
  }

  /**
   * 自发轮的出口：有连接就把完整 `meta` 交给播报口；没连接时先按账本规则结算，
   * 绝不把任务结果降级成 `sourceRefs: []` 的普通公告。
   */
  private deliverSpontaneous(
    payload: string,
    plainSpeech: string,
    emotion: string,
    meta: AnnounceMeta | undefined,
    sourceKind: string,
  ): void {
    if (this.announcer === null) {
      const evidences: readonly AnnounceEvidence[] = meta?.evidences ?? [];
      const isProgressOnly = meta?.isProgress === true
        || (
          evidences.length > 0
          && evidences.every((evidence) => evidence.isProgress === true)
        );
      if (isProgressOnly) {
        this.log('  自发    中间进度不写入待补播（不结算任何任务）');
        return;
      }
      const noticeId = typeof meta?.noticeId === 'string' ? meta.noticeId.trim() : '';
      if (this.ledger !== null) {
        const hasEnvelope = typeof meta?.taskId === 'string' && meta.taskId.trim() !== ''
          && typeof meta?.attemptId === 'string' && meta.attemptId.trim() !== '';
        const terminalEvidences = evidences.filter((evidence) =>
          evidence.isProgress !== true && evidence.targetId.trim() !== '');
        const taskLike = sourceKind === 'subagent-settled'
          || sourceKind === 'tool-jobs'
          || sourceKind === 'agent-message';
        if (hasEnvelope || terminalEvidences.length > 0 || taskLike) {
          this.spontaneousSettlement.settleOfflineSpeech(this.ledger, {
            speech: plainSpeech,
            emotion,
            meta,
          });
          return;
        }
        // 仅非任务系统公告（如 schedule）才允许没有任务归属的 Outbox 入队。
        this.outbox?.enqueue({
          sourceRefs: [],
          payload: {
            speech: plainSpeech,
            ...(emotion === '' ? {} : { emotion }),
          },
          ...(noticeId === '' ? {} : { idempotencyKey: noticeId }),
        });
        const backlog = this.outbox?.listPending().length ?? 0;
        this.log(`  自发    没有连接，系统公告存入待补播（积压 ${backlog} 条）`);
        return;
      }
      this.outbox?.enqueue({
        sourceRefs: [],
        payload: {
          speech: plainSpeech,
          ...(emotion === '' ? {} : { emotion }),
        },
        ...(noticeId === '' ? {} : { idempotencyKey: noticeId }),
      });
      const backlog = this.outbox?.listPending().length ?? 0;
      this.log(`  自发    没有连接，存入待补播（积压 ${backlog} 条）`);
      return;
    }
    this.log('  自发    后台跑完了 → 结果转成播报');
    try {
      // 完整透传：targetId / sourceKind / noticeId / isProgress / evidences / 信封字段。
      // 离线阶段落盘的 Phase A 原生结算由在线总线 / Cascade 桥从共享账本直接推导，
      // 无需 agent 侧预入队桥接。
      this.announcer(payload, emotion, meta);
    } catch (error) {
      this.log(`  自发    ✗ 播报失败：${asError(error).message}`);
    }
  }

  /**
   * 宿主原生终局事件（`job/settled` / `subagent.finished`）到达时立即分发（S16.1）。
   *
   * 有 handler（总线 / Cascade 桥 / 测试）就只交给它；离线且挂着账本时按策略 A1
   * 直接落执行终态（`enqueue: false`），等自发轮正文由 Phase B 衔接 Outbox。
   */
  private dispatchNativeSettled(event: HostSettledEvent): void {
    if (this.disposed) return;
    if (this.nativeSettledHandler !== null) {
      try {
        this.nativeSettledHandler(event);
      } catch (error) {
        this.log(`  后台    ✗ 原生结算回调失败：${asError(error).message}`);
      }
      return;
    }
    if (this.announcer === null && this.ledger !== null) {
      this.spontaneousSettlement.recordNativeSettled(this.ledger, event);
    }
  }
}

function formatPrompt(asrText: string, note: string | undefined): string {
  const context = note === undefined ? '' : `（系统注记：${note}）\n`;
  return `${context}哥刚才说：\n${asrText}`;
}

function promptContent(text: string, image: AgentImage | undefined): HostPromptPart[] {
  const content: HostPromptPart[] = [{ type: 'text', text }];
  if (image !== undefined) {
    content.push({ type: 'image', mediaType: image.mimeType, data: image.data });
  }
  return content;
}

function asRecord(value: unknown): Record<string, unknown> | null {
  if (typeof value !== 'object' || value === null || Array.isArray(value)) return null;
  return value as Record<string, unknown>;
}

/**
 * 递归拆 dsh 的流式载荷。`onDelta` 收增量，`onFullText` 收整段（`text` /
 * `block-end`）。主轮与常驻看门狗共用这一份 —— 两份解析器迟早漂开。
 */
function walkStreamPayload(
  payload: unknown,
  depth: number,
  onDelta: (text: string) => void,
  onFullText: (text: string) => void,
  stopped: () => boolean,
): void {
  if (depth > 8 || stopped()) return;
  if (typeof payload === 'string') {
    onDelta(payload);
    return;
  }
  if (Array.isArray(payload)) {
    for (const item of payload) {
      walkStreamPayload(item, depth + 1, onDelta, onFullText, stopped);
    }
    return;
  }
  const rec = asRecord(payload);
  if (rec === null) return;
  const type = typeof rec['type'] === 'string' ? rec['type'] : '';
  if (type === 'text-delta' || type === 'text_delta') {
    if (typeof rec['text'] === 'string') onDelta(rec['text']);
    return;
  }
  if (type === 'text-chunks' || type === 'text_chunks') {
    const texts = rec['texts'];
    if (Array.isArray(texts)) {
      for (const piece of texts) {
        if (typeof piece === 'string') onDelta(piece);
      }
    }
    return;
  }
  if (
    type === 'chunk'
    || type === 'assistant-stream'
    || type === 'assistant/stream'
    || type === 'assistantStream'
  ) {
    if ('chunk' in rec) walkStreamPayload(rec['chunk'], depth + 1, onDelta, onFullText, stopped);
    else if (typeof rec['delta'] === 'string') onDelta(rec['delta']);
    else if (typeof rec['text'] === 'string') onDelta(rec['text']);
    return;
  }
  if (type === 'block-end' || type === 'text') {
    const block = type === 'block-end' ? asRecord(rec['block']) : rec;
    if (block !== null && typeof block['text'] === 'string' && (type === 'text' || block['type'] === 'text')) {
      onFullText(block['text']);
    }
    return;
  }
  if (
    type === 'start'
    || type === 'end'
    || type === 'reasoning-delta'
    || type === 'reasoning-chunks'
    || type === 'tool-call-delta'
    || type === 'tool-call-chunks'
    || type === 'usage'
    || type === 'finish'
    || type === 'block-start'
  ) {
    return;
  }
  if (type === '' && typeof rec['text'] === 'string') onDelta(rec['text']);
}

/** dsh 派子代理的工具名（`subagent_fork` 是同一件事的分叉版，`send_message` 是续写同一个子代理）。 */
function isSubagentTool(name: string): boolean {
  return name === 'subagent' || name === 'subagent_fork' || name === 'send_message';
}

/**
 * `tool/call` 的参数可能在 `arguments` / `args` / `input`，且可能是 JSON 字符串。
 * 解析失败一律当空对象 —— 调用方只关心里面有没有目标 id。
 */
function parseToolArgs(data: Record<string, unknown> | undefined): Record<string, unknown> {
  const keys = ['arguments', 'args', 'input'] as const;
  for (const key of keys) {
    const raw = data?.[key];
    if (typeof raw === 'string') {
      const parsed = asRecord(parseJson(raw));
      if (parsed !== null) return parsed;
      continue;
    }
    const record = asRecord(raw);
    if (record !== null) return record;
  }
  return {};
}

function parseJson(text: string): unknown {
  try {
    return JSON.parse(text) as unknown;
  } catch {
    return null;
  }
}

function readArgId(record: Record<string, unknown>, keys: readonly string[]): string {
  for (const key of keys) {
    const value = record[key];
    if (typeof value === 'string' && value.trim() !== '') return value.trim();
  }
  return '';
}

/**
 * `send_message` / `interrupt_agent` 的目标子代理原始引用。
 *
 * DSH 0.3 优先 `arguments.agent`；同时兼容显式 `agent_id` / `agentId` /
 * `sessionId` / `childId` / `target`。名称 → 规范 childId 的归一由会话级
 * `TaskMemo.resolveSubagentTarget` 负责（重名歧义 fail-closed）。
 */
const CONTROL_TOOL_TARGET_KEYS = [
  'agent',
  'agent_id',
  'agentId',
  'sessionId',
  'childId',
  'target',
] as const;

function subagentTargetReferenceFromToolCall(data: Record<string, unknown> | undefined): string {
  return readArgId(parseToolArgs(data), CONTROL_TOOL_TARGET_KEYS);
}

/** `tool/call` 的调用 id：优先 `callId`，兼容 `toolCallId` 与嵌套 message。 */
function toolCallIdOf(data: Record<string, unknown> | undefined): string {
  if (data === undefined) return '';
  const direct = readArgId(data, ['callId', 'toolCallId']);
  if (direct !== '') return direct;
  for (const key of ['message', 'result'] as const) {
    const nested = asRecord(data[key]);
    if (nested === null) continue;
    const id = readArgId(nested, ['toolCallId', 'callId']);
    if (id !== '') return id;
  }
  return '';
}

/** `tool/result` 对应的调用 id：顶层或 `message.toolCallId` / `result.toolCallId`。 */
function toolResultCallIdOf(data: Record<string, unknown> | undefined): string {
  if (data === undefined) return '';
  const direct = readArgId(data, ['callId', 'toolCallId']);
  if (direct !== '') return direct;
  for (const key of ['message', 'result'] as const) {
    const nested = asRecord(data[key]);
    if (nested === null) continue;
    const id = readArgId(nested, ['toolCallId', 'callId']);
    if (id !== '') return id;
    const innerMessage = asRecord(nested['message']);
    if (innerMessage === null) continue;
    const innerId = readArgId(innerMessage, ['toolCallId', 'callId']);
    if (innerId !== '') return innerId;
  }
  return '';
}

/** `tool/result` 是否失败：`isError === true || accepted === false || error != null`。 */
function toolResultFailed(data: Record<string, unknown> | undefined): boolean {
  if (data === undefined) return false;
  const records: Record<string, unknown>[] = [data];
  for (const key of ['message', 'result'] as const) {
    const nested = asRecord(data[key]);
    if (nested === null) continue;
    records.push(nested);
    const innerMessage = asRecord(nested['message']);
    if (innerMessage !== null) records.push(innerMessage);
  }
  for (const rec of records) {
    if (rec['isError'] === true) return true;
    if (rec['accepted'] === false) return true;
    if (rec['error'] !== undefined && rec['error'] !== null) return true;
  }
  return false;
}

function snapshotCatalogEntryOf(
  value: unknown,
  fallbackChildId?: string,
): SnapshotCatalogEntry | null {
  const fallback = fallbackChildId === undefined ? '' : fallbackChildId.trim();
  const rec = asRecord(value);
  if (rec === null) {
    if (typeof value === 'string' && fallback !== '') {
      const name = value.trim();
      if (name === '') return null;
      return {
        sessionId: null,
        childId: fallback,
        name,
        data: { childId: fallback, name },
      };
    }
    return null;
  }
  const rawChildId = rec['childId'];
  const childId = typeof rawChildId === 'string' && rawChildId.trim() !== ''
    ? rawChildId.trim()
    : fallback;
  if (childId === '') return null;
  const name = typeof rec['name'] === 'string' ? rec['name'].trim() : '';
  const rawSession = rec['sessionId'];
  const sessionId = typeof rawSession === 'string' && rawSession.trim() !== ''
    ? rawSession.trim()
    : null;
  return { sessionId, childId, name, data: rec };
}

/** snapshot.records 里的历史 `subagent/catalog`（兼容直接记录与嵌套 `{ event }`）。 */
function catalogEntriesFromSnapshotRecords(
  records: readonly unknown[] | undefined,
): readonly SnapshotCatalogEntry[] {
  if (!Array.isArray(records)) return [];
  const out: SnapshotCatalogEntry[] = [];
  for (const record of records) {
    const rec = asRecord(record);
    if (rec === null) continue;
    let source: Record<string, unknown> | null = null;
    if (rec['type'] === 'subagent/catalog') {
      source = rec;
    } else {
      const nested = asRecord(rec['event']);
      if (nested !== null && nested['type'] === 'subagent/catalog') source = nested;
    }
    if (source === null) continue;
    let data = asRecord(source['data'])
      ?? (typeof source['childId'] === 'string' ? source : undefined);
    if (data !== undefined && data['parentSessionId'] === undefined) {
      const fallbackParent = typeof source['parentSessionId'] === 'string'
        ? source['parentSessionId']
        : typeof rec['parentSessionId'] === 'string'
          ? rec['parentSessionId']
          : undefined;
      if (fallbackParent !== undefined) {
        data = { ...data, parentSessionId: fallbackParent };
      }
    }
    const entry = snapshotCatalogEntryOf(data ?? source);
    if (entry === null) continue;
    const rawSession = source['sessionId'] ?? rec['sessionId'];
    const sessionId = typeof rawSession === 'string' && rawSession.trim() !== ''
      ? rawSession.trim()
      : entry.sessionId;
    out.push({ ...entry, sessionId });
  }
  return out;
}

/** `projections.values.subagentCatalog`：数组或对象条目（支持单条与映射）。 */
function catalogEntriesFromProjection(value: unknown): readonly SnapshotCatalogEntry[] {
  if (value === null || value === undefined) return [];
  const out: SnapshotCatalogEntry[] = [];
  const push = (entry: unknown, fallback?: string): void => {
    const normalized = snapshotCatalogEntryOf(entry, fallback);
    if (normalized !== null) out.push(normalized);
  };
  if (Array.isArray(value)) {
    for (const item of value) push(item);
    return out;
  }
  const rec = asRecord(value);
  if (rec === null) return out;
  if (typeof rec['childId'] === 'string' && rec['childId'].trim() !== '') {
    push(rec);
    return out;
  }
  for (const key of ['entries', 'items', 'list', 'catalog'] as const) {
    const nested = rec[key];
    if (Array.isArray(nested)) {
      for (const item of nested) push(item);
      if (out.length > 0) return out;
    }
  }
  const metadataKeys = new Set(['kind', 'asOfSeq', 'version', 'total', 'count']);
  for (const [key, entry] of Object.entries(rec)) {
    if (metadataKeys.has(key)) continue;
    const entryRec = asRecord(entry);
    if (entryRec !== null) {
      push(entryRec, key);
      continue;
    }
    if (typeof entry === 'string' && key.trim() !== '') {
      push({ childId: key, name: entry });
    }
  }
  return out;
}

/** 读后台 job 结果的工具调用里带的 `job_id` / `jobId`。 */
function jobIdFromJobOutputCall(data: Record<string, unknown> | undefined): string {
  return readArgId(parseToolArgs(data), ['job_id', 'jobId']);
}

/** `tool/call` 的载荷里工具名可能叫 `name` / `tool` / `toolName`。 */
function toolNameOf(data: Record<string, unknown> | undefined): string {
  const keys = ['name', 'tool', 'toolName'] as const;
  for (const key of keys) {
    const value = data?.[key];
    if (typeof value === 'string' && value !== '') return value;
  }
  return '';
}

function jobIdOf(data: Record<string, unknown> | undefined): string {
  const jobId = data?.['jobId'];
  return typeof jobId === 'string' ? jobId : '';
}

/** 宿主 job 结算状态归一：失败系 → `failed`，其余有效结算（非 killed）→ `completed`。 */
function normalizeJobSettledStatus(raw: string): HostSettledStatus {
  return raw === 'failed' || raw === 'error' || raw === 'timed_out' ? 'failed' : 'completed';
}

/** `job/settled` 的可读详情：`detail` / `error` / `message` 中首个非空 trim 字符串。 */
function jobSettledDetail(data: Record<string, unknown> | undefined): string {
  for (const key of ['detail', 'error', 'message'] as const) {
    const value = data?.[key];
    if (typeof value === 'string' && value.trim() !== '') return value.trim();
  }
  return '';
}

/** `subagent.finished` 的 child 会话 id：`childSessionId` 优先，兼容 `childId`。 */
function subagentChildSessionIdOf(data: Record<string, unknown> | undefined): string {
  for (const key of ['childSessionId', 'childId'] as const) {
    const value = data?.[key];
    if (typeof value === 'string' && value.trim() !== '') return value.trim();
  }
  return '';
}

/** `subagent.finished` 的末条助手消息：字符串或 `[{ type: 'text', text }]` 数组。 */
function subagentLastMessage(data: Record<string, unknown> | undefined): string {
  const raw = data?.['lastAssistantMessage'];
  if (typeof raw === 'string') return raw.trim();
  if (!Array.isArray(raw)) return '';
  let out = '';
  for (const block of raw) {
    if (typeof block === 'string') {
      out += block;
      continue;
    }
    const record = asRecord(block);
    if (record !== null && record['type'] === 'text' && typeof record['text'] === 'string') {
      out += record['text'];
    }
  }
  return out.trim();
}

/** 宿主通知 id：优先 `data.id`，其次 `data.message.id`。 */
function noticeIdOf(data: Record<string, unknown> | undefined): string {
  const direct = data?.['id'];
  if (typeof direct === 'string' && direct.trim() !== '') return direct.trim();
  const nested = asRecord(data?.['message'])?.['id'];
  return typeof nested === 'string' ? nested.trim() : '';
}

/** 同 targetId 原地升级/更新；新目标才追加。 */
function upsertWatcherEvidence(turn: WatcherTurn, evidence: AnnounceEvidence): void {
  const index = turn.evidences.findIndex((entry) => entry.targetId === evidence.targetId);
  if (index === -1) turn.evidences.push(evidence);
  else turn.evidences[index] = evidence;
}

/** 保留首行 `[原意: …]` 给上游总线抽 `canonicalUser`，避免被 `cleanForSpeech` 啃掉左括号。 */
const CANONICAL_USER_TAG =
  /^\s*[\[【][^\S\r\n]*原意[^\S\r\n]*[:：][^\S\r\n]*([^\r\n\]】]*?)[^\S\r\n]*[\]】][^\S\r\n]*(?:\r?\n)?/u;

/**
 * 这段正文能否解析出合法的 `【TASK_RESULT】` 信封。
 *
 * 与仓根 `src/agent.ts` 的 `resolveTaskResultText` 判定一致：顶层严格信封，
 * 或「前文只有原意/情绪头、尾随信封块合法」。共享的 `task-envelope.ts` 只导出
 * 解析与拆分，这里按同样规则组合出布尔判据，不复制信封解析本身。
 */
function hasResolvableTaskEnvelope(raw: string): boolean {
  if (parseTaskResultEnvelope(raw) !== null) return true;
  if (raw.trimStart().startsWith('【TASK_RESULT】')) return false;
  const trailing = splitTrailingTaskResultBlock(raw);
  if (trailing === null) return false;
  if (hasSubstantivePrefix(trailing.before)) return false;
  return parseTaskResultEnvelope(trailing.tail) !== null;
}

/**
 * 合并两段控制头：同类型头优先保留 `primary`，其缺失时继承 `secondary` 独有的头。
 *
 * 与仓根 `combineSpontaneousHeaders` 同语义；生成副本不导出后者，因此这里保留
 * 一份最小等价实现（只用于 watcher 多步封存，不参与其他判定）。
 */
function combineWatcherHeaders(primary: string, secondary: string): string {
  const prev = splitLeadingControlTags(primary);
  const next = splitLeadingControlTags(secondary);
  const emotion = prev.emotionHeader !== '' ? prev.emotionHeader : next.emotionHeader;
  const canonical = prev.canonicalHeader !== '' ? prev.canonicalHeader : next.canonicalHeader;
  if (prev.emotionHeader !== '' && prev.canonicalHeader !== '') return prev.header;
  if (emotion === '' && canonical === '') return '';
  if (emotion !== '' && canonical === '') return emotion;
  if (emotion === '' && canonical !== '') return canonical;
  return `${emotion}${canonical}`;
}

/**
 * 把前序「只有控制头」的 step 并进当前实质正文（A-S3.7）。
 *
 * 普通正文按仓根 `mergeSpontaneousAssistantText` 的形状拼成
 * `头部 + '\n' + 正文`；合法顶层 `【TASK_RESULT】` 信封则保持信封身份，
 * 只把控制头放进 `body=`，否则信封归属会在合并时丢掉。
 */
function mergeWatcherHeader(pendingHeader: string, raw: string): string {
  if (pendingHeader === '') return raw;
  const tags = splitLeadingControlTags(raw);
  const header = combineWatcherHeaders(pendingHeader, tags.header);
  if (raw.trimStart().startsWith('【TASK_RESULT】')) {
    const envelope = parseTaskResultEnvelope(raw);
    // 畸形顶层信封保持原样，交给 emitWatcherTurn 按既有规则 fail-closed 丢弃。
    if (envelope === null) return raw;
    // 顶层信封只继承情绪头：`[原意]` 是路由注记，不能进信封后的播报正文
    // （锁定用例 I-A13 要求信封步的播报正文保持裸结论）。
    const emotionHeader = splitLeadingControlTags(header).emotionHeader;
    const body = emotionHeader === '' ? envelope.body : `${emotionHeader}\n${envelope.body}`;
    const wrapped = [
      '【TASK_RESULT】',
      `taskId=${envelope.taskId}`,
      `attemptId=${envelope.attemptId}`,
      `childId=${envelope.childId}`,
      `body=${body}`,
    ].join('\n');
    return parseTaskResultEnvelope(wrapped) === null ? raw : wrapped;
  }
  return `${header}\n${tags.body}`;
}

/**
 * 从一段原始助手输出里抽出真正要念的正文；只有标签 / 空文本时返回 null。
 * step 封存与最终播报共用这一份解析，避免两边判断不一致。
 */
function watcherUtterance(
  raw: string,
): { speech: string; emotion: string; canonicalPrefix: string } | null {
  const parsed = parseEmotion(raw);
  const canonical = CANONICAL_USER_TAG.exec(parsed.rest);
  const canonicalPrefix = canonical !== null ? (canonical[0] ?? '') : '';
  const body = canonicalPrefix !== '' ? parsed.rest.slice(canonicalPrefix.length) : parsed.rest;
  const speech = cleanForSpeech(body);
  if (speech === '') return null;
  return { speech, emotion: parsed.emotion, canonicalPrefix };
}

function asError(error: unknown): Error {
  return error instanceof Error ? error : new Error(String(error));
}

function cursorOf(frame: HostSessionFollowFrame): number {
  if (typeof frame.cursor === 'number' && Number.isFinite(frame.cursor)) return frame.cursor;
  const rec = asRecord(frame);
  const cursor = rec?.['cursor'];
  if (typeof cursor === 'number' && Number.isFinite(cursor)) return cursor;
  const seq = rec?.['seq'];
  if (typeof seq === 'number' && Number.isFinite(seq)) return seq;
  return -1;
}

function isAssistantType(type: string): boolean {
  return type === 'assistant-stream' || type === 'assistant/stream' || type === 'assistantStream';
}

function readEvent(frame: HostSessionFollowFrame): NormalizedEvent | null {
  if (frame.type === 'event') {
    const inner = asRecord(frame.event);
    if (inner === null) return null;
    return normalizeEvent(inner);
  }
  if (frame.type === 'snapshot' || isAssistantType(frame.type)) return null;
  const rec = asRecord(frame);
  if (rec === null) return null;
  return normalizeEvent(rec);
}

function normalizeEvent(source: Record<string, unknown>): NormalizedEvent | null {
  const type = source['type'];
  if (typeof type !== 'string' || type === '' || type === 'event' || type === 'snapshot') return null;
  if (isAssistantType(type)) return null;
  const seq = typeof source['seq'] === 'number' && Number.isFinite(source['seq']) ? source['seq'] : null;
  let data = asRecord(source['data']) ?? undefined;
  if (data === undefined && typeof source['status'] === 'string') {
    data = { status: source['status'] };
  }
  const sessionId = typeof source['sessionId'] === 'string' && source['sessionId'] !== ''
    ? source['sessionId']
    : null;
  return { type, seq, data, sessionId };
}

function isTerminalEvent(type: string, data: Record<string, unknown> | undefined): boolean {
  if (
    type === 'turn/end'
    || type === 'turn/done'
    || type === 'turn/complete'
    || type === 'turn/completed'
    || type === 'idle'
  ) {
    return true;
  }
  if (type === 'session/status' || type === 'session.status' || type === 'status') {
    return data?.['status'] === 'idle';
  }
  return false;
}

/**
 * `snapshot` 是否处于轮次进行中（DSH 0.3 忙态判定）。
 *
 * 优先认 0.3 的活跃轮次信号：存在 `assistantStream`，或 `records` 末尾仍是
 * 未闭合的 `turn/start`（已有后续 `turn/end` 闭合则不判忙）；同时保留旧的
 * `status` / `projections` 兜底判定，兼容既有单测夹具。
 */
function isSnapshotBusy(frame: HostSessionFollowFrame): boolean {
  if (frame.assistantStream !== undefined) return true;
  if (Array.isArray(frame.records)) {
    let open = false;
    for (const record of frame.records) {
      const boundary = turnBoundaryTypeOf(record);
      if (boundary === 'turn/start') open = true;
      else if (boundary === 'turn/end') open = false;
    }
    if (open) return true;
  }
  if (frame.status === 'running' || frame.status === 'busy') return true;
  const projections = asRecord(frame.projections);
  if (projections === null) return false;
  if (projections['status'] === 'running') return true;
  const values = asRecord(projections['values']);
  if (values === null) return false;
  if (values['running'] === true) return true;
  return values['status'] === 'running';
}

/** `snapshot.records` 里的轮次边界事件：兼容直接记录与嵌套 `{ event }` 两种形状。 */
function turnBoundaryTypeOf(record: unknown): string {
  const rec = asRecord(record);
  if (rec === null) return '';
  const direct = rec['type'];
  if (direct === 'turn/start' || direct === 'turn/end') return direct;
  const nested = asRecord(rec['event']);
  const nestedType = nested?.['type'];
  if (nestedType === 'turn/start' || nestedType === 'turn/end') return nestedType;
  return '';
}

function isAbortReason(value: unknown): boolean {
  return value === 'aborted' || value === 'cancelled' || value === 'canceled';
}

/** 终态事件里的宿主侧取消：`reason.kind` / `reason` 字符串 / `status`。 */
function isAbortedTerminal(type: string, data: Record<string, unknown> | undefined): boolean {
  if (!isTerminalEvent(type, data)) return false;
  const reason = data?.['reason'];
  if (typeof reason === 'string' && isAbortReason(reason)) return true;
  const record = asRecord(reason);
  if (record !== null && isAbortReason(record['kind'])) return true;
  return isAbortReason(data?.['status']);
}

/** 错误 payload 是否带得出可用的 message；与仓根 `parseTurnError` 的非空结论一致。 */
function describesTurnError(value: unknown, fallback?: unknown): boolean {
  if (typeof value === 'string') return value.trim() !== '';
  if (value !== null && typeof value === 'object' && !Array.isArray(value)) {
    const message = (value as Record<string, unknown>)['message'];
    if (typeof message === 'string' && message.trim() !== '') return true;
  }
  return typeof fallback === 'string' && fallback.trim() !== '';
}

/**
 * 终态事件是不是本轮错误结束。
 *
 * 口径与仓根 `turnErrorFromReason` / `turnErrorFromStatusPayload` 一致：
 * `turn/end` 系列只看 `reason.kind === 'error'`；状态载荷再看 `reason` 或 `error`。
 */
function isErrorTerminalEnd(type: string, data: Record<string, unknown> | undefined): boolean {
  if (data === undefined) return false;
  const reason = asRecord(data['reason']);
  if (
    reason !== null
    && reason['kind'] === 'error'
    && describesTurnError(reason['error'] ?? reason['message'], reason['message'])
  ) {
    return true;
  }
  if (
    type === 'turn/end'
    || type === 'turn/done'
    || type === 'turn/complete'
    || type === 'turn/completed'
  ) {
    return false;
  }
  return data['error'] !== undefined && describesTurnError(data['error']);
}

function textFromAssistantData(data: Record<string, unknown> | undefined): string {
  if (data === undefined) return '';
  const message = asRecord(data['message']) ?? data;
  const fromBlocks = textFromContent(message['content']);
  if (fromBlocks !== '') return fromBlocks;
  if (typeof message['text'] === 'string' && message['text'] !== '') return message['text'];
  if (typeof data['text'] === 'string' && data['text'] !== '') return data['text'];
  return textFromCompactStream(data['stream'] ?? message['stream']);
}

function textFromContent(content: unknown): string {
  if (Array.isArray(content)) {
    let out = '';
    for (const block of content) {
      const rec = asRecord(block);
      if (rec !== null && rec['type'] === 'text' && typeof rec['text'] === 'string') out += rec['text'];
    }
    return out;
  }
  const one = asRecord(content);
  if (one !== null && one['type'] === 'text' && typeof one['text'] === 'string') return one['text'];
  return '';
}

function textFromCompactStream(stream: unknown): string {
  if (!Array.isArray(stream)) return '';
  let out = '';
  for (const record of stream) {
    const rec = asRecord(record);
    if (rec === null) continue;
    if (rec['type'] === 'text-chunks' && Array.isArray(rec['texts'])) {
      for (const piece of rec['texts']) {
        if (typeof piece === 'string') out += piece;
      }
      continue;
    }
    if (rec['type'] === 'text-delta' && typeof rec['text'] === 'string') {
      out += rec['text'];
      continue;
    }
    if (rec['type'] === 'chunk') {
      const chunk = asRecord(rec['chunk']);
      if (chunk?.['type'] === 'text-delta' && typeof chunk['text'] === 'string') out += chunk['text'];
    }
  }
  return out;
}

function clipTask(text: string): string {
  const one = text.replace(/\s+/g, ' ').trim();
  return one.length <= TASK_LABEL_MAX ? one : `${one.slice(0, TASK_LABEL_MAX)}…`;
}

function taskSeconds(ms: number): string {
  return `${Math.max(0, Math.round(ms / 1000))} 秒`;
}

function isThenable(value: unknown): value is PromiseLike<unknown> {
  return (typeof value === 'object' || typeof value === 'function')
    && value !== null
    && typeof (value as { readonly then?: unknown }).then === 'function';
}

function safeReadErrorField(target: object, key: string): unknown {
  try {
    return (target as Record<string, unknown>)[key];
  } catch {
    return undefined;
  }
}

const DEAD_JOB_CODES: ReadonlySet<string> = new Set([
  'job/not_found',
  'job_not_found',
  'already_finished',
  'job/already_finished',
]);

function normalizeDeadJobCode(text: string): string {
  return text.trim().toLowerCase().replace(/[\s-]+/gu, '_');
}

function isDeadJobCode(text: string): boolean {
  return DEAD_JOB_CODES.has(normalizeDeadJobCode(text));
}

function isDeadJobMessage(text: string): boolean {
  const normalized = normalizeDeadJobCode(text);
  return normalized === 'job/not_found'
    || normalized === 'job_not_found'
    || normalized === 'already_finished'
    || normalized === 'job/already_finished'
    || /^job[\s_-]+(?:not[\s_-]+found|already[\s_-]+finished)\b/iu.test(text.trim())
    || /\bjob\/not-found\b/iu.test(text);
}

/** `jobController.kill` / `jobs.kill` 抛出的死作业错误（`job/not-found` / `already-finished` 类）。 */
function isDeadJobError(error: unknown): boolean {
  const seen = new Set<object>();
  let current: unknown = error;
  for (let depth = 0; depth < 8 && current !== null && current !== undefined; depth += 1) {
    if (typeof current === 'string') return isDeadJobMessage(current);
    if (typeof current !== 'object' && typeof current !== 'function') return false;
    const node = current as object;
    if (seen.has(node)) return false;
    seen.add(node);
    let hasUnrelatedCode = false;
    for (const key of ['code', 'remoteCode'] as const) {
      const value = safeReadErrorField(node, key);
      if (typeof value === 'string' && value.trim() !== '') {
        if (isDeadJobCode(value)) return true;
        hasUnrelatedCode = true;
      }
    }
    if (!hasUnrelatedCode) {
      for (const key of ['name', 'message'] as const) {
        const value = safeReadErrorField(node, key);
        if (typeof value === 'string' && isDeadJobMessage(value)) return true;
      }
    }
    current = safeReadErrorField(node, 'cause');
  }
  return false;
}

function jobKillOutcomeIsAlreadyFinished(value: unknown): boolean {
  try {
    const rec = asRecord(value);
    if (rec === null) return false;
    const outcome = rec['outcome'];
    if (typeof outcome !== 'string') return false;
    const normalized = outcome.trim().toLowerCase().replace(/[\s_]+/gu, '-');
    return normalized === 'already-finished';
  } catch {
    return false;
  }
}
