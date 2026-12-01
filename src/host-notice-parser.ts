/**
 * 宿主通知正文解析的唯一算法源（CLI `TurnRouter` 与 Web `InProcessDshAgent` 共用）。
 */

/**
 * 真实 `tool-jobs` 完成通知的正文固定写成 `background job <jobId> …`。
 *
 * id 里允许冒号与点（`job:1.2`），但不允许括号、方括号、逗号、分号与空白：
 * 这些在真机通知里都是 id 与上下文/列表之间的分隔符。
 */
const BACKGROUND_JOB_NOTICE_PATTERN = /\bbackground job\s+([^\s()\[\],;]+)/giu;

/** 句末标点不属于 id：`background job job-1.` → `job-1`。 */
const TRAILING_NOTICE_PUNCTUATION = /[.,;:!?]+$/u;

/** 从正文里抽全部 `background job <jobId>`，去重保序；是否可信由调用方校验。 */
export function extractBackgroundJobIdsFromText(text: string): readonly string[] {
  const ids: string[] = [];
  for (const match of text.matchAll(BACKGROUND_JOB_NOTICE_PATTERN)) {
    const raw = match[1];
    if (raw === undefined) continue;
    const id = raw.replace(TRAILING_NOTICE_PUNCTUATION, '').trim();
    if (id === '' || ids.includes(id)) continue;
    ids.push(id);
  }
  return ids;
}

/**
 * 收集通知正文：顶层 `content` 与嵌套 `message.content` 都要看。
 *
 * 两处都可能是纯字符串，也可能是 `{ type: 'text', text }` 块数组；非 text 块忽略。
 */
function noticeTexts(data: Record<string, unknown> | undefined): readonly string[] {
  const texts: string[] = [];
  const collect = (value: unknown): void => {
    if (typeof value === 'string') {
      texts.push(value);
      return;
    }
    if (!Array.isArray(value)) return;
    for (const block of value) {
      if (block === null || typeof block !== 'object') continue;
      const record = block as Record<string, unknown>;
      if (record['type'] !== 'text') continue;
      const text = record['text'];
      if (typeof text !== 'string') continue;
      texts.push(text);
    }
  };
  collect(data?.['content']);
  const message = data?.['message'];
  if (message !== null && typeof message === 'object' && !Array.isArray(message)) {
    collect((message as Record<string, unknown>)['content']);
  }
  return texts;
}

/** 宿主通知里的候选 job id（正文来源同 {@link noticeTexts}）。 */
export function extractBackgroundJobIdsFromNotice(
  data: Record<string, unknown> | undefined,
): readonly string[] {
  const texts = noticeTexts(data);
  if (texts.length === 0) return [];
  return extractBackgroundJobIdsFromText(texts.join('\n'));
}
