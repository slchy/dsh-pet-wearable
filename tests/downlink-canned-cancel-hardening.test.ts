import assert from 'node:assert/strict';
import { EventEmitter } from 'node:events';
import type { Socket } from 'node:net';
import { test, type TestContext } from 'node:test';

import type { DeviceCall } from '../src/devices/primitives.ts';
import { DialogFsm } from '../src/dialog-fsm.ts';
import {
  DownstreamFrameType,
  FRAME_HEADER_BYTES,
  FrameDecoder,
  UpstreamFrameType,
  type DecodedFrame,
} from '../src/frame.ts';
import { VirtualClock } from '../src/pet/sim/clock.ts';
import type { AgentAudioAnswer, TtsProvider } from '../src/providers.ts';
import { Connection, DEFAULT_MAX_AUDIO_BACKLOG_BYTES } from '../src/transport.ts';
import { TurnRunner } from '../src/turn-runner.ts';

class FakeSocket extends EventEmitter {
  readonly remoteAddress = '127.0.0.1';
  readonly remotePort = 40_000;
  readonly writes: Buffer[] = [];
  destroyed = false;
  writableLength = 0;
  backpressured = false;

  setNoDelay(_enabled: boolean): this {
    return this;
  }

  write(chunk: Buffer): boolean {
    this.writes.push(Buffer.from(chunk));
    this.writableLength += chunk.length;
    return !this.backpressured;
  }

  end(): this {
    // 模拟半关闭，留给测试决定何时收到 close。
    return this;
  }

  destroy(): this {
    if (!this.destroyed) {
      this.destroyed = true;
      this.emit('close');
    }
    return this;
  }

  drain(): void {
    this.writableLength = 0;
    this.emit('drain');
  }
}

function makeConnection(t: TestContext, maxAudioBacklogBytes?: number) {
  const socket = new FakeSocket();
  const logs: string[] = [];
  const conn = new Connection(
    socket as unknown as Socket,
    (line) => { logs.push(line); },
    undefined,
    60_000,
    undefined,
    undefined,
    undefined,
    maxAudioBacklogBytes,
  );
  t.after(() => { socket.destroy(); });
  return { socket, conn, logs };
}

function audioFrame(payload: Buffer): DecodedFrame {
  return { type: DownstreamFrameType.Audio, payload };
}

function textFrame(type: number, text: string): DecodedFrame {
  return { type, payload: Buffer.from(text, 'utf8') };
}

function assertFrames(socket: FakeSocket, expected: readonly DecodedFrame[]): void {
  const decoder = new FrameDecoder((message) => { assert.fail(message); });
  const wire = Buffer.concat(socket.writes);
  assert.deepEqual(decoder.push(wire), expected);
  const expectedBytes = expected.reduce(
    (total, frame) => total + FRAME_HEADER_BYTES + frame.payload.length,
    0,
  );
  assert.equal(wire.length, expectedBytes, '写入字节必须全部组成完整帧');
}

test('音频积压计入 socket 待写字节，超限丢新帧，drain 按 FIFO 写出完整帧', { timeout: 10_000 }, (t) => {
  const first = Buffer.alloc(8, 1);
  const second = Buffer.alloc(6, 2);
  const third = Buffer.alloc(4, 3);
  const overflow = Buffer.alloc(2, 4);
  const queueBytes = second.length + third.length;
  const limit = FRAME_HEADER_BYTES + first.length + queueBytes;
  const { socket, conn, logs } = makeConnection(t, limit);

  socket.backpressured = true;
  conn.sendAudio(first);
  conn.sendAudio(second);
  conn.sendAudio(third);

  assert.equal(conn.queuedAudioBytes, queueBytes, '恰好达到预算的帧应当入队');
  assert.equal(conn.droppedAudioFrames, 0);
  const logsBeforeOverflow = logs.length;
  for (let i = 0; i < 4; i += 1) {
    conn.sendAudio(overflow);
  }

  assert.equal(conn.queuedAudioBytes, queueBytes);
  assert.equal(conn.droppedAudioFrames, 4);
  assert.ok(logs.length > logsBeforeOverflow, '音频超限丢弃应当记录告警');
  assert.equal(socket.writes.length, 1, '首帧应当原子写出，其余音频须等待 drain');
  assertFrames(socket, [audioFrame(first)]);

  socket.backpressured = false;
  socket.drain();

  assert.equal(conn.queuedAudioBytes, 0);
  assert.deepEqual(
    socket.writes.map((chunk) => chunk.length),
    [first, second, third].map((payload) => FRAME_HEADER_BYTES + payload.length),
  );
  assertFrames(socket, [first, second, third].map(audioFrame));

  const fresh = Buffer.alloc(2, 5);
  conn.sendAudio(fresh);
  assertFrames(socket, [first, second, third, fresh].map(audioFrame));
});

