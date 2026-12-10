import assert from 'node:assert/strict';
import { test, type TestContext } from 'node:test';

import {
  BackgroundTaskBus,
  DEFAULT_NATIVE_SPEECH_FALLBACK_MS,
} from '../src/background-task-bus.ts';
import { InMemoryBackgroundTaskLedgerV2 } from '../src/background-task-ledger-v2.ts';
import { LIVE_BACKEND_TASK_DIRECTIVE } from '../src/persona.ts';
import { VirtualClock } from '../src/pet/sim/clock.ts';
import { TurnRouter } from '../src/session/turn-router.ts';
import {
  classifySessionFrame,
  type SessionSubagentFinishedFrame,
} from '../src/session/types.ts';

const PARENT_SESSION = 's4-parent-session';
const CHILD_SESSION = 's4-child-session';
const QUERY = '请核对三项资料并汇总';
const GENERATION = 4;
const TURN = 2;

function finishedFrame(params: Record<string, unknown>): SessionSubagentFinishedFrame {
  const frame = classifySessionFrame({ method: 'subagent.finished', params });
  assert.ok(frame !== null && frame.kind === 'subagent_finished');
  return frame;
}

function makeBus(t: TestContext) {
  const ledger = new InMemoryBackgroundTaskLedgerV2();
  const clock = new VirtualClock();
  const reports: Array<{ readonly summary: string }> = [];
  const bus = new BackgroundTaskBus({
    ledger,
    clock,
    runner: { execute: async () => ({ text: '' }) },
    onReport: (report) => reports.push(report),
  });
  t.after(() => bus.dispose());
  return { ledger, clock, bus, reports };
}

function adoptTarget(bus: BackgroundTaskBus, targetId: string): void {
  const handle = bus.adoptDispatched(
    { query: QUERY, source: 'tool_call' },
    {
      asyncTargetId: targetId,
      asyncChildId: targetId,
      asyncKind: 'continuable_subagent',
    },
  );
  assert.ok(handle.attemptId);
}

function progressMeta(targetId: string, noticeId: string) {
  return {
    targetId,
    sourceKind: 'agent-message' as const,
    noticeId,
    isProgress: true,
    evidences: [{
      targetId,
      kind: 'continuable_subagent' as const,
      sourceKind: 'agent-message' as const,
      noticeId,
      isProgress: true,
    }],
  };
}

function settledMeta(targetId: string, noticeId: string) {
  return {
    targetId,
    sourceKind: 'subagent-settled' as const,
    noticeId,
    isProgress: false,
    status: 'completed' as const,
    evidences: [{
      targetId,
      kind: 'continuable_subagent' as const,
      sourceKind: 'subagent-settled' as const,
      noticeId,
      isProgress: false,
      status: 'completed' as const,
    }],
  };
}

function cacheProgress(bus: BackgroundTaskBus, targetId: string, text: string): void {
  bus.ingestExternalAnnouncement(
    text,
    undefined,
    QUERY,
    targetId,
    progressMeta(targetId, `progress-${targetId}`),
  );
}

function openSpontaneousTurn(router: TurnRouter): void {
  router.consumeStatus('running', PARENT_SESSION, PARENT_SESSION);
  router.observeTurnBoundary(
    { type: 'turn/start', data: { turn: TURN } },
    PARENT_SESSION,
    PARENT_SESSION,
    true,
    GENERATION,
  );
  router.observeAnnouncementSource(
    { type: 'turn/start', data: { turn: TURN } },
    PARENT_SESSION,
    PARENT_SESSION,
    GENERATION,
  );
}

function exceptionOf(rules: string, number: 1 | 2 | 4): string {
  const normalized = rules.replace(/[\x60]/gu, '').replace(/\*\*/gu, '').replace(/\s+/gu, ' ');
  const exceptionsAt = normalized.indexOf('例外');
  assert.notEqual(exceptionsAt, -1, '必须明确列出异步执行例外');
  const exceptions = normalized.slice(exceptionsAt);
  const numberedException = number + '.';
  const start = exceptions.indexOf(numberedException);
  assert.notEqual(start, -1, `必须明确写出例外 ${number}`);
  const bodyStart = start + numberedException.length;
  const body = exceptions.slice(bodyStart);
  const next = body.search(/(?:[;；。]\s*[1-4][.、]\s|(?:不许|禁止|严禁|不得)只说)/u);
  return (next < 0 ? body : body.slice(0, next)).trim();
}

