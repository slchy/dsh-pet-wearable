import assert from 'node:assert/strict';
import { test } from 'node:test';
import { setImmediate as nextEventLoopTurn } from 'node:timers/promises';

import {
  ANNOUNCE_QUIET_MS,
  AnnounceScheduler,
  decideAnnounceFlush,
  type AnnounceFlushDecision,
  type AnnounceItem,
  type AnnounceMic,
  type AnnounceSchedulerOptions,
} from '../src/app/announce-scheduler.ts';
import { DialogRuntime, type DialogOptions } from '../src/app/dialog.ts';
import { AppSession } from '../src/app/session.ts';
import type { DeviceCapabilities } from '../src/devices/primitives.ts';
import { FloorArbiter } from '../src/pet/brain/floor.ts';
import type { FloorOwner } from '../src/pet/brain/types.ts';
import { VirtualClock } from '../src/pet/sim/clock.ts';

type SpeakOutcome = Awaited<ReturnType<NonNullable<AnnounceSchedulerOptions['speakAnnounce']>>>;
type AnnounceSignal = readonly [pending: boolean, spoken: boolean];
type FloorChange = readonly [owner: FloorOwner | null, previous: FloorOwner | null];
type FlushInput = Parameters<typeof decideAnnounceFlush>[0];

const announceAvailability = [
  [null, true],
  ['announce', true],
  ['reflex', true],
  ['pet', false],
  ['user', false],
  ['reply', false],
] as const satisfies readonly (readonly [FloorOwner | null, boolean])[];

const caps: DeviceCapabilities = {
  audioIn: 'pcm16',
  capture: {},
  presence: false,
  power: false,
  summon: false,
  listenStart: false,
  played: false,
  ignorePhrases: [],
};

function deferred<T>(): { promise: Promise<T>; resolve: (value: T) => void } {
  let resolve!: (value: T) => void;
  const promise = new Promise<T>((done) => { resolve = done; });
  return { promise, resolve };
}

function item(speech: string): AnnounceItem {
  return { speech, taskId: speech };
}

function announceMic(awaitMicOpen: AnnounceMic['awaitMicOpen'] = async () => true): AnnounceMic {
  return {
    listenStart: true,
    micOpenTimeoutMs: 1_500,
    listenMs: 3_000,
    call: () => {},
    awaitMicOpen,
  };
}

function makeScheduler(options: Partial<Omit<AnnounceSchedulerOptions, 'clock'>> = {}) {
  const clock = new VirtualClock();
  const attempts: AnnounceItem[] = [];
  const canned: string[] = [];
  const emitted: string[] = [];
  const fallbacks: AnnounceItem[] = [];
  const dropped: AnnounceItem[] = [];
  const failed: Array<{ item: AnnounceItem; error: Error }> = [];
  const signals: AnnounceSignal[] = [];
  const scheduler = new AnnounceScheduler({
    presence: false,
    foregroundPhase: () => 'listening',
    log: () => {},
    ...options,
    clock,
    speakAnnounce: (entry) => {
      attempts.push(entry);
      return options.speakAnnounce?.(entry) ?? Promise.resolve('spoken');
    },
    speakCanned: (text, emotion) => {
      canned.push(text);
      return options.speakCanned?.(text, emotion) ?? Promise.resolve();
    },
    emitAnnounceText: (text) => { emitted.push(text); },
    onFallbackAnnounceSpoken: (entry) => { fallbacks.push(entry); },
    onAnnounceDropped: (entry) => { dropped.push(entry); },
    onAnnounceFailed: (entry, error) => { failed.push({ item: entry, error }); },
    onAnnounce: (pending, spoken) => { signals.push([pending, spoken]); },
  });
  return { scheduler, clock, attempts, canned, emitted, fallbacks, dropped, failed, signals };
}

function assertNoFallback({ canned, emitted, fallbacks }: ReturnType<typeof makeScheduler>): void {
  assert.equal(canned.length, 0, 'canned speech');
  assert.equal(emitted.length, 0, 'emitted text');
  assert.equal(fallbacks.length, 0, 'fallback notification');
}

