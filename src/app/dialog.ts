/**
 * `DialogRuntime`：对话层的一条完整回路，**生产和模拟器共用这一个实现**。
 *
 * ```text
 * 定稿一句话 ──► SessionCore ──effects──► 串行队列 ──► TurnRunner ──► 下行
 *                  ▲                        │
 *    拍到的图 / 设备事件 ────────────────────┘
 * ```
 *
 * <h2>为什么要有这个类</h2>
 *
 * ADR-0002 §3.1 要求被模拟的是应用层本身，而不是它的抄本。这些接线 ——
 * 状态机、拍照收件箱、一轮的串行队列、后台播报的排队 —— 原先各自写在
 * `voice-session.ts` 和 `pet/sim/dialog.ts` 两处，两份一定会漂移。现在只有这一份。
 *
 * 所有**判定**仍在 `session-core.ts`（纯函数），所有**环境**都从这里注入：
 * 下发设备操作、攒句子、结束连接、播报时怎么开麦。
 *
 * <h2>不在这里的东西</h2>
 *
 * ASR、上行音频、TLS、协议帧都留在适配层。本类只吃"一句话定稿了"这种已经抽象过的
 * 事件，所以虚拟时间里跑它不需要设备、不需要网络、不需要 ffmpeg。
 */
import {
  AnnounceScheduler,
  type AnnounceItem,
  type AnnounceMic,
  type AnnounceSchedulerOptions,
} from './announce-scheduler.ts';
import { isBackchannelOnly } from '../backchannel.ts';
import { asTurnGen, asTurnNo } from '../causal.ts';
import type { Clock } from './clock.ts';
import type { DeviceCall, DeviceCapabilities } from '../devices/primitives.ts';
import type { DialogFsmContext, TurnTicket, DialogState } from '../dialog-fsm.ts';
import { initialKernelState } from '../kernel.ts';
import { KernelRuntime } from '../kernel-runtime.ts';
import { PhotoInbox, type CaptureRequest } from '../photo-inbox.ts';
import {
  announceInterruptionNote, interruptionNote, remainingSpeech, TTS_CHARS_PER_SEC,
} from '../interrupted-tail.ts';
import type { FastVoiceEngine } from '../engine-contract.ts';
import { EVENTS } from '../events.ts';
import type { AgentProvider, DelegateReason, TtsProvider } from '../providers.ts';
import { SessionCore, type CoreEffect, type CoreEvent } from '../session-core.ts';
import type { ImageAttachment } from '../session.ts';
import type { DownlinkSink } from '../transport.ts';
import { isCancelRequest, isPauseRequest, isResumeRequest } from '../turn-router.ts';
import { TurnRunner, type TurnResult } from '../turn-runner.ts';
import type { AsrCommitCandidate } from '../voice/asr-commit-history.ts';

/**
 * 播报调度的公共符号原来就住在 `dialog.ts`。现在实现搬进了
 * `AnnounceScheduler`，但**导出位置不变** —— 现有调用方与测试的 import 一行都不用改。
 */
export { PRESENCE_GRACE_MS, type AnnounceItem, type AnnounceMic } from './announce-scheduler.ts';

/** 被打断的那半句最多留这么久：再久就是另一段对话了。 */
const TAIL_TTL_MS = 120_000;

/**
 * 交给慢车道时给用户的一句回执。
 *
 * 真机实测（2026-11-16，v2 设备）：交给 dsh 的轮次从停嘴到出声 1.8–2.9 s，中间
 * 一片安静；而快车道命中的是 1.0–2.0 s。这段空白用一句话填上，比让用户以为没听见好。
 *
 * 只有**四个字**（一句 4.8 字/秒 ≈ 0.83 s）：太长了答案就得等它，反而更慢。
 */
const RECEIPTS: Record<DelegateReason, readonly string[]> = {
  task: ['我看看。', '嗯，我查查。', '哦，稍等。'],
  // 用户刚回答了 dsh 的问话，回执只是填空 —— 「我看看」在这里听着像没听懂
  answer: ['嗯。', '嗯嗯。'],
  memory: ['我记着。', '嗯，记住了。'],
  overcap: ['我看看。', '嗯，稍等。'],
  delegate: ['我看看。', '嗯，等一下。', '哦，好。'],
  // 「嗯，我想想」实测 1288 ms，答案 700 ms 就到了 —— 永远只播半句，所以换短的
  timeout: ['嗯…', '稍等。'],
  empty: ['嗯…', '让我想想。'],
  error: ['我看看。', '嗯，稍等。'],
};

/**
 * 挑一条回执。
 *
 * 为什么要**多条**：真机 19 次回执里 18 次都是「我看看。」—— 委派轮占四成，
 * 用户听出来就是「这东西张口就是我看看」，还以为是快模型在说（其实快车道轮
 * 一次回执都不播，见 `delegation-receipt.test.ts`）。
 *
 * 每条都会被 `TurnRunner.speakReceipt` 的缓存按文案 key 记住（第一次合成、之后
 * 0 ms 首块），所以多几条只是首次多合成几次，播放时没有代价。
 */
function pickReceipt(reason: DelegateReason): string {
  const options = RECEIPTS[reason];
  return options[Math.floor(Math.random() * options.length)] ?? options[0]!;
}

