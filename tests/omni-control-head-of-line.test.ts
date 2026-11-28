/**
 * 控制面 FIFO 的队头失败语义。
 *
 * 契约（本文件定义的，比 `tests/omni-control-send-ack.test.ts` 更严的一层）：
 * - `flushToolOutputs` / `flushInjects` 必须按入队顺序逐条写；
 * - 第 N 条 `send` 返回 `false` 或抛异常时**立即停止**，本轮后面的条目一帧都不发；
 * - 失败项以及它后面的条目原样留队，下次从**首个未确认项**开始按原顺序补发；
 * - 已经确认写入的前缀不再重发。
 *
 * 这里不接 socket：`ControlPlane` 的 `send` 就是可注入的本地写入端。正常写入对照
 * 保证探针不会把「全都不发」误判成通过。
 */
import assert from 'node:assert/strict';
import { test } from 'node:test';

import { ControlPlane, type ControlGate } from '../src/omni/control-plane.ts';

type Verdict = 'accept' | 'reject' | 'throw';

interface Attempt {
  readonly key: string;
  readonly verdict: Verdict;
}

const BUSY: ControlGate = { state: 'busy', hasResp: true, socketOpen: true };
const READY: ControlGate = { state: 'ready', hasResp: false, socketOpen: true };

function toolKey(callId: string): string {
  return `output:${callId}`;
}

function injectKey(text: string): string {
  return `inject:${text}`;
}

/** 把控制帧压成稳定身份，便于断言顺序与「有没有重发」。 */
function payloadKey(payload: Record<string, unknown>): string {
  const type = String(payload['type']);
  const item = payload['item'] as
    | {
      type?: string;
      role?: string;
      call_id?: string;
      content?: Array<{ text?: string }>;
    }
    | undefined;
  if (item?.type === 'function_call_output') {
    return toolKey(item.call_id ?? '');
  }
  if (type === 'conversation.item.create' && item?.role === 'user') {
    return injectKey(item.content?.[0]?.text ?? '');
  }
  return type;
}

/**
 * 假控制面发送端。默认忙时排队，`ready()` 之后才允许 `flushReady` 冲刷。
 * `plan` 决定每一条的本地写入结果；`attempts` 记录每一次尝试（含失败的）。
 */
