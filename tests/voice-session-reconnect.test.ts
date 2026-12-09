/**
 * 连接接管的所有权语义（Wave 3-B）。
 *
 * 要钉住的是**弱网重连**那条路径上三个静默失效：
 *
 * 1. 新连接接管之后，旧连接的迟到 `onClose()` **不许**去清共享槽
 *    （`attachAudioLane` / `setAnnouncer` / `setTaskReporter` / `setAudit` /
 *    `ToolControl` / 回执钩子）。
 *    清掉的后果是「重连之后它不主动说话、不播报、MCP 拍照 503」，而且一条日志都没有。
 * 2. 控制口是**服务级**的：一条连接建一个会在重连时 `EADDRINUSE`，旧 server 还会
 *    把 MCP 的请求路由给已经死掉的连接。
 * 3. `DialogRuntime.dispose()` 摘回执钩子要看所有权（`isActiveOwner`）。
 *
 * 第 1 条直接驱动两条 `VoiceConnection`（不起真 socket，`conn.end()` 与对端断开
 * 在现实中本来就是异步的，测试里手动触发那一次迟到的 `onClose`）；
 * 第 2 条跑真的 `runVoiceServer`（单连接模式：连接一断监听就收尾，端口必须能复用）。
 *
 * 时间只用 `VirtualClock` / `t.mock.timers` 推进；等麦、等 end、等端口都走事件
 * 或 Promise 屏障，不靠固定毫秒的 sleep。
 */
import assert from 'node:assert/strict';
import { connect, createServer, type Socket } from 'node:net';
import { test } from 'node:test';

import { SystemClock } from '../src/app/clock.ts';
import { DialogRuntime } from '../src/app/dialog.ts';
import { type DeviceCapabilities, type DeviceLink } from '../src/devices/index.ts';
import { mustLink } from './capabilities.ts';
import type { DialogState } from '../src/dialog-fsm.ts';
import { UpstreamFrameType } from '../src/frame.ts';
import { VirtualClock } from '../src/pet/sim/clock.ts';
import {
  cannedStt,
  silentTts,
  type AgentProvider,
  type AgentReplyView,
  type TtsProvider,
} from '../src/providers.ts';
import { startToolControl } from '../src/tool-control.ts';
import type { Connection, ConnectionHandlers, DownlinkSink } from '../src/transport.ts';
import {
  assemblerSilenceFromGate,
  mergePowerReading,
  runVoiceServer,
  VoiceConnection,
  type VoiceService,
  type VoiceSessionOptions,
} from '../src/voice-session.ts';

// ---------------------------------------------------------------- 通用桩件

/** 1 ms 的音频（24 kHz、16 bit）—— 只要够触发合成，不占真实时间 */
const TINY_PCM = Buffer.alloc(48, 1);

const TTS: TtsProvider = {
  name: 'fake',
  sampleRate: 24_000,
  async* synthesize() { yield TINY_PCM; },
};

const DOWNLINK: DownlinkSink = { sendAudio: () => {}, sendControl: () => {} };

const BASE_CAPS: DeviceCapabilities = {
  audioIn: 'pcm16',
  capture: {},
  presence: false,
  power: false,
  summon: false,
  listenStart: false,
  played: false,
  ignorePhrases: [],
};

/** A：只有「看一眼」；B：多了高清与电量。两者的 `/capabilities` 能分辨是谁在接管 */
const CAPS_A: DeviceCapabilities = {
  audioIn: 'pcm16',
  capture: { glance: { needsUser: false } },
  presence: false,
  power: false,
  summon: false,
  listenStart: false,
  played: false,
  ignorePhrases: [],
};

const CAPS_B: DeviceCapabilities = {
  ...CAPS_A,
  capture: { glance: { needsUser: false }, detail: { needsUser: true } },
  power: true,
};

function makeOptions(agent: AgentProvider, clock?: VirtualClock): VoiceSessionOptions {
  return {
    port: 0,
    host: '127.0.0.1',
    ffmpegPath: 'ffmpeg',
    agent,
    stt: cannedStt(),
    tts: silentTts(24_000),
    gate: { thresholdDbfs: -40, holdMs: 200, prerollMs: 100 },
    playbackTailMs: 0,
    archiveDir: '',
    archiveMaxMb: 1,
    archiveKeep: 1,
    photoDir: '',
    controlPort: 0,
    photoTimeoutMs: 5_000,
    imageQuestion: '这张图里有什么？',
    ...(clock === undefined ? {} : { clock }),
  };
}

