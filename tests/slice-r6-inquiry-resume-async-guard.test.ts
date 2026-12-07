import assert from 'node:assert/strict';
import { test, type TestContext } from 'node:test';

import { VoiceAgent } from '../src/agent.ts';
import type { PersistedAnnouncement } from '../src/announcement-outbox.ts';
import { ANNOUNCE_QUIET_MS } from '../src/app/announce-scheduler.ts';
import { DialogRuntime, type DialogOptions } from '../src/app/dialog.ts';
import { InMemoryBackgroundTaskLedgerV2 } from '../src/background-task-ledger-v2.ts';
import { asCommitSeq, asTurnGen, asTurnNo } from '../src/causal.ts';
import type { DeviceCapabilities } from '../src/devices/primitives.ts';
import type { EngineEvent } from '../src/engine-contract.ts';
import type { LiveAudioLane } from '../src/engines/live-voice-engine.ts';
import { VirtualClock } from '../src/pet/sim/clock.ts';
import { LiveOrchestrator } from '../src/pipelines/live-orchestrator.ts';
import {
  foregroundCoveredRemaining,
  foregroundCoveredReport,
  initialLiveSessionState,
  reduceLiveSession,
  type LiveSessionState,
} from '../src/pipelines/live-session-store.ts';
import type { AgentAudioAnswer, BackgroundTaskReport, TtsProvider } from '../src/providers.ts';
import { DshSession } from '../src/session.ts';
import type { AskResult, ImageAttachment } from '../src/session/types.ts';
import { computeSpeechResidue, normalizeForCoverage } from '../src/speech-residue.ts';

const LOTGH_LEAD = '按顺序核对，五项结果如下。';
const LOTGH_FIRST = '老版和新版动画中，鲁宾斯基的声优分别是小林清志和手冢秀彰。';
const LOTGH_SECOND = '费沙于 12 月 30 日陷落，此后成为新帝国的首都。';
const LOTGH_THIRD = '鲁宾斯基于 4 月 16 日被捕，这场行动被称为奥贝斯坦大割草。';
const LOTGH_FOURTH = '多敏尼克被拘留了两个月，供出内幕后获准释放。';
const LOTGH_FIFTH = '鲁宾斯基于 6 月 13 日绝命自尽，引发的大火足足烧了三天。';
const LOTGH_REMAINING = LOTGH_SECOND + LOTGH_THIRD + LOTGH_FOURTH + LOTGH_FIFTH;
const LOTGH_REPORT = LOTGH_FIRST + LOTGH_REMAINING;
const LOTGH_QUERY = '鲁宾斯基的五项考据';
const LOTGH_INQUIRY = '刚才第二项，费沙后来成了什么？';
const LOTGH_ANSWER = '费沙陷落后，它成了新帝国的首都。';

const SW_FIRST = '一，形象借鉴狼女珊，原型取自一九九七年动画《幽灵公主》。';
const SW_SECOND = '二，在瓦斯卡星被猎杀时，现场帮丘巴卡翻译伍基语。';
const SW_REPORT = SW_FIRST + '二，阿索卡一行在瓦斯卡星被猎杀，曾现场帮丘巴卡翻译过伍基语。'
  + '三，摩尔在曼达洛设局引来阿纳金，好抢在西迪厄斯前除掉他。'
  + '四，阿索卡在战舰上靠三台宇航技工机器人为雷克斯取出芯片，恢复自由意志。'
  + '五，导演费洛尼在第七季曼达洛篇亲自客串，给机器人奇普配音。';
const SW_ANSWER = '当时阿索卡一行在瓦斯卡星被猎杀，正急着找武器人帮忙。';

const LONG_REPORT = '北之战是漫画《大剑》的最终战役，克蕾雅与米里雅率领七剑对抗觉醒者与深渊者，揭开组织真相，'
  + '并让所有战士在北方战场上做出各自的抉择。此外还交代了组织内部的派系斗争、战士们的过往与训练细节，'
  + '以及大剑这个名字在民间流传的由来。';
const LONG_REPORT_RECAP = '北之战是漫画大剑的最终战役，克蕾雅与米里雅率七剑对抗觉醒者与深渊者。';
const NVIDIA_POINT3 = '第三，11月12日黄仁勋辞去CEO职务，11月23日复职；期间由临时管理委员会代行职责，管理层剧变引发市场关注。';
const NVIDIA_VERBATIM = '英伟达最近有三件事。第一，第三季度财报显示数据中心收入同比增长百分之九十四，游戏业务环比持平，'
  + '毛利率维持在七成以上，公司还上调了下一季度指引。第二，对华出口管制再次收紧，'
  + '部分高端芯片的交付许可被推迟，公司正在申请新的豁免，并强调会遵守所有适用法规。'
  + '补充背景：供应链、产能与回购计划的更多细节以公司公告为准。'.repeat(30)
  + NVIDIA_POINT3 + '\n信源：[英伟达投资者关系](https://example.com/earnings)';

for (const [scenario, answer, report] of [
  ['lotgh-7', LOTGH_ANSWER, LOTGH_REPORT],
  ['sw-7', SW_ANSWER, SW_REPORT],
] as const) {
  test(`S6.1a ${scenario} 单项追问不足以覆盖五项报告`, () => {
    assert.ok([...report].length >= 120);
    assert.equal(foregroundCoveredReport(answer, report), false);
  });
}

