/**
 * 子代理取消根治（S1/S2/S3）与热词打包（S10）。
 *
 * - S1：宿主 `ctx.subagents` 的发现规则，以及构造之后才注册的服务在取消瞬间仍能取到。
 * - S2：有宿主子代理控制器时真正中断子代理，绝不把注定报错的 `sessionController.cancel`
 *   打在子代理会话上；同步 / 异步失败都留下明确日志，同步失败不丢子代理。
 * - S3：用户取消过的子代理，其后续 `subagent-settled` 自发轮不得再播报或进离线队列。
 * - S10：`npm test` 先跑 sync-voice，包内 `src/voice/runtime/asr-context.ts` 必须自带
 *   仓根 `docs/hotwords.txt` 的静态热词。
 */
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { test } from 'node:test';

import { readSubagentController } from '../src/host-lifecycle.ts';
import {
  InProcessDshAgent,
  type HostJobController,
  type HostPromptPart,
  type HostSessionController,
  type HostSessionFollowFrame,
  type HostSessionSummary,
  type HostSubagentController,
} from '../src/in-process-agent.ts';
import type { AnnounceStore } from '../src/voice/announce-store.ts';
import { loadRefineHotwords } from '../src/voice/runtime/asr-context.ts';

const WORK = 'C:/voice-work';
const OPTS = { timeout: 5_000 };

function delay(ms: number): Promise<void> {
  return new Promise((resolve) => {
    setTimeout(resolve, ms);
  });
}

async function until(ready: () => boolean): Promise<void> {
  const deadline = Date.now() + 2_000;
  while (!ready()) {
    if (Date.now() > deadline) throw new Error('条件没有在 2s 内成立');
    await delay(5);
  }
}

function whenAborted(signal: AbortSignal): Promise<void> {
  if (signal.aborted) return Promise.resolve();
  return new Promise((resolve) => {
    signal.addEventListener('abort', () => { resolve(); }, { once: true });
  });
}

function plainFrames(text: string, cursor = 1): HostSessionFollowFrame[] {
  return [
    { type: 'snapshot', cursor, records: [], hasMore: false },
    {
      type: 'assistant-stream',
      frame: { type: 'chunk', chunk: { type: 'text-delta', text } },
    },
    {
      type: 'event',
      event: {
        type: 'assistant/message',
        seq: cursor + 1,
        data: { message: { content: [{ type: 'text', text }] } },
      },
    },
    {
      type: 'event',
      event: {
        type: 'turn/end',
        seq: cursor + 2,
        data: { turn: 1, reason: { kind: 'stop' } },
      },
    },
  ];
}

function eventFrame(
  seq: number,
  type: string,
  data: Record<string, unknown>,
  sessionId = 'sess-1',
): HostSessionFollowFrame {
  return { type: 'event', event: { type, seq, sessionId, data } };
}

function assistantFrame(seq: number, text: string): HostSessionFollowFrame {
  return eventFrame(seq, 'assistant/message', {
    message: { content: [{ type: 'text', text }] },
  });
}

/** 常驻看门狗是长寿流：先推 snapshot 开流，之后由用例逐段推进自发轮。 */
class LiveFollow {
  private readonly frames: HostSessionFollowFrame[] = [];
  private wake: (() => void) | null = null;
  private ended = false;
  private sawAbort = false;

  get closed(): boolean {
    return this.ended;
  }

  get aborted(): boolean {
    return this.sawAbort;
  }

  push(frame: HostSessionFollowFrame): void {
    this.frames.push(frame);
    const wake = this.wake;
    this.wake = null;
    wake?.();
  }

