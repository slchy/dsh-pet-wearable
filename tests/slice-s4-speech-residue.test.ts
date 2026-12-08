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
  clipTranscriptByPlayback,
  normalizeForCoverage,
  splitSpeechSentences,
} from '../src/speech-residue.ts';

test('T1 按句末标点及 LF / CRLF 切句并保留自身标点', () => {
  assert.deepEqual(
    splitSpeechSentences(' 甲。 乙！ 丙？ 丁； \n 戊行 \r\n 己行  '),
    ['甲。', '乙！', '丙？', '丁；', '戊行', '己行'],
  );
  assert.deepEqual(splitSpeechSentences(' \t 还在处理中，稍后再看 \r\n'), ['还在处理中，稍后再看']);
});

test('T1 丢弃空串和纯标点片段，保留数字与字母句', () => {
  assert.deepEqual(splitSpeechSentences('\n！？；\r\n，……。\n Ａ。 \n ７\n'), ['Ａ。', '７']);
  for (const text of ['', ' \t\r\n ', '！？；\r\n，。']) {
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
    assert.equal(clipTranscriptByPlayback({ transcript: '正文。', spokenMs }), '', String(spokenMs));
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

test('T4 后台打断只落媒体时间裁剪的已听前缀并完整保留待播正文', async (t) => {
  const fullText = '首行事实保留。第二句包含12月30日的精确日期。';
  const transcript = 'Omni压缩改写并跳过首行后的转写内容。';
  const { orchestrator, outbox } = reportPlayback(t, [transcript]);
  const { announceId } = outbox.enqueue({ payload: { speech: fullText }, maxEarlyRetries: 2 });
  const item: AnnounceItem = { announceId, speech: fullText };
  const outcome = await orchestrator.speakBackgroundReport(item, async (answer) => ({
    spokenBytes: 38_400,
    spokenMs: 1_000,
    totalMs: 8_000,
    interrupted: true,
    transcript: answer.transcript(),
  }));
  const saved = outbox.get(announceId);
  const attempt = saved?.attempts.at(-1)?.outcome;
  const expectedHeard = clipTranscriptByPlayback({
    transcript,
    spokenMs: 1_000,
    totalMs: 8_000,
  });

  assert.equal(outcome, 'defer');
  assert.ok(attempt?.kind === 'interrupted');
  assert.equal(attempt.spokenText, expectedHeard);
  assert.notEqual(attempt.spokenText, transcript);
  assert.equal(attempt.remainingText, fullText);
  assert.equal(saved?.remainingText, fullText);
});

test('T5 部分投递续播提示同时包含已听前缀与完整待汇报正文', async (t) => {
  const fullText = '首行事实保留。第二句包含12月30日的精确日期。';
  const { orchestrator, outbox, prompts } = reportPlayback(t, ['首行已播，后续尚未播。', fullText]);
  const { announceId } = outbox.enqueue({
    payload: { speech: fullText, query: '核对报告' },
    maxEarlyRetries: 2,
  });
  const item = { announceId, speech: fullText, query: '核对报告' };

  await orchestrator.speakBackgroundReport(item, async (answer) => ({
    spokenBytes: 38_400,
    spokenMs: 1_000,
    totalMs: 8_000,
    interrupted: true,
    explicitPause: true,
    transcript: answer.transcript(),
  }));
  assert.equal(outbox.get(announceId)?.status, 'partially_delivered');
  assert.ok(orchestrator.resumePartialAnnouncement('user_resume'));
  await orchestrator.speakBackgroundReport(item, async (answer) => ({
    spokenBytes: 192_000,
    spokenMs: 4_000,
    totalMs: 4_000,
    interrupted: false,
    transcript: answer.transcript(),
  }));

  assert.match(prompts[1] ?? '', /接着刚才说/u);
  assert.match(prompts[1] ?? '', /已经听过（禁止重说）：/u);
  assert.ok(prompts[1]?.includes('完整待汇报内容：' + fullText));
});

test('T6 零字节暂停续播不携带已听上下文并保留完整待播正文', async (t) => {
  const fullText = '首行事实保留。第二句包含12月30日的精确日期。';
  const { orchestrator, outbox, prompts } = reportPlayback(t, ['尚未实际播出的转写', fullText]);
  const { announceId } = outbox.enqueue({ payload: { speech: fullText }, maxEarlyRetries: 2 });
  const item: AnnounceItem = { announceId, speech: fullText };

  await orchestrator.speakBackgroundReport(item, async (answer) => ({
    spokenBytes: 0,
    spokenMs: 0,
    totalMs: 8_000,
    interrupted: true,
    explicitPause: true,
    transcript: answer.transcript(),
  }));
  const interrupted = outbox.get(announceId)?.attempts.at(-1)?.outcome;
  assert.ok(interrupted?.kind === 'interrupted');
  assert.equal(interrupted.spokenText, '');
  assert.equal(interrupted.remainingText, fullText);
  assert.ok(orchestrator.resumePartialAnnouncement('user_resume'));
  await orchestrator.speakBackgroundReport(item, async (answer) => ({
    spokenBytes: 192_000,
    spokenMs: 4_000,
    totalMs: 4_000,
    interrupted: false,
    transcript: answer.transcript(),
  }));

  assert.ok(!prompts[1]?.includes('接着刚才说'));
  assert.ok(!prompts[1]?.includes('已经听过'));
  assert.ok(prompts[1]?.includes('结果：' + fullText));
});

test('T7 连续两次早段打断保队首顺序、同 announceId 去重，播完后紧接出队下一条', async (t) => {
  const firstReport = '首条报告第一句。首条报告第二句。首条报告第三句。';
  const secondReport = '第二条待播公告。';
  const { orchestrator, outbox, prompts } = reportPlayback(t, [
    '首条报告第一句。首条报告第二句。',
    '接着刚才说，首条报告第二句。首条报告第三句。',
    '接着刚才说，首条报告第三句。',
    secondReport,
  ]);
  const a1 = outbox.enqueue({ payload: { speech: firstReport, query: '任务一' }, maxEarlyRetries: 3 });
  const a2 = outbox.enqueue({ payload: { speech: secondReport, query: '任务二' }, maxEarlyRetries: 2 });
  const item1: AnnounceItem = { announceId: a1.announceId, speech: firstReport, query: '任务一' };
  const item2: AnnounceItem = { announceId: a2.announceId, speech: secondReport, query: '任务二' };

  const clock = new VirtualClock();
  const order: string[] = [];
  let firstAttempts = 0;
  let phase = 'thinking';
  const scheduler = new AnnounceScheduler({
    clock,
    presence: false,
    foregroundPhase: () => phase,
    allowTtsFallback: false,
    shouldSkipAnnounce: (candidate) => orchestrator.shouldSkipBackgroundReport(candidate),
    speakAnnounce: async (candidate) => {
      order.push(candidate.announceId ?? '');
      if (candidate.announceId === a1.announceId && firstAttempts < 2) {
        firstAttempts += 1;
        const outcome = await orchestrator.speakBackgroundReport(candidate, async (answer) => ({
          spokenBytes: 96_000,
          spokenMs: 2_000,
          totalMs: 9_000,
          interrupted: true,
          transcript: answer.transcript(),
        }));
        scheduler.noteUserSpeech(true);
        return outcome;
      }
      return orchestrator.speakBackgroundReport(candidate, async (answer) => ({
        spokenBytes: 192_000,
        spokenMs: 4_000,
        totalMs: 4_000,
        interrupted: false,
        transcript: answer.transcript(),
      }));
    },
    speakCanned: async () => assert.fail('Pure Live 不应走外部 TTS'),
    emitAnnounceText: () => assert.fail('Pure Live 播报不应降级为文字'),
    log: () => {},
  });
  t.after(() => scheduler.dispose());

  scheduler.enqueue(item1);
  scheduler.enqueue(item1);
  scheduler.enqueue(item2);
  phase = 'listening';

  await scheduler.flush();
  await clock.runUntil(ANNOUNCE_QUIET_MS);
  await clock.runUntil(2 * ANNOUNCE_QUIET_MS);

  assert.deepEqual(order, [a1.announceId, a1.announceId, a1.announceId, a2.announceId]);
  assert.equal(outbox.get(a1.announceId)?.status, 'delivered');
  assert.equal(outbox.get(a2.announceId)?.status, 'delivered');
  assert.equal(prompts.length, 4);
  assert.match(prompts[1] ?? '', /已经听过（禁止重说）：/u);
  assert.match(prompts[2] ?? '', /已经听过（禁止重说）：/u);
});

test('T7 LiveOrchestrator 不声明私有 remainingSpeech 函数', () => {
  const source = readFileSync(new URL('../src/pipelines/live-orchestrator.ts', import.meta.url), 'utf8');
  assert.ok(!/^\s*(?:async\s+)?function\s+remainingSpeech\b/mu.test(source), 'LiveOrchestrator 仍声明了 remainingSpeech');
});
