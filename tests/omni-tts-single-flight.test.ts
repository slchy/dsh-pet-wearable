/**
 * `omni-tts` 的并发串行契约（`waitIdle` 必须真的互斥）。
 *
 * 朗读连接只有一条；两条合成同时进来时，第二条必须等第一条**完全收尾**
 * （服务端已发 `response.done`）之后再发自己的 `conversation.item.create` /
 * `response.create`。服务端忙时会直接丢掉新的 `response.create`，不排队。
 *
 * 这里全部用假 socket + 受控事件：不建真连接，也不靠 sleep 猜时序。
 * 两个并发合成在握手完成前一起起跑，正好把「先检查 inflight、再置位」的
 * 竞态窗口稳定露出来。
 */
import assert from 'node:assert/strict';
import { test } from 'node:test';

import { omniTts, type RealtimeLike } from '../src/omni-tts.ts';

interface Sent {
  type: string;
  item_id?: string;
  item?: { id?: string; role?: string; content?: Array<{ type?: string; text?: string }> };
  session?: { instructions?: string; tools?: unknown };
}

type Handler = (...args: never[]) => void;

class FakeSocket {
  readyState = 0;
  readonly sent: Sent[] = [];
  private readonly handlers = new Map<string, Handler[]>();

  send(data: string): void {
    this.sent.push(JSON.parse(data) as Sent);
  }

  close(): void {
    this.readyState = 3;
  }

  on(event: string, cb: Handler): void {
    const list = this.handlers.get(event) ?? [];
    list.push(cb);
    this.handlers.set(event, list);
  }

  private emit(event: string, ...args: unknown[]): void {
    for (const cb of this.handlers.get(event) ?? []) {
      (cb as (...handlerArgs: unknown[]) => void)(...args);
    }
  }

  open(): void {
    this.readyState = 1;
    this.emit('open');
  }

  message(obj: unknown): void {
    this.emit('message', Buffer.from(JSON.stringify(obj)));
  }

  typeCount(type: string): number {
    return this.sent.filter((entry) => entry.type === type).length;
  }
}

interface Rig {
  readonly tts: ReturnType<typeof omniTts>;
  readonly sockets: FakeSocket[];
}

function makeRig(): Rig {
  const sockets: FakeSocket[] = [];
  const tts = omniTts({
    apiKey: 'test-key',
    log: () => {},
    connectTimeoutMs: 1_000,
    responseTimeoutMs: 1_000,
    socketFactory: () => {
      const socket = new FakeSocket();
      sockets.push(socket);
      return socket as unknown as RealtimeLike;
    },
  });
  return { tts, sockets };
}

/** 让出事件循环，把已排队的微任务全部跑完；不是等墙钟。 */
async function flush(times = 1): Promise<void> {
  for (let i = 0; i < times; i += 1) {
    await new Promise<void>((resolve) => { setImmediate(resolve); });
  }
}

async function until(
  predicate: () => boolean,
  message: string,
  attempts = 100,
): Promise<void> {
  for (let i = 0; i < attempts; i += 1) {
    if (predicate()) return;
    await flush(1);
  }
  assert.fail(message);
}

function beginResponse(socket: FakeSocket, seq: number, byte: number): void {
  socket.message({
    type: 'conversation.item.created',
    item: { id: `item_u${seq}`, role: 'user' },
  });
  socket.message({
    type: 'response.output_item.added',
    item: { id: `item_a${seq}`, role: 'assistant' },
  });
  socket.message({
    type: 'response.audio.delta',
    delta: Buffer.from([byte]).toString('base64'),
  });
}

function finishResponse(socket: FakeSocket, status = 'completed'): void {
  socket.message({ type: 'response.done', response: { status } });
}

/**
 * 测试失败时也要把还挂在 `take()` / 等待者上的协程放走，否则清理阶段的
 * 30 s 超时会把一次 RED 拖成「永久挂起」。
 */
