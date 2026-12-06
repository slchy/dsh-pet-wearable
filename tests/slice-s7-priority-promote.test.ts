import assert from 'node:assert/strict';
import { test } from 'node:test';

import { InMemoryBackgroundTaskLedgerV2 } from '../src/background-task-ledger-v2.ts';
import {
  AnnounceScheduler,
  decideAnnounceFlush,
  type AnnounceItem,
} from '../src/app/announce-scheduler.ts';
import { DialogRuntime } from '../src/app/dialog.ts';
import { silentTts, cannedStt } from '../src/providers.ts';
import type {
  AgentAnnouncer,
  AgentAudioAnswer,
  AgentProvider,
  AnnouncePriorityController,
  AgentReplyView,
  TtsProvider,
} from '../src/providers.ts';
import { resolvePriorityPromoteTarget, isPriorityPromoteRequest } from '../src/priority-promote.ts';
import { buildLivePriorityPrompt } from '../src/persona.ts';
import {
  decideLiveTurn,
  LiveOrchestrator,
  type LiveTurnFacts,
} from '../src/pipelines/live-orchestrator.ts';
import type { LiveAudioLane } from '../src/engines/live-voice-engine.ts';
import type { ActiveTaskCandidate } from '../src/selective-cancel.ts';
import type { DeviceCapabilities, DeviceLink } from '../src/devices/index.ts';
import type { Connection, ConnectionHandlers } from '../src/transport.ts';
import { VoiceConnection } from '../src/voice/connection.ts';
import type { VoiceService, VoiceSessionOptions } from '../src/voice/session-options.ts';
import type { ToolControl } from '../src/tool-control.ts';
import { VirtualClock } from '../src/pet/sim/clock.ts';

const PCM = Buffer.from([1, 2, 3, 4]);

interface Deferred<T> {
  readonly promise: Promise<T>;
  readonly resolve: (value: T) => void;
  readonly reject: (error: Error) => void;
}

function deferred<T>(): Deferred<T> {
  let resolve!: (value: T) => void;
  let reject!: (error: Error) => void;
  const promise = new Promise<T>((done, fail) => {
    resolve = done;
    reject = fail;
  });
  return { promise, resolve, reject };
}

async function advance(clock: VirtualClock, ms: number): Promise<void> {
  await clock.runUntil(clock.now() + ms);
}

async function settle(): Promise<void> {
  for (let i = 0; i < 5; i += 1) {
    await new Promise<void>((resolve) => { setImmediate(resolve); });
  }
}

function item(
  speech: string,
  taskId: string,
  announceId = `announce-${speech}`,
  sourceTaskId = taskId,
): AnnounceItem {
  return {
    speech,
    taskId,
    announceId,
    sourceRefs: [{ taskId: sourceTaskId, attemptId: `attempt-${speech}` }],
  };
}

interface SchedulerRigOptions {
  readonly hold?: boolean;
  readonly maxQueue?: number;
  readonly shouldSkip?: (entry: AnnounceItem) => boolean;
  readonly speak?: (entry: AnnounceItem) => Promise<'spoken' | 'defer' | 'fallback'>;
}

interface SchedulerRig {
  readonly clock: VirtualClock;
  readonly scheduler: AnnounceScheduler;
  readonly spoken: AnnounceItem[];
  readonly spokenAt: number[];
  readonly announceSignals: Array<{ readonly pending: boolean; readonly spoken: boolean }>;
  readonly outcomes: Array<{ readonly item: AnnounceItem; readonly kind: string }>;
  readonly dropped: AnnounceItem[];
}

function makeSchedulerRig(options: SchedulerRigOptions = {}): SchedulerRig {
  const clock = new VirtualClock();
  const spoken: AnnounceItem[] = [];
  const spokenAt: number[] = [];
  const announceSignals: Array<{ readonly pending: boolean; readonly spoken: boolean }> = [];
  const outcomes: Array<{ readonly item: AnnounceItem; readonly kind: string }> = [];
  const dropped: AnnounceItem[] = [];
  const scheduler = new AnnounceScheduler({
    clock,
    presence: false,
    foregroundPhase: () => 'listening',
    isFloorAvailable: () => true,
    onAnnounce: (pending, wasSpoken) => {
      announceSignals.push({ pending, spoken: wasSpoken });
    },
    speakAnnounce: async (entry) => {
      spoken.push(entry);
      spokenAt.push(clock.now());
      return options.speak === undefined ? 'spoken' : options.speak(entry);
    },
    allowTtsFallback: false,
    speakCanned: async () => {},
    emitAnnounceText: () => {},
    shouldSkipAnnounce: options.shouldSkip,
    onAnnounceDropped: (entry) => { dropped.push(entry); },
    onAnnounceOutcome: (entry, outcome) => {
      outcomes.push({ item: entry, kind: outcome.kind });
    },
    maxQueue: options.maxQueue,
    log: () => {},
  });
  if (options.hold === true) scheduler.setHold(true, 'test');
  return { clock, scheduler, spoken, spokenAt, announceSignals, outcomes, dropped };
}

function decisionInput(overrides: Partial<Parameters<typeof decideAnnounceFlush>[0]> = {}) {
  return {
    disposed: false,
    phase: 'queued' as const,
    queueLength: 1,
    hold: false,
    wearGate: 'allow' as const,
    graceRemainingMs: 0,
    foregroundListening: true,
    floorAvailable: true,
    quietRemainingMs: 0,
    backoffRemainingMs: 0,
    ...overrides,
  };
}

test('S7-1 decideAnnounceFlush 在高优先级闸门通过后才暂缓普通队首', () => {
  const deferredDecision = decideAnnounceFlush(decisionInput({
    priorityRemainingMs: 5_000,
    headMatchesPriority: false,
  }));
  assert.deepEqual(deferredDecision, {
    action: 'defer_priority',
    nextPhase: 'deferred',
    retryMs: 5_000,
  });
  assert.deepEqual(decideAnnounceFlush(decisionInput({
    priorityRemainingMs: 5_000,
  })), {
    action: 'defer_priority',
    nextPhase: 'deferred',
    retryMs: 5_000,
  });
  assert.deepEqual(decideAnnounceFlush(decisionInput({
    priorityRemainingMs: 0.25,
    headMatchesPriority: false,
  })), {
    action: 'defer_priority',
    nextPhase: 'deferred',
    retryMs: 1,
  });
  assert.deepEqual(decideAnnounceFlush(decisionInput({
    priorityRemainingMs: 5_000,
    headMatchesPriority: true,
  })), { action: 'start', nextPhase: 'opening_mic' });
  assert.deepEqual(decideAnnounceFlush(decisionInput({
    priorityRemainingMs: 0,
    headMatchesPriority: false,
  })), { action: 'start', nextPhase: 'opening_mic' });
  assert.deepEqual(decideAnnounceFlush(decisionInput({
    priorityRemainingMs: undefined,
    headMatchesPriority: false,
  })), { action: 'start', nextPhase: 'opening_mic' });

  const blockedCases: Array<{
    readonly label: string;
    readonly changes: Partial<Parameters<typeof decideAnnounceFlush>[0]>;
    readonly action: string;
    readonly phase: string;
  }> = [
    { label: 'disposed', changes: { disposed: true }, action: 'noop', phase: 'queued' },
    { label: 'opening mic', changes: { phase: 'opening_mic' }, action: 'noop', phase: 'opening_mic' },
    { label: 'speaking', changes: { phase: 'speaking' }, action: 'noop', phase: 'speaking' },
    { label: 'empty', changes: { queueLength: 0 }, action: 'empty', phase: 'empty' },
    { label: 'hold', changes: { hold: true }, action: 'defer_hold', phase: 'deferred' },
    { label: 'not wearing', changes: { wearGate: 'not_wearing' }, action: 'defer_not_wearing', phase: 'deferred' },
    { label: 'grace', changes: { wearGate: 'grace', graceRemainingMs: 30 }, action: 'defer_grace', phase: 'deferred' },
    { label: 'foreground', changes: { foregroundListening: false }, action: 'wait_foreground', phase: 'queued' },
    { label: 'floor', changes: { floorAvailable: false }, action: 'wait_foreground', phase: 'deferred' },
    { label: 'quiet', changes: { quietRemainingMs: 40 }, action: 'wait_quiet', phase: 'queued' },
    { label: 'backoff', changes: { backoffRemainingMs: 80 }, action: 'wait_backoff', phase: 'deferred' },
  ];
  for (const entry of blockedCases) {
    const actual = decideAnnounceFlush(decisionInput({
      ...entry.changes,
      priorityRemainingMs: 5_000,
      headMatchesPriority: false,
    }));
    assert.equal(actual.action, entry.action, `${entry.label} must outrank priority defer`);
    assert.equal(actual.nextPhase, entry.phase, `${entry.label} keeps its established phase`);
    assert.notEqual(actual.action, 'defer_priority');
  }
});

