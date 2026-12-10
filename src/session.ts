/**
 * dsh 会话封装：把一段文本交给 DeepSeek Harness，拿回回复文本。
 *
 * 实测事实（2026-11-05，Oracle aarch64，dsh 0.2.1-rc.2）：
 * - `dsh headless --json -` 从 stdin 读任务，stdout 输出 NDJSON
 * - `{"type":"session","sessionId":"session-…","cwd":"…"}` 给出会话 id
 * - `{"type":"final","text":"…"}` 是最终回复，status 事件里带 usage
 * - `--session-id <id>` 续同一会话；**未知 id 是硬错误**
 *
 * 三条硬约束（都是实测踩出来的，不是推测）：
 *
 * 1. **会话绑定创建目录**。dsh 拒绝在别的目录续会话（"was recorded in X,
 *    not Y"），所以 workDir 必须固定，且每次调用的 cwd 都一致。
 * 2. **上下文膨胀靠压缩，不靠轮换**。`dsh-compaction-basic` 在 base 配置里
 *    默认挂载，token 压力上来会自动把旧历史压成摘要，溢出后还会"先压缩再
 *    重试"。所以这里只持久化 id，不设 maxUses、不主动换会话。
 * 3. **续会话失败必须自愈**。带 id 调用失败时清空记录、重开一次，
 *    否则 agent 会永久卡在一个坏 id 上。
 *
 * 会话文件默认放在 workDir **之外**：workspace-write 沙箱允许 agent 写
 * workDir 内的一切，放里面它就能改自己的会话记录。
 *
 * **同一台机器上跑第二个实例（bench、探针）必须用 `VOICE_AGENT_SESSION` 指到别处。**
 * 默认路径是按用户算的，不是按实例算的：两个实例共用它时，后写的会把先写的
 * 会话 id 盖掉，而会话又绑定创建目录（第 1 条），被盖的那个下一轮恢复失败、
 * 静默开新会话 —— 历史就这么丢了（实测：bench 盖掉过生产的指针）。
 *
 * 轮次、传输、headless、侧通道、撤回清单拆在 `src/session/`。本文件是固定
 * 顺序的管道，并重新导出原来的全部公开符号。
 */
import { randomUUID } from 'node:crypto';
import {
  closeSync,
  existsSync,
  fsyncSync,
  mkdirSync,
  openSync,
  readFileSync,
  renameSync,
  unlinkSync,
  writeSync,
} from 'node:fs';
import { homedir } from 'node:os';
import { dirname, join } from 'node:path';

import type { Epoch } from './causal.ts';
import type { TurnTicket } from './dialog-fsm.ts';
import { LIVE_TOKEN_THRESHOLD, type LiveEvent, type LiveMessage } from './live-text.ts';
import { hasSubstantivePrefix } from './control-tags.ts';
import {
  hasBareTaskEnvelopeHeader,
  parseTaskResultEnvelope,
  splitTrailingTaskResultBlock,
  stripBareTaskEnvelopeForSpeech,
} from './task-envelope.ts';
import type { CancelTargetsInput, RollbackOutcome } from './providers.ts';
import { TaskBoard } from './task-board.ts';
import { HeadlessRunner } from './session/headless.ts';
import { LiveSideband } from './session/live-sideband.ts';
import { RollbackLedger } from './session/rollback-ledger.ts';
import { SdkProcess } from './session/sdk-process.ts';
import { SupersededStore } from './session/superseded.ts';
import { isMainSession, TurnRouter } from './session/turn-router.ts';
import type { ContinuationAskResult } from './subagent-continuation.ts';
import {
  classifySessionFrame,
  DshError,
  isLegalHostAsyncTarget,
  stageFromSubagentEvent,
  type AnnounceEvidence,
  type AskResult,
  type DshTurnPhase,
  type HostCancelledEvent,
  type HostProgressEvent,
  type HostSettledEvent,
  type HostSettledStatus,
  type ImageAttachment,
  type JsonRpcNotice,
  type SessionFrame,
  type SessionOptions,
  type TurnEffect,
} from './session/types.ts';
import type { TokenUsage } from './session/usage.ts';

export type {
  AnnounceEvidence,
  AskResult,
  AsyncDispatchTarget,
  DshTurnPhase,
  HostCancelledEvent,
  HostProgressEvent,
  HostSettledEvent,
  HostSettledStatus,
  ImageAttachment,
  SessionOptions,
} from './session/types.ts';
export { DshError, stageFromSubagentEvent } from './session/types.ts';
export type { DshErrorCode, DshErrorKind } from './session/types.ts';
export type { TokenUsage } from './session/usage.ts';
export { foldStepUsage } from './session/usage.ts';
export { parseEvents } from './session/parse-events.ts';
export { RollbackLedger } from './session/rollback-ledger.ts';
export type { SupersededEntry } from './session/superseded.ts';
export { splitSuperseded, SUPERSEDED_TTL_MS } from './session/superseded.ts';

/**
 * 单轮超时。
 *
 * 180 s → 60 s：语音场景里「等三分钟」等于挂了。真机最长一轮 8.27 s
 * （1 步 + 一次 web_search），60 s 给了 7 倍余量；真卡住时用户最多等一分钟，
 * 而不是对着空气说三分钟话。
 *
 * 后台作业不受影响：它们不经 `ask` 等待，结算后由 dsh 自发开一轮（见 `onAnnounce`）。
 */
const DEFAULT_TIMEOUT_MS = 60_000;

/**
 * 取消在途一轮后，等 dsh 自己收尾的最长时间。
 *
 * 正常情况下 `session/cancel` 之后 dsh 立刻发 `session.status=idle`；这里只是兜底，
 * 免得它不发时 `ask` 一路挂到 60 s。取 2 s —— 取消本身是一次 IPC，不需要更久。
 */
const CANCEL_GRACE_MS = 2_000;

/**
 * 撤回（`session/fork`）等多久就算这次放弃。
 *
 * **这个超时不算冷路径**：fork 是在下一轮发 prompt 之前同步等的，它多慢，用户就多等。
 * 所以只给 2 s —— 超时就当没撤成，照旧续原会话（历史里多一条幽灵轮，用户听不出）。
 * 真机上 fork 是复制一段前缀，正常在几十毫秒量级；日志里会打出实测毫秒数。
 */
const FORK_TIMEOUT_MS = 2_000;

/**
 * continuation 租约上限。只防无界增长：超出淘汰最早一条，之后用旧 leaseId 的
 * 续作按「未知租约」拒绝，不会误发到任何会话（S22）。
 */
const CONTINUATION_LEASE_LIMIT = 16;

/**
 * 已进 `ask`、但还没开始跑的一轮。
 *
 * `queued` 是还在 `turnQueue` 尾巴上；`starting` 已经轮到自己、正在做
 * `sdk.ensure` / resume / 回溯这些开轮前的异步准备。两者都还没写过 `activeTicket`，
 * 所以 `TurnRouter.cancelTurn` 认不出来 —— 只能在门面这里按票据摘掉。
 * 一旦 `armForeground` 写上票据，就转成 `running` 并移出本表，之后走会话级取消。
 */
interface PendingAsk {
  readonly ticket: TurnTicket | undefined;
  readonly startedAt: number;
  state: 'queued' | 'starting' | 'running' | 'done';
  cancelled: boolean;
  /** 取消排队项时提前结算 `ask` 的 promise（不必等队首跑完）。 */
  resolveCancelled: ((result: AskResult) => void) | null;
  /** continuation 专用守卫；普通 ask 没有。 */
  readonly continuationGuard?: ContinuationGuard;
}

/**
 * 一次 continuation 的归属守卫。
 *
 * `expectedParentSessionId` 来自成功的 {@link DshSession.resumeForContinuation}：
 * `askContinuation` 真正发 prompt 之前必须核对主会话仍是它，否则不得发送（R2 S14.5）。
 * `attributionConflict` 由本轮回执配对写回：`send_message` 的 call/result 目标不一致时，
 * 续作结果必须是 unknown，不能 accepted（R2 S14.4）。
 */
interface ContinuationGuard {
  /** 成功 resume 锁定的 parent；没有有效租约时根本走不到这里（S9.3）。 */
  readonly expectedParentSessionId: string;
  attributionConflict: boolean;
}

/**
 * fork 没有最终回执时留下的「旧切点」。
 *
 * 只由**同一张票据**的显式 `rollbackTurn` 重试；普通下一轮 `ask` 只续旧会话，
 * 不会消费它（否则超时一次就会在用户不知情时反复 fork）。
 */
interface RollbackRetry {
  readonly cut: number;
  readonly ticket: TurnTicket | undefined;
}

/**
 * 已经排进 {@link DshSession.turnQueue}、但还没定论的一次撤回尝试。
 *
 * 它同时承担两件事：
 * - **去重**：同一张票据在 fork 未回时重复调用只记一次，不并发第二次 fork；
 * - **串行**：它和 `ask` 共用 `turnQueue`，新 prompt 只能在这个尝试结束之后发，
 *   不会在旧会话上抢跑，也就不会被 fork 成功后换掉的 `openSessionId` 过滤到超时。
 */
