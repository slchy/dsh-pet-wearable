/**
 * 控制面控制帧的「本地写入回执」。
 *
 * 约定（本文件定义的契约）：
 * - `ControlPlaneDeps.send` 返回 `true` 表示这一帧已经写进本端 socket；
 *   返回 `false` 表示没写进去（socket 关闭、底层吞错、显式拒绝）。
 *   省略返回值（旧的 void 发送端）沿用旧语义，按已写入处理。
 * - 底层抛异常与返回 `false` 同义，控制面必须自己适配，不许把异常抛给调用方。
 * - 只有确认写进去的条目才能出队/清 `dynamicContextDirty`；没确认的必须按原顺序保留。
 * - 这里只谈本地写入，不是服务端业务确认：一批里写成功的帧只结算自己，
 *   不能替被拒的 `session.update` 清脏，也不能把整批当成成功。
 */
import assert from 'node:assert/strict';
import { test } from 'node:test';

import { ControlPlane, type ControlGate } from '../src/omni/control-plane.ts';
import { OmniSocket } from '../src/omni/socket.ts';
import type { RealtimeSocket } from '../src/omni/types.ts';

type SendVerdict = 'accept' | 'reject' | 'throw' | 'legacy';

interface Attempt {
  readonly key: string;
  readonly payload: Record<string, unknown>;
  readonly verdict: SendVerdict;
}

const READY: ControlGate = { state: 'ready', hasResp: false, socketOpen: true };
const BUSY: ControlGate = { state: 'busy', hasResp: true, socketOpen: true };

/** 把一帧压成稳定的身份，方便断言「同一项没有被重发」。 */
function frameKey(payload: Record<string, unknown>): string {
  const type = String(payload['type']);
  if (type === 'conversation.item.delete') {
    return `delete:${String(payload['item_id'])}`;
  }
  const item = payload['item'] as
    | { type?: string; call_id?: string; content?: Array<{ text?: string }> }
    | undefined;
  if (item?.type === 'function_call_output') {
    return `output:${item.call_id ?? ''}`;
  }
  if (type === 'conversation.item.create') {
    return `inject:${item?.content?.[0]?.text ?? ''}`;
  }
  if (type === 'session.update') {
    return 'session.update';
  }
  return `${type}:${JSON.stringify(payload)}`;
}

/**
 * 假发送端。`verdict` 可以按帧返回接受/拒绝/抛异常；
 * `call` 是全局发送序号，便于只让某一轮失败。
 */
function harness(options: {
  readonly gate?: ControlGate;
  readonly verdict?: (payload: Record<string, unknown>, call: number) => SendVerdict;
} = {}) {
  const attempts: Attempt[] = [];
  let gate = options.gate ?? READY;
  let call = 0;
  const plane = new ControlPlane({
    send: (payload) => {
      const frame = payload as Record<string, unknown>;
      const verdict = options.verdict?.(frame, call) ?? 'accept';
      call += 1;
      attempts.push({ key: frameKey(frame), payload: frame, verdict });
      if (verdict === 'throw') {
        throw new Error('底层 socket 写入失败');
      }
      if (verdict === 'legacy') {
        return undefined;
      }
      return verdict === 'accept';
    },
    log: () => {},
    sessionUpdate: (dynamicContext) => ({
      type: 'session.update',
      session: { instructions: dynamicContext },
    }),
    gate: () => gate,
    onAbortQueued: () => {},
  });
  return {
    attempts,
    plane,
    setGate(next: ControlGate) {
      gate = next;
    },
  };
}

function captureErrors(work: () => void, errors: unknown[]): void {
  try {
    work();
  } catch (error) {
    errors.push(error);
  }
}

/** 已经被接受过的 key 后来又出现，就是重发了已确认项。 */
function assertNoResendAfterAccept(attempts: readonly Attempt[]): void {
  const accepted = new Set<string>();
  for (const one of attempts) {
    assert.equal(accepted.has(one.key), false, `已确认的 ${one.key} 又被重发`);
    if (one.verdict === 'accept') {
      accepted.add(one.key);
    }
  }
}

function assertAcceptedOnce(attempts: readonly Attempt[], key: string): void {
  const accepted = attempts.filter((one) => one.key === key && one.verdict === 'accept');
  assert.equal(accepted.length, 1, `${key} 应恰好本地写入成功一次`);
}