function harness(plan: (key: string, call: number) => Verdict = () => 'accept') {
  const attempts: Attempt[] = [];
  let gate = BUSY;
  let call = 0;
  const plane = new ControlPlane({
    send: (payload) => {
      const frame = payload as Record<string, unknown>;
      const key = payloadKey(frame);
      const verdict = plan(key, call);
      call += 1;
      attempts.push({ key, verdict });
      if (verdict === 'throw') {
        throw new Error('注入：本地写入失败');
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
    plane,
    attempts,
    ready() {
      gate = READY;
    },
  };
}

function keys(attempts: readonly Attempt[]): string[] {
  return attempts.map((one) => one.key);
}

test('工具回执：第二条被拒后立即停，本轮不发第三条；恢复后从第二条按序补发', () => {
  let failing = true;
  const h = harness((key) => (
    failing && key === toolKey('call_b') ? 'reject' : 'accept'
  ));

  // 忙时只入队，避免每条入队就各自冲刷一次。
  h.plane.sendFunctionCallOutput('call_a', 'A');
  h.plane.sendFunctionCallOutput('call_b', 'B');
  h.plane.sendFunctionCallOutput('call_c', 'C');
  assert.equal(h.attempts.length, 0, '忙时一条都不写');

  h.ready();
  h.plane.flushReady();

  assert.deepEqual(
    keys(h.attempts),
    [toolKey('call_a'), toolKey('call_b')],
    '第二条写入失败后必须立即停止，本轮不能再尝试 call_c',
  );
  assert.deepEqual(
    h.attempts.map((one) => one.verdict),
    ['accept', 'reject'],
    '先确认 call_a，再在 call_b 上失败',
  );
  assert.deepEqual(
    h.plane.pendingToolOutputs,
    [
      { callId: 'call_b', output: 'B' },
      { callId: 'call_c', output: 'C' },
    ],
    '失败项以及它后面的项必须原样留队，顺序不能变',
  );

  failing = false;
  const mark = h.attempts.length;
  h.plane.flushReady();

  assert.deepEqual(
    keys(h.attempts.slice(mark)),
    [toolKey('call_b'), toolKey('call_c')],
    '恢复后从首个未确认的 call_b 开始，按原顺序补发 call_c',
  );
  assert.deepEqual(h.plane.pendingToolOutputs, [], '补发成功后才允许全部出队');
  assert.equal(
    h.attempts.filter((one) => one.key === toolKey('call_a')).length,
    1,
    '已确认的 call_a 不许重发',
  );
});

test('工具回执：队头抛异常也立即停，异常不外抛；恢复后只补未确认项', () => {
  let failing = true;
  const h = harness((key) => (
    failing && key === toolKey('call_head') ? 'throw' : 'accept'
  ));

  h.plane.sendFunctionCallOutput('call_head', 'H');
  h.plane.sendFunctionCallOutput('call_next', 'N');
  h.ready();

  const errors: unknown[] = [];
  try {
    h.plane.flushReady();
  } catch (error) {
    errors.push(error);
  }

  assert.deepEqual(errors, [], '底层异常必须被适配成 false，不能穿出 ControlPlane');
  assert.deepEqual(
    keys(h.attempts),
    [toolKey('call_head')],
    '队头抛异常后必须立即停止，本轮不能再尝试 call_next',
  );
  assert.deepEqual(
    h.plane.pendingToolOutputs,
    [
      { callId: 'call_head', output: 'H' },
      { callId: 'call_next', output: 'N' },
    ],
    '抛异常等同未写入，两项都要留队',
  );

  failing = false;
  h.plane.flushReady();
  assert.deepEqual(
    keys(h.attempts),
    [toolKey('call_head'), toolKey('call_head'), toolKey('call_next')],
    '恢复后从 call_head 重试，成功后再发 call_next',
  );
  assert.deepEqual(h.plane.pendingToolOutputs, []);
});

test('回注：第二条被拒后立即停，本轮不发第三条；恢复后从第二条按序补发', () => {
  let failing = true;
  const h = harness((key) => (
    failing && key === injectKey('旁注二') ? 'reject' : 'accept'
  ));

  h.plane.pushInject('旁注一');
  h.plane.pushInject('旁注二');
  h.plane.pushInject('旁注三');
  h.ready();
  h.plane.flushReady();

  assert.deepEqual(
    keys(h.attempts),
    [injectKey('旁注一'), injectKey('旁注二')],
    '第二条写入失败后必须立即停止，本轮不能再尝试旁注三',
  );
  assert.deepEqual(
    h.plane.injects,
    ['旁注二', '旁注三'],
    '失败项以及它后面的项必须原样留队，顺序不能变',
  );

  failing = false;
  const mark = h.attempts.length;
  h.plane.flushReady();

  assert.deepEqual(
    keys(h.attempts.slice(mark)),
    [injectKey('旁注二'), injectKey('旁注三')],
    '恢复后从首个未确认的旁注二开始，按原顺序补发旁注三',
  );
  assert.deepEqual(h.plane.injects, [], '补发成功后才允许全部出队');
  assert.equal(
    h.attempts.filter((one) => one.key === injectKey('旁注一')).length,
    1,
    '已确认的旁注一不许重发',
  );
});

test('回注：队头抛异常也立即停，异常不外抛；恢复后只补未确认项', () => {
  let failing = true;
  const h = harness((key) => (
    failing && key === injectKey('旁注头') ? 'throw' : 'accept'
  ));

  h.plane.pushInject('旁注头');
  h.plane.pushInject('旁注后');
  h.ready();

  const errors: unknown[] = [];
  try {
    h.plane.flushReady();
  } catch (error) {
    errors.push(error);
  }

  assert.deepEqual(errors, [], '底层异常必须被适配成 false，不能穿出 ControlPlane');
  assert.deepEqual(
    keys(h.attempts),
    [injectKey('旁注头')],
    '队头抛异常后必须立即停止，本轮不能再尝试旁注后',
  );
  assert.deepEqual(
    h.plane.injects,
    ['旁注头', '旁注后'],
    '抛异常等同未写入，两项都要留队',
  );

  failing = false;
  h.plane.flushReady();
  assert.deepEqual(
    keys(h.attempts),
    [injectKey('旁注头'), injectKey('旁注头'), injectKey('旁注后')],
    '恢复后从旁注头重试，成功后再发旁注后',
  );
  assert.deepEqual(h.plane.injects, []);
});

test('正常写入对照：两条队列按序各写成功一次，全部确认后不留队、不重发', () => {
  const h = harness();

  h.plane.sendFunctionCallOutput('call_1', '1');
  h.plane.sendFunctionCallOutput('call_2', '2');
  h.plane.pushInject('旁注一');
  h.plane.pushInject('旁注二');
  h.ready();
  h.plane.flushReady();

  assert.deepEqual(
    keys(h.attempts),
    [
      toolKey('call_1'),
      toolKey('call_2'),
      injectKey('旁注一'),
      injectKey('旁注二'),
    ],
    '正常路径必须按 flushReady 的固定顺序一次写成功',
  );
  assert.deepEqual(h.plane.pendingToolOutputs, []);
  assert.deepEqual(h.plane.injects, []);

  const mark = h.attempts.length;
  h.plane.flushReady();
  assert.deepEqual(h.attempts.slice(mark), [], '已确认项不许重发');
});