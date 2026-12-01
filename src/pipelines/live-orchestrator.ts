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
import {
  BackgroundTaskBus,
  BackgroundTaskRetrier,
  type BackgroundRetryDispatchInput,
  type BackgroundTaskHandle,
  type BackgroundTaskLifecycleEvent,
  type BackgroundTaskRequest,
} from '../background-task-bus.ts';
import type { BackgroundTaskLedger, PersistedAttempt, PersistedDelivery } from '../background-task-ledger.ts';
import type { AudioFrame, EngineEvent, FastVoiceEngine, TurnInput } from '../engine-contract.ts';
import type { Epoch, TicketCoordinate } from '../causal.ts';
import { streamLiveAnswer, type LiveAudioLane } from '../engines/live-voice-engine.ts';
import { createAbortGate } from '../engines/stream-utils.ts';
import type { TurnTicket } from '../kernel.ts';
import {
  LIVE_BACKEND_TASK_DIRECTIVE,
  buildAsrConfirmPrompt,
  buildLiveAckPrompt,
  buildLiveReportPrompt,
  type LiveAckKind,
} from '../persona.ts';
import type {
  AgentAnnouncer,
  AgentAudioAnswer,
  AgentImage,
  AgentProvider,
  AgentReplyView,
  BackgroundRetryOutcome,
  BackgroundTaskReport,
  FastLaneAudioLane,
  TtsProvider,
  TurnContext,
} from '../providers.ts';
import type { AsrRefiner } from '../runtime/asr-refine.ts';
import {
  hasVerifiedContextFor,
  initialLiveSessionState,
  listUnspokenReports,
  projectDshRecentDialog,
  projectLastAnsweredLane,
  projectVerifiedAsrTerms,
  reduceLiveSession,
  type LiveSessionEffect,
  type LiveSessionEvent,
  type LiveSessionState,
  type LiveTaskDelivery,
} from './live-session-store.ts';
import { extractQuestionSubject, hasEntityQuery } from './entity-divergence.ts';
import { readTaskIdentity, sameTaskIdentity, type LedgerTaskIdentity } from '../task-identity.ts';
import type { AsrCommitCandidate } from '../voice/asr-commit-history.ts';
import {
  isActionRequest,
  isCancelRequest,
  isClockTimeRequest,
  isRealtimeFactRequest,
  looksMemorable,
  needsBackendVerification,
} from '../turn-router.ts';

/** 文本入口（无音频 `reply()`）用户取消时的返回值。语音轮一律由 omni 自己开口。 */
const CANCEL_LINE = '好，不查了。';
/** 每类「已处理任务 id」只留最近这么多条，防止长会话无界增长。 */
const MAX_TRACKED_TASK_IDS = 256;
/** 队列满时回给 Omni 的工具回执；绝不能回 `accepted_running`。 */
const BUSY_TOOL_OUTPUT = JSON.stringify({
  status: 'rejected_busy',
  reason: 'background_queue_full',
});
/** 冻结精转上下文的码点上限。热词 600 + 已核实实体 240 之外不再加长。 */
const ASR_CONTEXT_MAX_CHARS = 900;
/** 同一轮最多列几条预提交候选：候选按 `commitSeq` 绑定，通常只有一条。 */
const MAX_ASR_CANDIDATE_LINES = 4;

function rememberBoundedTaskId(ids: Set<string>, taskId: string): void {
  if (ids.has(taskId)) return;
  ids.add(taskId);
  if (ids.size <= MAX_TRACKED_TASK_IDS) return;
  const oldest = ids.values().next().value;
  if (oldest !== undefined) ids.delete(oldest);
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
   * ADR-0005 持久账本端口。给了才让总线生成/透传 attempt/delivery 身份；
   * 不给时保持旧协议。
   */
  readonly ledger?: BackgroundTaskLedger;
}

interface SpokenItem {
  readonly speech: string;
  readonly emotion?: string;
  readonly taskId?: string;
  readonly attemptId?: string;
  readonly deliveryId?: string;
  readonly query?: string;
  readonly verbatim?: boolean;
  readonly needsConfirm?: string;
}

interface FallbackItem {
  readonly speech: string;
  readonly taskId?: string;
  readonly attemptId?: string;
  readonly deliveryId?: string;
  readonly query?: string;
}

type DeliveryIdentity = {
  readonly taskId?: string;
  readonly attemptId?: string;
  readonly deliveryId?: string;
};

function deliveryKeyOf(item: DeliveryIdentity): string | undefined {
  if (item.deliveryId !== undefined && item.deliveryId !== '') return item.deliveryId;
  if (item.taskId !== undefined && item.attemptId !== undefined) {
    return `${item.taskId}:${item.attemptId}`;
  }
  return item.taskId;
}

/**
 * 恢复出来的 attempt 在 Live 投影里的投递态。
 *
 * 有结果时直接用账本的 delivery.state；没有结果时按任务是否静默区分。终态却
 * 没有投递只可能是旧版本或损坏账本留下的视图 —— 按 `dropped` 收掉，不能当成
 * 待播结论再念一遍。非终态（queued/running/unknown）仍记 `pending`。
 */
function recoveredDeliveryState(silent: boolean, attempt: PersistedAttempt): LiveTaskDelivery {
  if (attempt.delivery !== undefined) return attempt.delivery.state;
  if (silent) return 'silent';
  if (attempt.state === 'completed' || attempt.state === 'failed' || attempt.state === 'cancelled') {
    return 'dropped';
  }
  return 'pending';
}

interface RecordedExtra {
  readonly omniUserItemId?: string | null;
  readonly omniAssistantItemIds?: readonly string[];
  readonly toolCallId?: string | null;
  readonly taskId?: string;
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
  | 'clock_override'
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
}

export function decideLiveTurn(facts: LiveTurnFacts): LiveTurnDecision {
  if (facts.cancelActive) return 'cancel_bg';
  if (facts.hasImage) return facts.photoHandOff ? 'photo_delegate' : 'fallback_dsh';
  if (isClockTimeRequest(facts.text)) {
    return facts.laneCanAnswer ? 'clock_override' : 'fallback_dsh';
  }
  const entityGuard = hasEntityQuery(facts.text) && facts.entityAlreadyVerified !== true;
  const guard = isActionRequest(facts.text)
    || isRealtimeFactRequest(facts.text)
    || needsBackendVerification(facts.text)
    || entityGuard;
  if (facts.willServe || facts.canTryText) {
    if (guard) return 'live_with_bg_guard';
    // 只有「原本就直答」的轮次才被 ASR 分歧改道：要动手、要查实时事实的轮次
    // 已经在守卫轮里，不能因为一次听岔把主查询换成 partial。
    return facts.hasAsrDivergence === true ? 'confirm_asr' : 'live_direct';
  }
  return 'fallback_dsh';
}