test('S4-1 subagent.finished preserves a string lastAssistantMessage', () => {
  const direct = finishedFrame({
    parentSessionId: PARENT_SESSION,
    childSessionId: CHILD_SESSION,
    lastAssistantMessage: '单项查询已完成。',
  });
  assert.equal(direct.lastAssistantMessage, '单项查询已完成。');
});

test('S4-1 subagent.finished joins non-empty text blocks with line breaks', () => {
  const blocks = finishedFrame({
    parentSessionId: PARENT_SESSION,
    childSessionId: CHILD_SESSION,
    lastAssistantMessage: [
      { type: 'text', text: '第一项已核验。' },
      { type: 'image', text: '不应混入汇总' },
      { type: 'text', text: '' },
      { type: 'text', text: '第二项已核验。' },
    ],
  });
  assert.equal(blocks.lastAssistantMessage, '第一项已核验。\n第二项已核验。');
});

test('S4-1 subagent.finished reads text blocks from a nested assistant message', () => {
  const nested = finishedFrame({
    parentSessionId: PARENT_SESSION,
    childSessionId: CHILD_SESSION,
    lastAssistantMessage: {
      role: 'assistant',
      content: [
        { type: 'text', text: '甲项结论。' },
        { type: 'text', text: '乙项结论。' },
      ],
    },
  });
  assert.equal(nested.lastAssistantMessage, '甲项结论。\n乙项结论。');
});

test('S4-1 subagent.finished reads a nested text property', () => {
  const textObject = finishedFrame({
    parentSessionId: PARENT_SESSION,
    childSessionId: CHILD_SESSION,
    lastAssistantMessage: { text: '对象文本结论。' },
  });
  assert.equal(textObject.lastAssistantMessage, '对象文本结论。');
});

test('S4-1 a fuller summary wins over a brief last assistant message', () => {
  const brief = '第一项已核验。';
  const complete = '第一项已核验。\n第二项与第三项也已核验，结论及来源均已整理。';

  assert.equal(finishedFrame({
    parentSessionId: PARENT_SESSION,
    childSessionId: CHILD_SESSION,
    lastAssistantMessage: brief,
    summary: complete,
  }).lastAssistantMessage, complete);
});

test('S4-1 a fuller result wins over a brief last assistant message', () => {
  const brief = '第一项已核验。';
  const complete = '第一项已核验。\n第二项与第三项也已核验，结论及来源均已整理。';
  assert.equal(finishedFrame({
    parentSessionId: PARENT_SESSION,
    childSessionId: CHILD_SESSION,
    lastAssistantMessage: brief,
    result: complete,
  }).lastAssistantMessage, complete);
});

test('S4-1 summary supplies the message when lastAssistantMessage is absent', () => {
  const complete = '三项核验结论与来源均已整理。';
  assert.equal(finishedFrame({
    parentSessionId: PARENT_SESSION,
    childSessionId: CHILD_SESSION,
    summary: complete,
  }).lastAssistantMessage, complete);
});

test('S4-1 result supplies the message when lastAssistantMessage is absent', () => {
  const complete = '三项核验结论与来源均已整理。';
  assert.equal(finishedFrame({
    parentSessionId: PARENT_SESSION,
    childSessionId: CHILD_SESSION,
    result: complete,
  }).lastAssistantMessage, complete);
});

test('S4-1 a shorter summary contained in the message does not replace it', () => {
  const brief = '第一项已核验。';
  const complete = '第一项已核验。\n第二项与第三项也已核验，结论及来源均已整理。';
  assert.equal(finishedFrame({
    parentSessionId: PARENT_SESSION,
    childSessionId: CHILD_SESSION,
    lastAssistantMessage: complete,
    summary: brief,
  }).lastAssistantMessage, complete, '较短且已包含于消息中的摘要不得覆盖完整消息');
});

