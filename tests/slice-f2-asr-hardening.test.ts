import assert from 'node:assert/strict';
import { test } from 'node:test';

import {
  QwenRealtimeAsr,
  type RealtimeSocket,
} from '../src/qwen-realtime-asr.ts';
import { UtteranceAssembler } from '../src/utterance-assembler.ts';

interface SentMessage {
  type: string;
  audio?: string;
}

class FakeSocket {
  readyState = 0;
  readonly sent: SentMessage[] = [];
  private readonly handlers = new Map<string, Array<(...args: unknown[]) => void>>();

  send(data: string): void {
    this.sent.push(JSON.parse(data) as SentMessage);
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
    for (const cb of this.handlers.get(event) ?? []) cb(...args);
  }

  open(): void {
    this.readyState = 1;
    this.emit('open');
  }

  message(value: unknown): void {
    this.emit('message', JSON.stringify(value));
  }

  types(): string[] {
    return this.sent.map((message) => message.type);
  }

  audioPayloads(): Buffer[] {
    return this.sent
      .filter((message) => message.type === 'input_audio_buffer.append')
      .map((message) => Buffer.from(message.audio ?? '', 'base64'));
  }
}

const asSocket = (socket: FakeSocket): RealtimeSocket => socket as unknown as RealtimeSocket;

function wait(ms: number): Promise<void> {
  return new Promise((resolve) => { setTimeout(resolve, ms); });
}

async function readyAsr(options: {
  decodeTimeoutMs?: number;
  maxBacklogBytes?: number;
  onSentence?: (text: string, index: number, commitSeq?: number) => void;
  onError?: (error: Error) => void;
  log?: (line: string) => void;
} = {}): Promise<{
  asr: QwenRealtimeAsr;
  socket: FakeSocket;
  sockets: FakeSocket[];
  sentences: Array<{ text: string; index: number; commitSeq?: number }>;
  partials: string[];
  errors: string[];
  logs: string[];
}> {
  const sockets: FakeSocket[] = [];
  const sentences: Array<{ text: string; index: number; commitSeq?: number }> = [];
  const partials: string[] = [];
  const errors: string[] = [];
  const logs: string[] = [];
  const asr = new QwenRealtimeAsr({
    apiKey: 'test-key',
    decodeTimeoutMs: options.decodeTimeoutMs,
    ...(options.maxBacklogBytes === undefined ? {} : { maxBacklogBytes: options.maxBacklogBytes }),
    onSentence: (text, index, commitSeq) => {
      sentences.push({ text, index, commitSeq });
      options.onSentence?.(text, index, commitSeq);
    },
    onPartial: (text) => { partials.push(text); },
    onError: (error) => {
      errors.push(error.message);
      options.onError?.(error);
    },
    log: (line) => {
      logs.push(line);
      options.log?.(line);
    },
    socketFactory: () => {
      const socket = new FakeSocket();
      sockets.push(socket);
      return asSocket(socket);
    },
  });
  const connecting = asr.connect();
  const socket = sockets[0];
  assert.ok(socket);
  socket.open();
  await connecting;
  socket.message({ type: 'session.updated' });
  return { asr, socket, sockets, sentences, partials, errors, logs };
}

async function openNext(socket: FakeSocket): Promise<void> {
  socket.open();
  await new Promise<void>((resolve) => { setImmediate(resolve); });
  socket.message({ type: 'session.updated' });
}

function frame(marker: number, size = 640): Buffer {
  return Buffer.alloc(size, marker);
}

