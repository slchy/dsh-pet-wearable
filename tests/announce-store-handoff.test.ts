/**
 * 离线待补播的**交接**语义（Pure Live / VoiceConnection / AnnounceStore）。
 *
 * 现状是「read = 取走」：`drain()` 一读到文件就把文件删掉，连接层随后才
 * `enqueueAnnounce()`。读和入队之间只要进程退出（或入队抛错），那句汇报就永久丢了。
 * 写盘也一样：直接覆盖主文件，写到一半崩溃会留下半截 JSONL，旧队列一起报废。
 *
 * 这份测试钉住的最小 API / 行为契约（辅助函数兼容 `claim`/`drain` 与
 * `commit`/`ack` 两种叫法）：
 *
 * 0. 条目模型 `{ id, text, emotion?, taskId? }`；`push(text, emotion?, taskId?)`
 *    返回当前积压条数，写失败返回 0。
 * 1. **先写临时文件，再原子替换主文件**。任何一步失败（临时文件写不进去、
 *    rename 前崩溃）都返回 0，主文件逐字节保持原样。绝不允许直接覆盖主文件。
 * 2. **读取只是租约**：`claim()`（或非破坏性的 `drain()`）返回带 `id` 的条目，
 *    但不删除；同一进程重复读、进程重启后再读，拿到的条目和 `id` 必须相同。
 * 3. **成功交接才 commit**：`commit(ids)` 只删除这些 `id`；没 commit 的条目
 *    重启后仍可恢复；重复 commit 同一个 id 是幂等的。
 * 4. **id / taskId 幂等**：同一条后台任务（同一 `taskId`）重放不会变成两条；
 *    每个条目有稳定 `id`，供 commit 精确认领。
 * 5. **taskId / emotion 一路带到连接层**：Live 结算靠 `taskId` 认领
 *    （`shouldSkipBackgroundReport` / `announce.settled`），离线补播不能丢。
 * 6. **旧 JSONL 向前兼容**：没有 `id` / `taskId` 的老行仍能读，`emotion` 保留；
 *    `id` 由内容/位置稳定派生，重启不漂。
 * 7. **可选语义字段保真**：`push(text, emotion?, taskId?, extra?)` 第 4 参
 *    `extra?: AnnounceExtra` 可带 `verbatim?` / `needsConfirm?` / `query?`，条目在
 *    第 0 条的模型上追加这三个可选字段。1/2/3 参旧调用不变；`verbatim` 只在 `true`
 *    时落盘，`needsConfirm` / `query` 只收非空字符串，回灌与补播原样还原。
 *
 * 故障注入只替换测试进程里的 `node:fs` 写入函数，路径全部在临时目录；
 * 不读写真实 `~/.voice-agent/announce.jsonl`。
 */
