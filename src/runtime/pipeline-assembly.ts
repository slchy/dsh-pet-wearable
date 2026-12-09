/**
 * 语音管道装配。`live` 与 `cascade` 只装其中一条；不读 `process.env`。
 *
 * 热路径上那几行 `envNum` / `env['FAST_LANE_*']` 的字面量是
 * `scripts/time-knobs.py` 的扫描点，保持单行，不要改写成别的读法。
 */
import {
  InMemoryAnnouncementOutbox,
  type AnnouncementOutbox,
  type DeliveryAttemptOutcome,
} from '../announcement-outbox.ts';
import type { Clock } from '../app/clock.ts';
import type { AnnounceItem } from '../app/dialog.ts';
import {
  InMemoryBackgroundTaskLedgerV2,
  type BackgroundTaskLedgerV2,
} from '../background-task-ledger-v2.ts';
import type { EngineEvent, FastVoiceEngine } from '../engine-contract.ts';
import { systemClock, trackActivity, type ActivityState } from '../keepalive.ts';
import { defaultLogSink } from '../logger.ts';
import {
  resolveVoicePipelineFromEnv,
  type PipelinePlan,
  type VoicePipelineMode,
} from '../pipeline-mode.ts';
import { CascadeAgent, LiveOrchestrator } from '../pipelines/index.ts';
import { CascadeLedgerBridge, wrapCascadeWithLedger } from '../pipelines/cascade-agent.ts';
import type { AgentProvider, TtsProvider } from '../providers.ts';
import { realtimeLiveDefaults, resolveRealtimeDialect } from '../realtime-dialect.ts';
import { resolveLiveApiKey } from '../voice-config.ts';
import {
  createTaskControlRouter,
  DEFAULT_TASK_CONTROL_MODEL,
  type TaskControlRouter,
} from '../task-control-router.ts';
import type { VoiceSessionOptions } from '../voice-session.ts';
import { formatCurrentDateContext, loadRefineHotwords } from './asr-context.ts';
import { resolveAsrRefiner, type AsrRefiner } from './asr-refine.ts';
/** `FrontedAgent` 的装配结论，见 {@link shouldCreateFrontedAgent}。 */
export interface FrontedPlan {
  /** 要不要造这个装饰器。`false` 时 agent 保持原样（纯 `VoiceAgent`）。 */
  readonly create: boolean;
  /** 传给 `FrontedAgent` 的 `apiKey`：`''` = 级联文本模型关，只留 omni + dsh。 */
  readonly cascadeKey: string;
  /** 为什么是这个结论（`cascade` / `omni-only` / `off` / `no-key`），只用于日志与单测。 */
  readonly why: 'cascade' | 'omni-only' | 'off' | 'no-key';
}

/**
 * 造不造 `FrontedAgent` —— 纯判据，装配层照它执行。
 *
 * 这里错一次的代价是**静默**的：`FrontedAgent` 同时拿着级联文本快车道和 omni 音频
 * 车道的挂载点（`attachAudioLane` / `willServeAudio` / `noteServedTurn`）。以前它只在
 * 「有 `FAST_LANE_API_KEY`」时才造，于是删掉 qwen-flash 的 key 就顺手把 omni 也删了：
 * `VoiceAgent` 没有那些可选方法，`trackActivity` 转发的也是 `undefined`，宿主一路
 * 静默降级，日志里只有一句「快车道 关」。
 *
 * 所以现在的判据是**两件事任一成立**：
 * - 有 key 且没被 `FAST_LANE=0` 关掉 → 级联照旧；
 * - omni 车道会启用（`omniWillEnable`）→ 也必须造，但 `apiKey: ''`
 *   （`routeTurn()` 见 `cascade: false` 就直接跳过级联，只留 `live` + `dsh`）。
 *
 * **别把 `fastOff` 当成「omni 也关」**：那个开关只管文本快车道。
 */
