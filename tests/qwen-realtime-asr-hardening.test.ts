import assert from 'node:assert/strict';
import { EventEmitter } from 'node:events';
import { test } from 'node:test';
import { setImmediate as nextTurn } from 'node:timers/promises';

import {
  DEFAULT_CONNECT_TIMEOUT_MS,
  QwenRealtimeAsr,
  QwenRealtimeAsrError,
  type QwenRealtimeAsrOptions,
  type RealtimeSocket,
} from '../src/qwen-realtime-asr.ts';
import type { RealtimeServerEvent } from '../src/realtime-events.ts';

const SESSION_UPDATE = 'session.update';
const APPEND = 'input_audio_buffer.append';
const COMMIT = 'input_audio_buffer.commit';
const WATCHDOG_MS = 30;

interface ClientMessage {
  readonly type: string;
  readonly audio?: string;
}

class FakeSocket implements RealtimeSocket {
  readyState = 0;
  private readonly events = new EventEmitter();
  private readonly sent: ClientMessage[] = [];
  private shouldFail: (type: string) => boolean = () => false;

  failWrite(type: string, occurrence = 1): void {
    this.shouldFail = (sentType) => {
      if (sentType !== type) return false;
      occurrence -= 1;
      return occurrence === 0;
    };
  }

  send(data: string): void {
    const message = JSON.parse(data) as ClientMessage;
    if (this.readyState !== 1 || this.shouldFail(message.type)) {
      throw new Error(`测试套接字写入失败 (${message.type})`);
    }
    this.sent.push(message);
  }

  close(): void {
    this.readyState = 3;
  }

  on(event: string, cb: (...args: never[]) => void): void {
    this.events.on(event, cb as (...args: unknown[]) => void);
  }

  open(): void {
    this.readyState = 1;
    this.events.emit('open');
  }

  message(event: RealtimeServerEvent): void {
    this.events.emit('message', JSON.stringify(event));
  }

  emitClose(): void {
    this.readyState = 3;
    this.events.emit('close');
  }

  writes(): Array<string | Buffer> {
    return this.sent.map(({ type, audio }) => {
      if (type !== APPEND) return type;
      assert.ok(typeof audio === 'string', 'append 必须携带音频');
      return Buffer.from(audio, 'base64');
    });
  }
}

type HardeningOptions = Pick<
  QwenRealtimeAsrOptions,
  'decodeTimeoutMs' | 'connectTimeoutMs' | 'maxBacklogBytes'
>;

function make(options: HardeningOptions = {}) {
  const sockets: FakeSocket[] = [];
  const sentences: Array<[string, number, number | undefined]> = [];
  const partials: Array<[string, number | undefined]> = [];
  const errors: Error[] = [];
  const logs: string[] = [];

  const asr = new QwenRealtimeAsr({
    ...options,
    apiKey: '',
    dialect: 'dashscope',
    socketFactory: () => {
      const value = new FakeSocket();
      sockets.push(value);
      return value;
    },
    onSentence: (text, index, commitSeq) => { sentences.push([text, index, commitSeq]); },
    onPartial: (text, commitSeq) => { partials.push([text, commitSeq]); },
    onError: (error) => { errors.push(error); },
    log: (line) => { logs.push(line); },
  });

  function socket(index: number): FakeSocket {
    const value = sockets[index];
    assert.ok(value, `应已创建 socket[${index}]`);
    return value;
  }

  async function connectReady(): Promise<FakeSocket> {
    const connecting = asr.connect();
    const first = socket(0);
    first.open();
    await connecting;
    first.message({ type: 'session.updated' });
    assert.equal(asr.isReady, true);
    return first;
  }

  return { asr, sockets, socket, connectReady, sentences, partials, errors, logs };
}

async function openSocket(socket: FakeSocket): Promise<void> {
  socket.open();
  await nextTurn();
}

async function acknowledge(socket: FakeSocket): Promise<void> {
  await openSocket(socket);
  socket.message({ type: 'session.updated' });
}

