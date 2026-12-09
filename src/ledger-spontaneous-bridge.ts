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
import { classifyBackendError } from './backend-error.ts';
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
  /**
   * 已被宿主标签精化后的主任务查询（S3-6）。缺省时才回退账本里的原始
   * `task.query`，避免把多问合并串写进结果或播报。
   */
  readonly query?: string;
}

export interface AwaitingSpeechCandidate {
  readonly task: PersistedBackgroundTaskV2;
  readonly attempt: PersistedAttemptV2;
  readonly taskId: string;
  readonly attemptId: string;
  readonly targetId: string;
  readonly kind: 'job' | 'continuable_subagent';
  readonly childId?: string;
  readonly status: HostSettledStatus;
  readonly silent: boolean;
  readonly query: string;
}

export interface AwaitingSpeechQuery {
  readonly targetId?: string;
  readonly kind?: 'job' | 'continuable_subagent';
  readonly includeSilent?: boolean;
}

function collectOutboxSourceRefKeys(outbox: AnnouncementOutbox): ReadonlySet<string> {
  const keys = new Set<string>();
  for (const announcement of outbox.listAll()) {
    for (const ref of announcement.sourceRefs) keys.add(attemptRefKey(ref));
  }
  return keys;
}

export function outboxHasSourceRef(
  outbox: AnnouncementOutbox,
  ref: AttemptRef,
): boolean {
  for (const announcement of outbox.listAll()) {
    for (const source of announcement.sourceRefs) {
      if (source.taskId === ref.taskId && source.attemptId === ref.attemptId) return true;
    }
  }
  return false;
}

/**
 * 单条活动 attempt 是否满足「Phase A 已落终态、正等正文入队」的完整谓词。
 *
 * `coveredRefs` 是 Outbox 中所有 `sourceRefs` 的去重键集合；命中即表示正文已消费。
 */
function toAwaitingSpeechCandidate(
  task: PersistedBackgroundTaskV2,
  attempt: PersistedAttemptV2,
  processEpoch: string,
  coveredRefs: ReadonlySet<string>,
  includeSilent: boolean,
): AwaitingSpeechCandidate | null {
  if (task.activeAttemptId !== attempt.attemptId) return null;
  if (attempt.supersededBy !== undefined) return null;
  if (attempt.processEpoch !== processEpoch) return null;
  const binding = attempt.binding;
  if (
    binding === undefined
    || binding.delegated !== true
    || binding.asyncTargetId === ''
  ) {
    return null;
  }
  if (attempt.state !== 'completed' && attempt.state !== 'failed') return null;
  if (attempt.result === undefined || attempt.result.speech !== undefined) return null;
  if (!includeSilent && task.silent) return null;
  if (attempt.speechEnqueued === true) return null;
  if (coveredRefs.has(attemptRefKey({
    taskId: task.taskId,
    attemptId: attempt.attemptId,
  }))) {
    return null;
  }
  return {
    task,
    attempt,
    taskId: task.taskId,
    attemptId: attempt.attemptId,
    targetId: binding.asyncTargetId,
    kind: binding.kind,
    ...(binding.childId === undefined ? {} : { childId: binding.childId }),
    status: attempt.state,
    silent: task.silent,
    // S3-6：Phase A 若已写入精化后的查询或 handoff binding 持久化了精化查询，
    // 必须沿用该精化查询，绝不退回任务创建时的多问合并串。
    query: trimmed(attempt.result?.query) || trimmed(attempt.binding?.refinedQuery) || task.query,
  };
}

export function isAttemptAwaitingSpeech(
  ledger: BackgroundTaskLedgerV2,
  ref: AttemptRef,
  options?: { readonly includeSilent?: boolean },
): boolean {
  try {
    const task = ledger.get(ref.taskId);
    if (task === undefined) return false;
    const attempt = task.attempts.find((entry) => entry.attemptId === ref.attemptId);
    if (attempt === undefined) return false;
    const coveredRefs = outboxHasSourceRef(ledger.outbox, ref)
      ? new Set<string>([attemptRefKey(ref)])
      : new Set<string>();
    return toAwaitingSpeechCandidate(
      task,
      attempt,
      ledger.processEpoch,
      coveredRefs,
      options?.includeSilent === true,
    ) !== null;
  } catch {
    return false;
  }
}