function dialogPort<T extends object>(fields: Partial<T> & Record<string, unknown>): T {
  return fields as T;
}

function makeDialog(
  clock: VirtualClock,
  options: Pick<DialogOptions, 'isFloorAvailable' | 'speakAnnounce'> = {},
  onAnnounce?: NonNullable<DialogOptions['env']['onAnnounce']>,
): DialogRuntime {
  const unexpectedProviderCall = (): never => {
    throw new Error('Unexpected provider call during an announcement');
  };

  return new DialogRuntime({
    clock,
    caps,
    agent: dialogPort<DialogOptions['agent']>({
      name: 'test-agent',
      ask: unexpectedProviderCall,
      lastLedgerLane: () => null,
      setDelegateHook: () => {},
    }),
    tts: dialogPort<DialogOptions['tts']>({
      name: 'test-tts',
      synthesize: unexpectedProviderCall,
    }),
    downlink: dialogPort<DialogOptions['downlink']>({
      sendAudio: unexpectedProviderCall,
      sendJson: unexpectedProviderCall,
      sendText: unexpectedProviderCall,
    }),
    imageQuestion: 'What is in the image?',
    photoDir: '',
    photoTimeoutMs: 1_000,
    confirmTimeoutMs: 1_000,
    playbackTailMs: 0,
    env: {
      call: () => true,
      assemble: () => {},
      end: () => {},
      ...(onAnnounce === undefined ? {} : { onAnnounce }),
    },
    log: () => {},
    ...options,
  });
}

function makeApp(clock: VirtualClock, dialog?: DialogRuntime): AppSession {
  return new AppSession({
    clock,
    caps,
    pet: false,
    voice: { speak: async () => 'done', stop: () => {} },
    device: { call: () => {} },
    agent: { ask: async () => ({ text: '' }) },
    ...(dialog === undefined ? {} : { dialog }),
  });
}

test('FloorArbiter probes announce acquisition without changing ownership or notifying listeners', { timeout: 10_000 }, () => {
  const observed = announceAvailability.map(([owner]) => {
    const changes: FloorChange[] = [];
    const floor = new FloorArbiter((next, previous) => { changes.push([next, previous]); });
    if (owner !== null) {
      assert.equal(floor.acquire(owner), true);
    }
    const changeCount = changes.length;
    const available = floor.canAcquire('announce');
    assert.equal(floor.owner, owner);
    assert.equal(changes.length, changeCount);
    return [owner, available];
  });

  assert.deepEqual(observed, announceAvailability);
});

test('FloorArbiter reports each actual ownership change in next and previous order', { timeout: 10_000 }, () => {
  const changes: FloorChange[] = [];
  const floor = new FloorArbiter((next, previous) => { changes.push([next, previous]); });

  floor.clear();
  assert.equal(floor.acquire('reflex'), true);
  assert.equal(floor.acquire('reflex'), true);
  assert.equal(floor.acquire('announce'), true);
  floor.handoff('announce', 'announce');
  assert.equal(floor.handoff('reflex', 'reply'), false);
  assert.equal(floor.handoff('announce', 'reply'), true);
  assert.equal(floor.acquire('announce'), false);
  assert.equal(floor.release('announce'), false);
  assert.equal(floor.release('reply'), true);
  assert.equal(floor.release('reply'), false);
  assert.equal(floor.acquire('pet'), true);
  floor.clear();
  floor.clear();

  assert.deepEqual(changes, [
    ['reflex', null],
    ['announce', 'reflex'],
    ['reply', 'announce'],
    [null, 'reply'],
    ['pet', null],
    [null, 'pet'],
  ]);
});