export function shouldCreateFrontedAgent(input: {
  readonly fastOff: boolean;
  readonly fastKey: string;
  readonly omniEnabled: boolean;
}): FrontedPlan {
  if (!input.fastOff && input.fastKey !== '') {
    return { create: true, cascadeKey: input.fastKey, why: 'cascade' };
  }
  if (input.omniEnabled) {
    return { create: true, cascadeKey: '', why: 'omni-only' };
  }
  return { create: false, cascadeKey: '', why: input.fastOff ? 'off' : 'no-key' };
}

/**
 * 启动期管道计划。纯函数：只看传入的 `env`，不读 `process.env`。
 *
 * `main()` 在 `--agent dsh` 的流式装配上调用它；非法值、live 缺 key、
 * live 的 STT 不是 `qwen-realtime` 都从这里抛出去，由调用方打印后退出。
 */
export function assemblePipelinePlan(
  env: Record<string, string | undefined>,
  opts?: {
    readonly sttName?: string;
    readonly sttSupportsManualEndpoint?: boolean;
    readonly strict?: boolean;
  },
): PipelinePlan {
  return resolveVoicePipelineFromEnv(env, opts);
}

/**
 * 热路径引擎的 `respond()` 不经过 `trackActivity` 包过的 `reply()`
 * （`toEngine()` 拿的是装饰器自己的 `this`）。
 *
 * 不在这里记账的话，空闲时钟停在进程启动那一刻：用户一直在说话，
 * 保活仍会在 180 分钟后往 dsh 打一枪。
 */
function watchEngineActivity(
  engine: FastVoiceEngine,
  state: { inflight: number; last: number },
): FastVoiceEngine {
  const respond: FastVoiceEngine['respond'] = (turn, signal) => {
    state.inflight += 1;
    let gen: AsyncIterable<EngineEvent>;
    try {
      gen = engine.respond(turn, signal);
    } catch (error) {
      state.inflight -= 1;
      state.last = systemClock.now();
      throw error;
    }
    return (async function* () {
      try {
        yield* gen;
      } finally {
        state.inflight -= 1;
        state.last = systemClock.now();
      }
    })();
  };
  return new Proxy(engine, {
    get(target, prop) {
      if (prop === 'respond') return respond;
      if (prop === 'constructor') return Reflect.get(target, prop, target);
      const value = Reflect.get(target, prop, target);
      return typeof value === 'function' ? value.bind(target) : value;
    },
  });
}

function envNum(env: Record<string, string | undefined>, name: string, fallback: number): number {
  const raw = env[name];
  if (raw === undefined || raw === '') return fallback;
  const parsed = Number(raw);
  return Number.isFinite(parsed) ? parsed : fallback;
}

function cancelModeOf(env: Record<string, string | undefined>): 'rpc' | 'interrupt' | 'off' {
  const mode = env['FAST_LANE_CANCEL'];
  return mode === 'sigint' ? 'interrupt' : mode === 'off' ? 'off' : 'rpc';
}

/**
 * Pure Live 的控制面路由器：显式注入优先，否则按 `env` 自动装配。
 *
 * 没 key 或 `TASK_CONTROL_ROUTER=0` 时返回 `null` —— 编排层会继续走既有的
 * 本地同步判据，离线单测与无 DashScope 的部署都不触网。
 */
function autoTaskControlRouter(
  env: Record<string, string | undefined>,
  log: (line: string) => void,
): TaskControlRouter | null {
  if (env['TASK_CONTROL_ROUTER'] === '0') return null;
  const apiKey = env['TASK_CONTROL_API_KEY']?.trim()
    || env['DASHSCOPE_API_KEY']?.trim()
    || '';
  if (apiKey === '') return null;
  const model = env['TASK_CONTROL_MODEL']?.trim() || DEFAULT_TASK_CONTROL_MODEL;
  const baseUrl = env['TASK_CONTROL_BASE_URL']?.trim();
  return createTaskControlRouter({
    apiKey,
    model,
    ...(baseUrl === undefined || baseUrl === '' ? {} : { baseUrl }),
    log,
  });
}

/**
 * 级联要逐条记忆，直播编排要一整段注记。调用方统一传
 * `relevant().join('\n')`，这里再拆开。空串是「没有」，不能变成 `['']`。
 */
