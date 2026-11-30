/**
 * R03：宠物负票穿过两条包装链（`CascadeAgent` / `FrontedAgent`）时的取消路由。
 *
 * 生产上宠物主动开口由 `VoiceConnection` 铸一张**负票**（`no < 0`, `gen = 0`），
 * 和正常对话的正票（`no >= 1`, `gen >= 0`）分开。包装链必须把这张票当成
 * **另一条域**：
 *
 * 1. 正常正票轮先建立“当前轮”（委派到 inner，`delegating` 生效）；
 * 2. 宠物负票 `reply` 只该旁路到 `inner.reply`，不能改写正常轮的 `currentTicket`；
 * 3. `cancelTurn(负票)` 只把同一张负票转发给 `inner.cancelTurn`，不得 abort 快车道、
 *    不得写 `cancelledTicket`、不得走 `detachTurn`（那会把正在跑的正常委派摘掉）；
 * 4. 之后正常正票 `cancelTurn` 仍按原语义生效：委派轮放手，快车道请求被 abort。
 *
 * 这里**不碰生产代码**，只用两个真实 wrapper + 可控 inner + 可控 LLM fetch。
 * 负票轮故意用短句 `在吗`：如果只按文本路由，它会被快车道接走，因此“没有调用
 * 快车道、直接到 inner”只能由负票语义解释。所有断言都看公共行为（谁被调用、
 * 哪个 AbortSignal 被 abort、答复有没有被吞），不读私有字段。
 *
 * 当前实现应稳定 RED：`reply()` 无条件 `currentTicket = ticket`，负票会把正常
 * 正票顶掉；负票取消也会走进 abort / detach 分支。
 */
import assert from 'node:assert/strict';
import { test } from 'node:test';

import { asTurnGen, asTurnNo } from '../src/causal.ts';
import type { TurnTicket } from '../src/dialog-fsm.ts';
import { DELEGATE } from '../src/fast-llm-client.ts';
import { FrontedAgent } from '../src/fronted-agent.ts';
import { CascadeAgent } from '../src/pipelines/cascade-agent.ts';
import type {
  AgentImage,
  AgentProvider,
  AgentReplyView,
  TurnContext,
} from '../src/providers.ts';

const NORMAL_TEXT = '帮我查一下订单';
const PET_TEXT = '在吗';
const PREFETCH_TEXT = '今天真好';
const PET_ANSWER = '我在呢，眼镜戴回来了。';

const NORMAL_TICKET: TurnTicket = { no: asTurnNo(4), gen: asTurnGen(2) };
const PET_TICKET: TurnTicket = { no: asTurnNo(-1), gen: asTurnGen(0) };

type WrapperKind = 'cascade' | 'fronted';
type Wrapper = CascadeAgent | FrontedAgent;

// ---------------------------------------------------------------- 可控协作者

interface Deferred<T> {
  readonly promise: Promise<T>;
  readonly resolve: (value: T) => void;
  readonly reject: (reason?: unknown) => void;
}

function deferred<T>(): Deferred<T> {
  let resolveFn!: (value: T) => void;
  let rejectFn!: (reason?: unknown) => void;
  const promise = new Promise<T>((resolve, reject) => {
    resolveFn = resolve;
    rejectFn = reject;
  });
  return {
    promise,
    resolve: (value) => { resolveFn(value); },
    reject: (reason) => { rejectFn(reason); },
  };
}

function delay(ms: number): Promise<void> {
  return new Promise((resolve) => { setTimeout(resolve, ms); });
}

async function waitFor(check: () => boolean, label: string, timeoutMs = 2_000): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    if (check()) return;
    await delay(5);
  }
  assert.fail(`等不到 ${label}（${timeoutMs} ms）`);
}

function sameTicket(a: TurnTicket | undefined, b: TurnTicket): boolean {
  return a !== undefined && a.no === b.no && a.gen === b.gen;
}

