/**
 * 阿里云 CosyVoice 流式语音合成（DashScope WebSocket）。
 *
 * 为什么换：MiMo 走 `/v1/chat/completions`（不是专用 TTS 端点），首包 ~700 ms
 * 且抖动极差 470 ms。CosyVoice 复用同一条 WebSocket 后实测 **~350 ms、极差 < 80 ms**。
 *
 * 几条实测结论决定了这里的写法，别凭直觉改（数字都可用 `scripts/probe-cosyvoice-warm.mjs` 复算）：
 *
 * 1. **必须复用连接**。新连接 ~590 ms 里 ~170 ms 是 TCP+TLS+Upgrade，~60 ms 是
 *    run-task 分配会话，只有剩下那部分是合成。复用同一条 WS 串行跑下一个 task
 *    时前两段几乎归零。
 * 2. **系统音色比复刻音色快，而且方差小**。同一账号、同一区域、同一时刻测：
 *      v3-flash + 系统音色     350–390 ms（单调分布）
 *      v3-flash + 复刻音色     500 ms（305–832，双峰）
 *    → 系统音色是唯一「又快又稳」的选项，所以默认用它。
 * 3. **v3.5-flash 在本账号上并不更快**，尽管官方宣传「tokenizer 帧率减半、首包降低 35%」。
 *    为了排除「音色落在慢池」的干扰，专门在同一时刻创建了一对只差模型的复刻音色：
 *      v3-flash 复刻 500 ms / v3.5 复刻 664 ms（短句，各 8 轮）
 *      v3-flash 复刻 491 ms / v3.5 复刻 711 ms（90 字长句）
 *    两档都慢约 165–220 ms，长句也没逆转。所以选 v3-flash。
 * 4. **音色挑对了才有 `instruction`**。同为 v3-flash 档：
 *      `longanhuan`    ✅ 吃 `你说话的情感是happy。`
 *      `longanhuan_v3` ❌ 428；它只认方言写法（`请用山东话表达。`）
 *    文档里「角色/场景/身份」那几种写法在这两个音色上都是 428，别混用。
 * 5. **`instruction` 和 `rate`/`pitch` 能叠加，且不增加首包**
 *    （happy 基准 351 ms；+rate 1.15 → 377 ms；+pitch 1.1 → 352 ms）。
 *    所以情绪用 instruction 表达语义，rate/pitch 只做细微区分 —— 但**默认部署
 *    不开 instruction**（系统音色会 428），详见 {@link DEFAULT_COSYVOICE_EMOTION_MODE}。
 * 6. **一个 task 报错后这条连接上后续 task 全部静默挂死**，必须弃连接重连
 *    （见 `Connection` 的失败处理）。探针里不重连会把「连接废了」误判成「模型慢」。
 * 7. **句尾自带几百毫秒数字静音**（「嗯。」1040 ms 里有约 600 ms 是 −113…−93 dBFS
 *    的底噪）。这些块直接丢，但要留住句间停顿 —— 见 {@link isSilentChunk}。
 *
 * `enable_ssml` 不能开：一旦为 true 只允许一次 continue-task，和「边生成边送文本」
 * 互斥，而流式送文本是首包延迟的下一个优化点。
 */

import { randomUUID } from 'node:crypto';

import WebSocket from 'ws';

import { asEmotion, cleanForSpeech, type Emotion } from './emotion.ts';
import type { TtsProvider } from './providers.ts';

const DEFAULT_URL = 'wss://dashscope.aliyuncs.com/api-ws/v1/inference';
const DEFAULT_MODEL = 'cosyvoice-v3-flash';
/**
 * 龙安欢：欢脱元气女，20~30 岁 —— 最贴人设的「明亮清甜」。
 *
 * **别写成 `longanhuan_v3`**：那个是同一档下的另一个音色，只认方言指令，
 * 传情感指令会 428（见文件头第 4 条）。
 */
const DEFAULT_VOICE = 'longanhuan';

/**
 * `COSYVOICE_EMOTION_MODE` 没设置时的默认情绪表达方式。
 *
 * **默认 `prosody`**，不是 `instruction`：默认部署用的是系统音色，而系统音色配
 * `instruction` 会被服务端回 428（`Engine return error code: 428`），整句合成失败；
 * `prosody`（只调 rate/pitch）对任何音色都成立。`instruction` 只在复刻/设计音色上
 * 有效，而且首包多 ~90 ms —— 想用就显式打开（`COSYVOICE_EMOTION_MODE=instruction`
 * 或 `useInstruction: true`）。
 *
 * 与生产 `main.ts` 的口径一致（那里是 `=== 'instruction'`，未设置即走 prosody）。
 * 两边别再各写一个字面量：默认值只在这里定义一次。
 */
export const DEFAULT_COSYVOICE_EMOTION_MODE: 'prosody' | 'instruction' = 'prosody';

/** CosyVoice 输出的 PCM16 单声道采样率（与 MiMo 相同，宿主不用改） */
export const COSYVOICE_SAMPLE_RATE = 24_000;

/** WebSocket 握手超时默认上限（`<= 0` 关闭）。 */
export const DEFAULT_CONNECT_TIMEOUT_MS = 10_000;

/** 任务合成阶段连续无音频块且未收尾的超时默认上限（`<= 0` 关闭）。 */
export const DEFAULT_CHUNK_TIMEOUT_MS = 15_000;

/** 流式合成等待上游首批文本的默认超时上限（`<= 0` 关闭；须覆盖正常 LLM 思考/工具调用预算）。 */
export const DEFAULT_FIRST_TEXT_TIMEOUT_MS = 60_000;

/** `pump()` 音频块队列默认上限，防慢消费者导致内存无界增长。 */
export const DEFAULT_MAX_BUFFERED_CHUNKS = 256;

/** run-task 的音量。三处开 task 共用这一份，避免各写一个 50。 */
const DEFAULT_VOLUME = 50;

/**
 * 情绪 →（语速, 音调）。**叠加在 instruction 之上的细微区分**。
 *
 * 实测 rate 严格按比例缩放音频字节数（1.15 → −13%，0.9 → +6.4%），所以这些
 * 数值是可预期的，不是玄学调参。纯 rate/pitch 模式（音色不支持 instruction 时）
 * 也用它。
 */
export const EMOTION_PROSODY: Record<Emotion, { readonly rate: number; readonly pitch: number }> = {
  happy: { rate: 1.00, pitch: 1.00 },
  proud: { rate: 1.12, pitch: 1.10 },
  surprised: { rate: 1.05, pitch: 1.18 },
  calm: { rate: 1.00, pitch: 1.00 },
  worried: { rate: 0.95, pitch: 0.97 },
  sulk: { rate: 0.88, pitch: 0.90 },
  angry: { rate: 1.15, pitch: 1.12 },
  disgust: { rate: 0.95, pitch: 0.88 },
};

/**
 * 情绪 → 阿里云 Instruct 文本。
 *
 * **必须是这个固定句式，结尾句号不能省**。实测（`cosyvoice-v3-flash` + `longanhuan`）：
 * - `你说话的情感是<值>。` —— 7 个值全部有效：
 *   neutral / happy / surprised / angry / sad / fearful / disgusted
 *   本项目 8 个情绪映射到这 7 个值（`得意` 借 `happy`，靠 rate/pitch 区分）
 * - `你正在进行<场景>，你说话的情感是<值>。` → 428
 * - `你说话的角色是<角色>，你说话的情感是<值>。` → 428
 *
 * 所以不要照抄文档里那几种"更花"的写法；在这两个音色上只有单一情感句式可用。
 * 得意/委屈这类细分靠 {@link EMOTION_PROSODY} 叠加 rate/pitch 区分。
 */
export const EMOTION_INSTRUCTIONS: Record<Emotion, string> = {
  happy: '你说话的情感是happy。',
  proud: '你说话的情感是happy。',
  surprised: '你说话的情感是surprised。',
  calm: '你说话的情感是neutral。',
  worried: '你说话的情感是fearful。',
  sulk: '你说话的情感是sad。',
  angry: '你说话的情感是angry。',
  disgust: '你说话的情感是disgusted。',
};

export class CosyVoiceError extends Error {}

/** 首批文本等待超时的内部细分错误（仍是 `CosyVoiceError`，供 `pump()` 精确识别健康空闲复用场景）。 */
class FirstTextTimeoutError extends CosyVoiceError {}

/** Node 32 位有符号定时器上限（防超大有限毫秒值回绕成 1 ms）。 */
const NODE_TIMER_MAX = 2_147_483_647;

