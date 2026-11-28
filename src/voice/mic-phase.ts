/**
 * 一条连接上的开麦相位。
 *
 * 以前是散落的 `micPending` 布尔：`listen.start` 还没发出去就先置位，
 * 发送失败就永远停在「正在开」，`onClose` 也不叫醒等麦的人。
 * 现在只许经 {@link MicController} 迁移，而且只认**显式发出的** `listen.start`：
 * 连接就绪本身不再自动开麦，上行音频也不再被当成「该开麦」的证据。
 *
 * 等麦超时走注入的 {@link Clock}，`VirtualClock` 能把超时一次推进；
 * `SystemClock.after` 返回的取消函数在结算时清掉句柄。
 */
import type { Cancel, Clock } from '../app/clock.ts';
import type { DeviceCall } from '../devices/primitives.ts';
import { DEFAULT_PET_PARAMS } from '../pet/brain/registry.ts';
import type { VoiceSessionOptions } from './session-options.ts';

/**
 * - `idle` 没在开麦，也没在等首帧
 * - `opening` `listen.start` **已经发出去**，在等首帧上行
 * - `open` 看到了有效上行音频
 * - `closed` 吸收态：连接收尾，不再出来
 */
export type MicPhase = 'idle' | 'opening' | 'open' | 'closed';

function canEnterMic(from: MicPhase, to: MicPhase): boolean {
  if (from === to) {
    return true;
  }
  if (to === 'closed') {
    return true;
  }
  switch (from) {
    case 'idle':
      return to === 'opening';
    case 'opening':
      return to === 'open' || to === 'idle';
    case 'open':
      return to === 'opening' || to === 'idle';
    case 'closed':
      return false;
    default:
      return false;
  }
}

/**
 * 播报开麦后还要听多久。
 *
 * `params.listenMs` 是宠物参数上的显式值，优先用它。没有的话用这一层的
 * `listenMs`——启动程序把 `PET_LISTEN_MS` 放在这里，不放进 `params`。
 * 两边都没有才落到默认 8 s。只读默认值会让环境变量对播报开麦完全失效。
 */
export function announceListenMs(
  proactive: VoiceSessionOptions['proactive'],
): number {
  return proactive?.params?.listenMs
    ?? proactive?.listenMs
    ?? DEFAULT_PET_PARAMS.listenMs;
}

/**
 * 开麦相位机向外要的端口。
 *
 * 相位机不再自己发 `listen.start`（连接就绪自动开麦已拆除），也不读佩戴：
 * 「要不要开麦」由对话层按播报队列与佩戴状态决定，这里只记录**已经发出**的
 * `listen.start` 走到了哪一步。
 */
export interface MicPorts {
  readonly clock: Clock;
  connClosed(): boolean;
  /** 相位进入 `open` 之后：记档、通知应用层。等麦的人已经先被叫醒。 */
  onOpened(): void;
}

/**
 * 开麦相位的唯一写入点。
 *
 * `beginClose()` 只挡住后续 `listen.start`（告别那 250 ms、被新连接顶掉）。
 * `absorb()` 才进入 `closed` 并叫醒还在等首帧的人。
 */
export class MicController {
  private readonly ports: MicPorts;
  private micPhase: MicPhase = 'idle';
  /** `end_session` 已发出、socket 还没关。这段时间拒绝 `listen.start`。 */
  private linkClosing = false;
  /**
   * 等首帧上行的人。参数是「麦开了没有」。
   *
   * 每个 waiter 结算时（无论 true / false / 超时）都会把自己摘出这里，
   * 不留给下一次 `listen.stop` / `absorb` / 新相位顺带清理。
   */
  private micWaiters: Array<(opened: boolean) => void> = [];

  constructor(ports: MicPorts) {
    this.ports = ports;
  }

  get phase(): MicPhase {
    return this.micPhase;
  }

  /** `closing` / `closed`：半关、对端已关、或开麦相位已经吸收。 */
  listenStartBlocked(): boolean {
    return this.linkClosing || this.micPhase === 'closed' || this.ports.connClosed();
  }

