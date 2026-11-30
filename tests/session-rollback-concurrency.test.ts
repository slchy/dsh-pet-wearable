/**
 * R05：撤回（session/fork）与下一轮 ask 的并发边界。
 *
 * 覆盖三条行为要求（这里只描述行为，不规定实现）：
 *
 * 1. 空闲 `rollbackTurn` 的 fork 还没回来时，新 `ask` 不得和 fork 交叉。
 *    正确顺序只有两种：fork 有定论后按当时的事实继续；或者至少在 fork 成功切到
 *    子会话之后再发 prompt。不能在旧 session 上先发 prompt，等 fork 成功把
 *    `openSessionId` 换成 child 后，旧 session 的 idle 被过滤掉，最后只能等到
 *    单轮超时。
 * 2. 同一张票据在 fork 未回时重复 `rollbackTurn`，不能并发第二次 fork。
 *    `unknown` 结算之后，才允许同一张票据用**保留的切点**显式重试。
 * 3. 明确 RPC 错误 / 超时 / 断线的分类不能靠中文文案子串。如果现有公共错误
 *    没有结构码，就要求错误对象带一个机器可读的分类字段（不指定字段名和取值）。
 *
 * 全部使用真实 `DshSession` + 临时目录里的假 dsh SDK 子进程（stdio JSON-RPC），
 * 不碰真实 dsh、不碰 ~/.dsh。所有等待都有短上限；fork 的 2 s 生产超时是本文件
 * 里最长的一段固定等待。
 */
import assert from 'node:assert/strict';
import {
  chmodSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';

import { asTurnGen, asTurnNo } from '../src/causal.ts';
import { DshSession } from '../src/session.ts';

const OLD_ID = 'session-old';

/** 测试桩边界：假票据的轮号与代次在这里进品牌类型。 */
const ticket = (no: number, gen = 1) => ({ no: asTurnNo(no), gen: asTurnGen(gen) });
const TICKET = ticket(1);
const NEXT_TICKET = ticket(2);

/** fork 的生产超时是 2 s；等待未知结果结算时用它 + 余量。 */
const FORK_TIMEOUT_WAIT_MS = 2_300;

const wait = async (ms: number): Promise<void> => {
  await new Promise((resolve) => { setTimeout(resolve, ms); });
};

async function waitFor(label: string, predicate: () => boolean, timeoutMs = 3_000): Promise<boolean> {
  const started = Date.now();
  while (Date.now() - started < timeoutMs) {
    if (predicate()) return true;
    await wait(10);
  }
  return predicate();
}

type Settled<T> =
  | { readonly ok: true; readonly value: T }
  | { readonly ok: false; readonly error: unknown };

/** 给一个可能永远不结算的 promise 加上测试侧的硬上限。 */
async function settleWithin<T>(promise: Promise<T>, timeoutMs: number): Promise<Settled<T>> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  const deadline = new Promise<Settled<T>>((resolve) => {
    timer = setTimeout(() => {
      resolve({ ok: false, error: new Error(`测试等待上限 ${timeoutMs} ms`) });
    }, timeoutMs);
  });
  try {
    return await Promise.race([
      promise.then(
        (value): Settled<T> => ({ ok: true, value }),
        (error): Settled<T> => ({ ok: false, error }),
      ),
      deadline,
    ]);
  } finally {
    clearTimeout(timer);
  }
}

async function rejectionOf(promise: Promise<unknown>): Promise<unknown> {
  try {
    await promise;
  } catch (error) {
    return error;
  }
  assert.fail('期望这次 ask 失败，实际成功返回');
}

function errorText(error: unknown): string {
  return error instanceof Error ? `${error.name}: ${error.message}` : String(error);
}

interface RpcRecord {
  readonly method: string;
  readonly params: Record<string, unknown>;
  readonly phase?: string;
  readonly sessionId?: string;
  readonly error?: boolean;
}