export interface CosyVoiceOptions {
  /** DashScope 的 API key（`sk-` 开头），不是阿里云 AK/SK */
  readonly apiKey?: string;
  readonly url?: string;
  readonly model?: string;
  readonly voice?: string;
  readonly sampleRate?: number;
  /**
   * 情绪是否用 `instruction` 表达。不传时看 `COSYVOICE_EMOTION_MODE`，
   * 再缺省就是 {@link DEFAULT_COSYVOICE_EMOTION_MODE}（`prosody`）。
   *
   * 换成不支持 `instruction` 的音色（比如 `longanhuan_v3`，只认方言指令）时必须
   * 保持关闭，否则每句话都会 `Engine return error code: 428`。
   */
  readonly useInstruction?: boolean;
  /** 空闲多久后主动关连接（默认 5 分钟，避免长连接被服务端静默掐掉后下一句话付握手钱） */
  readonly idleCloseMs?: number;
  /**
   * 每个 task 收首块时回调一次：`setup_ms` = run-task → task-started，
   * `first_ms` = 首批文本送出 → 首块音频。
   *
   * 这两段**长得很像但治法完全不同**（`setup` 慢 = 还没轮到我们/进程被卡，
   * `first` 慢 = 合成），所以常开、进档案，不必再开 `COSYVOICE_TRACE` 从控制台捞
   * （见 `docs/OPS-RECORD.md` §12.8.1）。
   */
  readonly onTask?: (info: {
    readonly setup_ms: number;
    readonly first_ms: number;
    /**
     * `task-started` → 首批文本送出，**我们这侧**的空档（等模型吐第一段字 / 等攒够批）。
     *
     * 加这一段是为了能把「首块慢」拆到底：`setup` 慢 = 还没轮到我们，
     * `feed` 慢 = 我们自己没供上字，`first` 慢 = 服务端合成慢。
     * 非流式（`run`）没有分批送字，报 -1。
     */
    readonly feed_ms: number;
    readonly stream: boolean;
    /** 这一趟是不是认领了 `prewarm()` 预开的 task（判「预热省没省下来」就看它） */
    readonly prewarmed: boolean;
    /**
     * 这条 task 是不是**这条连接上的第一个**（还没有 task 收尾过）。
     *
     * 与 `conn_idle_ms` 一起用来切开「`setup_ms` 300+ 是连接状态」和「是厂商侧
     * 处理」。旧档案没有这两个字段 → `null` / `-1`。
     */
    readonly conn_new: boolean | null;
    /** run-task 发出时距上一个 task 的 `task-finished`（厂商自己说做完了）多久 */
    readonly conn_idle_ms: number;
    /** 这条连接上**已经收尾**的 task 数（0 = 这是第一条） */
    readonly conn_tasks: number;
    /**
     * 对端 `IP:端口`。用来把 `setup_ms` 双峰（65 / 335）分成「落到不同节点」
     * 和「同一节点状态差异」。取不到是空串。
     */
    readonly conn_peer: string;
  }) => void;
  /**
   * 流式 task 收尾时回调一次，带**分批送达明细**（`tts.done` 事件）。
   *
   * 为什么不在首块时就报：`finish-task` 和最后一批文本都在首块之后，
   * 而这两样正是判断「首包慢是不是在等后头的字」要看的东西。
   */
  readonly onDone?: (info: {
    readonly setup_ms: number;
    readonly first_ms: number;
    readonly feed_ms: number;
    readonly prewarmed: boolean;
    /** 一共送了几批 */
    readonly batches: number;
    /** 送出去的总字数（清洗后） */
    readonly chars: number;
    readonly first_text_ms: number;
    readonly last_text_ms: number;
    readonly finish_ms: number;
    readonly head: readonly FeedStep[];
    /** 最后一批；批数不超过 `FEED_TRACE_HEAD` 时为 null（已经在 `head` 里了） */
    readonly tail: FeedStep | null;
  }) => void;
  /**
   * 首块迟迟不到时**在看门狗里**报一次（`tts.stall`）。
   *
   * 触发点是「请求送出去之后 `stallProbeMs` 还没收到首块」，**不是**「首块到达时」——
   * 后者是**事后**：重传包已送达、ACK 已回，内核立刻把 `unacked` 清零、`rto` 退回
   * ~250，采到的只能是恢复后的样子（2026-11-22 那场 4291 ms 就是这么看不出原因的）。
   * 只有在这时候采，`unacked > 0`、`rto` 还挂在退避阶梯上，才是案发现场。
   */
  readonly onStall?: (info: {
    /** 从「请求送出去」到看门狗触发 */
    readonly elapsed_ms: number;
    /** 这条连接的本端端口 —— 调用方按它精确采 `ss -tin`（ASR 和 TTS 常连同一个对端） */
    readonly local_port: number;
    readonly task_id: string;
  }) => void;
  /**
   * 看门狗多久触发（默认 {@link STALL_PROBE_MS}）。只给测试用，线上不用调。
   */
  readonly stallProbeMs?: number;
  /** WebSocket 握手超时（毫秒，默认 {@link DEFAULT_CONNECT_TIMEOUT_MS}）；`<= 0` 关闭。 */
  readonly connectTimeoutMs?: number;
  /** 任务活动/完成看门狗超时（毫秒，默认 {@link DEFAULT_CHUNK_TIMEOUT_MS}）；`<= 0` 关闭。 */
  readonly chunkTimeoutMs?: number;
  /** 流式合成等待上游首批文本超时（毫秒，默认 {@link DEFAULT_FIRST_TEXT_TIMEOUT_MS}）；`<= 0` 关闭。 */
  readonly firstTextTimeoutMs?: number;
  /** `pump()` 音频块队列上限（默认 {@link DEFAULT_MAX_BUFFERED_CHUNKS}）。 */
  readonly maxBufferedChunks?: number;
}

/** 流式 task 里一次 `continue-task` 的送达明细（`tts.done` 的 `head` / `tail` 元素） */
export interface FeedStep {
  /** 这一批送完之后的累积字数 */
  readonly chars: number;
  /** 相对 run-task 发出时刻的毫秒数 */
  readonly at: number;
  /** 这一批是否以标点结尾（1/0）—— 有些流式合成等到标点才出声 */
  readonly punct: number;
}

/** 阿里云的 task_id 必须 32 位无横线；`randomUUID()` 默认带横线会被拒。 */
const hex32 = (): string => randomUUID().replace(/-/g, '');

/** 两条情绪在 prosody 模式下是否**等价**（rate/pitch 相同 → 能共用同一条预开 task） */
export function sameProsody(a: Emotion, b: Emotion): boolean {
  return EMOTION_PROSODY[a].rate === EMOTION_PROSODY[b].rate
    && EMOTION_PROSODY[a].pitch === EMOTION_PROSODY[b].pitch;
}

/**
 * `tts.done` 逐批记多少条。
 *
 * 首包只取决于开头那几批：首批送出去之后服务端攒到能出声的量就开口了，
 * 后面第 20 批什么时候到不影响首包。所以只记前 4 批 + 最后一批。
 */
const FEED_TRACE_HEAD = 4;

/**
 * 「首块迟迟不到」的看门狗阈值。
 *
 * 正常首块 330–380 ms（2026-11-22 长连接 15 轮实测中位 352、p90 367），
 * 取 600 留一倍余量 —— 不会在正常轮误报，而真卡住时（那两轮 2301 / 4292）
 * 600 ms 早就到了，`unacked` 还挂着、`rto` 还在退避阶梯上。
 */
const STALL_PROBE_MS = 600;

/** 一批文本是否以标点结尾（决定 `FeedStep.punct`） */
const ENDS_WITH_PUNCT = /[。，、！？；：…,.!?;:]\s*$/u;

/** `nextWithAbort()` 在取消时返回的哨兵值（不是上游真的 `done`） */
const ABORTED = Symbol('cosyvoice.aborted');

/**
 * 等上游迭代器的下一项，同时响应取消信号。
 *
 * 为什么不能用 `for await`：当上游的 `next()` 永远不 resolve（沉默的文本流）时，
 * 对生成器调用 `return()` 会排在那个挂起的 `next()` 后面 —— 取消信号永远进不来。
 * 这里把「取消」与「下一项」做成 race，取消时立刻返回 {@link ABORTED}，调用方在
 * `finally` 里再 `return()` 上游；同时及时摘掉监听器，避免每批文本泄漏一个回调。
 */
function nextWithAbort<T>(
  iterator: AsyncIterator<T>,
  signals: readonly (AbortSignal | undefined)[],
): Promise<IteratorResult<T> | typeof ABORTED> {
  const live = signals.filter((item): item is AbortSignal => item !== undefined);
  if (live.some((item) => item.aborted)) return Promise.resolve(ABORTED);
  return new Promise<IteratorResult<T> | typeof ABORTED>((resolve, reject) => {
    let settled = false;
    const cleanup = (): void => {
      for (const item of live) item.removeEventListener('abort', onAbort);
    };
    const onAbort = (): void => {
      if (settled) return;
      settled = true;
      cleanup();
      resolve(ABORTED);
    };
    for (const item of live) item.addEventListener('abort', onAbort, { once: true });
    iterator.next().then(
      (result) => {
        if (settled) return;
        settled = true;
        cleanup();
        resolve(result);
      },
      (error: unknown) => {
        if (settled) return;
        settled = true;
        cleanup();
        reject(error);
      },
    );
  });
}

/**
 * 一块音频是不是**数字静音**。
 *
 * CosyVoice 会在句尾吐好几百毫秒的静音（实测「嗯。」总共 1040 ms，其中
 * 最后 4 块约 600 ms 是 −113…−93 dBFS 的底噪）。这些数据对听感没有任何贡献，
 * 却会让设备多播一段无声、让状态机晚 ~600 ms 才回到 listening。
 *
 * 阈值取 −80 dBFS：16 bit 满量程是 0 dBFS，−80 dBFS 已经接近 1 LSB，
 * 正常说话（哪怕很轻）不会掉到这里。
 */
export function isSilentChunk(chunk: Buffer, thresholdDb = -80): boolean {
  if (chunk.length < 2) {
    return true;
  }
  let sum = 0;
  const samples = chunk.length >> 1;
  for (let i = 0; i + 1 < chunk.length; i += 2) {
    const s = chunk.readInt16LE(i);
    sum += s * s;
  }
  const rms = Math.sqrt(sum / samples);
  if (rms === 0) {
    return true;
  }
  return 20 * Math.log10(rms / 32_768) < thresholdDb;
}

interface RunTaskArgs {
  readonly text: string;
  readonly emotion: Emotion;
}

/**
 * 句首裁切：把第一块里开头的低电平样本削掉。
 *
 * 为什么不能只靠 {@link isSilentChunk}：那个判据是**按整块**算 RMS，而服务端吐的
 * 第一块经常是「120 ms 数字静音 + 起始音」混在一起 —— 整块 RMS 被语音拉高，
 * 静音就跟着推出去了。实测下行开头 146 ms 里前 120 ms 是 −90 dBFS、之后跳到
 * −15 dBFS，用户听到的第一个字被整体推后。
 *
 * 按 5 ms 窗口找第一个超过门槛的位置，再往前留 10 ms 保护起音。整块都低于门槛
 * 时**不动** —— 宁可多播一点，也别把轻声的开头削掉。
 */
export function trimLeadingSilence(chunk: Buffer, sampleRate: number, floorDb = -45): Buffer {
  const winBytes = Math.max(2, Math.round(sampleRate * 0.005)) * 2;
  const maxScan = Math.min(chunk.length, Math.round(sampleRate * 2 * 0.4));
  for (let off = 0; off + 1 < maxScan; off += winBytes) {
    const end = Math.min(off + winBytes, chunk.length);
    let sum = 0;
    let n = 0;
    for (let i = off; i + 1 < end; i += 2) {
      const s = chunk.readInt16LE(i);
      sum += s * s;
      n += 1;
    }
    const rms = Math.sqrt(sum / Math.max(1, n));
    if (20 * Math.log10(Math.max(rms, 1e-9) / 32768) > floorDb) {
      const keepFrom = Math.max(0, off - Math.round(sampleRate * 2 * 0.01));
      return chunk.subarray(keepFrom);
    }
  }
  return chunk;
}

/** 连接生死。可用性只看它是 `open` 且套接字已经 OPEN，不再另存 `closed` / `failed`。 */
type ConnLife = 'open' | 'closed' | 'failed';

/** run-task 发出那一刻的连接快照（`tts.task` 的 conn_* 字段） */
interface ConnSnap {
  readonly isNew: boolean;
  readonly idleMs: number;
  readonly tasks: number;
}

/**
 * 这条连接上的唯一任务槽。
 *
 * 以前拆在 `starting`（等 task-started 的 Promise）、`pending`（预开好还没人认领）
 * 和 `sink !== null`（正在跑）三处，`canStartTask` / `isIdle` 靠与运算拼，漏看一处
 * 就会把新 task 送进一条还占着的连接。现在只许处于下面四相之一。
 */
type TaskSlot =
  | { readonly phase: 'idle' }
  | { readonly phase: 'starting'; readonly taskId: string; readonly ready: Promise<void> }
  | {
    readonly phase: 'prewarmed';
    readonly taskId: string;
    readonly sentAt: number;
    readonly startedAt: number;
    readonly emotion: Emotion;
    readonly conn: ConnSnap;
  }
  | { readonly phase: 'running'; readonly taskId: string };

/**
 * 一条可复用连接：串行跑 task，音频边收边吐。
 *
 * 一个 task 的完整生命周期是 run-task → continue-task → finish-task →
 * （二进制音频帧…）→ task-finished。收到 task-finished 后**同一条连接还能接着
 * 跑下一个 task**，这正是 247 ms 的来源。
 */
