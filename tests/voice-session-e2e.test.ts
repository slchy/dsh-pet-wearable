/**
 * VoiceConnection 的本地回环：真 TCP（127.0.0.1，端口 0），真胶水。
 *
 * 覆盖级联出声、Live 直出、同嗓子后台汇报、因果屏障插话、
 * 控制口 /capabilities /say /end_session，以及静默记忆写入。
 * 每条连接在 finally 里拆掉，避免 node:test 被空闲计时器挂住。
 *
 * 音频时间由 `StepClock` 显式推进，等待一律走事件 / Promise 屏障；
 * 墙钟只用于「真的坏了」的超时兜底，正常路径不靠它决定顺序。
 */
import assert from 'node:assert/strict';
import { Server as HttpServer } from 'node:http';
import { connect, Server as NetServer, type Socket } from 'node:net';
import { describe, test } from 'node:test';

import type { Cancel, Clock } from '../src/app/clock.ts';
import { asCommitSeq, nextCommitSeq, type CommitSeq } from '../src/causal.ts';
import type { DeviceCapabilities } from '../src/devices/primitives.ts';
import {
  DownstreamFrameType,
  FrameDecoder,
  FrameWriter,
  UpstreamFrameType,
  type DecodedFrame,
} from '../src/frame.ts';
import { LiveOrchestrator } from '../src/pipelines/live-orchestrator.ts';
import { VirtualClock } from '../src/pet/sim/clock.ts';
import { CascadeAgent } from '../src/pipelines/cascade-agent.ts';
import type {
  AgentProvider,
  AgentReplyView,
  SttHandlers,
  SttProvider,
  SttSession,
  TtsProvider,
} from '../src/providers.ts';
import type { RealtimeSocket, RealtimeSocketFactory } from '../src/qwen-realtime-asr.ts';
import type { PetUiEvent } from '../src/ui-events.ts';
import {
  runVoiceServer,
  type EndpointDetector,
  type VoiceSessionOptions,
} from '../src/voice-session.ts';

const CAPS: DeviceCapabilities = {
  audioIn: 'pcm16',
  capture: { glance: { needsUser: false } },
  presence: true,
  power: true,
  summon: true,
  listenStart: true,
  played: true,
  ignorePhrases: [],
};

const LOUD = loudPcm(640);
const SILENCE = Buffer.alloc(640);

function loudPcm(bytes: number): Buffer {
  const pcm = Buffer.alloc(bytes);
  for (let i = 0; i < bytes; i += 2) {
    pcm.writeInt16LE(16_000, i);
  }
  return pcm;
}

/** 让出一个宏任务：给监听 / 解码这类 I/O 回调一个确定的推进边界。 */
function nextTask(): Promise<void> {
  return new Promise((resolve) => { setImmediate(resolve); });
}

/**
 * 完全虚拟的可步进时钟：底层复用 `VirtualClock`，不挂任何真实 `setTimeout` / `setInterval`。
 *
 * 上行能量门静音时长、播报静默空窗与宠物心跳都由 `advance(ms)` 同步推进，
 * 并在调度或触发定时回调时发出活动脉冲，彻底消除墙钟依赖。
 */
class StepClock implements Clock {
  // 从非 0 起：上游不少模块用 0 当「还没见过音频」的哨兵值，音频时间从
  // 1000 开始更容易区分「第一帧」和「未初始化」。
  private readonly inner = new VirtualClock(1_000);

  now(): number {
    return this.inner.now();
  }

  localHour(): number {
    return 12;
  }

  after(ms: number, fn: () => void): Cancel {
    const cancel = this.inner.after(ms, () => {
      fn();
      notify();
    });
    notify();
    return cancel;
  }

  nextDue(until: number): number | null {
    return this.inner.nextDue(until);
  }

  async advanceTo(at: number): Promise<void> {
    await this.inner.runUntil(at);
    notify();
  }

  every(ms: number, fn: () => void): Cancel {
    return this.inner.every(ms, () => {
      fn();
      notify();
    });
  }

  /** 显式推进虚拟时钟并排空到期的 `after` / `every` 回调。 */
  async advance(ms: number): Promise<void> {
    await this.inner.runUntil(this.inner.now() + ms);
    notify();
  }
}

interface Channel<T> {
  push(value: T): void;
  next(): Promise<T>;
}

/** 只有一个消费者的值通道：先到的值排队，后到的等待者被叫醒。 */
function channel<T>(): Channel<T> {
  const queued: T[] = [];
  const waiters: Array<(value: T) => void> = [];
  return {
    push(value) {
      const waiter = waiters.shift();
      if (waiter === undefined) {
        queued.push(value);
      } else {
        waiter(value);
      }
    },
    next() {
      if (queued.length > 0) {
        return Promise.resolve(queued.shift()!);
      }
      return new Promise<T>((resolve) => { waiters.push(resolve); });
    },
  };
}

/**
 * 活动脉冲：所有会改变断言条件的回调都喊一声。
 *
 * `waitFor` 只在脉冲或注册时复查谓词，不做 5 ms 轮询；超时定时器只负责在
 * 真正的回归上失败，正常路径一次都不读墙钟。
 */
const activity = new Set<() => void>();

function notify(): void {
  for (const check of [...activity]) {
    check();
  }
}

async function waitFor(label: string, pred: () => boolean, timeoutMs: number): Promise<void> {
  if (pred()) {
    return;
  }
  await new Promise<void>((resolve, reject) => {
    let timer: ReturnType<typeof setTimeout> | null = null;
    let settled = false;
    function cleanup(): void {
      settled = true;
      if (timer !== null) {
        clearTimeout(timer);
      }
      activity.delete(check);
    }
    function check(): void {
      if (!settled && pred()) {
        cleanup();
        resolve();
      }
    }
    timer = setTimeout(() => {
      cleanup();
      reject(new Error(`超时：${label}`));
    }, timeoutMs);
    activity.add(check);
    check();
  });
}

