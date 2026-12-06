import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { test, type TestContext } from 'node:test';

import {
  ANNOUNCE_QUIET_MS,
  AnnounceScheduler,
  type AnnounceItem,
} from '../src/app/announce-scheduler.ts';
import type { LiveAudioLane } from '../src/engines/live-voice-engine.ts';
import { TTS_CHARS_PER_SEC } from '../src/interrupted-tail.ts';
import { VirtualClock } from '../src/pet/sim/clock.ts';
import { LiveOrchestrator } from '../src/pipelines/live-orchestrator.ts';
import {
  CONSERVATIVE_CHARS_PER_SEC,
  SENTENCE_COVERAGE_THRESHOLD,
  clipTranscriptByPlayback,
  computeSpeechResidue,
  normalizeForCoverage,
  splitSpeechSentences,
} from '../src/speech-residue.ts';

const FIRST = '北京海拔105米。';
const SECOND = '仓库盘点完成。';
const THIRD = '备份文件已安全转存到归档目录。';
const TAIL = SECOND + THIRD;
const REPORT = FIRST + TAIL;
const FIRST_TRANSCRIPT = '北京海拔一百零五米。';
const REPORT_TRANSCRIPT = FIRST_TRANSCRIPT + TAIL;

test('T1 按句末标点及 LF / CRLF 切句并保留自身标点', () => {
  assert.deepEqual(
    splitSpeechSentences(' 甲。 乙！ 丙？ 丁； \n 戊行 \r\n 己行  '),
    ['甲。', '乙！', '丙？', '丁；', '戊行', '己行'],
  );
  assert.deepEqual(splitSpeechSentences(' \t 还在处理中，稍后再看 \r\n'), ['还在处理中，稍后再看']);
});

test('T1 丢弃空串和纯标点片段，保留数字与字母句', () => {
  assert.deepEqual(splitSpeechSentences('\n！？；\r\n，……。\n Ａ。 \n ７\n'), ['Ａ。', '７']);
  for (const text of ['', ' \t\r\n ', '！？；\r\n，……。']) {
    assert.deepEqual(splitSpeechSentences(text), [], JSON.stringify(text));
  }
});

test('T2 转换全角字母和数字，并剥离标点与空白', () => {
  assert.equal(normalizeForCoverage(' \tＡｚ０９，Ｂb！\r\n A-Z_４。'), 'az09bbaz4');
  assert.equal(normalizeForCoverage('!?\r\n，。'), '');
});

for (const [spoken, normalized] of [
  ['零一二三四五六七八九', '0123456789'],
  ['二零二六', '2026'],
  ['二〇二六', '2026'],
  ['两', '2'],
  ['十', '10'],
  ['十五', '15'],
  ['二十五', '25'],
  ['一百零五', '105'],
  ['两千三百', '2300'],
  ['一万零三', '10003'],
] as const) {
  test(`T2 中文数字「${spoken}」归一为 ${normalized}`, () => {
    assert.equal(normalizeForCoverage(spoken), normalized);
  });
}

test('T2 中英文数字及标点变体归一到同一个结果', () => {
  const expected = 'aqi25温度2度';
  assert.equal(normalizeForCoverage('ＡＱＩ：二十五，温度：两度！'), expected);
  assert.equal(normalizeForCoverage('aqi = 25; 温度 2 度.'), expected);
});

test('T3 裁剪拒绝空白转写与非正数或非有限实播时长', () => {
  for (const spokenMs of [0, -1, NaN, Infinity, -Infinity]) {
    assert.equal(clipTranscriptByPlayback({ transcript: FIRST, spokenMs }), '', String(spokenMs));
  }
  for (const transcript of ['', ' \t\r\n ']) {
    assert.equal(clipTranscriptByPlayback({ transcript, spokenMs: 1_000 }), '', JSON.stringify(transcript));
  }
});