interface RollbackAttempt {
  readonly ticket: TurnTicket | undefined;
}

function sameTicket(a: TurnTicket | undefined, b: TurnTicket | undefined): boolean {
  if (a === undefined || b === undefined) return a === b;
  return a.no === b.no && a.gen === b.gen;
}

/** RPC 响应里的目标确认数组：不是数组就当作旧宿主没回传（不去猜单个元素）。 */
function stringArrayField(
  record: Record<string, unknown> | undefined,
  key: string,
): string[] | undefined {
  const value = record?.[key];
  if (!Array.isArray(value)) return undefined;
  return value.filter((item): item is string => typeof item === 'string');
}

/** 按顺序取第一个存在的确认数组；空数组也算宿主明确回传（不再往后找）。 */
function firstStringArrayField(
  record: Record<string, unknown> | undefined,
  keys: readonly string[],
): string[] | undefined {
  for (const key of keys) {
    const value = stringArrayField(record, key);
    if (value !== undefined) return value;
  }
  return undefined;
}

/**
 * 撤回失败是不是**已有定论**。
 *
 * 只有宿主明确回了 JSON-RPC 错误、或者请求根本没发出去（`not_ready`）才算 failed；
 * 超时 / 断线时请求可能已经在宿主侧生效，只能记 unknown 并保留切点。
 * 判据是 `DshError` 的结构分类 —— message 里写“超时/未就绪”也不影响结果。
 */
function rollbackFailureIsDefinite(error: unknown): boolean {
  return error instanceof DshError
    && (error.kind === 'rpc' || error.kind === 'not_ready');
}

/**
 * 本轮正文经信封解析与控制头剥离后是否仍有可播内容（A-S2.8）。
 *
 * `VoiceAgent.reply` 会先拆 `【TASK_RESULT】` 信封再清洗；这里只复现“有没有
 * 可播正文”的判定，避免把仅含空信封 body 的轮次误标成本轮已消耗。
 */
function hasSpeakableAnswerText(raw: string): boolean {
  const options = { allowEmptyChildId: true } as const;
  const top = parseTaskResultEnvelope(raw, options);
  if (top !== null) return hasSubstantivePrefix(top.body);
  if (raw.trimStart().startsWith('【TASK_RESULT】')) return false;
  const trailing = splitTrailingTaskResultBlock(raw);
  if (trailing !== null) {
    const bareBefore = stripBareTaskEnvelopeForSpeech(trailing.before);
    if (!bareBefore.matched && hasBareTaskEnvelopeHeader(trailing.before)) return false;
    const cleanBefore = bareBefore.matched ? bareBefore.body : trailing.before;
    if (hasSubstantivePrefix(cleanBefore)) return true;
    const tail = parseTaskResultEnvelope(trailing.tail, options);
    if (tail === null) return false;
    const prefix = cleanBefore.trim();
    return hasSubstantivePrefix(prefix === '' ? tail.body : `${prefix}\n${tail.body}`);
  }
  const bare = stripBareTaskEnvelopeForSpeech(raw);
  if (bare.matched) return hasSubstantivePrefix(bare.body);
  if (hasBareTaskEnvelopeHeader(raw)) return false;
  return hasSubstantivePrefix(raw);
}

export class DshSession {
  private readonly program: string;
  private readonly workDir: string;
  private readonly sessionFile: string;
  private readonly timeoutMs: number;
  /** 取消在途轮后等 idle 的宽限期；`cancelGraceMs === 0` 表示不优雅等，直接换代。 */
  private readonly cancelGraceMs: number;
  private readonly patch: string | undefined;
  private readonly log: (line: string) => void;
  private readonly mode: 'headless' | 'sdk';
  private readonly provider: string;
  private readonly model: string;

  private readonly router = new TurnRouter();
  /** 各活跃 child 最近一次已上报的阶段词，用于按 child 做连续去重。 */
  private readonly lastChildStage = new Map<string, string>();
  private readonly rollback = new RollbackLedger();
  private readonly tasks = new TaskBoard(() => this.openSessionId);
  private readonly live: LiveSideband;
  private readonly headless: HeadlessRunner;
  private readonly superseded: SupersededStore;
  private readonly sdk: SdkProcess;

  private openSessionId: string | null = null;
  private rollbackSupported: boolean | null = null;
  /**
   * `unknown` / `pending` 是公开契约的一部分：宿主对 `session/fork` 没有最终回执时
   * 不能当成功，也不能当明确失败（见 {@link RollbackOutcome}）。
   */
  private rollbackOutcome: RollbackOutcome | null = null;
  /** 待撤回切点所属票据；切点被拿到之后、fork 结束之前用它把两者绑在一起。 */
  private rollbackTicket: TurnTicket | undefined;
  /** fork 结果未知时保留的旧切点；只有显式重试才会消费。 */
  private rollbackRetry: RollbackRetry | null = null;
  /** 同一张票据已经显式要求重试；若当下有轮次在飞，留给下一次开轮前执行。 */
  private rollbackRetryRequested = false;
  /** 已排进轮次队列、还没定论的撤回尝试；同票重复调用在这里去重。 */
  private rollbackAttempt: RollbackAttempt | null = null;
  /** 超时宽限期专用的真 SDK idle 等待者（只由主会话 `session.status=idle` 触发，不认 detach/releaseGrace）。 */
  private sdkIdleWaiter: {
    readonly sessionId: string;
    readonly promptGen: Epoch;
    readonly wake: () => void;
  } | null = null;
  /** 轮次串行队列的尾巴（`ask` 排队用） */
  private turnQueue: Promise<void> = Promise.resolve();
  /** 还没臂上 `activeTicket` 的轮次（按入队顺序）；取消排队票据只查这里。 */
  private readonly pendingAsks: PendingAsk[] = [];
  /**
   * 成功 resume 后锁定的 continuation 租约：`leaseId → 期望 parent`。
   *
   * 每条租约只归一次续作：`askContinuation(prompt, leaseId)` 取走并删除，真正发
   * prompt 前再核对主会话仍是这个 parent（S14.5/S22）。容量 16，超出淘汰最早一条。
   * `reset()` / `stop()` / 换代都清空 —— 旧会话的租约不能让续作发到新会话。
   */
  private readonly continuationLeases = new Map<string, string>();
  /**
   * 既有测试用类型转换读这些槽（`tests/detached-answer.test.ts`）。
   * 状态只住在 {@link TurnRouter}，这里不另存一份。
   */
  private get detachedLease() { return this.router.view().detachedLease; }
  private get tailSwallow() { return this.router.view().tailSwallow; }
  private get assistantText() { return this.router.view().assistantText; }
  private get activeUserText() { return this.router.view().activeUserText; }
  private get turnPhase(): DshTurnPhase { return this.router.view().turnPhase; }
  private get spontaneous() { return this.router.view().spontaneous; }
  /** `tests/detached-answer.test.ts` 的 dispose 读这个名字来关掉侧通道。 */
  private get liveRelay(): { close(): void } | null {
    return this.live.openedRelay();
  }

  /**
   * 后台任务完成后**自发**产生的汇报文本（不属于任何一轮）。
   *
   * dsh 的后台作业结算后会自己开一轮说结果（没有 `session/prompt`），这条回调
   * 就是接住它的唯一入口 —— 不接就是静默丢弃。
   *
   * 第二个参数是**宿主事件**里的主证据（`user/message.source`），不是 child
   * 结果信封自报的字段；第三个参数是同一自发轮的全部宿主通知证据（多个 job、
   * 进度→终局），调用方不得用信封字段补，也不得只留最后一条。
   */
  onAnnounce: ((
    text: string,
    evidence?: AnnounceEvidence,
    evidences?: readonly AnnounceEvidence[],
  ) => void) | null = null;
  /** 宿主原生终局事件（`job/settled` / `subagent.finished`）的即时回调（S16.1）。 */
  onNativeSettled: ((event: HostSettledEvent) => void) | null = null;
  /** 宿主原生取消/中止事件的即时回调。 */
  onNativeCancelled: ((event: HostCancelledEvent) => void) | null = null;
  /** 活跃子代理的只读阶段进度回调（不结算账本、不推进终态）。 */
  onNativeProgress: ((event: HostProgressEvent) => void) | null = null;
  /**
   * 放手那一轮的答案回来了 —— **无论用户是不是已经问了新问题**都要回注记忆。
   *
   * 与 `onAnnounce` 分工：`onAnnounce` 是"播出去"（用户已经在问新问题时不该补播，
   * 会打断他），这条是"记下来"。
   */
  onDetachedAnswer:
    | ((userText: string, answer: string, spoken: boolean) => void)
    | null = null;
  /**
   * 流式文本（侧通道）。三个事件：`start` 交出前 N 个 token、`delta` 逐 token 直通、
   * `end` 这条流结束。
   */
  onLive: ((event: LiveEvent) => void) | null = null;
  /**
   * 逐句合成的订阅口：每来一个 token 增量就调一次。
   *
   * 与 {@link onLive} 的区别：那个带着 20 token 门槛（短答整段给）；这个是**原始增量**。
   */
  onLiveSink: ((text: string) => void) | null = null;