function ticketText(ticket: TurnTicket | undefined): string {
  return ticket === undefined ? '无票据' : `#${ticket.no}/${ticket.gen}`;
}

interface InnerCall {
  readonly text: string;
  readonly ticket: TurnTicket | undefined;
  readonly note: string | undefined;
}

/**
 * 可控慢车道：`reply` 只记账并挂起，由测试决定什么时候答。
 *
 * `cancelTurn` / `detachTurn` 也只记账、**不主动结算**在途 reply —— 这样
 * 「包装层自己有没有把答复吞掉」（`cancelledTicket`）才会显形，而不是被
 * 假 inner 的取消行为掩盖。
 */
class ControlledInner implements AgentProvider {
  readonly name = 'controlled-inner';
  readonly calls: InnerCall[] = [];
  readonly cancels: TurnTicket[] = [];
  readonly detaches: TurnTicket[] = [];
  private readonly pending = new Map<string, Deferred<AgentReplyView>>();

  reply(
    userText: string,
    _image?: AgentImage,
    note?: string,
    turn?: TurnContext,
  ): Promise<AgentReplyView> {
    const answer = deferred<AgentReplyView>();
    this.pending.set(userText, answer);
    this.calls.push({ text: userText, ticket: turn?.ticket, note });
    return answer.promise;
  }

  cancelTurn(ticket?: TurnTicket): void {
    if (ticket !== undefined) this.cancels.push({ no: ticket.no, gen: ticket.gen });
  }

  detachTurn(ticket?: TurnTicket): void {
    if (ticket !== undefined) this.detaches.push({ no: ticket.no, gen: ticket.gen });
  }

  callFor(text: string): InnerCall | undefined {
    return this.calls.find((call) => call.text === text);
  }

  async waitCall(text: string): Promise<InnerCall> {
    await waitFor(() => this.callFor(text) !== undefined, `inner.reply(${JSON.stringify(text)})`);
    const call = this.callFor(text);
    assert.ok(call !== undefined);
    return call;
  }

  resolve(text: string, speech: string): void {
    const answer = this.pending.get(text);
    if (answer === undefined) return;
    this.pending.delete(text);
    answer.resolve({ text: speech, speech });
  }

  resolveAll(): void {
    const pending = [...this.pending.values()];
    this.pending.clear();
    for (const answer of pending) answer.resolve({ text: '', speech: '' });
  }
}

interface FetchCall {
  readonly text: string;
  readonly signal: AbortSignal | undefined;
  readonly held: HeldSse | null;
}

/** 一条挂起的 SSE 响应。测试只关心它有没有被 abort，不需要真的吐 token。 */
class HeldSse {
  readonly response: Response;
  private controller: ReadableStreamDefaultController<Uint8Array> | null = null;
  private settled = false;

  constructor(signal: AbortSignal | undefined) {
    const body = new ReadableStream<Uint8Array>({
      start: (controller) => { this.controller = controller; },
    });
    this.response = new Response(body, {
      status: 200,
      headers: { 'content-type': 'text/event-stream' },
    });
    if (signal?.aborted === true) {
      this.abort();
      return;
    }
    signal?.addEventListener('abort', () => { this.abort(); }, { once: true });
  }

  abort(): void {
    if (this.settled) return;
    this.settled = true;
    try {
      this.controller?.error(new Error('测试中止快车道'));
    } catch {
      // 流已经关掉：不影响断言
    }
  }
}

function sseAnswer(text: string): Response {
  const body = `data: ${JSON.stringify({ choices: [{ delta: { content: text } }] })}\n\n`
    + 'data: [DONE]\n\n';
  return new Response(body, {
    status: 200,
    headers: { 'content-type': 'text/event-stream' },
  });
}

function lastMessage(init: RequestInit | undefined): string {
  const body = typeof init?.body === 'string' ? init.body : '';
  try {
    const parsed = JSON.parse(body) as {
      messages?: Array<{ content?: unknown }>;
    };
    const content = parsed.messages?.at(-1)?.content;
    return typeof content === 'string' ? content : '';
  } catch {
    return '';
  }
}