test('drain 续写遇到 write 返回 false 或待写字节达到上限时保留剩余帧', { timeout: 10_000 }, (t) => {
  const first = Buffer.alloc(2, 1);
  const queued = [2, 3, 4, 5, 6].map((value) => Buffer.alloc(2, value));
  const payloads = [first, ...queued];
  const { socket, conn } = makeConnection(t, 3 * (FRAME_HEADER_BYTES + first.length));

  socket.backpressured = true;
  conn.sendAudio(first);
  for (const pcm of queued) {
    conn.sendAudio(pcm);
  }

  socket.drain();
  assertFrames(socket, payloads.slice(0, 2).map(audioFrame));
  assert.equal(conn.queuedAudioBytes, 4 * first.length);

  socket.backpressured = false;
  socket.drain();
  assertFrames(socket, payloads.slice(0, 5).map(audioFrame));
  assert.equal(conn.queuedAudioBytes, first.length);

  socket.drain();
  assertFrames(socket, payloads.map(audioFrame));
  assert.equal(conn.queuedAudioBytes, 0);
  assert.equal(conn.droppedAudioFrames, 0);
});

for (const operation of ['audio.stop', 'session.end', 'stop', 'end_session'] as const) {
  test(`${operation} 立即清空待发音频并原子写出，后续 drain 不补发旧帧`, { timeout: 10_000 }, (t) => {
    const { socket, conn } = makeConnection(t, 64);
    const welcome = JSON.stringify({ proto: 2 });
    conn.sendWelcome(welcome);
    socket.drain();

    const first = Buffer.alloc(8, 1);
    const stale = [Buffer.alloc(6, 2), Buffer.alloc(4, 3)];
    socket.backpressured = true;
    conn.sendAudio(first);
    for (const pcm of stale) {
      conn.sendAudio(pcm);
    }

    assert.equal(conn.queuedAudioBytes, 10);
    const writesBeforeStop = socket.writes.length;
    const isCall = operation === 'audio.stop' || operation === 'session.end';
    const payload = isCall ? JSON.stringify({ op: operation }) : operation;
    if (isCall) {
      conn.sendCall(payload);
    } else {
      conn.sendControl(payload);
    }

    const expected = [
      textFrame(DownstreamFrameType.Welcome, welcome),
      audioFrame(first),
      textFrame(isCall ? DownstreamFrameType.Call : DownstreamFrameType.Control, payload),
    ];
    assert.equal(conn.queuedAudioBytes, 0);
    assert.equal(socket.writes.length, writesBeforeStop + 1);
    assertFrames(socket, expected);

    socket.backpressured = false;
    socket.drain();
    assertFrames(socket, expected);
  });
}