test('S5.1 默认解码等待覆盖 300 ms 在途定稿并合并后续句子', async (t) => {
  t.mock.timers.enable({ apis: ['setTimeout'] });
  let resolveDecode!: () => void;
  let resolveDecodeStarted!: () => void;
  const decodeStarted = new Promise<void>((resolve) => { resolveDecodeStarted = resolve; });
  let awaitDecodeCalls = 0;
  let now = 0;
  const utterances: string[] = [];
  const assembler = new UtteranceAssembler({
    quietMs: 0,
    extendMs: 0,
    maxExtensions: 0,
    fallbackWindowMs: 0,
    threshold: 0,
    recentMaxBytes: 4096,
    log: () => {},
    now: () => now,
    awaitDecode: () => {
      awaitDecodeCalls += 1;
      if (awaitDecodeCalls === 1) {
        resolveDecodeStarted();
        return new Promise<void>((resolve) => { resolveDecode = resolve; });
      }
      return null;
    },
    onUtterance: (text) => { utterances.push(text); },
  });

  try {
    assembler.addSentence('第一段文本前半句');
    t.mock.timers.tick(1);
    now = 1;
    await decodeStarted;
    assert.equal(awaitDecodeCalls, 1);

    t.mock.timers.tick(300);
    now = 301;
    assert.equal(utterances.length, 0, '默认 400 ms 解码等待内不得提前定稿');

    resolveDecode();
    assembler.addSentence('第二段文本后半句');
    await new Promise<void>((resolve) => { setImmediate(resolve); });
    t.mock.timers.tick(1);
    now = 302;
    await new Promise<void>((resolve) => { setImmediate(resolve); });

    assert.deepEqual(utterances, ['第一段文本前半句第二段文本后半句']);
  } finally {
    assembler.dispose();
    t.mock.timers.reset();
  }
});

test('S5 默认 400 ms 解码等待超时后按当前文本放行', async (t) => {
  t.mock.timers.enable({ apis: ['setTimeout'] });
  const utterances: string[] = [];
  const assembler = new UtteranceAssembler({
    quietMs: 0,
    extendMs: 0,
    maxExtensions: 0,
    fallbackWindowMs: 0,
    threshold: 0,
    recentMaxBytes: 4096,
    awaitDecode: () => new Promise<void>(() => {}),
    log: () => {},
    onUtterance: (text) => { utterances.push(text); },
  });

  try {
    assembler.addSentence('超时也要送达');
    t.mock.timers.tick(1);
    t.mock.timers.tick(398);
    assert.equal(utterances.length, 0, '默认解码等待未满 400 ms 不得放行');

    t.mock.timers.tick(2);
    await new Promise<void>((resolve) => { setImmediate(resolve); });
    assert.deepEqual(utterances, ['超时也要送达']);
  } finally {
    assembler.dispose();
    t.mock.timers.reset();
  }
});

test('S5.2 显式 decodeWaitMs=60 超时仍按当前文本放行', async (t) => {
  t.mock.timers.enable({ apis: ['setTimeout'] });
  const utterances: string[] = [];
  const assembler = new UtteranceAssembler({
    quietMs: 0,
    extendMs: 0,
    maxExtensions: 0,
    fallbackWindowMs: 0,
    threshold: 0,
    recentMaxBytes: 4096,
    decodeWaitMs: 60,
    awaitDecode: () => new Promise<void>(() => {}),
    log: () => {},
    onUtterance: (text) => { utterances.push(text); },
  });

  try {
    assembler.addSentence('不应吞掉');
    t.mock.timers.tick(1);
    t.mock.timers.tick(58);
    assert.equal(utterances.length, 0, '显式 60 ms 解码等待未满不得放行');

    t.mock.timers.tick(2);
    await new Promise<void>((resolve) => { setImmediate(resolve); });
    assert.deepEqual(utterances, ['不应吞掉']);
  } finally {
    assembler.dispose();
    t.mock.timers.reset();
  }
});

test('S6.1 8 秒暂存上限保留 3 秒解码窗口内的全部音频', async () => {
  const h = await readyAsr();
  try {
    const firstHeld = frame(0xa1);
    h.asr.feed(frame(0x01), true);
    h.asr.commit();
    for (let index = 0; index < 150; index += 1) {
      h.asr.feed(index === 0 ? firstHeld : frame(0xb2), true);
    }
    assert.equal(h.logs.filter((line) => line.includes('暂存溢出')).length, 0);

    h.socket.message({
      type: 'conversation.item.input_audio_transcription.completed',
      transcript: '第一段。',
    });
    const payloads = h.socket.audioPayloads();
    assert.equal(payloads.length, 151);
    assert.equal(payloads[1]?.[0], 0xa1);
    assert.equal(payloads.slice(1).length, 150);
  } finally {
    h.asr.close();
  }
});

