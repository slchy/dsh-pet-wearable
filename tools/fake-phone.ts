/**
 * 假手机：最小客户端，用来验证云端链路而不碰真机。
 *
 * 它同时是**协议的最小实现**（将来开源时给客户端作者当参照）：
 *   [type:u8][len:u32 LE][payload]
 *   Hello(6) ──▶ ◀── Welcome(4)
 *   之后：上行 Audio(1) / Image(2) / Wake(3) / Ping(4) / Event(7) / CaptureImage(8)
 *         下行 Audio(1) / Control(2) / Call(3) / Pong(5)
 *
 * **`Hello` 是必需的**：能力只能从它自报（`capabilities`），云端拿不到就断开。
 *
 * 用法：
 *   node tools/fake-phone.ts --port 8766 --sbc ../../tmp/voice_1793904904745.sbc \
 *     [--token <hex>] [--host 127.0.0.1] [--frames 400] [--tls [--ca cert.pem]]
 *     [--hq --image <path>] [--hq-after 3000]
 *
 * `--tls` 不给 `--ca` 时跳过证书校验（本地自签图省事）；给了 `--ca` 就严格校验 ——
 * 这也是「自签 CA 打进客户端 = 天然 pinning」在测试里的样子。
 *
 * `--hq` 模拟**协作式高清照**：收到 `Call{op:'capture', intent:'detail'}` 后回一条
 * `Event{kind:'capture.waiting', id}`（等于「请按快门」），`--hq-after` 毫秒后按 id 回
 * `CaptureImage`。收到 `capture.cancel` 会先清掉该 id 的全部在途定时器，再回
 * `capture.failed{code:'cancelled'}`；收到 `session.end` 则收尾断开。
 * 用它能整条链路（含云端 `awaiting_shot`）不碰真机跑通。
 *
 * 退出码 0 表示：握手拿到 `Welcome`，且收到了下行 Audio（或至少 Pong/Call/Control）。
 */
import { readFileSync } from 'node:fs';
import { connect, type Socket } from 'node:net';
import { connect as tlsConnect } from 'node:tls';

const FRAME_HEADER_BYTES = 5;
const UP = { Audio: 1, Image: 2, Wake: 3, Ping: 4, Hello: 6, Event: 7, CaptureImage: 8 } as const;
const DOWN = { Audio: 1, Control: 2, Call: 3, Welcome: 4, Pong: 5 } as const;

function opt(argv: string[], flag: string, def: string): string {
  const i = argv.indexOf(flag);
  return i >= 0 && i + 1 < argv.length ? (argv[i + 1] ?? def) : def;
}

function frame(type: number, payload: Buffer): Buffer {
  const header = Buffer.alloc(FRAME_HEADER_BYTES);
  header.writeUInt8(type, 0);
  header.writeUInt32LE(payload.length, 1);
  return Buffer.concat([header, payload]);
}

const argv = process.argv.slice(2);
const host = opt(argv, '--host', '127.0.0.1');
const port = Number(opt(argv, '--port', '8766'));
const sbcPath = opt(argv, '--sbc', '');
const token = opt(argv, '--token', '');
const frameLimit = Number(opt(argv, '--frames', '400'));
const useTls = argv.includes('--tls');
const caPath = opt(argv, '--ca', '');
const hqMode = argv.includes('--hq');
const hqImagePath = opt(argv, '--image', '');
const hqAfterMs = Number(opt(argv, '--hq-after', '3000'));

let gotAudio = 0;
const gotCalls: string[] = [];
const gotControl: string[] = [];
let gotPong = false;
let welcome = false;
let sessionEnded = false;
let buffered = Buffer.alloc(0);
let pinger: ReturnType<typeof setInterval> | null = null;

/**
 * 在途拍照定时器，按拍照请求 `id` 归组：`capture.waiting` 与 `sendHqPhoto` 各一个。
 * `capture.cancel` / 断线时必须清掉，否则取消之后还会照样发事件和回图。
 */
const captureTimers = new Map<string, ReturnType<typeof setTimeout>[]>();
/** 已结算（已回图或已取消）的拍照请求 id：保证每个 id 至多回复一次。 */
const settledCaptures = new Set<string>();

function stopPinger(): void {
  if (pinger !== null) {
    clearInterval(pinger);
    pinger = null;
  }
}

/**
 * 自报能力。只有在 `--hq` 模式下才上报拍照能力（`detail.needsUser: true` 与真眼镜一致：
 * 高清要人按快门，云端才会进 `awaiting_shot` 等我们回图）；未启用 `--hq` 时留空，
 * 避免云端下发拍照请求后客户端静默忽略。
 */
