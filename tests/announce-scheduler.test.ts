/**
 * `AnnounceScheduler` 独立单元测试（切片 3 · S2）。
 *
 * 直接测从 `DialogRuntime` 抽出来的播报调度器，**不构造 `DialogRuntime`**：
 * - 时间全部走 {@link VirtualClock}，没有真实 `sleep`；
 * - 开麦口用挂起 promise 精确卡在 `opening_mic`。
 *
 * 纪律：空数组断言一律用 `arr.length === 0` —— `@types/node` 会把
 * `assert.deepEqual(typedArr, [])` 的左值收窄成 `never[]`。
 */
import assert from 'node:assert/strict';
import { test } from 'node:test';

import {
  ANNOUNCE_QUIET_MS,
  PRESENCE_GRACE_MS,
  AnnounceFsm,
  AnnounceScheduler,
  canTransitionAnnouncePhase,
  type AnnounceItem,
  type AnnounceMic,
} from '../src/app/announce-scheduler.ts';
import type { DeviceCall } from '../src/devices/primitives.ts';
import { VirtualClock } from '../src/pet/sim/clock.ts';

type SpeakOutcome = 'spoken' | 'defer' | 'fallback';

interface Deferred<T> {
  readonly promise: Promise<T>;
  readonly resolve: (value: T) => void;
}

function deferred<T>(): Deferred<T> {
  let resolve: (value: T) => void = () => { throw new Error('deferred 尚未挂上'); };
  const promise = new Promise<T>((done) => { resolve = done; });
  return {
    promise,
    resolve: (value) => { resolve(value); },
  };
}

/** 虚拟时间推进：只触发到点的定时器，不产生真实等待。 */
async function advance(clock: VirtualClock, ms: number): Promise<void> {
  await clock.runUntil(clock.now() + ms);
}

interface RigOptions {
  /** 设备是否声明 `presence` 能力；默认不声明（佩戴门控直通）。 */
  readonly presence?: boolean;
  /** `isWearing()` 的初值；默认 `true`。 */
  readonly wearing?: boolean | null;
  /** 是否提供 `announceMic`（开麦窗口）。 */
  readonly mic?: boolean;
  readonly awaitMicOpen?: (timeoutMs: number) => Promise<boolean>;
  readonly speakAnnounce?: (item: AnnounceItem) => Promise<SpeakOutcome>;
  readonly allowTtsFallback?: boolean;
  readonly shouldSkipAnnounce?: (item: AnnounceItem) => boolean;
  readonly foregroundPhase?: () => string;
  readonly onAnnounceDropped?: (item: AnnounceItem) => void;
  /** 传 `null` 表示显式不挂 `onAnnounceFailed`（用于测 `onAnnounceError` 备用口）。 */
  readonly onAnnounceFailed?: ((item: AnnounceItem, error: Error) => void) | null;
  readonly onAnnounceError?: (item: AnnounceItem, error: Error) => void;
}

interface Rig {
  readonly clock: VirtualClock;
  readonly scheduler: AnnounceScheduler;
  readonly calls: DeviceCall[];
  readonly announces: Array<{ readonly pending: boolean; readonly spoken: boolean }>;
  readonly speakCalls: AnnounceItem[];
  readonly canned: Array<{ readonly text: string; readonly emotion?: string }>;
  readonly emitted: Array<{ readonly text: string; readonly emotion?: string }>;
  readonly drops: AnnounceItem[];
  readonly failed: Array<{ readonly item: AnnounceItem; readonly error: Error }>;
  readonly fallbacks: Array<{ readonly item: AnnounceItem; readonly interrupted: boolean }>;
  readonly setWearing: (value: boolean | null) => void;
  readonly listenStarts: () => number;
}

/**
 * 只装配调度器关心的口：时钟、佩戴、开麦、播报、结算。
 *
 * 默认 `foregroundPhase` 恒为 `listening`、`isWearing` 恒为 `true`，
 * 因此不声明 `presence` 的用例里没有任何门控干扰。
 */
