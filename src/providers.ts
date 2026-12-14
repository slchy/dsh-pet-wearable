/**
 * 三个可替换件的契约：**STT / TTS / Agent**。
 *
 * 为什么单独一个文件：别人得能换掉其中任意一个而不动编排代码。这里只放**接口**，
 * 不 import 任何具体实现的 SDK —— 具体实现在 `aliyun-asr.ts` / `mimo.ts` / `agent.ts` 里。
 *
 * 三者的边界：
 * - STT：PCM16 **16 kHz 单声道** → 文本（流式，边喂边出中间结果）
 * - TTS：文本 → PCM16 **采样率由 provider 自己声明**（上行 16k / 下行 24k 不相等，
 *   这个坑踩过：混用会 1.5 倍速升调）
 * - Agent：文本（+ 可选图片）→ 一句话回复
 */
import type { CommitSeq, TicketCoordinate } from './causal.ts';
import type { TurnTicket } from './dialog-fsm.ts';
import type { SettlementInject } from './engine-contract.ts';
import type { AttemptRef } from './task-identity.ts';
import type {
  AnnounceEvidence,
  AnnounceSourceKind,
  AsyncDispatchTarget,
  HostCancelledEvent,
  HostProgressEvent,
  HostSettledEvent,
  HostSettledStatus,
  StructuredReportItem,
} from './session/types.ts';
export type { StructuredReportItem } from './session/types.ts';
import type { AsrCommitRecord } from './voice/asr-commit-history.ts';
import type {
  ContinuationInput,
  ContinuationResult,
  SessionToolReceipt,
} from './subagent-continuation.ts';

/** 一轮的上下文：现在只有票据，将来要加东西就放这里，别再加位置参数。 */
export interface TurnContext {
  readonly ticket: TurnTicket;
  /**
   * 强制走慢车道。
   *
   * 用在「omni 自己发了 `tool_call`」：音频已经/正在播，宿主 drain 完才知道要转交，
   * 那时不能再走一次路由判断 —— 判断会把它又送回同一条车道。
   */
  readonly forceDelegate?: DelegateReason;
  /**
   * 这一轮已经有人替我们说过话（omni 的垫音）→ **不要再叠一句回执**。
   *
   * 两份不同的声音接在一起，用户听到的是「我帮你查一下。我看看。」；而且
   * 垫音一旦播出去就收不回来，所以只能压自己的回执。
   */
  readonly receiptSpoken?: boolean;
}

/**
 * 为什么这一轮没让快车道答。
 *
 * 只用于挑回执话术（`task` 是「我看看」、`timeout` 是「嗯，我想想」这类），
 * 不参与任何决策。
 */
/**
 * 交给慢车道的原因。
 *
 * 前四个是**本地闸**（一个模型调用都没发，0 ms），后四个是快车道真跑了却没成。
 * 必须分开记：`task`（含任务词）和 `answer`（在回应 dsh 的问话）都由「本地挡住」
 * 这一步产生，但排障时的含义完全不同 —— 前者是分流判据，后者是业务状态机，
 * 混成一个值就等于没记。
 */
export type DelegateReason =
  /** 含任务词 / 数字 / 太长：`isFastCandidate` 挡掉 */
  | 'task'
  /** 上一轮 dsh 在等回话，用户这句是**回应**（抢答会把业务状态机打断） */
  | 'answer'
  /** 像长期事实，必须让 dsh 亲耳听到它才会写记忆 */
  | 'memory'
  /** 快车道自己的上下文攒满上限，强制交给 dsh 刷一次 */
  | 'overcap'
  /** 快模型自己回的 `[[DELEGATE]]` */
  | 'delegate'
  | 'timeout'
  | 'empty'
  | 'error';

export interface TurnOutcomeReconciliation {
  readonly ticket: TicketCoordinate;
  readonly truncated: boolean;
  readonly endedAtMs: number;
  readonly inject?: SettlementInject;
  readonly heardMs?: number;
  readonly totalAudioMs?: number;
  readonly generationComplete?: boolean;
}

/** 给 Agent 的图片附件（与 `session.ts` 的 `ImageAttachment` 同构）。 */
export interface AgentImage {
  readonly mimeType: string;
  readonly data: string;
}

/**
 * 快车道的「音频直出」答案（omni）。
 *
 * **认领时首块通常还没到**（认领在定稿 ~220 ms，首块在 600–760 ms），所以
 * `chunks` 是一个**活的**流；更关键的是判停延拍时认领会晚到 700–870 ms，
 * 那时首块已经发过来了 —— 实现方必须在 `seal()` 之后就开始缓冲 PCM，
 * 否则句首一两个字会被吞掉。
 */
export interface CancelTargetsInput {
  readonly cancelMain?: boolean;
  readonly childIds?: readonly string[];
  readonly jobIds?: readonly string[];
}

export interface CancelTaskCall {
  readonly callId: string | null;
  readonly taskIds: readonly string[];
  readonly reason?: string;
}

export interface AgentAudioAnswer {
  /** PCM16（s16le / 单声道），采样率见 `sampleRate` */
  readonly chunks: AsyncIterable<Buffer>;
  readonly sampleRate: number;
  /**
   * 已收到的转写。**活的**：随流增长，流结束才是完整的一句。
   *
   * 为什么不是 `Promise<string>`：被打断时 `Promise` 永远不 resolve，而这里
   * 的当前值正好是「已播出去的部分」，审计与续话要的就是它。
   */
  transcript(): string;
  /**
   * 流结束后：omni 自己决定转 dsh 吗（`tool_call`）。`null` = 它自己答。
   *
   * 有这个才敢放量 —— 本地判据只挡**形态**（空串 / 超字数 / 阿拉伯数字），
   * 判不出「这事得问助手」。
   */
  delegateReason?(): DelegateReason | null;
  /**
   * omni 在 `tool_call` 里写下的那句「用户要什么」。没有就是 `null`（退回 ASR 原话）。
   *
   * 和 {@link delegateReason} 分开：那个只回答「要不要转」，这个带上**内容**。
   */
  delegateText?(): string | null;
  /**
   * 这一轮 `function_call` 的 `call_id`。没有就是 `null`。
   * 编排层用它回 `function_call_output`，把工具结果写回同一条会话。
   */
  delegateCallId?(): string | null;
  /** 这一轮若调用了 `cancel_background_task`，返回其结构化参数与 `call_id`。 */
  cancelTaskCall?(): CancelTaskCall | null;
  /** 这一轮对应的 user 项 id；还没创建出来就是 `null`。 */
  userItemId?(): string | null;
  /** 这一轮助手项（含 `function_call` 项）的 id。 */
  assistantItemIds?(): readonly string[];
  /** 这一份回复是否已被实时车道主动取消（如用户开口/封段顶掉后台播报）。 */
  wasCancelled?(): boolean;
}