/**
 * 可控快车道 HTTP：
 * - 负票短句 `PET_TEXT` 立刻回 `[[DELEGATE]]`（模拟“如果真进快车道，它会转交”）；
 * - 其余请求挂起，返回可观察的 `signal`。
 */
class ControlledFetch {
  readonly calls: FetchCall[] = [];
  readonly fetchImpl: typeof fetch;

  constructor() {
    this.fetchImpl = (async (
      _input: string | URL | Request,
      init?: RequestInit,
    ): Promise<Response> => {
      const text = lastMessage(init);
      const signal = init?.signal ?? undefined;
      if (text === PET_TEXT) {
        this.calls.push({ text, signal, held: null });
        return sseAnswer(DELEGATE);
      }
      const held = new HeldSse(signal);
      this.calls.push({ text, signal, held });
      return held.response;
    }) as typeof fetch;
  }

  callsFor(text: string): readonly FetchCall[] {
    return this.calls.filter((call) => call.text === text);
  }

  async waitFor(text: string): Promise<FetchCall> {
    await waitFor(() => this.callsFor(text).length > 0, `快车道请求 ${JSON.stringify(text)}`);
    const call = this.callsFor(text)[0];
    assert.ok(call !== undefined);
    return call;
  }

  /** 测试收尾：把测试自己的挂起流全部掐掉，避免留下 5 s 的超时定时器。 */
  abortAll(): void {
    for (const call of this.calls) call.held?.abort();
  }
}

// ---------------------------------------------------------------- 断言收集

/**
 * 软断言：RED 用例要一次跑完所有分支，才能同时看到“负票覆写 currentTicket”和
 * “负票取消 abort 快车道 / 走 detach”这几个独立事实。最后统一 `finish()`。
 */
class Checks {
  private readonly failures: string[] = [];

  ok(condition: boolean, message: string): void {
    if (!condition) this.failures.push(message);
  }

  equal<T>(actual: T, expected: T, message: string): void {
    if (!Object.is(actual, expected)) {
      this.failures.push(`${message}（实际 ${String(actual)}，期望 ${String(expected)}）`);
    }
  }

  hasTicket(list: readonly TurnTicket[], wanted: TurnTicket, message: string): void {
    this.ok(
      list.some((ticket) => sameTicket(ticket, wanted)),
      `${message}（实际 [${list.map(ticketText).join(', ')}]，期望包含 ${ticketText(wanted)}）`,
    );
  }

  lacksTicket(list: readonly TurnTicket[], unwanted: TurnTicket, message: string): void {
    this.ok(
      !list.some((ticket) => sameTicket(ticket, unwanted)),
      `${message}（实际 [${list.map(ticketText).join(', ')}]，不该包含 ${ticketText(unwanted)}）`,
    );
  }

  finish(): void {
    if (this.failures.length === 0) return;
    assert.fail(
      '宠物负票与正常正票的取消路由不符合约定：\n'
      + this.failures.map((failure) => `  - ${failure}`).join('\n'),
    );
  }
}

// ---------------------------------------------------------------- 夹具

function makeWrapper(
  kind: WrapperKind,
  inner: AgentProvider,
  fetchImpl: typeof fetch,
): Wrapper {
  const options = {
    inner,
    apiKey: 'test-fast-lane-key',
    fetchImpl,
    speculate: true,
    prefetch: true,
    partialSpeculate: false,
    timeoutMs: 5_000,
    totalMs: 5_000,
    log: (_line: string) => {},
  };
  return kind === 'cascade' ? new CascadeAgent(options) : new FrontedAgent(options);
}

function normalTurn(ticket: TurnTicket): TurnContext {
  return { ticket, forceDelegate: 'delegate', receiptSpoken: true };
}

function petTurn(ticket: TurnTicket): TurnContext {
  return { ticket };
}

