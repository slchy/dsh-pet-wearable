/**
 * 后台执行错误的结构化分类与中文口播映射（CLI 与 Web 共享，零 Node 依赖）。
 */

export type BackendErrorCategory =
  | 'billing_quota'
  | 'rate_limit'
  | 'upstream_unavailable'
  | 'timeout'
  | 'cancelled'
  | 'unknown';

export interface ClassifiedBackendError {
  readonly category: BackendErrorCategory;
  readonly userSpeech: string;
  readonly rawDetail: string;
  readonly status?: number;
  readonly remoteCode?: string | number;
}

export const BACKEND_FAILURE_SPEECH: Readonly<Record<BackendErrorCategory, string>> = {
  billing_quota: '后台服务余额不足，刚才那个任务暂时没法查。',
  rate_limit: '后台服务现在请求太频繁，刚才那个任务没查成，稍后再试试。',
  upstream_unavailable: '后台服务暂时连不上，刚才那个任务没查成，稍后再试试。',
  timeout: '刚才那个任务查得太久超时了，稍后可以再让我试一次。',
  cancelled: '刚才那个任务已经取消了。',
  unknown: '刚才那个任务没跑成，稍后可以再让我试一次。',
};

/** 错误链最多追这么多层 `cause`，超出的部分不再读取（防深链与循环引用）。 */
const MAX_CAUSE_DEPTH = 16;

const BILLING_REMOTE_CODES: ReadonlySet<string> = new Set([
  'insufficient_balance',
  'insufficient_quota',
  'billing_hard_limit_reached',
  'quota_exceeded',
  'payment_required',
]);

const RATE_LIMIT_REMOTE_CODES: ReadonlySet<string> = new Set([
  'rate_limit',
  'rate_limit_exceeded',
  'too_many_requests',
]);

const TIMEOUT_CODES: ReadonlySet<string> = new Set(['DSH_TIMEOUT']);

const UPSTREAM_CODES: ReadonlySet<string> = new Set([
  'DSH_DISCONNECTED',
  'DSH_NOT_READY',
]);

const NETWORK_ERROR_CODES: ReadonlySet<string> = new Set([
  'ECONNREFUSED',
  'ECONNRESET',
  'ENOTFOUND',
  'EAI_AGAIN',
  'ETIMEDOUT',
  'UND_ERR_CONNECT_TIMEOUT',
]);

const ABORT_CODES: ReadonlySet<string> = new Set([
  'ABORT_ERR',
  'ABORTED',
  'ABORTED_BEFORE_DISPATCH',
  'TURN_ABORTED',
]);

const ABORT_REMOTE_CODES: ReadonlySet<string> = new Set([
  'abort_err',
  'aborted',
  'aborted_before_dispatch',
  'turn_aborted',
]);

const BILLING_TEXT_PATTERNS: readonly (string | RegExp)[] = [
  /(?<![0-9a-z_])402(?![0-9a-z_])/,
  'insufficient balance',
  'insufficient_balance',
  'insufficient_quota',
  'payment required',
  '余额不足',
  '欠费',
  '额度已用尽',
];

const RATE_LIMIT_TEXT_PATTERNS: readonly (string | RegExp)[] = [
  /(?<![0-9a-z_])429(?![0-9a-z_])/,
  'rate limit',
  'rate_limit',
  'too many requests',
  '限流',
  '请求过于频繁',
];

const TIMEOUT_TEXT_PATTERNS: readonly (string | RegExp)[] = [
  'timeout',
  'timed out',
  /(?<![0-9a-z_])(?:504|408)(?![0-9a-z_])/,
  '超时',
];

const UPSTREAM_TEXT_PATTERNS: readonly (string | RegExp)[] = [
  /(?<![0-9a-z_])5\d{2}(?![0-9a-z_])/,
  'bad gateway',
  'service unavailable',
  'internal server error',
  'econnrefused',
  'econnreset',
  'enotfound',
  'eai_again',
  'etimedout',
  'network error',
  'fetch failed',
  'disconnected',
  '服务不可用',
  '连接断开',
];

const CANCELLED_TEXT_PATTERNS: readonly (string | RegExp)[] = [
  'cancelled',
  'canceled',
  'aborted',
  '已取消',
];

interface ErrorNodeFields {
  readonly status?: number;
  readonly remoteCode?: string | number;
  readonly kind?: string;
  readonly code?: string;
  readonly name?: string;
  readonly message: string;
}