async function dispose(rig: Rig, pending: ReadonlyArray<Promise<unknown>>): Promise<void> {
  for (const socket of rig.sockets) {
    for (let i = 0; i < 3; i += 1) {
      socket.message({ type: 'response.done', response: { status: 'cancelled' } });
    }
  }
  await flush(3);
  rig.tts.close?.();
  await Promise.allSettled(pending);
}

test('两个并发合成：同一连接同一时刻只有一个活跃 response.create，第二个等第一个 done', { timeout: 5_000 }, async () => {
  const rig = makeRig();
  const firstChunks: Buffer[] = [];
  const secondChunks: Buffer[] = [];
  const first = (async () => {
    for await (const chunk of rig.tts.synthesize('第一段。')) firstChunks.push(chunk);
  })();
  const second = (async () => {
    for await (const chunk of rig.tts.synthesize('第二段。')) secondChunks.push(chunk);
  })();
  const pending: Promise<unknown>[] = [first, second];

  try {
    await until(() => rig.sockets.length === 1, '两个并发合成应复用同一条连接');
    const socket = rig.sockets[0]!;
    socket.open();
    await flush(1);
    socket.message({ type: 'session.updated' });
    await until(
      () => socket.typeCount('response.create') >= 1,
      '第一个合成应在握手完成后发 response.create',
    );
    await flush(6);

    // 当前实现的有效 RED：两个协程都先看到 inflight=false，再各自置位，
    // 于是第一条 response 还没收到 done，这里已经有两条 item.create / response.create。
    assert.equal(
      socket.typeCount('response.create'),
      1,
      '第一个 response 还没 done，第二条 response.create 不许发（服务端会直接丢）',
    );
    assert.equal(
      socket.typeCount('conversation.item.create'),
      1,
      '第一个 response 还没 done，第二条 conversation.item.create 不许发',
    );

    beginResponse(socket, 1, 1);
    await flush(2);
    assert.equal(firstChunks.length, 1, '第一段应收到自己的音频块');
    assert.equal(secondChunks.length, 0, '第一段还在响，第二段不许出声');

    finishResponse(socket);
    await first;
    await until(
      () => socket.typeCount('response.create') === 2,
      '第一个 response.done 之后，第二个合成才应发出自己的 response.create',
    );
    assert.equal(
      socket.typeCount('conversation.item.create'),
      2,
      '两段各一条 user item，第二段不能在 done 之前先插进来',
    );

    beginResponse(socket, 2, 3);
    finishResponse(socket);
    await second;

    assert.equal(firstChunks.length, 1);
    assert.equal(firstChunks[0]?.[0], 1, '第一段只拿第一段的音频');
    assert.equal(secondChunks.length, 1);
    assert.equal(secondChunks[0]?.[0], 3, '第二段只拿第二段的音频，不能串流');
    assert.equal(rig.sockets.length, 1, '两条合成应始终复用同一条连接');
    assert.equal(socket.typeCount('session.update'), 1, '只握手一次');
    assert.equal(socket.typeCount('conversation.item.create'), 2, '两条合成各一条，不能双发');
    assert.equal(socket.typeCount('response.create'), 2, '两条合成各一条，不能双发');
  } finally {
    await dispose(rig, pending);
  }
});

