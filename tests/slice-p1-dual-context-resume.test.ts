import assert from 'node:assert/strict';
import { mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';

import {
  ANNOUNCE_QUIET_MS,
  AnnounceScheduler,
  type AnnounceItem,
} from '../src/app/announce-scheduler.ts';
import {
  FileBackgroundTaskLedgerV2,
  InMemoryBackgroundTaskLedgerV2,
} from '../src/background-task-ledger-v2.ts';
import type { LiveAudioLane } from '../src/engines/live-voice-engine.ts';
import { buildLiveReportPrompt } from '../src/persona.ts';
import { LiveOrchestrator } from '../src/pipelines/live-orchestrator.ts';
import { VirtualClock } from '../src/pet/sim/clock.ts';
import * as speechResidue from '../src/speech-residue.ts';
import type { AlreadyHeardAttempt } from '../src/speech-residue.ts';

const QUERY = '核实仓库报告';
const FULL_REPORT = '首行保留原文。后续正文包含准确日期12月30日和编号𠮷42。';

interface PlaybackResult {
  readonly spokenBytes: number;
  readonly spokenMs: number;
  readonly totalMs?: number;
  readonly interrupted: boolean;
  readonly explicitPause?: boolean;
}

function createReportHarness(
  transcripts: readonly string[],
  ledger?: InMemoryBackgroundTaskLedgerV2,
) {
  const prompts: string[] = [];
  const host = new LiveOrchestrator({
    inner: { name: 'p1-resume-test', reply: async () => assert.fail('汇报不应重新调用后台') },
    ...(ledger === undefined ? {} : { ledger }),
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
  host.attachAudioLane(lane);
  return { host, prompts };
}

function enqueueReport(host: LiveOrchestrator, speech = FULL_REPORT) {
  const { announceId } = host.outbox.enqueue({
    payload: { speech, query: QUERY, needsConfirm: '确认收件地址' },
    maxEarlyRetries: 3,
  });
  return { announceId, speech, query: QUERY, needsConfirm: '确认收件地址', verbatim: true };
}

function playReport(
  host: LiveOrchestrator,
  item: ReturnType<typeof enqueueReport> | AnnounceItem,
  result: PlaybackResult,
) {
  return host.speakBackgroundReport(item, async (answer) => ({
    ...result,
    transcript: answer.transcript(),
  }));
}

function interruptedAttempt(host: LiveOrchestrator, announceId: string) {
  const attempt = host.outbox.get(announceId)?.attempts.at(-1)?.outcome;
  assert.ok(attempt?.kind === 'interrupted');
  return attempt;
}

test('P1.1 语音残留模块只导出媒体截取和基础归一接口', () => {
  assert.equal('computeSpeechResidue' in speechResidue, false);
  assert.equal('SENTENCE_COVERAGE_THRESHOLD' in speechResidue, false);
  assert.deepEqual(Object.keys(speechResidue).sort(), [
    'CONSERVATIVE_CHARS_PER_SEC',
    'DEFAULT_MAX_ALREADY_HEARD_CHARS',
    'clipTranscriptByPlayback',
    'collectAlreadyHeard',
    'normalizeForCoverage',
    'splitSpeechSentences',
  ]);

  const source = readFileSync(new URL('../src/speech-residue.ts', import.meta.url), 'utf8');
  assert.doesNotMatch(source, /export\s+(?:interface|type)\s+SpeechResidue(?:Input|Result)\b/u);
  assert.doesNotMatch(
    source,
    /computeSpeechResidue|SENTENCE_COVERAGE_THRESHOLD|SpeechResidueInput|SpeechResidueResult|COLON_LEAD|LIST_INTRO_|LEADING_ORDINAL|quotedParaphraseMatch|scoreSentenceInWindow/u,
  );
  assert.ok(source.trimEnd().split(/\r?\n/u).length <= 220);
});

test('P1.1 基础句切分、归一化和媒体时间前缀裁剪保持稳定', () => {
  assert.deepEqual(
    speechResidue.splitSpeechSentences('甲。乙！\r\n丙行\n！？；'),
    ['甲。', '乙！', '丙行'],
  );
  assert.equal(speechResidue.normalizeForCoverage('ＡＱＩ：二十五，𠮷！'), 'aqi25𠮷');
  assert.equal(
    speechResidue.clipTranscriptByPlayback({
      transcript: '甲𠮷乙丙丁戊己庚',
      spokenMs: 1_000,
      totalMs: 1_000,
    }),
    '甲𠮷乙丙',
  );
  assert.equal(
    speechResidue.clipTranscriptByPlayback({ transcript: '甲乙', spokenMs: 0 }),
    '',
  );
});

test('P1.2 只累计有声打断并按相邻文本去重', () => {
  const attempt = (
    kind: string,
    progress?: string,
    spokenText?: string,
  ): AlreadyHeardAttempt => ({
    outcome: {
      kind,
      ...(progress === undefined ? {} : { progress }),
      ...(spokenText === undefined ? {} : { spokenText }),
    },
  });
  const pausePromotion = {
    kind: 'interrupted',
    progress: 'early',
    spokenText: '先前听到的片段',
    explicitPause: true,
  };
  const attempts: readonly AlreadyHeardAttempt[] = [
    attempt('spoken', 'substantial', '完整播报'),
    attempt('resumed', undefined, '续播迁移'),
    attempt('dismissed', undefined, '已取消'),
    attempt('covered_foreground', undefined, '前台已覆盖'),
    attempt('interrupted', 'none', '没有出声'),
    attempt('interrupted', 'early', '   '),
    attempt('interrupted', 'early', '  先前听到的片段  '),
    { outcome: pausePromotion },
    attempt('interrupted', 'substantial', ' 后来听到的片段 '),
  ];

  assert.equal(
    speechResidue.collectAlreadyHeard(attempts),
    '先前听到的片段\n后来听到的片段',
  );
});

test('P1.2 长度上限按码点保留最新尾部并拒绝无效上限', () => {
  const attempts: readonly AlreadyHeardAttempt[] = [
    { outcome: { kind: 'interrupted', progress: 'early', spokenText: '旧内容\n 𠮷甲🙂乙' } },
  ];
  assert.equal(speechResidue.collectAlreadyHeard(attempts, 3), '甲🙂乙');
  assert.equal(speechResidue.collectAlreadyHeard(attempts, 2.9), '🙂乙');
  assert.equal(speechResidue.collectAlreadyHeard(attempts, 5), '𠮷甲🙂乙');
  for (const maxChars of [0, -1, Infinity, -Infinity, NaN]) {
    assert.equal(speechResidue.collectAlreadyHeard(attempts, maxChars), '');
  }
  assert.equal(
    speechResidue.collectAlreadyHeard([
      { outcome: { kind: 'interrupted', progress: 'early', spokenText: '甲'.repeat(650) } },
    ]).length,
    600,
  );
});

test('P1.3 有已听上下文的续播提示包含完整双上下文并保留逐字内容', () => {
  const prompt = buildLiveReportPrompt({
    query: QUERY,
    summary: FULL_REPORT,
    alreadyHeard: '首行已听到。',
    resumeLeadIn: true,
    verbatim: true,
    needsConfirm: '确认收件地址',
  });
  assert.match(prompt, /(?:接着刚才说[^。！？\n]{0,24}(?:开头|开场|起头)|(?:开头|开场|起头|先用|先说)[^。！？\n]{0,24}接着刚才说)/u);
  assert.match(prompt, /已经听过[^\n]*(?:禁止重说|禁止重复)/u);
  assert.match(prompt, /不要调用任何工具/u);
  assert.match(prompt, /不要把这段提示再念一遍/u);
  const taskIndex = prompt.indexOf(`哥要办的事：${QUERY}`);
  const heardIndex = prompt.indexOf('已经听过（禁止重说）：首行已听到。');
  const fullIndex = prompt.indexOf(`完整待汇报内容：${FULL_REPORT}`);
  assert.ok(taskIndex >= 0 && taskIndex < heardIndex && heardIndex < fullIndex);
  assert.match(prompt, /精确日期/u);
  assert.match(prompt, /保留完整并念准确/u);
  assert.ok(prompt.includes('还要问哥一句：确认收件地址'));

  const alreadyConfirmed = buildLiveReportPrompt({
    query: QUERY,
    summary: '地址确认收件地址无误。',
    alreadyHeard: '旧片段。',
    resumeLeadIn: true,
    needsConfirm: '确认收件地址',
  });
  assert.equal(alreadyConfirmed.split('确认收件地址').length - 1, 1);
});

test('P1.3 无已听文本的续播与普通结果提示保持兼容格式', () => {
  for (const alreadyHeard of [undefined, '', ' \t\r\n ']) {
    const prompt = buildLiveReportPrompt({
      query: QUERY,
      summary: FULL_REPORT,
      resumeLeadIn: true,
      ...(alreadyHeard === undefined ? {} : { alreadyHeard }),
    });
    assert.ok(prompt.includes(`剩余内容：${FULL_REPORT}`));
    assert.ok(!prompt.includes('已经听过（禁止重说）'));
  }

  for (const resumeLeadIn of [undefined, false]) {
    const prompt = buildLiveReportPrompt({
      query: QUERY,
      summary: FULL_REPORT,
      alreadyHeard: '不应进入续播上下文。',
      ...(resumeLeadIn === undefined ? {} : { resumeLeadIn }),
    });
    assert.ok(prompt.includes(`结果：${FULL_REPORT}`));
    assert.ok(!prompt.includes('接着刚才说'));
    assert.ok(!prompt.includes('已经听过'));
  }
});

test('P1.4 打断时只存媒体时间裁剪的 heardPrefix，remainingText 保留完整原文', async (t) => {
  const transcript = 'Omni压缩后跳过首行的改写转写内容。';
  const { host } = createReportHarness([transcript]);
  t.after(() => host.dispose());
  const item = enqueueReport(host);

  const outcome = await playReport(host, item, {
    spokenBytes: 38_400,
    spokenMs: 1_000,
    totalMs: 8_000,
    interrupted: true,
  });
  const saved = host.outbox.get(item.announceId);
  const attempt = interruptedAttempt(host, item.announceId);
  const expectedHeardPrefix = speechResidue.clipTranscriptByPlayback({
    transcript,
    spokenMs: 1_000,
    totalMs: 8_000,
  });

  assert.equal(outcome, 'defer');
  assert.equal(attempt.spokenText, expectedHeardPrefix);
  assert.notEqual(attempt.spokenText, transcript);
  assert.equal(attempt.remainingText, FULL_REPORT);
  assert.equal(saved?.remainingText, FULL_REPORT);
});

test('P1.4 显式暂停后部分投递续播携带已听片段与完整待汇报内容', async (t) => {
  const { host, prompts } = createReportHarness(['首行已播，余下部分尚未播。', FULL_REPORT]);
  t.after(() => host.dispose());
  const item = enqueueReport(host);

  await playReport(host, item, {
    spokenBytes: 38_400,
    spokenMs: 1_000,
    totalMs: 8_000,
    interrupted: true,
    explicitPause: true,
  });
  assert.equal(host.outbox.get(item.announceId)?.status, 'partially_delivered');
  assert.ok(host.resumePartialAnnouncement('user_resume'));
  const resumed = host.outbox.get(item.announceId);
  assert.equal(resumed?.status, 'pending');
  assert.equal(resumed?.attempts.at(-1)?.outcome.kind, 'resumed');
  await playReport(host, item, {
    spokenBytes: 192_000,
    spokenMs: 4_000,
    totalMs: 4_000,
    interrupted: false,
  });

  assert.match(prompts[1] ?? '', /接着刚才说/u);
  const expectedHeard = speechResidue.clipTranscriptByPlayback({
    transcript: '首行已播，余下部分尚未播。',
    spokenMs: 1_000,
    totalMs: 8_000,
  });
  assert.ok(prompts[1]?.includes(`已经听过（禁止重说）：${expectedHeard}`));
  assert.match(prompts[1] ?? '', new RegExp(`完整待汇报内容：${FULL_REPORT}`));
});

test('P1.4 零字节暂停落空已听文本，恢复时直接播报原文', async (t) => {
  const { host, prompts } = createReportHarness(['尚未实际播出的转写', FULL_REPORT]);
  t.after(() => host.dispose());
  const item = enqueueReport(host);

  await playReport(host, item, {
    spokenBytes: 0,
    spokenMs: 0,
    totalMs: 8_000,
    interrupted: true,
    explicitPause: true,
  });
  assert.equal(interruptedAttempt(host, item.announceId).spokenText, '');
  assert.equal(host.outbox.get(item.announceId)?.remainingText, FULL_REPORT);
  assert.ok(host.resumePartialAnnouncement('user_resume'));
  await playReport(host, item, {
    spokenBytes: 192_000,
    spokenMs: 4_000,
    totalMs: 4_000,
    interrupted: false,
  });

  assert.ok(!prompts[1]?.includes('接着刚才说'));
  assert.ok(!prompts[1]?.includes('已经听过'));
  assert.ok(prompts[1]?.includes(`结果：${FULL_REPORT}`));
});

test('P1.4 pending 早段有声打断被调度器重试时使用双上下文提示', async (t) => {
  const { host, prompts } = createReportHarness(['前缀第一段继续未说完。', FULL_REPORT]);
  t.after(() => host.dispose());
  const item = enqueueReport(host);
  const clock = new VirtualClock();
  const attempts: PlaybackResult[] = [
    { spokenBytes: 38_400, spokenMs: 1_000, totalMs: 10_000, interrupted: true },
    { spokenBytes: 192_000, spokenMs: 4_000, totalMs: 4_000, interrupted: false },
  ];
  let playbackIndex = 0;
  let phase = 'thinking';
  let scheduler!: AnnounceScheduler;
  scheduler = new AnnounceScheduler({
    clock,
    presence: false,
    foregroundPhase: () => phase,
    allowTtsFallback: false,
    shouldSkipAnnounce: (candidate) => host.shouldSkipBackgroundReport(candidate),
    speakAnnounce: async (candidate) => {
      const result = attempts[playbackIndex];
      playbackIndex += 1;
      assert.ok(result !== undefined);
      const outcome = await playReport(host, candidate, result);
      if (result.interrupted) scheduler.noteUserSpeech(true);
      return outcome;
    },
    speakCanned: async () => assert.fail('Pure Live 不应走外部 TTS'),
    emitAnnounceText: () => assert.fail('Pure Live 播报不应降级为文字'),
    log: () => {},
  });
  t.after(() => scheduler.dispose());
  scheduler.enqueue(item);
  phase = 'listening';

  await scheduler.flush();
  assert.equal(host.outbox.get(item.announceId)?.status, 'pending');
  const firstAttempt = interruptedAttempt(host, item.announceId);
  assert.notEqual(firstAttempt.progress, 'none');
  const expectedHeard = speechResidue.clipTranscriptByPlayback({
    transcript: '前缀第一段继续未说完。',
    spokenMs: 1_000,
    totalMs: 10_000,
  });
  await clock.runUntil(ANNOUNCE_QUIET_MS);

  assert.equal(prompts.length, 2);
  assert.match(prompts[1] ?? '', /接着刚才说/u);
  assert.ok(prompts[1]?.includes(`已经听过（禁止重说）：${expectedHeard}`));
  assert.match(prompts[1] ?? '', new RegExp(`完整待汇报内容：${FULL_REPORT}`));
});

test('P1.4 连续有声打断累计双片段，并合并暂停补写的相邻重复', async (t) => {
  const { host, prompts } = createReportHarness([
    '第一段已听内容继续扩展。',
    '第二段已听内容继续扩展。',
    FULL_REPORT,
  ]);
  t.after(() => host.dispose());
  const item = enqueueReport(host);

  await playReport(host, item, {
    spokenBytes: 144_000,
    spokenMs: 3_000,
    totalMs: 10_000,
    interrupted: true,
  });
  const firstHeard = interruptedAttempt(host, item.announceId).spokenText;
  assert.ok(firstHeard !== undefined && firstHeard !== '');
  host.pauseBackgroundSpeech();
  const promoted = host.outbox.get(item.announceId);
  assert.equal(promoted?.attempts.length, 2);
  assert.equal(promoted?.attempts[1]?.outcome.kind, 'interrupted');
  if (promoted?.attempts[1]?.outcome.kind === 'interrupted') {
    assert.equal(promoted.attempts[1].outcome.explicitPause, true);
    assert.equal(promoted.attempts[1].outcome.spokenText, firstHeard);
    assert.equal(promoted.attempts[1].outcome.remainingText, FULL_REPORT);
  }
  assert.equal(promoted?.status, 'partially_delivered');

  assert.ok(host.resumePartialAnnouncement('user_resume'));
  assert.equal(host.outbox.get(item.announceId)?.attempts.at(-1)?.outcome.kind, 'resumed');
  await playReport(host, item, {
    spokenBytes: 144_000,
    spokenMs: 3_000,
    totalMs: 10_000,
    interrupted: true,
    explicitPause: true,
  });
  const secondHeard = interruptedAttempt(host, item.announceId).spokenText;
  assert.ok(secondHeard !== undefined && secondHeard !== '');
  assert.notEqual(secondHeard, firstHeard);
  assert.ok(host.resumePartialAnnouncement('user_resume'));
  assert.equal(host.outbox.get(item.announceId)?.attempts.at(-1)?.outcome.kind, 'resumed');
  await playReport(host, item, {
    spokenBytes: 192_000,
    spokenMs: 4_000,
    totalMs: 4_000,
    interrupted: false,
  });

  const expectedHeard = `${firstHeard}\n${secondHeard}`;
  const prompt = prompts[2] ?? '';
  assert.ok(prompt.includes(`已经听过（禁止重说）：${expectedHeard}`));
  assert.equal(prompt.split(String(firstHeard)).length - 1, 1);
  assert.ok(prompt.includes(`完整待汇报内容：${FULL_REPORT}`));
});

test('P1.4 WAL 重放后恢复的已听前缀继续驱动双上下文续播', async (t) => {
  const directory = mkdtempSync(join(tmpdir(), 'p1-dual-context-'));
  const file = join(directory, 'ledger.jsonl');
  let ledger: FileBackgroundTaskLedgerV2 | undefined;
  let host: ReturnType<typeof createReportHarness>['host'] | undefined;
  t.after(() => {
    host?.dispose();
    ledger?.close();
    rmSync(directory, { recursive: true, force: true });
  });

  ledger = FileBackgroundTaskLedgerV2.open({ file, processEpoch: 'p1-first-process' });
  const firstHarness = createReportHarness(['首段在持久化前实际播出。'], ledger);
  host = firstHarness.host;
  const item = enqueueReport(host);
  await playReport(host, item, {
    spokenBytes: 38_400,
    spokenMs: 1_000,
    totalMs: 8_000,
    interrupted: true,
    explicitPause: true,
  });
  const expectedHeard = speechResidue.clipTranscriptByPlayback({
    transcript: '首段在持久化前实际播出。',
    spokenMs: 1_000,
    totalMs: 8_000,
  });
  assert.equal(interruptedAttempt(host, item.announceId).spokenText, expectedHeard);
  assert.ok(host.resumePartialAnnouncement('user_resume'));

  host.dispose();
  host = undefined;
  ledger.close();
  ledger = undefined;

  ledger = FileBackgroundTaskLedgerV2.open({ file, processEpoch: 'p1-second-process' });
  const recovered = ledger.outbox.get(item.announceId);
  assert.ok(recovered?.attempts.some((entry) =>
    entry.outcome.kind === 'interrupted' && entry.outcome.spokenText === expectedHeard));
  const restarted = createReportHarness([FULL_REPORT], ledger);
  host = restarted.host;
  await playReport(host, item, {
    spokenBytes: 192_000,
    spokenMs: 4_000,
    totalMs: 4_000,
    interrupted: false,
  });

  assert.match(restarted.prompts[0] ?? '', /接着刚才说/u);
  assert.ok(restarted.prompts[0]?.includes(`已经听过（禁止重说）：${expectedHeard}`));
  assert.ok(restarted.prompts[0]?.includes(`完整待汇报内容：${FULL_REPORT}`));
});

test('P1.5 旧版 S4 WAL 预裁尾段恢复时不把未裁剪历史转写塞进禁止重说', async (t) => {
  const first = '第一句已经播完。';
  const tail = '第二句是尚未播出的尾段。';
  const report = first + tail;
  const { host, prompts } = createReportHarness([tail]);
  t.after(() => host.dispose());
  const { announceId } = host.outbox.enqueue({
    payload: { speech: report, query: QUERY },
    maxEarlyRetries: 2,
  });
  // 模拟旧版 S4 WAL：spokenText 存了含尾段的未裁剪全转写，remainingText 已被预裁成 tail。
  host.outbox.recordAttempt(announceId, {
    kind: 'interrupted',
    progress: 'early',
    spokenText: report,
    remainingText: tail,
    explicitPause: true,
  });
  assert.ok(host.resumePartialAnnouncement('user_resume'));
  await playReport(host, { announceId, speech: report, query: QUERY }, {
    spokenBytes: 192_000,
    spokenMs: 4_000,
    totalMs: 4_000,
    interrupted: false,
  });

  const prompt = prompts[0] ?? '';
  assert.match(prompt, /接着刚才说/u);
  assert.ok(!prompt.includes('已经听过（禁止重说）'));
  assert.ok(prompt.includes(`剩余内容：${tail}`));
});

test('P1.5 两句无来源公告早段打断后前台补播第二句核销，短敷衍话不误核销', async (t) => {
  const first = '北京海拔一百零五米。';
  const second = '备份文件已安全转存到归档目录。';
  const report = first + second;
  const { host } = createReportHarness([report, report]);
  t.after(() => host.dispose());
  const { announceId } = host.outbox.enqueue({
    payload: { speech: report, query: QUERY },
    maxEarlyRetries: 3,
  });
  await playReport(host, { announceId, speech: report, query: QUERY }, {
    spokenBytes: 144_000,
    spokenMs: 3_000,
    totalMs: 7_500,
    interrupted: true,
  });
  assert.equal(host.outbox.get(announceId)?.status, 'pending');

  const cover = host as unknown as { coverPendingUnkeyedAnnouncements(speech: string): void };
  cover.coverPendingUnkeyedAnnouncements('好的收到');
  assert.equal(host.outbox.get(announceId)?.status, 'pending');

  cover.coverPendingUnkeyedAnnouncements(second);
  assert.equal(host.outbox.get(announceId)?.status, 'delivered');

  // 显式暂停落到 partially_delivered 时，前台补播第二句同样核销，不再留待续播。
  const paused = host.outbox.enqueue({
    payload: { speech: report, query: QUERY },
    maxEarlyRetries: 3,
  });
  await playReport(host, { announceId: paused.announceId, speech: report, query: QUERY }, {
    spokenBytes: 144_000,
    spokenMs: 3_000,
    totalMs: 7_500,
    interrupted: true,
    explicitPause: true,
  });
  assert.equal(host.outbox.get(paused.announceId)?.status, 'partially_delivered');
  cover.coverPendingUnkeyedAnnouncements('好的收到');
  assert.equal(host.outbox.get(paused.announceId)?.status, 'partially_delivered');
  cover.coverPendingUnkeyedAnnouncements(second);
  assert.equal(host.outbox.get(paused.announceId)?.status, 'delivered');
});
