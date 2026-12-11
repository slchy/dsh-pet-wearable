/**
 * 后台播报的纯文本工具：媒体时间前缀截取、已听片段累计，以及基础归一化。
 *
 * 严格纯函数：零 I/O、零时钟调用。已听内容只由调用方给出的投递记录与媒体时长
 * 决定，不反过来从完整原文里推断剩余文本。
 */
import { TTS_CHARS_PER_SEC } from './interrupted-tail.ts';

/** 保守语速下界（字/秒）：防止转写领先真实音频导致误判已播、漏报尾段。 */
export const CONSERVATIVE_CHARS_PER_SEC = 4.5;

/** 多次打断累计已听转写的默认最大码点数（超出时保留尾部最新听过片段）。 */
export const DEFAULT_MAX_ALREADY_HEARD_CHARS = 600;

/** 一条历史投递记录里与「已听过」有关的字段。 */
export interface AlreadyHeardAttempt {
  readonly outcome: {
    readonly kind: string;
    readonly progress?: string;
    readonly spokenText?: string;
  };
}

/** `clipTranscriptByPlayback` 的输入。 */
export interface PlaybackClipInput {
  readonly transcript: string;
  readonly spokenMs: number;
  readonly totalMs?: number;
  readonly charsPerSec?: number;
  readonly conservativeCharsPerSec?: number;
}

/**
 * 按时间顺序累计真正出过声的已听片段。
 *
 * 只采纳有声打断（`progress !== 'none'`）且 `spokenText` 非空白的记录；相邻两条
 * 文本（trim 后）相同时去重，多条以 LF 拼接。总长按码点计数，超出上限时保留
 * 尾部最新片段并去掉首部空白。
 */
export function collectAlreadyHeard(
  attempts: readonly AlreadyHeardAttempt[],
  maxChars = DEFAULT_MAX_ALREADY_HEARD_CHARS,
): string {
  if (!Number.isFinite(maxChars) || Math.floor(maxChars) <= 0) return '';
  const pieces: string[] = [];
  for (const attempt of attempts) {
    const outcome = attempt.outcome;
    if (outcome.kind !== 'interrupted' || outcome.progress === 'none') continue;
    if (typeof outcome.spokenText !== 'string') continue;
    const text = outcome.spokenText.trim();
    if (text === '') continue;
    if (pieces.length > 0 && pieces[pieces.length - 1] === text) continue;
    pieces.push(text);
  }
  const joined = pieces.join('\n');
  const limit = Math.floor(maxChars);
  const chars = [...joined];
  if (chars.length <= limit) return joined;
  return chars.slice(chars.length - limit).join('').trimStart();
}

/** 句末标点：切在这些字符之后，并归属前一句。 */
const SENTENCE_END = new Set(['。', '！', '？', '；']);
/** 句子里必须至少有一个字母或数字，纯标点片段丢弃。 */
const HAS_WORD = /[\p{L}\p{N}]/u;

/**
 * 按句末标点与换行切句，保留每句自己的句末标点并裁掉首尾空白。
 * 空串与纯标点输入返回空数组。
 */
export function splitSpeechSentences(text: string): readonly string[] {
  const normalized = text.replace(/\r\n/gu, '\n');
  const sentences: string[] = [];
  let current = '';
  const flush = (): void => {
    const trimmed = current.trim();
    if (trimmed !== '' && HAS_WORD.test(trimmed)) sentences.push(trimmed);
    current = '';
  };
  for (const ch of normalized) {
    if (ch === '\n') {
      flush();
      continue;
    }
    current += ch;
    if (SENTENCE_END.has(ch)) flush();
  }
  flush();
  return sentences;
}

/** 全角 ASCII 数字/字母（U+FF10..FF19、U+FF21..FF3A、U+FF41..FF5A）转半角。 */
const FULLWIDTH_ASCII = /[\uFF10-\uFF19\uFF21-\uFF3A\uFF41-\uFF5A]/gu;
/** 连续中文数字串（含位值词）。 */
const CHINESE_NUMERALS = /[零〇一二两三四五六七八九十百千万]+/gu;
/** 非字母/数字字符（标点、空白、符号）。 */
const NON_WORD = /[^\p{L}\p{N}]+/gu;

const CHINESE_DIGITS: Readonly<Record<string, number>> = {
  零: 0,
  〇: 0,
  一: 1,
  二: 2,
  两: 2,
  三: 3,
  四: 4,
  五: 5,
  六: 6,
  七: 7,
  八: 8,
  九: 9,
};
const CHINESE_UNITS: Readonly<Record<string, number>> = {
  十: 10,
  百: 100,
  千: 1_000,
  万: 10_000,
};
const CHINESE_UNIT_PATTERN = /[十百千万]/u;

/**
 * 中文数字串转阿拉伯数字。
 *
 * 不含位值词时按位逐字串读（`二零二六` → `2026`）；含位值词时按标准位值解析
 * （`十五` → `15`、`一百零五` → `105`、`一万零三` → `10003`）。
 */