/** 对话层要往外做的事。生产接到连接上，模拟器接到计数器和数组上。 */
export interface DialogEnv {
  /** 下发一次设备操作；`false` = 设备或协议表达不了 */
  readonly call: (call: DeviceCall) => boolean;
  /** 攒一句进这一轮（ASR 的分句） */
  readonly assemble: (text: string) => void;
  /** 这一轮该结束了 */
  readonly end: () => void;
  /** 拍照请求作罢之后的清账（v1 的 id 映射表） */
  readonly forget?: (id: string) => void;
  /** 播报时怎么开麦；不给就是不支持开麦 */
  readonly announceMic?: AnnounceMic;
  /** 播报排队状态（`pending` = 还有话等着说，`spoken` = 刚播完一条） */
  readonly onAnnounce?: (pending: boolean, spoken: boolean) => void;
  /** 有没有一轮在跑（对话层占着话筒） */
  readonly onTurnStart?: (text: string, hasImage: boolean) => void;
  readonly onTurnEnd?: () => void;
  /**
   * 对话状态机每次转移后回调（实现见 `dispatch`）。
   *
   * 话筒归属就用它驱动（`AppSession.onDialogState`）：**由状态定，不由布尔量特判**。
   */
  readonly onDialogState?: (state: DialogState, previous: DialogState) => void;
  /**
   * 这一轮要附带给模型的**设备现状**（电量、佩戴…）。
   *
   * 模型看不见上行事件，不给它这行就会瞎答：真机问「眼镜还剩多少电」，
   * agent 回「读不到，我手上没有拿电量的接口」——可设备每 30 s 就在报
   * `{"kind":"power","percent":77}`，只是那数据只喂给了宠物环。
   */
  readonly deviceNote?: () => string | undefined;
  /** 每个效果执行前过一眼（档案、断言用） */
  readonly onEffect?: (effect: CoreEffect) => void;
}

/**
 * 把「设备现状」和「续话尾巴」拼成这一轮的系统注记。
 *
 * 两段都是**可选**的，而且都只在当下有效（电量会变、尾巴只活一轮），
 * 所以拼在用户消息前面而不是塞进系统提示词 —— 后者会被前缀缓存锁住。
 *
 * 导出是为了能单测：这里的顺序错了模型就会把「接着刚才」理解成「设备状态」。
 */
export function composeTurnNote(deviceNote?: string, tailNote?: string): string | undefined {
  const parts = [deviceNote, tailNote].filter((part): part is string => part !== undefined && part !== '');
  return parts.length === 0 ? undefined : parts.join('；');
}

export interface DialogOptions {
  /** 时钟端口：超时与等待全走它 */
  readonly clock: Clock;
  readonly caps: DeviceCapabilities;
  /**
   * 票据上的 `baseCommitSeq` / `startedAtMs` 从哪来（见 dialog-fsm.ts 的
   * DialogFsmContext）。由 VoiceSession 注入 —— 只有它认识 ASR。
   */
  readonly ticketContext?: DialogFsmContext;
  /**
   * 这条会话还是不是**当前活跃的那条连接**（缺省恒 `true`）。
   *
   * 唯一用途是 `dispose()` 时决定要不要摘 agent 上的回执钩子：`setDelegateHook`
   * 是**进程级共用**的一个槽，而旧连接（被新连接顶掉的那条）的收尾常常晚于
   * 新连接的挂载 —— 不判所有权就摘，等于把新连接的回执掐掉（表现是「重连之后
   * 它再也不说『我看看』」）。
   */
  readonly isActiveOwner?: () => boolean;
  /** 设备当前佩戴状态（`true` 戴着、`false` 摘下、`null` 未知）。未传时不做佩戴门控。 */
  readonly isWearing?: () => boolean | null;
  /** 话筒此刻是否允许后台播报开口（例如宠物或前台正在占麦时返回 `false`）。 */
  readonly isFloorAvailable?: () => boolean;
  /** 后台播报队列容量上限（默认 `DEFAULT_MAX_ANNOUNCE_QUEUE = 64`）。 */
  readonly maxAnnounceQueue?: number;
  readonly agent: AgentProvider;
  readonly tts: TtsProvider;
  readonly downlink: DownlinkSink;
  /** 识图那一轮问 agent 的话 */
  readonly imageQuestion: string;
  /** 拍照落盘目录；空串不落盘 */
  readonly photoDir: string;
  readonly photoTimeoutMs: number;
  readonly confirmTimeoutMs: number;
  /** 预估播放时长之外再等的余量 */
  readonly playbackTailMs: number;
  readonly ttsGain?: number;
  /** 每块下行音频（AEC 分析落盘用） */
  readonly onDownlinkChunk?: (chunk: Buffer) => void;
  /** 时间线事件（进会话档案） */
  readonly onEvent?: (name: string, fields?: Record<string, unknown>) => void;
  /**
   * 挂/摘「流式增量」的钩子（逐句合成用）。
   * 宿主把它接到 dsh 的流式侧通道；不接就退回整段合成。
   */
  readonly onLiveAvailable?: (sink: ((text: string) => void) | null) => void;
  /**
   * 长思考回执：一句话在 `afterMs` 内还没开始出声，就先用旁白说 `text`。
   * 不给就不回执。
   */
  readonly env: DialogEnv;
  readonly log: (line: string) => void;
  /** 可选：热路径语音引擎（Pure Live / Pure Cascade 由装配层显式注入；缺省时由 TurnRunner 包装 agent+tts） */
  readonly engine?: FastVoiceEngine;
  /**
   * 可选：自定义后台播报播放口（Pure Live 模式下用 Omni `speakFromText()` 同嗓子汇报）。
   *
   * - `'spoken'`：已通过实时前台播出并入历史
   * - `'defer'`：实时前台此刻正忙 / 有用户缓冲，排回队首顺延重试
   * - `'fallback'`：要求逐字朗读或前台不可用，退回 `runner.speakCanned()`
   */
  readonly speakAnnounce?: (item: AnnounceItem) => Promise<'spoken' | 'defer' | 'fallback'>;
  /**
   * 可选：出队前判断这条播报是否已经不需要再说。
   *
   * Pure Live 把它接到 `LiveOrchestrator.shouldSkipBackgroundReport()`：前台 Omni
   * 可能已经读过单槽里的完整结论，队列里那一条再来一遍就是双讲。命中时
   * **不开麦、不调 speakAnnounce、不记出过声**，连队列通知都不该发。
   */
  readonly shouldSkipAnnounce?: (item: AnnounceItem) => boolean;
  /** 可选：插话或双击清空播报时，同步掐断正在播的自定义后台汇报（例如 Omni `cancelBackgroundSpeech()`） */
  readonly cancelAnnounce?: () => void;
  /** 可选：显式暂停语触发时掐断正在播的后台汇报，使 Outbox 绕过 50% 阈值进入 `partially_delivered`。 */
  readonly pauseAnnounce?: () => void;
  /** 可选：前台普通轮次正常收尾回到 `listening` 后回调（供追问后自动续播触发）。 */
  readonly onForegroundTurnSettled?: (info: { readonly text: string }) => void;
  /**
   * 可选：条目**尚未开始**就被 `clearAnnounce()` 清掉时的结算口。
   *
   * 每条带 `taskId` 的排队条目恰好回调一次；正在 `speakAnnounce` 里的活动条目
   * 不在这里结算（它由自己的播出结局结算）。与 {@link onAnnounceSettled} 的
   * `'dropped'` 二选一：优先用这个专用口，避免同一结局走两个出口。
   */
  readonly onAnnounceDropped?: (item: AnnounceItem) => void;
  /**
   * 统一 Outbox 结算出口（Slice 2）：调度器把每条播报的结构化结局回报给宿主。
   * 与 {@link onAnnounceDropped} / {@link onAnnounceSettled} 并存，供旧回调继续兼容。
   */
  readonly onAnnounceOutcome?: AnnounceSchedulerOptions['onAnnounceOutcome'];
  /**
   * 可选：播报结算的通用口。目前只有 `'dropped'` 会走到这里，
   * 且仅当没有 {@link onAnnounceDropped} 时；`spoken` / `interrupted`
   * 仍由各自的播出路径（含 `onFallbackAnnounceSpoken`）结算，不另开一份。
   */
  readonly onAnnounceSettled?: (
    item: AnnounceItem,
    outcome: 'spoken' | 'interrupted' | 'dropped',
  ) => void;
  /** 可选：`speakAnnounce` 抛错时的可观测出口（优先于 {@link onAnnounceError}）。 */
  readonly onAnnounceFailed?: (item: AnnounceItem, error: Error) => void;
  /** 可选：`speakAnnounce` 抛错时的备用可观测出口。 */
  readonly onAnnounceError?: (item: AnnounceItem, error: Error) => void;
  /** 可选：当某条播报走回落 TTS（`verbatim` 或 `'fallback'`）播完/被打断后通知上层（用于静默回注 Omni 历史） */
  readonly onFallbackAnnounceSpoken?: (item: AnnounceItem, interrupted: boolean) => void;
  /**
   * 是否允许播报 / 委派回执退回外部 TTS（`runner.speakCanned` / `speakReceipt`）。
   * 默认 `true`（Cascade）；Pure Live 必须传 `false`：live 路径绝不调用外部 TTS。
   */
  readonly allowTtsFallback?: boolean;
}

