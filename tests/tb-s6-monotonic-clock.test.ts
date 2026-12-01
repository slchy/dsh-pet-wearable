import assert from 'node:assert/strict';
import { readdir, readFile } from 'node:fs/promises';
import { connect } from 'node:net';
import type { Socket } from 'node:net';
import { performance } from 'node:perf_hooks';
import test from 'node:test';
import type { TestContext } from 'node:test';
import { relative, resolve, sep } from 'node:path';
import { asCommitSeq, asTurnNo } from '../src/causal.ts';
import {
  DownstreamFrameType,
  UpstreamFrameType,
} from '../src/frame.ts';
import {
  newActivityState,
  startKeepalive,
  systemClock,
  trackActivity,
} from '../src/keepalive.ts';
import { loopLagSnapshot } from '../src/loop-lag.ts';
import {
  assemblePipelinePlan,
  assembleStreamingAgent,
} from '../src/runtime/pipeline-assembly.ts';
import { runTransport } from '../src/transport.ts';
import type {
  Connection,
  TransportOptions,
} from '../src/transport.ts';
import type { KeepaliveClock } from '../src/keepalive.ts';

const hourMs = 3600_000;
const sourceRoot = resolve(import.meta.dirname, '../src');

function maskCommentsAndLiterals(source: string): string {
  const output = source.split('');

  const maskRange = (start: number, end: number): void => {
    for (let index = start; index < end; index += 1) {
      if (source[index] !== '\n' && source[index] !== '\r') {
        output[index] = ' ';
      }
    }
  };

  const scanQuotedString = (start: number, quote: string): number => {
    let index = start + 1;

    while (index < source.length) {
      if (source[index] === '\\') {
        index += 2;
        continue;
      }

      if (source[index] === quote) {
        return index + 1;
      }

      index += 1;
    }

    return source.length;
  };

  const scanTemplate = (start: number): number => {
    maskRange(start, start + 1);
    let index = start + 1;

    while (index < source.length) {
      if (source[index] === '\\') {
        maskRange(index, Math.min(index + 2, source.length));
        index += 2;
        continue;
      }

      if (source[index] === '`') {
        maskRange(index, index + 1);
        return index + 1;
      }

      if (source[index] === '$' && source[index + 1] === '{') {
        maskRange(index, index + 2);
        index = scanCode(index + 2, true);
        continue;
      }

      maskRange(index, index + 1);
      index += 1;
    }

    return source.length;
  };

  const scanRegexLiteral = (start: number): number => {
    let index = start + 1;
    let inCharClass = false;

    while (index < source.length) {
      const c = source[index];
      if (c === '\n' || c === '\r') {
        return start + 1;
      }
      if (c === '\\') {
        index += 2;
        continue;
      }
      if (c === '[') {
        inCharClass = true;
      } else if (c === ']') {
        inCharClass = false;
      } else if (c === '/' && !inCharClass) {
        index += 1;
        while (index < source.length && /[a-z]/iu.test(source[index] ?? '')) {
          index += 1;
        }
        return index;
      }
      index += 1;
    }

    return start + 1;
  };

  const canStartRegex = (prevNonSpaceIndex: number): boolean => {
    if (prevNonSpaceIndex < 0) return true;
    const prev = source[prevNonSpaceIndex] ?? '';
    if ('([{=,:;!?&|+-*~%^<>'.includes(prev)) {
      return true;
    }
    let wordStart = prevNonSpaceIndex;
    while (wordStart > 0 && /[\w$]/u.test(source[wordStart - 1] ?? '')) {
      wordStart -= 1;
    }
    const word = source.slice(wordStart, prevNonSpaceIndex + 1);
    return (
      word === 'return'
      || word === 'throw'
      || word === 'case'
      || word === 'in'
      || word === 'of'
      || word === 'typeof'
      || word === 'void'
      || word === 'delete'
      || word === 'await'
      || word === 'yield'
      || word === 'new'
    );
  };

  const scanCode = (start: number, templateExpression = false): number => {
    let index = start;
    let braceDepth = 0;
    let prevNonSpace = -1;

    while (index < source.length) {
      if (
        templateExpression &&
        source[index] === '}' &&
        braceDepth === 0
      ) {
        maskRange(index, index + 1);
        return index + 1;
      }

      if (source[index] === '/' && source[index + 1] === '/') {
        const newline = source.indexOf('\n', index + 2);
        const end = newline === -1 ? source.length : newline;
        maskRange(index, end);
        index = end;
        continue;
      }

      if (source[index] === '/' && source[index + 1] === '*') {
        const closing = source.indexOf('*/', index + 2);
        const end = closing === -1 ? source.length : closing + 2;
        maskRange(index, end);
        index = end;
        continue;
      }

      if (source[index] === '/' && canStartRegex(prevNonSpace)) {
        const end = scanRegexLiteral(index);
        if (end > index + 1) {
          maskRange(index, end);
          prevNonSpace = end - 1;
          index = end;
          continue;
        }
      }

      const ch = source[index];
      if (ch === "'" || ch === '"') {
        const end = scanQuotedString(index, ch);
        maskRange(index, end);
        prevNonSpace = end - 1;
        index = end;
        continue;
      }

      if (source[index] === '`') {
        const end = scanTemplate(index);
        prevNonSpace = end - 1;
        index = end;
        continue;
      }

      if (templateExpression && source[index] === '{') {
        braceDepth += 1;
      } else if (templateExpression && source[index] === '}') {
        braceDepth -= 1;
      }

      if (ch !== undefined && !/\s/u.test(ch)) {
        prevNonSpace = index;
      }
      index += 1;
    }

    return index;
  };

  scanCode(0);
  return output.join('');
}

