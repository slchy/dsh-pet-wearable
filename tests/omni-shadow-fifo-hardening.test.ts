import assert from 'node:assert/strict';
import { test } from 'node:test';

import { OmniShadow, type OmniShadowOptions } from '../src/omni-shadow.ts';
import { MAX_PENDING_SEALS } from '../src/omni/shadow.ts';
import { ControlPlane, MAX_ORPHANS, MAX_PENDING_DELETES, type ControlGate } from '../src/omni/control-plane.ts';
import { buildSessionUpdate, composeInstructions } from '../src/omni/protocol.ts';
import type { RealtimeSocket } from '../src/qwen-realtime-asr.ts';

interface SentFrame {
  [key: string]: unknown;
}

class FakeSocket {
  readyState = 0;
  readonly sent: SentFrame[] = [];
  private readonly handlers = new Map<string, Array<(...args: unknown[]) => void>>();

  send(data: string): void {
    this.sent.push(JSON.parse(data) as SentFrame);
  }

  close(): void {
    this.readyState = 3;
    this.emit('close');
  }

  on(event: string, cb: (...args: never[]) => void): void {
    const list = this.handlers.get(event) ?? [];
    list.push(cb as (...args: unknown[]) => void);
    this.handlers.set(event, list);
  }

  emit(event: string, ...args: unknown[]): void {
    for (const cb of this.handlers.get(event) ?? []) {
      cb(...args);
    }
  }

  open(): void {
    this.readyState = 1;
    this.emit('open');
  }

  message(value: unknown): void {
    this.emit('message', Buffer.from(JSON.stringify(value)));
  }
}

interface ShadowHarness {
  readonly socket: FakeSocket;
  readonly events: Array<Record<string, unknown>>;
  readonly shadow: OmniShadow;
  ready(): void;
}

function makeShadow(
  onEmit?: (event: Record<string, unknown>, socket: FakeSocket) => void,
): ShadowHarness {
  const socket = new FakeSocket();
  const events: Array<Record<string, unknown>> = [];
  const options: OmniShadowOptions = {
    apiKey: '',
    dialect: 'dashscope',
    serve: 'full',
    connectTimeoutMs: 60_000,
    responseTimeoutMs: 60_000,
    now: () => 0,
    emit: (event) => {
      events.push(event);
      onEmit?.(event, socket);
    },
    socketFactory: () => socket as unknown as RealtimeSocket,
  };
  const shadow = new OmniShadow(options);

  return {
    socket,
    events,
    shadow,
    ready() {
      shadow.start();
      socket.open();
      socket.message({ type: 'session.updated' });
    },
  };
}

function framesOfType(frames: readonly SentFrame[], type: string): SentFrame[] {
  return frames.filter((frame) => frame['type'] === type);
}

function audioPayloads(frames: readonly SentFrame[]): Buffer[] {
  const payloads: Buffer[] = [];
  for (const frame of frames) {
    const audio = frame['audio'];
    if (frame['type'] === 'input_audio_buffer.append' && typeof audio === 'string') {
      payloads.push(Buffer.from(audio, 'base64'));
    }
  }
  return payloads;
}

function feedAndSeal(
  harness: ShadowHarness,
  seq: number,
  pcm: Buffer,
  silenceMs = 100,
): void {
  harness.shadow.feed(pcm);
  harness.shadow.seal(seq, silenceMs);
}

function responseDone(socket: FakeSocket): void {
  socket.message({
    type: 'response.done',
    response: { status: 'completed', output: [] },
  });
}

function metricFor(
  events: readonly Record<string, unknown>[],
  seq: number,
): Record<string, unknown> | undefined {
  return events.find((event) => event['seq'] === seq && typeof event['seal_s'] === 'number');
}

function sealSeconds(events: readonly Record<string, unknown>[], seq: number): number {
  const value = metricFor(events, seq)?.['seal_s'];
  if (typeof value !== 'number') {
    assert.fail(`seq ${seq} 缺少 seal_s`);
  }
  return value;
}

