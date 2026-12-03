/**
 * Cascade 账本桥：`cascade-agent.ts` 的纯搬移模块。
 *
 * 与 Live 的 `BackgroundTaskBus` 同语义，但级联没有总线：这里只做四件事：
 * 1. 每轮交给 dsh 前预生成 task/attempt 身份并拼信封要求；
 * 2. dsh 回复为带宿主证据的异步移交时 `create → start → bindHandoff`；
 * 3. 严格校验 child 回调身份，`recordResult` 原子落盘后才播报；条目天然留在 `ledger.outbox`；
 * 4. 提供播报结算口与显式重试入口。
 */
import { randomUUID } from 'node:crypto';

import type {
  DeliveryAttemptOutcome,
  PersistedAnnouncement,
} from '../announcement-outbox.ts';
import {
  BackgroundTaskRetrier,
  isProgressOnlyAnnouncement,
  parseCanonicalUserTag,
  type BackgroundRetryDispatchInput,
} from '../background-task-bus.ts';
import type {
  BackgroundTaskLedgerV2,
  PersistedHandoffBinding,
  RecordResultV2Outcome,
} from '../background-task-ledger-v2.ts';
import {
  buildBatchIdempotencyKey,
  enqueueWithConflictScope,
  findAwaitingSpeechCandidates,
  findNativeSettledCandidates,
  isAttemptAwaitingSpeech,
  isUniqueChildTargetInLedger,
  recordResultWithConflictScope,
  resolveEvidenceStatus,
  settleNativeCandidateToLedger,
  type AwaitingSpeechCandidate,
} from '../ledger-spontaneous-bridge.ts';
import { attemptRefKey, readAttemptRef, type AttemptRef } from '../task-identity.ts';
import type { TaskResultEnvelope } from '../task-envelope.ts';
import { parseTaskResultEnvelope } from '../task-envelope.ts';
import {
  describeUnboundHostEvent,
  UNBOUND_HOST_EVENT_INBOX_CAPACITY,
  UnboundHostEventInbox,
  type UnboundHostEvent,
} from '../unbound-host-event-inbox.ts';
import type { HostCancelledEvent, HostSettledEvent } from '../session/types.ts';
import type {
  AgentAnnouncer,
  AgentImage,
  AgentProvider,
  AgentReplyView,
  AnnounceMeta,
  BackgroundRetryOutcome,
  TurnContext,
} from '../providers.ts';

/** 本轮交给 dsh 之前预生成的账本身份。 */
export interface CascadeLedgerTurnKey {
  readonly taskId: string;
  readonly attemptId: string;
}

export interface CascadeLedgerBridgeOptions {
  readonly ledger: BackgroundTaskLedgerV2;
  /** 真正的 dsh provider。桥只在它上面装回调，不改变快车道路由。 */
  readonly inner: AgentProvider;
  readonly log?: (line: string) => void;
}

interface DeliveryIdentity {
  readonly announceId?: string;
  readonly sourceRefs?: readonly AttemptRef[];
  readonly taskId?: string;
  readonly attemptId?: string;
}

interface DeliveryItem extends DeliveryIdentity {
  readonly speech: string;
  readonly query?: string;
}

/** S25：`awaitingTurns` 最多记住多少个已发出身份。 */
const AWAITING_TURN_CAPACITY = 64;

