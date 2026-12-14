/**
 * 独立后台播报投递域（Announcement Outbox，Schema v2）。
 *
 * 执行（Task / Attempt）与投递（Announcement）彻底解耦：
 * - 每条待播项拥有独立随机 `announceId` 与多对多 `sourceRefs: readonly AttemptRef[]`；
 * - 支持 1:1 单任务播报、N:1 合批播报、1:N 同结果多次补播与 0 源系统播报；
 * - 插话打断按已播进度分级：未出声/早段打断保持 `pending` 补播，播完大半转 `partially_delivered` 进前台注记。
 */
import { randomUUID } from 'node:crypto';

import {
  attemptRefKey,
  normalizeAttemptRefs,
  readAttemptRef,
  sameAttemptRef,
} from './task-identity.ts';
import type { PlaybackSettlement } from './engine-contract.ts';
import type { AttemptRef } from './task-identity.ts';

export const DEFAULT_MAX_EARLY_RETRIES = 2;

/** 前台动态上下文与 Outbox 注记口最多暴露的部分播报条数。 */
export const MAX_PARTIAL_NOTES = 2;

export type AnnouncementStatus =
  | 'pending'
  | 'delivered'
  | 'partially_delivered'
  | 'dismissed';

export type DeliveryInterruptProgress = 'none' | 'early' | 'substantial';

export type DeliveryAttemptOutcome =
  | { readonly kind: 'spoken'; readonly spokenText?: string }
  | {
    readonly kind: 'interrupted';
    readonly progress: DeliveryInterruptProgress;
    readonly spokenText?: string;
    readonly remainingText?: string;
    readonly explicitPause?: boolean;
  }
  | { readonly kind: 'resumed'; readonly reason?: string }
  | { readonly kind: 'covered_foreground'; readonly reason?: string }
  | { readonly kind: 'dismissed'; readonly reason?: string };

export interface DeliveryAttemptRecord {
  readonly attemptSeq: number;
  readonly atMs: number;
  readonly outcome: DeliveryAttemptOutcome;
}

export interface AnnouncementPayload {
  readonly speech: string;
  readonly summary?: string;
  readonly verbatim?: string;
  readonly emotion?: string;
  readonly query?: string;
  readonly needsConfirm?: string;
  readonly verbatimRequired?: boolean;
}

export interface PersistedAnnouncement {
  readonly announceId: string;
  readonly sourceRefs: readonly AttemptRef[];
  readonly coveredRefs: readonly AttemptRef[];
  readonly payload: AnnouncementPayload;
  readonly status: AnnouncementStatus;
  readonly createdAtMs: number;
  readonly updatedAtMs: number;
  readonly maxEarlyRetries: number;
  readonly earlyInterruptCount: number;
  readonly remainingText?: string;
  readonly attempts: readonly DeliveryAttemptRecord[];
  readonly idempotencyKey?: string;
}

export interface EnqueueAnnouncementInput {
  readonly sourceRefs?: readonly AttemptRef[];
  readonly payload: AnnouncementPayload;
  readonly maxEarlyRetries?: number;
  readonly idempotencyKey?: string;
  readonly atMs?: number;
  /**
   * C1：Phase B 入队专用；任一 `sourceRef` 的 attempt 已 `speechEnqueued` 时拒绝。
   * 只有账本实现会执行该闸门；内存 Outbox 忽略它，也绝不写进公告记录。
   */
  readonly requireUnclaimed?: true;
}

export interface DismissPendingFilter {
  readonly announceIds?: readonly string[];
  readonly taskId?: string;
}

export interface PlaybackDeliveryContext {
  readonly spokenText?: string;
  readonly remainingText: string;
  readonly explicitPause?: boolean;
}

/**
 * 业务投递的**完整播放**判据：只有「上游完整生成 + 全部音频都播完 + 未被截断」
 * 三条同时成立才算真的送达。300 ms 的对话容差（`TRUNCATED_EPSILON_MS`）不适用
 * 于投递账本：那会把「10 / 160 ms」判成送达，也会把流式半截切断当成播完。
 *
 * 不引入任何百分比阈值 —— 少听一毫秒就是没播完，由 {@link settlePlaybackToDeliveryOutcome}
 * 按进度分成早段/大半段。
 */
