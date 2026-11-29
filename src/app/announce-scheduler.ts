/**
 * 后台播报调度器与纯状态机内核。
 *
 * 播报本身有两条异步路径（开麦窗口最长 1.5 s、`speakAnnounce` / `speakCanned`
 * 又各自可能挂起），而队列、佩戴门控、安静窗与会话相位随时可能变化。为了让
 * 「现在能不能开口」这件事只有一份判定，本模块把它拆成两层：
 *
 * - {@link AnnounceFsm}：只记相位与代次，`enter()` 全部经
 *   {@link canTransitionAnnouncePhase} 守护；
 * - {@link decideAnnounceFlush} / {@link decideAnnounceFinish}：纯决策函数，
 *   输入是快照、输出是动作，不读时钟、不摸队列。
 *
 * {@link AnnounceScheduler} 只执行这两层给出的结论，不再自己写第二套 if。
 * 这样 `tests/announce-fsm-verify.ts` 穷举的就是运行时真正走的那张表。
 *
 * <h2>时间</h2>
 *
 * 所有等待都走注入的 {@link Clock}（生产是 `SystemClock`，测试是
 * `VirtualClock`）；本文件**不许**出现任何真实时钟调用。
 */
import { closeAnnounceMic, speakAnnouncement } from './announce.ts';
import type { Cancel, Clock } from './clock.ts';
import type { DeviceCall } from '../devices/primitives.ts';

/** 用户最后一次开口之后，要安静这么久才敢播报。 */
export const ANNOUNCE_QUIET_MS = 800;

/**
 * 声明了 `caps.presence` 的设备刚建连、尚未报出首帧 `presence`（`isWearing() === null`）时，
 * 首次播报前短等这么多毫秒，避免把放在盒子里的离线眼镜在 `t = 0` 抢跑开麦。
 */
export const PRESENCE_GRACE_MS = 500;

/**
 * 播报协程的唯一相位。
 *
 * - `empty` 没货
 * - `queued` 有货，在等正题结束或用户安静
 * - `opening_mic` 开麦窗口
 * - `speaking` 正在念
 * - `deferred` 让过路（前台忙、开麦时用户说了一句，或未佩戴 / 首帧静候），等空窗重试
 */
export type AnnouncePhase = 'empty' | 'queued' | 'opening_mic' | 'speaking' | 'deferred';

/** 佩戴门控结论。 */
export type WearGateState = 'allow' | 'not_wearing' | 'grace';

export interface AnnounceFlushDecision {
  readonly action:
    | 'noop'
    | 'empty'
    | 'defer_not_wearing'
    | 'defer_grace'
    | 'wait_foreground'
    | 'wait_quiet'
    | 'wait_backoff'
    | 'start';
  readonly nextPhase: AnnouncePhase;
  readonly retryMs?: number;
  readonly cancelRetry?: boolean;
}

export interface AnnounceFinishDecision {
  readonly nextPhase: AnnouncePhase;
  readonly scheduleRetry: boolean;
  readonly cancelRetry: boolean;
}

/** 一条后台播报。字符串入队仍合法，字段形态留给 Pure Live 同嗓子汇报。 */
export interface AnnounceItem {
  readonly speech: string;
  readonly emotion?: string;
  /** 后台任务标识（Pure Live 模式用于防重复回注与上下文关联） */
  readonly taskId?: string;
  /** 触发任务的用户原问（供前台汇报对齐指代） */
  readonly query?: string;
  /** 为真时必须走逐字朗读路径（如精确数字/端口/长报告），不交给对话态 Omni 自由转述 */
  readonly verbatim?: boolean;
  /** 后台任务需要用户确认的问题 */
  readonly needsConfirm?: string;
}

/** 播报时怎么开麦。设备没有 `listen.start` 就不给这个。 */
export interface AnnounceMic {
  readonly listenStart: boolean;
  /** 开麦到首帧上行音频的截止 */
  readonly micOpenTimeoutMs: number;
  /** 说完之后再听多久 */
  readonly listenMs: number;
  readonly call: (call: DeviceCall) => void;
  /** 等首帧上行，最多 `timeoutMs`；`true` = 麦开了 */
  readonly awaitMicOpen: (timeoutMs: number) => Promise<boolean>;
}

