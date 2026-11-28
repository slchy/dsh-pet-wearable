/**
 * 切片 1 规格 `agents/specs/announce-store-fidelity.md` 的根仓契约与守护测试。
 *
 * 覆盖：
 * - S1 `AnnounceStore` 持久化往返全字段保真（实现补齐前预期 RED）；
 * - S2 假值 / 空串不写键 + 旧 JSONL 无 `id` 行兼容 + 同一 `taskId` 幂等（守护 GREEN）；
 * - S3 `VoiceConnection` 未佩戴 `onClose` 回灌 → 新连接 `start()` 回放全字段（预期 RED）；
 * - S4 `armLiveOfflineAnnounce` Pure Live 离线兜底全字段落盘（预期 RED）；
 * - S6 `ControlPlane.flushDeletes` 逐条继续、成功才摘、失败留队（守护 GREEN）；
 * - S7 旧 1/2/3 参 `push` 与 `drain()` 形状 100% 兼容（守护 GREEN）。
 *
 * 纪律：
 * - 队列文件只落临时目录，不碰真实 `~/.voice-agent/announce.jsonl`；
 * - 时间全部走 `VirtualClock`，没有真实 `sleep`；
 * - 空数组一律用 `.length` 判断：`assert.deepEqual(x, [])` 会被 @types/node
 *   收窄成 `never[]`，后续属性访问会误报。
 */
import assert from 'node:assert/strict';
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';

import { AnnounceStore } from '../src/announce-store.ts';
import type { AnnounceItem } from '../src/app/dialog.ts';
import { resolveDeviceLink } from '../src/devices/index.ts';
import type { DeviceCapabilities } from '../src/devices/primitives.ts';
import { UpstreamFrameType } from '../src/frame.ts';
import { ControlPlane, type ControlGate } from '../src/omni/control-plane.ts';
import { VirtualClock } from '../src/pet/sim/clock.ts';
import type { PipelinePlan } from '../src/pipeline-mode.ts';
import {
  cannedStt,
  silentTts,
  type AgentAnnouncer,
  type AgentProvider,
  type BackgroundTaskReport,
  type TtsProvider,
} from '../src/providers.ts';
import { assembleStreamingAgent } from '../src/runtime/pipeline-assembly.ts';
import type { Connection, ConnectionHandlers } from '../src/transport.ts';
import {
  VoiceConnection,
  type VoiceService,
  type VoiceSessionOptions,
} from '../src/voice-session.ts';

// ---------------------------------------------------------------- 通用桩件

function tempDir(prefix: string): string {
  return mkdtempSync(join(tmpdir(), prefix));
}

function queueFile(dir: string): string {
  return join(dir, 'announce.jsonl');
}

function openStore(dir: string): AnnounceStore {
  const store = AnnounceStore.open({ file: queueFile(dir) });
  assert.ok(store, '临时目录里的待补播队列应当能打开');
  return store;
}

/** 虚拟时间推进：只触发到点的定时器，不产生真实等待。 */
async function advance(clock: VirtualClock, ms: number): Promise<void> {
  await clock.runUntil(clock.now() + ms);
}

function caps(
  overrides: { readonly presence?: boolean; readonly listenStart?: boolean } = {},
): DeviceCapabilities {
  return {
    audioIn: 'pcm16',
    capture: {},
    presence: overrides.presence ?? true,
    power: false,
    summon: false,
    listenStart: overrides.listenStart ?? true,
    played: false,
    ignorePhrases: [],
  };
}

function v2Link(): ReturnType<typeof resolveDeviceLink> {
  return resolveDeviceLink({
    proto: 2,
    deviceId: 'announce-fidelity-device',
    capabilities: caps(),
  });
}

function presenceFrame(wearing: boolean | null): Buffer {
  return Buffer.from(JSON.stringify({ kind: 'presence', wearing }), 'utf8');
}

function countListenStarts(calls: ReadonlyArray<Record<string, unknown>>): number {
  return calls.filter((call) => call['op'] === 'listen.start').length;
}

interface FakeConnection {
  readonly conn: Connection;
  /** v2 `Call` 帧（已解析的 JSON） */
  readonly calls: Array<Record<string, unknown>>;
  /** 把一帧交给已经 bind 的业务回调 */
  frame(type: number, payload: Buffer): void;
  /** 模拟对端断开；重复调用只触发一次 `onClose` */
  close(): void;
}