test('本地写入被拒：工具回执、删项、回注都留在队列，动态事实不清脏', () => {
  const h = harness({ verdict: () => 'reject' });

  h.plane.sendFunctionCallOutput('call_1', '结果');
  h.plane.deleteItems(['item_1']);
  h.plane.pushInject('（系统旁注：答案）');
  h.plane.flushInjects();
  h.plane.updateDynamicContext('动态事实');

  assert.deepEqual(h.plane.pendingToolOutputs, [{ callId: 'call_1', output: '结果' }]);
  assert.deepEqual([...h.plane.pendingDeletes], ['item_1']);
  assert.deepEqual(h.plane.injects, ['（系统旁注：答案）']);
  assert.equal(h.plane.dynamicContextDirty, true, 'session.update 没写进去，脏标记不能清');
  assert.equal(h.plane.sentDynamicContext, '');
  assert.deepEqual(
    [...new Set(h.attempts.map((one) => one.key))].sort(),
    ['delete:item_1', 'inject:（系统旁注：答案）', 'output:call_1', 'session.update'],
    '四类控制帧都要真的尝试写入，不能因为前一类被拒就静默跳过',
  );
});

test('拒绝后重试只补未确认项：已写入的帧不再重发，被拒项原样补发', () => {
  const rejected = new Set(['output:call_b']);
  let firstRound = true;
  const h = harness({
    gate: BUSY,
    verdict: (payload) => {
      const key = frameKey(payload);
      return firstRound && rejected.has(key) ? 'reject' : 'accept';
    },
  });

  // 忙时先全部排队，避免每条入队就立刻单独冲刷。
  h.plane.sendFunctionCallOutput('call_a', 'A');
  h.plane.sendFunctionCallOutput('call_b', 'B');
  h.plane.sendFunctionCallOutput('call_c', 'C');
  h.plane.deleteItems(['item_1', 'item_2']);
  h.plane.pushInject('旁注一');
  h.plane.pushInject('旁注二');
  h.plane.updateDynamicContext('事实');

  h.setGate(READY);
  h.plane.flushReady();
  firstRound = false;
  h.plane.flushReady();

  assertNoResendAfterAccept(h.attempts);
  for (const key of [
    'output:call_a',
    'output:call_b',
    'output:call_c',
    'delete:item_1',
    'delete:item_2',
    'inject:旁注一',
    'inject:旁注二',
    'session.update',
  ]) {
    assertAcceptedOnce(h.attempts, key);
  }
  assert.ok(
    h.attempts.filter((one) => one.key === 'output:call_b').length >= 2,
    '被拒的 call_b 必须补发一次',
  );
  assert.deepEqual(h.plane.pendingToolOutputs, []);
  assert.deepEqual([...h.plane.pendingDeletes], []);
  assert.deepEqual(h.plane.injects, []);
  assert.equal(h.plane.dynamicContextDirty, false);
  assert.equal(h.plane.sentDynamicContext, '事实');
});

test('底层抛异常等同显式拒绝：不丢队列、不清脏，也不把异常抛给调用方', () => {
  const h = harness({ verdict: () => 'throw' });
  const errors: unknown[] = [];

  captureErrors(() => { h.plane.sendFunctionCallOutput('call_throw', '结果'); }, errors);
  captureErrors(() => { h.plane.deleteItems(['item_throw']); }, errors);
  captureErrors(() => {
    h.plane.pushInject('旁注');
    h.plane.flushInjects();
  }, errors);
  captureErrors(() => { h.plane.updateDynamicContext('事实'); }, errors);

  assert.deepEqual(errors, [], '异常必须被适配成 false，不能穿出 ControlPlane');
  assert.deepEqual(h.plane.pendingToolOutputs, [{ callId: 'call_throw', output: '结果' }]);
  assert.deepEqual([...h.plane.pendingDeletes], ['item_throw']);
  assert.deepEqual(h.plane.injects, ['旁注']);
  assert.equal(h.plane.dynamicContextDirty, true);
  assert.equal(h.plane.sentDynamicContext, '');
});

