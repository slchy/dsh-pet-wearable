import assert from 'node:assert/strict';
import { spawn, spawnSync } from 'node:child_process';
import { EventEmitter, once } from 'node:events';
import {
  lstatSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, readlinkSync, rmSync,
  symlinkSync, writeFileSync,
} from 'node:fs';
import { hostname, tmpdir } from 'node:os';
import { join } from 'node:path';
import { test, type TestContext } from 'node:test';
import { fileURLToPath } from 'node:url';

import { FileBackgroundTaskLedgerV2, type LedgerV2Io } from '../src/background-task-ledger-v2.ts';
import { installShutdownSignalHandlers } from '../src/main.ts';

const CHILD_TIMEOUT_MS = 15_000;
const LOCAL_HOST = hostname();
const MAIN_URL = new URL('../src/main.ts', import.meta.url);
const LEDGER_URL = new URL('../src/background-task-ledger-v2.ts', import.meta.url);
const SIGNALS = ['SIGTERM', 'SIGINT'] as const;
type ShutdownSignal = typeof SIGNALS[number];

function startChild(args: string[], cwd: string, env?: NodeJS.ProcessEnv) {
  const child = spawn(process.execPath, args, { cwd, env, stdio: ['ignore', 'pipe', 'pipe', 'ipc'] });
  let output = '';
  assert.ok(child.stdout && child.stderr);
  child.stdout.setEncoding('utf8').on('data', (chunk: string) => { output += chunk; });
  child.stderr.setEncoding('utf8').on('data', (chunk: string) => { output += chunk; });
  child.on('error', (error) => { output += String(error); });

  const watchdog = setTimeout(() => child.kill('SIGKILL'), CHILD_TIMEOUT_MS);
  watchdog.unref();
  const closed = new Promise<{ code: number | null; signal: NodeJS.Signals | null }>((resolve) => {
    child.once('close', (code, signal) => {
      clearTimeout(watchdog);
      resolve({ code, signal });
    });
  });
  return {
    child,
    closed,
    output: () => output,
    async message(): Promise<unknown> {
      const pending = new AbortController();
      try {
        return await Promise.race([
          once(child, 'message', { signal: pending.signal }).then(([message]) => message as unknown),
          closed.then((status) => assert.fail('child closed before replying: ' + JSON.stringify(status) + '\n' + output)),
        ]);
      } finally {
        pending.abort();
      }
    },
    async stop() {
      if (child.pid !== undefined && child.exitCode === null && child.signalCode === null) {
        child.kill('SIGKILL');
      }
      await closed;
    },
  };
}