/**
 * 「这一轮由音频直出」的车道（omni）。
 *
 * 为什么不另起一条旁路：快车道的**记忆**就是 `FrontedAgent.pending` 与
 * `remember()`（`keepTurns`、`overcap`、给 dsh 带的上下文全长在那里）。
 * 旁路一旦绕开它，omni 答过的轮次就不进历史 —— 下一轮委派给 dsh 就失忆。
 * 所以车道只负责「有没有音频」，**要不要用、记不记账由 Agent 决定**。
 */
export interface FastLaneAudioLane {
  /**
   * 这一轮**能不能**由本车道作答。纯读、不改任何账。
   *
   * 必须与 `claim()` 的判据一致：宿主会先在 TTS 起跑前问一次（决定要不要开
   * 流式合成），再在 `reply()` 里问一次。
   */
  willServe(): boolean;
  /**
   * 只进档案的排障信息（`agent.lane`）。**不参与任何决策。**
   *
   * 为什么需要：`willServe()` 是个布尔，false 的时候看不出是「没开」「没 response」
   * 「被取消了」还是「并段轮被 clip 档挡掉」—— 这四种的修法完全不同，而线上
   * 又没法打日志重放。
   */
  explain?(): Record<string, unknown>;
  /** 认领本轮音频；`null` = 此刻拿不到（连接没就绪 / 这一份已经被取消） */
  claim(): AgentAudioAnswer | null;
  /**
   * 这一轮不采纳（走 dsh / 判据否决）。
   *
   * 实现方必须**立刻 `response.cancel`** —— 否则它会在后台把整段废音频生成完，
   * 既烧输出 token，又让下一轮开口时它还挂着 busy。
   *
   * 与 {@link interrupt} 的差别只有一点但很要害：`discard` 意味着这一轮**一个字都没播**，
   * 那条回复应当从服务端历史里删掉；`interrupt` 是播到一半被打断，**必须留着**。
   */
  discard(): void;
  /**
   * 播到一半被用户打断：取消生成，但保留已说出去的回复。
   *
   * 缺失时退回 `discard()` 也能用，只是会把用户听过的那半句也删掉 ——
   * 和快车道 `pending` 里记的那半句就对不上了。
   */
  interrupt?(): void;
  /**
   * 把别的车道答出来的内容回注进本车道的上下文（委派轮用）。
   *
   * 没有它，omni 不知道自己那一轮被 dsh 接走了；下一轮用户顺着 dsh 的回答追问，
   * omni 会答非所问。实现方应自行决定「什么时候能发」（如等 `ready`）。
   *
   * @param kind 这句话有没有真的念给用户听（见 {@link InjectKind}）
   */
  injectAnswer?(userText: string, said: string, kind?: InjectKind): void;
  /**
   * 当前是否处于可安全发起后台汇报的状态：
   * 必须同时满足 `ready`、无在途回复、无排队封段、无脏音频缓冲。
   */
  canSpeakBackground?(): boolean;
  /** 车道是否仍存活可用（false 表示已永久停用/断连，后台播报应直接回落而非无限 defer）。 */
  isLaneAvailable?(): boolean;
  /**
   * 在安全空窗期往同一条实时会话写入后台结论并触发音频回复（同一副嗓子 + 自然进上下文）。
   * 返回 `null` 表示此刻不可发（忙 / 有用户音频 / 已断线），调用方应顺延重试。
   */
  speakFromText?(
    promptText: string,
    meta?: { readonly taskId?: string; readonly query?: string },
  ): AgentAudioAnswer | null;
  /** 只掐掉正在播的后台汇报回复（`origin === 'announce'`），绝不误掐用户自己的回复。 */
  cancelBackgroundSpeech?(): void;
}

/**
 * 回注的口气 —— **用户到底听到没有**。
 *
 * 分清这一条的前提是搞清「谁念的」：dsh 的答案**确实是 omni 念的**，但走的是
 * `omni-tts` 那条**专用朗读连接**（`念这段：<文本>`，实测逐字 100%），和聊天用的
 * `omni-shadow` 不是同一条 —— 朗读连接念完就 `item.delete`，是无状态的。
 * 所以「用户听到了」而「omni 的对话历史里没发生过」是同一件事的两面。
 *
 * 两条口径：
 * - `spoken`：**用第一人称**说「你已经用语音把这段话念给用户了」。因为真是同一副
 *   嗓子念的，从用户视角就是 omni 说的 —— 这样它后面讲「我刚才说过」是**真话**，
 *   不用让它克制。
 * - `unspoken`：一个字都没下发，用户不知道内容。真机 `20261123-053719` 第 2 轮：
 *   dsh 答出了《其主之声》，`audio_s=0.00`，结果 omni 后面把书名当成《奇书》。
 *
 * 播了一半（`truncated`）**不注** —— 那是"用户少听了一段"，不是"没播"。
 */
export type InjectKind = 'spoken' | 'unspoken';

