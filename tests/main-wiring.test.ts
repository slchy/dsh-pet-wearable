/**
 * `src/main.ts` 装配层的回归：纯函数判据、依赖形态，以及
 * `assembleStreamingAgent` 的运行时装配。
 *
 * 这一层出错的样子全是**静默**的：
 * - 少造一个 `FrontedAgent`，omni 车道整晚不接管（日志里只有「快车道 关」）；
 * - 审计槽位被旧连接摘掉，档案里从此没有任何 `agent.*` / `tts.*`；
 * - 顶层 `import` 回 `legacy-pipeline.ts`，每次启动多付 VAD/ONNX 的加载钱；
 * - 流式 `live` / `cascade` 焊错，旁路探针开始出声，或者后台汇报没进 Outbox。
 */
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { readdirSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { test } from 'node:test';

import {
  InMemoryAnnouncementOutbox,
  type AnnouncementOutbox,
} from '../src/announcement-outbox.ts';
import { InMemoryBackgroundTaskLedgerV2 } from '../src/background-task-ledger-v2.ts';
import { asCommitSeq, asTurnNo } from '../src/causal.ts';
import type { EngineEvent, TurnInput } from '../src/engine-contract.ts';
import { newActivityState, type ActivityState } from '../src/keepalive.ts';
import {
  assemblePipelinePlan,
  assembleStreamingAgent,
  createAuditSlot,
  formatCurrentDateContext,
  loadStaticAsrCorpus,
  resolveAsrLanguage,
  shouldCreateFrontedAgent,
  type AssembleStreamingAgentDeps,
  type AuditSink,
  type AssembledStreamingPipeline,
} from '../src/main.ts';
import {
  silentTts,
  type AgentAnnouncer,
  type AgentProvider,
  type AgentReplyView,
  type AnnounceMeta,
} from '../src/providers.ts';

const ROOT = fileURLToPath(new URL('..', import.meta.url));
const MAIN_TS = fileURLToPath(new URL('../src/main.ts', import.meta.url));
const PIPELINE_TS = fileURLToPath(new URL('../src/runtime/pipeline-assembly.ts', import.meta.url));
const PROVIDERS_TS = fileURLToPath(new URL('../src/runtime/providers-factory.ts', import.meta.url));

// ---------------------------------------------------------------- 审计槽位

test('审计槽位：旧连接收尾不能摘掉新连接的出口', () => {
  const slot = createAuditSlot();
  const seenA: string[] = [];
  const seenB: string[] = [];
  const sinkA: AuditSink = (name) => { seenA.push(name); };
  const sinkB: AuditSink = (name) => { seenB.push(name); };

  // 连接 A 建连
  const uninstallA = slot.register(sinkA);
  assert.equal(slot.peek(), sinkA);
  slot.emit('agent.request', {});
  assert.deepEqual(seenA, ['agent.request']);

  // 连接 B 后来居上（设备重连 / 两台设备）
  const uninstallB = slot.register(sinkB);
  assert.equal(slot.peek(), sinkB);
  slot.emit('tts.task', {});
  assert.deepEqual(seenA, ['agent.request'], 'B 挂上之后 A 不该再收到事件');
  assert.deepEqual(seenB, ['tts.task']);

  // A 的 close 晚到：它只能摘自己那一份，B 的出口必须完好
  uninstallA();
  assert.equal(slot.peek(), sinkB, '旧连接把新连接的档案出口摘掉了 —— 之后所有事件静默丢失');
  slot.emit('agent.done', {});
  assert.deepEqual(seenB, ['tts.task', 'agent.done']);

  uninstallB();
  assert.equal(slot.peek(), null);
  // 没人接时 emit 不能炸
  slot.emit('agent.done', {});
});

test('审计槽位：1 参 set 保持老语义（覆盖 / 清空），expected 不匹配时不动', () => {
  const slot = createAuditSlot();
  const sinkA: AuditSink = () => {};
  const sinkB: AuditSink = () => {};

  slot.set(sinkA);
  assert.equal(slot.peek(), sinkA);
  slot.set(sinkB);
  assert.equal(slot.peek(), sinkB);
  slot.set(null);
  assert.equal(slot.peek(), null);

  // 拿着别人的令牌摘不动
  slot.set(sinkA);
  slot.set(null, sinkB);
  assert.equal(slot.peek(), sinkA, 'expected 不是当前持有者，不该清空');
  slot.set(null, sinkA);
  assert.equal(slot.peek(), null);
});

test('审计槽位：接收方抛错不把调用方带下水', () => {
  const slot = createAuditSlot();
  slot.set(() => { throw new Error('档案刚好在关'); });
  assert.doesNotThrow(() => { slot.emit('tts.done', {}); });
});

// ---------------------------------------------------------------- 装配判据

test('shouldCreateFrontedAgent：没有 qwen-flash key 也要为 omni 造装饰器', () => {
  // 没有 key、omni 会启用 —— 必须造，但级联文本模型关（否则会拿空 key 去发请求）
  const noKey = shouldCreateFrontedAgent({ fastOff: false, fastKey: '', omniEnabled: true });
  assert.equal(noKey.create, true, 'omni 会启用时必须造 FrontedAgent（车道挂点只在这上面）');
  assert.equal(noKey.cascadeKey, '', '没有 key 时 apiKey 必须是空串：routeTurn 才会跳过 cascade');
  assert.equal(noKey.why, 'omni-only');

  // FAST_LANE=0 + omni：同一个结论
  const switchedOff = shouldCreateFrontedAgent({ fastOff: true, fastKey: 'sk-test', omniEnabled: true });
  assert.equal(switchedOff.create, true);
  assert.equal(switchedOff.cascadeKey, '', 'FAST_LANE=0 只关文本快车道，不该把 key 带进去');
  assert.equal(switchedOff.why, 'omni-only');

  // 有 key：级联照旧，key 原样透传
  const cascade = shouldCreateFrontedAgent({ fastOff: false, fastKey: 'sk-test', omniEnabled: false });
  assert.equal(cascade.create, true);
  assert.equal(cascade.cascadeKey, 'sk-test');
  assert.equal(cascade.why, 'cascade');

  // 两条车道都不通：不造（保持旧行为，纯 VoiceAgent）
  assert.equal(
    shouldCreateFrontedAgent({ fastOff: false, fastKey: '', omniEnabled: false }).create,
    false,
  );
  assert.equal(
    shouldCreateFrontedAgent({ fastOff: true, fastKey: 'sk-test', omniEnabled: false }).create,
    false,
  );
  assert.equal(
    shouldCreateFrontedAgent({ fastOff: true, fastKey: '', omniEnabled: false }).why,
    'off',
  );
  assert.equal(
    shouldCreateFrontedAgent({ fastOff: false, fastKey: '', omniEnabled: false }).why,
    'no-key',
  );
});

// ---------------------------------------------------------------- 依赖形态

test('main.ts 只在末尾按需加载 legacy-pipeline（顶层不许值导入）', () => {
  const source = readFileSync(MAIN_TS, 'utf8');

  // 值导入（含 `import { type X }` 这种混合写法）会把 silero-vad / onnxruntime-node
  // 一起拉进每次启动；只允许 `import type`。
  const valueImport = /^\s*import\s+(?!type\b)[^\n]*from\s+['"]\.\/legacy-pipeline\.ts['"]/mu;
  assert.equal(
    valueImport.test(source),
    false,
    'src/main.ts 顶层又值导入了 legacy-pipeline.ts —— 生产 --stt 启动会白白加载 VAD/ONNX',
  );

  const typeImport = /^\s*import\s+type\b[^\n]*from\s+['"]\.\/legacy-pipeline\.ts['"]/mu;
  assert.equal(typeImport.test(source), true, '类型仍然需要（runReplay / runListen 的签名）');

  assert.match(
    source,
    /await import\(\s*['"]\.\/legacy-pipeline\.ts['"]\s*\)/u,
    '末尾的 --replay / 旧监听分支必须自己 await import 出来',
  );
});

test('情绪模式默认值只有一处（cosyvoice.ts 的常量）', () => {
  const source = readFileSync(PROVIDERS_TS, 'utf8');
  assert.match(
    source,
    /DEFAULT_COSYVOICE_EMOTION_MODE/u,
    'providers-factory.ts 又自己写死了默认情绪模式 —— 两处默认值迟早漂移',
  );
  // 老写法：直接与字面量比较，等于把默认值复制了一份
  const drifted = /process\.env\['COSYVOICE_EMOTION_MODE'\]\s*===\s*'instruction'/u;
  assert.equal(drifted.test(source), false, '必须 `?? DEFAULT_COSYVOICE_EMOTION_MODE` 之后再比');
  assert.equal(/auditSlot/u.test(source), false, 'buildTts 不引用 CLI 单例 auditSlot');
});

test('src/runtime 不反向依赖 CLI main.ts', () => {
  const dir = fileURLToPath(new URL('../src/runtime/', import.meta.url));
  const names = readdirSync(dir).filter((name) => name.endsWith('.ts'));
  assert.ok(names.length >= 6, `runtime 模块不全：${names.join(', ')}`);
  for (const name of names) {
    const text = readFileSync(join(dir, name), 'utf8');
    assert.equal(
      /from\s+['"](?:\.\.\/)+main\.ts['"]/u.test(text),
      false,
      `${name} 反向依赖了 src/main.ts`,
    );
  }
});

// ---------------------------------------------------------------- 入口自检

test('`node src/main.ts` 无参仍是「打印用法 + 退出码 2」（isMainModule 守卫没把入口关掉）', () => {
  const status = spawnSync(process.execPath, [MAIN_TS], {
    cwd: ROOT,
    encoding: 'utf8',
    timeout: 30_000,
  });
  assert.equal(status.error, undefined, `子进程起不来：${status.error?.message ?? ''}`);
  assert.equal(status.status, 2, `无参运行的退出码应当是 2，实际 ${String(status.status)}`);
  assert.match(status.stderr, /用法/u, '应当打印用法（docs/CLOUD-ARCHITECTURE.md §8 的启动自检）');
});

// ---------------------------------------------------------------- 管道装配

test('assemblePipelinePlan：非法值、live 缺 key、STT 不对，都直接说清楚', () => {
  assert.throws(
    () => assemblePipelinePlan(
      { VOICE_PIPELINE: 'invalid' },
      { sttName: 'qwen-realtime', strict: true },
    ),
    /VOICE_PIPELINE 无效值 "invalid"：只允许 "live" 或 "cascade"/u,
  );
  assert.throws(
    () => assemblePipelinePlan(
      { VOICE_PIPELINE: 'live' },
      { sttName: 'qwen-realtime', strict: true },
    ),
    /VOICE_PIPELINE=live 需要 OMNI_API_KEY 或 DASHSCOPE_API_KEY/u,
  );
  assert.throws(
    () => assemblePipelinePlan(
      { VOICE_PIPELINE: 'live', DASHSCOPE_API_KEY: 'sk-test' },
      { sttName: 'aliyun', strict: true },
    ),
    /VOICE_PIPELINE=live 需要支持手动封段的 STT.*当前是 aliyun/u,
  );
  const openAiLive = assemblePipelinePlan(
    { VOICE_PIPELINE: 'live', LIVE_DIALECT: 'openai-ga', OPENAI_API_KEY: 'sk-openai' },
    { sttName: 'openai-realtime', strict: true },
  );
  assert.equal(openAiLive.mode, 'live');
  assert.equal(openAiLive.useOmniPlayback, true);
  // 不读 process.env：调用方没给的 key 不能从外部环境漏进来
  const isolated = assemblePipelinePlan(
    { VOICE_PIPELINE: 'cascade', FAST_LANE_API_KEY: 'sk-fast' },
    { sttName: 'qwen-realtime', strict: true },
  );
  assert.equal(isolated.mode, 'cascade');
  assert.equal(isolated.useCascadeFastLane, true);
  assert.equal(isolated.cascadeKey, 'sk-fast');
  assert.equal(isolated.useOmniPlayback, false);
});

test('main.ts 按 VOICE_PIPELINE 互斥装配 live / cascade，不把两副脑子焊在一起', () => {
  const source = readFileSync(MAIN_TS, 'utf8');
  const assembly = readFileSync(PIPELINE_TS, 'utf8');
  assert.match(source, /assemblePipelinePlan\(process\.env/u);
  assert.match(assembly, /resolveVoicePipelineFromEnv/u);
  assert.match(source, /Pure Live（Omni 单前台 \+ dsh 纯异步后台）/u);
  assert.match(source, /Pure Cascade（ASR \+ 级联快车道\/dsh \+ TTS）/u);
  assert.match(source, /\[VOICE_PIPELINE\]/u);
  assert.match(source, /\[兼容推断\]/u);
  assert.match(source, /pipelineMode: plan\.mode/u);
  assert.match(assembly, /speakBackgroundReport/u);
  assert.match(assembly, /cancelBackgroundSpeech/u);
  assert.match(assembly, /noteFallbackAnnounceSpoken/u);
  assert.match(assembly, /serve: 'full'/u);
  assert.match(assembly, /useOmniProbeOnly/u);
  for (const [label, text] of [
    ['src/main.ts', source],
    ['src/runtime/pipeline-assembly.ts', assembly],
  ] as const) {
    assert.equal(
      /from\s+['"][^'"]*fast-llm-client\.ts['"]/u.test(text),
      false,
      `${label} 不要自己 import FastLlmClient：live 不该加载它，cascade 只在 CascadeAgent 里面用`,
    );
  }

  const live = assembly.split('// pure-live-assembly')[1]?.split('// pure-cascade-assembly')[0] ?? '';
  const cascade = assembly.split('// pure-cascade-assembly')[1]?.split('// legacy-fronted-assembly')[0] ?? '';
  assert.notEqual(live, '', '找不到 pure-live-assembly 标记');
  assert.notEqual(cascade, '', '找不到 pure-cascade-assembly 标记');

  assert.match(live, /new LiveOrchestrator\(/u);
  assert.match(live, /\.toEngine\(\)/u);
  assert.equal(/new CascadeAgent\(|new FrontedAgent\(|FastLlmClient|toEngine\(tts/u.test(live), false);

  assert.match(cascade, /new CascadeAgent\(/u);
  assert.match(cascade, /\.toEngine\(tts/u);
  assert.equal(/new LiveOrchestrator\(|new FrontedAgent\(/u.test(cascade), false);

  // 非流式旧路径还在 main()，回放 / 识图不会被热路径替换掉
  assert.match(source, /new FrontedAgent\(/u);
});

test('VOICE_PIPELINE=invalid 在 dsh 流式装配上直接失败，不藏进用法横幅', () => {
  const status = spawnSync(process.execPath, [
    MAIN_TS,
    '--agent', 'dsh',
    '--stt', 'qwen-realtime',
    '--listen', '0',
  ], {
    cwd: ROOT,
    encoding: 'utf8',
    timeout: 30_000,
    env: { ...process.env, VOICE_PIPELINE: 'invalid' },
  });
  assert.equal(status.error, undefined, `子进程起不来：${status.error?.message ?? ''}`);
  assert.equal(status.status, 2, `退出码应当是 2，实际 ${String(status.status)}\n${status.stderr}`);
  assert.match(
    status.stderr,
    /VOICE_PIPELINE 无效值 "invalid"：只允许 "live" 或 "cascade"/u,
  );
});

// ---------------------------------------------------------------- 流式装配（运行时）

function scriptedDsh(onReply?: () => void): {
  readonly agent: AgentProvider;
  announce(speech: string, emotion?: string, meta?: AnnounceMeta): void;
  announcer(): AgentAnnouncer | null;
  setReply(view: AgentReplyView): void;
} {
  let announcer: AgentAnnouncer | null = null;
  let replyView: AgentReplyView | undefined;
  const agent: AgentProvider = {
    name: 'dsh',
    reply: async (text) => {
      onReply?.();
      return replyView ?? { text, speech: text };
    },
    setAnnouncer(cb) {
      announcer = cb;
    },
  };
  return {
    agent,
    announce(speech, emotion, meta) {
      if (announcer === null) {
        throw new Error('dsh 的 announcer 没有挂上');
      }
      announcer(speech, emotion, meta);
    },
    announcer() { return announcer; },
    setReply(view) { replyView = view; },
  };
}

function streamingFrom(
  env: Record<string, string | undefined>,
  hooks?: {
    readonly activity?: ActivityState;
    /** 统一播报 Outbox（Slice 2 唯一播报状态源）。 */
    readonly outbox?: AnnouncementOutbox | null;
    readonly ledger?: InMemoryBackgroundTaskLedgerV2;
    readonly dsh?: ReturnType<typeof scriptedDsh>;
    readonly log?: (line: string) => void;
    readonly onReply?: () => void;
    readonly memorySummary?: () => string;
    readonly clockContext?: () => string;
    readonly asrCorpusText?: string;
    readonly asrLanguage?: string;
  },
): {
  readonly dsh: ReturnType<typeof scriptedDsh>;
  readonly activity: ActivityState;
  readonly assembled: AssembledStreamingPipeline;
  readonly lines: string[];
} {
  const lines: string[] = [];
  const activity = hooks?.activity ?? newActivityState(0);
  const dsh = hooks?.dsh ?? scriptedDsh(hooks?.onReply);
  const outbox = hooks?.outbox ?? null;
  const plan = assemblePipelinePlan(env, { sttName: 'qwen-realtime', strict: true });
  const deps: AssembleStreamingAgentDeps = {
    plan,
    env,
    dshAgent: dsh.agent,
    tts: silentTts(16_000),
    activity,
    memory: () => '',
    taskStatus: () => '',
    audit: () => {},
    speculate: false,
    ...(outbox === null ? {} : { outbox }),
    ...(hooks?.ledger === undefined ? {} : { ledger: hooks.ledger }),
    log: hooks?.log ?? ((line) => { lines.push(line); }),
    ...(hooks?.memorySummary === undefined ? {} : { memorySummary: hooks.memorySummary }),
    ...(hooks?.clockContext === undefined ? {} : { clockContext: hooks.clockContext }),
    ...(hooks?.asrCorpusText === undefined ? {} : { asrCorpusText: hooks.asrCorpusText }),
    ...(hooks?.asrLanguage === undefined ? {} : { asrLanguage: hooks.asrLanguage }),
  };
  return { dsh, activity, assembled: assembleStreamingAgent(deps), lines };
}

async function runEngineTurn(
  engine: NonNullable<AssembledStreamingPipeline['engine']>,
  text: string,
  no: number,
): Promise<EngineEvent[]> {
  const turn: TurnInput = {
    no: asTurnNo(no),
    baseCommitSeq: asCommitSeq(0),
    startedAtMs: 0,
    hasImage: false,
    text,
  };
  const events: EngineEvent[] = [];
  for await (const event of engine.respond(turn, new AbortController().signal)) {
    events.push(event);
  }
  return events;
}

async function settleCallbacks(rounds = 4): Promise<void> {
  for (let i = 0; i < rounds; i += 1) {
    await new Promise<void>((resolve) => { setImmediate(resolve); });
  }
}

async function withEnv(
  patch: Record<string, string | undefined>,
  body: () => Promise<void>,
): Promise<void> {
  const previous = new Map<string, string | undefined>();
  for (const key of Object.keys(patch)) {
    previous.set(key, process.env[key]);
    const value = patch[key];
    if (value === undefined) delete process.env[key];
    else process.env[key] = value;
  }
  try {
    await body();
  } finally {
    for (const [key, value] of previous) {
      if (value === undefined) delete process.env[key];
      else process.env[key] = value;
    }
  }
}

test('assembleStreamingAgent：live 全量出声，trackActivity 透传车道和后台任务', async () => {
  await withEnv({
    VOICE_PIPELINE: 'cascade',
    OMNI_ANSWER: 'not-a-mode',
    FAST_LANE_API_KEY: 'sk-leaked-from-process',
  }, async () => {
    const activity = newActivityState(0);
    let seen = -1;
    const dsh = scriptedDsh(() => { seen = activity.inflight; });
    const lines: string[] = [];
    const { assembled } = streamingFrom({
      VOICE_PIPELINE: 'live',
      DASHSCOPE_API_KEY: 'sk-omni',
      OMNI_ANSWER: 'clip',
      FAST_LANE_API_KEY: 'sk-fast',
      OMNI_SHADOW: '1',
    }, {
      activity,
      dsh,
      log: (line) => { lines.push(line); },
    });
    try {
      assert.equal(assembled.mode, 'live');
      assert.equal(assembled.engine?.mode, 'live');
      assert.equal(assembled.omniShadow?.serve, 'full');
      assert.equal(assembled.omniShadow?.apiKey, 'sk-omni');
      assert.equal(typeof assembled.speakAnnounce, 'function');
      assert.equal(typeof assembled.cancelAnnounce, 'function');
      assert.equal(typeof assembled.onFallbackAnnounceSpoken, 'function');
      assert.ok(lines.some((line) => line.includes('OMNI_ANSWER=clip 已取消，纯 live 按 full 出声')));
      assert.ok(lines.some((line) => line.includes('serve=full')));

      assert.equal(assembled.agent.willServeAudio?.('在吗'), false);
      const reply = await assembled.agent.reply('在吗');
      assert.equal(reply.speech, '在吗');
      assert.equal(seen, 1, '外层 trackActivity 要在 reply 期间把 inflight 加一');
      assert.equal(activity.inflight, 0);
      assert.ok(activity.last > 0);

      let cancelled = 0;
      const snapshots: string[] = [];
      const fallbackLane: Parameters<NonNullable<AgentProvider['attachAudioLane']>>[0] & {
        updateDynamicContext(snapshot: string): void;
      } = {
        willServe: () => true,
        claim: () => null,
        discard: () => {},
        canSpeakBackground: () => false,
        speakFromText: () => null,
        updateDynamicContext: (snapshot) => { snapshots.push(snapshot); },
        cancelBackgroundSpeech: () => { cancelled += 1; },
      };
      assembled.agent.attachAudioLane?.(fallbackLane);
      assert.equal(assembled.agent.willServeAudio?.('在吗'), true);
      assert.equal(typeof assembled.agent.setTaskReporter, 'function');
      assert.equal(typeof assembled.agent.cancelBackgroundTasks, 'function');
      assert.equal(assembled.agent.cancelBackgroundTasks?.(), false);

      const verdict = await assembled.speakAnnounce?.(
        { speech: '到了' },
        async () => ({ spokenBytes: 1, interrupted: false, transcript: '到了' }),
      );
      assert.equal(verdict, 'defer');
      assembled.cancelAnnounce?.();
      assert.equal(cancelled, 1);
      const beforeSpoken = snapshots.length;
      assembled.onFallbackAnnounceSpoken?.({ speech: '到了', taskId: 't1', attemptId: 'a1' }, false);
      assembled.onFallbackAnnounceSpoken?.({ speech: '到了', taskId: 't1', attemptId: 'a1' }, false);
      assert.equal(snapshots.length, beforeSpoken + 1, '同一条播报只同步一次快照');
      assert.match(snapshots.at(-1) ?? '', /到了/u);
    } finally {
      assembled.dispose();
      assert.doesNotThrow(() => { assembled.dispose(); });
    }
  });
});

test('assembleStreamingAgent：live 没人接汇报时留在共享 outbox，接上后按 spoken 结算', async () => {
  const ledger = new InMemoryBackgroundTaskLedgerV2();
  const outbox = ledger.outbox;
  const { dsh, assembled } = streamingFrom({
    VOICE_PIPELINE: 'live',
    DASHSCOPE_API_KEY: 'sk-omni',
  }, { ledger, log: () => {} });
  try {
    assert.strictEqual(assembled.outbox, ledger.outbox, 'Live 装配必须复用账本自己的 Outbox');
    const agentOutbox = (assembled.agent as AgentProvider & { readonly outbox?: AnnouncementOutbox }).outbox;
    assert.strictEqual(agentOutbox, ledger.outbox, '编排器与装配层必须共享同一 Outbox');
    assert.ok(assembled.engine);

    dsh.setReply({
      text: '', speech: '', asyncDispatched: true, asyncTargetId: 'wiring-target-1',
    });
    await runEngineTurn(assembled.engine, '查第一个后台任务', 1);
    await settleCallbacks();
    dsh.announce('查好了', 'happy', { targetId: 'wiring-target-1' });
    await settleCallbacks();
    const queued = outbox.listPending();
    assert.equal(queued.length, 1, '没有 reporter 时真实任务结论留在共享 Outbox');
    assert.equal(queued[0]?.payload.speech, '查好了');
    assert.equal(queued[0]?.payload.emotion, 'happy');
    const firstTaskId = queued[0]?.sourceRefs[0]?.taskId;
    assert.ok(firstTaskId !== undefined && /^task-/.test(firstTaskId));
    const firstTask = ledger.get(firstTaskId);
    assert.ok(firstTask !== undefined);
    assert.equal(
      firstTask.attempts.find((attempt) => attempt.attemptId === firstTask.activeAttemptId)?.state,
      'completed',
    );

    const caught: Array<{ readonly announceId?: string; readonly summary: string }> = [];
    assembled.agent.setTaskReporter?.((report) => {
      caught.push({
        ...(report.announceId === undefined ? {} : { announceId: report.announceId }),
        summary: report.summary,
      });
    });
    dsh.setReply({
      text: '', speech: '', asyncDispatched: true, asyncTargetId: 'wiring-target-2',
    });
    await runEngineTurn(assembled.engine, '查第二个后台任务', 2);
    await settleCallbacks();
    dsh.announce('第二个结果', 'happy', { targetId: 'wiring-target-2' });
    await settleCallbacks();
    assert.deepEqual(caught.map((report) => report.summary), ['第二个结果']);
    const deliveredAnnounceId = caught[0]?.announceId;
    if (deliveredAnnounceId === undefined) {
      assert.fail('交给连接的汇报必须带独立 announceId');
    }
    // 汇报交给 reporter 只是「连接接住了」，真正结算仍由播出结局写回同一条 Outbox。
    assert.equal(outbox.get(deliveredAnnounceId)?.status, 'pending');
    outbox.recordAttempt(deliveredAnnounceId, { kind: 'spoken' });
    assert.equal(outbox.get(deliveredAnnounceId)?.status, 'delivered');

    assembled.agent.setTaskReporter?.(null);
    dsh.setReply({
      text: '', speech: '', asyncDispatched: true, asyncTargetId: 'wiring-target-3',
    });
    await runEngineTurn(assembled.engine, '查第三个后台任务', 3);
    await settleCallbacks();
    dsh.announce('快递到了', 'surprised', { targetId: 'wiring-target-3' });
    await settleCallbacks();
    assert.deepEqual(
      outbox.listPending().map((announcement) => ({
        text: announcement.payload.speech,
        emotion: announcement.payload.emotion,
      })),
      [
        { text: '查好了', emotion: 'happy' },
        { text: '快递到了', emotion: 'surprised' },
      ],
      '已播的条目不再 pending，拆掉 reporter 后新任务仍留待播',
    );

    const allBeforeDispose = outbox.listAll().length;
    const lateAnnounce = dsh.announcer();
    assert.ok(lateAnnounce);
    assert.doesNotThrow(() => { assembled.dispose(); });
    assert.doesNotThrow(() => { assembled.dispose(); });
    assert.doesNotThrow(() => { lateAnnounce('释放后忽略', undefined, { targetId: 'wiring-target-3' }); });
    assert.equal(outbox.listAll().length, allBeforeDispose, 'dispose 之后总线不再把播报写进 Outbox');
    assert.deepEqual(
      outbox.listPending().map((announcement) => announcement.sourceRefs[0]?.taskId).sort(),
      [firstTaskId, ledger.list().find((task) => task.query === '查第三个后台任务')?.taskId].sort(),
      'dispose 保留既有 pending，迟到回调不得新增条目',
    );
  } finally {
    assembled.dispose();
    ledger.close();
  }
});

test('assembleStreamingAgent：cascade 有快车道时不接音频车道、也不挂 omni', () => {
  const { assembled } = streamingFrom({
    VOICE_PIPELINE: 'cascade',
    FAST_LANE_API_KEY: 'sk-fast',
  });
  assert.equal(assembled.mode, 'cascade');
  assert.equal(assembled.engine?.mode, 'cascade');
  assert.equal(assembled.speakAnnounce, undefined);
  assert.equal(assembled.cancelAnnounce, undefined);
  assert.equal(assembled.omniShadow, undefined);
  assert.equal(assembled.agent.attachAudioLane, undefined);
  assert.equal(assembled.agent.willServeAudio, undefined);
  assert.equal(typeof assembled.agent.prefetch, 'function');
  assert.doesNotThrow(() => { assembled.dispose(); });
});

test('assembleStreamingAgent：cascade 只读探针 serve=off，不会升成 full', () => {
  const { assembled, lines } = streamingFrom({
    VOICE_PIPELINE: 'cascade',
    OMNI_SHADOW: '1',
    OMNI_ANSWER: 'off',
    DASHSCOPE_API_KEY: 'sk-omni',
    FAST_LANE_API_KEY: 'sk-fast',
  });
  assert.equal(assembled.mode, 'cascade');
  assert.equal(assembled.omniShadow?.serve, 'off');
  assert.equal(assembled.omniShadow?.apiKey, 'sk-omni');
  assert.ok(lines.some((line) => line.includes('只读探针') && line.includes('只量不发声')));
  assert.equal(lines.some((line) => line.includes('**会出声**')), false);
  assembled.dispose();
});

test('assembleStreamingAgent：cascade 关掉快车道时只包住 dsh，不读 process.env 的 key', async () => {
  await withEnv({ FAST_LANE_API_KEY: 'sk-leaked-from-process' }, async () => {
    const cases = [
      { VOICE_PIPELINE: 'cascade', FAST_LANE: '0', FAST_LANE_API_KEY: 'sk-fast' },
      { VOICE_PIPELINE: 'cascade' },
    ];
    for (const env of cases) {
      const activity = newActivityState(0);
      let seen = -1;
      const dsh = scriptedDsh(() => { seen = activity.inflight; });
      const { assembled } = streamingFrom(env, { activity, dsh, log: () => {} });
      assert.equal(assembled.mode, 'cascade');
      assert.equal(assembled.engine, undefined);
      assert.equal(assembled.omniShadow, undefined);
      assert.equal(assembled.speakAnnounce, undefined);
      assert.equal(assembled.agent.attachAudioLane, undefined);
      assert.equal(assembled.agent.willServeAudio, undefined);
      assert.equal(assembled.agent.prefetch, undefined);
      const reply = await assembled.agent.reply('只走 dsh');
      assert.equal(reply.speech, '只走 dsh');
      assert.equal(seen, 1);
      assert.equal(activity.inflight, 0);
      assert.ok(activity.last > 0);
      assembled.dispose();
    }
  });
});

test('assembleStreamingAgent：live 的非法 OMNI_ANSWER 抛错，不退出进程', () => {
  const env = {
    VOICE_PIPELINE: 'live',
    DASHSCOPE_API_KEY: 'sk-omni',
    OMNI_ANSWER: 'sideways',
  };
  const plan = assemblePipelinePlan(env, { sttName: 'qwen-realtime', strict: true });
  assert.throws(
    () => assembleStreamingAgent({
      plan,
      env,
      dshAgent: scriptedDsh().agent,
      tts: silentTts(16_000),
      activity: newActivityState(0),
      memory: () => '',
      taskStatus: () => '',
      audit: () => {},
      speculate: false,
      log: () => {},
    }),
    /OMNI_ANSWER=sideways 不合法（off\|full；clip 已并入 full）/u,
  );
});

// ---------------------------------------------------------------- 静态热词 / 日期 / 记忆摘要

test('resolveAsrLanguage：默认 auto（不写语言），显式语言原样返回', async () => {
  assert.equal(resolveAsrLanguage({}), undefined);
  assert.equal(resolveAsrLanguage({ QWEN_ASR_LANGUAGE: undefined }), undefined);
  assert.equal(resolveAsrLanguage({ QWEN_ASR_LANGUAGE: 'auto' }), undefined);
  assert.equal(resolveAsrLanguage({ QWEN_ASR_LANGUAGE: 'off' }), undefined);
  assert.equal(resolveAsrLanguage({ QWEN_ASR_LANGUAGE: '' }), undefined);
  assert.equal(resolveAsrLanguage({ QWEN_ASR_LANGUAGE: '   ' }), undefined);
  assert.equal(resolveAsrLanguage({ QWEN_ASR_LANGUAGE: ' auto ' }), undefined);
  assert.equal(resolveAsrLanguage({ QWEN_ASR_LANGUAGE: ' off ' }), undefined);
  assert.equal(resolveAsrLanguage({ QWEN_ASR_LANGUAGE: 'zh' }), 'zh');
  assert.equal(resolveAsrLanguage({ QWEN_ASR_LANGUAGE: '  en  ' }), 'en');
  assert.equal(resolveAsrLanguage({ QWEN_ASR_LANGUAGE: 'yue' }), 'yue');

  await withEnv({ QWEN_ASR_LANGUAGE: 'en' }, async () => {
    assert.equal(resolveAsrLanguage(), 'en');
  });
  await withEnv({ QWEN_ASR_LANGUAGE: undefined }, async () => {
    assert.equal(resolveAsrLanguage(), undefined, '没有显式设置时不能默认锁中文');
  });
  await withEnv({ QWEN_ASR_LANGUAGE: '' }, async () => {
    assert.equal(resolveAsrLanguage(), undefined);
  });
});

test('loadStaticAsrCorpus：热词文件与记忆提示合并，QWEN_ASR_CORPUS=0 关掉', () => {
  assert.equal(loadStaticAsrCorpus('花生过敏', { QWEN_ASR_CORPUS: '0' }), '');
  assert.equal(loadStaticAsrCorpus('', { QWEN_ASR_CORPUS: '0' }), '');

  const corpus = loadStaticAsrCorpus('# 注释\n花生过敏\n\n眼镜', {});
  assert.ok(corpus.startsWith('审计 '), `热词文件应当排在记忆前面：${corpus.slice(0, 40)}`);
  assert.ok(corpus.includes('智能体'));
  assert.ok(corpus.includes('花生过敏'));
  assert.equal(corpus.split(' ').filter((word) => word === '眼镜').length, 1, '热词与记忆里的同一个词只留一次');
  assert.equal(corpus.includes('# 注释') || corpus.split(' ').includes('注释'), false);
  assert.ok(corpus.length <= 800);

  const many = Array.from({ length: 300 }, (_, i) => `mw${i}`).join(' ');
  const capped = loadStaticAsrCorpus(many, {});
  assert.ok(capped.length <= 800);
  assert.equal(capped, capped.trimEnd());
  assert.equal(capped.endsWith(' '), false);
  assert.ok(capped.includes('审计'));
  assert.ok(capped.includes('mw0'));
  assert.equal(capped.includes('mw299'), false);
});

test('formatCurrentDateContext：北京时间的日期和星期，不含钟点', () => {
  assert.equal(
    formatCurrentDateContext(new Date('2026-11-24T04:00:00Z')),
    '当前日期：2026年11月24日 星期二（北京时间）',
  );
  assert.equal(
    formatCurrentDateContext(new Date('2026-11-23T16:00:00Z')),
    '当前日期：2026年11月24日 星期二（北京时间）',
  );
  assert.equal(
    formatCurrentDateContext(new Date('2026-11-24T15:45:00Z')),
    '当前日期：2026年11月24日 星期二（北京时间）',
  );
  assert.equal(
    formatCurrentDateContext(new Date('2026-11-24T16:30:00Z')),
    '当前日期：2026年11月25日 星期三（北京时间）',
  );
  assert.equal(
    formatCurrentDateContext(new Date('2026-01-01T00:00:00+08:00')),
    '当前日期：2026年1月1日 星期四（北京时间）',
  );
  const live = formatCurrentDateContext();
  assert.match(live, /^当前日期：\d+年\d+月\d+日 星期[一二三四五六日]（北京时间）$/u);
  assert.equal(/\d{1,2}:\d{2}/u.test(live), false);
});

test('main() 把静态热词、语言和记忆摘要接到 STT 与流式装配', () => {
  const source = readFileSync(MAIN_TS, 'utf8');
  assert.match(source, /memoryFile\.hotwordHints\(\)/u);
  assert.match(source, /loadStaticAsrCorpus\(memoryHints,\s*process\.env\)/u);
  assert.match(source, /resolveAsrLanguage\(process\.env\)/u);
  assert.match(source, /memorySummary:\s*\(\)\s*=>\s*memoryFile\.summary\(\)/u);
  assert.match(source, /asrCorpusText:\s*corpusText/u);
  assert.match(source, /asrLanguage:\s*language/u);
  assert.match(source, /corpusText,\s*language,/u);
});

test('assembleStreamingAgent：live 透传 memoryContext / clockContext / 热词 / 语言', () => {
  let reads = 0;
  const memorySummary = (): string => {
    reads += 1;
    return `第${reads}次`;
  };
  const clockContext = (): string => '当前日期：2026年11月24日 星期二（北京时间）';
  const { assembled } = streamingFrom({
    VOICE_PIPELINE: 'live',
    DASHSCOPE_API_KEY: 'sk-omni',
  }, {
    memorySummary,
    clockContext,
    asrCorpusText: '眼镜 全双工',
    asrLanguage: 'zh',
    log: () => {},
  });
  try {
    assert.equal(assembled.mode, 'live');
    assert.equal(assembled.omniShadow?.serve, 'full');
    assert.equal(assembled.omniShadow?.memoryContext, memorySummary);
    assert.equal(assembled.omniShadow?.clockContext, clockContext);
    assert.equal(assembled.omniShadow?.asrCorpusText, '眼镜 全双工');
    assert.equal(assembled.omniShadow?.asrLanguage, 'zh');
    assert.equal(reads, 0, '装配时不能先把记忆摘要算死');
    const readMemory = assembled.omniShadow?.memoryContext;
    assert.equal(typeof readMemory, 'function');
    if (typeof readMemory === 'function') {
      assert.equal(readMemory(), '第1次');
      assert.equal(readMemory(), '第2次');
    }
  } finally {
    assembled.dispose();
  }

  const emptyCorpus = streamingFrom({
    VOICE_PIPELINE: 'live',
    DASHSCOPE_API_KEY: 'sk-omni',
  }, {
    memorySummary,
    asrCorpusText: '',
    log: () => {},
  });
  try {
    assert.equal(emptyCorpus.assembled.omniShadow?.asrCorpusText, '');
    assert.equal(emptyCorpus.assembled.omniShadow?.asrLanguage, undefined);
    assert.equal(emptyCorpus.assembled.omniShadow?.clockContext?.(), formatCurrentDateContext());
  } finally {
    emptyCorpus.assembled.dispose();
  }

  const defaults = streamingFrom({
    VOICE_PIPELINE: 'live',
    DASHSCOPE_API_KEY: 'sk-omni',
  }, { log: () => {} });
  try {
    assert.equal(defaults.assembled.omniShadow?.memoryContext, undefined);
    assert.equal(defaults.assembled.omniShadow?.asrCorpusText, undefined);
    assert.equal(defaults.assembled.omniShadow?.asrLanguage, undefined);
    assert.equal(typeof defaults.assembled.omniShadow?.clockContext, 'function');
    assert.equal(defaults.assembled.omniShadow?.clockContext?.(), formatCurrentDateContext());
  } finally {
    defaults.assembled.dispose();
  }
});

test('assembleStreamingAgent：cascade 只读探针同样带上静态上下文', () => {
  const memorySummary = (): string => '- 记一条';
  const clockContext = (): string => '当前日期：2026年11月24日 星期二（北京时间）';
  const { assembled } = streamingFrom({
    VOICE_PIPELINE: 'cascade',
    OMNI_SHADOW: '1',
    OMNI_ANSWER: 'off',
    DASHSCOPE_API_KEY: 'sk-omni',
    FAST_LANE_API_KEY: 'sk-fast',
  }, {
    memorySummary,
    clockContext,
    asrCorpusText: '眼镜',
    asrLanguage: 'zh',
    log: () => {},
  });
  try {
    assert.equal(assembled.omniShadow?.serve, 'off');
    assert.equal(assembled.omniShadow?.memoryContext, memorySummary);
    assert.equal(assembled.omniShadow?.clockContext, clockContext);
    assert.equal(assembled.omniShadow?.asrCorpusText, '眼镜');
    assert.equal(assembled.omniShadow?.asrLanguage, 'zh');
  } finally {
    assembled.dispose();
  }
});
