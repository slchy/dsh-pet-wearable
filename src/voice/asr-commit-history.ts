/**
 * 按 `commitSeq` 跟踪同一段音频的流式 partial 演化、commit 前稳定快照与定稿分歧。
 *
 * 严禁把跨号（不同 `commitSeq`）的全局最新 partial 配对给本段定稿。
 *
 * 为什么必须**按号**而不是「取最新一版」：commit 之后服务端会重解码同一截缓冲，
 * 期间回来的 partial 属于**已经交出去的那一段**，不是下一段。真机上一句话
 * commit 前是「我说的是黎曼猜想」，commit 后重解码成「我说的是弥漫拆迁」；
 * 如果两侧各取「当前最新」，配出来的分歧可能横跨两句话，候选就指错了段。
 *
 * 记录表有界（最多 {@link MAX_COMMIT_RECORDS} 个号，每号最多
 * {@link MAX_PARTIALS_PER_RECORD} 版）：一句话能有 5–14 版 partial，不封顶就是
 * 一条长连接的慢性泄漏。
 */
import type { CommitSeq } from '../causal.ts';

/** 字面量保留给测试与下游日志，改这里等于改 `commitRecord.partials` 的形状。 */
export interface AsrPartialSample {
  readonly text: string;
  readonly atMs: number;
  readonly postCommit: boolean;
}

export interface AsrCommitRecord {
  readonly commitSeq: CommitSeq;
  readonly partials: readonly AsrPartialSample[];
  readonly preCommitPartial: string | null;
  readonly stableAtMs: number | null;
  readonly finalSentence: string | null;
  readonly diverged: boolean;
  readonly editRatio: number;
}

export interface AsrCommitCandidate {
  readonly commitSeq: CommitSeq;
  readonly preCommitPartial: string;
  readonly stableAtMs: number;
  readonly finalSentence: string;
  readonly editRatio: number;
}

/** 最多跟踪多少个 `commitSeq`（旧号先丢）。 */
const MAX_COMMIT_RECORDS = 32;
/** 每个号最多留多少版 partial（只留最近的）。 */
const MAX_PARTIALS_PER_RECORD = 8;
/** 语气助词：流式 partial 与定稿之间位置漂移 / 增删都不算「说岔了」。 */
const FILLER_PARTICLES = /[啊呀哇呢吧嘛哦喔嗯哈啦嘞呗]+/gu;

/** 归一化：去掉所有空白、标点与符号，只留文字/数字。 */
function commitChars(text: string): string[] {
  return Array.from(text.replace(/[\s\p{P}\p{S}]+/gu, ''));
}

/** 字符级 Levenshtein 编辑距离，只留两行。 */
function editDistance(a: readonly string[], b: readonly string[]): number {
  if (a.length === 0) return b.length;
  if (b.length === 0) return a.length;
  let previous: number[] = new Array<number>(b.length + 1);
  let current: number[] = new Array<number>(b.length + 1);
  for (let j = 0; j <= b.length; j += 1) previous[j] = j;
  for (let i = 1; i <= a.length; i += 1) {
    current[0] = i;
    const from = a[i - 1];
    for (let j = 1; j <= b.length; j += 1) {
      const cost = from === b[j - 1] ? 0 : 1;
      const del = (previous[j] ?? 0) + 1;
      const ins = (current[j - 1] ?? 0) + 1;
      const sub = (previous[j - 1] ?? 0) + cost;
      current[j] = Math.min(del, ins, sub);
    }
    const swap = previous;
    previous = current;
    current = swap;
  }
  return previous[b.length] ?? 0;
}

/**
 * commit 前的稳定 partial 与同一号定稿是否「说岔了」。
 *
 * 判据分四层，顺序不能换：
 * 1. 任一侧实义字 < 3：没有足够上下文，短句的每一个字都可能是噪声；
 * 2. 相等 / 定稿把 partial 说完（前缀或包含）：正常流式续写，不是替换；
 * 3. 剥离语气助词后仍是续写：语气词位置漂移 / 增删，不是替换；
 * 4. 非续写替换且变更字数 ≥ 2、归一化编辑比 ≥ 0.25：显著分歧。
 *
 * 标点与空白不参与比较：同一句话的两种排版不是分歧。
 */
export function detectCommitDivergence(
  preCommitPartial: string,
  finalSentence: string,
): { readonly diverged: boolean; readonly editRatio: number } {
  const preChars = commitChars(preCommitPartial);
  const finalChars = commitChars(finalSentence);
  if (preChars.length < 3 || finalChars.length < 3) {
    return { diverged: false, editRatio: 0 };
  }
  const preNorm = preChars.join('');
  const finalNorm = finalChars.join('');
  if (preNorm === finalNorm) {
    return { diverged: false, editRatio: 0 };
  }
  // 正常流式续写：定稿只是把 partial 说完。包含关系也按续写处理 ——
  // 服务端偶尔会把句首的垫字补出来，那不是「听岔了」。
  if (finalNorm.startsWith(preNorm) || finalNorm.includes(preNorm)) {
    return { diverged: false, editRatio: 0 };
  }
  // 语气助词位置变化 / 增删：只影响语气，不是听岔。剥离后再看是否仍是续写，
  // 命中就按正常流式演化处理，不进入编辑距离（否则「啊」挪个位置就被判成替换）。
  const preCore = preNorm.replace(FILLER_PARTICLES, '');
  const finalCore = finalNorm.replace(FILLER_PARTICLES, '');
  const preCoreLen = [...preCore].length;
  if ((preCoreLen >= 2 && finalCore.startsWith(preCore))
    || (preCoreLen >= 3 && finalCore.includes(preCore))) {
    return { diverged: false, editRatio: 0 };
  }
  const distance = editDistance(preChars, finalChars);
  const editRatio = distance / Math.max(preChars.length, finalChars.length);
  return {
    diverged: distance >= 2 && editRatio >= 0.25,
    editRatio,
  };
}

