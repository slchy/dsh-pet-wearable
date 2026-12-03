/**
 * 连接层：accept、帧编解码、首帧鉴权、心跳/空闲看门狗。
 *
 * **这一层不认识任何业务。** 它只做两件事：
 * - 把字节变成 `onFrame(type, payload)` 事件
 * - 把 `sendAudio / sendControl / close` 变成字节
 *
 * 音频、判停、对话、拍照全在它之上（见 `voice-session.ts`）。抽出来的意义：
 * 以前这些和 socket 回调混在一个 600 行的类里，改心跳要动对话代码。
 */
import { createServer, type Server, type Socket } from 'node:net';
import { createServer as createTlsServer } from 'node:tls';

import { checkBindSafety } from './bind-policy.ts';
import {
  DownstreamFrameType,
  FRAME_HEADER_BYTES,
  FRAME_MAX_BYTES,
  FrameDecoder,
  UNAUTH_FRAME_MAX_BYTES,
  UpstreamFrameType,
} from './frame.ts';

/** `Hello` 帧的内容。字段都可选，方便别人只报自己想报的。 */
export interface HelloInfo {
  readonly proto?: number;
  readonly deviceId?: string;
  readonly token?: string;
  /** v2 自报的能力，**原样**交给设备层解析（这一层不认识它） */
  readonly capabilities?: unknown;
  /**
   * 这是**自动重连**，不是用户主动开的通道。
   *
   * 手机端的 supervisor 在网络抖动、云端重启、心跳超时（30 s 收不到字节）时会自己
   * 重连。这种重连不该被当成"用户想说话"—— 否则每次抖一下都会把眼镜的语音会话
   * 重新拉起来（亮灯、耗电、可能还有提示音）。
   *
   * 缺省当作 `false`：老 App 不带这个字段，保持"连接就绪就开麦"的老行为，
   * 免得它变成"点开了却没声音"。
   */
  readonly resumed?: boolean;
}

/** 解析 `Hello`；坏 JSON 返回 null（由调用方决定拒绝还是忽略）。 */
export function parseHello(payload: Buffer): HelloInfo | null {
  try {
    const parsed: unknown = JSON.parse(payload.toString('utf8'));
    if (parsed === null || typeof parsed !== 'object') {
      return null;
    }
    const o = parsed as Record<string, unknown>;
    return {
      proto: typeof o.proto === 'number' ? o.proto : undefined,
      deviceId: typeof o.deviceId === 'string' ? o.deviceId : undefined,
      token: typeof o.token === 'string' ? o.token : undefined,
      capabilities: o.capabilities,
      // 只认真正的布尔 true：字符串 "true" / 数字 1 都不算，见 `hello-resumed.test.ts`
      resumed: o.resumed === true ? true : undefined,
    };
  } catch {
    return null;
  }
}

/**
 * 远端可控的 `deviceId` 进日志前必须清洗：CR/LF 能把一行日志拆成两条，
 * 其余控制字符可注入终端转义序列。截到 64 字符，避免超长 ID 淹没日志。
 */
export function sanitizeLogId(deviceId: string | undefined): string {
  return (deviceId ?? '?').slice(0, 64).replace(/[\u0000-\u001f\u007f]/g, '?');
}

/** 业务层实现的回调。 */
export interface ConnectionHandlers {
  /**
   * 收到（并通过鉴权的）`Hello`，每条连接至多一次。
   *
   * 没配鉴权时 `Hello` 不是必需的，但发了照样交上来 —— v2 的能力自报在里面。
   */
  onHello?(hello: HelloInfo): void;
  onFrame(type: number, payload: Buffer): void;
  onClose(reason: string): void;
}

/** 业务层往设备发东西只需要这两个动作；`Connection` 天然满足它。 */
/** 单连接下行音频待写积压默认上限（512 KiB）。 */
export const DEFAULT_MAX_AUDIO_BACKLOG_BYTES = 512 * 1024;

export interface DownlinkSink {
  sendAudio(pcm: Buffer): void;
  sendControl(text: string): void;
  clearAudioQueue?(): void;
}

export interface ConnectionClockOptions {
  readonly now?: () => number;
  readonly idleCheckIntervalMs?: number;
}

/** 一条已建立的连接。业务层只碰这个接口，不碰 socket。 */
export class Connection {
  readonly remote: string;

