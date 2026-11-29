/**
 * 判停器的滚动音频窗口。
 *
 * 只负责「最近一段 PCM」的拼接、按字节封顶、裁掉尾部静音。没有定时器，
 * 也不认识 `seq`：哪一次快照还能不能用来定稿，由 {@link UtteranceAssembler}
 * 拿着 `lastSnapshotBytes` 自己比。
 *
 * 裁尾门限必须比开门门槛低一截。开门门槛（`silenceDb`，默认 −40 dBFS）问的是
 * 「有没有人说话」，而这台设备的语音峰值本身就在 −32…−40；拿它当静音会把
 * 最后几个音节裁掉，同一句的 p 能从 0.89 掉到 0.28。
 *
 * 因此多了第二条路：{@link AudioSnapshotBuffer} 的 `trimByVoiced` 只信能量门标好的
 * 帧级 `voiced`，按**首尾有声帧**裁整句（句中的换气停顿完整保留）。固定 dBFS 门限
 * 在房间底噪高时会失效，而 `voiced` 是门在同一帧上已经做过的判断 —— 不要再猜一遍。
 */
import { pcm16DurationMs, pcm16TrimTrailingSilence } from '../pcm.ts';

/** 窗口里的一项：PCM 与能量门给这一帧的 `voiced` 标记。 */
interface WindowChunk {
  readonly pcm: Buffer;
  readonly voiced: boolean;
}

export interface AudioSnapshotOptions {
  /** 滚动窗口上限（字节）。超了丢掉最老的块，但至少留一块。 */
  readonly recentMaxBytes: number;
  /**
   * 时长换算用的采样率。生产上行是 16 kHz。
   *
   * `pcm16TrimTrailingSilence` 自身按 16 kHz 步进；这里的采样率只服务
   * {@link AudioSnapshotBuffer.durationMs}，两条路都传 16 kHz。
   */
  readonly sampleRate: number;
  /** 开门门槛（dBFS）。不设 = 快照原样返回，不裁尾。 */
  readonly silenceDb?: number;
  /** 裁尾门限比开门门槛再低多少 dB。缺省 20。 */
  readonly silenceFloorOffsetDb?: number;
  /** 最后一个有声窗口之后再留多少毫秒。缺省 0。 */
  readonly trailingTrimMs?: number;
  /** 为真时按能量门 `frame.voiced` 首尾边界裁剪整句音频，不依赖固定 dBFS 裁尾门限。 */
  readonly trimByVoiced?: boolean;
  /** `trimByVoiced` 模式下，首个有声帧之前最多保留多少毫秒预卷。缺省 160。 */
  readonly leadingPrerollMs?: number;
}

export class AudioSnapshotBuffer {
  private readonly recentMaxBytes: number;
  private readonly sampleRate: number;
  private readonly silenceDb: number | undefined;
  private readonly silenceFloorOffsetDb: number;
  private readonly trailingTrimMs: number;
  private readonly trimByVoiced: boolean;
  private readonly leadingPrerollMs: number;
  private readonly recentChunks: WindowChunk[] = [];
  private recentBytes = 0;

  constructor(options: AudioSnapshotOptions) {
    this.recentMaxBytes = options.recentMaxBytes;
    this.sampleRate = options.sampleRate;
    this.silenceDb = options.silenceDb;
    this.silenceFloorOffsetDb = options.silenceFloorOffsetDb ?? 20;
    this.trailingTrimMs = options.trailingTrimMs ?? 0;
    this.trimByVoiced = options.trimByVoiced === true;
    this.leadingPrerollMs = options.leadingPrerollMs ?? 160;
  }

  /** 追加一块上行 PCM。拷贝一份，调用方随后复用原来的 Buffer 也不影响窗口。 */
  push(chunk: Buffer): void {
    this.append({ pcm: Buffer.from(chunk), voiced: false });
  }

  /** 追加一帧带能量门 `voiced` 标记的上行 PCM。 */
  pushFrame(chunk: Buffer, voiced: boolean): void {
    this.append({ pcm: Buffer.from(chunk), voiced });
  }

  /**
   * 新一轮开口：把窗口重置成这一句的预卷。
   *
   * 判停看的是「这一句」，不是连着上一轮回答的 8 秒滚动。短句若带着上一轮，
   * p 会从 0.95 掉到 0.26，等于什么都没判。
   */
  reset(chunks: readonly Buffer[] = []): void {
    this.replace(chunks.map((chunk) => ({ pcm: Buffer.from(chunk), voiced: false })));
  }

  /** 用带 `voiced` 标记的预卷帧重置窗口。 */
  resetFrames(frames: readonly { readonly pcm: Buffer; readonly voiced: boolean }[] = []): void {
    this.replace(frames.map((frame) => ({ pcm: Buffer.from(frame.pcm), voiced: frame.voiced })));
  }

