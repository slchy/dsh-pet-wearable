/**
 * 纯级联管线的 agent：`VOICE_PIPELINE=cascade` 时只用这一条。
 *
 * 短闲聊走 `FastLlmClient`，其余交给内层 dsh。路由里 `live` 恒为 `'off'`
 * —— 本文件不接音频直出，也不实现那条车道的可选方法。
 *
 * 出话热路径是 {@link CascadeAgent.toEngine}：`reply()` 的文本增量直接送
 * `tts.synthesizeStream`，流式失败再退回整段 `synthesize`。
 */
import { randomUUID } from 'node:crypto';

import { cleanForSpeech } from '../agent.ts';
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
import { attemptRefKey, readAttemptRef, type AttemptRef } from '../task-identity.ts';
import type { TaskResultEnvelope } from '../task-envelope.ts';
import { parseTaskResultEnvelope } from '../task-envelope.ts';
import type { HostSettledEvent, HostSettledStatus } from '../session/types.ts';
import {
  asTurnGen,
  asTurnNo,
  nextTurnGen,
  type CommitSeq,
  type TicketCoordinate,
  type TurnGen,
} from '../causal.ts';
import { ConversationLedger, type LedgerLane, type LedgerTurn } from '../conversation-ledger.ts';
import type { TurnTicket } from '../dialog-fsm.ts';
import { parseEmotion } from '../emotion.ts';
import type { EngineEvent, FastVoiceEngine, TurnInput } from '../engine-contract.ts';
import { createAbortGate, EventQueue, spokenFromStream } from '../engines/stream-utils.ts';
import { EVENTS } from '../events.ts';
import { FastLlmClient, type FastAnswer } from '../fast-llm-client.ts';
import {
  SYSTEM_PROMPT_PLAIN,
  SYSTEM_PROMPT_WITH_DELEGATE,
  TASK_RULE,
  TASK_RULE_PLAIN,
} from '../persona.ts';
import { normalizeForCompare, PrefetchSlot, SPEC_MIN_CHARS } from '../prefetch-slot.ts';
import { rollbackNeedsCompensation } from '../providers.ts';
import type {
  AgentAnnouncer,
  AgentImage,
  AgentProvider,
  AgentReplyView,
  AnnounceMeta,
  BackgroundRetryOutcome,
  DelegateReason,
  TtsProvider,
  TurnContext,
} from '../providers.ts';
import { SentencePump } from '../sentence-pump.ts';
import { TokenQueue } from '../token-queue.ts';
import {
  isCancelRequest,
  looksLikeAnswer,
  looksMemorable,
  routeTurn,
  type RouteDecision,
} from '../turn-router.ts';

const STATUS_HINTS: readonly string[] = [
  '好了吗', '好了没', '好了没有', '好没好', '弄好了吗', '搞定了吗',
  '查到了吗', '查到没', '查到没有', '找到了吗', '找到没',
  '还在跑', '在跑吗', '跑完了吗', '完事了吗', '完成了吗', '结束了吗',
  '怎么样了', '进展', '到哪了', '还没好', '还要多久', '好了嘛',
];

const STATUS_BLOCKERS: readonly string[] = ['请', '帮', '给我', '替我', '一下'];

function isStatusQuestion(text: string): boolean {
  const trimmed = text.trim();
  if (trimmed === '') return false;
  if (STATUS_BLOCKERS.some((word) => trimmed.includes(word))) return false;
  return STATUS_HINTS.some((word) => trimmed.includes(word));
}

const WINDOW_CHARS = 800;
const WINDOW_MESSAGES = 8;

const ASK_MARKERS: readonly string[] = [
  '？', '?', '吗', '呢', '嘛', '哪', '什么', '怎么', '为什么', '多少', '是否',
  '要不要', '能不能', '可不可以', '说一下', '告诉我',
];

function awaitsReply(speech: string): boolean {
  const trimmed = speech.trim();
  if (trimmed === '') return false;
  return ASK_MARKERS.some((word) => trimmed.includes(word));
}

/** 只挡形态：空、超长、阿拉伯数字。语义委派交给模型的 `[[DELEGATE]]`。 */
export function isFastCandidate(text: string, maxChars = 14): boolean {
  const core = text.replace(/[\s。.,，!！?？、~～…\-—]/g, '');
  if (core.length === 0 || core.length > maxChars) return false;
  return !/[0-9０-９]/.test(core);
}

type InnerMode = 'pass' | 'buffer' | 'drop';

export interface CascadeAgentOptions {
  readonly inner: AgentProvider;
  /** 空串 = 快车道关着，短句也进 dsh */
  readonly apiKey?: string;
  readonly model?: string;
  readonly baseUrl?: string;
  readonly timeoutMs?: number;
  readonly totalMs?: number;
  readonly maxChars?: number;
  /** 攒满这么多轮快车道回答就强制交给 dsh。`0` = 不因计数强制转交 */
  readonly keepTurns?: number;
  readonly speculate?: boolean;
  readonly delegateEnabled?: boolean;
  readonly hedge?: number;
  readonly prefetch?: boolean;
  readonly partialSpeculate?: boolean;
  readonly cancelMode?: 'rpc' | 'interrupt' | 'off';
  readonly taskStatus?: () => string;
  readonly memory?: (userText: string) => readonly string[];
  readonly fetchImpl?: typeof fetch;
  readonly now?: () => number;
  readonly log?: (line: string) => void;
  readonly windowChars?: number;
  readonly specMinChars?: number;
  readonly audit?: (name: string, data: Record<string, unknown>) => void;
  /** ADR-0005：带账本时把每轮信封、异步 handoff 与回调路由接进快车道。 */
  readonly ledgerBridge?: CascadeLedgerBridge;
}

export interface CascadeEngineOptions {
  /** `firstSynthAtMs` 用的时钟。缺省跟 agent 的 `now` 同一把 */
  readonly now?: () => number;
}

/**
 * 纯级联 agent。实现 {@link AgentProvider} 里级联用得到的可选方法；
 * 音频直出那一组不在这个类上。
 */
export class CascadeAgent implements AgentProvider {
  private readonly inner: AgentProvider;
  private readonly apiKey: string;
  private readonly llm: FastLlmClient;
  private readonly slots: PrefetchSlot;
  private readonly maxChars: number;
  private readonly keepTurns: number;
  private readonly pendingCap: number;
  private droppedTurns = 0;
  private reportedDropped = 0;
  private readonly windowChars: number;
  private readonly specMinChars: number;
  private readonly speculate: boolean;
  private readonly delegateEnabled: boolean;
  private readonly prefetchEnabled: boolean;
  private readonly partialSpeculate: boolean;
  private speculateStarts = 0;
  private readonly cancelMode: 'rpc' | 'interrupt' | 'off';
  private readonly statusFacts: (() => string) | undefined;
  private readonly memory: ((userText: string) => readonly string[]) | undefined;
  private readonly now: () => number;
  private readonly log: (line: string) => void;
  private readonly auditSink: (name: string, data: Record<string, unknown>) => void;
  /** ADR-0005 账本桥；没有账本时为 null，行为与旧协议完全一致。 */
  private readonly ledgerBridge: CascadeLedgerBridge | null;
  private sentPending: string[] = [];
  private readonly pending: string[] = [];
  private readonly history: Array<{ who: 'user' | 'you' | 'dsh'; text: string }> = [];
  private readonly ledger = new ConversationLedger();
  private sink: ((text: string) => void) | null = null;
  private delegateHook: ((reason: DelegateReason) => void) | null = null;
  private innerMode: InnerMode = 'pass';
  private readonly buffered: string[] = [];
  /** 这一轮已经对用户出过声、正在等 dsh。插话时放手而不是取消 */
  private delegating = false;
  private currentGen = -1;
  private currentTicket: TurnTicket | null = null;
  private localGen: TurnGen = asTurnGen(0);
  private cancelledKey: string | null = null;
  private turnStartedAt = 0;
  /** 这一轮已经被插话取消。对得上的 `reply` 不得再 `abandon` / `startInner`。 */
  private cancelledTicket: TurnTicket | null = null;
  /** 引擎绑上的本轮中止信号。文本入口不绑，用完必须解绑。 */
  private turnAbort: AbortSignal | null = null;

