import assert from 'node:assert/strict';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test, type TestContext } from 'node:test';

import { VoiceAgent } from '../src/agent.ts';
import { asTurnGen, asTurnNo } from '../src/causal.ts';
import { classifyStopRequest, isCancelRequest, isPauseRequest, isProgressInquiry, isResumeRequest, type StopIntent } from '../src/turn-router.ts';
import { DshSession } from '../src/session.ts';
import { TurnRouter } from '../src/session/turn-router.ts';
import type { AskResult, JsonRpcNotice } from '../src/session/types.ts';
import type { AnnounceMeta } from '../src/providers.ts';

const MAIN_SESSION = 'r10-main-session';

interface Announcement {
  readonly speech: string;
  readonly emotion: string | undefined;
  readonly meta: AnnounceMeta | undefined;
}

interface SessionHarness {
  readonly session: DshSession;
  readonly voiceAgent: VoiceAgent;
  readonly announcements: Announcement[];
  readonly internal: {
    openSessionId: string | null;
    handleLine(note: JsonRpcNotice): void;
    router: { view(): { assistantText: string } };
  };
}

async function createHarness(t: TestContext): Promise<SessionHarness> {
  const directory = await mkdtemp(join(tmpdir(), 'slice-r10-'));
  t.after(() => rm(directory, { recursive: true, force: true }));

  const session = new DshSession({
    workDir: directory,
    sessionFile: join(directory, 'session.json'),
    log: () => {},
  });
  const voiceAgent = new VoiceAgent(session, () => {}, null);
  const announcements: Announcement[] = [];
  voiceAgent.setAnnouncer((speech, emotion, meta) => {
    announcements.push({ speech, emotion, meta });
  });

  const internal = session as unknown as SessionHarness['internal'];
  internal.openSessionId = MAIN_SESSION;
  t.after(() => {
    voiceAgent.dispose();
    session.stop();
  });

  return { session, voiceAgent, announcements, internal };
}

function status(session: DshSession, value: string): void {
  (session as unknown as { handleLine(note: JsonRpcNotice): void }).handleLine({
    method: 'session.status',
    params: { sessionId: MAIN_SESSION, status: value },
  });
}

function event(session: DshSession, seq: number, type: string, data: Record<string, unknown>): void {
  (session as unknown as { handleLine(note: JsonRpcNotice): void }).handleLine({
    method: 'session.event',
    params: { sessionId: MAIN_SESSION, event: { seq, type, data } },
  });
}

function spontaneousRound(
  harness: SessionHarness,
  seq: number,
  messages: readonly string[],
  afterMessages?: () => void,
): void {
  status(harness.session, 'running');
  event(harness.session, seq, 'turn/start', { turn: seq });
  messages.forEach((text, index) => {
    event(harness.session, seq + index + 1, 'assistant/message', {
      turn: seq,
      message: { content: [{ type: 'text', text }] },
    });
  });
  afterMessages?.();
  event(harness.session, seq + messages.length + 1, 'turn/end', {
    turn: seq,
    reason: { kind: 'completed' },
  });
  status(harness.session, 'idle');
}

function envelope(taskId: string, attemptId: string, childId: string, body: string): string {
  return [
    '【TASK_RESULT】',
    'taskId=' + taskId,
    'attemptId=' + attemptId,
    'childId=' + childId,
    'body=' + body,
  ].join('\n');
}

function askResult(text: string): AskResult {
  return {
    text,
    sessionId: MAIN_SESSION,
    usage: null,
    durationMs: 1,
    resumed: true,
  };
}

async function replyWith(harness: SessionHarness, text: string) {
  harness.session.ask = async () => askResult(text);
  return harness.voiceAgent.reply('核对一下资料');
}

function occurrences(text: string, fragment: string): number {
  return text.split(fragment).length - 1;
}

