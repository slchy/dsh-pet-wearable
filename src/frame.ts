/**
 * 手机 ↔ 云端的分帧协议：`[type:u8][length:u32 LE][payload]`。
 *
 * 本模块**只做编解码**，不认识任何业务语义；I/O 由调用方负责
 * （{@link FrameWriter} 只依赖 `Writable`，不依赖 `net.Socket`）。
 */
import type { Writable } from 'node:stream';

/** 帧头长度：1 字节类型 + 4 字节长度 */
export const FRAME_HEADER_BYTES = 5;

/**
 * 单帧上限。超过就判定为长度字段错位，丢弃整个接收缓冲 ——
 * 否则会一直等一个永远不会凑齐的长度。
 */
export const FRAME_MAX_BYTES = 32 << 20;

/**
 * **鉴权前**允许的帧长上限。
 *
 * 未通过 `Hello` 的连接只该发 `Hello`（几百字节）。给 64 KB 余量已经足够宽松，
 * 但比 32 MB 少三个数量级 —— 未鉴权的对端没法先声明一个 32 MB 的帧再把服务端
 * 的内存慢慢灌满。
 *
 * 鉴权通过后由 {@link FrameDecoder.setMaxBytes} 放宽回 {@link FRAME_MAX_BYTES}。
 */
export const UNAUTH_FRAME_MAX_BYTES = 64 * 1024;

/** 上行帧类型（手机 → 云端） */
export const UpstreamFrameType = {
  /** mSBC 原始字节，未解码 */
  Audio: 1,
  /** JPEG */
  Image: 2,
  /** 唤醒上下文：`transactionId\nrequestId` */
  Wake: 3,
  /**
   * 心跳。payload 忽略，服务端回 {@link DownstreamFrameType.Pong}。
   *
   * 可选：服务端不要求心跳也能工作，只是 NAT 会在几分钟后把静默连接掐掉。
   */
  Ping: 4,
  /**
   * 状态事件。payload 是 UTF-8 JSON：`{"ev":"hq_armed","fresh":"false"}`。
   *
   * 高清照流程靠它说话 —— 没有这条通道时，手机早已放弃，云端还得自己干等到
   * 超时才有人知道「用户没按快门」。
   *
   * - `hq_armed`：P2P 与相册都通了，`fresh` 表示相机里是否**已经有**新图
   * - `hq_image`：紧接一个 {@link Image} 帧，说明它是高清原图（不是 SPP 低清）
   * - `hq_failed`：`reason` 见 `photo-inbox.ts` 的 `PhotoFailReason`
   */
  Status: 5,
  /**
   * 首帧身份。payload 是 UTF-8 JSON：
   * `{"proto":1,"deviceId":"...","token":"..."}`
   *
   * v2 设备再带 `"proto":2` 与 `"capabilities":{...}`（见 `src/devices/primitives.ts`
   * 的 `parseCapabilities`），服务端认了会回 {@link DownstreamFrameType.Welcome}。
   *
   * **只有服务端配了 `authenticate` 时才必须**；没配时 v1 手机可以不发。
   * 这样"只想跑起来看看"的人不用先造一套凭据。
   */
  Hello: 6,
  /** v2：一条原语事件，UTF-8 JSON `DeviceEvent`（`{"kind":"presence","wearing":true}`） */
  Event: 7,
  /**
   * v2：拍照请求的回图，`[idLen:u8][id:UTF-8][JPEG]`。
   *
   * 用户自己拍的图（不属于任何请求）仍走 {@link Image}。
   */
  CaptureImage: 8,
} as const;

/** 下行帧类型（云端 → 手机） */
export const DownstreamFrameType = {
  /** PCM16 24 kHz */
  Audio: 1,
  /** UTF-8 控制串：`take_photo` / `take_photo_hq` / `stop_capture` / `hq_cancel` / `stop` */
  Control: 2,
  /** v2：一个原语操作，UTF-8 JSON `DeviceCall`（`{"op":"audio.stop"}`） */
  Call: 3,
  /**
   * v2：接受 v2 的回执，UTF-8 JSON `{"proto":2}`。
   *
   * 老服务端不会发它 —— 设备据此退回 v1，这就是向下兼容的握手。
   */
  Welcome: 4,
  /** 心跳应答，payload 为空 */
  Pong: 5,
} as const;

