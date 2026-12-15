import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { type IncomingMessage, type ServerResponse } from 'node:http';
import { Socket } from 'node:net';
import { test, type TestContext } from 'node:test';
import { fileURLToPath } from 'node:url';

import { apply, Config } from '../src/driver.ts';
import { readJobController, readJobsService, readSubagentController, resolveConnectionFence } from '../src/host-lifecycle.ts';
import {
  DESKTOP_WIDGET_ROW_TEXT,
  mountVoiceHost,
  type HostWebRoute,
  type HostWebServer,
  type HostWebUpgradeRoute,
} from '../src/host-mount.ts';
import { HostSecurityGuard, type HostPeerAdmission, type HostPeerScope } from '../src/host-security.ts';
import {
  InProcessDshAgent,
  type HostSessionController,
  type HostSessionFollowFrame,
  type InProcessDshAgentOptions,
} from '../src/in-process-agent.ts';
import type { AnnounceMeta } from '../src/voice/providers.ts';
import type { HostSettledEvent } from '../src/voice/session/types.ts';

const owner: HostPeerScope = { principal: { kind: 'owner' }, signal: { aborted: false } };
const viewer: HostPeerScope = { principal: { kind: 'share-viewer' } };
const abortedOwner: HostPeerScope = { principal: { kind: 'owner' }, signal: { aborted: true } };
const OPTIONS = { timeout: 5_000 };

function hostContext(services: Record<string, unknown>): Parameters<typeof resolveConnectionFence>[0] {
  return { ...services, get: (name: string) => services[name] } as unknown as Parameters<typeof resolveConnectionFence>[0];
}

function request(
  headers: IncomingMessage['headers'] = { host: '127.0.0.1' },
  method = 'GET',
  url = '/',
): IncomingMessage {
  return { method, headers, url, on() {}, resume() {} } as unknown as IncomingMessage;
}

function response(): ServerResponse & { ended: boolean } {
  const res = {
    statusCode: 200,
    ended: false,
    writeHead(status: number) {
      res.statusCode = status;
      return res;
    },
    end() {
      res.ended = true;
      return res;
    },
  };
  return res as unknown as ServerResponse & { ended: boolean };
}

function mountFixture(t: TestContext) {
  const httpRoutes: HostWebRoute[] = [];
  const upgrades: HostWebUpgradeRoute[] = [];
  const webServer: HostWebServer = {
    register(route) {
      httpRoutes.push(route);
      return () => {};
    },
    registerUpgrade(route) {
      upgrades.push(route);
      return () => {};
    },
    tapIndex() {
      return () => {};
    },
  };
  const admit = t.mock.fn(() => ({ rejection: 503 } as const));
  const mount = mountVoiceHost({
    webServer,
    voicePort: () => null,
    widgetJsPath: fileURLToPath(import.meta.url),
    assetsDir: fileURLToPath(new URL('../assets/pet/', import.meta.url)),
    security: new HostSecurityGuard({ getConnectionFence: () => ({ admit }) }),
    getState: () => ({
      ok: true,
      pipelineMode: 'cascade',
      boundSessionId: null,
      sessions: [],
      wsPath: '/dsh-voice/ws',
      assetsPrefix: '/dsh-voice/assets',
    }),
    log() {},
  });
  t.after(() => mount.close());
  assert.ok(httpRoutes.length > 0);
  const [ws] = upgrades;
  assert.ok(ws);
  assert.deepEqual(upgrades.map((route) => route.path), ['/dsh-voice/ws']);
  return { httpRoutes, ws, admit };
}

test('D2-S1 每条已挂载的 HTTP 和 WS 路由显式要求认证', (t) => {
  const { httpRoutes, ws } = mountFixture(t);
  for (const route of [...httpRoutes, ws]) {
    assert.equal(route.auth, 'required', route.path);
  }
});

const peerCases = [
  { label: 'share-viewer', peer: viewer, rejection: 403 },
  { label: 'aborted owner', peer: abortedOwner, rejection: 401 },
  { label: 'active owner', peer: owner, rejection: null },
] as const;