  /** 侧通道增量计数（诊断用：首增量何时到、共几段） */
  get liveSinkCount(): number { return this.live.liveSinkCount; }
  set liveSinkCount(value: number) { this.live.liveSinkCount = value; }
  /** 侧通道收到/丢弃计数（诊断：区分「没发」和「被 sessionId 挡了」） */
  get liveMsgCount(): number { return this.live.liveMsgCount; }
  set liveMsgCount(value: number) { this.live.liveMsgCount = value; }
  get liveDropCount(): number { return this.live.liveDropCount; }
  set liveDropCount(value: number) { this.live.liveDropCount = value; }

  constructor(opts: SessionOptions) {
    this.program = opts.program ?? process.env['DSH_BIN'] ?? 'dsh';
    this.workDir = opts.workDir;
    this.patch = opts.patch;
    // 空串当没给：`VOICE_AGENT_SESSION=` 这种写法不该落成「相对路径 ''」
    const fromEnv = process.env['VOICE_AGENT_SESSION']?.trim();
    this.sessionFile = opts.sessionFile
      ?? (fromEnv !== undefined && fromEnv !== '' ? fromEnv : join(homedir(), '.voice-agent', 'session.json'));
    this.timeoutMs = opts.timeoutMs ?? DEFAULT_TIMEOUT_MS;
    const rawGrace = opts.cancelGraceMs;
    this.cancelGraceMs = rawGrace !== undefined && Number.isFinite(rawGrace)
      ? Math.max(0, rawGrace)
      : CANCEL_GRACE_MS;
    this.log = opts.log ?? (() => {});
    this.mode = opts.mode ?? 'headless';
    this.provider = opts.provider ?? 'deepseek-official';
    this.model = opts.model ?? 'deepseek-flash';

    this.live = new LiveSideband({
      log: (line) => { this.log(line); },
      threshold: opts.liveTokenThreshold ?? LIVE_TOKEN_THRESHOLD,
      onMessage: (msg) => { this.acceptLive(msg); },
    });
    this.headless = new HeadlessRunner({
      program: this.program,
      workDir: this.workDir,
      timeoutMs: this.timeoutMs,
    });
    this.superseded = new SupersededStore({
      supersededFile: join(dirname(this.sessionFile), 'superseded.jsonl'),
      sessionsRoot: join(homedir(), '.dsh', 'sessions'),
      log: (line) => { this.log(line); },
    });
    this.sdk = new SdkProcess({
      program: this.program,
      workDir: this.workDir,
      timeoutMs: this.timeoutMs,
      patch: this.patch,
      provider: this.provider,
      model: this.model,
      log: (line) => { this.log(line); },
      host: {
        requestStop: () => { this.stop(); },
        clearTurns: () => {
          // 换代是新的归属上下文：旧代的续作租约与活跃 child 一起作废。
          this.continuationLeases.clear();
          this.router.clearTurnState();
        },
        onGenerationClosed: () => {
          this.openSessionId = null;
          this.continuationLeases.clear();
          this.router.clearTurnState();
          this.router.wakeIdle();
        },
        ensureLive: () => this.live.ensure(),
        livePort: () => this.live.port,
        onForkProbed: (supported) => { this.rollbackSupported = supported; },
        collectSuperseded: () => { this.superseded.collect(this.openSessionId); },
        handleLine: (note) => { this.handleLine(note); },
      },
    });

    mkdirSync(dirname(this.sessionFile), { recursive: true });
    // spawn 的 cwd 必须存在，否则 ENOENT，且报错信息指向不明确
    mkdirSync(this.workDir, { recursive: true });
  }

  /** 当前主会话已知目标子代理仍在运行（尚未 `subagent.finished`）。 */
  isChildBusy(childId: string): boolean {
    return this.router.isChildActive(childId);
  }

  /** 当前记录的会话 id，没有就是 null。 */
  get currentSessionId(): string | null {
    return this.readSession();
  }

  /** 主动丢弃会话，下次 ask 会开新的。 */
  reset(): void {
    // 换会话了：账本里的 seq 和待撤回的切点都属于旧会话，一起丢掉。
    // 放手租约也是旧会话的，留着会把下一轮的文本和 idle 认成上一轮。
    this.rollback.reset();
    this.rollbackRetry = null;
    this.rollbackRetryRequested = false;
    this.rollbackTicket = undefined;
    this.rollbackOutcome = null;
    this.continuationLeases.clear();
    this.lastChildStage.clear();
    this.router.clearTurnState();
    if (existsSync(this.sessionFile)) this.writeSessionAtomically('{}');
  }

  /**
   * 问一次。沿用已记录的会话；失败则清空记录重开一次。
   *
   * **串行**：`askSdk` 只用一个等待槽等 turn 结束，两轮重叠时后一轮会把前一轮的
   * 等待者顶掉。这里排个队，把「重叠」降级成「等一会儿」。
   */
  async ask(text: string, image?: ImageAttachment, turn?: { readonly ticket: TurnTicket }): Promise<AskResult> {
    return await this.enqueueAsk(text, image, turn?.ticket, false);
  }

  /**
   * 续作专用的一轮：**复用同一个 `turnQueue`**，不另发并发 prompt。
   *
   * 它不会在恢复失败时改开新主会话 —— 调用方必须先显式
   * {@link resumeForContinuation}；这里只负责把这一轮排进既有串行队列。
   *
   * 如果之前成功 resume 锁定过 parent，而排队期间普通 ask 换了主会话，这一轮
   * 不发送任何 prompt，返回实际 sessionId、`resumed=false` 且无成功回执，
   * 让 adapter 判为非 accepted（R2 S14.5）。
   */
  async askContinuation(prompt: string, leaseId?: string): Promise<ContinuationAskResult> {
    const lease = this.takeContinuationLease(leaseId);
    if (lease.kind === 'unknown') {
      return { text: '', sessionId: this.openSessionId, resumed: false, toolReceipts: [] };
    }
    const guard: ContinuationGuard = {
      expectedParentSessionId: lease.parent,
      attributionConflict: false,
    };
    const result = await this.enqueueAsk(prompt, undefined, undefined, true, guard);
    // call 与 result 两侧目标冲突：该回执不能算成功投递，续作结果按 unknown 交回。
    // 用不带 kind 的宿主异常（adapter 的未知分支）而不是伪造 accepted/rejected。
    if (guard.attributionConflict) {
      throw new DshError('continuation 工具目标归属冲突（call 与 result 的 targetId 不同）');
    }
    return {
      text: result.text,
      sessionId: result.sessionId,
      resumed: result.resumed,
      toolReceipts: result.toolReceipts ?? [],
    };
  }

  /**
   * continuation 的显式恢复入口。
   *
   * 只恢复**已持久化的预期 parent**：本地指针不一致、headless、或已有别的
   * 会话打开时都返回失败，绝不改指针、不落新会话、不发 prompt。宿主恢复出的
   * 实际 sessionId 与预期不一致，同样按失败返回。
   */
  async resumeForContinuation(expectedParentSessionId: string): Promise<{
    readonly sessionId: string | null;
    readonly resumed: boolean;
    readonly leaseId?: string;
  }> {
    const expected = expectedParentSessionId.trim();
    if (this.mode !== 'sdk' || expected === '') {
      return { sessionId: null, resumed: false };
    }
    const stored = this.readSession();
    if (stored === null || stored !== expected) {
      return { sessionId: stored, resumed: false };
    }
    if (this.router.readPhase() !== 'idle') {
      return { sessionId: null, resumed: false };
    }
    if (this.openSessionId !== null && this.openSessionId !== expected) {
      return { sessionId: this.openSessionId, resumed: false };
    }
    if (this.openSessionId === expected && this.sdk.ready) {
      return this.issueContinuationLease(expected);
    }

    await this.sdk.ensure();
    const result = await this.sdk.rpc('session/resume', { sessionId: expected });
    const rawId = result !== null && typeof result === 'object'
      ? (result as { sessionId?: unknown }).sessionId
      : undefined;
    // 续作必须拿到宿主显式返回的实际 sessionId；`{}` 或空 id 不是恢复证据。
    const actual = typeof rawId === 'string' && rawId !== '' ? rawId : null;
    if (actual !== expected) {
      // 没拿到实际 id，或宿主打开了另一个会话：文件里的旧 parent 指针保持不变，
      // 但不能再声称预期会话已打开。
      this.openSessionId = null;
      return { sessionId: actual, resumed: false };
    }
    this.openSessionId = expected;
    return this.issueContinuationLease(expected);
  }