test('异常收尾（调用方放弃）也要释放等待者：cancel 确认后第二条才继续', { timeout: 5_000 }, async () => {
  const rig = makeRig();
  const secondChunks: Buffer[] = [];
  const firstIter = rig.tts.synthesize('第一段。')[Symbol.asyncIterator]();
  const firstNext = firstIter.next();
  const pending: Promise<unknown>[] = [firstNext];
  let returned = false;

  try {
    await until(() => rig.sockets.length === 1, '第一条合成应先建连');
    const socket = rig.sockets[0]!;
    socket.open();
    await flush(1);
    socket.message({ type: 'session.updated' });
    await until(
      () => socket.typeCount('response.create') === 1,
      '第一条合成应发出 response.create',
    );

    beginResponse(socket, 1, 1);
    const firstChunk = await firstNext;
    assert.equal(firstChunk.done, false);
    assert.equal((firstChunk.value as Buffer)[0], 1);

    const second = (async () => {
      for await (const chunk of rig.tts.synthesize('第二段。')) secondChunks.push(chunk);
    })();
    pending.push(second);
    await flush(4);
    assert.equal(
      socket.typeCount('response.create'),
      1,
      '第一条还在飞，第二个必须排队，不能双发 response.create',
    );

    // 调用方不要这一条了（插话 / 回执被顶掉）：服务端收到 cancel 并回 done 之后，
    // 等待者必须被放行；不能因为异常路径忘了 release 而永久挂起。
    const returning = firstIter.return!(undefined);
    returned = true;
    pending.push(returning);
    await flush(2);
    assert.ok(
      socket.sent.some((entry) => entry.type === 'response.cancel'),
      '放弃时要让服务端停下',
    );

    socket.message({ type: 'response.done', response: { status: 'cancelled' } });
    await returning;
    await until(
      () => socket.typeCount('response.create') === 2,
      '放弃并确认 done 之后，等待者应被释放，第二个合成应继续',
    );

    beginResponse(socket, 2, 3);
    finishResponse(socket);
    await second;

    assert.equal(secondChunks.length, 1);
    assert.equal(secondChunks[0]?.[0], 3, '第二条要拿到自己的音频，不能接着念第一条的');
    assert.equal(socket.typeCount('conversation.item.create'), 2, '两条合成各一条 user item，被放弃的也算自己那条');
    assert.equal(socket.typeCount('response.create'), 2);
    assert.equal(rig.sockets.length, 1, '放弃一条 response 不需要重连');
  } finally {
    if (!returned) {
      void firstIter.return?.(undefined);
    }
    await dispose(rig, pending);
  }
});

test('异常收尾（服务端 error）释放等待者：重连后第二条继续，不会永久挂起', { timeout: 5_000 }, async () => {
  const rig = makeRig();
  const firstChunks: Buffer[] = [];
  const secondChunks: Buffer[] = [];
  const first = (async () => {
    for await (const chunk of rig.tts.synthesize('第一段。')) firstChunks.push(chunk);
  })();
  const pending: Promise<unknown>[] = [first];

  try {
    await until(() => rig.sockets.length === 1, '第一条合成应先建连');
    const socket0 = rig.sockets[0]!;
    socket0.open();
    await flush(1);
    socket0.message({ type: 'session.updated' });
    await until(
      () => socket0.typeCount('response.create') === 1,
      '第一条合成应发出 response.create',
    );

    const second = (async () => {
      for await (const chunk of rig.tts.synthesize('第二段。')) secondChunks.push(chunk);
    })();
    pending.push(second);
    await flush(4);
    assert.equal(
      socket0.typeCount('response.create'),
      1,
      '第一条还在飞，第二个必须排队，不能双发 response.create',
    );

    // 第一条异常收尾：连接被弃掉，等待者必须被放行（而不是永远等 response.done）。
    socket0.message({ type: 'error', error: { message: 'boom' } });
    await first;
    await until(() => rig.sockets.length === 2, 'error 之后等待者应被释放并重连');
    assert.equal(socket0.readyState, 3, '异常收尾要弃掉旧连接');

    const socket1 = rig.sockets[1]!;
    socket1.open();
    await flush(1);
    socket1.message({ type: 'session.updated' });
    await until(
      () => socket1.typeCount('response.create') === 1,
      '第二个合成应在新连接上继续，不能永久挂起',
    );

    beginResponse(socket1, 2, 3);
    finishResponse(socket1);
    await second;

    assert.equal(firstChunks.length, 0, '异常收尾的第一条不能吐出残留音频');
    assert.equal(secondChunks.length, 1);
    assert.equal(secondChunks[0]?.[0], 3, '第二条应在重连后正常拿到自己的音频');
    assert.equal(rig.sockets.length, 2, '旧连接弃掉后只重建一次');
    assert.equal(socket1.typeCount('response.create'), 1);
  } finally {
    await dispose(rig, pending);
  }
});