class Connection {
  private readonly ws: WebSocket;
  private readonly ready: Promise<void>;
  /**
   * 这条连接的生死，只有这一处。
   *
   * - `open`：还没被判死。握手没完成时也是它，但 `isUsable` 还要看套接字是不是 OPEN。
   * - `failed`：`task-failed`、`task-started` 超时、套接字 error。不能再复用，必须重连。
   * - `closed`：主动关（空闲、弃预开、调用方中途退出、认领时发现已经不可用）。
   *
   * 置位必须**同步**发生，并且同一刻叫醒所有 waiter。只等 `close` 事件的话，
   * 中间有一段看起来还能用，下一次合成会把新 task 送进一条已经废掉的连接。
   */
  private connState: ConnLife = 'open';
  /**
   * 当前 task 的音频接收回调。
   *
   * 二进制音频帧**不带 task_id**（服务端只在 JSON 回执里带），而连接同时又只跑
   * 一个 task，所以这一路仍然是单槽。槽位占不占用看 {@link taskState}，不看它是不是 null。
   */
  private sink: ((chunk: Buffer) => void) | null = null;
  /** `task-started` 的等待者，按 task_id 分槽。`false` = 失败或超时，连接已不可用。 */
  private readonly startedWaiters = new Map<string, (ok: boolean) => void>();
  /** 等 `task-finished` / `task-failed` 的等待者，按 task_id 分槽 */
  private readonly settleWaiters = new Map<string, (error: Error | null) => void>();
  private failure: Error | null = null;
  /** 建连成功时刻（`performance.now()`），用来报首任务的 `conn_idle_ms` */
  private openedAt = 0;
  /**
   * 对端 IP:端口 —— `setup_ms` 双峰（65 / 335）要区分「两次 DNS 解析落到不同节点」
   * 和「同一节点的状态差异」。没有它就只能猜。取不到记空串。
   */
  private peer = '';
  /** 本连接上最后一个 task 的 `task-finished` 时刻；0 = 还没跑完过任务 */
  private lastFinishedAt = 0;
  /** 本连接上已经收尾（`task-finished` / `task-failed`）的 task 数 */
  private finishedTasks = 0;
  /** 探针时刻（记录**总是**做，console 那行才看 `COSYVOICE_TRACE`） */
  private traceSentAt = 0;
  private traceStartedAt = 0;
  private traceFirstAt: number | null = null;
  private readonly onTask: CosyVoiceOptions['onTask'];
  private readonly onDone: CosyVoiceOptions['onDone'];
  private readonly onStall: CosyVoiceOptions['onStall'];
  private readonly stallProbeMs: number;
  /** 「首块迟迟不到」的看门狗；首块到达就拆 */
  private stallTimer: ReturnType<typeof setTimeout> | null = null;
  /** 握手超时（`<= 0` 关闭） */
  private readonly connectTimeoutMs: number;
  /** task 活动/完成看门狗（`<= 0` 关闭） */
  private readonly chunkTimeoutMs: number;
  /** 等待首批文本的独立超时（`<= 0` 关闭） */
  private readonly firstTextTimeoutMs: number;
  private connectTimer: ReturnType<typeof setTimeout> | null = null;
  private activityTimer: ReturnType<typeof setTimeout> | null = null;
  /**
   * 连接结束时 abort，让正在等沉默上游文本的 `runFeed()` 立刻醒来。
   *
   * 只靠 `settleWaiters` 不够：`runFeed` 可能卡在 `iterator.next()` 上，
   * 根本走不到 `await done`。
   */
  private readonly stopped = new AbortController();
  /**
   * 这条连接上的唯一任务槽（idle / starting / prewarmed / running）。
   *
   * `prewarmed` 是「run-task 已发、task-started 已回，但一个字都没送」。task 只绑参数、
   * 不绑文本，所以谁来认领都行（正文和回执都走 `run`/`runFeed`）。一旦被认领就改成
   * `running`；到点没被认领只能**弃连接**（见 `beginTask` 的注释）。
   */
  private taskState: TaskSlot = { phase: 'idle' };
  /** 预开的 task 到点没人认领就作废（探针实测空窗 4.5 s 内首包都持平，留 1.5 s 余量） */
  private static readonly PREWARM_TTL_MS = 3_000;
  private warmTimer: ReturnType<typeof setTimeout> | null = null;

  /**
   * run-task 发出那一刻的连接状态。
   *
   * 用来切开「`setup_ms` 300+ 是连接状态造成」和「是厂商侧处理造成」：
   * `conn_new` = 这条连接上还没有 task 收尾过；`conn_idle_ms` = 距**上一个 task
   * 的 `task-finished`**（厂商自己说「这个 task 做完了」，不是我们的 `tts.done`
   * —— 后者之后音频还在往下发）多久。首任务报距建连多久。
   */
  private connSnapshot(sentAt: number): ConnSnap {
    const tasks = this.finishedTasks;
    if (this.lastFinishedAt === 0) {
      return {
        isNew: true,
        idleMs: this.openedAt === 0 ? -1 : Math.round(sentAt - this.openedAt),
        tasks,
      };
    }
    return { isNew: false, idleMs: Math.round(sentAt - this.lastFinishedAt), tasks };
  }

  /**
   * 这条连接的**本端端口**。看门狗用它让调用方按端口精确采 `ss -tin`。
   *
   * 为什么不能按对端 IP 过滤：ASR 和 TTS 常常连的是同一个厂商入口
   * （2026-11-22 实测两条都连同一个厂商入口），只按 IP 采会把 ASR 的
   * `retrans` 混进 TTS 的判断里。
   */
  private get localPort(): number {
    const socket = (this.ws as unknown as { _socket?: { localPort?: number } })._socket;
    return socket?.localPort ?? 0;
  }

  /**
   * 挂「首块迟迟不到」的看门狗。
   *
   * 锚点是**请求送出去的那一刻**（流式 = 首批文本送出，非流式 = run-task 送出），
   * 首块到达时由 {@link clearStallWatch} 拆掉 —— 正常轮零开销（一个 setTimeout）。
   */
  private armStallWatch(taskId: string): void {
    if (this.onStall === undefined || this.stallTimer !== null) return;
    const anchor = performance.now();
    this.stallTimer = setTimeout(() => {
      this.stallTimer = null;
      const localPort = this.localPort;
      if (localPort <= 0) return;
      this.onStall?.({
        elapsed_ms: Math.round(performance.now() - anchor),
        local_port: localPort,
        task_id: taskId,
      });
    }, this.stallProbeMs);
    this.stallTimer.unref?.();
  }

  private clearStallWatch(): void {
    if (this.stallTimer !== null) {
      clearTimeout(this.stallTimer);
      this.stallTimer = null;
    }
  }

  /**
   * 武装/刷新任务活动看门狗。
   *
   * `finish-task` 之后服务端可能**一声不响地永锁**：既不出音频，也不回
   * `task-finished`。没有这个定时器，`settleWaiters` 永不落地，串行 `chain`
   * 就永久卡死，后面每一句 TTS 都排不上。每收到一块二进制音频就刷新一次，
   * 所以正常连续输出不会被误杀。
   */
  private armActivityWatch(): void {
    if (this.chunkTimeoutMs <= 0) return;
    this.clearActivityWatch();
    this.activityTimer = setTimeout(() => {
      this.activityTimer = null;
      if (this.connState === 'open' && this.taskState.phase === 'running') {
        this.fail(new CosyVoiceError(`合成响应超时（${this.chunkTimeoutMs} ms）`));
      }
    }, this.chunkTimeoutMs);
    this.activityTimer.unref?.();
  }

  private clearActivityWatch(): void {
    if (this.activityTimer !== null) {
      clearTimeout(this.activityTimer);
      this.activityTimer = null;
    }
  }

  /**
   * 把这一次 task 的两段耗时交给宿主（`tts.task` 事件，常开）。
   *
   * 缺时刻就报 -1，**不拿 0 冒充** —— 0 会被当成「瞬间完成」混进统计里。
   */
  private reportTask(
    setup: number,
    first: number,
    stream: boolean,
    prewarmed: boolean,
    feed = Number.NaN,
    conn: ConnSnap | null = null,
  ): void {
    if (this.onTask === undefined) return;
    this.onTask({
      setup_ms: Number.isFinite(setup) ? Math.round(setup) : -1,
      first_ms: Number.isFinite(first) ? Math.round(first) : -1,
      feed_ms: Number.isFinite(feed) ? Math.round(feed) : -1,
      stream,
      prewarmed,
      conn_new: conn === null ? null : conn.isNew,
      conn_idle_ms: conn === null ? -1 : conn.idleMs,
      conn_tasks: conn === null ? -1 : conn.tasks,
      conn_peer: this.peer,
    });
  }

  /** 流式 task 收尾时把分批明细交给宿主（`tts.done`）。缺时刻同样报 -1。 */
  private reportDone(info: Parameters<NonNullable<CosyVoiceOptions['onDone']>>[0]): void {
    this.onDone?.(info);
  }

