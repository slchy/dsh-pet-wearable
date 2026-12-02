import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import {
  existsSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { performance } from 'node:perf_hooks';
import { pathToFileURL } from 'node:url';
import { test } from 'node:test';

import {
  filterWorkerExecArgv,
  resolveTurnJudgeWorkerUrl,
  TurnJudge,
} from '../src/turn-judge.ts';
import { loadSharedTurnJudge } from '../src/runtime/turn-judge-bootstrap.ts';
import { WHISPER_MAX_SAMPLES, WHISPER_SAMPLE_RATE } from '../src/whisper-features.ts';

interface FixtureDirectory {
  readonly directory: string;
  readonly modelPath: string;
  readonly workerPath: string;
  readonly workerUrl: URL;
}

function createFixtureDirectory(workerSource: string): FixtureDirectory {
  const directory = mkdtempSync(join(tmpdir(), 'slice-b-turn-judge-'));
  const modelPath = join(directory, 'fixture.onnx');
  const workerPath = join(directory, 'worker.mjs');
  writeFileSync(modelPath, 'fixture model');
  writeFileSync(workerPath, workerSource);
  return {
    directory,
    modelPath,
    workerPath,
    workerUrl: pathToFileURL(workerPath),
  };
}

function removeFixtureDirectory(directory: string): void {
  rmSync(directory, { recursive: true, force: true });
}

function warmupSinePcm(): Buffer {
  const pcm = Buffer.alloc(WHISPER_SAMPLE_RATE * 2);
  for (let index = 0; index < WHISPER_SAMPLE_RATE; index += 1) {
    pcm.writeInt16LE(Math.round(Math.sin(index / 7) * 300), index * 2);
  }
  return pcm;
}

function pcmWithLength(byteLength: number): Buffer {
  const pcm = Buffer.alloc(byteLength);
  for (let sample = 0; sample < (byteLength >> 1); sample += 1) {
    pcm.writeInt16LE((sample * 31) % 30_000 - 15_000, sample * 2);
  }
  if ((byteLength & 1) !== 0) pcm[byteLength - 1] = 0xa5;
  return pcm;
}

function countLines(path: string): number {
  if (!existsSync(path)) return 0;
  const contents = readFileSync(path, 'utf8').trim();
  return contents === '' ? 0 : contents.split('\n').length;
}

async function waitFor(condition: () => boolean, message: string, timeoutMs = 3_000): Promise<void> {
  const deadline = performance.now() + timeoutMs;
  while (!condition() && performance.now() < deadline) {
    await new Promise<void>((resolve) => setTimeout(resolve, 5));
  }
  assert.ok(condition(), message);
}

function getRealModelPath(): string | null {
  const modelPath = join(process.cwd(), 'models', 'smart-turn-v3.2-cpu.onnx');
  return existsSync(modelPath) ? modelPath : null;
}

async function measureTickLag(judge: TurnJudge, pcm: Buffer): Promise<{ maxTickLagMs: number; results: number[] }> {
  const intervalMs = 5;
  let previousTick = performance.now();
  let maxTickLagMs = 0;
  const results: number[] = [];
  const timer = setInterval(() => {
    const now = performance.now();
    maxTickLagMs = Math.max(maxTickLagMs, now - previousTick - intervalMs);
    previousTick = now;
  }, intervalMs);
  try {
    for (let index = 0; index < 4; index += 1) results.push(await judge.predict(pcm));
  } finally {
    clearInterval(timer);
  }
  return { maxTickLagMs, results };
}

test('TurnJudge defaults to a worker and keeps steady-state inference off the main event loop', { timeout: 120_000 }, async (t) => {
  const modelPath = getRealModelPath();
  if (modelPath === null) {
    t.skip('models/smart-turn-v3.2-cpu.onnx 不存在');
    return;
  }

  const workerJudge = new TurnJudge({ modelPath });
  const inlineJudge = new TurnJudge({ modelPath, mode: 'inline' });
  try {
    assert.equal(workerJudge.mode, 'worker');
    assert.equal(inlineJudge.mode, 'inline');
    const pcm = warmupSinePcm();
    const workerWarmup = await workerJudge.predict(pcm);
    const inlineWarmup = await inlineJudge.predict(pcm);
    assert.ok(workerWarmup >= 0, `worker 预热失败，p=${workerWarmup}`);
    assert.ok(inlineWarmup >= 0, `inline 预热失败，p=${inlineWarmup}`);
    assert.ok(Math.abs(workerWarmup - inlineWarmup) < 1e-6);

    const workerTiming = await measureTickLag(workerJudge, pcm);
    const inlineTiming = await measureTickLag(inlineJudge, pcm);
    assert.ok(workerTiming.results.every((probability) => probability >= 0));
    assert.ok(inlineTiming.results.every((probability) => probability >= 0));
    for (let index = 0; index < workerTiming.results.length; index += 1) {
      assert.ok(Math.abs(workerTiming.results[index]! - inlineTiming.results[index]!) < 1e-6);
    }
    assert.ok(
      workerTiming.maxTickLagMs < 25,
      `worker 稳态主线程最大 tick 超额延迟 ${workerTiming.maxTickLagMs.toFixed(1)} ms，应 < 25 ms`,
    );
    assert.ok(
      inlineTiming.maxTickLagMs > workerTiming.maxTickLagMs + 20,
      `inline 最大 tick 延迟 ${inlineTiming.maxTickLagMs.toFixed(1)} ms，worker ${workerTiming.maxTickLagMs.toFixed(1)} ms`,
    );
  } finally {
    workerJudge.stop();
    inlineJudge.stop();
  }
});

test('worker execution keeps heavy synchronous CPU work off the main event loop regardless of model availability', { timeout: 15_000 }, async () => {
  const spinMs = 120;
  const fixture = createFixtureDirectory(`
    import { performance } from 'node:perf_hooks';
    import { parentPort } from 'node:worker_threads';
    parentPort.on('message', (message) => {
      if (message.type !== 'predict') return;
      const until = performance.now() + ${spinMs};
      while (performance.now() < until) {
        // 模拟 Worker 线程内的同步重计算
      }
      parentPort.postMessage({ type: 'result', id: message.id, probability: 0.88 });
    });
  `);
  const judge = new TurnJudge({ modelPath: fixture.modelPath, workerUrl: fixture.workerUrl, log: () => {} });
  try {
    assert.equal(judge.mode, 'worker');
    assert.equal(await judge.predict(Buffer.alloc(320, 1)), 0.88);
    let ticks = 0;
    let previousTick = performance.now();
    let maxTickLagMs = 0;
    const timer = setInterval(() => {
      const now = performance.now();
      ticks += 1;
      maxTickLagMs = Math.max(maxTickLagMs, now - previousTick - 5);
      previousTick = now;
    }, 5);
    let results: number[] = [];
    try {
      results = [
        await judge.predict(Buffer.alloc(320, 1)),
        await judge.predict(Buffer.alloc(320, 1)),
      ];
    } finally {
      clearInterval(timer);
    }
    assert.deepEqual(results, [0.88, 0.88]);
    assert.ok(ticks >= 4, `两次 ${spinMs} ms Worker 同步计算期间主线程至少应触发 4 次 timer（实际 ${ticks}）`);
    assert.ok(
      maxTickLagMs < spinMs - 30,
      `重计算 Worker 期间主线程最大超额延迟 ${maxTickLagMs.toFixed(1)} ms，应远小于单次 ${spinMs} ms 阻塞`,
    );
  } finally {
    judge.stop();
    removeFixtureDirectory(fixture.directory);
  }
});

test('TurnJudge does not start a worker for construction, empty input, missing models, or stopped instances', async () => {
  const markerPath = join(tmpdir(), `slice-b-turn-judge-start-${process.pid}-${performance.now()}.txt`);
  const fixture = createFixtureDirectory(`
    import { appendFileSync } from 'node:fs';
    import { parentPort } from 'node:worker_threads';
    const markerPath = ${JSON.stringify(markerPath)};
    appendFileSync(markerPath, 'started\\n');
    parentPort.on('message', (message) => {
      if (message.type === 'predict') parentPort.postMessage({ type: 'result', id: message.id, probability: 0.5 });
    });
  `);
  const lines: string[] = [];
  const judge = new TurnJudge({
    modelPath: fixture.modelPath,
    workerUrl: fixture.workerUrl,
    log: (line) => lines.push(line),
  });
  try {
    assert.equal(existsSync(markerPath), false);
    assert.equal(await judge.predict(Buffer.alloc(0)), -1);
    assert.equal(existsSync(markerPath), false);
    judge.stop();
    assert.equal(await judge.predict(Buffer.alloc(320, 1)), -1);
    assert.equal(existsSync(markerPath), false);

    for (const modelPath of ['', join(fixture.directory, 'missing.onnx')]) {
      const unavailable = new TurnJudge({ modelPath, workerUrl: fixture.workerUrl, log: (line) => lines.push(line) });
      assert.equal(await unavailable.predict(Buffer.alloc(320, 1)), -1);
      unavailable.stop();
      assert.equal(existsSync(markerPath), false);
    }
    assert.ok(lines.some((line) => line.includes('空 PCM，跳过推理')));
    assert.ok(lines.some((line) => line.includes('已停止，跳过推理')));
    assert.ok(lines.some((line) => line.includes('模型不存在')));
  } finally {
    judge.stop();
    removeFixtureDirectory(fixture.directory);
    rmSync(markerPath, { force: true });
  }
});

test('worker transfer clips to complete trailing PCM16 samples and preserves caller buffers', async () => {
  const recordPath = join(tmpdir(), `slice-b-turn-judge-pcm-${process.pid}-${performance.now()}.jsonl`);
  const fixture = createFixtureDirectory(`
    import { createHash } from 'node:crypto';
    import { appendFileSync } from 'node:fs';
    import { parentPort } from 'node:worker_threads';
    const recordPath = ${JSON.stringify(recordPath)};
    parentPort.on('message', (message) => {
      if (message.type !== 'predict') return;
      const isArrayBuffer = message.pcm instanceof ArrayBuffer;
      const bytes = Buffer.from(message.pcm);
      appendFileSync(recordPath, JSON.stringify({
        isArrayBuffer,
        length: bytes.length,
        sha256: createHash('sha256').update(bytes).digest('hex'),
        first: Array.from(bytes.subarray(0, Math.min(4, bytes.length))),
        last: Array.from(bytes.subarray(Math.max(0, bytes.length - 4))),
      }) + '\\n');
      parentPort.postMessage({ type: 'result', id: message.id, probability: 0.61 });
    });
  `);
  const judge = new TurnJudge({
    modelPath: fixture.modelPath,
    workerUrl: fixture.workerUrl,
    log: () => {},
  });
  try {
    const inputs = [
      pcmWithLength(WHISPER_SAMPLE_RATE * 9 * 2),
      pcmWithLength(WHISPER_SAMPLE_RATE * 9 * 2 + 1),
      pcmWithLength(1_001),
    ];
    const snapshots = inputs.map((input) => Buffer.from(input));
    const results = await Promise.all(inputs.map((input) => judge.predict(input)));
    assert.deepEqual(results, [0.61, 0.61, 0.61]);
    for (let index = 0; index < inputs.length; index += 1) {
      assert.deepEqual(inputs[index], snapshots[index], `调用方输入 ${index} 的 Buffer 内容应保持原样`);
    }

    const records = readFileSync(recordPath, 'utf8')
      .trim()
      .split('\n')
      .map((line) => JSON.parse(line) as {
        isArrayBuffer: boolean;
        length: number;
        sha256: string;
        first: number[];
        last: number[];
      });
    assert.equal(records.length, inputs.length);
    for (let index = 0; index < inputs.length; index += 1) {
      const input = inputs[index]!;
      const samples = input.length >> 1;
      const take = Math.min(samples, WHISPER_MAX_SAMPLES);
      const startByte = (samples - take) * 2;
      const byteLength = take * 2;
      const expected = input.subarray(startByte, startByte + byteLength);
      assert.equal(records[index]!.isArrayBuffer, true);
      assert.equal(records[index]!.length, byteLength);
      assert.equal(records[index]!.sha256, createHash('sha256').update(expected).digest('hex'));
      assert.deepEqual(records[index]!.first, Array.from(expected.subarray(0, Math.min(4, expected.length))));
      assert.deepEqual(records[index]!.last, Array.from(expected.subarray(Math.max(0, expected.length - 4))));
    }
  } finally {
    judge.stop();
    removeFixtureDirectory(fixture.directory);
    rmSync(recordPath, { force: true });
  }
});

test('real model probabilities match between worker and inline for overlong odd PCM', { timeout: 120_000 }, async (t) => {
  const modelPath = getRealModelPath();
  if (modelPath === null) {
    t.skip('models/smart-turn-v3.2-cpu.onnx 不存在');
    return;
  }
  const workerJudge = new TurnJudge({ modelPath });
  const inlineJudge = new TurnJudge({ modelPath, mode: 'inline' });
  try {
    const pcm = pcmWithLength(WHISPER_SAMPLE_RATE * 9 * 2 + 1);
    const snapshot = Buffer.from(pcm);
    const workerProbability = await workerJudge.predict(pcm);
    const inlineProbability = await inlineJudge.predict(pcm);
    assert.ok(workerProbability >= 0);
    assert.ok(inlineProbability >= 0);
    assert.ok(Math.abs(workerProbability - inlineProbability) < 1e-6);
    assert.deepEqual(pcm, snapshot);
  } finally {
    workerJudge.stop();
    inlineJudge.stop();
  }
});

test('concurrent predictions execute FIFO one-at-a-time and return their own probabilities', async () => {
  const recordPath = join(tmpdir(), `slice-b-turn-judge-fifo-${process.pid}-${performance.now()}.jsonl`);
  const fixture = createFixtureDirectory(`
    import { appendFileSync } from 'node:fs';
    import { parentPort } from 'node:worker_threads';
    const recordPath = ${JSON.stringify(recordPath)};
    let active = 0;
    let maximumActive = 0;
    parentPort.on('message', (message) => {
      if (message.type !== 'predict') return;
      active += 1;
      maximumActive = Math.max(maximumActive, active);
      const value = Buffer.from(message.pcm).readInt16LE(0);
      appendFileSync(recordPath, JSON.stringify({ kind: 'start', value, active }) + '\\n');
      const delayMs = value === 101 ? 50 : value === 202 ? 1 : 15;
      setTimeout(() => {
        active -= 1;
        appendFileSync(recordPath, JSON.stringify({ kind: 'finish', value, active, maximumActive }) + '\\n');
        parentPort.postMessage({ type: 'result', id: message.id, probability: value / 1_000 });
      }, delayMs);
    });
  `);
  const judge = new TurnJudge({ modelPath: fixture.modelPath, workerUrl: fixture.workerUrl, log: () => {} });
  try {
    const inputs = [101, 202, 303].map((value) => {
      const pcm = Buffer.alloc(320);
      pcm.writeInt16LE(value, 0);
      return pcm;
    });
    assert.deepEqual(await Promise.all(inputs.map((pcm) => judge.predict(pcm))), [0.101, 0.202, 0.303]);
    const events = readFileSync(recordPath, 'utf8').trim().split('\n').map((line) => JSON.parse(line) as {
      kind: string;
      value: number;
      active: number;
      maximumActive?: number;
    });
    const starts = events.filter((event) => event.kind === 'start');
    const finishes = events.filter((event) => event.kind === 'finish');
    assert.deepEqual(starts.map((event) => event.value), [101, 202, 303]);
    assert.ok(events.every((event) => event.active <= 1));
    assert.equal(Math.max(...finishes.map((event) => event.maximumActive ?? 0)), 1);
  } finally {
    judge.stop();
    removeFixtureDirectory(fixture.directory);
    rmSync(recordPath, { force: true });
  }
});

test('an idle worker does not keep a child process alive after prediction', () => {
  const fixture = createFixtureDirectory(`
    import { parentPort } from 'node:worker_threads';
    parentPort.on('message', (message) => {
      if (message.type === 'predict') parentPort.postMessage({ type: 'result', id: message.id, probability: 0.44 });
    });
  `);
  try {
    const turnJudgeUrl = new URL('../src/turn-judge.ts', import.meta.url).href;
    const code = [
      `import { TurnJudge } from ${JSON.stringify(turnJudgeUrl)};`,
      `const judge = new TurnJudge({ modelPath: ${JSON.stringify(fixture.modelPath)}, workerUrl: new URL(${JSON.stringify(fixture.workerUrl.href)}) });`,
      'const probability = await judge.predict(Buffer.from([1, 0]));',
      'if (probability !== 0.44) process.exitCode = 2;',
      'process.stdout.write(String(probability));',
    ].join('\n');
    const child = spawnSync(process.execPath, ['--experimental-strip-types', '--input-type=module', '-e', code], {
      cwd: process.cwd(),
      encoding: 'utf8',
      timeout: 5_000,
    });
    assert.equal(child.error, undefined, child.error?.message);
    assert.equal(child.status, 0, `子进程应自然退出，stdout=${child.stdout} stderr=${child.stderr}`);
    assert.equal(child.stdout, '0.44');
  } finally {
    removeFixtureDirectory(fixture.directory);
  }
});

test('stop is idempotent and immediately settles in-flight and queued predictions', { timeout: 10_000 }, async () => {
  const receivedPath = join(tmpdir(), `slice-b-turn-judge-pending-${process.pid}-${performance.now()}.txt`);
  const startsPath = join(tmpdir(), `slice-b-turn-judge-pending-starts-${process.pid}-${performance.now()}.txt`);
  const fixture = createFixtureDirectory(`
    import { appendFileSync } from 'node:fs';
    import { parentPort } from 'node:worker_threads';
    const startsPath = ${JSON.stringify(startsPath)};
    const receivedPath = ${JSON.stringify(receivedPath)};
    appendFileSync(startsPath, 'started\\n');
    parentPort.on('message', (message) => {
      if (message.type === 'predict') appendFileSync(receivedPath, 'received\\n');
    });
  `);
  const lines: string[] = [];
  const judge = new TurnJudge({ modelPath: fixture.modelPath, workerUrl: fixture.workerUrl, log: (line) => lines.push(line) });
  const uncaughtErrors: Error[] = [];
  const onUncaughtException = (error: Error): void => { uncaughtErrors.push(error); };
  process.on('uncaughtExceptionMonitor', onUncaughtException);
  try {
    const predictions = [1, 2, 3].map(() => judge.predict(Buffer.alloc(320, 1)));
    await waitFor(() => existsSync(receivedPath), 'Worker 应先收到在途请求');
    const stoppedAt = performance.now();
    judge.stop();
    const results = await Promise.all(predictions);
    const elapsedMs = performance.now() - stoppedAt;
    assert.deepEqual(results, [-1, -1, -1]);
    assert.ok(elapsedMs < 500, `stop() 收口耗时 ${elapsedMs.toFixed(1)} ms`);
    assert.doesNotThrow(() => judge.stop());
    assert.equal(await judge.predict(Buffer.alloc(320, 1)), -1);
    await new Promise<void>((resolve) => setTimeout(resolve, 20));
    assert.equal(countLines(startsPath), 1);
    assert.equal(lines.filter((line) => line.includes('Worker 异常退出')).length, 0);
    assert.deepEqual(uncaughtErrors, []);
  } finally {
    process.off('uncaughtExceptionMonitor', onUncaughtException);
    judge.stop();
    removeFixtureDirectory(fixture.directory);
    rmSync(receivedPath, { force: true });
    rmSync(startsPath, { force: true });
  }
});

test('a single worker crash is logged once, recovers lazily, and resets the consecutive-crash count', { timeout: 15_000 }, async () => {
  const startsPath = join(tmpdir(), `slice-b-turn-judge-recover-${process.pid}-${performance.now()}.txt`);
  const fixture = createFixtureDirectory(`
    import { existsSync, readFileSync, writeFileSync } from 'node:fs';
    import { parentPort } from 'node:worker_threads';
    const startsPath = ${JSON.stringify(startsPath)};
    const instance = existsSync(startsPath) ? Number(readFileSync(startsPath, 'utf8')) + 1 : 1;
    writeFileSync(startsPath, String(instance));
    let requests = 0;
    parentPort.on('message', (message) => {
      if (message.type !== 'predict') return;
      requests += 1;
      if (instance === 1 || (instance === 2 && requests === 2)) throw new Error('fixture worker crash');
      parentPort.postMessage({ type: 'result', id: message.id, probability: 0.73 });
    });
  `);
  const lines: string[] = [];
  const judge = new TurnJudge({ modelPath: fixture.modelPath, workerUrl: fixture.workerUrl, log: (line) => lines.push(line) });
  try {
    const firstStartedAt = performance.now();
    assert.equal(await judge.predict(Buffer.alloc(320, 1)), -1);
    assert.ok(performance.now() - firstStartedAt < 2_000, '崩溃中的请求应立即故障收口');
    await waitFor(() => lines.filter((line) => line.includes('Worker 异常退出')).length === 1, '首次崩溃应只记录一次');
    assert.equal(lines.filter((line) => line.includes('Worker 异常退出')).length, 1);
    assert.equal(await judge.predict(Buffer.alloc(320, 1)), 0.73);
    assert.equal(await judge.predict(Buffer.alloc(320, 1)), -1);
    await waitFor(() => lines.filter((line) => line.includes('Worker 异常退出')).length === 2, '恢复后的崩溃应被单独记录');
    assert.equal(await judge.predict(Buffer.alloc(320, 1)), 0.73);
    assert.equal(readFileSync(startsPath, 'utf8'), '3');
    assert.equal(lines.filter((line) => line.includes('Worker 异常退出')).length, 2);
  } finally {
    judge.stop();
    removeFixtureDirectory(fixture.directory);
    rmSync(startsPath, { force: true });
  }
});

test('silent worker exit settles in-flight prediction as a failure', { timeout: 10_000 }, async () => {
  const fixture = createFixtureDirectory(`
    import { parentPort } from 'node:worker_threads';
    parentPort.on('message', (message) => {
      if (message.type === 'predict') process.exit(0);
    });
  `);
  const lines: string[] = [];
  const judge = new TurnJudge({ modelPath: fixture.modelPath, workerUrl: fixture.workerUrl, log: (line) => lines.push(line) });
  try {
    assert.equal(await judge.predict(Buffer.alloc(320, 1)), -1);
    await waitFor(() => lines.some((line) => line.includes('Worker 异常退出')), '静默退出应记录异常退出');
    assert.equal(lines.filter((line) => line.includes('Worker 异常退出')).length, 1);
  } finally {
    judge.stop();
    removeFixtureDirectory(fixture.directory);
  }
});

test('two consecutive worker crashes open the circuit and prevent another worker start', { timeout: 15_000 }, async () => {
  const startsPath = join(tmpdir(), `slice-b-turn-judge-circuit-${process.pid}-${performance.now()}.txt`);
  const fixture = createFixtureDirectory(`
    import { appendFileSync } from 'node:fs';
    import { parentPort } from 'node:worker_threads';
    const startsPath = ${JSON.stringify(startsPath)};
    appendFileSync(startsPath, 'start\\n');
    parentPort.on('message', (message) => {
      if (message.type === 'predict') throw new Error('fixture worker crash');
    });
  `);
  const lines: string[] = [];
  const judge = new TurnJudge({ modelPath: fixture.modelPath, workerUrl: fixture.workerUrl, log: (line) => lines.push(line) });
  try {
    assert.equal(await judge.predict(Buffer.alloc(320, 1)), -1);
    await waitFor(() => lines.filter((line) => line.includes('Worker 异常退出')).length === 1, '首次崩溃应收口');
    assert.equal(await judge.predict(Buffer.alloc(320, 1)), -1);
    await waitFor(() => lines.filter((line) => line.includes('Worker 异常退出')).length === 2, '第二次崩溃应收口');
    assert.equal(await judge.predict(Buffer.alloc(320, 1)), -1);
    assert.equal(countLines(startsPath), 2);
    assert.ok(lines.some((line) => line.includes('熔断')), lines.join('\n'));
  } finally {
    judge.stop();
    removeFixtureDirectory(fixture.directory);
    rmSync(startsPath, { force: true });
  }
});

test('non-finite probabilities fail safely and malformed or stale messages do not settle another request', { timeout: 10_000 }, async () => {
  const fixture = createFixtureDirectory(`
    import { parentPort } from 'node:worker_threads';
    let requestNumber = 0;
    parentPort.on('message', (message) => {
      if (message.type !== 'predict') return;
      requestNumber += 1;
      if (requestNumber === 1) parentPort.postMessage({ type: 'result', id: message.id, probability: Number.NaN });
      else if (requestNumber === 2) parentPort.postMessage({ type: 'result', id: message.id, probability: Number.POSITIVE_INFINITY });
      else if (requestNumber === 3) {
        parentPort.postMessage({ type: 'result', id: message.id + 100, probability: 0.1 });
        parentPort.postMessage({ type: 'result', id: message.id, probability: 0.65 });
      } else {
        parentPort.postMessage({ type: 'unexpected', id: message.id });
        parentPort.postMessage({ type: 'result', id: message.id, probability: 0.66 });
      }
    });
  `);
  const judge = new TurnJudge({ modelPath: fixture.modelPath, workerUrl: fixture.workerUrl, log: () => {} });
  try {
    assert.equal(await judge.predict(Buffer.alloc(320, 1)), -1);
    assert.equal(await judge.predict(Buffer.alloc(320, 2)), -1);
    assert.equal(await judge.predict(Buffer.alloc(320, 3)), 0.65);
    const malformedResult = await judge.predict(Buffer.alloc(320, 4));
    assert.equal(malformedResult, 0.66);
  } finally {
    judge.stop();
    removeFixtureDirectory(fixture.directory);
  }
});

test('a worker that cannot be started returns -1 without rejecting', { timeout: 10_000 }, async () => {
  const fixture = createFixtureDirectory('');
  const lines: string[] = [];
  const judge = new TurnJudge({
    modelPath: fixture.modelPath,
    workerUrl: new URL(pathToFileURL(join(fixture.directory, 'missing-worker.mjs')).href),
    log: (line) => lines.push(line),
  });
  try {
    assert.equal(await judge.predict(Buffer.alloc(320, 1)), -1);
    await waitFor(() => lines.some((line) => /worker|Worker/u.test(line)), '启动失败应写入 Worker 相关日志');
  } finally {
    judge.stop();
    removeFixtureDirectory(fixture.directory);
  }
});

test('worker log messages are forwarded to the configured logger', async () => {
  const fixture = createFixtureDirectory(`
    import { parentPort } from 'node:worker_threads';
    parentPort.postMessage({ type: 'log', line: '[turn-judge] custom-log' });
    parentPort.on('message', (message) => {
      if (message.type === 'predict') parentPort.postMessage({ type: 'result', id: message.id, probability: 0.67 });
    });
  `);
  const lines: string[] = [];
  const judge = new TurnJudge({ modelPath: fixture.modelPath, workerUrl: fixture.workerUrl, log: (line) => lines.push(line) });
  try {
    assert.equal(await judge.predict(Buffer.alloc(320, 1)), 0.67);
    assert.ok(lines.includes('[turn-judge] custom-log'), lines.join('\n'));
  } finally {
    judge.stop();
    removeFixtureDirectory(fixture.directory);
  }
});

test('worker model-load failures are logged and cached without worker-crash reports', async () => {
  const directory = mkdtempSync(join(tmpdir(), 'slice-b-turn-judge-corrupt-'));
  const modelPath = join(directory, 'corrupt.onnx');
  writeFileSync(modelPath, 'not an ONNX model');
  const lines: string[] = [];
  const judge = new TurnJudge({ modelPath, log: (line) => lines.push(line) });
  try {
    assert.equal(judge.mode, 'worker');
    assert.equal(await judge.predict(warmupSinePcm()), -1);
    assert.ok(lines.some((line) => line.includes('模型加载失败')), lines.join('\n'));
    assert.equal(await judge.predict(warmupSinePcm()), -1);
    assert.equal(lines.filter((line) => line.includes('模型加载失败')).length, 1);
    assert.equal(lines.filter((line) => line.includes('Worker 异常退出')).length, 0);
  } finally {
    judge.stop();
    removeFixtureDirectory(directory);
  }
});

test('TurnJudge worker entry points avoid top-level ONNX imports, wall-clock calls, and raw console logging', () => {
  const files = [new URL('../src/turn-judge.ts', import.meta.url)];
  const workerEntry = new URL('../src/turn-judge-worker.ts', import.meta.url);
  if (existsSync(workerEntry)) files.push(workerEntry);
  for (const file of files) {
    const source = readFileSync(file, 'utf8');
    assert.doesNotMatch(source, /^\s*import\s+[^\n]*from\s*['"]onnxruntime-node['"]/mu);
    assert.doesNotMatch(source, /\bDate\.now\s*\(/u);
    assert.doesNotMatch(source, /\bconsole\.(?:log|warn|error)\s*\(/u);
  }
});

test('filterWorkerExecArgv retains supported flags and removes Node test, eval, inspect, watch, and check flags', () => {
  const allowed = [
    '--experimental-strip-types',
    '--no-experimental-strip-types',
    '--experimental-transform-types',
    '--no-warnings',
    '--no-deprecation',
    '--enable-source-maps',
    '--import=register-a',
    '--loader=loader-a',
    '--experimental-loader=loader-b',
    '--require=require-a',
    '-r=require-b',
    '--conditions=development',
    '-C=custom',
    '--import', 'register-c',
    '--loader', 'loader-c',
    '--experimental-loader', 'loader-d',
    '--require', 'require-c',
    '-r', 'require-d',
    '--conditions', 'production',
    '-C', 'another',
  ];
  const input = [
    ...allowed,
    '--test',
    '--test-concurrency=4',
    '--test-name-pattern', 'named test',
    '-e', 'process.exit(1)',
    '--eval=process.exit(1)',
    '-p', '1',
    '--print=1',
    '--inspect',
    '--inspect-brk=9229',
    '--inspect-port', '9230',
    '--watch',
    '--watch-path=src',
    '--check',
    '-c',
    '--import',
    '--loader',
    '--experimental-loader',
    '--require',
    '-r',
    '--conditions',
    '-C',
  ];
  assert.deepEqual(filterWorkerExecArgv(input), allowed);
});

test('resolveTurnJudgeWorkerUrl selects worker extensions from the base URL pathname', () => {
  const tsBase = new URL('../src/turn-judge.ts', import.meta.url);
  const tsWorker = resolveTurnJudgeWorkerUrl(tsBase.href);
  assert.equal(tsWorker.pathname, new URL('./turn-judge-worker.ts', tsBase).pathname);

  const versionedTsBase = new URL(tsBase.href);
  versionedTsBase.search = '?v=1';
  const versionedTsWorker = resolveTurnJudgeWorkerUrl(versionedTsBase.href);
  assert.equal(versionedTsWorker.pathname, new URL('./turn-judge-worker.ts', tsBase).pathname);

  for (const extension of ['js', 'mjs']) {
    const base = new URL(`file:///virtual/voice/turn-judge.${extension}`);
    const worker = resolveTurnJudgeWorkerUrl(base.href);
    assert.equal(worker.pathname, '/virtual/voice/turn-judge-worker.js');
  }
});

test('inline mode remains usable and TURN_JUDGE_MODE selects the shared judge execution mode', { timeout: 120_000 }, async (t) => {
  const modelPath = getRealModelPath();
  if (modelPath === null) {
    t.skip('models/smart-turn-v3.2-cpu.onnx 不存在');
    return;
  }
  const inline = new TurnJudge({ modelPath, mode: 'inline' });
  try {
    assert.equal(inline.mode, 'inline');
    assert.ok(await inline.predict(warmupSinePcm()) >= 0);
    const pendingInline = [inline.predict(warmupSinePcm()), inline.predict(warmupSinePcm())];
    const stoppedAt = performance.now();
    inline.stop();
    const settledInline = await Promise.all(pendingInline);
    assert.deepEqual(settledInline, [-1, -1]);
    assert.ok(performance.now() - stoppedAt < 500, 'inline stop() 应立即收口在途与排队请求');
    assert.equal(await inline.predict(warmupSinePcm()), -1);
  } finally {
    inline.stop();
  }

  const workerLines: string[] = [];
  const workerJudge = await loadSharedTurnJudge({}, (line) => workerLines.push(line));
  try {
    assert.ok(workerJudge !== null);
    assert.equal(workerJudge.mode, 'worker');
    const ready = workerLines.find((line) => line.includes('已就绪'));
    assert.ok(ready !== undefined, workerLines.join('\n'));
    assert.ok(ready.includes('Smart Turn v3.2 进程内 ONNX'));
    assert.ok(ready.includes('Worker'));
    assert.match(ready, /p=0\.\d{3}/u);
  } finally {
    workerJudge?.stop();
  }

  const inlineLines: string[] = [];
  const configuredInline = await loadSharedTurnJudge(
    { TURN_JUDGE_MODE: ' INLINE ' },
    (line) => inlineLines.push(line),
  );
  try {
    assert.ok(configuredInline !== null);
    assert.equal(configuredInline.mode, 'inline');
    const ready = inlineLines.find((line) => line.includes('已就绪'));
    assert.ok(ready !== undefined, inlineLines.join('\n'));
    assert.ok(ready.includes('Smart Turn v3.2 进程内 ONNX'));
    assert.ok(ready.includes('inline'));
  } finally {
    configuredInline?.stop();
  }
});

