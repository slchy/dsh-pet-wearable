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
import type {
  DeliveryAttemptOutcome,
  PersistedAnnouncement,
} from '../announcement-outbox.ts';
import type { DeviceCall } from '../devices/primitives.ts';
import type { AttemptRef } from '../task-identity.ts';

/** 用户最后一次开口之后，要安静这么久才敢播报。 */
export const ANNOUNCE_QUIET_MS = 800;

/**
 * 声明了 `caps.presence` 的设备刚建连、尚未报出首帧 `presence`（`isWearing() === null`）时，
 * 首次播报前短等这么多毫秒，避免把放在盒子里的离线眼镜在 `t = 0` 抢跑开麦。
 */
export const PRESENCE_GRACE_MS = 500;

/** 后台播报队列默认容量上限；超限时淘汰最旧条目并按 dropped 结算。 */
export const DEFAULT_MAX_ANNOUNCE_QUEUE = 64;

/** 优先播报门控的默认纯内存 TTL 上限（防目标任务迟迟不返导致普通播报永久饿死）。 */
export const DEFAULT_PRIORITY_GATE_TTL_MS = 25_000;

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
    | 'defer_hold'
    | 'defer_not_wearing'
    | 'defer_grace'
    | 'wait_foreground'
    | 'wait_quiet'
    | 'wait_backoff'
    | 'defer_priority'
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
  /** Outbox 独立投递身份（Schema v2）。 */
  readonly announceId?: string;
  /** 关联的执行尝试源引用（支持 0 / 1 / N 源合批）。 */
  readonly sourceRefs?: readonly AttemptRef[];
  /** 后台任务标识（Pure Live 模式用于防重复回注与上下文关联） */
  readonly taskId?: string;
  /** ADR-0006 执行身份；用于关联与补播，队列去重只看 `announceId`。 */
  readonly attemptId?: string;
  /** 触发任务的用户原问（供前台汇报对齐指代） */
  readonly query?: string;
  /** 为真时必须走逐字朗读路径（如精确数字/端口/长报告），不交给对话态 Omni 自由转述 */
  readonly verbatim?: boolean;
  /** 后台任务需要用户确认的问题 */
  readonly needsConfirm?: string;
  /** 为真时表示这是部分投递续播条目，排在普通待播条目之前（仅次于未过期优先门控目标）。 */
  readonly resumeFront?: boolean;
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
  /** 话筒此刻是否允许后台播报开口（缺省视为允许） */
  readonly isFloorAvailable?: () => boolean;
  /** 后台播报队列容量上限（默认 `DEFAULT_MAX_ANNOUNCE_QUEUE`） */
  readonly maxQueue?: number;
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
  /** 统一 Outbox 结算回调（Slice 2）：所有播报出口均回报结构化 DeliveryAttemptOutcome。 */
  readonly onAnnounceOutcome?: (
    item: AnnounceItem,
    outcome: DeliveryAttemptOutcome,
  ) => PersistedAnnouncement | void;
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
 * 销毁 → 单协程互斥 → 空队列 → 用户暂停（hold）→ 明确摘下 → 首帧静候 → 前台没在听 →
 * 话筒被占 → 用户还没安静够 → 失败退避 → 优先门控未命中 → 可以开播。
 *
 * 佩戴门控必须排在通知宠物 / 开麦之前：否则会先 `onAnnounce(true, false)`
 * 让宠物让位、甚至对盒子里的眼镜 `listen.start`，然后才发现不该说。
 */
