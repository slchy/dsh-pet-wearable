import assert from 'node:assert/strict';
import { EventEmitter } from 'node:events';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test, type TestContext } from 'node:test';

import { DshSession } from '../src/session.ts';
import { LiveSideband } from '../src/session/live-sideband.ts';
import { SdkProcess, type DshChild } from '../src/session/sdk-process.ts';
import { SubagentContinuationAdapter, type SubagentContinuationHost } from '../src/subagent-continuation.ts';

const PARENT = 'r4-parent-session';
const REPLACEMENT_PARENT = 'r4-replacement-parent';
const CHILD = 'r4-child';
const ORDINARY_PROMPT = 'open the replacement parent';

interface Rpc {
  readonly id: number;
  readonly method: string;
  readonly params: {
    readonly sessionId?: string;
    readonly contentBlocks?: readonly { readonly text?: string }[];
  };
}

/** Drives DshSession through its actual JSON-RPC stdio transport. */
class FakeSdk extends EventEmitter implements DshChild {
  readonly stdout = new EventEmitter();
  readonly stderr = null;
  readonly stdin = Object.assign(new EventEmitter(), {
    writable: true,
    write: (line: string) => this.handle(JSON.parse(line) as Rpc),
    end: () => this.exit(),
  });

  private sequence = 0;
  private turn = 0;
  private readonly records: Rpc[];

  constructor(records: Rpc[]) {
    super();
    this.records = records;
  }

  exit(): void {
    if (!this.stdin.writable) return;
    this.stdin.writable = false;
    this.emit('close', 0);
  }

  kill(): boolean {
    this.exit();
    return true;
  }

  private event(sessionId: string, type: string, data: Record<string, unknown>): void {
    this.stdout.emit('data', Buffer.from(`${JSON.stringify({
      jsonrpc: '2.0',
      method: 'session.event',
      params: { sessionId, event: { seq: ++this.sequence, type, data } },
    })}\n`));
  }

  private status(sessionId: string, status: string): void {
    this.stdout.emit('data', Buffer.from(`${JSON.stringify({
      jsonrpc: '2.0',
      method: 'session.status',
      params: { sessionId, status },
    })}\n`));
  }

  private answer(sessionId: string, prompt: string): void {
    const turn = ++this.turn;
    this.status(sessionId, 'running');
    this.event(sessionId, 'turn/start', { turn });

    const isReplacementAsk = prompt === ORDINARY_PROMPT;
    if (!isReplacementAsk) {
      const callId = `r4-send-${turn}`;
      this.event(sessionId, 'tool/call', {
        turn,
        step: 1,
        callId,
        name: 'send_message',
        arguments: JSON.stringify({ agent_id: CHILD, message: 'continue the task' }),
      });
      this.event(sessionId, 'tool/result', {
        turn,
        step: 2,
        accepted: true,
        message: {
          role: 'tool',
          toolCallId: callId,
          content: [{ type: 'text', text: JSON.stringify({ ok: true }) }],
          source: { kind: 'tool', callId },
        },
      });
    }

    this.event(sessionId, 'assistant/message', {
      turn,
      message: { content: [{ type: 'text', text: isReplacementAsk ? 'replacement opened' : '[ASYNC]' }] },
    });
    this.event(sessionId, 'turn/end', { turn, reason: { kind: 'completed' } });
    this.status(sessionId, 'idle');
  }

  private send(frame: object): void {
    this.stdout.emit('data', Buffer.from(`${JSON.stringify({ jsonrpc: '2.0', ...frame })}\n`));
  }

