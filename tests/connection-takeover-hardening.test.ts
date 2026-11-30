import assert from 'node:assert/strict';
import { test } from 'node:test';

import type { AnnounceEntry } from '../src/announce-store.ts';
import { SystemClock } from '../src/app/clock.ts';
import { asCommitSeq, nextCommitSeq } from '../src/causal.ts';
import type {
  AgentAnnouncer,
  AgentProvider,
  SttProvider,
  TtsProvider,
} from '../src/providers.ts';
import type { ToolControl } from '../src/tool-control.ts';
import type { Connection, ConnectionHandlers } from '../src/transport.ts';
import type { DeviceCapabilities, DeviceLink } from '../src/devices/index.ts';
import { initialKernelState, step } from '../src/kernel.ts';
import { VoiceConnection } from '../src/voice/connection.ts';
import { handshake } from '../src/voice/handshake.ts';
import type {
  VoiceService,
  VoiceSessionOptions,
} from '../src/voice/session-options.ts';

const CAPS: DeviceCapabilities = {
  audioIn: 'pcm16',
  capture: {},
  presence: false,
  power: false,
  summon: false,
  listenStart: false,
  played: false,
  ignorePhrases: [],
};

const LINK = {
  proto: 1,
  label: 'test',
  capabilities: CAPS,
  v1: null,
} as unknown as DeviceLink;

const TTS: TtsProvider = {
  name: 'fake',
  sampleRate: 24_000,
  async* synthesize(_text: string) {
    yield Buffer.alloc(2);
  },
};

function deferred<T>(): {
  readonly promise: Promise<T>;
  readonly resolve: (value: T) => void;
} {
  let resolve!: (value: T) => void;
  const promise = new Promise<T>((next) => {
    resolve = next;
  });
  return { promise, resolve };
}

class FakeWire {
  readonly remote: string;
  readonly conn: Connection;
  private handlers: ConnectionHandlers | null = null;
  private closed = false;
  private endCount = 0;

  constructor(remote: string) {
    this.remote = remote;
    const self = this;
    this.conn = {
      remote,
      get isClosed() {
        return self.closed;
      },
      bind(next: ConnectionHandlers) {
        self.handlers = next;
      },
      sendAudio() {},
      sendControl() {},
      sendCall() {},
      sendWelcome() {},
      end() {
        self.endCount += 1;
      },
    } as unknown as Connection;
  }

  close(reason = 'socket closed'): void {
    this.closed = true;
    this.handlers?.onClose(reason);
  }

  emitHello(proto = 1): void {
    this.handlers?.onHello?.({ proto });
  }

  get ends(): number {
    return this.endCount;
  }
}

function makeAgent(log: string[]): {
  readonly agent: AgentProvider;
  readonly getAnnouncer: () => AgentAnnouncer | null;
} {
  let announcer: AgentAnnouncer | null = null;

  const agent: AgentProvider = {
    name: 'fake',
    reply: async () => ({ text: '', speech: '' }),
    setAnnouncer(cb) {
      announcer = cb;
      log.push(cb === null ? 'announcer:null' : 'announcer:set');
    },
    setTaskReporter(cb) {
      log.push(cb === null ? 'taskReporter:null' : 'taskReporter:set');
    },
    setDelegateHook(cb) {
      log.push(cb === null ? 'hook:null' : 'hook:set');
    },
    attachAudioLane(lane) {
      log.push(lane === null ? 'lane:null' : 'lane:set');
    },
    cancelTurn() {
      log.push('cancelTurn');
    },
    reconcileTurnOutcome() {
      log.push('reconcileTurnOutcome');
    },
  };

  return {
    agent,
    getAnnouncer: () => announcer,
  };
}

function makeStt(): SttProvider {
  let sequence = asCommitSeq(0);

  return {
    name: 'fake',
    supportsManualEndpoint: true,
    open: (_handlers) => ({
      feed() {},
      hangup() {},
      close() {},
      commit() {
        sequence = nextCommitSeq(sequence);
      },
      commitSeq() {
        return sequence;
      },
    }),
  };
}

