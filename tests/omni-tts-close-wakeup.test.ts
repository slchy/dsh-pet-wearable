/**
 * `omni-tts` 的 close 唤醒契约。
 *
 * 读取协程在 `response.create` 之后会挂起在 `take(1000)` 上等
 * `response.audio.delta` / `response.done`。这时如果宿主主动 `close()`，或者
 * 服务端/网络侧发来 `close` 事件，那条连接之后不会再有事件 —— 挂着的 waiter
 * 必须**立刻**被唤醒并结束，不能靠 1000ms 超时兜底。
 *
 * 测试用 `t.mock.timers.enable({ apis: ['setTimeout'] })` 冻结 1000ms 定时器：
 * 不推进假时钟而 promise 已经 settle，唯一解释就是 close 主动唤醒了 waiter。
 *
 * 同时覆盖 connect 等待：`close()` 必须经 `connectSettle` 解开 `await open`，
 * 不能把协程永久挂在建连上。
 */
import assert from 'node:assert/strict';
import { test } from 'node:test';

import { omniTts, type RealtimeLike } from '../src/omni-tts.ts';

interface Sent {
  readonly type: string;
}

type Handler = (...args: never[]) => void;

class FakeSocket {
  readyState = 0;
  readonly sent: Sent[] = [];
  private readonly handlers = new Map<string, Handler[]>();

  send(data: string): void {
    this.sent.push(JSON.parse(data) as Sent);
  }

  /** provider 主动 close：只改状态。真实的 'close' 回调会因代次失效被忽略。 */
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

  /** 服务端/网络侧关闭：真实 ws 会发 'close' 事件，而不是走 provider 的 close()。 */
  serverClose(): void {
    this.readyState = 3;
    this.emit('close');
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
    connectTimeoutMs: 5_000,
    responseTimeoutMs: 5_000,
    socketFactory: () => {
      const socket = new FakeSocket();
      sockets.push(socket);
      return socket as unknown as RealtimeLike;
    },
  });
  return { tts, sockets };
}

/** 让出事件循环，把已排队的微任务全部跑完；不是等墙钟。 */
async function flush(turns = 1): Promise<void> {
  for (let turn = 0; turn < turns; turn += 1) {
    await new Promise<void>((resolve) => { setImmediate(resolve); });
  }
}

async function until(
  predicate: () => boolean,
  message: string,
  turns = 200,
): Promise<void> {
  for (let turn = 0; turn < turns; turn += 1) {
    if (predicate()) return;
    await flush(1);
  }
  assert.fail(message);
}

interface Tracked<T> {
  settled: boolean;
  fulfilled: boolean;
  value: T | undefined;
  error: unknown;
}

function track<T>(promise: Promise<T>): Tracked<T> {
  const state: Tracked<T> = {
    settled: false,
    fulfilled: false,
    value: undefined,
    error: undefined,
  };
  void promise.then(
    (value) => {
      state.settled = true;
      state.fulfilled = true;
      state.value = value;
    },
    (error: unknown) => {
      state.settled = true;
      state.error = error;
    },
  );
  return state;
}

/** 只看事件循环圈数，不看墙钟：受控场景下 close 应在一圈内 resolve waiter。 */
async function settlesWithin(state: Tracked<unknown>, turns = 20): Promise<boolean> {
  for (let turn = 0; turn < turns; turn += 1) {
    if (state.settled) return true;
    await flush(1);
  }
  return state.settled;
}

interface SuspendedRead {
  readonly socket: FakeSocket;
  readonly state: Tracked<IteratorResult<Buffer>>;
}

/** 走完握手并让 readOne 停在第一次 `take(1000)` 上。 */
async function suspendInTake1000(rig: Rig): Promise<SuspendedRead> {
  const iter = rig.tts.synthesize('第一段。')[Symbol.asyncIterator]();
  const state = track(iter.next());

  await until(() => rig.sockets.length === 1, '合成应创建朗读连接');
  const socket = rig.sockets[0]!;
  socket.open();
  await flush(1);
  socket.message({ type: 'session.updated' });
  await until(
    () => socket.typeCount('response.create') === 1,
    '握手完成后应发出 response.create',
  );
  return { socket, state };
}

test('主动 close 立即唤醒挂在 take(1000) 上的读取协程', { timeout: 5_000 }, async (t) => {
  t.mock.timers.enable({ apis: ['setTimeout'] });
  const rig = makeRig();
  let suspended: SuspendedRead | null = null;

  try {
    suspended = await suspendInTake1000(rig);
    await flush(2);
    assert.equal(suspended.state.settled, false, 'close 前读取协程必须还在等事件');

    rig.tts.close?.();
    assert.equal(
      await settlesWithin(suspended.state),
      true,
      'close() 必须立刻唤醒 take(1000) 的 waiter，不能等 1000ms 超时',
    );
    assert.equal(suspended.state.fulfilled, true, 'close 后读取协程应以 done 结束，而不是 reject');
    assert.equal(
      (suspended.state.value as IteratorResult<Buffer>).done,
      true,
      'close 后迭代器应结束',
    );
  } finally {
    rig.tts.close?.();
    if (suspended !== null) await settlesWithin(suspended.state);
    t.mock.timers.reset();
  }
});

test('服务端 close 也立即唤醒挂在 take(1000) 上的读取协程', { timeout: 5_000 }, async (t) => {
  t.mock.timers.enable({ apis: ['setTimeout'] });
  const rig = makeRig();
  let suspended: SuspendedRead | null = null;

  try {
    suspended = await suspendInTake1000(rig);
    await flush(2);

    suspended.socket.serverClose();
    assert.equal(
      await settlesWithin(suspended.state),
      true,
      '服务端 close 必须立刻唤醒 take(1000) 的 waiter，不能等 1000ms 超时',
    );
    assert.equal(suspended.state.fulfilled, true, '服务端 close 后读取协程应以 done 结束');
    assert.equal(
      (suspended.state.value as IteratorResult<Buffer>).done,
      true,
      '服务端 close 后迭代器应结束',
    );
  } finally {
    rig.tts.close?.();
    if (suspended !== null) await settlesWithin(suspended.state);
    t.mock.timers.reset();
  }
});

test('connect 等待不会被 close 永久挂住', { timeout: 5_000 }, async () => {
  const rig = makeRig();
  const iter = rig.tts.synthesize('连接中。')[Symbol.asyncIterator]();
  const state = track(iter.next());

  try {
    await until(() => rig.sockets.length === 1, '合成应创建 socket');
    await flush(1);
    assert.equal(state.settled, false, 'socket 未 open 前不应结束');

    rig.tts.close?.();
    assert.equal(
      await settlesWithin(state),
      true,
      'close() 必须经 connectSettle 解开 await open，不能把协程永久挂在建连上',
    );
    assert.equal(state.fulfilled, false, '连接被 close 取代时应拒绝，而不是正常 done');
    assert.match(
      String((state.error as Error).message),
      /连接已被取代/,
      '应抛出「连接已被取代」，让调用方知道这条合成没有开始',
    );
  } finally {
    rig.tts.close?.();
  }
});
