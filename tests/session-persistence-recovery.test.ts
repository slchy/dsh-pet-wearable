/**
 * 会话指针 + fork 撤回的失败恢复。
 *
 * 两条硬约束（这里只描述行为，不规定实现）：
 *
 * 1. `session.json` 是**会话历史还在不在**的唯一指针。写临时文件、替换目标文件任何一步
 *    失败，旧指针都必须原样可读；成功时必须是原子切换（旧文件对象不能被就地改掉）。
 * 2. `session/fork` 超时不是「明确失败」：dsh 可能已经 fork 成功，也可能没有。这时不能
 *    静默把待撤回的切点丢掉，也不能在普通下一轮里自动重放一次 fork；必须留下可检查的
 *    `unknown`/`pending` 信号和可恢复的切点，等调用方**显式**再试。只有 fork 成功才清账本、登记
 *    `superseded`；明确失败（收到错误）则按 best effort 继续旧会话，并保留补偿说明信号。
 *
 * 全部用临时目录 + 假 SDK（stdio JSON-RPC）跑，不碰真实 dsh、不碰 ~/.dsh。
 */
import assert from 'node:assert/strict';
import {
  chmodSync,
  existsSync,
  linkSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  readdirSync,
  rmSync,
  statSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { basename, join } from 'node:path';
import { test } from 'node:test';

import { asTurnGen, asTurnNo } from '../src/causal.ts';
import { CascadeAgent } from '../src/pipelines/cascade-agent.ts';
import type { AgentProvider } from '../src/providers.ts';
import { DshSession } from '../src/session.ts';

const OLD_ID = 'session-old';

/** 测试桩边界：假票据的轮号与代次在这里进品牌类型。 */
const ticket = (no: number, gen = 1) => ({ no: asTurnNo(no), gen: asTurnGen(gen) });
const TICKET = ticket(1);

const wait = async (ms: number): Promise<void> => {
  await new Promise((resolve) => { setTimeout(resolve, ms); });
};

async function waitFor(label: string, predicate: () => boolean, timeoutMs = 3_000): Promise<void> {
  const started = Date.now();
  while (Date.now() - started < timeoutMs) {
    if (predicate()) return;
    await wait(10);
  }
  assert.fail(`等待超时：${label}`);
}

interface RpcRecord {
  readonly method: string;
  readonly params: Record<string, unknown>;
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
      const parsed = JSON.parse(line) as { method?: unknown; params?: unknown };
      if (
        typeof parsed.method === 'string'
        && parsed.params !== null
        && typeof parsed.params === 'object'
      ) {
        records.push({ method: parsed.method, params: parsed.params as Record<string, unknown> });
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
  setResumeMode(mode: 'ok' | 'fail'): void;
  records(): RpcRecord[];
  /** 真正的撤回 fork，不含启动探针 */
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
const RESUME_MODE = join(DIR, 'resume-mode.txt');

const log = (entry) => { appendFileSync(LOG, JSON.stringify(entry) + '\\n'); };
const mode = (file, fallback) => {
  try {
    const value = readFileSync(file, 'utf8').trim();
    return value === '' ? fallback : value;
  } catch {
    return fallback;
  }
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
    log({ method, params });
    if (params.sessionId === '__probe__') {
      send({ jsonrpc: '2.0', id, error: { message: 'session not found' } });
      return;
    }
    const how = mode(FORK_MODE, 'success');
    if (how === 'hang') return;
    if (how === 'error') {
      send({ jsonrpc: '2.0', id, error: { message: 'fork failed explicitly' } });
      return;
    }
    children += 1;
    send({ jsonrpc: '2.0', id, result: { sessionId: 'session-child-' + children } });
    return;
  }
  if (method === 'session/resume') {
    log({ method, params });
    if (mode(RESUME_MODE, 'ok') === 'fail') {
      send({ jsonrpc: '2.0', id, error: { message: 'resume failed explicitly' } });
      return;
    }
    send({ jsonrpc: '2.0', id, result: {} });
    return;
  }
  if (method === 'session/prompt') {
    log({ method, params });
    send({ jsonrpc: '2.0', id, result: {} });
    prompts += 1;
    const sessionId = params.sessionId;
    const base = prompts * 100;
    status(sessionId, 'running');
    event(sessionId, 'agent/inbox/spliced', base + 1, {
      inserted: [{ id: 'inbox-' + prompts }],
    });
    event(sessionId, 'turn/start', base + 2, { turn: prompts });
    event(sessionId, 'assistant/message', base + 3, {
      turn: prompts,
      message: { content: [{ type: 'text', text: '第' + prompts + '轮答复' }] },
    });
    event(sessionId, 'turn/end', base + 4, { turn: prompts, reason: { kind: 'completed' } });
    status(sessionId, 'idle');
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
  const forkModeFile = join(dir, 'fork-mode.txt');
  const resumeModeFile = join(dir, 'resume-mode.txt');
  const set = (file: string, value: string): void => { writeFileSync(file, value); };
  return {
    dir,
    setForkMode: (mode) => { set(forkModeFile, mode); },
    setResumeMode: (mode) => { set(resumeModeFile, mode); },
    records: () => readRpcRecords(logFile),
    forkCalls: () => readRpcRecords(logFile).filter((record) => (
      record.method === 'session/fork' && record.params['sessionId'] !== '__probe__'
    )),
    promptCalls: () => readRpcRecords(logFile).filter((record) => record.method === 'session/prompt'),
    program,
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
  readonly witness: string;
  readonly supersededFile: string;
  readonly oldSessionDir: string;
  readonly session: DshSession;
  readonly logs: string[];
  readonly fake: FakeSdk;
  dispose(): void;
}

function makeHarness(): Harness {
  const root = mkdtempSync(join(tmpdir(), 'session-recovery-'));
  const stateDir = join(root, 'state');
  mkdirSync(stateDir, { recursive: true });
  const pointer = join(stateDir, 'session.json');
  const witness = join(stateDir, 'witness.json');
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
    timeoutMs: 5_000,
    log: (line) => { logs.push(line); },
  }));

  return {
    root,
    stateDir,
    pointer,
    witness,
    supersededFile: join(stateDir, 'superseded.jsonl'),
    oldSessionDir,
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

function unexpectedFiles(dir: string, allowed: readonly string[]): string[] {
  return readdirSync(dir).filter((name) => !allowed.includes(name)).sort();
}

function readSuperseded(file: string): Array<{ id: string; at: number; dir: string }> {
  let raw: string;
  try {
    raw = readFileSync(file, 'utf8');
  } catch {
    return [];
  }
  const entries: Array<{ id: string; at: number; dir: string }> = [];
  for (const line of raw.split('\n')) {
    if (line.trim() === '') continue;
    const parsed = JSON.parse(line) as { id?: unknown; at?: unknown; dir?: unknown };
    if (typeof parsed.id === 'string' && typeof parsed.at === 'number' && typeof parsed.dir === 'string') {
      entries.push({ id: parsed.id, at: parsed.at, dir: parsed.dir });
    }
  }
  return entries;
}

/**
 * 让写入指针的任何路径失败：
 * - Windows 上把目标文件设成只读（直接写与 rename 覆盖都会失败）；
 * - POSIX 上把目录设成只读（临时文件建不出来；已有的目标文件本身仍可被就地写，
 *   所以这一条还能抓到「直接 truncate 原文件」的实现）。
 *
 * root 会绕过目录权限，那种环境无法注入失败，测试里显式 skip。
 */
function blockPointerWrites(stateDir: string, pointer: string): () => void {
  if (process.platform === 'win32') {
    chmodSync(pointer, 0o444);
    return () => { chmodSync(pointer, 0o666); };
  }
  const before = statSync(stateDir).mode & 0o777;
  chmodSync(stateDir, 0o555);
  return () => { chmodSync(stateDir, before); };
}

/** 把 CSV 风格的快车道回答包成 FastLlmClient 认识的 SSE。 */
function sse(tokens: readonly string[]): Response {
  const body = tokens
    .map((token) => `data: ${JSON.stringify({ choices: [{ delta: { content: token } }] })}\n\n`)
    .join('') + 'data: [DONE]\n\n';
  return new Response(body, { status: 200, headers: { 'content-type': 'text/event-stream' } });
}

// ---------------------------------------------------------------------------
// saveSession：原子切换与失败时的旧指针
// ---------------------------------------------------------------------------

test('saveSession 成功：原子切换，旧文件对象仍是旧内容', async () => {
  const h = makeHarness();
  try {
    linkSync(h.pointer, h.witness);
    // 让 resume 失败，逼 ask 走「开新会话并保存指针」这条路
    h.fake.setResumeMode('fail');

    const result = await h.session.ask('新开一个会话', undefined, { ticket: TICKET });
    assert.equal(result.text, '第1轮答复');
    assert.ok(result.sessionId !== null && result.sessionId !== OLD_ID);

    const pointer = JSON.parse(readFileSync(h.pointer, 'utf8')) as { id?: unknown };
    const witness = JSON.parse(readFileSync(h.witness, 'utf8')) as { id?: unknown };
    assert.equal(pointer.id, result.sessionId, '新指针应指向本轮实际使用的会话');
    assert.equal(
      witness.id,
      OLD_ID,
      '成功必须是原子替换；现在旧硬链接也被改成了新 id —— 说明是就地 truncate/write',
    );
    assert.deepEqual(
      unexpectedFiles(h.stateDir, [basename(h.pointer), basename(h.witness)]),
      [],
      '成功保存后不该留下临时文件',
    );
  } finally {
    h.dispose();
  }
});

test('saveSession 临时写/替换失败：旧指针原样可读，不截断也不留半截文件', async (t) => {
  if (process.platform !== 'win32' && process.getuid?.() === 0) {
    t.skip('root 会绕过目录权限，无法注入临时写失败');
    return;
  }
  const h = makeHarness();
  let restored = false;
  let restore = (): void => {};
  try {
    linkSync(h.pointer, h.witness);
    const before = readFileSync(h.pointer, 'utf8');
    h.fake.setResumeMode('fail');
    const unblock = blockPointerWrites(h.stateDir, h.pointer);
    restore = () => {
      if (restored) return;
      restored = true;
      unblock();
    };

    // 指针写失败是「下次开新会话」，不该让这一轮失败
    const result = await h.session.ask('写指针会失败的一轮', undefined, { ticket: TICKET });
    assert.equal(result.text, '第1轮答复');

    assert.equal(
      readFileSync(h.pointer, 'utf8'),
      before,
      '写临时文件或替换失败时，旧指针必须逐字节保留；不能截断成空文件',
    );
    assert.equal(readFileSync(h.witness, 'utf8'), before, '旧文件对象也不能被改掉');
    assert.equal(h.session.currentSessionId, OLD_ID, '失败的保存不能让内存把旧指针当成新会话');
    assert.deepEqual(
      unexpectedFiles(h.stateDir, [basename(h.pointer), basename(h.witness)]),
      [],
      '失败后不能留下半截临时文件',
    );

    // 解除故障后同一路径应能恢复：证明上面确实是「保存被挡住」，而不是没走保存
    restore();
    const recovered = await h.session.ask('故障解除后的下一轮', undefined, {
      ticket: ticket(2),
    });
    assert.equal(recovered.text, '第2轮答复');
    assert.notEqual(
      h.session.currentSessionId,
      OLD_ID,
      '解除故障后的保存应成功，否则失败注入测的是「根本没保存」',
    );
  } finally {
    restore();
    h.dispose();
  }
});

// ---------------------------------------------------------------------------
// session/fork：超时、明确失败、成功
// ---------------------------------------------------------------------------

test('session/fork 超时：留下非终态（unknown/pending），不登记 superseded、不换指针', async () => {
  const h = makeHarness();
  try {
    await h.session.ask('第一问', undefined, { ticket: TICKET });
    h.fake.setForkMode('hang');
    h.session.rollbackTurn(TICKET);
    await waitFor('fork 请求已发出', () => h.fake.forkCalls().length === 1);
    await wait(2_400); // FORK_TIMEOUT_MS = 2000

    const outcome = h.session.takeRollbackOutcome() as string;
    assert.ok(
      outcome === 'unknown' || outcome === 'pending',
      `超时留下的是非终态（unknown/pending），不能报成明确失败；实际：${outcome}`,
    );
    assert.equal(h.session.currentSessionId, OLD_ID, '超时不能自动换指针');
    assert.deepEqual(readSuperseded(h.supersededFile), [], '没成功就不能登记 superseded');
    assert.equal(h.fake.forkCalls().length, 1, '超时后不能自己再发一次 fork');
  } finally {
    h.dispose();
  }
});

test('session/fork 超时：普通下一轮继续旧会话，只有显式再试才用保留的切点恢复', async () => {
  const h = makeHarness();
  try {
    await h.session.ask('第一问', undefined, { ticket: TICKET });
    h.fake.setForkMode('hang');
    h.session.rollbackTurn(TICKET);
    await waitFor('fork 请求已发出', () => h.fake.forkCalls().length === 1);
    const firstFork = h.fake.forkCalls()[0];
    const cut = firstFork?.params['atSeq'];
    assert.equal(typeof cut, 'number');
    await wait(2_400);

    // 把「可检查」的通知取走；取走它不能顺手把可恢复的切点也清掉
    h.session.takeRollbackOutcome();

    // 普通 ask 不自动重放 fork，按 best effort 继续旧会话
    const second = await h.session.ask('第二问', undefined, { ticket: ticket(2) });
    assert.equal(second.text, '第2轮答复');
    assert.equal(
      h.fake.promptCalls().at(-1)?.params['sessionId'],
      OLD_ID,
      '超时后普通下一轮应继续旧会话',
    );
    assert.equal(h.fake.forkCalls().length, 1, '普通 ask 不能自动重复 fork');

    // 显式恢复：同一张票据、同一个保留切点，重试一次
    h.fake.setForkMode('success');
    h.session.rollbackTurn(TICKET);
    await waitFor('显式恢复发出了 fork', () => h.fake.forkCalls().length === 2);
    const retry = h.fake.forkCalls()[1];
    assert.equal(
      retry?.params['atSeq'],
      cut,
      '恢复必须用超时那次保留的切点，不能用第二轮的新切点把真实的第二轮切掉',
    );
    assert.equal(retry?.params['sessionId'], OLD_ID, '恢复仍在旧会话上做');

    await waitFor(
      '指针切到子会话',
      () => h.session.currentSessionId?.startsWith('session-child-') === true,
    );
    const entries = readSuperseded(h.supersededFile);
    assert.deepEqual(entries.map((entry) => entry.id), [OLD_ID], '成功后登记透明化的旧会话');
    assert.equal(entries[0]?.dir, h.oldSessionDir);
    assert.equal(existsSync(join(h.oldSessionDir, 'marker')), true, '旧会话目录仍保留 7 天');

    // 成功才清账本：同一张票据再调一次不该再 fork
    h.session.rollbackTurn(TICKET);
    await wait(200);
    assert.equal(h.fake.forkCalls().length, 2, 'fork 成功后账本必须清掉，不能重复 fork');
    assert.equal(h.session.takeRollbackOutcome(), 'ok');
  } finally {
    h.dispose();
  }
});

test('session/fork 成功：换指针、登记 superseded、清账本，下一轮续子会话', async () => {
  const h = makeHarness();
  try {
    await h.session.ask('第一问', undefined, { ticket: TICKET });
    h.fake.setForkMode('success');
    h.session.rollbackTurn(TICKET);
    await waitFor(
      '指针切到子会话',
      () => h.session.currentSessionId?.startsWith('session-child-') === true,
    );
    const child = h.session.currentSessionId;
    assert.ok(child !== null);
    assert.equal(h.fake.forkCalls().length, 1);
    assert.equal(h.fake.forkCalls()[0]?.params['sessionId'], OLD_ID);

    const entries = readSuperseded(h.supersededFile);
    assert.deepEqual(entries.map((entry) => entry.id), [OLD_ID]);
    assert.equal(entries[0]?.dir, h.oldSessionDir);
    assert.equal(h.session.takeRollbackOutcome(), 'ok');

    // 成功已经清账本：旧票据再调用是空操作
    h.session.rollbackTurn(TICKET);
    await wait(200);
    assert.equal(h.fake.forkCalls().length, 1, '成功之后旧票据不能再次触发 fork');

    // 下一轮必须续 fork 出来的子会话，而不是旧会话
    const second = await h.session.ask('第二问', undefined, { ticket: ticket(2) });
    assert.equal(second.text, '第2轮答复');
    assert.equal(h.fake.promptCalls().at(-1)?.params['sessionId'], child);
    assert.equal(h.fake.forkCalls().length, 1);
  } finally {
    h.dispose();
  }
});

test('session/fork 明确失败：继续旧会话，保留 failed 补偿信号，不登记 superseded', async () => {
  const h = makeHarness();
  try {
    await h.session.ask('第一问', undefined, { ticket: TICKET });
    h.fake.setForkMode('error');
    h.session.rollbackTurn(TICKET);
    await waitFor('fork 请求已发出', () => h.fake.forkCalls().length === 1);
    await wait(200);

    assert.equal(h.session.currentSessionId, OLD_ID, '明确失败不能换指针');
    assert.deepEqual(readSuperseded(h.supersededFile), [], '明确失败不能登记 superseded');

    // 普通下一轮按 best effort 继续旧会话，不自动重试
    const second = await h.session.ask('第二问', undefined, { ticket: ticket(2) });
    assert.equal(second.text, '第2轮答复');
    assert.equal(h.fake.promptCalls().at(-1)?.params['sessionId'], OLD_ID);
    assert.equal(h.fake.forkCalls().length, 1, '明确失败也不该自动重试');

    // failed 是补上下文时「你已经答完了，但用户没听到」的措辞信号，不能被静默清掉
    assert.equal(h.session.takeRollbackOutcome(), 'failed');
  } finally {
    h.dispose();
  }
});

// ---------------------------------------------------------------------------
// 跨层：unknown 也要触发补偿说明
// ---------------------------------------------------------------------------

test('撤回 failed / pending / unknown 都要在下一轮注记里说明「用户没听到」', async (t) => {
  for (const outcome of ['failed', 'pending', 'unknown'] as const) {
    await t.test(`outcome=${outcome}`, async () => {
      const notes: string[] = [];
      const inner: AgentProvider = {
        name: 'dsh',
        attachLiveSink: () => {},
        // 运行期故意返回 unknown：类型联合还没扩展时，用 cast 让这个行为可测
        takeRollbackOutcome: (() => outcome) as () => 'ok' | 'failed' | 'none',
        reply: async (_text, _image, note) => {
          notes.push(note ?? '');
          return { text: '慢车道答复。', speech: '慢车道答复。' };
        },
      };
      const agent = new CascadeAgent({
        inner,
        apiKey: 'k',
        fetchImpl: async () => sse(['在呢。']),
        speculate: false,
        log: () => {},
      });

      await agent.reply('你好呀');
      await agent.reply('提醒我喝水');

      assert.ok(notes.length > 0, '第二次回复应该把快车道那轮补进 dsh');
      assert.match(notes[0] ?? '', /没听到/, '先要说明用户没听到 dsh 那一轮');
      assert.match(notes[0] ?? '', /用户: 你好呀/);
      assert.match(notes[0] ?? '', /你: 在呢。/);
    });
  }
});