test('S4-2 completed native fallback speaks a complete multi-item detail over short cached progress', async (t) => {
  const { ledger, clock, bus, reports } = makeBus(t);
  const targetId = 's4-full-detail';
  const shortProgress = '正在核对第三项进度';
  adoptTarget(bus, targetId);
  cacheProgress(bus, targetId, shortProgress);

  const detail = '第一项：型号与发布日期均已核验。\n第二项：官方价格和适用地区已核验。\n第三项：兼容条件与来源链接已核验。';
  assert.ok(detail.length >= 40);
  assert.ok(detail.length >= shortProgress.length * 2);
  assert.equal(bus.settleNativeExecution({
    targetId,
    kind: 'continuable_subagent',
    status: 'completed',
    detail,
  }), true);
  assert.equal(clock.pending, 1);

  await clock.runUntil(DEFAULT_NATIVE_SPEECH_FALLBACK_MS);
  assert.equal(ledger.outbox.listPending().length, 1);
  assert.equal(ledger.outbox.listPending()[0]?.payload.speech, detail);
  assert.equal(reports.length, 1);
  assert.equal(reports[0]?.summary, detail);
});

test('S8.1a shorter and truncated native details keep the cached multi-item summary', async (t) => {
  const { ledger, clock, bus } = makeBus(t);
  const shortTarget = 's4-short-detail';
  const tailTarget = 's4-tail-detail';
  const shortCache = '多项结果逐条核验完整保留。';
  const tailCache = '第一项已经核实全部数据。第二项已完成核对。第三项来源也已确认。';
  adoptTarget(bus, shortTarget);
  adoptTarget(bus, tailTarget);
  cacheProgress(bus, shortTarget, shortCache);
  cacheProgress(bus, tailTarget, tailCache);

  assert.equal(bus.settleNativeExecution({
    targetId: shortTarget,
    kind: 'continuable_subagent',
    status: 'completed',
    detail: '最新缓存优先于 detail。',
  }), true);
  assert.equal(bus.settleNativeExecution({
    targetId: tailTarget,
    kind: 'continuable_subagent',
    status: 'completed',
    detail: '第三项来源也已确认。',
  }), true);

  await clock.runUntil(DEFAULT_NATIVE_SPEECH_FALLBACK_MS);
  const outbox = ledger.outbox.listPending();
  assert.equal(outbox.length, 2);
  const speechByTarget = new Map(outbox.map((item) => [
    item.sourceRefs[0]?.taskId,
    item.payload.speech,
  ]));
  const tasks = ledger.list();
  assert.equal(speechByTarget.get(tasks[0]?.taskId), shortCache);
  assert.equal(speechByTarget.get(tasks[1]?.taskId), tailCache);
});

test('S4-2 duplicate subagent-settled callbacks enqueue and deliver one report', (t) => {
  const { ledger, bus, reports } = makeBus(t);
  const targetId = 's4-duplicate-callback';
  const noticeId = 's4-duplicate-notice';
  adoptTarget(bus, targetId);
  const meta = settledMeta(targetId, noticeId);

  bus.ingestExternalAnnouncement('三项资料已经逐项核验并完成汇总。', undefined, QUERY, targetId, meta);
  bus.ingestExternalAnnouncement('三项资料已经逐项核验并完成汇总。', undefined, QUERY, targetId, meta);

  assert.equal(ledger.outbox.listPending().length, 1);
  assert.equal(reports.length, 1);
  assert.equal(ledger.outbox.listPending()[0]?.payload.speech, '三项资料已经逐项核验并完成汇总。');
});

test('S4-3 backend directive retains asynchronous delegation and existing exceptions', () => {
  const rules = LIVE_BACKEND_TASK_DIRECTIVE;
  const normalized = rules.replace(/[\x60]/gu, '').replace(/\*\*/gu, '').replace(/\s+/gu, ' ');
  const policy = normalized.split(/例外[：:]/u)[0]!;
  assert.match(policy, /(?:同轮|单轮|一轮|本轮)[^。！？]*(?:独立|并发)[^。！？]*(?:多个|多项|多条)[^。！？]*\bsubagent\b|(?:多项|多个|多条)[^。！？]*独立[^。！？]*(?:并发|扇出)[^。！？]*\bsubagent\b/iu);
  assert.match(policy, /(?:独立[^。！？]*并发|并发[^。！？]*独立)/u);
  assert.match(policy, /(?:派发|委派)\s*工具[^。！？；]*(?:返回|给出)\s*(?:的\s*)?(?:任务\s*)?\bid\b\s*(?:之)?后\s*(?:(?:请|应|须|就|即|立刻|立即|直接)\s*)*(?:结束|终止)\s*(?:本轮|当前轮次?|这(?:一)?轮)[。；;，,\s]*(?:并(?:且)?\s*|也\s*)?(?:不(?:再|得|要)?|禁止)\s*(?:输出|返回)\s*(?:任何\s*)?正文/iu);
  assert.doesNotMatch(rules, /\bASYNC\b/iu);

  const exception1 = exceptionOf(rules, 1);
  assert.match(exception1, /纯记忆\s*[\/／、或和与]\s*纯追问/u);
  assert.match(exception1, /挂载[^。；]*(?:MCP|mcp__\*)[^。；]*(?:必须|务必|一律)[^。；]*(?:调用|调(?:用)?对应)/iu);
  assert.match(exception1, /(?:严禁|禁止|不得|不许)[^。；]*参数记忆[^。；]*(?:跳过|绕过|直接(?:作答|回答))/u);

  const exception4 = exceptionOf(rules, 4);
  assert.doesNotMatch(exception4, /轻量[^。；]*查询|外部(?:查询|检索|接口)/u);
  assert.match(exception4, /本机[^。；]*设备/u);
  assert.match(exception4, /会话控制/u);
  assert.match(exception4, /记忆/u);
  assert.match(exception4, /主对话[^。；]*同步(?:调用|调)[^。；]*直接(?:给|返回)[^。；]*结果/u);
});

