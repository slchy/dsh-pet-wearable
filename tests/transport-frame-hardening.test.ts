/**
 * A3 传输加固：鉴权截止时间、单连接名额、Hello 与大帧同包、分片解码与日志防注入。
 *
 * 这些契约都落在字节边界上：鉴权计时不能被慢速字节续命；同一个 TCP chunk 里
 * 必须先让合法 `Hello` 生效，再解析紧随其后的大帧；`FrameDecoder` 消费完后
 * 不得继续保活大块内存；远端可控的 `deviceId` 不得把日志拆成多行。
 */
import assert from 'node:assert/strict';
import { connect, type Socket } from 'node:net';
import { test } from 'node:test';

import {
  FRAME_MAX_BYTES,
  FrameDecoder,
  UNAUTH_FRAME_MAX_BYTES,
  type DecodedFrame,
} from '../src/frame.ts';
import {
  runTransport,
  type HelloInfo,
  type TransportOptions,
} from '../src/transport.ts';

const HEADER = 5;
const T_AUDIO = 1;
const T_CONTROL = 2;
const T_HELLO = 6;

function frame(type: number, payload: Buffer): Buffer {
  const header = Buffer.alloc(HEADER);
  header[0] = type;
  header.writeUInt32LE(payload.length, 1);
  return Buffer.concat([header, payload]);
}

function hello(deviceId: string, token: string): Buffer {
  return frame(T_HELLO, Buffer.from(JSON.stringify({ deviceId, token })));
}

function open(port: number): Promise<Socket> {
  return new Promise<Socket>((resolve, reject) => {
    const client = connect(port, '127.0.0.1', () => { resolve(client); });
    client.on('error', reject);
    // 真实客户端一直在读；paused 模式下 Node 不处理 FIN，'close' 不会来。
    client.resume();
  });
}

function closed(client: Socket, timeoutMs = 3_000): Promise<void> {
  return new Promise<void>((resolve, reject) => {
    if (client.destroyed) {
      resolve();
      return;
    }
    const timer = setTimeout(() => {
      reject(new Error(`连接没有在 ${timeoutMs} ms 内关闭`));
    }, timeoutMs);
    client.once('close', () => {
      clearTimeout(timer);
      resolve();
    });
  });
}

function controlText(chunks: readonly Buffer[]): string {
  const reply = Buffer.concat(chunks);
  assert.ok(reply.length >= HEADER, '没有收到下行 Control 帧');
  assert.equal(reply[0], T_CONTROL, '下行 Control 帧类型是 2');
  const length = reply.readUInt32LE(1);
  assert.ok(reply.length >= HEADER + length, '下行 Control 帧没有收全');
  return reply.subarray(HEADER, HEADER + length).toString('utf8');
}

function sleep(ms: number): Promise<void> {
  return new Promise<void>((resolve) => { setTimeout(resolve, ms); });
}

function withTimeout<T>(promise: Promise<T>, timeoutMs: number, label: string): Promise<T> {
  return new Promise<T>((resolve, reject) => {
    const timer = setTimeout(() => {
      reject(new Error(`${label}（超过 ${timeoutMs} ms）`));
    }, timeoutMs);
    promise.then(
      (value) => { clearTimeout(timer); resolve(value); },
      (error: unknown) => { clearTimeout(timer); reject(error); },
    );
  });
}

async function waitFor(predicate: () => boolean, timeoutMs: number, label: string): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  while (!predicate()) {
    if (Date.now() >= deadline) {
      throw new Error(`${label}（超过 ${timeoutMs} ms）`);
    }
    await sleep(10);
  }
}

interface Harness {
  readonly port: number;
  readonly logs: string[];
  readonly frames: DecodedFrame[];
  readonly hellos: HelloInfo[];
  readonly done: Promise<number>;
  readonly stop: () => void;
}

