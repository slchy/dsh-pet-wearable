/**
 * 生产链上的宠物取消：`PetExecutor` 已经把 `AbortSignal` 送到 `AgentPort.ask`
 * 的第四参（I04），但真正装配在 `VoiceConnection.createAppSession()` 里的适配器
 * 仍然只接 `context` / `image`，`options.signal` 被丢掉 —— 宠物 end 时排队中的
 * dsh 轮次照常执行。
 *
 * 这里不碰业务源码，只从 **真实 VoiceConnection / AppSession / PetSession /
 * PetExecutor** 的公共（或测试可达）行为走一遍：
 *
 * 1. 先让一条真实普通对话在同一台连接上跑完，记下 `DialogFsm` 真铸出来的票据；
 * 2. 用 `DshSession` 的公开 `ask` 在前台占住串行队列（`[hold:a]` 由假 dsh 卡住）；
 * 3. 让真实宠物环经 `AppSession.deviceEvent` 主动开口，compose 排到队列尾；
 * 4. `AppSession.userPartial()` 触发 `PetExecutor.end` → teardown abort；
 * 5. 生产适配器必须把 abort 转成 `options.agent.cancelTurn(ticket)`，且
 *    `reply(..., turn)` 里带的票据必须与取消的是同一张；这张票不能落在正常
 *    对话票据域（`no >= 1 && gen >= 0`）里，否则会误伤在途/后续正常轮。
 *
 * 排队中的取消只能把这一张票从 `DshSession.turnQueue` 摘掉：**不许**发
 * 会话级 `session/cancel`（那会杀掉占着队列的前序轮），也不许挡住后面的正常请求。
 * 第二个用例是对照：没有 abort 时 `cancelTurn` 一次都不能出现，宠物 compose 照常
 * 落到模型并把回答交回状态机。
 *
 * 当前实现应稳定 RED：`reply` 的第四参是 `undefined`，`cancelTurn` 一次都不会来。
 * 全部用临时 workDir / sessionFile / 假 dsh 子进程，不碰真实用户会话与模型。
 */
import assert from 'node:assert/strict';
import { chmodSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';

import { nextTurnNo } from '../src/causal.ts';
import { VoiceAgent } from '../src/agent.ts';
import type { AppSession } from '../src/app/session.ts';
import { resolveDeviceLink } from '../src/devices/index.ts';
import type { DeviceCapabilities } from '../src/devices/primitives.ts';
import type { TurnTicket } from '../src/dialog-fsm.ts';
import {
  noopStt,
  silentTts,
  type AgentImage,
  type AgentProvider,
  type AgentReplyView,
  type TurnContext,
} from '../src/providers.ts';
import { DshSession, type ImageAttachment } from '../src/session.ts';
import { startToolControl } from '../src/tool-control.ts';
import type { Connection, ConnectionHandlers } from '../src/transport.ts';
import {
  VoiceConnection,
  type VoiceService,
  type VoiceSessionOptions,
} from '../src/voice-session.ts';

// ---------------------------------------------------------------- 假 dsh

/**
 * 假 dsh：stdio JSON-RPC。
 *
 * - 每个 `session/prompt` 追加一行 `PROMPT n <JSON 文本>`（换行安全，测试用来
 *   证明"模型有没有被调用"）；
 * - prompt 里带 `[hold:<id>]` 的一轮一直占着，直到测试写 `release-<id>`；
 * - `session/cancel` 只结算当前这一轮并记 `CANCEL`；
 * - 其它握手 / resume 方法照常应答，让 `DshSession` 真正走 sdk 路径。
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
  setTimeout(() => { finish(job, 'completed'); }, 15);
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
      log('PROMPT ' + turns + ' ' + JSON.stringify(text));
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
      // 探测"认不认 fork"：认的话会是一个正常的会话错误，而不是 unknown method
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
  return installProgram(dir, 'fake-production-cancel-dsh.mjs', source);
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

// ---------------------------------------------------------------- 观测用 AgentProvider

interface RecordedReply {
  readonly text: string;
  /** 生产适配器交给 `reply()` 的第四参。`undefined` = 它把取消通道丢了。 */
  readonly turn?: TurnContext;
  readonly pending: Promise<AgentReplyView>;
}