interface FakeConnection {
  readonly conn: Connection;
  /** 模拟对端断开 —— 触发 `VoiceConnection.onClose` */
  readonly close: () => void;
  /** 这条连接被主动 `end()` 过几次 */
  readonly ended: () => number;
  /** v2 `Call` 帧（JSON） */
  readonly calls: Array<Record<string, unknown>>;
  /** 控制串 */
  readonly controls: string[];
  /** 把一帧交给已经 bind 的业务回调 */
  readonly frame: (type: number, payload: Buffer) => void;
  /** 等到下一次真的发出 `op`（事件屏障，不轮询） */
  readonly nextCall: (op: string) => Promise<void>;
  /** 等到连接真的被 `end()`（事件屏障，不轮询） */
  readonly nextEnd: () => Promise<void>;
}

/** 业务层只碰 `Connection` 的这几个成员，所以假连接只要把它们演对 */
function fakeConnection(remote: string): FakeConnection {
  let handlers: ConnectionHandlers | null = null;
  let ended = 0;
  const calls: Array<Record<string, unknown>> = [];
  const controls: string[] = [];
  const callWaiters = new Map<string, Array<() => void>>();
  const endWaiters: Array<() => void> = [];
  const conn = {
    remote,
    isClosed: false,
    bind: (next: ConnectionHandlers) => { handlers = next; },
    sendAudio: () => {},
    sendControl: (text: string) => { controls.push(text); },
    sendCall: (json: string) => {
      const call = JSON.parse(json) as Record<string, unknown>;
      calls.push(call);
      const op = typeof call['op'] === 'string' ? call['op'] : '';
      const waiters = callWaiters.get(op);
      if (waiters !== undefined) {
        callWaiters.delete(op);
        for (const resolve of waiters) {
          resolve();
        }
      }
    },
    sendWelcome: () => {},
    end: () => {
      ended += 1;
      for (const resolve of endWaiters.splice(0)) {
        resolve();
      }
    },
  } as unknown as Connection;
  return {
    conn,
    close: () => { handlers?.onClose('socket closed'); },
    ended: () => ended,
    calls,
    controls,
    frame: (type, payload) => { handlers?.onFrame(type, payload); },
    nextCall: (op) => new Promise<void>((resolve) => {
      // 只等「注册之后」的那一次：测试都在触发动作之前注册。
      const waiters = callWaiters.get(op) ?? [];
      waiters.push(resolve);
      callWaiters.set(op, waiters);
    }),
    nextEnd: () => (ended > 0
      ? Promise.resolve()
      : new Promise<void>((resolve) => { endWaiters.push(resolve); })),
  };
}

/**
 * 记下所有**共享槽**上的动作。
 *
 * 断言方式是「旧连接收尾期间这条日志必须没有新增」—— 而不是看槽里最后的值：
 * 后者会被新连接后来居上覆盖，看不出「旧连接摘过一次」。
 */
function fakeAgent(): {
  readonly agent: AgentProvider;
  readonly log: string[];
  /** 等到第 `count` 条连接真的 `start()`（`setAnnouncer` 是它的同步标记），超时快失败。 */
  readonly waitForStart: (count?: number, timeoutMs?: number) => Promise<void>;
} {
  const log: string[] = [];
  let starts = 0;
  const startWaiters: Array<{ readonly count: number; readonly resolve: () => void }> = [];
  const noteStart = (): void => {
    starts += 1;
    for (let i = startWaiters.length - 1; i >= 0; i -= 1) {
      const waiter = startWaiters[i];
      if (waiter !== undefined && waiter.count <= starts) {
        startWaiters.splice(i, 1);
        waiter.resolve();
      }
    }
  };
  const agent: AgentProvider = {
    name: 'fake',
    reply: async (): Promise<AgentReplyView> => ({ text: '嗯。', speech: '嗯。' }),
    attachAudioLane: (lane) => { log.push(lane === null ? 'lane:null' : 'lane:set'); },
    setAnnouncer: (cb) => {
      log.push(cb === null ? 'announcer:null' : 'announcer:set');
      if (cb !== null) {
        noteStart();
      }
    },
    setDelegateHook: (cb) => { log.push(cb === null ? 'hook:null' : 'hook:set'); },
  };
  return {
    agent,
    log,
    waitForStart: (count = 1, timeoutMs = 3_000) => {
      if (starts >= count) {
        return Promise.resolve();
      }
      return new Promise<void>((resolve, reject) => {
        const entry = {
          count,
          resolve: () => {
            clearTimeout(timer);
            resolve();
          },
        };
        const timer = setTimeout(() => {
          const idx = startWaiters.indexOf(entry);
          if (idx >= 0) startWaiters.splice(idx, 1);
          reject(new Error(`等待第 ${count} 次连接启动超时（当前 ${starts}）`));
        }, timeoutMs);
        timer.unref?.();
        startWaiters.push(entry);
      });
    },
  };
}

type AuditSink = (name: string, data: Record<string, unknown>) => void;

