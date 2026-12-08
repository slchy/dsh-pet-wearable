/**
 * DashScope 实时语音识别（`/api-ws/v1/realtime`）—— **端点由我们控**。
 *
 * 和 `aliyun-asr.ts`（NLS）最大的区别不在协议，而在**谁决定一句话什么时候结束**：
 *
 *   NLS：服务端 VAD 到 `max_sentence_silence` 就发 SentenceEnd，我们只能等；
 *        那个值官方范围 [200, 6000]，200 是地板。
 *   realtime：`turn_detection: null` 之后服务端**完全不判句**，等我们发
 *        `input_audio_buffer.commit` 才解码这一段。
 *
 * 所以静音窗从「服务端常量」变成「宿主的旋钮」，代价是 `commit` 一发出音频就被
 * 切走 —— 切早了会把字切两半。切点由 `UtteranceAssembler` 的静音计时决定。
 *
 * 实测（真机 `uplink.pcm` 122.8 s / 13 句，见 `bench/latency/probe-realtime-asr-turn.mjs`）：
 *   - `commit` → `.completed` 中位 **261 ms**（VAD 模式下 `speech_stopped` → 定稿 139–204 ms）
 *   - `silence_duration_ms` 填 150/100/50/0，回执会**原样回**，但实际判停时刻和 200
 *     完全重合（±13 ms）—— **回执是回声，不是承诺**
 *   - 一条连接挂 90 s 不发音频不会被关（NLS 会 `IDLE_TIMEOUT`）
 *   - `input_audio_buffer.clear` **不存在**（回 `invalid_value`），打断只能 commit 后扔结果
 *   - 空缓冲 `commit` 回 `maybe no invalid audio stream`，所以必须有 `dirty` 闸
 *
 * 事件字段（实测原样，别照文档猜）：
 *   `.text`      → `{ text: "", stash: "嗯。", language, emotion }` ← 增量在 **stash**
 *   `.completed` → `{ transcript: "嗯，见面了。", language, emotion, usage }`
 */
import WebSocket from 'ws';

import {
  asCommitSeq,
  asEpoch,
  nextCommitSeq,
  nextEpoch,
  type CommitSeq,
  type Epoch,
} from './causal.ts';
import { resamplePcm16Mono } from './pcm-resample.ts';
import type { SttProvider } from './providers.ts';
import {
  buildRealtimeHeaders,
  buildRealtimeWsUrl,
  realtimeAsrDefaults,
  resolveRealtimeDialect,
  type RealtimeDialect,
} from './realtime-dialect.ts';
import type { RealtimeServerEvent as ServerEvent } from './realtime-events.ts';
import { AsrCommitTracker, type AsrCommitRecord } from './voice/asr-commit-history.ts';

const OPEN = 1;
const CLOSING = 2;
const CLOSED = 3;
const DEFAULT_MODEL = realtimeAsrDefaults('dashscope').model;
/**
 * `commit` 之后等 `.completed` / `.failed` 的上限。
 * 服务端漏回定稿时，看门狗到点就解除 `awaitingDecode`，避免整条会话卡死。
 * `decodeTimeoutMs <= 0` 关闭。
 */
const DEFAULT_DECODE_TIMEOUT_MS = 8_000;
/** WebSocket 建连与 `session.updated` 握手超时上限（`<= 0` 关闭）。 */
export const DEFAULT_CONNECT_TIMEOUT_MS = 10_000;
/**
 * 未就绪期间 `backlog` 默认字节上限（8 s 16 kHz PCM16）。
 *
 * 与 `MAX_HELD_BYTES` 及 `DEFAULT_DECODE_TIMEOUT_MS = 8_000` 对齐：2.0–8.0 s
 * 的长尾解码窗口里，无论音频是直接补推还是经超时 / `error` 迁移进 backlog，
 * 连续人声都不会丢掉句首帧。
 */
export const DEFAULT_MAX_BACKLOG_BYTES = 32 * 8000;
/**
 * 解码窗口内最多暂存多少音频（8 s）。
 *
 * 与 `DEFAULT_DECODE_TIMEOUT_MS` 及 `src/omni/uplink-ledger.ts` 对齐：正常解码
 * ~261 ms，但 2–8 s 的长尾窗口里连续人声不能丢句首帧。
 */
const MAX_HELD_BYTES = 32 * 8000;
/** 解码窗口内「还没开口」时保留的最近音频（150 ms，与 omni-shadow 一致） */
const RING_BYTES = 32 * 150;
/** 失效 `item_id` 集合上限：服务端持续报错 / 连续插话时也要保持内存有界。 */
const MAX_STALE_ITEM_IDS = 32;

/** 未就绪时排队的条目：音频与 commit 边界必须保持先后顺序。 */
type BacklogEntry =
  | { readonly kind: 'audio'; readonly pcm: Buffer; readonly voiced: boolean }
  | { readonly kind: 'commit' };
/** 解码窗口内暂存的条目：只有音频与 commit 边界，没有 `voiced`（能进来就是人声）。 */
type HeldEntry =
  | { readonly kind: 'audio'; readonly pcm: Buffer }
  | { readonly kind: 'commit' };

/** 只用到这么点成员，抽出来是为了单测能塞假 socket。 */
export interface RealtimeSocket {
  readonly readyState: number;
  send(data: string): void;
  close(): void;
  on(event: string, cb: (...args: never[]) => void): void;
}

export type RealtimeSocketFactory = (
  url: string,
  apiKey: string,
  headers?: Readonly<Record<string, string>>,
) => RealtimeSocket;

export interface QwenRealtimeAsrOptions {
  apiKey: string;
  url?: string;
  model?: string;
  /**
   * 协议方言。缺省时按 `url` 自动嗅探，回退 `dashscope`（保持旧行为逐字不变）。
   * - `dashscope`：16 kHz 上行、`session.update`、`corpus.text`
   * - `openai-beta`：24 kHz 上行、`OpenAI-Beta: realtime=v1`、`transcription_session.update`、`prompt`
   * - `openai-ga`：24 kHz 上行、`session.update`（`type: 'transcription'`）、`prompt`
   */
  readonly dialect?: RealtimeDialect;
  /** 附加到 WebSocket 握手的自定义请求头（例如代理鉴权头或版本头）。 */
  readonly extraHeaders?: Readonly<Record<string, string>>;
  /** 发送给远端 WS 的 PCM16 采样率（缺省按方言：dashscope 16 kHz / OpenAI 24 kHz）。 */
  readonly inputSampleRate?: number;
  /**
   * 静态热词，写入 `input_audio_transcription.corpus.text`。
   *
   * 缺省、或 trim 之后为空，则不增加这个字段（两个提示都空时连
   * `input_audio_transcription` 都不出现）——旧的 `session.update` 必须保持原样。
   * 实测这条偏置能把「显克微奇《奇主之声》」拉回「莱姆《其主之声》」，热路径不再多一次往返。
   */
  readonly corpusText?: string;
  /**
   * 识别语言，写入 `input_audio_transcription.language`。
   * 同样：缺省或 trim 后为空就不写。
   */
  readonly language?: string;
  /**
   * 端点（句尾）归谁判：
   *
   * - `manual`（默认）：`turn_detection: null`，我们发 `input_audio_buffer.commit`
   *   才解码这一段。实测 `commit → 定稿` 中位 **261 ms**。
   * - `vad`：开服务端 VAD（`server_vad`），它自己判句尾，`speech_stopped → 定稿`
   *   实测 **139–204 ms**，比手动 commit 快。
   *
   * 为什么默认还是 `manual`：端点在谁手里决定了一堆旋钮的语义
   * （`VOICE_COMMIT_MS`、`VOICE_PAUSE_DETECT_MS`、组装器的封段逻辑）。
   * 走 `vad` 时那些旋钮**全都不生效**，静音窗变成服务端的下限 200 ms ——
   * 换之前先按 `docs/QWEN-REALTIME-ASR-PROBED.md` 的口径量一遍。
   */
  readonly turnDetection?: 'manual' | 'vad';
  /** `vad` 模式下的静音窗（服务端下限 200，填更小不生效 —— 见探针） */
  readonly vadSilenceMs?: number;
  /**
   * 等这一发 `commit` 的定稿最多多久（毫秒）。缺省 {@link DEFAULT_DECODE_TIMEOUT_MS}。
   * `<= 0` 关闭看门狗。到点只解除等待并按解码结束冲刷，不另造一句转写。
   */
  readonly decodeTimeoutMs?: number;
  /** WebSocket `open` 与 `session.updated` 握手超时（毫秒）；`<= 0` 关闭。 */
  readonly connectTimeoutMs?: number;
  /** 未就绪音频 `backlog` 字节上限（默认 {@link DEFAULT_MAX_BACKLOG_BYTES}）。 */
  readonly maxBacklogBytes?: number;
  /**
   * 一句封段后的定稿。
   *
   * @param commitSeq 产出这句的那一发 commit 的**因果出生证**（见 `causal.ts`）。
   *   宿主判「这段是不是开轮之前录的」只认它 —— 比到达时刻干净。
   */
  onSentence: (text: string, index: number, commitSeq?: CommitSeq) => void;
  /**
   * 段内增量（`.text` 的 `stash`），会反复改写，不能拼。
   *
   * @param commitSeq 这段增量属于哪一发：解码窗口内是**正在解的那一发**
   *   （`decodingCommitSeq`，可能是旧段）；空闲时是用户新开口、尚未封段，
   *   其出生证是下一发（`commitSeq() + 1`）。
   */
  onPartial?: (text: string, commitSeq?: CommitSeq) => void;
  onError?: (e: Error) => void;
  log?: (line: string) => void;
  /** 可选时钟，供按 `commitSeq` 记录 partial 稳定时刻（默认 `Date.now`）。 */
  readonly now?: () => number;
  /** 测试注入 */
  socketFactory?: RealtimeSocketFactory;
}