export function isPlaybackDeliveryComplete(settlement: PlaybackSettlement): boolean {
  return settlement.generationComplete === true
    && Number.isFinite(settlement.totalAudioMs)
    && settlement.totalAudioMs > 0
    && Number.isFinite(settlement.heardMs)
    && settlement.heardMs >= settlement.totalAudioMs
    && settlement.truncated === false;
}

/**
 * 把一次播放结算映射成 Outbox 的投递结果。
 *
 * - 零音频 / 非有限时长 → `null`：不写 attempt、不消耗早段重试次数，保持 `pending`；
 * - 完整播放 → `spoken`（进入 `delivered`）；
 * - 其余 → `interrupted`，按**真实进度尺子**分级：
 *   - 上游完整生成时，用已听毫秒 / 总毫秒；
 *   - 生成被截断时**绝不**拿截断的 `totalAudioMs` 当分母（否则 `1000/1000`
 *     会被误判成「播了大半」），只能用口播文本与剩余文本的字数比；
 *     两边没法比时退回 `early`，由调用方的显式暂停决定是否升格。
 */
export function settlePlaybackToDeliveryOutcome(
  settlement: PlaybackSettlement,
  context: PlaybackDeliveryContext,
): DeliveryAttemptOutcome | null {
  if (
    !Number.isFinite(settlement.totalAudioMs)
    || !Number.isFinite(settlement.heardMs)
    || settlement.totalAudioMs <= 0
    || settlement.heardMs <= 0
  ) {
    return null;
  }
  const spokenText = isNonBlankString(context.spokenText) ? context.spokenText : undefined;
  if (isPlaybackDeliveryComplete(settlement)) {
    return {
      kind: 'spoken',
      ...(spokenText === undefined ? {} : { spokenText }),
    };
  }
  let progress: DeliveryInterruptProgress;
  if (settlement.generationComplete === true) {
    progress = classifyInterruptProgress({
      audioConfirmed: true,
      spokenMs: settlement.heardMs,
      totalMs: settlement.totalAudioMs,
    });
  } else if (spokenText !== undefined && isNonBlankString(context.remainingText)) {
    progress = classifyInterruptProgress({
      audioConfirmed: true,
      spokenChars: [...spokenText.trim()].length,
      totalChars: [...context.remainingText.trim()].length,
    });
  } else {
    progress = classifyInterruptProgress({ audioConfirmed: true });
  }
  return {
    kind: 'interrupted',
    progress,
    ...(spokenText === undefined ? {} : { spokenText }),
    remainingText: context.remainingText,
    ...(context.explicitPause === true ? { explicitPause: true } : {}),
  };
}

export interface InterruptProgressInput {
  readonly audioConfirmed: boolean;
  readonly spokenChars?: number;
  readonly totalChars?: number;
  readonly spokenMs?: number;
  readonly totalMs?: number;
}

export interface DeliveryAttemptTransition {
  readonly changed: boolean;
  readonly announcement: PersistedAnnouncement;
}

export class OutboxTransitionError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'OutboxTransitionError';
  }
}

export class AnnouncementIdempotencyConflictError extends OutboxTransitionError {
  readonly idempotencyKey: string;
  readonly existingAnnounceId: string;

  constructor(idempotencyKey: string, existingAnnounceId: string) {
    super(
      `idempotencyKey ${idempotencyKey} already belongs to announcement ${existingAnnounceId} with different sourceRefs`,
    );
    this.name = 'AnnouncementIdempotencyConflictError';
    this.idempotencyKey = idempotencyKey;
    this.existingAnnounceId = existingAnnounceId;
  }
}

/**
 * C1：Phase B 入队时某个 `sourceRef` 的 attempt 已被认领为口播。
 *
 * 硬闸在账本 `enqueueAnnouncement` 中、幂等键检查之后与写 WAL 之前执行，
 * 因此抛出时零 WAL、零内存变化。
 */
export class SpeechAlreadyClaimedError extends OutboxTransitionError {
  readonly taskId: string;
  readonly attemptId: string;