function makeStore(): {
  readonly store: NonNullable<VoiceSessionOptions['announceStore']>;
  readonly pushes: AnnounceEntry[];
  readonly claims: AnnounceEntry[][];
  readonly commits: string[][];
} {
  const entries: AnnounceEntry[] = [];
  const pushes: AnnounceEntry[] = [];
  const claims: AnnounceEntry[][] = [];
  const commits: string[][] = [];
  let nextId = 0;

  const store = {
    push(
      text: string,
      emotion?: string,
      taskId?: string,
      extra?: {
        readonly verbatim?: boolean;
        readonly needsConfirm?: string;
        readonly query?: string;
      },
    ): number {
      const entry: AnnounceEntry = {
        id: `entry-${nextId++}`,
        t: 0,
        text,
        ...(emotion === undefined ? {} : { emotion }),
        ...(taskId === undefined ? {} : { taskId }),
        ...(extra?.verbatim === true ? { verbatim: true } : {}),
        ...(extra?.needsConfirm === undefined ? {} : { needsConfirm: extra.needsConfirm }),
        ...(extra?.query === undefined ? {} : { query: extra.query }),
      };
      entries.push(entry);
      pushes.push(entry);
      return entries.length;
    },
    claim(): AnnounceEntry[] {
      const snapshot = entries.map((entry) => ({ ...entry }));
      claims.push(snapshot);
      return snapshot;
    },
    commit(ids: readonly string[]): void {
      commits.push([...ids]);
      const wanted = new Set(ids);
      for (let index = entries.length - 1; index >= 0; index -= 1) {
        if (wanted.has(entries[index]!.id)) {
          entries.splice(index, 1);
        }
      }
    },
  } as unknown as NonNullable<VoiceSessionOptions['announceStore']>;

  return { store, pushes, claims, commits };
}

function makeService(log: string[]): VoiceService {
  const control = {
    setHandlers(next: unknown) {
      log.push(next === null ? 'control:clear' : 'control:set');
    },
  } as unknown as ToolControl;

  return {
    control,
    activeSlot: { current: null },
  };
}

function makeOptions(
  agent: AgentProvider,
  store?: VoiceSessionOptions['announceStore'],
  overrides: Record<string, unknown> = {},
): VoiceSessionOptions {
  return {
    port: 0,
    host: '127.0.0.1',
    ffmpegPath: 'ffmpeg',
    agent,
    stt: makeStt(),
    tts: TTS,
    gate: {
      thresholdDbfs: -40,
      holdMs: 200,
      prerollMs: 100,
      commitMs: 0,
      sttCommitMs: 0,
    },
    playbackTailMs: 0,
    archiveDir: '',
    archiveMaxMb: 1,
    archiveKeep: 1,
    photoDir: '',
    controlPort: 0,
    photoTimeoutMs: 5_000,
    imageQuestion: '这张图里有什么？',
    announceStore: store,
    clock: new SystemClock(),
    proactive: null,
    ...overrides,
  } as VoiceSessionOptions;
}

test('handshake evicts the previous connection before constructing and starting the next one', {
  timeout: 10_000,
}, () => {
  const order: string[] = [];
  const wire = new FakeWire('new');
  let handlers: ConnectionHandlers | null = null;

  const previous = {
    evict() {
      order.push('evict');
    },
  } as unknown as VoiceConnection;

  const next = {
    start() {
      order.push('start');
    },
  } as unknown as VoiceConnection;

  const service = makeService([]);
  service.activeSlot.current = previous;

  wire.conn.bind = (nextHandlers: ConnectionHandlers) => {
    handlers = nextHandlers;
  };

  handshake(
    wire.conn,
    { authenticate: () => true } as unknown as VoiceSessionOptions,
    service,
    () => {
      order.push('create');
      assert.strictEqual(service.activeSlot.current, previous);
      return next;
    },
  );

  (handlers as ConnectionHandlers | null)?.onHello?.({ proto: 1 });

  assert.deepEqual(order, ['evict', 'create', 'start']);
  assert.strictEqual(service.activeSlot.current, next);
});

test('evict synchronously returns unsent announcements for immediate takeover replay', async () => {
  const sharedLog: string[] = [];
  const probe = makeAgent(sharedLog);
  const memory = makeStore();
  const pendingSpeech = deferred<'spoken'>();

  const optionsA = makeOptions(probe.agent, memory.store, {
    speakAnnounce: async () => pendingSpeech.promise,
  });
  const optionsB = makeOptions(probe.agent, memory.store, {
    speakAnnounce: async () => pendingSpeech.promise,
  });

  const service = makeService(sharedLog);
  const wireA = new FakeWire('A');
  const wireB = new FakeWire('B');
  const connectionA = new VoiceConnection(wireA.conn, optionsA, LINK, service);
  const connectionB = new VoiceConnection(wireB.conn, optionsB, LINK, service);

  try {
    service.activeSlot.current = connectionA;
    connectionA.start();

    const announcer = probe.getAnnouncer();
    assert.ok(announcer);
    announcer('后台任务已完成', 'calm');
    await Promise.resolve();

    service.activeSlot.current = connectionB;
    connectionA.evict();

    assert.equal(memory.pushes.length, 1);
    assert.equal(memory.pushes[0]?.text, '后台任务已完成');

    connectionB.start();

    const replay = memory.claims.at(-1) ?? [];
    assert.equal(replay.length, 1);
    assert.equal(replay[0]?.text, '后台任务已完成');

    const pushesBeforeLateClose = memory.pushes.length;
    wireA.close();
    assert.equal(memory.pushes.length, pushesBeforeLateClose);
  } finally {
    pendingSpeech.resolve('spoken');
    await pendingSpeech.promise;
    wireA.close();
    wireB.close();
  }
});

