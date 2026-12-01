import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { test } from 'node:test';

import { asTurnGen, asTurnNo } from '../src/causal.ts';
import type { TurnTicket } from '../src/dialog-fsm.ts';
import { TurnRouter } from '../src/session/turn-router.ts';
import { DshError } from '../src/session/types.ts';

type CancelMark = 'none' | 'requested';
type ForegroundState =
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
  | { readonly kind: 'detached'; readonly ticket: TurnTicket | null; readonly cancel: CancelMark };

type LeaseState =
  | { readonly kind: 'none' }
  | { readonly kind: 'unbound'; readonly userText: string; readonly text: string }
  | { readonly kind: 'bound'; readonly turn: number; readonly userText: string; readonly text: string };

type TailState =
  | { readonly kind: 'none' }
  | { readonly kind: 'awaiting_old_turn_start' }
  | { readonly kind: 'awaiting_old_idle'; readonly turn: number | null };

type WindowState =
  | { readonly kind: 'closed' }
  | { readonly kind: 'open'; readonly turn: number; readonly generation: number | null };

interface TurnRouterState {
  readonly foreground: ForegroundState;
  readonly lease: LeaseState;
  readonly tail: TailState;
  readonly window: WindowState;
  readonly currentTurn: number | null;
}

type TurnEvent =
  | { readonly type: 'begin_ask' }
  | { readonly type: 'prepare_prompt'; readonly spontaneousActive: boolean }
  | { readonly type: 'arm'; readonly ticket: TurnTicket | null }
  | { readonly type: 'awaiting_idle' }
  | { readonly type: 'take_cancel' }
  | { readonly type: 'finish' }
  | { readonly type: 'detach'; readonly userText: string; readonly text: string }
  | { readonly type: 'cancel' }
  | { readonly type: 'turn_start'; readonly turn: number | null; readonly generation: number | null }
  | { readonly type: 'turn_end'; readonly turn: number | null }
  | { readonly type: 'status_idle' }
  | { readonly type: 'assistant_text'; readonly text: string; readonly turn: number | null }
  | { readonly type: 'clear' };

type TurnOutput =
  | { readonly type: 'finished'; readonly detached: boolean }
  | { readonly type: 'cancel_taken'; readonly cancelled: boolean }
  | { readonly type: 'lease_settled'; readonly lease: { readonly userText: string; readonly text: string }; readonly newerForeground: boolean }
  | { readonly type: 'idle'; readonly swallowed: boolean }
  | { readonly type: 'assistant_routed'; readonly to: 'lease' | 'foreground' | 'dropped' };

interface TurnTransition {
  readonly state: TurnRouterState;
  readonly accepted: boolean;
  readonly output?: TurnOutput;
}

interface LegacyTurnView {
  readonly turnPhase: string;
  readonly detachedLease: { readonly turnNo: number | null; readonly userText: string; readonly text: string } | null;
  readonly tailSwallow: {
    readonly phase: 'awaiting_old_turn_start' | 'awaiting_old_idle';
    readonly turnNo: number | null;
  } | null;
}

interface TurnStateApi {
  initialTurnState(): TurnRouterState;
  transition(state: TurnRouterState, event: TurnEvent): TurnTransition;
  phaseOf(state: TurnRouterState): string;
  foregroundAccepts(state: TurnRouterState, turn: number | null): boolean;
  legacyTurnView(state: TurnRouterState): LegacyTurnView;
}

const turnStateModulePath = '../src/session/turn-state.ts';
const turnStateModuleUrl = new URL(turnStateModulePath, import.meta.url).href;
const turnStateModuleFilePath = decodeURIComponent(new URL(turnStateModulePath, import.meta.url).pathname)
  .replace(/^\//u, '');
let importedTurnState: unknown;

try {
  importedTurnState = await import(turnStateModulePath);
} catch (error: unknown) {
  const details = errorDetails(error);
  const missingTarget = details?.code === 'ERR_MODULE_NOT_FOUND'
    && (details.url === turnStateModuleUrl
      || (typeof details.message === 'string'
        && details.message.startsWith(`Cannot find module '${turnStateModuleFilePath}'`)));
  if (missingTarget) {
    importedTurnState = undefined;
  } else {
    throw error;
  }
}

const importedRecord = isRecord(importedTurnState) ? importedTurnState : undefined;

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null;
}