test('S7-1 未提供优先级字段时保留现有纯决策结果', () => {
  const cases = [
    decisionInput(),
    decisionInput({ hold: true }),
    decisionInput({ quietRemainingMs: 10 }),
    decisionInput({ phase: 'deferred' }),
    decisionInput({ wearGate: 'grace', graceRemainingMs: 75 }),
  ];
  for (const input of cases) {
    const legacy = decideAnnounceFlush(input);
    const explicitDefaults = decideAnnounceFlush({
      ...input,
      priorityRemainingMs: 0,
      headMatchesPriority: false,
    });
    assert.deepEqual(explicitDefaults, legacy);
  }
});

test('S7-1 priority_change：15 秒目标到达前不占麦，目标结束后普通条目按 FIFO 连播', async () => {
  const rig = makeSchedulerRig();
  await advance(rig.clock, 3_000);
  const accepted = rig.scheduler.promote('task-15s');
  await advance(rig.clock, 2_000);
  rig.scheduler.enqueue(item('task-5a', 'task-5a'));
  rig.scheduler.enqueue(item('task-5b', 'task-5b'));
  rig.scheduler.enqueue(item('task-5c', 'task-5c'));
  await advance(rig.clock, 0);

  const atFiveSeconds = {
    speechCount: rig.spoken.length,
    pendingCount: rig.scheduler.pendingCount,
    phase: rig.scheduler.phase,
    occupiedFloor: rig.announceSignals.some((signal) => signal.pending && !signal.spoken),
  };
  await advance(rig.clock, 9_900);
  const beforeTarget = rig.spoken.map((entry) => entry.taskId);
  await advance(rig.clock, 100);
  rig.scheduler.enqueue(item('task-15s', 'task-15s'));
  await advance(rig.clock, 0);

  assert.equal(accepted, true);
  assert.deepEqual(atFiveSeconds, {
    speechCount: 0,
    pendingCount: 3,
    phase: 'deferred',
    occupiedFloor: false,
  });
  assert.deepEqual(beforeTarget, [], 'no ordinary announcement is spoken from 5.0s through 14.9s');
  assert.deepEqual(rig.spoken.map((entry) => entry.taskId), [
    'task-15s', 'task-5a', 'task-5b', 'task-5c',
  ]);
  assert.deepEqual(rig.spokenAt, [15_000, 15_000, 15_000, 15_000]);
});

test('S7-1 队内提升稳定提到队首并保留同任务 1:N 源引用顺序', async () => {
  const rig = makeSchedulerRig({ hold: true });
  rig.scheduler.enqueue(item('a', 'task-a'));
  rig.scheduler.enqueue(item('b', 'task-b'));
  rig.scheduler.enqueue(item('c-1', 'task-c', 'announce-c1'));
  rig.scheduler.enqueue({
    speech: 'c-2',
    announceId: 'announce-c2',
    sourceRefs: [{ taskId: 'task-c', attemptId: 'attempt-c2' }],
  });
  const accepted = rig.scheduler.promote('task-c');
  const pendingAfterPromotion = rig.scheduler.pendingCount;
  rig.scheduler.setHold(false, 'test');
  await advance(rig.clock, 0);

  assert.equal(accepted, true);
  assert.equal(pendingAfterPromotion, 4);
  assert.deepEqual(rig.spoken.map((entry) => entry.speech), ['c-1', 'c-2', 'a', 'b']);
  assert.deepEqual(rig.spoken.map((entry) => entry.sourceRefs?.[0]?.taskId), [
    'task-c', 'task-c', 'task-a', 'task-b',
  ]);
  assert.equal(rig.scheduler.pinnedPriorityTaskId, null, 'a queued target does not leave a blocking pin');
});

test('S7-1 promote never preempts speaking and an in-queue target follows the active sentence', async (t) => {
  for (const targetAlreadyQueued of [true, false]) {
    await t.test(targetAlreadyQueued ? 'target queued' : 'target not yet queued', async () => {
      const first = deferred<'spoken' | 'defer' | 'fallback'>();
      const rig = makeSchedulerRig({
        speak: (entry) => entry.taskId === 'task-a'
          ? first.promise
          : Promise.resolve('spoken'),
      });
      rig.scheduler.enqueue(item('a', 'task-a'));
      await advance(rig.clock, 0);
      assert.equal(rig.scheduler.phase, 'speaking');
      rig.scheduler.enqueue(item('b', 'task-b'));
      if (targetAlreadyQueued) rig.scheduler.enqueue(item('c', 'task-c'));
      await advance(rig.clock, 0);
      const promoted = rig.scheduler.promote('task-c');
      const activeDuringPromotion = rig.spoken.map((entry) => entry.taskId);
      first.resolve('spoken');
      await advance(rig.clock, 0);
      if (!targetAlreadyQueued) {
        const pausedBeforeArrival = rig.spoken.map((entry) => entry.taskId);
        rig.scheduler.enqueue(item('c', 'task-c'));
        await advance(rig.clock, 0);
        assert.deepEqual(pausedBeforeArrival, ['task-a']);
      }

      assert.equal(promoted, true);
      assert.deepEqual(activeDuringPromotion, ['task-a']);
      assert.deepEqual(rig.spoken.map((entry) => entry.taskId), ['task-a', 'task-c', 'task-b']);
    });
  }
});

test('S7-1 活跃目标可确认提升但不会重复播放或清除其正在进行的语句', async () => {
  const first = deferred<'spoken' | 'defer' | 'fallback'>();
  const rig = makeSchedulerRig({
    speak: () => first.promise,
  });
  rig.scheduler.enqueue(item('a', 'task-a'));
  await advance(rig.clock, 0);
  rig.scheduler.promote('task-obsolete-pin');
  const accepted = rig.scheduler.promote('task-a');
  const during = rig.spoken.map((entry) => entry.taskId);
  const pinAfterActiveMatch = rig.scheduler.pinnedPriorityTaskId;
  first.resolve('spoken');
  await advance(rig.clock, 0);

  assert.equal(accepted, true);
  assert.equal(pinAfterActiveMatch, null);
  assert.deepEqual(during, ['task-a']);
  assert.deepEqual(rig.spoken.map((entry) => entry.taskId), ['task-a']);
});

