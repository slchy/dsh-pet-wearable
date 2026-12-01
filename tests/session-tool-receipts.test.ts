/**
 * ADR-0005 S8: DshSession 必须把本轮 dsh tool/call 与 tool/result 变成结构化回执。
 * 所有交互都通过临时目录里的真实 fake SDK 子进程和 stdio JSON-RPC。
 */
import assert from 'node:assert/strict';
import type { ChildProcessWithoutNullStreams } from 'node:child_process';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, watch, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { setImmediate as nextImmediate } from 'node:timers/promises';
import { test } from 'node:test';

import { DshSession } from '../src/session.ts';
import type { SessionToolReceipt, SubagentContinuationHost } from '../src/subagent-continuation.ts';

interface ToolEvent {
  readonly type: 'tool/call' | 'tool/result';
  readonly data: Record<string, unknown>;
}

interface PromptPlan {
  readonly text?: string;
  readonly turn?: number;
  readonly events?: readonly ToolEvent[];
  readonly hold?: boolean;
}

interface RpcRecord {
  readonly method: string;
  readonly params: Record<string, unknown>;
}

interface Harness {
  readonly session: DshSession;
  configure(value: {
    readonly resumeFailure?: boolean;
    readonly resumeSessionId?: string;
    readonly plans?: Readonly<Record<string, PromptPlan>>;
  }): void;
  records(): RpcRecord[];
  promptRecords(): RpcRecord[];
  waitForPrompt(text: string): Promise<void>;
  internalSdk(): {
    readonly proc: ChildProcessWithoutNullStreams | null;
    rpc(method: string, params: unknown, timeoutMs?: number): Promise<unknown>;
  };
  dispose(): Promise<void>;
}

function quoteShell(value: string): string {
  return `'${value.replaceAll("'", "'\\''")}'`;
}

