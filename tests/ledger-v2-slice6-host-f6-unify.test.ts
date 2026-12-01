import assert from 'node:assert/strict';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test, type TestContext } from 'node:test';

import { VoiceAgent } from '../src/agent.ts';
import type { BackgroundTaskState } from '../src/background-task-bus.ts';
import type { PersistentAttemptStateV2 } from '../src/background-task-ledger-v2.ts';
import {
  isTerminalBusPhase,
  lifecycleStateOf,
  type BusTaskPhase,
} from '../src/background-task-state.ts';
import { FrontedAgent } from '../src/fronted-agent.ts';
import { CascadeAgent } from '../src/pipelines/cascade-agent.ts';
import type { LiveTaskState } from '../src/pipelines/live-session-store.ts';
import type { AgentProvider, AnnounceMeta } from '../src/providers.ts';
import { DshSession } from '../src/session.ts';
import { TurnRouter } from '../src/session/turn-router.ts';
import type {
  AnnounceEvidence,
  HostSettledEvent,
  JsonRpcNotice,
  SessionSubagentFinishedFrame,
} from '../src/session/types.ts';
import {
  TASK_EXECUTION_STATES,
  isTerminalTaskState,
  type TaskExecutionState,
} from '../src/task-identity.ts';

const MAIN_SESSION = 'main-sess';

function tempDirectory(t: TestContext): Promise<string> {
  return mkdtemp(join(tmpdir(), 'ledger-v2-slice6-')).then((dir) => {
    t.after(() => rm(dir, { recursive: true, force: true }));
    return dir;
  });
}

function runSpontaneousToolJobsTurn(
  router: TurnRouter,
  turn: number,
  body: string,
  assistantText: string,
): {
  readonly text: string;
  readonly evidence?: AnnounceEvidence;
  readonly evidences?: readonly AnnounceEvidence[];
} {
  router.consumeStatus('running', MAIN_SESSION, MAIN_SESSION);
  router.observeTurnBoundary(
    { type: 'turn/start', data: { turn } },
    MAIN_SESSION,
    MAIN_SESSION,
    true,
    1,
  );
  router.observeAnnouncementSource(
    { type: 'turn/start', data: { turn } },
    MAIN_SESSION,
    MAIN_SESSION,
    1,
  );
  router.observeAnnouncementSource(
    {
      type: 'user/message',
      data: {
        id: `notice-${turn}`,
        role: 'user',
        content: [{ type: 'text', text: body }],
        source: { kind: 'tool-jobs', form: 'notice', summary: body },
      },
    },
    MAIN_SESSION,
    MAIN_SESSION,
    1,
  );
  router.acceptAssistantText({ turn }, assistantText);
  router.observeTurnBoundary(
    { type: 'turn/end', data: { turn, reason: { kind: 'completed' } } },
    MAIN_SESSION,
    MAIN_SESSION,
    true,
    1,
  );
  const effects = router.consumeStatus('idle', MAIN_SESSION, MAIN_SESSION);
  const announce = effects.find((effect) => effect.type === 'announce');
  assert.ok(announce && announce.type === 'announce', 'spontaneous turn should emit an announce effect');
  return announce;
}

test('S16.1 TurnRouter preserves host settlement facts and job status evidence', () => {
  const router = new TurnRouter();
  const hostFact = (data: Record<string, unknown>, sessionId = MAIN_SESSION) =>
    router.observeHostFact({ type: 'job/settled', data }, sessionId, MAIN_SESSION, 1);

  assert.deepEqual(
    hostFact({
      jobId: 'job-fail',
      owner: MAIN_SESSION,
      status: 'failed',
      detail: 'exit code 1',
    }),
    {
      targetId: 'job-fail',
      kind: 'job',
      status: 'failed',
      detail: 'exit code 1',
    },
  );
  assert.equal(
    hostFact({ jobId: 'job-timeout', owner: MAIN_SESSION, status: 'timed_out' })?.status,
    'failed',
  );
  assert.equal(
    hostFact({ jobId: 'job-error', owner: MAIN_SESSION, status: 'error' })?.status,
    'failed',
  );
  assert.equal(
    hostFact({ jobId: 'job-done', owner: MAIN_SESSION, status: 'completed' })?.status,
    'completed',
  );

  for (const data of [
    { jobId: 'foreign', owner: 'other', status: 'failed' },
    { jobId: 'teardown', owner: MAIN_SESSION, status: 'failed', cause: 'teardown' },
    { jobId: 'kill', owner: MAIN_SESSION, status: 'failed', cause: 'kill' },
    { jobId: 'killed', owner: MAIN_SESSION, status: 'killed' },
  ]) {
    assert.equal(hostFact(data), null);
  }

  const subagent = (frame: Omit<SessionSubagentFinishedFrame, 'kind'>) =>
    router.observeSubagentLifecycle(
      { kind: 'subagent_finished', ...frame },
      MAIN_SESSION,
      1,
    );
  assert.deepEqual(
    subagent({
      parentSessionId: MAIN_SESSION,
      childSessionId: 'child-ok',
      status: 'completed',
      lastAssistantMessage: '调研完成',
    }),
    {
      targetId: 'child-ok',
      kind: 'continuable_subagent',
      status: 'completed',
      detail: '调研完成',
    },
  );
  assert.equal(
    subagent({ parentSessionId: MAIN_SESSION, childSessionId: 'child-fail', status: 'failed' })?.status,
    'failed',
  );
  assert.equal(
    subagent({ parentSessionId: MAIN_SESSION, childSessionId: 'child-error', stopReason: 'error' })?.status,
    'failed',
  );
  for (const frame of [
    { parentSessionId: MAIN_SESSION, childSessionId: 'aborted', status: 'aborted' },
    { parentSessionId: MAIN_SESSION, childSessionId: 'cancelled', stopReason: 'cancelled' },
    { parentSessionId: MAIN_SESSION, childSessionId: 'canceled', stopReason: 'canceled' },
    { parentSessionId: 'elsewhere', childSessionId: 'foreign', status: 'completed' },
  ]) {
    assert.equal(subagent(frame), null);
  }

  const announce = runSpontaneousToolJobsTurn(
    router,
    10,
    'background job job-fail finished',
    '后台任务执行失败',
  );
  assert.equal(announce.evidence?.targetId, 'job-fail');
  assert.equal(announce.evidence?.status, 'failed');
  assert.equal(announce.evidences?.[0]?.status, 'failed');
});

