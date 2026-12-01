/**
 * **omni 当朗读机**：文本 → PCM16，走一条**专用**的 DashScope realtime 连接。
 *
 * <h2>为什么不复用聊天那条</h2>
 *
 * 朗读靠的是「念这段：<文本>」这一条 user 消息。塞进聊天连接的话，那一句会永久躺在
 * omni 的对话历史里 —— 下一轮它以为用户刚让它念过东西。所以这里自带一条连接，
 * 而且每次合成完把用掉的两条 item 删掉（`conversation.item.delete`，实测语义级生效），
 * 免得朗读历史越滚越长、把后面的输入 token 拖起来。
 *
 * <h2>逐字忠实度（2026-11-22 实测，`tmp/omni-probe/s5-fidelity.cjs`）</h2>
 *
 * 4 段素材（真机 dsh 长答 / 含年份 / 数字与百分号 / 英文缩写）：**全部 100%**，
 * 0 漏字 0 多字，也没有「好的，以下是」这类前缀。连生产那套「只回 20 字 + 挂 tools」
 * 的 instructions 都压不住它 —— 「念这段：」这个明确框架赢了。
 * 所以 `instructions` 用朗读器版本，`emotion` 直接忽略（omni 没有韵律参数）。
 *
 * <h2>已知代价（都是实测值，别当 bug 去修）</h2>
 *
 * - 语速 ~4.0–4.4 字/秒，CosyVoice 5.45–5.66 —— 同一段话要念得久
 * - 首块 629–781 ms，CosyVoice 系统音色 350–390 ms
 * - 输出音频按 token 计费（`out_s × 12.5`），比按字计费贵
 *
 * <h2>为什么 `synthesizeStream` 是「攒完再念」而不是逐句</h2>
 *
 * 逐句念的话，每句之间要等一次 `item.create → response.create → 首块`（~630 ms），
 * 151 字的答案（4 句）就有 ~1.9 s 死空气。攒完整段发一次，中间是连续的。
 * 代价是首块要等文本生成完 —— 对委派轮来说本来就是「等 dsh 想完」，
 * 多出来的只有那 630 ms。
 */
import WebSocket from 'ws';

import type { TtsProvider } from './providers.ts';
import {
  buildRealtimeHeaders,
  buildRealtimeResponseCreate,
  buildRealtimeWsUrl,
  realtimeLiveDefaults,
  resolveRealtimeDialect,
  type RealtimeDialect,
} from './realtime-dialect.ts';
import type { RealtimeServerEvent as ServerEvent } from './realtime-events.ts';

/** omni 的输出采样率（`session.update` 的 `audio.output.format` 里声明的） */
export const OMNI_TTS_SAMPLE_RATE = 24_000;

/**
 * 朗读器人格。
 *
 * **不能写「只回一句话」「不超过 N 个字」这类约束**：那是聊天用的，会把长文本截短。
 * 也不能提「如果决定调用工具…」—— 这条连接根本不挂 tools。
 */
const READER_INSTRUCTIONS = '你是一台朗读器。用户给你一段文本，你逐字念出来：'
  + '不许改字、不许漏字、不许解释、不许加任何前缀或结尾语、不许把数字读成汉字。';

/** 念这段的包装。带冒号是为了让「朗读」意图无歧义 —— 实测它比任何提示词都管用。 */
const readPrompt = (text: string): string => `念这段：${text}`;

export interface OmniTtsOptions {
  readonly apiKey: string;
  readonly model?: string;
  readonly url?: string;
  readonly dialect?: RealtimeDialect;
  readonly voice?: string;
  readonly extraHeaders?: Readonly<Record<string, string>>;
  readonly log?: (line: string) => void;
  /** 测试注入 */
  readonly socketFactory?: (
    url: string,
    apiKey: string,
    headers?: Readonly<Record<string, string>>,
  ) => RealtimeLike;
  readonly connectTimeoutMs?: number;
  readonly responseTimeoutMs?: number;
}

