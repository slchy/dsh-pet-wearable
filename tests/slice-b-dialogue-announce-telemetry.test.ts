import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { setImmediate } from 'node:timers/promises';
import { test, type TestContext } from 'node:test';

import { VoiceAgent, looksLikeUnbackedPromise } from '../src/agent.ts';
import { InMemoryBackgroundTaskLedgerV2 } from '../src/background-task-ledger-v2.ts';
import { asCommitSeq, asTurnGen, asTurnNo } from '../src/causal.ts';
import type { EngineEvent, FastVoiceEngine, TurnInput } from '../src/engine-contract.ts';
import type { LiveAudioLane } from '../src/engines/live-voice-engine.ts';
import { EVENTS } from '../src/events.ts';
import { awaitsReply as frontedAwaitsReply } from '../src/fronted-agent.ts';
import { blankPending, liveControls, markPhaseDone } from '../src/omni/response.ts';
import type { PendingResponse } from '../src/omni/types.ts';
import { CascadeAgent, awaitsReply as cascadeAwaitsReply } from '../src/pipelines/cascade-agent.ts';
import { LIVE_BACKEND_TASK_DIRECTIVE } from '../src/persona.ts';
import {
  LiveOrchestrator,
  decideLiveTurn,
  isSubstantivePendingFollowUp,
  type LiveOrchestratorOptions,
} from '../src/pipelines/live-orchestrator.ts';
import {
  hasAwaitingBackendReply,
  hasPendingBackendQuestion,
  initialLiveSessionState,
  reduceLiveSession,
  type LiveSessionState,
} from '../src/pipelines/live-session-store.ts';
import { silentTts, type AgentAudioAnswer, type AgentProvider, type BackgroundTaskReport } from '../src/providers.ts';
import { assemblePipelinePlan, assembleStreamingAgent } from '../src/runtime/pipeline-assembly.ts';
import type { AskResult, DshSession } from '../src/session.ts';
import type { SessionToolReceipt } from '../src/subagent-continuation.ts';
import { isActionRequest, looksLikeFollowUp, looksMemorable, routeTurn, type RouteContext } from '../src/turn-router.ts';

const ORDER_QUERY = '帮我修改收货地址';
const ORDER_QUESTION = '请提供一下订单号。';
const ORDER_NUMBER = '那个订单号是井号W8665881';
const PLAIN_COMPLETION = '收货地址已经更新。';
const VERBAL_PROMISE = '好，原煤，邮编610015，我查一下。';
const ACK_PCM = Buffer.from([1, 2, 3, 4]);
const FOREGROUND_PCM = Buffer.from([8, 7, 6, 5]);

function auditRecorder() {
  const events: Array<{ name: string; data: Record<string, unknown> }> = [];
  return {
    audit(name: string, data: Record<string, unknown>): void {
      events.push({ name, data });
    },
    dataFor(name: string): Record<string, unknown>[] {
      return events.filter((event) => event.name === name).map((event) => event.data);
    },
  };
}

function backend(speech: string, toolReceipts?: readonly SessionToolReceipt[]) {
  const calls: string[] = [];
  const agent: AgentProvider = {
    name: 'dsh',
    async reply(text) {
      calls.push(text);
      return { text: speech, speech, toolReceipts };
    },
  };
  return { agent, calls };
}

function audioAnswer(transcript: string, pcm?: Buffer): AgentAudioAnswer {
  return {
    sampleRate: 24_000,
    transcript: () => transcript,
    chunks: (async function* () {
      if (pcm !== undefined) yield pcm;
    })(),
  };
}

function liveLane(overrides: Partial<LiveAudioLane> = {}): LiveAudioLane {
  return {
    willServe: () => true,
    claim: () => audioAnswer('这就办好了。', FOREGROUND_PCM),
    discard() {},
    canSpeakBackground: () => true,
    enqueueSpeech: () => audioAnswer('好，交给后台。', ACK_PCM),
    updateDynamicContext() {},
    ...overrides,
  };
}

function turnOf(text: string, no = 1): TurnInput {
  return { text, no: asTurnNo(no), baseCommitSeq: asCommitSeq(0), startedAtMs: 0, hasImage: false };
}

async function runTurn(engine: FastVoiceEngine, text: string, no = 1): Promise<EngineEvent[]> {
  const events: EngineEvent[] = [];
  for await (const event of engine.respond(turnOf(text, no), new AbortController().signal)) {
    events.push(event);
  }
  return events;
}

function emittedPcm(events: readonly EngineEvent[]): Buffer {
  return Buffer.concat(events.flatMap((event) => event.type === 'audio' ? [event.pcm] : []));
}

function completedTask(
  state = initialLiveSessionState(),
  report: Partial<BackgroundTaskReport> = {},
  awaitingSpeech = false,
): LiveSessionState {
  return reduceLiveSession(state, {
    type: 'task.completed',
    report: { taskId: 'bg-1', query: ORDER_QUERY, source: 'tool_call', summary: ORDER_QUESTION, ...report },
    awaitingSpeech,
  }).state;
}