  private authDeviceId?: string;
  private readonly socket: Socket;
  private readonly decoder: FrameDecoder;
  private readonly log: (line: string) => void;
  private readonly authenticate?: (hello: HelloInfo) => boolean;
  private readonly idleTimeoutMs: number;
  private readonly authTimeoutMs?: number;
  private readonly onAuthenticated?: () => boolean | void;
  private readonly maxAudioBacklogBytes: number;
  private readonly audioQueue: Buffer[] = [];
  private audioQueueBytes = 0;
  private audioDraining = false;
  private _droppedAudioFrames = 0;
  private droppedAudioWarned = false;
  private drainPollTimer: NodeJS.Timeout | null = null;
  private readonly onSocketDrain = (): void => { this.flushAudioQueue(); };

  private handlers: ConnectionHandlers | null = null;
  private readonly onClosed?: () => void;
  private authed: boolean;
  /** 已经处理过一次 `Hello`（重复的忽略） */
  private helloSeen = false;
  private readonly now: () => number;
  private lastRxAt: number;
  private idleTimer: NodeJS.Timeout | null = null;
  /** 绝对鉴权截止时间；只从连接建立起算，不被任何上行字节刷新。 */
  private authTimer: NodeJS.Timeout | null = null;
  /** 绝对鉴权截止单调时钟时刻（毫秒）；事件循环延迟或同步鉴权跨过它时也必须拒绝 Hello。 */
  private readonly authDeadlineAt: number | null;
  /** `end()` 已调用但 'close' 还没来 —— 这期间必须停止收发。 */
  private closing = false;
  private closed = false;
  /**
   * `end()` 半关之后的强拆。必须记在连接上：`finish()` 到来时清掉，
   * 连调两次 `end()` 也不能再挂第二只。
   */
  private forceCloseTimer: NodeJS.Timeout | null = null;

  constructor(
    socket: Socket,
    log: (line: string) => void,
    authenticate: ((hello: HelloInfo) => boolean) | undefined,
    idleTimeoutMs: number,
    onClosed?: () => void,
    authTimeoutMs?: number,
    onAuthenticated?: () => boolean | void,
    maxAudioBacklogBytes?: number,
    authDeadlineAt?: number,
    clock?: ConnectionClockOptions,
  ) {
    this.socket = socket;
    this.log = log;
    this.now = clock?.now ?? (() => performance.now());
    this.authenticate = authenticate;
    this.idleTimeoutMs = idleTimeoutMs;
    const normalizedAuthTimeoutMs = authenticate === undefined || authTimeoutMs === undefined
      ? undefined
      : (Number.isFinite(authTimeoutMs) && authTimeoutMs >= 0 ? authTimeoutMs : 10_000);
    this.authTimeoutMs = normalizedAuthTimeoutMs;
    this.lastRxAt = this.now();
    const validAuthDeadlineAt = authDeadlineAt !== undefined && Number.isFinite(authDeadlineAt)
      ? authDeadlineAt
      : undefined;
    this.authDeadlineAt = this.authTimeoutMs === undefined
      ? null
      : (validAuthDeadlineAt ?? (this.now() + this.authTimeoutMs));
    this.onAuthenticated = onAuthenticated;
    this.maxAudioBacklogBytes =
      maxAudioBacklogBytes !== undefined && Number.isFinite(maxAudioBacklogBytes)
        ? Math.max(1, Math.floor(maxAudioBacklogBytes))
        : DEFAULT_MAX_AUDIO_BACKLOG_BYTES;
    this.onClosed = onClosed;
    this.remote = `${socket.remoteAddress}:${socket.remotePort}`;
    this.decoder = new FrameDecoder(
      (message) => {
        log(`  ✗ ${message}`);
        // 帧长异常之后字节流已经失去边界 —— 缓冲被整块丢掉，后面的字节无法重新对齐，
        // 接着读下去只会把半截载荷当帧头。所以直接断开，不留一条"永远凑不齐帧"的
        // 连接：未鉴权的对端可以声明一个超限帧然后无限拖着，靠每几秒一个字节保活。
        this.closeWith('frame_too_large');
      },
      // 需要鉴权时先收着：未鉴权的对端没资格声明大帧
      authenticate === undefined ? FRAME_MAX_BYTES : UNAUTH_FRAME_MAX_BYTES,
    );
    this.authed = authenticate === undefined;
    this.authDeviceId = undefined;

    socket.setNoDelay(true); // 小帧 + 实时语音：别让 Nagle 攒包
    socket.on('data', (chunk: Buffer) => { this.onData(chunk); });
    socket.on('error', (error: Error) => { log(`socket 错误: ${error.message}`); });
    socket.on('close', () => { this.finish('socket closed'); });

    const rawIdleCheckIntervalMs = clock?.idleCheckIntervalMs;
    const idleCheckIntervalMs = rawIdleCheckIntervalMs !== undefined
      && Number.isFinite(rawIdleCheckIntervalMs)
      && rawIdleCheckIntervalMs > 0
      ? Math.max(1, Math.floor(rawIdleCheckIntervalMs))
      : 5_000;
    this.idleTimer = setInterval(() => { this.checkIdle(); }, idleCheckIntervalMs);
    if (this.authTimeoutMs !== undefined) {
      const remainingAuthMs = this.authDeadlineAt === null
        ? this.authTimeoutMs
        : Math.max(0, Math.min(this.authTimeoutMs, Math.ceil(this.authDeadlineAt - this.now())));
      const timer = setTimeout(() => { this.onAuthTimeout(); }, remainingAuthMs);
      this.authTimer = timer;
      // 鉴权计时只是安全兜底，不该单独把进程挂住。
      timer.unref();
    }
  }

