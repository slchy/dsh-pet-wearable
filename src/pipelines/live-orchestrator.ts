/**
 * Pure Live 的扁平编排。`VOICE_PIPELINE=live` 时只用这一条。
 *
 * 前台只有 omni 一副嗓子。dsh 在后台执行工具、识图、记忆写入，以及它自己的
 * `run_in_background` / 子代理；完成品经 {@link BackgroundTaskBus} 回到同一条
 * 会话里说出来。
 *
 * 前台轮次、后台任务和 Omni 单槽快照只活在 {@link LiveSessionState}。
 * 这里是解释器：收事件、执行意图，不再自己留第二份账。
 *
 * 不走文本快车道，不做投机预跑，也不把后台任务退回另一副嗓子。
 * 整段会话只有在 omni 接不上（没车道，`willServe()` 为假，且
 * `answerFromText()` 也拿不到答案）时才同步问 dsh，
 * 再用本层让 omni 把那句说出来 —— 那是断线兜底，不是第二条人格。
 */
import type { Clock } from '../app/clock.ts';
import { isLegalHostAsyncTarget } from '../session/types.ts';
import {
  BackgroundTaskBus,
  BackgroundTaskRetrier,
  type BackgroundRetryDispatchInput,
  type BackgroundTaskHandle,
  type BackgroundTaskLifecycleEvent,
  type BackgroundCancelTarget,
  type BackgroundTaskRequest,
  type CancelTaskResult,
} from '../background-task-bus.ts';
import {
  MAX_PARTIAL_NOTES,
  SpeechAlreadyClaimedError,
  classifyInterruptProgress,
  type AnnouncementOutbox,
  type AnnouncementPayload,
  type DeliveryAttemptOutcome,
  type DeliveryInterruptProgress,
  type EnqueueAnnouncementInput,
  type PersistedAnnouncement,
} from '../announcement-outbox.ts';
import {
  PlaybackDeliveryBinder,
  type BoundForegroundAnnouncement,
} from '../playback-delivery-binder.ts';
import {
  InMemoryBackgroundTaskLedgerV2,
  isAttemptSpeechPending,
  type BackgroundTaskLedgerV2,
  type LedgerV2Event,
  type PersistedAttemptV2,
  type PersistedBackgroundTaskV2,
} from '../background-task-ledger-v2.ts';
import { attemptRefKey, readAttemptRef, sameAttemptRef, type AttemptRef } from '../task-identity.ts';
import { TTS_CHARS_PER_SEC } from '../interrupted-tail.ts';
import {
  clipTranscriptByPlayback,
  collectAlreadyHeard,
  trimHeardToSentenceBoundary,
} from '../speech-residue.ts';
import { pcm16DurationMs } from '../pcm.ts';
import type { AudioFrame, EngineEvent, FastVoiceEngine, TurnInput } from '../engine-contract.ts';
import { EVENTS } from '../events.ts';
import type { TicketCoordinate } from '../causal.ts';
import { streamLiveAnswer, type LiveAudioLane } from '../engines/live-voice-engine.ts';
import { createAbortGate } from '../engines/stream-utils.ts';
import type { TurnTicket } from '../kernel.ts';
import {
  LIVE_BACKEND_TASK_DIRECTIVE,
  buildAsrConfirmPrompt,
  buildLiveAckPrompt,
  buildLiveCancelReceiptPrompt,
  buildLivePriorityPrompt,
  buildLiveProgressPrompt,
  buildLiveReportPrompt,
  type LiveAckKind,
  type LiveCancelOutcomeView,
} from '../persona.ts';
import { resolvePriorityPromoteTarget } from '../priority-promote.ts';
import type {
  AgentAnnouncer,
  AgentAudioAnswer,
  AgentImage,
  AgentProvider,
  AgentReplyView,
  AnnounceMeta,
  AnnouncePriorityController,
  BackgroundRetryOutcome,
  BackgroundTaskReport,
  FastLaneAudioLane,
  TtsProvider,
  TurnContext,
  TurnOutcomeReconciliation,
  StructuredReportItem,
} from '../providers.ts';
import type { AsrRefiner } from '../runtime/asr-refine.ts';
import {
  hasAwaitingBackendReply,
  hasPendingBackendQuestion,
  hasVerifiedContextFor,
  initialLiveSessionState,
  projectDshRecentDialog,
  projectLastAnsweredLane,
  projectVerifiedAsrTerms,
  reduceLiveSession,
  type LiveSessionEffect,
  type LiveSessionEvent,
  type LiveSessionState,
  type LiveTaskDelivery,
  type PartialDeliveryNote,
} from './live-session-store.ts';
import { extractQuestionSubject, hasEntityQuery } from './entity-divergence.ts';
import type { AsrCommitCandidate } from '../voice/asr-commit-history.ts';
import {
  isActionRequest,
  isCancelRequest,
  isClockTimeRequest,
  isPauseRequest,
  isProgressInquiry,
  isRealtimeFactRequest,
  isResumeRequest,
  looksMemorable,
  needsBackendVerification,
} from '../turn-router.ts';
import type {
  TaskControlCandidate,
  TaskControlDecision,
  TaskControlRouter,
  TaskControlSnapshot,
} from '../task-control-router.ts';
import {
  isReferentialCancelRequest,
  resolveSelectiveCancelTargets,
  type ActiveTaskCandidate,
} from '../selective-cancel.ts';

/** 文本入口（无音频 `reply()`）用户取消时的返回值。语音轮一律由 omni 自己开口。 */
const CANCEL_LINE = '好，不查了。';
/** 队列满时回给 Omni 的工具回执；绝不能回 `accepted_running`。 */
const BUSY_TOOL_OUTPUT = JSON.stringify({
  status: 'rejected_busy',
  reason: 'background_queue_full',
});
/** 冻结精转上下文的码点上限。热词 600 + 已核实实体 240 之外不再加长。 */
const ASR_CONTEXT_MAX_CHARS = 900;
/**
 * 同一句暂停指令的 `partial` 先触发普通打断、紧随其后的 `sentence`/`utterance`
 * 才识别为显式暂停时，允许补升格为 `partially_delivered` 的最大时间窗（ms）。
 */
const PARTIAL_PAUSE_PROMOTE_WINDOW_MS = 3_000;

/** 早于 `2000-01-01T00:00:00Z` 的时钟一律视为隔离测试虚拟时钟（如 `0` / `1000`）。 */
const MIN_HOST_CLOCK_EPOCH = 946_684_800_000;
/** 本地星期名，索引与 `Date#getDay()` 一致（0 = 星期日）。 */
const HOST_CLOCK_WEEKDAYS = [
  '星期日', '星期一', '星期二', '星期三', '星期四', '星期五', '星期六',
] as const;

function pad2(value: number): string {
  return String(value).padStart(2, '0');
}

/**
 * 格式化宿主本地钟点注记；早于 2000-01-01 的虚拟测试时钟返回 `null`。
 *
 * 注记在**执行时刻**生成（不是派发时刻），排队任务因此拿到最新钟点。
 * 24 小时制，附 UTC 偏移，让模型不必 shell 查表。
 */
export function formatHostClockNote(nowMs: number): string | null {
  if (!Number.isFinite(nowMs) || nowMs < MIN_HOST_CLOCK_EPOCH) {
    return null;
  }
  const date = new Date(nowMs);
  // 超出 Date 可表示范围的有限数同样没有可读钟点。
  if (Number.isNaN(date.getTime())) return null;
  const yyyy = String(date.getFullYear());
  const mm = pad2(date.getMonth() + 1);
  const dd = pad2(date.getDate());
  const weekday = HOST_CLOCK_WEEKDAYS[date.getDay()] ?? '';
  const hh = pad2(date.getHours());
  const minute = pad2(date.getMinutes());
  const ss = pad2(date.getSeconds());
  // `getTimezoneOffset()` 是「UTC - 本地」，取反后东为正、西为负。
  const offsetMin = -date.getTimezoneOffset();
  const sign = offsetMin < 0 ? '-' : '+';
  const offH = pad2(Math.floor(Math.abs(offsetMin) / 60));
  const offM = pad2(Math.abs(offsetMin) % 60);
  // 刻意不附带 IANA 时区名：`America/...`、`Europe/Amsterdam` 这类名字里的
  // 字母组合会被「不得出现 AM/PM」的 24 小时制校验误伤，钟点本身已足够。
  return `宿主当前本地时间：${yyyy}-${mm}-${dd} ${weekday} ${hh}:${minute}:${ss}`
    + `（UTC${sign}${offH}:${offM}）。`
    + '请直接据此回答用户当前时间或日期问题，无需调用 shell 查表。';
}

/** 把钟点注记追加到既有 note；非钟点 / 虚拟时钟（`null`）时原样返回。 */
function appendHostClockNote(
  note: string | undefined,
  clockNote: string | null,
): string | undefined {
  if (clockNote === null) return note;
  if (note === undefined || note.trim() === '') return clockNote;
  return `${note}\n${clockNote}`;
}

/**
 * S8.2a：宿主已经观察到异步派发目标，即使回复没有 `asyncDispatched: true`。
 *
 * 只要目标列表或旧单目标字段构成 {@link isLegalHostAsyncTarget} 认可的目标，
 * 就必须收编进总线/账本；否则已创建的子代理或后台作业会成为没人认领的孤儿。
 */
function hasObservedAsyncDispatches(reply: AgentReplyView): boolean {
  for (const target of reply.asyncDispatches ?? []) {
    if (target !== null && typeof target === 'object' && isLegalHostAsyncTarget(target)) {
      return true;
    }
  }
  const childId = (reply.asyncChildId ?? '').trim();
  const targetId = (reply.asyncTargetId ?? '').trim() || childId;
  if (targetId === '') return false;
  const kind: 'job' | 'continuable_subagent' = reply.asyncKind
    ?? (childId !== '' ? 'continuable_subagent' : 'job');
  return isLegalHostAsyncTarget({ targetId, kind });
}

export interface LiveOrchestratorOptions {
  /** 后台执行器（dsh） */
  readonly inner: AgentProvider;
  /** 保留向后兼容签名；Pure Live 路径绝不调用任何外部 TTS。 */
  readonly tts?: TtsProvider;
  /** 建连时可读一次的长期记忆摘要，用于拼入后台注记或观测 */
  readonly memory?: (text: string) => string;
  readonly now?: () => number;
  readonly log?: (line: string) => void;
  /** 可选：自定义 dsh 后台任务指令（默认 {@link LIVE_BACKEND_TASK_DIRECTIVE}） */
  readonly backendDirective?: string;
  /**
   * 可选：委派前整句高精度重转（见 `runtime/asr-refine.ts`）。
   * `null` / 不传 = 关闭；只做加法，失败一律回落到流式初转。
   */
  readonly refineAsr?: AsrRefiner | null;
  /** 精转结果替换了流式初转时回调（用于更新浮层字幕）。 */
  readonly onAsrRefined?: (refinedText: string, previousText: string) => void;
  /** 已确认的静态/记忆热词文本，用于在派发时刻冻结精转 `asrContext`。 */
  readonly refineHotwords?: string;
  /**
   * ADR-0006 持久账本端口（Schema v2）。不传时由本层构造进程内账本，
   * 投递 Outbox 永远与账本同源。
   */
  readonly ledger?: BackgroundTaskLedgerV2;
  /** 统一播报 Outbox（Slice 2）。 */
  readonly outbox?: AnnouncementOutbox;
  /** 可选结构化事件审计出口（落 `events.jsonl`）。 */
  readonly audit?: (name: string, data: Record<string, unknown>) => void;
  /** 可选统一任务控制面路由器（S1）；未传入或 `null` 时沿用本地同步回退。 */
  readonly taskControlRouter?: TaskControlRouter | null;
  /** 可选异步后台任务等待上限（毫秒，S5-1）；未传或 `<= 0` 不挂硬超时。 */
  readonly asyncTimeoutMs?: number;
  /** 可选注入时钟（S5-1，便于测试驱动总线计时器）。 */
  readonly clock?: Clock;
}

interface SpokenItem {
  readonly speech: string;
  readonly emotion?: string;
  readonly announceId?: string;
  readonly sourceRefs?: readonly AttemptRef[];
  readonly taskId?: string;
  readonly attemptId?: string;
  readonly query?: string;
  readonly verbatim?: boolean;
  readonly needsConfirm?: string;
}

interface FallbackItem {
  readonly speech: string;
  readonly announceId?: string;
  readonly sourceRefs?: readonly AttemptRef[];
  readonly taskId?: string;
  readonly attemptId?: string;
  readonly query?: string;
}

type DeliveryIdentity = {
  readonly announceId?: string;
  readonly sourceRefs?: readonly AttemptRef[];
  readonly taskId?: string;
  readonly attemptId?: string;
  readonly query?: string;
};

function attemptRefsOf(item: DeliveryIdentity): readonly AttemptRef[] {
  const refs: AttemptRef[] = [];
  const seen = new Set<string>();
  for (const raw of item.sourceRefs ?? []) {
    const ref = readAttemptRef(raw);
    if (ref === null) continue;
    const key = `${ref.taskId}\u0000${ref.attemptId}`;
    if (seen.has(key)) continue;
    seen.add(key);
    refs.push(ref);
  }
  if (item.taskId !== undefined && item.attemptId !== undefined) {
    const own = readAttemptRef({ taskId: item.taskId, attemptId: item.attemptId });
    if (own !== null) {
      const key = `${own.taskId}\u0000${own.attemptId}`;
      if (!seen.has(key)) refs.push(own);
    }
  }
  return refs;
}

function queryOfAnnouncement(announcement: PersistedAnnouncement): string | undefined {
  const query = announcement.payload.query?.trim();
  return query === undefined || query === '' ? undefined : query;
}

/**
 * 一条部分播报注记是否已被更新的播报盖过。
 *
 * 「更新」按 Outbox 自己的时间口径：另一条未取消公告的创建/更新时间晚于该注记的
 * 最后更新时间；`updatedAtMs` 相同时按 `createdAtMs`、再按 `announceId` 降序
 * （与 `listPartialNotes()` 的平手排序完全一致）。被盖过的注记降级为「仅被追问时补充」。
 */
function hasNewerAnnouncement(
  announcement: PersistedAnnouncement,
  allAnnouncements: readonly PersistedAnnouncement[],
): boolean {
  for (const other of allAnnouncements) {
    if (other.announceId === announcement.announceId) continue;
    if (other.status === 'dismissed') continue;
    if (
      other.createdAtMs > announcement.updatedAtMs
      || other.updatedAtMs > announcement.updatedAtMs
      || (other.updatedAtMs === announcement.updatedAtMs && (
        other.createdAtMs > announcement.createdAtMs
        || (other.createdAtMs === announcement.createdAtMs
          && other.announceId > announcement.announceId)
      ))
    ) {
      return true;
    }
  }
  return false;
}

/**
 * 续播时要不要加「接着刚才说」导语 —— 只看**历史实播证据**。
 *
 * 前提是此前至少有一次真正出了声的打断（`progress !== 'none'`）。满足前提后，
 * 只要累计到已听片段，或历史上确实发生过续播迁移（`resumed`，兼容没有
 * `spokenText` 的旧 WAL 条目），就说续播。0 字节显式暂停说明一个字都没出去，
 * 重播原文即可；此时加导语会让 omni 以为前文已经讲过而略读。
 */
function shouldUseResumeLeadIn(
  announcement: PersistedAnnouncement | undefined,
  alreadyHeard: string,
): boolean {
  if (announcement === undefined) return false;
  const interrupted = announcement.attempts.some((record) => {
    const outcome = record.outcome;
    return outcome.kind === 'interrupted' && outcome.progress !== 'none';
  });
  if (!interrupted) return false;
  return alreadyHeard !== ''
    || announcement.attempts.some((record) => record.outcome.kind === 'resumed');
}

/**
 * 判断一条持久公告的 `remainingText` 是否已被旧版 S4 WAL 预裁成未播尾段。
 * 预裁条目的历史 `spokenText` 可能包含未裁剪的全量转写，绝不能拿来充当双上下文里的「禁止重说」或代播叠加前缀。
 */
function isPreSlicedRemaining(
  announcement: PersistedAnnouncement | undefined,
  remaining: string | undefined,
): boolean {
  if (announcement === undefined || remaining === undefined) return false;
  const trimmed = remaining.trim();
  return trimmed !== '' && trimmed !== announcement.payload.speech.trim();
}

/**
 * 启动恢复时把 Outbox 的事实折回 Live 投递态。
 *
 * 只要同 attempt 还有 `pending` 条目，投影就必须保持 `pending`（否则补播
 * 会被 `shouldSkip` 吞掉）；`partially_delivered` 投影为 `interrupted`；
 * 已完成但没有任何投递的多半是旧账本残留，收成 `dropped` 不再重念。
 */
function recoveredDeliveryState(
  silent: boolean,
  attempt: PersistedAttemptV2,
  announcements: readonly PersistedAnnouncement[],
): LiveTaskDelivery {
  if (silent) return 'silent';
  if (announcements.some((announcement) => announcement.status === 'pending')) return 'pending';
  if (announcements.some((announcement) => announcement.status === 'partially_delivered')) {
    return 'interrupted';
  }
  if (announcements.some((announcement) => announcement.status === 'delivered')) return 'spoken';
  if (announcements.some((announcement) => announcement.status === 'dismissed')) return 'dropped';
  if (
    attempt.state === 'completed'
    || attempt.state === 'failed'
    || attempt.state === 'cancelled'
  ) {
    return 'dropped';
  }
  return 'pending';
}

function announcementPayloadFor(item: SpokenItem | FallbackItem): AnnouncementPayload {
  const query = item.query?.trim();
  const needsConfirm = 'needsConfirm' in item ? item.needsConfirm?.trim() : undefined;
  const verbatim = 'verbatim' in item && item.verbatim === true ? item.speech : undefined;
  const emotion = 'emotion' in item ? item.emotion : undefined;
  return {
    speech: item.speech,
    ...(query === undefined || query === '' ? {} : { query }),
    ...(needsConfirm === undefined || needsConfirm === '' ? {} : { needsConfirm }),
    ...(emotion === undefined || emotion.trim() === '' ? {} : { emotion }),
    ...(verbatim === undefined ? {} : { verbatim, verbatimRequired: true }),
  };
}

function announcementMatches(
  item: DeliveryIdentity,
  announcement: PersistedAnnouncement,
  refs: readonly AttemptRef[] = attemptRefsOf(item),
): boolean {
  if (refs.length > 0) {
    return announcement.sourceRefs.some((source) =>
      refs.some((ref) => sameAttemptRef(source, ref)));
  }
  const taskId = item.taskId;
  return taskId !== undefined
    && announcement.sourceRefs.some((source) => source.taskId === taskId);
}

/**
 * 无 `announceId` 写入/复用条目时的精确源集匹配：
 * 禁止单源报告（如 `[A]`）复用 N:1 合批条目（如 `[A, B]`），否则播完 A
 * 会把整批标成 delivered 并吞掉 B。
 */
function announcementExactRefsMatch(
  item: DeliveryIdentity,
  announcement: PersistedAnnouncement,
  refs: readonly AttemptRef[] = attemptRefsOf(item),
): boolean {
  if (refs.length > 0) {
    return announcement.sourceRefs.length === refs.length
      && refs.every((ref) => announcement.sourceRefs.some((source) => sameAttemptRef(source, ref)));
  }
  const taskId = item.taskId;
  return taskId !== undefined
    && announcement.sourceRefs.length === 1
    && announcement.sourceRefs[0]?.taskId === taskId;
}

function deliveryOutcomeFor(
  outcome: 'spoken' | 'interrupted' | 'dropped',
): DeliveryAttemptOutcome {
  if (outcome === 'spoken') return { kind: 'spoken' };
  if (outcome === 'dropped') return { kind: 'dismissed', reason: 'user_cancel' };
  return { kind: 'interrupted', progress: 'substantial' };
}

/** Outbox 的实际状态优先于调用方请求的结局；仍 pending 时不得提前写终态投影。 */
function projectionOutcomeFor(
  status: PersistedAnnouncement['status'] | undefined,
  requested: 'spoken' | 'interrupted' | 'dropped',
): 'spoken' | 'interrupted' | 'dropped' | undefined {
  if (status === undefined) return requested;
  if (status === 'pending') return undefined;
  if (status === 'delivered') return 'spoken';
  if (status === 'dismissed') return 'dropped';
  return 'interrupted';
}

interface RecordedExtra {
  readonly omniUserItemId?: string | null;
  readonly omniAssistantItemIds?: readonly string[];
  readonly toolCallId?: string | null;
  readonly taskId?: string;
  readonly audioConfirmed?: boolean;
}

type MetaEvent = Extract<EngineEvent, { type: 'meta' }>;