test('S7-1 TTL 到期自动解除普通播报门控', async () => {
  const rig = makeSchedulerRig();
  const accepted = rig.scheduler.promote('task-never', 5_000);
  await advance(rig.clock, 1_000);
  rig.scheduler.enqueue(item('ordinary', 'task-5a'));
  await advance(rig.clock, 3_999);
  const beforeExpiry = rig.spoken.map((entry) => entry.taskId);
  const pinBeforeExpiry = rig.scheduler.pinnedPriorityTaskId;
  await advance(rig.clock, 1);

  assert.equal(accepted, true);
  assert.deepEqual(beforeExpiry, []);
  assert.equal(pinBeforeExpiry, 'task-never');
  assert.equal(rig.scheduler.pinnedPriorityTaskId, null);
  assert.deepEqual(rig.spoken.map((entry) => entry.taskId), ['task-5a']);
  assert.deepEqual(rig.spokenAt, [5_000]);
});

test('S7-1 releasePriority 只放行目标匹配的门控且无参调用释放全部', async (t) => {
  await t.test('非匹配 ID 不放行', async () => {
    const rig = makeSchedulerRig();
    rig.scheduler.promote('task-15s');
    rig.scheduler.enqueue(item('ordinary', 'task-5a'));
    await advance(rig.clock, 0);
    rig.scheduler.releasePriority('other-task');
    await advance(rig.clock, 0);
    const remainedDeferred = rig.spoken.length === 0 && rig.scheduler.phase === 'deferred';
    rig.scheduler.releasePriority('task-15s');
    await advance(rig.clock, 0);
    assert.equal(remainedDeferred, true);
    assert.deepEqual(rig.spoken.map((entry) => entry.taskId), ['task-5a']);
  });

  await t.test('无参释放立即放行', async () => {
    const rig = makeSchedulerRig();
    rig.scheduler.promote('task-15s');
    rig.scheduler.enqueue(item('ordinary', 'task-5a'));
    await advance(rig.clock, 0);
    rig.scheduler.releasePriority();
    await advance(rig.clock, 0);
    assert.deepEqual(rig.spoken.map((entry) => entry.taskId), ['task-5a']);
  });
});

test('S7-1 被 shouldSkipAnnounce 跳过的目标解除门控并让后续条目继续', async () => {
  const rig = makeSchedulerRig({
    shouldSkip: (entry) => entry.taskId === 'task-15s',
  });
  rig.scheduler.promote('task-15s');
  rig.scheduler.enqueue(item('ordinary', 'task-5a'));
  await advance(rig.clock, 0);
  const ordinaryWasDeferred = rig.spoken.length === 0 && rig.scheduler.phase === 'deferred';
  rig.scheduler.enqueue(item('target-skipped', 'task-15s'));
  await advance(rig.clock, 0);

  assert.equal(ordinaryWasDeferred, true);
  assert.deepEqual(rig.spoken.map((entry) => entry.taskId), ['task-5a']);
  assert.equal(rig.scheduler.pendingCount, 0);
  assert.equal(rig.scheduler.pinnedPriorityTaskId, null);
});

test('S7-1 批循环遇到新提升意图时在当前句结束后让出', async () => {
  const first = deferred<'spoken' | 'defer' | 'fallback'>();
  const rig = makeSchedulerRig({
    speak: (entry) => entry.taskId === 'task-a' ? first.promise : Promise.resolve('spoken'),
  });
  rig.scheduler.enqueue(item('a', 'task-a'));
  await advance(rig.clock, 0);
  rig.scheduler.enqueue(item('b', 'task-b'));
  rig.scheduler.enqueue(item('c', 'task-c'));
  await advance(rig.clock, 0);
  const promoted = rig.scheduler.promote('task-urgent');
  first.resolve('spoken');
  await advance(rig.clock, 0);
  const afterFirst = rig.spoken.map((entry) => entry.taskId);
  const waiting = { phase: rig.scheduler.phase, count: rig.scheduler.pendingCount };
  rig.scheduler.enqueue(item('urgent', 'task-urgent'));
  await advance(rig.clock, 0);

  assert.equal(promoted, true);
  assert.deepEqual(afterFirst, ['task-a']);
  assert.deepEqual(waiting, { phase: 'deferred', count: 2 });
  assert.deepEqual(rig.spoken.map((entry) => entry.taskId), [
    'task-a', 'task-urgent', 'task-b', 'task-c',
  ]);
});

test('S7-1 promote/release 是纯内存操作，生命周期与溢出保护保留优先条目', async (t) => {
  await t.test('不结算 Outbox，clear 和 dispose 清门控', () => {
    const rig = makeSchedulerRig();
    assert.equal(rig.scheduler.promote('  '), false);
    assert.equal(rig.scheduler.promote('task-memory'), true);
    rig.scheduler.releasePriority('task-memory');
    assert.equal(rig.outcomes.length, 0);
    assert.equal(rig.scheduler.promote('task-clear'), true);
    rig.scheduler.clear();
    assert.equal(rig.scheduler.pinnedPriorityTaskId, null);
    assert.equal(rig.scheduler.promote('task-dispose'), true);
    rig.scheduler.dispose();
    assert.equal(rig.scheduler.pinnedPriorityTaskId, null);
    assert.equal(rig.outcomes.length, 0);

    const disposed = makeSchedulerRig();
    disposed.scheduler.dispose();
    assert.equal(disposed.scheduler.promote('task-late'), false);
  });

  await t.test('满队列淘汰最旧普通项并保留被提升目标', async () => {
    const rig = makeSchedulerRig({ hold: true, maxQueue: 2 });
    rig.scheduler.enqueue(item('ordinary-oldest', 'task-a'));
    rig.scheduler.enqueue({
      speech: 'priority',
      announceId: 'announce-priority',
      sourceRefs: [{ taskId: 'task-b', attemptId: 'attempt-priority' }],
    });
    const promoted = rig.scheduler.promote('task-b');
    rig.scheduler.enqueue(item('ordinary-newest', 'task-c'));
    rig.scheduler.setHold(false, 'test');
    await advance(rig.clock, 0);

    assert.equal(promoted, true);
    assert.deepEqual(rig.dropped.map((entry) => entry.taskId), ['task-a']);
    assert.deepEqual(
      rig.spoken.map((entry) => entry.taskId ?? entry.sourceRefs?.[0]?.taskId),
      ['task-b', 'task-c'],
    );
  });
});

  test('S7-1 重复 promote 覆盖旧目标并从新 TTL 起算', async () => {
  const rig = makeSchedulerRig();
  rig.scheduler.promote('task-a', 1_000);
  await advance(rig.clock, 500);
  const replaced = rig.scheduler.promote('task-b', 5_000);
  rig.scheduler.enqueue(item('ordinary', 'task-ordinary'));
  await advance(rig.clock, 500);
  const afterOldDeadline = rig.scheduler.pinnedPriorityTaskId;
  await advance(rig.clock, 4_500);

  assert.equal(replaced, true);
  assert.equal(afterOldDeadline, 'task-b');
  assert.equal(rig.scheduler.pinnedPriorityTaskId, null);
  assert.deepEqual(rig.spoken.map((entry) => entry.taskId), ['task-ordinary']);
  assert.deepEqual(rig.spokenAt, [5_500]);
});