test('S6.1 超过 4 秒暂存经 error 迁移后不截断句首帧', async () => {
  const h = await readyAsr();
  try {
    h.asr.feed(frame(0x01), true);
    h.asr.commit();

    const heldFrames = Array.from({ length: 250 }, (_, index) => frame(index === 0 ? 0x4f : 0x25));
    for (const pcm of heldFrames) h.asr.feed(pcm, true);
    h.asr.commit();

    h.socket.message({ type: 'error', error: { message: 'transient' } });
    const next = h.sockets[1];
    assert.ok(next);
    await openNext(next);

    const payloads = next.audioPayloads();
    assert.equal(payloads.length, 250);
    assert.equal(payloads[0]?.[0], 0x4f);
    assert.deepEqual(payloads.map((pcm) => pcm[0]), heldFrames.map((pcm) => pcm[0]));
    assert.equal(next.types().filter((type) => type === 'input_audio_buffer.commit').length, 1);
    assert.equal(h.logs.filter((line) => line.includes('未就绪缓冲超限')).length, 0);
  } finally {
    h.asr.close();
  }
});

test('S6.2 超过 8 秒按 FIFO 淘汰并裁掉孤立边界，不补发空 commit', async () => {
  const h = await readyAsr({ decodeTimeoutMs: 0 });
  try {
    h.asr.feed(frame(0x01), true);
    h.asr.commit();
    // 先暂存一小段旧语音并封段，再用满 8 秒的新段语音将其完整顶出暂存区
    h.asr.feed(frame(0xc1), true);
    h.asr.commit();
    for (let index = 0; index < 400; index += 1) {
      h.asr.feed(frame(0xd1), true);
    }
    h.asr.commit();
    assert.ok(h.logs.some((line) => line.includes('暂存溢出')));

    h.socket.message({
      type: 'conversation.item.input_audio_transcription.completed',
      transcript: '首段。',
    });
    const commits = h.socket.types().filter((type) => type === 'input_audio_buffer.commit');
    assert.equal(commits.length, 2);
    const flushedAfterFirst = h.socket.audioPayloads().slice(1);
    assert.equal(flushedAfterFirst.length, 400);
    assert.equal(flushedAfterFirst[0]?.[0], 0xd1);
    assert.equal(flushedAfterFirst.at(-1)?.[0], 0xd1);
  } finally {
    h.asr.close();
  }
});

test('S7.2 未就绪的两段音频按两个独立 commit 保序补发', async () => {
  const sockets: FakeSocket[] = [];
  const sentences: Array<{ text: string; index: number; commitSeq?: number }> = [];
  const asr = new QwenRealtimeAsr({
    apiKey: 'test-key',
    onSentence: (text, index, commitSeq) => { sentences.push({ text, index, commitSeq }); },
    socketFactory: () => {
      const socket = new FakeSocket();
      sockets.push(socket);
      return asSocket(socket);
    },
  });
  try {
    const connecting = asr.connect();
    const first = sockets[0];
    assert.ok(first);
    first.open();
    await connecting;
    asr.feed(frame(0xa2), true);
    asr.commit();
    asr.feed(frame(0xa3), true);
    asr.commit();
    asr.commit();
    first.message({ type: 'session.updated' });

    // 就绪后只先发送段 1 并封段；段 2 留在解码期暂存队列，避免解码窗口内推音频被服务端丢弃
    assert.equal(first.audioPayloads().length, 1);
    assert.equal(first.audioPayloads()[0]?.[0], 0xa2);
    assert.equal(first.types().filter((type) => type === 'input_audio_buffer.commit').length, 1);
    assert.equal(asr.commitSeq(), 1);
    first.message({
      type: 'conversation.item.input_audio_transcription.completed',
      transcript: '段一。',
    });
    assert.equal(first.audioPayloads().length, 2);
    assert.equal(first.types().filter((type) => type === 'input_audio_buffer.commit').length, 2);
    assert.equal(asr.commitSeq(), 2);
    assert.equal(first.audioPayloads().at(-1)?.[0], 0xa3);
    first.message({
      type: 'conversation.item.input_audio_transcription.completed',
      transcript: '段二。',
    });
    assert.deepEqual(sentences.map((sentence) => [sentence.text, sentence.commitSeq]), [
      ['段一。', 1],
      ['段二。', 2],
    ]);
  } finally {
    asr.close();
  }
});