  constructor(
    url: string,
    apiKey: string,
    hooks: {
      readonly onTask?: CosyVoiceOptions['onTask'];
      readonly onDone?: CosyVoiceOptions['onDone'];
      readonly onStall?: CosyVoiceOptions['onStall'];
      readonly stallProbeMs: number;
      readonly connectTimeoutMs: number;
      readonly chunkTimeoutMs: number;
      readonly firstTextTimeoutMs: number;
    },
  ) {
    this.onTask = hooks.onTask;
    this.onDone = hooks.onDone;
    this.onStall = hooks.onStall;
    this.stallProbeMs = hooks.stallProbeMs;
    this.connectTimeoutMs = hooks.connectTimeoutMs;
    this.chunkTimeoutMs = hooks.chunkTimeoutMs;
    this.firstTextTimeoutMs = hooks.firstTextTimeoutMs;
    this.ws = new WebSocket(url, { headers: { Authorization: `Bearer ${apiKey}` } });
    this.ready = new Promise((resolve, reject) => {
      let settled = false;
      const finish = (error?: Error): void => {
        if (settled) return;
        settled = true;
        if (this.connectTimer !== null) {
          clearTimeout(this.connectTimer);
          this.connectTimer = null;
        }
        if (error === undefined) resolve();
        else reject(error);
      };
      if (this.connectTimeoutMs > 0) {
        this.connectTimer = setTimeout(() => {
          this.connectTimer = null;
          // open 与超时可能落在同一轮事件循环里：已经 open 就绝不能再判死
          if (settled) return;
          const error = new CosyVoiceError(`连接握手超时（${this.connectTimeoutMs} ms）`);
          this.fail(error);
          finish(error);
        }, this.connectTimeoutMs);
        this.connectTimer.unref?.();
      }
      this.ws.once('open', () => {
        this.openedAt = performance.now();
        // `ws` 不上层暴露对端地址，只能从底层 socket 拿（诊断用，取不到就算了）
        const socket = (this.ws as unknown as { _socket?: { remoteAddress?: string; remotePort?: number } })._socket;
        this.peer = socket?.remoteAddress === undefined
          ? ''
          : `${socket.remoteAddress}:${socket.remotePort ?? 0}`;
        finish();
      });
      this.ws.once('error', (error: Error) => {
        // 握手完成后还有连接级 error 的话交给下面那个常驻 handler，
        // 这里的职责只是别让 `ready` 永远挂着。
        if (settled) return;
        const e = new CosyVoiceError(`连接失败: ${error.message}`);
        this.fail(e);
        finish(e);
      });
      // 握手期间对端可能**不发 error 直接 close**（升级被掐、网关直接断）。
      // 不接这个事件的话 `ready` 永远挂着，`acquire()` 的 connecting 也永不释放。
      this.ws.once('close', () => {
        if (settled) return;
        const e = this.failure ?? new CosyVoiceError('连接在握手完成前关闭');
        this.shutdown('failed', e);
        finish(e);
      });
    });
    // 连接级 error 在 open 之后还要继续接住，否则会变成未处理异常
    this.ws.on('error', (error: Error) => {
      this.shutdown('failed', new CosyVoiceError(`连接异常: ${error.message}`));
    });
    this.ws.on('close', () => {
      // 套接字已经没了。若还没走过 shutdown，这里补上，把 waiter 一起叫醒。
      this.shutdown('closed', this.failure ?? new CosyVoiceError('连接已关闭'));
    });
    this.ws.on('message', (data, isBinary) => {
      if (isBinary) {
        const chunk = Buffer.from(data as Buffer);
        if (chunk.length > 0) {
          this.sink?.(chunk);
        }
        return;
      }
      let message: {
        header?: { event?: string; task_id?: string; error_message?: string; error_code?: string };
      };
      try {
        message = JSON.parse(String(data)) as {
          header?: { event?: string; task_id?: string; error_message?: string; error_code?: string };
        };
      } catch {
        // 坏帧不是任务事件。丢掉，不能让一次解析失败把这条连接的回调打崩。
        return;
      }
      const event = message.header?.event;
      // 回执都带 task_id（实测 task-started / result-generated / task-finished 全带）。
      // 万一带不上就退回「settle 掉所有等待者」—— 连接同时又只有一个 task，不会错配。
      const taskId = message.header?.task_id;
      if (event === 'task-started') {
        this.traceStartedAt = performance.now();
        this.wakeStarted(taskId);
      }
      if (event === 'task-finished') {
        this.clearActivityWatch();
        this.lastFinishedAt = performance.now();
        this.finishedTasks += 1;
        if (
          this.taskState.phase === 'running'
          && (taskId === undefined || this.taskState.taskId === taskId)
        ) {
          this.taskState = { phase: 'idle' };
          this.sink = null;
        }
        this.settleTask(taskId, null);
        return;
      }
      if (event === 'task-failed') {
        this.clearActivityWatch();
        const detail = message.header?.error_message ?? message.header?.error_code ?? '未知错误';
        const error = new CosyVoiceError(`合成失败: ${detail}`);
        this.failure = error;
        this.lastFinishedAt = performance.now();
        this.finishedTasks += 1;
        // 一个 task 失败后这条连接上后续 task 会静默挂死，必须同步弃掉并叫醒所有 waiter。
        this.shutdown('failed', error);
      }
    });
  }

  /** 叫醒某个 task 的 `task-started` 等待者；没有 task_id 时叫醒所有（只可能有一个） */
  private wakeStarted(taskId: string | undefined): void {
    if (taskId !== undefined) {
      const waiter = this.startedWaiters.get(taskId);
      if (waiter !== undefined) {
        this.startedWaiters.delete(taskId);
        waiter(true);
      }
      return;
    }
    for (const [id, waiter] of [...this.startedWaiters]) {
      this.startedWaiters.delete(id);
      waiter(true);
    }
  }

  /** 还在等 `task-started` 的人一并失败。不叫他们的话，`beginTask` 会干等满超时。 */
  private abortStarted(): void {
    for (const [id, waiter] of [...this.startedWaiters]) {
      this.startedWaiters.delete(id);
      waiter(false);
    }
  }

  /** 结束某个 task 的 `settle` 等待者；没有 task_id 时结束所有 */
  private settleTask(taskId: string | undefined, error: Error | null): void {
    if (taskId !== undefined) {
      const waiter = this.settleWaiters.get(taskId);
      if (waiter !== undefined) {
        this.settleWaiters.delete(taskId);
        waiter(error);
      }
      return;
    }
    this.settleAll(error);
  }

  /** 把还在等收尾的人全部叫醒。先复制再删，免得回调里再注册/再关掉把迭代打乱。 */
  private settleAll(error: Error | null): void {
    for (const [id, waiter] of [...this.settleWaiters]) {
      this.settleWaiters.delete(id);
      waiter(error);
    }
  }

  /**
   * 连接结束的唯一出口。主动 `close`、`fail`、套接字 `error` / `close` 都走这里。
   *
   * 第一次进来就同步标生死、清任务槽，并叫醒 `startedWaiters` 和 `settleWaiters`。
   * 已经结束过就只补一次 `ws.close()`，不再二次叫醒 —— 否则「连接已关闭」会盖掉
   * 前面那条真正的合成错误。
   */
  private shutdown(kind: 'closed' | 'failed', error: Error): void {
    if (this.connState === 'open') {
      this.connState = kind;
      if (this.failure === null) this.failure = error;
      const reason = this.failure;
      this.taskState = { phase: 'idle' };
      this.sink = null;
      this.clearWarmTimer();
      this.clearStallWatch();
      this.clearActivityWatch();
      if (this.connectTimer !== null) {
        clearTimeout(this.connectTimer);
        this.connectTimer = null;
      }
      // 叫醒还可能挂在沉默上游文本流上的 runFeed（见 `stopped` 字段）
      this.stopped.abort();
      this.abortStarted();
      this.settleAll(reason);
    }
    this.closeSocket();
  }

  /** 这条连接不能再复用。超时、`task-failed`、套接字 error 都走失败而不是普通关闭。 */
  private fail(error: Error): void {
    if (this.failure === null) this.failure = error;
    this.shutdown('failed', this.failure);
  }

  private closeSocket(): void {
    const state = this.ws.readyState;
    if (state === WebSocket.CLOSING || state === WebSocket.CLOSED) return;
    try { this.ws.close(); } catch { /* 已经关了 */ }
  }

  /** 登记一个收尾等待者。连接已经结束时立刻 resolve，避免晚到的登记再也等不到 close。 */
  private bindSettle(taskId: string): Promise<Error | null> {
    return new Promise((resolve) => {
      if (this.connState !== 'open') {
        resolve(this.failure ?? new CosyVoiceError('连接已关闭'));
        return;
      }
      this.settleWaiters.set(taskId, resolve);
    });
  }

  /**
   * 预开那趟还在等 `task-started`（槽位是 `starting`）。
   *
   * 这段空窗里谁都不能再 run-task —— 服务端会认为连接正忙。所以 `run`/`runFeed`
   * 先 `await` 它，之后多半就能直接认领刚落地的那条 task。
   */
  private async waitForStarting(): Promise<void> {
    const slot = this.taskState;
    if (slot.phase === 'starting') await slot.ready;
  }

  get isUsable(): boolean {
    return this.connState === 'open' && this.ws.readyState === WebSocket.OPEN;
  }

  /**
   * 能新开一个 task，或认领一条已经 `prewarmed` 的。
   * `starting` / `running` 都不行：服务端一条连接同时只跑一个 task。
   */
  get canStartTask(): boolean {
    if (!this.isUsable) return false;
    const phase = this.taskState.phase;
    return phase === 'idle' || phase === 'prewarmed';
  }

  get isIdle(): boolean {
    return this.isUsable && this.taskState.phase === 'idle';
  }

  get hasPending(): boolean {
    return this.taskState.phase === 'prewarmed';
  }

  /** 预开那条 task 的语气（没预开给 `null`）。语气对不上就得弃连接，见 `pump` */
  get pendingEmotion(): Emotion | null {
    return this.taskState.phase === 'prewarmed' ? this.taskState.emotion : null;
  }

  /**
   * **预开一个 task**：只发 `run-task` 并等 `task-started`，一个字都不送。
   *
   * 为什么能这么做：探针实测 run-task 之后等 **0.3 / 1 / 2 / 3 / 4.5 s** 再 `continue-task`
   * 都正常，首包 296–318 ms 持平。而 `建立`（run-task → task-started）p50 **66 ms**
   * 本来是串在「模型→合成」中间的，定稿时正文还没到，正好拿这段空窗把它吞掉。
   *
   * **但空 task 不能收尾**：`finish-task` 一个字都没有时服务端回
   * `task-failed: Please ensure input text is valid.`，然后这条连接上后续 task 全部
   * 静默挂死（探针 C 组实测三次全 timeout）。所以没被认领的预开只能**弃连接**。
   */
  async beginTask(opts: {
    readonly sampleRate: number;
    readonly model: string;
    readonly voice: string;
    readonly useInstruction: boolean;
    readonly emotion: Emotion;
  }): Promise<boolean> {
    if (!this.isIdle) return false;
    const taskId = hex32();
    const sentAt = performance.now();
    let markReady!: () => void;
    const ready = new Promise<void>((resolve) => { markReady = resolve; });
    this.taskState = { phase: 'starting', taskId, ready };
    try {
      this.ws.send(JSON.stringify({
        header: { action: 'run-task', task_id: taskId, streaming: 'duplex' },
        payload: {
          task_group: 'audio',
          task: 'tts',
          function: 'SpeechSynthesizer',
          model: opts.model,
          parameters: {
            text_type: 'PlainText',
            voice: opts.voice,
            format: 'pcm',
            sample_rate: opts.sampleRate,
            volume: DEFAULT_VOLUME,
            rate: EMOTION_PROSODY[opts.emotion].rate,
            pitch: EMOTION_PROSODY[opts.emotion].pitch,
            ...(opts.useInstruction ? { instruction: EMOTION_INSTRUCTIONS[opts.emotion] } : {}),
          },
          input: {},
        },
      }));
      const started = await new Promise<boolean>((resolve) => {
        const timer = setTimeout(() => { resolve(false); }, 3000);
        this.startedWaiters.set(taskId, (ok) => { clearTimeout(timer); resolve(ok); });
      });
      this.startedWaiters.delete(taskId);
      if (!started || this.connState !== 'open') {
        // 超时或中途断线：这条连接不能再复用，同步关掉并叫醒等待者。
        this.fail(this.failure ?? new CosyVoiceError('task 未能开始'));
        return false;
      }
      this.taskState = {
        phase: 'prewarmed',
        taskId,
        sentAt,
        startedAt: performance.now(),
        emotion: opts.emotion,
        conn: this.connSnapshot(sentAt),
      };
      // 到点没人要：**不能** finish-task（空 task 会被服务端判非法，之后整条连接
      // 静默挂死），只能弃连接。定时器挂在这里而不是工厂里，才不会出现「预开了却
      // 没有回收」的窗口。先不摘槽，close 里和套接字一起收掉。
      this.warmTimer = setTimeout(() => {
        this.warmTimer = null;
        if (this.taskState.phase !== 'prewarmed' || this.taskState.taskId !== taskId) return;
        this.close();
      }, Connection.PREWARM_TTL_MS);
      this.warmTimer.unref?.();
      return true;
    } finally {
      if (this.taskState.phase === 'starting' && this.taskState.taskId === taskId) {
        this.taskState = { phase: 'idle' };
      }
      // 必须在 prewarmed 落地（或已经失败清槽）之后才放开：`run`/`runFeed` 等的就是这一刻
      markReady();
    }
  }