/**
 * 审计槽：与 `main.ts` 的 `createAuditSlot` 同一套令牌语义。
 *
 * 单测里必须**照抄这条语义**，不然「旧连接带令牌摘自己」这个改动就测不出来 ——
 * 无脑清空的那种槽会让断言碰巧通过，也碰巧在线上丢事件。
 */
function fakeAudit(): {
  readonly set: NonNullable<VoiceSessionOptions['setAudit']>;
  readonly current: () => AuditSink | null;
} {
  let current: AuditSink | null = null;
  return {
    set: (sink, expected) => {
      if (sink === null && expected !== undefined) {
        if (current === expected) {
          current = null;
        }
        return;
      }
      current = sink;
    },
    current: () => current,
  };
}

async function capabilitiesAt(port: number): Promise<Record<string, unknown> | null> {
  try {
    const res = await fetch(`http://127.0.0.1:${port}/capabilities`);
    if (!res.ok) {
      return null;
    }
    return await res.json() as Record<string, unknown>;
  } catch {
    // 端口还没起来 / 已经关了：都算「读不到」
    return null;
  }
}

/** 让出一个宏任务：给监听 / 解码这类 I/O 回调一个确定的推进边界。 */
function nextTask(): Promise<void> {
  return new Promise((resolve) => { setImmediate(resolve); });
}

/**
 * 等控制口真的在监听。
 *
 * `ToolControl.port` 读的是 `server.address()`，传 0 时在 `listening` 之前拿到的是
 * `null` → 回落成 0。`listen(0)` 的 `listening` 在 nextTick 发出，所以让出一个
 * 宏任务即可；这里不按毫秒数猜。
 */
async function listeningPort(control: { readonly port: number }): Promise<number> {
  await nextTask();
  if (control.port === 0) {
    throw new Error('控制口没有开始监听');
  }
  return control.port;
}

// ---------------------------------------------------------------- 1. 接管与所有权

test('新连接接管：旧连接的迟到收尾不许清掉新连接的车道 / 播报 / 审计 / 控制口', async () => {
  const { agent, log } = fakeAgent();
  const audit = fakeAudit();
  const control = startToolControl({ port: 0, photoTimeoutMs: 1_000, handlers: null });
  const controlPort = await listeningPort(control);
  const service: VoiceService = { control, activeSlot: { current: null } };
  const options: VoiceSessionOptions = { ...makeOptions(agent), setAudit: audit.set };
  const linkA = mustLink({ proto: 2, deviceId: 'dev-a', capabilities: CAPS_A });
  const linkB = mustLink({ proto: 2, deviceId: 'dev-b', capabilities: CAPS_B });
  const a = fakeConnection('dev-a:1');
  const b = fakeConnection('dev-b:1');
  try {
    // 第一条连接：与 `handshake` 同一套动作（建连接 → 占槽 → start）
    const connA = new VoiceConnection(a.conn, options, linkA, service);
    service.activeSlot.current = connA;
    connA.start();
    assert.deepEqual(await capabilitiesAt(controlPort), CAPS_A);
    const sinkA = audit.current();
    assert.ok(sinkA !== null, '连上时审计出口应当挂到这条连接的档案上');

    // 第二条连接接管（`handshake` 里那三行的等价形态）
    const connB = new VoiceConnection(b.conn, options, linkB, service);
    const previous = service.activeSlot.current;
    assert.equal(previous, connA, '槽里应当还是第一条连接');
    previous?.evict();
    service.activeSlot.current = connB;
    connB.start();

    assert.equal(a.ended(), 1, '新连接接管时旧连接必须被主动断开');
    assert.equal(b.ended(), 0, '新连接自己不该被断');
    assert.deepEqual(await capabilitiesAt(controlPort), CAPS_B, '控制口应当已经切到新连接');
    const sinkB = audit.current();
    assert.notEqual(sinkB, sinkA, '审计出口应当换成新连接那一份');

    // 旧连接的**迟到**收尾：线上这是常态（弱网重连时旧 socket 往往后关）
    const before = log.length;
    a.close();
    assert.equal(
      log.slice(before).length,
      0,
      '旧连接不许摘共享槽：车道 / 播报器 / 回执钩子都归新连接',
    );
    assert.equal(audit.current(), sinkB, '旧连接不许把新连接的审计出口摘掉');
    assert.deepEqual(
      await capabilitiesAt(controlPort),
      CAPS_B,
      '旧连接不许清掉新连接的控制口 handlers',
    );
    assert.equal(service.activeSlot.current, connB, '旧连接不许清空活跃槽');

    // 当前那条正常收尾：三个共享槽都要摘回 null，控制口回落到「没有设备」
    // （顺序不钉：`app.dispose()` 会顺带把回执钩子摘掉，它排在播报器之前）
    b.close();
    assert.deepEqual(
      log.slice(before).sort(),
      ['announcer:null', 'hook:null', 'lane:null'],
      '当前连接收尾时三个共享槽都要摘',
    );
    assert.equal(audit.current(), null, '当前连接收尾要摘掉自己的审计出口');
    assert.equal(await capabilitiesAt(controlPort), null, '没有设备时控制口应当回 503');
    assert.equal(service.activeSlot.current, null, '收尾之后活跃槽应当是空的');
  } finally {
    control.close();
  }
});

