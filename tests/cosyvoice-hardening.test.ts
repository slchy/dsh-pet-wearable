import assert from 'node:assert/strict';
import { createServer as createHttpServer } from 'node:http';
import type { Socket } from 'node:net';
import { test } from 'node:test';
import WebSocket, { WebSocketServer, type WebSocket as WebSocketClient } from 'ws';

import { CosyVoiceError, cosyVoiceTts } from '../src/cosyvoice.ts';

const API_KEY = Buffer.from([120]).toString();
const VOICED_PCM = Buffer.alloc(160, 0x20);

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

function parseTaskMessage(data: Buffer | ArrayBuffer | Buffer[]): TaskMessage {
  return JSON.parse(data.toString()) as TaskMessage;
}

function reply(socket: WebSocketClient, taskId: string, event: string): void {
  if (socket.readyState === WebSocket.OPEN) {
    socket.send(JSON.stringify({ header: { event, task_id: taskId } }));
  }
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
  return new Promise((resolve) => setTimeout(resolve, milliseconds));
}

function within<T>(promise: Promise<T>, milliseconds: number, message: string): Promise<T> {
  return new Promise<T>((resolve, reject) => {
    const timer = setTimeout(() => reject(new Error(message)), milliseconds);
    promise.then(
      (value) => {
        clearTimeout(timer);
        resolve(value);
      },
      (error: unknown) => {
        clearTimeout(timer);
        reject(error);
      },
    );
  });
}