test('T3 转写领先时分别受保守语速与实播比例约束', () => {
  assert.equal(TTS_CHARS_PER_SEC, 4.8);
  assert.equal(CONSERVATIVE_CHARS_PER_SEC, 4.5);
  const transcript = '甲乙丙丁戊己庚辛壬癸'.repeat(6);
  assert.equal(clipTranscriptByPlayback({ transcript, spokenMs: 1_000, totalMs: 10_000 }), '甲乙丙丁');
  assert.equal(clipTranscriptByPlayback({ transcript, spokenMs: 1_000, totalMs: 30_000 }), '甲乙');
});

test('T3 总时长低报或缺省时以估算时长限制实播比例', () => {
  const transcript = '甲乙丙丁戊己庚辛'.repeat(6);
  assert.equal(
    clipTranscriptByPlayback({ transcript, spokenMs: 5_000, totalMs: 2_000 }),
    '甲乙丙丁戊己庚辛'.repeat(2) + '甲乙丙丁戊己',
  );
  // 提高保守语速上限，让估算时长单独决定保留的字数。
  const input = { transcript, conservativeCharsPerSec: 12 };
  assert.equal(
    clipTranscriptByPlayback({ ...input, spokenMs: 5_000, totalMs: 2_000 }),
    '甲乙丙丁戊己庚辛'.repeat(3),
  );
  for (const totalMs of [undefined, 0, -1, NaN, Infinity]) {
    assert.equal(
      clipTranscriptByPlayback({ ...input, spokenMs: 2_500, totalMs }),
      '甲乙丙丁戊己庚辛甲乙丙丁',
      String(totalMs),
    );
  }
  assert.equal(clipTranscriptByPlayback({ ...input, spokenMs: 2_500, charsPerSec: 3 }), '甲乙丙丁戊己庚');
});

test('T3 按码点裁剪并在实播超过总时长时保留完整转写', () => {
  const transcript = '甲𠮷乙丙丁戊己庚辛壬';
  assert.equal(clipTranscriptByPlayback({ transcript, spokenMs: 1_000 }), '甲𠮷乙丙');
  assert.equal(clipTranscriptByPlayback({ transcript, spokenMs: 1_400, totalMs: 3_000 }), '甲𠮷乙丙');
  assert.equal(clipTranscriptByPlayback({ transcript, spokenMs: 4_000 }), transcript);
});

test('T4 没有实播证据时逐字保留原报告', () => {
  const fullText = ` ${FIRST}\r\n${SECOND}\n${THIRD} `;
  const played = { fullText, spokenBytes: 384_000, spokenMs: 8_000, transcript: REPORT_TRANSCRIPT };
  for (const [reason, override] of [
    ['零字节', { spokenBytes: 0 }],
    ['负字节', { spokenBytes: -1 }],
    ['零实播时长', { spokenMs: 0 }],
    ['负实播时长', { spokenMs: -1 }],
    ['空转写', { transcript: '' }],
    ['空白转写', { transcript: ' \r\n' }],
  ] as const) {
    assert.deepEqual(computeSpeechResidue({ ...played, ...override }), {
      remainingText: fullText,
      coveredSentenceCount: 0,
      totalSentenceCount: 3,
      effectiveHeardTranscript: '',
    }, reason);
  }
});

test('T4 三句转写全部到达但仅实播 800 ms 时整份报告重播', () => {
  assert.deepEqual(computeSpeechResidue({
    fullText: REPORT,
    transcript: REPORT_TRANSCRIPT,
    spokenBytes: 336_000,
    spokenMs: 800,
    totalMs: 7_000,
  }), {
    remainingText: REPORT,
    coveredSentenceCount: 0,
    totalSentenceCount: 3,
    effectiveHeardTranscript: '北京海',
  });
});

test('T4 中文数字转写覆盖阿拉伯数字首句后只保留后两句', () => {
  assert.deepEqual(computeSpeechResidue({
    fullText: REPORT,
    transcript: REPORT_TRANSCRIPT,
    spokenBytes: 336_000,
    spokenMs: 2_300,
    totalMs: 7_000,
  }), {
    remainingText: TAIL,
    coveredSentenceCount: 1,
    totalSentenceCount: 3,
    effectiveHeardTranscript: FIRST_TRANSCRIPT,
  });
});