test('AppSession reflects floor ownership in its announcement probe', { timeout: 10_000 }, (t) => {
  const app = makeApp(new VirtualClock());
  t.after(() => app.dispose());

  const observed = announceAvailability.map(([owner]) => {
    app.floor.clear();
    if (owner !== null) {
      assert.equal(app.floor.acquire(owner), true);
    }
    const available = app.canAnnounceSpeak();
    assert.equal(app.floor.owner, owner);
    return [owner, available];
  });

  assert.deepEqual(observed, announceAvailability);
});

test('DialogRuntime waits for the pet to release the floor and resumes on the AppSession microtask', { timeout: 10_000 }, async (t) => {
  const clock = new VirtualClock();
  const entry = item('Pet floor release');
  const attempts: AnnounceItem[] = [];
  const ownersAtSpeech: Array<FloorOwner | null> = [];
  const dialog = makeDialog(clock, {
    isFloorAvailable: () => app.canAnnounceSpeak(),
    speakAnnounce: async (spoken) => {
      attempts.push(spoken);
      ownersAtSpeech.push(app.floor.owner);
      return 'spoken';
    },
  }, (pending, spoken) => app.announce(pending, spoken));
  const app: AppSession = makeApp(clock, dialog);
  t.after(() => app.dispose());
  const canned = t.mock.method(dialog.runner, 'speakCanned', async () => {});

  assert.equal(app.floor.acquire('pet'), true);
  const availableWhileHeld = app.canAnnounceSpeak();
  dialog.enqueueAnnounce(entry);
  await nextEventLoopTurn();

  assert.equal(availableWhileHeld, false);
  assert.equal(app.floor.owner, 'pet');
  assert.equal(dialog.idle, true);
  assert.equal(attempts.length, 0);
  assert.equal(canned.mock.callCount(), 0);

  assert.equal(app.floor.release('pet'), true);
  assert.equal(attempts.length, 0);
  await nextEventLoopTurn();

  assert.deepEqual(attempts, [entry]);
  assert.deepEqual(ownersAtSpeech, ['announce']);
  assert.equal(canned.mock.callCount(), 0);
  assert.equal(dialog.idle, true);
  assert.equal(app.floor.owner, null);
});

test('AppSession coalesces floor release wakes and checks the current owner and session state', { timeout: 10_000 }, async (t) => {
  const clock = new VirtualClock();
  const dialog = makeDialog(clock);
  const app = makeApp(clock, dialog);
  t.after(() => app.dispose());
  const flush = t.mock.method(dialog, 'flushAnnounce');

  assert.equal(app.floor.acquire('pet'), true);
  assert.equal(app.floor.release('pet'), true);
  assert.equal(app.floor.acquire('reply'), true);
  await nextEventLoopTurn();
  assert.equal(flush.mock.callCount(), 0);

  assert.equal(app.floor.release('reply'), true);
  assert.equal(app.floor.acquire('reflex'), true);
  assert.equal(app.floor.release('reflex'), true);
  assert.equal(flush.mock.callCount(), 0);
  await nextEventLoopTurn();
  assert.equal(flush.mock.callCount(), 1);

  assert.equal(app.floor.acquire('announce'), true);
  assert.equal(app.floor.release('announce'), true);
  await nextEventLoopTurn();
  assert.equal(flush.mock.callCount(), 1);

  assert.equal(app.floor.acquire('pet'), true);
  assert.equal(app.floor.release('pet'), true);
  app.close();
  await nextEventLoopTurn();
  assert.equal(flush.mock.callCount(), 1);
});

for (const stop of ['close', 'dispose'] as const) {
  test(`AppSession ${stop} makes announcement probes and late start events respect closure`, { timeout: 10_000 }, (t) => {
    const app = makeApp(new VirtualClock());
    t.after(() => app.dispose());
    app.reflexStart();
    assert.equal(app.floor.owner, 'reflex');

    app[stop]();
    const ownerAfterStop = app.floor.owner;
    const availableAfterStop = app.canAnnounceSpeak();
    app.turnStart();
    const ownerAfterTurnStart = app.floor.owner;
    app.reflexStart();
    const ownerAfterReflexStart = app.floor.owner;

    assert.deepEqual(
      [ownerAfterStop, availableAfterStop, ownerAfterTurnStart, ownerAfterReflexStart],
      [null, false, null, null],
    );
  });
}