/** 只用于「服务没退出」这种失败路径，正常路径等的是事件本身。 */
async function withTimeout<T>(promise: Promise<T>, ms: number, label: string): Promise<T> {
  let timer: ReturnType<typeof setTimeout> | null = null;
  const timeout = new Promise<never>((_, reject) => {
    timer = setTimeout(() => { reject(new Error(label)); }, ms);
  });
  try {
    return await Promise.race([promise, timeout]);
  } finally {
    if (timer !== null) {
      clearTimeout(timer);
    }
  }
}

function sse(tokens: readonly string[]): Response {
  const body = tokens
    .map((token) => `data: ${JSON.stringify({ choices: [{ delta: { content: token } }] })}\n\n`)
    .join('') + 'data: [DONE]\n\n';
  return new Response(body, {
    status: 200,
    headers: { 'content-type': 'text/event-stream' },
  });
}

interface OmniMsg {
  readonly type: string;
}

/** 测试用 realtime 套接字。生产工厂不会走到这里。 */
class FakeSocket implements RealtimeSocket {
  readyState = 0;
  readonly sent: OmniMsg[] = [];
  private readonly handlers = new Map<string, Array<(...args: unknown[]) => void>>();

  send(data: string): void {
    this.sent.push(JSON.parse(data) as OmniMsg);
    notify();
  }

  close(): void {
    this.readyState = 3;
    this.emit('close');
  }

  on(event: string, cb: (...args: never[]) => void): void {
    const list = this.handlers.get(event) ?? [];
    list.push(cb as (...args: unknown[]) => void);
    this.handlers.set(event, list);
  }

  emit(event: string, ...args: unknown[]): void {
    for (const cb of this.handlers.get(event) ?? []) {
      cb(...args);
    }
    notify();
  }

  open(): void {
    this.readyState = 1;
    this.emit('open');
  }

  message(obj: unknown): void {
    this.emit('message', Buffer.from(JSON.stringify(obj)));
  }

  count(type: string): number {
    return this.sent.reduce((sum, msg) => sum + (msg.type === type ? 1 : 0), 0);
  }

  textIncludes(needle: string): boolean {
    return this.sent.some((msg) => JSON.stringify(msg).includes(needle));
  }
}

class V2Client {
  readonly calls: Array<Record<string, unknown>> = [];
  readonly controls: string[] = [];
  welcome = false;
  closed = false;
  readonly socket: Socket;
  private readonly audio: Buffer[] = [];
  private readonly decoder = new FrameDecoder((message) => {
    throw new Error(message);
  });
  private readonly writer: FrameWriter;

  constructor(socket: Socket) {
    this.socket = socket;
    this.writer = new FrameWriter(socket);
    socket.on('data', (chunk: Buffer) => {
      for (const frame of this.decoder.push(chunk)) {
        this.take(frame);
      }
      notify();
    });
    socket.on('close', () => {
      this.closed = true;
      notify();
    });
    socket.on('error', () => {
      this.closed = true;
      notify();
    });
  }

  static connect(port: number): Promise<V2Client> {
    return new Promise((resolve, reject) => {
      const socket = connect({ host: '127.0.0.1', port });
      const client = new V2Client(socket);
      const timer = setTimeout(() => {
        socket.destroy();
        reject(new Error('连接语音口超时'));
      }, 1_000);
      socket.once('connect', () => {
        clearTimeout(timer);
        socket.setNoDelay(true);
        resolve(client);
      });
      socket.once('error', (error) => {
        clearTimeout(timer);
        reject(error);
      });
    });
  }

  private take(frame: DecodedFrame): void {
    if (frame.type === DownstreamFrameType.Welcome) {
      this.welcome = true;
      return;
    }
    if (frame.type === DownstreamFrameType.Audio) {
      this.audio.push(Buffer.from(frame.payload));
      return;
    }
    if (frame.type === DownstreamFrameType.Call) {
      const call = JSON.parse(frame.payload.toString('utf8')) as Record<string, unknown>;
      this.calls.push(call);
      if (call['op'] === 'listen.start') {
        this.sendPcm(SILENCE);
      }
      return;
    }
    if (frame.type === DownstreamFrameType.Control) {
      this.controls.push(frame.payload.toString('utf8'));
    }
  }

  sendHello(): void {
    this.writer.writeText(UpstreamFrameType.Hello, JSON.stringify({
      proto: 2,
      deviceId: 'e2e',
      token: 't',
      capabilities: CAPS,
    }));
  }

  sendPcm(pcm: Buffer): void {
    this.writer.write(UpstreamFrameType.Audio, pcm);
  }

  sendEvent(event: Record<string, unknown>): void {
    this.writer.writeText(UpstreamFrameType.Event, JSON.stringify(event));
  }

  sendPlayed(): void {
    this.sendEvent({ kind: 'played' });
  }

  audioBytes(): number {
    return this.audio.reduce((sum, chunk) => sum + chunk.length, 0);
  }

  hasBytes(sample: Buffer): boolean {
    return Buffer.concat(this.audio).includes(sample);
  }

  countOp(op: string): number {
    return this.calls.reduce((sum, call) => sum + (call['op'] === op ? 1 : 0), 0);
  }
}

/** 只在宿主真的 `commit()` 且队列里有句子时占号，空封段不推水位。 */
class ScriptedStt implements SttProvider {
  readonly name = 'scripted';
  seq: CommitSeq = asCommitSeq(0);
  /** 实际送进 STT 的帧数：用来等「这一帧已经进门」，不睡固定毫秒 */
  feedCount = 0;
  /** 最后一帧的字节数：`userSays` 用唯一的 642 B 标记帧确认它之前的帧都已进门 */
  lastFeedBytes = 0;
  private readonly queued: string[] = [];
  private handlers: SttHandlers | null = null;