function makeRig(options: RigOptions = {}): Rig {
  const clock = new VirtualClock();
  let wearing = options.wearing === undefined ? true : options.wearing;

  const calls: DeviceCall[] = [];
  const announces: Array<{ readonly pending: boolean; readonly spoken: boolean }> = [];
  const speakCalls: AnnounceItem[] = [];
  const canned: Array<{ readonly text: string; readonly emotion?: string }> = [];
  const emitted: Array<{ readonly text: string; readonly emotion?: string }> = [];
  const drops: AnnounceItem[] = [];
  const failed: Array<{ readonly item: AnnounceItem; readonly error: Error }> = [];
  const fallbacks: Array<{ readonly item: AnnounceItem; readonly interrupted: boolean }> = [];

  const mic: AnnounceMic | undefined = options.mic === true
    ? {
      listenStart: true,
      micOpenTimeoutMs: 1_500,
      listenMs: 3_000,
      call: (call) => {
        calls.push(call);
        return true;
      },
      awaitMicOpen: options.awaitMicOpen ?? (async () => true),
    }
    : undefined;

  const speakAnnounce = async (item: AnnounceItem): Promise<SpeakOutcome> => {
    speakCalls.push(item);
    if (options.speakAnnounce === undefined) {
      return 'spoken';
    }
    return options.speakAnnounce(item);
  };

  const scheduler = new AnnounceScheduler({
    clock,
    presence: options.presence ?? false,
    isWearing: () => wearing,
    ...(mic === undefined ? {} : { announceMic: mic }),
    onAnnounce: (pending, spoken) => { announces.push({ pending, spoken }); },
    foregroundPhase: options.foregroundPhase ?? (() => 'listening'),
    speakAnnounce,
    ...(options.allowTtsFallback === undefined
      ? {}
      : { allowTtsFallback: options.allowTtsFallback }),
    speakCanned: async (text, emotion) => {
      canned.push(emotion === undefined ? { text } : { text, emotion });
    },
    emitAnnounceText: (text, emotion) => {
      emitted.push(emotion === undefined ? { text } : { text, emotion });
    },
    ...(options.shouldSkipAnnounce === undefined
      ? {}
      : { shouldSkipAnnounce: options.shouldSkipAnnounce }),
    onAnnounceDropped: options.onAnnounceDropped ?? ((item) => { drops.push(item); }),
    ...(options.onAnnounceFailed === null
      ? {}
      : { onAnnounceFailed: options.onAnnounceFailed ?? ((item, error) => { failed.push({ item, error }); }) }),
    ...(options.onAnnounceError === undefined
      ? {}
      : { onAnnounceError: options.onAnnounceError }),
    onFallbackAnnounceSpoken: (item, interrupted) => { fallbacks.push({ item, interrupted }); },
    log: () => {},
  });

  return {
    clock,
    scheduler,
    calls,
    announces,
    speakCalls,
    canned,
    emitted,
    drops,
    failed,
    fallbacks,
    setWearing: (value) => { wearing = value; },
    listenStarts: () => calls.filter((call) => call.op === 'listen.start').length,
  };
}

// ---------------------------------------------------------------- S2.1 未佩戴暂缓

test(
  'S2.1 未佩戴暂缓：queue 保留、30 s 零开麦零空转；戴回立刻补播并清空',
  { timeout: 10_000 },
  async () => {
    const rig = makeRig({ presence: true, wearing: false, mic: true });
    try {
      rig.scheduler.enqueue({ speech: '任务完成', taskId: 's-1' });
      await advance(rig.clock, 0);

      assert.equal(rig.scheduler.phase, 'deferred', '明确摘下时相位应是 deferred');
      assert.equal(rig.scheduler.pendingCount, 1, '暂缓不能消费队列');
      assert.equal(rig.clock.pending, 0, '摘下暂缓期间不得留空转重试定时器');
      assert.equal(rig.listenStarts(), 0, '摘下时不得抢跑开麦');
      assert.equal(rig.speakCalls.length, 0, '摘下时不得出声');

      await advance(rig.clock, 30_000);

      assert.equal(rig.clock.now(), 30_000);
      assert.equal(rig.listenStarts(), 0, '30 s 后仍不得开麦');
      assert.equal(rig.speakCalls.length, 0, '30 s 后仍不得出声');
      assert.equal(rig.drops.length, 0, '暂缓不是用户清空，不得 dropped');
      assert.equal(rig.clock.pending, 0, '30 s 后仍不得有空转定时器');

      rig.setWearing(true);
      rig.scheduler.onPresenceChanged(true);
      await advance(rig.clock, 0);

      assert.equal(rig.listenStarts(), 1, '戴回后必须立刻发 listen.start');
      assert.deepEqual(
        rig.speakCalls.map((item) => item.taskId),
        ['s-1'],
        '戴回后队列条目应立刻补播',
      );
      assert.equal(rig.scheduler.phase, 'empty', '播完队列为空');
      assert.equal(rig.scheduler.pendingCount, 0);
      assert.equal(rig.clock.pending, 0);
    } finally {
      rig.scheduler.dispose();
    }
  },
);

// ---------------------------------------------------------------- S2.2 首帧静候窗

test(
  'S2.2a 首帧 200 ms 明确摘下：撤表暂缓，500 ms 与 10 s 都不播',
  { timeout: 10_000 },
  async () => {
    const rig = makeRig({ presence: true, wearing: null, mic: true });
    try {
      rig.scheduler.enqueue({ speech: '离线积压', taskId: 'g-false' });
      await advance(rig.clock, 0);

      assert.equal(rig.scheduler.phase, 'deferred', '首帧未知时应先静候');
      assert.equal(rig.scheduler.pendingCount, 1);
      assert.equal(rig.clock.pending, 1, '静候窗应挂一个定时器');
      assert.equal(rig.listenStarts(), 0);
      assert.equal(rig.speakCalls.length, 0);

      await advance(rig.clock, 200);
      rig.setWearing(false);
      rig.scheduler.onPresenceChanged(false);
      await advance(rig.clock, 0);

      assert.equal(rig.clock.now(), 200);
      assert.equal(rig.scheduler.phase, 'deferred', '明确摘下后继续保持暂缓');
      assert.equal(rig.clock.pending, 0, '摘下后必须撤掉静候窗定时器');

      await advance(rig.clock, PRESENCE_GRACE_MS - 200);
      assert.equal(rig.clock.now(), PRESENCE_GRACE_MS);
      assert.equal(rig.listenStarts(), 0, '满静候窗仍明确摘下，不得开麦');
      assert.equal(rig.speakCalls.length, 0, '满静候窗仍明确摘下，不得播报');

      await advance(rig.clock, 10_000 - PRESENCE_GRACE_MS);
      assert.equal(rig.clock.now(), 10_000);
      assert.equal(rig.listenStarts(), 0, '10 s 后仍明确摘下，不得开麦');
      assert.equal(rig.speakCalls.length, 0, '10 s 后仍明确摘下，不得播报');
      assert.equal(rig.clock.pending, 0, '暂缓期间不得空转');
    } finally {
      rig.scheduler.dispose();
    }
  },
);

