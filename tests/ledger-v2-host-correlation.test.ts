import assert from 'node:assert/strict';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { setImmediate } from 'node:timers/promises';

import { BackgroundTaskBus } from '../src/background-task-bus.ts';
import { FileBackgroundTaskLedgerV2 } from '../src/background-task-ledger-v2.ts';
import { CascadeLedgerBridge } from '../src/pipelines/cascade-agent.ts';
import type { AnnounceMeta, BackgroundTaskReport } from '../src/providers.ts';
import { classifySessionFrame } from '../src/session/types.ts';
import type {
  AnnounceEvidence,
  JsonRpcNotice,
} from '../src/session/types.ts';
import { TurnRouter } from '../src/session/turn-router.ts';

const parentId = 'capture-s2-parent';
const childId = '54a2c122-f548-477f-8164-381b2a6526c2';

const captureProgressId = '5a740c89-eec3-4bf1-b32d-1558dfabf63a';
const captureDoneId = 'bb687b70-9087-4b5a-8cb1-8ce759fb560b';

const jobA = 'pwsh-c9a905d6968b407e';
const jobB = 'pwsh-829103c2824a4c88';
const noticeA = 'a8d533a6-3319-455c-b529-fbd904b829ad';
const noticeB = 'de9e39e7-24a8-4a08-9c9c-7b9097253764';

function notice(method: string, params: Record<string, unknown>): JsonRpcNotice {
  return { method, params };
}

function userMessage(
  source: Record<string, unknown>,
  id: string,
  text: string,
): Record<string, unknown> {
  return {
    type: 'user/message',
    data: {
      content: [{ type: 'text', text }],
      source,
      role: 'user',
      id,
    },
  };
}

function captureToolJobs(jobId: string, noticeId: string): Record<string, unknown> {
  return userMessage(
    { kind: 'tool-jobs', form: 'notice', summary: 'pwsh powershell command [status: completed, exit code:…' },
    noticeId,
    `background job ${jobId} (pwsh: powershell -NoProfile -Command "Start-Sleep -Seconds 3") finished [status: completed, exit code: 0]. Read its output with job_output.`,
  );
}

function openSpontaneousTurn(
  router: TurnRouter,
  sessionId: string,
  turn: number,
  generation: number,
): void {
  router.consumeStatus('running', sessionId, sessionId);
  router.observeTurnBoundary(
    { type: 'turn/start', data: { turn } },
    sessionId,
    sessionId,
    true,
    generation,
  );
  router.observeAnnouncementSource(
    { type: 'turn/start', data: { turn } },
    sessionId,
    sessionId,
    generation,
  );
}

function observeUserMessage(
  router: TurnRouter,
  event: Record<string, unknown>,
  sessionId: string,
  generation: number,
): void {
  router.observeAnnouncementSource(event, sessionId, sessionId, generation);
}

function closeSpontaneousTurn(
  router: TurnRouter,
  sessionId: string,
  turn: number,
  generation: number,
  assistantText = 'Spontaneous summary',
): {
  readonly evidence?: AnnounceEvidence;
  readonly evidences?: readonly AnnounceEvidence[];
} {
  router.acceptAssistantText({ turn }, assistantText);
  router.observeTurnBoundary(
    { type: 'turn/end', data: { turn } },
    sessionId,
    sessionId,
    true,
    generation,
  );
  const effects = router.consumeStatus('idle', sessionId, sessionId);
  const announce = effects.find((effect) => effect.type === 'announce');
  assert.ok(announce !== undefined && announce.type === 'announce');
  return {
    ...(announce.evidence === undefined ? {} : { evidence: announce.evidence }),
    ...(announce.evidences === undefined ? {} : { evidences: announce.evidences }),
  };
}

async function createLedger(t: { after(fn: () => void | Promise<void>): void }) {
  const directory = await mkdtemp(join(tmpdir(), 'ledger-v2-host-correlation-'));
  const ledger = FileBackgroundTaskLedgerV2.open({
    file: join(directory, 'ledger.jsonl'),
  });

  t.after(async () => {
    ledger.close();
    await rm(directory, { recursive: true, force: true });
  });

  return ledger;
}

