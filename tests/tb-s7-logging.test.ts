import assert from 'node:assert/strict';
import { closeSync, mkdtempSync, openSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { asCommitSeq, asTurnNo } from '../src/causal.ts';
import { SessionArchive } from '../src/archive.ts';
import { CascadeVoiceEngine } from '../src/engines/cascade-voice-engine.ts';
import type { TurnInput } from '../src/engine-contract.ts';
import { CascadeAgent } from '../src/pipelines/cascade-agent.ts';
import { AsrFront } from '../src/voice/asr-front.ts';
import {
  classifyLogLine,
  createLogger,
  defaultLogSink,
  parseLogLevel,
} from '../src/logger.ts';
import type { LogRecord } from '../src/logger.ts';
import type { AgentProvider, TtsProvider } from '../src/providers.ts';
import { loadAuthenticator } from '../src/runtime/env-bootstrap.ts';
import { buildAgent } from '../src/runtime/providers-factory.ts';

function stripComments(source: string, removeStrings = false): string {
  let output = '';
  let state: 'code' | 'line-comment' | 'block-comment' | 'string' = 'code';
  let quote = '';

  for (let index = 0; index < source.length; index += 1) {
    const current = source[index]!;
    const next = source[index + 1];

    if (state === 'line-comment') {
      if (current === '\n') {
        output += '\n';
        state = 'code';
      }
      continue;
    }

    if (state === 'block-comment') {
      if (current === '*' && next === '/') {
        output += ' ';
        index += 1;
        state = 'code';
      } else if (current === '\n') {
        output += '\n';
      }
      continue;
    }

    if (state === 'string') {
      output += removeStrings && current !== '\n' ? ' ' : current;
      if (current === '\\' && index + 1 < source.length) {
        index += 1;
        output += removeStrings && source[index] !== '\n' ? ' ' : source[index];
      } else if (current === quote) {
        state = 'code';
      }
      continue;
    }

    if (current === '/' && next === '/') {
      output += ' ';
      index += 1;
      state = 'line-comment';
      continue;
    }

    if (current === '/' && next === '*') {
      output += ' ';
      index += 1;
      state = 'block-comment';
      continue;
    }

    if (current === '\'' || current === '"' || current === '`') {
      quote = current;
      state = 'string';
      output += removeStrings ? ' ' : current;
      continue;
    }

    output += current;
  }

  return output;
}

function leadingComment(source: string): string {
  const text = source.replace(/^\uFEFF/u, '');
  let index = 0;

  while (/\s/u.test(text[index] ?? '')) {
    index += 1;
  }

  if (text.startsWith('/*', index)) {
    const end = text.indexOf('*/', index + 2);
    return end === -1 ? text.slice(index) : text.slice(index, end + 2);
  }

  if (text.startsWith('//', index)) {
    const start = index;
    while (text.startsWith('//', index)) {
      const end = text.indexOf('\n', index);
      if (end === -1) {
        return text.slice(start);
      }
      index = end + 1;
      while (text[index] === ' ' || text[index] === '\t') {
        index += 1;
      }
    }
    return text.slice(start, index);
  }

  return '';
}

function makeAsrFrontPorts(
  now: () => number,
  lastVoicedAtMs: () => number,
  log?: (line: string) => void,
) {
  const ports = {
    now,
    lastVoicedAtMs,
    isSpeaking: () => false,
    generation: () => 0,
    dispatch: () => [],
    notePartial: () => {},
    userPartial: () => {},
    emitAsr: () => {},
    archive: () => {},
    decodeSettled: () => {},
  };

  return log === undefined ? ports : { ...ports, log };
}

test('TB-A1.1 logger header contract, level parsing, classification, and browser-safe imports', () => {
  const loggerSource = readFileSync(new URL('../src/logger.ts', import.meta.url), 'utf8');
  const header = leadingComment(loggerSource);

  assert.match(header, /EVENTS/u);
  assert.match(header, /events\.jsonl/u);
  assert.match(header, /auditSlot/u);
  assert.match(header, /(?:human|人类)/iu);
  assert.match(header, /JSON/iu);

  const loggerCode = stripComments(loggerSource);
  assert.doesNotMatch(
    loggerCode,
    /\b(?:from\s*|import\s*\(\s*|require\s*\(\s*)['"](?:pino|winston|node:)/u,
  );
  assert.doesNotMatch(loggerCode, /\bimport\s*['"](?:pino|winston|node:)/u);
  assert.match(loggerCode, /typeof\s+process\s*!==\s*['"]undefined['"]/u);

  const validLevels = ['debug', 'info', 'warn', 'error', 'silent'] as const;
  for (const level of validLevels) {
    assert.equal(parseLogLevel(level), level);
    assert.equal(parseLogLevel(`  ${level.toUpperCase()}  `), level);
  }

  assert.equal(parseLogLevel(undefined), 'info');
  assert.equal(parseLogLevel(''), 'info');
  assert.equal(parseLogLevel(' \t '), 'info');
  assert.equal(parseLogLevel('verbose'), 'info');

  const expectedByLine = new Map<string, string>([
    ['  ✗ 插话闸   两把时钟不同源', 'error'],
    ['[ffmpeg] broken pipe', 'error'],
    ['  播报    Outbox 结算未生效', 'error'],
    ['ERROR upstream failed', 'error'],
    ['  档案    写入失败', 'warn'],
    ['  连接    超时', 'warn'],
    ['  ⚠ 警告', 'warn'],
    ['WARN quota low', 'warn'],
    ['  回溯    异常', 'warn'],
    ['  状态    拒绝', 'warn'],
    ['  帧      丢弃', 'warn'],
    ['  模型    退回', 'warn'],
    ['  设备    未就绪', 'warn'],
    ['  账本    冲突', 'warn'],
    ['  … 你好', 'debug'],
    ['  … 失败了超时了', 'debug'],
    ['--- 本轮 ---', 'info'],
    ['  句 1  "你好"', 'info'],
    ['  句 2  "失败了，超时异常"', 'info'],
    ['  文本    "你好"', 'info'],
    ['  文本    "今天任务失败了"', 'info'],
  ]);

  for (const [line, expected] of expectedByLine) {
    assert.equal(classifyLogLine(line), expected, line);
  }
});

test('TB-A1.1 level filtering, child scopes, monotonic timestamps, and console preservation', () => {
  const origLog = console.log;
  const origWarn = console.warn;
  const origError = console.error;
  const records: LogRecord[] = [];
  let fakeNow = 1000;

  const logger = createLogger({
    env: { MIAI_LOG_LEVEL: 'warn', MIAI_LOG_TS: '1' },
    now: () => fakeNow,
    origin: 1000,
    write: (record) => records.push(record),
  });

  assert.equal(console.log, origLog);
  assert.equal(console.warn, origWarn);
  assert.equal(console.error, origError);

  fakeNow = 1234;
  logger.debug('voice', '过滤调试');
  logger.info('voice', '过滤信息');
  logger.sink('--- 本轮 ---');
  logger.sink('  … 你好');
  logger.sink('  句 1  "你好"');
  assert.equal(records.length, 0);

  logger.warn('voice', '缓冲满');
  logger.error('voice', '解码失败');
  logger.sink('  ✗ ASR: 断连');
  logger.sink('  档案    写入失败');

  assert.equal(records.length, 4);
  assert.deepEqual(records.map((record) => record.level), ['warn', 'error', 'error', 'warn']);
  for (const record of records) {
    assert.match(record.formatted, /^\+000234ms /u);
    assert.doesNotMatch(record.formatted, /^\s*\{/u);
  }
  assert.equal(records[0]!.scope, 'voice');
  assert.equal(records[1]!.scope, 'voice');
  assert.match(records[0]!.formatted, /^\+000234ms \[voice\] /u);
  assert.match(records[1]!.formatted, /^\+000234ms \[voice\] /u);
  assert.equal(records[0]!.message, '缓冲满');
  assert.equal(records[1]!.message, '解码失败');

  const child = logger.child('voice').child('asr');
  child.warn('重试');

  assert.equal(records.length, 5);
  assert.equal(records[4]!.scope, 'voice:asr');
  assert.equal(records[4]!.message, '重试');
  assert.match(records[4]!.formatted, /^\+000234ms \[voice:asr\] 重试$/u);

  const silentRecords: LogRecord[] = [];
  const silentLogger = createLogger({
    level: 'silent',
    write: (record) => silentRecords.push(record),
  });
  silentLogger.debug('debug');
  silentLogger.info('info');
  silentLogger.warn('warn');
  silentLogger.error('error');
  silentLogger.sink('✗ fatal');
  assert.equal(silentRecords.length, 0);

  const debugRecords: LogRecord[] = [];
  const debugLogger = createLogger({
    level: 'debug',
    write: (record) => debugRecords.push(record),
  });
  debugLogger.debug('debug');
  debugLogger.info('info');
  debugLogger.warn('warn');
  debugLogger.error('error');
  debugLogger.sink('✗ fatal');
  assert.deepEqual(debugRecords.map((record) => record.level), [
    'debug',
    'info',
    'warn',
    'error',
    'error',
  ]);

  // Verify default console-backed logger never mutates console.* even after emitting with MIAI_LOG_TS=1.
  const consoleLogger = createLogger({
    env: { MIAI_LOG_LEVEL: 'silent', MIAI_LOG_TS: '1' },
  });
  consoleLogger.debug('d');
  consoleLogger.info('i');
  consoleLogger.warn('w');
  consoleLogger.error('e');
  assert.equal(console.log, origLog);
  assert.equal(console.warn, origWarn);
  assert.equal(console.error, origError);
});

test('TB-A1.2 main removes installLogClock, loads dotenv before createLogger, and wires sink', () => {
  const mainSource = readFileSync(new URL('../src/main.ts', import.meta.url), 'utf8');
  const mainCode = stripComments(mainSource);

  assert.doesNotMatch(mainCode, /\binstallLogClock\b/u);
  assert.doesNotMatch(mainCode, /\bconsole\s*\.\s*log\s*=/u);
  assert.match(
    mainCode,
    /\bimport\s+(?:type\s+)?\{[^}]*\bcreateLogger\b[^}]*\}\s+from\s+['"]\.\/logger\.ts['"]/u,
  );
  const dotenvIdx = mainCode.indexOf('loadDotEnv()');
  const createLoggerIdx = mainCode.indexOf('createLogger(');
  assert.ok(dotenvIdx >= 0 && createLoggerIdx > dotenvIdx, 'loadDotEnv() must run before createLogger()');
  assert.match(mainCode, /\bappLogger\s*\.\s*sink\b/u);
  assert.match(mainCode, /\brunVoiceServer\s*\(\s*\{[\s\S]*?\blog\b/u);
  assert.match(mainCode, /\bstartKeepalive\s*\(\s*\{[\s\S]*?\blog\b/u);
});

test('TB-A2.1 hot-path voice modules and server contain no bare console calls', () => {
  const files = [
    '../src/voice/connection.ts',
    '../src/voice/device-io.ts',
    '../src/voice/asr-front.ts',
    '../src/voice/server.ts',
  ];

  for (const file of files) {
    const source = readFileSync(new URL(file, import.meta.url), 'utf8');
    assert.doesNotMatch(stripComments(source, true), /\bconsole\s*\./u, file);
  }
});

test('TB-A2.1 warn-level AsrFront suppresses normal dialogue and reports a clock mismatch', (t) => {
  const originalLog = console.log;
  const originalWarn = console.warn;
  const originalError = console.error;
  const originalLevel = process.env['MIAI_LOG_LEVEL'];
  const originalTs = process.env['MIAI_LOG_TS'];
  t.after(() => {
    console.log = originalLog;
    console.warn = originalWarn;
    console.error = originalError;
    if (originalLevel === undefined) delete process.env['MIAI_LOG_LEVEL'];
    else process.env['MIAI_LOG_LEVEL'] = originalLevel;
    if (originalTs === undefined) delete process.env['MIAI_LOG_TS'];
    else process.env['MIAI_LOG_TS'] = originalTs;
  });

  const records: LogRecord[] = [];
  const logger = createLogger({
    env: { MIAI_LOG_LEVEL: 'warn' },
    write: (record) => records.push(record),
  });

  let now = 1_700_000_000_100;
  let lastVoicedAtMs = 1_700_000_000_000;
  const front = new AsrFront(
    makeAsrFrontPorts(() => now, () => lastVoicedAtMs, logger.sink),
  );

  // Even when the user says words like "失败" or "超时", dialogue lines stay debug/info and are suppressed at warn.
  front.onPartial('今天任务失败了');
  front.onSentence('今天任务失败了有点超时', 1, asCommitSeq(1));
  assert.equal(records.length, 0);

  now = 1_700_000_000_200;
  lastVoicedAtMs = 500;
  front.onSentence('补一句', 2, asCommitSeq(2));

  assert.equal(records.length, 1);
  assert.equal(records[0]!.level, 'error');
  assert.match(records[0]!.message, /两把时钟不同源/u);

  const infoCaptured: string[] = [];
  const warnCaptured: string[] = [];
  const errorCaptured: string[] = [];
  console.log = (...args: Parameters<typeof console.log>) => {
    infoCaptured.push(args.map(String).join(' '));
  };
  console.warn = (...args: Parameters<typeof console.warn>) => {
    warnCaptured.push(args.map(String).join(' '));
  };
  console.error = (...args: Parameters<typeof console.error>) => {
    errorCaptured.push(args.map(String).join(' '));
  };

  process.env['MIAI_LOG_LEVEL'] = 'info';
  delete process.env['MIAI_LOG_TS'];

  const defaultFront = new AsrFront(
    makeAsrFrontPorts(() => 1_700_000_000_200, () => 500),
  );
  defaultFront.onSentence('先记定稿时刻', 1, asCommitSeq(1));
  defaultFront.onSentence('默认日志路径', 2, asCommitSeq(2));
  assert.ok(errorCaptured.some((line) => line.includes('两把时钟不同源')));

  infoCaptured.length = 0;
  warnCaptured.length = 0;
  errorCaptured.length = 0;
  defaultLogSink('--- 本轮 ---');
  defaultLogSink('  档案    写入失败');
  defaultLogSink('  ✗ 默认错误行');
  assert.equal(infoCaptured.length, 1);
  assert.equal(warnCaptured.length, 1);
  assert.equal(errorCaptured.length, 1);

  infoCaptured.length = 0;
  warnCaptured.length = 0;
  errorCaptured.length = 0;
  process.env['MIAI_LOG_LEVEL'] = 'warn';
  defaultLogSink('--- 本轮 ---');
  defaultLogSink('  … 失败了');
  defaultLogSink('  档案    写入失败');
  defaultLogSink('  ✗ 默认错误行');
  assert.equal(infoCaptured.length, 0);
  assert.equal(warnCaptured.length, 1);
  assert.equal(errorCaptured.length, 1);
});

test('TB-A2.2 CascadeVoiceEngine logs ask and synthesis failures while completing responses', async () => {
  const turn: TurnInput = {
    no: asTurnNo(1),
    text: '测试语音引擎',
    baseCommitSeq: asCommitSeq(0),
    startedAtMs: 0,
    hasImage: false,
  };

  const silentTts: TtsProvider = {
    name: 'stub-tts',
    sampleRate: 24_000,
    async *synthesize() {},
  };

  const askLogs: string[] = [];
  const askFailureEngine = new CascadeVoiceEngine({
    isReady: () => true,
    ask: async () => {
      throw new Error('llm boom');
    },
    tts: silentTts,
    log: (line) => askLogs.push(line),
  });

  const askEvents: { readonly type: string }[] = [];
  await assert.doesNotReject(async () => {
    for await (const event of askFailureEngine.respond(turn, new AbortController().signal)) {
      askEvents.push(event);
    }
  });
  assert.ok(askEvents.some((event) => event.type === 'done'));
  assert.ok(askLogs.some((line) => line.includes('✗') && line.includes('llm boom')));

  const failingTts: TtsProvider = {
    name: 'failing-tts',
    sampleRate: 24_000,
    async *synthesize() {
      throw new Error('tts boom');
    },
  };

  const ttsLogs: string[] = [];
  const ttsFailureEngine = new CascadeVoiceEngine({
    isReady: () => true,
    ask: async () => ({ text: '你好', speech: '你好' }),
    tts: failingTts,
    log: (line) => ttsLogs.push(line),
  });
  const events: { readonly type: string }[] = [];

  await assert.doesNotReject(async () => {
    for await (const event of ttsFailureEngine.respond(turn, new AbortController().signal)) {
      events.push(event);
    }
  });
  assert.ok(events.some((event) => event.type === 'done'));
  assert.ok(ttsLogs.some((line) => line.includes('✗') && line.includes('tts boom')));
});

test('TB-A2.2 SessionArchive logs only once when event writes fail with EBADF', async (t) => {
  const rootDir = mkdtempSync(join(tmpdir(), 'tb-s7-archive-'));
  const logs: string[] = [];
  let archive: Awaited<ReturnType<typeof SessionArchive.open>> | undefined;

  t.after(async () => {
    try {
      await archive?.close();
    } finally {
      rmSync(rootDir, { recursive: true, force: true });
    }
  });

  archive = await SessionArchive.open(
    {
      rootDir,
      tag: 'test',
      maxBytesPerSegment: 1024 * 1024,
      keepSessions: 2,
      log: (line) => logs.push(line),
    },
    {},
  );

  const segment = (archive as unknown as { segment: { events: number } }).segment;
  const originalEventsFd = segment.events;
  const invalidFd = openSync(join(rootDir, 'closed-events-fd'), 'w');
  closeSync(invalidFd);
  segment.events = invalidFd;

  try {
    assert.doesNotThrow(() => archive!.event('test.ev', { n: 1 }));
    assert.doesNotThrow(() => archive!.event('test.ev', { n: 2 }));
  } finally {
    segment.events = originalEventsFd;
  }

  const failures = logs.filter((line) => line.includes('✗'));
  assert.equal(failures.length, 1);
  assert.match(failures[0]!, /(?:写入|write)/iu);

  // Audio stream write failure & throwing log callback must also stay isolated.
  const throwingRoot = mkdtempSync(join(tmpdir(), 'tb-s7-archive-throw-'));
  let throwingArchive: ReturnType<typeof SessionArchive.open> = null;
  let throwOnLog = true;
  t.after(() => {
    throwOnLog = false;
    try {
      throwingArchive?.close();
    } finally {
      rmSync(throwingRoot, { recursive: true, force: true });
    }
  });
  throwingArchive = SessionArchive.open(
    {
      rootDir: throwingRoot,
      tag: 'throw-log',
      maxBytesPerSegment: 1024 * 1024,
      keepSessions: 2,
      log: () => {
        if (throwOnLog) {
          throw new Error('sink exploded');
        }
      },
    },
    {},
  );
  assert.ok(throwingArchive !== null);
  const throwingSeg = (throwingArchive as unknown as { segment: { sbc: number } }).segment;
  const origSbc = throwingSeg.sbc;
  const badSbcFd = openSync(join(throwingRoot, 'closed-sbc-fd'), 'w');
  closeSync(badSbcFd);
  throwingSeg.sbc = badSbcFd;
  try {
    assert.doesNotThrow(() => throwingArchive!.sbc(Buffer.from([1, 2, 3, 4])));
  } finally {
    throwingSeg.sbc = origSbc;
  }
});

test('TB-A2.2 CascadeAgent isolates audit sink failures without aborting fast-lane reply', async () => {
  const logs: string[] = [];
  let innerCalls = 0;
  const inner: AgentProvider = {
    name: 'stub-inner',
    async reply() {
      innerCalls += 1;
      return { text: '内层答案', speech: '内层答案', emotion: 'neutral' };
    },
  };
  const sseBody = 'data: {"choices":[{"delta":{"content":"你好呀"}}]}\n\ndata: [DONE]\n\n';
  const sseFetch: typeof fetch = (async () =>
    new Response(sseBody, {
      status: 200,
      headers: { 'content-type': 'text/event-stream' },
    })) as typeof fetch;

  const agent = new CascadeAgent({
    inner,
    apiKey: 'test-key',
    maxChars: 14,
    speculate: false,
    fetchImpl: sseFetch,
    log: (line) => logs.push(line),
    audit: () => {
      throw new Error('audit sink exploded');
    },
  });

  const reply = await agent.reply('你好');
  assert.equal(reply.text, '你好呀');
  assert.equal(innerCalls, 0);
  assert.ok(
    logs.some((line) => line.includes('审计') && line.includes('✗') && line.includes('audit sink exploded')),
    `expected audit isolation log, got: ${logs.join(' | ')}`,
  );

  // Even a non-stringifiable null-prototype thrown value must stay isolated.
  const nullProtoAgent = new CascadeAgent({
    inner,
    apiKey: 'test-key',
    maxChars: 14,
    speculate: false,
    fetchImpl: sseFetch,
    log: (line) => logs.push(line),
    audit: () => {
      throw Object.create(null);
    },
  });
  const reply2 = await nullProtoAgent.reply('你好');
  assert.equal(reply2.text, '你好呀');
});

test('TB-S7.1 classifyLogLine keeps path tokens and startup banners out of warn/error', () => {
  const expected = new Map<string, string>([
    ['agent     dsh  workDir=/tmp/tau2-run-dsh-warn-17  dsh=/usr/local/bin/dsh  mode=sdk', 'info'],
    ['agent     dsh  workDir=/tmp/tau2-run-error-17', 'info'],
    ['  workDir  /tmp/my-error-dir', 'info'],
    ['  workDir  /tmp/_warn_/logs', 'info'],
    ['  语义判停  开（END 标签，与静候窗重叠，超时按「说完了」）  SEMANTIC_END_TAG=0 关闭', 'info'],
    ['  快车道    投机=关 → 退回串行（宿主没有 session/cancel，作废不了在途那一轮）', 'info'],
    ['WARN quota low', 'warn'],
    ['[WARN] slow', 'warn'],
    ['WARN: quota low', 'warn'],
    ['ERROR upstream failed', 'error'],
    ['[ERROR] boom', 'error'],
    ['ERROR: upstream failed', 'error'],
    ['  判停    ✗ 语义判停超时（400 ms）', 'error'],
    ['TLS 证书 2027-02-11 到期（还剩 12 天），记得安排轮换。', 'warn'],
  ]);

  for (const [line, level] of expected) {
    assert.equal(classifyLogLine(line), level, line);
  }
});

test('TB-S7.2 logger-owned runtime modules never bypass the sink with console.log', () => {
  const files = [
    '../src/runtime/providers-factory.ts',
    '../src/runtime/env-bootstrap.ts',
    '../src/runtime/pipeline-assembly.ts',
    '../src/voice/handshake.ts',
  ];

  for (const file of files) {
    const code = stripComments(readFileSync(new URL(file, import.meta.url), 'utf8'));
    assert.doesNotMatch(code, /\bconsole\s*\.\s*log\s*\(/u, file);
  }
});

test('TB-S7.3 loadAuthenticator sends its startup banner to the injected sink', (t) => {
  const dir = mkdtempSync(join(tmpdir(), 'tb-s7-auth-'));
  const tokens = join(dir, 'tokens.txt');
  writeFileSync(tokens, `${'a'.repeat(64)}\n`, 'utf8');
  const previous = process.env['MIAI_TOKENS'];
  process.env['MIAI_TOKENS'] = tokens;
  t.after(() => {
    if (previous === undefined) delete process.env['MIAI_TOKENS'];
    else process.env['MIAI_TOKENS'] = previous;
    rmSync(dir, { recursive: true, force: true });
  });

  const lines: string[] = [];
  const authenticate = loadAuthenticator((line) => lines.push(line));
  assert.equal(typeof authenticate, 'function');
  assert.ok(
    lines.some((line) => line.includes('鉴权') && line.includes('1 个设备 token')),
    `expected auth banner, got: ${lines.join(' | ')}`,
  );
});

test('TB-S7.4 buildAgent sends session and live-stream lines to dsh.log', async (t) => {
  const dir = mkdtempSync(join(tmpdir(), 'tb-s7-agent-'));
  const lines: string[] = [];
  const bundle = await buildAgent('dsh', {
    workDir: dir,
    useSdk: false,
    provider: 'deepseek-official',
    model: 'deepseek-flash',
    log: (line) => lines.push(line),
  }, null);
  t.after(() => {
    bundle.dsh?.stop();
    rmSync(dir, { recursive: true, force: true });
  });

  const session = bundle.dsh;
  assert.ok(session !== null);
  session.onLive?.({ type: 'start', text: '流式输出' });
  session.onLive?.({ type: 'end', streaming: true, tokens: 4 });
  assert.ok(
    lines.some((line) => line.includes('释放前') && line.includes('流式输出')),
    `expected session start line, got: ${lines.join(' | ')}`,
  );
  assert.ok(
    lines.some((line) => line.includes('交付') && line.includes('4 token')),
    `expected session end line, got: ${lines.join(' | ')}`,
  );
});

test('TB-S7.5 buildStt/buildTts route diagnostics through their log parameter', () => {
  const source = stripComments(
    readFileSync(new URL('../src/runtime/providers-factory.ts', import.meta.url), 'utf8'),
  );
  const sttStart = source.indexOf('export async function buildStt');
  const ttsStart = source.indexOf('export async function buildTts');
  const agentStart = source.indexOf('export async function buildAgent');
  assert.ok(sttStart >= 0 && ttsStart > sttStart && agentStart > ttsStart);

  const stt = source.slice(sttStart, ttsStart);
  assert.match(stt, /log:\s*\(line: string\) => void = defaultLogSink/u);
  assert.equal((stt.match(/log\(`  \[asr\] \$\{line\}`\)/gu) ?? []).length, 4);

  const tts = source.slice(ttsStart, agentStart);
  assert.match(tts, /log:\s*\(line: string\) => void = defaultLogSink/u);
  assert.match(tts, /log: \(line\) => \{ log\(line\); \}/u);

  const agent = source.slice(agentStart);
  assert.match(agent, /dsh\.log\(`  \[session\] \$\{l\}`\)/u);
  assert.ok((agent.match(/dsh\.log\(/gu) ?? []).length >= 3);
});

