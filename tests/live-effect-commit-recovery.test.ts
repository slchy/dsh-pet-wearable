/**
 * Live effect delivery boundaries are observable through the real orchestrator and a probe lane.
 * Failed snapshots do not block reports or get replayed by the orchestrator, report callbacks may
 * retry independently, tool outputs are deduplicated by callId, and lane replacement sends only
 * the desired snapshot for the new connection generation.
 */
import assert from 'node:assert/strict';
import { test } from 'node:test';

import { asCommitSeq, asTurnGen, asTurnNo } from '../src/causal.ts';
import type { EngineEvent, TurnInput } from '../src/engine-contract.ts';
import type { LiveAudioLane } from '../src/engines/live-voice-engine.ts';
import { LiveOrchestrator } from '../src/pipelines/live-orchestrator.ts';
import type {
  AgentAnnouncer,
  AgentAudioAnswer,
  AgentProvider,
  AgentReplyView,
  BackgroundTaskReport,
  DelegateReason,
} from '../src/providers.ts';

const PCM = Buffer.from([1, 2, 3, 4]);

function turnOf(no: number, text: string): TurnInput {
  const turnNo = asTurnNo(no);
  return {
    no: turnNo,
    baseCommitSeq: asCommitSeq(0),
    startedAtMs: 0,
    hasImage: false,
    text,
    ticket: { no: turnNo, gen: asTurnGen(1) },
  };
}

interface AudioExtra {
  readonly delegate?: { readonly reason: DelegateReason; readonly text: string | null };
  readonly callId?: string | null;
}

function audioAnswer(text: string, extra: AudioExtra = {}): AgentAudioAnswer {
  return {
    sampleRate: 24_000,
    transcript: () => text,
    ...(extra.delegate === undefined
      ? {}
      : {
        delegateReason: () => extra.delegate?.reason ?? null,
        delegateText: () => extra.delegate?.text ?? null,
      }),
    ...(extra.callId === undefined ? {} : { delegateCallId: () => extra.callId ?? null }),
    chunks: (async function* oneChunk() {
      yield PCM;
    })(),
  };
}

interface LaneHooks {
  readonly claim?: (index: number) => AgentAudioAnswer | null;
  readonly onSnapshot?: (snapshot: string, index: number) => void;
}

interface LaneProbe extends LiveAudioLane {
  readonly snapshots: string[];
  readonly toolCallIds: string[];
  claims: number;
}

function probeLane(hooks: LaneHooks = {}): LaneProbe {
  const snapshots: string[] = [];
  const toolCallIds: string[] = [];
  const lane: LaneProbe = {
    snapshots,
    toolCallIds,
    claims: 0,
    willServe: () => true,
    claim(): AgentAudioAnswer | null {
      lane.claims += 1;
      if (hooks.claim !== undefined) return hooks.claim(lane.claims);
      return audioAnswer('在的。');
    },
    discard(): void {},
    canSpeakBackground: () => true,
    enqueueSpeech: () => null,
    updateDynamicContext(snapshot): void {
      const index = snapshots.length;
      snapshots.push(snapshot);
      hooks.onSnapshot?.(snapshot, index);
    },
    sendFunctionCallOutput(callId): void {
      toolCallIds.push(callId);
    },
  };
  return lane;
}

interface FakeDsh {
  readonly agent: AgentProvider;
  announce(text: string, emotion?: string): void;
}

function fakeDsh(reply?: () => Promise<AgentReplyView>): FakeDsh {
  let announcer: AgentAnnouncer | null = null;
  const agent: AgentProvider = {
    name: 'dsh',
    sessionId: 'fixture-session',
    setAnnouncer(callback): void {
      announcer = callback;
    },
    reply(): Promise<AgentReplyView> {
      return reply?.() ?? new Promise<AgentReplyView>(() => {});
    },
  };
  return {
    agent,
    announce(text, emotion): void {
      assert.ok(announcer !== null, 'the orchestrator must subscribe to the agent announcer');
      announcer(text, emotion);
    },
  };
}

function makeHost(dsh: FakeDsh, lane: LiveAudioLane): LiveOrchestrator {
  const host = new LiveOrchestrator({ inner: dsh.agent, log: () => {} });
  host.attachAudioLane(lane);
  return host;
}

async function runTurn(host: LiveOrchestrator, no: number, text: string): Promise<EngineEvent[]> {
  const events: EngineEvent[] = [];
  for await (const event of host.toEngine().respond(turnOf(no, text), new AbortController().signal)) {
    events.push(event);
  }
  return events;
}

async function settle(turns = 3): Promise<void> {
  for (let i = 0; i < turns; i += 1) {
    await new Promise<void>((resolve) => setImmediate(resolve));
  }
}