function findClockArithmetic(source: string): string[] {
  const code = maskCommentsAndLiterals(source);
  const rules: readonly (readonly [string, RegExp])[] = [
    ['Date.now() -', /(?:\(\s*)?\bDate\s*\.\s*now\s*\(\s*\)(?:\s*\))?\s*-/g],
    ['- Date.now()', /-\s*(?:\(\s*)?\bDate\s*\.\s*now\s*\(\s*\)(?:\s*\))?/g],
    ['Date.now() +', /(?:\(\s*)?\bDate\s*\.\s*now\s*\(\s*\)(?:\s*\))?\s*\+/g],
    ['+ Date.now()', /\+\s*(?:\(\s*)?\bDate\s*\.\s*now\s*\(\s*\)(?:\s*\))?/g],
  ];
  const matches: string[] = [];

  for (const [label, expression] of rules) {
    const count = [...code.matchAll(expression)].length;
    for (let index = 0; index < count; index += 1) {
      matches.push(label);
    }
  }

  // Catch indirect wall-clock elapsed arithmetic such as `const now = Date.now(); now - prev`.
  const assignedVars = new Set<string>();
  for (const match of code.matchAll(
    /\b(?:const|let|var)\s+([A-Za-z_$][\w$]*)\s*=\s*Date\s*\.\s*now\s*\(\s*\)/g,
  )) {
    const name = match[1];
    if (name !== undefined) {
      assignedVars.add(name);
    }
  }
  for (const name of assignedVars) {
    const escaped = name.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
    const indirectDiff = new RegExp(`(?:\\b${escaped}\\b\\s*-|-\\s*\\b${escaped}\\b)`, 'g');
    const count = [...code.matchAll(indirectDiff)].length;
    for (let index = 0; index < count; index += 1) {
      matches.push(`indirect(${name} - ...)`);
    }
  }

  return matches;
}

async function listTypeScriptFiles(directory: string): Promise<string[]> {
  const entries = await readdir(directory, { withFileTypes: true });
  const nestedFiles = await Promise.all(
    entries.map(async (entry) => {
      const entryPath = resolve(directory, entry.name);

      if (entry.isDirectory()) {
        return listTypeScriptFiles(entryPath);
      }

      if (entry.isFile() && entry.name.endsWith('.ts')) {
        return [entryPath];
      }

      return [];
    }),
  );

  return nestedFiles.flat();
}

function installDateNow(t: TestContext): {
  readonly initial: number;
  set(value: number): void;
  advance(delta: number): void;
} {
  const originalDateNow = Date.now;
  let value = originalDateNow();

  t.after(() => {
    Date.now = originalDateNow;
  });

  Date.now = () => value;

  return {
    initial: value,
    set(nextValue: number) {
      value = nextValue;
    },
    advance(delta: number) {
      value += delta;
    },
  };
}

function delay(ms: number): Promise<void> {
  return new Promise((resolveDelay) => {
    setTimeout(resolveDelay, ms);
  });
}

