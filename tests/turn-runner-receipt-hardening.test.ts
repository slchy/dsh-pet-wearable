/**
 * A1：`TurnRunner` 未缓存回执的异步边界加固。
 *
 * 三条永久契约：
 * 1. 未缓存回执的合成失败只影响回执本身：不得漏成 unhandledRejection，
 *    对话相位仍停在 thinking，本轮正式回答照常完成并结算。
 * 2. 未缓存回执在首个非空音频块到达前不算「出声」，相位保持 thinking；
 *    首个非空块到达后立即进入 speaking（且只占回执的 speaking），
 *    从这一刻起用户的下一句才是插话。
 * 3. 用户插话作废本轮后，引擎以 AbortError 结束迭代不能吞掉已产出的残句：
 *    `run()` 返回非空 TurnResult（interrupted=true），残句留给续话层，
 *    而不是按失败轮返回 null。
 */
import assert from 'node:assert/strict';
import { test } from 'node:test';

import { SystemClock } from '../src/app/clock.ts';
import { DialogFsm } from '../src/dialog-fsm.ts';
import type { FastVoiceEngine } from '../src/engine-contract.ts';
import { EVENTS } from '../src/events.ts';
import type { AgentProvider, TtsProvider } from '../src/providers.ts';
import { TurnRunner, type TurnResult } from '../src/turn-runner.ts';

const RECEIPT = '我看看。';
const ANSWER = '订单查到了，明天到。';

/** 10 ms @ 24 kHz PCM16：足够触发首块，又不会让播放等待拖慢测试 */
const SHORT_CHUNK = Buffer.alloc(480, 1);
/** 100 ms @ 24 kHz PCM16：给「首块之后立刻 speaking」留出可观测窗口 */
const RECEIPT_CHUNK = Buffer.alloc(4_800, 1);

/**
 * 独立 `node <file>` 运行（如 Node 22 矩阵）时，`SystemClock.after` 的 `unref()`
 * 会让事件循环在 `TurnRunner` 的播放轮询计时器到点前提前退出；单测使用保活版时钟。
 */
class TestClock extends SystemClock {
  override after(ms: number, fn: () => void): () => void {
    const timer = setTimeout(fn, ms);
    return () => { clearTimeout(timer); };
  }
}

const clock = new TestClock();

const tick = (): Promise<void> => new Promise((resolve) => { setImmediate(resolve); });
const wait = (ms: number): Promise<void> => new Promise((resolve) => { setTimeout(resolve, ms); });

interface Gate {
  readonly promise: Promise<void>;
  readonly open: () => void;
}

function gate(): Gate {
  let open: () => void = () => { throw new Error('gate 尚未挂上'); };
  const promise = new Promise<void>((resolve) => { open = resolve; });
  return { promise, open: () => { open(); } };
}

async function waitFor(predicate: () => boolean, timeoutMs = 1_000): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  while (!predicate()) {
    if (Date.now() >= deadline) {
      return;
    }
    await wait(5);
  }
}

interface RigParts {
  readonly agent: AgentProvider;
  readonly tts: TtsProvider;
  readonly engine?: FastVoiceEngine;
}

interface Rig {
  readonly fsm: DialogFsm;
  readonly runner: TurnRunner;
  readonly sends: number[];
  /** 每个非空音频块下发那一刻的相位 */
  readonly stateAtSend: string[];
  readonly events: Array<{ name: string; data: Record<string, unknown> }>;
  readonly logs: string[];
}

function makeRig(parts: RigParts): Rig {
  const sends: number[] = [];
  const stateAtSend: string[] = [];
  const events: Array<{ name: string; data: Record<string, unknown> }> = [];
  const logs: string[] = [];
  const fsm = new DialogFsm((line) => { logs.push(line); }, { now: () => clock.now() });
  const runner = new TurnRunner({
    clock,
    agent: parts.agent,
    tts: parts.tts,
    ...(parts.engine === undefined ? {} : { engine: parts.engine }),
    downlink: {
      sendAudio: (chunk) => {
        sends.push(chunk.length);
        if (chunk.length > 0) {
          stateAtSend.push(fsm.state);
        }
      },
      sendControl: () => {},
    },
    fsm,
    playbackTailMs: 0,
    onEvent: (name, data) => { events.push({ name, data: data ?? {} }); },
    onTurnFinished: () => {},
    log: (line) => { logs.push(line); },
  });
  return { fsm, runner, sends, stateAtSend, events, logs };
}