function fakeSdkProgram(dir: string): string {
  const source = String.raw`
import { appendFileSync, readFileSync } from 'node:fs';
import { createInterface } from 'node:readline';
import { join } from 'node:path';

const dir = ${JSON.stringify(dir)};
const configFile = join(dir, 'fake-config.json');
const traceFile = join(dir, 'fake-rpc.jsonl');
const send = (frame) => process.stdout.write(JSON.stringify({ jsonrpc: '2.0', ...frame }) + '\n');
const reply = (id, result = {}) => send({ id, result });
const fail = (id, message) => send({ id, error: { code: -32000, message } });
const config = () => {
  try { return JSON.parse(readFileSync(configFile, 'utf8')); }
  catch { return {}; }
};
const trace = (entry) => appendFileSync(traceFile, JSON.stringify(entry) + '\n');

if (process.argv[2] === 'headless') {
  let input = '';
  process.stdin.setEncoding('utf8');
  process.stdin.on('data', (chunk) => { input += chunk; });
  process.stdin.on('end', () => {
    process.stdout.write(JSON.stringify({ type: 'session', sessionId: 'headless-session' }) + '\n');
    process.stdout.write(JSON.stringify({ type: 'final', text: 'headless answer' }) + '\n');
    trace({ method: 'headless', params: { text: input } });
  });
} else {
  let promptCount = 0;
  let heldFinish = null;
  const event = (sessionId, type, data, seq) => send({
    method: 'session.event',
    params: { sessionId, event: { type, data, seq } },
  });
  const status = (sessionId, value) => send({ method: 'session.status', params: { sessionId, status: value } });
  const finishPrompt = (sessionId, promptText, turn, plan) => {
    for (const [index, item] of (plan.events ?? []).entries()) {
      const data = { ...item.data, turn: item.data.turn ?? turn };
      event(sessionId, item.type, data, turn * 100 + index + 1);
    }
    event(sessionId, 'assistant/message', {
      turn,
      message: { content: [{ type: 'text', text: plan.text ?? '答复 ' + promptText }] },
    }, turn * 100 + 80);
    event(sessionId, 'turn/end', { turn, reason: { kind: 'completed' } }, turn * 100 + 90);
    status(sessionId, 'idle');
  };
  const handle = (frame) => {
    const { id, method, params = {} } = frame;
    trace({ method, params });
    if (method === 'shutdown') { process.exit(0); return; }
    if (method === 'initialize') { reply(id); return; }
    if (method === 'session/cancel') { reply(id, { accepted: false }); return; }
    if (method === 'session/fork') {
      if (params.sessionId === '__probe__') fail(id, 'session not found');
      else reply(id, { sessionId: 'forked-session' });
      return;
    }
    if (method === 'session/resume') {
      const settings = config();
      if (settings.resumeFailure === true) fail(id, 'resume rejected');
      else reply(id, { sessionId: settings.resumeSessionId ?? params.sessionId });
      return;
    }
    if (method === 'session/prompt') {
      const promptText = params.contentBlocks?.[0]?.text ?? '';
      const plan = config().plans?.[promptText] ?? {};
      promptCount += 1;
      const turn = plan.turn ?? promptCount;
      const sessionId = params.sessionId;
      reply(id);
      status(sessionId, 'running');
      event(sessionId, 'turn/start', { turn }, turn * 100);
      if (plan.hold === true) {
        heldFinish = () => finishPrompt(sessionId, promptText, turn, plan);
      } else {
        finishPrompt(sessionId, promptText, turn, plan);
      }
      return;
    }
    if (method === 'fixture/snapshot') { reply(id, { promptCount }); return; }
    if (method === 'fixture/release') {
      const finish = heldFinish;
      heldFinish = null;
      finish?.();
      reply(id, { released: finish !== null });
      return;
    }
    fail(id, 'unexpected method ' + method);
  };
  const input = createInterface({ input: process.stdin, crlfDelay: Infinity });
  input.on('close', () => process.exit(0));
  input.on('line', (line) => {
    try { handle(JSON.parse(line)); }
    catch (error) { trace({ method: 'fake-error', message: String(error) }); }
  });
}
`;
  const script = join(dir, 'fake-sdk.mjs');
  writeFileSync(script, source);
  if (process.platform === 'win32') {
    const program = join(dir, 'fake-sdk.cmd');
    const node = process.execPath.replaceAll('%', '%%');
    writeFileSync(program, `@echo off\r\n"${node}" "%~dp0fake-sdk.mjs" %*\r\n`);
    return program;
  }
  const program = join(dir, 'fake-sdk.sh');
  writeFileSync(program, `#!/bin/sh\nexec ${quoteShell(process.execPath)} ${quoteShell(script)} "$@"\n`, {
    mode: 0o755,
  });
  return program;
}

function withTempHome<T>(home: string, body: () => T): T {
  const keys = ['HOME', 'USERPROFILE'] as const;
  const before = keys.map((key) => process.env[key]);
  for (const key of keys) process.env[key] = home;
  try {
    return body();
  } finally {
    keys.forEach((key, index) => {
      const value = before[index];
      if (value === undefined) delete process.env[key];
      else process.env[key] = value;
    });
  }
}

function parseRecords(file: string): RpcRecord[] {
  if (!existsSync(file)) return [];
  return readFileSync(file, 'utf8').split('\n').flatMap((line) => {
    if (line.trim() === '') return [];
    try {
      const entry = JSON.parse(line) as { method?: unknown; params?: unknown };
      if (typeof entry.method !== 'string' || entry.params === null || typeof entry.params !== 'object') {
        return [];
      }
      return [{ method: entry.method, params: entry.params as Record<string, unknown> }];
    } catch {
      return [];
    }
  });
}

function internals(session: DshSession): Harness['internalSdk'] extends () => infer T ? T : never {
  return (session as unknown as {
    readonly sdk: {
      readonly proc: ChildProcessWithoutNullStreams | null;
      rpc(method: string, params: unknown, timeoutMs?: number): Promise<unknown>;
    };
  }).sdk;
}