function readRpcRecords(file: string): RpcRecord[] {
  let raw: string;
  try {
    raw = readFileSync(file, 'utf8');
  } catch {
    return [];
  }
  const records: RpcRecord[] = [];
  for (const line of raw.split('\n')) {
    if (line.trim() === '') continue;
    try {
      const parsed = JSON.parse(line) as {
        method?: unknown;
        params?: unknown;
        phase?: unknown;
        sessionId?: unknown;
        error?: unknown;
      };
      if (
        typeof parsed.method === 'string'
        && parsed.params !== null
        && typeof parsed.params === 'object'
        && !Array.isArray(parsed.params)
      ) {
        records.push({
          method: parsed.method,
          params: parsed.params as Record<string, unknown>,
          ...(typeof parsed.phase === 'string' ? { phase: parsed.phase } : {}),
          ...(typeof parsed.sessionId === 'string' ? { sessionId: parsed.sessionId } : {}),
          ...(parsed.error === true ? { error: true } : {}),
        });
      }
    } catch {
      // 假 SDK 正在写最后一行时可能读到半行；下一次轮询再读
    }
  }
  return records;
}

interface FakeSdk {
  readonly dir: string;
  readonly program: string;
  setForkMode(mode: 'success' | 'hang' | 'error'): void;
  setForkDelay(ms: number): void;
  setForkError(message: string): void;
  setPromptMode(mode: 'idle' | 'hang' | 'rpcError' | 'crash'): void;
  setPromptDelay(ms: number): void;
  setPromptError(message: string): void;
  records(): RpcRecord[];
  /** 只含真正的撤回 fork 请求，不含启动探针和响应记录。 */
  forkCalls(): RpcRecord[];
  promptCalls(): RpcRecord[];
}