/** 只用到这么点成员，抽出来是为了单测能塞假 socket（与 `qwen-realtime-asr` 同构）。 */
export interface RealtimeLike {
  readonly readyState: number;
  send(data: string): void;
  close(): void;
  on(event: string, cb: (...args: never[]) => void): void;
}

const CLOSED = 3;

export function omniTts(options: OmniTtsOptions): TtsProvider {
  const log = options.log ?? (() => {});
  const dialect = options.dialect ?? resolveRealtimeDialect(undefined, options.url);
  const defaults = realtimeLiveDefaults(dialect);
  const voice = options.voice?.trim() ?? '';
  let ws: RealtimeLike | null = null;
  let ready = false;
  let connecting: Promise<void> | null = null;
  /** 待处理事件队列（一次只有一个合成在跑，所以单队列够） */
  let queue: ServerEvent[] = [];
  let wake: (() => void) | null = null;
  /** 上一次合成留下的 item id，下次合成前删掉 */
  let garbage: string[] = [];
  /**
   * 单飞槽：一条合成从「决定由自己发」到「上一条彻底收尾」期间都占着它。
   *
   * 为什么要占住整段，而不只是 `response.create` 之后：`waitIdle` 如果只检查
   * 这个布尔再返回，两个协程会同时看到 false，各自往下走，结果在第一条
   * `response.done` 之前发出两条 `response.create` —— 服务端忙时后一条会被
   * **直接丢掉**（不排队）。
   *
   * 为什么还要管异常收尾：`readOne` 是 async generator，调用方在被打断时直接
   * `return`，generator 停在半路 —— 但服务端还在往下推 `response.audio.delta`。
   * 那些字节躺在本模块的单队列里，**会被下一句当成自己的音频念出去**。
   * 真机证据（2026-11-23 08:24 那场）：一条被放弃的长流之后，
   * 4 个字的回执合成了 **506880 B / 10.56 s**，且首块 0 ms（队列里现成的）。
   * 同一现象用 `bench/tts/reader-probe.mjs` 能稳定复现：放弃一条长流，
   * 下一条请求首块 1 ms、拿到 3.52 s 残留。
   */
  let inflight = false;
  /**
   * 当前槽主票；0 表示空槽。票号来自下面的 `ownerGeneration`，`releaseIdle`
   * 只清槽主、**不回收号** —— 所以强制清场后新槽主拿到的是新号，旧协程
   * 迟到的 `releaseIdle(旧票)` 不会把新槽主误放掉。
   */
  let idleOwner = 0;
  /** 槽主票号发号器：只增不减，释放与强制清场都不重置。 */
  let ownerGeneration = 0;
  /** 每条连接加一。旧 socket 的 message/close/error 看见代次不对就直接返回。 */
  let wsGen = 0;
  /**
   * 套接字还在等 open 时，`close()` 用它解开 `await`。
   * 代次失效的回调会直接 return，不解开的话这次建连挂死。
   */
  let connectSettle: (() => void) | null = null;
  /**
   * 第几次 `response.create`。放弃那条要等的是**自己这一代**的 `response.done`：
   * 只看 `inflight` 会等错——放行之后下一条会立刻把它置回 true，于是老的那条
   * 一路等到超时，把新连接也一起弃掉（真机/单测都踩过）。
   */
  let responseGen = 0;
  /** 被放弃的那条正在收尾：它的事件全部丢弃，等 `response.done` 再放行下一条 */
  let abandoned = false;
  let idleWaiters: Array<() => void> = [];
  /** 等被放弃那条 `response.done` 的上限；超时说明服务端没理 `response.cancel` */
  const ABANDON_TIMEOUT_MS = 3_000;

  const take = (ms: number): Promise<ServerEvent | null> => {
    const head = queue.shift();
    if (head !== undefined) {
      return Promise.resolve(head);
    }
    return new Promise((resolve) => {
      let timer: ReturnType<typeof setTimeout> | null = null;
      const onWake = (): void => {
        if (timer !== null) {
          clearTimeout(timer);
          timer = null;
        }
        if (wake === onWake) wake = null;
        resolve(queue.shift() ?? null);
      };
      const done = (): void => {
        if (timer !== null) {
          clearTimeout(timer);
          timer = null;
        }
        if (wake === onWake) wake = null;
        resolve(null);
      };
      timer = setTimeout(done, ms);
      wake = onWake;
    });
  };
  const push = (ev: ServerEvent): void => {
    if (wake !== null) {
      const w = wake;
      wake = null;
      queue.push(ev);
      w();
      return;
    }
    queue.push(ev);
  };
  /**
   * 这条连接不会再有事件了：清空队列并**立刻**结算挂着的 `take()`。
   *
   * 两条 close 路径（宿主 `close()` 与服务端/网络 `close` 事件）共用。只把
   * `wake = null` 而不调用它的话，读取协程要白等满 `take(1000)` 的超时才会
   * 在下一圈发现连接已经换了。
   *
   * 必须先摘除再调用：`wake = null` 加上清空队列之后，晚到的 `push` / 超时
   * 回调都找不到这个 waiter，不会重复 resolve；`take` 因此拿到 `null`，
   * 下一圈按连接代次/槽主票收尾成 done。旧 socket 的 close 回调在入口处已有
   * `stale()` 守卫，新代次的 waiter 不会被旧连接误唤醒。
   */
  const endTake = (): void => {
    const waiter = wake;
    wake = null;
    queue = [];
    waiter?.();
  };

  /**
   * 放掉单飞槽并叫醒等待者。带 `owner` 时只有当前槽主才能放 ——
   * 旧协程在重连/超时之后迟到，不能把已经交给下一位的槽又放掉。
   * `owner` 必须与当前票号精确相等：票号单调递增、释放不还号，旧票不会
   * 碰巧等于新槽主的票。没有 `owner` 的是「连接没了」的强制清场，
   * 这时才无条件唤醒全部等待者。
   */
  const releaseIdle = (owner?: number): void => {
    if (owner !== undefined && owner !== idleOwner) {
      return;
    }
    inflight = false;
    idleOwner = 0;
    const waiters = idleWaiters;
    idleWaiters = [];
    for (const w of waiters) {
      w();
    }
  };

  /**
   * 上一条还没收尾就等它收尾，**等到之后当场占住槽**。
   *
   * 先检查再置位之间不能有 `await`：两个人同时走到这里时，只有一个能
   * 从 `while` 出来并置位，另一个继续排队。这是 `response.create`
   * 单发的全部保证。
   *
   * 占槽时发一张新票。号只增不减，释放只清 `idleOwner` 不还号；否则强制
   * 清场后下一次 `waitIdle` 会再发一次 1 号票，旧槽主迟到的释放就能放走
   * 新槽主（A/B 槽主代次相同）。
   *
   * **不能直接发下一条**：服务端忙的时候会拒 `response.create`，而那条请求
   * 不是排队而是**永久丢失**（omni 聊天线同款坑，见 `omni-shadow.ts` 顶部）。
   */
  const waitIdle = async (): Promise<number> => {
    while (inflight) {
      await new Promise<void>((resolve) => { idleWaiters.push(resolve); });
    }
    inflight = true;
    ownerGeneration += 1;
    idleOwner = ownerGeneration;
    return idleOwner;
  };

  const send = (payload: unknown): void => {
    try {
      ws?.send(JSON.stringify(payload));
    } catch (error) {
      log(`[omni-tts] 发送失败: ${(error as Error).message}`);
    }
  };

  const ensure = async (): Promise<void> => {
    if (ready && ws !== null && ws.readyState !== CLOSED) {
      return;
    }
    if (connecting !== null) {
      await connecting;
      return;
    }
    connecting = (async () => {
      const myGen = ++wsGen;
      const headers = buildRealtimeHeaders(options.apiKey, dialect, options.extraHeaders);
      const factory = options.socketFactory
        ?? ((url, apiKey, reqHeaders) => new WebSocket(url, {
          headers: reqHeaders ?? { Authorization: `Bearer ${apiKey}` },
          maxPayload: 16 << 20,
        }) as unknown as RealtimeLike);
      const url = buildRealtimeWsUrl(options.url ?? defaults.url, {
        model: options.model ?? defaults.model,
      });
      const socket = factory(url, options.apiKey, headers);
      ws = socket;
      ready = false;
      // 代次已经作废，旧连接的事件一律不要；旧 waiter 也在这里当场收尾，
      // 别让它等到超时才醒（旧 socket 的 close 回调随后会因 stale 直接返回）。
      endTake();
      const stale = (): boolean => myGen !== wsGen || ws !== socket;
      await new Promise<void>((resolve, reject) => {
        connectSettle = resolve;
        socket.on('open', () => {
          if (stale()) return;
          resolve();
        });
        socket.on('error', (...args: never[]) => {
          if (stale()) return;
          reject(new Error(`连接失败: ${String(args[0])}`));
        });
      });
      connectSettle = null;
      if (stale()) {
        throw new Error('连接已被取代');
      }
      socket.on('message', (...args: never[]) => {
        if (stale()) return;
        let ev: ServerEvent;
        try {
          ev = JSON.parse(String(args[0])) as ServerEvent;
        } catch {
          return;
        }
        if (ev.type === 'session.updated') {
          ready = true;
        }
        if (abandoned) {
          // 被放弃那条的尾巴：一个字节都不许进队列（否则下一句会把它念出来）。
          // `response.cancel` 在 `response.created` 之前发会被拒（实测文案
          // `Cannot cancel response before response.created`），而放弃往往就发生在
          // 首块之前 —— 所以在这里补发。
          if (ev.type === 'response.created') {
            send({ type: 'response.cancel' });
          }
          if (ev.type === 'response.done' || ev.type === 'error') {
            abandoned = false;
            inflight = false;
            queue = [];
            releaseIdle();
          }
          return;
        }
        push(ev);
      });
      socket.on('error', (...args: never[]) => {
        if (stale()) return;
        log(`[omni-tts] socket error: ${String(args[0])}`);
      });
      socket.on('close', () => {
        if (stale()) return;
        log('[omni-tts] 连接关闭');
        ws = null;
        ready = false;
        // 这条连接之后不会再有事件：清掉队列并立刻结算挂着的 take，别让旧协程
        // 白等满超时，也别让它把下一条连接的首个事件（常是握手应答）当成
        // 自己的吞掉。
        endTake();
        // 连接没了就没有「还在流」这回事：不放开，下一条合成会一直等下去
        inflight = false;
        abandoned = false;
        releaseIdle();
      });
      if (dialect === 'openai-ga') {
        send({
          type: 'session.update',
          session: {
            type: 'realtime',
            output_modalities: ['audio'],
            instructions: READER_INSTRUCTIONS,
            audio: {
              input: {
                format: { type: 'audio/pcm', rate: 24_000 },
                turn_detection: null,
              },
              output: {
                format: { type: 'audio/pcm', rate: OMNI_TTS_SAMPLE_RATE },
                ...(voice !== '' ? { voice } : {}),
              },
            },
          },
        });
      } else if (dialect === 'openai-beta') {
        send({
          type: 'session.update',
          session: {
            modalities: ['text', 'audio'],
            instructions: READER_INSTRUCTIONS,
            ...(voice !== '' ? { voice } : {}),
            input_audio_format: 'pcm16',
            output_audio_format: 'pcm16',
            turn_detection: null,
          },
        });
      } else {
        send({
          type: 'session.update',
          session: {
            modalities: ['text', 'audio'],
            instructions: READER_INSTRUCTIONS,
            ...(voice !== '' ? { voice } : {}),
            // 朗读不需要服务端判停；保持与聊天那条一致的「手动」语义
            turn_detection: null,
            audio: {
              input: {
                format: {
                  type: 'pcm',
                  sample_rate: 16_000,
                  sample_format: 's16le',
                  channels: 1,
                  packing: 'interleaved',
                  channel_layout: 'mono',
                },
              },
              output: { format: { type: 'pcm', sample_rate: OMNI_TTS_SAMPLE_RATE } },
            },
          },
        });
      }
      const deadline = performance.now() + (options.connectTimeoutMs ?? 15_000);
      while (!ready) {
        if (stale()) {
          throw new Error('连接已被取代');
        }
        if (performance.now() > deadline) {
          // 先作废这一代再关：迟到的 session.updated 不能把下一条连接标成就绪。
          close();
          throw new Error('握手超时');
        }
        const ev = await take(500);
        if (ev === null) continue;
        if (ev.type === 'error') {
          throw new Error(`握手被拒: ${String(ev.error?.message ?? '').slice(0, 100)}`);
        }
      }
      log('[omni-tts] 已就绪');
    })();
    try {
      await connecting;
    } finally {
      connecting = null;
    }
  };

  /** 把上一次用过的 item 删掉，别让朗读历史滚起来 */
  const cleanGarbage = (): void => {
    if (garbage.length === 0) {
      return;
    }
    for (const id of garbage.splice(0)) {
      send({ type: 'conversation.item.delete', item_id: id });
    }
  };

  async function* readOne(text: string): AsyncIterable<Buffer> {
    if (text.trim() === '') {
      return;
    }
    await ensure();
    // 上一条还没收尾就先等它：被放弃的那条正在被 `response.cancel` 收尾，
    // 这时候发 `response.create` 会被服务端拒掉，而且**不排队、直接丢**。
    // 返回时已经占住单飞槽，直到下面的 `finally` 放行。
    const myIdle = await waitIdle();
    let mine = 0;
    let userItemId: string | null = null;
    let assistantId: string | null = null;
    let finished = false;
    let sent = false;
    try {
      // 等待期间连接可能被上面那条超时分支弃掉：再确认一次，别把请求发进空连接
      // （`send` 在 `ws === null` 时是静默 no-op，表现是这一句永远不出声）
      await ensure();
      // 等连接期间如果整条连接被 `close()` 弃掉，槽位已经交给下一位了；
      // 这一条不能再发，否则会和新的槽主同时说话。
      if (idleOwner !== myIdle) {
        log('[omni-tts] 等待期间连接已更换，放弃这一条');
        return;
      }
      cleanGarbage();
      // 防御性清空：正常路径下队列此刻是空的，但重连/错误恢复之后不一定
      queue = [];

      send({
        type: 'conversation.item.create',
        item: { type: 'message', role: 'user', content: [{ type: 'input_text', text: readPrompt(text) }] },
      });
      send(buildRealtimeResponseCreate(dialect, false));
      mine = (responseGen += 1);
      sent = true;
      const connGen = wsGen;

      const deadline = performance.now() + (options.responseTimeoutMs ?? 30_000);
      for (;;) {
        // 连接被替换（或槽位被强制清场）之后旧协程必须停手：新槽主已经
        // 在这条连接上等事件了，旧协程再读队列会把别人的音频当成自己的。
        if (wsGen !== connGen || idleOwner !== myIdle) {
          log('[omni-tts] 合成期间连接已更换，放弃这一条');
          // 连接被换掉时这条 response 已经不属于新连接；如果槽还挂在
          // 自己名下就还给等待者。绝不能对**新**连接补 `response.cancel`。
          releaseIdle(myIdle);
          return;
        }
        if (performance.now() > deadline) {
          log('[omni-tts] 合成超时，弃连接');
          close();
          return;
        }
        const ev = await take(1_000);
        if (ev === null) {
          continue;
        }
        if (wsGen !== connGen || idleOwner !== myIdle) {
          log('[omni-tts] 合成期间连接已更换，放弃这一条');
          releaseIdle(myIdle);
          return;
        }
        if (
          (ev.type === 'conversation.item.created' || ev.type === 'conversation.item.added')
          && ev.item?.role === 'user'
          && typeof ev.item.id === 'string'
        ) {
          userItemId = ev.item.id;
          continue;
        }
        if (ev.type === 'response.output_item.added' && ev.item?.role === 'assistant' && typeof ev.item.id === 'string') {
          assistantId = ev.item.id;
          continue;
        }
        if (ev.type === 'response.audio.delta' || ev.type === 'response.output_audio.delta') {
          if ((ev.delta ?? '') !== '') {
            yield Buffer.from(ev.delta as string, 'base64');
          }
          continue;
        }
        if (ev.type === 'response.done') {
          for (const it of ev.response?.output ?? []) {
            if (it.role === 'assistant' && typeof it.id === 'string') {
              assistantId = it.id;
            }
          }
          finished = true;
          break;
        }
        if (ev.type === 'error') {
          log(`[omni-tts] 服务端错误: ${String(ev.error?.message ?? '').slice(0, 120)}`);
          // 一次报错之后这条连接上后续合成会静默挂死（与 CosyVoice 同款毛病），弃掉重建
          close();
          return;
        }
      }
    } finally {
      if (finished) {
        releaseIdle(myIdle);
      } else if (sent && inflight && idleOwner === myIdle && responseGen === mine) {
        // 调用方 `return` 掉了（本轮被打断 / 回执被顶掉）—— 服务端还在往下推，
        // 那些字节必须在这里拦掉，不能留给下一句。等它 `done` 再放行：
        // 只是 `cancel` 而不同步，下一条的 `response.create` 照样撞「忙」被丢。
        //
        // 先看队列：`done` 可能早就到了（服务端先发完、调用方后放弃），这时候
        // 再等一个已经躺在队列里的事件只会白等满超时，还会把连接一起弃掉。
        if (queue.some((e) => e.type === 'response.done' || e.type === 'error')) {
          queue = [];
          releaseIdle(myIdle);
        } else {
          abandoned = true;
          send({ type: 'response.cancel' });
          const until = performance.now() + ABANDON_TIMEOUT_MS;
          // 条件里要带槽主票和 `responseGen === mine`：放行之后下一条会立刻
          // 占回槽位并发出自己的请求 —— 只看 `inflight` 会把它当成自己还没收尾，
          // 等满超时再弃掉**新**连接。
          while (
            inflight
            && idleOwner === myIdle
            && responseGen === mine
            && performance.now() < until
          ) {
            await new Promise<void>((resolve) => { setTimeout(resolve, 50); });
          }
          if (inflight && idleOwner === myIdle && responseGen === mine) {
            // 取消都没人理：弃连接。重连之后队列天然干净，比留着一条流水线更安全
            log('[omni-tts] 放弃后没等到 response.done，弃连接');
            close();
          }
        }
      } else if (!sent) {
        // 还没发出 `response.create` 就失败了（重连/握手异常）：把槽还回去，
        // 否则等待者会一直等一条根本没开始的 response。
        releaseIdle(myIdle);
      }
    }
    // 这一句用过的两条 item 下次合成前删
    garbage = [userItemId, assistantId].filter((id): id is string => id !== null);
  }

  function close(): void {
    wsGen += 1;
    const socket = ws;
    ws = null;
    ready = false;
    // 代次已经作废、队列也清了；挂着的 take 必须当场醒来收尾，不能等超时。
    endTake();
    garbage = [];
    inflight = false;
    abandoned = false;
    const settle = connectSettle;
    connectSettle = null;
    settle?.();
    releaseIdle();
    try {
      socket?.close();
    } catch {
      // 已断
    }
  }

  return {
    name: 'omni',
    sampleRate: OMNI_TTS_SAMPLE_RATE,
    warm(): void {
      void ensure().catch((error: Error) => { log(`[omni-tts] 预热失败（忽略）: ${error.message}`); });
    },
    synthesize(text: string): AsyncIterable<Buffer> {
      return readOne(text);
    },
    /**
     * 攒完再念（见文件头）。首块要等文本生成完 + ~630 ms；换来的是句间没有死空气。
     */
    async* synthesizeStream(chunks: AsyncIterable<string>): AsyncIterable<Buffer> {
      let all = '';
      for await (const part of chunks) {
        all += part;
      }
      yield* readOne(all);
    },
    /** 幂等：没建过连接 / 已经关过都只是回到初值。下一次合成会自己重连。 */
    close(): void {
      close();
    },
  };
}