  /**
   * 生成本会话内唯一、不可预测的 opaque 租约，并登记它期望的 parent。
   *
   * 容量上限 16：超出淘汰最早一条；被淘汰的租约之后按「未知」拒绝。
   *
   * `leaseId` 用**不可枚举**属性带回：已锁的 S14.5 用例对 resume 结果做整对象
   * 严格深比较，新增可枚举字段会让它失败。调用方都按属性读（`result.leaseId`），
   * adapter 原样透传，不依赖枚举、展开或序列化。
   */
  private issueContinuationLease(expectedParent: string): {
    readonly sessionId: string;
    readonly resumed: true;
    readonly leaseId?: string;
  } {
    const leaseId = randomUUID();
    this.continuationLeases.set(leaseId, expectedParent);
    while (this.continuationLeases.size > CONTINUATION_LEASE_LIMIT) {
      const oldest = this.continuationLeases.keys().next().value;
      if (oldest === undefined) break;
      this.continuationLeases.delete(oldest);
    }
    const result: { sessionId: string; resumed: true; leaseId?: string } = {
      sessionId: expectedParent,
      resumed: true,
    };
    Object.defineProperty(result, 'leaseId', {
      value: leaseId,
      enumerable: false,
      configurable: false,
      writable: false,
    });
    return result;
  }

  /**
   * 取走一条续作租约（S9.3 / R5 G2）。
   *
   * 续作**必须**带一条有效、未消费的 `leaseId`：缺失、空白、未知、已用或已淘汰
   * 一律返回 `unknown`。没有无租约兼容路径 —— `reset()` / `stop()` / 换代清空后，
   * 旧调用方拿不到任何 parent，也就绝不会误发 `session/prompt`。
   */
  private takeContinuationLease(leaseId: string | undefined):
    | { readonly kind: 'unknown' }
    | { readonly kind: 'lease'; readonly parent: string } {
    if (typeof leaseId !== 'string' || leaseId.trim() === '') return { kind: 'unknown' };
    const expected = this.continuationLeases.get(leaseId);
    if (expected === undefined) return { kind: 'unknown' };
    this.continuationLeases.delete(leaseId);
    return { kind: 'lease', parent: expected };
  }

  private async enqueueAsk(
    text: string,
    image: ImageAttachment | undefined,
    ticket: TurnTicket | undefined,
    continuation: boolean,
    continuationGuard?: ContinuationGuard,
  ): Promise<AskResult> {
    const entry: PendingAsk = {
      ticket,
      startedAt: performance.now(),
      state: 'queued',
      cancelled: false,
      resolveCancelled: null,
      ...(continuationGuard === undefined ? {} : { continuationGuard }),
    };
    // 不带票的请求没法被 `cancelTurn(ticket)` 精确认领，仍照原样排队。
    if (ticket !== undefined) this.pendingAsks.push(entry);

    const run = this.turnQueue.then(
      () => this.runQueuedAsk(entry, text, image, ticket, continuation),
      () => this.runQueuedAsk(entry, text, image, ticket, continuation),
    );
    this.turnQueue = run.then(() => undefined, () => undefined);
    return await new Promise<AskResult>((resolve, reject) => {
      entry.resolveCancelled = resolve;
      run.then(
        (result) => {
          if (entry.resolveCancelled === resolve) entry.resolveCancelled = null;
          resolve(result);
        },
        (error: unknown) => {
          if (entry.resolveCancelled === resolve) entry.resolveCancelled = null;
          reject(error);
        },
      );
    });
  }

  /**
   * 队列轮到这一轮时真正开跑。
   *
   * 取消发生在排队/开轮准备阶段时，这里（或 {@link askSdk} 的检查点）收成空答复：
   * **不落成 `session/prompt`**，也不占住后面的队列项。
   */
  private async runQueuedAsk(
    entry: PendingAsk,
    text: string,
    image: ImageAttachment | undefined,
    ticket: TurnTicket | undefined,
    continuation: boolean,
  ): Promise<AskResult> {
    if (entry.cancelled) {
      this.forgetPendingAsk(entry);
      return this.cancelledAskResult(entry);
    }
    entry.state = 'starting';
    try {
      return await this.askOnce(text, image, ticket, entry, continuation);
    } finally {
      this.forgetPendingAsk(entry);
    }
  }

  /** 这一轮已经写上 `activeTicket`：之后的取消归 `TurnRouter`（会话级 `session/cancel`）。 */
  private markAskRunning(entry: PendingAsk | undefined): void {
    if (entry === undefined) return;
    entry.state = 'running';
    entry.resolveCancelled = null;
    this.removePendingAsk(entry);
  }

  private forgetPendingAsk(entry: PendingAsk): void {
    entry.state = 'done';
    entry.resolveCancelled = null;
    this.removePendingAsk(entry);
  }

  private removePendingAsk(entry: PendingAsk): void {
    const index = this.pendingAsks.indexOf(entry);
    if (index >= 0) this.pendingAsks.splice(index, 1);
  }

  private askCancelled(entry: PendingAsk | undefined): boolean {
    return entry !== undefined && entry.cancelled;
  }

  /**
   * 只在排队/开轮准备阶段摘掉**票据一字不差**的那一张。
   *
   * 返回 `false` 表示它已经写成 `activeTicket`（或根本没排过）—— 交给
   * `TurnRouter.cancelTurn` 按执行中那一轮处理。
   */
  private cancelQueuedAsk(ticket: TurnTicket): boolean {
    const entry = this.pendingAsks.find((item) =>
      (item.state === 'queued' || item.state === 'starting')
      && item.ticket !== undefined
      && item.ticket.no === ticket.no
      && item.ticket.gen === ticket.gen);
    if (entry === undefined) return false;
    // 同一张票重复取消是空操作；不能再落到会话级取消。
    if (entry.cancelled) return true;
    entry.cancelled = true;
    const settle = entry.resolveCancelled;
    entry.resolveCancelled = null;
    this.log?.(`  取消    排队中的请求（#${ticket.no}/${ticket.gen}）→ 只摘这一张票`);
    settle?.(this.cancelledAskResult(entry));
    return true;
  }

  /** 被取消的排队请求：空答复、不抛错，也不冒充模型答案。 */
  private cancelledAskResult(entry?: PendingAsk): AskResult {
    return {
      text: '',
      sessionId: this.openSessionId ?? this.readSession(),
      usage: null,
      durationMs: entry === undefined ? 0 : Math.round(performance.now() - entry.startedAt),
      resumed: false,
    };
  }

  private async askOnce(
    text: string,
    image?: ImageAttachment,
    ticket?: TurnTicket,
    entry?: PendingAsk,
    continuation = false,
  ): Promise<AskResult> {
    if (this.mode === 'sdk') return await this.askSdk(text, image, ticket, entry, continuation);
    // headless 没有结构化 tool/result 观察口，也没有可显式恢复的常驻会话。
    if (continuation) {
      throw new DshError('continuation 需要 sdk 常驻会话', { kind: 'not_ready' });
    }
    // 带图在重试之前拒绝，避免把「模式不支持」当成会话失效清掉指针。
    if (image !== undefined) return await this.headless.run(text, null, image);

    const stored = this.readSession();
    if (stored !== null) {
      try {
        return await this.finishHeadless(text, stored);
      } catch (error) {
        this.log(`会话 ${stored} 失败，改开新会话：${(error as Error).message}`);
        this.reset();
      }
    }
    return await this.finishHeadless(text, null);
  }

  private async finishHeadless(text: string, sessionId: string | null): Promise<AskResult> {
    const result = await this.headless.run(text, sessionId);
    if (result.sessionId !== null) this.saveSession(result.sessionId);
    return result;
  }