export class QwenRealtimeAsrError extends Error {}

export class QwenRealtimeAsr {
  private readonly opts: QwenRealtimeAsrOptions;
  private readonly log: (line: string) => void;
  private readonly dialect: RealtimeDialect;
  private readonly inputSampleRate: number;
  /** 两段握手（`open` / `session.updated`）共用的超时上限；`<= 0` 关闭。 */
  private readonly connectTimeoutMs: number;
  /** 未就绪 `backlog` 的字节上限；至少保留 1 字节，实际按帧淘汰时至少留最新一帧。 */
  private readonly maxBacklogBytes: number;
  private ws: RealtimeSocket | null = null;
  /**
   * 连接相位。`isReady` 只认 `live`，不再用 ready / connecting / dropping 三处布尔。
   *
   * - `down`：没有连接，`feed()` 可以重建
   * - `connecting`：WebSocket 还在握手
   * - `handshaking`：套接字已开，已发 `session.update`，等 `session.updated`
   * - `live`：可以推音频、可以 commit
   * - `closed`：`close()` 之后的吸收态，不再重连
   */
  private linkPhase: 'down' | 'connecting' | 'handshaking' | 'live' | 'closed' = 'down';
  /** 每次 `connect()` 加一。旧 socket 的回调看见代次不对就直接返回。 */
  private wsGen: Epoch = asEpoch(0);
  /**
   * 建连的 `await` 还挂着时，`close()` / `drop()` 用它解开。
   * 回调首行发现代次失效会直接 return，不解开的话这次 `connect()` 永远等不到头。
   */
  private settleConnect: (() => void) | null = null;
  /**
   * 未就绪时先攒着，别丢音频。`voiced` 与 `commit` 边界的先后顺序都要原样留到
   * `session.updated` / 重连后补推 —— 一段音频一个边界，绝不合并两次封段。
   */
  private backlog: BacklogEntry[] = [];
  /** `backlog` 的精确字节数；所有增删都必须与 {@link backlog} 同步。 */
  private backlogBytes = 0;
  /** `backlog` 里的音频条目数；淘汰时用它保证至少留最新 1 帧。 */
  private backlogAudioCount = 0;
  /**
   * 上次 `commit` 之后有没有**真正属于下一段**的新音频。
   *
   * 必须有这道闸：空缓冲 commit 会被服务端回 `maybe no invalid audio stream`。
   *
   * 但它只在**解码结束之后**才允许置位 —— 见 {@link awaitingDecode}。
   */
  private dirty = false;
  /**
   * 上一发 `commit` 发出去了、`.completed` 还没回来。
   *
   * **这期间 append 的音频属于上一条缓冲**，不属于下一段。实测 5 场 5 次
   * `maybe no invalid audio stream` 全部是这个原因：客户端把「解码窗口内推上去的
   * 音频」记成了新音频，于是第二次 commit 提交了一个服务端认为空的缓冲。
   * 反证在同一批档案里：那 5 次的定稿文本**全部完整**——多出来的那 200–300 ms
   * 早就被上一发解掉了。
   *
   * 清空点有三个，缺一个就会永久卡住：
   * - `.completed` → 解码结束，之后来的音频才算新的一段
   * - `.failed` / `.error` → 这一发废了，得重新武装，并吃掉对应的 `discardLeft`
   * - 看门狗超时 → 服务端漏回定稿时也不能一直挂着
   */
  private awaitingDecode = false;
  /** `awaitingDecode` 的一次性看门狗。`.completed` / 失败 / `drop` / `close` 都要清掉。 */
  private decodeTimer: ReturnType<typeof setTimeout> | null = null;
  /**
   * `handshaking` 阶段等 `session.updated` / `transcription_session.updated` 的看门狗。
   * 到点即摘链，避免永久卡在 `handshaking`；收到回执 / `drop` / `close` 时清掉。
   */
  private handshakeTimer: ReturnType<typeof setTimeout> | null = null;
  /**
   * **解码窗口内的 PCM 先存本地**，定稿之后再推上去。
   *
   * 为什么必须存：实测（`tmp/omni-probe/asr-3cell.cjs`）在解码窗口里 append 的音频
   * **服务端直接丢掉** —— 既不进正在解的那一条（第一段定稿不含它），也不进下一条
   * （第二段定稿是空的）。两组都是 500 ms 真人语音，凭空消失。
   * 反过来（`asr-hold-fix.cjs`）只把同一段音频攒到定稿之后再推，两段定稿都齐。
   *
   * 上限按 8 s 兜（见 {@link MAX_HELD_BYTES}）：正常解码 ~261 ms，真卡住时宁可丢
   * 尾巴也不能无限涨内存。条目里也带 `commit` 边界 —— 解码窗口里多次封段时，
   * 段与段的先后顺序全靠它保。
   */
  private heldDuringDecode: HeldEntry[] = [];
  private heldBytes = 0;
  /**
   * 窗口内「还没开口」时留的最近几帧（防软起音被切掉）。
   *
   * 与 `omni-shadow` 的 mute+ring 同一套规则：没见过有声帧之前不攒，[`RING_BYTES`]
   * 一满就丢最老的。
   */
  private ringDuringDecode: Buffer[] = [];
  private ringBytes = 0;
  /** 窗口内已经见过有声帧（只用来记账，不再决定后面所有帧的去向） */
  private holdActive = false;
  /**
   * 上一次 `commit` 之后有没有人真的说过话。
   *
   * 与 {@link dirty} 的区别：`dirty` 说「缓冲里有音频」，这个说「**缓冲里有人声**」。
   * 能量门 `holdMs` 2 s 关得比封段晚得多，尾静音会一直灌进来 —— 只要还没人开口，
   * 它们就只进 {@link ringDuringDecode}，既不 append 也不点亮 `dirty`。
   * 没有这道闸，`gate.close` 的 `hangup()` 会拿纯静音封段，换来一句幻觉定稿。
   */
  private pendingVoice = false;
  /**
   * 在等这一段解码结束的宿主动作（见 {@link whenDecoded}）。
   *
   * 只用来回答一个问题：「判停要开轮了，可这段还没解完 —— 还值得等吗？」
   */
  private decodeWaiters: Array<() => void> = [];
  private seq = 0;
  /**
   * 已**真正发出去**的 commit 序号（从 0 起，单调）。
   *
   * 只在一处 `+1`：{@link commit} 里 `input_audio_buffer.commit` 真的写进
   * WebSocket 那一刻。跳过（`!dirty`）、解码窗口里延后的 `commit` 边界
   * （{@link heldDuringDecode}）、以及「还没就绪先排进 backlog」都不占号 ——
   * 宿主以前自己数，跳过时虚增、`hangup()` 时漏增，转写戴的出生证就指错了段
   * （`causal.ts` 里那条水位线全靠它）。
   *
   * 断线重连**不清零**：清零会让新会话的 1 号与旧水印撞车，旧段被判成
   * 「不是旧段」，反而更容易自己打断自己。
   */
  private _commitSeq: CommitSeq = asCommitSeq(0);
  /**
   * 当前正在解码的那一发 commit 的序号。
   *
   * 只在真发出 commit 的那一刻改写。定稿（`.completed`）必须**先**把它取走
   * 再去 `flushHeld()` —— 那个调用可能立刻补发延后的下一发，把这里改成新号。
   */
  private decodingCommitSeq: CommitSeq = asCommitSeq(0);
  /** 还有几条 `commit` 的结果要扔掉（打断用，`clear` 不存在） */
  private discardLeft = 0;
  /**
   * 当前在途解码对应的服务端 `item_id`（由 `input_audio_buffer.committed` 带回）。
   * 迟到 / 串段的 `.delta` / `.text` / `.completed` / `.failed` 靠它识别并隔离。
   */
  private decodingItemId: string | null = null;
  /** 已作废的 `item_id`（有界，超 {@link MAX_STALE_ITEM_IDS} 淘汰最旧）。 */
  private readonly staleItemIds = new Set<string>();
  /** OpenAI `.delta` 增量是片段（DashScope `.text` 的 `stash` 是累积），本地拼接后统一抛给 `onPartial`。 */
  private partialBuffer = '';
  /** 按 `commitSeq` 记账的 partial / 定稿历史（有界，见 `voice/asr-commit-history.ts`）。 */
  private readonly commitHistory = new AsrCommitTracker();
  /** commit 前稳定时刻的时钟；测试注入虚拟时钟，生产用 `Date.now`。 */
  private readonly now: () => number;