test('S6.1a 守护浓缩报告、长报告第三点和短事实仍可代播', () => {
  assert.equal(foregroundCoveredReport(LONG_REPORT_RECAP, LONG_REPORT), true);
  assert.equal(foregroundCoveredReport(NVIDIA_POINT3, NVIDIA_VERBATIM), true);
  assert.equal(foregroundCoveredReport(
    '今天北京多云，最高气温18度，出门记得带伞。', '今天北京多云，最高气温18度。',
  ), true);
});

const SHORT_FIRE = '火势持续了三天。';
const TWO_SENTENCES = LOTGH_SECOND + SHORT_FIRE;

test('S6.1b/c 四句剩余正文只答第一句不算覆盖', () => {
  assert.ok([...LOTGH_REMAINING].length >= 100);
  assert.equal(foregroundCoveredRemaining(LOTGH_SECOND, LOTGH_REMAINING), false);
});

test('S6.1c 两句正文即使第一句占全段过半，第二句覆盖不足仍不可核销', () => {
  assert.equal(foregroundCoveredRemaining(LOTGH_SECOND, TWO_SENTENCES), false, '第二句无命中');
  assert.equal(foregroundCoveredRemaining(LOTGH_SECOND + '火势持', TWO_SENTENCES), false, '第二句只命中 2/6');
  assert.equal(foregroundCoveredRemaining(LOTGH_SECOND + '火势持续', TWO_SENTENCES), true, '第二句命中 3/6');
  assert.equal(foregroundCoveredRemaining(TWO_SENTENCES, TWO_SENTENCES), true);
});

test('S6.1c 四句正文同时要求多数实质句命中和整段过半', () => {
  const twoFull = LOTGH_THIRD + LOTGH_FIFTH;
  assert.equal(foregroundCoveredRemaining(twoFull, LOTGH_REMAINING), false, '只命中两句');
  assert.equal(foregroundCoveredRemaining(
    '此后成为新帝国的首都。被称为奥贝斯坦大割草。多敏尼克被拘留了。', LOTGH_REMAINING,
  ), false, '三句各有命中，整段召回仍不足');
  assert.equal(foregroundCoveredRemaining(
    twoFull + '多敏尼克被拘留了两个月。', LOTGH_REMAINING,
  ), true, '三句达标，整段召回过半');
  assert.equal(foregroundCoveredRemaining(LOTGH_REMAINING, LOTGH_REMAINING), true);
});

test('S6.1c 中阿数字双向归一化后覆盖，仍须保留数值区别', () => {
  const chinese = '两个月。十天。三年。';
  const arabic = '2 个月。10 天。3 年。';
  assert.equal(foregroundCoveredRemaining(chinese, arabic), true);
  assert.equal(foregroundCoveredRemaining(arabic, chinese), true);
  assert.equal(foregroundCoveredRemaining('9 个月。8 天。7 年。', chinese), false);
});

test('S6.1c 守护空文本、无二元组及归一化后不足八个码点', () => {
  assert.equal(foregroundCoveredRemaining('甲，乙丙丁戊己𠮷。', '甲乙丙丁戊己𠮷。'), false);
  assert.equal(foregroundCoveredRemaining(' ，。 ', LOTGH_REMAINING), false);
  assert.equal(foregroundCoveredRemaining(LOTGH_REMAINING, ''), false);
  assert.equal(foregroundCoveredRemaining(LOTGH_REMAINING, ' ，。 '), false);
  assert.equal(foregroundCoveredRemaining(LOTGH_REMAINING, '费'), false);
});

const REF = { taskId: 'rubinsky', attemptId: 'rubinsky-attempt' };
const KEYED_NOTE = { announceId: 'rubinsky-note', sourceRefs: [REF], remainingText: LOTGH_REMAINING };
const UNKEYED_NOTE = { announceId: 'standalone-note', sourceRefs: [], remainingText: LOTGH_REMAINING };

function stateWithPartialNotes(delivered: 'pending' | 'interrupted'): LiveSessionState {
  const { state } = reduceLiveSession(initialLiveSessionState(), {
    type: 'task.seeded', ...REF, source: 'tool_call', query: LOTGH_QUERY,
    summary: LOTGH_REPORT, verbatim: LOTGH_REPORT, state: 'completed', executed: true, delivered,
  });
  return reduceLiveSession(state, {
    type: 'outbox.partial_notes_synced', notes: [KEYED_NOTE, UNKEYED_NOTE],
  }).state;
}

function recordForeground(state: LiveSessionState, assistantSpoken: string) {
  return reduceLiveSession(state, {
    type: 'turn.recorded', turnNo: 2, lane: 'live', rawAsr: LOTGH_INQUIRY, assistantSpoken, endedAtMs: 200,
  });
}

test('S6.1b/c reducer 保留早段待播任务与部分播报注记，单项追问不发核销意图', () => {
  const prior = stateWithPartialNotes('pending');
  const { state, effects } = recordForeground(prior, LOTGH_ANSWER);
  assert.equal(state.turns.at(-1)?.assistantSpoken, LOTGH_ANSWER);
  assert.equal(state.tasks[REF.taskId]?.delivered, 'pending');
  assert.deepEqual(state.partialNotes, [KEYED_NOTE, UNKEYED_NOTE]);
  assert.deepEqual(effects.filter(({ type }) => type === 'mark_source_covered'), []);
});