/**
 * 最小 fake `AgentProvider`：只记录并原样转交给真实 `VoiceAgent`。
 *
 * 不重写队列、不替生产代码调 `cancelTurn` —— 队列语义仍由真实 `DshSession` 决定。
 */
class RecordingAgent implements AgentProvider {
  readonly name: string;
  readonly replies: RecordedReply[] = [];
  readonly cancels: TurnTicket[] = [];
  private readonly inner: VoiceAgent;

  constructor(inner: VoiceAgent) {
    this.inner = inner;
    this.name = inner.name;
  }

  reply(
    userText: string,
    image?: AgentImage,
    note?: string,
    turn?: TurnContext,
  ): Promise<AgentReplyView> {
    // `AgentImage.mimeType` 是开区间字符串；生产 `VoiceAgent.reply` 要的是
    // 会话层收窄过的 `ImageAttachment`。这里只转发，不改变任何值。
    const attachment = image as ImageAttachment | undefined;
    const pending = this.inner.reply(userText, attachment, note, turn);
    this.replies.push({
      text: userText,
      ...(turn === undefined ? {} : { turn }),
      pending,
    });
    // 测试提前失败时，在途 reply 的拒绝不能变成 unhandledRejection。
    void pending.catch(() => {});
    return pending;
  }

  cancelTurn(ticket?: TurnTicket): void {
    if (ticket !== undefined) {
      this.cancels.push(ticket);
    }
    this.inner.cancelTurn(ticket);
  }
}

// ---------------------------------------------------------------- 测试夹具

function readLines(dir: string): string[] {
  try {
    return readFileSync(join(dir, 'fake-dsh.log'), 'utf8').split('\n').filter((line) => line !== '');
  } catch {
    return [];
  }
}

/** `PROMPT` 行记的是 JSON，文本里带换行也不会被拆成两条。 */
function promptTexts(dir: string): string[] {
  return readLines(dir).flatMap((line) => {
    const match = /^PROMPT \d+ (.*)$/.exec(line);
    if (match === null) return [];
    try {
      return [JSON.parse(match[1] ?? '') as string];
    } catch {
      return [];
    }
  });
}

/** 取消探针（`__probe__`）只证明宿主认不认 `session/cancel`，不属于本轮取消。 */
function cancelCalls(dir: string): string[] {
  return readLines(dir).filter((line) => line.startsWith('CANCEL ') && !line.includes('__probe__'));
}

function delay(ms: number): Promise<void> {
  return new Promise((resolve) => { setTimeout(resolve, ms); });
}

async function waitUntil(check: () => boolean, label: string, timeoutMs = 5_000): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    if (check()) return;
    await delay(10);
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

interface FakeConnection {
  readonly conn: Connection;
  readonly close: () => void;
}

/** `VoiceConnection` 只碰 `Connection` 的这几个成员，假连接把它们演对即可。 */
function fakeConnection(remote: string): FakeConnection {
  let handlers: ConnectionHandlers | null = null;
  let closed = false;
  const conn = {
    remote,
    get isClosed() { return closed; },
    bind: (next: ConnectionHandlers) => { handlers = next; },
    sendAudio: () => {},
    sendControl: () => {},
    sendWelcome: () => {},
    sendCall: () => {},
    end: () => { closed = true; },
  } as unknown as Connection;
  return {
    conn,
    close: () => {
      closed = true;
      handlers?.onClose('socket closed');
    },
  };
}

interface Harness {
  readonly session: DshSession;
  readonly agent: RecordingAgent;
  readonly app: AppSession;
  readonly prompts: () => string[];
  readonly cancels: () => string[];
  readonly track: <T>(promise: Promise<T>) => Promise<T>;
  readonly waitPrompt: (fragment: string, timeoutMs?: number) => Promise<void>;
  readonly waitReply: (fragment: string, timeoutMs?: number) => Promise<RecordedReply>;
  readonly waitPetReply: (timeoutMs?: number) => Promise<RecordedReply>;
  readonly waitFloorFree: (timeoutMs?: number) => Promise<void>;
  readonly say: (text: string) => Promise<void>;
  readonly release: (gate: string) => void;
  readonly dispose: () => Promise<void>;
}

const NORMAL_DOMAIN_MIN_TURN = 1;

