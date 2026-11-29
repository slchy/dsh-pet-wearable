import assert from 'node:assert/strict';
import { EventEmitter, once } from 'node:events';
import { test } from 'node:test';
import { setImmediate as nextTurn } from 'node:timers/promises';

import { WebSocketServer } from 'ws';

import {
  CosyVoiceError,
  DEFAULT_FIRST_TEXT_TIMEOUT_MS,
  cosyVoiceTts,
} from '../src/cosyvoice.ts';
import { OmniShadow } from '../src/omni/shadow.ts';
import type { HistoryOverflowInfo, RealtimeSocket } from '../src/omni/types.ts';

const VOICED_PCM = Buffer.alloc(320, 0x20);
const setDeadline = globalThis.setTimeout;
const clearDeadline = globalThis.clearTimeout;
const settleSockets = () => new Promise<void>((r) => setDeadline(r, 15));

type CosyVoice = ReturnType<typeof cosyVoiceTts>;

function deferred<T>() {
  let resolve!: (value: T) => void;
  const promise = new Promise<T>((complete) => { resolve = complete; });
  return { promise, resolve };
}

function within<T>(promise: Promise<T>, message: string): Promise<T> {
  return new Promise<T>((resolve, reject) => {
    const timer = setDeadline(() => reject(new Error(message)), 1_500);
    void promise.then(
      (value) => {
        clearDeadline(timer);
        resolve(value);
      },
      (error: unknown) => {
        clearDeadline(timer);
        reject(error);
      },
    );
  });
}

interface TaskMessage {
  readonly header: { readonly action: string; readonly task_id: string };
  readonly payload?: { readonly input?: { readonly text?: string } };
}

interface TaskFrame {
  readonly connection: number;
  readonly action: string;
  readonly text: string | undefined;
}

async function startCosyVoiceServer() {
  const ws = new WebSocketServer({ host: '127.0.0.1', port: 0 });
  const firstRunTask = deferred<void>();
  const firstConnectionClosed = deferred<void>();
  const frames: TaskFrame[] = [];
  let connections = 0;

  ws.on('connection', (socket) => {
    const connection = ++connections;
    const fedTasks = new Set<string>();
    if (connection === 1) {
      socket.once('close', () => firstConnectionClosed.resolve());
    }

    socket.on('message', (data) => {
      const message = JSON.parse(data.toString()) as TaskMessage;
      const { action, task_id: taskId } = message.header;
      const text = message.payload?.input?.text;
      frames.push({ connection, action, text });

      switch (action) {
        case 'run-task':
          socket.send(JSON.stringify({ header: { event: 'task-started', task_id: taskId } }));
          if (connection === 1) firstRunTask.resolve();
          break;
        case 'continue-task':
          if (text !== undefined && text !== '') fedTasks.add(taskId);
          break;
        case 'finish-task': {
          const hasText = fedTasks.delete(taskId);
          if (hasText) socket.send(VOICED_PCM);
          socket.send(JSON.stringify({
            header: {
              event: hasText ? 'task-finished' : 'task-failed',
              task_id: taskId,
            },
          }));
          break;
        }
      }
    });
  });

  await within(once(ws, 'listening'), '本地 CosyVoice 服务未开始监听');
  const address = ws.address();
  assert.ok(address !== null && typeof address !== 'string');

  return {
    url: `ws://127.0.0.1:${address.port}`,
    get connections() { return connections; },
    frames,
    firstRunTask: firstRunTask.promise,
    firstConnectionClosed: firstConnectionClosed.promise,
    async close(): Promise<void> {
      for (const socket of ws.clients) socket.terminate();
      await new Promise<void>((resolve) => ws.close(() => resolve()));
    },
  };
}

function makeCosyVoice(
  url: string,
  firstTextTimeoutMs: number,
  useInstruction = true,
  idleCloseMs?: number,
): CosyVoice {
  return cosyVoiceTts({
    apiKey: Buffer.from([120]).toString(),
    url,
    useInstruction,
    firstTextTimeoutMs,
    chunkTimeoutMs: 10_000,
    ...(idleCloseMs === undefined ? {} : { idleCloseMs }),
  });
}

function silentText() {
  const pulled = deferred<void>();
  let returned = false;
  const source: AsyncIterable<string> = {
    [Symbol.asyncIterator]() {
      return {
        next(): Promise<IteratorResult<string>> {
          pulled.resolve();
          return new Promise<IteratorResult<string>>(() => {});
        },
        async return(): Promise<IteratorResult<string>> {
          returned = true;
          return { done: true, value: undefined };
        },
      };
    },
  };
  return {
    source,
    pulled: pulled.promise,
    get returned() { return returned; },
  };
}