// ---------------------------------------------------------------- 2. 服务级控制口

/** 挑一个当前没人用的端口，然后放掉 */
async function freePort(): Promise<number> {
  return await new Promise<number>((resolve, reject) => {
    const probe = createServer();
    probe.on('error', reject);
    probe.listen(0, '127.0.0.1', () => {
      const addr = probe.address();
      const port = typeof addr === 'object' && addr !== null ? addr.port : 0;
      probe.close(() => { resolve(port); });
    });
  });
}

/** 这个端口现在能不能绑上 —— 能绑说明监听真的收了 */
async function isFree(port: number): Promise<boolean> {
  return await new Promise<boolean>((resolve) => {
    const probe = createServer();
    probe.on('error', () => { resolve(false); });
    probe.listen(port, '127.0.0.1', () => { probe.close(() => { resolve(true); }); });
  });
}

function helloFrame(deviceId: string, caps: DeviceCapabilities): Buffer {
  const payload = Buffer.from(JSON.stringify({ proto: 2, deviceId, capabilities: caps }), 'utf8');
  const header = Buffer.alloc(5);
  header[0] = UpstreamFrameType.Hello;
  header.writeUInt32LE(payload.length, 1);
  return Buffer.concat([header, payload]);
}

async function connectClient(port: number, hello: Buffer): Promise<Socket> {
  const socket = connect(port, '127.0.0.1');
  await new Promise<void>((resolve, reject) => {
    socket.once('connect', () => { resolve(); });
    socket.once('error', reject);
  });
  socket.write(hello);
  return socket;
}

test('服务级控制口：两条连接先后连入不重开端口，收尾后端口释放', async () => {
  const voicePort = await freePort();
  const controlPort = await freePort();
  const { agent, waitForStart } = fakeAgent();
  const base = makeOptions(agent);
  const logged: string[] = [];
  const realLog = console.log;
  let client1: Socket | null = null;
  let client2: Socket | null = null;

  console.log = (...args: unknown[]) => { logged.push(args.map((arg) => String(arg)).join(' ')); };
  try {
    // 第一段连接
    const first = runVoiceServer({ ...base, port: voicePort, controlPort, serve: false });
    client1 = await connectClient(voicePort, helloFrame('dev-1', CAPS_A));
    // `start()` 在握手回调里同步完成并绑定控制口 handlers。
    await waitForStart(1);
    assert.deepEqual(
      await capabilitiesAt(controlPort),
      CAPS_A,
      '连接建立后，服务级控制口应当能读到这台设备的能力',
    );
    client1.end();
    assert.equal(await first, 0, '单连接模式下断开就应当收尾');

    // `runVoiceServer` 的 `finally` 必须把控制口一起关掉：端口不释放，
    // 下一次连接 / 下一次启动就 EADDRINUSE（这正是「每条连接建一个」的老毛病）
    await nextTask();
    assert.ok(await isFree(controlPort), '控制口没有被释放');
    assert.ok(await isFree(voicePort), '监听口没有被释放');

    // 第二段连接：同一对端口还能起来，说明上一轮真的收干净了
    const second = runVoiceServer({ ...base, port: voicePort, controlPort, serve: false });
    client2 = await connectClient(voicePort, helloFrame('dev-2', CAPS_B));
    await waitForStart(2);
    assert.deepEqual(
      await capabilitiesAt(controlPort),
      CAPS_B,
      '第二条连接的控制口必须是新起的那个（旧 server 没关就绑不上，读到的会是 null）',
    );
    client2.end();
    assert.equal(await second, 0);
    assert.ok(
      !logged.join('\n').includes('EADDRINUSE'),
      `控制口不该 EADDRINUSE：\n${logged.join('\n')}`,
    );
  } finally {
    client1?.destroy();
    client2?.destroy();
    console.log = realLog;
  }
});

// ---------------------------------------------------------------- 3. DialogRuntime.dispose

function dialogRuntime(
  agent: AgentProvider,
  overrides: { isActiveOwner?: () => boolean; onDialogState?: (state: DialogState) => void } = {},
): DialogRuntime {
  return new DialogRuntime({
    clock: new SystemClock(),
    caps: BASE_CAPS,
    agent,
    tts: TTS,
    downlink: DOWNLINK,
    imageQuestion: '',
    photoDir: '',
    photoTimeoutMs: 1_000,
    confirmTimeoutMs: 1_000,
    playbackTailMs: 0,
    ...(overrides.isActiveOwner === undefined ? {} : { isActiveOwner: overrides.isActiveOwner }),
    env: {
      call: () => true,
      assemble: () => {},
      end: () => {},
      ...(overrides.onDialogState === undefined ? {} : { onDialogState: overrides.onDialogState }),
    },
    log: () => {},
  });
}