  stream(signal: AbortSignal): AsyncIterable<HostSessionFollowFrame> {
    const self = this;
    return {
      async *[Symbol.asyncIterator]() {
        try {
          while (!signal.aborted) {
            if (self.frames.length === 0) {
              await Promise.race([
                new Promise<void>((resolve) => { self.wake = resolve; }),
                whenAborted(signal),
              ]);
              continue;
            }
            const frame = self.frames.shift();
            if (frame !== undefined) yield frame;
          }
        } finally {
          self.ended = true;
          self.sawAbort = signal.aborted;
        }
      },
    };
  }
}

class MockController implements HostSessionController {
  readonly cancels: Array<{ sessionId: string }> = [];
  readonly follows: string[] = [];
  items: HostSessionSummary[] = [];
  /** 这些子会话 id 的 `cancel` 返回 rejected Promise，用来验证旧回退不吞错。 */
  rejectCancelFor: string | null = null;
  cancelError: Error = new Error('取消被宿主拒绝');

  private readonly scripts: Array<(signal: AbortSignal) => AsyncIterable<HostSessionFollowFrame>> = [];
  private created = 0;

  enqueue(frames: readonly HostSessionFollowFrame[]): void {
    this.scripts.push((signal) => replayFrames(frames, signal));
  }

  enqueueScript(script: (signal: AbortSignal) => AsyncIterable<HostSessionFollowFrame>): void {
    this.scripts.push(script);
  }

  list(
    _request: Record<string, never>,
    _signal: AbortSignal,
  ): Promise<{ readonly items: readonly HostSessionSummary[] }> {
    return Promise.resolve({ items: this.items });
  }

  create(
    request: { readonly cwd?: string; readonly sessionId?: string; readonly agentPreset?: string },
  ): Promise<{ readonly sessionId: string }> {
    this.created += 1;
    return Promise.resolve({ sessionId: request.sessionId ?? `sess-${this.created}` });
  }

  prompt(
    _request: {
      readonly requestId: string;
      readonly sessionId: string;
      readonly mode: 'queue' | 'steer';
      readonly content: readonly HostPromptPart[];
      readonly clientTimeZone?: string;
    },
    _signal: AbortSignal,
  ): Promise<{ readonly accepted: true }> {
    return Promise.resolve({ accepted: true });
  }

  cancel(
    request: { readonly sessionId: string },
  ): { readonly accepted: true } | Promise<{ readonly accepted: true }> {
    this.cancels.push({ sessionId: request.sessionId });
    if (this.rejectCancelFor === request.sessionId) {
      return Promise.reject(this.cancelError);
    }
    return { accepted: true };
  }

  follow(
    request: {
      readonly address: { readonly kind: 'session'; readonly sessionId: string };
      readonly assistantStream?: true;
      readonly maxMessages?: number;
    },
    signal: AbortSignal,
  ): AsyncIterable<HostSessionFollowFrame> {
    this.follows.push(request.address.sessionId);
    const script = this.scripts.shift();
    if (script === undefined) {
      throw new Error(`没有为 ${request.address.sessionId} 准备 follow 脚本`);
    }
    return script(signal);
  }
}

function replayFrames(
  frames: readonly HostSessionFollowFrame[],
  signal: AbortSignal,
): AsyncIterable<HostSessionFollowFrame> {
  return {
    async *[Symbol.asyncIterator]() {
      for (const frame of frames) {
        if (signal.aborted) return;
        yield frame;
      }
    },
  };
}

type HostContext = Parameters<typeof readSubagentController>[0];

function hostContext(services: Record<string, unknown>): HostContext {
  return {
    get(name: string): unknown {
      return services[name];
    },
  } as unknown as HostContext;
}

/**
 * 跑一轮 async-first 派活：主轮注册一个子代理（可选再注册一个后台 job），
 * 然后用 `[ASYNC]` + `turn/end` 立即释放主对话。
 */