for (const { label, peer, rejection } of peerCases) {
  test('D2-S1 HTTP handlers 裁决宿主 peer · ' + label, async (t) => {
    const { httpRoutes, admit } = mountFixture(t);
    const getStatuses = new Map([
      ['/dsh-voice/state', 200],
      ['/dsh-voice/widget.js', 200],
      ['/dsh-voice/assets', 404],
    ]);
    for (const route of httpRoutes) {
      const res = response();
      await route.handler(request(undefined, 'GET', route.path), res, peer);
      assert.equal(res.statusCode, rejection ?? getStatuses.get(route.path) ?? 405, route.path);
      assert.equal(res.ended, true, route.path);
    }
    assert.equal(admit.mock.callCount(), 0);
  });

  test('D2-S1 WS upgrade handler 裁决宿主 peer · ' + label, async (t) => {
    const { ws, admit } = mountFixture(t);
    const socket = new Socket();
    t.after(() => { socket.destroy(); });
    const write = t.mock.method(socket, 'write', () => true);
    const req = request({
      host: '127.0.0.1',
      connection: 'Upgrade',
      upgrade: 'websocket',
      'sec-websocket-key': Buffer.alloc(16).toString('base64'),
      'sec-websocket-version': '13',
    }, 'GET', ws.path);

    try {
      await ws.handler(req, socket, Buffer.alloc(0), peer);
      const statusLine = String(write.mock.calls[0]?.arguments[0]).split('\r\n')[0];
      assert.equal(statusLine, rejection === null
        ? 'HTTP/1.1 101 Switching Protocols'
        : rejection === 401 ? 'HTTP/1.1 401 Unauthorized' : 'HTTP/1.1 403 Forbidden');
      assert.equal(socket.destroyed, rejection !== null);
      assert.equal(admit.mock.callCount(), 0);
    } finally {
      socket.destroy();
    }
  });
}

test('D2-S1 Desktop 以 (table, peer) 发出 index-inject 时注入挂件', () => {
  const listeners = new Map<string, (...args: unknown[]) => void>();
  const ctx = {
    logger: () => ({}),
    on(event: string, listener: (...args: unknown[]) => void) {
      listeners.set(event, listener);
      return () => listeners.delete(event);
    },
    effect() {},
    inject() {},
  } as unknown as Parameters<typeof apply>[0];
  apply(ctx, Config({
    mode: 'host',
    sessionId: '',
    port: 0,
    host: '127.0.0.1',
    origins: [],
    servePage: false,
    tls: { keyPath: '', certPath: '' },
    stt: 'canned',
    tts: 'silent',
    agent: 'dsh',
    workDir: process.cwd(),
  }));

  const inject = listeners.get('webserver/index-inject');
  assert.ok(inject);
  const table: unknown[] = [];
  assert.doesNotThrow(() => inject(table, owner));
  assert.deepEqual(table, [{ kind: 'script', placement: 'body', text: DESKTOP_WIDGET_ROW_TEXT }]);
});

test('D2-S2 connection 栅栏只接受 admit 并保留服务接收者和请求', (t) => {
  const req = request();
  const admit = t.mock.fn(function (this: unknown, _req: IncomingMessage) {
    return { peer: owner };
  });
  const connection = { admit };
  const guard = new HostSecurityGuard({
    getConnectionFence: () => resolveConnectionFence(hostContext({ connection })),
  });

  assert.equal(guard.rejectionCode(req), null);
  assert.equal(admit.mock.callCount(), 1);
  assert.equal(admit.mock.calls[0]?.this, connection);
  assert.equal(admit.mock.calls[0]?.arguments[0], req);
});

test('D2-S2 只有 requestRejection 的旧 connection 不能成为栅栏', () => {
  assert.equal(resolveConnectionFence(hostContext({ connection: { requestRejection: () => null } })), null);
});

test('D2-S2 Origin 只接受缺省或同 authority 的 HTTP(S)', async (t) => {
  const guard = new HostSecurityGuard();
  for (const [origin, status] of [
    ['null', 403],
    ['', 403],
    ['ftp://127.0.0.1', 403],
    ['file:///a', 403],
    ['https://other.example', 403],
    ['http://127.0.0.1', null],
    ['https://127.0.0.1', null],
    [undefined, null],
  ] as const) {
    await t.test(JSON.stringify(origin) ?? 'absent', () => {
      const headers = origin === undefined ? { host: '127.0.0.1' } : { host: '127.0.0.1', origin };
      assert.equal(guard.rejectionCode(request(headers)), status);
      assert.equal(guard.rejectionCode(request(headers), owner), status);
    });
  }
});

test('D2-S2 已认证 peer 直接裁决，且仍要通过 Host 与写方法自检', async (t) => {
  const admit = t.mock.fn(() => ({ rejection: 503 } as const));
  const guard = new HostSecurityGuard({ getConnectionFence: () => ({ admit }) });

  for (const { label, peer, rejection } of peerCases) {
    await t.test(label, () => {
      assert.equal(guard.rejectionCode(request(), peer), rejection);
      assert.equal(admit.mock.callCount(), 0);
    });
  }
  assert.equal(guard.rejectionCode(request({}), owner), 403);
  assert.equal(guard.rejectionCode(request({ host: 'bad host' }), owner), 403);
  assert.equal(guard.rejectionCode(request({ host: 'app.example' }, 'POST'), owner), 403);
  assert.equal(admit.mock.callCount(), 0);
});