interface ErrorChain {
  readonly nodes: readonly ErrorNodeFields[];
  readonly rawDetail: string;
  readonly text: string;
}

/** 读属性绝不抛异常：getter / Proxy 抛错时按缺失处理。 */
function readProperty(target: object, key: string): unknown {
  try {
    return (target as unknown as Record<string, unknown>)[key];
  } catch {
    return undefined;
  }
}

function readNonEmptyString(target: object, key: string): string | undefined {
  const value = readProperty(target, key);
  if (typeof value !== 'string') return undefined;
  const text = value.trim();
  return text === '' ? undefined : text;
}

/** 只接受有限正整数，其余（负数、0、小数、NaN、字符串）一律视为没有。 */
function readStatus(target: object): number | undefined {
  const value = readProperty(target, 'status');
  if (typeof value !== 'number') return undefined;
  if (!Number.isFinite(value) || !Number.isInteger(value) || value <= 0) return undefined;
  return value;
}

function readRemoteCode(target: object): string | number | undefined {
  const value = readProperty(target, 'remoteCode');
  if (typeof value === 'number') return Number.isFinite(value) ? value : undefined;
  if (typeof value !== 'string') return undefined;
  const text = value.trim();
  return text === '' ? undefined : text;
}

/**
 * 取一条错误/对象上可读的文本细节：字符串原样返回，对象依次尝试
 * `message` / `error` / `detail`。不做 `JSON.stringify`，因此循环引用安全。
 */
function readReadableDetail(value: unknown): string {
  if (typeof value === 'string') return value;
  if (value === null || value === undefined) return '';
  if (typeof value !== 'object' && typeof value !== 'function') return '';
  for (const key of ['message', 'error', 'detail'] as const) {
    const field = readProperty(value as object, key);
    if (typeof field === 'string' && field.trim() !== '') return field;
  }
  return '';
}

/** 沿 `cause` 从外到内收集结构化字段与可读文本；循环引用与超深链安全截断。 */
function collectErrorChain(error: unknown): ErrorChain {
  const nodes: ErrorNodeFields[] = [];
  const detailParts: string[] = [];
  const textParts: string[] = [];
  const seen = new Set<object>();
  let current: unknown = error;
  let depth = 0;

  while (depth < MAX_CAUSE_DEPTH && current !== null && current !== undefined) {
    if (typeof current === 'string') {
      if (current !== '' && !detailParts.includes(current)) detailParts.push(current);
      textParts.push(current);
      break;
    }
    if (typeof current !== 'object' && typeof current !== 'function') break;
    const node = current as object;
    if (seen.has(node)) break;
    seen.add(node);

    const message = readReadableDetail(node);
    const status = readStatus(node);
    const remoteCode = readRemoteCode(node);
    const kind = readNonEmptyString(node, 'kind');
    const code = readNonEmptyString(node, 'code');
    const name = readNonEmptyString(node, 'name');
    nodes.push({
      message,
      ...(status === undefined ? {} : { status }),
      ...(remoteCode === undefined ? {} : { remoteCode }),
      ...(kind === undefined ? {} : { kind }),
      ...(code === undefined ? {} : { code }),
      ...(name === undefined ? {} : { name }),
    });
    if (message !== '' && !detailParts.includes(message)) detailParts.push(message);
    textParts.push(message);
    if (kind !== undefined) textParts.push(kind);
    if (code !== undefined) textParts.push(code);
    if (name !== undefined) textParts.push(name);
    if (typeof remoteCode === 'string') textParts.push(remoteCode);

    current = readProperty(node, 'cause');
    depth += 1;
  }

  return {
    nodes,
    rawDetail: detailParts.join(': '),
    text: textParts.join('\n').toLowerCase(),
  };
}

/** 远端错误码归一化：去空白、转小写，空格与连字符统一成下划线。 */
function normalizeRemoteCode(value: string | number | undefined): string {
  if (value === undefined) return '';
  const text = typeof value === 'number' ? String(value) : value;
  return text.trim().toLowerCase().replace(/[\s-]+/g, '_');
}

function matchesRemoteCode(
  value: string | number | undefined,
  codes: ReadonlySet<string>,
): boolean {
  const normalized = normalizeRemoteCode(value);
  return normalized !== '' && codes.has(normalized);
}