function unusedAgent(): AgentProvider {
  return {
    name: 'unused',
    reply: async () => ({ text: '', speech: '' }),
  };
}

function unusedTts(): TtsProvider {
  return {
    name: 'unused',
    sampleRate: 24_000,
    async *synthesize() { yield SHORT_CHUNK; },
  };
}

test(
  '未缓存回执合成抛错：不产生 unhandledRejection，保持 thinking，正式回答照常完成',
  { timeout: 5_000 },
  async () => {
    const unhandled: unknown[] = [];
    const onUnhandled = (reason: unknown): void => { unhandled.push(reason); };
    process.on('unhandledRejection', onUnhandled);

    const attempts: string[] = [];
    const receiptFailed = gate();
    const answerGate = gate();
    let speakReceipt: () => void = () => {};

    const tts: TtsProvider = {
      name: 'fake',
      sampleRate: 24_000,
      async *synthesize(text) {
        attempts.push(text);
        if (text === RECEIPT) {
          receiptFailed.open();
          throw new Error('回执合成失败');
        }
        yield SHORT_CHUNK;
      },
    };
    const agent: AgentProvider = {
      name: 'fake',
      reply: async () => {
        speakReceipt();
        await answerGate.promise;
        return { text: ANSWER, speech: ANSWER };
      },
    };
    const rig = makeRig({ agent, tts });
    speakReceipt = () => { rig.runner.speakReceipt(RECEIPT); };

    let stateDuringFailure: string | null = null;
    try {
      const running = rig.runner.run('帮我查一下订单');
      try {
        await receiptFailed.promise;
        // rejection 落进 catch/finally 之前还隔着微任务；等它处理完再读相位
        await wait(30);
        stateDuringFailure = rig.fsm.state;
      } finally {
        answerGate.open();
      }
      const result: TurnResult | null = await running;
      await tick();
      await tick();

      assert.equal(
        stateDuringFailure,
        'thinking',
        `回执没有合成出声音就不能提前进 speaking，实际 ${stateDuringFailure}`,
      );
      assert.equal(
        unhandled.length,
        0,
        '回执合成失败必须被自己的 try/catch 接住，不能漏成进程级 unhandledRejection',
      );
      assert.ok(
        result,
        `正式回答应当照常返回 TurnResult，实际 null；日志：${JSON.stringify(rig.logs)}`,
      );
      assert.equal(result.interrupted, false, '这不是插话，正式回答应正常完成');
      assert.equal(result.speech, ANSWER, '正式回答的文本不能被回执失败吞掉');
      assert.ok(result.audioBytes > 0, '正式回答应当照常下发音频');

      const end = rig.events.filter((event) => event.name === EVENTS.turnEnd).at(-1);
      assert.ok(
        end,
        `正式回答应当有 turn.end，实际事件：${JSON.stringify(rig.events.map((event) => event.name))}`,
      );
      assert.notEqual(end.data['failed'], true, '回执失败不能把整轮记成失败');
      assert.equal(
        attempts.filter((text) => text === RECEIPT).length,
        1,
        '未缓存回执只尝试合成一次，失败也不能进缓存',
      );
    } finally {
      process.off('unhandledRejection', onUnhandled);
      answerGate.open();
      rig.fsm.close();
    }
  },
);