test('S10.1a 单步自发信封保留原始文本并透传身份，前台异步覆盖语义不变', async (t) => {
  for (const ending of ['[ASYNC]', '  \n\t  ']) {
    const harness = await createHarness(t);
    const rawEnvelope = envelope(
      'task-single-step',
      'attempt-single-step',
      'child-single-step',
      '[开心]后台核对已经完成。',
    ).replace(/\n/gu, '\r\n');
    let assistantTextAfterEnding = '';

    spontaneousRound(harness, ending === '[ASYNC]' ? 10 : 30, [rawEnvelope, ending], () => {
      assistantTextAfterEnding = harness.internal.router.view().assistantText;
    });

    assert.equal(assistantTextAfterEnding, rawEnvelope, '单步信封在空白或异步尾消息后必须逐字保留');
    assert.equal(harness.announcements.length, 1);
    assert.equal(harness.announcements[0]?.speech, '后台核对已经完成。');
    assert.equal(harness.announcements[0]?.emotion, 'happy');
    assert.deepEqual(
      {
        taskId: harness.announcements[0]?.meta?.taskId,
        attemptId: harness.announcements[0]?.meta?.attemptId,
        childId: harness.announcements[0]?.meta?.childId,
      },
      {
        taskId: 'task-single-step',
        attemptId: 'attempt-single-step',
        childId: 'child-single-step',
      },
    );
  }

  const foreground = new TurnRouter();
  void foreground.armForeground({ no: asTurnNo(1), gen: asTurnGen(1) }, '帮我查一下');
  foreground.noteTurnStart(1, 1);
  assert.equal(foreground.acceptAssistantText({ turn: 1 }, '先发出的正文'), true);
  assert.equal(foreground.view().spontaneous.isActive, false);
  assert.equal(foreground.acceptAssistantText({ turn: 1 }, '后发出的替换正文'), true);
  assert.equal(foreground.view().assistantText, '后发出的替换正文', '非自发前台轮的实质正文保持覆盖语义');
  assert.equal(foreground.acceptAssistantText({ turn: 1 }, '[ASYNC]'), true);
  assert.equal(foreground.view().assistantText, '[ASYNC]');
});

test('S10.1b 自发多步合并互补正文并剥除多个尾随信封', async (t) => {
  const harness = await createHarness(t);
  const stepOne = [
    '[平静] 大神樱的铜像位于希望峰学园。',
    '',
    envelope('task-one-a', 'attempt-one-a', 'child-one-a', '铜像位置已核实。'),
    '',
    envelope('task-one-b', 'attempt-one-b', 'child-one-b', '铜像资料来源已复核。'),
  ].join('\n');
  const stepTwoBody = '手机十周年版于2020年8月20日上线，首发地区资料也已核实。';
  const stepTwo = [
    '手机十周年版于2020年8月20日上线。',
    '',
    envelope('task-two', 'attempt-two', 'child-two', stepTwoBody),
  ].join('\n');

  spontaneousRound(harness, 50, [stepOne, stepTwo]);

  assert.equal(harness.announcements.length, 1);
  const announcement = harness.announcements[0]!;
  assert.ok(announcement.speech.includes('大神樱'), announcement.speech);
  assert.ok(announcement.speech.includes('手机十周年版'), announcement.speech);
  assert.ok(announcement.speech.includes('首发地区资料也已核实'), announcement.speech);
  for (const leaked of ['【TASK_RESULT】', 'taskId=', 'attemptId=', 'childId=']) {
    assert.equal(announcement.speech.includes(leaked), false, leaked + ' 不得进入最终播报');
  }
  assert.equal(announcement.speech.includes('[平静]'), false, '情绪标签不进入播报正文');
  assert.equal(announcement.emotion, 'calm', '合并后仍保留唯一的首步情绪');
  assert.equal(occurrences(announcement.speech, '大神樱'), 1);
});

test('S10.1b voice_report 结构化汇报锁定五项考据与原意头', async (t) => {
  const points = [
    '作品的世界观设定于战后。',
    '角色的日语配音由甲演员负责。',
    '动画版首播于2003年。',
    '第二季共十二集。',
    '主题曲由乙乐队演唱。',
  ];
  const canonicalUser = '请核对作品的五项考据';
  const canonical = '[原意: ' + canonicalUser + ']';
  const harness = await createHarness(t);
  const report = { kind: 'voice_report', ok: true, items: points, canonical_user: canonicalUser };

  status(harness.session, 'running');
  event(harness.session, 70, 'turn/start', { turn: 70 });
  event(harness.session, 71, 'tool/call', {
    turn: 70,
    callId: 'r10-voice-report',
    name: 'voice_report',
    arguments: { items: points, canonical_user: canonicalUser },
  });
  event(harness.session, 72, 'tool/result', {
    turn: 70,
    callId: 'r10-voice-report',
    isError: false,
    meta: report,
    message: {
      toolCallId: 'r10-voice-report',
      content: [{ type: 'text', text: JSON.stringify(report) }],
    },
  });
  event(harness.session, 73, 'assistant/message', {
    turn: 70,
    message: { content: [{ type: 'text', text: '[平静] 结果已在上一轮报过，无新增结论。' }] },
  });
  const lockedText = harness.internal.router.view().assistantText;
  event(harness.session, 74, 'turn/end', { turn: 70, reason: { kind: 'completed' } });
  status(harness.session, 'idle');

  assert.equal(lockedText, canonical + '\n' + points.join('\n'));
  assert.equal(harness.announcements.length, 1);
  const speech = harness.announcements[0]?.speech ?? '';
  assert.equal(speech, canonical + '\n' + points.join('\n'));
  for (const point of points) assert.ok(speech.includes(point), '遗漏考据「' + point + '」');
  assert.equal(speech.includes('结果已在上一轮报过'), false);
  assert.equal(speech.includes('无新增结论'), false);
});