  private handle(rpc: Rpc): void {
    this.records.push(rpc);
    const { id, method, params } = rpc;
    switch (method) {
      case 'initialize':
      case 'session/fork':
        this.send({ id, result: {} });
        return;
      case 'session/cancel':
        this.send({ id, result: { accepted: false } });
        return;
      case 'session/resume':
        this.send({ id, result: { sessionId: params.sessionId } });
        return;
      case 'session/prompt': {
        const sessionId = params.sessionId;
        const prompt = params.contentBlocks?.[0]?.text;
        if (sessionId === undefined || prompt === undefined) {
          this.send({ id, error: { code: -32000, message: 'invalid fixture prompt' } });
          return;
        }
        this.send({ id, result: {} });
        this.answer(sessionId, prompt);
        return;
      }
      case 'shutdown':
        this.exit();
        return;
      default:
        this.send({ id, error: { code: -32000, message: `unexpected fixture RPC ${method}` } });
    }
  }
}

async function makeHarness(t: TestContext) {
  const directory = mkdtempSync(join(tmpdir(), 'continuation-lease-r4-'));
  const sessionFile = join(directory, 'session.json');
  const records: Rpc[] = [];
  const processes: FakeSdk[] = [];
  let session: DshSession | undefined;

  t.after(() => {
    try {
      for (const sdk of processes) sdk.exit();
      if (session !== undefined) {
        session.onAnnounce = null;
        session.stop();
      }
    } finally {
      rmSync(directory, { recursive: true, force: true });
    }
  });

  t.mock.method(LiveSideband.prototype, 'ensure', async () => {});
  t.mock.method(SdkProcess.prototype, 'spawnProgram', () => {
    const sdk = new FakeSdk(records);
    processes.push(sdk);
    return sdk;
  });

  writeFileSync(sessionFile, JSON.stringify({ id: PARENT }));
  session = new DshSession({
    program: 'fake-sdk',
    mode: 'sdk',
    workDir: directory,
    sessionFile,
  });
  return { session, sessionFile, records };
}

function promptRequests(records: readonly Rpc[]): Array<{ sessionId: string | undefined; prompt: string | undefined }> {
  return records.flatMap(({ method, params }) => method === 'session/prompt'
    ? [{ sessionId: params.sessionId, prompt: params.contentBlocks?.[0]?.text }]
    : []);
}

test('S28.1.2a/b resume lease is passed through the adapter and consumed by DshSession', { timeout: 10_000 }, async (t) => {
  const h = await makeHarness(t);
  let issuedLeaseId: string | undefined;
  let askedLeaseId: string | undefined;
  let continuationPrompt: string | undefined;

  const host: SubagentContinuationHost = {
    async resumeForContinuation(expectedParentSessionId) {
      const result = await h.session.resumeForContinuation(expectedParentSessionId);
      issuedLeaseId = result.leaseId;
      return result;
    },
    async askContinuation(prompt, leaseId) {
      continuationPrompt = prompt;
      askedLeaseId = leaseId;
      return await h.session.askContinuation(prompt, leaseId);
    },
  };

  const adapter = new SubagentContinuationAdapter(host);
  const result = await adapter.continue({
    taskId: 'r4-task',
    oldAttemptId: 'attempt-old',
    newAttemptId: 'attempt-new',
    childId: CHILD,
    parentSessionId: PARENT,
    query: 'continue the task',
    reason: 'user_retry',
  });

  assert.ok(typeof issuedLeaseId === 'string', 'successful DshSession resume must expose leaseId');
  assert.equal(askedLeaseId, issuedLeaseId, 'adapter must pass the exact lease to askContinuation');
  assert.ok(typeof continuationPrompt === 'string');
  assert.deepEqual(promptRequests(h.records), [{ sessionId: PARENT, prompt: continuationPrompt }]);
  assert.deepEqual(result, { outcome: 'accepted', targetId: CHILD });

  const reused = await h.session.askContinuation(continuationPrompt, issuedLeaseId);
  assert.equal(reused.resumed, false, 'the ask must consume its lease');
  assert.equal(promptRequests(h.records).length, 1, 'reusing a consumed lease must not send another prompt');
});