function errorDetails(error: unknown): { readonly code?: unknown; readonly message?: unknown; readonly url?: unknown } | undefined {
  if (!isRecord(error)) return undefined;
  return error;
}

function apiFor(...exports: readonly string[]): TurnStateApi {
  for (const name of exports) {
    assert.equal(typeof importedRecord?.[name], 'function', `src/session/turn-state.ts must export ${name}()`);
  }
  return importedRecord as unknown as TurnStateApi;
}

function state(patch: Partial<TurnRouterState> = {}): TurnRouterState {
  return {
    foreground: { kind: 'none' },
    lease: { kind: 'none' },
    tail: { kind: 'none' },
    window: { kind: 'closed' },
    currentTurn: null,
    ...patch,
  };
}

function acceptedState(api: TurnStateApi, before: TurnRouterState, event: TurnEvent): TurnRouterState {
  const result = api.transition(before, event);
  assert.equal(result.accepted, true, `${event.type} should be accepted`);
  return result.state;
}

function ticket(no: number, gen = 1): TurnTicket {
  return { no: asTurnNo(no), gen: asTurnGen(gen) };
}

function deepFreeze<T>(value: T): T {
  if (typeof value !== 'object' || value === null || Object.isFrozen(value)) return value;
  Object.freeze(value);
  for (const child of Object.values(value as Record<string, unknown>)) deepFreeze(child);
  return value;
}

function assertRouterViewMatches(api: TurnStateApi, router: TurnRouter, current: TurnRouterState): void {
  const view = router.view();
  assert.deepEqual({
    turnPhase: view.turnPhase,
    detachedLease: view.detachedLease,
    tailSwallow: view.tailSwallow,
  }, api.legacyTurnView(current));
}