async function startTransport(
  options: Omit<TransportOptions, 'port' | 'host' | 'log' | 'onListening' | 'onConnection'>,
): Promise<Harness> {
  const logs: string[] = [];
  const frames: DecodedFrame[] = [];
  const hellos: HelloInfo[] = [];
  let resolveListening: ((info: { port: number; stop: () => void }) => void) | null = null;
  let rejectListening: ((error: Error) => void) | null = null;
  const listening = new Promise<{ port: number; stop: () => void }>((resolve, reject) => {
    resolveListening = resolve;
    rejectListening = reject;
  });
  let listeningSeen = false;
  const timeout = setTimeout(() => {
    if (!listeningSeen) {
      rejectListening?.(new Error('监听没有在 5 s 内就绪'));
    }
  }, 5_000);

  const done = runTransport({
    ...options,
    port: 0,
    host: '127.0.0.1',
    log: (line) => { logs.push(line); },
    onListening: (info) => {
      listeningSeen = true;
      clearTimeout(timeout);
      resolveListening?.(info);
    },
    onConnection: (conn) => {
      conn.bind({
        onHello: (info) => { hellos.push(info); },
        onFrame: (type, payload) => { frames.push({ type, payload }); },
        onClose: () => {},
      });
    },
  });

  void done.then(
    (code) => {
      if (!listeningSeen) {
        clearTimeout(timeout);
        rejectListening?.(new Error(`runTransport 在监听就绪前退出（code=${code}）`));
      }
    },
    (error: unknown) => {
      clearTimeout(timeout);
      rejectListening?.(error instanceof Error ? error : new Error(String(error)));
    },
  );

  const info = await listening;
  return { port: info.port, logs, frames, hellos, done, stop: info.stop };
}

async function shutdown(harness: Harness): Promise<void> {
  harness.stop();
  await withTimeout(harness.done, 3_000, 'runTransport 没有在停机后返回');
}

test('singleConnection + authenticate：未鉴权连接失败不退出，合法连接断开后才 resolve(0)', async () => {
  const harness = await startTransport({
    authenticate: (info) => info.token === 'good',
    singleConnection: true,
    idleTimeoutMs: 30_000,
  });

  let legal: Socket | null = null;
  try {
    const malicious = await open(harness.port);
    const maliciousChunks: Buffer[] = [];
    malicious.on('data', (chunk: Buffer) => { maliciousChunks.push(chunk); });
    const maliciousGone = closed(malicious);

    malicious.write(hello('intruder', 'bad'));
    await maliciousGone;
    malicious.destroy();

    assert.equal(controlText(maliciousChunks), 'auth_failed', '未鉴权连接应收到 auth_failed 后断开');

    let exited = false;
    void harness.done.then(() => { exited = true; });
    await sleep(150);
    assert.equal(exited, false, '未鉴权连接断开不得让服务结束');

    legal = await open(harness.port);
    const legalGone = closed(legal);
    legal.write(hello('legal', 'good'));
    await waitFor(
      () => harness.hellos.some((info) => info.deviceId === 'legal'),
      3_000,
      '合法连接没有完成鉴权',
    );
    assert.match(harness.logs.join('\n'), /鉴权[^\n]*通过[^\n]*deviceId=legal/);
    assert.equal(exited, false, '合法连接仍活着时服务不得提前结束');

    legal.end();
    await legalGone;

    assert.equal(
      await withTimeout(harness.done, 3_000, '合法连接断开后 runTransport 没有返回'),
      0,
      '只有合法连接关闭后才以 0 退出',
    );
  } finally {
    legal?.destroy();
    await shutdown(harness);
  }
});

test('authTimeoutMs 是绝对截止时间：慢速单字节刷不掉鉴权超时', async () => {
  const harness = await startTransport({
    authenticate: (info) => info.token === 'good',
    singleConnection: true,
    idleTimeoutMs: 60_000,
    authTimeoutMs: 250,
  });

  const client = await open(harness.port);
  const chunks: Buffer[] = [];
  client.on('data', (chunk: Buffer) => { chunks.push(chunk); });
  const gone = closed(client);

  // 一个合法的 Hello 头（声明 64 KB 正文）之后每 10 ms 只补一个正文单字节：
  // 永远凑不齐一帧，但每个字节都在刷新 `lastRxAt`。鉴权截止时间仍须到点。
  const declared = Buffer.alloc(HEADER);
  declared[0] = T_HELLO;
  declared.writeUInt32LE(UNAUTH_FRAME_MAX_BYTES, 1);
  const startedAt = Date.now();
  let slowWrites = 0;
  client.write(declared);
  const ticker = setInterval(() => {
    if (!client.destroyed) {
      slowWrites += 1;
      client.write(Buffer.from([0]));
    }
  }, 15);

  try {
    await gone;
    const elapsedMs = Date.now() - startedAt;
    assert.ok(slowWrites >= 3, `慢速保活字节应已发出，实际 ${slowWrites}`);
    assert.ok(elapsedMs >= 180, `应等到 authTimeoutMs 到期再断开，实际 ${elapsedMs} ms`);
    assert.equal(controlText(chunks), 'auth_timeout', '到点后必须明确回 auth_timeout');
    assert.equal(harness.frames.length, 0, '未鉴权连接不得交付任何业务帧');
    assert.equal(harness.hellos.length, 0, '未完成 Hello 不得进入业务层');
  } finally {
    clearInterval(ticker);
    client.destroy();
    await shutdown(harness);
  }
});