  /**
   * 注册业务回调，**同一 tick 内注册**。
   *
   * 帧在注册之前到达会被丢弃 —— 连接刚建立时不会有帧，所以实践上安全；
   * 真要更严谨可以在未注册时缓冲，但那是没人会用到的复杂度。
   */
  bind(handlers: ConnectionHandlers): void {
    this.handlers = handlers;
  }

  /** 鉴权得到的设备 ID（没配鉴权时为 undefined）。 */
  get deviceId(): string | undefined {
    return this.authDeviceId;
  }

  get isAuthed(): boolean {
    return this.authed;
  }

  get isClosed(): boolean {
    return this.closed;
  }

  get droppedAudioFrames(): number {
    return this._droppedAudioFrames;
  }

  get queuedAudioBytes(): number {
    return this.audioQueueBytes;
  }

  clearAudioQueue(): void {
    this.audioQueue.length = 0;
    this.audioQueueBytes = 0;
  }

  /** 下行音频（PCM16）。 */
  sendAudio(pcm: Buffer): void {
    if (pcm.length === 0 || this.closed || this.closing || this.socket.destroyed) {
      return;
    }
    if (
      !this.audioDraining
      && this.audioQueue.length === 0
      && this.socket.writableLength < this.maxAudioBacklogBytes
    ) {
      const ok = this.writeFrameAtomic(DownstreamFrameType.Audio, pcm);
      if (!ok) {
        this.armDrain();
      }
      return;
    }
    if (this.socket.writableLength + this.audioQueueBytes + pcm.length > this.maxAudioBacklogBytes) {
      this._droppedAudioFrames += 1;
      if (!this.droppedAudioWarned || this._droppedAudioFrames % 100 === 0) {
        this.droppedAudioWarned = true;
        this.log(`  下行    音频积压超限（已丢弃 ${this._droppedAudioFrames} 帧）`);
      }
      return;
    }
    this.audioQueue.push(pcm);
    this.audioQueueBytes += pcm.length;
    this.armDrain();
  }

  /** 下行控制串：只剩鉴权失败（`auth_*`，握手期）与调试口的 `POST /control`。业务原语走 `sendCall`。 */
  sendControl(text: string): void {
    if (this.closed || this.closing) {
      return;
    }
    if (text === 'stop' || text === 'end_session') {
      this.clearAudioQueue();
    }
    this.writeFrameAtomic(DownstreamFrameType.Control, Buffer.from(text, 'utf8'));
  }

  /** v2：下行一个原语操作（UTF-8 JSON）。只该在发过 `Welcome` 之后用。 */
  sendCall(json: string): void {
    if (this.closed || this.closing) {
      return;
    }
    try {
      const parsed = JSON.parse(json) as { readonly op?: unknown } | null;
      // `session.end` 之后不该再播出旧帧：和 `audio.stop` 一样先清队列，
      // 收尾这一帧才能「原子」地落在 socket 上。
      if (parsed?.op === 'audio.stop' || parsed?.op === 'session.end') {
        this.clearAudioQueue();
      }
    } catch {
      // 非 JSON 的调用帧照常下发，是否合法由设备侧判断。
    }
    this.writeFrameAtomic(DownstreamFrameType.Call, Buffer.from(json, 'utf8'));
  }

