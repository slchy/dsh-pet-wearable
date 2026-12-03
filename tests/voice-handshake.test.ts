/**
 * 握手：`Hello` 是必需的（能力只从它来）。没配鉴权就等 1 s，等不到或首帧不是它 → 断开；
 * Hello 先到则清掉这只定时器，不再决第二次。
 * 空白记忆不写进影子的静态上下文。
 */
import assert from 'node:assert/strict';
import { EventEmitter } from 'node:events';
import type { Socket } from 'node:net';
import { mock, test } from 'node:test';

import type { DeviceLink } from '../src/devices/index.ts';
import { DownstreamFrameType, FRAME_HEADER_BYTES, UpstreamFrameType } from '../src/frame.ts';
import { Connection, type ConnectionHandlers } from '../src/transport.ts';
import {
  HANDSHAKE_WAIT_MS,
  handshake,
  omniStaticContext,
} from '../src/voice/handshake.ts';
import type { VoiceConnection } from '../src/voice/connection.ts';
import type { VoiceService, VoiceSessionOptions } from '../src/voice/session-options.ts';

const FULL_CAPS = {
  audioIn: 'pcm16',
  capture: { glance: { needsUser: false } },
  presence: true,
  power: true,
  summon: false,
  listenStart: true,
  played: false,
  ignorePhrases: [],
};

interface StartCall {
  readonly resumed: boolean;
}

interface Made {
  readonly link: DeviceLink;
  readonly starts: StartCall[];
  readonly evicts: () => number;
}

function fakeConn(): {
  readonly conn: Connection;
  readonly welcomes: string[];
  readonly destroys: string[];
  handlers(): ConnectionHandlers | null;
} {
  let handlers: ConnectionHandlers | null = null;
  let closed = false;
  const welcomes: string[] = [];
  const destroys: string[] = [];
  const conn = {
    remote: 'dev:1',
    get isClosed() { return closed; },
    bind: (next: ConnectionHandlers) => { handlers = next; },
    sendWelcome: (text: string) => { welcomes.push(text); },
    sendAudio: () => {},
    sendControl: () => {},
    sendCall: () => {},
    end: () => {},
    destroy: () => {
      destroys.push('destroy');
      if (!closed) {
        closed = true;
        handlers?.onClose('destroyed');
      }
    },
  } as unknown as Connection;
  return { conn, welcomes, destroys, handlers: () => handlers };
}

function service(): VoiceService {
  return {
    control: null as unknown as VoiceService['control'],
    activeSlot: { current: null },
  };
}

function activeConnection(): { readonly connection: VoiceConnection; evictions(): number } {
  let count = 0;
  return {
    connection: { evict: () => { count += 1; } } as unknown as VoiceConnection,
    evictions: () => count,
  };
}

class FakeSocket extends EventEmitter {
  readonly remoteAddress = 'dev';
  readonly remotePort = 1;
  readonly writes: Buffer[] = [];
  destroyed = false;
  ended = false;
  writableLength = 0;

  setNoDelay(_enabled: boolean): this {
    return this;
  }

  write(chunk: Buffer): boolean {
    this.writes.push(Buffer.from(chunk));
    this.writableLength += chunk.length;
    return true;
  }

  end(): this {
    this.ended = true;
    return this;
  }

  destroy(): this {
    if (!this.destroyed) {
      this.destroyed = true;
      this.emit('close');
    }
    return this;
  }
}

function pingFrame(): Buffer {
  const frame = Buffer.alloc(FRAME_HEADER_BYTES);
  frame[0] = UpstreamFrameType.Ping;
  return frame;
}

function helloFrame(hello: Record<string, unknown>): Buffer {
  const payload = Buffer.from(JSON.stringify(hello), 'utf8');
  const frame = Buffer.allocUnsafe(FRAME_HEADER_BYTES + payload.length);
  frame[0] = UpstreamFrameType.Hello;
  frame.writeUInt32LE(payload.length, 1);
  payload.copy(frame, FRAME_HEADER_BYTES);
  return frame;
}

test('无鉴权等满 1 s 没等到 Hello → 断开（不再降级 v1）', () => {
  mock.timers.enable({ apis: ['setTimeout'] });
  try {
    const fake = fakeConn();
    const slot = service();
    const made: Made[] = [];
    handshake(fake.conn, {} as VoiceSessionOptions, slot, (_conn, _options, link) => {
      const starts: StartCall[] = [];
      made.push({ link, starts, evicts: () => 0 });
      return {
        evict: () => {},
        start: (resumed = false) => { starts.push({ resumed }); },
      } as unknown as VoiceConnection;
    });
    assert.equal(made.length, 0);
    mock.timers.tick(HANDSHAKE_WAIT_MS - 1);
    assert.equal(made.length, 0, '差 1 ms 还不能判');
    assert.equal(fake.destroys.length, 0);
    mock.timers.tick(1);
    assert.equal(made.length, 0, '没有 Hello 就不建连接');
    assert.equal(fake.destroys.length, 1, '等不到 Hello 必须断开');
    assert.equal(fake.welcomes.length, 0);
    assert.equal(slot.activeSlot.current, null);
  } finally {
    mock.timers.reset();
  }
});