test('clearAudioQueue 清除旧帧，仍在背压中的新帧可以等到 drain 再写', { timeout: 10_000 }, (t) => {
  const { socket, conn } = makeConnection(t, 64);
  const first = Buffer.alloc(8, 1);
  const stale = Buffer.alloc(6, 2);
  const fresh = Buffer.alloc(4, 3);

  socket.backpressured = true;
  conn.sendAudio(first);
  conn.sendAudio(stale);
  assert.equal(conn.queuedAudioBytes, stale.length);

  conn.clearAudioQueue();
  assert.equal(conn.queuedAudioBytes, 0);
  conn.sendAudio(fresh);
  assert.equal(conn.queuedAudioBytes, fresh.length);
  assertFrames(socket, [audioFrame(first)]);

  socket.backpressured = false;
  socket.drain();
  assertFrames(socket, [audioFrame(first), audioFrame(fresh)]);
  assert.equal(conn.queuedAudioBytes, 0);
});

for (const close of ['end', 'close'] as const) {
  test(`Welcome、Pong 和普通控制帧可越过音频积压，${close} 释放待发音频`, { timeout: 10_000 }, (t) => {
    const first = Buffer.alloc(8, 1);
    const queued = Buffer.alloc(6, 2);
    const limit = FRAME_HEADER_BYTES + first.length + queued.length;
    const { socket, conn } = makeConnection(t, limit);
    socket.backpressured = true;
    conn.sendAudio(first);
    conn.sendAudio(queued);

    const welcome = JSON.stringify({ proto: 2 });
    const call = JSON.stringify({ op: 'camera.capture' });
    conn.sendWelcome(welcome);
    assert.ok(socket.writableLength >= limit);
    const ping = Buffer.alloc(FRAME_HEADER_BYTES);
    ping[0] = UpstreamFrameType.Ping;
    socket.emit('data', ping);
    conn.sendControl('take_photo');
    conn.sendCall(call);

    const expected = [
      audioFrame(first),
      textFrame(DownstreamFrameType.Welcome, welcome),
      { type: DownstreamFrameType.Pong, payload: Buffer.alloc(0) },
      textFrame(DownstreamFrameType.Control, 'take_photo'),
      textFrame(DownstreamFrameType.Call, call),
    ];
    assertFrames(socket, expected);
    assert.equal(conn.queuedAudioBytes, queued.length, '普通控制帧应当保留待发音频');

    if (close === 'end') {
      conn.end();
    } else {
      socket.destroy();
    }
    assert.equal(conn.queuedAudioBytes, 0);
    socket.backpressured = false;
    socket.drain();
    assertFrames(socket, expected);
  });
}

for (const limit of [undefined, Number.NaN, Number.POSITIVE_INFINITY]) {
  test(`音频积压上限为 ${String(limit)} 时使用默认预算`, { timeout: 10_000 }, (t) => {
    const { socket, conn } = makeConnection(t, limit);
    const queued = Buffer.alloc(2, 2);
    const first = Buffer.alloc(
      DEFAULT_MAX_AUDIO_BACKLOG_BYTES - FRAME_HEADER_BYTES - queued.length - 1,
      1,
    );

    socket.backpressured = true;
    conn.sendAudio(first);
    conn.sendAudio(queued);
    conn.sendAudio(Buffer.alloc(2, 3));

    assert.equal(socket.writes.length, 1);
    assert.equal(conn.queuedAudioBytes, queued.length);
    assert.equal(conn.droppedAudioFrames, 1);

    socket.backpressured = false;
    socket.drain();
    assertFrames(socket, [audioFrame(first), audioFrame(queued)]);
    assert.equal(conn.queuedAudioBytes, 0);
  });
}

test('有限的非正积压上限钳制为 1 字节，socket 待写字节可单独触发丢弃', { timeout: 10_000 }, (t) => {
  const { socket, conn } = makeConnection(t, -1);
  const first = Buffer.alloc(2, 1);
  conn.sendAudio(first);
  conn.sendAudio(Buffer.alloc(2, 2));

  assertFrames(socket, [audioFrame(first)]);
  assert.equal(conn.queuedAudioBytes, 0);
  assert.equal(conn.droppedAudioFrames, 1);
});