function ledgerAttempt(
  ledger: FileBackgroundTaskLedgerV2,
  taskId: string,
  attemptId: string,
) {
  return ledger.get(taskId)?.attempts.find((attempt) => attempt.attemptId === attemptId);
}

function buildEnvelope(taskId: string, attemptId: string, child: string, body: string): string {
  return [
    '【TASK_RESULT】',
    `taskId=${taskId}`,
    `attemptId=${attemptId}`,
    `childId=${child}`,
    `body=${body}`,
  ].join('\n');
}

test('S7.1 classifySessionFrame parses captured subagent lifecycle notices and rejects missing identities', () => {
  const started = classifySessionFrame(notice('subagent.started', {
    parentSessionId: parentId,
    childSessionId: childId,
  }));

  assert.deepEqual(started, {
    kind: 'subagent_started',
    parentSessionId: parentId,
    childSessionId: childId,
  });

  const finishedArray = classifySessionFrame(notice('subagent.finished', {
    provider: 'spawn',
    agentId: childId,
    parentSessionId: parentId,
    childSessionId: childId,
    status: 'ok',
    stopReason: 'completed',
    lastAssistantMessage: [{ type: 'text', text: 'CAPTURE_DONE' }],
  }));

  assert.deepEqual(finishedArray, {
    kind: 'subagent_finished',
    parentSessionId: parentId,
    childSessionId: childId,
    agentId: childId,
    status: 'ok',
    stopReason: 'completed',
    lastAssistantMessage: 'CAPTURE_DONE',
  });

  const finishedString = classifySessionFrame(notice('subagent.finished', {
    parentSessionId: parentId,
    childSessionId: childId,
    agentId: 'agent-capture',
    status: 'completed',
    stopReason: 'completed',
    lastAssistantMessage: 'CAPTURE_DONE',
  }));

  assert.deepEqual(finishedString, {
    kind: 'subagent_finished',
    parentSessionId: parentId,
    childSessionId: childId,
    agentId: 'agent-capture',
    status: 'completed',
    stopReason: 'completed',
    lastAssistantMessage: 'CAPTURE_DONE',
  });

  assert.equal(classifySessionFrame(notice('subagent.started', {
    childSessionId: childId,
  })), null);
  assert.equal(classifySessionFrame(notice('subagent.started', {
    parentSessionId: '   ',
    childSessionId: childId,
  })), null);
  assert.equal(classifySessionFrame(notice('subagent.finished', {
    parentSessionId: parentId,
  })), null);
  assert.equal(classifySessionFrame(notice('subagent.finished', {
    parentSessionId: parentId,
    childSessionId: ' ',
  })), null);
});

test('S7.1 TurnRouter scopes active subagents to the parent session and foreground turn window', () => {
  const router = new TurnRouter();
  const generation = 7;

  router.beginAsk(Date.now());
  void router.armForeground(null, 'spawn child');
  router.observeTurnBoundary(
    { type: 'turn/start', data: { turn: 1 } },
    parentId,
    parentId,
    true,
    generation,
  );

  router.observeSubagentLifecycle({
    kind: 'subagent_started',
    parentSessionId: parentId,
    childSessionId: childId,
  }, parentId, generation);

  assert.equal(router.isChildActive(childId), true);
  assert.deepEqual(router.readAsyncDispatch(generation), {
    targetId: childId,
    childId,
    kind: 'continuable_subagent',
  }, 'subagent.started 单独即构成 continuable_subagent 派发证据');

  router.observeHostFact(
    {
      type: 'subagent/catalog',
      data: { childId, mode: 'continuable' },
    },
    parentId,
    parentId,
    generation,
  );

  assert.deepEqual(router.readAsyncDispatch(generation), {
    targetId: childId,
    childId,
    kind: 'continuable_subagent',
  }, '同 childId 的 subagent/catalog 与 subagent.started 合并去重');

  router.observeSubagentLifecycle({
    kind: 'subagent_started',
    parentSessionId: 'foreign-parent',
    childSessionId: 'foreign-child',
  }, parentId, generation);

  assert.equal(router.isChildActive('foreign-child'), false);

  router.observeSubagentLifecycle({
    kind: 'subagent_finished',
    parentSessionId: parentId,
    childSessionId: childId,
    status: 'ok',
    stopReason: 'completed',
    lastAssistantMessage: 'CAPTURE_DONE',
  }, parentId, generation);

  assert.equal(router.isChildActive(childId), false);

  router.observeSubagentLifecycle({
    kind: 'subagent_started',
    parentSessionId: parentId,
    childSessionId: childId,
  }, parentId, generation);

  assert.equal(router.isChildActive(childId), true);
  router.clearTurnState();
  assert.equal(router.isChildActive(childId), false);
});

