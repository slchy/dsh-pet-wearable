/**
 * 后台播报被打断后的纯剩余文本切分器（S4）。
 *
 * 严格纯函数：零 I/O、零时钟调用。先按实播时长比例与保守语速双下界裁剪 Omni
 * 转写，再在对称归一化后按单调前缀句的 2-gram 覆盖率确定真正未听到的剩余句子。
 */
import { TTS_CHARS_PER_SEC } from './interrupted-tail.ts';

/** 保守语速下界（字/秒）：防止 Omni 转写领先真实音频导致误判已播、漏报尾段。 */
export const CONSERVATIVE_CHARS_PER_SEC = 4.5;

/** 单句 2-gram 覆盖率阈值：达到该比例才视作该前缀句已被用户听到。 */
export const SENTENCE_COVERAGE_THRESHOLD = 0.5;

export interface PlaybackClipInput {
  readonly transcript: string;
  readonly spokenMs: number;
  readonly totalMs?: number;
  readonly charsPerSec?: number;
  readonly conservativeCharsPerSec?: number;
}

export interface SpeechResidueInput {
  readonly fullText: string;
  readonly transcript: string;
  readonly spokenBytes: number;
  readonly spokenMs: number;
  readonly totalMs?: number;
}

export interface SpeechResidueResult {
  readonly remainingText: string;
  readonly coveredSentenceCount: number;
  readonly totalSentenceCount: number;
  readonly effectiveHeardTranscript: string;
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

/** 在码点数组里找子串的首次出现位置；找不到返回 -1。 */
function indexOfCodePoints(
  haystack: readonly string[],
  needle: readonly string[],
): number {
  if (needle.length === 0) return 0;
  const last = haystack.length - needle.length;
  for (let start = 0; start <= last; start += 1) {
    let matched = true;
    for (let offset = 0; offset < needle.length; offset += 1) {
      if (haystack[start + offset] !== needle[offset]) {
        matched = false;
        break;
      }
    }
    if (matched) return start;
  }
  return -1;
}

/** 拼合尚未播出的句子：前句有句末标点就直接接，否则用 LF 换行。 */
function joinRemainingSentences(sentences: readonly string[]): string {
  let joined = '';
  for (let i = 0; i < sentences.length; i += 1) {
    const sentence = sentences[i];
    if (sentence === undefined) continue;
    if (i === 0) {
      joined = sentence;
      continue;
    }
    const previous = sentences[i - 1] ?? '';
    joined += /[。！？；]$/u.test(previous) ? sentence : `\n${sentence}`;
  }
  return joined;
}

/** 计算单句（已归一化码点数组）在给定已听码点窗口内的覆盖率与最远命中终点。 */
function scoreSentenceInWindow(
  sentenceChars: readonly string[],
  windowChars: readonly string[],
): { readonly coverage: number; readonly furthestEnd: number } {
  if (sentenceChars.length === 0) {
    return { coverage: 0, furthestEnd: 0 };
  }
  if (sentenceChars.length < 2) {
    const index = indexOfCodePoints(windowChars, sentenceChars);
    return index < 0
      ? { coverage: 0, furthestEnd: 0 }
      : { coverage: 1, furthestEnd: index + sentenceChars.length };
  }
  const totalBigrams = sentenceChars.length - 1;
  let hits = 0;
  let furthestEnd = 0;
  for (let i = 0; i < totalBigrams; i += 1) {
    const bigram: readonly [string, string] = [sentenceChars[i]!, sentenceChars[i + 1]!];
    const index = indexOfCodePoints(windowChars, bigram);
    if (index < 0) continue;
    hits += 1;
    furthestEnd = Math.max(furthestEnd, index + 2);
  }
  return { coverage: hits / totalBigrams, furthestEnd };
}

/**
 * 计算一次被打断的后台播报真正还剩多少文本。
 *
 * 只消费**单调前缀句**：从第 0 句起逐句检验，维护归一化转写上的消费游标，
 * 绝不跳过未覆盖的句子去吃后面的相似句；若某段已听窗口更贴合后面的相似句
 * （覆盖率严格高于当前句），同样判定当前句未播，防止跳句误丢首句。
 */
export function computeSpeechResidue(input: SpeechResidueInput): SpeechResidueResult {
  const sentences = splitSpeechSentences(input.fullText);
  if (
    !Number.isFinite(input.spokenBytes)
    || input.spokenBytes <= 0
    || !Number.isFinite(input.spokenMs)
    || input.spokenMs <= 0
    || input.transcript.trim() === ''
  ) {
    return {
      remainingText: input.fullText,
      coveredSentenceCount: 0,
      totalSentenceCount: sentences.length,
      effectiveHeardTranscript: '',
    };
  }
  if (sentences.length === 0) {
    return {
      remainingText: '',
      coveredSentenceCount: 0,
      totalSentenceCount: 0,
      effectiveHeardTranscript: '',
    };
  }

  const effectiveHeardTranscript = clipTranscriptByPlayback({
    transcript: input.transcript,
    spokenMs: input.spokenMs,
    ...(input.totalMs === undefined ? {} : { totalMs: input.totalMs }),
  });
  const heardChars = [...normalizeForCoverage(effectiveHeardTranscript)];
  const normalizedSentences = sentences.map((sentence) => [...normalizeForCoverage(sentence)]);

  let coveredSentenceCount = 0;
  let cursor = 0;
  for (let i = 0; i < normalizedSentences.length; i += 1) {
    const sentenceChars = normalizedSentences[i]!;
    const remainingHeard = heardChars.slice(cursor);
    const match = scoreSentenceInWindow(sentenceChars, remainingHeard);
    if (match.coverage < SENTENCE_COVERAGE_THRESHOLD) break;

    // 防止跳播后相似句的共享 2-gram 反向误命中当前未播句：
    // 在本句命中的同一前缀窗口内，若任一后续句覆盖率严格更高，则这段音频属于后续句。
    const matchedWindow = remainingHeard.slice(0, match.furthestEnd);
    let dominatedByLater = false;
    for (let j = i + 1; j < normalizedSentences.length; j += 1) {
      const laterScore = scoreSentenceInWindow(normalizedSentences[j]!, matchedWindow);
      if (laterScore.coverage > match.coverage) {
        dominatedByLater = true;
        break;
      }
    }
    if (dominatedByLater) break;

    coveredSentenceCount += 1;
    cursor += match.furthestEnd;
  }

  let remainingText: string;
  if (coveredSentenceCount === 0) {
    remainingText = input.fullText;
  } else if (coveredSentenceCount >= sentences.length) {
    remainingText = '';
  } else {
    remainingText = joinRemainingSentences(sentences.slice(coveredSentenceCount));
  }

  return {
    remainingText,
    coveredSentenceCount,
    totalSentenceCount: sentences.length,
    effectiveHeardTranscript,
  };
}
