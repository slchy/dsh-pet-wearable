/**
 * 选择性取消（仅活跃任务 ≥ 2 且带指代）的纯解析器。
 *
 * 0/1 条活跃任务与纯全量取消一律返回 `none`，保持既有路径一字不动。
 */
export interface ActiveTaskCandidate {
  readonly taskId: string;
  readonly query: string;
  readonly state: 'queued' | 'running' | 'unknown';
}

export type SelectiveCancelMatch =
  | { readonly kind: 'none' }
  | { readonly kind: 'matched'; readonly taskIds: readonly string[] }
  | { readonly kind: 'ambiguous'; readonly candidates: readonly ActiveTaskCandidate[] };

/** 取消动作本身（不含单独一个「查」字：`查天气` 是描述，不是下令取消）。 */
const CANCEL_VERB_RE =
  /取消|撤回|撤掉|撤了|删掉|停掉|停了|停止|别再查|不要再查|不用再查|别查|不要查|不用查|不要了|别要了|不用了/u;

/** 「别/不要/不用 + 取消」是否定取消，不是取消请求。 */
const NEGATED_CANCEL_RE =
  /(?:先)?(?:别|不要|不用|不必|无需|甭)(?:再)?(?:取消|撤回|撤掉|撤了|删掉|删除|停掉|停了|停止)/u;

/** 明确要求保留某条任务，不把它算进取消子句。 */
const KEEP_MARKER_RE =
  /继续|照常|留着|保留|别动|别取消|别停掉|别撤掉|别撤回|别删掉|不用取消|不要取消|不必取消|无需取消|不取消|不要删掉|不用删掉|不删掉|先留着|先保留/u;

/** 序号、位置、指示代词、补集与保留语义：都说明这句话指向了特定任务。 */
const SPECIFIC_MARKER_RE =
  /(?:第\s*[0-9一二三四五六七八九十两]+\s*[个条项]|最后一个|最后一条|最后那个|最新那个|最新一条|最早那个|最先那个|先派的|头一个|刚才那个|刚才最后一个|那个|这个|这些|那些|它(?!们)|其中|中间|前面|后面|除了|只留|只保留|仅留|仅保留|留下|留着|保留|其余|其他|其它|别的|剩下|剩余)/u;

/** 任务 ID 这类拉丁标识：带取消语时本身就构成特定指代。 */
const LATIN_RE = /[A-Za-z]/u;

/**
 * 功能词 / 取消动词清洗表。
 *
 * 长词必须排在短词前面（`取消掉` 先于 `取消`，`后台任务` 先于 `后台`），
 * 否则 `取消掉` 会先被 `取消` 吃掉，留下一个孤零零的 `掉`。
 */
const FILLER_RE =
  /帮我|麻烦|请|给我|正在运行的|正在运行|运行中的|运行中|在跑的|在跑|排队中的|排队中|活跃的|活跃|后台任务|后台|任务|那个|这个|哪些|那些|这些|那条|这条|那一个|这一个|每一个|每个|他们|她们|它们|大家|全体|任何|一律|只有|一下|取消掉|取消|撤回|撤掉|撤了|删掉|删除|停掉|停了|停止|别再查|不要再查|不用再查|再查|别查|不要查|不用查|不要了|别要了|不用了|查一下|查查|看看|查询|查|统统|通通|全部|所有|都|全|先|再|了|的|吧|啊|呀|呢|嘛|呗|啦|哦|以及|还有|和|跟|与|就|也|到底|其中|中间|前面|后面|刚才|最后|最新|最早|最先|头|第|个|条|项|把|将/gu;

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

function normalizeText(text: string): string {
  return text
    .normalize('NFKC')
    .replace(/[\u200b-\u200d\ufeff]/gu, '')
    .replace(/\s+/gu, ' ')
    .trim();
}

/** 问句 / 反问：不是在下令取消。 */
function isQuestion(text: string): boolean {
  return /[?？]/u.test(text)
    || /(?:为什么|为何|怎么|怎样|是否|是不是|有没有|能不能|可不可以|要不要|会不会|难道)/u.test(text)
    || /(?:吗|么|嘛|呢)\s*$/u.test(text)
    || /了(?:吗|没)/u.test(text);
}