test('The flush decision applies the floor gate between foreground activity and retry timers', { timeout: 10_000 }, () => {
  const input: FlushInput = {
    disposed: false,
    phase: 'queued',
    queueLength: 1,
    wearGate: 'allow',
    graceRemainingMs: 10,
    foregroundListening: true,
    quietRemainingMs: 20,
    backoffRemainingMs: 30,
  };
  const blocked: FlushInput = { ...input, floorAvailable: false };
  const cases: ReadonlyArray<readonly [Partial<FlushInput>, AnnounceFlushDecision]> = [
    [{}, { action: 'wait_foreground', nextPhase: 'deferred' }],
    [{ quietRemainingMs: 0, backoffRemainingMs: 0 }, { action: 'wait_foreground', nextPhase: 'deferred' }],
    [{ disposed: true, phase: 'deferred' }, { action: 'noop', nextPhase: 'deferred' }],
    [{ phase: 'opening_mic' }, { action: 'noop', nextPhase: 'opening_mic' }],
    [{ phase: 'speaking' }, { action: 'noop', nextPhase: 'speaking' }],
    [{ queueLength: 0 }, { action: 'empty', nextPhase: 'empty' }],
    [{ wearGate: 'not_wearing' }, { action: 'defer_not_wearing', nextPhase: 'deferred', cancelRetry: true }],
    [{ wearGate: 'grace' }, { action: 'defer_grace', nextPhase: 'deferred', retryMs: 10 }],
    [{ foregroundListening: false }, { action: 'wait_foreground', nextPhase: 'queued' }],
    [{ floorAvailable: true }, { action: 'wait_quiet', nextPhase: 'queued', retryMs: 20 }],
    [{ floorAvailable: true, quietRemainingMs: 0 }, { action: 'wait_backoff', nextPhase: 'deferred', retryMs: 30 }],
  ];

  for (const [overrides, expected] of cases) {
    assert.deepEqual(decideAnnounceFlush({ ...blocked, ...overrides }), expected);
  }
  assert.deepEqual(
    decideAnnounceFlush({ ...input, quietRemainingMs: 0, backoffRemainingMs: 0 }),
    { action: 'start', nextPhase: 'opening_mic' },
  );
});

test('The scheduler defers a queued item while the floor is unavailable', { timeout: 10_000 }, async (t) => {
  let floorAvailable = false;
  const rig = makeScheduler({ isFloorAvailable: () => floorAvailable });
  t.after(() => rig.scheduler.dispose());
  const entry = item('Waiting for the floor');

  rig.scheduler.enqueue(entry);
  await nextEventLoopTurn();
  assert.equal(rig.scheduler.phase, 'deferred');
  assert.equal(rig.scheduler.pendingCount, 1);
  assert.equal(rig.attempts.length, 0);
  assertNoFallback(rig);

  floorAvailable = true;
  await rig.scheduler.flush();
  assert.deepEqual(rig.attempts, [entry]);
  assert.equal(rig.scheduler.phase, 'empty');
});

test('Losing the floor during opening_mic returns the head to the queue even when the mic opens', { timeout: 10_000 }, async (t) => {
  const micOpened = deferred<boolean>();
  let openRequests = 0;
  let floorAvailable = true;
  const rig = makeScheduler({
    isFloorAvailable: () => floorAvailable,
    announceMic: announceMic(() => {
      openRequests += 1;
      return micOpened.promise;
    }),
  });
  t.after(() => {
    rig.scheduler.dispose();
    micOpened.resolve(true);
  });
  const head = item('Opening mic head');
  const tail = item('Opening mic tail');

  rig.scheduler.enqueue(head);
  await nextEventLoopTurn();
  assert.equal(rig.scheduler.phase, 'opening_mic');
  assert.equal(openRequests, 1);
  rig.scheduler.enqueue(tail);
  floorAvailable = false;
  micOpened.resolve(true);
  await nextEventLoopTurn();

  assert.equal(rig.attempts.length, 0);
  assertNoFallback(rig);
  assert.equal(rig.scheduler.phase, 'deferred');
  assert.equal(rig.scheduler.pendingCount, 2);

  floorAvailable = true;
  await rig.scheduler.flush();
  assert.deepEqual(rig.attempts, [head, tail]);
  assert.equal(rig.scheduler.phase, 'empty');
});