  constructor(ref: AttemptRef) {
    super(`speech already claimed for ${ref.taskId}:${ref.attemptId}`);
    this.name = 'SpeechAlreadyClaimedError';
    this.taskId = ref.taskId;
    this.attemptId = ref.attemptId;
  }
}

/**
 * 比较两组 `sourceRefs` 是否表示同一执行尝试集合：按 `(taskId, attemptId)`
 * 无序去重后比较大小与包含关系。两空集合相等，重复项不影响结果。
 */
export function sameSourceRefSet(
  left: readonly AttemptRef[],
  right: readonly AttemptRef[],
): boolean {
  const leftKeys = new Set(left.map(attemptRefKey));
  const rightKeys = new Set(right.map(attemptRefKey));
  if (leftKeys.size !== rightKeys.size) return false;
  for (const key of leftKeys) {
    if (!rightKeys.has(key)) return false;
  }
  return true;
}

export interface AnnouncementOutbox {
  enqueue(input: EnqueueAnnouncementInput): PersistedAnnouncement;
  recordAttempt(announceId: string, outcome: DeliveryAttemptOutcome, atMs?: number): PersistedAnnouncement;
  markSourceCovered(ref: AttemptRef, reason?: string, atMs?: number): readonly PersistedAnnouncement[];
  dismissPending(
    reason: string,
    filter?: DismissPendingFilter,
    atMs?: number,
  ): readonly PersistedAnnouncement[];
  get(announceId: string): PersistedAnnouncement | undefined;
  listPending(): readonly PersistedAnnouncement[];
  listPartialNotes(): readonly PersistedAnnouncement[];
  listAll(): readonly PersistedAnnouncement[];
}

function isNonBlankString(value: unknown): value is string {
  return typeof value === 'string' && value.trim() !== '';
}

function requireNonBlankString(value: unknown, field: string): string {
  if (!isNonBlankString(value)) {
    throw new TypeError(`${field} must be a non-empty, non-blank string`);
  }
  return value;
}

function requireNonEmptyString(value: unknown, field: string): string {
  if (typeof value !== 'string' || value === '') {
    throw new TypeError(`${field} must be a non-empty string`);
  }
  return value;
}

function firstNonBlankString(...values: ReadonlyArray<string | undefined>): string | undefined {
  for (const value of values) {
    if (isNonBlankString(value)) return value;
  }
  return undefined;
}

function normalizePayload(payload: AnnouncementPayload): AnnouncementPayload {
  if (!payload || typeof payload !== 'object') {
    throw new TypeError('announcement payload must be an object');
  }
  const speech = requireNonBlankString(payload.speech, 'announcement payload speech');
  return {
    speech,
    ...(payload.summary !== undefined ? { summary: payload.summary } : {}),
    ...(payload.verbatim !== undefined ? { verbatim: payload.verbatim } : {}),
    ...(payload.emotion !== undefined ? { emotion: payload.emotion } : {}),
    ...(payload.query !== undefined ? { query: payload.query } : {}),
    ...(payload.needsConfirm !== undefined ? { needsConfirm: payload.needsConfirm } : {}),
    ...(payload.verbatimRequired !== undefined
      ? { verbatimRequired: payload.verbatimRequired }
      : {}),
  };
}

function resolveMaxEarlyRetries(value: number | undefined): number {
  if (value === undefined) return DEFAULT_MAX_EARLY_RETRIES;
  if (!Number.isInteger(value) || value < 0) {
    throw new TypeError('maxEarlyRetries must be a non-negative integer');
  }
  return value;
}

function withRemainingText(
  announcement: PersistedAnnouncement,
  remainingText: string | undefined,
): PersistedAnnouncement {
  const { remainingText: _previous, ...rest } = announcement;
  return remainingText === undefined ? rest : { ...rest, remainingText };
}

function remainingTextFor(
  payload: AnnouncementPayload,
  outcomeRemainingText: string | undefined,
): string {
  return firstNonBlankString(
    outcomeRemainingText,
    payload.verbatim,
    payload.summary,
    payload.speech,
  ) ?? payload.speech;
}