async function replyWithAsyncChild(
  mock: MockController,
  agent: InProcessDshAgent,
  cursor: number,
  childId: string,
  label: string,
  jobId?: string,
): Promise<void> {
  const frames: HostSessionFollowFrame[] = [
    { type: 'snapshot', cursor, records: [], hasMore: false },
    eventFrame(cursor + 1, 'subagent/catalog', { childId, label }),
  ];
  if (jobId !== undefined) {
    frames.push(eventFrame(cursor + 2, 'job/registered', {
      jobId,
      kind: 'pwsh',
      label: 'grep 日志',
    }));
  }
  frames.push(assistantFrame(cursor + 3, '[平静][ASYNC]'));
  frames.push(eventFrame(cursor + 4, 'turn/end', { turn: 1, reason: { kind: 'stop' } }));
  mock.enqueue(frames);
  const view = await agent.reply(`去查 ${label}`);
  assert.equal(view.asyncDispatched, true);
}

/** 推一轮由 `subagent-settled` 唤醒的自发轮：用户消息 + 正文 + turn/end。 */
function pushSettledTurn(
  watcher: LiveFollow,
  seq: number,
  childId: string,
  body: string,
): void {
  watcher.push(eventFrame(seq, 'turn/start', { turn: seq }));
  watcher.push(eventFrame(seq + 1, 'user/message', {
    message: { content: [{ type: 'text', text: '[subagent-settled]' }] },
    source: { kind: 'subagent-settled', form: 'notice', senderSessionId: childId },
  }));
  watcher.push(assistantFrame(seq + 2, body));
  watcher.push(eventFrame(seq + 3, 'turn/end', { turn: seq, reason: { kind: 'stop' } }));
}

class FakeAnnounceStore {
  readonly pushed: Array<{ readonly text: string; readonly emotion: string | undefined }> = [];

  push(text: string, emotion?: string): number {
    this.pushed.push({ text, emotion });
    return this.pushed.length;
  }
}

interface WatchedOptions {
  readonly announceStore?: AnnounceStore | null;
  readonly subagentController?: HostSubagentController | null;
  readonly log?: (line: string) => void;
}

async function startWatched(options: WatchedOptions = {}): Promise<{
  agent: InProcessDshAgent;
  mock: MockController;
  watcher: LiveFollow;
}> {
  const mock = new MockController();
  const watcher = new LiveFollow();
  const agent = new InProcessDshAgent({
    controller: mock,
    workDir: WORK,
    watchSpontaneous: true,
    ...options,
  });
  mock.enqueueScript((signal) => watcher.stream(signal));
  mock.enqueue(plainFrames('在的', 1));
  await agent.reply('在吗');
  watcher.push({ type: 'snapshot', cursor: 100, records: [], hasMore: false });
  await delay(20);
  return { agent, mock, watcher };
}

/** 捕获这段时间里真正没人处理的 Promise 拒绝；实现正确时应当为空。 */
async function captureUnhandled(run: () => Promise<void>): Promise<unknown[]> {
  const seen: unknown[] = [];
  const handler = (reason: unknown): void => { seen.push(reason); };
  process.on('unhandledRejection', handler);
  try {
    await run();
    await delay(50);
  } finally {
    process.off('unhandledRejection', handler);
  }
  return seen;
}

// ------------------------------------------------------------------ S1

test('S1 readSubagentController 认 interrupt / interruptByParent，缺服务或形状不符时为 null', OPTS, () => {
  const withInterrupt = readSubagentController(hostContext({
    subagents: { interrupt: () => ({ accepted: true }) },
  }));
  assert.notEqual(withInterrupt, null);
  assert.equal(typeof withInterrupt?.interrupt, 'function');

  const withByParent = readSubagentController(hostContext({
    subagents: { interruptByParent: () => ({ accepted: true }) },
  }));
  assert.notEqual(withByParent, null);
  assert.equal(typeof withByParent?.interruptByParent, 'function');

  const full = readSubagentController(hostContext({
    subagents: {
      interrupt: () => ({ accepted: true }),
      interruptByParent: () => ({ accepted: true }),
    },
  }));
  assert.notEqual(full, null);
  assert.equal(typeof full?.interrupt, 'function');
  assert.equal(typeof full?.interruptByParent, 'function');

  assert.equal(readSubagentController(hostContext({})), null);
  assert.equal(readSubagentController(hostContext({ subagents: null })), null);
  assert.equal(readSubagentController(hostContext({ subagents: {} })), null);
  assert.equal(readSubagentController(hostContext({ subagents: { interrupt: 'nope' } })), null);
  assert.equal(readSubagentController(hostContext({ subagents: { interruptByParent: 1 } })), null);
});