  /** v2：接受 v2 的回执。 */
  sendWelcome(json: string): void {
    if (!this.closed && !this.closing) {
      this.writeFrameAtomic(DownstreamFrameType.Welcome, Buffer.from(json, 'utf8'));
    }
  }

  /** 回一条控制串再关（鉴权失败等）。 */
  closeWith(reason: string, forceCloseMs?: number): void {
    this.sendControl(reason);
    this.end(forceCloseMs);
  }

  end(forceCloseMs = 5_000): void {
    this.clearAudioQueue();
    this.clearDrainWait();
    // 半关之后再 end 一次只会再挂一只强拆，对端真正关掉时谁也清不掉。
    if (this.closing || this.closed) {
      return;
    }
    this.closing = true;
    // 已经决定关闭，不必再等鉴权截止时间。
    this.clearAuthTimer();
    // 立刻停掉空闲看门狗：半关之后 `finish()` 要等对端真的关，
    // 那段时间里定时器还会继续判「无数据」，日志和 `socket.end()` 都会重复。
    if (this.idleTimer) {
      clearInterval(this.idleTimer);
      this.idleTimer = null;
    }
    if (this.socket.destroyed) {
      return;
    }
    // 先挂上强拆再 half-close。对端若在 `socket.end()` 里同步关掉，
    // `finish()` 看得到这只定时器并清掉，不会等超时再 destroy 一次。
    // `end()` 只是半关，真正的 `close` 要等对端也发 FIN。看门狗已经停了，
    // 所以碰到不配合的对端（尤其被我们主动踢掉的）这条连接会一直挂着占 fd。
    this.forceCloseTimer = setTimeout(() => {
      this.forceCloseTimer = null;
      this.destroy();
    }, forceCloseMs);
    this.forceCloseTimer.unref();
    this.socket.end();
  }

  destroy(): void {
    if (!this.socket.destroyed) {
      this.socket.destroy();
    }
  }

  // ------------------------------------------------------------------ 内部

  private onData(chunk: Buffer): void {
    this.lastRxAt = this.now();
    // 必须逐帧同步处理：`Hello` 的鉴权回调会在解同一个 chunk 的途中放宽帧长上限，
    // 后续大帧要按新上限继续解，不能先攒成数组再统一回调。
    this.decoder.feed(chunk, (f) => this.handle(f.type, f.payload));
  }

  private handle(type: number, payload: Buffer): void {
    if (this.closed || this.closing) {
      return; // 已决定关闭：同一次读里剩下的帧不再处理
    }
    if (type === UpstreamFrameType.Hello) {
      this.onHello(payload);
      return;
    }
    /**
     * **鉴权前什么都不放行** —— 包括 `Ping`。
     *
     * 以前 `Ping` 在这一段之前就回了 `Pong`，理由是"它不携带信息、不触发业务"。
     * 但 `onData` 里**任何字节**都刷新 `lastRxAt`，于是未鉴权的连接每 5 秒发一个
     * 空 Ping 就能永久占着一条连接（`checkIdle` 永不触发）。
     *
     * 正常客户端的心跳是在 `Hello` 之后才开始的（`VoiceLink` 连接后立刻发 Hello，
     * 心跳 10 s 一次），所以这里收紧不影响任何合法路径。
     */
    if (!this.authed) {
      this.log(`  鉴权    未收到 Hello 就发帧（type=${type}），断开`);
      this.closeWith('auth_required');
      return;
    }
    if (type === UpstreamFrameType.Ping) {
      // 已鉴权：心跳照常回，它确实不携带信息
      if (!this.closed) {
        this.writeFrameAtomic(DownstreamFrameType.Pong, Buffer.alloc(0));
      }
      return;
    }
    this.handlers?.onFrame(type, payload);
  }