async function waitForCondition(
  condition: () => boolean,
  message: string,
  timeoutMs = 1_500,
): Promise<void> {
  const deadline = performance.now() + timeoutMs;

  while (!condition()) {
    if (performance.now() >= deadline) {
      throw new Error(message);
    }

    await delay(5);
  }
}

interface ProtocolFrame {
  readonly type: number;
  readonly payload: Buffer;
}

interface ConnectedClient {
  readonly socket: Socket;
  readonly frames: ProtocolFrame[];
  readonly isClosed: () => boolean;
}

type TransportTestOptions = Omit<
  TransportOptions,
  'port' | 'host' | 'onListening' | 'onConnection'
> & {
  readonly onConnection?: (connection: Connection) => void;
};

interface RunningTransport {
  readonly port: number;
  readonly connections: Connection[];
  connectClient(): Promise<ConnectedClient>;
}

async function closeSocket(socket: Socket): Promise<void> {
  if (socket.destroyed) {
    return;
  }

  await new Promise<void>((resolveClose) => {
    let timer: ReturnType<typeof setTimeout> | undefined;

    const finish = (): void => {
      if (timer !== undefined) {
        clearTimeout(timer);
      }
      resolveClose();
    };

    socket.once('close', finish);
    timer = setTimeout(finish, 1_000);
    socket.destroy();
  });
}

async function startTransport(
  t: TestContext,
  options: TransportTestOptions,
): Promise<RunningTransport> {
  const connections: Connection[] = [];
  const clients: Socket[] = [];
  let stop: (() => void) | undefined;

  t.after(async () => {
    stop?.();
    await Promise.all(clients.map((socket) => closeSocket(socket)));
  });

  const listening = await new Promise<{
    readonly port: number;
    readonly stop: () => void;
  }>((resolveListening, rejectListening) => {
    void runTransport({
      ...options,
      port: 0,
      host: '127.0.0.1',
      onListening(info) {
        stop = info.stop;
        resolveListening(info);
      },
      onConnection(connection) {
        connections.push(connection);
        options.onConnection?.(connection);
      },
    }).catch(rejectListening);
  });
  const port = listening.port;

  assert.equal(typeof stop, 'function');

  return {
    port,
    connections,
    async connectClient() {
      const socket = connect({ host: '127.0.0.1', port });
      clients.push(socket);

      const frames: ProtocolFrame[] = [];
      let pending = Buffer.alloc(0);
      let closed = false;

      socket.on('close', () => {
        closed = true;
      });

      socket.on('data', (chunk) => {
        pending = Buffer.concat([pending, chunk]);

        while (pending.length >= 5) {
          const payloadLength = pending.readUInt32LE(1);
          const frameLength = 5 + payloadLength;

          if (pending.length < frameLength) {
            break;
          }

          frames.push({
            type: pending.readUInt8(0),
            payload: Buffer.from(pending.subarray(5, frameLength)),
          });
          pending = pending.subarray(frameLength);
        }
      });

      await new Promise<void>((resolveConnect, rejectConnect) => {
        const onError = (error: Error): void => {
          socket.removeListener('connect', onConnect);
          rejectConnect(error);
        };
        const onConnect = (): void => {
          socket.removeListener('error', onError);
          resolveConnect();
        };

        socket.once('error', onError);
        socket.once('connect', onConnect);
      });

      return {
        socket,
        frames,
        isClosed: () => closed,
      };
    },
  };
}

function encodeHelloFrame(hello: {
  readonly deviceId: string;
  readonly token: string;
}): Buffer {
  const payload = Buffer.from(JSON.stringify(hello));
  const frame = Buffer.alloc(5 + payload.length);
  frame.writeUInt8(UpstreamFrameType.Hello, 0);
  frame.writeUInt32LE(payload.length, 1);
  payload.copy(frame, 5);
  return frame;
}

function observeHello(
  connection: Connection,
  callback: () => void,
): void {
  connection.bind({
    onHello() {
      callback();
    },
    onFrame() {},
    onClose() {},
  });
}