async function waitForPrompt(traceFile: string, text: string): Promise<void> {
  let check: () => void = () => {};
  const watcher = watch(traceFile, () => check());
  let deadline: ReturnType<typeof setTimeout> | undefined;
  try {
    await new Promise<void>((resolve, reject) => {
      check = () => {
        try {
          if (parseRecords(traceFile).some((entry) => (
            entry.method === 'session/prompt'
            && (entry.params['contentBlocks'] as Array<{ text?: unknown }> | undefined)?.[0]?.text === text
          ))) resolve();
        } catch (error) {
          reject(error);
        }
      };
      watcher.once('error', reject);
      deadline = setTimeout(() => reject(new Error(`fake SDK did not receive prompt: ${text}`)), 3_000);
      check();
    });
  } finally {
    clearTimeout(deadline);
    watcher.close();
  }
}

async function stopSdk(session: DshSession): Promise<void> {
  const proc = internals(session).proc;
  if (proc === null) return;
  const closed = new Promise<void>((resolve) => { proc.once('close', () => resolve()); });
  session.stop();
  proc.stdin.end();
  await closed;
}

async function makeHarness(options: {
  readonly mode?: 'sdk' | 'headless';
  readonly initialSessionId?: string;
} = {}): Promise<Harness> {
  const root = mkdtempSync(join(tmpdir(), 'session-tool-receipts-'));
  const stateDir = join(root, 'state');
  mkdirSync(stateDir, { recursive: true });
  const sessionFile = join(stateDir, 'session.json');
  const configFile = join(root, 'fake-config.json');
  const traceFile = join(root, 'fake-rpc.jsonl');
  const program = fakeSdkProgram(root);
  const home = join(root, 'home');
  mkdirSync(home, { recursive: true });
  if (options.initialSessionId !== undefined) {
    writeFileSync(sessionFile, JSON.stringify({ id: options.initialSessionId }));
  }
  writeFileSync(configFile, JSON.stringify({ plans: {} }));
  writeFileSync(traceFile, '');
  const session = withTempHome(home, () => new DshSession({
    program,
    workDir: join(root, 'work'),
    sessionFile,
    mode: options.mode ?? 'sdk',
    timeoutMs: 3_000,
    log: () => {},
  }));
  // 回执来自 stdio，fixture 无需打开实时侧通道监听端口。
  const live = (session as unknown as { readonly live: { ensure(): Promise<void> } }).live;
  live.ensure = async () => {};
  let disposed = false;

  return {
    session,
    configure: (value) => { writeFileSync(configFile, JSON.stringify(value)); },
    records: () => parseRecords(traceFile),
    promptRecords: () => parseRecords(traceFile).filter((entry) => entry.method === 'session/prompt'),
    waitForPrompt: (text) => waitForPrompt(traceFile, text),
    internalSdk: () => internals(session),
    dispose: async () => {
      if (disposed) return;
      disposed = true;
      await stopSdk(session);
      rmSync(root, { recursive: true, force: true, maxRetries: 8, retryDelay: 40 });
    },
  };
}

function eventFrame(sessionId: string, type: string, data: Record<string, unknown>, seq: number): Buffer {
  return Buffer.from(`${JSON.stringify({
    jsonrpc: '2.0',
    method: 'session.event',
    params: { sessionId, event: { type, data, seq } },
  })}\n`, 'utf8');
}

function receiptFrom(result: { readonly toolReceipts?: readonly SessionToolReceipt[] }, callId: string): SessionToolReceipt {
  const receipt = result.toolReceipts?.find((item) => item.callId === callId);
  assert.ok(receipt, `missing structured tool receipt for ${callId}`);
  return receipt;
}

