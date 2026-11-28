/**
 * `omni-tts` 的 close 唤醒契约。
 *
 * 读取协程在 `response.create` 之后会挂起在 `take(1000)` 上等
 * `response.audio.delta` / `response.done`。这时如果宿主主动 `close()`，或者
 * 服务端/网络侧发来 `close` 事件，那条连接之后不会再有事件 —— 挂着的 waiter
 * 必须**立刻**被唤醒并结束，不能靠 1000ms 超时兜底。
 *
 * 当前实现的两条 close 路径都只把 `wake = null`，没有调用旧 waiter；协程要白等
 * 满 1000ms 才会在下一轮循环里发现连接已经换了。这里用受控计时器把 1000ms
 * 定时器钉住，不用墙钟猜：定时器没被 fire 而 promise 已经 settle，只可能是
 * close 主动唤醒了 waiter；当前实现则会一直不 settle，因此有效 RED。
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
  for (let i = 0; i < turns; i += 1) {
    await new Promise<void>((resolve) => { setImmediate(resolve); });
  }
}

async function until(
  predicate: () => boolean,
  message: string,
  turns = 200,
): Promise<void> {
  for (let i = 0; i < turns; i += 1) {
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
  for (let i = 0; i < turns; i += 1) {
    if (state.settled) return true;
    await flush(1);
  }
  return state.settled;
}

interface ManualTimer {
  fired: boolean;
  cleared: boolean;
  readonly handle: ReturnType<typeof setTimeout>;
  fire(): void;
}

interface TimerControl {
  readonly timers: ManualTimer[];
  firePending(): void;
  restore(): void;
}

/**
 * 把 `take(1000)` 的定时器换成受控计时器。
 *
 * 真实定时器推到 60s 且 unref，不会在测试期间自己触发；需要时由测试显式
 * `firePending()`。因此「close 后 promise 是否已经 settle」与墙钟无关 ——
 * 只要定时器没 fire 就 settle，唯一解释就是 close 唤醒了 waiter。
 */
function controlTakeTimers(delayMs = 1_000): TimerControl {
  const realSetTimeout = globalThis.setTimeout;
  const realClearTimeout = globalThis.clearTimeout;
  const timers: ManualTimer[] = [];

  const patchedSetTimeout = (
    fn: (...args: unknown[]) => void,
    delay?: number,
    ...args: unknown[]
  ): ReturnType<typeof setTimeout> => {
    if (delay === delayMs) {
      const handle = realSetTimeout(() => {}, 60_000);
      (handle as { unref?: () => void }).unref?.();
      let timer: ManualTimer;
      timer = {
        fired: false,
        cleared: false,
        handle,
        fire: () => {
          if (timer.fired || timer.cleared) return;
          timer.fired = true;
          fn(...args);
        },
      };
      timers.push(timer);
      return handle;
    }
    return realSetTimeout(fn, delay, ...args);
  };

  const patchedClearTimeout = (handle?: ReturnType<typeof setTimeout>): void => {
    const timer = timers.find((entry) => entry.handle === handle);
    if (timer !== undefined) timer.cleared = true;
    realClearTimeout(handle);
  };

  globalThis.setTimeout = patchedSetTimeout as typeof setTimeout;
  globalThis.clearTimeout = patchedClearTimeout as typeof clearTimeout;

  return {
    timers,
    firePending: () => {
      for (const timer of timers) timer.fire();
    },
    restore: () => {
      globalThis.setTimeout = realSetTimeout;
      globalThis.clearTimeout = realClearTimeout;
      for (const timer of timers) realClearTimeout(timer.handle);
    },
  };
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

test('主动 close 立即唤醒挂在 take(1000) 上的读取协程', { timeout: 5_000 }, async () => {
  const timer = controlTakeTimers();
  const rig = makeRig();
  let suspended: SuspendedRead | null = null;

  try {
    suspended = await suspendInTake1000(rig);
    await until(() => timer.timers.length === 1, '读取协程应挂起在 take(1000) 上');
    assert.equal(suspended.state.settled, false, 'close 前读取协程必须还在等事件');

    rig.tts.close?.();
    const woken = await settlesWithin(suspended.state);

    assert.equal(
      woken,
      true,
      'close() 必须立刻唤醒 take(1000) 的 waiter；当前实现把 wake 置 null，'
        + '协程要白等满 1000ms 超时才结束',
    );
    assert.equal(suspended.state.fulfilled, true, 'close 后读取协程应以 done 结束，而不是 reject');
    assert.equal(
      (suspended.state.value as IteratorResult<Buffer>).done,
      true,
      'close 后迭代器应结束',
    );
    assert.equal(timer.timers[0]?.fired, false, '不能被 1000ms 超时放行');
  } finally {
    if (suspended !== null && !suspended.state.settled) {
      timer.firePending();
      await settlesWithin(suspended.state);
    }
    rig.tts.close?.();
    timer.restore();
  }
});

test('服务端 close 也立即唤醒挂在 take(1000) 上的读取协程', { timeout: 5_000 }, async () => {
  const timer = controlTakeTimers();
  const rig = makeRig();
  let suspended: SuspendedRead | null = null;

  try {
    suspended = await suspendInTake1000(rig);
    await until(() => timer.timers.length === 1, '读取协程应挂起在 take(1000) 上');

    suspended.socket.serverClose();
    const woken = await settlesWithin(suspended.state);

    assert.equal(
      woken,
      true,
      '服务端 close 必须立刻唤醒 take(1000) 的 waiter；当前 close 回调把 wake 置 null，'
        + '协程要白等满 1000ms 超时才结束',
    );
    assert.equal(suspended.state.fulfilled, true, '服务端 close 后读取协程应以 done 结束');
    assert.equal(
      (suspended.state.value as IteratorResult<Buffer>).done,
      true,
      '服务端 close 后迭代器应结束',
    );
    assert.equal(timer.timers[0]?.fired, false, '不能被 1000ms 超时放行');
  } finally {
    if (suspended !== null && !suspended.state.settled) {
      timer.firePending();
      await settlesWithin(suspended.state);
    }
    rig.tts.close?.();
    timer.restore();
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
    const settled = await settlesWithin(state);

    assert.equal(
      settled,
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