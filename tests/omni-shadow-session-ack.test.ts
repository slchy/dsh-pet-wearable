/**
 * OmniShadow 的控制面写入回执：首帧 `session.update` 的本地确认，以及工具回执、
 * 删项、动态事实在 socket 写失败后的留队与补发。
 *
 * 契约：
 * - `OmniShadow` 把 `OmniSocket.send` 的布尔回执原样交给 `ControlPlane`：`true`
 *   才是本端写进去了；`false`（socket 未建连、已摘掉、底层抛错）一律留队。
 * - 首帧 `session.update` 只有在回执为 `true` 时才标记已同步。写失败保留脏标记，
 *   下一次 `flushReady`（握手完成）补发最新一整份 session —— 含动态槽、
 *   `turn_detection` 与 tools，不是局部 instructions 更新。
 * - 首帧失败期间动态事实继续变化时，只保留并补发最新一份；旧值不得混进补发帧。
 * - 已确认的帧不重发；同值动态事实在成功写出后不重发。
 * - 这里只谈本地写入，不代表服务端已处理。
 */
import assert from 'node:assert/strict';
import { test } from 'node:test';

import { OmniShadow } from '../src/omni/shadow.ts';
import type { RealtimeSocket } from '../src/omni/types.ts';

interface SentFrame {
  type: string;
  item_id?: string;
  item?: {
    type?: string;
    call_id?: string;
    output?: string;
  };
  session?: {
    instructions?: string;
    turn_detection?: null;
    tools?: Array<{ name?: string }>;
  };
}

interface Attempt {
  readonly frame: SentFrame;
  /** `false` = 底层写入确实失败了（异常在 OmniSocket 里被收口成 false）。 */
  readonly wrote: boolean;
}

/**
 * 可控的底层 socket。
 *
 * `failSend` 模拟真实网络/关闭态下的写入失败：`send()` 抛错，`OmniSocket.send`
 * 接住并返回 `false`。`attempts` 记每一次尝试（含失败的），`sent` 只记真正
 * 写进 socket 的帧。
 */
class ControllableSocket {
  readyState = 0;
  failSend = false;
  readonly attempts: Attempt[] = [];
  readonly sent: SentFrame[] = [];
  private readonly handlers = new Map<string, Array<(...args: unknown[]) => void>>();

  send(data: string): void {
    const frame = JSON.parse(data) as SentFrame;
    if (this.failSend) {
      this.attempts.push({ frame, wrote: false });
      throw new Error('注入：底层 socket 写入失败');
    }
    this.attempts.push({ frame, wrote: true });
    this.sent.push(frame);
  }

  close(): void {
    this.readyState = 3;
    this.emit('close');
  }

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
    this.readyState = 1;
    this.emit('open');
  }

  message(obj: unknown): void {
    this.emit('message', Buffer.from(JSON.stringify(obj)));
  }
}

function harness() {
  const socket = new ControllableSocket();
  const shadow = new OmniShadow({
    apiKey: 'test-key',
    serve: 'full',
    emit: () => {},
    log: () => {},
    socketFactory: () => socket as unknown as RealtimeSocket,
  });
  return {
    socket,
    shadow,
    ready(): void {
      shadow.start();
      socket.open();
      socket.message({ type: 'session.updated' });
    },
  };
}

/** 把一帧压成稳定身份，便于断言「同一项有没有被重发」。 */
function frameKey(frame: SentFrame): string {
  if (frame.type === 'conversation.item.delete') {
    return `delete:${frame.item_id ?? ''}`;
  }
  if (frame.item?.type === 'function_call_output') {
    return `output:${frame.item.call_id ?? ''}`;
  }
  return frame.type;
}

function keys(attempts: readonly Attempt[]): string[] {
  return attempts.map((one) => frameKey(one.frame));
}

function instructionsOf(attempt: Attempt | undefined): string {
  return attempt?.frame.session?.instructions ?? '';
}

/** 补发的必须是整份 session：动态槽、`turn_detection`、tools 缺一不可。 */
function assertFullSession(attempt: Attempt | undefined, facts: string, label: string): void {
  if (attempt === undefined) {
    assert.fail(`${label}：必须真的尝试写 session.update`);
  }
  assert.equal(attempt.wrote, true, `${label}：必须真的写进 socket`);
  assert.ok(
    instructionsOf(attempt).endsWith(`\n\n${facts}`),
    `${label}：instructions 必须以最新动态事实结尾`,
  );
  assert.equal(
    attempt.frame.session?.turn_detection,
    null,
    `${label}：必须是整份 session，不能只改 instructions`,
  );
  assert.equal(attempt.frame.session?.tools?.length, 1, `${label}：整份 session 的 tools 不能丢`);
}