test('无鉴权但首帧不是 Hello → 断开，那一帧不转交', () => {
  const fake = fakeConn();
  const made: Made[] = [];
  handshake(fake.conn, {} as VoiceSessionOptions, service(), (_conn, _options, link) => {
    made.push({ link, starts: [], evicts: () => 0 });
    return { evict: () => {}, start: () => {} } as unknown as VoiceConnection;
  });
  fake.handlers()?.onFrame(1, Buffer.alloc(4));
  assert.equal(made.length, 0);
  assert.equal(fake.destroys.length, 1);
});

test('Hello 但能力不合法 → 断开，不回 Welcome、不降级', () => {
  const fake = fakeConn();
  const made: Made[] = [];
  handshake(fake.conn, {} as VoiceSessionOptions, service(), (_conn, _options, link) => {
    made.push({ link, starts: [], evicts: () => 0 });
    return { evict: () => {}, start: () => {} } as unknown as VoiceConnection;
  });
  fake.handlers()?.onHello?.({ proto: 2, deviceId: 'bad', capabilities: { audioIn: 'mp3' } });
  assert.equal(made.length, 0);
  assert.equal(fake.welcomes.length, 0);
  assert.equal(fake.destroys.length, 1);
});

test('新握手失败时保留已有活跃连接', () => {
  mock.timers.enable({ apis: ['setTimeout'] });
  const failures: Array<{
    readonly name: string;
    readonly reject: (fake: ReturnType<typeof fakeConn>) => void;
  }> = [
    { name: '无鉴权超时', reject: () => { mock.timers.tick(HANDSHAKE_WAIT_MS); } },
    {
      name: '无鉴权非 Hello 首帧',
      reject: (fake) => { fake.handlers()?.onFrame(UpstreamFrameType.Wake, Buffer.alloc(0)); },
    },
    {
      name: 'proto 1',
      reject: (fake) => {
        fake.handlers()?.onHello?.({ proto: 1, deviceId: 'old', capabilities: FULL_CAPS });
      },
    },
    {
      name: '能力不合法',
      reject: (fake) => {
        fake.handlers()?.onHello?.({ proto: 2, deviceId: 'bad', capabilities: { audioIn: 'mp3' } });
      },
    },
  ];

  try {
    for (const failure of failures) {
      const fake = fakeConn();
      const slot = service();
      const previous = activeConnection();
      slot.activeSlot.current = previous.connection;
      let createCalls = 0;

      handshake(fake.conn, {} as VoiceSessionOptions, slot, () => {
        createCalls += 1;
        return {} as VoiceConnection;
      });
      failure.reject(fake);

      assert.equal(fake.destroys.length, 1, `${failure.name}: 新连接必须断开`);
      assert.equal(fake.welcomes.length, 0, `${failure.name}: 不得发送 Welcome`);
      assert.equal(createCalls, 0, `${failure.name}: 不得创建业务连接`);
      assert.equal(previous.evictions(), 0, `${failure.name}: 不得驱逐旧连接`);
      assert.equal(slot.activeSlot.current, previous.connection, `${failure.name}: 活跃槽必须保留旧连接`);
    }
  } finally {
    mock.timers.reset();
  }
});

test('带鉴权的 proto 1 或非法能力 Hello 同样保留已有活跃连接', () => {
  const failures = [
    { name: 'proto 1', hello: { proto: 1, deviceId: 'old', token: 'ok', capabilities: FULL_CAPS } },
    { name: '能力不合法', hello: { proto: 2, deviceId: 'bad', token: 'ok', capabilities: { audioIn: 'mp3' } } },
  ] as const;
  const authenticate = (hello: { readonly token?: string }): boolean => hello.token === 'ok';
  const options = { authenticate } as unknown as VoiceSessionOptions;

  for (const failure of failures) {
    const socket = new FakeSocket();
    const conn = new Connection(
      socket as unknown as Socket,
      () => {},
      authenticate,
      60_000,
    );
    const slot = service();
    const previous = activeConnection();
    slot.activeSlot.current = previous.connection;
    let createCalls = 0;

    try {
      handshake(conn, options, slot, () => {
        createCalls += 1;
        return {} as VoiceConnection;
      });
      socket.emit('data', helloFrame(failure.hello));

      assert.equal(socket.destroyed, true, `${failure.name}: 新连接必须断开`);
      assert.equal(
        socket.writes.some((chunk) => chunk[0] === DownstreamFrameType.Welcome),
        false,
        `${failure.name}: 不得发送 Welcome`,
      );
      assert.equal(createCalls, 0, `${failure.name}: 不得创建业务连接`);
      assert.equal(previous.evictions(), 0, `${failure.name}: 不得驱逐旧连接`);
      assert.equal(slot.activeSlot.current, previous.connection, `${failure.name}: 活跃槽必须保留旧连接`);
    } finally {
      socket.destroy();
    }
  }
});