test('the source scan detects wall-clock arithmetic and checks every src TypeScript file', async () => {
  const sample = [
    'const a = Date.now() - started;',
    'const b = deadline - (Date.now());',
    'const c = Date.now() + 5000;',
    'const d = 5000 + Date.now();',
    'const re = /["\']\\/\\//; const afterRegex = Date.now() - started;',
    'const snap = Date.now(); const lag = snap - lastTick;',
    '// Date.now() - ignored',
    '/* Date.now() + ignored */',
    'const text = "Date.now() - ignored";',
    'const template = `Date.now() + ignored ${deadline - Date.now()}`;',
  ].join('\n');

  assert.deepEqual(findClockArithmetic(sample), [
    'Date.now() -',
    'Date.now() -',
    '- Date.now()',
    '- Date.now()',
    'Date.now() +',
    '+ Date.now()',
    'indirect(snap - ...)',
  ]);

  const allowedPaths = new Set([
    'src/tls-cert.ts',
    'src/archive.ts',
    'src/legacy-pipeline.ts',
  ]);
  const files = await listTypeScriptFiles(sourceRoot);

  assert.ok(files.length > 0, 'src must contain TypeScript files');

  for (const filePath of files) {
    const source = await readFile(filePath, 'utf8');
    const matches = findClockArithmetic(source);
    const relativePath = relative(resolve(sourceRoot, '..'), filePath)
      .split(sep)
      .join('/');

    assert.ok(
      matches.length === 0 || allowedPaths.has(relativePath),
      `${relativePath} contains wall-clock arithmetic: ${matches.join(', ')}`,
    );
  }
});

test('idle timeout uses its injected monotonic clock and onData refresh across wall-clock jumps', async (t) => {
  const wallClock = installDateNow(t);
  let monoNow = 0;
  const logLines: string[] = [];
  const transport = await startTransport(t, {
    idleTimeoutMs: 5_000,
    idleCheckIntervalMs: 20,
    now: () => monoNow,
    singleConnection: false,
    log: (line) => logLines.push(line),
  });
  const client = await transport.connectClient();

  await waitForCondition(
    () => transport.connections.length === 1,
    'the transport did not accept the client',
  );

  wallClock.advance(10 * hourMs);
  monoNow = 1_000;
  await delay(80);

  assert.equal(client.isClosed(), false);
  assert.equal(
    logLines.some((line) => line.includes('无数据，主动断开')),
    false,
  );

  // Send a Ping frame while Date.now is +10h ahead to verify onData refreshes lastRxAt monotonically.
  monoNow = 4_000;
  const pingFrame = Buffer.alloc(5);
  pingFrame.writeUInt8(UpstreamFrameType.Ping, 0);
  pingFrame.writeUInt32LE(0, 1);
  client.socket.write(pingFrame);
  await waitForCondition(
    () => client.frames.some((frame) => frame.type === DownstreamFrameType.Pong),
    'the transport did not reply Pong to the Ping frame',
  );

  // 6_000 - 4_000 = 2_000 < 5_000: connection stays alive (proving onData refreshed lastRxAt).
  monoNow = 6_000;
  await delay(80);
  assert.equal(client.isClosed(), false);

  // 9_500 - 4_000 = 5_500 > 5_000 even under -10h Date.now rollback (real elapsed < 300 ms).
  wallClock.advance(-20 * hourMs);
  monoNow = 9_500;

  await waitForCondition(
    () => client.isClosed(),
    'the idle connection was not closed after monotonic time exceeded its timeout',
  );

  assert.ok(logLines.some((line) => line.includes('无数据，主动断开')));
});

test('idle timeout without an injected clock ignores forward jumps and still expires monotonically on rollback', async (t) => {
  const wallClock = installDateNow(t);
  const logLines: string[] = [];
  const transport = await startTransport(t, {
    idleTimeoutMs: 140,
    idleCheckIntervalMs: 20,
    log: (line) => logLines.push(line),
  });
  const client = await transport.connectClient();

  await waitForCondition(
    () => transport.connections.length === 1,
    'the transport did not accept the client',
  );

  wallClock.advance(10 * hourMs);
  await delay(50);

  assert.equal(client.isClosed(), false);
  assert.equal(
    logLines.some((line) => line.includes('无数据，主动断开')),
    false,
  );

  wallClock.advance(-20 * hourMs);
  await waitForCondition(
    () => client.isClosed(),
    'default monotonic idle watchdog did not disconnect after rollback',
    1_000,
  );
  assert.ok(logLines.some((line) => line.includes('无数据，主动断开')));
});