test('S1 动作路由只将显式对象请求作为通用动作', async (t) => {
  for (const [text, expected] of [
    ['帮我修改收货地址', true],
    ['把地址改成新地点', true],
    ['改一下我的地址', true],
    ['我想改成送到六四一室。', false],
    ['改到六四一室', false],
    ['换成发到武汉市江汉区新华路123号', false],
    ['改成寄到123号', false],
    ['电影里主角改成送到3号', false],
    ['昨天已经改成送到641室了', false],
  ] as const) {
    await t.test(text, () => assert.equal(isActionRequest(text), expected));
  }
});

test('S1 待播追问与已播待复是两种状态', async (t) => {
  for (const [delivery, summary, needsConfirm] of [
    ['pending', ORDER_QUESTION, undefined],
    ['pending', '订单号是多少？', undefined],
    ['pending', PLAIN_COMPLETION, '请确认收货地址'],
    ['awaiting_speech', ORDER_QUESTION, undefined],
    ['awaiting_speech', PLAIN_COMPLETION, '请确认收货地址'],
  ] as const) {
    await t.test(`${delivery} ${needsConfirm ?? summary}`, () => {
      const state = completedTask(undefined, { summary, needsConfirm }, delivery === 'awaiting_speech');
      assert.equal(state.tasks['bg-1']?.state, 'completed');
      assert.equal(state.tasks['bg-1']?.delivered, delivery);
      assert.equal(hasAwaitingBackendReply(state), false);
      assert.equal(hasPendingBackendQuestion(state), true);
    });
  }

  const genericQuestions = ['请说一下你的邮箱，我查一下。', '预约时间是多少。', '要改成哪一个。', '你想删哪条。'] as const;
  for (const delivery of ['pending', 'awaiting_speech'] as const) {
    for (const summary of genericQuestions) {
      await t.test(`${delivery} 通用追问 ${summary}`, () => {
        const state = completedTask(undefined, { summary }, delivery === 'awaiting_speech');
        assert.equal(hasPendingBackendQuestion(state), true);
        assert.equal(hasAwaitingBackendReply(state), false);
      });
    }
  }

  for (const delivery of ['spoken', 'interrupted', 'dropped'] as const) {
    await t.test(delivery, () => {
      const state = reduceLiveSession(completedTask(), {
        type: 'announce.settled', taskId: 'bg-1', outcome: delivery,
      }).state;
      assert.equal(state.tasks['bg-1']?.delivered, delivery);
      assert.equal(hasAwaitingBackendReply(state), delivery !== 'dropped');
      assert.equal(hasPendingBackendQuestion(state), false);
    });
  }
  for (const delivery of ['spoken', 'interrupted'] as const) {
    for (const summary of genericQuestions) {
      await t.test(`${delivery} 通用追问 ${summary}`, () => {
        const pending = completedTask(undefined, { summary });
        const state = reduceLiveSession(pending, {
          type: 'announce.settled', taskId: 'bg-1', outcome: delivery,
        }).state;
        assert.equal(hasAwaitingBackendReply(state), true);
      });
    }
  }
  await t.test('陈述完成与空白确认字段', () => {
    assert.equal(hasPendingBackendQuestion(completedTask(undefined, {
      summary: PLAIN_COMPLETION, needsConfirm: '   ',
    })), false);
  });
  await t.test('换代隔离旧追问', () => {
    const previous = completedTask();
    const next = reduceLiveSession(previous, { type: 'lane.replaced' }).state;
    assert.notEqual(next.epoch, next.tasks['bg-1']?.epoch);
    assert.equal(hasPendingBackendQuestion(next), false);
  });
});

test('S1 待播追问取当前代际更新序号最大的非静默任务', async (t) => {
  await t.test('静默记忆和 silent 投递均不覆盖追问', () => {
    const pending = completedTask();
    const withMemory = completedTask(pending, {
      taskId: 'mem-1', source: 'memory_silent', query: '记住哥怕热', summary: '已记下。',
    });
    const withSilentTool = reduceLiveSession(withMemory, {
      type: 'task.completed',
      report: { taskId: 'bg-2', source: 'tool_call', query: '记住哥怕热', summary: '已记下。' },
      silent: true,
    }).state;
    assert.equal(withSilentTool.tasks['bg-2']?.delivered, 'silent');
    assert.equal(hasPendingBackendQuestion(withMemory), true);
    assert.equal(hasPendingBackendQuestion(withSilentTool), true);
  });
  await t.test('先派发的任务晚完成时按更新序号优先', () => {
    const queued = reduceLiveSession(initialLiveSessionState(), {
      type: 'task.lifecycle', taskId: 'bg-1', source: 'tool_call', status: 'queued', query: ORDER_QUERY,
    }).state;
    const newest = completedTask(queued, { taskId: 'bg-2', summary: PLAIN_COMPLETION });
    const pending = completedTask(newest);
    assert.deepEqual(pending.taskOrder, ['bg-1', 'bg-2']);
    assert.equal(hasPendingBackendQuestion(pending), true);
  });
  await t.test('后续可播任务开始后结束上一条待播追问', () => {
    const next = reduceLiveSession(completedTask(), {
      type: 'task.lifecycle', taskId: 'bg-2', source: 'tool_call', status: 'queued', query: '查物流',
    }).state;
    assert.equal(hasPendingBackendQuestion(next), false);
    const completed = completedTask(next, { taskId: 'bg-2', summary: PLAIN_COMPLETION });
    assert.equal(hasPendingBackendQuestion(completed), false);
  });
});