  constructor(opts: QwenRealtimeAsrOptions) {
    this.opts = opts;
    this.now = opts.now ?? Date.now;
    this.log = opts.log ?? (() => {});
    this.dialect = opts.dialect ?? resolveRealtimeDialect(undefined, opts.url);
    this.inputSampleRate = opts.inputSampleRate ?? realtimeAsrDefaults(this.dialect).inputRate;
    this.connectTimeoutMs = opts.connectTimeoutMs ?? DEFAULT_CONNECT_TIMEOUT_MS;
    const rawMaxBacklog = opts.maxBacklogBytes;
    this.maxBacklogBytes = rawMaxBacklog !== undefined && Number.isFinite(rawMaxBacklog)
      ? Math.max(1, Math.floor(rawMaxBacklog))
      : DEFAULT_MAX_BACKLOG_BYTES;
  }

  /**
   * 唯一就绪判定：相位是 `live`，而且当前套接字确实还开着。
   * `CLOSING` / `CLOSED` 不算就绪，避免把音频推进死连接。
   */
  get isReady(): boolean {
    return this.linkPhase === 'live' && this.ws !== null && this.ws.readyState === OPEN;
  }

  /** `closed` 是吸收态：一旦 `close()`，后面任何迁移都不再改相位。 */
  private setLink(next: 'down' | 'connecting' | 'handshaking' | 'live' | 'closed'): void {
    if (this.linkPhase === 'closed') return;
    this.linkPhase = next;
  }

  /**
   * 重新读相位。直接写 `this.linkPhase === …` 时，函数开头的收窄会跨过 `await`
   * 一直生效，把后面 `close()` / `drop()` 改过的相位判成不可能。
   */
  private linkIs(phase: 'down' | 'connecting' | 'handshaking' | 'live' | 'closed'): boolean {
    return this.linkPhase === phase;
  }

  async connect(): Promise<void> {
    if (!this.linkIs('down') || this.ws !== null) return;
    this.setLink('connecting');
    const myGen = (this.wsGen = nextEpoch(this.wsGen));
    try {
      // 不清 backlog：`drop()` 留下的未发送音频要在这条新连接上补发。
      const defaults = realtimeAsrDefaults(this.dialect);
      const headers = buildRealtimeHeaders(this.opts.apiKey, this.dialect, this.opts.extraHeaders);
      const factory: RealtimeSocketFactory = this.opts.socketFactory
        ?? ((url, apiKey, reqHeaders) => new WebSocket(url, {
          headers: reqHeaders ?? { Authorization: `Bearer ${apiKey}` },
          maxPayload: 16 << 20,
        }) as unknown as RealtimeSocket);
      const baseUrl = this.opts.url ?? defaults.url;
      const url = this.dialect === 'dashscope'
        ? buildRealtimeWsUrl(baseUrl, { model: this.opts.model ?? defaults.model })
        : buildRealtimeWsUrl(baseUrl, { intent: 'transcription' });
      const ws = factory(url, this.opts.apiKey, headers);
      if (myGen !== this.wsGen || this.linkIs('closed')) {
        try { ws.close(); } catch { /* 已断 */ }
        return;
      }
      this.ws = ws;

      let settle: (() => void) | null = null;
      try {
        await new Promise<void>((resolve, reject) => {
          let timer: ReturnType<typeof setTimeout> | null = null;
          const clearTimer = (): void => {
            if (timer === null) return;
            clearTimeout(timer);
            timer = null;
          };
          // `drop()` / `close()` 通过 settleConnect 解开建连，必须在那一刻清掉看门狗。
          const finish = (): void => {
            clearTimer();
            resolve();
          };
          settle = finish;
          this.settleConnect = finish;
          ws.on('open', () => {
            clearTimer();
            if (myGen !== this.wsGen || this.linkPhase === 'closed') return;
            resolve();
          });
          ws.on('error', (...args: never[]) => {
            clearTimer();
            if (myGen !== this.wsGen || this.linkPhase === 'closed') return;
            reject(new QwenRealtimeAsrError(`WebSocket 连接失败: ${String(args[0])}`));
          });
          ws.on('close', () => {
            clearTimer();
            if (myGen !== this.wsGen || this.linkPhase === 'closed') return;
            reject(new QwenRealtimeAsrError('连接在就绪前关闭'));
          });
          if (this.connectTimeoutMs > 0) {
            timer = setTimeout(() => {
              timer = null;
              reject(new QwenRealtimeAsrError('WebSocket 建连超时'));
            }, this.connectTimeoutMs);
            timer.unref?.();
          }
        });
      } catch (e) {
        const error = e instanceof Error ? e : new QwenRealtimeAsrError(String(e));
        if (this.ws === ws) this.drop(ws);
        try { ws.close(); } catch { /* 已断 */ }
        throw error;
      } finally {
        // 只摘自己的 settle。`feed()` 可能已经 drop 掉这条并建了下一条，
        // 无条件清空会把新连接的 await 一起拆掉。
        if (settle !== null && this.settleConnect === settle) this.settleConnect = null;
      }
      if (myGen !== this.wsGen || this.linkIs('closed')) {
        if (this.ws === ws) this.drop(ws);
        return;
      }

      this.setLink('handshaking');
      ws.on('message', (...args: never[]) => {
        if (myGen !== this.wsGen || this.linkPhase === 'closed') return;
        if (this.ws === ws) this.onMessage(args[0]);
      });
      ws.on('error', (...args: never[]) => {
        if (myGen !== this.wsGen || this.linkPhase === 'closed') return;
        if (this.ws !== ws) return;
        this.opts.onError?.(new QwenRealtimeAsrError(`WebSocket error: ${String(args[0])}`));
      });
      ws.on('close', () => {
        if (myGen !== this.wsGen || this.linkPhase === 'closed') return;
        this.log('[asr] 连接关闭');
        // 只有这条就是当前连接时才清状态：迟到的 close 不能影响后来者
        this.drop(ws);
      });

      if (this.startSession()) {
        this.armHandshakeWatchdog(ws, myGen);
      }
    } finally {
      // 代次已经不是这一次时，相位归后来的 connect / close 管，这里不能改回 down。
      if (myGen === this.wsGen && this.linkIs('connecting')) this.setLink('down');
    }
  }

  /**
   * 摘掉**指定**这条连接的状态（迟到的 close 不能影响新连接）。
   *
   * 主动断旧链是为了重连：还没发出去的 `backlog` 留给下一条。
   * 只有已经 `close()` 的吸收态才把 backlog 一起清掉。
   */
  private drop(ws: RealtimeSocket | null): boolean {
    if (ws === null || this.ws !== ws) return false;
    const terminal = this.linkPhase === 'closed';
    this.ws = null;
    this.wsGen = nextEpoch(this.wsGen);
    this.abandonConnectAttempt();
    this.resetSessionState(terminal);
    this.setLink('down');
    return true;
  }

  /** 解开还挂在 `connect()` 里的那次 await。代次失效的回调会直接 return，不能让它把建连挂死。 */
  private abandonConnectAttempt(): void {
    const settle = this.settleConnect;
    this.settleConnect = null;
    settle?.();
  }