  /**
   * 认领预开的 task；没有就给 `null`。
   *
   * 先看连接还能不能用。不能用就直接关掉 —— 任务槽和套接字一起收，不能先把
   * `prewarmed` 摘成 idle 再返回 null。那样服务端的空 task 还挂在连接上，本地账本
   * 却已经把它忘了，下一次 run-task 会撞上一条没人记账的忙连接。
   */
  takePending(): {
    readonly taskId: string;
    readonly sentAt: number;
    readonly startedAt: number;
    readonly conn: ConnSnap;
  } | null {
    if (!this.isUsable) {
      this.shutdown('closed', this.failure ?? new CosyVoiceError('连接已关闭'));
      return null;
    }
    if (this.taskState.phase !== 'prewarmed') return null;
    const slot = this.taskState;
    this.clearWarmTimer();
    this.taskState = { phase: 'idle' };
    return {
      taskId: slot.taskId,
      sentAt: slot.sentAt,
      startedAt: slot.startedAt,
      conn: slot.conn,
    };
  }

  /** 丢掉预开的 task（返回有没有丢掉）。**调用方负责弃连接**，别在这发 finish-task */
  clearPending(): boolean {
    if (this.taskState.phase !== 'prewarmed') return false;
    this.taskState = { phase: 'idle' };
    this.clearWarmTimer();
    return true;
  }

  private clearWarmTimer(): void {
    if (this.warmTimer !== null) {
      clearTimeout(this.warmTimer);
      this.warmTimer = null;
    }
  }

  async open(): Promise<void> {
    await this.ready;
  }

  /**
   * 跑一个 task，把音频块推给 `onChunk`。
   *
   * 被调用方提前 `break` 时，这里仍然会把 `finish-task` 发完并等 `task-finished`，
   * 否则连接上会残留一个半截 task，下一个 task 直接报错。
   */
  async run(
    args: RunTaskArgs,
    onChunk: (chunk: Buffer) => void,
    sampleRate: number,
    model: string,
    voice: string,
    useInstruction: boolean,
  ): Promise<void> {
    // 预开那趟可能正等着 `task-started`：等它落地，多半就能直接认领
    await this.waitForStarting();
    // 判「能不能开新 task」用 `canStartTask`，不用 `isIdle` —— 后者把预开的 task
    // 算作忙，而预开的那个正是要在这里认领的。
    if (!this.canStartTask) {
      throw new CosyVoiceError('连接正忙');
    }
    const adopted = this.takePending();
    if (!this.isUsable) {
      throw new CosyVoiceError('连接已不可用');
    }
    const taskId = adopted?.taskId ?? hex32();
    this.taskState = { phase: 'running', taskId };
    // 探针（`COSYVOICE_TRACE=1`）：把 346 ms 拆成「task 建立」与「首包合成」。
    // 连接已复用（见类注释），所以这段全是服务端时间，只能靠提前 run-task 或
    // 流式 continue-task 重叠掉。
    const tracing = process.env['COSYVOICE_TRACE'] === '1';
    // 两个时刻**总是**记：console 那行只在 tracing 时打，但 `tts.task` 事件常开。
    // 认领了预开的 task 时，起点仍是**当初发 run-task 的那一刻** —— 这样 `建立`
    // 报的始终是真实开销（能验证预热到底省了多少），而不是被抹成 0。
    this.traceSentAt = adopted?.sentAt ?? performance.now();
    this.traceStartedAt = adopted?.startedAt ?? 0;
    this.traceFirstAt = null;
    const linkSnap = adopted?.conn ?? this.connSnapshot(this.traceSentAt);
    const probed = (chunk: Buffer): void => {
      // 每块音频都算「任务还活着」：连续输出超过单个超时周期也不能误杀
      this.armActivityWatch();
      if (this.traceFirstAt === null) {
        this.traceFirstAt = performance.now();
        this.clearStallWatch();
        const setup = this.traceStartedAt === 0 ? Number.NaN : this.traceStartedAt - this.traceSentAt;
        const first = this.traceFirstAt - (this.traceStartedAt === 0 ? this.traceSentAt : this.traceStartedAt);
        if (tracing) {
          console.log(
            `  TTS task  建立 ${setup.toFixed(0)} ms  首包 ${first.toFixed(0)} ms  `
            + `合计 ${(this.traceFirstAt - this.traceSentAt).toFixed(0)} ms`,
          );
        }
        this.reportTask(setup, first, false, adopted !== null, Number.NaN, linkSnap);  // 非流式没有「供给」段
      }
      onChunk(chunk);
    };
    const prosody = EMOTION_PROSODY[args.emotion];
    this.sink = probed;
    const done = this.bindSettle(taskId);
    // 从这里开始算「等首块」：预开的 task 早就 run-task 了，但等音频是从这一刻起
    this.armStallWatch(taskId);

    if (adopted === null) {
      this.ws.send(JSON.stringify({
        header: { action: 'run-task', task_id: taskId, streaming: 'duplex' },
        payload: {
          task_group: 'audio',
          task: 'tts',
          function: 'SpeechSynthesizer',
          model,
          parameters: {
            text_type: 'PlainText',
            voice,
            format: 'pcm',
            sample_rate: sampleRate,
            volume: DEFAULT_VOLUME,
            rate: prosody.rate,
            pitch: prosody.pitch,
            ...(useInstruction ? { instruction: EMOTION_INSTRUCTIONS[args.emotion] } : {}),
          },
          input: {},
        },
      }));
    }
    this.ws.send(JSON.stringify({
      header: { action: 'continue-task', task_id: taskId, streaming: 'duplex' },
      payload: { input: { text: args.text } },
    }));
    this.ws.send(JSON.stringify({
      header: { action: 'finish-task', task_id: taskId, streaming: 'duplex' },
      payload: { input: {} },
    }));
    // finish-task 之后等 `task-finished` / 最后几块音频：静默超过 chunkTimeoutMs
    // 就判死并弃连接，释放串行 `chain`。
    this.armActivityWatch();

    const error = await done;
    if (this.taskState.phase === 'running' && this.taskState.taskId === taskId) {
      this.taskState = { phase: 'idle' };
    }
    this.sink = null;
    this.clearStallWatch();
    this.clearActivityWatch();
    if (error) {
      // 428 = 这个音色不接受这条 instruction。上面那句报错本身不会告诉人怎么改，
      // 这里补上唯一两条出路 —— 否则下次还得再查一遍文档。
      if (useInstruction && error.message.includes('428')) {
        throw new CosyVoiceError(
          `${error.message} —— 当前音色不吃 instruction：`
          + '改用 COSYVOICE_EMOTION_MODE=prosody，或把 COSYVOICE_VOICE 换成 longanhuan',
        );
      }
      throw error;
    }
  }