function memoryLines(memory: (text: string) => string): (text: string) => readonly string[] {
  return (text) => {
    const block = memory(text);
    if (block.trim() === '') return [];
    return block.split('\n');
  };
}

interface OmniStaticInput {
  readonly memorySummary?: () => string;
  readonly clockContext?: () => string;
  readonly asrCorpusText?: string;
  readonly asrLanguage?: string;
}

/** 影子上的静态上下文。记忆摘要留成函数，每条新连接再读一次。 */
function omniStaticContext(ctx: OmniStaticInput): {
  readonly memoryContext?: () => string;
  readonly clockContext: () => string;
  readonly asrCorpusText?: string;
  readonly asrLanguage?: string;
} {
  return {
    ...(ctx.memorySummary === undefined ? {} : { memoryContext: ctx.memorySummary }),
    clockContext: ctx.clockContext ?? (() => formatCurrentDateContext()),
    ...(ctx.asrCorpusText === undefined ? {} : { asrCorpusText: ctx.asrCorpusText }),
    ...(ctx.asrLanguage === undefined ? {} : { asrLanguage: ctx.asrLanguage }),
  };
}

function streamingOmniShadow(
  plan: PipelinePlan,
  env: Record<string, string | undefined>,
  log: (line: string) => void,
  ctx: OmniStaticInput = {},
): NonNullable<VoiceSessionOptions['omniShadow']> | undefined {
  const url = (env['LIVE_URL'] ?? env['OMNI_URL'])?.trim();
  const dialect = resolveRealtimeDialect(env['LIVE_DIALECT'] ?? env['OMNI_DIALECT'], url);
  const defaults = realtimeLiveDefaults(dialect);
  const model = (env['LIVE_MODEL'] ?? env['OMNI_SHADOW_MODEL'])?.trim();
  const voice = (env['LIVE_VOICE'] ?? env['OMNI_VOICE'])?.trim();
  const asrModel = (
    env['OMNI_REALTIME_ASR_MODEL']
    ?? env['LIVE_ASR_MODEL']
    ?? env['OMNI_ASR_MODEL']
  )?.trim();
  const extraOpts = {
    ...(url ? { url } : {}),
    ...(dialect === 'dashscope' ? {} : { dialect }),
    ...(model ? { model } : {}),
    ...(voice ? { voice } : {}),
    ...(asrModel ? { asrModel } : {}),
  };
  const apiKey = resolveLiveApiKey(env);
  if (plan.mode === 'live') {
    const requested = (env['OMNI_ANSWER'] ?? '').trim().toLowerCase();
    if (requested !== '' && requested !== 'off' && requested !== 'full' && requested !== 'clip') {
      throw new Error(`OMNI_ANSWER=${requested} 不合法（off|full；clip 已并入 full）`);
    }
    if (requested === 'clip') {
      log('管道      OMNI_ANSWER=clip 已取消，纯 live 按 full 出声');
    }
    const omniShadow = { apiKey, serve: 'full' as const, ...extraOpts, ...omniStaticContext(ctx) };
    log(
      `影子    live 前台开（${dialect} / ${omniShadow.model ?? defaults.model}，`
      + `**会出声** serve=${omniShadow.serve}）\n`,
    );
    return omniShadow;
  }
  if (plan.useOmniProbeOnly) {
    const omniShadow = { apiKey, serve: 'off' as const, ...extraOpts, ...omniStaticContext(ctx) };
    log(
      `影子    live 只读探针（${dialect} / ${omniShadow.model ?? defaults.model}，只量不发声）\n`,
    );
    return omniShadow;
  }
  return undefined;
}