test(
  'S2.2b 首帧 80 ms 明确戴着：立刻开麦播报，不等满 500 ms',
  { timeout: 10_000 },
  async () => {
    const rig = makeRig({ presence: true, wearing: null, mic: true });
    try {
      rig.scheduler.enqueue({ speech: '早到佩戴', taskId: 'g-true' });
      await advance(rig.clock, 0);
      assert.equal(rig.speakCalls.length, 0, 't = 0 不得抢跑');

      await advance(rig.clock, 80);
      rig.setWearing(true);
      rig.scheduler.onPresenceChanged(true);
      await advance(rig.clock, 0);

      assert.equal(rig.clock.now(), 80);
      assert.ok(rig.clock.now() < PRESENCE_GRACE_MS, '此时仍在静候窗内');
      assert.equal(rig.listenStarts(), 1, 'presence:true 到了就立刻开麦');
      assert.deepEqual(
        rig.speakCalls.map((item) => item.taskId),
        ['g-true'],
        'presence:true 到了就立刻补播，不必等满静候窗',
      );
      assert.equal(rig.scheduler.phase, 'empty');
      assert.equal(rig.clock.pending, 0);
    } finally {
      rig.scheduler.dispose();
    }
  },
);

test(
  'S2.2c 首帧到期未报：499 ms 不播，满 500 ms 按未知放行播报',
  { timeout: 10_000 },
  async () => {
    const rig = makeRig({ presence: true, wearing: null, mic: true });
    try {
      rig.scheduler.enqueue({ speech: '固件未报', taskId: 'g-silent' });
      await advance(rig.clock, 0);
      assert.equal(rig.clock.pending, 1, '应先挂上静候窗定时器');

      await advance(rig.clock, PRESENCE_GRACE_MS - 1);

      assert.equal(rig.clock.now(), PRESENCE_GRACE_MS - 1);
      assert.equal(rig.listenStarts(), 0, '499 ms 时不得抢跑开麦');
      assert.equal(rig.speakCalls.length, 0, '499 ms 时不得播报');

      await advance(rig.clock, 1);

      assert.equal(rig.clock.now(), PRESENCE_GRACE_MS);
      assert.equal(rig.listenStarts(), 1, '静候窗到期应按未知放行开麦');
      assert.deepEqual(
        rig.speakCalls.map((item) => item.taskId),
        ['g-silent'],
        '静候窗到期应按未知放行播报，不能永久卡死',
      );
      assert.equal(rig.scheduler.phase, 'empty');
      assert.equal(rig.clock.pending, 0);
    } finally {
      rig.scheduler.dispose();
    }
  },
);

// ---------------------------------------------------------------- S2.3 开麦窗口让路

test(
  'S2.3a 开麦等待中 partial：不阻断，麦开即播',
  { timeout: 10_000 },
  async () => {
    const gate = deferred<boolean>();
    let micAttempts = 0;
    const rig = makeRig({
      mic: true,
      awaitMicOpen: () => {
        micAttempts += 1;
        return micAttempts === 1 ? gate.promise : Promise.resolve(true);
      },
    });
    try {
      rig.scheduler.enqueue({ speech: '第一条汇报', taskId: 'partial-1' });
      await advance(rig.clock, 0);

      assert.equal(rig.scheduler.phase, 'opening_mic', '应停在开麦窗口');
      assert.equal(rig.listenStarts(), 1);
      assert.equal(rig.speakCalls.length, 0, '麦没开之前不得出声');

      // 真实开麦最长 1.5 s，partial 是在窗口中途到的；先让虚拟时间走一点。
      await advance(rig.clock, 100);
      assert.equal(rig.scheduler.phase, 'opening_mic');

      rig.scheduler.noteUserSpeech(false);
      gate.resolve(true);
      await advance(rig.clock, 0);

      assert.deepEqual(
        rig.speakCalls.map((item) => item.taskId),
        ['partial-1'],
        'partial 不是整句，不该把汇报推后',
      );
      assert.equal(rig.scheduler.phase, 'empty');
      assert.equal(rig.scheduler.pendingCount, 0);
      assert.equal(rig.drops.length, 0);
    } finally {
      gate.resolve(false);
      rig.scheduler.dispose();
    }
  },
);

