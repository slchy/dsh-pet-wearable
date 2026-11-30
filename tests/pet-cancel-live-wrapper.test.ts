/**
 * 宠物负号票据在 `LiveOrchestrator` 包装层上的两条边界。
 *
 * 宠物环自己铸票 `{ no: < 0, gen: 0 }`（`voice/connection.ts` 的 `petTicketNo`），
 * 正常对话永远铸不出这个坐标。它借 `AgentProvider.reply()` 的文本入口和
 * `cancelTurn()` 的取消入口，但这两条入口在 Pure Live 下本来是给用户前台轮用的：
 *
 * 1. `reply()` 先看 `isCancelRequest`，命中且有后台任务时会直接吞成“不查了”；
 *    宠物提示词一旦被这样吞掉，`inner.reply` 根本收不到，原票也丢了。
 * 2. `cancelTurn()` 只看 `foregroundActive` / `activeForegroundTicket`，而宠物
 *    compose 的 abort 发生在用户开口之前，此时 `foregroundActive` 为假；负票
 *    取消被整颗吞掉，`DshSession` 队列里的宠物请求只能继续排到队首。
 *
 * 所以负票必须在两条入口上都先于前台语义分流：reply 原票直达 `inner.reply`，
 * cancel 原票直达 `inner.cancelTurn`。正票的前台取消语义（只认当前票据、轮末
 * 后不透传）不能被这次分流改写。
 *
 * 用真实 `LiveOrchestrator` + 可记录/可挂起的 inner + 真实 `BackgroundTaskBus`
 * + 假车道走完整入口；不碰 `VoiceConnection` 夹具，也不做源码 grep。
 *
 * 当前生产实现应有两处 RED：负票 cancel 被 `foregroundActive` 闸吞掉（主 RED），
 * 负票 reply 的取消词仍先被 `isCancelRequest` 截走。真实宠物提示词原票直达、
 * 不认领前台车道，以及正票前台取消对照都应保持 GREEN。
 */
import assert from 'node:assert/strict';
import { test } from 'node:test';

import { asCommitSeq, asTurnGen, asTurnNo, nextTurnNo } from '../src/causal.ts';
import type { EngineEvent, TurnInput } from '../src/engine-contract.ts';
import type { LiveAudioLane } from '../src/engines/live-voice-engine.ts';
import type { TurnTicket } from '../src/kernel.ts';
import { LiveOrchestrator } from '../src/pipelines/live-orchestrator.ts';
import type {
  AgentAudioAnswer,
  AgentImage,
  AgentProvider,
  AgentReplyView,
  TurnContext,
} from '../src/providers.ts';
import { isCancelRequest } from '../src/turn-router.ts';

const PET_TICKET: TurnTicket = { no: asTurnNo(-1), gen: asTurnGen(0) };
const BUS_QUERY = '查一下明天天气';
const PET_TEXT = '别查了';
const PET_PROMPT = '（系统提示，不是用户说的话：用户刚把眼镜戴回来，主动打个招呼。）';

/** 测试桩边界：数字坐标只在这里换成品牌类型。 */
function turnTicket(no: number, gen: number): TurnTicket {
  return { no: asTurnNo(no), gen: asTurnGen(gen) };
}

interface ReplyCall {
  readonly text: string;
  readonly image: AgentImage | undefined;
  readonly note: string | undefined;
  readonly turn: TurnContext | undefined;
}

/**
 * 最小可观察 inner：记录每次 reply/cancelTurn，并按需挂起 reply。
 * 挂起只用于让前台轮或总线任务保持“在跑”，由测试显式放行。
 */
class ControlledInner implements AgentProvider {
  readonly name = 'controlled-inner';
  readonly replies: ReplyCall[] = [];
  readonly cancels: Array<TurnTicket | undefined> = [];
  hold = false;
  private readonly held: Array<(view: AgentReplyView) => void> = [];

  reply(
    text: string,
    image?: AgentImage,
    note?: string,
    turn?: TurnContext,
  ): Promise<AgentReplyView> {
    this.replies.push({ text, image, note, turn });
    if (!this.hold) {
      return Promise.resolve(this.view(text));
    }
    return new Promise((resolve) => {
      this.held.push(resolve);
    });
  }