test('S16.1 DshSession delivers native settlements synchronously and VoiceAgent forwards status metadata', async (t) => {
  const workDir = await tempDirectory(t);
  const session = new DshSession({
    workDir,
    sessionFile: join(workDir, 'session.json'),
    log: () => {},
  });
  const voiceAgent = new VoiceAgent(session, () => {}, null);
  t.after(() => {
    voiceAgent.dispose();
    session.stop();
  });

  const internal = session as unknown as {
    openSessionId: string | null;
    handleLine: (note: JsonRpcNotice) => void;
  };
  internal.openSessionId = MAIN_SESSION;

  const settled: HostSettledEvent[] = [];
  const announced: Array<{ speech: string; emotion?: string; meta?: AnnounceMeta }> = [];
  voiceAgent.setNativeSettledHandler((event) => settled.push(event));
  voiceAgent.setAnnouncer((speech, emotion, meta) => {
    announced.push({ speech, emotion, meta });
  });

  internal.handleLine({
    method: 'session.event',
    params: {
      sessionId: MAIN_SESSION,
      event: {
        seq: 1,
        type: 'job/settled',
        data: { jobId: 'job-s1', owner: MAIN_SESSION, status: 'failed', detail: 'boom' },
      },
    },
  });
  internal.handleLine({
    method: 'subagent.finished',
    params: {
      parentSessionId: MAIN_SESSION,
      childSessionId: 'child-s1',
      status: 'completed',
      lastAssistantMessage: 'done',
    },
  });
  assert.equal(settled.length, 2);
  assert.deepEqual(settled[0], {
    targetId: 'job-s1',
    kind: 'job',
    status: 'failed',
    detail: 'boom',
  });
  assert.deepEqual(settled[1], {
    targetId: 'child-s1',
    kind: 'continuable_subagent',
    status: 'completed',
    detail: 'done',
  });

  internal.handleLine({
    method: 'session.event',
    params: {
      sessionId: MAIN_SESSION,
      event: {
        seq: 2,
        type: 'job/settled',
        data: { jobId: 'teardown', owner: MAIN_SESSION, status: 'failed', cause: 'teardown' },
      },
    },
  });
  internal.handleLine({
    method: 'session.event',
    params: {
      sessionId: MAIN_SESSION,
      event: {
        seq: 3,
        type: 'job/settled',
        data: { jobId: 'killed', owner: MAIN_SESSION, status: 'killed' },
      },
    },
  });
  internal.handleLine({
    method: 'session.event',
    params: {
      sessionId: MAIN_SESSION,
      event: {
        seq: 4,
        type: 'job/settled',
        data: { jobId: 'foreign', owner: 'other', status: 'failed' },
      },
    },
  });
  internal.handleLine({
    method: 'subagent.finished',
    params: {
      parentSessionId: MAIN_SESSION,
      childSessionId: 'cancelled',
      status: 'aborted',
      stopReason: 'cancelled',
    },
  });
  assert.equal(settled.length, 2);

  internal.handleLine({
    method: 'session.status',
    params: { sessionId: MAIN_SESSION, status: 'running' },
  });
  internal.handleLine({
    method: 'session.event',
    params: { sessionId: MAIN_SESSION, event: { seq: 5, type: 'turn/start', data: { turn: 2 } } },
  });
  internal.handleLine({
    method: 'session.event',
    params: {
      sessionId: MAIN_SESSION,
      event: {
        seq: 6,
        type: 'user/message',
        data: {
          id: 'notice-job-s1',
          role: 'user',
          content: [{ type: 'text', text: 'background job job-s1 failed' }],
          source: { kind: 'tool-jobs', form: 'notice', summary: 'background job job-s1 failed' },
        },
      },
    },
  });
  internal.handleLine({
    method: 'session.event',
    params: {
      sessionId: MAIN_SESSION,
      event: {
        seq: 7,
        type: 'assistant/message',
        data: { turn: 2, message: { content: [{ type: 'text', text: '后台构建失败了' }] } },
      },
    },
  });
  internal.handleLine({
    method: 'session.event',
    params: {
      sessionId: MAIN_SESSION,
      event: { seq: 8, type: 'turn/end', data: { turn: 2, reason: { kind: 'completed' } } },
    },
  });
  internal.handleLine({
    method: 'session.status',
    params: { sessionId: MAIN_SESSION, status: 'idle' },
  });

  assert.equal(announced.length, 1);
  assert.equal(announced[0]?.meta?.targetId, 'job-s1');
  assert.equal(announced[0]?.meta?.status, 'failed');
  assert.equal(announced[0]?.meta?.evidences?.[0]?.status, 'failed');
});