/** 显式原因，以及内核包过一层的 `内核中止(barge_in)` 这种字符串。 */
function dropReason(why: string): 'barge_in' | 'delegated' | 'superseded' | null {
  if (why === 'barge_in' || why.endsWith('barge_in)')) return 'barge_in';
  if (why === 'delegated' || why.endsWith('delegated)')) return 'delegated';
  if (why === 'superseded' || why.endsWith('superseded)')) return 'superseded';
  return null;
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
  for (const candidate of candidates.slice(0, MAX_ASR_CANDIDATE_LINES)) {
    lines.push(
      `- commit#${candidate.commitSeq}：预提交「${candidate.preCommitPartial}」 / 定稿「${candidate.finalSentence}」`,
    );
  }
  const block = lines.join('\n');
  if (note === undefined || note.trim() === '') return block;
  return `${note}\n${block}`;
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
  private readonly backendDirective: string;
  private readonly refineAsr: AsrRefiner | null;
  private readonly onAsrRefined: ((refinedText: string, previousText: string) => void) | undefined;
  /** 已确认热词。派发时刻与已核实实体一起冻结成 `asrContext`。 */
  private readonly refineHotwords: string;
  private readonly bus: BackgroundTaskBus;
  /** ADR-0005 账本；没有它时所有播报结算只改本层投影。 */
  private readonly ledger: BackgroundTaskLedger | null;
  /** 显式重试入口的状态机；没有账本时不存在（`retryBackgroundTask` 也不暴露）。 */
  private readonly retrier: BackgroundTaskRetrier | null;
  private state: LiveSessionState = initialLiveSessionState();
  /**
   * 不支持 `updateDynamicContext` 的旧假车道，仍然靠 `injectAnswer` 把结论补进下一轮。
   * 这两个集合只记「已经补过 / 已经由本层直接播过」，不保存汇报正文。
   */
  private readonly legacyInjectedIds = new Set<string>();
  private readonly directSpokenKeys = new Set<string>();
  /**
   * 已结算（非 pending）投递身份缓存：即便 64 条终态账本淘汰旧项，播报出队仍能
   * 跳过防双讲。键优先 deliveryId，legacy 无身份时才退回 taskId。
   */
  private readonly settledSkipKeys = new Set<string>();

  /**
   * 外部效果各自的提交账本。
   *
   * `reduceLiveSession` 只给出「期望外部变成什么」（desired）；这里分开记
   * 「已经确认送达」与「失败待补投」。单项失败只记自己那一类，下一批 effect
   * 不会被它挡住，也不整批重放；换代际时整本清掉，旧连接的失败值不会泄进新车道。
   */
  private confirmedSnapshot: string | null = null;
  private pendingSnapshot: { readonly snapshot: string; readonly epoch: Epoch } | null = null;
  private readonly confirmedCallIds = new Set<string>();
  private readonly pendingToolOutputs = new Map<string, string>();
  private readonly confirmedDeleteIds = new Set<string>();
  private readonly pendingDeleteIds = new Set<string>();
  private readonly pendingReports = new Map<string, BackgroundTaskReport>();
  /** 补投过程中可能同步触发新的 apply（announcer → 总线），防止递归重放。 */
  private flushingPending = false;

  private audioLane: LiveAudioLane | null = null;
  private taskReporter: ((report: BackgroundTaskReport) => void) | null = null;
  private announcer: AgentAnnouncer | null = null;
  /** 同步兜底那一次 `inner.reply` 还在等。插话只取消这一次，不取消后台总线。 */
  private foregroundActive = false;
  /** 正在等的那一次兜底的票据。对不上的 `cancelTurn` 直接丢掉。 */
  private activeForegroundTicket: TurnTicket | null = null;
  /** `dispose()` 之后所有异步恢复点都停在这里，不再派单、不再开口。 */
  private disposed = false;

  constructor(options: LiveOrchestratorOptions) {
    this.inner = options.inner;
    void options.tts;
    this.memory = options.memory;
    this.now = options.now ?? (() => Date.now());
    this.log = options.log ?? (() => {});
    this.backendDirective = options.backendDirective ?? LIVE_BACKEND_TASK_DIRECTIVE;
    this.refineAsr = options.refineAsr ?? null;
    this.onAsrRefined = options.onAsrRefined;
    this.refineHotwords = (options.refineHotwords ?? '').trim();
    this.ledger = options.ledger ?? null;
    this.bus = new BackgroundTaskBus({
      now: this.now,
      log: this.log,
      ...(options.ledger === undefined ? {} : { ledger: options.ledger }),
      runner: {
        execute: async (req) => {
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
              req.signal,
            );
            if (req.signal.aborted || this.disposed) {
              return { text: '', speech: '' };
            }
            query = refined.query;
            note = refined.note;
          }
          if (req.signal.aborted || this.disposed) {
            return { text: '', speech: '' };
          }
          const reply = await this.inner.reply(query, req.image, note);
          // S15.6：可续作 handoff 需要本轮 dsh 主会话 id。宿主证据取 provider
          // 当前 sessionId（reply 返回时已切到本轮会话）；缺省就不伪造。
          const dshSessionId = this.inner.sessionId;
          return {
            text: reply.text,
            speech: reply.speech,
            emotion: reply.emotion,
            ...(reply.asyncDispatched === true ? { asyncDispatched: true } : {}),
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
        cancelRunning: () => {
          this.inner.cancelTurn?.();
        },
      },
      onLifecycle: (ev) => {
        this.onBusLifecycle(ev);
      },
      onReport: (report) => {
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
    this.retrier = options.ledger === undefined
      ? null
      : new BackgroundTaskRetrier({
          ledger: options.ledger,
          inner: options.inner,
          log: this.log,
          isDisposed: () => this.disposed,
          // 续作分支没有总线派单；把新 attempt 同步投影进前台，回调结果才能
          // 按新 attemptId 命中 Live 当前投影并正常播出。
          onRetryStarted: (info) => {
            if (this.disposed) return;
            this.apply({
              type: 'task.lifecycle',
              taskId: info.taskId,
              status: 'queued',
              attemptId: info.attemptId,
              source: info.source,
              query: info.query,
              silent: info.silent,
            });
            this.apply({
              type: 'task.lifecycle',
              taskId: info.taskId,
              status: 'running',
              attemptId: info.attemptId,
              source: info.source,
              query: info.query,
              silent: info.silent,
            });
          },
          dispatch: (input) => this.dispatchRetry(input),
        });
    // dsh 自己的后台作业不另开嗓子：收进同一条总线，再由空窗交给 omni。
    this.inner.setAnnouncer?.((speech, emotion, meta) => {
      // legacy 路径刻意不摘宿主出口（见 dispose），迟到回调会走到这里：
      // 已释放的总线本身就是吸收态，这里再挡一道，不写队列也不回报。
      if (this.disposed) return;
      // meta 必须整份穿透：taskId/attemptId/childId 是严格回调归属的唯一凭据，
      // 只留 targetId 会让恢复后的回调全部退化成「无身份，仅审计」。
      this.bus.ingestExternalAnnouncement(speech, emotion, undefined, meta?.targetId, meta);
    });
  }

  /**
   * ADR-0005 §7 第 6 步：把账本各任务的**当前 attempt** 投影进 Live 数据面。
   *
   * 只读账本、只产生 `task.seeded`（最多带一条 `sync_omni_snapshot`），不派单、
   * 不续作、不写账。旧 attempt 的 pending 已由启动入口交给 AnnounceStore，
   * 这里不覆盖当前投影。由 `assembleStreamingAgent` 在构造完成后、接连接前调用。
   */
  seedRecoveredTasks(): number {
    const ledger = this.ledger;
    if (ledger === null || this.disposed) return 0;
    let seeded = 0;
    for (const task of ledger.list()) {
      const attempt = task.attempts.find((entry) => entry.attemptId === task.activeAttemptId);
      if (attempt === undefined) continue;
      const result = attempt.result;
      const canonicalUser = result?.canonicalUser;
      const summary = result?.summary;
      const verbatim = result?.verbatim;
      const emotion = result?.emotion;
      this.apply({
        type: 'task.seeded',
        taskId: task.taskId,
        attemptId: attempt.attemptId,
        ...(attempt.delivery === undefined ? {} : { deliveryId: attempt.delivery.deliveryId }),
        source: task.source,
        query: task.query,
        state: attempt.state,
        executed: attempt.state === 'completed',
        delivered: recoveredDeliveryState(task.silent, attempt),
        recovered: true,
        ...(canonicalUser === undefined ? {} : { canonicalUser }),
        ...(summary === undefined ? {} : { summary }),
        ...(verbatim === undefined ? {} : { verbatim }),
        ...(emotion === undefined ? {} : { emotion }),
      });
      seeded += 1;
    }
    return seeded;
  }

  get name(): string {
    return this.inner.name;
  }

  get sessionId(): string | null {
    return this.inner.sessionId ?? null;
  }

  /**
   * 显式重试入口（ADR-0005 §8「重试」、S18）。只在构造时给了账本才存在；
   * 无账本时为 `undefined`，与旧协议完全一致。恢复/超时/断线等自动路径
   * 绝不调用这个方法。
   */
  get retryBackgroundTask():
  ((taskId: string, reason?: string) => Promise<BackgroundRetryOutcome>) | undefined {
    const retrier = this.retrier;
    if (retrier === null) return undefined;
    return (taskId: string, reason?: string) => retrier.retry(taskId, reason);
  }

  /** 新执行分支：把已 start 的 attempt 接进总线，由同一条工人执行器派给 dsh。 */
  private async dispatchRetry(input: BackgroundRetryDispatchInput): Promise<BackgroundRetryOutcome> {
    if (this.disposed) {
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
    if (isCancelRequest(userText) && this.bus.hasActiveReportable()) {
      this.cancelReportable();
      return { text: CANCEL_LINE, speech: CANCEL_LINE, path: 'omni' };
    }
    return this.inner.reply(userText, image, note, turn);
  }

  /**
   * 按连接挂车道。`expected` 是调用方以为还挂着的那条：对不上就什么都不做，
   * 旧连接迟到的 `onClose` 不能把新连接的车道摘掉。
   *
   * 换上另一条非空车道时清掉上一条连接的后台去重。设备重连后轮次从 1 重新
   * 编号，旧的 `turn=1,2,3` 若还留在总线上，新连接的委派会被当成重复任务吞掉。
   */
  attachAudioLane(lane: FastLaneAudioLane | null, expected?: FastLaneAudioLane | null): void {
    if (expected !== undefined && this.audioLane !== expected) return;
    const next = lane as LiveAudioLane | null;
    const replaced = next !== null && next !== this.audioLane;
    this.audioLane = next;
    if (!replaced) return;
    this.bus.resetSession();
    this.legacyInjectedIds.clear();
    this.directSpokenKeys.clear();
    // 第一次挂车道、且此前没有任何外部投递时，新会话本来就是空的，不必额外
    // 发一条空快照。真正换代际（epoch 已越过第一代），或挂上来之前已经有过
    // 投递（例如断线期间只更新了本地状态），当前 desired 必须在新车道重投一次。
    const mustSync = this.state.epoch > 1
      || this.confirmedSnapshot !== null
      || this.pendingSnapshot !== null;
    // 旧连接上的工具回执 / 删项 / 汇报 / 失败快照都到不了新连接：
    // 失败值只能留在旧代际，不能借补投泄进新车道。
    this.resetEffectCommit();
    // S16.3 / R2-H13：换车道不是丢弃账本里仍 pending 的投递，它们由新车道/
    // 补播队列继续；旧连接上没有账本身份的 pending 仍按原行为收成 dropped。
    const preserveTaskIds = this.pendingLedgerDeliveryTaskIds();
    this.apply({
      type: 'lane.replaced',
      ...(preserveTaskIds.length === 0 ? {} : { preserveTaskIds }),
    });
    if (mustSync) this.syncDesiredSnapshot();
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

  /** 显式「别查了」。插话不走这里。 */
  cancelBackgroundTasks(): boolean {
    return this.cancelReportable();
  }

  /**
   * 插话作废的是前台这一轮。后台总线已经答应的任务继续跑。
   * 只有同步兜底（omni 不在，正在等 dsh 的那一句）才把取消转进去，
   * 而且票据必须对上正在等的那一次。
   */
  cancelTurn(ticket?: TurnTicket): void {
    if (this.disposed) return;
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
    if (this.disposed) return;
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

  reconcileTurnOutcome(info: {
    readonly ticket: TicketCoordinate;
    readonly truncated: boolean;
    readonly endedAtMs: number;
  }): void {
    this.apply({
      type: 'turn.reconciled',
      ticket: info.ticket,
      truncated: info.truncated,
      endedAtMs: info.endedAtMs,
    });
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
   * 后台播报队列出队前检查：若任务已经由前台代播、已播报或已取消，直接跳过不再二次发声。
   *
   * 现场 20261126-073558：Omni 已经读完单槽里的完整结论，回到 `listening` 后
   * `announceQueue` 又把同一条完整重播一遍（双讲）。
   *
   * 判据分层：带 deliveryId 时先问持久账本（账本 pending 就绝不凭内存跳过，
   * S16.4 / R2-M1）；没有账本身份才看本层投影与已结算缓存。两者任一给出终局
   * 都不该再开口。
   */
  shouldSkipBackgroundReport(item: DeliveryIdentity): boolean {
    // S16.4 / R2-M1：带 deliveryId 的条目先问账本。账本已给出终局才跳过；
    // 仍是 pending 时不得仅凭内存投影/结算缓存跳过（否则补播会被吞掉）。
    const durable = this.ledgerDeliveryState(item);
    if (durable !== undefined) return durable !== 'pending';
    const key = deliveryKeyOf(item);
    if (key !== undefined && (this.directSpokenKeys.has(key) || this.settledSkipKeys.has(key))) {
      return true;
    }
    if (item.taskId === undefined) return false;
    const task = this.state.tasks[item.taskId];
    if (task === undefined) return false;
    // 同一 task 可能有多次尝试：有 delivery 身份时只认这一条投递；旧 attempt
    // 已播不能让新 attempt 被 taskId 级别的终态误伤。无身份才退回旧语义。
    if (item.deliveryId !== undefined && item.deliveryId !== '') {
      return task.deliveryId === item.deliveryId && task.delivered !== 'pending';
    }
    if (item.attemptId !== undefined) {
      return task.attemptId === item.attemptId && task.delivered !== 'pending';
    }
    return task.delivered !== 'pending';
  }

  /** 账本里这条 delivery 的持久状态；缺少身份或账本时返回 undefined（走旧判据）。 */
  private ledgerDeliveryState(item: DeliveryIdentity): PersistedDelivery['state'] | undefined {
    const ledger = this.ledger;
    if (ledger === null || item.taskId === undefined) return undefined;
    const deliveryId = item.deliveryId;
    if (deliveryId === undefined || deliveryId === '') return undefined;
    let task: ReturnType<BackgroundTaskLedger['get']> = undefined;
    try {
      task = ledger.get(item.taskId);
    } catch {
      return undefined;
    }
    if (task === undefined) return undefined;
    const matched = task.attempts.find(
      (attempt) => attempt.delivery?.deliveryId === deliveryId,
    );
    if (matched?.delivery !== undefined) return matched.delivery.state;
    if (item.attemptId === undefined) return undefined;
    const attempt = task.attempts.find((entry) => entry.attemptId === item.attemptId);
    return attempt?.delivery?.state;
  }

  /**
   * S16.3：当前投影里带 deliveryId、且账本中仍为 pending 的任务。
   * `lane.replaced` 对它们保持 pending，交给新车道/补播队列。
   */
  private pendingLedgerDeliveryTaskIds(): string[] {
    const ledger = this.ledger;
    if (ledger === null) return [];
    const out: string[] = [];
    for (const [taskId, task] of Object.entries(this.state.tasks)) {
      if (task.deliveryId === undefined || task.deliveryId === '') continue;
      let persisted: ReturnType<BackgroundTaskLedger['get']> = undefined;
      try {
        persisted = ledger.get(taskId);
      } catch {
        continue;
      }
      const delivery = persisted?.attempts
        .find((attempt) => attempt.delivery?.deliveryId === task.deliveryId)?.delivery;
      if (delivery?.state === 'pending') out.push(taskId);
    }
    return out;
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
    playAudio: (answer: AgentAudioAnswer) => Promise<{
      readonly spokenBytes: number;
      readonly interrupted: boolean;
      readonly transcript: string;
    }>,
  ): Promise<'spoken' | 'defer' | 'fallback'> {
    if (this.disposed) return 'defer';
    // 纵深防御：`DialogRuntime` 出队前也会查一次，但别的调用方（bench、宠物环）
    // 可能直接把同一条汇报递进来。命中就 0 字节、不入队、不走 TTS。
    const taskId = item.taskId;
    const deliveryKey = deliveryKeyOf(item);
    if (taskId !== undefined && this.shouldSkipBackgroundReport(item)) {
      this.writeLog(
        `  播报    跳过 ${deliveryKey ?? taskId}（状态已为 ${this.state.tasks[taskId]?.delivered}，不再重复播报）`,
      );
      return 'spoken';
    }
    const lane = this.audioLane;
    if (
      lane === null
      || (typeof lane.enqueueSpeech !== 'function' && typeof lane.speakFromText !== 'function')
    ) {
      return 'fallback';
    }
    if (lane.canSpeakBackground?.() !== true) return 'defer';
    const prompt = buildLiveReportPrompt({
      query: item.query ?? '',
      summary: item.speech,
      needsConfirm: item.needsConfirm,
      verbatim: item.verbatim,
    });
    const answer = typeof lane.enqueueSpeech === 'function'
      ? lane.enqueueSpeech(prompt, { kind: 'announce', taskId: item.taskId, query: item.query })
      : lane.speakFromText?.(prompt, { taskId: item.taskId, query: item.query }) ?? null;
    if (answer === null) return 'defer';
    const res = await playAudio(answer);
    if (res.spokenBytes === 0 && !res.interrupted) {
      return this.disposed ? 'defer' : 'fallback';
    }
    if (deliveryKey !== undefined) rememberBoundedTaskId(this.directSpokenKeys, deliveryKey);
    this.apply({
      type: 'announce.settled',
      ...(item.taskId === undefined ? {} : { taskId: item.taskId }),
      ...(item.attemptId === undefined ? {} : { attemptId: item.attemptId }),
      ...(item.deliveryId === undefined ? {} : { deliveryId: item.deliveryId }),
      outcome: res.interrupted ? 'interrupted' : 'spoken',
      ...(item.query === undefined ? {} : { query: item.query }),
      summary: item.speech,
    });
    return 'spoken';
  }

  /**
   * 后台结论已经由某一侧念完（或被打断）。
   * 真车道靠单槽快照，不再 `injectAnswer`。
   * 旧假车道没有 `updateDynamicContext` 时，没被打断且还没补过，才按 spoken 回注一次。
   */
  noteFallbackAnnounceSpoken(item: FallbackItem, interrupted: boolean): void {
    this.apply({
      type: 'announce.settled',
      ...(item.taskId === undefined ? {} : { taskId: item.taskId }),
      ...(item.attemptId === undefined ? {} : { attemptId: item.attemptId }),
      ...(item.deliveryId === undefined ? {} : { deliveryId: item.deliveryId }),
      outcome: interrupted ? 'interrupted' : 'spoken',
      ...(item.query === undefined ? {} : { query: item.query }),
      summary: item.speech,
    });
    if (this.laneUsesSnapshot()) return;
    if (interrupted) return;
    const key = deliveryKeyOf(item);
    if (key !== undefined) {
      if (this.directSpokenKeys.has(key) || this.legacyInjectedIds.has(key)) return;
      rememberBoundedTaskId(this.legacyInjectedIds, key);
    }
    this.audioLane?.injectAnswer?.(item.query ?? '后台任务', item.speech, 'spoken');
  }

  /**
   * 一条后台汇报**从未开始**就被用户清掉（`DialogRuntime.clearAnnounce()`）。
   *
   * 这是 dropped 的唯一真实结算入口：走同一份 `LiveSessionState` / reducer，
   * 把 `pending → dropped`，刷新单槽快照；之后 `shouldSkipBackgroundReport()`
   * 自然返回真，不会再排进下一轮。已经 `spoken` / `interrupted` 的条目由
   * reducer 挡掉，不会被迟到的 dropped 改写。
   */
  settleAnnounceDropped(item: DeliveryIdentity & { readonly query?: string; readonly speech: string }): void {
    if (this.disposed || item.taskId === undefined) return;
    this.apply({
      type: 'announce.settled',
      taskId: item.taskId,
      ...(item.attemptId === undefined ? {} : { attemptId: item.attemptId }),
      ...(item.deliveryId === undefined ? {} : { deliveryId: item.deliveryId }),
      outcome: 'dropped',
      ...(item.query === undefined ? {} : { query: item.query }),
      summary: item.speech,
    });
  }

  /**
   * 把一条播报结算按完整身份写到账本。
   *
   * S20.4：这里与 reducer 用同一个 `readTaskIdentity` 结果。只有 ledger 身份
   * 才写账本；legacy（无 attempt/delivery）与畸形身份一律不写。只给 attemptId
   * 或只给 deliveryId 的合法事件会被补成三项齐全后再落账，和投影比较时用的
   * 是同一份身份。`recordDelivery` 对重复同一结局是幂等的，真正非法（例如
   * 已 spoken 又 dropped）只记日志，不能让一次迟到的结算打断正在进行的播报。
   */
  private recordLedgerDelivery(
    identity: LedgerTaskIdentity | null,
    outcome: 'spoken' | 'interrupted' | 'dropped',
  ): void {
    const ledger = this.ledger;
    if (ledger === null || identity === null) return;
    try {
      ledger.recordDelivery(identity.taskId, identity.attemptId, identity.deliveryId, outcome);
    } catch (error) {
      this.writeLog(`  账本    播报结算失败 ${identity.deliveryId}（${describeError(error)}）`);
    }
  }

  /**
   * `speakAnnounce` 失败只做可观测记录：失败**不是结算**，任务仍是 `pending`，
   * 由播报队列退避重试。这里绝不写 `announce.settled`，也不冒充 dropped/spoken。
   */
  noteAnnounceFailure(
    item: { readonly taskId?: string; readonly attemptId?: string; readonly deliveryId?: string; readonly speech: string },
    error: unknown,
  ): void {
    if (this.disposed) return;
    const key = deliveryKeyOf(item);
    const which = key === undefined ? '' : ` ${key}`;
    this.writeLog(`  播报    失败${which}：${describeError(error)}（保持待播，等待重试）`);
  }

  cancelBackgroundSpeech(): void {
    this.audioLane?.cancelBackgroundSpeech?.();
  }

  dispose(): void {
    if (this.disposed) return;
    this.disposed = true;
    this.foregroundActive = false;
    this.activeForegroundTicket = null;
    // 宿主槽是进程级的：带账本时，dispose 后迟到的回调必须断在总线之外，不能把
    // 结果或播报再写进已关闭的账本/连接（ADR-0005 的持久回调语义与资源释放）。
    //
    // 没有账本的 legacy 路径保持原 dispose 行为，不摘宿主出口：宿主（以及既有
    // fake）可能把 announcer 变成 null 当成错误，而规格要求无账本时现有协议不变。
    // 迟到播报由本层的 disposed 守卫与吸收态总线一起消化，不写 AnnounceStore、不回报；
    // 总线自己的 dispose 已经吸收在途工人。
    if (this.ledger !== null) this.inner.setAnnouncer?.(null);
    this.bus.dispose();
    this.legacyInjectedIds.clear();
    this.directSpokenKeys.clear();
    this.resetEffectCommit();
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
    const prevTasks = this.state.tasks;
    // S20.4：账本结算与投影比较共用这一份身份。畸形身份不写账本，投影侧
    // 也会由 reducer 用同一份 `readTaskIdentity` 结果拒绝。
    const settlementIdentity = event.type === 'announce.settled'
      ? readTaskIdentity(event)
      : null;
    const ledgerIdentity: LedgerTaskIdentity | null =
      settlementIdentity !== null && settlementIdentity.kind === 'ledger' ? settlementIdentity : null;
    const reduced = reduceLiveSession(this.state, event);
    this.state = reduced.state;
    // 播报结算要同时落到持久账本：Live 投影只保留当前 attempt，旧 attempt
    // 的 dropped/spoken 必须由账本单独结算（ADR-0005 §4.2/§4.3）。失败仍保持
    // `pending`，这里不写任何账。
    if (event.type === 'announce.settled') {
      this.recordLedgerDelivery(ledgerIdentity, event.outcome);
    }
    if (event.type === 'lane.replaced') {
      this.settledSkipKeys.clear();
    } else {
      // 结算键优先 deliveryId：同一 task 的新 attempt 不能被旧 attempt 的
      // 已播/已丢弃状态压住。legacy 无身份时才退回 taskId。
      // 畸形身份不改写投影，也不能留下 settle 缓存（S20.4）；legacy 结算
      // 同样不能给带账本身份的当前投影留下 taskId 级缓存。
      if (event.type === 'announce.settled' && settlementIdentity !== null) {
        const projected = event.taskId === undefined ? undefined : prevTasks[event.taskId];
        const projectedIdentity = projected === undefined ? null : readTaskIdentity(projected);
        const cacheable = settlementIdentity.kind === 'ledger'
          || projectedIdentity === null
          || sameTaskIdentity(projectedIdentity, settlementIdentity);
        if (cacheable) {
          const key = deliveryKeyOf(event);
          if (key !== undefined) this.rememberSettledSkip(key);
        }
      }
      for (const taskId of Object.keys(prevTasks)) {
        const previous = prevTasks[taskId];
        const next = this.state.tasks[taskId];
        if (next === undefined || next.delivered !== 'pending') {
          const key = previous === undefined ? taskId : (deliveryKeyOf(previous) ?? taskId);
          this.rememberSettledSkip(key);
        }
      }
      for (const task of Object.values(this.state.tasks)) {
        if (task.delivered !== 'pending') {
          this.rememberSettledSkip(deliveryKeyOf(task) ?? task.taskId);
        }
      }
    }
    for (const effect of reduced.effects) this.runEffect(effect);
  }

  private rememberSettledSkip(key: string): void {
    if (this.settledSkipKeys.has(key)) return;
    this.settledSkipKeys.add(key);
    while (this.settledSkipKeys.size > 512) {
      const oldest = this.settledSkipKeys.values().next().value;
      if (oldest === undefined) break;
      this.settledSkipKeys.delete(oldest);
    }
  }

  private runEffect(effect: LiveSessionEffect): void {
    switch (effect.type) {
      case 'send_tool_output':
        this.commitToolOutput(effect.callId, effect.output);
        return;
      case 'delete_omni_items':
        if (effect.itemIds.length > 0) this.commitDelete(effect.itemIds);
        return;
      case 'sync_omni_snapshot':
        this.commitSnapshot(effect.snapshot);
        return;
      case 'emit_ui_asr_replace':
        // 纠偏字幕已经附在 deliver_report 上，交给 taskReporter，这里不再单发。
        return;
      case 'deliver_report':
        this.commitReport(this.reportForDelivery(effect));
        return;
      default: {
        const neverEffect: never = effect;
        return neverEffect;
      }
    }
  }

  /** 一次补投尝试：只补失败的那几类，已经成功的同值不再发。 */
  private flushPendingEffects(): void {
    if (this.disposed || this.flushingPending) return;
    this.flushingPending = true;
    try {
      const snapshot = this.pendingSnapshot;
      if (snapshot !== null) {
        if (snapshot.epoch !== this.state.epoch) {
          // 上一代际的失败值已经不可达；新车道由 `lane.replaced` 自己对齐。
          this.pendingSnapshot = null;
        } else {
          this.commitSnapshot(snapshot.snapshot);
        }
      }
      for (const [callId, output] of [...this.pendingToolOutputs]) {
        this.commitToolOutput(callId, output);
      }
      if (this.pendingDeleteIds.size > 0) {
        this.commitDelete([...this.pendingDeleteIds]);
      }
      for (const report of [...this.pendingReports.values()]) {
        this.commitReport(report);
      }
    } finally {
      this.flushingPending = false;
    }
  }

  /**
   * 快照的提交边界：`reduceLiveSession` 已经把它记成 desired（`lastSnapshot`），
   * 只有车道真的收下才算「确认送达」。失败只留这一份最新值，下一次外部意图
   * （用户开口 / 后台生命周期）补投一次；同值已经送达的直接跳过。
   */
  private commitSnapshot(snapshot: string): void {
    if (this.disposed) return;
    if (snapshot === this.confirmedSnapshot) {
      this.pendingSnapshot = null;
      return;
    }
    const lane = this.audioLane;
    if (lane === null || typeof lane.updateDynamicContext !== 'function') {
      // 旧假车道没有控制面：没有可失败的投递；真车道挂上来时按代际重投。
      this.confirmedSnapshot = snapshot;
      this.pendingSnapshot = null;
      return;
    }
    try {
      lane.updateDynamicContext(snapshot);
      this.confirmedSnapshot = snapshot;
      this.pendingSnapshot = null;
    } catch (error) {
      this.pendingSnapshot = { snapshot, epoch: this.state.epoch };
      this.writeLog(`  快照    投递失败（${describeError(error)}），留待下一次意图补投`);
    }
  }

  /**
   * 工具回执按 `callId` 去重：同一个 callId 只成功一次，失败不记账。
   * 换 callId 照发；失败的那条留在待补投表里，同批其它 effect 继续跑。
   */
  private commitToolOutput(callId: string, output: string): void {
    if (this.disposed) return;
    if (this.confirmedCallIds.has(callId)) {
      this.pendingToolOutputs.delete(callId);
      return;
    }
    const lane = this.audioLane;
    if (lane === null || typeof lane.sendFunctionCallOutput !== 'function') {
      this.confirmedCallIds.add(callId);
      this.pendingToolOutputs.delete(callId);
      return;
    }
    try {
      lane.sendFunctionCallOutput(callId, output);
      this.confirmedCallIds.add(callId);
      this.pendingToolOutputs.delete(callId);
    } catch (error) {
      this.pendingToolOutputs.set(callId, output);
      this.writeLog(`  工具    回执投递失败 ${callId}（${describeError(error)}），留待下一次意图补投`);
    }
  }

  /** 删项失败不能永久记成已清空：同一批 id 留在待补投里，成功后才记账。 */
  private commitDelete(itemIds: readonly string[]): void {
    if (this.disposed) return;
    const fresh: string[] = [];
    for (const id of itemIds) {
      if (id === '') continue;
      if (this.confirmedDeleteIds.has(id)) {
        this.pendingDeleteIds.delete(id);
        continue;
      }
      fresh.push(id);
    }
    if (fresh.length === 0) return;
    const lane = this.audioLane;
    if (lane === null || typeof lane.deleteItems !== 'function') {
      for (const id of fresh) {
        this.confirmedDeleteIds.add(id);
        this.pendingDeleteIds.delete(id);
      }
      return;
    }
    try {
      lane.deleteItems(fresh);
      for (const id of fresh) {
        this.confirmedDeleteIds.add(id);
        this.pendingDeleteIds.delete(id);
      }
    } catch (error) {
      for (const id of fresh) this.pendingDeleteIds.add(id);
      this.writeLog(`  删除    失败（${describeError(error)}），留待下一次意图补投`);
    }
  }

  /** 汇报投递失败留在待补投里；成功一次后同 taskId 不再重复。 */
  private commitReport(report: BackgroundTaskReport): void {
    if (this.disposed) return;
    const key = report.deliveryId ?? report.taskId;
    const pending = this.pendingReports.get(key) ?? report;
    try {
      this.deliverReport(pending);
      this.pendingReports.delete(key);
    } catch (error) {
      this.pendingReports.set(key, pending);
      this.writeLog(`  汇报    投递失败 ${key}（${describeError(error)}），留待下一次意图补投`);
    }
  }

  private resetEffectCommit(): void {
    this.confirmedSnapshot = null;
    this.pendingSnapshot = null;
    this.confirmedCallIds.clear();
    this.pendingToolOutputs.clear();
    this.confirmedDeleteIds.clear();
    this.pendingDeleteIds.clear();
    this.pendingReports.clear();
  }

  /**
   * 新车道没有旧连接的控制面上下文：把当前 desired 快照重投一次。
   * 文本和旧车道最后确认的一样也要发 —— 收下的是**另一条连接**。
   */
  private syncDesiredSnapshot(): void {
    if (this.disposed) return;
    const lane = this.audioLane;
    if (lane === null || typeof lane.updateDynamicContext !== 'function') return;
    if (this.state.lastSnapshot === this.confirmedSnapshot) return;
    this.commitSnapshot(this.state.lastSnapshot);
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

  private onBusLifecycle(ev: BackgroundTaskLifecycleEvent): void {
    // 后台生命周期也是一个新的外部意图：先补投上一批失败的 effect，
    // 再处理这一条（补投自身失败不会挡住下面的状态推进）。
    this.flushPendingEffects();
    const identity = {
      ...(ev.attemptId === undefined ? {} : { attemptId: ev.attemptId }),
      ...(ev.deliveryId === undefined ? {} : { deliveryId: ev.deliveryId }),
    };
    switch (ev.type) {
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
          silent: true,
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
          silent: true,
        });
        return;
      default: {
        const neverEv: never = ev;
        return neverEv;
      }
    }
  }

  /**
   * S16.2：Live 没有公开的生命周期重放入口，因此以账本当前 activeAttemptId
   * 作为「这次 queued 是否属于新 attempt」的判据。无身份 / 无账本保持旧行为。
   */
  private queuedMatchesLedgerActiveAttempt(
    ev: Extract<BackgroundTaskLifecycleEvent, { type: 'queued' }>,
  ): boolean {
    const ledger = this.ledger;
    if (ledger === null || ev.attemptId === undefined) return true;
    let persisted: ReturnType<BackgroundTaskLedger['get']> = undefined;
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
    identity: { readonly attemptId?: string; readonly deliveryId?: string },
  ): BackgroundTaskReport {
    if (identity.attemptId === undefined && identity.deliveryId === undefined) return report;
    return { ...report, ...identity };
  }

  private deliverReport(report: BackgroundTaskReport): void {
    const reporter = this.taskReporter;
    if (reporter !== null) {
      reporter(report);
      return;
    }
    this.announcer?.(report.summary, report.emotion);
  }

  private laneUsesSnapshot(): boolean {
    return typeof this.audioLane?.updateDynamicContext === 'function';
  }

  private cancelReportable(): boolean {
    const cancelled = this.bus.cancelAll('user_cancel');
    if (cancelled) {
      this.apply({ type: 'task.cancelled_all' });
      return true;
    }
    if (this.inner.hasActiveBackgroundWork?.() === true) {
      this.inner.cancelTurn?.();
      return true;
    }
    return false;
  }

  /** 用户先开口。真车道的未播结论已在单槽里；旧假车道才把每条补进下一轮一次。 */
  private flushUnspoken(): void {
    const lane = this.audioLane;
    if (lane === null || this.laneUsesSnapshot()) return;
    if (typeof lane.injectAnswer !== 'function') return;
    for (const task of listUnspokenReports(this.state)) {
      const key = deliveryKeyOf(task) ?? task.taskId;
      if (this.legacyInjectedIds.has(key)) continue;
      rememberBoundedTaskId(this.legacyInjectedIds, key);
      lane.injectAnswer(task.query, task.summary ?? '', 'unspoken');
    }
  }

  /** 总线拒绝（队列满/已释放）或句柄已取消：这一笔不能写进 Live 账本。 */
  private isRejectedHandle(handle: BackgroundTaskHandle): boolean {
    return handle.accepted === false || handle.state() === 'cancelled';
  }

  /** 工具调用被拒也要闭环：回明确的 busy 回执，等 Omni 自己决定怎么跟用户说。 */
  private rejectToolCallOutput(callId: string | null | undefined): void {
    if (typeof callId !== 'string' || callId === '') return;
    this.commitToolOutput(callId, BUSY_TOOL_OUTPUT);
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
    if (this.disposed) return { text: '', speech: '' };
    this.foregroundActive = true;
    this.activeForegroundTicket = turn?.ticket ?? null;
    try {
      const reply = await this.inner.reply(text, image, note, turn);
      if (this.disposed) return { text: '', speech: '' };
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
   */
  private async *speakViaOmni(
    prompt: string,
    signal: AbortSignal,
    kind: 'ack' | 'announce',
    query?: string,
  ): AsyncGenerator<EngineEvent, { readonly spokenBytes: number; readonly spokenText: string }> {
    if (signal.aborted || this.disposed || prompt.trim() === '') {
      return { spokenBytes: 0, spokenText: '' };
    }
    const lane = this.audioLane;
    if (lane === null) {
      return { spokenBytes: 0, spokenText: '' };
    }
    const answer: (AgentAudioAnswer & { interrupt?(): void }) | null = typeof lane.enqueueSpeech === 'function'
      ? lane.enqueueSpeech(prompt, { kind, ...(query === undefined ? {} : { query }) })
      : (lane.canSpeakBackground?.() !== false
        ? lane.speakFromText?.(prompt, query === undefined ? undefined : { query }) ?? null
        : null);
    if (answer === null) {
      return { spokenBytes: 0, spokenText: '' };
    }

    const gate = createAbortGate(signal);
    const iter = answer.chunks[Symbol.asyncIterator]();
    let spokenBytes = 0;
    let said = 0;
    try {
      for (;;) {
        if (signal.aborted || this.disposed) {
          answer.interrupt?.();
          return { spokenBytes, spokenText: answer.transcript() };
        }
        const step = iter.next();
        const winner = await Promise.race([step, gate.done]);
        if (winner === undefined || signal.aborted || this.disposed) {
          answer.interrupt?.();
          void Promise.resolve(step).catch(() => {});
          void Promise.resolve(iter.return?.()).catch(() => {});
          return { spokenBytes, spokenText: answer.transcript() };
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
          const delta = text.slice(said);
          said = text.length;
          yield { type: 'text', delta };
        }
      }
    } finally {
      gate.cancel();
    }
    const finalText = answer.transcript();
    if (finalText.length > said && !signal.aborted && !this.disposed) {
      yield { type: 'text', delta: finalText.slice(said) };
    }
    return { spokenBytes, spokenText: finalText };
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
    if (signal.aborted || this.disposed) return;
    const said = res.spokenText.trim();
    this.remember(turn, said, 'live');
    yield { type: 'done', fullText: said, speech: said };
  }

  private async *fallbackDsh(
    turn: TurnInput,
    signal: AbortSignal,
    meta: MetaEvent,
  ): AsyncGenerator<EngineEvent> {
    if (signal.aborted || this.disposed) return;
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
    if (signal.aborted || this.disposed) return;
    const reply = await this.askForeground(
      refined.query,
      toAgentImage(turn),
      refined.note,
      turnContext(turn),
    );
    if (signal.aborted || this.disposed) return;
    // dsh 也是文本 LLM：首 token 延迟是真的，照实透出（`llm.first` / `turn.report`）。
    // omni 直出那条没有这个相位，所以只在这一条兜底路径上补。
    yield reply.firstTokenMs === undefined ? meta : { ...meta, firstTokenMs: reply.firstTokenMs };
    // dsh 已把任务异步移交后台，本轮主对话到此为止：不要拿空文本去播报。
    // 前台用 omni 补一句短回执，账本记成 live（说话的是 omni）。
    if (reply.asyncDispatched === true) {
      const ack = yield* this.speakViaOmni(
        buildLiveAckPrompt('delegate', turn.text),
        signal,
        'ack',
        turn.text,
      );
      if (signal.aborted || this.disposed) return;
      const said = ack.spokenText.trim();
      this.remember(turn, said, 'live');
      yield { type: 'done', fullText: said, speech: said };
      return;
    }
    // Pure Live 禁止调用外部 TTS：车道若已恢复则尝试让 omni 自己说，否则仅下发文本收尾。
    if (reply.speech.trim() !== '') {
      const prompt = buildLiveReportPrompt({ query: turn.text, summary: reply.speech });
      yield* this.speakViaOmni(prompt, signal, 'announce', turn.text);
    }
    if (signal.aborted || this.disposed) return;
    this.remember(turn, reply.speech, 'dsh');
    yield { type: 'done', fullText: reply.text, speech: reply.speech };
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
    let sawDelegate = false;
    let supplemented = false;
    let linkedTaskId: string | undefined;
    for await (const ev of source) {
      if (signal.aborted || this.disposed) break;
      if (ev.type === 'audio') {
        // 真服务上 function_call 比首块音频早约 150 ms。到这里还没标 delegate，
        // 就是准备把未核实的话播出去。一字节都不交出去。
        if (
          guardBackground
          && audioBytes === 0
          && !sawDelegate
          && (answer?.delegateReason?.() ?? null) === null
        ) {
          this.writeLog('  直播    守卫轮前台未调工具，拦截未核实音频并转交后台');
          this.audioLane?.discard?.();
          const early = this.dispatchEarly(turn, answer?.assistantItemIds?.() ?? []);
          await Promise.resolve();
          if (signal.aborted || this.disposed) return;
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
          if (signal.aborted || this.disposed) return;
          const said = ack.spokenText.trim();
          this.remember(turn, said, 'live', this.recordedExtra(null, early.taskId));
          yield { type: 'done', fullText: said, speech: said };
          return;
        }
        audioBytes += ev.pcm.byteLength;
        yield ev;
        continue;
      }
      if (ev.type === 'delegate') {
        sawDelegate = true;
        // 主查询、播报提示、turn.delegated 共用这一份：用户原话。改写只进注记。
        const query = primaryDelegateQuery(turn.text, ev.rewrittenQuery);
        const toolCallId = ev.callId ?? answer?.delegateCallId?.() ?? null;
        const handle = this.dispatchTracked({
          turnNo: turn.no,
          source: 'tool_call',
          query,
          note: turn.note,
          ...(turn.utterancePcm === undefined ? {} : { utterancePcm: turn.utterancePcm }),
        }, composeDelegateHint(ev.rewrittenQuery ?? '', turn.text), turn.asrCandidates);
        if (this.isRejectedHandle(handle)) {
          this.writeLog('  直播    tool_call 委派被队列拒绝，不写账本，回 busy 工具回执');
          this.rejectToolCallOutput(toolCallId);
          continue;
        }
        // 总线按轮次去重返回了已完成/失败的终态句柄，但该任务已被 64 条终态账本淘汰：
        // 绝不能再发 turn.delegated 重建一个永远等不到结算的 queued 记录。
        const handleState = handle.state();
        if (
          (handleState === 'completed' || handleState === 'failed')
          && this.state.tasks[handle.taskId] === undefined
        ) {
          if (toolCallId !== null && toolCallId !== '') {
            this.commitToolOutput(
              toolCallId,
              JSON.stringify({ status: 'already_finished', taskId: handle.taskId }),
            );
          }
          continue;
        }
        linkedTaskId = handle.taskId;
        this.apply({
          type: 'turn.delegated',
          turnNo: turn.no,
          rawAsr: turn.text,
          query,
          taskId: handle.taskId,
          ...(handle.attemptId === undefined ? {} : { attemptId: handle.attemptId }),
          ...(handle.deliveryId === undefined ? {} : { deliveryId: handle.deliveryId }),
          toolCallId,
          omniUserItemId: answer?.userItemId?.() ?? null,
          omniAssistantItemIds: answer?.assistantItemIds?.() ?? [],
          nowMs: this.now(),
        });
        yield ev;
        yield { type: 'meta', path: 'omni', delegate: ev.reason, nonBlocking: true };
        if (audioBytes === 0 && !signal.aborted && !this.disposed) {
          this.writeLog('  直播    omni 转交但没有音频，排队用提示词让 omni 自己补一句');
          const ack = yield* this.speakViaOmni(
            buildLiveAckPrompt('delegate', query),
            signal,
            'ack',
            query,
          );
          audioBytes += ack.spokenBytes;
          ackText = ack.spokenText.trim();
        }
        continue;
      }
      if (ev.type === 'done') {
        const origSaid = (ev.speech ?? ev.fullText).trim();
        // 补派必须赶在 remember 之前入队：工人晚一个微任务开跑，注记在 dispatch 时已经封好。
        // 有音频却没 delegate 的，已经在首块之前 return 了。这里留下的是 0 音频边界。
        let preferAck = false;
        if (guardBackground && !sawDelegate && !signal.aborted && !this.disposed) {
          const early = this.dispatchEarly(turn, answer?.assistantItemIds?.() ?? []);
          supplemented = true;
          await Promise.resolve();
          if (signal.aborted || this.disposed) break;
          if (early === null) {
            this.writeLog('  直播    守卫轮补派被队列拒绝，拦截未核实文案且不发已交办元数据');
            yield { type: 'done', fullText: '', speech: '' };
            return;
          } else {
            linkedTaskId = early.taskId;
            yield { type: 'meta', path: 'omni', delegate: 'task', nonBlocking: true };
            if (audioBytes === 0 && !signal.aborted && !this.disposed) {
              const ack = yield* this.speakViaOmni(
                buildLiveAckPrompt('delegate', turn.text),
                signal,
                'ack',
                turn.text,
              );
              audioBytes += ack.spokenBytes;
              ackText = ack.spokenText.trim();
              preferAck = true;
              if (signal.aborted || this.disposed) break;
            }
          }
        }
        // 同一轮严格互斥：要么在首块音频前走守卫轮丢弃前台直答并派后台，
        // 要么由前台直接回答；不再在直答放完后再事后补派 dsh 造成双答。
        if (signal.aborted || this.disposed) break;
        const said = preferAck ? (ackText || origSaid) : (origSaid !== '' ? origSaid : ackText);
        this.remember(turn, said, 'live', this.recordedExtra(answer, linkedTaskId));
        if ((preferAck && ackText !== '') || (origSaid === '' && ackText !== '')) {
          yield { type: 'done', fullText: ackText, speech: ackText };
        } else {
          yield ev;
        }
        continue;
      }
      yield ev;
    }
    // 守卫轮：Omni 自己发了 delegate 就走上面的 tool_call，主查询仍是用户原话。
    // 整段结束仍没有，才用原话补一笔 early_rule。中止或已释放不再派。
    if (guardBackground && !sawDelegate && !supplemented && !signal.aborted && !this.disposed) {
      this.dispatchEarly(turn, answer?.assistantItemIds?.() ?? []);
    }
  }

  /** 车道现在还能让 omni 开口：封段可认领，或者健康到能按文本答。 */
  private laneCanAnswer(): boolean {
    const lane = this.audioLane;
    if (lane === null) return false;
    return lane.willServe() || lane.canAnswerText?.() === true;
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
      ...(handle.deliveryId === undefined ? {} : { deliveryId: handle.deliveryId }),
      ...(omniAssistantItemIds === undefined ? {} : { omniAssistantItemIds }),
    });
    return handle;
  }

  private async *respond(turn: TurnInput, signal: AbortSignal): AsyncGenerator<EngineEvent> {
    if (this.disposed || signal.aborted) return;
    // 用户开口是一个新的外部意图：上一次失败的快照 / 回执 / 删项 / 汇报在这里补投。
    // 补投只认各自失败的那一类，不会重放已经成功的项。
    this.flushPendingEffects();
    this.flushUnspoken();
    if (this.disposed || signal.aborted) return;

    const lane = this.audioLane;
    const subject = extractQuestionSubject(turn.text);
    const entityAlreadyVerified = subject !== null && hasVerifiedContextFor(this.state, subject);
    // 同 `commitSeq` 的显著分歧只看第一条：候选列表本来按句绑定，跨号不配对。
    const divergence = turn.asrCandidates?.[0];
    const decision = decideLiveTurn({
      text: turn.text,
      hasImage: turn.hasImage && turn.image !== undefined,
      cancelActive: isCancelRequest(turn.text)
        && (this.bus.hasActiveReportable() || this.inner.hasActiveBackgroundWork?.() === true),
      photoHandOff: this.photoCanHandOff(),
      laneCanAnswer: this.laneCanAnswer(),
      willServe: lane?.willServe() === true,
      canTryText: typeof lane?.answerFromText === 'function',
      hasAsrDivergence: divergence !== undefined,
      ...(entityAlreadyVerified ? { entityAlreadyVerified: true } : {}),
    });

    if (
      decision !== 'cancel_bg'
      && decision !== 'photo_delegate'
      && decision !== 'confirm_asr'
      && looksMemorable(turn.text)
    ) {
      this.dispatchTracked({ source: 'memory_silent', silent: true, query: turn.text });
    }

    switch (decision) {
      case 'cancel_bg':
        this.cancelReportable();
        this.audioLane?.discard?.();
        this.writeLog('  直播    用户取消后台任务');
        yield* this.speakAck(turn, signal, 'cancel', { type: 'meta', path: 'omni' });
        return;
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
        yield* this.speakAck(turn, signal, 'photo', {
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
        yield* this.speakAck(turn, signal, 'clock', {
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
          yield* this.fallbackDsh(turn, signal, { type: 'meta', path: 'dsh', delegate: 'task' });
          return;
        }
        if (isClockTimeRequest(turn.text)) {
          this.writeLog('  直播    问时间时 omni 不可用，同步交给 dsh');
        }
        yield* this.fallbackDsh(turn, signal, { type: 'meta', path: 'dsh' });
        return;
      case 'confirm_asr': {
        // 没有候选就按直答走：路由只是在有分歧时才可能给出这个分支。
        if (divergence === undefined) {
          yield* this.playOmni(turn, signal, false);
          return;
        }
        if (!this.photoCanHandOff()) {
          this.writeLog('  直播    听岔分歧但车道不可用，降级同步交给 dsh 并带双候选');
          yield* this.fallbackDsh(turn, signal, { type: 'meta', path: 'dsh' });
          return;
        }
        // 推测直答一个字都不能放：先丢掉在途音频，再让 Omni 用自己的嗓子问哥。
        this.audioLane?.discard?.();
        this.writeLog('  直播    同 commitSeq 分歧，丢弃推测直答并让 Omni 向哥确认');
        yield { type: 'meta', path: 'omni' };
        const prompt = buildAsrConfirmPrompt(divergence.finalSentence, divergence.preCommitPartial);
        const confirm = yield* this.speakViaOmni(prompt, signal, 'ack', turn.text);
        if (signal.aborted || this.disposed) return;
        // 账本记定稿：绝不静默把 `turn.text` 换成未经验证的 partial。
        const said = confirm.spokenText.trim();
        if (said === '' && confirm.spokenBytes === 0) {
          this.writeLog('  直播    Omni 确认未出声，降级同步交给 dsh 并带双候选');
          yield* this.fallbackDsh(turn, signal, { type: 'meta', path: 'dsh' });
          return;
        }
        this.remember(turn, said, 'live');
        yield { type: 'done', fullText: said, speech: said };
        return;
      }
      case 'live_with_bg_guard':
      case 'live_direct':
        yield* this.playOmni(turn, signal, decision === 'live_with_bg_guard');
        return;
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
    if (lane === null || signal.aborted || this.disposed) {
      if (!signal.aborted && !this.disposed) {
        yield* this.fallbackDsh(turn, signal, { type: 'meta', path: 'dsh' });
      }
      return;
    }
    const answered = lane.answerFromText?.(turn.text) ?? null;
    if (signal.aborted || this.disposed) return;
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
}