test('The scheduler rechecks the floor before speaking the next item in a batch', { timeout: 10_000 }, async (t) => {
  const head = item('Batch head');
  const tail = item('Batch tail');
  const outcome = deferred<SpeakOutcome>();
  let floorAvailable = true;
  const rig = makeScheduler({
    isFloorAvailable: () => floorAvailable,
    speakAnnounce: (entry) => entry === head ? outcome.promise : Promise.resolve('spoken'),
  });
  t.after(() => {
    rig.scheduler.dispose();
    outcome.resolve('spoken');
  });

  rig.scheduler.enqueue(head);
  await nextEventLoopTurn();
  assert.equal(rig.scheduler.phase, 'speaking');
  rig.scheduler.enqueue(tail);
  floorAvailable = false;
  outcome.resolve('spoken');
  await nextEventLoopTurn();

  assert.deepEqual(rig.attempts, [head]);
  assert.equal(rig.scheduler.phase, 'deferred');
  assert.equal(rig.scheduler.pendingCount, 1);

  floorAvailable = true;
  await rig.scheduler.flush();
  assert.deepEqual(rig.attempts, [head, tail]);
});

for (const withMic of [false, true]) {
  for (const lateOutcome of ['defer', 'fallback'] as const) {
    test(`drainUnsent recovers in-flight speech with mic=${withMic} and ignores late ${lateOutcome}`, { timeout: 10_000 }, async (t) => {
      const active = item('Unconfirmed speech');
      const next = item('First queued speech');
      const skipped = item('Already reported speech');
      const last = item('Last queued speech');
      const outcome = deferred<SpeakOutcome>();
      const rig = makeScheduler({
        ...(withMic ? { announceMic: announceMic() } : {}),
        speakAnnounce: () => outcome.promise,
        shouldSkipAnnounce: (entry) => entry === skipped,
      });
      t.after(() => {
        rig.scheduler.dispose();
        outcome.resolve(lateOutcome);
      });

      rig.scheduler.enqueue(active);
      await nextEventLoopTurn();
      assert.equal(rig.scheduler.phase, 'speaking');
      assert.deepEqual(rig.attempts, [active]);
      rig.scheduler.enqueue(next);
      rig.scheduler.enqueue(skipped);
      rig.scheduler.enqueue(last);

      const drained = rig.scheduler.drainUnsent();
      const droppedAtDrain = rig.dropped.length;
      outcome.resolve(lateOutcome);
      await nextEventLoopTurn();
      await rig.clock.runUntil(rig.clock.now() + ANNOUNCE_QUIET_MS);
      await nextEventLoopTurn();

      assert.deepEqual(drained, [active, next, last]);
      assert.equal(droppedAtDrain, 0);
      assert.equal(rig.dropped.length, 0);
      assert.deepEqual(rig.attempts, [active]);
      assertNoFallback(rig);
      assert.equal(rig.scheduler.pendingCount, 0);
      assert.equal(rig.scheduler.phase, 'empty');
    });
  }
}

