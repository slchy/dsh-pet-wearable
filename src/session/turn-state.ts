/**
 * 轮次状态机：判别联合 + 纯迁移函数（S21）。
 *
 * 这里只有数据与迁移表，没有 I/O、时钟、随机数，也没有模块级可变状态。
 * `transition(state, event)` 不改入参、同输入同输出；被拒绝的迁移返回**同一个
 * state 引用**与 `accepted: false`，不产生 output。
 *
 * 状态分量各管一件事：
 * - `foreground`：本轮 `session/prompt` 的归属（armed / ended / detached）；
 * - `lease`：已经放手、等 `turn/end` 回注的委派轮；
 * - `tail`：被顶掉的旧自发轮，它迟到的 `turn/start` / `idle` 要吞掉；
 * - `window`：不带 `turn` 的宿主事实/播报来源的到达窗口；
 * - `currentTurn`：最近一次 `turn/start` 记下的轮号。
 *
 * `ended` 是 R3-H4 的关键：前台轮收到自己的 `turn/end` 后不再接收任何 tool 回执
 * 或宿主事实，但票据要留到 `askSdk` 的 `finally` 才清。
 */
import type { TurnTicket } from '../dialog-fsm.ts';
import type { DshTurnPhase } from './types.ts';

export type CancelMark = 'none' | 'requested';

export interface LeaseData {
  readonly userText: string;
  readonly text: string;
}

export type ForegroundState =
  | { readonly kind: 'none' }
  | {
    readonly kind: 'armed';
    readonly phase: 'prompting_rpc' | 'awaiting_idle';
    readonly turn: number | null;
    readonly ticket: TurnTicket | null;
    readonly cancel: CancelMark;
  }
  | {
    readonly kind: 'ended';
    readonly turn: number;
    readonly ticket: TurnTicket | null;
    readonly cancel: CancelMark;
  }
  | {
    readonly kind: 'detached';
    readonly ticket: TurnTicket | null;
    readonly cancel: CancelMark;
  };

export type LeaseState =
  | { readonly kind: 'none' }
  | { readonly kind: 'unbound'; readonly userText: string; readonly text: string }
  | {
    readonly kind: 'bound';
    readonly turn: number;
    readonly userText: string;
    readonly text: string;
  };

export type TailState =
  | { readonly kind: 'none' }
  | { readonly kind: 'awaiting_old_turn_start' }
  | { readonly kind: 'awaiting_old_idle'; readonly turn: number | null };

export type WindowState =
  | { readonly kind: 'closed' }
  | { readonly kind: 'open'; readonly turn: number; readonly generation: number | null };

export interface TurnRouterState {
  readonly foreground: ForegroundState;
  readonly lease: LeaseState;
  readonly tail: TailState;
  readonly window: WindowState;
  readonly currentTurn: number | null;
}

export type TurnEvent =
  | { readonly type: 'begin_ask' }
  | { readonly type: 'prepare_prompt'; readonly spontaneousActive: boolean }
  | { readonly type: 'arm'; readonly ticket: TurnTicket | null }
  | { readonly type: 'awaiting_idle' }
  | { readonly type: 'take_cancel' }
  | { readonly type: 'finish' }
  | { readonly type: 'detach'; readonly userText: string; readonly text: string }
  | { readonly type: 'cancel' }
  | {
    readonly type: 'turn_start';
    readonly turn: number | null;
    readonly generation: number | null;
  }
  | { readonly type: 'turn_end'; readonly turn: number | null }
  | { readonly type: 'status_idle' }
  | {
    readonly type: 'assistant_text';
    readonly text: string;
    readonly turn: number | null;
  }
  | { readonly type: 'clear' };

export type TurnOutput =
  | { readonly type: 'finished'; readonly detached: boolean }
  | { readonly type: 'cancel_taken'; readonly cancelled: boolean }
  | {
    readonly type: 'lease_settled';
    readonly lease: LeaseData;
    readonly newerForeground: boolean;
  }
  | { readonly type: 'idle'; readonly swallowed: boolean }
  | { readonly type: 'assistant_routed'; readonly to: 'lease' | 'foreground' | 'dropped' };