test('DialogRuntime.dispose 只摘自己的回执钩子', () => {
  const hooks: unknown[] = [];
  const agent: AgentProvider = {
    name: 'fake',
    reply: async (): Promise<AgentReplyView> => ({ text: '', speech: '' }),
    setDelegateHook: (cb) => { hooks.push(cb); },
  };

  const stale = dialogRuntime(agent, { isActiveOwner: () => false });
  assert.equal(typeof hooks.at(-1), 'function', '构造时应当把回执钩子挂到 agent 上');
  stale.dispose();
  assert.equal(typeof hooks.at(-1), 'function', '不是当前所有者 → 旧连接的 dispose 不许摘别人的钩子');
  assert.equal(hooks.length, 1, '旧连接的 dispose 不该再碰 agent 上的钩子');

  const owner = dialogRuntime(agent);
  assert.equal(typeof hooks.at(-1), 'function', '新连接构造时应当重新挂上自己的钩子');
  owner.dispose();
  assert.equal(hooks.at(-1), null, '自己是当前所有者 → dispose 必须把钩子摘掉');
});

test('重连接管：旧连接的迟到收尾不许清掉新连接的 setTaskReporter', async () => {
  const log: string[] = [];
  let reporter: unknown = null;
  const agent: AgentProvider = {
    name: 'fake',
    reply: async (): Promise<AgentReplyView> => ({ text: '嗯。', speech: '嗯。' }),
    attachAudioLane: (lane) => { log.push(lane === null ? 'lane:null' : 'lane:set'); },
    setAnnouncer: (cb) => { log.push(cb === null ? 'announcer:null' : 'announcer:set'); },
    setDelegateHook: (cb) => { log.push(cb === null ? 'hook:null' : 'hook:set'); },
    setTaskReporter: (cb) => {
      reporter = cb;
      log.push(cb === null ? 'reporter:null' : 'reporter:set');
    },
  };
  const control = startToolControl({ port: 0, photoTimeoutMs: 1_000, handlers: null });
  await listeningPort(control);
  const service: VoiceService = { control, activeSlot: { current: null } };
  const options = makeOptions(agent);
  const linkA = mustLink({ proto: 2, deviceId: 'dev-a', capabilities: CAPS_A });
  const linkB = mustLink({ proto: 2, deviceId: 'dev-b', capabilities: CAPS_B });
  const a = fakeConnection('dev-a:1');
  const b = fakeConnection('dev-b:1');
  try {
    const connA = new VoiceConnection(a.conn, options, linkA, service);
    service.activeSlot.current = connA;
    connA.start();
    const reporterA = reporter;
    assert.equal(typeof reporterA, 'function', '第一条连接应当挂上自己的 setTaskReporter');

    const connB = new VoiceConnection(b.conn, options, linkB, service);
    service.activeSlot.current?.evict();
    service.activeSlot.current = connB;
    connB.start();
    const reporterB = reporter;
    assert.equal(typeof reporterB, 'function', '新连接应当换上自己的 setTaskReporter');
    assert.notEqual(reporterB, reporterA, '两条连接的 reporter 不能是同一个闭包');

    const before = log.length;
    a.close();
    assert.equal(reporter, reporterB, '旧连接的迟到收尾不许把新连接的 setTaskReporter 清成 null');
    assert.equal(log.slice(before).length, 0, '旧连接不许再写车道 / 播报器 / 回执钩子 / setTaskReporter');
    assert.equal(service.activeSlot.current, connB, '旧连接不许清空活跃槽');

    b.close();
    assert.equal(reporter, null, '当前连接收尾要摘掉自己的 setTaskReporter');
    assert.ok(
      log.slice(before).includes('reporter:null'),
      '当前连接收尾应当调用 setTaskReporter(null)',
    );
  } finally {
    control.close();
  }
});

