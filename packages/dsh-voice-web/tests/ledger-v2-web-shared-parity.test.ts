import assert from 'node:assert/strict';
import { mkdtemp, readFile, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test, { type TestContext } from 'node:test';

import {
  InProcessDshAgent,
  type HostPromptPart,
  type HostSessionController,
  type HostSessionFollowFrame,
  type HostSessionSummary,
} from '../src/in-process-agent.ts';
import { FileBackgroundTaskLedgerV2 } from '../src/voice/background-task-ledger-v2.ts';
import { BackgroundTaskBus } from '../src/voice/background-task-bus.ts';
import {
  extractBackgroundJobIdsFromNotice,
  extractBackgroundJobIdsFromText,
} from '../src/voice/host-notice-parser.ts';
import type { AnnounceMeta } from '../src/voice/providers.ts';
import type { HostSettledEvent } from '../src/voice/session/types.ts';

const SESSION_ID = 'session-web-shared-parity';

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

class MockController implements HostSessionController {
  readonly watcher = new LiveFollow();
  private followCount = 0;

  async list(): Promise<{ readonly items: readonly HostSessionSummary[] }> {
    return {
      items: [{ sessionId: SESSION_ID, cwd: '.', updatedAt: 1 }],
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
    if (this.followCount === 1) return this.watcher.stream(signal);

    return {
      async *[Symbol.asyncIterator]() {
        yield { type: 'snapshot', cursor: 1, records: [], hasMore: false };
        yield {
          type: 'event',
          event: { type: 'turn/start', seq: 2, sessionId: SESSION_ID, data: { turn: 1 } },
        };
        yield {
          type: 'event',
          event: {
            type: 'assistant/message',
            seq: 3,
            sessionId: SESSION_ID,
            data: { message: { content: [{ type: 'text', text: '初始化完成' }] } },
          },
        };
        yield {
          type: 'event',
          event: {
            type: 'turn/end',
            seq: 4,
            sessionId: SESSION_ID,
            data: { turn: 1, reason: { kind: 'stop' } },
          },
        };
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

function settledFrame(
  seq: number,
  jobId: string,
  status: 'completed' | 'failed',
): HostSessionFollowFrame {
  return eventFrame(seq, 'job/settled', {
    jobId,
    owner: SESSION_ID,
    status,
  });
}

function turnStartFrame(seq: number, turn: number): HostSessionFollowFrame {
  return eventFrame(seq, 'turn/start', { turn });
}

function userNoticeFrame(
  seq: number,
  id: string,
  sourceKind: 'tool-jobs' | 'schedule',
  text: string,
): HostSessionFollowFrame {
  const content = [{ type: 'text', text }];
  const source = { kind: sourceKind };
  return eventFrame(seq, 'user/message', {
    id,
    source,
    content,
    role: 'user',
    message: { id, source, content },
  });
}

function assistantMessageFrame(seq: number, text: string): HostSessionFollowFrame {
  return eventFrame(seq, 'assistant/message', {
    message: { content: [{ type: 'text', text }] },
  });
}

function turnEndFrame(seq: number, turn: number): HostSessionFollowFrame {
  return eventFrame(seq, 'turn/end', { turn, reason: { kind: 'stop' } });
}

async function createLedgerDirectory(t: TestContext): Promise<{
  readonly dir: string;
  readonly ledger: FileBackgroundTaskLedgerV2;
}> {
  const dir = await mkdtemp(join(tmpdir(), 'dsh-voice-web-shared-parity-'));
  const ledger = FileBackgroundTaskLedgerV2.open({
    file: join(dir, 'ledger-v2.jsonl'),
    processEpoch: 'web-parity-epoch',
  });
  t.after(async () => {
    ledger.close();
    await rm(dir, { recursive: true, force: true });
  });
  return { dir, ledger };
}

async function startAgent(
  t: TestContext,
  ledger: FileBackgroundTaskLedgerV2,
  workDir: string,
): Promise<{ readonly agent: InProcessDshAgent; readonly controller: MockController }> {
  const controller = new MockController();
  const agent = new InProcessDshAgent({
    controller,
    workDir,
    sessionId: SESSION_ID,
    ledger,
    watchSpontaneous: true,
    log: () => {},
  });

  t.after(() => { agent.dispose(); });
  await agent.reply('初始化');
  controller.watcher.push({
    type: 'snapshot',
    cursor: 10,
    records: [],
    hasMore: false,
  });

  return { agent, controller };
}

async function until(ready: () => boolean): Promise<void> {
  const deadline = Date.now() + 4_000;
  while (!ready()) {
    if (Date.now() > deadline) {
      assert.fail('Condition did not become true within 4 seconds');
    }
    await new Promise((resolve) => setTimeout(resolve, 10));
  }
}

function seedDelegatedJob(
  ledger: FileBackgroundTaskLedgerV2,
  input: {
    readonly taskId: string;
    readonly attemptId: string;
    readonly asyncTargetId: string;
  },
): { readonly taskId: string; readonly attemptId: string } {
  const created = ledger.create({
    taskId: input.taskId,
    attemptId: input.attemptId,
    query: `Run delegated job ${input.asyncTargetId}`,
    source: 'tool_call',
    silent: false,
    dshSessionId: SESSION_ID,
  });
  ledger.start(created.taskId, created.attemptId);
  ledger.bindHandoff(created.taskId, created.attemptId, {
    kind: 'job',
    asyncTargetId: input.asyncTargetId,
    delegated: true,
  });
  return created;
}

test('S26.1 Web InProcessDshAgent preserves shared job IDs and settled evidence through trailing punctuation', { timeout: 10_000 }, async (t) => {
  const { dir, ledger } = await createLedgerDirectory(t);
  const { agent, controller } = await startAgent(t, ledger, dir);

  const parserText =
    'background job job-1. Also background job job-2: failed and background job job:1.2.';
  assert.deepEqual(extractBackgroundJobIdsFromText(parserText), [
    'job-1',
    'job-2',
    'job:1.2',
  ]);

  const noticeText =
    'Completed background job job-dot. Failed background job job:colon.1: exit 1';
  assert.deepEqual(
    extractBackgroundJobIdsFromNotice({
      content: [{ type: 'text', text: noticeText }],
      source: { kind: 'tool-jobs' },
    }),
    ['job-dot', 'job:colon.1'],
  );

  let receivedMeta: AnnounceMeta | undefined;
  agent.setAnnouncer((_text, _emotion, meta) => {
    receivedMeta = meta;
  });
  agent.setNativeSettledHandler((_event: HostSettledEvent) => {});

  controller.watcher.push(settledFrame(11, 'job-dot', 'completed'));
  controller.watcher.push(settledFrame(12, 'job:colon.1', 'failed'));
  controller.watcher.push(turnStartFrame(13, 2));
  controller.watcher.push(userNoticeFrame(14, 'notice-punct-web', 'tool-jobs', noticeText));
  controller.watcher.push(assistantMessageFrame(15, '任务已完成并失败'));
  controller.watcher.push(turnEndFrame(16, 2));

  await until(() => receivedMeta !== undefined);
  const finalMeta: AnnounceMeta | undefined = receivedMeta;
  assert.ok(finalMeta?.evidences !== undefined);
  const evidences = finalMeta.evidences;

  for (const expected of [
    {
      targetId: 'job-dot',
      kind: 'job',
      sourceKind: 'tool-jobs',
      isProgress: false,
      status: 'completed',
      noticeId: 'notice-punct-web',
    },
    {
      targetId: 'job:colon.1',
      kind: 'job',
      sourceKind: 'tool-jobs',
      isProgress: false,
      status: 'failed',
      noticeId: 'notice-punct-web',
    },
  ]) {
    const evidence = evidences.find(
      (candidate) =>
        candidate.targetId === expected.targetId
        && candidate.kind === expected.kind
        && candidate.sourceKind === expected.sourceKind,
    );
    assert.deepEqual(evidence, expected);
  }
});

test('S26.2 Web offline settlement rejects duplicate child targets across completed ledger tasks', { timeout: 10_000 }, async (t) => {
  const { dir, ledger } = await createLedgerDirectory(t);
  const oldTask = seedDelegatedJob(ledger, {
    taskId: 'task-old',
    attemptId: 'att-old',
    asyncTargetId: 'job-reused',
  });
  ledger.recordResult(
    oldTask.taskId,
    oldTask.attemptId,
    {
      attemptId: oldTask.attemptId,
      status: 'completed',
      summary: 'The older task already completed.',
    },
    { enqueue: false },
  );

  const newTask = seedDelegatedJob(ledger, {
    taskId: 'task-new',
    attemptId: 'att-new',
    asyncTargetId: 'job-reused',
  });
  const { controller } = await startAgent(t, ledger, dir);

  controller.watcher.push(settledFrame(11, 'job-reused', 'completed'));
  controller.watcher.push(turnStartFrame(12, 2));
  controller.watcher.push(
    userNoticeFrame(13, 'notice-reused', 'tool-jobs', 'background job job-reused finished'),
  );
  controller.watcher.push(assistantMessageFrame(14, '不应盲猜复用目标'));
  controller.watcher.push(turnEndFrame(15, 2));

  controller.watcher.push(turnStartFrame(16, 3));
  controller.watcher.push(
    userNoticeFrame(17, 'notice-sentinel', 'schedule', 'Scheduled task sentinel completed'),
  );
  controller.watcher.push(assistantMessageFrame(18, '哨兵完成'));
  controller.watcher.push(turnEndFrame(19, 3));

  await until(() => ledger.outbox.listAll().some((entry) => entry.payload.speech.includes('哨兵完成')));

  assert.equal(ledger.get(newTask.taskId)?.attempts[0]?.state, 'running');
  const relatedEntries = ledger.outbox.listAll().filter((entry) =>
    entry.sourceRefs.some(
      (sourceRef) =>
        sourceRef.taskId === newTask.taskId || sourceRef.taskId === oldTask.taskId,
    ),
  );
  assert.equal(relatedEntries.length, 0);
});

test('S26.2 Web offline Phase A feeds Phase B through the shared ledger after reconnect', { timeout: 10_000 }, async (t) => {
  const { dir, ledger } = await createLedgerDirectory(t);
  const task = seedDelegatedJob(ledger, {
    taskId: 'task-bridge',
    attemptId: 'att-bridge',
    asyncTargetId: 'job-bridge',
  });
  const { agent, controller } = await startAgent(t, ledger, dir);

  controller.watcher.push(settledFrame(11, 'job-bridge', 'completed'));
  await until(() => (
    ledger.get(task.taskId)?.attempts[0]?.state === 'completed'
    && ledger.outbox.listAll().length === 0
  ));

  const reports: Array<{ sourceRefs?: readonly { taskId: string; attemptId: string }[] }> = [];
  const bus = new BackgroundTaskBus({
    ledger,
    runner: { async execute() { assert.fail('Phase B must not run a task'); } },
    onReport: (report) => { reports.push(report); },
  });
  t.after(() => bus.dispose());
  agent.setAnnouncer((speech, emotion, meta) => {
    bus.ingestExternalAnnouncement(speech, emotion, undefined, meta?.targetId, meta);
  });

  controller.watcher.push(turnStartFrame(12, 2));
  controller.watcher.push(
    userNoticeFrame(13, 'notice-bridge-punct', 'tool-jobs', 'background job job-bridge.'),
  );
  controller.watcher.push(assistantMessageFrame(14, '任务桥接播报'));
  controller.watcher.push(turnEndFrame(15, 2));

  await until(() => reports.length === 1 && ledger.outbox.listPending().length === 1);
  const pendingEntry = ledger.outbox.listPending().find(
    (entry) => entry.sourceRefs.some(
      (sourceRef) => sourceRef.taskId === task.taskId && sourceRef.attemptId === task.attemptId,
    ),
  );
  assert.ok(pendingEntry !== undefined);
  assert.deepEqual(pendingEntry.sourceRefs, [
    { taskId: 'task-bridge', attemptId: 'att-bridge' },
  ]);
  assert.deepEqual(reports[0]?.sourceRefs, [
    { taskId: 'task-bridge', attemptId: 'att-bridge' },
  ]);
});

test('S26.1/S26.2 Web in-process-agent delegates notice parsing and spontaneous settlement to shared voice modules', async () => {
  const inProcessAgentSource = await readFile(
    new URL('../src/in-process-agent.ts', import.meta.url),
    'utf8',
  );
  const spontaneousBridgeSource = await readFile(
    new URL('../../../src/ledger-spontaneous-bridge.ts', import.meta.url),
    'utf8',
  );
  const rawBackgroundJobRegex = String.raw`/\bbackground job\s+/`;

  assert.equal(inProcessAgentSource.includes(rawBackgroundJobRegex), false);
  assert.match(inProcessAgentSource, /host-notice-parser\.ts/u);
  assert.ok(inProcessAgentSource.includes("from './voice/ledger-spontaneous-bridge.ts'"));
  assert.equal(inProcessAgentSource.includes('settleOfflineEnvelope'), false);
  assert.equal(inProcessAgentSource.includes('bridgeOnlineNativeSettledSpeech'), false);
  assert.equal(inProcessAgentSource.includes('offlineRunningCandidates'), false);
  assert.equal(inProcessAgentSource.includes('bridgeOnlineSpeech'), false);
  assert.equal(inProcessAgentSource.includes('hasAwaitingSpeech'), false);
  assert.match(spontaneousBridgeSource, /export function findAwaitingSpeechCandidates\s*\(/);
  assert.match(spontaneousBridgeSource, /export function isAttemptAwaitingSpeech\s*\(/);
});
