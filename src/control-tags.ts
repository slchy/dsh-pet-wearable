/**
 * 语音链与 dsh 协议控制标签的单一真源（情绪头、`[原意: …]`、`[ASYNC]` 与尾随信封合并辅助）。
 *
 * 只依赖 `./emotion.ts`：本模块被 agent、turn-router、background-task-bus、
 * subagent-continuation 共同引用，任何反向依赖都会成环。
 */
import {
  DEFAULT_EMOTION,
  cleanForSpeech,
  parseEmotion,
  stripEmotionTags,
  type Emotion,
} from './emotion.ts';

/** dsh 异步移交后只回这一行：`[ASYNC]` / `【ASYNC】`。 */
export const ASYNC_HANDOFF_TAG = /^\s*[\[【]\s*ASYNC\s*[\]】]\s*$/iu;

/**
 * 首行原意标签。只认文本开头那一个，标签本身必须在同一行。
 *
 * 括号、冒号中英文都行，标签内外允许空白。后面的一个换行或空格是分隔，
 * 不算进正文。内容 trim 后为空则当作没有原意。
 */
export const CANONICAL_USER_TAG =
  /^\s*[\[【][^\S\r\n]*原意[^\S\r\n]*[:：][^\S\r\n]*([^\r\n\]】]*?)[^\S\r\n]*[\]】][^\S\r\n]*(?:\r?\n)?/u;

export interface LeadingControlTags {
  readonly header: string;
  readonly emotionHeader: string;
  readonly canonicalHeader: string;
  readonly canonicalUser?: string;
  readonly emotion: Emotion;
  readonly hasEmotion: boolean;
  readonly body: string;
}

/**
 * 拆掉开头最多两轮的 `[原意: …]` 与情绪标签（两者顺序都可能），保留原样的头。
 *
 * 头必须原样拼回正文：`[原意: …]` 由上游抽 `canonicalUser`，情绪标签决定语气；
 * 这里只负责找出「正文从哪开始」。同类型标签只记录第一次命中的那个。
 *
 * 原意头优先尝试：`[原意:   ]` 这类短标签也会被 `parseEmotion` 的 1–4 字括号
 * 规则命中，先认原意才不会把空原意头误记成情绪头。
 */
export function splitLeadingControlTags(text: string): LeadingControlTags {
  let header = '';
  let emotionHeader = '';
  let canonicalHeader = '';
  let canonicalUser: string | undefined;
  let emotion: Emotion = DEFAULT_EMOTION;
  let body = text;
  for (let round = 0; round < 2; round += 1) {
    const canonical = CANONICAL_USER_TAG.exec(body);
    const matched = canonical?.[0] ?? '';
    if (matched !== '') {
      header += matched;
      if (canonicalHeader === '') {
        canonicalHeader = matched;
        const user = (canonical?.[1] ?? '').trim();
        if (user !== '') canonicalUser = user;
      }
      body = body.slice(matched.length);
      continue;
    }
    const leading = parseEmotion(body);
    if (leading.rest !== body) {
      const consumed = body.length - leading.rest.length;
      const chunk = body.slice(0, consumed);
      header += chunk;
      if (emotionHeader === '') {
        emotionHeader = chunk;
        emotion = leading.emotion;
      }
      body = leading.rest;
      continue;
    }
    break;
  }
  return {
    header,
    emotionHeader,
    canonicalHeader,
    ...(canonicalUser === undefined ? {} : { canonicalUser }),
    emotion,
    hasEmotion: emotionHeader !== '',
    body,
  };
}

/**
 * 剥掉开头的 `[原意: …]` / `【原意：…】`。
 *
 * 没有这个标签时原样返回 `{ body: text }`。标签里的字 trim 后为空，
 * 就只剥标签、不带 `canonicalUser`。
 */