test('S8-H1 每轮 receipts 独立返回，正常无工具轮为空', { timeout: 10_000 }, async () => {
  const h = await makeHarness();
  try {
    h.configure({ plans: {
      'first round': {
        events: [
          { type: 'tool/call', data: { name: 'send_message', callId: 'first-call', targetId: 'child-7' } },
          {
            type: 'tool/result',
            data: { callId: 'first-call', result: { accepted: true }, accepted: true, isError: false },
          },
        ],
      },
      'second round': {},
      'orphan result': {
        text: '报告已经整理完毕。',
        events: [
          { type: 'tool/result', data: { name: 'send_message', targetId: 'child-7', accepted: true } },
        ],
      },
    } });

    const first = await h.session.ask('first round');
    const second = await h.session.ask('second round');
    const orphan = await h.session.ask('orphan result');
    const firstReceipt = receiptFrom(first, 'first-call');

    assert.equal(firstReceipt.name, 'send_message');
    assert.equal(firstReceipt.targetId, 'child-7');
    assert.equal(firstReceipt.resultObserved, true);
    assert.equal(firstReceipt.accepted, true);
    assert.equal(second.toolReceipts?.length ?? 0, 0, '前一轮回执不能留到下一轮');
    assert.equal(orphan.text, '报告已经整理完毕。');
    assert.equal(
      orphan.toolReceipts?.some((item) => item.name === 'send_message') ?? false,
      false,
      '孤立的 tool/result 不能伪造 send_message 回执',
    );
  } finally {
    await h.dispose();
  }
});

test('S8-H2 有 callId 时按 callId 配对，不按到达顺序猜', { timeout: 10_000 }, async () => {
  const h = await makeHarness();
  try {
    h.configure({ plans: { paired: { events: [
      { type: 'tool/call', data: { name: 'send_message', callId: 'call-a', targetId: 'child-a' } },
      { type: 'tool/call', data: { name: 'send_message', callId: 'call-b', targetId: 'child-b' } },
      {
        type: 'tool/result',
        data: { callId: 'call-b', result: { accepted: true }, accepted: true },
      },
      {
        type: 'tool/result',
        data: { callId: 'call-a', result: { accepted: false }, accepted: false },
      },
    ] } } });

    const result = await h.session.ask('paired');
    const callA = receiptFrom(result, 'call-a');
    const callB = receiptFrom(result, 'call-b');
    assert.equal(callA.targetId, 'child-a');
    assert.equal(callA.accepted, false);
    assert.equal(callB.targetId, 'child-b');
    assert.equal(callB.accepted, true);
    assert.equal(callA.resultObserved, true);
    assert.equal(callB.resultObserved, true);
  } finally {
    await h.dispose();
  }
});

test('S8-H3 唯一一條無 callId 的 send_message 可以配對 result', { timeout: 10_000 }, async () => {
  const h = await makeHarness();
  try {
    h.configure({ plans: { unique: { events: [
      { type: 'tool/call', data: { name: 'send_message', targetId: 'child-unique' } },
      { type: 'tool/result', data: { result: { accepted: true }, accepted: true } },
    ] } } });

    const result = await h.session.ask('unique');
    const receipt = result.toolReceipts?.find((item) => item.name === 'send_message');
    assert.ok(receipt);
    assert.equal(receipt.targetId, 'child-unique');
    assert.equal(receipt.resultObserved, true);
    assert.equal(receipt.accepted, true);
  } finally {
    await h.dispose();
  }
});

test('S8-H3 多条无 callId 的 send_message 回执不作猜配', { timeout: 10_000 }, async () => {
  const h = await makeHarness();
  try {
    h.configure({ plans: { ambiguous: { events: [
      { type: 'tool/call', data: { name: 'send_message', targetId: 'child-a' } },
      { type: 'tool/call', data: { name: 'send_message', targetId: 'child-b' } },
      { type: 'tool/result', data: { result: { accepted: true }, accepted: true } },
      { type: 'tool/result', data: { result: { accepted: true }, accepted: true } },
    ] } } });

    const result = await h.session.ask('ambiguous');
    const sends = result.toolReceipts?.filter((item) => item.name === 'send_message') ?? [];
    assert.equal(sends.length, 2);
    assert.ok(sends.every((item) => item.resultObserved === false), '歧义结果不能分配给任一 call');
  } finally {
    await h.dispose();
  }
});