test('T4 相似的第二句不能复用已被第一句消费的转写', () => {
  const first = '第一点，北京明天晴天二十度。';
  const second = '第二点，上海明天晴天二十度。';
  assert.deepEqual(computeSpeechResidue({
    fullText: first + second,
    transcript: first,
    spokenBytes: 153_600,
    spokenMs: 3_200,
  }), {
    remainingText: second,
    coveredSentenceCount: 1,
    totalSentenceCount: 2,
    effectiveHeardTranscript: first,
  });
});

test('T4 转写只命中第二句时不能跳过首个未覆盖句', () => {
  assert.deepEqual(computeSpeechResidue({
    fullText: REPORT,
    transcript: SECOND,
    spokenBytes: 96_000,
    spokenMs: 2_000,
  }), {
    remainingText: REPORT,
    coveredSentenceCount: 0,
    totalSentenceCount: 3,
    effectiveHeardTranscript: SECOND,
  });

  const first = '第一点，北京明天晴天二十度。';
  const second = '第二点，上海明天晴天二十度。';
  assert.deepEqual(computeSpeechResidue({
    fullText: first + second,
    transcript: second,
    spokenBytes: 153_600,
    spokenMs: 3_200,
  }), {
    remainingText: first + second,
    coveredSentenceCount: 0,
    totalSentenceCount: 2,
    effectiveHeardTranscript: second,
  });

  assert.deepEqual(computeSpeechResidue({
    fullText: '。。。',
    transcript: '',
    spokenBytes: 0,
    spokenMs: 0,
  }), {
    remainingText: '。。。',
    coveredSentenceCount: 0,
    totalSentenceCount: 0,
    effectiveHeardTranscript: '',
  });
});

test('T4 半数 2-gram 命中即覆盖，低于半数时保留整句', () => {
  assert.equal(SENTENCE_COVERAGE_THRESHOLD, 0.5);
  const fullText = '甲乙丙丁戊。己庚辛。';
  const playback = { fullText, spokenBytes: 48_000, spokenMs: 1_000 };
  assert.deepEqual(computeSpeechResidue({ ...playback, transcript: '甲乙' }), {
    remainingText: fullText,
    coveredSentenceCount: 0,
    totalSentenceCount: 2,
    effectiveHeardTranscript: '甲乙',
  });
  assert.deepEqual(computeSpeechResidue({ ...playback, transcript: '甲乙丙' }), {
    remainingText: '己庚辛。',
    coveredSentenceCount: 1,
    totalSentenceCount: 2,
    effectiveHeardTranscript: '甲乙丙',
  });
});

test('T4 单字句命中后也必须消耗转写游标', () => {
  assert.deepEqual(computeSpeechResidue({
    fullText: '好。好。',
    transcript: '好',
    spokenBytes: 24_000,
    spokenMs: 500,
  }), {
    remainingText: '好。',
    coveredSentenceCount: 1,
    totalSentenceCount: 2,
    effectiveHeardTranscript: '好',
  });
});

test('T4 无句末标点的剩余行用 LF 拼合', () => {
  assert.deepEqual(computeSpeechResidue({
    fullText: '第一条\n第二条\n第三条',
    transcript: '第一条',
    spokenBytes: 33_600,
    spokenMs: 700,
  }), {
    remainingText: '第二条\n第三条',
    coveredSentenceCount: 1,
    totalSentenceCount: 3,
    effectiveHeardTranscript: '第一条',
  });
});

test('T4 全部句子覆盖时没有剩余文本', () => {
  assert.deepEqual(computeSpeechResidue({
    fullText: REPORT,
    transcript: REPORT_TRANSCRIPT,
    spokenBytes: 384_000,
    spokenMs: 8_000,
  }), {
    remainingText: '',
    coveredSentenceCount: 3,
    totalSentenceCount: 3,
    effectiveHeardTranscript: REPORT_TRANSCRIPT,
  });
});