test('S1 补参提供实质信息，短应声不触发待播守卫', async (t) => {
  for (const [text, expected] of [
    [ORDER_NUMBER, true],
    ['邮编是430074', true],
    ['我叫朱娜', true],
    ['我想改成送到六四一室', true],
    ['换成蓝的', true],
    ['单号', false], ['邮编', false], ['寄到', false], ['送到', false],
    ['嗯', false], ['好的', false], ['嗯，好的', false], ['嗯，对', false], ['行', false], ['谢谢', false],
    ['嗯嗯，好的，谢谢你', false], ['嗯嗯，好的，没问题', false],
  ] as const) {
    await t.test(text, () => assert.equal(isSubstantivePendingFollowUp(text), expected));
  }
});

test('S1 decideLiveTurn 对同一句补参按待播追问事实切换决策', () => {
  const facts = {
    text: ORDER_NUMBER, hasImage: false, cancelActive: false, photoHandOff: true,
    laneCanAnswer: true, willServe: true, canTryText: false, awaitingBackendReply: false,
  };
  assert.equal(decideLiveTurn({ ...facts, pendingBackendQuestion: false }), 'live_direct');
  assert.equal(decideLiveTurn({ ...facts, pendingBackendQuestion: true }), 'live_with_bg_guard');
});

test('S1/S5 Live 待播追问只守卫实质补参，并记录决策和拦截', async (t) => {
  for (const [text, guarded, alreadySpoken] of [
    [ORDER_NUMBER, true, false], ['我叫朱娜', true, false], ['嗯，好的', false, false], ['好的。', true, true],
  ] as const) {
    await t.test(text, async (t) => {
      const dsh = backend(ORDER_QUESTION);
      const reports: BackgroundTaskReport[] = [];
      const snapshots: string[] = [];
      const audit = auditRecorder();
      const host = new LiveOrchestrator({ inner: dsh.agent, audit: audit.audit });
      t.after(() => host.dispose());
      host.setTaskReporter((report) => reports.push(report));
      host.attachAudioLane(liveLane({
        updateDynamicContext: (snapshot) => { snapshots.push(snapshot); },
      }));
      const engine = host.toEngine();

      await runTurn(engine, ORDER_QUERY);
      await setImmediate();
      assert.deepEqual(dsh.calls, [ORDER_QUERY]);
      assert.equal(reports.length, 1);
      const taskId = reports[0]?.taskId;
      assert.ok(taskId !== undefined && /^task-/.test(taskId), '后台汇报必须使用账本任务 ID');
      assert.equal(reports[0]?.summary, ORDER_QUESTION);
      assert.match(snapshots.at(-1) ?? '', /状态=completed[^\n]*尚未播报[^\n]*请提供一下订单号。/u);
      if (alreadySpoken) {
        host.noteFallbackAnnounceSpoken({ taskId, speech: ORDER_QUESTION, query: ORDER_QUERY }, false);
        assert.match(snapshots.at(-1) ?? '', /状态=completed[^\n]*已口头告知/u);
      }
      const priorLaneEvents = audit.dataFor(EVENTS.agentLane).length;

      const events = await runTurn(engine, text, 2);
      await setImmediate();
      assert.deepEqual(emittedPcm(events), guarded ? ACK_PCM : FOREGROUND_PCM,
        '守卫首块拦截只允许回执音频，直答保留前台音频');
      if (guarded) {
        assert.equal(events.some((event) => event.type === 'text' && event.delta.includes('办好了')), false);
        assert.deepEqual(dsh.calls, [ORDER_QUERY, text]);
        assert.deepEqual(reports.map(({ source, query }) => ({ source, query })), [
          { source: 'early_rule', query: ORDER_QUERY }, { source: 'early_rule', query: text },
        ]);
        if (text === '我叫朱娜') assert.equal(looksMemorable(text), true);
      } else {
        assert.deepEqual(dsh.calls, [ORDER_QUERY]);
        assert.equal(reports.length, 1);
      }

      const laneEvents = audit.dataFor(EVENTS.agentLane).slice(priorLaneEvents);
      assert.equal(laneEvents.length, guarded ? 2 : 1);
      assert.partialDeepStrictEqual(laneEvents[0], {
        lane: 'live', decision: guarded ? 'live_with_bg_guard' : 'live_direct',
        awaiting_backend: alreadySpoken, pending_backend: guarded && !alreadySpoken, action: false, realtime_fact: false,
      });
      if (guarded) {
        assert.partialDeepStrictEqual(laneEvents[1], { lane: 'live', decision: 'guard_intercept', delegated: false });
      }
    });
  }
});