test('S21.4 every listed turn event accepts its transition and returns the complete state and output', () => {
  const api = apiFor('initialTurnState', 'transition');
  const t = ticket(3, 2);
  const cases: readonly {
    readonly name: string;
    readonly before: TurnRouterState;
    readonly event: TurnEvent;
    readonly expected: TurnTransition;
  }[] = [
    {
      name: 'begin_ask closes the current arrival window',
      before: state({ window: { kind: 'open', turn: 4, generation: 2 }, currentTurn: 4 }),
      event: { type: 'begin_ask' },
      expected: {
        state: state({ currentTurn: 4 }),
        accepted: true,
      },
    },
    {
      name: 'prepare_prompt arms the old idle tail for the current turn',
      before: state({ currentTurn: 4 }),
      event: { type: 'prepare_prompt', spontaneousActive: true },
      expected: {
        state: state({ tail: { kind: 'awaiting_old_idle', turn: 4 }, currentTurn: 4 }),
        accepted: true,
      },
    },
    {
      name: 'prepare_prompt waits for the old turn start when currentTurn is null',
      before: state(),
      event: { type: 'prepare_prompt', spontaneousActive: true },
      expected: {
        state: state({ tail: { kind: 'awaiting_old_turn_start' } }),
        accepted: true,
      },
    },
    {
      name: 'prepare_prompt clears a stale tail when no spontaneous turn is active',
      before: state({ tail: { kind: 'awaiting_old_idle', turn: 3 }, currentTurn: 4 }),
      event: { type: 'prepare_prompt', spontaneousActive: false },
      expected: { state: state({ currentTurn: 4 }), accepted: true },
    },
    {
      name: 'arm creates a prompting foreground',
      before: state(),
      event: { type: 'arm', ticket: t },
      expected: {
        state: state({
          foreground: { kind: 'armed', phase: 'prompting_rpc', turn: null, ticket: t, cancel: 'none' },
        }),
        accepted: true,
      },
    },
    {
      name: 'awaiting_idle advances an armed prompting foreground',
      before: state({
        foreground: { kind: 'armed', phase: 'prompting_rpc', turn: 4, ticket: t, cancel: 'none' },
        currentTurn: 4,
      }),
      event: { type: 'awaiting_idle' },
      expected: {
        state: state({
          foreground: { kind: 'armed', phase: 'awaiting_idle', turn: 4, ticket: t, cancel: 'none' },
          currentTurn: 4,
        }),
        accepted: true,
      },
    },
    {
      name: 'awaiting_idle accepts an ended foreground without changing it',
      before: state({ foreground: { kind: 'ended', turn: 8, ticket: t, cancel: 'requested' } }),
      event: { type: 'awaiting_idle' },
      expected: {
        state: state({ foreground: { kind: 'ended', turn: 8, ticket: t, cancel: 'requested' } }),
        accepted: true,
      },
    },
    {
      name: 'take_cancel clears a requested detached cancel mark',
      before: state({ foreground: { kind: 'detached', ticket: t, cancel: 'requested' } }),
      event: { type: 'take_cancel' },
      expected: {
        state: state({ foreground: { kind: 'detached', ticket: t, cancel: 'none' } }),
        accepted: true,
        output: { type: 'cancel_taken', cancelled: true },
      },
    },
    {
      name: 'finish clears a detached foreground and reports its origin',
      before: state({
        foreground: { kind: 'detached', ticket: t, cancel: 'none' },
        lease: { kind: 'bound', turn: 4, userText: 'question', text: 'answer' },
      }),
      event: { type: 'finish' },
      expected: {
        state: state({ lease: { kind: 'bound', turn: 4, userText: 'question', text: 'answer' } }),
        accepted: true,
        output: { type: 'finished', detached: true },
      },
    },
    {
      name: 'detach binds the lease to currentTurn when foreground has no turn yet',
      before: state({
        foreground: { kind: 'armed', phase: 'prompting_rpc', turn: null, ticket: t, cancel: 'none' },
        currentTurn: 7,
      }),
      event: { type: 'detach', userText: 'question', text: 'answer' },
      expected: {
        state: state({
          foreground: { kind: 'detached', ticket: t, cancel: 'none' },
          lease: { kind: 'bound', turn: 7, userText: 'question', text: 'answer' },
          currentTurn: 7,
        }),
        accepted: true,
      },
    },
    {
      name: 'cancel requests foreground cancellation and clears the lease',
      before: state({
        foreground: { kind: 'armed', phase: 'awaiting_idle', turn: 7, ticket: t, cancel: 'none' },
        lease: { kind: 'unbound', userText: 'old question', text: 'old answer' },
        currentTurn: 7,
      }),
      event: { type: 'cancel' },
      expected: {
        state: state({
          foreground: { kind: 'armed', phase: 'awaiting_idle', turn: 7, ticket: t, cancel: 'requested' },
          currentTurn: 7,
        }),
        accepted: true,
      },
    },
    {
      name: 'turn_start binds an unbound lease and opens the matching window',
      before: state({
        foreground: { kind: 'armed', phase: 'prompting_rpc', turn: null, ticket: t, cancel: 'none' },
        lease: { kind: 'unbound', userText: 'question', text: '' },
      }),
      event: { type: 'turn_start', turn: 8, generation: 5 },
      expected: {
        state: state({
          foreground: { kind: 'armed', phase: 'prompting_rpc', turn: null, ticket: t, cancel: 'none' },
          lease: { kind: 'bound', turn: 8, userText: 'question', text: '' },
          window: { kind: 'open', turn: 8, generation: 5 },
          currentTurn: 8,
        }),
        accepted: true,
      },
    },
    {
      name: 'turn_end ends the matching armed foreground and closes its window',
      before: state({
        foreground: { kind: 'armed', phase: 'awaiting_idle', turn: 8, ticket: t, cancel: 'none' },
        window: { kind: 'open', turn: 8, generation: 5 },
        currentTurn: 8,
      }),
      event: { type: 'turn_end', turn: 8 },
      expected: {
        state: state({
          foreground: { kind: 'ended', turn: 8, ticket: t, cancel: 'none' },
          currentTurn: null,
        }),
        accepted: true,
      },
    },
    {
      name: 'status_idle consumes an old tail once',
      before: state({ tail: { kind: 'awaiting_old_turn_start' } }),
      event: { type: 'status_idle' },
      expected: {
        state: state(),
        accepted: true,
        output: { type: 'idle', swallowed: true },
      },
    },
    {
      name: 'assistant_text routes to the foreground when no lease or tail owns it',
      before: state(),
      event: { type: 'assistant_text', text: 'answer', turn: null },
      expected: {
        state: state(),
        accepted: true,
        output: { type: 'assistant_routed', to: 'foreground' },
      },
    },
    {
      name: 'clear returns every state component to the initial state',
      before: state({
        foreground: { kind: 'ended', turn: 8, ticket: t, cancel: 'requested' },
        lease: { kind: 'bound', turn: 8, userText: 'question', text: 'answer' },
        tail: { kind: 'awaiting_old_idle', turn: 8 },
        window: { kind: 'open', turn: 8, generation: 5 },
        currentTurn: 8,
      }),
      event: { type: 'clear' },
      expected: { state: api.initialTurnState(), accepted: true },
    },
  ];

  for (const entry of cases) {
    const actual = api.transition(entry.before, entry.event);
    assert.deepEqual(actual, entry.expected, entry.name);
  }
});