export function findAwaitingSpeechCandidates(
  ledger: BackgroundTaskLedgerV2,
  query?: AwaitingSpeechQuery,
): readonly AwaitingSpeechCandidate[] {
  const coveredRefs = collectOutboxSourceRefKeys(ledger.outbox);
  const processEpoch = ledger.processEpoch;
  const includeSilent = query?.includeSilent === true;
  const targetId = query?.targetId?.trim() ?? '';
  const kind = query?.kind;
  const candidates: AwaitingSpeechCandidate[] = [];
  for (const task of ledger.list()) {
    const active = task.attempts.find((entry) => entry.attemptId === task.activeAttemptId);
    if (active === undefined) continue;
    const candidate = toAwaitingSpeechCandidate(
      task,
      active,
      processEpoch,
      coveredRefs,
      includeSilent,
    );
    if (candidate === null) continue;
    if (targetId !== '' && candidate.targetId !== targetId) continue;
    if (kind !== undefined && candidate.kind !== kind) continue;
    candidates.push(candidate);
  }
  return candidates;
}

export interface SettleNativeCandidateOptions {
  readonly filterCandidate?: (candidate: NativeSettledCandidate) => boolean;
  readonly requireUniqueInLedger?: boolean;
  /**
   * 主任务已被 `label_refined` 更新后的查询（S3-6）。非空时覆盖账本里创建
   * 任务时的原始查询；缺省保持原行为。
   */
  readonly queryOverride?: string;
  /**
   * 按唯一命中的候选现算查询覆盖值；优先级低于显式 `queryOverride`。
   * 总线用它取本地投影里已被 `label_refined` 更新的 `task.query`。
   */
  readonly queryForCandidate?: (candidate: NativeSettledCandidate) => string | undefined;
}