  /**
   * 边生成边合成的 task：`batches` 每来一段文本就 `continue-task` 一次，
   * 取完之后自动 `finish-task`。
   *
   * 为什么值得这么麻烦：实测 task 建立只要 62 ms，**首包合成要 281 ms**。
   * 那 281 ms 只能靠把文本提前送上去、和模型生成重叠，而不是靠连接复用（早就复用了）。
   *
   * **必须先拿到第一段文本再 run-task**：服务端对一个「开了却没有任何正文」的 task
   * 会回 `task-failed: Please ensure input text is valid.`。以前这里是先 run-task
   * 再喂文本，于是只要文本来得稍慢（或这条流一个字都没放出来），就会白跑一个 task、
   * 报错、再退回整段合成 —— 生产 7 天约 2 次，本地必现，单轮多花 300–600 ms。
   * 调用方（`synthesizeStream`）也把「取不到文本」当正常收尾，不再抛。
   */
  async runFeed(
    emotion: Emotion,
    sampleRate: number,
    model: string,
    voice: string,
    useInstruction: boolean,
    batches: AsyncIterable<string>,
    onChunk: (chunk: Buffer) => void,
    signal?: AbortSignal,
  ): Promise<void> {
    // 同 `run()`：不能用 `isIdle`，预开的 task 正等着被认领
    await this.waitForStarting();
    if (!this.canStartTask) {
      throw new CosyVoiceError('连接正忙');
    }
    const iterator = batches[Symbol.asyncIterator]();
    /**
     * 取消信号：消费者提前退出（`pump` 的 finally）或连接已经断开时，
     * 这里不能继续挂在沉默的上游文本流上。
     */
    const stop = new AbortController();
    const onStop = (): void => stop.abort();
    signal?.addEventListener('abort', onStop, { once: true });
    this.stopped.signal.addEventListener('abort', onStop, { once: true });
    if (signal?.aborted === true || this.stopped.signal.aborted) stop.abort();
    let iterDone = false;
    let cancelled = stop.signal.aborted;
    try {
      // 先取第一段文本：取不到就**根本不开 task**（见方法注释里的空 task 问题）。
      // 但要抛出来让调用方走兜底 —— 否则这一轮正文就是哑的。
      // 预开的 task 也等到这里才认领：上面那个 throw 一旦发生，那条 task 不能算数。
      //
      // 等首批文本期间：
      // - 调用方主动取消（signal）→ 立刻退出；
      // - 连接中途断开（this.stopped）→ 立刻回收预开槽，并按 chunkTimeoutMs 设兜底上限，
      //   若上游随后喂来首批文本照常立刻报「连接已不可用」，若上游永久沉默也在有界时间内退出不锁死串行链。
      const firstStop = new AbortController();
      let firstStopTimer: ReturnType<typeof setTimeout> | null = null;
      const armDeadFirstWatch = (): void => {
        this.takePending();
        if (this.chunkTimeoutMs <= 0 || firstStop.signal.aborted || firstStopTimer !== null) return;
        firstStopTimer = setTimeout(() => {
          firstStopTimer = null;
          firstStop.abort();
        }, this.chunkTimeoutMs);
        firstStopTimer.unref?.();
      };
      if (this.stopped.signal.aborted) {
        armDeadFirstWatch();
      } else {
        this.stopped.signal.addEventListener('abort', armDeadFirstWatch, { once: true });
      }
      /**
       * 等待首批文本的独立超时：与连接是否健康无关。
       *
       * 健康空闲连接上等不到第一段正文时，不能靠 `firstStop`（它只在断连时触发），
       * 否则沉默的上游会把整条串行链永久挂住。到点只 abort 这一个控制器，
       * 由下面的分支区分「调用方取消 / 首批超时 / 连接断开」。
       */
      const firstTextAbort = new AbortController();
      let firstTextTimer: ReturnType<typeof setTimeout> | null = null;
      if (this.firstTextTimeoutMs > 0) {
        firstTextTimer = setTimeout(() => {
          firstTextTimer = null;
          firstTextAbort.abort();
        }, this.firstTextTimeoutMs);
        firstTextTimer.unref?.();
      }
      let first: IteratorResult<string> | typeof ABORTED;
      try {
        first = await nextWithAbort(iterator, [signal, firstStop.signal, firstTextAbort.signal]);
      } finally {
        this.stopped.signal.removeEventListener('abort', armDeadFirstWatch);
        if (firstStopTimer !== null) {
          clearTimeout(firstStopTimer);
          firstStopTimer = null;
        }
        if (firstTextTimer !== null) {
          clearTimeout(firstTextTimer);
          firstTextTimer = null;
        }
      }
      if (first === ABORTED) {
        if (signal?.aborted === true) return;
        if (firstTextAbort.signal.aborted) {
          // 预开的空 task 不能 finish-task，只能连同连接一起回收；
          // 健康空闲连接上根本没开过 task，保持它可复用，别误杀。
          if (this.hasPending) {
            this.takePending();
            this.close();
          }
          throw new FirstTextTimeoutError(`等待首批文本超时（${this.firstTextTimeoutMs} ms）`);
        }
        this.takePending();
        throw new CosyVoiceError('连接已不可用');
      }
      if (first.done === true) {
        iterDone = true;
        throw new CosyVoiceError('流式无正文（侧通道一个字都没放出来）');
      }
      const adopted = this.takePending();
    // 等第一批文本的这段时间里连接可能已经断了。takePending 不可用时会把连接和
    // 预开槽一起关掉；这里不能当成「没有预开」再发一个新 run-task。
    if (!this.isUsable) {
      throw new CosyVoiceError('连接已不可用');
    }
    const taskId = adopted?.taskId ?? hex32();
    this.taskState = { phase: 'running', taskId };
    const prosody = EMOTION_PROSODY[emotion];
    // 探针（`COSYVOICE_TRACE=1`），和 `run` 打同一行、同样两段，两条路才比得了：
    //   建立 = run-task → task-started
    //   首包 = **首批文本送出** → 首块音频
    // 首包不能从 run-task 算：流式的 run-task 是拿到第一段文本才发的，中间夹着等模型开口。
    // 所以这里也没有「合计」—— 那个数在流式下量的是模型，不是 TTS。
    const tracing = process.env['COSYVOICE_TRACE'] === '1';
    // 认领了预开的 task 时起点仍是当初那一趟 run-task（理由同 `run`）
    const sentAt = adopted?.sentAt ?? performance.now();
    this.traceStartedAt = adopted?.startedAt ?? 0;
    const linkSnap = adopted?.conn ?? this.connSnapshot(sentAt);
    let firstTextAt = 0;
    let lastTextAt = 0;
    let reported = false;
    let setupMs = Number.NaN;
    let firstMs = Number.NaN;
    let feedMs = Number.NaN;
    /** 已送出的批数与字数（`tts.done` 用） */
    let batchCount = 0;
    let chars = 0;
    const head: FeedStep[] = [];
    let tail: FeedStep | null = null;
    this.sink = (chunk: Buffer): void => {
      // 每块音频刷新活动看门狗：正常连续输出不触发，静默才判死
      this.armActivityWatch();
      if (!reported) {
        reported = true;
        this.clearStallWatch();
        // 缺哪个时刻就打 NaN，不拿 0 冒充
        const startedAt = this.traceStartedAt === 0 ? sentAt : this.traceStartedAt;
        setupMs = this.traceStartedAt === 0 ? Number.NaN : this.traceStartedAt - sentAt;
        firstMs = firstTextAt === 0 ? Number.NaN : performance.now() - firstTextAt;
        // task-started → 首批文本送出：这一段是**我们**的（等模型吐字 / 等攒够一批）
        feedMs = firstTextAt === 0 ? Number.NaN : firstTextAt - startedAt;
        if (tracing) {
          console.log(
            `  TTS task  建立 ${setupMs.toFixed(0)} ms  供给 ${feedMs.toFixed(0)} ms  `
            + `首包 ${firstMs.toFixed(0)} ms（流式：首包自首批文本送出起算）`,
          );
        }
        this.reportTask(setupMs, firstMs, true, adopted !== null, feedMs, linkSnap);
      }
      onChunk(chunk);
    };
    const done = this.bindSettle(taskId);

    if (adopted === null) {
      this.ws.send(JSON.stringify({
        header: { action: 'run-task', task_id: taskId, streaming: 'duplex' },
        payload: {
          task_group: 'audio',
          task: 'tts',
          function: 'SpeechSynthesizer',
          model,
          parameters: {
            text_type: 'PlainText',
            voice,
            format: 'pcm',
            sample_rate: sampleRate,
            volume: DEFAULT_VOLUME,
            rate: prosody.rate,
            pitch: prosody.pitch,
            ...(useInstruction ? { instruction: EMOTION_INSTRUCTIONS[emotion] } : {}),
          },
          input: {},
        },
      }));
    }

    const send = (text: string): void => {
      const now = performance.now();
      const isFirst = firstTextAt === 0;
      if (isFirst) firstTextAt = now;
      lastTextAt = now;
      chars += text.length;
      batchCount += 1;
      const step: FeedStep = {
        chars,
        at: Math.round(now - sentAt),
        punct: ENDS_WITH_PUNCT.test(text) ? 1 : 0,
      };
      if (head.length < FEED_TRACE_HEAD) head.push(step);
      else tail = step;
      this.ws.send(JSON.stringify({
        header: { action: 'continue-task', task_id: taskId, streaming: 'duplex' },
        payload: { input: { text } },
      }));
      // 送出一批文本就刷新活动看门狗：模型还在出字 / 服务端还在合成
      this.armActivityWatch();
      // 锚点 = 首批文本送出去的那一刻（流式的 run-task 是更早发的，中间夹着等模型开口）
      if (isFirst) this.armStallWatch(taskId);
    };

    let feedError: Error | null = null;
    try {
      // 必须等 task-started 再送文本：服务端在分配完成前收到 continue-task 会报
      // `Please ensure input text is valid.`（实测踩过，看起来像文本有问题，其实是时序）
      //
      // 认领了预开的 task 就**不用等** —— 它的 task-started 早就回来了，这正是预热省下的那段。
      if (adopted === null) {
        const startedOk = await new Promise<boolean>((resolve) => {
          // 超时必须是 false，和 beginTask 同一口径。曾经写成 true：
          // `!startedOk` 不成立，文本照发，而下面的 `await done` 又没有超时。
          // 服务端不回 task-finished / task-failed 时，sink 和 settleWaiters 永远非空，
          // pump 的 chain 就永久卡死。
          const timer = setTimeout(() => { resolve(false); }, 3000);
          // 按 task_id 注册：回执与正文在同一条连接上先后跑，共用一个槽位会让
          // 前一个 task 的 task-started 落到后一个头上，于是后者在自己的 task
          // 尚未 started 时就送文本，服务端报上面那个错（生产 7 天 2 次）。
          this.startedWaiters.set(taskId, (ok) => { clearTimeout(timer); resolve(ok); });
        });
        this.startedWaiters.delete(taskId);
        if (!startedOk || this.connState !== 'open') {
          // 立刻标失败并 settle，释放 sink 和所有 waiter。绝不能继续往下发文本。
          this.fail(this.failure ?? new CosyVoiceError('task 未能开始'));
          throw new CosyVoiceError('task 未能开始');
        }
      }
      send(first.value);
      for (;;) {
        const next = await nextWithAbort(iterator, [stop.signal]);
        if (next === ABORTED) {
          cancelled = true;
          break;
        }
        if (next.done === true) {
          iterDone = true;
          break;
        }
        send(next.value);
      }
    } catch (error) {
      feedError = error instanceof Error ? error : new CosyVoiceError(String(error));
    }
    if (stop.signal.aborted) cancelled = true;
    const finishAt = performance.now();
    // 已取消时**严禁**再发 finish-task：上游没取完、task 已经被丢弃，
    // 再发一个收尾等于把「取消」变成服务端的一次正常任务。
    if (!cancelled && this.connState === 'open' && this.ws.readyState === WebSocket.OPEN) {
      this.ws.send(JSON.stringify({
        header: { action: 'finish-task', task_id: taskId, streaming: 'duplex' },
        payload: { input: {} },
      }));
      // finish-task 之后服务端可能静默永锁：活动看门狗兜住，别卡死串行 chain
      this.armActivityWatch();
    }
    // 取消时连接上的 task 还挂着。直接关掉，保证 done 同步落定、chain 立刻释放；
    // 绝不干等一个永远不会到来的 task-finished。
    if (cancelled) this.close();

    const error = await done;
    if (this.taskState.phase === 'running' && this.taskState.taskId === taskId) {
      this.taskState = { phase: 'idle' };
    }
    this.sink = null;
    this.clearStallWatch();
    this.clearActivityWatch();
    // 有正文才报：一批都没送出去的 task 会把 -1 混进「首包」统计里
    if (firstTextAt !== 0) {
      if (tracing) {
        const brief = (step: FeedStep): string =>
          `${step.chars}字@${step.at}${step.punct === 1 ? '·' : ''}`;
        console.log(
          `  TTS 送批 ${batchCount} 批 ${chars} 字  首批 ${Math.round(firstTextAt - sentAt)} ms  `
          + `收尾 ${Math.round(finishAt - sentAt)} ms  头 ${head.map(brief).join(' ')}`
          + (tail === null ? '' : `  尾 ${brief(tail)}`),
        );
      }
      const round = (value: number): number => (Number.isFinite(value) ? Math.round(value) : -1);
      this.reportDone({
        setup_ms: round(setupMs),
        first_ms: round(firstMs),
        feed_ms: round(feedMs),
        prewarmed: adopted !== null,
        batches: batchCount,
        chars,
        first_text_ms: Math.round(firstTextAt - sentAt),
        last_text_ms: Math.round(lastTextAt - sentAt),
        finish_ms: Math.round(finishAt - sentAt),
        head,
        tail: batchCount > FEED_TRACE_HEAD ? tail : null,
      });
    }
    if (feedError) throw feedError;
    if (error) throw error;
    } finally {
      // 上游尚未自然结束（取消 / 报错 / 提前 return）时必须 `return()`，
      // 否则文本生成器会一直挂在 `await` 上，谁也回收不了。
      this.clearActivityWatch();
      if (!iterDone) void iterator.return?.().catch(() => { });
      signal?.removeEventListener('abort', onStop);
      this.stopped.signal.removeEventListener('abort', onStop);
    }
  }

  close(): void {
    this.shutdown('closed', this.failure ?? new CosyVoiceError('连接已关闭'));
  }
}

/**
 * 把 CosyVoice 包成 {@link TtsProvider}。
 *
 * 内部保持**一条长连接**并串行复用（语音 agent 一轮只说一句，并发没有收益，
 * 串行才能吃到「握手成本归零」）。断线或报错后下一次 synthesize 自动重连 ——
 * 一个 task 失败后同一条连接上后续 task 会静默挂死，必须弃掉。
 */
/** 流式合成时每次 `continue-task` 送的字符数。太小会让服务端攒着不合成，太大等于没重叠 */
const STREAM_BATCH_CHARS = 10;

/**
 * 第一批的最小长度。
 *
 * 快车道的回答常常不到 10 个字（人设要求二十字以内），按 10 字门槛要等到
 * `queue.close()` —— 也就是整段生成结束之后才开始合成，「边生成边合成」退化成
 * 「等整段再合成」，短答反而比长答更慢。剥掉开头情绪标签之后只要有正文就先送一批。
 */
const FIRST_BATCH_CHARS = 1;

/** 这一批够不够送：第一批只看有没有正文，之后按 {@link STREAM_BATCH_CHARS} 攒。 */
export function streamBatchReady(
  batch: string,
  first: boolean,
  firstChars = FIRST_BATCH_CHARS,
): boolean {
  return batch.length >= (first ? firstChars : STREAM_BATCH_CHARS);
}

