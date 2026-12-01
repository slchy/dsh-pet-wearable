/**
 * 自发终局通知与宿主原生结算事件共享归属原语及离线/重连协调器（CLI 与 Web 唯一实现源）。
 *
 * 本模块只做账本归属判定与 Outbox 衔接：没有 I/O、没有时钟、没有随机，也不碰
 * 进程级 API，浏览器 tsconfig 可以原样编译。
 */
import {
  AnnouncementIdempotencyConflictError,
  type AnnouncementOutbox,
  type EnqueueAnnouncementInput,
  type PersistedAnnouncement,
} from './announcement-outbox.ts';
import type {
  BackgroundTaskLedgerV2,
  PersistedAttemptV2,
  PersistedBackgroundTaskV2,
  PersistedExecutionResult,
  PersistentAttemptStateV2,
  RecordResultV2Options,
  RecordResultV2Outcome,
} from './background-task-ledger-v2.ts';
import type { AnnounceMeta } from './providers.ts';
import type { HostSettledEvent, HostSettledStatus } from './session/types.ts';
import { attemptRefKey, type AttemptRef } from './task-identity.ts';

/** 一条终局通知里可核验的宿主目标汇总（按出现顺序去重）。 */
export interface TerminalEvidenceSummary {
  /** 这轮只有中间进度、没有可结算的终局目标。 */
  readonly isProgressOnly: boolean;
  readonly targetIds: readonly string[];
  readonly statusByTarget: ReadonlyMap<string, HostSettledStatus>;
  readonly noticeIdByTarget: ReadonlyMap<string, string>;
}

/** 唯一命中的运行中执行（账本视图，本地投影由调用方自己查）。 */
export interface NativeSettledCandidate {
  readonly task: PersistedBackgroundTaskV2;
  readonly attemptId: string;
}

/** 自发轮正文 + 宿主证据。 */
export interface SpontaneousSpeechInput {
  readonly speech: string;
  readonly emotion?: string;
  readonly meta?: AnnounceMeta;
}

/** 离线→重连在线桥接结果（彻底取代 `'silent'` 字符串过载）。 */
export type BridgeOnlineSpeechOutcome =
  | { readonly kind: 'enqueued'; readonly announcement: PersistedAnnouncement }
  | { readonly kind: 'silent_consumed' }
  | { readonly kind: 'unmatched' };

/** 待播正文登记项的最小账本核验形状。 */
export interface AwaitingSpeechAttemptRef {
  readonly taskId: string;
  readonly attemptId: string;
  readonly targetId: string;
  readonly kind?: 'job' | 'continuable_subagent';
}

/** 共享有界 FIFO 待播正文登记表（CLI 总线 / Cascade 桥 / Web 共用）。 */
export class AwaitingSpeechRegistry<T> {
  private readonly capacity: number;
  private readonly onEvict: ((evictedKey: string, evictedEntry: T) => void) | undefined;
  private readonly store = new Map<string, T>();

  constructor(options?: {
    readonly capacity?: number;
    readonly onEvict?: (evictedKey: string, evictedEntry: T) => void;
  }) {
    this.capacity = Math.max(0, options?.capacity ?? 256);
    this.onEvict = options?.onEvict;
  }

  get size(): number {
    return this.store.size;
  }

  has(key: string): boolean {
    return this.store.has(key);
  }

  get(key: string): T | undefined {
    return this.store.get(key);
  }

  remember(key: string, entry: T): void {
    // 同键刷新到队尾：先删再插，淘汰顺序只由最近一次 remember 决定。
    this.store.delete(key);
    this.store.set(key, entry);
    while (this.store.size > this.capacity) {
      const oldest = this.store.entries().next();
      if (oldest.done === true) break;
      const [evictedKey, evictedEntry] = oldest.value;
      this.store.delete(evictedKey);
      this.onEvict?.(evictedKey, evictedEntry);
    }
  }

  delete(key: string): boolean {
    return this.store.delete(key);
  }

  clear(): void {
    this.store.clear();
  }

  entries(): IterableIterator<[string, T]> {
    return this.store.entries();
  }

  [Symbol.iterator](): IterableIterator<[string, T]> {
    return this.entries();
  }
}

export function isAwaitingAttemptLive(
  ledger: BackgroundTaskLedgerV2,
  entry: AwaitingSpeechAttemptRef,
): boolean {
  let persisted: PersistedBackgroundTaskV2 | undefined;
  try {
    persisted = ledger.get(entry.taskId);
  } catch {
    return false;
  }
  if (persisted === undefined || persisted.activeAttemptId !== entry.attemptId) return false;
  const attempt = persisted.attempts.find((item) => item.attemptId === entry.attemptId);
  if (attempt === undefined || attempt.supersededBy !== undefined) return false;
  if (attempt.state !== 'completed' && attempt.state !== 'failed') return false;
  const binding = attempt.binding;
  if (binding === undefined || binding.delegated !== true) return false;
  if (binding.asyncTargetId !== entry.targetId) return false;
  if (entry.kind !== undefined && binding.kind !== entry.kind) return false;
  return true;
}

export interface SettleNativeCandidateOptions {
  readonly filterCandidate?: (candidate: NativeSettledCandidate) => boolean;
  readonly requireUniqueInLedger?: boolean;
}

export type SettleNativeCandidateOutcome =
  | {
      readonly kind: 'recorded';
      readonly task: PersistedBackgroundTaskV2;
      readonly attemptId: string;
      readonly summary: string;
      readonly bindingChildId?: string;
    }
  | {
      readonly kind: 'deferred';
      readonly taskId: string;
      readonly attemptId: string;
    }
  | {
      readonly kind: 'no_match';
      readonly matchCount: number;
    }
  | {
      readonly kind: 'rejected_not_unique';
      readonly taskId: string;
      readonly attemptId: string;
    }
  | {
      readonly kind: 'ledger_error';
      readonly taskId?: string;
      readonly attemptId?: string;
      readonly error: unknown;
    };