test(
  'S2.3b 开麦等待中整句：让路排回队首，800 ms 安静后重试成功',
  { timeout: 10_000 },
  async () => {
    const gate = deferred<boolean>();
    let micAttempts = 0;
    const rig = makeRig({
      mic: true,
      awaitMicOpen: () => {
        micAttempts += 1;
        return micAttempts === 1 ? gate.promise : Promise.resolve(true);
      },
    });
    try {
      rig.scheduler.enqueue({ speech: '整句让路', taskId: 'sentence-1' });
      await advance(rig.clock, 0);
      assert.equal(rig.scheduler.phase, 'opening_mic');

      // 让整句发生在开麦 `mark` 之后：同一毫秒到达时旧判据（<= mark）会放行。
      await advance(rig.clock, 100);
      assert.equal(rig.clock.now(), 100);
      assert.equal(rig.scheduler.phase, 'opening_mic');

      rig.scheduler.noteUserSpeech(true);
      gate.resolve(true);
      await advance(rig.clock, 0);

      assert.equal(rig.clock.now(), 100);
      assert.equal(rig.speakCalls.length, 0, '用户已说完整一句，不得压过去');
      assert.equal(rig.scheduler.pendingCount, 1, '条目必须排回队首，不能丢');
      assert.equal(rig.scheduler.phase, 'deferred');
      assert.equal(rig.clock.pending, 1, '应排一个安静窗重试');
      assert.equal(rig.drops.length, 0);

      await advance(rig.clock, ANNOUNCE_QUIET_MS - 1);
      assert.equal(rig.clock.now(), 100 + ANNOUNCE_QUIET_MS - 1);
      assert.equal(rig.speakCalls.length, 0, `安静窗未满 ${ANNOUNCE_QUIET_MS} ms 不得重试`);

      await advance(rig.clock, 1);
      assert.equal(rig.clock.now(), 100 + ANNOUNCE_QUIET_MS);
      assert.deepEqual(
        rig.speakCalls.map((item) => item.taskId),
        ['sentence-1'],
        '安静窗满后应重试同一条并成功播报',
      );
      assert.equal(rig.scheduler.phase, 'empty');
      assert.equal(rig.scheduler.pendingCount, 0);
      assert.equal(rig.clock.pending, 0);
    } finally {
      gate.resolve(false);
      rig.scheduler.dispose();
    }
  },
);

// ---------------------------------------------------------------- S2.4 播报失败退避

test(
  'S2.4 speakAnnounce 抛错：恰好 1 次 onAnnounceFailed、不 dropped，799 ms 不重试，800 ms 成功',
  { timeout: 10_000 },
  async () => {
    const boom = new Error('tts 挂了');
    let attempts = 0;
    const rig = makeRig({
      speakAnnounce: async () => {
        attempts += 1;
        if (attempts === 1) {
          throw boom;
        }
        return 'spoken';
      },
    });
    const item: AnnounceItem = { speech: '失败重试', taskId: 'retry-1' };
    try {
      rig.scheduler.enqueue(item);
      await advance(rig.clock, 0);

      assert.equal(attempts, 1);
      assert.equal(rig.failed.length, 1, '抛错应触发恰好 1 次 onAnnounceFailed');
      assert.equal(rig.failed[0]?.item, item);
      assert.equal(rig.failed[0]?.error, boom);
      assert.equal(rig.drops.length, 0, '抛错不是用户清空，不得 dropped');
      assert.equal(rig.scheduler.pendingCount, 1, '失败条目必须留在队列里');
      assert.equal(rig.scheduler.phase, 'deferred');
      assert.equal(rig.clock.pending, 1, '失败后应排一个退避重试');

      await advance(rig.clock, ANNOUNCE_QUIET_MS - 1);
      assert.equal(attempts, 1, `退避未满 ${ANNOUNCE_QUIET_MS} ms 不得重试`);

      await advance(rig.clock, 1);
      assert.equal(attempts, 2, '退避满后应重试同一条');
      assert.equal(rig.failed.length, 1, '成功那次不得再报失败');
      assert.equal(rig.drops.length, 0);
      assert.equal(rig.scheduler.phase, 'empty');
      assert.equal(rig.scheduler.pendingCount, 0);
      assert.equal(rig.clock.pending, 0);
    } finally {
      rig.scheduler.dispose();
    }
  },
);

// ---------------------------------------------------------------- S2.5 三种清场语义

test(
  'S2.5a clear()：排队条立刻 dropped，挂起开麦条随后补 1 次，共 2 次且不复活',
  { timeout: 10_000 },
  async () => {
    const gate = deferred<boolean>();
    const rig = makeRig({ mic: true, awaitMicOpen: () => gate.promise });
    try {
      const active: AnnounceItem = { speech: '活动条', taskId: 'clear-active' };
      const queued: AnnounceItem = { speech: '排队条', taskId: 'clear-queued' };
      rig.scheduler.enqueue(active);
      await advance(rig.clock, 0);
      assert.equal(rig.scheduler.phase, 'opening_mic');

      rig.scheduler.enqueue(queued);
      await advance(rig.clock, 0);
      assert.equal(rig.scheduler.pendingCount, 1);

      rig.scheduler.clear();

      assert.deepEqual(
        rig.drops.map((item) => item.taskId),
        ['clear-queued'],
        '排队条必须在 clear() 时立刻 dropped',
      );
      assert.equal(rig.scheduler.pendingCount, 0);

      gate.resolve(false);
      await advance(rig.clock, 0);

      assert.equal(rig.drops.length, 2, '从未出声的活动条结束后应恰好补 1 次 dropped');
      assert.deepEqual(
        rig.drops.map((item) => item.taskId).sort(),
        ['clear-active', 'clear-queued'],
        '两条各结算一次',
      );
      assert.equal(rig.speakCalls.length, 0, '清空后不得复活出声');
      assert.equal(rig.scheduler.phase, 'empty');
      assert.equal(rig.scheduler.pendingCount, 0);
      assert.equal(rig.clock.pending, 0);

      await advance(rig.clock, 10_000);
      assert.equal(rig.drops.length, 2, '不得重复结算 dropped');
      assert.equal(rig.speakCalls.length, 0, '不得排回重试');
      assert.equal(rig.clock.pending, 0, '不得再留定时器');
    } finally {
      gate.resolve(false);
      rig.scheduler.dispose();
    }
  },
);

