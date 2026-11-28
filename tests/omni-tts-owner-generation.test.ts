/**
 * `omni-tts` 单飞槽的**槽主代次**契约。
 *
 * 槽位所有者不能只看「当前是不是 1 号票」：强制清场（连接被弃掉）之后，旧协程
 * 可能还停在半路，稍后才走到自己的收尾分支。如果新槽主又拿到同一个票号，旧协程
 * 的 `releaseIdle(旧票)` 就会把新槽主放掉 —— 等待者提前进入，在同一条连接上发出
 * 第二条 `response.create`，两条合成并行。
 *
 * 这里全部用假 socket + 受控事件：不建真连接，也不靠 sleep 猜时序。A 停在
 * `yield` 上（仍占着槽），强制清场后让 B 在新连接上拿槽，再让 A 迟到地继续一步，
 * 检查 B 是否仍是唯一活动合成。最后用正常的 A→B 顺序作对照。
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

test(
  '强制清场后：旧槽主迟到收尾不得放走 B，B 仍是唯一活动合成',
  { timeout: 5_000 },
  async () => {
    const rig = makeRig();
    const bChunks: Buffer[] = [];
    const cChunks: Buffer[] = [];

    const a = rig.tts.synthesize('A 段。')[Symbol.asyncIterator]();
    const aFirst = a.next();
    const pending: Promise<unknown>[] = [aFirst];
    let b: Promise<void> | null = null;
    let c: Promise<void> | null = null;

    try {
      await until(() => rig.sockets.length === 1, 'A 应先建立连接');
      const socketA = rig.sockets[0]!;
      socketA.open();
      await flush(1);
      socketA.message({ type: 'session.updated' });
      await until(
        () => socketA.typeCount('response.create') === 1,
        'A 应占槽并发出自己的 response.create',
      );

      beginResponse(socketA, 1, 1);
      const first = await aFirst;
      assert.equal(first.done, false);
      assert.equal((first.value as Buffer)[0], 1, 'A 先拿到自己的首块');
      // A 现在停在 yield 上，单飞槽仍由 A 占着。

      // 强制清场：连接作废、槽被强制归零。A 的协程还停在 yield 上。
      rig.tts.close?.();
      await flush(1);

      b = (async () => {
        for await (const chunk of rig.tts.synthesize('B 段。')) bChunks.push(chunk);
      })();
      pending.push(b);
      await until(() => rig.sockets.length === 2, 'B 应在强制清场后重建连接');
      const socketB = rig.sockets[1]!;
      socketB.open();
      await flush(1);
      socketB.message({ type: 'session.updated' });
      await until(
        () => socketB.typeCount('response.create') === 1,
        'B 应在清场后获得新槽并发出自己的 response.create',
      );

      // 让 A 的旧协程迟到地继续一步：它越过 yield 后会看到连接代次已变，
      // 走「合成期间连接已更换」的收尾分支。当前实现里旧票和新票都是 1，
      // 所以这个迟到的 releaseIdle 会误放 B。
      const aLate = a.next();
      pending.push(aLate);
      const late = await aLate;
      assert.equal(late.done, true, 'A 的旧协程应就此收尾');
      assert.equal(
        socketB.typeCount('response.create'),
        1,
        'A 的迟到收尾不得自己在新连接上补 response.create',
      );
      assert.equal(
        socketB.typeCount('response.cancel'),
        0,
        'A 的迟到收尾不得把 cancel 发到新连接',
      );

      // C 只有在 B 仍占槽时才必须排队。若 A 的迟到释放误放了 B，C 会立刻
      // 在同一条新连接上发第二条 response.create，与 B 并行合成。
      c = (async () => {
        for await (const chunk of rig.tts.synthesize('C 段。')) cChunks.push(chunk);
      })();
      pending.push(c);
      await flush(8);
      assert.equal(
        socketB.typeCount('response.create'),
        1,
        'B 还在合成，旧槽主的迟到收尾不得让 C 在同一连接上再发 response.create',
      );

      // B 仍应是那个唯一活动合成：它自己的音频必须照常到达，且没有串流。
      socketB.message({
        type: 'response.audio.delta',
        delta: Buffer.from([3]).toString('base64'),
      });
      await until(() => bChunks.length === 1, 'B 应收到自己的音频块');
      assert.equal(bChunks[0]?.[0], 3, 'B 只拿 B 的音频');
      finishResponse(socketB);
      await b;
      b = null;

      await until(
        () => socketB.typeCount('response.create') === 2,
        'B 完全 done 之后，C 才应接棒',
      );
      beginResponse(socketB, 3, 5);
      finishResponse(socketB);
      await c;
      c = null;

      assert.equal(bChunks.length, 1);
      assert.equal(bChunks[0]?.[0], 3);
      assert.equal(cChunks.length, 1);
      assert.equal(cChunks[0]?.[0], 5, 'C 只拿 C 的音频');
      assert.equal(socketB.typeCount('conversation.item.create'), 2, 'B、C 各一条 user item');
      assert.equal(socketB.typeCount('response.create'), 2, 'B、C 各一条 response.create');
    } finally {
      if (b !== null) pending.push(b);
      if (c !== null) pending.push(c);
      await dispose(rig, pending);
    }
  },
);

test(
  '对照：正常 A→B 顺序合成，B 等 A done 之后才接棒',
  { timeout: 5_000 },
  async () => {
    const rig = makeRig();
    const aChunks: Buffer[] = [];
    const bChunks: Buffer[] = [];

    const a = (async () => {
      for await (const chunk of rig.tts.synthesize('A 段。')) aChunks.push(chunk);
    })();
    const pending: Promise<unknown>[] = [a];

    try {
      await until(() => rig.sockets.length === 1, 'A 应先建立连接');
      const socket = rig.sockets[0]!;
      socket.open();
      await flush(1);
      socket.message({ type: 'session.updated' });
      await until(
        () => socket.typeCount('response.create') === 1,
        'A 应占槽并发出自己的 response.create',
      );

      const b = (async () => {
        for await (const chunk of rig.tts.synthesize('B 段。')) bChunks.push(chunk);
      })();
      pending.push(b);
      await flush(6);
      assert.equal(
        socket.typeCount('response.create'),
        1,
        'A 还在合成，B 必须排队，不能提前发 response.create',
      );

      beginResponse(socket, 1, 1);
      finishResponse(socket);
      await a;
      await until(
        () => socket.typeCount('response.create') === 2,
        'A 完全 done 之后，B 才应接棒',
      );

      beginResponse(socket, 2, 3);
      finishResponse(socket);
      await b;

      assert.equal(aChunks.length, 1);
      assert.equal(aChunks[0]?.[0], 1, 'A 只拿 A 的音频');
      assert.equal(bChunks.length, 1);
      assert.equal(bChunks[0]?.[0], 3, 'B 只拿 B 的音频');
      assert.equal(rig.sockets.length, 1, '正常顺序 A→B 应复用同一条连接');
      assert.equal(socket.typeCount('conversation.item.create'), 2);
      assert.equal(socket.typeCount('response.create'), 2);
    } finally {
      await dispose(rig, pending);
    }
  },
);