/** `setAnnouncer` 回调的附加元信息。 */
export interface AnnounceMeta {
  /** 触发这次后台回调的目标 id（`subagent` 的 `senderSessionId` 或 `jobId`），用于与挂起任务精确归并结算。 */
  readonly targetId?: string;
  readonly taskId?: string;
  readonly attemptId?: string;
  readonly announceId?: string;
  readonly sourceRefs?: readonly AttemptRef[];
  /** 触发这条公告的用户原话/意图；前台绑定补播时随公告一起投影。 */
  readonly query?: string;
  readonly childId?: string;
  readonly sourceKind?: AnnounceSourceKind;
  readonly noticeId?: string;
  readonly isProgress?: boolean;
  readonly status?: HostSettledStatus;
  readonly evidences?: readonly AnnounceEvidence[];
  /** 本轮经宿主校验的 `voice_report` 结构化汇报条目。 */
  readonly reportItems?: readonly StructuredReportItem[];
}

/**
 * 后台播报出口。
 *
 * `meta.targetId` 让总线把同一次回调与挂起的任务精确配对：同一个可续写子代理
 * 被 `send_message` 连续唤醒时，多条挂起任务能一次结清，也不误伤别的目标。
 */
export type AgentAnnouncer = (speech: string, emotion?: string, meta?: AnnounceMeta) => void;

/**
 * Realtime 音频直出车道的**上行 + 认领完整端口**（供连接层 `VoiceConnection` 驱动）。
 *
 * 把 `connection.ts` 从具体实现类 `OmniShadow` 解耦出来：任何兼容的实时语音车道
 * （DashScope / OpenAI Realtime / 自建测试桩）实现这一接口即可接入。
 */
export interface RealtimeUplinkLane extends FastLaneAudioLane {
  readonly currentState: string;
  readonly localPort?: number;
  start(): void;
  stop(): void;
  restart(preroll: readonly Buffer[]): void;
  feed(pcm: Buffer, voiced?: boolean): void;
  seal(seq: number, silenceMs: number): void;
}

/** Agent 回复。只保留编排层真正需要的字段。 */
export interface AgentReplyView {
  /** 原始文本（日志/调试用） */
  readonly text: string;
  /** 首个输出 token 的耗时（ms）。没有流式钩子时缺席 */
  readonly firstTokenMs?: number;
  /** 清洗后、准备送 TTS 的文本 */
  readonly speech: string;
  /**
   * 答案自带音频（omni 直出）。有它就不走 TTS —— 编排层只负责播。
   *
   * **契约**：有 `audio` 时 `text` / `speech` 是活的（随音频流增长），
   * 轮末使用（`said` 审计、记忆回写、打断续话）必须在音频流 drain 之后读。
   * 这不是疏忽 —— 被打断时它的当前值正好是「已播出去的部分」。
   */
  readonly audio?: AgentAudioAnswer;
  /**
   * 情绪（`happy` / `proud` / `calm` / `worried` / `sulk`）。
   *
   * agent 在回复开头写 `[开心]` 这类标签，这里给出规范化后的 key；TTS provider
   * 据此换语调。缺省按 `calm` 处理。
   */
  readonly emotion?: string;
  /**
   * 这条回复是谁给的：`fast`（快车道小模型）还是 `dsh`（慢车道 agent）。
   *
   * 必须由 agent 自己报，编排层猜不出来 —— 快车道预跑被认领的轮次 `dsh_ms` ≈ 0，
   * 而 qwen 现场回的轮次是 200–660，`dsh` 是 885–1342，**三段有重叠**
   * （真机：`还在吗？` 343 ms 是快车道，`我怎么说？` 662 ms 是 dsh）。
   */
  readonly path?: 'fast' | 'dsh' | 'omni';
  /**
   * 交给慢车道的原因（只有 `path === 'dsh'` 时有意义）。
   *
   * `task` = 本地判据直接挡（含任务词/数字/太长，**没有调快模型**）；
   * `delegate` = 快模型自己回的 `[[DELEGATE]]`；`timeout` / `empty` / `error` = 快车道没成。
   * 没有它，「这一轮为什么走 dsh」在日志里和「本地闸挡住」长得一模一样。
   */
  readonly delegate?: DelegateReason;
  /**
   * 这一轮 dsh 已将任务异步派发给后台 `subagent` 或 `job`（`run_in_background: true`）
   * 并主动结束主对话轮次：由本轮宿主结构化目标推导，结果稍后由 dsh 自发回调轮经
   * 播报口回流，调用方不应把它当成终态完成。
   */
  readonly asyncDispatched?: boolean;
  /**
   * 异步移交的底层目标 id（`subagent` 的 `childId`/`agent_id` 或后台 `jobId`），
   * 用于回调时精确配对并归并同目标任务。
   */
  readonly asyncTargetId?: string;
  readonly asyncChildId?: string;
  readonly asyncParentSessionId?: string;
  readonly asyncKind?: 'job' | 'continuable_subagent';
  /** 本轮观测到的全部宿主侧异步派发目标（含单轮多 subagent 并发扇出）。 */
  readonly asyncDispatches?: readonly AsyncDispatchTarget[];
  /** 本轮 dsh 实际执行过的结构化工具回执（用于日志与档案观测）。 */
  readonly toolReceipts?: readonly SessionToolReceipt[];
  /** 本轮经宿主校验的 `voice_report` 结构化汇报条目。 */
  readonly reportItems?: readonly StructuredReportItem[];
}

export type BackgroundTaskSource =
  | 'tool_call'
  | 'early_rule'
  | 'image'
  | 'memory_silent'
  | 'dsh_background';

/**
 * 后台执行器（dsh）完成后回流给唯一前台的标准化结果。
 *
 * 无论是短工具调用、识图、还是 dsh 内部 `run_in_background` / `subagent` 跑完，
 * 都归一成这一个形状再交给播报空窗（FloorArbiter）统一调度。
 */