test('忙时封段按 FIFO 隔离音频与指标', { timeout: 10_000 }, () => {
  assert.ok(MAX_PENDING_SEALS >= 2);

  const harness = makeShadow();
  harness.ready();

  const bytesA = Buffer.alloc(320, 0x41);
  const bytesB = Buffer.alloc(320, 0x42);
  const bytesC = Buffer.alloc(640, 0x43);
  assert.equal(bytesA.length, bytesB.length);
  assert.equal(bytesC.length, 2 * bytesB.length);
  feedAndSeal(harness, 1, bytesA);
  feedAndSeal(harness, 2, bytesB);
  feedAndSeal(harness, 3, bytesC);

  assert.equal(harness.shadow.willServe(), true);
  assert.equal(harness.shadow.explain()['pending'], true);
  assert.equal(harness.shadow.canSpeakBackground(), false);
  assert.equal(harness.shadow.canAnswerText(), false);

  let before = harness.socket.sent.length;
  responseDone(harness.socket);

  // seal_s 只承诺与音频字节长度成正比，不绑定具体时钟刻度。
  const sealA = sealSeconds(harness.events, 1);
  assert.ok(sealA > 0);
  assert.deepEqual(audioPayloads(harness.socket.sent.slice(before)), [bytesB]);
  assert.equal(framesOfType(harness.socket.sent.slice(before), 'input_audio_buffer.commit').length, 1);
  assert.equal(framesOfType(harness.socket.sent.slice(before), 'response.create').length, 1);

  before = harness.socket.sent.length;
  responseDone(harness.socket);

  const sealB = sealSeconds(harness.events, 2);
  assert.ok(sealB > 0);
  assert.equal(sealB, sealA);
  assert.deepEqual(audioPayloads(harness.socket.sent.slice(before)), [bytesC]);
  assert.equal(framesOfType(harness.socket.sent.slice(before), 'input_audio_buffer.commit').length, 1);
  assert.equal(framesOfType(harness.socket.sent.slice(before), 'response.create').length, 1);

  responseDone(harness.socket);
  const sealC = sealSeconds(harness.events, 3);
  assert.ok(sealC > 0);
  assert.ok(Math.abs(sealC - 2 * sealB) < 1e-6);
});

test('封段队列满时淘汰最早段并保留最新段', { timeout: 10_000 }, () => {
  const harness = makeShadow();
  harness.ready();

  feedAndSeal(harness, 1, Buffer.alloc(64, 0x41));

  for (let seq = 2; seq <= MAX_PENDING_SEALS + 2; seq += 1) {
    feedAndSeal(harness, seq, Buffer.alloc(256, seq));
  }

  const skipped = harness.events.find(
    (event) => event['seq'] === 2 && event['skipped'] === 'queue_full',
  );
  assert.ok(skipped);
  assert.deepEqual(
    { seq: skipped['seq'], skipped: skipped['skipped'] },
    { seq: 2, skipped: 'queue_full' },
  );

  responseDone(harness.socket);

  for (let seq = 3; seq <= MAX_PENDING_SEALS + 2; seq += 1) {
    const audio = audioPayloads(harness.socket.sent);
    const latest = audio[audio.length - 1];
    assert.ok(latest);
    assert.deepEqual(latest, Buffer.alloc(256, seq));

    if (seq < MAX_PENDING_SEALS + 2) {
      responseDone(harness.socket);
    }
  }
});

test('restart 丢弃排队封段并一次裸 commit 已上传字节', { timeout: 10_000 }, () => {
  const harness = makeShadow();
  harness.ready();

  const serverBytes = Buffer.alloc(32_000, 0x58);
  harness.shadow.feed(serverBytes);
  const ack = harness.shadow.enqueueSpeech('占用响应', { kind: 'ack' });
  assert.ok(ack);

  feedAndSeal(harness, 11, Buffer.alloc(32_000, 0x42));
  feedAndSeal(harness, 12, Buffer.alloc(32_000, 0x43));

  const commitsBeforeRestart = framesOfType(harness.socket.sent, 'input_audio_buffer.commit').length;
  harness.shadow.restart([]);

  assert.equal(harness.shadow.explain()['pending'], false);
  assert.equal(
    framesOfType(harness.socket.sent, 'input_audio_buffer.commit').length - commitsBeforeRestart,
    1,
  );

  responseDone(harness.socket);

  assert.deepEqual(audioPayloads(harness.socket.sent), [serverBytes]);
  assert.equal(framesOfType(harness.socket.sent, 'input_audio_buffer.commit').length, 1);
  assert.equal(framesOfType(harness.socket.sent, 'response.create').length, 1);
});

test('discard 丢弃排队本地帧、保留服务端字节且不补发队列', { timeout: 10_000 }, () => {
  const harness = makeShadow();
  harness.ready();

  const serverBytes = Buffer.alloc(32_000, 0x58);
  harness.shadow.feed(serverBytes);
  const ack = harness.shadow.enqueueSpeech('占用响应', { kind: 'ack' });
  assert.ok(ack);

  feedAndSeal(harness, 21, Buffer.alloc(32_000, 0x42));
  feedAndSeal(harness, 22, Buffer.alloc(32_000, 0x43));

  harness.shadow.discard();
  assert.equal(harness.shadow.explain()['pending'], false);
  assert.equal(framesOfType(harness.socket.sent, 'input_audio_buffer.commit').length, 0);

  responseDone(harness.socket);

  assert.deepEqual(audioPayloads(harness.socket.sent), [serverBytes]);
  assert.equal(framesOfType(harness.socket.sent, 'input_audio_buffer.commit').length, 0);

  harness.shadow.restart([]);
  assert.equal(framesOfType(harness.socket.sent, 'input_audio_buffer.commit').length, 1);
  assert.deepEqual(audioPayloads(harness.socket.sent), [serverBytes]);
});