test('S6.1b reducer 不以 20-bigram 单项原样回答核销带部分注记的早段待播任务', () => {
  const spokenBigrams = new Set(
    [...normalizeForCoverage(LOTGH_SECOND)].slice(0, -1)
      .map((character, index, characters) => character + characters[index + 1]),
  );
  assert.equal(spokenBigrams.size, 20);
  assert.equal(foregroundCoveredReport(LOTGH_SECOND, LOTGH_REPORT), true);

  const prior = stateWithPartialNotes('pending');
  const { state, effects } = recordForeground(prior, LOTGH_SECOND);
  assert.equal(state.tasks[REF.taskId]?.delivered, 'pending');
  assert.deepEqual(state.partialNotes, [KEYED_NOTE, UNKEYED_NOTE]);
  assert.deepEqual(effects.filter(({ type }) => type === 'mark_source_covered'), []);
});

test('S6.1b/c reducer 对部分播报注记使用剩余正文判据', () => {
  const prior = stateWithPartialNotes('interrupted');
  const { effects } = recordForeground(prior, LOTGH_SECOND);
  assert.deepEqual(effects.filter(({ type }) => type === 'mark_source_covered'), []);
});

test('S6.1b/c 守护 reducer 完整代播按来源票据或无来源公告 ID 发出核销意图', () => {
  const { effects } = recordForeground(stateWithPartialNotes('interrupted'), LOTGH_REMAINING);
  assert.deepEqual(effects.filter(({ type }) => type === 'mark_source_covered'), [{
    type: 'mark_source_covered', refs: [REF], coveredAnnounceIds: [UNKEYED_NOTE.announceId],
    reason: 'foreground_covered',
  }]);
});

function audioAnswer(transcript: string): AgentAudioAnswer {
  return {
    chunks: (async function* () { yield Buffer.from([1, 2]); })(),
    sampleRate: 24_000,
    transcript: () => transcript,
  };
}

function silentAudioAnswer(transcript: string): AgentAudioAnswer {
  return {
    chunks: (async function* (): AsyncGenerator<Buffer> {})(),
    sampleRate: 24_000,
    transcript: () => transcript,
  };
}

function deferred<T>() {
  let resolve!: (value: T) => void;
  const promise = new Promise<T>((done) => { resolve = done; });
  return { promise, resolve };
}

const DIALOG_CAPABILITIES: DeviceCapabilities = {
  audioIn: 'pcm16', capture: {}, presence: false, power: false, summon: false,
  listenStart: false, played: false, ignorePhrases: [],
};

const DIALOG_TTS: TtsProvider = {
  name: 'r6-tts', sampleRate: 24_000,
  async *synthesize() { assert.fail('Pure Live 对话不应走外部 TTS'); },
};

function makeDialog(t: TestContext, clock: VirtualClock, overrides: Partial<DialogOptions> = {}) {
  const dialog = new DialogRuntime({
    clock, caps: DIALOG_CAPABILITIES,
    agent: { name: 'r6-agent', async reply() { return { text: '', speech: '' }; } },
    tts: DIALOG_TTS,
    downlink: { sendAudio: () => {}, sendControl: () => {} },
    imageQuestion: '', photoDir: '', photoTimeoutMs: 1_000, confirmTimeoutMs: 1_000,
    playbackTailMs: 0, allowTtsFallback: false,
    env: { call: () => true, assemble: () => {}, end: () => {} },
    log: () => {},
    ...overrides,
  });
  t.after(() => dialog.dispose());
  return dialog;
}

function makeLive(t: TestContext) {
  const clock = new VirtualClock(100_000);
  const ledger = new InMemoryBackgroundTaskLedgerV2({ now: () => clock.now() });
  const orch = new LiveOrchestrator({
    ledger, now: () => clock.now(),
    inner: { name: 'r6-backend', async reply() { assert.fail('考据追问应走 Live 前台'); } },
  });
  t.after(() => orch.dispose());

  let spoken = '';
  const lane: LiveAudioLane = {
    willServe: () => true,
    claim: () => audioAnswer(spoken),
    answerFromText: () => audioAnswer(spoken),
    discard: () => {},
    enqueueSpeech: () => audioAnswer(LOTGH_REPORT),
    canSpeakBackground: () => true,
    updateDynamicContext: () => {},
  };
  orch.attachAudioLane(lane);
  const reports: BackgroundTaskReport[] = [];
  orch.setTaskReporter((report) => { reports.push(report); });
  const engine = orch.toEngine();
  let turnNo = 0;
  async function respond(text: string, answer: string): Promise<void> {
    setSpoken(answer);
    const events: EngineEvent[] = [];
    for await (const event of engine.respond({
      text, no: asTurnNo(++turnNo), baseCommitSeq: asCommitSeq(0), startedAtMs: clock.now(), hasImage: false,
    }, new AbortController().signal)) events.push(event);
    await clock.drain();
    assert.ok(events.some((event) => event.type === 'audio' && event.pcm.length > 0));
    assert.deepEqual(events.flatMap((event) => event.type === 'done' ? [event.speech] : []), [answer]);
  }
  function setSpoken(answer: string): void {
    spoken = answer;
  }
  return { orch, engine, ledger, outbox: ledger.outbox, reports, respond, setSpoken };
}