test('S21.4 every invalid foreground precondition rejects without changing state identity or producing output', () => {
  const api = apiFor('transition');
  const t = ticket(5);
  const cases: readonly { readonly name: string; readonly before: TurnRouterState; readonly event: TurnEvent }[] = [
    { name: 'arm while armed', before: state({ foreground: { kind: 'armed', phase: 'prompting_rpc', turn: null, ticket: t, cancel: 'none' } }), event: { type: 'arm', ticket: null } },
    { name: 'arm while ended', before: state({ foreground: { kind: 'ended', turn: 5, ticket: t, cancel: 'none' } }), event: { type: 'arm', ticket: null } },
    { name: 'arm while detached', before: state({ foreground: { kind: 'detached', ticket: t, cancel: 'none' } }), event: { type: 'arm', ticket: null } },
    { name: 'awaiting_idle while none', before: state(), event: { type: 'awaiting_idle' } },
    { name: 'awaiting_idle while detached', before: state({ foreground: { kind: 'detached', ticket: t, cancel: 'none' } }), event: { type: 'awaiting_idle' } },
    { name: 'awaiting_idle while already awaiting_idle', before: state({ foreground: { kind: 'armed', phase: 'awaiting_idle', turn: 5, ticket: t, cancel: 'none' } }), event: { type: 'awaiting_idle' } },
    { name: 'take_cancel while none', before: state(), event: { type: 'take_cancel' } },
    { name: 'finish while none', before: state(), event: { type: 'finish' } },
    { name: 'detach while none', before: state(), event: { type: 'detach', userText: 'q', text: 'a' } },
    { name: 'detach while ended', before: state({ foreground: { kind: 'ended', turn: 5, ticket: t, cancel: 'none' } }), event: { type: 'detach', userText: 'q', text: 'a' } },
    { name: 'detach while detached', before: state({ foreground: { kind: 'detached', ticket: t, cancel: 'none' } }), event: { type: 'detach', userText: 'q', text: 'a' } },
    { name: 'cancel while foreground and lease are both none', before: state(), event: { type: 'cancel' } },
  ];

  for (const entry of cases) {
    const actual = api.transition(entry.before, entry.event);
    assert.equal(actual.accepted, false, entry.name);
    assert.strictEqual(actual.state, entry.before, `${entry.name} must preserve the exact input reference`);
    assert.equal('output' in actual, false, `${entry.name} must not return output`);
  }
});

test('S21.4 R3-H4 ended foreground keeps its bound turn and rejects old and new foreground attribution', () => {
  const api = apiFor('initialTurnState', 'transition', 'foregroundAccepts');
  const t = ticket(11);
  let current = api.initialTurnState();
  current = acceptedState(api, current, { type: 'arm', ticket: t });
  current = acceptedState(api, current, { type: 'turn_start', turn: 31, generation: 2 });
  current = acceptedState(api, current, { type: 'turn_end', turn: 31 });
  assert.deepEqual(current.foreground, { kind: 'ended', turn: 31, ticket: t, cancel: 'none' });

  current = acceptedState(api, current, { type: 'turn_start', turn: 32, generation: 2 });
  assert.deepEqual(current, state({
    foreground: { kind: 'ended', turn: 31, ticket: t, cancel: 'none' },
    window: { kind: 'open', turn: 32, generation: 2 },
    currentTurn: 32,
  }));
  assert.equal(api.foregroundAccepts(current, 31), false);
  assert.equal(api.foregroundAccepts(current, 32), false);
});

