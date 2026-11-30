/**
 * 宠物 `compose` 在共享 `DshSession.turnQueue` 上排队之后，`end` 必须能取消。
 *
 * 现场：前序一轮（例如用户那句还在等 dsh）占着队列，宠物的主动开口排到它后面。
 * 这时用户开口 / 敲击 / 摘眼镜，`PetExecutor.end` 会走 `teardown()`；如果排队中的
 * 那次 `ask` 没人作废，它会在前序结束后照常发出 `session/prompt` —— 模型白跑一趟，
 * 而且下一句正常请求还得继续排在它后面。
 *
 * 这里按 `DshSession` 的公开契约复现：宠物侧用一张自己的票据把 compose 排进同一个
 * 队列，`end` 时调 `cancelTurn(ticket)`。取消排队请求**不能**发 `session/cancel` ——
 * 那是会话级的，会连带掐掉前序/后台正在跑的活儿；它只该把这一张票据从队列里摘掉。
 * 执行中的取消仍然走 `session/cancel`，且票据/代际对不上的迟到取消必须是空操作。
 *
 * 全部用临时 workDir、临时 sessionFile 和假 dsh 子进程，不碰真实用户会话与模型。
 */
import assert from 'node:assert/strict';
import { chmodSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';

import { asTurnGen, asTurnNo, nextTurnGen } from '../src/causal.ts';
import type { TurnTicket } from '../src/dialog-fsm.ts';
import type { Clock } from '../src/app/clock.ts';
import type { DeviceCapabilities } from '../src/devices/primitives.ts';
import { PetSession } from '../src/pet/brain/session.ts';
import type {
  AgentPort,
  DevicePort,
  PetContext,
  PetImage,
  PetReply,
  PetSource,
  Voice,
} from '../src/pet/brain/types.ts';
import { DshSession } from '../src/session.ts';

/** 一张票一个（no），代际（gen）只有同一轮被插话/作废时才变。 */
const ticket = (no: number, gen = 1): TurnTicket => ({ no: asTurnNo(no), gen: asTurnGen(gen) });

const FOREGROUND = ticket(1);
const PET = ticket(2);
const NEXT = ticket(3);
const QUEUED_B = ticket(4);
const ACTIVE_C = ticket(5);
const QUEUED_D = ticket(6);
const QUEUED_C = ticket(7);

/**
 * 假 dsh：stdio JSON-RPC。
 *
 * - 每个 `session/prompt` 追加一行到 `fake-dsh.log`（测试用它证明“模型有没有被调用”）；
 * - prompt 里带 `[hold:<id>]` 的一轮会一直占着，直到测试写 `release-<id>`；
 * - `session/cancel` 只结算当前这一轮，并记一行 `CANCEL`；
 * - 其它握手/探测方法照常应答，让 `DshSession` 真正走 sdk 路径。
 */
function fakeDshProgram(dir: string): string {
  const source = String.raw`
import { appendFileSync, existsSync } from 'node:fs';
import { join } from 'node:path';

const dir = ${JSON.stringify(dir)};
const logPath = join(dir, 'fake-dsh.log');
const log = (line) => {
  try { appendFileSync(logPath, line + '\n'); } catch { /* 测试目录已收 */ }
};
const send = (o) => { process.stdout.write(JSON.stringify(o) + '\n'); };
const event = (sessionId, type, seq, data) => {
  send({ jsonrpc: '2.0', method: 'session.event', params: { sessionId, event: { type, seq, data } } });
};
const status = (sessionId, s) => {
  send({ jsonrpc: '2.0', method: 'session.status', params: { sessionId, status: s } });
};

let buf = '';
let current = null;
let turns = 0;

function finish(job, kind) {
  if (job.done) return;
  job.done = true;
  if (job.timer !== null) {
    clearInterval(job.timer);
    job.timer = null;
  }
  if (current === job) current = null;
  if (kind === 'completed') {
    event(job.sessionId, 'assistant/message', job.n * 10 + 1, {
      turn: job.n,
      message: { content: [{ type: 'text', text: '答:' + job.text }] },
    });
  }
  event(job.sessionId, 'turn/end', job.n * 10 + 2, { turn: job.n, reason: { kind } });
  status(job.sessionId, 'idle');
}

function start(job) {
  if (job.done) return;
  status(job.sessionId, 'running');
  event(job.sessionId, 'turn/start', job.n * 10, { turn: job.n });
  const hold = /\[hold:([^\]]+)\]/.exec(job.text);
  if (hold !== null) {
    const releasePath = join(dir, 'release-' + hold[1]);
    job.timer = setInterval(() => {
      if (job.done) {
        clearInterval(job.timer);
        return;
      }
      if (!existsSync(releasePath)) return;
      clearInterval(job.timer);
      job.timer = null;
      finish(job, 'completed');
    }, 10);
    return;
  }
  setTimeout(() => { finish(job, 'completed'); }, 20);
}

process.stdin.on('data', (chunk) => {
  buf += chunk;
  let nl;
  while ((nl = buf.indexOf('\n')) >= 0) {
    const line = buf.slice(0, nl).trim();
    buf = buf.slice(nl + 1);
    if (line === '') continue;
    const msg = JSON.parse(line);
    const { id, method, params } = msg;
    if (method === 'session/prompt') {
      turns += 1;
      const text = params.contentBlocks[0].text;
      log('PROMPT ' + turns + ' ' + text);
      send({ jsonrpc: '2.0', id, result: {} });
      const job = { sessionId: params.sessionId, n: turns, text, done: false, timer: null };
      current = job;
      setTimeout(() => { start(job); }, 5);
      continue;
    }
    if (method === 'session/cancel') {
      const target = params.sessionId;
      const active = current !== null && current.sessionId === target;
      log('CANCEL ' + target + ' active=' + (active ? 'true' : 'false'));
      if (active) finish(current, 'aborted');
      send({ jsonrpc: '2.0', id, result: { accepted: active } });
      continue;
    }
    if (method === 'session/fork') {
      // 探测“认不认 fork”：认的话会是一个正常的会话错误，而不是 unknown method
      send({ jsonrpc: '2.0', id, error: { message: 'session not found' } });
      continue;
    }
    if (method === 'shutdown') {
      send({ jsonrpc: '2.0', id, result: {} });
      setTimeout(() => { process.exit(0); }, 10);
      continue;
    }
    send({ jsonrpc: '2.0', id, result: {} });
  }
});
`;
  return installProgram(dir, 'fake-queued-dsh.mjs', source);
}

function installProgram(dir: string, fileName: string, source: string): string {
  const script = join(dir, fileName);
  writeFileSync(script, source);
  if (process.platform === 'win32') {
    const shim = join(dir, fileName.replace(/\.mjs$/, '.cmd'));
    writeFileSync(shim, `@echo off\r\n"${process.execPath}" "${script}" %*\r\n`);
    return shim;
  }
  const shim = join(dir, fileName.replace(/\.mjs$/, '.sh'));
  writeFileSync(shim, `#!/bin/sh\nexec "${process.execPath}" "${script}" "$@"\n`);
  chmodSync(shim, 0o755);
  return shim;
}

function readLines(dir: string): string[] {
  try {
    return readFileSync(join(dir, 'fake-dsh.log'), 'utf8').split('\n').filter((line) => line !== '');
  } catch {
    return [];
  }
}

function promptTexts(dir: string): string[] {
  return readLines(dir).flatMap((line) => {
    const match = /^PROMPT \d+ (.*)$/.exec(line);
    return match === null ? [] : [match[1] ?? ''];
  });
}

function cancelCalls(dir: string): string[] {
  return readLines(dir).filter((line) => line.startsWith('CANCEL ') && !line.includes('__probe__'));
}

async function waitUntil(check: () => boolean, label: string, timeoutMs = 5_000): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    if (check()) return;
    await new Promise((resolve) => { setTimeout(resolve, 10); });
  }
  assert.fail(`等不到 ${label}（${timeoutMs} ms）`);
}