function fakeSdkProgram(dir: string): string {
  const source = `
import { appendFileSync, readFileSync } from 'node:fs';
import { join } from 'node:path';

const DIR = ${JSON.stringify(dir)};
const LOG = join(DIR, 'rpc.jsonl');
const FORK_MODE = join(DIR, 'fork-mode.txt');
const FORK_DELAY = join(DIR, 'fork-delay.txt');
const FORK_ERROR = join(DIR, 'fork-error.txt');
const PROMPT_MODE = join(DIR, 'prompt-mode.txt');
const PROMPT_DELAY = join(DIR, 'prompt-delay.txt');
const PROMPT_ERROR = join(DIR, 'prompt-error.txt');

const log = (entry) => { appendFileSync(LOG, JSON.stringify(entry) + '\\n'); };
const readText = (file, fallback) => {
  try {
    const value = readFileSync(file, 'utf8').trim();
    return value === '' ? fallback : value;
  } catch {
    return fallback;
  }
};
const readNumber = (file, fallback) => {
  const value = Number(readText(file, ''));
  return Number.isFinite(value) && value >= 0 ? value : fallback;
};
const send = (value) => { process.stdout.write(JSON.stringify(value) + '\\n'); };
const event = (sessionId, type, seq, data) => {
  send({ jsonrpc: '2.0', method: 'session.event', params: { sessionId, event: { type, seq, data } } });
};
const status = (sessionId, value) => {
  send({ jsonrpc: '2.0', method: 'session.status', params: { sessionId, status: value } });
};

let buf = '';
let prompts = 0;
let children = 0;

const emitPrompt = (sessionId, turn) => {
  const base = turn * 100;
  status(sessionId, 'running');
  event(sessionId, 'agent/inbox/spliced', base + 1, {
    inserted: [{ id: 'inbox-' + turn }],
  });
  event(sessionId, 'turn/start', base + 2, { turn });
  event(sessionId, 'assistant/message', base + 3, {
    turn,
    message: { content: [{ type: 'text', text: '第' + turn + '轮答复' }] },
  });
  event(sessionId, 'turn/end', base + 4, { turn, reason: { kind: 'completed' } });
  status(sessionId, 'idle');
};

const handle = (msg) => {
  const { id, method, params } = msg;
  if (method === 'initialize') {
    send({ jsonrpc: '2.0', id, result: {} });
    return;
  }
  if (method === 'session/cancel') {
    send({ jsonrpc: '2.0', id, result: { accepted: false } });
    return;
  }
  if (method === 'session/fork') {
    log({ method, params, phase: 'request' });
    if (params.sessionId === '__probe__') {
      send({ jsonrpc: '2.0', id, error: { code: -32001, message: 'session not found' } });
      return;
    }
    const how = readText(FORK_MODE, 'success');
    if (how === 'hang') return;
    const reply = () => {
      if (how === 'error') {
        log({ method, params, phase: 'result', error: true });
        send({
          jsonrpc: '2.0',
          id,
          error: { code: -32000, message: readText(FORK_ERROR, 'fork failed explicitly') },
        });
        return;
      }
      children += 1;
      const child = 'session-child-' + children;
      log({ method, params, phase: 'result', sessionId: child });
      send({ jsonrpc: '2.0', id, result: { sessionId: child } });
    };
    const delay = readNumber(FORK_DELAY, 0);
    if (delay > 0) setTimeout(reply, delay);
    else reply();
    return;
  }
  if (method === 'session/resume') {
    log({ method, params, phase: 'request' });
    send({ jsonrpc: '2.0', id, result: {} });
    return;
  }
  if (method === 'session/prompt') {
    log({ method, params, phase: 'request' });
    const how = readText(PROMPT_MODE, 'idle');
    if (how === 'rpcError') {
      send({
        jsonrpc: '2.0',
        id,
        error: { code: -32000, message: readText(PROMPT_ERROR, 'prompt failed explicitly') },
      });
      return;
    }
    if (how === 'crash') {
      process.exit(7);
    }
    send({ jsonrpc: '2.0', id, result: {} });
    prompts += 1;
    if (how === 'hang') return;
    const turn = prompts;
    const sessionId = params.sessionId;
    const emit = () => { emitPrompt(sessionId, turn); };
    const delay = readNumber(PROMPT_DELAY, 0);
    if (delay > 0) setTimeout(emit, delay);
    else emit();
    return;
  }
  if (method === 'shutdown') {
    process.exit(0);
  }
  send({ jsonrpc: '2.0', id, result: {} });
};

process.stdin.setEncoding('utf8');
process.stdin.on('data', (chunk) => {
  buf += chunk;
  let nl;
  while ((nl = buf.indexOf('\\n')) >= 0) {
    const line = buf.slice(0, nl).trim();
    buf = buf.slice(nl + 1);
    if (line === '') continue;
    try {
      handle(JSON.parse(line));
    } catch {
      // 坏行不退出，下一次写协议帧还能用
    }
  }
});
`;
  const script = join(dir, 'fake-sdk.mjs');
  writeFileSync(script, source);
  if (process.platform === 'win32') {
    const shim = join(dir, 'fake-sdk.cmd');
    writeFileSync(shim, `@echo off\r\n"${process.execPath}" "${script}" %*\r\n`);
    return shim;
  }
  const shim = join(dir, 'fake-sdk.sh');
  writeFileSync(shim, `#!/bin/sh\nexec "${process.execPath}" "${script}" "$@"\n`);
  chmodSync(shim, 0o755);
  return shim;
}

function makeFakeSdk(dir: string): FakeSdk {
  const program = fakeSdkProgram(dir);
  const logFile = join(dir, 'rpc.jsonl');
  const setText = (file: string, value: string): void => { writeFileSync(file, value); };
  return {
    dir,
    program,
    setForkMode: (mode) => { setText(join(dir, 'fork-mode.txt'), mode); },
    setForkDelay: (ms) => { setText(join(dir, 'fork-delay.txt'), String(ms)); },
    setForkError: (message) => { setText(join(dir, 'fork-error.txt'), message); },
    setPromptMode: (mode) => { setText(join(dir, 'prompt-mode.txt'), mode); },
    setPromptDelay: (ms) => { setText(join(dir, 'prompt-delay.txt'), String(ms)); },
    setPromptError: (message) => { setText(join(dir, 'prompt-error.txt'), message); },
    records: () => readRpcRecords(logFile),
    forkCalls: () => readRpcRecords(logFile).filter((record) => (
      record.method === 'session/fork'
      && record.phase !== 'result'
      && record.params['sessionId'] !== '__probe__'
    )),
    promptCalls: () => readRpcRecords(logFile).filter((record) => (
      record.method === 'session/prompt' && record.phase !== 'result'
    )),
  };
}