  cancelTurn(ticket?: TurnTicket): void {
    this.cancels.push(ticket);
  }

  release(view: AgentReplyView = { text: '已释放', speech: '已释放', path: 'dsh' }): void {
    for (const resolve of this.held.splice(0)) resolve(view);
  }

  private view(text: string): AgentReplyView {
    return { text: `inner:${text}`, speech: `inner:${text}`, path: 'dsh' };
  }
}

interface FakeLane extends LiveAudioLane {
  claims: number;
  discards: number;
  speechPrompts: string[];
}

interface FakeLaneOptions {
  readonly healthy: boolean;
  readonly claim?: () => AgentAudioAnswer | null;
  readonly speech?: () => AgentAudioAnswer | null;
}

function emptyAnswer(): AgentAudioAnswer {
  return {
    sampleRate: 24_000,
    transcript: () => '',
    chunks: (async function* iterate() {
      // 零音频：只用来让 omni 的 ack 路径立刻收尾。
    })(),
  };
}

function delegatingAnswer(): AgentAudioAnswer {
  return {
    sampleRate: 24_000,
    transcript: () => '',
    delegateReason: () => 'task',
    delegateText: () => BUS_QUERY,
    chunks: (async function* iterate() {
      // tool_call 轮可以没有音频；编排器只认 delegateReason。
    })(),
  };
}

/**
 * 假车道：quiet 档（`healthy: false`）让 `respond()` 走同步兜底；
 * delegating 档让真实总线收到一条可汇报任务，用来验证 reply 的取消词分支。
 */
function fakeLane(options: FakeLaneOptions): FakeLane {
  const lane: FakeLane = {
    claims: 0,
    discards: 0,
    speechPrompts: [],
    willServe: () => options.healthy,
    claim: () => {
      lane.claims += 1;
      return options.claim?.() ?? null;
    },
    discard: () => {
      lane.discards += 1;
    },
    canAnswerText: () => false,
    answerFromText: () => null,
    canSpeakBackground: () => options.healthy,
    enqueueSpeech: (prompt) => {
      lane.speechPrompts.push(prompt);
      return options.speech?.() ?? emptyAnswer();
    },
  };
  return lane;
}

function turnOf(text: string, ticket?: TurnTicket): TurnInput {
  return {
    text,
    no: ticket?.no ?? asTurnNo(1),
    baseCommitSeq: asCommitSeq(0),
    startedAtMs: 0,
    hasImage: false,
    ...(ticket === undefined ? {} : { ticket }),
  };
}

async function collect(source: AsyncIterable<EngineEvent>): Promise<EngineEvent[]> {
  const events: EngineEvent[] = [];
  for await (const event of source) events.push(event);
  return events;
}

function settle(): Promise<void> {
  return new Promise((resolve) => {
    setImmediate(resolve);
  });
}

async function until(check: () => boolean, what: string, timeoutMs = 2_000): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    if (check()) return;
    await new Promise((resolve) => {
      setTimeout(resolve, 5);
    });
  }
  assert.fail(`等不到 ${what}（${timeoutMs} ms）`);
}

function assertSameTicket(actual: TurnTicket | undefined, expected: TurnTicket, what: string): void {
  assert.ok(actual !== undefined, `${what}：没有收到票据`);
  assert.equal(actual.no, expected.no, `${what}：轮次号被改写`);
  assert.equal(actual.gen, expected.gen, `${what}：代次被改写`);
}

test('宠物负票 cancelTurn 在 foregroundActive=false 时也直达 inner.cancelTurn，正票无前台仍被闸住', () => {
  const inner = new ControlledInner();
  const host = new LiveOrchestrator({ inner, log: () => {} });
  // 挂一条不服务的假车道：证明本用例根本不依赖前台轮/车道状态。
  host.attachAudioLane(fakeLane({ healthy: false }));
  try {
    host.cancelTurn(PET_TICKET);

    assert.equal(inner.cancels.length, 1, '负票取消必须落到 inner.cancelTurn，不能被 foregroundActive 吞掉');
    assertSameTicket(inner.cancels[0], PET_TICKET, '负票取消');

    // 正票在没有前台轮时仍应被闸住：负票分流不能顺手放宽正票语义。
    host.cancelTurn(turnTicket(1, 0));
    host.cancelTurn(turnTicket(9, 2));
    assert.equal(inner.cancels.length, 1, '没有前台轮时，正票取消不得透传');
  } finally {
    host.dispose();
  }
});