for (const allowTtsFallback of [false, true]) {
  test(`clear settles an unconfirmed announcement once and suppresses late fallback with TTS=${allowTtsFallback}`, { timeout: 10_000 }, async (t) => {
    const active = item('Cleared speech');
    const outcome = deferred<SpeakOutcome>();
    const rig = makeScheduler({ allowTtsFallback, speakAnnounce: () => outcome.promise });
    t.after(() => {
      rig.scheduler.dispose();
      outcome.resolve('fallback');
    });

    rig.scheduler.enqueue(active);
    await nextEventLoopTurn();
    assert.deepEqual(rig.attempts, [active]);
    assert.equal(rig.scheduler.phase, 'speaking');

    rig.scheduler.clear();
    assert.equal(rig.scheduler.drainUnsent().length, 0);
    outcome.resolve('fallback');
    await nextEventLoopTurn();
    rig.scheduler.clear();

    assertNoFallback(rig);
    assert.deepEqual(rig.dropped, [active]);
    assert.equal(rig.scheduler.pendingCount, 0);
    assert.equal(rig.scheduler.phase, 'empty');
  });

  test(`dispose synchronously ends in-flight speech and suppresses late fallback with TTS=${allowTtsFallback}`, { timeout: 10_000 }, async () => {
    const active = item('Disposed speech');
    const outcome = deferred<SpeakOutcome>();
    const rig = makeScheduler({ allowTtsFallback, speakAnnounce: () => outcome.promise });

    rig.scheduler.enqueue(active);
    await nextEventLoopTurn();
    assert.deepEqual(rig.attempts, [active]);
    assert.equal(rig.scheduler.busy, true);

    rig.scheduler.dispose();
    const phaseAfterDispose = rig.scheduler.phase;
    const busyAfterDispose = rig.scheduler.busy;
    const signalCountAfterDispose = rig.signals.length;
    outcome.resolve('fallback');
    await nextEventLoopTurn();

    assertNoFallback(rig);
    assert.equal(rig.dropped.length, 0);
    assert.equal(phaseAfterDispose, 'empty');
    assert.equal(busyAfterDispose, false);
    assert.equal(rig.scheduler.phase, 'empty');
    assert.equal(rig.signals.length, signalCountAfterDispose);
  });
}

test('A canned speech exception reports the failure and retries the queue head after the quiet interval', { timeout: 10_000 }, async (t) => {
  const head = item('Retry this item first');
  const tail = item('Speak this item second');
  const failure = new Error('Canned speech failed');
  let failFirstCall = true;
  const rig = makeScheduler({
    speakAnnounce: async () => 'fallback',
    speakCanned: () => {
      if (failFirstCall) {
        failFirstCall = false;
        throw failure;
      }
      return Promise.resolve();
    },
  });
  t.after(() => rig.scheduler.dispose());

  rig.scheduler.enqueue(head);
  rig.scheduler.enqueue(tail);
  // node:test reports unhandled rejections from the enqueue path.
  await nextEventLoopTurn();

  assert.deepEqual(rig.failed, [{ item: head, error: failure }]);
  assert.deepEqual(rig.canned, [head.speech]);
  assert.equal(rig.scheduler.pendingCount, 2);
  assert.equal(rig.scheduler.phase, 'deferred');
  assert.equal(rig.dropped.length, 0);

  const deadline = rig.clock.now() + ANNOUNCE_QUIET_MS;
  await rig.clock.runUntil(deadline - 1);
  await nextEventLoopTurn();
  assert.deepEqual(rig.canned, [head.speech]);

  await rig.clock.runUntil(deadline);
  await nextEventLoopTurn();
  assert.deepEqual(rig.canned, [head.speech, head.speech, tail.speech]);
  assert.deepEqual(rig.fallbacks, [head, tail]);
  assert.equal(rig.failed.length, 1);
  assert.equal(rig.scheduler.phase, 'empty');
});