test('S7.2 agent-message progress leaves a running ledger attempt unsettled until subagent-settled', async (t) => {
  const ledger = await createLedger(t);
  const reports: BackgroundTaskReport[] = [];
  const bus = new BackgroundTaskBus({
    ledger,
    runner: {
      execute: async () => ({
        text: '[ASYNC]',
        asyncDispatched: true,
        asyncTargetId: childId,
        asyncChildId: childId,
        asyncParentSessionId: parentId,
        asyncDshSessionId: parentId,
        asyncKind: 'continuable_subagent',
      }),
    },
    onReport: (report) => { reports.push(report); },
  });
  t.after(() => { bus.dispose(); });

  const handle = bus.dispatch({ query: 'run subagent workflow', source: 'tool_call', silent: false });
  await setImmediate();
  await setImmediate();
  const attemptId = handle.attemptId;
  assert.ok(attemptId);
  assert.equal(ledgerAttempt(ledger, handle.taskId, attemptId)?.state, 'running');

  const router = new TurnRouter();
  const generation = 3;

  router.observeSubagentLifecycle({
    kind: 'subagent_started',
    parentSessionId: parentId,
    childSessionId: childId,
  }, parentId, generation);

  openSpontaneousTurn(router, parentId, 2, generation);
  observeUserMessage(
    router,
    userMessage(
      {
        kind: 'agent-message',
        form: 'relay',
        senderSessionId: childId,
      },
      captureProgressId,
      `Agent ${childId} sent a message: CAPTURE_PROGRESS`,
    ),
    parentId,
    generation,
  );
  const progress = closeSpontaneousTurn(router, parentId, 2, generation, 'CAPTURE_PROGRESS');

  assert.deepEqual(progress.evidence, {
    targetId: childId,
    kind: 'continuable_subagent',
    sourceKind: 'agent-message',
    noticeId: captureProgressId,
    isProgress: true,
  });

  bus.ingestExternalAnnouncement('CAPTURE_PROGRESS', undefined, undefined, progress.evidence.targetId, {
    ...progress.evidence,
    evidences: progress.evidences ?? [progress.evidence],
  });

  assert.equal(ledgerAttempt(ledger, handle.taskId, attemptId)?.state, 'running');
  assert.equal(ledgerAttempt(ledger, handle.taskId, attemptId)?.result, undefined);
  assert.equal(reports.filter((r) => r.taskId === handle.taskId).length, 0);

  router.observeSubagentLifecycle({
    kind: 'subagent_finished',
    parentSessionId: parentId,
    childSessionId: childId,
    agentId: childId,
    status: 'ok',
    stopReason: 'completed',
    lastAssistantMessage: 'CAPTURE_DONE',
  }, parentId, generation);

  openSpontaneousTurn(router, parentId, 3, generation);
  observeUserMessage(
    router,
    userMessage(
      {
        kind: 'subagent-settled',
        form: 'notice',
        summary: `Background subagent ${childId} finished and will do no further work unless you send it more.`,
        senderSessionId: childId,
      },
      captureDoneId,
      `Background subagent ${childId} finished: CAPTURE_DONE`,
    ),
    parentId,
    generation,
  );
  const settled = closeSpontaneousTurn(router, parentId, 3, generation, 'CAPTURE_DONE');

  assert.deepEqual(settled.evidence, {
    targetId: childId,
    kind: 'continuable_subagent',
    sourceKind: 'subagent-settled',
    noticeId: captureDoneId,
    isProgress: false,
  });

  bus.ingestExternalAnnouncement('CAPTURE_DONE', undefined, undefined, settled.evidence.targetId, {
    ...settled.evidence,
    evidences: settled.evidences ?? [settled.evidence],
  });

  assert.equal(ledgerAttempt(ledger, handle.taskId, attemptId)?.state, 'completed');
  assert.equal(reports.filter((r) => r.taskId === handle.taskId).length, 1);
});