test(
  'S2.5b drainUnsent()：按序取回开麦条与排队条，跳过 shouldSkip，0 dropped 且不复活',
  { timeout: 10_000 },
  async () => {
    const gate = deferred<boolean>();
    const rig = makeRig({
      mic: true,
      awaitMicOpen: () => gate.promise,
      shouldSkipAnnounce: (item) => item.taskId === 'drain-skip',
    });
    try {
      const active: AnnounceItem = { speech: '开麦中', taskId: 'drain-active' };
      const queued: AnnounceItem = { speech: '排队中', taskId: 'drain-queued' };
      const skipped: AnnounceItem = { speech: '前台已代播', taskId: 'drain-skip' };

      rig.scheduler.enqueue(active);
      await advance(rig.clock, 0);
      assert.equal(rig.scheduler.phase, 'opening_mic');

      rig.scheduler.enqueue(queued);
      rig.scheduler.enqueue(skipped);
      await advance(rig.clock, 0);

      const drained = rig.scheduler.drainUnsent();

      assert.deepEqual(
        drained.map((item) => item.taskId),
        ['drain-active', 'drain-queued'],
        '按「开麦中 → 排队」返回，且不含 shouldSkip 命中项',
      );
      assert.equal(rig.drops.length, 0, 'drainUnsent 不是用户清空，不得 dropped');
      assert.equal(rig.scheduler.pendingCount, 0, '取出后内部队列应清空');
      assert.equal(rig.clock.pending, 0);

      gate.resolve(false);
      await advance(rig.clock, 0);

      assert.equal(rig.drops.length, 0, '被取出的活动条结束后也不得补 dropped');
      assert.equal(rig.speakCalls.length, 0, '被取出的条目不得复活出声');
      assert.equal(rig.scheduler.phase, 'empty');

      await advance(rig.clock, 10_000);
      assert.equal(rig.speakCalls.length, 0);
      assert.equal(rig.drops.length, 0);
      assert.equal(rig.clock.pending, 0, '不得再排任何重试定时器');
    } finally {
      gate.resolve(false);
      rig.scheduler.dispose();
    }
  },
);

test(
  'S2.5c dispose()：0 dropped、无重试定时器，挂起开麦条结束后不复活',
  { timeout: 10_000 },
  async () => {
    const gate = deferred<boolean>();
    const rig = makeRig({ mic: true, awaitMicOpen: () => gate.promise });
    try {
      const active: AnnounceItem = { speech: '活动条', taskId: 'dispose-active' };
      const queued: AnnounceItem = { speech: '排队条', taskId: 'dispose-queued' };
      rig.scheduler.enqueue(active);
      await advance(rig.clock, 0);
      assert.equal(rig.scheduler.phase, 'opening_mic');

      rig.scheduler.enqueue(queued);
      await advance(rig.clock, 0);
      assert.equal(rig.scheduler.pendingCount, 1);

      rig.scheduler.dispose();

      assert.equal(rig.drops.length, 0, '断连 dispose 不是用户清空');
      assert.equal(rig.clock.pending, 0, 'dispose 后不得留任何重试定时器');
      assert.equal(rig.scheduler.pendingCount, 0);

      gate.resolve(false);
      await advance(rig.clock, 0);

      assert.equal(rig.speakCalls.length, 0, '挂起的活动条不得复活');
      assert.equal(rig.drops.length, 0, '挂起的活动条也不得 dropped');
      assert.equal(rig.scheduler.phase, 'empty');
      assert.equal(rig.clock.pending, 0);

      await advance(rig.clock, 10_000);
      assert.equal(rig.speakCalls.length, 0);
      assert.equal(rig.drops.length, 0);
      assert.equal(rig.clock.pending, 0, 'dispose 后不得再排重试定时器');
    } finally {
      gate.resolve(false);
      rig.scheduler.dispose();
    }
  },
);

// ---------------------------------------------------------------- S2.6 verbatim 分支

test(
  'S2.6a Cascade（allowTtsFallback 默认）：verbatim 绕过 speakAnnounce，走 speakCanned 并回调 fallback',
  { timeout: 10_000 },
  async () => {
    const rig = makeRig();
    try {
      const item: AnnounceItem = {
        speech: '端口是 8080。',
        verbatim: true,
        emotion: 'calm',
        taskId: 'v-cascade',
      };
      rig.scheduler.enqueue(item);
      await advance(rig.clock, 0);

      assert.equal(rig.speakCalls.length, 0, 'Cascade 的 verbatim 不得交给 speakAnnounce');
      assert.equal(rig.canned.length, 1, '应直接调用 speakCanned');
      assert.equal(rig.canned[0]?.text, item.speech);
      assert.equal(rig.canned[0]?.emotion, 'calm');
      assert.equal(rig.emitted.length, 0);
      assert.equal(rig.fallbacks.length, 1);
      assert.equal(rig.fallbacks[0]?.item, item);
      assert.equal(rig.fallbacks[0]?.interrupted, false);
      assert.equal(rig.scheduler.phase, 'empty');
      assert.equal(rig.scheduler.pendingCount, 0);
    } finally {
      rig.scheduler.dispose();
    }
  },
);

