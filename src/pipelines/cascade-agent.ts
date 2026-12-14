/**
 * 纯级联管线的 agent：`VOICE_PIPELINE=cascade` 时只用这一条。
 *
 * 短闲聊走 `FastLlmClient`，其余交给内层 dsh。路由里 `live` 恒为 `'off'`
 * —— 本文件不接音频直出，也不实现那条车道的可选方法。
 *
 * 出话热路径是 {@link CascadeAgent.toEngine}：`reply()` 的文本增量直接送
 * `tts.synthesizeStream`，流式失败再退回整段 `synthesize`。
 */
import { cleanForSpeech, looksLikeUnbackedPromise } from '../agent.ts';
import type { HostCancelledEvent, HostProgressEvent, HostSettledEvent } from '../session/types.ts';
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

import type { CascadeLedgerBridge } from './cascade-ledger-bridge.ts';

export {
  CascadeLedgerBridge,
  wrapCascadeWithLedger,
  type CascadeLedgerBridgeOptions,
  type CascadeLedgerTurnKey,
} from './cascade-ledger-bridge.ts';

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

/**
 * dsh 还没把活干完的口头承诺。句号结尾、字面上不是问句，但用户下一句短回应
 * 其实是在等它 —— 必须当作「在等回话」，否则会被快车道抢答。
 */
const PROMISE_AWAIT_MARKERS: readonly string[] = [
  '我查一下', '我帮你查一下', '我帮你查查', '我查查', '我去查', '我核实一下', '我这就查', '帮您查一下',
  '查一下', '核实一下',
];

/** 正在向用户索要信息 / 请求确认，也是在等回话。 */
const REQUEST_INFO_MARKERS: readonly string[] = [
  '请提供', '请说一下', '请把', '确认一下',
];