  constructor(options: CascadeAgentOptions) {
    this.inner = options.inner;
    this.ledgerBridge = options.ledgerBridge ?? null;
    this.apiKey = options.apiKey ?? '';
    this.maxChars = options.maxChars ?? 14;
    this.keepTurns = options.keepTurns ?? 4;
    this.pendingCap = Math.max(8, this.keepTurns > 0 ? this.keepTurns * 4 : 16);
    this.windowChars = Math.max(200, options.windowChars ?? WINDOW_CHARS);
    this.specMinChars = Math.max(1, options.specMinChars ?? SPEC_MIN_CHARS);
    this.speculate = options.speculate ?? true;
    this.delegateEnabled = options.delegateEnabled ?? true;
    this.prefetchEnabled = options.prefetch ?? true;
    this.partialSpeculate = options.partialSpeculate ?? true;
    this.cancelMode = options.cancelMode ?? 'rpc';
    this.statusFacts = options.taskStatus;
    this.memory = options.memory;
    this.now = options.now ?? Date.now;
    this.log = options.log ?? (() => {});
    this.auditSink = (name, data) => {
      try {
        options.audit?.(name, data);
      } catch {
        // 审计失败不能把这一轮带下水
      }
    };
    this.llm = new FastLlmClient({
      apiKey: this.apiKey,
      model: options.model,
      baseUrl: options.baseUrl,
      timeoutMs: options.timeoutMs,
      totalMs: options.totalMs,
      hedge: options.hedge,
      delegateEnabled: this.delegateEnabled,
      fetchImpl: options.fetchImpl,
      now: this.now,
      log: this.log,
      audit: this.auditSink,
    });
    this.slots = new PrefetchSlot({
      now: this.now,
      log: this.log,
      audit: this.auditSink,
      ask: (text, startedAt, emit, kind) => this.llm.ask({
        userText: text,
        startedAt,
        emit,
        kind,
        messages: this.messages(text),
      }),
      abortOf: () => this.llm.abortHandle,
    });
    this.inner.setDetachedAnswerSink?.((userText, answer, spoken) => {
      this.onDetachedAnswer(userText, answer, spoken);
    });
  }

  get name(): string {
    return this.inner.name;
  }

  get sessionId(): string | null | undefined {
    return this.inner.sessionId;
  }

  /** 显式重试入口；没有账本桥时为 `undefined`（旧协议不变）。 */
  get retryBackgroundTask():
  ((taskId: string, reason?: string) => Promise<BackgroundRetryOutcome>) | undefined {
    const bridge = this.ledgerBridge;
    if (bridge === null) return undefined;
    return (taskId: string, reason?: string) => bridge.retry(taskId, reason);
  }

  /** 已结束的轮次（只读）。结算与路由都读同一本 {@link ConversationLedger} */
  get ledgerTurns(): readonly LedgerTurn[] {
    return this.ledger.recent(this.ledger.size);
  }

  attachLiveSink(sink: ((text: string) => void) | null): void {
    this.sink = sink;
    if (sink === null) {
      this.innerMode = 'pass';
      this.buffered.length = 0;
      this.inner.attachLiveSink?.(null);
      return;
    }
    this.inner.attachLiveSink?.((text) => {
      if (this.innerMode === 'drop') return;
      if (this.innerMode === 'buffer') {
        this.buffered.push(text);
        return;
      }
      sink(text);
    });
  }

  setAnnouncer(cb: AgentAnnouncer | null): void {
    // 带账本时回调先经桥做严格归属校验；桥在构造时已占住 inner 的播报口，
    // 这里只切换“校验通过之后往哪儿说”。
    if (this.ledgerBridge !== null) {
      this.ledgerBridge.setAnnouncer(cb);
      return;
    }
    this.inner.setAnnouncer?.(cb);
  }

  /** S16.1 / S16.2：把宿主原生 settled 钩子透传给真正的 dsh provider。 */
  setNativeSettledHandler(cb: ((event: HostSettledEvent) => void) | null): void {
    this.inner.setNativeSettledHandler?.(cb);
  }

  setDetachedAnswerSink(
    cb: ((userText: string, answer: string, spoken: boolean) => void) | null,
  ): void {
    this.inner.setDetachedAnswerSink?.(cb);
  }

  setDelegateHook(cb: ((reason: DelegateReason) => void) | null): void {
    this.delegateHook = cb;
  }

  reconcileTurnOutcome(info: {
    readonly ticket: TicketCoordinate;
    readonly truncated: boolean;
    readonly endedAtMs: number;
  }): void {
    this.ledger.reconcileOutcome(info.ticket, info.truncated, info.endedAtMs);
  }

  /** `pet` 不是「谁答了用户」，按没有上文处理 */
  lastLedgerLane(): 'live' | 'cascade' | 'dsh' | null {
    const answered = this.ledger.lastAnsweredLane();
    if (answered === null || answered === 'pet') return null;
    return answered;
  }

  prefetch(text: string): boolean {
    if (!this.prefetchEnabled) return this.slots.has;
    if (this.slots.text === text) return true;
    if (this.slots.confirmSpeculation(text, this.specMinChars)) {
      this.speculateStarts = 0;
      return true;
    }
    this.speculateStarts = 0;
    if (!this.isPrefetchable(text)) return false;
    this.slots.start(text, false);
    return true;
  }

  speculatePartial(text: string): boolean {
    if (!this.prefetchEnabled || !this.partialSpeculate) return false;
    const trace = process.env['FAST_LANE_TRACE'] === '1';
    if (normalizeForCompare(text).length < this.specMinChars) {
      if (trace) this.log(`  快车道    投机跳过：中间结果太短 ${JSON.stringify(text)}`);
      return false;
    }
    if (this.slots.has) {
      if (!this.slots.speculative) return true;
      if (this.slots.text === text) return true;
      const running = this.slots.text ?? '';
      if (!text.startsWith(running) || text.length <= running.length) {
        this.slots.drop(`中间结果被改写（${JSON.stringify(running)} → ${JSON.stringify(text)}）`);
        this.speculateStarts = 0;
        return false;
      }
      if (this.speculateStarts >= 2) return true;
    }
    if (this.speculateStarts >= 2) return this.slots.has && this.slots.speculative;
    if (!this.isPrefetchable(text)) {
      if (trace) this.log(`  快车道    投机跳过：不是快车道候选 ${JSON.stringify(text)}`);
      return false;
    }
    this.speculateStarts += 1;
    this.slots.start(text, true);
    return true;
  }

  dropPrefetch(why: string): void {
    this.llm.abortCurrent(new Error(why));
    this.slots.drop(why);
    this.speculateStarts = 0;
  }

  /**
   * 引擎在调用 `reply()` 之前把本轮的 `AbortSignal` 绑上，结束时传 `null` 解绑。
   * 文本入口不走这里。
   */
  bindTurnAbort(signal: AbortSignal | null): void {
    this.turnAbort = signal;
  }

  cancelTurn(ticket?: TurnTicket): void {
    // 负票是另一条域：只把同一张票转给 inner。它不属于当前正常轮，所以不能
    // 走下面的票据比对（会被当成迟到取消丢掉），也不能写 `cancelledTicket`、
    // abort 快车道或摘掉正常委派 —— 那些都只属于正票这一轮。
    if (ticket !== undefined && ticket.no < 0) {
      try {
        this.inner.cancelTurn?.(ticket);
      } catch (error) {
        this.log(`  快车道    ✗ 取消失败：${(error as Error).message}`);
      }
      return;
    }
    const current = this.currentTicket;
    if (ticket !== undefined
      && (current === null || current.no !== ticket.no || current.gen !== ticket.gen)) {
      return;
    }
    if (current !== null) this.cancelledTicket = { no: current.no, gen: current.gen };
    this.llm.abortCurrent(new Error('插话取消'));
    try {
      if (this.delegating) this.inner.detachTurn?.(ticket);
      else this.inner.cancelTurn?.(ticket);
    } catch (error) {
      this.log(`  快车道    ✗ 取消失败：${(error as Error).message}`);
    }
  }