export class DialogRuntime {
  readonly core: SessionCore;
  readonly photos: PhotoInbox;
  readonly runner: TurnRunner;

  private readonly options: DialogOptions;
  /** 上一次通知过的状态机状态（只在真的变了时回调 `onDialogState`） */
  private lastDialogState: DialogState;
  /**
   * 挂在 agent 上的回执钩子。
   *
   * 存成字段而不是匿名闭包：`dispose()` 要按**值**判断「现在挂的是不是我那份」，
   * 现造一个新闭包摘不掉别人的（`setDelegateHook` 没有令牌参数）。
   */
  private readonly delegateHook = (reason: DelegateReason): void => {
    if (this.disposed || this.options.allowTtsFallback === false) {
      return;
    }
    this.runner.speakReceipt(pickReceipt(reason));
  };
  /** `fsm.onState` 的退订函数（`dispose()` 时摘掉，别让死连接继续收通知） */
  private readonly unsubscribeState: () => void;
  /** 一轮、一次拍照都排在这条链上，不并发 */
  private serialChain: Promise<void> = Promise.resolve();
  /** 串行队列里还没跑完的任务数 */
  private queued = 0;
  /** 拍照代数令牌：每次新拍照 / capture.cancel / dispose 递增，防止旧拍照顶掉同票替换拍照 */
  private captureSeq = 0;

  /**
   * 后台播报的调度与状态机（排队、开麦窗口、佩戴门控、失败退避、结算）。
   *
   * 本类只留**对外门面与交互接缝**：入队、清队、佩戴变化、断连回灌，以及
   * 「被打断的后台汇报剩了半句」这条只活在对话层的尾巴（见 {@link announceTail}）。
   */
  private readonly announcer: AnnounceScheduler;
  private disposed = false;
  /**
   * 已经对过账的票据（键 `${no}:${gen}`，有界集合：上限 64，超限淘汰最旧项）。
   *
   * 同一票据的内核结算可能被**重述**（`bargeIn` 当场结算 + 迟到的 `turnEnded`），
   * `TurnRunner.acceptSettlement` 要每次收下，但 `reconcileTurnOutcome` 对同一张票
   * 只该调用一次 —— 否则外部账本会重复记账。
   */
  private readonly reconciledTickets = new Set<string>();
  /**
   * 上一轮被打断、**没念出口**的那一段（一次性）。
   *
   * 只活到下一轮：用户接着问「你刚才想说什么」时，模型得知道自己断在哪。
   * 顺序反过来（用户没再问）就丢掉 —— 隔了几句话还翻旧账更烦人。
   */
  private tail: { readonly text: string; readonly at: number } | null = null;
  /**
   * 被打断的**后台汇报**剩下的那半句。
   *
   * 和 {@link tail} 分开存：一条是「自回答被打断」，一条是「我派出去的活只念了
   * 一半」，给模型的措辞完全不同（后者要它自己判断该不该补）。两条可能同时存在。
   */
  private announceTail: { readonly text: string; readonly at: number } | null = null;