  /**
   * `drop()` 与 `close()` 共用的会话复位。
   *
   * 连接没了之后，静音门、丢弃计数和「等解码」的人都必须回到初值，
   * 否则下一条连接会把上一句的尾巴或一张作废票带过去，
   * `whenDecoded()` 也会一直挂着。
   *
   * `clearBacklog` 只在 `close()` 彻底结束会话时为真。
   * `drop()` 重连时要留下还没发出去的音频，否则 `CLOSING` / `CLOSED`
   * 期间攒下的帧会在摘链时被整表丢掉。
   */
  private resetSessionState(clearBacklog: boolean): void {
    if (clearBacklog) {
      this.backlog = [];
      this.backlogBytes = 0;
      this.backlogAudioCount = 0;
    }
    this.dirty = false;
    this.awaitingDecode = false;
    this.clearDecodeWatchdog();
    this.clearHandshakeTimer();
    this.pendingVoice = false;
    this.holdActive = false;
    this.discardLeft = 0;
    this.heldDuringDecode = [];
    this.heldBytes = 0;
    this.decodingItemId = null;
    this.staleItemIds.clear();
    this.ringDuringDecode = [];
    this.ringBytes = 0;
    this.partialBuffer = '';
    this.resolveDecode();
  }

  /**
   * 追加一条未发送条目；`commit` 边界只跟在音频后面。
   *
   * 空 `commit` 会被服务端拒，连续两个边界也没有意义 —— 两者都不入队。
   */
  private pushBacklog(entry: BacklogEntry): void {
    if (entry.kind === 'commit') {
      if (this.backlog.length === 0) return;
      if (this.backlog[this.backlog.length - 1]?.kind !== 'audio') return;
      this.backlog.push(entry);
      return;
    }
    this.backlog.push(entry);
    this.backlogBytes += entry.pcm.length;
    this.backlogAudioCount += 1;
    this.trimBacklog();
  }

  /**
   * 未就绪缓冲只保留最新的 {@link maxBacklogBytes} 字节。
   *
   * 至少保留最新 1 帧（单帧本身超限时也不切碎它）；淘汰发生时把本次丢掉的
   * 字节数显式记进日志，现场能直接看出音频被截了多少。淘汰后队首若只剩
   * 孤立的 `commit` 边界（其前已无音频），一并裁掉避免补发空 commit。
   */
  private trimBacklog(): void {
    let dropped = 0;
    while (this.backlogBytes > this.maxBacklogBytes && this.backlogAudioCount > 1) {
      const oldest = this.backlog.shift();
      if (oldest === undefined) break;
      if (oldest.kind === 'audio') {
        this.backlogBytes -= oldest.pcm.length;
        this.backlogAudioCount -= 1;
        dropped += oldest.pcm.length;
      }
    }
    while (this.backlog[0]?.kind === 'commit') this.backlog.shift();
    if (dropped > 0) {
      this.log(`[asr] 未就绪缓冲超限，截断最早音频（丢弃 ${dropped} B）`);
    }
  }

  /**
   * 建会话。
   *
   * 默认 `turn_detection: null`：**关掉服务端 VAD，端点归我们**——
   * `silence_duration_ms` 的下限是 200（文档 + 实测），传 null 才拿得到「更快的封段」。
   * `turnDetection: 'vad'` 时反过来：交给服务端判，换它 139–204 ms 的 `speech_stopped`。
   */
  private startSession(): boolean {
    const vad = this.opts.turnDetection === 'vad';
    const corpus = this.opts.corpusText?.trim() ?? '';
    const lang = this.opts.language?.trim() ?? '';
    const turnDetection = vad
      ? { type: 'server_vad', silence_duration_ms: this.opts.vadSilenceMs ?? 200 }
      : null;

    if (this.dialect === 'openai-beta') {
      const model = this.opts.model ?? realtimeAsrDefaults('openai-beta').model;
      return this.sendSessionConfig({
        type: 'transcription_session.update',
        session: {
          input_audio_format: 'pcm16',
          input_audio_transcription: {
            model,
            ...(lang !== '' ? { language: lang } : {}),
            ...(corpus !== '' ? { prompt: corpus } : {}),
          },
          turn_detection: turnDetection,
        },
      });
    }

    if (this.dialect === 'openai-ga') {
      const model = this.opts.model ?? realtimeAsrDefaults('openai-ga').model;
      return this.sendSessionConfig({
        type: 'session.update',
        session: {
          type: 'transcription',
          audio: {
            input: {
              format: { type: 'audio/pcm', rate: this.inputSampleRate },
              transcription: {
                model,
                ...(lang !== '' ? { language: lang } : {}),
                ...(corpus !== '' ? { prompt: corpus } : {}),
              },
              turn_detection: turnDetection,
            },
          },
        },
      });
    }

    // DashScope：两个都空就别加键。多写一个空的 input_audio_transcription 也会让旧报文对不上。
    const transcription = (corpus !== '' || lang !== '')
      ? {
          model: this.opts.model ?? DEFAULT_MODEL,
          ...(lang !== '' ? { language: lang } : {}),
          ...(corpus !== '' ? { corpus: { text: corpus } } : {}),
        }
      : undefined;
    return this.sendSessionConfig({
      type: 'session.update',
      session: {
        modalities: ['text'],
        input_audio_format: 'pcm',
        turn_detection: turnDetection,
        ...(transcription ? { input_audio_transcription: transcription } : {}),
      },
    });
  }

  /**
   * 发会话配置。写失败时立刻摘链关旧 socket，绝不留在 `handshaking` 等一个
   * 永远不会来的 `session.updated`；下一次 `feed()` / `connect()` 再重建。
   * 未发送的音频与 `commit` 边界都在 `backlog` 里，`drop()` 不会丢。
   */
  private sendSessionConfig(payload: unknown): boolean {
    if (this.sendRaw(payload)) return true;
    const dead = this.ws;
    this.drop(dead);
    try { dead?.close(); } catch { /* 已断 */ }
    return false;
  }

  feed(pcm: Buffer, voiced?: boolean): void {
    if (this.linkPhase === 'closed') return;
    // `CLOSING` / `CLOSED` 都已经不是 live。先摘掉这条死链，未发送的 backlog
    // 留给重连，不要推进这个 socket。
    // `CONNECTING` / `OPEN` 不能摘 —— 早期版本这里写的是 `readyState !== OPEN`，
    // 结果第一个音频块就在建连期间把 `this.ws` 摘空，会话从此再也建不起来
    // （表现为连接超时）。
    if (this.ws !== null && (this.ws.readyState === CLOSING || this.ws.readyState === CLOSED)) {
      const dead = this.ws;
      if (this.drop(dead)) this.log('[asr] 套接字已结束，未发送音频留给重连');
    }
    // 懒连接：服务端没有 IDLE 超时，但空连接纯属浪费，有音频再建
    if (this.ws === null && this.linkPhase === 'down') {
      void this.connect().catch((e: Error) => { this.opts.onError?.(e); });
    }
    if (!this.isReady) {
      this.pushBacklog({ kind: 'audio', pcm, voiced: voiced !== false });
      return;
    }
    this.sendAudio(pcm, voiced);
  }

