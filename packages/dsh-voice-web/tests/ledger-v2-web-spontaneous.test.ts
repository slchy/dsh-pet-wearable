import assert from 'node:assert/strict';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test, type TestContext } from 'node:test';

import {
  InProcessDshAgent,
  type HostPromptPart,
  type HostSessionController,
  type HostSessionFollowFrame,
  type HostSessionSummary,
} from '../src/in-process-agent.ts';
import { BackgroundTaskBus } from '../src/voice/background-task-bus.ts';
import { FileBackgroundTaskLedgerV2 } from '../src/voice/background-task-ledger-v2.ts';
import type { AnnounceMeta } from '../src/voice/providers.ts';

const WORK = 'C:/voice-work';
const OPTS = { timeout: 5_000 };

function delay(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

async function until(ready: () => boolean): Promise<void> {
  const deadline = Date.now() + 2_000;
  while (!ready()) {
    if (Date.now() > deadline) throw new Error('Condition did not become true within 2 seconds');
    await delay(5);
  }
}

function whenAborted(signal: AbortSignal): Promise<void> {
  if (signal.aborted) return Promise.resolve();
  return new Promise((resolve) => {
    signal.addEventListener('abort', () => resolve(), { once: true });
  });
}

function plainFrames(text: string, cursor = 1): HostSessionFollowFrame[] {
  return [
    { type: 'snapshot', cursor, records: [], hasMore: false },
    {
      type: 'assistant-stream',
      frame: { type: 'chunk', chunk: { type: 'text-delta', text } },
    },
    {
      type: 'event',
      event: {
        type: 'assistant/message',
        seq: cursor + 1,
        data: { message: { content: [{ type: 'text', text }] } },
      },
    },
    {
      type: 'event',
      event: {
        type: 'turn/end',
        seq: cursor + 2,
        data: { turn: 1, reason: { kind: 'stop' } },
      },
    },
  ];
}

function eventFrame(
  seq: number,
  type: string,
  data: Record<string, unknown>,
): HostSessionFollowFrame {
  return { type: 'event', event: { type, seq, sessionId: 'sess-1', data } };
}

function assistantFrame(seq: number, text: string): HostSessionFollowFrame {
  return eventFrame(seq, 'assistant/message', {
    message: { content: [{ type: 'text', text }] },
  });
}

function userNotice(
  seq: number,
  id: string,
  source: Record<string, unknown>,
  text = '',
): HostSessionFollowFrame {
  const content = text === '' ? [] : [{ type: 'text', text }];
  return eventFrame(seq, 'user/message', {
    id,
    source,
    content,
    role: 'user',
    message: {
      id,
      source,
      content,
    },
  });
}

class LiveFollow {
  private readonly frames: HostSessionFollowFrame[] = [];
  private wake: (() => void) | null = null;

  push(frame: HostSessionFollowFrame): void {
    this.frames.push(frame);
    const wake = this.wake;
    this.wake = null;
    wake?.();
  }

  stream(signal: AbortSignal): AsyncIterable<HostSessionFollowFrame> {
    const self = this;
    return {
      async *[Symbol.asyncIterator]() {
        while (!signal.aborted) {
          if (self.frames.length === 0) {
            await Promise.race([
              new Promise<void>((resolve) => {
                self.wake = resolve;
              }),
              whenAborted(signal),
            ]);
            continue;
          }
          const frame = self.frames.shift();
          if (frame !== undefined) yield frame;
        }
      },
    };
  }
}

class MockController implements HostSessionController {
  readonly creates: Array<{ cwd?: string; sessionId?: string; agentPreset?: string }> = [];
  readonly prompts: Array<{
    requestId: string;
    sessionId: string;
    mode: 'queue' | 'steer';
    content: readonly HostPromptPart[];
  }> = [];
  readonly cancels: Array<{ sessionId: string }> = [];
  readonly follows: string[] = [];
  items: HostSessionSummary[] = [];

  private readonly scripts: Array<
    (signal: AbortSignal) => AsyncIterable<HostSessionFollowFrame>
  > = [];
  private created = 0;

  enqueue(frames: readonly HostSessionFollowFrame[]): void {
    this.scripts.push(() => ({
      async *[Symbol.asyncIterator]() {
        yield* frames;
      },
    }));
  }

  enqueueScript(
    script: (signal: AbortSignal) => AsyncIterable<HostSessionFollowFrame>,
  ): void {
    this.scripts.push(script);
  }

  list(
    _request: Record<string, never>,
    _signal: AbortSignal,
  ): Promise<{ readonly items: readonly HostSessionSummary[] }> {
    return Promise.resolve({ items: this.items });
  }

  create(
    request: { readonly cwd?: string; readonly sessionId?: string; readonly agentPreset?: string },
  ): Promise<{ readonly sessionId: string }> {
    this.creates.push({ ...request });
    this.created += 1;
    return Promise.resolve({ sessionId: request.sessionId ?? `sess-${this.created}` });
  }

  prompt(
    request: {
      readonly requestId: string;
      readonly sessionId: string;
      readonly mode: 'queue' | 'steer';
      readonly content: readonly HostPromptPart[];
      readonly clientTimeZone?: string;
    },
    _signal: AbortSignal,
  ): Promise<{ readonly accepted: true }> {
    this.prompts.push({
      requestId: request.requestId,
      sessionId: request.sessionId,
      mode: request.mode,
      content: request.content,
    });
    return Promise.resolve({ accepted: true });
  }

  cancel(request: { readonly sessionId: string }): { readonly accepted: true } {
    this.cancels.push({ sessionId: request.sessionId });
    return { accepted: true };
  }

  follow(
    request: {
      readonly address: { readonly kind: 'session'; readonly sessionId: string };
      readonly assistantStream?: true;
      readonly maxMessages?: number;
    },
    signal: AbortSignal,
  ): AsyncIterable<HostSessionFollowFrame> {
    this.follows.push(request.address.sessionId);
    const script = this.scripts.shift();
    if (script === undefined) throw new Error('No follow script was queued');
    return script(signal);
  }
}

async function createLedger(t: TestContext): Promise<{
  ledger: FileBackgroundTaskLedgerV2;
  directory: string;
}> {
  const directory = await mkdtemp(join(tmpdir(), 'ledger-v2-web-spontaneous-'));
  const ledger = FileBackgroundTaskLedgerV2.open({
    file: join(directory, 'ledger.jsonl'),
    processEpoch: 'web-spontaneous-test',
  });
  t.after(async () => {
    ledger.close();
    await rm(directory, { recursive: true, force: true });
  });
  return { ledger, directory };
}

function seedRunning(
  ledger: FileBackgroundTaskLedgerV2,
  targetId: string,
  query = `work for ${targetId}`,
): { taskId: string; attemptId: string } {
  const ref = ledger.create({ query, source: 'tool_call', silent: false, dshSessionId: 'sess-1' });
  ledger.start(ref.taskId, ref.attemptId);
  ledger.bindHandoff(ref.taskId, ref.attemptId, {
    kind: 'continuable_subagent',
    asyncTargetId: targetId,
    childId: targetId,
    parentSessionId: 'sess-1',
    dshSessionId: 'sess-1',
    delegated: true,
  });
  return ref;
}

async function startWatcher(
  agent: InProcessDshAgent,
  mock: MockController,
  watcher: LiveFollow,
): Promise<void> {
  mock.enqueueScript((signal) => watcher.stream(signal));
  mock.enqueue(plainFrames('在的', 1));
  await agent.reply('在吗');
  watcher.push({ type: 'snapshot', cursor: 100, records: [], hasMore: false });
  await delay(10);
}

function attemptFor(
  ledger: FileBackgroundTaskLedgerV2,
  taskId: string,
): string | undefined {
  const task = ledger.get(taskId);
  return task?.attempts.find(
    (attempt) => attempt.attemptId === task.activeAttemptId,
  )?.state;
}

test('S13.1 agent-message progress leaves the attempt running and the later settled notice completes it', OPTS, async (t) => {
  const { ledger } = await createLedger(t);
  const mock = new MockController();
  const watcher = new LiveFollow();
  const bus = new BackgroundTaskBus({
    runner: {
      async execute() {
        return {
          text: '',
          speech: '',
          asyncDispatched: true,
          asyncTargetId: 'child-w1',
          asyncChildId: 'child-w1',
          asyncParentSessionId: 'sess-1',
          asyncDshSessionId: 'sess-1',
          asyncKind: 'continuable_subagent',
        };
      },
    },
    onReport: () => {},
    ledger,
  });
  t.after(() => bus.dispose());

  const handle = bus.dispatch({
    query: '查找资料',
    source: 'tool_call',
    turnNo: 1,
  });
  await until(() => {
    const task = ledger.get(handle.taskId);
    const active = task?.attempts.find((entry) => entry.attemptId === task.activeAttemptId);
    return active?.state === 'running' && active.binding?.asyncTargetId === 'child-w1';
  });
  const taskId = handle.taskId;
  const task = ledger.get(taskId);
  assert.ok(task);
  const attemptId = task.activeAttemptId;

  const received: Array<{
    speech: string;
    emotion: string | undefined;
    meta: AnnounceMeta | undefined;
  }> = [];
  const agent = new InProcessDshAgent({
    controller: mock,
    workDir: WORK,
    watchSpontaneous: true,
    ledger,
    outbox: ledger.outbox,
  });
  t.after(() => agent.dispose());
  agent.setAnnouncer((speech, emotion, meta) => {
    received.push({ speech, emotion, meta });
    bus.ingestExternalAnnouncement(speech, emotion, undefined, meta?.targetId, meta);
  });

  await startWatcher(agent, mock, watcher);
  watcher.push(eventFrame(101, 'turn/start', { turn: 2 }));
  watcher.push(userNotice(102, 'notice-web-prog', {
    kind: 'agent-message',
    form: 'relay',
    senderSessionId: 'child-w1',
  }));
  watcher.push(assistantFrame(103, '正在跑第一步'));
  watcher.push(eventFrame(104, 'turn/end', { turn: 2, reason: { kind: 'stop' } }));
  await until(() => received.length === 1);

  assert.equal(received.length, 1);
  assert.equal(received[0]?.meta?.isProgress, true);
  assert.equal(received[0]?.meta?.sourceKind, 'agent-message');
  assert.equal(received[0]?.meta?.noticeId, 'notice-web-prog');
  assert.equal(received[0]?.meta?.evidences?.length, 1);
  assert.equal(attemptFor(ledger, taskId), 'running');
  assert.equal(ledger.outbox.listAll().length, 0);

  watcher.push(eventFrame(105, 'turn/start', { turn: 3 }));
  watcher.push(userNotice(106, 'notice-web-done', {
    kind: 'subagent-settled',
    form: 'notice',
    senderSessionId: 'child-w1',
  }));
  watcher.push(assistantFrame(107, '全部查完了'));
  watcher.push(eventFrame(108, 'turn/end', { turn: 3, reason: { kind: 'stop' } }));
  await until(() => received.length === 2);

  assert.equal(received.length, 2);
  assert.equal(received[1]?.meta?.isProgress, false);
  assert.equal(received[1]?.meta?.sourceKind, 'subagent-settled');
  assert.equal(received[1]?.meta?.noticeId, 'notice-web-done');
  assert.equal(attemptFor(ledger, taskId), 'completed');
  const pending = ledger.outbox.listPending();
  assert.equal(pending.length, 1);
  assert.equal(pending[0]?.sourceRefs.some(
    (ref) => ref.taskId === taskId && ref.attemptId === attemptId,
  ), true);
});

test('S13.1 same-turn relay then settled notice retains substantive text and terminal evidence', OPTS, async (t) => {
  const mock = new MockController();
  const watcher = new LiveFollow();
  const agent = new InProcessDshAgent({
    controller: mock,
    workDir: WORK,
    watchSpontaneous: true,
  });
  t.after(() => agent.dispose());
  const received: Array<{ speech: string; meta: AnnounceMeta | undefined }> = [];
  agent.setAnnouncer((speech, _emotion, meta) => {
    received.push({ speech, meta });
  });
  await startWatcher(agent, mock, watcher);

  watcher.push(eventFrame(101, 'turn/start', { turn: 2 }));
  watcher.push(userNotice(102, 'n-step1', {
    kind: 'agent-message',
    senderSessionId: 'child-same',
  }));
  watcher.push(assistantFrame(103, '完整结论在此'));
  watcher.push(eventFrame(104, 'step/end', { step: 1 }));
  watcher.push(userNotice(105, 'n-step2', {
    kind: 'subagent-settled',
    senderSessionId: 'child-same',
  }));
  watcher.push(assistantFrame(106, '[平静][ASYNC]'));
  watcher.push(eventFrame(107, 'turn/end', { turn: 2, reason: { kind: 'stop' } }));
  await until(() => received.length === 1);

  assert.equal(received.length, 1);
  assert.equal(received[0]?.speech, '完整结论在此');
  assert.equal(received[0]?.meta?.sourceKind, 'subagent-settled');
  assert.equal(received[0]?.meta?.isProgress, false);
  assert.equal(received[0]?.meta?.noticeId, 'n-step2');
});

test('S13.1 tool-jobs correlate settled jobs, retain multiple evidences, and validate task result envelopes', OPTS, async (t) => {
  const mock = new MockController();
  const watcher = new LiveFollow();
  const agent = new InProcessDshAgent({
    controller: mock,
    workDir: WORK,
    watchSpontaneous: true,
  });
  t.after(() => agent.dispose());
  const received: Array<{ speech: string; meta: AnnounceMeta | undefined }> = [];
  agent.setAnnouncer((speech, _emotion, meta) => {
    received.push({ speech, meta });
  });
  await startWatcher(agent, mock, watcher);

  watcher.push(eventFrame(101, 'job/settled', {
    jobId: 'pwsh-a',
    owner: 'sess-1',
    status: 'completed',
  }));
  watcher.push(eventFrame(102, 'job/settled', {
    jobId: 'pwsh-b',
    owner: 'sess-1',
    status: 'completed',
  }));
  watcher.push(eventFrame(103, 'turn/start', { turn: 2 }));
  watcher.push(userNotice(104, 'n-ja', { kind: 'tool-jobs' }, 'background job pwsh-a finished'));
  watcher.push(userNotice(
    105,
    'n-jb',
    { kind: 'tool-jobs' },
    'background job pwsh-b finished and background job pwsh-spoof finished',
  ));
  watcher.push(assistantFrame(106, '两个任务都结束了'));
  watcher.push(eventFrame(107, 'turn/end', { turn: 2, reason: { kind: 'stop' } }));
  await until(() => received.length === 1);

  const evidences = received[0]?.meta?.evidences ?? [];
  assert.equal(evidences.length, 2);
  assert.deepEqual(evidences.map((evidence) => evidence.targetId).sort(), ['pwsh-a', 'pwsh-b']);
  assert.equal(evidences.every((evidence) =>
    evidence.kind === 'job'
    && evidence.sourceKind === 'tool-jobs'
    && evidence.isProgress === false), true);
  assert.deepEqual(
    evidences.map((evidence) => evidence.noticeId).sort(),
    ['n-ja', 'n-jb'],
  );

  watcher.push(eventFrame(108, 'turn/start', { turn: 3 }));
  watcher.push(userNotice(109, 'n-envelope', {
    kind: 'subagent-settled',
    senderSessionId: 'child-envelope',
  }));
  watcher.push(assistantFrame(110, [
    '【TASK_RESULT】',
    'taskId=task-envelope',
    'attemptId=attempt-envelope',
    'childId=child-envelope',
    'body=真正的结果',
  ].join('\n')));
  watcher.push(eventFrame(111, 'turn/end', { turn: 3, reason: { kind: 'stop' } }));
  await until(() => received.length === 2);
  assert.equal(received[1]?.speech.includes('【TASK_RESULT】'), false);
  assert.equal(received[1]?.speech.includes('真正的结果'), true);
  assert.equal(received[1]?.meta?.taskId, 'task-envelope');
  assert.equal(received[1]?.meta?.attemptId, 'attempt-envelope');
  assert.equal(received[1]?.meta?.childId, 'child-envelope');

  watcher.push(eventFrame(112, 'turn/start', { turn: 4 }));
  watcher.push(userNotice(113, 'n-malformed', {
    kind: 'subagent-settled',
    senderSessionId: 'child-malformed',
  }));
  watcher.push(assistantFrame(114, '【TASK_RESULT】not-valid\n不应播报'));
  watcher.push(eventFrame(115, 'turn/end', { turn: 4, reason: { kind: 'stop' } }));
  await delay(50);
  assert.equal(received.length, 2);

  // Explicit tool-jobs notice for pwsh-explicit must not absorb an unrelated job_output read.
  watcher.push(eventFrame(116, 'turn/start', { turn: 5 }));
  watcher.push(userNotice(117, 'n-explicit', { kind: 'tool-jobs', jobId: 'pwsh-explicit' }));
  watcher.push(eventFrame(118, 'tool/call', {
    name: 'job_output',
    arguments: '{"job_id":"pwsh-unrelated"}',
  }));
  watcher.push(assistantFrame(119, '明确作业完成'));
  watcher.push(eventFrame(120, 'turn/end', { turn: 5, reason: { kind: 'stop' } }));
  await until(() => received.length === 3);
  assert.deepEqual(
    (received[2]?.meta?.evidences ?? []).map((evidence) => evidence.targetId),
    ['pwsh-explicit'],
  );
});

test('S13.1 same-turn settled followed by late agent-message never downgrades evidence or overwrites text', OPTS, async (t) => {
  const mock = new MockController();
  const watcher = new LiveFollow();
  const agent = new InProcessDshAgent({
    controller: mock,
    workDir: WORK,
    watchSpontaneous: true,
  });
  t.after(() => agent.dispose());
  const received: Array<{ speech: string; meta: AnnounceMeta | undefined }> = [];
  agent.setAnnouncer((speech, _emotion, meta) => {
    received.push({ speech, meta });
  });
  await startWatcher(agent, mock, watcher);

  watcher.push(eventFrame(101, 'turn/start', { turn: 2 }));
  watcher.push(userNotice(102, 'n-rev-settled', {
    kind: 'subagent-settled',
    senderSessionId: 'child-rev',
  }));
  watcher.push(assistantFrame(103, '终局结论'));
  watcher.push(eventFrame(104, 'step/end', { step: 1 }));
  watcher.push(userNotice(105, 'n-rev-progress', {
    kind: 'agent-message',
    senderSessionId: 'child-rev',
  }));
  watcher.push(assistantFrame(106, '晚到进度文案'));
  watcher.push(eventFrame(107, 'turn/end', { turn: 2, reason: { kind: 'stop' } }));
  await until(() => received.length === 1);

  assert.equal(received[0]?.speech, '终局结论');
  assert.equal(received[0]?.meta?.sourceKind, 'subagent-settled');
  assert.equal(received[0]?.meta?.isProgress, false);
  assert.equal(received[0]?.meta?.noticeId, 'n-rev-settled');
});

test('S13.2 reply includes async handoff metadata for subagents and jobs', OPTS, async (t) => {
  const mock = new MockController();
  const agent = new InProcessDshAgent({ controller: mock, workDir: WORK });
  t.after(() => agent.dispose());

  mock.enqueue([
    { type: 'snapshot', cursor: 1, records: [], hasMore: false },
    eventFrame(2, 'subagent/catalog', { childId: 'child-meta-1', label: 'research' }),
    assistantFrame(3, '[平静][ASYNC]'),
    eventFrame(4, 'turn/end', { turn: 1, reason: { kind: 'stop' } }),
  ]);
  const subagent = await agent.reply('派发子代理');
  assert.equal(subagent.asyncDispatched, true);
  assert.equal(subagent.asyncTargetId, 'child-meta-1');
  assert.equal(subagent.asyncKind, 'continuable_subagent');
  assert.equal(subagent.asyncChildId, 'child-meta-1');
  assert.equal(subagent.asyncParentSessionId, 'sess-1');

  mock.enqueue([
    { type: 'snapshot', cursor: 10, records: [], hasMore: false },
    eventFrame(11, 'job/registered', { jobId: 'job-meta-1', kind: 'pwsh', label: 'build' }),
    assistantFrame(12, '[平静][ASYNC]'),
    eventFrame(13, 'turn/end', { turn: 2, reason: { kind: 'stop' } }),
  ]);
  const job = await agent.reply('派发后台作业');
  assert.equal(job.asyncDispatched, true);
  assert.equal(job.asyncTargetId, 'job-meta-1');
  assert.equal(job.asyncKind, 'job');
  assert.equal(job.asyncParentSessionId, 'sess-1');
});

test('S14.1 offline terminal evidence settles with sourceRefs while progress and unknown targets do not leak', OPTS, async (t) => {
  const { ledger } = await createLedger(t);
  const ref = seedRunning(ledger, 'child-off-1');
  const mock = new MockController();
  const watcher = new LiveFollow();
  const agent = new InProcessDshAgent({
    controller: mock,
    workDir: WORK,
    watchSpontaneous: true,
    ledger,
    outbox: ledger.outbox,
  });
  t.after(() => agent.dispose());
  await startWatcher(agent, mock, watcher);

  watcher.push(eventFrame(101, 'turn/start', { turn: 2 }));
  watcher.push(userNotice(102, 'notice-off-prog', {
    kind: 'agent-message',
    form: 'relay',
    senderSessionId: 'child-off-1',
  }));
  watcher.push(assistantFrame(103, '仍在执行'));
  watcher.push(eventFrame(104, 'turn/end', { turn: 2, reason: { kind: 'stop' } }));
  await delay(40);
  assert.equal(attemptFor(ledger, ref.taskId), 'running');
  assert.equal(ledger.outbox.listAll().length, 0);

  watcher.push(eventFrame(105, 'turn/start', { turn: 3 }));
  watcher.push(userNotice(106, 'notice-off-done', {
    kind: 'subagent-settled',
    form: 'notice',
    senderSessionId: 'child-off-1',
  }));
  watcher.push(assistantFrame(107, '离线查好了'));
  watcher.push(eventFrame(108, 'turn/end', { turn: 3, reason: { kind: 'stop' } }));
  await until(() => attemptFor(ledger, ref.taskId) === 'completed');

  let pending = ledger.outbox.listPending();
  assert.equal(pending.length, 1);
  assert.deepEqual(pending[0]?.sourceRefs, [{ taskId: ref.taskId, attemptId: ref.attemptId }]);
  assert.equal(pending[0]?.idempotencyKey, 'notice-off-done');

  watcher.push(eventFrame(109, 'turn/start', { turn: 4 }));
  watcher.push(userNotice(110, 'notice-unknown', {
    kind: 'subagent-settled',
    form: 'notice',
    senderSessionId: 'child-unknown',
  }));
  watcher.push(assistantFrame(111, '未知任务结果'));
  watcher.push(eventFrame(112, 'turn/end', { turn: 4, reason: { kind: 'stop' } }));
  await delay(40);
  assert.equal(ledger.outbox.listPending().length, 1);

  watcher.push(eventFrame(113, 'turn/start', { turn: 5 }));
  watcher.push(userNotice(114, 'notice-sched-1', { kind: 'schedule' }));
  watcher.push(assistantFrame(115, '到点喝水了'));
  watcher.push(eventFrame(116, 'turn/end', { turn: 5, reason: { kind: 'stop' } }));
  await until(() => ledger.outbox.listPending().length === 2);
  pending = ledger.outbox.listPending();
  assert.equal(pending.length, 2);
  assert.equal(pending[1]?.sourceRefs.length, 0);
  assert.equal(pending[1]?.idempotencyKey, 'notice-sched-1');

  // Replaying the same offline schedule noticeId must deduplicate.
  watcher.push(eventFrame(117, 'turn/start', { turn: 6 }));
  watcher.push(userNotice(118, 'notice-sched-1', { kind: 'schedule' }));
  watcher.push(assistantFrame(119, '到点喝水了'));
  watcher.push(eventFrame(120, 'turn/end', { turn: 6, reason: { kind: 'stop' } }));
  await delay(40);
  assert.equal(ledger.outbox.listPending().length, 2);
});

test('S14.1 offline strict envelope, N:1 batch, and ambiguity/retry/epoch fail-closed rules', OPTS, async (t) => {
  const { ledger, directory } = await createLedger(t);
  const envRef = seedRunning(ledger, 'child-env-off', 'envelope query');

  // Seed two running jobs for offline N:1 batch.
  const jobRefA = ledger.create({ query: 'job A', source: 'tool_call', silent: false, dshSessionId: 'sess-1' });
  ledger.start(jobRefA.taskId, jobRefA.attemptId);
  ledger.bindHandoff(jobRefA.taskId, jobRefA.attemptId, {
    kind: 'job',
    asyncTargetId: 'job-batch-a',
    dshSessionId: 'sess-1',
    delegated: true,
  });
  const jobRefB = ledger.create({ query: 'job B', source: 'tool_call', silent: false, dshSessionId: 'sess-1' });
  ledger.start(jobRefB.taskId, jobRefB.attemptId);
  ledger.bindHandoff(jobRefB.taskId, jobRefB.attemptId, {
    kind: 'job',
    asyncTargetId: 'job-batch-b',
    dshSessionId: 'sess-1',
    delegated: true,
  });

  // Seed ambiguous duplicate target (2 running tasks with same target) & retried task (attempts.length > 1).
  const dupA = seedRunning(ledger, 'child-dup');
  const dupB = seedRunning(ledger, 'child-dup');
  const retriedRef = seedRunning(ledger, 'child-retried');
  ledger.markUnknown(retriedRef.taskId, retriedRef.attemptId, 'lost');
  const retry2 = ledger.retry(retriedRef.taskId, 'user retry');
  ledger.start(retry2.taskId, retry2.attemptId);

  const mock = new MockController();
  const watcher = new LiveFollow();
  const agent = new InProcessDshAgent({
    controller: mock,
    workDir: WORK,
    watchSpontaneous: true,
    ledger,
    outbox: ledger.outbox,
  });
  t.after(() => agent.dispose());
  await startWatcher(agent, mock, watcher);

  // Strict offline envelope settles matching attempt with real sourceRefs.
  watcher.push(eventFrame(101, 'turn/start', { turn: 2 }));
  watcher.push(userNotice(102, 'notice-env-off', {
    kind: 'subagent-settled',
    senderSessionId: 'child-env-off',
  }));
  watcher.push(assistantFrame(103, [
    '【TASK_RESULT】',
    `taskId=${envRef.taskId}`,
    `attemptId=${envRef.attemptId}`,
    'childId=child-env-off',
    'body=离线信封结论',
  ].join('\n')));
  watcher.push(eventFrame(104, 'turn/end', { turn: 2, reason: { kind: 'stop' } }));
  await until(() => attemptFor(ledger, envRef.taskId) === 'completed');
  assert.equal(ledger.outbox.listPending().length, 1);
  assert.deepEqual(ledger.outbox.listPending()[0]?.sourceRefs, [envRef]);

  // Offline N:1 batch settles both jobs into one Outbox announcement with sorted batch idempotencyKey.
  watcher.push(eventFrame(105, 'job/settled', { jobId: 'job-batch-a', owner: 'sess-1', status: 'completed' }));
  watcher.push(eventFrame(106, 'job/settled', { jobId: 'job-batch-b', owner: 'sess-1', status: 'completed' }));
  watcher.push(eventFrame(107, 'turn/start', { turn: 3 }));
  watcher.push(userNotice(108, 'n-batch-b', { kind: 'tool-jobs' }, 'background job job-batch-b finished'));
  watcher.push(userNotice(109, 'n-batch-a', { kind: 'tool-jobs' }, 'background job job-batch-a finished'));
  watcher.push(assistantFrame(110, '离线两个作业都完成了'));
  watcher.push(eventFrame(111, 'turn/end', { turn: 3, reason: { kind: 'stop' } }));
  await until(() => attemptFor(ledger, jobRefA.taskId) === 'completed' && attemptFor(ledger, jobRefB.taskId) === 'completed');
  const pendingAfterBatch = ledger.outbox.listPending();
  assert.equal(pendingAfterBatch.length, 2);
  assert.equal(pendingAfterBatch[1]?.sourceRefs.length, 2);
  assert.equal(pendingAfterBatch[1]?.idempotencyKey, 'n-batch-a|n-batch-b');

  // Ambiguous target (2 running tasks) and retried task (attempts.length === 2) must fail closed without sourceRefs: [].
  watcher.push(eventFrame(112, 'turn/start', { turn: 4 }));
  watcher.push(userNotice(113, 'n-dup', { kind: 'subagent-settled', senderSessionId: 'child-dup' }));
  watcher.push(assistantFrame(114, '歧义目标'));
  watcher.push(eventFrame(115, 'turn/end', { turn: 4, reason: { kind: 'stop' } }));
  watcher.push(eventFrame(116, 'turn/start', { turn: 5 }));
  watcher.push(userNotice(117, 'n-retried', { kind: 'subagent-settled', senderSessionId: 'child-retried' }));
  watcher.push(assistantFrame(118, '重试目标无信封'));
  watcher.push(eventFrame(119, 'turn/end', { turn: 5, reason: { kind: 'stop' } }));
  await delay(50);
  assert.equal(attemptFor(ledger, dupA.taskId), 'running');
  assert.equal(attemptFor(ledger, dupB.taskId), 'running');
  assert.equal(attemptFor(ledger, retriedRef.taskId), 'running');
  assert.equal(ledger.outbox.listPending().length, 2);
  void directory;
});