function fakeConnection(remote: string): FakeConnection {
  let handlers: ConnectionHandlers | null = null;
  let closed = false;
  const calls: Array<Record<string, unknown>> = [];
  const conn = {
    remote,
    isClosed: false,
    bind: (next: ConnectionHandlers) => { handlers = next; },
    sendAudio: () => {},
    sendControl: () => {},
    sendCall: (json: string) => {
      calls.push(JSON.parse(json) as Record<string, unknown>);
    },
    sendWelcome: () => {},
    end: () => {},
  } as unknown as Connection;
  return {
    conn,
    calls,
    frame: (type: number, payload: Buffer) => { handlers?.onFrame(type, payload); },
    close: () => {
      if (closed) {
        return;
      }
      closed = true;
      handlers?.onClose('test close');
    },
  };
}

function fakeService(): VoiceService {
  return {
    control: {
      port: 0,
      setHandlers: () => {},
      close: () => {},
    } as unknown as VoiceService['control'],
    activeSlot: { current: null },
  };
}

interface FakeAgent {
  readonly agent: AgentProvider;
  /** 生产 `agent.setTaskReporter` 那条后台任务入口（带 taskId） */
  report(report: BackgroundTaskReport): void;
}

function fakeAgent(): FakeAgent {
  let reporter: ((report: BackgroundTaskReport) => void) | null = null;
  return {
    agent: {
      name: 'fake-agent',
      reply: async () => ({ text: '好', speech: '好' }),
      setAnnouncer: (_cb: AgentAnnouncer | null) => {},
      setTaskReporter: (cb: ((report: BackgroundTaskReport) => void) | null) => {
        reporter = cb;
      },
    },
    report: (report: BackgroundTaskReport) => {
      assert.notEqual(reporter, null, 'agent taskReporter 尚未挂载');
      reporter?.(report);
    },
  };
}

function makeVoiceOptions(
  agent: AgentProvider,
  store: AnnounceStore,
  spoken: AnnounceItem[],
  clock: VirtualClock,
): VoiceSessionOptions {
  return {
    port: 0,
    host: '127.0.0.1',
    ffmpegPath: 'ffmpeg',
    agent,
    stt: cannedStt(),
    tts: silentTts(24_000),
    gate: { thresholdDbfs: -40, holdMs: 200, prerollMs: 100 },
    playbackTailMs: 0,
    archiveDir: '',
    archiveMaxMb: 1,
    archiveKeep: 1,
    photoDir: '',
    controlPort: 0,
    photoTimeoutMs: 1_000,
    imageQuestion: '',
    // Pure Live：`allowTtsFallback=false`，`verbatim` 条目才会交给 speakAnnounce
    // （非 Live 路径按设计绕过它走 TTS）；这里钉的正是 Live 打标后的透传。
    pipelineMode: 'live',
    // 关宠物模式：证明离线回灌 / 补播不依赖宠物开关
    proactive: null,
    announceStore: store,
    clock,
    speakAnnounce: async (item: AnnounceItem) => {
      spoken.push(item);
      return 'spoken' as const;
    },
  };
}

// ---------------------------------------------------------------- S1 持久化往返