  /**
   * 送给判停器的快照：拼接，再裁掉尾巴上多余的静音。
   *
   * 预跑和定稿现算都必须走这里，否则同一句话会因为入口不同拿到两个 p。
   * 尾巴留静音会把语音从窗口末尾推开：同一句留 0 ms 时 p≈0.95，留 800 ms 时 ≈0.04。
   *
   * `trimByVoiced` 打开时走另一条路（见 {@link snapshotByVoiced}）：只按首尾有声帧裁，
   * **绝不**再按固定 dBFS 裁尾。默认关闭时逐字节保持原逻辑 —— `TurnJudge` 的
   * 800 ms 预卷与旧门限行为一个字都不能变。
   */
  snapshot(): Buffer {
    if (this.trimByVoiced) {
      return this.snapshotByVoiced();
    }
    const pcm = Buffer.concat(this.recentChunks.map((chunk) => chunk.pcm));
    const floor = this.silenceDb === undefined
      ? undefined
      : this.silenceDb - this.silenceFloorOffsetDb;
    return pcm16TrimTrailingSilence(pcm, floor, this.trailingTrimMs);
  }

  /**
   * 首尾有声边界裁剪。
   *
   * - 首个 `voiced` 帧之前最多留 `leadingPrerollMs`；
   * - `[首个 .. 末个]` 有声帧之间**全部保留**（句中换气停顿不裁）；
   * - 末个 `voiced` 帧之后最多留 `trailingTrimMs`。
   *
   * 一个有声帧都没有（纯静音，或有声帧已被窗口容量淘汰）时安全回退到现存缓冲：
   * 不抛错、不产负偏移，也不把整句裁成空串。
   */
  private snapshotByVoiced(): Buffer {
    const chunks = this.recentChunks;
    let firstVoiced = -1;
    let lastVoiced = -1;
    for (let i = 0; i < chunks.length; i += 1) {
      if (chunks[i]?.voiced === true) {
        if (firstVoiced < 0) firstVoiced = i;
        lastVoiced = i;
      }
    }
    if (firstVoiced < 0 || lastVoiced < 0) {
      return Buffer.concat(chunks.map((chunk) => chunk.pcm));
    }

    const leadingBudget = bytesForMs(this.leadingPrerollMs, this.sampleRate);
    const trailingBudget = bytesForMs(this.trailingTrimMs, this.sampleRate);

    const leading: Buffer[] = [];
    let remaining = leadingBudget;
    for (let i = firstVoiced - 1; i >= 0 && remaining > 0; i -= 1) {
      const pcm = chunks[i]?.pcm;
      if (pcm === undefined || pcm.length === 0) continue;
      const take = evenBytes(Math.min(pcm.length, remaining));
      if (take <= 0) break;
      // 边界帧超额时只取它的**末尾**：靠近首音的预卷才有用。
      leading.push(pcm.subarray(pcm.length - take));
      remaining -= take;
    }
    leading.reverse();

    const trailing: Buffer[] = [];
    remaining = trailingBudget;
    for (let i = lastVoiced + 1; i < chunks.length && remaining > 0; i += 1) {
      const pcm = chunks[i]?.pcm;
      if (pcm === undefined || pcm.length === 0) continue;
      const take = evenBytes(Math.min(pcm.length, remaining));
      if (take <= 0) break;
      // 边界帧超额时只取它的**开头**：首音之后的余量。
      trailing.push(pcm.subarray(0, take));
      remaining -= take;
    }

    const middle: Buffer[] = [];
    for (let i = firstVoiced; i <= lastVoiced; i += 1) {
      const pcm = chunks[i]?.pcm;
      if (pcm !== undefined) middle.push(pcm);
    }
    return Buffer.concat([...leading, ...middle, ...trailing]);
  }

  clear(): void {
    this.recentChunks.length = 0;
    this.recentBytes = 0;
  }

  /** 窗口里还留着多少字节（裁尾之前）。 */
  get byteLength(): number {
    return this.recentBytes;
  }

  get durationMs(): number {
    return pcm16DurationMs(this.recentBytes, this.sampleRate);
  }

  private append(chunk: WindowChunk): void {
    this.recentChunks.push(chunk);
    this.recentBytes += chunk.pcm.length;
    this.trim();
  }

  private replace(chunks: readonly WindowChunk[]): void {
    this.recentChunks.length = 0;
    for (const chunk of chunks) {
      this.recentChunks.push(chunk);
    }
    this.recentBytes = this.recentChunks.reduce((total, chunk) => total + chunk.pcm.length, 0);
    this.trim();
  }

  private trim(): void {
    while (this.recentBytes > this.recentMaxBytes && this.recentChunks.length > 1) {
      const dropped = this.recentChunks.shift();
      this.recentBytes -= dropped?.pcm.length ?? 0;
    }
  }
}

/** 毫秒 → PCM16 单声道字节数（偶数采样对齐）。 */
function bytesForMs(ms: number, sampleRate: number): number {
  if (!Number.isFinite(ms) || ms <= 0) return 0;
  return evenBytes(Math.round((ms / 1000) * sampleRate * 2));
}

/** 截到偶数个字节（一个采样 = 2 B），不把半个采样切出去。 */
function evenBytes(bytes: number): number {
  return bytes - (bytes % 2);
}