/** 调度器需要的全部环境。判定之外的副作用都从这里出去。 */
export interface AnnounceSchedulerOptions {
  /** 时钟端口：安静窗、退避与首帧静候窗全走它 */
  readonly clock: Clock;
  /** 设备在 `Hello` 里声明了 `presence`：为假时完全不做佩戴门控 */
  readonly presence: boolean;
  /** 设备当前佩戴状态（`true` 戴着、`false` 摘下、`null` 未知） */
  readonly isWearing?: () => boolean | null;
  /** 播报时怎么开麦；不给就是不支持开麦 */
  readonly announceMic?: AnnounceMic;
  /** 播报排队状态（`pending` = 还有话等着说，`spoken` = 刚播完一条） */
  readonly onAnnounce?: (pending: boolean, spoken: boolean) => void;
  /** 前台对话相位；只有 `'listening'` 时才能抢话筒 */
  readonly foregroundPhase: () => string;
  /** 自定义后台播报播放口（Pure Live 的 Omni 同嗓子汇报） */
  readonly speakAnnounce?: (item: AnnounceItem) => Promise<'spoken' | 'defer' | 'fallback'>;
  /** 是否允许播报退回外部 TTS；默认 `true`（Cascade），Pure Live 必须传 `false` */
  readonly allowTtsFallback?: boolean;
  /** 旁白 / 回落朗读通道 */
  readonly speakCanned: (text: string, emotion?: string) => Promise<void>;
  /** Pure Live 的「只展示文字、不降级朗读」出口 */
  readonly emitAnnounceText: (text: string, emotion?: string) => void;
  /** 出队前判断这条播报是否已经不需要再说（前台可能已代播） */
  readonly shouldSkipAnnounce?: (item: AnnounceItem) => boolean;
  /** 条目尚未开始就被 `clear()` 清掉时的结算口（每条 `taskId` 恰好一次） */
  readonly onAnnounceDropped?: (item: AnnounceItem) => void;
  /** `onAnnounceDropped` 没接时的通用回落口 */
  readonly onAnnounceSettled?: (
    item: AnnounceItem,
    outcome: 'spoken' | 'interrupted' | 'dropped',
  ) => void;
  /** `speakAnnounce` 抛错时的可观测出口 */
  readonly onAnnounceFailed?: (item: AnnounceItem, error: Error) => void;
  /** `onAnnounceFailed` 没接时的备用出口（与 `DialogOptions.onAnnounceError` 对齐） */
  readonly onAnnounceError?: (item: AnnounceItem, error: Error) => void;
  /** 走回落 TTS（`verbatim` 或 `'fallback'`）后通知上层（用于静默回注历史） */
  readonly onFallbackAnnounceSpoken?: (item: AnnounceItem, interrupted: boolean) => void;
  readonly log: (line: string) => void;
}

/** 合法相位迁移表。`enter()` 与形式化验证器共用这一张。 */
const ANNOUNCE_TRANSITIONS: Readonly<Record<AnnouncePhase, readonly AnnouncePhase[]>> = {
  // 空队列必须先入队（queued）或因佩戴门控暂缓（deferred），绝不许直接开麦或出声。
  empty: ['queued', 'deferred'],
  queued: ['empty', 'opening_mic', 'speaking', 'deferred'],
  deferred: ['empty', 'queued', 'opening_mic', 'speaking'],
  opening_mic: ['empty', 'queued', 'speaking', 'deferred'],
  speaking: ['empty', 'queued', 'opening_mic', 'deferred'],
};

export function canTransitionAnnouncePhase(from: AnnouncePhase, to: AnnouncePhase): boolean {
  return ANNOUNCE_TRANSITIONS[from].includes(to);
}

function isBusyPhase(phase: AnnouncePhase): boolean {
  return phase === 'opening_mic' || phase === 'speaking';
}