test('authTimeoutMs 鉴权通过后取消定时器：合法连接超过鉴权期限仍存活', async () => {
  const harness = await startTransport({
    authenticate: (info) => info.token === 'good',
    singleConnection: true,
    idleTimeoutMs: 30_000,
    authTimeoutMs: 150,
  });

  const client = await open(harness.port);
  let disconnected = false;
  client.on('close', () => { disconnected = true; });
  try {
    client.write(hello('legal', 'good'));
    await waitFor(() => harness.hellos.length === 1, 3_000, '合法连接未完成鉴权');
    await sleep(300);
    assert.equal(disconnected, false, '鉴权通过后 authTimeoutMs 必须清除，不得误断开合法连接');
    client.write(frame(T_AUDIO, Buffer.from('alive')));
    await waitFor(() => harness.frames.length === 1, 3_000, '超过 authTimeoutMs 后合法帧应照常交付');
  } finally {
    client.destroy();
    await shutdown(harness);
  }
});

test('Hello 与 200 KB 大帧同一次 write：先鉴权再完整交付，不误报 frame_too_large', async () => {
  const harness = await startTransport({
    authenticate: (info) => info.token === 'good',
    singleConnection: true,
    idleTimeoutMs: 30_000,
  });

  const client = await open(harness.port);
  try {
    const big = Buffer.alloc(200 * 1024, 0xa5);
    client.write(Buffer.concat([hello('legal', 'good'), frame(T_AUDIO, big)]));

    await waitFor(() => harness.frames.length > 0, 3_000, '200 KB 帧没有送达');
    assert.equal(harness.frames.length, 1, '同一次 write 只应产生一帧业务数据');
    const delivered = harness.frames[0];
    assert.ok(delivered !== undefined);
    assert.equal(delivered.type, T_AUDIO);
    assert.equal(delivered.payload.length, big.length);
    assert.ok(delivered.payload.equals(big), '200 KB 载荷必须逐字节完整');
    assert.equal(harness.hellos.length, 1, 'Hello 只应鉴权一次');
    assert.match(harness.logs.join('\n'), /鉴权[^\n]*通过/);
    assert.doesNotMatch(harness.logs.join('\n'), /帧长异常|frame_too_large/);
  } finally {
    client.destroy();
    await shutdown(harness);
  }
});

test('FrameDecoder.feed：Hello 回调放宽上限后，同一 chunk 里的大帧继续解出', () => {
  const errors: string[] = [];
  const decoded: DecodedFrame[] = [];
  const decoder = new FrameDecoder((message) => { errors.push(message); }, UNAUTH_FRAME_MAX_BYTES);
  const big = Buffer.alloc(200 * 1024, 0x5c);

  decoder.feed(
    Buffer.concat([frame(T_HELLO, Buffer.from('{}')), frame(T_AUDIO, big)]),
    (next) => {
      if (next.type === T_HELLO) {
        decoder.setMaxBytes(FRAME_MAX_BYTES);
      }
      decoded.push(next);
    },
  );

  assert.equal(errors.length, 0, '同一 chunk 内的大帧不应触发协议错误');
  assert.equal(decoded.length, 2);
  const [headFrame, bodyFrame] = decoded;
  assert.ok(headFrame !== undefined);
  assert.ok(bodyFrame !== undefined);
  assert.equal(headFrame.type, T_HELLO);
  assert.equal(bodyFrame.type, T_AUDIO);
  assert.equal(bodyFrame.payload.length, big.length);
  assert.ok(bodyFrame.payload.equals(big));
});