test('握手前 Ping 不满足 Hello：无鉴权等超时，有鉴权回 auth_required', () => {
  mock.timers.enable({ apis: ['setTimeout'] });
  const socket = new FakeSocket();
  const conn = new Connection(socket as unknown as Socket, () => {}, undefined, 60_000);
  const slot = service();
  let createCalls = 0;

  try {
    handshake(conn, {} as VoiceSessionOptions, slot, () => {
      createCalls += 1;
      return {} as VoiceConnection;
    });
    socket.emit('data', pingFrame());

    assert.equal(socket.destroyed, false, '无鉴权 Ping 不得代替 Hello 或取消握手超时');
    assert.equal(socket.writes[0]?.[0], DownstreamFrameType.Pong, '无鉴权 Ping 仍按心跳回 Pong');
    mock.timers.tick(HANDSHAKE_WAIT_MS - 1);
    assert.equal(socket.destroyed, false, 'Hello 超时前连接仍等待');
    mock.timers.tick(1);
    assert.equal(socket.destroyed, true, '没有 Hello 时超时必须断开');
    assert.equal(slot.activeSlot.current, null);
    assert.equal(createCalls, 0, 'Ping 不得创建业务连接');
  } finally {
    socket.destroy();
    mock.timers.reset();
  }

  const authenticatedSocket = new FakeSocket();
  const authenticatedConn = new Connection(
    authenticatedSocket as unknown as Socket,
    () => {},
    () => true,
    60_000,
  );
  const authenticatedSlot = service();
  let authenticatedCreateCalls = 0;

  try {
    handshake(authenticatedConn, { authenticate: () => true } as unknown as VoiceSessionOptions, authenticatedSlot, () => {
      authenticatedCreateCalls += 1;
      return {} as VoiceConnection;
    });
    authenticatedSocket.emit('data', pingFrame());

    assert.equal(authenticatedSocket.ended, true, '鉴权前 Ping 必须关闭连接');
    assert.equal(authenticatedSocket.writes.length, 1);
    assert.equal(authenticatedSocket.writes[0]?.[0], DownstreamFrameType.Control);
    assert.equal(
      authenticatedSocket.writes[0]?.subarray(FRAME_HEADER_BYTES).toString('utf8'),
      'auth_required',
    );
    assert.equal(authenticatedSlot.activeSlot.current, null);
    assert.equal(authenticatedCreateCalls, 0, 'Ping 不得创建业务连接');
  } finally {
    authenticatedSocket.destroy();
  }
});

test('Hello 先到立即清定时器且不二次协商', () => {
  mock.timers.enable({ apis: ['setTimeout'] });
  const mockedClear = global.clearTimeout;
  let clears = 0;
  global.clearTimeout = ((handle: Parameters<typeof clearTimeout>[0]) => {
    clears += 1;
    return mockedClear(handle);
  }) as typeof clearTimeout;
  try {
    const fake = fakeConn();
    const slot = service();
    const made: Made[] = [];
    handshake(fake.conn, {} as VoiceSessionOptions, slot, (_conn, _options, link) => {
      const starts: StartCall[] = [];
      made.push({ link, starts, evicts: () => 0 });
      return {
        evict: () => {},
        start: (resumed = false) => {
          starts.push({ resumed });
        },
      } as unknown as VoiceConnection;
    });
    fake.handlers()?.onHello?.({
      proto: 2,
      deviceId: 'glasses',
      capabilities: FULL_CAPS,
    });
    assert.equal(made.length, 1);
    assert.equal(made[0]?.link.label, 'glasses');
    assert.equal(fake.welcomes.length, 1);
    assert.ok(clears >= 1, 'Hello 到达必须 clearTimeout，不能把 1 s 定时器留着');
    const starts = made[0]?.starts.length ?? 0;
    fake.handlers()?.onHello?.({ proto: 2, deviceId: 'glasses', capabilities: FULL_CAPS });
    mock.timers.tick(HANDSHAKE_WAIT_MS + 500);
    assert.equal(made.length, 1, '第二次 Hello 和到期回调都不能再协商');
    assert.equal(made[0]?.starts.length, starts);
    assert.equal(fake.welcomes.length, 1);
  } finally {
    mock.timers.reset();
  }
});

test('空白记忆不传给 omniStaticContext', () => {
  let clocks = 0;
  const clock = (): string => {
    clocks += 1;
    return '2026-11-25';
  };
  const blank = omniStaticContext({
    apiKey: 'k',
    memoryContext: '   ',
    asrCorpusText: '',
    asrLanguage: '\n',
    clockContext: clock,
  });
  assert.equal(clocks, 0, '日期函数要留给影子自己调用');
  assert.equal(blank.clockContext, clock);
  assert.equal('memoryContext' in blank, false);
  assert.equal('asrCorpusText' in blank, false);
  assert.equal('asrLanguage' in blank, false);

  let reads = 0;
  const fromFn = omniStaticContext({
    apiKey: 'k',
    memoryContext: () => {
      reads += 1;
      return '  ';
    },
  });
  assert.equal(reads, 1);
  assert.equal('memoryContext' in fromFn, false);
});