test('S7.2 same-turn agent-message and subagent-settled evidence upgrades progress to settled', () => {
  const router = new TurnRouter();
  const generation = 4;

  router.observeSubagentLifecycle({
    kind: 'subagent_started',
    parentSessionId: parentId,
    childSessionId: childId,
  }, parentId, generation);

  openSpontaneousTurn(router, parentId, 2, generation);
  observeUserMessage(
    router,
    userMessage(
      { kind: 'agent-message', form: 'relay', senderSessionId: childId },
      captureProgressId,
      `Agent ${childId} sent a message: CAPTURE_PROGRESS`,
    ),
    parentId,
    generation,
  );
  observeUserMessage(
    router,
    userMessage(
      { kind: 'subagent-settled', form: 'notice', senderSessionId: childId },
      captureDoneId,
      `Background subagent ${childId} finished: CAPTURE_DONE`,
    ),
    parentId,
    generation,
  );

  const result = closeSpontaneousTurn(router, parentId, 2, generation, 'CAPTURE_DONE');
  assert.deepEqual(result.evidences, [
    {
      targetId: childId,
      kind: 'continuable_subagent',
      sourceKind: 'subagent-settled',
      noticeId: captureDoneId,
      isProgress: false,
    },
  ]);
  assert.equal(result.evidence?.sourceKind, 'subagent-settled');
  assert.equal(result.evidence?.isProgress, false);
});