async function collectAudio(source: AsyncIterable<Buffer>): Promise<Buffer[]> {
  const chunks: Buffer[] = [];
  for await (const chunk of source) chunks.push(chunk);
  return chunks;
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

async function createWebSocketServer(
  onConnection: (socket: WebSocketClient, connectionNumber: number) => void,
): Promise<{
  url: string;
  readonly connections: number;
  close: () => Promise<void>;
}> {
  const server = new WebSocketServer({ host: '127.0.0.1', port: 0 });
  await new Promise<void>((resolve) => server.once('listening', resolve));

  const address = server.address();
  assert.ok(address !== null && typeof address !== 'string');
  let connections = 0;

  server.on('connection', (socket) => {
    connections += 1;
    onConnection(socket, connections);
  });

  return {
    url: `ws://127.0.0.1:${address.port}`,
    get connections() {
      return connections;
    },
    close: async () => {
      for (const client of server.clients) client.terminate();
      await new Promise<void>((resolve) => server.close(() => resolve()));
    },
  };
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

test('synthesize 的首块后静默会超时、关闭连接并释放串行任务槽', { timeout: 10_000 }, async () => {
  const firstConnectionClosed = deferred<void>();
  const server = await createWebSocketServer((socket, connectionNumber) => {
    if (connectionNumber === 1) socket.once('close', () => firstConnectionClosed.resolve());

    socket.on('message', (data) => {
      const message = parseTaskMessage(data);
      if (message.header.action === 'run-task') {
        reply(socket, message.header.task_id, 'task-started');
      }
      if (message.header.action === 'continue-task') {
        socket.send(VOICED_PCM);
      }
      if (message.header.action === 'finish-task' && connectionNumber > 1) {
        reply(socket, message.header.task_id, 'task-finished');
      }
    });
  });
  let tts: ReturnType<typeof cosyVoiceTts> | undefined;

  try {
    tts = cosyVoiceTts({
      apiKey: API_KEY,
      url: server.url,
      connectTimeoutMs: 250,
      chunkTimeoutMs: 80,
      idleCloseMs: 10_000,
    });

    await expectCosyVoiceErrorWithin(() => collectAudio(tts!.synthesize('第一轮')));
    await within(firstConnectionClosed.promise, 1_500, '超时连接未关闭');

    const recovered = await within(
      collectAudio(tts.synthesize('第二轮')),
      1_500,
      '超时后串行任务槽未释放',
    );
    assert.equal(recovered.length, 1);
    assert.equal(server.connections, 2);
  } finally {
    tts?.close?.();
    await server.close();
  }
});

test('连续音频块刷新任务看门狗，超过单个超时周期仍能正常完成', { timeout: 10_000 }, async () => {
  const server = await createWebSocketServer((socket) => {
    socket.on('message', (data) => {
      const message = parseTaskMessage(data);
      if (message.header.action === 'run-task') {
        reply(socket, message.header.task_id, 'task-started');
      }
      if (message.header.action === 'continue-task') {
        let sent = 0;
        const timer = setInterval(() => {
          socket.send(VOICED_PCM);
          sent += 1;
          if (sent === 4) {
            clearInterval(timer);
            reply(socket, message.header.task_id, 'task-finished');
          }
        }, 50);
      }
    });
  });
  let tts: ReturnType<typeof cosyVoiceTts> | undefined;

  try {
    tts = cosyVoiceTts({
      apiKey: API_KEY,
      url: server.url,
      chunkTimeoutMs: 150,
      idleCloseMs: 10_000,
    });

    const chunks = await within(
      collectAudio(tts.synthesize('持续输出')),
      1_500,
      '连续音频块期间误触发任务看门狗',
    );
    assert.equal(chunks.length, 4);
  } finally {
    tts?.close?.();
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
        socket.send(VOICED_PCM);
      }
      if (message.header.action === 'finish-task' && connectionNumber > 1) {
        reply(socket, message.header.task_id, 'task-finished');
      }
    });
  });
  let tts: ReturnType<typeof cosyVoiceTts> | undefined;

  try {
    tts = cosyVoiceTts({
      apiKey: API_KEY,
      url: server.url,
      connectTimeoutMs: 250,
      chunkTimeoutMs: 80,
      idleCloseMs: 10_000,
    });

    const input = async function* (): AsyncGenerator<string> {
      yield '流式文本';
    };

    await expectCosyVoiceErrorWithin(() => collectAudio(tts!.synthesizeStream!(input())));
    assert.equal(firstFinishReceived, true);

    const recovered = await within(
      collectAudio(tts.synthesize('恢复合成')),
      1_500,
      '流式任务超时后串行任务槽未释放',
    );
    assert.equal(recovered.length, 1);
    assert.equal(server.connections, 2);
  } finally {
    tts?.close?.();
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
      if (message.header.action === 'continue-task') socket.send(VOICED_PCM);
      if (message.header.action === 'finish-task') {
        reply(socket, message.header.task_id, 'task-finished');
      }
    });
  });
  let tts: ReturnType<typeof cosyVoiceTts> | undefined;

  try {
    tts = cosyVoiceTts({
      apiKey: API_KEY,
      url: server.url,
      connectTimeoutMs: 200,
      chunkTimeoutMs: 500,
      idleCloseMs: 10_000,
    });

    await expectCosyVoiceErrorWithin(() => collectAudio(tts!.synthesize('握手超时')));
    await pause(10);

    const recovered = await within(
      collectAudio(tts.synthesize('重试连接')),
      1_500,
      '握手超时后 connecting 未释放',
    );
    assert.equal(recovered.length, 1);
    assert.equal(server.attempts, 2);
    assert.equal(server.connections, 1);
  } finally {
    tts?.close?.();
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
      if (message.header.action === 'continue-task') socket.send(VOICED_PCM);
      if (message.header.action === 'finish-task') {
        reply(socket, message.header.task_id, 'task-finished');
      }
    });
  });
  let tts: ReturnType<typeof cosyVoiceTts> | undefined;

  try {
    tts = cosyVoiceTts({
      apiKey: API_KEY,
      url: server.url,
      connectTimeoutMs: 300,
      chunkTimeoutMs: 200,
      idleCloseMs: 10_000,
    });

    await expectCosyVoiceErrorWithin(() => collectAudio(tts!.synthesize('握手中断')));
    await pause(10);

    const recovered = await within(
      collectAudio(tts.synthesize('重新连接')),
      1_500,
      '握手关闭后 connecting 未释放',
    );
    assert.equal(recovered.length, 1);
    assert.equal(server.attempts, 2);
    assert.equal(server.connections, 1);
  } finally {
    tts?.close?.();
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
        for (let index = 0; index < count; index += 1) socket.send(VOICED_PCM);
      }
      if (message.header.action === 'finish-task') {
        reply(socket, message.header.task_id, 'task-finished');
      }
    });
  });
  const firstConnectionClosed = deferred<void>();
  let tts: ReturnType<typeof cosyVoiceTts> | undefined;

  try {
    tts = cosyVoiceTts({
      apiKey: API_KEY,
      url: server.url,
      chunkTimeoutMs: 500,
      maxBufferedChunks: 3,
      idleCloseMs: 10_000,
    });

    const iterator = tts.synthesize('大量音频')[Symbol.asyncIterator]();
    const first = await within(iterator.next(), 1_500, '没有收到首块音频');
    assert.equal(first.done, false);
    assert.deepEqual(first.value, VOICED_PCM);

    await within(
      new Promise<void>((resolve) => {
        const check = (): void => {
          if (server.connections > 0) {
            resolve();
            return;
          }
          setTimeout(check, 5);
        };
        check();
      }),
      100,
      'WebSocket 连接未建立',
    );

    const remaining = (async () => {
      for (;;) {
        const next = await iterator.next();
        if (next.done) return;
      }
    })();

    await expectCosyVoiceErrorWithin(() => remaining);
    const recovered = await within(
      collectAudio(tts.synthesize('恢复合成')),
      1_500,
      '缓冲超限后连接未能重建',
    );
    assert.equal(recovered.length, 1);
    assert.equal(server.connections, 2);
  } finally {
    tts?.close?.();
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
      if (message.header.action === 'continue-task') socket.send(VOICED_PCM);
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
  let tts: ReturnType<typeof cosyVoiceTts> | undefined;

  try {
    tts = cosyVoiceTts({
      apiKey: API_KEY,
      url: server.url,
      connectTimeoutMs: 60,
      chunkTimeoutMs: 500,
      idleCloseMs: 10_000,
    });

    let generatorClosedFlag = false;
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
    await within(generatorClosed.promise, 1_500, '消费者退出后上游生成器未及时关闭');
    assert.equal(generatorClosedFlag, true);
    assert.equal(connectionFinishes[0], false);

    const recovered = await within(
      collectAudio(tts.synthesize('下一轮合成')),
      1_500,
      '取消的上游迭代器阻塞了下一轮合成',
    );
    assert.equal(recovered.length, 1);
    assert.equal(server.connections, 2);
  } finally {
    pendingRelease?.();
    tts?.close?.();
    await server.close();
  }
});