for (const wait of ['foreground', 'quiet window'] as const) {
  test(`clear synchronously releases the pending signal while waiting for the ${wait}`, { timeout: 10_000 }, async (t) => {
    const rig = makeScheduler({
      foregroundPhase: () => wait === 'foreground' ? 'thinking' : 'listening',
    });
    t.after(() => rig.scheduler.dispose());
    if (wait === 'quiet window') {
      rig.scheduler.noteUserSpeech(false);
    }

    rig.scheduler.enqueue(item('Waiting to speak'));
    assert.equal(rig.scheduler.busy, false);
    assert.ok(rig.signals.some(([pending, spoken]) => pending && !spoken));
    const signalsBeforeClear = rig.signals.length;

    rig.scheduler.clear();
    assert.deepEqual(rig.signals.slice(signalsBeforeClear), [[false, false]]);
    assert.equal(rig.scheduler.phase, 'empty');

    rig.scheduler.clear();
    await rig.clock.runUntil(rig.clock.now() + ANNOUNCE_QUIET_MS);
    await nextEventLoopTurn();
    assert.equal(rig.signals.length, signalsBeforeClear + 1);
    assert.equal(rig.attempts.length, 0);
  });
}

test('dispose makes the scheduler empty and idle while it is still opening the mic', { timeout: 10_000 }, async () => {
  const micOpened = deferred<boolean>();
  const rig = makeScheduler({ announceMic: announceMic(() => micOpened.promise) });

  rig.scheduler.enqueue(item('Opening mic at disposal'));
  await nextEventLoopTurn();
  assert.equal(rig.scheduler.phase, 'opening_mic');
  rig.scheduler.dispose();
  const stateAfterDispose = { phase: rig.scheduler.phase, busy: rig.scheduler.busy };
  const signalCountAfterDispose = rig.signals.length;
  micOpened.resolve(true);
  await nextEventLoopTurn();

  assert.deepEqual(stateAfterDispose, { phase: 'empty', busy: false });
  assert.equal(rig.attempts.length, 0);
  assert.equal(rig.dropped.length, 0);
  assert.equal(rig.signals.length, signalCountAfterDispose);
});

test('DialogRuntime is immediately idle when disposed with an unresolved announcement', { timeout: 10_000 }, async (t) => {
  const outcome = deferred<SpeakOutcome>();
  const attempts: AnnounceItem[] = [];
  const signals: AnnounceSignal[] = [];
  const entry = item('Runtime disposal');
  const dialog = makeDialog(new VirtualClock(), {
    speakAnnounce: (active) => {
      attempts.push(active);
      return outcome.promise;
    },
  }, (pending, spoken) => { signals.push([pending, spoken]); });
  t.after(() => {
    dialog.dispose();
    outcome.resolve('spoken');
  });

  dialog.enqueueAnnounce(entry);
  await nextEventLoopTurn();
  assert.deepEqual(attempts, [entry]);
  assert.equal(dialog.idle, false);

  dialog.dispose();
  const idleAfterDispose = dialog.idle;
  const signalCountAfterDispose = signals.length;
  outcome.resolve('spoken');
  await nextEventLoopTurn();

  assert.equal(idleAfterDispose, true);
  assert.equal(dialog.idle, true);
  assert.equal(signals.length, signalCountAfterDispose);
});

for (const [configuredLimit, capacity] of [[2, 2], [0, 1], [undefined, 64]] as const) {
  test(`A deferred queue with maxQueue=${configuredLimit} retains its newest ${capacity} items`, { timeout: 10_000 }, (t) => {
    const rig = makeScheduler({
      presence: true,
      isWearing: () => false,
      ...(configuredLimit === undefined ? {} : { maxQueue: configuredLimit }),
    });
    t.after(() => rig.scheduler.dispose());
    const entries = Array.from({ length: capacity + 1 }, (_, index) => item(`Queued report ${index + 1}`));

    for (const entry of entries) {
      rig.scheduler.enqueue(entry);
    }

    assert.equal(rig.scheduler.phase, 'deferred');
    assert.equal(rig.scheduler.pendingCount, capacity);
    assert.deepEqual(rig.dropped, entries.slice(0, 1));
    assert.deepEqual(rig.scheduler.drainUnsent(), entries.slice(1));
    assert.deepEqual(rig.dropped, entries.slice(0, 1));
    assert.equal(rig.attempts.length, 0);
  });
}