test('S1 AnnounceStore：extra 落盘后另开实例 claim 仍精确保留全部字段', () => {
  const dir = tempDir('announce-fidelity-s1-');
  try {
    const store = openStore(dir);
    assert.equal(
      store.push(
        '快递到了，放门口了',
        'happy',
        'bg-1',
        { verbatim: true, needsConfirm: '要提醒你拿吗', query: '查快递' },
      ),
      1,
      '首次 push 应返回 1 条积压',
    );

    // 另建实例 = 模拟进程重启后重新打开同一个文件。
    const restarted = openStore(dir);
    const claimed = restarted.claim();
    assert.equal(claimed.length, 1, '重启后应还能 claim 到同一条');
    const entry = claimed[0]!;
    assert.equal(entry.text, '快递到了，放门口了');
    assert.equal(entry.emotion, 'happy');
    assert.equal(entry.taskId, 'bg-1');
    assert.equal(entry.verbatim, true, 'verbatim 必须持久化');
    assert.equal(entry.needsConfirm, '要提醒你拿吗', 'needsConfirm 必须持久化');
    assert.equal(entry.query, '查快递', 'query 必须持久化');
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

// ---------------------------------------------------------------- S2 落盘卫生 / 旧行 / 幂等

test('S2 假值不污染 JSONL：verbatim:false 与空串不写键', () => {
  const dir = tempDir('announce-fidelity-s2-blank-');
  try {
    const store = openStore(dir);
    store.push('普通播报', 'calm', 'bg-blank', {
      verbatim: false,
      needsConfirm: '',
      query: '',
    });

    const lines = readFileSync(queueFile(dir), 'utf8')
      .split('\n')
      .map((line) => line.trim())
      .filter((line) => line !== '');
    assert.equal(lines.length, 1, '一次 push 只应落一行');
    const raw = JSON.parse(lines[0]!) as Record<string, unknown>;
    assert.equal('verbatim' in raw, false, 'verbatim:false 不得写键');
    assert.equal('needsConfirm' in raw, false, 'needsConfirm 空串不得写键');
    assert.equal('query' in raw, false, 'query 空串不得写键');
    assert.equal(raw['text'], '普通播报');
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('S2 旧 JSONL 无 id：派生 id 跨重启稳定且不凭空造新字段', () => {
  const dir = tempDir('announce-fidelity-s2-legacy-');
  try {
    // 规格里钉死的旧行：没有新字段，也没有 id。
    writeFileSync(
      queueFile(dir),
      '{"t":1700000000000,"text":"老条目","emotion":"calm","taskId":"old-1"}\n',
      'utf8',
    );

    const first = openStore(dir).claim();
    assert.equal(first.length, 1);
    const entry = first[0]!;
    assert.equal(entry.text, '老条目');
    assert.equal(entry.emotion, 'calm');
    assert.equal(entry.taskId, 'old-1');
    assert.ok(
      entry.id.startsWith('legacy-0-'),
      `旧行派生 id 应以 legacy-0- 开头，实际是 ${entry.id}`,
    );
    assert.equal(entry.verbatim, undefined, '旧行没有 verbatim，不得凭空造');
    assert.equal(entry.needsConfirm, undefined, '旧行没有 needsConfirm，不得凭空造');
    assert.equal(entry.query, undefined, '旧行没有 query，不得凭空造');

    const second = openStore(dir).claim();
    assert.equal(second.length, 1);
    assert.equal(second[0]!.id, entry.id, '旧行派生 id 必须跨重启完全一致');
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('S2 同一 taskId 二次 push 幂等：不追加第二条', () => {
  const dir = tempDir('announce-fidelity-s2-idem-');
  try {
    const store = openStore(dir);
    assert.equal(store.push('任务完成', 'happy', 'bg-idem'), 1);
    assert.equal(
      store.push('任务完成（重放）', 'happy', 'bg-idem'),
      1,
      '同一 taskId 的重放应返回原条数',
    );

    const claimed = store.claim();
    assert.equal(claimed.length, 1, '同一 taskId 不得追加第二条');
    assert.equal(claimed[0]!.text, '任务完成', '首条内容不得被重放覆盖');
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

// ---------------------------------------------------------------- S3 断连回灌 → 新连接回放

test(
  'S3 VoiceConnection：onClose 回灌 + 新连接 start 回放全字段保真',
  { timeout: 30_000 },
  async () => {
    const dir = tempDir('announce-fidelity-s3-');
    const store = openStore(dir);
    const clock = new VirtualClock();
    const service = fakeService();

    try {
      // 第一条连接：未佩戴时收到完整后台汇报；断连时回灌到真实 store。
      {
        const spoken: AnnounceItem[] = [];
        const fake = fakeConnection('announce-fidelity:first');
        const agent = fakeAgent();
        const conn = new VoiceConnection(
          fake.conn,
          makeVoiceOptions(agent.agent, store, spoken, clock),
          v2Link(),
          service,
        );
        service.activeSlot.current = conn;
        try {
          conn.start();
          fake.frame(UpstreamFrameType.Event, presenceFrame(false));
          agent.report({
            taskId: 'bg-e2e',
            source: 'dsh_background',
            query: '帮我查航班',
            summary: '摘要',
            verbatim: '逐字播报内容',
            needsConfirm: '需要设提醒吗',
            emotion: 'surprised',
          });

          await advance(clock, 10_000);
          assert.equal(spoken.length, 0, '未佩戴时不得出声');
          assert.equal(store.size, 0, '尚未断连时不应回灌');

          fake.close();
          await advance(clock, 0);

          const saved = store.claim();
          assert.equal(saved.length, 1, 'onClose 必须把未出声的条目回灌到 store');
          const entry = saved[0]!;
          assert.equal(entry.text, '逐字播报内容');
          assert.equal(entry.verbatim, true, 'onClose 回灌不得丢 verbatim');
          assert.equal(entry.needsConfirm, '需要设提醒吗', 'onClose 回灌不得丢 needsConfirm');
          assert.equal(entry.query, '帮我查航班', 'onClose 回灌不得丢 query');
          assert.equal(entry.emotion, 'surprised', 'onClose 回灌不得丢 emotion');
          assert.equal(entry.taskId, 'bg-e2e', 'onClose 回灌不得丢 taskId');
        } finally {
          fake.close();
        }
      }

      // 第二条连接：同一 store，start() 回放 + presence:true 开麦补播。
      {
        const spoken: AnnounceItem[] = [];
        const fake = fakeConnection('announce-fidelity:second');
        const agent = fakeAgent();
        const conn = new VoiceConnection(
          fake.conn,
          makeVoiceOptions(agent.agent, store, spoken, clock),
          v2Link(),
          service,
        );
        service.activeSlot.current = conn;
        try {
          assert.equal(store.size, 1, '第二条连接建连前，store 里应仍有那条积压');
          conn.start();
          await advance(clock, 0);
          assert.equal(countListenStarts(fake.calls), 0, '首帧 presence 前不得抢跑开麦');
          assert.equal(spoken.length, 0, '首帧 presence 前不得抢跑播报');

          fake.frame(UpstreamFrameType.Event, presenceFrame(true));
          await advance(clock, 0);
          assert.equal(countListenStarts(fake.calls), 1, 'presence:true 后必须立刻开麦');

          // 首帧上行音频是生产里的「麦真的开了」信号，用它结束 opening_mic 窗口。
          fake.frame(UpstreamFrameType.Audio, Buffer.alloc(320, 1));
          await advance(clock, 0);

          assert.equal(spoken.length, 1, '新连接戴着后应补播积压条目');
          const item = spoken[0]!;
          assert.equal(item.speech, '逐字播报内容');
          assert.equal(item.verbatim, true, 'start() 回放不得丢 verbatim');
          assert.equal(item.needsConfirm, '需要设提醒吗', 'start() 回放不得丢 needsConfirm');
          assert.equal(item.query, '帮我查航班', 'start() 回放不得丢 query');
          assert.equal(item.emotion, 'surprised', 'start() 回放不得丢 emotion');
          assert.equal(item.taskId, 'bg-e2e', 'start() 回放不得丢 taskId');
        } finally {
          fake.close();
        }
      }
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  },
);

// ---------------------------------------------------------------- S4 Pure Live 离线兜底

test(
  'S4 armLiveOfflineAnnounce：Pure Live 离线兜底把全字段写进 AnnounceStore',
  { timeout: 20_000 },
  () => {
    const dir = tempDir('announce-fidelity-s4-');
    const store = openStore(dir);
    const plan: PipelinePlan = {
      mode: 'live',
      useOmniPlayback: true,
      useOmniProbeOnly: false,
      useCascadeFastLane: false,
      cascadeKey: '',
      explicit: true,
      notes: [],
    };
    const tts: TtsProvider = {
      name: 'fake-tts',
      sampleRate: 24_000,
      async* synthesize() {
        yield Buffer.alloc(2, 1);
      },
    };
    const dshAgent: AgentProvider = {
      name: 'fake-dsh',
      reply: async () => ({ text: '好。', speech: '好。' }),
      setAnnouncer: () => {},
      setTaskReporter: () => {},
    };
    const pipeline = assembleStreamingAgent({
      plan,
      env: {
        LIVE_API_KEY: 'test-key',
        LIVE_URL: 'wss://example.invalid/realtime',
        LIVE_DIALECT: 'dashscope',
        LIVE_MODEL: 'test-model',
      },
      dshAgent,
      tts,
      activity: { last: Date.now(), inflight: 0 },
      memory: () => '',
      taskStatus: () => '',
      audit: () => {},
      speculate: false,
      announceStore: store,
      log: () => {},
    });

    try {
      // 连接断开时装配层会把出口换回离线兜底；兜底就是编排器上那个 taskReporter 槽。
      pipeline.agent.setTaskReporter?.(null);
      const fallback = pipeline.agent as unknown as {
        taskReporter?: ((report: BackgroundTaskReport) => void) | null;
      };
      assert.equal(
        typeof fallback.taskReporter,
        'function',
        '断开后必须挂上离线兜底，不能把 taskReporter 留成 null',
      );

      fallback.taskReporter?.({
        taskId: 'bg-live-77',
        source: 'dsh_background',
        query: '帮我查端口',
        summary: '查到了',
        verbatim: '端口是 8080',
        needsConfirm: '要设提醒吗',
        emotion: 'happy',
      });

      const claimed = store.claim();
      assert.equal(claimed.length, 1, '离线兜底应写入一条');
      const entry = claimed[0]!;
      assert.equal(entry.text, '端口是 8080', 'verbatim 是精确播报的唯一来源');
      assert.equal(entry.verbatim, true, '离线兜底不得丢 verbatim');
      assert.equal(entry.needsConfirm, '要设提醒吗', '离线兜底不得丢 needsConfirm');
      assert.equal(entry.query, '帮我查端口', '离线兜底不得丢 query');
      assert.equal(entry.emotion, 'happy', '离线兜底不得丢 emotion');
      assert.equal(entry.taskId, 'bg-live-77', '离线兜底不得丢 taskId');
    } finally {
      pipeline.dispose();
      rmSync(dir, { recursive: true, force: true });
    }
  },
);

// ---------------------------------------------------------------- S6 flushDeletes 契约

test('S6 守护：flushDeletes 逐条继续，成功的摘除、失败的留队且不重发已成功项', () => {
  const BUSY: ControlGate = { state: 'busy', hasResp: true, socketOpen: true };
  const READY: ControlGate = { state: 'ready', hasResp: false, socketOpen: true };
  let gate: ControlGate = BUSY;
  let rejectD1 = true;
  const attempts: string[] = [];

  const plane = new ControlPlane({
    send: (payload) => {
      const frame = payload as Record<string, unknown>;
      assert.equal(frame['type'], 'conversation.item.delete');
      const id = String(frame['item_id']);
      attempts.push(id);
      return !(id === 'd1' && rejectD1);
    },
    log: () => {},
    sessionUpdate: () => ({ type: 'session.update' }),
    gate: () => gate,
    onAbortQueued: () => {},
  });

  // 忙时只入队，避免 `deleteItems` 立刻自发冲刷，让两轮发送完全可控。
  plane.deleteItems(['d1', 'd2']);
  assert.equal(attempts.length, 0, '忙时只应入队，不应发送');
  assert.deepEqual([...plane.pendingDeletes], ['d1', 'd2']);

  gate = READY;
  plane.flushDeletes();
  assert.deepEqual(attempts, ['d1', 'd2'], '第一轮必须逐条尝试：d1 被拒后 d2 仍要发');
  assert.deepEqual([...plane.pendingDeletes], ['d1'], 'd2 已确认应从队列摘除，d1 留队');

  rejectD1 = false;
  plane.flushDeletes();
  assert.deepEqual(attempts, ['d1', 'd2', 'd1'], '恢复后只补发 d1，d2 绝不重发');
  assert.equal(plane.pendingDeletes.length, 0, '全部确认后队列应清空');
});

// ---------------------------------------------------------------- S7 旧调用方兼容

test('S7 守护：3 参 push 与 drain() 返回旧形状且无多余键', () => {
  const dir = tempDir('announce-fidelity-s7-three-');
  try {
    const store = openStore(dir);
    assert.equal(store.push('普通播报', 'calm', 'bg-plain'), 1);

    const drained = store.drain();
    assert.equal(drained.length, 1);
    assert.deepEqual(drained[0], { text: '普通播报', emotion: 'calm' });
    assert.deepEqual(
      Object.keys(drained[0]!).sort(),
      ['emotion', 'text'],
      'drain() 不得带出 id / taskId / verbatim 等新字段',
    );
    assert.equal(store.size, 0, 'drain() 仍保留「取走」语义');
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('S7 守护：1/2 参旧调用方与 drain() 形状兼容', () => {
  const dir = tempDir('announce-fidelity-s7-legacy-args-');
  try {
    const store = openStore(dir);
    assert.equal(store.push('只有文本'), 1);
    assert.equal(store.push('带情绪', 'happy'), 2);

    const drained = store.drain();
    assert.equal(drained.length, 2);
    assert.deepEqual(drained, [
      { text: '只有文本' },
      { text: '带情绪', emotion: 'happy' },
    ]);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});