  /**
   * 推一块音频。
   *
   * 解码窗口（`awaitingDecode`）里的音频服务端会丢，所以要暂存 —— 但**只暂存
   * 说得出话的那部分**。尾静音一样会被 `onSpeech` 灌进来（能量门 `holdMs` 2 s
   * 关得比 `commitMs` 20 ms 晚得多），攒下来补推上去会让服务端稳定吐一个幻觉定稿：
   * 实测 150 ms 纯静音 → 「嗯。」。所以窗口内先按 omni-shadow 那套「闭嘴 + 环形
   * 缓冲」处理：没见过有声帧之前只留最近 150 ms，一旦有声全部转正。
   */
  private sendAudio(pcm: Buffer, voiced?: boolean): void {
    if (this.awaitingDecode) {
      if (voiced !== false) {
        // 开口了：软起音那几帧在 ring 里，一起转正
        this.holdActive = true;
        for (const part of this.ringDuringDecode.splice(0)) {
          this.pushHeld(part);
        }
        this.ringBytes = 0;
        this.pushHeld(pcm);
        return;
      }
      // 静音：**不进 `heldDuringDecode`**，只留最近一小截（可能是下一个音的软起音）。
      //
      // 曾经是「一旦说过话，之后所有帧都攒」—— 于是封段后那 300–500 ms 尾静音
      // 被一起补推上去，服务端稳定吐幻觉定稿（真机 2026-11-23 05:14 那场：
      // 第 4 轮补推 16 帧后吐 `Okay.`、第 6 轮 16 帧后 `Thank you.`、
      // 第 7 轮 14 帧后 `嗯。`）。
      this.pushRing(pcm);
      return;
    }
    // `voiced === undefined`（老调用点 / backlog 补推）= 不知道，按有声处理
    if (voiced === false && !this.pendingVoice) {
      // 这段还没人说过话：静音**不进缓冲、不置 `dirty`**。
      //
      // 不这么做的话，能量门那 2 s 的 hold 会把尾静音一路 append 上来、把 `dirty`
      // 重新点亮 —— `gate.close` 的 `hangup()` 于是再 commit 一次，纯静音封出一句
      // 幻觉定稿（`20261123-051448` 第 5 轮就是这么凭空开出来的 `Okay.` 轮）。
      this.pushRing(pcm);
      return;
    }
    // 软起音那几帧在 ring 里：开口那一刻一起带上，别把起音切掉
    const frames: Array<{ pcm: Buffer; voiced: boolean }> = this.ringDuringDecode
      .splice(0)
      .map((part) => ({ pcm: part, voiced: true }));
    this.ringBytes = 0;
    frames.push({ pcm, voiced: voiced !== false });
    for (let i = 0; i < frames.length; i += 1) {
      const frame = frames[i];
      if (frame === undefined) continue;
      if (this.appendAudio(frame.pcm)) continue;
      // 写失败：从这一帧起（含它和后面没发出去的 pcm）按原序退回 backlog。
      // 绝不置 `dirty` —— 这段音频服务端没收到，重连补发之后才算新的一段。
      // 已排队的 `commit` 边界仍留在 backlog 里，不需要额外的布尔回填。
      const dead = this.ws;
      this.drop(dead);
      try { dead?.close(); } catch { /* 已断 */ }
      for (let j = i; j < frames.length; j += 1) {
        const rest = frames[j];
        if (rest !== undefined) {
          this.pushBacklog({ kind: 'audio', pcm: rest.pcm, voiced: rest.voiced });
        }
      }
      this.log('[asr] 音频写入失败，未发送帧留给重连');
      if (this.linkPhase === 'down') {
        void this.connect().catch((e: Error) => { this.opts.onError?.(e); });
      }
      return;
    }
    if (voiced !== false) this.pendingVoice = true;
    this.dirty = true;
  }

  /** 上行固定 16 kHz，仅在远端方言要求其他采样率（如 OpenAI 24 kHz）时在发送边界重采样。 */
  private appendAudio(pcm: Buffer): boolean {
    const wire = this.inputSampleRate === 16_000
      ? pcm
      : resamplePcm16Mono(pcm, 16_000, this.inputSampleRate);
    return this.sendRaw({ type: 'input_audio_buffer.append', audio: wire.toString('base64') });
  }

  /** 静音或软起音先进这个小环；开口那一刻再转正 */
  private pushRing(pcm: Buffer): void {
    this.ringDuringDecode.push(pcm);
    this.ringBytes += pcm.length;
    while (this.ringBytes > RING_BYTES && this.ringDuringDecode.length > 0) {
      this.ringBytes -= this.ringDuringDecode.shift()?.length ?? 0;
    }
  }

  /** 解码窗口里再攒一帧有声 PCM；超上限按 FIFO 丢最早音频，并裁掉队首孤立边界。 */
  private pushHeld(pcm: Buffer): void {
    this.heldDuringDecode.push({ kind: 'audio', pcm });
    this.heldBytes += pcm.length;
    while (this.heldBytes > MAX_HELD_BYTES && this.heldDuringDecode.length > 0) {
      const evicted = this.heldDuringDecode.shift();
      if (evicted === undefined) break;
      if (evicted.kind === 'audio') {
        this.heldBytes -= evicted.pcm.length;
        this.log('[asr] 暂存溢出，丢掉最早一帧');
      }
    }
    while (this.heldDuringDecode[0]?.kind === 'commit') this.heldDuringDecode.shift();
  }

  /**
   * 把解码窗口里攒下的**第一段**推上去 —— 它们到这一刻才真正属于下一段。
   *
   * 只弹到首个 `commit` 边界（含）为止；后面的段继续留在 {@link heldDuringDecode}，
   * 等这一发 `.completed` 回来再逐段补发，绝不把两段音频合并进一次 commit。
   */
  private flushHeld(): void {
    // 队首孤立边界（其前没有音频）没有可封的内容。
    while (this.heldDuringDecode[0]?.kind === 'commit') this.heldDuringDecode.shift();
    if (this.heldDuringDecode.length === 0) {
      // 窗口内一直是静音：一个字都没说，推上去只会换来一句「嗯。」
      this.ringDuringDecode = [];
      this.ringBytes = 0;
      this.holdActive = false;
      return;
    }
    const segmentFrames: Buffer[] = [];
    let hasCommit = false;
    while (this.heldDuringDecode.length > 0) {
      const entry = this.heldDuringDecode.shift();
      if (entry === undefined) break;
      if (entry.kind === 'audio') {
        segmentFrames.push(entry.pcm);
        this.heldBytes -= entry.pcm.length;
        continue;
      }
      hasCommit = true;
      break;
    }
    if (this.heldDuringDecode.length === 0) {
      this.ringDuringDecode = [];
      this.ringBytes = 0;
      this.holdActive = false;
    } else {
      // 还有下一段：它的软起音 ring 仍有用。
      this.holdActive = this.heldDuringDecode.some((entry) => entry.kind === 'audio');
    }
    let sent = 0;
    for (; sent < segmentFrames.length; sent += 1) {
      const pcm = segmentFrames[sent];
      if (pcm === undefined) continue;
      if (this.appendAudio(pcm)) continue;
      // 写失败：先快照后续段，再摘链；未发出的帧、commit 边界、后续段一起回 backlog。
      const remainingHeld = this.heldDuringDecode.splice(0);
      this.heldBytes = 0;
      const dead = this.ws;
      this.drop(dead);
      try { dead?.close(); } catch { /* 已断 */ }
      for (let i = sent; i < segmentFrames.length; i += 1) {
        const rest = segmentFrames[i];
        if (rest !== undefined) this.pushBacklog({ kind: 'audio', pcm: rest, voiced: true });
      }
      if (hasCommit) this.pushBacklog({ kind: 'commit' });
      this.requeueHeld(remainingHeld);
      this.log(`[asr] 补推解码期音频失败，${segmentFrames.length - sent} 帧留给重连`);
      if (this.linkPhase === 'down') {
        void this.connect().catch((e: Error) => { this.opts.onError?.(e); });
      }
      return;
    }
    this.dirty = true;
    // 补推的是「说过话的那部分」，所以这时才算缓冲里有人声
    this.pendingVoice = true;
    this.log(`[asr] 补推解码期暂存的 ${segmentFrames.length} 帧`);
    if (!hasCommit) return;
    // 备份后续段：`commit()` 写失败会 `drop()` 复位 `heldDuringDecode`。
    const remainingHeld = this.heldDuringDecode.slice();
    this.commit();
    if (!this.isReady && this.linkPhase !== 'closed') {
      // `commit()` 写失败已经摘掉旧链：刚 append 进去的整段音频随旧 socket
      // 一起丢了。必须按原序回灌「当前段音频 → 当前段 commit 边界 → 后续暂存
      // 段」，否则这段（含句首帧）会被下一段顶掉，或两段被合并进一次 commit。
      for (const pcm of segmentFrames) {
        this.pushBacklog({ kind: 'audio', pcm, voiced: true });
      }
      this.pushBacklog({ kind: 'commit' });
      this.requeueHeld(remainingHeld);
      this.log('[asr] 补推后 commit 写入失败，当前段与后续段留给重连');
      if (this.linkPhase === 'down') {
        void this.connect().catch((e: Error) => { this.opts.onError?.(e); });
      }
    }
  }

  /** 把解码期暂存条目按原序迁入 backlog（暂存里的音频都是人声）。 */
  private requeueHeld(entries: readonly HeldEntry[]): void {
    for (const entry of entries) {
      if (entry.kind === 'audio') {
        this.pushBacklog({ kind: 'audio', pcm: entry.pcm, voiced: true });
      } else {
        this.pushBacklog({ kind: 'commit' });
      }
    }
  }

