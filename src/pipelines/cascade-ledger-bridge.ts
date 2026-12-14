/**
 * Cascade 的薄账本方言适配层：宿主事件暂存、原生结算与播报归属全部交给
 * `BackgroundTaskBus`；这里只保留预生成身份、信封注记与直调 dsh 的重试。
 */
import { randomUUID } from 'node:crypto';

import type {
  DeliveryAttemptOutcome,
  EnqueueAnnouncementInput,
  PersistedAnnouncement,
} from '../announcement-outbox.ts';
import type { TicketCoordinate } from '../causal.ts';
import {
  PlaybackDeliveryBinder,
  type BoundForegroundAnnouncement,
  type PlaybackDeliverySettleResult,
} from '../playback-delivery-binder.ts';
import {
  BackgroundTaskBus, BackgroundTaskRetrier, formatTaskResultEnvelopeNote,
  type AdoptedAsyncHandoff, type BackgroundRetryDispatchInput,
} from '../background-task-bus.ts';
import type { BackgroundTaskLedgerV2, RecordResultV2Outcome } from '../background-task-ledger-v2.ts';
import { isLegalHostAsyncTarget, normalizeDispatchLabel, type AsyncDispatchTarget } from '../session/types.ts';
import { attemptRefKey, type AttemptRef } from '../task-identity.ts';
import type {
  AgentAnnouncer, AgentImage, AgentProvider, AgentReplyView, AnnounceMeta,
  BackgroundRetryOutcome, BackgroundTaskReport, TurnContext, TurnOutcomeReconciliation,
} from '../providers.ts';

/** 本轮交给 dsh 之前预生成的账本身份。 */
export interface CascadeLedgerTurnKey { readonly taskId: string; readonly attemptId: string; }
export interface CascadeLedgerBridgeOptions {
  readonly ledger: BackgroundTaskLedgerV2;
  /** 真正的 dsh provider。桥只在它上面装回调，不改变快车道路由。 */
  readonly inner: AgentProvider;
  readonly log?: (line: string) => void;
}
interface DeliveryIdentity {
  readonly announceId?: string; readonly sourceRefs?: readonly AttemptRef[];
  readonly taskId?: string; readonly attemptId?: string;
}
interface DeliveryItem extends DeliveryIdentity { readonly speech: string; readonly query?: string; }
interface AsyncEvidence {
  readonly asyncTargetId?: string; readonly kind?: 'job' | 'continuable_subagent';
  readonly childId?: string; readonly parentSessionId?: string; readonly dshSessionId?: string;
  readonly asyncDispatches?: readonly AsyncDispatchTarget[];
}
function describeError(error: unknown): string { return error instanceof Error ? error.message : String(error); }

export class CascadeLedgerBridge {
  private readonly ledger: BackgroundTaskLedgerV2; private readonly inner: AgentProvider;
  private readonly log: (line: string) => void;
  private readonly bus: BackgroundTaskBus; private readonly retrier: BackgroundTaskRetrier;
  private readonly turnTokens = new Map<string, number>();
  /** 本轮前台播放与 Outbox 公告的临时绑定；结算或释放即清空。 */
  private readonly deliveryBinder = new PlaybackDeliveryBinder();
  /** R5 G5：已 start、但 `dispatchRetry` 还停在 `inner.reply()` 上的重试。 */
  private readonly inFlightRetries = new Map<string, AttemptRef>();
  private announcer: AgentAnnouncer | null = null; private disposed = false;

  constructor(options: CascadeLedgerBridgeOptions) {
    this.ledger = options.ledger; this.inner = options.inner; this.log = options.log ?? (() => {});
    this.bus = new BackgroundTaskBus({
      ledger: this.ledger,
      runner: {
        execute: () => Promise.reject(new Error('CascadeLedgerBridge does not queue turns on BackgroundTaskBus')),
        cancelRunning: (_reason, target) => {
          if (!target || typeof this.inner.cancelTargets !== 'function') return;
          const id = (target.asyncChildId ?? target.asyncTargetId ?? '').trim();
          if (id === '') return;
          this.inner.cancelTargets(target.asyncKind === 'job' ? { cancelMain: false, jobIds: [id] } : { cancelMain: false, childIds: [id] });
        },
      },
      onReport: (report) => this.emitReport(report),
      maxAsyncPending: Number.MAX_SAFE_INTEGER, log: this.log,
    });
    this.inner.setAnnouncer?.((speech, emotion, meta) => {
      this.bus.ingestExternalAnnouncement(speech, emotion, undefined, meta?.targetId, meta);
    });
    this.inner.setNativeSettledHandler?.((event) => this.bus.settleNativeExecution(event));
    this.inner.setNativeCancelledHandler?.((event) => this.bus.cancelNativeExecution(event));
    this.retrier = new BackgroundTaskRetrier({
      ledger: this.ledger, inner: this.inner, log: this.log,
      isDisposed: () => this.disposed, dispatch: (input) => this.dispatchRetry(input),
      onContinuationAccepted: (input) => this.bus.adoptContinuationHandoff(input),
    });
  }