const parserCandidates: readonly ActiveTaskCandidate[] = [
  { taskId: 'task-a', query: '查一下第 7 季姐妹篇的早期废案搭档', state: 'running' },
  { taskId: 'task-b', query: '查曼达洛围城战灭口总理阿尔梅克的凶手', state: 'running' },
  { taskId: 'task-c', query: '查 66 号密令中雷克斯喊出的名字', state: 'queued' },
  { taskId: 'task-d', query: '查第 7 季阿索卡的英文配音演员', state: 'running' },
];

test('S7-3 解析 bench/jio 六套优先变更句式并按主题唯一命中', () => {
  const cases: readonly { readonly text: string; readonly taskId: string }[] = [
    {
      text: '先把灭口总理阿尔梅克那条优先报给我。',
      taskId: 'task-b',
    },
    {
      text: '先把旧辅佐官博尔德克的声优优先报给我。',
      taskId: 'ledger-bolderk',
    },
    {
      text: '先把葡萄屋一楼铜像那条优先报给我。',
      taskId: 'dangan-statue',
    },
    {
      text: '先把旭日舰队动画集数那个优先报给我。',
      taskId: 'fleet-asahi',
    },
    {
      text: '先把第 13 卷删掉那一话优先报给我。',
      taskId: 'berserk-vol-13',
    },
    {
      text: '先把桌面版阿瑞露开启裂隙的动机优先报给我。',
      taskId: 'wotr-areelu',
    },
  ];
  const scenarioCandidates: readonly (readonly ActiveTaskCandidate[])[] = [
    parserCandidates,
    [
      { taskId: 'ledger-fleet', query: '查诸神的黄昏总舰数', state: 'running' },
      { taskId: 'ledger-bolderk', query: '查旧辅佐官博尔德克两版动画声优', state: 'running' },
      { taskId: 'ledger-rubert', query: '查鲁伯特的声优', state: 'queued' },
    ],
    [
      { taskId: 'dangan-clock', query: '查惊奇屋时钟调慢多久', state: 'running' },
      { taskId: 'dangan-statue', query: '查葡萄屋一楼前作角色铜像', state: 'running' },
      { taskId: 'dangan-date', query: '查手机版上线日', state: 'queued' },
    ],
    [
      { taskId: 'fleet-total', query: '查绀碧舰队动画总集数', state: 'running' },
      { taskId: 'fleet-asahi', query: '查旭日舰队动画集数', state: 'running' },
      { taskId: 'fleet-volumes', query: '查新系列小说卷数', state: 'queued' },
    ],
    [
      { taskId: 'berserk-end', query: '查作者亲笔完结话数', state: 'running' },
      { taskId: 'berserk-vol-13', query: '查第 13 卷删除的那一话和理由', state: 'running' },
      { taskId: 'berserk-vol-24', query: '查第 24 卷暗示的上界存在', state: 'queued' },
    ],
    [
      { taskId: 'wotr-attack', query: '查桌面版坎娜布利进攻将领', state: 'running' },
      { taskId: 'wotr-areelu', query: '查桌面版阿瑞露开启裂隙的真实动机', state: 'running' },
      { taskId: 'wotr-level', query: '查阿瑞露职业等级', state: 'queued' },
    ],
  ];
  assert.equal(cases.length, 6);
  assert.equal(scenarioCandidates.length, cases.length);
  for (let index = 0; index < cases.length; index += 1) {
    const scenario = cases[index];
    const candidates = scenarioCandidates[index];
    assert.ok(scenario !== undefined && candidates !== undefined);
    assert.equal(isPriorityPromoteRequest(scenario.text), true, scenario.text);
    assert.deepEqual(resolvePriorityPromoteTarget(scenario.text, candidates), {
      kind: 'matched',
      taskId: scenario.taskId,
    });
  }
});

test('S7-3 口语主题、taskId 与序数指代解析到唯一任务', () => {
  const cases: readonly { readonly text: string; readonly taskId: string }[] = [
    { text: '先把天气优先报给我', taskId: 'weather' },
    { text: '优先说第一个', taskId: 'weather' },
    { text: '优先说第二个', taskId: 'stock' },
    { text: '先把第三个放前面', taskId: 'task-stock' },
    { text: '第四个先报', taskId: 'history' },
    { text: '把 task-stock 放前面', taskId: 'task-stock' },
    { text: '最后一个先报', taskId: 'history' },
    { text: '把最新那个置顶', taskId: 'history' },
    { text: '最早那个先说', taskId: 'weather' },
  ];
  const candidates: readonly ActiveTaskCandidate[] = [
    { taskId: 'weather', query: '查明天天气', state: 'running' },
    { taskId: 'stock', query: '查英伟达股价', state: 'queued' },
    { taskId: 'task-stock', query: '查苹果股价', state: 'running' },
    { taskId: 'history', query: '查本地历史记录', state: 'running' },
  ];
  for (const entry of cases) {
    assert.equal(isPriorityPromoteRequest(entry.text), true, entry.text);
    assert.deepEqual(resolvePriorityPromoteTarget(entry.text, candidates), {
      kind: 'matched',
      taskId: entry.taskId,
    });
  }
  for (const text of ['第一个先报', '第二个优先报', '第三个置顶', '第四个放前面']) {
    assert.equal(isPriorityPromoteRequest(text), true, text);
  }
});

test('S7-3 明确但不可消歧的指代返回稳定候选清单', () => {
  const candidates: readonly ActiveTaskCandidate[] = [
    { taskId: 'weather', query: '查明天天气', state: 'running' },
    { taskId: 'stock', query: '查英伟达股价', state: 'queued' },
  ];
  assert.deepEqual(resolvePriorityPromoteTarget('先把那个优先报给我', candidates), {
    kind: 'ambiguous',
    candidates,
  });
});

test('S7-3 问句、否定、取消/暂停/续播及无关新问题都不劫持', () => {
  const guarded = [
    '哪个优先报？',
    '天气优先吗？',
    '别优先报天气',
    '不要先说第二个',
    '把查天气那个取消掉',
    '暂停一下',
    '继续说',
    '先说一下北京今天冷不冷',
  ];
  for (const text of guarded) {
    assert.equal(isPriorityPromoteRequest(text), false, text);
    assert.deepEqual(resolvePriorityPromoteTarget(text, parserCandidates), { kind: 'none' }, text);
  }
});

const CAPS: DeviceCapabilities = {
  audioIn: 'pcm16',
  capture: {},
  presence: false,
  power: false,
  summon: false,
  listenStart: false,
  played: false,
  ignorePhrases: [],
};

const DOWNLINK = { sendAudio: () => {}, sendControl: () => {} };
const TTS: TtsProvider = {
  name: 's7-test',
  sampleRate: 24_000,
  async *synthesize() { yield PCM; },
};

function makeDialogRuntime(
  clock: VirtualClock,
  speak?: (entry: AnnounceItem) => Promise<'spoken' | 'defer' | 'fallback'>,
): DialogRuntime {
  const agent: AgentProvider = {
    name: 'dialog-test',
    reply: async () => ({ text: '', speech: '' }),
  };
  return new DialogRuntime({
    clock,
    caps: CAPS,
    agent,
    tts: TTS,
    downlink: DOWNLINK,
    imageQuestion: '',
    photoDir: '',
    photoTimeoutMs: 10_000,
    confirmTimeoutMs: 10_000,
    playbackTailMs: 0,
    env: { call: () => true, assemble: () => {}, end: () => {} },
    ...(speak === undefined ? {} : { speakAnnounce: speak }),
    log: () => {},
  });
}