test('首帧 session.update 写入失败不得标记已同步：dirty 保留，握手完成补发整份动态槽', () => {
  const h = harness();
  try {
    h.shadow.start();
    // connecting 阶段：动态事实只进单槽，一帧都不该写。
    h.shadow.updateDynamicContext('facts');
    assert.equal(h.socket.attempts.length, 0, 'connecting 阶段不发控制帧');

    // 首帧握手写入失败。OmniSocket.send 会接住异常并返回 false。
    h.socket.failSend = true;
    h.socket.open();
    assert.deepEqual(keys(h.socket.attempts), ['session.update'], '首帧必须真的尝试写 session.update');
    assert.equal(h.socket.attempts[0]?.wrote, false, '首帧必须真的写失败');
    assert.equal(h.socket.sent.length, 0, '写失败的首帧不能混进成功写入');
    assert.ok(
      instructionsOf(h.socket.attempts[0]).endsWith('\n\nfacts'),
      '首帧请求本身带着 connecting 期间攒下的动态事实',
    );

    // 本地写入恢复。握手完成会走 flushReady；dirty 若被首帧假成功清掉，
    // 这里一帧都不会补，服务端永远看不到这份动态事实。
    h.socket.failSend = false;
    const mark = h.socket.attempts.length;
    h.socket.message({ type: 'session.updated' });

    const recovered = h.socket.attempts.slice(mark);
    assert.deepEqual(
      keys(recovered),
      ['session.update'],
      '首帧没写进去，握手完成必须补发一次整份 session.update',
    );
    assertFullSession(recovered[0], 'facts', '补发');

    // 补发成功之后才允许标记同步：同值刷新不应再发。
    const after = h.socket.attempts.length;
    h.shadow.updateDynamicContext('facts');
    assert.equal(
      h.socket.attempts.length,
      after,
      '成功补发后同值刷新不应再发（说明标记发生在回执为 true 之后）',
    );
  } finally {
    h.shadow.stop();
  }
});

test('首帧失败后动态事实继续更新：恢复时只补最新一份整份 session', () => {
  const h = harness();
  try {
    h.shadow.start();
    h.shadow.updateDynamicContext('v1');

    // 首帧带着 v1 写失败，说明服务端没收到 v1。
    h.socket.failSend = true;
    h.socket.open();
    assert.deepEqual(keys(h.socket.attempts), ['session.update']);
    assert.equal(h.socket.attempts[0]?.wrote, false);

    // 还没恢复时事实又变了：单槽只留最新一份，且此时仍未就绪，不发帧。
    h.shadow.updateDynamicContext('v2');
    assert.deepEqual(
      keys(h.socket.attempts),
      ['session.update'],
      '写失败且未就绪时只攒最新值，不另发控制帧',
    );

    h.socket.failSend = false;
    const mark = h.socket.attempts.length;
    h.socket.message({ type: 'session.updated' });

    const recovered = h.socket.attempts.slice(mark);
    assert.deepEqual(
      keys(recovered),
      ['session.update'],
      '重新就绪只补发一次，不能把 v1 和 v2 各发一遍',
    );
    assertFullSession(recovered[0], 'v2', '补发');
    assert.equal(
      instructionsOf(recovered[0]).includes('v1'),
      false,
      '旧值 v1 不能覆盖或混进补发帧',
    );
  } finally {
    h.shadow.stop();
  }
});