test('已完成任务在消费者提前退出后仍启动空闲关闭看门狗', { timeout: 10_000 }, async () => {
  const taskFinishedSent = deferred<void>();
  const clientClosed = deferred<void>();
  const server = await createWebSocketServer((socket) => {
    socket.once('close', () => clientClosed.resolve());
    socket.on('message', (data) => {
      const message = parseTaskMessage(data);
      if (message.header.action === 'run-task') {
        reply(socket, message.header.task_id, 'task-started');
      }
      if (message.header.action === 'continue-task') {
        socket.send(VOICED_PCM);
      }
      if (message.header.action === 'finish-task') {
        socket.send(VOICED_PCM);
        reply(socket, message.header.task_id, 'task-finished');
        taskFinishedSent.resolve();
      }
    });
  });
  let tts: ReturnType<typeof cosyVoiceTts> | undefined;

  try {
    tts = cosyVoiceTts({
      apiKey: API_KEY,
      url: server.url,
      connectTimeoutMs: 60,
      chunkTimeoutMs: 200,
      idleCloseMs: 60,
    });

    async function* delayFirstChunk<T>(
      source: AsyncIterable<T>,
    ): AsyncGenerator<T> {
      const iterator = source[Symbol.asyncIterator]();
      try {
        const firstPending = iterator.next();
        await taskFinishedSent.promise;
        await pause(20);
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
    await pause(10);
    assert.equal(server.connections, 1);

    await within(clientClosed.promise, 1_500, '提前退出后空闲看门狗未关闭连接');
  } finally {
    tts?.close?.();
    await server.close();
  }
});