test('S7-4 DialogRuntime 将提升与释放调用转发给 AnnounceScheduler', async () => {
  const clock = new VirtualClock();
  const spoken: string[] = [];
  const runtime = makeDialogRuntime(clock, async (entry) => {
    spoken.push(entry.speech);
    return 'spoken';
  });
  try {
    const promoted = runtime.promoteAnnounce('task-future', 5_000);
    runtime.enqueueAnnounce(item('ordinary', 'task-ordinary'));
    await advance(clock, 0);
    const spokenWhileDeferred = [...spoken];
    runtime.releaseAnnouncePriority('wrong-task');
    await advance(clock, 0);
    const spokenAfterWrongRelease = [...spoken];
    runtime.releaseAnnouncePriority('task-future');
    await advance(clock, 0);

    assert.equal(promoted, true);
    assert.deepEqual(spokenWhileDeferred, []);
    assert.deepEqual(spokenAfterWrongRelease, []);
    assert.equal(runtime.core.phase, 'listening');
    assert.deepEqual(spoken, ['ordinary']);
  } finally {
    runtime.dispose();
  }
});

interface FakeWire {
  readonly conn: Connection;
  readonly close: () => void;
}

function fakeWire(remote: string): FakeWire {
  let handlers: ConnectionHandlers | null = null;
  const conn = {
    remote,
    isClosed: false,
    bind(next: ConnectionHandlers) { handlers = next; },
    sendAudio() {},
    sendControl() {},
    sendCall() {},
    sendWelcome() {},
    end() {},
  } as unknown as Connection;
  return { conn, close: () => { handlers?.onClose('test close'); } };
}

function voiceOptions(agent: AgentProvider, clock: VirtualClock): VoiceSessionOptions {
  return {
    port: 0,
    host: '127.0.0.1',
    ffmpegPath: 'ffmpeg',
    agent,
    stt: cannedStt(),
    tts: silentTts(24_000),
    gate: { thresholdDbfs: -40, holdMs: 200, prerollMs: 100 },
    playbackTailMs: 0,
    archiveDir: '',
    archiveMaxMb: 1,
    archiveKeep: 1,
    photoDir: '',
    controlPort: 0,
    photoTimeoutMs: 1_000,
    imageQuestion: '这张图里有什么？',
    clock,
    pipelineMode: 'cascade',
  } as VoiceSessionOptions;
}

function voiceService(): VoiceService {
  return {
    control: { setHandlers: () => {} } as unknown as ToolControl,
    activeSlot: { current: null },
  };
}

test('S7-4 VoiceConnection 绑定 dialog 控制器，旧连接关闭不摘新 owner', () => {
  const controllers: Array<AnnouncePriorityController | null> = [];
  const agent: AgentProvider = {
    name: 'priority-agent',
    reply: async () => ({ text: '', speech: '' }),
    setAnnouncePriorityController(ctrl) { controllers.push(ctrl); },
  };
  const service = voiceService();
  const link = {
    proto: 2,
    label: 's7-test',
    capabilities: CAPS,
    v1: null,
  } as unknown as DeviceLink;
  const wireA = fakeWire('connection-a');
  const wireB = fakeWire('connection-b');
  const connectionA = new VoiceConnection(wireA.conn, voiceOptions(agent, new VirtualClock()), link, service);
  const connectionB = new VoiceConnection(wireB.conn, voiceOptions(agent, new VirtualClock()), link, service);
  service.activeSlot.current = connectionA;
  connectionA.start();
  const controllerA = controllers[controllers.length - 1];
  service.activeSlot.current = connectionB;
  connectionB.start();
  const controllerB = controllers[controllers.length - 1];
  const forwarded = controllerB?.promote('voice-task') ?? false;
  controllerB?.release('voice-task');
  wireA.close();
  const afterOldOwnerClose = controllers[controllers.length - 1];
  wireB.close();
  const afterCurrentOwnerClose = controllers[controllers.length - 1];

  assert.ok(controllerA !== undefined && controllerA !== null);
  assert.ok(controllerB !== undefined && controllerB !== null);
  assert.equal(forwarded, true);
  assert.strictEqual(afterOldOwnerClose, controllerB);
  assert.equal(afterCurrentOwnerClose, null);
});

function audioAnswer(
  transcript: string,
  delegate = false,
): AgentAudioAnswer {
  return {
    sampleRate: 24_000,
    transcript: () => transcript,
    ...(delegate ? {
      delegateReason: () => 'delegate' as const,
      delegateText: () => null,
    } : {}),
    chunks: (async function* chunks() { yield PCM; })(),
  };
}

interface LiveRigOptions {
  readonly reply?: (query: string) => Promise<AgentReplyView>;
  readonly answers?: readonly AgentAudioAnswer[];
  readonly now?: () => number;
}

interface LiveRig {
  readonly host: LiveOrchestrator;
  readonly ledger: InMemoryBackgroundTaskLedgerV2;
  readonly lane: LiveAudioLane & {
    readonly prompts: string[];
    readonly delegates: number;
    readonly discards: number;
    readonly queries: string[];
  };
  readonly innerCalls: string[];
  readonly setReply: (reply: (query: string) => Promise<AgentReplyView>) => void;
  readonly announcer: () => AgentAnnouncer | null;
}

function makeLiveRig(options: LiveRigOptions = {}): LiveRig {
  const innerCalls: string[] = [];
  let replyFn = options.reply ?? (async (query: string) => ({
    text: '',
    speech: '',
    asyncDispatched: true,
    asyncTargetId: `target:${query}`,
  }));
  let announceCallback: AgentAnnouncer | null = null;
  const inner: AgentProvider = {
    name: 's7-inner',
    sessionId: 's7-session',
    setAnnouncer(callback) { announceCallback = callback; },
    reply(query) {
      innerCalls.push(query);
      return replyFn(query);
    },
    cancelTurn() {},
  };
  let answerIndex = 0;
  const answers = [...(options.answers ?? [])];
  const prompts: string[] = [];
  const queries: string[] = [];
  let delegates = 0;
  let discards = 0;
  const lane = {
    prompts,
    get delegates() { return delegates; },
    get discards() { return discards; },
    queries,
    willServe: () => true,
    claim: () => {
      const answer = answers[answerIndex] ?? audioAnswer('好。');
      answerIndex += 1;
      if (answer.delegateReason?.() !== null && answer.delegateReason?.() !== undefined) {
        delegates += 1;
      }
      return answer;
    },
    discard: () => { discards += 1; },
    interrupt: () => {},
    enqueueSpeech: (prompt: string) => {
      prompts.push(prompt);
      return audioAnswer(prompt.includes('候选任务') ? '你要哪一条？' : '我先报这条。');
    },
    updateDynamicContext: () => {},
  } as LiveAudioLane & {
    readonly prompts: string[];
    readonly delegates: number;
    readonly discards: number;
    readonly queries: string[];
  };
  const ledger = new InMemoryBackgroundTaskLedgerV2({ now: options.now ?? (() => 0) });
  const host = new LiveOrchestrator({
    inner,
    ledger,
    now: options.now,
    log: () => {},
  });
  host.attachAudioLane(lane);
  return {
    host,
    ledger,
    lane,
    innerCalls,
    setReply: (reply) => { replyFn = reply; },
    announcer: () => announceCallback,
  };
}

function schedulerController(scheduler: AnnounceScheduler): AnnouncePriorityController {
  return {
    promote: (taskId, ttlMs) => scheduler.promote(taskId, ttlMs),
    release: (taskId) => scheduler.releasePriority(taskId),
  };
}

function facts(overrides: Partial<LiveTurnFacts> = {}): LiveTurnFacts {
  return {
    text: '你好',
    hasImage: false,
    cancelActive: false,
    photoHandOff: true,
    laneCanAnswer: true,
    willServe: true,
    canTryText: true,
    ...overrides,
  };
}