function scratch(t: TestContext) {
  const dir = mkdtempSync(join(tmpdir(), 'ledger-lock-signals-'));
  const file = join(dir, 'background-tasks.jsonl');
  const children: ReturnType<typeof startChild>[] = [];
  t.after(async () => {
    try {
      await Promise.all(children.map((child) => child.stop()));
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });
  return {
    dir,
    file,
    lock: file + '.lock',
    launch(args: string[], env?: NodeJS.ProcessEnv) {
      const child = startChild(args, dir, env);
      children.push(child);
      return child;
    },
  };
}

type Scratch = ReturnType<typeof scratch>;

function exitedPid(): number {
  const child = spawnSync(process.execPath, ['-e', 'process.exit(0)'], { timeout: CHILD_TIMEOUT_MS });
  assert.ifError(child.error);
  assert.equal(child.status, 0);
  assert.ok(child.pid > 0);
  assert.throws(() => process.kill(child.pid, 0), { code: 'ESRCH' });
  return child.pid;
}

function lockRecord(processEpoch: string, pid: number, host = LOCAL_HOST) {
  return { processEpoch, pid, hostname: host };
}

function writeStaleLock(s: Scratch) {
  const record = lockRecord('exited-owner', exitedPid());
  writeFileSync(s.lock, JSON.stringify(record));
  return record;
}

function lockIdentity(path: string) {
  const { dev, ino } = lstatSync(path, { bigint: true });
  return { dev, ino };
}

function assertNoArtifacts(s: Scratch): void {
  assert.deepEqual(readdirSync(s.dir).filter((name) => /\.(?:tmp|reclaim)-/u.test(name)), []);
}

function assertMissing(path: string): void {
  assert.throws(() => lstatSync(path), { code: 'ENOENT' });
}

function assertOpenRejected(s: Scratch, io?: LedgerV2Io): void {
  let opened: FileBackgroundTaskLedgerV2 | undefined;
  try {
    assert.throws(() => {
      opened = FileBackgroundTaskLedgerV2.open({ file: s.file, processEpoch: 'contender', io });
    });
  } finally {
    opened?.close();
  }
}

function assertFileLockPreserved(s: Scratch, io?: LedgerV2Io): void {
  const identity = lockIdentity(s.lock);
  const bytes = readFileSync(s.lock);
  assertOpenRejected(s, io);
  assert.deepEqual(lockIdentity(s.lock), identity);
  assert.deepEqual(readFileSync(s.lock), bytes);
  assertNoArtifacts(s);
}

function assertReclaimed(s: Scratch, log?: (line: string) => void): void {
  const ledger = FileBackgroundTaskLedgerV2.open({ file: s.file, processEpoch: 'new-owner', log });
  try {
    assert.deepEqual(JSON.parse(readFileSync(s.lock, 'utf8')), lockRecord('new-owner', process.pid));
    assertNoArtifacts(s);
  } finally {
    ledger.close();
  }
  assertMissing(s.lock);
  assertNoArtifacts(s);
}

test('S1 reclaims a same-host lock from a dead OS process and logs the recovery', (t) => {
  const s = scratch(t);
  writeStaleLock(s);
  const logs: string[] = [];
  assertReclaimed(s, (line) => logs.push(line));
  assert.match(logs.join('\n'), /stale|reclaim|recover|陈旧|回收/iu);
});

test('S1 reclaims a stale lock even when the recovery logger throws', (t) => {
  const s = scratch(t);
  writeStaleLock(s);
  let calls = 0;
  assertReclaimed(s, () => {
    calls += 1;
    throw new Error('fixture logger failure');
  });
  assert.ok(calls > 0);
});

test('S1 clears the inode-specific reclaim marker left by a dead reclaimer', (t) => {
  const s = scratch(t);
  writeStaleLock(s);
  const { dev, ino } = lockIdentity(s.lock);
  const marker = s.lock + '.reclaim-' + dev + '-' + ino;
  writeFileSync(marker, JSON.stringify(lockRecord('exited-reclaimer', exitedPid())));
  assertReclaimed(s);
  assertMissing(marker);
});

const LEDGER_WORKER = `
import { existsSync, writeFileSync } from 'node:fs';
import { FileBackgroundTaskLedgerV2 } from ${JSON.stringify(LEDGER_URL.href)};
const [file, processEpoch, stalePid, peerEpoch] = process.argv.slice(1);
const barrier = new Int32Array(new SharedArrayBuffer(4));

function isPidAlive(pid) {
  try {
    process.kill(pid, 0);
    return true;
  } catch (error) {
    if (error.code !== 'ESRCH') return true;
  }
  if (String(pid) === stalePid) {
    // Both contenders observe the same dead owner before either can reclaim its lock.
    writeFileSync(file + '.' + processEpoch + '.checked', '');
    const peer = file + '.' + peerEpoch + '.checked';
    const deadline = Date.now() + 5000;
    while (!existsSync(peer) && Date.now() < deadline) Atomics.wait(barrier, 0, 0, 10);
    if (!existsSync(peer)) throw new Error('peer did not reach the stale owner probe');
  }
  return false;
}

let ledger;
process.on('message', (command) => {
  if (command === 'open') {
    try {
      ledger = FileBackgroundTaskLedgerV2.open({
        file, processEpoch, ...(stalePid === undefined ? {} : { io: { isPidAlive } }),
      });
    } catch (error) {
      process.exitCode = 1;
      process.send({ rejected: String(error) }, () => process.disconnect());
      return;
    }
    process.send('locked');
  } else if (command === 'write') {
    ledger.create({ taskId: processEpoch, query: 'winner write', source: 'tool_call', silent: true });
    process.send('written');
  } else if (command === 'close') {
    ledger.close();
    process.disconnect();
  }
});
process.send('ready');
`;

function ledgerWorker(s: Scratch, epoch: string, race?: { stalePid: number; peerEpoch: string }) {
  const args = ['--input-type=module', '-e', LEDGER_WORKER, '--', s.file, epoch];
  if (race) args.push(String(race.stalePid), race.peerEpoch);
  return s.launch(args);
}

test('S1 concurrent reclaimers leave exactly one live writer and preserve its lock', async (t) => {
  const s = scratch(t);
  const stale = writeStaleLock(s);
  const epochs = ['reclaimer-a', 'reclaimer-b'] as const;
  const workers = [
    { epoch: epochs[0], ...ledgerWorker(s, epochs[0], { stalePid: stale.pid, peerEpoch: epochs[1] }) },
    { epoch: epochs[1], ...ledgerWorker(s, epochs[1], { stalePid: stale.pid, peerEpoch: epochs[0] }) },
  ];
  assert.deepEqual(await Promise.all(workers.map((worker) => worker.message())), ['ready', 'ready']);

  const outcomes = await Promise.all(workers.map(async (worker) => {
    const response = worker.message();
    worker.child.send('open');
    return { worker, result: await response };
  }));
  const winners = outcomes.filter(({ result }) => result === 'locked');
  assert.equal(winners.length, 1, JSON.stringify(outcomes.map(({ result }) => result)));
  const winner = winners[0]?.worker;
  const loser = outcomes.find(({ worker }) => worker !== winner);
  assert.ok(winner && loser);
  assert.ok(winner.child.pid !== undefined);
  const identity = lockIdentity(s.lock);
  const contents = readFileSync(s.lock, 'utf8');
  assert.deepEqual(JSON.parse(contents), lockRecord(winner.epoch, winner.child.pid));

  assert.ok(loser.result && typeof loser.result === 'object' && 'rejected' in loser.result);
  assert.match(String(loser.result.rejected), /lock/iu);
  assert.deepEqual(await loser.worker.closed, { code: 1, signal: null }, loser.worker.output());
  assertNoArtifacts(s);

  const written = winner.message();
  winner.child.send('write');
  assert.equal(await written, 'written');
  const rows = readFileSync(s.file, 'utf8').trimEnd().split('\n').map((line) => JSON.parse(line));
  assert.deepEqual(rows.filter((row) => row.type === 'task.created').map((row) => row.taskId), [winner.epoch]);
  assert.deepEqual(lockIdentity(s.lock), identity);
  assert.equal(readFileSync(s.lock, 'utf8'), contents);

  winner.child.send('close');
  assert.deepEqual(await winner.closed, { code: 0, signal: null }, winner.output());
  assertMissing(s.lock);
  assertNoArtifacts(s);
});

test('S2 refuses a second open by the same PID even when the probe says dead', (t) => {
  const s = scratch(t);
  const owner = FileBackgroundTaskLedgerV2.open({ file: s.file, processEpoch: 'same-pid-owner' });
  try {
    assert.deepEqual(JSON.parse(readFileSync(s.lock, 'utf8')), lockRecord('same-pid-owner', process.pid));
    assertFileLockPreserved(s, { isPidAlive: () => false });
  } finally {
    owner.close();
  }
  assertMissing(s.lock);
});

test('S2 preserves the lock when the liveness probe reports a live or inaccessible PID', (t) => {
  const s = scratch(t);
  writeStaleLock(s);
  assertFileLockPreserved(s, { isPidAlive: () => true });
});

test('S2 preserves a real live child lock using the default OS probe', async (t) => {
  const s = scratch(t);
  const holder = ledgerWorker(s, 'live-owner');
  assert.equal(await holder.message(), 'ready');
  const locked = holder.message();
  holder.child.send('open');
  assert.equal(await locked, 'locked');
  assert.ok(holder.child.pid !== undefined);
  assert.deepEqual(JSON.parse(readFileSync(s.lock, 'utf8')), lockRecord('live-owner', holder.child.pid));
  assertFileLockPreserved(s);

  holder.child.send('close');
  assert.deepEqual(await holder.closed, { code: 0, signal: null }, holder.output());
  assertMissing(s.lock);
});

test('S2 preserves a cross-host lock even when the probe says dead', (t) => {
  const s = scratch(t);
  const foreignHost = LOCAL_HOST === 'other-host-xyz' ? 'another-host-xyz' : 'other-host-xyz';
  writeFileSync(s.lock, JSON.stringify(lockRecord('foreign-owner', exitedPid(), foreignHost)));
  assertFileLockPreserved(s, { isPidAlive: () => false });
});

test('S2 preserves malformed or oversized regular lock files', async (t) => {
  const valid = lockRecord('invalid-record-fixture', exitedPid());
  const json = JSON.stringify(valid);
  const fixtures = [
    ['invalid JSON', '{'],
    ['missing processEpoch', JSON.stringify({ ...valid, processEpoch: undefined })],
    ['missing pid', JSON.stringify({ ...valid, pid: undefined })],
    ['missing hostname', JSON.stringify({ ...valid, hostname: undefined })],
    ['empty processEpoch', JSON.stringify({ ...valid, processEpoch: '' })],
    ['non-string processEpoch', JSON.stringify({ ...valid, processEpoch: 1 })],
    ['non-string hostname', JSON.stringify({ ...valid, hostname: 1 })],
    ['zero pid', JSON.stringify({ ...valid, pid: 0 })],
    ['negative pid', JSON.stringify({ ...valid, pid: -1 })],
    ['fractional pid', JSON.stringify({ ...valid, pid: 1.5 })],
    ['unsafe integer pid', JSON.stringify({ ...valid, pid: Number.MAX_SAFE_INTEGER + 1 })],
    ['non-numeric pid', JSON.stringify({ ...valid, pid: String(valid.pid) })],
    ['4097-byte valid JSON', json + ' '.repeat(4097 - Buffer.byteLength(json))],
  ] as const;
  for (const [name, bytes] of fixtures) {
    await t.test(name, (caseTest) => {
      const s = scratch(caseTest);
      writeFileSync(s.lock, bytes);
      assertFileLockPreserved(s, { isPidAlive: () => false });
    });
  }
});

test('S2 preserves a directory at the lock path', (t) => {
  const s = scratch(t);
  mkdirSync(s.lock);
  const entry = join(s.lock, 'owner-data');
  writeFileSync(entry, 'keep');
  const identity = lockIdentity(s.lock);
  assertOpenRejected(s, { isPidAlive: () => false });
  assert.ok(lstatSync(s.lock).isDirectory());
  assert.deepEqual(lockIdentity(s.lock), identity);
  assert.equal(readFileSync(entry, 'utf8'), 'keep');
  assertNoArtifacts(s);
});

test('S2 preserves a symbolic link at the lock path and its target', (t) => {
  const s = scratch(t);
  const target = join(s.dir, 'lock-target');
  writeFileSync(target, JSON.stringify(lockRecord('exited-target', exitedPid())));
  try {
    symlinkSync(target, s.lock, 'file');
  } catch (error) {
    const code = (error as NodeJS.ErrnoException).code;
    if (code !== undefined && ['EPERM', 'EACCES', 'ENOSYS', 'ENOTSUP', 'EOPNOTSUPP'].includes(code)) {
      t.skip('cannot create file symlinks on this filesystem');
      return;
    }
    throw error;
  }
  const linkTarget = readlinkSync(s.lock);
  const targetIdentity = lockIdentity(target);
  assertFileLockPreserved(s, { isPidAlive: () => false });
  assert.equal(readlinkSync(s.lock), linkTarget);
  assert.deepEqual(lockIdentity(target), targetIdentity);
});

for (const first of SIGNALS) {
  test('S3 shuts down before exit(0) on ' + first + ' and ignores repeated signals', () => {
    const target = new EventEmitter();
    const calls: (ShutdownSignal | number)[] = [];
    const uninstall = installShutdownSignalHandlers({
      target,
      onShutdown: (signal) => calls.push(signal),
      exit: (code) => calls.push(code),
    });
    try {
      target.emit(first);
      assert.deepEqual(calls, [first, 0]);
      target.emit(first);
      for (const signal of SIGNALS) target.emit(signal);
      assert.deepEqual(calls.filter((call) => typeof call === 'string'), [first]);
    } finally {
      uninstall();
    }
  });
}

test('S3 exits with code zero even when onShutdown throws', () => {
  const target = new EventEmitter();
  const calls: (ShutdownSignal | number)[] = [];
  const uninstall = installShutdownSignalHandlers({
    target,
    onShutdown: (signal) => {
      calls.push(signal);
      throw new Error('fixture shutdown failure');
    },
    exit: (code) => calls.push(code),
  });
  try {
    assert.doesNotThrow(() => target.emit('SIGTERM'));
    assert.deepEqual(calls, ['SIGTERM', 0]);
  } finally {
    uninstall();
  }
});

test('S3 uninstall removes both signal handlers', () => {
  const target = new EventEmitter();
  const calls: (ShutdownSignal | number)[] = [];
  const uninstall = installShutdownSignalHandlers({
    target,
    onShutdown: (signal) => calls.push(signal),
    exit: (code) => calls.push(code),
  });
  uninstall();
  for (const signal of SIGNALS) assert.equal(target.emit(signal), false);
  assert.deepEqual(calls, []);
});

test('S3 main calls the shutdown installer as well as exporting it', () => {
  const source = readFileSync(MAIN_URL, 'utf8').replace(/\/\*[\s\S]*?\*\/|^\s*\/\/.*$/gmu, '');
  const matches = [...source.matchAll(/\b(function\s+)?installShutdownSignalHandlers\s*\(/gu)];
  assert.ok(matches.some((site) => site[1] === undefined), 'main must call installShutdownSignalHandlers');
});

const CLI_LISTEN_PORT = '1';
const EXIT_LOCK_MARKER = 'ledger-lock-present-at-exit=';
const CLI_PROBE = `
import { existsSync, writeSync } from 'node:fs';
import { Server } from 'node:net';

const listen = Server.prototype.listen;
Server.prototype.listen = function (port, ...args) {
  if (port !== ${CLI_LISTEN_PORT}) return listen.call(this, port, ...args);
  this.once('listening', () => process.send('listening'));
  return listen.call(this, 0, ...args);
};

// Observe the lock before the CLI's exit fallback listeners can release it.
process.prependListener('exit', () => {
  const locked = existsSync(process.env.MIAI_TASK_LEDGER_FILE + '.lock');
  writeSync(1, ${JSON.stringify(EXIT_LOCK_MARKER)} + locked + '\\n');
});
if (process.platform === 'win32') {
  process.on('message', (signal) => {
    if (!process.emit(signal, signal)) {
      writeSync(2, 'CLI did not register a listener for ' + signal + '\\n');
      process.exit(3);
    }
  });
}
`;

for (const signal of SIGNALS) {
  test('S3 real CLI releases its persistent ledger on ' + signal + ' before exit', async (t) => {
    const s = scratch(t);
    const preload = 'data:text/javascript;base64,' + Buffer.from(CLI_PROBE).toString('base64');
    const cli = s.launch([
      '--import', preload, fileURLToPath(MAIN_URL),
      '--listen', CLI_LISTEN_PORT, '--stt', 'canned', '--tts', 'silent', '--agent', 'echo', '--serve',
    ], {
      SystemRoot: process.env.SystemRoot,
      HOME: s.dir, USERPROFILE: s.dir, TMP: s.dir, TEMP: s.dir,
      MIAI_TASK_LEDGER_FILE: s.file,
      PHOTO_CTL_PORT: '0', VOICE_VAD: 'energy', TURN_JUDGE: '0',
    });
    assert.equal(await cli.message(), 'listening');
    assert.ok(cli.child.pid !== undefined);
    const owner = JSON.parse(readFileSync(s.lock, 'utf8'));
    assert.equal(owner.pid, cli.child.pid);
    assert.equal(owner.hostname, LOCAL_HOST);
    assert.equal(typeof owner.processEpoch, 'string');
    assert.ok(owner.processEpoch.length > 0);

    // Windows child.kill() terminates the process without a JavaScript signal event.
    if (process.platform === 'win32') cli.child.send(signal);
    else assert.ok(cli.child.kill(signal));

    assert.deepEqual(await cli.closed, { code: 0, signal: null }, cli.output());
    assert.ok(cli.output().split(/\r?\n/u).includes(EXIT_LOCK_MARKER + 'false'), cli.output());
    assertMissing(s.lock);
    assertNoArtifacts(s);

    const reopened = FileBackgroundTaskLedgerV2.open({ file: s.file });
    try {
      assert.deepEqual(JSON.parse(readFileSync(s.lock, 'utf8')), lockRecord(reopened.processEpoch, process.pid));
    } finally {
      reopened.close();
    }
    assertMissing(s.lock);
    assertNoArtifacts(s);
  });
}

const DEAD_MARKER_WORKER = `
import { existsSync, lstatSync, readFileSync } from 'node:fs';
import { FileBackgroundTaskLedgerV2 } from ${JSON.stringify(LEDGER_URL.href)};
const [file, processEpoch, markerPid, release] = process.argv.slice(1);
const lock = file + '.lock';
const barrier = new Int32Array(new SharedArrayBuffer(4));
let markerProbed = false;

function isPidAlive(pid) {
  try {
    process.kill(pid, 0);
    return true;
  } catch (error) {
    if (error.code !== 'ESRCH') return true;
  }
  if (String(pid) === markerPid && !markerProbed) {
    markerProbed = true;
    process.send('marker-probed');
    const deadline = Date.now() + 5000;
    while (!existsSync(release) && Date.now() < deadline) Atomics.wait(barrier, 0, 0, 1);
    if (!existsSync(release)) throw new Error('parent did not release the dead reclaim marker barrier');
  }
  return false;
}

let ledger;
process.on('message', (command) => {
  if (command === 'open') {
    try {
      ledger = FileBackgroundTaskLedgerV2.open({ file, processEpoch, io: { isPidAlive } });
    } catch (error) {
      process.exitCode = 1;
      process.send({ rejected: String(error) }, () => process.disconnect());
      return;
    }
    const { dev, ino } = lstatSync(lock, { bigint: true });
    process.send({ locked: { dev: String(dev), ino: String(ino), contents: readFileSync(lock, 'utf8') } });
  } else if (command === 'write') {
    ledger.create({ taskId: processEpoch, query: 'winner write', source: 'tool_call', silent: true });
    process.send('written');
  } else if (command === 'close') {
    ledger.close();
    process.disconnect();
  }
});
process.send('ready');
`;

test('audit concurrent contenders clearing the same dead reclaim marker leave one intact writer lock', async (t) => {
  const s = scratch(t);
  const stale = writeStaleLock(s);
  const { dev, ino } = lockIdentity(s.lock);
  const marker = s.lock + '.reclaim-' + dev + '-' + ino;
  const markerPid = exitedPid();
  assert.notEqual(markerPid, stale.pid);
  writeFileSync(marker, JSON.stringify(lockRecord('exited-reclaimer', markerPid)));

  const release = join(s.dir, 'release-marker-barrier');
  const workers = ['marker-racer-a', 'marker-racer-b'].map((epoch) => ({
    epoch,
    ...s.launch([
      '--input-type=module', '-e', DEAD_MARKER_WORKER, '--', s.file, epoch, String(markerPid), release,
    ]),
  }));
  assert.deepEqual(await Promise.all(workers.map((worker) => worker.message())), ['ready', 'ready']);
  const probed = workers.map((worker) => worker.message());
  for (const worker of workers) worker.child.send('open');
  assert.deepEqual(await Promise.all(probed), ['marker-probed', 'marker-probed']);
  const responses = Promise.all(workers.map(async (worker) => ({ worker, result: await worker.message() })));
  writeFileSync(release, '');
  const outcomes = await responses;

  const winners = outcomes.filter(({ result }) => result && typeof result === 'object' && 'locked' in result);
  assert.equal(winners.length, 1, JSON.stringify(outcomes.map(({ result }) => result)));
  const winner = winners[0];
  const loser = outcomes.find(({ worker }) => worker !== winner?.worker);
  assert.ok(winner && loser && winner.worker.child.pid !== undefined);
  assert.ok(loser.result && typeof loser.result === 'object' && 'rejected' in loser.result);
  assert.match(String(loser.result.rejected), /cannot acquire.*\.lock/iu);
  assert.deepEqual(await loser.worker.closed, { code: 1, signal: null }, loser.worker.output());

  const identity = lockIdentity(s.lock);
  const contents = readFileSync(s.lock, 'utf8');
  assert.deepEqual(winner.result, { locked: { dev: String(identity.dev), ino: String(identity.ino), contents } });
  assert.deepEqual(JSON.parse(contents), lockRecord(winner.worker.epoch, winner.worker.child.pid));
  assertNoArtifacts(s);

  const written = winner.worker.message();
  winner.worker.child.send('write');
  assert.equal(await written, 'written');
  const rows = readFileSync(s.file, 'utf8').trimEnd().split('\n').map((line) => JSON.parse(line));
  assert.deepEqual(rows.filter((row) => row.type === 'task.created').map((row) => row.taskId), [winner.worker.epoch]);
  assert.deepEqual(lockIdentity(s.lock), identity);
  assert.equal(readFileSync(s.lock, 'utf8'), contents);
  assertNoArtifacts(s);

  winner.worker.child.send('close');
  assert.deepEqual(await winner.worker.closed, { code: 0, signal: null }, winner.worker.output());
  assertMissing(s.lock);
  assertNoArtifacts(s);
});

test('audit default PID probe treats only ESRCH as dead and preserves the lock on EPERM', async (t) => {
  const { defaultIsPidAlive } = await import('../src/background-task-ledger-v2.ts');
  const s = scratch(t);
  const { pid } = writeStaleLock(s);
  let errorCode: string | undefined;
  const kill = t.mock.method(process, 'kill', () => {
    if (errorCode !== undefined) throw { code: errorCode };
    return true;
  });
  try {
    for (const [code, alive] of [['EPERM', true], ['EINVAL', true], [undefined, true], ['ESRCH', false]] as const) {
      errorCode = code;
      const before = kill.mock.callCount();
      assert.equal(defaultIsPidAlive(pid), alive, code ?? 'normal return');
      assert.deepEqual(kill.mock.calls.slice(before).map((call) => call.arguments), [[pid, 0]]);
      if (code === 'EPERM') {
        const beforeOpen = kill.mock.callCount();
        assertFileLockPreserved(s);
        const probes = kill.mock.calls.slice(beforeOpen);
        assert.ok(probes.length > 0, 'open must use the default probe');
        for (const probe of probes) assert.deepEqual(probe.arguments, [pid, 0]);
      }
    }
  } finally {
    kill.mock.restore();
  }
});

test('audit blank and oversized lock records are rejected before writing or publishing a lock', async (t) => {
  const { default: fs } = await import('node:fs');
  const { syncBuiltinESMExports } = await import('node:module');
  const oversized = 'e'.repeat(4096);
  assert.ok(Buffer.byteLength(JSON.stringify(lockRecord(oversized, process.pid))) > 4096);
  const fixtures = [['blank epoch', '   '], ['oversized record', oversized]] as const;
  const write = t.mock.method(fs, 'writeFileSync');
  const link = t.mock.method(fs, 'linkSync');
  syncBuiltinESMExports();
  try {
    const outcomes = fixtures.map(([name, processEpoch]) => {
      const s = scratch(t);
      const writesBefore = write.mock.callCount();
      const linksBefore = link.mock.callCount();
      let opened: FileBackgroundTaskLedgerV2 | undefined;
      let error: unknown;
      try {
        opened = FileBackgroundTaskLedgerV2.open({ file: s.file, processEpoch });
      } catch (cause) {
        error = cause;
      }
      try {
        return {
          name,
          rejected: error instanceof Error,
          writes: write.mock.callCount() - writesBefore,
          links: link.mock.callCount() - linksBefore,
          files: readdirSync(s.dir),
        };
      } finally {
        opened?.close();
      }
    });
    assert.deepEqual(outcomes, fixtures.map(([name]) => ({ name, rejected: true, writes: 0, links: 0, files: [] })));
  } finally {
    write.mock.restore();
    link.mock.restore();
    syncBuiltinESMExports();
  }
});

test('audit acquiring an unheld lock sweeps only same-host dead-process lock artifacts', async (t) => {
  const s = scratch(t);
  const liveEpoch = 'live-artifact-owner';
  const live = ledgerWorker(s, liveEpoch);
  assert.equal(await live.message(), 'ready');
  assert.ok(live.child.pid !== undefined);

  const deadRecord = JSON.stringify(lockRecord('dead-artifact-owner', exitedPid()));
  writeFileSync(s.lock + '.tmp-dead-1', deadRecord);
  writeFileSync(s.lock + '.reclaim-1-2', deadRecord);
  const keptFiles = [
    [s.lock + '.tmp-live-1', JSON.stringify(lockRecord(liveEpoch, live.child.pid))],
    [join(s.dir, 'other.txt'), deadRecord],
  ] as const;
  const kept = keptFiles.map(([path, contents]) => {
    writeFileSync(path, contents);
    return { path, contents, identity: lockIdentity(path) };
  });

  assertMissing(s.lock);
  const ledger = FileBackgroundTaskLedgerV2.open({ file: s.file, processEpoch: 'artifact-sweeper' });
  try {
    assert.deepEqual(JSON.parse(readFileSync(s.lock, 'utf8')), lockRecord('artifact-sweeper', process.pid));
    for (const { path, contents, identity } of kept) {
      assert.deepEqual(lockIdentity(path), identity);
      assert.equal(readFileSync(path, 'utf8'), contents);
    }
    assert.deepEqual(readdirSync(s.dir).filter((name) => /\.(?:tmp|reclaim)-/u.test(name)), [
      'background-tasks.jsonl.lock.tmp-live-1',
    ]);
  } finally {
    ledger.close();
  }
  assertMissing(s.lock);
});

test('audit main cleans up in order and releases the ledger before detaching shutdown signals at normal exit', async () => {
  const { default: ts } = await import('typescript');
  type Statement = import('typescript').Statement;
  const source = ts.createSourceFile('main.ts', readFileSync(MAIN_URL, 'utf8'), ts.ScriptTarget.ES2022, true);
  const main = source.statements.find((node) => ts.isFunctionDeclaration(node) && node.name?.text === 'main');
  assert.ok(main && ts.isFunctionDeclaration(main) && main.body);
  const statements = main.body.statements;
  const cleanup = statements.filter(ts.isVariableStatement)
    .flatMap((statement) => [...statement.declarationList.declarations])
    .find((declaration) => declaration.name.getText(source) === 'shutdownRuntime')?.initializer;
  assert.ok(cleanup && ts.isArrowFunction(cleanup) && ts.isBlock(cleanup.body));

  function normalCalls(body: readonly Statement[]): string[] {
    return body.flatMap((statement) => {
      if (ts.isTryStatement(statement)) {
        return [...normalCalls(statement.tryBlock.statements), ...normalCalls(statement.finallyBlock?.statements ?? [])];
      }
      if (!ts.isExpressionStatement(statement) || !ts.isCallExpression(statement.expression)) return [];
      const callee = statement.expression.expression;
      if (ts.isIdentifier(callee)) return [callee.text];
      if (ts.isPropertyAccessExpression(callee) && ts.isIdentifier(callee.expression)) {
        return [callee.expression.text + '.' + callee.name.text];
      }
      return [];
    });
  }

  const cleanupSteps = ['stopKeepalive', 'disposeStreaming', 'dshSession.stop', 'turnJudgeClient.stop', 'closingLedger.close'];
  assert.deepEqual(normalCalls(cleanup.body.statements).filter((call) => cleanupSteps.includes(call)), cleanupSteps);

  const streamingBranch = statements.find((statement) => ts.isIfStatement(statement)
    && ts.isBlock(statement.thenStatement)
    && statement.thenStatement.statements.some((step) => ts.isTryStatement(step) && step.finallyBlock)
    && normalCalls(statement.thenStatement.statements).includes('process.exit'));
  assert.ok(streamingBranch && ts.isIfStatement(streamingBranch) && ts.isBlock(streamingBranch.thenStatement));
  const streamStatements = streamingBranch.thenStatement.statements;
  const streamRun = streamStatements.find((statement) => ts.isTryStatement(statement) && statement.finallyBlock);
  assert.ok(streamRun && ts.isTryStatement(streamRun) && streamRun.finallyBlock);
  const exitSteps = ['shutdownRuntime', 'uninstallShutdownSignals', 'process.exit'];
  const streaming = normalCalls([
    ...streamRun.finallyBlock.statements, ...streamStatements.slice(streamStatements.indexOf(streamRun) + 1),
  ]).filter((call) => exitSteps.includes(call));
  const legacy = normalCalls(statements.slice(statements.indexOf(streamingBranch) + 1))
    .filter((call) => exitSteps.includes(call));
  assert.deepEqual({ streaming, legacy }, {
    streaming: exitSteps,
    legacy: legacy.includes('uninstallShutdownSignals') ? exitSteps : ['shutdownRuntime', 'process.exit'],
  });
});

test('audit recovers across a crashed takeover clear marker and leaves zero stale artifacts', (t) => {
  const s = scratch(t);
  writeStaleLock(s);
  const { dev, ino } = lockIdentity(s.lock);
  const marker = s.lock + '.reclaim-' + dev + '-' + ino;
  writeFileSync(marker, JSON.stringify(lockRecord('dead-reclaimer-1', exitedPid())));
  const markerId = lockIdentity(marker);
  const clearMarker = marker + '.clear-' + markerId.dev + '-' + markerId.ino;
  writeFileSync(clearMarker, JSON.stringify(lockRecord('dead-takeover-2', exitedPid())));

  assertReclaimed(s);
  assertMissing(marker);
  assertMissing(clearMarker);
});

test('audit artifact sweep ignores non-protocol filenames even with dead lock JSON', (t) => {
  const s = scratch(t);
  const deadRecord = JSON.stringify(lockRecord('dead-artifact-owner', exitedPid()));
  const nonProtocol = s.lock + '.tmp-backup.bak';
  writeFileSync(nonProtocol, deadRecord);
  const identity = lockIdentity(nonProtocol);

  const ledger = FileBackgroundTaskLedgerV2.open({ file: s.file, processEpoch: 'sweep-protocol-only' });
  try {
    assert.deepEqual(lockIdentity(nonProtocol), identity);
    assert.equal(readFileSync(nonProtocol, 'utf8'), deadRecord);
  } finally {
    ledger.close();
  }
  assertMissing(s.lock);
});