test(
  'S2.6b Pure Live（allowTtsFallback=false）：verbatim 仍走 speakAnnounce；fallback 时 emitAnnounceText 且 interrupted=true',
  { timeout: 10_000 },
  async () => {
    const rig = makeRig({
      allowTtsFallback: false,
      speakAnnounce: async () => 'fallback',
    });
    try {
      const item: AnnounceItem = {
        speech: '断线结果',
        verbatim: true,
        emotion: 'happy',
        taskId: 'v-live',
      };
      rig.scheduler.enqueue(item);
      await advance(rig.clock, 0);

      assert.deepEqual(
        rig.speakCalls.map((entry) => entry.taskId),
        ['v-live'],
        'Pure Live 的 verbatim 仍必须进入 speakAnnounce',
      );
      assert.equal(rig.canned.length, 0, 'Pure Live 不得恢复外部 TTS');
      assert.equal(rig.emitted.length, 1, 'fallback 应改走 emitAnnounceText');
      assert.equal(rig.emitted[0]?.text, item.speech);
      assert.equal(rig.emitted[0]?.emotion, 'happy');
      assert.equal(rig.fallbacks.length, 1);
      assert.equal(rig.fallbacks[0]?.item, item);
      assert.equal(rig.fallbacks[0]?.interrupted, true);
      assert.equal(rig.scheduler.phase, 'empty');
      assert.equal(rig.scheduler.pendingCount, 0);
    } finally {
      rig.scheduler.dispose();
    }
  },
);

// ---------------------------------------------------------------- S2.7 审计回归守护

test(
  'S2.7a dispose 后迟到 enqueue / clear / drainUnsent 均为无操作且不误结算 dropped',
  { timeout: 10_000 },
  async () => {
    const gate = deferred<boolean>();
    const rig = makeRig({
      mic: true,
      awaitMicOpen: () => gate.promise,
    });
    try {
      rig.scheduler.enqueue({ speech: '断连前开麦条', taskId: 'pre-dispose' });
      await advance(rig.clock, 0);
      assert.equal(rig.scheduler.phase, 'opening_mic');

      rig.scheduler.dispose();
      // 销毁后再来 clear，绝不能把刚才正在开麦的条目误判为用户主动 dropped。
      rig.scheduler.clear();
      gate.resolve(true);
      await advance(rig.clock, 0);

      assert.equal(rig.drops.length, 0, 'dispose 后的迟到 clear 不得触发 dropped');
      assert.equal(rig.scheduler.phase, 'empty');
      assert.equal(rig.scheduler.pendingCount, 0);

      const announcesBefore = rig.announces.length;
      rig.scheduler.enqueue({ speech: '断连后迟到条目', taskId: 'post-dispose' });
      await advance(rig.clock, 1_000);

      assert.equal(rig.scheduler.phase, 'empty', 'dispose 后 enqueue 不得把相位改回 queued');
      assert.equal(rig.scheduler.pendingCount, 0, 'dispose 后 enqueue 不得积压条目');
      assert.equal(rig.announces.length, announcesBefore, 'dispose 后不得再发 onAnnounce');
      assert.equal(rig.scheduler.drainUnsent().length, 0);
      assert.equal(rig.clock.pending, 0);
    } finally {
      gate.resolve(false);
      rig.scheduler.dispose();
    }
  },
);

test(
  'S2.7b 未佩戴 / 首帧静候窗内 enqueue 不抢发 onAnnounce(true, false)，戴回后才通知并播报',
  { timeout: 10_000 },
  async () => {
    // 1. 明确未佩戴：入队不触发 onAnnounce(true, false)
    const offRig = makeRig({ presence: true, wearing: false, mic: true });
    try {
      offRig.scheduler.enqueue({ speech: '摘下时到达', taskId: 'off-1' });
      await advance(offRig.clock, 5_000);
      assert.equal(offRig.scheduler.phase, 'deferred');
      assert.equal(offRig.announces.length, 0, '未佩戴时入队不得抢发 onAnnounce 让宠物让位');

      offRig.setWearing(true);
      offRig.scheduler.onPresenceChanged(true);
      await advance(offRig.clock, 0);

      assert.deepEqual(offRig.announces, [
        { pending: true, spoken: false },
        { pending: false, spoken: true },
      ]);
      assert.equal(offRig.scheduler.phase, 'empty');
    } finally {
      offRig.scheduler.dispose();
    }

    // 2. 首帧未知（500 ms 静候窗）：静候期内不抢发 onAnnounce(true, false)
    const graceRig = makeRig({ presence: true, wearing: null, mic: true });
    try {
      graceRig.scheduler.enqueue({ speech: '静候期到达', taskId: 'grace-1' });
      await advance(graceRig.clock, PRESENCE_GRACE_MS - 1);
      assert.equal(graceRig.scheduler.phase, 'deferred');
      assert.equal(graceRig.announces.length, 0, '首帧静候期内不得抢发 onAnnounce');

      await advance(graceRig.clock, 1);
      assert.deepEqual(graceRig.announces, [
        { pending: true, spoken: false },
        { pending: false, spoken: true },
      ]);
      assert.equal(graceRig.scheduler.phase, 'empty');
    } finally {
      graceRig.scheduler.dispose();
    }
  },
);