function describeError(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

/**
 * Cascade 的账本桥（S17）。
 *
 * 与 Live 的 `BackgroundTaskBus` 同语义，但级联没有总线：这里只做四件事：
 * 1. 每轮交给 dsh 前预生成 task/attempt 身份并拼信封要求；
 * 2. dsh 回复为带宿主证据的异步移交时 `create → start → bindHandoff`；
 * 3. 严格校验 child 回调身份，`recordResult` 原子落盘后才播报；条目天然留在 `ledger.outbox`；
 * 4. 提供播报结算口与显式重试入口。
 *
 * 无账本时装配层不会创建这个对象，级联行为与旧协议完全一致。
 */
export class CascadeLedgerBridge {
  private readonly ledger: BackgroundTaskLedgerV2;
  private readonly inner: AgentProvider;
  private readonly log: (line: string) => void;
  private readonly retrier: BackgroundTaskRetrier;
  private announcer: AgentAnnouncer | null = null;
  private disposed = false;
  private replayingUnbound = false;
  /**
   * R5 G5：已 `start`、但 `dispatchRetry` 还停在 `inner.reply()` 上的重试。
   * `dispose()` 必须把它们立刻收成 `unknown`，不能让账本停在 `running`。
   */
  private readonly inFlightRetries = new Map<string, AttemptRef>();
  /**
   * S25：本轮已经交给 dsh、但 `create/start/bindHandoff` 还没落盘的身份。
   * child 的宿主事件可能比 `reply()` 的 Promise 先到；身份仍在这里登记时，
   * 事件先进 {@link unboundInbox}，落账成功后按到达顺序重放一次。
   */
  private readonly awaitingTurns = new Map<string, {
    readonly ref: AttemptRef;
    readonly startedSeq: number;
  }>();
  /** 单调因果序号：早于剩余最早在途轮次之前入箱的无身份宿主事件绝不属于后续轮次。 */
  private unboundSeq = 0;
  /** 记录在箱的无身份目标事件（settled/cancelled/无信封公告）入箱序号，用于跨并发轮次因果隔离。 */
  private readonly stagedTargetSeq = new Map<string, {
    readonly kind?: 'job' | 'continuable_subagent';
    readonly targetId: string;
    readonly seq: number;
  }>();
  /**
   * S25：早于 `bindHandoff` 落盘到达的 `settled` / `cancelled` / `announcement`
   * 统一收件箱（有界 64，首份胜出）。仅在 `awaitingTurns` 非空时接收，
   * 落盘成功后按到达顺序重放；绑定失败或空闲时丢弃并只记身份。
   */
  private readonly unboundInbox = new UnboundHostEventInbox({
    capacity: UNBOUND_HOST_EVENT_INBOX_CAPACITY,
    onEvict: (event) => {
      this.forgetStagedTargetSeq(event);
      this.log(`  后台    未绑定宿主事件容量淘汰 ${describeUnboundHostEvent(event)}，仅审计`);
    },
    onDrop: (event, reason) => {
      this.forgetStagedTargetSeq(event);
      this.log(`  后台    丢弃未绑定宿主事件 ${describeUnboundHostEvent(event)}（${reason}），仅审计`);
    },
    onDuplicate: (event) => {
      this.log(`  后台    未绑定宿主事件重复 ${describeUnboundHostEvent(event)}，保留首份`);
    },
  });

  constructor(options: CascadeLedgerBridgeOptions) {
    this.ledger = options.ledger;
    this.inner = options.inner;
    this.log = options.log ?? (() => {});
    // 宿主回调先进入严格归属校验；`setAnnouncer` 只切“通过之后往哪儿说”。
    this.inner.setAnnouncer?.((speech, emotion, meta) => {
      this.onAnnouncement(speech, emotion, meta);
    });
    // S16.2：原生 settled 立即落执行账；自发轮正文随后按 Phase B 入 Outbox。
    this.inner.setNativeSettledHandler?.((event) => {
      this.onNativeSettled(event);
    });
    // S3b：宿主侧取消/中止同样即时闭环账本，不再等自发轮正文或冷启动恢复。
    this.inner.setNativeCancelledHandler?.((event) => {
      this.onNativeCancelled(event);
    });
    this.retrier = new BackgroundTaskRetrier({
      ledger: this.ledger,
      inner: this.inner,
      log: this.log,
      isDisposed: () => this.disposed,
      dispatch: (input) => this.dispatchRetry(input),
    });
  }

  /** 显式重试（S18）。恢复/超时/断线等自动路径不得调用。 */
  retry(taskId: string, reason?: string): Promise<BackgroundRetryOutcome> {
    return this.retrier.retry(taskId, reason);
  }

  setAnnouncer(cb: AgentAnnouncer | null): void {
    this.announcer = this.disposed ? null : cb;
  }

  beginTurn(): CascadeLedgerTurnKey {
    const taskId = `task-${randomUUID()}`;
    const attemptId = `attempt-${randomUUID()}`;
    const ref: AttemptRef = { taskId, attemptId };
    // S25.1：key 一发出就登记，这样早到的回调有地方落，而不是被当成未知任务丢掉。
    if (!this.disposed) this.trackAwaiting(ref);
    return ref;
  }

  /**
   * 把与 Live 首次派发同口径的多行信封并入注记。信封只用于路由，
   * 不能进入播报正文；没有既有注记时只返回要求块。
   */
  noteFor(turn: CascadeLedgerTurnKey, note: string | undefined): string {
    const instruction = [
      '完成后必须向主会话回报，并原样保留下面这个多行信封（字段名与顺序不要变，身份不要留空）：',
      '【TASK_RESULT】',
      `taskId=${turn.taskId}`,
      `attemptId=${turn.attemptId}`,
      'childId=<本次 child 的 id>',
      'body=<完整结果，可跨多行>',
      '信封只用于路由，不是给用户念的正文。',
    ].join('\n');
    return note === undefined || note.trim() === '' ? instruction : `${note}\n\n${instruction}`;
  }

  /**
   * dsh 回复返回后（成功或失败）按宿主证据决定是否落账。同步回复不写账；
   * 失败也不写账 —— 只有“确实异步移交且带目标”才 create/start/bind。
   */
  settleAsync(
    turn: CascadeLedgerTurnKey,
    reply: Promise<AgentReplyView>,
    query: string,
  ): void {
    void reply.then(
      (value) => {
        if (!this.disposed) this.persistAsyncHandoff(turn, value, query);
      },
      () => {
        // dsh 本轮失败不是异步移交：不写账；若已有早到回调，随记录一起丢弃。
        this.dropAwaiting(turn, 'dsh 本轮失败');
      },
    );
  }

  shouldSkipAnnounce(item: DeliveryIdentity): boolean {
    if (this.disposed) return true;
    // 有独立 announceId 时只查这一条：同一 sourceRefs 下的其他播报互不干扰。
    const announceId = item.announceId;
    if (announceId !== undefined && announceId !== '') {
      try {
        const announcement = this.ledger.outbox.get(announceId);
        return announcement !== undefined && announcement.status !== 'pending';
      } catch {
        return false;
      }
    }
    // 无 announceId 的旧条目只能按执行身份回落；全部结算过才认为不必再说。
    let all: readonly PersistedAnnouncement[];
    try {
      all = this.ledger.outbox.listAll();
    } catch {
      return false;
    }
    const taskId = item.taskId;
    if (taskId === undefined || taskId === '') return false;
    const attemptId = item.attemptId;
    const matched = all.filter((announcement) =>
      announcement.sourceRefs.some((ref) =>
        ref.taskId === taskId
        && (attemptId === undefined || attemptId === '' || ref.attemptId === attemptId)));
    return matched.length > 0 && matched.every((announcement) => announcement.status !== 'pending');
  }

  onFallbackAnnounceSpoken(item: DeliveryItem, interrupted: boolean): void {
    this.onAnnounceOutcome(
      item,
      interrupted
        ? { kind: 'interrupted', progress: 'early' }
        : { kind: 'spoken' },
    );
  }

  onAnnounceDropped(item: DeliveryItem): void {
    this.onAnnounceOutcome(item, { kind: 'dismissed', reason: 'dropped' });
  }

  onAnnounceOutcome(
    item: DeliveryIdentity,
    outcome: DeliveryAttemptOutcome,
  ): PersistedAnnouncement | undefined {
    if (this.disposed) return undefined;
    const announceId = item.announceId;
    if (announceId === undefined || announceId === '') return undefined;
    try {
      return this.ledger.outbox.recordAttempt(announceId, outcome);
    } catch (error) {
      this.log(`  后台    播报结算失败 ${announceId}：${describeError(error)}`);
      return undefined;
    }
  }

  onAnnounceFailed(item: DeliveryItem, error: unknown): void {
    const key = item.announceId ?? item.taskId;
    this.log(`  后台    播报失败 ${key ?? ''}：${describeError(error)}（保持待播）`);
  }

  /**
   * S15.3 / S17.5：dispose 不是取消。只断开回调与播报出口，不写结果、
   * 不调用宿主取消；但 R5 G5 要求把已 `start` 的在途重试立即收成 `unknown`，
   * 绝不能让账本停在 `running`。
   */
  dispose(): void {
    if (this.disposed) return;
    this.disposed = true;
    this.announcer = null;
    this.inner.setAnnouncer?.(null);
    this.inner.setNativeSettledHandler?.(null);
    this.inner.setNativeCancelledHandler?.(null);
    for (const ref of this.inFlightRetries.values()) {
      this.markUnknownQuiet(ref, 'disposed_during_retry');
    }
    this.inFlightRetries.clear();
    // S25.3：释放时清空收件箱；丢弃日志只记身份与原因，绝不包含回调正文。
    this.unboundInbox.clear('释放');
    this.awaitingTurns.clear();
    this.stagedTargetSeq.clear();
  }

  /**
   * S16.2：宿主原生终局事件到达时立即 `recordResult(..., { enqueue: false })`。
   *
   * 只认本进程代次、未重试、活动且已确认委派的唯一 running attempt；命中
   * 0 条或 ≥2 条只审计。取消待决（deferred）不登记待播。
   */
  private onNativeSettled(event: HostSettledEvent): void {
    if (this.disposed) return;
    const targetId = typeof event.targetId === 'string' ? event.targetId.trim() : '';
    if (targetId === '') return;
    const outcome = settleNativeCandidateToLedger(this.ledger, event);
    if (outcome.kind === 'no_match') {
      if (outcome.matchCount === 0 && !this.replayingUnbound && this.awaitingTurns.size > 0) {
        const staged: UnboundHostEvent = { type: 'settled', event };
        if (this.unboundInbox.stage(staged)) {
          this.rememberStagedTargetSeq(staged);
          this.log(
            `  后台    原生结算早于 handoff 到达，暂存 ${targetId}（${event.kind}）`,
          );
        }
        return;
      }
      this.log(
        `  后台    原生结算目标 ${targetId}（${event.kind}）对应 ${outcome.matchCount} 条执行，仅审计`,
      );
      return;
    }
    if (outcome.kind === 'ledger_error') {
      if (outcome.taskId !== undefined && outcome.attemptId !== undefined) {
        this.log(
          `  后台    原生结算账本写入失败 ${outcome.taskId}:${outcome.attemptId}：${describeError(outcome.error)}`,
        );
      } else {
        this.log(`  后台    原生结算读取账本失败：${describeError(outcome.error)}`);
      }
      return;
    }
    if (outcome.kind === 'deferred') {
      this.log(
        `  后台    原生结算暂存 ${outcome.taskId}:${outcome.attemptId}（取消待决，不登记待播）`,
      );
      return;
    }
    if (outcome.kind === 'rejected_not_unique') {
      this.log(
        `  后台    原生结算目标 ${targetId}（${event.kind}）不满足账本唯一性，仅审计`,
      );
      return;
    }
    this.log(
      `  后台    原生结算 ${outcome.task.taskId}:${outcome.attemptId} → ${event.status}（等待自发轮正文播报）`,
    );
  }

  /**
   * S3b：宿主原生取消/中止事件到达时即时闭环账本。
   *
   * 只认「唯一命中」的运行中 handoff，且必须通过 child/target 账本唯一性校验；
   * 命中 0 条、≥2 条或校验失败都只审计，绝不猜测归属、不抛错。
   */
  private onNativeCancelled(event: HostCancelledEvent): void {
    if (this.disposed) return;
    const targetId = typeof event.targetId === 'string' ? event.targetId.trim() : '';
    if (targetId === '') return;
    let candidates: ReturnType<typeof findNativeSettledCandidates> = [];
    try {
      candidates = findNativeSettledCandidates(this.ledger, { targetId, kind: event.kind });
    } catch (error) {
      this.log(
        `  后台    原生取消读取账本失败 ${targetId}（${event.kind}）：${describeError(error)}`,
      );
      return;
    }
    if (candidates.length !== 1) {
      if (candidates.length === 0 && !this.replayingUnbound && this.awaitingTurns.size > 0) {
        const staged: UnboundHostEvent = { type: 'cancelled', event };
        if (this.unboundInbox.stage(staged)) {
          this.rememberStagedTargetSeq(staged);
          this.log(
            `  后台    原生取消早于 handoff 到达，暂存 ${targetId}（${event.kind}）`,
          );
        }
        return;
      }
      this.log(
        `  后台    原生取消目标 ${targetId}（${event.kind}）对应 ${candidates.length} 条执行，仅审计`,
      );
      return;
    }
    const candidate = candidates[0];
    if (candidate === undefined) return;
    const taskId = candidate.task.taskId;
    const attemptId = candidate.attemptId;
    const attempt = candidate.task.attempts.find((entry) => entry.attemptId === attemptId);
    if (attempt === undefined) {
      this.log(`  后台    原生取消未找到执行 ${taskId}:${attemptId}，仅审计`);
      return;
    }
    try {
      if (!isUniqueChildTargetInLedger(this.ledger, attempt)) {
        this.log(
          `  后台    原生取消目标 ${targetId}（${event.kind}）不满足账本唯一性，仅审计`,
        );
        return;
      }
    } catch (error) {
      this.log(
        `  后台    原生取消唯一性校验失败 ${taskId}:${attemptId}：${describeError(error)}`,
      );
      return;
    }
    const reason = typeof event.reason === 'string' && event.reason.trim() !== ''
      ? event.reason.trim()
      : 'host_cancelled';
    try {
      if (!this.ledger.requestCancel(taskId, attemptId, reason)) {
        this.log(`  后台    原生取消被账本拒绝 ${taskId}:${attemptId}（${reason}），仅审计`);
        return;
      }
    } catch (error) {
      this.log(
        `  后台    原生取消请求落账失败 ${taskId}:${attemptId}：${describeError(error)}`,
      );
      return;
    }
    try {
      this.ledger.confirmCancelled(taskId, attemptId, reason);
    } catch (error) {
      this.log(
        `  后台    原生取消确认落账失败 ${taskId}:${attemptId}：${describeError(error)}`,
      );
      this.markUnknownQuiet({ taskId, attemptId }, 'cancel_confirm_failed');
      return;
    }
    this.log(`  后台    原生取消 ${taskId}:${attemptId} → cancelled（${reason}）`);
  }

  private persistAsyncHandoff(
    turn: CascadeLedgerTurnKey,
    reply: AgentReplyView,
    query: string,
  ): void {
    const ref: AttemptRef = turn;
    const handoff = this.asyncEvidence(reply);
    if (handoff === null) {
      // 回复不是异步移交（或宿主证据不完整）：等待记录与可能已暂存的早到事件一起丢弃。
      this.dropAwaiting(ref, '回复不是异步移交', partialTargetHint(reply));
      return;
    }
    try {
      this.ledger.create({
        taskId: turn.taskId,
        attemptId: turn.attemptId,
        query,
        source: 'early_rule',
        silent: false,
      });
    } catch (error) {
      this.log(`  后台    异步移交落账失败 ${turn.taskId}:${turn.attemptId}：${describeError(error)}`);
      this.dropAwaiting(ref, 'create 失败', handoff);
      return;
    }
    try {
      this.ledger.start(turn.taskId, turn.attemptId);
    } catch (error) {
      this.log(`  后台    异步移交 start 失败 ${turn.taskId}:${turn.attemptId}：${describeError(error)}`);
      this.markUnknownQuiet(ref, 'async_start_failed');
      this.dropAwaiting(ref, 'start 失败', handoff);
      return;
    }
    try {
      this.ledger.bindHandoff(turn.taskId, turn.attemptId, handoff);
    } catch (error) {
      this.log(`  后台    异步移交 handoff 落盘失败 ${turn.taskId}:${turn.attemptId}：${describeError(error)}`);
      this.markUnknownQuiet(ref, 'async_handoff_failed');
      this.dropAwaiting(ref, 'bindHandoff 失败', handoff);
      return;
    }
    // handoff 已完整落盘：按绑定排空早到事件，再按到达顺序交正常入口重放。
    this.releaseAwaiting(ref, handoff, 'handoff 已落盘');
  }

  /** S25.1：登记已发出身份；容量 64，超出淘汰最早一条并只审身份。 */
  private trackAwaiting(ref: AttemptRef): void {
    const key = attemptRefKey(ref);
    if (this.awaitingTurns.has(key)) return;
    while (this.awaitingTurns.size >= AWAITING_TURN_CAPACITY) {
      const oldestKey = this.awaitingTurns.keys().next().value;
      if (oldestKey === undefined) break;
      const evicted = this.awaitingTurns.get(oldestKey);
      this.awaitingTurns.delete(oldestKey);
      if (evicted === undefined) continue;
      this.log(
        `  后台    等待 handoff 回调容量淘汰 ${evicted.ref.taskId}:${evicted.ref.attemptId}，仅审计`,
      );
      this.unboundInbox.dropFor(
        { taskId: evicted.ref.taskId, attemptId: evicted.ref.attemptId },
        '容量淘汰',
      );
    }
    this.unboundSeq += 1;
    this.awaitingTurns.set(key, { ref, startedSeq: this.unboundSeq });
  }

  /**
   * S25.1 / S25.2：绑定已落盘，按绑定从收件箱排空匹配条目，再按到达顺序重放。
   *
   * 取消先于结算/播报到达时，取消先闭环，后续事件因已终态被正常入口拒绝。
   * 最后一个在途身份释放后整箱清空，同步轮次留下的无关事件绝不误结后续任务。
   */
  private releaseAwaiting(
    ref: AttemptRef,
    handoff: PersistedHandoffBinding,
    reason: string,
  ): void {
    const key = attemptRefKey(ref);
    const awaiting = this.awaitingTurns.get(key);
    this.awaitingTurns.delete(key);
    const startedSeq = awaiting?.startedSeq ?? 0;
    const drained = this.unboundInbox.drainFor({
      taskId: ref.taskId,
      attemptId: ref.attemptId,
      kind: handoff.kind,
      targetId: handoff.asyncTargetId,
    });
    const eligible: UnboundHostEvent[] = [];
    const deferredBack: Array<{ readonly event: UnboundHostEvent; readonly seq: number }> = [];
    for (const item of drained) {
      const targetSeqKey = stagedTargetSeqKey(item);
      if (targetSeqKey === undefined) {
        eligible.push(item);
        continue;
      }
      const recorded = this.stagedTargetSeq.get(targetSeqKey);
      this.stagedTargetSeq.delete(targetSeqKey);
      if (recorded !== undefined && startedSeq > 0 && recorded.seq < startedSeq) {
        if (this.awaitingTurns.size > 0) {
          deferredBack.push({ event: item, seq: recorded.seq });
        }
        continue;
      }
      eligible.push(item);
    }
    for (const item of deferredBack) {
      if (this.unboundInbox.stage(item.event)) {
        this.rememberStagedTargetSeq(item.event, item.seq);
      }
    }
    if (this.awaitingTurns.size === 0) {
      this.unboundInbox.clear();
      this.stagedTargetSeq.clear();
    } else {
      this.pruneStaleTargetEvents('剩余轮次之前残留');
    }
    if (eligible.length > 0) {
      this.log(
        `  后台    重放未绑定宿主事件 ${ref.taskId}:${ref.attemptId}（${reason}），共 ${eligible.length} 条`,
      );
    }
    // 早到的无信封公告可能先于原生结算到达：先重放 settled/cancelled（保持它们
    // 之间的原始到达顺序），再重放 announcement，避免公告排在结算之前被丢弃正文。
    const replayed: readonly UnboundHostEvent[] = [
      ...eligible.filter((item) => item.type !== 'announcement'),
      ...eligible.filter((item) => item.type === 'announcement'),
    ];
    const previous = this.replayingUnbound;
    this.replayingUnbound = true;
    try {
      for (const item of replayed) {
        if (this.disposed) break;
        if (item.type === 'settled') {
          this.onNativeSettled(item.event);
        } else if (item.type === 'cancelled') {
          this.onNativeCancelled(item.event);
        } else {
          this.onAnnouncement(item.rawText, item.emotion, item.meta);
        }
      }
    } finally {
      this.replayingUnbound = previous;
    }
  }

  /** 绑定失败/同步返回：删除等待记录并丢弃该尝试（及已明确目标/早于剩余轮次）的早到事件。 */
  private dropAwaiting(
    ref: AttemptRef,
    reason: string,
    hint?: { readonly kind?: 'job' | 'continuable_subagent'; readonly asyncTargetId?: string },
  ): void {
    this.awaitingTurns.delete(attemptRefKey(ref));
    const targetId = hint?.asyncTargetId?.trim() ?? '';
    if (targetId !== '' && hint?.kind !== undefined) {
      this.unboundInbox.dropFor(
        { taskId: ref.taskId, attemptId: ref.attemptId, kind: hint.kind, targetId },
        reason,
      );
    } else if (targetId !== '') {
      this.unboundInbox.dropFor(
        { taskId: ref.taskId, attemptId: ref.attemptId, kind: 'job', targetId },
        reason,
      );
      this.unboundInbox.dropFor(
        { kind: 'continuable_subagent', targetId },
        reason,
      );
    } else {
      this.unboundInbox.dropFor({ taskId: ref.taskId, attemptId: ref.attemptId }, reason);
    }
    if (this.awaitingTurns.size === 0) {
      this.unboundInbox.clear();
      this.stagedTargetSeq.clear();
    } else {
      this.pruneStaleTargetEvents(reason);
    }
  }

  private rememberStagedTargetSeq(event: UnboundHostEvent, existingSeq?: number): void {
    const key = stagedTargetSeqKey(event);
    if (key === undefined) return;
    const seq = existingSeq ?? (this.unboundSeq += 1);
    if (event.type === 'settled' || event.type === 'cancelled') {
      this.stagedTargetSeq.set(key, {
        kind: event.event.kind,
        targetId: event.event.targetId.trim(),
        seq,
      });
      return;
    }
    const targetId = (event.targetId ?? '').trim();
    if (targetId !== '') {
      this.stagedTargetSeq.set(key, { targetId, seq });
    }
  }

  private forgetStagedTargetSeq(event: UnboundHostEvent): void {
    const key = stagedTargetSeqKey(event);
    if (key !== undefined) this.stagedTargetSeq.delete(key);
  }

  /** 淘汰早于当前所有剩余在途轮次起始时刻入箱的无身份目标事件，防复用 target 时误重放。 */
  private pruneStaleTargetEvents(reason: string): void {
    if (this.stagedTargetSeq.size === 0 || this.awaitingTurns.size === 0) return;
    let minStartedSeq = Number.POSITIVE_INFINITY;
    for (const entry of this.awaitingTurns.values()) {
      if (entry.startedSeq < minStartedSeq) minStartedSeq = entry.startedSeq;
    }
    const stale: Array<{ readonly kind?: 'job' | 'continuable_subagent'; readonly targetId: string }> = [];
    for (const [key, entry] of this.stagedTargetSeq) {
      if (entry.seq < minStartedSeq) {
        this.stagedTargetSeq.delete(key);
        stale.push(entry.kind === undefined
          ? { targetId: entry.targetId }
          : { kind: entry.kind, targetId: entry.targetId });
      }
    }
    for (const item of stale) {
      this.unboundInbox.dropFor(
        item.kind === undefined
          ? { targetId: item.targetId }
          : { kind: item.kind, targetId: item.targetId },
        reason,
      );
    }
  }

  /** 异步移交的宿主证据：缺 target/kind（continuable 还缺 child）一律不绑定。 */
  private asyncEvidence(reply: AgentReplyView): PersistedHandoffBinding | null {
    if (reply.asyncDispatched !== true) return null;
    const target = (reply.asyncTargetId ?? '').trim();
    if (target === '') return null;
    const kind = reply.asyncKind;
    if (kind !== 'job' && kind !== 'continuable_subagent') return null;
    const childId = (reply.asyncChildId ?? '').trim();
    if (kind === 'continuable_subagent' && childId === '') return null;
    const parentSessionId = (reply.asyncParentSessionId ?? '').trim();
    const dshSessionId = this.inner.sessionId ?? '';
    return {
      kind,
      asyncTargetId: target,
      delegated: true,
      ...(kind === 'continuable_subagent' ? { childId } : {}),
      ...(parentSessionId === '' ? {} : { parentSessionId }),
      ...(dshSessionId === '' ? {} : { dshSessionId }),
    };
  }

  private onAnnouncement(speech: string, emotion?: string, meta?: AnnounceMeta): void {
    if (this.disposed) return;
    if (typeof speech !== 'string' || speech.trim() === '') return;
    // S7.2：活跃 child 的中间进度不得提前结清 attempt；只有终局证据才落账。
    if (isProgressOnlyAnnouncement(meta)) {
      this.log('  后台    中间进度回调不结算任何账本尝试，仅审计');
      return;
    }

    const envelope = parseTaskResultEnvelope(speech);
    if (envelope === null
      && speech.replace(/^\uFEFF/, '').trimStart().startsWith('【TASK_RESULT】')) {
      this.log('  后台    任务结果信封不合法，丢弃');
      return;
    }
    let body = speech;
    let callbackMeta = meta;
    if (envelope !== null) {
      if (!this.envelopeMetaMatches(meta, envelope)) {
        this.log(
          `  后台    回调身份与信封冲突 ${envelope.taskId}:${envelope.attemptId}，仅审计`,
        );
        return;
      }
      body = envelope.body;
      callbackMeta = {
        ...(meta ?? {}),
        taskId: envelope.taskId,
        attemptId: envelope.attemptId,
        childId: envelope.childId,
      };
    }

    const identity = readAttemptRef({
      taskId: callbackMeta?.taskId,
      attemptId: callbackMeta?.attemptId,
    });
    if (identity === null) {
      if (envelope === null && this.trySettleNativeEvidenceAnnouncement(body, emotion, callbackMeta)) {
        return;
      }
      if (envelope === null && !this.replayingUnbound && this.awaitingTurns.size > 0) {
        const singleTarget = singleTerminalTargetOf(callbackMeta);
        if (singleTarget !== undefined) {
          const staged: UnboundHostEvent = {
            type: 'announcement',
            targetId: singleTarget,
            rawText: body,
            ...(emotion === undefined ? {} : { emotion }),
            ...(callbackMeta === undefined ? {} : { meta: callbackMeta }),
          };
          if (this.unboundInbox.stage(staged)) {
            this.rememberStagedTargetSeq(staged);
            this.log(`  后台    无信封回调早于 handoff 到达，暂存 ${describeUnboundHostEvent(staged)}`);
          }
          return;
        }
      }
      this.log('  后台    回调缺少完整 task/attempt 身份，仅审计（不按 target 猜测）');
      return;
    }
    const { taskId, attemptId } = identity;
    const task = (() => {
      try {
        return this.ledger.get(taskId);
      } catch {
        return undefined;
      }
    })();
    const attempt = task?.attempts.find((entry) => entry.attemptId === attemptId);
    // S25.2：身份已发出但账本还没有这个 task/attempt（或还没有 handoff）时，
    // 事件先进统一收件箱；这里绝不写账本、Outbox 或播报出口。
    const awaiting = this.awaitingTurns.get(attemptRefKey(identity));
    // 重试会从旧 attempt 复制 binding，但 `delegated` 不会复制；那份副本还不是
    // 本次执行已确认的 handoff，所以同样先进箱，等 bindHandoff 成功后再重放。
    if (awaiting !== undefined
      && (task === undefined || attempt === undefined
        || attempt.binding === undefined || attempt.binding.delegated !== true)) {
      const staged: UnboundHostEvent = {
        type: 'announcement',
        taskId,
        attemptId,
        ...(callbackMeta?.targetId === undefined ? {} : { targetId: callbackMeta.targetId }),
        rawText: body,
        ...(emotion === undefined ? {} : { emotion }),
        ...(callbackMeta === undefined ? {} : { meta: callbackMeta }),
      };
      this.unboundInbox.stage(staged);
      this.log(`  后台    回调先于 handoff 到达，暂存 ${taskId}:${attemptId}`);
      return;
    }
    if (task === undefined) {
      this.log(`  后台    回调指向未知任务 ${taskId}，仅审计`);
      return;
    }
    if (attempt === undefined) {
      this.log(`  后台    回调指向未知尝试 ${taskId}:${attemptId}，仅审计`);
      return;
    }
    if (task.activeAttemptId !== attemptId) {
      this.log(`  后台    回调属于旧尝试 ${taskId}:${attemptId}，仅审计`);
      return;
    }
    if (attempt.supersededBy !== undefined) {
      this.log(`  后台    回调属于已取代尝试 ${taskId}:${attemptId}，仅审计`);
      return;
    }
    const awaitingNative = (attempt.state === 'completed' || attempt.state === 'failed')
      && isAttemptAwaitingSpeech(this.ledger, { taskId, attemptId }, { includeSilent: true });
    if (attempt.state !== 'running'
      && attempt.state !== 'unknown'
      && !awaitingNative) {
      this.log(`  后台    回调尝试状态 ${attempt.state} 不接受结果，仅审计`);
      return;
    }
    const binding = attempt.binding;
    if (binding === undefined || binding.asyncTargetId === '') {
      this.log(`  后台    回调缺少持久 handoff ${taskId}:${attemptId}，仅审计`);
      return;
    }
    if (binding.delegated !== true) {
      this.log(`  后台    回调 handoff 尚未确认 ${taskId}:${attemptId}，仅审计`);
      return;
    }
    const callbackTarget = (callbackMeta?.targetId ?? '').trim();
    if (callbackTarget !== binding.asyncTargetId) {
      this.log(`  后台    回调 target 不匹配 ${taskId}:${attemptId}，仅审计`);
      return;
    }
    if (binding.kind === 'continuable_subagent') {
      const callbackChild = (callbackMeta?.childId ?? '').trim();
      if (binding.childId === undefined || binding.childId === ''
        || callbackChild !== binding.childId) {
        this.log(`  后台    回调 child 不匹配 ${taskId}:${attemptId}，仅审计`);
        return;
      }
    }
    const parsed = parseCanonicalUserTag(body);
    const summary = parsed.body;
    if (summary.trim() === '') return;
    const noticeId = callbackMeta?.noticeId?.trim();
    if (awaitingNative) {
      // 原生 settled 已落执行账，这里只做一次 Outbox 入队；重复回调因账本里
      // 已有该 sourceRef 而被拒绝，绝不二次播报。
      if (task.silent) {
        this.log(`  后台    原生结算正文属于静默任务 ${taskId}:${attemptId}，不播报`);
        return;
      }
      let announcement: PersistedAnnouncement;
      try {
        announcement = enqueueWithConflictScope(this.ledger.outbox, {
          sourceRefs: [{ taskId, attemptId }],
          payload: {
            speech: summary,
            summary,
            ...(emotion === undefined ? {} : { emotion }),
            ...(task.query === '' ? {} : { query: task.query }),
          },
          ...(noticeId === undefined || noticeId === ''
            ? {}
            : { idempotencyKey: noticeId }),
        });
      } catch (error) {
        this.log(
          `  后台    原生结算播报入队失败 ${taskId}:${attemptId}：${describeError(error)}`,
        );
        return;
      }
      this.emitAnnouncement(summary, emotion, taskId, attemptId, announcement);
      return;
    }
    const status = resolveEvidenceStatus(callbackMeta, callbackTarget);
    let recorded: RecordResultV2Outcome;
    try {
      recorded = recordResultWithConflictScope(
        this.ledger,
        taskId,
        attemptId,
        {
          attemptId,
          status,
          summary,
          speech: summary,
          ...(emotion === undefined ? {} : { emotion }),
          ...(parsed.canonicalUser === undefined ? {} : { canonicalUser: parsed.canonicalUser }),
          query: task.query,
        },
        noticeId !== undefined && noticeId !== '' ? { idempotencyKey: noticeId } : undefined,
      );
    } catch (error) {
      this.log(`  后台    账本回调结算被拒 ${taskId}:${attemptId}：${describeError(error)}`);
      return;
    }
    if (recorded.outcome === 'deferred') {
      this.log(`  后台    回调结果暂存 ${taskId}:${attemptId}（取消待决，不播报）`);
      return;
    }
    if (task.silent) return;
    const announcement = recorded.announcement;
    if (announcement === undefined) {
      this.log(`  后台    结果已落账但未生成待播条目 ${taskId}:${attemptId}，仅审计`);
      return;
    }
    this.emitAnnouncement(summary, emotion, taskId, attemptId, announcement);
  }

  /**
   * S16.3：无信封但带明确宿主终局证据（单条或 N:1 合批）且全部命中账本待播候选时，
   * 合并入队一次 Outbox，绝不触碰任何仍在 running 的任务。
   */
  private trySettleNativeEvidenceAnnouncement(
    body: string,
    emotion: string | undefined,
    meta: AnnounceMeta | undefined,
  ): boolean {
    const evidences = (meta?.evidences ?? []).filter((entry) =>
      entry.isProgress !== true && (entry.targetId ?? '').trim() !== '');
    const targets: string[] = [];
    const noticeByTarget = new Map<string, string>();
    for (const evidence of evidences) {
      const targetId = evidence.targetId.trim();
      if (!targets.includes(targetId)) targets.push(targetId);
      const evNotice = typeof evidence.noticeId === 'string' ? evidence.noticeId.trim() : '';
      if (evNotice !== '' && !noticeByTarget.has(targetId)) noticeByTarget.set(targetId, evNotice);
    }
    if (targets.length === 0) {
      const topTarget = (meta?.targetId ?? '').trim();
      if (topTarget === '') return false;
      targets.push(topTarget);
      const topNotice = typeof meta?.noticeId === 'string' ? meta.noticeId.trim() : '';
      if (topNotice !== '') noticeByTarget.set(topTarget, topNotice);
    }
    const summary = parseCanonicalUserTag(body).body;
    if (summary.trim() === '') return false;
    let allTasks: ReturnType<BackgroundTaskLedgerV2['list']>;
    try {
      allTasks = this.ledger.list();
    } catch {
      return false;
    }
    const matched: AwaitingSpeechCandidate[] = [];
    const seenTasks = new Set<string>();
    for (const targetId of targets) {
      // 同目标若仍有 running 尝试，属于归属歧义，绝不猜测。
      const hasRunning = allTasks.some((task) => {
        const active = task.attempts.find((entry) => entry.attemptId === task.activeAttemptId);
        return active !== undefined
          && active.processEpoch === this.ledger.processEpoch
          && active.state === 'running'
          && active.binding?.asyncTargetId === targetId;
      });
      if (hasRunning) return false;
      // 优先查非静默候选：已终态的静默任务不入 Outbox，不能污染同目标复用时的唯一性；
      // 仅当该目标无非静默候选时，才允许跳过纯静默 Phase A 兄弟。
      const candidates = findAwaitingSpeechCandidates(this.ledger, { targetId });
      if (candidates.length === 0) {
        const silentOnly = findAwaitingSpeechCandidates(this.ledger, {
          targetId,
          includeSilent: true,
        });
        if (silentOnly.length > 0) continue;
        return false;
      }
      if (candidates.length !== 1) return false;
      const only = candidates[0];
      if (only === undefined || seenTasks.has(only.taskId)) return false;
      seenTasks.add(only.taskId);
      matched.push(only);
    }
    const nonSilent = matched.filter((item) => !item.silent);
    if (nonSilent.length === 0) return true;
    const sourceRefs: AttemptRef[] = nonSilent.map((item) => ({
      taskId: item.taskId,
      attemptId: item.attemptId,
    }));
    const noticeIds: string[] = [];
    let allHaveNotice = true;
    for (const item of nonSilent) {
      const id = noticeByTarget.get(item.targetId)
        ?? (nonSilent.length === 1 ? (meta?.noticeId ?? '').trim() : '');
      if (id === '') allHaveNotice = false;
      else noticeIds.push(id);
    }
    const idempotencyKey = buildBatchIdempotencyKey(noticeIds, allHaveNotice);
    const queries = [...new Set(nonSilent.map((item) => item.query.trim()).filter((q) => q !== ''))];
    const combinedQuery = queries.join('；');
    let announcement: PersistedAnnouncement;
    try {
      announcement = enqueueWithConflictScope(this.ledger.outbox, {
        sourceRefs,
        payload: {
          speech: summary,
          summary,
          ...(emotion === undefined ? {} : { emotion }),
          ...(combinedQuery === '' ? {} : { query: combinedQuery }),
        },
        ...(idempotencyKey === undefined ? {} : { idempotencyKey }),
      });
    } catch (error) {
      this.log(`  后台    原生结算合批播报入队失败：${describeError(error)}`);
      return true;
    }
    const primary = nonSilent[0];
    if (primary !== undefined) {
      this.emitAnnouncement(summary, emotion, primary.taskId, primary.attemptId, announcement);
    }
    return true;
  }

  /** 信封自报身份只能与宿主元信息互补，不能覆盖已有且不同的值。 */
  private envelopeMetaMatches(
    meta: AnnounceMeta | undefined,
    envelope: TaskResultEnvelope,
  ): boolean {
    if (meta === undefined) return true;
    if (meta.taskId !== undefined && meta.taskId !== '' && meta.taskId !== envelope.taskId) {
      return false;
    }
    if (meta.attemptId !== undefined && meta.attemptId !== '' && meta.attemptId !== envelope.attemptId) {
      return false;
    }
    if (meta.childId !== undefined && meta.childId !== '' && meta.childId !== envelope.childId) {
      return false;
    }
    return true;
  }

  /**
   * 结算后的唯一出口。`recordResult` 已经把条目原子写进 `ledger.outbox` 为
   * `pending`；这里只负责把它交给在线播报口，异常不能反向取消已落盘的条目。
   */
  private emitAnnouncement(
    speech: string,
    emotion: string | undefined,
    taskId: string,
    attemptId: string,
    announcement: PersistedAnnouncement,
  ): void {
    const announcer = this.announcer;
    if (announcer === null) {
      this.log(
        `  后台    结果已落账并待播 ${taskId}:${attemptId}（announceId=${announcement.announceId}），暂无播报出口`,
      );
      return;
    }
    try {
      announcer(speech, emotion, {
        taskId,
        attemptId,
        announceId: announcement.announceId,
        sourceRefs: announcement.sourceRefs,
      });
    } catch (error) {
      this.log(
        `  后台    播报出口异常 ${announcement.announceId}：${describeError(error)}（条目保持 pending）`,
      );
    }
  }

  /** 重试的新执行分支：原 query + 新 attempt 信封直接交给 dsh，回报走 S17。 */
  private async dispatchRetry(input: BackgroundRetryDispatchInput): Promise<BackgroundRetryOutcome> {
    const key: CascadeLedgerTurnKey = { taskId: input.taskId, attemptId: input.attemptId };
    if (this.disposed) {
      return {
        outcome: 'unknown', taskId: input.taskId, attemptId: input.attemptId, reason: '已释放，未派发',
      };
    }
    const ref: AttemptRef = key;
    const inflightKey = attemptRefKey(ref);
    // S25.1：重试的新执行分支同样在发起 dsh 回复前登记，早到回调才有地方落。
    this.trackAwaiting(ref);
    // R5 G5：登记在途重试，`dispose()` 才能把已 start 的 attempt 立刻收成 unknown。
    this.inFlightRetries.set(inflightKey, ref);
    let reply: AgentReplyView;
    try {
      reply = await this.inner.reply(input.query, undefined, this.noteFor(key, undefined));
    } catch (error) {
      this.dropAwaiting(ref, '重试执行未知', input.handoff);
      if (this.disposed) {
        return {
          outcome: 'unknown', taskId: input.taskId, attemptId: input.attemptId, reason: '已释放',
        };
      }
      return this.markRetryUnknown(input, `重试执行未知：${describeError(error)}`);
    } finally {
      this.inFlightRetries.delete(inflightKey);
    }
    if (this.disposed) {
      this.dropAwaiting(ref, '已释放', input.handoff);
      return {
        outcome: 'unknown', taskId: input.taskId, attemptId: input.attemptId, reason: '已释放',
      };
    }
    const evidence = this.asyncEvidence(reply);
    if (evidence !== null) {
      const previous = input.handoff;
      const conflict = handoffConflict(previous, evidence);
      if (conflict !== null) {
        this.dropAwaiting(ref, conflict, evidence);
        return this.markRetryUnknown(input, conflict);
      }
      const merged = mergeHandoff(previous, evidence);
      try {
        this.ledger.bindHandoff(input.taskId, input.attemptId, merged);
      } catch (error) {
        this.dropAwaiting(ref, '重试 handoff 落盘失败', merged);
        return this.markRetryUnknown(input, `重试 handoff 落盘失败：${describeError(error)}`);
      }
      this.releaseAwaiting(ref, merged, '重试 handoff 已落盘');
      return { outcome: 'dispatched', taskId: input.taskId, attemptId: input.attemptId };
    }
    if (reply.asyncDispatched === true) {
      this.dropAwaiting(ref, '异步移交缺少宿主目标证据', partialTargetHint(reply) ?? input.handoff);
      return this.markRetryUnknown(input, '异步移交缺少宿主目标证据');
    }
    // 非异步回复意味着这轮不会再有 handoff；早到回调不能替它结算。
    this.dropAwaiting(ref, '重试回复不是异步移交', input.handoff);
    const summary = reply.speech !== '' ? reply.speech : reply.text;
    let recorded: RecordResultV2Outcome;
    try {
      recorded = this.ledger.recordResult(input.taskId, input.attemptId, {
        attemptId: input.attemptId,
        status: 'completed',
        summary,
        ...(reply.speech === '' ? {} : { speech: reply.speech }),
        ...(reply.emotion === undefined ? {} : { emotion: reply.emotion }),
        query: input.query,
      });
    } catch (error) {
      return this.markRetryUnknown(input, `重试结果落账失败：${describeError(error)}`);
    }
    if (recorded.outcome === 'deferred') {
      // 取消待决：结果已进账本，绝不播报、也绝不伪造任何身份。
      this.log(`  后台    重试结果暂存 ${input.taskId}:${input.attemptId}（取消待决，不播报）`);
      return { outcome: 'dispatched', taskId: input.taskId, attemptId: input.attemptId };
    }
    if (!input.silent && summary.trim() !== '') {
      const announcement = recorded.announcement;
      if (announcement !== undefined) {
        this.emitAnnouncement(
          summary,
          reply.emotion,
          input.taskId,
          input.attemptId,
          announcement,
        );
      }
    }
    return { outcome: 'dispatched', taskId: input.taskId, attemptId: input.attemptId };
  }

  private markRetryUnknown(
    input: BackgroundRetryDispatchInput,
    reason: string,
  ): BackgroundRetryOutcome {
    this.markUnknownQuiet(input, reason);
    return { outcome: 'unknown', taskId: input.taskId, attemptId: input.attemptId, reason };
  }

  private markUnknownQuiet(ref: AttemptRef, reason: string): void {
    try {
      this.ledger.markUnknown(ref.taskId, ref.attemptId, reason);
    } catch (error) {
      this.log(
        `  后台    重试 markUnknown 失败 ${ref.taskId}:${ref.attemptId}：${describeError(error)}`,
      );
    }
  }
}

/** 无身份目标事件（原生事件或无信封公告）在因果序号表中的键；带信封公告返回 `undefined`。 */
function stagedTargetSeqKey(event: UnboundHostEvent): string | undefined {
  if (event.type === 'settled' || event.type === 'cancelled') {
    const targetId = event.event.targetId.trim();
    return targetId === '' ? undefined : `${event.type}\u0000${event.event.kind}\u0000${targetId}`;
  }
  const taskId = event.taskId?.trim() ?? '';
  const attemptId = event.attemptId?.trim() ?? '';
  const targetId = event.targetId?.trim() ?? '';
  if (taskId === '' && attemptId === '' && targetId !== '') {
    return `announcement\u0000${targetId}`;
  }
  return undefined;
}

/** 从无信封回调元信息中提取唯一终局目标 id；缺目标或多目标返回 `undefined`。 */
function singleTerminalTargetOf(meta: AnnounceMeta | undefined): string | undefined {
  const evidences = (meta?.evidences ?? []).filter((entry) =>
    entry.isProgress !== true && (entry.targetId ?? '').trim() !== '');
  if (evidences.length > 0) {
    const unique = new Set(evidences.map((entry) => entry.targetId.trim()));
    if (unique.size !== 1) return undefined;
    return unique.values().next().value;
  }
  const topTarget = (meta?.targetId ?? '').trim();
  return topTarget === '' ? undefined : topTarget;
}

/** 回复虽未构成完整 handoff 证据但携带目标 id 时，用于清理对应暂存事件。 */
function partialTargetHint(
  reply: AgentReplyView,
): { readonly kind?: 'job' | 'continuable_subagent'; readonly asyncTargetId?: string } | undefined {
  const target = (reply.asyncTargetId ?? '').trim();
  if (target === '') return undefined;
  const kind = reply.asyncKind === 'job' || reply.asyncKind === 'continuable_subagent'
    ? reply.asyncKind
    : undefined;
  return {
    asyncTargetId: target,
    ...(kind === undefined ? {} : { kind }),
  };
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
    ...(old?.childCreatedAt === undefined ? {} : { childCreatedAt: old.childCreatedAt }),
    ...(parentSessionId === undefined ? {} : { parentSessionId }),
    ...(dshSessionId === undefined ? {} : { dshSessionId }),
  };
}