  constructor(options: DialogOptions) {
    this.options = options;

    // **一个会话只有一份 `KernelState`**：这里种好它（含「上一轮谁答的」），
    // `SessionCore` / `DialogFsm` / `TurnRunner` 拿到的是同一个实例。
    // `lastLedgerLane` 是重连时唯一的记性：内核是新建的，不播种就不知道上一轮是 dsh，
    // 用户顺着它的追问回一句会被当成闲聊抢答。
    const kernelRuntime = new KernelRuntime(
      initialKernelState(0, options.agent.lastLedgerLane?.() ?? null),
    );
    this.core = new SessionCore({
      imageQuestion: options.imageQuestion,
      log: options.log,
      capabilities: options.caps,
      runtime: kernelRuntime,
      ticketContext: {
        ...(options.ticketContext ?? {}),
        // `now` 必须有：`bargeIn` 的结算时刻（`endedAtMs` / `heardMs`）从它来。
        // 缺了就是 `atMs = 0`，插话当场结算会算出「一秒都没听到」，与真机行为不同。
        // 模拟器（`DialogSim`）不注入 `ticketContext`，也要走这一条虚拟时钟。
        now: options.ticketContext?.now ?? (() => options.clock.now()),
      },
    });
    this.lastDialogState = this.core.fsm.state;

    this.photos = new PhotoInbox({
      clock: options.clock,
      dir: options.photoDir,
      timeoutMs: options.photoTimeoutMs,
      confirmTimeoutMs: options.confirmTimeoutMs,
      log: options.log,
      send: (call) => options.env.call(call),
    });

    this.runner = new TurnRunner({
      clock: options.clock,
      agent: options.agent,
      tts: options.tts,
      ...(options.engine === undefined ? {} : { engine: options.engine }),
      downlink: options.downlink,
      fsm: this.core.fsm,
      playbackTailMs: options.playbackTailMs,
      // 设备能报 `played` 就以设备为准（估算是**下限**，回执只能延后）
      deviceReportsPlayed: options.caps.played,
      onState: () => { this.notifyState(); },
      sendCall: (call) => { options.env.call(call); },
      ...(options.ttsGain === undefined ? {} : { ttsGain: options.ttsGain }),
      ...(options.onDownlinkChunk === undefined ? {} : { onDownlinkChunk: options.onDownlinkChunk }),
      ...(options.onEvent === undefined ? {} : { onEvent: options.onEvent }),
      ...(options.onLiveAvailable === undefined ? {} : { onLiveAvailable: options.onLiveAvailable }),
      onTurnFinished: () => {
        this.execute(this.core.dispatch({ type: 'turnFinished' }));
        this.notifyState();
        // 本轮结束，后台任务的播报可以接着放。**队列里还有下一轮时不许放**：
        // 无麦克风播报会在下一轮 `beginTurn` 之前抢先开播，或与下一轮重叠；
        // 等串行队列归零后由 `enqueueTurn` / `enqueueCapture` 共用的
        // `releaseQueuedSlot()` 补刷（S2.2）—— 被 `isStale(ticket)` 跳过、
        // 替换或取消的排队任务不会走到这里。
        if (this.queued <= 1) {
          void this.flushAnnounce();
        }
      },
      log: options.log,
    });

    // 播报协程整体搬进 `AnnounceScheduler`：排队、开麦、佩戴门控、失败退避、
    // 结算与定时器都归它，本类只把环境与交互接缝注入进去。
    this.announcer = new AnnounceScheduler({
      clock: options.clock,
      presence: options.caps.presence,
      isWearing: options.isWearing,
      ...(options.isFloorAvailable === undefined
        ? {}
        : { isFloorAvailable: options.isFloorAvailable }),
      ...(options.maxAnnounceQueue === undefined
        ? {}
        : { maxQueue: options.maxAnnounceQueue }),
      announceMic: options.env.announceMic,
      onAnnounce: options.env.onAnnounce,
      foregroundPhase: () => this.core.phase,
      speakAnnounce: options.speakAnnounce,
      allowTtsFallback: options.allowTtsFallback,
      speakCanned: (text, emotion) => this.runner.speakCanned(text, emotion),
      emitAnnounceText: (text, emotion) => this.runner.emitAnnounceText(text, emotion),
      shouldSkipAnnounce: options.shouldSkipAnnounce,
      onAnnounceDropped: options.onAnnounceDropped,
      onAnnounceOutcome: options.onAnnounceOutcome,
      onAnnounceSettled: options.onAnnounceSettled,
      onAnnounceFailed: options.onAnnounceFailed,
      onAnnounceError: options.onAnnounceError,
      onFallbackAnnounceSpoken: options.onFallbackAnnounceSpoken,
      log: options.log,
    });

    // **生产端口**：内核声明的意图从这里落到真实世界 —— 停设备音频、作废在途轮次、
    // 放弃引擎投机、把这一轮的结算交回 `TurnRunner` 并写进账本。
    //
    // 绑一次，此后每一条事件都走 `dispatchAndApply`，意图**只执行一次**：
    // 门面（`DialogFsm`）不再另发一份 `audio.stop`，`TurnRunner` 也不再订阅
    // `onInvalidate` 自己取消一遍。
    //
    // **`dispose()` 不许 `attachPorts(null)`**：`VoiceConnection.onClose` 里
    // `app.dispose()`（含本类 `dispose()`）跑在 `dialog.dispatch({type:'closed'})`
    // **之前**，而 `closed` 必须还能通过 `invalidateTurn` 取消在途的上游请求。
    this.core.runtime.attachPorts({
      stopDeviceAudio: () => {
        options.env.call({ op: 'audio.stop' });
      },
      invalidateTurn: (ticket, reason) => {
        // 边界：`KernelPorts` 是内核解释器（`kernel-runtime.ts`）的裸数值快照，
        // `TurnRunner` 收品牌票据。只在这里补因果坐标，别把裸 number 继续往下传。
        this.runner.invalidateTurn(
          { no: asTurnNo(ticket.no), gen: asTurnGen(ticket.gen) },
          reason ?? 'bargeIn',
        );
      },
      abortEngine: (reason) => {
        // 引擎在场时只走 `abortSpeculation`：cascade 内部已经 `dropPrefetch`，
        // live 内部已经 `abortLane`。再打到 agent 上就是同一次中止执行两遍。
        // 引擎缺席（模拟器 / 旧测试）才落到裸 agent，理由字符串与既有装配一致。
        if (options.engine !== undefined) {
          options.engine.abortSpeculation(reason);
          return;
        }
        options.agent.dropPrefetch?.(`内核中止(${reason})`);
      },
      settleTurn: (turn) => {
        // `TurnRunner` 拿它结算这一轮；账本（`ConversationLedger`）按同一张票据
        // 补上「用户到底听全没有」—— 两份账必须同源，否则路由按哪份都错。
        this.runner.acceptSettlement(turn);
        // 内核可能对同一票据重述结算（`bargeIn` + 迟到 `turnEnded`）：runner 每次都收，
        // 但外部账本只对一次。键带上代次，插话后的新轮不会被旧轮的去重误伤。
        const key = `${turn.ticket.no}:${turn.ticket.gen}`;
        if (this.reconciledTickets.has(key)) {
          return;
        }
        if (this.reconciledTickets.size >= 64) {
          const oldest = this.reconciledTickets.values().next().value;
          if (oldest !== undefined) {
            this.reconciledTickets.delete(oldest);
          }
        }
        this.reconciledTickets.add(key);
        options.agent.reconcileTurnOutcome?.({
          // 边界：结算快照来自 `kernel-runtime.ts` 的裸数值端口，账本收品牌坐标。
          // 七个字段必须整份透传：账本要按 `generationComplete` 与媒体时长区分
          // 「完整播放」「播了一半」「根本没出声」，少一个就静默降级。
          ticket: { no: asTurnNo(turn.ticket.no), gen: asTurnGen(turn.ticket.gen) },
          inject: turn.inject,
          heardMs: turn.heardMs,
          totalAudioMs: turn.totalAudioMs,
          truncated: turn.truncated,
          generationComplete: turn.generationComplete,
          endedAtMs: turn.endedAtMs,
        });
      },
      log: options.log,
    });

    // 委派轮的回执：快车道判出「这轮答不了」时补一句，填掉 1.8–2.9 s 的安静。
    // 挂在 `DialogRuntime` 而不是 `voice-session`：轮次在这里，判断「这一轮还要不要说话」
    // 只有它做得了（票据在 `TurnRunner` 里）。
    options.agent.setDelegateHook?.(this.delegateHook);

    // 状态机的**每一次**转移都要走一遍通知（`notifyState` 自己去重）。
    //
    // 只在 `dispatch()` 结尾调一次是不够的：一个事件里可能**同步连续**跳好几格
    // （`awaiting_shot` 里改主意会先 `abortAwaitShot` 回 `listening`、再为同一句话
    // 重新 `beginAwaitShot`），末尾读到的状态和起点相同，去重之后就一条都不通知 ——
    // `AppSession` 的话筒归属和档案里的 `dialog.state` 都会漏掉中间那一格。
    this.unsubscribeState = this.core.fsm.onState(() => { this.notifyState(); });
  }

