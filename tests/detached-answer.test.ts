/**
 * 「放手」的委派轮：答案不能静默丢掉。
 *
 * 委派轮撞上插话时**不取消**：让上游跑完；`ask` 立刻收成空答复（这一轮已经作废），
 * 答案回来时交给 `onAnnounce`（与后台任务结算同一口播报），并始终回注记忆。
 *
 * 协议/归属/租约/取消/子会话/自发轮/reset 用进程内 fake SDK 精确驱动；
 * 保留两条真实 node 子进程 E2E，守住 stdio 接线与进程换代。
 */
import assert from 'node:assert/strict';
import { chmodSync, existsSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test, type TestContext } from 'node:test';

import { asTurnGen, asTurnNo } from '../src/causal.ts';
import type { TurnTicket } from '../src/kernel.ts';
import { DshSession } from '../src/session.ts';
import {
  createFakeSdkHarness,
  type FakeSdk,
  type FakeSdkHarness,
  type FakeSdkRpc,
} from './helpers/fake-sdk.ts';

const wait = async (ms: number): Promise<void> => {
  await new Promise((resolve) => { setTimeout(resolve, ms); });
};

/** 测试桩边界：票据坐标只在构造时转成品牌类型。 */
function ticketAt(no: number, gen: number): TurnTicket {
  return { no: asTurnNo(no), gen: asTurnGen(gen) };
}

const ticket = ticketAt(1, 1);

interface Gate {
  readonly promise: Promise<void>;
  readonly open: () => void;
}

function gate(): Gate {
  let open!: () => void;
  const promise = new Promise<void>((resolve) => {
    open = () => { resolve(); };
  });
  return { promise, open };
}

interface InProcSession extends FakeSdkHarness {
  readonly announced: string[];
  /** 回注记忆的出口：`[用户原话, 答案, 会不会补播]` */
  readonly recalled: Array<[string, string, boolean]>;
  readonly logs: string[];
}

/** 进程内真实 JSON-RPC 管道：不 spawn、不跑模型，所有事件按测试节奏同步发出。 */
function inProcSession(
  t: TestContext,
  onRpc?: (sdk: FakeSdk, rpc: FakeSdkRpc) => boolean,
): InProcSession {
  const logs: string[] = [];
  const h = createFakeSdkHarness(t, {
    prefix: 'dsh-detach-',
    sessionOptions: {
      provider: 'p',
      model: 'm',
      timeoutMs: 4_000,
      log: (line) => { logs.push(line); },
    },
    ...(onRpc === undefined ? {} : { onRpc }),
  });
  const announced: string[] = [];
  const recalled: Array<[string, string, boolean]> = [];
  h.session.onAnnounce = (text) => { announced.push(text); };
  h.session.onDetachedAnswer = (userText, answer, spoken) => {
    recalled.push([userText, answer, spoken]);
  };
  return Object.assign(h, { announced, recalled, logs }) as InProcSession;
}

/** 让 prompt 进入 dsh 后扣住 `finish`，由测试决定答案何时回来。 */
function holdPlan(
  h: InProcSession,
  prompt: string,
  answer: string,
  turn = 1,
): Promise<void> {
  const started = gate();
  h.plans.set(prompt, {
    turn,
    text: answer,
    hold: true,
    emit: () => { started.open(); },
  });
  return started.promise;
}

interface RealSession {
  readonly session: DshSession;
  readonly announced: string[];
  readonly recalled: Array<[string, string, boolean]>;
  readonly dir: string;
  readonly waitAnnounce: () => Promise<string>;
  readonly dispose: () => void;
}

function installNodeProgram(dir: string, fileName: string, source: string): string {
  const script = join(dir, fileName);
  writeFileSync(script, source);
  if (process.platform === 'win32') {
    const node = process.execPath.replaceAll('%', '%%');
    const shim = join(dir, fileName.replace(/\.mjs$/, '.cmd'));
    writeFileSync(shim, `@echo off\r\n"${node}" "${script}" %*\r\n`);
    return shim;
  }
  const shim = join(dir, fileName.replace(/\.mjs$/, '.sh'));
  writeFileSync(shim, `#!/bin/sh\nexec "${process.execPath}" "${script}" "$@"\n`);
  chmodSync(shim, 0o755);
  return shim;
}

async function waitForFile(path: string, timeoutMs = 15_000): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  while (!existsSync(path)) {
    if (Date.now() > deadline) throw new Error(`没有等到标记文件 ${path}`);
    await wait(10);
  }
}