export interface BackgroundTaskReport {
  readonly taskId: string;
  readonly attemptId?: string;
  readonly announceId?: string;
  readonly sourceRefs?: readonly AttemptRef[];
  readonly source: BackgroundTaskSource;
  /** 触发这条任务的用户原话/意图（用于指代对齐与上下文回注） */
  readonly query: string;
  /** 给前台口语汇报 / 写入上下文的简洁结论 */
  readonly summary: string;
  /** 若非空，表示含精确数字/端口/代码/长文，须走逐字朗读路径（如 omni-tts / TTS） */
  readonly verbatim?: string;
  /** 需要用户确认的问题（由唯一前台直接向用户发问，闭环在同一上下文里） */
  readonly needsConfirm?: string;
  /** 可选情绪标签（透传给回落 TTS） */
  readonly emotion?: string;
  /** 产生这份汇报的对话轮次号 */
  readonly turnNo?: number;
  /** 归一后的用户原话 */
  readonly canonicalUser?: string;
  /** 上一轮用户原话 */
  readonly previousUserText?: string;
  /** 为真时表示这是部分投递续播条目，调度器应将其排在普通待播条目之前。 */
  readonly resumeFront?: boolean;
}

/**
 * 上一次撤回（`session/fork`）的结果。
 *
 * - `ok`：撤回成功，旧的那一轮已经不在会话历史里；
 * - `failed`：明确失败，那一轮仍在历史里；
 * - `unknown`：没有最终回执（超时 / 进程退出），撤没撤成不知道；
 * - `pending`：还在做，尚未定论；
 * - `none`：没有需要撤回的轮次。
 *
 * `unknown` / `pending` **不是成功**，也不能据此自动重试。消费端只在 `ok` / `none`
 * 时不加说明；其余三种都要保守地按「上一轮可能已经进了 dsh 历史、用户没听到」处理。
 */
export type RollbackOutcome = 'ok' | 'failed' | 'unknown' | 'pending' | 'none';

/**
 * 显式重试的唯一结构化结果（ADR-0005 §8「重试」）。
 *
 * 用户明确要求重试时才会走到这里；恢复、超时、断线等自动路径绝不调用。
 * - `dispatched`：新建执行尝试已派出，结果之后按新 attempt/delivery 回流；
 * - `continuing`：旧 descriptor 可续作，已让宿主向原 child 发出续作指令；
 * - `rejected`：前置状态不允许、宿主明确拒绝或缺少续作能力，**没有**派出；
 * - `unknown`：请求可能已被接受但归属不明（断线/目标冲突），不得自动重发。
 */
export type BackgroundRetryOutcome =
  | { readonly outcome: 'dispatched'; readonly taskId: string; readonly attemptId: string }
  | { readonly outcome: 'continuing'; readonly taskId: string; readonly attemptId: string }
  | { readonly outcome: 'rejected'; readonly taskId: string; readonly attemptId?: string; readonly reason: string }
  | { readonly outcome: 'unknown'; readonly taskId: string; readonly attemptId: string; readonly reason: string };

/**
 * 这一次撤回是否需要「用户没听到」的补偿说明。
 *
 * 只有 `ok` / `none` 能证明上一轮不在 dsh 历史里；`failed` 明确还在，
 * `unknown` / `pending` 没有定论 —— 后三种统一走保守措辞。
 * **`unknown` 不得被当成成功，也不得触发自动重试。**
 */
export function rollbackNeedsCompensation(outcome: RollbackOutcome | undefined): boolean {
  return outcome === 'failed' || outcome === 'unknown' || outcome === 'pending';
}

/** 播报优先级门控控制器（纯内存，不落盘；由 DialogRuntime/AnnounceScheduler 实现）。 */
export interface AnnouncePriorityController {
  readonly promote: (taskId: string, ttlMs?: number) => boolean;
  readonly release: (taskId?: string) => void;
}

/**
 * Agent（LLM）。**给定一句用户话术，返回一句话回复。**
 *
 * 内置实现：`VoiceAgent`（dsh 子进程）。替换示例：任意 HTTP LLM 客户端。
 * 注意 `speech` 要和 `text` 分开 —— 前者要能被 TTS 正确读出来（去 markdown、
 * 去表情），后者保留原样用于展示和日志。
 */