  async reply(
    userText: string,
    image?: AgentImage,
    note?: string,
    turn?: TurnContext,
  ): Promise<AgentReplyView> {
    // 宠物主动开口走**负票**（`no < 0`），和正常对话不是一条域：它没有对应的
    // 用户轮次，也不该参与当前票据 / 投机 / 快车道 / 取消词的任何判定。整轮
    // 原样交给 inner，包装层一个字段都不动 —— 否则一次宠物回复就会把还在跑的
    // 正常正票顶掉，之后那张正票的取消会被当成迟到票据丢弃。
    if (turn?.ticket !== undefined && turn.ticket.no < 0) {
      return this.inner.reply(userText, image, note, turn);
    }
    const ticket: TurnTicket = turn?.ticket ?? {
      no: asTurnNo(0),
      gen: (this.localGen = nextTurnGen(this.localGen)),
    };
    // 任何 await 之前先钉上票据，插话取消才能对上这一轮（委派轮也一样）
    this.speculateStarts = 0;
    this.turnStartedAt = this.now();
    this.currentGen = ticket.gen;
    this.currentTicket = ticket;
    this.innerMode = 'pass';
    const stopped = this.haltIfCancelled(ticket);
    if (stopped !== null) return stopped;
    if (turn?.forceDelegate !== undefined) {
      this.log(`  快车道    宿主指定转交（${turn.forceDelegate}）`);
      return await this.delegate(userText, image, note, ticket, turn.forceDelegate, {
        silent: turn.receiptSpoken === true,
      });
    }
    if (isCancelRequest(userText) && this.cancelRunningTask()) {
      return { text: '好，不查了。', speech: '好，不查了。', path: 'fast' };
    }
    const route = this.decisionFor(userText);
    const hasFacts = this.statusFacts !== undefined;
    const candidate = this.apiKey !== ''
      && image === undefined
      && (isFastCandidate(userText, this.maxChars) || (hasFacts && isStatusQuestion(userText)));
    const overCap = this.keepTurns > 0 && this.pending.length / 2 >= this.keepTurns;
    const pre = this.slots.take(
      userText,
      route.lane === 'cascade' && image === undefined && candidate && !overCap,
    );
    if (image !== undefined) {
      return await this.delegate(userText, image, note, ticket, 'task');
    }
    if (route.lane === 'dsh') {
      const why: DelegateReason = route.why === 'dsh-awaiting'
        ? 'answer'
        : route.why === 'memorable'
          ? 'memory'
          : 'task';
      if (route.why === 'dsh-awaiting') {
        this.log('  快车道    上一轮 dsh 在等回话，这句直接交给 dsh');
      } else if (route.why === 'memorable') {
        this.log('  快车道    像长期事实，交给 dsh 自己判断要不要记');
      } else if (route.why === 'stick-to-dsh') {
        this.log('  快车道    接着上一轮 dsh 的追问，继续交给 dsh');
      } else if (route.why === 'action') {
        this.log('  快车道    这一轮要动手（有副作用），只有 dsh 能做');
      }
      return await this.delegate(userText, image, note, ticket, why);
    }
    if (!candidate) {
      return await this.delegate(userText, image, note, ticket, 'task');
    }
    if (overCap) {
      this.log('  快车道    攒满上限，这一轮强制交给 dsh（顺便刷上下文）');
      return await this.delegate(userText, image, note, ticket, 'overcap');
    }

    const startedAt = this.now();
    let emitted = '';
    let dsh: Promise<AgentReplyView> | null = null;
    const push = (text: string): void => {
      emitted += text;
      // 已经出口的字收不回来，这一刻就掐掉在途的 dsh
      if (dsh !== null) this.cancelInner(ticket);
      this.sink?.(text);
    };
    if (this.speculate) {
      const stoppedBeforeInner = this.haltIfCancelled(ticket);
      if (stoppedBeforeInner !== null) return stoppedBeforeInner;
      this.innerMode = 'buffer';
      dsh = this.startInner(userText, image, note, ticket);
      dsh.catch(() => undefined);
    }

    let answer: FastAnswer;
    try {
      if (pre !== null) {
        pre.attach(push);
        answer = await pre.answer;
      } else {
        answer = await this.llm.ask({
          userText,
          startedAt,
          emit: push,
          kind: 'live',
          messages: this.messages(userText),
        });
      }
    } catch (error) {
      const halted = this.haltIfCancelled(ticket, dsh);
      if (halted !== null) return halted;
      const why = (error as Error).message;
      if (emitted !== '') {
        this.log(`  快车道    ✗ ${why}（已播出一部分，按现有文本收下）`);
        dsh?.catch(() => undefined);
        return this.commit(userText, emitted, 0, dsh, ticket);
      }
      const reason: DelegateReason = why.includes('超时') ? 'timeout' : 'error';
      const spent = (this.now() - startedAt).toFixed(0);
      return await this.abandon(
        dsh, userText, image, note, `✗ ${why}（快车道已耗 ${spent} ms）`, ticket, reason,
      );
    }

    const halted = this.haltIfCancelled(ticket, dsh);
    if (halted !== null) return halted;
    if (answer.delegated) {
      return await this.abandon(
        dsh, userText, image, note, `判为需要 dsh（${answer.firstTokenMs} ms 早退）`, ticket, 'delegate',
      );
    }
    if (spokenFromStream(answer.text) === '') {
      return await this.abandon(dsh, userText, image, note, '空答复', ticket, 'empty');
    }
    return this.commit(userText, answer.text, answer.firstTokenMs, dsh, ticket);
  }

  /**
   * 热路径引擎：`reply()` 增量边到边合成。
   *
   * `synthesizeStream` 抛错时退回 `synthesize(reply.speech, reply.emotion)`，
   * 这一轮仍然以 `done` 结束。`AbortSignal` 会立刻停流并
   * `cancelTurn` + `dropPrefetch('barge_in')`。
   */
  toEngine(tts: TtsProvider, opts?: CascadeEngineOptions): FastVoiceEngine {
    return new CascadeTurnEngine({
      agent: this,
      tts,
      now: opts?.now ?? this.now,
      ready: this.apiKey !== '',
      log: this.log,
    });
  }

  /** `live` 恒为 `'off'`。上一轮谁答的只问账本（`pet` 折成没有上文） */
  private decisionFor(text: string): RouteDecision {
    return routeTurn(text, {
      live: 'off',
      cascade: this.apiKey !== '',
      dshAwaiting: this.lastDsh?.asked === true,
      lastLane: this.lastLedgerLane(),
    });
  }

  private get lastDsh(): { speech: string; asked: boolean } | null {
    const last = this.ledger.lastAnswered();
    if (last === null || last.lane !== 'dsh') return null;
    return { speech: last.assistantText, asked: awaitsReply(last.assistantText) };
  }

  /** 预跑与投机共用这一道闸，文本形态不够就不发请求 */
  private isPrefetchable(text: string): boolean {
    return this.textEligible(text);
  }

  private textEligible(text: string): boolean {
    if (this.apiKey === '') return false;
    if (this.lastDsh?.asked === true && looksLikeAnswer(text)) return false;
    if (looksMemorable(text)) return false;
    if (!isFastCandidate(text, this.maxChars)) return false;
    if (this.keepTurns > 0 && this.pending.length / 2 >= this.keepTurns) return false;
    return true;
  }

  private reportDelegate(reason: DelegateReason): void {
    if (this.delegateHook === null) return;
    try {
      this.delegateHook(reason);
    } catch (error) {
      this.log(`  快车道    ✗ 回执钩子失败：${(error as Error).message}`);
    }
  }

  private commit(
    userText: string,
    raw: string,
    firstTokenMs: number,
    dsh: Promise<AgentReplyView> | null,
    ticket: TurnTicket,
  ): AgentReplyView {
    this.innerMode = 'drop';
    this.buffered.length = 0;
    if (dsh !== null) {
      this.cancelInner(ticket);
      dsh.then(
        () => {
          this.log('  快车道    慢车道那一轮已作废');
          this.inner.rollbackTurn?.(ticket);
        },
        () => undefined,
      );
    }
    const { emotion, rest } = parseEmotion(raw);
    const speech = cleanForSpeech(rest);
    this.recordSaid(userText, speech, 'cascade', false, ticket);
    this.log(`  快车道    ${firstTokenMs} ms 首字（流式） ：${JSON.stringify(speech)}`);
    return { text: raw, speech, firstTokenMs, emotion, path: 'fast' };
  }

  private remember(userText: string, said: string): void {
    this.pushHistory('user', userText);
    this.pushHistory('you', said);
    this.trim();
  }