export function parseCanonicalUserTag(text: string): {
  readonly canonicalUser?: string;
  readonly body: string;
} {
  const match = CANONICAL_USER_TAG.exec(text);
  if (match === null) return { body: text };
  const matched = match[0] ?? '';
  if (matched === '') return { body: text };
  const canonicalUser = (match[1] ?? '').trim();
  const body = text.slice(matched.length);
  if (canonicalUser === '') return { body };
  return { canonicalUser, body };
}

/**
 * 文本剥掉任意顺序的可选情绪标签与 `[原意: …]` 后是不是纯异步移交标记。
 *
 * `[ASYNC]` 有 5 个字，`parseEmotion` 的标签括号只认 1–4 个字，不会把它当情绪；
 * 但 `[开心][ASYNC]`、`[原意: …]\n[ASYNC]` 都会先剥掉控制头。这里按剥完的结果判断。
 */
export function isAsyncDispatchTag(text: string): boolean {
  if (typeof text !== 'string') return false;
  return ASYNC_HANDOFF_TAG.test(splitLeadingControlTags(text).body.trim());
}

/** 剥离可选情绪标签和 `[原意: …]` 后是否还剩可朗读正文。 */
export function hasSubstantivePrefix(prefix: string): boolean {
  return cleanForSpeech(splitLeadingControlTags(prefix).body) !== '';
}

/**
 * 前文是不是停在悬空系词 / 虚词 / 未完结标点上。
 *
 * 典型：`…新版是。`、`…答案是：`、`…因为，`。这类前缀看起来有正文，其实是
 * 模型被截断后硬补的句号；后面尾随信封里的完整正文才是答案。
 */
const DANGLING_PREFIX_TAIL =
  /(?:是|为|在|有|叫|由|给|的|把|被|和|跟|与|对|向|从|于|让|使|成|做|说|称|即|就|都|也|还|又|而|但|却|所以|因为|如果|虽然|但是|然后|以及|或者|还是)[。！？!?；;：:，,、…—]*$|[：:，,、；;…—]+[。！？!?]?$/u;

export function endsWithDanglingPrefix(text: string): boolean {
  const trimmed = text.trimEnd();
  if (trimmed === '') return false;
  return DANGLING_PREFIX_TAIL.test(trimmed);
}

/**
 * 比较尾随信封正文是否扩展了前文的归一（S10.2）：NFKC + 小写 + 去空白与
 * Unicode 标点/符号。只用于包含判断，不用于输出。
 */
export function normalizeForSubsumption(text: string): string {
  return text.normalize('NFKC').toLowerCase().replace(/[\s\p{P}\p{S}]/gu, '');
}

/**
 * 尾随信封正文（原始码点与归一后均更长）是否严格扩展了前文。空前文或纯标点差异不算扩展。
 */
export function tailSubsumesPrefix(prefixText: string, tailText: string): boolean {
  if ([...tailText].length <= [...prefixText].length) return false;
  const normPrefix = normalizeForSubsumption(prefixText);
  if (normPrefix === '') return false;
  const normTail = normalizeForSubsumption(tailText);
  return [...normTail].length > [...normPrefix].length && normTail.includes(normPrefix);
}

/**
 * 前文头里已有情绪标签时，剥掉尾随信封正文开头（或 `[原意: …]` 之后）重复的那个（如 `[平静]`）。
 *
 * 只剥确实属于情绪表的前导标签：`[笑]` 这类自造标签或普通方括号正文原样保留。
 */
export function stripDuplicateLeadingEmotion(header: string, body: string): string {
  if (stripEmotionTags(header) === header) return body;
  const canonical = CANONICAL_USER_TAG.exec(body);
  const canonicalPrefix = canonical?.[0] ?? '';
  let rest = canonicalPrefix !== '' ? body.slice(canonicalPrefix.length) : body;
  for (let round = 0; round < 2; round += 1) {
    const leading = parseEmotion(rest);
    if (leading.rest === rest) break;
    const consumed = rest.slice(0, rest.length - leading.rest.length);
    if (stripEmotionTags(consumed).trim() !== '') break;
    rest = leading.rest;
  }
  return `${canonicalPrefix}${rest}`;
}