export interface AgentProvider {
  readonly name: string;
  /**
   * 当前 dsh 会话 id（`null` = 还没有会话 / 不用 dsh）。
   *
   * 只用于**观测**：写进 `turn.end`，好把这一轮和
   * `~/.dsh/sessions/<workspace>/<id>/session.v4.jsonl.zstd` 里的 step/tool 轨迹
   * 对上。agent 内部那几秒到底花在哪（多步推理？工具调用？），只有那份日志说得清，
   * 我们自己插桩拿不到 reasoning 和工具参数。
   */
  readonly sessionId?: string | null;
  /**
   * 逐句合成用：订阅**原始** token 增量（`null` = 摘掉）。
   *
   * 可选能力：没有它就走「等整段回来再合成」的老路。注意与 `onLive` 的区别 ——
   * 那个带 20 token 门槛、只给日志判断用。
   */
  attachLiveSink?(sink: ((text: string) => void) | null): void;
  /**
   * 可选能力：挂上/摘掉「音频直出」车道（omni）。传 `null` = 摘掉。
   *
   * **按连接挂**：omni 的连接是设备连接的一个子资源，`VoiceConnection` 建连时挂、
   * 断开时摘。实现方必须容忍「挂着但这一轮用不上」（那就照常走文本路）。
   */
  attachAudioLane?(lane: FastLaneAudioLane | null): void;
  /**
   * 可选能力：这一轮会不会走音频直出。
   *
   * 宿主在**起跑流式 TTS 之前**问一次 —— 那一步会真的开一个合成 task，而 omni
   * 轮没有任何文本可送，服务端会拒空文本并让整轮退化成兜底。判据必须与
   * `reply()` 内部一致，否则两边打架。
   */
  willServeAudio?(text: string): boolean;
  /**
   * 可选能力：记一轮**不是自己答的**（omni 直出），让上下文与 dsh 交接不断链。
   *
   * 为什么必须有：omni 那一轮没走 `reply()`，如果宿主播完就完事，
   * 这一轮的「用户问了什么、答了什么」在快车道历史和 dsh 眼里都不存在 ——
   * 下一轮一旦委派给 dsh，系统直接失忆。
   *
   * `said` 应当是**实际播出去的那部分**（被打断时按已播比例截断）。
   *
   * @param truncated 那一轮是不是**没播完**（被打断）。与 `said` 本身无关：
   *   文本可以一个字不少，但用户只听到了一半。实现方用它决定回写上下文时
   *   要不要标注「这句没说完」。
   */
  noteServedTurn?(userText: string, said: string, truncated?: boolean): void;
  /**
   * 可选能力：把**结算后才知道的事实**按票据对回账本。
   *
   * 由内核的 `settleTurn` 端口调用（见 `kernel-runtime.ts`）：`truncated` 与
   * `endedAtMs` 在**播完之后**才算得出来，而这一轮的账早在 `reply()` 返回时就记下了。
   * 不回来改这一笔，`KernelState.ledger` 与 `ConversationLedger` 就会各说一套
   * （内核说少听了、账本说听全了），路由与回注按哪一份走都是错的。
   *
   * **按 `{ no, gen }` 精确认领**：只有票据一字不差的那一笔允许改。票据对不上
   * 必须**什么都不做** —— 那是迟到的结算，落到别的轮次上就是把「听全了」改成
   * 「被打断」，下一轮会凭空多注一次不该注的记忆。
   */
  reconcileTurnOutcome?(info: TurnOutcomeReconciliation): void;
  /**
   * 可选能力：**上一轮是谁答的**（账本口径，`null` = 还没有答过的轮次）。
   *
   * 由 `DialogRuntime` 在建连时读一次，用来给 `initialKernelState` 的
   * `ledger.lastLane` 播种：重连之后内核以为「没有上文」，而 agent 的账本明明
   * 记得上一轮是 dsh —— 于是用户顺着 dsh 的追问说一句，被当成闲聊抢答。
   *
   * `pet`（宠物主动开口）**不在此列**：那不是「回答用户这一轮」，按没有上文处理，
   * 实现方应把它归并成 `null`。
   */
  lastLedgerLane?(): 'live' | 'cascade' | 'dsh' | null;
  /**
   * 可选能力：把**委派轮**的答案回注进音频车道（omni）的上下文。
   *
   * 为什么需要：委派轮是 omni 先答了个开头、然后被掐掉交给 dsh；omni 的服务端
   * 历史里只有「用户问了什么」，**不知道 dsh 答了什么**。下一轮用户顺着 dsh 的
   * 回答追问，omni 接不上。
   *
   * @param kind 用户到底听到了没有（见 `providers.ts` 的 `InjectKind`）。
   *   **没播出去也要注**：那是这一轮的事实结论，用户下一轮问的就是它。
   */
  injectAnsweredTurn?(userText: string, said: string, kind?: InjectKind): void;
  /**
   * 可选能力：**取消在途的一轮**（宿主侧能力，走 dsh 的 `session/cancel`）。
   *
   * 传 `ticket` 时按**轮次**取消：session 层会比对当前在途轮次的代次，
   * 票据过期的取消直接丢弃 —— 否则迟到的取消会杀掉下一轮（实测踩过）。
   */
  cancelTurn?(ticket?: TurnTicket): void;
  /** 可选能力：按目标子集定向取消主轮或指定子代理/后台作业，不误杀兄弟任务。 */
  cancelTargets?(targets: CancelTargetsInput): void;
  /**
   * 可选能力：**撤回上一轮**（把已经答完的那一轮从会话历史里切掉）。
   *
   * 双向投机里取消来不及时会走到这里：dsh 那一轮已经 `completed`、`assistant/message`
   * 已经落进历史，而用户听到的是快车道的答案。不撤回的话，下一次续会话 dsh 会以为
   * 「我答过这句」，而且我们补上下文时还会给出**另一个答案**。
   *
   * 实现方式应该是「事务式」的：dsh 的会话日志是 append-only，唯一能变短的原语是
   * `session/fork`（切一段前缀长出新会话）。实现必须**自己换指针**，调用方不感知。
   */
  rollbackTurn?(ticket?: TurnTicket): void;
  /**
   * 上一次撤回的结果（{@link RollbackOutcome}，取一次就清）。补上下文时按它措辞：
   * `failed` / `unknown` / `pending` 都按「用户没听到」保守说明，`ok` / `none` 不加。
   */
  takeRollbackOutcome?(): RollbackOutcome;
  /**
   * 可选能力：**判停之前先问出去**。
   *
   * 一句 ASR 定稿时文本就定了，判停器随后只决定要不要并下一段 —— 这中间那一拍
   * 是纯等待。给了这个能力，宿主会在定稿那一刻调一次；`reply()` 拿到**一字不差**
   * 的同一句话时认领结果，文本变了就丢掉重问。
   *
   * 实现必须容忍「问了却没人来认领」（用户插话、判停并段、进程退出）。
   *
   * 返回 `true` 表示**这一趟已经在跑了**（新起跑、命中已有的、或投机被确认），
   * 宿主据此决定要不要顺手预开一条 TTS task —— 那一趟的结果马上就会来。
   */
  prefetch?(text: string): boolean;
  /**
   * 可选能力：**中间结果投机**。
   *
   * 宿主在 ASR 吐中间结果时调（比定稿早 p50 731 ms）。和 `prefetch` 的区别是
   * **文本是猜的**：实现必须自己决定「认不认」，认不了就作废，不能把猜的结果当定稿播。
   *
   * 实现必须容忍「问了却没人来认领」，也不能每版中间结果都发一次请求
   * （一句话能有 5–14 版）。
   *
   * **返回「这一次到底有没有投出去」**。长度门槛、候选判据、次数配额全在实现侧，
   * 宿主靠这个返回值判断「这段语音还算不算有投机机会」—— 无条件当成功的话，
   * 一句被门槛挡掉的「嗯」会把整段语音的机会用光（真机 `20261119-071340` 三轮）。
   */
  speculatePartial?(text: string): boolean;
  /**
   * 可选能力：**掐掉在途的预跑 / 投机**（`why` 只进日志，不参与决策）。
   *
   * 由内核的 `abortEngine` 端口调用（见 `kernel-runtime.ts`）：交给 dsh、被新轮顶掉、
   * 被插话 —— 这三种情况下那一趟的答案**已经确定不会被采用**，不掐就会一直跑到
   * 首字 1200 ms / 整句 2800 ms 的超时，白占一条连接，还会让下一轮的投机配额白白用光。
   *
   * 实现方应当把配额一起归零：一次中止不该吃掉后面几轮的机会。
   */
  dropPrefetch?(why: string): void;
  /**
   * 可选能力：**硬中断**（`SIGINT` 给 dsh 子进程，等同 TUI 里 Ctrl-C）。
   *
   * 会杀掉进程，下一轮要重启并 resume（实测多花 ~2 s）。只在「这一轮肯定不要了、
   * 且短时间内不会再问」时才划算，调用方自己判断。
   */
  interruptTurn?(): void;
  /**
   * 可选能力：**放手**——不取消 dsh 那一轮，只把「有人在等它」这件事摘掉。
   *
   * 委派轮撞上插话时用这个替掉 `cancelTurn`：工具已经跑过的活儿不会因为
   * `session/cancel` 消失（bash 照样跑完），取消只省下最后那一步总结，却把
   * **用户唯一能听到的答案**一起丢了。放手之后它答完时没有等待者，
   * 走「没有任何一轮」的播报链路（`setAnnouncer`）说出来 —— 与后台任务结算同一口。
   */
  detachTurn?(ticket?: TurnTicket): void;
  /**
   * 可选能力：慢车道**手上有没有活儿**（含放手的委派轮）。
   *
   * 用户说「算了 / 别查了」时要据此决定是否真的发取消：没有在跑的东西，那就是一句
   * 普通闲聊，不该去打扰 dsh。
   */
  dshBusy?(): boolean;
  /**
   * 可选能力：宿主上是否仍有未结算的后台工作（运行中子代理或 `run_in_background` 作业）。
   * 供编排层在总线无记录（例如仅由宿主看门狗发现或重连恢复）时，仍把用户取消转交宿主中断。
   */
  hasActiveBackgroundWork?(): boolean;
  /**
   * 可选能力：**后台任务状态**的一句话事实（「在跑什么 / 刚跑完什么 / 什么都没有」）。
   *
   * 数据来自 dsh 自己发的事件（`job/registered`、`job/settled`、`subagent/catalog`），
   * 不用额外发请求。给快车道用来**照实回答**「好了吗 / 查到没」，而不是瞎编进度。
   */
  taskStatus?(): string;
  /** Pure Live 模式下接收后台任务完成汇报（路由到 DialogRuntime 的播报空窗） */
  setTaskReporter?(cb: ((report: BackgroundTaskReport) => void) | null): void;
  /** Pure Live 模式下接收纯内存播报优先级门控控制器（路由到 DialogRuntime/AnnounceScheduler） */
  setAnnouncePriorityController?(ctrl: AnnouncePriorityController | null): void;
  /** 显式取消所有在途后台任务（「算了 / 别查了」）；返回是否确实取消了任务 */
  cancelBackgroundTasks?(): boolean;
  /** 可选能力：按 ADR-0005 用新 attempt 续作 local continuable subagent。 */
  continueSubagent?(input: ContinuationInput): Promise<ContinuationResult>;
  /**
   * 可选能力：**用户明确要求重试**某个后台任务（ADR-0005 §8「重试」）。
   *
   * 这是重试的唯一入口：恢复、超时、断线等任何自动路径都不得调用。实现方
   * 只在**有持久账本**时提供它；没有账本时保持 `undefined`，旧协议不变。
   *
   * 返回值是结构化结果（{@link BackgroundRetryOutcome}），不靠抛错表达「没派出去」。
   */
  retryBackgroundTask?(
    taskId: string,
    reason?: string,
  ): Promise<BackgroundRetryOutcome>;
  /**
   * @param note 可选的**上下文注记**（例如"上一轮被打断、还剩哪句没说"）。
   *   实现方应当把它和用户话术分开，别让模型以为这是用户说的。
   * @param turn 本轮票据（`{no, gen}`）。**轮次令牌的唯一来源是 `DialogFsm`**：
   *   上游取消要靠它判断"这是不是还在跑的那一轮"。
   */
  reply(
    userText: string,
    image?: AgentImage,
    note?: string,
    turn?: TurnContext,
  ): Promise<AgentReplyView>;
  /**
   * 可选：agent 在**没有任何一轮**的情况下主动要说的内容（后台任务完成汇报）。
   *
   * 传 `null` 表示当前没有连接可播报。实现方（`VoiceAgent`）负责把原始文本
   * 清洗成可朗读的句子；编排层只管什么时候播、能不能播。
   *
   * `emotion` 是模型写在回复开头的情绪标签。以前这条口只传 `speech`，后台
   * 汇报的语气标签在这里就被截掉了 —— 模型写 `[开心]跑完了`，播出来还是平静。
   */
  setAnnouncer?(cb: AgentAnnouncer | null): void;
  /** 可选：宿主原生终局事件（`job/settled` / `subagent.finished`）到达时即时通知执行层落账。 */
  setNativeSettledHandler?(cb: ((event: HostSettledEvent) => void) | null): void;
  /** 可选：宿主原生取消/中止事件到达时即时闭环账本与本地任务相位。 */
  setNativeCancelledHandler?(cb: ((event: HostCancelledEvent) => void) | null): void;
  /** 可选：活跃子代理只读阶段进度事件回调（不写账、不结算）。 */
  setNativeProgressHandler?(cb: ((event: HostProgressEvent) => void) | null): void;
  /**
   * 可选能力：**放手那一轮**（委派轮被打断、但没取消）跑完之后，把答案交出来。
   *
   * 与 `setAnnouncer` 的分工：`setAnnouncer` 是"播出去"，用户已经在问新问题时不该
   * 补播；这条是"记下来"—— 无论用户听没听到，都要回注记忆，否则用户之后提起这件
   * 事，两条车道都当没发生过。
   *
   * `spoken` 表示这次答案会不会顺带播出去（播报口还挂着、也没人在等新答案）。
   */
  setDetachedAnswerSink?(
    cb: ((userText: string, answer: string, spoken: boolean) => void) | null,
  ): void;
  /**
   * 可选能力：**这一轮交给慢车道了**，编排层可以给用户一句回执（「我看看。」）。
   *
   * 快车道判定自己答不了（本地判据否决 / 暗号 / 超时 / 空答复）时叫一次。
   * 真机上这类轮次从停嘴到出声是 1.8–2.9 s，中间一片安静，用户会以为没听见。
   *
   * 只在**这一轮还没出声**时才有意义，编排层自己看票据与在途状态决定要不要说。
   */
  setDelegateHook?(cb: ((reason: DelegateReason) => void) | null): void;
}