test('S21.4 turn_start moves awaiting_old_turn_start to the new turn idle tail without touching the foreground or lease', () => {
  const api = apiFor('initialTurnState', 'transition');
  const t = ticket(12);
  let current = state({
    foreground: { kind: 'armed', phase: 'prompting_rpc', turn: null, ticket: t, cancel: 'none' },
    lease: { kind: 'unbound', userText: 'old question', text: 'old answer' },
  });
  current = acceptedState(api, current, { type: 'prepare_prompt', spontaneousActive: true });
  assert.deepEqual(current.tail, { kind: 'awaiting_old_turn_start' });

  current = acceptedState(api, current, { type: 'turn_start', turn: 18, generation: 7 });
  assert.deepEqual(current, state({
    foreground: { kind: 'armed', phase: 'prompting_rpc', turn: null, ticket: t, cancel: 'none' },
    lease: { kind: 'unbound', userText: 'old question', text: 'old answer' },
    tail: { kind: 'awaiting_old_idle', turn: 18 },
    window: { kind: 'open', turn: 18, generation: 7 },
    currentTurn: 18,
  }));
});

test('S21.4 turn_end settles an old lease with the specified newer and non-newer tail results', () => {
  const api = apiFor('initialTurnState', 'transition');
  const oldTicket = ticket(20);
  const newTicket = ticket(21);

  let newer = api.initialTurnState();
  newer = acceptedState(api, newer, { type: 'arm', ticket: oldTicket });
  newer = acceptedState(api, newer, { type: 'turn_start', turn: 40, generation: 1 });
  newer = acceptedState(api, newer, { type: 'detach', userText: 'old question', text: 'old result' });
  newer = acceptedState(api, newer, { type: 'finish' });
  newer = acceptedState(api, newer, { type: 'arm', ticket: newTicket });
  newer = acceptedState(api, newer, { type: 'turn_start', turn: 41, generation: 1 });
  const newerResult = api.transition(newer, { type: 'turn_end', turn: 40 });
  assert.deepEqual(newerResult, {
    state: state({
      foreground: { kind: 'armed', phase: 'prompting_rpc', turn: 41, ticket: newTicket, cancel: 'none' },
      window: { kind: 'open', turn: 41, generation: 1 },
      currentTurn: 41,
    }),
    accepted: true,
    output: {
      type: 'lease_settled',
      lease: { userText: 'old question', text: 'old result' },
      newerForeground: true,
    },
  });

  let sameTurn = api.initialTurnState();
  sameTurn = acceptedState(api, sameTurn, { type: 'arm', ticket: oldTicket });
  sameTurn = acceptedState(api, sameTurn, { type: 'turn_start', turn: 50, generation: 3 });
  sameTurn = acceptedState(api, sameTurn, { type: 'detach', userText: 'question', text: 'answer' });
  sameTurn = acceptedState(api, sameTurn, { type: 'finish' });
  const settled = api.transition(sameTurn, { type: 'turn_end', turn: 50 });
  assert.deepEqual(settled, {
    state: state({
      tail: { kind: 'awaiting_old_idle', turn: 50 },
    }),
    accepted: true,
    output: {
      type: 'lease_settled',
      lease: { userText: 'question', text: 'answer' },
      newerForeground: false,
    },
  });
});

test('S21.4 status_idle reports swallowed true for the owned tail and false after a newer foreground supersedes it', () => {
  const api = apiFor('initialTurnState', 'transition');
  const t = ticket(30);
  const ownedTail = state({
    foreground: { kind: 'ended', turn: 5, ticket: t, cancel: 'none' },
    tail: { kind: 'awaiting_old_idle', turn: 5 },
  });
  assert.deepEqual(api.transition(ownedTail, { type: 'status_idle' }), {
    state: state({ foreground: ownedTail.foreground }),
    accepted: true,
    output: { type: 'idle', swallowed: true },
  });

  const supersededTail = state({
    foreground: { kind: 'ended', turn: 6, ticket: t, cancel: 'none' },
    tail: { kind: 'awaiting_old_idle', turn: 5 },
  });
  assert.deepEqual(api.transition(supersededTail, { type: 'status_idle' }), {
    state: state({ foreground: supersededTail.foreground }),
    accepted: true,
    output: { type: 'idle', swallowed: false },
  });
});