test('宠物负票 reply 原票直达 inner.reply：后台任务在跑也不改道，正票取消词仍走原语义', async () => {
  const inner = new ControlledInner();
  inner.hold = true;
  const lane = fakeLane({ healthy: true, claim: delegatingAnswer, speech: emptyAnswer });
  const host = new LiveOrchestrator({ inner, log: () => {} });
  host.attachAudioLane(lane);
  let response: Promise<EngineEvent[]> | undefined;
  try {
    response = collect(host.toEngine().respond(
      turnOf(BUS_QUERY, turnTicket(1, 0)),
      new AbortController().signal,
    ));
    await response;

    // 真实总线已经认领了这条 tool_call，inner.reply 被挂起 => hasActiveReportable() 为真。
    await until(
      () => inner.replies.some((call) => call.text === BUS_QUERY),
      '后台总线任务开始执行',
    );
    const busCall = inner.replies.find((call) => call.text === BUS_QUERY);
    assert.ok(busCall !== undefined, '后台任务应调用 inner.reply');
    assert.equal(busCall.turn, undefined, '总线后台轮本来就不带 TurnContext');

    // 真实宠物提示词不在取消词域里；负票必须原票直达，不能被后台活跃状态改道。
    assert.equal(
      isCancelRequest(PET_PROMPT),
      false,
      '真实宠物提示词不应命中取消判定',
    );

    // 之后的宠物 reply 要立刻返回；只有前面那条总线任务继续挂起。
    inner.hold = false;
    const image: AgentImage = { mimeType: 'image/jpeg', data: 'AA==' };
    const note = '宠物环注记';
    const petTurn: TurnContext = { ticket: PET_TICKET };
    const reply = await host.reply(PET_PROMPT, image, note, petTurn);

    const petCalls = inner.replies.filter((call) => call.text === PET_PROMPT);
    assert.equal(petCalls.length, 1, '负票 reply 必须直达 inner.reply');
    const petCall = petCalls[0];
    assert.ok(petCall !== undefined);
    assertSameTicket(petCall.turn?.ticket, PET_TICKET, '负票 reply');
    assert.equal(petCall.note, note, '注记必须原样带到 inner');
    assert.deepEqual(petCall.image, image, '图片必须原样带到 inner');
    assert.equal(reply.text, `inner:${PET_PROMPT}`, '必须返回 inner 的答复，而不是本地 CANCEL_LINE');
    assert.equal(inner.cancels.length, 0, '负票 reply 不得取消在跑的后台任务');

    // 正票 + 取消词仍走原有前台取消语义：不直达 inner.reply，并终止后台轮。
    assert.equal(isCancelRequest(PET_TEXT), true, '正票对照必须真的命中取消判定');
    const positive = await host.reply(PET_TEXT, undefined, undefined, { ticket: turnTicket(7, 0) });
    assert.equal(positive.text, '好，不查了。', '正票的「别查了」仍应由前台取消分支应答');
    assert.equal(
      inner.replies.filter((call) => call.text === PET_TEXT).length,
      0,
      '正票取消词不得直达 inner.reply',
    );
    assert.equal(inner.cancels.length, 1, '正票取消在跑的后台任务仍应走 cancelRunning');
    assert.equal(inner.cancels[0], undefined, 'cancelRunning 不带票据，保持既有语义');
  } finally {
    inner.hold = false;
    inner.release();
    await (response ?? Promise.resolve());
    await settle();
    host.dispose();
  }
});