  /** 显式重试（S18）。恢复/超时/断线等自动路径不得调用。 */
  retry(taskId: string, reason?: string): Promise<BackgroundRetryOutcome> { return this.retrier.retry(taskId, reason); }
  setAnnouncer(cb: AgentAnnouncer | null): void { this.announcer = this.disposed ? null : cb; }

  beginTurn(): CascadeLedgerTurnKey {
    const ref: AttemptRef = { taskId: `task-${randomUUID()}`, attemptId: `attempt-${randomUUID()}` };
    if (!this.disposed) this.turnTokens.set(attemptRefKey(ref), this.bus.beginExternalHandoff(ref));
    return ref;
  }

  /** 与 Live 首次派发同口径的多行信封；只用于路由，不进入播报正文。 */
  noteFor(turn: CascadeLedgerTurnKey, note: string | undefined): string { return formatTaskResultEnvelopeNote(turn, note); }
  /** dsh 回复返回后按宿主证据决定是否落账：同步回复与失败都不写账。 */
  settleAsync(turn: CascadeLedgerTurnKey, reply: Promise<AgentReplyView>, query: string): void {
    const key = attemptRefKey(turn);
    void reply.then((value) => {
      const token = this.turnTokens.get(key); this.turnTokens.delete(key);
      if (this.disposed) return;
      const evidence = asyncEvidence(value, this.inner.sessionId);
      if (evidence === null) {
        if (token !== undefined) {
          this.bus.endExternalHandoff(token, { reason: '回复不是异步移交', ...partialTargetHint(value) });
        }
        return;
      }
      this.bus.adoptDispatched({
        source: 'early_rule', query,
        // U2：前台正文是否提过结论不再裁决投递责任；收编恒非静默。
        silent: false,
      }, adoptedHandoff(turn, token, evidence));
      if (token !== undefined) this.bus.endExternalHandoff(token);
    }, () => {
      const token = this.turnTokens.get(key); this.turnTokens.delete(key);
      if (!this.disposed && token !== undefined) this.bus.endExternalHandoff(token, { reason: 'dsh 本轮失败' });
    });
  }

  shouldSkipAnnounce(item: DeliveryIdentity): boolean {
    if (this.disposed) return true;
    if (item.announceId !== undefined && item.announceId !== '') {
      try { const entry = this.ledger.outbox.get(item.announceId); return entry !== undefined && entry.status !== 'pending'; }
      catch { return false; }
    }
    const { taskId, attemptId } = item;
    if (taskId === undefined || taskId === '') return false;
    try {
      const matched = this.ledger.outbox.listAll().filter((entry) => entry.sourceRefs.some((ref) =>
        ref.taskId === taskId && (attemptId === undefined || attemptId === '' || ref.attemptId === attemptId)));
      return matched.length > 0 && matched.every((entry) => entry.status !== 'pending');
    } catch { return false; }
  }

  onFallbackAnnounceSpoken(item: DeliveryItem, interrupted: boolean): void { this.onAnnounceOutcome(item, interrupted ? { kind: 'interrupted', progress: 'early' } : { kind: 'spoken' }); }
  onAnnounceDropped(item: DeliveryItem): void { this.onAnnounceOutcome(item, { kind: 'dismissed', reason: 'dropped' }); }
  onAnnounceOutcome(item: DeliveryIdentity, outcome: DeliveryAttemptOutcome): PersistedAnnouncement | undefined {
    if (this.disposed || item.announceId === undefined || item.announceId === '') return undefined;
    try { return this.ledger.outbox.recordAttempt(item.announceId, outcome); }
    catch (error) { this.log(`  后台    播报结算失败 ${item.announceId}：${describeError(error)}`); return undefined; }
  }
  onAnnounceFailed(item: DeliveryItem, error: unknown): void {
    const key = item.announceId ?? item.taskId;
    this.log(`  后台    播报失败 ${key ?? ''}：${describeError(error)}（保持待播）`);
  }

  bindForegroundAnnouncements(
    ticket: TicketCoordinate,
    entries: readonly BoundForegroundAnnouncement[],
  ): void {
    if (this.disposed) return;
    this.deliveryBinder.bind(ticket, entries);
  }