test('cascade 只读影子：pipelineMode=cascade 且 serve=off 时不得把探针挂到 agent', async () => {
  const lanes: unknown[] = [];
  const agent: AgentProvider = {
    name: 'fake',
    reply: async (): Promise<AgentReplyView> => ({ text: '', speech: '' }),
    attachAudioLane: (lane) => { lanes.push(lane); },
  };
  const control = startToolControl({ port: 0, photoTimeoutMs: 1_000, handlers: null });
  await listeningPort(control);
  const service: VoiceService = { control, activeSlot: { current: null } };
  const options: VoiceSessionOptions = {
    ...makeOptions(agent),
    pipelineMode: 'cascade',
    omniShadow: { apiKey: 'probe-key', serve: 'off' },
  };
  const link = mustLink({ proto: 2, deviceId: 'dev-probe', capabilities: CAPS_A });
  const fake = fakeConnection('dev-probe:1');
  const conn = new VoiceConnection(fake.conn, options, link, service);
  service.activeSlot.current = conn;
  try {
    conn.start();
    assert.equal(
      lanes.length,
      0,
      '只读探针与 agent 互斥：启动期间不得调用 attachAudioLane',
    );
  } finally {
    fake.close();
    control.close();
  }
  assert.equal(
    lanes.filter((lane) => lane !== null).length,
    0,
    '整段生命周期都不得把探针交给 attachAudioLane',
  );
});

test('状态机被直接驱动（不经过 dispatch）也要通知 onDialogState', () => {
  const states: DialogState[] = [];
  const runtime = dialogRuntime(
    { name: 'fake', reply: async () => ({ text: '', speech: '' }) },
    { onDialogState: (state) => { states.push(state); } },
  );
  try {
    // 生产上 `SessionCore` 会直接调 `fsm.requestEnd()` / `abortAwaitShot()`；
    // 只在 `dispatch()` 结尾通知的话，这类转移一条都到不了 AppSession。
    runtime.core.fsm.requestEnd();
    assert.deepEqual(states, ['ending'], '状态机转移必须驱动 onDialogState');
  } finally {
    runtime.dispose();
  }
});

// ---------------------------------------------------------------- 开麦相位 / 0 关闭 / 电量空字段

function countOp(calls: Array<Record<string, unknown>>, op: string): number {
  return calls.reduce((sum, call) => sum + (call['op'] === op ? 1 : 0), 0);
}

const LISTEN_CAPS: DeviceCapabilities = { ...CAPS_A, listenStart: true };

function v2ListenLink(): DeviceLink {
  return mustLink({ proto: 2, deviceId: 'mic', capabilities: LISTEN_CAPS });
}

/** 没声明 `listenStart` 的设备：播报前开麦这一步对它是空操作 */
function noListenLink(): DeviceLink {
  return mustLink({ proto: 2, deviceId: 'no-mic', capabilities: BASE_CAPS });
}

interface MicHarness {
  readonly fake: FakeConnection;
  readonly spoken: string[];
  readonly announce: (speech: string) => void;
  /** 等到 TTS 真的开始合成一句（事件屏障，不按毫秒轮询） */
  readonly nextSpoken: () => Promise<string>;
}

/** 开麦超时故意拉得很长：卡住时测试超时失败，而不是碰巧等到默认 1.5 s。 */
async function withMic(
  link: DeviceLink,
  fn: (harness: MicHarness) => Promise<void>,
): Promise<void> {
  const spoken: string[] = [];
  const spokenQueue: string[] = [];
  const spokenWaiters: Array<(text: string) => void> = [];
  const noteSpoken = (text: string): void => {
    spoken.push(text);
    const waiter = spokenWaiters.shift();
    if (waiter === undefined) {
      spokenQueue.push(text);
    } else {
      waiter(text);
    }
  };
  const nextSpoken = (): Promise<string> => {
    const queued = spokenQueue.shift();
    if (queued !== undefined) {
      return Promise.resolve(queued);
    }
    return new Promise<string>((resolve) => { spokenWaiters.push(resolve); });
  };
  let announcer: ((speech: string, emotion?: string) => void) | null = null;
  const agent: AgentProvider = {
    name: 'mic',
    reply: async (): Promise<AgentReplyView> => ({ text: '嗯。', speech: '嗯。' }),
    setAnnouncer: (cb) => { announcer = cb; },
    setDelegateHook: () => {},
    attachAudioLane: () => {},
    setTaskReporter: () => {},
  };
  const tts: TtsProvider = {
    name: 'instant',
    sampleRate: 16_000,
    async *synthesize(text: string) {
      noteSpoken(text);
      yield Buffer.alloc(2);
    },
  };
  const control = startToolControl({ port: 0, photoTimeoutMs: 1_000, handlers: null });
  await listeningPort(control);
  const service: VoiceService = { control, activeSlot: { current: null } };
  const options: VoiceSessionOptions = {
    ...makeOptions(agent, new VirtualClock()),
    tts,
    proactive: { params: { micOpenTimeoutMs: 30_000 }, tickMs: 60_000 },
  };
  const fake = fakeConnection('mic:1');
  const conn = new VoiceConnection(fake.conn, options, link, service);
  service.activeSlot.current = conn;
  try {
    conn.start();
    await fn({
      fake,
      spoken,
      announce: (speech) => {
        if (announcer === null) {
          throw new Error('播报口没有挂上');
        }
        announcer(speech);
      },
      nextSpoken,
    });
  } finally {
    fake.close();
    control.close();
  }
}