test('S7.3 解码期多次封段逐段补发并占用 commitSeq 1/2/3', async () => {
  const h = await readyAsr();
  try {
    h.asr.feed(frame(0xb1), true);
    h.asr.commit();
    h.asr.feed(frame(0xb2), true);
    h.asr.commit();
    h.asr.feed(frame(0xb3), true);
    h.asr.commit();
    assert.equal(h.asr.commitSeq(), 1);

    h.socket.message({
      type: 'conversation.item.input_audio_transcription.completed',
      transcript: '段一。',
    });
    assert.equal(h.asr.commitSeq(), 2);
    assert.equal(h.socket.types().filter((type) => type === 'input_audio_buffer.commit').length, 2);
    assert.equal(h.socket.audioPayloads().at(-1)?.[0], 0xb2);

    h.socket.message({
      type: 'conversation.item.input_audio_transcription.completed',
      transcript: '段二。',
    });
    assert.equal(h.asr.commitSeq(), 3);
    assert.equal(h.socket.types().filter((type) => type === 'input_audio_buffer.commit').length, 3);
    assert.equal(h.socket.audioPayloads().at(-1)?.[0], 0xb3);
  } finally {
    h.asr.close();
  }
});

test('S7.4 解码超时将两段及 commit 边界按序迁移到新 socket', async () => {
  const sockets: FakeSocket[] = [];
  const asr = new QwenRealtimeAsr({
    apiKey: 'test-key',
    decodeTimeoutMs: 20,
    onSentence: () => {},
    socketFactory: () => {
      const socket = new FakeSocket();
      sockets.push(socket);
      return asSocket(socket);
    },
  });
  try {
    const connecting = asr.connect();
    const first = sockets[0];
    assert.ok(first);
    first.open();
    await connecting;
    first.message({ type: 'session.updated' });
    asr.feed(frame(0xc3), true);
    asr.commit();
    asr.feed(frame(0xc4), true);
    asr.commit();
    asr.feed(frame(0xc5), true);
    asr.commit();

    await wait(50);
    const second = sockets[1];
    assert.ok(second);
    await openNext(second);
    // 新连接就绪后先发段 2 并封段，段 3 等段 2 定稿后再发，严禁解码窗内抢发
    assert.deepEqual(second.types(), [
      'session.update',
      'input_audio_buffer.append',
      'input_audio_buffer.commit',
    ]);
    assert.deepEqual(second.audioPayloads().map((pcm) => pcm[0]), [0xc4]);
    second.message({
      type: 'conversation.item.input_audio_transcription.completed',
      transcript: '段二。',
    });
    assert.deepEqual(second.types(), [
      'session.update',
      'input_audio_buffer.append',
      'input_audio_buffer.commit',
      'input_audio_buffer.append',
      'input_audio_buffer.commit',
    ]);
    assert.deepEqual(second.audioPayloads().map((pcm) => pcm[0]), [0xc4, 0xc5]);
  } finally {
    asr.close();
  }
});

test('S7.4 flushHeld 的 commit 写失败时回灌当前段边界与后续段', async () => {
  const sockets: FakeSocket[] = [];
  let failedCommitWrite = false;
  const asr = new QwenRealtimeAsr({
    apiKey: 'test-key',
    onSentence: () => {},
    socketFactory: () => {
      const socket = new FakeSocket();
      if (sockets.length === 0) {
        const send = socket.send.bind(socket);
        let commitWrites = 0;
        socket.send = (data: string): void => {
          const message = JSON.parse(data) as SentMessage;
          if (message.type === 'input_audio_buffer.commit') {
            commitWrites += 1;
            if (commitWrites === 2) {
              failedCommitWrite = true;
              throw new Error('commit write failed');
            }
          }
          send(data);
        };
      }
      sockets.push(socket);
      return asSocket(socket);
    },
  });
  try {
    const connecting = asr.connect();
    const first = sockets[0];
    assert.ok(first);
    first.open();
    await connecting;
    first.message({ type: 'session.updated' });

    asr.feed(frame(0x51), true);
    asr.commit();
    asr.feed(frame(0x52), true);
    asr.commit();
    asr.feed(frame(0x53), true);
    asr.commit();
    first.message({
      type: 'conversation.item.input_audio_transcription.completed',
      transcript: '段一。',
    });
    assert.equal(failedCommitWrite, true);
    assert.deepEqual(first.audioPayloads().map((pcm) => pcm[0]), [0x51, 0x52]);
    assert.equal(sockets.length, 2);

    const second = sockets[1];
    assert.ok(second);
    await openNext(second);
    assert.deepEqual(second.types(), [
      'session.update',
      'input_audio_buffer.append',
      'input_audio_buffer.commit',
    ]);
    assert.deepEqual(second.audioPayloads().map((pcm) => pcm[0]), [0x52]);

    second.message({
      type: 'conversation.item.input_audio_transcription.completed',
      transcript: '段二。',
    });
    assert.deepEqual(second.types(), [
      'session.update',
      'input_audio_buffer.append',
      'input_audio_buffer.commit',
      'input_audio_buffer.append',
      'input_audio_buffer.commit',
    ]);
    assert.deepEqual(second.audioPayloads().map((pcm) => pcm[0]), [0x52, 0x53]);
  } finally {
    asr.close();
  }
});