export interface DecodedFrame {
  readonly type: number;
  readonly payload: Buffer;
}

const EMPTY_BUFFER = Buffer.alloc(0);

/**
 * 增量解帧。
 *
 * `push` 可以喂任意切分的字节流（TCP 会任意切），返回本次凑齐的完整帧；
 * 未凑齐的留在内部缓冲里。**半包必须处理** —— 假设一次 `read` 拿到完整帧
 * 是这类协议最常见的错。
 *
 * 内部按到达的 chunk 分段保留，只在整帧凑齐时合并**一次**。早期实现每来一块
 * 都 `Buffer.concat`，分片灌一个 32 MB 帧会退化成 O(n²) 拷贝；消费完后又留下
 * 一个空 `subarray`，继续保活整块底层 `ArrayBuffer`。
 */
export class FrameDecoder {
  private readonly onProtocolError: (message: string) => void;
  /**
   * 已到达但还未消费的 chunk。`head` 之前的槽位是已经消费掉的前缀，
   * 只放一个零长度 Buffer 占位，避免继续引用大块内存。
   */
  private chunks: Buffer[] = [];
  private head = 0;
  private bufferedBytes = 0;
  /**
   * 当前允许的最大帧长。
   *
   * 刻意做成**可变**：未鉴权的连接只配拿 `Hello`，上限收紧到
   * {@link UNAUTH_FRAME_MAX_BYTES}；鉴权通过后由 {@link setMaxBytes} 放宽。
   */
  private maxBytes: number;

  constructor(onProtocolError: (message: string) => void, maxBytes: number = FRAME_MAX_BYTES) {
    this.onProtocolError = onProtocolError;
    this.maxBytes = maxBytes;
  }

  /**
   * 调整帧长上限（鉴权通过后调用）。
   *
   * 只放宽不放宽到超过 {@link FRAME_MAX_BYTES}；同时把已经攒着但已超限的缓冲丢掉 ——
   * 那些字节属于未鉴权阶段的越权尝试，没有保留的意义。
   */
  setMaxBytes(maxBytes: number): void {
    const previous = this.maxBytes;
    this.maxBytes = Math.min(Math.max(1, maxBytes), FRAME_MAX_BYTES);
    // 放宽（鉴权通过）时不能因为“已缓存字节数 > 单帧上限”就误丢后面的合法大帧：
    // 缓存里可能还包含 5 字节帧头或同一 chunk 的后续数据。只有收紧限额才清缓冲。
    if (this.maxBytes < previous && this.bufferedBytes > this.maxBytes) {
      this.onProtocolError(`未鉴权期间攒了 ${this.bufferedBytes} B，超过上限，丢弃`);
      this.reset();
    }
  }

  push(chunk: Buffer): DecodedFrame[] {
    const frames: DecodedFrame[] = [];
    this.feed(chunk, (frame) => { frames.push(frame); });
    return frames;
  }

  /** 逐帧回调式解码：每解出一帧立刻交给调用方（允许 Hello 当场放宽后续大帧上限）。 */
  feed(chunk: Buffer, onFrame: (frame: DecodedFrame) => void): void {
    if (chunk.length > 0) {
      this.chunks.push(chunk);
      this.bufferedBytes += chunk.length;
    }

    while (this.bufferedBytes >= FRAME_HEADER_BYTES) {
      const header = this.readHeader();
      const type = header[0] ?? 0;
      const length = header.readUInt32LE(1);
      if (length > this.maxBytes) {
        this.onProtocolError(`帧长异常 ${length}（上限 ${this.maxBytes}），丢弃整个缓冲`);
        this.reset();
        break;
      }
      const total = FRAME_HEADER_BYTES + length;
      if (this.bufferedBytes < total) {
        break;
      }

      const bytes = this.take(total);
      const payload = length === 0 ? EMPTY_BUFFER : bytes.subarray(FRAME_HEADER_BYTES);
      // 同步回调：`Hello` 的处理函数可以在这里 `setMaxBytes`，紧随其后的大帧
      // 必须按新上限继续解，而不是先按旧上限把整个 chunk 判成越权。
      onFrame({ type, payload });
    }

    // 回调里可能 `setMaxBytes` 丢掉剩余缓冲；此刻已空就直接放掉整个队列。
    if (this.bufferedBytes === 0) {
      this.reset();
    }
  }