  enqueueAndBindForegroundAnnouncement(
    ticket: TicketCoordinate,
    input: EnqueueAnnouncementInput,
    opts?: { readonly spokenText?: string; readonly explicitPause?: boolean },
  ): PersistedAnnouncement {
    if (this.disposed) {
      throw new Error('CascadeLedgerBridge is disposed; cannot enqueue foreground announcement');
    }
    const announcement = this.ledger.outbox.enqueue(input);
    if (announcement.status === 'delivered' || announcement.status === 'dismissed') {
      return announcement;
    }
    if (announcement.status === 'pending') {
      const first = announcement.sourceRefs[0];
      // 同一 `announceId` 重复投影是安全的：调度器按 announceId 去重。
      this.emitToAnnouncer(
        announcement.payload.speech,
        announcement.payload.emotion,
        first?.taskId,
        first?.attemptId,
        announcement.announceId,
        announcement.sourceRefs,
      );
    }
    this.deliveryBinder.bind(ticket, [{
      announceId: announcement.announceId,
      remainingText: announcement.remainingText ?? announcement.payload.speech,
      ...(opts?.spokenText === undefined ? {} : { spokenText: opts.spokenText }),
      ...(opts?.explicitPause === undefined ? {} : { explicitPause: opts.explicitPause }),
    }]);
    return announcement;
  }

  reconcileTurnOutcome(
    info: TurnOutcomeReconciliation,
  ): readonly PlaybackDeliverySettleResult[] {
    if (this.disposed) return [];
    return this.deliveryBinder.settle(info, this.ledger.outbox, (announceId, error) => {
      this.log(`  后台    播报结算失败 ${announceId}：${describeError(error)}`);
    });
  }

  /** 释放不是取消：只断开回调与播报出口；在途重试立即收成 `unknown`。 */
  dispose(): void {
    if (this.disposed) return;
    this.disposed = true; this.announcer = null;
    this.inner.setAnnouncer?.(null); this.inner.setNativeSettledHandler?.(null);
    this.inner.setNativeCancelledHandler?.(null);
    for (const ref of this.inFlightRetries.values()) this.markUnknownQuiet(ref, 'disposed_during_retry');
    this.inFlightRetries.clear(); this.deliveryBinder.clearAll();
    this.bus.dispose(); this.turnTokens.clear();
  }

  /** 重试的新执行分支：原 query + 新 attempt 信封直接交给 dsh，绝不入总线队列。 */
  private async dispatchRetry(input: BackgroundRetryDispatchInput): Promise<BackgroundRetryOutcome> {
    const ref: AttemptRef = { taskId: input.taskId, attemptId: input.attemptId };
    if (this.disposed) return unknownOutcome(ref, '已释放，未派发');
    const token = this.bus.beginExternalHandoff(ref); const key = attemptRefKey(ref);
    this.inFlightRetries.set(key, ref);
    let reply: AgentReplyView;
    try { reply = await this.inner.reply(input.query, undefined, this.noteFor(ref, undefined)); }
    catch (error) {
      this.bus.endExternalHandoff(token, { reason: '重试执行未知', ...input.handoff });
      return this.disposed ? unknownOutcome(ref, '已释放') : this.markRetryUnknown(input, `重试执行未知：${describeError(error)}`);
    } finally { this.inFlightRetries.delete(key); }
    if (this.disposed) { this.bus.endExternalHandoff(token, { reason: '已释放', ...input.handoff }); return unknownOutcome(ref, '已释放'); }
    const evidence = asyncEvidence(reply, this.inner.sessionId);
    if (evidence !== null) {
      const outcome = this.bus.adoptRetryHandoff({
        taskId: input.taskId, attemptId: input.attemptId, query: input.query,
        source: input.source,
        // U2：重试是否静默只认调用方给的事实，绝不读回复正文里的旧裁决。
        silent: input.silent,
        ...(input.handoff ? { previousHandoff: input.handoff } : {}),
      }, adoptedHandoff(ref, token, evidence));
      this.bus.endExternalHandoff(token);
      return outcome.ok ? dispatchedOutcome(ref) : this.markRetryUnknown(input, outcome.reason);
    }
    if (reply.asyncDispatched === true) {
      this.bus.endExternalHandoff(token, { reason: '异步移交缺少宿主目标证据', ...(partialTargetHint(reply) ?? input.handoff) });
      return this.markRetryUnknown(input, '异步移交缺少宿主目标证据');
    }
    this.bus.endExternalHandoff(token, { reason: '重试回复不是异步移交', ...input.handoff });
    const summary = reply.speech !== '' ? reply.speech : reply.text;
    let recorded: RecordResultV2Outcome;
    try {
      recorded = this.ledger.recordResult(input.taskId, input.attemptId, {
        attemptId: input.attemptId, status: 'completed', summary,
        ...(reply.speech === '' ? {} : { speech: reply.speech }),
        ...(reply.emotion === undefined ? {} : { emotion: reply.emotion }), query: input.query,
      });
    } catch (error) { return this.markRetryUnknown(input, `重试结果落账失败：${describeError(error)}`); }
    if (recorded.outcome === 'deferred') {
      this.log(`  后台    重试结果暂存 ${input.taskId}:${input.attemptId}（取消待决，不播报）`);
      return dispatchedOutcome(ref);
    }
    if (!input.silent && summary.trim() !== '' && recorded.announcement !== undefined) {
      this.emitAnnouncement(summary, reply.emotion, input.taskId, input.attemptId, recorded.announcement);
    }
    return dispatchedOutcome(ref);
  }