test('S7.4 flushBacklog 的 commit 写失败时回灌两段并主动重连', async () => {
  const sockets: FakeSocket[] = [];
  const sentences: Array<{ text: string; index: number; commitSeq?: number }> = [];
  const asr = new QwenRealtimeAsr({
    apiKey: 'test-key',
    onSentence: (text, index, commitSeq) => { sentences.push({ text, index, commitSeq }); },
    socketFactory: () => {
      const socket = new FakeSocket();
      if (sockets.length === 0) {
        const send = socket.send.bind(socket);
        let commitWrites = 0;
        socket.send = (data: string): void => {
          const message = JSON.parse(data) as SentMessage;
          if (message.type === 'input_audio_buffer.commit') {
            commitWrites += 1;
            if (commitWrites === 1) throw new Error('first commit write failed');
          }
          send(data);
        };
      }
      sockets.push(socket);
      return asSocket(socket);
    },
  });
  try {
    const connecting = asr.connect();
    const first = sockets[0];
    assert.ok(first);
    first.open();
    await connecting;
    asr.feed(frame(0x61), true);
    asr.commit();
    asr.feed(frame(0x62), true);
    asr.commit();

    first.message({ type: 'session.updated' });
    assert.equal(first.readyState, 3);
    assert.equal(sockets.length, 2);

    const second = sockets[1];
    assert.ok(second);
    await openNext(second);
    assert.deepEqual(second.types(), [
      'session.update',
      'input_audio_buffer.append',
      'input_audio_buffer.commit',
    ]);
    assert.deepEqual(second.audioPayloads().map((pcm) => pcm[0]), [0x61]);

    second.message({
      type: 'conversation.item.input_audio_transcription.completed',
      transcript: '段一。',
    });
    assert.deepEqual(second.types(), [
      'session.update',
      'input_audio_buffer.append',
      'input_audio_buffer.commit',
      'input_audio_buffer.append',
      'input_audio_buffer.commit',
    ]);
    assert.deepEqual(second.audioPayloads().map((pcm) => pcm[0]), [0x61, 0x62]);

    second.message({
      type: 'conversation.item.input_audio_transcription.completed',
      transcript: '段二。',
    });
    assert.deepEqual(sentences.map((sentence) => [sentence.text, sentence.commitSeq]), [
      ['段一。', 1],
      ['段二。', 2],
    ]);
  } finally {
    asr.close();
  }
});

test('S7.4 backlog 淘汰旧段时裁掉孤立 commit 边界', async () => {
  const sockets: FakeSocket[] = [];
  const asr = new QwenRealtimeAsr({
    apiKey: 'test-key',
    decodeTimeoutMs: 20,
    maxBacklogBytes: 640,
    onSentence: () => {},
    socketFactory: () => {
      const socket = new FakeSocket();
      sockets.push(socket);
      return asSocket(socket);
    },
  });
  try {
    const connecting = asr.connect();
    const first = sockets[0];
    assert.ok(first);
    first.open();
    await connecting;
    first.message({ type: 'session.updated' });
    asr.feed(frame(0xd3), true);
    asr.commit();
    asr.feed(frame(0xd4), true);
    asr.commit();
    asr.feed(frame(0xd5), true);
    asr.commit();

    await wait(50);
    const second = sockets[1];
    assert.ok(second);
    await openNext(second);
    assert.deepEqual(second.types(), [
      'session.update',
      'input_audio_buffer.append',
      'input_audio_buffer.commit',
    ]);
    assert.equal(second.audioPayloads()[0]?.[0], 0xd5);
  } finally {
    asr.close();
  }
});