  // ---------------------------------------------------------------- 输入面

  /**
   * 状态机吃一个事件，并执行它给出的效果。
   *
   * @returns 这一批效果（调用方偶尔要先看一眼，比如"是不是要求停播"）
   */
  dispatch(event: CoreEvent): readonly CoreEffect[] {
    // 先让判定核跑：它才知道这段转写是不是**开轮前录的旧段**（因果屏障）。
    const effects = this.core.dispatch(event);
    // 旧段既不能打断，也不能当「用户刚开口」去掐旁白、去刷新「他还在说话」的时间戳 ——
    // 判停抢跑补回来的那半句会让一条后台汇报莫名其妙停下，或让播报一直让路。
    const droppedPreTurn = effects.some((effect) => effect.type === 'drop' && effect.why === 'pre-turn');

    // 用户只要开口（中间结果 / 定稿 / 成句），任何正在念的「回执」和「播报」都要停。
    // 只在 `onPartial` 上收回执是不够的：短促的插话常常只出定稿（真机 05:17:24）。
    //
    // 这里原来调的是 `cancelAck()`，那个方法在 39cbcd1 里被删掉之后调用没跟过来，
    // 只剩下一个空壳 `if` —— 表现是「用户插话，旁白照念」。别再把这段改成空的：
    // 旁白（后台汇报 / 回执）不占轮次票据，状态机也停在 `listening`，
    // 所以 `bargeIn` 那条路对它不成立，**它是唯一能掐断播报的地方**。
    if (
      !droppedPreTurn
      && (event.type === 'sentence' || event.type === 'partial' || event.type === 'utterance')
    ) {
      // `partial` 只算「他还在说」（用来掐断旁白）；`sentence` / `utterance` 才算
      // 「他真的说了一句」—— 播报在开麦窗口里要不要让路，看的是后者。
      this.announcer.noteUserSpeech(event.type !== 'partial');
      // 只是「嗯」一声、或者 ASR 把一个语气词当成中间结果 —— 这不算打断。
      // 误判的代价不对称：打断错的代价是丢掉一整条后台汇报，不打断只是晚几百毫秒安静。
      if (!isBackchannelOnly(event.text)) {
        // 只有「他真的说了一句」（`sentence` / `utterance`）的显式暂停才走暂停端口：
        // `partial` 只是「他还在说」，既没有整句语义，也不该把在途播报标成部分投递。
        const explicitPause = (event.type === 'sentence' || event.type === 'utterance')
          && isPauseRequest(event.text);
        this.interruptCanned(explicitPause);
        // 暂停语只置调度器内存 hold：后台任务与待播队列都不动，也不清 Outbox。
        // `sentence` 一定稿就置，尽量在 800 ms 安静窗重播之前挡住。
        if (event.type === 'sentence' && isPauseRequest(event.text)) {
          this.announcer.setHold(true, 'pause_sentence');
        } else if (event.type === 'utterance') {
          if (isPauseRequest(event.text)) {
            this.announcer.setHold(true, 'pause');
          } else if (this.announcer.isHeld()) {
            // 下一句既非暂停、也非纯旁听反馈的定稿解除 hold（无超时）。
            // 纯续播句单独记原因，档案里才分得清「用户说继续」和「用户换了个话题」。
            this.announcer.setHold(false, isResumeRequest(event.text) ? 'resume' : 'next_utterance');
          }
        }
      }
    }
    this.execute(effects);
    this.notifyState();
    return effects;
  }

