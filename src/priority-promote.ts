/**
 * 播报优先级变更意图的纯解析器。
 *
 * 只在用户明确要求「先报 / 优先播某条后台任务」时返回命中。问句、否定、
 * 取消 / 暂停 / 续播，以及「先说一下……」这类普通开场白都不劫持。
 */
import type { ActiveTaskCandidate } from './selective-cancel.ts';
import { classifyStopRequest } from './turn-router.ts';

export type PriorityPromoteMatch =
  | { readonly kind: 'none' }
  | { readonly kind: 'matched'; readonly taskId: string }
  | { readonly kind: 'ambiguous'; readonly candidates: readonly ActiveTaskCandidate[] };

/** 问号或疑问词（作用于优先指令本身，避免把被查主题里的「怎么申请签证」误判成问句）。 */
const PRIORITY_QUESTION_RE =
  /哪[一]?[个条]优先|谁优先|先(?:报|说|播|念)哪[一]?[个条]?|优先(?:报|说|播|念)?哪[一]?[个条]?|优先谁|(?:为什么|为何|怎么|怎样|是否|是不是|有没有|能不能|可不可以|要不要|会不会|难道)[^，,。！？!?；;]{0,6}(?:优先|先报|先说|先播|先念|置顶|放前面|排前面|提前面)/u;

/** 句末语气词。 */
const QUESTION_TAIL_RE = /(?:吗|么|嘛|呢)\s*[。.!！]*$/u;

/** 「别 / 不要 / 不用……」否定的是优先动作本身。 */
const NEGATED_PRIORITY_RE =
  /(?:(?<!特)别|不要|不用|不必|无需|甭|不准|不许)[^，,。！？!?；;]{0,12}(?:优先|先报|先说|先播|先念|先告诉我|置顶|放前面|排前面|放最前|排最前|提前|第一个报|第一个说)/u;

/** 明确的优先动词 / 位置词。 */
const PRIORITY_WORD_RE =
  /优先报(?:给)?|优先说|优先播|优先告诉我|优先给我报|优先念|优先汇报|优先处理|提到前面|提前面|放前面|排前面|置顶|放最前|排最前|最先报|最先说|第一个报|第一个说/u;

/** 「先把 … 报给我 / 说给我 / 念给我 / 播给我 / 告诉我」结构。 */
const FIRST_BA_RE = /先把[^。！？!?，,；;]*?(?:报给我|说给我|念给我|播给我|告诉我)/u;

/** 序数 / 指代 + 先报 / 先说 ……。 */
const SPECIFIC_BEFORE_VERB_RE =
  /(?:第\s*[0-9一二三四五六七八九十两]+\s*[个条项]|最后一个|最后一条|最后那个|最新那个|最新一条|最早那个|最先那个|先派的|头一个|那个|这个|那条|这条)[^。！？!?，,；;]{0,12}?先(?:报|说(?!一下|明)|播|念|告诉我)/u;

/** 先报 / 先说 + 序数 / 指代（如 `先报第二个`、`先说最后一个`）。 */
const VERB_BEFORE_SPECIFIC_RE =
  /先(?:报|说(?!一下|明)|播|念|告诉我)[^。！？!?，,；;]{0,6}?(?:第\s*[0-9一二三四五六七八九十两]+\s*[个条项]|最后一个|最后一条|最后那个|最新那个|最新一条|最早那个|最先那个|先派的|头一个|那个|这个|那条|这条)/u;

/** 剥离动作中的排序词（如 `天气第一个报` 的 `第一个报`），避免被误解为「第 1 个任务」。 */
const ORDERING_ACTION_RE =
  /第一个(?:报|说|播|念)|最先(?:报|说|播|念)/gu;

/** 形如 `task-stock` 的拉丁任务 ID；不带分隔符的普通英文词不算。 */
const TASK_ID_TOKEN = '[A-Za-z][A-Za-z0-9]*(?:[-_][A-Za-z0-9]+)+';

/** taskId + 先报 / 先说 / 先播 / 先念。 */
const TASK_ID_BEFORE_VERB_RE = new RegExp(`${TASK_ID_TOKEN}\\s*先(?:报|说|播|念|告诉我)`, 'u');

/** 先报 taskId。 */
const VERB_BEFORE_TASK_ID_RE = new RegExp(`先(?:报|说|播|念|告诉我)\\s*${TASK_ID_TOKEN}`, 'u');

/** 明确指示代词：主题分不够时用于判歧义，而不是硬猜一条。 */
const REFERENCE_RE = /那个|这个|那条|这条|它(?!们)/u;