test(
  'S2.7c onAnnounceError 备用出口生效且回调抛错被隔离，不阻断队列结算或退避重试',
  { timeout: 10_000 },
  async () => {
    let attempts = 0;
    const errors: string[] = [];
    const droppedSeen: string[] = [];
    const rig = makeRig({
      onAnnounceFailed: null,
      onAnnounceError: (item, error) => {
        errors.push(`${item.taskId}:${error.message}`);
        throw new Error('error callback boom');
      },
      speakAnnounce: async () => {
        attempts += 1;
        if (attempts === 1) {
          throw new Error('upstream glitch');
        }
        return 'spoken';
      },
    });
    try {
      rig.scheduler.enqueue({ speech: '先失败后成功', taskId: 'err-1' });
      await advance(rig.clock, 0);

      assert.deepEqual(errors, ['err-1:upstream glitch']);
      assert.equal(rig.scheduler.pendingCount, 1, '错误回调自身抛错不得导致条目丢失');
      assert.equal(rig.scheduler.phase, 'deferred', '错误回调抛错后仍应进入退避等待');
      assert.equal(rig.clock.pending, 1, '错误回调抛错不得吞掉退避重试定时器');

      await advance(rig.clock, ANNOUNCE_QUIET_MS);
      assert.equal(attempts, 2, '退避期满后应正常重播');
      assert.equal(rig.scheduler.phase, 'empty');

      const dropRig = makeRig({
        presence: true,
        wearing: false,
        onAnnounceDropped: (item) => {
          droppedSeen.push(item.taskId ?? '');
          throw new Error('drop callback boom');
        },
      });
      try {
        dropRig.scheduler.enqueue({ speech: '条 1', taskId: 'd-1' });
        dropRig.scheduler.enqueue({ speech: '条 2', taskId: 'd-2' });
        dropRig.scheduler.clear();
        assert.deepEqual(droppedSeen, ['d-1', 'd-2'], '前一条回调抛错不得阻断后一条结算');
        assert.equal(dropRig.scheduler.phase, 'empty');
      } finally {
        dropRig.scheduler.dispose();
      }
    } finally {
      rig.scheduler.dispose();
    }
  },
);

test(
  'S2.7d AnnounceFsm：禁止 empty 直跳开麦/出声，dispose 幂等且 (disposed, empty) 吸收',
  () => {
    assert.equal(canTransitionAnnouncePhase('empty', 'opening_mic'), false);
    assert.equal(canTransitionAnnouncePhase('empty', 'speaking'), false);
    assert.equal(canTransitionAnnouncePhase('empty', 'empty'), false);

    const fsm = new AnnounceFsm();
    assert.equal(fsm.enter('opening_mic'), false);
    assert.equal(fsm.enter('speaking'), false);
    assert.equal(fsm.phase, 'empty');

    assert.equal(fsm.enter('queued'), true);
    fsm.dispose();
    const genAfterFirstDispose = fsm.generation;
    fsm.dispose();
    assert.equal(fsm.generation, genAfterFirstDispose, '重复 dispose 必须幂等');

    assert.equal(fsm.enter('empty'), true, '销毁后允许向 empty 收敛');
    assert.equal(fsm.enter('queued'), false, '吸收态不得再回 queued');
    assert.equal(fsm.enter('deferred'), false, '吸收态不得再回 deferred');
    fsm.beginClear();
    assert.equal(fsm.clearGeneration, 0, '销毁后 beginClear 必须吸收，不得递增 clearGeneration');
  },
);

test(
  'S0.5a speakAnnounce 在 800ms 静默窗内返回 fallback 必须让路排回队首，不得漏出降级文字或外部 TTS',
  { timeout: 10_000 },
  async () => {
    // 1. Pure Live（allowTtsFallback=false），复现 hold 解除后的 800ms 静默窗
    const livePending = deferred<SpeakOutcome>();
    let liveAttempts = 0;
    const liveRig = makeRig({
      allowTtsFallback: false,
      speakAnnounce: async () => {
        liveAttempts += 1;
        return liveAttempts === 1 ? livePending.promise : 'spoken';
      },
    });
    try {
      liveRig.scheduler.enqueue({ speech: '静默窗不得漏文字', taskId: 'quiet-live-1' });
      await advance(liveRig.clock, 0);
      assert.equal(liveAttempts, 1);

      liveRig.scheduler.setHold(true, 'pause');
      liveRig.scheduler.noteUserSpeech(true);
      liveRig.scheduler.setHold(false, 'next_utterance');
      // 此时处于 hold 解除后的 800ms 静默窗内，前台仍在 listening
      await advance(liveRig.clock, ANNOUNCE_QUIET_MS - 200);
      livePending.resolve('fallback');
      await advance(liveRig.clock, 0);

      assert.equal(liveRig.emitted.length, 0, '静默窗内 fallback 不得落字');
      assert.equal(liveRig.fallbacks.length, 0, '静默窗内 fallback 不得触发回退结算');
      assert.equal(liveRig.scheduler.pendingCount, 1, '条目应排回队首等待静默窗结束');
      assert.equal(liveRig.scheduler.phase, 'deferred');

      // 静默窗与退避期满后正常重试出声
      await advance(liveRig.clock, ANNOUNCE_QUIET_MS);
      assert.equal(liveAttempts, 2);
      assert.equal(liveRig.emitted.length, 0);
      assert.equal(liveRig.scheduler.phase, 'empty');
    } finally {
      liveRig.scheduler.dispose();
    }

    // 2. Cascade（allowTtsFallback=true），无 hold 仅在静默窗内返回 fallback 同样让路
    const cascadePending = deferred<SpeakOutcome>();
    let cascadeAttempts = 0;
    const cascadeRig = makeRig({
      allowTtsFallback: true,
      speakAnnounce: async () => {
        cascadeAttempts += 1;
        return cascadeAttempts === 1 ? cascadePending.promise : 'spoken';
      },
    });
    try {
      cascadeRig.scheduler.enqueue({ speech: '静默窗不得播外部 TTS', taskId: 'quiet-cascade-1' });
      await advance(cascadeRig.clock, 0);
      assert.equal(cascadeAttempts, 1);

      cascadeRig.scheduler.noteUserSpeech(false);
      await advance(cascadeRig.clock, 100);
      cascadePending.resolve('fallback');
      await advance(cascadeRig.clock, 0);

      assert.equal(cascadeRig.canned.length, 0, '静默窗内 fallback 不得硬开外部 TTS');
      assert.equal(cascadeRig.fallbacks.length, 0);
      assert.equal(cascadeRig.scheduler.pendingCount, 1);
      assert.equal(cascadeRig.scheduler.phase, 'deferred');

      await advance(cascadeRig.clock, ANNOUNCE_QUIET_MS);
      assert.equal(cascadeAttempts, 2);
      assert.equal(cascadeRig.canned.length, 0);
      assert.equal(cascadeRig.scheduler.phase, 'empty');
    } finally {
      cascadeRig.scheduler.dispose();
    }
  },
);

