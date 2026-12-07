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

export interface ParseTaskResultEnvelopeOptions {
  /**
   * 是否允许 `childId=` 为空。
   *
   * 默认（缺省或显式 `false`）严格拒收；只有同步 `VoiceAgent.reply()` 这条
   * 明确知道宿主身份由别的通道补齐的路径才打开。自发播报与账本始终严格。
   */
  readonly allowEmptyChildId?: boolean;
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

function normalizeEnvelopeText(raw: string): string {
  return raw.replace(/^\uFEFF/, '').replace(/\r\n?/g, '\n');
}

/** 裸头字段行：允许行首缩进，返回 `=` 之后的值；不是该字段返回 `undefined`。 */
function bareFieldValue(line: string | undefined, key: string): string | undefined {
  if (line === undefined) return undefined;
  const trimmed = line.trimStart();
  if (!trimmed.startsWith(`${key}=`)) return undefined;
  return trimmed.slice(key.length + 1);
}

function stripTrailingBodyTag(body: string): string {
  // 模型偶尔把信封自己的闭合标签也写进正文（`…结果</body>`）。只从**末尾**剥，
  // 正文中间出现的 `</body>` 是内容，不能动；连续重复与大小写都容忍。
  return body.replace(/(?:\s*<\/body>)+\s*$/iu, '').trim();
}

/**
 * 解析 child 回报的 `【TASK_RESULT】` 信封。
 *
 * 只接受固定顺序 `taskId / attemptId / childId / body` 的单行头，正文可跨行；
 * 缺字段、空字段、重复字段、正文里再出现身份行都返回 `null`，不做宽松补全。
 *
 * `allowEmptyChildId === true` 只放宽 `childId` 这一个字段；固定顺序、
 * `taskId` / `attemptId` / 正文非空与正文保留身份行检查都不变。
 */
export function parseTaskResultEnvelope(
  raw: string,
  opts: ParseTaskResultEnvelopeOptions = {},
): TaskResultEnvelope | null {
  if (typeof raw !== 'string') return null;
  const allowEmptyChildId = opts.allowEmptyChildId === true;
  const text = normalizeEnvelopeText(raw);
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
    if (key !== 'body' && !(key === 'childId' && allowEmptyChildId) && value.trim() === '') {
      return null;
    }
    values[key] = value;
    if (key === 'body') break;
  }

  const bodyLines = [values.body, ...lines.slice(index)];
  for (const line of bodyLines.slice(1)) {
    if (hasReservedEnvelopeKey(line)) return null;
  }
  const body = stripTrailingBodyTag(bodyLines.join('\n'));
  if (body === '') return null;
  return {
    taskId: values.taskId.trim(),
    attemptId: values.attemptId.trim(),
    childId: values.childId.trim(),
    body,
  };
}

/**
 * 裸 `taskId=/attemptId=` 头是否存在（不要求字段值有效）。
 *
 * 只用于 fail-closed 识别：有裸头但正文缺失、为空或夹带保留身份行时，
 * `stripBareTaskEnvelopeForSpeech()` 会返回 `matched: false`，调用方据此
 * 区分「根本没有信封」和「信封畸形」，后者绝不能原样输出。
 */
export function hasBareTaskEnvelopeHeader(raw: string): boolean {
  if (typeof raw !== 'string') return false;
  const lines = normalizeEnvelopeText(raw).split('\n');
  for (let index = 0; index + 1 < lines.length; index += 1) {
    const taskId = bareFieldValue(lines[index], 'taskId');
    if (taskId === undefined) continue;
    // 这里只问「裸头在不在」，不要求值有效：空 taskId / attemptId 也是畸形头，
    // 调用方必须 fail-closed，绝不能因为字段为空就把它当普通正文输出。
    if (bareFieldValue(lines[index + 1], 'attemptId') !== undefined) return true;
  }
  return false;
}

/**
 * 从模型输出里提取**没有 `【TASK_RESULT】` 首行**的裸信封正文。
 *
 * 识别形状：
 * ```
 * [可选误标首行，如 【任务结果】]
 * taskId=<非空>
 * attemptId=<非空>
 * [可选 childId=<任意>]
 * body=<正文，可跨行>
 * ```
 * 信封块可以出现在正文之后另起一行；只返回 `body`，前面的普通正文不并入。
 * 尾 `</body>` 会剥掉；正文里再出现 `taskId=` 等保留身份行时整条判为无效。
 */
export function stripBareTaskEnvelopeForSpeech(
  raw: string,
): { readonly matched: true; readonly body: string } | { readonly matched: false } {
  if (typeof raw !== 'string') return { matched: false };
  const lines = normalizeEnvelopeText(raw).split('\n');
  for (let index = 0; index < lines.length; index += 1) {
    const taskId = bareFieldValue(lines[index], 'taskId');
    if (taskId === undefined || taskId.trim() === '') continue;
    const attemptId = bareFieldValue(lines[index + 1], 'attemptId');
    if (attemptId === undefined || attemptId.trim() === '') continue;

    let cursor = index + 2;
    if (bareFieldValue(lines[cursor], 'childId') !== undefined) cursor += 1;
    const firstBodyLine = bareFieldValue(lines[cursor], 'body');
    // 已经出现完整裸头却接不上正文：这是畸形信封，不能跳过它去后面再找一块。
    if (firstBodyLine === undefined) return { matched: false };

    const bodyLines = [firstBodyLine, ...lines.slice(cursor + 1)];
    for (const line of bodyLines.slice(1)) {
      if (hasReservedEnvelopeKey(line)) return { matched: false };
    }
    const body = stripTrailingBodyTag(bodyLines.join('\n'));
    if (body === '') return { matched: false };
    return { matched: true, body };
  }
  return { matched: false };
}

/**
 * 拆分「前面已有正文/原意头、后面另起一行附带 `【TASK_RESULT】` 块」的混合输出。
 *
 * 首行本身就是 `【TASK_RESULT】` 时返回 `null`（走顶层 {@link parseTaskResultEnvelope}）。
 */
export function splitTrailingTaskResultBlock(
  raw: string,
): { readonly before: string; readonly tail: string } | null {
  if (typeof raw !== 'string') return null;
  const text = normalizeEnvelopeText(raw);
  const lines = text.split('\n');
  if ((lines[0] ?? '').trim() === TASK_RESULT_MARKER) return null;
  for (let i = 1; i < lines.length; i += 1) {
    if ((lines[i] ?? '').trim() === TASK_RESULT_MARKER) {
      return {
        before: lines.slice(0, i).join('\n').trimEnd(),
        tail: lines.slice(i).join('\n'),
      };
    }
  }
  return null;
}