type LiveRig = ReturnType<typeof makeLive>;

function queueTaskReport(rig: LiveRig, maxEarlyRetries = 2): PersistedAnnouncement {
  rig.ledger.create({ ...REF, query: LOTGH_QUERY, source: 'tool_call', silent: false });
  rig.ledger.start(REF.taskId, REF.attemptId);
  const result = rig.ledger.recordResult(REF.taskId, REF.attemptId, {
    attemptId: REF.attemptId, status: 'completed', summary: LOTGH_REPORT, query: LOTGH_QUERY,
  }, { maxEarlyRetries });
  assert.ok(result.outcome === 'recorded' && result.announcement);
  assert.deepEqual(result.announcement.sourceRefs, [REF]);
  rig.orch.seedRecoveredTasks();
  return result.announcement;
}

function spokenItem(announcement: PersistedAnnouncement) {
  const [ref] = announcement.sourceRefs;
  return {
    announceId: announcement.announceId,
    sourceRefs: announcement.sourceRefs,
    speech: announcement.payload.speech,
    query: announcement.payload.query,
    ...(ref === undefined ? {} : ref),
  };
}

function stored(rig: LiveRig, announcement: PersistedAnnouncement): PersistedAnnouncement {
  const saved = rig.outbox.get(announcement.announceId);
  assert.ok(saved, 'Outbox 保留同一公告的投递记录');
  return saved;
}

async function interruptReport(rig: LiveRig, announcement: PersistedAnnouncement, explicitPause = false) {
  const outcome = await rig.orch.speakBackgroundReport({
    announceId: announcement.announceId, sourceRefs: announcement.sourceRefs,
    speech: announcement.payload.speech, query: announcement.payload.query, ...announcement.sourceRefs[0],
  }, async (answer) => {
    if (explicitPause) rig.orch.pauseBackgroundSpeech();
    return {
      interrupted: true, transcript: answer.transcript(),
      spokenBytes: 7_000 * 48, spokenMs: 7_000, totalMs: 30_000,
    };
  });
  assert.equal(outcome, explicitPause ? 'spoken' : 'defer');
  const cut = stored(rig, announcement);
  assert.equal(cut.status, explicitPause ? 'partially_delivered' : 'pending');
  assert.equal(cut.remainingText, LOTGH_REMAINING);
  const last = cut.attempts.at(-1)?.outcome;
  assert.equal(last?.kind, 'interrupted');
  assert.equal(last?.progress, 'early');
  return cut;
}

test('S6.1d 显式暂停后只答第二项，部分投递保留并在追问后仅续播剩余正文', async (t) => {
  const rig = makeLive(t);
  const announcement = queueTaskReport(rig);
  const cut = await interruptReport(rig, announcement, true);
  assert.deepEqual(rig.outbox.listPartialNotes(), [cut]);

  await rig.respond(LOTGH_INQUIRY, LOTGH_ANSWER);
  assert.deepEqual(stored(rig, announcement), cut);
  assert.deepEqual(rig.outbox.listPartialNotes(), [cut]);
  assert.deepEqual(rig.reports, []);

  const resumed = rig.orch.resumeAfterInquiry();
  assert.ok(resumed);
  assert.equal(resumed.announceId, announcement.announceId);
  assert.equal(resumed.status, 'pending');
  assert.equal(resumed.remainingText, LOTGH_REMAINING);
  assert.deepEqual(resumed.attempts.map(({ outcome }) => outcome), [
    ...cut.attempts.map(({ outcome }) => outcome), { kind: 'resumed', reason: 'inquiry_resume' },
  ]);
  assert.deepEqual(stored(rig, announcement), resumed);
  assert.deepEqual(rig.outbox.listPartialNotes(), []);
  assert.equal(rig.orch.resumeAfterInquiry(), null);
  assert.deepEqual(rig.reports.map(({ announceId, sourceRefs, summary, verbatim }) => ({
    announceId, sourceRefs, speech: verbatim ?? summary,
  })), [{ announceId: announcement.announceId, sourceRefs: [REF], speech: LOTGH_REMAINING }]);
});

test('S6.1d 早段打断后只答第二项，待播公告及打断记录维持原样', async (t) => {
  const rig = makeLive(t);
  const announcement = queueTaskReport(rig);
  const cut = await interruptReport(rig, announcement);
  await rig.respond(LOTGH_INQUIRY, LOTGH_ANSWER);
  assert.equal(stored(rig, announcement).status, 'pending');
  assert.deepEqual(rig.outbox.listPending(), [cut]);
  assert.deepEqual(rig.outbox.listPartialNotes(), []);
});

test('S6.1b 带来源早段待播公告不因 20-bigram 单项原样回答被核销', async (t) => {
  const rig = makeLive(t);
  const announcement = queueTaskReport(rig);
  const cut = await interruptReport(rig, announcement);
  assert.equal(foregroundCoveredReport(LOTGH_SECOND, LOTGH_REPORT), true);

  await rig.respond(LOTGH_INQUIRY, LOTGH_SECOND);
  assert.equal(stored(rig, announcement).status, 'pending');
  assert.deepEqual(rig.outbox.listPending(), [cut]);
});