  private recordSaid(
    userText: string,
    speech: string,
    lane: LedgerLane,
    truncated: boolean,
    ticket?: TurnTicket,
  ): void {
    this.pending.push(`用户: ${userText.trim()}`, `你: ${speech}`);
    while (this.pending.length / 2 > this.pendingCap) {
      this.pending.splice(0, 2);
      this.droppedTurns += 1;
    }
    if (this.droppedTurns > 0 && this.droppedTurns !== this.reportedDropped) {
      this.auditSink(EVENTS.agentTrim, {
        dropped_turns: this.droppedTurns,
        cap_turns: this.pendingCap,
      });
      this.reportedDropped = this.droppedTurns;
    }
    this.remember(userText, speech);
    this.ledger.record({
      userText,
      assistantText: speech,
      lane,
      truncated,
      endedAtMs: this.now(),
      ...(ticket === undefined ? {} : { ticket: { no: ticket.no, gen: ticket.gen } }),
    });
  }

  private pushHistory(who: 'user' | 'you' | 'dsh', text: string): void {
    const clean = text.trim();
    if (clean === '') return;
    this.history.push({ who, text: clean });
  }

  private trim(): void {
    const chars = (): number => this.history.reduce((sum, turn) => sum + turn.text.length, 0);
    while (
      this.history.length >= 2
      && (this.history.length > WINDOW_MESSAGES || chars() > this.windowChars)
    ) {
      this.history.splice(0, 2);
    }
  }

  private cancelInner(ticket: TurnTicket): void {
    const key = `${ticket.no}:${ticket.gen}`;
    if (ticket.gen !== this.currentGen || this.cancelledKey === key) return;
    this.cancelledKey = key;
    if (this.sentPending.length > 0) {
      this.pending.unshift(...this.sentPending);
      this.log(`  快车道    这一轮掐掉了 dsh → ${this.sentPending.length / 2} 轮闲聊留到下次同步`);
      this.sentPending = [];
    }
    try {
      if (this.cancelMode === 'interrupt') this.inner.interruptTurn?.();
      else if (this.cancelMode === 'rpc') this.inner.cancelTurn?.(ticket);
    } catch (error) {
      this.log(`  快车道    ✗ 取消失败：${(error as Error).message}`);
    }
  }

  /** 这一轮已取消或信号已中止。有在途 dsh 只吞掉它的拒绝，绝不再起一趟。 */
  private haltIfCancelled(
    ticket: TurnTicket,
    dsh: Promise<AgentReplyView> | null = null,
  ): AgentReplyView | null {
    if (!this.turnAborted(ticket)) return null;
    dsh?.catch(() => undefined);
    return { text: '', speech: '' };
  }

  private turnAborted(ticket: TurnTicket): boolean {
    if (this.turnAbort?.aborted === true) return true;
    const mark = this.cancelledTicket;
    return mark !== null && mark.no === ticket.no && mark.gen === ticket.gen;
  }

  private async abandon(
    dsh: Promise<AgentReplyView> | null,
    userText: string,
    image: AgentImage | undefined,
    note: string | undefined,
    why: string,
    ticket: TurnTicket,
    reason: DelegateReason,
  ): Promise<AgentReplyView> {
    const halted = this.haltIfCancelled(ticket, dsh);
    if (halted !== null) return halted;
    this.log(`  快车道    ${why} → 交给 dsh`);
    this.reportDelegate(reason);
    if (dsh !== null) this.log('  dsh 沿用开轮时就起跑的那一趟（不另起）');
    const promise = dsh ?? this.startInner(userText, image, note, ticket);
    this.innerMode = 'pass';
    const held = this.buffered.splice(0);
    for (const text of held) this.sink?.(text);
    let answer: AgentReplyView;
    try {
      answer = await promise;
    } catch (error) {
      if (this.turnAborted(ticket)) return { text: '', speech: '' };
      throw error;
    }
    if (this.turnAborted(ticket)) return { text: '', speech: '' };
    this.rememberDsh(answer.speech, userText, ticket);
    return { ...answer, path: 'dsh', delegate: reason };
  }

  private async delegate(
    userText: string,
    image: AgentImage | undefined,
    note: string | undefined,
    ticket: TurnTicket,
    reason: DelegateReason,
    opts?: { silent?: boolean },
  ): Promise<AgentReplyView> {
    const halted = this.haltIfCancelled(ticket);
    if (halted !== null) return halted;
    this.innerMode = 'pass';
    if (opts?.silent !== true) this.reportDelegate(reason);
    this.delegating = opts?.silent === true;
    try {
      let answer: AgentReplyView;
      try {
        answer = await this.startInner(userText, image, note, ticket);
      } catch (error) {
        if (this.turnAborted(ticket)) return { text: '', speech: '' };
        throw error;
      }
      if (this.turnAborted(ticket)) return { text: '', speech: '' };
      if (answer.speech !== '') this.rememberDsh(answer.speech, userText, ticket);
      return { ...answer, path: 'dsh', delegate: reason };
    } finally {
      this.delegating = false;
    }
  }

  private cancelRunningTask(): boolean {
    if (this.inner.dshBusy?.() !== true) return false;
    this.log('  委派    用户显式下令取消 → 取消 dsh 手上那一轮');
    try {
      this.inner.cancelTurn?.();
    } catch (error) {
      this.log(`  委派    ✗ 取消失败：${(error as Error).message}`);
    }
    return true;
  }

  private onDetachedAnswer(userText: string, answer: string, spoken: boolean): void {
    const speech = spokenFromStream(answer);
    if (speech === '') return;
    const question = userText.trim() === '' ? '（上一轮被打断的问题）' : userText.trim();
    this.log(
      `  委派    放手的答案回来了（${[...speech].length} 字，${spoken ? '会补播' : '不补播'}） → 回注记忆`,
    );
    this.rememberDsh(speech, question);
  }

  private rememberDsh(speech: string, userText: string, ticket?: TurnTicket): void {
    this.sentPending.length = 0;
    const last = this.history.at(-1);
    if (last?.who !== 'user' || last.text !== userText.trim()) {
      this.pushHistory('user', userText);
    }
    this.pushHistory('dsh', speech);
    this.trim();
    this.ledger.record({
      userText,
      assistantText: speech,
      lane: 'dsh',
      truncated: false,
      endedAtMs: this.now(),
      ...(ticket === undefined ? {} : { ticket: { no: ticket.no, gen: ticket.gen } }),
    });
  }

  private startInner(
    userText: string,
    image: AgentImage | undefined,
    note: string | undefined,
    ticket: TurnTicket,
  ): Promise<AgentReplyView> {
    if (this.turnAborted(ticket)) return Promise.resolve({ text: '', speech: '' });
    this.log(`  dsh 起跑（距开轮 ${Math.max(0, Math.round(this.now() - this.turnStartedAt))} ms）`);
    const blocks: string[] = [];
    if (note !== undefined) blocks.push(note);
    if (this.sentPending.length > 0) {
      this.pending.unshift(...this.sentPending);
      this.sentPending = [];
    }
    if (this.pending.length > 0) {
      // failed / unknown / pending 都没有「上一轮不在 dsh 历史里」的证据：
      // 一律按保守措辞说明用户没听到；ok / none 才走「没有经过你的会话」。
      const lost = rollbackNeedsCompensation(this.inner.takeRollbackOutcome?.());
      blocks.push([
        lost
          ? '（下面几轮是刚才的对话。有几轮**你已经答完了，但用户没听到你的回答** ——'
            + '用户实际听到的是每一对里「你」那一行；当作已知上下文即可）'
          : '（下面几轮是刚才由快车道直接答给用户的，没有经过你的会话；当作已知上下文即可）',
        ...this.pending,
      ].join('\n'));
      this.sentPending = this.pending.slice();
      this.pending.length = 0;
      this.log(
        `  快车道    ${this.sentPending.length / 2} 轮闲聊随这一轮送进 dsh`
        + `${lost ? '（含「你那轮没被听到」的说明）' : ''}`,
      );
    }
    if (blocks.length === 0) {
      return this.startInnerWithLedger(userText, image, note, ticket);
    }
    return this.startInnerWithLedger(userText, image, blocks.join('\n\n'), ticket);
  }

  /**
   * 交 dsh 之前先按本轮预生成 task/attempt 身份，并把多行信封要求并入注记
   * （S17.1）。没有账本时原样转发注记与参数，返回值与旧协议逐字一致。
   */
  private startInnerWithLedger(
    userText: string,
    image: AgentImage | undefined,
    note: string | undefined,
    ticket: TurnTicket,
  ): Promise<AgentReplyView> {
    const bridge = this.ledgerBridge;
    if (bridge === null) {
      return this.inner.reply(userText, image, note, { ticket });
    }
    const key = bridge.beginTurn();
    const promise = this.inner.reply(userText, image, bridge.noteFor(key, note), { ticket });
    bridge.settleAsync(key, promise, userText);
    return promise;
  }