function errorMessage(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

/**
 * 播报协程要不要开始下一拍。
 *
 * 判定顺序就是优先级，**不能调换**：
 * 销毁 → 单协程互斥 → 空队列 → 明确摘下 → 首帧静候 → 前台没在听 →
 * 用户还没安静够 → 失败退避 → 可以开播。
 *
 * 佩戴门控必须排在通知宠物 / 开麦之前：否则会先 `onAnnounce(true, false)`
 * 让宠物让位、甚至对盒子里的眼镜 `listen.start`，然后才发现不该说。
 */
export function decideAnnounceFlush(input: {
  readonly disposed: boolean;
  readonly phase: AnnouncePhase;
  readonly queueLength: number;
  readonly wearGate: WearGateState;
  readonly graceRemainingMs: number;
  readonly foregroundListening: boolean;
  readonly quietRemainingMs: number;
  readonly backoffRemainingMs: number;
}): AnnounceFlushDecision {
  // 已经 `deferred` 时继续保持：那是在等空窗，不是新占麦。
  const waitingPhase: AnnouncePhase = input.phase === 'deferred' ? 'deferred' : 'queued';

  if (input.disposed) {
    return { action: 'noop', nextPhase: input.phase };
  }
  if (isBusyPhase(input.phase)) {
    // 单协程互斥：开麦 / 出声期间任何 flush 都只是重入，不许插队。
    return { action: 'noop', nextPhase: input.phase };
  }
  if (input.queueLength <= 0) {
    // 队列空：即使佩戴 / 前台状态不理想，也应先落回 empty。
    return { action: 'empty', nextPhase: 'empty' };
  }
  if (input.wearGate === 'not_wearing') {
    // 明确摘下：不消费队列、不排重试，等 `onPresenceChanged(true)` 再补播。
    return { action: 'defer_not_wearing', nextPhase: 'deferred', cancelRetry: true };
  }
  if (input.wearGate === 'grace') {
    // 首帧 `presence` 未到：短等静候窗到期；至少 1 ms，不能变成忙等。
    return {
      action: 'defer_grace',
      nextPhase: 'deferred',
      retryMs: Math.max(1, input.graceRemainingMs),
    };
  }
  if (!input.foregroundListening) {
    // 等本轮结束（`onTurnFinished` 会再叫一次 flush）。
    return { action: 'wait_foreground', nextPhase: waitingPhase };
  }
  if (input.quietRemainingMs > 0) {
    // 用户还在说话（partial 也算）：状态机仍是 listening，只能靠时间戳判断。
    return {
      action: 'wait_quiet',
      nextPhase: waitingPhase,
      retryMs: Math.max(1, input.quietRemainingMs),
    };
  }
  if (input.backoffRemainingMs > 0) {
    // 上一次 `speakAnnounce` 抛错：队首那条必须等退避走完再试。
    return {
      action: 'wait_backoff',
      nextPhase: 'deferred',
      retryMs: Math.max(1, input.backoffRemainingMs),
    };
  }
  return { action: 'start', nextPhase: 'opening_mic' };
}

/**
 * 一次播报协程结束后的结算。
 *
 * `pending` 只反映队列里还有没有货；`yielded` 是被推迟（不是被丢弃），
 * `foregroundBusy` 是前台已经 thinking / speaking / awaiting_shot ——
 * 这两种情况剩下的货记成 `deferred`，那是在等空窗，不是再去占麦。
 */
export function decideAnnounceFinish(input: {
  readonly disposed: boolean;
  readonly pending: boolean;
  readonly notWearing: boolean;
  readonly yielded: boolean;
  readonly foregroundBusy: boolean;
}): AnnounceFinishDecision {
  if (!input.pending) {
    return { nextPhase: 'empty', scheduleRetry: false, cancelRetry: false };
  }
  const restPhase: AnnouncePhase = input.yielded || input.foregroundBusy
    ? 'deferred'
    : 'queued';
  if (input.notWearing) {
    // 摘下时不能排 800 ms 空转：戴回时由 `onPresenceChanged(true)` 立刻补播。
    return { nextPhase: 'deferred', scheduleRetry: false, cancelRetry: true };
  }
  if (input.disposed) {
    // 断连之后不再排任何定时器，只把相位收干净。
    return { nextPhase: restPhase, scheduleRetry: false, cancelRetry: false };
  }
  return { nextPhase: restPhase, scheduleRetry: true, cancelRetry: false };
}

/**
 * 播报相位与代次的唯一持有者。
 *
 * 代次是异步协程的因果尺：`clear()` 推进两个代次，`drainUnsent()` 与
 * `dispose()` 只推进总代次。活动条目早已出队、正挂在 `speakAnnounce` 里，
 * 清队时不在数组里；它迟到的结局必须靠代次判断「这次尝试还算不算数」。
 */
export class AnnounceFsm {
  private currentPhase: AnnouncePhase = 'empty';
  private isDisposed = false;
  private generationCounter = 0;
  private clearGenerationCounter = 0;

  get phase(): AnnouncePhase {
    return this.currentPhase;
  }

  get disposed(): boolean {
    return this.isDisposed;
  }

  get generation(): number {
    return this.generationCounter;
  }

  get clearGeneration(): number {
    return this.clearGenerationCounter;
  }

  /** 开麦或出声进行中。`queued` / `deferred` 只是在等，不占着这条协程。 */
  get busy(): boolean {
    return isBusyPhase(this.currentPhase);
  }

  /**
   * 走一步相位。销毁后只允许向 `'empty'` 收敛（禁止重进 `queued` / `deferred` /
   * `opening_mic` / `speaking`，让 `(disposed=true, phase='empty')` 成为真正吸收态）；
   * 其余完全由迁移表决定，被拒绝时相位不变。
   */
  enter(next: AnnouncePhase): boolean {
    if (this.isDisposed && next !== 'empty') {
      return false;
    }
    if (!canTransitionAnnouncePhase(this.currentPhase, next)) {
      return false;
    }
    this.currentPhase = next;
    return true;
  }

  /** 用户主动清空：同时推进总代次与清空代次；已销毁时无操作（防断连后误结算 dropped）。 */
  beginClear(): void {
    if (this.isDisposed) {
      return;
    }
    this.generationCounter += 1;
    this.clearGenerationCounter += 1;
  }

  /** 断连回灌：只作废在途尝试，绝不冒充用户清空；已销毁时无操作。 */
  beginDrain(): void {
    if (this.isDisposed) {
      return;
    }
    this.generationCounter += 1;
  }

  /** 销毁（幂等）：首次调用推进总代次并置 `disposed=true`；重复调用无副作用。 */
  dispose(): void {
    if (this.isDisposed) {
      return;
    }
    this.generationCounter += 1;
    this.isDisposed = true;
  }

  /**
   * 活动条迟到的结局要不要补一次 `dropped`。
   *
   * 只有同时满足才结算：
   * - 不是失败（失败已经由 `reportAnnounceFailure` 报过，不算结算）；
   * - 清空代次已前进（用户真的按了清空，`beginDrain()` / `dispose()` 不算）；
   * - 尝试代次已落后（这条尝试不再属于当前协程）；
   * - 被推迟过或从未出声（已经出声的条目保持原结局）。
   */
  shouldSettleActiveDropped(
    attemptGen: number,
    attemptClearGen: number,
    failed: boolean,
    deferred: boolean,
    spoke: boolean,
  ): boolean {
    if (failed) {
      return false;
    }
    if (attemptClearGen === this.clearGenerationCounter) {
      return false;
    }
    if (attemptGen === this.generationCounter) {
      return false;
    }
    return deferred || !spoke;
  }
}

/**
 * 播报队列的唯一执行者。
 *
 * 一个实例只有一条播报协程：相位是 `opening_mic` / `speaking` 时所有重入都
 * 直接 noop；队列只是货，相位才是「现在在干什么」。活动条目在开麦前就
 * `shift()` 出队，断连回灌只能从 {@link AnnounceScheduler.drainUnsent} 取到。
 */
export class AnnounceScheduler {
  private readonly options: AnnounceSchedulerOptions;
  private readonly fsm = new AnnounceFsm();
  private readonly queue: AnnounceItem[] = [];
  /** 本会话建立时刻：首帧 `presence` 未到时的静候窗从这里起算。 */
  private readonly createdAt: number;
  /** 是否收到过设备明确上报的佩戴状态；`null`（未知）不算。 */
  private presenceKnown = false;
  /** 正在 `opening_mic` 里、**还没出声**的那一条。 */
  private activeOpeningAnnounce: AnnounceItem | null = null;
  /**
   * `speakAnnounce` 抛错后的退避截止。失败条目排回队首，但在这一刻之前不许
   * 重试 —— 新入队的播报会立刻叫一次 `flush()`，不能让它把失败条目
   * 在原空窗里紧密重放。
   */
  private announceRetryNotBefore = Number.NEGATIVE_INFINITY;
  /** 用户最后一次开口（中间结果也算）的时刻。 */
  private lastUserSpeechAt = Number.NEGATIVE_INFINITY;
  /** 用户最后一整句（`sentence` / `utterance`）的时刻。 */
  private lastUserSentenceAt = Number.NEGATIVE_INFINITY;
  /** 待触发的播报检查（安静窗、失败退避、首帧静候）。同一时刻只留一个。 */
  private announceRetry: Cancel | null = null;

  constructor(options: AnnounceSchedulerOptions) {
    this.options = options;
    this.createdAt = options.clock.now();
  }

  get phase(): AnnouncePhase {
    return this.fsm.phase;
  }

  get busy(): boolean {
    return this.fsm.busy;
  }

  get pendingCount(): number {
    return this.queue.length;
  }

  /**
   * 用户开口（partial / 定稿 / 成句）。
   *
   * - `lastUserSpeechAt` 连 partial 也算，用来掐断正在念的旁白、判断能不能开口；
   * - `lastUserSentenceAt` 只认整句 —— 开麦窗口里一个语气词的 partial
   *   不该把一条汇报又推后 800 ms。
   */
  noteUserSpeech(isFinalSentence: boolean): void {
    this.lastUserSpeechAt = this.options.clock.now();
    if (isFinalSentence) {
      this.lastUserSentenceAt = this.options.clock.now();
    }
  }

  /**
   * 后台任务完成 → 播报。
   *
   * 这条**不属于任何一轮**（旁白通道），不占轮次票据、不改对话状态机。
   */
  enqueue(speechOrItem: string | AnnounceItem, emotion?: string): void {
    if (this.fsm.disposed) {
      return;
    }
    const item: AnnounceItem = typeof speechOrItem === 'string'
      ? { speech: speechOrItem, ...(emotion === undefined ? {} : { emotion }) }
      : speechOrItem;
    this.queue.push(item);
    if (this.wearGateState() !== 'allow') {
      // 明确摘下或首帧静候窗内：直接落进 deferred，不先翻成 queued，
      // 也不提前 onAnnounce(true, false) 让宠物让位（戴回或静候期满进入 flush 再通知）。
      if (!this.fsm.busy) {
        this.moveTo('deferred');
      }
      void this.flush();
      return;
    }
    if (this.fsm.phase === 'empty' || this.fsm.phase === 'deferred') {
      this.moveTo('queued');
    }
    // 有货就要让上层知道：它在「让位」闸门里等着这条。
    this.options.onAnnounce?.(true, false);
    void this.flush();
  }

  /**
   * 播报协程的一拍。
   *
   * 是否开始、要不要等、等多久，全部由 {@link decideAnnounceFlush} 决定；
   * 这里只执行。开播之后是一个批处理循环：队列里后续条目接着念，直到
   * 用户开口、前台换相位、条目被推迟或清空。
   */
  async flush(): Promise<void> {
    const now = this.options.clock.now();
    const decision = decideAnnounceFlush({
      disposed: this.fsm.disposed,
      phase: this.fsm.phase,
      queueLength: this.queue.length,
      wearGate: this.wearGateState(),
      graceRemainingMs: Math.max(0, PRESENCE_GRACE_MS - (now - this.createdAt)),
      foregroundListening: this.options.foregroundPhase() === 'listening',
      quietRemainingMs: Math.max(0, ANNOUNCE_QUIET_MS - (now - this.lastUserSpeechAt)),
      backoffRemainingMs: Math.max(0, this.announceRetryNotBefore - now),
    });

    if (decision.cancelRetry === true) {
      this.cancelAnnounceRetry();
    }

    switch (decision.action) {
      case 'noop':
        return;
      case 'empty':
        this.moveTo(decision.nextPhase);
        return;
      case 'defer_not_wearing':
        this.moveTo(decision.nextPhase);
        return;
      case 'defer_grace':
        this.moveTo(decision.nextPhase);
        this.scheduleAnnounceRetry(decision.retryMs ?? 1);
        return;
      case 'wait_foreground':
        this.moveTo(decision.nextPhase);
        return;
      case 'wait_quiet':
      case 'wait_backoff':
        this.moveTo(decision.nextPhase);
        this.scheduleAnnounceRetry(decision.retryMs ?? 1);
        return;
      case 'start':
        break;
    }

    // 队首可能已经被前台代播 / 已播报 / 已取消。**在 flush 再次通知宠物、开麦之前**清掉：
    // 否则会先占麦或再次触发 `onAnnounce(true, false)`，再发现没话说。
    while (this.queue.length > 0) {
      const head = this.queue[0];
      if (head === undefined || this.options.shouldSkipAnnounce?.(head) !== true) {
        break;
      }
      this.queue.shift();
    }
    if (this.queue.length === 0) {
      this.moveTo('empty');
      return;
    }

    const mic = this.options.announceMic;
    const startPhase: AnnouncePhase = mic === undefined ? 'speaking' : 'opening_mic';
    this.moveTo(startPhase);

    // 真的出声过没有 —— `onAnnounce` 的第二个参数是「刚出过声」，跳过的不算。
    let spokeAny = false;
    /** 这一条被排回队首（车道忙或开麦时用户说了一句），不是被丢掉。 */
    let yielded = false;
    // 播报占的是 `announce`，不是 `reply`：它是后台汇报，不是对话层的一轮。
    this.options.onAnnounce?.(true, false);

    try {
      while (this.queue.length > 0) {
        const item = this.queue.shift();
        if (item === undefined) {
          break;
        }
        // 批内前后条各自独立：前一条开麦 / 出声期间，这一条可能刚被前台代播。
        if (this.options.shouldSkipAnnounce?.(item) === true) {
          continue;
        }
        // 开麦 / 出声期间被摘下：这条还没出声，排回队首，等戴回再续播。
        if (this.wearGateState() === 'not_wearing') {
          this.queue.unshift(item);
          yielded = true;
          break;
        }

        /** 这条尝试出生时的播报代次；clear / drain / dispose 之后它就不许再回队。 */
        const attemptGeneration = this.fsm.generation;
        /** 仅跟踪用户主动 `clear()`；`dispose()` / `drainUnsent()` 不递增它。 */
        const attemptClearGeneration = this.fsm.clearGeneration;
        // `deferred` 由 `speak` 在 `'defer'` 时置位；两条开麦分支共用后面的结算。
        let deferred = false;
        /** `speakAnnounce` 抛出的错误。失败不等于结算：条目还要排回队首。 */
        const attempt: { failure: Error | null } = { failure: null };
        const allowTts = this.options.allowTtsFallback !== false;
        const speak = async (text: string): Promise<void> => {
          // 一开口就不再是「尚未出声」：断连回灌不能把已经念过的条目再送一遍。
          this.activeOpeningAnnounce = null;
          this.moveTo('speaking');
          if (this.options.speakAnnounce !== undefined && (!allowTts || item.verbatim !== true)) {
            let outcome: 'spoken' | 'defer' | 'fallback';
            try {
              outcome = await this.options.speakAnnounce(item);
            } catch (error) {
              // 这里必须接住：`flush()` 一直被 `void` 调用，漏出去就是一次
              // unhandledRejection，而且条目已经从队列里摘掉了。
              attempt.failure = error instanceof Error ? error : new Error(String(error));
              this.reportAnnounceFailure(item, attempt.failure);
              return;
            }
            if (outcome === 'spoken') {
              return;
            }
            if (outcome === 'defer') {
              deferred = true;
              return;
            }
            if (!allowTts) {
              this.options.log('  播报    live 路径禁用外部 TTS，仅展示文字不降级朗读');
              this.options.emitAnnounceText(text, item.emotion);
              this.options.onFallbackAnnounceSpoken?.(item, true);
              return;
            }
            // 'fallback' → 仅非 live 路径落到下面走 `speakCanned`
          }
          if (!allowTts) {
            this.options.log('  播报    live 路径禁用外部 TTS，跳过外部合成');
            this.options.emitAnnounceText(text, item.emotion);
            this.options.onFallbackAnnounceSpoken?.(item, true);
            return;
          }
          await this.options.speakCanned(text, item.emotion);
          const interrupted = this.options.foregroundPhase() !== 'listening'
            || this.options.clock.now() - this.lastUserSpeechAt < ANNOUNCE_QUIET_MS;
          this.options.onFallbackAnnounceSpoken?.(item, interrupted);
        };

        // 开麦这一段是异步的（最长 1.5 s），期间的整句记录用来判断要不要让路。
        const mark = this.options.clock.now();
        let spoke = true;
        if (mic === undefined) {
          this.moveTo('speaking');
          await speak(item.speech);
        } else {
          this.moveTo('opening_mic');
          // 先认领活动条：它已经出队，断连回灌只能从这里取到。
          this.activeOpeningAnnounce = item;
          try {
            // 设备能开麦就先开：播报一开口就能被插话（ADR-0001 §6）。超时照播。
            const result = await speakAnnouncement(item.speech, {
              listenStart: mic.listenStart,
              micOpenTimeoutMs: mic.micOpenTimeoutMs,
              listenMs: mic.listenMs,
              call: mic.call,
              awaitMicOpen: mic.awaitMicOpen,
              // 开麦窗口里用户说了一整句就不念了。只看 `sentence` / `utterance`：
              // 一个语气词的 partial 不值得把汇报再推后一轮；同时重检未 dispose、
              // 仍在 listening、佩戴没被摘下。代次也在这里核对：开麦最长 1.5 s，
              // 期间用户可能已经 clear 了整队。
              shouldSpeak: () => !this.fsm.disposed
                && attemptGeneration === this.fsm.generation
                && this.wearGateState() !== 'not_wearing'
                && this.options.foregroundPhase() === 'listening'
                && this.lastUserSentenceAt <= mark,
              speak,
            });
            spoke = result.spoke;
          } finally {
            // `speak()` 一开口就清过一次；没走到 `speak`（让路 / 超时 / 抛错）时在这里兜底。
            if (this.activeOpeningAnnounce === item) {
              this.activeOpeningAnnounce = null;
            }
          }
        }

        // clear / drain / dispose 在活动条挂起期间发生过：这条尝试属于旧代次。
        // 失败已经由 `speak` 的 catch 报过一次，这里只结束它 —— 不排回队首、不设
        // 退避、也不继续拿旧批次去碰清空后新入队的条目。
        if (attemptGeneration !== this.fsm.generation) {
          if (this.fsm.shouldSettleActiveDropped(
            attemptGeneration,
            attemptClearGeneration,
            attempt.failure !== null,
            deferred,
            spoke,
          )) {
            this.settleAnnounceDropped(item);
          }
          break;
        }
        if (attempt.failure !== null) {
          // 条目不能因为已经 `shift()` 过就消失：排回**队首**，下一个空窗再试。
          // 先记退避截止，再让 `finishAnnounce` 按同一时长排重试。
          this.announceRetryNotBefore = this.options.clock.now() + ANNOUNCE_QUIET_MS;
          if (!this.fsm.disposed) {
            this.queue.unshift(item);
          }
          yielded = true;
          this.options.log(`  播报    失败 → 排回队首，${ANNOUNCE_QUIET_MS} ms 后重试`);
          break;
        }
        if (deferred) {
          // 排回**队首**：前台正忙，这条只是被推迟。不要记成出过声，
          // `finishAnnounce` 看到队列非空会自己排 `ANNOUNCE_QUIET_MS` 后再试。
          this.queue.unshift(item);
          yielded = true;
          this.options.log('  播报    前台车道正忙 → 排回队首，等空窗重试');
          break;
        }
        if (mic !== undefined && !spoke) {
          // 排回**队首**：这条只是被推迟，不是被丢掉。
          this.queue.unshift(item);
          yielded = true;
          this.options.log('  播报    开麦期间用户说了一句 → 排回队首，等安静');
          break;
        }
        spokeAny = true;
        // 播报期间用户说话了：这条已经被 `cancelAnnounce` 掐断，剩下的留到下一轮结束。
        if (
          this.options.foregroundPhase() !== 'listening'
          || this.options.clock.now() - this.lastUserSpeechAt < ANNOUNCE_QUIET_MS
        ) {
          break;
        }
      }
    } finally {
      if (mic !== undefined) {
        // 整批播完关麦（与 `pet/sim/world.ts` 同一个函数）。
        closeAnnounceMic({ listenStart: mic.listenStart, call: mic.call });
      }
      this.finishAnnounce(spokeAny, yielded);
    }
  }

  /** 清空播报队列并停掉正在播的那条（敲击关播报）。 */
  clear(): void {
    if (this.fsm.disposed) {
      return;
    }
    // 先换代：正在 `speakAnnounce` 里的活动条已经出队，稍后它的结局回来时
    // 必须知道「这次尝试已经被用户作废」，不能把自己排回队列。
    this.fsm.beginClear();
    // 先摘下来再结算：活动条目早已 `shift()` 出去、正挂在 `speakAnnounce` 里，
    // 不在这个数组里 —— 它由自己的播出结局结算，这里绝不按 dropped 再记一次。
    const dropped = this.queue.splice(0, this.queue.length);
    for (const item of dropped) {
      this.settleAnnounceDropped(item);
    }
    // 活动条不在队列里，由它自己的旧代次结局结算；这里只摘引用 ——
    // 否则紧接着的 `drainUnsent()` 会把用户刚清掉的条目又回灌到离线队列。
    this.activeOpeningAnnounce = null;
    this.announceRetryNotBefore = Number.NEGATIVE_INFINITY;
    this.cancelAnnounceRetry();
    if (!this.fsm.busy) {
      this.moveTo('empty');
    }
  }

  /**
   * 设备上报佩戴状态（`null` = 未知）。
   *
   * - `false`：立刻撤掉播报重试并进入暂缓 —— 摘下后不许每 800 ms 空转定时器；
   * - `true`：撤掉静候 / 退避定时器并立刻补播（仍受对话相位与安静窗约束）；
   * - `null`：仍是未知，不松开静候窗，也不动已有定时器。
   */
  onPresenceChanged(wearing: boolean | null): void {
    if (this.fsm.disposed) {
      return;
    }
    if (wearing !== null) {
      this.presenceKnown = true;
    }
    if (wearing === false) {
      this.cancelAnnounceRetry();
      if (!this.fsm.busy && this.queue.length > 0) {
        this.moveTo('deferred');
      }
      return;
    }
    if (wearing === true) {
      this.cancelAnnounceRetry();
      void this.flush();
    }
  }

  /**
   * 取出**尚未出声**的排队 / 开麦中播报条目，供断连回灌 `announceStore`。
   *
   * 与 {@link clear} 的关键区别：断连不是用户放弃，所以只作废在途尝试、
   * **不递增**清空代次，不会触发 `onAnnounceDropped`；也绝不重置失败退避。
   * 返回顺序是「开麦中的活动条 → 排队条」，并跳过 `shouldSkipAnnounce` 命中项。
   */
  drainUnsent(): AnnounceItem[] {
    if (this.fsm.disposed) {
      return [];
    }
    this.fsm.beginDrain();
    this.cancelAnnounceRetry();
    const unsent: AnnounceItem[] = [];
    if (this.activeOpeningAnnounce !== null) {
      unsent.push(this.activeOpeningAnnounce);
      this.activeOpeningAnnounce = null;
    }
    unsent.push(...this.queue.splice(0, this.queue.length));
    const drained = unsent.filter(
      (item) => this.options.shouldSkipAnnounce?.(item) !== true,
    );
    if (!this.fsm.busy) {
      this.moveTo('empty');
    }
    return drained;
  }

  /** 断连收尾：清队、撤重试、不再排任何定时器；0 次 `dropped`。 */
  dispose(): void {
    if (this.fsm.disposed) {
      return;
    }
    this.fsm.dispose();
    this.queue.length = 0;
    this.activeOpeningAnnounce = null;
    this.announceRetryNotBefore = Number.NEGATIVE_INFINITY;
    this.cancelAnnounceRetry();
    if (!this.fsm.busy) {
      this.moveTo('empty');
    }
  }

  // ---------------------------------------------------------------- 内部

  /**
   * 走到目标相位；已经在目标相位就是无操作。
   *
   * 自环不写进迁移表：相位没变就不是一次迁移，调用方不该靠 `enter` 刷新状态。
   */
  private moveTo(next: AnnouncePhase): void {
    if (this.fsm.phase === next) {
      return;
    }
    this.fsm.enter(next);
  }

  /**
   * 佩戴门控结论：
   *
   * - `allow`：设备不声明 `presence` / 宿主没接 `isWearing`，或明确戴着，
   *   或首帧静候窗已过仍未知（按未知放行，不永久卡死）；
   * - `not_wearing`：明确摘下，暂缓一切播报；
   * - `grace`：刚建连、首帧 `presence` 还没到，先短等 `PRESENCE_GRACE_MS`。
   */
  private wearGateState(): WearGateState {
    if (!this.options.presence || this.options.isWearing === undefined) {
      return 'allow';
    }
    const wearing = this.options.isWearing();
    if (wearing === false) {
      return 'not_wearing';
    }
    if (wearing === true) {
      return 'allow';
    }
    if (
      !this.presenceKnown
      && (this.options.clock.now() - this.createdAt) < PRESENCE_GRACE_MS
    ) {
      return 'grace';
    }
    return 'allow';
  }

  /**
   * 用户还在说话 / 退避未到 / 首帧静候窗未到时，稍后再看一次播报队列。
   *
   * 同一时刻只留一个定时器；重复调用会**替换**旧的那个 —— 先排的 800 ms 空窗
   * 不能把之后更短的等待拖长，也不会因为每次入队都叫 `flush()` 就攒下
   * 几十个待触发回调。
   */
  private scheduleAnnounceRetry(ms: number): void {
    if (this.fsm.disposed) {
      return;
    }
    this.cancelAnnounceRetry();
    this.announceRetry = this.options.clock.after(Math.max(1, ms), () => {
      this.announceRetry = null;
      void this.flush();
    });
  }

  /** 撤掉尚未触发的播报重试（重复调用无副作用）。 */
  private cancelAnnounceRetry(): void {
    this.announceRetry?.();
    this.announceRetry = null;
  }

  /**
   * 一个**尚未开始**的条目被清掉。每个带 `taskId` 的条目恰好一个结算出口：
   * 优先专用的 `onAnnounceDropped`，否则退回通用 `onAnnounceSettled`。
   * 没有 `taskId` 的条目不参与 Live 结算。
   */
  private settleAnnounceDropped(item: AnnounceItem): void {
    if (item.taskId === undefined) {
      return;
    }
    const dropped = this.options.onAnnounceDropped;
    if (dropped !== undefined) {
      try {
        dropped(item);
      } catch (error) {
        this.options.log(`  播报    结算 dropped 回调异常：${errorMessage(error)}`);
      }
      return;
    }
    try {
      this.options.onAnnounceSettled?.(item, 'dropped');
    } catch (error) {
      this.options.log(`  播报    结算 dropped 回调异常：${errorMessage(error)}`);
    }
  }

  /**
   * `speakAnnounce` 抛错时的可观测出口。失败不算结算：条目还留在队首，
   * 所以这里只报错（优先 `onAnnounceFailed`，否则 `onAnnounceError`），
   * 不再额外发一个 `dropped` / `interrupted`。
   */
  private reportAnnounceFailure(item: AnnounceItem, error: unknown): void {
    const err = error instanceof Error ? error : new Error(String(error));
    this.options.log(`  播报    失败：${err.message}`);
    const failed = this.options.onAnnounceFailed;
    if (failed !== undefined) {
      try {
        failed(item, err);
      } catch (callbackError) {
        this.options.log(`  播报    失败回调异常：${errorMessage(callbackError)}`);
      }
      return;
    }
    try {
      this.options.onAnnounceError?.(item, err);
    } catch (callbackError) {
      this.options.log(`  播报    失败回调异常：${errorMessage(callbackError)}`);
    }
  }

  /**
   * 这一轮播报协程的结算。`pending` 只反映队列里还有没有货。
   *
   * 前台已经 thinking / speaking / awaiting_shot，或这一条主动让了路时，
   * 剩下的条目记成 `deferred`：那是在等空窗，不是再去占麦。摘下时不排
   * 800 ms 空转，戴回时由 `onPresenceChanged(true)` 立刻补播。
   */
  private finishAnnounce(spokeAny: boolean, yielded: boolean): void {
    const pending = this.queue.length > 0;
    const foreground = this.options.foregroundPhase();
    const foregroundBusy = foreground === 'thinking'
      || foreground === 'speaking'
      || foreground === 'awaiting_shot';
    const notWearing = pending && this.wearGateState() === 'not_wearing';
    const decision = decideAnnounceFinish({
      disposed: this.fsm.disposed,
      pending,
      notWearing,
      yielded,
      foregroundBusy,
    });

    if (decision.cancelRetry) {
      this.cancelAnnounceRetry();
    }
    this.moveTo(decision.nextPhase);
    if (decision.scheduleRetry) {
      this.scheduleAnnounceRetry(ANNOUNCE_QUIET_MS);
    }
    // `spoken: true`：播报出声算「最近出过声」，由 minGap 推迟下一次搭话（ADR-0001 §6）。
    this.options.onAnnounce?.(pending, spokeAny);
  }
}