export function settleNativeCandidateToLedger(
  ledger: BackgroundTaskLedgerV2,
  event: HostSettledEvent,
  options?: SettleNativeCandidateOptions,
): SettleNativeCandidateOutcome {
  const targetId = typeof event.targetId === 'string' ? event.targetId.trim() : '';
  if (targetId === '') return { kind: 'no_match', matchCount: 0 };
  let candidates: readonly NativeSettledCandidate[];
  try {
    candidates = findNativeSettledCandidates(ledger, { targetId, kind: event.kind });
  } catch (error) {
    return { kind: 'ledger_error', error };
  }
  const filterCandidate = options?.filterCandidate;
  if (filterCandidate !== undefined) {
    candidates = candidates.filter(filterCandidate);
  }
  if (candidates.length !== 1) {
    return { kind: 'no_match', matchCount: candidates.length };
  }
  const candidate = candidates[0];
  if (candidate === undefined) return { kind: 'no_match', matchCount: 0 };
  const attempt = candidate.task.attempts.find(
    (entry) => entry.attemptId === candidate.attemptId,
  );
  if (attempt === undefined) return { kind: 'no_match', matchCount: 0 };
  if (options?.requireUniqueInLedger === true && !isUniqueChildTargetInLedger(ledger, attempt)) {
    return {
      kind: 'rejected_not_unique',
      taskId: candidate.task.taskId,
      attemptId: candidate.attemptId,
    };
  }
  const detail = typeof event.detail === 'string' ? event.detail.trim() : '';
  const summary = detail !== ''
    ? detail
    : event.status === 'failed' ? '后台任务失败' : '后台任务已完成';
  let outcome: RecordResultV2Outcome;
  try {
    outcome = ledger.recordResult(
      candidate.task.taskId,
      candidate.attemptId,
      {
        attemptId: candidate.attemptId,
        status: event.status,
        summary,
        ...(candidate.task.query ? { query: candidate.task.query } : {}),
      },
      { enqueue: false },
    );
  } catch (error) {
    return {
      kind: 'ledger_error',
      taskId: candidate.task.taskId,
      attemptId: candidate.attemptId,
      error,
    };
  }
  if (outcome.outcome === 'deferred') {
    return {
      kind: 'deferred',
      taskId: candidate.task.taskId,
      attemptId: candidate.attemptId,
    };
  }
  return {
    kind: 'recorded',
    task: candidate.task,
    attemptId: candidate.attemptId,
    summary,
    ...(attempt.binding?.childId === undefined
      ? {}
      : { bindingChildId: attempt.binding.childId }),
  };
}

/** 原生 settled 已落账、等待正文入队的尝试登记项。 */
interface AwaitingSpeechEntry {
  readonly taskId: string;
  readonly attemptId: string;
  readonly targetId: string;
  readonly kind: 'job' | 'continuable_subagent';
  readonly status: HostSettledStatus;
  readonly silent: boolean;
  readonly query: string;
}