/** 句号、逗号、分号切开子句。顿号先按「后面是不是保留从句」判断，避免切碎并列目标。 */
function splitClauses(text: string): string[] {
  return text
    .split(/[，,；;。！!？?\n]+/u)
    .map((clause) => clause.trim())
    .filter((clause) => clause !== '');
}

function insertKeepClauseBreaks(text: string): string {
  return text.replace(
    /、\s*(?=[^、，,；;。！!？?]*(?:继续|照常|留着|保留|别动|不用取消|不要取消|不必取消|无需取消))/gu,
    '，',
  );
}

/**
 * 只保留真正的「取消子句」。
 *
 * 否定取消（`别取消天气`）与明确的保留子句（`股价继续` / `订单留着` /
 * `股价不用取消`）都剔除。全部子句剔除后返回空串 => 不是取消请求。
 */
function buildCancellationText(text: string): string {
  const positive: string[] = [];
  for (const clause of splitClauses(insertKeepClauseBreaks(text))) {
    if (NEGATED_CANCEL_RE.test(clause)) {
      continue;
    }
    if (!CANCEL_VERB_RE.test(clause)) {
      continue;
    }
    if (KEEP_MARKER_RE.test(clause)) {
      continue;
    }
    positive.push(clause);
  }
  return positive.join('，');
}

/** 去掉功能词，留下可能的关键词。 */
function cleanTargetText(text: string): string {
  return text
    .replace(/[，,。.!！?？;；:：、\s]/gu, '')
    .replace(FILLER_RE, '');
}

/** 把取消子句里的并列目标拆开（保留原文；序号要先于清洗识别）。 */
function rawTargetFragments(text: string): string[] {
  return text
    .split(/[，,；;。！!？?、]|以及|还有|和|跟|与/u)
    .map((fragment) => fragment.trim())
    .filter((fragment) => fragment !== '');
}

/** 字面子串 + 2-gram 重叠分；只看「这个词像不像这条任务的 query」。 */
function scorePhrase(fragment: string, query: string): number {
  const needle = fragment.toLowerCase();
  const haystack = query.normalize('NFKC').toLowerCase().replace(/\s+/gu, '');
  if (needle === '' || haystack === '') {
    return 0;
  }
  const needleChars = [...needle];
  let score = 0;
  if (haystack.includes(needle)) {
    score += 200 + needleChars.length * 10;
  }
  if (needle.includes(haystack)) {
    score += 150 + [...haystack].length * 10;
  }
  const haystackBigrams = new Set(bigrams(haystack));
  const needleBigrams = bigrams(needle);
  let hits = 0;
  for (const bigram of needleBigrams) {
    if (haystackBigrams.has(bigram)) {
      hits += 1;
    }
  }
  if (hits > 0 && needleBigrams.length > 0) {
    score += Math.round((hits / needleBigrams.length) * 100) + hits * 5;
  }
  return score;
}

function bigrams(text: string): string[] {
  const chars = [...text];
  if (chars.length < 2) {
    return [];
  }
  const out: string[] = [];
  for (let index = 0; index + 1 < chars.length; index += 1) {
    out.push(`${chars[index]!}${chars[index + 1]!}`);
  }
  return out;
}

const MIN_TOPIC_SCORE = 50;

type FragmentMatch =
  | { readonly kind: 'unique'; readonly index: number }
  | { readonly kind: 'ambiguous' }
  | { readonly kind: 'none' };

/** 一个并列片段只认唯一最高分；打平就是歧义，绝不猜。 */
function matchFragment(fragment: string, activeTasks: readonly ActiveTaskCandidate[]): FragmentMatch {
  const scored = activeTasks.map((task, index) => ({
    index,
    score: scorePhrase(fragment, task.query),
  }));
  let best = 0;
  for (const entry of scored) {
    if (entry.score > best) {
      best = entry.score;
    }
  }
  if (best < MIN_TOPIC_SCORE) {
    return { kind: 'none' };
  }
  const top = scored.filter((entry) => entry.score === best);
  if (top.length !== 1) {
    return { kind: 'ambiguous' };
  }
  return { kind: 'unique', index: top[0]!.index };
}