  private systemPrompt(userText: string): string {
    const parts: string[] = [
      this.delegateEnabled ? SYSTEM_PROMPT_WITH_DELEGATE : SYSTEM_PROMPT_PLAIN,
    ];
    let memories: readonly string[] = [];
    try {
      memories = this.memory?.(userText) ?? [];
    } catch {
      memories = [];
    }
    if (memories.length > 0) {
      parts.push(`【长期记忆（由 dsh 维护，你只能读）】${memories.join('；')}`);
      parts.push(this.delegateEnabled
        ? '【长期记忆】里已经写明的事（称呼、住处、偏好这类），直接用记忆照实回答，**不要委派**；记忆里没有的才 [[DELEGATE]]。'
        : '【长期记忆】里已经写明的事（称呼、住处、偏好这类），直接用记忆照实回答；记忆里没有的就说没印象，别编。');
    } else {
      parts.push(this.delegateEnabled
        ? '只依据上面的对话和长期记忆回答；问到更早的事就 [[DELEGATE]]。'
        : '只依据上面的对话和长期记忆回答；问到更早的事就说没印象，别编。');
    }
    let facts = '';
    try {
      facts = this.statusFacts?.() ?? '';
    } catch {
      facts = '';
    }
    if (facts !== '') {
      parts.push((this.delegateEnabled ? TASK_RULE : TASK_RULE_PLAIN).trim(), facts);
    }
    return parts.join('\n');
  }

  private messages(userText: string): Array<{ role: 'system' | 'user' | 'assistant'; content: string }> {
    const out: Array<{ role: 'system' | 'user' | 'assistant'; content: string }> = [
      { role: 'system', content: this.systemPrompt(userText) },
    ];
    for (const turn of this.history) {
      out.push({ role: turn.who === 'user' ? 'user' : 'assistant', content: turn.text });
    }
    out.push({ role: 'user', content: userText });
    return out;
  }
}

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

/** S25：已发出、尚未落账结论时先到的第一份回调。 */
interface StagedCallback {
  readonly speech: string;
  readonly emotion: string | undefined;
  readonly meta: AnnounceMeta | undefined;
}

interface AwaitingEntry {
  readonly ref: AttemptRef;
  staged: StagedCallback | null;
}

/** S16.2：原生 settled 已落账、等自发轮正文的登记。 */
interface NativeSettledAwaitingSpeech {
  readonly taskId: string;
  readonly attemptId: string;
  readonly targetId: string;
  readonly status: HostSettledStatus;
}

/** S25：`awaitingEntry` 最多记住多少个已发出身份。 */
const AWAITING_ENTRY_CAPACITY = 64;
/** S16.2：原生 settled 待播登记上限。 */
const NATIVE_SETTLED_AWAITING_SPEECH_CAPACITY = 256;
/** S16.2：早于 bindHandoff 到达的原生 settled 暂存上限。 */
const PENDING_NATIVE_SETTLED_CAPACITY = 64;