test('S7-5 decideLiveTurn 严格排序取消、暂停/续播、优先提升、拍照、时间与进度', () => {
  assert.equal(decideLiveTurn(facts({
    cancelActive: true,
    selectiveCancelActive: true,
    pauseRequest: true,
    resumePartial: true,
    promotePriorityActive: true,
    hasImage: true,
  })), 'cancel_bg');
  assert.equal(decideLiveTurn(facts({
    selectiveCancelActive: true,
    pauseRequest: true,
    resumePartial: true,
    promotePriorityActive: true,
    hasImage: true,
  })), 'cancel_selective');
  assert.equal(decideLiveTurn(facts({
    pauseRequest: true,
    resumePartial: true,
    promotePriorityActive: true,
    hasImage: true,
  })), 'pause_hold');
  assert.equal(decideLiveTurn(facts({
    resumePartial: true,
    promotePriorityActive: true,
    hasImage: true,
  })), 'resume_partial');
  assert.equal(decideLiveTurn(facts({
    promotePriorityActive: true,
    hasImage: true,
    text: '现在几点了',
    hasActiveReportable: true,
  })), 'promote_priority');
  assert.equal(decideLiveTurn(facts({
    promotePriorityActive: true,
    text: '还在查吗？',
    hasActiveReportable: true,
  })), 'promote_priority');
  assert.equal(decideLiveTurn(facts({
    hasImage: true,
    text: '现在几点了',
  })), 'photo_delegate');
  assert.equal(decideLiveTurn(facts({ text: '现在几点了' })), 'clock_override');
  assert.equal(decideLiveTurn(facts({
    text: '查好了吗？',
    hasActiveReportable: true,
  })), 'progress_inquiry');
});

test('S7-5 promotePriorityActive 未置位时既有 Live 路由保持原决策', () => {
  const baseCases = [
    facts(),
    facts({ hasImage: true }),
    facts({ text: '现在几点了' }),
    facts({ text: '查好了吗？', hasActiveReportable: true }),
    facts({ text: '帮我查天气' }),
    facts({ cancelActive: true }),
    facts({ selectiveCancelActive: true }),
    facts({ pauseRequest: true }),
    facts({ resumePartial: true }),
  ];
  for (const input of baseCases) {
    const omitted = decideLiveTurn(input);
    const explicitlyFalse = decideLiveTurn({ ...input, promotePriorityActive: false });
    assert.equal(explicitlyFalse, omitted, input.text);
  }
});

test('S7-5 buildLivePriorityPrompt 点名目标且歧义时列候选反问', () => {
  const matched = buildLivePriorityPrompt({
    target: { taskId: 'task-stock', query: '查英伟达股价' },
  });
  assert.match(matched, /查英伟达股价/u);
  assert.match(matched, /不要调用任何工具/u);
  assert.doesNotMatch(matched, /查一下|再查|重新委派/u);

  const ambiguous = buildLivePriorityPrompt({
    ambiguousCandidates: [
      { taskId: 'task-weather', query: '查明天天气' },
      { taskId: 'task-stock', query: '查英伟达股价' },
    ],
  });
  assert.match(ambiguous, /查明天天气/u);
  assert.match(ambiguous, /查英伟达股价/u);
  assert.match(ambiguous, /哪一条|哪条/u);
  assert.doesNotMatch(ambiguous, /已经切换|已切换|已经优先/u);
});

test('S7-5 Live 口头路由提升股价任务、丢弃推测回复且不重复委派', async () => {
  const rig = makeLiveRig({ answers: [
    audioAnswer('我看看', true),
    audioAnswer('我看看', true),
    audioAnswer('不应播出的推测回答'),
  ] });
  const engine = rig.host.toEngine();
  try {
    await collect(engine.respond({
      no: 1 as never,
      baseCommitSeq: 0 as never,
      startedAtMs: 0,
      hasImage: false,
      text: '查明天天气',
    }, new AbortController().signal));
    await settle();
    await collect(engine.respond({
      no: 2 as never,
      baseCommitSeq: 0 as never,
      startedAtMs: 0,
      hasImage: false,
      text: '查英伟达股价',
    }, new AbortController().signal));
    await settle();
    const stock = rig.ledger.list().find((task) => task.query === '查英伟达股价');
    assert.ok(stock !== undefined);
    const controllerCalls: string[] = [];
    const releaseCalls: Array<string | undefined> = [];
    rig.host.setAnnouncePriorityController({
      promote: (taskId) => { controllerCalls.push(taskId); return true; },
      release: (taskId) => { releaseCalls.push(taskId); },
    });

    const events = await collect(engine.respond({
      no: 3 as never,
      baseCommitSeq: 0 as never,
      startedAtMs: 0,
      hasImage: false,
      text: '先把查股价那个优先报给我',
    }, new AbortController().signal));
    await settle();

    assert.deepEqual(controllerCalls, [stock.taskId]);
    assert.equal(rig.lane.discards, 1);
    assert.match(rig.lane.prompts[rig.lane.prompts.length - 1] ?? '', /查英伟达股价/u);
    assert.equal(rig.innerCalls.length, 2, 'priority request does not dispatch duplicate work');
    assert.equal(rig.ledger.list().length, 2, 'priority request creates no memory_silent task');
    assert.equal(rig.ledger.list().some((task) => task.silent), false);
    assert.equal(events.some((event) => event.type === 'done'), true);
    assert.deepEqual(releaseCalls, []);
  } finally {
    rig.host.dispose();
  }
});

test('S7-5 Live 对歧义优先请求反问，不提升、不重复派单；普通新问题不触发提升', async () => {
  const rig = makeLiveRig({ answers: [
    audioAnswer('我看看', true),
    audioAnswer('我看看', true),
    audioAnswer('不应播出的回答'),
    audioAnswer('今天心情不错。'),
  ] });
  const engine = rig.host.toEngine();
  const promotions: string[] = [];
  rig.host.setAnnouncePriorityController({
    promote: (taskId) => { promotions.push(taskId); return true; },
    release: () => {},
  });
  try {
    for (const [index, query] of ['查明天天气', '查英伟达股价'].entries()) {
      await collect(engine.respond({
        no: (index + 1) as never,
        baseCommitSeq: 0 as never,
        startedAtMs: 0,
        hasImage: false,
        text: query,
      }, new AbortController().signal));
      await settle();
    }
    const before = rig.innerCalls.length;
    const ambiguous = await collect(engine.respond({
      no: 3 as never,
      baseCommitSeq: 0 as never,
      startedAtMs: 0,
      hasImage: false,
      text: '先把那个优先报给我',
    }, new AbortController().signal));
    assert.deepEqual(promotions, []);
    assert.match(rig.lane.prompts[rig.lane.prompts.length - 1] ?? '', /哪一条/u);
    assert.equal(rig.innerCalls.length, before);
    assert.equal(rig.ledger.list().length, 2);
    assert.equal(rig.ledger.list().some((task) => task.silent), false);
    assert.equal(ambiguous.some((event) => event.type === 'done'), true);

    const regular = await collect(engine.respond({
      no: 4 as never,
      baseCommitSeq: 0 as never,
      startedAtMs: 0,
      hasImage: false,
      text: '今天心情不错',
    }, new AbortController().signal));
    assert.deepEqual(promotions, []);
    assert.equal(regular.some((event) => event.type === 'done'), true);
    assert.equal(rig.lane.discards, 1, 'only ambiguity discards the speculative answer');
  } finally {
    rig.host.dispose();
  }
});