function capabilities(): string {
  return JSON.stringify({
    audioIn: 'msbc',
    capture: hqMode
      ? {
          glance: { needsUser: false },
          detail: { needsUser: true },
        }
      : {},
    presence: true,
    power: true,
    summon: false,
    listenStart: false,
    played: false,
    ignorePhrases: ['小爱同学'],
  });
}

function sendEvent(event: Record<string, unknown>): void {
  if (sessionEnded || socket.writableEnded || socket.destroyed) {
    return;
  }
  const payload = Buffer.from(JSON.stringify(event), 'utf8');
  socket.write(frame(UP.Event, payload));
  console.log(`→ Event ${JSON.stringify(event)}`);
}

/** `[idLen:u8][id][JPEG]` —— 与云端 `parseV2CaptureImage` 对齐 */
function sendCaptureImage(id: string, jpeg: Buffer): void {
  if (sessionEnded || socket.writableEnded || socket.destroyed) {
    return;
  }
  const idBytes = Buffer.from(id, 'utf8');
  const payload = Buffer.concat([Buffer.from([idBytes.length]), idBytes, jpeg]);
  socket.write(frame(UP.CaptureImage, payload));
  console.log(`→ CaptureImage id=${id} ${jpeg.length} B（假装用户按了快门）`);
}

/** 模拟「用户按下快门 → 相册里多了一张」（同一 id 至多回复一次） */
function sendHqPhoto(id: string): void {
  if (sessionEnded || settledCaptures.has(id)) {
    return;
  }
  if (hqImagePath === '') {
    console.error('✗ --hq 需要 --image <一张 JPEG>');
    process.exit(1);
  }
  settledCaptures.add(id);
  cancelCaptureTimers(id);
  sendCaptureImage(id, readFileSync(hqImagePath));
}

/** 记下某个拍照请求的定时器，取消 / 断线时按 id 全部清掉 */
function trackCaptureTimer(id: string, timer: ReturnType<typeof setTimeout>): void {
  const timers = captureTimers.get(id);
  if (timers === undefined) {
    captureTimers.set(id, [timer]);
    return;
  }
  timers.push(timer);
}

/** 清掉该 id 下全部未触发的定时器并删去条目：取消后绝不再发 waiting / CaptureImage */
function cancelCaptureTimers(id: string): void {
  const timers = captureTimers.get(id);
  if (timers === undefined) {
    return;
  }
  for (const timer of timers) {
    clearTimeout(timer);
  }
  captureTimers.delete(id);
}

/** 断线时清空全部在途拍照定时器 */
function cancelAllCaptureTimers(): void {
  for (const timers of captureTimers.values()) {
    for (const timer of timers) {
      clearTimeout(timer);
    }
  }
  captureTimers.clear();
}

function onCall(payload: Buffer): void {
  if (sessionEnded) {
    return;
  }
  let call: Record<string, unknown>;
  try {
    const parsed: unknown = JSON.parse(payload.toString('utf8'));
    if (parsed === null || typeof parsed !== 'object' || Array.isArray(parsed)) {
      console.error(`✗ Call 不是合法 JSON 对象：${payload.toString('utf8').slice(0, 120)}`);
      return;
    }
    call = parsed as Record<string, unknown>;
  } catch {
    console.error(`✗ Call 不是合法 JSON：${payload.toString('utf8').slice(0, 120)}`);
    return;
  }
  const op = typeof call['op'] === 'string' ? call['op'] : '';
  const id = typeof call['id'] === 'string' ? call['id'] : '';
  gotCalls.push(op);
  console.log(`← Call ${JSON.stringify(call)}`);

  // v2 的收尾原语（没有 id）：标记结束、停掉心跳、清掉在途拍照，优雅断开
  if (op === 'session.end') {
    console.log('← session.end：会话结束，断开连接');
    sessionEnded = true;
    stopPinger();
    cancelAllCaptureTimers();
    socket.end();
    return;
  }

  if (!hqMode || id === '') {
    return;
  }
  if (op === 'capture') {
    if (settledCaptures.has(id)) {
      return;
    }
    cancelCaptureTimers(id);
    if (call['intent'] === 'detail') {
      // 真实的手机要先建 P2P（约 5 s）再回报就绪；这里只等一小会儿
      trackCaptureTimer(id, setTimeout(() => {
        if (sessionEnded || settledCaptures.has(id)) {
          return;
        }
        sendEvent({ kind: 'capture.waiting', id, say: '好，请按一下眼镜上的快门，我等着。' });
        trackCaptureTimer(id, setTimeout(() => { sendHqPhoto(id); }, hqAfterMs));
      }, 300));
    } else {
      // 低清直出：不用人动手，立刻回
      sendHqPhoto(id);
    }
    return;
  }
  if (op === 'capture.cancel') {
    console.log('← capture.cancel：放弃这张高清图');
    cancelCaptureTimers(id);
    if (!settledCaptures.has(id)) {
      settledCaptures.add(id);
      sendEvent({ kind: 'capture.failed', id, code: 'cancelled' });
    }
  }
}

