import assert from 'node:assert/strict';
import { generateKeyPairSync, randomBytes, sign } from 'node:crypto';
import { once } from 'node:events';
import { readFile } from 'node:fs/promises';
import { connect as connectTcp, type Socket } from 'node:net';
import { performance } from 'node:perf_hooks';
import { test, type TestContext } from 'node:test';
import { setTimeout as delay } from 'node:timers/promises';
import { connect as connectTls, type TLSSocket } from 'node:tls';

import {
  AnnounceScheduler,
  type AnnouncePhase,
  type AnnounceSchedulerOptions,
} from '../src/app/announce-scheduler.ts';
import { DialogRuntime } from '../src/app/dialog.ts';
import { AppSession } from '../src/app/session.ts';
import {
  DownstreamFrameType,
  FrameDecoder,
  FrameWriter,
  UpstreamFrameType,
  type DecodedFrame,
} from '../src/frame.ts';
import { VirtualClock } from '../src/pet/sim/clock.ts';
import {
  runTransport,
  type Connection,
  type HelloInfo,
  type TransportOptions,
} from '../src/transport.ts';

type SchedulerOverrides = Partial<Pick<
  AnnounceSchedulerOptions,
  'foregroundPhase' | 'isFloorAvailable' | 'isWearing' | 'onAnnounce' | 'shouldSkipAnnounce'
>>;

function observeScheduler(clock: VirtualClock, overrides: SchedulerOverrides) {
  const signals: Array<{ pending: boolean; spoken: boolean; phase: AnnouncePhase }> = [];
  const announceCalls: string[] = [];
  const cannedCalls: string[] = [];

  const scheduler: AnnounceScheduler = new AnnounceScheduler({
    clock,
    presence: true,
    isWearing: () => true,
    foregroundPhase: () => 'listening',
    ...overrides,
    onAnnounce: (pending, spoken) => {
      signals.push({ pending, spoken, phase: scheduler.phase });
      overrides.onAnnounce?.(pending, spoken);
    },
    speakAnnounce: async (item) => {
      announceCalls.push(item.speech);
      return 'spoken';
    },
    speakCanned: async (text) => { cannedCalls.push(text); },
    emitAnnounceText: () => {},
    log: () => {},
  });

  return { scheduler, signals, announceCalls, cannedCalls };
}

test('全跳过已通知的两条播报时，先进入空态再释麦一次', { timeout: 10_000 }, async () => {
  let foreground = 'thinking';
  let obsolete = false;
  const { scheduler, signals, announceCalls, cannedCalls } = observeScheduler(
    new VirtualClock(),
    {
      foregroundPhase: () => foreground,
      shouldSkipAnnounce: () => obsolete,
    },
  );

  try {
    scheduler.enqueue('普通播报');
    scheduler.enqueue({ speech: '逐字播报', verbatim: true });
    assert.equal(scheduler.pendingCount, 2);
    assert.ok(signals.length > 0);
    assert.ok(signals.every(({ pending, spoken }) => pending && !spoken));
    const queuedSignalCount = signals.length;

    obsolete = true;
    foreground = 'listening';
    await scheduler.flush();

    assert.equal(scheduler.pendingCount, 0);
    assert.equal(scheduler.phase, 'empty');
    assert.deepEqual(announceCalls, []);
    assert.deepEqual(cannedCalls, []);
    assert.deepEqual(signals.slice(queuedSignalCount), [
      { pending: false, spoken: false, phase: 'empty' },
    ]);

    await scheduler.flush();
    scheduler.clear();
    assert.equal(signals.length, queuedSignalCount + 1);
  } finally {
    scheduler.dispose();
  }
});