test('D2-S2 无 peer 时 admit 透传拒绝状态并逐一校验返回的 peer', async (t) => {
  const req = request({ host: 'app.example' });
  const cases = [
    { admission: { rejection: 401 }, expected: 401 },
    { admission: { rejection: 403 }, expected: 403 },
    { admission: { rejection: 503 }, expected: 503 },
    { admission: { peer: viewer }, expected: 403 },
    { admission: { peer: abortedOwner }, expected: 401 },
    { admission: { peer: { principal: { kind: 'owner' } } }, expected: null },
  ] as const;
  for (const { admission, expected } of cases) {
    await t.test(JSON.stringify(admission), () => {
      const admit = t.mock.fn((_req: IncomingMessage) => admission);
      const guard = new HostSecurityGuard({ getConnectionFence: () => ({ admit }) });
      assert.equal(guard.rejectionCode(req), expected);
      assert.deepEqual(admit.mock.calls.map((call) => call.arguments), [[req]]);
    });
  }
});

test('D2-S2 admit 畸形结果与栅栏异常一律 403', async (t) => {
  for (const malformed of [undefined, null, true, {}, { rejection: 200 }, { peer: null }, { peer: {} }]) {
    await t.test(JSON.stringify(malformed) ?? 'undefined', () => {
      const admit = t.mock.fn(() => malformed as unknown as HostPeerAdmission);
      const guard = new HostSecurityGuard({ getConnectionFence: () => ({ admit }) });
      assert.equal(guard.rejectionCode(request()), 403);
      assert.equal(admit.mock.callCount(), 1);
    });
  }
  const throwingAdmit = new HostSecurityGuard({
    getConnectionFence: () => ({ admit() { throw new Error('admission unavailable'); } }),
  });
  const throwingLookup = new HostSecurityGuard({
    getConnectionFence() { throw new Error('connection unavailable'); },
  });
  assert.equal(throwingAdmit.rejectionCode(request()), 403);
  assert.equal(throwingLookup.rejectionCode(request()), 403);
});

test('D2-S2 非回环写保留 adminHosts，缺栅栏保留 trustedHosts', () => {
  const remote = { host: 'app.example:8443' };
  const admit = () => ({ peer: owner });
  const guarded = new HostSecurityGuard({
    getConnectionFence: () => ({ admit }),
    trustedHosts: ['app.example'],
  });
  const admin = new HostSecurityGuard({
    getConnectionFence: () => ({ admit }),
    adminHosts: ['app.example:8443'],
  });

  for (const method of ['POST', 'PUT', 'PATCH', 'DELETE']) {
    assert.equal(guarded.rejectionCode(request(remote, method)), 403, method);
    assert.equal(admin.rejectionCode(request(remote, method)), null, method);
  }
  const missing = new HostSecurityGuard({ trustedHosts: ['app.example:8443'] });
  assert.equal(missing.rejectionCode(request()), null);
  assert.equal(missing.rejectionCode(request(remote)), null);
  assert.equal(missing.rejectionCode(request({ host: 'off-list.example' })), 403);
});

type FollowRequest = Parameters<HostSessionController['follow']>[0];
type FollowScript = (signal: AbortSignal) => AsyncIterable<HostSessionFollowFrame>;

class SessionHost implements HostSessionController {
  readonly follows: FollowRequest[] = [];
  readonly cancels: string[] = [];
  readonly scripts: FollowScript[] = [];

  async list() {
    return { items: [] };
  }

  async create() {
    return { sessionId: 'created-session' };
  }

  async prompt() {
    return { accepted: true } as const;
  }

  cancel({ sessionId }: Parameters<HostSessionController['cancel']>[0]) {
    this.cancels.push(sessionId);
    return { accepted: true } as const;
  }

  follow(request: FollowRequest, signal: AbortSignal): AsyncIterable<HostSessionFollowFrame> {
    this.follows.push(request);
    const script = this.scripts.shift();
    assert.ok(script, 'A follow script must be registered for ' + request.address.sessionId);
    return script(signal);
  }

  enqueue(frames: readonly HostSessionFollowFrame[]) {
    this.scripts.push(async function* (signal) {
      for (const frame of frames) {
        if (signal.aborted) return;
        yield frame;
      }
    });
  }
}