function coveredForegroundOutcome(reason: string | undefined): DeliveryAttemptOutcome {
  return reason === undefined
    ? { kind: 'covered_foreground' }
    : { kind: 'covered_foreground', reason };
}

function dismissedOutcome(reason: string | undefined): DeliveryAttemptOutcome {
  return reason === undefined ? { kind: 'dismissed' } : { kind: 'dismissed', reason };
}

export function classifyInterruptProgress(input: InterruptProgressInput): DeliveryInterruptProgress {
  if (!input.audioConfirmed) return 'none';

  if (
    input.totalChars !== undefined
    && input.totalChars > 0
    && input.spokenChars !== undefined
  ) {
    return input.spokenChars / input.totalChars >= 0.5 ? 'substantial' : 'early';
  }

  if (input.totalMs !== undefined && input.totalMs > 0 && input.spokenMs !== undefined) {
    return input.spokenMs / input.totalMs >= 0.5 ? 'substantial' : 'early';
  }

  return 'early';
}

function optionalString(value: unknown, field: string): string | undefined {
  if (value === undefined) return undefined;
  if (typeof value !== 'string') {
    throw new TypeError(`${field} must be a string`);
  }
  return value;
}

function requireFiniteNumber(value: unknown, field: string): number {
  if (typeof value !== 'number' || !Number.isFinite(value)) {
    throw new TypeError(`${field} must be a finite number`);
  }
  return value;
}

function cloneDeliveryOutcome(outcome: DeliveryAttemptOutcome): DeliveryAttemptOutcome {
  if (!outcome || typeof outcome !== 'object' || Array.isArray(outcome)) {
    throw new TypeError('delivery outcome must be an object');
  }
  const raw = outcome as unknown as Record<string, unknown>;
  switch (raw['kind']) {
    case 'spoken': {
      const spokenText = optionalString(raw['spokenText'], 'outcome.spokenText');
      return spokenText === undefined ? { kind: 'spoken' } : { kind: 'spoken', spokenText };
    }
    case 'interrupted': {
      const progress = raw['progress'];
      if (progress !== 'none' && progress !== 'early' && progress !== 'substantial') {
        throw new TypeError(`invalid interrupt progress: ${String(progress)}`);
      }
      const spokenText = optionalString(raw['spokenText'], 'outcome.spokenText');
      const remainingText = optionalString(raw['remainingText'], 'outcome.remainingText');
      if (raw['explicitPause'] !== undefined && typeof raw['explicitPause'] !== 'boolean') {
        throw new TypeError('outcome.explicitPause must be a boolean');
      }
      return {
        kind: 'interrupted',
        progress,
        ...(spokenText === undefined ? {} : { spokenText }),
        ...(remainingText === undefined ? {} : { remainingText }),
        ...(raw['explicitPause'] === true ? { explicitPause: true } : {}),
      };
    }
    case 'resumed': {
      const reason = optionalString(raw['reason'], 'outcome.reason');
      return reason === undefined ? { kind: 'resumed' } : { kind: 'resumed', reason };
    }
    case 'covered_foreground': {
      const reason = optionalString(raw['reason'], 'outcome.reason');
      return reason === undefined
        ? { kind: 'covered_foreground' }
        : { kind: 'covered_foreground', reason };
    }
    case 'dismissed': {
      const reason = optionalString(raw['reason'], 'outcome.reason');
      return reason === undefined ? { kind: 'dismissed' } : { kind: 'dismissed', reason };
    }
    default:
      throw new TypeError(`invalid delivery outcome kind: ${String(raw['kind'])}`);
  }
}

function cloneAnnouncement(announcement: PersistedAnnouncement): PersistedAnnouncement {
  return {
    announceId: announcement.announceId,
    sourceRefs: announcement.sourceRefs.map((ref) => ({ taskId: ref.taskId, attemptId: ref.attemptId })),
    coveredRefs: announcement.coveredRefs.map((ref) => ({ taskId: ref.taskId, attemptId: ref.attemptId })),
    payload: { ...announcement.payload },
    status: announcement.status,
    createdAtMs: announcement.createdAtMs,
    updatedAtMs: announcement.updatedAtMs,
    maxEarlyRetries: announcement.maxEarlyRetries,
    earlyInterruptCount: announcement.earlyInterruptCount,
    ...(announcement.remainingText === undefined ? {} : { remainingText: announcement.remainingText }),
    attempts: announcement.attempts.map((record) => ({
      attemptSeq: record.attemptSeq,
      atMs: record.atMs,
      outcome: cloneDeliveryOutcome(record.outcome),
    })),
    ...(announcement.idempotencyKey === undefined
      ? {}
      : { idempotencyKey: announcement.idempotencyKey }),
  };
}

