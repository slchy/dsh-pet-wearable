/**
 * 生产装配：`OmniShadow` 的首帧 `session.update` 只有在
 * `this.send(...) === true`（真的写进本端 socket）时，才允许
 * `ControlPlane.markSessionSynced()`。
 *
 * 真实装配里 `this.send` 原样返回 `OmniSocket.send` 的布尔回执。如果
 * `sendSessionUpdate` 不看这个回执就无条件清脏：
 *
 *     this.send(this.control.sessionPayload());
 *     this.control.markSessionSynced();
 *
 * 那么首帧写失败（socket 关闭 / 底层吞错）时，`dynamicContextDirty` 会被
 * 假成功清掉，`sentDynamicContext` 还会被记成「已发过」。之后同值的动态事实
 * 刷新走 `updateDynamicContext` 的早退分支，永远补不出去 —— 服务端手里一份
 * 动态事实都没有，本地却认为同步完成。
 *
 * 这里不开网络、不跑模型：用 `OmniShadow` 自己的 `socketFactory` 注入可控
 * socket，先在 connecting 阶段放入动态事实，再让首帧 `session.update` 在底层
 * 抛错（`OmniSocket` 收口成 `false`），恢复写入并模拟握手完成。断言 dirty
 * 仍在、下一次就绪必须补发带最新动态槽的整份 session。无故障对照证明探针
 * 本身不会制造「什么都不发」的假红。
 */
import assert from 'node:assert/strict';
import { test } from 'node:test';

import { OmniShadow } from '../src/omni/shadow.ts';
import type { RealtimeSocket } from '../src/omni/types.ts';

interface SentFrame {
  type: string;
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
  return { socket, shadow };
}

function types(attempts: readonly Attempt[]): string[] {
  return attempts.map((one) => one.frame.type);
}

test('首帧 session.update 写入失败不得标记已同步：dirty 保留，重新就绪补发整份动态槽', () => {
  const h = harness();
  try {
    h.shadow.start();
    // connecting 阶段：动态事实只进单槽，一帧都不该写。
    h.shadow.updateDynamicContext('facts');
    assert.equal(h.socket.attempts.length, 0, 'connecting 阶段不发控制帧');

    // 首帧握手写入失败。OmniSocket.send 会接住异常并返回 false。
    h.socket.failSend = true;
    h.socket.open();
    assert.deepEqual(
      types(h.socket.attempts),
      ['session.update'],
      '首帧必须真的尝试写 session.update',
    );
    assert.equal(h.socket.attempts[0]?.wrote, false, '首帧必须真的写失败');
    assert.equal(h.socket.sent.length, 0, '写失败的首帧不能混进成功写入');
    assert.match(
      h.socket.attempts[0]?.frame.session?.instructions ?? '',
      /\n\nfacts$/,
      '首帧请求本身带着 connecting 期间攒下的动态事实',
    );

    // 本地写入恢复。握手完成会走 flushReady；dirty 若被首帧假成功清掉，
    // 这里一帧都不会补，服务端永远看不到这份动态事实。
    h.socket.failSend = false;
    const mark = h.socket.attempts.length;
    h.socket.message({ type: 'session.updated' });

    const recovered = h.socket.attempts.slice(mark);
    assert.deepEqual(
      types(recovered),
      ['session.update'],
      '首帧没写进去，重新就绪必须补发一次整份 session.update',
    );
    assert.equal(
      recovered.every((one) => one.wrote),
      true,
      '补发必须真的写进本端 socket',
    );

    const retried = recovered[0]?.frame;
    assert.match(
      retried?.session?.instructions ?? '',
      /\n\nfacts$/,
      '补发的 session.update 必须带最新动态事实',
    );
    assert.equal(
      retried?.session?.turn_detection,
      null,
      '补发的必须是整份 session，不是局部 instructions update',
    );
    assert.equal(
      retried?.session?.tools?.length,
      1,
      '整份 session 里的 tools 不能丢',
    );

    // 补发成功之后才允许标记同步：同值刷新不应再发。
    const after = h.socket.attempts.length;
    h.shadow.updateDynamicContext('facts');
    assert.deepEqual(
      h.socket.attempts.slice(after),
      [],
      '成功补发后同值刷新不应再发（说明标记发生在 true 之后）',
    );
  } finally {
    h.shadow.stop();
  }
});

test('无故障对照：首帧写成功即算同步，同值不重发；新值补发整份 session', () => {
  const h = harness();
  try {
    h.shadow.start();
    h.shadow.updateDynamicContext('base');

    h.socket.open();
    assert.deepEqual(types(h.socket.attempts), ['session.update']);
    assert.equal(h.socket.attempts[0]?.wrote, true, '无故障时首帧应写成功');
    assert.match(
      h.socket.attempts[0]?.frame.session?.instructions ?? '',
      /\n\nbase$/,
      '首帧必须带 base 动态事实',
    );

    // 握手完成，但首帧已经成功；同值动态事实不该再发。
    h.socket.message({ type: 'session.updated' });
    const mark = h.socket.attempts.length;
    h.shadow.updateDynamicContext('base');
    assert.deepEqual(
      h.socket.attempts.slice(mark),
      [],
      '首帧成功写出的同值动态事实不重发',
    );

    // 新值必须补整份 session，而不是只改 instructions。
    h.shadow.updateDynamicContext('facts');
    const updates = h.socket.attempts.slice(mark);
    assert.deepEqual(types(updates), ['session.update']);
    assert.equal(updates[0]?.wrote, true);
    assert.match(
      updates[0]?.frame.session?.instructions ?? '',
      /\n\nfacts$/,
      '新动态事实必须写进 instructions',
    );
    assert.equal(updates[0]?.frame.session?.turn_detection, null);
    assert.equal(updates[0]?.frame.session?.tools?.length, 1);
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
    assert.deepEqual(types(h.socket.attempts), ['session.update']);
    assert.equal(h.socket.attempts[0]?.wrote, false);

    // 还没恢复时事实又变了：单槽只留最新一份。
    h.shadow.updateDynamicContext('v2');

    h.socket.failSend = false;
    const mark = h.socket.attempts.length;
    h.socket.message({ type: 'session.updated' });

    const recovered = h.socket.attempts.slice(mark);
    assert.deepEqual(
      types(recovered),
      ['session.update'],
      '重新就绪只补发一次，不能把 v1 和 v2 各发一遍',
    );
    assert.equal(recovered.every((one) => one.wrote), true);
    assert.match(
      recovered[0]?.frame.session?.instructions ?? '',
      /\n\nv2$/,
      '补发的必须是恢复时的最新完整动态槽',
    );
    assert.equal(
      (recovered[0]?.frame.session?.instructions ?? '').includes('v1'),
      false,
      '旧值 v1 不能覆盖或混进补发帧',
    );
    assert.equal(recovered[0]?.frame.session?.turn_detection, null);
    assert.equal(recovered[0]?.frame.session?.tools?.length, 1);
  } finally {
    h.shadow.stop();
  }
});