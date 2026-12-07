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

/** 判断一句是否只是「列表结果马上来了」的泛化开场，而不是一条具体事实。 */
function isGenericListPreamble(sentence: string): boolean {
  const trimmed = sentence.trim();
  if (trimmed === '' || [...trimmed].length > GENERIC_LIST_MAX_CHARS) return false;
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
}

interface SentenceChunk {
  readonly text: string;
  readonly chars: readonly string[];
}

interface SentenceView {
  readonly text: string;
  readonly chars: readonly string[];
  readonly body: SentenceChunk | null;
}

interface CommaClause extends SentenceChunk {
  readonly start: number;
  readonly substantive: boolean;
}

/** 剥掉短冒号导语；没有导语、含逗号的事实前缀或导语后没有实质正文时返回 null。 */
function stripColonLead(sentence: string): string | null {
  const plain = COLON_LEAD.exec(sentence);
  if (plain !== null) {
    const body = sentence.slice(plain[0].length).trim();
    return body !== '' && HAS_WORD.test(body) ? body : null;
  }
  const withComma = COMMA_COLON_LEAD.exec(sentence);
  if (withComma === null) return null;
  const prefix = withComma[1] ?? '';
  if (/\d/u.test(prefix) || !COMMA_COLON_LEAD_CUE.test(prefix)) return null;
  const body = sentence.slice(withComma[0].length).trim();
  return body !== '' && HAS_WORD.test(body) ? body : null;
}

function toSentenceView(text: string): SentenceView {
  const bodyText = stripColonLead(text);
  return {
    text,
    chars: [...normalizeForCoverage(text)],
    body: bodyText === null
      ? null
      : { text: bodyText, chars: [...normalizeForCoverage(bodyText)] },
  };
}

/** 原句与去导语正文取覆盖率更高者；相同时保留原句命中。 */
function bestSentenceMatch(view: SentenceView, windowChars: readonly string[]): SentenceMatch {
  const originalScore = scoreSentenceInWindow(view.chars, windowChars);
  let best: SentenceMatch = {
    ...originalScore,
    text: view.text,
    chars: view.chars,
  };
  const body = view.body;
  if (body !== null) {
    const bodyScore = scoreSentenceInWindow(body.chars, windowChars);
    if (bodyScore.coverage > best.coverage) {
      best = {
        ...bodyScore,
        text: body.text,
        chars: body.chars,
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
    if (bestSentenceMatch(views[j]!, matchedWindow).coverage > match.coverage) return true;
  }
  return false;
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
 * 三处局部推进只服务于「已听内容确实是这一句」：短冒号导语可与正文分别计分；
 * 多实质逗号从句在尾从句未播且未进入下句时只保留尾段；整句被口语改写时，
 * 用下句起点之前的有序子序列证据判断当前句已播，绝不因后句独有转写而跳句。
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
  for (let i = 0; i < sentenceViews.length; i += 1) {
    const view = sentenceViews[i]!;
    const remainingHeard = heardChars.slice(cursor);
    const match = bestSentenceMatch(view, remainingHeard);

    if (match.coverage < SENTENCE_COVERAGE_THRESHOLD) {
      // 第 0 句只是「结果马上来了」的泛化开场、真正第 1 句已清晰出现时，
      // 允许把开场当作已被 Omni 改写掉（「哥，结果出来了。」），从第 1 句正文续算。
      if (i === 0 && sentenceViews.length >= 2 && isGenericListPreamble(view.text)) {
        const nextView = sentenceViews[1]!;
        const nextMatch = bestSentenceMatch(nextView, remainingHeard);
        if (
          nextMatch.chars.length >= 2
          && nextMatch.coverage >= SENTENCE_COVERAGE_THRESHOLD
          && !isDominatedByLater(sentenceViews, 1, remainingHeard, nextMatch)
        ) {
          const starts = new Set<number>(
            nextView.chars.length >= 2 ? findBigramHitPositions(nextView.chars, remainingHeard) : [],
          );
          if (nextView.body !== null && nextView.body.chars.length >= 2) {
            for (const position of findBigramHitPositions(nextView.body.chars, remainingHeard)) {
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
            // 第 1 句留到下一轮正常消费（含逗号从句与后续句推进）。
            continue;
          }
        }
      }
      // 口语改写的句子 2-gram 覆盖率会掉到阈值以下，但下句已清晰出现。
      // 只有下句起点之前同时留下 2-gram 与有序子序列证据，才允许推进当前句。
      if (i + 1 < sentenceViews.length) {
        const nextView = sentenceViews[i + 1]!;
        const fullNextCoverage = bestSentenceMatch(nextView, remainingHeard).coverage;
        const candidateStarts = new Set<number>(
          findBigramHitPositions(nextView.chars, remainingHeard),
        );
        if (nextView.body !== null) {
          for (const position of findBigramHitPositions(nextView.body.chars, remainingHeard)) {
            candidateStarts.add(position);
          }
        }
        let advanced = false;
        for (const nextStart of [...candidateStarts].sort((a, b) => a - b)) {
          if (nextStart <= 0) continue;
          const nextWindow = remainingHeard.slice(nextStart);
          const nextMatch = bestSentenceMatch(nextView, nextWindow);
          // 切掉前缀后下句覆盖率不得低于整窗覆盖率：否则说明前缀本就属于下句前半段
          // （例如转写只含第二句、却从第二句中间某处硬切），绝不能借此抹掉未播的首句。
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
          const orderedCoverage = orderedSubsequenceCoverage(prefixMatch.chars, prefix);
          let prefixDominated = false;
          for (let j = i + 1; j < sentenceViews.length; j += 1) {
            if (bestSentenceMatch(sentenceViews[j]!, prefix).coverage >= prefixMatch.coverage) {
              prefixDominated = true;
              break;
            }
          }
          if (
            prefixMatch.coverage < REWRITE_PREFIX_COVERAGE
            || orderedCoverage < REWRITE_ORDERED_SUBSEQUENCE_COVERAGE
            || prefixDominated
          ) {
            continue;
          }
          coveredSentenceCount += 1;
          cursor += nextStart;
          advanced = true;
          break;
        }
        if (advanced) continue;
      }
      break;
    }

    // 防止跳播后相似句的共享 2-gram 反向误命中当前未播句：
    // 在本句命中的同一前缀窗口内，若任一后续句覆盖率严格更高，则这段音频属于后续句。
    if (isDominatedByLater(sentenceViews, i, remainingHeard, match)) break;

    // 多实质逗号从句：整句覆盖率达标，但播放可能恰停在最后一个尾从句之前。
    // 只有尾从句未覆盖、且声音尚未进入下一句时，才把整句拆成「已播前缀 + 未播尾段」。
    const clauseSource = view.body?.text ?? view.text;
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
        const tailText = clauseSource.slice(uncoveredClause.start);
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