test('未佩戴时入队的播报在戴回后全跳过，不发待播或释麦信号', { timeout: 10_000 }, async () => {
  let wearing = false;
  let obsolete = false;
  const { scheduler, signals, announceCalls, cannedCalls } = observeScheduler(
    new VirtualClock(),
    {
      isWearing: () => wearing,
      shouldSkipAnnounce: () => obsolete,
    },
  );

  try {
    scheduler.enqueue('普通播报');
    scheduler.enqueue({ speech: '逐字播报', verbatim: true });
    assert.equal(scheduler.phase, 'deferred');
    assert.equal(scheduler.pendingCount, 2);
    assert.deepEqual(signals, []);

    obsolete = true;
    wearing = true;
    scheduler.onPresenceChanged(wearing);
    await scheduler.flush();

    assert.equal(scheduler.phase, 'empty');
    assert.equal(scheduler.pendingCount, 0);
    assert.deepEqual(signals, []);
    assert.deepEqual(announceCalls, []);
    assert.deepEqual(cannedCalls, []);
  } finally {
    scheduler.dispose();
  }
});

function unexpectedPetPort(): never {
  throw new Error('宠物子系统已关闭');
}

test('AppSession 在播报全跳过后释放话筒，宠物可以取得话筒', { timeout: 10_000 }, async () => {
  const clock = new VirtualClock();
  const app = new AppSession({
    clock,
    caps: {
      audioIn: 'pcm16',
      capture: {},
      presence: true,
      power: false,
      summon: false,
      listenStart: false,
      played: false,
      ignorePhrases: [],
    },
    pet: false,
    get voice() { return unexpectedPetPort(); },
    get device() { return unexpectedPetPort(); },
    get agent() { return unexpectedPetPort(); },
  });
  const { floor } = app;
  let canFlush = false;
  let obsolete = false;
  const { scheduler } = observeScheduler(clock, {
    isFloorAvailable: () => canFlush && app.canAnnounceSpeak(),
    onAnnounce: (pending, spoken) => { app.announce(pending, spoken); },
    shouldSkipAnnounce: () => obsolete,
  });

  try {
    scheduler.enqueue('第一条后台汇报');
    scheduler.enqueue('第二条后台汇报');
    assert.equal(floor.owner, 'announce');

    obsolete = true;
    canFlush = true;
    await scheduler.flush();

    assert.equal(floor.owner, null);
    assert.equal(floor.acquire('pet'), true);
  } finally {
    scheduler.dispose();
    app.dispose();
  }
});

test('传输层源码不依赖 TLSSocket 的私有父 socket 属性或未文档化事件', { timeout: 10_000 }, async () => {
  const source = await readFile(new URL('../src/transport.ts', import.meta.url), 'utf8');
  assert.equal(source.includes('_parent'), false, 'TLS 接入必须使用 Node 公开 API');
  assert.equal(source.includes("once('secure'"), false, '不得依赖未文档化的 TLSSocket secure 事件');
});

test('DialogRuntime 真实装配到 AppSession 时，全跳过播报释放话筒让宠物可占麦', { timeout: 10_000 }, async () => {
  const clock = new VirtualClock();
  const caps = {
    audioIn: 'pcm16' as const,
    capture: {},
    presence: false,
    power: false,
    summon: false,
    listenStart: false,
    played: false,
    ignorePhrases: [],
  };
  const app = new AppSession({
    clock,
    caps,
    pet: false,
    get voice() { return unexpectedPetPort(); },
    get device() { return unexpectedPetPort(); },
    get agent() { return unexpectedPetPort(); },
  });
  let skip = true;
  const runtime = new DialogRuntime({
    clock,
    caps,
    agent: {
      name: 'fake',
      reply: async () => ({ text: '好', speech: '好' }),
    },
    tts: {
      name: 'fake',
      sampleRate: 24_000,
      async *synthesize() {},
    },
    downlink: { sendAudio: () => {}, sendControl: () => {} },
    imageQuestion: '',
    photoDir: '',
    photoTimeoutMs: 1_000,
    confirmTimeoutMs: 1_000,
    playbackTailMs: 0,
    shouldSkipAnnounce: () => skip,
    isFloorAvailable: () => app.canAnnounceSpeak(),
    log: () => {},
    env: {
      call: () => true,
      assemble: async () => {},
      end: () => {},
      onAnnounce: (pending, spoken) => { app.announce(pending, spoken); },
    },
  });
  try {
    runtime.enqueueAnnounce({ speech: '已代播汇报', taskId: 'skip-e2e' });
    await clock.drain();
    assert.equal(app.floor.owner, null);
    assert.equal(app.floor.acquire('pet'), true);
    skip = false;
  } finally {
    runtime.dispose();
    app.dispose();
  }
});