export interface TurnTransition {
  readonly state: TurnRouterState;
  readonly accepted: boolean;
  readonly output?: TurnOutput;
}

export function initialTurnState(): TurnRouterState {
  return {
    foreground: { kind: 'none' },
    lease: { kind: 'none' },
    tail: { kind: 'none' },
    window: { kind: 'closed' },
    currentTurn: null,
  };
}

function rejected(state: TurnRouterState): TurnTransition {
  return { state, accepted: false };
}

function accepted(state: TurnRouterState, output?: TurnOutput): TurnTransition {
  return output === undefined
    ? { state, accepted: true }
    : { state, accepted: true, output };
}

/** `awaiting_old_turn_start` 还没有轮号；`awaiting_old_idle` 记着被顶掉的轮号。 */
function tailTurn(tail: TailState): number | null {
  return tail.kind === 'awaiting_old_idle' ? tail.turn : null;
}

/** 前台是否已经绑上某一轮（`ended` 的 turn 恒非空）。 */
function foregroundBoundTurn(foreground: ForegroundState): number | null {
  return foreground.kind === 'armed' || foreground.kind === 'ended' ? foreground.turn : null;
}

/** 这条吞尾如果还留着，会把即将开始的前台轮的 `idle` 吃掉。 */
function staleTail(state: TurnRouterState): boolean {
  const tail = state.tail;
  if (tail.kind === 'none') return false;
  const bound = tailTurn(tail);
  if (bound === null) return true;
  if (state.currentTurn !== null && state.currentTurn !== bound) return true;
  if (state.lease.kind === 'bound' && state.lease.turn !== bound) return true;
  return false;
}