test('S8-H4 旧轮 tool 事件不能并入当前轮 receipts', { timeout: 10_000 }, async () => {
  const h = await makeHarness();
  try {
    h.configure({ plans: {
      first: { turn: 1 },
      second: { turn: 2, events: [
        { type: 'tool/call', data: { turn: 1, name: 'send_message', callId: 'stale-call', targetId: 'old-child' } },
        { type: 'tool/result', data: { turn: 1, callId: 'stale-call', accepted: true } },
        { type: 'tool/call', data: { name: 'send_message', callId: 'current-call', targetId: 'new-child' } },
        { type: 'tool/result', data: { callId: 'current-call', accepted: true } },
      ] },
    } });

    await h.session.ask('first');
    const second = await h.session.ask('second');
    assert.equal(second.toolReceipts?.some((item) => item.callId === 'stale-call') ?? false, false);
    assert.equal(receiptFrom(second, 'current-call').targetId, 'new-child');
  } finally {
    await h.dispose();
  }
});

test('S8-H5 旧 SDK 代次迟到的 tool 事件不能进入新轮 receipts', { timeout: 10_000 }, async () => {
  const h = await makeHarness();
  try {
    h.configure({ plans: {
      before: {},
      after: {
        turn: 2,
        hold: true,
        events: [
          { type: 'tool/call', data: { name: 'send_message', callId: 'fresh-call', targetId: 'fresh-child' } },
          { type: 'tool/result', data: { callId: 'fresh-call', accepted: true } },
        ],
      },
    } });
    const first = await h.session.ask('before');
    const oldProcess = h.internalSdk().proc;
    assert.ok(oldProcess);
    await stopSdk(h.session);

    const pending = h.session.ask('after');
    void pending.catch(() => {});
    await h.waitForPrompt('after');
    // snapshot 的回包排在新一代 turn/start 之后。
    await h.internalSdk().rpc('fixture/snapshot', {});

    const sessionId = first.sessionId;
    assert.ok(sessionId);
    assert.equal(h.promptRecords().at(-1)?.params['sessionId'], sessionId);
    oldProcess.stdout.emit('data', eventFrame(sessionId, 'tool/call', {
      name: 'send_message', callId: 'retired-call', targetId: 'retired-child', turn: 2,
    }, 201));
    oldProcess.stdout.emit('data', eventFrame(sessionId, 'tool/result', {
      callId: 'retired-call', accepted: true, turn: 2,
    }, 202));
    await h.internalSdk().rpc('fixture/release', {});
    const after = await pending;

    assert.equal(after.toolReceipts?.some((item) => item.callId === 'retired-call') ?? false, false);
    assert.equal(receiptFrom(after, 'fresh-call').targetId, 'fresh-child');
  } finally {
    await h.dispose();
  }
});