  /**
   * 取消当前在途的一轮。过期票据是空操作；不带票据的显式取消仍然放行。
   * 取消是故意的：被取消的那一轮收成空答复，不抛错。
   */
  cancelTurn(
    ticket?: TurnTicket,
    targets?: CancelTargetsInput,
  ): void {
    let effectiveTargets = targets;
    if (ticket !== undefined && (targets === undefined || targets.cancelMain === true)) {
      const active = this.router.readTicket();
      const activeMatches = active !== null && active.no === ticket.no && active.gen === ticket.gen;
      // 执行中的那一轮优先走 session/cancel；只有还没臂上的排队票据才从队列里摘。
      // 子集取消若同时指定了 childIds/jobIds，摘掉排队主轮后仍要继续下发后台子集 RPC。
      if (!activeMatches && this.cancelQueuedAsk(ticket)) {
        if (targets === undefined) return;
        const hasBackgroundTargets = (targets.childIds?.some((id) => id.trim() !== '') ?? false)
          || (targets.jobIds?.some((id) => id.trim() !== '') ?? false);
        if (!hasBackgroundTargets) return;
        effectiveTargets = { ...targets, cancelMain: false };
      }
    }
    const sessionId = this.openSessionId ?? this.readSession();
    const decision = this.router.cancelTurn({
      ticket,
      hasProc: this.sdk.hasProc,
      sessionId,
      supported: this.sdk.cancelSupported !== false,
      ...(effectiveTargets === undefined ? {} : { targets: effectiveTargets }),
    });
    if (decision.type === 'noop') return;
    if (decision.type === 'stale') {
      this.log?.(decision.line);
      return;
    }
    if (decision.type === 'unsupported') {
      // 补丁没打（比如 dsh 刚升级过）。不假装成功，也不硬 SIGINT 杀进程 —— 只等它自己说完。
      // 判据在轮次机里：这里早退，不发 RPC、不注册宽限定时器、不动放手租约。
      this.log?.('  取消    ✗ 宿主没有 session/cancel，这一轮取消不了');
      return;
    }
    const target = decision.sessionId;
    // 记录本次取消发出前活跃目标的版本号：若等待 RPC 期间同一子代理被新轮
    // `send_message` 重新激活，迟到的旧取消确认不得把新激活记录抹掉。
    const cancelSeq = this.router.readActiveTargetSeq();
    // 子集取消必须显式带 `cancelMain` 与对应非空 id 数组，绝不发裸 `{ sessionId }`：
    // 旧宿主会把裸参数当成全停。无 targets 的旧路径保持原有线格式。
    const params = effectiveTargets !== undefined
      ? {
        sessionId: target,
        cancelMain: decision.cancelMain,
        ...(decision.childIds.length > 0 ? { childIds: [...decision.childIds] } : {}),
        ...(decision.jobIds.length > 0 ? { jobIds: [...decision.jobIds] } : {}),
      }
      : decision.cancelMain
        && decision.childIds.length === 0
        && decision.jobIds.length === 0
        ? { sessionId: target }
        : {
          sessionId: target,
          cancelMain: decision.cancelMain,
          ...(decision.childIds.length > 0 ? { childIds: [...decision.childIds] } : {}),
          ...(decision.jobIds.length > 0 ? { jobIds: [...decision.jobIds] } : {}),
        };
    void this.sdk.rpc('session/cancel', params).then(
      (result) => {
        this.sdk.noteCancelSupported?.();
        const response = result !== null && typeof result === 'object'
          ? result as Record<string, unknown>
          : undefined;
        const accepted = response?.['accepted'];
        if (accepted === false) {
          this.log?.(`  取消    宿主未接受取消 ${target}（可能已空闲或已切换会话）`);
          return;
        }
        const interrupted = firstStringArrayField(response, [
          'interruptedChildren',
          'cancelledChildIds',
        ]);
        const killed = firstStringArrayField(response, ['killedJobs', 'cancelledJobIds']);
        const sameSession = this.openSessionId === null || this.openSessionId === target;
        const requestedChildren = effectiveTargets !== undefined && !decision.cancelMain
          ? new Set(decision.childIds)
          : null;
        const requestedJobs = effectiveTargets !== undefined && !decision.cancelMain
          ? new Set(decision.jobIds)
          : null;
        const confirmed: string[] = [];
        if (interrupted !== undefined) {
          const toForget = requestedChildren === null
            ? interrupted
            : interrupted.filter((id) => requestedChildren.has(id));
          if (sameSession && toForget.length > 0) this.router.forgetActiveSubagents(toForget, cancelSeq);
          if (toForget.length > 0) confirmed.push(`中断子代理 ${toForget.join('、')}`);
        }
        if (killed !== undefined) {
          const toForget = requestedJobs === null
            ? killed
            : killed.filter((id) => requestedJobs.has(id));
          if (sameSession && toForget.length > 0) this.router.forgetActiveJobs(toForget, cancelSeq);
          if (toForget.length > 0) confirmed.push(`终止后台作业 ${toForget.join('、')}`);
        }
        if (confirmed.length > 0) {
          this.log?.(`  取消    宿主已确认 ${confirmed.join('；')}`);
        }
        // 旧版 v1 宿主只接受 `{ sessionId }`，不会回传目标确认数组。不能凭
        // “没有报错”就当后台目标已经停掉：保留活跃集合，提示重跑补丁后再取消。
        if (
          (decision.childIds.length > 0 && interrupted === undefined)
          || (decision.jobIds.length > 0 && killed === undefined)
        ) {
          this.log?.('  取消    ⚠ 宿主未回传后台目标确认；请重跑 scripts/patch-sdk-cancel.mjs（旧版 v1 补丁）');
        }
        this.log?.(`  取消    已请求取消 ${target} 的在途一轮`);
      },
      (error: Error) => { this.log?.(`  取消    ✗ ${error.message}`); },
    );
    const waiter = decision.graceWaiter;
    if (waiter !== null) {
      setTimeout(() => {
        this.router.releaseGrace(waiter);
      }, CANCEL_GRACE_MS).unref?.();
    }
    if (decision.droppedLease) {
      this.log?.('  取消    放手的委派轮也一起取消（用户显式说了不要）');
    }
  }

  /** 取消在途一轮（快车道胜出后）或按子集定向取消指定子代理/后台作业。 */
  cancelTargets(targets: CancelTargetsInput): void {
    this.cancelTurn(undefined, targets);
  }

  /**
   * dsh 那边有没有在跑的活儿（含**放手的**委派轮）。
   *
   * 只看相位：`prompting_rpc` / `awaiting_idle` / `detached_running` 才算忙。
   * `session/prompt` 抛错时 `finally` 会把相位归回 `idle`，不会永锁。
   */
  isBusy(): boolean {
    return this.sdk.hasProc && this.router.readPhase() !== 'idle';
  }

  /**
   * 硬中断：`SIGINT` 给 dsh 子进程（等同 TUI 里 Ctrl-C）。
   * 会杀掉进程，下一轮要重启并 resume。调用方自己判断，默认不用。
   */
  interruptTurn(): void {
    this.sdk.interrupt();
  }

  /**
   * 放手：**不取消** dsh 那一轮，只把「有人在等它」摘掉。
   * 票据按代次校验：迟到的放手不能摘掉下一轮的等待者。
   */
  detachTurn(ticket?: TurnTicket): void {
    this.applyTurnEffects(this.router.detachTurn(ticket, this.sdk.hasProc));
  }

  /**
   * 启动时探测：宿主运行时认不认 `session/cancel`。
   * **探测失败一律当"不支持"**。
   */
  async probeCancelSupport(timeoutMs = 20_000): Promise<boolean> {
    const probe = (async (): Promise<boolean> => {
      try {
        await this.sdk.ensure();
      } catch (error) {
        this.log(`  取消    探测失败：${(error as Error).message}`);
        return false;
      }
      return this.sdk.cancelSupported === true;
    })();
    const timeout = new Promise<boolean>((resolve) => {
      setTimeout(() => resolve(false), timeoutMs).unref?.();
    });
    return await Promise.race([probe, timeout]);
  }

  /** 后台作业状态的一句话事实（给快车道照实说）。 */
  taskStatus(): string {
    return this.tasks.describe();
  }

  /** 关掉常驻进程（有的话）。headless 模式无副作用。先清轮次，再按代次停传输。 */
  stop(): void {
    this.continuationLeases.clear();
    this.lastChildStage.clear();
    this.router.clearTurnState();
    if (this.sdk.stop()) this.openSessionId = null;
  }

  /**
   * 超时且等不到旧轮 idle：立刻回收子进程，绝不把旧轮留在进程里继续占着 `turnQueue` 后面的轮次。
   * 子进程确实被停掉时才作废 `openSessionId`（下一轮会重新握手并 resume）。
   */
  private stopForce(expectedGen?: Epoch): void {
    if (expectedGen !== undefined && this.sdk.generation !== expectedGen) return;
    // 进程都要回收了，宽限等待者不能再被这一代的任何迟到 idle 唤醒。
    this.sdkIdleWaiter = null;
    this.continuationLeases.clear();
    this.router.clearTurnState();
    if (this.sdk.stop({ force: true })) this.openSessionId = null;
  }

