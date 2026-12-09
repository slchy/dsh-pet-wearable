/**
 * CosyVoice 加固契约：任务看门狗、握手、缓冲上限、取消收尾、首批文本超时，
 * 以及 Omni 历史清理队列溢出。CosyVoice 部分使用本机假 WS 服务端，不联网。
 */

import assert from 'node:assert/strict';
import { EventEmitter, once } from 'node:events';
import { createServer as createHttpServer } from 'node:http';
import type { Socket } from 'node:net';
import { test } from 'node:test';
import { setImmediate as nextTurn } from 'node:timers/promises';

import WebSocket, { WebSocketServer, type WebSocket as WebSocketClient } from 'ws';

import {
  CosyVoiceError,
  DEFAULT_FIRST_TEXT_TIMEOUT_MS,
  cosyVoiceTts,
} from '../src/cosyvoice.ts';
import { OmniShadow } from '../src/omni/shadow.ts';
import type { HistoryOverflowInfo, RealtimeSocket } from '../src/omni/types.ts';

const API_KEY = Buffer.from([120]).toString();
const VOICED_PCM = Buffer.alloc(160, 0x20);
const setDeadline = globalThis.setTimeout;
const clearDeadline = globalThis.clearTimeout;

type CosyVoice = ReturnType<typeof cosyVoiceTts>;

interface TaskMessage {
  header: {
    action: string;
    task_id: string;
  };
  payload?: {
    input?: {
      text?: string;
    };
  };
}

interface TaskFrame {
  readonly connection: number;
  readonly action: string;
  readonly text: string | undefined;
}

function messageText(data: Buffer | ArrayBuffer | Buffer[]): string {
  if (Array.isArray(data)) return Buffer.concat(data).toString();
  if (data instanceof ArrayBuffer) return Buffer.from(data).toString();
  return data.toString();
}

function parseTaskMessage(data: Buffer | ArrayBuffer | Buffer[]): TaskMessage {
  return JSON.parse(messageText(data)) as TaskMessage;
}

function reply(socket: WebSocketClient, taskId: string, event: string): void {
  if (socket.readyState === WebSocket.OPEN) {
    socket.send(JSON.stringify({ header: { event, task_id: taskId } }));
  }
}

function sendPcm(socket: WebSocketClient): void {
  if (socket.readyState === WebSocket.OPEN) socket.send(VOICED_PCM);
}

function deferred<T = void>(): {
  promise: Promise<T>;
  resolve: (value: T | PromiseLike<T>) => void;
} {
  let resolve!: (value: T | PromiseLike<T>) => void;
  const promise = new Promise<T>((complete) => {
    resolve = complete;
  });
  return { promise, resolve };
}

function pause(milliseconds: number): Promise<void> {
  return new Promise((resolve) => {
    setDeadline(resolve, milliseconds);
  });
}