function complete(socket: FakeSocket, transcript: string): void {
  socket.message({ type: 'conversation.item.input_audio_transcription.completed', transcript });
}

function resultByNextTurn<T>(promise: Promise<T>): Promise<T | undefined> {
  return Promise.race([promise, nextTurn().then(() => undefined)]);
}

function observeConnection(connecting: Promise<void>) {
  return connecting.then(
    () => ({ status: 'fulfilled' as const }),
    (error: unknown) => ({ status: 'rejected' as const, error }),
  );
}

test('C2-S1 解码超时唤醒等待者并重连，旧链路事件不影响下一段', { timeout: 10_000 }, async (t) => {
  t.mock.timers.enable({ apis: ['setTimeout'] });
  const { asr, sockets, socket, connectReady, sentences, partials, errors } = make({
    decodeTimeoutMs: WATCHDOG_MS,
  });

  try {
    const first = await connectReady();
    const firstFrame = Buffer.alloc(400, 0x11);
    const secondFrames = [Buffer.alloc(400, 0x22), Buffer.alloc(400, 0x33)];

    asr.feed(firstFrame, true);
    asr.commit();
    assert.equal(asr.commitSeq(), 1);
    assert.equal(asr.decoding(), true);
    const firstDecoded = asr.whenDecoded();
    assert.ok(firstDecoded);

    for (const frame of secondFrames) asr.feed(frame, true);
    asr.commit();
    assert.equal(asr.commitSeq(), 1);
    assert.deepEqual(first.writes(), [SESSION_UPDATE, firstFrame, COMMIT]);

    t.mock.timers.tick(WATCHDOG_MS - 1);
    assert.equal(first.readyState, 1);
    assert.equal(sockets.length, 1);
    t.mock.timers.tick(1);

    assert.equal(await resultByNextTurn(firstDecoded.then(() => true)), true);
    assert.equal(first.readyState, 3);
    assert.equal(sockets.length, 2);
    assert.equal(asr.isReady, false);
    assert.equal(asr.decoding(), false);

    const second = socket(1);
    await acknowledge(second);
    assert.deepEqual(second.writes(), [SESSION_UPDATE, ...secondFrames, COMMIT]);
    assert.equal(asr.commitSeq(), 2);
    assert.equal(asr.decoding(), true);
    const secondDecoded = asr.whenDecoded();
    assert.ok(secondDecoded);
    const secondSettled = secondDecoded.then(() => true);

    complete(first, '旧段鬼魂');
    assert.deepEqual(sentences, []);
    assert.equal(asr.decoding(), true);
    assert.equal(asr.commitSeq(), 2);

    const errorCount = errors.length;
    first.message({ type: 'conversation.item.input_audio_transcription.text', stash: '旧段增量' });
    first.message({ type: 'conversation.item.input_audio_transcription.delta', delta: '旧段片段' });
    first.message({ type: 'conversation.item.input_audio_transcription.failed' });
    first.emitClose();

    assert.equal(await resultByNextTurn(secondSettled), undefined);
    assert.deepEqual(partials, []);
    assert.equal(errors.length, errorCount);
    assert.equal(asr.isReady, true);
    assert.equal(asr.decoding(), true);
    assert.equal(asr.commitSeq(), 2);

    second.message({ type: 'conversation.item.input_audio_transcription.delta', delta: '新段' });
    assert.deepEqual(partials, [['新段', 2]]);
    complete(second, '新段正文');

    assert.deepEqual(sentences, [['新段正文', 0, 2]]);
    assert.equal(await resultByNextTurn(secondSettled), true);
    assert.equal(asr.decoding(), false);
  } finally {
    asr.close();
  }
});

