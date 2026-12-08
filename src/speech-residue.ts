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
/** 短冒号导语（无逗号，≤12 字）：只剥离开头这一小段，正文仍保留原有标点。 */
const COLON_LEAD = /^\s*[^，。！？；：:\n]{2,12}[：:]/u;
/** 带列表序号或列表提示词的较长冒号导语（无逗号，≤18 字）：如「一、最初借鉴的角色与原型电影：」。 */
const ORDINAL_COLON_LEAD = /^\s*([^，。！？；：:\n]{2,18})[：:]/u;
/** 含逗号的泛化列表冒号导语（≤18 字，禁止数字与具体事实前缀）：如「按顺序核对，五项都能对上：」。 */
const COMMA_COLON_LEAD = /^\s*([^。！？；：:\n]{2,18})[：:]/u;
const COMMA_COLON_LEAD_CUE = /(?:按顺序|逐项|逐条|顺序|清单|核对|查询|检查|汇总|整理|结论|结果|都能对上|都对上了|如下|列出)/u;
/** 多从句保护：一个逗号从句至少要有这么多归一化码点才算实质从句。 */
const SUBSTANTIVE_CLAUSE_MIN_CHARS = 4;
/** 改写推进：前缀窗口内句 i 的 2-gram 覆盖率下界。 */
const REWRITE_PREFIX_COVERAGE = 0.25;
/** 改写推进：前缀窗口内句 i 的有序字符子序列覆盖率下界。 */
const REWRITE_ORDERED_SUBSEQUENCE_COVERAGE = 0.55;
/** 泛化列表导语的最大码点数：再长就不像「简短开场」而是正文了。 */
const GENERIC_LIST_MAX_CHARS = 22;
/** 第 1 句首个命中必须落在已听窗口开头这么多码点内，才认它是紧接着的开场正文。 */
const GENERIC_LIST_MAX_LEAD_CHARS = 16;
/**
 * 严格的**非事实泛化列表导语**：只认「核对/查询/以下 N 项 + 结果如下 / 都能对上」
 * 这类不携带具体事实的短开场。具体事实句（「北京海拔105米。」「第一点，…」）
 * 绝不命中，保证跳播后第二句独有转写抹不掉未播首句。
 */
const GENERIC_LIST_PREAMBLE =
  /^(?:(?:(?:按顺序|逐项|逐条|依次|全部|已经)?(?:核对|查询|检查|确认|整理|汇总)(?:一下|完毕|完成|好了)?)[，,]?)?(?:(?:以上|以下|这|那)?(?:(?:[一二三四五六七八九十两\d]{1,2})(?:项|条|个|点)|全部|所有)?(?:考据|档案|记录|问题|要点|内容|信息|结论|结果)?)?(?:结果如下|如下|都能对上|都对上了|核对如下|整理如下|列出来|列出如下|结果出来了|都核对好了|全对上了)[。！？；]?$/u;