/** 精确 `taskId` 命中；大小写不敏感，且要求两侧不是 `[a-z0-9_-]`，防止前缀误伤。 */
function containsTaskId(text: string, taskId: string): boolean {
  const needle = taskId.trim().toLowerCase();
  if (needle === '') {
    return false;
  }
  const haystack = text.toLowerCase();
  const isWordChar = (char: string | undefined): boolean =>
    char !== undefined && /[a-z0-9_-]/u.test(char);
  let from = 0;
  for (;;) {
    const at = haystack.indexOf(needle, from);
    if (at < 0) {
      return false;
    }
    if (!isWordChar(haystack[at - 1]) && !isWordChar(haystack[at + needle.length])) {
      return true;
    }
    from = at + needle.length;
  }
}

function resolveKeptTasks(
  phrase: string,
  activeTasks: readonly ActiveTaskCandidate[],
):
  | { readonly kind: 'matched'; readonly taskIds: ReadonlySet<string> }
  | { readonly kind: 'ambiguous' }
  | { readonly kind: 'none' } {
  const fragments = rawTargetFragments(phrase);
  if (fragments.length === 0) {
    return { kind: 'none' };
  }
  const taskIds = new Set<string>();
  for (const raw of fragments) {
    const idHits = activeTasks.filter((task) => containsTaskId(raw, task.taskId));
    if (idHits.length > 0) {
      for (const task of idHits) {
        taskIds.add(task.taskId);
      }
      continue;
    }
    const ordinal = ordinalTargets(raw, activeTasks.length);
    if (ordinal.mentioned) {
      if (ordinal.invalid || ordinal.indices.length === 0) {
        return { kind: 'ambiguous' };
      }
      for (const index of ordinal.indices) {
        taskIds.add(activeTasks[index]!.taskId);
      }
      continue;
    }
    const fragment = cleanTargetText(raw);
    if (fragment === '') {
      continue;
    }
    if ([...fragment].length < 2 && !LATIN_RE.test(fragment)) {
      return { kind: 'ambiguous' };
    }
    const match = matchFragment(fragment, activeTasks);
    if (match.kind === 'ambiguous') {
      return { kind: 'ambiguous' };
    }
    if (match.kind === 'none') {
      return { kind: 'none' };
    }
    taskIds.add(activeTasks[match.index]!.taskId);
  }
  return taskIds.size > 0 ? { kind: 'matched', taskIds } : { kind: 'none' };
}

function isGenericKeptPhrase(phrase: string): boolean {
  return /^(?:其他|其余|其它|别的|剩下的|剩余的|剩下|剩余|这些|那些|它们|他们|她们)/u.test(phrase.trim());
}

/** 补集之外，显式说「继续/留着/保留/别动/照常」的任务同样不取消。 */
function explicitlyKeptTaskIds(
  text: string,
  activeTasks: readonly ActiveTaskCandidate[],
): ReadonlySet<string> {
  const taskIds = new Set<string>();
  for (const clause of splitClauses(insertKeepClauseBreaks(text))) {
    if (!KEEP_MARKER_RE.test(clause)) {
      continue;
    }
    // 既带保留词又带正向取消动作的子句不是纯保留句（`取消天气，保留股价` 已被拆开；
    // 同子句混写时按取消句处理，避免漏取消）。
    if (CANCEL_VERB_RE.test(clause) && !NEGATED_CANCEL_RE.test(clause)) {
      continue;
    }
    const withoutKeep = clause.replace(KEEP_MARKER_RE, '');
    for (const raw of rawTargetFragments(withoutKeep)) {
      const idHits = activeTasks.filter((task) => containsTaskId(raw, task.taskId));
      if (idHits.length > 0) {
        for (const task of idHits) {
          taskIds.add(task.taskId);
        }
        continue;
      }
      const ordinal = ordinalTargets(raw, activeTasks.length);
      if (ordinal.mentioned) {
        if (!ordinal.invalid) {
          for (const index of ordinal.indices) {
            taskIds.add(activeTasks[index]!.taskId);
          }
        }
        continue;
      }
      const fragment = cleanTargetText(raw);
      if (fragment === '' || ([...fragment].length < 2 && !LATIN_RE.test(fragment))) {
        continue;
      }
      const match = matchFragment(fragment, activeTasks);
      if (match.kind === 'unique') {
        taskIds.add(activeTasks[match.index]!.taskId);
      }
    }
  }
  return taskIds;
}