test('finish 在 broken 状态下按顺序标记所有残余封段', { timeout: 10_000 }, () => {
  const harness = makeShadow((event, socket) => {
    if (event['seq'] === 1 && typeof event['seal_s'] === 'number') {
      socket.close();
    }
  });
  harness.ready();

  feedAndSeal(harness, 1, Buffer.alloc(64, 0x41));
  feedAndSeal(harness, 2, Buffer.alloc(64, 0x42));
  feedAndSeal(harness, 3, Buffer.alloc(64, 0x43));

  responseDone(harness.socket);

  const brokenQueueEntries = harness.events.filter(
    (event) => typeof event['seq'] === 'number' && event['skipped'] === 'broken',
  );
  assert.deepEqual(
    brokenQueueEntries.map((event) => event['seq']),
    [2, 3],
  );
});

interface OverflowInfo {
  readonly kind: 'delete' | 'orphan';
  readonly droppedId?: string;
  readonly droppedCount: number;
}

function makeControlPlane() {
  const sent: Array<Record<string, unknown>> = [];
  const logs: string[] = [];
  const overflows: OverflowInfo[] = [];
  const gate: ControlGate = { state: 'busy', hasResp: true, socketOpen: true };
  const plane = new ControlPlane({
    send: (payload) => {
      sent.push(payload as Record<string, unknown>);
      return true;
    },
    log: (line) => {
      logs.push(line);
    },
    sessionUpdate: (dynamicContext) => buildSessionUpdate({
      instructions: composeInstructions({ dynamicContext }),
      serve: true,
    }),
    gate: () => gate,
    onAbortQueued: () => {},
    onHistoryOverflow: (info) => {
      overflows.push(info);
    },
  });

  return { sent, logs, overflows, plane };
}

test('ControlPlane 删除队列达到容量后才溢出并报告淘汰 ID', { timeout: 10_000 }, () => {
  assert.equal(MAX_PENDING_DELETES, 64);

  const harness = makeControlPlane();
  const firstBatch = Array.from({ length: MAX_PENDING_DELETES }, (_, index) => `delete-${index}`);
  harness.plane.deleteItems(firstBatch);

  assert.equal(harness.plane.pendingDeletes.length, MAX_PENDING_DELETES);
  assert.equal(harness.plane.droppedDeletes, 0);
  assert.equal(harness.plane.historyTainted, false);
  assert.deepEqual(harness.overflows, []);

  harness.plane.deleteItems(['delete-64']);

  assert.equal(harness.plane.pendingDeletes.length, MAX_PENDING_DELETES);
  assert.equal(harness.plane.pendingDeletes[0], 'delete-1');
  assert.equal(harness.plane.droppedDeletes, 1);
  assert.equal(harness.plane.historyTainted, true);
  assert.deepEqual(harness.overflows, [
    { kind: 'delete', droppedId: 'delete-0', droppedCount: 1 },
  ]);
  assert.ok(harness.logs.some((line) => line.includes('delete-0') && line.includes('1')));
});

test('ControlPlane 孤儿队列达到容量后才溢出并报告累计次数', { timeout: 10_000 }, () => {
  assert.equal(MAX_ORPHANS, 16);

  const harness = makeControlPlane();
  for (let index = 0; index < MAX_ORPHANS; index += 1) {
    harness.plane.rememberOrphan({ assistant: [`orphan-${index}`], user: null });
  }

  assert.equal(harness.plane.orphans.length, MAX_ORPHANS);
  assert.equal(harness.plane.droppedOrphans, 0);
  assert.equal(harness.plane.historyTainted, false);
  assert.deepEqual(harness.overflows, []);

  harness.plane.rememberOrphan({ assistant: ['orphan-16'], user: null });

  assert.equal(harness.plane.orphans.length, MAX_ORPHANS);
  assert.equal(harness.plane.orphans[0]?.assistant[0], 'orphan-1');
  assert.equal(harness.plane.droppedOrphans, 1);
  assert.equal(harness.plane.historyTainted, true);
  assert.deepEqual(harness.overflows, [
    { kind: 'orphan', droppedCount: 1 },
  ]);
  assert.ok(harness.logs.some((line) => line.includes('1')));
});