const SAMPLE_RATE = 24_000;
const FIRST_CANNED = '第一句';
const SECOND_CANNED = '第二句';
const SECOND_PCM = Buffer.from([0x31, 0, 0x32, 0]);
const LATE_PCM = Buffer.from([0x41, 0, 0x42, 0]);

function deferred<T>() {
  let resolve!: (value: T) => void;
  const promise = new Promise<T>((accept) => { resolve = accept; });
  return { promise, resolve };
}

function stalledAudio(prefix?: Buffer) {
  const waiting = deferred<void>();
  const tail = deferred<IteratorResult<Buffer>>();
  let returnCalls = 0;
  const chunks: AsyncIterable<Buffer> = {
    [Symbol.asyncIterator](): AsyncIterator<Buffer> {
      let first = prefix;
      let tailRequested = false;
      return {
        next(): Promise<IteratorResult<Buffer>> {
          if (first !== undefined) {
            const value = first;
            first = undefined;
            return Promise.resolve({ done: false, value });
          }
          if (tailRequested) {
            return Promise.resolve({ done: true, value: undefined });
          }
          tailRequested = true;
          waiting.resolve(undefined);
          return tail.promise;
        },
        return(): Promise<IteratorResult<Buffer>> {
          returnCalls += 1;
          return Promise.resolve({ done: true, value: undefined });
        },
      };
    },
  };

  return {
    chunks,
    waiting: waiting.promise,
    get returnCalls() { return returnCalls; },
    deliverLateFrame: () => { tail.resolve({ done: false, value: LATE_PCM }); },
  };
}

async function beforeNextImmediate<T>(promise: Promise<T>, message: string): Promise<T> {
  let handle: NodeJS.Immediate | undefined;
  const checkpoint = new Promise<never>((_resolve, reject) => {
    handle = setImmediate(() => { reject(new Error(message)); });
  });
  try {
    return await Promise.race([promise, checkpoint]);
  } finally {
    if (handle !== undefined) {
      clearImmediate(handle);
    }
  }
}

async function* followupAudio(): AsyncGenerator<Buffer> {
  yield SECOND_PCM;
}

function makeCannedRig(t: TestContext, firstTts?: AsyncIterable<Buffer>) {
  const clock = new VirtualClock();
  let nowMs = 0;
  t.mock.method(clock, 'now', () => nowMs);
  t.mock.method(clock, 'after', (delayMs: number, callback: () => void) => {
    let cancelled = false;
    queueMicrotask(() => {
      if (!cancelled) {
        nowMs += delayMs;
        callback();
      }
    });
    return () => { cancelled = true; };
  });

  const sent: Buffer[] = [];
  const calls: DeviceCall[] = [];
  const synthesized: string[] = [];
  let queueClears = 0;
  const tts: TtsProvider = {
    name: 'fake',
    sampleRate: SAMPLE_RATE,
    synthesize(text) {
      synthesized.push(text);
      if (text === FIRST_CANNED && firstTts !== undefined) {
        return firstTts;
      }
      return followupAudio();
    },
  };
  const runner = new TurnRunner({
    clock,
    agent: { name: 'fake', reply: async () => ({ text: '', speech: '' }) },
    tts,
    downlink: {
      sendAudio: (pcm) => { sent.push(Buffer.from(pcm)); },
      sendControl: () => {},
      clearAudioQueue: () => { queueClears += 1; },
    },
    sendCall: (call) => { calls.push(call); },
    fsm: new DialogFsm(() => {}, { now: () => clock.now() }),
    playbackTailMs: 0,
    onTurnFinished: () => {},
    log: () => {},
  });
  return { runner, sent, calls, synthesized, get queueClears() { return queueClears; } };
}