  private onHello(payload: Buffer): void {
    if (this.helloSeen) {
      return; // 重复 Hello 忽略
    }
    this.helloSeen = true;
    const hello = parseHello(payload);

    if (this.authenticate === undefined) {
      // 没配鉴权：Hello 只是自我介绍，坏 JSON 也不断开（v1 时代发了也忽略）
      if (hello !== null) {
        this.handlers?.onHello?.(hello);
      }
      return;
    }

    if (this.authed) {
      return;
    }
    if (this.authDeadlineAt !== null && this.now() >= this.authDeadlineAt) {
      this.onAuthTimeout();
      return;
    }
    if (!hello || !this.authenticate(hello)) {
      this.log(`  鉴权    拒绝（deviceId=${sanitizeLogId(hello?.deviceId)}）`);
      this.closeWith('auth_failed');
      return;
    }
    // 同步鉴权回调执行后再次复核绝对截止时间，防止事件循环卡顿或慢鉴权跨过截止线后抢占单连接名额。
    if (this.authDeadlineAt !== null && this.now() >= this.authDeadlineAt) {
      this.onAuthTimeout();
      return;
    }
    this.clearAuthTimer();
    if (this.onAuthenticated?.() === false) {
      this.log(`  鉴权    拒绝：单连接名额已被占用（deviceId=${sanitizeLogId(hello.deviceId)}）`);
      this.closeWith('busy');
      return;
    }
    this.authed = true;
    this.authDeviceId = hello.deviceId;
    // 身份确认了，才允许大帧（图片、整段音频）
    this.decoder.setMaxBytes(FRAME_MAX_BYTES);
    this.log(`  鉴权    通过（deviceId=${sanitizeLogId(hello.deviceId)} proto=${hello.proto ?? '?'}）`);
    this.handlers?.onHello?.(hello);
  }

  private onAuthTimeout(): void {
    this.authTimer = null;
    if (this.authed || this.closed || this.closing) {
      return;
    }
    this.log('  鉴权    超时：截止前未完成 Hello 鉴权，断开');
    // 下发控制帧后短窗强拆（50 ms），避免不配合的对端保持写端开启多占位 5 秒。
    this.closeWith('auth_timeout', 50);
  }

  private clearAuthTimer(): void {
    if (this.authTimer !== null) {
      clearTimeout(this.authTimer);
      this.authTimer = null;
    }
  }

  private checkIdle(): void {
    // `closing` 也要挡：`end()` 只是半关，等对端真的关掉才走 `finish()`。
    // 不挡的话定时器每 5 s 继续触发，日志会从「45 s 无数据」一路刷到「70 s 无数据」。
    if (this.closed || this.closing) {
      return;
    }
    const quietMs = this.now() - this.lastRxAt;
    if (quietMs > this.idleTimeoutMs) {
      this.log(`  连接    ${Math.round(quietMs / 1000)} s 无数据，主动断开`);
      this.end();
    }
  }

  private clearDrainWait(): void {
    this.socket.removeListener('drain', this.onSocketDrain);
    this.audioDraining = false;
    if (this.drainPollTimer !== null) {
      clearTimeout(this.drainPollTimer);
      this.drainPollTimer = null;
    }
  }

  private armDrain(): void {
    if (!this.audioDraining) {
      this.audioDraining = true;
      this.socket.once('drain', this.onSocketDrain);
    }
    // 当 maxAudioBacklogBytes 低于 socket highWaterMark 时，write() 可能返回 true（Node 不欠 drain 事件）。
    // 挂一只 unref 兜底短定时器，防止剩余音频永久搁浅；真正收到 drain 或清空时立即撤掉。
    const needDrain = (this.socket as unknown as { readonly writableNeedDrain?: boolean }).writableNeedDrain;
    if (needDrain !== true && this.drainPollTimer === null) {
      this.drainPollTimer = setTimeout(() => {
        this.drainPollTimer = null;
        if (this.audioQueue.length > 0 && !this.closed && !this.closing && !this.socket.destroyed) {
          this.flushAudioQueue();
        }
      }, 15);
      this.drainPollTimer.unref?.();
    }
  }

  private flushAudioQueue(): void {
    this.clearDrainWait();
    this.droppedAudioWarned = false;
    if (this.closed || this.closing || this.socket.destroyed) {
      this.clearAudioQueue();
      return;
    }
    while (this.audioQueue.length > 0) {
      if (this.socket.writableLength >= this.maxAudioBacklogBytes) {
        this.armDrain();
        return;
      }
      const pcm = this.audioQueue.shift()!;
      this.audioQueueBytes -= pcm.length;
      const ok = this.writeFrameAtomic(DownstreamFrameType.Audio, pcm);
      if (!ok) {
        this.armDrain();
        return;
      }
    }
  }

  private writeFrameAtomic(type: number, payload: Buffer): boolean {
    if (this.socket.destroyed) {
      return true;
    }
    const frame = Buffer.allocUnsafe(FRAME_HEADER_BYTES + payload.length);
    frame[0] = type;
    frame.writeUInt32LE(payload.length, 1);
    payload.copy(frame, FRAME_HEADER_BYTES);
    return this.socket.write(frame);
  }

