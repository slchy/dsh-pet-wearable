/**
 * ADR-0005：持久化后台任务账本。
 *
 * 设计边界（见 `docs/adr/0005-persistent-background-task-ledger.md`）：
 * - 追加 JSONL，每个事件同步追加并 fsync；成功追加后才推进内存视图与 `ledgerSeq`；
 * - 打开时完整回放，忽略最后一条不完整行，但完整坏行一律打开失败；
 * - 同目录 `<file>.lock` 用预写完整内容 + fsync + 原子硬链接发布，任何既有锁都拒绝；
 * - reducer 只接受合法状态迁移，任务/尝试/结果/投递身份必须逐层一致。
 *
 * 这里没有自动重试、定时清理、stale 锁接管或多实例租约；锁只守护单写者文件完整性。
 */
import { randomUUID } from 'node:crypto';
import {
  appendFileSync,
  existsSync,
  linkSync,
  mkdirSync,
  readFileSync,
  renameSync,
  rmSync,
  statSync,
  truncateSync,
  unlinkSync,
  writeFileSync,
} from 'node:fs';
import { hostname } from 'node:os';
import { dirname } from 'node:path';
import type { AnnounceStore } from './announce-store.ts';
import type { BackgroundTaskSource } from './providers.ts';

export type PersistentAttemptState = 'queued' | 'running' | 'completed' | 'failed' | 'cancelled' | 'unknown';
export type PersistentHandoffKind = 'job' | 'continuable_subagent';
export type DeliveryOutcome = 'spoken' | 'interrupted' | 'dropped';

export interface PersistedResult {
  readonly attemptId: string;
  readonly status: 'completed' | 'failed';
  readonly summary: string;
  readonly verbatim?: string;
  readonly speech?: string;
  readonly emotion?: string;
  readonly canonicalUser?: string;
  readonly query?: string;
}

export interface PersistedDelivery {
  readonly deliveryId: string;
  readonly state: 'pending' | 'spoken' | 'interrupted' | 'dropped' | 'silent';
  readonly attemptId: string;
  readonly updatedSeq: number;
}

export interface PersistedAttempt {
  readonly attemptId: string;
  readonly state: PersistentAttemptState;
  readonly cancelRequested?: boolean;
  readonly asyncTargetId?: string;
  readonly handoff?: PersistentHandoffKind;
  readonly delegated?: boolean;
  readonly childId?: string;
  readonly childLabel?: string;
  readonly childCreatedAt?: number;
  readonly parentSessionId?: string;
  readonly dshSessionId?: string;
  readonly processEpoch: string;
  readonly supersededBy?: string;
  readonly deferredResult?: PersistedResult;
  readonly result?: PersistedResult;
  readonly delivery?: PersistedDelivery;
}

export interface PersistedBackgroundTask {
  readonly taskId: string;
  readonly activeAttemptId: string;
  readonly query: string;
  readonly source: BackgroundTaskSource;
  readonly silent: boolean;
  readonly dshSessionId?: string;
  readonly attempts: readonly PersistedAttempt[];
}

export interface ResultPayload {
  readonly result: PersistedResult;
  readonly deliveryId: string;
  readonly deliveryState: 'pending' | 'silent';
}
export interface DeferredResultPayload {
  readonly result: PersistedResult;
  readonly reason: string;
}
export interface HandoffPayload extends HandoffInput {}
export interface CancelPayload {
  readonly reason: string;
}
export interface RejectCancelPayload extends CancelPayload {
  readonly result?: PersistedResult;
  readonly deliveryId?: string;
  readonly deliveryState?: 'pending' | 'silent';
}
export interface DeliveryPayload {
  readonly deliveryId: string;
  readonly outcome: DeliveryOutcome;
}
export interface RetryPayload {
  readonly reason: string;
  readonly previousAttemptId: string;
  readonly handoff?: HandoffInput;
}
export interface UnknownPayload {
  readonly reason: string;
}
export interface CreatedPayload {
  readonly task: PersistedBackgroundTask;
}
export interface StartedPayload {
  readonly delegated?: false;
}
export interface PrunedPayload {
  readonly reason?: string;
}

export interface LedgerPayloadByType {
  readonly 'task.created': CreatedPayload;
  readonly 'attempt.started': StartedPayload;
  readonly 'attempt.handoff': HandoffPayload;
  readonly 'attempt.result': ResultPayload;
  readonly 'attempt.result_deferred': DeferredResultPayload;
  readonly 'attempt.recovered_unknown': UnknownPayload;
  readonly 'attempt.unknown': UnknownPayload;
  readonly 'attempt.cancel_requested': CancelPayload;
  readonly 'attempt.cancel_rejected': RejectCancelPayload;
  readonly 'attempt.cancelled': CancelPayload;
  readonly 'attempt.retry_started': RetryPayload;
  readonly 'delivery.spoken': DeliveryPayload;
  readonly 'delivery.interrupted': DeliveryPayload;
  readonly 'delivery.dropped': DeliveryPayload;
  readonly 'task.pruned': PrunedPayload;
}

export type TaskLedgerEventType = keyof LedgerPayloadByType;
export interface TaskLedgerEvent<T extends TaskLedgerEventType = TaskLedgerEventType> {
  readonly schema: 1;
  readonly ledgerSeq: number;
  readonly type: T;
  readonly taskId: string;
  readonly attemptId: string;
  readonly processEpoch: string;
  readonly payload: LedgerPayloadByType[T];
}

export interface CreateTaskInput {
  readonly taskId?: string;
  readonly attemptId?: string;
  readonly query: string;
  readonly source: BackgroundTaskSource;
  readonly silent: boolean;
  readonly dshSessionId?: string;
}
export interface HandoffInput {
  readonly kind: PersistentHandoffKind;
  readonly asyncTargetId: string;
  readonly delegated: boolean;
  readonly childId?: string;
  readonly childLabel?: string;
  readonly childCreatedAt?: number;
  readonly parentSessionId?: string;
  readonly dshSessionId?: string;
}
export interface TaskLedgerFilter {
  readonly state?: PersistentAttemptState;
  readonly canContinue?: boolean;
  readonly includePruned?: boolean;
}
export interface PendingDelivery {
  readonly task: PersistedBackgroundTask;
  readonly attempt: PersistedAttempt;
  readonly result: PersistedResult;
  readonly delivery: PersistedDelivery;
}
export interface TaskResultEnvelope {
  readonly taskId: string;
  readonly attemptId: string;
  readonly childId: string;
  readonly body: string;
}

export interface BackgroundTaskLedger {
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
  listPendingDeliveries(): readonly PendingDelivery[];
  canContinue(taskId: string, attemptId?: string): boolean;
  requestCancel(taskId: string, attemptId: string, reason: string): boolean;
  rejectCancel(taskId: string, attemptId: string, reason: string):
    { readonly outcome: 'rejected'; readonly result?: PersistedResult; readonly deliveryId?: string };
  confirmCancelled(taskId: string, attemptId: string): void;
  retry(taskId: string, reason: string): { taskId: string; attemptId: string };
  prune(taskId: string): void;
}

// ---------------------------------------------------------------- 内部常量与值校验

const EVENT_TYPES: ReadonlySet<string> = new Set<TaskLedgerEventType>([
  'task.created',
  'attempt.started',
  'attempt.handoff',
  'attempt.result',
  'attempt.result_deferred',
  'attempt.recovered_unknown',
  'attempt.unknown',
  'attempt.cancel_requested',
  'attempt.cancel_rejected',
  'attempt.cancelled',
  'attempt.retry_started',
  'delivery.spoken',
  'delivery.interrupted',
  'delivery.dropped',
  'task.pruned',
]);

const ATTEMPT_STATES: ReadonlySet<string> = new Set<PersistentAttemptState>([
  'queued',
  'running',
  'completed',
  'failed',
  'cancelled',
  'unknown',
]);

const SOURCES: ReadonlySet<string> = new Set<BackgroundTaskSource>([
  'tool_call',
  'early_rule',
  'image',
  'memory_silent',
  'dsh_background',
]);

const DELIVERY_STATES: ReadonlySet<string> = new Set([
  'pending',
  'spoken',
  'interrupted',
  'dropped',
  'silent',
]);

const RETRYABLE_STATES: ReadonlySet<PersistentAttemptState> = new Set<PersistentAttemptState>([
  'unknown',
  'completed',
  'failed',
  'cancelled',
]);

const ACTIVE_EXECUTION_STATES: ReadonlySet<PersistentAttemptState> = new Set<PersistentAttemptState>([
  'queued',
  'running',
]);