/** {@link assembleStreamingAgent} 的显式依赖。不读 `process.env`。 */
export interface AssembleStreamingAgentDeps {
  readonly plan: PipelinePlan;
  readonly env: Record<string, string | undefined>;
  readonly dshAgent: AgentProvider;
  readonly tts: TtsProvider;
  readonly activity: ActivityState;
  readonly memory: (text: string) => string;
  readonly taskStatus: () => string;
  readonly audit: (name: string, data: Record<string, unknown>) => void;
  readonly speculate: boolean;
  /** ADR-0006 持久账本（Slice 2 唯一 v2 实现）。 */
  readonly ledger?: BackgroundTaskLedgerV2;
  /** 统一播报 Outbox；缺省时优先复用账本的 `outbox`，再退化为进程内实例。 */
  readonly outbox?: AnnouncementOutbox;
  readonly log?: (line: string) => void;
  readonly memorySummary?: () => string;
  readonly clockContext?: () => string;
  readonly asrCorpusText?: string;
  readonly asrLanguage?: string;
  /** 显式注入精转器（`null` = 关闭）；不传则按 `env` 自己解析。 */
  readonly refineAsr?: AsrRefiner | null;
  /** 记忆里的热词提示，拼进精转的静态 corpus。 */
  readonly refineHotwords?: string;
  /** 精转替换流式初转时回调（Web 端用来更新浮层字幕）。 */
  readonly onAsrRefined?: (text: string, previous: string) => void;
  /** 显式注入统一任务控制面路由器（`null` = 禁用）；不传则按 `env` 自动装配。 */
  readonly taskControlRouter?: TaskControlRouter | null;
  /** 可选注入时钟（S5-1，透传给 Live 编排器与后台总线）。 */
  readonly clock?: Clock;
}

/** `VOICE_PIPELINE=live | cascade` 装配完、可以直接交给 `runVoiceServer` 的那一套。 */
export interface AssembledStreamingPipeline {
  readonly mode: VoicePipelineMode;
  readonly agent: AgentProvider;
  /** 已经用 `trackActivity` 的同一份 `activity` 包过 `respond()`。 */
  readonly engine?: FastVoiceEngine;
  readonly omniShadow?: VoiceSessionOptions['omniShadow'];
  readonly speakAnnounce?: VoiceSessionOptions['speakAnnounce'];
  readonly cancelAnnounce?: VoiceSessionOptions['cancelAnnounce'];
  readonly pauseAnnounce?: VoiceSessionOptions['pauseAnnounce'];
  readonly onForegroundTurnSettled?: VoiceSessionOptions['onForegroundTurnSettled'];
  readonly shouldSkipAnnounce?: VoiceSessionOptions['shouldSkipAnnounce'];
  readonly onFallbackAnnounceSpoken?: VoiceSessionOptions['onFallbackAnnounceSpoken'];
  /**
   * 清空播报时的 dropped 结算口。生产链必须一路带到 `DialogRuntime`，
   * 否则 `LiveSessionState` 的对应任务会永远停在 `pending`。
   */
  readonly onAnnounceDropped?: VoiceSessionOptions['onAnnounceDropped'];
  /** `speakAnnounce` 失败的可观测口。失败保持 `pending`，不是结算。 */
  readonly onAnnounceFailed?: VoiceSessionOptions['onAnnounceFailed'];
  /** 共享播报 Outbox（Slice 2 供 VoiceConnection / DialogRuntime 统一使用）。 */
  readonly outbox: AnnouncementOutbox;
  /** 统一 Outbox 结算出口（宿主可覆盖；缺省由连接层直接回写 outbox）。 */
  readonly onAnnounceOutcome?: VoiceSessionOptions['onAnnounceOutcome'];
  readonly dispose: () => void;
}

/** `runVoiceServer` 实际接收的播报回调子集。 */
export type VoiceServerAnnounceOptions = Partial<Pick<VoiceSessionOptions,
  | 'speakAnnounce'
  | 'cancelAnnounce'
  | 'pauseAnnounce'
  | 'onForegroundTurnSettled'
  | 'onFallbackAnnounceSpoken'
  | 'shouldSkipAnnounce'
  | 'onAnnounceDropped'
  | 'onAnnounceFailed'
  | 'outbox'
  | 'onAnnounceOutcome'>>;