export function decideAnnounceFlush(input: {
  readonly disposed: boolean;
  readonly phase: AnnouncePhase;
  readonly queueLength: number;
  readonly hold?: boolean;
  readonly wearGate: WearGateState;
  readonly graceRemainingMs: number;
  readonly foregroundListening: boolean;
  readonly floorAvailable?: boolean;
  readonly quietRemainingMs: number;
  readonly backoffRemainingMs: number;
  readonly priorityRemainingMs?: number;
  readonly headMatchesPriority?: boolean;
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
  if (input.hold === true) {
    // 用户暂停：不开麦、不排定时器；队列原样留着，解除 hold 后再按序播。
    return { action: 'defer_hold', nextPhase: 'deferred', cancelRetry: true };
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
  if (input.floorAvailable === false) {
    // 话筒被宠物 / 前台占着：这不是靠时间来解的，不排重试；放麦时
    // `AppSession` 的释放微任务会再叫一次 flush。相位落 `deferred`。
    return { action: 'wait_foreground', nextPhase: 'deferred' };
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
  const priorityRemainingMs = input.priorityRemainingMs ?? 0;
  if (priorityRemainingMs > 0 && input.headMatchesPriority !== true) {
    // 纯内存优先门控：目标尚未到队首，普通播报先让路。等到 TTL 到点或目标
    // 入队 / 被提升到队首后，下一次 flush 会自然放行；绝不抢占在播的句子。
    return {
      action: 'defer_priority',
      nextPhase: 'deferred',
      retryMs: Math.max(1, priorityRemainingMs),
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
  readonly hold?: boolean;
  readonly yielded: boolean;
  readonly foregroundBusy: boolean;
}): AnnounceFinishDecision {
  if (!input.pending) {
    return { nextPhase: 'empty', scheduleRetry: false, cancelRetry: false };
  }
  const restPhase: AnnouncePhase = input.yielded || input.foregroundBusy
    ? 'deferred'
    : 'queued';
  if (input.notWearing || input.hold === true) {
    // 摘下或用户暂停：都不排 800 ms 空转。戴回由 `onPresenceChanged(true)` 立刻补播；
    // 解除 hold 由 `setHold(false)` 再 flush。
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
 * 已出队、但尚未确认出声的一条尝试（`opening_mic` 或 `await speakAnnounce`
 * 期间）的内部记录。
 *
 * `pendingReenqueue` 是 S3.1 的单槽续播：同一 `announceId` 的 Outbox 条目在
 * 本条在途期间被同步迁回 `pending` 时，先暂存在这里（最新一条覆盖旧值），
 * 等本条正常 `'spoken'` 结算后由 `flush()` 排回队首。`clear()` / `dispose()` /
 * `drainUnsent()` 推进代次或丢弃活动条后，该槽随记录一起作废，绝不复活。
 */
interface ActiveAnnounceAttempt {
  readonly item: AnnounceItem;
  drained: boolean;
  pendingReenqueue: AnnounceItem | null;
}

/**
 * 播报队列的唯一执行者。
 *
 * 一个实例只有一条播报协程：相位是 `opening_mic` / `speaking` 时所有重入都
 * 直接 noop；队列只是货，相位才是「现在在干什么」。活动条目在开麦前就
 * `shift()` 出队，兼容取回只能从 {@link AnnounceScheduler.drainUnsent} 拿到。
 */
export class AnnounceScheduler {
  private readonly options: AnnounceSchedulerOptions;
  private readonly fsm = new AnnounceFsm();
  private readonly queue: AnnounceItem[] = [];
  /** 本会话建立时刻：首帧 `presence` 未到时的静候窗从这里起算。 */
  private readonly createdAt: number;
  /** 队列硬上限（至少 1）：超限时淘汰队首最旧条目并按 `dropped` 结算。 */
  private readonly maxQueue: number;
  /** 是否收到过设备明确上报的佩戴状态；`null`（未知）不算。 */
  private presenceKnown = false;
  /**
   * 已经取出、但**尚未确认出声**的那一条尝试（`opening_mic` 或 `await speakAnnounce`
   * 期间）。`drained` 记录该条是否已被 `drainUnsent()` 交给旧兼容取回，避免后续
   * `clear()` 误把它按 `dropped` 再结算一次；`pendingReenqueue` 是 S3.1 的
   * 同 `announceId` 续播单槽（不占队列、不计 `pendingCount`）。
   */
  private activeAttempt: ActiveAnnounceAttempt | null = null;
  /** 是否已经向 `onAnnounce(true, ...)` 发过「有货」信号（非忙态 `clear()` 据此释放）。 */
  private announceSignaled = false;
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
  /** 用户暂停播报的内存标志；不写 Outbox / 账本，也没有超时。 */
  private hold = false;
  /**
   * 纯内存优先门控：目标任务尚未入队时，普通播报最多等它到 `expiresAtMs`。
   * 绝不写入 Outbox / WAL / 账本 —— 断连即随实例消失。
   */
  private pinnedPriority: { readonly taskId: string; readonly expiresAtMs: number } | null = null;
  /**
   * 最近一次被提升的目标任务 ID。队列溢出时保护「当前优先目标」（未到期 pin 优先，
   * 否则取刚在队内提首的该目标）不被误淘汰；历史已过期的提升不参与保护。
   */
  private lastPromotedTaskId: string | null = null;

  constructor(options: AnnounceSchedulerOptions) {
    this.options = options;
    this.createdAt = options.clock.now();
    // 0 / 负数都钳到 1：队列至少要能放下刚入队的那一条。
    this.maxQueue = Math.max(1, Math.floor(options.maxQueue ?? DEFAULT_MAX_ANNOUNCE_QUEUE));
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
    // S4.3：投递身份按 `announceId` 去重；同一 task/attempt 的不同播报是 1:N，
    // 必须都允许入队。无 `announceId` 的 legacy 条目不做去重（无法安全判定重复）。
    if (item.announceId !== undefined && item.announceId !== '') {
      // S3.1 第一步：队列里已有同一身份。续播条目允许用最新剩余正文覆盖旧队内
      // 条目并前移；普通重复入队仍严格忽略，绝不重复入队。
      const existingIndex = this.queue.findIndex(
        (entry) => entry.announceId === item.announceId,
      );
      if (existingIndex >= 0) {
        if (item.resumeFront === true) {
          this.queue.splice(existingIndex, 1);
        } else {
          this.options.log(`  播报    重复 announceId 已在播或排队，忽略 ${item.announceId}`);
          return;
        }
      }
      // S3.1 第二步：在途同身份。Outbox 把部分投递迁回 `pending` 后会同步重入，
      // 接入了 `shouldSkipAnnounce` 的调用方允许单槽暂存，等本条正常结算后回灌；
      // 未接的旧调用方保持原去重忽略。
      const active = this.activeAttempt;
      if (active !== null && active.item.announceId === item.announceId) {
        if (this.options.shouldSkipAnnounce === undefined) {
          this.options.log(`  播报    重复 announceId 已在播或排队，忽略 ${item.announceId}`);
          return;
        }
        // 最新覆盖旧值：不入队、不改 `pendingCount`、不触发 `flush`。是否重播由
        // 本条结算时再问一次 `shouldSkipAnnounce`（已 delivered / dismissed 则丢弃）。
        active.pendingReenqueue = item;
        this.options.log('  播报    在途同一 announceId 续播暂存，待本条结算后排回队首');
        return;
      }
    }
    const now = this.options.clock.now();
    const priorityRemaining = this.activePriorityRemainingMs(now);
    if (
      priorityRemaining > 0
      && this.pinnedPriority !== null
      && this.itemMatchesTaskId(item, this.pinnedPriority.taskId)
    ) {
      // 目标任务的 1:N 播报：插到队首所有同 taskId 条目之后、全部普通条目之前。
      // 必须先抢在普通条之前，否则目标到了也会被前面排队的汇报拖到 TTL 之后。
      const pinnedTaskId = this.pinnedPriority.taskId;
      let insertAt = 0;
      while (
        insertAt < this.queue.length
        && this.itemMatchesTaskId(this.queue[insertAt]!, pinnedTaskId)
      ) {
        insertAt += 1;
      }
      this.queue.splice(insertAt, 0, item);
    } else if (item.resumeFront === true) {
      // U4-S5：部分投递续播条目排在全部普通待播条目之前。有未过期优先门控时
      // 只让到优先目标前缀之后；否则严格插到 index 0（后到的续播项居首）。
      let insertAt = 0;
      if (priorityRemaining > 0 && this.pinnedPriority !== null) {
        const pinnedTaskId = this.pinnedPriority.taskId;
        while (
          insertAt < this.queue.length
          && this.itemMatchesTaskId(this.queue[insertAt]!, pinnedTaskId)
        ) {
          insertAt += 1;
        }
      }
      this.queue.splice(insertAt, 0, item);
    } else {
      this.queue.push(item);
    }
    this.trimQueueToLimit();
    if (this.wearGateState() !== 'allow') {
      // 明确摘下或首帧静候窗内：直接落进 deferred，不先翻成 queued，
      // 也不提前 onAnnounce(true, false) 让宠物让位（戴回或静候期满进入 flush 再通知）。
      if (!this.fsm.busy) {
        this.moveTo('deferred');
      }
      void this.flush();
      return;
    }
    const headItem = this.queue[0];
    if (
      priorityRemaining > 0
      && this.pinnedPriority !== null
      && headItem !== undefined
      && !this.itemMatchesTaskId(headItem, this.pinnedPriority.taskId)
    ) {
      // 队首被未过期的优先门控挡住：绝不提前 `onAnnounce(true, false)` 占话筒。
      // 落 deferred 并按剩余 TTL 排重试；目标入队或 TTL 到点后 flush 会再通知。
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
    this.notifyAnnounce(true, false);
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
    const headItem = this.queue[0];
    const decision = decideAnnounceFlush({
      disposed: this.fsm.disposed,
      phase: this.fsm.phase,
      queueLength: this.queue.length,
      hold: this.hold,
      wearGate: this.wearGateState(),
      graceRemainingMs: Math.max(0, PRESENCE_GRACE_MS - (now - this.createdAt)),
      foregroundListening: this.options.foregroundPhase() === 'listening',
      floorAvailable: this.options.isFloorAvailable?.() ?? true,
      quietRemainingMs: Math.max(0, ANNOUNCE_QUIET_MS - (now - this.lastUserSpeechAt)),
      backoffRemainingMs: Math.max(0, this.announceRetryNotBefore - now),
      priorityRemainingMs: this.activePriorityRemainingMs(now),
      headMatchesPriority: this.pinnedPriority !== null
        && headItem !== undefined
        && this.itemMatchesTaskId(headItem, this.pinnedPriority.taskId),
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
      case 'defer_hold':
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
      case 'defer_priority':
        this.moveTo(decision.nextPhase);
        // 此前入队时可能已发过 `onAnnounce(true, false)` 占麦；进入优先暂缓必须释放话筒。
        if (this.announceSignaled) {
          this.notifyAnnounce(false, false);
        }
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
      // 目标被跳过且不再有同 taskId 待播项：立刻解除门控，别让后续普通条
      // 陪它饿到 TTL。
      this.clearPriorityIfTargetExhausted(head);
    }
    if (this.queue.length === 0) {
      // 队首在 `shouldSkipAnnounce` 下被整队跳光：入队时已经用
      // `onAnnounce(true, false)` 占下了 announce 话筒所有权，这里必须补一次
      // 释放，否则 `FloorArbiter` 会一直认为播报还在持麦，饿死后续主动搭话。
      // 先从相位上落回空态，再释放信号；若从未发过待播通知则不多发。
      this.moveTo('empty');
      if (this.announceSignaled) {
        this.notifyAnnounce(false, false);
      }
      return;
    }

    const mic = this.options.announceMic;
    const startPhase: AnnouncePhase = mic === undefined ? 'speaking' : 'opening_mic';
    this.moveTo(startPhase);

    // 真的出声过没有 —— `onAnnounce` 的第二个参数是「刚出过声」，跳过的不算。
    let spokeAny = false;
    /** 这一条被排回队首（车道忙或开麦时用户说了一句），不是被丢掉。 */
    let yielded = false;
    /** 批循环是否因优先门控主动让出（用于收尾时检测门控是否恰已过期，避免多余 800 ms 等待）。 */
    let yieldedForPriority = false;
    // 播报占的是 `announce`，不是 `reply`：它是后台汇报，不是对话层的一轮。
    this.notifyAnnounce(true, false);

    try {
      while (this.queue.length > 0) {
        // 批内出现新的未到期优先意图：当前句播完就立刻让出，等目标到达。
        if (
          this.activePriorityRemainingMs(this.options.clock.now()) > 0
          && this.pinnedPriority !== null
          && !this.itemMatchesTaskId(this.queue[0]!, this.pinnedPriority.taskId)
        ) {
          yielded = true;
          yieldedForPriority = true;
          break;
        }
        const item = this.queue.shift();
        if (item === undefined) {
          break;
        }
        // 批内前后条各自独立：前一条开麦 / 出声期间，这一条可能刚被前台代播。
        if (this.options.shouldSkipAnnounce?.(item) === true) {
          this.clearPriorityIfTargetExhausted(item);
          continue;
        }
        // 开麦 / 出声期间被摘下：这条还没出声，排回队首，等戴回再续播。
        if (this.wearGateState() === 'not_wearing') {
          this.requeueAtHead(item);
          yielded = true;
          break;
        }
        // 批内用户按了暂停：这条还没开始，排回队首，等解除 hold 再按序播。
        if (this.hold) {
          this.requeueAtHead(item);
          yielded = true;
          break;
        }
        // 批内话筒被宠物 / 前台拿走了：这条还没开始，排回队首等空窗。
        // 不排 800 ms 重试 —— `AppSession` 在放麦的微任务里会再叫一次 flush。
        if (this.options.isFloorAvailable?.() === false) {
          this.requeueAtHead(item);
          yielded = true;
          break;
        }

        /** 这条尝试出生时的播报代次；clear / drain / dispose 之后它就不许再回队。 */
        const attemptGeneration = this.fsm.generation;
        /** 仅跟踪用户主动 `clear()`；`dispose()` / `drainUnsent()` 不递增它。 */
        const attemptClearGeneration = this.fsm.clearGeneration;
        const attemptRecord: ActiveAnnounceAttempt = {
          item,
          drained: false,
          pendingReenqueue: null,
        };
        // `deferred` 由 `speak` 在 `'defer'` 时置位；两条开麦分支共用后面的结算。
        let deferred = false;
        /** `speakAnnounce` 抛出的错误。失败不等于结算：条目还要排回队首。 */
        const attempt: { failure: Error | null } = { failure: null };
        const allowTts = this.options.allowTtsFallback !== false;
        const speak = async (text: string): Promise<void> => {
          this.moveTo('speaking');
          let viaFallback = false;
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
              // 已确认出声：在途槽可以放手（后续 dropped 判定以 `spoke` 为准）。
              this.clearActiveUnconfirmed(attemptRecord);
              return;
            }
            if (outcome === 'defer') {
              // 先记 deferred：若期间 `clear()` 过，这条仍按未出声结算 dropped。
              deferred = true;
              return;
            }
            // 'fallback' → 落到下面的过期与话筒重检，再决定是否推迟或降级。
            viaFallback = true;
          }
          // 直接出声（无 `speakAnnounce` 或 verbatim）或回落后即将出声：先重检代次。
          // clear / drain / dispose 之后旧尝试绝不许复活 fallback 或文字输出。
          if (this.fsm.disposed || attemptGeneration !== this.fsm.generation) {
            spoke = false;
            return;
          }
          // `speakAnnounce` 异步返回 `'fallback'` 期间，前台 / 宠物 / 佩戴 / 暂停 /
          // 用户最近开口静默窗可能已变化：此时必须让路排回队首，绝不在用户刚说完
          // 或持麦时硬开外部 TTS / 降级文字。
          if (
            viaFallback
            && (
              this.options.foregroundPhase() !== 'listening'
              || this.options.isFloorAvailable?.() === false
              || this.wearGateState() === 'not_wearing'
              || this.hold
              || this.options.clock.now() - this.lastUserSpeechAt < ANNOUNCE_QUIET_MS
            )
          ) {
            deferred = true;
            return;
          }
          // 校验通过、马上要真的出声：从此不再算「未确认在途」。
          this.clearActiveUnconfirmed(attemptRecord);
          if (!allowTts) {
            this.options.log(viaFallback
              ? '  播报    live 路径禁用外部 TTS，仅展示文字不降级朗读'
              : '  播报    live 路径禁用外部 TTS，跳过外部合成');
            this.options.emitAnnounceText(text, item.emotion);
            // 只展示文字不算播完：保留全文作为未完部分，供 Outbox 记入前台注记。
            // 先结算 Outbox，再通知旧回调；旧回调抛错也不会漏结算。
            this.emitAnnounceOutcome(item, {
              kind: 'interrupted',
              progress: 'substantial',
              remainingText: item.speech,
            });
            this.options.onFallbackAnnounceSpoken?.(item, true);
            return;
          }
          try {
            await this.options.speakCanned(text, item.emotion);
          } catch (error) {
            // 同 `speakAnnounce`：兜住异常、记录失败并让外层排回队首；
            // 失败后不补 `onFallbackAnnounceSpoken`，也不漏出 unhandledRejection。
            attempt.failure = error instanceof Error ? error : new Error(String(error));
            this.reportAnnounceFailure(item, attempt.failure);
            return;
          }
          // `speakCanned` 期间若已被 clear / drain / dispose，则不得再回注完成历史。
          if (this.fsm.disposed || attemptGeneration !== this.fsm.generation) {
            // 早退跳过了下面的 Outbox 结算，必须清掉「已出声」标记：外层据此
            // 区分用户 clear（记 dismissed）与 dispose / drain（保持 pending）。
            spoke = false;
            return;
          }
          const interrupted = this.options.foregroundPhase() !== 'listening'
            || this.options.clock.now() - this.lastUserSpeechAt < ANNOUNCE_QUIET_MS;
          // 外部 TTS 口没有逐字进度：播完记 spoken，被插话打断只记早段（可补播）。
          // 先结算 Outbox，再通知旧回调；旧回调抛错也不会漏结算。
          const updated = this.emitAnnounceOutcome(
            item,
            interrupted
              ? { kind: 'interrupted', progress: 'early' }
              : { kind: 'spoken' },
          );
          if (interrupted && updated?.status === 'pending') {
            // 早段打断且未超早段重试上限：与 Live 路径保持一致，排回队首在下个安静窗
            // 自动重播，且跳过 onFallbackAnnounceSpoken 避免重复回写 Outbox 造成
            // 早段计数翻倍。
            deferred = true;
            return;
          }
          this.options.onFallbackAnnounceSpoken?.(item, interrupted);
        };

        // 开麦这一段是异步的（最长 1.5 s），期间的整句记录用来判断要不要让路。
        const mark = this.options.clock.now();
        let spoke = true;
        // 取出就算在途：断连回灌在 `opening_mic` 与 `await speakAnnounce` 期间
        // 必须能取回这条，不能只在开麦窗口里认领。
        this.activeAttempt = attemptRecord;
        try {
          if (mic === undefined) {
            this.moveTo('speaking');
            await speak(item.speech);
          } else {
            this.moveTo('opening_mic');
            // 设备能开麦就先开：播报一开口就能被插话（ADR-0001 §6）。超时照播。
            const result = await speakAnnouncement(item.speech, {
              listenStart: mic.listenStart,
              micOpenTimeoutMs: mic.micOpenTimeoutMs,
              listenMs: mic.listenMs,
              call: mic.call,
              awaitMicOpen: mic.awaitMicOpen,
              // 开麦窗口里用户说了一整句就不念了。只看 `sentence` / `utterance`：
              // 一个语气词的 partial 不值得把汇报再推后一轮；同时重检未 dispose、
              // 仍在 listening、佩戴没被摘下、话筒还在自己手里。代次也在这里核对：
              // 开麦最长 1.5 s，期间用户可能已经 clear 了整队。
              shouldSpeak: () => !this.fsm.disposed
                && attemptGeneration === this.fsm.generation
                && this.options.isFloorAvailable?.() !== false
                && this.wearGateState() !== 'not_wearing'
                && this.options.foregroundPhase() === 'listening'
                && !this.hold
                && this.lastUserSentenceAt <= mark,
              speak,
            });
            // `speak()` 判定过期时已把 `spoke` 置 false，不能被上层的 true 覆盖。
            if (spoke) {
              spoke = result.spoke;
            }
          }
        } finally {
          // 这条尝试结束（含让路 / 超时 / 抛错）：在途槽让开。
          this.clearActiveUnconfirmed(attemptRecord);
        }

        // clear / drain / dispose 在活动条挂起期间发生过：这条尝试属于旧代次。
        // 失败已经由 `speak` 的 catch 报过一次；若已由 `drainUnsent()` 兼容取回，
        // 则即使后续又调用了 `clear()` 也不得补结算为 `dropped`。
        if (attemptGeneration !== this.fsm.generation) {
          if (
            !attemptRecord.drained
            && this.fsm.shouldSettleActiveDropped(
              attemptGeneration,
              attemptClearGeneration,
              attempt.failure !== null,
              deferred,
              spoke,
            )
          ) {
            this.settleAnnounceDismissed(item, 'cleared');
          }
          break;
        }
        if (attempt.failure !== null) {
          // 条目不能因为已经 `shift()` 过就消失：排回**队首**，下一个空窗再试。
          // 先记退避截止，再让 `finishAnnounce` 按同一时长排重试。
          this.announceRetryNotBefore = this.options.clock.now() + ANNOUNCE_QUIET_MS;
          if (!this.fsm.disposed) {
            this.requeueAtHead(item);
          }
          yielded = true;
          this.options.log(`  播报    失败 → 排回队首，${ANNOUNCE_QUIET_MS} ms 后重试`);
          break;
        }
        if (deferred) {
          // 排回**队首**：前台正忙或用户暂停，这条只是被推迟。不要记成出过声，
          // `finishAnnounce` 看到队列非空会按 hold / 空窗决定是否排重试。
          this.requeueAtHead(item);
          yielded = true;
          this.options.log(
            this.hold
              ? '  播报    用户暂停 → 排回队首，等待继续'
              : '  播报    前台车道正忙 → 排回队首，等空窗重试',
          );
          break;
        }
        if (mic !== undefined && !spoke) {
          // 排回**队首**：这条只是被推迟，不是被丢掉。
          this.requeueAtHead(item);
          yielded = true;
          this.options.log(
            this.hold
              ? '  播报    开麦期间用户暂停 → 排回队首，等待继续'
              : '  播报    开麦期间用户说了一句 → 排回队首，等安静',
          );
          break;
        }
        spokeAny = true;
        // S3.1/S3.2：本条已正常出声并越过「代次失配 / 失败 / deferred / 开麦未
        // 开口」四个提前退出分支，才允许把在途期间的续播单槽回灌。先回灌再清
        // 优先门控：续播属于同一目标，不能让门控在它前面提前放行。
        const pendingReenqueue = attemptRecord.pendingReenqueue;
        if (pendingReenqueue !== null) {
          attemptRecord.pendingReenqueue = null;
          // S3.2：`shouldSkipAnnounce` 回调可能同步重入 `enqueue()`，把同一
          // `announceId` 的新版本写进队列。入队前后都要看队列，避免旧版本
          // 再排回队首造成同 ID 双播。
          const pendingAnnounceId = pendingReenqueue.announceId;
          const hasSameIdInQueue = (): boolean => pendingAnnounceId !== undefined
            && pendingAnnounceId !== ''
            && this.queue.some((entry) => entry.announceId === pendingAnnounceId);
          if (hasSameIdInQueue()) {
            this.options.log(`  播报    队列已有同 announceId 的更新条目，丢弃旧在途续播 ${pendingAnnounceId ?? ''}`);
          } else {
            const skip = this.options.shouldSkipAnnounce?.(pendingReenqueue) === true;
            if (this.fsm.disposed || attemptGeneration !== this.fsm.generation) {
              // `shouldSkipAnnounce` 回调同步触发了 clear / drain / dispose：代次已变，
              // 丢弃暂存并立即退出当前批循环，避免复活已失效播报（S3.3）。
              break;
            }
            if (skip) {
              // Outbox 已 delivered / dismissed：在途重复入队，静默丢弃不重播。
              this.options.log(`  播报    在途续播已结算，丢弃 ${pendingReenqueue.announceId ?? ''}`);
            } else if (hasSameIdInQueue()) {
              // 回调自身重入写入了更新的同 ID 条目：旧单槽丢弃，让新版正常播。
              this.options.log(`  播报    在途续播已被队列内更新条目取代，丢弃 ${pendingAnnounceId ?? ''}`);
            } else {
              this.requeueAtHead(pendingReenqueue);
              this.options.log('  播报    在途续播已排回队首，等待后续批循环 / 安静窗重试');
            }
          }
        }
        // 目标已正常播完、队列里也没有同 taskId 待播项：立刻放行门控，
        // 让同批排在后面的普通条目紧接着 FIFO 连播。
        this.clearPriorityIfTargetExhausted(item);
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
      this.finishAnnounce(spokeAny, yielded, yieldedForPriority);
    }
  }

  /** In-memory announcement hold (pause). No outbox / ledger writes, no timeout. */
  setHold(on: boolean, why: string): void {
    if (this.hold === on) {
      return;
    }
    this.hold = on;
    if (on) {
      // 撤掉已排的安静窗 / 退避重试；队列原样留着。
      this.cancelAnnounceRetry();
      if (!this.fsm.busy && this.queue.length > 0) {
        this.moveTo('deferred');
      }
      this.options.log(`  播报    暂停播报（${why}）`);
      return;
    }
    this.options.log(`  播报    解除暂停（${why}）`);
    // 仍受相位与安静窗约束：flush 自己决定现在能不能开口。
    void this.flush();
  }

  /** Whether the in-memory announcement hold is set. */
  isHeld(): boolean {
    return this.hold;
  }

  /** 纯内存提升指定后台任务的播报优先级（绝不落盘，绝不抢占正在播报的句子）。 */
  promote(taskId: string, ttlMs = DEFAULT_PRIORITY_GATE_TTL_MS): boolean {
    if (this.fsm.disposed || taskId.trim() === '') {
      return false;
    }
    const id = taskId.trim();
    const boundedTtl = Number.isFinite(ttlMs)
      ? Math.max(1, Math.floor(ttlMs))
      : DEFAULT_PRIORITY_GATE_TTL_MS;
    // 正在播的就是目标：确认提升，但绝不抢占 / 不重复播这一句。
    if (
      this.activeAttempt !== null
      && this.itemMatchesTaskId(this.activeAttempt.item, id)
    ) {
      this.pinnedPriority = null;
      this.lastPromotedTaskId = id;
      return true;
    }
    const matches = this.queue.filter((entry) => this.itemMatchesTaskId(entry, id));
    if (matches.length > 0) {
      // 稳定重排：匹配项之间、非匹配项之间都保持原相对顺序。
      const rest = this.queue.filter((entry) => !this.itemMatchesTaskId(entry, id));
      this.queue.length = 0;
      this.queue.push(...matches, ...rest);
      // 目标已经到队首，不再需要阻滞门控；若正忙，flush 自然 noop，等当前句播完。
      this.pinnedPriority = null;
      this.lastPromotedTaskId = id;
      void this.flush();
      return true;
    }
    // 目标尚未入队：只钉一个纯内存 TTL，到点自动放行普通播报。
    this.pinnedPriority = {
      taskId: id,
      expiresAtMs: this.options.clock.now() + boundedTtl,
    };
    this.lastPromotedTaskId = id;
    if (!this.fsm.busy && this.queue.length > 0) {
      // 让已在排队的普通条目立即落入 deferred，并按剩余 TTL 排精准重试；
      // 不抢占正在 speaking / opening_mic 的句子。
      void this.flush();
    }
    return true;
  }

  /** 释放纯内存播报优先级门控；传入 `taskId` 时仅释放匹配项。 */
  releasePriority(taskId?: string): void {
    const filter = taskId?.trim() ?? '';
    if (filter === '' || this.lastPromotedTaskId === filter) {
      this.lastPromotedTaskId = null;
    }
    if (this.pinnedPriority === null) {
      return;
    }
    if (filter !== '' && this.pinnedPriority.taskId !== filter) {
      return;
    }
    this.pinnedPriority = null;
    if (!this.fsm.disposed) {
      this.cancelAnnounceRetry();
      void this.flush();
    }
  }

  /** 当前生效的纯内存优先门控目标任务 ID（无门控或已过期时为 `null`）。 */
  get pinnedPriorityTaskId(): string | null {
    return this.activePriorityRemainingMs(this.options.clock.now()) > 0
      ? this.pinnedPriority!.taskId
      : null;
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
      this.settleAnnounceDismissed(item, 'cleared');
    }
    // 活动条不在队列里，由它自己的旧代次结局结算；这里只摘引用 ——
    // 否则后续兼容取回会把用户刚清掉的条目又交出去。
    this.activeAttempt = null;
    this.announceRetryNotBefore = Number.NEGATIVE_INFINITY;
    this.hold = false;
    this.pinnedPriority = null;
    this.lastPromotedTaskId = null;
    this.cancelAnnounceRetry();
    if (!this.fsm.busy) {
      this.moveTo('empty');
      if (this.announceSignaled) {
        // 非忙态没有 `finishAnnounce` 来收尾：必须在这里同步释放话筒与
        // `announcePending`。忙态保持原样，由该条迟到的结局统一通知。
        this.notifyAnnounce(false, false);
      }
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
   * 取出**尚未出声**的排队 / 开麦中播报条目，供兼容调用方取回。
   *
   * Slice 2 的断连补播不再走这里：未出声条目直接留在 `outbox` 为 `pending`，
   * 重连时由 `VoiceConnection.start()` 读取。本方法保留给旧测试 / 旧宿主。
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
    // 在途槽覆盖 `opening_mic` 与 `await speakAnnounce`；取回顺序在排队条之前。
    if (this.activeAttempt !== null) {
      this.activeAttempt.drained = true;
      unsent.push(this.activeAttempt.item);
      this.activeAttempt = null;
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
    this.activeAttempt = null;
    // 断连收尾不再发新的播报信号；先清标记，迟到的结局也不会再释放一次。
    this.announceSignaled = false;
    this.announceRetryNotBefore = Number.NEGATIVE_INFINITY;
    this.pinnedPriority = null;
    this.lastPromotedTaskId = null;
    this.cancelAnnounceRetry();
    // 无条件收敛：即使正处在 `opening_mic` / `speaking`，`phase` 与 `busy`
    // 也必须同步落到空态（`DialogRuntime.idle` 不等迟到的结局）。
    this.moveTo('empty');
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
   * 条目是否属于某个后台任务：要么顶层 `taskId` 相同，要么任一源引用相同。
   * 两侧都先 `trim`，避免调用方传进来的空白把匹配弄丢。
   */
  private itemMatchesTaskId(item: AnnounceItem, taskId: string): boolean {
    const id = taskId.trim();
    if (item.taskId?.trim() === id) {
      return true;
    }
    return item.sourceRefs?.some((ref) => ref.taskId.trim() === id) === true;
  }

  /**
   * 未过期优先门控的剩余时间；没有门控或已到点返回 0。
   * 到点即清 pin，保证 TTL 之后普通播报一定放行（零饿死）。
   */
  private activePriorityRemainingMs(now: number): number {
    if (this.pinnedPriority === null) {
      return 0;
    }
    if (now >= this.pinnedPriority.expiresAtMs) {
      this.pinnedPriority = null;
      return 0;
    }
    return this.pinnedPriority.expiresAtMs - now;
  }

  /**
   * 目标条目（被跳过或刚播完）离开队列后，若不再有同 `taskId` 待播项，
   * 立刻解除门控 —— 否则后面的普通播报要陪等到 TTL。
   */
  private clearPriorityIfTargetExhausted(item: AnnounceItem): void {
    const pin = this.pinnedPriority;
    if (
      pin !== null
      && this.itemMatchesTaskId(item, pin.taskId)
      && !this.queue.some((entry) => this.itemMatchesTaskId(entry, pin.taskId))
    ) {
      this.pinnedPriority = null;
    }
    if (
      this.lastPromotedTaskId !== null
      && this.itemMatchesTaskId(item, this.lastPromotedTaskId)
      && !this.queue.some((entry) => this.itemMatchesTaskId(entry, this.lastPromotedTaskId!))
    ) {
      this.lastPromotedTaskId = null;
    }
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
   * 队列有界：断连 / 长时间未佩戴 / 退避回插时都不能超过 `maxQueue`。
   * 超限时优先淘汰最旧的普通条目，绝不先动当前优先目标或 `resumeFront` 续播项；
   * 全队皆受保护时淘汰最旧的非优先目标续播项，最后才兜底淘汰队尾。
   * 淘汰按「尚未开始」结算（`taskId` 恰好一次 dropped）。
   */
  private trimQueueToLimit(): void {
    while (this.queue.length > this.maxQueue) {
      const protectedTaskId = this.activePriorityRemainingMs(this.options.clock.now()) > 0
        ? (this.pinnedPriority?.taskId ?? null)
        : this.lastPromotedTaskId;
      // 溢出淘汰只保护当前优先目标与续播条目，历史旧提升不阻挡淘汰最旧普通项。
      const isProtected = (entry: AnnounceItem): boolean =>
        (protectedTaskId !== null && this.itemMatchesTaskId(entry, protectedTaskId))
        || entry.resumeFront === true;
      let candidate = this.queue.findIndex((entry) => !isProtected(entry));
      if (candidate < 0) {
        // 全队皆受保护：优先淘汰最旧的非优先目标续播项，保住刚插在最前的续播条
        // 与优先目标（ES2022 lib 没有 `findLastIndex`，从尾部手写）。
        for (let index = this.queue.length - 1; index >= 0; index -= 1) {
          const entry = this.queue[index];
          if (entry === undefined || entry.resumeFront !== true) continue;
          if (protectedTaskId !== null && this.itemMatchesTaskId(entry, protectedTaskId)) {
            continue;
          }
          candidate = index;
          break;
        }
      }
      if (candidate < 0) candidate = this.queue.length - 1;
      const evicted = this.queue.splice(candidate, 1)[0];
      if (evicted === undefined) {
        break;
      }
      this.options.log(`  播报    队列超过上限 ${this.maxQueue}，淘汰最旧条目`);
      // `announceId` 已在入队时排重，淘汰的这条就是唯一副本；按 Outbox 的
      // `dismissed` 结算，重连时不会再把被淘汰的旧播报补回来。
      this.settleAnnounceDismissed(evicted, 'queue_overflow');
    }
  }

  /**
   * 将未出声条目排回队首，同时维持 `queue.length <= maxQueue` 硬上限。
   * 若队首已有匹配当前未过期优先门控的目标条目，普通条目必须插在优先前缀之后，
   * 绝不能挡住刚到达的优先目标。
   */
  private requeueAtHead(item: AnnounceItem): void {
    const activePin = this.activePriorityRemainingMs(this.options.clock.now()) > 0
      ? this.pinnedPriority
      : null;
    if (activePin !== null && !this.itemMatchesTaskId(item, activePin.taskId)) {
      let insertAt = 0;
      while (
        insertAt < this.queue.length
        && this.itemMatchesTaskId(this.queue[insertAt]!, activePin.taskId)
      ) {
        insertAt += 1;
      }
      this.queue.splice(insertAt, 0, item);
    } else {
      this.queue.unshift(item);
    }
    this.trimQueueToLimit();
  }

  /**
   * 这条尝试已经确认要出声 / 确认出过声：它不再是「未确认在途」。
   * 只清自己那一槽，避免迟到的旧尝试误伤新入队的条目。
   */
  private clearActiveUnconfirmed(record: ActiveAnnounceAttempt): void {
    if (this.activeAttempt === record) {
      this.activeAttempt = null;
    }
  }

  /**
   * `onAnnounce` 的唯一出口：同时维护「是否已发出待播信号」。
   * `clear()` 在非忙态据此补一次 `(false, false)`，把话筒与宠物 `announcePending`
   * 同步放掉；`finishAnnounce` 与入队 / 开播共用这一份标记。
   */
  private notifyAnnounce(pending: boolean, spoken: boolean): void {
    this.announceSignaled = pending;
    this.options.onAnnounce?.(pending, spoken);
  }

  /**
   * 一个**尚未开始**的条目被清掉。所有条目（含 0 源系统播报）都先经
   * `onAnnounceOutcome` 记 `dismissed`；带 `taskId` 的再按既有兼容口结算一次：
   * 优先专用的 `onAnnounceDropped`，否则退回通用 `onAnnounceSettled('dropped')`。
   * 没有 `taskId` 的条目不参与 Live 结算。
   */
  private settleAnnounceDismissed(
    item: AnnounceItem,
    reason: 'cleared' | 'queue_overflow',
  ): void {
    this.emitAnnounceOutcome(item, { kind: 'dismissed', reason });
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

  /** 统一 Outbox 结算出口；回调异常只记日志，绝不让播报协程因此中断。 */
  private emitAnnounceOutcome(
    item: AnnounceItem,
    outcome: DeliveryAttemptOutcome,
  ): PersistedAnnouncement | undefined {
    if (this.options.onAnnounceOutcome === undefined) {
      return undefined;
    }
    try {
      // 回调声明为 `PersistedAnnouncement | void`：void 只表示「没有回写记录」，
      // 统一折成 undefined，调用方据此判断 Outbox 是否仍为 pending。
      return this.options.onAnnounceOutcome(item, outcome) ?? undefined;
    } catch (error) {
      this.options.log(`  播报    Outbox 结算回调异常：${errorMessage(error)}`);
      return undefined;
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
  private finishAnnounce(
    spokeAny: boolean,
    yielded: boolean,
    yieldedForPriority = false,
  ): void {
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
      hold: this.hold,
      yielded,
      foregroundBusy,
    });

    if (decision.cancelRetry) {
      this.cancelAnnounceRetry();
    }
    this.moveTo(decision.nextPhase);
    const now = this.options.clock.now();
    // 队首被未到期优先门控挡住时，按剩余 TTL 精准重试（不是 800 ms 盲轮询）；
    // 同时释放播报话筒信号：普通条目在等目标，不该一直占着麦。
    const prioMs = this.activePriorityRemainingMs(now);
    const headItem = this.queue[0];
    const headBlocked = prioMs > 0
      && this.pinnedPriority !== null
      && headItem !== undefined
      && !this.itemMatchesTaskId(headItem, this.pinnedPriority.taskId);
    if (this.fsm.disposed) {
      // 销毁是同步收敛：迟到的旧尝试不得再发出新的 `onAnnounce`。
      return;
    }
    if (decision.scheduleRetry) {
      if (headBlocked) {
        this.scheduleAnnounceRetry(Math.max(1, prioMs));
      } else if (yieldedForPriority) {
        // 批内因优先让出但收尾时门控恰已到期：按剩余安静窗立即重评估，不空等 800 ms。
        const quietRemaining = Math.max(0, ANNOUNCE_QUIET_MS - (now - this.lastUserSpeechAt));
        this.notifyAnnounce(pending, spokeAny);
        if (quietRemaining <= 0) {
          void this.flush();
        } else {
          this.scheduleAnnounceRetry(quietRemaining);
        }
        return;
      } else {
        this.scheduleAnnounceRetry(ANNOUNCE_QUIET_MS);
      }
    }
    // `spoken: true`：播报出声算「最近出过声」，由 minGap 推迟下一次搭话（ADR-0001 §6）。
    this.notifyAnnounce(pending && !headBlocked, spokeAny);
  }
}