test(
  '未缓存回执：首块音频之前保持 thinking，首块到达立即进入 speaking',
  { timeout: 5_000 },
  async () => {
    const firstChunk = gate();
    const tts: TtsProvider = {
      name: 'fake',
      sampleRate: 24_000,
      async *synthesize() {
        // 空块不是「出声」：它不能提前把相位推进 speaking
        yield Buffer.alloc(0);
        await firstChunk.promise;
        yield RECEIPT_CHUNK;
      },
    };
    const rig = makeRig({ agent: unusedAgent(), tts });
    try {
      assert.ok(rig.fsm.beginTurn(), '应当能开一轮');
      assert.equal(rig.fsm.state, 'thinking');
      assert.equal(rig.runner.speakReceipt(RECEIPT), true, '缓存未命中时回执应当被接受');

      // 让空块进入合成循环，并停在首个非空块之前
      await tick();
      await tick();
      assert.equal(
        rig.fsm.state,
        'thinking',
        `首个非空音频块之前不能提前进 speaking（否则用户正常说话会被误判插话），实际 ${rig.fsm.state}`,
      );
      assert.equal(
        rig.sends.reduce((sum, bytes) => sum + bytes, 0),
        0,
        '首个非空音频块之前不能有音频字节下发',
      );

      firstChunk.open();
      await waitFor(() => rig.fsm.state === 'speaking');
      assert.equal(
        rig.fsm.state,
        'speaking',
        `首个非空块到达后必须立刻进 speaking，实际 ${rig.fsm.state}`,
      );
      assert.equal(rig.fsm.speakingIsReceiptOnly, true, '这段 speaking 只属于回执');
      assert.ok(
        rig.stateAtSend.length > 0 && rig.stateAtSend[0] === 'speaking',
        `首块音频下发那一刻相位必须已经是 speaking，实际 ${JSON.stringify(rig.stateAtSend)}`,
      );
    } finally {
      firstChunk.open();
      rig.fsm.close();
      await wait(20);
    }
  },
);

test(
  '用户插话后引擎以 AbortError 结束迭代：保留残句并返回 interrupted TurnResult',
  { timeout: 5_000 },
  async () => {
    const unhandled: unknown[] = [];
    const onUnhandled = (reason: unknown): void => { unhandled.push(reason); };
    process.on('unhandledRejection', onUnhandled);

    const partial = '订单我已经';
    const engine: FastVoiceEngine = {
      mode: 'cascade',
      isHealthy: () => true,
      abortSpeculation: () => {},
      async *respond(_turn, signal) {
        yield { type: 'text', delta: partial };
        yield { type: 'audio', pcm: SHORT_CHUNK, sampleRate: 24_000 };
        await new Promise<void>((resolve) => {
          if (signal.aborted) {
            resolve();
            return;
          }
          signal.addEventListener('abort', () => { resolve(); }, { once: true });
        });
        const aborted = new Error('This operation was aborted');
        aborted.name = 'AbortError';
        throw aborted;
      },
    };
    const rig = makeRig({ agent: unusedAgent(), tts: unusedTts(), engine });
    let running: Promise<TurnResult | null> | null = null;
    try {
      running = rig.runner.run('帮我查一下订单');
      await waitFor(() => rig.fsm.state === 'speaking');
      assert.equal(
        rig.fsm.state,
        'speaking',
        `首块音频之后应进 speaking，实际 ${rig.fsm.state}`,
      );
      assert.equal(rig.fsm.bargeIn('用户插话'), true, '出声期间开口必须构成插话');

      const result = await running;
      await tick();
      await tick();

      assert.ok(
        result,
        `插话作废的轮次已有残句，不能按失败轮返回 null；日志：${JSON.stringify(rig.logs)}`,
      );
      assert.equal(result.interrupted, true, '票据已被插话作废，结果必须标记 interrupted');
      assert.equal(result.speech, partial, '已经产出的文本必须保留给续话层');
      assert.ok(result.audioBytes > 0, '已经下发的音频字节数必须保留');

      const end = rig.events.filter((event) => event.name === EVENTS.turnEnd).at(-1);
      assert.ok(
        end,
        `应当照常结算这一轮，实际事件：${JSON.stringify(rig.events.map((event) => event.name))}`,
      );
      assert.equal(end.data['interrupted'], true, 'turn.end 也要记下插话');
      assert.notEqual(end.data['failed'], true, 'AbortError 是插话的预期收尾，不是引擎故障');
      assert.equal(
        unhandled.length,
        0,
        'AbortError 必须由 run() 接住，不能漏成 unhandledRejection',
      );
    } finally {
      process.off('unhandledRejection', onUnhandled);
      rig.fsm.close();
      if (running !== null) {
        await Promise.race([running.catch(() => null), wait(50)]);
      }
    }
  },
);