async function settle<T>(promise: Promise<T>, label: string, timeoutMs = 5_000): Promise<T> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  const timeout = new Promise<never>((_, reject) => {
    timer = setTimeout(() => { reject(new Error(`${label} 超时（${timeoutMs} ms）`)); }, timeoutMs);
  });
  try {
    return await Promise.race([promise, timeout]);
  } finally {
    if (timer !== undefined) clearTimeout(timer);
  }
}

interface Harness {
  readonly session: DshSession;
  readonly dir: string;
  readonly logs: string[];
  /**
   * 排队用的 ask。给还没等到结果的 promise 挂一个空 catch：断言提前失败时
   * 收尾会 `stop()` 掉子进程并 reject 在途 RPC，不能让它变成 unhandledRejection。
   */
  ask: (text: string, turn: Parameters<DshSession['ask']>[2]) => ReturnType<DshSession['ask']>;
  track: <T>(promise: Promise<T>) => Promise<T>;
  waitPrompt: (text: string, timeoutMs?: number) => Promise<void>;
  release: (gate: string) => void;
  promptTexts: () => string[];
  cancelCalls: () => string[];
  waitCancelCount: (n: number) => Promise<void>;
  dispose: () => Promise<void>;
}

function makeHarness(): Harness {
  const dir = mkdtempSync(join(tmpdir(), 'pet-queued-ask-'));
  const logs: string[] = [];
  const pending = new Set<Promise<unknown>>();
  const track = <T>(promise: Promise<T>): Promise<T> => {
    pending.add(promise);
    void promise.then(
      () => { pending.delete(promise); },
      () => { pending.delete(promise); },
    );
    void promise.catch(() => {});
    return promise;
  };
  const session = new DshSession({
    program: fakeDshProgram(dir),
    workDir: dir,
    // 关键隔离：会话指针和 dsh 的工作目录都落在这次测试自己的临时目录。
    sessionFile: join(dir, 'session.json'),
    mode: 'sdk',
    provider: 'p',
    model: 'm',
    timeoutMs: 15_000,
    log: (line) => { logs.push(line); },
  });
  return {
    session,
    dir,
    logs,
    ask: (text, turn) => track(session.ask(text, undefined, turn)),
    track,
    waitPrompt: async (text, timeoutMs = 5_000) => {
      await waitUntil(() => promptTexts(dir).includes(text), `prompt ${JSON.stringify(text)}`, timeoutMs);
    },
    release: (gate) => {
      writeFileSync(join(dir, `release-${gate}`), '1');
    },
    promptTexts: () => promptTexts(dir),
    cancelCalls: () => cancelCalls(dir),
    waitCancelCount: async (n) => {
      await waitUntil(() => cancelCalls(dir).length === n, `非探测 session/cancel 共 ${n} 次`);
    },
    dispose: async () => {
      // 断言提前失败时，队列里可能还压着没放行的请求。先放掉所有闸门，
      // 等它们在途 RPC 收尾，再 stop —— 否则 stop 后队列会再 ensure 起一个新进程，
      // 测试进程就挂住了。
      for (const gate of ['a', 'b', 'c', 'd']) {
        try { writeFileSync(join(dir, `release-${gate}`), '1'); } catch { /* 目录可能已经收掉 */ }
      }
      let timer: ReturnType<typeof setTimeout> | undefined;
      const timeout = new Promise<void>((resolve) => {
        timer = setTimeout(resolve, 2_000);
      });
      try {
        await Promise.race([
          Promise.allSettled([...pending]).then(() => undefined),
          timeout,
        ]);
      } finally {
        if (timer !== undefined) clearTimeout(timer);
      }

      session.stop();
      // 侧通道是个真监听端口：不关掉事件循环不会退，测试进程会一直挂着
      (session as unknown as { liveRelay: { close(): void } | null }).liveRelay?.close();
      try {
        rmSync(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
      } catch {
        // 子进程的 cwd 可能还没退干净；留在临时目录里不影响结论
      }
    },
  };
}

type Ticket = TurnTicket;

/** 从参数或参数的浅层对象里找 `AbortSignal`：兼容“信号直接传”和“塞进 context/source”两种接法。 */
function signalOf(value: unknown): AbortSignal | null {
  if (value instanceof AbortSignal) return value;
  if (value === null || typeof value !== 'object') return null;
  for (const nested of Object.values(value as Record<string, unknown>)) {
    if (nested instanceof AbortSignal) return nested;
  }
  return null;
}

function ticketOf(value: unknown): Ticket | null {
  if (value === null || typeof value !== 'object') return null;
  const raw = value as { no?: unknown; gen?: unknown };
  if (typeof raw.no === 'number' && typeof raw.gen === 'number') {
    return { no: asTurnNo(raw.no), gen: asTurnGen(raw.gen) };
  }
  // 兼容 `{ ticket: { no, gen }, signal }` 这种参数包一层的形状。
  for (const nested of Object.values(value as Record<string, unknown>)) {
    if (nested === null || typeof nested !== 'object') continue;
    const inner = nested as { no?: unknown; gen?: unknown };
    if (typeof inner.no === 'number' && typeof inner.gen === 'number') {
      return { no: asTurnNo(inner.no), gen: asTurnGen(inner.gen) };
    }
  }
  return null;
}

/**
 * 宠物 `AgentPort` 与真实 `DshSession` 之间的桥。
 *
 * `PetExecutor` 现在只在 `teardown()` 里 abort 自己的 `AbortController`；它必须把这个
 * 信号（或者等价的取消回调 / 票据）交给 agent 端口，桥才能把排队中的 dsh 请求作废。
 * 这里故意把几种可能的端口形状都接上，测的是**宠物 end 真的把取消送出来**，不是
 * 测试自己替生产代码调 `cancelTurn`。
 */
class PetAgentBridge implements AgentPort {
  readonly asks: Array<{ readonly ticket: Ticket; readonly signal: boolean }> = [];
  readonly cancels: string[] = [];
  private readonly session: DshSession;
  private readonly track: <T>(promise: Promise<T>) => Promise<T>;
  private current: Ticket | null = null;

  constructor(session: DshSession, track: <T>(promise: Promise<T>) => Promise<T>) {
    this.session = session;
    this.track = track;
  }

  ask(
    context: PetContext,
    image: PetImage | null,
    source: PetSource,
    ...rest: unknown[]
  ): Promise<PetReply> {
    void image;
    const signal = signalOf(rest[0])
      ?? signalOf(context)
      ?? signalOf(source)
      ?? rest.map(signalOf).find((item): item is AbortSignal => item !== null)
      ?? null;
    // 如果执行器已经替这一轮生成了票据，就沿用它的；否则桥自己发一张。
    const supplied = rest.map(ticketOf).find((item): item is Ticket => item !== null)
      ?? ticketOf(context)
      ?? ticketOf(source)
      ?? null;
    const ticket: Ticket = supplied ?? { no: asTurnNo(100 + this.asks.length), gen: asTurnGen(1) };
    this.current = ticket;
    this.asks.push({ ticket, signal: signal !== null });

    const pending = this.track(this.session.ask('PET-COMPOSE', undefined, { ticket }));
    const reply = pending.then((result) => ({ text: result.text }));
    // 兼容“ask 返回可取消句柄”的端口形状；当前执行器不用它也不受影响。
    (reply as unknown as { cancel?: () => void }).cancel = () => { this.cancelTicket(ticket, 'handle'); };
    if (signal !== null) {
      if (signal.aborted) this.cancelTicket(ticket, 'signal');
      else signal.addEventListener('abort', () => { this.cancelTicket(ticket, 'signal'); }, { once: true });
    }
    return reply;
  }

  cancel(ticket?: unknown): void {
    this.cancelTicket(ticketOf(ticket), 'cancel');
  }

  cancelTurn(ticket?: unknown): void {
    this.cancelTicket(ticketOf(ticket), 'cancelTurn');
  }

  cancelAsk(): void {
    this.cancelTicket(null, 'cancelAsk');
  }

  abort(): void {
    this.cancelTicket(null, 'abort');
  }

  private cancelTicket(ticket: Ticket | null, source: string): void {
    const target = ticket ?? this.current;
    if (target === null) return;
    this.cancels.push(source);
    this.session.cancelTurn(target);
  }
}

test('宠物 compose 排队后被 end 取消：不落到模型，也不挡后面的正常请求', async () => {
  const h = makeHarness();
  try {
    // 前序受控请求：占住 turnQueue，等测试放行。
    const foreground = h.ask('FOREGROUND [hold:a]', { ticket: FOREGROUND });
    await h.waitPrompt('FOREGROUND [hold:a]');

    // 宠物 compose：此时只能排在共享队列里，还没有发给 dsh。
    const petAsk = h.ask('PET-COMPOSE', { ticket: PET });
    await new Promise((resolve) => { setTimeout(resolve, 10); });

    // `PetExecutor.end` 的取消落到同一张票据上。
    h.session.cancelTurn(PET);
    assert.deepEqual(h.cancelCalls(), [], '取消排队请求不该发 session/cancel（会误伤前序/后台）');
    assert.equal(h.promptTexts().includes('PET-COMPOSE'), false, '取消时它还没轮到，不能已经发给模型');

    h.release('a');
    const foregroundResult = await settle(foreground, '前序请求');
    assert.equal(foregroundResult.text, '答:FOREGROUND [hold:a]', '前序请求要照常答完');

    const petResult = await settle(petAsk, '被取消的宠物 compose');
    assert.equal(petResult.text, '', '被取消的排队请求收成空答复，不抛错也不冒充模型答案');
    assert.equal(
      h.promptTexts().includes('PET-COMPOSE'),
      false,
      '宠物 prompt 不执行、不调用模型：假 dsh 不该收到这条 session/prompt',
    );

    // 被取消的队列项必须让开：紧随其后的正常请求不能被它堵住。
    const next = await settle(h.ask('NEXT NORMAL', { ticket: NEXT }), '后续正常请求');
    assert.equal(next.text, '答:NEXT NORMAL', '后续正常请求要照常执行');
    assert.deepEqual(
      h.promptTexts(),
      ['FOREGROUND [hold:a]', 'NEXT NORMAL'],
      '假 dsh 只该看到前序和后续正常请求，看不到宠物的那条',
    );
    assert.deepEqual(h.cancelCalls(), [], '直到这里都不该有 session/cancel');
    assert.equal(h.session.isBusy(), false, '取消不能把会话留在忙态');
  } finally {
    await h.dispose();
  }
});

test('执行中的一轮按票据取消；过期票据与队列里的另一张票都不许被连带取消', async () => {
  const h = makeHarness();
  try {
    const foreground = h.ask('FOREGROUND [hold:a]', { ticket: FOREGROUND });
    await h.waitPrompt('FOREGROUND [hold:a]');

    const queued = h.ask('QUEUED-B', { ticket: QUEUED_B });
    await new Promise((resolve) => { setTimeout(resolve, 10); });

    // 代际对不上、以及不在队列也不在执行的票：都必须是空操作，不能发会话级取消。
    h.session.cancelTurn({ no: QUEUED_B.no, gen: nextTurnGen(QUEUED_B.gen) });
    h.session.cancelTurn({ no: asTurnNo(99), gen: asTurnGen(7) });
    assert.deepEqual(h.cancelCalls(), [], '过期/未排队取消不该发 session/cancel');
    assert.equal(h.promptTexts().includes('QUEUED-B'), false, '前序还没放行，它应该仍在排队');

    h.release('a');
    await settle(foreground, '前序请求');
    const queuedResult = await settle(queued, '代际过期的取消没有误伤排队请求');
    assert.equal(queuedResult.text, '答:QUEUED-B', '代际对不上的取消不能把排队里的这一轮摘掉');

    // 现在取消一个真正在执行的轮次，并让另一张票仍在队列里。
    const executing = h.ask('FOREGROUND-C [hold:c]', { ticket: ACTIVE_C });
    await h.waitPrompt('FOREGROUND-C [hold:c]');
    const behind = h.ask('QUEUED-D [hold:d]', { ticket: QUEUED_D });
    await new Promise((resolve) => { setTimeout(resolve, 10); });

    h.session.cancelTurn(ACTIVE_C);
    await h.waitCancelCount(1);
    const executingResult = await settle(executing, '执行中的取消');
    assert.equal(executingResult.text, '', '执行中的取消照旧收成空答复');
    await h.waitPrompt('QUEUED-D [hold:d]');
    assert.equal(h.promptTexts().includes('QUEUED-D [hold:d]'), true, '排在后面的另一张票要照常开跑');

    // 过期票据现在对上了“执行中的是 D”这个新现场：仍然不许发取消。
    h.session.cancelTurn(QUEUED_B);
    await new Promise((resolve) => { setTimeout(resolve, 50); });
    assert.equal(h.cancelCalls().length, 1, '过期票据不能取消后来才执行的那一轮');
    h.release('d');
    const behindResult = await settle(behind, '排在后面的另一张票');
    assert.equal(behindResult.text, '答:QUEUED-D [hold:d]', '过期取消不能误伤后续后台任务');

    assert.deepEqual(
      h.promptTexts(),
      ['FOREGROUND [hold:a]', 'QUEUED-B', 'FOREGROUND-C [hold:c]', 'QUEUED-D [hold:d]'],
      '每次真正执行的 prompt 都该有且只有这几条',
    );
    assert.equal(h.session.isBusy(), false);
  } finally {
    await h.dispose();
  }
});

test('宠物真正的 end 要把取消送出 AgentPort：排队中的 compose 不落到模型', async () => {
  const h = makeHarness();
  const bridge = new PetAgentBridge(h.session, h.track);
  let now = 0;
  const clock: Clock = {
    now: () => now,
    localHour: () => 12,
    after: (ms, fn) => {
      const timer = setTimeout(fn, ms);
      return () => { clearTimeout(timer); };
    },
    every: (ms, fn) => {
      const timer = setInterval(fn, ms);
      return () => { clearInterval(timer); };
    },
  };
  const caps: DeviceCapabilities = {
    audioIn: 'pcm16',
    capture: {},
    presence: true,
    power: true,
    summon: true,
    listenStart: false,
    played: false,
    ignorePhrases: [],
  };
  const voice: Voice = {
    speak: async () => 'done',
    stop: () => {},
  };
  const device: DevicePort = { call: () => {} };
  const pet = new PetSession({
    caps,
    clock,
    voice,
    device,
    agent: bridge,
    params: {
      chatterAfterIdleMs: 0,
      minProactiveGapMs: 0,
      composeTimeoutMs: 5_000,
      replyWindowMs: 1_000,
    },
  });
  try {
    // 前序请求仍占着共享队列。
    const foreground = h.ask('FOREGROUND [hold:a]', { ticket: FOREGROUND });
    await h.waitPrompt('FOREGROUND [hold:a]');

    // 真的让 PetBrain 进 compose；它会经桥把 ask 排到同一个 turnQueue。
    now = 1_000;
    pet.presence(true);
    pet.tick();
    await waitUntil(() => bridge.asks.length === 1, '宠物 compose 进队', 2_000);
    assert.equal(h.promptTexts().includes('PET-COMPOSE'), false, '还没轮到它，不能已经发给 dsh');

    // 真正的 end：用户开口打断 compose，执行器 teardown 应把取消送到端口。
    pet.userPartial();
    await waitUntil(() => bridge.cancels.length > 0, '宠物 end 把取消送到 AgentPort', 2_000);
    h.release('a');
    await settle(foreground, '前序请求');

    await new Promise((resolve) => { setTimeout(resolve, 250); });
    assert.equal(h.promptTexts().includes('PET-COMPOSE'), false, 'end 之后排队中的 prompt 不得执行');
    assert.deepEqual(h.cancelCalls(), [], '排队取消不许发 session/cancel');

    // 让开队列之后，普通请求照常执行。
    const next = await settle(h.ask('NEXT NORMAL', { ticket: NEXT }), '后续正常请求');
    assert.equal(next.text, '答:NEXT NORMAL');
    assert.deepEqual(h.promptTexts(), ['FOREGROUND [hold:a]', 'NEXT NORMAL']);
  } finally {
    pet.dispose();
    await h.dispose();
  }
});

test('取消排队请求只摘对应票据：别的排队项与后续请求都不受影响', async () => {
  const h = makeHarness();
  try {
    const foreground = h.ask('FOREGROUND [hold:a]', { ticket: FOREGROUND });
    await h.waitPrompt('FOREGROUND [hold:a]');

    const vanished = h.ask('PET-VANISHED', { ticket: PET });
    const survivor = h.ask('QUEUED-C', { ticket: QUEUED_C });
    await new Promise((resolve) => { setTimeout(resolve, 10); });

    // 先拿错代际试一次（不能生效），再拿正确票据取消——只该摘掉 PET 这一张。
    h.session.cancelTurn({ no: PET.no, gen: nextTurnGen(PET.gen) });
    h.session.cancelTurn(PET);
    assert.deepEqual(h.cancelCalls(), [], '排队取消仍然不许发 session/cancel');
    assert.equal(h.promptTexts().includes('PET-VANISHED'), false);
    assert.equal(h.promptTexts().includes('QUEUED-C'), false);

    h.release('a');
    await settle(foreground, '前序请求');
    const vanishedResult = await settle(vanished, '被取消的宠物 compose');
    assert.equal(vanishedResult.text, '', '宠物这一张要收空');
    const survivorResult = await settle(survivor, '同队列的另一张票');
    assert.equal(survivorResult.text, '答:QUEUED-C', '另一张票必须照常执行');
    assert.deepEqual(
      h.promptTexts(),
      ['FOREGROUND [hold:a]', 'QUEUED-C'],
      '只有被取消的那一张不该出现在 prompt 里',
    );
    assert.equal(h.session.isBusy(), false);
  } finally {
    await h.dispose();
  }
});