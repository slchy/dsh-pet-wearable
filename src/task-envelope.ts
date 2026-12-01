/**
 * 后台子代理回调结果的多行路由信封（`【TASK_RESULT】`）。
 *
 * 独立于持久化账本模块，供 `VoiceAgent`、`BackgroundTaskBus`、`CascadeLedgerBridge` 与账本共同复用。
 */

export interface TaskResultEnvelope {
  readonly taskId: string;
  readonly attemptId: string;
  readonly childId: string;
  readonly body: string;
}

const TASK_RESULT_MARKER = '【TASK_RESULT】';
const ENVELOPE_KEYS: ReadonlySet<string> = new Set([
  'taskId',
  'attemptId',
  'childId',
  'body',
  'targetId',
]);

function hasReservedEnvelopeKey(line: string): boolean {
  const trimmed = line.trimStart();
  const separator = trimmed.indexOf('=');
  if (separator <= 0) return false;
  return ENVELOPE_KEYS.has(trimmed.slice(0, separator));
}

/**
 * 解析 child 回报的 `【TASK_RESULT】` 信封。
 *
 * 只接受固定顺序 `taskId / attemptId / childId / body` 的单行头，正文可跨行；
 * 缺字段、空字段、重复字段、正文里再出现身份行都返回 `null`，不做宽松补全。
 */
export function parseTaskResultEnvelope(raw: string): TaskResultEnvelope | null {
  if (typeof raw !== 'string') return null;
  const text = raw.replace(/^\uFEFF/, '').replace(/\r\n?/g, '\n');
  const lines = text.split('\n');
  if ((lines[0] ?? '').trim() !== TASK_RESULT_MARKER) return null;

  const keys = ['taskId', 'attemptId', 'childId', 'body'] as const;
  const values: Record<(typeof keys)[number], string> = {
    taskId: '',
    attemptId: '',
    childId: '',
    body: '',
  };
  let index = 1;
  for (const key of keys) {
    const line = lines[index];
    if (line === undefined || !line.startsWith(`${key}=`)) return null;
    index += 1;
    const value = line.slice(key.length + 1);
    if (key !== 'body' && value.trim() === '') return null;
    values[key] = value;
    if (key === 'body') break;
  }

  const bodyLines = [values.body, ...lines.slice(index)];
  for (const line of bodyLines.slice(1)) {
    if (hasReservedEnvelopeKey(line)) return null;
  }
  const body = bodyLines.join('\n').trim();
  if (body === '') return null;
  return {
    taskId: values.taskId.trim(),
    attemptId: values.attemptId.trim(),
    childId: values.childId.trim(),
    body,
  };
}
