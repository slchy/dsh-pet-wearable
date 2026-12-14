/**
 * 统一单文件后台任务与投递账本（Schema v2）。
 *
 * 与 v1 的根本区别：
 * - 执行域（`PersistedBackgroundTaskV2` / `PersistedAttemptV2`）不含任何投递字段；
 * - 投递域（`AnnouncementOutbox`）与执行域共用同一条追加 WAL 与单写者硬链接锁，
 *   支持单次 `appendBatch` 崩溃原子提交 `[attempt.result, announce.enqueued]`；
 * - 严格 `schema: 2`，拒绝旧 v1 账本文件（不兼容旧格式）；
 * - 写盘失败采用 O(1) delta 回滚，不再全量拷贝整张任务表。
 */
import { randomUUID } from 'node:crypto';
import {
  appendFileSync,
  closeSync,
  constants,
  existsSync,
  fstatSync,
  fsyncSync,
  linkSync,
  lstatSync,
  mkdirSync,
  openSync,
  readFileSync,
  readSync,
  readdirSync,
  realpathSync,
  renameSync,
  rmSync,
  statSync,
  truncateSync,
  unlinkSync,
  writeFileSync,
} from 'node:fs';
import type { BigIntStats } from 'node:fs';
import { hostname } from 'node:os';
import { basename, dirname, join, resolve } from 'node:path';

import {
  AnnouncementIdempotencyConflictError,
  applyDeliveryAttempt,
  applySourceCovered,
  createAnnouncement,
  sameSourceRefSet,
  selectRecentPartialNotes,
  SpeechAlreadyClaimedError,
} from './announcement-outbox.ts';
export { AnnouncementIdempotencyConflictError };
import type {
  AnnouncementOutbox,
  AnnouncementPayload,
  DeliveryAttemptOutcome,
  PersistedAnnouncement,
} from './announcement-outbox.ts';
import type { BackgroundTaskSource } from './providers.ts';
import {
  attemptRefKey,
  normalizeAttemptRefs,
  readAttemptRef,
  sameAttemptRef,
  TASK_EXECUTION_STATES,
} from './task-identity.ts';
import type { AttemptRef, TaskExecutionState } from './task-identity.ts';

export { parseTaskResultEnvelope, type TaskResultEnvelope } from './task-envelope.ts';

const UTF8_DECODER = new TextDecoder('utf-8', { fatal: true });

export const LEDGER_SCHEMA_VERSION = 2 as const;

export type PersistentAttemptStateV2 = TaskExecutionState;

export type PersistentHandoffKindV2 = 'job' | 'continuable_subagent';

export interface PersistedExecutionResult {
  readonly attemptId: string;
  readonly status: 'completed' | 'failed';
  readonly summary: string;
  readonly speech?: string;
  readonly verbatim?: string;
  readonly emotion?: string;
  readonly canonicalUser?: string;
  readonly query?: string;
  readonly needsConfirm?: string;
  readonly verbatimRequired?: boolean;
}

export interface PersistedHandoffBinding {
  readonly kind: PersistentHandoffKindV2;
  readonly asyncTargetId: string;
  readonly delegated: boolean;
  readonly childId?: string;
  readonly childLabel?: string;
  /** S3-4/S3-6：扇出主任务经宿主标签精化后的独立查询，仅在本次扇出精化时持久化。 */
  readonly refinedQuery?: string;
  readonly childCreatedAt?: number;
  readonly parentSessionId?: string;
  readonly dshSessionId?: string;
  readonly toolCallId?: string;
}

export interface PersistedAttemptV2 {
  readonly attemptId: string;
  readonly state: PersistentAttemptStateV2;
  readonly cancelRequested?: boolean;
  readonly binding?: PersistedHandoffBinding;
  readonly processEpoch: string;
  readonly supersededBy?: string;
  /**
   * 单调认领标记：该 attempt 的结果已被认领为口播（已入 Outbox，或已由播放确认
   * 认领）。认领写入点只有 `announce.enqueued` 与 `attempt.speech_claimed` 两个
   * `applyEvent` case；跨同代次 `compact()` 保留以防重入队。
   */
  readonly speechEnqueued?: true;
  readonly deferredResult?: PersistedExecutionResult;
  readonly result?: PersistedExecutionResult;
}

export interface PersistedBackgroundTaskV2 {
  readonly taskId: string;
  readonly activeAttemptId: string;
  readonly query: string;
  readonly source: BackgroundTaskSource;
  readonly silent: boolean;
  readonly dshSessionId?: string;
  readonly createdAtMs: number;
  readonly updatedAtMs: number;
  readonly attempts: readonly PersistedAttemptV2[];
}

export interface LedgerV2PayloadByType {
  readonly 'task.created': { readonly task: PersistedBackgroundTaskV2 };
  readonly 'attempt.started': { readonly atMs: number };
  readonly 'attempt.handoff': { readonly binding: PersistedHandoffBinding; readonly atMs: number };
  readonly 'attempt.result': {
    readonly result: PersistedExecutionResult;
    readonly atMs: number;
  };
  readonly 'attempt.speech_claimed': { readonly atMs: number };
  readonly 'attempt.result_deferred': { readonly result: PersistedExecutionResult; readonly reason: string; readonly atMs: number };
  readonly 'attempt.unknown': { readonly reason: string; readonly atMs: number };
  readonly 'attempt.recovered_unknown': { readonly reason: string; readonly atMs: number };
  readonly 'attempt.cancel_requested': { readonly reason: string; readonly atMs: number };
  readonly 'attempt.cancel_rejected': { readonly reason: string; readonly result?: PersistedExecutionResult; readonly atMs: number };
  readonly 'attempt.cancelled': { readonly reason: string; readonly atMs: number };
  readonly 'attempt.retry_started': {
    readonly reason: string;
    readonly previousAttemptId: string;
    readonly binding?: PersistedHandoffBinding;
    readonly atMs: number;
  };
  readonly 'task.pruned': { readonly reason?: string; readonly atMs: number };
  readonly 'announce.enqueued': { readonly announcement: PersistedAnnouncement };
  readonly 'announce.attempted': {
    readonly announceId: string;
    readonly outcome: DeliveryAttemptOutcome;
    readonly atMs: number;
  };
  readonly 'announce.source_covered': {
    readonly announceId: string;
    readonly ref: AttemptRef;
    readonly reason?: string;
    readonly atMs: number;
  };
  readonly 'ledger.snapshot': {
    readonly tasks: readonly PersistedBackgroundTaskV2[];
    readonly announcements: readonly PersistedAnnouncement[];
    readonly atMs: number;
  };
}

export type LedgerV2EventType = keyof LedgerV2PayloadByType;

export interface LedgerV2TxEnvelope {
  readonly id: string;
  readonly index: number;
  readonly total: number;
}

export interface LedgerV2Event<T extends LedgerV2EventType = LedgerV2EventType> {
  readonly schema: typeof LEDGER_SCHEMA_VERSION;
  readonly ledgerSeq: number;
  readonly type: T;
  readonly taskId?: string;
  readonly attemptId?: string;
  readonly processEpoch: string;
  readonly tx?: LedgerV2TxEnvelope;
  readonly payload: LedgerV2PayloadByType[T];
}

export interface CreateTaskV2Input {
  readonly taskId?: string;
  readonly attemptId?: string;
  readonly query: string;
  readonly source: BackgroundTaskSource;
  readonly silent: boolean;
  readonly dshSessionId?: string;
  readonly atMs?: number;
}

export interface RecordResultV2Options {
  /** 默认 `!task.silent` 时自动在同一次批写中入队 Outbox；显式传 `false` 可只落执行结果（供外部合批入队）。 */
  readonly enqueue?: boolean;
  readonly idempotencyKey?: string;
  readonly maxEarlyRetries?: number;
  readonly payloadOverride?: Omit<Partial<AnnouncementPayload>, 'speech'>;
  readonly atMs?: number;
}

export type RecordResultV2Outcome =
  | { readonly outcome: 'recorded'; readonly announcement?: PersistedAnnouncement }
  | { readonly outcome: 'deferred' };

export interface RejectCancelV2Outcome {
  readonly outcome: 'rejected';
  readonly result?: PersistedExecutionResult;
  readonly announcement?: PersistedAnnouncement;
}

export interface TaskLedgerV2Filter {
  readonly state?: PersistentAttemptStateV2;
  readonly canContinue?: boolean;
}

export interface CompactLedgerV2Options {
  readonly retainCompletedTasks?: number;
  readonly retainContinuableRefs?: number;
  readonly retainTerminalAnnouncements?: number;
  readonly atMs?: number;
}

export interface CompactLedgerV2Result {
  readonly compacted: boolean;
  readonly ledgerSeq: number;
  readonly beforeBytes: number;
  readonly afterBytes: number;
  readonly tasksBefore: number;
  readonly tasksAfter: number;
  readonly announcementsBefore: number;
  readonly announcementsAfter: number;
}

export interface LedgerV2AutoCompactOptions extends CompactLedgerV2Options {
  readonly enabled?: boolean;
  readonly maxBytes?: number;
  readonly maxEvents?: number;
}

export interface LedgerV2Io {
  readonly appendFileSync?: typeof appendFileSync;
  readonly truncateSync?: typeof truncateSync;
  readonly statSync?: (path: string) => { readonly size: number };
  readonly writeTempSync?: (tempPath: string, data: string) => void;
  readonly renameSync?: typeof renameSync;
  readonly isPidAlive?: (pid: number) => boolean;
}

export interface LedgerV2OpenOptions {
  readonly file: string;
  readonly processEpoch?: string;
  readonly now?: () => number;
  readonly log?: (line: string) => void;
  readonly io?: LedgerV2Io;
  readonly autoCompact?: LedgerV2AutoCompactOptions;
}

export interface InMemoryLedgerV2Options {
  readonly processEpoch?: string;
  readonly now?: () => number;
}

export class LedgerSchemaMismatchError extends Error {
  readonly foundSchema: unknown;

  constructor(foundSchema: unknown, file: string) {
    super(
      `后台任务账本 ${file} 使用不兼容的 schema=${String(foundSchema)}（当前仅支持 schema=2）；`
      + '请先删除或备份旧账本文件后重试。',
    );
    this.name = 'LedgerSchemaMismatchError';
    this.foundSchema = foundSchema;
  }
}

export type LedgerV2CommittedListener = (events: readonly LedgerV2Event[]) => void;

export interface BackgroundTaskLedgerV2 {
  readonly file: string;
  readonly processEpoch: string;
  readonly ledgerSeq: number;
  readonly outbox: AnnouncementOutbox;

  subscribe(listener: LedgerV2CommittedListener): () => void;
  create(input: CreateTaskV2Input): AttemptRef;
  start(taskId: string, attemptId: string, atMs?: number): void;
  bindHandoff(taskId: string, attemptId: string, binding: PersistedHandoffBinding, atMs?: number): void;
  recordResult(
    taskId: string,
    attemptId: string,
    result: PersistedExecutionResult,
    options?: RecordResultV2Options,
  ): RecordResultV2Outcome;
  markUnknown(taskId: string, attemptId: string, reason: string, atMs?: number): void;
  markRecoveredUnknown(processEpoch?: string, atMs?: number): readonly AttemptRef[];
  requestCancel(taskId: string, attemptId: string, reason: string, atMs?: number): boolean;
  rejectCancel(taskId: string, attemptId: string, reason: string, atMs?: number): RejectCancelV2Outcome;
  confirmCancelled(taskId: string, attemptId: string, reason?: string, atMs?: number): void;
  retry(taskId: string, reason: string, atMs?: number): AttemptRef;
  prune(taskId: string, reason?: string, atMs?: number): void;
  get(taskId: string): PersistedBackgroundTaskV2 | undefined;
  list(filter?: TaskLedgerV2Filter): readonly PersistedBackgroundTaskV2[];
  canContinue(taskId: string, attemptId?: string): boolean;
  /**
   * 显式认领一条现存 attempt 的结果为口播：追加一条 `attempt.speech_claimed`。
   * 已认领时返回 `false` 且零 WAL；允许 running / 非 active / 已 superseded 的现存 attempt。
   */
  claimAttemptSpeech(taskId: string, attemptId: string, atMs?: number): boolean;
  compact?(options?: CompactLedgerV2Options): CompactLedgerV2Result;
  close(): void;
}

// ---------------------------------------------------------------- 常量与值校验

/**
 * 单个 attempt 是否仍背负「Phase A 已落终态、正文尚未认领」的待播义务。
 *
 * 这是待播候选（`includeSilent=false/true`）与压缩 INV-4 必留共用的唯一实现：
 * 活动 attempt、未取代、同代次、已委派且有宿主目标、终态结果不带 `speech`，
 * 且尚未写 `speechEnqueued`。静默任务只在 `options.includeSilent === true` 时计入。
 */
export function isAttemptSpeechPending(
  task: PersistedBackgroundTaskV2,
  attempt: PersistedAttemptV2,
  ledgerProcessEpoch: string,
  options?: { readonly includeSilent?: boolean },
): boolean {
  if (task.activeAttemptId !== attempt.attemptId) return false;
  if (attempt.supersededBy !== undefined) return false;
  if (attempt.processEpoch !== ledgerProcessEpoch) return false;
  const binding = attempt.binding;
  if (
    binding === undefined
    || binding.delegated !== true
    || binding.asyncTargetId === ''
  ) {
    return false;
  }
  if (attempt.state !== 'completed' && attempt.state !== 'failed') return false;
  if (attempt.result === undefined || attempt.result.speech !== undefined) return false;
  if (attempt.speechEnqueued === true) return false;
  if (options?.includeSilent !== true && task.silent) return false;
  return true;
}

const EVENT_TYPES: ReadonlySet<string> = new Set<LedgerV2EventType>([
  'task.created',
  'attempt.started',
  'attempt.handoff',
  'attempt.result',
  'attempt.result_deferred',
  'attempt.speech_claimed',
  'attempt.unknown',
  'attempt.recovered_unknown',
  'attempt.cancel_requested',
  'attempt.cancel_rejected',
  'attempt.cancelled',
  'attempt.retry_started',
  'task.pruned',
  'announce.enqueued',
  'announce.attempted',
  'announce.source_covered',
  'ledger.snapshot',
]);

const ATTEMPT_STATES: ReadonlySet<string> =
  new Set<PersistentAttemptStateV2>(TASK_EXECUTION_STATES);

const SOURCES: ReadonlySet<string> = new Set<BackgroundTaskSource>([
  'tool_call',
  'early_rule',
  'image',
  'memory_silent',
  'dsh_background',
]);

const ANNOUNCEMENT_STATUSES: ReadonlySet<string> = new Set([
  'pending',
  'delivered',
  'partially_delivered',
  'dismissed',
]);

const DELIVERY_KINDS: ReadonlySet<string> = new Set([
  'spoken',
  'interrupted',
  'resumed',
  'covered_foreground',
  'dismissed',
]);

const INTERRUPT_PROGRESS: ReadonlySet<string> = new Set(['none', 'early', 'substantial']);

const RETRYABLE_STATES: ReadonlySet<PersistentAttemptStateV2> = new Set<PersistentAttemptStateV2>([
  'unknown',
  'completed',
  'failed',
  'cancelled',
]);

const CANCELABLE_STATES: ReadonlySet<PersistentAttemptStateV2> = new Set<PersistentAttemptStateV2>([
  'queued',
  'running',
  'unknown',
]);

function fail(message: string): never {
  throw new Error(`background task ledger v2: ${message}`);
}

/** 字典序比较（不依赖 locale），用于保留集合的确定性排序。 */
function compareStrings(left: string, right: string): number {
  return left < right ? -1 : left > right ? 1 : 0;
}