  private finish(reason: string): void {
    this.clearAudioQueue();
    this.clearDrainWait();
    if (this.closed) {
      return;
    }
    this.closed = true;
    this.clearAuthTimer();
    if (this.idleTimer) {
      clearInterval(this.idleTimer);
      this.idleTimer = null;
    }
    if (this.forceCloseTimer) {
      clearTimeout(this.forceCloseTimer);
      this.forceCloseTimer = null;
    }
    this.handlers?.onClose(reason);
    this.onClosed?.();
  }
}

export interface TransportOptions {
  readonly port: number;
  /**
   * 缺省 `127.0.0.1`：本地开发默认不暴露。
   *
   * 非本机地址由 {@link checkBindSafety} 把关 —— 必须同时有 token 和 TLS，
   * 否则**不监听**并返回退出码 2。这条判据不在这里重复。
   */
  readonly host?: string;
  readonly tls?: { readonly key: Buffer; readonly cert: Buffer };
  readonly authenticate?: (hello: HelloInfo) => boolean;
  /** 这么久没收到任何字节就断开（默认 45 s）。 */
  readonly idleTimeoutMs?: number;
  /** 鉴权绝对截止时间（毫秒，默认 10 s；仅配置 `authenticate` 时生效，不被慢速字节刷新）。 */
  readonly authTimeoutMs?: number;
  /** 单连接下行音频积压上限（字节，默认 {@link DEFAULT_MAX_AUDIO_BACKLOG_BYTES}）。 */
  readonly maxAudioBacklogBytes?: number;
  /** 可选单调时钟（缺省 `() => performance.now()`）。 */
  readonly now?: () => number;
  /** 空闲巡检间隔（毫秒，缺省 `5_000`）。 */
  readonly idleCheckIntervalMs?: number;
  /**
   * 单设备模式（默认 true）：只接一条连接，连接结束就关监听、返回退出码。
   *
   * 多设备时改 false 并把连接表交给业务层 —— 这正是把这层独立出来的原因之一。
   */
  readonly singleConnection?: boolean;
  /**
   * 监听成功：交出**真实端口**（`port: 0` 时）和**外部停机入口**。
   *
   * 两件事都是给「进程内起栈」的宿主（dsh 插件）准备的：
   * - `port: 0` 时没人知道绑到了哪个口，外面的桥接不上去；
   * - `singleConnection: false` 时**没有任何事件会结束本函数** —— 没有这个 `stop()`，
   *   宿主卸载插件时监听关不掉，进程里会一直留着一条 TCP 监听（以及它背后的
   *   控制口、判停模型等一切）。这是泄漏，不是便利问题。
   *
   * CLI 不用它：单设备模式靠连接结束收尾，进程退出即释放。
   */
  readonly onListening?: (info: { readonly port: number; readonly stop: () => void }) => void;
  readonly log: (line: string) => void;
  /** 连接建立：在这里 `conn.bind(...)` 登记业务回调。 */
  onConnection(conn: Connection): void;
}