function describeError(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

function trimmed(value: unknown): string {
  return typeof value === 'string' ? value.trim() : '';
}

/**
 * 提取一条终局通知里的目标、每个目标自己的成败态与宿主 noticeId。
 *
 * 进度证据（`isProgress === true`）永不参与结算；目标按出现顺序去重，状态与
 * noticeId 都只记每个目标的第一次非空值。`evidences` 缺省时回退到顶层
 * `targetId` / `status` / `noticeId`，但进度回调不算终局目标。
 */
export function extractTerminalEvidences(
  meta: AnnounceMeta | undefined,
): TerminalEvidenceSummary {
  const evidences = meta?.evidences ?? [];
  const targetIds: string[] = [];
  const statusByTarget = new Map<string, HostSettledStatus>();
  const noticeIdByTarget = new Map<string, string>();
  let terminalEvidenceCount = 0;
  for (const evidence of evidences) {
    if (evidence.isProgress === true) continue;
    terminalEvidenceCount += 1;
    const targetId = trimmed(evidence.targetId);
    if (targetId === '') continue;
    if (!targetIds.includes(targetId)) targetIds.push(targetId);
    if (
      !statusByTarget.has(targetId)
      && (evidence.status === 'completed' || evidence.status === 'failed')
    ) {
      statusByTarget.set(targetId, evidence.status);
    }
    const noticeId = trimmed(evidence.noticeId);
    if (noticeId !== '' && !noticeIdByTarget.has(targetId)) {
      noticeIdByTarget.set(targetId, noticeId);
    }
  }
  if (evidences.length === 0 && meta?.isProgress !== true) {
    const targetId = trimmed(meta?.targetId);
    if (targetId !== '') {
      targetIds.push(targetId);
      if (meta?.status === 'completed' || meta?.status === 'failed') {
        statusByTarget.set(targetId, meta.status);
      }
      const noticeId = trimmed(meta?.noticeId);
      if (noticeId !== '') noticeIdByTarget.set(targetId, noticeId);
    }
  }
  const isProgressOnly = (meta?.isProgress === true && terminalEvidenceCount === 0)
    || (evidences.length > 0 && targetIds.length === 0);
  return { isProgressOnly, targetIds, statusByTarget, noticeIdByTarget };
}

/** 单目标回调用哪条终局态：优先精确 target 的终局 evidence，再退回 meta.status。 */
export function resolveEvidenceStatus(
  meta: AnnounceMeta | undefined,
  targetId: string,
): HostSettledStatus {
  const normalizedTarget = trimmed(targetId);
  for (const evidence of meta?.evidences ?? []) {
    if (evidence.isProgress === true) continue;
    if (trimmed(evidence.targetId) !== normalizedTarget) continue;
    if (evidence.status === 'completed' || evidence.status === 'failed') return evidence.status;
  }
  if (meta?.status === 'completed' || meta?.status === 'failed') return meta.status;
  return 'completed';
}

/** 终态 attempt 状态：不再参与后续目标匹配的歧义判断。 */
function isTerminalAttemptState(state: PersistentAttemptStateV2): boolean {
  return state === 'completed' || state === 'failed' || state === 'cancelled';
}

/**
 * 同一任务内的其他 attempt 是否允许当前活动 attempt 按目标 id 匹配。
 *
 * 终态历史 attempt 可安全忽略；非终态历史 attempt 只有在「已被取代 + 有绑定 +
 * 目标与 childId 都不与当前活动 attempt 重叠」时才不构成归属歧义。
 */
function otherAttemptsAllowTargetMatch(
  task: PersistedBackgroundTaskV2,
  active: PersistedAttemptV2,
  targetId: string,
): boolean {
  const activeChildId = active.binding?.childId;
  for (const other of task.attempts) {
    if (other.attemptId === active.attemptId) continue;
    if (isTerminalAttemptState(other.state)) continue;
    if (other.supersededBy === undefined) return false;
    const otherBinding = other.binding;
    if (otherBinding === undefined) return false;
    if (otherBinding.asyncTargetId === targetId) return false;
    if (activeChildId !== undefined && otherBinding.childId === activeChildId) {
      return false;
    }
  }
  return true;
}

/**
 * 宿主原生终局事件能唯一落到的运行中执行。
 *
 * 只认本进程代次、未取代、活动 attempt 仍在 `running`，且 `binding` 已确认委派、
 * 目标与类型全匹配的候选；同任务内其他 attempt 还须满足非歧义约束（见
 * `otherAttemptsAllowTargetMatch`）。0 条或 ≥2 条由调用方审计。
 */
export function findNativeSettledCandidates(
  ledger: BackgroundTaskLedgerV2,
  event: Pick<HostSettledEvent, 'targetId' | 'kind'>,
): readonly NativeSettledCandidate[] {
  const candidates: NativeSettledCandidate[] = [];
  for (const task of ledger.list()) {
    const active = task.attempts.find((entry) => entry.attemptId === task.activeAttemptId);
    if (active === undefined) continue;
    if (active.processEpoch !== ledger.processEpoch) continue;
    if (active.state !== 'running') continue;
    if (active.supersededBy !== undefined) continue;
    const binding = active.binding;
    if (binding === undefined || binding.delegated !== true) continue;
    if (binding.asyncTargetId !== event.targetId) continue;
    if (binding.kind !== event.kind) continue;
    if (!otherAttemptsAllowTargetMatch(task, active, event.targetId)) continue;
    candidates.push({ task, attemptId: active.attemptId });
  }
  return candidates;
}

/**
 * 账本里同一个 child（无 child 时用 target）是否只在当前 attempt 上唯一命中。
 *
 * 跨任务一律严格唯一；同任务内已被取代且处于终态的历史 attempt 不阻断当前
 * 活动 attempt，未取代或仍非终态的历史 attempt 依旧视为归属冲突。
 */
export function isUniqueChildTargetInLedger(
  ledger: BackgroundTaskLedgerV2,
  attempt: PersistedAttemptV2,
): boolean {
  const key = attempt.binding?.childId ?? attempt.binding?.asyncTargetId;
  if (key === undefined || key === '') return false;
  const tasks = ledger.list();
  const ownerTasks = tasks.filter((task) =>
    task.attempts.some((entry) => entry.attemptId === attempt.attemptId));
  if (ownerTasks.length !== 1) return false;
  const ownerTask = ownerTasks[0];
  if (ownerTask === undefined) return false;
  let selfMatches = 0;
  for (const task of tasks) {
    if (task.taskId !== ownerTask.taskId) {
      for (const entry of task.attempts) {
        const entryKey = entry.binding?.childId ?? entry.binding?.asyncTargetId;
        if (entryKey === key) return false;
      }
      continue;
    }
    for (const entry of task.attempts) {
      if (entry.attemptId === attempt.attemptId) selfMatches += 1;
      const entryKey = entry.binding?.childId ?? entry.binding?.asyncTargetId;
      if (entryKey !== key) continue;
      if (entry.attemptId === attempt.attemptId) continue;
      if (entry.supersededBy !== undefined && isTerminalAttemptState(entry.state)) continue;
      return false;
    }
  }
  return selfMatches === 1;
}

/**
 * 场景 A 的信封校验：task / 活动 attempt / 未取代 / binding 目标已核验 /
 * 可续作 child 精确匹配，全过才返回该 attempt。
 */
export function validateEnvelopeBinding(input: {
  readonly task: PersistedBackgroundTaskV2 | undefined;
  readonly attemptId: string;
  readonly corroboratedTargets: readonly string[];
  readonly childId: string;
}): PersistedAttemptV2 | null {
  const { task, attemptId, corroboratedTargets, childId } = input;
  if (task === undefined || task.activeAttemptId !== attemptId) return null;
  const attempt = task.attempts.find((entry) => entry.attemptId === attemptId);
  if (attempt === undefined || attempt.supersededBy !== undefined) return null;
  const binding = attempt.binding;
  if (binding === undefined || binding.asyncTargetId === '') return null;
  if (!corroboratedTargets.includes(binding.asyncTargetId)) return null;
  if (
    binding.kind === 'continuable_subagent'
    && binding.childId !== undefined
    && binding.childId !== ''
    && childId !== binding.childId
  ) {
    return null;
  }
  return attempt;
}

/**
 * N:1 合批的幂等键：只有全部源都带非空 noticeId 时才拼，去空白、去重、字典序。
 */
export function buildBatchIdempotencyKey(
  noticeIds: readonly string[],
  allHaveNoticeId: boolean,
): string | undefined {
  if (allHaveNoticeId !== true) return undefined;
  const ids = [...new Set(noticeIds.map((noticeId) => noticeId.trim()).filter((id) => id !== ''))];
  if (ids.length === 0) return undefined;
  return ids.sort().join('|');
}

export function scopedIdempotencyKey(
  baseKey: string,
  refs: readonly AttemptRef[],
): string {
  const keys = [...new Set(refs.map((ref) => attemptRefKey(ref)))].sort();
  if (keys.length === 0) return baseKey;
  return `${baseKey}#${keys.join('|')}`;
}

export function recordResultWithConflictScope(
  ledger: BackgroundTaskLedgerV2,
  taskId: string,
  attemptId: string,
  result: PersistedExecutionResult,
  options?: RecordResultV2Options,
): RecordResultV2Outcome {
  try {
    return ledger.recordResult(taskId, attemptId, result, options);
  } catch (error) {
    if (
      error instanceof AnnouncementIdempotencyConflictError
      && options?.idempotencyKey !== undefined
      && options.idempotencyKey.trim() !== ''
    ) {
      const scoped = scopedIdempotencyKey(options.idempotencyKey, [{ taskId, attemptId }]);
      if (scoped !== options.idempotencyKey) {
        return ledger.recordResult(taskId, attemptId, result, {
          ...options,
          idempotencyKey: scoped,
        });
      }
    }
    throw error;
  }
}

export function enqueueWithConflictScope(
  outbox: AnnouncementOutbox,
  input: EnqueueAnnouncementInput,
): PersistedAnnouncement {
  try {
    return outbox.enqueue(input);
  } catch (error) {
    if (
      error instanceof AnnouncementIdempotencyConflictError
      && input.idempotencyKey !== undefined
      && input.idempotencyKey.trim() !== ''
      && input.sourceRefs !== undefined
      && input.sourceRefs.length > 0
    ) {
      const scoped = scopedIdempotencyKey(input.idempotencyKey, input.sourceRefs);
      if (scoped !== input.idempotencyKey) {
        return outbox.enqueue({ ...input, idempotencyKey: scoped });
      }
    }
    throw error;
  }
}

/**
 * 自发终局结算的唯一协调器（CLI `InProcessDshAgent` 与 Web 版共用）。
 *
 * 两段式：
 * - 原生 settled 先落执行终态（`enqueue: false`）并登记「等正文」；
 * - 自发轮正文到达时按真实 `sourceRefs` 入队 Outbox（Phase B），入队成功才删登记。
 *
 * 离线（无播报口）与重连（有播报口）走同一套归属判据，绝不按文本重合或 FIFO 猜。
 */
export class LedgerSpontaneousSettlement {
  private readonly log: (line: string) => void;
  /** 有界 FIFO：默认 64，超限淘汰最旧项。 */
  private readonly awaiting: AwaitingSpeechRegistry<AwaitingSpeechEntry>;

  constructor(options?: { readonly log?: (line: string) => void; readonly capacity?: number }) {
    this.log = options?.log ?? (() => {});
    this.awaiting = new AwaitingSpeechRegistry<AwaitingSpeechEntry>({
      capacity: options?.capacity ?? 64,
      onEvict: (oldest) => {
        this.log(`  后台    原生结算待播登记容量淘汰 ${oldest}，仅审计`);
      },
    });
  }

  hasAwaitingSpeech(): boolean {
    return this.awaiting.size > 0;
  }

  clear(): void {
    this.awaiting.clear();
  }

  /**
   * 宿主原生终局事件：落执行终态并登记待播正文。
   *
   * 仅在恰好一条本进程代次、未取代、running、`delegated=true`、目标与类型全匹配、
   * 且 child/target 在账本里唯一的执行上生效；0 条、歧义或 `deferred`（取消待决）
   * 都只审计，不登记待播。
   */
  recordNativeSettled(ledger: BackgroundTaskLedgerV2, event: HostSettledEvent): boolean {
    const targetId = typeof event.targetId === 'string' ? event.targetId.trim() : '';
    const outcome = settleNativeCandidateToLedger(ledger, event, {
      requireUniqueInLedger: true,
    });
    if (outcome.kind === 'no_match') {
      this.log(
        `  后台    原生结算目标 ${targetId} 对应 ${outcome.matchCount} 条执行，仅审计`,
      );
      return false;
    }
    if (outcome.kind === 'rejected_not_unique') {
      this.log(
        `  后台    原生结算目标 ${targetId} 的 child/target 在账本中不唯一，仅审计`,
      );
      return false;
    }
    if (outcome.kind === 'ledger_error') {
      this.log(
        outcome.taskId === undefined || outcome.attemptId === undefined
          ? `  后台    ✗ 原生结算读取账本失败：${describeError(outcome.error)}`
          : `  后台    ✗ 原生结算落账被拒 ${outcome.taskId}:${outcome.attemptId}：${describeError(outcome.error)}`,
      );
      return false;
    }
    if (outcome.kind === 'deferred') {
      this.log(`  后台    原生结算暂存 ${outcome.taskId}:${outcome.attemptId}（取消待决）`);
      return false;
    }
    this.remember({
      taskId: outcome.task.taskId,
      attemptId: outcome.attemptId,
      targetId,
      kind: event.kind,
      status: event.status,
      silent: outcome.task.silent,
      query: outcome.task.query,
    });
    this.log(
      `  后台    原生结算 ${outcome.task.taskId}:${outcome.attemptId} → ${event.status}（等待正文入队）`,
    );
    return true;
  }

  /**
   * 离线自发终局：直结账本并（在有正文时）按真实 `sourceRefs` 入队 Outbox。
   *
   * 场景 A 显式信封优先；无信封时单目标走 B、多目标走 N:1 合批 C；没有任何可核验
   * 目标只审计 D。任一步不成立都不写 `sourceRefs: []` 的普通公告。
   */
  settleOfflineSpeech(
    ledger: BackgroundTaskLedgerV2,
    input: SpontaneousSpeechInput,
  ): void {
    const speech = input.speech;
    const emotion = input.emotion ?? '';
    const meta = input.meta;
    const summary = extractTerminalEvidences(meta);
    const metaNoticeId = trimmed(meta?.noticeId);
    const taskId = trimmed(meta?.taskId);
    const attemptId = trimmed(meta?.attemptId);
    const targetId = trimmed(meta?.targetId);
    const childId = trimmed(meta?.childId);
    const terminalTargets = summary.targetIds;

    // 场景 A：带合法信封，严格核对 task / attempt / binding（支持同轮多终局目标中的任意已核验目标）。
    if (taskId !== '' && attemptId !== '') {
      this.settleOfflineEnvelope(ledger, {
        taskId,
        attemptId,
        targetId,
        terminalTargets,
        childId,
        speech,
        emotion,
        metaNoticeId,
        meta,
        summary,
      });
      return;
    }

    const resultFor = (
      attempt: string,
      query: string,
      status: HostSettledStatus,
    ): PersistedExecutionResult => ({
      attemptId: attempt,
      status,
      summary: speech,
      speech,
      ...(emotion === '' ? {} : { emotion }),
      ...(query.trim() === '' ? {} : { query }),
    });

    // 场景 B：无信封，单终局目标。
    if (terminalTargets.length === 1) {
      const target = terminalTargets[0];
      if (target === undefined) return;
      const running = this.offlineRunningCandidates(ledger, target);
      const awaiting = this.offlineAwaitingSpeechCandidates(ledger, target);
      if (running.length + awaiting.length !== 1) {
        this.log(
          `  自发    离线结算目标 ${target} 对应 ${running.length} 条运行中与 ${awaiting.length} 条待播正文执行，仅审计`,
        );
        return;
      }
      const task = running[0];
      if (task !== undefined) {
        const attempt = task.attempts.find(
          (entry) => entry.attemptId === task.activeAttemptId,
        );
        if (attempt === undefined || !isUniqueChildTargetInLedger(ledger, attempt)) {
          this.log(
            `  自发    离线结算目标 ${target} 的 child/target 在账本中不唯一，仅审计（不猜测）`,
          );
          return;
        }
        const status = resolveEvidenceStatus(meta, target);
        const noticeId = this.noticeIdFor(summary, metaNoticeId, target, true);
        try {
          const outcome = recordResultWithConflictScope(
            ledger,
            task.taskId,
            task.activeAttemptId,
            resultFor(task.activeAttemptId, task.query, status),
            noticeId === '' ? undefined : { idempotencyKey: noticeId },
          );
          this.log(outcome.outcome === 'deferred'
            ? `  自发    离线结算结果暂存 ${task.taskId}:${task.activeAttemptId}（取消待决）`
            : `  自发    离线结算 ${task.taskId}:${task.activeAttemptId} → 已入账`);
        } catch (error) {
          this.log(
            `  自发    ✗ 离线账本结算被拒 ${task.taskId}:${task.activeAttemptId}：${describeError(error)}`,
          );
        }
        return;
      }
      const settledTask = awaiting[0];
      if (settledTask === undefined) return;
      const settledAttempt = settledTask.attempts.find(
        (entry) => entry.attemptId === settledTask.activeAttemptId,
      );
      if (
        settledAttempt === undefined
        || !isUniqueChildTargetInLedger(ledger, settledAttempt)
      ) {
        this.log(
          `  自发    离线结算目标 ${target} 的 child/target 在账本中不唯一，仅审计（不猜测）`,
        );
        return;
      }
      this.enqueueNativeSettledSpeech(
        ledger,
        settledTask,
        target,
        this.noticeIdFor(summary, metaNoticeId, target, true),
        speech,
        emotion,
      );
      return;
    }

    // 场景 C：无信封，多终局目标（N:1），逐条落账后合批入队。
    if (terminalTargets.length >= 2) {
      const matches: Array<{
        readonly task: PersistedBackgroundTaskV2;
        readonly attemptId: string;
        readonly target: string;
        readonly state: 'running' | 'settled';
      }> = [];
      const seenTasks = new Set<string>();
      for (const target of terminalTargets) {
        const running = this.offlineRunningCandidates(ledger, target);
        const awaiting = this.offlineAwaitingSpeechCandidates(ledger, target);
        if (running.length + awaiting.length !== 1) {
          this.log(
            `  自发    离线合批目标 ${target} 对应 ${running.length} 条运行中与 ${awaiting.length} 条待播正文执行，仅审计（不猜测）`,
          );
          return;
        }
        const task = running[0] ?? awaiting[0];
        if (task === undefined) {
          this.log(`  自发    离线合批目标 ${target} 未命中可结算或待播正文执行，仅审计`);
          return;
        }
        const attempt = task.attempts.find(
          (entry) => entry.attemptId === task.activeAttemptId,
        );
        if (attempt === undefined || !isUniqueChildTargetInLedger(ledger, attempt)) {
          this.log(
            `  自发    离线合批目标 ${target} 的 child/target 在账本中不唯一，仅审计（不猜测）`,
          );
          return;
        }
        if (seenTasks.has(task.taskId)) {
          this.log(`  自发    离线合批多个目标指向同一个任务 ${task.taskId}，仅审计`);
          return;
        }
        seenTasks.add(task.taskId);
        matches.push({
          task,
          attemptId: task.activeAttemptId,
          target,
          state: running.length === 1 ? 'running' : 'settled',
        });
      }
      const sourceRefs: AttemptRef[] = [];
      const recordedNoticeIds: string[] = [];
      const pendingNativeKeys: string[] = [];
      let allRecordedHaveNoticeId = true;
      for (const match of matches) {
        if (match.state === 'settled') {
          // Phase B：执行终态已由原生 settled 落账，先记待消费键，Outbox 入队成功后再删。
          const key = attemptRefKey({ taskId: match.task.taskId, attemptId: match.attemptId });
          if (this.awaiting.has(key)) pendingNativeKeys.push(key);
          if (!match.task.silent) {
            sourceRefs.push({ taskId: match.task.taskId, attemptId: match.attemptId });
            const matchedNotice = summary.noticeIdByTarget.get(match.target);
            if (matchedNotice === undefined || matchedNotice === '') {
              allRecordedHaveNoticeId = false;
            } else {
              recordedNoticeIds.push(matchedNotice);
            }
          }
          continue;
        }
        try {
          const outcome = ledger.recordResult(
            match.task.taskId,
            match.attemptId,
            resultFor(
              match.attemptId,
              match.task.query,
              resolveEvidenceStatus(meta, match.target),
            ),
            { enqueue: false },
          );
          if (outcome.outcome === 'deferred') {
            this.log(
              `  自发    离线合批结果暂存 ${match.task.taskId}:${match.attemptId}（取消待决，不入队）`,
            );
            continue;
          }
          if (!match.task.silent) {
            sourceRefs.push({ taskId: match.task.taskId, attemptId: match.attemptId });
            const matchedNotice = summary.noticeIdByTarget.get(match.target);
            if (matchedNotice === undefined || matchedNotice === '') {
              allRecordedHaveNoticeId = false;
            } else {
              recordedNoticeIds.push(matchedNotice);
            }
          }
        } catch (error) {
          this.log(
            `  自发    ✗ 离线合批账本结算被拒 ${match.task.taskId}:${match.attemptId}：${describeError(error)}`,
          );
          break;
        }
      }
      if (sourceRefs.length === 0) {
        for (const key of pendingNativeKeys) this.awaiting.delete(key);
        this.log('  自发    离线合批没有可入队的 sourceRefs，仅审计');
        return;
      }
      const batchKey = buildBatchIdempotencyKey(recordedNoticeIds, allRecordedHaveNoticeId);
      try {
        enqueueWithConflictScope(ledger.outbox, {
          sourceRefs,
          payload: {
            speech,
            ...(emotion === '' ? {} : { emotion }),
          },
          ...(batchKey === undefined ? {} : { idempotencyKey: batchKey }),
        });
        // 入队成功才消费原生待播登记：失败时留给后续重试，绝不吞掉真实正文。
        for (const key of pendingNativeKeys) this.awaiting.delete(key);
        this.log(`  自发    离线合批结算 ${sourceRefs.length} 条 → 已入队`);
      } catch (error) {
        this.log(`  自发    ✗ 离线合批播报入队失败：${describeError(error)}`);
      }
      return;
    }

    // 场景 D：任务类通知但没有任何可核验目标——只审计。
    this.log('  自发    当前离线终局通知缺少可归属的宿主目标，仅审计');
  }

  /**
   * 离线→重连桥接：自发轮命中的目标若曾在本进程离线期间经原生 settled 预结算，
   * 先按真实 `sourceRefs` 入队 Outbox（成功后删除登记）；入队成功返回
   * `{ kind: 'enqueued', announcement }` 供在线总线 / Cascade 桥直接投递；
   * 全部为静默任务时返回 `{ kind: 'silent_consumed' }`；
   * 未命中、歧义或写失败返回 `{ kind: 'unmatched' }`。
   */
  bridgeOnlineSpeech(
    ledger: BackgroundTaskLedgerV2,
    input: SpontaneousSpeechInput,
  ): BridgeOnlineSpeechOutcome {
    const speech = input.speech;
    const emotion = input.emotion ?? '';
    const meta = input.meta;
    const summary = extractTerminalEvidences(meta);
    const metaNoticeId = trimmed(meta?.noticeId);
    const taskId = trimmed(meta?.taskId);
    const attemptId = trimmed(meta?.attemptId);
    const targetId = trimmed(meta?.targetId);
    const childId = trimmed(meta?.childId);
    const terminalTargets = summary.targetIds;

    // 路径 1：显式信封指向已在本进程登记的原生预结算 attempt。
    if (taskId !== '' && attemptId !== '') {
      const key = attemptRefKey({ taskId, attemptId });
      if (!this.awaiting.has(key)) return { kind: 'unmatched' };
      const task = ledger.get(taskId);
      const corroborated = terminalTargets.length > 0
        ? terminalTargets
        : (targetId === '' ? [] : [targetId]);
      const attempt = validateEnvelopeBinding({
        task,
        attemptId,
        corroboratedTargets: corroborated,
        childId,
      });
      if (
        task === undefined
        || attempt === null
        || (attempt.state !== 'completed' && attempt.state !== 'failed')
      ) {
        return { kind: 'unmatched' };
      }
      if (task.silent) {
        this.awaiting.delete(key);
        return { kind: 'silent_consumed' };
      }
      const noticeId = this.noticeIdFor(
        summary,
        metaNoticeId,
        attempt.binding?.asyncTargetId ?? targetId,
        true,
      );
      try {
        const enqueued = enqueueWithConflictScope(ledger.outbox, {
          sourceRefs: [{ taskId, attemptId }],
          payload: {
            speech,
            ...(emotion === '' ? {} : { emotion }),
          },
          ...(noticeId === '' ? {} : { idempotencyKey: noticeId }),
        });
        this.awaiting.delete(key);
        return { kind: 'enqueued', announcement: enqueued };
      } catch (error) {
        this.log(`  自发    ✗ 重连桥接原生预结算入队失败：${describeError(error)}`);
        return { kind: 'unmatched' };
      }
    }

    // 路径 2：单目标或 N:1 终局证据全部命中本进程的原生预结算登记（且无冲突 running）。
    if (terminalTargets.length === 0) return { kind: 'unmatched' };
    const matched: Array<{
      readonly key: string;
      readonly task: PersistedBackgroundTaskV2;
      readonly target: string;
    }> = [];
    const seenTasks = new Set<string>();
    for (const target of terminalTargets) {
      const running = this.offlineRunningCandidates(ledger, target);
      const awaiting = this.offlineAwaitingSpeechCandidates(ledger, target);
      if (running.length > 0 || awaiting.length !== 1) return { kind: 'unmatched' };
      const only = awaiting[0];
      if (only === undefined || seenTasks.has(only.taskId)) return { kind: 'unmatched' };
      const onlyAttempt = only.attempts.find(
        (entry) => entry.attemptId === only.activeAttemptId,
      );
      if (onlyAttempt === undefined || !isUniqueChildTargetInLedger(ledger, onlyAttempt)) {
        return { kind: 'unmatched' };
      }
      seenTasks.add(only.taskId);
      matched.push({
        key: attemptRefKey({ taskId: only.taskId, attemptId: only.activeAttemptId }),
        task: only,
        target,
      });
    }
    const nonSilent = matched.filter((item) => !item.task.silent);
    if (nonSilent.length === 0) {
      for (const item of matched) this.awaiting.delete(item.key);
      return { kind: 'silent_consumed' };
    }
    const sourceRefs: AttemptRef[] = nonSilent.map((item) => ({
      taskId: item.task.taskId,
      attemptId: item.task.activeAttemptId,
    }));
    const noticeIds: string[] = [];
    let allHaveNotice = true;
    for (const item of nonSilent) {
      const noticeId = this.noticeIdFor(summary, metaNoticeId, item.target, nonSilent.length === 1);
      if (noticeId === '') allHaveNotice = false;
      else noticeIds.push(noticeId);
    }
    const batchKey = buildBatchIdempotencyKey(noticeIds, allHaveNotice);
    try {
      const enqueued = enqueueWithConflictScope(ledger.outbox, {
        sourceRefs,
        payload: {
          speech,
          ...(emotion === '' ? {} : { emotion }),
        },
        ...(batchKey === undefined ? {} : { idempotencyKey: batchKey }),
      });
      // 入队成功才消费登记：写盘失败保留待播，允许重连后重试。
      for (const item of matched) this.awaiting.delete(item.key);
      return { kind: 'enqueued', announcement: enqueued };
    } catch (error) {
      this.log(`  自发    ✗ 重连桥接原生预结算合批入队失败：${describeError(error)}`);
      return { kind: 'unmatched' };
    }
  }

  /** 场景 A：信封指名的 task/attempt 必须与账本活动 attempt 和 binding 全匹配。 */
  private settleOfflineEnvelope(
    ledger: BackgroundTaskLedgerV2,
    input: {
      readonly taskId: string;
      readonly attemptId: string;
      readonly targetId: string;
      readonly terminalTargets: readonly string[];
      readonly childId: string;
      readonly speech: string;
      readonly emotion: string;
      readonly metaNoticeId: string;
      readonly meta: AnnounceMeta | undefined;
      readonly summary: TerminalEvidenceSummary;
    },
  ): void {
    const {
      taskId,
      attemptId,
      targetId,
      terminalTargets,
      childId,
      speech,
      emotion,
      meta,
    } = input;
    try {
      const task = ledger.get(taskId);
      const corroboratedTargets = terminalTargets.length > 0
        ? terminalTargets
        : (targetId === '' ? [] : [targetId]);
      const attempt = validateEnvelopeBinding({
        task,
        attemptId,
        corroboratedTargets,
        childId,
      });
      if (task === undefined || attempt === null) {
        this.log(`  自发    离线信封不匹配 ${taskId}:${attemptId}，仅审计`);
        return;
      }
      const bindingTarget = attempt.binding?.asyncTargetId ?? targetId;
      const noticeId = this.noticeIdFor(input.summary, input.metaNoticeId, bindingTarget, true);

      // Phase B：原生 settled 已把 attempt 预结算成终态，正文到达只补 Outbox 入队。
      if (attempt.state === 'completed' || attempt.state === 'failed') {
        const key = attemptRefKey({ taskId, attemptId });
        if (!this.awaiting.has(key)) {
          this.log(
            `  自发    离线信封目标已终态且未命中原生预结算登记 ${taskId}:${attemptId}，仅审计`,
          );
          return;
        }
        if (task.silent) {
          this.awaiting.delete(key);
          this.log(`  自发    离线信封原生预结算静默任务 ${taskId}:${attemptId} 不播报`);
          return;
        }
        enqueueWithConflictScope(ledger.outbox, {
          sourceRefs: [{ taskId, attemptId }],
          payload: {
            speech,
            ...(emotion === '' ? {} : { emotion }),
          },
          ...(noticeId === '' ? {} : { idempotencyKey: noticeId }),
        });
        // delete-after-enqueue：入队抛错时保留登记，交给重试。
        this.awaiting.delete(key);
        this.log(`  自发    离线信封原生预结算正文入队 ${taskId}:${attemptId}`);
        return;
      }

      if (attempt.state !== 'running' && attempt.state !== 'unknown') {
        this.log(`  自发    离线信封不匹配 ${taskId}:${attemptId}，仅审计`);
        return;
      }
      const status = resolveEvidenceStatus(meta, bindingTarget);
      const outcome = recordResultWithConflictScope(ledger, taskId, attemptId, {
        attemptId,
        status,
        summary: speech,
        speech,
        ...(emotion === '' ? {} : { emotion }),
        ...(task.query.trim() === '' ? {} : { query: task.query }),
      }, noticeId === '' ? undefined : { idempotencyKey: noticeId });
      this.log(outcome.outcome === 'deferred'
        ? `  自发    离线信封结果暂存 ${taskId}:${attemptId}（取消待决）`
        : `  自发    离线信封结算 ${taskId}:${attemptId} → 已入账`);
    } catch (error) {
      this.log(
        `  自发    ✗ 离线信封结算失败 ${taskId}:${attemptId}：${describeError(error)}`,
      );
    }
  }

  /** 场景 B 的 Phase B：仅消费已登记的原生预结算正文（入队成功后才删登记）。 */
  private enqueueNativeSettledSpeech(
    ledger: BackgroundTaskLedgerV2,
    task: PersistedBackgroundTaskV2,
    targetId: string,
    noticeId: string,
    speech: string,
    emotion: string,
  ): void {
    const key = attemptRefKey({ taskId: task.taskId, attemptId: task.activeAttemptId });
    if (!this.awaiting.has(key)) {
      this.log(`  自发    离线正文目标 ${targetId} 不在原生预结算登记中，仅审计`);
      return;
    }
    if (task.silent) {
      this.awaiting.delete(key);
      this.log(`  自发    原生预结算静默任务 ${task.taskId}:${task.activeAttemptId} 不播报`);
      return;
    }
    try {
      enqueueWithConflictScope(ledger.outbox, {
        sourceRefs: [{ taskId: task.taskId, attemptId: task.activeAttemptId }],
        payload: {
          speech,
          ...(emotion === '' ? {} : { emotion }),
        },
        ...(noticeId === '' ? {} : { idempotencyKey: noticeId }),
      });
      this.awaiting.delete(key);
      this.log(`  自发    原生预结算正文入队 ${task.taskId}:${task.activeAttemptId}`);
    } catch (error) {
      // 保留登记：瞬态写盘失败时允许下一次正文重试。
      this.log(`  自发    ✗ 原生预结算正文入队失败：${describeError(error)}`);
    }
  }

  /**
   * 场景 B/C 的候选：本进程代次、未取代、活动 attempt 为 running、已确认委派，
   * `binding.asyncTargetId` 精确等于目标 id，且同任务内其他 attempt 不构成歧义。
   */
  private offlineRunningCandidates(
    ledger: BackgroundTaskLedgerV2,
    targetId: string,
  ): readonly PersistedBackgroundTaskV2[] {
    return ledger.list({ state: 'running' }).filter((task) => {
      const active = task.attempts.find((entry) => entry.attemptId === task.activeAttemptId);
      if (active === undefined) return false;
      if (active.processEpoch !== ledger.processEpoch) return false;
      if (active.state !== 'running') return false;
      if (active.supersededBy !== undefined) return false;
      const binding = active.binding;
      if (binding === undefined || binding.delegated !== true) return false;
      if (binding.asyncTargetId !== targetId) return false;
      return otherAttemptsAllowTargetMatch(task, active, targetId);
    });
  }

  /**
   * Phase B 的候选：目标 attempt 已被原生 settled 落成终态，且仍在本进程的
   * 「等待正文入队」登记表里。已消费 / 旧终态 / 老代次 / 歧义一律不返回。
   */
  private offlineAwaitingSpeechCandidates(
    ledger: BackgroundTaskLedgerV2,
    targetId: string,
  ): readonly PersistedBackgroundTaskV2[] {
    return ledger.list().filter((task) => {
      const active = task.attempts.find((entry) => entry.attemptId === task.activeAttemptId);
      if (active === undefined) return false;
      if (active.processEpoch !== ledger.processEpoch) return false;
      const binding = active.binding;
      if (binding === undefined) return false;
      if (!isAwaitingAttemptLive(ledger, {
        taskId: task.taskId,
        attemptId: active.attemptId,
        targetId,
        kind: binding.kind,
      })) {
        return false;
      }
      if (!otherAttemptsAllowTargetMatch(task, active, targetId)) return false;
      return this.awaiting.has(
        attemptRefKey({ taskId: task.taskId, attemptId: active.attemptId }),
      );
    });
  }

  /**
   * 单目标幂等键：证据里该目标自己的 noticeId 优先，缺省才回退外层
   * `meta.noticeId`（N:1 合批只在唯一非静默源时才允许回退）。
   */
  private noticeIdFor(
    summary: TerminalEvidenceSummary,
    metaNoticeId: string,
    targetId: string,
    allowMetaFallback: boolean,
  ): string {
    const fromEvidence = summary.noticeIdByTarget.get(targetId) ?? '';
    if (fromEvidence !== '') return fromEvidence;
    return allowMetaFallback ? metaNoticeId : '';
  }

  /** 登记待播尝试；同键刷新到队尾，超容 FIFO 淘汰最旧项。 */
  private remember(entry: AwaitingSpeechEntry): void {
    this.awaiting.remember(
      attemptRefKey({ taskId: entry.taskId, attemptId: entry.attemptId }),
      entry,
    );
  }
}