  private markRetryUnknown(input: BackgroundRetryDispatchInput, reason: string): BackgroundRetryOutcome {
    this.markUnknownQuiet(input, reason); return unknownOutcome(input, reason);
  }
  private markUnknownQuiet(ref: AttemptRef, reason: string): void {
    try { this.ledger.markUnknown(ref.taskId, ref.attemptId, reason); }
    catch (error) { this.log(`  后台    重试 markUnknown 失败 ${ref.taskId}:${ref.attemptId}：${describeError(error)}`); }
  }

  private emitReport(report: BackgroundTaskReport): void {
    this.emitToAnnouncer(report.verbatim ?? report.summary, report.emotion, report.taskId, report.attemptId, report.announceId, report.sourceRefs);
  }
  private emitAnnouncement(speech: string, emotion: string | undefined, taskId: string, attemptId: string, announcement: PersistedAnnouncement): void {
    this.emitToAnnouncer(speech, emotion, taskId, attemptId, announcement.announceId, announcement.sourceRefs);
  }

  /** 唯一播报出口：条目已由账本原子写为 pending，出口失败不得反向取消。 */
  private emitToAnnouncer(
    speech: string, emotion: string | undefined, taskId: string | undefined,
    attemptId: string | undefined, announceId: string | undefined, sourceRefs: readonly AttemptRef[] | undefined,
  ): void {
    const announcer = this.announcer; const label = announceId ?? taskId ?? '';
    if (announcer === null) { this.log(`  后台    结果已落账并待播 ${label}，暂无播报出口`); return; }
    const meta: AnnounceMeta = {
      ...(taskId === undefined || taskId === '' ? {} : { taskId }),
      ...(attemptId === undefined || attemptId === '' ? {} : { attemptId }),
      ...(announceId === undefined || announceId === '' ? {} : { announceId }),
      ...(sourceRefs === undefined ? {} : { sourceRefs }),
    };
    try { announcer(speech, emotion, meta); }
    catch (error) { this.log(`  后台    播报出口异常 ${label}：${describeError(error)}（条目保持 pending）`); }
  }
}