/**
 * 临时 HOME 只用来隔离 dsh 的 sessions 根；构造完 DshSession 立刻还原，
 * 不让测试影响同一进程里的其它代码。
 */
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

interface Harness {
  readonly root: string;
  readonly stateDir: string;
  readonly pointer: string;
  readonly session: DshSession;
  readonly logs: string[];
  readonly fake: FakeSdk;
  dispose(): void;
}

function makeHarness(opts: { readonly timeoutMs: number }): Harness {
  const root = mkdtempSync(join(tmpdir(), 'session-rollback-concurrency-'));
  const stateDir = join(root, 'state');
  mkdirSync(stateDir, { recursive: true });
  const pointer = join(stateDir, 'session.json');
  writeFileSync(pointer, JSON.stringify({ id: OLD_ID, at: '2026-01-01T00:00:00.000Z' }));

  const home = join(root, 'home');
  const oldSessionDir = join(home, '.dsh', 'sessions', '--ws--', OLD_ID);
  mkdirSync(oldSessionDir, { recursive: true });
  writeFileSync(join(oldSessionDir, 'marker'), 'keep');

  const fake = makeFakeSdk(root);
  const logs: string[] = [];
  const session = withTempHome(home, () => new DshSession({
    program: fake.program,
    workDir: join(root, 'work'),
    sessionFile: pointer,
    mode: 'sdk',
    provider: 'p',
    model: 'm',
    timeoutMs: opts.timeoutMs,
    log: (line) => { logs.push(line); },
  }));

  return {
    root,
    stateDir,
    pointer,
    session,
    logs,
    fake,
    dispose: () => {
      try { session.stop(); } catch { /* 已经退了 */ }
      // 侧通道是个真监听端口：不关掉事件循环不会退
      const relay = (session as unknown as {
        liveRelay: { close(): void } | null;
      }).liveRelay;
      relay?.close();
      try {
        rmSync(root, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 });
      } catch {
        // 子进程 cwd 可能还没完全放开；临时目录留给系统清理
      }
    },
  };
}

/**
 * 公共错误上的机器可读分类。
 *
 * 不规定实现：错误对象（或它的 cause）上带 `code/kind/type/category` 这类
 * 判别字段，或者用一个**不是通用 Error/DshError 的类**承载错误，都算结构分类。
 * 唯一不接受的是让调用方去 `message` 里找「超时」「JSON-RPC」这类中文子串。
 */
function structuralMarker(error: unknown): string | null {
  const genericClasses = new Set(['Error', 'DshError', 'Object']);
  const seen = new Set<unknown>();
  const visit = (value: unknown, path: string): string | null => {
    if (value === null || typeof value !== 'object' || seen.has(value)) return null;
    seen.add(value);
    const record = value as Record<string, unknown>;
    for (const key of ['code', 'kind', 'type', 'category'] as const) {
      const raw = record[key];
      if (typeof raw === 'string' && raw.trim() !== '') return `${path}${key}=${raw}`;
      if (typeof raw === 'number' && Number.isFinite(raw)) return `${path}${key}=${raw}`;
    }
    const name = record['name'];
    if (typeof name === 'string' && name.trim() !== '' && !genericClasses.has(name)) {
      return `${path}name=${name}`;
    }
    const ctor = record['constructor'];
    if (typeof ctor === 'function') {
      const ctorName = (ctor as { readonly name?: unknown }).name;
      if (typeof ctorName === 'string' && ctorName !== '' && !genericClasses.has(ctorName)) {
        return `${path}class=${ctorName}`;
      }
    }
    if ('cause' in record) {
      const nested = visit(record['cause'], `${path}cause.`);
      if (nested !== null) return nested;
    }
    return null;
  };
  return visit(error, '');
}