function onData(chunk: Buffer): void {
  if (sessionEnded) {
    return;
  }
  buffered = Buffer.concat([buffered, chunk]);
  while (!sessionEnded && buffered.length >= FRAME_HEADER_BYTES) {
    const type = buffered.readUInt8(0);
    const len = buffered.readUInt32LE(1);
    if (buffered.length < FRAME_HEADER_BYTES + len) {
      return;
    }
    const payload = buffered.subarray(FRAME_HEADER_BYTES, FRAME_HEADER_BYTES + len);
    buffered = buffered.subarray(FRAME_HEADER_BYTES + len);
    if (type === DOWN.Audio) {
      gotAudio += 1;
    } else if (type === DOWN.Call) {
      onCall(payload);
    } else if (type === DOWN.Control) {
      gotControl.push(payload.toString('utf8'));
    } else if (type === DOWN.Welcome) {
      welcome = true;
      console.log(`← Welcome ${payload.toString('utf8')}`);
    } else if (type === DOWN.Pong) {
      gotPong = true;
    }
  }
}

async function onReady(): Promise<void> {
  console.log(`✓ 已连接 ${useTls ? 'tls' : 'tcp'}://${host}:${port}`);

  const hello = Buffer.from(
    JSON.stringify({
      proto: 2,
      deviceId: 'fake-phone',
      ...(token === '' ? {} : { token }),
      capabilities: JSON.parse(capabilities()) as unknown,
    }),
    'utf8',
  );
  socket.write(frame(UP.Hello, hello));
  console.log('→ Hello（proto=2，自报能力）');

  socket.write(frame(UP.Ping, Buffer.alloc(0)));
  socket.write(frame(UP.Wake, Buffer.from('fake-transaction\nfake-request', 'utf8')));

  // 真手机每 10 s 发一次心跳；不发的话云端 45 s 空闲看门狗会把连接掐掉
  // （`--hq` 要等几十秒，测试时必须像真机一样保活）
  pinger = setInterval(() => {
    if (socket.writableEnded || socket.destroyed) {
      stopPinger();
      return;
    }
    socket.write(frame(UP.Ping, Buffer.alloc(0)));
  }, 10_000);
  socket.on('close', () => {
    stopPinger();
    cancelAllCaptureTimers();
  });

  if (sbcPath !== '') {
    const sbc = readFileSync(sbcPath);
    const CHUNK = 570; // 10 × 57 B mSBC
    let sent = 0;
    for (let off = 0; off < sbc.length && sent < frameLimit; off += CHUNK) {
      if (socket.writableEnded || socket.destroyed) {
        break;
      }
      socket.write(frame(UP.Audio, sbc.subarray(off, off + CHUNK)));
      sent += 1;
      await new Promise((r) => setTimeout(r, 20));
    }
    console.log(`→ Audio ×${sent}（${sbc.length} B mSBC）`);
  }

  // 再等一会儿，让一轮跑完（TTS 是流式下发的）。`--hq` 要等外部触发 + 等人按快门，留宽一点
  const holdMs = Number(opt(argv, '--hold', hqMode ? '30000' : '6000'));
  setTimeout(() => {
    console.log(
      `← Welcome=${welcome}  Audio ×${gotAudio}  Call=[${gotCalls.join(', ')}]` +
        `  Control=[${gotControl.join(', ')}]  Pong=${gotPong}`,
    );
    stopPinger();
    cancelAllCaptureTimers();
    socket.end();
    const ok = welcome && (gotAudio > 0 || gotPong || gotCalls.length > 0 || gotControl.length > 0);
    process.exit(ok ? 0 : 1);
  }, holdMs);
}

const socket: Socket = useTls
  ? tlsConnect(
    {
      host,
      port,
      rejectUnauthorized: caPath !== '',
      servername: undefined, // 连的是 IP：证书里写 SAN=IP，别拿 IP 当域名比对
      ...(caPath !== '' ? { ca: readFileSync(caPath) } : {}),
    },
    () => { void onReady(); },
  ) as unknown as Socket
  : connect(port, host, () => { void onReady(); });

socket.on('data', onData);
socket.on('error', (e: Error) => {
  console.error(`✗ ${e.message}`);
  process.exit(1);
});