const MAIN_SESSION = 'main-session';

function sessionFixture(t: TestContext, options: Omit<InProcessDshAgentOptions, 'controller' | 'workDir'> = {}) {
  const host = new SessionHost();
  const agent = new InProcessDshAgent({ controller: host, workDir: process.cwd(), ...options });
  t.after(() => agent.dispose());
  if (!options.watchSpontaneous) agent.bindSession(MAIN_SESSION);
  return { agent, host };
}

function snapshot(cursor = 0, fields: Partial<HostSessionFollowFrame> = {}): HostSessionFollowFrame {
  return { type: 'snapshot', cursor, records: [], hasMore: false, ...fields };
}

function event(seq: number, type: string, data: Record<string, unknown> = {}): HostSessionFollowFrame {
  return { type: 'event', event: { seq, type, data } };
}

function assistant(seq: number, text: string): HostSessionFollowFrame {
  return event(seq, 'assistant/message', { message: { content: [{ type: 'text', text }] } });
}

function end(seq: number, turn = 1): HostSessionFollowFrame {
  return event(seq, 'turn/end', { turn, reason: { kind: 'stop' } });
}

function catalog(seq: number, childId: string, name: string): HostSessionFollowFrame {
  return event(seq, 'subagent/catalog', { childId, name, label: name });
}

function agentTool(seq: number, name: 'send_message' | 'interrupt_agent', agent: string): HostSessionFollowFrame {
  return event(seq, 'tool/call', { name, callId: 'tool-' + seq, arguments: { agent } });
}

function replyWith({ host, agent }: ReturnType<typeof sessionFixture>, ...frames: HostSessionFollowFrame[]) {
  host.enqueue([snapshot(), ...frames]);
  return agent.reply('请处理这个任务');
}

function stageWatcher(t: TestContext, host: SessionHost, frames: readonly HostSessionFollowFrame[]) {
  let release!: () => void;
  let markConsumed!: () => void;
  const ready = new Promise<void>((resolve) => { release = resolve; });
  const consumed = new Promise<void>((resolve) => { markConsumed = resolve; });
  t.after(release);
  host.scripts.push(async function* (signal) {
    yield snapshot(100);
    await ready;
    for (const frame of frames) {
      if (signal.aborted) return;
      yield frame;
    }
    markConsumed();
  });
  return () => {
    release();
    return consumed;
  };
}

test('D2-S3 前台与常驻 watcher 的 follow 都显式激活会话', OPTIONS, async (t) => {
  const fixture = sessionFixture(t, { watchSpontaneous: true });
  const drain = stageWatcher(t, fixture.host, []);
  fixture.agent.bindSession(MAIN_SESSION);
  const reply = await replyWith(fixture, assistant(1, '语音前台回复'), end(2));
  await drain();

  assert.equal(reply.speech, '语音前台回复');
  assert.deepEqual(fixture.host.follows.map(({ address, activate }) => ({ address, activate })), [
    { address: { kind: 'session', sessionId: MAIN_SESSION }, activate: true },
    { address: { kind: 'session', sessionId: MAIN_SESSION }, activate: true },
  ]);
});

const priorTurnStart = { type: 'turn/start', seq: 7, data: { turn: 3 } };
const priorTurnEnd = { type: 'turn/end', seq: 8, data: { turn: 3, reason: { kind: 'stop' } } };

for (const [label, fields] of [
  ['assistantStream', { assistantStream: {} }],
  ['未闭合的 records', { records: [priorTurnStart, priorTurnEnd, { type: 'turn/start', seq: 9, data: { turn: 4 } }] }],
] as const) {
  test('D2-S3 忙态 snapshot 跳过上一轮收尾 · ' + label, OPTIONS, async (t) => {
    const { host, agent } = sessionFixture(t);
    const live: string[] = [];
    agent.attachLiveSink((text) => live.push(text));
    host.enqueue([
      snapshot(10, fields),
      assistant(11, '旧轮残余'),
      end(12, 4),
      event(13, 'turn/start', { turn: 5 }),
      assistant(14, '本轮答复'),
      end(15, 5),
    ]);

    const reply = await agent.reply('请排队回答');
    assert.equal(reply.speech, '本轮答复');
    assert.deepEqual(live, ['本轮答复']);
  });
}

test('D2-S3 已闭合 records 不会跳过本轮首个 turn/end', OPTIONS, async (t) => {
  const { host, agent } = sessionFixture(t);
  host.enqueue([
    snapshot(10, { records: [priorTurnStart, priorTurnEnd] }),
    assistant(11, '本轮答复'),
    end(12, 5),
    assistant(13, '下一轮答复'),
    end(14, 6),
  ]);

  assert.equal((await agent.reply('请直接回答')).speech, '本轮答复');
});