test('S2 liveControls 随当前回复的相位与取消标记更新', () => {
  const response = blankPending({ seq: 1, silenceMs: 0, anchor: 0, bytes: 0, flushedMs: 0 }, 'announce', 0);
  let current: PendingResponse | null = response;
  const controls: ReturnType<typeof liveControls> & Pick<AgentAudioAnswer, 'wasCancelled'> =
    liveControls(() => current);
  const wasCancelled = controls.wasCancelled;
  assert.equal(typeof wasCancelled, 'function', '车道控制必须暴露取消状态');
  assert.ok(wasCancelled);
  assert.equal(wasCancelled(), false);
  response.phase = 'live';
  assert.equal(wasCancelled(), false);
  response.phase = 'cancel_when_created';
  assert.equal(wasCancelled(), true);
  response.phase = 'cancelling';
  assert.equal(wasCancelled(), true);
  markPhaseDone(response);
  assert.equal(response.endedByCancel, true);
  assert.equal(wasCancelled(), true);
  current = blankPending(response.meta, 'announce', 1);
  markPhaseDone(current);
  assert.equal(wasCancelled(), false);
  current = null;
  assert.equal(wasCancelled(), false);
});

const NO_AUDIO = { spokenBytes: 0, interrupted: false, transcript: '' };

function announcementFixture(
  t: TestContext,
  cancelled: boolean | undefined,
  audit?: LiveOrchestratorOptions['audit'],
) {
  const ledger = new InMemoryBackgroundTaskLedgerV2();
  const outbox = ledger.outbox;
  const row = outbox.enqueue({
    atMs: 0,
    payload: { speech: PLAIN_COMPLETION },
    maxEarlyRetries: 1,
    sourceRefs: [{ taskId: 'bg-1', attemptId: 'attempt-1' }],
  });
  const item = { speech: row.payload.speech, announceId: row.announceId, taskId: 'bg-1', attemptId: 'attempt-1' };
  let queued = 0;
  const host = new LiveOrchestrator({ inner: backend('').agent, ledger, outbox, audit });
  t.after(() => host.dispose());
  host.attachAudioLane(liveLane({
    enqueueSpeech: (_prompt, meta) => {
      assert.equal(meta?.kind, 'announce');
      queued += 1;
      return {
        ...audioAnswer(''),
        ...(cancelled === undefined ? {} : { wasCancelled: () => cancelled }),
      };
    },
  }));
  return { host, item, outbox, read: () => outbox.get(row.announceId), queued: () => queued };
}

test('S2 车道在零字节时取消播报，保留原条目重排直到早段重试耗尽', async (t) => {
  const { host, item, outbox, read, queued } = announcementFixture(t, true);
  const playAudio = async () => NO_AUDIO;
  assert.equal(await host.speakBackgroundReport(item, playAudio), 'defer');
  assert.deepEqual(outbox.listPending().map(({ announceId }) => announceId), [item.announceId]);
  assert.equal(read()?.earlyInterruptCount, 1);
  assert.partialDeepStrictEqual(read()?.attempts[0]?.outcome, { kind: 'interrupted', progress: 'none' });

  assert.equal(await host.speakBackgroundReport(item, playAudio), 'spoken');
  assert.deepEqual(outbox.listPending(), []);
  assert.equal(read()?.earlyInterruptCount, 2);
  assert.equal(read()?.status, 'partially_delivered');
  assert.equal(read()?.remainingText, item.speech);

  assert.equal(await host.speakBackgroundReport(item, playAudio), 'spoken');
  assert.equal(queued(), 2);
  assert.equal(read()?.attempts.length, 2);
});

for (const cancelled of [false, undefined] as const) {
  test(`S2 零字节且车道取消标记为 ${cancelled} 时交回兜底`, async (t) => {
    const { host, item, read } = announcementFixture(t, cancelled);
    assert.equal(await host.speakBackgroundReport(item, async () => NO_AUDIO), 'fallback');
    assert.equal(read()?.status, 'pending');
    assert.equal(read()?.earlyInterruptCount, 0);
    assert.deepEqual(read()?.attempts, []);
  });
}

const CASCADE_ROUTE: RouteContext = { live: 'off', cascade: true, dshAwaiting: false, lastLane: null };
const FAST_SPEECH = '早呀。';

function cascadeFor(inner: AgentProvider, audit?: (name: string, data: Record<string, unknown>) => void) {
  const fastRequests: RequestInit[] = [];
  const agent = new CascadeAgent({
    inner, audit, apiKey: 'test-key', speculate: false, prefetch: false, hedge: 1,
    fetchImpl: async (_request, init) => {
      fastRequests.push(init ?? {});
      const delta = JSON.stringify({ choices: [{ delta: { content: FAST_SPEECH } }] });
      return new Response(`data: ${delta}\n\ndata: [DONE]\n\n`, {
        headers: { 'content-type': 'text/event-stream' },
      });
    },
  });
  return { agent, fastRequests };
}