function describeError(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

/**
 * `TurnInput` 的图是原始字节，dsh 要的是 base64。两边都不是对方的类型，
 * 漏转换会在 `tsc` 被拦住，所以只在这一处做。
 */
function toAgentImage(turn: TurnInput): AgentImage | undefined {
  const image = turn.image;
  if (image === undefined) return undefined;
  return { mimeType: image.mime, data: image.bytes.toString('base64') };
}

function turnContext(turn: TurnInput): TurnContext | undefined {
  if (turn.ticket === undefined) return undefined;
  return { ticket: turn.ticket };
}

/**
 * 这一轮前台怎么走。纯函数：不派单、不碰车道。
 *
 * `live_with_bg_guard` 是「Omni 还能开口，但这句要查外部或要动手」。
 * 首块音频出去之前若 `delegateReason()` 仍是空的，未核实音频一字节都不外放：
 * 当场 `discard`，用原话补 `early_rule`，再排队一句短应声。
 * 已经标了 `delegate` 的，按 `tool_call` 派：主查询是用户原话，
 * 前台 `rewrittenQuery` 只在和原话不一致时写进注记当参考。
 * 整段 0 音频且仍没有 `delegate` 时，同样补原话并应一声。
 * 进 Omni 之前不能同步派单：总线工人晚一个微任务就开跑，
 * 会和随后的 `tool_call` 各跑一遍。
 */
export type LiveTurnDecision =
  | 'photo_delegate'
  | 'cancel_bg'
  | 'cancel_selective'
  | 'pause_hold'
  | 'resume_partial'
  | 'promote_priority'
  | 'clock_override'
  | 'progress_inquiry'
  | 'confirm_asr'
  | 'fallback_dsh'
  | 'live_with_bg_guard'
  | 'live_direct';

export interface LiveTurnFacts {
  readonly text: string;
  /** 本轮带了图，并且字节在场 */
  readonly hasImage: boolean;
  /** 这句话是取消，且总线上还有要汇报的任务 */
  readonly cancelActive: boolean;
  /** 活跃可汇报任务 >= 2 且本轮是带指代的选择性取消请求。 */
  readonly selectiveCancelActive?: boolean;
  /** This utterance is a pure pause request (see `isPauseRequest`); independent of active work. */
  readonly pauseRequest?: boolean;
  /** This utterance is a pure resume request with resumable partial or pending announcements. */
  readonly resumePartial?: boolean;
  /** 本轮命中播报优先级提升请求（唯一目标或歧义澄清）。 */
  readonly promotePriorityActive?: boolean;
  /** 后台是否存在活跃待汇报任务；仅在此为真时进度查询窄白名单生效。 */
  readonly hasActiveReportable?: boolean;
  /**
   * 控制面路由器已确认的进度询问。注入路由器时由它统一仲裁，交给这里时
   * 不再走本地 `isProgressInquiry`；未注入时保持缺省，交给旧判定。
   */
  readonly progressInquiry?: boolean;
  /** 识图可以丢给后台（车道还能开口，或至少还能播汇报） */
  readonly photoHandOff: boolean;
  /** 封段健康，或 `canAnswerText()` 为真。钟点覆盖只认这个，不认「方法在不在」 */
  readonly laneCanAnswer: boolean;
  /** `willServe()`：走封段认领 */
  readonly willServe: boolean;
  /** 没封段时 `answerFromText` 在场。返回 null 由调用方再降级 */
  readonly canTryText: boolean;
  /**
   * 单槽快照里已经有覆盖这个专名的已核实结论（见 `hasVerifiedContextFor`）。
   * 为真时专名守卫放行，让 Omni 直接读上下文回答，不再重复派 dsh。
   */
  readonly entityAlreadyVerified?: boolean;
  /** 本轮存在同 `commitSeq` 的显著 pre-commit partial / final 分歧。 */
  readonly hasAsrDivergence?: boolean;
  /**
   * 同一轮的分歧不是「单候选覆盖单句」：多句合并、多个候选或候选覆盖率过低。
   * 这种分歧不能靠一句确认问清，直接整轮守后台，原话与全部候选一起派发。
   */
  readonly hasMultiSentenceDivergence?: boolean;
  /** 最新一条已播报的后台任务正在等用户补充信息或确认（见 `hasAwaitingBackendReply`）。 */
  readonly awaitingBackendReply?: boolean;
  /** 最新一条已完成但尚在待播队列的后台追问，且本轮用户主动给出了实质补参。 */
  readonly pendingBackendQuestion?: boolean;
}

/** 纯应声/敷衍词表：待播追问期间的这些短句不构成「实质补参」，不能因此再守一轮。 */
const PURE_ACK_PREFIXES = [
  '谢谢你', '感谢你', '不客气', '知道了', '没问题', '辛苦了', '不用了', '没事了', '嗯好的',
  '嗯好', '嗯对', '好的', '好呀', '好啊', '好哒', '好嘞', '行吧', '可以', '是的', '没事',
  '谢谢', '感谢', '明白', '收到', '了解', '嗯', '哦', '喔', '啊', '好', '行', '对',
] as const;

/**
 * 最长前缀词表剥离。词表按长度降序，游标只前进不后退，整体 O(N)。
 * 纯应声可以叠加（「嗯嗯，好的，谢谢你」），剥到空才算纯应声。
 */
export function isPurePendingFollowUpAck(core: string): boolean {
  if (core === '') return false;
  let offset = 0;
  while (offset < core.length) {
    let matched = false;
    for (const word of PURE_ACK_PREFIXES) {
      if (core.startsWith(word, offset)) {
        offset += word.length;
        matched = true;
        break;
      }
    }
    if (!matched) return false;
  }
  return true;
}

/** 个人身份/更正实词：出现任意一个就算用户真的在回答后台追问。 */
const PENDING_FOLLOW_UP_CUES =
  /邮箱|手机|电话|地址|姓名|名字|我叫|我是|改成|改到|换成/u;

/** 订单号、邮编、手机号这类字母/数字编号。 */
const PENDING_FOLLOW_UP_CODE = /[A-Za-z0-9０-９]{2,}/u;

/** 判断用户本轮话语是否属于后台待播追问期间的实质性业务补参（排除纯短应声）。 */
export function isSubstantivePendingFollowUp(text: string): boolean {
  const core = text.replace(/[\s\p{P}\p{S}]+/gu, '');
  if (core === '') return false;
  if (isPurePendingFollowUpAck(core)) return false;
  if (PENDING_FOLLOW_UP_CUES.test(core)) return true;
  if (PENDING_FOLLOW_UP_CODE.test(core)) return true;
  return core.length >= 6;
}

/** 分句标点：多句分歧与候选覆盖率的归一化口径。 */
const ASR_SENTENCE_BREAK = /[。！？!?；;\n]/u;
/** 去掉标点与空白，保留 `+` 这类符号：符号也是用户实际说出的内容。 */
const ASR_NON_CONTENT = /[\s\p{P}]+/gu;

function asrContentLength(text: string): number {
  return [...text.replace(ASR_NON_CONTENT, '')].length;
}

/**
 * 只有「单候选覆盖单句」的同号分歧才值得让 Omni 回头确认。
 *
 * 多句合并、同句多候选、候选只覆盖一部分，都不是一句「是 A 还是 B」能问清的：
 * 真按 `confirm_asr` 走，未覆盖的部分会在确认里整个蒸发。这些情况返回 `false`，
 * 由 {@link decideLiveTurn} 改走守卫轮，把整句原话与全部候选交给后台。
 *
 * 判定顺序与代价无关：候选数、实质句数、候选覆盖率，任一不满足就放后台。
 * 覆盖率按**去标点空白后的码点**比较，刚好六成仍算覆盖（`>= 0.6` 才确认）。
 */
export function shouldConfirmAsrDivergence(
  text: string,
  candidates: readonly AsrCommitCandidate[] | undefined,
): boolean {
  if (candidates === undefined || candidates.length === 0) return false;
  // 一条候选对应一句；多于一条说明这一轮合并了多个提交。
  if (candidates.length > 1) return false;
  // 只数「实质句」：`好！`这种短应声不构成第二个句子。
  const substantiveSentences = text
    .split(ASR_SENTENCE_BREAK)
    .map(asrContentLength)
    .filter((length) => length >= 4);
  if (substantiveSentences.length >= 2) return false;
  const first = candidates[0];
  if (first === undefined) return false;
  const textLength = asrContentLength(text);
  // 空转写没有可确认的内容，也不该让 Omni 回头追问。
  if (textLength === 0) return false;
  const finalLength = asrContentLength(first.finalSentence);
  return finalLength * 10 >= textLength * 6;
}

export function decideLiveTurn(facts: LiveTurnFacts): LiveTurnDecision {
  // 注入控制面路由器后，`progressInquiry` 由路由器统一裁决；只有未注入时
  // （字段缺省）才回落到旧的「有活跃任务 + 本地进度问句」窄白名单。
  const progressInquiry = facts.progressInquiry !== undefined
    ? facts.progressInquiry
    : (facts.hasActiveReportable === true && isProgressInquiry(facts.text));
  if (facts.cancelActive) return 'cancel_bg';
  // 有 >= 2 条活跃可汇报任务、且这句是带指代的选择性取消：只停指定子集，
  // 必须先于暂停/续播与直答判定。0/1 任务与纯全量取消不会置这个事实。
  if (facts.selectiveCancelActive === true) return 'cancel_selective';
  // 暂停只让播报住口，不依赖有没有活跃任务；必须排在图片 / 钟点 / 守卫之前。
  if (facts.pauseRequest === true) return 'pause_hold';
  // 续播同样不依赖当前路由：有可续播条目时先截住 Omni，绝不让它自由编一段“好的”+续文。
  if (facts.resumePartial === true) return 'resume_partial';
  // 优先变更必须排在图片 / 钟点 / 守卫之前：用户是在调整已有任务的播报顺序，
  // 不是新派一件要查证的事。取消 / 选择性取消 / 暂停 / 续播优先级更高。
  if (facts.promotePriorityActive === true) return 'promote_priority';
  // 路由器显式确认的进度查询优先于图片/钟点分支，防止被误覆写。
  if (facts.progressInquiry === true) {
    return facts.willServe || facts.canTryText || facts.laneCanAnswer
      ? 'progress_inquiry'
      : 'fallback_dsh';
  }
  if (facts.hasImage) return facts.photoHandOff ? 'photo_delegate' : 'fallback_dsh';
  if (isClockTimeRequest(facts.text)) {
    return facts.laneCanAnswer ? 'clock_override' : 'fallback_dsh';
  }
  // 活跃进度询问排在动作/补参/实体/ASR 守卫之前：它问的是**已经在跑**的
  // 那件事，必须读真实进度直答，不能因为句子里带动作词再派一遍后台。
  if (progressInquiry) {
    return facts.willServe || facts.canTryText || facts.laneCanAnswer
      ? 'progress_inquiry'
      : 'fallback_dsh';
  }
  const entityGuard = hasEntityQuery(facts.text) && facts.entityAlreadyVerified !== true;
  const guard = isActionRequest(facts.text)
    || isRealtimeFactRequest(facts.text)
    || needsBackendVerification(facts.text)
    || facts.awaitingBackendReply === true
    || facts.pendingBackendQuestion === true
    || entityGuard;
  if (facts.willServe || facts.canTryText) {
    if (guard || facts.hasMultiSentenceDivergence === true) return 'live_with_bg_guard';
    // 只有「原本就直答」的轮次才被 ASR 分歧改道：要动手、要查实时事实的轮次
    // 已经在守卫轮里，不能因为一次听岔把主查询换成 partial。
    return facts.hasAsrDivergence === true ? 'confirm_asr' : 'live_direct';
  }
  return 'fallback_dsh';
}

/**
 * 校验模型抽出的 `remainingRequest` 是否源于用户原话，防止提示词注入凭空捏造后台请求。
 * 容忍口语微调/ASR 修正，但要求归一后的字符与用户原话有实质重叠（至少 2 个不同字符，或极短串完整出现）。
 */
function isGroundedRemainingRequest(utterance: string, remaining: string): boolean {
  const norm = (text: string): string => text.replace(/[\s\p{P}\p{S}]+/gu, '').toLowerCase();
  const u = norm(utterance);
  const r = norm(remaining);
  if (u === '' || r === '') return false;
  if (r.length < 2) return u.includes(r);
  const uChars = new Set([...u]);
  let shared = 0;
  for (const ch of new Set([...r])) {
    if (uChars.has(ch)) shared += 1;
    if (shared >= 2) return true;
  }
  return false;
}

/** 纯控制句之外还带的新请求；空白、非字符串或脱离用户原话的捏造请求一律视为纯控制句。 */
function remainingControlRequest(decision: TaskControlDecision, utterance?: string): string {
  switch (decision.kind) {
    case 'cancel_all':
    case 'cancel_subset':
    case 'promote_priority':
    case 'pause':
    case 'resume': {
      const trimmed = typeof decision.remainingRequest === 'string'
        ? decision.remainingRequest.trim()
        : '';
      if (trimmed === '') return '';
      if (utterance !== undefined && !isGroundedRemainingRequest(utterance, trimmed)) {
        return '';
      }
      return trimmed;
    }
    default:
      return '';
  }
}

/** 显式原因，以及内核包过一层的 `内核中止(barge_in)` 这种字符串。 */
function dropReason(why: string): 'barge_in' | 'delegated' | 'superseded' | null {
  if (why === 'barge_in' || why.endsWith('barge_in)')) return 'barge_in';
  if (why === 'delegated' || why.endsWith('delegated)')) return 'delegated';
  if (why === 'superseded' || why.endsWith('superseded)')) return 'superseded';
  return null;
}

/** 一条结构化前台绑定解析出的账本目标（`existing` 非空表示复用待播公告）。 */
interface StructuredForegroundMatch {
  readonly ref: AttemptRef;
  readonly query: string;
  readonly existing?: PersistedAnnouncement;
}

/** 同一条结构化 item 内多目标的查询去重合并（顺序保留，`；` 连接）。 */
function combineStructuredQueries(queries: readonly string[]): string {
  const seen = new Set<string>();
  const parts: string[] = [];
  for (const raw of queries) {
    const query = raw.trim();
    if (query === '' || seen.has(query)) continue;
    seen.add(query);
    parts.push(query);
  }
  return parts.join('；');
}

/** 按账本快照复查 ref 是否仍背负 Phase A 待播义务（并发认领降级用）。 */
function isStructuredForegroundPending(
  taskById: ReadonlyMap<string, PersistedBackgroundTaskV2>,
  ref: AttemptRef,
  processEpoch: string,
): boolean {
  const task = taskById.get(ref.taskId);
  if (task === undefined) return false;
  const attempt = task.attempts.find((entry) => entry.attemptId === ref.attemptId);
  if (attempt === undefined) return false;
  return isAttemptSpeechPending(task, attempt, processEpoch);
}

/**
 * 委派给 dsh 的主查询。用户原话非空就用原话；转写是空的才回落前台改写。
 * Omni 的 `rewrittenQuery` 会听岔，也会顺着自己刚编的内容跑偏。
 */
function primaryDelegateQuery(rawUserText: string, rewrittenQuery: string | null): string {
  if (rawUserText.trim() !== '') return rawUserText;
  return rewrittenQuery ?? '';
}

/**
 * 前台改写只作低权重参考。空的、或和用户原话（去首尾空白后）相同的，不另附。
 */
function composeDelegateHint(rewrittenQuery: string, rawUserText: string): string | undefined {
  const guess = rewrittenQuery.trim();
  if (guess === '' || guess === rawUserText.trim()) return undefined;
  return [
    '【前台对用户意图的猜测（仅供参考，可能听岔或跑偏；若与用户原话或最近前台对话冲突，例如用户在纠正或质疑编造，一律以用户原话和上文为准）】',
    rewrittenQuery,
  ].join('\n');
}

/**
 * 精转替换了主查询时，把流式初转留在注记末尾，便于 dsh 对照专名与中英混读。
 * 流式结果是空串就不添这一行。
 */
function appendStreamingReference(note: string | undefined, streamingText: string): string | undefined {
  if (streamingText.trim() === '') return note;
  const line = `【流式初转参考】${streamingText}`;
  if (note === undefined || note.trim() === '') return line;
  return `${note}\n${line}`;
}

/**
 * 把同 `commitSeq` 的预提交候选附到 dsh 注记末尾。
 *
 * 只描述**事实**（这一版流式候选 + 这一版定稿），不指挥 dsh 采信哪一版：
 * 主查询始终是定稿，候选仅作对照。没有候选时原样返回，注记不出现空段。
 * 旧的事后听岔复核字面量已废弃，这里绝不使用。
 */
function appendPreCommitCandidates(
  note: string | undefined,
  candidates: readonly AsrCommitCandidate[] | undefined,
): string | undefined {
  if (candidates === undefined || candidates.length === 0) return note;
  const lines = ['【流式预提交候选】'];
  for (const candidate of candidates) {
    lines.push(
      `- commit#${candidate.commitSeq}：预提交「${candidate.preCommitPartial}」 / 定稿「${candidate.finalSentence}」`,
    );
  }
  const block = lines.join('\n');
  if (note === undefined || note.trim() === '') return block;
  return `${note}\n${block}`;
}

/** 一次后台播报的播放结局（`playAudio` 的返回）。 */
interface BackgroundPlaybackResult {
  readonly spokenBytes: number;
  readonly interrupted: boolean;
  readonly transcript: string;
  readonly spokenMs?: number;
  readonly totalMs?: number;
  /** 播放端明确告知这是「显式暂停」，与用户插话/自动打断区分。 */
  readonly explicitPause?: boolean;
}

/**
 * `VOICE_PIPELINE=live` 的唯一前台。
 *
 * 热路径是 {@link LiveOrchestrator.toEngine}。`reply()` 留给保活和无音频调用方，
 * 语音轮次不走它。
 */
export class LiveOrchestrator implements AgentProvider {
  private readonly inner: AgentProvider;
  private readonly memory: ((text: string) => string) | undefined;
  private readonly now: () => number;
  private readonly log: (line: string) => void;
  /** 结构化审计出口（`events.jsonl`）；不可用或抛错都不得影响热路径。 */
  private readonly audit: ((name: string, data: Record<string, unknown>) => void) | undefined;
  private readonly backendDirective: string;
  private readonly refineAsr: AsrRefiner | null;
  private readonly onAsrRefined: ((refinedText: string, previousText: string) => void) | undefined;
  /** 已确认热词。派发时刻与已核实实体一起冻结成 `asrContext`。 */
  private readonly refineHotwords: string;
  /** S1 统一任务控制面路由器；未注入时保持本地同步回退。 */
  private readonly taskControlRouter: TaskControlRouter | null;
  /**
   * `prefetch()` 留下的在途控制面投机。`respond()` 若命中同一
   * `(text, snapshot.version)` 直接复用，不重复发请求。
   */
  private pendingControlSpeculation: {
    readonly text: string;
    readonly version: string;
    readonly controller: AbortController;
    readonly promise: Promise<TaskControlDecision>;
  } | null = null;
  /** 每次恢复播种都必须让控制面版本前进，避免沿用播种前的投机结论。 */
  private taskControlSeedRevision = 0;
  private readonly bus: BackgroundTaskBus;
  /** ADR-0006 账本（Schema v2）。永不为 `null`，未注入时用进程内实现。 */
  private readonly ledger: BackgroundTaskLedgerV2;
  /** 统一播报投递域；Live 的所有播报结算唯一真相源。 */
  private readonly announcementOutbox: AnnouncementOutbox;
  /** 本轮前台播放与 Outbox 公告的临时绑定；结算或释放即清空。 */
  private readonly deliveryBinder = new PlaybackDeliveryBinder();
  /** 无 ID/任务 ID/来源引用的汇报：按条目对象记住已创建的 Outbox 条目。 */
  private readonly unkeyedAnnouncements = new WeakMap<object, string>();
  /** 取消造成 0 字节且没有 Outbox 条目时，只允许无账补排一次。 */
  private readonly unbackedCancelRetries = new WeakMap<object, number>();
  /**
   * 续播提示词专用的「已听到」整句回退结果：键为 `announceId + 打断时记账的估算前缀`，
   * 值为对完整转写切句、再按短句多退一句后的整句前缀（可为空串）。纯内存、只在拼续播
   * 提示词时读取；Outbox / 账本里的 `spokenText` 与前台认领判定一律仍用估算前缀本身。
   * 重启后丢失则退回估算前缀（旧行为）。
   */
  private readonly resumeHeardByPrefix = new Map<string, string>();
  /** 显式重试入口的状态机；账本必填，所以始终存在。 */
  private readonly retrier: BackgroundTaskRetrier;
  /** R4.3：账本已提交事件的退订句柄；`dispose()` 必须调用。 */
  private readonly unsubscribeLedger: () => void;
  private state: LiveSessionState = initialLiveSessionState();

  /**
   * 外部 `taskReporter` / `announcer` 回调失败后的待补投表。
   *
   * 这类回调不由 reducer 产生，仍可能同步抛错：首次失败留在这里，下一次外部
   * 意图补投一次，成功后删除；换车道时整本清掉，旧连接的失败值不会泄进新车道。
   */
  private readonly pendingReports = new Map<string, BackgroundTaskReport>();

  /** 当前是否真有一段后台播报占着车道（`playAudio` 在途）。 */
  private backgroundSpeechActive = false;
  /** 当前正在播放/结算中的后台公告 ID；在途期间绝不被前台代播抢先核销。 */
  private activeBackgroundAnnounceId: string | null = null;
  /**
   * 在途后台播报被显式暂停：下一次结算必须写 `explicitPause`，直落
   * `partially_delivered` 而不是回到 800ms 自动重试环。
   */
  private explicitPauseInFlight = false;
  /**
   * 在途播报尚未 settle 时收到的续播意图：暂停/追问先收尾，待
   * `speakBackgroundReport` 落盘成 `partially_delivered` 后立即接手迁回 `pending`。
   * 显式续播优先级高于追问后的 `auto`。
   */
  private pendingResumeAfterSettle: {
    readonly mode: 'explicit' | 'auto';
    readonly reason: string;
  } | null = null;
  /**
   * 最近一次由普通打断（例如暂停句的 ASR `partial` 抢跑）早退回 `pending` 的
   * 在途播报快照；若同一句的 `sentence`/`utterance` 随后确认是显式暂停，
   * `pauseBackgroundSpeech()` 据此补写 `explicitPause: true`。
   */
  private lastCancelledInFlight: {
    readonly announceId: string;
    readonly atMs: number;
    readonly progress: DeliveryInterruptProgress;
    readonly spokenText: string;
    readonly remainingText: string;
    readonly item: SpokenItem;
  } | null = null;

  private audioLane: LiveAudioLane | null = null;
  private taskReporter: ((report: BackgroundTaskReport) => void) | null = null;
  private announcer: AgentAnnouncer | null = null;
  /** 纯内存播报优先级门控控制器；只由 VoiceConnection / DialogRuntime 注入。 */
  private priorityController: AnnouncePriorityController | null = null;
  /** 取消 / Outbox 作废边界内暂存优先门控释放，避免在待播条目作废前抢先触发 flush。 */
  private deferPriorityReleaseDepth = 0;
  private deferredPriorityReleaseAll = false;
  private readonly deferredPriorityReleaseIds = new Set<string>();
  /** 同步兜底那一次 `inner.reply` 还在等。插话只取消这一次，不取消后台总线。 */
  private foregroundActive = false;
  /** 正在等的那一次兜底的票据。对不上的 `cancelTurn` 直接丢掉。 */
  private activeForegroundTicket: TurnTicket | null = null;
  /**
   * 总线上正在本进程 `execute` 的那条任务（S6-3）。
   * 定向取消 `running_local` 前先核对它，绝不误杀已经换到下一条的兄弟。
   */
  private activeLocalTaskId: string | null = null;
  /** 会话级中止源：`dispose()` 时与每轮/执行的 signal 合并，唤醒所有挂起的等待。 */
  private readonly disposeController = new AbortController();

  constructor(options: LiveOrchestratorOptions) {
    this.inner = options.inner;
    void options.tts;
    this.memory = options.memory;
    this.now = options.now ?? (() => Date.now());
    this.log = options.log ?? (() => {});
    this.audit = options.audit;
    this.backendDirective = options.backendDirective ?? LIVE_BACKEND_TASK_DIRECTIVE;
    this.refineAsr = options.refineAsr ?? null;
    this.onAsrRefined = options.onAsrRefined;
    this.refineHotwords = (options.refineHotwords ?? '').trim();
    this.taskControlRouter = options.taskControlRouter ?? null;
    this.ledger = options.ledger ?? new InMemoryBackgroundTaskLedgerV2({ now: this.now });
    // 严禁 Outbox 脑裂：外部注入的投递域必须就是账本里的那一份。
    if (options.outbox !== undefined && options.outbox !== this.ledger.outbox) {
      throw new Error('LiveOrchestrator outbox must match ledger.outbox');
    }
    this.announcementOutbox = this.ledger.outbox;
    this.bus = new BackgroundTaskBus({
      now: this.now,
      // S5-1：未显式传入时保持总线自己的缺省 —— 不设硬超时、系统时钟。
      ...(options.asyncTimeoutMs === undefined ? {} : { asyncTimeoutMs: options.asyncTimeoutMs }),
      ...(options.clock === undefined ? {} : { clock: options.clock }),
      log: this.log,
      outbox: this.announcementOutbox,
      ledger: this.ledger,
      runner: {
        execute: async (req) => {
          // R3.3 / S15.3：后台执行只跟随总线给的中止信号，不并 `dispose()`。
          // 已接受的后台任务在精转与 `inner.reply` 期间不该被前台释放误杀。
          const execSignal = req.signal;
          let query = req.query;
          let note = req.note;
          // 精转跑在总线工人里：不占前台 Omni 的应声，dsh 拿到的却是整句高精度转写。
          // 上下文只读派发时刻冻结的那一份，绝不在工人里重读最近前台对话。
          if (!req.silent) {
            const refined = await this.refineForBackend(
              req.query,
              req.utterancePcm,
              req.note,
              req.asrContext,
              execSignal,
            );
            if (execSignal.aborted) {
              return { text: '', speech: '' };
            }
            query = refined.query;
            note = refined.note;
          }
          if (execSignal.aborted) {
            return { text: '', speech: '' };
          }
          // S5：钟点注记取**执行时刻**（精转之后），排队任务不会拿到派发时的旧时间。
          if (isClockTimeRequest(query) || isClockTimeRequest(req.query)) {
            note = appendHostClockNote(note, formatHostClockNote(this.now()));
          }
          // S6-3：仅在真正进入 `inner.reply` 期间登记 `activeLocalTaskId`，精转等待
          // 阶段不得抢占宿主主轮取消权，防止误杀不相关的前台对话。
          this.activeLocalTaskId = req.taskId;
          let reply: AgentReplyView;
          try {
            reply = await this.inner.reply(query, req.image, note);
          } catch (err) {
            // 中止轮里 agent 可能已观测到宿主异步目标，但正文清洗为空而抛错；
            // 错误对象上带着只读目标证据时同样要定向收尾，不能留下孤儿任务。
            if (execSignal.aborted) {
              if (err !== null && typeof err === 'object') {
                this.reapAbortedHandoff(err as AgentReplyView);
              }
              throw err;
            }
            // 派发轮的信封正文畸形，但宿主已明确观测到合法异步目标：正文必须丢弃，
            // 目标必须原样移交，不能把已创建的子代理/作业连同错误一起丢掉。
            if (err instanceof Error && err.message === '任务结果信封不合法') {
              const observed = err as unknown as AgentReplyView;
              if (!hasObservedAsyncDispatches(observed)) throw err;
              this.writeLog('  后台    派发轮返回畸形信封，丢弃文本并保留宿主异步移交');
              const dshSessionId = this.inner.sessionId;
              const resolvedTargetId = (observed.asyncTargetId ?? '').trim()
                || (observed.asyncChildId ?? '').trim();
              return {
                text: '',
                speech: '',
                asyncDispatched: true,
                ...(observed.asyncDispatches === undefined || observed.asyncDispatches.length === 0
                  ? {}
                  : { asyncDispatches: observed.asyncDispatches }),
                ...(resolvedTargetId === ''
                  ? {}
                  : { asyncTargetId: resolvedTargetId }),
                ...(observed.asyncChildId === undefined || observed.asyncChildId === ''
                  ? {}
                  : { asyncChildId: observed.asyncChildId }),
                ...(observed.asyncParentSessionId === undefined
                  || observed.asyncParentSessionId === ''
                  ? {}
                  : { asyncParentSessionId: observed.asyncParentSessionId }),
                ...(typeof dshSessionId !== 'string' || dshSessionId === ''
                  ? {}
                  : { asyncDshSessionId: dshSessionId }),
                ...(observed.asyncKind === undefined ? {} : { asyncKind: observed.asyncKind }),
              };
            }
            throw err;
          } finally {
            if (this.activeLocalTaskId === req.taskId) this.activeLocalTaskId = null;
          }
          // 若主轮在 `inner.reply` 在途期间被取消，但宿主仍刚拉起了一个异步子代理/作业，
          // 必须立刻按精准目标收尾，避免产生无人认领的孤儿后台任务。
          if (execSignal.aborted && hasObservedAsyncDispatches(reply)) {
            this.reapAbortedHandoff(reply);
            return { text: '', speech: '' };
          }
          // S15.6：可续作 handoff 需要本轮 dsh 主会话 id。宿主证据取 provider
          // 当前 sessionId（reply 返回时已切到本轮会话）；缺省就不伪造。
          const dshSessionId = this.inner.sessionId;
          const asyncTargetObserved = hasObservedAsyncDispatches(reply);
          return {
            text: reply.text,
            speech: reply.speech,
            emotion: reply.emotion,
            ...(asyncTargetObserved ? { asyncDispatched: true } : {}),
            ...(reply.asyncDispatches === undefined || reply.asyncDispatches.length === 0
              ? {}
              : { asyncDispatches: reply.asyncDispatches }),
            ...(reply.asyncTargetId !== undefined && reply.asyncTargetId !== ''
              ? { asyncTargetId: reply.asyncTargetId }
              : {}),
            ...(reply.asyncChildId === undefined || reply.asyncChildId === ''
              ? {}
              : { asyncChildId: reply.asyncChildId }),
            ...(reply.asyncParentSessionId === undefined || reply.asyncParentSessionId === ''
              ? {}
              : { asyncParentSessionId: reply.asyncParentSessionId }),
            ...(typeof dshSessionId !== 'string' || dshSessionId === ''
              ? {}
              : { asyncDshSessionId: dshSessionId }),
            ...(reply.asyncKind === undefined ? {} : { asyncKind: reply.asyncKind }),
          };
        },
        cancelRunning: (reason?: string, target?: BackgroundCancelTarget) => {
          if (target === undefined) {
            // 来自 `cancelAll` 的无参全量取消：保持既有语义一字不动。
            this.inner.cancelTurn?.();
            return;
          }
          if (target.phase === 'running_local') {
            // 只认当前真正在跑的那一条；对不上就什么都不做，绝不杀错任务。
            if (this.activeLocalTaskId !== target.taskId) return;
            if (typeof this.inner.cancelTargets === 'function') {
              this.inner.cancelTargets({ cancelMain: true, childIds: [], jobIds: [] });
              return;
            }
            // 没有定向能力时，只有确认没有别的已移交兄弟才允许退回无参取消。
            if (!this.bus.hasHandedOffWork()) {
              this.inner.cancelTurn?.();
              return;
            }
            throw new Error('host does not support targeted cancelTargets');
          }
          // handed_off / unknown：必须定向只停这一条，绝不退回无参 `cancelTurn()`
          // 误杀所有兄弟任务。宿主不支持就抛错，让总线把这次取消如实拒绝。
          if (typeof this.inner.cancelTargets !== 'function') {
            throw new Error('host does not support targeted cancelTargets');
          }
          // 若账本 binding 记录了归属 dshSessionId 且当前宿主会话明确不同，
          // 拒绝跨会话发送定向取消，避免误伤新会话的同名目标。
          const currentSession = typeof this.inner.sessionId === 'string'
            ? this.inner.sessionId.trim()
            : '';
          if (currentSession !== '') {
            const boundSession = this.boundSessionIdFor(target.taskId, target.attemptId);
            if (boundSession !== undefined && boundSession !== currentSession) {
              throw new Error('handoff session mismatch');
            }
          }
          const explicitChildId = target.asyncChildId?.trim() ?? '';
          const targetId = target.asyncTargetId?.trim() ?? '';
          let childId = explicitChildId;
          let jobId = '';
          if (childId === '' && target.asyncKind === 'job') {
            jobId = targetId;
          } else if (childId === '' && target.asyncKind === 'continuable_subagent') {
            childId = targetId;
          }
          if (childId === '' && jobId === '') {
            throw new Error('missing verified handoff target kind or id');
          }
          // 只带对应非空的那个数组键：空数组键会让宿主把兄弟也扫进去。
          this.inner.cancelTargets(
            childId !== ''
              ? { cancelMain: false, childIds: [childId] }
              : { cancelMain: false, jobIds: [jobId] },
          );
        },
      },
      onLifecycle: (ev) => {
        this.onBusLifecycle(ev);
      },
      onProgress: (ev) => {
        if (this.state.disposed) return;
        this.apply({
          type: 'task.progress_updated',
          taskId: ev.taskId,
          ...(ev.attemptId === undefined ? {} : { attemptId: ev.attemptId }),
          stage: ev.stage,
        });
      },
      onReport: (report) => {
        // S16.3 / TB-H1.1：原生 settled 已把投影收成 completed/failed（无正文），
        // 随后到达的自发轮正文经 reducer 推进投递（awaiting_speech → pending），
        // 由 `deliver_report` 发一次；执行终态与 executed 不改写。
        if (this.isTerminalProjectionAwaitingSpeech(report)) {
          this.apply({
            type: 'task.speech_ready',
            report,
            ...(report.turnNo !== undefined ? { turnNo: report.turnNo } : {}),
            ...(report.canonicalUser !== undefined ? { canonicalUser: report.canonicalUser } : {}),
          });
          return;
        }
        // 总线内任务的终态已经由 onLifecycle 写过；这里再来一次 `task.completed`
        // 会被状态机当成重复事件丢掉，不会第二次 deliverReport。
        // dsh 自己的外部公告只走这条，没有生命周期事件。
        this.apply({
          type: 'task.completed',
          report,
          ...(report.turnNo !== undefined ? { turnNo: report.turnNo } : {}),
          ...(report.canonicalUser !== undefined ? { canonicalUser: report.canonicalUser } : {}),
          silent: false,
        });
      },
    });
    this.retrier = new BackgroundTaskRetrier({
      ledger: this.ledger,
      inner: options.inner,
      log: this.log,
      isDisposed: () => this.state.disposed,
      dispatch: (input) => this.dispatchRetry(input),
      onContinuationAccepted: (input) => this.bus.adoptContinuationHandoff(input),
    });
    // R4.3：只订阅已提交事件。续作重试与宿主原生取消的投影都由账本事件驱动，
    // 不再依赖 retrier 回调或编排器里的本地取消副本。
    this.unsubscribeLedger = this.ledger.subscribe((events) => {
      this.onLedgerEvents(events);
    });
    // S16.2：宿主原生 settled 到达时立即落执行账（enqueue: false），
    // 自发轮正文随后由 announce 回调走 Phase B 入 Outbox。必须等 `this.bus`
    // 构造完成后再注册，避免回调早到碰到未初始化字段。
    this.inner.setNativeSettledHandler?.((event) => {
      this.bus.settleNativeExecution(event);
    });
    // S3b：宿主原生取消/中止即时闭环账本与本地任务相位（含续作分支），不等待冷启动恢复。
    this.inner.setNativeCancelledHandler?.((event) => {
      if (this.state.disposed) return;
      this.bus.cancelNativeExecution(event);
    });
    // S2：活跃子代理的阶段词只在内存里走一条路 —— 总线按 target 唯一匹配任务后
    // 发 `onProgress`，再由 reducer 按变化去重、刷新 Omni 单槽。绝不结算。
    this.inner.setNativeProgressHandler?.((event) => {
      if (this.state.disposed) return;
      this.bus.reportNativeProgress(event);
    });
    // dsh 自己的后台作业不另开嗓子：收进同一条总线，再由空窗交给 omni。
    this.inner.setAnnouncer?.((speech, emotion, meta) => {
      // dispose() 会摘掉宿主出口，但已经排到这里的迟到回调仍会进来：
      // 已释放的总线本身就是吸收态，这里再挡一道，不写队列也不回报。
      if (this.state.disposed) return;
      // meta 必须整份穿透：taskId/attemptId/childId 是严格回调归属的唯一凭据，
      // 只留 targetId 会让恢复后的回调全部退化成「无身份，仅审计」。
      this.bus.ingestExternalAnnouncement(speech, emotion, undefined, meta?.targetId, meta);
    });
  }

  /**
   * ADR-0005 §7 第 6 步：把账本各任务的**当前 attempt** 与 Outbox 投递态
   * 投影进 Live 数据面。
   *
   * 只读账本/Outbox、只产生 `task.seeded` 与部分投递注记，不派单、不续作、
   * 不写账。投递是否仍待播以 `outbox.listAll()` 为准；Outbox 中仍 `pending`
   * 的条目交给重连补播队列，投影不得提前收成 `dropped`。
   */
  seedRecoveredTasks(): number {
    if (this.state.disposed) return 0;
    this.taskControlSeedRevision += 1;
    const ledger = this.ledger;
    let announcements: readonly PersistedAnnouncement[] = [];
    try {
      announcements = this.announcementOutbox.listAll();
    } catch (error) {
      this.writeLog(`  恢复    读取 Outbox 失败：${describeError(error)}`);
    }
    let seeded = 0;
    for (const task of ledger.list()) {
      const attempt = task.attempts.find((entry) => entry.attemptId === task.activeAttemptId);
      if (attempt === undefined) continue;
      const ref = readAttemptRef({ taskId: task.taskId, attemptId: attempt.attemptId });
      if (ref === null) continue;
      const matching = announcements.filter((announcement) =>
        announcement.sourceRefs.some((source) => sameAttemptRef(source, ref)));
      const result = attempt.result;
      this.apply({
        type: 'task.seeded',
        taskId: task.taskId,
        attemptId: attempt.attemptId,
        source: task.source,
        query: result?.query?.trim() || attempt.binding?.refinedQuery?.trim() || task.query,
        state: attempt.state,
        executed: attempt.state === 'completed',
        delivered: recoveredDeliveryState(task.silent, attempt, matching),
        recovered: true,
        startedAt: task.createdAtMs,
        ...(result?.canonicalUser === undefined ? {} : { canonicalUser: result.canonicalUser }),
        ...(result?.summary === undefined ? {} : { summary: result.summary }),
        ...(result?.verbatim === undefined ? {} : { verbatim: result.verbatim }),
        ...(result?.needsConfirm === undefined ? {} : { needsConfirm: result.needsConfirm }),
        ...(result?.emotion === undefined ? {} : { emotion: result.emotion }),
      });
      seeded += 1;
    }
    this.syncPartialNotes();
    return seeded;
  }

  get name(): string {
    return this.inner.name;
  }

  /** 与本编排器账本共享的统一播报 Outbox。 */
  get outbox(): AnnouncementOutbox {
    return this.announcementOutbox;
  }

  get sessionId(): string | null {
    return this.inner.sessionId ?? null;
  }

  /**
   * 显式重试入口（ADR-0005 §8「重试」、S18）。账本必填，所以总是可用。
   * 恢复/超时/断线等自动路径绝不调用这个方法。
   */
  get retryBackgroundTask():
  (taskId: string, reason?: string) => Promise<BackgroundRetryOutcome> {
    return (taskId: string, reason?: string) => this.retrier.retry(taskId, reason);
  }

  /** 新执行分支：把已 start 的 attempt 接进总线，由同一条工人执行器派给 dsh。 */
  private async dispatchRetry(input: BackgroundRetryDispatchInput): Promise<BackgroundRetryOutcome> {
    if (this.state.disposed) {
      return {
        outcome: 'unknown',
        taskId: input.taskId,
        attemptId: input.attemptId,
        reason: '已释放，未派发',
      };
    }
    const handle = this.bus.dispatchLedgerRetry(
      { taskId: input.taskId, attemptId: input.attemptId },
      { query: input.query, source: input.source, silent: input.silent },
    );
    if (this.isRejectedHandle(handle)) {
      return {
        outcome: 'unknown',
        taskId: input.taskId,
        attemptId: input.attemptId,
        reason: '总线未接受重试派发',
      };
    }
    return { outcome: 'dispatched', taskId: input.taskId, attemptId: input.attemptId };
  }

  /**
   * 文本入口（保活、无音频调用）。出声的轮次走 {@link toEngine}，不走这里。
   *
   * 「别查了」两条入口共用一个取消：语音轮在 `respond` 里说确认，这里只停任务。
   */
  async reply(
    userText: string,
    image?: AgentImage,
    note?: string,
    turn?: TurnContext,
  ): Promise<AgentReplyView> {
    // 宠物环自己铸的票是 `{ no: < 0, gen: 0 }`，正常对话永远铸不出这个坐标。
    // 它不是用户前台轮：必须在取消词判定与后台总线之前**原样**交给 inner，
    // 否则宠物提示词会被吞成「好，不查了」，或者被当成用户取消去停后台任务。
    if (turn?.ticket !== undefined && turn.ticket.no < 0) {
      return this.inner.reply(userText, image, note, turn);
    }
    const router = this.taskControlRouter;
    if (router !== null) {
      if (this.state.disposed) return { text: '', speech: '', path: 'omni' };
      const trimmed = userText.trim();
      const before = this.buildTaskControlSnapshotWithTokens();
      if (trimmed !== '' && this.hasTaskControlContext(before.snapshot)) {
        let rawDecision: TaskControlDecision;
        try {
          rawDecision = await router.resolve({
            utterance: trimmed,
            snapshot: before.snapshot,
            signal: this.disposeController.signal,
          });
        } catch {
          rawDecision = { kind: 'none' };
        }
        if (this.state.disposed) return { text: '', speech: '', path: 'omni' };
        const after = this.buildTaskControlSnapshotWithTokens();
        const validated = this.validateControlDecision(rawDecision, after.snapshot, {
          preTokens: before.attemptTokens,
          freshTokens: after.attemptTokens,
        });
        if (validated.kind !== 'none') {
          const remaining = remainingControlRequest(validated, trimmed);
          if (remaining !== '') {
            this.applyControlSideEffects(validated, after.snapshot, after.pendingAttemptIds);
            if (this.state.disposed) return { text: '', speech: '', path: 'omni' };
            return this.inner.reply(remaining, image, note, turn);
          }
          if (validated.kind === 'cancel_all') {
            const report = this.cancelReportable();
            const replyText = report.hasRejected
              ? this.formatTextCancelReply(report.outcomes)
              : CANCEL_LINE;
            return { text: replyText, speech: replyText, path: 'omni' };
          }
          if (validated.kind === 'cancel_subset') {
            const outcomes = this.cancelControlSubset(
              validated.taskIds,
              after.snapshot,
              after.pendingAttemptIds,
            );
            const replyText = outcomes.every((item) => item.status === 'cancelled')
              ? CANCEL_LINE
              : this.formatTextCancelReply(outcomes);
            return { text: replyText, speech: replyText, path: 'omni' };
          }
          if (validated.kind === 'status_inquiry') {
            const summary = this.formatTextProgressReply();
            return { text: summary, speech: summary, path: 'omni' };
          }
          if (validated.kind === 'ambiguous') {
            const prompt = this.formatTextAmbiguousReply(validated.action, validated.candidates);
            return { text: prompt, speech: prompt, path: 'omni' };
          }
          if (
            validated.kind === 'promote_priority'
            || validated.kind === 'pause'
            || validated.kind === 'resume'
          ) {
            this.applyControlSideEffects(validated, after.snapshot, after.pendingAttemptIds);
            return { text: '', speech: '', path: 'omni' };
          }
        }
      }
      if (this.state.disposed) return { text: '', speech: '', path: 'omni' };
      return this.inner.reply(userText, image, note, turn);
    }
    if (isCancelRequest(userText) && (
      this.bus.hasActiveReportable()
      || this.hasPendingAnnouncements()
      || this.hasPartialAnnouncements()
      || this.listPhaseAPendingTasks().length > 0
    )) {
      this.cancelReportable();
      return { text: CANCEL_LINE, speech: CANCEL_LINE, path: 'omni' };
    }
    return this.inner.reply(userText, image, note, turn);
  }

  /**
   * 按连接挂车道。`expected` 是调用方以为还挂着的那条：对不上就什么都不做，
   * 旧连接迟到的 `onClose` 不能把新连接的车道摘掉。
   *
   * 换上另一条非空车道时只重置总线会话代际；投递结算仍以共享 Outbox 为准，
   * 不靠连接级缓存重新猜哪条已经播过。
   */
  attachAudioLane(lane: FastLaneAudioLane | null, expected?: FastLaneAudioLane | null): void {
    if (this.state.disposed) return;
    if (expected !== undefined && this.audioLane !== expected) return;
    const next = lane as LiveAudioLane | null;
    const changed = next !== this.audioLane;
    const replaced = next !== null && changed;
    this.audioLane = next;
    // 连接摘除或切换后，旧连接上的 `{no, gen}` 票据绑定全部失效：
    // 新连接的首轮会从 `{no: 1, gen: 0}` 重新计数，绝不能误结旧连接的公告。
    if (changed) {
      this.deliveryBinder.clearAll();
    }
    if (!replaced) return;
    this.bus.resetSession();
    const prevEpoch = this.state.epoch;
    const prevSnapshot = this.state.lastSnapshot;
    // 旧连接上的汇报失败值只能留在旧代际，不能借补投泄进新车道。
    this.pendingReports.clear();
    this.lastCancelledInFlight = null;
    this.activeBackgroundAnnounceId = null;
    this.pendingResumeAfterSettle = null;
    // 换车道不是丢弃：`lane.replaced` 不再改动任何 `pending` 投递。
    this.apply({ type: 'lane.replaced' });
    // `lane.replaced` 自己产生的快照变更已经走了 `sendSnapshot`；只有它没变
    // （例如两边都空），但此前已经有过连接代际或本地已有投递时，才把当前
    // desired 一次性对齐给新连接。绝不重复发两次空快照，也绝不泄漏旧代际值。
    const snapshotChanged = this.state.lastSnapshot !== prevSnapshot;
    if (!snapshotChanged && (prevEpoch >= 1 || this.state.lastSnapshot !== '')) {
      this.syncDesiredSnapshot();
    }
  }

  /** 纯健康事实，不做路由。宿主用来决定要不要预开一条用不上的合成。 */
  willServeAudio(_text: string): boolean {
    return this.audioLane?.willServe() === true;
  }

  setAnnouncer(cb: AgentAnnouncer | null): void {
    this.announcer = cb;
  }

  setTaskReporter(cb: ((report: BackgroundTaskReport) => void) | null): void {
    this.taskReporter = cb;
  }

  /** 绑定纯内存播报优先级门控控制器（由 VoiceConnection / DialogRuntime 注入）。 */
  setAnnouncePriorityController(ctrl: AnnouncePriorityController | null): void {
    this.priorityController = ctrl;
  }

  /** 纯内存提升指定后台任务的播报优先级。 */
  promoteBackgroundTask(taskId: string, ttlMs?: number): boolean {
    if (this.state.disposed) return false;
    const controller = this.priorityController;
    if (controller === null) return false;
    const id = taskId.trim();
    if (id === '') return false;
    try {
      return controller.promote(id, ttlMs);
    } catch (error) {
      this.writeLog(`  直播    提升播报优先级失败 ${id}（${describeError(error)}）`);
      return false;
    }
  }

  /** 释放指定（或全部）后台任务的播报优先级门控。 */
  releaseBackgroundTaskPriority(taskId?: string): void {
    const id = taskId === undefined ? undefined : taskId.trim();
    if (this.deferPriorityReleaseDepth > 0) {
      if (id === undefined || id === '') {
        this.deferredPriorityReleaseAll = true;
      } else {
        this.deferredPriorityReleaseIds.add(id);
      }
      return;
    }
    const controller = this.priorityController;
    if (controller === null) return;
    try {
      controller.release(id);
    } catch (error) {
      this.writeLog(`  直播    释放播报优先级失败（${describeError(error)}）`);
    }
  }

  /**
   * 延后取消边界内的优先门控释放：直到总线取消、Outbox 作废与投影同步全部完成，
   * 才统一通知调度器放行，防止调度器在 Outbox 尚未 dismiss 前就把待取消项抢播出去。
   */
  private withDeferredPriorityRelease<T>(fn: () => T): T {
    this.deferPriorityReleaseDepth += 1;
    try {
      return fn();
    } finally {
      this.deferPriorityReleaseDepth -= 1;
      if (this.deferPriorityReleaseDepth === 0) {
        const releaseAll = this.deferredPriorityReleaseAll;
        const ids = [...this.deferredPriorityReleaseIds];
        this.deferredPriorityReleaseAll = false;
        this.deferredPriorityReleaseIds.clear();
        if (releaseAll) {
          this.releaseBackgroundTaskPriority();
        } else {
          for (const id of ids) {
            this.releaseBackgroundTaskPriority(id);
          }
        }
      }
    }
  }

  /** 判断某事件对应的 attemptId 是否仍是该任务的当前活跃 attempt（过滤重试前的旧 attempt）。 */
  private isCurrentAttemptForTask(taskId: string, attemptId?: string): boolean {
    if (attemptId === undefined || attemptId === '') return true;
    try {
      const persisted = this.ledger.get(taskId);
      if (persisted !== undefined && persisted.activeAttemptId !== attemptId) {
        return false;
      }
    } catch {
      // 账本不可读时保守放行
    }
    return true;
  }

  /** 显式「别查了」。插话不走这里。 */
  cancelBackgroundTasks(): boolean {
    return this.cancelReportable().handled;
  }

  /**
   * 宿主在 ASR 定稿时触发的控制面投机入口（S1-5）。
   * 固定返回 `false`，绝不触发外部 TTS 预热；只在有控制上下文时异步预判
   * 一次任务控制意图，并按 `(text, snapshot.version)` 缓存。
   */
  prefetch(text: string): boolean {
    const router = this.taskControlRouter;
    if (this.state.disposed || router === null) return false;
    const trimmed = text.trim();
    if (trimmed === '') {
      this.abortControlSpeculation();
      return false;
    }
    const snapshot = this.buildTaskControlSnapshot();
    if (!this.hasTaskControlContext(snapshot)) {
      this.abortControlSpeculation();
      return false;
    }
    const pending = this.pendingControlSpeculation;
    if (
      pending !== null
      && !pending.controller.signal.aborted
      && pending.text === trimmed
      && pending.version === snapshot.version
    ) {
      return false;
    }
    this.abortControlSpeculation();
    const controller = new AbortController();
    let promise: Promise<TaskControlDecision>;
    try {
      // 必须同步触发 `resolve`：调用方（含单测）要立刻观测到调用与 signal。
      promise = Promise.resolve(router.resolve({
        utterance: trimmed,
        snapshot,
        signal: controller.signal,
      })).catch((): TaskControlDecision => ({ kind: 'none' }));
    } catch {
      promise = Promise.resolve({ kind: 'none' });
    }
    this.pendingControlSpeculation = {
      text: trimmed,
      version: snapshot.version,
      controller,
      promise,
    };
    return false;
  }

  /** 中止并清掉在途控制面投机；`promise` 自带 catch，绝不产生未捕获拒绝。 */
  private abortControlSpeculation(): void {
    const pending = this.pendingControlSpeculation;
    if (pending === null) return;
    this.pendingControlSpeculation = null;
    try {
      pending.controller.abort('speculation_superseded');
    } catch {
      // 已中止或宿主 AbortController 实现异常都不影响主路径。
    }
  }

  /** 按 `taskId` 选择性取消单条后台任务，并清理该条独占的未播/部分播报公告。 */
  cancelBackgroundTask(taskId: string, reason = 'user_cancel'): CancelTaskResult {
    if (this.state.disposed) {
      return { taskId, status: 'rejected', reason: 'disposed' };
    }
    return this.withDeferredPriorityRelease(() => {
      const canonicalTaskId = taskId.trim();
      const result = this.bus.cancelTask(taskId, reason);
      // 已取消或此前已取消但 Outbox 清理曾失败时，均允许重试清理该条独占公告。
      if (result.status !== 'cancelled' && result.status !== 'already_cancelled') return result;
      if (canonicalTaskId === '') return result;
      this.dismissExclusivePendingAnnouncements(canonicalTaskId, reason);
      return result;
    });
  }

  /**
   * 作废只属于 `canonicalTaskId` 的未播/部分播报公告：共享合批（N:1）与兄弟任务
   * 的公告一律不动，避免把别人的播报一起吞掉。提供 `expectedAttemptId` 时进一步限定
   * 同一尝试，绝不误删跨重试产生的新尝试公告。返回实际作废条数。
   */
  private dismissExclusivePendingAnnouncements(
    canonicalTaskId: string,
    reason: string,
    expectedAttemptId?: string,
  ): number {
    const taskId = canonicalTaskId.trim();
    if (taskId === '') return 0;
    const expectedAttempt = expectedAttemptId?.trim() ?? '';
    let announcements: readonly PersistedAnnouncement[] = [];
    try {
      announcements = this.announcementOutbox.listAll();
    } catch (error) {
      this.writeLog(`  播报    列举 Outbox 失败（${describeError(error)}）`);
    }
    let dismissed = 0;
    for (const announcement of announcements) {
      if (announcement.status !== 'pending' && announcement.status !== 'partially_delivered') {
        continue;
      }
      if (
        announcement.sourceRefs.length === 0
        || !announcement.sourceRefs.every((ref) =>
          ref.taskId === taskId && (expectedAttempt === '' || ref.attemptId === expectedAttempt))
      ) {
        continue;
      }
      try {
        const updated = this.announcementOutbox.recordAttempt(announcement.announceId, {
          kind: 'dismissed',
          reason,
        });
        if (updated.status === 'dismissed') dismissed += 1;
        const query = queryOfAnnouncement(updated);
        this.projectAnnouncementSettlement(
          {
            announceId: updated.announceId,
            sourceRefs: updated.sourceRefs,
            ...(query === undefined ? {} : { query }),
          },
          updated,
          'dropped',
        );
      } catch (error) {
        this.writeLog(
          `  播报    取消专属公告失败 ${announcement.announceId}（${describeError(error)}）`,
        );
      }
    }
    if (this.lastCancelledInFlight !== null) {
      const inFlight = this.lastCancelledInFlight;
      const refs = inFlight.item.sourceRefs ?? [];
      // 共享合批公告（sourceRefs 含兄弟任务）绝不能因单条取消而被抹掉暂停恢复快照。
      const exclusive = refs.length > 0
        ? refs.every((ref) => ref.taskId === taskId)
        : inFlight.item.taskId === taskId;
      if (exclusive) this.lastCancelledInFlight = null;
    }
    this.syncPartialNotes();
    // 目标与独占公告均已收口：边界退出时放行优先门控。
    this.releaseBackgroundTaskPriority(taskId);
    return dismissed;
  }

  /**
   * 作废一条仍处 Phase A（执行已终态、正文尚未入 Outbox）的待播义务。
   *
   * 严格遵守 ADR-0011：只经 Outbox 的 `enqueue(requireUnclaimed)` + `dismissed`
   * 投影收口，绝不走旧认领写接口。入队成功后立刻作废，保证 `speechEnqueued`
   * 单调置位，迟到 Phase B 不能再把已取消的结论播出去。
   */
  private dismissPhaseAPendingSpeech(
    canonicalTaskId: string,
    reason: string,
    expectedAttemptId?: string,
  ): number {
    const taskId = canonicalTaskId.trim();
    if (taskId === '') return 0;
    const expectedAttempt = expectedAttemptId?.trim() ?? '';
    let persisted: PersistedBackgroundTaskV2 | undefined;
    try {
      persisted = this.ledger.get(taskId);
    } catch (error) {
      this.writeLog(`  后台    读取 Phase A 待播任务失败 ${taskId}（${describeError(error)}）`);
      return 0;
    }
    if (persisted === undefined) return 0;
    const attempt = persisted.attempts
      .find((entry) => entry.attemptId === persisted.activeAttemptId);
    if (attempt === undefined) return 0;
    if (expectedAttempt !== '' && attempt.attemptId !== expectedAttempt) return 0;
    if (persisted.silent || persisted.source === 'memory_silent') return 0;
    let pending = false;
    try {
      pending = isAttemptSpeechPending(persisted, attempt, this.ledger.processEpoch);
    } catch (error) {
      this.writeLog(`  后台    读取 Phase A 待播状态失败 ${taskId}（${describeError(error)}）`);
      return 0;
    }
    if (!pending) return 0;
    const query = this.phaseAQueryFor(persisted, attempt);
    const speech = attempt.result?.summary?.trim() || query || '已取消';
    let created: PersistedAnnouncement | undefined;
    try {
      created = this.announcementOutbox.enqueue({
        sourceRefs: [{ taskId: persisted.taskId, attemptId: attempt.attemptId }],
        payload: {
          speech,
          summary: speech,
          ...(query === '' ? {} : { query }),
        },
        requireUnclaimed: true,
      });
    } catch (error) {
      if (error instanceof SpeechAlreadyClaimedError) {
        return this.dismissExclusivePendingAnnouncements(
          persisted.taskId,
          reason,
          attempt.attemptId,
        );
      }
      this.writeLog(`  后台    Phase A 待播入队失败 ${taskId}（${describeError(error)}）`);
      return 0;
    }
    if (created === undefined) return 0;
    try {
      const updated = this.announcementOutbox.recordAttempt(created.announceId, {
        kind: 'dismissed',
        reason,
      });
      this.projectAnnouncementSettlement(
        {
          announceId: updated.announceId,
          sourceRefs: updated.sourceRefs,
          ...(query === '' ? {} : { query }),
        },
        updated,
        'dropped',
      );
      this.releaseBackgroundTaskPriority(persisted.taskId);
      return updated.status === 'dismissed' ? 1 : 0;
    } catch (error) {
      this.writeLog(`  后台    Phase A 待播作废失败 ${taskId}（${describeError(error)}）`);
      return 0;
    }
  }

  /**
   * S1-6：按控制面候选取消一条任务。`pending_announce` 不取消已完成的执行账，
   * 只作废它独占的待播公告（按已校验的 `attemptId` 隔离，绝不误删新重试公告）；
   * 活跃任务走正常定向取消，并保证回执带 query。
   */
  private cancelControlCandidate(
    candidate: TaskControlCandidate,
    reason = 'user_cancel',
    expectedAttemptId?: string,
  ): LiveCancelOutcomeView {
    if (candidate.state === 'pending_announce') {
      return this.withDeferredPriorityRelease((): LiveCancelOutcomeView => {
        const dismissed = this.dismissExclusivePendingAnnouncements(
          candidate.taskId,
          reason,
          expectedAttemptId,
        ) + this.dismissPhaseAPendingSpeech(
          candidate.taskId,
          reason,
          expectedAttemptId,
        );
        return {
          taskId: candidate.taskId,
          query: candidate.query,
          status: dismissed > 0 ? 'cancelled' : 'not_found',
        };
      });
    }
    const result = this.cancelBackgroundTask(candidate.taskId, reason);
    let status: LiveCancelOutcomeView['status'] = result.status;
    // 任务刚转终态、但结论仍在等待播报：补作废独占公告，并按用户实际目的记作已取消。
    if (result.status === 'already_completed' || result.status === 'already_failed') {
      const dismissed = this.withDeferredPriorityRelease(() =>
        this.dismissExclusivePendingAnnouncements(candidate.taskId, reason, expectedAttemptId)
        + this.dismissPhaseAPendingSpeech(candidate.taskId, reason, expectedAttemptId));
      if (dismissed > 0) status = 'cancelled';
    }
    return {
      taskId: candidate.taskId,
      query: result.query?.trim() || candidate.query,
      status,
      ...(result.reason === undefined ? {} : { reason: result.reason }),
    };
  }

  /** 多选取消统一在单个 `withDeferredPriorityRelease` 边界内执行，防中途抢先触发播报。 */
  private cancelControlSubset(
    taskIds: readonly string[],
    snapshot: TaskControlSnapshot,
    pendingAttemptIds?: ReadonlyMap<string, string>,
  ): LiveCancelOutcomeView[] {
    return this.withDeferredPriorityRelease(() => {
      const candidates = new Map<string, TaskControlCandidate>(
        snapshot.candidates.map((candidate) => [candidate.taskId, candidate] as const),
      );
      return taskIds.map((taskId): LiveCancelOutcomeView => {
        const candidate = candidates.get(taskId);
        return candidate === undefined
          ? { taskId, query: '', status: 'not_found' }
          : this.cancelControlCandidate(candidate, 'user_cancel', pendingAttemptIds?.get(taskId));
      });
    });
  }

  /** 读取账本当前 attempt 的 handoff 归属 dshSessionId（缺失返回 undefined）。 */
  private boundSessionIdFor(taskId: string, attemptId?: string): string | undefined {
    try {
      const persisted = this.ledger.get(taskId);
      if (persisted === undefined) return undefined;
      const id = attemptId ?? persisted.activeAttemptId;
      const attempt = persisted.attempts.find((entry) => entry.attemptId === id);
      const raw = attempt?.binding?.dshSessionId?.trim();
      return raw === undefined || raw === '' ? undefined : raw;
    } catch {
      return undefined;
    }
  }

  /** 主轮在 `inner.reply` 在途被取消，但宿主刚拉起异步子代理/作业时立刻定向收尾。 */
  private reapAbortedHandoff(reply: AgentReplyView): void {
    if (typeof this.inner.cancelTargets !== 'function') return;
    const childIds = new Set<string>();
    const jobIds = new Set<string>();
    const add = (ids: Set<string>, raw: string | undefined): void => {
      const id = raw?.trim() ?? '';
      if (id !== '') ids.add(id);
    };
    const dispatches = reply.asyncDispatches;
    if (dispatches !== undefined && dispatches.length > 0) {
      // 多目标扇出：一次把整组兄弟都交给宿主，绝不留孤儿。
      for (const dispatch of dispatches) {
        if (dispatch.kind === 'job') {
          add(jobIds, dispatch.targetId);
          continue;
        }
        add(childIds, dispatch.childId ?? dispatch.targetId);
      }
    } else {
      const childId = reply.asyncChildId?.trim()
        || (reply.asyncKind === 'continuable_subagent' ? reply.asyncTargetId?.trim() : '')
        || '';
      const jobId = childId === '' && reply.asyncKind === 'job'
        ? (reply.asyncTargetId?.trim() ?? '')
        : '';
      add(childIds, childId);
      add(jobIds, jobId);
    }
    if (childIds.size === 0 && jobIds.size === 0) return;
    try {
      this.inner.cancelTargets({
        cancelMain: false,
        ...(childIds.size === 0 ? {} : { childIds: [...childIds] }),
        ...(jobIds.size === 0 ? {} : { jobIds: [...jobIds] }),
      });
    } catch (error) {
      this.writeLog(`  后台    收尾已中止异步移交失败（${describeError(error)}）`);
    }
  }

  /**
   * 插话作废的是前台这一轮。后台总线已经答应的任务继续跑。
   * 只有同步兜底（omni 不在，正在等 dsh 的那一句）才把取消转进去，
   * 而且票据必须对上正在等的那一次。
   */
  cancelTurn(ticket?: TurnTicket): void {
    if (this.state.disposed) return;
    // 宠物负票不是前台轮：即使 `foregroundActive === false`（宠物 compose 的
    // abort 发生在用户开口之前），也必须原票交给 inner 摘掉队列里那一张。
    // 正票语义原样保留：只取消当前前台轮，轮末之后不再透传。
    if (ticket !== undefined && ticket.no < 0) {
      this.inner.cancelTurn?.(ticket);
      return;
    }
    if (!this.foregroundActive) return;
    const active = this.activeForegroundTicket;
    if (ticket !== undefined && (active === null || active.no !== ticket.no || active.gen !== ticket.gen)) {
      return;
    }
    this.inner.cancelTurn?.(ticket);
  }

  /**
   * 本管道没有预跑。内核的 `abortEngine` 目前只打到这个方法上，
   * 所以按原因掐 omni，效果与 {@link FastVoiceEngine.abortSpeculation} 相同，
   * 并且同样不取消后台任务。
   *
   * 显式 `'barge_in' | 'delegated' | 'superseded'` 与包了一层的
   * `内核中止(barge_in)` 都认。其它字符串不动车道。
   */
  dropPrefetch(why: 'barge_in' | 'delegated' | 'superseded' | string): void {
    if (this.state.disposed) return;
    const reason = dropReason(why);
    if (reason === null) return;
    this.abortLane(reason);
  }

  /**
   * 上一轮谁答的。同步兜底记的是 `'dsh'`，omni 记的是 `'live'`。还没答过是 `null`。
   */
  lastLedgerLane(): 'live' | 'cascade' | 'dsh' | null {
    return projectLastAnsweredLane(this.state);
  }

  bindForegroundAnnouncements(
    ticket: TicketCoordinate,
    entries: readonly BoundForegroundAnnouncement[],
  ): void {
    if (this.state.disposed) return;
    this.deliveryBinder.bind(ticket, entries);
  }

  /**
   * U4-S4：前台结构化汇报按宿主账本反查来源，绑定当前票据。
   *
   * 只认 `reportItems[].targetIds` 与账本当前活动 attempt 的
   * `binding.asyncTargetId` / `childId` 精确匹配；执行未终局（queued / running /
   * unknown / cancelled）、静默或已无待播义务的任务一律零绑定、零入队。
   * 同一 `targetId` 命中多条不同任务时歧义 fail-closed；同一条目的多个 Phase A
   * 目标合入一条公告，已有独占 `pending` 公告只复用并重新投影，绝不重复创建。
   */
  private bindStructuredForegroundReport(
    ticket: TicketCoordinate,
    reply: Pick<AgentReplyView, 'reportItems' | 'emotion'>,
  ): readonly PersistedAnnouncement[] {
    if (this.state.disposed) return [];
    const items = reply.reportItems;
    if (items === undefined || items.length === 0) return [];
    let tasks: readonly PersistedBackgroundTaskV2[] = [];
    try {
      tasks = this.ledger.list();
    } catch (error) {
      this.writeLog(`  播报    结构化前台绑定读取账本失败（${describeError(error)}）`);
      return [];
    }
    const bound: PersistedAnnouncement[] = [];
    const seenAnnounceIds = new Set<string>();
    let taskById = new Map(tasks.map((task) => [task.taskId, task] as const));
    for (const candidate of items) {
      const item = candidate as unknown;
      if (item === null || typeof item !== 'object') continue;
      const entry = item as StructuredReportItem;
      const speech = typeof entry.speech === 'string' ? entry.speech.trim() : '';
      if (speech === '') continue;
      const targetIds = entry.targetIds;
      if (!Array.isArray(targetIds) || targetIds.length === 0) continue;
      // 本条 item 唯一解析出的目标（按 `ref` 去重保序）。同一 item 的多个 Phase A
      // 目标必须合入一条公告，否则零音频重播时会按目标各补一遍。
      const resolved: StructuredForegroundMatch[] = [];
      const seenRefs = new Set<string>();
      for (const rawTargetId of targetIds) {
        const targetId = typeof rawTargetId === 'string' ? rawTargetId.trim() : '';
        if (targetId === '') continue;
        const candidates: StructuredForegroundMatch[] = [];
        for (const task of tasks) {
          if (task.silent || task.source === 'memory_silent') continue;
          const attempt = task.attempts.find(
            (attemptEntry) => attemptEntry.attemptId === task.activeAttemptId,
          );
          if (attempt === undefined) continue;
          const binding = attempt.binding;
          if (binding === undefined) continue;
          if (binding.asyncTargetId !== targetId && binding.childId !== targetId) continue;
          // [High #4] 先校验终局态：queued / running / unknown / cancelled 即使
          // Outbox 里碰巧有旧 `pending` 公告也绝不匹配，更不复用。
          if (attempt.state !== 'completed' && attempt.state !== 'failed') continue;
          const ref: AttemptRef = { taskId: task.taskId, attemptId: attempt.attemptId };
          const existing = this.findExclusivePendingForegroundAnnouncement(ref);
          if (existing === undefined
            && !isAttemptSpeechPending(task, attempt, this.ledger.processEpoch)) continue;
          candidates.push({
            ref,
            query: this.structuredForegroundQuery(task, attempt),
            ...(existing === undefined ? {} : { existing }),
          });
        }
        // [High #3] 同一 targetId 命中多条不同任务（同一可续作子代理被多个待播
        // 任务复用）时歧义 fail-closed：整条目标零绑定，绝不把别的任务的公告核销。
        if (candidates.length > 1) {
          this.writeLog(
            `  播报    结构化前台绑定目标 ${targetId} 命中 ${candidates.length} 条候选尝试，歧义跳过`,
          );
          continue;
        }
        const only = candidates[0];
        if (only === undefined) continue;
        const key = attemptRefKey(only.ref);
        if (seenRefs.has(key)) continue;
        seenRefs.add(key);
        resolved.push(only);
      }
      if (resolved.length === 0) continue;
      const phaseAMatches: StructuredForegroundMatch[] = [];
      for (const match of resolved) {
        if (match.existing !== undefined) {
          if (!seenAnnounceIds.has(match.existing.announceId)) {
            seenAnnounceIds.add(match.existing.announceId);
            this.bindExistingForegroundAnnouncement(ticket, match.existing);
            bound.push(match.existing);
          }
          continue;
        }
        phaseAMatches.push(match);
      }
      if (phaseAMatches.length === 0) continue;
      // [Med #8] 同一条 item 的多个 Phase A 目标共用一条公告：`sourceRefs` 全带，
      // `query` 去重后以 `；` 连接，入队后只播一次。
      const payloadFor = (matches: readonly StructuredForegroundMatch[]): EnqueueAnnouncementInput['payload'] => {
        const query = combineStructuredQueries(matches.map((match) => match.query));
        return {
          speech,
          summary: speech,
          ...(reply.emotion === undefined || reply.emotion === ''
            ? {}
            : { emotion: reply.emotion }),
          ...(query === '' ? {} : { query }),
        };
      };
      try {
        const announcement = this.enqueueAndBindForegroundAnnouncement(ticket, {
          sourceRefs: phaseAMatches.map((match) => match.ref),
          payload: payloadFor(phaseAMatches),
          requireUnclaimed: true,
        });
        if (!seenAnnounceIds.has(announcement.announceId)) {
          seenAnnounceIds.add(announcement.announceId);
          bound.push(announcement);
        }
        continue;
      } catch (error) {
        if (!(error instanceof SpeechAlreadyClaimedError)) {
          this.writeLog(
            `  播报    结构化前台绑定入队失败 ${phaseAMatches
              .map((match) => `${match.ref.taskId}:${match.ref.attemptId}`)
              .join(',')}（${describeError(error)}）`,
          );
          continue;
        }
        this.writeLog(
          `  播报    结构化前台绑定已认领 ${error.taskId}:${error.attemptId}（降级核查剩余目标）`,
        );
      }
      // [Med #8] 并发认领降级：已被并发入队且仍为独占 `pending` 的 ref 走复用绑定；
      // 仍未认领的剩余 refs 再合入一条公告重试一次，二次失败只记日志跳过。
      // 先刷新一次账本快照：硬闸失败期间可能已有并发认领，旧快照会把已认领目标
      // 重新塞进重试公告，连累同组仍未认领的兄弟一起被拒。
      try {
        taskById = new Map(this.ledger.list().map((task) => [task.taskId, task] as const));
      } catch (error) {
        this.writeLog(`  播报    结构化前台绑定降级读取账本失败（${describeError(error)}）`);
      }
      const remaining: StructuredForegroundMatch[] = [];
      for (const match of phaseAMatches) {
        const claimed = this.findExclusivePendingForegroundAnnouncement(match.ref);
        if (claimed !== undefined) {
          if (!seenAnnounceIds.has(claimed.announceId)) {
            seenAnnounceIds.add(claimed.announceId);
            this.bindExistingForegroundAnnouncement(ticket, claimed);
            bound.push(claimed);
          }
          continue;
        }
        if (!isStructuredForegroundPending(taskById, match.ref, this.ledger.processEpoch)) {
          continue;
        }
        remaining.push(match);
      }
      if (remaining.length === 0) continue;
      try {
        const announcement = this.enqueueAndBindForegroundAnnouncement(ticket, {
          sourceRefs: remaining.map((match) => match.ref),
          payload: payloadFor(remaining),
          requireUnclaimed: true,
        });
        if (!seenAnnounceIds.has(announcement.announceId)) {
          seenAnnounceIds.add(announcement.announceId);
          bound.push(announcement);
        }
      } catch (error) {
        this.writeLog(
          `  播报    结构化前台绑定降级入队失败 ${remaining
            .map((match) => `${match.ref.taskId}:${match.ref.attemptId}`)
            .join(',')}（${describeError(error)}）`,
        );
      }
    }
    return bound;
  }

  /** 只认 `sourceRefs` 全部属于同一执行尝试的独占 `pending` 公告。 */
  private findExclusivePendingForegroundAnnouncement(
    ref: AttemptRef,
  ): PersistedAnnouncement | undefined {
    let pending: readonly PersistedAnnouncement[] = [];
    try {
      pending = this.announcementOutbox.listPending();
    } catch (error) {
      this.writeLog(`  播报    读取待播公告失败（${describeError(error)}）`);
      return undefined;
    }
    return pending.find((announcement) =>
      announcement.sourceRefs.length > 0
      && announcement.sourceRefs.every((source) => sameAttemptRef(source, ref)));
  }

  private structuredForegroundQuery(
    task: PersistedBackgroundTaskV2,
    attempt: PersistedAttemptV2,
  ): string {
    const refined = attempt.binding?.refinedQuery?.trim() ?? '';
    if (refined !== '') return refined;
    const resultQuery = attempt.result?.query?.trim() ?? '';
    if (resultQuery !== '') return resultQuery;
    return task.query.trim();
  }

  /** 复用已有 pending 公告：先投影给调度器，再绑定本轮票据，绝不重复入队。 */
  private bindExistingForegroundAnnouncement(
    ticket: TicketCoordinate,
    announcement: PersistedAnnouncement,
  ): void {
    const first = announcement.sourceRefs[0];
    const verbatim = announcement.payload.verbatim
      ?? (announcement.payload.verbatimRequired === true
        ? announcement.payload.speech
        : undefined);
    const report: BackgroundTaskReport = {
      taskId: first?.taskId ?? '',
      ...(first === undefined ? {} : { attemptId: first.attemptId }),
      announceId: announcement.announceId,
      sourceRefs: announcement.sourceRefs,
      source: 'tool_call',
      query: announcement.payload.query ?? '',
      summary: announcement.payload.speech,
      ...(verbatim === undefined ? {} : { verbatim }),
      ...(announcement.payload.emotion === undefined
        ? {}
        : { emotion: announcement.payload.emotion }),
      ...(announcement.payload.needsConfirm === undefined
        ? {}
        : { needsConfirm: announcement.payload.needsConfirm }),
    };
    this.commitReport(report);
    this.deliveryBinder.bind(ticket, [{
      announceId: announcement.announceId,
      remainingText: announcement.remainingText ?? announcement.payload.speech,
    }]);
  }

  enqueueAndBindForegroundAnnouncement(
    ticket: TicketCoordinate,
    input: EnqueueAnnouncementInput,
    opts?: { readonly spokenText?: string; readonly explicitPause?: boolean },
  ): PersistedAnnouncement {
    if (this.state.disposed) {
      throw new Error('LiveOrchestrator is disposed; cannot enqueue foreground announcement');
    }
    const announcement = this.announcementOutbox.enqueue(input);
    if (announcement.status === 'delivered' || announcement.status === 'dismissed') {
      return announcement;
    }
    if (announcement.status === 'pending') {
      const first = announcement.sourceRefs[0];
      const verbatim = announcement.payload.verbatim
        ?? (announcement.payload.verbatimRequired === true ? announcement.payload.speech : undefined);
      const report: BackgroundTaskReport = {
        taskId: first?.taskId ?? '',
        ...(first === undefined ? {} : { attemptId: first.attemptId }),
        announceId: announcement.announceId,
        sourceRefs: announcement.sourceRefs,
        source: 'tool_call',
        query: announcement.payload.query ?? '',
        summary: announcement.payload.speech,
        ...(verbatim === undefined ? {} : { verbatim }),
        ...(announcement.payload.needsConfirm === undefined
          ? {}
          : { needsConfirm: announcement.payload.needsConfirm }),
        ...(announcement.payload.emotion === undefined ? {} : { emotion: announcement.payload.emotion }),
      };
      // 复用既有汇报投影与失败补投链路，确保 `taskReporter` 与 `announcer` 均能收到完整元信息。
      this.commitReport(report);
    }
    this.deliveryBinder.bind(ticket, [{
      announceId: announcement.announceId,
      remainingText: announcement.remainingText ?? announcement.payload.speech,
      ...(opts?.spokenText === undefined ? {} : { spokenText: opts.spokenText }),
      ...(opts?.explicitPause === undefined ? {} : { explicitPause: opts.explicitPause }),
    }]);
    return announcement;
  }

  reconcileTurnOutcome(info: TurnOutcomeReconciliation): void {
    this.apply({
      type: 'turn.reconciled',
      ticket: info.ticket,
      truncated: info.truncated,
      endedAtMs: info.endedAtMs,
    });
    if (this.state.disposed) return;
    const settled = this.deliveryBinder.settle(
      info,
      this.announcementOutbox,
      (announceId, error) => {
        this.writeLog(`  播报    前台播放结算失败 ${announceId}（${describeError(error)}）`);
      },
    );
    for (const item of settled) {
      const outcome: 'spoken' | 'interrupted' | null = item.announcement.status === 'delivered'
        ? 'spoken'
        : item.announcement.status === 'partially_delivered'
          ? 'interrupted'
          : null;
      if (outcome === null) continue;
      const query = queryOfAnnouncement(item.announcement);
      this.projectAnnouncementSettlement(
        {
          announceId: item.announceId,
          sourceRefs: item.announcement.sourceRefs,
          ...(query === undefined ? {} : { query }),
        },
        item.announcement,
        outcome,
      );
    }
    this.syncPartialNotes();
  }

  /** 唯一出话泵。内核只认 {@link FastVoiceEngine}，不知道后面是不是 omni。 */
  toEngine(): FastVoiceEngine {
    const host = this;
    return {
      mode: 'live',
      isHealthy(): boolean {
        return host.audioLane?.willServe() === true;
      },
      onAudioFrame(frame: AudioFrame): void {
        host.audioLane?.feed?.(frame.pcm, frame.voiced);
      },
      abortSpeculation(reason: 'delegated' | 'superseded' | 'barge_in'): void {
        host.abortLane(reason);
      },
      respond(turn: TurnInput, signal: AbortSignal): AsyncGenerator<EngineEvent> {
        return host.respond(turn, signal);
      },
    };
  }

  /**
   * 后台播报队列出队前检查：以 `this.outbox` 为唯一真相源。
   *
   * - 有 `announceId`：该条存在时只看它自己的状态。同一 `(taskId, attemptId)`
   *   的第 2 条独立 `announceId` 不会因为第 1 条已播而被误跳过（1:N）。
   * - 无 `announceId`：按 `AttemptRef`（或 taskId）查 Outbox；Outbox 里仍有
   *   pending 就必须放行。Outbox 没有任何匹配时才回落到 Live 投影。
   */
  shouldSkipBackgroundReport(item: DeliveryIdentity): boolean {
    const announceId = item.announceId?.trim();
    if (announceId !== undefined && announceId !== '') {
      try {
        const announcement = this.announcementOutbox.get(announceId);
        if (announcement !== undefined) return announcement.status !== 'pending';
      } catch (error) {
        this.writeLog(`  播报    查询 Outbox 失败 ${announceId}（${describeError(error)}）`);
      }
    } else {
      const cachedId = this.unkeyedAnnouncements.get(item);
      if (cachedId !== undefined) {
        try {
          const cached = this.announcementOutbox.get(cachedId);
          if (cached !== undefined) return cached.status !== 'pending';
        } catch (error) {
          this.writeLog(`  播报    查询缓存的 Outbox 失败 ${cachedId}（${describeError(error)}）`);
        }
      }
    }

    const outboxStatus = this.outboxStatusFor(item);
    if (outboxStatus !== undefined) return outboxStatus !== 'pending';

    const refs = this.refsFor(item);
    const taskId = item.taskId ?? refs[0]?.taskId;
    if (taskId === undefined) return false;
    const task = this.state.tasks[taskId];
    if (task === undefined) return false;
    if (item.attemptId !== undefined) {
      const ref = readAttemptRef({ taskId, attemptId: item.attemptId });
      if (ref === null) return false;
      return task.attemptId === ref.attemptId && task.delivered !== 'pending';
    }
    return task.delivered !== 'pending';
  }

  /** 无 announceId 时按 AttemptRef / taskId 汇总 Outbox 状态；没有匹配返回 undefined。 */
  private outboxStatusFor(item: DeliveryIdentity): PersistedAnnouncement['status'] | undefined {
    const refs = this.refsFor(item);
    const taskId = item.taskId ?? refs[0]?.taskId;
    if (taskId === undefined) return undefined;
    const legacyKey = this.legacyIdempotencyKey(item, refs);
    let matches: PersistedAnnouncement[] = [];
    try {
      for (const announcement of this.announcementOutbox.listAll()) {
        const matched = announcementMatches(item, announcement, refs)
          || (legacyKey !== undefined && announcement.idempotencyKey === legacyKey);
        if (matched) matches.push(announcement);
      }
    } catch (error) {
      this.writeLog(`  播报    列举 Outbox 失败 ${taskId}（${describeError(error)}）`);
      return undefined;
    }
    if (matches.length === 0) return undefined;
    if (matches.some((announcement) => announcement.status === 'pending')) return 'pending';
    if (matches.some((announcement) => announcement.status === 'partially_delivered')) {
      return 'partially_delivered';
    }
    if (matches.some((announcement) => announcement.status === 'delivered')) return 'delivered';
    return 'dismissed';
  }

  /** 无账本/无 AttemptRef 的兼容条目用当前车道 epoch + taskId 作为 Outbox 幂等键。 */
  private legacyIdempotencyKey(
    item: DeliveryIdentity,
    refs: readonly AttemptRef[] = this.refsFor(item),
  ): string | undefined {
    if (refs.length > 0) return undefined;
    const taskId = item.taskId?.trim();
    if (taskId === undefined || taskId === '') return undefined;
    return `legacy:${this.state.epoch}:${taskId}`;
  }

  /**
   * 条目自己带的 `AttemptRef` 优先；只有 taskId 时从当前投影补 attempt，
   * 避免重启恢复/旧调度条目退化成 taskId 级模糊匹配。
   */
  private refsFor(item: DeliveryIdentity): readonly AttemptRef[] {
    const refs = [...attemptRefsOf(item)];
    if (refs.length === 0 && item.taskId !== undefined) {
      const task = this.state.tasks[item.taskId];
      const ref = task === undefined ? null : readAttemptRef(task);
      if (ref !== null) refs.push(ref);
    }
    return refs;
  }

  /**
   * 空窗里让 omni 把后台结论说出来。
   *
   * Pure Live 路径禁止切去外部 TTS：哪怕 `verbatim: true`（含精确数字、端口、
   * 路径或长报告）也交给 omni 自己用同一副嗓子说出来（提示里要求把关键数字念准）。
   * - 车道正忙或有未提交用户音频：`'defer'`，排回队首，等下一个安静窗。
   * - 车道已断/未挂：`'fallback'`（调用方在 Pure Live 下只做静默文字提示，不调外部 TTS）。
   *
   * 播报成功（返回 `'spoken'`）之后才记进单槽：已说出或被打断。
   */
  async speakBackgroundReport(
    item: SpokenItem,
    playAudio: (answer: AgentAudioAnswer) => Promise<BackgroundPlaybackResult>,
  ): Promise<'spoken' | 'defer' | 'fallback'> {
    if (this.state.disposed) return 'defer';
    // 纵深防御：`DialogRuntime` 出队前也会查一次，但别的调用方（bench、宠物环）
    // 可能直接把同一条汇报递进来。命中就 0 字节、不入队、不走 TTS。
    if (this.shouldSkipBackgroundReport(item)) {
      const label = item.announceId ?? item.taskId ?? item.speech.slice(0, 24);
      this.writeLog(`  播报    跳过 ${label}（Outbox 已给出终局，不再重复播报）`);
      this.emitAudit(EVENTS.announceOutcome, {
        task_id: item.taskId ?? null,
        announce_id: item.announceId ?? null,
        outcome: 'skipped_terminal',
        spoken_bytes: 0,
        interrupted: false,
        cancelled_by_lane: false,
      });
      return 'spoken';
    }
    const lane = this.audioLane;
    if (
      lane === null
      || lane.isLaneAvailable?.() === false
      || (typeof lane.enqueueSpeech !== 'function' && typeof lane.speakFromText !== 'function')
    ) {
      return 'fallback';
    }
    if (lane.canSpeakBackground?.() !== true) {
      this.emitAudit(EVENTS.announceOutcome, {
        task_id: item.taskId ?? null,
        announce_id: item.announceId ?? this.unkeyedAnnouncements.get(item) ?? null,
        outcome: 'defer_busy',
        spoken_bytes: 0,
        interrupted: false,
        cancelled_by_lane: false,
      });
      return 'defer';
    }
    const announcement = this.ensureAnnouncement(item);
    // Outbox 的 `remainingText` 是重试时的单一真源：始终保存完整待播正文，
    // 已听前缀只放在 `spokenText` 里供双上下文续播提示使用，不再反过来切正文。
    const carriedRemainingText = announcement?.remainingText;
    const textToSpeak = carriedRemainingText !== undefined && carriedRemainingText.trim() !== ''
      ? carriedRemainingText
      : item.speech;
    const announceId = announcement?.announceId ?? item.announceId ?? null;
    const taskId = item.taskId ?? null;
    const auditOutcome = (
      outcome:
        | 'spoken'
        | 'defer_busy'
        | 'defer_cancelled'
        | 'defer_interrupted'
        | 'defer_outbox_pending'
        | 'fallback_zero_bytes'
        | 'interrupted_settled',
      spokenBytes: number,
      interrupted: boolean,
      cancelledByLane: boolean,
    ): void => {
      this.emitAudit(EVENTS.announceOutcome, {
        task_id: taskId,
        announce_id: announceId,
        outcome,
        spoken_bytes: spokenBytes,
        interrupted,
        cancelled_by_lane: cancelledByLane,
      });
    };
    const rawAlreadyHeard = announcement !== undefined && !isPreSlicedRemaining(announcement, carriedRemainingText)
      ? collectAlreadyHeard(announcement.attempts)
      : '';
    // 只在拼续播提示词时把「已听到」退回整句边界（再按短句多退一句）；账本里的已听前缀不动。
    const alreadyHeard = rawAlreadyHeard !== '' && announcement !== undefined
      ? this.heardForResumePrompt(announcement)
      : rawAlreadyHeard;
    // 估算前缀存在、但退完一个完整句都不剩：视为一句都没听完，从头按普通播报重念，
    // 不走「接着刚才说」，提示词里也不出现空的「已经听过」占位。
    const noCompleteSentenceHeard = rawAlreadyHeard !== '' && alreadyHeard === '';
    const resumeLeadIn = !noCompleteSentenceHeard && shouldUseResumeLeadIn(announcement, alreadyHeard);
    if (rawAlreadyHeard !== '') {
      this.writeLog(
        `  播报    续播已听到 估算「${rawAlreadyHeard.replace(/\s+/gu, ' ').slice(-80)}」`
        + ` → 整句「${alreadyHeard.replace(/\s+/gu, ' ').slice(-80)}」${noCompleteSentenceHeard ? '（一句未听完，从头播报）' : ''}`,
      );
    }
    const prompt = buildLiveReportPrompt({
      query: item.query ?? '',
      summary: textToSpeak,
      needsConfirm: item.needsConfirm,
      verbatim: item.verbatim,
      ...(resumeLeadIn
        ? { resumeLeadIn: true, ...(alreadyHeard !== '' ? { alreadyHeard } : {}) }
        : {}),
    });
    const answer = typeof lane.enqueueSpeech === 'function'
      ? lane.enqueueSpeech(prompt, { kind: 'announce', taskId: item.taskId, query: item.query })
      : lane.speakFromText?.(prompt, { taskId: item.taskId, query: item.query }) ?? null;
    if (answer === null) {
      auditOutcome('defer_busy', 0, false, false);
      return 'defer';
    }
    let res: BackgroundPlaybackResult;
    let explicitPause = false;
    let pendingResume: { readonly mode: 'explicit' | 'auto'; readonly reason: string } | null = null;
    let settledOutcome: 'spoken' | 'defer' | 'fallback' | null = null;
    this.lastCancelledInFlight = null;
    this.backgroundSpeechActive = true;
    this.activeBackgroundAnnounceId = announcement?.announceId ?? null;
    this.explicitPauseInFlight = false;
    this.pendingResumeAfterSettle = null;
    try {
      res = await playAudio(answer);
      explicitPause = res.explicitPause === true || this.explicitPauseInFlight;
      // 车道在播放过程中被用户开口/封段取消：`OmniShadow.seal()` / `restart()`
      // 会 cancel 当前回复，`playAudio` 可能既没字节也没报 `interrupted`。
      // 这是取消导致的 0 字节，必须走重排，不能当成播放失败吞掉。
      const cancelledByLane = answer.wasCancelled?.() === true;
      const interrupted = res.interrupted || cancelledByLane;
      if (res.spokenBytes === 0 && !interrupted) {
        // 0 字节且未被打断是播放失败，不是「已说完」；保持 pending 让调度器重试。
        auditOutcome('fallback_zero_bytes', 0, false, false);
        settledOutcome = this.state.disposed ? 'defer' : 'fallback';
      } else if (interrupted) {
        // 打断分级优先用媒体时间（发送字节 / 采样率、播放器回报的总时长）；
        // 播放器没报总时长时按转述自身长度估，不再拿原文 payload 字数来估 ——
        // 转述本就会压缩或改述，用原文长度会低估已播进度。
        const sentMs = pcm16DurationMs(res.spokenBytes, answer.sampleRate);
        const spokenMs = typeof res.spokenMs === 'number'
          && Number.isFinite(res.spokenMs)
          && res.spokenMs >= 0
          ? res.spokenMs
          : sentMs;
        const speechChars = [...textToSpeak].length;
        const speechEstimatedMs = speechChars > 0
          ? Math.max(1, Math.round((speechChars / TTS_CHARS_PER_SEC) * 1000))
          : undefined;
        const measuredTotalMs = typeof res.totalMs === 'number'
          && Number.isFinite(res.totalMs)
          && res.totalMs > 0
          ? res.totalMs
          : undefined;
        // 转述通常比原文短：进度分级优先用播放器实测时长，其次按转述自身长度估，
        // 不能把 dsh 的冗长原文当成实际音频时长。
        const transcriptChars = [...res.transcript.trim()].length;
        const transcriptEstimatedMs = transcriptChars > 0
          ? Math.max(1, Math.round((transcriptChars / TTS_CHARS_PER_SEC) * 1000))
          : undefined;
        const progressTotalMs = measuredTotalMs
          ?? transcriptEstimatedMs
          ?? speechEstimatedMs
          ?? (sentMs > 0 ? sentMs : undefined);
        const progress = classifyInterruptProgress({
          audioConfirmed: res.spokenBytes > 0,
          spokenMs,
          ...(progressTotalMs === undefined ? {} : { totalMs: progressTotalMs }),
        });
        // 只按媒体时间裁出真正播出的转写前缀；待补正文始终保留完整原文，
        // 绝不再用跨文本推断去切 `textToSpeak`。0 字节说明一个音都没发出去，
        // 不能当成「已听内容」记进 Outbox。
        const heardPrefix = res.spokenBytes > 0
          ? clipTranscriptByPlayback({
            transcript: res.transcript,
            spokenMs,
            ...(measuredTotalMs === undefined ? {} : { totalMs: measuredTotalMs }),
          })
          : '';
        const remainingText = textToSpeak;
        if (announcement !== undefined && heardPrefix !== '') {
          this.rememberResumeHeard(
            announcement.announceId,
            heardPrefix,
            trimHeardToSentenceBoundary(res.transcript, [...heardPrefix].length),
          );
        }
        if (announcement !== undefined) {
          let updated = announcement;
          let recordFailed = false;
          try {
            updated = this.announcementOutbox.recordAttempt(announcement.announceId, {
              kind: 'interrupted',
              progress,
              spokenText: heardPrefix,
              remainingText,
              ...(explicitPause ? { explicitPause: true } : {}),
            });
          } catch (error) {
            // 写入差错的判定以 Outbox 当前态为准：在途期间该条可能已被
            // `cancelReportable` 取消或已交付。终态说明打断无需再记，
            // 直接以终态结算，不再退回 pending / defer 拖住播报队列。
            let latest: PersistedAnnouncement | undefined;
            try {
              latest = this.announcementOutbox.get(announcement.announceId);
            } catch {
              latest = undefined;
            }
            if (latest !== undefined && (latest.status === 'dismissed' || latest.status === 'delivered')) {
              updated = latest;
            } else {
              recordFailed = true;
              this.writeLog(
                `  播报    记录打断失败 ${announcement.announceId}（${describeError(error)}）`,
              );
            }
          }
          this.syncPartialNotes();
          if (updated.status === 'pending') {
            if (recordFailed) {
              const retries = this.unbackedCancelRetries.get(item) ?? 0;
              if (retries >= 1) {
                this.projectAnnouncementSettlement(item, announcement, 'interrupted');
                auditOutcome('interrupted_settled', res.spokenBytes, true, cancelledByLane);
                settledOutcome = 'spoken';
              } else {
                this.unbackedCancelRetries.set(item, retries + 1);
                auditOutcome(
                  cancelledByLane ? 'defer_cancelled' : 'defer_interrupted',
                  res.spokenBytes,
                  true,
                  cancelledByLane,
                );
                settledOutcome = 'defer';
              }
            } else {
              if (!explicitPause) {
                // 记录早段普通打断：同一句话的 `sentence`/`utterance` 若紧跟着确认是
                // 显式暂停，可据此补写 `explicitPause: true` 而不丢失已播句与暂停语义。
                this.lastCancelledInFlight = {
                  announceId: announcement.announceId,
                  atMs: this.now(),
                  progress,
                  spokenText: heardPrefix,
                  remainingText,
                  item,
                };
              }
              // 早段打断且未超重试上限：投影保持 pending，调度器排回队首等安静窗。
              auditOutcome(
                cancelledByLane ? 'defer_cancelled' : 'defer_interrupted',
                res.spokenBytes,
                true,
                cancelledByLane,
              );
              settledOutcome = 'defer';
            }
          } else {
            auditOutcome('interrupted_settled', res.spokenBytes, true, cancelledByLane);
            if (updated.status === 'partially_delivered') {
              this.projectAnnouncementSettlement(item, updated, 'interrupted');
              pendingResume = this.takePendingResumeAfterSettle();
            }
            settledOutcome = 'spoken';
          }
        } else if (res.spokenBytes === 0 && cancelledByLane) {
          const retries = this.unbackedCancelRetries.get(item) ?? 0;
          if (retries < 1) {
            this.unbackedCancelRetries.set(item, retries + 1);
            auditOutcome('defer_cancelled', 0, true, true);
            settledOutcome = 'defer';
          } else {
            this.projectAnnouncementSettlement(item, announcement, 'interrupted');
            auditOutcome('interrupted_settled', res.spokenBytes, true, cancelledByLane);
            settledOutcome = 'spoken';
          }
        } else {
          this.projectAnnouncementSettlement(item, announcement, 'interrupted');
          auditOutcome('interrupted_settled', res.spokenBytes, true, cancelledByLane);
          settledOutcome = 'spoken';
        }
      } else {
        let outboxRecorded = announcement === undefined;
        if (announcement !== undefined) {
          try {
            const updated = this.announcementOutbox.recordAttempt(announcement.announceId, {
              kind: 'spoken',
              spokenText: res.transcript,
            });
            outboxRecorded = updated.status !== 'pending';
          } catch (error) {
            this.writeLog(
              `  播报    记录已完成失败 ${announcement.announceId}（${describeError(error)}）`,
            );
          }
          this.syncPartialNotes();
        }
        if (!outboxRecorded) {
          auditOutcome('defer_outbox_pending', res.spokenBytes, false, false);
          settledOutcome = 'defer';
        } else {
          auditOutcome('spoken', res.spokenBytes, false, false);
          this.projectAnnouncementSettlement(item, announcement, 'spoken');
          settledOutcome = 'spoken';
        }
      }
    } finally {
      this.backgroundSpeechActive = false;
      this.activeBackgroundAnnounceId = null;
      this.explicitPauseInFlight = false;
      this.pendingResumeAfterSettle = null;
    }
    // 在途标记释放后再执行挂起的续播，避免微任务空窗漏挂或被未清标记挡住。
    if (
      pendingResume !== null
      && (pendingResume.mode === 'explicit' || !explicitPause)
    ) {
      this.resumeAnnouncement(pendingResume.mode, pendingResume.reason);
    }
    return settledOutcome ?? 'spoken';
  }

  /** 读取并清空在途播报期间挂起的续播意图（避免 TS 在同函数 `await` 后误缩窄成 `null`）。 */
  private takePendingResumeAfterSettle(): {
    readonly mode: 'explicit' | 'auto';
    readonly reason: string;
  } | null {
    const next = this.pendingResumeAfterSettle;
    this.pendingResumeAfterSettle = null;
    return next;
  }

  /**
   * 后台结论已经由某一侧念完（或被打断）。
   * 真车道靠单槽快照，结算后由 reducer 投影出新的动态上下文。
   */
  noteFallbackAnnounceSpoken(item: FallbackItem, interrupted: boolean): void {
    this.settleAnnounceOutcome(item, interrupted ? 'interrupted' : 'spoken');
  }

  /**
   * 一条后台汇报**从未开始**就被用户清掉（`DialogRuntime.clearAnnounce()`）。
   *
   * 这是 dropped 的唯一真实结算入口：先写 Outbox 的 `dismissed`，再走同一份
   * `LiveSessionState` 把 `pending → dropped`，刷新单槽快照；之后
   * `shouldSkipBackgroundReport()` 自然返回真。已经终结的投递不会被迟到
   * dropped 覆盖。
   */
  settleAnnounceDropped(item: DeliveryIdentity & { readonly query?: string; readonly speech: string }): void {
    if (this.state.disposed) return;
    this.settleAnnounceOutcome(item, 'dropped');
  }

  /**
   * 所有播报出口的统一结算口：先写 Outbox（`recordAttempt`），再同步投影与
   * 部分投递注记。Outbox 已是终结态时只补投影，不重复追加 attempt。
   *
   * @returns 是否产生了新的投递/投影结算。
   */
  settleAnnounceOutcome(
    item: DeliveryIdentity & { readonly query?: string; readonly speech: string },
    outcome: 'spoken' | 'interrupted' | 'dropped',
  ): boolean {
    if (this.state.disposed) return false;
    const announcement = this.ensureAnnouncement(item);
    let current = announcement;
    let changed = false;
    if (current !== undefined && current.status === 'pending') {
      try {
        const updated = this.announcementOutbox.recordAttempt(
          current.announceId,
          deliveryOutcomeFor(outcome),
        );
        changed = updated.status !== 'pending' || updated.attempts.length > current.attempts.length;
        current = updated;
      } catch (error) {
        this.writeLog(
          `  播报    结算失败 ${current.announceId}（${describeError(error)}）`,
        );
      }
    }
    const projected = projectionOutcomeFor(current?.status, outcome);
    if (
      projected !== undefined
      && this.projectAnnouncementSettlement(item, current, projected)
      && (changed || announcement === undefined)
    ) {
      changed = true;
    }
    this.syncPartialNotes();
    return changed;
  }

  /** 保证本条播报在 Outbox 中有独立 `announceId`：显式 ID 优先，其次复用同源条目。 */
  private ensureAnnouncement(
    item: DeliveryIdentity & { readonly speech: string },
  ): PersistedAnnouncement | undefined {
    const explicit = item.announceId?.trim();
    if (explicit !== undefined && explicit !== '') {
      try {
        const found = this.announcementOutbox.get(explicit);
        if (found !== undefined) return found;
      } catch (error) {
        this.writeLog(`  播报    读取 Outbox 失败 ${explicit}（${describeError(error)}）`);
      }
    } else {
      const found = this.findAnnouncementFor(item);
      if (found !== undefined) return found;
      const cachedId = this.unkeyedAnnouncements.get(item);
      if (cachedId !== undefined) {
        try {
          const cached = this.announcementOutbox.get(cachedId);
          if (cached !== undefined) return cached;
        } catch (error) {
          this.writeLog(`  播报    读取缓存的 Outbox 条目失败 ${cachedId}（${describeError(error)}）`);
        }
      }
    }
    try {
      const refs = this.refsFor(item);
      const legacyKey = explicit === undefined || explicit === ''
        ? this.legacyIdempotencyKey(item, refs)
        : undefined;
      const created = this.announcementOutbox.enqueue({
        ...(refs.length === 0 ? {} : { sourceRefs: refs }),
        ...(legacyKey === undefined ? {} : { idempotencyKey: legacyKey }),
        payload: announcementPayloadFor(item as SpokenItem),
      });
      if (
        (explicit === undefined || explicit === '')
        && refs.length === 0
        && legacyKey === undefined
      ) {
        this.unkeyedAnnouncements.set(item, created.announceId);
      }
      return created;
    } catch (error) {
      this.writeLog(`  播报    创建 Outbox 条目失败（${describeError(error)}）`);
      return undefined;
    }
  }

  /**
   * 无显式 announceId 时按源找已有条目：优先仍 pending 的那条（1:N 里还有
   * 未播版本），否则复用最近一条已结算版本，避免同一出口重复追加。
   */
  private findAnnouncementFor(item: DeliveryIdentity): PersistedAnnouncement | undefined {
    let terminal: PersistedAnnouncement | undefined;
    const refs = this.refsFor(item);
    const legacyKey = this.legacyIdempotencyKey(item, refs);
    try {
      for (const announcement of this.announcementOutbox.listAll()) {
        const matched = announcementExactRefsMatch(item, announcement, refs)
          || (legacyKey !== undefined && announcement.idempotencyKey === legacyKey);
        if (!matched) continue;
        if (announcement.status === 'pending') return announcement;
        terminal ??= announcement;
      }
    } catch (error) {
      this.writeLog(`  播报    列举 Outbox 失败（${describeError(error)}）`);
    }
    return terminal;
  }

  /** 只更新 Live 投影；Outbox 写入由调用方在此之前完成。 */
  private projectAnnouncementSettlement(
    item: DeliveryIdentity & { readonly speech?: string },
    announcement: PersistedAnnouncement | undefined,
    outcome: 'spoken' | 'interrupted' | 'dropped',
  ): boolean {
    const refs = announcement !== undefined && announcement.sourceRefs.length > 0
      ? announcement.sourceRefs
      : this.refsFor(item);
    const query = item.query ?? (announcement === undefined
      ? undefined
      : queryOfAnnouncement(announcement));
    const summary = announcement?.payload.speech ?? item.speech;
    const announceId = announcement?.announceId ?? item.announceId;
    const before = this.state.seq;
    if (refs.length === 0) {
      if (item.taskId === undefined) return false;
      this.apply({
        type: 'announce.settled',
        ...(announceId === undefined ? {} : { announceId }),
        ...(item.taskId === undefined ? {} : { taskId: item.taskId }),
        ...(item.attemptId === undefined ? {} : { attemptId: item.attemptId }),
        outcome,
        ...(query === undefined ? {} : { query }),
        ...(summary === undefined ? {} : { summary }),
      });
      if ((outcome === 'spoken' || outcome === 'dropped') && this.isCurrentAttemptForTask(item.taskId, item.attemptId)) {
        this.releaseBackgroundTaskPriority(item.taskId);
      }
      return this.state.seq !== before;
    }
    for (const ref of refs) {
      // 1:N 场景：同一 AttemptRef 在 Outbox 里若仍有兄弟待播条目，投影必须保持 pending，
      // 否则后续前台代播覆盖和去重会过早认为该任务已经结清。
      if (this.outboxStatusFor({ taskId: ref.taskId, attemptId: ref.attemptId }) === 'pending') {
        continue;
      }
      this.apply({
        type: 'announce.settled',
        ...(announceId === undefined ? {} : { announceId }),
        sourceRefs: refs,
        taskId: ref.taskId,
        attemptId: ref.attemptId,
        outcome,
        ...(query === undefined ? {} : { query }),
        ...(summary === undefined ? {} : { summary }),
      });
      // 前台代播覆盖、已结清或被作废：不会再经调度器出声，释放对应优先门控防饿死。
      if ((outcome === 'spoken' || outcome === 'dropped') && this.isCurrentAttemptForTask(ref.taskId, ref.attemptId)) {
        this.releaseBackgroundTaskPriority(ref.taskId);
      }
    }
    return this.state.seq !== before;
  }

  /**
   * 把 Outbox 的部分投递注记刷新进前台单槽。内容没变时 reducer 保持 seq 不动。
   *
   * 注记是否降级也在这里按 Outbox 事实判定：只要还有另一条未取消的公告比它更
   * 新（`listPartialNotes()` 的时间平手排序口径），旧注记就降为「仅被追问时补充」。
   */
  private syncPartialNotes(): void {
    if (this.state.disposed) return;
    let partials: readonly PersistedAnnouncement[] = [];
    let allAnnouncements: readonly PersistedAnnouncement[] = [];
    try {
      partials = this.announcementOutbox.listPartialNotes();
      allAnnouncements = this.announcementOutbox.listAll();
    } catch (error) {
      this.writeLog(`  播报    读取部分投递注记失败（${describeError(error)}）`);
      return;
    }
    const notes: PartialDeliveryNote[] = [];
    for (const announcement of partials) {
      const remainingText = announcement.remainingText;
      if (remainingText === undefined || remainingText.trim() === '') continue;
      const query = queryOfAnnouncement(announcement);
      notes.push({
        announceId: announcement.announceId,
        sourceRefs: announcement.sourceRefs.map((ref) => ({
          taskId: ref.taskId,
          attemptId: ref.attemptId,
        })),
        ...(query === undefined ? {} : { query }),
        remainingText,
        ...(hasNewerAnnouncement(announcement, allAnnouncements) ? { degraded: true } : {}),
      });
    }
    this.apply({
      type: 'outbox.partial_notes_synced',
      notes: notes.slice(-MAX_PARTIAL_NOTES),
    });
  }

  /**
   * `speakAnnounce` 失败只做可观测记录：失败**不是结算**，任务仍是 `pending`，
   * 由播报队列退避重试。这里绝不写 `announce.settled`，也不冒充 dropped/spoken。
   */
  noteAnnounceFailure(
    item: { readonly announceId?: string; readonly taskId?: string; readonly attemptId?: string; readonly speech: string },
    error: unknown,
  ): void {
    if (this.state.disposed) return;
    const key = item.announceId ?? item.taskId;
    const which = key === undefined ? '' : ` ${key}`;
    this.writeLog(`  播报    失败${which}：${describeError(error)}（保持待播，等待重试）`);
  }

  cancelBackgroundSpeech(): void {
    this.audioLane?.cancelBackgroundSpeech?.();
  }

  /** 显式暂停当前在途后台播报：绕过 50% 阈值直落 `partially_delivered`。 */
  pauseBackgroundSpeech(): void {
    // 新的显式暂停必须覆盖之前尚未落地的任何挂起续播请求（含「暂停→继续→再暂停」）。
    this.pendingResumeAfterSettle = null;
    // 先立标记再取消：`cancelBackgroundSpeech()` 可能同步 settle `playAudio`，
    // 晚一步标记就会退化成普通打断、回到 800ms 自动重试环。
    if (this.backgroundSpeechActive) {
      this.explicitPauseInFlight = true;
      this.cancelBackgroundSpeech();
      return;
    }
    // 同一句暂停指令的 ASR `partial` 可能抢先完成了早段普通打断；若 `sentence` /
    // `utterance` 在短时间窗内确认是显式暂停，补写 `explicitPause: true` 升格。
    const recent = this.lastCancelledInFlight;
    this.lastCancelledInFlight = null;
    if (recent !== null && !this.state.disposed) {
      const elapsed = this.now() - recent.atMs;
      if (elapsed >= 0 && elapsed <= PARTIAL_PAUSE_PROMOTE_WINDOW_MS) {
        try {
          const current = this.announcementOutbox.get(recent.announceId);
          if (current !== undefined && current.status === 'pending') {
            const promoted = this.announcementOutbox.recordAttempt(recent.announceId, {
              kind: 'interrupted',
              progress: recent.progress,
              spokenText: recent.spokenText,
              remainingText: recent.remainingText,
              explicitPause: true,
            });
            this.syncPartialNotes();
            if (promoted.status === 'partially_delivered') {
              this.projectAnnouncementSettlement(recent.item, promoted, 'interrupted');
            }
          }
        } catch (error) {
          this.writeLog(
            `  播报    暂停补升格失败 ${recent.announceId}（${describeError(error)}）`,
          );
        }
      }
    }
    this.cancelBackgroundSpeech();
  }

  /**
   * Outbox 是否存在可续播的 `partially_delivered` 公告。
   *
   * `auto`（追问后自动续播）只认未被更新播报降级的条目；`explicit`（用户明说
   * 「继续」）允许回退到最新一条已降级的部分投递 —— 用户已经追问了，旧尾段
   * 也比什么都不说强。
   */
  hasResumablePartial(mode: 'explicit' | 'auto' = 'explicit'): boolean {
    if (this.state.disposed) return false;
    return this.pickResumablePartial(mode) !== undefined;
  }

  /** 显式将可续播的 `partially_delivered` 公告迁回 `pending` 并重新投递入队。 */
  resumePartialAnnouncement(reason = 'user_resume'): PersistedAnnouncement | null {
    return this.resumeAnnouncement('explicit', reason);
  }

  /** 追问轮正常收尾后，自动将最新非降级 `partially_delivered` 公告迁回 `pending` 并入队。 */
  resumeAfterInquiry(): PersistedAnnouncement | null {
    return this.resumeAnnouncement('auto', 'inquiry_resume');
  }

  /**
   * 选一条可续播的部分投递（`listPartialNotes()` 已按时间升序、最多两条）。
   *
   * 从最新往回找第一条「没有被更新播报盖过」的；全被盖过时只有显式续播允许
   * 回退到最新那条，自动续播放弃 —— 旧尾段不该在新结论之后自己冒出来。
   */
  private pickResumablePartial(mode: 'explicit' | 'auto'): PersistedAnnouncement | undefined {
    let partials: readonly PersistedAnnouncement[] = [];
    let allAnnouncements: readonly PersistedAnnouncement[] = [];
    try {
      partials = this.announcementOutbox.listPartialNotes();
      allAnnouncements = this.announcementOutbox.listAll();
    } catch (error) {
      this.writeLog(`  播报    读取可续播部分投递失败（${describeError(error)}）`);
      return undefined;
    }
    const eligible = partials.filter((announcement) =>
      announcement.status === 'partially_delivered'
      && (announcement.remainingText ?? announcement.payload.speech).trim() !== '');
    if (eligible.length === 0) return undefined;
    for (let index = eligible.length - 1; index >= 0; index -= 1) {
      const candidate = eligible[index];
      if (candidate === undefined) continue;
      if (!hasNewerAnnouncement(candidate, allAnnouncements)) return candidate;
    }
    return mode === 'explicit' ? eligible.at(-1) : undefined;
  }

  private rememberResumeHeard(announceId: string, heardPrefix: string, resumeHeard: string): void {
    const key = `${announceId}\u0000${heardPrefix}`;
    this.resumeHeardByPrefix.delete(key);
    this.resumeHeardByPrefix.set(key, resumeHeard);
    while (this.resumeHeardByPrefix.size > 64) {
      const oldest = this.resumeHeardByPrefix.keys().next().value;
      if (oldest === undefined) break;
      this.resumeHeardByPrefix.delete(oldest);
    }
  }

  /** 续播提示词的「已听到」：逐次打断各自取整句回退结果（缺失则用原估算前缀），再按原规则累计。 */
  private heardForResumePrompt(announcement: PersistedAnnouncement): string {
    return collectAlreadyHeard(announcement.attempts.map((record) => {
      const outcome = record.outcome;
      if (outcome.kind !== 'interrupted' || typeof outcome.spokenText !== 'string') return record;
      const adjusted = this.resumeHeardByPrefix.get(`${announcement.announceId}\u0000${outcome.spokenText}`);
      return adjusted === undefined ? record : { ...record, outcome: { ...outcome, spokenText: adjusted } };
    }));
  }

  /**
   * `partially_delivered → pending` 的唯一迁移口：先写 Outbox，再把
   * `announce.resumed` 投影进 `LiveSessionState`、刷新注记，最后重新入队。
   *
   * 条目已核销 / 已作废 / 已回到 `pending` 时天然幂等，返回 `null`。
   */
  private resumeAnnouncement(
    mode: 'explicit' | 'auto',
    reason: string,
  ): PersistedAnnouncement | null {
    if (this.state.disposed) return null;
    this.lastCancelledInFlight = null;
    // 在途播报尚未落盘成 `partially_delivered` 时，追问自动续播直接挂起给当前在途项，
    // 避免被更早一条历史部分播报抢走并导致本次被打断的公告滞留。
    if (mode === 'auto' && this.backgroundSpeechActive && !this.explicitPauseInFlight) {
      if (this.pendingResumeAfterSettle === null) {
        this.pendingResumeAfterSettle = { mode, reason };
      }
      return null;
    }
    const target = this.pickResumablePartial(mode);
    if (target === undefined) {
      // 在途播报尚未落盘成 `partially_delivered`：挂起一次续播意图。
      // - 显式暂停中的「继续」必须等暂停落地后执行（显式优先级最高）；
      // - 追问先收尾时，只有非显式暂停才挂 `auto`，且已有显式挂起时不覆盖。
      if (this.backgroundSpeechActive) {
        if (mode === 'explicit' && this.explicitPauseInFlight) {
          this.pendingResumeAfterSettle = { mode, reason };
        } else if (
          mode === 'auto'
          && !this.explicitPauseInFlight
          && this.pendingResumeAfterSettle === null
        ) {
          this.pendingResumeAfterSettle = { mode, reason };
        }
      }
      return null;
    }
    let resumed: PersistedAnnouncement;
    try {
      resumed = this.announcementOutbox.recordAttempt(target.announceId, { kind: 'resumed', reason });
    } catch (error) {
      this.writeLog(`  播报    续播迁移失败 ${target.announceId}（${describeError(error)}）`);
      return null;
    }
    if (resumed.status !== 'pending') return null;
    for (const ref of resumed.sourceRefs) {
      this.apply({
        type: 'announce.resumed',
        announceId: resumed.announceId,
        sourceRefs: resumed.sourceRefs,
        taskId: ref.taskId,
        attemptId: ref.attemptId,
      });
    }
    this.syncPartialNotes();
    this.commitReport(this.buildResumedReport(resumed));
    return resumed;
  }

  /** 续播条目 → 播报队列的汇报形状；正文只取剩余内容，绝不重念全文。 */
  private buildResumedReport(resumed: PersistedAnnouncement): BackgroundTaskReport {
    const firstRef = resumed.sourceRefs[0];
    const task = firstRef === undefined ? undefined : this.state.tasks[firstRef.taskId];
    const remaining = resumed.remainingText?.trim() || resumed.payload.speech;
    return {
      taskId: firstRef?.taskId ?? resumed.announceId,
      announceId: resumed.announceId,
      ...(firstRef === undefined ? {} : { attemptId: firstRef.attemptId }),
      ...(resumed.sourceRefs.length === 0 ? {} : { sourceRefs: resumed.sourceRefs }),
      source: task?.source ?? 'dsh_background',
      query: resumed.payload.query ?? task?.query ?? '',
      summary: remaining,
      // U4-S5：续播条目必须排到普通待播之前（但让位于未过期优先门控）。
      resumeFront: true,
      ...(resumed.payload.verbatimRequired === true ? { verbatim: remaining } : {}),
      ...(resumed.payload.emotion === undefined ? {} : { emotion: resumed.payload.emotion }),
      ...(resumed.payload.needsConfirm === undefined
        ? {}
        : { needsConfirm: resumed.payload.needsConfirm }),
    };
  }

  /**
   * 前台路径（本轮回复、兜底、播报等）的取消信号：与 `dispose()` 合并，
   * 释放时立刻中止。后台总线工人**不并**这一路：已接受的任务只跟随总线
   * 自己的中止信号（R3.3 / S15.3），不被 `dispose()` 误杀。
   */
  private bindDisposeSignal(signal: AbortSignal): AbortSignal {
    return AbortSignal.any([this.disposeController.signal, signal]);
  }

  dispose(): void {
    if (this.state.disposed) return;
    this.abortControlSpeculation();
    this.apply({ type: 'session.disposed' });
    this.disposeController.abort('disposed');
    this.foregroundActive = false;
    this.activeForegroundTicket = null;
    this.lastCancelledInFlight = null;
    this.pendingResumeAfterSettle = null;
    // 播报优先级门控只属于本会话，绝不跨会话泄漏。
    this.priorityController = null;
    // 宿主槽是进程级的：dispose 后迟到的回调必须断在总线之外，不能把
    // 结果或播报再写进已关闭的账本/连接（ADR-0006 的持久回调语义与资源释放）。
    this.inner.setAnnouncer?.(null);
    this.inner.setNativeSettledHandler?.(null);
    this.inner.setNativeCancelledHandler?.(null);
    this.inner.setNativeProgressHandler?.(null);
    this.unsubscribeLedger();
    this.deliveryBinder.clearAll();
    this.bus.dispose();
    this.pendingReports.clear();
  }

  /**
   * 插话只停前台正在说的这句。`'delegated'` / `'superseded'` 是这句还没播，
   * 从服务端历史里丢掉。两条都不碰后台总线：用户没说「别查了」，答应的结果还要说。
   */
  private abortLane(reason: 'delegated' | 'superseded' | 'barge_in'): void {
    if (reason === 'barge_in') {
      this.audioLane?.interrupt?.();
      return;
    }
    this.audioLane?.discard?.();
  }

  private apply(event: LiveSessionEvent): void {
    const reduced = reduceLiveSession(this.state, event);
    this.state = reduced.state;
    for (const effect of reduced.effects) this.runEffect(effect);
  }

  private runEffect(effect: LiveSessionEffect): void {
    switch (effect.type) {
      case 'send_tool_output':
        try {
          this.audioLane?.sendFunctionCallOutput?.(effect.callId, effect.output);
        } catch (error) {
          this.writeLog(`  工具    回执投递失败 ${effect.callId}（${describeError(error)}）`);
        }
        return;
      case 'delete_omni_items': {
        const fresh = effect.itemIds.filter((id) => id !== '');
        if (fresh.length === 0) return;
        try {
          this.audioLane?.deleteItems?.(fresh);
        } catch (error) {
          this.writeLog(`  删除    失败（${describeError(error)}）`);
        }
        return;
      }
      case 'sync_omni_snapshot':
        this.sendSnapshot(effect.snapshot);
        return;
      case 'emit_ui_asr_replace':
        // 纠偏字幕已经附在 deliver_report 上，交给 taskReporter，这里不再单发。
        return;
      case 'deliver_report':
        this.commitReport(this.reportForDelivery(effect));
        // 新汇报已交给前台/播报队列：按 Outbox 事实降级旧注记并刷新单槽。
        this.syncPartialNotes();
        return;
      default: {
        const neverEffect: never = effect;
        return neverEffect;
      }
    }
  }

  /**
   * 一次汇报补投尝试：`taskReporter` / `announcer` 是外部回调，仍可能同步抛错。
   * 只补待投表里的项，成功后 `commitReport` 自己删除，不会重复。
   */
  private flushPendingReports(): void {
    if (this.state.disposed || this.pendingReports.size === 0) return;
    for (const report of [...this.pendingReports.values()]) {
      this.commitReport(report);
    }
  }

  /**
   * 单槽快照的唯一发送边界。同步抛错只写日志吞掉：同一批的 `deliver_report`
   * 或其它 effect 必须继续执行；这里绝不重放、绝不阻塞。
   */
  private sendSnapshot(snapshot: string): void {
    if (this.state.disposed) return;
    try {
      this.audioLane?.updateDynamicContext?.(snapshot);
    } catch (error) {
      this.writeLog(`  快照    投递失败（${describeError(error)}）`);
    }
  }

  /**
   * TB-H1.1：投影已是 completed/failed 终态、但尚无正文（`delivered === 'awaiting_speech'`），
   * 而同一 attempt 的 Outbox 汇报随后到达。
   *
   * 执行终态不改写；正文经 `task.speech_ready` 交给 reducer，把投递推进到
   * `pending` 并走正常播报口。正常路径的 lifecycle 已经带 report
   * （`delivered: pending`），那里仍由状态机去重，不会二次出声。
   */
  private isTerminalProjectionAwaitingSpeech(report: BackgroundTaskReport): boolean {
    if (report.announceId === undefined || report.announceId === '') return false;
    const task = this.state.tasks[report.taskId];
    if (task === undefined) return false;
    if (task.state !== 'completed' && task.state !== 'failed') return false;
    if (task.delivered !== 'awaiting_speech') return false;
    const incoming = readAttemptRef(report);
    if (incoming === null) return false;
    const stored = readAttemptRef(task);
    return stored !== null && sameAttemptRef(stored, incoming);
  }

  /** 汇报投递失败留在待补投里；成功一次后同 taskId 不再重复。 */
  private commitReport(report: BackgroundTaskReport): void {
    if (this.state.disposed) return;
    const key = report.announceId ?? report.taskId;
    const pending = this.pendingReports.get(key) ?? report;
    try {
      this.deliverReport(pending);
      this.pendingReports.delete(key);
    } catch (error) {
      this.pendingReports.set(key, pending);
      this.writeLog(`  汇报    投递失败 ${key}（${describeError(error)}），留待下一次意图补投`);
    }
  }

  /**
   * 新车道没有旧连接的控制面上下文：把当前代际的 desired 快照对齐一次。
   * 文本和旧车道最后发的一样也要发 —— 收下的是**另一条连接**。
   */
  private syncDesiredSnapshot(): void {
    if (this.state.disposed) return;
    this.sendSnapshot(this.state.lastSnapshot);
  }

  private reportForDelivery(
    effect: Extract<LiveSessionEffect, { type: 'deliver_report' }>,
  ): BackgroundTaskReport {
    const patch: {
      turnNo?: number;
      canonicalUser?: string;
      previousUserText?: string;
    } = {};
    if (effect.turnNo !== undefined) patch.turnNo = effect.turnNo;
    if (effect.canonicalUser !== undefined) patch.canonicalUser = effect.canonicalUser;
    if (effect.previousUserText !== undefined) patch.previousUserText = effect.previousUserText;
    if (
      patch.turnNo === undefined
      && patch.canonicalUser === undefined
      && patch.previousUserText === undefined
    ) {
      return effect.report;
    }
    return { ...effect.report, ...patch };
  }

  /**
   * R4.3：把已提交的 attempt 事件投影进 `LiveSessionStore`。
   *
   * 只读账本、只发 `task.lifecycle`，不写账、不派单、不续作。`attempt.started`
   * 只在同一 `attemptId` 已被投影（`retry_started` 或总线的 `queued`）时推进
   * `running`，避免抢在带 `turnNo` 的 `queued` 之前建一份无 `turnNo` 投影。
   */
  private onLedgerEvents(events: readonly LedgerV2Event[]): void {
    if (this.state.disposed) return;
    for (const event of events) {
      // 仅当取消事件属于当前活跃 attempt 时放行门控，避免重试前的迟到旧 attempt 误放。
      if (
        event.type === 'attempt.cancelled'
        && event.taskId !== undefined
        && this.isCurrentAttemptForTask(event.taskId, event.attemptId)
      ) {
        this.releaseBackgroundTaskPriority(event.taskId);
      }
      if (
        event.type !== 'attempt.retry_started'
        && event.type !== 'attempt.started'
        && event.type !== 'attempt.unknown'
        && event.type !== 'attempt.cancelled'
      ) {
        continue;
      }
      if (event.taskId === undefined || event.attemptId === undefined) continue;
      let persisted: ReturnType<BackgroundTaskLedgerV2['get']>;
      try {
        persisted = this.ledger.get(event.taskId);
      } catch {
        continue;
      }
      if (persisted === undefined) continue;
      if (event.type === 'attempt.retry_started') {
        this.apply({
          type: 'task.lifecycle',
          taskId: event.taskId,
          attemptId: event.attemptId,
          status: 'queued',
          source: persisted.source,
          query: persisted.query,
          silent: persisted.silent,
        });
        continue;
      }
      if (event.type === 'attempt.started') {
        if (this.state.tasks[event.taskId]?.attemptId !== event.attemptId) continue;
        this.apply({
          type: 'task.lifecycle',
          taskId: event.taskId,
          attemptId: event.attemptId,
          status: 'running',
          source: persisted.source,
          query: persisted.query,
          silent: persisted.silent,
        });
        continue;
      }
      if (event.type === 'attempt.unknown') {
        this.apply({
          type: 'task.lifecycle',
          taskId: event.taskId,
          attemptId: event.attemptId,
          status: 'unknown',
          source: persisted.source,
          query: persisted.query,
          silent: persisted.silent,
        });
        continue;
      }
      this.apply({
        type: 'task.lifecycle',
        taskId: event.taskId,
        attemptId: event.attemptId,
        status: 'cancelled',
        source: persisted.source,
        query: persisted.query,
        silent: persisted.silent,
      });
    }
  }

  private onBusLifecycle(ev: BackgroundTaskLifecycleEvent): void {
    // 后台生命周期也是一个新的外部意图：先补投上一批失败的汇报，
    // 再处理这一条（补投自身失败不会挡住下面的状态推进）。
    this.flushPendingReports();
    // 目标失败 / 取消或静默完成（不会再进播报队列）：验证当前 attempt 后释放优先门控。
    // 可汇报任务的普通 completed 仍待调度器播报，这里保留门控直到真正播完或被跳过。
    if (
      (ev.type === 'failed' || ev.type === 'cancelled' || (ev.type === 'completed' && ev.silent === true))
      && this.isCurrentAttemptForTask(ev.taskId, ev.attemptId)
    ) {
      this.releaseBackgroundTaskPriority(ev.taskId);
    }
    const identity = {
      ...(ev.attemptId === undefined ? {} : { attemptId: ev.attemptId }),
    };
    const startedAt = ev.type === 'queued' || ev.type === 'running'
      ? this.ledgerCreatedAt(ev.taskId) ?? this.now()
      : undefined;
    switch (ev.type) {
      case 'label_refined':
        // S3-5：扇出主任务被宿主标签精化后，投影里的查询与播报提示都必须换成
        // 单条目标的新说法；旧 attempt 的迟到精化由 reducer 的身份校验挡掉。
        this.apply({
          type: 'task.query_refined',
          taskId: ev.taskId,
          ...identity,
          query: ev.query,
        });
        return;
      case 'queued':
      case 'upgraded':
      case 'running':
      case 'cancelled':
      case 'unknown':
        // S16.2 / R2-H12：`queued` 只有在该 attempt 仍是账本 activeAttemptId
        // 时才允许重置旧终态投影；旧 attempt 的迟到 queued 一律忽略。
        if (ev.type === 'queued' && !this.queuedMatchesLedgerActiveAttempt(ev)) {
          this.writeLog(
            `  后台    旧 attempt queued 不重置投影 ${ev.taskId}:${ev.attemptId ?? '-'}`,
          );
          return;
        }
        this.apply({
          type: 'task.lifecycle',
          taskId: ev.taskId,
          status: ev.type,
          ...identity,
          ...(ev.turnNo !== undefined ? { turnNo: ev.turnNo } : {}),
          source: ev.source,
          query: ev.query,
          silent: ev.silent,
          ...(startedAt === undefined ? {} : { startedAt }),
        });
        return;
      case 'completed':
        if (ev.report !== undefined) {
          this.apply({
            type: 'task.completed',
            report: this.reportWithLifecycleIdentity(ev.report, identity),
            ...(ev.turnNo !== undefined ? { turnNo: ev.turnNo } : {}),
            ...(ev.report.canonicalUser !== undefined ? { canonicalUser: ev.report.canonicalUser } : {}),
            silent: ev.silent,
          });
          return;
        }
        this.apply({
          type: 'task.completed',
          report: {
            taskId: ev.taskId,
            ...identity,
            source: ev.source,
            query: ev.query,
            summary: '',
          },
          ...(ev.turnNo !== undefined ? { turnNo: ev.turnNo } : {}),
          silent: ev.silent,
          ...(ev.silent !== true ? { awaitingSpeech: true } : {}),
        });
        return;
      case 'failed':
        if (ev.report !== undefined) {
          this.apply({
            type: 'task.failed',
            report: this.reportWithLifecycleIdentity(ev.report, identity),
            ...(ev.turnNo !== undefined ? { turnNo: ev.turnNo } : {}),
          });
          return;
        }
        this.apply({
          type: 'task.failed',
          report: {
            taskId: ev.taskId,
            ...identity,
            source: ev.source,
            query: ev.query,
            summary: '',
          },
          ...(ev.turnNo !== undefined ? { turnNo: ev.turnNo } : {}),
          silent: ev.silent,
          ...(ev.silent !== true ? { awaitingSpeech: true } : {}),
        });
        return;
      default: {
        const neverEv: never = ev;
        return neverEv;
      }
    }
  }

  /** 账本里的任务创建时刻；读不到就不伪造，交给后续事件再补。 */
  private ledgerCreatedAt(taskId: string): number | undefined {
    try {
      const task = this.ledger.get(taskId);
      return task?.createdAtMs;
    } catch {
      return undefined;
    }
  }

  /**
   * S16.2：Live 没有公开的生命周期重放入口，因此以账本当前 activeAttemptId
   * 作为「这次 queued 是否属于新 attempt」的判据。无身份保持旧行为。
   */
  private queuedMatchesLedgerActiveAttempt(
    ev: Extract<BackgroundTaskLifecycleEvent, { type: 'queued' }>,
  ): boolean {
    const ledger = this.ledger;
    if (ev.attemptId === undefined) return true;
    let persisted: ReturnType<BackgroundTaskLedgerV2['get']> = undefined;
    try {
      persisted = ledger.get(ev.taskId);
    } catch {
      return true;
    }
    if (persisted === undefined) return true;
    return persisted.activeAttemptId === ev.attemptId;
  }

  /** 生命周期是当前 attempt 的身份源；report 缺身份时由它补齐。 */
  private reportWithLifecycleIdentity(
    report: BackgroundTaskReport,
    identity: { readonly attemptId?: string },
  ): BackgroundTaskReport {
    if (identity.attemptId === undefined) return report;
    return { ...report, ...identity };
  }

  private deliverReport(report: BackgroundTaskReport): void {
    const reporter = this.taskReporter;
    if (reporter !== null) {
      reporter(report);
      return;
    }
    // 没有 taskReporter 时走 announcer：投递身份的整份 meta 必须一起穿透，
    // 否则宿主只能按文本猜归属，续播/结算会退化成第二个来源不明的公告。
    const meta: AnnounceMeta = {
      ...(report.taskId === '' ? {} : { taskId: report.taskId }),
      ...(report.attemptId === undefined ? {} : { attemptId: report.attemptId }),
      ...(report.announceId === undefined ? {} : { announceId: report.announceId }),
      ...(report.sourceRefs === undefined ? {} : { sourceRefs: report.sourceRefs }),
    };
    const hasMeta = Object.keys(meta).length > 0;
    this.announcer?.(report.summary, report.emotion, hasMeta ? meta : undefined);
  }

  /**
   * 全量取消，并汇总「取消前后每条活跃任务的真实结局」。
   *
   * 回执不能只说「都停掉了」：`bus.cancelAll` 只返回是否至少取消了一条，
   * 账本/宿主可能拒绝其中某几条。取消前先快照活跃可汇报任务，取消后逐条读
   * 账本当前 attempt 的真实状态；任何一条仍是活跃态就算 `rejected`。
   */
  private cancelReportable(): {
    readonly handled: boolean;
    readonly outcomes: readonly LiveCancelOutcomeView[];
    readonly remainingActive: readonly { readonly taskId: string; readonly query: string }[];
    readonly hasRejected: boolean;
  } {
    return this.withDeferredPriorityRelease(() => {
      this.lastCancelledInFlight = null;
      this.pendingResumeAfterSettle = null;
      const beforeActive = this.activeCancelCandidates();
      const phaseAPending = this.listPhaseAPendingTasks();
      const cancelled = this.bus.cancelAll('user_cancel');
      const hostBusy = this.inner.hasActiveBackgroundWork?.() === true;
      const pending = this.hasPendingAnnouncements();
      // 只剩部分投递、没有活跃任务也没有待播条目时，用户这句「算了/取消」仍是
      // 对它有效的作废指令：不清掉注记，稍后自动续播还会把旧尾段念出来。
      const partials = this.listAllPartialAnnouncements();
      if (
        !cancelled
        && !hostBusy
        && !pending
        && partials.length === 0
        && beforeActive.length === 0
        && phaseAPending.length === 0
      ) {
        this.releaseBackgroundTaskPriority();
        return { handled: false, outcomes: [], remainingActive: [], hasRejected: false };
      }
      // 不再补一条 `task.cancelled_all`：`bus.cancelAll` 已对每条在账本确认取消的
      // 任务精确发送逐条 cancelled 生命周期；一刀切会把同批中被账本拒绝取消的
      // 其他任务误标为 cancelled。
      let dismissed: readonly PersistedAnnouncement[] = [];
      try {
        dismissed = this.announcementOutbox.dismissPending('user_cancel');
      } catch (error) {
        this.writeLog(`  播报    取消待播失败（${describeError(error)}）`);
      }
      for (const announcement of dismissed) {
        this.projectAnnouncementSettlement(
          {
            announceId: announcement.announceId,
            sourceRefs: announcement.sourceRefs,
            ...(queryOfAnnouncement(announcement) === undefined
              ? {}
              : { query: queryOfAnnouncement(announcement) }),
          },
          announcement,
          'dropped',
        );
      }
      for (const announcement of partials) {
        try {
          const current = this.announcementOutbox.get(announcement.announceId);
          if (current === undefined || current.status !== 'partially_delivered') continue;
          this.announcementOutbox.recordAttempt(announcement.announceId, {
            kind: 'dismissed',
            reason: 'user_cancel',
          });
        } catch (error) {
          this.writeLog(
            `  播报    取消部分播报失败 ${announcement.announceId}（${describeError(error)}）`,
          );
        }
      }
      // 执行已终态、正文仍在 Phase A 的独占待播义务同样必须在全量取消里收口；
      // 迟到的 Phase B 因此只会命中已 dismissed 的公告，不会补播已取消的结论。
      for (const entry of phaseAPending) {
        this.dismissPhaseAPendingSpeech(
          entry.task.taskId,
          'user_cancel',
          entry.attempt.attemptId,
        );
      }
      this.syncPartialNotes();
      let hostCancelError: string | undefined;
      if (!cancelled && hostBusy) {
        try {
          this.inner.cancelTurn?.();
        } catch (error) {
          hostCancelError = describeError(error);
          this.writeLog(`  后台    宿主全量取消失败（${hostCancelError}）`);
        }
      }
      // 待播公告与总线取消全部收口后再统一清空优先门控，绝不在 Outbox dismiss 之前抢跑 flush。
      this.releaseBackgroundTaskPriority();
      const outcomes: LiveCancelOutcomeView[] = beforeActive.map((task) =>
        this.cancelOutcomeFor(task.taskId, task.query));
      if (hostCancelError !== undefined && outcomes.length === 0) {
        outcomes.push({
          taskId: 'host_background',
          query: '后台任务',
          status: 'rejected',
          reason: hostCancelError,
        });
      }
      const remainingActive = this.activeCancelCandidates()
        .map(({ taskId, query }) => ({ taskId, query }));
      return {
        handled: true,
        outcomes,
        remainingActive,
        // 只要有活跃任务不是真正 `cancelled`（含 rejected / already_completed / already_failed），
        // 就必须逐项如实回执，绝不笼统声称「已停掉」。
        hasRejected: outcomes.some((outcome) => outcome.status !== 'cancelled'),
      };
    });
  }

  /** 取消后按账本当前 attempt 的实际状态收一条回执视图。 */
  private cancelOutcomeFor(taskId: string, query: string): LiveCancelOutcomeView {
    let state: PersistedAttemptV2['state'] | undefined;
    try {
      const task = this.ledger.get(taskId);
      state = task?.attempts
        .find((attempt) => attempt.attemptId === task.activeAttemptId)?.state;
    } catch (error) {
      this.writeLog(`  后台    读取取消结局失败 ${taskId}（${describeError(error)}）`);
      state = undefined;
    }
    switch (state) {
      case 'cancelled':
        return { taskId, query, status: 'cancelled' };
      case 'completed':
        return { taskId, query, status: 'already_completed' };
      case 'failed':
        return { taskId, query, status: 'already_failed' };
      default:
        // queued / running / unknown（或账本暂无记录）都表示这条并没有真的停下。
        return { taskId, query, status: 'rejected' };
    }
  }

  private hasPendingAnnouncements(): boolean {
    try {
      return this.announcementOutbox.listPending().length > 0;
    } catch {
      return false;
    }
  }

  /** 是否还有未核销的部分投递（显式取消也必须能作废它们）。 */
  private hasPartialAnnouncements(): boolean {
    return this.listAllPartialAnnouncements().length > 0;
  }

  private listAllPartialAnnouncements(): readonly PersistedAnnouncement[] {
    try {
      return this.announcementOutbox.listAll()
        .filter((announcement) => announcement.status === 'partially_delivered');
    } catch (error) {
      this.writeLog(`  播报    列举部分播报失败（${describeError(error)}）`);
      return [];
    }
  }

  /** Phase A 待播任务的展示/回执查询：精化查询优先，其次结果查询、投影与账本原句。 */
  private phaseAQueryFor(task: PersistedBackgroundTaskV2, attempt: PersistedAttemptV2): string {
    return attempt.binding?.refinedQuery?.trim()
      || attempt.result?.query?.trim()
      || this.state.tasks[task.taskId]?.query?.trim()
      || task.query.trim();
  }

  /**
   * 列出仍背负 Phase A 待播义务的任务（非静默）。
   *
   * 判据唯一取账本 {@link isAttemptSpeechPending}：这些任务已完成执行但正文还没
   * 进入 Outbox，控制面与无路由器回退都必须把它们当作可播候选，否则用户点名
   * 「先播那条」时会找不到目标。
   */
  private listPhaseAPendingTasks(): Array<{
    readonly task: PersistedBackgroundTaskV2;
    readonly attempt: PersistedAttemptV2;
  }> {
    const pending: Array<{
      readonly task: PersistedBackgroundTaskV2;
      readonly attempt: PersistedAttemptV2;
    }> = [];
    let tasks: readonly PersistedBackgroundTaskV2[] = [];
    try {
      tasks = this.ledger.list();
    } catch (error) {
      this.writeLog(`  后台    列举 Phase A 待播任务失败（${describeError(error)}）`);
      return pending;
    }
    for (const task of tasks) {
      if (task.silent || task.source === 'memory_silent') continue;
      const attempt = task.attempts.find((entry) => entry.attemptId === task.activeAttemptId);
      if (attempt === undefined) continue;
      try {
        if (isAttemptSpeechPending(task, attempt, this.ledger.processEpoch)) {
          pending.push({ task, attempt });
        }
      } catch (error) {
        this.writeLog(`  后台    读取 Phase A 待播状态失败 ${task.taskId}（${describeError(error)}）`);
      }
    }
    return pending;
  }

  /** 总线拒绝（队列满/已释放）或句柄已取消：这一笔不能写进 Live 账本。 */
  private isRejectedHandle(handle: BackgroundTaskHandle): boolean {
    return handle.accepted === false || handle.state() === 'cancelled';
  }

  /** 工具调用被拒也要闭环：回明确的 busy 回执，等 Omni 自己决定怎么跟用户说。 */
  private rejectToolCallOutput(callId: string | null | undefined): void {
    if (this.state.disposed || typeof callId !== 'string' || callId === '') return;
    try {
      this.audioLane?.sendFunctionCallOutput?.(callId, BUSY_TOOL_OUTPUT);
    } catch (error) {
      this.writeLog(`  工具    回执投递失败 ${callId}（${describeError(error)}）`);
    }
  }

  /**
   * 在 `dispatch` 里就把后台注记拼好。工人要晚一个微任务才开跑，
   * 而这一轮的 `turn.delegated` / `turn.early_guarded` 会在返回后立刻写进状态。
   * 注记若拖到执行时再读，正在派的这一轮会被当成前文。
   */
  private dispatchTracked(
    req: BackgroundTaskRequest,
    delegateHint?: string,
    asrCandidates?: readonly AsrCommitCandidate[],
  ): ReturnType<BackgroundTaskBus['dispatch']> {
    const silent = req.silent === true || req.source === 'memory_silent';
    // 非静默任务在派发这一刻冻结上下文；排队期间新增的对话不改写它。
    const asrContext = silent ? undefined : this.freezeAsrContext(req.query);
    const note = appendPreCommitCandidates(req.note, asrCandidates);
    return this.bus.dispatch({
      ...req,
      note: this.composeBackendNote(this.backendDirective, note, req.query, delegateHint),
      ...(asrContext === undefined ? {} : { asrContext }),
    });
  }

  /**
   * 派发时刻冻结的精转上下文：已确认热词 + 当前任务相关的已核实实体。
   *
   * 只按空白/换行去重后拼接，**绝不调用 `recentDialogNote()`** —— 那条路会带进
   * 未纠错的 `rawAsr`，后台工人晚一个微任务再读还会漂移，正是要斩断的错字正反馈。
   */
  private freezeAsrContext(query: string): string {
    const terms: string[] = [];
    const seen = new Set<string>();
    const projected = projectVerifiedAsrTerms(this.state, query);
    for (const chunk of [this.refineHotwords, projected]) {
      for (const raw of chunk.split(/\s+/u)) {
        const term = raw.trim();
        if (term === '' || seen.has(term)) continue;
        seen.add(term);
        terms.push(term);
      }
    }
    if (terms.length === 0) return '';
    let used = 0;
    const kept: string[] = [];
    for (const term of terms) {
      const chars = [...term];
      const need = chars.length + (kept.length === 0 ? 0 : 1);
      if (used + need > ASR_CONTEXT_MAX_CHARS) {
        const room = ASR_CONTEXT_MAX_CHARS - used - (kept.length === 0 ? 0 : 1);
        if (kept.length === 0 && room > 0) kept.push(chars.slice(0, room).join(''));
        break;
      }
      kept.push(term);
      used += need;
    }
    return kept.join(' ');
  }

  private composeBackendNote(
    directive: string,
    note: string | undefined,
    query: string,
    delegateHint?: string,
  ): string {
    const parts: string[] = [directive];
    const memory = this.readMemory(query);
    if (memory !== '') parts.push(memory);
    const recent = this.recentDialogNote();
    if (recent !== '') parts.push(recent);
    if (delegateHint !== undefined && delegateHint.trim() !== '') parts.push(delegateHint);
    if (note !== undefined && note.trim() !== '') parts.push(note);
    return parts.join('\n\n');
  }

  /** 最近四轮有内容的前台对话。空轮跳过；被打断的那句在米馍行末尾标明。 */
  private recentDialogNote(): string {
    return projectDshRecentDialog(this.state, 4);
  }

  /**
   * 委派前的整句高精度重转。只做加法：没有 PCM、精转关、空串、与流式一致
   * 都原样返回；失败由 `AsrRefiner` 自己收成 `null`，绝不阻断委派。
   */
  private async refineForBackend(
    query: string,
    pcm: Buffer | undefined,
    note: string | undefined,
    frozenAsrContext?: string,
    signal?: AbortSignal,
  ): Promise<{ readonly query: string; readonly note: string | undefined; readonly refined: boolean }> {
    const refiner = this.refineAsr;
    if (pcm === undefined || refiner === null) {
      return { query, note, refined: false };
    }
    const text = await refiner({
      pcm,
      streamingText: query,
      ...(frozenAsrContext === undefined || frozenAsrContext === ''
        ? {}
        : { context: frozenAsrContext }),
      ...(signal === undefined ? {} : { signal }),
    });
    if (text === null) {
      return { query, note, refined: false };
    }
    const refinedText = text.trim();
    if (refinedText === '' || refinedText === query.trim()) {
      return { query, note, refined: false };
    }
    this.writeLog(`  精转    ${JSON.stringify(query)} → ${JSON.stringify(refinedText)}`);
    try {
      this.onAsrRefined?.(refinedText, query);
    } catch {
      // 浮层回调异常不能阻断后台委派
    }
    return { query: refinedText, note: appendStreamingReference(note, query), refined: true };
  }

  private readMemory(query: string): string {
    if (this.memory === undefined) return '';
    try {
      return this.memory(query).trim();
    } catch (err) {
      this.writeLog(`  直播    记忆摘要读失败：${err instanceof Error ? err.message : String(err)}`);
      return '';
    }
  }

  private remember(
    turn: TurnInput,
    speech: string,
    lane: 'live' | 'dsh',
    extra?: RecordedExtra,
  ): void {
    const ticket = turn.ticket;
    const audioConfirmed = extra?.audioConfirmed !== false;
    // 只记事实：前台说了什么由数据面投影，**绝不**据此推进 Outbox 投递状态。
    // 投递状态只能由有明确投递身份的播放结算或显式用户控制事件推进（ADR-0011）。
    this.apply({
      type: 'turn.recorded',
      turnNo: turn.no,
      rawAsr: turn.text,
      lane,
      assistantSpoken: speech,
      endedAtMs: this.now(),
      ...(ticket === undefined ? {} : { ticket: { no: ticket.no, gen: ticket.gen } }),
      ...(extra?.omniUserItemId !== undefined ? { omniUserItemId: extra.omniUserItemId } : {}),
      ...(extra?.omniAssistantItemIds !== undefined ? { omniAssistantItemIds: extra.omniAssistantItemIds } : {}),
      ...(extra?.toolCallId !== undefined ? { toolCallId: extra.toolCallId } : {}),
      ...(extra?.taskId !== undefined ? { taskId: extra.taskId } : {}),
      ...(audioConfirmed ? {} : { audioConfirmed: false }),
    });
  }

  /** 轮末再读一次 Omni 项。空的 `callId` 不写，免得把委派时已经记下的盖掉。 */
  private recordedExtra(answer: AgentAudioAnswer | null, taskId: string | undefined): RecordedExtra | undefined {
    const callId = answer?.delegateCallId?.() ?? null;
    const hasCall = typeof callId === 'string' && callId !== '';
    if (answer === null && taskId === undefined && !hasCall) return undefined;
    const userItemId = answer === null ? undefined : (answer.userItemId?.() ?? null);
    const assistantItemIds = answer === null ? undefined : (answer.assistantItemIds?.() ?? []);
    return {
      ...(userItemId !== undefined ? { omniUserItemId: userItemId } : {}),
      ...(assistantItemIds !== undefined ? { omniAssistantItemIds: assistantItemIds } : {}),
      ...(hasCall ? { toolCallId: callId } : {}),
      ...(taskId !== undefined ? { taskId } : {}),
    };
  }

  private async askForeground(
    text: string,
    image: AgentImage | undefined,
    note: string | undefined,
    turn: TurnContext | undefined,
  ): Promise<AgentReplyView> {
    if (this.state.disposed) return { text: '', speech: '' };
    this.foregroundActive = true;
    this.activeForegroundTicket = turn?.ticket ?? null;
    try {
      const reply = await this.inner.reply(text, image, note, turn);
      if (this.state.disposed) return { text: '', speech: '' };
      return reply;
    } finally {
      this.foregroundActive = false;
      this.activeForegroundTicket = null;
    }
  }

  /**
   * 用提示词排队让 omni 自己说一句（绝不调外部 TTS）。
   *
   * 优先走 `lane.enqueueSpeech`（在 `discard()` 刚发 cancel 还在等 `response.done`
   * 时自动排进 FIFO 队列）；测试假车道只实现 `speakFromText` 时兼容走它。
   *
   * `suppressZeroAudioText` 为真时，整段确认零 PCM 就不外放 transcript：
   * 避免空 `done` 之前把澄清文本泄进前台事件流。缺省 `false` 保持旧调用不变。
   */
  private async *speakViaOmni(
    prompt: string,
    signal: AbortSignal,
    kind: 'ack' | 'announce',
    query?: string,
    suppressZeroAudioText = false,
  ): AsyncGenerator<
    EngineEvent,
    { readonly spokenBytes: number; readonly spokenText: string; readonly audioComplete: boolean }
  > {
    if (signal.aborted || prompt.trim() === '') {
      return { spokenBytes: 0, spokenText: '', audioComplete: false };
    }

    const lane = this.audioLane;
    if (lane === null) {
      return { spokenBytes: 0, spokenText: '', audioComplete: false };
    }
    const answer: (AgentAudioAnswer & { interrupt?(): void }) | null = typeof lane.enqueueSpeech === 'function'
      ? lane.enqueueSpeech(prompt, { kind, ...(query === undefined ? {} : { query }) })
      : (lane.canSpeakBackground?.() !== false
        ? lane.speakFromText?.(prompt, query === undefined ? undefined : { query }) ?? null
        : null);
    if (answer === null) {
      return { spokenBytes: 0, spokenText: '', audioComplete: false };
    }

    const gate = createAbortGate(signal);
    const iter = answer.chunks[Symbol.asyncIterator]();
    let spokenBytes = 0;
    let said = 0;
    try {
      for (;;) {
        if (signal.aborted) {
          answer.interrupt?.();
          return { spokenBytes, spokenText: answer.transcript(), audioComplete: false };
        }
        const step = iter.next();
        const winner = await Promise.race([step, gate.done]);
        if (winner === undefined || signal.aborted) {
          answer.interrupt?.();
          void Promise.resolve(step).catch(() => {});
          void Promise.resolve(iter.return?.()).catch(() => {});
          return { spokenBytes, spokenText: answer.transcript(), audioComplete: false };
        }
        if (winner.done === true) {
          break;
        }
        spokenBytes += winner.value.byteLength;
        yield {
          type: 'audio',
          pcm: winner.value,
          sampleRate: answer.sampleRate,
        };
        const text = answer.transcript();
        if (text.length > said) {
          // 零字节确认不把澄清文本当前台增量泄出去；后续真有音频时再补全量。
          if (!suppressZeroAudioText || spokenBytes > 0) {
            const delta = text.slice(said);
            said = text.length;
            yield { type: 'text', delta };
          }
        }
      }
    } finally {
      gate.cancel();
    }
    const finalText = answer.transcript();
    if (
      finalText.length > said
      && !signal.aborted
      && !(suppressZeroAudioText && spokenBytes === 0)
    ) {
      yield { type: 'text', delta: finalText.slice(said) };
    }
    return {
      spokenBytes,
      spokenText: finalText,
      // fail-closed：只有流自然走完、未被中止、车道未取消，且真的出过音频。
      audioComplete: !signal.aborted
        && spokenBytes > 0
        && answer.wasCancelled?.() !== true,
    };
  }

  private async *speakAck(
    turn: TurnInput,
    signal: AbortSignal,
    kind: LiveAckKind,
    meta: MetaEvent,
  ): AsyncGenerator<EngineEvent> {
    yield meta;
    const prompt = buildLiveAckPrompt(kind, turn.text);
    const res = yield* this.speakViaOmni(prompt, signal, 'ack', turn.text);
    if (signal.aborted) return;
    const said = res.spokenText.trim();
    this.remember(turn, said, 'live');
    yield {
      type: 'done',
      fullText: said,
      speech: said,
      ...(res.audioComplete && said !== '' ? { audioComplete: true } : {}),
    };
  }

  private async *fallbackDsh(
    turn: TurnInput,
    signal: AbortSignal,
    meta: MetaEvent,
  ): AsyncGenerator<EngineEvent> {
    if (signal.aborted) return;
    // 进入兜底时就把上下文冻住：同步 dsh 期间用户可能又开口，后台不该跟着漂。
    const asrContext = this.freezeAsrContext(turn.text);
    const noteWithCandidates = appendPreCommitCandidates(turn.note, turn.asrCandidates);
    const refined = await this.refineForBackend(
      turn.text,
      turn.utterancePcm,
      noteWithCandidates,
      asrContext,
      signal,
    );
    if (signal.aborted) return;
    // S5：只在钟点请求上补宿主本地时间；非钟点保持既有 note（含 undefined）原样。
    const note = isClockTimeRequest(refined.query) || isClockTimeRequest(turn.text)
      ? appendHostClockNote(refined.note, formatHostClockNote(this.now()))
      : refined.note;
    const handoffToken = this.bus.beginExternalHandoff();
    let reply: AgentReplyView;
    try {
      reply = await this.askForeground(
        refined.query,
        toAgentImage(turn),
        note,
        turnContext(turn),
      );
      if (signal.aborted) return;
      // S15.2：异步移交先于 yield meta 同步登记进总线/账本，避免生成器挂起期间
      // 宿主回调早到而找不到绑定的 attempt。
      const asyncTargetObserved = hasObservedAsyncDispatches(reply);
      if (asyncTargetObserved) {
        const dshSessionId = this.inner.sessionId;
        this.bus.adoptDispatched(
          {
            turnNo: turn.no,
            source: 'tool_call',
            query: refined.query,
            ...(refined.note === undefined ? {} : { note: refined.note }),
          },
          {
            handoffToken,
            ...(reply.asyncDispatches === undefined || reply.asyncDispatches.length === 0
              ? {}
              : { asyncDispatches: reply.asyncDispatches }),
            ...(reply.asyncTargetId === undefined ? {} : { asyncTargetId: reply.asyncTargetId }),
            ...(reply.asyncChildId === undefined ? {} : { asyncChildId: reply.asyncChildId }),
            ...(reply.asyncParentSessionId === undefined
              ? {}
              : { asyncParentSessionId: reply.asyncParentSessionId }),
            ...(reply.asyncKind === undefined ? {} : { asyncKind: reply.asyncKind }),
            ...(typeof dshSessionId !== 'string' || dshSessionId === ''
              ? {}
              : { asyncDshSessionId: dshSessionId }),
          },
        );
      }
    } finally {
      this.bus.endExternalHandoff(handoffToken);
    }
    if (signal.aborted) return;
    // U4-S4：有有效前景票据时，先按宿主账本反查结构化来源并入队/复用 + 绑定；
    // 本轮是否真的送达只由后续 `reconcileTurnOutcome(settlement)` 的播放事实决定。
    if (turn.ticket !== undefined) {
      this.bindStructuredForegroundReport(turn.ticket, reply);
    }
    // dsh 也是文本 LLM：首 token 延迟是真的，照实透出（`llm.first` / `turn.report`）。
    // omni 直出那条没有这个相位，所以只在这一条兜底路径上补。
    yield reply.firstTokenMs === undefined ? meta : { ...meta, firstTokenMs: reply.firstTokenMs };
    // dsh 已把任务异步移交后台，本轮主对话到此为止：不要拿空文本去播报。
    // 前台用 omni 补一句短回执，账本记成 live（说话的是 omni）。
    if (reply.asyncDispatched === true && reply.speech.trim() === '') {
      const ack = yield* this.speakViaOmni(
        buildLiveAckPrompt('delegate', turn.text),
        signal,
        'ack',
        turn.text,
      );
      if (signal.aborted) return;
      const said = ack.spokenText.trim();
      this.remember(turn, said, 'live');
      yield {
        type: 'done',
        fullText: said,
        speech: said,
        ...(ack.audioComplete && said !== '' ? { audioComplete: true } : {}),
      };
      return;
    }
    // Pure Live 禁止调用外部 TTS：车道若已恢复则尝试让 omni 自己说，否则仅下发文本收尾。
    let spoken: {
      readonly spokenBytes: number;
      readonly spokenText: string;
      readonly audioComplete: boolean;
    } = {
      spokenBytes: 0,
      spokenText: '',
      audioComplete: false,
    };
    if (reply.speech.trim() !== '') {
      const prompt = buildLiveReportPrompt({ query: turn.text, summary: reply.speech });
      spoken = yield* this.speakViaOmni(prompt, signal, 'announce', turn.text);
    }
    if (signal.aborted) return;
    // 零字节（无音频车道或 Omni 未输出音频）说明哥一个字也没听到：照常记入对话账本
    // 与 `lastAnsweredLane = 'dsh'`，但显式标 `audioConfirmed: false`，绝不触发代播核销。
    if (spoken.spokenBytes > 0) {
      this.remember(turn, spoken.spokenText.trim() || reply.speech, 'dsh');
    } else {
      this.remember(turn, reply.speech, 'dsh', { audioConfirmed: false });
    }
    yield {
      type: 'done',
      fullText: reply.text,
      speech: reply.speech,
      ...(spoken.audioComplete && (reply.text.trim() !== '' || reply.speech.trim() !== '')
        ? { audioComplete: true }
        : {}),
    };
  }

  private async *playLive(
    turn: TurnInput,
    signal: AbortSignal,
    guardBackground = false,
  ): AsyncGenerator<EngineEvent> {
    const lane = this.audioLane;
    if (lane === null) return;
    const answer = lane.claim();
    if (answer === null) {
      if (guardBackground) {
        this.writeLog('  直播    守卫轮未能认领活流，改走同步 dsh 兜底');
        yield* this.fallbackDsh(turn, signal, { type: 'meta', path: 'dsh' });
        return;
      }
      yield { type: 'done', fullText: '' };
      return;
    }
    yield* this.finishLive(turn, signal, streamLiveAnswer(answer, signal), guardBackground, answer);
  }

  /** `answerFromText()` 已经拿到活流：事件与 `tool_call` 处理和封段认领同一条。 */
  private async *playTextAnswer(
    turn: TurnInput,
    signal: AbortSignal,
    answer: AgentAudioAnswer,
    guardBackground = false,
  ): AsyncGenerator<EngineEvent> {
    yield* this.finishLive(turn, signal, streamLiveAnswer(answer, signal), guardBackground, answer);
  }

  private async *finishLive(
    turn: TurnInput,
    signal: AbortSignal,
    source: AsyncIterable<EngineEvent>,
    guardBackground = false,
    answer: AgentAudioAnswer | null = null,
  ): AsyncGenerator<EngineEvent> {
    let audioBytes = 0;
    let ackText = '';
    /** 最近一次 `speakViaOmni` 的补句是否完整生成（零音频必为 false） */
    let ackAudioComplete = false;
    let sawDelegate = false;
    // S6-5：这一轮已经用 `cancel_background_task` 处理过取消，守卫轮不得再补派查询。
    let sawCancelTask = false;
    let supplemented = false;
    let linkedTaskId: string | undefined;
    type DelegatePlan = {
      readonly reason: string;
      readonly rewrittenQuery: string | null;
      readonly callId: string | null;
      readonly query: string;
    };

    // 委派只派一次：`sawDelegate` 在查重时立刻置位，即使队列拒绝或句柄已终态淘汰
    // 也不回退 —— 流尾的 `delegate` 因而不会重试，也不会重复发 busy 回执。
    const dispatchDelegate = (input: {
      readonly reason: string;
      readonly rewrittenQuery: string | null;
      readonly callId: string | null;
    }): DelegatePlan | null => {
      if (sawDelegate || sawCancelTask) return null;
      sawDelegate = true;
      // 主查询、播报提示、turn.delegated 共用这一份：用户原话。改写只进注记。
      const query = primaryDelegateQuery(turn.text, input.rewrittenQuery);
      const toolCallId = input.callId ?? answer?.delegateCallId?.() ?? null;
      const handle = this.dispatchTracked({
        turnNo: turn.no,
        source: 'tool_call',
        query,
        note: turn.note,
        ...(turn.utterancePcm === undefined ? {} : { utterancePcm: turn.utterancePcm }),
      }, composeDelegateHint(input.rewrittenQuery ?? '', turn.text), turn.asrCandidates);
      if (this.isRejectedHandle(handle)) {
        this.writeLog('  直播    tool_call 委派被队列拒绝，不写账本，回 busy 工具回执');
        this.rejectToolCallOutput(toolCallId);
        return null;
      }
      // 总线按轮次去重返回了已完成/失败的终态句柄，但该任务已被 64 条终态账本淘汰：
      // 绝不能再发 turn.delegated 重建一个永远等不到结算的 queued 记录。
      const handleState = handle.state();
      if (
        (handleState === 'completed' || handleState === 'failed')
        && this.state.tasks[handle.taskId] === undefined
      ) {
        if (toolCallId !== null && toolCallId !== '') {
          try {
            this.audioLane?.sendFunctionCallOutput?.(
              toolCallId,
              JSON.stringify({ status: 'already_finished', taskId: handle.taskId }),
            );
          } catch (error) {
            this.writeLog(`  工具    回执投递失败 ${toolCallId}（${describeError(error)}）`);
          }
        }
        return null;
      }
      linkedTaskId = handle.taskId;
      this.apply({
        type: 'turn.delegated',
        turnNo: turn.no,
        rawAsr: turn.text,
        query,
        taskId: handle.taskId,
        ...(handle.attemptId === undefined ? {} : { attemptId: handle.attemptId }),
        toolCallId,
        omniUserItemId: answer?.userItemId?.() ?? null,
        omniAssistantItemIds: answer?.assistantItemIds?.() ?? [],
        startedAt: this.now(),
        nowMs: this.now(),
      });
      return {
        reason: input.reason,
        rewrittenQuery: input.rewrittenQuery,
        callId: toolCallId,
        query,
      };
    };

    const emitDelegate = async function* (
      orchestrator: LiveOrchestrator,
      plan: DelegatePlan,
      emitZeroAudioAck: boolean,
    ): AsyncGenerator<EngineEvent> {
      yield {
        type: 'delegate',
        reason: plan.reason,
        rewrittenQuery: plan.rewrittenQuery,
        ...(plan.callId === null ? {} : { callId: plan.callId }),
      };
      yield { type: 'meta', path: 'omni', delegate: plan.reason, nonBlocking: true };
      if (emitZeroAudioAck && audioBytes === 0 && !signal.aborted) {
        orchestrator.writeLog('  直播    omni 转交但没有音频，排队用提示词让 omni 自己补一句');
        const ack = yield* orchestrator.speakViaOmni(
          buildLiveAckPrompt('delegate', plan.query),
          signal,
          'ack',
          plan.query,
        );
        audioBytes += ack.spokenBytes;
        ackText = ack.spokenText.trim();
        ackAudioComplete = ack.audioComplete;
      }
    };

    for await (const ev of source) {
      if (signal.aborted) break;
      if (ev.type === 'audio') {
        // 真服务上 function_call 比首块音频早约 150 ms。到这里还没标 delegate，
        // 就是准备把未核实的话播出去。一字节都不交出去。
        if (
          guardBackground
          && audioBytes === 0
          && !sawDelegate
          && !sawCancelTask
          && (answer?.delegateReason?.() ?? null) === null
          && (answer?.cancelTaskCall?.() ?? null) === null
        ) {
          this.writeLog('  直播    守卫轮前台未调工具，拦截未核实音频并转交后台');
          this.audioLane?.discard?.();
          const early = this.dispatchEarly(turn, answer?.assistantItemIds?.() ?? []);
          this.emitAudit(EVENTS.agentLane, {
            lane: 'live',
            decision: 'guard_intercept',
            delegated: false,
            dispatched: early !== null,
          });
          await Promise.resolve();
          if (signal.aborted) return;
          if (early === null) {
            this.writeLog('  直播    守卫轮补派被队列拒绝，不发声也不写账本');
            yield { type: 'done', fullText: '' };
            return;
          }
          yield { type: 'meta', path: 'omni', delegate: 'task', nonBlocking: true };
          const ack = yield* this.speakViaOmni(
            buildLiveAckPrompt('delegate', turn.text),
            signal,
            'ack',
            turn.text,
          );
          if (signal.aborted) return;
          const said = ack.spokenText.trim();
          this.remember(turn, said, 'live', this.recordedExtra(null, early.taskId));
          yield {
            type: 'done',
            fullText: said,
            speech: said,
            ...(ack.audioComplete && said !== '' ? { audioComplete: true } : {}),
          };
          return;
        }
        audioBytes += ev.pcm.byteLength;
        yield ev;
        if (
          !sawDelegate
          && !sawCancelTask
          && !signal.aborted
          && (answer?.cancelTaskCall?.() ?? null) === null
        ) {
          const eagerReason = answer?.delegateReason?.() ?? null;
          if (eagerReason !== null) {
            // 首块垫音交出后立刻派发并落账，不等后续垫音块和 response.done，避免流中插话丢任务。
            const eagerPlan = dispatchDelegate({
              reason: eagerReason,
              rewrittenQuery: answer?.delegateText?.() ?? null,
              callId: answer?.delegateCallId?.() ?? null,
            });
            if (eagerPlan !== null && !signal.aborted) {
              // `audio` 先出，保持既有事件顺序；委派事件紧跟其后。
              yield* emitDelegate(this, eagerPlan, false);
            }
          }
        }
        continue;
      }
      if (ev.type === 'delegate') {
        const plan = dispatchDelegate({
          reason: ev.reason,
          rewrittenQuery: ev.rewrittenQuery,
          callId: ev.callId ?? null,
        });
        if (plan === null) continue;
        yield* emitDelegate(this, plan, true);
        continue;
      }
      if (ev.type === 'cancel_task') {
        // S1-4：注入统一任务控制面后，取消权完全归控制面路由器，忽略 Omni 侧的 cancel_task 事件。
        if (this.taskControlRouter !== null) {
          this.writeLog('  直播    已启用统一任务控制面，忽略 Omni cancel_task 事件');
          const remaining = this.activeCancelCandidates()
            .map(({ taskId, query }) => ({ taskId, query }));
          if (ev.callId !== undefined && ev.callId !== null && ev.callId !== '') {
            try {
              this.audioLane?.sendFunctionCallOutput?.(
                ev.callId,
                JSON.stringify({
                  outcomes: ev.taskIds.map((taskId) => ({
                    taskId,
                    status: 'rejected',
                    reason: 'control_plane_owned',
                  })),
                  remainingActive: remaining,
                }),
              );
            } catch (error) {
              this.writeLog(`  直播    回填 cancel_task 拒收结果失败（${describeError(error)}）`);
            }
          }
          continue;
        }
        // S6-5：Omni 调了 `cancel_background_task`。校验多任务与可汇报边界后逐项真取消，
        // 把逐项结果与剩余活跃任务回给同一个 callId 闭环；这一轮绝不冒充 delegate 再派查询。
        const beforeCandidates = this.activeCancelCandidates();
        const allowSelectiveTool = beforeCandidates.length >= 2;
        const results: CancelTaskResult[] = ev.taskIds.map((rawTaskId) => {
          const canonical = rawTaskId.trim();
          if (!allowSelectiveTool) {
            return {
              taskId: rawTaskId,
              status: 'rejected',
              reason: 'requires_multiple_active_tasks',
            };
          }
          if (this.isSilentTask(canonical)) {
            return {
              taskId: rawTaskId,
              status: 'rejected',
              reason: 'not_reportable',
            };
          }
          return this.cancelBackgroundTask(rawTaskId, ev.reason ?? 'user_cancel');
        });
        const remaining = this.activeCancelCandidates()
          .map(({ taskId, query }) => ({ taskId, query }));
        if (ev.callId !== undefined && ev.callId !== null && ev.callId !== '') {
          try {
            this.audioLane?.sendFunctionCallOutput?.(
              ev.callId,
              JSON.stringify({
                outcomes: results.map(({ taskId, status }) => ({ taskId, status })),
                remainingActive: remaining,
              }),
            );
          } catch (error) {
            this.writeLog(`  工具    回执投递失败 ${ev.callId}（${describeError(error)}）`);
          }
        }
        yield ev;
        sawCancelTask = true;
        const hasNonCancelled = results.some((item) => item.status !== 'cancelled');
        if ((audioBytes === 0 || hasNonCancelled) && !signal.aborted) {
          const receipt = yield* this.speakViaOmni(
            buildLiveCancelReceiptPrompt({ outcomes: results, remainingActive: remaining }),
            signal,
            'ack',
            turn.text,
          );
          audioBytes += receipt.spokenBytes;
          ackText = receipt.spokenText.trim();
          ackAudioComplete = receipt.audioComplete;
        }
        continue;
      }
      if (ev.type === 'done') {
        const origSaid = (ev.speech ?? ev.fullText).trim();
        // 补派必须赶在 remember 之前入队：工人晚一个微任务开跑，注记在 dispatch 时已经封好。
        // 有音频却没 delegate 的，已经在首块之前 return 了。这里留下的是 0 音频边界。
        let preferAck = false;
        if (guardBackground && !sawDelegate && !sawCancelTask && !signal.aborted) {
          const early = this.dispatchEarly(turn, answer?.assistantItemIds?.() ?? []);
          supplemented = true;
          await Promise.resolve();
          if (signal.aborted) break;
          if (early === null) {
            this.writeLog('  直播    守卫轮补派被队列拒绝，拦截未核实文案且不发已交办元数据');
            yield { type: 'done', fullText: '', speech: '' };
            return;
          } else {
            linkedTaskId = early.taskId;
            yield { type: 'meta', path: 'omni', delegate: 'task', nonBlocking: true };
            if (audioBytes === 0 && !signal.aborted) {
              const ack = yield* this.speakViaOmni(
                buildLiveAckPrompt('delegate', turn.text),
                signal,
                'ack',
                turn.text,
              );
              audioBytes += ack.spokenBytes;
              ackText = ack.spokenText.trim();
              ackAudioComplete = ack.audioComplete;
              preferAck = true;
              if (signal.aborted) break;
            }
          }
        }
        // 同一轮严格互斥：要么在首块音频前走守卫轮丢弃前台直答并派后台，
        // 要么由前台直接回答；不再在直答放完后再事后补派 dsh 造成双答。
        if (signal.aborted) break;
        // 守卫轮零音频未调工具：只要走过 ack 回执，就只能播回执文本。
        // 即便回执一个字都没产出，也绝不能回落到 Omni 未核实的 origSaid，
        // 或把原 ev 透出去 —— 那等于把刚拦下的未核实话原样放行。
        const said = preferAck ? ackText : (origSaid !== '' ? origSaid : ackText);
        this.remember(turn, said, 'live', this.recordedExtra(answer, linkedTaskId));
        if (preferAck || (origSaid === '' && ackText !== '')) {
          yield {
            type: 'done',
            fullText: ackText,
            speech: ackText,
            ...(ackAudioComplete && ackText !== '' ? { audioComplete: true } : {}),
          };
        } else {
          yield ev;
        }
        continue;
      }
      yield ev;
    }
    // 守卫轮：Omni 自己发了 delegate 就走上面的 tool_call，主查询仍是用户原话。
    // 整段结束仍没有，才用原话补一笔 early_rule。中止或已释放不再派。
    if (guardBackground && !sawDelegate && !sawCancelTask && !supplemented && !signal.aborted) {
      this.dispatchEarly(turn, answer?.assistantItemIds?.() ?? []);
    }
  }

  /** 车道现在还能让 omni 开口：封段可认领，或者健康到能按文本答。 */
  private laneCanAnswer(): boolean {
    const lane = this.audioLane;
    if (lane === null) return false;
    return lane.willServe() || lane.canAnswerText?.() === true;
  }

  /** 判断某任务是否属于内部静默任务（禁止被外部取消工具操作）。 */
  private isSilentTask(taskId: string): boolean {
    if (taskId === '') return false;
    const projected = this.state.tasks[taskId];
    if (projected !== undefined && (projected.source === 'memory_silent' || projected.delivered === 'silent')) {
      return true;
    }
    try {
      const persisted = this.ledger.get(taskId);
      return persisted?.silent === true || persisted?.source === 'memory_silent';
    } catch {
      return false;
    }
  }

  /** 当前任务活跃尝试标识，用于在 `await` 之后拦截「重试换 attempt」的过期决策。 */
  private activeAttemptTokenFor(taskId: string): string {
    try {
      const persisted = this.ledger.get(taskId);
      if (persisted?.activeAttemptId) return persisted.activeAttemptId;
    } catch {
      // 忽略账本读异常，回退投影态。
    }
    return this.state.tasks[taskId]?.attemptId ?? '';
  }

  /** 文本入口（`reply()`）的进度查询简短实话回复。 */
  private formatTextProgressReply(): string {
    const tasks = this.activeProgressTasks();
    if (tasks.length === 0) return '现在没有正在进行的后台任务。';
    const items = tasks.map((task) => {
      const stage = task.progressStage?.trim();
      return stage ? `「${task.query}」（${stage}）` : `「${task.query}」（处理中）`;
    });
    return `还在查：${items.join('、')}。`;
  }

  /** 文本入口（`reply()`）的歧义反问。 */
  private formatTextAmbiguousReply(
    action: 'cancel' | 'promote',
    candidates: readonly TaskControlCandidate[],
  ): string {
    const verb = action === 'cancel' ? '取消' : '优先播报';
    const list = candidates.map((candidate) => `${candidate.index}. ${candidate.query}`).join('；');
    return list === ''
      ? `你想${verb}哪一条任务？`
      : `你想${verb}哪一条？候选任务：${list}`;
  }

  /** 文本入口（`reply()`）的真实取消回执（有未取消项时如实列出，不假称已停）。 */
  private formatTextCancelReply(outcomes: readonly LiveCancelOutcomeView[]): string {
    if (outcomes.length === 0) return '这次没有找到可以取消的任务。';
    const parts = outcomes.map((outcome) => {
      const label = outcome.query?.trim() || outcome.taskId;
      return outcome.status === 'cancelled'
        ? `「${label}」已取消`
        : `「${label}」未能取消（${outcome.status}）`;
    });
    return parts.join('；');
  }

  /**
   * S1 控制面快照：活跃可汇报任务 + 尚未播出的独占待播/部分播报公告，按派发/入队序编号。
   *
   * - 共享合批公告（`sourceRefs` 含多个不同任务）不作为单条 `pending_announce` 暴露，
   *   避免给出无法单条作废的幽灵候选或遮挡同批其他任务；
   * - `attemptTokens` 记录每个候选对应的当前 attemptId（待播候选同时绑定账本最新尝试与公告源尝试），
   *   供 `await` 后校验防跨重试 TOCTOU；`pendingAttemptIds` 限定待播作废只触碰该尝试。
   */
  private buildTaskControlSnapshotWithTokens(): {
    readonly snapshot: TaskControlSnapshot;
    readonly attemptTokens: ReadonlyMap<string, string>;
    readonly pendingAttemptIds: ReadonlyMap<string, string>;
  } {
    interface OrderedControlCandidate {
      readonly taskId: string;
      readonly query: string;
      readonly state: TaskControlCandidate['state'];
      readonly attemptToken: string;
      readonly pendingAttemptId?: string;
      readonly createdAtMs: number;
      readonly order: number;
    }
    const entries: OrderedControlCandidate[] = [];
    const seen = new Set<string>();
    let order = 0;
    for (const candidate of this.activeCancelCandidates()) {
      if (this.isSilentTask(candidate.taskId)) continue;
      entries.push({
        taskId: candidate.taskId,
        query: candidate.query,
        state: candidate.state,
        attemptToken: this.activeAttemptTokenFor(candidate.taskId),
        createdAtMs: this.ledgerCreatedAt(candidate.taskId)
          ?? this.state.tasks[candidate.taskId]?.startedAt
          ?? Number.MAX_SAFE_INTEGER,
        order: order++,
      });
      seen.add(candidate.taskId);
    }
    let announcements: readonly PersistedAnnouncement[] = [];
    try {
      announcements = this.announcementOutbox.listAll();
    } catch (error) {
      this.writeLog(`  播报    列举待播控制候选失败（${describeError(error)}）`);
    }
    for (const announcement of announcements) {
      if (announcement.status !== 'pending' && announcement.status !== 'partially_delivered') {
        continue;
      }
      const taskId = announcement.sourceRefs[0]?.taskId?.trim() ?? '';
      if (taskId === '' || seen.has(taskId) || this.isSilentTask(taskId)) continue;
      // 共享 N:1 合批公告不可被单条 cancel_subset 作废，不能用首任务代理整批。
      if (
        announcement.sourceRefs.length === 0
        || !announcement.sourceRefs.every((ref) => ref.taskId.trim() === taskId)
      ) {
        continue;
      }
      seen.add(taskId);
      const refAttempt = announcement.sourceRefs[0]?.attemptId?.trim() ?? '';
      const ledgerAttempt = this.activeAttemptTokenFor(taskId);
      // 同一 attempt 在 `await router.resolve()` 期间从 running → Phase A → Outbox
      // 待播时令牌必须保持 `attemptId` 本身，不能因来源多一段账本令牌而被误判成
      // 换了尝试；只有两侧确实指向不同 attempt（重试）时才拼接以保留 TOCTOU 拦截。
      const attemptToken = ledgerAttempt !== '' && refAttempt !== '' && ledgerAttempt !== refAttempt
        ? `${ledgerAttempt}:${refAttempt}`
        : (refAttempt !== '' ? refAttempt : ledgerAttempt);
      entries.push({
        taskId,
        query: this.promotionQueryFor(announcement, taskId),
        state: 'pending_announce',
        attemptToken,
        ...(refAttempt === '' ? {} : { pendingAttemptId: refAttempt }),
        createdAtMs: this.ledgerCreatedAt(taskId)
          ?? this.state.tasks[taskId]?.startedAt
          ?? announcement.createdAtMs
          ?? Number.MAX_SAFE_INTEGER,
        order: order++,
      });
    }
    // Outbox 之外还有一类「执行已终态、正文尚未入队」的 Phase A 任务：它们同样
    // 可被点名优先，必须补进控制面快照；已出现过的任务不重复。
    for (const { task, attempt } of this.listPhaseAPendingTasks()) {
      if (seen.has(task.taskId) || this.isSilentTask(task.taskId)) continue;
      seen.add(task.taskId);
      entries.push({
        taskId: task.taskId,
        query: this.phaseAQueryFor(task, attempt),
        state: 'pending_announce',
        attemptToken: attempt.attemptId,
        pendingAttemptId: attempt.attemptId,
        createdAtMs: task.createdAtMs,
        order: order++,
      });
    }
    entries.sort((left, right) =>
      (left.createdAtMs - right.createdAtMs) || (left.order - right.order));
    const attemptTokens = new Map<string, string>();
    const pendingAttemptIds = new Map<string, string>();
    const candidates: TaskControlCandidate[] = entries.map((entry, index) => {
      attemptTokens.set(entry.taskId, entry.attemptToken);
      if (entry.pendingAttemptId !== undefined) {
        pendingAttemptIds.set(entry.taskId, entry.pendingAttemptId);
      }
      return {
        index: index + 1,
        taskId: entry.taskId,
        query: entry.query,
        state: entry.state,
      };
    });
    const hasPausedOrResumableAnnouncement =
      this.hasResumablePartial('explicit') || this.hasPendingAnnouncements();
    const isAnnouncementPlaying = this.backgroundSpeechActive
      || this.activeBackgroundAnnounceId !== null
      || this.lastCancelledInFlight !== null;
    let hasInnerActive = false;
    try {
      hasInnerActive = this.inner.hasActiveBackgroundWork?.() === true;
    } catch {
      hasInnerActive = false;
    }
    const candidateSignature = candidates
      .map((candidate) => {
        const token = attemptTokens.get(candidate.taskId) ?? '';
        return `${candidate.index}:${candidate.taskId}:${token}:${candidate.state}:${candidate.query}`;
      })
      .join('|');
    const version = [
      `epoch=${this.state.epoch}`,
      `paused=${hasPausedOrResumableAnnouncement ? 1 : 0}`,
      `playing=${isAnnouncementPlaying ? 1 : 0}`,
      `inner=${hasInnerActive ? 1 : 0}`,
      `seed=${this.taskControlSeedRevision}`,
      `candidates=${candidateSignature}`,
    ].join(';');
    return {
      snapshot: {
        version,
        candidates,
        hasPausedOrResumableAnnouncement,
        isAnnouncementPlaying,
      },
      attemptTokens,
      pendingAttemptIds,
    };
  }

  private buildTaskControlSnapshot(): TaskControlSnapshot {
    return this.buildTaskControlSnapshotWithTokens().snapshot;
  }

  /** 有任意控制上下文才允许调用路由器；否则 0 次调用、0 ms 开销。 */
  private hasTaskControlContext(snapshot: TaskControlSnapshot): boolean {
    let hasInnerActive = false;
    try {
      hasInnerActive = this.inner.hasActiveBackgroundWork?.() === true;
    } catch {
      hasInnerActive = false;
    }
    return snapshot.candidates.length > 0
      || snapshot.hasPausedOrResumableAnnouncement
      || snapshot.isAnnouncementPlaying
      || hasInnerActive;
  }

  /**
   * S1-6 本地二次安全护栏：路由器返回值必须再对当前最新快照校验一次，不可绕过。
   * 静默任务、快照外任务、await 期间被重试替换的 attempt、越界状态一律降级为零副作用的反问/ none。
   */
  private validateControlDecision(
    rawDecision: TaskControlDecision,
    snapshot: TaskControlSnapshot,
    freshness?: {
      readonly preTokens: ReadonlyMap<string, string>;
      readonly freshTokens: ReadonlyMap<string, string>;
    },
  ): TaskControlDecision {
    if (
      !rawDecision
      || typeof rawDecision !== 'object'
      || typeof rawDecision.kind !== 'string'
    ) {
      return { kind: 'none' };
    }
    const candidateMap = new Map<string, TaskControlCandidate>(
      snapshot.candidates.map((candidate) => [candidate.taskId, candidate] as const),
    );
    const attemptUnchanged = (taskId: string): boolean => {
      if (freshness === undefined) return true;
      const beforeToken = freshness.preTokens.get(taskId);
      const afterToken = freshness.freshTokens.get(taskId);
      return beforeToken !== undefined && beforeToken === afterToken;
    };
    switch (rawDecision.kind) {
      case 'cancel_subset': {
        const taskIds = rawDecision.taskIds;
        if (
          !Array.isArray(taskIds)
          || taskIds.length === 0
          || taskIds.some((taskId) =>
            typeof taskId !== 'string'
            || !candidateMap.has(taskId)
            || this.isSilentTask(taskId)
            || !attemptUnchanged(taskId))
        ) {
          return snapshot.candidates.length === 0
            ? { kind: 'none' }
            : { kind: 'ambiguous', action: 'cancel', candidates: snapshot.candidates };
        }
        const deduped: string[] = [];
        const added = new Set<string>();
        for (const taskId of taskIds) {
          if (added.has(taskId)) continue;
          added.add(taskId);
          deduped.push(taskId);
        }
        return { ...rawDecision, taskIds: deduped };
      }
      case 'promote_priority': {
        const taskId = rawDecision.taskId;
        if (
          typeof taskId !== 'string'
          || !candidateMap.has(taskId)
          || this.isSilentTask(taskId)
          || !attemptUnchanged(taskId)
        ) {
          return snapshot.candidates.length === 0
            ? { kind: 'none' }
            : { kind: 'ambiguous', action: 'promote', candidates: snapshot.candidates };
        }
        return rawDecision;
      }
      case 'resume':
        return snapshot.hasPausedOrResumableAnnouncement ? rawDecision : { kind: 'none' };
      case 'status_inquiry':
        return this.activeProgressTasks().length > 0 ? rawDecision : { kind: 'none' };
      case 'cancel_all': {
        let hasInnerActive = false;
        try {
          hasInnerActive = this.inner.hasActiveBackgroundWork?.() === true;
        } catch {
          hasInnerActive = false;
        }
        return snapshot.candidates.length > 0
          || this.bus.hasActiveReportable()
          || this.hasPendingAnnouncements()
          || this.hasPartialAnnouncements()
          || hasInnerActive
          ? rawDecision
          : { kind: 'none' };
      }
      case 'ambiguous':
        if (snapshot.candidates.length === 0) return { kind: 'none' };
        return {
          kind: 'ambiguous',
          action: rawDecision.action,
          candidates: snapshot.candidates,
        };
      case 'none':
      case 'pause':
        return rawDecision;
      default:
        // 运行期若出现契约外 intent，按 fail-closed 处理，绝不进入控制副作用。
        return { kind: 'none' };
    }
  }

  /**
   * S1-7：混合句先执行确定性控制副作用，随后同一轮继续派发 `remainingRequest`。
   * 只处理已通过 {@link validateControlDecision} 的决策。
   */
  private applyControlSideEffects(
    decision: TaskControlDecision,
    snapshot: TaskControlSnapshot,
    pendingAttemptIds?: ReadonlyMap<string, string>,
  ): void {
    switch (decision.kind) {
      case 'cancel_all':
        this.cancelReportable();
        return;
      case 'cancel_subset':
        this.cancelControlSubset(decision.taskIds, snapshot, pendingAttemptIds);
        return;
      case 'promote_priority':
        this.promoteBackgroundTask(decision.taskId);
        return;
      case 'pause':
        this.pauseBackgroundSpeech();
        return;
      case 'resume':
        this.resumePartialAnnouncement('user_resume');
        return;
      default:
        return;
    }
  }

  /**
   * 当前代际里可汇报的活跃任务（静默任务不进去），供选择性取消解析与回执点名单。
   *
   * 合并 Live 投影与账本当前 active attempt，剔除账本已终结的任务，并按创建时间
   * 升序排列（保持「第一个/最后一个」与真实派发顺序一致）。
   */
  private activeCancelCandidates(): ActiveTaskCandidate[] {
    interface OrderedCandidate {
      readonly candidate: ActiveTaskCandidate;
      readonly startedAt: number;
      readonly order: number;
    }
    const ledgerById = new Map<string, ReturnType<BackgroundTaskLedgerV2['list']>[number]>();
    try {
      for (const task of this.ledger.list()) {
        ledgerById.set(task.taskId, task);
      }
    } catch (error) {
      this.writeLog(`  后台    列举活跃任务失败（${describeError(error)}）`);
    }

    const entries: OrderedCandidate[] = [];
    const seen = new Set<string>();
    let order = 0;
    for (const taskId of this.state.taskOrder) {
      const task = this.state.tasks[taskId];
      if (task === undefined || task.epoch !== this.state.epoch) continue;
      if (task.source === 'memory_silent' || task.delivered === 'silent') continue;
      const persisted = ledgerById.get(taskId);
      const attempt = persisted?.attempts.find((entry) => entry.attemptId === persisted.activeAttemptId);
      const effectiveState = attempt?.state ?? task.state;
      if (effectiveState !== 'queued' && effectiveState !== 'running' && effectiveState !== 'unknown') {
        seen.add(taskId);
        continue;
      }
      const refinedQuery = attempt?.binding?.refinedQuery?.trim() ?? '';
      // 投影仍停在派发时的合并原句时，用账本里的精化查询替代，避免控制面
      // 向用户展示「两句合并」的旧文本而无法与真实子任务对上。
      const query = refinedQuery !== '' && task.query === persisted?.query
        ? refinedQuery
        : task.query;
      entries.push({
        candidate: { taskId, query, state: effectiveState },
        startedAt: persisted?.createdAtMs ?? task.startedAt ?? Number.MAX_SAFE_INTEGER,
        order: order++,
      });
      seen.add(taskId);
    }
    for (const task of ledgerById.values()) {
      if (seen.has(task.taskId) || task.silent || task.source === 'memory_silent') continue;
      const attempt = task.attempts
        .find((entry) => entry.attemptId === task.activeAttemptId);
      if (attempt === undefined) continue;
      if (
        attempt.state !== 'queued'
        && attempt.state !== 'running'
        && attempt.state !== 'unknown'
      ) {
        continue;
      }
      entries.push({
        candidate: {
          taskId: task.taskId,
          query: attempt.binding?.refinedQuery?.trim() || task.query,
          state: attempt.state,
        },
        startedAt: task.createdAtMs,
        order: order++,
      });
      seen.add(task.taskId);
    }
    entries.sort((left, right) => (left.startedAt - right.startedAt) || (left.order - right.order));
    return entries.map((entry) => entry.candidate);
  }

  /**
   * 可供「把某条提前播」解析的候选：活跃可汇报任务在前，其后补上 Outbox 里
   * 仍 `pending` 的待播任务。
   *
   * 已完成但结论还没播出去的任务已经不在 `activeCancelCandidates()` 里，用户仍可能
   * 要求先播它；按 `sourceRefs[0].taskId` 去重后同样纳入，顺序沿用派发 / 入队序。
   * 静默任务不参与。
   */
  private promotableCandidates(): ActiveTaskCandidate[] {
    interface OrderedPromotable {
      readonly candidate: ActiveTaskCandidate;
      readonly createdAtMs: number;
      readonly order: number;
    }
    const entries: OrderedPromotable[] = [];
    const seen = new Set<string>();
    let order = 0;
    for (const candidate of this.activeCancelCandidates()) {
      entries.push({
        candidate,
        createdAtMs: this.ledgerCreatedAt(candidate.taskId)
          ?? this.state.tasks[candidate.taskId]?.startedAt
          ?? Number.MAX_SAFE_INTEGER,
        order: order++,
      });
      seen.add(candidate.taskId);
    }
    let pending: readonly PersistedAnnouncement[] = [];
    try {
      pending = this.announcementOutbox.listPending();
    } catch (error) {
      this.writeLog(`  播报    列举待播优先候选失败（${describeError(error)}）`);
    }
    for (const announcement of pending) {
      const taskId = announcement.sourceRefs[0]?.taskId?.trim() ?? '';
      if (taskId === '' || seen.has(taskId)) continue;
      if (this.isSilentTask(taskId)) continue;
      seen.add(taskId);
      entries.push({
        candidate: {
          taskId,
          query: this.promotionQueryFor(announcement, taskId),
          state: 'running',
        },
        createdAtMs: this.ledgerCreatedAt(taskId)
          ?? this.state.tasks[taskId]?.startedAt
          ?? announcement.createdAtMs
          ?? Number.MAX_SAFE_INTEGER,
        order: order++,
      });
    }
    // Outbox 尚未入队、但执行已终态并欠着正文的 Phase A 任务同样是可提升目标；
    // 静默任务与已出现过的任务不重复纳入。
    for (const { task, attempt } of this.listPhaseAPendingTasks()) {
      if (seen.has(task.taskId) || this.isSilentTask(task.taskId)) continue;
      seen.add(task.taskId);
      entries.push({
        candidate: {
          taskId: task.taskId,
          query: this.phaseAQueryFor(task, attempt),
          state: 'running',
        },
        createdAtMs: task.createdAtMs,
        order: order++,
      });
    }
    // 活跃任务与已入 Outbox 待播任务统一按派发时间升序排列，保证「第一个 / 第二个」不倒置。
    entries.sort((left, right) => (left.createdAtMs - right.createdAtMs) || (left.order - right.order));
    return entries.map((entry) => entry.candidate);
  }

  /** 待播公告的任务主题：payload 优先，其次 Live 投影，最后回账本。 */
  private promotionQueryFor(announcement: PersistedAnnouncement, taskId: string): string {
    const payloadQuery = queryOfAnnouncement(announcement);
    if (payloadQuery !== undefined) return payloadQuery;
    const projected = this.state.tasks[taskId]?.query?.trim() ?? '';
    if (projected !== '') return projected;
    try {
      return this.ledger.get(taskId)?.query?.trim() ?? '';
    } catch {
      return '';
    }
  }

  /** 当前代际里可汇报的活跃任务视图（静默任务不进去）。 */
  private activeProgressTasks(): Array<{
    readonly query: string;
    readonly state: 'queued' | 'running';
    readonly startedAt?: number;
    readonly progressStage?: string;
  }> {
    const tasks: Array<{
      readonly query: string;
      readonly state: 'queued' | 'running';
      readonly startedAt?: number;
      readonly progressStage?: string;
    }> = [];
    for (const taskId of this.state.taskOrder) {
      const task = this.state.tasks[taskId];
      if (task === undefined || task.epoch !== this.state.epoch) continue;
      if (task.source === 'memory_silent' || task.delivered === 'silent') continue;
      if (task.state !== 'queued' && task.state !== 'running') continue;
      tasks.push({
        query: task.query,
        state: task.state,
        ...(task.startedAt === undefined ? {} : { startedAt: task.startedAt }),
        ...(task.progressStage === undefined ? {} : { progressStage: task.progressStage }),
      });
    }
    return tasks;
  }

  private dispatchEarly(
    turn: TurnInput,
    omniAssistantItemIds?: readonly string[],
    delegateHint?: string,
  ): BackgroundTaskHandle | null {
    const handle = this.dispatchTracked({
      turnNo: turn.no,
      source: 'early_rule',
      query: turn.text,
      note: turn.note,
      ...(turn.utterancePcm === undefined ? {} : { utterancePcm: turn.utterancePcm }),
    }, delegateHint, turn.asrCandidates);
    if (this.isRejectedHandle(handle)) {
      this.writeLog('  直播    早规则委派被队列拒绝，不写账本');
      return null;
    }
    this.apply({
      type: 'turn.early_guarded',
      turnNo: turn.no,
      rawAsr: turn.text,
      query: turn.text,
      taskId: handle.taskId,
      ...(handle.attemptId === undefined ? {} : { attemptId: handle.attemptId }),
      ...(omniAssistantItemIds === undefined ? {} : { omniAssistantItemIds }),
      startedAt: this.now(),
    });
    return handle;
  }

  private async *respond(turn: TurnInput, signal: AbortSignal): AsyncGenerator<EngineEvent> {
    const turnSignal = this.bindDisposeSignal(signal);
    if (this.state.disposed || turnSignal.aborted) return;
    // 用户开口是一个新的外部意图：上一次失败的汇报在这里补投。
    // 补投只认失败过的那一类，不会重放已经成功的项。
    this.flushPendingReports();
    if (this.state.disposed || turnSignal.aborted) return;

    // S1：有控制上下文时先让统一路由器仲裁；无上下文或未注入时 0 次调用，
    // 完全落回既有本地同步判定（S1-9）。
    const router = this.taskControlRouter;
    const preControl = router === null
      ? null
      : this.buildTaskControlSnapshotWithTokens();
    let controlSnapshot: TaskControlSnapshot | null = preControl?.snapshot ?? null;
    let controlPendingAttemptIds: ReadonlyMap<string, string> | undefined =
      preControl?.pendingAttemptIds;
    let controlDecision: TaskControlDecision | null = null;
    if (router !== null && preControl !== null && controlSnapshot !== null) {
      const hasControlContext = this.hasTaskControlContext(controlSnapshot);
      if (!hasControlContext || turn.text.trim() === '') {
        this.abortControlSpeculation();
      } else {
        const trimmed = turn.text.trim();
        const pending = this.pendingControlSpeculation;
        let controller: AbortController;
        let promise: Promise<TaskControlDecision>;
        if (
          pending !== null
          && !pending.controller.signal.aborted
          && pending.text === trimmed
          && pending.version === controlSnapshot.version
        ) {
          // 复用 `prefetch()` 的在途投机；本函数接手后不再留在缓存里。
          this.pendingControlSpeculation = null;
          controller = pending.controller;
          promise = pending.promise;
        } else {
          this.abortControlSpeculation();
          controller = new AbortController();
          const rawPartial = turn.asrCandidates?.length === 1
            ? (turn.asrCandidates[0]?.preCommitPartial?.trim() ?? '')
            : '';
          // 只在单句且覆盖整句主体、并与最终文本确有差异时附带实时识别片段；
          // 多句混合轮（如「新请求。取消旧项。」）附带首句 partial 会误导控制面匹配错目标。
          const asrPartial = rawPartial !== ''
            && rawPartial !== trimmed
            && rawPartial.length >= Math.floor(trimmed.length * 0.6)
            ? rawPartial
            : '';
          try {
            promise = Promise.resolve(router.resolve({
              utterance: trimmed,
              snapshot: controlSnapshot,
              ...(asrPartial === '' ? {} : { asrPartial }),
              signal: controller.signal,
            })).catch((): TaskControlDecision => ({ kind: 'none' }));
          } catch {
            promise = Promise.resolve({ kind: 'none' });
          }
        }
        const abortOnTurn = (): void => {
          try {
            controller.abort('turn_aborted');
          } catch {
            // 已中止即可，不影响本轮退出。
          }
        };
        if (turnSignal.aborted) {
          abortOnTurn();
        } else {
          turnSignal.addEventListener('abort', abortOnTurn, { once: true });
        }
        let rawDecision: TaskControlDecision;
        try {
          rawDecision = await promise;
        } catch {
          rawDecision = { kind: 'none' };
        } finally {
          turnSignal.removeEventListener('abort', abortOnTurn);
        }
        if (this.state.disposed || turnSignal.aborted) return;
        // await 期间任务可能重试（换 attemptId）或状态变化：一律按最新快照与 attempt 令牌复核。
        const postControl = this.buildTaskControlSnapshotWithTokens();
        controlSnapshot = postControl.snapshot;
        controlPendingAttemptIds = postControl.pendingAttemptIds;
        const validated = this.validateControlDecision(rawDecision, controlSnapshot, {
          preTokens: preControl.attemptTokens,
          freshTokens: postControl.attemptTokens,
        });
        if (validated.kind !== 'none') {
          const remainingRequest = remainingControlRequest(validated, trimmed);
          if (remainingRequest !== '') {
            // S1-7：先执行确定性控制副作用，再剥离整句 PCM 与旧 ASR 候选，用剩余请求继续派发。
            this.applyControlSideEffects(validated, controlSnapshot, controlPendingAttemptIds);
            const {
              asrCandidates: _staleAsrCandidates,
              utterancePcm: _staleUtterancePcm,
              ...turnBase
            } = turn;
            turn = { ...turnBase, text: remainingRequest };
          } else {
            controlDecision = validated;
          }
        }
      }
    }

    const lane = this.audioLane;
    const subject = extractQuestionSubject(turn.text);
    const entityAlreadyVerified = subject !== null && hasVerifiedContextFor(this.state, subject);
    // 上一轮后台结论已播、且正在等用户补参/确认：这一轮即使没有动作词也要守住，
    // 防止 Omni 把「姓名朱娜，邮编430074」当成普通闲聊自己编一句。
    const awaitingBackendReply = hasAwaitingBackendReply(this.state);
    // 最新一条已完成、仍在待播队列里的追问 + 用户这句真的给了补参：也要守，
    // 否则 Omni 会把「订单号是 W8665881」当闲聊自己编掉。
    const pendingBackendQuestion = hasPendingBackendQuestion(this.state)
      && isSubstantivePendingFollowUp(turn.text);
    const hasActiveReportable = this.bus.hasActiveReportable();
    let cancelActive = false;
    let selectiveCancelActive = false;
    let pauseRequest = false;
    let resumePartial = false;
    let promotePriorityActive = false;
    let progressInquiry: boolean | undefined;
    let activeCandidates: ActiveTaskCandidate[] = [];
    let promotable: ActiveTaskCandidate[] = [];
    let priorityMatch: ReturnType<typeof resolvePriorityPromoteTarget> = { kind: 'none' };
    if (router === null) {
      // S6-6：只有「>= 2 条活跃可汇报任务 + 带指代的选择性取消」才走新路径。
      // 指代取消句可能也含「取消」字样，必须让位给 selective，绝不能误停全部兄弟。
      activeCandidates = this.activeCancelCandidates();
      const referentialCancel = activeCandidates.length >= 2
        && isReferentialCancelRequest(turn.text);
      cancelActive = !referentialCancel && isCancelRequest(turn.text)
        && (this.bus.hasActiveReportable()
          || this.inner.hasActiveBackgroundWork?.() === true
          || this.hasPendingAnnouncements()
          || this.hasPartialAnnouncements()
          || this.listPhaseAPendingTasks().length > 0);
      selectiveCancelActive = !cancelActive && referentialCancel;
      pauseRequest = isPauseRequest(turn.text);
      resumePartial = isResumeRequest(turn.text)
        && (this.hasResumablePartial('explicit') || this.hasPendingAnnouncements());
      // 优先变更只在没有更强意图（取消 / 选择性取消 / 暂停 / 续播）时解析；
      // 候选既包括在跑任务，也包括已完成但仍在 Outbox `pending` 的待播结论。
      promotable = this.promotableCandidates();
      priorityMatch = !cancelActive
        && !selectiveCancelActive
        && !pauseRequest
        && !resumePartial
        && promotable.length > 0
        ? resolvePriorityPromoteTarget(turn.text, promotable)
        : { kind: 'none' };
      promotePriorityActive = priorityMatch.kind === 'matched'
        || priorityMatch.kind === 'ambiguous';
      // 未注入路由器：缺省让 `decideLiveTurn` 继续用旧的进度问句窄白名单。
      progressInquiry = undefined;
    } else {
      // 注入路由器后，6 类控制标志只由已校验的决策驱动；`none` 永不被旧正则劫持。
      progressInquiry = controlDecision?.kind === 'status_inquiry';
      if (controlDecision !== null) {
        switch (controlDecision.kind) {
          case 'cancel_all':
            cancelActive = true;
            break;
          case 'cancel_subset':
            selectiveCancelActive = true;
            break;
          case 'ambiguous':
            if (controlDecision.action === 'cancel') {
              selectiveCancelActive = true;
            } else {
              promotePriorityActive = true;
            }
            break;
          case 'promote_priority':
            promotePriorityActive = true;
            break;
          case 'pause':
            pauseRequest = true;
            break;
          case 'resume':
            resumePartial = true;
            break;
          default:
            break;
        }
      }
    }
    // 同 `commitSeq` 的显著分歧只看第一条：候选列表本来按句绑定，跨号不配对。
    const divergence = turn.asrCandidates?.[0];
    // 单候选覆盖单句才值得确认；多句、多候选或覆盖率过低改走守卫轮，
    // 否则确认问句会把未覆盖的那部分整轮吞掉。
    const confirmableDivergence = shouldConfirmAsrDivergence(turn.text, turn.asrCandidates);
    const decision = decideLiveTurn({
      text: turn.text,
      hasImage: turn.hasImage && turn.image !== undefined,
      cancelActive,
      selectiveCancelActive,
      pauseRequest,
      resumePartial,
      promotePriorityActive,
      hasActiveReportable,
      ...(progressInquiry === undefined ? {} : { progressInquiry }),
      photoHandOff: this.photoCanHandOff(),
      laneCanAnswer: this.laneCanAnswer(),
      willServe: lane?.willServe() === true,
      canTryText: typeof lane?.answerFromText === 'function',
      awaitingBackendReply,
      pendingBackendQuestion,
      hasAsrDivergence: confirmableDivergence,
      hasMultiSentenceDivergence: (turn.asrCandidates?.length ?? 0) > 0 && !confirmableDivergence,
      ...(entityAlreadyVerified ? { entityAlreadyVerified: true } : {}),
    });
    this.emitAudit(EVENTS.agentLane, {
      lane: 'live',
      decision,
      awaiting_backend: awaitingBackendReply,
      pending_backend: pendingBackendQuestion,
      action: isActionRequest(turn.text),
      realtime_fact: isRealtimeFactRequest(turn.text),
    });
    if (decision !== 'pause_hold') {
      this.lastCancelledInFlight = null;
    }

    if (
      decision !== 'cancel_bg'
      && decision !== 'pause_hold'
      && decision !== 'photo_delegate'
      && decision !== 'confirm_asr'
      // 守卫轮与无车道兜底已经（或即将）把原话交给后台；再派 memory_silent
      // 会让「我叫朱娜，邮编430074，确认」这类补参句被双重提交。
      && decision !== 'live_with_bg_guard'
      && decision !== 'fallback_dsh'
      && decision !== 'progress_inquiry'
      && decision !== 'resume_partial'
      && decision !== 'cancel_selective'
      && decision !== 'promote_priority'
      && looksMemorable(turn.text)
    ) {
      this.dispatchTracked({ source: 'memory_silent', silent: true, query: turn.text });
    }

    switch (decision) {
      case 'cancel_bg': {
        const report = this.cancelReportable();
        this.audioLane?.discard?.();
        this.writeLog('  直播    用户取消后台任务');
        if (report.hasRejected) {
          // 有任务没真的停掉（账本/宿主拒绝）：绝不假称「已停掉」，逐项如实播报。
          yield { type: 'meta', path: 'omni' };
          const res = yield* this.speakViaOmni(
            buildLiveCancelReceiptPrompt({
              outcomes: report.outcomes,
              remainingActive: report.remainingActive,
            }),
            turnSignal,
            'ack',
            turn.text,
          );
          if (turnSignal.aborted) return;
          const said = res.spokenText.trim();
          this.remember(turn, said, 'live');
          yield {
            type: 'done',
            fullText: said,
            speech: said,
            ...(res.audioComplete && said !== '' ? { audioComplete: true } : {}),
          };
          return;
        }
        yield* this.speakAck(turn, turnSignal, 'cancel', { type: 'meta', path: 'omni' });
        return;
      }
      case 'cancel_selective': {
        this.audioLane?.discard?.();
        this.writeLog('  直播    用户选择性取消后台任务');
        let prompt: string;
        if (controlDecision !== null && controlDecision.kind === 'cancel_subset') {
          // S1：整批在单个优先门控延迟边界内执行，防止第一项释放门控抢先触发第二项播报。
          const outcomes = this.cancelControlSubset(
            controlDecision.taskIds,
            controlSnapshot ?? {
              version: '',
              candidates: [],
              hasPausedOrResumableAnnouncement: false,
              isAnnouncementPlaying: false,
            },
            controlPendingAttemptIds,
          );
          const remainingActive = this.activeCancelCandidates()
            .map(({ taskId, query }) => ({ taskId, query }));
          prompt = buildLiveCancelReceiptPrompt({ outcomes, remainingActive });
        } else if (
          controlDecision !== null
          && controlDecision.kind === 'ambiguous'
          && controlDecision.action === 'cancel'
        ) {
          // 零取消：只反问具体要取消哪一条，并把当前候选逐条摆给 Omni。
          prompt = buildLiveCancelReceiptPrompt({
            outcomes: [],
            ambiguousCandidates: controlDecision.candidates.map(({ taskId, query }) => ({
              taskId,
              query,
            })),
          });
        } else {
          const match = resolveSelectiveCancelTargets(turn.text, activeCandidates);
          if (match.kind === 'none') {
            // 解析器保底：不取消任何任务，按普通轮次放行（绝不假称已取消）。
            yield* this.playOmni(turn, turnSignal, false);
            return;
          }
          if (match.kind === 'ambiguous') {
            // 零取消：只反问具体要取消哪一条，并把候选任务逐条摆给 Omni。
            prompt = buildLiveCancelReceiptPrompt({
              outcomes: [],
              ambiguousCandidates: match.candidates.map(({ taskId, query }) => ({ taskId, query })),
            });
          } else {
            const outcomes = match.taskIds.map((taskId) =>
              this.cancelBackgroundTask(taskId, 'user_cancel'));
            const remainingActive = this.activeCancelCandidates()
              .map(({ taskId, query }) => ({ taskId, query }));
            prompt = buildLiveCancelReceiptPrompt({ outcomes, remainingActive });
          }
        }
        yield { type: 'meta', path: 'omni' };
        const res = yield* this.speakViaOmni(prompt, turnSignal, 'ack', turn.text);
        if (turnSignal.aborted) return;
        const said = res.spokenText.trim();
        this.remember(turn, said, 'live');
        yield {
          type: 'done',
          fullText: said,
          speech: said,
          ...(res.audioComplete && said !== '' ? { audioComplete: true } : {}),
        };
        return;
      }
      case 'promote_priority': {
        this.audioLane?.discard?.();
        this.writeLog('  直播    用户调整后台播报优先级');
        let prompt: string | null = null;
        if (controlDecision !== null && controlDecision.kind === 'promote_priority') {
          // S1：只提升路由器点名且已通过护栏的任务，不再走本地词面解析。
          const taskId = controlDecision.taskId;
          const target = controlSnapshot?.candidates
            .find((candidate) => candidate.taskId === taskId);
          const accepted = this.promoteBackgroundTask(taskId);
          prompt = buildLivePriorityPrompt({
            target: {
              taskId,
              query: target?.query ?? '',
            },
            ...(accepted ? {} : { rejected: true }),
          });
        } else if (
          controlDecision !== null
          && controlDecision.kind === 'ambiguous'
          && controlDecision.action === 'promote'
        ) {
          // 零切换：不碰真实调度器，只列当前候选反问要优先哪一条。
          prompt = buildLivePriorityPrompt({
            ambiguousCandidates: controlDecision.candidates.map(({ taskId, query }) => ({
              taskId,
              query,
            })),
          });
        } else if (priorityMatch.kind === 'matched') {
          const taskId = priorityMatch.taskId;
          const accepted = this.promoteBackgroundTask(taskId);
          const target = promotable.find((candidate) => candidate.taskId === taskId);
          prompt = buildLivePriorityPrompt({
            target: {
              taskId,
              query: target?.query ?? '',
            },
            ...(accepted ? {} : { rejected: true }),
          });
        } else if (priorityMatch.kind === 'ambiguous') {
          // 歧义时零切换：不碰真实调度器，只列候选反问要优先哪一条。
          prompt = buildLivePriorityPrompt({
            ambiguousCandidates: priorityMatch.candidates.map(({ taskId, query }) => ({
              taskId,
              query,
            })),
          });
        }
        if (prompt === null) {
          // 路由只在匹配时置位；走到这里按普通轮次放行。
          yield* this.playOmni(turn, turnSignal, false);
          return;
        }
        yield { type: 'meta', path: 'omni' };
        const res = yield* this.speakViaOmni(prompt, turnSignal, 'ack', turn.text);
        if (turnSignal.aborted) return;
        const said = res.spokenText.trim();
        this.remember(turn, said, 'live');
        yield {
          type: 'done',
          fullText: said,
          speech: said,
          ...(res.audioComplete && said !== '' ? { audioComplete: true } : {}),
        };
        return;
      }
      case 'photo_delegate': {
        this.audioLane?.discard?.();
        const handle = this.dispatchTracked({
          turnNo: turn.no,
          source: 'image',
          query: turn.text,
          image: toAgentImage(turn),
          note: turn.note,
          ...(turn.utterancePcm === undefined ? {} : { utterancePcm: turn.utterancePcm }),
        }, undefined, turn.asrCandidates);
        if (this.isRejectedHandle(handle)) {
          this.writeLog('  直播    识图委派被队列拒绝，不写账本也不应声');
          yield { type: 'done', fullText: '' };
          return;
        }
        yield* this.speakAck(turn, turnSignal, 'photo', {
          type: 'meta',
          path: 'omni',
          delegate: 'task',
          nonBlocking: true,
        });
        return;
      }
      case 'clock_override': {
        // 钟点 Omni 会直接编。立刻丢掉在途音频，当场派后台，再排队让 omni 自己简短应一声。
        this.audioLane?.discard?.();
        const taskId = this.dispatchEarly(turn);
        if (taskId === null) {
          this.writeLog('  直播    钟点委派被队列拒绝，不写账本也不应声');
          yield { type: 'done', fullText: '' };
          return;
        }
        this.writeLog('  直播    钟点问题交给后台，排队让 omni 简短应一声');
        yield* this.speakAck(turn, turnSignal, 'clock', {
          type: 'meta',
          path: 'omni',
          delegate: 'task',
          nonBlocking: true,
        });
        return;
      }
      case 'fallback_dsh':
        if (turn.hasImage && turn.image !== undefined) {
          this.audioLane?.discard?.();
          this.writeLog('  直播    识图时 omni 不可用，同步交给 dsh');
          yield* this.fallbackDsh(turn, turnSignal, { type: 'meta', path: 'dsh', delegate: 'task' });
          return;
        }
        if (isClockTimeRequest(turn.text)) {
          this.writeLog('  直播    问时间时 omni 不可用，同步交给 dsh');
        }
        yield* this.fallbackDsh(turn, turnSignal, { type: 'meta', path: 'dsh' });
        return;
      case 'confirm_asr': {
        // 没有候选就按直答走：路由只是在有分歧时才可能给出这个分支。
        if (divergence === undefined) {
          yield* this.playOmni(turn, turnSignal, false);
          return;
        }
        if (!this.photoCanHandOff()) {
          this.writeLog('  直播    听岔分歧但车道不可用，降级同步交给 dsh 并带双候选');
          yield* this.fallbackDsh(turn, turnSignal, { type: 'meta', path: 'dsh' });
          return;
        }
        // 推测直答一个字都不能放：先丢掉在途音频，再让 Omni 用自己的嗓子问哥。
        this.audioLane?.discard?.();
        this.writeLog('  直播    同 commitSeq 分歧，丢弃推测直答并让 Omni 向哥确认');
        yield { type: 'meta', path: 'omni' };
        const prompt = buildAsrConfirmPrompt(divergence.finalSentence, divergence.preCommitPartial);
        const confirm = yield* this.speakViaOmni(prompt, turnSignal, 'ack', turn.text, true);
        if (turnSignal.aborted) return;
        // 账本记定稿：绝不静默把 `turn.text` 换成未经验证的 partial。
        const said = confirm.spokenText.trim();
        if (confirm.spokenBytes === 0) {
          // 确认一个字都没出去（空转写或只有文本、没有 PCM）：绝不再同步问 dsh，
          // 那会把整轮前台卡在十几秒的等待里。原话与全部候选异步交给后台，
          // 前台当场收轮；后台结论仍走同一条播报总线回来。
          this.writeLog('  直播    Omni 确认零字节，改为异步委派并立即结束前台');
          // `yield meta` 挂起期间车道可能被 `attachAudioLane(null)` 解绑：
          // 这时异步补派没有播报出口，改走同步兜底，绝不丢请求。
          if (!this.photoCanHandOff()) {
            this.writeLog('  直播    零字节确认后车道已不可用，同步交回 dsh 兜底');
            yield* this.fallbackDsh(turn, turnSignal, { type: 'meta', path: 'dsh' });
            return;
          }
          const early = this.dispatchEarly(turn);
          if (early === null) {
            // 队列满时绝不能回退同步 `fallbackDsh`：否则会把零字节确认重新卡死在
            // 同步 `inner.reply` 上，违背前台立收契约。与钟点早派拒收保持同一策略。
            this.writeLog('  直播    零字节确认补派被队列拒绝，不写账本也不同步阻塞');
            yield { type: 'done', fullText: '', speech: '' };
            return;
          }
          this.writeLog(`  直播    零字节确认已转后台任务 ${early.taskId}`);
          yield { type: 'done', fullText: '', speech: '' };
          return;
        }
        this.remember(turn, said, 'live');
        yield {
          type: 'done',
          fullText: said,
          speech: said,
          ...(confirm.audioComplete && said !== '' ? { audioComplete: true } : {}),
        };
        return;
      }
      case 'live_with_bg_guard':
      case 'live_direct':
        yield* this.playOmni(turn, turnSignal, decision === 'live_with_bg_guard');
        return;
      case 'pause_hold':
        // 路由器确认的纯控制暂停要真正把在途播报落成 partially_delivered；
        // 未注入路由器时保持既有「只丢推测音频」的旧行为（S1-9）。
        if (controlDecision?.kind === 'pause') this.pauseBackgroundSpeech();
        this.audioLane?.discard?.();
        this.writeLog('  直播    用户暂停（不取消后台）');
        yield { type: 'done', fullText: '' };
        return;
      case 'resume_partial':
        // 命中续播时 Omni 的推测回复一律作废：它不知道哪一段已经播过，
        // 开口就是「好的」+ 重编续文，和真正的续播双播。
        this.audioLane?.discard?.();
        this.resumePartialAnnouncement('user_resume');
        this.writeLog('  直播    用户续播（拦截前台自由编答）');
        yield { type: 'done', fullText: '' };
        return;
      case 'progress_inquiry': {
        const laneNow = this.audioLane;
        const canSpeak = laneNow !== null && (
          typeof laneNow.enqueueSpeech === 'function'
          || (laneNow.canSpeakBackground?.() !== false && typeof laneNow.speakFromText === 'function')
        );
        if (laneNow === null || !canSpeak) {
          // 车道不能主动口播：回退到既有快照直答路径，绝不另派后台任务。
          yield* this.playOmni(turn, turnSignal, false);
          return;
        }
        // 先丢掉推测音频，再用真实阶段词让 omni 直答；这里绝不 `bus.dispatch`。
        laneNow.discard?.();
        const prompt = buildLiveProgressPrompt({
          userText: turn.text,
          tasks: this.activeProgressTasks(),
          nowMs: this.now(),
        });
        yield { type: 'meta', path: 'omni' };
        const res = yield* this.speakViaOmni(prompt, turnSignal, 'ack', turn.text);
        if (turnSignal.aborted) return;
        const said = res.spokenText.trim();
        this.remember(turn, said, 'live');
        yield {
          type: 'done',
          fullText: said,
          speech: said,
          ...(res.audioComplete && said !== '' ? { audioComplete: true } : {}),
        };
        return;
      }
      default: {
        const unreachable: never = decision;
        return unreachable;
      }
    }
  }

  /**
   * Omni 还能服务。`guardBackground` 时不在这里派单：
   * 首块音频前没有 `delegate` 就在 {@link finishLive} 里截住并补 `early_rule`；
   * 已经 `delegate` 的按 `tool_call` 派，主查询是用户原话。
   */
  private async *playOmni(
    turn: TurnInput,
    signal: AbortSignal,
    guardBackground: boolean,
  ): AsyncGenerator<EngineEvent> {
    const lane = this.audioLane;
    if (lane !== null && lane.willServe()) {
      yield* this.playLive(turn, signal, guardBackground);
      return;
    }
    if (lane === null || signal.aborted) {
      if (!signal.aborted) {
        yield* this.fallbackDsh(turn, signal, { type: 'meta', path: 'dsh' });
      }
      return;
    }
    const answered = lane.answerFromText?.(turn.text) ?? null;
    if (signal.aborted) return;
    if (answered !== null) {
      this.writeLog('  直播    没有封段，改按文本让 omni 答');
      yield* this.playTextAnswer(turn, signal, answered, guardBackground);
      return;
    }
    yield* this.fallbackDsh(turn, signal, { type: 'meta', path: 'dsh' });
  }

  private photoCanHandOff(): boolean {
    const lane = this.audioLane;
    if (lane === null) return false;
    return lane.willServe() || lane.canSpeakBackground?.() === true;
  }

  private writeLog(line: string): void {
    try {
      this.log(`${this.now()} ${line}`);
    } catch {
      // 日志自己抛错不能把这一轮带走。
    }
  }

  /** 审计回调抛错一律隔离：观测失败不能改变播报/路由的结局。 */
  private emitAudit(name: string, data: Record<string, unknown>): void {
    try {
      this.audit?.(name, data);
    } catch {
      // 隔离审计异常。
    }
  }
}
