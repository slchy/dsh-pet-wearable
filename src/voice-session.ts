/**
 * 一条连接的编排入口。
 *
 * 实现在 `src/voice/`。这里只再导出公开符号，外部 import 路径保持不变。
 */
import type { AnnounceItem } from './app/dialog.ts';
import type { VoiceSessionOptions as BaseVoiceSessionOptions } from './voice/session-options.ts';

export {
  UPSTREAM_SAMPLE_RATE,
} from './voice/session-options.ts';
export type {
  VoiceService,
} from './voice/session-options.ts';

/**
 * 公开的连接配置：在 `session-options` 的基础形状上补齐播报结算出口。
 *
 * `AssembledStreamingPipeline` / `runVoiceServer` / `VoiceConnection` /
 * `DialogRuntime` 都从这一个 facade 取类型；新字段必须留在同一个
 * `VoiceSessionOptions` 上，不能每层各造一份 `as` 形状。基础形状在
 * `voice/session-options.ts`，这里只做纯类型的扩展，没有运行时实现。
 */
export interface VoiceSessionOptions extends BaseVoiceSessionOptions {
  /**
   * 条目**尚未开始**就被 `clearAnnounce()` 清掉时的结算口。
   *
   * Pure Live 接到 `LiveOrchestrator.settleAnnounceDropped()`：把 `pending`
   * 结算成 `dropped`，刷新 Omni 单槽快照，之后不再排进下一轮。与
   * {@link onAnnounceSettled} 的 `'dropped'` 二选一，不会双调。
   */
  readonly onAnnounceDropped?: (item: AnnounceItem) => void;
  /** 通用的播报结算口；`'dropped'` 只在没有 {@link onAnnounceDropped} 时走这里。 */
  readonly onAnnounceSettled?: (
    item: AnnounceItem,
    outcome: 'spoken' | 'interrupted' | 'dropped',
  ) => void;
  /** `speakAnnounce` 抛错时的可观测出口（优先于 {@link onAnnounceError}）。失败不是结算。 */
  readonly onAnnounceFailed?: (item: AnnounceItem, error: Error) => void;
  /** `speakAnnounce` 抛错时的备用可观测出口。失败不是结算。 */
  readonly onAnnounceError?: (item: AnnounceItem, error: Error) => void;
}

/** `runVoiceServer` 的入参：与 {@link VoiceSessionOptions} 是同一类型。 */
export type VoiceServerOptions = VoiceSessionOptions;

export {
  assemblerSilenceFromGate,
  resolveEndpointDetector,
} from './voice/endpoint-wire.ts';
export type { EndpointDetector } from './voice/endpoint-wire.ts';

export {
  announceListenMs,
  shouldWakeOnReady,
} from './voice/mic-phase.ts';
export type { MicPhase } from './voice/mic-phase.ts';

export { mergePowerReading } from './voice/device-io.ts';

export { VoiceConnection } from './voice/connection.ts';

export { runVoiceServer } from './voice/server.ts';