export function awaitsReply(speech: string): boolean {
  const trimmed = speech.trim();
  if (trimmed === '') return false;
  return ASK_MARKERS.some((word) => trimmed.includes(word))
    || PROMISE_AWAIT_MARKERS.some((word) => trimmed.includes(word))
    || REQUEST_INFO_MARKERS.some((word) => trimmed.includes(word));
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
      } catch (error) {
        // 审计失败不能把这一轮带下水；格式化与日志出口抛错也一样
        try {
          const detail = error instanceof Error ? error.message : String(error);
          this.log(`  审计    ✗ 回调异常（${name}）：${detail}`);
        } catch {
          // 格式化或日志出口异常同样不能把这一轮带下水
        }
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

  /**
   * 引擎每轮装上本轮的 `liveSink`，结束时传 `null` 解绑。
   *
   * 带 `expected` 的 `null` 是**属主校验解绑**（S10.2）：弱网重连 / 并发交错下，
   * 旧轮的 `finally` 可能晚到 —— 它的 `null` 绝不能摘掉新轮的 sink，也不该清
   * `innerMode`、`buffered` 或转手给 inner。单参数调用保持原有无条件解绑语义。
   */
  attachLiveSink(
    sink: ((text: string) => void) | null,
    expected?: ((text: string) => void) | null,
  ): void {
    if (sink === null && expected !== undefined && this.sink !== expected) return;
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

  /** 把宿主原生取消钩子透传给真正的 dsh provider。 */
  setNativeCancelledHandler(cb: ((event: HostCancelledEvent) => void) | null): void {
    this.inner.setNativeCancelledHandler?.(cb);
  }

  /** 把宿主活跃子代理进度钩子透传给真正的 dsh provider。 */
  setNativeProgressHandler(cb: ((event: HostProgressEvent) => void) | null): void {
    this.inner.setNativeProgressHandler?.(cb);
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
   *
   * 带 `expected` 的 `null` 是属主校验解绑（S10.2）：只有当前绑的仍是本轮信号才清，
   * 旧轮迟到的 `finally` 不得摘掉新轮的中止信号。
   */
  bindTurnAbort(signal: AbortSignal | null, expected?: AbortSignal | null): void {
    if (signal === null && expected !== undefined && this.turnAbort !== expected) return;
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
      this.auditSink(EVENTS.agentLane, {
        lane: 'dsh',
        why: `force:${turn.forceDelegate}`,
        awaiting: this.lastDsh?.asked === true,
        last_lane: this.lastLedgerLane(),
      });
      return await this.delegate(userText, image, note, ticket, turn.forceDelegate, {
        silent: turn.receiptSpoken === true,
      });
    }
    const emitLane = (lane: 'cascade' | 'dsh' | 'fast', why: string): void => {
      this.auditSink(EVENTS.agentLane, {
        lane,
        why,
        awaiting: this.lastDsh?.asked === true,
        last_lane: this.lastLedgerLane(),
      });
    };
    if (isCancelRequest(userText) && this.cancelRunningTask()) {
      emitLane('fast', 'cancel-task');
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
      emitLane('dsh', 'image');
      return await this.delegate(userText, image, note, ticket, 'task');
    }
    if (route.lane === 'dsh') {
      emitLane('dsh', route.why);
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
      emitLane('dsh', 'not-fast-candidate');
      return await this.delegate(userText, image, note, ticket, 'task');
    }
    if (overCap) {
      emitLane('dsh', 'overcap');
      this.log('  快车道    攒满上限，这一轮强制交给 dsh（顺便刷上下文）');
      return await this.delegate(userText, image, note, ticket, 'overcap');
    }

    // `decisionFor` 固定 `live: 'off'`；到这里只可能是级联快车道。
    emitLane(route.lane as 'cascade', route.why);
    const startedAt = this.now();
    let emitted = '';
    let dsh: Promise<AgentReplyView> | null = null;
    let dshStartedAt: number | undefined;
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
      dshStartedAt = this.now();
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
        const partial = this.commit(userText, emitted, 0, dsh, ticket);
        this.partialReplies.add(partial);
        return partial;
      }
      const reason: DelegateReason = why.includes('超时') ? 'timeout' : 'error';
      const spent = (this.now() - startedAt).toFixed(0);
      return await this.abandon(
        dsh, userText, image, note, `✗ ${why}（快车道已耗 ${spent} ms）`, ticket, reason,
        dshStartedAt,
      );
    }

    const halted = this.haltIfCancelled(ticket, dsh);
    if (halted !== null) return halted;
    if (answer.delegated) {
      return await this.abandon(
        dsh, userText, image, note, `判为需要 dsh（${answer.firstTokenMs} ms 早退）`, ticket, 'delegate',
        dshStartedAt,
      );
    }
    if (spokenFromStream(answer.text) === '') {
      return await this.abandon(
        dsh, userText, image, note, '空答复', ticket, 'empty', dshStartedAt,
      );
    }
    return this.commit(userText, answer.text, answer.firstTokenMs, dsh, ticket);
  }

  /** `reply()` 在快车道半途失败时按已吐前缀收尾：记在 WeakSet 上供引擎 fail-closed，不改公开返回形状。 */
  private readonly partialReplies = new WeakSet<AgentReplyView>();

  isPartialReply(reply: AgentReplyView): boolean {
    return this.partialReplies.has(reply);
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
    return this.cancelledReply();
  }

  private cancelledReply(): AgentReplyView {
    const empty: AgentReplyView = { text: '', speech: '' };
    this.partialReplies.add(empty);
    return empty;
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
    dshStartedAt?: number,
  ): Promise<AgentReplyView> {
    const halted = this.haltIfCancelled(ticket, dsh);
    if (halted !== null) return halted;
    const startedAt = dsh !== null && dshStartedAt !== undefined ? dshStartedAt : this.now();
    this.auditSink(EVENTS.agentLane, {
      lane: 'dsh',
      why: `abandon:${reason}`,
      awaiting: this.lastDsh?.asked === true,
      last_lane: this.lastLedgerLane(),
    });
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
    this.auditDshDone(startedAt, answer);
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
    const startedAt = this.now();
    this.innerMode = 'pass';
    if (opts?.silent !== true) this.reportDelegate(reason);
    this.delegating = opts?.silent === true;
    try {
      let answer: AgentReplyView;
      try {
        answer = await this.startInner(userText, image, note, ticket);
      } catch (error) {
        if (this.turnAborted(ticket)) return this.cancelledReply();
        throw error;
      }
      if (this.turnAborted(ticket)) return this.cancelledReply();
      this.auditDshDone(startedAt, answer);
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

  /** dsh 委派轮的落档：耗时、工具实况、以及「零工具却给了口头承诺」。 */
  private auditDshDone(startedAt: number, answer: AgentReplyView): void {
    const receipts = answer.toolReceipts ?? [];
    this.auditSink(EVENTS.agentDone, {
      kind: 'dsh',
      ok: true,
      ms: Math.max(0, Math.round(this.now() - startedAt)),
      tool_calls: receipts.length,
      tool_names: receipts.map((receipt) => receipt.name),
      verbal_promise_no_tool: looksLikeUnbackedPromise(answer.speech, receipts.length),
    });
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
    /** 真正交给设备的音频字节数：零字节不能自报完整生成 */
    let audioBytes = 0;
    /** 合成循环是否无异常自然结束（任何 catch 兜底都保持 false） */
    let synthesisOk = false;
    let synthesisFailed = false;
    const markAudio = (bytes: number): void => {
      audioBytes += bytes;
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
      const tts = this.tts;
      const stream = tts.synthesizeStream;
      const pump = stream === undefined
        ? new SentencePump({
          synthesize: async function* (sentence, emotion) {
            try {
              yield* tts.synthesize(sentence, emotion);
            } catch (error) {
              synthesisFailed = true;
              throw error;
            }
          },
          onChunk: (pcm) => {
            const buffer = asBuffer(pcm);
            markAudio(buffer.byteLength);
            queue.push({ type: 'audio', pcm: buffer, sampleRate: this.tts.sampleRate });
          },
          clean: cleanForSpeech,
          resolveEmotion: (raw) => parseEmotion(raw).emotion,
          onFirstSentence: markSynth,
          isStale: () => signal.aborted,
          log: this.log,
        })
        : null;

      const ENVELOPE_STREAM_PREFIX = '【TASK_RESULT】';
      const streamGuard: { mode: 'pending' | 'passthrough' | 'suppressed'; buf: string } = {
        mode: 'pending',
        buf: '',
      };
      const emitDelta = (chunk: string): void => {
        if (chunk === '') return;
        streamedRaw += chunk;
        markSynth();
        queue.push({ type: 'text', delta: chunk });
        if (pump !== null) pump.push(chunk);
        else tokens.push(chunk);
      };

      const liveSink = (delta: string): void => {
        if (signal.aborted || delta === '') return;
        if (streamGuard.mode === 'suppressed') return;
        if (streamGuard.mode === 'passthrough') {
          emitDelta(delta);
          return;
        }
        streamGuard.buf += delta;
        const trimmed = streamGuard.buf.replace(/^\uFEFF/, '').trimStart();
        if (trimmed === '') return;
        if (trimmed.startsWith(ENVELOPE_STREAM_PREFIX)) {
          // 信封头绝不能提前流向 TTS/text；等 `agent.reply()` 校验拆包后再由整段合成播报。
          streamGuard.mode = 'suppressed';
          streamGuard.buf = '';
          return;
        }
        if (ENVELOPE_STREAM_PREFIX.startsWith(trimmed)) return;
        streamGuard.mode = 'passthrough';
        const flushed = streamGuard.buf;
        streamGuard.buf = '';
        emitDelta(flushed);
      };

      this.agent.attachLiveSink(liveSink);

      let streamFailed = false;
      const streaming = (async (): Promise<void> => {
        if (pump !== null || stream === undefined) return;
        try {
          await this.playIterable(stream.call(this.tts, tokens), signal, queue, markAudio);
        } catch (error) {
          streamFailed = true;
          // 流式合成半途抛错：即使随后整段兜底成功，这一轮也不得自报完整生成。
          synthesisFailed = true;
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
        if (this.agent.isPartialReply(reply)) {
          // 快车道吐出前缀后异常结束：TTS 即便把这段前缀合完，正文也不完整。
          synthesisFailed = true;
        }
      } catch (error) {
        this.log(`  级联    ✗ ${(error as Error).message}`);
        // 正文没有完整生成：即使流式已经出过音频，也不得自报完整。
        synthesisFailed = true;
        reply = null;
      } finally {
        // 属主校验解绑（S10.3）：旧轮 `finally` 晚到时不得摘掉新轮的 sink / signal。
        this.agent.bindTurnAbort(null, signal);
        this.agent.attachLiveSink(null, liveSink);
        if (reply !== null && !signal.aborted && streamGuard.mode === 'pending' && streamGuard.buf !== '') {
          streamGuard.mode = 'passthrough';
          const flushed = streamGuard.buf;
          streamGuard.buf = '';
          emitDelta(flushed);
        } else {
          streamGuard.buf = '';
        }
        tokens.close();
      }

      if (streamGuard.mode === 'suppressed' && reply !== null && !signal.aborted) {
        if (reply.speech !== '') {
          queue.push({ type: 'text', delta: reply.speech });
        }
        if (pump === null) {
          streamFailed = true;
        }
      }

      if (pump !== null && reply !== null && !signal.aborted) {
        try {
          await pump.drain(reply.speech);
          synthesisOk = true;
        } catch (error) {
          synthesisFailed = true;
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
          // 整段兜底也完整跑完。但若主合成路径此前抛过错，`synthesisFailed`
          // 已置位 —— 那一轮仍然不能自报「完整生成」。
          if (!synthesisFailed) synthesisOk = true;
        } catch (error) {
          synthesisFailed = true;
          this.log(`  流式    ✗ 整段合成失败：${(error as Error).message}`);
        }
      } else if (pump === null && stream !== undefined && !streamFailed) {
        synthesisOk = true;
      }
      if (signal.aborted) return;
      this.emitTail(
        queue,
        reply,
        streamedRaw,
        firstSynthAtMs,
        firstAudioAtMs,
        synthesisOk && !synthesisFailed && audioBytes > 0,
      );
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
    audioComplete: boolean,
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
      queue.push({
        type: 'done',
        fullText: streamedRaw,
        speech,
        ...(audioComplete ? { audioComplete: true } : {}),
      });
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
    queue.push({
      type: 'done',
      fullText: raw,
      speech,
      ...(audioComplete ? { audioComplete: true } : {}),
    });
    queue.close();
  }

  private async playIterable(
    iterable: AsyncIterable<Buffer>,
    signal: AbortSignal,
    queue: EventQueue<EngineEvent>,
    onAudio: (bytes: number) => void,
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
        const pcm = asBuffer(winner.value.step.value);
        onAudio(pcm.byteLength);
        queue.push({
          type: 'audio',
          pcm,
          sampleRate: this.tts.sampleRate,
        });
      }
    } finally {
      gate.cancel();
      if (signal.aborted) void iter.return?.().catch(() => undefined);
    }
  }
}