test('transport normalizes non-finite authTimeoutMs and idleCheckIntervalMs safely', async (t) => {
  let monoNow = 0;
  const transport = await startTransport(t, {
    authenticate: (hello) => hello.token === 'ok',
    authTimeoutMs: Number.NaN,
    idleTimeoutMs: 5_000,
    idleCheckIntervalMs: Number.NaN,
    now: () => monoNow,
    log: () => {},
  });
  const client = await transport.connectClient();

  await waitForCondition(
    () => transport.connections.length === 1,
    'the transport did not accept the client',
  );

  // Default fallback authTimeoutMs is 10_000 ms, so monoNow = 10_500 must reject Hello as auth_timeout.
  monoNow = 10_500;
  client.socket.write(encodeHelloFrame({ deviceId: 'nan-guard', token: 'ok' }));

  await waitForCondition(
    () =>
      client.frames.some(
        (frame) =>
          frame.type === DownstreamFrameType.Control &&
          frame.payload.toString('utf8').includes('auth_timeout'),
      ),
    'non-finite authTimeoutMs allowed Hello past fallback deadline',
  );
  assert.equal(transport.connections[0]?.isAuthed, false);
});

test('Hello authentication deadlines ignore a forward wall-clock jump', async (t) => {
  const wallClock = installDateNow(t);

  for (const useInjectedClock of [true, false]) {
    let monoNow = 0;
    let onHelloCalls = 0;

    const transport = await startTransport(t, {
      authenticate: (hello) => hello.token === 'ok',
      authTimeoutMs: 500,
      log: () => {},
      ...(useInjectedClock ? { now: () => monoNow } : {}),
      onConnection(connection) {
        observeHello(connection, () => {
          onHelloCalls += 1;
        });
      },
    });
    const client = await transport.connectClient();

    await waitForCondition(
      () => transport.connections.length === 1,
      'the transport did not accept the client',
    );

    wallClock.advance(10 * hourMs);
    if (useInjectedClock) {
      monoNow = 50;
    }

    client.socket.write(
      encodeHelloFrame({ deviceId: 'test-device', token: 'ok' }),
    );

    await waitForCondition(
      () => transport.connections[0]?.isAuthed === true,
      'valid Hello was not authenticated after a forward wall-clock jump',
    );
    await delay(30);

    assert.equal(transport.connections[0]?.isAuthed, true);
    assert.ok(onHelloCalls > 0, 'the Hello callback was not invoked');
    assert.equal(
      client.frames.some(
        (frame) =>
          frame.type === DownstreamFrameType.Control &&
          frame.payload.toString('utf8').includes('auth_timeout'),
      ),
      false,
    );

    wallClock.advance(-10 * hourMs);
  }
});

test('Hello authentication rejects a late frame after a backward wall-clock jump', async (t) => {
  const wallClock = installDateNow(t);
  let monoNow = 0;
  const transport = await startTransport(t, {
    authenticate: (hello) => hello.token === 'ok',
    authTimeoutMs: 500,
    now: () => monoNow,
    log: () => {},
  });
  const client = await transport.connectClient();

  await waitForCondition(
    () => transport.connections.length === 1,
    'the transport did not accept the client',
  );

  wallClock.advance(-10 * hourMs);
  monoNow = 600;
  client.socket.write(
    encodeHelloFrame({ deviceId: 'late-device', token: 'ok' }),
  );

  await waitForCondition(
    () =>
      client.frames.some(
        (frame) =>
          frame.type === DownstreamFrameType.Control &&
          frame.payload.toString('utf8').includes('auth_timeout'),
      ),
    'the transport did not send an auth_timeout control frame',
  );
  await waitForCondition(
    () => client.isClosed(),
    'the connection remained open after the authentication deadline',
  );

  assert.equal(transport.connections[0]?.isAuthed, false);
  assert.ok(
    client.frames.some(
      (frame) =>
        frame.type === DownstreamFrameType.Control &&
        frame.payload.toString('utf8').includes('auth_timeout'),
    ),
  );
});