test('S3 personaPrefix 要求查办当轮调工具并同步使用轻业务查询结果', async (t) => {
  const yml = readFileSync(new URL('../mcp/profile.cordis.yml', import.meta.url), 'utf8');
  const block = yml.match(/^ {4}personaPrefix: \|-\r?\n((?:^ {6}[^\r\n]*\r?\n|^\r?\n)+)/m)?.[1];
  assert.ok(block, '应能从 YAML 的六空格字面块读取 personaPrefix');
  const persona = block.replace(/^ {6}/gm, '').replace(/\r\n/g, '\n').trimEnd();
  assert.ok(persona.length < 3_200, `personaPrefix 长度为 ${persona.length}`);
  const workRules = persona.split('【怎么干活】')[1];
  assert.ok(workRules);

  await t.test('当轮查证或操作必须实际调用工具并拿到结果', () => {
    const rule = workRules.split(/\n\s*\n/u).find((paragraph) =>
      ['我查一下', '我看看', '我帮你改'].every((example) => paragraph.includes(example)));
    assert.ok(rule, '硬规则应列出三种空口承诺');
    assert.match(rule, /(?:不许|不得|不能|禁止|不要|严禁)[\s\S]*(?:不|没|未)(?:实际)?\s*(?:调用|调)[^。\n]*工具/u);
    assert.match(rule, /(?:必须|务必|一定要)[\s\S]*(?:当前轮|本轮|当轮|这一轮)[\s\S]*(?:调用|调)[^。\n]*工具[^。\n]*(?:结果|返回)[^。\n]*(?:回答|答复|回复)/u);
  });
  await t.test('外部查询 MCP 工具异步交给 subagent', () => {
    const policy = workRules.split(/例外[：:]/u)[0]!.replace(/[\x60]/gu, '').replace(/\*\*/gu, '');
    assert.match(policy, /(?:外部查询|外部事实|外部检索)[^。\n]*mcp__\*[^。\n]*(?:异步[^。\n]*subagent|subagent[^。\n]*异步)/iu);
    assert.match(policy, /考据/u);
    assert.match(policy, /业务(?:检索|查询)/u);
    assert.match(policy, /(?:同轮|单轮|本轮)[^。\n]*(?:独立|并发)[^。\n]*(?:多个|多项|多条)[^。\n]*subagent|(?:多个|多项|多条)[^。\n]*独立[^。\n]*(?:并发|扇出)[^。\n]*subagent/u);
    assert.match(policy, /(?:派发|返回)[^。\n]*id[^。\n]*(?:立刻|立即)[^。\n]*只输出\s*\[ASYNC\]/iu);
    const yamlExc1 = workRules.match(/^\s*1[.、]\s+([^\n]*(?:\n[ \t]+[^\n]+)*)/mu)?.[1] ?? '';
    assert.match(yamlExc1, /挂载[^。\n]*(?:MCP|mcp__\*)[^。\n]*(?:必须|务必|一律)[^。\n]*调用/iu);
    assert.match(yamlExc1, /(?:严禁|禁止|不得|不许)[^。\n]*参数记忆/u);
    const yamlExc4 = workRules.match(/^\s*4[.、]\s+([^\n]*(?:\n[ \t]+[^\n]+)*)/mu)?.[1] ?? '';
    assert.doesNotMatch(yamlExc4, /轻量[^。\n]*(?:外部|查询)|外部(?:查询|检索|接口)/u);
    for (const tool of ['end_session', 'take_photo', 'take_photo_hq', 'remember', 'search_sessions']) {
      assert.match(yamlExc4, new RegExp(`\\b${tool}\\b`, 'u'));
    }
    const directive = LIVE_BACKEND_TASK_DIRECTIVE;
    assert.match(directive, /外部查询[^。]*mcp__\*[^。]*(?:异步[^。]*subagent|subagent[^。]*异步)/u);
    assert.match(directive, /(?:多项|多个|多条)[^。]*独立[^。]*(?:并发|扇出)[^。]*subagent/u);
    assert.match(directive, /派发[^。]*id[^。]*(?:立刻|立即)[^。]*只输出\s*\[ASYNC\]/iu);
  });
  await t.test('LIVE_BACKEND_TASK_DIRECTIVE 的例外 4 仅同步设备、会话和记忆工具', () => {
    const exception = LIVE_BACKEND_TASK_DIRECTIVE.match(/例外：[\s\S]*?4[.、]\s*([\s\S]*)/u)?.[1];
    assert.ok(exception, '后台任务指令应包含第四条例外');
    assert.doesNotMatch(exception, /轻量[^。\n]*(?:外部|查询)|外部(?:查询|检索|接口)/u);
    assert.match(exception, /\bend_session\b/u);
    assert.match(exception, /\btake_photo\b/u);
    assert.match(exception, /\btake_photo_hq\b/u);
    assert.match(exception, /\bremember\b/u);
    assert.match(exception, /\bsearch_sessions\b/u);
    assert.match(exception, /主对话[\s\S]*(?:同步调用|同步调)[\s\S]*(?:直接给|直接返回)[\s\S]*结果/u);
    assert.match(LIVE_BACKEND_TASK_DIRECTIVE, /(?:禁止|不许|不得|严禁)[\s\S]*(?:空口说|只说)[\s\S]*我查一下[\s\S]*我看看[\s\S]*我帮你改[\s\S]*(?:而不调工具|不调工具|不调用工具)/u);
  });
});