const HOST = '127.0.0.1';
const AUTH_TIMEOUT_MS = 350;
const HANDSHAKE_DELAY_MS = 200;
const SURVIVAL_MS = 500;

function der(tag: number, ...parts: Buffer[]): Buffer {
  const body = Buffer.concat(parts);
  if (body.length < 0x80) {
    return Buffer.concat([Buffer.from([tag, body.length]), body]);
  }

  const lengthBytes: number[] = [];
  for (let remaining = body.length; remaining > 0; remaining = Math.floor(remaining / 256)) {
    lengthBytes.unshift(remaining % 256);
  }
  return Buffer.concat([Buffer.from([tag, 0x80 | lengthBytes.length, ...lengthBytes]), body]);
}

function certificateTime(timestamp: number): Buffer {
  const date = new Date(timestamp);
  const year = date.getUTCFullYear();
  const digits = date.toISOString().slice(0, 19).replace(/\D/g, '');
  return year >= 1950 && year < 2050
    ? der(0x17, Buffer.from(`${digits.slice(2)}Z`, 'ascii'))
    : der(0x18, Buffer.from(`${digits}Z`, 'ascii'));
}

function pem(label: string, bytes: Buffer): Buffer {
  const header = ['-----', 'BEGIN ', label, '-----'].join('');
  const footer = ['-----', 'END ', label, '-----'].join('');
  const lines = bytes.toString('base64').match(/.{1,64}/g) ?? [];
  return Buffer.from([header, ...lines, footer, ''].join('\n'), 'ascii');
}

function makeTlsIdentity(): NonNullable<TransportOptions['tls']> {
  const { privateKey, publicKey } = generateKeyPairSync('ec', { namedCurve: 'prime256v1' });

  // ecdsa-with-SHA256, OID 1.2.840.10045.4.3.2.
  const algorithm = der(0x30, der(0x06, Buffer.from([
    0x2a, 0x86, 0x48, 0xce, 0x3d, 0x04, 0x03, 0x02,
  ])));
  const commonName = der(0x30,
    der(0x06, Buffer.from([0x55, 0x04, 0x03])),
    der(0x0c, Buffer.from(HOST, 'utf8')),
  );
  const name = der(0x30, der(0x31, commonName));
  const now = Date.now();
  const tbs = der(0x30,
    der(0xa0, der(0x02, Buffer.from([2]))), // X.509 v3
    der(0x02, Buffer.from([1])),
    algorithm,
    name,
    der(0x30, certificateTime(now - 60_000), certificateTime(now + 3_600_000)),
    name,
    publicKey.export({ type: 'spki', format: 'der' }),
  );
  const signature = sign('sha256', tbs, privateKey);

  return {
    key: pem('PRIVATE KEY', privateKey.export({ type: 'pkcs8', format: 'der' })),
    cert: pem('CERTIFICATE', der(0x30, tbs, algorithm, der(0x03, Buffer.from([0]), signature))),
  };
}

function deferred<T>(): { promise: Promise<T>; resolve: (value: T) => void } {
  let resolve!: (value: T) => void;
  const promise = new Promise<T>((done) => { resolve = done; });
  return { promise, resolve };
}

async function waitFor<T>(promise: Promise<T>, signal: AbortSignal): Promise<T> {
  let onAbort!: () => void;
  const cancelled = new Promise<never>((_, reject) => {
    onAbort = () => { reject(signal.reason); };
    if (signal.aborted) {
      onAbort();
    } else {
      signal.addEventListener('abort', onAbort, { once: true });
    }
  });

  try {
    return await Promise.race([promise, cancelled]);
  } finally {
    signal.removeEventListener('abort', onAbort);
  }
}

