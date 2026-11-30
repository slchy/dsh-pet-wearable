/**
 * ASR commit 同号记账与整句精转的 `voiced` 边界裁剪。
 *
 * 两条链路共用同一条判据：**归属**必须与产出它的那一小段音频一致。
 * - `detectCommitDivergence` / `commitRecord` 只在同一个 `commitSeq` 内配对
 *   预提交 partial 与定稿，不允许拿全局最新 partial 跨号拼；
 * - `AudioSnapshotBuffer.trimByVoiced` 只信能量门的帧级 `voiced` 标记，不再按
 *   房间底噪幅度猜首尾，同时默认路径（TurnJudge）的预卷行为不变。
 *
 * 这些行为不依赖网络、墙钟或模型：假 socket / 虚拟 `now` / 合成 PCM 足够钉住。
 */
import assert from 'node:assert/strict';
import { test } from 'node:test';

import { AudioSnapshotBuffer } from '../src/assembler/audio-snapshot.ts';
import { asCommitSeq } from '../src/causal.ts';
import { XIAOMI_GLASSES_CAPABILITIES } from '../src/devices/index.ts';
import { EVENTS } from '../src/events.ts';
import { QwenRealtimeAsr, type RealtimeSocket } from '../src/qwen-realtime-asr.ts';
import { SessionCore } from '../src/session-core.ts';
import type { AsrCommitCandidate } from '../src/voice/asr-commit-history.ts';
import { detectCommitDivergence } from '../src/voice/asr-commit-history.ts';
import { AsrFront, type AsrFrontPorts } from '../src/voice/asr-front.ts';

// ---------------------------------------------------------------- 分歧判据

test('真分歧：同音替换且编辑比达到门限', () => {
  const verdict = detectCommitDivergence('我说的是黎曼猜想。', '我说的是弥漫拆迁。');
  assert.equal(verdict.diverged, true);
  assert.ok(verdict.editRatio >= 0.25, `编辑比应 >= 0.25，实际 ${verdict.editRatio}`);
});

test('守护对照：相等文本、正常续写、极短开头都不算分歧', () => {
  // 标点与空白不参与比较：同一句话的两种排版不是分歧。
  assert.equal(
    detectCommitDivergence('今天天气不错。', ' 今天 天气不错！').diverged,
    false,
  );
  // 流式续写：定稿只是把 partial 说完，后半句是新增内容而不是替换。
  assert.equal(
    detectCommitDivergence('你去查一下', '你去查一下天气').diverged,
    false,
  );
  // 极短开头噪声：任一侧实义字不足 3 个时，没有足够上下文判「说岔了」。
  assert.equal(detectCommitDivergence('让', '你好').diverged, false);
});

// ---------------------------------------------------------------- QwenRealtimeAsr

class FakeSocket {
  readyState = 0;
  readonly sent: Array<{ type: string }> = [];
  private readonly handlers = new Map<string, Array<(...args: unknown[]) => void>>();

