import assert from 'node:assert/strict';
import { test } from 'node:test';

import type { AnnounceItem } from '../src/app/dialog.ts';
import {
  InMemoryAnnouncementOutbox,
  type AnnouncementOutbox,
} from '../src/announcement-outbox.ts';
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
  outbox?: AnnouncementOutbox,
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
    ...(outbox === undefined ? {} : { outbox }),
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

  (handlers as ConnectionHandlers | null)?.onHello?.({ proto: 2, deviceId: 'new', capabilities: { audioIn: 'msbc' } });

  assert.deepEqual(order, ['evict', 'create', 'start']);
  assert.strictEqual(service.activeSlot.current, next);
});

test('evicted in-flight announcement stays pending in the shared outbox and replays on takeover', async () => {
  const sharedLog: string[] = [];
  const probe = makeAgent(sharedLog);
  const outbox = new InMemoryAnnouncementOutbox();
  const pendingSpeech = deferred<'spoken'>();
  const spokenItems: AnnounceItem[] = [];
  let startedA = 0;

  // 被顶替的旧连接只停在「已开始播」；新连接负责真正出声并写回 Outbox。
  const speakA = async (): Promise<'spoken' | 'defer' | 'fallback'> => {
    startedA += 1;
    return pendingSpeech.promise;
  };
  const speakB = async (item: AnnounceItem): Promise<'spoken' | 'defer' | 'fallback'> => {
    spokenItems.push(item);
    const verdict = await pendingSpeech.promise;
    if (verdict === 'spoken' && item.announceId !== undefined) {
      outbox.recordAttempt(item.announceId, { kind: 'spoken' });
    }
    return verdict;
  };
  const optionsA = makeOptions(probe.agent, outbox, { speakAnnounce: speakA });
  const optionsB = makeOptions(probe.agent, outbox, { speakAnnounce: speakB });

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
    // S5.3：无 announceId 的独立播报先入 Outbox，再进调度队列。
    announcer('后台任务已完成', 'calm');
    await Promise.resolve();

    const announced = outbox.listPending();
    assert.equal(announced.length, 1, '独立播报必须先落到 Outbox 为 pending');
    assert.equal(announced[0]?.payload.speech, '后台任务已完成');
    assert.equal(announced[0]?.payload.emotion, 'calm');
    const announceId = announced[0]?.announceId;
    if (announceId === undefined) {
      assert.fail('独立播报必须先落到 Outbox 为 pending');
    }
    assert.equal(startedA, 1, '本连接已经开始播这一条');

    service.activeSlot.current = connectionB;
    connectionA.evict();

    // 顶替不是用户清空：既不补 dropped，也不把条目复制/回灌成第二条。
    assert.equal(outbox.listAll().length, 1);
    assert.equal(outbox.listPending().length, 1);
    assert.equal(outbox.get(announceId)?.attempts.length, 0, '未出声的条目不得被结算');

    connectionB.start();
    await Promise.resolve();

    assert.equal(spokenItems.length, 1, '新连接 start() 必须立刻从 listPending 投影补播');
    assert.equal(spokenItems[0]?.announceId, announceId, '补播沿用同一条 Outbox 身份');
    assert.equal(spokenItems[0]?.speech, '后台任务已完成');
    assert.equal(spokenItems[0]?.emotion, 'calm');
    assert.equal(outbox.listAll().length, 1, '重连补播不得新增第二条投递');

    const countBeforeLateClose = outbox.listAll().length;
    wireA.close();
    assert.equal(outbox.listAll().length, countBeforeLateClose, '旧连接迟到的 close 不得再写 Outbox');

    pendingSpeech.resolve('spoken');
    await pendingSpeech.promise;
    await Promise.resolve();

    const settled = outbox.get(announceId);
    assert.equal(settled?.status, 'delivered', '真正出声后由连接层回写 spoken');
    assert.equal(settled?.attempts.length, 1, '旧连接被顶替的尝试不得重复结算');
    assert.equal(settled?.attempts[0]?.outcome.kind, 'spoken');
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