test('S1 构造后才注册的 subagent / job 控制器，在无票据取消瞬间仍能取到', OPTS, async () => {
  const mock = new MockController();
  const interrupts: Array<{ readonly childId: string; readonly reason: unknown }> = [];
  const kills: Array<{ readonly sessionId: string; readonly jobId: string }> = [];
  let subagents: HostSubagentController | null = null;
  let jobs: HostJobController | null = null;
  const agent = new InProcessDshAgent({
    controller: mock,
    workDir: WORK,
    subagentControllerOf: () => subagents,
    jobControllerOf: () => jobs,
  });
  await replyWithAsyncChild(mock, agent, 1, 'child-1', '查天气', 'j1');
  assert.equal(agent.taskStatus().includes('子代理「查天气」'), true);

  // 构造时两个 getter 都还是 null；取消前宿主才把服务真正注册进来。
  subagents = {
    interrupt(childId, reason) {
      interrupts.push({ childId, reason });
      return { accepted: true };
    },
  };
  jobs = {
    kill(request) {
      kills.push({ sessionId: request.sessionId, jobId: request.jobId });
      return { accepted: true };
    },
  };

  agent.cancelTurn();
  await delay(10);

  assert.deepEqual(interrupts, [
    { childId: 'child-1', reason: { kind: 'user', parentSessionId: 'sess-1' } },
  ]);
  assert.deepEqual(kills, [{ sessionId: 'sess-1', jobId: 'j1' }]);
  assert.deepEqual(mock.cancels, []);
});

// ------------------------------------------------------------------ S2

test('S2 有 interrupt 时按用户取消子代理，绝不再调 sessionController.cancel', OPTS, async () => {
  const mock = new MockController();
  const interrupts: Array<{ readonly childId: string; readonly reason: unknown }> = [];
  const byParent: string[] = [];
  const kills: Array<{ readonly sessionId: string; readonly jobId: string }> = [];
  const agent = new InProcessDshAgent({
    controller: mock,
    workDir: WORK,
    subagentController: {
      interrupt(childId, reason) {
        interrupts.push({ childId, reason });
        return { accepted: true };
      },
      interruptByParent(childId, parentSessionId, mode) {
        byParent.push(`${childId}/${parentSessionId}/${mode}`);
        return { accepted: true };
      },
    },
    jobController: {
      kill(request) {
        kills.push({ sessionId: request.sessionId, jobId: request.jobId });
        return { accepted: true };
      },
    },
  });
  await replyWithAsyncChild(mock, agent, 1, 'child-1', '查天气', 'j1');

  agent.cancelTurn();
  await delay(10);

  assert.deepEqual(interrupts, [
    { childId: 'child-1', reason: { kind: 'user', parentSessionId: 'sess-1' } },
  ]);
  assert.deepEqual(byParent, []);
  assert.deepEqual(kills, [{ sessionId: 'sess-1', jobId: 'j1' }]);
  assert.deepEqual(mock.cancels, []);
});