/**
 * 批尾是不是一个没闭合的标签（`[平静`）。
 *
 * 第一批门槛降到两个字之后，增量可能在标签中间断批（`[` / `平静` / `]`），
 * 这时送出去会被当成正文念出来。等闭合括号到了再送。
 */
function hasUnclosedTag(batch: string): boolean {
  const open = Math.max(batch.lastIndexOf('['), batch.lastIndexOf('【'));
  const close = Math.max(batch.lastIndexOf(']'), batch.lastIndexOf('】'));
  return open > close;
}

/**
 * 「数字 / 编号」里会出现的字符。
 *
 * 中文数字必须算进来：人设要求数字写成念法，实际送进 TTS 的是「六四一四室」，
 * 只认 `\d` 一个都拦不住。字母也算（订单号是 `W 八六六五八八一`）。
 */
const NUMBERISH = '0-9A-Za-z零〇一二三四五六七八九十百千万亿两';
/**
 * 批尾的一串数字。中间允许空格，也允许**紧跟在数字后面**的量词 —— 金额是
 * 「三千四百九十四块九毛六」这种数字和量词交替的写法（实测切成过「…九毛」「六」）。
 * 量词前面必须是数字，所以「说具体点。」里的「点」不算。
 *
 * 写成「单字符、互斥分支」是故意的：`(?:数字+量词?)+` 那种嵌套量词在一长串
 * 字母数字后面跟个标点时会指数级回溯。
 */
const TRAILING_NUMBER = new RegExp(
  `[${NUMBERISH}](?:[${NUMBERISH} ]|(?<=[${NUMBERISH}])[块毛元角分点])*$`,
  'u',
);
/** 整批都是数字时最多再多攒这么多字；超了照送 —— 长编号里没有更好的切点 */
const STREAM_NUMBER_SLACK = 6;

/**
 * 决定一批文本送多少、留多少：**批次边界不落在数字中间**。
 *
 * 按字数硬切会把「六四一四室」切成「…是六」「四一室了」，两半各自合成，数字的
 * 语调就断了。做法不是加大批次（那会把重叠的收益吃回去），而是把批尾那串数字
 * **留到下一批**：数字前面的字照常立刻送，不多等；数字和它后面的量词（「室」）
 * 自然落进同一批。
 *
 * @returns `send` 为空串表示这批先不送（整批都是数字，再等等）
 */
export function splitStreamBatch(batch: string): { readonly send: string; readonly keep: string } {
  const at = batch.search(TRAILING_NUMBER);
  if (at < 0) {
    return { send: batch, keep: '' };
  }
  if (at > 0) {
    return { send: batch.slice(0, at), keep: batch.slice(at) };
  }
  return batch.length >= STREAM_BATCH_CHARS + STREAM_NUMBER_SLACK
    ? { send: batch, keep: '' }
    : { send: '', keep: batch };
}