test('D2-S3 send_message 将 arguments.agent 的唯一名称解析为 childId', OPTIONS, async (t) => {
  const fixture = sessionFixture(t);
  await replyWith(fixture, catalog(1, 'child-1', 'researcher'), assistant(2, '已派出'), end(3));
  const reply = await replyWith(fixture, agentTool(4, 'send_message', 'researcher'), assistant(5, '继续查证'), end(6));
  assert.equal(reply.asyncDispatched, true);
  assert.equal(reply.asyncTargetId, 'child-1');
  assert.deepEqual(reply.asyncDispatches?.map(({ targetId }) => targetId), ['child-1']);
});

test('D2-S3 重名别名保持歧义，规范 ID 仍各自可用', OPTIONS, async (t) => {
  const fixture = sessionFixture(t);
  await replyWith(fixture,
    catalog(1, 'child-1', 'researcher'),
    catalog(2, 'child-2', 'researcher'),
    catalog(3, 'child-1', 'researcher'),
    assistant(4, '已派出'),
    end(5),
  );
  const ambiguous = await replyWith(fixture,
    agentTool(6, 'send_message', 'researcher'),
    assistant(7, '需要明确目标'),
    end(8),
  );
  assert.equal(ambiguous.asyncTargetId, undefined);
  assert.notEqual(ambiguous.asyncDispatched, true);

  for (const childId of ['child-1', 'child-2']) {
    const explicit = await replyWith(fixture, agentTool(9, 'send_message', childId), assistant(10, '继续查证'), end(11));
    assert.equal(explicit.asyncTargetId, childId);
  }
});

test('D2-S3 规范 childId 优先于另一 child 的同名别名', OPTIONS, async (t) => {
  const fixture = sessionFixture(t);
  await replyWith(fixture,
    catalog(1, 'child-1', 'researcher'),
    catalog(2, 'child-2', 'child-1'),
    assistant(3, '已派出'),
    end(4),
  );
  const reply = await replyWith(fixture, agentTool(5, 'send_message', 'child-1'), assistant(6, '继续查证'), end(7));
  assert.equal(reply.asyncTargetId, 'child-1');
  assert.deepEqual(reply.asyncDispatches?.map(({ targetId }) => targetId), ['child-1']);
});

for (const [label, reference, names, remaining] of [
  ['唯一别名', 'researcher', ['researcher', 'reviewer'], ['child-2']],
  ['歧义别名', 'researcher', ['researcher', 'researcher'], ['child-1', 'child-2']],
  ['规范 ID 优先', 'child-1', ['researcher', 'child-1'], ['child-2']],
] as const) {
  test('D2-S3 interrupt_agent 只停止解析到的目标 · ' + label, OPTIONS, async (t) => {
    const interrupts: string[] = [];
    const fixture = sessionFixture(t, {
      subagentController: { interrupt: (childId) => { interrupts.push(childId); } },
    });
    await replyWith(fixture,
      catalog(1, 'child-1', names[0]),
      catalog(2, 'child-2', names[1]),
      assistant(3, '已派出'),
      end(4),
    );

    const call = agentTool(5, 'interrupt_agent', reference);
    const reply = await replyWith(fixture,
      call,
      event(6, 'tool/result', { accepted: true, message: { toolCallId: 'tool-5' } }),
      assistant(7, '已处理停止请求'),
      end(8),
    );
    assert.equal(reply.asyncTargetId, undefined);
    assert.notEqual(reply.asyncDispatched, true);
    fixture.agent.cancelTurn();
    assert.deepEqual(interrupts.sort(), [...remaining]);
  });
}

test('D2-S3 interrupt_agent 不制造新的异步工作或吞掉已有正文', OPTIONS, async (t) => {
  const fixture = sessionFixture(t);
  await replyWith(fixture, catalog(1, 'child-1', 'researcher'), assistant(2, '已派出'), end(3));
  const reply = await replyWith(fixture,
    agentTool(4, 'interrupt_agent', 'researcher'),
    assistant(5, '已经停止查证'),
    event(6, 'user/message', { source: {
      kind: 'subagent-settled', senderSessionId: 'child-1', stopReason: 'aborted',
    } }),
    assistant(7, '[平静]'),
    end(8),
  );
  assert.equal(reply.speech, '已经停止查证');
  assert.notEqual(reply.asyncDispatched, true);
});