function isOutsideNormalTicketDomain(ticket: TurnTicket): boolean {
  // DialogFsm 的轮次号从 1 起（0 = 还没开过轮），代次从 0 起、只在插话时 +1。
  // 宠物票必须落在正常对话永远不会铸出的坐标上，否则一张迟到的取消就可能撞上
  // 正在跑的正常轮。
  return ticket.no < NORMAL_DOMAIN_MIN_TURN || ticket.gen < 0;
}

async function makeHarness(): Promise<Harness> {
  const dir = mkdtempSync(join(tmpdir(), 'pet-cancel-production-'));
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
    // 会话指针与 dsh 的 cwd 都落在本次测试自己的临时目录。
    sessionFile: join(dir, 'session.json'),
    mode: 'sdk',
    provider: 'p',
    model: 'm',
    timeoutMs: 15_000,
    log: (line) => { logs.push(line); },
  });
  const inner = new VoiceAgent(session, (line) => { logs.push(line); });
  const agent = new RecordingAgent(inner);

  const control = startToolControl({ port: 0, photoTimeoutMs: 1_000, handlers: null });
  const fake = fakeConnection('pet-cancel:1');
  const caps: DeviceCapabilities = {
    audioIn: 'pcm16',
    // 不报 capture / listenStart：宠物计划收成 compose → speak → await，
    // 不会去拍照、也不会等首帧上行。
    capture: {},
    presence: true,
    power: false,
    summon: false,
    listenStart: false,
    played: false,
    ignorePhrases: [],
  };
  const link = resolveDeviceLink({ proto: 2, deviceId: 'pet-cancel', capabilities: caps });
  const service: VoiceService = { control, activeSlot: { current: null } };
  const options: VoiceSessionOptions = {
    port: 0,
    host: '127.0.0.1',
    ffmpegPath: 'ffmpeg',
    agent,
    stt: noopStt(),
    // 短音频：正常对话的播完等待不会把测试拖成秒级。
    tts: silentTts(24_000, 0.02),
    gate: { thresholdDbfs: -40, holdMs: 100, prerollMs: 50 },
    playbackTailMs: 0,
    archiveDir: '',
    archiveMaxMb: 1,
    archiveKeep: 1,
    photoDir: '',
    controlPort: 0,
    photoTimeoutMs: 1_000,
    imageQuestion: '这张图里有什么？',
    proactive: {
      // 测试不依赖真实墙钟：0/0 让深夜闸恒为假；等 0 ms 就能搭话。
      params: {
        chatterAfterIdleMs: 0,
        minProactiveGapMs: 0,
        composeTimeoutMs: 10_000,
        replyWindowMs: 500,
        quietFromHour: 0,
        quietToHour: 0,
      },
      tickMs: 86_400_000,
    },
  };

  const vc = new VoiceConnection(fake.conn, options, link, service);
  service.activeSlot.current = vc;
  // 测试探针只用来拿连接内部的 AppSession；之后只调它已有的公共输入面
  // （deviceEvent / userPartial / floor / snapshot），不复制任何生产判断。
  const app = (vc as unknown as { app: AppSession | null }).app;
  assert.ok(app !== null, 'VoiceConnection 应该在 proactive 配置下建出 AppSession');
  vc.start();
  await waitUntil(() => control.port > 0, '控制口开始监听');

  const prompts = (): string[] => promptTexts(dir);
  const cancels = (): string[] => cancelCalls(dir);

  const waitPrompt = async (fragment: string, timeoutMs = 5_000): Promise<void> => {
    await waitUntil(() => prompts().some((text) => text.includes(fragment)), `prompt 包含 ${JSON.stringify(fragment)}`, timeoutMs);
  };
  const waitReply = async (fragment: string, timeoutMs = 5_000): Promise<RecordedReply> => {
    let found: RecordedReply | undefined;
    await waitUntil(() => {
      found = agent.replies.find((entry) => entry.text.includes(fragment));
      return found !== undefined;
    }, `agent.reply 收到 ${JSON.stringify(fragment)}`, timeoutMs);
    assert.ok(found !== undefined);
    return found;
  };
  const waitPetReply = async (timeoutMs = 3_000): Promise<RecordedReply> => {
    let found: RecordedReply | undefined;
    await waitUntil(() => {
      found = agent.replies.find((entry) => entry.text.startsWith('（系统提示'));
      return found !== undefined;
    }, '宠物 compose 送到 AgentPort', timeoutMs);
    assert.ok(found !== undefined);
    return found;
  };
  const waitFloorFree = async (timeoutMs = 5_000): Promise<void> => {
    await waitUntil(() => app.floor.owner === null, '话筒回到空闲', timeoutMs);
  };

  const say = async (text: string): Promise<void> => {
    const response = await fetch(`http://127.0.0.1:${control.port}/say`, {
      method: 'POST',
      body: text,
    });
    assert.equal(response.status, 200, `/say ${JSON.stringify(text)}`);
    await response.text();
  };

  const dispose = async (): Promise<void> => {
    // 断言提前失败时队列里可能还压着请求：先放闸，再给在途 RPC 一点收尾时间。
    for (const gate of ['a']) {
      try { writeFileSync(join(dir, `release-${gate}`), '1'); } catch { /* 目录可能已经收掉 */ }
    }
    let timer: ReturnType<typeof setTimeout> | undefined;
    const timeout = new Promise<void>((resolve) => { timer = setTimeout(resolve, 2_000); });
    try {
      await Promise.race([Promise.allSettled([...pending]).then(() => undefined), timeout]);
    } finally {
      if (timer !== undefined) clearTimeout(timer);
    }
    fake.close();
    session.stop();
    // 流式侧通道是真监听端口：不关掉事件循环不会退，测试进程会一直挂着。
    (session as unknown as { liveRelay: { close(): void } | null }).liveRelay?.close();
    control.close();
    try {
      rmSync(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
    } catch {
      // 子进程 cwd 还没退干净不影响结论。
    }
  };

  return {
    session,
    agent,
    app,
    prompts,
    cancels,
    track,
    waitPrompt,
    waitReply,
    waitPetReply,
    waitFloorFree,
    say,
    release: (gate) => { writeFileSync(join(dir, `release-${gate}`), '1'); },
    dispose,
  };
}