function describeError(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

/** S16.3：单目标回调的终局态，优先精确 target 的 evidence，再退回 meta.status。 */
function callbackStatus(
  meta: AnnounceMeta | undefined,
  targetId: string,
): HostSettledStatus {
  for (const evidence of meta?.evidences ?? []) {
    if (evidence.isProgress === true) continue;
    if ((evidence.targetId ?? '').trim() !== targetId) continue;
    if (evidence.status === 'completed' || evidence.status === 'failed') return evidence.status;
  }
  return meta?.status === 'failed' ? 'failed' : 'completed';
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
  /**
   * R5 G5：已 `start`、但 `dispatchRetry` 还停在 `inner.reply()` 上的重试。
   * `dispose()` 必须把它们立刻收成 `unknown`，不能让账本停在 `running`。
   */
  private readonly inFlightRetries = new Map<string, AttemptRef>();
  /**
   * S25：本轮已经交给 dsh、但 `create/start/bindHandoff` 还没落盘的身份。
   * child 的回调可能比 `reply()` 的 Promise 先到；命中这里且账本里还没有
   * handoff 时，先暂存第一份，落账成功后按正常路径重放一次。
   */
  private readonly awaitingEntry = new Map<string, AwaitingEntry>();
  /**
   * S16.2 / S16.3：宿主原生 settled 已落执行终态、等待自发轮正文的 attempt。
   * 有界 256；只有这里登记过的终态 attempt 才允许 Phase B 入 Outbox。
   */
  private readonly nativeSettledAwaitingSpeech =
    new Map<string, NativeSettledAwaitingSpeech>();
  /**
   * S16.2：早于 `bindHandoff` 落盘到达的原生 settled 暂存表（仅当 `awaitingEntry`
   * 非空时接收，落盘完成后立即重放；清空 `awaitingEntry` 或 `dispose` 时一并清空）。
   */
  private readonly pendingNativeSettled = new Map<string, HostSettledEvent>();
  /** 离线阶段由宿主 agent 预入队的 announceId 去重集合（重连桥接，防二次投递）。 */
  private readonly deliveredPreEnqueued = new Set<string>();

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
    for (const ref of this.inFlightRetries.values()) {
      this.markUnknownQuiet(ref, 'disposed_during_retry');
    }
    this.inFlightRetries.clear();
    // S25.3：释放时删除所有等待记录；已暂存的回调整体丢弃并只记身份。
    for (const entry of this.awaitingEntry.values()) {
      if (entry.staged !== null) {
        this.log(`  后台    释放时丢弃暂存回调 ${entry.ref.taskId}:${entry.ref.attemptId}`);
      }
    }
    this.awaitingEntry.clear();
    this.nativeSettledAwaitingSpeech.clear();
    this.pendingNativeSettled.clear();
    this.deliveredPreEnqueued.clear();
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
    let tasks: ReturnType<BackgroundTaskLedgerV2['list']>;
    try {
      tasks = this.ledger.list();
    } catch (error) {
      this.log(`  后台    原生结算读取账本失败：${describeError(error)}`);
      return;
    }
    interface Match {
      readonly task: ReturnType<BackgroundTaskLedgerV2['list']>[number];
      readonly attemptId: string;
    }
    const candidates: Match[] = [];
    for (const task of tasks) {
      if (task.attempts.length !== 1) continue;
      const attempt = task.attempts[0];
      if (attempt === undefined) continue;
      if (task.activeAttemptId !== attempt.attemptId) continue;
      if (attempt.processEpoch !== this.ledger.processEpoch) continue;
      if (attempt.state !== 'running') continue;
      const binding = attempt.binding;
      if (binding === undefined || binding.delegated !== true) continue;
      if (binding.asyncTargetId !== targetId) continue;
      if (binding.kind !== event.kind) continue;
      candidates.push({ task, attemptId: attempt.attemptId });
    }
    if (candidates.length === 0 && this.awaitingEntry.size > 0) {
      const stagedKey = `${event.kind}\u0000${targetId}`;
      this.pendingNativeSettled.delete(stagedKey);
      this.pendingNativeSettled.set(stagedKey, event);
      while (this.pendingNativeSettled.size > PENDING_NATIVE_SETTLED_CAPACITY) {
        const oldest = this.pendingNativeSettled.keys().next().value;
        if (oldest === undefined) break;
        this.pendingNativeSettled.delete(oldest);
      }
      this.log(
        `  后台    原生结算早于 handoff 到达，暂存 ${targetId}（${event.kind}）`,
      );
      return;
    }
    if (candidates.length !== 1) {
      this.log(
        `  后台    原生结算目标 ${targetId}（${event.kind}）对应 ${candidates.length} 条执行，仅审计`,
      );
      return;
    }
    const match = candidates[0];
    if (match === undefined) return;
    const detail = typeof event.detail === 'string' ? event.detail.trim() : '';
    const summary = detail !== ''
      ? detail
      : event.status === 'failed' ? '后台任务失败' : '后台任务已完成';
    let outcome: RecordResultV2Outcome;
    try {
      outcome = this.ledger.recordResult(
        match.task.taskId,
        match.attemptId,
        {
          attemptId: match.attemptId,
          status: event.status,
          summary,
          ...(match.task.query ? { query: match.task.query } : {}),
        },
        { enqueue: false },
      );
    } catch (error) {
      this.log(
        `  后台    原生结算账本写入失败 ${match.task.taskId}:${match.attemptId}：${describeError(error)}`,
      );
      return;
    }
    if (outcome.outcome === 'deferred') {
      this.log(
        `  后台    原生结算暂存 ${match.task.taskId}:${match.attemptId}（取消待决，不登记待播）`,
      );
      return;
    }
    this.rememberNativeSettled(attemptRefKey({
      taskId: match.task.taskId,
      attemptId: match.attemptId,
    }), {
      taskId: match.task.taskId,
      attemptId: match.attemptId,
      targetId,
      status: event.status,
    });
    this.log(
      `  后台    原生结算 ${match.task.taskId}:${match.attemptId} → ${event.status}（等待自发轮正文播报）`,
    );
  }

  /** 有界登记；满了淘汰最早键并只记身份。 */
  private rememberNativeSettled(key: string, entry: NativeSettledAwaitingSpeech): void {
    this.nativeSettledAwaitingSpeech.set(key, entry);
    while (this.nativeSettledAwaitingSpeech.size > NATIVE_SETTLED_AWAITING_SPEECH_CAPACITY) {
      const oldest = this.nativeSettledAwaitingSpeech.keys().next().value;
      if (oldest === undefined) break;
      this.nativeSettledAwaitingSpeech.delete(oldest);
      this.log(`  后台    原生结算待播登记容量淘汰 ${oldest}，仅审计`);
    }
  }

  private persistAsyncHandoff(
    turn: CascadeLedgerTurnKey,
    reply: AgentReplyView,
    query: string,
  ): void {
    const ref: AttemptRef = turn;
    const handoff = this.asyncEvidence(reply);
    if (handoff === null) {
      // 回复不是异步移交：等待记录与可能已暂存的早到回调一起丢弃。
      this.dropAwaiting(ref, '回复不是异步移交');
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
      this.dropAwaiting(ref, 'create 失败');
      return;
    }
    try {
      this.ledger.start(turn.taskId, turn.attemptId);
    } catch (error) {
      this.log(`  后台    异步移交 start 失败 ${turn.taskId}:${turn.attemptId}：${describeError(error)}`);
      this.markUnknownQuiet(ref, 'async_start_failed');
      this.dropAwaiting(ref, 'start 失败');
      return;
    }
    try {
      this.ledger.bindHandoff(turn.taskId, turn.attemptId, handoff);
    } catch (error) {
      this.log(`  后台    异步移交 handoff 落盘失败 ${turn.taskId}:${turn.attemptId}：${describeError(error)}`);
      this.markUnknownQuiet(ref, 'async_handoff_failed');
      this.dropAwaiting(ref, 'bindHandoff 失败');
      return;
    }
    // 若原生 settled 早于 bindHandoff 到达，先重放原生结算再重放暂存播报回调。
    const stagedNativeKey = `${handoff.kind}\u0000${handoff.asyncTargetId}`;
    const stagedNative = this.pendingNativeSettled.get(stagedNativeKey);
    if (stagedNative !== undefined) {
      this.pendingNativeSettled.delete(stagedNativeKey);
      this.log(`  后台    重放暂存原生结算 ${handoff.asyncTargetId}（handoff 已落盘）`);
      this.onNativeSettled(stagedNative);
    }
    // handoff 已完整落盘：删除等待记录，并把暂存的第一份回调按正常路径重放。
    this.releaseAwaiting(ref, 'handoff 已落盘');
  }

  /** S25.1：登记已发出身份；容量 64，超出淘汰最早一条并只记身份。 */
  private trackAwaiting(ref: AttemptRef): void {
    const key = attemptRefKey(ref);
    if (this.awaitingEntry.has(key)) return;
    while (this.awaitingEntry.size >= AWAITING_ENTRY_CAPACITY) {
      const oldestKey = this.awaitingEntry.keys().next().value;
      if (oldestKey === undefined) break;
      const evicted = this.awaitingEntry.get(oldestKey);
      this.awaitingEntry.delete(oldestKey);
      if (evicted === undefined) continue;
      this.log(
        `  后台    等待 handoff 回调容量淘汰 ${evicted.ref.taskId}:${evicted.ref.attemptId}，仅审计`,
      );
      if (evicted.staged !== null) {
        this.log(
          `  后台    丢弃暂存回调 ${evicted.ref.taskId}:${evicted.ref.attemptId}（容量淘汰）`,
        );
      }
    }
    this.awaitingEntry.set(key, { ref, staged: null });
  }

  /** 第一份早到回调进入暂存；同身份后续重复只审计。 */
  private stageAwaiting(
    entry: AwaitingEntry,
    speech: string,
    emotion: string | undefined,
    meta: AnnounceMeta | undefined,
  ): void {
    if (entry.staged !== null) {
      this.log(
        `  后台    回调先于 handoff 已暂存 ${entry.ref.taskId}:${entry.ref.attemptId}，保留首份、忽略后到`,
      );
      return;
    }
    entry.staged = { speech, emotion, meta };
    this.log(`  后台    回调先于 handoff 到达，暂存 ${entry.ref.taskId}:${entry.ref.attemptId}`);
  }

  /** 删除等待记录；有暂存时按正常回调路径重放一次。 */
  private releaseAwaiting(ref: AttemptRef, reason: string): void {
    const key = attemptRefKey(ref);
    const entry = this.awaitingEntry.get(key);
    if (entry === undefined) return;
    this.awaitingEntry.delete(key);
    if (this.awaitingEntry.size === 0) this.pendingNativeSettled.clear();
    const staged = entry.staged;
    if (staged === null) return;
    this.log(`  后台    重放暂存回调 ${ref.taskId}:${ref.attemptId}（${reason}）`);
    this.onAnnouncement(staged.speech, staged.emotion, staged.meta);
  }

  /** 删除等待记录并丢弃暂存；日志只含身份与原因。 */
  private dropAwaiting(ref: AttemptRef, reason: string): void {
    const key = attemptRefKey(ref);
    const entry = this.awaitingEntry.get(key);
    if (entry === undefined) return;
    this.awaitingEntry.delete(key);
    if (this.awaitingEntry.size === 0) this.pendingNativeSettled.clear();
    if (entry.staged !== null) {
      this.log(`  后台    丢弃暂存回调 ${ref.taskId}:${ref.attemptId}（${reason}）`);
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

    // 重连桥接：离线阶段已由宿主原生预结算并由 agent 补入 Outbox 的 pending 公告，
    // 核验真实 Outbox 条目与终态 sourceRefs 后直接播报一次，不重算也不二次入队。
    const preAnnounceId = typeof callbackMeta?.announceId === 'string'
      ? callbackMeta.announceId.trim()
      : '';
    if (preAnnounceId !== '' && this.tryEmitPreEnqueuedAnnouncement(preAnnounceId, body, emotion)) {
      return;
    }

    const identity = readAttemptRef({
      taskId: callbackMeta?.taskId,
      attemptId: callbackMeta?.attemptId,
    });
    if (identity === null) {
      if (envelope === null && this.trySettleNativeEvidenceAnnouncement(body, emotion, callbackMeta)) {
        return;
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
    // 只暂存第一份；这里绝不写账本、Outbox 或播报出口。
    const awaiting = this.awaitingEntry.get(attemptRefKey(identity));
    // 重试会从旧 attempt 复制 binding，但 `delegated` 不会复制；那份副本还不是
    // 本次执行已确认的 handoff，所以同样先暂存，等 bindHandoff 成功后再重放。
    if (awaiting !== undefined
      && (task === undefined || attempt === undefined
        || attempt.binding === undefined || attempt.binding.delegated !== true)) {
      this.stageAwaiting(awaiting, body, emotion, callbackMeta);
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
    const nativeKey = attemptRefKey(identity);
    const nativeEntry = attempt.state === 'completed' || attempt.state === 'failed'
      ? this.nativeSettledAwaitingSpeech.get(nativeKey)
      : undefined;
    if (attempt.state !== 'running'
      && attempt.state !== 'unknown'
      && nativeEntry === undefined) {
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
    if (nativeEntry !== undefined) {
      // S16.3：原生 settled 已落执行账，这里只做一次 Outbox 入队并在入队成功后消费登记。
      // 重复回调因登记已删、attempt 仍是终态，会在上面的拒绝分支止住。
      if (task.silent) {
        this.nativeSettledAwaitingSpeech.delete(nativeKey);
        return;
      }
      let announcement: PersistedAnnouncement;
      try {
        announcement = this.ledger.outbox.enqueue({
          sourceRefs: [identity],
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
      this.nativeSettledAwaitingSpeech.delete(nativeKey);
      this.emitAnnouncement(summary, emotion, taskId, attemptId, announcement);
      return;
    }
    const status = callbackStatus(callbackMeta, callbackTarget);
    let recorded: RecordResultV2Outcome;
    try {
      recorded = this.ledger.recordResult(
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
   * 离线原生预结算 + 重连后正文到达：核验 Outbox 中已有 pending 条目后直接播报一次。
   */
  private tryEmitPreEnqueuedAnnouncement(
    announceId: string,
    body: string,
    emotion: string | undefined,
  ): boolean {
    if (this.deliveredPreEnqueued.has(announceId)) return false;
    let existing: PersistedAnnouncement | undefined;
    try {
      existing = this.ledger.outbox.get(announceId);
    } catch {
      return false;
    }
    if (existing === undefined || existing.status !== 'pending' || existing.sourceRefs.length === 0) {
      return false;
    }
    for (const ref of existing.sourceRefs) {
      const task = this.ledger.get(ref.taskId);
      const attempt = task?.attempts.find((entry) => entry.attemptId === ref.attemptId);
      if (
        task === undefined
        || attempt === undefined
        || task.activeAttemptId !== ref.attemptId
        || attempt.supersededBy !== undefined
        || (attempt.state !== 'completed' && attempt.state !== 'failed')
      ) {
        return false;
      }
    }
    const primaryRef = existing.sourceRefs[0];
    if (primaryRef === undefined) return false;
    const summary = parseCanonicalUserTag(body).body.trim() || existing.payload.speech.trim();
    if (summary === '') return false;
    if (this.deliveredPreEnqueued.size >= NATIVE_SETTLED_AWAITING_SPEECH_CAPACITY) {
      const oldest = this.deliveredPreEnqueued.values().next().value;
      if (oldest !== undefined) this.deliveredPreEnqueued.delete(oldest);
    }
    this.deliveredPreEnqueued.add(announceId);
    this.emitAnnouncement(
      summary,
      emotion ?? existing.payload.emotion,
      primaryRef.taskId,
      primaryRef.attemptId,
      existing,
    );
    return true;
  }

  /**
   * S16.3：无信封但带明确宿主终局证据（单条或 N:1 合批）且全部命中原生预结算登记时，
   * 合并入队一次 Outbox 并在入队成功后消费登记，绝不触碰任何仍在 running 的任务。
   */
  private trySettleNativeEvidenceAnnouncement(
    body: string,
    emotion: string | undefined,
    meta: AnnounceMeta | undefined,
  ): boolean {
    if (this.nativeSettledAwaitingSpeech.size === 0) return false;
    const evidences = (meta?.evidences ?? []).filter((entry) =>
      entry.isProgress !== true && (entry.targetId ?? '').trim() !== '');
    if (evidences.length === 0) return false;
    const targets: string[] = [];
    const noticeByTarget = new Map<string, string>();
    for (const evidence of evidences) {
      const targetId = evidence.targetId.trim();
      if (!targets.includes(targetId)) targets.push(targetId);
      const evNotice = typeof evidence.noticeId === 'string' ? evidence.noticeId.trim() : '';
      if (evNotice !== '' && !noticeByTarget.has(targetId)) noticeByTarget.set(targetId, evNotice);
    }
    const summary = parseCanonicalUserTag(body).body;
    if (summary.trim() === '') return false;
    let allTasks: ReturnType<BackgroundTaskLedgerV2['list']>;
    try {
      allTasks = this.ledger.list();
    } catch {
      return false;
    }
    const matched: Array<{
      readonly key: string;
      readonly entry: NativeSettledAwaitingSpeech;
      readonly task: ReturnType<BackgroundTaskLedgerV2['list']>[number];
      readonly targetId: string;
    }> = [];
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
      const candidates: Array<{
        readonly key: string;
        readonly entry: NativeSettledAwaitingSpeech;
        readonly task: ReturnType<BackgroundTaskLedgerV2['list']>[number];
      }> = [];
      for (const [key, entry] of this.nativeSettledAwaitingSpeech) {
        if (entry.targetId !== targetId) continue;
        const task = this.ledger.get(entry.taskId);
        const attempt = task?.attempts.find((item) => item.attemptId === entry.attemptId);
        if (
          task === undefined
          || attempt === undefined
          || task.activeAttemptId !== entry.attemptId
          || attempt.supersededBy !== undefined
          || attempt.processEpoch !== this.ledger.processEpoch
          || (attempt.state !== 'completed' && attempt.state !== 'failed')
          || attempt.binding?.asyncTargetId !== targetId
        ) {
          continue;
        }
        candidates.push({ key, entry, task });
      }
      if (candidates.length !== 1) return false;
      const only = candidates[0];
      if (only === undefined || seenTasks.has(only.task.taskId)) return false;
      seenTasks.add(only.task.taskId);
      matched.push({ ...only, targetId });
    }
    const nonSilent = matched.filter((item) => !item.task.silent);
    if (nonSilent.length === 0) {
      for (const item of matched) this.nativeSettledAwaitingSpeech.delete(item.key);
      return true;
    }
    const sourceRefs: AttemptRef[] = nonSilent.map((item) => ({
      taskId: item.entry.taskId,
      attemptId: item.entry.attemptId,
    }));
    const noticeIds: string[] = [];
    let allHaveNotice = true;
    for (const item of nonSilent) {
      const id = noticeByTarget.get(item.targetId)
        ?? (nonSilent.length === 1 ? (meta?.noticeId ?? '').trim() : '');
      if (id === '') allHaveNotice = false;
      else noticeIds.push(id);
    }
    const idempotencyKey = allHaveNotice && noticeIds.length > 0
      ? [...new Set(noticeIds)].sort().join('|')
      : undefined;
    const queries = [...new Set(nonSilent.map((item) => item.task.query.trim()).filter((q) => q !== ''))];
    const combinedQuery = queries.join('；');
    let announcement: PersistedAnnouncement;
    try {
      announcement = this.ledger.outbox.enqueue({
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
    for (const item of matched) this.nativeSettledAwaitingSpeech.delete(item.key);
    const primary = nonSilent[0];
    if (primary !== undefined) {
      this.emitAnnouncement(summary, emotion, primary.entry.taskId, primary.entry.attemptId, announcement);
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
      this.dropAwaiting(ref, '重试执行未知');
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
      this.dropAwaiting(ref, '已释放');
      return {
        outcome: 'unknown', taskId: input.taskId, attemptId: input.attemptId, reason: '已释放',
      };
    }
    const evidence = this.asyncEvidence(reply);
    if (evidence !== null) {
      const previous = input.handoff;
      const conflict = handoffConflict(previous, evidence);
      if (conflict !== null) {
        this.dropAwaiting(ref, conflict);
        return this.markRetryUnknown(input, conflict);
      }
      try {
        this.ledger.bindHandoff(input.taskId, input.attemptId, mergeHandoff(previous, evidence));
      } catch (error) {
        this.dropAwaiting(ref, '重试 handoff 落盘失败');
        return this.markRetryUnknown(input, `重试 handoff 落盘失败：${describeError(error)}`);
      }
      this.releaseAwaiting(ref, '重试 handoff 已落盘');
      return { outcome: 'dispatched', taskId: input.taskId, attemptId: input.attemptId };
    }
    if (reply.asyncDispatched === true) {
      this.dropAwaiting(ref, '异步移交缺少宿主目标证据');
      return this.markRetryUnknown(input, '异步移交缺少宿主目标证据');
    }
    // 非异步回复意味着这轮不会再有 handoff；早到回调不能替它结算。
    this.dropAwaiting(ref, '重试回复不是异步移交');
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

interface EngineDeps {
  readonly agent: CascadeAgent;
  readonly tts: TtsProvider;
  readonly now: () => number;
  readonly ready: boolean;
  readonly log: (line: string) => void;
}

function asBuffer(pcm: Buffer | Uint8Array): Buffer {
  return Buffer.isBuffer(pcm) ? pcm : Buffer.from(pcm);
}

function imageOf(turn: TurnInput): AgentImage | undefined {
  if (turn.image === undefined) return undefined;
  return { mimeType: turn.image.mime, data: turn.image.bytes.toString('base64') };
}

/**
 * `CascadeAgent.toEngine` 的泵：内核只看见 {@link FastVoiceEngine}。
 * 问话仍走 agent 的 `reply()`（路由、投机、账本都在那里），这里只负责合成。
 */
class CascadeTurnEngine implements FastVoiceEngine {
  readonly mode = 'cascade' as const;

  private readonly agent: CascadeAgent;
  private readonly tts: TtsProvider;
  private readonly now: () => number;
  private readonly ready: boolean;
  private readonly log: (line: string) => void;

  constructor(deps: EngineDeps) {
    this.agent = deps.agent;
    this.tts = deps.tts;
    this.now = deps.now;
    this.ready = deps.ready;
    this.log = deps.log;
  }

  isHealthy(): boolean {
    return this.ready;
  }

  onAsrPartial(text: string, commitSeq: CommitSeq): void {
    void commitSeq;
    this.agent.speculatePartial(text);
  }

  onAsrFinal(text: string, commitSeq: CommitSeq): void {
    void commitSeq;
    this.agent.prefetch(text);
  }

  abortSpeculation(reason: 'delegated' | 'superseded' | 'barge_in'): void {
    this.agent.dropPrefetch(reason);
  }

  async *respond(turn: TurnInput, signal: AbortSignal): AsyncGenerator<EngineEvent> {
    const queue = new EventQueue<EngineEvent>();
    const running = this.drive(turn, signal, queue);
    running.catch(() => {
      queue.close();
    });
    for await (const event of queue) {
      if (signal.aborted) break;
      yield event;
    }
  }

  private async drive(turn: TurnInput, signal: AbortSignal, queue: EventQueue<EngineEvent>): Promise<void> {
    const tokens = new TokenQueue();
    let streamedRaw = '';
    let firstSynthAtMs: number | undefined;
    /**
     * 首块音频的时刻。**与 `firstSynthAtMs` 同一把 `this.now()`** —— 两个都是
     * 引擎自己的时钟；拿宿主 `clock.now()` 去减 `Date.now()` 会得到负值。
     */
    let firstAudioAtMs: number | undefined;
    const markAudio = (): void => {
      if (firstAudioAtMs === undefined) firstAudioAtMs = this.now();
    };
    const markSynth = (): void => {
      if (firstSynthAtMs === undefined) firstSynthAtMs = this.now();
    };
    const onAbort = (): void => {
      tokens.close();
      this.agent.cancelTurn(turn.ticket);
      this.agent.dropPrefetch('barge_in');
      queue.close();
    };
    if (signal.aborted) {
      onAbort();
      return;
    }
    signal.addEventListener('abort', onAbort, { once: true });
    try {
      const stream = this.tts.synthesizeStream;
      const pump = stream === undefined
        ? new SentencePump({
          synthesize: (sentence, emotion) => this.tts.synthesize(sentence, emotion),
          onChunk: (pcm) => {
            markAudio();
            queue.push({ type: 'audio', pcm: asBuffer(pcm), sampleRate: this.tts.sampleRate });
          },
          clean: cleanForSpeech,
          resolveEmotion: (raw) => parseEmotion(raw).emotion,
          onFirstSentence: markSynth,
          isStale: () => signal.aborted,
          log: this.log,
        })
        : null;

      this.agent.attachLiveSink((delta) => {
        if (signal.aborted || delta === '') return;
        streamedRaw += delta;
        markSynth();
        queue.push({ type: 'text', delta });
        if (pump !== null) pump.push(delta);
        else tokens.push(delta);
      });

      let streamFailed = false;
      const streaming = (async (): Promise<void> => {
        if (pump !== null || stream === undefined) return;
        try {
          await this.playIterable(stream.call(this.tts, tokens), signal, queue, markAudio);
        } catch (error) {
          streamFailed = true;
          this.log(`  流式    ✗ ${(error as Error).message}，退回整段合成`);
        }
      })();

      let reply: AgentReplyView | null = null;
      this.agent.bindTurnAbort(signal);
      try {
        reply = await this.agent.reply(
          turn.text,
          imageOf(turn),
          turn.note,
          turn.ticket === undefined ? undefined : { ticket: turn.ticket },
        );
      } catch (error) {
        this.log(`  级联    ✗ ${(error as Error).message}`);
        reply = null;
      } finally {
        this.agent.bindTurnAbort(null);
        this.agent.attachLiveSink(null);
        tokens.close();
      }

      if (pump !== null && reply !== null && !signal.aborted) {
        try {
          await pump.drain(reply.speech);
        } catch (error) {
          this.log(`  流式    ✗ 逐句合成失败：${(error as Error).message}`);
        }
      }
      await streaming;
      if (signal.aborted) return;

      if (streamFailed && reply !== null) {
        markSynth();
        try {
          await this.playIterable(
            this.tts.synthesize(reply.speech, reply.emotion), signal, queue, markAudio,
          );
        } catch (error) {
          this.log(`  流式    ✗ 整段合成失败：${(error as Error).message}`);
        }
      }
      if (signal.aborted) return;
      this.emitTail(queue, reply, streamedRaw, firstSynthAtMs, firstAudioAtMs);
    } finally {
      signal.removeEventListener('abort', onAbort);
    }
  }

  private emitTail(
    queue: EventQueue<EngineEvent>,
    reply: AgentReplyView | null,
    streamedRaw: string,
    firstSynthAtMs: number | undefined,
    firstAudioAtMs: number | undefined,
  ): void {
    /**
     * 「首段送合成 → 首块音频」由**同一把 `this.now()`** 算好再交给宿主。
     *
     * 以前宿主拿自己的 `clock.now()` 减这个 `firstSynthAtMs`：生产装配没给
     * `CascadeAgent` 传 `now`（缺省 `Date.now`），而宿主是进程单调毫秒 ——
     * 差值恒为负，`turn.end.tts_first_ms` 记出一个负数，报告只能按缺仪表处理。
     * 负差值保持 `undefined`，不伪造 0。
     */
    const ttsFirstMs = firstSynthAtMs !== undefined && firstAudioAtMs !== undefined
      ? Math.max(0, firstAudioAtMs - firstSynthAtMs)
      : undefined;
    if (reply === null) {
      const speech = spokenFromStream(streamedRaw);
      queue.push({ type: 'done', fullText: streamedRaw, speech });
      queue.close();
      return;
    }
    // 多步答复：流里是每一步拼起来的全文，`reply.speech` 往往只是最后一步
    const raw = streamedRaw !== '' ? streamedRaw : reply.text;
    const streamedSpeech = spokenFromStream(raw);
    const speech = streamedSpeech !== '' ? streamedSpeech : reply.speech;
    queue.push({
      type: 'meta',
      ...(reply.path === undefined ? {} : { path: reply.path }),
      ...(reply.firstTokenMs === undefined ? {} : { firstTokenMs: reply.firstTokenMs }),
      ...(firstSynthAtMs === undefined ? {} : { firstSynthAtMs }),
      ...(ttsFirstMs === undefined ? {} : { ttsFirstMs }),
      ...(reply.delegate === undefined ? {} : { delegate: reply.delegate }),
    });
    queue.push({ type: 'done', fullText: raw, speech });
    queue.close();
  }

  private async playIterable(
    iterable: AsyncIterable<Buffer>,
    signal: AbortSignal,
    queue: EventQueue<EngineEvent>,
    onFirstAudio: () => void,
  ): Promise<void> {
    const gate = createAbortGate(signal);
    const iter = iterable[Symbol.asyncIterator]();
    try {
      for (;;) {
        if (signal.aborted) return;
        const guarded = iter.next().then(
          (step) => ({ ok: true as const, step }),
          (error: unknown) => ({ ok: false as const, error }),
        );
        const winner = await Promise.race([
          guarded.then((value) => ({ kind: 'step' as const, value })),
          gate.done.then(() => ({ kind: 'aborted' as const })),
        ]);
        if (winner.kind === 'aborted' || signal.aborted) return;
        if (!winner.value.ok) throw winner.value.error;
        if (winner.value.step.done === true) return;
        onFirstAudio();
        queue.push({
          type: 'audio',
          pcm: asBuffer(winner.value.step.value),
          sampleRate: this.tts.sampleRate,
        });
      }
    } finally {
      gate.cancel();
      if (signal.aborted) void iter.return?.().catch(() => undefined);
    }
  }
}