test('FrameDecoder 分片大帧：跨任意切分完整解码，消费完后不保留大 ArrayBuffer', () => {
  const errors: string[] = [];
  const decoder = new FrameDecoder((message) => { errors.push(message); });
  const head = Buffer.from('head');
  const big = Buffer.alloc(300 * 1024, 0xa7);
  const tail = Buffer.from('tail');
  const wire = Buffer.concat([frame(T_AUDIO, head), frame(T_AUDIO, big), frame(T_AUDIO, tail)]);

  const decoded: DecodedFrame[] = [];
  const cuts = [1, 2, 3, 5, 8, 13, 21, 34, 55, 4_096, 65_536];
  let offset = 0;
  let index = 0;
  while (offset < wire.length) {
    const size = cuts[index % cuts.length] ?? 1;
    const end = Math.min(offset + size, wire.length);
    decoder.feed(wire.subarray(offset, end), (next) => { decoded.push(next); });
    offset = end;
    index += 1;
  }

  assert.equal(errors.length, 0);
  assert.equal(decoded.length, 3);
  const [headFrame, bigFrame, tailFrame] = decoded;
  assert.ok(headFrame !== undefined);
  assert.ok(bigFrame !== undefined);
  assert.ok(tailFrame !== undefined);
  assert.ok(headFrame.payload.equals(head));
  assert.ok(bigFrame.payload.equals(big));
  assert.ok(tailFrame.payload.equals(tail));

  // 无论底层是单 Buffer 还是分段 chunk 队列，消费完毕后都不得滞留 ≥ 64 KB 的底层 ArrayBuffer。
  const scanRetained = (value: unknown): number => {
    if (Buffer.isBuffer(value)) return value.buffer.byteLength;
    if (Array.isArray(value)) {
      return value.reduce((max, item) => Math.max(max, scanRetained(item)), 0);
    }
    return 0;
  };
  let maxRetained = 0;
  for (const val of Object.values(decoder as unknown as Record<string, unknown>)) {
    maxRetained = Math.max(maxRetained, scanRetained(val));
  }
  assert.equal(
    maxRetained < 64 * 1024,
    true,
    `消费完所有帧后不得保活大 ArrayBuffer，实际保留 ${maxRetained} B`,
  );
});

test('FrameDecoder.push 保持兼容：一次返回本次解出的全部帧', () => {
  const decoder = new FrameDecoder(() => {});
  const first = frame(T_AUDIO, Buffer.from('one'));
  const second = frame(T_AUDIO, Buffer.from('two'));

  const frames = decoder.push(Buffer.concat([first, second]));
  assert.equal(frames.length, 2);
  const [one, two] = frames;
  assert.ok(one !== undefined);
  assert.ok(two !== undefined);
  assert.equal(one.payload.toString('utf8'), 'one');
  assert.equal(two.payload.toString('utf8'), 'two');
});

test('deviceId 日志防注入：CR/LF 与控制字符清理为单行并截断', async () => {
  const harness = await startTransport({
    authenticate: (info) => info.token === 'good',
    singleConnection: false,
  });

  // 80 个 A 超过 64 字符上限；后面是伪造日志行的换行与终端控制序列。
  const poison = `${'A'.repeat(80)}\r\nFAKE-ENTRY\x00\x1b[31mB`;

  const bad = await open(harness.port);
  try {
    const badGone = closed(bad);
    bad.write(hello(poison, 'bad'));
    await badGone;

    const good = await open(harness.port);
    try {
      good.write(hello(poison, 'good'));
      await waitFor(() => harness.hellos.length > 0, 3_000, '合法连接没有完成鉴权');

      const authLines = harness.logs.filter((line) => line.includes('鉴权'));
      assert.ok(authLines.length >= 2, '拒绝与通过两条鉴权日志都应包含 deviceId');
      for (const line of authLines) {
        assert.doesNotMatch(
          line,
          /[\r\n\x00-\x1f\x7f]/,
          `日志不得含控制字符: ${JSON.stringify(line)}`,
        );
        assert.doesNotMatch(line, /A{65}/, 'deviceId 必须截断至 64 字符');
      }
      assert.ok(
        harness.logs.every((line) => !/[\r\n\x00-\x1f\x7f]/.test(line)),
        '任何一行日志都不得被 deviceId 拆断',
      );
    } finally {
      good.destroy();
    }
  } finally {
    bad.destroy();
    await shutdown(harness);
  }
});