// ---------------------------------------------------------------------------
// 1. 空闲 rollbackTurn 的延迟 fork 与新 ask
// ---------------------------------------------------------------------------

test('空闲 rollbackTurn 的 fork 未回时，新 ask 不得在旧会话上抢跑后被过滤到超时', {
  timeout: 8_000,
}, async () => {
  const h = makeHarness({ timeoutMs: 700 });
  try {
    const first = await h.session.ask('第一问', undefined, { ticket: TICKET });
    assert.equal(first.text, '第1轮答复');

    // fork 晚 80 ms 回来；旧会话的 prompt 事件晚 250 ms 才到。
    // 如果 ask 抢在 fork 前面在 OLD_ID 上开 prompt，fork 成功后 openSessionId 变成 child，
    // 250 ms 后到的旧会话 idle 会被过滤，ask 只能等到 700 ms 单轮超时。
    h.fake.setForkDelay(80);
    h.fake.setPromptDelay(250);
    h.session.rollbackTurn(TICKET);
    assert.equal(
      await waitFor('rollback fork 已发出', () => h.fake.forkCalls().length === 1),
      true,
      'rollbackTurn 没有发出 fork',
    );

    const settled = await settleWithin(
      h.session.ask('第二问', undefined, { ticket: NEXT_TICKET }),
      3_000,
    );
    const records = h.fake.records();
    const prompts = h.fake.promptCalls();
    const forkResultIndex = records.findIndex((record) => (
      record.method === 'session/fork'
      && record.phase === 'result'
      && typeof record.sessionId === 'string'
      && record.sessionId !== '__probe__'
    ));
    const forkChild = records.find((record) => (
      record.method === 'session/fork'
      && record.phase === 'result'
      && typeof record.sessionId === 'string'
    ))?.sessionId;
    const promptIndexes = records
      .map((record, index) => (record.method === 'session/prompt' ? index : -1))
      .filter((index) => index >= 0);
    const secondPromptIndex = promptIndexes.length > 1
      ? (promptIndexes.at(-1) ?? -1)
      : -1;
    const secondPrompt = prompts[1];

    const problems: string[] = [];
    if (!settled.ok) {
      problems.push(`新 ask 没有在 fork 定论后完成：${errorText(settled.error)}`);
    }
    if (prompts.length !== 2) {
      problems.push(`新 ask 应且只应发一次 prompt，实际共 ${prompts.length} 次`);
    }
    if (secondPrompt === undefined) {
      problems.push('找不到新 ask 发出的 prompt');
    } else if (secondPrompt.params['sessionId'] !== forkChild) {
      problems.push(
        `新 ask 的 prompt 发给了 ${String(secondPrompt.params['sessionId'])}，不是 fork 出来的 ${String(forkChild)}；`
        + '发到旧会话就会被 openSessionId 过滤',
      );
    }
    if (forkResultIndex < 0) {
      problems.push('假 SDK 没有记录 fork 回执');
    } else if (secondPromptIndex <= forkResultIndex) {
      problems.push(
        `prompt 请求（记录 #${secondPromptIndex}）早于 fork 回执（记录 #${forkResultIndex}）—— 两件事交叉了`,
      );
    }
    if (settled.ok && settled.value.sessionId !== forkChild) {
      problems.push(
        `ask 结果里的 sessionId 是 ${String(settled.value.sessionId)}，不是实际 fork 出来的 ${String(forkChild)}`,
      );
    }
    assert.deepEqual(problems, [], problems.join('；'));
  } finally {
    h.dispose();
  }
});

// ---------------------------------------------------------------------------
// 2. 同一票据的重复 rollbackTurn 与未知结果后的显式重试
// ---------------------------------------------------------------------------