test('S8-H6 askContinuation 复用 ask 队列，不并发发送 prompt', { timeout: 10_000 }, async () => {
  const h = await makeHarness();
  try {
    const seed = await h.session.ask('queue seed');
    const parentSessionId = seed.sessionId;
    assert.ok(parentSessionId, 'seed ask must expose the parent session');
    h.configure({ plans: {
      'first continuation': { hold: true, text: '[ASYNC]' },
      'second continuation': { text: '[ASYNC]' },
      'ordinary ask': { text: '普通答复' },
    } });
    const continuationHost = h.session as unknown as SubagentContinuationHost;
    const resumeForContinuation = (h.session as unknown as {
      resumeForContinuation?: (expectedParentSessionId: string) => Promise<{
        readonly sessionId: string | null;
        readonly resumed: boolean;
        readonly leaseId?: string;
      }>;
    }).resumeForContinuation;
    assert.equal(typeof resumeForContinuation, 'function', 'S8 requires DshSession.resumeForContinuation');
    const resume = resumeForContinuation as NonNullable<typeof resumeForContinuation>;
    // S9.3：每次续作都必须有自己的未消费 leaseId；两条排队续作各申请一条。
    const firstResume = await resume.call(continuationHost, parentSessionId);
    const secondResume = await resume.call(continuationHost, parentSessionId);
    const firstLeaseId = firstResume.leaseId;
    const secondLeaseId = secondResume.leaseId;
    assert.equal(firstResume.resumed, true, 'first resume should succeed for the seeded parent');
    assert.equal(secondResume.resumed, true, 'second resume should succeed for the seeded parent');
    assert.ok(typeof firstLeaseId === 'string' && firstLeaseId !== '', 'first continuation needs a lease');
    assert.ok(typeof secondLeaseId === 'string' && secondLeaseId !== '', 'second continuation needs a lease');
    assert.notEqual(firstLeaseId, secondLeaseId, 'each continuation must use its own lease');

    const askContinuation = (h.session as unknown as {
      askContinuation?: (prompt: string, leaseId?: string) => Promise<{
        readonly text: string;
        readonly toolReceipts: readonly SessionToolReceipt[];
      }>;
    }).askContinuation;
    assert.equal(typeof askContinuation, 'function', 'S8 requires DshSession.askContinuation');
    const ask = askContinuation as NonNullable<typeof askContinuation>;

    const first = ask.call(continuationHost, 'first continuation', firstLeaseId);
    void first.catch(() => {});
    await h.waitForPrompt('first continuation');
    const second = ask.call(continuationHost, 'second continuation', secondLeaseId);
    void second.catch(() => {});
    const ordinary = h.session.ask('ordinary ask');
    void ordinary.catch(() => {});

    try {
      await nextImmediate();
      const snapshot = await h.internalSdk().rpc('fixture/snapshot', {}) as { promptCount?: unknown };
      assert.equal(snapshot.promptCount, 2, '首条续作占用队列时，普通 ask 和后续续作都应等待');
      assert.deepEqual(
        h.promptRecords().map((entry) => (
          (entry.params['contentBlocks'] as Array<{ text?: unknown }> | undefined)?.[0]?.text
        )),
        ['queue seed', 'first continuation'],
      );
    } finally {
      await h.internalSdk().rpc('fixture/release', {});
      await Promise.allSettled([first, second, ordinary]);
    }

    const [firstResult, secondResult, ordinaryResult] = await Promise.all([first, second, ordinary]);
    assert.equal(firstResult.text, '[ASYNC]');
    assert.equal(secondResult.text, '[ASYNC]');
    assert.equal(ordinaryResult.text, '普通答复');
    assert.deepEqual(
      h.promptRecords().map((entry) => (
        (entry.params['contentBlocks'] as Array<{ text?: unknown }> | undefined)?.[0]?.text
      )),
      ['queue seed', 'first continuation', 'second continuation', 'ordinary ask'],
    );
  } finally {
    await h.dispose();
  }
});

test('S8-H7 resumeForContinuation resume 失败时保留 parent 指针且不发新 prompt', { timeout: 10_000 }, async () => {
  const h = await makeHarness();
  try {
    const seed = await h.session.ask('resume seed');
    const parentSessionId = seed.sessionId;
    assert.ok(parentSessionId);
    await stopSdk(h.session);
    h.configure({ resumeFailure: true });

    const resumeForContinuation = (h.session as unknown as {
      resumeForContinuation?: (expectedParentSessionId: string) => Promise<{
        readonly sessionId: string | null;
        readonly resumed: boolean;
      }>;
    }).resumeForContinuation;
    assert.equal(
      typeof resumeForContinuation,
      'function',
      'S8 requires an explicit continuation resume entry point',
    );
    const resume = resumeForContinuation as NonNullable<typeof resumeForContinuation>;
    let outcome: { readonly sessionId: string | null; readonly resumed: boolean } | null = null;
    let failure: unknown;
    try {
      outcome = await resume.call(h.session, parentSessionId);
    } catch (error) {
      failure = error;
    }

    assert.ok(failure !== undefined || outcome?.resumed === false || outcome?.sessionId === null);
    assert.equal(h.session.currentSessionId, parentSessionId, 'resume 失败不能换成新主会话指针');
    assert.equal(h.promptRecords().length, 1, 'resume 失败不能偷偷发送新会话 prompt');
    assert.ok(h.records().some((entry) => (
      entry.method === 'session/resume' && entry.params['sessionId'] === parentSessionId
    )), 'continuation resume 必须显式尝试既有 parent session');
  } finally {
    await h.dispose();
  }
});