/** 主题词清洗表。长词在前，避免 `优先报给我` 被 `优先报` 先吃掉。 */
const PRIORITY_FILLERS: readonly string[] = [
  '优先报给我',
  '优先给我报',
  '优先告诉我',
  '优先播报',
  '优先汇报',
  '优先处理',
  '优先报',
  '优先说',
  '优先播',
  '优先念',
  '报给我',
  '说给我',
  '念给我',
  '播给我',
  '告诉我',
  '给我报',
  '给我说',
  '给我念',
  '给我播',
  '先告诉我',
  '先报',
  '先说',
  '先播',
  '先念',
  '放最前面',
  '排最前面',
  '提到最前面',
  '提到前面',
  '放最前',
  '排最前',
  '放前面',
  '排前面',
  '提前面',
  '置顶',
  '最先报',
  '最先说',
  '第一个报',
  '第一个说',
  '先把',
  '把',
  '那一条',
  '这一条',
  '那一个',
  '这一个',
  '那条',
  '这条',
  '那个',
  '这个',
  '一下',
  '麻烦',
  '帮我',
  '给我',
  '查一下',
  '查查',
  '查询',
  '查',
  '优先',
  '先',
].sort((left, right) => right.length - left.length);

const NUMERALS: Readonly<Record<string, number>> = {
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
  十: 10,
};

const MIN_TOPIC_SCORE = 80;

function normalizeText(text: string): string {
  return text
    .normalize('NFKC')
    .replace(/[\u200b-\u200d\ufeff]/gu, '')
    .replace(/\s+/gu, ' ')
    .trim();
}

function isQuestion(text: string): boolean {
  return /[?？]/u.test(text)
    || PRIORITY_QUESTION_RE.test(text)
    || QUESTION_TAIL_RE.test(text)
    || /了(?:吗|没)/u.test(text);
}

function containsTaskId(text: string, taskId: string): boolean {
  const needle = taskId.trim().toLowerCase();
  if (needle === '') return false;
  const haystack = text.toLowerCase();
  const isWordChar = (char: string | undefined): boolean =>
    char !== undefined && /[a-z0-9_-]/u.test(char);
  let from = 0;
  for (;;) {
    const at = haystack.indexOf(needle, from);
    if (at < 0) return false;
    if (!isWordChar(haystack[at - 1]) && !isWordChar(haystack[at + needle.length])) {
      return true;
    }
    from = at + needle.length;
  }
}

function parseOrdinalNumber(raw: string): number | null {
  if (/^\d+$/u.test(raw)) return Number(raw);
  if (raw === '十') return 10;
  const ten = raw.indexOf('十');
  if (ten >= 0) {
    const left = raw.slice(0, ten);
    const right = raw.slice(ten + 1);
    const tens = left === '' ? 1 : (NUMERALS[left] ?? null);
    const ones = right === '' ? 0 : (NUMERALS[right] ?? null);
    if (tens === null || ones === null) return null;
    return tens * 10 + ones;
  }
  return NUMERALS[raw] ?? null;
}

/** 序数 / 位置指代；只认 `第 N 个/条/项`，绝不把「第 13 卷」当序数。 */
function ordinalTargets(
  text: string,
  length: number,
): { readonly mentioned: boolean; readonly indices: readonly number[]; readonly invalid: boolean } {
  const indices: number[] = [];
  let mentioned = false;
  let invalid = false;
  const add = (index: number): void => {
    mentioned = true;
    if (index >= 0 && index < length) {
      indices.push(index);
    } else {
      invalid = true;
    }
  };
  if (/(?:最后一个|最后一条|最后那个|最新那个|最新一条)/u.test(text)) {
    add(length - 1);
  }
  if (/(?:最早那个|最先那个|先派的|头一个)/u.test(text)) {
    add(0);
  }
  for (const match of text.matchAll(/第\s*([0-9一二三四五六七八九十两]+)\s*[个条项]/gu)) {
    const value = parseOrdinalNumber(match[1] ?? '');
    if (value === null) continue;
    add(value - 1);
  }
  return {
    mentioned,
    indices: [...new Set(indices)].sort((left, right) => left - right),
    invalid,
  };
}

/** 去掉优先动词、结构词与句末语气词，只留下主题实词。 */
function cleanTopicText(text: string): string {
  let phrase = text.replace(/[，,。.!！?？;；:：、\s]/gu, '');
  phrase = phrase.replace(/^(?:请|麻烦|帮我|给我|你)+/u, '');
  for (const filler of PRIORITY_FILLERS) {
    phrase = phrase.replaceAll(filler, '');
  }
  return phrase.replace(/[吧啊呀呢嘛呗啦哦]+$/u, '').trim();
}

function bigrams(text: string): string[] {
  const chars = [...text];
  if (chars.length < 2) return [];
  const out: string[] = [];
  for (let index = 0; index + 1 < chars.length; index += 1) {
    out.push(`${chars[index]!}${chars[index + 1]!}`);
  }
  return out;
}

function normalizeForScore(text: string): string {
  return text
    .normalize('NFKC')
    .toLowerCase()
    .replace(/[\s\p{P}\p{S}]+/gu, '');
}