test('宠物负票 reply 的取消词旁路：后台任务在跑时也不得被 isCancelRequest 吞成 CANCEL_LINE', async () => {
  const inner = new ControlledInner();
  inner.hold = true;
  const lane = fakeLane({ healthy: true, claim: delegatingAnswer, speech: emptyAnswer });
  const host = new LiveOrchestrator({ inner, log: () => {} });
  host.attachAudioLane(lane);
  let response: Promise<EngineEvent[]> | undefined;
  try {
    response = collect(host.toEngine().respond(
      turnOf(BUS_QUERY, turnTicket(1, 0)),
      new AbortController().signal,
    ));
    await response;
    await until(
      () => inner.replies.some((call) => call.text === BUS_QUERY),
      '后台总线任务开始执行',
    );
    assert.equal(isCancelRequest(PET_TEXT), true, '负票 reply 必须面对真正的取消词毒丸');

    inner.hold = false;
    const reply = await host.reply(PET_TEXT, undefined, '宠物环注记', { ticket: PET_TICKET });

    const petCalls = inner.replies.filter((call) => call.text === PET_TEXT);
    assert.equal(
      petCalls.length,
      1,
      '负票 reply 必须先于 isCancelRequest 直达 inner.reply，不能被吞成 CANCEL_LINE',
    );
    assertSameTicket(petCalls[0]?.turn?.ticket, PET_TICKET, '负票取消词 reply');
    assert.equal(reply.text, `inner:${PET_TEXT}`, '必须返回 inner 的答复');
    assert.equal(inner.cancels.length, 0, '负票 reply 不得取消在跑的后台任务');
  } finally {
    inner.hold = false;
    inner.release();
    await (response ?? Promise.resolve());
    await settle();
    host.dispose();
  }
});

test('宠物负票 reply 不经过前台车道：不 claim、不 discard、不投总线', async () => {
  const inner = new ControlledInner();
  const lane = fakeLane({ healthy: true });
  const host = new LiveOrchestrator({ inner, log: () => {} });
  host.attachAudioLane(lane);
  try {
    const reply = await host.reply(PET_PROMPT, undefined, '注记', { ticket: PET_TICKET });

    assert.equal(inner.replies.length, 1, '负票 reply 必须由 inner 应答');
    assertSameTicket(inner.replies[0]?.turn?.ticket, PET_TICKET, '负票 reply');
    assert.equal(reply.text, `inner:${PET_PROMPT}`);
    assert.equal(lane.claims, 0, '负票 reply 不得走前台封段认领');
    assert.equal(lane.discards, 0, '负票 reply 不得丢弃前台车道');
    assert.deepEqual(lane.speechPrompts, [], '负票 reply 不得改走 omni 应声');
  } finally {
    host.dispose();
  }
});

test('正票前台取消只认当前票据，前台轮结束后不再透传', async () => {
  const inner = new ControlledInner();
  inner.hold = true;
  const lane = fakeLane({ healthy: false });
  const host = new LiveOrchestrator({ inner, log: () => {} });
  host.attachAudioLane(lane);
  const ticket: TurnTicket = turnTicket(4, 2);
  let running: Promise<EngineEvent[]> | undefined;
  try {
    running = collect(host.toEngine().respond(
      turnOf('正常前台轮', ticket),
      new AbortController().signal,
    ));
    await until(
      () => inner.replies.some((call) => call.text === '正常前台轮'),
      '前台同步兜底开始等待 inner',
    );
    assert.equal(inner.cancels.length, 0);

    host.cancelTurn(turnTicket(ticket.no, ticket.gen - 1));
    host.cancelTurn(turnTicket(nextTurnNo(ticket.no), ticket.gen));
    assert.equal(inner.cancels.length, 0, '票据对不上时不得取消前台轮');

    host.cancelTurn(ticket);
    assert.equal(inner.cancels.length, 1, '同一张正票要能取消当前前台轮');
    assertSameTicket(inner.cancels[0], ticket, '正票前台取消');

    inner.release();
    await running;
    host.cancelTurn(ticket);
    assert.equal(inner.cancels.length, 1, '前台轮结束后的迟到正票取消不得透传');
  } finally {
    inner.hold = false;
    inner.release();
    await (running ?? Promise.resolve());
    await settle();
    host.dispose();
  }
});