test('S7.3 two captured tool-jobs notices bind to their own settled jobs and batch-settle once', async (t) => {
  const ledger = await createLedger(t);
  const reports: BackgroundTaskReport[] = [];
  const bus = new BackgroundTaskBus({
    ledger,
    runner: {
      execute: async (req) => ({
        text: '[ASYNC]',
        asyncDispatched: true,
        asyncTargetId: req.query === 'job A' ? jobA : jobB,
        asyncKind: 'job',
      }),
    },
    onReport: (report) => { reports.push(report); },
  });
  t.after(() => { bus.dispose(); });

  const handleA = bus.dispatch({ query: 'job A', source: 'tool_call', silent: false });
  const handleB = bus.dispatch({ query: 'job B', source: 'tool_call', silent: false });
  await setImmediate();
  await setImmediate();
  await setImmediate();

  const attemptA = handleA.attemptId;
  const attemptB = handleB.attemptId;
  assert.ok(attemptA);
  assert.ok(attemptB);
  assert.equal(ledgerAttempt(ledger, handleA.taskId, attemptA)?.state, 'running');
  assert.equal(ledgerAttempt(ledger, handleB.taskId, attemptB)?.state, 'running');

  const router = new TurnRouter();
  const generation = 9;
  const sessionId = 'capture-s1-run2-64816a6b-a06f-4254-80de-b55b73650ed8';

  router.observeHostFact({
    type: 'job/settled',
    data: { jobId: jobA, owner: sessionId, status: 'completed', cause: 'producer' },
  }, sessionId, sessionId, generation);

  openSpontaneousTurn(router, sessionId, 4, generation);
  observeUserMessage(router, captureToolJobs(jobA, noticeA), sessionId, generation);

  router.observeHostFact({
    type: 'job/settled',
    data: { jobId: jobB, owner: sessionId, status: 'completed', cause: 'producer' },
  }, sessionId, sessionId, generation);

  observeUserMessage(router, captureToolJobs(jobB, noticeB), sessionId, generation);
  observeUserMessage(
    router,
    captureToolJobs('fake-id', 'ffffffff-ffff-4fff-8fff-ffffffffffff'),
    sessionId,
    generation,
  );

  const evidence = closeSpontaneousTurn(router, sessionId, 4, generation, 'CAPTURE_JOB_A and CAPTURE_JOB_B');
  assert.deepEqual(evidence.evidences, [
    {
      targetId: jobA,
      kind: 'job',
      sourceKind: 'tool-jobs',
      noticeId: noticeA,
      isProgress: false,
      status: 'completed',
    },
    {
      targetId: jobB,
      kind: 'job',
      sourceKind: 'tool-jobs',
      noticeId: noticeB,
      isProgress: false,
      status: 'completed',
    },
  ]);
  assert.equal(evidence.evidences?.some((item) => item.targetId === 'fake-id'), false);

  const batchMeta: AnnounceMeta = {
    ...(evidence.evidence?.targetId === undefined ? {} : { targetId: evidence.evidence.targetId }),
    ...(evidence.evidence?.sourceKind === undefined ? {} : { sourceKind: evidence.evidence.sourceKind }),
    ...(evidence.evidence?.noticeId === undefined ? {} : { noticeId: evidence.evidence.noticeId }),
    ...(evidence.evidence?.isProgress === undefined ? {} : { isProgress: evidence.evidence.isProgress }),
    evidences: evidence.evidences,
  };
  bus.ingestExternalAnnouncement('CAPTURE_JOB_A and CAPTURE_JOB_B', undefined, undefined, batchMeta.targetId, batchMeta);

  assert.equal(ledgerAttempt(ledger, handleA.taskId, attemptA)?.state, 'completed');
  assert.equal(ledgerAttempt(ledger, handleB.taskId, attemptB)?.state, 'completed');

  const batchReports = reports.filter((report) => report.sourceRefs?.length === 2);
  assert.equal(batchReports.length, 1);
  assert.deepEqual(
    batchReports[0]?.sourceRefs?.map((ref) => ref.taskId),
    [handleA.taskId, handleB.taskId],
  );
  assert.equal(ledger.outbox.listPending().length, 1);
  assert.equal(
    ledger.outbox.listPending()[0]?.idempotencyKey,
    [noticeA, noticeB].sort().join('|'),
    '多源合批公告必须使用排序后的 noticeId 组合幂等键',
  );

  bus.ingestExternalAnnouncement('CAPTURE_JOB_A and CAPTURE_JOB_B', undefined, undefined, batchMeta.targetId, batchMeta);

  assert.equal(reports.filter((report) => report.sourceRefs?.length === 2).length, 1);
  assert.equal(ledger.outbox.listPending().length, 1);
});