test('取消尚未出声的旁白会唤醒挂起的 TTS，关闭上游并释放后续旁白', { timeout: 10_000 }, async (t) => {
  const upstream = stalledAudio();
  const rig = makeCannedRig(t, upstream.chunks);
  const active = rig.runner.speakCanned(FIRST_CANNED);

  await beforeNextImmediate(
    Promise.race([upstream.waiting, active.then(() => assert.fail('首块应当仍在等待'))]),
    '旁白没有请求首块 TTS 音频',
  );
  assert.deepEqual(rig.sent, []);

  const cancelledWhileQueued = rig.runner.speakCanned('取消前排队的旁白');
  rig.runner.cancelCanned();
  const followup = rig.runner.speakCanned(SECOND_CANNED);

  await beforeNextImmediate(
    Promise.all([active, cancelledWhileQueued, followup]),
    '取消后应在上游 next() 仍挂起时结束旧旁白并播完新旁白',
  );
  assert.equal(upstream.returnCalls, 1);
  assert.deepEqual(rig.synthesized, [FIRST_CANNED, SECOND_CANNED]);
  assert.deepEqual(rig.calls, []);
  assert.equal(rig.queueClears, 0);
  assert.deepEqual(rig.sent, [SECOND_PCM]);

  upstream.deliverLateFrame();
  await new Promise<void>((resolve) => { setImmediate(() => { resolve(); }); });
  assert.deepEqual(rig.sent, [SECOND_PCM]);
});

for (const scenario of [
  { name: '首块前', prefix: undefined, stopAudio: true },
  { name: '首块后', prefix: Buffer.from([0x11, 0, 0x12, 0]), stopAudio: true },
  { name: '首块后且保留设备播放', prefix: Buffer.from([0x11, 0, 0x12, 0]), stopAudio: false },
]) {
  test(`Omni 音频在${scenario.name}取消时立即结算并释放后续旁白`, { timeout: 10_000 }, async (t) => {
    const upstream = stalledAudio(scenario.prefix);
    const rig = makeCannedRig(t);
    const transcript = '实时语音播报';
    const answer = {
      chunks: upstream.chunks,
      sampleRate: SAMPLE_RATE,
      transcript: () => transcript,
    } as AgentAudioAnswer;
    const active = rig.runner.speakAudioAnswer(answer);

    await beforeNextImmediate(
      Promise.race([upstream.waiting, active.then(() => assert.fail('Omni 音频流应当仍在等待'))]),
      'Omni 音频流没有进入挂起的 next()',
    );
    const prefix = scenario.prefix === undefined ? [] : [scenario.prefix];
    assert.deepEqual(rig.sent, prefix);

    if (scenario.stopAudio) {
      rig.runner.cancelCanned();
    } else {
      rig.runner.cancelCanned({ stopAudio: false });
    }
    const callsAtCancel = rig.calls.slice();
    const queueClearsAtCancel = rig.queueClears;
    const followup = rig.runner.speakCanned(SECOND_CANNED);

    const [result] = await beforeNextImmediate(
      Promise.all([active, followup]),
      '取消后应在 Omni next() 仍挂起时结算并播完后续旁白',
    );
    assert.deepEqual(result, {
      interrupted: true,
      spokenBytes: scenario.prefix?.length ?? 0,
      spokenMs: 0,
      transcript,
    });
    assert.equal(upstream.returnCalls, 1);
    const shouldStop = scenario.prefix !== undefined && scenario.stopAudio;
    assert.deepEqual(callsAtCancel, shouldStop ? [{ op: 'audio.stop' }] : []);
    assert.equal(queueClearsAtCancel, shouldStop ? 1 : 0);
    assert.deepEqual(rig.synthesized, [SECOND_CANNED]);
    assert.deepEqual(rig.sent, [...prefix, SECOND_PCM]);

    upstream.deliverLateFrame();
    await new Promise<void>((resolve) => { setImmediate(() => { resolve(); }); });
    assert.deepEqual(rig.sent, [...prefix, SECOND_PCM]);
  });
}