test('a late close from an evicted connection leaves the new owner and shared hooks untouched', {
  timeout: 10_000,
}, () => {
  const sharedLog: string[] = [];
  const probe = makeAgent(sharedLog);
  const auditLog: string[] = [];
  const uiEvents: Array<Record<string, unknown>> = [];

  const setAudit: NonNullable<VoiceSessionOptions['setAudit']> = (sink, expected) => {
    auditLog.push(
      sink === null
        ? expected === undefined ? 'audit:null' : 'audit:null:token'
        : 'audit:set',
    );
  };

  const service = makeService(sharedLog);
  const wireA = new FakeWire('A');
  const wireB = new FakeWire('B');
  const optionsA = makeOptions(probe.agent, undefined, {
    setAudit,
    onUiEvent: (event: unknown) => {
      uiEvents.push(event as unknown as Record<string, unknown>);
    },
  });
  const optionsB = makeOptions(probe.agent, undefined, {
    setAudit,
    onUiEvent: (event: unknown) => {
      uiEvents.push(event as unknown as Record<string, unknown>);
    },
  });

  const connectionA = new VoiceConnection(wireA.conn, optionsA, LINK, service);
  const connectionB = new VoiceConnection(wireB.conn, optionsB, LINK, service);

  try {
    service.activeSlot.current = connectionA;
    connectionA.start();

    service.activeSlot.current = connectionB;
    connectionA.evict();
    connectionB.start();

    const logLength = sharedLog.length;
    const auditLength = auditLog.length;
    const uiLength = uiEvents.length;

    wireA.close();

    assert.strictEqual(service.activeSlot.current, connectionB);
    assert.deepEqual(sharedLog.slice(logLength), []);
    assert.deepEqual(auditLog.slice(auditLength), []);
    assert.deepEqual(uiEvents.slice(uiLength), []);
    assert.equal(
      uiEvents.some(
        (event) => event.type === 'phase' && event.phase === 'idle',
      ),
      false,
    );
  } finally {
    wireA.close();
    wireB.close();
  }
});

test('normal close cleans the active connection exactly once', {
  timeout: 10_000,
}, () => {
  const sharedLog: string[] = [];
  const probe = makeAgent(sharedLog);
  const service = makeService(sharedLog);
  const wire = new FakeWire('active');
  const options = makeOptions(probe.agent);
  const connection = new VoiceConnection(wire.conn, options, LINK, service);

  try {
    service.activeSlot.current = connection;
    connection.start();

    wire.close();
    wire.close();

    assert.equal(sharedLog.filter((entry) => entry === 'announcer:null').length, 1);
    assert.equal(sharedLog.filter((entry) => entry === 'taskReporter:null').length, 1);
    assert.equal(sharedLog.filter((entry) => entry === 'control:clear').length, 1);
    assert.strictEqual(service.activeSlot.current, null);
  } finally {
    wire.close();
  }
});

test('asr commits require a strictly increasing commit sequence', {
  timeout: 10_000,
}, () => {
  const initial = initialKernelState();

  const [zeroState, zeroEffects] = step(initial, {
    type: 'asrCommit',
    commitSeq: asCommitSeq(0),
  });
  assert.strictEqual(zeroState, initial);
  assert.deepEqual(zeroEffects, []);
  assert.equal(zeroState.input.awaitingDecode, false);

  const [committed, committedEffects] = step(
    {
      ...initial,
      input: {
        ...initial.input,
        commitSeq: asCommitSeq(2),
        awaitingDecode: false,
      },
    },
    {
      type: 'asrCommit',
      commitSeq: asCommitSeq(2),
    },
  );
  assert.equal(committed.input.commitSeq, 2);
  assert.equal(committed.input.awaitingDecode, false);
  assert.deepEqual(committedEffects, []);

  const [stale, staleEffects] = step(committed, {
    type: 'asrCommit',
    commitSeq: asCommitSeq(0),
  });
  assert.strictEqual(stale, committed);
  assert.deepEqual(staleEffects, []);
  assert.equal(stale.input.awaitingDecode, false);

  const [advanced, advancedEffects] = step(committed, {
    type: 'asrCommit',
    commitSeq: asCommitSeq(3),
  });
  assert.equal(advanced.input.commitSeq, 3);
  assert.equal(advanced.input.awaitingDecode, true);
  assert.deepEqual(advancedEffects, []);
});