/** STT 会话：一次连接一个，流式喂 PCM。 */
export interface SttSession {
  /**
   * 喂一块 PCM16 16 kHz mono。
   *
   * @param voiced 这一帧能量门判为「有声」吗（`EnergyGateDecision.voiced`）。
   *
   * 为什么要传：`qwen-realtime-asr` 在 commit 之后、定稿之前的窗口里会**暂存**
   * 音频（那段时间 append 上来的会被服务端丢掉，见该文件的 `heldDuringDecode`）。
   * 而尾静音也会被 `onSpeech` 一路灌进来 —— 攒下来的纯静音补推上去会让服务端
   * 稳定吐一个幻觉定稿（实测 150 ms 纯静音 → 「嗯。」）。所以暂存要能区分有声帧。
   *
   * 不传 = 调用方不知道（老路径），实现方按「全都有声」保守处理。
   */
  feed(pcm: Buffer, voiced?: boolean): void;
  /** 「这段说完了」：请求厂商出最终结果（不必关闭连接）。 */
  hangup(): void;
  close(): void;
  /**
   * 可选能力：**端点由我们说了算**。
   *
   * 服务端 VAD 的静音窗有硬下限（NLS `max_sentence_silence` 与 DashScope
   * `silence_duration_ms` 都是 200 ms，低于它填了也不生效 —— 实测回执会原样
   * 回 100/150，但判停时刻和 200 完全重合）。关掉服务端 VAD 之后，由宿主在
   * 静音到点时调 `commit()` 封段，静音窗从此是我们自己的旋钮。
   *
   * 只有实现了这个方法的 provider 才需要宿主喂 `commit` 触发。
   */
  commit?(): void;
  /**
   * 可选能力：**已经真正发出去**的 commit 序号（单调递增，从 0 起）。
   *
   * 「真正发出去」是字面意思：空缓冲被 `dirty` 闸挡掉的那一发、解码窗口内被
   * 延后（`commitDeferred`）的那一发，**都不占号**。宿主曾经自己维护这份账
   * （`commit()` 一被调就 +1），于是和 ASR 实际封段对不上 —— 跳过时虚增、
   * `hangup()` 漏增，转写戴着的出生证就指错了段（见 `causal.ts`）。
   *
   * 这是**唯一**的号源：转写事件的 `commitSeq` 与它同源，宿主不要再自己数。
   */
  commitSeq?(): CommitSeq;
  /**
   * 可选能力：**下一次识别结果作废**。
   *
   * 打断时用。DashScope realtime 协议没有 `input_audio_buffer.clear`
   * （实测回 `invalid_value`），缓冲里的音频丢不掉 —— 只能照常封段，
   * 再把回来的文本扔掉。不实现这个方法就表示「作废不了，别扔」。
   */
  discard?(): void;
  /**
   * 可选能力：**手上还有一段没解完**（`commit` 已经发出去、定稿还没回来）。
   *
   * 为什么要暴露：封装段的时刻是我们定的（`commitMs`），而定稿要 261 ms ——
   * 判停那一拍（静音 200–300 ms）经常在解完之前就到了。这时开轮拿到的是**半句话**，
   * 后半句解码回来就变成「插话」，把自己这一轮掐掉。真机 `20261123-053719`
   * 第 2 轮就是这么杀了 dsh 一份正确答案（`audio_s=0.00 barge_in=1`）。
   */
  decoding?(): boolean;
  /**
   * 可选能力：等手上那段解完。没有在解的返回 `null`。
   *
   * 复位在 `onSentence` **之后**的微任务里才生效，所以等它回来时，
   * 新定稿已经进过组装器（`seq` 已经变了）—— 抢跑那一轮自然作废重排。
   */
  whenDecoded?(): Promise<void> | null;
  /** 可选能力：按 `commitSeq` 查询本段 partial 历史、commit 前稳定候选与定稿分歧。 */
  commitRecord?(commitSeq: CommitSeq): AsrCommitRecord | null;
}