/**
 * 把流式装配的播报出口折成 `runVoiceServer` 的入参。
 *
 * 只复制确实存在的回调，不能让 `{ speakAnnounce: undefined }` 这种键混进
 * `runVoiceServer`：`DialogRuntime` 用「键是否存在」判断能力，例如
 * `cancelAnnounce` 只在同一装配里真的能接管播报时才有意义。`pauseAnnounce` 与
 * `cancelAnnounce` 同口径 —— 没有自定义播报口时，「暂停播报」本身就没有可暂停的
 * 对象，孤立的 `pauseAnnounce` 不转发（`DialogRuntime` 会回退到 `cancelAnnounce`）。
 * 其余结算/门控回调与 `speakAnnounce` 相互独立 —— Cascade 没有自定义播报口，但
 * `outbox` 与 `onAnnounceOutcome` 仍必须转发，否则重连补播与结算无处落地。
 * `onForegroundTurnSettled` 也独立转发：它管的是「前台这一问问完了」，
 * 与播报口是不是 live 无关。
 */
export function voiceServerAnnounceOptions(
  streaming: Partial<Pick<AssembledStreamingPipeline,
    | 'speakAnnounce'
    | 'cancelAnnounce'
    | 'pauseAnnounce'
    | 'onForegroundTurnSettled'
    | 'onFallbackAnnounceSpoken'
    | 'shouldSkipAnnounce'
    | 'onAnnounceDropped'
    | 'onAnnounceFailed'
    | 'outbox'
    | 'onAnnounceOutcome'>> | null | undefined,
): VoiceServerAnnounceOptions {
  if (streaming === null || streaming === undefined) return {};
  const {
    speakAnnounce,
    cancelAnnounce,
    pauseAnnounce,
    onForegroundTurnSettled,
    onFallbackAnnounceSpoken,
    shouldSkipAnnounce,
    onAnnounceDropped,
    onAnnounceFailed,
    outbox,
    onAnnounceOutcome,
  } = streaming;
  return {
    ...(outbox === undefined ? {} : { outbox }),
    ...(onAnnounceOutcome === undefined ? {} : { onAnnounceOutcome }),
    ...(speakAnnounce === undefined
      ? {}
      : {
        speakAnnounce,
        ...(cancelAnnounce === undefined ? {} : { cancelAnnounce }),
        ...(pauseAnnounce === undefined ? {} : { pauseAnnounce }),
      }),
    ...(onForegroundTurnSettled === undefined ? {} : { onForegroundTurnSettled }),
    ...(onFallbackAnnounceSpoken === undefined ? {} : { onFallbackAnnounceSpoken }),
    ...(shouldSkipAnnounce === undefined ? {} : { shouldSkipAnnounce }),
    ...(onAnnounceDropped === undefined ? {} : { onAnnounceDropped }),
    ...(onAnnounceFailed === undefined ? {} : { onAnnounceFailed }),
  };
}

/**
 * `--agent dsh` 的流式热路径。`live` 与 `cascade` 只装其中一条。
 *
 * 不读 `process.env`：密钥、档位、快车道旋钮都只看 `env`。
 * `main()` 在 TTS 就绪后调用，装配结果与原先写在 `main()` 里的那一段相同。
 */