test('S6.1d DialogRuntime 自然收尾后触发追问续播并在静音窗后播出剩余正文', async (t) => {
  const clock = new VirtualClock();
  const rig = makeLive(t);
  const announcement = queueTaskReport(rig);
  const cut = await interruptReport(rig, announcement, true);
  assert.equal(cut.status, 'partially_delivered');

  let dialog!: DialogRuntime;
  const settled: string[] = [];
  const resumedReports: BackgroundTaskReport[] = [];
  const played: string[] = [];
  rig.orch.setTaskReporter((report) => {
    resumedReports.push(report);
    dialog.enqueueAnnounce({
      taskId: report.taskId,
      ...(report.attemptId === undefined ? {} : { attemptId: report.attemptId }),
      ...(report.announceId === undefined ? {} : { announceId: report.announceId }),
      ...(report.sourceRefs === undefined ? {} : { sourceRefs: report.sourceRefs }),
      speech: report.verbatim ?? report.summary,
      query: report.query,
    });
  });
  dialog = makeDialog(t, clock, {
    engine: rig.engine,
    onForegroundTurnSettled: ({ text }) => {
      settled.push(text);
      rig.orch.resumeAfterInquiry();
    },
    speakAnnounce: async (item) => {
      played.push(item.speech);
      return rig.orch.speakBackgroundReport(item, async (answer) => ({
        spokenBytes: 48_000,
        spokenMs: 1_000,
        totalMs: 1_000,
        interrupted: false,
        transcript: answer.transcript(),
      }));
    },
    cancelAnnounce: () => rig.orch.cancelBackgroundSpeech(),
    pauseAnnounce: () => rig.orch.pauseBackgroundSpeech(),
  });
  rig.setSpoken(LOTGH_ANSWER);

  const effects = dialog.dispatch({ type: 'utterance', text: LOTGH_INQUIRY });
  await clock.runUntil(100);
  assert.deepEqual(settled, [LOTGH_INQUIRY], JSON.stringify({
    effects, phase: dialog.core.phase, state: dialog.core.fsm.state, idle: dialog.idle,
  }));
  assert.equal(stored(rig, announcement).status, 'pending');
  assert.deepEqual(stored(rig, announcement).attempts.at(-1)?.outcome, {
    kind: 'resumed', reason: 'inquiry_resume',
  });
  assert.deepEqual(resumedReports.map(({ summary, verbatim }) => verbatim ?? summary), [LOTGH_REMAINING]);
  assert.deepEqual(played, []);

  await clock.runUntil(ANNOUNCE_QUIET_MS - 1);
  assert.deepEqual(played, []);
  await clock.runUntil(ANNOUNCE_QUIET_MS);
  assert.deepEqual(played, [LOTGH_REMAINING]);
  assert.equal(stored(rig, announcement).status, 'delivered');
});

test('S6.1f 追问先收尾时挂起自动续播，早段重试耗尽落盘后迁回待播', async (t) => {
  const rig = makeLive(t);
  const announcement = queueTaskReport(rig, 0);
  rig.reports.length = 0;
  const playback = deferred<{
    readonly interrupted: true;
    readonly transcript: string;
    readonly spokenBytes: number;
    readonly spokenMs: number;
    readonly totalMs: number;
  }>();
  const started = deferred<void>();
  const speaking = rig.orch.speakBackgroundReport(spokenItem(announcement), async () => {
    started.resolve(undefined);
    return playback.promise;
  });

  await started.promise;
  assert.equal(stored(rig, announcement).status, 'pending');
  assert.equal(rig.orch.resumeAfterInquiry(), null);
  playback.resolve({
    interrupted: true, transcript: LOTGH_REPORT, spokenBytes: 336_000, spokenMs: 7_000, totalMs: 30_000,
  });
  await speaking;

  const resumed = stored(rig, announcement);
  assert.equal(resumed.status, 'pending');
  assert.equal(resumed.remainingText, LOTGH_REMAINING);
  assert.deepEqual(resumed.attempts.at(-1)?.outcome, { kind: 'resumed', reason: 'inquiry_resume' });
  assert.deepEqual(rig.reports.map(({ summary, verbatim }) => verbatim ?? summary), [LOTGH_REMAINING]);
});

test('S6.1f 自动续播挂起期间显式暂停会清除挂起并保留部分投递', async (t) => {
  const rig = makeLive(t);
  const announcement = queueTaskReport(rig, 0);
  rig.reports.length = 0;
  const playback = deferred<{
    readonly interrupted: true;
    readonly transcript: string;
    readonly spokenBytes: number;
    readonly spokenMs: number;
    readonly totalMs: number;
  }>();
  const started = deferred<void>();
  const speaking = rig.orch.speakBackgroundReport(spokenItem(announcement), async () => {
    started.resolve(undefined);
    return playback.promise;
  });

  await started.promise;
  assert.equal(rig.orch.resumeAfterInquiry(), null);
  rig.orch.pauseBackgroundSpeech();
  playback.resolve({
    interrupted: true, transcript: LOTGH_REPORT, spokenBytes: 336_000, spokenMs: 7_000, totalMs: 30_000,
  });
  await speaking;

  const paused = stored(rig, announcement);
  assert.equal(paused.status, 'partially_delivered');
  assert.equal(paused.remainingText, LOTGH_REMAINING);
  assert.deepEqual(paused.attempts.at(-1)?.outcome, {
    kind: 'interrupted', progress: 'early', spokenText: LOTGH_REPORT,
    remainingText: LOTGH_REMAINING, explicitPause: true,
  });
  assert.deepEqual(rig.reports, []);
});

