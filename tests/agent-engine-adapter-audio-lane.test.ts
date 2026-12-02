/**
 * `AgentEngineAdapter` 音频车道能力守卫契约：
 * - 普通纯文本 agent（如 Cascade `FAST_LANE=0` 的纯 `VoiceAgent`、`echoAgent`）
 *   未声明音频车道且调用方未要求 `expectAudioLane` 时，不误报 `willServeAudio` 缺失；
 * - 暴露 `attachAudioLane` 却丢失 `willServeAudio`、或调用方显式要求 `expectAudioLane`
 *   却缺失 `willServeAudio` 时，非图片轮记录错误日志；
 * - 带图轮永不触发 `willServeAudio` 检查。
 */
import assert from 'node:assert/strict';
import test from 'node:test';
import { asCommitSeq, asTurnNo } from '../src/causal.ts';
import type { TurnInput } from '../src/engine-contract.ts';
import { AgentEngineAdapter } from '../src/engines/agent-engine-adapter.ts';
import type { AgentProvider, TtsProvider } from '../src/providers.ts';

function stubTts(): TtsProvider {
  return {
    name: 'stub-tts',
    sampleRate: 24_000,
    async *synthesize() {
      yield Buffer.alloc(480);
    },
  };
}

function makeTurn(overrides?: Partial<TurnInput>): TurnInput {
  return {
    text: '你好',
    no: asTurnNo(1),
    baseCommitSeq: asCommitSeq(1),
    startedAtMs: 1_000,
    hasImage: false,
    ...overrides,
  };
}

async function drainTurn(adapter: AgentEngineAdapter, turn: TurnInput): Promise<void> {
  const controller = new AbortController();
  for await (const _event of adapter.respond(turn, controller.signal)) {
    // consume to completion
  }
}

test('纯文本 agent（无 attachAudioLane、未设 expectAudioLane）不误报 willServeAudio 缺失', async () => {
  const logs: string[] = [];
  const agent: AgentProvider = {
    name: 'plain-dsh',
    async reply() {
      return { text: '收到', speech: '收到' };
    },
  };
  const adapter = new AgentEngineAdapter({
    agent,
    tts: stubTts(),
    clock: () => 1_000,
    log: (line) => { logs.push(line); },
  });

  await drainTurn(adapter, makeTurn());

  assert.equal(
    logs.some((line) => line.includes('willServeAudio')),
    false,
    `不应记录 willServeAudio 误报，实际日志: ${JSON.stringify(logs)}`,
  );
});

test('暴露 attachAudioLane 但丢失 willServeAudio 时记录错误日志', async () => {
  const logs: string[] = [];
  const agent: AgentProvider = {
    name: 'broken-wrapper',
    attachAudioLane: () => {},
    async reply() {
      return { text: '收到', speech: '收到' };
    },
  };
  const adapter = new AgentEngineAdapter({
    agent,
    tts: stubTts(),
    clock: () => 1_000,
    log: (line) => { logs.push(line); },
  });

  await drainTurn(adapter, makeTurn());

  assert.equal(
    logs.some((line) => line.includes('✗') && line.includes('willServeAudio')),
    true,
    `应记录 willServeAudio 缺失错误，实际日志: ${JSON.stringify(logs)}`,
  );
});

test('显式要求 expectAudioLane 且缺失 willServeAudio 时，文本轮报错而带图轮不报', async () => {
  const logs: string[] = [];
  const agent: AgentProvider = {
    name: 'plain-agent',
    async reply() {
      return { text: '收到', speech: '收到' };
    },
  };
  const adapter = new AgentEngineAdapter({
    agent,
    tts: stubTts(),
    clock: () => 1_000,
    expectAudioLane: true,
    log: (line) => { logs.push(line); },
  });

  await drainTurn(adapter, makeTurn({ hasImage: true }));
  assert.equal(
    logs.some((line) => line.includes('willServeAudio')),
    false,
    `带图轮不应检查 willServeAudio，实际日志: ${JSON.stringify(logs)}`,
  );

  await drainTurn(adapter, makeTurn({ hasImage: false }));
  assert.equal(
    logs.some((line) => line.includes('✗') && line.includes('willServeAudio')),
    true,
    `expectAudioLane=true 的文本轮应报错，实际日志: ${JSON.stringify(logs)}`,
  );
});
