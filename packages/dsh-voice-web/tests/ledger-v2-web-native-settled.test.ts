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
import type { AnnounceMeta, BackgroundTaskReport } from '../src/voice/providers.ts';
import type { HostSettledEvent } from '../src/voice/session/types.ts';

const WORK = 'C:/voice-work';
const SESSION_ID = 'sess-web-1';
const TEST_OPTIONS = { timeout: 10_000 };

function delay(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

async function until(ready: () => boolean): Promise<void> {
  const deadline = Date.now() + 4_000;
  while (!ready()) {
    if (Date.now() > deadline) {
      throw new Error('Condition did not become true within 4 seconds');
    }
    await delay(5);
  }
}

function whenAborted(signal: AbortSignal): Promise<void> {
  if (signal.aborted) return Promise.resolve();
  return new Promise((resolve) => {
    signal.addEventListener('abort', () => resolve(), { once: true });
  });
}

class LiveFollow {
  private readonly frames: HostSessionFollowFrame[] = [];
  private wake: (() => void) | undefined;

  push(frame: HostSessionFollowFrame): void {
    this.frames.push(frame);
    const wake = this.wake;
    this.wake = undefined;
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

function eventFrame(
  seq: number,
  type: string,
  data: Record<string, unknown>,
): HostSessionFollowFrame {
  return {
    type: 'event',
    event: { type, seq, sessionId: SESSION_ID, data },
  };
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
    message: { id, source, content },
  });
}

function turnStart(seq: number, turn: number): HostSessionFollowFrame {
  return eventFrame(seq, 'turn/start', { turn });
}

function turnEnd(seq: number, turn: number): HostSessionFollowFrame {
  return eventFrame(seq, 'turn/end', { turn, reason: { kind: 'stop' } });
}

function foregroundFrames(): HostSessionFollowFrame[] {
  return [
    { type: 'snapshot', cursor: 1, records: [], hasMore: false },
    assistantFrame(2, '初始化完成'),
    turnEnd(3, 1),
  ];
}

class MockController implements HostSessionController {
  private followCount = 0;
  readonly watcher = new LiveFollow();

  async list(): Promise<{ readonly items: readonly HostSessionSummary[] }> {
    return {
      items: [{ sessionId: SESSION_ID, cwd: WORK, updatedAt: 1 }],
    };
  }

  async create(request: {
    readonly cwd: string;
    readonly sessionId?: string;
  }): Promise<HostSessionSummary> {
    return {
      sessionId: request.sessionId ?? SESSION_ID,
      cwd: request.cwd,
      updatedAt: 1,
    };
  }

  async prompt(
    _request: {
      readonly requestId: string;
      readonly sessionId: string;
      readonly mode: 'queue' | 'steer';
      readonly content: readonly HostPromptPart[];
      readonly clientTimeZone?: string;
    },
    _signal: AbortSignal,
  ): Promise<{ readonly accepted: true }> {
    return { accepted: true };
  }

  async cancel(_request: { readonly sessionId: string }): Promise<{ readonly accepted: true }> {
    return { accepted: true };
  }

  follow(
    _request: {
      readonly address: { readonly kind: 'session'; readonly sessionId: string };
      readonly assistantStream?: true;
      readonly maxMessages?: number;
    },
    signal: AbortSignal,
  ): AsyncIterable<HostSessionFollowFrame> {
    this.followCount += 1;
    if (this.followCount === 1) {
      return this.watcher.stream(signal);
    }

    return {
      async *[Symbol.asyncIterator]() {
        yield* foregroundFrames();
      },
    };
  }
}

async function startAgent(
  t: TestContext,
  options: {
    readonly ledger?: FileBackgroundTaskLedgerV2;
    readonly onNativeSettled?: (event: HostSettledEvent) => void;
  } = {},
): Promise<{ agent: InProcessDshAgent; controller: MockController }> {
  const controller = new MockController();
  const agent = new InProcessDshAgent({
    controller,
    workDir: WORK,
    sessionId: SESSION_ID,
    ledger: options.ledger,
    watchSpontaneous: true,
    log: () => {},
  });
  t.after(() => agent.dispose());

  if (options.onNativeSettled !== undefined) {
    agent.setNativeSettledHandler(options.onNativeSettled);
  }

  await agent.reply('初始化');
  controller.watcher.push({
    type: 'snapshot',
    cursor: 10,
    records: [],
    hasMore: false,
  });

  return { agent, controller };
}

async function createLedger(t: TestContext, epoch = 'web-epoch-1'): Promise<{
  ledger: FileBackgroundTaskLedgerV2;
  filePath: string;
  directory: string;
}> {
  const directory = await mkdtemp(join(tmpdir(), 'ledger-v2-web-native-settled-'));
  const filePath = join(directory, 'ledger.jsonl');
  const ledger = FileBackgroundTaskLedgerV2.open({ file: filePath, processEpoch: epoch });
  t.after(async () => {
    ledger.close();
    await rm(directory, { recursive: true, force: true });
  });
  return { ledger, filePath, directory };
}

function seedRunningTask(
  ledger: FileBackgroundTaskLedgerV2,
  taskId: string,
  attemptId: string,
  targetId: string,
): void {
  ledger.create({
    taskId,
    attemptId,
    query: `work for ${targetId}`,
    source: 'tool_call',
    silent: false,
  });
  ledger.start(taskId, attemptId);
  ledger.bindHandoff(taskId, attemptId, {
    kind: 'job',
    asyncTargetId: targetId,
    delegated: true,
  });
}

function pushToolJobsTurn(
  watcher: LiveFollow,
  seq: number,
  id: string,
  text: string,
  assistant: string,
  source: Record<string, unknown> = { kind: 'tool-jobs', form: 'notice' },
): void {
  watcher.push(turnStart(seq, seq));
  watcher.push(userNotice(seq + 1, id, source, text));
  watcher.push(assistantFrame(seq + 2, assistant));
  watcher.push(turnEnd(seq + 3, seq));
}

test('S16.1 web watcher delivers valid job/settled events and filters ignored events', TEST_OPTIONS, async (t) => {
  const events: HostSettledEvent[] = [];
  const { controller } = await startAgent(t, {
    onNativeSettled: (event) => events.push(event),
  });
  const watcher = controller.watcher;

  watcher.push(eventFrame(11, 'job/settled', {
    jobId: 'job-web-fail',
    owner: SESSION_ID,
    status: 'failed',
    detail: 'command exited 1',
  }));
  await until(() => events.length === 1);
  assert.deepEqual(events[0], {
    targetId: 'job-web-fail',
    kind: 'job',
    status: 'failed',
    detail: 'command exited 1',
  });

  watcher.push(eventFrame(12, 'job/settled', {
    jobId: 'job-web-to',
    owner: SESSION_ID,
    status: 'timed_out',
  }));
  watcher.push(eventFrame(13, 'job/settled', {
    jobId: 'job-web-ok',
    owner: SESSION_ID,
    status: 'completed',
  }));
  await until(() => events.length === 3);
  assert.equal(events[1]?.targetId, 'job-web-to');
  assert.equal(events[1]?.status, 'failed');
  assert.equal(events[2]?.targetId, 'job-web-ok');
  assert.equal(events[2]?.status, 'completed');

  watcher.push(eventFrame(14, 'job/settled', {
    jobId: 'job-web-foreign',
    owner: 'other-sess',
    status: 'failed',
  }));
  watcher.push(eventFrame(15, 'job/settled', {
    jobId: 'job-web-teardown',
    owner: SESSION_ID,
    status: 'failed',
    cause: 'teardown',
  }));
  watcher.push(eventFrame(16, 'job/settled', {
    jobId: 'job-web-kill-cause',
    owner: SESSION_ID,
    status: 'failed',
    cause: 'kill',
  }));
  watcher.push(eventFrame(17, 'job/settled', {
    jobId: 'job-web-killed',
    owner: SESSION_ID,
    status: 'killed',
  }));
  watcher.push(eventFrame(18, 'job/settled', {
    jobId: 'job-web-sentinel',
    owner: SESSION_ID,
    status: 'completed',
  }));
  await until(() => events.some((event) => event.targetId === 'job-web-sentinel'));
  assert.equal(events.length, 4);
  assert.equal(events[3]?.targetId, 'job-web-sentinel');
});

test('S16.1 web watcher delivers valid subagent.finished events and filters ignored events', TEST_OPTIONS, async (t) => {
  const events: HostSettledEvent[] = [];
  const { controller } = await startAgent(t, {
    onNativeSettled: (event) => events.push(event),
  });
  const watcher = controller.watcher;

  watcher.push(eventFrame(11, 'subagent.finished', {
    parentSessionId: SESSION_ID,
    childSessionId: 'child-web-fail',
    status: 'failed',
    lastAssistantMessage: '工具调用报错',
  }));
  await until(() => events.length === 1);
  assert.deepEqual(events[0], {
    targetId: 'child-web-fail',
    kind: 'continuable_subagent',
    status: 'failed',
    detail: '工具调用报错',
  });

  watcher.push(eventFrame(12, 'subagent.finished', {
    parentSessionId: SESSION_ID,
    childSessionId: 'child-web-cancelled',
    status: 'failed',
    stopReason: 'cancelled',
  }));
  watcher.push(eventFrame(13, 'subagent.finished', {
    parentSessionId: SESSION_ID,
    childSessionId: 'child-web-aborted',
    status: 'aborted',
  }));
  watcher.push(eventFrame(14, 'subagent.finished', {
    parentSessionId: 'other-parent',
    childSessionId: 'child-web-foreign',
    status: 'failed',
  }));
  watcher.push(eventFrame(15, 'subagent.finished', {
    parentSessionId: SESSION_ID,
    childSessionId: 'child-web-ok',
    status: 'completed',
    lastAssistantMessage: '完成',
  }));
  await until(() => events.some((event) => event.targetId === 'child-web-ok'));
  assert.equal(events.length, 2);
  assert.deepEqual(events[1], {
    targetId: 'child-web-ok',
    kind: 'continuable_subagent',
    status: 'completed',
    detail: '完成',
  });
});

test('S16.1 web online tool-jobs announcement preserves failed status and evidence', TEST_OPTIONS, async (t) => {
  const { controller, agent } = await startAgent(t);
  const announced: Array<{
    speech: string;
    emotion: string | undefined;
    meta: AnnounceMeta | undefined;
  }> = [];
  agent.setAnnouncer((speech, emotion, meta) => {
    announced.push({ speech, emotion, meta });
  });

  controller.watcher.push(eventFrame(11, 'job/settled', {
    jobId: 'job-online-fail',
    owner: SESSION_ID,
    status: 'failed',
  }));
  pushToolJobsTurn(
    controller.watcher,
    12,
    'notice-online-fail',
    'background job job-online-fail failed',
    '后台构建失败了',
  );
  await until(() => announced.length === 1);

  assert.equal(announced[0]?.meta?.targetId, 'job-online-fail');
  assert.equal(announced[0]?.meta?.status, 'failed');
  assert.equal(announced[0]?.meta?.evidences?.[0]?.status, 'failed');
});

test('S16.2 and S16.3 offline native settlement enqueues a correlated announcement once', TEST_OPTIONS, async (t) => {
  const { ledger } = await createLedger(t);
  seedRunningTask(ledger, 'task-off-a1', 'att-off-a1', 'job-off-a1');
  const { controller } = await startAgent(t, { ledger });
  const watcher = controller.watcher;

  watcher.push(eventFrame(11, 'job/settled', {
    jobId: 'job-off-a1',
    owner: SESSION_ID,
    status: 'failed',
    detail: '磁盘满',
  }));
  await until(() => ledger.get('task-off-a1')?.attempts[0]?.state === 'failed');

  const failedAttempt = ledger.get('task-off-a1')?.attempts[0];
  assert.equal(failedAttempt?.result?.status, 'failed');
  assert.equal(failedAttempt?.result?.summary.includes('磁盘满'), true);
  assert.equal(ledger.outbox.listPending().length, 0);

  pushToolJobsTurn(
    watcher,
    12,
    'notice-off-a1',
    'background job job-off-a1 failed',
    '磁盘空间不足，构建失败',
  );
  await until(() => ledger.outbox.listPending().length === 1);

  const first = ledger.outbox.listPending()[0];
  assert.ok(first);
  assert.deepEqual(first.sourceRefs, [
    { taskId: 'task-off-a1', attemptId: 'att-off-a1' },
  ]);
  assert.equal(first.payload.speech.includes('磁盘空间不足，构建失败'), true);
  assert.equal(first.idempotencyKey?.includes('notice-off-a1'), true);

  pushToolJobsTurn(
    watcher,
    16,
    'notice-off-a1-dup',
    'background job job-off-a1 failed',
    '重复播报',
    { kind: 'tool-jobs', jobId: 'job-off-a1' },
  );
  pushToolJobsTurn(
    watcher,
    20,
    'notice-sched-sentinel',
    '',
    '哨兵提醒',
    { kind: 'schedule', scheduleId: 'sched-sentinel' },
  );
  await until(() => ledger.outbox.listAll().some((item) =>
    item.payload.speech.includes('哨兵提醒'),
  ));

  const taskAnnouncements = ledger.outbox.listAll().filter((item) =>
    item.sourceRefs.some((ref) => ref.taskId === 'task-off-a1'),
  );
  assert.equal(taskAnnouncements.length, 1);
});

test('S16.2 offline native settlement remains durable across a crash before any spontaneous turn', TEST_OPTIONS, async (t) => {
  const { ledger, filePath } = await createLedger(t);
  seedRunningTask(ledger, 'task-off-crash', 'att-off-crash', 'job-off-crash');
  const { agent, controller } = await startAgent(t, { ledger });

  controller.watcher.push(eventFrame(11, 'job/settled', {
    jobId: 'job-off-crash',
    owner: SESSION_ID,
    status: 'failed',
    detail: 'OOM',
  }));
  await until(() => ledger.get('task-off-crash')?.attempts[0]?.state === 'failed');

  agent.dispose();
  ledger.close();

  const reopened = FileBackgroundTaskLedgerV2.open({
    file: filePath,
    processEpoch: 'web-epoch-2',
  });
  t.after(() => reopened.close());

  const attempt = reopened.get('task-off-crash')?.attempts[0];
  assert.equal(attempt?.state, 'failed');
  assert.equal(attempt?.result?.status, 'failed');
  assert.equal(reopened.outbox.listPending().length, 0);
});

test('S16.3 offline fallback keeps failed status without native pre-settlement', TEST_OPTIONS, async (t) => {
  const { ledger } = await createLedger(t);
  seedRunningTask(ledger, 'task-off-direct', 'att-off-direct', 'job-off-direct');
  const { controller, agent } = await startAgent(t, { ledger });
  agent.setNativeSettledHandler(() => {});

  controller.watcher.push(eventFrame(11, 'job/settled', {
    jobId: 'job-off-direct',
    owner: SESSION_ID,
    status: 'failed',
  }));
  pushToolJobsTurn(
    controller.watcher,
    12,
    'notice-off-direct',
    'background job job-off-direct failed',
    '直接落账失败结论',
  );
  await until(() => ledger.outbox.listPending().length === 1);

  const attempt = ledger.get('task-off-direct')?.attempts[0];
  assert.equal(attempt?.state, 'failed');
  assert.equal(attempt?.result?.status, 'failed');
  assert.deepEqual(ledger.outbox.listPending()[0]?.sourceRefs, [
    { taskId: 'task-off-direct', attemptId: 'att-off-direct' },
  ]);
});

test('S16.2/S16.3 web offline subagent.finished, reconnect handoff to bus, and running+awaiting ambiguity', TEST_OPTIONS, async (t) => {
  const { ledger } = await createLedger(t);
  // Seed continuable_subagent task settled while offline, then reconnect bus before Phase B speech arrives
  ledger.create({
    taskId: 'task-sub-reconn',
    attemptId: 'att-sub-reconn',
    query: '子代理调研',
    source: 'tool_call',
    silent: false,
  });
  ledger.start('task-sub-reconn', 'att-sub-reconn');
  ledger.bindHandoff('task-sub-reconn', 'att-sub-reconn', {
    kind: 'continuable_subagent',
    asyncTargetId: 'child-reconn',
    childId: 'child-reconn',
    delegated: true,
  });

  const { agent, controller } = await startAgent(t, { ledger });
  const watcher = controller.watcher;

  // Phase A while offline (no announcer/handler)
  watcher.push(eventFrame(11, 'subagent.finished', {
    parentSessionId: SESSION_ID,
    childSessionId: 'child-reconn',
    status: 'completed',
    lastAssistantMessage: '子代理完成',
  }));
  await until(() => ledger.get('task-sub-reconn')?.attempts[0]?.state === 'completed');
  assert.equal(ledger.outbox.listPending().length, 0);

  // Reconnect a live BackgroundTaskBus sharing the same ledger before spontaneous turn arrives
  const reports: BackgroundTaskReport[] = [];
  const bus = new BackgroundTaskBus({
    runner: { async execute() { assert.fail('unused'); } },
    onReport: (report) => reports.push(report),
    ledger,
    log: () => {},
  });
  t.after(() => bus.dispose());
  agent.setNativeSettledHandler((event) => { bus.settleNativeExecution(event); });
  agent.setAnnouncer((speech, emotion, meta) => {
    bus.ingestExternalAnnouncement(speech, emotion, undefined, meta?.targetId, meta);
  });

  // Phase B arrives after reconnect: must bridge into Outbox AND deliver live report once
  pushToolJobsTurn(
    watcher,
    12,
    'notice-sub-reconn',
    '',
    '重连后收到子代理总结',
    { kind: 'subagent-settled', senderSessionId: 'child-reconn' },
  );
  await until(() => reports.length === 1);
  assert.equal(ledger.outbox.listPending().length, 1);
  assert.deepEqual(ledger.outbox.listPending()[0]?.sourceRefs, [
    { taskId: 'task-sub-reconn', attemptId: 'att-sub-reconn' },
  ]);

  // Detach back offline and verify running + awaiting ambiguity on same target rejects without guessing
  agent.setAnnouncer(null);
  agent.setNativeSettledHandler(null);
  seedRunningTask(ledger, 'task-amb-1', 'att-amb-1', 'job-shared');
  watcher.push(eventFrame(20, 'job/settled', {
    jobId: 'job-shared',
    owner: SESSION_ID,
    status: 'failed',
  }));
  await until(() => ledger.get('task-amb-1')?.attempts[0]?.state === 'failed');
  // Seed a second still-running task with the same target before the delayed speech arrives
  seedRunningTask(ledger, 'task-amb-2', 'att-amb-2', 'job-shared');
  pushToolJobsTurn(
    watcher,
    21,
    'notice-amb-shared',
    'background job job-shared failed',
    '歧义通知不应猜中运行中任务',
    { kind: 'tool-jobs', jobId: 'job-shared' },
  );
  pushToolJobsTurn(
    watcher,
    26,
    'notice-amb-sentinel',
    '',
    '哨兵到达',
    { kind: 'schedule', scheduleId: 'sched-amb' },
  );
  await until(() => ledger.outbox.listAll().some((item) => item.payload.speech.includes('哨兵到达')));
  assert.equal(ledger.get('task-amb-2')?.attempts[0]?.state, 'running');
  assert.equal(
    ledger.outbox.listAll().some((item) =>
      item.sourceRefs.some((ref) => ref.taskId === 'task-amb-1' || ref.taskId === 'task-amb-2')),
    false,
  );
});