export interface SttHandlers {
  /**
   * 中间结果（边说边出字），可选。
   *
   * @param commitSeq 这段增量所属那一发 commit 的**因果出生证**（见 `causal.ts`）。
   *   解码窗口里的增量是**正在解的那一发**（可能是旧段）；空闲时用户新开口的
   *   增量属于**下一发**。不传 = 这个 provider 不提供因果坐标，宿主一律
   *   判「不是旧段」——宁可让一次插话通过，也不能凭空吞掉一轮回答。
   */
  onPartial?: (text: string, commitSeq?: CommitSeq) => void;
  /**
   * 一句说完。`index` 是本次连接内的句序。
   *
   * @param commitSeq 产出这句定稿的**那一发** commit 的序号。`undefined` =
   *   这个 provider 不提供因果坐标（服务端 VAD 判句，如 `aliyun-asr`）。
   */
  onSentence: (text: string, index: number, commitSeq?: CommitSeq) => void;
  onError?: (error: Error) => void;
}

/** STT provider：每次连接 `open()` 一个新会话。 */
export interface SttProvider {
  readonly name: string;
  /**
   * 可选能力声明：是否支持客户端手动封段（`commit()`）。
   * 缺省为 `false`（服务端 VAD 判句，如 `aliyun-asr`）；
   * `qwen-realtime`、`openai-realtime` 或自定义手动封段插件可声明为 `true`，
   * 让配置层与 `VOICE_PIPELINE=live` 按能力判据放行，而不是硬编码厂商名。
   */
  readonly supportsManualEndpoint?: boolean;
  /** 期望的输入采样率，固定 16 kHz（mSBC 解码后的速率）。 */
  open(handlers: SttHandlers): SttSession;
}