test('C2-S1 无暂存音频时超时断链，下一次 feed 才重连', { timeout: 10_000 }, async (t) => {
  t.mock.timers.enable({ apis: ['setTimeout'] });
  const { asr, sockets, socket, connectReady, sentences } = make({ decodeTimeoutMs: WATCHDOG_MS });

  try {
    const first = await connectReady();
    asr.feed(Buffer.alloc(400, 0x11), true);
    asr.commit();
    const decoded = asr.whenDecoded();
    assert.ok(decoded);

    t.mock.timers.tick(WATCHDOG_MS);
    assert.equal(await resultByNextTurn(decoded.then(() => true)), true);
    assert.equal(first.readyState, 3);
    assert.equal(asr.isReady, false);
    assert.equal(asr.decoding(), false);
    assert.deepEqual(sentences, []);

    t.mock.timers.tick(WATCHDOG_MS);
    assert.equal(sockets.length, 1);

    const fresh = Buffer.alloc(400, 0x22);
    asr.feed(fresh, true);
    const second = socket(1);
    await acknowledge(second);
    assert.equal(asr.isReady, true);
    assert.deepEqual(second.writes(), [SESSION_UPDATE, fresh]);

    asr.commit();
    assert.equal(asr.commitSeq(), 2);
    assert.deepEqual(second.writes(), [SESSION_UPDATE, fresh, COMMIT]);
  } finally {
    asr.close();
  }
});

test('C2-S1/C2-S4 超时移交暂存音频时按字节上限保留最新帧', { timeout: 10_000 }, async (t) => {
  t.mock.timers.enable({ apis: ['setTimeout'] });
  const { asr, socket, connectReady } = make({
    decodeTimeoutMs: WATCHDOG_MS,
    maxBacklogBytes: 1_000,
  });

  try {
    await connectReady();
    asr.feed(Buffer.alloc(400, 0x10), true);
    asr.commit();

    const older = Buffer.alloc(400, 0x11);
    const retained = [Buffer.alloc(400, 0x22), Buffer.alloc(400, 0x33)];
    for (const frame of [older, ...retained]) asr.feed(frame, true);
    asr.commit();

    t.mock.timers.tick(WATCHDOG_MS);
    await nextTurn();
    const replacement = socket(1);
    await acknowledge(replacement);

    assert.deepEqual(replacement.writes(), [SESSION_UPDATE, ...retained, COMMIT]);
    assert.equal(asr.commitSeq(), 2);
    assert.equal(asr.decoding(), true);
  } finally {
    asr.close();
  }
});

test('C2-S2 commit 写入失败时断链且不占序号，重连后可正常封段', { timeout: 10_000 }, async () => {
  const { asr, socket, connectReady } = make();

  try {
    const first = await connectReady();
    const original = Buffer.alloc(400, 0x11);
    asr.feed(original, true);
    first.failWrite(COMMIT);
    asr.commit();

    assert.equal(asr.commitSeq(), 0);
    assert.equal(asr.decoding(), false);
    assert.equal(first.readyState, 3);
    assert.equal(asr.isReady, false);
    assert.deepEqual(first.writes(), [SESSION_UPDATE, original]);

    const fresh = Buffer.alloc(400, 0x22);
    asr.feed(fresh, true);
    const second = socket(1);
    await acknowledge(second);
    assert.equal(asr.isReady, true);

    asr.commit();
    assert.deepEqual(second.writes(), [SESSION_UPDATE, fresh, COMMIT]);
    assert.equal(asr.commitSeq(), 1);
    assert.equal(asr.decoding(), true);
  } finally {
    asr.close();
  }
});

test('C2-S2 append 写入失败时保留音频并重连，封段等到补发之后', { timeout: 10_000 }, async () => {
  const { asr, socket, connectReady } = make();

  try {
    const first = await connectReady();
    const failedFrame = Buffer.alloc(400, 0x11);
    const nextFrame = Buffer.alloc(400, 0x22);
    first.failWrite(APPEND);

    asr.feed(failedFrame, true);
    asr.commit();
    assert.equal(first.readyState, 3);
    assert.equal(asr.isReady, false);
    assert.equal(asr.commitSeq(), 0);
    assert.equal(asr.decoding(), false);
    assert.deepEqual(first.writes(), [SESSION_UPDATE]);

    await nextTurn();
    const second = socket(1);
    asr.feed(nextFrame, true);
    await openSocket(second);
    assert.deepEqual(second.writes(), [SESSION_UPDATE]);
    assert.equal(asr.commitSeq(), 0);

    second.message({ type: 'session.updated' });
    assert.deepEqual(second.writes(), [SESSION_UPDATE, failedFrame, COMMIT]);
    assert.equal(asr.isReady, true);
    assert.equal(asr.commitSeq(), 1);
    assert.equal(asr.decoding(), true);

    second.message({ type: 'conversation.item.input_audio_transcription.completed', transcript: '第一段。' });
    assert.deepEqual(second.writes(), [SESSION_UPDATE, failedFrame, COMMIT, nextFrame]);
  } finally {
    asr.close();
  }
});