/**
 * 补集 / 排除语义：返回要**保留**的那半句。
 *
 * 只认两种明确说法，避免把 `别查英伟达股价了，天气留着` 误算成「除股价外全取消」：
 * - `除了天气都取消` / `除了天气，其他都取消`
 * - 带 `其他/其余/别的/…` 的保留句：`只留天气，其他取消`、`留下天气，其余取消`、
 *   `只保留股价，别的都取消`、`天气留着，其他取消`、`取消其他，只留天气`
 */
function extractKeptPhrase(text: string): string | null {
  const except = /(?:除了|除)\s*([^，,；;。！!？?]+?)\s*(?:之外|以外|外)?\s*(?:[，,；;、]\s*)?(?:其他|其余|其它|别的|剩下的|剩余的|剩下|剩余)?\s*(?:都|全|一律|全部)?\s*(?:取消|停掉|停了|停止|别再查|不要再查|不用再查|别查|不要查|不用查|不要了|撤掉|撤回|撤了|删掉)/u.exec(text);
  if (except !== null) {
    return except[1]!.trim();
  }
  // 「其他/其余/别的」必须出现在**取消子句**里才算补集硬标志：
  // `取消天气，其他照常，留着订单` 的「其他」在保留子句里，绝不能反推补集误杀股价。
  const cancelClause = buildCancellationText(text);
  if (!/(?:其他|其余|其它|别的|剩下的|剩余的|剩下|剩余)/u.test(cancelClause)) {
    return null;
  }
  const keepBefore = /(?:只留|只保留|仅留|仅保留|留下|保留|留着)\s*([^，,；;。！!？?]+?)(?=\s*(?:[，,；;。！!？?]|$))/u.exec(text);
  if (keepBefore !== null && !isGenericKeptPhrase(keepBefore[1]!)) {
    return keepBefore[1]!.trim();
  }
  const suffixKeep = /([^，,；;。！!？?]+?)\s*(?:继续|照常|留着|保留|留下)(?=\s*(?:[，,；;。！!？?]|$))/u.exec(text);
  if (suffixKeep !== null && !isGenericKeptPhrase(suffixKeep[1]!)) {
    return suffixKeep[1]!.trim();
  }
  return null;
}

function parseOrdinalNumber(raw: string): number | null {
  if (/^\d+$/u.test(raw)) {
    return Number(raw);
  }
  if (raw === '十') {
    return 10;
  }
  const ten = raw.indexOf('十');
  if (ten >= 0) {
    const left = raw.slice(0, ten);
    const right = raw.slice(ten + 1);
    const tens = left === '' ? 1 : (NUMERALS[left] ?? null);
    const ones = right === '' ? 0 : (NUMERALS[right] ?? null);
    if (tens === null || ones === null) {
      return null;
    }
    return tens * 10 + ones;
  }
  return NUMERALS[raw] ?? null;
}

/** 序数 / 位置指代；越界记 `invalid`，调用方转歧义而不是拿别的规则硬凑。 */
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
  if (/(?:最后一个|最后一条|最后那个|最新那个|最新一条|刚才最后一个)/u.test(text)) {
    add(length - 1);
  }
  if (/(?:最早那个|最先那个|先派的|头一个)/u.test(text)) {
    add(0);
  }
  const ordinal = /第\s*([0-9一二三四五六七八九十两]+)\s*[个条项]/gu;
  for (const match of text.matchAll(ordinal)) {
    const value = parseOrdinalNumber(match[1] ?? '');
    if (value === null) {
      continue;
    }
    add(value - 1);
  }
  return {
    mentioned,
    indices: [...new Set(indices)].sort((left, right) => left - right),
    invalid,
  };
}