function makeRealSession(
  programFor: (dir: string) => string,
  timeoutMs = 8_000,
): RealSession {
  const dir = mkdtempSync(join(tmpdir(), 'dsh-detach-'));
  const announced: string[] = [];
  const recalled: Array<[string, string, boolean]> = [];
  let announceWaiter: ((text: string) => void) | null = null;
  const session = new DshSession({
    program: programFor(dir),
    workDir: dir,
    sessionFile: join(dir, 'session.json'),
    mode: 'sdk',
    provider: 'p',
    model: 'm',
    timeoutMs,
    log: () => {},
  });
  session.onAnnounce = (text) => {
    announced.push(text);
    const waiter = announceWaiter;
    announceWaiter = null;
    waiter?.(text);
  };
  session.onDetachedAnswer = (userText, answer, spoken) => {
    recalled.push([userText, answer, spoken]);
  };
  return {
    session,
    announced,
    recalled,
    dir,
    waitAnnounce: async () => {
      const first = announced[0];
      if (first !== undefined) return first;
      return await new Promise<string>((resolve, reject) => {
        const timer = setTimeout(() => {
          announceWaiter = null;
          reject(new Error('没有等到播报'));
        }, 5_000);
        announceWaiter = (text) => {
          clearTimeout(timer);
          resolve(text);
        };
      });
    },
    dispose: () => {
      session.stop();
      // 侧通道是个真监听端口：不关掉事件循环不会退
      (session as unknown as { liveRelay: { close(): void } | null }).liveRelay?.close();
      try {
        rmSync(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
      } catch {
        // 子进程 cwd 句柄尚未完全释放；临时目录不影响结论
      }
    },
  };
}

interface DetachedLeaseView {
  turnNo: number | null;
  userText: string;
  text: string;
}

/** 测试里看放手租约有没有残留。这些字段是私有的，行为测完还得核对「一个都不剩」。 */
function turnView(session: DshSession): {
  detachedLease: DetachedLeaseView | null;
  tailSwallow: { phase: string; turnNo: number | null } | null;
  assistantText: string;
  activeUserText: string;
  turnPhase: string;
  spontaneous: { readonly isActive: boolean };
} {
  return session as unknown as {
    detachedLease: DetachedLeaseView | null;
    tailSwallow: { phase: string; turnNo: number | null } | null;
    assistantText: string;
    activeUserText: string;
    turnPhase: string;
    spontaneous: { readonly isActive: boolean };
  };
}

/** 真实子进程：prompt 落一个标记，答案等 `release-answer` 才回来。 */
function fakeDetachedSmoke(dir: string): string {
  const source = `
import { existsSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
const dir = ${JSON.stringify(dir)};
process.stdin.setEncoding('utf8');
let buf = '';
const send = (o) => { process.stdout.write(JSON.stringify(o) + '\\n'); };
const event = (sessionId, type, seq, data) => {
  send({ jsonrpc: '2.0', method: 'session.event', params: { sessionId, event: { type, seq, data } } });
};
const status = (sessionId, s) => {
  send({ jsonrpc: '2.0', method: 'session.status', params: { sessionId, status: s } });
};
process.stdin.on('data', (chunk) => {
  buf += chunk;
  let nl;
  while ((nl = buf.indexOf('\\n')) >= 0) {
    const line = buf.slice(0, nl).trim();
    buf = buf.slice(nl + 1);
    if (line === '') continue;
    const msg = JSON.parse(line);
    const { id, method, params } = msg;
    if (method === 'shutdown') process.exit(0);
    if (method === 'session/prompt') {
      send({ jsonrpc: '2.0', id, result: {} });
      const sessionId = params.sessionId;
      writeFileSync(join(dir, 'prompt-1'), '1');
      status(sessionId, 'running');
      event(sessionId, 'turn/start', 1, { turn: 1 });
      const timer = setInterval(() => {
        if (!existsSync(join(dir, 'release-answer'))) return;
        clearInterval(timer);
        event(sessionId, 'assistant/message', 2, {
          message: { content: [{ type: 'text', text: '查到两台，都在跑。1' }] },
        });
        event(sessionId, 'turn/end', 3, { turn: 1, reason: { kind: 'completed' } });
        status(sessionId, 'idle');
      }, 10);
      continue;
    }
    send({ jsonrpc: '2.0', id, result: {} });
  }
});
`;
  return installNodeProgram(dir, 'fake-detached-smoke.mjs', source);
}

/** 真实子进程：旧进程收到 shutdown 后等 `kill-old`；换代后的进程把答案扣到 `release-answer`。 */
function fakeRestart(dir: string): string {
  const source = `
import { existsSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
const dir = ${JSON.stringify(dir)};
process.stdin.setEncoding('utf8');
let buf = '';
const send = (o) => { process.stdout.write(JSON.stringify(o) + '\\n'); };
const event = (sessionId, type, seq, data) => {
  send({ jsonrpc: '2.0', method: 'session.event', params: { sessionId, event: { type, seq, data } } });
};
const status = (sessionId, s) => {
  send({ jsonrpc: '2.0', method: 'session.status', params: { sessionId, status: s } });
};
process.stdin.on('data', (chunk) => {
  buf += chunk;
  let nl;
  while ((nl = buf.indexOf('\\n')) >= 0) {
    const line = buf.slice(0, nl).trim();
    buf = buf.slice(nl + 1);
    if (line === '') continue;
    const msg = JSON.parse(line);
    const { id, method, params } = msg;
    if (method === 'shutdown') {
      const timer = setInterval(() => {
        if (!existsSync(join(dir, 'kill-old'))) return;
        clearInterval(timer);
        try { writeFileSync(join(dir, 'old-exiting'), '1'); } catch { /* 测试目录还在 */ }
        process.exit(0);
      }, 10);
      continue;
    }
    if (method === 'session/prompt') {
      send({ jsonrpc: '2.0', id, result: {} });
      const sessionId = params.sessionId;
      const second = existsSync(join(dir, 'second-life'));
      writeFileSync(join(dir, second ? 'prompt-2' : 'prompt-1'), '1');
      const deliver = () => {
        status(sessionId, 'running');
        event(sessionId, 'turn/start', 1, { turn: 1 });
        event(sessionId, 'assistant/message', 2, {
          message: { content: [{ type: 'text', text: '新进程的答复' }] },
        });
        event(sessionId, 'turn/end', 3, { turn: 1, reason: { kind: 'completed' } });
        status(sessionId, 'idle');
      };
      if (!second) {
        setTimeout(deliver, 20);
      } else {
        const timer = setInterval(() => {
          if (!existsSync(join(dir, 'release-answer'))) return;
          clearInterval(timer);
          deliver();
        }, 10);
      }
      continue;
    }
    send({ jsonrpc: '2.0', id, result: {} });
  }
});
`;
  return installNodeProgram(dir, 'fake-restart.mjs', source);
}

test('放手：ask 立刻收空答复（不抛、不挂），答案回来走播报', { timeout: 30_000 }, async () => {
  const h = makeRealSession(fakeDetachedSmoke);
  try {
    const pending = h.session.ask('查一下机器', undefined, { ticket });
    await waitForFile(join(h.dir, 'prompt-1'));
    h.session.detachTurn(ticket);

    const result = await pending;
    assert.equal(result.text, '', '这一轮已经作废了，不该把答案当成它的');
    assert.equal(result.detached, true, '上层要能分辨「放手」和「真的没答」');
    assert.equal(h.announced.length, 0, '答案还没回来，不能提前播');

    writeFileSync(join(h.dir, 'release-answer'), '1');
    assert.equal(await h.waitAnnounce(), '查到两台，都在跑。1', '答案必须从播报口出来');
  } finally {
    h.dispose();
  }
});

test('不放手时答案照旧回到 ask，不重复播报', async (t) => {
  const h = inProcSession(t);
  h.plans.set('查一下机器', { turn: 1, text: '查到两台，都在跑。1' });
  const result = await h.session.ask('查一下机器', undefined, { ticket });
  assert.equal(result.text, '查到两台，都在跑。1');
  assert.equal(result.detached, undefined);
  assert.equal(h.announced.length, 0, '没放手就是正常一轮，播报口不该响');
  assert.equal(h.session.isBusy(), false);
});

test('放手后又开新一轮：旧答案既不播、也不能串成新一轮的答案', async (t) => {
  const firstStarted = gate();
  const secondStarted = gate();
  let releaseFirst: (() => void) | null = null;
  const h = inProcSession(t, (sdk, rpc) => {
    if (rpc.method !== 'session/prompt') return false;
    const sessionId = rpc.params.sessionId;
    if (sessionId === undefined) return true;
    const text = rpc.params.contentBlocks?.[0]?.text;
    if (text === '查一下机器') {
      sdk.send({ id: rpc.id, result: {} });
      sdk.status(sessionId, 'running');
      sdk.event(sessionId, 'turn/start', { turn: 1 });
      releaseFirst = () => {
        sdk.event(sessionId, 'assistant/message', {
          turn: 1,
          message: { content: [{ type: 'text', text: '答案1' }] },
        });
        sdk.event(sessionId, 'turn/end', { turn: 1, reason: { kind: 'completed' } });
        sdk.status(sessionId, 'idle');
      };
      firstStarted.open();
      return true;
    }
    if (text === '那别的事了') {
      sdk.send({ id: rpc.id, result: {} });
      secondStarted.open();
      return true;
    }
    return false;
  });

  const first = h.session.ask('查一下机器', undefined, { ticket });
  await firstStarted.promise;
  h.session.detachTurn(ticket);
  assert.equal((await first).detached, true);

  // 新一轮在旧答案回来之前就开了（生产里就是这样：「对。」自己又开一轮）
  const second = h.session.ask('那别的事了', undefined, { ticket: ticketAt(2, 1) });
  await secondStarted.promise;

  const release = releaseFirst as (() => void) | null;
  if (release === null) throw new Error('首轮 prompt 没有开始');
  release();

  const sessionId = h.session.currentSessionId;
  assert.ok(sessionId);
  const sdk = h.latestSdk();
  sdk.status(sessionId, 'running');
  sdk.event(sessionId, 'turn/start', { turn: 2 });
  sdk.event(sessionId, 'assistant/message', {
    turn: 2,
    message: { content: [{ type: 'text', text: '答案2' }] },
  });
  sdk.event(sessionId, 'turn/end', { turn: 2, reason: { kind: 'completed' } });
  sdk.status(sessionId, 'idle');

  assert.equal((await second).text, '答案2', '新一轮拿到的必须是它自己那一轮');
  assert.equal(h.announced.length, 0, '已经被新一轮顶掉的旧答案不能再补播一次');
  assert.deepEqual(
    h.recalled,
    [['查一下机器', '答案1', false]],
    '不补播 ≠ 丢掉：用户之后提起这件事，模型得知道答案是什么',
  );
});

test('放手后被播报出来的那一轮：`spoken` 为真（回注措辞要照实说"已经念过"）', async (t) => {
  const h = inProcSession(t);
  const started = holdPlan(h, '查一下机器', '查到两台，都在跑。1');
  const pending = h.session.ask('查一下机器', undefined, { ticket });
  await started;
  h.session.detachTurn(ticket);
  await pending;

  h.latestSdk().releaseHeld();
  assert.deepEqual(h.announced, ['查到两台，都在跑。1']);
  assert.deepEqual(
    h.recalled,
    [['查一下机器', '查到两台，都在跑。1', true]],
    '播出去了就要让回注口径是"已经用语音念过"',
  );
});

test('用户显式下令取消：连**已放手**的那一轮也一起取消，答案不再回注', async (t) => {
  const h = inProcSession(t);
  const started = holdPlan(h, '查一下机器', '答案');
  const pending = h.session.ask('查一下机器', undefined, { ticket });
  await started;
  h.session.detachTurn(ticket);
  await pending;

  assert.equal(h.session.isBusy(), true, '放手的轮还在跑，用户说"算了"才有东西可取消');
  // 不带票据：放手的轮没有等待者，票据比对在那里也不成立
  h.session.cancelTurn();
  assert.equal(h.session.isBusy(), false, '取消之后就没有活儿了');

  h.latestSdk().releaseHeld();
  assert.equal(h.recalled.length, 0, '用户说了不要了，答案不该再回注记忆');
  assert.equal(h.announced.length, 0, '也不该补播');
});

test('放手那一轮没发 idle（漏发/异常）也不会把答案串到下一轮', async (t) => {
  // 这正是「用计数器认领 idle」的死法：少一条 idle，后面每一轮都错位一格。
  // 改成按 `turn/end` 的**轮号**认领之后，漏发 idle 只影响「谁来唤醒等待者」，
  // 不会影响「这条答案是哪一轮的」。
  const firstStarted = gate();
  const secondStarted = gate();
  let releaseFirst: (() => void) | null = null;
  const h = inProcSession(t, (sdk, rpc) => {
    if (rpc.method !== 'session/prompt') return false;
    const sessionId = rpc.params.sessionId;
    if (sessionId === undefined) return true;
    const text = rpc.params.contentBlocks?.[0]?.text;
    if (text === '查一下机器') {
      sdk.send({ id: rpc.id, result: {} });
      sdk.status(sessionId, 'running');
      sdk.event(sessionId, 'turn/start', { turn: 1 });
      releaseFirst = () => {
        sdk.event(sessionId, 'assistant/message', {
          turn: 1,
          message: { content: [{ type: 'text', text: '答案1' }] },
        });
        sdk.event(sessionId, 'turn/end', { turn: 1, reason: { kind: 'completed' } });
        // 故意不发 idle
      };
      firstStarted.open();
      return true;
    }
    if (text === '那别的事了') {
      sdk.send({ id: rpc.id, result: {} });
      secondStarted.open();
      return true;
    }
    return false;
  });

  const first = h.session.ask('查一下机器', undefined, { ticket });
  await firstStarted.promise;
  h.session.detachTurn(ticket);
  await first;

  const second = h.session.ask('那别的事了', undefined, { ticket: ticketAt(2, 1) });
  await secondStarted.promise;

  const release = releaseFirst as (() => void) | null;
  if (release === null) throw new Error('首轮 prompt 没有开始');
  release();

  const sessionId = h.session.currentSessionId;
  assert.ok(sessionId);
  const sdk = h.latestSdk();
  sdk.status(sessionId, 'running');
  sdk.event(sessionId, 'turn/start', { turn: 2 });
  sdk.event(sessionId, 'assistant/message', {
    turn: 2,
    message: { content: [{ type: 'text', text: '答案2' }] },
  });
  sdk.event(sessionId, 'turn/end', { turn: 2, reason: { kind: 'completed' } });
  sdk.status(sessionId, 'idle');

  assert.equal((await second).text, '答案2', '第 2 轮的答案必须是第 2 轮的');
  assert.equal(h.announced.length, 0, '放手的旧答案不补播');
});

test('票据对不上时放手是空操作（迟到的放手不能摘掉下一轮的等待者）', async (t) => {
  const h = inProcSession(t);
  const started = holdPlan(h, '查一下机器', '答案。1');
  const pending = h.session.ask('查一下机器', undefined, { ticket });
  await started;
  h.session.detachTurn(ticketAt(99, 1));
  h.latestSdk().releaseHeld();

  const result = await pending;
  assert.equal(result.detached, undefined, '票据过期就不该放手');
  assert.equal(result.text, '答案。1');
});

test('子会话的 assistant/message 与 session.status 不进入主轮', async (t) => {
  const h = inProcSession(t, (sdk, rpc) => {
    if (rpc.method !== 'session/prompt') return false;
    const sessionId = rpc.params.sessionId;
    if (sessionId === undefined) return true;
    sdk.send({ id: rpc.id, result: {} });
    sdk.status(sessionId, 'running');
    sdk.event(sessionId, 'turn/start', { turn: 1 });

    sdk.event('child-session', 'assistant/message', {
      message: { content: [{ type: 'text', text: '子会话的答案' }] },
      usage: { inputTokens: 999, outputTokens: 999 },
    });
    sdk.status('child-session', 'running');
    sdk.status('child-session', 'idle');
    sdk.send({
      method: 'session.event',
      params: {
        event: {
          seq: 2,
          type: 'assistant/message',
          data: {
            message: { content: [{ type: 'text', text: '没有会话id' }] },
            usage: { inputTokens: 50, outputTokens: 50 },
          },
        },
      },
    });
    sdk.send({ method: 'session.status', params: { status: 'idle' } });

    sdk.event(sessionId, 'assistant/message', {
      message: { content: [{ type: 'text', text: '主会话的答案' }] },
      usage: { inputTokens: 3, outputTokens: 4 },
    });
    sdk.event('child-session', 'assistant/message', {
      message: { content: [{ type: 'text', text: '子会话覆盖' }] },
      usage: { inputTokens: 999, outputTokens: 1 },
    });
    sdk.status('child-session', 'idle');
    sdk.send({ method: 'session.status', params: { status: 'idle' } });
    sdk.event(sessionId, 'turn/end', { turn: 1, reason: { kind: 'completed' } });
    sdk.status(sessionId, 'idle');
    return true;
  });

  const result = await h.session.ask('查一下机器', undefined, { ticket });
  assert.equal(result.text, '主会话的答案');
  assert.equal(result.detached, undefined);
  assert.equal(result.usage?.inputTokens, 3, '子会话的 usage 不能折进主轮');
  assert.equal(result.usage?.outputTokens, 4);
  assert.equal(h.announced.length, 0, '子会话的 running/idle 不能被当成自发轮播出去');
  assert.equal(h.session.isBusy(), false);
});

test('session/prompt 抛错后 isBusy() 归 false，下一轮还能问', async (t) => {
  const h = inProcSession(t, (sdk, rpc) => {
    if (rpc.method !== 'session/prompt') return false;
    if (rpc.params.contentBlocks?.[0]?.text !== '第一次') return false;
    sdk.send({ id: rpc.id, error: { code: -32000, message: 'prompt failed' } });
    return true;
  });
  h.plans.set('第二次', { turn: 1, text: '第二次才成功' });

  await assert.rejects(
    () => h.session.ask('第一次', undefined, { ticket }),
    /prompt failed/,
  );
  assert.equal(h.session.isBusy(), false, 'RPC 失败不能把主轮锁在忙');
  const result = await h.session.ask('第二次', undefined, { ticket: ticketAt(2, 1) });
  assert.equal(result.text, '第二次才成功');
  assert.equal(result.detached, undefined);
  assert.equal(h.session.isBusy(), false);
});

test('过期票据在 activeTicket 已清空时不能放手', async (t) => {
  const h = inProcSession(t);
  h.plans.set('查一下机器', { turn: 1, text: '答案1' });
  h.plans.set('下一句', { turn: 2, text: '答案2' });

  const done = await h.session.ask('查一下机器', undefined, { ticket });
  assert.equal(done.text, '答案1');
  assert.equal(done.detached, undefined);
  assert.equal(h.session.isBusy(), false);

  h.session.detachTurn(ticket);
  assert.ok(
    h.logs.some((line) => line.includes('票据过期')),
    'activeTicket === null 时带票据的放手必须丢掉',
  );
  assert.equal(h.session.isBusy(), false);

  const next = await h.session.ask('下一句', undefined, { ticket: ticketAt(2, 1) });
  assert.equal(next.detached, undefined, '过期放手不能把下一轮标成 detached');
  assert.equal(next.text, '答案2');
  assert.equal(h.announced.length, 0);
  assert.equal(h.session.isBusy(), false);
});

test('放手之后过期票据取消不了；不带票据的人工取消仍然可以', async (t) => {
  const h = inProcSession(t);
  const started = holdPlan(h, '查一下机器', '答案');
  const pending = h.session.ask('查一下机器', undefined, { ticket });
  await started;
  h.session.detachTurn(ticket);
  await pending;

  assert.equal(h.session.isBusy(), true, '放手的轮还在跑');
  h.session.cancelTurn(ticketAt(99, 7));
  assert.equal(h.session.isBusy(), true, 'activeTicket === null 时过期票据不能取消已放手的轮');
  h.session.cancelTurn();
  assert.equal(h.session.isBusy(), false);

  h.latestSdk().releaseHeld();
  assert.equal(h.recalled.length, 0, '用户说了不要了，答案不该再回注记忆');
  assert.equal(h.announced.length, 0);
});

test('旧自发轮的 idle 不能提前结束新的 ask', async (t) => {
  const h = inProcSession(t, (sdk, rpc) => {
    if (rpc.method !== 'session/prompt') return false;
    const sessionId = rpc.params.sessionId;
    if (sessionId === undefined) return true;
    const text = rpc.params.contentBlocks?.[0]?.text;
    if (text === '第一句') {
      sdk.send({ id: rpc.id, result: {} });
      sdk.status(sessionId, 'running');
      sdk.event(sessionId, 'turn/start', { turn: 1 });
      sdk.event(sessionId, 'assistant/message', {
        message: { content: [{ type: 'text', text: '第一轮' }] },
      });
      sdk.event(sessionId, 'turn/end', { turn: 1, reason: { kind: 'completed' } });
      sdk.status(sessionId, 'idle');
      return true;
    }
    if (text === '第二句') {
      sdk.send({ id: rpc.id, result: {} });
      // 旧自发轮扣住的 idle 先到；它不能收掉这一轮
      sdk.status(sessionId, 'idle');
      sdk.status(sessionId, 'running');
      sdk.event(sessionId, 'turn/start', { turn: 3 });
      sdk.event(sessionId, 'assistant/message', {
        turn: 3,
        message: { content: [{ type: 'text', text: '第二轮' }] },
      });
      sdk.event(sessionId, 'turn/end', { turn: 3, reason: { kind: 'completed' } });
      sdk.status(sessionId, 'idle');
      return true;
    }
    return false;
  });

  const first = await h.session.ask('第一句', undefined, { ticket });
  assert.equal(first.text, '第一轮');

  const sessionId = h.session.currentSessionId;
  assert.ok(sessionId);
  const sdk = h.latestSdk();
  sdk.status(sessionId, 'running');
  sdk.event(sessionId, 'turn/start', { turn: 2 });
  sdk.event(sessionId, 'assistant/message', {
    message: { content: [{ type: 'text', text: '后台汇报' }] },
  });
  assert.ok(
    h.logs.some((line) => line.includes('自发开了一轮')),
    `自发轮没有开始：${JSON.stringify(h.logs)}`,
  );

  const second = await h.session.ask('第二句', undefined, { ticket: ticketAt(2, 1) });
  assert.equal(second.text, '第二轮', '旧自发 idle 不能把新一轮收成空答复或旧汇报');
  assert.equal(second.detached, undefined);
  assert.equal(h.announced.length, 0, '被新一轮接走的自发 idle 不该再播一次');
  assert.equal(h.session.isBusy(), false);
});

test('旧自发轮迟到的 turn/start 与消息不能解除 idle 保护或污染新 ask', async (t) => {
  const h = inProcSession(t, (sdk, rpc) => {
    if (rpc.method !== 'session/prompt') return false;
    const sessionId = rpc.params.sessionId;
    if (sessionId === undefined) return true;
    const text = rpc.params.contentBlocks?.[0]?.text;
    if (text === '第一句') {
      sdk.send({ id: rpc.id, result: {} });
      sdk.status(sessionId, 'running');
      sdk.event(sessionId, 'turn/start', { turn: 1 });
      sdk.event(sessionId, 'assistant/message', {
        message: { content: [{ type: 'text', text: '第一轮' }] },
      });
      sdk.event(sessionId, 'turn/end', { turn: 1, reason: { kind: 'completed' } });
      sdk.status(sessionId, 'idle');
      return true;
    }
    if (text === '第二句') {
      sdk.send({ id: rpc.id, result: {} });
      // 旧自发轮的 turn/start + 消息 + idle 姗姗来迟
      sdk.event(sessionId, 'turn/start', { turn: 2 });
      sdk.event(sessionId, 'assistant/message', {
        message: { content: [{ type: 'text', text: '后台汇报' }] },
      });
      sdk.status(sessionId, 'idle');
      sdk.status(sessionId, 'running');
      sdk.event(sessionId, 'turn/start', { turn: 3 });
      sdk.event(sessionId, 'assistant/message', {
        turn: 3,
        message: { content: [{ type: 'text', text: '第二轮' }] },
      });
      sdk.event(sessionId, 'turn/end', { turn: 3, reason: { kind: 'completed' } });
      sdk.status(sessionId, 'idle');
      return true;
    }
    return false;
  });

  const first = await h.session.ask('第一句', undefined, { ticket });
  assert.equal(first.text, '第一轮');

  const sessionId = h.session.currentSessionId;
  assert.ok(sessionId);
  h.latestSdk().status(sessionId, 'running');
  assert.ok(h.logs.some((line) => line.includes('自发开了一轮')));

  const second = await h.session.ask('第二句', undefined, { ticket: ticketAt(2, 1) });
  assert.equal(second.text, '第二轮');
  assert.equal(second.detached, undefined);
  assert.equal(h.announced.length, 0);
  assert.equal(h.session.isBusy(), false);
});

test('旧进程 close 不杀死新进程的 RPC，也不提前结束新一轮', { timeout: 30_000 }, async () => {
  const h = makeRealSession(fakeRestart);
  try {
    const first = await h.session.ask('第一问', undefined, { ticket });
    assert.equal(first.text, '新进程的答复');

    writeFileSync(join(h.dir, 'second-life'), '1');
    h.session.stop();

    let done = false;
    let failure: string | null = null;
    const pending = h.session.ask('第二问', undefined, { ticket: ticketAt(2, 1) }).then(
      (result) => {
        done = true;
        return result;
      },
      (error: Error) => {
        done = true;
        failure = error.message;
        return null;
      },
    );

    await waitForFile(join(h.dir, 'prompt-2'));
    writeFileSync(join(h.dir, 'kill-old'), '1');
    await waitForFile(join(h.dir, 'old-exiting'));
    await wait(300);
    assert.equal(
      done,
      false,
      failure === null
        ? '旧进程退出时新一轮不该已经结束'
        : `旧进程 close 误伤了新一轮：${failure}`,
    );

    writeFileSync(join(h.dir, 'release-answer'), '1');
    const result = await pending;
    assert.ok(result, failure ?? '新一轮没有答复');
    assert.equal(result?.text, '新进程的答复');
    assert.equal(failure, null);
    assert.equal(h.session.isBusy(), false);
  } finally {
    try { writeFileSync(join(h.dir, 'kill-old'), '1'); } catch { /* 目录可能已经收掉 */ }
    try { writeFileSync(join(h.dir, 'release-answer'), '1'); } catch { /* 同上 */ }
    h.dispose();
  }
});

test('放手后紧接新轮：新轮文本不覆盖旧租约，旧 turn/end 不吞新轮 idle', async (t) => {
  const firstStarted = gate();
  const h = inProcSession(t, (sdk, rpc) => {
    if (rpc.method !== 'session/prompt') return false;
    const sessionId = rpc.params.sessionId;
    if (sessionId === undefined) return true;
    const text = rpc.params.contentBlocks?.[0]?.text;
    if (text === '查一下机器') {
      sdk.send({ id: rpc.id, result: {} });
      sdk.status(sessionId, 'running');
      sdk.event(sessionId, 'turn/start', { turn: 1 });
      firstStarted.open();
      return true;
    }
    if (text === '那别的事了') {
      sdk.send({ id: rpc.id, result: {} });
      sdk.status(sessionId, 'running');
      sdk.event(sessionId, 'turn/start', { turn: 2 });
      sdk.event(sessionId, 'assistant/message', {
        turn: 2,
        message: { content: [{ type: 'text', text: '新轮答案' }] },
      });
      sdk.event(sessionId, 'assistant/message', {
        turn: 1,
        message: { content: [{ type: 'text', text: '旧轮答案' }] },
      });
      sdk.event(sessionId, 'turn/end', { turn: 1, reason: { kind: 'completed' } });
      sdk.status(sessionId, 'idle');
      sdk.event(sessionId, 'turn/end', { turn: 2, reason: { kind: 'completed' } });
      return true;
    }
    return false;
  });

  const first = h.session.ask('查一下机器', undefined, { ticket });
  await firstStarted.promise;
  h.session.detachTurn(ticket);
  const detached = await first;
  assert.equal(detached.text, '');
  assert.equal(detached.detached, true);

  const second = await h.session.ask('那别的事了', undefined, { ticket: ticketAt(2, 1) });
  assert.equal(second.text, '新轮答案', '新轮 assistant/message 必须留在前台，不能被旧租约收走');
  assert.equal(second.detached, undefined);
  assert.equal(h.announced.length, 0, '旧轮结算时新轮还在等，不能把旧答案再播一遍');
  assert.deepEqual(h.recalled, [['查一下机器', '旧轮答案', false]]);
  assert.ok(
    h.logs.some((line) => line.includes('不补播')),
    '旧 turn/end 应在新轮 idle 之前结算，并且没有把那条 idle 吃掉',
  );
  assert.equal(h.session.isBusy(), false);
  assert.equal(turnView(h.session).detachedLease, null);
});

test('放手期间的 status=running 不会把 SpontaneousTurn 打开造成双播', async (t) => {
  const h = inProcSession(t);
  const started = holdPlan(h, '查一下机器', '只该播一次');
  const pending = h.session.ask('查一下机器', undefined, { ticket });
  await started;
  h.session.detachTurn(ticket);
  const result = await pending;
  assert.equal(result.detached, true);

  const sessionId = h.session.currentSessionId;
  assert.ok(sessionId);
  const sdk = h.latestSdk();
  sdk.status(sessionId, 'running');
  assert.equal(
    h.logs.some((line) => line.includes('自发开了一轮')),
    false,
    '委派轮还在跑时的 running 不是自发汇报',
  );
  assert.equal(turnView(h.session).spontaneous.isActive, false);

  // 顺序刻意按宿主真实现场：答案、idle、turn/end
  sdk.event(sessionId, 'assistant/message', {
    turn: 1,
    message: { content: [{ type: 'text', text: '只该播一次' }] },
  });
  sdk.status(sessionId, 'idle');
  sdk.event(sessionId, 'turn/end', { turn: 1, reason: { kind: 'completed' } });

  assert.deepEqual(h.announced, ['只该播一次']);
  assert.deepEqual(h.recalled, [['查一下机器', '只该播一次', true]]);
});

test('reset 之后放手租约和用户原话归零，迟到的答案不再回注', async (t) => {
  const h = inProcSession(t);
  const started = holdPlan(h, '用户原话', '迟到的答案');
  const pending = h.session.ask('用户原话', undefined, { ticket });
  await started;
  h.session.detachTurn(ticket);
  await pending;

  const before = turnView(h.session);
  assert.equal(before.detachedLease?.userText, '用户原话');
  assert.equal(h.session.isBusy(), true);

  h.session.reset();
  const after = turnView(h.session);
  assert.equal(after.detachedLease, null);
  assert.equal(after.tailSwallow, null);
  assert.equal(after.assistantText, '');
  assert.equal(after.activeUserText, '');
  assert.equal(after.turnPhase, 'idle');
  assert.equal(after.spontaneous.isActive, false);
  assert.equal(h.session.isBusy(), false);

  h.latestSdk().releaseHeld();
  assert.equal(turnView(h.session).detachedLease, null);
  assert.equal(h.recalled.length, 0, '租约已经清掉，迟到的 turn/end 不能再回注用户原话');
  assert.equal(h.announced.length, 0);
});

test('stop 与进程换代之后放手租约和用户原话归零', async (t) => {
  const firstPromptSeen = gate();
  const secondPromptSeen = gate();
  let releaseFirst: (() => void) | null = null;
  let releaseSecond: (() => void) | null = null;
  let firstSdk: FakeSdk | null = null;

  const h = inProcSession(t, (sdk, rpc) => {
    if (rpc.method === 'shutdown') {
      // 扣住旧进程的退出，让测试在换代之后手动 close
      return sdk === firstSdk;
    }
    if (rpc.method !== 'session/prompt') return false;
    const sessionId = rpc.params.sessionId;
    if (sessionId === undefined) return true;
    const text = rpc.params.contentBlocks?.[0]?.text;
    if (text === '上一轮的原话') {
      firstSdk = sdk;
      sdk.send({ id: rpc.id, result: {} });
      sdk.status(sessionId, 'running');
      sdk.event(sessionId, 'turn/start', { turn: 1 });
      releaseFirst = () => {
        sdk.event(sessionId, 'assistant/message', {
          turn: 1,
          message: { content: [{ type: 'text', text: '旧答案' }] },
        });
        sdk.event(sessionId, 'turn/end', { turn: 1, reason: { kind: 'completed' } });
        sdk.status(sessionId, 'idle');
      };
      firstPromptSeen.open();
      return true;
    }
    if (text === '新进程的问题') {
      sdk.send({ id: rpc.id, result: {} });
      sdk.status(sessionId, 'running');
      sdk.event(sessionId, 'turn/start', { turn: 1 });
      releaseSecond = () => {
        sdk.event(sessionId, 'assistant/message', {
          turn: 1,
          message: { content: [{ type: 'text', text: '新进程答案' }] },
        });
        sdk.event(sessionId, 'turn/end', { turn: 1, reason: { kind: 'completed' } });
        sdk.status(sessionId, 'idle');
      };
      secondPromptSeen.open();
      return true;
    }
    return false;
  });

  const first = h.session.ask('上一轮的原话', undefined, { ticket });
  await firstPromptSeen.promise;
  h.session.detachTurn(ticket);
  const detached = await first;
  assert.equal(detached.detached, true);
  assert.equal(turnView(h.session).detachedLease?.userText, '上一轮的原话');

  h.session.stop();
  const cleared = turnView(h.session);
  assert.equal(cleared.detachedLease, null, 'stop 必须清掉放手租约，不能等旧进程 close');
  assert.equal(cleared.tailSwallow, null);
  assert.equal(cleared.assistantText, '');
  assert.equal(cleared.activeUserText, '', '用户原话不能留在 activeUserText 里跨过 stop');
  assert.equal(cleared.turnPhase, 'idle');
  assert.equal(cleared.spontaneous.isActive, false);
  assert.equal(h.session.isBusy(), false);

  const pending = h.session.ask('新进程的问题', undefined, { ticket: ticketAt(2, 1) });
  await secondPromptSeen.promise;
  assert.equal(h.processes.length, 2, '换代必须拉起新的进程');
  assert.equal(
    turnView(h.session).detachedLease,
    null,
    '新一轮 prompt 发出后，过期租约不能还挂着',
  );

  const old = firstSdk as FakeSdk | null;
  if (old === null) throw new Error('旧进程没有记录');
  old.exit();
  assert.equal(
    turnView(h.session).detachedLease,
    null,
    '旧进程 close 被代次挡住时，不能把上一轮用户原话留回来',
  );

  const late = releaseFirst as (() => void) | null;
  if (late !== null) late();
  const release = releaseSecond as (() => void) | null;
  if (release === null) throw new Error('新进程 prompt 没有开始');
  release();

  const result = await pending;
  assert.equal(result.text, '新进程答案');
  assert.equal(result.detached, undefined, '漏过来的放手标志不能把新进程这一轮标成 detached');
  assert.equal(h.recalled.length, 0, '旧用户原话不能在换代之后被回注');
  assert.equal(h.announced.length, 0);
  assert.equal(h.session.isBusy(), false);
});