  /** 状态真变了才回调（`dispatch` 每次都调，监听方不必自己去重）。 */
  private notifyState(): void {
    const next = this.core.fsm.state;
    if (next === this.lastDialogState) {
      return;
    }
    const previous = this.lastDialogState;
    this.lastDialogState = next;
    // 落进档案：「状态轮转对不对」只能从这条时间线看出来。`turn.start` / `tts.first`
    // 只说明快慢，说不出「这块音频是不是在 speaking 里发出去的」。
    //
    // `why` 不能省：`thinking → speaking` 既可能是首块音频，也可能是回执出声
    // （`DialogFsm.receiptStarted`），两者对延迟和打断的含义相反。
    this.options.onEvent?.(EVENTS.dialogState, {
      from: previous,
      to: next,
      why: this.core.fsm.lastTransitionReason,
    });
    this.options.env.onDialogState?.(next, previous);
  }

  /**
   * 掐断正在念的旁白，把**没念完的部分**记下来交给下一轮的模型。
   *
   * 不自动补播：系统不知道哥刚才问的是什么，硬补会在人家已经聊到别处时插一句
   * 无关的旧结论。模型手里有上下文，让它判断该不该接着说（见
   * `announceInterruptionNote`）—— 这和「一轮回答被打断」是同一套处理。
   *
   * `explicitPause` 只对**整句就是暂停语**的定稿为真：那一下走暂停端口
   * （`pauseAnnounce` → `pauseBackgroundSpeech()`），让 Outbox 把在途播报记成
   * `partially_delivered` 并保留 `remainingText`；其余打断仍走取消端口。
   */
  private interruptCanned(explicitPause = false): void {
    this.runner.cancelCanned();
    if (explicitPause && this.options.pauseAnnounce !== undefined) {
      this.options.pauseAnnounce();
    } else {
      this.options.cancelAnnounce?.();
    }
    const residue = this.runner.takeCannedResidue();
    if (residue === null) {
      return;
    }
    this.announceTail = { text: residue.text, at: this.options.clock.now() };
    this.options.log(`  播报    被打断，剩 ${[...residue.text].length} 字没念完 → 交给下一轮`);
  }

  /** 轮次队列空，且播报不在开麦/出声；销毁后同步视为已空闲（排队任务入场即早退）。 */
  get idle(): boolean {
    return this.disposed || (this.queued === 0 && !this.announcer.busy);
  }

  // ---------------------------------------------------------------- 效果

  /** 执行状态机给出的动作。**所有副作用只在这里发生。** */
  private execute(effects: readonly CoreEffect[]): void {
    const { env } = this.options;
    for (const effect of effects) {
      env.onEffect?.(effect);
      switch (effect.type) {
        case 'assemble':
          env.assemble(effect.text);
          break;
        case 'turn':
          void this.enqueueTurn(
            effect.text,
            effect.image,
            effect.ticket,
            effect.utterancePcm,
            effect.asrCandidates,
          );
          break;
        case 'capture':
          this.enqueueCapture(effect.request, effect.ticket);
          break;
        case 'call':
          if (effect.call.op === 'capture.cancel') {
            this.captureSeq += 1;
            this.runner.cancelCanned();
            this.options.cancelAnnounce?.();
            this.photos.cancel('用户改主意或收尾');
          } else {
            env.call(effect.call);
          }
          break;
        case 'end':
          env.end();
          break;
        case 'drop':
          break;
      }
    }
  }