export type SettleNativeCandidateOutcome =
  | {
      readonly kind: 'recorded';
      readonly task: PersistedBackgroundTaskV2;
      readonly attemptId: string;
      readonly summary: string;
      readonly query: string;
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
  const explicitQuery = typeof options?.queryOverride === 'string'
    ? options.queryOverride.trim()
    : '';
  const candidateQuery = explicitQuery === ''
    ? (options?.queryForCandidate?.(candidate) ?? '').trim()
    : '';
  const queryOverride = explicitQuery !== '' ? explicitQuery : candidateQuery;
  const bindingRefined = trimmed(attempt.binding?.refinedQuery);
  const resultQuery = queryOverride !== ''
    ? queryOverride
    : (bindingRefined !== '' ? bindingRefined : candidate.task.query);
  let outcome: RecordResultV2Outcome;
  try {
    outcome = ledger.recordResult(
      candidate.task.taskId,
      candidate.attemptId,
      {
        attemptId: candidate.attemptId,
        status: event.status,
        summary,
        ...(resultQuery === '' ? {} : { query: resultQuery }),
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
    query: resultQuery,
    ...(attempt.binding?.childId === undefined
      ? {}
      : { bindingChildId: attempt.binding.childId }),
  };
}

/**
 * 原生失败结算后的幂等中文失败播报入队（S2-4）。
 * 仅对本进程代次、活跃未取代、非静默、已落 `failed` 且尚无 Outbox 公告的尝试生效。
 *
 * 归属判定完全复用 {@link toAwaitingSpeechCandidate}（Phase A 已落终态、正等正文），
 * Outbox 的 `sourceRefs` 即消费标记：已有公告或 `speechEnqueued` 时幂等返回 `null`，
 * 绝不重复入队。真实失败细节只进 `rawDetail`/日志，播报正文恒为分类后的中文。
 */
export function enqueueNativeFailureFallback(
  ledger: BackgroundTaskLedgerV2,
  ref: AttemptRef,
  detail?: unknown,
): PersistedAnnouncement | null {
  try {
    const task = ledger.get(ref.taskId);
    if (task === undefined) return null;
    const attempt = task.attempts.find((entry) => entry.attemptId === ref.attemptId);
    if (attempt === undefined) return null;
    const coveredRefs = outboxHasSourceRef(ledger.outbox, ref)
      ? new Set<string>([attemptRefKey(ref)])
      : new Set<string>();
    const candidate = toAwaitingSpeechCandidate(
      task,
      attempt,
      ledger.processEpoch,
      coveredRefs,
      false,
    );
    if (candidate === null || candidate.status !== 'failed') return null;
    const classified = classifyBackendError(
      detail ?? attempt.result?.summary,
    );
    return ledger.outbox.enqueue({
      sourceRefs: [{ taskId: candidate.taskId, attemptId: candidate.attemptId }],
      payload: {
        speech: classified.userSpeech,
        ...(candidate.query === '' ? {} : { query: candidate.query }),
      },
    });
  } catch {
    // 并发冲突、账本只读或任何底层异常：失败回退永远不能反过来打断主流程。
    return null;
  }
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
  allowSupersededContinuableUnknown = false,
): boolean {
  const activeChildId = active.binding?.childId;
  const continuable = active.binding?.kind === 'continuable_subagent';
  for (const other of task.attempts) {
    if (other.attemptId === active.attemptId) continue;
    if (isTerminalAttemptState(other.state)) continue;
    if (other.supersededBy === undefined) return false;
    if (allowSupersededContinuableUnknown && continuable && other.state === 'unknown') {
      continue;
    }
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
  return findNativeCandidates(ledger, event, false);
}

/**
 * 宿主原生取消事件能唯一落到的运行中执行。
 *
 * 与结算不同：可续作子代理从 `unknown` 续作后，旧 attempt 必然是 `unknown` 且已被
 * 新 attempt 取代；宿主对该 child 的取消天然作用于当前活动续作，不构成归属歧义。
 * 跨任务仍强制严格唯一。
 */
export function findNativeCancelledCandidates(
  ledger: BackgroundTaskLedgerV2,
  event: Pick<HostSettledEvent, 'targetId' | 'kind'>,
): readonly NativeSettledCandidate[] {
  return findNativeCandidates(ledger, event, true);
}

/**
 * 账本里是否已有一条目标匹配、且当前活跃尝试就是 `cancelled` 的记录。
 *
 * 用于识别「宿主原生取消迟到」：目标早已被用户取消并闭环，晚到的原生取消
 * 只应审计，不能再当成早到事件暂存到未绑定收件箱。只认当前活跃、未取代、
 * 同进程代次且 `delegated=true` 的尝试，避免跨代次或历史尝试误判。
 */
export function hasCancelledAttemptForTarget(
  ledger: BackgroundTaskLedgerV2,
  event: Pick<HostSettledEvent, 'targetId' | 'kind'>,
): boolean {
  const targetId = event.targetId.trim();
  if (targetId === '') return false;
  for (const task of ledger.list()) {
    const active = task.attempts.find((entry) => entry.attemptId === task.activeAttemptId);
    if (active === undefined) continue;
    if (active.supersededBy !== undefined) continue;
    if (active.processEpoch !== ledger.processEpoch) continue;
    if (active.state !== 'cancelled') continue;
    const binding = active.binding;
    if (binding === undefined || binding.delegated !== true) continue;
    if (binding.kind !== event.kind) continue;
    if (binding.asyncTargetId !== targetId) continue;
    return true;
  }
  return false;
}

function findNativeCandidates(
  ledger: BackgroundTaskLedgerV2,
  event: Pick<HostSettledEvent, 'targetId' | 'kind'>,
  allowSupersededContinuableUnknown: boolean,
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
    if (!otherAttemptsAllowTargetMatch(
      task,
      active,
      event.targetId,
      allowSupersededContinuableUnknown,
    )) {
      continue;
    }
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
  return isUniqueChildTarget(ledger, attempt, false);
}

/** 原生取消专用唯一性校验：跨任务仍严格唯一，允许可续作子代理同任务内已取代的 `unknown` 历史尝试。 */
export function isUniqueChildTargetForCancel(
  ledger: BackgroundTaskLedgerV2,
  attempt: PersistedAttemptV2,
): boolean {
  return isUniqueChildTarget(ledger, attempt, true);
}

function isUniqueChildTarget(
  ledger: BackgroundTaskLedgerV2,
  attempt: PersistedAttemptV2,
  allowSupersededContinuableUnknown: boolean,
): boolean {
  const key = attempt.binding?.childId ?? attempt.binding?.asyncTargetId;
  if (key === undefined || key === '') return false;
  const continuable = attempt.binding?.kind === 'continuable_subagent';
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
      if (
        allowSupersededContinuableUnknown
        && continuable
        && entry.supersededBy !== undefined
        && entry.state === 'unknown'
      ) {
        continue;
      }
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
 * - 原生 settled 先把执行终态写入共享账本（`enqueue: false`）；
 * - 自发轮正文到达时按真实 `sourceRefs` 入队 Outbox（Phase B）；Outbox 本身即消费标记。
 *
 * 待播尝试完全由账本推导，离线（无播报口）与重连（有播报口）走同一套归属判据，
 * 绝不按文本重合或 FIFO 猜。
 */
function resolveOfflineAttemptQuery(
  task: PersistedBackgroundTaskV2,
  attempt: PersistedAttemptV2 | undefined,
  incomingQuery: string,
): string {
  const bindingRefined = trimmed(attempt?.binding?.refinedQuery);
  if (bindingRefined !== '') return bindingRefined;
  const phaseAQuery = trimmed(attempt?.result?.query);
  if (phaseAQuery !== '' && phaseAQuery !== task.query) return phaseAQuery;
  const incoming = trimmed(incomingQuery);
  if (incoming !== '') return incoming;
  return phaseAQuery || task.query;
}

function combineOfflineBatchQueries(queries: readonly string[]): string {
  const seen = new Set<string>();
  const out: string[] = [];
  for (const raw of queries) {
    const text = raw.trim();
    if (text === '' || seen.has(text)) continue;
    seen.add(text);
    out.push(text);
  }
  return out.join('；');
}

export class LedgerSpontaneousSettlement {
  private readonly log: (line: string) => void;

  constructor(options?: { readonly log?: (line: string) => void }) {
    this.log = options?.log ?? (() => {});
  }

  /**
   * 宿主原生终局事件：落执行终态并返回是否成功入账。
   *
   * 仅在恰好一条本进程代次、未取代、running、`delegated=true`、目标与类型全匹配、
   * 且 child/target 在账本里唯一的执行上生效；0 条、歧义或 `deferred`（取消待决）
   * 都只审计。
   */
  recordNativeSettled(
    ledger: BackgroundTaskLedgerV2,
    event: HostSettledEvent,
    options?: Pick<SettleNativeCandidateOptions, 'queryOverride'>,
  ): boolean {
    const targetId = typeof event.targetId === 'string' ? event.targetId.trim() : '';
    const queryOverride = options?.queryOverride;
    const outcome = settleNativeCandidateToLedger(ledger, event, {
      requireUniqueInLedger: true,
      ...(queryOverride === undefined ? {} : { queryOverride }),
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
    // S3-6：调用方已拿到 label_refined 后的主任务查询时优先用它；缺省保持账本原值。
    const queryOverride = typeof input.query === 'string' ? input.query.trim() : '';
    const queryFor = (fallback: string): string => queryOverride !== '' ? queryOverride : fallback;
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
        queryOverride,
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
      const awaiting = findAwaitingSpeechCandidates(ledger, { targetId: target });
      if (running.length === 0 && awaiting.length === 0) {
        const silentOnly = findAwaitingSpeechCandidates(ledger, {
          targetId: target,
          includeSilent: true,
        });
        if (silentOnly.length > 0) {
          this.log(`  自发    静默原生结算目标 ${target}（不入队）`);
          return;
        }
      }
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
            resultFor(
              task.activeAttemptId,
              resolveOfflineAttemptQuery(task, attempt, queryOverride),
              status,
            ),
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
      const settled = awaiting[0];
      if (settled === undefined) return;
      if (!isUniqueChildTargetInLedger(ledger, settled.attempt)) {
        this.log(
          `  自发    离线结算目标 ${target} 的 child/target 在账本中不唯一，仅审计（不猜测）`,
        );
        return;
      }
      this.enqueueNativeSettledSpeech(
        ledger,
        settled.task,
        target,
        this.noticeIdFor(summary, metaNoticeId, target, true),
        speech,
        emotion,
        queryOverride,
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
        const awaiting = findAwaitingSpeechCandidates(ledger, { targetId: target });
        if (running.length === 0 && awaiting.length === 0) {
          const silentOnly = findAwaitingSpeechCandidates(ledger, {
            targetId: target,
            includeSilent: true,
          });
          if (silentOnly.length > 0) continue;
        }
        if (running.length + awaiting.length !== 1) {
          this.log(
            `  自发    离线合批目标 ${target} 对应 ${running.length} 条运行中与 ${awaiting.length} 条待播正文执行，仅审计（不猜测）`,
          );
          return;
        }
        const task = running[0] ?? awaiting[0]?.task;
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
      const batchQueries: string[] = [];
      const recordedNoticeIds: string[] = [];
      let allRecordedHaveNoticeId = true;
      for (const match of matches) {
        const matchAttempt = match.task.attempts.find(
          (entry) => entry.attemptId === match.attemptId,
        );
        const matchQuery = resolveOfflineAttemptQuery(match.task, matchAttempt, '');
        if (match.state === 'settled') {
          // Phase B：执行终态已由原生 settled 落账，直接按账本推导结果入队。
          if (!match.task.silent) {
            sourceRefs.push({ taskId: match.task.taskId, attemptId: match.attemptId });
            if (matchQuery !== '') batchQueries.push(matchQuery);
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
              matchQuery !== '' ? matchQuery : queryFor(match.task.query),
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
            const resolved = matchQuery !== '' ? matchQuery : queryFor(match.task.query);
            if (resolved !== '') batchQueries.push(resolved);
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
        this.log('  自发    离线合批没有可入队的 sourceRefs，仅审计');
        return;
      }
      const batchKey = buildBatchIdempotencyKey(recordedNoticeIds, allRecordedHaveNoticeId);
      const combinedQuery = combineOfflineBatchQueries(batchQueries);
      try {
        enqueueWithConflictScope(ledger.outbox, {
          sourceRefs,
          payload: {
            speech,
            ...(emotion === '' ? {} : { emotion }),
            ...(combinedQuery === '' ? {} : { query: combinedQuery }),
          },
          ...(batchKey === undefined ? {} : { idempotencyKey: batchKey }),
        });
        this.log(`  自发    离线合批结算 ${sourceRefs.length} 条 → 已入队`);
      } catch (error) {
        this.log(`  自发    ✗ 离线合批播报入队失败：${describeError(error)}`);
      }
      return;
    }

    // 场景 D：任务类通知但没有任何可核验目标——只审计。
    this.log('  自发    当前离线终局通知缺少可归属的宿主目标，仅审计');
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
      readonly queryOverride: string;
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
      queryOverride,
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
        if (!isAttemptAwaitingSpeech(
          ledger,
          { taskId, attemptId },
          { includeSilent: true },
        )) {
          this.log(
            `  自发    离线信封目标已终态但不在账本待播推导中 ${taskId}:${attemptId}，仅审计`,
          );
          return;
        }
        if (task.silent) {
          this.log(`  自发    离线信封原生预结算静默任务 ${taskId}:${attemptId} 不播报`);
          return;
        }
        const effectiveQuery = resolveOfflineAttemptQuery(task, attempt, queryOverride);
        enqueueWithConflictScope(ledger.outbox, {
          sourceRefs: [{ taskId, attemptId }],
          payload: {
            speech,
            ...(emotion === '' ? {} : { emotion }),
            ...(effectiveQuery === '' ? {} : { query: effectiveQuery }),
          },
          ...(noticeId === '' ? {} : { idempotencyKey: noticeId }),
        });
        this.log(`  自发    离线信封原生预结算正文入队 ${taskId}:${attemptId}`);
        return;
      }

      if (attempt.state !== 'running' && attempt.state !== 'unknown') {
        this.log(`  自发    离线信封不匹配 ${taskId}:${attemptId}，仅审计`);
        return;
      }
      const status = resolveEvidenceStatus(meta, bindingTarget);
      const resultQuery = resolveOfflineAttemptQuery(task, attempt, queryOverride);
      const outcome = recordResultWithConflictScope(ledger, taskId, attemptId, {
        attemptId,
        status,
        summary: speech,
        speech,
        ...(emotion === '' ? {} : { emotion }),
        ...(resultQuery.trim() === '' ? {} : { query: resultQuery }),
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

  /** 场景 B 的 Phase B：仅消费账本推导出的原生预结算正文。 */
  private enqueueNativeSettledSpeech(
    ledger: BackgroundTaskLedgerV2,
    task: PersistedBackgroundTaskV2,
    targetId: string,
    noticeId: string,
    speech: string,
    emotion: string,
    queryOverride = '',
  ): void {
    if (!isAttemptAwaitingSpeech(
      ledger,
      { taskId: task.taskId, attemptId: task.activeAttemptId },
      { includeSilent: true },
    )) {
      this.log(`  自发    离线正文目标 ${targetId} 不在账本待播推导中，仅审计`);
      return;
    }
    if (task.silent) {
      this.log(`  自发    原生预结算静默任务 ${task.taskId}:${task.activeAttemptId} 不播报`);
      return;
    }
    const activeAttempt = task.attempts.find((entry) => entry.attemptId === task.activeAttemptId);
    const effectiveQuery = resolveOfflineAttemptQuery(task, activeAttempt, queryOverride);
    try {
      enqueueWithConflictScope(ledger.outbox, {
        sourceRefs: [{ taskId: task.taskId, attemptId: task.activeAttemptId }],
        payload: {
          speech,
          ...(emotion === '' ? {} : { emotion }),
          ...(effectiveQuery === '' ? {} : { query: effectiveQuery }),
        },
        ...(noticeId === '' ? {} : { idempotencyKey: noticeId }),
      });
      this.log(`  自发    原生预结算正文入队 ${task.taskId}:${task.activeAttemptId}`);
    } catch (error) {
      // 入队失败时 Outbox 尚未产生 sourceRef，账本推导仍可让后续正文重试。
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
}