test(
  'S0.5b hold 拦截播报：条目不丢、不排空窗重试，解除 hold 后同一条立即续播',
  { timeout: 10_000 },
  async () => {
    // 1. `speakAnnounce` 挂起期间置 hold 并返回 defer：条目留在队首。
    //    前台正忙 / 用户刚说完都会排 800 ms 空窗重试；hold 只等解除，不排定时器。
    const pendingSpeak = deferred<SpeakOutcome>();
    let speakAttempts = 0;
    const deferRig = makeRig({
      speakAnnounce: async () => {
        speakAttempts += 1;
        return speakAttempts === 1 ? pendingSpeak.promise : 'spoken';
      },
    });
    try {
      deferRig.scheduler.enqueue({ speech: '暂停测试 1', taskId: 'hold-1' });
      await advance(deferRig.clock, 0);
      assert.equal(deferRig.scheduler.phase, 'speaking');
      assert.equal(speakAttempts, 1);

      deferRig.scheduler.setHold(true, 'pause');
      pendingSpeak.resolve('defer');
      await advance(deferRig.clock, 0);

      assert.equal(deferRig.scheduler.pendingCount, 1, '暂停不能让条目消失');
      assert.equal(deferRig.scheduler.phase, 'deferred');
      assert.equal(deferRig.clock.pending, 0, 'hold 拦截不排空窗重试');
      assert.equal(deferRig.drops.length, 0);

      await advance(deferRig.clock, ANNOUNCE_QUIET_MS * 2);
      assert.equal(speakAttempts, 1, '解除 hold 前不得自行重试');

      deferRig.scheduler.setHold(false, 'resume');
      await advance(deferRig.clock, 0);

      assert.equal(speakAttempts, 2, '解除 hold 后应立刻续播同一条');
      assert.deepEqual(
        deferRig.speakCalls.map((item) => item.taskId),
        ['hold-1', 'hold-1'],
        '两次尝试必须是同一条，不得重复入队',
      );
      assert.equal(deferRig.scheduler.phase, 'empty');
    } finally {
      deferRig.scheduler.dispose();
    }

    // 2. 开麦等待期间置 hold：麦开了也不出声，同样不排空窗重试；
    //    解除 hold 后重走开麦并成功播报。
    const micReady = deferred<boolean>();
    const micRig = makeRig({
      mic: true,
      awaitMicOpen: async () => micReady.promise,
    });
    try {
      micRig.scheduler.enqueue({ speech: '暂停测试 2', taskId: 'hold-2' });
      await advance(micRig.clock, 0);
      assert.equal(micRig.scheduler.phase, 'opening_mic');

      micRig.scheduler.setHold(true, 'pause');
      micReady.resolve(true);
      await advance(micRig.clock, 0);

      assert.equal(micRig.speakCalls.length, 0, 'hold 期间麦开了也不得出声');
      assert.equal(micRig.scheduler.pendingCount, 1, '条目必须留在队首');
      assert.equal(micRig.scheduler.phase, 'deferred');
      assert.equal(micRig.clock.pending, 0, '开麦期间 hold 也不排空窗重试');
      assert.equal(micRig.drops.length, 0);

      await advance(micRig.clock, ANNOUNCE_QUIET_MS * 2);
      assert.equal(micRig.speakCalls.length, 0, '解除 hold 前不得出声');

      micRig.scheduler.setHold(false, 'resume');
      await advance(micRig.clock, 0);

      assert.deepEqual(
        micRig.speakCalls.map((item) => item.taskId),
        ['hold-2'],
        '解除 hold 后应重走开麦并播报同一条',
      );
      assert.equal(micRig.scheduler.phase, 'empty');
    } finally {
      micRig.scheduler.dispose();
    }
  },
);