  /**
   * 一轮对话：`session/prompt` 入队，等 `session.status=idle` 收尾。
   * `finally` 只把相位归回 `idle` 或 `detached_running`。
   */
  private async askSdk(
    text: string,
    image?: ImageAttachment,
    ticket?: TurnTicket,
    entry?: PendingAsk,
    continuation = false,
  ): Promise<AskResult> {
    await this.sdk.ensure();
    // 取消可能落在开轮准备阶段（ensure/resume/回溯）。还没写 `activeTicket`，
    // 只能在这里收住：不往下走到 `session/prompt`。
    if (this.askCancelled(entry)) return this.cancelledAskResult(entry);

    const started = performance.now();
    const stored = this.readSession();
    const guard = continuation ? entry?.continuationGuard : undefined;
    // R2 S14.5：resume 成功后锁定的 parent 必须仍是当前主会话。普通 ask 若在这
    // 中间换了会话（或 reset 清掉指针），这里直接收住 —— 绝不把续作 prompt 发到
    // 另一个主会话，也不改指针。返回 adapter 可判非 accepted 的结果（实际 sessionId）。
    const expectedParent = guard?.expectedParentSessionId;
    if (expectedParent !== undefined) {
      const actual = this.openSessionId ?? stored;
      if (stored !== expectedParent || actual !== expectedParent) {
        return {
          text: '',
          sessionId: actual,
          usage: null,
          durationMs: Math.round(performance.now() - started),
          resumed: false,
          toolReceipts: [],
        };
      }
    }
    if (continuation && stored === null) {
      throw new DshError('continuation 找不到已持久化的主会话', { kind: 'not_ready' });
    }
    // 续作只能落在调用方显式恢复的那一个主会话上，不能在别的会话上抢跑。
    if (continuation && this.openSessionId !== null && this.openSessionId !== stored) {
      throw new DshError('continuation 已打开的主会话与预期不一致', { kind: 'not_ready' });
    }
    let sessionId = stored ?? `session-${randomUUID()}`;
    let resumed = stored !== null;
    if (!resumed) this.saveSession(sessionId);

    // 已持久化的会话必须先 resume。但 resume 只在本进程内做一次：
    // 会话已经活着时再 resume 会报 "SDK session is already open or opening"。
    if (resumed && this.openSessionId !== sessionId) {
      try {
        const resumeResult = await this.sdk.rpc('session/resume', { sessionId });
        if (continuation) {
          const rawId = resumeResult !== null && typeof resumeResult === 'object'
            ? (resumeResult as { sessionId?: unknown }).sessionId
            : undefined;
          const actual = typeof rawId === 'string' && rawId !== '' ? rawId : sessionId;
          // 续作中途恢复到了另一主会话：不能把 prompt 发过去，也不能改指针。
          if (actual !== sessionId) {
            this.openSessionId = null;
            throw new DshError('continuation 恢复到了另一主会话', { kind: 'rpc' });
          }
        }
        this.router.clearActiveTargets();
        this.openSessionId = sessionId;
      } catch (error) {
        // continuation 不在这里自愈成新会话：恢复失败就交回适配器，保留旧指针。
        if (continuation) throw error;
        this.log(`恢复 ${sessionId} 失败，改开新会话：${(error as Error).message}`);
        sessionId = `session-${randomUUID()}`;
        resumed = false;
        this.saveSession(sessionId);
        this.router.clearActiveTargets();
        this.openSessionId = sessionId;
        // 旧会话的切点与撤回结果都不能带进新会话，否则下一轮会拿旧 seq 去 fork 新会话。
        this.rollback.reset();
        this.rollbackRetry = null;
        this.rollbackRetryRequested = false;
        this.rollbackTicket = undefined;
        this.rollbackOutcome = null;
        this.rollbackAttempt = null;
      }
    } else if (!resumed) {
      if (this.openSessionId !== sessionId) this.router.clearActiveTargets();
      this.openSessionId = sessionId;
    }

    if (this.askCancelled(entry)) return this.cancelledAskResult(entry);
    // 续作不能在 fork 出的另一个主会话上发送；把待撤回切点留给普通下一轮。
    if (!continuation) {
      // 只消费「已经显式要求过」的保留切点；普通下一轮不会自动重放 fork。
      const explicitRollback = this.rollbackRetryRequested;
      this.rollbackRetryRequested = false;
      sessionId = await this.applyRollback(sessionId, explicitRollback);
    }
    if (this.askCancelled(entry)) return this.cancelledAskResult(entry);

    this.router.beginAsk(started);
    this.sdk.clearExitError();
    // 放在臂等待者之前、且中间没有 await：idle 不可能插进这个窗口。
    this.router.prepareIncomingPrompt();

    const promptGen: Epoch = this.sdk.generation;
    let timer: ReturnType<typeof setTimeout> | undefined;
    let detachedThisAsk = false;
    let cancelledThisAsk = false;
    try {
      const idle = this.router.armForeground(ticket ?? null, text);
      // 票据已经写上；同一同步段里移出排队表，之后的取消归 `TurnRouter`。
      this.markAskRunning(entry);
      try {
        await this.sdk.rpc('session/prompt', {
          sessionId,
          contentBlocks: image
            ? [
                { type: 'text', text },
                { type: 'image', mimeType: image.mimeType, data: image.data },
              ]
            : [{ type: 'text', text }],
        });
      } catch (error) {
        // prompt 回执都没回来：没有可等的 idle，旧轮不能继续占着子进程（按代次防误杀新一代）。
        if (error instanceof DshError && error.kind === 'timeout') this.stopForce(promptGen);
        throw error;
      }
      this.router.markAwaitingIdle();
      const timeout = new Promise<never>((_, reject) => {
        timer = setTimeout(
          () => reject(new DshError(`等待 turn 结束超时（${this.timeoutMs} ms）`, {
            kind: 'timeout',
          })),
          this.timeoutMs,
        );
      });
      try {
        await Promise.race([idle, timeout]);
      } catch (error) {
        if (!(error instanceof DshError) || error.kind !== 'timeout') throw error;
        // 超时：先请求取消，只认主会话真正的 session.status=idle（不认 detachTurn/releaseGrace 的假落定）；
        // 等不到再按代次强杀换代，最后才让出 turnQueue。
        clearTimeout(timer);
        if (
          this.sdk.ready
          && this.sdk.generation === promptGen
          && this.sdk.cancelSupported === true
          && this.cancelGraceMs > 0
        ) {
          void this.sdk.rpc('session/cancel', { sessionId }, this.cancelGraceMs).catch(() => {});
          let settledInGrace = false;
          let graceTimer: ReturnType<typeof setTimeout> | undefined;
          const waitSdkIdle = new Promise<void>((resolve) => {
            this.sdkIdleWaiter = {
              sessionId,
              promptGen,
              wake: () => {
                settledInGrace = true;
                resolve();
              },
            };
          });
          const grace = new Promise<void>((resolve) => {
            graceTimer = setTimeout(resolve, this.cancelGraceMs);
          });
          try {
            await Promise.race([waitSdkIdle, grace]);
          } finally {
            this.sdkIdleWaiter = null;
            clearTimeout(graceTimer);
          }
          if (!settledInGrace || !this.sdk.ready || this.sdk.generation !== promptGen) {
            this.stopForce(promptGen);
          }
        } else {
          this.stopForce(promptGen);
        }
        throw error;
      }
    } finally {
      clearTimeout(timer);
      // S21.8：先取走取消标记（`take_cancel`），再让前台归位（`finish`）。
      // 顺序反了的话 `finish` 已经把前台清空，取消信息就丢了。
      cancelledThisAsk = this.router.takeCancelled();
      detachedThisAsk = this.router.finishForeground();
    }

    const answer = this.router.readAssistantText().trim();
    const cancelled = cancelledThisAsk;
    const detached = detachedThisAsk;
    // 宿主明确回报本轮错误时，即使错误前已经流出了半句正文，也不能当成功返回。
    // 取消/放手是调用方主动结束的，不属于要透传的失败。
    const turnError = this.router.readTurnError();
    if (turnError !== null && !cancelled && !detached) {
      const remoteCode = turnError.remoteCode ?? turnError.code;
      throw new DshError(turnError.message, {
        kind: 'turn_error',
        ...(turnError.status === undefined ? {} : { status: turnError.status }),
        ...(remoteCode === undefined ? {} : { remoteCode }),
      });
    }
    const toolReceipts = this.router.readToolReceipts();
    // 本轮 send_message 的 call/result 目标不一致：续作拿不到成功投递证据，
    // 由 `askContinuation` 按 unknown 交回（此处只记事实，不改回执）。
    if (guard !== undefined) {
      guard.attributionConflict = this.router.hasAttributionConflict();
    }
    const exitReason = this.sdk.exitError;
    if (exitReason !== null) {
      this.sdk.takeExitError();
      throw new DshError(exitReason, { kind: 'disconnected' });
    }
    const firstTokenMs = this.router.readFirstToken();
    // 宿主已观测到的异步派发必须和空答复一起返回：真实 SDK 可能只发派发事件、
    // 不给 `assistant/message` 文本，这种轮次不是失败。
    const rawDispatches = this.router.readAsyncDispatches(this.sdk.generation);
    // 被主动取消或放手的一轮可以没有文本。除此之外空答复是失败。
    // 归属冲突的续作要保留到 `askContinuation` 判 unknown，不能先被空答复截成 rejected。
    // 有宿主异步派发时同理：空正文由 `asyncDispatches` 承认真实发生了移交。
    if (
      answer === ''
      && !cancelled
      && !detached
      && guard?.attributionConflict !== true
      && rawDispatches.length === 0
    ) {
      throw new DshError('sdk 没有返回任何文本', { kind: 'empty_answer' });
    }
    const asyncDispatches = rawDispatches.map((dispatch) => ({
      targetId: dispatch.targetId,
      ...(dispatch.childId === undefined ? {} : { childId: dispatch.childId }),
      ...(dispatch.kind === 'continuable_subagent' && sessionId !== null
        ? { parentSessionId: sessionId }
        : {}),
      ...(dispatch.label === undefined ? {} : { label: dispatch.label }),
      kind: dispatch.kind,
    }));
    // 只有唯一目标才继续填旧单目标字段：多目标扇出时旧调用方不能拿到一条
    // 冒充全部身份的单一目标。
    const asyncDispatch = asyncDispatches.length === 1 ? asyncDispatches[0] : undefined;
    // A-S2.8：本轮每个合法目标的终局都在到达窗口内被观测到，且清洗后正文非空
    // 才把「已消耗」事实交给上层；任一条件不满足就省略键（不写 false）。
    const asyncConsumedInTurn = hasSpeakableAnswerText(answer)
      && asyncDispatches.length > 0
      && asyncDispatches.every((dispatch) => (
        isLegalHostAsyncTarget(dispatch)
        && this.router.wasAsyncTargetSettledInTurn(dispatch.targetId)
      ));
    return {
      text: answer,
      sessionId,
      usage: this.router.readUsage(),
      durationMs: Math.round(performance.now() - started),
      resumed,
      toolReceipts,
      ...(firstTokenMs === null ? {} : { firstTokenMs }),
      ...(detached ? { detached: true } : {}),
      ...(asyncDispatches.length >= 1 ? { asyncDispatches } : {}),
      ...(asyncConsumedInTurn ? { asyncConsumedInTurn: true as const } : {}),
      ...(asyncDispatch === undefined
        ? {}
        : {
            asyncTargetId: asyncDispatch.targetId,
            ...(asyncDispatch.childId === undefined
              ? {}
              : { asyncChildId: asyncDispatch.childId }),
            ...(asyncDispatch.kind === 'continuable_subagent' && sessionId !== null
              ? { asyncParentSessionId: sessionId }
              : {}),
            asyncKind: asyncDispatch.kind,
          }),
    };
  }