/** 泛化导语不得夹带书名号/引号/冒号正文。 */
const GENERIC_LIST_FORBIDDEN = /[《》「」『』“”"':：]/u;

/** 独立「……：」列表头：整句只有列表头本身，长度上界放宽到 48 码点。 */
const LIST_HEADER_MAX_CHARS = 48;
/** 列表头不得夹带书名号/引号。 */
const LIST_HEADER_FORBIDDEN = /[《》「」『』“”"']/u;
/** 列表词表：顺序/动作/数量/名词/如下，任何具体实体都不在其中。 */
const LIST_INTRO_ORDER = '(?:按顺序|按序|依次|逐项|逐条|逐点|顺次|顺序)';
const LIST_INTRO_ACTION = '(?:核对|查询|检查|确认|整理|汇总|统计|梳理|核实|检索|查找|列出|罗列)';
const LIST_INTRO_NOUN = '(?:结论|考据|事实|要点|条目|结果|内容|信息|清单|档案|记录|问题|答案|明细)';
const LIST_INTRO_COUNT = '(?:[一二三四五六七八九十两\\d]{1,3}(?:项|条|个|点)|全部|所有)';
const LIST_INTRO_DONE = '(?:一下|完毕|完成|好了|过了)?';
const LIST_INTRO_TOKEN =
  `(?:${LIST_INTRO_ORDER}|${LIST_INTRO_ACTION}${LIST_INTRO_DONE}|${LIST_INTRO_COUNT}|${LIST_INTRO_NOUN}|如下|以下|如上|这些)`;
/** 纯列表标题：只由列表词组成（`五项按序结论`、`以下五条结论`、`核对结果如下`）。 */
const LIST_INTRO_TITLE = new RegExp(`^(?:已)?(?:${LIST_INTRO_TOKEN}){1,6}$`, 'u');
/** 工具回执列表头：`已按顺序核对完毕，mcp… 返回如下六条事实`。 */
const LIST_INTRO_TOOL_HEADER = new RegExp(
  `^(?:已)?(?:${LIST_INTRO_ORDER})?${LIST_INTRO_ACTION}${LIST_INTRO_DONE}`
  + '\\s*[，,]\\s*'
  + '(?:[A-Za-z][A-Za-z0-9_.\\-]{0,63}\\s*)?'
  + '(?:返回|给出|得到|查出|列出|整理|汇总)(?:如下|以下|出)'
  + `(?:${LIST_INTRO_COUNT})?(?:${LIST_INTRO_NOUN})$`,
  'u',
);

/**
 * 判断一句是否只是「列表结果马上来了」的泛化开场，而不是一条具体事实。
 *
 * 两种形态都只认列表词：一是原有的短泛化导语（≤22 码点、不带冒号）；二是独立
 * 成句的「……：」列表头（≤48 码点、末尾单个冒号、无引号）。后者必须完全由纯列表
 * 词或工具回执式列表头拼成，`阿索卡配音是艾西莉：` 这类事实句绝不命中。
 */
function isGenericListPreamble(sentence: string): boolean {
  const trimmed = sentence.trim();
  if (trimmed === '') return false;
  const last = trimmed[trimmed.length - 1];
  if (last === '：' || last === ':') {
    if ([...trimmed].length > LIST_HEADER_MAX_CHARS) return false;
    const headText = trimmed.slice(0, -1);
    // 只允许末尾一个冒号：再早出现冒号说明这是「事实：值」而不是列表头。
    if (/[：:]/u.test(headText) || LIST_HEADER_FORBIDDEN.test(headText)) return false;
    const head = headText.trim();
    if (head === '') return false;
    return LIST_INTRO_TITLE.test(head) || LIST_INTRO_TOOL_HEADER.test(head);
  }
  if ([...trimmed].length > GENERIC_LIST_MAX_CHARS) return false;
  if (GENERIC_LIST_FORBIDDEN.test(trimmed)) return false;
  return GENERIC_LIST_PREAMBLE.test(trimmed);
}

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

/** 在码点数组里从 from 起找子串的首次出现位置；找不到返回 -1。 */
function indexOfCodePoints(
  haystack: readonly string[],
  needle: readonly string[],
  from = 0,
): number {
  if (needle.length === 0) return 0;
  const last = haystack.length - needle.length;
  for (let start = Math.max(0, from); start <= last; start += 1) {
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

interface SentenceMatch {
  readonly coverage: number;
  readonly furthestEnd: number;
  readonly text: string;
  readonly chars: readonly string[];
  readonly startOffset: number;
}

interface SentenceChunk {
  readonly text: string;
  readonly chars: readonly string[];
  readonly startOffset: number;
}

interface SentenceView {
  readonly text: string;
  readonly chars: readonly string[];
  readonly body: SentenceChunk | null;
  /** 去列表序号 / 去句尾工具归因后的额外评分候选；保留 `startOffset` 便于无歧义切回原句。 */
  readonly clean: SentenceChunk | null;
}

interface CommaClause {
  readonly text: string;
  readonly chars: readonly string[];
  readonly start: number;
  readonly substantive: boolean;
}

/** 剥掉短冒号导语；超过 12 字时须带列表序号或列表提示词，并记录正文在原句中的精确起点。 */
function stripColonLead(
  sentence: string,
): { readonly text: string; readonly startOffset: number } | null {
  const fromMatch = (matchedLength: number): { readonly text: string; readonly startOffset: number } | null => {
    const rest = sentence.slice(matchedLength);
    const leadingWs = rest.length - rest.trimStart().length;
    const body = rest.trim();
    return body !== '' && HAS_WORD.test(body)
      ? { text: body, startOffset: matchedLength + leadingWs }
      : null;
  };
  const plain = COLON_LEAD.exec(sentence);
  if (plain !== null) return fromMatch(plain[0].length);
  const ordinal = ORDINAL_COLON_LEAD.exec(sentence);
  if (ordinal !== null) {
    const prefix = ordinal[1] ?? '';
    if (LEADING_ORDINAL.test(prefix) || COMMA_COLON_LEAD_CUE.test(prefix)) {
      return fromMatch(ordinal[0].length);
    }
  }
  const withComma = COMMA_COLON_LEAD.exec(sentence);
  if (withComma === null) return null;
  const prefix = withComma[1] ?? '';
  if (/\d/u.test(prefix) || !COMMA_COLON_LEAD_CUE.test(prefix)) return null;
  return fromMatch(withComma[0].length);
}

/** 开头的列表序号：`一、`、`二，`、`（三）`、`1.`、`第一，`。 */
const LEADING_ORDINAL =
  /^\s*(?:[(（]\s*[一二三四五六七八九十百两\d]{1,3}\s*[)）]|第\s*[一二三四五六七八九十百两\d]{1,3}\s*[、，,．.：:]|[一二三四五六七八九十百两]{1,3}\s*[、，,．.：:]|\d{1,3}\s*[、．.：:)）](?!\d))\s*/u;
/** 句尾非事实的工具归因：`，工具直接支撑。` / `，工具已核实。` / `（工具直接支撑）`。 */
const TRAILING_TOOL_ATTRIBUTION =
  /(?:[，,]\s*|[（(]\s*)工具(?:直接)?(?:已)?(?:支撑|佐证|核实|确认|验证)(?:\s*[）)])?[。！？；]?\s*$/u;

/** 只剥一个开头序号，同时返回剥除的前缀长度以便精确映射回原句。 */
function stripLeadingOrdinal(
  text: string,
): { readonly text: string; readonly offset: number } {
  const match = LEADING_ORDINAL.exec(text);
  if (match === null) return { text, offset: 0 };
  const rest = text.slice(match[0].length);
  const leadingWs = rest.length - rest.trimStart().length;
  return { text: rest.trim(), offset: match[0].length + leadingWs };
}

/** 剥掉句尾工具归因；没有归因或剥完为空时原样返回。 */
function stripTrailingToolAttribution(
  text: string,
): { readonly text: string; readonly stripped: boolean } {
  const match = TRAILING_TOOL_ATTRIBUTION.exec(text);
  if (match === null) return { text, stripped: false };
  const rest = text.slice(0, match.index).trim();
  if (rest === '' || !HAS_WORD.test(rest)) return { text, stripped: false };
  return { text: rest, stripped: true };
}

function toSentenceView(text: string): SentenceView {
  const body = stripColonLead(text);
  const baseText = body?.text ?? text;
  const baseOffset = body?.startOffset ?? 0;
  const attribution = stripTrailingToolAttribution(baseText);
  const ordinalStripped = stripLeadingOrdinal(attribution.text);
  const ordinalNormLen = [...normalizeForCoverage(ordinalStripped.text)].length;
  // 纯序号项去序号后须留 ≥4 归一化码点才生成候选，防止「第一，好。」这类过短裸残片误命中。
  const useOrdinalStrip = ordinalStripped.offset > 0
    && (body !== null || attribution.stripped || ordinalNormLen >= SUBSTANTIVE_CLAUSE_MIN_CHARS);
  const cleanText = useOrdinalStrip ? ordinalStripped.text : attribution.text;
  const cleanOffset = baseOffset + (useOrdinalStrip ? ordinalStripped.offset : 0);
  const hasClean = cleanText !== baseText && cleanText !== text && HAS_WORD.test(cleanText);
  return {
    text,
    chars: [...normalizeForCoverage(text)],
    body: body === null
      ? null
      : { text: body.text, chars: [...normalizeForCoverage(body.text)], startOffset: body.startOffset },
    clean: hasClean
      ? { text: cleanText, chars: [...normalizeForCoverage(cleanText)], startOffset: cleanOffset }
      : null,
  };
}

/** 原句、去导语正文、去序号/归因正文三者取覆盖率更高者；相同时保留更靠前的候选。 */
function bestSentenceMatch(view: SentenceView, windowChars: readonly string[]): SentenceMatch {
  const originalScore = scoreSentenceInWindow(view.chars, windowChars);
  let best: SentenceMatch = {
    ...originalScore,
    text: view.text,
    chars: view.chars,
    startOffset: 0,
  };
  for (const candidate of [view.body, view.clean]) {
    if (candidate === null) continue;
    const candidateScore = scoreSentenceInWindow(candidate.chars, windowChars);
    if (candidateScore.coverage > best.coverage) {
      best = {
        ...candidateScore,
        text: candidate.text,
        chars: candidate.chars,
        startOffset: candidate.startOffset,
      };
    }
  }
  return best;
}

/**
 * 本句命中窗口内若有更晚句覆盖率严格更高，则这段音频属于更晚句。
 */
function isDominatedByLater(
  views: readonly SentenceView[],
  sentenceIndex: number,
  windowChars: readonly string[],
  match: SentenceMatch,
): boolean {
  const matchedWindow = windowChars.slice(0, match.furthestEnd);
  for (let j = sentenceIndex + 1; j < views.length; j += 1) {
    const later = bestSentenceMatch(views[j]!, matchedWindow);
    if (
      later.coverage > match.coverage + 1e-9
      || (
        Math.abs(later.coverage - match.coverage) <= 1e-9
        && later.chars.length > match.chars.length
      )
    ) {
      return true;
    }
  }
  return false;
}

/** 书名号/引号实体：`《幽灵公主》`、`「五机语」`。 */
const QUOTED_ENTITY = /[《「『]([^》」』]{1,40})[》」』]/gu;

interface QuotedParaphrase {
  readonly match: SentenceMatch;
  readonly furthestEnd: number;
}

/**
 * 压缩改写证据：句子里有 ≥3 码点的书名号/引号实体逐字出现在已听窗口，且整句在
 * 实体之外还另有 2-gram 命中（总命中 ≥3）。还要求命中窗口紧凑、前缀密度 ≥40%、
 * 每个实质逗号从句都有覆盖；单从句则实体外字符也须 ≥50% 出现在窗口里。只用于
 * 整句覆盖率已低于阈值的分支。
 */
function quotedParaphraseMatch(
  view: SentenceView,
  windowChars: readonly string[],
): QuotedParaphrase | null {
  const best = bestSentenceMatch(view, windowChars);
  const sources: string[] = [view.text];
  const body = view.body;
  if (body !== null) sources.push(body.text);
  const clean = view.clean;
  if (clean !== null) sources.push(clean.text);
  for (const source of sources) {
    for (const found of source.matchAll(QUOTED_ENTITY)) {
      const entityChars = [...normalizeForCoverage(found[1] ?? '')];
      if (entityChars.length < 3) continue;
      const entityStart = indexOfCodePoints(windowChars, entityChars);
      if (entityStart < 0) continue;
      // 引号实体必须来自整句本身：实体在句内找不到时不做「孤名匹配」。
      const entityInSentence = indexOfCodePoints(best.chars, entityChars);
      if (entityInSentence < 0) continue;
      const entityEnd = entityInSentence + entityChars.length - 1;
      let totalHits = 0;
      let outsideHits = 0;
      let earliestHit = entityStart;
      for (let k = 0; k + 1 < best.chars.length; k += 1) {
        const bigram: readonly [string, string] = [best.chars[k]!, best.chars[k + 1]!];
        const bigramStart = indexOfCodePoints(windowChars, bigram);
        if (bigramStart < 0) continue;
        totalHits += 1;
        if (k < entityInSentence || k >= entityEnd) outsideHits += 1;
        earliestHit = Math.min(earliestHit, bigramStart);
      }
      if (totalHits < 3 || outsideHits < 1) continue;

      // 严格覆盖守卫 1/2：紧凑窗口与频次受限密度。不仅首命中、引号实体自身也必须
      // 落在窗口开头（≤16 码点），跨度受限，且所有后续检验只认本次消费前缀
      // `consumedWindow`，绝不向窗口后方借字。
      const baseEnd = Math.max(best.furthestEnd, entityStart + entityChars.length);
      if (
        earliestHit > GENERIC_LIST_MAX_LEAD_CHARS
        || entityStart > GENERIC_LIST_MAX_LEAD_CHARS
        || baseEnd <= 0
      ) {
        continue;
      }
      const substantiveClauses = splitCommaClauses(best.text)
        .filter((clause) => clause.substantive);
      // 允许多从句口语重排时，紧邻实体之后最多 4 码点内吸纳另一从句尾字（如「《幽灵公主》里的珊」）。
      let consumedEnd = baseEnd;
      if (substantiveClauses.length >= 2) {
        const tailLimit = Math.min(windowChars.length, baseEnd + 4);
        for (const clause of substantiveClauses) {
          if (indexOfCodePoints(clause.chars, entityChars) >= 0) continue;
          const tailChar = clause.chars[clause.chars.length - 1];
          if (tailChar === undefined) continue;
          for (let pos = baseEnd; pos < tailLimit; pos += 1) {
            if (windowChars[pos] === tailChar) {
              consumedEnd = Math.max(consumedEnd, pos + 1);
              break;
            }
          }
        }
      }
      if (consumedEnd - earliestHit > Math.max(best.chars.length * 2, 24)) continue;

      const consumedWindow = windowChars.slice(0, consumedEnd);
      // 频次受限的多重集密度：窗口里同一个字重复多次不能把密度刷高。
      const remainingSupply = new Map<string, number>();
      for (const ch of best.chars) {
        remainingSupply.set(ch, (remainingSupply.get(ch) ?? 0) + 1);
      }
      let matchedInWindow = 0;
      for (const ch of consumedWindow) {
        const left = remainingSupply.get(ch) ?? 0;
        if (left > 0) {
          matchedInWindow += 1;
          remainingSupply.set(ch, left - 1);
        }
      }
      if (matchedInWindow / consumedEnd < 0.40) continue;

      // 严格覆盖守卫 3：所有检验只在 `consumedWindow` 内进行。多从句时：
      // - 含实体从句：若实体后仍有 ≥4 码点的事实谓语（如「《幽灵公主》是一九九七年上映的动画」），
      //   该谓语同样须 ≥50% 出现在消费窗口内，不得靠孤名抹掉未播日期/事实；
      // - 其余从句：须各有 ≥1 命中 bigram 且 ≥50% 字符落入消费窗口；
      // 单从句时：实体外字符须 ≥50% 落入消费窗口。
      const winSet = new Set(consumedWindow);
      if (substantiveClauses.length >= 2) {
        let everyClauseCovered = true;
        for (const clause of substantiveClauses) {
          const entityPosInClause = indexOfCodePoints(clause.chars, entityChars);
          if (entityPosInClause >= 0) {
            const afterEntity = clause.chars.slice(entityPosInClause + entityChars.length);
            if (afterEntity.length >= SUBSTANTIVE_CLAUSE_MIN_CHARS) {
              let afterMatched = 0;
              for (const ch of afterEntity) {
                if (winSet.has(ch)) afterMatched += 1;
              }
              if (afterMatched / afterEntity.length < 0.50) {
                everyClauseCovered = false;
                break;
              }
            }
            continue;
          }
          if (scoreSentenceInWindow(clause.chars, consumedWindow).coverage <= 0) {
            everyClauseCovered = false;
            break;
          }
          let clauseCharsInWindow = 0;
          for (const ch of clause.chars) {
            if (winSet.has(ch)) clauseCharsInWindow += 1;
          }
          if (clauseCharsInWindow / clause.chars.length < 0.50) {
            everyClauseCovered = false;
            break;
          }
        }
        if (!everyClauseCovered) continue;
      } else {
        const outsideChars = [
          ...best.chars.slice(0, entityInSentence),
          ...best.chars.slice(entityInSentence + entityChars.length),
        ];
        if (outsideChars.length === 0) continue;
        let outsideInWindow = 0;
        for (const ch of outsideChars) {
          if (winSet.has(ch)) outsideInWindow += 1;
        }
        if (outsideInWindow / outsideChars.length < 0.50) continue;
      }

      return {
        match: best,
        furthestEnd: consumedEnd,
      };
    }
  }
  return null;
}

/**
 * 找「下句已清晰出现」的推进切点：切点之后下句覆盖达标且不被更晚句压制，切点之前
 * 的前缀仍留有当前句的 2-gram 覆盖率与有序子序列证据。
 *
 * `allowCoverageLoss` 只给「泛化列表头之后的列表首项」用：允许切点前缀吃掉下句
 * 开头共享的少量 2-gram（例如口语复述「原型是狼女珊」里的「原型」），其余场景
 * 仍要求切掉前缀后下句覆盖率不下降，绝不把「转写只含第二句」当成首句已播。
 */
function findRewriteAdvance(
  views: readonly SentenceView[],
  index: number,
  windowChars: readonly string[],
  allowCoverageLoss: boolean,
): { readonly nextStart: number } | null {
  if (index + 1 >= views.length) return null;
  const view = views[index]!;
  const nextView = views[index + 1]!;
  const fullNextCoverage = bestSentenceMatch(nextView, windowChars).coverage;
  const candidateStarts = new Set<number>(findBigramHitPositions(nextView.chars, windowChars));
  for (const chunk of [nextView.body, nextView.clean]) {
    if (chunk === null) continue;
    for (const position of findBigramHitPositions(chunk.chars, windowChars)) {
      candidateStarts.add(position);
    }
  }
  for (const nextStart of [...candidateStarts].sort((a, b) => a - b)) {
    if (nextStart <= 0) continue;
    const nextWindow = windowChars.slice(nextStart);
    const nextMatch = bestSentenceMatch(nextView, nextWindow);
    // 切掉前缀后下句覆盖率不得低于整窗覆盖率：否则说明前缀本就属于下句前半段
    // （例如转写只含第二句、却从第二句中间某处硬切），绝不能借此抹掉未播的首句。
    if (
      nextMatch.chars.length < 2
      || nextMatch.coverage < SENTENCE_COVERAGE_THRESHOLD
      || (!allowCoverageLoss && nextMatch.coverage + 1e-9 < fullNextCoverage)
      || isDominatedByLater(views, index + 1, nextWindow, nextMatch)
    ) {
      continue;
    }
    const prefix = windowChars.slice(0, nextStart);
    const prefixMatch = bestSentenceMatch(view, prefix);
    const orderedCoverage = orderedSubsequenceCoverage(prefixMatch.chars, prefix);
    if (
      prefixMatch.coverage < REWRITE_PREFIX_COVERAGE
      || orderedCoverage < REWRITE_ORDERED_SUBSEQUENCE_COVERAGE
    ) {
      continue;
    }
    let prefixDominated = false;
    for (let j = index + 1; j < views.length; j += 1) {
      if (bestSentenceMatch(views[j]!, prefix).coverage >= prefixMatch.coverage) {
        prefixDominated = true;
        break;
      }
    }
    if (prefixDominated) continue;
    return { nextStart };
  }
  return null;
}

/** 按逗号切句内从句，保留每段自己的逗号/句末标点，并记录原文起点。 */
function splitCommaClauses(text: string): readonly CommaClause[] {
  const clauses: CommaClause[] = [];
  let start = 0;
  let offset = 0;
  for (const ch of text) {
    offset += ch.length;
    if (ch !== '，' && ch !== ',') continue;
    const segment = text.slice(start, offset);
    const chars = [...normalizeForCoverage(segment)];
    clauses.push({
      text: segment,
      chars,
      start,
      substantive: chars.length >= SUBSTANTIVE_CLAUSE_MIN_CHARS,
    });
    start = offset;
  }
  if (start < text.length) {
    const segment = text.slice(start);
    const chars = [...normalizeForCoverage(segment)];
    clauses.push({
      text: segment,
      chars,
      start,
      substantive: chars.length >= SUBSTANTIVE_CLAUSE_MIN_CHARS,
    });
  }
  return clauses;
}

/** 找后续句所有 2-gram 在窗口中的去重起始位置（升序）；单字句退化为逐字位置。 */
function findBigramHitPositions(
  sentenceChars: readonly string[],
  windowChars: readonly string[],
): readonly number[] {
  if (sentenceChars.length === 0) return [];
  const positions = new Set<number>();
  if (sentenceChars.length === 1) {
    for (let i = 0; i < windowChars.length; i += 1) {
      if (windowChars[i] === sentenceChars[0]) positions.add(i);
    }
    return [...positions];
  }
  for (let i = 0; i < sentenceChars.length - 1; i += 1) {
    const bigram: readonly [string, string] = [sentenceChars[i]!, sentenceChars[i + 1]!];
    let from = 0;
    let index = indexOfCodePoints(windowChars, bigram, from);
    while (index >= 0) {
      positions.add(index);
      from = index + 1;
      index = indexOfCodePoints(windowChars, bigram, from);
    }
  }
  return [...positions].sort((a, b) => a - b);
}

/** 有序字符子序列覆盖率（LCS 比例）：允许口语改写跳过/替换中间虚词。 */
function orderedSubsequenceCoverage(
  sentenceChars: readonly string[],
  windowChars: readonly string[],
): number {
  if (sentenceChars.length === 0 || windowChars.length === 0) return 0;
  const cols = windowChars.length;
  const dp = new Uint32Array(cols + 1);
  for (let i = 0; i < sentenceChars.length; i += 1) {
    const ch = sentenceChars[i];
    let prevDiag = 0;
    for (let j = 0; j < cols; j += 1) {
      const saved = dp[j + 1]!;
      if (ch === windowChars[j]) {
        dp[j + 1] = prevDiag + 1;
      } else if (dp[j]! > saved) {
        dp[j + 1] = dp[j]!;
      }
      prevDiag = saved;
    }
  }
  return dp[cols]! / sentenceChars.length;
}

/**
 * 计算一次被打断的后台播报真正还剩多少文本。
 *
 * 只消费**单调前缀句**：从第 0 句起逐句检验，维护归一化转写上的消费游标，
 * 绝不跳过未覆盖的句子去吃后面的相似句；若某段已听窗口更贴合后面的相似句
 * （覆盖率严格高于当前句），同样判定当前句未播，防止跳句误丢首句。
 *
 * 几处局部推进只服务于「已听内容确实是这一句」：短冒号导语、去序号/去工具归因的
 * 正文可分别计分；多实质逗号从句在尾从句未播且未进入下句时只保留尾段；整句被口语
 * 改写时，用下句起点之前的有序子序列证据判断当前句已播；整句被压缩成带书名号/引号
 * 实体的短句时，用实体逐字命中加实体外 2-gram 命中判断；泛化列表头之后的列表首项
 * 还允许前缀吃掉下句开头共享的少量 2-gram。绝不因后句独有转写而跳句。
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
  const sentenceViews = sentences.map(toSentenceView);

  let coveredSentenceCount = 0;
  let cursor = 0;
  let clauseTailRemaining: string | undefined;
  /** 刚跳过泛化列表头：下一句允许「改写推进」放宽下句覆盖率损失。 */
  let listPreambleJustSkipped = false;
  for (let i = 0; i < sentenceViews.length; i += 1) {
    const view = sentenceViews[i]!;
    const relaxedListRewrite = listPreambleJustSkipped;
    listPreambleJustSkipped = false;
    const remainingHeard = heardChars.slice(cursor);
    const match = bestSentenceMatch(view, remainingHeard);

    if (match.coverage < SENTENCE_COVERAGE_THRESHOLD) {
      // 第 0 句只是「结果马上来了」的泛化开场、真正第 1 句已清晰出现时，
      // 允许把开场当作已被 Omni 改写掉（「哥，结果出来了。」），从第 1 句正文续算。
      if (i === 0 && sentenceViews.length >= 2 && isGenericListPreamble(view.text)) {
        const nextView = sentenceViews[1]!;
        const nextMatch = bestSentenceMatch(nextView, remainingHeard);
        if (nextMatch.chars.length >= 2) {
          // 首项可能只是「覆盖率达标」，也可能被口语压缩成「借用了《幽灵公主》里的珊」
          // 或改写后再接第二项：三种证据都只用来确认开场已被改写掉。
          const nextParaphrase = quotedParaphraseMatch(nextView, remainingHeard);
          const nextCovered = nextMatch.coverage >= SENTENCE_COVERAGE_THRESHOLD
            && !isDominatedByLater(sentenceViews, 1, remainingHeard, nextMatch);
          const paraphraseCovered = nextParaphrase !== null
            && !isDominatedByLater(sentenceViews, 1, remainingHeard, nextParaphrase.match);
          const rewriteAdvance = nextCovered || paraphraseCovered
            ? null
            : findRewriteAdvance(sentenceViews, 1, remainingHeard, true);
          if (nextCovered || paraphraseCovered || rewriteAdvance !== null) {
            const starts = new Set<number>(
              nextView.chars.length >= 2 ? findBigramHitPositions(nextView.chars, remainingHeard) : [],
            );
            for (const chunk of [nextView.body, nextView.clean]) {
              if (chunk === null || chunk.chars.length < 2) continue;
              for (const position of findBigramHitPositions(chunk.chars, remainingHeard)) {
                starts.add(position);
              }
            }
            let earliestStart = -1;
            for (const start of starts) {
              if (earliestStart < 0 || start < earliestStart) earliestStart = start;
            }
            if (earliestStart >= 0 && earliestStart <= GENERIC_LIST_MAX_LEAD_CHARS) {
              coveredSentenceCount += 1;
              cursor += earliestStart;
              listPreambleJustSkipped = true;
              // 第 1 句留到下一轮正常消费（含逗号从句与后续句推进）。
              continue;
            }
          }
        }
      }
      // 压缩改写：整句被口语短句复述时 2-gram 覆盖率同样会掉到阈值以下，
      // 但书名号/引号实体逐字出现、且实体外仍有命中时，可认定这句已被复述过。
      const paraphrase = quotedParaphraseMatch(view, remainingHeard);
      if (
        paraphrase !== null
        && !isDominatedByLater(sentenceViews, i, remainingHeard, paraphrase.match)
      ) {
        coveredSentenceCount += 1;
        cursor += paraphrase.furthestEnd;
        continue;
      }
      // 口语改写的句子 2-gram 覆盖率会掉到阈值以下，但下句已清晰出现。
      // 只有下句起点之前同时留下 2-gram 与有序子序列证据，才允许推进当前句。
      const advance = findRewriteAdvance(sentenceViews, i, remainingHeard, relaxedListRewrite);
      if (advance === null) break;
      coveredSentenceCount += 1;
      cursor += advance.nextStart;
      continue;
    }

    // 防止跳播后相似句的共享 2-gram 反向误命中当前未播句：
    // 在本句命中的同一前缀窗口内，若任一后续句覆盖率严格更高，则这段音频属于后续句。
    if (isDominatedByLater(sentenceViews, i, remainingHeard, match)) break;

    // 多实质逗号从句：整句覆盖率达标，但播放可能恰停在最后一个尾从句之前。
    // 只有尾从句未覆盖、且声音尚未进入下一句时，才把整句拆成「已播前缀 + 未播尾段」。
    // 从句按真正命中的候选切（原句 / 去导语正文 / 去序号归因正文）：序号「二，」与
    // 工具归因本身不携带事实，不能因为它们「没被读到」把整句判成未播。
    const clauseSource = match.text;
    const clauses = splitCommaClauses(clauseSource);
    const substantiveClauses = clauses.filter((clause) => clause.substantive);
    if (substantiveClauses.length >= 2) {
      const lastClause = substantiveClauses[substantiveClauses.length - 1]!;
      const lastClauseMatch = scoreSentenceInWindow(lastClause.chars, remainingHeard);
      let nextSentenceClear = false;
      if (i + 1 < sentenceViews.length) {
        const nextView = sentenceViews[i + 1]!;
        const fullNextCoverage = bestSentenceMatch(nextView, remainingHeard).coverage;
        for (const nextStart of findBigramHitPositions(nextView.chars, remainingHeard)) {
          if (nextStart <= 0) continue;
          const nextWindow = remainingHeard.slice(nextStart);
          const nextMatch = bestSentenceMatch(nextView, nextWindow);
          if (
            nextMatch.chars.length < 2
            || nextMatch.coverage < SENTENCE_COVERAGE_THRESHOLD
            || nextMatch.coverage + 1e-9 < fullNextCoverage
            || isDominatedByLater(sentenceViews, i + 1, nextWindow, nextMatch)
          ) {
            continue;
          }
          const prefix = remainingHeard.slice(0, nextStart);
          const prefixMatch = bestSentenceMatch(view, prefix);
          if (prefixMatch.coverage < REWRITE_PREFIX_COVERAGE) continue;
          let prefixDominated = false;
          for (let j = i + 1; j < sentenceViews.length; j += 1) {
            if (bestSentenceMatch(sentenceViews[j]!, prefix).coverage >= prefixMatch.coverage) {
              prefixDominated = true;
              break;
            }
          }
          if (prefixDominated) continue;
          nextSentenceClear = true;
          break;
        }
      }
      if (lastClauseMatch.coverage < SENTENCE_COVERAGE_THRESHOLD && !nextSentenceClear) {
        let firstUncovered = 0;
        let clauseCursor = 0;
        for (; firstUncovered < clauses.length; firstUncovered += 1) {
          const clause = clauses[firstUncovered]!;
          const clauseHeard = remainingHeard.slice(clauseCursor);
          const clauseMatch = scoreSentenceInWindow(clause.chars, clauseHeard);
          if (clauseMatch.coverage < SENTENCE_COVERAGE_THRESHOLD) break;

          // 前置从句也必须在自己的命中窗口内不被更晚从句/更晚句压制。
          const clauseWindow = clauseHeard.slice(0, clauseMatch.furthestEnd);
          let dominated = false;
          for (let k = firstUncovered + 1; k < clauses.length; k += 1) {
            if (
              scoreSentenceInWindow(clauses[k]!.chars, clauseWindow).coverage
              > clauseMatch.coverage
            ) {
              dominated = true;
              break;
            }
          }
          if (!dominated) {
            for (let j = i + 1; j < sentenceViews.length; j += 1) {
              const laterClauseScore = bestSentenceMatch(sentenceViews[j]!, clauseWindow);
              if (laterClauseScore.coverage > clauseMatch.coverage) {
                dominated = true;
                break;
              }
            }
          }
          if (dominated) break;
          clauseCursor += clauseMatch.furthestEnd;
        }

        const uncoveredClause = clauses[firstUncovered];
        if (firstUncovered === 0 || uncoveredClause === undefined) break;
        const tailText = view.text.slice(match.startOffset + uncoveredClause.start);
        clauseTailRemaining = joinRemainingSentences([tailText, ...sentences.slice(i + 1)]);
        break;
      }
    }

    coveredSentenceCount += 1;
    cursor += match.furthestEnd;
  }

  let remainingText: string;
  if (clauseTailRemaining !== undefined) {
    remainingText = clauseTailRemaining;
  } else if (coveredSentenceCount === 0) {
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