  private enqueueTurn(
    text: string,
    image: ImageAttachment | undefined,
    ticket: TurnTicket,
    utterancePcm?: Buffer,
    asrCandidates?: readonly AsrCommitCandidate[],
  ): Promise<void> {
    this.queued += 1;
    this.serialChain = this.serialChain.then(async () => {
      if (this.disposed || this.core.fsm.state === 'closed') {
        this.options.log('  （丢弃：连接已关闭，不再开轮）');
        return;
      }
      if (this.core.fsm.isStale(ticket)) {
        this.options.log('  （丢弃：用户已插话，这一轮过时了）');
        return;
      }
      // 图由 `capture` 那一步拿好并挂在 text/image 里，这里不再自己拍
      this.options.env.onTurnStart?.(text, image !== undefined);
      // 续话（上一轮被打断的尾巴）和设备现状一起作为系统注记，模型才答得上
      // 「眼镜还剩多少电」「我刚才说到哪」这类只能靠上下文的问题。
      const note = composeTurnNote(this.options.env.deviceNote?.(), this.takeTailNote());
      try {
        const result = await this.runner.run(text, image, note, utterancePcm, asrCandidates);
        if (result !== null) {
          // 不只看 `interrupted`：真机 2026-11-23 第 11/13 轮，41–45 字的答案只合成出
          // 1.1–1.4 s 音频（TTS 那边把上一条被放弃的流的残留当成了自己的），
          // `interrupted=false` 却少念了大半段 —— 那一半也得交给下一轮。
          // 判定在 `rememberTail` 里，两者共用同一把尺。
          this.rememberTail(result);
          // 追问后自动续播（`resumeAfterInquiry`）：只有**正常收尾**的前台轮才算
          // 「这一问真问完了」。被插话、已 dispose、后面还排着一轮、状态已经离开
          // `listening`、调度器还 hold 着（暂停语刚置的），或者本轮本身就是暂停 /
          // 取消 / 续播指令时都不许触发 —— 否则会把刚被掐断的旁白立刻拉回来双播。
          if (
            !result.interrupted
            && !this.disposed
            && this.queued <= 1
            && this.core.fsm.state === 'listening'
            && !this.announcer.isHeld()
            && !isPauseRequest(text)
            && !isCancelRequest(text)
            && !isResumeRequest(text)
          ) {
            this.options.onForegroundTurnSettled?.({ text });
          }
        }
      } finally {
        this.options.env.onTurnEnd?.();
      }
    }).catch((error: Error) => {
      console.error(`  ✗ 队列任务失败（不影响后续）: ${error.message}`);
    }).finally(() => {
      this.releaseQueuedSlot();
    });
    return this.serialChain;
  }

  /**
   * 串行队列让出一个槽位（`enqueueTurn` / `enqueueCapture` 共用）。
   *
   * 归零且已回到 `listening` 时补刷一次播报：被 `isStale(ticket)` 跳过的排队轮、
   * 被替换 / 取消的排队拍照，或没有后续轮收尾的排队任务，都不会走到
   * `onTurnFinished`；不在这里补刷，待播公告就永久饿死（S2.2）。
   */
  private releaseQueuedSlot(): void {
    this.queued -= 1;
    if (this.queued === 0 && !this.disposed && this.core.fsm.state === 'listening') {
      void this.flushAnnounce();
    }
  }

  /** 取走「被打断的那两段」并拼成给模型的注记（一次性）。 */
  private takeTailNote(): string | undefined {
    const notes: string[] = [];
    const now = this.options.clock.now();

    const replyTail = this.tail;
    this.tail = null;
    if (replyTail !== null && now - replyTail.at <= TAIL_TTL_MS) {
      this.options.log(`  续话    上一轮被打断，剩 ${[...replyTail.text].length} 字没说完 → 交给这一轮`);
      notes.push(interruptionNote(replyTail.text));
    }

    const announceTail = this.announceTail;
    this.announceTail = null;
    if (announceTail !== null && now - announceTail.at <= TAIL_TTL_MS) {
      this.options.log(`  续话    后台汇报只念了一半，剩 ${[...announceTail.text].length} 字 → 交给这一轮判断`);
      notes.push(announceInterruptionNote(announceTail.text));
    }

    return notes.length === 0 ? undefined : notes.join('\n');
  }

  /**
   * 记下这一轮**没念出口**的部分。
   *
   * 两种来路都要记：被插话打断（`interrupted`），以及音频根本没覆盖全文
   * （TTS 只吐了一部分，`interrupted=false`）。第二种用「这段字该有多长」兜：
   * 真机那两轮是 41–45 字只出 1.1–1.4 s（应 ~8.5–9.4 s，占比 0.13–0.15），
   * 正常轮是 100 字 19.44 s（占比 0.93）—— 取 0.6 两边都够不着。
   */
  private rememberTail(result: TurnResult): void {
    const chars = [...result.speech].length;
    const expectedSeconds = chars / TTS_CHARS_PER_SEC;
    const shortAudio = result.audioSeconds > 0 && result.audioSeconds < expectedSeconds * 0.6;
    if (!result.interrupted && !shortAudio) {
      this.tail = null;
      return;
    }
    const rest = remainingSpeech(result.speech, result.playedSeconds);
    if (rest === '') {
      this.tail = null;
      return;
    }
    this.tail = { text: rest, at: this.options.clock.now() };
    this.options.log(`  续话    被打断，剩 ${[...rest].length} 字没说完`);
  }