test('S17 jobId-less tool-jobs notices do not consume pending settlement evidence', () => {
  const router = new TurnRouter();
  router.observeHostFact(
    {
      type: 'job/settled',
      data: { jobId: 'job-only', owner: MAIN_SESSION, status: 'failed' },
    },
    MAIN_SESSION,
    MAIN_SESSION,
    1,
  );

  const first = runSpontaneousToolJobsTurn(
    router,
    10,
    '后台作业已完成 10',
    '未点名作业的通知',
  );
  assert.equal(first.evidence, undefined);
  assert.equal(first.evidences, undefined);

  const second = runSpontaneousToolJobsTurn(
    router,
    11,
    'background job job-only finished',
    '点名作业的通知',
  );
  assert.equal(second.evidence?.targetId, 'job-only');
  assert.equal(second.evidence?.status, 'failed');
});

type AssertExact<Actual, Expected> =
  (<T>() => T extends Actual ? 1 : 2) extends
  (<T>() => T extends Expected ? 1 : 2)
    ? (<T>() => T extends Expected ? 1 : 2) extends
      (<T>() => T extends Actual ? 1 : 2)
      ? true
      : false
    : false;

const persistentStateIsUnified: AssertExact<PersistentAttemptStateV2, TaskExecutionState> = true;
const backgroundStateIsUnified: AssertExact<BackgroundTaskState, TaskExecutionState> = true;
const liveStateIsUnified: AssertExact<LiveTaskState, TaskExecutionState> = true;

test('S18 task execution states and bus terminal-state mapping are equivalent', () => {
  void persistentStateIsUnified;
  void backgroundStateIsUnified;
  void liveStateIsUnified;

  assert.deepEqual(TASK_EXECUTION_STATES, ['queued', 'running', 'completed', 'failed', 'cancelled', 'unknown']);
  assert.equal(isTerminalTaskState('queued'), false);
  assert.equal(isTerminalTaskState('running'), false);
  assert.equal(isTerminalTaskState('completed'), true);
  assert.equal(isTerminalTaskState('failed'), true);
  assert.equal(isTerminalTaskState('cancelled'), true);
  assert.equal(isTerminalTaskState('unknown'), false);

  const cases: ReadonlyArray<{
    readonly phase: BusTaskPhase;
    readonly state: TaskExecutionState;
    readonly terminal: boolean;
  }> = [
    { phase: { kind: 'queued' }, state: 'queued', terminal: false },
    { phase: { kind: 'running_local' }, state: 'running', terminal: false },
    { phase: { kind: 'handed_off', asyncTargetId: 'job-1' }, state: 'running', terminal: false },
    { phase: { kind: 'cancelling', prior: { kind: 'running_local' } }, state: 'running', terminal: false },
    { phase: { kind: 'unknown' }, state: 'unknown', terminal: false },
    { phase: { kind: 'completed' }, state: 'completed', terminal: true },
    { phase: { kind: 'failed' }, state: 'failed', terminal: true },
    { phase: { kind: 'cancelled' }, state: 'cancelled', terminal: true },
  ];
  for (const entry of cases) {
    assert.equal(lifecycleStateOf(entry.phase), entry.state);
    assert.equal(isTerminalBusPhase(entry.phase), entry.terminal);
    assert.equal(isTerminalTaskState(entry.state), entry.terminal);
  }
});

test('S16.1 FrontedAgent and CascadeAgent forward setNativeSettledHandler to inner provider', () => {
  const registered: Array<((event: HostSettledEvent) => void) | null> = [];
  const inner: AgentProvider = {
    name: 'stub-inner',
    reply: async () => ({ text: 'ok', speech: 'ok' }),
    setNativeSettledHandler(cb) {
      registered.push(cb);
    },
  };
  const fronted = new FrontedAgent({ inner, apiKey: '', log: () => {} });
  const cascade = new CascadeAgent({ inner, apiKey: '', log: () => {} });

  const handlerA = (_event: HostSettledEvent): void => {};
  const handlerB = (_event: HostSettledEvent): void => {};
  fronted.setNativeSettledHandler(handlerA);
  fronted.setNativeSettledHandler(null);
  cascade.setNativeSettledHandler(handlerB);
  cascade.setNativeSettledHandler(null);

  assert.deepEqual(registered, [handlerA, null, handlerB, null]);
});