test('S3 两条级联入口都把待查承诺视作 dsh 仍在等回话', async (t) => {
  for (const [name, awaitsReply] of [ ['CascadeAgent', cascadeAwaitsReply], ['FrontedAgent', frontedAwaitsReply] ] as const) {
    for (const [speech, expected] of [
      ['好，原煤，六千一百一十五那个邮编，我查一下。', true],
      ['我帮你查一下。', true],
      ['我查查。', true],
      ['我核实一下。', true],
      ['请说一下你的邮箱。', true],
      ['我帮你查到了，包裹已经签收。', false],
      ['订单号给我。', false],
      ['今天天气真不错。', false],
      ['已经帮你改好了。', false],
    ] as const) {
      await t.test(`${name} ${speech}`, () => assert.equal(awaitsReply(speech), expected));
    }
  }
});

test('S3 查办指令和短催促交给 dsh', async (t) => {
  for (const text of ['你查吧。', '去查吧', '帮我办一下']) {
    await t.test(`动作 ${text}`, () => {
      assert.equal(isActionRequest(text), true);
      assert.deepEqual(routeTurn(text, CASCADE_ROUTE), { lane: 'dsh', why: 'action' });
    });
  }
  for (const text of ['麻烦你了。', '你查吧。', '查好了吗']) {
    await t.test(`承接 ${text}`, () => {
      assert.equal(looksLikeFollowUp(text), true);
      const result = routeTurn(text, { ...CASCADE_ROUTE, lastLane: 'dsh' });
      assert.equal(result.lane, 'dsh');
      assert.ok(['stick-to-dsh', 'action'].includes(result.why), result.why);
    });
  }
  assert.equal(routeTurn('麻烦你了。', { ...CASCADE_ROUTE, lastLane: 'cascade' }).lane, 'cascade');
});

test('S3 Cascade 收到 dsh 待查承诺后让催促轮继续进 dsh', async () => {
  const dsh = backend(VERBAL_PROMISE);
  const { agent, fastRequests } = cascadeFor(dsh.agent);
  assert.equal((await agent.reply(ORDER_QUERY)).path, 'dsh');
  assert.equal((await agent.reply('嗯，麻烦你了。')).path, 'dsh');
  assert.deepEqual(dsh.calls, [ORDER_QUERY, '嗯，麻烦你了。']);
  assert.equal(fastRequests.length, 0);
});