function isMissingPath(error: unknown): boolean {
  return error instanceof Error && (error as NodeJS.ErrnoException).code === 'ENOENT';
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

/**
 * 递归冻结事件批次。
 *
 * 订阅者拿到的是防御性拷贝，但嵌套对象/数组也必须只读：否则原地修改
 * `payload` 仍会污染同一批次的其他订阅者，甚至通过共享引用污染账本视图。
 */
function deepFreeze<T>(value: T): T {
  if (value === null || typeof value !== 'object') return value;
  Object.freeze(value);
  for (const nested of Object.values(value as Record<string, unknown>)) {
    deepFreeze(nested);
  }
  return value;
}

/** 类型校验用；允许空串（摘要/原因等展示文本可以是空）。 */
function requireString(value: unknown, field: string): string {
  if (typeof value !== 'string') {
    fail(`${field} must be a string`);
  }
  return value;
}

function requireNonEmptyString(value: unknown, field: string): string {
  if (typeof value !== 'string' || value === '') {
    fail(`${field} must be a non-empty string`);
  }
  return value;
}

function requireNonBlankString(value: unknown, field: string): string {
  if (typeof value !== 'string' || value.trim() === '') {
    fail(`${field} must be a non-blank string`);
  }
  return value;
}

function optionalNonEmptyString(value: unknown, field: string): string | undefined {
  if (value === undefined) return undefined;
  return requireNonEmptyString(value, field);
}

function optionalDisplayString(value: unknown, field: string): string | undefined {
  if (value === undefined) return undefined;
  return requireString(value, field);
}

function requireBoolean(value: unknown, field: string): boolean {
  if (typeof value !== 'boolean') {
    fail(`${field} must be a boolean`);
  }
  return value;
}

function optionalBoolean(value: unknown, field: string): boolean | undefined {
  if (value === undefined) return undefined;
  return requireBoolean(value, field);
}

function requireFiniteNumber(value: unknown, field: string): number {
  if (typeof value !== 'number' || !Number.isFinite(value)) {
    fail(`${field} must be a finite number`);
  }
  return value;
}

function optionalFiniteNumber(value: unknown, field: string): number | undefined {
  if (value === undefined) return undefined;
  return requireFiniteNumber(value, field);
}

function requirePositiveSafeInteger(value: unknown, field: string): number {
  if (typeof value !== 'number' || !Number.isSafeInteger(value) || value <= 0) {
    fail(`${field} must be a positive safe integer`);
  }
  return value;
}

function requireNonNegativeInteger(value: unknown, field: string): number {
  if (typeof value !== 'number' || !Number.isSafeInteger(value) || value < 0) {
    fail(`${field} must be a non-negative safe integer`);
  }
  return value;
}

// ---------------------------------------------------------------- 执行域快照校验

function assertNoForbiddenDeliveryFields(value: Record<string, unknown>, field: string): void {
  if (
    Object.prototype.hasOwnProperty.call(value, 'delivery')
    || Object.prototype.hasOwnProperty.call(value, 'deliveryId')
  ) {
    fail(`${field} forbids delivery and deliveryId in schema v2`);
  }
}

function copyExecutionResult(value: unknown): PersistedExecutionResult {
  if (!isRecord(value)) fail('result must be an object');
  assertNoForbiddenDeliveryFields(value, 'result');
  const attemptId = requireNonEmptyString(value['attemptId'], 'result.attemptId');
  const status = value['status'];
  if (status !== 'completed' && status !== 'failed') {
    fail('result.status must be completed or failed');
  }
  const summary = requireString(value['summary'], 'result.summary');
  const speech = value['speech'] === undefined
    ? undefined
    : requireNonBlankString(value['speech'], 'result.speech');
  const verbatim = optionalDisplayString(value['verbatim'], 'result.verbatim');
  const emotion = optionalDisplayString(value['emotion'], 'result.emotion');
  const canonicalUser = optionalDisplayString(value['canonicalUser'], 'result.canonicalUser');
  const query = optionalDisplayString(value['query'], 'result.query');
  const needsConfirm = optionalDisplayString(value['needsConfirm'], 'result.needsConfirm');
  const verbatimRequired = optionalBoolean(value['verbatimRequired'], 'result.verbatimRequired');
  return {
    attemptId,
    status,
    summary,
    ...(speech === undefined ? {} : { speech }),
    ...(verbatim === undefined ? {} : { verbatim }),
    ...(emotion === undefined ? {} : { emotion }),
    ...(canonicalUser === undefined ? {} : { canonicalUser }),
    ...(query === undefined ? {} : { query }),
    ...(needsConfirm === undefined ? {} : { needsConfirm }),
    ...(verbatimRequired === undefined ? {} : { verbatimRequired }),
  };
}

function sameExecutionResult(
  left: PersistedExecutionResult,
  right: PersistedExecutionResult,
): boolean {
  return left.attemptId === right.attemptId
    && left.status === right.status
    && left.summary === right.summary
    && left.speech === right.speech
    && left.verbatim === right.verbatim
    && left.emotion === right.emotion
    && left.canonicalUser === right.canonicalUser
    && left.query === right.query
    && left.needsConfirm === right.needsConfirm
    && left.verbatimRequired === right.verbatimRequired;
}

function copyAttemptRef(value: unknown, field: string): AttemptRef {
  const fields = isRecord(value)
    ? { taskId: value['taskId'], attemptId: value['attemptId'] }
    : {};
  const ref = readAttemptRef(fields);
  if (ref === null) {
    fail(`${field} must contain non-empty taskId and attemptId`);
  }
  return ref;
}

function copyAttemptRefList(value: unknown, field: string): readonly AttemptRef[] {
  if (!Array.isArray(value)) fail(`${field} must be an array`);
  const refs: AttemptRef[] = [];
  const seen = new Set<string>();
  for (let index = 0; index < value.length; index += 1) {
    const ref = copyAttemptRef(value[index], `${field}[${index}]`);
    const key = attemptRefKey(ref);
    if (seen.has(key)) fail(`${field} contains a duplicate ref`);
    seen.add(key);
    refs.push(ref);
  }
  return refs;
}

function copyHandoffBinding(value: unknown): PersistedHandoffBinding {
  if (!isRecord(value)) fail('binding must be an object');
  const kind = value['kind'];
  if (kind !== 'job' && kind !== 'continuable_subagent') {
    fail('binding.kind must be job or continuable_subagent');
  }
  const asyncTargetId = requireNonEmptyString(value['asyncTargetId'], 'binding.asyncTargetId');
  const delegated = requireBoolean(value['delegated'], 'binding.delegated');
  const childId = optionalNonEmptyString(value['childId'], 'binding.childId');
  const childLabel = optionalDisplayString(value['childLabel'], 'binding.childLabel');
  const refinedQuery = optionalDisplayString(value['refinedQuery'], 'binding.refinedQuery');
  const childCreatedAt = optionalFiniteNumber(value['childCreatedAt'], 'binding.childCreatedAt');
  const parentSessionId = optionalNonEmptyString(value['parentSessionId'], 'binding.parentSessionId');
  const dshSessionId = optionalNonEmptyString(value['dshSessionId'], 'binding.dshSessionId');
  const toolCallId = optionalNonEmptyString(value['toolCallId'], 'binding.toolCallId');
  if (kind === 'continuable_subagent' && childId === undefined) {
    fail('continuable_subagent binding requires childId');
  }
  return {
    kind,
    asyncTargetId,
    delegated,
    ...(childId === undefined ? {} : { childId }),
    ...(childLabel === undefined ? {} : { childLabel }),
    ...(refinedQuery === undefined ? {} : { refinedQuery }),
    ...(childCreatedAt === undefined ? {} : { childCreatedAt }),
    ...(parentSessionId === undefined ? {} : { parentSessionId }),
    ...(dshSessionId === undefined ? {} : { dshSessionId }),
    ...(toolCallId === undefined ? {} : { toolCallId }),
  };
}

function isRebindableUndelegatedJob(
  previous: PersistedHandoffBinding,
  next: PersistedHandoffBinding,
): boolean {
  return previous.delegated === false && previous.kind === 'job' && next.kind === 'job';
}

function mergeBindings(
  previous: PersistedHandoffBinding | undefined,
  next: PersistedHandoffBinding,
): PersistedHandoffBinding {
  if (previous === undefined) return next;
  if (previous.kind !== next.kind) fail('binding.kind cannot change');
  if (previous.parentSessionId !== undefined && next.parentSessionId !== undefined
    && previous.parentSessionId !== next.parentSessionId) {
    fail('binding.parentSessionId cannot change');
  }
  if (isRebindableUndelegatedJob(previous, next) && previous.asyncTargetId !== next.asyncTargetId) {
    const parentSessionId = previous.parentSessionId ?? next.parentSessionId;
    const dshSessionId = next.dshSessionId ?? previous.dshSessionId;
    const toolCallId = next.toolCallId ?? previous.toolCallId;
    return {
      ...next,
      ...(parentSessionId === undefined ? {} : { parentSessionId }),
      ...(dshSessionId === undefined ? {} : { dshSessionId }),
      ...(toolCallId === undefined ? {} : { toolCallId }),
    };
  }
  if (previous.asyncTargetId !== next.asyncTargetId) fail('binding.asyncTargetId cannot change');
  if (previous.childId !== undefined && next.childId !== undefined
    && previous.childId !== next.childId) {
    fail('binding.childId cannot change');
  }
  if (previous.parentSessionId !== undefined && next.parentSessionId !== undefined
    && previous.parentSessionId !== next.parentSessionId) {
    fail('binding.parentSessionId cannot change');
  }
  const childId = previous.childId ?? next.childId;
  const childLabel = previous.childLabel ?? next.childLabel;
  const refinedQuery = next.refinedQuery ?? previous.refinedQuery;
  const childCreatedAt = previous.childCreatedAt ?? next.childCreatedAt;
  const parentSessionId = previous.parentSessionId ?? next.parentSessionId;
  const dshSessionId = previous.dshSessionId ?? next.dshSessionId;
  const toolCallId = previous.toolCallId ?? next.toolCallId;
  return {
    kind: next.kind,
    asyncTargetId: next.asyncTargetId,
    delegated: previous.delegated || next.delegated,
    ...(childId === undefined ? {} : { childId }),
    ...(childLabel === undefined ? {} : { childLabel }),
    ...(refinedQuery === undefined ? {} : { refinedQuery }),
    ...(childCreatedAt === undefined ? {} : { childCreatedAt }),
    ...(parentSessionId === undefined ? {} : { parentSessionId }),
    ...(dshSessionId === undefined ? {} : { dshSessionId }),
    ...(toolCallId === undefined ? {} : { toolCallId }),
  };
}

function sameHandoffBinding(a: PersistedHandoffBinding, b: PersistedHandoffBinding): boolean {
  return a.kind === b.kind
    && a.asyncTargetId === b.asyncTargetId
    && a.delegated === b.delegated
    && a.childId === b.childId
    && a.childLabel === b.childLabel
    && a.refinedQuery === b.refinedQuery
    && a.childCreatedAt === b.childCreatedAt
    && a.parentSessionId === b.parentSessionId
    && a.dshSessionId === b.dshSessionId
    && a.toolCallId === b.toolCallId;
}

function copyAttemptV2(value: unknown): PersistedAttemptV2 {
  if (!isRecord(value)) fail('attempt must be an object');
  assertNoForbiddenDeliveryFields(value, 'attempt');
  const attemptId = requireNonEmptyString(value['attemptId'], 'attempt.attemptId');
  const stateValue = value['state'];
  if (typeof stateValue !== 'string' || !ATTEMPT_STATES.has(stateValue)) {
    fail(`attempt ${attemptId} has an invalid state`);
  }
  const state = stateValue as PersistentAttemptStateV2;
  const processEpoch = requireNonEmptyString(value['processEpoch'], 'attempt.processEpoch');
  const cancelRequested = optionalBoolean(value['cancelRequested'], 'attempt.cancelRequested');
  const binding = value['binding'] === undefined ? undefined : copyHandoffBinding(value['binding']);
  const supersededBy = optionalNonEmptyString(value['supersededBy'], 'attempt.supersededBy');
  const speechEnqueued = optionalBoolean(value['speechEnqueued'], 'attempt.speechEnqueued');
  const deferredResult = value['deferredResult'] === undefined
    ? undefined
    : copyExecutionResult(value['deferredResult']);
  const result = value['result'] === undefined
    ? undefined
    : copyExecutionResult(value['result']);
  if (deferredResult !== undefined && deferredResult.attemptId !== attemptId) {
    fail(`attempt ${attemptId} has a deferred result for another attempt`);
  }
  if (result !== undefined && result.attemptId !== attemptId) {
    fail(`attempt ${attemptId} has a result for another attempt`);
  }
  if (result !== undefined && state !== result.status) {
    fail(`attempt ${attemptId} state does not match its result`);
  }
  if (result !== undefined && deferredResult !== undefined) {
    fail(`attempt ${attemptId} cannot carry both result and deferredResult`);
  }
  if (cancelRequested === true && result !== undefined) {
    fail(`attempt ${attemptId} cannot request cancel after a result`);
  }
  if (cancelRequested === true && !CANCELABLE_STATES.has(state)) {
    fail(`attempt ${attemptId} cannot request cancel in state ${state}`);
  }
  if (deferredResult !== undefined && state !== 'running' && state !== 'unknown') {
    fail(`attempt ${attemptId} has a deferred result in state ${state}`);
  }
  if (deferredResult !== undefined && cancelRequested !== true) {
    fail(`attempt ${attemptId} has a deferred result without cancelRequested`);
  }
  if (supersededBy !== undefined && (state === 'queued' || state === 'running')) {
    fail(`attempt ${attemptId} cannot be superseded while ${state}`);
  }
  return {
    attemptId,
    state,
    processEpoch,
    ...(cancelRequested === true ? { cancelRequested: true } : {}),
    ...(binding === undefined ? {} : { binding }),
    ...(supersededBy === undefined ? {} : { supersededBy }),
    ...(speechEnqueued === true ? { speechEnqueued: true } : {}),
    ...(deferredResult === undefined ? {} : { deferredResult }),
    ...(result === undefined ? {} : { result }),
  };
}

function copyTaskV2(value: unknown): PersistedBackgroundTaskV2 {
  if (!isRecord(value)) fail('task must be an object');
  assertNoForbiddenDeliveryFields(value, 'task');
  const taskId = requireNonEmptyString(value['taskId'], 'task.taskId');
  const activeAttemptId = requireNonEmptyString(value['activeAttemptId'], 'task.activeAttemptId');
  const query = requireString(value['query'], 'task.query');
  const sourceValue = value['source'];
  if (typeof sourceValue !== 'string' || !SOURCES.has(sourceValue)) {
    fail('task.source is invalid');
  }
  const source = sourceValue as BackgroundTaskSource;
  const silent = requireBoolean(value['silent'], 'task.silent');
  const dshSessionId = optionalNonEmptyString(value['dshSessionId'], 'task.dshSessionId');
  const createdAtMs = requireFiniteNumber(value['createdAtMs'], 'task.createdAtMs');
  const updatedAtMs = requireFiniteNumber(value['updatedAtMs'], 'task.updatedAtMs');
  const rawAttempts = value['attempts'];
  if (!Array.isArray(rawAttempts) || rawAttempts.length === 0) {
    fail('task.attempts must be a non-empty array');
  }
  const attempts = rawAttempts.map((entry) => copyAttemptV2(entry));
  const attemptsById = new Map<string, PersistedAttemptV2>();
  for (const attempt of attempts) {
    if (attemptsById.has(attempt.attemptId)) {
      fail(`task ${taskId} contains duplicate attempts`);
    }
    attemptsById.set(attempt.attemptId, attempt);
  }
  const activeAttempt = attemptsById.get(activeAttemptId);
  if (activeAttempt === undefined) {
    fail(`task ${taskId} active attempt is missing`);
  }
  if (activeAttempt.supersededBy !== undefined) {
    fail(`task ${taskId} active attempt cannot be superseded`);
  }
  for (const attempt of attempts) {
    if (attempt.attemptId === activeAttemptId) continue;
    if (attempt.supersededBy === undefined) {
      fail(`task ${taskId} non-active attempt ${attempt.attemptId} must be superseded`);
    }
    const visited = new Set<string>([attempt.attemptId]);
    let cursor: PersistedAttemptV2 | undefined = attempt;
    while (cursor !== undefined && cursor.attemptId !== activeAttemptId) {
      const nextId = cursor.supersededBy;
      if (nextId === undefined) {
        fail(`task ${taskId} supersededBy chain does not reach active attempt`);
      }
      if (visited.has(nextId)) {
        fail(`task ${taskId} supersededBy chain contains a cycle`);
      }
      visited.add(nextId);
      cursor = attemptsById.get(nextId);
      if (cursor === undefined) {
        fail(`task ${taskId} supersededBy references missing attempt ${nextId}`);
      }
    }
  }
  if (!silent) {
    for (const attempt of attempts) {
      if (attempt.deferredResult !== undefined) {
        buildAnnouncementPayload(attempt.deferredResult, undefined);
      }
    }
  }
  return {
    taskId,
    activeAttemptId,
    query,
    source,
    silent,
    ...(dshSessionId === undefined ? {} : { dshSessionId }),
    createdAtMs,
    updatedAtMs,
    attempts,
  };
}

function hasContinuableTarget(attempt: PersistedAttemptV2): boolean {
  const binding = attempt.binding;
  if (binding === undefined) return false;
  if (binding.kind === 'continuable_subagent' && binding.childId === undefined) return false;
  return binding.asyncTargetId !== '';
}

function attemptCanContinue(
  task: PersistedBackgroundTaskV2,
  attempt: PersistedAttemptV2,
): boolean {
  if (task.activeAttemptId !== attempt.attemptId) return false;
  if (attempt.supersededBy !== undefined) return false;
  if (attempt.state !== 'unknown') return false;
  const binding = attempt.binding;
  if (binding === undefined || binding.kind !== 'continuable_subagent') return false;
  return binding.childId !== undefined
    && binding.asyncTargetId !== ''
    && binding.parentSessionId !== undefined
    && binding.dshSessionId !== undefined;
}

// ---------------------------------------------------------------- 投递域快照校验

function copyAnnouncementPayload(value: unknown): AnnouncementPayload {
  if (!isRecord(value)) fail('announcement.payload must be an object');
  const speech = requireNonBlankString(value['speech'], 'announcement.payload.speech');
  const summary = optionalDisplayString(value['summary'], 'announcement.payload.summary');
  const verbatim = optionalDisplayString(value['verbatim'], 'announcement.payload.verbatim');
  const emotion = optionalDisplayString(value['emotion'], 'announcement.payload.emotion');
  const query = optionalDisplayString(value['query'], 'announcement.payload.query');
  const needsConfirm = optionalDisplayString(value['needsConfirm'], 'announcement.payload.needsConfirm');
  const verbatimRequired = optionalBoolean(
    value['verbatimRequired'],
    'announcement.payload.verbatimRequired',
  );
  return {
    speech,
    ...(summary === undefined ? {} : { summary }),
    ...(verbatim === undefined ? {} : { verbatim }),
    ...(emotion === undefined ? {} : { emotion }),
    ...(query === undefined ? {} : { query }),
    ...(needsConfirm === undefined ? {} : { needsConfirm }),
    ...(verbatimRequired === undefined ? {} : { verbatimRequired }),
  };
}

function copyDeliveryOutcome(value: unknown): DeliveryAttemptOutcome {
  if (!isRecord(value)) fail('delivery outcome must be an object');
  const kind = value['kind'];
  if (typeof kind !== 'string' || !DELIVERY_KINDS.has(kind)) {
    fail('delivery outcome.kind is invalid');
  }
  switch (kind) {
    case 'spoken': {
      const spokenText = optionalDisplayString(value['spokenText'], 'delivery outcome.spokenText');
      return {
        kind: 'spoken',
        ...(spokenText === undefined ? {} : { spokenText }),
      };
    }
    case 'interrupted': {
      const progress = value['progress'];
      if (typeof progress !== 'string' || !INTERRUPT_PROGRESS.has(progress)) {
        fail('delivery outcome.progress is invalid');
      }
      const spokenText = optionalDisplayString(value['spokenText'], 'delivery outcome.spokenText');
      const remainingText = optionalDisplayString(
        value['remainingText'],
        'delivery outcome.remainingText',
      );
      const explicitPause = optionalBoolean(
        value['explicitPause'],
        'delivery outcome.explicitPause',
      );
      return {
        kind: 'interrupted',
        progress: progress as 'none' | 'early' | 'substantial',
        ...(spokenText === undefined ? {} : { spokenText }),
        ...(remainingText === undefined ? {} : { remainingText }),
        ...(explicitPause === true ? { explicitPause: true } : {}),
      };
    }
    case 'resumed': {
      const reason = optionalDisplayString(value['reason'], 'delivery outcome.reason');
      return {
        kind: 'resumed',
        ...(reason === undefined ? {} : { reason }),
      };
    }
    case 'covered_foreground': {
      const reason = optionalDisplayString(value['reason'], 'delivery outcome.reason');
      return {
        kind: 'covered_foreground',
        ...(reason === undefined ? {} : { reason }),
      };
    }
    case 'dismissed': {
      const reason = optionalDisplayString(value['reason'], 'delivery outcome.reason');
      return {
        kind: 'dismissed',
        ...(reason === undefined ? {} : { reason }),
      };
    }
    default:
      fail('delivery outcome.kind is invalid');
  }
}

function copyAnnouncement(value: unknown): PersistedAnnouncement {
  if (!isRecord(value)) fail('announcement must be an object');
  const announceId = requireNonEmptyString(value['announceId'], 'announcement.announceId');
  const sourceRefs = copyAttemptRefList(value['sourceRefs'], 'announcement.sourceRefs');
  const coveredRefs = copyAttemptRefList(value['coveredRefs'], 'announcement.coveredRefs');
  for (const covered of coveredRefs) {
    if (!sourceRefs.some((source) => sameAttemptRef(source, covered))) {
      fail(`announcement ${announceId} covers a ref outside sourceRefs`);
    }
  }
  const payload = copyAnnouncementPayload(value['payload']);
  const statusValue = value['status'];
  if (typeof statusValue !== 'string' || !ANNOUNCEMENT_STATUSES.has(statusValue)) {
    fail(`announcement ${announceId} has an invalid status`);
  }
  const status = statusValue as PersistedAnnouncement['status'];
  const createdAtMs = requireFiniteNumber(value['createdAtMs'], 'announcement.createdAtMs');
  const updatedAtMs = requireFiniteNumber(value['updatedAtMs'], 'announcement.updatedAtMs');
  const maxEarlyRetries = requireNonNegativeInteger(
    value['maxEarlyRetries'],
    'announcement.maxEarlyRetries',
  );
  const earlyInterruptCount = requireNonNegativeInteger(
    value['earlyInterruptCount'],
    'announcement.earlyInterruptCount',
  );
  const remainingText = optionalDisplayString(
    value['remainingText'],
    'announcement.remainingText',
  );
  const rawAttempts = value['attempts'];
  if (!Array.isArray(rawAttempts)) fail('announcement.attempts must be an array');
  const attempts = rawAttempts.map((entry, index) => {
    if (!isRecord(entry)) fail('delivery attempt must be an object');
    const attemptSeq = requirePositiveSafeInteger(
      entry['attemptSeq'],
      'delivery attempt.attemptSeq',
    );
    if (attemptSeq !== index + 1) {
      fail(`announcement ${announceId} attemptSeq must start at 1 and be contiguous`);
    }
    return {
      attemptSeq,
      atMs: requireFiniteNumber(entry['atMs'], 'delivery attempt.atMs'),
      outcome: copyDeliveryOutcome(entry['outcome']),
    };
  });
  const idempotencyKey = optionalNonEmptyString(
    value['idempotencyKey'],
    'announcement.idempotencyKey',
  );
  // 通过出box状态机重放全部 attempts，拒绝绕过状态机的不可能历史（例如 0 attempt 却标 delivered）。
  let replayed: PersistedAnnouncement = {
    announceId,
    sourceRefs,
    coveredRefs: [],
    payload,
    status: 'pending',
    createdAtMs,
    updatedAtMs: createdAtMs,
    maxEarlyRetries,
    earlyInterruptCount: 0,
    attempts: [],
    ...(idempotencyKey === undefined ? {} : { idempotencyKey }),
  };
  for (const record of attempts) {
    if (replayed.status === 'delivered' || replayed.status === 'dismissed') {
      fail(`announcement ${announceId} has attempts after terminal status ${replayed.status}`);
    }
    const transition = applyDeliveryAttempt(replayed, record.outcome, record.atMs);
    if (!transition.changed) {
      fail(`announcement ${announceId} attempt ${record.attemptSeq} is a no-op`);
    }
    replayed = transition.announcement;
  }
  if (replayed.status !== status) {
    fail(`announcement ${announceId} status ${status} does not match replayed status ${replayed.status}`);
  }
  if (replayed.earlyInterruptCount !== earlyInterruptCount) {
    fail(`announcement ${announceId} earlyInterruptCount does not match attempt history`);
  }
  if (replayed.remainingText !== remainingText) {
    fail(`announcement ${announceId} remainingText does not match attempt history`);
  }
  if (sourceRefs.length > 0 && coveredRefs.length === sourceRefs.length) {
    if (status !== 'delivered' || attempts.at(-1)?.outcome.kind !== 'covered_foreground') {
      fail(`announcement ${announceId} with all sourceRefs covered must be delivered by covered_foreground`);
    }
  }
  return {
    announceId,
    sourceRefs,
    coveredRefs,
    payload,
    status,
    createdAtMs,
    updatedAtMs,
    maxEarlyRetries,
    earlyInterruptCount,
    ...(remainingText === undefined ? {} : { remainingText }),
    attempts,
    ...(idempotencyKey === undefined ? {} : { idempotencyKey }),
  };
}

function announcementEventFields(announcement: PersistedAnnouncement): {
  readonly taskId?: string;
  readonly attemptId?: string;
} {
  const first = announcement.sourceRefs[0];
  if (announcement.sourceRefs.length === 1 && first !== undefined) {
    return { taskId: first.taskId, attemptId: first.attemptId };
  }
  return {};
}

// ---------------------------------------------------------------- 增量视图（禁止全量拷贝）

interface LedgerView {
  getTask(taskId: string): PersistedBackgroundTaskV2 | undefined;
  setTask(task: PersistedBackgroundTaskV2): void;
  deleteTask(taskId: string): void;
  getAnnouncement(announceId: string): PersistedAnnouncement | undefined;
  setAnnouncement(announcement: PersistedAnnouncement): void;
  getAnnouncementIdForKey(key: string): string | undefined;
  hasPendingAnnouncementForTask(taskId: string): boolean;
  resetSnapshot(
    tasks: readonly PersistedBackgroundTaskV2[],
    announcements: readonly PersistedAnnouncement[],
  ): void;
  readonly taskDeltas: ReadonlyMap<string, PersistedBackgroundTaskV2 | undefined>;
  readonly announceDeltas: ReadonlyMap<string, PersistedAnnouncement | undefined>;
  readonly idempotencyDeltas: ReadonlyMap<string, string | undefined>;
}

/**
 * 只记录“本次事件触及的 key”的增量视图。
 *
 * 写路径不再整表拷贝：校验与提交都只经过这里的小 delta 表，
 * 落盘失败时内存视图从未被修改，不需要回滚整张表。
 */
class LedgerOverlay implements LedgerView {
  readonly taskDeltas = new Map<string, PersistedBackgroundTaskV2 | undefined>();
  readonly announceDeltas = new Map<string, PersistedAnnouncement | undefined>();
  readonly idempotencyDeltas = new Map<string, string | undefined>();

  private readonly baseTasks: ReadonlyMap<string, PersistedBackgroundTaskV2>;
  private readonly baseAnnouncements: ReadonlyMap<string, PersistedAnnouncement>;
  private readonly baseIdempotency: ReadonlyMap<string, string>;

  constructor(
    baseTasks: ReadonlyMap<string, PersistedBackgroundTaskV2>,
    baseAnnouncements: ReadonlyMap<string, PersistedAnnouncement>,
    baseIdempotency: ReadonlyMap<string, string>,
  ) {
    this.baseTasks = baseTasks;
    this.baseAnnouncements = baseAnnouncements;
    this.baseIdempotency = baseIdempotency;
  }

  getTask(taskId: string): PersistedBackgroundTaskV2 | undefined {
    return this.taskDeltas.has(taskId)
      ? this.taskDeltas.get(taskId)
      : this.baseTasks.get(taskId);
  }

  setTask(task: PersistedBackgroundTaskV2): void {
    this.taskDeltas.set(task.taskId, task);
  }

  deleteTask(taskId: string): void {
    this.taskDeltas.set(taskId, undefined);
  }

  getAnnouncement(announceId: string): PersistedAnnouncement | undefined {
    return this.announceDeltas.has(announceId)
      ? this.announceDeltas.get(announceId)
      : this.baseAnnouncements.get(announceId);
  }

  setAnnouncement(announcement: PersistedAnnouncement): void {
    const previous = this.getAnnouncement(announcement.announceId);
    this.announceDeltas.set(announcement.announceId, announcement);
    if (previous?.idempotencyKey !== undefined
      && previous.idempotencyKey !== announcement.idempotencyKey
      && this.getAnnouncementIdForKey(previous.idempotencyKey) === announcement.announceId) {
      this.idempotencyDeltas.set(previous.idempotencyKey, undefined);
    }
    if (announcement.idempotencyKey !== undefined) {
      this.idempotencyDeltas.set(announcement.idempotencyKey, announcement.announceId);
    }
  }

  getAnnouncementIdForKey(key: string): string | undefined {
    return this.idempotencyDeltas.has(key)
      ? this.idempotencyDeltas.get(key)
      : this.baseIdempotency.get(key);
  }

  hasPendingAnnouncementForTask(taskId: string): boolean {
    const matches = (announcement: PersistedAnnouncement | undefined): boolean =>
      announcement !== undefined
      && announcement.status === 'pending'
      && announcement.sourceRefs.some((ref) => ref.taskId === taskId);
    for (const [announceId, announcement] of this.baseAnnouncements) {
      const current = this.announceDeltas.has(announceId)
        ? this.announceDeltas.get(announceId)
        : announcement;
      if (matches(current)) return true;
    }
    for (const [announceId, announcement] of this.announceDeltas) {
      if (this.baseAnnouncements.has(announceId)) continue;
      if (matches(announcement)) return true;
    }
    return false;
  }

  resetSnapshot(
    tasks: readonly PersistedBackgroundTaskV2[],
    announcements: readonly PersistedAnnouncement[],
  ): void {
    this.taskDeltas.clear();
    this.announceDeltas.clear();
    this.idempotencyDeltas.clear();
    for (const taskId of this.baseTasks.keys()) this.taskDeltas.set(taskId, undefined);
    for (const announceId of this.baseAnnouncements.keys()) {
      this.announceDeltas.set(announceId, undefined);
    }
    for (const key of this.baseIdempotency.keys()) this.idempotencyDeltas.set(key, undefined);
    for (const task of tasks) this.taskDeltas.set(task.taskId, task);
    for (const announcement of announcements) {
      this.announceDeltas.set(announcement.announceId, announcement);
      if (announcement.idempotencyKey !== undefined) {
        this.idempotencyDeltas.set(announcement.idempotencyKey, announcement.announceId);
      }
    }
  }
}

// ---------------------------------------------------------------- 事件回放

function validateTxEnvelope(value: unknown): LedgerV2TxEnvelope {
  if (!isRecord(value)) fail('event.tx must be an object');
  const id = requireNonEmptyString(value['id'], 'event.tx.id');
  const total = requirePositiveSafeInteger(value['total'], 'event.tx.total');
  if (total < 2) fail('event.tx.total must be at least 2');
  const index = value['index'];
  if (typeof index !== 'number' || !Number.isSafeInteger(index) || index < 0 || index >= total) {
    fail('event.tx.index is out of range');
  }
  return { id, index, total };
}

function validateEnvelope(value: unknown, file: string): LedgerV2Event {
  if (!isRecord(value)) fail('event must be an object');
  if (value['schema'] !== LEDGER_SCHEMA_VERSION) {
    throw new LedgerSchemaMismatchError(value['schema'], file);
  }
  const ledgerSeq = requirePositiveSafeInteger(value['ledgerSeq'], 'event.ledgerSeq');
  const type = value['type'];
  if (typeof type !== 'string' || !EVENT_TYPES.has(type)) {
    fail('event.type is invalid');
  }
  const processEpoch = requireNonEmptyString(value['processEpoch'], 'event.processEpoch');
  const taskId = value['taskId'] === undefined
    ? undefined
    : requireNonEmptyString(value['taskId'], 'event.taskId');
  const attemptId = value['attemptId'] === undefined
    ? undefined
    : requireNonEmptyString(value['attemptId'], 'event.attemptId');
  const tx = value['tx'] === undefined ? undefined : validateTxEnvelope(value['tx']);
  if (!isRecord(value['payload'])) {
    fail(type === 'attempt.speech_claimed'
      ? 'attempt.speech_claimed payload must be an object'
      : 'event.payload must be an object');
  }
  if (type === 'attempt.speech_claimed') {
    const payload = value['payload'] as Record<string, unknown>;
    const atMs = requireFiniteNumber(payload['atMs'], 'attempt.speech_claimed atMs');
    if (atMs < 0) fail('attempt.speech_claimed atMs must be non-negative');
  }
  return {
    schema: LEDGER_SCHEMA_VERSION,
    ledgerSeq,
    type: type as LedgerV2EventType,
    ...(taskId === undefined ? {} : { taskId }),
    ...(attemptId === undefined ? {} : { attemptId }),
    processEpoch,
    ...(tx === undefined ? {} : { tx }),
    payload: value['payload'] as unknown as LedgerV2PayloadByType[LedgerV2EventType],
  };
}

function replaceAttempt(
  task: PersistedBackgroundTaskV2,
  attempt: PersistedAttemptV2,
  atMs: number,
): PersistedBackgroundTaskV2 {
  return {
    ...task,
    updatedAtMs: atMs,
    attempts: task.attempts.map((entry) =>
      entry.attemptId === attempt.attemptId ? attempt : entry),
  };
}

function activeAttemptForEvent(
  view: LedgerView,
  event: LedgerV2Event,
): {
  readonly task: PersistedBackgroundTaskV2;
  readonly attempt: PersistedAttemptV2;
  readonly taskId: string;
  readonly attemptId: string;
} {
  const taskId = requireNonEmptyString(event.taskId, 'event.taskId');
  const attemptId = requireNonEmptyString(event.attemptId, 'event.attemptId');
  const task = view.getTask(taskId);
  if (task === undefined) fail(`unknown task ${taskId}`);
  if (task.activeAttemptId !== attemptId) {
    fail(`attempt ${attemptId} is not the active attempt of ${taskId}`);
  }
  const attempt = task.attempts.find((entry) => entry.attemptId === attemptId);
  if (attempt === undefined) fail(`unknown attempt ${taskId}:${attemptId}`);
  if (attempt.supersededBy !== undefined) fail(`attempt ${taskId}:${attemptId} is superseded`);
  return { task, attempt, taskId, attemptId };
}

function applyEvent(view: LedgerView, event: LedgerV2Event): void {
  const payload = event.payload as unknown as Record<string, unknown>;

  switch (event.type) {
    case 'task.created': {
      const task = copyTaskV2(payload['task']);
      const taskId = requireNonEmptyString(event.taskId, 'event.taskId');
      const attemptId = requireNonEmptyString(event.attemptId, 'event.attemptId');
      if (view.getTask(task.taskId) !== undefined) {
        fail(`task ${task.taskId} already exists`);
      }
      if (task.taskId !== taskId) fail('task.created taskId mismatch');
      if (task.activeAttemptId !== attemptId) fail('task.created active attempt mismatch');
      if (task.attempts.length !== 1) fail('task.created must contain exactly one attempt');
      const attempt = task.attempts[0];
      if (attempt === undefined || attempt.state !== 'queued') {
        fail('task.created attempt must be queued');
      }
      if (attempt.processEpoch !== event.processEpoch) {
        fail('task.created attempt processEpoch mismatch');
      }
      if (attempt.binding !== undefined
        || attempt.cancelRequested === true
        || attempt.deferredResult !== undefined
        || attempt.result !== undefined
        || attempt.supersededBy !== undefined) {
        fail('task.created cannot carry execution state');
      }
      view.setTask(task);
      return;
    }

    case 'attempt.started': {
      const { task, attempt } = activeAttemptForEvent(view, event);
      if (attempt.state !== 'queued') fail('attempt.started requires a queued attempt');
      const atMs = requireFiniteNumber(payload['atMs'], 'attempt.started atMs');
      view.setTask(replaceAttempt(task, { ...attempt, state: 'running' }, atMs));
      return;
    }

    case 'attempt.handoff': {
      const { task, attempt } = activeAttemptForEvent(view, event);
      if (attempt.state !== 'running') fail('attempt.handoff requires a running attempt');
      if (attempt.result !== undefined || attempt.deferredResult !== undefined) {
        fail('attempt.handoff cannot change a settled attempt');
      }
      const binding = copyHandoffBinding(payload['binding']);
      const atMs = requireFiniteNumber(payload['atMs'], 'attempt.handoff atMs');
      const merged = mergeBindings(attempt.binding, binding);
      view.setTask(replaceAttempt(task, { ...attempt, binding: merged }, atMs));
      return;
    }

    case 'attempt.result': {
      const { task, attempt } = activeAttemptForEvent(view, event);
      if (attempt.state !== 'running' && attempt.state !== 'unknown') {
        fail('attempt.result requires a running or unknown attempt');
      }
      if (attempt.cancelRequested === true) {
        fail('attempt.result must be deferred while cancel is pending');
      }
      if (attempt.result !== undefined) fail('attempt.result is already settled');
      if (attempt.deferredResult !== undefined) {
        fail('attempt.result cannot replace a deferred result');
      }
      if (attempt.state === 'unknown' && !hasContinuableTarget(attempt)) {
        fail('attempt.result from unknown requires a persisted handoff target');
      }
      const result = copyExecutionResult(payload['result']);
      if (result.attemptId !== attempt.attemptId) {
        fail('attempt.result result.attemptId mismatch');
      }
      const atMs = requireFiniteNumber(payload['atMs'], 'attempt.result atMs');
      const { cancelRequested: _cancelRequested, deferredResult: _deferredResult, ...rest } = attempt;
      view.setTask(replaceAttempt(task, {
        ...rest,
        state: result.status,
        result,
      }, atMs));
      return;
    }

    case 'attempt.speech_claimed': {
      // 认领按「task/attempt 是否存在」查找：允许 running、非 active、已 superseded
      // 的现存 attempt；不要求已有 result 或处于终态。
      const taskId = requireNonEmptyString(event.taskId, 'event.taskId');
      const attemptId = requireNonEmptyString(event.attemptId, 'event.attemptId');
      const task = view.getTask(taskId);
      if (task === undefined) fail(`unknown task ${taskId}`);
      const attempt = task.attempts.find((entry) => entry.attemptId === attemptId);
      if (attempt === undefined) fail(`unknown attempt ${taskId}:${attemptId}`);
      const atMs = requireFiniteNumber(payload['atMs'], 'attempt.speech_claimed atMs');
      if (atMs < 0) fail('attempt.speech_claimed atMs must be non-negative');
      if (attempt.speechEnqueued === true) return;
      view.setTask(replaceAttempt(task, { ...attempt, speechEnqueued: true as const }, atMs));
      return;
    }

    case 'attempt.result_deferred': {
      const { task, attempt } = activeAttemptForEvent(view, event);
      if (attempt.state !== 'running' && attempt.state !== 'unknown') {
        fail('attempt.result_deferred requires a running or unknown attempt');
      }
      if (attempt.cancelRequested !== true) {
        fail('attempt.result_deferred requires a cancel request');
      }
      if (attempt.result !== undefined) {
        fail('attempt.result_deferred cannot follow a settled result');
      }
      if (attempt.deferredResult !== undefined) {
        fail('attempt.result_deferred accepts only the first result');
      }
      if (attempt.state === 'unknown' && !hasContinuableTarget(attempt)) {
        fail('attempt.result_deferred from unknown requires a persisted handoff target');
      }
      const result = copyExecutionResult(payload['result']);
      if (result.attemptId !== attempt.attemptId) {
        fail('attempt.result_deferred result.attemptId mismatch');
      }
      if (!task.silent) {
        buildAnnouncementPayload(result, undefined);
      }
      requireNonEmptyString(payload['reason'], 'attempt.result_deferred reason');
      const atMs = requireFiniteNumber(payload['atMs'], 'attempt.result_deferred atMs');
      view.setTask(replaceAttempt(task, { ...attempt, deferredResult: result }, atMs));
      return;
    }

    case 'attempt.unknown':
    case 'attempt.recovered_unknown': {
      const taskId = requireNonEmptyString(event.taskId, 'event.taskId');
      const attemptId = requireNonEmptyString(event.attemptId, 'event.attemptId');
      const task = view.getTask(taskId);
      if (task === undefined) fail(`unknown task ${taskId}`);
      const attempt = task.attempts.find((entry) => entry.attemptId === attemptId);
      if (attempt === undefined) fail(`unknown attempt ${taskId}:${attemptId}`);
      if (event.type === 'attempt.unknown') {
        if (task.activeAttemptId !== attemptId) {
          fail('attempt.unknown requires the active attempt');
        }
        if (attempt.supersededBy !== undefined) fail('attempt.unknown cannot use a superseded attempt');
      } else if (attempt.processEpoch === event.processEpoch) {
        fail('attempt.recovered_unknown cannot recover the current process epoch');
      }
      if (attempt.state !== 'queued' && attempt.state !== 'running') {
        fail(`${event.type} requires a queued or running attempt`);
      }
      requireNonEmptyString(payload['reason'], `${event.type} reason`);
      const atMs = requireFiniteNumber(payload['atMs'], `${event.type} atMs`);
      view.setTask(replaceAttempt(task, { ...attempt, state: 'unknown' }, atMs));
      return;
    }

    case 'attempt.cancel_requested': {
      const { task, attempt } = activeAttemptForEvent(view, event);
      if (!CANCELABLE_STATES.has(attempt.state)) {
        fail('attempt.cancel_requested state is invalid');
      }
      if (attempt.result !== undefined) {
        fail('attempt.cancel_requested cannot follow a settled result');
      }
      if (attempt.deferredResult !== undefined) {
        fail('attempt.cancel_requested cannot follow a deferred result');
      }
      if (attempt.cancelRequested === true) fail('attempt.cancel_requested is already set');
      requireNonEmptyString(payload['reason'], 'attempt.cancel_requested reason');
      const atMs = requireFiniteNumber(payload['atMs'], 'attempt.cancel_requested atMs');
      view.setTask(replaceAttempt(task, { ...attempt, cancelRequested: true }, atMs));
      return;
    }

    case 'attempt.cancel_rejected': {
      const { task, attempt } = activeAttemptForEvent(view, event);
      if (attempt.cancelRequested !== true) {
        fail('attempt.cancel_rejected requires a cancel request');
      }
      if (!CANCELABLE_STATES.has(attempt.state)) fail('attempt.cancel_rejected state is invalid');
      if (attempt.result !== undefined) {
        fail('attempt.cancel_rejected cannot follow a settled result');
      }
      requireNonEmptyString(payload['reason'], 'attempt.cancel_rejected reason');
      const atMs = requireFiniteNumber(payload['atMs'], 'attempt.cancel_rejected atMs');
      const resultValue = payload['result'];
      if (resultValue === undefined) {
        if (attempt.deferredResult !== undefined) {
          fail('attempt.cancel_rejected must settle its deferred result');
        }
        const { cancelRequested: _cancelRequested, ...rest } = attempt;
        view.setTask(replaceAttempt(task, rest, atMs));
        return;
      }
      const deferred = attempt.deferredResult;
      if (deferred === undefined) {
        fail('attempt.cancel_rejected has no deferred result to settle');
      }
      const result = copyExecutionResult(resultValue);
      if (result.attemptId !== attempt.attemptId) {
        fail('attempt.cancel_rejected result.attemptId mismatch');
      }
      if (!sameExecutionResult(deferred, result)) {
        fail('attempt.cancel_rejected result does not match the deferred result');
      }
      const {
        cancelRequested: _cancelRequested,
        deferredResult: _deferredResult,
        ...rest
      } = attempt;
      view.setTask(replaceAttempt(task, { ...rest, state: result.status, result }, atMs));
      return;
    }

    case 'attempt.cancelled': {
      const { task, attempt } = activeAttemptForEvent(view, event);
      if (attempt.cancelRequested !== true) {
        fail('attempt.cancelled requires a cancel request');
      }
      if (!CANCELABLE_STATES.has(attempt.state)) fail('attempt.cancelled state is invalid');
      if (attempt.result !== undefined) {
        fail('attempt.cancelled cannot follow a settled result');
      }
      requireNonEmptyString(payload['reason'], 'attempt.cancelled reason');
      const atMs = requireFiniteNumber(payload['atMs'], 'attempt.cancelled atMs');
      const {
        cancelRequested: _cancelRequested,
        deferredResult: _deferredResult,
        ...rest
      } = attempt;
      view.setTask(replaceAttempt(task, { ...rest, state: 'cancelled' }, atMs));
      return;
    }

    case 'attempt.retry_started': {
      const taskId = requireNonEmptyString(event.taskId, 'event.taskId');
      const nextAttemptId = requireNonEmptyString(event.attemptId, 'event.attemptId');
      const previousAttemptId = requireNonEmptyString(
        payload['previousAttemptId'],
        'attempt.retry_started previousAttemptId',
      );
      if (previousAttemptId === nextAttemptId) {
        fail('attempt.retry_started needs a new attempt id');
      }
      if (typeof payload['reason'] !== 'string') {
        fail('attempt.retry_started reason must be a string');
      }
      const task = view.getTask(taskId);
      if (task === undefined) fail(`unknown task ${taskId}`);
      if (task.activeAttemptId !== previousAttemptId) {
        fail('attempt.retry_started requires the active attempt');
      }
      const previous = task.attempts.find((entry) => entry.attemptId === previousAttemptId);
      if (previous === undefined) fail(`unknown attempt ${taskId}:${previousAttemptId}`);
      if (!RETRYABLE_STATES.has(previous.state)) {
        fail('attempt.retry_started state is not retryable');
      }
      if (previous.cancelRequested === true) {
        fail('attempt.retry_started cannot run while cancel is pending');
      }
      if (previous.supersededBy !== undefined) {
        fail('attempt.retry_started cannot retry a superseded attempt');
      }
      if (task.attempts.some((attempt) => attempt.attemptId === nextAttemptId)) {
        fail('attempt.retry_started reused an attempt id');
      }
      const bindingValue = payload['binding'];
      const binding = bindingValue === undefined ? undefined : copyHandoffBinding(bindingValue);
      if (previous.binding === undefined) {
        if (binding !== undefined) {
          fail('attempt.retry_started cannot introduce a continuation descriptor');
        }
      } else {
        if (binding === undefined) {
          fail('attempt.retry_started must copy the continuation descriptor');
        }
        if (binding.delegated) fail('attempt.retry_started must not delegate during retry');
        if (binding.kind !== previous.binding.kind
          || binding.asyncTargetId !== previous.binding.asyncTargetId
          || binding.childId !== previous.binding.childId
          || binding.childLabel !== previous.binding.childLabel
          || binding.childCreatedAt !== previous.binding.childCreatedAt
          || binding.parentSessionId !== previous.binding.parentSessionId
          || binding.dshSessionId !== previous.binding.dshSessionId
          || binding.toolCallId !== previous.binding.toolCallId) {
          fail('attempt.retry_started changed the continuation descriptor');
        }
      }
      const atMs = requireFiniteNumber(payload['atMs'], 'attempt.retry_started atMs');
      const superseded: PersistedAttemptV2 = { ...previous, supersededBy: nextAttemptId };
      const fresh: PersistedAttemptV2 = {
        attemptId: nextAttemptId,
        state: 'queued',
        processEpoch: event.processEpoch,
        ...(binding === undefined ? {} : { binding }),
      };
      view.setTask({
        ...task,
        activeAttemptId: nextAttemptId,
        updatedAtMs: atMs,
        attempts: [
          ...task.attempts.map((attempt) =>
            attempt.attemptId === previousAttemptId ? superseded : attempt),
          fresh,
        ],
      });
      return;
    }

    case 'task.pruned': {
      const taskId = requireNonEmptyString(event.taskId, 'event.taskId');
      const task = view.getTask(taskId);
      if (task === undefined) fail(`unknown task ${taskId}`);
      if (event.attemptId !== undefined) {
        const attemptId = requireNonEmptyString(event.attemptId, 'event.attemptId');
        if (task.activeAttemptId !== attemptId) fail('task.pruned requires the active attempt');
      }
      if (payload['reason'] !== undefined && typeof payload['reason'] !== 'string') {
        fail('task.pruned reason must be a string');
      }
      requireFiniteNumber(payload['atMs'], 'task.pruned atMs');
      if (task.attempts.some((attempt) =>
        attempt.state === 'queued' || attempt.state === 'running')) {
        fail('task.pruned task still has an active attempt');
      }
      if (view.hasPendingAnnouncementForTask(task.taskId)) {
        fail('task.pruned task still has a pending announcement');
      }
      view.deleteTask(task.taskId);
      return;
    }

    case 'ledger.snapshot': {
      const rawTasks = payload['tasks'];
      if (!Array.isArray(rawTasks)) fail('ledger.snapshot tasks must be an array');
      const rawAnnouncements = payload['announcements'];
      if (!Array.isArray(rawAnnouncements)) {
        fail('ledger.snapshot announcements must be an array');
      }
      requireFiniteNumber(payload['atMs'], 'ledger.snapshot atMs');
      const taskIds = new Set<string>();
      const tasks: PersistedBackgroundTaskV2[] = [];
      for (const entry of rawTasks) {
        const task = copyTaskV2(entry);
        if (taskIds.has(task.taskId)) {
          fail(`ledger.snapshot contains duplicate task ${task.taskId}`);
        }
        taskIds.add(task.taskId);
        tasks.push(task);
      }
      const announceIds = new Set<string>();
      const idempotencyKeys = new Set<string>();
      const announcements: PersistedAnnouncement[] = [];
      for (const entry of rawAnnouncements) {
        const announcement = copyAnnouncement(entry);
        if (announceIds.has(announcement.announceId)) {
          fail(`ledger.snapshot contains duplicate announcement ${announcement.announceId}`);
        }
        announceIds.add(announcement.announceId);
        if (announcement.idempotencyKey !== undefined) {
          if (idempotencyKeys.has(announcement.idempotencyKey)) {
            fail(`ledger.snapshot contains duplicate idempotency key ${announcement.idempotencyKey}`);
          }
          idempotencyKeys.add(announcement.idempotencyKey);
        }
        announcements.push(announcement);
      }
      view.resetSnapshot(tasks, announcements);
      return;
    }

    case 'announce.enqueued': {
      const announcement = copyAnnouncement(payload['announcement']);
      if (
        announcement.status !== 'pending'
        || announcement.attempts.length !== 0
        || announcement.coveredRefs.length !== 0
        || announcement.earlyInterruptCount !== 0
        || announcement.remainingText !== undefined
        || announcement.updatedAtMs !== announcement.createdAtMs
      ) {
        fail(`announce.enqueued ${announcement.announceId} must start in clean pending state`);
      }
      if (view.getAnnouncement(announcement.announceId) !== undefined) {
        fail(`announcement ${announcement.announceId} already exists`);
      }
      if (announcement.idempotencyKey !== undefined
        && view.getAnnouncementIdForKey(announcement.idempotencyKey) !== undefined) {
        fail(`idempotency key ${announcement.idempotencyKey} already exists`);
      }
      view.setAnnouncement(announcement);
      for (const ref of announcement.sourceRefs) {
        const task = view.getTask(ref.taskId);
        if (task === undefined) continue;
        const attempt = task.attempts.find((entry) => entry.attemptId === ref.attemptId);
        if (attempt === undefined || attempt.speechEnqueued === true) continue;
        view.setTask({
          ...task,
          attempts: task.attempts.map((entry) =>
            entry.attemptId === ref.attemptId ? { ...entry, speechEnqueued: true as const } : entry),
        });
      }
      return;
    }

    case 'announce.attempted': {
      const announceId = requireNonEmptyString(payload['announceId'], 'announce.attempted announceId');
      const current = view.getAnnouncement(announceId);
      if (current === undefined) fail(`unknown announcement ${announceId}`);
      const outcome = copyDeliveryOutcome(payload['outcome']);
      const atMs = requireFiniteNumber(payload['atMs'], 'announce.attempted atMs');
      const transition = applyDeliveryAttempt(current, outcome, atMs);
      if (!transition.changed) {
        fail(`announce.attempted has no effect on announcement ${announceId}`);
      }
      view.setAnnouncement(copyAnnouncement(transition.announcement));
      return;
    }

    case 'announce.source_covered': {
      const announceId = requireNonEmptyString(
        payload['announceId'],
        'announce.source_covered announceId',
      );
      const current = view.getAnnouncement(announceId);
      if (current === undefined) fail(`unknown announcement ${announceId}`);
      const ref = copyAttemptRef(payload['ref'], 'announce.source_covered ref');
      const reason = optionalDisplayString(
        payload['reason'],
        'announce.source_covered reason',
      );
      const atMs = requireFiniteNumber(payload['atMs'], 'announce.source_covered atMs');
      const transition = applySourceCovered(current, ref, reason, atMs);
      if (!transition.changed) {
        fail(`announce.source_covered has no effect on announcement ${announceId}`);
      }
      view.setAnnouncement(copyAnnouncement(transition.announcement));
      return;
    }

    default:
      fail(`unsupported event type ${String(event.type)}`);
  }
}

interface ReplayResult {
  readonly tasks: Map<string, PersistedBackgroundTaskV2>;
  readonly announcements: Map<string, PersistedAnnouncement>;
  readonly idempotency: Map<string, string>;
  readonly nextSeq: number;
  readonly truncateTo: number | undefined;
  /** 已提交回放的事件总数（不含被截断的尾部半行/未完成事务）。 */
  readonly eventCount: number;
  /** 有效回放前缀的字节数；发生截断时等于 `truncateTo`，否则为文件原长。 */
  readonly fileBytes: number;
}

function materialize(overlay: LedgerOverlay): {
  readonly tasks: Map<string, PersistedBackgroundTaskV2>;
  readonly announcements: Map<string, PersistedAnnouncement>;
  readonly idempotency: Map<string, string>;
} {
  const tasks = new Map<string, PersistedBackgroundTaskV2>();
  for (const [taskId, task] of overlay.taskDeltas) {
    if (task !== undefined) tasks.set(taskId, task);
  }
  const announcements = new Map<string, PersistedAnnouncement>();
  for (const [announceId, announcement] of overlay.announceDeltas) {
    if (announcement !== undefined) announcements.set(announceId, announcement);
  }
  const idempotency = new Map<string, string>();
  for (const [key, announceId] of overlay.idempotencyDeltas) {
    if (announceId !== undefined) idempotency.set(key, announceId);
  }
  return { tasks, announcements, idempotency };
}

function applyCommittedGroup(view: LedgerView, group: readonly LedgerV2Event[]): number {
  const requiredPromotions: Array<{
    readonly taskId: string;
    readonly attemptId: string;
    readonly expectedSpeech: string;
  }> = [];
  const enqueuedInGroup: PersistedAnnouncement[] = [];
  let nextSeq = 1;

  for (const event of group) {
    if (event.type === 'attempt.cancel_rejected') {
      const payload = event.payload as unknown as Record<string, unknown>;
      if (payload['result'] !== undefined) {
        const taskId = requireNonEmptyString(event.taskId, 'event.taskId');
        const attemptId = requireNonEmptyString(event.attemptId, 'event.attemptId');
        const task = view.getTask(taskId);
        if (task !== undefined && !task.silent) {
          const expected = buildAnnouncementPayload(copyExecutionResult(payload['result']), undefined);
          requiredPromotions.push({ taskId, attemptId, expectedSpeech: expected.speech });
        }
      }
    }
    applyEvent(view, event);
    if (event.type === 'announce.enqueued') {
      const payload = event.payload as unknown as Record<string, unknown>;
      const rawAnn = payload['announcement'];
      if (isRecord(rawAnn) && typeof rawAnn['announceId'] === 'string') {
        const stored = view.getAnnouncement(rawAnn['announceId']);
        if (stored !== undefined) enqueuedInGroup.push(stored);
      }
    }
    nextSeq = event.ledgerSeq + 1;
  }

  for (const req of requiredPromotions) {
    const matched = enqueuedInGroup.some((ann) =>
      ann.payload.speech === req.expectedSpeech
      && ann.sourceRefs.some((ref) => ref.taskId === req.taskId && ref.attemptId === req.attemptId),
    );
    if (!matched) {
      fail('non-silent attempt.cancel_rejected with deferred result requires paired announce.enqueued with matching speech in same tx');
    }
  }
  return nextSeq;
}

function replayLedger(file: string): ReplayResult {
  const overlay = new LedgerOverlay(
    new Map<string, PersistedBackgroundTaskV2>(),
    new Map<string, PersistedAnnouncement>(),
    new Map<string, string>(),
  );
  if (!existsSync(file)) {
    return {
      ...materialize(overlay),
      nextSeq: 1,
      truncateTo: undefined,
      eventCount: 0,
      fileBytes: 0,
    };
  }

  const raw = readFileSync(file);
  let complete: Buffer;
  let truncateTo: number | undefined;
  if (raw.length === 0) {
    complete = raw;
  } else if (raw[raw.length - 1] === 0x0a) {
    complete = raw;
  } else {
    // 最后一条不完整尾行只可能是崩溃留下的半行；回放忽略它，成功打开后截掉，
    // 保证下一次追加从行边界开始。
    const lastNewline = raw.lastIndexOf(0x0a);
    const end = lastNewline + 1;
    complete = raw.subarray(0, end);
    truncateTo = end;
  }

  let nextSeq = 1;
  let eventCount = 0;
  if (complete.length > 0) {
    let lastSeq = 0;
    let offset = 0;
    let pendingTx: {
      readonly id: string;
      readonly total: number;
      readonly startByteOffset: number;
      readonly events: LedgerV2Event[];
    } | null = null;

    while (offset < complete.length) {
      const nl = complete.indexOf(0x0a, offset);
      if (nl < 0) break;
      const lineStartOffset = offset;
      let line: string;
      try {
        line = UTF8_DECODER.decode(complete.subarray(offset, nl));
      } catch (error) {
        const detail = error instanceof Error ? error.message : String(error);
        fail(`invalid UTF-8 row: ${detail}`);
      }
      offset = nl + 1;

      let parsed: unknown;
      try {
        parsed = JSON.parse(line);
      } catch (error) {
        const detail = error instanceof Error ? error.message : String(error);
        fail(`invalid JSON row: ${detail}`);
      }
      const event = validateEnvelope(parsed, file);
      // 压缩后的文件首行是 ledger.snapshot，可携带任意正安全整数序号；其余首行仍从 1 开始。
      if (
        lastSeq === 0
        && event.ledgerSeq !== 1
        && !(event.type === 'ledger.snapshot' && event.tx === undefined)
      ) {
        fail('ledgerSeq must start at 1');
      }
      if (event.ledgerSeq <= lastSeq) {
        fail('ledgerSeq must be strictly increasing');
      }
      lastSeq = event.ledgerSeq;

      if (event.tx === undefined) {
        if (pendingTx !== null) {
          fail(`incomplete transaction ${pendingTx.id} before non-tx event`);
        }
        nextSeq = applyCommittedGroup(overlay, [event]);
        eventCount += 1;
        continue;
      }

      if (pendingTx === null) {
        if (event.tx.index !== 0) {
          fail(`transaction ${event.tx.id} must start at index 0`);
        }
        pendingTx = {
          id: event.tx.id,
          total: event.tx.total,
          startByteOffset: lineStartOffset,
          events: [event],
        };
      } else {
        if (
          event.tx.id !== pendingTx.id
          || event.tx.total !== pendingTx.total
          || event.tx.index !== pendingTx.events.length
        ) {
          fail(`corrupt or interleaved transaction ${event.tx.id}`);
        }
        pendingTx.events.push(event);
      }

      if (pendingTx.events.length === pendingTx.total) {
        nextSeq = applyCommittedGroup(overlay, pendingTx.events);
        eventCount += pendingTx.events.length;
        pendingTx = null;
      }
    }

    if (pendingTx !== null) {
      // 文件尾部存在未凑齐 tx.total 的半截多事件事务：先在临时子视图上校验已完整落盘的
      // 每条事件 payload 与状态机合法性（防止把损坏的完整行误当成崩溃半截事务吞掉），
      // 全部合法时再整体回滚并截断到该事务首行之前。
      const committed = materialize(overlay);
      const scratch = new LedgerOverlay(
        committed.tasks,
        committed.announcements,
        committed.idempotency,
      );
      for (const buffered of pendingTx.events) {
        applyEvent(scratch, buffered);
      }
      truncateTo = pendingTx.startByteOffset;
    }
  }

  return {
    ...materialize(overlay),
    nextSeq,
    truncateTo,
    eventCount,
    fileBytes: truncateTo ?? raw.length,
  };
}

// ---------------------------------------------------------------- 单写者硬链接锁

interface LockRecord {
  readonly processEpoch: string;
  readonly pid: number;
  readonly hostname: string;
}

interface LockOwner {
  readonly processEpoch: string;
  readonly dev: bigint;
  readonly ino: bigint;
}

interface AcquireLockOptions {
  readonly log?: (line: string) => void;
  readonly isPidAlive?: (pid: number) => boolean;
}

export type StaleLockInspection =
  | { readonly status: 'missing' }
  | { readonly status: 'live_or_invalid' }
  | {
    readonly status: 'stale';
    readonly dev: bigint;
    readonly ino: bigint;
    readonly record: LockRecord;
  };

/** 锁文件最大字节数；超过此长度的锁一律视为损坏并 fail-closed。 */
export const MAX_LOCK_BYTES = 4096;

const LOCK_READ_FLAGS = constants.O_RDONLY
  | (constants.O_NOFOLLOW ?? 0)
  | (constants.O_NONBLOCK ?? 0);

/**
 * 默认进程存活探测：仅 `ESRCH` 判死，其余错误（`EPERM` / `EINVAL` 等）一律保守判活。
 */
export function defaultIsPidAlive(pid: number): boolean {
  try {
    process.kill(pid, 0);
    return true;
  } catch (error) {
    return (error as NodeJS.ErrnoException | undefined)?.code !== 'ESRCH';
  }
}

function isAlreadyExists(error: unknown): boolean {
  return (error as NodeJS.ErrnoException | undefined)?.code === 'EEXIST';
}

/** 有界读取锁文件：最多 `maxBytes + 1` 字节，超出即判损坏（防并发追加膨胀）。 */
function readBoundedLockText(fd: number, maxBytes: number): string | undefined {
  const buffer = Buffer.allocUnsafe(maxBytes + 1);
  let total = 0;
  try {
    while (total < buffer.length) {
      const bytesRead = readSync(fd, buffer, total, buffer.length - total, total);
      if (bytesRead === 0) break;
      total += bytesRead;
    }
  } catch {
    return undefined;
  }
  if (total > maxBytes) return undefined;
  try {
    return UTF8_DECODER.decode(buffer.subarray(0, total));
  } catch {
    return undefined;
  }
}

/**
 * 严格校验锁文件是否属于同主机已死亡进程。
 *
 * 先以 `lstatSync` 拒绝符号链接、非常规文件与超大文件（不打开、不解链），再以
 * `O_NOFOLLOW` 打开并核对 `(dev, ino)`，最后校验记录字段与进程存活状态。任何
 * 不确定情况都返回 `live_or_invalid`，绝不把活进程或损坏锁误判为陈旧。
 */
export function inspectStaleLock(
  path: string,
  isPidAlive: (pid: number) => boolean = defaultIsPidAlive,
): StaleLockInspection {
  let initialStat: BigIntStats;
  try {
    initialStat = lstatSync(path, { bigint: true });
  } catch (error) {
    return isMissingPath(error) ? { status: 'missing' } : { status: 'live_or_invalid' };
  }
  if (
    initialStat.isSymbolicLink()
    || !initialStat.isFile()
    || initialStat.size > BigInt(MAX_LOCK_BYTES)
  ) {
    return { status: 'live_or_invalid' };
  }

  let fd: number | undefined;
  try {
    fd = openSync(path, LOCK_READ_FLAGS);
    const fdStat = fstatSync(fd, { bigint: true });
    if (
      fdStat.dev !== initialStat.dev
      || fdStat.ino !== initialStat.ino
      || !fdStat.isFile()
      || fdStat.size > BigInt(MAX_LOCK_BYTES)
    ) {
      return { status: 'live_or_invalid' };
    }
    const text = readBoundedLockText(fd, MAX_LOCK_BYTES);
    if (text === undefined) return { status: 'live_or_invalid' };

    let parsed: unknown;
    try {
      parsed = JSON.parse(text);
    } catch {
      return { status: 'live_or_invalid' };
    }
    if (!isRecord(parsed)) return { status: 'live_or_invalid' };

    const processEpoch = parsed['processEpoch'];
    const lockPid = parsed['pid'];
    const lockHostname = parsed['hostname'];
    if (typeof processEpoch !== 'string' || processEpoch.trim() === '') {
      return { status: 'live_or_invalid' };
    }
    // 跨主机锁无法用本机 PID 语义判断存活，一律交给原持有者，绝不回收。
    if (typeof lockHostname !== 'string' || lockHostname !== hostname()) {
      return { status: 'live_or_invalid' };
    }
    // 同一进程内重复打开必须 fail-closed：即使自定义探测谎报死亡也不得摘锁。
    if (
      typeof lockPid !== 'number'
      || !Number.isSafeInteger(lockPid)
      || lockPid <= 0
      || lockPid === process.pid
    ) {
      return { status: 'live_or_invalid' };
    }

    let alive: boolean;
    try {
      alive = isPidAlive(lockPid);
    } catch {
      return { status: 'live_or_invalid' };
    }
    // 严格只认 `false`：探针返回 undefined / truthy 等异常值同样 fail-closed。
    if (alive !== false) return { status: 'live_or_invalid' };

    return {
      status: 'stale',
      dev: fdStat.dev,
      ino: fdStat.ino,
      record: { processEpoch, pid: lockPid, hostname: lockHostname },
    };
  } catch (error) {
    return isMissingPath(error) ? { status: 'missing' } : { status: 'live_or_invalid' };
  } finally {
    if (fd !== undefined) {
      try {
        closeSync(fd);
      } catch {
        // ignore close failure
      }
    }
  }
}

/**
 * 核对 `(dev, ino)` 与记录内容后摘除陈旧锁/回收标记。
 *
 * POSIX 在持有 `fd` 期间解链，避免 inode 复用；Windows 关闭 `fd` 后立即重新核对
 * 身份再解链。任何不一致都返回 `false` 且不删除路径。
 */
function unlinkVerifiedStaleLock(
  path: string,
  expected: {
    readonly dev: bigint;
    readonly ino: bigint;
    readonly processEpoch: string;
    readonly pid: number;
  },
): boolean {
  let initialStat: BigIntStats;
  try {
    initialStat = lstatSync(path, { bigint: true });
  } catch {
    return false;
  }
  if (
    initialStat.isSymbolicLink()
    || !initialStat.isFile()
    || initialStat.dev !== expected.dev
    || initialStat.ino !== expected.ino
    || initialStat.size > BigInt(MAX_LOCK_BYTES)
  ) {
    return false;
  }

  let fd: number | undefined;
  let verified = false;
  try {
    fd = openSync(path, LOCK_READ_FLAGS);
    const fdStat = fstatSync(fd, { bigint: true });
    if (
      fdStat.dev !== expected.dev
      || fdStat.ino !== expected.ino
      || !fdStat.isFile()
      || fdStat.size > BigInt(MAX_LOCK_BYTES)
    ) {
      return false;
    }
    const text = readBoundedLockText(fd, MAX_LOCK_BYTES);
    if (text === undefined) return false;
    let parsed: unknown;
    try {
      parsed = JSON.parse(text);
    } catch {
      return false;
    }
    verified = isRecord(parsed)
      && parsed['processEpoch'] === expected.processEpoch
      && parsed['pid'] === expected.pid;
    if (verified && process.platform !== 'win32') {
      // 解链前最后一次核对路径仍指向同一个 inode，尽量缩小
      // “另一回收者已摘除旧锁并发布新锁”的 check-then-unlink 窗口。
      const latestStat = lstatSync(path, { bigint: true });
      if (
        latestStat.isSymbolicLink()
        || !latestStat.isFile()
        || latestStat.dev !== expected.dev
        || latestStat.ino !== expected.ino
      ) {
        return false;
      }
      unlinkSync(path);
      return true;
    }
  } catch {
    return false;
  } finally {
    if (fd !== undefined) {
      try {
        closeSync(fd);
      } catch {
        // ignore close failure
      }
    }
  }
  if (!verified) return false;
  try {
    const afterStat = lstatSync(path, { bigint: true });
    if (
      afterStat.isSymbolicLink()
      || !afterStat.isFile()
      || afterStat.dev !== expected.dev
      || afterStat.ino !== expected.ino
    ) {
      return false;
    }
    unlinkSync(path);
    return true;
  } catch {
    return false;
  }
}

/**
 * 校验路径仍是本进程持有的锁 / 回收标记（只读，不解链）。
 *
 * 回收锁前用它确认 `reclaimMarker` 没有被别的回收者当作死标记清掉并替换，
 * 避免已失去标记的进程继续摘除锁。
 */
function isOwnedLockFileIntact(path: string, owner: LockOwner): boolean {
  let initialStat: BigIntStats;
  try {
    initialStat = lstatSync(path, { bigint: true });
  } catch {
    return false;
  }
  if (
    initialStat.isSymbolicLink()
    || !initialStat.isFile()
    || initialStat.dev !== owner.dev
    || initialStat.ino !== owner.ino
  ) {
    return false;
  }
  let fd: number | undefined;
  try {
    fd = openSync(path, LOCK_READ_FLAGS);
    const fdStat = fstatSync(fd, { bigint: true });
    if (fdStat.dev !== owner.dev || fdStat.ino !== owner.ino) return false;
    const text = readBoundedLockText(fd, MAX_LOCK_BYTES);
    if (text === undefined) return false;
    let parsed: unknown;
    try {
      parsed = JSON.parse(text);
    } catch {
      return false;
    }
    return isRecord(parsed)
      && parsed['processEpoch'] === owner.processEpoch
      && parsed['pid'] === process.pid;
  } catch {
    return false;
  } finally {
    if (fd !== undefined) {
      try {
        closeSync(fd);
      } catch {
        // ignore close failure
      }
    }
  }
}

/** 单条陈旧主锁允许穿越的最大连续死亡回收者链长度（防循环/磁盘污染）。 */
const MAX_RECLAIM_CHAIN = 8;

interface ReclaimDeadLink {
  readonly path: string;
  readonly expected: {
    readonly dev: bigint;
    readonly ino: bigint;
    readonly processEpoch: string;
    readonly pid: number;
  };
}

/**
 * 仅匹配账本锁协议本身产生的临时文件与回收标记名，绝不误伤同目录里的无关文件。
 */
function isProtocolLockArtifactName(lockBase: string, name: string): boolean {
  const prefix = `${lockBase}.`;
  if (!name.startsWith(prefix)) return false;
  const suffix = name.slice(prefix.length);
  return /^(?:tmp-\d+-[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}|tmp-[a-z0-9]+-[a-z0-9-]+|reclaim-\d+-\d+(?:\.clear-\d+-\d+)?(?:\.tmp-[a-z0-9]+-[a-z0-9-]+)?)$/iu
    .test(suffix);
}

/**
 * 以 `${lock}.reclaim-${dev}-${ino}` 为起点的单调内核硬链接链竞争陈旧锁回收权。
 *
 * 关键不变量：在旧主锁被替换为本进程新主锁之前，绝不解链链上任何既有死回收标记。
 * 这样较早槽位始终被死标记占住，后到进程只能沿同一条链推进并在链尾撞上唯一活
 * 回收者的 `EEXIST` 后立即让出；只有唯一胜者在持有链尾标记期间完成旧锁摘除与
 * 新锁发布，发布成功后再在 `finally` 中清理整条死标记链并释放自身尾标记。
 */
function reclaimAndAcquireStaleLock(
  lock: string,
  temp: string,
  stale: Extract<StaleLockInspection, { status: 'stale' }>,
  record: LockRecord,
  isPidAlive: (pid: number) => boolean,
  log: ((line: string) => void) | undefined,
): boolean {
  const baseMarker = `${lock}.reclaim-${stale.dev}-${stale.ino}`;
  const serialized = JSON.stringify(record);
  const deadChain: ReclaimDeadLink[] = [];
  const visitedPaths = new Set<string>();
  const createdTemps: string[] = [];
  let ownedPath: string | undefined;
  let ownedLock: LockOwner | undefined;
  let published = false;
  try {
    let candidate = baseMarker;
    for (let depth = 0; depth < MAX_RECLAIM_CHAIN; depth += 1) {
      if (visitedPaths.has(candidate)) return false;
      visitedPaths.add(candidate);
      const candidateTemp = `${candidate}.tmp-${process.pid}-${randomUUID()}`;
      createdTemps.push(candidateTemp);
      writeFileSync(candidateTemp, serialized, { encoding: 'utf8', flush: true });
      const candidateStat = statSync(candidateTemp, { bigint: true });
      const candidateOwner: LockOwner = {
        processEpoch: record.processEpoch,
        dev: candidateStat.dev,
        ino: candidateStat.ino,
      };
      try {
        linkSync(candidateTemp, candidate);
        ownedPath = candidate;
        ownedLock = candidateOwner;
        break;
      } catch (error) {
        try {
          rmSync(candidateTemp, { force: true });
        } catch {
          // 临时文件清不掉不影响互斥；后续清扫会按死进程规则兜底。
        }
        if (!isAlreadyExists(error)) return false;
        const existing = inspectStaleLock(candidate, isPidAlive);
        // 缺失（刚被释出）或活进程/非法标记：立即让出，绝不抢发锁。
        if (existing.status !== 'stale') return false;
        deadChain.push({
          path: candidate,
          expected: {
            dev: existing.dev,
            ino: existing.ino,
            processEpoch: existing.record.processEpoch,
            pid: existing.record.pid,
          },
        });
        // 按最新死标记的 (dev, ino) 进入下一个原子槽位，文件名长度有界且零解链竞态。
        candidate = `${baseMarker}.clear-${existing.dev}-${existing.ino}`;
      }
    }

    if (ownedPath === undefined || ownedLock === undefined) return false;
    if (!isOwnedLockFileIntact(ownedPath, ownedLock)) return false;

    // 持有链尾互斥标记后，重新打开并核对主锁仍是首次观测的同一死进程 inode。
    const current = inspectStaleLock(lock, isPidAlive);
    if (
      current.status !== 'stale'
      || current.dev !== stale.dev
      || current.ino !== stale.ino
      || current.record.processEpoch !== stale.record.processEpoch
      || current.record.pid !== stale.record.pid
    ) {
      return false;
    }
    const reclaimed = unlinkVerifiedStaleLock(lock, {
      dev: current.dev,
      ino: current.ino,
      processEpoch: current.record.processEpoch,
      pid: current.record.pid,
    });
    if (!reclaimed) return false;
    if (!isOwnedLockFileIntact(ownedPath, ownedLock)) return false;

    // 仍在持有整条互斥链时由唯一胜者发布本进程主锁；发布成功后才清理死标记链。
    try {
      linkSync(temp, lock);
    } catch {
      return false;
    }
    published = true;
    try {
      log?.(`[ledger-v2] reclaimed stale lock ${lock} (dead pid=${stale.record.pid}, epoch=${stale.record.processEpoch})`);
    } catch {
      // 日志回调自身失败不得阻断回收。
    }
    return true;
  } catch {
    return false;
  } finally {
    for (const candidateTemp of createdTemps) {
      try {
        rmSync(candidateTemp, { force: true });
      } catch {
        // 临时文件清不掉不影响主流程；标记归属仍按 inode 校验。
      }
    }
    if (published) {
      for (const link of deadChain) {
        try {
          unlinkVerifiedStaleLock(link.path, link.expected);
        } catch {
          // 单个前驱死标记清理失败不影响已发布的新锁；后续清扫会兜底。
        }
      }
    }
    if (ownedPath !== undefined && ownedLock !== undefined) {
      releaseLockAt(ownedPath, ownedLock);
    }
  }
}

/**
 * 清扫同一账本锁旁由同主机已死进程遗留的协议 `.tmp-*` / `.reclaim-*` 文件。
 *
 * 仅匹配协议命名且 `inspectStaleLock` 明确判为 stale 的常规文件；活进程、同 PID、
 * 跨主机、符号链接、目录、损坏记录与非协议文件名一律原样保留。整段尽力而为。
 */
function sweepStaleLockArtifacts(
  lock: string,
  isPidAlive: (pid: number) => boolean,
): void {
  try {
    const directory = dirname(lock);
    const lockBase = basename(lock);
    // 本进程刚创建的 temp 记录 pid === process.pid，会被 inspectStaleLock
    // 硬保护为 live_or_invalid；这里只清同主机已死进程留下的协议残留。
    let entries: string[] = [];
    try {
      entries = readdirSync(directory);
    } catch {
      return;
    }
    for (const name of entries) {
      if (!isProtocolLockArtifactName(lockBase, name)) continue;
      const candidate = join(directory, name);
      try {
        const inspected = inspectStaleLock(candidate, isPidAlive);
        if (inspected.status !== 'stale') continue;
        unlinkVerifiedStaleLock(candidate, {
          dev: inspected.dev,
          ino: inspected.ino,
          processEpoch: inspected.record.processEpoch,
          pid: inspected.record.pid,
        });
      } catch {
        // 单个候选失败不阻断其余清扫。
      }
    }
  } catch {
    // 清扫是尽力而为；锁已经拿到时任何清扫异常都不得向上冒泡。
  }
}

function acquireLock(
  file: string,
  processEpoch: string,
  options: AcquireLockOptions = {},
): LockOwner {
  const lock = `${file}.lock`;
  const record: LockRecord = { processEpoch, pid: process.pid, hostname: hostname() };
  const isPidAlive = options.isPidAlive ?? defaultIsPidAlive;
  const temp = `${lock}.tmp-${process.pid}-${randomUUID()}`;
  try {
    // 发布前校验：纯空白 epoch 与超过锁上限的记录都在写 temp / 建 .lock 之前拒绝。
    if (processEpoch.trim() === '') {
      throw new Error('processEpoch must not be blank');
    }
    const serialized = JSON.stringify(record);
    if (Buffer.byteLength(serialized, 'utf8') > MAX_LOCK_BYTES) {
      throw new Error(`lock record exceeds ${MAX_LOCK_BYTES} bytes`);
    }
    // 先把完整内容写进同目录临时文件并 fsync，再用硬链接原子发布。这样不存在
    // “锁已出现但内容还没写完”的窗口，也不会覆盖任何既有锁。
    writeFileSync(temp, serialized, { encoding: 'utf8', flush: true });
    const tempStat = statSync(temp, { bigint: true });
    const owner: LockOwner = { processEpoch, dev: tempStat.dev, ino: tempStat.ino };

    let linked = false;
    try {
      linkSync(temp, lock);
      linked = true;
    } catch (error) {
      if (!isAlreadyExists(error)) throw error;
    }
    if (linked) {
      sweepStaleLockArtifacts(lock, isPidAlive);
      return owner;
    }

    const stale = inspectStaleLock(lock, isPidAlive);
    if (stale.status === 'missing') {
      // 原持锁者恰在此刻释放；只重试一次，避免与真正的活锁混淆。
      linkSync(temp, lock);
      sweepStaleLockArtifacts(lock, isPidAlive);
      return owner;
    }
    if (stale.status !== 'stale') {
      throw new Error(`lock ${lock} is held by a live or invalid owner; refusing to reclaim`);
    }

    if (!reclaimAndAcquireStaleLock(lock, temp, stale, record, isPidAlive, options.log)) {
      // 竞争败北、标记属于活进程、takeover EEXIST 或主锁已变时严格让出：
      // 绝不在这里再 linkSync 抢发自己的 temp。
      throw new Error(`lock ${lock} was reclaimed concurrently; refusing to publish without reclaim ownership`);
    }
    sweepStaleLockArtifacts(lock, isPidAlive);
    return owner;
  } catch (error) {
    const detail = error instanceof Error ? error.message : String(error);
    throw new Error(`background task ledger v2: cannot acquire ${lock}: ${detail}`);
  } finally {
    try {
      rmSync(temp, { force: true });
    } catch {
      // 临时文件清不掉不影响主文件；锁本身没有被替换。
    }
  }
}

function canonicalizeLedgerPath(rawPath: string): string {
  // 直接对原路径执行 realpathSync（按内核从左到右先解符号链接再解 ..，避免 path.resolve
  // 提前做词法折叠打开错误 WAL）；并拒绝多硬链接别名（nlink > 1）防止多写者绕过同一把锁。
  let canonical: string;
  if (existsSync(rawPath)) {
    canonical = realpathSync(rawPath);
  } else {
    let dangling = false;
    try {
      lstatSync(rawPath);
      dangling = true;
    } catch (error) {
      if (!isMissingPath(error)) throw error;
    }
    if (dangling) {
      fail(`ledger path ${rawPath} is a dangling symlink`);
    }
    const parentRaw = dirname(rawPath);
    if (existsSync(parentRaw)) {
      canonical = join(realpathSync(parentRaw), basename(rawPath));
    } else {
      const abs = resolve(rawPath);
      mkdirSync(dirname(abs), { recursive: true });
      canonical = join(realpathSync(dirname(abs)), basename(abs));
    }
  }
  if (existsSync(canonical)) {
    const st = lstatSync(canonical);
    if (st.nlink > 1) {
      fail(`ledger WAL ${canonical} cannot have multiple hard links (nlink=${st.nlink})`);
    }
  }
  return canonical;
}

/**
 * 释放指定路径上本 epoch 持有的锁 / 回收标记。
 *
 * 先 `lstatSync` 拒绝符号链接并核对 `(dev, ino)`，再通过单个打开的 `fd` 同时完成
 * `fstatSync` 与 `processEpoch` 校验；POSIX 上保持 `fd` 打开期间直接 `unlinkSync`
 * 防止关闭后 inode 复用，Windows 上关闭 `fd` 后立即重新核对身份再 `unlinkSync`
 * （避免 NTFS 打开句柄拒绝解链）。
 */
function releaseLockAt(lock: string, owner: LockOwner): void {
  let initialStat: BigIntStats;
  try {
    initialStat = lstatSync(lock, { bigint: true });
  } catch {
    return;
  }
  if (
    initialStat.isSymbolicLink()
    || !initialStat.isFile()
    || initialStat.dev !== owner.dev
    || initialStat.ino !== owner.ino
  ) {
    return;
  }
  let fd: number | undefined;
  let verified = false;
  try {
    fd = openSync(lock, LOCK_READ_FLAGS);
    const fdStat = fstatSync(fd, { bigint: true });
    if (fdStat.dev === owner.dev && fdStat.ino === owner.ino) {
      const text = readBoundedLockText(fd, MAX_LOCK_BYTES);
      if (text !== undefined) {
        try {
          const parsed: unknown = JSON.parse(text);
          verified = isRecord(parsed) && parsed['processEpoch'] === owner.processEpoch;
        } catch {
          verified = false;
        }
      }
    }
    if (verified && process.platform !== 'win32') {
      unlinkSync(lock);
    }
  } catch {
    return;
  } finally {
    if (fd !== undefined) {
      try {
        closeSync(fd);
      } catch {
        // ignore close failure
      }
    }
  }
  if (!verified || process.platform !== 'win32') return;
  try {
    const afterStat = lstatSync(lock, { bigint: true });
    if (
      afterStat.isSymbolicLink()
      || !afterStat.isFile()
      || afterStat.dev !== owner.dev
      || afterStat.ino !== owner.ino
    ) {
      return;
    }
    unlinkSync(lock);
  } catch {
    // 锁已不存在或无法删除；失败关闭，不触碰其他路径。
  }
}

function releaseLock(file: string, owner: LockOwner): void {
  releaseLockAt(`${file}.lock`, owner);
}

// ---------------------------------------------------------------- 账本

interface ResolvedLedgerIo {
  readonly appendFileSync: typeof appendFileSync;
  readonly truncateSync: typeof truncateSync;
  readonly statSync: (path: string) => { readonly size: number };
  readonly writeTempSync: (tempPath: string, data: string) => void;
  readonly renameSync: typeof renameSync;
}

/** 仅供 `FileBackgroundTaskLedgerV2` 使用的内部构造项，不进入公开的 `InMemoryLedgerV2Options`。 */
interface LedgerV2InternalOptions extends InMemoryLedgerV2Options {
  /** 规范化后的 WAL 路径；内存账本固定为 `':memory:'`。 */
  readonly file?: string;
  /** 打开文件时已回放出的状态。 */
  readonly replay?: ReplayResult;
}

export class InMemoryBackgroundTaskLedgerV2 implements BackgroundTaskLedgerV2 {
  readonly file: string;
  readonly processEpoch: string;

  protected readonly clock: () => number;
  protected readonly tasks: Map<string, PersistedBackgroundTaskV2>;
  protected readonly announcements: Map<string, PersistedAnnouncement>;
  protected readonly idempotencyIndex: Map<string, string>;
  protected nextSeq: number;
  protected closed = false;
  // 追加失败且无法确认文件已恢复到追加前长度时置位；此后所有写操作同步失败。
  protected readOnly = false;

  private readonly outboxImpl: AnnouncementOutbox;
  private readonly listeners = new Set<LedgerV2CommittedListener>();
  private readonly pendingNotifications: Array<readonly LedgerV2Event[]> = [];
  private drainingNotifications = false;

  /**
   * 下一条待写事件的序号（空账本为 1；每次提交 N 条事件后单调递增 N）。
   * 内存账本与文件账本保持完全一致的口径。
   */
  get ledgerSeq(): number {
    return this.nextSeq;
  }

  get outbox(): AnnouncementOutbox {
    return this.outboxImpl;
  }

  subscribe(listener: LedgerV2CommittedListener): () => void {
    this.listeners.add(listener);
    let active = true;
    return () => {
      if (!active) return;
      active = false;
      this.listeners.delete(listener);
    };
  }

  constructor(options?: InMemoryLedgerV2Options) {
    const seeded = options as LedgerV2InternalOptions | undefined;
    this.file = seeded?.file ?? ':memory:';
    this.processEpoch = options?.processEpoch === undefined
      ? `epoch-${randomUUID()}`
      : requireNonEmptyString(options.processEpoch, 'options.processEpoch');
    this.clock = options?.now ?? (() => Date.now());
    this.tasks = seeded?.replay?.tasks ?? new Map<string, PersistedBackgroundTaskV2>();
    this.announcements = seeded?.replay?.announcements
      ?? new Map<string, PersistedAnnouncement>();
    this.idempotencyIndex = seeded?.replay?.idempotency ?? new Map<string, string>();
    this.nextSeq = seeded?.replay?.nextSeq ?? 1;
    this.outboxImpl = {
      enqueue: (input) => this.enqueueAnnouncement(input),
      recordAttempt: (announceId, outcome, atMs) =>
        this.recordAnnouncementAttempt(announceId, outcome, atMs),
      markSourceCovered: (ref, reason, atMs) =>
        this.markAnnouncementSourceCovered(ref, reason, atMs),
      dismissPending: (reason, filter, atMs) =>
        this.dismissPendingAnnouncements(reason, filter, atMs),
      get: (announceId) => {
        const found = this.announcements.get(announceId);
        return found === undefined ? undefined : copyAnnouncement(found);
      },
      listPending: () => this.listPendingAnnouncements(),
      listPartialNotes: () => this.listPartialAnnouncements(),
      listAll: () => this.listAllAnnouncements(),
    };
  }

  create(input: CreateTaskV2Input): AttemptRef {
    this.assertWritable();
    if (!isRecord(input)) fail('create input must be an object');
    const query = requireString(input.query, 'create.query');
    const sourceValue = input.source;
    if (typeof sourceValue !== 'string' || !SOURCES.has(sourceValue)) {
      fail('create.source is invalid');
    }
    const source = sourceValue as BackgroundTaskSource;
    const silent = requireBoolean(input.silent, 'create.silent');
    const atMs = input.atMs === undefined
      ? this.clock()
      : requireFiniteNumber(input.atMs, 'create.atMs');
    const taskId = input.taskId === undefined
      ? `task-${randomUUID()}`
      : requireNonEmptyString(input.taskId, 'create.taskId');
    const attemptId = input.attemptId === undefined
      ? `attempt-${randomUUID()}`
      : requireNonEmptyString(input.attemptId, 'create.attemptId');
    const dshSessionId = optionalNonEmptyString(input.dshSessionId, 'create.dshSessionId');
    const attempt: PersistedAttemptV2 = {
      attemptId,
      state: 'queued',
      processEpoch: this.processEpoch,
    };
    const task: PersistedBackgroundTaskV2 = {
      taskId,
      activeAttemptId: attemptId,
      query,
      source,
      silent,
      ...(dshSessionId === undefined ? {} : { dshSessionId }),
      createdAtMs: atMs,
      updatedAtMs: atMs,
      attempts: [attempt],
    };
    this.appendBatch([
      this.makeEvent('task.created', { task }, { taskId, attemptId }),
    ]);
    return { taskId, attemptId };
  }

  start(taskId: string, attemptId: string, atMs?: number): void {
    this.assertWritable();
    const { task, attempt } = this.requireActive(taskId, attemptId);
    if (attempt.state !== 'queued') fail('start requires a queued attempt');
    const at = atMs === undefined ? this.clock() : requireFiniteNumber(atMs, 'start.atMs');
    this.appendBatch([
      this.makeEvent('attempt.started', { atMs: at }, { taskId: task.taskId, attemptId }),
    ]);
  }

  bindHandoff(
    taskId: string,
    attemptId: string,
    binding: PersistedHandoffBinding,
    atMs?: number,
  ): void {
    this.assertWritable();
    const { task, attempt } = this.requireActive(taskId, attemptId);
    if (attempt.state !== 'running') fail('bindHandoff requires a running attempt');
    if (attempt.result !== undefined || attempt.deferredResult !== undefined) {
      fail('bindHandoff cannot change a settled attempt');
    }
    const nextBinding = copyHandoffBinding(binding);
    const merged = mergeBindings(attempt.binding, nextBinding);
    if (attempt.binding !== undefined && sameHandoffBinding(attempt.binding, merged)) {
      return;
    }
    const at = atMs === undefined ? this.clock() : requireFiniteNumber(atMs, 'bindHandoff.atMs');
    this.appendBatch([
      this.makeEvent(
        'attempt.handoff',
        { binding: merged, atMs: at },
        { taskId: task.taskId, attemptId },
      ),
    ]);
  }

  recordResult(
    taskId: string,
    attemptId: string,
    result: PersistedExecutionResult,
    options?: RecordResultV2Options,
  ): RecordResultV2Outcome {
    this.assertWritable();
    const { task, attempt } = this.requireActive(taskId, attemptId);
    const value = copyExecutionResult(result);
    if (value.attemptId !== attempt.attemptId) {
      fail('recordResult result.attemptId does not match the attempt');
    }

    // TB-E3.1：幂等命中必须先于终态 / 取消检查解析，同源重放才能零 WAL 幂等返回。
    const idempotencyKey = !task.silent && options?.enqueue !== false
      && options?.idempotencyKey !== undefined
      ? requireNonEmptyString(options.idempotencyKey, 'recordResult.idempotencyKey')
      : undefined;
    const existingId = idempotencyKey === undefined
      ? undefined
      : this.idempotencyIndex.get(idempotencyKey);
    const existing = existingId === undefined ? undefined : this.announcements.get(existingId);
    const existingCoversSource = existing !== undefined
      && existing.sourceRefs.some((ref) =>
        sameAttemptRef(ref, { taskId: task.taskId, attemptId: attempt.attemptId })
      );

    // C11-03：只有仍可降级为 Phase A 的 attempt（已认领、尚无 result、running/unknown）
    // 才跳过公告侧（入队及其冲突）；已 settled 的重放等仍保留原冲突错误。
    // `attempt.result` 自身的幂等重放分支（existing 覆盖本 attempt）不受影响。
    const claimedResultCanDegrade = attempt.speechEnqueued === true
      && attempt.result === undefined
      && (attempt.state === 'running' || attempt.state === 'unknown');
    if (
      idempotencyKey !== undefined
      && existing !== undefined
      && !existingCoversSource
      && !claimedResultCanDegrade
    ) {
      throw new AnnouncementIdempotencyConflictError(idempotencyKey, existing.announceId);
    }

    if (existing !== undefined && existingCoversSource) {
      if (attempt.result !== undefined) {
        if (attempt.result.status === value.status) {
          return { outcome: 'recorded', announcement: copyAnnouncement(existing) };
        }
        fail('recordResult cannot change settled status');
      }
      if (attempt.state !== 'running' && attempt.state !== 'unknown') {
        fail('recordResult requires a running or unknown attempt');
      }
      if (attempt.cancelRequested !== true) {
        if (attempt.deferredResult !== undefined) {
          fail('recordResult cannot replace a deferred result');
        }
        if (attempt.state === 'unknown' && !hasContinuableTarget(attempt)) {
          fail('recordResult from unknown requires a persisted handoff target');
        }
        const atMs = options?.atMs === undefined
          ? this.clock()
          : requireFiniteNumber(options.atMs, 'recordResult.atMs');
        this.appendBatch([
          this.makeEvent(
            'attempt.result',
            { result: value, atMs },
            { taskId: task.taskId, attemptId },
          ),
        ]);
        return { outcome: 'recorded', announcement: copyAnnouncement(existing) };
      }
      // cancelRequested === true 时沿用下方原有 deferred 分支语义。
    }

    if (attempt.state !== 'running' && attempt.state !== 'unknown') {
      fail('recordResult requires a running or unknown attempt');
    }
    if (attempt.result !== undefined) fail('recordResult is already settled');
    if (attempt.state === 'unknown' && !hasContinuableTarget(attempt)) {
      fail('recordResult from unknown requires a persisted handoff target');
    }
    const atMs = options?.atMs === undefined
      ? this.clock()
      : requireFiniteNumber(options.atMs, 'recordResult.atMs');

    if (attempt.cancelRequested === true) {
      if (attempt.deferredResult !== undefined) {
        fail('recordResult accepts only the first result while cancel is pending');
      }
      if (!task.silent) {
        // 预先校验非静默结果的播报载荷（即使调用方传了 enqueue: false，rejectCancel 仍需入队），
        // 避免取消被拒时才发现既无 speech 也无 summary 而卡死取消态。
        buildAnnouncementPayload(value, undefined);
      }
      this.appendBatch([
        this.makeEvent(
          'attempt.result_deferred',
          { result: value, reason: 'cancel_requested', atMs },
          { taskId: task.taskId, attemptId },
        ),
      ]);
      return { outcome: 'deferred' };
    }

    if (attempt.deferredResult !== undefined) {
      fail('recordResult cannot replace a deferred result');
    }

    if (task.silent || options?.enqueue === false) {
      this.appendBatch([
        this.makeEvent(
          'attempt.result',
          { result: value, atMs },
          { taskId: task.taskId, attemptId },
        ),
      ]);
      return { outcome: 'recorded' };
    }

    // D6：已认领尝试的默认入队路径降级为 Phase A——只写 `attempt.result`，
    // 不构造/写入公告，不抛错；保留 `result.speech` 原值。
    if (attempt.speechEnqueued === true) {
      this.appendBatch([
        this.makeEvent(
          'attempt.result',
          { result: value, atMs },
          { taskId: task.taskId, attemptId },
        ),
      ]);
      return { outcome: 'recorded' };
    }

    const announcement = copyAnnouncement(createAnnouncement({
      sourceRefs: [{ taskId: task.taskId, attemptId: attempt.attemptId }],
      payload: buildAnnouncementPayload(value, options?.payloadOverride),
      ...(options?.maxEarlyRetries === undefined
        ? {}
        : { maxEarlyRetries: options.maxEarlyRetries }),
      ...(idempotencyKey === undefined ? {} : { idempotencyKey }),
      atMs,
    }));

    const resultEvent = this.makeEvent(
      'attempt.result',
      { result: value, atMs },
      { taskId: task.taskId, attemptId },
    );
    const enqueuedEvent = this.makeEvent(
      'announce.enqueued',
      { announcement },
      { ...announcementEventFields(announcement), offset: 1 },
    );
    this.appendBatch([resultEvent, enqueuedEvent]);
    return { outcome: 'recorded', announcement: copyAnnouncement(announcement) };
  }

  claimAttemptSpeech(taskId: string, attemptId: string, atMs?: number): boolean {
    this.assertWritable();
    const id = requireNonEmptyString(taskId, 'taskId');
    const attemptKey = requireNonEmptyString(attemptId, 'attemptId');
    const task = this.tasks.get(id);
    if (task === undefined) fail(`unknown task ${id}`);
    const attempt = task.attempts.find((entry) => entry.attemptId === attemptKey);
    if (attempt === undefined) fail(`unknown attempt ${id}:${attemptKey}`);
    if (attempt.speechEnqueued === true) return false;
    const at = atMs === undefined
      ? this.clock()
      : requireFiniteNumber(atMs, 'claimAttemptSpeech.atMs');
    if (at < 0) fail('claimAttemptSpeech.atMs must be non-negative');
    this.appendBatch([
      this.makeEvent(
        'attempt.speech_claimed',
        { atMs: at },
        { taskId: id, attemptId: attemptKey },
      ),
    ]);
    return true;
  }

  markUnknown(taskId: string, attemptId: string, reason: string, atMs?: number): void {
    this.assertWritable();
    const { task, attempt } = this.requireActive(taskId, attemptId);
    if (attempt.state !== 'queued' && attempt.state !== 'running') {
      fail('markUnknown requires a queued or running attempt');
    }
    const text = requireNonEmptyString(reason, 'markUnknown.reason');
    const at = atMs === undefined ? this.clock() : requireFiniteNumber(atMs, 'markUnknown.atMs');
    this.appendBatch([
      this.makeEvent(
        'attempt.unknown',
        { reason: text, atMs: at },
        { taskId: task.taskId, attemptId },
      ),
    ]);
  }

  markRecoveredUnknown(processEpoch?: string, atMs?: number): readonly AttemptRef[] {
    this.assertWritable();
    const epoch = processEpoch === undefined
      ? this.processEpoch
      : requireNonEmptyString(processEpoch, 'markRecoveredUnknown.processEpoch');
    if (epoch !== this.processEpoch) {
      fail('markRecoveredUnknown requires the current process epoch');
    }
    const at = atMs === undefined
      ? this.clock()
      : requireFiniteNumber(atMs, 'markRecoveredUnknown.atMs');
    const candidates: AttemptRef[] = [];
    for (const task of this.tasks.values()) {
      for (const attempt of task.attempts) {
        if (attempt.processEpoch === epoch) continue;
        if (attempt.state !== 'queued' && attempt.state !== 'running') continue;
        candidates.push({ taskId: task.taskId, attemptId: attempt.attemptId });
      }
    }
    const events = candidates.map((ref, index) => this.makeEvent(
      'attempt.recovered_unknown',
      { reason: 'process_epoch_changed', atMs: at },
      { taskId: ref.taskId, attemptId: ref.attemptId, offset: index },
    ));
    this.appendBatch(events);
    return candidates;
  }

  requestCancel(
    taskId: string,
    attemptId: string,
    reason: string,
    atMs?: number,
  ): boolean {
    this.assertWritable();
    const task = this.tasks.get(taskId);
    if (task === undefined || task.activeAttemptId !== attemptId) return false;
    const attempt = task.attempts.find((entry) => entry.attemptId === attemptId);
    if (attempt === undefined) return false;
    if (attempt.result !== undefined) return false;
    if (!CANCELABLE_STATES.has(attempt.state)) return false;
    if (attempt.cancelRequested === true) return true;
    const text = requireNonEmptyString(reason, 'requestCancel.reason');
    const at = atMs === undefined ? this.clock() : requireFiniteNumber(atMs, 'requestCancel.atMs');
    this.appendBatch([
      this.makeEvent(
        'attempt.cancel_requested',
        { reason: text, atMs: at },
        { taskId: task.taskId, attemptId },
      ),
    ]);
    return true;
  }

  rejectCancel(
    taskId: string,
    attemptId: string,
    reason: string,
    atMs?: number,
  ): RejectCancelV2Outcome {
    this.assertWritable();
    const { task, attempt } = this.requireActive(taskId, attemptId);
    if (attempt.cancelRequested !== true) fail('rejectCancel requires a cancel request');
    if (!CANCELABLE_STATES.has(attempt.state)) fail('rejectCancel state is invalid');
    if (attempt.result !== undefined) fail('rejectCancel cannot follow a settled result');
    const text = requireNonEmptyString(reason, 'rejectCancel.reason');
    const at = atMs === undefined ? this.clock() : requireFiniteNumber(atMs, 'rejectCancel.atMs');
    const deferred = attempt.deferredResult;
    if (deferred === undefined) {
      this.appendBatch([
        this.makeEvent(
          'attempt.cancel_rejected',
          { reason: text, atMs: at },
          { taskId: task.taskId, attemptId },
        ),
      ]);
      return { outcome: 'rejected' };
    }
    if (task.silent) {
      this.appendBatch([
        this.makeEvent(
          'attempt.cancel_rejected',
          { reason: text, result: deferred, atMs: at },
          { taskId: task.taskId, attemptId },
        ),
      ]);
      return { outcome: 'rejected', result: copyExecutionResult(deferred) };
    }
    const announcement = copyAnnouncement(createAnnouncement({
      sourceRefs: [{ taskId: task.taskId, attemptId: attempt.attemptId }],
      payload: buildAnnouncementPayload(deferred, undefined),
      atMs: at,
    }));
    this.appendBatch([
      this.makeEvent(
        'attempt.cancel_rejected',
        { reason: text, result: deferred, atMs: at },
        { taskId: task.taskId, attemptId },
      ),
      this.makeEvent(
        'announce.enqueued',
        { announcement },
        { ...announcementEventFields(announcement), offset: 1 },
      ),
    ]);
    return {
      outcome: 'rejected',
      result: copyExecutionResult(deferred),
      announcement: copyAnnouncement(announcement),
    };
  }

  confirmCancelled(
    taskId: string,
    attemptId: string,
    reason?: string,
    atMs?: number,
  ): void {
    this.assertWritable();
    const { task, attempt } = this.requireActive(taskId, attemptId);
    if (attempt.cancelRequested !== true) {
      fail('confirmCancelled requires a cancel request');
    }
    if (!CANCELABLE_STATES.has(attempt.state)) fail('confirmCancelled state is invalid');
    if (attempt.result !== undefined) fail('confirmCancelled cannot follow a settled result');
    const text = reason === undefined ? 'cancel_confirmed' : requireString(reason, 'confirmCancelled.reason');
    const at = atMs === undefined
      ? this.clock()
      : requireFiniteNumber(atMs, 'confirmCancelled.atMs');
    this.appendBatch([
      this.makeEvent(
        'attempt.cancelled',
        { reason: text, atMs: at },
        { taskId: task.taskId, attemptId },
      ),
    ]);
  }

  retry(taskId: string, reason: string, atMs?: number): AttemptRef {
    this.assertWritable();
    const task = this.tasks.get(requireNonEmptyString(taskId, 'retry.taskId'));
    if (task === undefined) fail(`unknown task ${taskId}`);
    const previous = task.attempts.find((entry) => entry.attemptId === task.activeAttemptId);
    if (previous === undefined) fail('retry requires an active attempt');
    if (!RETRYABLE_STATES.has(previous.state)) {
      fail('retry requires a terminal or unknown attempt');
    }
    if (previous.cancelRequested === true) fail('retry requires cancel resolution first');
    if (previous.supersededBy !== undefined) fail('retry cannot supersede a superseded attempt');
    const text = requireNonEmptyString(reason, 'retry.reason');
    let attemptId = `attempt-${randomUUID()}`;
    while (task.attempts.some((attempt) => attempt.attemptId === attemptId)) {
      attemptId = `attempt-${randomUUID()}`;
    }
    const binding = previous.binding === undefined
      ? undefined
      : { ...previous.binding, delegated: false };
    const at = atMs === undefined ? this.clock() : requireFiniteNumber(atMs, 'retry.atMs');
    this.appendBatch([
      this.makeEvent(
        'attempt.retry_started',
        {
          reason: text,
          previousAttemptId: previous.attemptId,
          ...(binding === undefined ? {} : { binding }),
          atMs: at,
        },
        { taskId: task.taskId, attemptId },
      ),
    ]);
    return { taskId: task.taskId, attemptId };
  }

  prune(taskId: string, reason?: string, atMs?: number): void {
    this.assertWritable();
    const task = this.tasks.get(requireNonEmptyString(taskId, 'prune.taskId'));
    if (task === undefined) fail(`unknown task ${taskId}`);
    const text = reason === undefined ? undefined : requireString(reason, 'prune.reason');
    const at = atMs === undefined ? this.clock() : requireFiniteNumber(atMs, 'prune.atMs');
    this.appendBatch([
      this.makeEvent(
        'task.pruned',
        {
          ...(text === undefined ? {} : { reason: text }),
          atMs: at,
        },
        { taskId: task.taskId, attemptId: task.activeAttemptId },
      ),
    ]);
  }

  get(taskId: string): PersistedBackgroundTaskV2 | undefined {
    const found = this.tasks.get(taskId);
    return found === undefined ? undefined : copyTaskV2(found);
  }

  list(filter?: TaskLedgerV2Filter): readonly PersistedBackgroundTaskV2[] {
    const result: PersistedBackgroundTaskV2[] = [];
    for (const task of this.tasks.values()) {
      const active = task.attempts.find((attempt) =>
        attempt.attemptId === task.activeAttemptId);
      if (filter?.state !== undefined && active?.state !== filter.state) continue;
      if (filter?.canContinue !== undefined) {
        const canContinue = active !== undefined && attemptCanContinue(task, active);
        if (canContinue !== filter.canContinue) continue;
      }
      result.push(copyTaskV2(task));
    }
    return result;
  }

  canContinue(taskId: string, attemptId?: string): boolean {
    const task = this.tasks.get(taskId);
    if (task === undefined) return false;
    const id = attemptId ?? task.activeAttemptId;
    const attempt = task.attempts.find((entry) => entry.attemptId === id);
    if (attempt === undefined) return false;
    return attemptCanContinue(task, attempt);
  }

  close(): void {
    this.closed = true;
    this.listeners.clear();
  }

  // -------------------------------------------------------------- Outbox

  private enqueueAnnouncement(input: {
    readonly sourceRefs?: readonly AttemptRef[];
    readonly payload: AnnouncementPayload;
    readonly maxEarlyRetries?: number;
    readonly idempotencyKey?: string;
    readonly atMs?: number;
    readonly requireUnclaimed?: true;
  }): PersistedAnnouncement {
    this.assertWritable();
    if (!isRecord(input)) fail('enqueue input must be an object');
    const requireUnclaimed = input.requireUnclaimed === true;
    // C1-08：带硬闸时先完整校验参数（atMs 有限、payload.speech 非空白、sourceRefs
    // 规范化、maxEarlyRetries 合法），再查幂等键，最后才做已认领硬闸。
    let prepared: PersistedAnnouncement | undefined;
    if (requireUnclaimed) {
      const atMs = input.atMs === undefined
        ? this.clock()
        : requireFiniteNumber(input.atMs, 'enqueue.atMs');
      prepared = createAnnouncement({ ...input, atMs });
    }
    const idempotencyKey = input.idempotencyKey;
    if (idempotencyKey !== undefined) {
      requireNonEmptyString(idempotencyKey, 'enqueue.idempotencyKey');
      const existingId = this.idempotencyIndex.get(idempotencyKey);
      if (existingId !== undefined) {
        const existing = this.announcements.get(existingId);
        if (existing !== undefined) {
          const normalizedRefs = normalizeAttemptRefs(input.sourceRefs ?? []);
          if (sameSourceRefSet(existing.sourceRefs, normalizedRefs)) {
            return copyAnnouncement(existing);
          }
          throw new AnnouncementIdempotencyConflictError(
            idempotencyKey,
            existing.announceId,
          );
        }
        this.idempotencyIndex.delete(idempotencyKey);
      }
    }
    if (requireUnclaimed) {
      // 硬闸在幂等命中之后、写 WAL 之前。任一 sourceRef 已被认领即拒绝，
      // 零 WAL、零内存变化；`requireUnclaimed` 本身不进公告记录。
      for (const ref of prepared?.sourceRefs ?? []) {
        const task = this.tasks.get(ref.taskId);
        if (task === undefined) continue;
        const attempt = task.attempts.find((entry) => entry.attemptId === ref.attemptId);
        if (attempt?.speechEnqueued === true) {
          throw new SpeechAlreadyClaimedError(ref);
        }
      }
    }
    const atMs = input.atMs === undefined
      ? this.clock()
      : requireFiniteNumber(input.atMs, 'enqueue.atMs');
    const announcement = prepared === undefined
      ? copyAnnouncement(createAnnouncement({ ...input, atMs }))
      : copyAnnouncement(prepared);
    this.appendBatch([
      this.makeEvent(
        'announce.enqueued',
        { announcement },
        announcementEventFields(announcement),
      ),
    ]);
    return copyAnnouncement(announcement);
  }

  private recordAnnouncementAttempt(
    announceId: string,
    outcome: DeliveryAttemptOutcome,
    atMs?: number,
  ): PersistedAnnouncement {
    this.assertWritable();
    const id = requireNonEmptyString(announceId, 'recordAttempt.announceId');
    const current = this.announcements.get(id);
    if (current === undefined) fail(`unknown announcement ${id}`);
    const at = atMs === undefined
      ? this.clock()
      : requireFiniteNumber(atMs, 'recordAttempt.atMs');
    const normalizedOutcome = copyDeliveryOutcome(outcome);
    const transition = applyDeliveryAttempt(current, normalizedOutcome, at);
    if (!transition.changed) return copyAnnouncement(current);
    this.appendBatch([
      this.makeEvent(
        'announce.attempted',
        { announceId: id, outcome: normalizedOutcome, atMs: at },
        announcementEventFields(current),
      ),
    ]);
    return copyAnnouncement(transition.announcement);
  }

  private markAnnouncementSourceCovered(
    ref: AttemptRef,
    reason?: string,
    atMs?: number,
  ): readonly PersistedAnnouncement[] {
    this.assertWritable();
    const coveredRef = copyAttemptRef(ref, 'markSourceCovered.ref');
    const text = reason === undefined ? undefined : requireString(reason, 'markSourceCovered.reason');
    const at = atMs === undefined
      ? this.clock()
      : requireFiniteNumber(atMs, 'markSourceCovered.atMs');
    const updated: PersistedAnnouncement[] = [];
    for (const current of this.announcements.values()) {
      if (current.status !== 'pending' && current.status !== 'partially_delivered') continue;
      if (!current.sourceRefs.some((source) => sameAttemptRef(source, coveredRef))) continue;
      const transition = applySourceCovered(current, coveredRef, text, at);
      if (!transition.changed) continue;
      updated.push(copyAnnouncement(transition.announcement));
    }
    const events = updated.map((announcement, index) => this.makeEvent(
      'announce.source_covered',
      {
        announceId: announcement.announceId,
        ref: coveredRef,
        ...(text === undefined ? {} : { reason: text }),
        atMs: at,
      },
      { ...announcementEventFields(announcement), offset: index },
    ));
    this.appendBatch(events);
    return updated.map((announcement) => copyAnnouncement(announcement));
  }

  private dismissPendingAnnouncements(
    reason: string,
    filter?: {
      readonly announceIds?: readonly string[];
      readonly taskId?: string;
    },
    atMs?: number,
  ): readonly PersistedAnnouncement[] {
    this.assertWritable();
    const text = requireString(reason, 'dismissPending.reason');
    const at = atMs === undefined
      ? this.clock()
      : requireFiniteNumber(atMs, 'dismissPending.atMs');
    const announceIds = filter?.announceIds;
    const announceIdFilter = announceIds === undefined ? undefined : new Set(announceIds);
    const taskIdFilter = filter?.taskId;
    const updated: PersistedAnnouncement[] = [];
    for (const current of this.announcements.values()) {
      if (current.status !== 'pending') continue;
      if (announceIdFilter !== undefined) {
        if (!announceIdFilter.has(current.announceId)) continue;
      } else if (taskIdFilter !== undefined) {
        if (!current.sourceRefs.some((source) => source.taskId === taskIdFilter)) continue;
      }
      const outcome: DeliveryAttemptOutcome = { kind: 'dismissed', reason: text };
      const transition = applyDeliveryAttempt(current, outcome, at);
      if (!transition.changed) continue;
      updated.push(copyAnnouncement(transition.announcement));
    }
    const events = updated.map((announcement, index) => this.makeEvent(
      'announce.attempted',
      {
        announceId: announcement.announceId,
        outcome: { kind: 'dismissed', reason: text },
        atMs: at,
      },
      { ...announcementEventFields(announcement), offset: index },
    ));
    this.appendBatch(events);
    return updated.map((announcement) => copyAnnouncement(announcement));
  }

  private listPendingAnnouncements(): readonly PersistedAnnouncement[] {
    const pending: PersistedAnnouncement[] = [];
    for (const announcement of this.announcements.values()) {
      if (announcement.status === 'pending') {
        pending.push(copyAnnouncement(announcement));
      }
    }
    return pending;
  }

  private listPartialAnnouncements(): readonly PersistedAnnouncement[] {
    return selectRecentPartialNotes([...this.announcements.values()]);
  }

  private listAllAnnouncements(): readonly PersistedAnnouncement[] {
    return [...this.announcements.values()].map((announcement) => copyAnnouncement(announcement));
  }

  // -------------------------------------------------------------- 写路径

  protected assertWritable(): void {
    if (this.closed) fail('ledger is closed');
    if (this.readOnly) fail('ledger is read-only after a failed append');
  }

  protected makeEvent<T extends LedgerV2EventType>(
    type: T,
    payload: LedgerV2PayloadByType[T],
    fields: {
      readonly taskId?: string;
      readonly attemptId?: string;
      readonly offset?: number;
    } = {},
  ): LedgerV2Event<T> {
    const offset = fields.offset ?? 0;
    return {
      schema: LEDGER_SCHEMA_VERSION,
      ledgerSeq: this.nextSeq + offset,
      type,
      ...(fields.taskId === undefined ? {} : { taskId: fields.taskId }),
      ...(fields.attemptId === undefined ? {} : { attemptId: fields.attemptId }),
      processEpoch: this.processEpoch,
      payload,
    };
  }

  /**
   * 原子提交一批事件。
   *
   * 先在只记录受影响 key 的 `LedgerOverlay` 上依次验证并折叠 delta，再调用
   * `persistBatch`（内存账本是空操作）；只有落盘成功后才提交内存视图与 `nextSeq`。
   * 落盘失败时内存视图一个 key 都没改过，文件子类只需按 `sizeBefore` 截断。
   */
  private appendBatch(events: readonly LedgerV2Event[]): void {
    this.assertWritable();
    if (events.length === 0) return;

    const txId = events.length > 1 ? `tx-${randomUUID()}` : undefined;
    const normalized: LedgerV2Event[] = [];
    for (let index = 0; index < events.length; index += 1) {
      const event = events[index];
      if (event === undefined) fail('event is missing');
      const withTx = txId === undefined
        ? event
        : { ...event, tx: { id: txId, index, total: events.length } };
      const validated = validateEnvelope(withTx, this.file);
      if (validated.ledgerSeq !== this.nextSeq + index) {
        fail('event.ledgerSeq must be contiguous with the next append');
      }
      if (validated.processEpoch !== this.processEpoch) {
        fail('event.processEpoch does not match the current process epoch');
      }
      normalized.push(validated);
    }

    const overlay = new LedgerOverlay(
      this.tasks,
      this.announcements,
      this.idempotencyIndex,
    );
    for (const event of normalized) {
      applyEvent(overlay, event);
    }

    this.persistBatch(normalized);

    for (const [taskId, task] of overlay.taskDeltas) {
      if (task === undefined) this.tasks.delete(taskId);
      else this.tasks.set(taskId, task);
    }
    for (const [announceId, announcement] of overlay.announceDeltas) {
      if (announcement === undefined) this.announcements.delete(announceId);
      else this.announcements.set(announceId, announcement);
    }
    for (const [key, announceId] of overlay.idempotencyDeltas) {
      if (announceId === undefined) this.idempotencyIndex.delete(key);
      else this.idempotencyIndex.set(key, announceId);
    }
    this.nextSeq += normalized.length;
    this.notifyCommitted(normalized);
  }

  /**
   * 提交后通知订阅者。
   *
   * 批次先做防御性拷贝并递归冻结；可重入写入排队后由最外层循环按 FIFO 排空，
   * 保证同一批次对所有订阅者通知完成后才交付下一批，且不会递归爆栈。
   */
  private notifyCommitted(events: readonly LedgerV2Event[]): void {
    if (this.listeners.size === 0 || events.length === 0) return;
    const frozenBatch = deepFreeze(events.map((event) => structuredClone(event)));
    this.pendingNotifications.push(frozenBatch);
    if (this.drainingNotifications) return;
    this.drainingNotifications = true;
    try {
      while (this.pendingNotifications.length > 0) {
        const batch = this.pendingNotifications.shift()!;
        const snapshot = [...this.listeners];
        for (const listener of snapshot) {
          if (!this.listeners.has(listener)) continue;
          try {
            listener(batch);
          } catch {
            // 单个订阅者异常必须隔离，不得回滚已提交状态或阻断其他订阅者。
          }
        }
      }
    } finally {
      this.drainingNotifications = false;
    }
  }

  /** 子类覆盖以落盘；内存账本零磁盘 I/O、零锁文件。 */
  protected persistBatch(_normalized: readonly LedgerV2Event[]): void {}

  private requireActive(taskId: string, attemptId: string): {
    readonly task: PersistedBackgroundTaskV2;
    readonly attempt: PersistedAttemptV2;
  } {
    const id = requireNonEmptyString(taskId, 'taskId');
    const task = this.tasks.get(id);
    if (task === undefined) fail(`unknown task ${id}`);
    if (task.activeAttemptId !== attemptId) fail('attempt is not the active attempt');
    const attempt = task.attempts.find((entry) => entry.attemptId === attemptId);
    if (attempt === undefined) fail(`unknown attempt ${id}:${attemptId}`);
    if (attempt.supersededBy !== undefined) fail('attempt is superseded');
    return { task, attempt };
  }
}

export class FileBackgroundTaskLedgerV2 extends InMemoryBackgroundTaskLedgerV2 {
  private readonly io: ResolvedLedgerIo;
  private readonly lockOwner: LockOwner;

  private constructor(
    file: string,
    processEpoch: string,
    clock: () => number,
    io: ResolvedLedgerIo,
    lockOwner: LockOwner,
    replay: ReplayResult,
  ) {
    super({ file, processEpoch, now: clock, replay } as InMemoryLedgerV2Options);
    this.io = io;
    this.lockOwner = lockOwner;
  }

  static open(options: LedgerV2OpenOptions): FileBackgroundTaskLedgerV2 {
    const file = canonicalizeLedgerPath(requireNonEmptyString(options.file, 'options.file'));
    const processEpoch = options.processEpoch === undefined
      ? `epoch-${randomUUID()}`
      : requireNonEmptyString(options.processEpoch, 'options.processEpoch');
    const clock = options.now ?? (() => Date.now());
    const io: ResolvedLedgerIo = {
      appendFileSync: options.io?.appendFileSync ?? appendFileSync,
      truncateSync: options.io?.truncateSync ?? truncateSync,
      statSync: options.io?.statSync ?? ((target: string) => statSync(target)),
      writeTempSync: options.io?.writeTempSync ?? ((tempPath: string, data: string) => {
        writeFileSync(tempPath, data, { encoding: 'utf8', flush: true });
      }),
      renameSync: options.io?.renameSync ?? renameSync,
    };
    const lockOwner = acquireLock(file, processEpoch, {
      log: options.log,
      isPidAlive: options.io?.isPidAlive,
    });
    try {
      // 显式阈值在锁内校验：非法值同样走 catch 释放锁，而不是把锁泄漏给调用方。
      const configured = options.autoCompact;
      const autoCompactEnabled = configured?.enabled ?? true;
      const configuredMaxBytes = configured?.maxBytes;
      const autoCompactMaxBytes = configuredMaxBytes === undefined
        ? 1_048_576
        : requireNonNegativeInteger(configuredMaxBytes, 'options.autoCompact.maxBytes');
      const configuredMaxEvents = configured?.maxEvents;
      const autoCompactMaxEvents = configuredMaxEvents === undefined
        ? 2_000
        : requireNonNegativeInteger(configuredMaxEvents, 'options.autoCompact.maxEvents');
      const configuredRetainCompletedTasks = configured?.retainCompletedTasks === undefined
        ? undefined
        : requireNonNegativeInteger(
          configured.retainCompletedTasks,
          'options.autoCompact.retainCompletedTasks',
        );
      const configuredRetainContinuableRefs = configured?.retainContinuableRefs === undefined
        ? undefined
        : requireNonNegativeInteger(
          configured.retainContinuableRefs,
          'options.autoCompact.retainContinuableRefs',
        );
      const configuredRetainTerminalAnnouncements = configured?.retainTerminalAnnouncements === undefined
        ? undefined
        : requireNonNegativeInteger(
          configured.retainTerminalAnnouncements,
          'options.autoCompact.retainTerminalAnnouncements',
        );
      const configuredAtMs = configured?.atMs === undefined
        ? undefined
        : requireFiniteNumber(configured.atMs, 'options.autoCompact.atMs');

      const replay = replayLedger(file);
      if (replay.truncateTo !== undefined) {
        // 最后一条不完整行或尾部未完成事务只可能是崩溃留下的残片；截掉后新的追加从行边界开始。
        io.truncateSync(file, replay.truncateTo);
      }
      const ledger = new FileBackgroundTaskLedgerV2(
        file,
        processEpoch,
        clock,
        io,
        lockOwner,
        replay,
      );
      if (
        autoCompactEnabled !== false
        && (
          (autoCompactMaxEvents > 0 && replay.eventCount > autoCompactMaxEvents)
          || (autoCompactMaxBytes > 0 && replay.fileBytes > autoCompactMaxBytes)
        )
      ) {
        try {
          ledger.compact({
            ...(configuredRetainCompletedTasks === undefined
              ? {}
              : { retainCompletedTasks: configuredRetainCompletedTasks }),
            ...(configuredRetainContinuableRefs === undefined
              ? {}
              : { retainContinuableRefs: configuredRetainContinuableRefs }),
            ...(configuredRetainTerminalAnnouncements === undefined
              ? {}
              : { retainTerminalAnnouncements: configuredRetainTerminalAnnouncements }),
            ...(configuredAtMs === undefined ? {} : { atMs: configuredAtMs }),
          });
        } catch (error) {
          // 自动压缩失败不阻断 open：原 WAL 完整保留，内存仍是回放态，账本继续可写。
          const detail = error instanceof Error ? error.message : String(error);
          try {
            options.log?.(`[ledger-v2] autoCompact failed: ${detail}`);
          } catch {
            // 日志回调自身失败同样不阻断 open。
          }
        }
      }
      return ledger;
    } catch (error) {
      releaseLock(file, lockOwner);
      throw error;
    }
  }

  override close(): void {
    if (this.closed) return;
    super.close();
    releaseLock(this.file, this.lockOwner);
  }

  // -------------------------------------------------------------- 写路径

  /**
   * 单次 `appendFileSync(..., { flush: true })` 原子提交一批事件。
   *
   * 事件已通过 `validateEnvelope` 并在 `LedgerOverlay` 上折叠完毕；内存视图尚未提交，
   * 因此落盘失败只需回滚文件长度，绝不污染状态机。
   */
  protected override persistBatch(normalized: readonly LedgerV2Event[]): void {
    const payload = normalized.map((event) => `${JSON.stringify(event)}\n`).join('');
    let sizeBefore: number | null = null;
    try {
      sizeBefore = this.io.statSync(this.file).size;
    } catch (error) {
      // 文件确实不存在时长度是 0；其他读取失败说明原长度未知，不能当成 0。
      sizeBefore = isMissingPath(error) ? 0 : null;
    }

    try {
      this.io.appendFileSync(this.file, payload, { encoding: 'utf8', flush: true });
    } catch (error) {
      // 写入可能已经写了一部分（例如 ENOSPC）。内存 delta 还没提交；只有确认
      // 文件回退到追加前长度才允许继续写，否则账本转只读。
      this.restoreAfterFailedAppend(sizeBefore);
      throw error;
    }
  }

  private restoreAfterFailedAppend(sizeBefore: number | null): void {
    if (sizeBefore === null) {
      this.readOnly = true;
      return;
    }
    try {
      this.io.truncateSync(this.file, sizeBefore);
    } catch {
      this.readOnly = true;
      return;
    }
    let sizeAfter: number | undefined;
    try {
      sizeAfter = this.io.statSync(this.file).size;
    } catch (error) {
      sizeAfter = isMissingPath(error) ? 0 : undefined;
    }
    if (sizeAfter !== sizeBefore) {
      this.readOnly = true;
    }
  }

  /**
   * 把追加 WAL 原子压缩成单条 `ledger.snapshot`。
   *
   * 保留策略是确定性的：先保留全部待播/部分播报公告与所有活跃任务，再保留
   * 留存公告 `sourceRefs` 引用到的任务，最后按 `retainContinuableRefs` /
   * `retainCompletedTasks` / `retainTerminalAnnouncements` 保留最近的终结项。
   *
   * 写盘走同目录临时文件 + `renameSync` 原子替换。任一步失败时原 WAL 逐字节
   * 不变，内存视图与 `ledgerSeq` 不变，也绝不进入只读态。
   */
  compact(options?: CompactLedgerV2Options): CompactLedgerV2Result {
    this.assertWritable();
    const requestedCompletedTasks = options?.retainCompletedTasks;
    const retainCompletedTasks = requestedCompletedTasks === undefined
      ? 0
      : requireNonNegativeInteger(
        requestedCompletedTasks,
        'compact.retainCompletedTasks',
      );
    const requestedContinuableRefs = options?.retainContinuableRefs;
    const retainContinuableRefs = requestedContinuableRefs === undefined
      ? 16
      : requireNonNegativeInteger(
        requestedContinuableRefs,
        'compact.retainContinuableRefs',
      );
    const requestedTerminalAnnouncements = options?.retainTerminalAnnouncements;
    const retainTerminalAnnouncements = requestedTerminalAnnouncements === undefined
      ? 0
      : requireNonNegativeInteger(
        requestedTerminalAnnouncements,
        'compact.retainTerminalAnnouncements',
      );
    const requestedAtMs = options?.atMs;
    const atMs = requireFiniteNumber(
      requestedAtMs === undefined ? this.clock() : requestedAtMs,
      'compact.atMs',
    );

    const tasksBefore = this.tasks.size;
    const announcementsBefore = this.announcements.size;

    // 1) 公告留存集：待播/部分播报必留，终结公告按最近更新时间补足限额。
    const mandatoryAnnouncements: PersistedAnnouncement[] = [];
    const terminalAnnouncements: PersistedAnnouncement[] = [];
    for (const announcement of this.announcements.values()) {
      if (announcement.status === 'pending' || announcement.status === 'partially_delivered') {
        mandatoryAnnouncements.push(announcement);
      } else if (announcement.status === 'delivered' || announcement.status === 'dismissed') {
        terminalAnnouncements.push(announcement);
      }
    }
    terminalAnnouncements.sort((left, right) => {
      if (left.updatedAtMs !== right.updatedAtMs) return right.updatedAtMs - left.updatedAtMs;
      return compareStrings(left.announceId, right.announceId);
    });
    const retainedAnnouncements = [
      ...mandatoryAnnouncements,
      ...terminalAnnouncements.slice(0, retainTerminalAnnouncements),
    ].sort((left, right) => {
      if (left.createdAtMs !== right.createdAtMs) return left.createdAtMs - right.createdAtMs;
      return compareStrings(left.announceId, right.announceId);
    });

    // 2) 任务留存集：活跃任务与公告引用任务必留，其余终结任务分两档限额保留。
    const referencedTaskIds = new Set<string>();
    for (const announcement of retainedAnnouncements) {
      for (const ref of announcement.sourceRefs) referencedTaskIds.add(ref.taskId);
    }

    const mandatoryTasks: PersistedBackgroundTaskV2[] = [];
    const continuableTasks: PersistedBackgroundTaskV2[] = [];
    const normalTerminalTasks: PersistedBackgroundTaskV2[] = [];
    for (const task of this.tasks.values()) {
      const mandatory = task.attempts.some((attempt) =>
        attempt.state === 'queued'
        || attempt.state === 'running'
        || attempt.state === 'unknown'
        || attempt.cancelRequested === true
        || attempt.deferredResult !== undefined
        // INV-4：本代次仍待播的 Phase A 不受任何限额裁剪。
        || isAttemptSpeechPending(task, attempt, this.processEpoch))
        || referencedTaskIds.has(task.taskId);
      if (mandatory) {
        mandatoryTasks.push(task);
        continue;
      }
      if (task.attempts.some((attempt) =>
        attempt.binding?.kind === 'continuable_subagent')) {
        continuableTasks.push(task);
      } else {
        normalTerminalTasks.push(task);
      }
    }

    const byMostRecentTask = (
      left: PersistedBackgroundTaskV2,
      right: PersistedBackgroundTaskV2,
    ): number => {
      if (left.updatedAtMs !== right.updatedAtMs) return right.updatedAtMs - left.updatedAtMs;
      return compareStrings(left.taskId, right.taskId);
    };
    continuableTasks.sort(byMostRecentTask);
    normalTerminalTasks.sort(byMostRecentTask);

    // 3) 快照内按创建时间升序（平手按主键升序）排列，保持 FIFO 语义与确定性序列化。
    const retainedTasks = [
      ...mandatoryTasks,
      ...continuableTasks.slice(0, retainContinuableRefs),
      ...normalTerminalTasks.slice(0, retainCompletedTasks),
    ].sort((left, right) => {
      if (left.createdAtMs !== right.createdAtMs) return left.createdAtMs - right.createdAtMs;
      return compareStrings(left.taskId, right.taskId);
    });

    const snapshotSeq = this.nextSeq;
    const snapshot = this.makeEvent('ledger.snapshot', {
      tasks: retainedTasks,
      announcements: retainedAnnouncements,
      atMs,
    });
    const validated = validateEnvelope(snapshot, this.file);
    // 先在空基线 overlay 上按冷重启回放路径自检；通过后直接用它物化出的状态作为提交态，
    // 确保内存 Map 键序与重开回放完全一致。
    const overlay = new LedgerOverlay(new Map(), new Map(), new Map());
    applyEvent(overlay, validated);
    const committed = materialize(overlay);

    const line = `${JSON.stringify(validated)}\n`;
    const afterBytes = Buffer.byteLength(line, 'utf8');
    let beforeBytes: number;
    try {
      beforeBytes = this.io.statSync(this.file).size;
    } catch (error) {
      if (!isMissingPath(error)) throw error;
      beforeBytes = 0;
    }

    const tempPath = `${this.file}.compact.${process.pid}.${randomUUID()}.tmp`;
    try {
      this.io.writeTempSync(tempPath, line);
      this.io.renameSync(tempPath, this.file);
    } catch (error) {
      try {
        rmSync(tempPath, { force: true });
      } catch {
        // 临时文件清不掉不影响原 WAL；异常照原样抛出。
      }
      throw error;
    }

    if (process.platform !== 'win32') {
      // rename 之后 best-effort 刷父目录，确保目录项也落盘；失败不改变已成功的替换。
      try {
        const dirFd = openSync(dirname(this.file), 'r');
        try {
          fsyncSync(dirFd);
        } finally {
          closeSync(dirFd);
        }
      } catch {
        // 目录 fsync 尽力而为。
      }
    }

    this.tasks.clear();
    for (const [taskId, task] of committed.tasks) this.tasks.set(taskId, task);
    this.announcements.clear();
    for (const [announceId, announcement] of committed.announcements) {
      this.announcements.set(announceId, announcement);
    }
    this.idempotencyIndex.clear();
    for (const [key, announceId] of committed.idempotency) {
      this.idempotencyIndex.set(key, announceId);
    }
    this.nextSeq = snapshotSeq + 1;

    return {
      compacted: true,
      ledgerSeq: snapshotSeq,
      beforeBytes,
      afterBytes,
      tasksBefore,
      tasksAfter: this.tasks.size,
      announcementsBefore,
      announcementsAfter: this.announcements.size,
    };
  }
}

// ---------------------------------------------------------------- 投递 payload

function buildAnnouncementPayload(
  result: PersistedExecutionResult,
  override: Omit<Partial<AnnouncementPayload>, 'speech'> | undefined,
): AnnouncementPayload {
  // S3.3：speech 严格固定来自 result.speech ?? result.summary，不允许 payloadOverride 覆盖。
  const speech = requireNonBlankString(
    result.speech ?? result.summary,
    'announcement payload speech',
  );
  const summary = override?.summary ?? result.summary;
  const verbatim = override?.verbatim ?? result.verbatim;
  const emotion = override?.emotion ?? result.emotion;
  const query = override?.query ?? result.query;
  const needsConfirm = override?.needsConfirm ?? result.needsConfirm;
  const verbatimRequired = override?.verbatimRequired ?? result.verbatimRequired;
  return {
    speech,
    ...(summary === undefined ? {} : { summary }),
    ...(verbatim === undefined ? {} : { verbatim }),
    ...(emotion === undefined ? {} : { emotion }),
    ...(query === undefined ? {} : { query }),
    ...(needsConfirm === undefined ? {} : { needsConfirm }),
    ...(verbatimRequired === undefined ? {} : { verbatimRequired }),
  };
}