function closeHost(host: LiveOrchestrator): void {
  host.dispose();
}

test('sync_omni_snapshot failure does not block the same batch report', async (t) => {
  const dsh = fakeDsh(async () => ({ text: '后台结论', speech: '后台结论' }));
  const failedSnapshots: string[] = [];
  const lane = probeLane({
    claim: () => audioAnswer('我查查。', {
      delegate: { reason: 'delegate', text: null },
    }),
    onSnapshot(snapshot) {
      if (snapshot.includes('状态=completed')) {
        failedSnapshots.push(snapshot);
        throw new Error('snapshot unavailable');
      }
    },
  });
  const host = makeHost(dsh, lane);
  t.after(() => closeHost(host));
  const reports: BackgroundTaskReport[] = [];
  host.setTaskReporter((report) => reports.push(report));

  await runTurn(host, 1, '帮我查天气');
  await settle(4);

  assert.equal(failedSnapshots.length, 1, 'the completed snapshot delivery must fail once');
  assert.equal(reports.length, 1, 'snapshot failure must not block deliver_report in the batch');
  assert.equal(reports[0]?.summary, '后台结论');
});

test('deliver_report retries once after callback failure without resending successful snapshots', async (t) => {
  const dsh = fakeDsh(async () => ({ text: '后台结论', speech: '后台结论' }));
  const lane = probeLane({
    claim: (index) => (index === 1
      ? audioAnswer('我查查。', { delegate: { reason: 'delegate', text: null } })
      : audioAnswer('在的。')),
  });
  const host = makeHost(dsh, lane);
  t.after(() => closeHost(host));
  const reports: BackgroundTaskReport[] = [];
  let failFirst = true;
  host.setTaskReporter((report) => {
    reports.push(report);
    if (failFirst) {
      failFirst = false;
      throw new Error('report unavailable');
    }
  });

  await runTurn(host, 1, '帮我查天气');
  await settle(4);
  assert.equal(reports.length, 1, 'the first report callback must be attempted');
  const first = reports[0];
  assert.ok(first !== undefined);

  await runTurn(host, 2, '在吗');
  await settle();
  assert.equal(reports.length, 2);
  assert.equal(reports[1]?.taskId, first.taskId);
  assert.equal(reports[1]?.summary, first.summary);
  assert.equal(new Set(lane.snapshots).size, lane.snapshots.length);

  await runTurn(host, 3, '嗯');
  await settle();
  assert.equal(reports.length, 2, 'a successfully delivered report must not repeat');
});

test('tool outputs deduplicate by callId while a new callId is delivered', async (t) => {
  const dsh = fakeDsh();
  const lane = probeLane({
    claim: (index) => {
      if (index === 1 || index === 2) {
        return audioAnswer('我查查。', {
          delegate: { reason: 'delegate', text: null },
          callId: 'call-same',
        });
      }
      if (index === 3) {
        return audioAnswer('我再查。', {
          delegate: { reason: 'delegate', text: null },
          callId: 'call-other',
        });
      }
      return audioAnswer('在的。');
    },
  });
  const host = makeHost(dsh, lane);
  t.after(() => closeHost(host));

  await runTurn(host, 1, '帮我查天气');
  assert.deepEqual(lane.toolCallIds, ['call-same']);

  await runTurn(host, 2, '帮我查天气');
  assert.deepEqual(lane.toolCallIds, ['call-same'], 'a repeated callId must not receive another output');

  await runTurn(host, 3, '帮我查路况');
  assert.deepEqual(lane.toolCallIds, ['call-same', 'call-other']);

  await runTurn(host, 4, '在吗');
  assert.deepEqual(lane.toolCallIds, ['call-same', 'call-other']);
});

test('lane replacement sends only the desired snapshot for the new generation', async (t) => {
  const dsh = fakeDsh();
  const first = probeLane({
    claim: (index) => (index === 1
      ? audioAnswer('我查查。', { delegate: { reason: 'delegate', text: null } })
      : audioAnswer('在的。')),
  });
  const host = makeHost(dsh, first);
  t.after(() => closeHost(host));

  await runTurn(host, 1, '帮我查天气');
  await settle(4);
  const oldSnapshot = first.snapshots.find((snapshot) => snapshot.includes('状态=running'));
  assert.ok(oldSnapshot !== undefined);

  const second = probeLane();
  host.attachAudioLane(second);
  assert.deepEqual(second.snapshots, [''], 'the replacement lane receives one empty current snapshot');
  assert.equal(second.snapshots.includes(oldSnapshot), false);

  await runTurn(host, 2, '在吗');
  await settle();
  assert.deepEqual(second.snapshots, [''], 'later turns must not replay old-generation desired state');
});