test('S7.2 CascadeLedgerBridge ignores progress evidence and settles on final evidence', async (t) => {
  const ledger = await createLedger(t);
  const created = ledger.create({
    query: 'cascade progress task',
    source: 'tool_call',
    silent: false,
  });
  ledger.start(created.taskId, created.attemptId);
  ledger.bindHandoff(created.taskId, created.attemptId, {
    kind: 'continuable_subagent',
    asyncTargetId: childId,
    childId,
    parentSessionId: parentId,
    dshSessionId: parentId,
    delegated: true,
  });

  let innerAnnouncer: ((speech: string, emotion?: string, meta?: AnnounceMeta) => void) | undefined;
  const inner = {
    name: 'mock-inner',
    reply: async () => ({ text: 'ok', speech: 'ok', path: 'dsh' as const }),
    setAnnouncer(callback: typeof innerAnnouncer | null) {
      innerAnnouncer = callback ?? undefined;
    },
  };

  const bridge = new CascadeLedgerBridge({
    ledger,
    inner,
  });
  t.after(() => { bridge.dispose(); });

  innerAnnouncer?.(
    buildEnvelope(created.taskId, created.attemptId, childId, 'CAPTURE_PROGRESS'),
    undefined,
    {
      taskId: created.taskId,
      attemptId: created.attemptId,
      childId,
      targetId: childId,
      sourceKind: 'agent-message',
      noticeId: captureProgressId,
      isProgress: true,
      evidences: [{
        targetId: childId,
        kind: 'continuable_subagent',
        sourceKind: 'agent-message',
        noticeId: captureProgressId,
        isProgress: true,
      }],
    },
  );

  assert.equal(ledgerAttempt(ledger, created.taskId, created.attemptId)?.state, 'running');
  assert.equal(ledgerAttempt(ledger, created.taskId, created.attemptId)?.result, undefined);

  innerAnnouncer?.(
    buildEnvelope(created.taskId, created.attemptId, childId, 'CAPTURE_DONE'),
    undefined,
    {
      taskId: created.taskId,
      attemptId: created.attemptId,
      childId,
      targetId: childId,
      sourceKind: 'subagent-settled',
      noticeId: captureDoneId,
      isProgress: false,
      evidences: [{
        targetId: childId,
        kind: 'continuable_subagent',
        sourceKind: 'subagent-settled',
        noticeId: captureDoneId,
        isProgress: false,
      }],
    },
  );

  assert.equal(ledgerAttempt(ledger, created.taskId, created.attemptId)?.state, 'completed');
  assert.equal(ledger.outbox.listPending()[0]?.idempotencyKey, captureDoneId);
});