// ---------------------------------------------------------------- 用例

test('生产适配器把宠物 compose 的 abort 转成 agent.cancelTurn：同票、排队不发 RPC、不误伤正常轮', async () => {
  const h = await makeHarness();
  try {
    // 先在同一个 VoiceConnection 上跑一条真实普通对话，拿到 DialogFsm 真铸的票。
    await h.say('NORMAL-BEFORE-PET');
    const normal = await h.waitReply('NORMAL-BEFORE-PET');
    assert.ok(normal.turn !== undefined, '正常对话轮也必须带 TurnContext（既有的行为）');
    const normalTicket = normal.turn.ticket;
    await h.waitFloorFree();
    assert.equal(h.agent.cancels.length, 0, '正常对话结束不该产生任何 cancelTurn');

    // 前序正常轮占住 DshSession 的串行队列；宠物的 compose 只能排在后面。
    const foregroundTicket: TurnTicket = { no: nextTurnNo(normalTicket.no), gen: normalTicket.gen };
    const foreground = h.track(h.session.ask('FOREGROUND [hold:a]', undefined, { ticket: foregroundTicket }));
    await h.waitPrompt('FOREGROUND [hold:a]');

    // 真实宠物环经 AppSession 的公共输入面自己决定开口（不直接调 AgentPort）。
    h.app.deviceEvent({ kind: 'presence', wearing: true });
    const pet = await h.waitPetReply();

    assert.ok(
      pet.turn !== undefined,
      '生产适配器必须把 TurnContext 交给 agent.reply；丢掉它，尾部取消就没有票可比',
    );
    const petTicket = pet.turn.ticket;
    assert.equal(typeof petTicket.no, 'number');
    assert.equal(typeof petTicket.gen, 'number');
    assert.notDeepEqual(
      { no: petTicket.no, gen: petTicket.gen },
      { no: foregroundTicket.no, gen: foregroundTicket.gen },
      '宠物票不能和正在跑的正常轮同票',
    );
    assert.notDeepEqual(
      { no: petTicket.no, gen: petTicket.gen },
      { no: normalTicket.no, gen: normalTicket.gen },
      '宠物票不能和刚跑完的正常轮同票',
    );
    assert.equal(
      isOutsideNormalTicketDomain(petTicket),
      true,
      `宠物票必须落在正常对话票据域之外（no<1 或 gen<0），实际 ${JSON.stringify(petTicket)}`,
    );

    // 真正的 end：用户开口打断 compose，执行器 teardown abort 自己那个 controller。
    h.app.userPartial();
    await waitUntil(() => h.agent.cancels.length > 0, '宠物 abort 被适配器转成 cancelTurn', 2_000);

    const cancelled: TurnTicket | undefined = h.agent.cancels[0];
    if (cancelled === undefined) {
      assert.fail('cancelTurn 必须带票');
    }
    assert.deepEqual(
      { no: cancelled.no, gen: cancelled.gen },
      { no: petTicket.no, gen: petTicket.gen },
      'cancelTurn 收到的票必须与 reply 的 TurnContext 同源',
    );
    assert.equal(h.agent.cancels.length, 1, '一次 abort 只该作废这一张票');
    assert.deepEqual(h.cancels(), [], '排队取消不许发会话级 session/cancel（会误伤前序轮）');
    assert.equal(
      h.prompts().some((text) => text.includes('系统提示')),
      false,
      '还没轮到就被取消的宠物 prompt 不能已经发给模型',
    );

    // 放行前序轮：它必须照常答完，不能被宠物票的取消带走。
    h.release('a');
    const foregroundResult = await settle(foreground, '前序正常轮');
    assert.equal(foregroundResult.text, '答:FOREGROUND [hold:a]', '前序正常轮要照常答完');

    // 排队中的宠物这一张只该被摘掉，不能在前序结束后偷偷跑起来。
    await delay(200);
    assert.equal(
      h.prompts().some((text) => text.includes('系统提示')),
      false,
      '取消之后它的 prompt 不允许再落到模型',
    );
    assert.deepEqual(h.cancels(), [], '整个过程都不该出现 session/cancel');

    // 后续正常轮不受影响：票据、队列、模型调用都得照常。
    const nextTicket: TurnTicket = { no: nextTurnNo(foregroundTicket.no), gen: foregroundTicket.gen };
    const next = await settle(
      h.track(h.session.ask('NEXT NORMAL', undefined, { ticket: nextTicket })),
      '后续正常请求',
    );
    assert.equal(next.text, '答:NEXT NORMAL', '后面的正常请求要照常执行');
    assert.deepEqual(
      h.prompts().map((text) => text.replace(/^哥刚才说：\n/u, '')),
      ['NORMAL-BEFORE-PET', 'FOREGROUND [hold:a]', 'NEXT NORMAL'],
      '模型只该看到三条正常 prompt，宠物那条一次都不许出现',
    );
    assert.deepEqual(h.cancels(), [], '直到这里都不该有 session/cancel');
  } finally {
    await h.dispose();
  }
});