test('C2-S2 补推解码期音频时中途写入失败，按序保留失败帧和后续帧', { timeout: 10_000 }, async () => {
  const { asr, socket, connectReady } = make();

  try {
    const first = await connectReady();
    const original = Buffer.alloc(400, 0x10);
    const written = Buffer.alloc(400, 0x11);
    const failed = Buffer.alloc(400, 0x22);
    const remaining = Buffer.alloc(400, 0x33);
    asr.feed(original, true);
    asr.commit();
    for (const frame of [written, failed, remaining]) asr.feed(frame, true);

    first.failWrite(APPEND, 2);
    complete(first, '首段正文');
    assert.equal(first.readyState, 3);
    assert.equal(asr.isReady, false);
    assert.deepEqual(first.writes(), [SESSION_UPDATE, original, COMMIT, written]);

    await nextTurn();
    const second = socket(1);
    await acknowledge(second);
    assert.deepEqual(second.writes(), [SESSION_UPDATE, failed, remaining]);

    asr.commit();
    assert.deepEqual(second.writes(), [SESSION_UPDATE, failed, remaining, COMMIT]);
    assert.equal(asr.commitSeq(), 2);
  } finally {
    asr.close();
  }
});

test('C2-S2 session.update 写入失败时立即断链，下次 feed 可重新握手', { timeout: 10_000 }, async () => {
  const { asr, socket } = make();

  try {
    const queued = Buffer.alloc(400, 0x11);
    asr.feed(queued, true);
    const first = socket(0);
    first.failWrite(SESSION_UPDATE);
    await openSocket(first);

    assert.equal(first.readyState, 3);
    assert.equal(asr.isReady, false);

    const fresh = Buffer.alloc(400, 0x22);
    asr.feed(fresh, true);
    const second = socket(1);
    await acknowledge(second);

    assert.equal(asr.isReady, true);
    assert.deepEqual(second.writes(), [SESSION_UPDATE, queued, fresh]);
  } finally {
    asr.close();
  }
});

test('C2-S3 等待 open 超时后可再次 connect，非正值关闭两段看门狗', { timeout: 10_000 }, async (t) => {
  t.mock.timers.enable({ apis: ['setTimeout'] });

  for (const connectTimeoutMs of [0, -1]) {
    const { asr, socket, errors } = make({ connectTimeoutMs });

    try {
      const attempt = observeConnection(asr.connect());
      const first = socket(0);
      t.mock.timers.tick(2 * DEFAULT_CONNECT_TIMEOUT_MS);
      assert.equal(await resultByNextTurn(attempt), undefined);
      assert.equal(first.readyState, 0);

      await openSocket(first);
      assert.deepEqual(first.writes(), [SESSION_UPDATE]);
      t.mock.timers.tick(2 * DEFAULT_CONNECT_TIMEOUT_MS);
      await nextTurn();
      assert.equal(first.readyState, 1);
      assert.equal(asr.isReady, false);
      assert.deepEqual(errors, []);

      first.message({ type: 'session.updated' });
      assert.equal(asr.isReady, true);
      assert.deepEqual(await resultByNextTurn(attempt), { status: 'fulfilled' });
    } finally {
      asr.close();
    }
  }

  const { asr, socket } = make({ connectTimeoutMs: WATCHDOG_MS });

  try {
    const attempt = observeConnection(asr.connect());
    const first = socket(0);

    t.mock.timers.tick(WATCHDOG_MS - 1);
    assert.equal(await resultByNextTurn(attempt), undefined);
    assert.equal(first.readyState, 0);
    t.mock.timers.tick(1);

    const result = await resultByNextTurn(attempt);
    assert.ok(result?.status === 'rejected', '等待 open 超时必须拒绝 connect()');
    assert.ok(result.error instanceof QwenRealtimeAsrError);
    assert.equal(first.readyState, 3);
    assert.equal(asr.isReady, false);

    const retry = observeConnection(asr.connect());
    const second = socket(1);
    await acknowledge(second);

    assert.deepEqual(await resultByNextTurn(retry), { status: 'fulfilled' });
    assert.equal(asr.isReady, true);
  } finally {
    asr.close();
  }
});