  /**
   * 把「到目前为止的音频」封成一段交给服务端解码。
   *
   * 调用点：宿主静音计时到点（`UtteranceAssembler.onCommit`）。
   * 没有新音频就**什么都不发** —— 空 commit 会报错，而且只会白挨一发。
   */
  commit(): void {
    if (this.linkPhase === 'closed') return;
    if (!this.isReady) {
      // 未就绪：边界也按序排进 backlog，就绪后由 `flushBacklog()` 逐段执行。
      this.pushBacklog({ kind: 'commit' });
      return;
    }
    if (this.awaitingDecode) {
      // 窗口里的音频还没推上去（`heldDuringDecode`），这一发现在发也是空缓冲。
      // 只有窗口里真攒到语音（最后一条是音频）时才记边界，`flushHeld()` 之后
      // 逐段补发；纯静音窗口不追加空边界（那正是 1b 格里「150 ms 静音 → 嗯。」）。
      if (
        this.heldDuringDecode.length > 0
        && this.heldDuringDecode[this.heldDuringDecode.length - 1]?.kind === 'audio'
      ) {
        this.heldDuringDecode.push({ kind: 'commit' });
        this.log('[asr] commit 延后：上一段还在解码');
      } else {
        this.log('[asr] 延后的 commit 落空：窗口里没有语音');
      }
      return;
    }
    if (!this.dirty) {
      this.log('[asr] commit 跳过：这段没有新音频');
      return;
    }
    const sent = this.sendRaw({ type: 'input_audio_buffer.commit' });
    if (!sent) {
      // 没写进去就不能占号，也不能留在 `awaitingDecode`：摘链关掉旧 socket，
      // 未发送音频仍在 backlog 里（如果有），下一发 commit 只能等重建之后。
      const dead = this.ws;
      this.drop(dead);
      try { dead?.close(); } catch { /* 已断 */ }
      return;
    }
    // **真正发出去了**才占号。这是全文件唯一的 +1 点：跳过、排进 backlog、
    // 解码窗口内延后都走不到这里，`hangup()` 也复用本方法，所以不会漏。
    this._commitSeq = nextCommitSeq(this._commitSeq);
    this.decodingCommitSeq = this._commitSeq;
    // 冻结该号：commit 之后重解码回来的 partial 只留档，不再覆写预提交文本。
    this.commitHistory.markCommitted(this._commitSeq);
    this.dirty = false;
    // 这段人声已经交出去了：之后灌进来的尾静音不再算「新的一段」
    this.pendingVoice = false;
    this.awaitingDecode = true;
    this.armDecodeWatchdog();
    this.log('[asr] commit');
  }

  /** 下一次 `.completed` 作废（打断时用；`clear` 这个协议里没有）。 */
  discard(): void {
    this.discardLeft += 1;
    this.log(`[asr] 标记丢弃下一段结果（待丢 ${this.discardLeft}）`);
  }

  /** 手上还有一段没解完吗（见 `SttSession.decoding`）。 */
  decoding(): boolean {
    return this.awaitingDecode;
  }

  /**
   * 已经**真正发出去**的 commit 序号（见 `SttSession.commitSeq`）。
   *
   * 与转写事件里带出来的 `commitSeq` 同源 —— 宿主判「旧段」不该再自己数一份。
   */
  commitSeq(): CommitSeq {
    return this._commitSeq;
  }

  /** 读取指定 `commitSeq` 的 partial 演化、commit 前稳定候选与定稿分歧记录。 */
  commitRecord(commitSeq: CommitSeq): AsrCommitRecord | null {
    return this.commitHistory.get(commitSeq);
  }

  /**
   * 等手上那段解完（见 `SttSession.whenDecoded`）。
   *
   * 没有在解的返回 `null` —— 调用方据此走「不用等」的同步路径。
   */
  whenDecoded(): Promise<void> | null {
    if (!this.awaitingDecode) {
      return null;
    }
    return new Promise<void>((resolve) => { this.decodeWaiters.push(resolve); });
  }

  /** 唤醒所有等解码的调用方（`.completed` / `.failed` / `.error` / 超时都要调，否则会挂着） */
  private resolveDecode(): void {
    for (const wake of this.decodeWaiters.splice(0)) {
      wake();
    }
  }

  private armDecodeWatchdog(): void {
    this.clearDecodeWatchdog();
    const ms = this.opts.decodeTimeoutMs ?? DEFAULT_DECODE_TIMEOUT_MS;
    if (!(ms > 0)) return;
    const timer = setTimeout(() => {
      if (this.decodeTimer !== timer) return;
      this.decodeTimer = null;
      if (this.linkPhase === 'closed' || !this.awaitingDecode) return;
      this.onDecodeTimeout();
    }, ms);
    timer.unref?.();
    this.decodeTimer = timer;
  }

  /**
   * 解码看门狗到点：这一发等不到定稿了。
   *
   * 必须**断开旧连接**而不是在同一条 socket 上继续补推 —— 旧链路上的迟到
   * `.completed` / `.delta` / `close` 会污染下一发 commit 的 `decodingCommitSeq`。
   * `drop()` 递增 `wsGen`、复位会话态并唤醒 `decodeWaiters`，旧回调因代次不符被丢弃。
   *
   * 窗口里暂存的有声帧与 commit 边界按原序移入 backlog（受字节上限约束），
   * 新连接就绪后逐段补发；没有暂存音频时保持 `down`，等下一次 `feed()` 懒重连。
   */
  private onDecodeTimeout(): void {
    const held = this.heldDuringDecode.splice(0);
    this.heldBytes = 0;
    const dead = this.ws;
    this.log('[asr] 解码超时，断开旧连接准备重建');
    this.drop(dead);
    try { dead?.close(); } catch { /* 已断 */ }
    if (!held.some((entry) => entry.kind === 'audio')) {
      this.log('[asr] 解码超时：窗口里没有暂存音频，等待下一次 feed 重连');
      return;
    }
    for (const entry of held) {
      if (entry.kind === 'audio') {
        this.pushBacklog({ kind: 'audio', pcm: entry.pcm, voiced: true });
      } else {
        this.pushBacklog({ kind: 'commit' });
      }
    }
    void this.connect().catch((e: Error) => { this.opts.onError?.(e); });
  }

  private clearDecodeWatchdog(): void {
    const timer = this.decodeTimer;
    if (timer === null) return;
    clearTimeout(timer);
    this.decodeTimer = null;
  }

  /** 武装 `handshaking` 看门狗；`connectTimeoutMs <= 0` 时只清理旧定时器。 */
  private armHandshakeWatchdog(ws: RealtimeSocket, gen: Epoch): void {
    this.clearHandshakeTimer();
    if (!(this.connectTimeoutMs > 0) || this.linkPhase !== 'handshaking') return;
    const timer = setTimeout(() => {
      if (this.handshakeTimer !== timer) return;
      this.handshakeTimer = null;
      if (gen !== this.wsGen || this.ws !== ws || this.linkPhase !== 'handshaking') return;
      this.clearHandshakeTimer();
      this.drop(ws);
      try { ws.close(); } catch { /* 已断 */ }
      this.opts.onError?.(new QwenRealtimeAsrError('ASR 握手超时：未收到 session.updated'));
    }, this.connectTimeoutMs);
    timer.unref?.();
    this.handshakeTimer = timer;
  }

  private clearHandshakeTimer(): void {
    const timer = this.handshakeTimer;
    if (timer === null) return;
    clearTimeout(timer);
    this.handshakeTimer = null;
  }

  /**
   * 这一发等不到正常定稿了（`.failed` / 服务端 `error`）。
   *
   * 只有真的结束了一次 `awaitingDecode` 才吃 `discardLeft`：被挂断丢掉的那一发
   * 若没出 `.completed`，计数留着会把下一句真定稿吞掉。
   * 冲刷放在清计时器之后 —— `flushHeld()` 可能立刻补发下一发并重新 arm。
   */
  private releaseInFlightDecode(reason: string): void {
    const ending = this.awaitingDecode;
    this.awaitingDecode = false;
    this.partialBuffer = '';
    this.clearDecodeWatchdog();
    if (ending && this.discardLeft > 0) {
      this.discardLeft -= 1;
      this.log(`[asr] ${reason}，消耗一次丢弃（剩余 ${this.discardLeft}）`);
    } else if (ending) {
      this.log(`[asr] ${reason}`);
    }
    this.flushHeld();
    this.resolveDecode();
  }