type ListeningInfo = Parameters<NonNullable<TransportOptions['onListening']>>[0];

interface TlsFixture {
  readonly port: number;
  readonly signal: AbortSignal;
  readonly sockets: Socket[];
  readonly credential: string;
  readonly connections: readonly Connection[];
  readonly hello: Promise<HelloInfo>;
  readonly upstream: Promise<DecodedFrame>;
}

async function withTlsTransport(
  context: TestContext,
  exercise: (fixture: TlsFixture) => Promise<void>,
): Promise<void> {
  const signal = AbortSignal.any([context.signal, AbortSignal.timeout(5_000)]);
  const listening = deferred<ListeningInfo>();
  const hello = deferred<HelloInfo>();
  const upstream = deferred<DecodedFrame>();
  const sockets: Socket[] = [];
  const connections: Connection[] = [];
  const credential = randomBytes(16).toString('hex');
  let listener: ListeningInfo | undefined;
  let stopping = false;

  const done = runTransport({
    host: HOST,
    port: 0,
    tls: makeTlsIdentity(),
    authenticate: (info) => info.token === credential,
    authTimeoutMs: AUTH_TIMEOUT_MS,
    singleConnection: false,
    log: () => {},
    onListening: (info) => {
      listener = info;
      if (stopping) {
        info.stop();
      }
      listening.resolve(info);
    },
    onConnection(conn) {
      connections.push(conn);
      conn.bind({
        onHello: hello.resolve,
        onFrame: (type, payload) => {
          upstream.resolve({ type, payload });
          if (type === UpstreamFrameType.Audio) {
            conn.sendAudio(payload);
          }
        },
        onClose: () => {},
      });
    },
  });

  try {
    const { port } = await waitFor(Promise.race([
      listening.promise,
      done.then((code) => { throw new Error(`TLS 监听提前退出，退出码 ${code}`); }),
    ]), signal);
    await exercise({
      port,
      signal,
      sockets,
      credential,
      connections,
      hello: hello.promise,
      upstream: upstream.promise,
    });
  } finally {
    stopping = true;
    for (const socket of sockets.reverse()) {
      socket.destroy();
    }
    listener?.stop();
    await done;
  }
}

function trackClient<S extends Socket>(fixture: TlsFixture, socket: S) {
  fixture.sockets.push(socket);
  const closed = new Promise<number>((resolve) => {
    socket.once('close', () => { resolve(performance.now()); });
  });
  // 握手期被服务端关断时，对端可能收到 FIN 或连接重置。
  socket.on('error', () => {});
  return { socket, closed };
}

async function openRaw(fixture: TlsFixture) {
  const client = trackClient(fixture, connectTcp({ host: HOST, port: fixture.port }));
  await Promise.race([
    once(client.socket, 'connect', { signal: fixture.signal }),
    client.closed.then(() => { throw new Error('TCP 建连前已断开'); }),
  ]);
  return client;
}

interface TlsClient {
  readonly socket: TLSSocket;
  readonly closed: Promise<number>;
  readonly firstFrame: Promise<DecodedFrame>;
}

async function openTls(fixture: TlsFixture, raw?: Socket): Promise<TlsClient> {
  const socket = raw === undefined
    ? connectTls({ host: HOST, port: fixture.port, rejectUnauthorized: false })
    : connectTls({ socket: raw, rejectUnauthorized: false });
  const client = trackClient(fixture, socket);
  const firstFrame = deferred<DecodedFrame>();
  const decoder = new FrameDecoder((message) => { socket.destroy(new Error(message)); });
  socket.on('data', (chunk: Buffer) => { decoder.feed(chunk, firstFrame.resolve); });

  await Promise.race([
    once(socket, 'secureConnect', { signal: fixture.signal }),
    client.closed.then(() => { throw new Error('TLS 握手完成前已断开'); }),
  ]);

  return { ...client, firstFrame: firstFrame.promise };
}