// NOTE: 这两条纯函数测试保留在本文件。
// `tests/voice-device-io.test.ts` L74 只覆盖 Event 层的「电量 / 佩戴缺字段不覆盖」，
// 既没有 `assemblerSilenceFromGate`，也没有 `mergePowerReading` 的 0 / false / {}
// 边界，所以不是等价覆盖。
test('pauseDetectMs / speculateMs 为 0 时原样透传', () => {
  assert.deepEqual(assemblerSilenceFromGate({ pauseDetectMs: 0, speculateMs: 0 }), {
    silencePauseMs: 0,
    speculateMs: 0,
  });
  assert.deepEqual(assemblerSilenceFromGate({}), {});
  assert.deepEqual(
    assemblerSilenceFromGate({ pauseDetectMs: 40, speculateMs: 15 }),
    { silencePauseMs: 40, speculateMs: 15 },
  );
});

test('电量帧缺字段（null / undefined）不覆盖已有读数', () => {
  const current = { percent: 77, charging: true as boolean | null };
  assert.deepEqual(mergePowerReading(current, { percent: null, charging: null }), current);
  assert.deepEqual(mergePowerReading(current, {}), current);
  assert.deepEqual(mergePowerReading(current, { percent: 40 }), { percent: 40, charging: true });
  assert.deepEqual(mergePowerReading(current, { charging: false }), { percent: 77, charging: false });
  assert.deepEqual(mergePowerReading(current, { percent: 0 }), { percent: 0, charging: true });
});

test('设备没声明 listenStart 时不卡在 opening', { timeout: 3_000 }, async () => {
  await withMic(noListenLink(), async ({ fake, spoken, announce, nextSpoken }) => {
    // 开麦超时配的是 30 s。若发送失败还去等麦，下面这个事件到不了，
    // 测试会按 3 s 上限失败 —— 不需要再靠「等 800 ms 看它来没来」。
    const heard = nextSpoken();
    announce('报一句');
    assert.equal(await heard, '报一句');
    assert.ok(spoken.includes('报一句'), '发送失败必须立刻放弃等麦，不能耗满 micOpenTimeoutMs');
    assert.equal(countOp(fake.calls, 'listen.start'), 0, '设备没声明 listenStart');
  });
});

test('opening 期间上行音频以 true 叫醒等麦的人', { timeout: 3_000 }, async () => {
  await withMic(v2ListenLink(), async ({ fake, spoken, announce, nextSpoken }) => {
    const heard = nextSpoken();
    announce('报一句');
    assert.equal(countOp(fake.calls, 'listen.start'), 1, '播报应先把 listen.start 发出去');
    fake.frame(UpstreamFrameType.Audio, Buffer.alloc(320, 1));
    assert.equal(await heard, '报一句');
    assert.ok(spoken.includes('报一句'), '首帧上行必须立刻叫醒，不能耗满 micOpenTimeoutMs');
  });
});

test('onClose 以 false 立刻叫醒等麦的人，不再等开麦超时', { timeout: 3_000 }, async () => {
  await withMic(v2ListenLink(), async ({ fake, spoken, announce, nextSpoken }) => {
    const heard = nextSpoken();
    // 收尾时可能先出声、也可能先发 listen.stop：两个都是「等麦被立刻结束」。
    const stopped = fake.nextCall('listen.stop');
    announce('报一句');
    assert.equal(countOp(fake.calls, 'listen.start'), 1);
    fake.close();
    await Promise.race([heard, stopped]);
    assert.ok(
      spoken.includes('报一句') || countOp(fake.calls, 'listen.stop') >= 1,
      '收尾必须立刻结束等麦，播报才能继续走完',
    );
  });
});