  /**
   * 把未就绪时攒下的音频与 commit 边界按到达顺序补发出去。
   *
   * 第一段的 `commit` 一发出去就进入解码窗口；队列里后面的段会经
   * `sendAudio` / `commit` 自然转入 {@link heldDuringDecode}，绝不提前发到 wire。
   * 套接字中途不再是 `OPEN` 就把剩下的放回队尾，绝不推进死连接后再整表丢掉。
   */
  private flushBacklog(): void {
    if (!this.isReady) return;
    const pending = this.backlog.splice(0);
    this.backlogBytes = 0;
    this.backlogAudioCount = 0;
    // 当前正在回放的这一段在 `pending` 中的起点。`commit` 写失败时要从这里
    // 整段回灌：这一段音频已经推进了死链，少了它重连后只剩半句。
    let segmentStart = 0;
    for (let i = 0; i < pending.length; i += 1) {
      const item = pending[i];
      if (item === undefined) continue;
      if (item.kind === 'audio') {
        this.sendAudio(item.pcm, item.voiced);
        if (this.isReady) continue;
        // `sendAudio` 已把它自己那一段没发出去的帧放回 backlog；这里只补上队列里
        // 排在它后面的条目，保持因果顺序。不推进死连接，也不再整表丢掉。
        for (let j = i + 1; j < pending.length; j += 1) {
          const rest = pending[j];
          if (rest !== undefined) this.pushBacklog(rest);
        }
        return;
      }
      this.commit();
      if (this.isReady) {
        // 这一段已经封好；下一段从边界之后重新起算。
        segmentStart = i + 1;
        continue;
      }
      // `commit()` 写失败已经摘掉旧链：刚 append 进死链的当前段音频、这个失败的
      // `commit` 边界、以及后面还没发的条目，必须按原序整段回灌 backlog。
      // 少了当前段，重连后段首帧就丢了；少了两者任何一边，两段会被并进一次 commit。
      if (this.linkPhase !== 'closed') {
        for (let j = segmentStart; j < pending.length; j += 1) {
          const rest = pending[j];
          if (rest !== undefined) this.pushBacklog(rest);
        }
        this.log('[asr] 回放中链接断开，当前段与后续条目留给重连');
        if (this.linkPhase === 'down' && this.backlogAudioCount > 0) {
          void this.connect().catch((e: Error) => { this.opts.onError?.(e); });
        }
      }
      return;
    }
  }

  /**
   * 「这段说完了」。
   *
   * NLS 这里要发 StopTranscription 并掐连接重建；这边**不能关连接**（一关，
   * 缓冲里的音频就没了），封段即可。网关不判空闲，留着复用。
   */
  hangup(): void {
    this.commit();
  }

  close(): void {
    this.setLink('closed');
    this.wsGen = nextEpoch(this.wsGen);
    const ws = this.ws;
    this.ws = null;
    this.abandonConnectAttempt();
    this.resetSessionState(true);
    try {
      ws?.close();
    } catch {
      // 已断
    }
  }

  /**
   * 往当前 socket 写一条 JSON。返回是否**真的写进去了** —— 调用方（commit /
   * append / session.update）必须据此决定是否推进因果序号或摘链，不能假设成功。
   */
  private sendRaw(payload: unknown): boolean {
    if (this.ws === null || this.ws.readyState !== OPEN) return false;
    try {
      this.ws.send(JSON.stringify(payload));
      return true;
    } catch (e) {
      this.log(`[asr] 发送失败: ${(e as Error).message}`);
      return false;
    }
  }

  private onMessage(raw: unknown): void {
    const text = typeof raw === 'string' ? raw : String(raw);
    if (text === '') return;
    let ev: ServerEvent;
    try {
      ev = JSON.parse(text) as ServerEvent;
    } catch {
      return;
    }

    if (ev.type === 'session.updated' || ev.type === 'transcription_session.updated') {
      // 收到回执即撤掉握手看门狗；即便后面的可用性检查失败，drop 也会再清一次。
      this.clearHandshakeTimer();
      if (this.linkPhase !== 'handshaking' && this.linkPhase !== 'live') return;
      if (this.ws === null || this.ws.readyState !== OPEN) {
        this.log('[asr] session.updated 时连接已不可用，backlog 保留给重连');
        if (this.ws !== null) this.drop(this.ws);
        return;
      }
      this.setLink('live');
      this.log(this.opts.turnDetection === 'vad'
        ? '[asr] 已就绪（服务端 VAD 开，端点归服务端）'
        : '[asr] 已就绪（服务端 VAD 关闭）');
      this.flushBacklog();
      return;
    }
    if (ev.type === 'input_audio_buffer.committed') {
      // 记住这一发解码对应的服务端 item_id：迟到 / 串段的转写事件靠它隔离。
      // 已失效的 item_id 绝不复活；当前已有在途标识时不覆盖，否则会把还在解的
      // 那一发换成别的段（旧 `.completed` 因此被误认成当前段）。
      if (
        this.awaitingDecode
        && typeof ev.item_id === 'string'
        && ev.item_id !== ''
        && !this.staleItemIds.has(ev.item_id)
        && this.decodingItemId === null
      ) {
        this.decodingItemId = ev.item_id;
      }
      return;
    }
    if (ev.type === 'conversation.item.input_audio_transcription.delta') {
      if (this.isStaleOrMismatchedItemId(ev.item_id)) return;
      const piece = ev.delta;
      if (typeof piece === 'string' && piece !== '') {
        this.partialBuffer += piece;
        if (this.opts.corpusText && isCorpusEcho(this.partialBuffer, this.opts.corpusText)) {
          this.log(`[asr] 丢弃热词回声增量（${this.partialBuffer.length} 字）`);
          return;
        }
        const stamp = this.awaitingDecode
          ? this.decodingCommitSeq
          : nextCommitSeq(this._commitSeq);
        this.commitHistory.recordPartial(stamp, this.partialBuffer, this.now(), this.awaitingDecode);
        this.opts.onPartial?.(this.partialBuffer, stamp);
      }
      return;
    }
    if (ev.type === 'conversation.item.input_audio_transcription.text') {
      if (this.isStaleOrMismatchedItemId(ev.item_id)) return;
      // 增量在 stash（`text` 恒为空串），见文件头
      const t = ev.stash ?? ev.text;
      if (typeof t === 'string' && t) {
        if (this.opts.corpusText && isCorpusEcho(t, this.opts.corpusText)) {
          this.log(`[asr] 丢弃热词回声增量（${t.length} 字）`);
          return;
        }
        // 出生证：正在解码 → 属于**正在解的那一发**（可能是旧段）；
        // 空闲 → 用户新开口还没封段，属于**下一发**。
        // 取 `+1` 是安全的：开轮时锁存的水位线 `baseCommitSeq <= _commitSeq`，
        // 而这里严格大于它，所以不会把真插话误判成旧段。
        const stamp = this.awaitingDecode
          ? this.decodingCommitSeq
          : nextCommitSeq(this._commitSeq);
        this.commitHistory.recordPartial(stamp, t, this.now(), this.awaitingDecode);
        this.opts.onPartial?.(t, stamp);
      }
      return;
    }
    if (ev.type === 'conversation.item.input_audio_transcription.completed') {
      if (this.isStaleOrMismatchedItemId(ev.item_id)) {
        this.log('[asr] 丢弃迟到定稿：item_id 已失效或与在途解码不匹配');
        return;
      }
      // **顺序全部是有意的**，三处挨着改会静默出错：
      //
      // 1. 出生证先取走。`flushHeld()` 若补发延后的 commit，会立刻把
      //    `decodingCommitSeq` 改写成**下一段**的号 —— 那之后再取就指错了。
      //    看门狗也要在补发之前清掉，否则会拆掉下一发刚 arm 的那只。
      const completedSeq = this.decodingCommitSeq;
      this.awaitingDecode = false;
      this.decodingItemId = null;
      this.partialBuffer = '';
      this.clearDecodeWatchdog();
      const t = (ev.transcript ?? '').trim();
      const index = this.seq;
      this.seq += 1;
      // 2. 交付定稿时 `awaitingDecode` 已经是 false、序号也还没被下一发改写。
      if (this.discardLeft > 0) {
        this.discardLeft -= 1;
        this.log(`[asr] 丢弃第 ${index} 段（迟到 ${t.length} 字）`);
      } else if (t !== '' && this.opts.corpusText && isCorpusEcho(t, this.opts.corpusText)) {
        this.log(`[asr] 丢弃第 ${index} 段热词回声幻觉（${t.length} 字）`);
      } else if (t !== '') {
        // 归属与定稿都只认这一发 commit 的号：绝不拿全局最新 partial 来配。
        this.commitHistory.recordFinal(completedSeq, t);
        this.opts.onSentence(t, index, completedSeq);
      }
      // 3. 解码结束 —— 窗口期攒下的音频现在推上去，才算下一段的开始。
      //    它可能立刻补发延后的 commit（`_commitSeq + 1`、`awaitingDecode = true`）。
      this.flushHeld();
      // 4. **在定稿之后**才真正唤醒（微任务），顺序不能挪到前面：
      //    等的人要以「新定稿已经进过组装器」为前提决定要不要抢跑。
      this.resolveDecode();
      return;
    }
    if (ev.type === 'conversation.item.input_audio_transcription.failed') {
      // 迟到失败不能误解锁当前在途解码，也不能误报 onError。
      if (this.isStaleOrMismatchedItemId(ev.item_id)) return;
      // 这一发废了：重新武装，否则 `awaitingDecode` 永远挂着，后面再也 commit 不出去。
      // `.failed` 同样要吃掉 `discardLeft` —— 挂断丢掉的那一发常常没有 `.completed`。
      this.markStaleItemId(ev.item_id ?? this.decodingItemId);
      this.decodingItemId = null;
      this.releaseInFlightDecode('转写失败');
      const msg = ev.error?.message ?? text.slice(0, 200);
      this.opts.onError?.(new QwenRealtimeAsrError(`转写失败: ${msg}`));
      return;
    }
    if (ev.type === 'error') {
      const msg = ev.error?.message ?? text.slice(0, 200);
      const error = new QwenRealtimeAsrError(`服务端错误: ${msg}`);
      if (!this.awaitingDecode) {
        this.opts.onError?.(error);
        return;
      }
      this.markStaleItemId(this.decodingItemId);
      this.decodingItemId = null;
      if (this.heldBytes > 0) {
        // 解码期还有没补推的下一段：绝不能在可能随时回旧 `.completed` 的旧 socket
        // 上直接冲刷。摘链关断旧 socket（`wsGen` 隔离旧链路），把暂存段按原序迁入
        // backlog，回调之后再按需重连，让新连接就绪后逐段补发。
        const held = this.heldDuringDecode.splice(0);
        this.heldBytes = 0;
        const dead = this.ws;
        this.drop(dead);
        try { dead?.close(); } catch { /* 已断 */ }
        for (const entry of held) {
          if (entry.kind === 'audio') {
            this.pushBacklog({ kind: 'audio', pcm: entry.pcm, voiced: true });
          } else {
            this.pushBacklog({ kind: 'commit' });
          }
        }
        this.opts.onError?.(error);
        // `onError` 里可能已经 `close()`：吸收态下绝不发起僵尸重连。
        if (this.linkPhase === 'down') {
          void this.connect().catch((e: Error) => { this.opts.onError?.(e); });
        }
        return;
      }
      // 没有暂存音频（空缓冲报错 / `hangup + discard` 报错）：保持同 socket 重新
      // 武装，并消耗一次 `discardLeft`。
      this.releaseInFlightDecode('服务端错误，本段解码作废');
      this.opts.onError?.(error);
    }
  }