  /**
   * 执行一次 `capture`，拿到结果再交给状态机。
   *
   * 走串行队列：等图的这几十秒里不能开别的一轮（用户改主意时会先下发
   * `capture.cancel` 让这里立刻返回，所以不会把后面的句子卡住）。
   */
  private enqueueCapture(request: CaptureRequest, ticket: TurnTicket): void {
    const captureToken = ++this.captureSeq;
    this.queued += 1;
    this.serialChain = this.serialChain.then(async () => {
      if (this.disposed || this.core.fsm.state === 'closed' || captureToken !== this.captureSeq) {
        this.options.log('  （丢弃：连接已关闭或拍照已被替换，不再拍照）');
        return;
      }
      if (this.core.fsm.isStale(ticket)) {
        this.options.log('  （丢弃：拍照请求已过时）');
        return;
      }
      const outcome = await this.photos.request(request);
      this.options.env.forget?.(request.id);
      // 拍照是几十秒的异步等待：返回时连接可能已关、用户可能已插话开新轮、或已取消重拍。
      // 这里必须重检一次，否则晚到的 `shotResult` 会注入新轮次或污染替换拍照。
      if (
        this.disposed
        || this.core.phase === 'closed'
        || this.core.fsm.isStale(ticket)
        || captureToken !== this.captureSeq
      ) {
        this.options.log('  （丢弃：拍照返回时轮次已过时、已被替换或连接已关闭）');
        return;
      }
      this.execute(this.core.dispatch(
        outcome.ok
          ? { type: 'shotResult', ok: true, jpeg: outcome.jpeg }
          : { type: 'shotResult', ok: false, failure: outcome.failure },
      ));
    }).catch((error: Error) => {
      console.error(`  ✗ 拍照任务失败（不影响后续）: ${error.message}`);
    }).finally(() => {
      this.releaseQueuedSlot();
    });
  }

  // ---------------------------------------------------------------- 播报

  /**
   * 后台任务完成 → 播报。
   *
   * 这条**不属于任何一轮**（`speakCanned` 的旁白通道），所以不占轮次票据、不改状态机。
   * 用户正在说话或正在播报时排队，等回到 `listening` 再放出来 —— 抢话比晚两秒更烦人。
   */
  enqueueAnnounce(speechOrItem: string | AnnounceItem, emotion?: string): void {
    // 排队、通知宠物「有货」、叫一次 `flush` 都在调度器里。
    this.announcer.enqueue(speechOrItem, emotion);
  }

  /** 清空播报队列并停掉正在播的那条（敲击关播报）。 */
  clearAnnounce(): void {
    // 1) 调度器先换代并结算排队条：正在 `speakAnnounce` 里的活动条早已出队，
    //    由它自己的播出结局结算，这里绝不按 dropped 再记一次。
    this.announcer.clear();
    // 2) 停旁白通道与外部汇报，3) 再取残句 —— 顺序反过来取到的是旧残句。
    this.runner.cancelCanned();
    this.options.cancelAnnounce?.();
    // 4) 双击是明确的「别念了」：残句连"要不要补"都不该再问，直接作废
    this.runner.takeCannedResidue();
    // 5) 这条尾巴只活在对话层，调度器不碰它。
    this.announceTail = null;
  }

  /**
   * 设备上报佩戴状态（`null` = 未知）。
   *
   * - `false`：立刻撤掉播报重试并进入暂缓 —— 摘下后不许每 800 ms 空转定时器；
   * - `true`：撤掉静候/退避定时器并立刻补播（仍受对话相位与安静窗约束）；
   * - `null`：仍是未知，不松开静候窗，也不动已有定时器。
   */
  onPresenceChanged(wearing: boolean | null): void {
    this.announcer.onPresenceChanged(wearing);
  }

  /**
   * 取出**尚未出声**的排队 / 开麦中播报条目，供兼容调用方取回。
   *
   * Slice 2 的断连补播直接读 `outbox.listPending()`，不再经这里回灌离线文件；
   * 本方法保留给旧测试 / 旧宿主。
   *
   * 与 `clearAnnounce()` 的关键区别：断连不是用户放弃，所以只作废在途尝试、
   * 不结算 `dropped`；返回顺序是「开麦中的活动条 → 排队条」，并跳过
   * `shouldSkipAnnounce` 命中项。
   */
  drainUnsentAnnounces(): AnnounceItem[] {
    return this.announcer.drainUnsent();
  }

  /**
   * 看一眼播报队列（正题结束、佩戴戴回时由环境推动）。
   *
   * 排队、门控、开麦、退避与结算都在 `AnnounceScheduler`，这里只做转发。
   */
  async flushAnnounce(): Promise<void> {
    return this.announcer.flush();
  }

  /** 纯内存提升指定后台任务播报优先级。 */
  promoteAnnounce(taskId: string, ttlMs?: number): boolean {
    return this.announcer.promote(taskId, ttlMs);
  }

  /** 释放纯内存播报优先级门控。 */
  releaseAnnouncePriority(taskId?: string): void {
    this.announcer.releasePriority(taskId);
  }

  dispose(): void {
    if (this.disposed) {
      return;
    }
    this.disposed = true;
    this.captureSeq += 1;
    // **不要在这里 `attachPorts(null)`**：`VoiceConnection.onClose` 的顺序是
    // `app.dispose()`（含本方法）→ `dialog.dispatch({type:'closed'})`。摘了端口，
    // `closed` 就发不出 `invalidateTurn`，在途的上游轮次会一直跑到超时才收。
    // 端口属于「这条会话的内核」，随实例一起被丢弃，不需要显式解绑。
    this.unsubscribeState();
    // 断连不是用户放弃：调度器只作废在途尝试、不结算 `dropped`，也不再排定时器。
    this.announcer.dispose();
    this.runner.cancelCanned({ stopAudio: false });
    this.photos.dispose();
    // 回执钩子是**进程级 agent 上的一个槽**：只有「我还是当前那条连接」时才摘。
    // 旧连接的 `dispose()` 晚于新连接挂载是弱网重连的常态，无条件摘会把新连接
    // 那份回执一起掐掉（`setDelegateHook` 没有令牌参数，只能靠这条守卫）。
    if (this.options.isActiveOwner?.() ?? true) {
      this.options.agent.setDelegateHook?.(null);
    }
  }
}