for (const operation of ['switch', 'reset'] as const) {
  test('D2-S3 会话边界清除名称别名 · ' + operation, OPTIONS, async (t) => {
    const fixture = sessionFixture(t);
    await replyWith(fixture, catalog(1, 'old-child', 'researcher'), assistant(2, '已派出'), end(3));

    if (operation === 'reset') {
      fixture.agent.reset();
      fixture.agent.bindSession(MAIN_SESSION);
    } else {
      fixture.agent.bindSession('second-session');
    }
    const stale = await replyWith(fixture, agentTool(4, 'send_message', 'researcher'), assistant(5, '继续'), end(6));
    assert.notEqual(stale.asyncTargetId, 'old-child');

    await replyWith(fixture, catalog(7, 'new-child', 'researcher'), assistant(8, '已派出'), end(9));
    const fresh = await replyWith(fixture, agentTool(10, 'send_message', 'researcher'), assistant(11, '继续'), end(12));
    assert.equal(fresh.asyncTargetId, 'new-child');
  });
}

function registeredJob(jobId = 'job-1'): HostSessionFollowFrame {
  return event(1, 'job/registered', { jobId, kind: 'pwsh', label: '验证构建' });
}

for (const [label, includeFinishedAt, includeSettledAt, seconds] of [
  ['finishedAt 优先', true, true, 20],
  ['回退 settledAt', false, true, 57],
  ['回退当前时间', false, false, 0],
] as const) {
  test('D2-S3 TaskMemo 使用宿主结算时间 · ' + label, OPTIONS, async (t) => {
    const now = Date.UTC(2026, 0, 1);
    t.mock.timers.enable({ apis: ['Date'], now });
    const fixture = sessionFixture(t, { now: () => now });
    await replyWith(fixture,
      registeredJob(),
      event(2, 'job/settled', {
        jobId: 'job-1',
        ...(includeFinishedAt ? { finishedAt: now - 20_000 } : {}),
        ...(includeSettledAt ? { settledAt: now - 57_000 } : {}),
      }),
      assistant(3, '构建完成'),
      end(4),
    );
    assert.equal(fixture.agent.hasActiveBackgroundWork(), false);
    assert.match(fixture.agent.taskStatus(), new RegExp('刚结束 pwsh「验证构建」（' + seconds + ' 秒前）', 'u'));
  });
}

test('D2-S3 只识别 0.3 子代理取消控制器', async (t) => {
  await t.test('拒绝 interruptByParent', () => {
    const legacy = { interruptByParent() {} };
    assert.equal(readSubagentController(hostContext({ subagents: legacy })), null);
  });
  for (const method of ['interrupt', 'interruptByUser'] as const) {
    await t.test(method, () => {
      const subagents = { [method]() {} };
      assert.equal(typeof readSubagentController(hostContext({ subagents }))?.[method], 'function');
    });
  }
});

for (const method of ['interrupt', 'interruptByUser', undefined] as const) {
  test('D2-S3 cancelTurn 子代理路由 · ' + (method ?? '无服务'), OPTIONS, async (t) => {
    const invoke = t.mock.fn((..._args: unknown[]) => ({ accepted: true }));
    const fixture = sessionFixture(t, {
      subagentController: method === undefined ? null : { [method]: invoke },
    });
    await replyWith(fixture, catalog(1, 'child-1', 'researcher'), assistant(2, '在查了'), end(3));
    assert.equal(fixture.agent.hasActiveBackgroundWork(), true);

    fixture.agent.cancelTurn();
    assert.deepEqual(fixture.host.cancels, []);
    const expected = method === 'interrupt'
      ? [['child-1', { kind: 'user' }]]
      : method === 'interruptByUser' ? [['child-1']] : [];
    assert.deepEqual(invoke.mock.calls.map(({ arguments: args }) => args), expected);
  });
}

for (const outcome of ['already-finished', 'job/not-found'] as const) {
  test('D2-S3 死作业从活跃任务移除 · ' + outcome, OPTIONS, async (t) => {
    const kill = t.mock.fn((_request: { sessionId: string; jobId: string }) => {
      if (outcome === 'job/not-found') {
        throw Object.assign(new Error('job/not-found'), { code: 'job/not-found' });
      }
      return Promise.resolve({ outcome: 'already-finished' });
    });
    const fixture = sessionFixture(t, { jobController: { kill } });
    await replyWith(fixture, registeredJob(), assistant(2, '运行中'), end(3));
    assert.equal(fixture.agent.hasActiveBackgroundWork(), true);
    assert.match(fixture.agent.taskStatus(), /验证构建/u);

    fixture.agent.cancelTurn();
    await new Promise<void>((resolve) => setImmediate(resolve));
    assert.equal(fixture.agent.hasActiveBackgroundWork(), false);
    assert.doesNotMatch(fixture.agent.taskStatus(), /在跑 1 个/u);
    fixture.agent.cancelTurn();
    assert.deepEqual(kill.mock.calls.map((call) => call.arguments), [[{ sessionId: MAIN_SESSION, jobId: 'job-1' }]]);
  });
}