async function continueChild(session: DshSession, parentSessionId: string) {
  const continuation = await import('../src/subagent-continuation.ts');
  assert.equal(
    typeof continuation.SubagentContinuationAdapter,
    'function',
    'S8 requires a runtime SubagentContinuationAdapter export',
  );
  const adapter = new continuation.SubagentContinuationAdapter(session as unknown as SubagentContinuationHost);
  return await adapter.continue({
    taskId: 'task-7',
    oldAttemptId: 'attempt-1',
    newAttemptId: 'attempt-2',
    childId: 'child-7',
    parentSessionId,
    query: '继续',
    reason: 'user_retry',
  });
}

function sessionOperations(h: Harness) {
  return h.records().filter(({ method, params }) => (
    method.startsWith('session/')
    && !((method === 'session/fork' || method === 'session/cancel') && params['sessionId'] === '__probe__')
  ));
}

test('S8-H7 请求正确 parent 但宿主恢复另一会话时，adapter 拒绝且保留原指针', { timeout: 10_000 }, async () => {
  const parentSessionId = 'saved-parent';
  const h = await makeHarness({ initialSessionId: parentSessionId });
  try {
    h.configure({ resumeSessionId: 'different-parent' });

    const result = await continueChild(h.session, parentSessionId);

    assert.equal(result.outcome, 'rejected');
    assert.equal(h.session.currentSessionId, parentSessionId);
    const operations = sessionOperations(h);
    assert.deepEqual(operations.map((entry) => entry.method), ['session/resume'],
      '只请求恢复指定 parent，不能发送 prompt 或创建替代会话');
    assert.equal(operations[0]?.params['sessionId'], parentSessionId);
  } finally {
    await h.dispose();
  }
});

test('S8-H7 expected parent 不同时，不能将已保存的会话当作恢复目标', { timeout: 10_000 }, async () => {
  const storedParentSessionId = 'saved-parent';
  const expectedParentSessionId = 'requested-parent';
  const h = await makeHarness({ initialSessionId: storedParentSessionId });
  try {
    h.configure({ resumeSessionId: storedParentSessionId });

    const result = await continueChild(h.session, expectedParentSessionId);

    assert.equal(result.outcome, 'rejected');
    assert.equal(h.session.currentSessionId, storedParentSessionId);
    assert.ok(sessionOperations(h).every(({ method, params }) => (
      method === 'session/resume' && params['sessionId'] === expectedParentSessionId
    )), '任何恢复请求都必须指向传入的 parent，不能发送 prompt 或创建替代会话');
  } finally {
    await h.dispose();
  }
});

test('S8-H7 headless 模式经 continuation adapter 明确 rejected', { timeout: 10_000 }, async () => {
  const h = await makeHarness({ mode: 'headless' });
  try {
    const seed = await h.session.ask('headless seed');
    assert.equal(seed.sessionId, 'headless-session');
    assert.equal(h.records().filter((entry) => entry.method === 'headless').length, 1);
    const result = await continueChild(h.session, seed.sessionId);
    assert.equal(result.outcome, 'rejected');
    assert.equal(h.records().filter((entry) => entry.method === 'headless').length, 1);
    assert.equal(h.records().some((entry) => entry.method === 'session/prompt'), false);
  } finally {
    await h.dispose();
  }
});

// S8 coverage matrix:
// H1 per-round receipts and orphan result isolation: first test.
// H2 callId precedence: reversed-result pairing test.
// H3 unique no-callId matching and ambiguous no-callId rejection: next two tests.
// H4 stale round isolation: old turn-id test.
// H5 SDK generation isolation: retired process stdout test.
// H6 shared serialized ask queue: concurrent askContinuation test.
// H7 resume failure, host/expected parent mismatches, and headless capability boundary: final four tests.