function compareAnnouncementRecency(
  left: PersistedAnnouncement,
  right: PersistedAnnouncement,
): number {
  if (left.updatedAtMs !== right.updatedAtMs) return left.updatedAtMs - right.updatedAtMs;
  if (left.createdAtMs !== right.createdAtMs) return left.createdAtMs - right.createdAtMs;
  return left.announceId < right.announceId ? -1 : left.announceId > right.announceId ? 1 : 0;
}

/** 取最近更新的部分播报注记（最多 `MAX_PARTIAL_NOTES` 条），按时间升序返回克隆。 */
export function selectRecentPartialNotes(
  list: readonly PersistedAnnouncement[],
): PersistedAnnouncement[] {
  const selected = list
    .filter((announcement) =>
      announcement.status === 'partially_delivered'
      && isNonBlankString(announcement.remainingText))
    .map(cloneAnnouncement)
    .sort((left, right) => compareAnnouncementRecency(right, left))
    .slice(0, MAX_PARTIAL_NOTES);
  return selected.sort(compareAnnouncementRecency);
}

export function createAnnouncement(input: EnqueueAnnouncementInput): PersistedAnnouncement {
  const announceId = randomUUID();
  const payload = normalizePayload(input.payload);
  const sourceRefs = input.sourceRefs === undefined
    ? []
    : normalizeAttemptRefs(input.sourceRefs);
  const maxEarlyRetries = resolveMaxEarlyRetries(input.maxEarlyRetries);
  const idempotencyKey = input.idempotencyKey === undefined
    ? undefined
    : requireNonEmptyString(input.idempotencyKey, 'idempotencyKey');
  const createdAtMs = input.atMs === undefined
    ? Date.now()
    : requireFiniteNumber(input.atMs, 'atMs');

  const created: PersistedAnnouncement = {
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
  };
  return idempotencyKey === undefined ? created : { ...created, idempotencyKey };
}