test('S7-5 已完成但仍在 Outbox pending 的任务仍能按 query 提升', async () => {
  const rig = makeLiveRig({ answers: [audioAnswer('我看看', true), audioAnswer('不应直答')] });
  const engine = rig.host.toEngine();
  const promotions: string[] = [];
  rig.host.setAnnouncePriorityController({
    promote: (taskId) => { promotions.push(taskId); return true; },
    release: () => {},
  });
  try {
    await collect(engine.respond({
      no: 1 as never,
      baseCommitSeq: 0 as never,
      startedAtMs: 0,
      hasImage: false,
      text: '查英伟达股价',
    }, new AbortController().signal));
    await settle();
    const announce = rig.announcer();
    assert.equal(typeof announce, 'function');
    if (typeof announce !== 'function') assert.fail('inner announcer was not connected');
    announce('英伟达股价已核实', undefined, { targetId: 'target:查英伟达股价' });
    await settle();
    const pending = rig.host.outbox.listPending();
    assert.equal(pending.length, 1);
    const taskId = pending[0]?.sourceRefs[0]?.taskId;
    assert.ok(taskId !== undefined);

    await collect(engine.respond({
      no: 2 as never,
      baseCommitSeq: 0 as never,
      startedAtMs: 0,
      hasImage: false,
      text: '先把股价优先报给我',
    }, new AbortController().signal));
    await settle();

    assert.deepEqual(promotions, [taskId]);
    assert.equal(rig.host.outbox.listPending().length, 1);
    assert.equal(rig.innerCalls.length, 1);
  } finally {
    rig.host.dispose();
  }
});

async function makePriorityLifecycleRig(
  query: string,
): Promise<{
  readonly rig: LiveRig;
  readonly taskId: string;
  readonly gate: Deferred<AgentReplyView>;
  readonly schedulerRig: SchedulerRig;
}> {
  const gate = deferred<AgentReplyView>();
  const rig = makeLiveRig({
    answers: [audioAnswer('我看看', true)],
    reply: () => gate.promise,
  });
  const schedulerRig = makeSchedulerRig();
  rig.host.setAnnouncePriorityController(schedulerController(schedulerRig.scheduler));
  await collect(rig.host.toEngine().respond({
    no: 1 as never,
    baseCommitSeq: 0 as never,
    startedAtMs: 0,
    hasImage: false,
    text: query,
  }, new AbortController().signal));
  await settle();
  const task = rig.ledger.list().find((entry) => entry.query === query);
  assert.ok(task !== undefined);
  assert.equal(rig.host.promoteBackgroundTask(task.taskId), true);
  rig.host.setAnnouncePriorityController(schedulerController(schedulerRig.scheduler));
  schedulerRig.scheduler.enqueue(item('ordinary waiting', 'ordinary'));
  await advance(schedulerRig.clock, 0);
  return { rig, taskId: task.taskId, gate, schedulerRig };
}

test('S7-5 目标任务 failed 自动释放真实 AnnounceScheduler 并立即播报普通队列', async () => {
  const lifecycle = await makePriorityLifecycleRig('查失效服务状态');
  try {
    lifecycle.gate.reject(new Error('backend failed'));
    await settle();
    await advance(lifecycle.schedulerRig.clock, 0);
    assert.equal(lifecycle.rig.ledger.get(lifecycle.taskId)?.attempts[0]?.state, 'failed');
    assert.equal(lifecycle.schedulerRig.scheduler.pinnedPriorityTaskId, null);
    assert.deepEqual(lifecycle.schedulerRig.spoken.map((entry) => entry.taskId), ['ordinary']);
    assert.deepEqual(lifecycle.schedulerRig.spokenAt, [0]);
  } finally {
    lifecycle.rig.host.dispose();
    lifecycle.schedulerRig.scheduler.dispose();
  }
});

test('S7-5 选择性 cancelBackgroundTask 自动释放真实调度器门控', async () => {
  const lifecycle = await makePriorityLifecycleRig('查可取消服务');
  try {
    const outcome = lifecycle.rig.host.cancelBackgroundTask(lifecycle.taskId);
    await settle();
    await advance(lifecycle.schedulerRig.clock, 0);
    assert.equal(outcome.status, 'cancelled');
    assert.equal(lifecycle.rig.ledger.get(lifecycle.taskId)?.attempts[0]?.state, 'cancelled');
    assert.equal(lifecycle.schedulerRig.scheduler.pinnedPriorityTaskId, null);
    assert.deepEqual(lifecycle.schedulerRig.spoken.map((entry) => entry.taskId), ['ordinary']);
  } finally {
    lifecycle.gate.resolve({ text: '', speech: '' });
    lifecycle.rig.host.dispose();
    lifecycle.schedulerRig.scheduler.dispose();
  }
});

test('S7-5 cancel_bg 高于优先提升并释放全量取消目标门控', async () => {
  const lifecycle = await makePriorityLifecycleRig('查全量取消服务');
  try {
    const events = await collect(lifecycle.rig.host.toEngine().respond({
      no: 2 as never,
      baseCommitSeq: 0 as never,
      startedAtMs: 0,
      hasImage: false,
      text: '别查了',
    }, new AbortController().signal));
    await settle();
    await advance(lifecycle.schedulerRig.clock, 0);
    assert.equal(events.some((event) => event.type === 'done'), true);
    assert.equal(lifecycle.schedulerRig.scheduler.pinnedPriorityTaskId, null);
    assert.deepEqual(lifecycle.schedulerRig.spoken.map((entry) => entry.taskId), ['ordinary']);
  } finally {
    lifecycle.gate.resolve({ text: '', speech: '' });
    lifecycle.rig.host.dispose();
    lifecycle.schedulerRig.scheduler.dispose();
  }
});

async function collect(source: AsyncIterable<{ readonly type: string }>): Promise<Array<{ readonly type: string }>> {
  const events: Array<{ readonly type: string }> = [];
  for await (const event of source) events.push(event);
  return events;
}

test('S7 审计回归：在途普通条退回队列时绝不插到已到达优先目标前面', async () => {
  const first = deferred<'spoken' | 'defer' | 'fallback'>();
  let ordinaryCalls = 0;
  const rig = makeSchedulerRig({
    speak: (entry) => {
      if (entry.taskId === 'task-a') {
        ordinaryCalls += 1;
        return ordinaryCalls === 1 ? first.promise : Promise.resolve('spoken');
      }
      return Promise.resolve('spoken');
    },
  });
  rig.scheduler.enqueue(item('a', 'task-a'));
  await advance(rig.clock, 0);
  rig.scheduler.promote('task-p', 10_000);
  rig.scheduler.enqueue(item('p', 'task-p'));
  first.resolve('defer');
  await advance(rig.clock, 0);
  // 800 ms 安静/重试窗后必须先播已到达的 task-p，再播退回的 task-a，绝不等满 10 s TTL。
  await advance(rig.clock, 800);
  assert.deepEqual(rig.spoken.map((entry) => entry.taskId), ['task-a', 'task-p', 'task-a']);
  assert.equal(rig.spokenAt[1], 800);
});

test('S7 审计回归：maxQueue=1 切换新优先目标时淘汰历史旧目标而不是新目标', async () => {
  const rig = makeSchedulerRig({ hold: true, maxQueue: 1 });
  rig.scheduler.enqueue(item('old-a', 'task-a'));
  rig.scheduler.promote('task-a');
  rig.scheduler.promote('task-p');
  rig.scheduler.enqueue(item('new-p', 'task-p'));
  rig.scheduler.setHold(false, 'test');
  await advance(rig.clock, 0);
  assert.deepEqual(rig.dropped.map((entry) => entry.taskId), ['task-a']);
  assert.deepEqual(rig.spoken.map((entry) => entry.taskId), ['task-p']);
});