test('S2 仅有 interruptByParent 时按 continuable 模式中断', OPTS, async () => {
  const mock = new MockController();
  const byParent: Array<{
    readonly childId: string;
    readonly parentSessionId: string;
    readonly mode: 'continuable';
  }> = [];
  const agent = new InProcessDshAgent({
    controller: mock,
    workDir: WORK,
    subagentController: {
      interruptByParent(childId, parentSessionId, mode) {
        byParent.push({ childId, parentSessionId, mode });
        return { accepted: true };
      },
    },
  });
  await replyWithAsyncChild(mock, agent, 1, 'child-1', '查天气');

  agent.cancelTurn();
  await delay(10);

  assert.deepEqual(byParent, [
    { childId: 'child-1', parentSessionId: 'sess-1', mode: 'continuable' },
  ]);
  assert.deepEqual(mock.cancels, []);
});

test('S2 interrupt 的异步拒绝必须进日志，且不产生 unhandledRejection', OPTS, async () => {
  const mock = new MockController();
  const logs: string[] = [];
  const agent = new InProcessDshAgent({
    controller: mock,
    workDir: WORK,
    log: (line) => { logs.push(line); },
    subagentController: {
      interrupt() {
        return Promise.reject(new Error('宿主拒绝中断子代理'));
      },
    },
  });
  await replyWithAsyncChild(mock, agent, 1, 'child-1', '查天气');

  const rejections = await captureUnhandled(() => {
    agent.cancelTurn();
    return Promise.resolve();
  });

  assert.deepEqual(rejections, []);
  assert.equal(
    logs.some((line) => line.includes('child-1') && line.includes('宿主拒绝中断子代理')),
    true,
  );
  assert.deepEqual(mock.cancels, []);
});

test('S2 interrupt 同步抛错要记日志，子代理仍留在活跃集合里可重试', OPTS, async () => {
  const mock = new MockController();
  const logs: string[] = [];
  const calls: string[] = [];
  let attempt = 0;
  const agent = new InProcessDshAgent({
    controller: mock,
    workDir: WORK,
    log: (line) => { logs.push(line); },
    subagentController: {
      interrupt(childId) {
        attempt += 1;
        calls.push(childId);
        if (attempt === 1) throw new Error('宿主中断服务暂时不可用');
        return { accepted: true };
      },
    },
  });
  await replyWithAsyncChild(mock, agent, 1, 'child-1', '深挖资料');

  agent.cancelTurn();
  await delay(10);

  assert.equal(
    logs.some((line) => line.includes('child-1') && line.includes('宿主中断服务暂时不可用')),
    true,
  );
  const afterFailure = agent.taskStatus();
  assert.equal(afterFailure.includes('子代理「深挖资料」'), true);
  assert.equal(afterFailure.includes('还没回结果'), true);

  // 同步失败没有被误忘：再取消一次仍会重试同一个 childId。
  agent.cancelTurn();
  await delay(10);
  assert.deepEqual(calls, ['child-1', 'child-1']);
  assert.equal(agent.taskStatus().includes('子代理「深挖资料」'), false);
  assert.deepEqual(mock.cancels, []);
});

test('S2 未注入 subagentController 时保留旧回退，异步拒绝也要进日志', OPTS, async () => {
  const mock = new MockController();
  mock.rejectCancelFor = 'child-1';
  mock.cancelError = new Error('会话控制器拒绝取消子代理');
  const logs: string[] = [];
  const agent = new InProcessDshAgent({
    controller: mock,
    workDir: WORK,
    log: (line) => { logs.push(line); },
  });
  await replyWithAsyncChild(mock, agent, 1, 'child-1', '查天气');

  const rejections = await captureUnhandled(() => {
    agent.cancelTurn();
    return Promise.resolve();
  });

  assert.deepEqual(rejections, []);
  assert.deepEqual(mock.cancels, [{ sessionId: 'child-1' }]);
  assert.equal(
    logs.some((line) => line.includes('child-1') && line.includes('会话控制器拒绝取消子代理')),
    true,
  );
});

// ------------------------------------------------------------------ S3