async function readFrame(fixture: TlsFixture, client: TlsClient): Promise<DecodedFrame> {
  return await waitFor(Promise.race([
    client.firstFrame,
    client.closed.then(() => { throw new Error('收到下行帧前连接已断开'); }),
  ]), fixture.signal);
}

async function authenticate(fixture: TlsFixture, client: TlsClient, deviceId: string): Promise<void> {
  new FrameWriter(client.socket).writeText(
    UpstreamFrameType.Hello,
    JSON.stringify({ deviceId, token: fixture.credential }),
  );
  assert.equal((await waitFor(fixture.hello, fixture.signal)).deviceId, deviceId);
}

async function assertAudioRoundTrip(fixture: TlsFixture, client: TlsClient): Promise<void> {
  assert.equal(client.socket.destroyed, false);
  const audio = Buffer.from([0x23, 0x01, 0x67, 0x45]);
  new FrameWriter(client.socket).write(UpstreamFrameType.Audio, audio);
  const [upstream, downstream] = await Promise.all([
    waitFor(fixture.upstream, fixture.signal),
    readFrame(fixture, client),
  ]);

  assert.deepEqual(upstream, { type: UpstreamFrameType.Audio, payload: audio });
  assert.deepEqual(downstream, { type: DownstreamFrameType.Audio, payload: audio });
}

function assertAuthDeadline(startedAt: number, closedAt: number): void {
  const elapsed = closedAt - startedAt;
  assert.ok(elapsed >= AUTH_TIMEOUT_MS - 35, `连接提前关闭，耗时 ${elapsed.toFixed(1)} ms`);
  assert.ok(elapsed <= AUTH_TIMEOUT_MS + 115, `连接超过鉴权截止才关闭，耗时 ${elapsed.toFixed(1)} ms`);
}

async function assertAuthTimeout(
  fixture: TlsFixture,
  client: TlsClient,
  startedAt: number,
): Promise<void> {
  assert.deepEqual(await readFrame(fixture, client), {
    type: DownstreamFrameType.Control,
    payload: Buffer.from('auth_timeout', 'utf8'),
  });
  assertAuthDeadline(startedAt, await waitFor(client.closed, fixture.signal));
}

async function waitUntil(at: number, signal: AbortSignal): Promise<void> {
  const remaining = Math.ceil(at - performance.now());
  if (remaining > 0) {
    await delay(remaining, undefined, { signal });
  }
}

test('TLS 客户端通过 Hello 鉴权后，超过鉴权截止时间仍可双向收发音频', { timeout: 10_000 }, async (t) => {
  await withTlsTransport(t, async (fixture) => {
    const client = await openTls(fixture);
    await authenticate(fixture, client, 'authenticated-client');

    await delay(SURVIVAL_MS, undefined, { signal: fixture.signal });
    await assertAudioRoundTrip(fixture, client);
  });
});

test('TLS 握手完成后未发 Hello，收到 auth_timeout 并断开', { timeout: 10_000 }, async (t) => {
  await withTlsTransport(t, async (fixture) => {
    const startedAt = performance.now();
    const client = await openTls(fixture);

    await assertAuthTimeout(fixture, client, startedAt);
  });
});

test('裸 TCP 连入 TLS 端口后未发 ClientHello，在鉴权截止时断开', { timeout: 10_000 }, async (t) => {
  await withTlsTransport(t, async (fixture) => {
    const startedAt = performance.now();
    const client = await openRaw(fixture);
    client.socket.resume();

    assertAuthDeadline(startedAt, await waitFor(client.closed, fixture.signal));
    assert.equal(fixture.connections.length, 0);
  });
});