function parseChineseNumerals(sequence: string): string {
  if (!CHINESE_UNIT_PATTERN.test(sequence)) {
    let digits = '';
    for (const ch of sequence) {
      const digit = CHINESE_DIGITS[ch];
      if (digit !== undefined) digits += String(digit);
    }
    return digits;
  }

  let total = 0;
  let section = 0;
  let current = 0;
  for (const ch of sequence) {
    const digit = CHINESE_DIGITS[ch];
    if (digit !== undefined) {
      current = digit;
      continue;
    }
    const unit = CHINESE_UNITS[ch];
    if (unit === undefined) continue;
    if (unit === 10_000) {
      section += current;
      total += (section === 0 ? 1 : section) * unit;
      section = 0;
      current = 0;
      continue;
    }
    // 「十五」里的十前面没有数字，按一十算；其余位值按当前数字乘。
    section += (current === 0 ? 1 : current) * unit;
    current = 0;
  }
  return String(total + section + current);
}

/**
 * 覆盖率比较用的对称归一化：全角转半角、中文数字转阿拉伯数字、转小写，
 * 最后剥掉一切非字母/数字字符。两侧都走同一函数，专名与数字才对得上。
 */
export function normalizeForCoverage(text: string): string {
  const halfwidth = text
    .replace(FULLWIDTH_ASCII, (ch) => String.fromCharCode(ch.charCodeAt(0) - 0xFEE0))
    .toLowerCase();
  const withArabicDigits = halfwidth.replace(
    CHINESE_NUMERALS,
    (sequence) => parseChineseNumerals(sequence),
  );
  return withArabicDigits.replace(NON_WORD, '');
}

/**
 * 按实播时长裁剪 Omni 转写，取「实播比例」与「保守语速」两个下界里更紧的那个。
 *
 * 转写通常领先真实音频：只按比例算会在 `totalMs` 低报时高估已播，
 * 只按语速算又会被长文与停顿骗过，所以两者同时取最小值。
 */
export function clipTranscriptByPlayback(input: PlaybackClipInput): string {
  if (!Number.isFinite(input.spokenMs) || input.spokenMs <= 0) return '';
  if (input.transcript.trim() === '') return '';

  const chars = [...input.transcript];
  const len = chars.length;
  const ttsRate = input.charsPerSec !== undefined
    && Number.isFinite(input.charsPerSec)
    && input.charsPerSec > 0
    ? input.charsPerSec
    : TTS_CHARS_PER_SEC;
  const conservativeRate = input.conservativeCharsPerSec !== undefined
    && Number.isFinite(input.conservativeCharsPerSec)
    && input.conservativeCharsPerSec > 0
    ? input.conservativeCharsPerSec
    : CONSERVATIVE_CHARS_PER_SEC;

  const estimatedTotalMs = (len / ttsRate) * 1000;
  const effectiveTotalMs = input.totalMs !== undefined
    && Number.isFinite(input.totalMs)
    && input.totalMs > 0
    ? Math.max(input.totalMs, estimatedTotalMs)
    : estimatedTotalMs;
  const ratioChars = Math.floor(len * Math.min(1, input.spokenMs / effectiveTotalMs));
  const rateChars = Math.floor((input.spokenMs / 1000) * conservativeRate);
  const allowed = Math.max(0, Math.min(len, ratioChars, rateChars));
  return chars.slice(0, allowed).join('');
}

/** 续播提示词「已听到」多退一句的阈值：最后一个完整句去掉标点和空白后不超过这个码点数就再退一句。 */
export const SHORT_HEARD_SENTENCE_MAX_CHARS = 6;

/**
 * 续播提示词专用：把按时长估算出来的「已听到」切点退回到整句边界。
 *
 * - 对**完整转写**切句（绝不对被截断的残串切句，否则没有句末标点的半句会被当成一句），
 *   只保留句末位置不超过估算切点 `cutChars`（码点数）的整句；
 * - 退到句界后，若最后一个完整句去掉标点和空白后不超过 {@link SHORT_HEARD_SENTENCE_MAX_CHARS}
 *   个码点，再弹出这一句，最多弹一次（短句多半是「好的。」「已完成。」之类，
 *   多重说一句比漏掉被打断的那一点安全）；
 * - 一个整句都没有（或弹完为空）返回 `''`，调用方据此按「一句都没听完，从头播报」处理。
 *
 * 句末只认 {@link splitSpeechSentences} 的全角 `。！？；` 与换行：小数点、编号点、
 * 半角 `. ! ? ;` 都不是句末，不会被误切（代价是纯半角标点的文本整段算一句）。
 *
 * 纯函数；结果只用于拼续播提示词，**不得**写入 Outbox / 账本，也不得用于前台认领判定。
 */
export function trimHeardToSentenceBoundary(fullTranscript: string, cutChars: number): string {
  if (!Number.isFinite(cutChars) || cutChars <= 0) return '';
  const text = fullTranscript.replace(/\r\n/gu, '\n');
  const prefix = [...fullTranscript].slice(0, Math.floor(cutChars)).join('').replace(/\r\n/gu, '\n');
  const cut = prefix.length;
  const ends: number[] = [];
  const kept: string[] = [];
  let cursor = 0;
  for (const sentence of splitSpeechSentences(text)) {
    const start = text.indexOf(sentence, cursor);
    if (start < 0) break;
    const end = start + sentence.length;
    cursor = end;
    if (end > cut) break;
    kept.push(sentence);
    ends.push(end);
  }
  if (kept.length === 0) return '';
  const last = kept[kept.length - 1]!;
  if ([...last.replace(NON_WORD, '')].length <= SHORT_HEARD_SENTENCE_MAX_CHARS) {
    kept.pop();
    ends.pop();
  }
  if (kept.length === 0) return '';
  return text.slice(0, ends[ends.length - 1]).trim();
}