export function assembleStreamingAgent(input: AssembleStreamingAgentDeps): AssembledStreamingPipeline {
  const {
    plan, env, dshAgent, tts, activity, memory, taskStatus, audit, speculate,
  } = input;
  const log = input.log ?? defaultLogSink;

  if (plan.mode === 'live') {
    // pure-live-assembly：只要直播编排。文本级联不装。
    // 非法 OMNI_ANSWER 在造编排器之前抛出，免得退出时留下一条没人 dispose 的总线。
    const omniShadow = streamingOmniShadow(plan, env, log, {
      memorySummary: input.memorySummary,
      clockContext: input.clockContext,
      asrCorpusText: input.asrCorpusText,
      asrLanguage: input.asrLanguage,
    });
    const refineHotwords = loadRefineHotwords(input.refineHotwords ?? '', env);
    const refineAsr = input.refineAsr !== undefined
      ? input.refineAsr
      : resolveAsrRefiner(env, {
        staticContext: refineHotwords,
        ...(input.asrLanguage === undefined ? {} : { language: input.asrLanguage }),
        log,
      });
    if (refineAsr !== null) {
      log('精转      委派 dsh 前自动整句高精度重转（VOICE_REFINE_ASR=0 关闭）');
    }
    // Live 管道必须有账本：未注入时造进程内实现，Outbox 与账本共用同一实例。
    // 这样 `pipeline.outbox === orch.outbox === ledger.outbox` 永远成立。
    const liveLedger: BackgroundTaskLedgerV2 = input.ledger ?? new InMemoryBackgroundTaskLedgerV2();
    // 严禁 Outbox 脑裂：注入的投递域必须就是账本里的那一份。否则同一份播报会在
    // 两个 Outbox 里各自结算，取消与补播各走一边，账本也看不到真实投递态。
    if (input.outbox !== undefined && input.outbox !== liveLedger.outbox) {
      throw new Error('Live pipeline outbox must match ledger.outbox');
    }
    const liveOutbox: AnnouncementOutbox = liveLedger.outbox;
    // S1：显式注入优先（`null` = 关闭）；未注入时按 env 自动装配，无 key 即保持
    // 既有的本地同步回退。路由器本身不发请求，真正调用只发生在控制上下文里。
    const taskControlRouter: TaskControlRouter | null = input.taskControlRouter !== undefined
      ? input.taskControlRouter
      : autoTaskControlRouter(env, log);
    // time-knobs 扫这一行。不要拆行，也不要改成 process.env。
    // S5-1：Pure Live 异步后台任务等待上限；0/非正值禁用硬超时（到期记 unknown）。
    const asyncTimeoutMs = envNum(env, 'VOICE_ASYNC_TIMEOUT_MS', 180_000);
    const orch = new LiveOrchestrator({
      inner: dshAgent,
      tts,
      // 编排器要的是一整段注记；记忆文件返回的是几条，调用方已经拼好。
      memory,
      log,
      outbox: liveOutbox,
      ledger: liveLedger,
      taskControlRouter,
      asyncTimeoutMs,
      ...(input.clock === undefined ? {} : { clock: input.clock }),
      ...(refineAsr === null ? {} : { refineAsr }),
      ...(input.onAsrRefined === undefined ? {} : { onAsrRefined: input.onAsrRefined }),
      ...(refineHotwords !== '' ? { refineHotwords } : {}),
      ...(audit === undefined ? {} : { audit }),
    });
    // ADR-0005 §7：回调路由已在构造器里装好，这里只把账本当前 attempt 投影
    // 进 LiveSessionStore。旧 attempt 的 pending 留在同一份 `outbox`，不再搬运；
    // 种子事件不派单、不续作、不写账。
    if (input.ledger !== undefined) orch.seedRecoveredTasks();
    const agent = trackActivity(orch, activity);
    const engine = watchEngineActivity(orch.toEngine(), activity);
    return {
      mode: plan.mode,
      agent,
      engine,
      ...(omniShadow === undefined ? {} : { omniShadow }),
      speakAnnounce: (item, playAudio) => orch.speakBackgroundReport(item, playAudio),
      cancelAnnounce: () => { orch.cancelBackgroundSpeech(); },
      // 显式暂停与「插话打断」不是一件事：前者要 Outbox 把在途播报记成
      // `partially_delivered`（保留 `remainingText`，之后能续播），后者是取消。
      pauseAnnounce: () => { orch.pauseBackgroundSpeech(); },
      onForegroundTurnSettled: () => { orch.resumeAfterInquiry(); },
      shouldSkipAnnounce: (item) => orch.shouldSkipBackgroundReport(item),
      onFallbackAnnounceSpoken: (item, interrupted) => {
        orch.noteFallbackAnnounceSpoken(item, interrupted);
      },
      onAnnounceDropped: (item) => { orch.settleAnnounceDropped(item); },
      onAnnounceFailed: (item, error) => { orch.noteAnnounceFailure(item, error); },
      outbox: orch.outbox,
      dispose: () => { orch.dispose(); },
    };
  }

  // pure-cascade-assembly：只要级联，或关掉快车道后的直连 dsh。不接 omni 发声。
  const fastModel = env['FAST_LANE_MODEL'] ?? 'qwen-flash';
  // 唯一共享 Outbox：显式注入优先，其次复用账本内的同一引用，最后退化为进程内实例。
  const outbox: AnnouncementOutbox = input.outbox ?? input.ledger?.outbox ?? new InMemoryAnnouncementOutbox();
  const baseUrl = env['FAST_LANE_BASE_URL'];
  const fastBaseUrl = baseUrl === undefined ? {} : { baseUrl };
  // time-knobs 扫这一行。不要拆行，也不要改成 process.env。
  const delegateEnabled = (env['FAST_LANE_DELEGATE'] ?? '0') !== '0';
  // S17：cascade 与 Live 同等接账本。桥只挂在真正的 dsh 上，快车道路由不变。
  const ledgerBridge = input.ledger === undefined
    ? null
    : new CascadeLedgerBridge({
      ledger: input.ledger,
      inner: dshAgent,
      log,
    });
  let agent: AgentProvider;
  let engine: FastVoiceEngine | undefined;
  if (plan.useCascadeFastLane) {
    const cascadeAgent = new CascadeAgent({
      inner: dshAgent,
      apiKey: plan.cascadeKey,
      model: fastModel,
      ...fastBaseUrl,
      // time-knobs：TIMEOUT / PREFETCH / PARTIAL_SPECULATE 保持单行字面量。
      timeoutMs: envNum(env, 'FAST_LANE_TIMEOUT_MS', 1_200),
      speculate,
      cancelMode: cancelModeOf(env),
      maxChars: envNum(env, 'FAST_LANE_MAX_CHARS', 14),
      prefetch: env['FAST_LANE_PREFETCH'] !== '0',
      partialSpeculate: env['FAST_LANE_PARTIAL_SPECULATE'] !== '0',
      specMinChars: envNum(env, 'FAST_LANE_SPEC_MIN_CHARS', 6),
      windowChars: envNum(env, 'FAST_LANE_WINDOW_CHARS', 800),
      keepTurns: envNum(env, 'FAST_LANE_KEEP_TURNS', 0),
      hedge: envNum(env, 'FAST_LANE_HEDGE', 2),
      delegateEnabled,
      taskStatus,
      memory: memoryLines(memory),
      log,
      audit,
      ...(ledgerBridge === null ? {} : { ledgerBridge }),
    });
    agent = trackActivity(cascadeAgent, activity);
    engine = watchEngineActivity(cascadeAgent.toEngine(tts), activity);
  } else {
    agent = trackActivity(
      ledgerBridge === null ? dshAgent : wrapCascadeWithLedger(dshAgent, ledgerBridge),
      activity,
    );
    engine = undefined;
  }
  const omniShadow = streamingOmniShadow(plan, env, log, {
    memorySummary: input.memorySummary,
    clockContext: input.clockContext,
    asrCorpusText: input.asrCorpusText,
    asrLanguage: input.asrLanguage,
  });
  return {
    mode: plan.mode,
    agent,
    ...(engine === undefined ? {} : { engine }),
    ...(omniShadow === undefined ? {} : { omniShadow }),
    ...(ledgerBridge === null ? {} : {
      shouldSkipAnnounce: (item: AnnounceItem) => ledgerBridge.shouldSkipAnnounce(item),
      onFallbackAnnounceSpoken: (item: AnnounceItem, interrupted: boolean) => {
        ledgerBridge.onFallbackAnnounceSpoken(item, interrupted);
      },
      onAnnounceDropped: (item: AnnounceItem) => { ledgerBridge.onAnnounceDropped(item); },
      onAnnounceOutcome: (item: AnnounceItem, outcome: DeliveryAttemptOutcome) =>
        ledgerBridge.onAnnounceOutcome(item, outcome),
      onAnnounceFailed: (item: AnnounceItem, error: Error) => {
        ledgerBridge.onAnnounceFailed(item, error);
      },
    }),
    outbox,
    dispose: () => { ledgerBridge?.dispose(); },
  };
}