function startNormal(agent: Wrapper): Promise<AgentReplyView> {
  const reply = agent.reply(NORMAL_TEXT, undefined, undefined, normalTurn(NORMAL_TICKET));
  // 先接住：测试断言提前失败时，在途 reply 的拒绝不能变成进程级 unhandled。
  void reply.catch(() => undefined);
  return reply;
}

interface StartedPet {
  /** 不直接返回 Promise：async 函数会把返回的 Promise 展开，测试就变成“等答复”了。 */
  readonly reply: Promise<AgentReplyView>;
}

async function startPet(
  agent: Wrapper,
  inner: ControlledInner,
): Promise<StartedPet> {
  const reply = agent.reply(PET_TEXT, undefined, undefined, petTurn(PET_TICKET));
  void reply.catch(() => undefined);
  // 负票也应该有一个 inner 入口；当前实现会先起投机 inner，再走快车道。
  await inner.waitCall(PET_TEXT);
  // 让负票的“如果进快车道”那一步真的发生（当前实现会立刻得到 [[DELEGATE]]）。
  await delay(10);
  return { reply };
}

async function cleanup(
  agent: Wrapper,
  inner: ControlledInner,
  llm: ControlledFetch,
  replies: ReadonlyArray<Promise<AgentReplyView> | undefined>,
): Promise<void> {
  inner.resolveAll();
  llm.abortAll();
  agent.dropPrefetch('测试收尾');
  await Promise.allSettled(replies.filter((reply): reply is Promise<AgentReplyView> => reply !== undefined));
}

// ---------------------------------------------------------------- RED：两条包装链

async function expectPetTicketDoesNotStealNormalTurn(kind: WrapperKind): Promise<void> {
  const inner = new ControlledInner();
  const llm = new ControlledFetch();
  const agent = makeWrapper(kind, inner, llm.fetchImpl);
  const checks = new Checks();

  let normalReply: Promise<AgentReplyView> | undefined;
  let petReply: Promise<AgentReplyView> | undefined;

  try {
    // 1. 正常正票先建立“当前轮”：它真的委派到 inner，且 `delegating` 已生效。
    normalReply = startNormal(agent);
    const normalCall = await inner.waitCall(NORMAL_TEXT);
    checks.ok(
      sameTicket(normalCall.ticket, NORMAL_TICKET),
      `正常正票必须把 ${ticketText(NORMAL_TICKET)} 交给 inner.reply（实际 ${ticketText(normalCall.ticket)}）`,
    );

    // 2. 宠物负票短句：文本本身是快车道候选，但负票必须旁路到 inner。
    const startedPet = await startPet(agent, inner);
    petReply = startedPet.reply;
    checks.ok(inner.callFor(PET_TEXT) !== undefined, '宠物负票必须旁路到 inner.reply');
    checks.equal(
      llm.callsFor(PET_TEXT).length,
      0,
      '宠物负票不得进入快车道（LLM 不应收到这张票的请求）',
    );

    // 3. 另起一条快车道请求，作为“负票取消有没有 abort 快车道”的探针。
    assert.equal(agent.prefetch(PREFETCH_TEXT), true, '预跑快车道请求应起跑');
    const prefetchCall = await llm.waitFor(PREFETCH_TEXT);
    assert.notEqual(prefetchCall.signal, undefined, '快车道请求必须带 AbortSignal');

    // 4. 取消负票：只该把同一张负票转给 inner.cancelTurn。
    agent.cancelTurn(PET_TICKET);
    await delay(0);

    checks.hasTicket(inner.cancels, PET_TICKET, 'cancelTurn(负票) 必须转发同一张票给 inner.cancelTurn');
    checks.lacksTicket(inner.detaches, PET_TICKET, 'cancelTurn(负票) 不得对负票走 detachTurn');
    checks.equal(inner.detaches.length, 0, '负票取消不得走 detach 分支（正常委派还在跑）');
    checks.equal(
      prefetchCall.signal?.aborted,
      false,
      'cancelTurn(负票) 不得 abort 快车道',
    );

    // 5. 假 inner 的 cancel 只记账、不结算：负票 reply 若被包装层自己吞掉，
    //    `cancelledTicket` 就会在这里显形。
    inner.resolve(PET_TEXT, PET_ANSWER);
    const pet = await petReply;
    checks.equal(
      pet.speech,
      PET_ANSWER,
      '负票取消不得写 cancelledTicket / 吞掉 inner 已经给出的答复',
    );

    // 6. 之后正常正票 cancel 仍按原语义生效：委派轮放手，不取消。
    agent.cancelTurn(NORMAL_TICKET);
    await delay(0);
    checks.hasTicket(
      inner.detaches,
      NORMAL_TICKET,
      '宠物负票之后，正常正票 cancel 仍须按原语义 detach 正常委派',
    );
    checks.lacksTicket(
      inner.cancels,
      NORMAL_TICKET,
      '正常正票委派轮取消应放手（detach），而不是 cancelTurn',
    );
  } finally {
    await cleanup(agent, inner, llm, [normalReply, petReply]);
  }

  checks.finish();
}