test('连接就绪不发 listen.start；session.end 后仍等 250ms 关闭，onClose 会取消它', {
  timeout: 5_000,
}, async (t) => {
  const control = startToolControl({ port: 0, photoTimeoutMs: 1_000, handlers: null });
  const port = await listeningPort(control);
  const { agent } = fakeAgent();
  const clock = new VirtualClock();
  const service: VoiceService = { control, activeSlot: { current: null } };
  const options = makeOptions(agent, clock);
  const link = v2ListenLink();
  const closing = fakeConnection('closing:1');
  const cleared = fakeConnection('cleared:1');
  const connClosing = new VoiceConnection(closing.conn, options, link, service);
  service.activeSlot.current = connClosing;
  try {
    connClosing.start();
    // 超过原 1.5 s 宽限期：连接就绪现在零自动开麦。虚拟时间一次推进，
    // 不靠真实等待；若有人重新挂上自动开麦的 1.5 s 定时器，这里会立刻看见。
    await clock.runUntil(1_700);
    assert.equal(countOp(closing.calls, 'listen.start'), 0, '连接就绪不再自动发 listen.start');

    const ended = closing.nextEnd();
    const end = await fetch(`http://127.0.0.1:${port}/end_session`, { method: 'POST' });
    assert.equal(end.status, 200);
    assert.equal(countOp(closing.calls, 'session.end'), 1, '收尾要发 Call{session.end}，不是控制串');
    assert.equal(closing.controls.includes('end_session'), false, '不再下发已退役的 Control: end_session');
    // closing 窗口里继续推进虚拟时间：这段不许再出现 listen.start。
    await clock.runUntil(3_400);
    assert.equal(countOp(closing.calls, 'listen.start'), 0, 'closing 期间不许再发 listen.start');
    // 250 ms 延迟关闭走的是真实定时器，但等的是「真的 end 了」这个事件，不是睡 250 ms。
    await ended;
    assert.equal(closing.ended(), 1, '没人提前 onClose 时，250ms 后仍要 end');
  } finally {
    closing.close();
    control.close();
  }

  const control2 = startToolControl({ port: 0, photoTimeoutMs: 1_000, handlers: null });
  await listeningPort(control2);
  const service2: VoiceService = { control: control2, activeSlot: { current: null } };
  const uncanceled = fakeConnection('uncanceled:1');
  const connUncanceled = new VoiceConnection(uncanceled.conn, options, link, service2);
  const connCleared = new VoiceConnection(cleared.conn, options, link, service2);
  try {
    // 同时冻结 Node `setTimeout` 并推进 VirtualClock：无论谁挂 1.5 s 自动开麦定时器都能立刻抓到，
    // 且正向对照证实 250 ms 延迟关闭走 Node `setTimeout`，满 250 ms 触发 end。
    t.mock.timers.enable({ apis: ['setTimeout'] });
    service2.activeSlot.current = connUncanceled;
    connUncanceled.start();
    t.mock.timers.tick(1_700);
    await clock.runUntil(clock.now() + 1_700);
    assert.equal(
      countOp(uncanceled.calls, 'listen.start'),
      0,
      '连接就绪后推进 Node setTimeout 与 VirtualClock 均不许自动发 listen.start',
    );
    const uncanceledDialog = (connUncanceled as unknown as {
      readonly dialog: { dispatch(event: { readonly type: 'endRequested' }): void };
    }).dialog;
    uncanceledDialog.dispatch({ type: 'endRequested' });
    t.mock.timers.tick(249);
    assert.equal(uncanceled.ended(), 0, '未满 250 ms 时不提前关闭');
    t.mock.timers.tick(1);
    assert.equal(uncanceled.ended(), 1, '满 250 ms 后由 setTimeout 触发延迟关闭');
    uncanceled.close();

    // 取消分支：捕获 endRequested 挂出的 250 ms 定时器句柄，验证 onClose 显式传同一句柄调用 clearTimeout；
    // 先恢复 spy 再 reset mock timers，避免测试收尾时自动还原 spy 把 mock 函数写回 globalThis。
    const setSpy = t.mock.method(globalThis, 'setTimeout');
    const clearSpy = t.mock.method(globalThis, 'clearTimeout');
    try {
      service2.activeSlot.current = connCleared;
      connCleared.start();
      const { dialog } = connCleared as unknown as {
        readonly dialog: { dispatch(event: { readonly type: 'endRequested' }): void };
      };
      const setsBeforeEnd = setSpy.mock.callCount();
      dialog.dispatch({ type: 'endRequested' });
      assert.equal(countOp(cleared.calls, 'session.end'), 1, '收尾要发 Call{session.end}');
      const timer250Call = setSpy.mock.calls
        .slice(setsBeforeEnd)
        .find((call) => call.arguments[1] === 250);
      assert.ok(timer250Call !== undefined, 'endRequested 必须挂出 250 ms 延迟关闭定时器');
      const timer250 = timer250Call.result;
      const clearsBeforeClose = clearSpy.mock.callCount();
      cleared.close();
      const cleared250 = clearSpy.mock.calls
        .slice(clearsBeforeClose)
        .some((call) => call.arguments[0] === timer250);
      assert.equal(cleared250, true, 'onClose 必须以 250 ms 定时器句柄调用 clearTimeout');
      t.mock.timers.tick(400);
      await clock.runUntil(clock.now() + 400);
      assert.equal(cleared.ended(), 0, 'onClose 必须取消还没触发的 250ms 延迟关闭');
    } finally {
      clearSpy.mock.restore();
      setSpy.mock.restore();
    }
  } finally {
    uncanceled.close();
    cleared.close();
    t.mock.timers.reset();
    control2.close();
  }
});