function reportPlayback(t: TestContext, transcripts: readonly string[]) {
  const prompts: string[] = [];
  const orchestrator = new LiveOrchestrator({
    inner: { name: 's4-backend', reply: async () => assert.fail('播报不应重新调用后台') },
  });
  const lane: LiveAudioLane = {
    willServe: () => false,
    claim: () => null,
    discard: () => {},
    canSpeakBackground: () => true,
    enqueueSpeech(prompt) {
      const transcript = transcripts[prompts.length];
      prompts.push(prompt);
      assert.ok(transcript !== undefined, '出现未安排的 Omni 播报');
      return {
        chunks: (async function* () { yield Buffer.alloc(2); })(),
        sampleRate: 24_000,
        transcript: () => transcript,
      };
    },
  };
  orchestrator.attachAudioLane(lane);
  t.after(() => orchestrator.dispose());
  return { orchestrator, outbox: orchestrator.outbox, prompts };
}

test('T5 同一 AnnounceItem 两次从队首重试，只播 Outbox 剩余文本并最终结清', async (t) => {
  const nextSpeech = '另一份报告已就绪。';
  const playback = [
    { transcript: REPORT_TRANSCRIPT, spokenBytes: 336_000, spokenMs: 2_300, totalMs: 7_000, interrupted: true },
    { transcript: TAIL, spokenBytes: 240_000, spokenMs: 1_600, totalMs: 5_000, interrupted: true },
    { transcript: THIRD, spokenBytes: 192_000, spokenMs: 4_000, totalMs: 4_000, interrupted: false },
    { transcript: nextSpeech, spokenBytes: 96_000, spokenMs: 2_000, totalMs: 2_000, interrupted: false },
  ];
  const { orchestrator, outbox, prompts } = reportPlayback(t, playback.map(({ transcript }) => transcript));
  const { announceId } = outbox.enqueue({ payload: { speech: REPORT }, maxEarlyRetries: 2 });
  const next = outbox.enqueue({ payload: { speech: nextSpeech } });
  const item: AnnounceItem = Object.freeze({ announceId, speech: REPORT });
  const nextItem: AnnounceItem = { announceId: next.announceId, speech: nextSpeech };
  const seen: AnnounceItem[] = [];
  const outcomes: string[] = [];
  const failures: Error[] = [];
  const clock = new VirtualClock();
  let phase = 'thinking';
  const scheduler = new AnnounceScheduler({
    clock,
    presence: false,
    foregroundPhase: () => phase,
    allowTtsFallback: false,
    shouldSkipAnnounce: (candidate) => orchestrator.shouldSkipBackgroundReport(candidate),
    speakAnnounce: async (candidate) => {
      const index = seen.length;
      seen.push(candidate);
      const result = playback[index];
      assert.ok(result, '出现未安排的播放尝试');
      const outcome = await orchestrator.speakBackgroundReport(candidate, async (answer) => {
        if (index === 0) scheduler.enqueue({ ...item });
        if (result.interrupted) scheduler.noteUserSpeech(true);
        return { ...result, transcript: answer.transcript() };
      });
      outcomes.push(outcome);
      return outcome;
    },
    speakCanned: async () => assert.fail('Pure Live 不应走外部 TTS'),
    emitAnnounceText: () => assert.fail('Pure Live 播报不应降级为文字'),
    onAnnounceFailed: (_candidate, error) => { failures.push(error); },
    log: () => {},
  });
  t.after(() => scheduler.dispose());
  scheduler.enqueue(item);
  scheduler.enqueue(nextItem);
  phase = 'listening';

  await scheduler.flush();
  const first = outbox.get(announceId);
  assert.equal(scheduler.pendingCount, 2, '队首重试与下一条汇报各保留一份');
  await clock.runUntil(ANNOUNCE_QUIET_MS - 1);
  assert.equal(seen.length, 1, '静音窗结束前不得重试');

  await clock.runUntil(ANNOUNCE_QUIET_MS);
  const second = outbox.get(announceId);
  assert.equal(scheduler.pendingCount, 2);
  await clock.runUntil(2 * ANNOUNCE_QUIET_MS);
  const third = outbox.get(announceId);

  assert.deepEqual(failures, []);
  assert.deepEqual(outcomes, ['defer', 'defer', 'spoken', 'spoken']);
  assert.deepEqual(seen.map((candidate) => candidate.announceId), [announceId, announceId, announceId, next.announceId]);
  for (const candidate of seen.slice(0, 3)) {
    assert.strictEqual(candidate, item);
    assert.equal(candidate.speech, REPORT);
  }
  assert.equal(scheduler.pendingCount, 0);
  assert.equal(third?.payload.speech, REPORT);
  assert.deepEqual(outbox.listAll().map((entry) => entry.announceId).sort(), [announceId, next.announceId].sort());
  assert.deepEqual(outbox.listPending(), []);

  assert.deepEqual({
    states: [first, second, third].map((entry) => [
      entry?.status, entry?.remainingText, entry?.earlyInterruptCount, entry?.attempts.length,
    ]),
    reportLines: prompts.map((prompt) => prompt.split('\n').at(-1)),
    replayedCoveredSentences: [
      prompts[1]?.includes(FIRST),
      prompts[2]?.includes(FIRST),
      prompts[2]?.includes(SECOND),
    ],
  }, {
    states: [
      ['pending', TAIL, 1, 1],
      ['pending', THIRD, 2, 2],
      ['delivered', undefined, 2, 3],
    ],
    reportLines: [REPORT, TAIL, THIRD, nextSpeech].map((summary) => `结果：${summary}`),
    replayedCoveredSentences: [false, false, false],
  });
});