test('S4 持久账本启动与关闭均通过统一日志记录', async (t) => {
  const main = readFileSync(new URL('../src/main.ts', import.meta.url), 'utf8');
  const startup = main.slice(main.indexOf('let taskLedger:'), main.indexOf('const outbox: AnnouncementOutbox'));
  const code = startup.replace(/\/\*[\s\S]*?\*\/|^[ \t]*\/\/[^\n]*/gm, '');
  assert.match(code, /\blet\s+taskLedger\s*:\s*BackgroundTaskLedgerV2\s*;/u);
  assert.match(code, /process\.env\[['"]MIAI_TASK_LEDGER_FILE['"]\]/u);
  await t.test('打开并恢复后写一行带真实账本数据的启动摘要', () => {
    const opening = /\b(?:const\s+)?(\w+)\s*=\s*FileBackgroundTaskLedgerV2\.open\(/u.exec(code);
    assert.ok(opening?.[1]);
    const opened = opening[1];
    const recovered = new RegExp(`\\bconst\\s+(\\w+)\\s*=\\s*${opened}\\.markRecoveredUnknown\\(\\s*${opened}\\.processEpoch\\s*\\)`, 'u').exec(code.slice(opening.index));
    assert.ok(recovered?.[1], '启动摘要需要拿到 markRecoveredUnknown 返回的恢复条目');
    const onSuccess = code.split(/\}\s*catch\b/u)[0] ?? '';
    const afterRecovery = onSuccess.slice(opening.index + recovered.index + recovered[0].length);
    const logArgument = afterRecovery.match(/\blog\s*\(([\s\S]+?)\);/u)?.[1];
    assert.ok(logArgument, '恢复完成后应经统一 log 输出');

    const localValues = [...onSuccess.matchAll(/\bconst\s+(\w+)\s*=\s*([^;]+);/gu)]
      .filter(([, name]) => name !== opened && new RegExp(`\\b${name}\\b`, 'u').test(logArgument))
      .map(([, , value]) => value);
    const formatterName = logArgument.match(/^\s*(\w+)\s*\(/u)?.[1];
    const formatter = formatterName === undefined ? '' : main.match(new RegExp(
      `^([ \\t]*)(?:export )?function ${formatterName}\\b[\\s\\S]*?^\\1\\}`, 'mu',
    ))?.[0] ?? '';
    const logged = [logArgument, ...localValues, formatter].join('\n');
    assert.match(logged, /账本/u);
    assert.doesNotMatch(logged, /\b(?:console\s*\.\s*log|Date\s*\.\s*now)\s*\(/u);
    for (const [field, read] of [
      ['路径', /\bledgerFile\b|\.file\b/u],
      ['epoch', /\.processEpoch\b/u],
      ['seq', /\.ledgerSeq\b/u],
      ['任务数', /\.list\(\s*\)\s*\.length\b/u],
      ['待播数', /\boutbox\.listPending\(\s*\)\s*\.length\b/u],
      ['恢复数', new RegExp(`\\b${recovered[1]}\\.length\\b`, 'u')],
    ] as const) {
      assert.match(logged, read, `启动摘要应使用实际${field}`);
    }
  });
  await t.test('显式关闭时写账本关闭说明', () => {
    assert.match(code, /\belse\s*\{\s*taskLedger\s*=\s*new\s+InMemoryBackgroundTaskLedgerV2\s*\(\s*\)\s*;\s*log\s*\(\s*`账本\s+内存模式（MIAI_TASK_LEDGER_FILE=""，不写盘、不拿锁，epoch=\$\{taskLedger\.processEpoch\}）`\s*\)\s*;/u);
  });
  await t.test('账本启停段不绕过日志出口或读取墙钟', () => {
    assert.doesNotMatch(code, /\b(?:console\s*\.\s*log|Date\s*\.\s*now)\s*\(/u);
  });
});

test('S5 Cascade 记录 dsh 与快车道的路由理由和决策输入', async (t) => {
  for (const [why, lane, text, previous, forced] of [
    ['action', 'dsh', ORDER_QUERY, false, false],
    ['dsh-awaiting', 'dsh', '好的。', true, false],
    ['force:task', 'dsh', '早呀。', false, true],
    ['cascade-only', 'cascade', '早呀。', false, false],
  ] as const) {
    await t.test(why, async () => {
      const audit = auditRecorder();
      const dsh = backend(ORDER_QUESTION);
      const { agent, fastRequests } = cascadeFor(dsh.agent, audit.audit);
      if (previous) assert.equal((await agent.reply(ORDER_QUERY)).path, 'dsh');
      const before = audit.dataFor(EVENTS.agentLane).length;
      const turn = forced ? { ticket: { no: asTurnNo(1), gen: asTurnGen(1) }, forceDelegate: 'task' as const } : undefined;
      const reply = await agent.reply(text, undefined, undefined, turn);
      assert.equal(reply.path, lane === 'dsh' ? 'dsh' : 'fast');
      assert.equal(fastRequests.length, lane === 'dsh' ? 0 : 1);
      const rows = audit.dataFor(EVENTS.agentLane).slice(before);
      assert.equal(rows.length, 1);
      assert.partialDeepStrictEqual(rows[0], { lane, why, awaiting: previous, last_lane: previous ? 'dsh' : null });
    });
  }
});

test('S5 Live 生产装配把 audit 接到前台决策与守卫拦截', async (t) => {
  const audit = auditRecorder();
  const env = { VOICE_PIPELINE: 'live', LIVE_API_KEY: 'test-key' };
  const pipeline = assembleStreamingAgent({
    plan: assemblePipelinePlan(env, { sttName: 'qwen-realtime' }),
    env,
    dshAgent: backend(PLAIN_COMPLETION).agent,
    tts: silentTts(24_000),
    activity: { inflight: 0, last: 0 },
    memory: () => '', taskStatus: () => '', speculate: false, refineAsr: null,
    log: () => {}, audit: audit.audit,
  });
  t.after(pipeline.dispose);
  const engine = pipeline.engine;
  assert.ok(engine);
  assert.ok(pipeline.agent.attachAudioLane);
  pipeline.agent.attachAudioLane(liveLane());

  for (const [no, text, action, realtime] of [
    [1, ORDER_QUERY, true, false], [2, '武汉今天会下雨吗？', false, true],
  ] as const) {
    await t.test(text, async () => {
      const before = audit.dataFor(EVENTS.agentLane).length;
      assert.deepEqual(emittedPcm(await runTurn(engine, text, no)), ACK_PCM);
      const rows = audit.dataFor(EVENTS.agentLane).slice(before);
      assert.equal(rows.length, 2);
      assert.partialDeepStrictEqual(rows[0], {
        lane: 'live', decision: 'live_with_bg_guard', awaiting_backend: false,
        pending_backend: false, action, realtime_fact: realtime,
      });
      assert.partialDeepStrictEqual(rows[1], { lane: 'live', decision: 'guard_intercept', delegated: false });
    });
  }
});

test('S6 播报结算使用稳定的档案事件名', () => {
  assert.equal(EVENTS.announceOutcome, 'announce.outcome');
});

test('S6 播报结算落档每种出声、重排、兜底和终态跳过结果', async (t) => {
  for (const [outcome, cancelled, playback, result] of [
    ['spoken', false, { spokenBytes: 4_800, interrupted: false, transcript: PLAIN_COMPLETION }, 'spoken'],
    ['defer_cancelled', true, NO_AUDIO, 'defer'],
    ['defer_interrupted', false, { spokenBytes: 0, interrupted: true, transcript: '' }, 'defer'],
    ['fallback_zero_bytes', false, NO_AUDIO, 'fallback'],
    ['interrupted_settled', false, {
      spokenBytes: 28_800, interrupted: true, transcript: '收货地址', spokenMs: 600, totalMs: 1_000,
    }, 'spoken'],
    ['skipped_terminal', undefined, NO_AUDIO, 'spoken'],
  ] as const) {
    await t.test(outcome, async (t) => {
      const audit = auditRecorder();
      const { host, outbox, item, queued } = announcementFixture(t, cancelled, audit.audit);
      const terminal = outcome === 'skipped_terminal';
      if (terminal) outbox.recordAttempt(item.announceId, { kind: 'spoken' }, 1);

      const actual = await host.speakBackgroundReport(item, async () => playback);
      assert.equal(queued(), terminal ? 0 : 1);
      const rows = audit.dataFor(EVENTS.announceOutcome);
      assert.equal(rows.length, 1);
      assert.partialDeepStrictEqual(rows[0], {
        task_id: item.taskId, announce_id: item.announceId, outcome, spoken_bytes: playback.spokenBytes,
        interrupted: playback.interrupted || cancelled === true, cancelled_by_lane: cancelled === true,
      });
      assert.equal(actual, result);
    });
  }
});

test('S6 audit 抛错后播报仍正常返回并结算 Outbox', async (t) => {
  const names: string[] = [];
  const { host, item, read } = announcementFixture(t, false, (name) => {
    names.push(name);
    throw new Error('档案写入失败');
  });
  const result = await host.speakBackgroundReport(item, async () => ({
    spokenBytes: 4_800, interrupted: false, transcript: item.speech,
  }));
  assert.equal(result, 'spoken');
  assert.equal(read()?.status, 'delivered');
  assert.deepEqual(names, [EVENTS.announceOutcome]);
});

const TOOL_RECEIPTS = [
  { callId: 'tool-1', name: 'mcp__orders__find', resultObserved: true },
  { callId: 'tool-2', name: 'mcp__orders__update_address', resultObserved: true },
] as const satisfies readonly SessionToolReceipt[];

test('S7 空工具口头承诺只匹配零调用的待查或已办陈述', async (t) => {
  for (const [speech, tools, expected] of [
    [VERBAL_PROMISE, 0, true], ['已经帮你把地址改好了。', 0, true],
    ['我看看。', 0, true], ['我帮你改。', 0, true],
    ['订单号给我，我查一下。', 0, true],
    [VERBAL_PROMISE, 2, false], ['已经帮你把地址改好了。', 1, false],
    ['请说一下你的邮箱，我查一下。', 0, false],
    ['请把订单号告诉我？', 0, false], ['我查一下之前，请提供邮箱？', 0, false],
    ['我查一下之前，请提供邮箱', 0, false], ['我查一下可以吗', 0, false],
    ['今天天气不错。', 0, false],
  ] as const) {
    await t.test(`${tools} 次调用 ${speech}`, () => assert.equal(looksLikeUnbackedPromise(speech, tools), expected));
  }
});

test('S7 dsh provider 的真实 reply 保留工具回执并记录工具使用和空口承诺', async (t) => {
  for (const receipts of [TOOL_RECEIPTS, []] as const) {
    await t.test(`工具回执 ${receipts.length} 条`, async () => {
      const logs: string[] = [];
      const session: Pick<DshSession, 'ask' | 'onAnnounce'> = {
        onAnnounce: null,
        async ask(): Promise<AskResult> {
          return { text: VERBAL_PROMISE, sessionId: 'test-session', durationMs: 25, resumed: true, usage: null, toolReceipts: receipts };
        },
      };
      const agent: AgentProvider = new VoiceAgent(session as DshSession, (line) => logs.push(line));
      const reply = await agent.reply(ORDER_QUERY);
      assert.deepEqual(reply.toolReceipts, receipts);
      const summary = logs.find((line) => new RegExp(`\\btools=${receipts.length}\\b`, 'u').test(line));
      assert.ok(summary, `缺少工具调用计数，收到 ${JSON.stringify(logs)}`);
      for (const receipt of receipts) assert.ok(summary.includes(receipt.name), receipt.name);
      assert.equal(logs.some((line) => line.includes('空工具口头承诺')), receipts.length === 0);
    });
  }
});

test('S7 Cascade dsh 委派结束时记录工具计数、名称与承诺判据', async (t) => {
  for (const [speech, receipts, expectedWarning] of [
    [VERBAL_PROMISE, TOOL_RECEIPTS, false], [VERBAL_PROMISE, [], true], [PLAIN_COMPLETION, undefined, false],
  ] as const) {
    await t.test(`${receipts?.length ?? '无字段'} 条回执 ${speech}`, async () => {
      const audit = auditRecorder();
      const dsh = backend(speech, receipts);
      const { agent } = cascadeFor(dsh.agent, audit.audit);
      const reply = await agent.reply(ORDER_QUERY);
      assert.equal(reply.path, 'dsh');
      assert.deepEqual(dsh.calls, [ORDER_QUERY]);
      const rows = audit.dataFor(EVENTS.agentDone).filter((row) => row.kind === 'dsh');
      assert.equal(rows.length, 1);
      const row = rows[0];
      assert.partialDeepStrictEqual(row, {
        kind: 'dsh', ok: true, tool_calls: receipts?.length ?? 0, tool_names: receipts?.map(({ name }) => name) ?? [],
        verbal_promise_no_tool: expectedWarning,
      });
      assert.ok(typeof row?.ms === 'number' && Number.isFinite(row.ms) && row.ms >= 0);
    });
  }
});