test('D2-S3 jobs 服务发现与 jobController 缺失时的 kill 回退', OPTIONS, async (t) => {
  const kill = t.mock.fn((_jobId: string, _sessionId?: string, _reason?: string) => ({ outcome: 'requested' }));
  const jobs = { kill };
  const ctx = hostContext({ jobs });
  assert.equal(readJobController(ctx), null);
  await t.test('服务发现', () => {
    assert.equal(typeof readJobsService(ctx)?.kill, 'function');
  });
  await t.test('通过 jobsServiceOf 取消', async (subtest) => {
    const fixture = sessionFixture(subtest, { jobsServiceOf: () => jobs });
    await replyWith(fixture, registeredJob(), assistant(2, '运行中'), end(3));
    assert.equal(fixture.agent.hasActiveBackgroundWork(), true);
    fixture.agent.cancelTurn();
    assert.equal(kill.mock.callCount(), 1);
    const args = kill.mock.calls[0]?.arguments;
    assert.ok(args);
    assert.deepEqual(args.slice(0, 2), ['job-1', MAIN_SESSION]);
    assert.equal(args.length, 3);
    assert.ok(typeof args[2] === 'string' && args[2].trim() !== '');
  });
});

function replyWithFollowError(fixture: ReturnType<typeof sessionFixture>, failure: Error) {
  fixture.host.scripts.push(async function* () {
    yield snapshot();
    yield assistant(1, '已开始处理');
    throw failure;
  });
  return fixture.agent.reply('请开始');
}

function codedError(code: string): Error {
  return Object.assign(new Error('Host follow interrupted'), { code });
}

const hostileAbort = Object.defineProperty(codedError('ABORTED'), 'name', {
  get() { throw new Error('name getter must not escape classification'); },
});

for (const [label, failure] of [
  ['ABORTED', codedError('ABORTED')],
  ['ABORTED_BEFORE_DISPATCH', codedError('ABORTED_BEFORE_DISPATCH')],
  ['ABORT_ERR', codedError('ABORT_ERR')],
  ['TURN_ABORTED', codedError('TURN_ABORTED')],
  ['AbortError', Object.assign(new Error('Host follow interrupted'), { name: 'AbortError' })],
  ['嵌套 cause', new Error('Outer follow failed', { cause: new Error('Inner follow failed', { cause: codedError('ABORTED') }) })],
  ['remoteCode', Object.assign(new Error('Host follow interrupted'), { remoteCode: 'ABORTED_BEFORE_DISPATCH' })],
  ['敌意 getter', hostileAbort],
] as const) {
  test('D2-S3 宿主取消不作为失败抛出 · ' + label, OPTIONS, async (t) => {
    const fixture = sessionFixture(t);
    await assert.doesNotReject(replyWithFollowError(fixture, failure));
    assert.equal(fixture.agent.dshBusy(), false);
  });
}

for (const status of [429, 502]) {
  test('D2-S3 结构化 HTTP 失败优先于嵌套取消码 · ' + status, OPTIONS, async (t) => {
    const fixture = sessionFixture(t);
    const failure = Object.assign(new Error('Host follow failed with status ' + status, {
      cause: codedError('ABORTED'),
    }), { status });

    await assert.rejects(replyWithFollowError(fixture, failure), { message: failure.message });
  });
}

function notice(seq: number, source: Record<string, unknown>, text: string): HostSessionFollowFrame {
  return event(seq, 'user/message', { id: 'notice-' + seq, source, content: [{ type: 'text', text }] });
}

async function observeWatcher(t: TestContext, frames: readonly HostSessionFollowFrame[]) {
  const fixture = sessionFixture(t, { watchSpontaneous: true });
  const settled: HostSettledEvent[] = [];
  const announced: Array<{ speech: string; meta: AnnounceMeta | undefined }> = [];
  fixture.agent.setNativeSettledHandler((event) => settled.push(event));
  fixture.agent.setAnnouncer((speech, _emotion, meta) => announced.push({ speech, meta }));
  const drain = stageWatcher(t, fixture.host, frames);
  fixture.agent.bindSession(MAIN_SESSION);
  await drain();
  return { settled, announced };
}