test('同一票据在 fork 未回时重复 rollbackTurn 不得并发 fork；unknown 结算后才用保留切点重试', {
  timeout: 12_000,
}, async () => {
  const h = makeHarness({ timeoutMs: 1_000 });
  try {
    await h.session.ask('第一问', undefined, { ticket: TICKET });
    h.fake.setForkMode('hang');
    h.session.rollbackTurn(TICKET);
    assert.equal(
      await waitFor('首个 fork 已发出', () => h.fake.forkCalls().length === 1, 2_000),
      true,
      '首个 fork 没有发出',
    );
    const cut = h.fake.forkCalls()[0]?.params['atSeq'];
    assert.equal(typeof cut, 'number', '首个 fork 应带上可复用的切点');

    // fork 还没回，同一张票据再显式要求一次。这里不是“重试”的时机。
    h.session.rollbackTurn(TICKET);
    await wait(150);
    const duringPending = h.fake.forkCalls().length;

    // 让第一个 fork 走完生产超时（2 s），结算成 unknown；不能自动重放。
    await wait(FORK_TIMEOUT_WAIT_MS);
    const beforeRetry = h.fake.forkCalls().length;
    const outcome = h.session.takeRollbackOutcome();

    // 上一笔已经结算为 unknown，现在才允许同一票据用保留切点显式重试。
    h.fake.setForkMode('success');
    h.fake.setForkDelay(0);
    h.session.rollbackTurn(TICKET);
    const retried = await waitFor(
      'unknown 结算后的显式重试发出 fork',
      () => h.fake.forkCalls().length > beforeRetry,
      2_000,
    );
    const forks = h.fake.forkCalls();
    const retry = forks[beforeRetry];

    const problems: string[] = [];
    if (duringPending !== 1) {
      problems.push(`fork 未回时同一票据的重复 rollbackTurn 并发发出了 ${duringPending} 次 fork（应 1 次）`);
    }
    if (beforeRetry !== 1) {
      problems.push(`unknown 结算前共发出了 ${beforeRetry} 次 fork（应 1 次）`);
    }
    if (outcome !== 'unknown') {
      problems.push(`超时后的公开结果应是 unknown，实际 ${String(outcome)}`);
    }
    if (!retried) {
      problems.push('unknown 结算后的显式重试没有发出 fork');
    }
    if (retry === undefined) {
      problems.push('找不到显式重试发出的 fork 记录');
    } else {
      if (retry.params['atSeq'] !== cut) {
        problems.push(`显式重试用了切点 ${String(retry.params['atSeq'])}，不是保留切点 ${String(cut)}`);
      }
      if (retry.params['sessionId'] !== OLD_ID) {
        problems.push(`显式重试应仍在旧会话上做，实际 ${String(retry.params['sessionId'])}`);
      }
    }
    assert.deepEqual(problems, [], problems.join('；'));

    assert.equal(
      await waitFor(
        '重试成功后指针切到子会话',
        () => h.session.currentSessionId?.startsWith('session-child-') === true,
        2_000,
      ),
      true,
      '显式重试成功后没有切换会话指针',
    );
  } finally {
    h.dispose();
  }
});

// ---------------------------------------------------------------------------
// 3. 公共错误的结构化分类
// ---------------------------------------------------------------------------