for (const { name, priorRemaining, transcript, expected } of [
  { name: '首播', priorRemaining: undefined, transcript: FIRST + SECOND, expected: REPORT },
  { name: '续播', priorRemaining: TAIL, transcript: SECOND + '备份文件', expected: TAIL },
]) {
  test(`T5 ${name}实播未覆盖任何一句时保留当前完整待播文本`, async (t) => {
    const { orchestrator, outbox } = reportPlayback(t, [transcript]);
    const { announceId } = outbox.enqueue({ payload: { speech: REPORT }, maxEarlyRetries: 2 });
    if (priorRemaining !== undefined) {
      outbox.recordAttempt(announceId, { kind: 'interrupted', progress: 'early', remainingText: priorRemaining });
    }

    const outcome = await orchestrator.speakBackgroundReport({ announceId, speech: REPORT }, async (answer) => ({
      spokenBytes: 38_400,
      spokenMs: 800,
      totalMs: 6_500,
      interrupted: true,
      transcript: answer.transcript(),
    }));
    const saved = outbox.get(announceId);
    const attempt = saved?.attempts.at(-1)?.outcome;
    assert.equal(outcome, 'defer');
    assert.equal(saved?.status, 'pending');
    assert.ok(attempt?.kind === 'interrupted');
    assert.equal(attempt.progress, 'early');
    assert.deepEqual([saved?.remainingText, attempt.remainingText], [expected, expected]);
  });
}

test('T5 全句覆盖后于尾音打断时 Outbox 仍精确保留最后一句', async (t) => {
  const { orchestrator, outbox } = reportPlayback(t, [REPORT_TRANSCRIPT]);
  const { announceId } = outbox.enqueue({ payload: { speech: REPORT } });
  const outcome = await orchestrator.speakBackgroundReport({ announceId, speech: REPORT }, async (answer) => ({
    spokenBytes: 384_000,
    spokenMs: 8_000,
    totalMs: 8_100,
    interrupted: true,
    transcript: answer.transcript(),
  }));
  const saved = outbox.get(announceId);
  const attempt = saved?.attempts.at(-1)?.outcome;
  assert.equal(outcome, 'spoken');
  assert.equal(saved?.status, 'partially_delivered');
  assert.ok(attempt?.kind === 'interrupted');
  assert.equal(attempt.progress, 'substantial');
  assert.deepEqual([saved?.remainingText, attempt.remainingText], [THIRD, THIRD]);
});

test('T5 LiveOrchestrator 不再声明私有 remainingSpeech 函数', () => {
  const source = readFileSync(new URL('../src/pipelines/live-orchestrator.ts', import.meta.url), 'utf8');
  assert.ok(!/^\s*(?:async\s+)?function\s+remainingSpeech\b/mu.test(source), 'LiveOrchestrator 仍声明了 remainingSpeech');
});