test('宠物 compose 正常返回时不调用 cancelTurn：适配器仍把本轮票据交给 reply，回答照常回到状态机', async () => {
  const h = await makeHarness();
  try {
    h.app.deviceEvent({ kind: 'presence', wearing: true });
    const pet = await h.waitPetReply();

    assert.ok(pet.turn !== undefined, '正常路径也必须带 TurnContext');
    assert.equal(
      isOutsideNormalTicketDomain(pet.turn.ticket),
      true,
      '正常路径的宠物票同样要和普通对话票据分开',
    );
    await h.waitPrompt('系统提示');
    await waitUntil(
      () => (h.app.snapshot()?.engagement?.bag.text ?? null) !== null,
      '宠物 compose 的回答回到状态机',
      3_000,
    );

    assert.equal(h.agent.cancels.length, 0, '没有 abort 时一次 cancelTurn 都不该发生');
    await delay(150);
    assert.equal(h.agent.cancels.length, 0, '回答落地之后也不能补发取消');
    assert.deepEqual(h.cancels(), [], '正常宠物轮同样不该发 session/cancel');
    const bagText = h.app.snapshot()?.engagement?.bag.text ?? null;
    assert.ok(
      bagText !== null && bagText.trim() !== '',
      'agent 的回答必须真的进入 engagement（不是只被 adapter 吞掉）',
    );
  } finally {
    await h.dispose();
  }
});