test('S8.2 item_id 失配的增量、失败和定稿不影响当前解码', async () => {
  const h = await readyAsr();
  try {
    h.asr.feed(frame(0xe1), true);
    h.asr.commit();
    h.socket.message({ type: 'input_audio_buffer.committed', item_id: 'item-1' });
    h.socket.message({
      type: 'conversation.item.input_audio_transcription.delta',
      item_id: 'item-old',
      delta: '迟到',
    });
    h.socket.message({
      type: 'conversation.item.input_audio_transcription.text',
      item_id: 'item-old',
      stash: '迟到',
    });
    h.socket.message({
      type: 'conversation.item.input_audio_transcription.failed',
      item_id: 'item-old',
      error: { message: 'old failure' },
    });
    h.socket.message({
      type: 'conversation.item.input_audio_transcription.completed',
      item_id: 'item-old',
      transcript: '迟到定稿。',
    });

    assert.equal(h.asr.decoding(), true);
    assert.equal(h.asr.commitSeq(), 1);
    assert.deepEqual(h.partials, []);
    assert.equal(h.sentences.length, 0);
    assert.equal(h.errors.length, 0);

    h.socket.message({
      type: 'conversation.item.input_audio_transcription.completed',
      item_id: 'item-1',
      transcript: '当前定稿。',
    });
    assert.deepEqual(h.sentences.map((sentence) => sentence.text), ['当前定稿。']);
  } finally {
    h.asr.close();
  }
});

test('S8.2 failed 的旧 item_id 在新段尚无 item_id 时仍被视为失效', async () => {
  const h = await readyAsr();
  try {
    h.asr.feed(frame(0xe2), true);
    h.asr.commit();
    h.socket.message({ type: 'input_audio_buffer.committed', item_id: 'item-fail' });
    h.socket.message({
      type: 'conversation.item.input_audio_transcription.failed',
      item_id: 'item-fail',
      error: { message: 'transcription failed' },
    });

    h.asr.feed(frame(0xe3), true);
    h.asr.commit();
    assert.equal(h.asr.commitSeq(), 2);
    h.socket.message({
      type: 'conversation.item.input_audio_transcription.completed',
      item_id: 'item-fail',
      transcript: '失败旧段迟到。',
    });
    assert.equal(h.asr.decoding(), true);
    assert.equal(h.sentences.length, 0);

    h.socket.message({
      type: 'conversation.item.input_audio_transcription.completed',
      item_id: 'item-2',
      transcript: '第二段正常定稿。',
    });
    assert.deepEqual(h.sentences.map((sentence) => [sentence.text, sentence.commitSeq]), [
      ['第二段正常定稿。', 2],
    ]);
  } finally {
    h.asr.close();
  }
});

test('S8.2 迟到 committed 不复活失效 item_id，也不覆盖当前解码标识', async () => {
  const h = await readyAsr();
  try {
    h.asr.feed(frame(0xe4), true);
    h.asr.commit();
    h.socket.message({ type: 'input_audio_buffer.committed', item_id: 'item-stale' });
    h.socket.message({
      type: 'conversation.item.input_audio_transcription.failed',
      item_id: 'item-stale',
      error: { message: 'stale item failed' },
    });

    h.asr.feed(frame(0xe5), true);
    h.asr.commit();
    assert.equal(h.asr.commitSeq(), 2);
    h.socket.message({ type: 'input_audio_buffer.committed', item_id: 'item-stale' });
    h.socket.message({
      type: 'conversation.item.input_audio_transcription.completed',
      item_id: 'item-stale',
      transcript: '旧段复活。',
    });
    assert.equal(h.asr.decoding(), true);
    assert.equal(h.sentences.length, 0);

    h.socket.message({ type: 'input_audio_buffer.committed', item_id: 'item-2' });
    h.socket.message({ type: 'input_audio_buffer.committed', item_id: 'item-other' });
    h.socket.message({
      type: 'conversation.item.input_audio_transcription.completed',
      item_id: 'item-2',
      transcript: '第二段正常定稿。',
    });
    assert.deepEqual(h.sentences.map((sentence) => [sentence.text, sentence.commitSeq]), [
      ['第二段正常定稿。', 2],
    ]);
  } finally {
    h.asr.close();
  }
});