test('S21.4 assistant_text routes to lease, foreground, or dropped according to turn ownership', () => {
  const api = apiFor('transition');
  const t = ticket(31);
  const leaseInput = state({
    foreground: { kind: 'detached', ticket: t, cancel: 'none' },
    lease: { kind: 'bound', turn: 12, userText: 'question', text: 'old' },
    currentTurn: 12,
  });
  assert.deepEqual(api.transition(leaseInput, { type: 'assistant_text', text: 'lease answer', turn: 12 }), {
    state: state({
      foreground: leaseInput.foreground,
      lease: { kind: 'bound', turn: 12, userText: 'question', text: 'lease answer' },
      currentTurn: 12,
    }),
    accepted: true,
    output: { type: 'assistant_routed', to: 'lease' },
  });

  const foregroundInput = state({
    foreground: { kind: 'armed', phase: 'awaiting_idle', turn: 13, ticket: t, cancel: 'none' },
    currentTurn: 13,
  });
  assert.deepEqual(api.transition(foregroundInput, { type: 'assistant_text', text: 'current answer', turn: 13 }), {
    state: foregroundInput,
    accepted: true,
    output: { type: 'assistant_routed', to: 'foreground' },
  });

  const droppedInput = state({ tail: { kind: 'awaiting_old_idle', turn: 12 } });
  assert.deepEqual(api.transition(droppedInput, { type: 'assistant_text', text: 'late answer', turn: 12 }), {
    state: droppedInput,
    accepted: true,
    output: { type: 'assistant_routed', to: 'dropped' },
  });
});

test('S21.4 transition is pure for a deeply frozen state and repeats deterministically', () => {
  const api = apiFor('transition');
  const input = deepFreeze(state({
    foreground: { kind: 'armed', phase: 'prompting_rpc', turn: 9, ticket: ticket(40), cancel: 'none' },
    currentTurn: 9,
  }));
  const event = deepFreeze({ type: 'detach', userText: 'question', text: 'answer' } as const satisfies TurnEvent);
  const before = structuredClone(input);

  const first = api.transition(input, event);
  const second = api.transition(input, event);
  assert.deepEqual(first, second);
  assert.deepEqual(input, before);
  assert.notStrictEqual(first.state, input);
});

test('S21.5 phaseOf derives the four public phases and foregroundAccepts only accepts an armed matching turn', () => {
  const api = apiFor('phaseOf', 'foregroundAccepts');
  const t = ticket(41);
  const idle = state();
  const prompting = state({ foreground: { kind: 'armed', phase: 'prompting_rpc', turn: null, ticket: t, cancel: 'none' } });
  const awaitingIdle = state({ foreground: { kind: 'armed', phase: 'awaiting_idle', turn: 2, ticket: t, cancel: 'none' } });
  const ended = state({ foreground: { kind: 'ended', turn: 2, ticket: t, cancel: 'none' } });
  const detached = state({ foreground: { kind: 'detached', ticket: t, cancel: 'none' }, lease: { kind: 'bound', turn: 2, userText: 'q', text: 'a' } });

  assert.equal(api.phaseOf(idle), 'idle');
  assert.equal(api.phaseOf(prompting), 'prompting_rpc');
  assert.equal(api.phaseOf(awaitingIdle), 'awaiting_idle');
  assert.equal(api.phaseOf(ended), 'awaiting_idle');
  assert.equal(api.phaseOf(detached), 'detached_running');
  assert.equal(api.foregroundAccepts(prompting, null), false);
  assert.equal(api.foregroundAccepts(prompting, 2), false);
  assert.equal(api.foregroundAccepts(awaitingIdle, 2), true);
  assert.equal(api.foregroundAccepts(awaitingIdle, 3), false);
  assert.equal(api.foregroundAccepts(ended, 2), false);
  assert.equal(api.foregroundAccepts(detached, 2), false);
  assert.equal(api.foregroundAccepts(idle, 2), false);
});

test('S21.6 legacyTurnView maps each lease and tail variant to the compatibility shape', () => {
  const api = apiFor('legacyTurnView');
  const t = ticket(42);
  assert.deepEqual(api.legacyTurnView(state()), {
    turnPhase: 'idle',
    detachedLease: null,
    tailSwallow: null,
  });
  assert.deepEqual(api.legacyTurnView(state({
    foreground: { kind: 'detached', ticket: t, cancel: 'none' },
    lease: { kind: 'unbound', userText: 'question', text: 'answer' },
  })), {
    turnPhase: 'detached_running',
    detachedLease: { turnNo: null, userText: 'question', text: 'answer' },
    tailSwallow: null,
  });
  assert.deepEqual(api.legacyTurnView(state({
    lease: { kind: 'bound', turn: 14, userText: 'question', text: 'answer' },
    tail: { kind: 'awaiting_old_turn_start' },
  })), {
    turnPhase: 'detached_running',
    detachedLease: { turnNo: 14, userText: 'question', text: 'answer' },
    tailSwallow: { phase: 'awaiting_old_turn_start', turnNo: null },
  });
  assert.deepEqual(api.legacyTurnView(state({ tail: { kind: 'awaiting_old_idle', turn: 14 } })), {
    turnPhase: 'idle',
    detachedLease: null,
    tailSwallow: { phase: 'awaiting_old_idle', turnNo: 14 },
  });
});

