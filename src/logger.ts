/**
 * 人类可读的运维/诊断文本日志（human-readable text log）。
 *
 * 硬边界：本模块只输出给人看的文本行；零第三方依赖（不引入 pino / winston），
 * 不输出 JSON 日志行，不上报远端，也不设计 `flush()` / `close()`。机器可读的
 * 结构化事件继续走 `EVENTS` → `events.jsonl`，进程级审计出口仍归 `auditSlot`。
 *
 * 浏览器安全：不 import 任何 `node:*` 或第三方包；`process.env` 只在
 * `typeof process !== 'undefined'` 成立时读取。默认单调时钟直接使用全局
 * `performance.now()`（现代浏览器与 Node 22+ 都内置），绝不改写 `console.*`。
 *
 * 级别由 `MIAI_LOG_LEVEL` 控制（默认 `info`，非法值安全回退 `info`）；
 * `MIAI_LOG_TS=1` 时每行前置 `+000123ms `，前缀只在输出时拼装。
 */

export type LogLevel = 'debug' | 'info' | 'warn' | 'error' | 'silent';
export type EmittableLogLevel = Exclude<LogLevel, 'silent'>;

export interface LogRecord {
  readonly level: EmittableLogLevel;
  readonly scope: string | undefined;
  readonly message: string;
  readonly formatted: string;
}

export interface AppLoggerOptions {
  readonly level?: LogLevel;
  readonly timestamps?: boolean;
  readonly scope?: string;
  readonly env?: Readonly<Record<string, string | undefined>>;
  readonly now?: () => number;
  readonly origin?: number;
  readonly write?: (record: LogRecord) => void;
}

export interface AppLogger {
  readonly level: LogLevel;
  readonly timestamps: boolean;
  readonly scope: string | undefined;
  readonly sink: (line: string) => void;
  debug(scopeOrMsg: string, msg?: string): void;
  info(scopeOrMsg: string, msg?: string): void;
  warn(scopeOrMsg: string, msg?: string): void;
  error(scopeOrMsg: string, msg?: string): void;
  child(scope: string): AppLogger;
}

const LEVEL_ORDER: Readonly<Record<LogLevel, number>> = {
  debug: 10,
  info: 20,
  warn: 30,
  error: 40,
  silent: 50,
};

/** 全局单调时钟：浏览器与 Node 都内置，不读墙钟。 */
function monotonicNow(): number {
  return performance.now();
}

/** 进程内默认 sink 共用同一个原点，`MIAI_LOG_TS=1` 时前后行严格单调。 */
const DEFAULT_ORIGIN = monotonicNow();

/** 浏览器安全地取当前环境；没有 `process` 时返回 `undefined`。 */
function readProcessEnv(): Readonly<Record<string, string | undefined>> | undefined {
  return typeof process !== 'undefined' && process.env ? process.env : undefined;
}

/** 拼子作用域：父级为空则直接用子级，否则 `parent:child`。 */
function mergeScope(parent: string | undefined, scope: string): string {
  if (parent === undefined || parent === '') {
    return scope;
  }
  return `${parent}:${scope}`;
}

export function parseLogLevel(raw?: string): LogLevel {
  const normalized = raw?.trim().toLowerCase();
  switch (normalized) {
    case 'debug':
    case 'info':
    case 'warn':
    case 'error':
    case 'silent':
      return normalized;
    default:
      return 'info';
  }
}

/**
 * 级别词只在独立标记位置生效：行首/空白/括号/冒号包住的 `WARN` / `ERROR`。
 * 路径里的 `-warn-`、`_warn_`、`/error/` 是标识符，不是日志级别。
 */
const WARN_MARKER = /(?:^|[\s()\[\]（）【】:：])WARN(?:$|[\s()\[\]（）【】:：])/iu;
const ERROR_MARKER = /(?:^|[\s()\[\]（）【】:：])ERROR(?:$|[\s()\[\]（）【】:：])/iu;

/**
 * 启动横幅描述的是配置，不是发生的事件：括号里的「超时」「退回」是参数语义。
 * 这类行永远按 info 输出，不能因为解释文字触发 warn。
 */