export function cosyVoiceTts(options: CosyVoiceOptions = {}): TtsProvider {
  const apiKey = options.apiKey ?? process.env['DASHSCOPE_API_KEY']?.trim() ?? '';
  if (apiKey === '') {
    throw new CosyVoiceError('未设置 DASHSCOPE_API_KEY');
  }
  const url = options.url ?? process.env['COSYVOICE_URL'] ?? DEFAULT_URL;
  const model = options.model ?? process.env['COSYVOICE_MODEL'] ?? DEFAULT_MODEL;
  const voice = options.voice ?? process.env['COSYVOICE_VOICE'] ?? DEFAULT_VOICE;
  const sampleRate = options.sampleRate ?? COSYVOICE_SAMPLE_RATE;
  /**
   * 情绪表达方式：`prosody`（默认，只调 rate/pitch，系统音色也能用）或
   * `instruction`（语义级，只有复刻/设计音色吃，首包多 ~90 ms）。
   *
   * 为什么不复用 `COSYVOICE_INSTRUCTION`：探针里那个变量是**指令文本**，
   * 同一个名字两种语义迟早出错，所以运行时单独一个变量。
   */
  const envMode = process.env['COSYVOICE_EMOTION_MODE'] ?? DEFAULT_COSYVOICE_EMOTION_MODE;
  const useInstruction = options.useInstruction ?? envMode === 'instruction';
  /** `COSYVOICE_PREWARM=0` 关掉预开（A/B 与出事时的退路，默认开） */
  const PREWARM_ENABLED = process.env['COSYVOICE_PREWARM'] !== '0';
  const idleCloseMs = options.idleCloseMs ?? 5 * 60_000;
  /**
   * 首批最少几个字才送（默认 2）。
   *
   * 测过：孤立单字的首包比 2 字慢 23 ms（服务端要攒一下）；但流式里 1 字先送、
   * 后续字紧跟时，服务端拿到的是连续文本，首块不一定慢 —— 而省下的是「等第 2 个
   * token」那 20–35 ms。用 `COSYVOICE_FIRST_BATCH_CHARS=1` 打开实测。
   */
  const firstBatchChars = Math.max(1, Number(process.env['COSYVOICE_FIRST_BATCH_CHARS'] ?? FIRST_BATCH_CHARS));
  /** `pump()` 的音频块缓冲硬上限（至少 1，非有限值退回默认），防止慢消费者把内存堆爆 */
  const rawMaxBuffered = options.maxBufferedChunks;
  const maxBufferedChunks = rawMaxBuffered !== undefined && Number.isFinite(rawMaxBuffered)
    ? Math.max(1, Math.floor(rawMaxBuffered))
    : DEFAULT_MAX_BUFFERED_CHUNKS;
  /** 首批文本超时（`<= 0` 关闭，非有限数回退默认，超大有限正值封顶到 Node 32 位定时器上限） */
  const rawFirstTextTimeout = options.firstTextTimeoutMs;
  const firstTextTimeoutMs = rawFirstTextTimeout !== undefined && Number.isFinite(rawFirstTextTimeout)
    ? (rawFirstTextTimeout > 0 ? Math.min(rawFirstTextTimeout, NODE_TIMER_MAX) : rawFirstTextTimeout)
    : DEFAULT_FIRST_TEXT_TIMEOUT_MS;

  let conn: Connection | null = null;
  let idleTimer: ReturnType<typeof setTimeout> | null = null;
  /** 串行闸门：上一个 task 收尾完才开下一个 */
  let chain: Promise<unknown> = Promise.resolve();
  /** 正在预开的那一趟（`prewarm` 用）。`pump` 必须先等它落定，否则会撞「连接正忙」 */
  let warming: Promise<void> | null = null;

  const drop = (): void => {
    conn?.close();
    conn = null;
    if (idleTimer) {
      clearTimeout(idleTimer);
      idleTimer = null;
    }
  };

  /**
   * 建连接 / 复用。
   *
   * **同一时刻只建一条**：`warm()`（设备连上）和 `prewarm()`（定稿）都可能在这一刻
   * 发现没有连接，各自建一条的话，后写进 `conn` 的那条活着，另一条没人关（TCP 泄漏）。
   */
  let connecting: Promise<Connection> | null = null;
  const acquire = (): Promise<Connection> => {
    if (conn && conn.isUsable) {
      return Promise.resolve(conn);
    }
    if (connecting !== null) return connecting;
    drop();
    const make = (async (): Promise<Connection> => {
      const fresh = new Connection(url, apiKey, {
        onTask: options.onTask,
        onDone: options.onDone,
        onStall: options.onStall,
        stallProbeMs: options.stallProbeMs ?? STALL_PROBE_MS,
        connectTimeoutMs: options.connectTimeoutMs ?? DEFAULT_CONNECT_TIMEOUT_MS,
        chunkTimeoutMs: options.chunkTimeoutMs ?? DEFAULT_CHUNK_TIMEOUT_MS,
        firstTextTimeoutMs,
      });
      try {
        await fresh.open();
      } catch (error) {
        // 握手失败/超时：这条连接不会再被任何人认领，必须当场关掉，
        // 否则底层 socket 与事件监听会残留（connecting 在 finally 里释放）。
        fresh.close();
        throw error;
      }
      conn = fresh;
      return fresh;
    })();
    connecting = make;
    void make.catch(() => { /* 失败由调用方处理 */ }).finally(() => {
      if (connecting === make) connecting = null;
    });
    return make;
  };

  const clearIdle = (): void => {
    if (idleTimer !== null) {
      clearTimeout(idleTimer);
      idleTimer = null;
    }
  };

  /** 只在 task 收尾、连接回到空闲时武装。忙的时候这条定时器会把正在跑的 task 掐掉。 */
  const armIdle = (): void => {
    clearIdle();
    idleTimer = setTimeout(() => {
      idleTimer = null;
      drop();
    }, idleCloseMs);
    idleTimer.unref?.();
  };

  /**
   * 跑一个 task，把音频边收边吐。
   *
   * `synthesize` 和 `synthesizeStream` 只差「文本怎么送」（`start`），排队、收块、
   * 静音处理、失败与中途退出的收尾全在这里。以前两边各抄一份，「中途退出」那个
   * bug 就是只修了一边。
   */
  async function* pump(
    start: (
      connNow: Connection,
      onChunk: (chunk: Buffer) => void,
      signal: AbortSignal,
    ) => Promise<void>,
    emotion: Emotion,
  ): AsyncGenerator<Buffer> {
    // 先捕获入队前的预开 promise（绝不等待本轮占位之后新发起的 prewarm，避免互等死锁），
    // 再进入串行闸门：只有轮到本轮执行时才检查并决定是否丢弃不匹配的预开连接，
    // 防止后排不同语气请求提前掐掉前一条流正在使用的预热连接。
    const priorWarming = warming;
    const previous = chain;
    let release!: () => void;
    chain = new Promise<void>((resolve) => { release = resolve; });
    await previous;
    /** 这个 task 占着的连接；`finished` 之前它都不空闲 */
    let live: Connection | null = null;
    let finished = false;
    let failure: Error | null = null;
    /**
     * 消费者提前退出 / 缓冲超限时用它通知 `runFeed()` 停止上游文本流。
     *
     * 没有它的话，沉默的上游文本流会把 `runFeed` 挂在 `iterator.next()` 上，
     * 串行 `chain` 永远等不到收尾。
     */
    const cancelController = new AbortController();
    try {
      const chunks: Buffer[] = [];
      let notify: (() => void) | null = null;
      let overflow = false;

      if (priorWarming !== null) await priorWarming;
      // 预开的 task 把语气**定死在开 task 那一刻**。这一轮的语气不一样就不能认领，
      // 而空 task 又不能 finish-task —— 只能弃连接重来（那 ~170 ms 落在等模型开口里）。
      // 判据用**参数**而不是情绪名：happy 和 calm 都是 1.00/1.00，共用一条 task 完全没问题
      // （按名字比会把 8% 的开心轮次白白弃掉，比省下的 66 ms 还亏）。
      // instruction 模式的语气是 task 参数里的文本，必须同名。
      if (conn?.hasPending === true) {
        const asked = conn.pendingEmotion;
        const reusable = asked !== null
          && (useInstruction ? asked === emotion : sameProsody(asked, emotion));
        if (!reusable) drop();
      }
      const connNow = await acquire();
      live = connNow;
      clearIdle();
      const onChunk = (chunk: Buffer): void => {
        // 已溢出或已收尾的迟到块直接丢：连接已经弃掉，再攒只是白占内存
        if (finished || overflow) return;
        if (chunks.length >= maxBufferedChunks) {
          overflow = true;
          const err = new CosyVoiceError(`音频缓冲超出上限（${maxBufferedChunks} 块）`);
          failure = failure ?? err;
          finished = true;
          cancelController.abort();
          // 同步掐掉生产端：服务端 task 还在这条连接上吐块，不能继续跑
          connNow.close();
          if (conn === connNow) drop();
          notify?.();
          return;
        }
        chunks.push(chunk);
        notify?.();
      };
      const run = start(connNow, onChunk, cancelController.signal)
        .then(() => { finished = true; notify?.(); })
        .catch((error: unknown) => {
          // 缓冲超限的错误已经先记下了：别让「连接已关闭」把它盖掉
          failure = failure ?? (error instanceof Error ? error : new CosyVoiceError(String(error)));
          finished = true;
          // 只弃**自己那条**：这个回调可能来得很晚（见下面 finally），那时 `conn`
          // 已经是下一轮新建的连接了，无条件 drop 会把人家正在跑的 task 掐掉。
          // 健康空闲连接（没开过 task、没挂预开）必须留下复用 —— 首批文本超时
          // 正是这种形态，不能因为它报了错就把一条完全健康的连接扔掉。
          const keepHealthyIdle = error instanceof FirstTextTimeoutError
            && connNow.isUsable
            && connNow.isIdle
            && !connNow.hasPending;
          if (!keepHealthyIdle) {
            if (conn === connNow) drop();
          }
          notify?.();
        });

      // 边收边吐：等整段收完再播会把音频总时长整个加到端到端延迟上。
      //
      // 静音块单独处理：**先攒着**，等后面出现有声块才补发（句间停顿要保留），
      // 流结束时剩下的直接丢弃（句尾静音没人想听）。
      //
      // 但**句首的静音一个字节都不发**：CosyVoice 第一块就是 ~167 ms 底噪
      // （实测 24 kHz / 167 ms，见 `probe-cosyvoice`），原来照发，等于用户多等
      // 这么久才听到第一个字 —— 那段时间里设备在播数字静音。`voiced` 之前攒的
      // 静音直接丢，之后才按上面的规则保留。
      const heldSilence: Buffer[] = [];
      let voiced = false;
      /** 已经向消费者吐过至少一块音频（用于缓冲溢出时的收口判断） */
      let delivered = false;
      for (;;) {
        // 溢出：正常情况（已经出过声）立刻跳出，不再等积压吐完。
        // 唯一例外是服务端把一串帧塞进同一个 TCP 读、溢出发生在首块送达**之前** ——
        // 这时先让消费者拿到已缓冲的首块（只多吐这一块）再收口，否则一次真实合成
        // 会退化成「首块即错误」，调用方连一个字节都拿不到。
        if (overflow && delivered) break;
        if (chunks.length > 0) {
          const chunk = chunks.shift()!;
          if (isSilentChunk(chunk)) {
            if (voiced) heldSilence.push(chunk);
            continue;
          }
          if (heldSilence.length > 0) {
            delivered = true;
            yield Buffer.concat(heldSilence);
            heldSilence.length = 0;
          }
          voiced = true;
          delivered = true;
          // 第一块里常夹着开头的数字静音（服务端一块可能横跨静音与起音），块内裁掉
          yield trimLeadingSilence(chunk, sampleRate);
          continue;
        }
        if (overflow || finished) break;
        await new Promise<void>((resolve) => { notify = resolve; });
        notify = null;
      }
      heldSilence.length = 0;
      await run;
      if (failure) throw failure;
    } finally {
      // 消费者中途退出（插话 / 旁白被取消：for-await 里 return 或 break）时 task 还挂在
      // 连接上 —— 服务端还在出音频，流式的话文本也没送完。这时放开闸门，下一个 task
      // 一上来就 run-task，会撞上「连接正忙」（实测：上一轮被打断后 0.46 s 开下一轮）。
      // 弃掉这条连接等于取消 task；重连那 ~170 ms 落在下一轮等模型开口的时间里。
      //
      // 先取消上游再弃连接：`runFeed()` 可能正挂在沉默的文本流上，单靠关 socket
      // 叫不醒它。失败路径下 `conn` 可能已经被 drop 成 null，这里仍要 abort。
      cancelController.abort();
      const finalFailure = failure as Error | null;
      if (live !== null && conn === live) {
        if (!finished) {
          drop();
        } else if (
          live.isUsable
          && live.isIdle
          && !live.hasPending
          && (finalFailure === null || finalFailure instanceof FirstTextTimeoutError)
        ) {
          // 任务已正常收尾（`task-finished`）但消费者提前退出，或首批文本超时后
          // 留下的健康空闲连接：都要武装空闲看门狗。否则它会永久挂着，
          // 既不复用也不关闭。首批超时同样走这里，不能被 `failure` 挡住。
          armIdle();
        }
      }
      release();
    }
  }

  return {
    name: `cosyvoice:${voice}`,
    sampleRate,
    /**
     * 预建连接（TCP+TLS+Upgrade，实测 ~170 ms）。
     *
     * 由宿主在**设备连上那一刻**调：用户还没开口，这段时间白拿。`run-task` 不能提前
     * —— 那要绑定具体的 task（~60 ms，只能到这一轮开始时再发）。失败什么都不影响，
     * 下一次 `acquire()` 会重建。
     */
    warm() {
      void acquire().catch(() => { /* 预热失败按懒加载处理 */ });
    },

    /**
     * **预开一条 task**：把 `建立`（run-task → task-started，实测 p50 66 ms）从
     * 「模型 → 合成」中间挪到「正文还没到」的空窗里。
     *
     * 调用点：宿主在**定稿**那一刻调（`voice-session` 的 `onSentence`），**不看**这一轮
     * 由谁回答 —— 快车道和 dsh 都要经过同一个 TTS，两条车道谁赢都能认领。
     * 认领是自动的 —— 下一个 `synthesize`/`synthesizeStream` 直接接管，不用配对。
     *
     * 三条边界，都是探针实测出来的：
     * - 服务端能容忍 run-task 之后等 **≥4.5 s** 再送文本，首包不变（实测 296–318）；
     * - **空 task 不能 `finish-task`**（`Please ensure input text is valid.`，之后整条
     *   连接静默挂死），所以 `PREWARM_TTL_MS` 到点没被认领就**弃连接**；
     * - `instruction` 模式下语气是**开 task 时定死**的，而定稿时还不知道这一轮的情绪，
     *   所以那种模式**不预热**（否则整轮语气被压成默认）。
     */
    prewarm(): void {
      if (!PREWARM_ENABLED) return;
      if (useInstruction) return;
      if (warming !== null) return;
      if (conn?.hasPending === true) return;
      warming = (async () => {
        try {
          // 别插队到正在跑的那一趟前面：等它收尾
          await chain;
          const connNow = await acquire();
          // 预开也是一条占着连接的 task：空闲定时器在这期间必须拿掉。
          clearIdle();
          // 到点没人认领的回收（弃连接）在 `Connection` 自己身上，这里不管
          const started = await connNow.beginTask({
            sampleRate, model, voice, useInstruction, emotion: 'calm',
          });
          if (!started && conn === connNow && connNow.isUsable && connNow.isIdle) {
            armIdle();
          }
        } catch {
          // 预热失败按懒加载处理：下一次合成自己会建
        } finally {
          warming = null;
        }
      })();
    },
    synthesize(text: string, emotion?: string) {
      const em = asEmotion(emotion);
      return pump((connNow, onChunk) => connNow.run(
        { text, emotion: em },
        onChunk,
        sampleRate,
        model,
        voice,
        useInstruction,
      ), em);
    },

    /**
     * 边生成边合成：文本块一进来就 `continue-task` 喂给服务端。
     *
     * 收益来源是**重叠**而不是复用：连接早就复用了，task 建立也只占 62 ms，
     * 真正贵的是首包合成 281 ms —— 只有把文本提前送上去才能盖住它。
     */
    synthesizeStream(chunksIn: AsyncIterable<string>, emotion?: string) {
      const tracing = process.env['COSYVOICE_TRACE'] === '1';
      /**
       * 把模型吐的文本增量攒成「一批一批要送进 TTS 的正文」。
       *
       * 做成生成器而不是「回调里 send」，是为了让 `runFeed` 能**先拿到第一批
       * 再决定要不要开 task** —— 一个字都没有时开 task 会被服务端判为非法输入。
       */
      const batches = async function* (signal?: AbortSignal): AsyncGenerator<string> {
        let batch = '';
        let first = true;
        const clean = (raw: string, tail: boolean): string | null => {
          // 情绪标签 / markdown 不能进 TTS（会被念出来）。只走 `cleanForSpeech` 这一份。
          const text = cleanForSpeech(raw);
          if (text === '') return null;
          // 标志只在**真的送出一批**之后才落下：整批都是标签时不能把它吃掉，
          // 否则下一批就会被当成「后续批次」，开头的标签会漏进 TTS
          first = false;
          // 尾批也要打：短答（不足一批）只有这一次送文本，不打的话
          // `grep -c 送批` 是 0，和「一个字都没送」分不开
          if (tracing) console.log(`  TTS 送批 ${JSON.stringify(text)}${tail ? '（尾）' : ''}`);
          return text;
        };
        /**
         * 绝不能写成 `for await (const text of chunksIn)`：`chunksIn.next()` 挂起时，
         * 对它调 `return()` 会排在那个挂起的 `next()` 后面，取消永远传不进上游。
         * 这里显式拿迭代器，每次拉取都 race 取消信号，finally 再主动 `return()`。
         */
        const upstream = chunksIn[Symbol.asyncIterator]();
        let upstreamDone = false;
        try {
          for (;;) {
            const next = await nextWithAbort(upstream, [signal]);
            if (next === ABORTED) break;
            if (next.done === true) {
              upstreamDone = true;
              break;
            }
            batch += next.value;
            if (!streamBatchReady(batch, first, firstBatchChars)) continue;
            if (first && hasUnclosedTag(batch)) continue;
            const cut = splitStreamBatch(batch);
            batch = cut.keep;
            if (cut.send !== '') {
              const ready = clean(cut.send, false);
              if (ready !== null) yield ready;
            }
          }
          if (signal?.aborted !== true && batch !== '') {
            const ready = clean(batch, true);
            if (ready !== null) yield ready;
          }
        } finally {
          // 取消或消费者提前退出：上游文本生成器必须被显式收口，否则它会一直挂着
          if (!upstreamDone) void upstream.return?.().catch(() => { });
        }
      };
      const em = asEmotion(emotion);
      return pump((connNow, onChunk, signal) => connNow.runFeed(
        em,
        sampleRate,
        model,
        voice,
        useInstruction,
        batches(signal),
        onChunk,
        signal,
      ), em);
    },
    /** 幂等：没有连接时什么都不做；下一次合成会自己重建。 */
    close() {
      drop();
    },
  };
}