/** TTS provider：文本 → PCM16 mono 流。 */
export interface TtsProvider {
  readonly name: string;
  /** 输出采样率。**必须由 provider 声明**，不要在宿主里另配一份。 */
  readonly sampleRate: number;
  /**
   * 可选能力：**预建连接**。
   *
   * TTS 是进程级单例，连接在第一次合成时才懒建（冷连接 ~590 ms vs 复用 ~350 ms，
   * 差的那 ~170 ms 是 TCP+TLS+Upgrade）。宿主在设备连上时调一次，把这笔钱挪到
   * 「用户还没开口」的空窗里。失败必须自己咽掉，下次合成会重建。
   */
  warm?(): void;
  /**
   * 可选能力：**预开一条合成 task**（`run-task` → `task-started`，先不送文本）。
   *
   * 为什么：`tts.task` 拆出来，`建立`（run-task → task-started）p50 **66 ms**，
   * 且它与合成**串行** —— `runFeed` 要等第一段文本才发 run-task，`continue-task`
   * 又要等 task-started。定稿时正文还没到，正好能把这 66 ms 吞掉。
   *
   * **和谁回答无关**：快车道和 dsh（`speculate` 双轨）都要经过同一个 TTS，所以宿主在
   * **定稿**那一刻就调一次，两条车道谁赢都由下一个 `synthesize*` 直接认领。
   * 幂等：在途、或已有一条等着被认领，再调直接返回。
   *
   * 探针实测：run-task 之后等 0.3 / 1 / 2 / 3 / 4.5 s 再送文本都正常，首包 296–318 持平。
   * **但空 task 不能 `finish-task`**（服务端回 `Please ensure input text is valid.`
   * 并让整条连接后续 task 静默挂死），所以没被认领的预开只能**弃连接**（TTL 3 s）。
   *
   * 调用方不用配对认领：下一个 `synthesize` / `synthesizeStream` 自动接管。
   */
  prewarm?(): void;
  /**
   * 可选能力：**关闭底层连接**（宿主退出 / 测试收尾用）。
   *
   * 必须幂等：没建过连接、已经关过、连续调多次都不能抛错。
   * 关掉之后下一次 `synthesize*` 应当自己重建（懒加载语义）。
   */
  close?(): void;
  /**
   * 边生成边合成（可选）：文本块一进来就送服务端，首包与模型生成重叠。
   * 没实现就退回 {@link synthesize} 整段合成。
   */
  synthesizeStream?(chunks: AsyncIterable<string>, emotion?: string): AsyncIterable<Buffer>;
  /**
   * @param emotion 情绪 key（见 `emotion.ts`）。provider 自己决定怎么用：MiMo 拿它
   *   拼风格提示词。不认识/不传就按默认语气合成。
   */
  synthesize(text: string, emotion?: string): AsyncIterable<Buffer>;
}

// ------------------------------------------------------------------ 调试用实现

/** 不识别任何语音：喂进来的东西直接丢掉。用于只测 TTS/播放的链路。 */
export function noopStt(): SttProvider {
  return {
    name: 'noop',
    open: () => ({ feed: () => {}, hangup: () => {}, close: () => {} }),
  };
}

/**
 * 不出声：synthesize 产出一段静音。用于只测 STT/Agent 的链路。
 *
 * `sampleRate` **必填**：默认值只能猜某个厂商的采样率，猜错了会让播放端按错的
 * 速率播放（1.5 倍速升调那个坑）。交给调用方显式声明。
 */
export function silentTts(sampleRate: number, seconds = 0.5): TtsProvider {
  return {
    name: 'silent',
    sampleRate,
    async* synthesize(text: string) {
      // 空白文本不合成：调用方偶尔会拿清洗后的空串来试，产出一段静音会被当成
      // 「这一轮说过话」。零音频是明确语义，不是漏了。
      if (text.trim() === '') return;
      const bytes = Math.round(sampleRate * 2 * seconds);
      yield Buffer.alloc(bytes);
    },
    close() {
      // 没有底层连接；存在只是为了满足 `TtsProvider.close?` 的幂等契约。
    },
  };
}

/**
 * 回显 Agent：把用户说的话原样念回去。
 *
 * 用途：不接任何 LLM 就能验「STT 出文本 → 一轮 → TTS → 下发」整条链路。
 */
export function echoAgent(): AgentProvider {
  return {
    name: 'echo',
    reply: async (userText) => ({ text: userText, speech: userText }),
  };
}

/**
 * 罐头 STT：不收真实音频，累计到 `afterBytes` 就吐一句固定话。
 *
 * 用途：不动嘴、不接厂商，也能把一轮对话跑完（配合 `silentTts` + `echoAgent`）。
 * **只用于开发/冒烟**，别拿它当默认值。
 */
export function cannedStt(
  sentence = '你好，这是一句测试。',
  afterBytes = 32 * 1024,
): SttProvider {
  return {
    name: 'canned',
    open: (handlers) => {
      let seen = 0;
      let fired = false;
      let closed = false;
      return {
        feed: (pcm) => {
          if (closed || fired) {
            return;
          }
          seen += pcm.length;
          if (seen >= afterBytes) {
            fired = true;
            handlers.onSentence(sentence, 1);
          }
        },
        hangup: () => {},
        close: () => { closed = true; },
      };
    },
  };
}