function isStartupConfigLine(line: string): boolean {
  if (line.includes('✗') || line.includes('⚠')) {
    return false;
  }
  return /^\s*语义判停\s+开（END 标签/u.test(line)
    || /^\s*快车道\s+投机=/u.test(line);
}

export function classifyLogLine(line: string): EmittableLogLevel {
  // 先认明确的对话转写 / ASR 中间流前缀：用户说出「失败」「超时」等词不应在 warn 级泄漏常规对话。
  if (/^\s*…\s/u.test(line)) {
    return 'debug';
  }
  if (/^\s*(?:---\s*本轮\s*---\s*$|句\s+\d+\s+"|文本\s+")/u.test(line)) {
    return 'info';
  }
  if (isStartupConfigLine(line)) {
    return 'info';
  }
  if (
    line.includes('✗')
    || ERROR_MARKER.test(line)
    || /^\s*\[ffmpeg\]/i.test(line)
    || line.includes('Outbox 结算未生效')
  ) {
    return 'error';
  }
  if (
    line.includes('⚠')
    || line.includes('警告')
    || line.includes('失败')
    || line.includes('超时')
    || line.includes('异常')
    || line.includes('拒绝')
    || line.includes('丢弃')
    || line.includes('退回')
    || line.includes('未就绪')
    || line.includes('冲突')
    || (line.includes('TLS 证书') && line.includes('到期'))
    || WARN_MARKER.test(line)
  ) {
    return 'warn';
  }
  return 'info';
}

/** 默认出口：调用时才读全局 `console`，不在模块加载期缓存绑定。 */
function writeToConsole(record: LogRecord): void {
  if (record.level === 'error') {
    console.error(record.formatted);
  } else if (record.level === 'warn') {
    console.warn(record.formatted);
  } else {
    console.log(record.formatted);
  }
}

export function createLogger(options?: AppLoggerOptions): AppLogger {
  const env = options?.env ?? readProcessEnv();
  const level = options?.level ?? parseLogLevel(env?.['MIAI_LOG_LEVEL']);
  const timestamps = options?.timestamps ?? (env?.['MIAI_LOG_TS'] === '1');
  const now = options?.now ?? monotonicNow;
  const origin = options?.origin ?? now();
  const scope = options?.scope;
  const write = options?.write ?? writeToConsole;

  const emit = (
    recordLevel: EmittableLogLevel,
    recordScope: string | undefined,
    message: string,
  ): void => {
    if (LEVEL_ORDER[recordLevel] < LEVEL_ORDER[level]) {
      return;
    }
    const body = recordScope === undefined || recordScope === ''
      ? message
      : `[${recordScope}] ${message}`;
    const formatted = timestamps
      ? `+${String(Math.max(0, Math.round(now() - origin))).padStart(6, '0')}ms ${body}`
      : body;
    write({ level: recordLevel, scope: recordScope, message, formatted });
  };

  const logAt = (recordLevel: EmittableLogLevel) => (
    scopeOrMsg: string,
    msg?: string,
  ): void => {
    if (msg !== undefined) {
      emit(recordLevel, mergeScope(scope, scopeOrMsg), msg);
      return;
    }
    emit(recordLevel, scope, scopeOrMsg);
  };

  return {
    level,
    timestamps,
    scope,
    sink: (line: string): void => {
      emit(classifyLogLine(line), scope, line);
    },
    debug: logAt('debug'),
    info: logAt('info'),
    warn: logAt('warn'),
    error: logAt('error'),
    child: (childScope: string): AppLogger => createLogger({
      level,
      timestamps,
      scope: mergeScope(scope, childScope),
      now,
      origin,
      write,
    }),
  };
}

export function defaultLogSink(line: string): void {
  const env = readProcessEnv();
  const minLevel = parseLogLevel(env?.['MIAI_LOG_LEVEL']);
  const recordLevel = classifyLogLine(line);
  if (LEVEL_ORDER[recordLevel] < LEVEL_ORDER[minLevel]) {
    return;
  }
  const formatted = env?.['MIAI_LOG_TS'] === '1'
    ? `+${String(Math.max(0, Math.round(monotonicNow() - DEFAULT_ORIGIN))).padStart(6, '0')}ms ${line}`
    : line;
  writeToConsole({
    level: recordLevel,
    scope: undefined,
    message: line,
    formatted,
  });
}