for (const [stopReason, expected] of [
  ['aborted', undefined],
  ['error', 'failed'],
  ['refusal', 'failed'],
  ['completed', 'completed'],
  ['max-tokens', 'completed'],
  [undefined, 'completed'],
] as const) {
  test('D2-S3 原生 subagent-settled 的 stopReason · ' + (stopReason ?? '缺省'), OPTIONS, async (t) => {
    const childId = 'notice-child';
    const summary = '宿主登记的子代理终局摘要';
    const { settled, announced } = await observeWatcher(t, [
      event(101, 'turn/start', { turn: 1 }),
      notice(102, {
        kind: 'subagent-settled',
        senderSessionId: childId,
        ...(stopReason === undefined ? {} : { stopReason }),
        summary,
      }, '子代理已结束'),
      assistant(103, '子代理运行结果'),
      end(104),
    ]);

    if (expected === undefined) {
      assert.deepEqual(announced, []);
      assert.deepEqual(settled, []);
    } else {
      assert.deepEqual(settled, [{ targetId: childId, kind: 'continuable_subagent', status: expected, detail: summary }]);
      assert.deepEqual(announced.map(({ speech, meta }) => ({ speech, targetId: meta?.targetId })), [
        { speech: '子代理运行结果', targetId: childId },
      ]);
    }
  });
}

for (const [label, body, summary] of [
  ['正文', 'Completed background job job-result.', '构建完成'],
  ['summary 回退', '构建完成', 'Completed background job job-result.'],
] as const) {
  test('D2-S3 tool-jobs 通知没有 source.jobId 时仍绑定终局 · ' + label, OPTIONS, async (t) => {
    const { settled, announced } = await observeWatcher(t, [
      event(101, 'job/settled', { jobId: 'job-result', owner: MAIN_SESSION, status: 'completed' }),
      event(102, 'job/settled', { jobId: 'unrelated-job', owner: MAIN_SESSION, status: 'failed' }),
      event(103, 'turn/start', { turn: 1 }),
      notice(104, { kind: 'tool-jobs', form: 'notice', summary }, body),
      assistant(105, '构建验证已结束'),
      end(106),
    ]);

    assert.equal(settled.length, 2);
    assert.deepEqual(announced.map(({ speech, meta }) => ({
      speech, targetId: meta?.targetId, sourceKind: meta?.sourceKind, status: meta?.status,
    })), [{
      speech: '构建验证已结束', targetId: 'job-result', sourceKind: 'tool-jobs', status: 'completed',
    }]);
  });
}

test('D2-S4 package.json 声明纯 DSH 0.3 的 Node、宿主和 Cordis 依赖范围', async (t) => {
  const manifest = JSON.parse(readFileSync(new URL('../package.json', import.meta.url), 'utf8')) as
    Record<string, Record<string, string> | undefined>;
  for (const [section, key, value] of [
    ['engines', 'node', '^24.22.3 || >=26.13.1'],
    ['engines', 'dsh', '>=0.3.0-alpha.1 <0.4.0-0'],
    ['dependencies', '@deepseek-ai/schemastery', '^3.20.1'],
    ['peerDependencies', '@deepseek-ai/cordis', '^4.2.1'],
    ['devDependencies', '@deepseek-ai/cordis', '^4.2.1'],
  ] as const) {
    await t.test(section + '.' + key, () => assert.equal(manifest[section]?.[key], value));
  }
});

test('D2-S4 README 标明 Node 24/26 与 DSH 0.3 宿主要求', async (t) => {
  const readme = readFileSync(new URL('../README.md', import.meta.url), 'utf8').replace(/[*\x60]/gu, '');
  await t.test('移除 Node 22 要求和徽章', () => {
    const oldRequirement = /\bnode(?:\.js)?[\s-]*(?:(?:>=|≥|%3e%3d|v)\s*)*22\b/iu;
    assert.equal(oldRequirement.test(readme), false, 'README still advertises Node 22');
  });
  await t.test('说明 Node 24 与 26', () => {
    const prose = readme.split(/\r?\n/u).filter((line) => !line.includes('shields.io')).join('\n');
    assert.equal(/\bnode(?:\.js)?[^\n]*\b24\b/iu.test(prose), true, 'README must document Node 24');
    assert.equal(/\bnode(?:\.js)?[^\n]*\b26\b/iu.test(prose), true, 'README must document Node 26');
  });
  await t.test('说明 DSH 0.3', () => {
    assert.equal(/\bdsh[^\n]{0,60}\b0\.3\b/iu.test(readme), true, 'README must document DSH 0.3');
  });
});