interface MutableCommitRecord {
  commitSeq: CommitSeq;
  partials: AsrPartialSample[];
  preCommitPartial: string | null;
  stableAtMs: number | null;
  finalSentence: string | null;
  diverged: boolean;
  editRatio: number;
  /** `markCommitted` 之后到达的同号 partial 一律按 `postCommit` 处理。 */
  committed: boolean;
}

/**
 * 按 `commitSeq` 有界留存 partial 与定稿。
 *
 * `QwenRealtimeAsr` 与 `AsrFront` 各持一份：前者在 ASR 事件边界记账（含
 * `postCommit` 重解码），后者在识别回调边界记账。两份都只按**精确的号**配对。
 */
export class AsrCommitTracker {
  private readonly records = new Map<CommitSeq, MutableCommitRecord>();

  /**
   * 记一版 partial。
   *
   * @param postCommit 这一版是不是 commit 之后重解码回来的（属于已交出去的那一段）。
   *   为真（或该号已被 {@link markCommitted} 冻结）时**绝不覆写**
   *   `preCommitPartial` / `stableAtMs` —— 只追加一条 `postCommit` 样本。
   */
  recordPartial(commitSeq: CommitSeq, text: string, atMs: number, postCommit = false): void {
    if (text.trim() === '') return;
    const record = this.ensure(commitSeq);
    const late = postCommit || record.committed;
    if (!late && text !== record.preCommitPartial) {
      record.preCommitPartial = text;
      record.stableAtMs = atMs;
    }
    // 连续完全重复的文本不占新的样本位：一句话 5–14 版，重复很常见。
    const last = record.partials[record.partials.length - 1];
    if (last !== undefined && last.text === text && last.postCommit === late) return;
    record.partials.push({ text, atMs, postCommit: late });
    if (record.partials.length > MAX_PARTIALS_PER_RECORD) {
      record.partials.splice(0, record.partials.length - MAX_PARTIALS_PER_RECORD);
    }
  }

  /** 该号 commit 已真正发出：从这里起同号 partial 都算 `postCommit`。 */
  markCommitted(commitSeq: CommitSeq): void {
    this.ensure(commitSeq).committed = true;
  }

  /**
   * 给**精确这个号**写定稿并计算分歧。
   *
   * 该号此前没有 partial 时创建一个空记录（`preCommitPartial: null`）——
   * 绝不去借别的号的 partial，否则跨号配对会让候选指错段。
   */
  recordFinal(commitSeq: CommitSeq, finalSentence: string): AsrCommitRecord {
    const record = this.ensure(commitSeq);
    record.committed = true;
    record.finalSentence = finalSentence;
    if (record.preCommitPartial === null) {
      record.diverged = false;
      record.editRatio = 0;
    } else {
      const verdict = detectCommitDivergence(record.preCommitPartial, finalSentence);
      record.diverged = verdict.diverged;
      record.editRatio = verdict.editRatio;
    }
    return snapshotOf(record);
  }

  /** 只读快照；没有这个号时 `null`。 */
  get(commitSeq: CommitSeq): AsrCommitRecord | null {
    const record = this.records.get(commitSeq);
    return record === undefined ? null : snapshotOf(record);
  }

  /** 释放：连接收尾时清空，别把整场 partial 留到进程结束。 */
  clear(): void {
    this.records.clear();
  }

  private ensure(commitSeq: CommitSeq): MutableCommitRecord {
    const existing = this.records.get(commitSeq);
    if (existing !== undefined) return existing;
    const created: MutableCommitRecord = {
      commitSeq,
      partials: [],
      preCommitPartial: null,
      stableAtMs: null,
      finalSentence: null,
      diverged: false,
      editRatio: 0,
      committed: false,
    };
    this.records.set(commitSeq, created);
    while (this.records.size > MAX_COMMIT_RECORDS) {
      const oldest = this.records.keys().next().value;
      if (oldest === undefined) break;
      this.records.delete(oldest);
    }
    return created;
  }
}

function snapshotOf(record: MutableCommitRecord): AsrCommitRecord {
  return {
    commitSeq: record.commitSeq,
    partials: record.partials.map((sample) => ({ ...sample })),
    preCommitPartial: record.preCommitPartial,
    stableAtMs: record.stableAtMs,
    finalSentence: record.finalSentence,
    diverged: record.diverged,
    editRatio: record.editRatio,
  };
}