async function collectAudio(source: AsyncIterable<Buffer>): Promise<Buffer> {
  const chunks: Buffer[] = [];
  for await (const chunk of source) chunks.push(chunk);
  return Buffer.concat(chunks);
}

function streamAudio(tts: CosyVoice, source: AsyncIterable<string>): Promise<Buffer> {
  assert.ok(tts.synthesizeStream);
  const audio = collectAudio(tts.synthesizeStream(source));
  void audio.catch(() => {});
  return audio;
}

async function expectFirstTextTimeout(audio: Promise<Buffer>): Promise<void> {
  await assert.rejects(
    within(audio, '流式合成未在限定时间内结束'),
    (error: unknown) => {
      assert.ok(error instanceof CosyVoiceError, String(error));
      assert.match(error.message, /等待首批文本超时/u);
      assert.doesNotMatch(error.message, /连接已不可用/u);
      return true;
    },
  );
}

test('健康空闲连接等待首批文本超时后仍可复用', { timeout: 10_000 }, async (t) => {
  t.mock.timers.enable({ apis: ['setTimeout'] });
  const server = await startCosyVoiceServer();
  const tts = makeCosyVoice(server.url, 120);

  try {
    tts.warm?.();
    const upstream = silentText();
    const audio = streamAudio(tts, upstream.source);
    await within(upstream.pulled, '未开始读取首批文本');

    t.mock.timers.tick(119);
    await nextTurn();
    assert.equal(upstream.returned, false);
    t.mock.timers.tick(1);
    await expectFirstTextTimeout(audio);

    assert.equal(upstream.returned, true);
    assert.deepEqual(server.frames, []);
    assert.deepEqual(
      await within(collectAudio(tts.synthesize('下一句')), '超时后的合成未完成'),
      VOICED_PCM,
    );
    assert.equal(server.connections, 1);
    assert.deepEqual(server.frames, [
      { connection: 1, action: 'run-task', text: undefined },
      { connection: 1, action: 'continue-task', text: '下一句' },
      { connection: 1, action: 'finish-task', text: undefined },
    ]);
  } finally {
    try {
      await server.close();
      tts.close?.();
      await settleSockets();
    } finally {
      t.mock.timers.reset();
    }
  }
});

test('首批文本超时关闭空预开任务所在的连接，下一句可重新合成', { timeout: 10_000 }, async (t) => {
  t.mock.timers.enable({ apis: ['setTimeout'] });
  const server = await startCosyVoiceServer();
  const previousPrewarm = process.env['COSYVOICE_PREWARM'];
  let tts: CosyVoice | undefined;

  try {
    process.env['COSYVOICE_PREWARM'] = '1';
    tts = makeCosyVoice(server.url, 120, false);
    tts.prewarm?.();
    await within(server.firstRunTask, '服务端未收到预开任务');

    const upstream = silentText();
    const audio = streamAudio(tts, upstream.source);
    await within(upstream.pulled, '预开后未开始读取首批文本');
    t.mock.timers.tick(120);
    await expectFirstTextTimeout(audio);

    const [recoveredAudio] = await Promise.all([
      within(collectAudio(tts.synthesize('恢复合成')), '预开超时后的合成未完成'),
      within(server.firstConnectionClosed, '空预开任务所在的连接未关闭'),
    ]);
    assert.deepEqual(recoveredAudio, VOICED_PCM);
    assert.equal(server.connections, 2);
    assert.deepEqual(server.frames, [
      { connection: 1, action: 'run-task', text: undefined },
      { connection: 2, action: 'run-task', text: undefined },
      { connection: 2, action: 'continue-task', text: '恢复合成' },
      { connection: 2, action: 'finish-task', text: undefined },
    ]);
  } finally {
    if (previousPrewarm === undefined) delete process.env['COSYVOICE_PREWARM'];
    else process.env['COSYVOICE_PREWARM'] = previousPrewarm;
    try {
      await server.close();
      tts?.close?.();
      await settleSockets();
    } finally {
      t.mock.timers.reset();
    }
  }
});