export function applyDeliveryAttempt(
  current: PersistedAnnouncement,
  outcome: DeliveryAttemptOutcome,
  atMs: number,
): DeliveryAttemptTransition {
  const safeOutcome = cloneDeliveryOutcome(outcome);
  const safeAtMs = requireFiniteNumber(atMs, 'atMs');

  if (current.status === 'delivered') {
    if (safeOutcome.kind === 'spoken' || safeOutcome.kind === 'covered_foreground') {
      return { changed: false, announcement: cloneAnnouncement(current) };
    }
    throw new OutboxTransitionError(
      `cannot apply ${safeOutcome.kind} to delivered announcement ${current.announceId}`,
    );
  }

  if (current.status === 'dismissed') {
    if (safeOutcome.kind === 'dismissed') {
      return { changed: false, announcement: cloneAnnouncement(current) };
    }
    throw new OutboxTransitionError(
      `cannot apply ${safeOutcome.kind} to dismissed announcement ${current.announceId}`,
    );
  }

  if (current.status === 'partially_delivered'
    && safeOutcome.kind === 'interrupted'
    && (safeOutcome.progress === 'substantial' || safeOutcome.explicitPause === true)) {
    return { changed: false, announcement: cloneAnnouncement(current) };
  }

  const base = cloneAnnouncement(current);
  const attempt: DeliveryAttemptRecord = {
    attemptSeq: base.attempts.length + 1,
    atMs: safeAtMs,
    outcome: safeOutcome,
  };
  const attempts = [...base.attempts, attempt];

  if (safeOutcome.kind === 'spoken' || safeOutcome.kind === 'covered_foreground') {
    return {
      changed: true,
      announcement: withRemainingText(
        {
          ...base,
          status: 'delivered',
          updatedAtMs: safeAtMs,
          attempts,
        },
        undefined,
      ),
    };
  }

  if (safeOutcome.kind === 'dismissed') {
    return {
      changed: true,
      announcement: withRemainingText(
        {
          ...base,
          status: 'dismissed',
          updatedAtMs: safeAtMs,
          attempts,
        },
        undefined,
      ),
    };
  }

  if (safeOutcome.kind === 'resumed') {
    if (base.status !== 'partially_delivered') {
      throw new OutboxTransitionError(
        `cannot apply resumed to ${base.status} announcement ${current.announceId}`,
      );
    }
    return {
      changed: true,
      announcement: {
        ...base,
        status: 'pending',
        updatedAtMs: safeAtMs,
        earlyInterruptCount: 0,
        attempts,
      },
    };
  }

  if (base.status === 'partially_delivered') {
    throw new OutboxTransitionError(
      `cannot apply ${safeOutcome.kind} to partially delivered announcement ${current.announceId}`,
    );
  }

  const carriedRemainingText = firstNonBlankString(
    safeOutcome.remainingText,
    base.remainingText,
  );

  if (safeOutcome.progress === 'substantial' || safeOutcome.explicitPause === true) {
    return {
      changed: true,
      announcement: {
        ...base,
        status: 'partially_delivered',
        updatedAtMs: safeAtMs,
        remainingText: remainingTextFor(base.payload, carriedRemainingText),
        attempts,
      },
    };
  }

  const earlyInterruptCount = base.earlyInterruptCount + 1;
  if (earlyInterruptCount <= base.maxEarlyRetries) {
    return {
      changed: true,
      announcement: withRemainingText(
        {
          ...base,
          status: 'pending',
          updatedAtMs: safeAtMs,
          earlyInterruptCount,
          attempts,
        },
        carriedRemainingText,
      ),
    };
  }

  return {
    changed: true,
    announcement: {
      ...base,
      status: 'partially_delivered',
      updatedAtMs: safeAtMs,
      earlyInterruptCount,
      remainingText: remainingTextFor(base.payload, carriedRemainingText),
      attempts,
    },
  };
}

export function applySourceCovered(
  current: PersistedAnnouncement,
  ref: AttemptRef,
  reason: string | undefined,
  atMs: number,
): DeliveryAttemptTransition {
  const covered = readAttemptRef(ref);
  if (covered === null) {
    throw new TypeError('source ref must contain non-empty taskId and attemptId');
  }
  const safeAtMs = requireFiniteNumber(atMs, 'atMs');

  if (current.status !== 'pending' && current.status !== 'partially_delivered') {
    return { changed: false, announcement: cloneAnnouncement(current) };
  }
  if (!current.sourceRefs.some((source) => sameAttemptRef(source, covered))) {
    return { changed: false, announcement: cloneAnnouncement(current) };
  }
  if (current.coveredRefs.some((already) => sameAttemptRef(already, covered))) {
    return { changed: false, announcement: cloneAnnouncement(current) };
  }

  const base = cloneAnnouncement(current);
  const coveredRefs = normalizeAttemptRefs([...base.coveredRefs, covered]);
  const allSourcesCovered = base.sourceRefs.every((source) =>
    coveredRefs.some((already) => sameAttemptRef(already, source))
  );

  if (!allSourcesCovered) {
    return {
      changed: true,
      announcement: {
        ...base,
        coveredRefs,
        updatedAtMs: safeAtMs,
      },
    };
  }

  return applyDeliveryAttempt(
    { ...base, coveredRefs },
    coveredForegroundOutcome(reason),
    safeAtMs,
  );
}

export class InMemoryAnnouncementOutbox implements AnnouncementOutbox {
  private readonly announcements = new Map<string, PersistedAnnouncement>();
  private readonly announceIdByIdempotencyKey = new Map<string, string>();