  /**
   * 记下「上一轮不要了」。真正的 fork 在下一轮发 prompt 之前；
   * 现在没人在跑就立刻做，好让补上下文知道该怎么措辞。
   *
   * fork 结果未知后，只有**同一张票据**再次显式调用才会重放保留的切点。
   * 普通下一轮不经过这里，所以不会自动重复 fork。
   *
   * 这个尝试和 `ask` 共用一条串行队列：fork 还在途时，后面来的 ask 会排在它后面，
   * 不会在旧会话上抢发 prompt；同一张票据重复调用只保留第一次，不并发第二次 fork。
   */
  rollbackTurn(ticket?: TurnTicket): void {
    if (this.mode !== 'sdk') return;
    if (this.rollbackAttempt !== null) {
      this.log(sameTicket(ticket, this.rollbackAttempt.ticket)
        ? '  回溯    同一张票据的 fork 仍在途 → 不重复发起'
        : '  回溯    已有一笔撤回在途，票据不同 → 不并发 fork');
      return;
    }
    if (this.rollbackRetry !== null) {
      if (!sameTicket(ticket, this.rollbackRetry.ticket)) {
        this.log('  回溯    有一笔结果未知的撤回，票据不同，不自动重放');
        return;
      }
      this.rollbackOutcome = 'pending';
      this.rollbackRetryRequested = true;
      this.log(`  回溯    显式重试保留的切点 seq=${this.rollbackRetry.cut}（开轮前撤回）`);
      this.scheduleRollbackAttempt(ticket);
      return;
    }
    if (!this.rollback.claim(ticket)) return;
    this.rollbackTicket = ticket;
    this.rollbackRetryRequested = false;
    this.rollbackOutcome = 'pending';
    this.log(`  回溯    记下切点 seq=${this.rollback.peek()}（开轮前撤回）`);
    this.scheduleRollbackAttempt(ticket);
  }

  /**
   * 把一次撤回尝试排到轮次队列尾巴上。
   *
   * 不直接调用 `tryRollbackNow`：那不是「现在做」，而是「等前面在跑的轮次都结束，
   * 再按当时的事实做」。`rollbackAttempt` 从排队那一刻就立起来，覆盖排队与在途两段，
   * 所以重复调用能在这里被去重；它的 `finally` 只清自己那一笔（reset 后也不误伤）。
   */
  private scheduleRollbackAttempt(ticket: TurnTicket | undefined): void {
    const attempt: RollbackAttempt = { ticket };
    this.rollbackAttempt = attempt;
    const run = this.turnQueue.then(
      () => this.runRollbackAttempt(attempt),
      () => this.runRollbackAttempt(attempt),
    );
    this.turnQueue = run.then(() => undefined, () => undefined);
  }

  private async runRollbackAttempt(attempt: RollbackAttempt): Promise<void> {
    try {
      await this.tryRollbackNow();
    } finally {
      if (this.rollbackAttempt === attempt) this.rollbackAttempt = null;
    }
  }

  /** 队列轮到撤回时：空闲就立刻做；还在轮次里就留给那一轮之后的 `askSdk`（不交叉）。 */
  private async tryRollbackNow(): Promise<void> {
    if (!this.sdk.ready || this.router.readTicket() !== null || this.openSessionId === null) return;
    if (this.rollbackRetry === null && this.rollback.peek() === null) return;
    // 只有调用方显式要求过重试，才允许消费 rollbackRetry；普通排队的尝试不自动重放。
    const explicit = this.rollbackRetryRequested;
    await this.applyRollback(this.openSessionId, explicit);
  }

  /**
   * 上次撤回的结果：`ok` 成功 / `failed` 没做成 / `unknown` 结果未知 /
   * `pending` 还在做 / `none` 没撤过。**取一次就清**。
   *
   * `unknown` / `pending` 不能冒充 `ok`：对 `session/fork` 没有最终回执时，调用方
   * 必须知道这次撤回还没定；消费端对这三种都按「用户没听到」保守说明，且不得
   * 把 `unknown` 当成功或据此自动重试。
   */
  takeRollbackOutcome(): RollbackOutcome {
    const outcome = this.rollbackOutcome;
    this.rollbackOutcome = null;
    return outcome ?? 'none';
  }

  /**
   * 把待撤回的那一轮切掉，返回**接下来该用的** session id。
   * 失败不抛：撤回是锦上添花，失败就照旧续在原会话上。
   *
   * `explicit` 为真才允许使用 {@link rollbackRetry}；普通 `ask` 即使看到它也必须
   * 继续旧会话。
   */
  private async applyRollback(sessionId: string, explicit = false): Promise<string> {
    this.rollbackRetryRequested = false;
    const retry = explicit ? this.rollbackRetry : null;
    const cut = retry === null ? this.rollback.take() : retry.cut;
    const ticket = retry === null ? this.rollbackTicket : retry.ticket;
    if (retry === null) this.rollbackTicket = undefined;
    if (cut === null) return sessionId;
    if (this.rollbackSupported === false) {
      this.rollbackOutcome = 'failed';
      this.rollbackRetry = null;
      this.log('  回溯    ✗ 宿主运行时没有 session/fork —— 跑一次 scripts/patch-sdk-fork.mjs');
      return sessionId;
    }
    try {
      const startedAt = performance.now();
      const result = await this.sdk.rpc(
        'session/fork',
        { sessionId, atSeq: cut },
        FORK_TIMEOUT_MS,
      ) as { sessionId?: unknown } | null;
      const child = typeof result?.sessionId === 'string' ? result.sessionId : '';
      if (child === '') {
        this.rollbackOutcome = 'failed';
        this.rollbackRetry = null;
        this.log('  回溯    ✗ session/fork 没有返回新会话 id');
        return sessionId;
      }
      this.rollbackSupported = true;
      // 先落盘，再清旧账本 / 登记 superseded：指针没落盘时，旧会话仍是唯一可续的事实。
      if (!this.saveSession(child)) {
        this.rollbackOutcome = 'failed';
        this.rollbackRetry = { cut, ticket };
        this.log(`  回溯    ✗ 新会话 ${child} 的指针未能落盘，继续旧会话`);
        return sessionId;
      }
      this.openSessionId = child;
      // 切到新主会话后，旧会话登记的活跃子代理与作业不再属于当前会话。
      this.router.clearActiveTargets();
      // 账本里的 seq 属于旧会话，留着下次会拿无效切点去 fork 新会话
      this.rollback.reset();
      this.rollbackRetry = null;
      this.rollbackOutcome = 'ok';
      this.superseded.retire(sessionId, child);
      this.log(`  回溯    已撤回上一轮（切点 seq=${cut}，${Math.round(performance.now() - startedAt)} ms）→ ${child}`);
      return child;
    } catch (error) {
      const message = (error as Error).message;
      // 结构分类优先于文案：宿主明确回了 JSON-RPC 错误，就是 failed；
      // 哪怕 message 里写着“超时/未就绪”也不能降级成 unknown（反之亦然）。
      if (rollbackFailureIsDefinite(error)) {
        this.rollbackOutcome = 'failed';
        this.rollbackRetry = null;
        this.log(`  回溯    ✗ ${message}`);
      } else {
        // 超时 / 进程退出：请求可能已经生效，也可能没有。不能当成功，也不能丢切点。
        this.rollbackOutcome = 'unknown';
        this.rollbackRetry = { cut, ticket };
        this.log(`  回溯    ? ${message}；保留切点 seq=${cut}，等显式重试`);
      }
      return sessionId;
    }
  }