  open(handlers: SttHandlers): SttSession {
    this.handlers = handlers;
    return {
      feed: (pcm) => {
        this.feedCount += 1;
        this.lastFeedBytes = pcm.length;
        notify();
      },
      hangup: () => {},
      close: () => {},
      commit: () => { this.commitNext(); },
      commitSeq: () => this.seq,
    };
  }

  push(text: string): void {
    this.queued.push(text);
  }

  injectSentence(text: string, index: number, commitSeq: CommitSeq): void {
    this.handlers?.onSentence(text, index, commitSeq);
    notify();
  }

  injectPartial(text: string, commitSeq: CommitSeq): void {
    this.handlers?.onPartial?.(text, commitSeq);
    notify();
  }

  private commitNext(): void {
    const text = this.queued.shift();
    if (text === undefined || this.handlers === null) {
      return;
    }
    this.seq = nextCommitSeq(this.seq);
    const seq = this.seq;
    this.handlers.onPartial?.(text, seq);
    this.handlers.onSentence(text, 0, seq);
    notify();
  }
}

interface DshCall {
  readonly text: string;
  readonly note: string | undefined;
}

function makeDsh(
  reply: (text: string, note: string | undefined) => Promise<AgentReplyView>,
): { readonly agent: AgentProvider; readonly calls: DshCall[] } {
  const calls: DshCall[] = [];
  const agent: AgentProvider = {
    name: 'dsh',
    async reply(text, _image, note) {
      calls.push({ text, note });
      notify();
      const result = await reply(text, note);
      notify();
      return result;
    },
    setAnnouncer() {},
    cancelTurn() {},
  };
  return { agent, calls };
}

function makeTts(texts: string[]): TtsProvider {
  return {
    name: 'e2e-tts',
    sampleRate: 24_000,
    async *synthesize(text: string): AsyncGenerator<Buffer> {
      texts.push(text);
      notify();
      yield Buffer.alloc(96, 0x55);
    },
  };
}

/**
 * 慢 TTS：首块立刻出，之后每一块都要测试显式放行。
 *
 * 「插话时正在出声」不靠固定 40 ms × 15 的等待维持，而是把播放停在两个块之间；
 * 断言和插话都在这个确定状态下发生。
 */
function makeHeldTts(texts: string[]): {
  readonly tts: TtsProvider;
  readonly release: () => void;
  readonly releaseAll: () => void;
} {
  let release: (() => void) | null = null;
  let open = false;
  const waitForNext = (): Promise<void> => {
    if (open) {
      return Promise.resolve();
    }
    return new Promise<void>((resolve) => { release = resolve; });
  };
  const tts: TtsProvider = {
    name: 'e2e-held-tts',
    sampleRate: 24_000,
    async *synthesize(text: string): AsyncGenerator<Buffer> {
      texts.push(text);
      notify();
      yield Buffer.alloc(96, 0x55);
      for (let i = 0; i < 15; i += 1) {
        await waitForNext();
        yield Buffer.alloc(96, 0x55);
      }
    },
  };
  return {
    tts,
    release: () => {
      const next = release;
      release = null;
      next?.();
    },
    releaseAll: () => {
      open = true;
      const next = release;
      release = null;
      next?.();
    },
  };
}

const fetchImpl: typeof fetch = async () => sse(['在呀。']);

const JUDGE: EndpointDetector = {
  predict: async () => 0.99,
  stop() {},
};

function sessionOptions(
  agent: AgentProvider,
  stt: SttProvider,
  tts: TtsProvider,
  extra: Partial<VoiceSessionOptions> = {},
): VoiceSessionOptions {
  return {
    port: 0,
    controlPort: 0,
    host: '127.0.0.1',
    ffmpegPath: 'ffmpeg',
    agent,
    stt,
    tts,
    gate: {
      thresholdDbfs: -40,
      holdMs: 80,
      prerollMs: 0,
      commitMs: 20,
      sttCommitMs: 40,
      openQuietMs: 0,
    },
    playbackTailMs: 10,
    archiveDir: '',
    archiveMaxMb: 1,
    archiveKeep: 1,
    photoDir: '',
    photoTimeoutMs: 1_000,
    imageQuestion: '这是什么',
    turnJudge: {
      modelPath: 'models/smart-turn-v3.2-cpu.onnx',
      quietMs: 0,
      extendMs: 0,
      maxExtensions: 0,
      threshold: 0.5,
    },
    turnJudgeClient: JUDGE,
    ...extra,
  };
}

interface PortSpy {
  readonly ports: { control: number; voice: number };
  restore(): void;
}

function installPortSpy(): PortSpy {
  const ports = { control: 0, voice: 0 };
  const proto = NetServer.prototype;
  const orig = proto.listen;
  proto.listen = function (this: NetServer, ...args: unknown[]): NetServer {
    this.once('listening', () => {
      const addr = this.address();
      if (addr === null || typeof addr === 'string') {
        return;
      }
      if (this instanceof HttpServer) {
        ports.control = addr.port;
      } else {
        ports.voice = addr.port;
      }
      notify();
    });
    return Reflect.apply(orig, this, args) as NetServer;
  } as typeof proto.listen;
  return {
    ports,
    restore() {
      proto.listen = orig;
    },
  };
}

interface Running {
  readonly done: Promise<number>;
  readonly client: V2Client;
  readonly controlPort: number;
  readonly clock: StepClock;
  stop(): Promise<number>;
}