function makeFallback(t: TestContext, speakAudio: boolean) {
  const clock = new VirtualClock(100_000);
  const ledger = new InMemoryBackgroundTaskLedgerV2({ now: () => clock.now() });
  const orch = new LiveOrchestrator({
    ledger, now: () => clock.now(),
    inner: { name: 'r6-fallback', async reply() { return { text: LOTGH_REMAINING, speech: LOTGH_REMAINING }; } },
  });
  t.after(() => orch.dispose());
  const lane: LiveAudioLane = {
    willServe: () => false,
    claim: () => null,
    discard: () => {},
    canSpeakBackground: () => false,
    enqueueSpeech: () => speakAudio ? audioAnswer(LOTGH_REMAINING) : silentAudioAnswer(LOTGH_REMAINING),
  };
  orch.attachAudioLane(lane);
  const announcement = ledger.outbox.enqueue({ payload: { speech: LOTGH_REPORT, query: LOTGH_QUERY } });
  const cut = ledger.outbox.recordAttempt(announcement.announceId, {
    kind: 'interrupted', progress: 'early', spokenText: LOTGH_FIRST, remainingText: LOTGH_REMAINING,
  });
  assert.equal(cut.status, 'pending');
  const engine = orch.toEngine();
  return {
    announcement, outbox: ledger.outbox, clock,
    async respond(): Promise<EngineEvent[]> {
      const events: EngineEvent[] = [];
      for await (const event of engine.respond({
        text: LOTGH_INQUIRY,
        no: asTurnNo(1), baseCommitSeq: asCommitSeq(0), startedAtMs: clock.now(),
      hasImage: true, image: { mime: 'image/png', bytes: Buffer.from('aW1hZ2U=', 'base64') },
      }, new AbortController().signal)) events.push(event);
      await clock.drain();
      return events;
    },
  };
}

for (const [label, speakAudio, expectedStatus] of [
  ['零音频', false, 'pending'],
  ['真实音频', true, 'delivered'],
] as const) {
  test(`S6.1e fallbackDsh ${label}${speakAudio ? '仍可核销完整剩余正文' : '不得用文本核销待播公告'}`, async (t) => {
    const rig = makeFallback(t, speakAudio);
    const events = await rig.respond();
    const done = events.find((event) => event.type === 'done');
    assert.ok(done && done.type === 'done');
    assert.equal(done.speech, LOTGH_REMAINING);
    assert.equal(events.filter((event) => event.type === 'audio').reduce(
      (total, event) => total + event.pcm.byteLength, 0,
    ) > 0, speakAudio);
    assert.equal(rig.outbox.get(rig.announcement.announceId)?.status, expectedStatus);
  });
}

for (const [label, inquiry, answer, covered] of [
  ['只答第二项', LOTGH_INQUIRY, LOTGH_SECOND, false],
  ['完整代播', '刚才剩下四项都是什么？', LOTGH_REMAINING, true],
] as const) {
  test(`S6.1d 无来源待播公告带剩余正文时的核销对照（${label}）`, async (t) => {
    const rig = makeLive(t);
    const announcement = rig.outbox.enqueue({ payload: { speech: LOTGH_REPORT, query: LOTGH_QUERY } });
    const cut = await interruptReport(rig, announcement);
    assert.deepEqual(cut.sourceRefs, []);
    assert.deepEqual(rig.outbox.listPartialNotes(), []);
    await rig.respond(inquiry, answer);
    if (covered) {
      const saved = stored(rig, announcement);
      assert.equal(saved.status, 'delivered');
      assert.deepEqual(saved.attempts.at(-1)?.outcome, { kind: 'covered_foreground', reason: 'foreground_covered' });
      assert.deepEqual(rig.outbox.listPending(), []);
    } else {
      assert.equal(stored(rig, announcement).status, 'pending');
      assert.deepEqual(rig.outbox.listPending(), [cut]);
    }
  });
}

test('S6.1d 守护无来源整份公告仍可由浓缩报告核销', async (t) => {
  const rig = makeLive(t);
  const announcement = rig.outbox.enqueue({ payload: { speech: LONG_REPORT } });
  assert.equal(announcement.remainingText, undefined);
  await rig.respond('刚才北之战那份报告说了什么？', LONG_REPORT_RECAP);
  const saved = stored(rig, announcement);
  assert.equal(saved.status, 'delivered');
  assert.deepEqual(saved.attempts.at(-1)?.outcome, { kind: 'covered_foreground', reason: 'foreground_covered' });
});

function residue(fullText: string, transcript: string) {
  return computeSpeechResidue({ fullText, transcript, spokenBytes: 960_000, spokenMs: 20_000 });
}