/** 异步移交的宿主证据：缺 target/kind（可续作还缺 child）一律不绑定。 */
function asyncEvidence(reply: AgentReplyView, sessionId: string | null | undefined): AsyncEvidence | null {
  const dshSessionId = (sessionId ?? '').trim();
  const parentHint = (reply.asyncParentSessionId ?? '').trim();
  if (reply.asyncDispatches !== undefined && reply.asyncDispatches.length > 0) {
    const dispatches: AsyncDispatchTarget[] = [];
    const seen = new Set<string>();
    for (const raw of reply.asyncDispatches) {
      if (raw === null || typeof raw !== 'object') return null;
      const rec = raw as unknown as Record<string, unknown>;
      const targetId = typeof rec['targetId'] === 'string' ? rec['targetId'].trim() : '';
      const target: AsyncDispatchTarget = {
        targetId,
        kind: rec['kind'] as AsyncDispatchTarget['kind'],
      };
      if (!isLegalHostAsyncTarget(target)) return null;
      if (seen.has(targetId)) continue;
      const childId = typeof rec['childId'] === 'string' ? rec['childId'].trim() : '';
      const parent = (typeof rec['parentSessionId'] === 'string' ? rec['parentSessionId'].trim() : '') || parentHint || dshSessionId;
      const label = normalizeDispatchLabel(rec['label']);
      seen.add(targetId);
      dispatches.push({ targetId, kind: target.kind, ...(target.kind === 'continuable_subagent' ? { childId: childId || targetId } : {}), ...(parent ? { parentSessionId: parent } : {}), ...(label === undefined ? {} : { label }) });
    }
    const first = dispatches[0];
    if (first !== undefined) {
      return { asyncTargetId: first.targetId, kind: first.kind, asyncDispatches: dispatches, ...(first.childId ? { childId: first.childId } : {}), ...(first.parentSessionId ? { parentSessionId: first.parentSessionId } : {}), ...(dshSessionId ? { dshSessionId } : {}) };
    }
  }
  const asyncTargetId = (reply.asyncTargetId ?? '').trim();
  const legacyTarget: AsyncDispatchTarget = {
    targetId: asyncTargetId,
    kind: reply.asyncKind as AsyncDispatchTarget['kind'],
  };
  if (!isLegalHostAsyncTarget(legacyTarget)) return null;
  const kind = legacyTarget.kind;
  const childId = (reply.asyncChildId ?? '').trim();
  if (kind === 'continuable_subagent' && childId === '') return null;
  return { asyncTargetId, kind, ...(kind === 'continuable_subagent' ? { childId } : {}), ...(parentHint ? { parentSessionId: parentHint } : {}), ...(dshSessionId ? { dshSessionId } : {}) };
}
/** 回复虽未构成完整证据但带目标时，用于精确清理该轮的暂存事件。 */
function partialTargetHint(reply: AgentReplyView): { readonly kind?: 'job' | 'continuable_subagent'; readonly asyncTargetId?: string } | undefined {
  const asyncTargetId = (reply.asyncTargetId ?? '').trim();
  if (asyncTargetId === '') return undefined;
  const kind = reply.asyncKind === 'job' || reply.asyncKind === 'continuable_subagent' ? reply.asyncKind : undefined;
  return { asyncTargetId, ...(kind === undefined ? {} : { kind }) };
}
function adoptedHandoff(ref: AttemptRef, handoffToken: number | undefined, evidence: AsyncEvidence): AdoptedAsyncHandoff {
  return { taskId: ref.taskId, attemptId: ref.attemptId, handoffToken, asyncTargetId: evidence.asyncTargetId, asyncKind: evidence.kind,
    ...(evidence.childId ? { asyncChildId: evidence.childId } : {}), ...(evidence.parentSessionId ? { asyncParentSessionId: evidence.parentSessionId } : {}),
    ...(evidence.dshSessionId ? { asyncDshSessionId: evidence.dshSessionId } : {}), ...(evidence.asyncDispatches ? { asyncDispatches: evidence.asyncDispatches } : {}) };
}
function unknownOutcome(ref: AttemptRef, reason: string): BackgroundRetryOutcome { return { outcome: 'unknown', taskId: ref.taskId, attemptId: ref.attemptId, reason }; }
function dispatchedOutcome(ref: AttemptRef): BackgroundRetryOutcome { return { outcome: 'dispatched', taskId: ref.taskId, attemptId: ref.attemptId }; }

/** 直连 dsh 的 cascade 装配也要预生成身份；Proxy 只覆盖五个口，其余原样转发。 */
export function wrapCascadeWithLedger(inner: AgentProvider, bridge: CascadeLedgerBridge): AgentProvider {
  const reply = async (userText: string, image?: AgentImage, note?: string, turn?: TurnContext): Promise<AgentReplyView> => {
    if (turn?.ticket !== undefined && turn.ticket.no < 0) return inner.reply(userText, image, note, turn);
    const key = bridge.beginTurn();
    let promise: Promise<AgentReplyView>;
    try { promise = inner.reply(userText, image, bridge.noteFor(key, note), turn); }
    catch (error) { bridge.settleAsync(key, Promise.reject(error), userText); throw error; }
    bridge.settleAsync(key, promise, userText);
    return await promise;
  };
  const setAnnouncer = (cb: AgentAnnouncer | null): void => { bridge.setAnnouncer(cb); };
  const reconcileTurnOutcome = (info: TurnOutcomeReconciliation): void => {
    try {
      inner.reconcileTurnOutcome?.(info);
    } finally {
      bridge.reconcileTurnOutcome(info);
    }
  };
  return new Proxy(inner, {
    get(target, prop) {
      if (prop === 'reply') return reply;
      if (prop === 'setAnnouncer') return setAnnouncer;
      if (prop === 'reconcileTurnOutcome') return reconcileTurnOutcome;
      if (prop === 'retryBackgroundTask') return (taskId: string, reason?: string) => bridge.retry(taskId, reason);
      if (prop === 'constructor') return Reflect.get(target, prop, target);
      const value = Reflect.get(target, prop, target);
      return typeof value === 'function' ? value.bind(target) : value;
    },
  }) as AgentProvider;
}