async function boot(options: VoiceSessionOptions): Promise<Running> {
  const spy = installPortSpy();
  const clock = new StepClock();
  const done = runVoiceServer({ ...options, clock });
  try {
    await waitFor('监听端口', () => spy.ports.control !== 0 && spy.ports.voice !== 0, 2_000);
    const client = await V2Client.connect(spy.ports.voice);
    client.sendHello();
    await waitFor('Welcome', () => client.welcome, 1_000);
    const controlPort = spy.ports.control;
    return {
      done,
      client,
      controlPort,
      clock,
      async stop() {
        if (!client.socket.destroyed) {
          client.socket.destroy();
        }
        return await withTimeout(done, 3_000, 'runVoiceServer 没有退出');
      },
    };
  } catch (error) {
    if (spy.ports.voice !== 0) {
      const socket = connect({ host: '127.0.0.1', port: spy.ports.voice });
      socket.once('connect', () => { socket.destroy(); });
      socket.once('error', () => { socket.destroy(); });
    }
    await withTimeout(done.then(() => undefined), 3_000, 'runVoiceServer 没有退出')
      .catch(() => undefined);
    throw error;
  } finally {
    spy.restore();
  }
}

/**
 * 大声帧让能量门打开；确认声帧已经进门后，把音频时间显式推进 80 ms，
 * 再送静音帧。20 ms 封段 / 40 ms ASR 封段都由这一帧同步触发，
 * 不再用两段固定 sleep 去赌墙钟。
 */
async function userSays(
  stt: ScriptedStt,
  client: V2Client,
  text: string,
  clock: StepClock,
): Promise<void> {
  const before = stt.seq;
  // 这一段语音必须晚于上一轮「收下」的时刻，否则 `lastVoicedAt <= lastUtteranceAt`
  // 会把新开的那段当成上一轮的尾帧，封段闸永远不开。
  await clock.advance(20);
  stt.lastFeedBytes = 0;
  stt.push(text);
  for (let i = 0; i < 4; i += 1) {
    client.sendPcm(LOUD);
  }
  // 642 B 的有声标记帧：它进门就说明前 4 帧都已进门（TCP 有序）。
  // 若只等「第一帧进门」就推进时钟，后面的声帧会把 lastVoicedAt 拖到推进之后，
  // 静音差又会变成 0 —— 那正是墙钟赛跑的另一种写法。
  client.sendPcm(loudPcm(642));
  await waitFor(`开门 ${text}`, () => stt.lastFeedBytes === 642, 1_000);
  await clock.advance(80);
  client.sendPcm(SILENCE);
  await waitFor(`commit ${text}`, () => stt.seq > before, 1_000);
}

async function httpText(
  port: number,
  method: string,
  path: string,
  body?: string,
): Promise<{ readonly status: number; readonly body: string }> {
  const res = await fetch(`http://127.0.0.1:${port}${path}`, {
    method,
    ...(body === undefined ? {} : { body }),
  });
  return { status: res.status, body: await res.text() };
}

function wireCascade(
  dsh: AgentProvider,
  tts: TtsProvider,
  stt: SttProvider,
  extra: Partial<VoiceSessionOptions> = {},
): VoiceSessionOptions {
  const cascade = new CascadeAgent({
    inner: dsh,
    apiKey: 'test-key',
    fetchImpl,
    speculate: false,
    prefetch: false,
    partialSpeculate: false,
    delegateEnabled: false,
    hedge: 1,
    log: () => {},
  });
  return sessionOptions(cascade, stt, tts, {
    pipelineMode: 'cascade',
    engine: cascade.toEngine(tts),
    ...extra,
  });
}

function wireLive(
  dsh: AgentProvider,
  tts: TtsProvider,
  stt: SttProvider,
  factory: RealtimeSocketFactory,
  shadow?: Partial<NonNullable<VoiceSessionOptions['omniShadow']>>,
): VoiceSessionOptions {
  const live = new LiveOrchestrator({ inner: dsh, tts, log: () => {} });
  return sessionOptions(live, stt, tts, {
    pipelineMode: 'live',
    engine: live.toEngine(),
    omniShadow: {
      apiKey: 'test-key',
      serve: 'full',
      socketFactory: factory,
      ...shadow,
    },
    speakAnnounce: (item, play) => live.speakBackgroundReport(item, play),
    cancelAnnounce: () => { live.cancelBackgroundSpeech(); },
    onFallbackAnnounceSpoken: (item, interrupted) => {
      live.noteFallbackAnnounceSpoken({
        speech: item.speech,
        ...(item.taskId === undefined ? {} : { taskId: item.taskId }),
        ...(item.query === undefined ? {} : { query: item.query }),
      }, interrupted);
    },
  });
}

function readyOmni(socket: FakeSocket): void {
  socket.open();
  socket.message({ type: 'session.updated' });
}

interface Serving {
  readonly done: Promise<number>;
  readonly voicePort: number;
  readonly controlPort: number;
  readonly clock: StepClock;
  stop(): Promise<number>;
}

/**
 * `serve` 常驻：第一条 TCP 断开后监听还在，才能用同一份 LiveOrchestrator 接第二条。
 * 停机只走 `onListening` 交出来的 `stop`。
 */
async function bootServing(options: VoiceSessionOptions): Promise<Serving> {
  const spy = installPortSpy();
  const clock = new StepClock();
  // 闭包里赋值的 `let` 在 catch 里会被收成 `never`，所以停机入口放在对象上。
  const stopper: { stop: (() => void) | null } = { stop: null };
  const done = runVoiceServer({
    ...options,
    clock,
    serve: true,
    onListening: (info) => {
      stopper.stop = info.stop;
      options.onListening?.(info);
    },
  });
  const halt = (): void => {
    stopper.stop?.();
  };
  try {
    await waitFor('监听端口', () => spy.ports.control !== 0 && spy.ports.voice !== 0, 2_000);
    const voicePort = spy.ports.voice;
    const controlPort = spy.ports.control;
    return {
      done,
      voicePort,
      controlPort,
      clock,
      async stop() {
        halt();
        return await withTimeout(done, 3_000, 'runVoiceServer 没有退出');
      },
    };
  } catch (error) {
    halt();
    await withTimeout(done.then(() => undefined), 3_000, 'runVoiceServer 没有退出')
      .catch(() => undefined);
    throw error;
  } finally {
    spy.restore();
  }
}