  /**
   * 通知管道，固定六步。传输层已经把 JSON-RPC 响应结算掉了，这里只看通知。
   *
   * 1. 分拣 `session.event` / `session.status`
   * 2. 事件喂任务板（子会话的作业也记）
   * 3. `openSessionId` 门：子会话到此为止
   * 4. 主会话刻度记入撤回账本
   * 5. 轮次机：边界、吞尾、自发轮、叫醒等待者
   * 6. 前台文本才记首 token 与用量
   */
  private handleLine(note: JsonRpcNotice): void {
    const frame = classifySessionFrame(note);
    if (frame === null) return;
    if (frame.kind === 'subagent_finished') {
      // child 结束后重新开始的新一轮必须能再次上报同一阶段词。
      this.lastChildStage.delete(frame.childSessionId);
    }
    if (frame.kind === 'subagent_started' || frame.kind === 'subagent_finished') {
      // 生命周期帧不参与任务板/轮次文本；只维护「这个 child 还在不在跑」。
      // 外国 parent 与旧 SDK 代次由轮次机自己挡掉；有效终局立即交给原生结算回调。
      const settled = this.router.observeSubagentLifecycle(
        frame,
        this.openSessionId,
        this.sdk.generation,
      );
      if (settled !== null) this.onNativeSettled?.(settled);
      // 取消/中止不是执行终局（上面返回 null），单独走原生取消通道闭环账本。
      const cancelled = this.router.observeSubagentCancellation(
        frame,
        this.openSessionId,
        this.sdk.generation,
      );
      if (cancelled !== null) this.onNativeCancelled?.(cancelled);
      return;
    }
    this.stepTasks(frame);
    // 子会话进度在「非主会话」门之前处理：这里只读事件、不碰主轮状态，
    // 也不进轮次机。只认仍在运行的 child，避免迟到事件把已结束任务又点亮。
    if (
      frame.kind === 'event'
      && !isMainSession(frame.sessionId, this.openSessionId)
      && this.router.isChildActive(frame.sessionId)
    ) {
      const progress = stageFromSubagentEvent(frame.type, frame.data);
      if (progress !== null && this.lastChildStage.get(frame.sessionId) !== progress.stage) {
        this.lastChildStage.set(frame.sessionId, progress.stage);
        this.onNativeProgress?.({
          targetId: frame.sessionId,
          stage: progress.stage,
          ...(progress.toolName === undefined ? {} : { toolName: progress.toolName }),
        });
      }
    }
    if (!isMainSession(frame.sessionId, this.openSessionId)) return;
    this.stepRollback(frame);
    const assistant = this.stepTurn(frame);
    if (assistant !== null) this.stepUsage(assistant);
  }

  private stepTasks(frame: SessionFrame): void {
    if (frame.kind !== 'event') return;
    this.tasks.observe(frame.sessionId, frame.type, frame.data);
  }

  private stepRollback(frame: SessionFrame): void {
    if (frame.kind !== 'event' || frame.seq === null) return;
    this.rollback.observe(frame.type, frame.seq, frame.inserted, this.router.readTicket());
  }

  /** 非 assistant 在这一步走完。assistant 把 `data` 交给第 6 步；没有 data 时传 undefined。 */
  private stepTurn(frame: SessionFrame): Record<string, unknown> | undefined | null {
    if (frame.kind === 'status') {
      const outcome = this.router.consumeStatusOutcome(
        frame.status,
        frame.sessionId,
        this.openSessionId,
        frame,
      );
      this.applyTurnEffects(outcome.effects);
      // 只有「主会话、非吞尾、无放手租约歧义」的 idle，且仍然属于发起恢复的那一代，
      // 才能提前结束宽限等待；旧轮尾巴的 idle 绝不置 settledInGrace。
      const waiter = this.sdkIdleWaiter;
      if (
        outcome.settledIdle
        && !outcome.swallowed
        && waiter !== null
        && frame.sessionId === waiter.sessionId
        && this.sdk.generation === waiter.promptGen
      ) {
        this.sdkIdleWaiter = null;
        waiter.wake();
      }
      return null;
    }
    if (frame.kind !== 'event') return null;
    this.router.observeToolReceipt(frame.type, frame.data);
    // 结构化 `voice_report` 是权威结论：仅当前台/自发正文确实写入时记录首 token，
    // 避免旧放手租约的回报污染并发新前台轮的 firstTokenMs。
    const textBefore = this.router.readAssistantText();
    if (
      this.router.observeStructuredReport(frame.type, frame.data)
      && this.router.readAssistantText() !== textBefore
    ) {
      this.router.noteFirstToken(performance.now());
    }
    // 宿主原生终局（`job/settled`）立即交给执行层；同一事件仍是之后 `tool-jobs`
    // 完成通知的候选（S16.1）。
    const settled = this.router.observeHostFact(
      frame.event,
      frame.sessionId,
      this.openSessionId,
      this.sdk.generation,
    );
    if (settled !== null) this.onNativeSettled?.(settled);
    // 宿主原生取消（`job/settled(kill)` / `subagent-settled` 停止通知）：
    // 与终局观察互斥，同步交给执行层即时闭环账本。
    const cancelled = this.router.observeHostCancellation(
      frame.event,
      frame.sessionId,
      this.openSessionId,
      this.sdk.generation,
    );
    if (cancelled !== null) this.onNativeCancelled?.(cancelled);
    // 宿主侧目标证据：`job/registered` / `subagent/catalog` 绑 handoff，
    // `user/message.source` 绑自发播报轮。都只认事件外壳，不认 child 信封。
    // 真实宿主的这几类事件不带 `data.turn`，由轮次机按「当前 SDK 代次 +
    // turn/start 之后、turn/end 之前」的到达窗口归属。
    this.router.observeAnnouncementSource(
      frame.event,
      frame.sessionId,
      this.openSessionId,
      this.sdk.generation,
    );
    if (frame.type !== 'assistant/message') {
      this.applyTurnEffects(this.router.observeTurnBoundary(
        frame.event,
        frame.sessionId,
        this.openSessionId,
        this.onAnnounce !== null,
        this.sdk.generation,
      ));
      return null;
    }
    return frame.data;
  }

  private stepUsage(data: Record<string, unknown> | undefined): void {
    const message = data?.['message'];
    const messageObj = message !== null && typeof message === 'object'
      ? message as Record<string, unknown>
      : undefined;
    const content = messageObj?.['content'];
    if (!Array.isArray(content)) return;

    const parts: string[] = [];
    for (const block of content) {
      if (block === null || typeof block !== 'object') continue;
      const item = block as Record<string, unknown>;
      if (item['type'] === 'text' && typeof item['text'] === 'string') parts.push(item['text']);
    }
    if (parts.length > 0) {
      const text = parts.join('');
      if (!this.router.acceptAssistantText(data, text)) return;
      // 没挂流式桥时退一步记「首条 assistant 消息到达」。
      this.router.noteFirstToken(performance.now());
    }
    const rawUsage = data?.['usage'];
    if (rawUsage !== null && typeof rawUsage === 'object') {
      this.router.recordUsage(rawUsage as TokenUsage);
    }
  }

  private applyTurnEffects(effects: readonly TurnEffect[]): void {
    for (const effect of effects) {
      if (effect.type === 'log') {
        this.log(effect.line);
        continue;
      }
      if (effect.type === 'detached-answer') {
        try {
          this.onDetachedAnswer?.(effect.userText, effect.answer, effect.spoken);
        } catch (error) {
          this.log(`  放手    ✗ 回注失败：${(error as Error).message}`);
        }
        continue;
      }
      // 主证据与同轮全部证据一起交出去：后一条宿主通知不能覆盖前一条。
      this.onAnnounce?.(effect.text, effect.evidence, effect.evidences);
    }
  }

  private acceptLive(msg: LiveMessage): void {
    const outcome = this.live.ingest(msg, this.currentSessionId, this.onLiveSink !== null);
    if (outcome.sinkText !== null) this.onLiveSink?.(outcome.sinkText);
    if (outcome.markFirstToken) this.router.noteFirstToken(performance.now());
    for (const event of outcome.events) this.onLive?.(event);
  }

  private readSession(): string | null {
    try {
      const raw = JSON.parse(readFileSync(this.sessionFile, 'utf8')) as { id?: unknown };
      return typeof raw.id === 'string' && raw.id ? raw.id : null;
    } catch {
      return null;
    }
  }

  /**
   * 指针写入：同目录临时文件 → fsync → 原子 rename。
   *
   * 任何一步失败都清掉临时文件并返回 false，**旧指针逐字节不变**。不能就地
   * truncate：`session.json` 是会话历史还在不在的唯一指针，写坏一次历史就找不回来。
   */
  private writeSessionAtomically(payload: string): boolean {
    const temp = `${this.sessionFile}.${process.pid}.${randomUUID()}.tmp`;
    let fd: number | null = null;
    try {
      fd = openSync(temp, 'w');
      writeSync(fd, payload);
      fsyncSync(fd);
      closeSync(fd);
      fd = null;
      renameSync(temp, this.sessionFile);
      return true;
    } catch (error) {
      if (fd !== null) {
        try { closeSync(fd); } catch { /* 已经关了 */ }
      }
      try { unlinkSync(temp); } catch { /* 没建出来或已经被 rename 走 */ }
      // 存不下来只是下次开新会话，不该让本轮失败
      this.log(`会话 id 保存失败：${(error as Error).message}`);
      return false;
    }
  }

  private saveSession(id: string): boolean {
    return this.writeSessionAtomically(JSON.stringify({ id, at: new Date().toISOString() }));
  }
}