  /**
   * `listen.start` / `listen.stop` 只有在字节真的交出去之后才改相位。
   *
   * 开麦成功 → `opening`（等首帧）；`beginClose()` 之后不再接受新的开麦。
   * 关麦成功且还在 `opening` / `open` → 回到 `idle`，并把等待者按
   * 「这次开麦结束」放开，避免再耗满超时。
   */
  noteListenSent(call: DeviceCall): void {
    if (call.op === 'listen.start') {
      if (this.listenStartBlocked()) {
        return;
      }
      this.enterMic('opening');
      return;
    }
    if (call.op !== 'listen.stop' || this.micPhase === 'closed') {
      return;
    }
    if (this.micPhase === 'opening' || this.micPhase === 'open') {
      this.enterMic('idle');
    }
    this.resolveMicWaiters(true);
  }

  /**
   * 有效上行音频。空载荷由调用方滤掉：空帧不是「设备在采集」的证据。
   *
   * 只有 `opening`（显式 `listen.start` 之后）的第一帧算「麦真的开了」。
   * `idle` 下的音频没有开麦请求，`open` 下的后续帧属于对话层 —— 两者都
   * 保持当前相位，不触发 `onOpened()`，也不会把 `listen.stop` 后的尾包翻回 `open`。
   */
  noteUplinkAudio(): void {
    if (this.micPhase !== 'opening') {
      return;
    }
    if (!this.enterMic('open')) {
      return;
    }
    this.resolveMicWaiters(true);
    this.ports.onOpened();
  }

  /**
   * 等麦开，最多 `timeoutMs`。
   *
   * 播报用（ADR-0001 §6）：设备支持 `listen.start` 时，播报也先开麦再开口，
   * 这样播报一开口就能被插话；超时照播。连接收尾时立刻以 `false` 醒来，
   * 不再耗满 `micOpenTimeoutMs`。
   */
  awaitMicOpen(timeoutMs: number): Promise<boolean> {
    if (this.micPhase === 'open') {
      return Promise.resolve(true);
    }
    if (this.micPhase !== 'opening') {
      return Promise.resolve(false);
    }
    return new Promise<boolean>((resolve) => {
      let settled = false;
      let cancel: Cancel | null = null;
      const waiter = (opened: boolean): void => {
        // 显式叫醒以参数为准。closed 是吸收态，迟到的 true 也不许报开麦成功。
        finish(this.micPhase === 'closed' ? false : opened);
      };
      const finish = (opened: boolean): void => {
        if (settled) {
          return;
        }
        settled = true;
        // 只摘自己：同相位可能还有别的等待者，不能顺带清掉。
        const index = this.micWaiters.indexOf(waiter);
        if (index !== -1) {
          this.micWaiters.splice(index, 1);
        }
        cancel?.();
        resolve(opened);
      };
      cancel = this.ports.clock.after(timeoutMs, () => {
        // 成功由 noteUplinkAudio / listen.stop 叫醒并取消这个定时器。
        // 走到这里时，相位已经离开那次 opening，或者还停在 opening 但等到了超时，
        // 都算「这次没开成」。finish 会当刻把这个 waiter 摘出 micWaiters，
        // 后续相位结算不会再找它。
        finish(false);
      });
      this.micWaiters.push(waiter);
    });
  }

  /** `evict` / `onClose` / 告别：从这一刻起拒绝 `listen.start`。 */
  beginClose(): void {
    this.linkClosing = true;
  }

  /** `onClose`：进入吸收态，立刻以 `false` 叫醒等麦的人。 */
  absorb(): void {
    this.enterMic('closed');
    this.resolveMicWaiters(false);
  }

  /** 开麦相位的唯一写入点。非法迁移打日志并保持原状。`closed` 是吸收态。 */
  private enterMic(next: MicPhase): boolean {
    if (this.micPhase === next) {
      return true;
    }
    if (!canEnterMic(this.micPhase, next)) {
      console.error(`  开麦    拒绝 ${this.micPhase} → ${next}`);
      return false;
    }
    this.micPhase = next;
    return true;
  }

  private resolveMicWaiters(opened: boolean): void {
    const waiters = this.micWaiters;
    this.micWaiters = [];
    for (const resolve of waiters) {
      resolve(opened);
    }
  }
}