async function openClient(port: number): Promise<V2Client> {
  const client = await V2Client.connect(port);
  client.sendHello();
  await waitFor('Welcome', () => client.welcome, 1_000);
  return client;
}

interface SessionUpdate {
  readonly type: string;
  readonly session?: {
    readonly instructions?: string;
    readonly input_audio_transcription?: {
      readonly model?: string;
      readonly language?: string;
      readonly corpus?: { readonly text?: string };
    };
  };
}

function sessionUpdateOf(socket: FakeSocket): SessionUpdate {
  const found = socket.sent.find((msg) => msg.type === 'session.update');
  if (found === undefined) {
    throw new Error('没有 session.update');
  }
  return found as SessionUpdate;
}

/** 发送 `played` 后按 `VirtualClock.nextDue()` 逐个到期点推进，直到后台汇报发起 `response.create`。 */
async function advanceToBackgroundReport(
  client: V2Client,
  clock: StepClock,
  socket: FakeSocket,
  targetCreates: number,
  label: string,
): Promise<void> {
  const budgetUntil = clock.now() + 2_000;
  client.sendPlayed();
  // 每次仅推进到 `VirtualClock` 的下一个到期点，不依赖任何魔法毫秒阈值；
  // 若当前暂无到期定时器（如在等 TCP `played` 或后台 `dsh` 完成），由事件脉冲唤醒后再推进。
  for (let step = 0; step < 30 && socket.count('response.create') < targetCreates; step += 1) {
    await waitFor(
      `${label} 下一个虚拟定时或后台汇报`,
      () => socket.count('response.create') >= targetCreates || clock.nextDue(budgetUntil) !== null,
      1_500,
    );
    if (socket.count('response.create') >= targetCreates) {
      break;
    }
    const due = clock.nextDue(budgetUntil);
    if (due === null) {
      break;
    }
    await clock.advanceTo(due);
    await nextTask();
  }
  assert.ok(
    socket.count('response.create') >= targetCreates,
    `${label}：2 s 虚拟预算内后台汇报仍未发起 response.create`,
  );
}

/**
 * 一句要查外部信息的话：垫音走假 WS，dsh 的结论再从同一条 WS 念出来。
 * `response.create` 按进入本函数时的计数再加两笔（用户轮 + 汇报）。
 */
async function liveDelegatedTurn(
  stt: ScriptedStt,
  socket: FakeSocket,
  client: V2Client,
  text: string,
  lead: Buffer,
  report: Buffer,
  speech: string,
  clock: StepClock,
): Promise<void> {
  client.sendPcm(SILENCE);
  const creates = socket.count('response.create');
  const user = fulfillUserTurn(socket, client, lead, () => {
    socket.message({
      type: 'response.function_call_arguments.done',
      arguments: JSON.stringify({ request: text, reason: '需要外部信息' }),
    });
  });
  const background = (async () => {
    await waitFor(
      `${text} 后台 response.create`,
      () => socket.count('response.create') >= creates + 2,
      2_500,
    );
    await waitFor(`${text} 汇报提示`, () => socket.textIncludes(speech), 1_000);
    socket.message({ type: 'response.audio_transcript.delta', delta: speech });
    socket.message({ type: 'response.audio.delta', delta: report.toString('base64') });
    await waitFor(`${text} 汇报 PCM`, () => client.hasBytes(report), 1_500);
    socket.message({ type: 'response.done', response: { status: 'completed' } });
  })();
  await userSays(stt, client, text, clock);
  await user;
  await advanceToBackgroundReport(client, clock, socket, creates + 2, text);
  await background;
}

/** 等真封段发出 response.create，再回音频；TCP 上看到字节之后才 response.done。 */
async function fulfillUserTurn(
  socket: FakeSocket,
  client: V2Client,
  audio: Buffer,
  beforeDone?: () => void,
): Promise<void> {
  const before = socket.count('response.create');
  await waitFor('response.create', () => socket.count('response.create') > before, 1_000);
  beforeDone?.();
  socket.message({ type: 'response.audio_transcript.delta', delta: '在呢。' });
  socket.message({ type: 'response.audio.delta', delta: audio.toString('base64') });
  const mark = client.audioBytes();
  await waitFor('下行 PCM', () => client.audioBytes() >= mark + audio.length, 1_500);
  socket.message({ type: 'response.done', response: { status: 'completed' } });
}

/** 发送 `played` 后推进虚拟时钟，让 `TurnRunner` 在估算下限之后由设备回执收口（远早于 5 s grace 上限）。 */
async function settlePlayed(
  client: V2Client,
  clock: StepClock,
  turns: Channel<void>,
  label: string,
): Promise<void> {
  let settled = false;
  const pending = turns.next().then(() => {
    settled = true;
    notify();
  });
  const startAt = clock.now();
  client.sendPlayed();
  for (let step = 0; step < 20 && !settled; step += 1) {
    await nextTask();
    if (!settled) {
      await clock.advance(50);
    }
  }
  await withTimeout(pending, 2_000, label);
  assert.ok(
    clock.now() - startAt <= 1_000,
    `${label}：应由 played 回执收口，不应拖到 5 s grace 超时`,
  );
}