test('S10.1b 自发轮对包含正文去重并在扩展时保留原意与首步情绪', async (t) => {
  const base = '贾巴沃克五座小岛';
  const duplicateCases = [
    [base + '，其中岛屿分布在热带群岛舞台。', base, base + '，其中岛屿分布在热带群岛舞台。'],
    [base + '。', base + '。', base + '。'],
  ] as const;

  let seq = 100;
  for (const [stepOne, stepTwo, expected] of duplicateCases) {
    const harness = await createHarness(t);
    spontaneousRound(harness, seq, [stepOne, stepTwo]);
    seq += 10;
    const speech = harness.announcements[0]?.speech ?? '';
    assert.ok(speech.includes(expected), speech);
    assert.equal(occurrences(speech, base), 1, '包含或相同的两步正文只能播报一次');
  }

  const expandedHarness = await createHarness(t);
  const canonical = '[原意: 请核实贾巴沃克与配音资料]';
  const expanded = base + '；黑白美的日语配音由贵家堂子负责。';
  const stepOne = '[开心]' + canonical + '\n' + base;
  const stepTwo = [
    base,
    '',
    envelope('task-expanded', 'attempt-expanded', 'child-expanded', expanded),
  ].join('\n');

  spontaneousRound(expandedHarness, 130, [stepOne, stepTwo]);

  const announcement = expandedHarness.announcements[0]!;
  assert.ok(announcement.speech.startsWith(canonical + '\n'), announcement.speech);
  assert.ok(announcement.speech.includes('黑白美的日语配音由贵家堂子负责'), announcement.speech);
  assert.equal(occurrences(announcement.speech, base), 1);
  assert.equal(announcement.emotion, 'happy');
  assert.equal(announcement.speech.includes('[开心]'), false);
});

test('S10.1b 自发轮忽略畸形第二步并保留合法首步', async (t) => {
  const firstStep = '[原意: 请保留已核实结论]\n已核实的正文结论。';
  const malformedSecondSteps = [
    '【TASK_RESULT】\ntaskId=bad-top\nattemptId=\nchildId=child-bad\nbody=损坏头不得播出',
    '【TASK_RESULT】\ntaskId=bad-empty-child\nattemptId=att-1\nchildId=\nbody=空childId不得绕过校验',
    '普通提示\n\ntaskId=bad-bare\nattemptId=\nchildId=child-bad\nbody=损坏裸头不得播出',
    '普通提示\n\ntaskId=bad-bare\nattemptId=\nbody=损坏裸头\n\n' + envelope('t-ok', 'a-ok', 'c-ok', '尾随块不得洗白畸形裸头'),
  ];

  let seq = 150;
  for (const malformed of malformedSecondSteps) {
    const harness = await createHarness(t);
    spontaneousRound(harness, seq, [firstStep, malformed]);
    seq += 10;
    assert.equal(harness.announcements.length, 1);
    assert.equal(harness.announcements[0]?.speech, firstStep);
    for (const leaked of ['TASK_RESULT', 'taskId=', 'attemptId=', 'childId=']) {
      assert.equal(harness.announcements[0]?.speech.includes(leaked), false);
    }
  }

});

test('S10.1b 畸形顶层首步信封原样保留并由 VoiceAgent 播报口 fail-closed', async (t) => {
  for (const malformedFirst of [
    '【TASK_RESULT】\ntaskId=bad-first\nattemptId=\nchildId=child-bad\nbody=首步信封损坏',
    '【TASK_RESULT】\ntaskId=bad-first-child\nattemptId=att-1\nchildId=\nbody=空childId首步损坏',
  ]) {
    const failClosedHarness = await createHarness(t);
    let capturedAssistantText = '';
    spontaneousRound(
      failClosedHarness,
      180,
      [malformedFirst, '后续普通正文也不能覆盖畸形首步。'],
      () => { capturedAssistantText = failClosedHarness.internal.router.view().assistantText; },
    );
    assert.equal(capturedAssistantText, malformedFirst, '畸形首步必须原样保留供下游 fail-closed 拒收');
    assert.deepEqual(failClosedHarness.announcements, [], '畸形顶层首步必须由 VoiceAgent 丢弃');
  }
});