/**
 * 直连 dsh 的 cascade 装配（无快车道）也要在交给 dsh 前预生成身份、
 * 异步移交落账、回调严格归属。这里用 Proxy 只覆盖四个口，其余可选能力
 * （取消、放手、`continueSubagent` 等）原样转发给 inner。
 */
export function wrapCascadeWithLedger(
  inner: AgentProvider,
  bridge: CascadeLedgerBridge,
): AgentProvider {
  const reply = async (
    userText: string,
    image?: AgentImage,
    note?: string,
    turn?: TurnContext,
  ): Promise<AgentReplyView> => {
    // 宠物负票不是用户轮：不注入信封、不写账，原样交给 inner。
    if (turn?.ticket !== undefined && turn.ticket.no < 0) {
      return inner.reply(userText, image, note, turn);
    }
    const key = bridge.beginTurn();
    const promise = inner.reply(userText, image, bridge.noteFor(key, note), turn);
    bridge.settleAsync(key, promise, userText);
    return await promise;
  };
  const setAnnouncer = (cb: AgentAnnouncer | null): void => {
    bridge.setAnnouncer(cb);
  };
  return new Proxy(inner, {
    get(target, prop) {
      if (prop === 'reply') return reply;
      if (prop === 'setAnnouncer') return setAnnouncer;
      if (prop === 'retryBackgroundTask') {
        return (taskId: string, reason?: string) => bridge.retry(taskId, reason);
      }
      if (prop === 'constructor') return Reflect.get(target, prop, target);
      const value = Reflect.get(target, prop, target);
      return typeof value === 'function' ? value.bind(target) : value;
    },
  }) as AgentProvider;
}
