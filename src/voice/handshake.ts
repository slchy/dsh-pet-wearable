/**
 * 先定这条连接说哪个版本，再建业务对象。
 *
 * 能力决定了上行解码、判定核和收件箱，必须在它们构造之前就知道。
 * 连接对象由调用方注入：没配鉴权时这条函数会空等 {@link HANDSHAKE_WAIT_MS}，
 * 单测不必为了看降级去把整条 `VoiceConnection` 拉起来。
 */
import {
  resolveDeviceLink,
  V2_WELCOME,
  type DeviceLink,
} from '../devices/index.ts';
import { defaultLogSink } from '../logger.ts';
import type { Connection, HelloInfo } from '../transport.ts';
import type { VoiceConnection } from './connection.ts';
import type { VoiceService, VoiceSessionOptions } from './session-options.ts';
/**
 * 没配鉴权时等 `Hello` 的上限。
 *
 * `Hello` 现在是**必需**的（能力只能从它来）：等满这么久没等到、或先来了别的帧，
 * 就断开 —— 不再有「按 v1 兜底」。
 */
export const HANDSHAKE_WAIT_MS = 1_000;

/** 握手决定版本之后，由服务把这条连接造出来。 */
export type VoiceConnectionFactory = (
  conn: Connection,
  options: VoiceSessionOptions,
  link: DeviceLink,
  service: VoiceService,
) => VoiceConnection;

/**
 * 等到 `Hello` 定下能力，再建业务对象。
 *
 * - 配了鉴权：连接层保证 `Hello` 先到，等它
 * - 没配鉴权：等 `Hello`；先到的是别的帧或等满 {@link HANDSHAKE_WAIT_MS} → **断开**
 *   （没有 v1 兜底：能力说不清时继续服务，只会让每条原语各自静默失效）
 */
export function handshake(
  conn: Connection,
  options: VoiceSessionOptions,
  service: VoiceService,
  create: VoiceConnectionFactory,
): void {
  const log = options.log ?? defaultLogSink;
  let decided = false;
  let timer: ReturnType<typeof setTimeout> | null = null;

  const decide = (hello: HelloInfo | null, first?: { type: number; payload: Buffer }): void => {
    if (decided) {
      return;
    }
    decided = true;
    if (timer !== null) {
      clearTimeout(timer);
      timer = null;
    }
    if (first !== undefined) {
      // 无鉴权时也要求 `Hello` 打头：能力只能从它来。收到别的帧说明对面在说旧协议。
      log(`  握手    ✗ 首帧不是 Hello（type=${first.type}）→ 断开`);
      conn.destroy();
      return;
    }
    const link = resolveDeviceLink(hello);
    if (link === null) {
      const why = hello === null ? '没收到 Hello' : `proto=${hello.proto ?? '未声明'}，能力不合法`;
      log(`  握手    ✗ ${why} → 断开（v2 协议要求 Hello 自报能力）`);
      conn.destroy();
      return;
    }
    conn.sendWelcome(V2_WELCOME);
    // **单活**：同一时间只服务一台设备。新连接握手完成就顶掉旧的 ——
    // 手机重启 / 换机之后旧连接往往还挂着（对端已死，这边还没察觉），
    // 两条连接同时跑会让 ASR/TTS/播报互相抢，人也分不清声音来自哪一台。
    //
    // **先收口旧连接、再构造新连接**：新连接构造期就会往共享 `agent` / 审计槽上
    // 写钩子，若旧连接的收尾与新连接构造交叠，这些槽会被旧连接摘掉。旧连接
    // `evict()` 是同步幂等的，全部收口在它返回前完成。构造期间活跃槽仍指向旧连接
    // （构造方可能据此判断所有权），`create()` 返回后立刻换成新连接再 `start()`。
    const previous = service.activeSlot.current;
    if (previous !== null) {
      log(`  连接    新连接接管（${conn.remote}）→ 主动断开旧连接`);
      previous.evict();
    }
    let next: VoiceConnection;
    try {
      next = create(conn, options, link, service);
    } catch (error) {
      if (previous !== null && service.activeSlot.current === previous) {
        service.activeSlot.current = null;
      }
      throw error;
    }
    service.activeSlot.current = next;
    next.start(hello?.resumed === true);
  };

  conn.bind({
    onHello: (hello) => { decide(hello); },
    onFrame: (type, payload) => { decide(null, { type, payload }); },
    onClose: () => {
      decided = true;
      if (timer !== null) {
        clearTimeout(timer);
        timer = null;
      }
    },
  });
  if (options.authenticate === undefined) {
    timer = setTimeout(() => { decide(null); }, HANDSHAKE_WAIT_MS);
  }
}

/**
 * 把宿主给的静态上下文收成 `OmniShadow` 认的形状。
 *
 * 记忆可以是函数：每条连接构造影子时调用一次，取当时的 MEMORY.md 摘要。
 * 日期函数不在这里调用，影子自己在 `session.update` 里调用一次。
 * 空白字段不传，避免空块写进提示词或 ASR 配置。
 */
export function omniStaticContext(
  shadow: NonNullable<VoiceSessionOptions['omniShadow']>,
): {
  readonly memoryContext?: string;
  readonly clockContext?: () => string;
  readonly asrCorpusText?: string;
  readonly asrLanguage?: string;
} {
  const rawMemory = shadow.memoryContext === undefined
    ? undefined
    : (typeof shadow.memoryContext === 'function' ? shadow.memoryContext() : shadow.memoryContext);
  const memory = textIfPresent(rawMemory);
  const corpus = textIfPresent(shadow.asrCorpusText);
  const language = textIfPresent(shadow.asrLanguage);
  return {
    ...(memory === undefined ? {} : { memoryContext: memory }),
    ...(shadow.clockContext === undefined ? {} : { clockContext: shadow.clockContext }),
    ...(corpus === undefined ? {} : { asrCorpusText: corpus }),
    ...(language === undefined ? {} : { asrLanguage: language }),
  };
}

/** 空白不当事实。有内容则原样返回，不改写。 */
function textIfPresent(text: string | undefined): string | undefined {
  if (text === undefined || text.trim() === '') {
    return undefined;
  }
  return text;
}