test('局部写成功只结算自己：session.update 被拒时不清脏，已确认的工具回执不重发', () => {
  let rejectSession = true;
  const h = harness({
    verdict: (payload) => (
      frameKey(payload) === 'session.update' && rejectSession ? 'reject' : 'accept'
    ),
  });

  // 工具回执先写成功；同一轮里 session.update 被拒。
  h.plane.sendFunctionCallOutput('call_done', '已完成');
  h.plane.updateDynamicContext('事实');

  assert.deepEqual(h.plane.pendingToolOutputs, [], '写成功的工具回执可以出队');
  assert.equal(h.plane.dynamicContextDirty, true, '被拒的 session.update 不能借别的成功帧清脏');
  assert.equal(h.plane.sentDynamicContext, '');
  assert.equal(h.attempts.filter((one) => one.key === 'output:call_done').length, 1);
  assert.equal(h.attempts.filter((one) => one.key === 'session.update').length, 1);

  rejectSession = false;
  h.plane.flushReady();

  assert.equal(
    h.attempts.filter((one) => one.key === 'output:call_done').length,
    1,
    '已确认的工具回执不许跟着 session.update 重发',
  );
  assert.equal(
    h.attempts.filter((one) => one.key === 'session.update').length,
    2,
    '被拒的 session.update 要补发一次',
  );
  assertNoResendAfterAccept(h.attempts);
  assert.equal(h.plane.dynamicContextDirty, false);
  assert.equal(h.plane.sentDynamicContext, '事实');
});

test('兼容旧的 void 发送端：没有回执时按已写入处理', () => {
  // tests/omni-control-plane.test.ts 的假发送端就是 void 的。新回执语义
  // 不能把它当成「拒绝」，否则现有调用方会突然一条都发不出去。
  const h = harness({ verdict: () => 'legacy' });

  h.plane.sendFunctionCallOutput('call_legacy', '旧回执');
  h.plane.updateDynamicContext('旧事实');

  assert.deepEqual(h.plane.pendingToolOutputs, []);
  assert.equal(h.plane.dynamicContextDirty, false);
  assert.equal(h.plane.sentDynamicContext, '旧事实');
  assert.equal(h.attempts.length, 2);
});

class FakeWs {
  readonly readyState = 1;
  failSend = false;
  readonly sent: string[] = [];
  private readonly handlers = new Map<string, Array<(...args: unknown[]) => void>>();

  send(data: string): void {
    if (this.failSend) {
      throw new Error('socket 已关闭');
    }
    this.sent.push(data);
  }

  close(): void {}

  on(event: string, cb: (...args: never[]) => void): void {
    const list = this.handlers.get(event) ?? [];
    list.push(cb as (...args: unknown[]) => void);
    this.handlers.set(event, list);
  }

  emit(event: string, ...args: unknown[]): void {
    for (const cb of this.handlers.get(event) ?? []) {
      cb(...args);
    }
  }

  open(): void {
    this.emit('open');
  }
}

test('socket 关闭与底层吞错都适配成 false，不冒充本地写入成功', () => {
  const logs: string[] = [];
  const socket = new OmniSocket((line) => { logs.push(line); });
  const observed: unknown[] = [];

  // 还没建连：没有可写的 socket。
  observed.push(socket.send({ type: 'session.update' }));

  const ws = new FakeWs();
  socket.connect(ws as unknown as RealtimeSocket, {
    onOpen() {},
    onEvent() {},
    onClose() {},
  });
  ws.open();
  observed.push(socket.send({ type: 'session.update' }));

  // 底层抛错被 OmniSocket 接住；适配层必须把「接住了」翻译成 false。
  ws.failSend = true;
  observed.push(socket.send({ type: 'session.update' }));

  // socket 被摘掉（断线收口的那一侧）。
  socket.detach();
  observed.push(socket.send({ type: 'session.update' }));

  assert.deepEqual(
    observed,
    [false, true, false, false],
    'send 的返回值必须如实反映本地写入：没 socket=false、写成功=true、吞错=false、摘掉后=false',
  );
  assert.equal(ws.sent.length, 1, '只应有一次真正写进底层 socket');
  assert.match(logs.join('\n'), /发送失败/, '底层吞错仍要留一条可排查的日志');
});