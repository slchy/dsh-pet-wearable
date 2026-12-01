/**
 * 后台总线的任务相位（S23）。
 *
 * 这是纯模块：没有 I/O、没有时钟、没有随机，也没有模块级可变状态。
 * `BackgroundTaskState` 只是对外的生命周期视图，这里用 `import type` 引入，
 * 不会和 `background-task-bus.ts` 形成运行时环。
 */
import type { BackgroundTaskState } from './background-task-bus.ts';

/** 已经离开排队、但仍算「这条任务还活着」的相位。 */
export type BusActivePhase =
  | { readonly kind: 'running_local' }
  | { readonly kind: 'handed_off'; readonly asyncTargetId: string | null }
  | { readonly kind: 'unknown' };

/**
 * 总线内部的唯一任务相位。
 *
 * `cancelling` 保留取消前的活动相位：确认取消前，任务仍按 running 对外；
 * 取消被拒时回到 `prior`，确认时进入 `cancelled`。
 */
export type BusTaskPhase =
  | { readonly kind: 'queued' }
  | BusActivePhase
  | { readonly kind: 'cancelling'; readonly prior: BusActivePhase }
  | { readonly kind: 'completed' }
  | { readonly kind: 'failed' }
  | { readonly kind: 'cancelled' };

export type BusTaskEvent =
  | { readonly type: 'start' }
  | { readonly type: 'handoff'; readonly asyncTargetId: string | null }
  | { readonly type: 'complete' }
  | { readonly type: 'fail' }
  | { readonly type: 'mark_unknown' }
  | { readonly type: 'cancel_queued' }
  | { readonly type: 'cancel_requested' }
  | { readonly type: 'cancel_confirmed' }
  | { readonly type: 'cancel_rejected' };

export interface BusTaskTransition {
  readonly phase: BusTaskPhase;
  readonly accepted: boolean;
}

function rejected(phase: BusTaskPhase): BusTaskTransition {
  return { phase, accepted: false };
}

function accepted(phase: BusTaskPhase): BusTaskTransition {
  return { phase, accepted: true };
}

/**
 * S23.2 的迁移表。未列出的边一律 rejected，并原样返回入参 phase 引用。
 *
 * `switch` 覆盖全部事件；`default` 用 `never` 保证以后新增事件时编译期报错。
 */
export function transitionBusTask(phase: BusTaskPhase, event: BusTaskEvent): BusTaskTransition {
  switch (event.type) {
    case 'start':
      return phase.kind === 'queued' ? accepted({ kind: 'running_local' }) : rejected(phase);
    case 'handoff':
      return phase.kind === 'running_local'
        ? accepted({ kind: 'handed_off', asyncTargetId: event.asyncTargetId })
        : rejected(phase);
    case 'complete':
      return phase.kind === 'running_local' || phase.kind === 'handed_off' || phase.kind === 'unknown'
        ? accepted({ kind: 'completed' })
        : rejected(phase);
    case 'fail':
      return phase.kind === 'running_local' || phase.kind === 'handed_off' || phase.kind === 'unknown'
        ? accepted({ kind: 'failed' })
        : rejected(phase);
    case 'mark_unknown':
      if (phase.kind === 'running_local' || phase.kind === 'handed_off') {
        return accepted({ kind: 'unknown' });
      }
      // 取消待确认期间的结果只进账本；本地收 unknown 是确认失败后的唯一出口。
      if (phase.kind === 'cancelling') return accepted({ kind: 'unknown' });
      return rejected(phase);
    case 'cancel_queued':
      return phase.kind === 'queued' ? accepted({ kind: 'cancelled' }) : rejected(phase);
    case 'cancel_requested':
      if (phase.kind === 'running_local' || phase.kind === 'handed_off' || phase.kind === 'unknown') {
        return accepted({ kind: 'cancelling', prior: phase });
      }
      return rejected(phase);
    case 'cancel_confirmed':
      return phase.kind === 'cancelling' ? accepted({ kind: 'cancelled' }) : rejected(phase);
    case 'cancel_rejected':
      return phase.kind === 'cancelling' ? accepted(phase.prior) : rejected(phase);
    default: {
      const neverEvent: never = event;
      return neverEvent;
    }
  }
}

/** 对外生命周期状态；`cancelling` 仍算 running。 */
export function lifecycleStateOf(phase: BusTaskPhase): BackgroundTaskState {
  switch (phase.kind) {
    case 'queued': return 'queued';
    case 'running_local':
    case 'handed_off':
    case 'cancelling': return 'running';
    case 'unknown': return 'unknown';
    case 'completed': return 'completed';
    case 'failed': return 'failed';
    case 'cancelled': return 'cancelled';
    default: {
      const neverPhase: never = phase;
      return neverPhase;
    }
  }
}

/** 终态相位；进入后不再接受任何事件。 */
export function isTerminalBusPhase(phase: BusTaskPhase): boolean {
  return phase.kind === 'completed' || phase.kind === 'failed' || phase.kind === 'cancelled';
}