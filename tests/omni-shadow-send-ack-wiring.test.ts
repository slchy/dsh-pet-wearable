/**
 * 生产接线：`OmniShadow` 构造 `ControlPlane` 时，`send` 必须把
 * `OmniSocket.send` 的布尔回执**原样**交回去。
 *
 * `ControlPlane` 已经约定 `send` 返回 `false` = 本端没写进去（见
 * `tests/omni-control-send-ack.test.ts`）。但真实装配里如果还是
 *
 *     send: (payload) => { this.send(payload); }
 *
 * 而 `this.send` 是 `void`，`OmniSocket.send` 的 `false` 就会被吞成
 * `undefined`，`ControlPlane` 按「旧发送端没有回执」兼容成已写入 ——
 * 于是写失败的工具回执、删项和动态事实全部被出队/清脏，再也不会补发。
 *
 * 这里不开网络、不跑模型：用 `OmniShadow` 自己的 `socketFactory` 注入可控
 * socket，正常握手到 `ready`，再让底层 `send` 抛错（`OmniSocket` 会收口成
 * `false`）。恢复 socket 后，用下一次控制帧触发 `ControlPlane.flushReady`
 * 的同队列补发，断言只补未确认项。无故障对照用来证明这个探针本身不会
 * 制造「什么都发不出去」的假红。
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
  };
}

interface Attempt {
  readonly frame: SentFrame;
  /** `false` = 底层写入确实失败了（异常在 OmniSocket 里被收口成 false）。 */
  readonly wrote: boolean;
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

function keys(frames: readonly Attempt[]): string[] {
  return frames.map((one) => frameKey(one.frame));
}

test('底层写失败时控制帧不丢，socket 恢复后只补未确认项', () => {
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
      '故障注入必须真的走到这三类控制帧的底层写入',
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
      '恢复后必须只补未确认项。没补 call_fail / item_fail / session.update，'
        + '说明生产回调把 socket 的 false 吞成了旧 void 成功，ControlPlane 早已把它们出队',
    );
    assert.equal(
      recovered.every((one) => one.wrote),
      true,
      '恢复后的补发都应写成功',
    );

    const retriedSession = h.socket.sent.at(-1);
    assert.equal(retriedSession?.type, 'session.update');
    assert.match(
      retriedSession?.session?.instructions ?? '',
      /\n\nfacts$/,
      '补发的 session.update 必须带最新动态事实',
    );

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

test('无故障对照：成功写入的控制帧不被误判为未确认，也不重发', () => {
  const h = harness();
  try {
    h.ready();

    h.shadow.sendFunctionCallOutput('call_1', '回执');
    h.shadow.deleteItems(['item_1']);
    h.shadow.updateDynamicContext('facts');

    assert.deepEqual(
      h.socket.attempts.map((one) => frameKey(one.frame)),
      [
        'session.update',
        'output:call_1',
        'delete:item_1',
        'session.update',
      ],
      '正常路径：三类控制帧都应立即写一次',
    );
    assert.equal(
      h.socket.attempts.every((one) => one.wrote),
      true,
      '无故障时不允许出现失败尝试',
    );

    // 同值刷新 + 新帧：已确认项不应被重新写入。
    const mark = h.socket.attempts.length;
    h.shadow.sendFunctionCallOutput('call_2', '第二条');
    h.shadow.deleteItems(['item_2']);
    h.shadow.updateDynamicContext('facts');

    assert.deepEqual(
      keys(h.socket.attempts.slice(mark)),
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