test('S10.1b 重复合法顶层信封保留身份且互补头在扩展时合并', async (t) => {
  const dupHarness = await createHarness(t);
  const rawEnvelope = envelope('task-dup', 'attempt-dup', 'child-dup', '[平静]重复到达的结论。');
  spontaneousRound(dupHarness, 190, [rawEnvelope, rawEnvelope]);
  assert.equal(dupHarness.announcements.length, 1);
  assert.equal(dupHarness.announcements[0]?.speech, '重复到达的结论。');
  assert.equal(dupHarness.announcements[0]?.meta?.taskId, 'task-dup');
  assert.equal(dupHarness.announcements[0]?.meta?.attemptId, 'attempt-dup');
  assert.equal(dupHarness.announcements[0]?.meta?.childId, 'child-dup');

  const headerHarness = await createHarness(t);
  const canonical = '[原意: 核对两项资料]';
  spontaneousRound(headerHarness, 195, [
    '[开心] 贾巴沃克共五座小岛。',
    canonical + '\n贾巴沃克共五座小岛；黑白美由贵家堂子配音。',
  ]);
  assert.equal(headerHarness.announcements.length, 1);
  assert.equal(headerHarness.announcements[0]?.emotion, 'happy');
  assert.ok(headerHarness.announcements[0]?.speech.startsWith(canonical + '\n'));
  assert.ok(headerHarness.announcements[0]?.speech.includes('黑白美由贵家堂子配音'));
  assert.equal(occurrences(headerHarness.announcements[0]?.speech ?? '', '贾巴沃克共五座小岛'), 1);

  // 不同账本身份的严格顶层信封不剥离归属头，防止离线 VoiceAgent 误写成无 sourceRefs 的普通播报
  const strictCollision = await createHarness(t);
  const envA = envelope('task-strict-a', 'attempt-strict-a', 'child-strict-a', '子任务甲结论。');
  const envB = envelope('task-strict-b', 'attempt-strict-b', 'child-strict-b', '子任务乙结论。');
  spontaneousRound(strictCollision, 198, [envA, envB]);
  assert.equal(strictCollision.announcements.length, 1);
  assert.equal(strictCollision.announcements[0]?.meta?.taskId, 'task-strict-a');
  assert.equal(strictCollision.announcements[0]?.meta?.attemptId, 'attempt-strict-a');
  assert.equal(strictCollision.announcements[0]?.meta?.childId, 'child-strict-a');
});

test('S10.2 自发播报与同步 reply 采用严格扩展前文的尾随信封正文', async (t) => {
  const prefix = '[开心] 黑白美的日语配音是贵家堂子。';
  const richerBody = '[平静] 热带群岛舞台共五座小岛（贾巴沃克，规模大于前作）；黑白美的日语配音是贵家堂子。';
  const raw = prefix + '\n\n' + envelope('task-richer', 'attempt-richer', 'child-richer', richerBody);

  const announceHarness = await createHarness(t);
  spontaneousRound(announceHarness, 200, [raw]);
  const announced = announceHarness.announcements[0]!;
  assert.ok(announced.speech.includes('热带群岛舞台共五座小岛'), announced.speech);
  assert.ok(announced.speech.includes('黑白美的日语配音是贵家堂子'), announced.speech);
  assert.equal(occurrences(announced.speech, '黑白美的日语配音是贵家堂子'), 1);
  assert.equal(announced.emotion, 'happy');
  assert.equal(announced.speech.includes('[平静]'), false);
  assert.equal(announced.speech.includes('[开心]'), false);

  const replyHarness = await createHarness(t);
  const reply = await replyWith(replyHarness, raw);
  assert.ok(reply.text.includes('热带群岛舞台共五座小岛'), reply.text);
  assert.ok(reply.speech.includes('黑白美的日语配音是贵家堂子'), reply.speech);
  assert.equal(occurrences(reply.speech, '黑白美的日语配音是贵家堂子'), 1);
  assert.equal(reply.emotion, 'happy');
  for (const leaked of ['【TASK_RESULT】', 'taskId=', 'attemptId=', 'childId=', '[平静]']) {
    assert.equal(reply.text.includes(leaked), false, leaked + ' 不得进入 reply.text');
    assert.equal(reply.speech.includes(leaked), false, leaked + ' 不得进入 reply.speech');
  }
});