/** 是否带有针对特定任务的指代取消语（不含纯全量取消、问句或否定）。 */
export function isReferentialCancelRequest(text: string): boolean {
  const normalized = normalizeText(text);
  if (normalized === '' || isQuestion(normalized)) {
    return false;
  }
  const cancelText = buildCancellationText(normalized);
  if (cancelText === '') {
    return false;
  }
  // 补集的「保留」半句可能在逗号前自成一句（`除了天气，都取消`）：
  // 取消子句只剩 `都取消`，但整句仍有明确指代。
  if (extractKeptPhrase(normalized) !== null) {
    return true;
  }
  if (SPECIFIC_MARKER_RE.test(cancelText) || LATIN_RE.test(cancelText)) {
    return true;
  }
  return [...cleanTargetText(cancelText)].length >= 2;
}

/** 仅在活跃可汇报任务 >= 2 且带指代取消语时解析目标子集；否则返回 `{ kind: 'none' }`。 */
export function resolveSelectiveCancelTargets(
  text: string,
  activeTasks: readonly ActiveTaskCandidate[],
): SelectiveCancelMatch {
  if (activeTasks.length < 2) {
    return { kind: 'none' };
  }
  const normalized = normalizeText(text);
  if (!isReferentialCancelRequest(normalized)) {
    return { kind: 'none' };
  }

  // 1. 补集 / 排除语义：先确定要保留谁，再取补集。
  const keptPhrase = extractKeptPhrase(normalized);
  if (keptPhrase !== null) {
    const kept = resolveKeptTasks(keptPhrase, activeTasks);
    if (kept.kind === 'ambiguous') {
      return { kind: 'ambiguous', candidates: activeTasks };
    }
    if (kept.kind === 'matched') {
      const alsoKept = explicitlyKeptTaskIds(normalized, activeTasks);
      const complement = activeTasks.filter(
        (task) => !kept.taskIds.has(task.taskId) && !alsoKept.has(task.taskId),
      );
      if (complement.length === 0) {
        return { kind: 'none' };
      }
      return { kind: 'matched', taskIds: complement.map((task) => task.taskId) };
    }
    return { kind: 'ambiguous', candidates: activeTasks };
  }

  // 2. 剔除保留子句，只在取消子句里找目标。
  const cancelText = buildCancellationText(normalized);
  if (cancelText === '') {
    return { kind: 'ambiguous', candidates: activeTasks };
  }

  // 3. 逐个并列片段统一解析（支持精确 taskId / 序数 / 主题词混排，例如 `取消 task-stock 和第一个`）；
  //    任一非空片段无法唯一消歧时整体返回 ambiguous，绝不静默丢掉未解析的并列目标。
  const fragments = rawTargetFragments(cancelText);
  const matchedIndices = new Set<number>();
  let sawMeaningfulFragment = false;
  for (const raw of fragments) {
    const idHits = activeTasks
      .map((task, index) => (containsTaskId(raw, task.taskId) ? index : -1))
      .filter((index) => index >= 0);
    if (idHits.length > 0) {
      sawMeaningfulFragment = true;
      for (const index of idHits) matchedIndices.add(index);
      continue;
    }
    const ordinal = ordinalTargets(raw, activeTasks.length);
    if (ordinal.mentioned) {
      sawMeaningfulFragment = true;
      if (ordinal.invalid || ordinal.indices.length === 0) {
        return { kind: 'ambiguous', candidates: activeTasks };
      }
      for (const index of ordinal.indices) matchedIndices.add(index);
      continue;
    }
    const cleaned = cleanTargetText(raw);
    if (cleaned === '') {
      // 仅含指示代词/连接词（如 `把那个取消掉`）且无具体内容：后面若无其他命中会落入 ambiguous。
      continue;
    }
    sawMeaningfulFragment = true;
    if ([...cleaned].length < 2 && !LATIN_RE.test(cleaned)) {
      return { kind: 'ambiguous', candidates: activeTasks };
    }
    const match = matchFragment(cleaned, activeTasks);
    if (match.kind !== 'unique') {
      return { kind: 'ambiguous', candidates: activeTasks };
    }
    matchedIndices.add(match.index);
  }
  if (sawMeaningfulFragment && matchedIndices.size > 0) {
    const ordered = [...matchedIndices].sort((left, right) => left - right);
    return {
      kind: 'matched',
      taskIds: ordered.map((index) => activeTasks[index]!.taskId),
    };
  }

  // 4. 有指代取消语但无法唯一消歧：交给上层澄清，绝不瞎猜。
  return { kind: 'ambiguous', candidates: activeTasks };
}