const CANCELABLE_STATES: ReadonlySet<PersistentAttemptState> = new Set<PersistentAttemptState>([
  'queued',
  'running',
  'unknown',
]);

// `task.created` 只描述“尚未执行”的初始 attempt。即使这些字段取 false/undefined，
// 事件的载荷里也不得出现它们（S13.2 / R2-H10）。
const FORBIDDEN_CREATED_ATTEMPT_FIELDS: readonly string[] = [
  'delegated',
  'cancelRequested',
  'deferredResult',
  'result',
  'delivery',
  'supersededBy',
];

// `attempt.retry_started` 只允许这三项载荷；新 attempt 的全部状态由 reducer 从
// 旧 attempt 的已持久化 descriptor 复制，不允许事件自带结果/投递/取消意图。
const RETRY_PAYLOAD_FIELDS: ReadonlySet<string> = new Set([
  'reason',
  'previousAttemptId',
  'handoff',
]);

function fail(message: string): never {
  throw new Error(`background task ledger: ${message}`);
}

function isMissingPath(error: unknown): boolean {
  return error instanceof Error && (error as NodeJS.ErrnoException).code === 'ENOENT';
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function requireString(value: unknown, field: string): string {
  if (typeof value !== 'string' || value === '') {
    fail(`${field} must be a non-empty string`);
  }
  return value;
}

function optionalString(value: unknown, field: string): string | undefined {
  if (value === undefined) {
    return undefined;
  }
  if (typeof value !== 'string' || value === '') {
    fail(`${field} must be a non-empty string when present`);
  }
  return value;
}

function optionalDisplayString(value: unknown, field: string): string | undefined {
  if (value === undefined || value === '') {
    return undefined;
  }
  if (typeof value !== 'string') {
    fail(`${field} must be a string when present`);
  }
  return value;
}

function requireBoolean(value: unknown, field: string): boolean {
  if (typeof value !== 'boolean') {
    fail(`${field} must be a boolean`);
  }
  return value;
}

function optionalBoolean(value: unknown, field: string): boolean | undefined {
  if (value === undefined) {
    return undefined;
  }
  return requireBoolean(value, field);
}

function optionalNumber(value: unknown, field: string): number | undefined {
  if (value === undefined) {
    return undefined;
  }
  if (typeof value !== 'number' || !Number.isFinite(value)) {
    fail(`${field} must be a finite number`);
  }
  return value;
}

function requireSeq(value: unknown, field: string): number {
  if (typeof value !== 'number' || !Number.isSafeInteger(value) || value <= 0) {
    fail(`${field} must be a positive safe integer`);
  }
  return value;
}

function deliveryIdOf(taskId: string, attemptId: string): string {
  return `${taskId}:${attemptId}`;
}

function expectedDeliveryState(task: PersistedBackgroundTask): 'pending' | 'silent' {
  return task.silent ? 'silent' : 'pending';
}

function hasUnknownTarget(attempt: PersistedAttempt): boolean {
  if (attempt.handoff === undefined || attempt.asyncTargetId === undefined) {
    return false;
  }
  if (attempt.handoff === 'continuable_subagent' && attempt.childId === undefined) {
    return false;
  }
  return true;
}

function attemptCanContinue(task: PersistedBackgroundTask, attempt: PersistedAttempt): boolean {
  if (task.activeAttemptId !== attempt.attemptId) return false;
  if (attempt.supersededBy !== undefined) return false;
  if (attempt.state !== 'unknown') return false;
  if (attempt.handoff !== 'continuable_subagent') return false;
  return attempt.childId !== undefined
    && attempt.asyncTargetId !== undefined
    && attempt.parentSessionId !== undefined
    && attempt.dshSessionId !== undefined;
}

function hasContinuationIndex(task: PersistedBackgroundTask): boolean {
  return task.attempts.some((attempt) => attempt.handoff === 'continuable_subagent'
    && (attempt.childId !== undefined || attempt.asyncTargetId !== undefined
      || attempt.parentSessionId !== undefined));
}

function canPruneTask(task: PersistedBackgroundTask): boolean {
  const active = task.attempts.find((attempt) => attempt.attemptId === task.activeAttemptId);
  if (active === undefined) return false;
  if (ACTIVE_EXECUTION_STATES.has(active.state)) return false;
  if (task.attempts.some((attempt) => attempt.delivery?.state === 'pending')) return false;
  if (hasContinuationIndex(task)) return false;
  return true;
}

function requireTask(view: ReadonlyMap<string, PersistedBackgroundTask>, taskId: string): PersistedBackgroundTask {
  const task = view.get(taskId);
  if (task === undefined) {
    fail(`unknown task ${taskId}`);
  }
  return task;
}

function requireAttempt(task: PersistedBackgroundTask, attemptId: string): PersistedAttempt {
  const attempt = task.attempts.find((entry) => entry.attemptId === attemptId);
  if (attempt === undefined) {
    fail(`unknown attempt ${task.taskId}:${attemptId}`);
  }
  return attempt;
}

function replaceAttempt(task: PersistedBackgroundTask, next: PersistedAttempt): PersistedBackgroundTask {
  return {
    ...task,
    attempts: task.attempts.map((attempt) => (attempt.attemptId === next.attemptId ? next : attempt)),
  };
}

function copyResult(value: unknown): PersistedResult {
  if (!isRecord(value)) fail('result must be an object');
  const status = value.status as PersistedResult['status'];
  if (status !== 'completed' && status !== 'failed') {
    fail('result.status must be completed or failed');
  }
  if (typeof value.summary !== 'string') {
    fail('result.summary must be a string');
  }
  const summary = value.summary;
  const attemptId = requireString(value.attemptId, 'result.attemptId');
  const verbatim = optionalDisplayString(value.verbatim, 'result.verbatim');
  const speech = optionalDisplayString(value.speech, 'result.speech');
  const emotion = optionalDisplayString(value.emotion, 'result.emotion');
  const canonicalUser = optionalDisplayString(value.canonicalUser, 'result.canonicalUser');
  const query = optionalDisplayString(value.query, 'result.query');
  return {
    attemptId,
    status,
    summary,
    ...(verbatim === undefined ? {} : { verbatim }),
    ...(speech === undefined ? {} : { speech }),
    ...(emotion === undefined ? {} : { emotion }),
    ...(canonicalUser === undefined ? {} : { canonicalUser }),
    ...(query === undefined ? {} : { query }),
  };
}

function sameResult(left: PersistedResult, right: PersistedResult): boolean {
  return left.attemptId === right.attemptId
    && left.status === right.status
    && left.summary === right.summary
    && left.verbatim === right.verbatim
    && left.speech === right.speech
    && left.emotion === right.emotion
    && left.canonicalUser === right.canonicalUser
    && left.query === right.query;
}

function copyDelivery(value: unknown): PersistedDelivery {
  if (!isRecord(value)) fail('delivery must be an object');
  if (typeof value.state !== 'string' || !DELIVERY_STATES.has(value.state)) {
    fail('delivery.state is invalid');
  }
  const deliveryId = requireString(value.deliveryId, 'delivery.deliveryId');
  const attemptId = requireString(value.attemptId, 'delivery.attemptId');
  const updatedSeq = requireSeq(value.updatedSeq, 'delivery.updatedSeq');
  return {
    deliveryId,
    state: value.state as PersistedDelivery['state'],
    attemptId,
    updatedSeq,
  };
}

function copyAttempt(value: unknown): PersistedAttempt {
  if (!isRecord(value)) fail('attempt must be an object');
  const attemptId = requireString(value.attemptId, 'attempt.attemptId');
  if (typeof value.state !== 'string' || !ATTEMPT_STATES.has(value.state)) {
    fail(`attempt ${attemptId} has an invalid state`);
  }
  const state = value.state as PersistentAttemptState;
  const processEpoch = requireString(value.processEpoch, 'attempt.processEpoch');
  const cancelRequested = optionalBoolean(value.cancelRequested, 'attempt.cancelRequested');
  const asyncTargetId = optionalString(value.asyncTargetId, 'attempt.asyncTargetId');
  const handoffText = optionalString(value.handoff, 'attempt.handoff');
  if (handoffText !== undefined && handoffText !== 'job' && handoffText !== 'continuable_subagent') {
    fail(`attempt ${attemptId} has an invalid handoff`);
  }
  const handoff = handoffText as PersistentHandoffKind | undefined;
  const delegated = optionalBoolean(value.delegated, 'attempt.delegated');
  const childId = optionalString(value.childId, 'attempt.childId');
  const childLabel = optionalDisplayString(value.childLabel, 'attempt.childLabel');
  const childCreatedAt = optionalNumber(value.childCreatedAt, 'attempt.childCreatedAt');
  const parentSessionId = optionalString(value.parentSessionId, 'attempt.parentSessionId');
  const dshSessionId = optionalString(value.dshSessionId, 'attempt.dshSessionId');
  const supersededBy = optionalString(value.supersededBy, 'attempt.supersededBy');
  const deferredResult = value.deferredResult === undefined ? undefined : copyResult(value.deferredResult);
  const result = value.result === undefined ? undefined : copyResult(value.result);
  const delivery = value.delivery === undefined ? undefined : copyDelivery(value.delivery);
  if (deferredResult !== undefined && deferredResult.attemptId !== attemptId) {
    fail(`attempt ${attemptId} has a deferred result for another attempt`);
  }
  if (result !== undefined && result.attemptId !== attemptId) {
    fail(`attempt ${attemptId} has a result for another attempt`);
  }
  if (result !== undefined && state !== result.status) {
    fail(`attempt ${attemptId} state does not match its result`);
  }
  if (delivery !== undefined) {
    if (delivery.attemptId !== attemptId) {
      fail(`attempt ${attemptId} has a delivery for another attempt`);
    }
    if (result === undefined) {
      fail(`attempt ${attemptId} has a delivery without a result`);
    }
  }
  return {
    attemptId,
    state,
    processEpoch,
    ...(cancelRequested ? { cancelRequested: true } : {}),
    ...(asyncTargetId === undefined ? {} : { asyncTargetId }),
    ...(handoff === undefined ? {} : { handoff }),
    ...(delegated ? { delegated: true } : {}),
    ...(childId === undefined ? {} : { childId }),
    ...(childLabel === undefined ? {} : { childLabel }),
    ...(childCreatedAt === undefined ? {} : { childCreatedAt }),
    ...(parentSessionId === undefined ? {} : { parentSessionId }),
    ...(dshSessionId === undefined ? {} : { dshSessionId }),
    ...(supersededBy === undefined ? {} : { supersededBy }),
    ...(deferredResult === undefined ? {} : { deferredResult }),
    ...(result === undefined ? {} : { result }),
    ...(delivery === undefined ? {} : { delivery }),
  };
}

function copyTask(value: unknown): PersistedBackgroundTask {
  if (!isRecord(value)) fail('task must be an object');
  const taskId = requireString(value.taskId, 'task.taskId');
  const activeAttemptId = requireString(value.activeAttemptId, 'task.activeAttemptId');
  if (typeof value.query !== 'string') fail('task.query must be a string');
  const query = value.query;
  if (typeof value.source !== 'string' || !SOURCES.has(value.source)) {
    fail('task.source is invalid');
  }
  const source = value.source as BackgroundTaskSource;
  if (typeof value.silent !== 'boolean') fail('task.silent must be a boolean');
  const silent = value.silent;
  const dshSessionId = optionalString(value.dshSessionId, 'task.dshSessionId');
  if (!Array.isArray(value.attempts) || value.attempts.length === 0) {
    fail('task.attempts must be a non-empty array');
  }
  for (const rawAttempt of value.attempts) {
    if (!isRecord(rawAttempt)) continue; // copyAttempt 会给出更具体的错误
    for (const field of FORBIDDEN_CREATED_ATTEMPT_FIELDS) {
      if (Object.hasOwn(rawAttempt, field)) {
        fail(`task.created attempt cannot carry ${field}`);
      }
    }
  }
  const attempts = value.attempts.map((entry) => copyAttempt(entry));
  if (new Set(attempts.map((attempt) => attempt.attemptId)).size !== attempts.length) {
    fail(`task ${taskId} contains duplicate attempts`);
  }
  const active = attempts.find((attempt) => attempt.attemptId === activeAttemptId);
  if (active === undefined) {
    fail(`task ${taskId} active attempt is missing`);
  }
  for (const attempt of attempts) {
    if (attempt.delivery !== undefined
      && attempt.delivery.deliveryId !== deliveryIdOf(taskId, attempt.attemptId)) {
      fail(`attempt ${attempt.attemptId} delivery identity does not match the task`);
    }
  }
  return {
    taskId,
    activeAttemptId,
    query,
    source,
    silent,
    ...(dshSessionId === undefined ? {} : { dshSessionId }),
    attempts,
  };
}

function copyHandoff(value: unknown): HandoffInput {
  if (!isRecord(value)) fail('handoff must be an object');
  if (value.kind !== 'job' && value.kind !== 'continuable_subagent') {
    fail('handoff.kind is invalid');
  }
  const kind = value.kind as PersistentHandoffKind;
  const asyncTargetId = requireString(value.asyncTargetId, 'handoff.asyncTargetId');
  const delegated = requireBoolean(value.delegated, 'handoff.delegated');
  const childId = optionalString(value.childId, 'handoff.childId');
  const childLabel = optionalDisplayString(value.childLabel, 'handoff.childLabel');
  const childCreatedAt = optionalNumber(value.childCreatedAt, 'handoff.childCreatedAt');
  const parentSessionId = optionalString(value.parentSessionId, 'handoff.parentSessionId');
  const dshSessionId = optionalString(value.dshSessionId, 'handoff.dshSessionId');
  if (kind === 'continuable_subagent' && childId === undefined) {
    fail('continuable_subagent handoff requires childId');
  }
  return {
    kind,
    asyncTargetId,
    delegated,
    ...(childId === undefined ? {} : { childId }),
    ...(childLabel === undefined ? {} : { childLabel }),
    ...(childCreatedAt === undefined ? {} : { childCreatedAt }),
    ...(parentSessionId === undefined ? {} : { parentSessionId }),
    ...(dshSessionId === undefined ? {} : { dshSessionId }),
  };
}

function mergeHandoff(attempt: PersistedAttempt, handoff: HandoffInput): PersistedAttempt {
  const { delegated: _delegated, ...rest } = attempt;
  return {
    ...rest,
    handoff: handoff.kind,
    asyncTargetId: handoff.asyncTargetId,
    ...(handoff.delegated ? { delegated: true } : {}),
    ...(handoff.childId === undefined ? {} : { childId: handoff.childId }),
    ...(handoff.childLabel === undefined ? {} : { childLabel: handoff.childLabel }),
    ...(handoff.childCreatedAt === undefined ? {} : { childCreatedAt: handoff.childCreatedAt }),
    ...(handoff.parentSessionId === undefined ? {} : { parentSessionId: handoff.parentSessionId }),
    ...(handoff.dshSessionId === undefined ? {} : { dshSessionId: handoff.dshSessionId }),
  };
}

function descriptorOf(attempt: PersistedAttempt): HandoffInput | undefined {
  if (attempt.handoff === undefined || attempt.asyncTargetId === undefined) {
    return undefined;
  }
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

function validateEnvelope(value: unknown): TaskLedgerEvent {
  if (!isRecord(value)) fail('event must be an object');
  if (value.schema !== 1) fail('event.schema must be 1');
  requireSeq(value.ledgerSeq, 'event.ledgerSeq');
  if (typeof value.type !== 'string' || !EVENT_TYPES.has(value.type)) {
    fail('event.type is invalid');
  }
  requireString(value.taskId, 'event.taskId');
  requireString(value.attemptId, 'event.attemptId');
  requireString(value.processEpoch, 'event.processEpoch');
  if (!isRecord(value.payload)) fail('event.payload must be an object');
  return value as unknown as TaskLedgerEvent;
}

// ---------------------------------------------------------------- reducer

function applyEvent(view: Map<string, PersistedBackgroundTask>, event: TaskLedgerEvent): void {
  const payload = event.payload as unknown as Record<string, unknown>;

  switch (event.type) {
    case 'task.created': {
      if (view.has(event.taskId)) {
        fail(`task ${event.taskId} already exists`);
      }
      const task = copyTask(payload['task']);
      if (task.taskId !== event.taskId) fail('task.created taskId mismatch');
      if (task.activeAttemptId !== event.attemptId) fail('task.created active attempt mismatch');
      if (task.attempts.length !== 1) fail('task.created must contain exactly one attempt');
      const attempt = task.attempts[0];
      if (attempt === undefined || attempt.state !== 'queued') {
        fail('task.created attempt must be queued');
      }
      if (attempt.processEpoch !== event.processEpoch) {
        fail('task.created attempt process epoch mismatch');
      }
      view.set(task.taskId, task);
      return;
    }

    case 'attempt.started': {
      if (payload['delegated'] !== undefined && payload['delegated'] !== false) {
        fail('attempt.started cannot mark delegated');
      }
      const task = requireTask(view, event.taskId);
      if (task.activeAttemptId !== event.attemptId) fail('attempt.started requires the active attempt');
      const current = requireAttempt(task, event.attemptId);
      if (current.state !== 'queued') fail('attempt.started requires queued');
      if (current.supersededBy !== undefined) fail('attempt.started cannot revive a superseded attempt');
      view.set(task.taskId, replaceAttempt(task, { ...current, state: 'running' }));
      return;
    }

    case 'attempt.handoff': {
      const task = requireTask(view, event.taskId);
      if (task.activeAttemptId !== event.attemptId) fail('attempt.handoff requires the active attempt');
      const current = requireAttempt(task, event.attemptId);
      if (current.state !== 'running') fail('attempt.handoff requires running');
      if (current.result !== undefined || current.delivery !== undefined || current.deferredResult !== undefined) {
        fail('attempt.handoff cannot change a settled attempt');
      }
      const handoff = copyHandoff(payload);
      if (current.handoff !== undefined) {
        if (current.handoff !== handoff.kind) fail('attempt.handoff kind cannot change');
        if (current.asyncTargetId !== undefined && current.asyncTargetId !== handoff.asyncTargetId) {
          fail('attempt.handoff target cannot change');
        }
        if (current.childId !== undefined && handoff.childId !== undefined
          && current.childId !== handoff.childId) {
          fail('attempt.handoff child cannot change');
        }
        if (current.parentSessionId !== undefined && handoff.parentSessionId !== undefined
          && current.parentSessionId !== handoff.parentSessionId) {
          fail('attempt.handoff parent session cannot change');
        }
        if (current.delegated === true) fail('attempt.handoff is already delegated');
      }
      view.set(task.taskId, replaceAttempt(task, mergeHandoff(current, handoff)));
      return;
    }

    case 'attempt.result': {
      const task = requireTask(view, event.taskId);
      if (task.activeAttemptId !== event.attemptId) fail('attempt.result requires the active attempt');
      const current = requireAttempt(task, event.attemptId);
      if (current.supersededBy !== undefined) fail('attempt.result cannot settle a superseded attempt');
      if (current.state !== 'running' && current.state !== 'unknown') {
        fail('attempt.result requires running or unknown');
      }
      if (current.cancelRequested === true) fail('attempt.result must be deferred while cancel is pending');
      if (current.result !== undefined || current.delivery !== undefined) {
        fail('attempt.result is already settled');
      }
      if (current.deferredResult !== undefined) fail('attempt.result cannot replace a deferred result');
      if (current.state === 'unknown' && !hasUnknownTarget(current)) {
        fail('attempt.result from unknown requires a persisted handoff target');
      }
      const result = copyResult(payload['result']);
      if (result.attemptId !== event.attemptId) fail('attempt.result result.attemptId mismatch');
      const deliveryId = requireString(payload['deliveryId'], 'attempt.result deliveryId');
      if (deliveryId !== deliveryIdOf(task.taskId, event.attemptId)) {
        fail('attempt.result deliveryId mismatch');
      }
      const deliveryState = payload['deliveryState'];
      if (deliveryState !== 'pending' && deliveryState !== 'silent') {
        fail('attempt.result deliveryState must be pending or silent');
      }
      if (deliveryState !== expectedDeliveryState(task)) {
        fail('attempt.result deliveryState does not match task silence');
      }
      const delivery: PersistedDelivery = {
        deliveryId,
        state: deliveryState,
        attemptId: event.attemptId,
        updatedSeq: event.ledgerSeq,
      };
      view.set(task.taskId, replaceAttempt(task, {
        ...current,
        state: result.status,
        result,
        delivery,
      }));
      return;
    }

    case 'attempt.result_deferred': {
      const task = requireTask(view, event.taskId);
      if (task.activeAttemptId !== event.attemptId) {
        fail('attempt.result_deferred requires the active attempt');
      }
      const current = requireAttempt(task, event.attemptId);
      if (current.supersededBy !== undefined) fail('attempt.result_deferred cannot use a superseded attempt');
      if (current.state !== 'running' && current.state !== 'unknown') {
        fail('attempt.result_deferred requires running or unknown');
      }
      if (current.cancelRequested !== true) fail('attempt.result_deferred requires a cancel request');
      if (current.result !== undefined || current.delivery !== undefined) {
        fail('attempt.result_deferred cannot follow a settled result');
      }
      if (current.deferredResult !== undefined) fail('attempt.result_deferred accepts only the first result');
      if (current.state === 'unknown' && !hasUnknownTarget(current)) {
        fail('attempt.result_deferred from unknown requires a persisted handoff target');
      }
      const result = copyResult(payload['result']);
      if (result.attemptId !== event.attemptId) fail('attempt.result_deferred result.attemptId mismatch');
      requireString(payload['reason'], 'attempt.result_deferred reason');
      view.set(task.taskId, replaceAttempt(task, { ...current, deferredResult: result }));
      return;
    }

    case 'attempt.recovered_unknown':
    case 'attempt.unknown': {
      const task = requireTask(view, event.taskId);
      if (event.type === 'attempt.unknown' && task.activeAttemptId !== event.attemptId) {
        fail('attempt.unknown requires the active attempt');
      }
      const current = requireAttempt(task, event.attemptId);
      if (current.state !== 'queued' && current.state !== 'running') {
        fail(`${event.type} requires queued or running`);
      }
      if (event.type === 'attempt.recovered_unknown' && current.processEpoch === event.processEpoch) {
        fail('attempt.recovered_unknown cannot recover the current process epoch');
      }
      requireString(payload['reason'], `${event.type} reason`);
      view.set(task.taskId, replaceAttempt(task, { ...current, state: 'unknown' }));
      return;
    }

    case 'attempt.cancel_requested': {
      const task = requireTask(view, event.taskId);
      if (task.activeAttemptId !== event.attemptId) fail('attempt.cancel_requested requires the active attempt');
      const current = requireAttempt(task, event.attemptId);
      if (!CANCELABLE_STATES.has(current.state)) fail('attempt.cancel_requested state is invalid');
      if (current.result !== undefined || current.delivery !== undefined) {
        fail('attempt.cancel_requested cannot follow a settled result');
      }
      if (current.deferredResult !== undefined) fail('attempt.cancel_requested cannot follow a deferred result');
      if (current.cancelRequested === true) fail('attempt.cancel_requested is already set');
      requireString(payload['reason'], 'attempt.cancel_requested reason');
      view.set(task.taskId, replaceAttempt(task, { ...current, cancelRequested: true }));
      return;
    }

    case 'attempt.cancel_rejected': {
      const task = requireTask(view, event.taskId);
      if (task.activeAttemptId !== event.attemptId) fail('attempt.cancel_rejected requires the active attempt');
      const current = requireAttempt(task, event.attemptId);
      if (current.cancelRequested !== true) fail('attempt.cancel_rejected requires a cancel request');
      if (current.result !== undefined || current.delivery !== undefined) {
        fail('attempt.cancel_rejected cannot follow a settled result');
      }
      requireString(payload['reason'], 'attempt.cancel_rejected reason');
      const hasResult = payload['result'] !== undefined;
      const hasDeliveryId = payload['deliveryId'] !== undefined;
      const hasDeliveryState = payload['deliveryState'] !== undefined;
      if (hasResult !== hasDeliveryId || hasResult !== hasDeliveryState) {
        fail('attempt.cancel_rejected must carry result and delivery together');
      }
      if (hasResult) {
        const result = copyResult(payload['result']);
        if (result.attemptId !== event.attemptId) fail('attempt.cancel_rejected result.attemptId mismatch');
        const deliveryId = requireString(payload['deliveryId'], 'attempt.cancel_rejected deliveryId');
        if (deliveryId !== deliveryIdOf(task.taskId, event.attemptId)) {
          fail('attempt.cancel_rejected deliveryId mismatch');
        }
        const deliveryState = payload['deliveryState'];
        if (deliveryState !== 'pending' && deliveryState !== 'silent') {
          fail('attempt.cancel_rejected deliveryState is invalid');
        }
        if (deliveryState !== expectedDeliveryState(task)) {
          fail('attempt.cancel_rejected deliveryState does not match task silence');
        }
        const deferred = current.deferredResult;
        if (deferred === undefined) fail('attempt.cancel_rejected has no deferred result to settle');
        if (!sameResult(deferred, result)) {
          fail('attempt.cancel_rejected result does not match the deferred result');
        }
        const { cancelRequested: _cancel, deferredResult: _deferred, ...rest } = current;
        view.set(task.taskId, replaceAttempt(task, {
          ...rest,
          state: result.status,
          result,
          delivery: {
            deliveryId,
            state: deliveryState,
            attemptId: event.attemptId,
            updatedSeq: event.ledgerSeq,
          },
        }));
        return;
      }
      if (current.deferredResult !== undefined) {
        fail('attempt.cancel_rejected must settle its deferred result');
      }
      const { cancelRequested: _cancel, ...rest } = current;
      view.set(task.taskId, replaceAttempt(task, rest));
      return;
    }

    case 'attempt.cancelled': {
      const task = requireTask(view, event.taskId);
      if (task.activeAttemptId !== event.attemptId) fail('attempt.cancelled requires the active attempt');
      const current = requireAttempt(task, event.attemptId);
      if (current.cancelRequested !== true) fail('attempt.cancelled requires a cancel request');
      if (!CANCELABLE_STATES.has(current.state)) fail('attempt.cancelled state is invalid');
      if (current.result !== undefined || current.delivery !== undefined) {
        fail('attempt.cancelled cannot follow a settled result');
      }
      requireString(payload['reason'], 'attempt.cancelled reason');
      const { cancelRequested: _cancel, ...rest } = current;
      view.set(task.taskId, replaceAttempt(task, { ...rest, state: 'cancelled' }));
      return;
    }

    case 'attempt.retry_started': {
      const previousAttemptId = requireString(payload['previousAttemptId'], 'attempt.retry_started previousAttemptId');
      if (previousAttemptId === event.attemptId) fail('attempt.retry_started needs a new attempt id');
      if (typeof payload['reason'] !== 'string') fail('attempt.retry_started reason must be a string');
      for (const key of Object.keys(payload)) {
        if (!RETRY_PAYLOAD_FIELDS.has(key)) {
          fail(`attempt.retry_started cannot carry ${key}`);
        }
      }
      const task = requireTask(view, event.taskId);
      if (task.activeAttemptId !== previousAttemptId) {
        fail('attempt.retry_started requires the active attempt');
      }
      const previous = requireAttempt(task, previousAttemptId);
      if (!RETRYABLE_STATES.has(previous.state)) fail('attempt.retry_started state is not retryable');
      if (previous.cancelRequested === true) fail('attempt.retry_started cannot run while cancel is pending');
      if (previous.supersededBy !== undefined) fail('attempt.retry_started cannot retry a superseded attempt');
      if (task.attempts.some((attempt) => attempt.attemptId === event.attemptId)) {
        fail('attempt.retry_started reused an attempt id');
      }
      const handoff = payload['handoff'] === undefined ? undefined : copyHandoff(payload['handoff']);
      if (previous.handoff === undefined) {
        // 旧 attempt 没有已持久化的 continuation descriptor 时，新 attempt 也不得
        // 凭空得到 handoff 或任何目标字段（S13.2 / R2-H10）。
        if (handoff !== undefined) {
          fail('attempt.retry_started cannot introduce a continuation descriptor');
        }
      } else {
        if (handoff === undefined) {
          fail('attempt.retry_started must copy the continuation descriptor');
        }
        if (handoff.delegated) fail('attempt.retry_started must not delegate during retry');
        // 只能逐字段复制旧 attempt 已持久化的 descriptor；旧 attempt 缺的字段不得补齐。
        if (handoff.kind !== previous.handoff) {
          fail('attempt.retry_started changed the handoff kind');
        }
        if (handoff.asyncTargetId !== previous.asyncTargetId) {
          fail('attempt.retry_started changed the handoff target');
        }
        if (handoff.childId !== previous.childId) {
          fail('attempt.retry_started changed the handoff child');
        }
        if (handoff.childLabel !== previous.childLabel) {
          fail('attempt.retry_started changed the handoff child label');
        }
        if (handoff.childCreatedAt !== previous.childCreatedAt) {
          fail('attempt.retry_started changed the handoff child timestamp');
        }
        if (handoff.parentSessionId !== previous.parentSessionId) {
          fail('attempt.retry_started changed the handoff parent session');
        }
        if (handoff.dshSessionId !== previous.dshSessionId) {
          fail('attempt.retry_started changed the handoff dsh session');
        }
      }
      const superseded: PersistedAttempt = { ...previous, supersededBy: event.attemptId };
      const fresh: PersistedAttempt = {
        attemptId: event.attemptId,
        state: 'queued',
        processEpoch: event.processEpoch,
        ...(previous.dshSessionId === undefined ? {} : { dshSessionId: previous.dshSessionId }),
        ...(handoff === undefined ? {} : {
          handoff: handoff.kind,
          asyncTargetId: handoff.asyncTargetId,
          ...(handoff.childId === undefined ? {} : { childId: handoff.childId }),
          ...(handoff.childLabel === undefined ? {} : { childLabel: handoff.childLabel }),
          ...(handoff.childCreatedAt === undefined ? {} : { childCreatedAt: handoff.childCreatedAt }),
          ...(handoff.parentSessionId === undefined ? {} : { parentSessionId: handoff.parentSessionId }),
          ...(handoff.dshSessionId === undefined ? {} : { dshSessionId: handoff.dshSessionId }),
        }),
      };
      view.set(task.taskId, {
        ...task,
        activeAttemptId: event.attemptId,
        attempts: [
          ...task.attempts.map((attempt) => (attempt.attemptId === previous.attemptId ? superseded : attempt)),
          fresh,
        ],
      });
      return;
    }

    case 'delivery.spoken':
    case 'delivery.interrupted':
    case 'delivery.dropped': {
      const task = requireTask(view, event.taskId);
      const current = requireAttempt(task, event.attemptId);
      const delivery = current.delivery;
      if (delivery === undefined) fail(`${event.type} requires a delivery`);
      const deliveryId = requireString(payload['deliveryId'], `${event.type} deliveryId`);
      if (deliveryId !== deliveryIdOf(task.taskId, event.attemptId)) {
        fail(`${event.type} deliveryId mismatch`);
      }
      if (delivery.deliveryId !== deliveryId) fail(`${event.type} does not match the attempt delivery`);
      const outcome = payload['outcome'];
      const expected: DeliveryOutcome = event.type === 'delivery.spoken'
        ? 'spoken'
        : event.type === 'delivery.interrupted' ? 'interrupted' : 'dropped';
      if (outcome !== expected) fail(`${event.type} outcome mismatch`);
      if (delivery.state !== 'pending') fail(`${event.type} requires a pending delivery`);
      view.set(task.taskId, replaceAttempt(task, {
        ...current,
        delivery: {
          ...delivery,
          state: expected,
          updatedSeq: event.ledgerSeq,
        },
      }));
      return;
    }

    case 'task.pruned': {
      const task = requireTask(view, event.taskId);
      if (task.activeAttemptId !== event.attemptId) fail('task.pruned requires the active attempt');
      if (payload['reason'] !== undefined && typeof payload['reason'] !== 'string') {
        fail('task.pruned reason must be a string');
      }
      if (!canPruneTask(task)) fail('task.pruned task is not prunable');
      view.delete(task.taskId);
      return;
    }

    default:
      fail('unsupported event type');
  }
}

export function reduceTaskLedger(
  events: readonly TaskLedgerEvent[],
): Readonly<Record<string, PersistedBackgroundTask>> {
  const view = new Map<string, PersistedBackgroundTask>();
  let lastSeq = 0;
  for (const raw of events) {
    const event = validateEnvelope(raw);
    if (event.ledgerSeq <= lastSeq) {
      fail('ledgerSeq must be strictly increasing');
    }
    lastSeq = event.ledgerSeq;
    applyEvent(view, event);
  }
  return Object.fromEntries(view);
}

// ---------------------------------------------------------------- 单写者锁

interface LockRecord {
  readonly processEpoch: string;
  readonly pid: number;
  readonly hostname: string;
}

function acquireLock(file: string, processEpoch: string): void {
  const lock = `${file}.lock`;
  const temp = `${lock}.tmp-${process.pid}-${randomUUID()}`;
  const record: LockRecord = { processEpoch, pid: process.pid, hostname: hostname() };
  try {
    // 先把完整内容写进同目录临时文件并 fsync，再用硬链接原子发布。这样不存在
    // “锁已出现但内容还没写完”的窗口，也不会覆盖任何既有锁。
    writeFileSync(temp, JSON.stringify(record), { encoding: 'utf8', flush: true });
    linkSync(temp, lock);
  } catch (error) {
    try {
      rmSync(temp, { force: true });
    } catch {
      // 临时文件清不掉不影响主文件；锁本身没有被替换。
    }
    const detail = error instanceof Error ? error.message : String(error);
    throw new Error(`background task ledger: cannot acquire ${lock}: ${detail}`);
  }
  try {
    rmSync(temp, { force: true });
  } catch {
    // 硬链接已经发布；残留临时文件只占一个同 inode 的名字。
  }
}

function lockBelongsTo(lock: string, processEpoch: string): boolean {
  let raw: string;
  try {
    raw = readFileSync(lock, 'utf8');
  } catch {
    return false;
  }
  let record: unknown;
  try {
    record = JSON.parse(raw);
  } catch {
    return false;
  }
  return isRecord(record) && record['processEpoch'] === processEpoch;
}

/**
 * 释放本 epoch 的锁。
 *
 * `beforeLockRemove` 只在确认锁归属后、任何删除或不可逆释放之前同步调用一次。
 * 删除采用“先原子改名到本进程独占的 claim 名，再校验 claim 内容”的方式：
 * 被 unlink 的只可能是我们自己改名拿到的文件，锁路径上后来出现的任何新锁
 * 都不会被删除。若改名拿到的其实是别人刚替换上的锁，则尽量原样放回。
 */
function releaseLock(file: string, processEpoch: string, beforeLockRemove?: () => void): void {
  const lock = `${file}.lock`;
  if (!lockBelongsTo(lock, processEpoch)) return;
  beforeLockRemove?.();
  if (!lockBelongsTo(lock, processEpoch)) return;

  const claimed = `${lock}.release-${process.pid}-${randomUUID()}`;
  try {
    renameSync(lock, claimed);
  } catch {
    // 锁已经不在了，或无法原子认领；失败关闭，不碰任何路径。
    return;
  }
  if (lockBelongsTo(claimed, processEpoch)) {
    try {
      unlinkSync(claimed);
    } catch {
      // 认领名残留不影响主文件；锁路径已经空出。
    }
    return;
  }
  // 认领到的是别人刚发布的锁：原样放回，绝不 unlink 它。
  try {
    linkSync(claimed, lock);
  } catch {
    // 锁路径又出现了新锁；保留 claimed 文件供人工核对，不能覆盖/删除新锁。
    return;
  }
  try {
    unlinkSync(claimed);
  } catch {
    // 两个名字指向同一 inode；claimed 残留只是多一个名字。
  }
}

// ---------------------------------------------------------------- 回放

interface ReplayResult {
  readonly view: Map<string, PersistedBackgroundTask>;
  readonly nextSeq: number;
  readonly truncateTo: number | undefined;
}

function replayLedger(file: string): ReplayResult {
  const view = new Map<string, PersistedBackgroundTask>();
  if (!existsSync(file)) {
    return { view, nextSeq: 1, truncateTo: undefined };
  }
  const raw = readFileSync(file);
  const lastNewline = raw.lastIndexOf(0x0a);
  const completeEnd = lastNewline < 0 ? 0 : lastNewline;
  const hasTail = lastNewline !== raw.length - 1;
  const complete = raw.subarray(0, completeEnd).toString('utf8');
  let lastSeq = 0;
  for (const line of complete.split('\n')) {
    const text = line.trim();
    if (text === '') continue;
    let parsed: unknown;
    try {
      parsed = JSON.parse(text);
    } catch (error) {
      const detail = error instanceof Error ? error.message : String(error);
      fail(`invalid JSON row: ${detail}`);
    }
    const event = validateEnvelope(parsed);
    if (event.ledgerSeq <= lastSeq) {
      fail('ledgerSeq must be strictly increasing');
    }
    lastSeq = event.ledgerSeq;
    applyEvent(view, event);
  }
  return {
    view,
    nextSeq: lastSeq + 1,
    truncateTo: hasTail ? (lastNewline < 0 ? 0 : lastNewline + 1) : undefined,
  };
}

// ---------------------------------------------------------------- 账本

export class PersistentTaskLedger implements BackgroundTaskLedger {
  static open(options: {
    readonly file: string;
    readonly processEpoch?: string;
    readonly now?: () => number;
    readonly log?: (line: string) => void;
    readonly testHooks?: {
      readonly beforeLockRemove?: () => void;
    };
  }): PersistentTaskLedger {
    const file = requireString(options.file, 'options.file');
    const processEpoch = options.processEpoch === undefined
      ? `epoch-${randomUUID()}`
      : requireString(options.processEpoch, 'options.processEpoch');
    mkdirSync(dirname(file), { recursive: true });
    acquireLock(file, processEpoch);
    try {
      const replay = replayLedger(file);
      if (replay.truncateTo !== undefined) {
        // 最后一条不完整行只可能是崩溃留下的半行；截掉后新的追加从行边界开始。
        truncateSync(file, replay.truncateTo);
      }
      return new PersistentTaskLedger(options, processEpoch, replay);
    } catch (error) {
      releaseLock(file, processEpoch);
      throw error;
    }
  }

  readonly processEpoch: string;
  private readonly file: string;
  private readonly beforeLockRemove: (() => void) | undefined;
  private view: Map<string, PersistedBackgroundTask>;
  private nextSeq: number;
  private closed = false;
  // 追加失败且无法确认文件已恢复到追加前长度时置位；此后所有写操作同步失败。
  private writeFailure: Error | undefined = undefined;

  private constructor(
    options: {
      readonly file: string;
      readonly now?: () => number;
      readonly log?: (line: string) => void;
      readonly testHooks?: {
        readonly beforeLockRemove?: () => void;
      };
    },
    processEpoch: string,
    replay: ReplayResult,
  ) {
    this.file = options.file;
    this.processEpoch = processEpoch;
    this.beforeLockRemove = options.testHooks?.beforeLockRemove;
    this.view = replay.view;
    this.nextSeq = replay.nextSeq;
  }

  create(input: CreateTaskInput): { taskId: string; attemptId: string } {
    this.assertWritable();
    if (typeof input.query !== 'string') fail('create.query must be a string');
    if (typeof input.source !== 'string' || !SOURCES.has(input.source)) fail('create.source is invalid');
    if (typeof input.silent !== 'boolean') fail('create.silent must be a boolean');
    const taskId = input.taskId === undefined
      ? `task-${randomUUID()}`
      : requireString(input.taskId, 'create.taskId');
    const attemptId = input.attemptId === undefined
      ? `attempt-${randomUUID()}`
      : requireString(input.attemptId, 'create.attemptId');
    const dshSessionId = optionalString(input.dshSessionId, 'create.dshSessionId');
    const attempt: PersistedAttempt = {
      attemptId,
      state: 'queued',
      processEpoch: this.processEpoch,
      ...(dshSessionId === undefined ? {} : { dshSessionId }),
    };
    const task: PersistedBackgroundTask = {
      taskId,
      activeAttemptId: attemptId,
      query: input.query,
      source: input.source,
      silent: input.silent,
      ...(dshSessionId === undefined ? {} : { dshSessionId }),
      attempts: [attempt],
    };
    this.appendEvent('task.created', taskId, attemptId, { task });
    return { taskId, attemptId };
  }

  start(taskId: string, attemptId: string): void {
    this.assertWritable();
    const { task, attempt } = this.requireActive(taskId, attemptId);
    if (attempt.state !== 'queued') fail('start requires a queued attempt');
    this.appendEvent('attempt.started', task.taskId, attempt.attemptId, {});
  }

  bindHandoff(taskId: string, attemptId: string, handoff: HandoffInput): void {
    this.assertWritable();
    const { task, attempt } = this.requireActive(taskId, attemptId);
    if (attempt.state !== 'running') fail('bindHandoff requires a running attempt');
    if (attempt.result !== undefined || attempt.delivery !== undefined || attempt.deferredResult !== undefined) {
      fail('bindHandoff cannot change a settled attempt');
    }
    const next = copyHandoff(handoff);
    if (attempt.handoff !== undefined) {
      if (attempt.handoff !== next.kind) fail('handoff kind cannot change');
      if (attempt.asyncTargetId !== undefined && attempt.asyncTargetId !== next.asyncTargetId) {
        fail('handoff target cannot change');
      }
      if (attempt.childId !== undefined && next.childId !== undefined
        && attempt.childId !== next.childId) {
        fail('handoff child cannot change');
      }
      if (attempt.parentSessionId !== undefined && next.parentSessionId !== undefined
        && attempt.parentSessionId !== next.parentSessionId) {
        fail('handoff parent session cannot change');
      }
    }
    if (attempt.delegated === true) {
      // 同一目标重复确认是幂等的；不能借第二次 bind 改绑任何目标字段。
      return;
    }
    const payload: HandoffPayload = next;
    this.appendEvent('attempt.handoff', task.taskId, attempt.attemptId, payload);
  }

  recordResult(taskId: string, attemptId: string, result: PersistedResult):
    | { readonly outcome: 'recorded'; readonly deliveryId: string }
    | { readonly outcome: 'deferred' } {
    this.assertWritable();
    const { task, attempt } = this.requireActive(taskId, attemptId);
    if (attempt.supersededBy !== undefined) fail('recordResult cannot settle a superseded attempt');
    if (attempt.state !== 'running' && attempt.state !== 'unknown') {
      fail('recordResult requires a running or unknown attempt');
    }
    if (attempt.result !== undefined || attempt.delivery !== undefined) {
      fail('recordResult is already settled');
    }
    if (attempt.state === 'unknown' && !hasUnknownTarget(attempt)) {
      fail('recordResult from unknown requires a persisted handoff target');
    }
    const value = copyResult(result);
    if (value.attemptId !== attemptId) fail('result.attemptId does not match the attempt');
    if (attempt.cancelRequested === true) {
      if (attempt.deferredResult !== undefined) {
        fail('recordResult accepts only the first result while cancel is pending');
      }
      this.appendEvent('attempt.result_deferred', task.taskId, attempt.attemptId, {
        result: value,
        reason: 'cancel_requested',
      });
      return { outcome: 'deferred' };
    }
    if (attempt.deferredResult !== undefined) {
      fail('recordResult cannot replace a deferred result');
    }
    const deliveryId = deliveryIdOf(task.taskId, attempt.attemptId);
    const deliveryState = expectedDeliveryState(task);
    this.appendEvent('attempt.result', task.taskId, attempt.attemptId, {
      result: value,
      deliveryId,
      deliveryState,
    });
    return { outcome: 'recorded', deliveryId };
  }

  recordDelivery(taskId: string, attemptId: string, deliveryId: string, outcome: DeliveryOutcome): void {
    this.assertWritable();
    if (outcome !== 'spoken' && outcome !== 'interrupted' && outcome !== 'dropped') {
      fail('recordDelivery outcome is invalid');
    }
    const task = this.view.get(taskId);
    if (task === undefined) fail(`unknown task ${taskId}`);
    const attempt = requireAttempt(task, attemptId);
    const delivery = attempt.delivery;
    if (delivery === undefined) fail('recordDelivery requires a result delivery');
    if (deliveryId !== deliveryIdOf(task.taskId, attempt.attemptId)) {
      fail('recordDelivery deliveryId does not match task and attempt');
    }
    if (delivery.deliveryId !== deliveryId) fail('recordDelivery does not match the attempt delivery');
    if (delivery.state === outcome) return;
    if (delivery.state !== 'pending') fail('recordDelivery requires a pending delivery');
    if (outcome === 'spoken') {
      this.appendEvent('delivery.spoken', task.taskId, attempt.attemptId, { deliveryId, outcome });
    } else if (outcome === 'interrupted') {
      this.appendEvent('delivery.interrupted', task.taskId, attempt.attemptId, { deliveryId, outcome });
    } else {
      this.appendEvent('delivery.dropped', task.taskId, attempt.attemptId, { deliveryId, outcome });
    }
  }

  markRecoveredUnknown(processEpoch: string): readonly string[] {
    this.assertWritable();
    requireString(processEpoch, 'markRecoveredUnknown.processEpoch');
    if (processEpoch !== this.processEpoch) {
      fail('markRecoveredUnknown requires the current process epoch');
    }
    const candidates: Array<{ readonly taskId: string; readonly attemptId: string }> = [];
    for (const task of this.view.values()) {
      for (const attempt of task.attempts) {
        if (attempt.processEpoch === processEpoch) continue;
        if (attempt.state !== 'queued' && attempt.state !== 'running') continue;
        candidates.push({ taskId: task.taskId, attemptId: attempt.attemptId });
      }
    }
    for (const candidate of candidates) {
      this.appendEvent('attempt.recovered_unknown', candidate.taskId, candidate.attemptId, {
        reason: 'process_epoch_changed',
      });
    }
    return candidates.map((candidate) => candidate.attemptId);
  }

  markUnknown(taskId: string, attemptId: string, reason: string): void {
    this.assertWritable();
    const { task, attempt } = this.requireActive(taskId, attemptId);
    if (attempt.state !== 'queued' && attempt.state !== 'running') {
      fail('markUnknown requires a queued or running attempt');
    }
    this.appendEvent('attempt.unknown', task.taskId, attempt.attemptId, {
      reason: requireString(reason, 'markUnknown.reason'),
    });
  }

  get(taskId: string): PersistedBackgroundTask | undefined {
    return this.view.get(taskId);
  }

  list(filter?: TaskLedgerFilter): readonly PersistedBackgroundTask[] {
    const out: PersistedBackgroundTask[] = [];
    for (const task of this.view.values()) {
      const active = task.attempts.find((attempt) => attempt.attemptId === task.activeAttemptId);
      if (filter?.state !== undefined && active?.state !== filter.state) continue;
      if (filter?.canContinue !== undefined
        && (active !== undefined && attemptCanContinue(task, active)) !== filter.canContinue) {
        continue;
      }
      out.push(task);
    }
    return out;
  }

  listPendingDeliveries(): readonly PendingDelivery[] {
    const out: PendingDelivery[] = [];
    for (const task of this.view.values()) {
      for (const attempt of task.attempts) {
        const delivery = attempt.delivery;
        const result = attempt.result;
        if (delivery?.state !== 'pending' || result === undefined) continue;
        out.push({ task, attempt, result, delivery });
      }
    }
    return out;
  }

  canContinue(taskId: string, attemptId?: string): boolean {
    const task = this.view.get(taskId);
    if (task === undefined) return false;
    const id = attemptId ?? task.activeAttemptId;
    const attempt = task.attempts.find((entry) => entry.attemptId === id);
    if (attempt === undefined) return false;
    return attemptCanContinue(task, attempt);
  }

  requestCancel(taskId: string, attemptId: string, reason: string): boolean {
    this.assertWritable();
    const task = this.view.get(taskId);
    if (task === undefined || task.activeAttemptId !== attemptId) return false;
    const attempt = task.attempts.find((entry) => entry.attemptId === attemptId);
    if (attempt === undefined) return false;
    if (attempt.result !== undefined || attempt.delivery !== undefined) return false;
    if (!CANCELABLE_STATES.has(attempt.state)) return false;
    if (attempt.cancelRequested === true) return true;
    this.appendEvent('attempt.cancel_requested', task.taskId, attempt.attemptId, {
      reason: requireString(reason, 'requestCancel.reason'),
    });
    return true;
  }

  rejectCancel(taskId: string, attemptId: string, reason: string):
    { readonly outcome: 'rejected'; readonly result?: PersistedResult; readonly deliveryId?: string } {
    this.assertWritable();
    const { task, attempt } = this.requireActive(taskId, attemptId);
    if (attempt.cancelRequested !== true) fail('rejectCancel requires a cancel request');
    if (!CANCELABLE_STATES.has(attempt.state)) fail('rejectCancel state is invalid');
    if (attempt.result !== undefined || attempt.delivery !== undefined) {
      fail('rejectCancel cannot follow a settled result');
    }
    const text = requireString(reason, 'rejectCancel.reason');
    const deferred = attempt.deferredResult;
    if (deferred === undefined) {
      this.appendEvent('attempt.cancel_rejected', task.taskId, attempt.attemptId, { reason: text });
      return { outcome: 'rejected' };
    }
    const deliveryId = deliveryIdOf(task.taskId, attempt.attemptId);
    const deliveryState = expectedDeliveryState(task);
    this.appendEvent('attempt.cancel_rejected', task.taskId, attempt.attemptId, {
      reason: text,
      result: deferred,
      deliveryId,
      deliveryState,
    });
    return { outcome: 'rejected', result: deferred, deliveryId };
  }

  confirmCancelled(taskId: string, attemptId: string): void {
    this.assertWritable();
    const { task, attempt } = this.requireActive(taskId, attemptId);
    if (attempt.cancelRequested !== true) fail('confirmCancelled requires a cancel request');
    if (!CANCELABLE_STATES.has(attempt.state)) fail('confirmCancelled state is invalid');
    if (attempt.result !== undefined || attempt.delivery !== undefined) {
      fail('confirmCancelled cannot follow a settled result');
    }
    this.appendEvent('attempt.cancelled', task.taskId, attempt.attemptId, {
      reason: 'cancel_confirmed',
    });
  }

  retry(taskId: string, reason: string): { taskId: string; attemptId: string } {
    this.assertWritable();
    const task = this.view.get(taskId);
    if (task === undefined) fail(`unknown task ${taskId}`);
    const previous = requireAttempt(task, task.activeAttemptId);
    if (!RETRYABLE_STATES.has(previous.state)) fail('retry requires a terminal or unknown attempt');
    if (previous.cancelRequested === true) fail('retry requires cancel resolution first');
    if (previous.supersededBy !== undefined) fail('retry cannot supersede a superseded attempt');
    const text = requireString(reason, 'retry.reason');
    let attemptId = `attempt-${randomUUID()}`;
    while (task.attempts.some((attempt) => attempt.attemptId === attemptId)) {
      attemptId = `attempt-${randomUUID()}`;
    }
    const handoff = descriptorOf(previous);
    this.appendEvent('attempt.retry_started', task.taskId, attemptId, {
      reason: text,
      previousAttemptId: previous.attemptId,
      ...(handoff === undefined ? {} : { handoff }),
    });
    return { taskId: task.taskId, attemptId };
  }

  prune(taskId: string): void {
    this.assertWritable();
    const task = this.view.get(taskId);
    if (task === undefined) fail(`unknown task ${taskId}`);
    if (!canPruneTask(task)) fail('prune task still has an active attempt, pending delivery or continuation index');
    this.appendEvent('task.pruned', task.taskId, task.activeAttemptId, {});
  }

  close(): void {
    if (this.closed) return;
    this.closed = true;
    releaseLock(this.file, this.processEpoch, this.beforeLockRemove);
  }

  private assertOpen(): void {
    if (this.closed) fail('ledger is closed');
  }

  private assertWritable(): void {
    this.assertOpen();
    if (this.writeFailure !== undefined) {
      fail(`ledger is read-only after a failed append: ${this.writeFailure.message}`);
    }
  }

  /**
   * 追加失败后的回滚（S13.1 / R2-H9）。
   *
   * 只有确认文件已回到追加前长度，才允许继续写；截断失败、原长度未知、
   * 截断后长度不符或文件反而变短，都把账本钉在不可写状态。失败事件既不
   * 改内存视图也不消耗序号的逻辑仍在调用方。
   */
  private restoreAfterFailedAppend(sizeBefore: number | null, cause: unknown): void {
    const failure = cause instanceof Error ? cause : new Error(String(cause));
    if (sizeBefore === null) {
      this.writeFailure = failure;
      return;
    }
    let sizeAfter: number | undefined;
    try {
      sizeAfter = statSync(this.file).size;
    } catch (error) {
      sizeAfter = isMissingPath(error) ? 0 : undefined;
    }
    if (sizeAfter === undefined || sizeAfter < sizeBefore) {
      // 长度未知，或文件比追加前更短（原内容已经丢失）：不能假装恢复成功。
      this.writeFailure = failure;
      return;
    }
    if (sizeAfter === sizeBefore) return;
    try {
      truncateSync(this.file, sizeBefore);
    } catch {
      this.writeFailure = failure;
      return;
    }
    try {
      sizeAfter = statSync(this.file).size;
    } catch (error) {
      sizeAfter = isMissingPath(error) ? 0 : undefined;
    }
    if (sizeAfter !== sizeBefore) {
      this.writeFailure = failure;
    }
  }

  private requireActive(taskId: string, attemptId: string): {
    readonly task: PersistedBackgroundTask;
    readonly attempt: PersistedAttempt;
  } {
    const task = this.view.get(taskId);
    if (task === undefined) fail(`unknown task ${taskId}`);
    if (task.activeAttemptId !== attemptId) fail('attempt is not the active attempt');
    const attempt = requireAttempt(task, attemptId);
    if (attempt.supersededBy !== undefined) fail('attempt is superseded');
    return { task, attempt };
  }

  private appendEvent<T extends TaskLedgerEventType>(
    type: T,
    taskId: string,
    attemptId: string,
    payload: LedgerPayloadByType[T],
  ): TaskLedgerEvent<T> {
    this.assertWritable();
    const event: TaskLedgerEvent<T> = {
      schema: 1,
      ledgerSeq: this.nextSeq,
      type,
      taskId,
      attemptId,
      processEpoch: this.processEpoch,
      payload,
    };
    // 先在副本上折叠：非法迁移在写盘前失败，不会出现“事件已追加、内存没变”。
    const nextView = new Map(this.view);
    applyEvent(nextView, event as unknown as TaskLedgerEvent);
    const line = `${JSON.stringify(event)}\n`;
    let sizeBefore: number | null = null;
    try {
      sizeBefore = statSync(this.file).size;
    } catch (error) {
      // 文件确实不存在时长度是 0；其他读取失败说明原长度未知，不能当成 0。
      sizeBefore = isMissingPath(error) ? 0 : null;
    }
    try {
      appendFileSync(this.file, line, { encoding: 'utf8', flush: true });
    } catch (error) {
      // 写入可能已经写了一部分（例如 ENOSPC）。只有确认文件已回退到追加前
      // 长度，内存与序号都未动时调用方才可以安全重试同一迁移；无法确认时
      // 账本转为不可写，绝不带着残缺尾行继续用同一个 ledgerSeq 追加。
      this.restoreAfterFailedAppend(sizeBefore, error);
      throw error;
    }
    this.view = nextView;
    this.nextSeq = event.ledgerSeq + 1;
    return event;
  }
}

// ---------------------------------------------------------------- 回调信封

const TASK_RESULT_MARKER = '【TASK_RESULT】';
const ENVELOPE_KEYS: ReadonlySet<string> = new Set([
  'taskId',
  'attemptId',
  'childId',
  'body',
  'targetId',
]);

function hasReservedEnvelopeKey(line: string): boolean {
  const trimmed = line.trimStart();
  const separator = trimmed.indexOf('=');
  if (separator <= 0) return false;
  return ENVELOPE_KEYS.has(trimmed.slice(0, separator));
}

/**
 * 解析 child 回报的 `【TASK_RESULT】` 信封。
 *
 * 只接受固定顺序 `taskId / attemptId / childId / body` 的单行头，正文可跨行；
 * 缺字段、空字段、重复字段、正文里再出现身份行都返回 `null`，不做宽松补全。
 */
export function parseTaskResultEnvelope(raw: string): TaskResultEnvelope | null {
  if (typeof raw !== 'string') return null;
  const text = raw.replace(/^\uFEFF/, '').replace(/\r\n?/g, '\n');
  const lines = text.split('\n');
  if ((lines[0] ?? '').trim() !== TASK_RESULT_MARKER) return null;

  const keys = ['taskId', 'attemptId', 'childId', 'body'] as const;
  const values: Record<(typeof keys)[number], string> = {
    taskId: '',
    attemptId: '',
    childId: '',
    body: '',
  };
  let index = 1;
  for (const key of keys) {
    const line = lines[index];
    if (line === undefined || !line.startsWith(`${key}=`)) return null;
    index += 1;
    const value = line.slice(key.length + 1);
    if (key !== 'body' && value.trim() === '') return null;
    values[key] = value;
    if (key === 'body') break;
  }

  const bodyLines = [values.body, ...lines.slice(index)];
  for (const line of bodyLines.slice(1)) {
    if (hasReservedEnvelopeKey(line)) return null;
  }
  const body = bodyLines.join('\n').trim();
  if (body === '') return null;
  return {
    taskId: values.taskId.trim(),
    attemptId: values.attemptId.trim(),
    childId: values.childId.trim(),
    body,
  };
}

// ---------------------------------------------------------------- 恢复补播

/**
 * 把账本里所有 attempt 的 pending 结果交给 AnnounceStore（静默结果不在 pending 中）。
 * 幂等由 `AnnounceStore` 的 deliveryId 去重保证；返回“本次成功交给队列”的条数，
 * 不代表物理新增条数（重复恢复/已存在的 durable 条目也会计入）。
 */
export function recoverPendingAnnouncements(
  ledger: BackgroundTaskLedger,
  store: AnnounceStore | null,
): number {
  if (store === null) return 0;
  let handedOff = 0;
  for (const { task, result, delivery } of ledger.listPendingDeliveries()) {
    const verbatim = typeof result.verbatim === 'string' && result.verbatim !== ''
      ? result.verbatim
      : undefined;
    const query = result.query ?? task.query;
    const pending = store.push(verbatim ?? result.summary, result.emotion, task.taskId, {
      attemptId: delivery.attemptId,
      deliveryId: delivery.deliveryId,
      ...(verbatim === undefined ? {} : { verbatim: true }),
      ...(query === '' ? {} : { query }),
    });
    if (pending > 0) handedOff += 1;
  }
  return handedOff;
}