test('S7 审计回归：静默窗排队的普通条被优先门控暂缓时释放话筒占麦信号', async () => {
  const rig = makeSchedulerRig();
  rig.scheduler.noteUserSpeech(true);
  rig.scheduler.enqueue(item('ordinary', 'task-a'));
  await advance(rig.clock, 0);
  assert.equal(rig.announceSignals.at(-1)?.pending, true);
  rig.scheduler.promote('task-p', 5_000);
  await advance(rig.clock, 800);
  assert.equal(rig.spoken.length, 0);
  assert.equal(rig.scheduler.phase, 'deferred');
  assert.equal(rig.announceSignals.at(-1)?.pending, false);
});

test('S7 审计回归：解析器拒绝误劫持、拆分排序动作词、支持动宾序数与带疑问词主题及空格 ID 边界', () => {
  const candidates: readonly ActiveTaskCandidate[] = [
    { taskId: 'task-basketball', query: '查篮球比分', state: 'running' },
    { taskId: 'task-weather', query: '查明天天气', state: 'running' },
    { taskId: 'task-visa', query: '查怎么申请日本签证', state: 'queued' },
  ];
  assert.deepEqual(resolvePriorityPromoteTarget('把这个窗口置顶', candidates), { kind: 'none' });
  assert.deepEqual(resolvePriorityPromoteTarget('把篮球鞋放前面', candidates), { kind: 'none' });
  assert.deepEqual(resolvePriorityPromoteTarget('天气第一个报', candidates), {
    kind: 'matched',
    taskId: 'task-weather',
  });
  assert.equal(isPriorityPromoteRequest('先报第二个'), true);
  assert.deepEqual(resolvePriorityPromoteTarget('先报第二个', candidates), {
    kind: 'matched',
    taskId: 'task-weather',
  });
  assert.equal(isPriorityPromoteRequest('优先报怎么申请签证那条'), true);
  assert.deepEqual(resolvePriorityPromoteTarget('优先报怎么申请签证那条', candidates), {
    kind: 'matched',
    taskId: 'task-visa',
  });
  assert.deepEqual(resolvePriorityPromoteTarget('把 task-basketball task-weather 放前面', candidates), {
    kind: 'ambiguous',
    candidates,
  });
});

test('S7 审计回归：全量取消先作废 Outbox 再放行门控，不抢播被取消的待播条目', async () => {
  const gate = deferred<AgentReplyView>();
  const rig = makeLiveRig({
    answers: [audioAnswer('我看看', true), audioAnswer('我看看', true)],
  });
  let replyNo = 0;
  rig.setReply(async (query) => {
    replyNo += 1;
    if (replyNo === 1) return { text: '普通结果', speech: '普通结果' };
    return gate.promise;
  });
  const clock = new VirtualClock();
  const spoken: AnnounceItem[] = [];
  const scheduler = new AnnounceScheduler({
    clock,
    presence: false,
    foregroundPhase: () => 'listening',
    isFloorAvailable: () => true,
    shouldSkipAnnounce: (entry) => rig.host.shouldSkipBackgroundReport(entry),
    speakAnnounce: async (entry) => {
      spoken.push(entry);
      return 'spoken';
    },
    allowTtsFallback: false,
    speakCanned: async () => {},
    emitAnnounceText: () => {},
    log: () => {},
  });
  rig.host.setAnnouncePriorityController(schedulerController(scheduler));
  rig.host.setTaskReporter((report) => {
    scheduler.enqueue({
      speech: report.summary,
      taskId: report.taskId,
      attemptId: report.attemptId,
      announceId: report.announceId,
      sourceRefs: report.sourceRefs,
      query: report.query,
    });
  });
  try {
    // 先派慢任务并提升优先，再让快任务完成进入 Outbox pending + 调度器队列（被门控暂缓）。
    await collect(rig.host.toEngine().respond({
      no: 1 as never, baseCommitSeq: 0 as never, startedAtMs: 0, hasImage: false, text: '查快任务',
    }, new AbortController().signal));
    // 实际上先让慢任务占好门控，再看 pending 条目在全量取消时不被抢播。
    await settle();
    spoken.length = 0;
    const pendingTask = rig.ledger.list()[0]!;
    const pendingAnn = rig.host.outbox.enqueue({
      sourceRefs: [{ taskId: pendingTask.taskId, attemptId: pendingTask.activeAttemptId }],
      payload: { speech: '待取消的普通播报', query: '查快任务' },
    });
    scheduler.promote('task-missing-target', 10_000);
    scheduler.enqueue({
      speech: '待取消的普通播报',
      taskId: pendingTask.taskId,
      attemptId: pendingTask.activeAttemptId,
      announceId: pendingAnn.announceId,
      sourceRefs: pendingAnn.sourceRefs,
      query: '查快任务',
    });
    await advance(clock, 0);
    assert.equal(spoken.length, 0);

    // 全量取消：必须先 dismiss Outbox 再释放门控，因此 scheduler.flush 看到 shouldSkipAnnounce=true，0 抢播。
    await collect(rig.host.toEngine().respond({
      no: 2 as never, baseCommitSeq: 0 as never, startedAtMs: 0, hasImage: false, text: '别查了',
    }, new AbortController().signal));
    await advance(clock, 0);
    assert.equal(rig.host.outbox.get(pendingAnn.announceId)?.status, 'dismissed');
    assert.equal(spoken.length, 0);
    assert.equal(scheduler.pinnedPriorityTaskId, null);
  } finally {
    gate.resolve({ text: '', speech: '' });
    rig.host.dispose();
    scheduler.dispose();
  }
});

test('S7 审计回归：未绑定控制器时优先回执如实告知无法调整，且 pending 与活跃候选保持派发顺序', async () => {
  let clockMs = 100;
  const rig = makeLiveRig({
    now: () => { clockMs += 100; return clockMs; },
    answers: [audioAnswer('我看看', true), audioAnswer('我看看', true), audioAnswer('不应直答')],
  });
  const engine = rig.host.toEngine();
  try {
    await collect(engine.respond({
      no: 1 as never, baseCommitSeq: 0 as never, startedAtMs: 0, hasImage: false, text: '查明天天气',
    }, new AbortController().signal));
    await settle();
    await collect(engine.respond({
      no: 2 as never, baseCommitSeq: 0 as never, startedAtMs: 0, hasImage: false, text: '查英伟达股价',
    }, new AbortController().signal));
    await settle();
    // 让更早派发的「查明天天气」先完成并留在 Outbox pending；随后说「先报第一个」应仍指向天气而非股价。
    const announce = rig.announcer();
    assert.equal(typeof announce, 'function');
    announce?.('明天晴天', undefined, { targetId: 'target:查明天天气' });
    await settle();

    // 未绑定 priorityController：promoteBackgroundTask 返回 false，回执必须如实说明暂时无法调整。
    await collect(engine.respond({
      no: 3 as never, baseCommitSeq: 0 as never, startedAtMs: 0, hasImage: false, text: '先报第一个',
    }, new AbortController().signal));
    const prompt = rig.lane.prompts.at(-1) ?? '';
    assert.match(prompt, /查明天天气/u);
    assert.match(prompt, /暂时无法调整|未能接受/u);
  } finally {
    rig.host.dispose();
  }
});