test('S7.1/S7.2 DshSession + VoiceAgent forwards subagent lifecycle busy state and AnnounceMeta evidences end-to-end', async (t) => {
  const { EventEmitter } = await import('node:events');
  const { mkdtempSync, rmSync, writeFileSync } = await import('node:fs');
  const { VoiceAgent } = await import('../src/agent.ts');
  const { DshSession } = await import('../src/session.ts');
  const { LiveSideband } = await import('../src/session/live-sideband.ts');
  const { SdkProcess } = await import('../src/session/sdk-process.ts');

  const dir = mkdtempSync(join(tmpdir(), 'slice3-e2e-session-'));
  let session: InstanceType<typeof DshSession> | undefined;
  const emitters: Array<{
    send(payload: Record<string, unknown>): void;
    exit(): void;
  }> = [];

  t.after(() => {
    try {
      for (const child of emitters) child.exit();
      session?.stop();
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  t.mock.method(LiveSideband.prototype, 'ensure', async () => {});
  t.mock.method(SdkProcess.prototype, 'spawnProgram', () => {
    const stdout = new EventEmitter();
    let seq = 0;
    const send = (payload: Record<string, unknown>) => {
      stdout.emit('data', Buffer.from(`${JSON.stringify({ jsonrpc: '2.0', ...payload })}\n`));
    };
    const child = Object.assign(new EventEmitter(), {
      stdout,
      stderr: null,
      stdin: Object.assign(new EventEmitter(), {
        writable: true,
        write(line: string) {
          const req = JSON.parse(line) as { id: number; method: string; params?: { sessionId?: string } };
          const sid = req.params?.sessionId ?? parentId;
          if (req.method === 'initialize') {
            send({ id: req.id, result: { protocolVersion: 1, capabilities: {}, agentCapabilities: {}, authMethods: [] } });
          } else if (req.method === 'session/new' || req.method === 'session/resume') {
            send({ id: req.id, result: { sessionId: sid } });
          } else if (req.method === 'session/prompt') {
            send({ id: req.id, result: {} });
            queueMicrotask(() => {
              send({ method: 'session.status', params: { sessionId: sid, status: 'running' } });
              send({ method: 'session.event', params: { sessionId: sid, event: { seq: ++seq, type: 'turn/start', data: { turn: 1 } } } });
              send({ method: 'subagent.started', params: { parentSessionId: sid, childSessionId: childId } });
              send({ method: 'session.event', params: { sessionId: sid, event: { seq: ++seq, type: 'assistant/message', data: { turn: 1, message: { role: 'assistant', content: [{ type: 'text', text: '[ASYNC]' }] } } } } });
              send({ method: 'session.event', params: { sessionId: sid, event: { seq: ++seq, type: 'turn/end', data: { turn: 1 } } } });
              send({ method: 'session.status', params: { sessionId: sid, status: 'idle' } });
            });
          } else {
            send({ id: req.id, result: {} });
          }
          return true;
        },
        end() { child.emit('close', 0); },
      }),
      kill() { child.emit('close', 0); return true; },
    });
    emitters.push({ send, exit: () => child.emit('close', 0) });
    return child;
  });

  const sessionFile = join(dir, 'session.json');
  writeFileSync(sessionFile, JSON.stringify({ id: parentId }));
  session = new DshSession({ program: 'fake-sdk', mode: 'sdk', workDir: dir, sessionFile });
  const agent = new VoiceAgent(session, () => {});
  const received: Array<{ readonly speech: string; readonly meta?: AnnounceMeta }> = [];
  agent.setAnnouncer((speech, _emotion, meta) => {
    received.push({ speech, meta });
  });

  const askRes = await session.ask('spawn background child');
  assert.equal(askRes.asyncChildId, childId);
  assert.equal(session.isChildBusy(childId), true);

  const wire = emitters[0];
  assert.ok(wire);
  // Spontaneous turn with intermediate agent-message while child is still active.
  wire.send({ method: 'session.status', params: { sessionId: parentId, status: 'running' } });
  wire.send({ method: 'session.event', params: { sessionId: parentId, event: { seq: 100, type: 'turn/start', data: { turn: 2 } } } });
  wire.send({ method: 'session.event', params: { sessionId: parentId, event: { seq: 101, ...userMessage({ kind: 'agent-message', form: 'relay', senderSessionId: childId }, captureProgressId, 'CAPTURE_PROGRESS') } } });
  wire.send({ method: 'session.event', params: { sessionId: parentId, event: { seq: 102, type: 'assistant/message', data: { turn: 2, message: { role: 'assistant', content: [{ type: 'text', text: '正在跑' }] } } } } });
  wire.send({ method: 'session.event', params: { sessionId: parentId, event: { seq: 103, type: 'turn/end', data: { turn: 2 } } } });
  wire.send({ method: 'session.status', params: { sessionId: parentId, status: 'idle' } });

  assert.equal(received.length, 1);
  assert.equal(received[0]?.meta?.isProgress, true);
  assert.equal(received[0]?.meta?.sourceKind, 'agent-message');
  assert.equal(received[0]?.meta?.noticeId, captureProgressId);
  assert.equal(received[0]?.meta?.evidences?.length, 1);

  wire.send({
    method: 'subagent.finished',
    params: { parentSessionId: parentId, childSessionId: childId, status: 'ok', stopReason: 'completed' },
  });
  assert.equal(session.isChildBusy(childId), false);
  agent.dispose();
});

test('S12.1 agent-message without an observed subagent start remains progress-only evidence', () => {
  const router = new TurnRouter();
  const generation = 11;

  openSpontaneousTurn(router, parentId, 2, generation);
  observeUserMessage(
    router,
    userMessage(
      { kind: 'agent-message', form: 'relay', senderSessionId: childId },
      captureProgressId,
      `Agent ${childId} sent a message: CAPTURE_PROGRESS`,
    ),
    parentId,
    generation,
  );

  const result = closeSpontaneousTurn(router, parentId, 2, generation, 'CAPTURE_PROGRESS');
  assert.equal(result.evidence?.sourceKind, 'agent-message');
  assert.equal(result.evidence?.noticeId, captureProgressId);
  assert.equal(result.evidence?.isProgress, true);
});