test('S21.7 S26.3 TurnRouter stores turn state in the reducer and removes the eleven legacy state fields', () => {
  const source = readFileSync(new URL('../src/session/turn-router.ts', import.meta.url), 'utf8');
  const removedFields = [
    'turnPhase',
    'cancelRequested',
    'foregroundActive',
    'foregroundTurn',
    'foregroundDetached',
    'detachedLease',
    'currentTurn',
    'tailSwallow',
    'turnWindowTurn',
    'turnWindowGeneration',
    'activeTicket',
  ] as const;

  for (const field of removedFields) {
    assert.equal(source.includes(`this.${field}`), false, `TurnRouter must not keep this.${field}`);
  }
  assert.match(source, /from\s+['"]\.\/turn-state\.ts['"]/u);
  assert.match(source, /\btransition\s*\(/u);
});

test('S21.6 TurnRouter public methods project the same transition sequence through legacyTurnView', () => {
  const api = apiFor('initialTurnState', 'transition', 'legacyTurnView');
  const router = new TurnRouter();
  const currentTicket = ticket(50);
  let current = api.initialTurnState();

  void router.armForeground(currentTicket, 'question');
  current = acceptedState(api, current, { type: 'begin_ask' });
  current = acceptedState(api, current, { type: 'arm', ticket: currentTicket });
  assertRouterViewMatches(api, router, current);

  router.markAwaitingIdle();
  current = acceptedState(api, current, { type: 'awaiting_idle' });
  router.observeTurnBoundary({ type: 'turn/start', data: { turn: 60 } }, 'main', 'main', false, 3);
  current = acceptedState(api, current, { type: 'turn_start', turn: 60, generation: 3 });
  assertRouterViewMatches(api, router, current);

  assert.equal(router.acceptAssistantText({ turn: 60 }, 'answer'), true);
  current = acceptedState(api, current, { type: 'assistant_text', text: 'answer', turn: 60 });
  router.detachTurn(undefined, true);
  current = acceptedState(api, current, { type: 'detach', userText: 'question', text: 'answer' });
  assertRouterViewMatches(api, router, current);

  assert.equal(router.finishForeground(), true);
  current = acceptedState(api, current, { type: 'finish' });
  assertRouterViewMatches(api, router, current);

  router.observeTurnBoundary({ type: 'turn/end', data: { turn: 60 } }, 'main', 'main', false, 3);
  current = acceptedState(api, current, { type: 'turn_end', turn: 60 });
  assertRouterViewMatches(api, router, current);
  router.consumeStatus('idle', 'main', 'main');
  current = acceptedState(api, current, { type: 'status_idle' });
  assertRouterViewMatches(api, router, current);
});

test('S21.8 armForeground throws when another foreground is still active', async () => {
  apiFor('initialTurnState');
  const router = new TurnRouter();
  void router.armForeground(ticket(70), 'first');
  let thrown: unknown;
  let returned: Promise<void> | undefined;
  try {
    returned = router.armForeground(ticket(71), 'second');
  } catch (error: unknown) {
    thrown = error;
  }
  if (returned !== undefined) {
    await Promise.allSettled([returned]);
  }
  assert.ok(thrown instanceof DshError, 'a rejected arm must synchronously throw DshError');
});

/* Coverage matrix
 * S21.4 migration rows and invalid preconditions -> the first two tests
 * S21.4 R3-H4 ended-turn binding, awaiting_old_turn_start, turn_end tail outcomes,
 *   status_idle, assistant_text, and transition purity -> the next six tests
 * S21.5 phaseOf and foregroundAccepts -> the phase derivation test
 * S21.6 lease/tail mapping and TurnRouter public compatibility -> the next two tests
 * S21.7 / S26.3 source structure -> the structure test
 * S21.8 duplicate arm rejection -> the final test
 */