  enqueue(input: EnqueueAnnouncementInput): PersistedAnnouncement {
    const idempotencyKey = input.idempotencyKey;
    if (idempotencyKey !== undefined) {
      const existingId = this.announceIdByIdempotencyKey.get(idempotencyKey);
      if (existingId !== undefined) {
        const existing = this.announcements.get(existingId);
        if (existing !== undefined) {
          const normalizedRefs = normalizeAttemptRefs(input.sourceRefs ?? []);
          if (sameSourceRefSet(existing.sourceRefs, normalizedRefs)) {
            return cloneAnnouncement(existing);
          }
          throw new AnnouncementIdempotencyConflictError(
            idempotencyKey,
            existing.announceId,
          );
        }
        this.announceIdByIdempotencyKey.delete(idempotencyKey);
      }
    }

    const announcement = createAnnouncement(input);
    if (this.announcements.has(announcement.announceId)) {
      throw new OutboxTransitionError(
        `announcement ${announcement.announceId} already exists`,
      );
    }

    this.announcements.set(announcement.announceId, announcement);
    if (announcement.idempotencyKey !== undefined) {
      this.announceIdByIdempotencyKey.set(
        announcement.idempotencyKey,
        announcement.announceId,
      );
    }
    return cloneAnnouncement(announcement);
  }

  recordAttempt(
    announceId: string,
    outcome: DeliveryAttemptOutcome,
    atMs?: number,
  ): PersistedAnnouncement {
    const current = this.announcements.get(announceId);
    if (current === undefined) {
      throw new OutboxTransitionError(`announcement ${announceId} does not exist`);
    }
    const transition = applyDeliveryAttempt(current, outcome, atMs ?? Date.now());
    if (transition.changed) {
      this.announcements.set(announceId, transition.announcement);
    }
    return cloneAnnouncement(transition.announcement);
  }

  markSourceCovered(
    ref: AttemptRef,
    reason?: string,
    atMs?: number,
  ): readonly PersistedAnnouncement[] {
    const covered = readAttemptRef(ref);
    if (covered === null) {
      throw new TypeError('source ref must contain non-empty taskId and attemptId');
    }

    const at = atMs ?? Date.now();
    const changed: PersistedAnnouncement[] = [];
    for (const current of this.announcements.values()) {
      const transition = applySourceCovered(current, covered, reason, at);
      if (!transition.changed) continue;
      this.announcements.set(current.announceId, transition.announcement);
      changed.push(cloneAnnouncement(transition.announcement));
    }
    return changed;
  }

  dismissPending(
    reason: string,
    filter?: DismissPendingFilter,
    atMs?: number,
  ): readonly PersistedAnnouncement[] {
    const at = atMs ?? Date.now();
    const announceIds = filter?.announceIds;
    const announceIdFilter = announceIds === undefined ? undefined : new Set(announceIds);
    const taskIdFilter = filter?.taskId;

    const changed: PersistedAnnouncement[] = [];
    for (const current of this.announcements.values()) {
      if (current.status !== 'pending') continue;

      if (announceIdFilter !== undefined) {
        if (!announceIdFilter.has(current.announceId)) continue;
      } else if (taskIdFilter !== undefined) {
        if (!current.sourceRefs.some((source) => source.taskId === taskIdFilter)) continue;
      }

      const transition = applyDeliveryAttempt(
        current,
        dismissedOutcome(reason),
        at,
      );
      if (!transition.changed) continue;
      this.announcements.set(current.announceId, transition.announcement);
      changed.push(cloneAnnouncement(transition.announcement));
    }
    return changed;
  }

  get(announceId: string): PersistedAnnouncement | undefined {
    const found = this.announcements.get(announceId);
    return found === undefined ? undefined : cloneAnnouncement(found);
  }

  listPending(): readonly PersistedAnnouncement[] {
    const pending: PersistedAnnouncement[] = [];
    for (const announcement of this.announcements.values()) {
      if (announcement.status === 'pending') {
        pending.push(cloneAnnouncement(announcement));
      }
    }
    return pending;
  }

  listPartialNotes(): readonly PersistedAnnouncement[] {
    return selectRecentPartialNotes([...this.announcements.values()]);
  }

  listAll(): readonly PersistedAnnouncement[] {
    return [...this.announcements.values()].map(cloneAnnouncement);
  }
}