test('首批文本超时可用零关闭，非有限值回退到 60 秒', { timeout: 10_000 }, async (t) => {
  assert.equal(DEFAULT_FIRST_TEXT_TIMEOUT_MS, 60_000);
  t.mock.timers.enable({ apis: ['setTimeout'] });
  const server = await startCosyVoiceServer();
  const disabled = makeCosyVoice(server.url, 0);
  const defaulted = [Number.NaN, Number.POSITIVE_INFINITY].map((value) => ({
    value,
    tts: makeCosyVoice(server.url, value),
  }));

  async function assertDelayedAudio(tts: CosyVoice, delayMs: number): Promise<void> {
    const pulled = deferred<void>();
    const text = deferred<string>();
    async function* source(): AsyncGenerator<string> {
      pulled.resolve();
      yield await text.promise;
    }

    const audio = streamAudio(tts, source());
    await within(pulled.promise, '未开始读取延迟正文');
    t.mock.timers.tick(delayMs);
    text.resolve('延迟正文');
    assert.deepEqual(await within(audio, '延迟正文未完成合成'), VOICED_PCM);
  }

  try {
    await assertDelayedAudio(disabled, 180);
    await assertDelayedAudio(disabled, 60_001);
    for (const { tts } of defaulted) {
      await assertDelayedAudio(tts, 59_999);
    }

    const pending = defaulted.map(({ tts, value }) => {
      const upstream = silentText();
      return {
        pulled: within(upstream.pulled, `${value} 配置下未开始读取首批文本`),
        audio: streamAudio(tts, upstream.source),
      };
    });
    await Promise.all(pending.map(({ pulled }) => pulled));
    t.mock.timers.tick(60_000);
    await Promise.all(pending.map(({ audio }) => expectFirstTextTimeout(audio)));
  } finally {
    try {
      await server.close();
      disabled.close?.();
      for (const { tts } of defaulted) tts.close?.();
      await settleSockets();
    } finally {
      t.mock.timers.reset();
    }
  }
});

class FakeRealtimeSocket extends EventEmitter {
  readyState = 0;
  rejectDeletes = false;
  readonly sent: Array<Record<string, unknown>> = [];

  send(data: string): void {
    const frame = JSON.parse(data) as Record<string, unknown>;
    if (this.rejectDeletes && frame['type'] === 'conversation.item.delete') {
      throw new Error('删除帧暂时无法写入');
    }
    this.sent.push(frame);
  }

  close(): void {
    this.readyState = 3;
    this.emit('close');
  }

  open(): void {
    this.readyState = 1;
    this.emit('open');
  }

  message(value: unknown): void {
    this.emit('message', Buffer.from(JSON.stringify(value)));
  }
}

function makeShadow(onHistoryOverflow?: (info: HistoryOverflowInfo) => void) {
  const socket = new FakeRealtimeSocket();
  const events: Array<Record<string, unknown>> = [];
  const shadow = new OmniShadow({
    apiKey: '',
    dialect: 'dashscope',
    serve: 'full',
    now: () => 0,
    emit: (event) => events.push(event),
    socketFactory: () => socket as unknown as RealtimeSocket,
    ...(onHistoryOverflow === undefined ? {} : { onHistoryOverflow }),
  });

  shadow.start();
  socket.open();
  socket.message({ type: 'session.updated' });
  return { shadow, socket, events };
}

function assertHistory(
  shadow: OmniShadow,
  historyTainted: boolean,
  droppedDeletes: number,
  droppedOrphans: number,
): void {
  assert.equal(shadow.historyTainted, historyTainted);
  assert.equal(shadow.droppedDeletes, droppedDeletes);
  assert.equal(shadow.droppedOrphans, droppedOrphans);

  const explain = shadow.explain();
  assert.equal(explain['history_tainted'], historyTainted);
  assert.equal(explain['dropped_deletes'], droppedDeletes);
  assert.equal(explain['dropped_orphans'], droppedOrphans);
}

function sealAudio(shadow: OmniShadow, seq: number): void {
  shadow.feed(VOICED_PCM);
  shadow.seal(seq, 100);
}

function completeResponse(socket: FakeRealtimeSocket, seq: number): void {
  socket.message({ type: 'response.created' });
  socket.message({
    type: 'response.done',
    response: {
      status: 'completed',
      output: [{ type: 'message', role: 'assistant', id: `assistant-${seq}`, content: [] }],
    },
  });
}

test('历史清理队列未溢出时公开状态和诊断字段均为初值', { timeout: 10_000 }, () => {
  const { shadow } = makeShadow();
  try {
    assert.equal(shadow.currentState, 'ready');
    assertHistory(shadow, false, 0, 0);
  } finally {
    shadow.stop();
  }
});