test('S6.2a 含逗号的短冒号导语，已听完首项正文便只保留第二项', () => {
  const result = residue('按顺序核对，五项都能对上：' + SW_FIRST + SW_SECOND, SW_FIRST);
  assert.equal(result.coveredSentenceCount, 1);
  assert.equal(result.remainingText, SW_SECOND);
});

test('S6.2a 恰好 18 码点的含逗号导语不稀释简短首项正文的覆盖', () => {
  const lead = '按原始清单顺序逐一核对，五项都能对上';
  const body = '老版声优是小林清志。';
  const result = residue(lead + '：' + body + SW_SECOND, body);
  assert.equal(result.coveredSentenceCount, 1);
  assert.equal(result.remainingText, SW_SECOND);
});

test('S6.2b/c 混合事实导语句不因后续事实命中而跳过', () => {
  const fullText = '核对发现北京海拔105米，结果如下。' + LOTGH_FIRST;
  const result = residue(fullText, LOTGH_FIRST);
  assert.equal(result.coveredSentenceCount, 0);
  assert.equal(result.remainingText, fullText);
});

test('S6.2b/c 单字第 1 句没有二元组证据时不跳过泛化列表导语', () => {
  const fullText = '查询结果如下。甲。乙丙丁。';
  const result = residue(fullText, '甲。');
  assert.equal(result.coveredSentenceCount, 0);
  assert.equal(result.remainingText, fullText);
});

test('S6.2b lotgh-7 的改写开场后听完第一项，剩余正文从费沙陷落起', () => {
  const result = residue(
    LOTGH_LEAD + LOTGH_REPORT,
    '哥，结果出来了。老版和新版动画里，鲁宾斯基的声优分别是小林清志和手冢秀彰。',
  );
  assert.equal(result.coveredSentenceCount, 2);
  assert.equal(result.remainingText, LOTGH_REMAINING);
});

const WINDOW_PREFIX = '这段录音还在试麦声音有点断断续续';

test('S6.2b 首项正文的首个命中距窗口开头 16 码点仍可消费', () => {
  const result = residue(LOTGH_LEAD + LOTGH_REPORT, WINDOW_PREFIX + '。' + LOTGH_FIRST);
  assert.equal(result.coveredSentenceCount, 2);
  assert.equal(result.remainingText, LOTGH_REMAINING);
});

const LATER_FACT = '老版动画声优是小林清志。';
for (const [label, fullText, transcript] of [
  ['首句是数字事实', '北京海拔105米。' + LOTGH_FIRST, LOTGH_FIRST],
  ['首句是带序号的具体事实', '第一点，老版动画声优是小林清志。' + LOTGH_SECOND, LOTGH_SECOND],
  ['第 1 句起点距窗口开头超过 16 码点', LOTGH_LEAD + LOTGH_REPORT, WINDOW_PREFIX + '呢。' + LOTGH_FIRST],
  ['第 1 句的部分命中被更晚句压制', LOTGH_LEAD + '老版动画声优是小林清志，录音保存在馆藏里。' + LATER_FACT, LATER_FACT],
] as const) {
  test(`S6.2c 守护${label}时保留首句`, () => {
    const result = residue(fullText, transcript);
    assert.equal(result.effectiveHeardTranscript, transcript);
    assert.equal(result.coveredSentenceCount, 0);
    assert.equal(result.remainingText, fullText);
  });
}

const ASR_TEXT = '阿索卡在哪儿帮丘巴卡翻译过伍基语？';
const TURN = { ticket: { no: asTurnNo(7), gen: asTurnGen(3), baseCommitSeq: asCommitSeq(21) } };
const RAW_ASYNC: AskResult = {
  text: '[ASYNC]', sessionId: 'voice-main', usage: null, durationMs: 1, resumed: true, toolReceipts: [],
};
const DISPATCHES = [{ targetId: 'research-child', childId: 'child-1', kind: 'continuable_subagent' }] as const;

function makeVoice(t: TestContext, ...results: AskResult[]) {
  const session = new DshSession({ workDir: '.' });
  const remaining = [...results];
  const ask = t.mock.method(session, 'ask', async (..._args: Parameters<DshSession['ask']>): Promise<AskResult> => {
    const result = remaining.shift();
    assert.ok(result, '后台调用次数超过本轮允许次数');
    return result;
  });
  const agent = new VoiceAgent(session);
  t.after(() => { agent.dispose(); session.stop(); });
  return { agent, ask };
}