test('S4-3 callback exception requires complete per-item summary without redispatch', () => {
  const rules = LIVE_BACKEND_TASK_DIRECTIVE;
  const exception2 = exceptionOf(rules, 2);
  assert.match(exception2, /(?:多项|多条|多个)[^。；]*(?:逐项|每项)[^。；]*(?:核心结论|结论)[^。；]*(?:保留|完整)/u);
  assert.match(exception2, /(?:不得|禁止|不能)[^。；]*(?:遗漏|只报|仅报)[^。；]*(?:前几项|前项|最后一项)/u);
  assert.match(exception2, /(?:回调轮|回调)[^。；]*(?:禁止|不得|不要)[^。；]*(?:重新)?派发[^。；]*subagent/iu);
  assert.match(exception2, /(?:回调轮|回调)[^。；]*(?:禁止|不得|不要)[^。；]*(?:重复|再次)[^。；]*(?:调用|派发)[^。；]*(?:查询工具|工具)/u);
});

test('S4-4 lifecycle settlement passes the selected complete summary as detail', () => {
  const brief = '第一项已核验。';
  const complete = '第一项已核验。\n第二项与第三项也已核验，结论及来源均已整理。';
  const frame = finishedFrame({
    parentSessionId: PARENT_SESSION,
    childSessionId: CHILD_SESSION,
    status: 'completed',
    lastAssistantMessage: brief,
    summary: complete,
  });
  const router = new TurnRouter();
  assert.deepEqual(router.observeSubagentLifecycle(frame, PARENT_SESSION, GENERATION), {
    targetId: CHILD_SESSION,
    kind: 'continuable_subagent',
    status: 'completed',
    detail: complete,
  });
});

test('S4-4 repeated same-turn target and notice evidence stays unique', () => {
  const complete = '三项查询已经逐项核验并整理了完整结论。';
  const router = new TurnRouter();
  openSpontaneousTurn(router);
  const notice = {
    type: 'user/message',
    data: {
      content: [{ type: 'text', text: complete }],
      source: {
        kind: 'subagent-settled',
        form: 'notice',
        senderSessionId: CHILD_SESSION,
      },
      role: 'user',
      id: 's4-same-notice',
    },
  };
  router.observeAnnouncementSource(notice, PARENT_SESSION, PARENT_SESSION, GENERATION);
  router.observeAnnouncementSource(notice, PARENT_SESSION, PARENT_SESSION, GENERATION);
  router.acceptAssistantText({ turn: TURN }, '后台多项查询已全部整理。');
  router.observeTurnBoundary(
    { type: 'turn/end', data: { turn: TURN } },
    PARENT_SESSION,
    PARENT_SESSION,
    true,
    GENERATION,
  );
  const announce = router.consumeStatus('idle', PARENT_SESSION, PARENT_SESSION)
    .find((effect) => effect.type === 'announce');
  assert.ok(announce !== undefined && announce.type === 'announce');
  assert.equal(announce.evidences?.length, 1);
  assert.deepEqual(announce.evidences?.[0], {
    targetId: CHILD_SESSION,
    kind: 'continuable_subagent',
    sourceKind: 'subagent-settled',
    noticeId: 's4-same-notice',
    isProgress: false,
  });
});