  /** 从分段队列里读 5 字节帧头；最多只拷 5 字节。 */
  private readHeader(): Buffer {
    const header = Buffer.allocUnsafe(FRAME_HEADER_BYTES);
    let filled = 0;
    for (let index = this.head; index < this.chunks.length && filled < FRAME_HEADER_BYTES; index += 1) {
      const chunk = this.chunks[index];
      if (chunk === undefined) {
        continue;
      }
      const copyBytes = Math.min(chunk.length, FRAME_HEADER_BYTES - filled);
      chunk.copy(header, filled, 0, copyBytes);
      filled += copyBytes;
    }
    return header;
  }

  /** 取出一整帧：只有跨 chunk 时才分配并合并一次。 */
  private take(total: number): Buffer {
    const first = this.chunks[this.head];
    let bytes: Buffer;
    if (first !== undefined && first.length >= total) {
      bytes = first.subarray(0, total);
    } else {
      bytes = Buffer.allocUnsafe(total);
      let copied = 0;
      for (let index = this.head; index < this.chunks.length && copied < total; index += 1) {
        const chunk = this.chunks[index];
        if (chunk === undefined) {
          continue;
        }
        const copyBytes = Math.min(chunk.length, total - copied);
        chunk.copy(bytes, copied, 0, copyBytes);
        copied += copyBytes;
      }
    }

    this.consume(total);
    return bytes;
  }

  /** 只推进队列指针，不 `shift()`：大量小分片时避免数组整体搬移。 */
  private consume(count: number): void {
    let remaining = count;
    while (remaining > 0) {
      const chunk = this.chunks[this.head];
      if (chunk === undefined) {
        break;
      }
      if (chunk.length <= remaining) {
        remaining -= chunk.length;
        this.chunks[this.head] = EMPTY_BUFFER;
        this.head += 1;
      } else {
        this.chunks[this.head] = chunk.subarray(remaining);
        remaining = 0;
      }
    }

    this.bufferedBytes -= count;
    if (this.bufferedBytes === 0) {
      this.reset();
      return;
    }
    this.compact();
  }

  /** 已消费前缀过多时再一次性裁掉，避免每个 chunk 都发生整体搬移。 */
  private compact(): void {
    if (this.head >= 64 && this.head * 2 >= this.chunks.length) {
      this.chunks = this.chunks.slice(this.head);
      this.head = 0;
    }
  }

  /**
   * 读空后换一个新的空队列（而不是保留空 `subarray`），
   * 否则那个空尾巴仍会保活整块 TCP chunk 的底层 ArrayBuffer。
   */
  private reset(): void {
    this.chunks = [];
    this.head = 0;
    this.bufferedBytes = 0;
  }
}

/** 下行帧写出。头与载荷分两次写，避免大 JPEG 多拷一份。 */
export class FrameWriter {
  private readonly sink: Writable;

  constructor(sink: Writable) {
    this.sink = sink;
  }

  write(type: number, payload: Buffer): void {
    if (this.sink.destroyed) {
      return;
    }
    const header = Buffer.allocUnsafe(FRAME_HEADER_BYTES);
    header[0] = type;
    header.writeUInt32LE(payload.length, 1);
    this.sink.write(header);
    this.sink.write(payload);
  }

  writeText(type: number, text: string): void {
    this.write(type, Buffer.from(text, 'utf8'));
  }
}