test('S28.1.2c parent switch between resume and ask rejects without a continuation prompt', { timeout: 10_000 }, async (t) => {
  const h = await makeHarness(t);
  let issuedLeaseId: string | undefined;
  let askedLeaseId: string | undefined;
  let continuationPrompt: string | undefined;
  const host: SubagentContinuationHost = {
    async resumeForContinuation(expectedParentSessionId) {
      const result = await h.session.resumeForContinuation(expectedParentSessionId);
      issuedLeaseId = result.leaseId;
      return result;
    },
    async askContinuation(prompt, leaseId) {
      continuationPrompt = prompt;
      askedLeaseId = leaseId;
      writeFileSync(h.sessionFile, JSON.stringify({ id: REPLACEMENT_PARENT }));
      const ordinary = await h.session.ask(ORDINARY_PROMPT);
      assert.equal(ordinary.sessionId, REPLACEMENT_PARENT);
      return await h.session.askContinuation(prompt, leaseId);
    },
  };

  const adapter = new SubagentContinuationAdapter(host);
  const result = await adapter.continue({
    taskId: 'r4-task',
    oldAttemptId: 'attempt-old',
    newAttemptId: 'attempt-new',
    childId: CHILD,
    parentSessionId: PARENT,
    query: 'continue the task',
    reason: 'user_retry',
  });

  assert.equal(typeof issuedLeaseId, 'string');
  assert.equal(askedLeaseId, issuedLeaseId);
  assert.notEqual(continuationPrompt, ORDINARY_PROMPT);
  assert.deepEqual(result, { outcome: 'rejected' });
  assert.deepEqual(promptRequests(h.records), [{ sessionId: REPLACEMENT_PARENT, prompt: ORDINARY_PROMPT }]);
});

test('S28.1.1 missing lease is rejected as missing_lease without asking', async () => {
  let asks = 0;
  const host: SubagentContinuationHost = {
    async resumeForContinuation() {
      // S9.2：即使 resume 声称成功，没有 leaseId 也不再有无租约兼容路径。
      return { sessionId: PARENT, resumed: true };
    },
    async askContinuation() {
      asks += 1;
      return {
        text: '[ASYNC]',
        sessionId: PARENT,
        resumed: true,
        toolReceipts: [{
          callId: 'missing-lease-send',
          name: 'send_message',
          targetId: CHILD,
          resultObserved: true,
          accepted: true,
        }],
      };
    },
  };

  const adapter = new SubagentContinuationAdapter(host);
  assert.deepEqual(await adapter.continue({
    taskId: 'r4-task',
    oldAttemptId: 'attempt-old',
    newAttemptId: 'attempt-new',
    childId: CHILD,
    parentSessionId: PARENT,
    query: 'continue the task',
    reason: 'user_retry',
  }), { outcome: 'rejected', reason: 'missing_lease' });
  assert.equal(asks, 0, 'missing lease must not reach askContinuation');
});

test('S28.1.1 blank lease is rejected as missing_lease without asking', async () => {
  let asks = 0;
  const host: SubagentContinuationHost = {
    async resumeForContinuation() {
      return { sessionId: PARENT, resumed: true, leaseId: '   ' };
    },
    async askContinuation() {
      asks += 1;
      return {
        text: '[ASYNC]',
        sessionId: REPLACEMENT_PARENT,
        resumed: true,
        toolReceipts: [{
          callId: 'wrong-parent-send',
          name: 'send_message',
          targetId: CHILD,
          resultObserved: true,
          accepted: true,
        }],
      };
    },
  };

  const adapter = new SubagentContinuationAdapter(host);
  assert.deepEqual(await adapter.continue({
    taskId: 'r4-task',
    oldAttemptId: 'attempt-old',
    newAttemptId: 'attempt-new',
    childId: CHILD,
    parentSessionId: PARENT,
    query: 'continue the task',
    reason: 'user_retry',
  }), { outcome: 'rejected', reason: 'missing_lease' });
  assert.equal(asks, 0, 'blank lease must not reach askContinuation');
});