function hasCode(node: ErrorNodeFields, codes: ReadonlySet<string>): boolean {
  return node.code !== undefined && codes.has(node.code.toUpperCase());
}

/**
 * 结构化字段分类：先按类别优先级扫完整条链（`status` / `remoteCode` 优先于
 * `kind` / `code` / `name`），同一类别内再从外到内取第一个命中的节点。
 */
function findStructuredCategory(
  nodes: readonly ErrorNodeFields[],
): { readonly category: BackendErrorCategory; readonly node: ErrorNodeFields } | null {
  for (const node of nodes) {
    if (node.status === 402 || matchesRemoteCode(node.remoteCode, BILLING_REMOTE_CODES)) {
      return { category: 'billing_quota', node };
    }
  }
  for (const node of nodes) {
    if (node.status === 429 || matchesRemoteCode(node.remoteCode, RATE_LIMIT_REMOTE_CODES)) {
      return { category: 'rate_limit', node };
    }
  }
  for (const node of nodes) {
    if (node.status === 408 || node.status === 504) {
      return { category: 'timeout', node };
    }
  }
  for (const node of nodes) {
    if (node.status !== undefined && node.status >= 500 && node.status <= 599) {
      return { category: 'upstream_unavailable', node };
    }
  }
  for (const node of nodes) {
    if (node.kind === 'timeout' || hasCode(node, TIMEOUT_CODES)) {
      return { category: 'timeout', node };
    }
  }
  for (const node of nodes) {
    if (
      node.kind === 'disconnected'
      || node.kind === 'not_ready'
      || hasCode(node, UPSTREAM_CODES)
      || hasCode(node, NETWORK_ERROR_CODES)
    ) {
      return { category: 'upstream_unavailable', node };
    }
  }
  for (const node of nodes) {
    if (
      node.name === 'AbortError'
      || hasCode(node, ABORT_CODES)
      || matchesRemoteCode(node.remoteCode, ABORT_REMOTE_CODES)
    ) {
      return { category: 'cancelled', node };
    }
  }
  return null;
}

function includesAny(text: string, patterns: readonly (string | RegExp)[]): boolean {
  for (const pattern of patterns) {
    if (typeof pattern === 'string') {
      if (text.includes(pattern)) return true;
    } else if (pattern.test(text)) {
      return true;
    }
  }
  return false;
}

/** 结构化字段整条链都没命中时才看文本；类别优先级与结构化判据一致。 */
function findTextCategory(text: string): BackendErrorCategory {
  if (text === '') return 'unknown';
  if (includesAny(text, BILLING_TEXT_PATTERNS)) return 'billing_quota';
  if (includesAny(text, RATE_LIMIT_TEXT_PATTERNS)) return 'rate_limit';
  if (includesAny(text, TIMEOUT_TEXT_PATTERNS)) return 'timeout';
  if (includesAny(text, UPSTREAM_TEXT_PATTERNS)) return 'upstream_unavailable';
  if (includesAny(text, CANCELLED_TEXT_PATTERNS)) return 'cancelled';
  return 'unknown';
}

export function classifyBackendError(err: unknown): ClassifiedBackendError {
  const chain = collectErrorChain(err);
  const structured = findStructuredCategory(chain.nodes);
  const category = structured === null
    ? findTextCategory(chain.text)
    : structured.category;
  const status = structured?.node.status
    ?? chain.nodes.find((node) => node.status !== undefined)?.status;
  const remoteCode = structured?.node.remoteCode
    ?? chain.nodes.find((node) => node.remoteCode !== undefined)?.remoteCode;
  return {
    category,
    userSpeech: BACKEND_FAILURE_SPEECH[category],
    rawDetail: chain.rawDetail,
    ...(status === undefined ? {} : { status }),
    ...(remoteCode === undefined ? {} : { remoteCode }),
  };
}

/**
 * 这条错误是不是宿主侧取消（`cancelled`）。
 *
 * 复用 {@link collectErrorChain} 的安全属性读取（敌意 getter 不抛错、沿 `cause`
 * 链遍历）与 {@link findStructuredCategory} 的类别优先级，保证比
 * `billing_quota` / `rate_limit` / `timeout` / `upstream_unavailable` 低的取消
 * 判定与 {@link classifyBackendError} 完全一致；不按自由文本猜。
 */
export function isAbortBackendError(err: unknown): boolean {
  return findStructuredCategory(collectErrorChain(err).nodes)?.category === 'cancelled';
}