export function transition(state: TurnRouterState, event: TurnEvent): TurnTransition {
  switch (event.type) {
    case 'begin_ask':
      return accepted({ ...state, window: { kind: 'closed' } });

    case 'prepare_prompt': {
      if (event.spontaneousActive) {
        const tail: TailState = state.currentTurn === null
          ? { kind: 'awaiting_old_turn_start' }
          : { kind: 'awaiting_old_idle', turn: state.currentTurn };
        return accepted({ ...state, tail });
      }
      if (staleTail(state)) return accepted({ ...state, tail: { kind: 'none' } });
      return accepted(state);
    }

    case 'arm': {
      if (state.foreground.kind !== 'none') return rejected(state);
      return accepted({
        ...state,
        foreground: {
          kind: 'armed',
          phase: 'prompting_rpc',
          turn: null,
          ticket: event.ticket,
          cancel: 'none',
        },
      });
    }

    case 'awaiting_idle': {
      const foreground = state.foreground;
      if (foreground.kind === 'ended') return accepted(state);
      if (foreground.kind !== 'armed' || foreground.phase !== 'prompting_rpc') {
        return rejected(state);
      }
      return accepted({
        ...state,
        foreground: { ...foreground, phase: 'awaiting_idle' },
      });
    }

    case 'take_cancel': {
      const foreground = state.foreground;
      if (foreground.kind === 'none') return rejected(state);
      const cancelled = foreground.cancel === 'requested';
      return accepted(
        { ...state, foreground: { ...foreground, cancel: 'none' } },
        { type: 'cancel_taken', cancelled },
      );
    }

    case 'finish': {
      const foreground = state.foreground;
      if (foreground.kind === 'none') return rejected(state);
      return accepted(
        { ...state, foreground: { kind: 'none' } },
        { type: 'finished', detached: foreground.kind === 'detached' },
      );
    }

    case 'detach': {
      const foreground = state.foreground;
      if (foreground.kind !== 'armed') return rejected(state);
      // R4-6：Q2 还没拿到自己的 turn/start，而 currentTurn 与 bound 租约都属于 Q1 ——
      // 此时把 currentTurn 绑给 Q2 就是盗用，改为先建未绑定租约并把 Q1 标为旧尾。
      // 多次 detach 时租约已是 unbound，归属已收进旧尾屏障（awaiting_old_idle）。
      const currentOwnedByOldTurn = foreground.turn === null
        && state.currentTurn !== null
        && (
          (state.lease.kind === 'bound' && state.lease.turn === state.currentTurn)
          || (state.tail.kind === 'awaiting_old_idle' && state.tail.turn === state.currentTurn)
        );
      const turn = currentOwnedByOldTurn ? null : (foreground.turn ?? state.currentTurn);
      const lease: LeaseState = turn === null
        ? { kind: 'unbound', userText: event.userText, text: event.text }
        : { kind: 'bound', turn, userText: event.userText, text: event.text };
      const tail: TailState = currentOwnedByOldTurn
        ? { kind: 'awaiting_old_idle', turn: state.currentTurn }
        : state.tail;
      return accepted({
        ...state,
        foreground: {
          kind: 'detached',
          ticket: foreground.ticket,
          cancel: foreground.cancel,
        },
        lease,
        tail,
      });
    }

    case 'cancel': {
      const foreground = state.foreground;
      if (foreground.kind === 'none' && state.lease.kind === 'none') return rejected(state);
      return accepted({
        ...state,
        foreground: foreground.kind === 'none'
          ? foreground
          : { ...foreground, cancel: 'requested' },
        lease: { kind: 'none' },
      });
    }

    case 'turn_start': {
      const turn = event.turn;
      const window: WindowState = turn === null
        ? { kind: 'closed' }
        : { kind: 'open', turn, generation: event.generation };

      // ② 旧自发轮自己的 turn/start：只推进吞尾，前台与租约都不动。
      if (state.tail.kind === 'awaiting_old_turn_start') {
        return accepted({
          foreground: state.foreground,
          lease: state.lease,
          tail: { kind: 'awaiting_old_idle', turn },
          window,
          currentTurn: turn,
        });
      }

      // ③ 未绑轮号的放手租约在“前台未绑轮”时认这一轮。
      let lease = state.lease;
      if (
        lease.kind === 'unbound'
        && turn !== null
        && foregroundBoundTurn(state.foreground) === null
      ) {
        lease = { kind: 'bound', turn, userText: lease.userText, text: lease.text };
      }

      // ④ 这是租约自己的 start 时不能改绑前台；`ended` 永不改绑。
      let foreground = state.foreground;
      if (
        foreground.kind === 'armed'
        && !(lease.kind === 'bound' && lease.turn === turn)
      ) {
        foreground = { ...foreground, turn };
      }

      const tail: TailState = state.tail.kind === 'awaiting_old_idle'
        ? { kind: 'none' }
        : state.tail;

      return accepted({ foreground, lease, tail, window, currentTurn: turn });
    }

    case 'turn_end': {
      const turn = event.turn;
      const window: WindowState = state.window.kind === 'open'
        && (turn === null || turn === state.window.turn)
        ? { kind: 'closed' }
        : state.window;

      const foregroundBefore = state.foreground;
      const boundTurn = foregroundBoundTurn(foregroundBefore);
      const newer = boundTurn !== null && turn !== null && boundTurn !== turn;

      // ③ 自己那一轮结束时前台进入 ended：之后到达的回执/事实不再属于它。
      const foreground: ForegroundState = foregroundBefore.kind === 'armed'
        && turn !== null
        && foregroundBefore.turn === turn
        ? {
          kind: 'ended',
          turn,
          ticket: foregroundBefore.ticket,
          cancel: foregroundBefore.cancel,
        }
        : foregroundBefore;

      // ④ 新前台轮已经开始时不把 currentTurn 清掉（那是新轮自己的号）。
      let currentTurn = state.currentTurn;
      if (!newer && (turn === null || currentTurn === null || currentTurn === turn)) {
        currentTurn = null;
      }

      // ⑤ 只有自己的 turn/end 才结算租约；newer 时不武装会吞掉新轮 idle 的尾巴。
      // 旧尾 Q1 的 turn/end 不属于尚未绑定的 Q2 租约，不能借它结算。
      const isOldTailTurn = state.tail.kind === 'awaiting_old_idle'
        && turn !== null
        && state.tail.turn === turn;
      let lease = state.lease;
      let tail = state.tail;
      let output: TurnOutput | undefined;
      if (
        lease.kind !== 'none'
        && (
          (lease.kind === 'unbound' && !isOldTailTurn)
          || (lease.kind === 'bound' && lease.turn === turn)
        )
      ) {
        const settled: LeaseData = { userText: lease.userText, text: lease.text };
        lease = { kind: 'none' };
        if (newer) {
          const foregroundTurn = foregroundBoundTurn(foreground);
          if (tail.kind !== 'none' && tailTurn(tail) !== foregroundTurn) {
            tail = { kind: 'none' };
          }
        } else {
          tail = { kind: 'awaiting_old_idle', turn };
        }
        output = { type: 'lease_settled', lease: settled, newerForeground: newer };
      }

      return accepted({ foreground, lease, tail, window, currentTurn }, output);
    }

    case 'status_idle': {
      if (state.tail.kind === 'none') {
        return accepted(state, { type: 'idle', swallowed: false });
      }
      const foregroundTurn = foregroundBoundTurn(state.foreground);
      const superseded = foregroundTurn !== null && tailTurn(state.tail) !== foregroundTurn;
      return accepted(
        { ...state, tail: { kind: 'none' } },
        { type: 'idle', swallowed: !superseded },
      );
    }

    case 'assistant_text': {
      const turn = event.turn ?? state.currentTurn;
      const foreground = state.foreground;
      const foregroundOwns = foreground.kind === 'armed'
        && foreground.turn !== null
        && turn === foreground.turn;

      const lease = state.lease;
      const leaseOwns = lease.kind !== 'none' && !foregroundOwns && (
        lease.kind === 'bound'
          ? turn === lease.turn
          : foreground.kind !== 'armed'
            && foreground.kind !== 'ended'
            && state.tail.kind === 'none'
      );

      if (leaseOwns) {
        return accepted(
          { ...state, lease: { ...lease, text: event.text } },
          { type: 'assistant_routed', to: 'lease' },
        );
      }
      if (state.tail.kind !== 'none') {
        return accepted(state, { type: 'assistant_routed', to: 'dropped' });
      }
      return accepted(state, { type: 'assistant_routed', to: 'foreground' });
    }

    case 'clear':
      return accepted(initialTurnState());

    default: {
      const _never: never = event;
      return rejected(state);
    }
  }
}