test('公开错误用结构码区分 RPC 错误 / 超时 / 断线，不依赖中文文案子串', {
  timeout: 8_000,
}, async () => {
  const h = makeHarness({ timeoutMs: 350 });
  try {
    h.fake.setPromptMode('rpcError');
    h.fake.setPromptError('upstream exploded in English');
    const rpcEnglish = await rejectionOf(
      h.session.ask('第一问', undefined, { ticket: TICKET }),
    );

    // 同一个明确的 JSON-RPC 错误，文案换成中文且故意带上分类器可能误认的词。
    h.fake.setPromptError('sdk 未就绪：等待超时');
    const rpcChinese = await rejectionOf(
      h.session.ask('第二问', undefined, { ticket: NEXT_TICKET }),
    );

    // 超时：prompt 被接受，但永远不回来 idle。
    h.fake.setPromptMode('hang');
    const timeoutError = await rejectionOf(
      h.session.ask('第三问', undefined, { ticket: ticket(3) }),
    );

    // 断线：prompt 还没回，子进程直接退出。
    h.fake.setPromptMode('crash');
    const disconnectError = await rejectionOf(
      h.session.ask('第四问', undefined, { ticket: ticket(4) }),
    );

    assert.match(errorText(rpcEnglish), /upstream exploded/);
    assert.match(errorText(rpcChinese), /sdk 未就绪/);

    const rpcMarker = structuralMarker(rpcEnglish);
    const rpcMarkerAgain = structuralMarker(rpcChinese);
    const timeoutMarker = structuralMarker(timeoutError);
    const disconnectMarker = structuralMarker(disconnectError);

    assert.notEqual(
      rpcMarker,
      null,
      '明确的 JSON-RPC 错误没有机器可读分类字段；调用方只能靠中文文案子串判断',
    );
    assert.equal(
      rpcMarkerAgain,
      rpcMarker,
      '同一个 RPC 错误换了文案就换了分类 —— 说明分类仍然依赖 message 文本',
    );
    assert.notEqual(
      timeoutMarker,
      null,
      '单轮超时错误没有机器可读分类字段；调用方只能靠中文文案子串判断',
    );
    assert.notEqual(
      disconnectMarker,
      null,
      '断线错误没有机器可读分类字段；调用方只能靠中文文案子串判断',
    );
    assert.notEqual(
      timeoutMarker,
      rpcMarker,
      '超时被分类成了明确 RPC 错误；这两种结果不能混为一谈',
    );
    assert.notEqual(
      disconnectMarker,
      rpcMarker,
      '断线被分类成了明确 RPC 错误；这两种结果不能混为一谈',
    );
  } finally {
    h.dispose();
  }
});

test('撤回不按文案分类：明确 RPC 错误即使文案像超时/未就绪也应是 failed', {
  timeout: 6_000,
}, async () => {
  const h = makeHarness({ timeoutMs: 1_000 });
  try {
    await h.session.ask('第一问', undefined, { ticket: TICKET });
    h.fake.setForkMode('error');
    h.fake.setForkError('sdk 未就绪：等待超时');
    h.session.rollbackTurn(TICKET);
    assert.equal(
      await waitFor('撤回 fork 已发出', () => h.fake.forkCalls().length === 1, 2_000),
      true,
      '撤回 fork 没有发出',
    );
    await wait(150);

    assert.equal(
      h.session.takeRollbackOutcome(),
      'failed',
      '宿主明确回了 JSON-RPC 错误，应算 failed；不能因为文案里有“超时/未就绪”就降级成 unknown',
    );
    assert.equal(h.session.currentSessionId, OLD_ID, '明确失败不能换指针');
    assert.equal(h.fake.forkCalls().length, 1, '明确失败不能自动重试');
  } finally {
    h.dispose();
  }
});

// ---------------------------------------------------------------------------
// 对照：普通下一轮不自动重放 fork
// ---------------------------------------------------------------------------

test('对照：unknown 撤回后的普通下一轮只续旧会话，不自动重放 fork', {
  timeout: 10_000,
}, async () => {
  const h = makeHarness({ timeoutMs: 1_000 });
  try {
    await h.session.ask('第一问', undefined, { ticket: TICKET });
    h.fake.setForkMode('hang');
    h.session.rollbackTurn(TICKET);
    assert.equal(
      await waitFor('撤回 fork 已发出', () => h.fake.forkCalls().length === 1, 2_000),
      true,
      '撤回 fork 没有发出',
    );
    await wait(FORK_TIMEOUT_WAIT_MS);
    assert.equal(h.session.takeRollbackOutcome(), 'unknown', '超时后应留下 unknown');

    h.fake.setForkMode('success');
    const second = await h.session.ask('第二问', undefined, { ticket: NEXT_TICKET });
    assert.equal(second.text, '第2轮答复');
    assert.equal(
      h.fake.promptCalls().at(-1)?.params['sessionId'],
      OLD_ID,
      '普通下一轮必须续旧会话',
    );
    assert.equal(h.fake.forkCalls().length, 1, '普通 ask 不能自动重放 fork');
  } finally {
    h.dispose();
  }
});