describe('VoiceConnection 本地回环', { concurrency: false }, () => {
  test('级联：真上行出声，电量与佩戴进 dsh 注记，played 接进 TurnRunner', async () => {
    const stt = new ScriptedStt();
    const ttsTexts: string[] = [];
    // 第二轮的正式回答先扣住：回执先落地，断言在「第一轮已经结算」之后才做，
    // 不再靠 10 ms 轮询去和 0 ms 返回的正式回答赛跑。
    const gate = channel<void>();
    const turns = channel<void>();
    const dsh = makeDsh(async () => {
      await gate.next();
      return { text: '还剩百分之七十七。', speech: '还剩百分之七十七。' };
    });
    const session = await boot(wireCascade(dsh.agent, makeTts(ttsTexts), stt, {
      onForegroundTurnSettled: () => { turns.push(undefined); },
    }));
    try {
      session.client.sendEvent({ kind: 'power', percent: 77, charging: true });
      // 缺字段的后续帧被解析成 null，不许盖掉已经记下的电量 / 充电
      session.client.sendEvent({ kind: 'power' });
      session.client.sendEvent({ kind: 'presence', wearing: true });
      session.client.sendPcm(SILENCE);
      await userSays(stt, session.client, '你好呀', session.clock);
      await waitFor('级联下行', () => session.client.audioBytes() > 0, 1_500);
      assert.equal(dsh.calls.length, 0, '招呼走快车道，不应叫 dsh');
      assert.ok(ttsTexts.length > 0);
      // 第一轮真的回到 listening 才开第二轮；这是事件 + 虚拟时钟下限推进，不是固定 400 ms。
      await settlePlayed(session.client, session.clock, turns, '第一轮没有结算');
      const audioBeforeSecond = session.client.audioBytes();
      await userSays(stt, session.client, '帮我查一下电量', session.clock);
      await waitFor('dsh', () => dsh.calls.length === 1, 1_500);
      // 回执音频经同一条 TCP 到达：按 TCP 先进先出，若第一轮因 played 没接上而被第二句打断，
      // 那条 audio.stop 必然先于回执音频落进 client.calls；同时闸门扣着正式回答，不会提前顶掉回执。
      await waitFor('回执下行', () => session.client.audioBytes() > audioBeforeSecond, 1_500);
      const note = dsh.calls[0]?.note ?? '';
      assert.ok(note.includes('电量 77%'), note);
      assert.ok(note.includes('充电中'), note);
      assert.ok(note.includes('戴着'), note);
      assert.equal(session.client.countOp('audio.stop'), 0, 'played 没接上时第二句会打断');
      const audioBeforeAnswer = session.client.audioBytes();
      gate.push(undefined);
      await waitFor('dsh 正式回答下行', () => session.client.audioBytes() > audioBeforeAnswer, 1_500);
      await settlePlayed(session.client, session.clock, turns, '第二轮没有结算');
    } finally {
      gate.push(undefined);
      await session.stop();
    }
  });

  test('Live：封段后同一条假 WS 的 24 kHz PCM 下行，dsh 与 TTS 都不参与', async () => {
    const stt = new ScriptedStt();
    const ttsTexts: string[] = [];
    const dsh = makeDsh(async () => ({ text: '不该出现', speech: '不该出现' }));
    const box: { socket: FakeSocket | null } = { socket: null };
    const session = await boot(wireLive(
      dsh.agent,
      makeTts(ttsTexts),
      stt,
      () => {
        const created = new FakeSocket();
        box.socket = created;
        return created;
      },
    ));
    try {
      const socket = box.socket;
      if (socket === null) {
        throw new Error('omni socket 没建出来');
      }
      readyOmni(socket);
      session.client.sendPcm(SILENCE);
      const audio = Buffer.alloc(960, 0x11);
      const turn = fulfillUserTurn(socket, session.client, audio);
      await userSays(stt, session.client, '你好呀', session.clock);
      await turn;
      assert.ok(session.client.hasBytes(audio), '下行应是 omni 的 24 kHz PCM');
      assert.equal(dsh.calls.length, 0);
      assert.equal(ttsTexts.length, 0);
      assert.ok(socket.count('input_audio_buffer.commit') >= 1);
      assert.ok(socket.count('response.create') >= 1);
      session.client.sendPlayed();
    } finally {
      await session.stop();
    }
  });

  test('Live tool_call：先出垫音，空窗后同一条 WS 念后台结果，TTS 不参与', async () => {
    const stt = new ScriptedStt();
    const ttsTexts: string[] = [];
    const lead = Buffer.alloc(960, 0x33);
    const report = Buffer.alloc(960, 0x22);
    let leadSeen = false;
    let downlink: V2Client | null = null;
    const dshGate = channel<void>();
    const dsh = makeDsh(async () => {
      // 扣住 dsh 直到测试确认垫音已经经 TCP 到达；「返回时垫音已下行」
      // 由这个门保证，不再睡 80 ms 去赌。
      await dshGate.next();
      leadSeen = downlink?.hasBytes(lead) === true;
      return { text: '外面在下雨', speech: '外面在下雨' };
    });
    const box: { socket: FakeSocket | null } = { socket: null };
    const session = await boot(wireLive(
      dsh.agent,
      makeTts(ttsTexts),
      stt,
      () => {
        const created = new FakeSocket();
        box.socket = created;
        return created;
      },
    ));
    try {
      const socket = box.socket;
      if (socket === null) {
        throw new Error('omni socket 没建出来');
      }
      downlink = session.client;
      readyOmni(socket);
      session.client.sendPcm(SILENCE);
      const user = fulfillUserTurn(socket, session.client, lead, () => {
        socket.message({
          type: 'response.function_call_arguments.done',
          arguments: JSON.stringify({ request: '今天有什么新闻', reason: '需要外部信息' }),
        });
      });
      const background = (async () => {
        await waitFor(
          '后台 response.create',
          () => socket.count('response.create') >= 2,
          2_500,
        );
        await waitFor('汇报提示', () => socket.textIncludes('外面在下雨'), 1_000);
        socket.message({ type: 'response.audio_transcript.delta', delta: '下雨了。' });
        socket.message({ type: 'response.audio.delta', delta: report.toString('base64') });
        await waitFor('汇报 PCM', () => session.client.hasBytes(report), 1_500);
        socket.message({ type: 'response.done', response: { status: 'completed' } });
      })();
      await userSays(stt, session.client, '今天有什么新闻', session.clock);
      await user;
      assert.ok(session.client.hasBytes(lead));
      dshGate.push(undefined);
      await advanceToBackgroundReport(session.client, session.clock, socket, 2, 'Live tool_call');
      await background;
      assert.equal(leadSeen, true, '垫音应在 dsh 返回前已经下行');
      assert.equal(dsh.calls.length, 1);
      assert.ok(dsh.calls[0]?.text.includes('今天有什么新闻'));
      assert.equal(ttsTexts.length, 0);
    } finally {
      dshGate.push(undefined);
      await session.stop();
    }
  });

  test('插话：开轮前的 commitSeq 不发 audio.stop，新的 partial 立刻停播', { timeout: 10_000 }, async () => {
    const stt = new ScriptedStt();
    const ttsTexts: string[] = [];
    const dsh = makeDsh(async () => ({ text: '在呀。', speech: '在呀。' }));
    const held = makeHeldTts(ttsTexts);
    const session = await boot(wireCascade(dsh.agent, held.tts, stt));
    try {
      session.client.sendPcm(SILENCE);
      await userSays(stt, session.client, '你好呀', session.clock);
      await waitFor('正在出声', () => session.client.audioBytes() > 0, 1_500);
      const base = stt.seq;
      stt.injectSentence('旧残片', 1, base);
      // 让 in-band 的异步判定跑完：两个宏任务边界，不读墙钟。
      await nextTask();
      await nextTask();
      assert.equal(session.client.countOp('audio.stop'), 0);
      await session.clock.advance(20);
      stt.lastFeedBytes = 0;
      for (let i = 0; i < 4; i += 1) {
        session.client.sendPcm(LOUD);
      }
      session.client.sendPcm(loudPcm(642));
      // 标记帧进门之后再注入 partial，插话判据不再靠「等 30 ms 大概到了」。
      await waitFor('新语音进门', () => stt.lastFeedBytes === 642, 1_000);
      assert.equal(session.client.countOp('audio.stop'), 0, '开轮前的旧残片不许触发停播');
      stt.injectPartial('等一下', nextCommitSeq(base));
      await waitFor('audio.stop', () => session.client.countOp('audio.stop') >= 1, 500);
    } finally {
      held.releaseAll();
      await session.stop();
    }
  });

  test('ToolControl：/capabilities、/say 下行、/end_session 收尾', async () => {
    const stt = new ScriptedStt();
    const ttsTexts: string[] = [];
    const turns = channel<void>();
    const dsh = makeDsh(async () => ({ text: '在呀。', speech: '在呀。' }));
    const session = await boot(wireCascade(dsh.agent, makeTts(ttsTexts), stt, {
      onForegroundTurnSettled: () => { turns.push(undefined); },
    }));
    try {
      session.client.sendPcm(SILENCE);
      const caps = await httpText(session.controlPort, 'GET', '/capabilities');
      assert.equal(caps.status, 200);
      assert.deepEqual(JSON.parse(caps.body), CAPS);
      const say = await httpText(session.controlPort, 'POST', '/say', '你好呀');
      assert.equal(say.status, 200);
      await waitFor('/say 下行', () => session.client.audioBytes() > 0, 1_500);
      // 说完再收尾：等这一问真的结算，不睡 300 ms 猜它播完了。
      await settlePlayed(session.client, session.clock, turns, '/say 没有结算');
      const end = await httpText(session.controlPort, 'POST', '/end_session');
      assert.equal(end.status, 200);
      await waitFor('session.end', () => session.client.countOp('session.end') >= 1, 1_500);
      await waitFor('连接关闭', () => session.client.closed, 1_500);
      assert.equal(session.client.controls.includes('end_session'), false, '不再下发已退役的 Control: end_session');
      assert.ok(session.client.countOp('listen.stop') >= 1);
      const code = await session.stop();
      assert.equal(code, 0);
    } finally {
      await session.stop();
    }
  });

  test('Live：值得记住的话立刻答，dsh 静默写入且不再播报', async () => {
    const stt = new ScriptedStt();
    const ttsTexts: string[] = [];
    const line = '我最喜欢吃辣椒炒肉';
    const memoryDone = channel<void>();
    const dsh = makeDsh(async (text) => {
      const reply = { text, speech: text };
      memoryDone.push(undefined);
      return reply;
    });
    const box: { socket: FakeSocket | null } = { socket: null };
    const session = await boot(wireLive(
      dsh.agent,
      makeTts(ttsTexts),
      stt,
      () => {
        const created = new FakeSocket();
        box.socket = created;
        return created;
      },
    ));
    try {
      const socket = box.socket;
      if (socket === null) {
        throw new Error('omni socket 没建出来');
      }
      readyOmni(socket);
      session.client.sendPcm(SILENCE);
      const audio = Buffer.alloc(960, 0x44);
      const turn = fulfillUserTurn(socket, session.client, audio);
      await userSays(stt, session.client, line, session.clock);
      await turn;
      session.client.sendPlayed();
      const heard = session.client.audioBytes();
      await waitFor('dsh 静默写入', () => dsh.calls.length === 1, 1_500);
      // 等后台 dsh 真的返回，推进虚拟时间越过 800 ms 播报静默空窗再断言零音频与零开麦，
      // 防止误入队的后台播报因虚拟时钟冻结而未被触发。
      await withTimeout(memoryDone.next(), 5_000, 'dsh 静默写入没有返回');
      await session.clock.advance(1_500);
      await nextTask();
      await nextTask();
      assert.equal(dsh.calls.length, 1);
      assert.equal(dsh.calls[0]?.text, line);
      assert.equal(ttsTexts.length, 0);
      assert.equal(session.client.audioBytes(), heard);
      assert.equal(session.client.countOp('listen.start'), 0);
    } finally {
      await session.stop();
    }
  });

  test('Live：session.update 带上日期、长期记忆和 ASR 热词', async () => {
    const stt = new ScriptedStt();
    const ttsTexts: string[] = [];
    const dsh = makeDsh(async () => ({ text: '不该出现', speech: '不该出现' }));
    const dateLine = '当前日期：2026年11月24日 星期二（北京时间）';
    let memoryReads = 0;
    let clockReads = 0;
    const box: { socket: FakeSocket | null } = { socket: null };
    const session = await boot(wireLive(
      dsh.agent,
      makeTts(ttsTexts),
      stt,
      () => {
        const created = new FakeSocket();
        box.socket = created;
        return created;
      },
      {
        memoryContext: () => {
          memoryReads += 1;
          return '对花生过敏';
        },
        clockContext: () => {
          clockReads += 1;
          return dateLine;
        },
        asrCorpusText: '眼镜',
        asrLanguage: 'zh',
      },
    ));
    try {
      const socket = box.socket;
      if (socket === null) {
        throw new Error('omni socket 没建出来');
      }
      assert.equal(memoryReads, 1, '记忆函数在构造影子时调用一次');
      assert.equal(clockReads, 0, '日期函数要留给 session.update');
      readyOmni(socket);
      assert.equal(memoryReads, 1);
      assert.equal(clockReads, 1);
      const update = sessionUpdateOf(socket);
      const instructions = update.session?.instructions ?? '';
      assert.ok(instructions.includes('【当前日期参考】'), instructions);
      assert.ok(instructions.includes(dateLine), instructions);
      assert.ok(instructions.includes('【关于哥的已知长期记忆（仅供如实回答，不要主动复述）】'), instructions);
      assert.ok(instructions.includes('对花生过敏'), instructions);
      assert.deepEqual(update.session?.input_audio_transcription, {
        model: 'qwen3-asr-flash-realtime',
        language: 'zh',
        corpus: { text: '眼镜' },
      });
      assert.equal(ttsTexts.length, 0);
      assert.equal(dsh.calls.length, 0);
    } finally {
      await session.stop();
    }
  });

  test('Live：重连后 turn=1 的委派不被上一条连接的 byTurn 吞掉', { timeout: 20_000 }, async () => {
    const stt = new ScriptedStt();
    const ttsTexts: string[] = [];
    const dsh = makeDsh(async (text) => {
      if (text.includes('股价')) {
        return { text: '股价是一百', speech: '股价是一百' };
      }
      return { text: '外面在下雨', speech: '外面在下雨' };
    });
    const sockets: FakeSocket[] = [];
    const idle = channel<void>();
    const options = wireLive(
      dsh.agent,
      makeTts(ttsTexts),
      stt,
      () => {
        const created = new FakeSocket();
        sockets.push(created);
        return created;
      },
    );
    const session = await bootServing({
      ...options,
      onUiEvent: (event: PetUiEvent) => {
        if (event.type === 'phase' && event.phase === 'idle') {
          idle.push(undefined);
        }
      },
    });
    let second: V2Client | null = null;
    try {
      const first = await openClient(session.voicePort);
      const socket1 = sockets[0];
      if (socket1 === undefined) {
        throw new Error('omni socket 没建出来');
      }
      readyOmni(socket1);
      await liveDelegatedTurn(
        stt,
        socket1,
        first,
        '今天天气怎么样',
        Buffer.alloc(960, 0x33),
        Buffer.alloc(960, 0x22),
        '外面在下雨',
        session.clock,
      );
      const afterFirst = dsh.calls.length;
      assert.ok(afterFirst >= 1);
      assert.ok(dsh.calls.some((call) => call.text.includes('今天天气怎么样')));

      first.socket.destroy();
      await waitFor('第一条断开', () => first.closed, 1_000);
      // `onClose` 最后才发 phase idle；收到它时控制口 handlers 已摘成 503。
      await withTimeout(idle.next(), 5_000, '旧连接没有发出 idle');
      const caps = await httpText(session.controlPort, 'GET', '/capabilities');
      assert.equal(caps.status, 503, '旧连接收尾要把控制口摘成 503');

      second = await openClient(session.voicePort);
      assert.equal(sockets.length, 2, '重连要新建一条 omni 连接');
      const socket2 = sockets[1];
      if (socket2 === undefined) {
        throw new Error('重连后 omni socket 没建出来');
      }
      readyOmni(socket2);
      await liveDelegatedTurn(
        stt,
        socket2,
        second,
        '今天股价多少',
        Buffer.alloc(960, 0x55),
        Buffer.alloc(960, 0x66),
        '股价是一百',
        session.clock,
      );
      const secondCalls = dsh.calls.slice(afterFirst);
      assert.ok(secondCalls.length >= 1, '第二条连接的 turn=1 必须再叫一次 dsh');
      assert.ok(secondCalls.some((call) => call.text.includes('今天股价多少')));
      assert.ok(second.hasBytes(Buffer.alloc(960, 0x66)));
      assert.equal(ttsTexts.length, 0);
    } finally {
      second?.socket.destroy();
      await session.stop();
    }
  });
});