/** 字面子串 + 2-gram 重叠分；非子串匹配至少需命中 2 个 bigram 防单词误劫持。 */
function scorePhrase(fragment: string, query: string): number {
  const needle = normalizeForScore(fragment);
  const haystack = normalizeForScore(query);
  if (needle === '' || haystack === '') return 0;
  let score = 0;
  const isSubstring = haystack.includes(needle) || needle.includes(haystack);
  if (haystack.includes(needle)) {
    score += 200 + [...needle].length * 10;
  }
  if (needle.includes(haystack)) {
    score += 150 + [...haystack].length * 10;
  }
  const haystackBigrams = new Set(bigrams(haystack));
  const needleBigrams = bigrams(needle);
  let hits = 0;
  for (const bigram of needleBigrams) {
    if (haystackBigrams.has(bigram)) hits += 1;
  }
  if (!isSubstring && hits < 2) {
    return 0;
  }
  if (hits > 0 && needleBigrams.length > 0) {
    score += Math.round((hits / needleBigrams.length) * 100) + hits * 5;
  }
  return score;
}

/**
 * 这句话是不是明确要求调整播报优先级。
 *
 * 先排除问句、否定与整句停止意图；随后只认明确的优先动词、`先把 … 报给我`
 * 结构，或带序数 / 指代 / taskId 的 `先报` / `先说`。像「先说一下……」这类
 * 普通开场白没有具体目标，不会命中。
 */
export function isPriorityPromoteRequest(text: string): boolean {
  const normalized = normalizeText(text);
  if (normalized === '') return false;
  if (isQuestion(normalized)) return false;
  if (NEGATED_PRIORITY_RE.test(normalized)) return false;
  if (classifyStopRequest(normalized) !== null) return false;
  return PRIORITY_WORD_RE.test(normalized)
    || FIRST_BA_RE.test(normalized)
    || SPECIFIC_BEFORE_VERB_RE.test(normalized)
    || VERB_BEFORE_SPECIFIC_RE.test(normalized)
    || TASK_ID_BEFORE_VERB_RE.test(normalized)
    || VERB_BEFORE_TASK_ID_RE.test(normalized);
}

/**
 * 把一句优先变更请求解析到唯一任务。
 *
 * 解析顺序：精确 taskId → 序数 / 位置指代 → 主题字面 + 2-gram。只有唯一最高分
 * 且达到阈值才算命中；打平、序数越界或纯指代时返回 `ambiguous`，由调用方
 * 反问用户。携带不匹配的具名实体（如「把这个窗口置顶」）或无指代时返回 `none`。
 */
export function resolvePriorityPromoteTarget(
  text: string,
  activeTasks: readonly ActiveTaskCandidate[],
): PriorityPromoteMatch {
  if (activeTasks.length === 0) return { kind: 'none' };
  const normalized = normalizeText(text);
  if (!isPriorityPromoteRequest(normalized)) return { kind: 'none' };

  // 1. 精确 taskId：在保留空格的 normalized 上匹配，防止相邻两 ID 粘连破坏边界。
  const idHits = activeTasks.filter((task) => containsTaskId(normalized, task.taskId));
  if (idHits.length === 1) {
    return { kind: 'matched', taskId: idHits[0]!.taskId };
  }
  if (idHits.length > 1) {
    return { kind: 'ambiguous', candidates: activeTasks };
  }

  // 2. 序数 / 位置指代：先剥离动作里的排序词（如 `天气第一个报` 的 `第一个报`），
  //    避免把「报在第一位」的动作词误当成指向候选 #0。
  const targetForOrdinal = normalized.replace(ORDERING_ACTION_RE, ' ');
  const ordinal = ordinalTargets(targetForOrdinal, activeTasks.length);
  if (ordinal.mentioned) {
    if (ordinal.invalid || ordinal.indices.length !== 1) {
      return { kind: 'ambiguous', candidates: activeTasks };
    }
    const target = activeTasks[ordinal.indices[0]!]!;
    return { kind: 'matched', taskId: target.taskId };
  }

  // 3. 主题词字面 + 2-gram 唯一高分。
  const phrase = cleanTopicText(normalized);
  if (phrase !== '') {
    const scored = activeTasks.map((task, index) => ({
      index,
      score: scorePhrase(phrase, task.query),
    }));
    let best = 0;
    for (const entry of scored) {
      if (entry.score > best) best = entry.score;
    }
    if (best >= MIN_TOPIC_SCORE) {
      const top = scored.filter((entry) => entry.score === best);
      if (top.length === 1) {
        return { kind: 'matched', taskId: activeTasks[top[0]!.index]!.taskId };
      }
      return { kind: 'ambiguous', candidates: activeTasks };
    }
    // 带有明确实词主题但没命中任何后台任务（如「把这个窗口置顶」）：不劫持，放行普通轮次。
    return { kind: 'none' };
  }

  // 4. 只有纯指示代词（`phrase === ''`，如「先把那个优先报给我」）且有多条候选时才反问。
  if (activeTasks.length >= 2 && REFERENCE_RE.test(normalized)) {
    return { kind: 'ambiguous', candidates: activeTasks };
  }
  return { kind: 'none' };
}