test('延迟 TLS 握手后未发 Hello，仍按 TCP 接入时的截止时间断开', { timeout: 10_000 }, async (t) => {
  await withTlsTransport(t, async (fixture) => {
    const startedAt = performance.now();
    const raw = await openRaw(fixture);
    await delay(HANDSHAKE_DELAY_MS, undefined, { signal: fixture.signal });

    const client = await openTls(fixture, raw.socket);
    await assertAuthTimeout(fixture, client, startedAt);
  });
});

test('并发 TLS 握手乱序完成时，慢连接到期断开，已鉴权连接仍可收发', { timeout: 10_000 }, async (t) => {
  await withTlsTransport(t, async (fixture) => {
    const slowStartedAt = performance.now();
    const raw = await openRaw(fixture);
    const rawConnectedAt = performance.now();

    await waitUntil(rawConnectedAt + 150, fixture.signal);
    const fast = await openTls(fixture);
    await authenticate(fixture, fast, 'fast-client');
    const fastAuthenticatedAt = performance.now();

    await waitUntil(rawConnectedAt + HANDSHAKE_DELAY_MS, fixture.signal);
    const slow = await openTls(fixture, raw.socket);
    await assertAuthTimeout(fixture, slow, slowStartedAt);

    await waitUntil(fastAuthenticatedAt + SURVIVAL_MS, fixture.signal);
    await assertAudioRoundTrip(fixture, fast);
  });
});

test('单连接 TLS 鉴权：非 TLS 垃圾字节安全断开，赢家驱逐已握手未鉴权与半握手两类候选', { timeout: 10_000 }, async (t) => {
  const signal = AbortSignal.any([t.signal, AbortSignal.timeout(5_000)]);
  const listening = deferred<ListeningInfo>();
  const hello = deferred<HelloInfo>();
  const credential = randomBytes(16).toString('hex');
  const sockets: Socket[] = [];
  let listener: ListeningInfo | undefined;
  let stopping = false;

  const done = runTransport({
    host: HOST,
    port: 0,
    tls: makeTlsIdentity(),
    authenticate: (info) => info.token === credential,
    authTimeoutMs: 1_500,
    singleConnection: true,
    log: () => {},
    onListening: (info) => {
      listener = info;
      if (stopping) info.stop();
      listening.resolve(info);
    },
    onConnection(conn) {
      conn.bind({
        onHello: hello.resolve,
        onFrame: () => {},
        onClose: () => {},
      });
    },
  });

  try {
    const { port } = await waitFor(listening.promise, signal);
    const fixtureStub: TlsFixture = {
      port,
      signal,
      sockets,
      credential,
      connections: [],
      hello: hello.promise,
      upstream: deferred<DecodedFrame>().promise,
    };

    // 1. 非 TLS 垃圾字节：连接被安全清理，服务端不崩溃
    const garbage = await openRaw(fixtureStub);
    garbage.socket.resume();
    garbage.socket.write('GET / HTTP/1.1\r\n\r\n');
    await waitFor(garbage.closed, signal);

    // 2. 两类未鉴权候选：已握手但未发 Hello + 裸 TCP 半握手
    const pendingTls = await openTls(fixtureStub);
    const halfRaw = await openRaw(fixtureStub);
    halfRaw.socket.resume();

    // 3. 合法客户端完成 TLS + Hello 认领单连接名额，同步驱逐上述两类候选
    const winner = await openTls(fixtureStub);
    await authenticate(fixtureStub, winner, 'single-winner');

    assert.deepEqual(await readFrame(fixtureStub, pendingTls), {
      type: DownstreamFrameType.Control,
      payload: Buffer.from('busy', 'utf8'),
    });
    await Promise.all([
      waitFor(pendingTls.closed, signal),
      waitFor(halfRaw.closed, signal),
    ]);
    assert.equal(winner.socket.destroyed, false);

    // 赢家断开后 singleConnection 优雅退出 code=0
    winner.socket.end();
    assert.equal(await waitFor(done, signal), 0);
  } finally {
    stopping = true;
    for (const socket of sockets.reverse()) {
      socket.destroy();
    }
    listener?.stop();
    await done;
  }
});