/** 起监听，返回进程退出码。 */
export async function runTransport(options: TransportOptions): Promise<number> {
  const host = options.host ?? '127.0.0.1';
  const idleTimeoutMs = options.idleTimeoutMs ?? 45_000;
  const single = options.singleConnection !== false;
  const needsAuth = options.authenticate !== undefined;
  const rawAuthTimeoutMs = options.authTimeoutMs;
  const authTimeoutMs = needsAuth
    ? (rawAuthTimeoutMs !== undefined && Number.isFinite(rawAuthTimeoutMs) && rawAuthTimeoutMs >= 0
      ? rawAuthTimeoutMs
      : 10_000)
    : undefined;
  const now = options.now ?? (() => performance.now());

  // 闸在 bind 之前：非本机地址缺 token 或 TLS 就**不监听**，而不是绑上去再打一行提示。
  const safety = checkBindSafety({
    host,
    hasTls: options.tls !== undefined,
    hasAuth: options.authenticate !== undefined,
  });
  if (!safety.ok) {
    options.log(safety.message);
    return 2;
  }

  return await new Promise<number>((resolve) => {
    let server: Server;
    let finished = false;
    /** 单连接名额是否已经被占；有鉴权时只有首条 Hello 通过的连接能占。 */
    let slotClaimed = false;
    /**
     * 已建立的连接。`server.close()` 只是停止收新连接，活着的还得自己断 ——
     * 否则 `stop()` 之后监听虽然关了，连接和它们的业务对象（ASR/TTS/判停模型）
     * 仍挂在进程里。
     */
    const sockets = new Set<Socket>();

    const trackSocket = (socket: Socket): void => {
      if (finished) {
        socket.destroy();
        return;
      }
      if (sockets.has(socket)) {
        return;
      }
      sockets.add(socket);
      socket.once('close', () => { sockets.delete(socket); });
    };

    const finish = (code: number): void => {
      if (finished) {
        return;
      }
      finished = true;
      server.close();
      pendingHandshakeSockets.clear();
      pendingHandshakeByTuple.clear();
      const live = [...sockets];
      sockets.clear();
      for (const socket of live) {
        socket.destroy();
      }
      // 等一 tick 再 resolve：`Connection` 的 `onClose`（档案收尾、ASR/TTS 关闭）挂在
      // socket 的 `'close'` 事件上，先让它跑完，调用方再去拆控制口 / 卸载插件。
      setImmediate(() => { resolve(code); });
    };

    const pendingAuthConns = new Set<Connection>();
    /** 单连接 + 鉴权模式下，仍在 TLS 握手、尚未进入 `Connection` 的裸 socket。 */
    const pendingHandshakeSockets = new Set<Socket>();
    /**
     * TLS 握手期接入时间台账，按公开 TCP 四元组索引（在途 TCP 连接的内核四元组唯一）。
     * 绝不访问 Node 私有字段或未文档化事件。
     */
    const pendingHandshakeByTuple = new Map<string, Array<{
      readonly raw: Socket;
      readonly acceptedAt: number;
    }>>();

    const socketTupleKey = (socket: Socket): string | null => {
      const { localAddress, localPort, remoteAddress, remotePort } = socket;
      if (
        localAddress === undefined
        || localPort === undefined
        || remoteAddress === undefined
        || remotePort === undefined
      ) {
        return null;
      }
      return `${localAddress}:${localPort}|${remoteAddress}:${remotePort}`;
    };

    const onConnection = (
      socket: Socket,
      effectiveAuthTimeoutMs = authTimeoutMs,
      authDeadlineAt?: number,
    ): void => {
      if (finished || (single && slotClaimed)) {
        socket.destroy();
        return;
      }
      trackSocket(socket);

      // 未配置鉴权时保持老行为：首连立即占名额。配置了鉴权时名额要等
      // `Hello` 通过后才由 onAuthenticated 回调认领 —— 未鉴权的连接断掉不能收尾。
      let ownsSlot = false;
      if (single && !needsAuth && !slotClaimed) {
        slotClaimed = true;
        ownsSlot = true;
      }

      const conn = new Connection(
        socket,
        options.log,
        options.authenticate,
        idleTimeoutMs,
        () => {
          pendingAuthConns.delete(conn);
          if (single && ownsSlot) {
            finish(0);
          }
        },
        effectiveAuthTimeoutMs,
        single && needsAuth
          ? () => {
            if (finished || slotClaimed) {
              return false;
            }
            slotClaimed = true;
            ownsSlot = true;
            pendingAuthConns.delete(conn);
            server.close(); // 首个 Hello 鉴权通过的连接独占名额
            // 同步驱逐在首个连接完成 Hello 之前已经 TCP 接入的其余候选连接
            for (const other of [...pendingAuthConns]) {
              pendingAuthConns.delete(other);
              other.closeWith('busy');
            }
            // 仍在 TLS 握手的候选连接还没有 `Connection`，直接拆裸 socket。
            for (const raw of [...pendingHandshakeSockets]) {
              pendingHandshakeSockets.delete(raw);
              raw.destroy();
            }
            return true;
          }
          : undefined,
        options.maxAudioBacklogBytes,
        authDeadlineAt,
        {
          now,
          ...(options.idleCheckIntervalMs === undefined
            ? {}
            : { idleCheckIntervalMs: options.idleCheckIntervalMs }),
        },
      );
      if (single && needsAuth) {
        pendingAuthConns.add(conn);
      }
      options.onConnection(conn);
      if (single && !needsAuth) {
        server.close(); // 不再收第二条
      }
    };

    // TLS 只在部署方显式给了证书时才启用。全程仅使用 Node 文档化公开 API：
    // `tls.createServer`（`handshakeTimeout` / `connection` / `secureConnection` / `tlsClientError`）
    // 与公开 TCP 四元组关联接入时刻，零私有字段、零未文档化事件。
    if (options.tls !== undefined) {
      const tlsServer = createTlsServer(
        {
          key: options.tls.key,
          cert: options.tls.cert,
          minVersion: 'TLSv1.2',
          // 开启 Hello 鉴权时与 authTimeoutMs 对齐；未开鉴权时保留 tls.Server 默认 120 s 握手超时。
          ...(needsAuth && authTimeoutMs !== undefined ? { handshakeTimeout: authTimeoutMs } : {}),
        },
        (tlsSocket) => {
          const tupleKey = socketTupleKey(tlsSocket);
          let entry: { readonly raw: Socket; readonly acceptedAt: number } | undefined;
          if (tupleKey !== null) {
            const list = pendingHandshakeByTuple.get(tupleKey);
            if (list !== undefined) {
              entry = list.shift();
              if (list.length === 0) {
                pendingHandshakeByTuple.delete(tupleKey);
              }
            }
          }
          if (entry !== undefined) {
            pendingHandshakeSockets.delete(entry.raw);
          }

          if (finished || (single && slotClaimed) || tlsSocket.destroyed) {
            tlsSocket.destroy();
            entry?.raw.destroy();
            return;
          }

          if (needsAuth && authTimeoutMs !== undefined) {
            // 缺失接入记录时 fail-closed，绝不凭空发放新的完整鉴权窗口。
            if (entry === undefined) {
              tlsSocket.destroy();
              return;
            }
            const authDeadlineAt = entry.acceptedAt + authTimeoutMs;
            const remainingMs = authDeadlineAt - now();
            if (remainingMs <= 0) {
              tlsSocket.destroy();
              entry.raw.destroy();
              return;
            }
            onConnection(tlsSocket, Math.max(1, remainingMs), authDeadlineAt);
            return;
          }
          onConnection(tlsSocket);
        },
      );

      // 非 TLS 字节、客户端中途断连或握手超时由文档化的 `tlsClientError` 兜底清理。
      tlsServer.on('tlsClientError', (_error: Error, tlsSocket) => {
        if (!tlsSocket.destroyed) {
          tlsSocket.destroy();
        }
      });

      // `prependListener` 早于 `tls.Server` 内部握手监听执行：名额已占时直接拒掉裸 TCP，
      // 否则记下精确接入时刻与四元组映射。
      tlsServer.prependListener('connection', (rawSocket: Socket) => {
        if (finished || (single && slotClaimed)) {
          rawSocket.destroy();
          return;
        }
        trackSocket(rawSocket);

        const acceptedAt = now();
        const tupleKey = socketTupleKey(rawSocket);
        const entry = { raw: rawSocket, acceptedAt };
        if (tupleKey !== null) {
          const list = pendingHandshakeByTuple.get(tupleKey);
          if (list !== undefined) {
            list.push(entry);
          } else {
            pendingHandshakeByTuple.set(tupleKey, [entry]);
          }
        }
        if (single && needsAuth) {
          pendingHandshakeSockets.add(rawSocket);
        }

        rawSocket.once('close', () => {
          pendingHandshakeSockets.delete(rawSocket);
          if (tupleKey === null) {
            return;
          }
          const list = pendingHandshakeByTuple.get(tupleKey);
          if (list === undefined) {
            return;
          }
          const idx = list.indexOf(entry);
          if (idx >= 0) {
            list.splice(idx, 1);
          }
          if (list.length === 0) {
            pendingHandshakeByTuple.delete(tupleKey);
          }
        });
      });

      server = tlsServer;
    } else {
      server = createServer((socket) => { onConnection(socket); });
    }

    server.on('error', (error: Error) => {
      options.log(`监听失败: ${error.message}`);
      finish(1);
    });

    server.listen(options.port, host, () => {
      // `port: 0` 时真实端口只在这里看得到 —— 日志和宿主都要用它，不是 `options.port`
      const address = server.address();
      const port = typeof address === 'object' && address !== null ? address.port : options.port;
      const scheme = options.tls ? 'tls' : 'tcp';
      const auth = options.authenticate ? '需要 Hello 鉴权' : '不鉴权';
      options.log(`监听 ${scheme}://${host}:${port}（${auth}）`);
      if (host === '127.0.0.1') {
        options.log(`手机侧先执行： adb reverse tcp:${port} tcp:${port}`);
      }
      options.onListening?.({ port, stop: () => { finish(0); } });
    });
  });
}