test('S3 取消后的 subagent-settled 不写离线播报，另一子代理照常入队', OPTS, async () => {
  const store = new FakeAnnounceStore();
  const interrupts: string[] = [];
  const detached: unknown[] = [];
  const { agent, mock, watcher } = await startWatched({
    announceStore: store as unknown as AnnounceStore,
    subagentController: {
      interrupt(childId) {
        interrupts.push(childId);
        return { accepted: true };
      },
    },
  });
  agent.setDetachedAnswerSink((...args: unknown[]) => { detached.push(args); });

  await replyWithAsyncChild(mock, agent, 10, 'child-1', '查天气');
  agent.cancelTurn();
  await delay(20);
  assert.deepEqual(interrupts, ['child-1']);

  pushSettledTurn(watcher, 201, 'child-1', '[开心]第一个查完了');
  await delay(100);
  assert.deepEqual(store.pushed, []);
  assert.deepEqual(detached, []);

  // 对照：没被用户取消的子代理仍要正常进离线待补播。
  await replyWithAsyncChild(mock, agent, 20, 'child-2', '查汇率');
  pushSettledTurn(watcher, 301, 'child-2', '[开心]第二个查完了');
  await until(() => store.pushed.length === 1);
  assert.deepEqual(store.pushed, [{ text: '第二个查完了', emotion: 'happy' }]);
  assert.deepEqual(detached, []);
  agent.dispose();
});

test('S3 取消后的 subagent-settled 不回调实时播报，另一子代理照常播报', OPTS, async () => {
  const announced: Array<{
    readonly speech: string;
    readonly emotion: string | undefined;
    readonly targetId: string | undefined;
  }> = [];
  const detached: unknown[] = [];
  const interrupts: string[] = [];
  const { agent, mock, watcher } = await startWatched({
    subagentController: {
      interrupt(childId) {
        interrupts.push(childId);
        return { accepted: true };
      },
    },
  });
  agent.setAnnouncer((speech, emotion, meta) => {
    announced.push({ speech, emotion, targetId: meta?.targetId });
  });
  agent.setDetachedAnswerSink((...args: unknown[]) => { detached.push(args); });

  await replyWithAsyncChild(mock, agent, 10, 'child-1', '查天气');
  agent.cancelTurn();
  await delay(20);
  assert.deepEqual(interrupts, ['child-1']);

  pushSettledTurn(watcher, 201, 'child-1', '[开心]第一个查完了');
  await delay(100);
  assert.deepEqual(announced, []);
  assert.deepEqual(detached, []);

  // 对照：没被取消的子代理仍要正常实时播报，且带上目标 id。
  await replyWithAsyncChild(mock, agent, 20, 'child-2', '查汇率');
  pushSettledTurn(watcher, 301, 'child-2', '[开心]第二个查完了');
  await until(() => announced.length === 1);
  assert.deepEqual(announced, [
    { speech: '第二个查完了', emotion: 'happy', targetId: 'child-2' },
  ]);
  assert.deepEqual(detached, []);
  agent.dispose();
});

// ------------------------------------------------------------------ S10

test('S10 同步产物不传 memoryHints 也带仓根静态热词，关闭开关时为空串', OPTS, () => {
  const rootWords = readFileSync(new URL('../../../docs/hotwords.txt', import.meta.url), 'utf8')
    .split(/\r?\n/u)
    .map((line) => line.trim())
    .filter((line) => line !== '' && !line.startsWith('#'));

  const refined = loadRefineHotwords('', {});
  assert.notEqual(refined.trim(), '');

  // 取仓根热词表里分散的几项：证明包内产物带的是那份表，而不只是一两个词。
  const produced = new Set(refined.split(/\s+/u).filter((word) => word !== ''));
  for (const index of [0, 4, 5, 10, 20, 30, 40, rootWords.length - 1]) {
    const word = rootWords[index];
    if (word !== undefined) {
      assert.equal(produced.has(word), true, `同步后的热词缺少「${word}」`);
    }
  }

  assert.equal(loadRefineHotwords('', { VOICE_REFINE_ASR_CORPUS: '0' }), '');
});