test('S10.2 畸形、较短或不包含前文的尾随信封保留前文原文', async (t) => {
  const prefix = '[开心] 黑白美的日语配音是贵家堂子。';
  const cases = [
    {
      name: '畸形尾随信封',
      tail: '【TASK_RESULT】\ntaskId=bad-tail\nattemptId=\nchildId=child-bad\nbody=更长但畸形',
    },
    {
      name: '较短正文',
      tail: envelope('task-short', 'attempt-short', 'child-short', '[平静] 黑白美的日语配音。'),
    },
    {
      name: '不包含前文的正文',
      tail: envelope('task-unrelated', 'attempt-unrelated', 'child-unrelated', '[平静] 热带群岛有五座小岛，贾巴沃克最大。'),
    },
    {
      name: '仅增补标点不算扩展',
      tail: envelope('task-punct-only', 'attempt-punct-only', 'child-punct-only', '[平静] 黑白美的日语配音是贵家堂子！！！'),
    },
  ] as const;

  let seq = 220;
  for (const item of cases) {
    const raw = prefix + '\n\n' + item.tail;
    const announceHarness = await createHarness(t);
    spontaneousRound(announceHarness, seq, [raw]);
    seq += 10;
    assert.equal(announceHarness.announcements.length, 1, item.name);
    assert.equal(announceHarness.announcements[0]?.speech, '黑白美的日语配音是贵家堂子。', item.name);
    assert.equal(announceHarness.announcements[0]?.emotion, 'happy', item.name);

    const replyHarness = await createHarness(t);
    const reply = await replyWith(replyHarness, raw);
    assert.equal(reply.text, prefix, item.name);
    assert.equal(reply.speech, '黑白美的日语配音是贵家堂子。', item.name);
    assert.equal(reply.emotion, 'happy', item.name);
    for (const leaked of ['TASK_RESULT', 'taskId=', 'attemptId=', 'childId=']) {
      assert.equal(reply.text.includes(leaked), false, item.name + ' 不得泄漏 ' + leaked);
      assert.equal(reply.speech.includes(leaked), false, item.name + ' 不得泄漏 ' + leaked);
    }
  }
});

function assertIntent(text: string, expected: StopIntent): void {
  assert.deepEqual(
    {
      intent: classifyStopRequest(text),
      resume: isResumeRequest(text),
      pause: isPauseRequest(text),
      cancel: isCancelRequest(text),
      progressInquiry: isProgressInquiry(text),
    },
    {
      intent: expected,
      resume: expected === 'resume',
      pause: expected === 'pause',
      cancel: expected === 'cancel',
      progressInquiry: false,
    },
    '停控意图必须唯一且不与进度查询重叠：' + text,
  );
}

test('S10.3 软化前缀吸收尾音粒子后识别续播、暂停与取消优先级', () => {
  const resumes = [
    '好啦。继续说吧。',
    '行啦，接着说',
    '好嘞。继续播吧。',
    '可以啦，继续说吧',
    '没事啦，继续说',
    '好了吧，继续说',
    '嗯嗯，好啦，继续说',
  ];
  for (const text of resumes) assertIntent(text, 'resume');

  for (const text of ['行咯，停一下', '行嘞，停一下，继续说', '停咯', '等一下嘞']) assertIntent(text, 'pause');
  for (const text of ['好啦，取消任务', '好啦，算了，继续', '好啦，停一下，取消任务']) assertIntent(text, 'cancel');
  assertIntent('继续说嘞', 'resume');
  assertIntent('接着播咯', 'resume');
  assertIntent('好啦' + '继续'.repeat(7), 'resume');
  assert.equal(isProgressInquiry('查好没？'), true, '进度问句对照必须为真');
});

test('S10.3 单独软化词、实义句与超过十六码点的长句不触发停控', () => {
  for (const text of ['好啦', '行啦', '好嘞', '可以啦', '没事啦', '好了吧', '行咯', '啦', '嘞', '咯']) {
    assertIntent(text, null);
  }
  for (const text of ['好啦，你继续帮我查一下天气', '行啦，恢复出厂设置', '好嘞，帮我查查']) {
    assertIntent(text, null);
  }
  assertIntent('好啦，继续说，请你把剩下的都完整念出来。', null);
  assertIntent('继续'.repeat(9), null);
});