test('生产接线：底层写失败的控制帧不丢，socket 恢复后只补未确认项', () => {
  const h = harness();
  try {
    h.ready();

    // 无故障时先写成功一组。恢复后它们绝不能被重发。
    h.shadow.sendFunctionCallOutput('call_ok', '已确认回执');
    h.shadow.deleteItems(['item_ok']);
    h.shadow.updateDynamicContext('base');

    assert.deepEqual(
      h.socket.sent.map(frameKey),
      [
        'session.update',
        'output:call_ok',
        'delete:item_ok',
        'session.update',
      ],
      '对照：无故障时三类控制帧都应一次写进 socket',
    );

    // 从此刻起底层写入全部失败。OmniSocket.send 会把异常收口成 false。
    const failMark = h.socket.attempts.length;
    h.socket.failSend = true;
    h.shadow.sendFunctionCallOutput('call_fail', '未确认回执');
    h.shadow.deleteItems(['item_fail']);
    h.shadow.updateDynamicContext('facts');

    const failed = h.socket.attempts.slice(failMark);
    assert.deepEqual(
      keys(failed),
      ['output:call_fail', 'delete:item_fail', 'session.update'],
      '故障注入必须真的走到这三类控制帧的本地写入',
    );
    assert.equal(
      failed.every((one) => !one.wrote),
      true,
      '这一轮三次写入都必须失败',
    );
    assert.deepEqual(
      h.socket.sent.map(frameKey),
      [
        'session.update',
        'output:call_ok',
        'delete:item_ok',
        'session.update',
      ],
      '失败的三帧不许混进成功写入',
    );

    // 恢复底层写入。新的工具回执/删项各自触发一次同队列冲刷；
    // 动态事实用同值再调一次 —— 只有脏标记还在时才发得出去。
    h.socket.failSend = false;
    const recoverMark = h.socket.attempts.length;
    h.shadow.sendFunctionCallOutput('call_new', '新回执');
    h.shadow.deleteItems(['item_new']);
    h.shadow.updateDynamicContext('facts');

    const recovered = h.socket.attempts.slice(recoverMark);
    assert.deepEqual(
      keys(recovered),
      [
        'output:call_fail',
        'output:call_new',
        'delete:item_fail',
        'delete:item_new',
        'session.update',
      ],
      '恢复后只补未确认项：先补失败的工具回执/删项，再补脏的动态事实',
    );
    assert.equal(
      recovered.every((one) => one.wrote),
      true,
      '恢复后的补发都应写成功',
    );
    assertFullSession(recovered.at(-1), 'facts', '补发的 session.update');

    // 已确认项一次都不能重发。
    for (const key of ['output:call_ok', 'delete:item_ok']) {
      assert.equal(
        h.socket.attempts.filter((one) => frameKey(one.frame) === key).length,
        1,
        `${key} 已写成功，不该重发`,
      );
    }
    assert.equal(
      h.socket.sent.filter((frame) => frame.type === 'session.update').length,
      3,
      '成功写出的 session.update 只有握手、base、facts 各一次',
    );
  } finally {
    h.shadow.stop();
  }
});

test('无故障对照：首帧成功即已同步；控制帧各写一次，同值动态事实与已确认项不重发', () => {
  const h = harness();
  try {
    h.shadow.start();
    h.shadow.updateDynamicContext('base');
    assert.equal(h.socket.attempts.length, 0, 'connecting 阶段不发控制帧');

    h.socket.open();
    assert.deepEqual(keys(h.socket.attempts), ['session.update'], '首帧只发一次 session.update');
    assertFullSession(h.socket.attempts[0], 'base', '首帧');

    // 首帧成功必须已经标记同步；否则 session.updated 会在这里补发一遍。
    h.socket.message({ type: 'session.updated' });
    const synced = h.socket.attempts.length;
    h.shadow.updateDynamicContext('base');
    assert.equal(
      h.socket.attempts.length,
      synced,
      '首帧成功写出的同值动态事实不重发',
    );

    h.shadow.sendFunctionCallOutput('call_1', '回执');
    h.shadow.deleteItems(['item_1']);
    assert.deepEqual(
      keys(h.socket.attempts.slice(synced)),
      ['output:call_1', 'delete:item_1'],
      '无故障时工具回执与删项都应立即写一次',
    );
    assert.equal(
      h.socket.attempts.slice(synced).every((one) => one.wrote),
      true,
      '无故障时不允许出现失败尝试',
    );

    const mark = h.socket.attempts.length;
    h.shadow.updateDynamicContext('facts');
    assert.deepEqual(
      keys(h.socket.attempts.slice(mark)),
      ['session.update'],
      '新的动态事实必须补发整份 session',
    );
    assertFullSession(h.socket.attempts[mark], 'facts', '新动态事实');

    // 同值刷新 + 新帧：已确认项不应被重新写入。
    const afterFacts = h.socket.attempts.length;
    h.shadow.sendFunctionCallOutput('call_2', '第二条');
    h.shadow.deleteItems(['item_2']);
    h.shadow.updateDynamicContext('facts');
    assert.deepEqual(
      keys(h.socket.attempts.slice(afterFacts)),
      ['output:call_2', 'delete:item_2'],
      '同值动态事实不发；已确认的工具回执/删项不重发',
    );
    for (const key of ['output:call_1', 'delete:item_1']) {
      assert.equal(
        h.socket.attempts.filter((one) => frameKey(one.frame) === key).length,
        1,
        `${key} 已写成功，不该重发`,
      );
    }
    assert.equal(
      h.socket.sent.filter((frame) => frame.type === 'session.update').length,
      2,
      '无故障对照只应有握手 + 一次动态事实',
    );
  } finally {
    h.shadow.stop();
  }
});