test('S8.3a 有暂存音频时 error 关旧链、回调并在新链补发下一段', async () => {
  let asr!: QwenRealtimeAsr;
  const sockets: FakeSocket[] = [];
  const errors: string[] = [];
  const sentences: string[] = [];
  asr = new QwenRealtimeAsr({
    apiKey: 'test-key',
    onSentence: (text) => { sentences.push(text); },
    onError: (error) => { errors.push(error.message); },
    socketFactory: () => {
      const socket = new FakeSocket();
      sockets.push(socket);
      return asSocket(socket);
    },
  });
  try {
    const connecting = asr.connect();
    const first = sockets[0];
    assert.ok(first);
    first.open();
    await connecting;
    first.message({ type: 'session.updated' });
    asr.feed(frame(0xf1), true);
    asr.commit();
    asr.feed(frame(0xf2), true);
    asr.commit();
    first.message({ type: 'error', error: { message: 'transient' } });

    assert.equal(first.readyState, 3);
    assert.ok(sockets[1]);
    assert.deepEqual(errors, ['服务端错误: transient']);
    first.message({
      type: 'conversation.item.input_audio_transcription.completed',
      transcript: '旧链迟到。',
    });
    assert.deepEqual(sentences, []);

    const second = sockets[1];
    await openNext(second);
    assert.deepEqual(second.types(), [
      'session.update',
      'input_audio_buffer.append',
      'input_audio_buffer.commit',
    ]);
    assert.equal(asr.commitSeq(), 2);
    assert.equal(second.audioPayloads()[0]?.[0], 0xf2);
  } finally {
    asr.close();
  }
});

test('S8.3b 无暂存音频时 error 保持同 socket 并消耗 discardLeft', async () => {
  const h = await readyAsr();
  try {
    h.asr.feed(frame(0x11), true);
    h.asr.commit();
    h.asr.discard();
    h.socket.message({ type: 'error', error: { message: 'transient' } });
    assert.equal(h.sockets.length, 1);
    assert.equal(h.socket.readyState, 1);
    assert.equal(h.asr.decoding(), false);

    h.asr.feed(frame(0x12), true);
    h.asr.commit();
    assert.equal(h.sockets.length, 1);
    assert.equal(h.socket.types().filter((type) => type === 'input_audio_buffer.commit').length, 2);
    h.socket.message({
      type: 'conversation.item.input_audio_transcription.completed',
      transcript: '下一句正常交付。',
    });
    assert.deepEqual(h.sentences.map((sentence) => [sentence.text, sentence.commitSeq]), [
      ['下一句正常交付。', 2],
    ]);
  } finally {
    h.asr.close();
  }
});

test('S8.3c onError 内 close 不产生僵尸重连', async () => {
  let asr!: QwenRealtimeAsr;
  const sockets: FakeSocket[] = [];
  asr = new QwenRealtimeAsr({
    apiKey: 'test-key',
    onSentence: () => {},
    onError: () => { asr.close(); },
    socketFactory: () => {
      const socket = new FakeSocket();
      sockets.push(socket);
      return asSocket(socket);
    },
  });
  const connecting = asr.connect();
  const first = sockets[0];
  assert.ok(first);
  first.open();
  await connecting;
  first.message({ type: 'session.updated' });
  asr.feed(frame(0x21), true);
  asr.commit();
  asr.feed(frame(0x22), true);
  asr.commit();
  first.message({ type: 'error', error: { message: 'fatal for this link' } });
  await new Promise<void>((resolve) => { setImmediate(resolve); });
  assert.equal(first.readyState, 3);
  assert.equal(sockets.length, 1);
});