export function phaseOf(state: TurnRouterState): DshTurnPhase {
  const foreground = state.foreground;
  if (foreground.kind === 'armed') return foreground.phase;
  if (foreground.kind === 'ended') return 'awaiting_idle';
  if (state.lease.kind !== 'none') return 'detached_running';
  return 'idle';
}

/**
 * 工具回执与带 `turn` 的宿主事实只写进真正拥有这一轮的前台。
 * `ended` / `detached` / `none` 一律 false（R3-H4）。
 */
export function foregroundAccepts(state: TurnRouterState, turn: number | null): boolean {
  const foreground = state.foreground;
  return foreground.kind === 'armed'
    && foreground.turn !== null
    && turn !== null
    && turn === foreground.turn;
}

export function legacyTurnView(state: TurnRouterState): {
  readonly turnPhase: DshTurnPhase;
  readonly detachedLease: {
    readonly turnNo: number | null;
    readonly userText: string;
    readonly text: string;
  } | null;
  readonly tailSwallow: {
    readonly phase: 'awaiting_old_turn_start' | 'awaiting_old_idle';
    readonly turnNo: number | null;
  } | null;
} {
  const lease = state.lease;
  const tail = state.tail;
  return {
    turnPhase: phaseOf(state),
    detachedLease: lease.kind === 'none'
      ? null
      : {
        turnNo: lease.kind === 'bound' ? lease.turn : null,
        userText: lease.userText,
        text: lease.text,
      },
    tailSwallow: tail.kind === 'none'
      ? null
      : { phase: tail.kind, turnNo: tailTurn(tail) },
  };
}