test(
  'CascadeAgent：宠物负票不覆盖正常正票，负票取消不碰快车道/不吞答复，正常正票仍可放手',
  { timeout: 10_000 },
  async () => {
    await expectPetTicketDoesNotStealNormalTurn('cascade');
  },
);

test(
  'FrontedAgent：宠物负票不覆盖正常正票，负票取消不碰快车道/不吞答复，正常正票仍可放手',
  { timeout: 10_000 },
  async () => {
    await expectPetTicketDoesNotStealNormalTurn('fronted');
  },
);

// ---------------------------------------------------------------- 正常对照

/**
 * 同一套夹具下，没有宠物负票时正常正票取消必须照旧：
 * abort 快车道 + 对委派轮 detach。这个用例当前应为绿色；它证明上面的探针
 * 不是“永远看不到 abort / 永远看不到 detach”。
 */
async function expectNormalTicketCancelStillWorks(kind: WrapperKind): Promise<void> {
  const inner = new ControlledInner();
  const llm = new ControlledFetch();
  const agent = makeWrapper(kind, inner, llm.fetchImpl);

  let normalReply: Promise<AgentReplyView> | undefined;
  try {
    normalReply = startNormal(agent);
    await inner.waitCall(NORMAL_TEXT);

    assert.equal(agent.prefetch(PREFETCH_TEXT), true, '预跑快车道请求应起跑');
    const prefetchCall = await llm.waitFor(PREFETCH_TEXT);
    assert.notEqual(prefetchCall.signal, undefined, '快车道请求必须带 AbortSignal');

    agent.cancelTurn(NORMAL_TICKET);
    await delay(0);

    assert.equal(
      prefetchCall.signal?.aborted,
      true,
      '正常正票取消必须 abort 在途的快车道请求',
    );
    assert.deepEqual(
      inner.detaches.map((ticket) => `${ticket.no}:${ticket.gen}`),
      [`${NORMAL_TICKET.no}:${NORMAL_TICKET.gen}`],
      '正常正票的委派轮取消必须放手（detachTurn 同票）',
    );
    assert.equal(inner.cancels.length, 0, '委派轮取消不该走 cancelTurn');
  } finally {
    await cleanup(agent, inner, llm, [normalReply]);
  }
}

test(
  'CascadeAgent 对照：没有宠物负票时，正常正票取消照旧 abort 快车道并放手',
  { timeout: 10_000 },
  async () => {
    await expectNormalTicketCancelStillWorks('cascade');
  },
);

test(
  'FrontedAgent 对照：没有宠物负票时，正常正票取消照旧 abort 快车道并放手',
  { timeout: 10_000 },
  async () => {
    await expectNormalTicketCancelStillWorks('fronted');
  },
);