  /** 记一个已失效的服务端 `item_id`（有界，超上限淘汰最旧）。 */
  private markStaleItemId(id: string | null | undefined): void {
    if (typeof id !== 'string' || id === '') return;
    // delete + add 把它移到队尾，插入序即「最近失效」顺序。
    this.staleItemIds.delete(id);
    this.staleItemIds.add(id);
    while (this.staleItemIds.size > MAX_STALE_ITEM_IDS) {
      const oldest = this.staleItemIds.values().next().value;
      if (oldest === undefined) break;
      this.staleItemIds.delete(oldest);
    }
  }

  /** 事件带的 `item_id` 是否已失效，或与当前在途解码不匹配。 */
  private isStaleOrMismatchedItemId(id: string | undefined): boolean {
    if (typeof id !== 'string' || id === '') return false;
    if (this.staleItemIds.has(id)) return true;
    return this.decodingItemId !== null && id !== this.decodingItemId;
  }
}

/**
 * 多段热词文本收成一条给 `corpus.text` 的静态串。
 *
 * 先按行丢掉空行和 `#` 开头的注释，再按空白切词、去重，按第一次出现的顺序用单个空格拼上。
 * 拼完超过 `maxChars` 就按字符截到这个上限（不加省略号，多一个字就超了）；
 * 截断点正好落在分隔空格上时去掉末尾空格，不把半个分隔符送出去。
 * 纯函数，不做文件 I/O。
 */
export function mergeCorpusText(parts: readonly string[], maxChars = 800): string {
  const seen = new Set<string>();
  const tokens: string[] = [];
  for (const part of parts) {
    for (const rawLine of part.split(/\r\n|\n|\r/)) {
      const line = rawLine.trim();
      if (line === '' || line.startsWith('#')) continue;
      for (const token of line.split(/\s+/)) {
        if (token === '' || seen.has(token)) continue;
        seen.add(token);
        tokens.push(token);
      }
    }
  }
  const joined = tokens.join(' ');
  if (maxChars <= 0 || joined === '') return '';
  if (joined.length <= maxChars) return joined;
  return joined.slice(0, maxChars).trimEnd();
}

const ECHO_SPLIT = /[\s，。、；：！？,.;:!?]+/u;

/**
 * 判别 `qwen3-asr-flash-realtime` 在弱音/静音封段时把 `corpus.text` 原样吐出来的回声幻觉。
 *
 * 线上实测：传入 50 词热词表后，轻微噪声封段会吐出整串空格分隔的热词原文，若不拦截会直接
 * 喂进前台对话与 dsh 会话记录。正常含 1–2 个热词的口语不会被误杀。
 */
export function isCorpusEcho(text: string, corpusText: string): boolean {
  const corpus = corpusText.trim();
  const sample = text.trim();
  if (corpus === '' || sample === '') return false;

  const corpusTokens = corpus.toLowerCase().split(ECHO_SPLIT).filter(Boolean);
  if (corpusTokens.length < 4) return false;

  const compactCorpus = corpusTokens.join('');
  const sampleTokens = sample.toLowerCase().split(ECHO_SPLIT).filter(Boolean);
  const compactSample = sampleTokens.join('');
  if (compactSample.length >= 12 && compactCorpus.includes(compactSample)) {
    return true;
  }

  if (sampleTokens.length < 4) return false;
  const corpusSet = new Set(corpusTokens);
  let hits = 0;
  for (const token of sampleTokens) {
    if (corpusSet.has(token)) hits += 1;
  }
  return hits >= 4 && hits / sampleTokens.length >= 0.6;
}

/** 把 DashScope realtime 包成 {@link SttProvider}。 */
export function qwenRealtimeStt(
  opts: Omit<QwenRealtimeAsrOptions, 'onSentence' | 'onPartial' | 'onError' | 'log'>,
  log?: (line: string) => void,
): SttProvider {
  return {
    name: `qwen-realtime:${opts.model ?? DEFAULT_MODEL}`,
    supportsManualEndpoint: opts.turnDetection !== 'vad',
    open: (handlers) => {
      const asr = new QwenRealtimeAsr({
        ...opts,
        onSentence: handlers.onSentence,
        onPartial: handlers.onPartial,
        onError: handlers.onError,
        log,
      });
      return {
        feed: (pcm, voiced) => { asr.feed(pcm, voiced); },
        hangup: () => { asr.hangup(); },
        close: () => { asr.close(); },
        commit: () => { asr.commit(); },
        commitSeq: () => asr.commitSeq(),
        discard: () => { asr.discard(); },
        decoding: () => asr.decoding(),
        whenDecoded: () => asr.whenDecoded(),
        commitRecord: (seq) => asr.commitRecord(seq),
      };
    },
  };
}

/**
 * 把 OpenAI Realtime Transcription（GA 或 Beta）包成 {@link SttProvider}。
 *
 * 复用同一套因果序号 / 解码期暂存 / 静音环缓冲状态机，只在 WS 边界自动切换为
 * `openai-ga`（默认）或 `openai-beta` 协议并将 16 kHz 上行重采样为 24 kHz PCM16。
 */
export function openaiRealtimeStt(
  opts: Omit<QwenRealtimeAsrOptions, 'onSentence' | 'onPartial' | 'onError' | 'log'>,
  log?: (line: string) => void,
): SttProvider {
  const dialect = opts.dialect ?? 'openai-ga';
  const model = opts.model ?? realtimeAsrDefaults(dialect).model;
  const turnDetection = opts.turnDetection ?? 'manual';
  return {
    name: `openai-realtime:${model}`,
    supportsManualEndpoint: turnDetection !== 'vad',
    open: (handlers) => {
      const asr = new QwenRealtimeAsr({
        ...opts,
        dialect,
        model,
        turnDetection,
        onSentence: handlers.onSentence,
        onPartial: handlers.onPartial,
        onError: handlers.onError,
        log,
      });
      return {
        feed: (pcm, voiced) => { asr.feed(pcm, voiced); },
        hangup: () => { asr.hangup(); },
        close: () => { asr.close(); },
        commit: () => { asr.commit(); },
        commitSeq: () => asr.commitSeq(),
        discard: () => { asr.discard(); },
        decoding: () => asr.decoding(),
        whenDecoded: () => asr.whenDecoded(),
        commitRecord: (seq) => asr.commitRecord(seq),
      };
    },
  };
}