test('S6.3a/b 裸异步标记触发一次纠正，重用原轮次票据并返回重试派发的目标', async (t) => {
  const { agent, ask } = makeVoice(
    t, { ...RAW_ASYNC, text: '[开心][ASYNC]', detached: false },
    { ...RAW_ASYNC, text: '[开心][ASYNC]', asyncTargetId: 'research-job', asyncKind: 'job' },
  );
  const image: ImageAttachment = { mimeType: 'image/png', data: 'aW1hZ2U=' };
  const reply = await agent.reply(ASR_TEXT, image, undefined, TURN);
  assert.equal(ask.mock.callCount(), 2);
  assert.equal(ask.mock.calls[0]?.arguments[1], image);
  const [prompt, retryImage, retryTurn] = ask.mock.calls[1]!.arguments;
  assert.equal(retryImage, undefined);
  assert.deepEqual(retryTurn, TURN);
  assert.ok(prompt.includes(ASR_TEXT));
  assert.match(prompt, /\[ASYNC\]/iu);
  assert.match(prompt, /(?:没有|未|没).{0,24}(?:工具|subagent)/isu);
  assert.match(prompt, /(?:调用|派发|使用).{0,24}subagent/isu);
  assert.match(prompt, /ID|标识|编号/iu);
  assert.match(prompt, /直接.{0,14}(?:答复|回答|答|结果|正文)/su);
  assert.equal(reply.asyncDispatched, true);
  assert.equal(reply.asyncTargetId, 'research-job');
  assert.equal(reply.asyncKind, 'job');
  assert.equal(reply.emotion, 'happy');
  assert.equal(reply.text, '');
  assert.equal(reply.speech, '');
});

test('S6.3c 纠正轮直接回答时清洗成同步语音', async (t) => {
  const speech = '阿索卡在瓦斯卡星帮丘巴卡翻译过伍基语。';
  const { agent, ask } = makeVoice(t, RAW_ASYNC, { ...RAW_ASYNC, text: `[开心] **${speech}**` });
  const reply = await agent.reply(ASR_TEXT, undefined, undefined, TURN);
  assert.equal(ask.mock.callCount(), 2);
  assert.equal(reply.speech, speech);
  assert.equal(reply.emotion, 'happy');
  assert.notEqual(reply.asyncDispatched, true);
});

test('S6.3c 纠正轮仍裸异步时最多询问两次并静默结束', async (t) => {
  const { agent, ask } = makeVoice(t, RAW_ASYNC, { ...RAW_ASYNC, text: '[开心][ASYNC]' });
  const reply = await agent.reply(ASR_TEXT, undefined, undefined, TURN);
  assert.equal(ask.mock.callCount(), 2);
  assert.deepEqual({
    text: reply.text, speech: reply.speech, asyncDispatched: reply.asyncDispatched,
    path: reply.path, emotion: reply.emotion, toolReceipts: reply.toolReceipts,
  }, { text: '', speech: '', asyncDispatched: true, path: 'dsh', emotion: 'happy', toolReceipts: [] });
  assert.equal(reply.asyncTargetId, undefined);
  assert.equal(reply.asyncChildId, undefined);
  assert.equal(reply.asyncDispatches, undefined);
});

for (const [label, text, message, metadata] of [
  ['畸形信封', '【TASK_RESULT】\ntaskId=missing-fields', '任务结果信封不合法', { asyncTargetId: 'research-job' }],
  ['非 detached 空正文', '[开心] ', '清洗后没有可朗读的内容', { asyncDispatches: DISPATCHES }],
] as const) {
  test(`S6.3c 纠正轮遇到${label}按原口径抛错并附带观测目标`, async (t) => {
    const { agent, ask } = makeVoice(t, RAW_ASYNC, { ...RAW_ASYNC, text, ...metadata });
    await assert.rejects(agent.reply(ASR_TEXT, undefined, undefined, TURN), { message, ...metadata });
    assert.equal(ask.mock.callCount(), 2);
  });
}

for (const [label, text, message] of [
  ['畸形信封', '【TASK_RESULT】\ntaskId=missing-fields', '任务结果信封不合法'],
  ['非 detached 空正文', '[开心] ', '清洗后没有可朗读的内容'],
] as const) {
  test(`S6.3c 纠正轮${label}异常保留仅有的 asyncChildId`, async (t) => {
    const metadata = { asyncChildId: 'child-only-1' };
    const { agent, ask } = makeVoice(t, RAW_ASYNC, { ...RAW_ASYNC, text, ...metadata });
    await assert.rejects(agent.reply(ASR_TEXT, undefined, undefined, TURN), (error: unknown) => {
      assert.ok(error instanceof Error);
      assert.equal(error.message, message);
      assert.equal((error as Error & { asyncChildId?: string }).asyncChildId, 'child-only-1');
      return true;
    });
    assert.equal(ask.mock.callCount(), 2);
  });
}

const NO_RETRY_CASES: ReadonlyArray<readonly [string, Partial<AskResult>]> = [
  ['非空工具回执', { toolReceipts: [{ name: 'read_file', resultObserved: true }] }],
  ['宿主目标 ID', { asyncTargetId: 'research-job' }],
  ['子会话 ID', { asyncChildId: 'child-1' }],
  ['宿主派发列表', { asyncDispatches: DISPATCHES }],
  ['放手标记', { detached: true }],
];

for (const [label, evidence] of NO_RETRY_CASES) {
  test(`S6.3d 守护首轮带${label}的异步标记只询问一次`, async (t) => {
    const { agent, ask } = makeVoice(t, { ...RAW_ASYNC, ...evidence });
    const reply = await agent.reply(ASR_TEXT, undefined, undefined, TURN);
    assert.equal(ask.mock.callCount(), 1);
    assert.equal(reply.asyncDispatched, true);
    assert.equal(reply.speech, '');
    for (const [key, value] of Object.entries(evidence)) {
      assert.deepEqual(reply[key as keyof AskResult], value, key);
    }
  });
}