  send(data: string): void {
    this.sent.push(JSON.parse(data) as { type: string });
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

  message(obj: unknown): void {
    this.emit('message', JSON.stringify(obj));
  }
}

const asSocket = (socket: FakeSocket): RealtimeSocket => socket as unknown as RealtimeSocket;

test('QwenRealtimeAsr：commit 前后的同号 partial 与定稿各归其位', async () => {
  const socket = new FakeSocket();
  let now = 1_000;
  const asr = new QwenRealtimeAsr({
    apiKey: 'k',
    now: () => now,
    onSentence: () => {},
    socketFactory: () => asSocket(socket),
  });

  try {
    const connecting = asr.connect();
    socket.open();
    await connecting;
    socket.message({ type: 'session.updated', session: {} });

    // commit 前：这一版 partial 是该号冻结时唯一可信的「预提交」文本。
    socket.message({
      type: 'conversation.item.input_audio_transcription.text',
      text: '',
      stash: '我说的是黎曼猜想。',
    });

    asr.feed(Buffer.alloc(640), true);
    now = 1_100;
    asr.commit();
    assert.equal(asr.commitSeq(), 1, 'commit 真发出去才占号');

    // commit 后解码中：服务端重解码，把同一段覆写成另一版文本。
    now = 1_400;
    socket.message({
      type: 'conversation.item.input_audio_transcription.text',
      text: '',
      stash: '我说的是弥漫拆迁。',
    });
    now = 1_700;
    socket.message({
      type: 'conversation.item.input_audio_transcription.completed',
      transcript: '我说的是弥漫拆迁。',
    });

    const record = asr.commitRecord(asCommitSeq(1));
    assert.ok(record, '1 号 commit 必须留下记录');
    assert.deepEqual(
      record.partials.map((sample) => ({ text: sample.text, postCommit: sample.postCommit })),
      [
        { text: '我说的是黎曼猜想。', postCommit: false },
        { text: '我说的是弥漫拆迁。', postCommit: true },
      ],
      'commit 前后的 partial 都要留档，并标明是不是 postCommit',
    );
    assert.equal(
      record.preCommitPartial,
      '我说的是黎曼猜想。',
      'post-commit partial 绝不覆写该号冻结的预提交文本',
    );
    assert.equal(
      record.stableAtMs,
      1_000,
      '稳定时刻是 commit 前最后一版 partial 的到达时刻',
    );
    assert.equal(record.finalSentence, '我说的是弥漫拆迁。');
    assert.equal(record.diverged, true);
    assert.ok(record.editRatio >= 0.25, `编辑比应 >= 0.25，实际 ${record.editRatio}`);
  } finally {
    asr.close();
  }
});

// ---------------------------------------------------------------- AsrFront

function makeFront(over: Partial<AsrFrontPorts> = {}): AsrFront {
  return new AsrFront({
    now: () => 20_000,
    lastVoicedAtMs: () => 1.7e12,
    isSpeaking: () => false,
    generation: () => 1,
    dispatch: () => [],
    notePartial: () => {},
    userPartial: () => {},
    emitAsr: () => {},
    archive: () => {},
    decodeSettled: () => {},
    ...over,
  });
}

test('AsrFront：asr.partial 归档带 commit_seq', () => {
  const archived: Array<{ name: string; fields?: Record<string, unknown> }> = [];
  const asr = makeFront({
    archive: (name, fields) => {
      archived.push({ name, ...(fields === undefined ? {} : { fields }) });
    },
  });
  asr.onPartial('我说的是黎曼猜想。', asCommitSeq(7));

  const partial = archived.find((entry) => entry.name === EVENTS.asrPartial);
  assert.ok(partial, '必须归档 asr.partial');
  assert.deepEqual(partial.fields, { text: '我说的是黎曼猜想。', commit_seq: 7 });
});

test('AsrFront：noteCommit 冻结预提交文本，同号 post-commit partial 不覆写', () => {
  let now = 1_000;
  const asr = makeFront({ now: () => now });

  asr.onPartial('我说的是黎曼猜想。', asCommitSeq(1));
  now = 1_100;
  asr.noteCommit(asCommitSeq(1));
  now = 1_400;
  asr.onPartial('我说的是弥漫拆迁。', asCommitSeq(1));

  const frozen = asr.commitRecord(asCommitSeq(1));
  assert.ok(frozen);
  assert.deepEqual(
    frozen.partials.map((sample) => ({ text: sample.text, postCommit: sample.postCommit })),
    [
      { text: '我说的是黎曼猜想。', postCommit: false },
      { text: '我说的是弥漫拆迁。', postCommit: true },
    ],
  );
  assert.equal(frozen.preCommitPartial, '我说的是黎曼猜想。');
  assert.equal(frozen.stableAtMs, 1_000);
  assert.equal(frozen.finalSentence, null);

  now = 1_700;
  asr.onSentence('我说的是弥漫拆迁。', 0, asCommitSeq(1));
  const record = asr.commitRecord(asCommitSeq(1));
  assert.ok(record);
  assert.equal(record.finalSentence, '我说的是弥漫拆迁。');
  assert.equal(record.diverged, true);
  assert.ok(record.editRatio >= 0.25);
});

test('AsrFront：同号分歧候选由 takePendingCandidates 取走并清空', () => {
  let now = 1_000;
  const asr = makeFront({ now: () => now });
  asr.onPartial('我说的是黎曼猜想。', asCommitSeq(1));
  now = 1_100;
  asr.noteCommit(asCommitSeq(1));
  now = 1_400;
  asr.onPartial('我说的是弥漫拆迁。', asCommitSeq(1));
  now = 1_700;
  asr.onSentence('我说的是弥漫拆迁。', 0, asCommitSeq(1));

  const candidates = asr.takePendingCandidates();
  assert.equal(candidates.length, 1);
  const candidate = candidates[0];
  assert.ok(candidate);
  assert.equal(candidate.commitSeq, 1);
  assert.equal(candidate.preCommitPartial, '我说的是黎曼猜想。');
  assert.equal(candidate.stableAtMs, 1_000);
  assert.equal(candidate.finalSentence, '我说的是弥漫拆迁。');
  assert.ok(candidate.editRatio >= 0.25);
  assert.deepEqual(asr.takePendingCandidates(), [], '候选只能被取走一次');
});

test('AsrFront：跨 commitSeq 不配对，2 号定稿不拿 1 号 partial 当候选', () => {
  let now = 1_000;
  const asr = makeFront({ now: () => now });

  // 1 号只收到预提交 partial，始终没有定稿。
  asr.onPartial('我说的是黎曼猜想。', asCommitSeq(1));
  now = 1_100;
  asr.noteCommit(asCommitSeq(1));

  // 2 号没有 partial，直接定稿。
  now = 1_600;
  asr.onSentence('今天天气不错。', 0, asCommitSeq(2));

  const second = asr.commitRecord(asCommitSeq(2));
  assert.ok(second);
  assert.equal(second.preCommitPartial, null, '2 号不能借用 1 号的 latestPartial');
  assert.equal(second.stableAtMs, null);
  assert.equal(second.finalSentence, '今天天气不错。');
  assert.equal(second.diverged, false);
  assert.deepEqual(asr.takePendingCandidates(), [], '跨号不得产生分歧候选');

  const first = asr.commitRecord(asCommitSeq(1));
  assert.ok(first);
  assert.equal(first.preCommitPartial, '我说的是黎曼猜想。');
  assert.equal(first.finalSentence, null);
});

// ---------------------------------------------------------------- SessionCore 透传

const CANDIDATE: AsrCommitCandidate = {
  commitSeq: asCommitSeq(1),
  preCommitPartial: '我说的是黎曼猜想。',
  stableAtMs: 1_000,
  finalSentence: '我说的是弥漫拆迁。',
  editRatio: 0.5,
};

function makeCore(): SessionCore {
  return new SessionCore({
    capabilities: XIAOMI_GLASSES_CAPABILITIES,
    imageQuestion: '这张图里有什么？',
    log: () => {},
  });
}

test('SessionCore：utterance 的 asrCandidates 原样进 turn effect', () => {
  const effects = makeCore().dispatch({
    type: 'utterance',
    text: '今天天气怎么样',
    asrCandidates: [CANDIDATE],
  });
  assert.equal(effects.length, 1);
  const turn = effects[0];
  assert.ok(turn && turn.type === 'turn');
  assert.deepEqual(turn.asrCandidates, [CANDIDATE]);
});

test('SessionCore：等快门期间 asrCandidates 存在待处理句上，shotResult 后进 turn', () => {
  const core = makeCore();
  const capture = core.dispatch({
    type: 'utterance',
    text: '看看上面写的什么字',
    asrCandidates: [CANDIDATE],
  });
  assert.deepEqual(capture.map((effect) => effect.type), ['capture']);

  const effects = core.dispatch({
    type: 'shotResult',
    ok: true,
    jpeg: Buffer.from([1, 2, 3]),
  });
  const turn = effects[0];
  assert.ok(turn && turn.type === 'turn');
  assert.deepEqual(turn.asrCandidates, [CANDIDATE]);
});

// ---------------------------------------------------------------- AudioSnapshotBuffer

const BYTES_PER_MS = 32;
const FRAME_MS = 20;
/** 16 kHz PCM16 单声道的一帧 */
function pcm16(ms: number, sample: number): Buffer {
  const bytes = ms * BYTES_PER_MS;
  const pcm = Buffer.alloc(bytes);
  for (let offset = 0; offset < bytes; offset += 2) pcm.writeInt16LE(sample, offset);
  return pcm;
}

function frames(
  ms: number,
  sample: number,
  voiced: boolean,
): Array<{ pcm: Buffer; voiced: boolean }> {
  const list: Array<{ pcm: Buffer; voiced: boolean }> = [];
  for (let elapsed = 0; elapsed < ms; elapsed += FRAME_MS) {
    list.push({ pcm: pcm16(FRAME_MS, sample), voiced });
  }
  return list;
}

function pushFrames(
  buffer: AudioSnapshotBuffer,
  ms: number,
  sample: number,
  voiced: boolean,
): void {
  for (const frame of frames(ms, sample, voiced)) {
    buffer.pushFrame(frame.pcm, frame.voiced);
  }
}

/** 幅值约 -42 dBFS：高于 `-34 - 20 = -54 dBFS` 的固定裁尾门限。 */
const ROOM_NOISE = 260;
/** 幅值约 -18 dBFS 的真人声。 */
const VOICE = 4_125;

test('trimByVoiced：底噪高于固定门限时仍按首尾 voiced 边界裁剪', () => {
  const buffer = new AudioSnapshotBuffer({
    recentMaxBytes: 16_000 * 2 * 10,
    sampleRate: 16_000,
    silenceDb: -34,
    trimByVoiced: true,
    leadingPrerollMs: 160,
    trailingTrimMs: 200,
  });
  pushFrames(buffer, 400, ROOM_NOISE, false);
  pushFrames(buffer, 600, VOICE, true);
  pushFrames(buffer, 800, ROOM_NOISE, false);

  const ms = buffer.snapshot().length / BYTES_PER_MS;
  assert.ok(
    Math.abs(ms - 960) <= 20,
    `应裁成 160 ms 前导 + 600 ms 人声 + 200 ms 尾余量，实际 ${ms} ms`,
  );
});

test('trimByVoiced：句中换气停顿时只裁首前与尾后', () => {
  const buffer = new AudioSnapshotBuffer({
    recentMaxBytes: 16_000 * 2 * 10,
    sampleRate: 16_000,
    silenceDb: -34,
    trimByVoiced: true,
    leadingPrerollMs: 160,
    trailingTrimMs: 200,
  });
  pushFrames(buffer, 300, ROOM_NOISE, false);
  pushFrames(buffer, 400, 1_000, true);
  pushFrames(buffer, 200, ROOM_NOISE, false);
  pushFrames(buffer, 400, 2_000, true);
  pushFrames(buffer, 700, ROOM_NOISE, false);

  const snapshot = buffer.snapshot();
  const ms = snapshot.length / BYTES_PER_MS;
  assert.ok(
    Math.abs(ms - 1_360) <= 20,
    `两段人声与 200 ms 句中停顿都要保留（期望约 1360 ms），实际 ${ms} ms`,
  );
  assert.ok(snapshot.includes(pcm16(FRAME_MS, 1_000)), '前段人声不能被裁掉');
  assert.ok(snapshot.includes(pcm16(FRAME_MS, 2_000)), '后段人声不能被裁掉');
});

test('trimByVoiced：整段无有声帧时安全回退到现存缓冲', () => {
  const buffer = new AudioSnapshotBuffer({
    recentMaxBytes: 16_000 * 2 * 2,
    sampleRate: 16_000,
    silenceDb: -34,
    trimByVoiced: true,
    leadingPrerollMs: 160,
    trailingTrimMs: 200,
  });
  pushFrames(buffer, 1_000, 0, false);

  const snapshot = buffer.snapshot();
  assert.equal(snapshot.length, buffer.byteLength, '无有声帧时返回现存缓冲，不重裁');
  assert.ok(snapshot.length > 0, '不能返回空串');
});

test('trimByVoiced：有声帧被窗口淘汰后同样安全回退', () => {
  const buffer = new AudioSnapshotBuffer({
    recentMaxBytes: 640 * 5,
    sampleRate: 16_000,
    silenceDb: -34,
    trimByVoiced: true,
    leadingPrerollMs: 160,
    trailingTrimMs: 200,
  });
  pushFrames(buffer, 100, VOICE, true);
  pushFrames(buffer, 400, ROOM_NOISE, false);

  const snapshot = buffer.snapshot();
  assert.equal(snapshot.length, buffer.byteLength, '淘汰到只剩无声帧时按现存缓冲原样返回');
  assert.ok(buffer.byteLength > 0);
});

test('resetFrames：预卷帧的 voiced 标记同样参与首尾裁剪', () => {
  const buffer = new AudioSnapshotBuffer({
    recentMaxBytes: 16_000 * 2 * 10,
    sampleRate: 16_000,
    silenceDb: -34,
    trimByVoiced: true,
    leadingPrerollMs: 160,
    trailingTrimMs: 200,
  });
  buffer.resetFrames([
    ...frames(400, ROOM_NOISE, false),
    ...frames(600, VOICE, true),
    ...frames(800, ROOM_NOISE, false),
  ]);

  const ms = buffer.snapshot().length / BYTES_PER_MS;
  assert.ok(
    Math.abs(ms - 960) <= 20,
    `resetFrames 后的窗口也要按 voiced 边界裁剪，实际 ${ms} ms`,
  );
});

test('默认路径：trimByVoiced 未开启时 voiced 标记不参与，完整预卷保留', () => {
  const buffer = new AudioSnapshotBuffer({
    recentMaxBytes: 16_000 * 2 * 10,
    sampleRate: 16_000,
    silenceDb: -34,
    trailingTrimMs: 200,
    // 只有 trimByVoiced 为真时这个值才生效：默认路径必须保留完整预卷。
    leadingPrerollMs: 160,
  });
  pushFrames(buffer, 800, 0, false);
  pushFrames(buffer, 400, VOICE, true);
  pushFrames(buffer, 800, 0, false);

  const ms = buffer.snapshot().length / BYTES_PER_MS;
  assert.ok(
    ms >= 1_380 && ms <= 1_420,
    `默认路径应保留 800 ms 预卷 + 400 ms 人声 + 200 ms 尾余量，实际 ${ms} ms`,
  );
});