test('C2-S3 open 后重新计时，握手超时报错且 feed 可重建就绪链路', { timeout: 10_000 }, async (t) => {
  t.mock.timers.enable({ apis: ['setTimeout'] });
  const { asr, socket, errors } = make({ connectTimeoutMs: WATCHDOG_MS });

  try {
    const queued = Buffer.alloc(400, 0x11);
    asr.feed(queued, true);
    const first = socket(0);
    t.mock.timers.tick(WATCHDOG_MS - 1);
    await openSocket(first);
    assert.deepEqual(first.writes(), [SESSION_UPDATE]);

    t.mock.timers.tick(WATCHDOG_MS - 1);
    await nextTurn();
    assert.equal(first.readyState, 1);
    assert.equal(asr.isReady, false);
    assert.deepEqual(errors, []);

    t.mock.timers.tick(1);
    await nextTurn();
    assert.equal(first.readyState, 3);
    assert.equal(asr.isReady, false);
    assert.equal(errors.length, 1);
    const firstError: unknown = errors[0];
    assert.ok(firstError instanceof QwenRealtimeAsrError);

    const fresh = Buffer.alloc(400, 0x22);
    asr.feed(fresh, true);
    const second = socket(1);
    await openSocket(second);
    second.message({ type: 'transcription_session.updated' });
    assert.deepEqual(second.writes(), [SESSION_UPDATE, queued, fresh]);

    t.mock.timers.tick(2 * WATCHDOG_MS);
    await nextTurn();
    assert.equal(second.readyState, 1);
    assert.equal(asr.isReady, true);
    assert.equal(errors.length, 1);
  } finally {
    asr.close();
  }
});

test('C2-S4 未就绪音频超出字节上限时淘汰最早帧并记录截断字节数', { timeout: 10_000 }, async () => {
  const { asr, socket, logs } = make({ maxBacklogBytes: 1_000 });

  try {
    const firstFrame = Buffer.alloc(400, 0x11);
    const secondFrame = Buffer.alloc(400, 0x22);
    const thirdFrame = Buffer.alloc(400, 0x33);
    for (const frame of [firstFrame, secondFrame, thirdFrame]) asr.feed(frame, true);

    const first = socket(0);
    await acknowledge(first);
    assert.deepEqual(first.writes(), [SESSION_UPDATE, secondFrame, thirdFrame]);
    assert.ok(
      logs.some((line) =>
        /截断|截去|淘汰|丢|溢出|超限|移除|truncat|discard|evict|drop|overflow|trim|prun|remov/iu.test(line)
        && /(?:^|\D)400(?!\d)/u.test(line)),
      `截断日志应记录被淘汰的 400 字节，实际日志为 ${JSON.stringify(logs)}`,
    );
  } finally {
    asr.close();
  }
});

test('C2-S4 最新单帧超过字节上限时仍完整补发该帧', { timeout: 10_000 }, async () => {
  const { asr, socket } = make({ maxBacklogBytes: 1_000 });

  try {
    const older = Buffer.alloc(400, 0x11);
    const oversized = Buffer.alloc(1_200, 0x22);
    asr.feed(older, true);
    asr.feed(oversized, true);

    const first = socket(0);
    await acknowledge(first);

    assert.deepEqual(first.writes(), [SESSION_UPDATE, oversized]);
  } finally {
    asr.close();
  }
});