test('keepalive activity timestamps and idle checks use the monotonic system clock', async (t) => {
  const wallClock = installDateNow(t);
  const t0 = systemClock.now();

  wallClock.advance(10 * hourMs);
  const t1 = systemClock.now();

  assert.ok(t1 >= t0 && t1 - t0 < 5_000);

  wallClock.advance(-10 * hourMs);
  const t2 = systemClock.now();

  assert.ok(t2 >= t1 && t2 - t1 < 5_000);

  const defaultState = newActivityState();
  assert.ok(Math.abs(performance.now() - defaultState.last) < 5_000);

  wallClock.advance(10 * hourMs);
  const defaultStateAfterJump = newActivityState();
  assert.ok(Math.abs(performance.now() - defaultStateAfterJump.last) < 5_000);

  const state = newActivityState(-999_999);
  const agent = {
    name: 'stub-agent',
    async reply() {
      return { text: '好的', speech: '好的', emotion: 'neutral' };
    },
  };
  const wrapped = trackActivity(agent, state);
  let nextTimerId = 0;
  const timers = new Map<number, () => void>();
  const clock: KeepaliveClock = {
    now: () => systemClock.now(),
    setTimeout(handler) {
      nextTimerId += 1;
      timers.set(nextTimerId, handler);
      return nextTimerId;
    },
    clearTimeout(handle) {
      if (typeof handle === 'number') {
        timers.delete(handle);
      }
    },
  };
  let pingCalls = 0;
  const stopKeepalive = startKeepalive({
    clock,
    intervalMs: 1_000,
    tickMs: 10,
    idleFor: () => systemClock.now() - state.last,
    isBusy: () => state.inflight > 0,
    ping: async () => {
      pingCalls += 1;
    },
    log: () => {},
  });

  t.after(() => {
    stopKeepalive();
  });

  assert.equal(state.last, -999_999);
  wallClock.advance(10 * hourMs);
  await wrapped.reply('hi');

  assert.ok(state.last > 0, 'trackActivity must overwrite state.last on reply completion');
  const idleForAfterReply = systemClock.now() - state.last;
  assert.ok(idleForAfterReply >= 0 && idleForAfterReply < 5_000);

  const pendingTimer = timers.entries().next();
  assert.equal(pendingTimer.done, false);

  if (pendingTimer.done) {
    throw new Error('keepalive did not schedule a timer');
  }

  const [timerId, handler] = pendingTimer.value;
  timers.delete(timerId);
  handler();
  await Promise.resolve();

  assert.equal(pingCalls, 0);

  wallClock.advance(-10 * hourMs);
  const idleForAfterRollback = systemClock.now() - state.last;
  assert.ok(idleForAfterRollback >= 0 && idleForAfterRollback < 5_000);
  assert.equal(pingCalls, 0);
});

test('cascade engine activity timestamps remain on the monotonic clock across wall-clock jumps', async (t) => {
  const wallClock = installDateNow(t);
  const env = {
    VOICE_PIPELINE: 'cascade',
    FAST_LANE_API_KEY: 'test-key',
    FAST_LANE_MAX_CHARS: '2',
  };
  const plan = assemblePipelinePlan(env);

  assert.equal(plan.mode, 'cascade');

  const activity = newActivityState(-999_999);
  const pipeline = assembleStreamingAgent({
    plan,
    env,
    dshAgent: {
      name: 'stub-agent',
      async reply() {
        return { text: '好的', speech: '好的', emotion: 'neutral' };
      },
    },
    tts: {
      name: 'stub-tts',
      sampleRate: 24_000,
      async *synthesize() {},
    },
    activity,
    memory: (text) => text,
    taskStatus: () => 'idle',
    audit: () => {},
    speculate: false,
  });

  t.after(() => {
    pipeline.dispose();
  });

  assert.ok(pipeline.engine);
  const engine = pipeline.engine;
  assert.equal(activity.last, -999_999);

  wallClock.advance(10 * hourMs);
  const response = engine.respond(
    {
      no: asTurnNo(1),
      text: '请帮我查一下今天天气情况',
      baseCommitSeq: asCommitSeq(0),
      startedAtMs: performance.now(),
      hasImage: false,
    },
    new AbortController().signal,
  );

  for await (const chunk of response) {
    void chunk;
  }

  assert.ok(activity.last > 0, 'watchEngineActivity must overwrite activity.last after respond');
  const afterResponse = systemClock.now();
  assert.ok(Math.abs(afterResponse - activity.last) < 5_000);
  assert.ok(Math.abs(performance.now() - activity.last) < 5_000);

  wallClock.advance(-10 * hourMs);
  const idleForAfterRollback = systemClock.now() - activity.last;
  assert.ok(idleForAfterRollback >= 0 && idleForAfterRollback < 5_000);
});

test('loopLagSnapshot ignores forward wall-clock jumps', async (t) => {
  const wallClock = installDateNow(t);
  loopLagSnapshot();
  wallClock.advance(10 * hourMs);
  await delay(65);
  const snap = loopLagSnapshot();
  assert.ok(snap.loop_max_ms < 5_000, `expected monotonic lag < 5000ms, got ${snap.loop_max_ms}`);
});