test('忙时待删队列溢出同步更新状态并异步告警', { timeout: 10_000 }, async () => {
  const overflows: HistoryOverflowInfo[] = [];
  const { shadow, events } = makeShadow((info) => overflows.push(info));

  try {
    sealAudio(shadow, 1);
    assert.equal(shadow.currentState, 'busy');

    shadow.deleteItems(Array.from({ length: 65 }, (_, index) => `id-${index}`));

    assert.equal(overflows.length, 0);
    assertHistory(shadow, true, 1, 0);
    await Promise.resolve();
    assert.deepEqual(overflows, [{ kind: 'delete', droppedId: 'id-0', droppedCount: 1 }]);
    assert.equal(events.length, 0);
    assert.equal(shadow.currentState, 'busy');
  } finally {
    shadow.stop();
  }
});

test('健康连接首批超时后若无人复用，空闲定时器到期仍正常关闭连接', { timeout: 10_000 }, async (t) => {
  t.mock.timers.enable({ apis: ['setTimeout'] });
  const server = await startCosyVoiceServer();
  const tts = makeCosyVoice(server.url, 120, true, 500);

  try {
    tts.warm?.();
    const upstream = silentText();
    const audio = streamAudio(tts, upstream.source);
    await within(upstream.pulled, '未开始读取首批文本');

    t.mock.timers.tick(120);
    await expectFirstTextTimeout(audio);
    assert.equal(server.connections, 1);

    t.mock.timers.tick(500);
    await within(server.firstConnectionClosed, '首批超时后未武装空闲关闭定时器');
  } finally {
    try {
      await server.close();
      tts.close?.();
      await settleSockets();
    } finally {
      t.mock.timers.reset();
    }
  }
});

test('异步 onHistoryOverflow 返回拒绝 Promise 时被隔离，不触发 unhandledRejection', { timeout: 10_000 }, async () => {
  const unhandled: unknown[] = [];
  const overflows: HistoryOverflowInfo[] = [];
  const onUnhandled = (reason: unknown): void => { unhandled.push(reason); };
  const { shadow } = makeShadow(async (info) => {
    overflows.push(info);
    throw new Error('异步溢出回调拒绝');
  });

  process.on('unhandledRejection', onUnhandled);
  try {
    sealAudio(shadow, 1);
    shadow.deleteItems(Array.from({ length: 65 }, (_, index) => `async-id-${index}`));
    await nextTurn();
    await nextTurn();
    assert.deepEqual(overflows, [{ kind: 'delete', droppedId: 'async-id-0', droppedCount: 1 }]);
    assert.deepEqual(unhandled, []);
    assertHistory(shadow, true, 1, 0);
  } finally {
    process.off('unhandledRejection', onUnhandled);
    shadow.stop();
  }
});

test('孤儿队列溢出的回调异常被隔离，后续封段仍可完成', { timeout: 10_000 }, async () => {
  const overflows: HistoryOverflowInfo[] = [];
  const unhandled: unknown[] = [];
  const onUnhandled = (reason: unknown): void => { unhandled.push(reason); };
  const { shadow, socket, events } = makeShadow((info) => {
    overflows.push(info);
    throw new Error('宿主溢出回调失败');
  });

  process.on('unhandledRejection', onUnhandled);
  try {
    socket.rejectDeletes = true;
    for (let seq = 1; seq <= 17; seq += 1) {
      sealAudio(shadow, seq);
      completeResponse(socket, seq);
      // 下一轮开口把上一份未认领的回复交给历史清理队列。
      shadow.restart([]);
    }

    assert.equal(overflows.length, 0);
    await nextTurn();
    assert.deepEqual(overflows, [{ kind: 'orphan', droppedCount: 1 }]);
    assert.deepEqual(unhandled, []);
    assertHistory(shadow, true, 0, 1);
    assert.equal(shadow.currentState, 'ready');
    assert.equal(events.length, 17);

    socket.rejectDeletes = false;
    sealAudio(shadow, 18);
    assert.deepEqual(socket.sent.slice(-2).map((frame) => frame['type']), [
      'input_audio_buffer.commit',
      'response.create',
    ]);
    completeResponse(socket, 18);
    assert.equal(shadow.currentState, 'ready');
    assert.equal(events.length, 18);
    assert.equal(events.at(-1)?.['seq'], 18);
    assert.equal(events.at(-1)?.['status'], 'completed');
  } finally {
    process.off('unhandledRejection', onUnhandled);
    shadow.stop();
  }
});