function within<T>(promise: Promise<T>, milliseconds: number, message: string): Promise<T> {
  return new Promise<T>((resolve, reject) => {
    const timer = setDeadline(() => reject(new Error(message)), milliseconds);
    promise.then(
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

function settleSockets(): Promise<void> {
  return new Promise<void>((resolve) => {
    setDeadline(resolve, 15);
  });
}

async function collectAudio(source: AsyncIterable<Buffer>): Promise<Buffer[]> {
  const chunks: Buffer[] = [];
  for await (const chunk of source) chunks.push(chunk);
  return chunks;
}

async function collectAudioBuffer(source: AsyncIterable<Buffer>): Promise<Buffer> {
  return Buffer.concat(await collectAudio(source));
}

async function expectCosyVoiceErrorWithin(
  operation: () => Promise<unknown>,
  milliseconds = 1_500,
): Promise<CosyVoiceError> {
  let caught: unknown;
  try {
    await within(operation(), milliseconds, '操作未在限定时间内结束');
  } catch (error) {
    caught = error;
  }
  assert.ok(
    caught instanceof CosyVoiceError,
    `预期 CosyVoiceError，实际为 ${caught instanceof Error ? caught.message : String(caught)}`,
  );
  return caught;
}

interface WebSocketServerHandle {
  readonly url: string;
  readonly connections: number;
  readonly frames: TaskFrame[];
  readonly firstRunTask: Promise<void>;
  readonly firstConnectionClosed: Promise<void>;
  close: () => Promise<void>;
}

async function createWebSocketServer(
  onConnection: (socket: WebSocketClient, connectionNumber: number) => void,
): Promise<WebSocketServerHandle> {
  const server = new WebSocketServer({ host: '127.0.0.1', port: 0 });
  await once(server, 'listening');

  const address = server.address();
  assert.ok(address !== null && typeof address !== 'string');
  let connections = 0;
  const frames: TaskFrame[] = [];
  const firstRunTask = deferred<void>();
  const firstConnectionClosed = deferred<void>();

  server.on('connection', (socket) => {
    const connectionNumber = ++connections;
    if (connectionNumber === 1) {
      socket.once('close', () => firstConnectionClosed.resolve());
    }

    socket.on('message', (data) => {
      let message: TaskMessage;
      try {
        message = parseTaskMessage(data);
      } catch {
        return;
      }
      const action = message.header?.action;
      if (typeof action !== 'string') return;
      frames.push({
        connection: connectionNumber,
        action,
        text: message.payload?.input?.text,
      });
      if (connectionNumber === 1 && action === 'run-task') firstRunTask.resolve();
    });

    onConnection(socket, connectionNumber);
  });

  return {
    url: `ws://127.0.0.1:${address.port}`,
    get connections() {
      return connections;
    },
    frames,
    firstRunTask: firstRunTask.promise,
    firstConnectionClosed: firstConnectionClosed.promise,
    close: async () => {
      for (const client of server.clients) client.terminate();
      await new Promise<void>((resolve) => server.close(() => resolve()));
    },
  };
}

async function startCosyVoiceServer(): Promise<WebSocketServerHandle> {
  return createWebSocketServer((socket) => {
    const fedTasks = new Set<string>();
    socket.on('message', (data) => {
      let message: TaskMessage;
      try {
        message = parseTaskMessage(data);
      } catch {
        return;
      }
      const { action, task_id: taskId } = message.header;

      if (action === 'run-task') {
        reply(socket, taskId, 'task-started');
        return;
      }
      if (action === 'continue-task') {
        const text = message.payload?.input?.text;
        if (text !== undefined && text !== '') fedTasks.add(taskId);
        return;
      }
      if (action === 'finish-task') {
        const hasText = fedTasks.delete(taskId);
        if (hasText) sendPcm(socket);
        reply(socket, taskId, hasText ? 'task-finished' : 'task-failed');
      }
    });
  });
}

async function createUpgradeServer(
  firstUpgrade: 'hang' | 'close',
  onConnection: (socket: WebSocketClient, connectionNumber: number) => void,
): Promise<{
  url: string;
  readonly attempts: number;
  readonly connections: number;
  close: () => Promise<void>;
}> {
  const httpServer = createHttpServer();
  const webSocketServer = new WebSocketServer({ noServer: true });
  const sockets = new Set<Socket>();
  let attempts = 0;
  let connections = 0;

  httpServer.on('connection', (socket) => {
    sockets.add(socket);
    socket.on('close', () => sockets.delete(socket));
  });

  httpServer.on('upgrade', (request, socket, head) => {
    attempts += 1;
    if (attempts === 1) {
      if (firstUpgrade === 'close') socket.end();
      return;
    }

    webSocketServer.handleUpgrade(request, socket, head, (webSocket) => {
      connections += 1;
      webSocketServer.emit('connection', webSocket, request);
    });
  });

  webSocketServer.on('connection', (socket) => {
    onConnection(socket, connections);
  });

  await new Promise<void>((resolve) => {
    httpServer.listen(0, '127.0.0.1', () => resolve());
  });

  const address = httpServer.address();
  assert.ok(address !== null && typeof address !== 'string');

  return {
    url: `ws://127.0.0.1:${address.port}`,
    get attempts() {
      return attempts;
    },
    get connections() {
      return connections;
    },
    close: async () => {
      for (const client of webSocketServer.clients) client.terminate();
      for (const socket of sockets) socket.destroy();
      await new Promise<void>((resolve) => httpServer.close(() => resolve()));
      await new Promise<void>((resolve) => webSocketServer.close(() => resolve()));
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
    apiKey: API_KEY,
    url,
    useInstruction,
    firstTextTimeoutMs,
    chunkTimeoutMs: 10_000,
    ...(idleCloseMs === undefined ? {} : { idleCloseMs }),
  });
}

function silentText(): {
  source: AsyncIterable<string>;
  pulled: Promise<void>;
  readonly returned: boolean;
} {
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
    get returned() {
      return returned;
    },
  };
}

function streamAudio(tts: CosyVoice, source: AsyncIterable<string>): Promise<Buffer> {
  assert.ok(tts.synthesizeStream);
  const audio = collectAudioBuffer(tts.synthesizeStream(source));
  void audio.catch(() => {});
  return audio;
}

async function expectFirstTextTimeout(audio: Promise<Buffer>): Promise<void> {
  await assert.rejects(
    within(audio, 1_500, '流式合成未在限定时间内结束'),
    (error: unknown) => {
      assert.ok(error instanceof CosyVoiceError, String(error));
      assert.match(error.message, /等待首批文本超时/u);
      assert.doesNotMatch(error.message, /连接已不可用/u);
      return true;
    },
  );
}

test('synthesize 的首块后静默会超时、关闭连接并释放串行任务槽', { timeout: 10_000 }, async () => {
  const server = await createWebSocketServer((socket, connectionNumber) => {
    socket.on('message', (data) => {
      const message = parseTaskMessage(data);
      if (message.header.action === 'run-task') {
        reply(socket, message.header.task_id, 'task-started');
      }
      if (message.header.action === 'continue-task') sendPcm(socket);
      if (message.header.action === 'finish-task' && connectionNumber > 1) {
        reply(socket, message.header.task_id, 'task-finished');
      }
    });
  });
  const tts = cosyVoiceTts({
    apiKey: API_KEY,
    url: server.url,
    connectTimeoutMs: 2_000,
    chunkTimeoutMs: 150,
    idleCloseMs: 10_000,
  });

  try {
    await expectCosyVoiceErrorWithin(() => collectAudio(tts.synthesize('第一轮')));
    await within(server.firstConnectionClosed, 1_500, '超时连接未关闭');

    const recovered = await within(
      collectAudio(tts.synthesize('第二轮')),
      3_000,
      '超时后串行任务槽未释放',
    );
    assert.equal(recovered.length, 1);
    assert.equal(server.connections, 2);
  } finally {
    tts.close?.();
    await server.close();
  }
});

test('连续音频块刷新任务看门狗，超过单个超时周期仍能正常完成', { timeout: 10_000 }, async () => {
  const CHUNK_COUNT = 10;
  const CHUNK_INTERVAL_MS = 40;
  const WATCHDOG_MS = 300;

  const server = await createWebSocketServer((socket) => {
    socket.on('message', (data) => {
      const message = parseTaskMessage(data);
      if (message.header.action === 'run-task') {
        reply(socket, message.header.task_id, 'task-started');
      }
      if (message.header.action === 'continue-task') {
        let sent = 0;
        const sendNext = (): void => {
          if (socket.readyState !== WebSocket.OPEN) return;
          sendPcm(socket);
          sent += 1;
          if (sent === CHUNK_COUNT) {
            reply(socket, message.header.task_id, 'task-finished');
            return;
          }
          setTimeout(sendNext, CHUNK_INTERVAL_MS);
        };
        setTimeout(sendNext, CHUNK_INTERVAL_MS);
      }
    });
  });
  const tts = cosyVoiceTts({
    apiKey: API_KEY,
    url: server.url,
    connectTimeoutMs: 2_000,
    chunkTimeoutMs: WATCHDOG_MS,
    idleCloseMs: 10_000,
  });

  try {
    const startedAt = performance.now();
    const chunks = await within(
      collectAudio(tts.synthesize('持续输出')),
      5_000,
      '连续音频块期间误触发任务看门狗',
    );
    assert.equal(chunks.length, CHUNK_COUNT);
    assert.ok(
      performance.now() - startedAt > WATCHDOG_MS,
      '整轮必须跨过单个看门狗周期，才能证明每块音频都刷新了定时器',
    );
  } finally {
    tts.close?.();
    await server.close();
  }
});

test('synthesizeStream 在 finish-task 后静默会超时并允许下一轮恢复', { timeout: 10_000 }, async () => {
  let firstFinishReceived = false;
  const server = await createWebSocketServer((socket, connectionNumber) => {
    socket.on('message', (data) => {
      const message = parseTaskMessage(data);
      if (message.header.action === 'run-task') {
        reply(socket, message.header.task_id, 'task-started');
      }
      if (message.header.action === 'finish-task' && connectionNumber === 1) {
        firstFinishReceived = true;
      }
      if (message.header.action === 'continue-task' && connectionNumber > 1) {
        sendPcm(socket);
      }
      if (message.header.action === 'finish-task' && connectionNumber > 1) {
        reply(socket, message.header.task_id, 'task-finished');
      }
    });
  });
  const tts = cosyVoiceTts({
    apiKey: API_KEY,
    url: server.url,
    connectTimeoutMs: 2_000,
    chunkTimeoutMs: 150,
    idleCloseMs: 10_000,
  });

  try {
    const input = async function* (): AsyncGenerator<string> {
      yield '流式文本';
    };

    await expectCosyVoiceErrorWithin(
      () => collectAudio(tts.synthesizeStream!(input())),
      2_000,
    );
    assert.equal(firstFinishReceived, true);

    const recovered = await within(
      collectAudio(tts.synthesize('恢复合成')),
      3_000,
      '流式任务超时后串行任务槽未释放',
    );
    assert.equal(recovered.length, 1);
    assert.equal(server.connections, 2);
  } finally {
    tts.close?.();
    await server.close();
  }
});

test('握手挂起会超时拒绝并清空 connecting，后续调用可重试', { timeout: 10_000 }, async () => {
  const server = await createUpgradeServer('hang', (socket) => {
    socket.on('message', (data) => {
      const message = parseTaskMessage(data);
      if (message.header.action === 'run-task') {
        reply(socket, message.header.task_id, 'task-started');
      }
      if (message.header.action === 'continue-task') sendPcm(socket);
      if (message.header.action === 'finish-task') {
        reply(socket, message.header.task_id, 'task-finished');
      }
    });
  });
  const tts = cosyVoiceTts({
    apiKey: API_KEY,
    url: server.url,
    connectTimeoutMs: 300,
    chunkTimeoutMs: 500,
    idleCloseMs: 10_000,
  });

  try {
    await expectCosyVoiceErrorWithin(() => collectAudio(tts.synthesize('握手超时')));
    await pause(10);

    const recovered = await within(
      collectAudio(tts.synthesize('重试连接')),
      3_000,
      '握手超时后 connecting 未释放',
    );
    assert.equal(recovered.length, 1);
    assert.equal(server.attempts, 2);
    assert.equal(server.connections, 1);
  } finally {
    tts.close?.();
    await server.close();
  }
});

test('握手期间无错误直接关闭会快速失败并允许后续调用重连', { timeout: 10_000 }, async () => {
  const server = await createUpgradeServer('close', (socket) => {
    socket.on('message', (data) => {
      const message = parseTaskMessage(data);
      if (message.header.action === 'run-task') {
        reply(socket, message.header.task_id, 'task-started');
      }
      if (message.header.action === 'continue-task') sendPcm(socket);
      if (message.header.action === 'finish-task') {
        reply(socket, message.header.task_id, 'task-finished');
      }
    });
  });
  const tts = cosyVoiceTts({
    apiKey: API_KEY,
    url: server.url,
    connectTimeoutMs: 300,
    chunkTimeoutMs: 200,
    idleCloseMs: 10_000,
  });

  try {
    await expectCosyVoiceErrorWithin(() => collectAudio(tts.synthesize('握手中断')));
    await pause(10);

    const recovered = await within(
      collectAudio(tts.synthesize('重新连接')),
      3_000,
      '握手关闭后 connecting 未释放',
    );
    assert.equal(recovered.length, 1);
    assert.equal(server.attempts, 2);
    assert.equal(server.connections, 1);
  } finally {
    tts.close?.();
    await server.close();
  }
});

test('pump 限制缓冲音频块数量，超限关闭连接并允许重建', { timeout: 10_000 }, async () => {
  const server = await createWebSocketServer((socket, connectionNumber) => {
    socket.on('message', (data) => {
      const message = parseTaskMessage(data);
      if (message.header.action === 'run-task') {
        reply(socket, message.header.task_id, 'task-started');
      }
      if (message.header.action === 'continue-task') {
        const count = connectionNumber === 1 ? 12 : 1;
        for (let index = 0; index < count; index += 1) sendPcm(socket);
      }
      if (message.header.action === 'finish-task') {
        reply(socket, message.header.task_id, 'task-finished');
      }
    });
  });
  const tts = cosyVoiceTts({
    apiKey: API_KEY,
    url: server.url,
    connectTimeoutMs: 2_000,
    chunkTimeoutMs: 500,
    maxBufferedChunks: 3,
    idleCloseMs: 10_000,
  });

  try {
    const iterator = tts.synthesize('大量音频')[Symbol.asyncIterator]();
    const first = await within(iterator.next(), 1_500, '没有收到首块音频');
    assert.equal(first.done, false);
    assert.deepEqual(first.value, VOICED_PCM);

    const remaining = (async () => {
      for (;;) {
        const next = await iterator.next();
        if (next.done) return;
      }
    })();

    await expectCosyVoiceErrorWithin(() => remaining, 3_000);
    const recovered = await within(
      collectAudio(tts.synthesize('恢复合成')),
      3_000,
      '缓冲超限后连接未能重建',
    );
    assert.equal(recovered.length, 1);
    assert.equal(server.connections, 2);
  } finally {
    tts.close?.();
    await server.close();
  }
});

test('流式消费者提前退出会关闭上游迭代器且不发送 finish-task', { timeout: 10_000 }, async () => {
  const connectionFinishes: boolean[] = [];
  const server = await createWebSocketServer((socket, connectionNumber) => {
    connectionFinishes[connectionNumber - 1] = false;
    socket.on('message', (data) => {
      const message = parseTaskMessage(data);
      if (message.header.action === 'run-task') {
        reply(socket, message.header.task_id, 'task-started');
      }
      if (message.header.action === 'continue-task') sendPcm(socket);
      if (message.header.action === 'finish-task') {
        connectionFinishes[connectionNumber - 1] = true;
        if (connectionNumber > 1) {
          reply(socket, message.header.task_id, 'task-finished');
        }
      }
    });
  });
  let pendingRelease: (() => void) | undefined;
  const generatorClosed = deferred<void>();
  let generatorClosedFlag = false;
  const tts = cosyVoiceTts({
    apiKey: API_KEY,
    url: server.url,
    connectTimeoutMs: 2_000,
    chunkTimeoutMs: 500,
    idleCloseMs: 10_000,
  });

  try {
    const source = (async function* (): AsyncGenerator<string> {
      try {
        yield '第一段文本';
        await new Promise<void>((resolve) => {
          pendingRelease = resolve;
        });
      } finally {
        generatorClosedFlag = true;
        generatorClosed.resolve();
      }
    })();

    const originalReturn = source.return.bind(source);
    Object.defineProperty(source, 'return', {
      configurable: true,
      value: (value?: string) => {
        pendingRelease?.();
        return originalReturn(value);
      },
    });

    let receivedAudio = false;
    for await (const chunk of tts.synthesizeStream!(source)) {
      assert.deepEqual(chunk, VOICED_PCM);
      receivedAudio = true;
      break;
    }

    assert.equal(receivedAudio, true);
    await within(generatorClosed.promise, 3_000, '消费者退出后上游生成器未及时关闭');
    assert.equal(generatorClosedFlag, true);
    assert.equal(connectionFinishes[0], false);

    const recovered = await within(
      collectAudio(tts.synthesize('下一轮合成')),
      3_000,
      '取消的上游迭代器阻塞了下一轮合成',
    );
    assert.equal(recovered.length, 1);
    assert.equal(server.connections, 2);
  } finally {
    pendingRelease?.();
    tts.close?.();
    await server.close();
  }
});

test('已完成任务在消费者提前退出后仍启动空闲关闭看门狗', { timeout: 10_000 }, async () => {
  const taskFinishedSent = deferred<void>();
  const server = await createWebSocketServer((socket) => {
    socket.on('message', (data) => {
      const message = parseTaskMessage(data);
      if (message.header.action === 'run-task') {
        reply(socket, message.header.task_id, 'task-started');
      }
      if (message.header.action === 'continue-task') sendPcm(socket);
      if (message.header.action === 'finish-task') {
        sendPcm(socket);
        reply(socket, message.header.task_id, 'task-finished');
        taskFinishedSent.resolve();
      }
    });
  });
  const tts = cosyVoiceTts({
    apiKey: API_KEY,
    url: server.url,
    connectTimeoutMs: 2_000,
    chunkTimeoutMs: 300,
    idleCloseMs: 300,
  });

  try {
    async function* delayFirstChunk<T>(source: AsyncIterable<T>): AsyncGenerator<T> {
      const iterator = source[Symbol.asyncIterator]();
      try {
        const firstPending = iterator.next();
        await taskFinishedSent.promise;
        for (let turn = 0; turn < 5; turn += 1) await nextTurn();
        const first = await firstPending;
        if (!first.done) yield first.value;
      } finally {
        await iterator.return?.();
      }
    }

    let receivedAudio = false;
    for await (const chunk of delayFirstChunk(tts.synthesize('完成后提前退出'))) {
      assert.deepEqual(chunk, VOICED_PCM);
      receivedAudio = true;
      break;
    }

    assert.equal(receivedAudio, true);
    assert.equal(server.connections, 1);

    tts.warm?.();
    await pause(20);
    assert.equal(server.connections, 1);

    await within(server.firstConnectionClosed, 3_000, '提前退出后空闲看门狗未关闭连接');
  } finally {
    tts.close?.();
    await server.close();
  }
});

test('健康空闲连接等待首批文本超时后仍可复用', { timeout: 10_000 }, async (t) => {
  t.mock.timers.enable({ apis: ['setTimeout'] });
  const server = await startCosyVoiceServer();
  const tts = makeCosyVoice(server.url, 120);

  try {
    tts.warm?.();
    const upstream = silentText();
    const audio = streamAudio(tts, upstream.source);
    await within(upstream.pulled, 1_500, '未开始读取首批文本');

    t.mock.timers.tick(119);
    await nextTurn();
    assert.equal(upstream.returned, false);
    t.mock.timers.tick(1);
    await expectFirstTextTimeout(audio);

    assert.equal(upstream.returned, true);
    assert.deepEqual(server.frames, []);
    assert.deepEqual(
      await within(collectAudioBuffer(tts.synthesize('下一句')), 1_500, '超时后的合成未完成'),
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
    await within(server.firstRunTask, 1_500, '服务端未收到预开任务');

    const upstream = silentText();
    const audio = streamAudio(tts, upstream.source);
    await within(upstream.pulled, 1_500, '预开后未开始读取首批文本');
    t.mock.timers.tick(120);
    await expectFirstTextTimeout(audio);

    const [recoveredAudio] = await Promise.all([
      within(collectAudioBuffer(tts.synthesize('恢复合成')), 3_000, '预开超时后的合成未完成'),
      within(server.firstConnectionClosed, 3_000, '空预开任务所在的连接未关闭'),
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
    await within(pulled.promise, 1_500, '未开始读取延迟正文');
    t.mock.timers.tick(delayMs);
    text.resolve('延迟正文');
    assert.deepEqual(await within(audio, 3_000, '延迟正文未完成合成'), VOICED_PCM);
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
        pulled: within(upstream.pulled, 1_500, `${value} 配置下未开始读取首批文本`),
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

test('健康连接首批超时后若无人复用，空闲定时器到期仍正常关闭连接', { timeout: 10_000 }, async (t) => {
  t.mock.timers.enable({ apis: ['setTimeout'] });
  const server = await startCosyVoiceServer();
  const tts = makeCosyVoice(server.url, 120, true, 500);

  try {
    tts.warm?.();
    const upstream = silentText();
    const audio = streamAudio(tts, upstream.source);
    await within(upstream.pulled, 1_500, '未开始读取首批文本');

    t.mock.timers.tick(120);
    await expectFirstTextTimeout(audio);
    assert.equal(server.connections, 1);

    t.mock.timers.tick(500);
    await within(server.firstConnectionClosed, 1_500, '首批超时后未武装空闲关闭定时器');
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

function makeShadow(onHistoryOverflow?: (info: HistoryOverflowInfo) => void): {
  shadow: OmniShadow;
  socket: FakeRealtimeSocket;
  events: Array<Record<string, unknown>>;
} {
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