import assert from 'node:assert/strict';
import { createRequire, syncBuiltinESMExports } from 'node:module';
import { tmpdir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { afterEach, beforeEach, test } from 'node:test';

import type { AnnounceItem } from '../src/app/dialog.ts';
import type { AnnounceStore as AnnounceStoreClass } from '../src/announce-store.ts';
import type { DeviceCapabilities } from '../src/devices/index.ts';
import type { PipelinePlan } from '../src/pipeline-mode.ts';
import type { AgentProvider, BackgroundTaskReport, TtsProvider } from '../src/providers.ts';
import type { Connection } from '../src/transport.ts';
import type { VoiceSessionOptions, VoiceService } from '../src/voice-session.ts';

const require = createRequire(import.meta.url);

/**
 * 用 CJS 句柄改 `node:fs` 的导出。
 *
 * 不能只在文件顶部 `import { writeFileSync } from 'node:fs'`：ESM 的内建模块
 * 命名导出不会因为改 CJS 属性就自动更新。所以这里先装包装，调用
 * `syncBuiltinESMExports()`，再动态 import 被测模块。
 */
const fsCjs = require('node:fs') as typeof import('node:fs');
const nativeWriteFileSync = fsCjs.writeFileSync;
const nativeRenameSync = fsCjs.renameSync;
const nativeRmSync = fsCjs.rmSync;

interface Faults {
  /** 返回 true = 这次已经处理（含抛错）；返回 false = 交回真实实现。 */
  write?: (path: string, data: string | Buffer) => boolean;
  rename?: (from: string, to: string) => boolean;
  remove?: (path: string) => boolean;
}

let faults: Faults = {};

const writeFileSyncWrapper = ((path: unknown, data: unknown, options?: unknown) => {
  if (faults.write?.(String(path), data as string | Buffer) === true) {
    return;
  }
  nativeWriteFileSync(path as never, data as never, options as never);
}) as typeof fsCjs.writeFileSync;

const renameSyncWrapper = ((from: unknown, to: unknown) => {
  if (faults.rename?.(String(from), String(to)) === true) {
    return;
  }
  nativeRenameSync(from as never, to as never);
}) as typeof fsCjs.renameSync;

const rmSyncWrapper = ((path: unknown, options?: unknown) => {
  if (faults.remove?.(String(path)) === true) {
    return;
  }
  nativeRmSync(path as never, options as never);
}) as typeof fsCjs.rmSync;

function installFaultWrappers(): void {
  fsCjs.writeFileSync = writeFileSyncWrapper;
  fsCjs.renameSync = renameSyncWrapper;
  fsCjs.rmSync = rmSyncWrapper;
  syncBuiltinESMExports();
}

function restoreNativeFs(): void {
  fsCjs.writeFileSync = nativeWriteFileSync;
  fsCjs.renameSync = nativeRenameSync;
  fsCjs.rmSync = nativeRmSync;
  syncBuiltinESMExports();
}

installFaultWrappers();
const { AnnounceStore } = await import('../src/announce-store.ts');

// 恢复 CJS 导出并同步：本文件后续动态 import 的模块（VoiceConnection 等）
// 拿到的是原生 fs，不会继承测试包装。
//
// 注意 `syncBuiltinESMExports()` 建立的是活绑定：这次同步也会把被测模块里的
// `writeFileSync` 指回原生实现。所以每个用例开始前要重新安装并同步一次
// （见下面的 beforeEach），否则故障注入会静默失效。
restoreNativeFs();

const { VoiceConnection } = await import('../src/voice-session.ts');
const { assembleStreamingAgent } = await import('../src/runtime/pipeline-assembly.ts');
const { cannedStt, silentTts } = await import('../src/providers.ts');
const { resolveDeviceLink } = await import('../src/devices/index.ts');

type Store = AnnounceStoreClass;

interface PendingEntry {
  readonly id: string;
  readonly text: string;
  readonly emotion?: string;
  readonly taskId?: string;
}

function resetFaults(): void {
  faults = {};
}

// `restoreNativeFs()` 在文件顶部把被测模块的 ESM 绑定同步回了原生 fs；每个用例
// 前重新安装一次，包装才会真正接到 AnnounceStore 的 write/rename 调用上。
beforeEach(() => {
  installFaultWrappers();
});

// 用例结束恢复原生 CJS 导出并再次同步，别把测试包装留给同进程后续动态模块。
afterEach(() => {
  resetFaults();
  restoreNativeFs();
});

function tempDir(prefix: string): string {
  return fsCjs.mkdtempSync(join(tmpdir(), prefix));
}

function queueFile(dir: string): string {
  return join(dir, 'announce.jsonl');
}

function writeQueue(file: string, lines: readonly unknown[]): void {
  fsCjs.mkdirSync(dirname(file), { recursive: true });
  fsCjs.writeFileSync(
    file,
    `${lines.map((line) => (typeof line === 'string' ? line : JSON.stringify(line))).join('\n')}\n`,
  );
}

function openStore(
  dir: string,
  options: { readonly maxItems?: number; readonly log?: (line: string) => void } = {},
): Store {
  const store = AnnounceStore.open({ file: queueFile(dir), ...options });
  assert.ok(store, '临时目录里的待补播队列应当能打开');
  return store;
}

function normalize(raw: unknown): PendingEntry {
  if (typeof raw === 'string') {
    return { id: '', text: raw };
  }
  const entry = raw as {
    readonly id?: unknown;
    readonly text?: unknown;
    readonly speech?: unknown;
    readonly emotion?: unknown;
    readonly taskId?: unknown;
  };
  return {
    id: typeof entry.id === 'string' ? entry.id : '',
    text: typeof entry.text === 'string'
      ? entry.text
      : typeof entry.speech === 'string' ? entry.speech : '',
    ...(typeof entry.emotion === 'string' && entry.emotion !== ''
      ? { emotion: entry.emotion }
      : {}),
    ...(typeof entry.taskId === 'string' && entry.taskId !== ''
      ? { taskId: entry.taskId }
      : {}),
  };
}

/**
 * 读取待交接条目。
 *
 * 优先 `claim()`；没有这个新口时退回当前 `drain()` —— 这样当前实现会以
 * 「读后就删、条目没有 id」的行为失败，而不是在 TypeError 上失败。
 */
function claim(store: Store): PendingEntry[] {
  const port = store as unknown as {
    claim?: () => readonly unknown[];
    drain?: () => readonly unknown[];
  };
  const raw = typeof port.claim === 'function' ? port.claim() : port.drain?.() ?? [];
  return [...raw].map(normalize);
}

/** 成功交接之后按 id 提交。没有 commit/ack 的当前实现是 no-op（正是 RED 的一部分）。 */
function commit(store: Store, ids: readonly string[]): void {
  const port = store as unknown as {
    commit?: (ids: readonly string[]) => void;
    ack?: (ids: readonly string[]) => void;
  };
  if (typeof port.commit === 'function') {
    port.commit(ids);
    return;
  }
  port.ack?.(ids);
}

function pushReport(
  store: Store,
  text: string,
  emotion?: string,
  taskId?: string,
): number {
  const port = store as unknown as {
    push: (text: string, emotion?: string, taskId?: string) => number;
  };
  return port.push(text, emotion, taskId);
}

function samePath(a: string, b: string): boolean {
  return resolve(a) === resolve(b);
}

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

// ---------------------------------------------------------------- 故障注入自检

test('故障注入自检：AnnounceStore 的写入进入包装，rename 包装已接到 ESM', async () => {
  const dir = tempDir('announce-handoff-probe-');
  const writes: string[] = [];
  const renames: string[] = [];
  try {
    const file = queueFile(dir);
    const store = openStore(dir);

    // 只观察、不改变行为：确认 push 的 writeFileSync 真的走了测试包装。
    faults.write = (path) => {
      writes.push(path);
      return false;
    };
    try {
      pushReport(store, '自检：这次写入必须经过包装');
    } finally {
      resetFaults();
    }

    assert.ok(writes.length >= 1, 'AnnounceStore.push 必须调用被包装的 writeFileSync');
    assert.equal(
      writes.every((path) => dirname(resolve(path)) === resolve(dir)),
      true,
      `写入路径应落在临时队列目录内，实际：${writes.join(', ')}`,
    );

    const esmFs = await import('node:fs');
    assert.equal(esmFs.writeFileSync, fsCjs.writeFileSync,
      'syncBuiltinESMExports 后 writeFileSync 的 ESM 绑定必须是包装');
    assert.equal(esmFs.renameSync, fsCjs.renameSync,
      'syncBuiltinESMExports 后 renameSync 的 ESM 绑定必须是包装');

    // 证据边界：当前实现只有直接 writeFileSync，没有 rename 调用点，新 API
    // （临时文件 + 原子 rename）也还没实现，所以不能声称「AnnounceStore 已经
    // 触发过 rename」。这里直接经 ESM 调用一次，证明包装已接到同名导出上；
    // 等实现改用临时文件 + rename 时，同一包装就会收到调用。
    faults.rename = (from) => {
      renames.push(from);
      return false;
    };
    const from = join(dir, 'probe-from.txt');
    const to = join(dir, 'probe-to.txt');
    fsCjs.writeFileSync(from, 'probe');
    try {
      esmFs.renameSync(from, to);
    } finally {
      resetFaults();
    }
    assert.equal(renames.length, 1, 'ESM 侧调用 renameSync 必须进入测试包装');
    assert.equal(resolve(renames[0]!), resolve(from));
  } finally {
    resetFaults();
    fsCjs.rmSync(dir, { recursive: true, force: true });
  }
});

// ---------------------------------------------------------------- 写盘 / 崩溃

test('临时文件写失败：旧主文件逐字节不变，push 返回 0', () => {
  const dir = tempDir('announce-handoff-write-');
  try {
    const file = queueFile(dir);
    writeQueue(file, [
      { id: 'old-1', t: 1, text: '旧的一条', emotion: 'calm', taskId: 'bg-old-1' },
      { id: 'old-2', t: 2, text: '旧的第二条' },
    ]);
    const store = openStore(dir);
    const before = fsCjs.readFileSync(file);

    faults.write = (path) => {
      // 任何「不是主文件」的写入都视为临时文件写入失败。当前实现直接写主文件，
      // 会绕过这个故障并覆盖旧队列 —— 正是要抓的坏行为。
      if (!samePath(path, file)) {
        throw new Error('injected: temporary file write failed');
      }
      return false;
    };
    try {
      assert.equal(pushReport(store, '不该落盘的一条', 'happy', 'bg-new'), 0,
        '写失败不能虚报积压');
    } finally {
      resetFaults();
    }

    assert.deepEqual(fsCjs.readFileSync(file), before, '旧主文件一个字节都不该变');
    assert.equal(store.size, 2, '内存读数也必须仍然只有旧两条');
    assert.deepEqual(claim(store).map((entry) => entry.text), ['旧的一条', '旧的第二条']);
  } finally {
    resetFaults();
    fsCjs.rmSync(dir, { recursive: true, force: true });
  }
});

test('临时文件写完、rename 前崩溃：旧主文件仍是完整 JSONL', () => {
  const dir = tempDir('announce-handoff-rename-');
  try {
    const file = queueFile(dir);
    writeQueue(file, [
      { id: 'keep-1', t: 1, text: '应该保留的一条' },
    ]);
    const store = openStore(dir);
    const before = fsCjs.readFileSync(file);

    faults.rename = () => {
      throw new Error('injected: crash before atomic rename');
    };
    try {
      assert.equal(pushReport(store, 'rename 前崩溃的一条'), 0,
        '提交点之前的崩溃必须回滚这次 push');
    } finally {
      resetFaults();
    }

    assert.deepEqual(fsCjs.readFileSync(file), before, '主文件不能被半截覆盖');
    const reopened = openStore(dir);
    assert.deepEqual(claim(reopened).map((entry) => entry.id), ['keep-1'],
      '崩溃后重启仍要读到崩溃前的完整队列');
  } finally {
    resetFaults();
    fsCjs.rmSync(dir, { recursive: true, force: true });
  }
});

// ---------------------------------------------------------------- 读取 → commit

test('读取只是租约：重复读、重启后再读都拿到同一批 id', () => {
  const dir = tempDir('announce-handoff-claim-');
  try {
    writeQueue(queueFile(dir), [
      { id: 'entry-a', t: 1, text: '第一条', emotion: 'happy', taskId: 'bg-a' },
      { id: 'entry-b', t: 2, text: '第二条' },
    ]);
    const store = openStore(dir);

    const first = claim(store);
    assert.deepEqual(first.map((entry) => entry.id), ['entry-a', 'entry-b']);
    assert.deepEqual(first.map((entry) => entry.text), ['第一条', '第二条']);
    assert.equal(first[0]?.emotion, 'happy');
    assert.equal(first[0]?.taskId, 'bg-a');

    assert.deepEqual(
      claim(store).map((entry) => entry.id),
      ['entry-a', 'entry-b'],
      '同一进程重复读取不能把条目吞掉，也不能换 id',
    );

    // 进程重启：不 commit 直接换一个实例
    const reopened = openStore(dir);
    assert.deepEqual(
      claim(reopened).map((entry) => entry.id),
      ['entry-a', 'entry-b'],
      '读取后、成功交接前重启，条目必须还能恢复',
    );
    assert.deepEqual(
      claim(reopened).map((entry) => entry.text),
      ['第一条', '第二条'],
    );
  } finally {
    fsCjs.rmSync(dir, { recursive: true, force: true });
  }
});

test('成功交接才 commit：只删已提交的 id，未提交的跨重启保留，重复 commit 幂等', () => {
  const dir = tempDir('announce-handoff-commit-');
  try {
    writeQueue(queueFile(dir), [
      { id: 'entry-a', t: 1, text: '第一条' },
      { id: 'entry-b', t: 2, text: '第二条' },
      { id: 'entry-c', t: 3, text: '第三条' },
    ]);
    const store = openStore(dir);
    const claimed = claim(store);
    assert.deepEqual(claimed.map((entry) => entry.id), ['entry-a', 'entry-b', 'entry-c']);

    // 模拟只成功交接了 a / c；b 的 enqueue/play 没成功，不 commit
    commit(store, ['entry-a', 'entry-c']);

    const after = openStore(dir);
    assert.deepEqual(claim(after).map((entry) => entry.id), ['entry-b'],
      '只有 commit 过的条目才能消失');

    // id 幂等：已经删掉的再 commit 一次不能报错，也不能影响别的条目
    commit(after, ['entry-a', 'entry-a']);
    assert.deepEqual(claim(openStore(dir)).map((entry) => entry.id), ['entry-b']);

    // 最后一条交接成功
    commit(after, ['entry-b']);
    assert.deepEqual(claim(openStore(dir)), []);
  } finally {
    fsCjs.rmSync(dir, { recursive: true, force: true });
  }
});

test('commit 写盘失败：条目不能提前消失，重启后仍可重试', () => {
  const dir = tempDir('announce-handoff-commit-fail-');
  try {
    writeQueue(queueFile(dir), [
      { id: 'entry-a', t: 1, text: '第一条' },
      { id: 'entry-b', t: 2, text: '第二条' },
    ]);
    const store = openStore(dir);
    assert.deepEqual(claim(store).map((entry) => entry.id), ['entry-a', 'entry-b']);

    faults.write = () => {
      throw new Error('injected: commit rewrite failed');
    };
    try {
      // commit 允许抛错；但盘上的旧队列必须还在，不能被「先删后写」弄丢。
      try {
        commit(store, ['entry-a']);
      } catch {
        // 抛错是允许的，下面只看恢复性。
      }
    } finally {
      resetFaults();
    }

    assert.deepEqual(
      claim(openStore(dir)).map((entry) => entry.id),
      ['entry-a', 'entry-b'],
      'commit 没写成功就不能让条目消失',
    );
  } finally {
    resetFaults();
    fsCjs.rmSync(dir, { recursive: true, force: true });
  }
});

// ---------------------------------------------------------------- id / taskId / 旧格式

test('同一 taskId 重放幂等，emotion/taskId 跟着条目一起保留', () => {
  const dir = tempDir('announce-handoff-idem-');
  try {
    const store = openStore(dir);
    assert.equal(pushReport(store, '任务跑完了', 'happy', 'bg-42'), 1);
    assert.equal(pushReport(store, '任务跑完了', 'happy', 'bg-42'), 1,
      '同一个后台任务重放不能变成两条');

    const entries = claim(store);
    assert.equal(entries.length, 1);
    assert.equal(entries[0]?.taskId, 'bg-42');
    assert.equal(entries[0]?.emotion, 'happy');
    assert.ok((entries[0]?.id ?? '').length > 0, '每个条目都要有稳定 id');
  } finally {
    fsCjs.rmSync(dir, { recursive: true, force: true });
  }
});

test('旧 JSONL 没有 id/taskId：仍能读，emotion 保留，派生 id 跨重启稳定', () => {
  const dir = tempDir('announce-handoff-legacy-');
  try {
    const file = queueFile(dir);
    writeQueue(file, [
      { t: 1, text: '老格式的一条' },
      { t: 2, text: '老格式带情绪', emotion: 'worried' },
      'not-json',
    ]);

    const first = claim(openStore(dir));
    assert.deepEqual(first.map((entry) => entry.text), ['老格式的一条', '老格式带情绪']);
    assert.deepEqual(first.map((entry) => entry.emotion), [undefined, 'worried'],
      '旧行里的 emotion 必须保留');
    assert.equal(first.every((entry) => entry.taskId === undefined), true,
      '旧行没有 taskId，不能凭空造一个');

    const ids = first.map((entry) => entry.id);
    assert.equal(ids.every((id) => typeof id === 'string' && id.length > 0), true,
      '旧条目也要有可供 commit 的 id');
    assert.equal(new Set(ids).size, 2, '两条旧条目的 id 不能撞');

    assert.deepEqual(
      claim(openStore(dir)).map((entry) => entry.id),
      ids,
      '旧条目的派生 id 必须跨重启稳定，否则 commit 认不回来',
    );

    commit(openStore(dir), [ids[0]!]);
    assert.deepEqual(
      claim(openStore(dir)).map((entry) => entry.text),
      ['老格式带情绪'],
      '旧条目也走同一套按 id commit 的语义',
    );
  } finally {
    fsCjs.rmSync(dir, { recursive: true, force: true });
  }
});

// ---------------------------------------------------------------- 连接层 / Pure Live

function fakeConnection(): Connection {
  return {
    remote: 'test-device:1',
    isClosed: false,
    bind: () => {},
    sendAudio: () => {},
    sendControl: () => {},
    sendCall: () => {},
    sendWelcome: () => {},
    end: () => {},
  } as unknown as Connection;
}

function baseOptions(
  agent: AgentProvider,
  overrides: Partial<VoiceSessionOptions> = {},
): VoiceSessionOptions {
  return {
    port: 0,
    host: '127.0.0.1',
    ffmpegPath: 'ffmpeg',
    agent,
    stt: cannedStt(),
    tts: silentTts(24_000),
    gate: { thresholdDbfs: -40, holdMs: 200, prerollMs: 100 },
    playbackTailMs: 0,
    archiveDir: '',
    archiveMaxMb: 1,
    archiveKeep: 1,
    photoDir: '',
    controlPort: 0,
    photoTimeoutMs: 1_000,
    imageQuestion: '',
    ...overrides,
  };
}

function fakeService(): VoiceService {
  return {
    control: {
      port: 0,
      setHandlers: () => {},
      close: () => {},
    } as unknown as VoiceService['control'],
    activeSlot: { current: null },
  };
}

/** 把连接启动后的微任务/定时器批次放完（不含真实网络）。 */
async function settle(): Promise<void> {
  for (let i = 0; i < 5; i += 1) {
    await new Promise<void>((done) => { setImmediate(done); });
  }
}

test('VoiceConnection：claim → enqueue 保留 taskId/emotion → 成功后 commit', async () => {
  const calls: string[] = [];
  const spoken: AnnounceItem[] = [];
  let pending: PendingEntry[] = [
    { id: 'offline-1', text: '离线期间的汇报', emotion: 'happy', taskId: 'bg-offline' },
  ];
  const fakeStore = {
    get size() { return pending.length; },
    claim() {
      calls.push('claim');
      return [...pending];
    },
    /** 如果实现暂时还叫 drain，也必须是非破坏性的；删除只能发生在 commit。 */
    drain() {
      calls.push('drain');
      return [...pending];
    },
    commit(ids: readonly string[]) {
      calls.push(`commit:${ids.join(',')}`);
      pending = pending.filter((entry) => !ids.includes(entry.id));
    },
    push() {
      return pending.length;
    },
  } as unknown as Store;

  const agent: AgentProvider = {
    name: 'fake',
    reply: async () => ({ text: '嗯。', speech: '嗯。' }),
    setAnnouncer: () => {},
    setTaskReporter: () => {},
  };
  const options = baseOptions(agent, {
    announceStore: fakeStore,
    speakAnnounce: async (item: AnnounceItem) => {
      spoken.push(item);
      return 'spoken';
    },
  });

  const conn = new VoiceConnection(
    fakeConnection(),
    options,
    resolveDeviceLink({ proto: 2, deviceId: 'test-device', capabilities: CAPS }),
    fakeService(),
  );
  conn.start();
  await settle();

  assert.equal(spoken.length, 1, '离线条目应当被交接给对话层');
  assert.equal(spoken[0]?.speech, '离线期间的汇报');
  assert.equal(spoken[0]?.emotion, 'happy', '情绪不能在连接层丢掉');
  assert.equal(spoken[0]?.taskId, 'bg-offline',
    'taskId 要带进 AnnounceItem，Live 结算才知道这是哪条后台任务');
  assert.deepEqual(
    calls.filter((call) => call.startsWith('commit:')),
    ['commit:offline-1'],
    '成功入队之后必须按 id commit；没 commit 的条目下次重启还会重播',
  );
  assert.equal(pending.length, 0);
});

test('Pure Live 离线兜底：verbatim / emotion / taskId 一起落盘', () => {
  const pushes: Array<{ text: string; emotion?: string; taskId?: string }> = [];
  const fakeStore = {
    push(entryOrText: unknown, emotion?: string, taskId?: string) {
      if (typeof entryOrText === 'object' && entryOrText !== null) {
        const entry = entryOrText as {
          readonly text?: unknown;
          readonly speech?: unknown;
          readonly emotion?: unknown;
          readonly taskId?: unknown;
        };
        pushes.push({
          text: typeof entry.text === 'string'
            ? entry.text
            : typeof entry.speech === 'string' ? entry.speech : '',
          ...(typeof entry.emotion === 'string' ? { emotion: entry.emotion } : {}),
          ...(typeof entry.taskId === 'string' ? { taskId: entry.taskId } : {}),
        });
        return pushes.length;
      }
      pushes.push({
        text: String(entryOrText),
        ...(emotion === undefined ? {} : { emotion }),
        ...(taskId === undefined ? {} : { taskId }),
      });
      return pushes.length;
    },
  } as unknown as Store;

  const plan: PipelinePlan = {
    mode: 'live',
    useOmniPlayback: true,
    useOmniProbeOnly: false,
    useCascadeFastLane: false,
    cascadeKey: '',
    explicit: true,
    notes: [],
  };
  const tts: TtsProvider = {
    name: 'fake',
    sampleRate: 24_000,
    async* synthesize() { yield Buffer.alloc(2, 1); },
  };
  const dshAgent: AgentProvider = {
    name: 'fake-dsh',
    reply: async () => ({ text: '好。', speech: '好。' }),
    setAnnouncer: () => {},
    setTaskReporter: () => {},
  };
  const pipeline = assembleStreamingAgent({
    plan,
    env: {
      LIVE_API_KEY: 'test-key',
      LIVE_URL: 'wss://example.invalid/realtime',
      LIVE_DIALECT: 'dashscope',
      LIVE_MODEL: 'test-model',
    },
    dshAgent,
    tts,
    activity: { last: Date.now(), inflight: 0 },
    memory: () => '',
    taskStatus: () => '',
    audit: () => {},
    speculate: false,
    announceStore: fakeStore,
    log: () => {},
  });

  try {
    const report: BackgroundTaskReport = {
      taskId: 'bg-77',
      source: 'dsh_background',
      query: '端口是多少',
      summary: '查到了',
      verbatim: '端口是 8080',
      emotion: 'happy',
    };
    // 连接断开时装配层会把出口换回离线兜底；兜底就是 orchestrator 上那个
    // taskReporter 槽，这里直接调它，模拟总线完成后的 deliverReport。
    pipeline.agent.setTaskReporter?.(null);
    const reporter = pipeline.agent as unknown as {
      taskReporter?: ((value: BackgroundTaskReport) => void) | null;
    };
    assert.equal(typeof reporter.taskReporter, 'function',
      '断开后必须挂上离线兜底，不能把 taskReporter 留成 null');
    reporter.taskReporter?.(report);
    assert.equal(pushes.length, 1);
    assert.equal(pushes[0]?.text, '端口是 8080', 'verbatim 是精确播报的唯一来源');
    assert.equal(pushes[0]?.emotion, 'happy');
    assert.equal(pushes[0]?.taskId, 'bg-77',
      '离线兜底必须保留 taskId，否则 Live 结算认不回这条后台任务');
  } finally {
    pipeline.dispose();
  }
});