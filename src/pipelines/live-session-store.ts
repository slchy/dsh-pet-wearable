/**
 * Pure Live 数据面的唯一真相源。
 *
 * 前台轮次、后台任务、Omni 动态上下文，以前散在编排器的 Map 和字符串拼接里。
 * 这里收成一台纯 Mealy 机：`reduceLiveSession(state, event)` 给出下一份不可变状态，
 * 以及还没执行的意图（回工具结果、删 Omni 项、刷新快照、纠偏字幕、投递汇报）。
 * 没有 IO、没有计时器、没有 WebSocket；同一串事件在任何机器上得到同一份结果。
 *
 * 快照文本只在这里投影。空快照必须是空串：纯闲聊不往 Omni 的 instructions 上贴段落。
 * 静默记忆（`memory_silent` / `delivered: 'silent'`）不进这份快照，避免写记忆扰动前台。
 */
import { MAX_PARTIAL_NOTES } from '../announcement-outbox.ts';
import {
  asEpoch,
  nextEpoch,
  type Epoch,
  type TicketCoordinate,
} from '../causal.ts';
import type { BackgroundTaskReport, BackgroundTaskSource } from '../providers.ts';
import { normalizeForCoverage, splitSpeechSentences } from '../speech-residue.ts';
import {
  readAttemptRef,
  sameAttemptRef,
  attemptRefKey,
  type AttemptRef,
  type TaskExecutionState,
} from '../task-identity.ts';

/** 部分播报被打断后暴露给前台动态上下文的剩余内容注记（Schema v2 Outbox）。 */
export interface PartialDeliveryNote {
  readonly announceId: string;
  readonly sourceRefs: readonly AttemptRef[];
  readonly query?: string;
  readonly remainingText: string;
  /** 较早或已有更新播报到来时降级为低权重备查注记（仅被追问时补充）。 */
  readonly degraded?: boolean;
}

/** 一条前台轮次。同一 `epoch` 里 `turnNo` 唯一；重连后再从 1 编号也不会撞上一代。 */
export interface LiveTurnRecord {
  readonly turnNo: number;
  readonly epoch: Epoch;
  readonly ticket?: TicketCoordinate;
  readonly rawAsr: string;
  readonly canonicalUser?: string;
  readonly lane: 'live' | 'dsh';
  readonly assistantSpoken: string;
  readonly truncated: boolean;
  readonly endedAtMs: number;
  readonly omniUserItemId?: string | null;
  readonly omniAssistantItemIds: readonly string[];
  readonly toolCallId?: string | null;
  readonly taskId?: string;
}

/** 后台结论有没有送到用户耳朵里。`pending` 才会进未播列表；`awaiting_speech` 表示执行已终态、等待自发轮正文。 */
export type LiveTaskDelivery =
  | 'pending'
  | 'awaiting_speech'
  | 'spoken'
  | 'interrupted'
  | 'silent'
  | 'dropped';

/**
 * 任务执行态。终态是 `completed` / `failed` / `cancelled`，进去之后不能再回到
 * `queued` / `running`。取消之后迟到的完成也进不来。
 */
export type LiveTaskState = TaskExecutionState;

/** 一条后台任务。`epoch` 是创建时的连接代际，重连后的投影不再认它。 */
export interface LiveTaskRecord {
  readonly taskId: string;
  /** 当前投影尝试。旧 attempt 的事件不得改写它。 */
  readonly attemptId?: string;
  readonly turnNo?: number;
  readonly epoch: Epoch;
  readonly source: BackgroundTaskSource;
  readonly query: string;
  readonly canonicalUser?: string;
  readonly toolCallId?: string | null;
  readonly state: LiveTaskState;
  readonly executed: boolean;
  readonly unverifiedReplyCleared?: boolean;
  /**
   * 启动时从持久账本播种的当前 attempt。
   *
   * 这类 `pending` 不是「上一代连接没播完」，而是进程重启前留下的 durable
   * 投递；第一次 `lane.replaced` 不能把它收成 dropped，否则补播会被
   * `shouldSkip` 整条跳过。Outbox 结算（announce.settled）仍会正常改写。
   */
  readonly recovered?: boolean;
  readonly summary?: string;
  readonly verbatim?: string;
  readonly needsConfirm?: string;
  readonly emotion?: string;
  readonly announceId?: string;
  readonly delivered: LiveTaskDelivery;
  /** 任务开始时刻（epoch ms，不可变；仅按需用于计算已耗时，不写入静态快照）。 */
  readonly startedAt?: number;
  /** 最近一次非终态阶段词（按变化去重；终态时清空）。 */
  readonly progressStage?: string;
  readonly updatedSeq: number;
}

/** 会话数据面。`lastSnapshot` 是已经投影给 Omni 的那一槽，文本没变就不再发。 */
export interface LiveSessionState {
  readonly epoch: Epoch;
  readonly seq: number;
  readonly disposed: boolean;
  readonly sentToolCallIds: readonly string[];
  readonly turns: readonly LiveTurnRecord[];
  readonly tasks: Readonly<Record<string, LiveTaskRecord>>;
  readonly taskOrder: readonly string[];
  readonly partialNotes?: readonly PartialDeliveryNote[];
  readonly lastSnapshot: string;
  readonly lastAnsweredLane: 'live' | 'dsh' | null;
}

export type LiveSessionEvent =
  | { readonly type: 'session.disposed' }
  | { readonly type: 'lane.replaced' }
  | {
    readonly type: 'turn.delegated';
    readonly turnNo: number;
    readonly rawAsr: string;
    readonly query: string;
    readonly taskId: string;
    readonly attemptId?: string;
    readonly toolCallId?: string | null;
    readonly omniUserItemId?: string | null;
    readonly omniAssistantItemIds?: readonly string[];
    readonly nowMs?: number;
    readonly startedAt?: number;
  }
  | {
    readonly type: 'turn.early_guarded';
    readonly turnNo: number;
    readonly rawAsr: string;
    readonly query: string;
    readonly taskId: string;
    readonly attemptId?: string;
    readonly omniAssistantItemIds?: readonly string[];
    readonly startedAt?: number;
  }
  | {
    readonly type: 'turn.recorded';
    readonly turnNo: number;
    readonly rawAsr: string;
    readonly lane: 'live' | 'dsh';
    readonly assistantSpoken: string;
    readonly endedAtMs: number;
    readonly ticket?: TicketCoordinate;
    readonly omniUserItemId?: string | null;
    readonly omniAssistantItemIds?: readonly string[];
    readonly toolCallId?: string | null;
    readonly taskId?: string;
    /** 为 `false` 表示纯文本收尾未实际播音：记入对话与 `lastAnsweredLane`，但绝不触发前台代播核销。 */
    readonly audioConfirmed?: boolean;
  }
  | {
    readonly type: 'turn.reconciled';
    readonly ticket: TicketCoordinate;
    readonly truncated: boolean;
    readonly endedAtMs?: number;
  }
  | {
    readonly type: 'task.lifecycle';
    readonly taskId: string;
    readonly status: 'queued' | 'upgraded' | 'running' | 'cancelled' | 'unknown';
    readonly attemptId?: string;
    readonly turnNo?: number;
    readonly source?: BackgroundTaskSource;
    readonly query?: string;
    readonly silent?: boolean;
    readonly startedAt?: number;
  }
  | {
    readonly type: 'task.progress_updated';
    readonly taskId: string;
    readonly attemptId?: string;
    readonly stage: string;
  }
  | {
    readonly type: 'task.query_refined';
    readonly taskId: string;
    readonly attemptId?: string;
    readonly query: string;
  }
  | { readonly type: 'task.cancelled_all' }
  | {
    readonly type: 'task.completed';
    readonly report: BackgroundTaskReport;
    readonly turnNo?: number;
    readonly canonicalUser?: string;
    readonly silent?: boolean;
    readonly awaitingSpeech?: boolean;
  }
  | {
    readonly type: 'task.failed';
    readonly report: BackgroundTaskReport;
    readonly turnNo?: number;
    readonly silent?: boolean;
    readonly awaitingSpeech?: boolean;
  }
  | {
    readonly type: 'task.speech_ready';
    readonly report: BackgroundTaskReport;
    readonly turnNo?: number;
    readonly canonicalUser?: string;
  }
  | {
    readonly type: 'announce.settled';
    readonly announceId?: string;
    readonly sourceRefs?: readonly AttemptRef[];
    readonly taskId?: string;
    readonly attemptId?: string;
    /**
     * `spoken` / `interrupted` 是播出的结局；`dropped` 是**从未开始**就被
     * `clearAnnounce()` 清掉（或旧代次作废）的结局。三者都写同一个投递账，
     * 不另造第二套。
     */
    readonly outcome: 'spoken' | 'interrupted' | 'dropped';
    readonly query?: string;
    readonly summary?: string;
  }
  | {
    readonly type: 'announce.resumed';
    readonly announceId?: string;
    readonly sourceRefs?: readonly AttemptRef[];
    readonly taskId: string;
    readonly attemptId?: string;
  }
  | {
    readonly type: 'outbox.partial_notes_synced';
    readonly notes: readonly PartialDeliveryNote[];
  }
  /**
   * 启动恢复：把账本当前 attempt 直接投影进 LiveStore。只读事实，不产生
   * `deliver_report` / 快照之外的任何外部意图（补播由 AnnouncementOutbox 负责）。
   */
  | {
    readonly type: 'task.seeded';
    readonly taskId: string;
    readonly attemptId?: string;
    readonly turnNo?: number;
    readonly source: BackgroundTaskSource;
    readonly query: string;
    readonly state: LiveTaskState;
    readonly executed: boolean;
    readonly delivered: LiveTaskDelivery;
    /** 来自启动恢复；`pending` 投递不能被首次挂车道当成旧连接残留清掉。 */
    readonly recovered?: boolean;
    readonly canonicalUser?: string;
    readonly summary?: string;
    readonly verbatim?: string;
    readonly needsConfirm?: string;
    readonly emotion?: string;
    readonly startedAt?: number;
  };

/** 解释器去执行的意图。这个文件只声明，不发送。 */
export type LiveSessionEffect =
  | { readonly type: 'send_tool_output'; readonly callId: string; readonly output: string }
  | { readonly type: 'delete_omni_items'; readonly itemIds: readonly string[] }
  | { readonly type: 'sync_omni_snapshot'; readonly snapshot: string }
  | { readonly type: 'emit_ui_asr_replace'; readonly text: string; readonly previous?: string }
  | {
    readonly type: 'deliver_report';
    readonly report: BackgroundTaskReport;
    readonly previousUserText?: string;
    readonly canonicalUser?: string;
    readonly turnNo?: number;
  }
  | {
    readonly type: 'mark_source_covered';
    readonly refs: readonly AttemptRef[];
    readonly legacyCovered?: readonly { readonly taskId: string; readonly announceId?: string }[];
    readonly coveredAnnounceIds?: readonly string[];
    readonly reason: string;
  };

interface Reduced {
  readonly state: LiveSessionState;
  readonly effects: readonly LiveSessionEffect[];
}

const MAX_TURNS = 12;
const MAX_TERMINALS = 4;
/**
 * 单连接代际内已回过 `send_tool_output` 的 callId 保留上限。
 * 只需覆盖一条连接近期的工具调用；超出后从最旧开始淘汰。
 */
const MAX_SENT_TOOL_CALL_IDS = 128;
/** 已结算终态任务的保留上限；超出的按 taskOrder 从最旧开始淘汰。 */
const MAX_TERMINAL_TASKS = 64;
const MAX_CORRECTIONS = 3;
const DEFAULT_SNAPSHOT_CHARS = 3_200;
/** 最近一条终态保留的正文长度。它是用户追问时唯一能答的那份材料。 */
const LATEST_TERMINAL_BODY_CHARS = 1_800;
/** 更早的终态只留开头：给最新的那条让路，又不至于完全消失。 */
const OLDER_TERMINAL_BODY_CHARS = 260;
/** 预算见底时，剩余这么多码点才值得裁一条非最新终态的行留下。 */
const MIN_TAIL_CLIP_CHARS = 60;
const DEFAULT_DIALOG_TURNS = 4;
/** 降级部分播报注记的剩余正文最多投影多少个码点（含省略号）。 */
const DEGRADED_PARTIAL_NOTE_MAX_CHARS = 48;
/** 精化后的查询上限：与宿主标签 `AsyncDispatchTarget.label` 的 60 码点口径一致。 */
const MAX_REFINED_QUERY_CHARS = 60;

/** 去重口径：只留中文、字母、数字，空白与标点都不参与 2-gram。 */
const COMPACT_DROP = /[^\p{L}\p{N}]+/gu;

/**
 * 后台汇报是不是在向用户追问/索要参数/请求确认。
 *
 * 只认两种形态：以问号收尾，或含明确的索要/确认说法。陈述性完成
 * （「已经改到 641 室了。」）不算等待，下一轮必须恢复直答。
 */
const AWAITING_SUMMARY_TAIL = /[？?]\s*$/u;
const AWAITING_SUMMARY_FORMS = /请提供|请说一下|告诉我|请确认|确认一下|核对一下|是多少|是什么|哪一个|哪条/u;

const SNAPSHOT_TITLE = '【当前后台任务与已核实事实（唯一真相源：未标注 completed 的一律视为尚未执行，禁止声称已办成）】';
const DIALOG_TITLE = '【最近前台对话（仅供理解代词与指代，不要重复回答）】';

/** 工具回执里的原句。Omni 在快照出现 completed 之前不许把「交代了」说成「做完了」。 */
const ACCEPTED_NOTE = '已交后台执行，尚未完成。在【当前后台任务与已核实事实】出现 completed 前，禁止声称已执行或编造结果。';

/** 空会话。`epoch` 从 0 起，第一次 `lane.replaced` 才变成 1，和后台总线的代际同一方向。 */
export function initialLiveSessionState(): LiveSessionState {
  return {
    epoch: asEpoch(0),
    seq: 0,
    disposed: false,
    sentToolCallIds: [],
    turns: [],
    tasks: {},
    taskOrder: [],
    partialNotes: [],
    lastSnapshot: '',
    lastAnsweredLane: null,
  };
}

/**
 * 推进一步。事件本身不带时钟，调用方把已经发生的事实送进来。
 * 快照字符串没变时不重复发 `sync_omni_snapshot`。
 */
export function reduceLiveSession(state: LiveSessionState, event: LiveSessionEvent): Reduced {
  // 吸收态：会话释放之后任何事件都不再改写投影，也不再产生外部意图。
  if (state.disposed) return { state, effects: [] };
  if (event.type === 'session.disposed') {
    // 释放事件绝不经过快照投影，也不发 `sync_omni_snapshot`。
    return { state: { ...state, seq: state.seq + 1, disposed: true }, effects: [] };
  }
  const applied = applyEvent(state, event);
  if (applied === null) return { state, effects: [] };
  const pruned = pruneSettledTerminalTasks(applied.state);
  const snapshot = projectOmniSnapshot(pruned);
  if (snapshot === state.lastSnapshot) return { state: pruned, effects: applied.effects };
  return {
    state: { ...pruned, lastSnapshot: snapshot },
    effects: insertSync(applied.effects, { type: 'sync_omni_snapshot', snapshot }),
  };
}

/**
 * Omni 动态上下文那一槽。
 *
 * 只投影**当前代际**的非静默任务：仍在 `queued` / `running` / `unknown` 的，
 * 加上最近 4 条终态；另有 Outbox 的部分投递剩余内容注记。最后附上最近 3 条
 * 「核实说法 ≠ ASR 原文」的轮次。都空就返回 `''`。
 *
 * 终态正文优先用 `verbatim`（完整核实稿），不是 160 字的 `summary`：用户追问
 * 「刚才那份报告第三点是什么」时，Omni 只能看见这里投影进来的东西。最新一条
 * 保留 {@link LATEST_TERMINAL_BODY_CHARS}，更早的压到 {@link OLDER_TERMINAL_BODY_CHARS}，
 * 保证最新结论不会被旧报告挤掉。
 */
export function projectOmniSnapshot(state: LiveSessionState, maxChars = DEFAULT_SNAPSHOT_CHARS): string {
  const facts = snapshotFacts(state);
  if (facts.length === 0) return '';
  const budget = maxChars <= 0 ? 0 : Math.floor(maxChars);
  if (budget <= 0) return '';
  const kept: string[] = [];
  for (const fact of facts) {
    const next = joinSnapshot([...kept, fact.text]);
    if (codePointLength(next) <= budget) {
      kept.push(fact.text);
      continue;
    }
    if (kept.length === 0) break;
    // 最新一条终态哪怕只剩几个码点也要留个开头：整条丢掉，用户追问时就只剩
    // 一句「没查到」。其它行只在剩余预算还够读时裁。
    const used = codePointLength(joinSnapshot(kept));
    const remaining = budget - used - 1;
    if (remaining > 0 && (fact.latestTerminal === true || remaining >= MIN_TAIL_CLIP_CHARS)) {
      kept.push(clipCodePoints(fact.text, remaining));
    }
    break;
  }
  if (kept.length === 0) return clipCodePoints(joinSnapshot([facts[0]?.text ?? '']), budget);
  return joinSnapshot(kept);
}

/** 给后台 dsh 看的最近前台对话。用户行优先用核实后的说法。 */
export function projectDshRecentDialog(state: LiveSessionState, limit = DEFAULT_DIALOG_TURNS): string {
  const picked = recentDialogTurns(state.turns, limit);
  if (picked.length === 0) return '';
  const lines: string[] = [];
  for (const turn of picked) appendDialogLines(lines, turn);
  if (lines.length === 0) return '';
  return `${DIALOG_TITLE}\n${lines.join('\n')}`;
}

/** 最近一句真正说出口的助手回复走的是哪条车道。没有则 `null`。 */
export function projectLastAnsweredLane(state: LiveSessionState): 'live' | 'dsh' | null {
  return state.lastAnsweredLane;
}

/**
 * 当前代际里已经跑完（成功或失败）、还没播出去的非静默任务。
 * 旧的 mock 车道不支持动态上下文时，用这份列表把结论补进下一轮。
 */
export function listUnspokenReports(state: LiveSessionState): readonly LiveTaskRecord[] {
  const out: LiveTaskRecord[] = [];
  for (const taskId of state.taskOrder) {
    const task = state.tasks[taskId];
    if (task === undefined) continue;
    if (task.epoch !== state.epoch || isSilentTask(task)) continue;
    if (task.delivered !== 'pending') continue;
    if (task.state !== 'completed' && task.state !== 'failed') continue;
    out.push(task);
  }
  return out;
}

/**
 * 前台这一轮是不是已经把某条后台结论讲给用户了。
 *
 * 现场：用户问「搜好没？」时后台刚好完成，`live-session-store` 把完整结论写进
 * Omni 单槽，`connection.ts` 也把同一条推入播报队列。Omni 读单槽讲了 25.6 s，
 * 回 `listening` 后队列不知道前台已经讲过，又重播 29.76 s。
 *
 * 判据用**去空白/标点后的 2-gram 重叠**，不是字符集合：集合会把「大贱/大剑」
 * 这种只差一个字的句子判成覆盖；2-gram 要求连续两个字都出现。短回执（「好的」
 * 「还在查，等下。」）先被 8 字门槛挡住，进度敷衍再被低重叠挡住。
 *
 * 长报告被 Omni 浓缩复述时命中率会掉到 30% 以下，所以还有第二条宽松路径：
 * 至少命中 20 个 2-gram，并且占**短侧**（复述或总结哪边更短）一半以上。
 * 短侧回退只服务「整份浓缩复述」；单项追问的 14–25 字回答不足以核销五项报告。
 */
export function foregroundCoveredReport(assistantSpoken: string, summary: string): boolean {
  const spokenCompact = compactOverlapText(assistantSpoken);
  const summaryCompact = compactOverlapText(summary);
  if (codePointLength(spokenCompact) < 8 || summaryCompact === '') return false;
  const summaryBigrams = bigramsOf(summaryCompact);
  if (summaryBigrams.size === 0) return false;
  const spokenBigrams = bigramsOf(spokenCompact);
  let hits = 0;
  for (const gram of summaryBigrams) {
    if (spokenBigrams.has(gram)) hits += 1;
  }
  if (hits < 3) return false;
  if (hits / summaryBigrams.size >= 0.30) return true;
  return hits >= 20 && hits / Math.min(summaryBigrams.size, spokenBigrams.size) >= 0.50;
}

/**
 * 前台这一轮是不是已经把被打断公告的剩余正文讲完。
 *
 * 与整份报告代播口径区分：剩余正文包含多句未播条目时，单项追问回答不得误判覆盖。
 * 两侧都走 {@link normalizeForCoverage}（中文数字/阿拉伯数字、全半角对称归一），
 * 再做**整段** 2-gram 召回；**绝不走短侧子集回退** —— 那会把「只答了其中一项」
 * 的短回答误判成整段剩余正文。剩余正文实际有多句时，还要求多数实质句逐句达标。
 */
export function foregroundCoveredRemaining(assistantSpoken: string, remainingText: string): boolean {
  const spokenNorm = normalizeForCoverage(assistantSpoken);
  const remainingNorm = normalizeForCoverage(remainingText);
  if (codePointLength(spokenNorm) < 8 || remainingNorm === '') return false;
  const remainingBigrams = bigramsOf(remainingNorm);
  if (remainingBigrams.size === 0) return false;
  const spokenBigrams = bigramsOf(spokenNorm);
  let hits = 0;
  for (const gram of remainingBigrams) {
    if (spokenBigrams.has(gram)) hits += 1;
  }
  if (hits < 3 || hits / remainingBigrams.size < 0.50) return false;
  const substantive = splitSpeechSentences(remainingText)
    .filter((sentence) => codePointLength(normalizeForCoverage(sentence)) >= 4);
  if (substantive.length >= 2) {
    let coveredCount = 0;
    for (const sentence of substantive) {
      const sentenceBigrams = bigramsOf(normalizeForCoverage(sentence));
      if (sentenceBigrams.size === 0) continue;
      let sentenceHits = 0;
      for (const gram of sentenceBigrams) {
        if (spokenBigrams.has(gram)) sentenceHits += 1;
      }
      if (sentenceHits / sentenceBigrams.size >= 0.35) coveredCount += 1;
    }
    if (substantive.length === 2) {
      if (coveredCount !== substantive.length) return false;
    } else if (coveredCount < Math.ceil(substantive.length * 0.60)) {
      return false;
    }
  }
  return true;
}

function compactOverlapText(text: string): string {
  return text.replace(COMPACT_DROP, '');
}

function bigramsOf(compact: string): ReadonlySet<string> {
  const chars = [...compact];
  const grams = new Set<string>();
  for (let i = 0; i + 1 < chars.length; i += 1) {
    grams.add(`${chars[i]}${chars[i + 1]}`);
  }
  return grams;
}

function applyEvent(state: LiveSessionState, event: LiveSessionEvent): Reduced | null {
  switch (event.type) {
    case 'session.disposed':
      return null;
    case 'lane.replaced':
      return applyLaneReplaced(state);
    case 'turn.delegated':
      return applyDelegated(state, event);
    case 'turn.early_guarded':
      return applyEarlyGuarded(state, event);
    case 'turn.recorded':
      return applyRecorded(state, event);
    case 'turn.reconciled':
      return applyReconciled(state, event);
    case 'task.lifecycle':
      return applyLifecycle(state, event);
    case 'task.progress_updated':
      return applyProgressUpdated(state, event);
    case 'task.query_refined':
      return applyQueryRefined(state, event);
    case 'task.cancelled_all':
      return applyCancelAll(state);
    case 'task.completed':
      return applyCompleted(state, event);
    case 'task.failed':
      return applyFailed(state, event);
    case 'task.speech_ready':
      return applySpeechReady(state, event);
    case 'announce.settled':
      return applyAnnounceSettled(state, event);
    case 'announce.resumed':
      return applyAnnounceResumed(state, event);
    case 'task.seeded':
      return applySeeded(state, event);
    case 'outbox.partial_notes_synced':
      return applyPartialNotesSynced(state, event);
    default: {
      const neverEvent: never = event;
      return neverEvent;
    }
  }
}

/**
 * 连接换了。代际加一，旧 item id 就地忘掉（新连接上删不到，也不该删）。
 * 在途任务不改成 cancelled，投递也绝不伪造 `dropped`：未播结论仍归 Outbox
 * 的 `pending` 负责，下一车道或补播队列可以继续结算。
 *
 * 工具回执去重按连接代际重置：新连接重新开始记账，旧代际发过的 callId
 * 不能挡住新代际的同一 callId。
 */
function applyLaneReplaced(
  state: LiveSessionState,
): Reduced {
  const seq = state.seq + 1;
  const epoch = nextEpoch(state.epoch);
  // 账本播种的任务属于新连接，不是上一代连接的残留；先把它们重基到新 epoch，
  // 否则快照的 `task.epoch !== state.epoch` 会把恢复出来的任务整条滤掉。
  const tasks = rebaseRecoveredTasks(state.tasks, epoch);
  const turns = state.turns.length === 0 ? state.turns : state.turns.map(clearOmniIds);
  return {
    state: {
      ...state,
      epoch,
      seq,
      sentToolCallIds: [],
      turns,
      tasks,
    },
    effects: [],
  };
}

function applyDelegated(
  state: LiveSessionState,
  event: Extract<LiveSessionEvent, { type: 'turn.delegated' }>,
): Reduced | null {
  // 畸形身份不建投影、不改投影。
  if (!hasValidEventIdentity(event)) return null;
  const existing = state.tasks[event.taskId];
  // 过期 attempt：直接拒绝，绝不顺手改写 state.turns 也不回 accepted_running（R5 G4）。
  if (existing !== undefined && !projectionMatches(existing, event)) return null;
  // 同尝试已终态（如早规则先完成、迟到的同轮 tool_call）：不改写 state/turns，
  // 仅补发工具回执闭合 Omni 的 function call 协议。已经回过的 callId 不再补发。
  if (existing !== undefined && isTerminal(existing.state)) {
    if (!isCallId(event.toolCallId) || state.sentToolCallIds.includes(event.toolCallId)) {
      return null;
    }
    return {
      state: {
        ...state,
        seq: state.seq + 1,
        sentToolCallIds: rememberToolCallId(state.sentToolCallIds, event.toolCallId),
      },
      effects: [{
        type: 'send_tool_output',
        callId: event.toolCallId,
        output: acceptedToolOutput(event.taskId),
      }],
    };
  }
  const seq = state.seq + 1;
  const task = taskForDelegated(state, event, existing, seq);
  if (task === null) return null;
  const tasks = sameTask(existing, task) ? state.tasks : putTask(state.tasks, task);
  const order = tasks === state.tasks ? state.taskOrder : withTaskId(state.taskOrder, task.taskId);
  const turn = mergeDelegatedTurn(state, event);
  const turns = placeTurn(state.turns, turn);
  const effects: LiveSessionEffect[] = [];
  let sentToolCallIds = state.sentToolCallIds;
  if (isCallId(event.toolCallId) && !sentToolCallIds.includes(event.toolCallId)) {
    sentToolCallIds = rememberToolCallId(sentToolCallIds, event.toolCallId);
    effects.push({
      type: 'send_tool_output',
      callId: event.toolCallId,
      output: acceptedToolOutput(event.taskId),
    });
  }
  if (
    effects.length === 0
    && tasks === state.tasks
    && turns === state.turns
    && sentToolCallIds === state.sentToolCallIds
  ) {
    return null;
  }
  const unchanged = tasks === state.tasks
    && turns === state.turns
    && sentToolCallIds === state.sentToolCallIds;
  return {
    state: unchanged ? state : { ...state, seq, tasks, taskOrder: order, turns, sentToolCallIds },
    effects,
  };
}

function applyEarlyGuarded(
  state: LiveSessionState,
  event: Extract<LiveSessionEvent, { type: 'turn.early_guarded' }>,
): Reduced | null {
  if (!hasValidEventIdentity(event)) return null;
  const existing = state.tasks[event.taskId];
  // 过期 attempt / 已终态任务：直接拒绝，既不建任务，也不改写 state.turns。
  if (existing !== undefined && (!projectionMatches(existing, event) || isTerminal(existing.state))) {
    return null;
  }
  const index = findTurn(state.turns, state.epoch, event.turnNo);
  const current = index >= 0 ? state.turns[index] : undefined;
  const itemIds = deleteIds(current, event.omniAssistantItemIds, existing);
  const seq = state.seq + 1;
  const task = taskForEarly(state, event, existing, itemIds.length > 0, seq);
  if (task === null) return null;
  const tasks = sameTask(existing, task) ? state.tasks : putTask(state.tasks, task);
  const order = tasks === state.tasks ? state.taskOrder : withTaskId(state.taskOrder, task.taskId);
  const turn = mergeEarlyTurn(state, event, current, itemIds.length > 0);
  const turns = placeTurn(state.turns, turn);
  const effects: LiveSessionEffect[] = [];
  if (itemIds.length > 0) effects.push({ type: 'delete_omni_items', itemIds });
  if (effects.length === 0 && tasks === state.tasks && turns === state.turns) return null;
  const bumped = tasks !== state.tasks || turns !== state.turns;
  return {
    state: {
      ...state,
      seq: bumped ? seq : state.seq,
      tasks,
      taskOrder: order,
      turns,
    },
    effects,
  };
}

function applyRecorded(
  state: LiveSessionState,
  event: Extract<LiveSessionEvent, { type: 'turn.recorded' }>,
): Reduced | null {
  const turn = turnFromRecorded(state, event);
  const index = findTurn(state.turns, state.epoch, event.turnNo);
  const current = index >= 0 ? state.turns[index] : undefined;
  const lastAnsweredLane = turn.assistantSpoken.trim() !== '' ? turn.lane : state.lastAnsweredLane;
  const seq = state.seq + 1;
  // 前台已经把结论讲出来时，后台任务不必再进空窗播报队列（否则就是双讲）。
  // 有 AttemptRef 的任务只发 `mark_source_covered` 意图，由解释器先写 Outbox
  // 再结算投影；reducer 自己绝不把 `pending` 改成 `spoken`。
  // 零音频纯文本收尾（`audioConfirmed === false`）用户并未听见，严禁代播核销。
  const covered = event.audioConfirmed === false
    ? { tasks: state.tasks, refs: [], legacyCovered: [], coveredAnnounceIds: [] }
    : markForegroundCoveredTasks(state, turn, seq);
  const tasks = covered.tasks;
  const turnChanged = current === undefined || !sameTurn(current, turn);
  const effects: LiveSessionEffect[] = covered.refs.length === 0
    && covered.legacyCovered.length === 0
    && covered.coveredAnnounceIds.length === 0
    ? []
    : [{
      type: 'mark_source_covered',
      refs: covered.refs,
      ...(covered.legacyCovered.length === 0 ? {} : { legacyCovered: covered.legacyCovered }),
      ...(covered.coveredAnnounceIds.length === 0 ? {} : { coveredAnnounceIds: covered.coveredAnnounceIds }),
      reason: 'foreground_covered',
    }];
  if (
    !turnChanged
    && tasks === state.tasks
    && lastAnsweredLane === state.lastAnsweredLane
    && effects.length === 0
  ) {
    return null;
  }
  return {
    state: {
      ...state,
      seq,
      turns: turnChanged ? placeTurn(state.turns, turn) : state.turns,
      tasks,
      lastAnsweredLane,
    },
    effects,
  };
}

interface ForegroundCoverage {
  readonly tasks: Readonly<Record<string, LiveTaskRecord>>;
  readonly refs: readonly AttemptRef[];
  readonly legacyCovered: readonly { readonly taskId: string; readonly announceId?: string }[];
  /** 无 `AttemptRef` 的独立公告：由 `coverSources` 直接按 announceId 结算。 */
  readonly coveredAnnounceIds: readonly string[];
}

/**
 * 前台代播消重。只认当前代际、非静默、已跑完、还没播过的任务。
 *
 * 带 `attemptId` 的任务不能只在 reducer 里改 `delivered`：把它收成合法
 * `AttemptRef` 交给 `mark_source_covered`，由 Outbox 的 1:1 / N:1 覆盖语义
 * 决定是否真的结清。无 `attemptId` 的旧投影同时记录到 `legacyCovered`，
 * 让解释器同步结清 Outbox 中对应的待播条目，避免重连或调度器重复播报。
 *
 * 部分播报注记同样在扫描范围内：前台这一轮把 `remainingText` 说完了，
 * 就等于替播报队列念过了尾段 —— 必须立刻核销，否则稍后的自动/手动续播会双播。
 * 有 `sourceRefs` 的走 `refs`（由 `coverSources` 先写 Outbox 再投影结算）；
 * 0 源的独立公告只能按 `announceId` 核销。
 */
function markForegroundCoveredTasks(
  state: LiveSessionState,
  turn: LiveTurnRecord,
  seq: number,
): ForegroundCoverage {
  if (turn.truncated || turn.assistantSpoken.trim() === '') {
    return { tasks: state.tasks, refs: [], legacyCovered: [], coveredAnnounceIds: [] };
  }
  let tasks: Record<string, LiveTaskRecord> | null = null;
  const refs: AttemptRef[] = [];
  const legacyCovered: Array<{ readonly taskId: string; readonly announceId?: string }> = [];
  // 已进入部分播报注记的任务只能由剩余正文判据结算；整份报告判据会把
  // 「只答了其中一项」的追问误当成已播完整内容，绝不能让 state.tasks 抢先核销。
  const partialRefKeys = new Set<string>();
  for (const note of state.partialNotes ?? []) {
    for (const raw of note.sourceRefs) {
      const partialRef = readAttemptRef(raw);
      if (partialRef !== null) partialRefKeys.add(attemptRefKey(partialRef));
    }
  }
  if (turn.lane === 'live') {
    for (const taskId of state.taskOrder) {
      const task = state.tasks[taskId];
      if (task === undefined || task.epoch !== state.epoch || isSilentTask(task)) continue;
      if (task.state !== 'completed' && task.state !== 'failed') continue;
      if (task.delivered !== 'pending') continue;
      const ref = readAttemptRef(task);
      if (ref !== null && partialRefKeys.has(attemptRefKey(ref))) continue;
      // 完整核实稿也在比对范围内：Omni 念的是长报告的后半段时，160 字 summary
      // 根本覆盖不到，只比 summary 会把已经讲过的任务又排进播报队列（双讲）。
      const summary = task.summary?.trim() ?? '';
      const verbatim = task.verbatim?.trim() ?? '';
      const isCovered = (summary !== '' && foregroundCoveredReport(turn.assistantSpoken, summary))
        || (verbatim !== '' && foregroundCoveredReport(turn.assistantSpoken, verbatim));
      if (!isCovered) continue;
      if (ref !== null) {
        refs.push(ref);
        continue;
      }
      // 无 attemptId 的旧投影保持 reducer 内更新，并交由解释器结清对应 Outbox 条目。
      if (task.attemptId !== undefined) continue;
      if (tasks === null) tasks = { ...state.tasks };
      tasks[taskId] = { ...task, delivered: 'spoken', updatedSeq: seq };
      legacyCovered.push({
        taskId,
        ...(task.announceId === undefined ? {} : { announceId: task.announceId }),
      });
    }
  }
  const coveredAnnounceIds: string[] = [];
  const refKeys = new Set(refs.map((ref) => attemptRefKey(ref)));
  const seenAnnounceIds = new Set<string>();
  for (const note of state.partialNotes ?? []) {
    if (!foregroundCoveredRemaining(turn.assistantSpoken, note.remainingText)) continue;
    if (note.sourceRefs.length > 0) {
      for (const raw of note.sourceRefs) {
        const ref = readAttemptRef(raw);
        if (ref === null) continue;
        const key = attemptRefKey(ref);
        if (refKeys.has(key)) continue;
        refKeys.add(key);
        refs.push(ref);
      }
      continue;
    }
    if (seenAnnounceIds.has(note.announceId)) continue;
    seenAnnounceIds.add(note.announceId);
    coveredAnnounceIds.push(note.announceId);
  }
  return { tasks: tasks ?? state.tasks, refs, legacyCovered, coveredAnnounceIds };
}

/** 只改票据完全相同的最后一条。对不上就原样返回，连序号都不动。 */
function applyReconciled(
  state: LiveSessionState,
  event: Extract<LiveSessionEvent, { type: 'turn.reconciled' }>,
): Reduced | null {
  const index = findTicket(state.turns, event.ticket);
  if (index < 0) return null;
  const turn = state.turns[index];
  if (turn === undefined) return null;
  const endedAtMs = event.endedAtMs ?? turn.endedAtMs;
  if (turn.truncated === event.truncated && turn.endedAtMs === endedAtMs) return null;
  const next: LiveTurnRecord = { ...turn, truncated: event.truncated, endedAtMs };
  return {
    state: { ...state, seq: state.seq + 1, turns: replaceAt(state.turns, index, next) },
    effects: [],
  };
}

/** taskId 必须非空；有 attemptId 时它也必须能组成合法 `AttemptRef`。 */
function hasValidEventIdentity(event: {
  readonly taskId?: unknown;
  readonly attemptId?: unknown;
}): boolean {
  if (typeof event.taskId !== 'string' || event.taskId === '') return false;
  if (event.attemptId === undefined) return true;
  return readAttemptRef(event) !== null;
}

/**
 * 事件身份是否仍属于当前投影。
 *
 * 有 `attemptId` 时按 `AttemptRef` 严格匹配（taskId + attemptId 都必须相等）；
 * 无 `attemptId` 的旧事件只按 taskId 匹配。缺失 attempt 不是通配符：
 * 带 attempt 的投影只在事件也带同一个 attempt 时才被改写。
 */
function projectionMatches(
  task: LiveTaskRecord,
  event: { readonly taskId?: unknown; readonly attemptId?: unknown },
): boolean {
  if (event.taskId !== task.taskId) return false;
  if (event.attemptId === undefined) return true;
  const stored = readAttemptRef(task);
  const incoming = readAttemptRef({
    taskId: event.taskId,
    attemptId: event.attemptId,
  });
  return stored !== null && incoming !== null && sameAttemptRef(stored, incoming);
}

/** 对外汇报补齐投影当前的 attempt；无 attempt 的旧任务保持原字段形状。 */
function completeReportIdentity(
  report: BackgroundTaskReport,
  ref: AttemptRef | null,
): BackgroundTaskReport {
  if (ref === null || report.attemptId === ref.attemptId) return report;
  return { ...report, attemptId: ref.attemptId };
}

function retryResettable(state: LiveTaskState): boolean {
  return state === 'completed' || state === 'failed' || state === 'cancelled' || state === 'unknown';
}

function applyLifecycle(
  state: LiveSessionState,
  event: Extract<LiveSessionEvent, { type: 'task.lifecycle' }>,
): Reduced | null {
  if (!hasValidEventIdentity(event)) return null;
  const existing = state.tasks[event.taskId];
  if (existing !== undefined) {
    const same = projectionMatches(existing, event);
    if (!same) {
      // 同一 taskId 的新 attempt 只有从旧终态重新 queued 才能重置投影。
      // 事件必须显式带新的合法 attemptId，旧 attempt 的迟到 queued 不能冒充。
      if (
        event.status === 'queued'
        && event.attemptId !== undefined
        && readAttemptRef(event) !== null
        && retryResettable(existing.state)
      ) {
        return applyQueuedReset(state, event);
      }
      return null;
    }
  }
  if (existing !== undefined && isTerminal(existing.state)) return null;
  if (event.status === 'upgraded') return applyUpgraded(state, event);
  if (event.status === 'unknown') return applyUnknown(state, event, existing);
  if (event.status === 'cancelled') return applyCancelOne(state, event, existing);
  if (event.status === 'running') return applyRunning(state, event, existing);
  return applyQueued(state, event, existing);
}

/** 只接受有限数；`0` 是合法开始时刻。 */
function finiteStartedAt(value: unknown): number | undefined {
  return typeof value === 'number' && Number.isFinite(value) ? value : undefined;
}

/**
 * 同一次尝试的开始时刻一旦写过就不再覆盖；只有还没写过时才接受新事实。
 * 判断必须用 `=== undefined`，不能用真值判断（`0` 有效）。
 */
function mergedStartedAt(
  existing: LiveTaskRecord | undefined,
  incoming: unknown,
): number | undefined {
  if (existing?.startedAt !== undefined) return existing.startedAt;
  return finiteStartedAt(incoming);
}

/** 终态清空阶段词：删掉键，而不是留一个 `undefined` 的可枚举属性。 */
function withoutProgressStage(task: LiveTaskRecord): LiveTaskRecord {
  const { progressStage: _omitted, ...rest } = task;
  return rest;
}

/** 阶段词只留单行、去首尾空白，并按码点截到 32；空串表示没有可投影的进展。 */
function normalizeProgressStage(text: unknown): string {
  if (typeof text !== 'string') return '';
  return clipCodePoints(text.replace(/\s+/gu, ' ').trim(), 32).trim();
}

function applyProgressUpdated(
  state: LiveSessionState,
  event: Extract<LiveSessionEvent, { type: 'task.progress_updated' }>,
): Reduced | null {
  if (!hasValidEventIdentity(event)) return null;
  const existing = state.tasks[event.taskId];
  if (existing === undefined || !projectionMatches(existing, event)) return null;
  if (isTerminal(existing.state) || isSilentTask(existing)) return null;
  const stage = normalizeProgressStage(event.stage);
  if (stage === '' || stage === existing.progressStage) return null;
  const seq = state.seq + 1;
  return {
    state: {
      ...state,
      seq,
      tasks: putTask(state.tasks, { ...existing, progressStage: stage, updatedSeq: seq }),
    },
    effects: [],
  };
}

/**
 * 主任务查询被宿主标签精化（S3-5）。
 *
 * 只改写当前代际、非终态、非静默且身份仍匹配的投影：旧代次 / 旧 attempt 的
 * 迟到精化不得覆盖新投影。文本按 `oneLine` 折叠全部空白（含 `\t\r\n` 与全角
 * 空格）后再裁到 {@link MAX_REFINED_QUERY_CHARS} 个码点；空白或与现值相同就
 * 不产生新状态，也不发多余的 `sync_omni_snapshot`。
 *
 * 这里绝不碰 `task.lifecycle(status: 'upgraded')`：那条既有约束仍只对 `queued`
 * 生效（见 {@link applyUpgraded}）。
 */
function applyQueryRefined(
  state: LiveSessionState,
  event: Extract<LiveSessionEvent, { type: 'task.query_refined' }>,
): Reduced | null {
  if (!hasValidEventIdentity(event)) return null;
  if (typeof event.query !== 'string') return null;
  const existing = state.tasks[event.taskId];
  if (existing === undefined || existing.epoch !== state.epoch) return null;
  if (isTerminal(existing.state) || isSilentTask(existing)) return null;
  if (!projectionMatches(existing, event)) return null;
  const query = clipCodePoints(
    event.query.replace(/[\s\u0085]+/gu, ' ').trim(),
    MAX_REFINED_QUERY_CHARS,
  ).trim();
  if (query === '' || query === existing.query) return null;
  const seq = state.seq + 1;
  return {
    state: {
      ...state,
      seq,
      tasks: putTask(state.tasks, { ...existing, query, updatedSeq: seq }),
    },
    effects: [],
  };
}

function applyQueuedReset(
  state: LiveSessionState,
  event: Extract<LiveSessionEvent, { type: 'task.lifecycle' }>,
): Reduced | null {
  const seq = state.seq + 1;
  const existing = state.tasks[event.taskId];
  const silent = event.silent === true || event.source === 'memory_silent';
  const task = createTask({
    taskId: event.taskId,
    ...(event.attemptId === undefined ? {} : { attemptId: event.attemptId }),
    turnNo: event.turnNo ?? existing?.turnNo,
    epoch: state.epoch,
    source: event.source ?? existing?.source ?? 'tool_call',
    query: event.query ?? existing?.query ?? '',
    state: 'queued',
    executed: false,
    delivered: silent ? 'silent' : 'pending',
    startedAt: event.startedAt,
    updatedSeq: seq,
  });
  if (task === null) return null;
  return {
    state: {
      ...state,
      seq,
      tasks: putTask(state.tasks, task),
      taskOrder: withTaskId(state.taskOrder, task.taskId),
    },
    effects: [],
  };
}

function applyUnknown(
  state: LiveSessionState,
  event: Extract<LiveSessionEvent, { type: 'task.lifecycle' }>,
  existing: LiveTaskRecord | undefined,
): Reduced | null {
  if (existing === undefined) {
    const seq = state.seq + 1;
    const silent = event.silent === true || event.source === 'memory_silent';
    const task = createTask({
      taskId: event.taskId,
      ...(event.attemptId === undefined ? {} : { attemptId: event.attemptId }),
      
      turnNo: event.turnNo,
      epoch: state.epoch,
      source: event.source ?? 'tool_call',
      query: event.query ?? '',
      state: 'unknown',
      executed: false,
      delivered: silent ? 'silent' : 'pending',
      startedAt: mergedStartedAt(existing, event.startedAt),
      updatedSeq: seq,
    });
    if (task === null) return null;
    return {
      state: {
        ...state,
        seq,
        tasks: putTask(state.tasks, task),
        taskOrder: withTaskId(state.taskOrder, task.taskId),
      },
      effects: [],
    };
  }
  const seq = state.seq + 1;
  const startedAt = mergedStartedAt(existing, event.startedAt);
  const next: LiveTaskRecord = {
    ...withAttemptIdentity(existing, event),
    ...(startedAt === undefined ? {} : { startedAt }),
    state: 'unknown',
    executed: false,
    updatedSeq: seq,
  };
  if (sameTask(existing, next)) return null;
  return { state: { ...state, seq, tasks: putTask(state.tasks, next) }, effects: [] };
}

function applySeeded(
  state: LiveSessionState,
  event: Extract<LiveSessionEvent, { type: 'task.seeded' }>,
): Reduced | null {
  if (!hasValidEventIdentity(event)) return null;
  const existing = state.tasks[event.taskId];
  if (existing !== undefined && !projectionMatches(existing, event)) return null;
  const seq = state.seq + 1;
  const task = createTask({
    taskId: event.taskId,
    ...(event.attemptId === undefined ? {} : { attemptId: event.attemptId }),
    turnNo: event.turnNo,
    epoch: state.epoch,
    source: event.source,
    query: event.query,
    state: event.state,
    executed: event.executed,
    delivered: event.delivered,
    ...(event.recovered === true ? { recovered: true } : {}),
    ...(event.canonicalUser === undefined ? {} : { canonicalUser: event.canonicalUser }),
    ...(event.summary === undefined ? {} : { summary: event.summary }),
    ...(event.verbatim === undefined ? {} : { verbatim: event.verbatim }),
    ...(event.needsConfirm === undefined ? {} : { needsConfirm: event.needsConfirm }),
    ...(event.emotion === undefined ? {} : { emotion: event.emotion }),
    startedAt: mergedStartedAt(existing, event.startedAt),
    updatedSeq: seq,
  });
  if (task === null) return null;
  return {
    state: {
      ...state,
      seq,
      tasks: putTask(state.tasks, task),
      taskOrder: withTaskId(state.taskOrder, task.taskId),
    },
    effects: [],
  };
}

function applyPartialNotesSynced(
  state: LiveSessionState,
  event: Extract<LiveSessionEvent, { type: 'outbox.partial_notes_synced' }>,
): Reduced | null {
  // 前台动态上下文只留最近几条：更旧的尾段没有追问价值，还会挤掉当前结论。
  const notes = event.notes.slice(-MAX_PARTIAL_NOTES);
  if (samePartialNotes(state.partialNotes ?? [], notes)) return null;
  return {
    state: {
      ...state,
      seq: state.seq + 1,
      partialNotes: notes,
    },
    effects: [],
  };
}

/**
 * 新的播报正文到达时，旧的部分播报注记降为低权重备查：只在用户追问时才补。
 *
 * 全部已降级或没有注记时返回原数组引用（reducer 据此保持状态与快照不动）。
 */
function degradePartialNotes(
  notes: readonly PartialDeliveryNote[] | undefined,
): readonly PartialDeliveryNote[] | undefined {
  if (notes === undefined || notes.length === 0) return notes;
  if (notes.every((note) => note.degraded === true)) return notes;
  return notes.map((note) => ({ ...note, degraded: true }));
}

function samePartialNotes(
  left: readonly PartialDeliveryNote[],
  right: readonly PartialDeliveryNote[],
): boolean {
  if (left.length !== right.length) return false;
  for (let i = 0; i < left.length; i += 1) {
    const a = left[i];
    const b = right[i];
    if (a === undefined || b === undefined) return false;
    if (
      a.announceId !== b.announceId
      || a.query !== b.query
      || a.remainingText !== b.remainingText
      || a.degraded !== b.degraded
    ) {
      return false;
    }
    if (a.sourceRefs.length !== b.sourceRefs.length) return false;
    for (let j = 0; j < a.sourceRefs.length; j += 1) {
      const leftRef = a.sourceRefs[j];
      const rightRef = b.sourceRefs[j];
      if (
        leftRef === undefined
        || rightRef === undefined
        || !sameAttemptRef(leftRef, rightRef)
      ) {
        return false;
      }
    }
  }
  return true;
}

function withAttemptIdentity(
  task: LiveTaskRecord,
  event: { readonly attemptId?: string; readonly taskId?: string },
): LiveTaskRecord {
  if (event.attemptId === undefined) return task;
  const ref = readAttemptRef({
    taskId: event.taskId ?? task.taskId,
    attemptId: event.attemptId,
  });
  if (ref === null || ref.attemptId === task.attemptId) return task;
  return { ...task, attemptId: ref.attemptId };
}

function applyUpgraded(
  state: LiveSessionState,
  event: Extract<LiveSessionEvent, { type: 'task.lifecycle' }>,
): Reduced | null {
  const existing = state.tasks[event.taskId];
  if (existing === undefined || existing.state !== 'queued') return null;
  if (!projectionMatches(existing, event)) return null;
  if (event.query === undefined || event.query === existing.query) return null;
  const seq = state.seq + 1;
  const startedAt = mergedStartedAt(existing, event.startedAt);
  const next: LiveTaskRecord = {
    ...withAttemptIdentity(existing, event),
    query: event.query,
    ...(startedAt === undefined ? {} : { startedAt }),
    updatedSeq: seq,
  };
  return {
    state: { ...state, seq, tasks: putTask(state.tasks, next) },
    effects: [],
  };
}

function applyCancelAll(state: LiveSessionState): Reduced | null {
  const seq = state.seq + 1;
  let tasks: Record<string, LiveTaskRecord> | null = null;
  for (const taskId of state.taskOrder) {
    const task = state.tasks[taskId];
    if (task === undefined || isSilentTask(task)) continue;
    if (task.state !== 'queued' && task.state !== 'running' && task.state !== 'unknown') continue;
    if (tasks === null) tasks = { ...state.tasks };
    tasks[taskId] = {
      ...withoutProgressStage(task),
      state: 'cancelled',
      executed: false,
      delivered: 'dropped',
      updatedSeq: seq,
    };
  }
  if (tasks === null) return null;
  return { state: { ...state, seq, tasks }, effects: [] };
}

function applyCompleted(
  state: LiveSessionState,
  event: Extract<LiveSessionEvent, { type: 'task.completed' }>,
): Reduced | null {
  if (!hasValidEventIdentity(event.report)) return null;
  const existing = state.tasks[event.report.taskId];
  // 旧 attempt 的结果不得回写新 attempt 的投影；终态也不可逆。
  if (existing !== undefined && !projectionMatches(existing, event.report)) return null;
  if (existing !== undefined && isTerminal(existing.state)) return null;
  const silent = isSilentReport(event.report.source, event.silent, existing);
  const canonical = trimmed(event.canonicalUser);
  const seq = state.seq + 1;
  const turnNo = event.turnNo ?? existing?.turnNo;
  const epoch = existing?.epoch ?? state.epoch;
  const located = turnNo === undefined ? undefined : locateTurn(state.turns, epoch, turnNo);
  const task = taskForCompleted(event, existing, {
    seq,
    silent,
    canonical,
    turnNo,
    epoch,
  });
  if (task === null) return null;
  const report = completeReportIdentity(event.report, readAttemptRef(task));
  const tasks = putTask(state.tasks, task);
  const order = withTaskId(state.taskOrder, task.taskId);
  // 新的非静默完成播报即将出声：此前暴露的尾段全部降级为备查，
  // 免得旧注记与新结论在单槽里抢篇幅。
  const partialNotes = !silent && event.awaitingSpeech !== true
    ? degradePartialNotes(state.partialNotes)
    : state.partialNotes;
  let turns = state.turns;
  const effects: LiveSessionEffect[] = [];
  if (canonical !== undefined && located !== undefined) {
    if (located.turn.canonicalUser !== canonical) {
      turns = replaceAt(turns, located.index, { ...located.turn, canonicalUser: canonical });
    }
    if (canonical !== located.turn.rawAsr.trim()) {
      effects.push({
        type: 'emit_ui_asr_replace',
        text: canonical,
        previous: located.turn.rawAsr,
      });
    }
  }
  // `awaitingSpeech` 的正文由 Phase B 的 `task.speech_ready` 补投；
  // 此刻只登记投递态，不能提前发一次空正文的 `deliver_report`。
  if (!silent && event.awaitingSpeech !== true) {
    effects.push(deliverEffect(report, {
      turnNo,
      canonicalUser: canonical,
      previousUserText: located?.turn.rawAsr,
    }));
  }
  return {
    state: {
      ...state,
      seq,
      tasks,
      taskOrder: order,
      turns,
      ...(partialNotes !== state.partialNotes ? { partialNotes } : {}),
    },
    effects,
  };
}

function applyFailed(
  state: LiveSessionState,
  event: Extract<LiveSessionEvent, { type: 'task.failed' }>,
): Reduced | null {
  if (!hasValidEventIdentity(event.report)) return null;
  const existing = state.tasks[event.report.taskId];
  if (existing !== undefined && !projectionMatches(existing, event.report)) return null;
  if (existing !== undefined && isTerminal(existing.state)) return null;
  const silent = isSilentReport(event.report.source, event.silent, existing);
  const seq = state.seq + 1;
  const turnNo = event.turnNo ?? existing?.turnNo;
  const task = taskForFailed(state, event, existing, seq, silent, turnNo);
  if (task === null) return null;
  const report = completeReportIdentity(event.report, readAttemptRef(task));
  const tasks = putTask(state.tasks, task);
  const order = withTaskId(state.taskOrder, task.taskId);
  const located = turnNo === undefined ? undefined : locateTurn(state.turns, task.epoch, turnNo);
  const effects: LiveSessionEffect[] = [];
  // 同 `applyCompleted`：终态待正文时不发空汇报，等 `task.speech_ready` 补齐。
  if (!silent && event.awaitingSpeech !== true) {
    effects.push(deliverEffect(report, {
      turnNo,
      previousUserText: located?.turn.rawAsr,
    }));
  }
  return {
    state: { ...state, seq, tasks, taskOrder: order },
    effects,
  };
}

/**
 * Phase B：原生预结算（`awaiting_speech`）的正文到达，经 reducer 推进投递。
 *
 * 执行终态由 Phase A 决定，这里绝不改写 `state` / `executed`：failed 仍是
 * failed/executed=false，completed 仍是 completed/executed=true。只把正文与
 * 投递身份并进来，把 `delivered` 从「等待正文」推进为 `pending`，再发射唯一一次
 * `deliver_report`；随后 `announce.settled` 才能按正常口径收成 `spoken`。
 */
function applySpeechReady(
  state: LiveSessionState,
  event: Extract<LiveSessionEvent, { type: 'task.speech_ready' }>,
): Reduced | null {
  if (!hasValidEventIdentity(event.report)) return null;
  const existing = state.tasks[event.report.taskId];
  if (existing === undefined) return null;
  if (!projectionMatches(existing, event.report)) return null;
  if (isSilentTask(existing)) return null;
  if (existing.state !== 'completed' && existing.state !== 'failed') return null;
  if (existing.delivered !== 'awaiting_speech') return null;
  const seq = state.seq + 1;
  const turnNo = event.turnNo ?? existing.turnNo;
  const canonical = trimmed(event.canonicalUser) ?? trimmed(event.report.canonicalUser);
  // Phase B 的正文即将出声，与 `applyCompleted` 同口径：旧尾段降级为备查。
  const partialNotes = degradePartialNotes(state.partialNotes);
  const next: LiveTaskRecord = {
    ...existing,
    summary: event.report.summary,
    verbatim: event.report.verbatim,
    needsConfirm: event.report.needsConfirm,
    emotion: event.report.emotion ?? existing.emotion,
    announceId: event.report.announceId ?? existing.announceId,
    canonicalUser: canonical ?? existing.canonicalUser,
    query: completedQuery(existing, event.report.query),
    delivered: 'pending',
    updatedSeq: seq,
  };
  const located = turnNo === undefined
    ? undefined
    : locateTurn(state.turns, existing.epoch, turnNo);
  let turns = state.turns;
  const effects: LiveSessionEffect[] = [];
  if (canonical !== undefined && located !== undefined) {
    if (located.turn.canonicalUser !== canonical) {
      turns = replaceAt(turns, located.index, { ...located.turn, canonicalUser: canonical });
    }
    if (canonical !== located.turn.rawAsr.trim()) {
      effects.push({
        type: 'emit_ui_asr_replace',
        text: canonical,
        previous: located.turn.rawAsr,
      });
    }
  }
  effects.push(deliverEffect(completeReportIdentity(event.report, readAttemptRef(next)), {
    turnNo,
    canonicalUser: canonical,
    previousUserText: located?.turn.rawAsr,
  }));
  return {
    state: {
      ...state,
      seq,
      tasks: putTask(state.tasks, next),
      turns,
      ...(partialNotes !== state.partialNotes ? { partialNotes } : {}),
    },
    effects,
  };
}

function applyAnnounceSettled(
  state: LiveSessionState,
  event: Extract<LiveSessionEvent, { type: 'announce.settled' }>,
): Reduced | null {
  if (!hasValidEventIdentity(event) || event.taskId === undefined) return null;
  const taskId = event.taskId;
  const existing = state.tasks[taskId];
  if (existing === undefined) {
    const summary = trimmed(event.summary);
    if (event.outcome !== 'spoken' || summary === undefined) return null;
    const seq = state.seq + 1;
    const task = createTask({
      taskId,
      ...(event.attemptId === undefined ? {} : { attemptId: event.attemptId }),
      epoch: state.epoch,
      source: 'dsh_background',
      query: event.query?.trim() || '后台任务',
      state: 'completed',
      executed: true,
      summary,
      delivered: 'spoken',
      updatedSeq: seq,
    });
    if (task === null) return null;
    return {
      state: {
        ...state,
        seq,
        tasks: putTask(state.tasks, task),
        taskOrder: withTaskId(state.taskOrder, task.taskId),
      },
      effects: [],
    };
  }
  // 已经终结的投递绝不覆盖；迟到的 interrupted/dropped 不得把已说完的结论改回去。
  // 唯一例外是 `interrupted → spoken`：前台代播把剩余内容念完，可将部分投递
  // 直接核销为已说；`interrupted → dropped/interrupted` 仍一律拒绝。
  const allowed = existing.delivered === 'pending'
    || (existing.delivered === 'interrupted' && event.outcome === 'spoken');
  if (!allowed) return null;
  if (!projectionMatches(existing, event)) return null;
  if (isSilentTask(existing)) return null;
  const seq = state.seq + 1;
  const next: LiveTaskRecord = {
    ...existing,
    delivered: event.outcome,
    updatedSeq: seq,
  };
  return {
    state: { ...state, seq, tasks: putTask(state.tasks, next) },
    effects: [],
  };
}

/**
 * 续播把被打断的投递恢复成 `pending`（`partially_delivered → pending`）。
 *
 * 只认当前投影的当前 attempt，且它必须正好停在 `interrupted`：已说完、已作废、
 * 静默记忆或过期 attempt 的迟到续播事件一律不改写任何状态（幂等返回 `null`）。
 */
function applyAnnounceResumed(
  state: LiveSessionState,
  event: Extract<LiveSessionEvent, { type: 'announce.resumed' }>,
): Reduced | null {
  if (!hasValidEventIdentity(event)) return null;
  const existing = state.tasks[event.taskId];
  if (existing === undefined) return null;
  if (!projectionMatches(existing, event)) return null;
  if (isSilentTask(existing)) return null;
  if (existing.delivered !== 'interrupted') return null;
  const seq = state.seq + 1;
  return {
    state: {
      ...state,
      seq,
      tasks: putTask(state.tasks, { ...existing, delivered: 'pending', updatedSeq: seq }),
    },
    effects: [],
  };
}

function applyCancelOne(
  state: LiveSessionState,
  event: Extract<LiveSessionEvent, { type: 'task.lifecycle' }>,
  existing: LiveTaskRecord | undefined,
): Reduced | null {
  if (existing === undefined) {
    // 取消事件可能先于 queued/running 到达（或被有界账本淘汰后再迟到）。
    // 仍收成一条已结算的终态记录，保证任务序号与淘汰顺序可复算，且不会
    // 在快照里留下一个「未执行完」的幽灵。
    const silent = event.silent === true || event.source === 'memory_silent';
    const seq = state.seq + 1;
    const task = createTask({
      taskId: event.taskId,
      ...(event.attemptId === undefined ? {} : { attemptId: event.attemptId }),
      
      turnNo: event.turnNo,
      epoch: state.epoch,
      source: event.source ?? 'tool_call',
      query: event.query ?? '',
      state: 'cancelled',
      executed: false,
      delivered: silent ? 'silent' : 'dropped',
      startedAt: mergedStartedAt(existing, event.startedAt),
      updatedSeq: seq,
    });
    if (task === null) return null;
    return {
      state: {
        ...state,
        seq,
        tasks: putTask(state.tasks, task),
        taskOrder: withTaskId(state.taskOrder, task.taskId),
      },
      effects: [],
    };
  }
  if (
    existing.state !== 'queued'
    && existing.state !== 'running'
    && existing.state !== 'unknown'
  ) {
    return null;
  }
  const seq = state.seq + 1;
  const silent = isSilentTask(existing) || event.silent === true || event.source === 'memory_silent';
  const startedAt = mergedStartedAt(existing, event.startedAt);
  const next: LiveTaskRecord = {
    ...withoutProgressStage(withAttemptIdentity(existing, event)),
    state: 'cancelled',
    executed: false,
    delivered: silent ? 'silent' : 'dropped',
    ...(startedAt === undefined ? {} : { startedAt }),
    updatedSeq: seq,
  };
  return { state: { ...state, seq, tasks: putTask(state.tasks, next) }, effects: [] };
}

function applyRunning(
  state: LiveSessionState,
  event: Extract<LiveSessionEvent, { type: 'task.lifecycle' }>,
  existing: LiveTaskRecord | undefined,
): Reduced | null {
  const silent = isSilentReport(event.source, event.silent, existing);
  if (existing === undefined) {
    const seq = state.seq + 1;
    const task = createTask({
      taskId: event.taskId,
      ...(event.attemptId === undefined ? {} : { attemptId: event.attemptId }),
      
      turnNo: event.turnNo,
      epoch: state.epoch,
      source: event.source ?? 'tool_call',
      query: event.query ?? '',
      state: 'running',
      executed: false,
      delivered: silent ? 'silent' : 'pending',
      startedAt: mergedStartedAt(existing, event.startedAt),
      updatedSeq: seq,
    });
    if (task === null) return null;
    return {
      state: {
        ...state,
        seq,
        tasks: putTask(state.tasks, task),
        taskOrder: withTaskId(state.taskOrder, task.taskId),
      },
      effects: [],
    };
  }
  if (existing.state !== 'queued') return null;
  const seq = state.seq + 1;
  const startedAt = mergedStartedAt(existing, event.startedAt);
  const next: LiveTaskRecord = {
    ...withAttemptIdentity(existing, event),
    ...(startedAt === undefined ? {} : { startedAt }),
    state: 'running',
    executed: false,
    delivered: silent || isSilentTask(existing) ? 'silent' : 'pending',
    turnNo: event.turnNo ?? existing.turnNo,
    updatedSeq: seq,
  };
  if (sameTask(existing, next)) return null;
  return { state: { ...state, seq, tasks: putTask(state.tasks, next) }, effects: [] };
}

function applyQueued(
  state: LiveSessionState,
  event: Extract<LiveSessionEvent, { type: 'task.lifecycle' }>,
  existing: LiveTaskRecord | undefined,
): Reduced | null {
  const silent = isSilentReport(event.source, event.silent, existing);
  if (existing === undefined) {
    const seq = state.seq + 1;
    const task = createTask({
      taskId: event.taskId,
      ...(event.attemptId === undefined ? {} : { attemptId: event.attemptId }),
      
      turnNo: event.turnNo,
      epoch: state.epoch,
      source: event.source ?? 'tool_call',
      query: event.query ?? '',
      state: 'queued',
      executed: false,
      delivered: silent ? 'silent' : 'pending',
      startedAt: mergedStartedAt(existing, event.startedAt),
      updatedSeq: seq,
    });
    if (task === null) return null;
    return {
      state: {
        ...state,
        seq,
        tasks: putTask(state.tasks, task),
        taskOrder: withTaskId(state.taskOrder, task.taskId),
      },
      effects: [],
    };
  }
  // 已经在跑就不能退回排队，查询也冻住。
  if (existing.state !== 'queued') return null;
  const seq = state.seq + 1;
  const startedAt = mergedStartedAt(existing, event.startedAt);
  const next: LiveTaskRecord = {
    ...withAttemptIdentity(existing, event),
    ...(startedAt === undefined ? {} : { startedAt }),
    query: event.query ?? existing.query,
    turnNo: event.turnNo ?? existing.turnNo,
    delivered: silent || isSilentTask(existing) ? 'silent' : existing.delivered === 'silent' ? 'silent' : 'pending',
    updatedSeq: seq,
  };
  if (sameTask(existing, next)) return null;
  return { state: { ...state, seq, tasks: putTask(state.tasks, next) }, effects: [] };
}

function taskForDelegated(
  state: LiveSessionState,
  event: Extract<LiveSessionEvent, { type: 'turn.delegated' }>,
  existing: LiveTaskRecord | undefined,
  seq: number,
): LiveTaskRecord | null {
  if (existing === undefined) {
    return createTask({
      taskId: event.taskId,
      ...(event.attemptId === undefined ? {} : { attemptId: event.attemptId }),
      
      turnNo: event.turnNo,
      epoch: state.epoch,
      source: 'tool_call',
      query: event.query,
      toolCallId: event.toolCallId,
      state: 'queued',
      executed: false,
      delivered: 'pending',
      startedAt: event.startedAt ?? event.nowMs,
      updatedSeq: seq,
    });
  }
  if (!projectionMatches(existing, event)) return existing;
  const withIdentity = withAttemptIdentity(existing, event);
  const toolCallId = supplementCallId(withIdentity.toolCallId, event.toolCallId);
  const turnNo = withIdentity.turnNo ?? event.turnNo;
  const startedAt = mergedStartedAt(withIdentity, event.startedAt ?? event.nowMs);
  if (
    withIdentity === existing
    && toolCallId === existing.toolCallId
    && turnNo === existing.turnNo
    && startedAt === existing.startedAt
  ) {
    return existing;
  }
  return {
    ...withIdentity,
    toolCallId,
    turnNo,
    ...(startedAt === undefined ? {} : { startedAt }),
    updatedSeq: seq,
  };
}

function taskForEarly(
  state: LiveSessionState,
  event: Extract<LiveSessionEvent, { type: 'turn.early_guarded' }>,
  existing: LiveTaskRecord | undefined,
  clearedNow: boolean,
  seq: number,
): LiveTaskRecord | null {
  const unverifiedReplyCleared = clearedNow || existing?.unverifiedReplyCleared === true;
  if (existing === undefined) {
    return createTask({
      taskId: event.taskId,
      ...(event.attemptId === undefined ? {} : { attemptId: event.attemptId }),
      
      turnNo: event.turnNo,
      epoch: state.epoch,
      source: 'early_rule',
      query: event.query,
      state: 'queued',
      executed: false,
      unverifiedReplyCleared,
      delivered: 'pending',
      startedAt: event.startedAt,
      updatedSeq: seq,
    });
  }
  if (!projectionMatches(existing, event)) return existing;
  const withIdentity = withAttemptIdentity(existing, event);
  if (isTerminal(withIdentity.state) || withIdentity.state === 'running') {
    if (withIdentity.unverifiedReplyCleared === true || !clearedNow) {
      return withIdentity === existing ? existing : { ...withIdentity, updatedSeq: seq };
    }
    return { ...withIdentity, unverifiedReplyCleared: true, updatedSeq: seq };
  }
  const query = withIdentity.source === 'tool_call' ? withIdentity.query : event.query;
  const startedAt = mergedStartedAt(withIdentity, event.startedAt);
  const next: LiveTaskRecord = {
    ...withIdentity,
    turnNo: withIdentity.turnNo ?? event.turnNo,
    query,
    executed: false,
    unverifiedReplyCleared,
    delivered: isSilentTask(withIdentity) ? 'silent' : 'pending',
    ...(startedAt === undefined ? {} : { startedAt }),
    updatedSeq: seq,
  };
  return sameTask(withIdentity, next) ? (withIdentity === existing ? existing : next) : next;
}

function taskForCompleted(
  event: Extract<LiveSessionEvent, { type: 'task.completed' }>,
  existing: LiveTaskRecord | undefined,
  patch: {
    readonly seq: number;
    readonly silent: boolean;
    readonly canonical: string | undefined;
    readonly turnNo: number | undefined;
    readonly epoch: Epoch;
  },
): LiveTaskRecord | null {
  const attemptId = event.report.attemptId ?? existing?.attemptId;
  return createTask({
    taskId: event.report.taskId,
    ...(attemptId === undefined ? {} : { attemptId }),
    turnNo: patch.turnNo,
    epoch: patch.epoch,
    source: existing?.source ?? event.report.source,
    query: completedQuery(existing, event.report.query),
    canonicalUser: patch.canonical ?? existing?.canonicalUser,
    toolCallId: existing?.toolCallId,
    state: 'completed',
    executed: true,
    unverifiedReplyCleared: existing?.unverifiedReplyCleared,
    recovered: existing?.recovered,
    summary: event.report.summary,
    verbatim: event.report.verbatim,
    needsConfirm: event.report.needsConfirm,
    emotion: event.report.emotion ?? existing?.emotion,
    ...(event.report.announceId === undefined ? {} : { announceId: event.report.announceId }),
    delivered: patch.silent
      ? 'silent'
      : event.awaitingSpeech === true
        ? 'awaiting_speech'
        : 'pending',
    startedAt: mergedStartedAt(existing, undefined),
    updatedSeq: patch.seq,
  });
}

/**
 * 完成时用哪条查询。
 *
 * 平时沿用任务创建时的查询（`event.report.query` 可能是回调正文的附带信息）。
 * 唯一例外是**同目标多任务合并结算**：后台总线把 `卷一；卷二；卷三` 拼进
 * `report.query`，带上原查询前缀说明这是同一批任务的合并结论，采用合并后的
 * 完整查询，单槽快照才能反映全部任务项。
 */
function completedQuery(existing: LiveTaskRecord | undefined, incoming: string): string {
  if (existing === undefined || existing.query === '') return incoming;
  if (incoming.startsWith(`${existing.query}；`)) return incoming;
  return existing.query;
}

function taskForFailed(
  state: LiveSessionState,
  event: Extract<LiveSessionEvent, { type: 'task.failed' }>,
  existing: LiveTaskRecord | undefined,
  seq: number,
  silent: boolean,
  turnNo: number | undefined,
): LiveTaskRecord | null {
  const attemptId = event.report.attemptId ?? existing?.attemptId;
  return createTask({
    taskId: event.report.taskId,
    ...(attemptId === undefined ? {} : { attemptId }),
    turnNo,
    epoch: existing?.epoch ?? state.epoch,
    source: existing?.source ?? event.report.source,
    query: existing !== undefined && existing.query !== '' ? existing.query : event.report.query,
    canonicalUser: existing?.canonicalUser,
    toolCallId: existing?.toolCallId,
    state: 'failed',
    executed: false,
    unverifiedReplyCleared: existing?.unverifiedReplyCleared,
    recovered: existing?.recovered,
    summary: event.report.summary,
    verbatim: event.report.verbatim,
    needsConfirm: event.report.needsConfirm,
    emotion: event.report.emotion ?? existing?.emotion,
    ...(event.report.announceId === undefined ? {} : { announceId: event.report.announceId }),
    delivered: silent
      ? 'silent'
      : event.awaitingSpeech === true
        ? 'awaiting_speech'
        : 'pending',
    startedAt: mergedStartedAt(existing, undefined),
    updatedSeq: seq,
  });
}

function mergeDelegatedTurn(
  state: LiveSessionState,
  event: Extract<LiveSessionEvent, { type: 'turn.delegated' }>,
): LiveTurnRecord {
  const index = findTurn(state.turns, state.epoch, event.turnNo);
  const current = index >= 0 ? state.turns[index] : undefined;
  if (current === undefined) {
    return {
      turnNo: event.turnNo,
      epoch: state.epoch,
      rawAsr: event.rawAsr,
      lane: 'live',
      assistantSpoken: '',
      truncated: false,
      endedAtMs: event.nowMs ?? 0,
      ...(event.omniUserItemId !== undefined ? { omniUserItemId: event.omniUserItemId } : {}),
      omniAssistantItemIds: copyIds(event.omniAssistantItemIds),
      ...(event.toolCallId !== undefined ? { toolCallId: event.toolCallId } : {}),
      taskId: event.taskId,
    };
  }
  const toolCallId = supplementCallId(current.toolCallId, event.toolCallId);
  const next: LiveTurnRecord = {
    ...current,
    rawAsr: current.rawAsr !== '' ? current.rawAsr : event.rawAsr,
    ...(event.omniUserItemId !== undefined ? { omniUserItemId: event.omniUserItemId } : {}),
    omniAssistantItemIds: event.omniAssistantItemIds !== undefined
      ? copyIds(event.omniAssistantItemIds)
      : current.omniAssistantItemIds,
    ...(toolCallId !== undefined ? { toolCallId } : {}),
    taskId: current.taskId ?? event.taskId,
  };
  return sameTurn(current, next) ? current : next;
}

function mergeEarlyTurn(
  state: LiveSessionState,
  event: Extract<LiveSessionEvent, { type: 'turn.early_guarded' }>,
  current: LiveTurnRecord | undefined,
  cleared: boolean,
): LiveTurnRecord {
  if (current === undefined) {
    return {
      turnNo: event.turnNo,
      epoch: state.epoch,
      rawAsr: event.rawAsr,
      lane: 'live',
      assistantSpoken: '',
      truncated: false,
      endedAtMs: 0,
      omniAssistantItemIds: [],
      taskId: event.taskId,
    };
  }
  const next: LiveTurnRecord = {
    ...current,
    rawAsr: current.rawAsr !== '' ? current.rawAsr : event.rawAsr,
    omniAssistantItemIds: cleared ? [] : current.omniAssistantItemIds,
    taskId: current.taskId ?? event.taskId,
  };
  return sameTurn(current, next) ? current : next;
}

function turnFromRecorded(
  state: LiveSessionState,
  event: Extract<LiveSessionEvent, { type: 'turn.recorded' }>,
): LiveTurnRecord {
  const index = findTurn(state.turns, state.epoch, event.turnNo);
  const current = index >= 0 ? state.turns[index] : undefined;
  const ticket = event.ticket !== undefined
    ? { no: event.ticket.no, gen: event.ticket.gen }
    : current?.ticket;
  const toolCallId = event.toolCallId !== undefined ? event.toolCallId : current?.toolCallId;
  const taskId = event.taskId !== undefined ? event.taskId : current?.taskId;
  return {
    turnNo: event.turnNo,
    epoch: state.epoch,
    ...(ticket !== undefined ? { ticket } : {}),
    rawAsr: event.rawAsr,
    ...(current?.canonicalUser !== undefined ? { canonicalUser: current.canonicalUser } : {}),
    lane: event.lane,
    assistantSpoken: event.assistantSpoken,
    truncated: current?.truncated ?? false,
    endedAtMs: event.endedAtMs,
    ...(event.omniUserItemId !== undefined
      ? { omniUserItemId: event.omniUserItemId }
      : current?.omniUserItemId !== undefined
        ? { omniUserItemId: current.omniUserItemId }
        : {}),
    omniAssistantItemIds: event.omniAssistantItemIds !== undefined
      ? copyIds(event.omniAssistantItemIds)
      : (current?.omniAssistantItemIds ?? []),
    ...(toolCallId !== undefined ? { toolCallId } : {}),
    ...(taskId !== undefined ? { taskId } : {}),
  };
}

interface TaskDraft {
  readonly taskId: string;
  readonly attemptId?: string;
  readonly turnNo?: number;
  readonly epoch: Epoch;
  readonly source: BackgroundTaskSource;
  readonly query: string;
  readonly canonicalUser?: string;
  readonly toolCallId?: string | null;
  readonly state: LiveTaskState;
  readonly executed: boolean;
  readonly unverifiedReplyCleared?: boolean;
  readonly recovered?: boolean;
  readonly summary?: string;
  readonly verbatim?: string;
  readonly needsConfirm?: string;
  readonly emotion?: string;
  readonly announceId?: string;
  readonly delivered: LiveTaskDelivery;
  /** 任务开始时刻（epoch ms，不可变；仅按需用于计算已耗时，不写入静态快照）。 */
  readonly startedAt?: number;
  /** 最近一次非终态阶段词（按变化去重；终态时清空）。 */
  readonly progressStage?: string;
  readonly updatedSeq: number;
}

function createTask(draft: TaskDraft): LiveTaskRecord | null {
  // 投影身份：taskId 必须非空；attemptId 出现时必须能组成合法 AttemptRef。
  // 畸形身份不建投影，也不伪造投递身份。
  if (typeof draft.taskId !== 'string' || draft.taskId === '') return null;
  if (
    draft.attemptId !== undefined
    && readAttemptRef({ taskId: draft.taskId, attemptId: draft.attemptId }) === null
  ) {
    return null;
  }
  return {
    taskId: draft.taskId,
    ...(draft.attemptId === undefined ? {} : { attemptId: draft.attemptId }),
    ...(draft.turnNo !== undefined ? { turnNo: draft.turnNo } : {}),
    epoch: draft.epoch,
    source: draft.source,
    query: draft.query,
    ...(draft.canonicalUser !== undefined ? { canonicalUser: draft.canonicalUser } : {}),
    ...(draft.toolCallId !== undefined ? { toolCallId: draft.toolCallId } : {}),
    state: draft.state,
    executed: draft.executed,
    ...(draft.unverifiedReplyCleared !== undefined ? { unverifiedReplyCleared: draft.unverifiedReplyCleared } : {}),
    ...(draft.recovered === true ? { recovered: true } : {}),
    ...(draft.summary !== undefined ? { summary: draft.summary } : {}),
    ...(draft.verbatim !== undefined ? { verbatim: draft.verbatim } : {}),
    ...(draft.needsConfirm !== undefined ? { needsConfirm: draft.needsConfirm } : {}),
    ...(draft.emotion !== undefined ? { emotion: draft.emotion } : {}),
    ...(draft.startedAt !== undefined && Number.isFinite(draft.startedAt)
      ? { startedAt: draft.startedAt }
      : {}),
    ...(draft.progressStage !== undefined && draft.progressStage !== ''
      ? { progressStage: draft.progressStage }
      : {}),
    delivered: draft.delivered,
    updatedSeq: draft.updatedSeq,
  };
}

/**
 * 投影进 Omni 的一行事实。`latestTerminal` 只标在最近更新的那条终态上：
 * 预算见底时它是唯一不许整条丢的行。
 */
interface SnapshotFact {
  readonly text: string;
  readonly latestTerminal?: boolean;
}

function snapshotFacts(state: LiveSessionState): readonly SnapshotFact[] {
  const active: SnapshotFact[] = [];
  for (const taskId of state.taskOrder) {
    const task = state.tasks[taskId];
    if (task === undefined || task.epoch !== state.epoch || isSilentTask(task)) continue;
    if (task.state !== 'queued' && task.state !== 'running' && task.state !== 'unknown') continue;
    active.push({ text: taskLine(task) });
  }
  const partialNotes: SnapshotFact[] = (state.partialNotes ?? []).map((note) => ({
    text: partialNoteLine(note),
  }));
  // 最近的终态排前面：预算不够时先保最新完成的那条，旧的先压缩。
  const terminals: SnapshotFact[] = recentTerminalTasks(state).map((task, index) => ({
    text: taskLine(task, index === 0 ? LATEST_TERMINAL_BODY_CHARS : OLDER_TERMINAL_BODY_CHARS),
    ...(index === 0 ? { latestTerminal: true } : {}),
  }));
  const corrections: SnapshotFact[] = [];
  for (let i = state.turns.length - 1; i >= 0 && corrections.length < MAX_CORRECTIONS; i -= 1) {
    const turn = state.turns[i];
    if (turn === undefined || turn.epoch !== state.epoch) continue;
    const canonical = turn.canonicalUser?.trim() ?? '';
    if (canonical === '' || canonical === turn.rawAsr.trim()) continue;
    corrections.push({ text: correctionLine(turn, canonical) });
  }
  corrections.reverse();
  return [...active, ...partialNotes, ...terminals, ...corrections];
}

/**
 * 部分投递注记必须让前台看见 `remainingText`，否则用户追问时只能重编。
 *
 * 未降级注记明确要求「未被追问时勿代念」：剩余内容仍归续播队列，Omni 只在
 * 用户主动追问时才补充，免得把尾段提前念掉造成双播。稍后自动续播。
 *
 * 降级注记（之后已有更新播报）只留裁剪后的尾段备查：旧结论不与新结论抢篇幅，
 * 用户明确追问时仍答得上来。降级行的格式与 48 码点裁剪是 S3 既有契约，逐字不变。
 */
function partialNoteLine(note: PartialDeliveryNote): string {
  const query = note.query?.trim();
  const queryLabel = query === undefined ? '（未提供）' : oneLine(query);
  if (note.degraded === true) {
    const body = oneLine(note.remainingText);
    const degradedBody = codePointLength(body) > DEGRADED_PARTIAL_NOTE_MAX_CHARS
      ? `${clipCodePoints(body, DEGRADED_PARTIAL_NOTE_MAX_CHARS - 1)}…`
      : body;
    return `- 旧部分播报（已降级，仅被追问时补充） ${note.announceId} | 查询：${queryLabel} | 剩余内容：${degradedBody}`;
  }
  return `- 部分播报 ${note.announceId} | 查询：${queryLabel} | 未追问勿代念，稍后自动续播 | 剩余内容：${oneLine(note.remainingText)}`;
}

/** 投影进快照的终态任务：当前代际、非静默、最近 `MAX_TERMINALS` 条，最新在前。 */
function recentTerminalTasks(state: LiveSessionState): readonly LiveTaskRecord[] {
  const terminals: LiveTaskRecord[] = [];
  for (const taskId of state.taskOrder) {
    const task = state.tasks[taskId];
    if (task === undefined || task.epoch !== state.epoch || isSilentTask(task)) continue;
    if (isTerminal(task.state)) terminals.push(task);
  }
  terminals.sort((a, b) => b.updatedSeq - a.updatedSeq);
  return terminals.slice(0, MAX_TERMINALS);
}

/**
 * Omni 的单槽里是否已经有某条已核实的结论覆盖这个专名。
 *
 * 追问「黄仁勋离职是怎么回事」时，如果最近一条 completed 的核实稿已经写了
 * 「黄仁勋辞去……」，就不必再派一次 dsh —— 那会让用户多等十几秒，答的还是同一份材料。
 *
 * 只认当前代际、非静默、最近 {@link MAX_TERMINALS} 条终态里的 completed，
 * 和投影进快照的是同一批任务，不另开一份账。
 * 先比去标点后的原串（短词只走这条）；四字以上再比 2-gram，
 * ASR 同音词（巨变/剧变）与同义转述（离职/辞去）靠 40% 覆盖率兜住。
 */
export function hasVerifiedContextFor(state: LiveSessionState, subject: string): boolean {
  const subjectCompact = compactOverlapText(subject);
  const subjectLength = codePointLength(subjectCompact);
  if (subjectLength < 2) return false;
  const subjectBigrams = bigramsOf(subjectCompact);
  const recent = recentTerminalTasks(state);
  for (let index = 0; index < recent.length; index += 1) {
    const task = recent[index];
    if (task === undefined || task.state !== 'completed') continue;
    // 与 projectOmniSnapshot 用同一档正文截断上限：只有真投影进 Omni 视野的文本才算已核实。
    const bodyLimit = index === 0 ? LATEST_TERMINAL_BODY_CHARS : OLDER_TERMINAL_BODY_CHARS;
    const corpus = compactOverlapText(`${task.query} ${snapshotBody(task, bodyLimit)}`);
    if (corpus.includes(subjectCompact)) return true;
    if (subjectLength < 4) continue;
    let hits = 0;
    for (const gram of subjectBigrams) {
      if (corpus.includes(gram)) hits += 1;
    }
    if (hits >= 2 && hits / subjectBigrams.size >= 0.4) return true;
  }
  return false;
}

function taskLine(task: LiveTaskRecord, bodyLimit = 0): string {
  const head = task.turnNo === undefined
    ? `任务 ${task.taskId}`
    : `任务 ${task.taskId} | 轮次 ${task.turnNo}`;
  return `- ${head} | 查询：${oneLine(task.query)} | ${statusClause(task, bodyLimit)}`;
}

function statusClause(task: LiveTaskRecord, bodyLimit: number): string {
  if (task.state === 'queued' || task.state === 'running') {
    const extra = task.unverifiedReplyCleared === true ? '，此前口头回复未经执行核实' : '';
    const stage = task.progressStage;
    return `状态=${task.state}（未执行完${extra}）`
      + (stage === undefined || stage === '' ? '' : ` | 当前阶段：${oneLine(stage)}`);
  }
  if (task.state === 'completed') {
    return `状态=completed（已核实，${deliveryLabel(task.delivered)}） | 结论：${snapshotBody(task, bodyLimit)}${confirmClause(task)}`;
  }
  if (task.state === 'failed') {
    return `状态=failed（未成功，${deliveryLabel(task.delivered)}） | 说明：${snapshotBody(task, bodyLimit)}`;
  }
  if (task.state === 'unknown') {
    return `状态=unknown（等待超时/归属不明，结果未确认；${deliveryLabel(task.delivered)}）`;
  }
  return '状态=cancelled（哥已取消，未执行完）';
}

/** Markdown 链接只留文字，来源 URL 本身没人要听。 */
const MARKDOWN_LINK = /\[([^\]]*)\]\(https?:\/\/[^)\s]*\)/gu;
const BARE_URL = /https?:\/\/\S+/gu;
/** 剥掉链接之后只剩「信源：」「来源：」的残句。 */
const SOURCE_LABEL_TAIL = /[（(]?\s*(?:信源|来源)\s*[：:]\s*[）)]?\s*$/u;

/**
 * 终态正文投影进 Omni 的版本。
 *
 * 优先 `verbatim`（完整核实稿），没有才退回 160 字 `summary`。
 * 链接一律剥成文字、空来源标签整行抹掉，再用单行化与码点裁剪压进 `maxChars`：
 * 一份券商报告里的 URL 会吃掉整段预算，而 Omni 从不念它。
 */
function snapshotBody(task: LiveTaskRecord, maxChars: number): string {
  const raw = (task.verbatim ?? task.summary ?? '').trim();
  const budget = maxChars <= 0 ? 0 : Math.floor(maxChars);
  if (budget <= 0) return '';
  const line = oneLine(stripLinkNoise(raw));
  if (codePointLength(line) <= budget) return line;
  if (budget === 1) return clipCodePoints(line, 1);
  return `${clipCodePoints(line, budget - 1)}…`;
}

function stripLinkNoise(text: string): string {
  const withoutLinks = text.replace(MARKDOWN_LINK, '$1').replace(BARE_URL, '');
  const lines: string[] = [];
  for (const line of withoutLinks.split('\n')) {
    const cleaned = line.replace(SOURCE_LABEL_TAIL, '').trimEnd();
    if (cleaned.trim() !== '') lines.push(cleaned);
  }
  return lines.join('\n');
}

function confirmClause(task: LiveTaskRecord): string {
  if (task.needsConfirm === undefined || task.needsConfirm.trim() === '') return '';
  return ` | 待确认：${oneLine(task.needsConfirm)}`;
}

function deliveryLabel(delivered: LiveTaskDelivery): string {
  switch (delivered) {
    case 'pending':
      return '尚未播报给哥';
    case 'awaiting_speech':
      return '等待回传正文';
    case 'spoken':
      return '已口头告知哥';
    case 'interrupted':
      return '播报被打断';
    case 'dropped':
      return '未再播报';
    case 'silent':
      return '不播报';
    default: {
      const neverDelivery: never = delivered;
      return neverDelivery;
    }
  }
}

function correctionLine(turn: LiveTurnRecord, canonical: string): string {
  return `- 已核实说法：第${turn.turnNo}轮「${oneLine(turn.rawAsr)}」→「${oneLine(canonical)}」`;
}

function joinSnapshot(facts: readonly string[]): string {
  return [SNAPSHOT_TITLE, ...facts].join('\n');
}

function recentDialogTurns(turns: readonly LiveTurnRecord[], limit: number): readonly LiveTurnRecord[] {
  if (limit <= 0) return [];
  const picked: LiveTurnRecord[] = [];
  for (let i = turns.length - 1; i >= 0 && picked.length < limit; i -= 1) {
    const turn = turns[i];
    if (turn === undefined) continue;
    const user = (turn.canonicalUser ?? turn.rawAsr).trim();
    const assistant = turn.assistantSpoken.trim();
    if (user === '' && assistant === '') continue;
    picked.push(turn);
  }
  picked.reverse();
  return picked;
}

function appendDialogLines(lines: string[], turn: LiveTurnRecord): void {
  const user = (turn.canonicalUser ?? turn.rawAsr).trim();
  const assistant = turn.assistantSpoken.trim();
  if (user === '' && assistant === '') return;
  if (user !== '') lines.push(`用户：${user}`);
  if (assistant !== '' || turn.truncated) {
    lines.push(`米馍：${assistant}${turn.truncated ? '（被打断）' : ''}`);
  }
}

/**
 * 启动恢复的任务跟随新车道代际；旧连接创建的任务保持原 epoch（故意被快照滤掉）。
 * 只迁移仍 `pending` 的恢复任务：已经 `spoken` / `interrupted` / `dropped` 的
 * 恢复任务不得在后续 `lane.replaced` 时跨代续命，否则旧追问会在新代际继续算等待。
 */
function rebaseRecoveredTasks(
  tasks: Readonly<Record<string, LiveTaskRecord>>,
  epoch: Epoch,
): Readonly<Record<string, LiveTaskRecord>> {
  let next: Record<string, LiveTaskRecord> | null = null;
  for (const [taskId, task] of Object.entries(tasks)) {
    // 仍待播的恢复任务可持续跨连接补播；启动期（epoch 0）已播出的恢复结论只在首次接入时
    // 随首条车道迁入一次，之后已播/已结的恢复任务不再跨后续连接代际续命。
    if (
      task.recovered !== true
      || task.epoch === epoch
      || (task.delivered !== 'pending' && task.epoch > 0)
    ) {
      continue;
    }
    if (next === null) next = { ...tasks };
    next[taskId] = { ...task, epoch };
  }
  return next ?? tasks;
}

function clearOmniIds(turn: LiveTurnRecord): LiveTurnRecord {
  const userCleared = turn.omniUserItemId === null;
  if (userCleared && turn.omniAssistantItemIds.length === 0) return turn;
  return { ...turn, omniUserItemId: null, omniAssistantItemIds: [] };
}

/**
 * 已清空过的轮次不再删第二遍。新记到账本上的助手项仍然要删：
 * 那些才是后又冒出来的未核实回复。
 */
function deleteIds(
  turn: LiveTurnRecord | undefined,
  incoming: readonly string[] | undefined,
  existing: LiveTaskRecord | undefined,
): readonly string[] {
  const stored = turn?.omniAssistantItemIds ?? [];
  const alreadyCleared = existing?.unverifiedReplyCleared === true && stored.length === 0;
  if (alreadyCleared) return [];
  return dedupeIds([...stored, ...(incoming ?? [])]);
}

function deliverEffect(
  report: BackgroundTaskReport,
  extra: {
    readonly turnNo: number | undefined;
    readonly canonicalUser?: string | undefined;
    readonly previousUserText?: string | undefined;
  },
): LiveSessionEffect {
  return {
    type: 'deliver_report',
    report,
    ...(extra.previousUserText !== undefined ? { previousUserText: extra.previousUserText } : {}),
    ...(extra.canonicalUser !== undefined ? { canonicalUser: extra.canonicalUser } : {}),
    ...(extra.turnNo !== undefined ? { turnNo: extra.turnNo } : {}),
  };
}

function acceptedToolOutput(taskId: string): string {
  return JSON.stringify({
    taskId,
    status: 'accepted_running',
    executed: false,
    note: ACCEPTED_NOTE,
  });
}

function insertSync(effects: readonly LiveSessionEffect[], sync: LiveSessionEffect): readonly LiveSessionEffect[] {
  const index = effects.findIndex((effect) =>
    effect.type === 'deliver_report' || effect.type === 'mark_source_covered');
  if (index === -1) return [...effects, sync];
  return [...effects.slice(0, index), sync, ...effects.slice(index)];
}

function locateTurn(
  turns: readonly LiveTurnRecord[],
  epoch: Epoch,
  turnNo: number,
): { readonly index: number; readonly turn: LiveTurnRecord } | undefined {
  const index = findTurn(turns, epoch, turnNo);
  if (index < 0) return undefined;
  const turn = turns[index];
  if (turn === undefined) return undefined;
  return { index, turn };
}

function findTurn(turns: readonly LiveTurnRecord[], epoch: Epoch, turnNo: number): number {
  for (let i = turns.length - 1; i >= 0; i -= 1) {
    const turn = turns[i];
    if (turn !== undefined && turn.epoch === epoch && turn.turnNo === turnNo) return i;
  }
  return -1;
}

function findTicket(
  turns: readonly LiveTurnRecord[],
  ticket: TicketCoordinate,
): number {
  for (let i = turns.length - 1; i >= 0; i -= 1) {
    const turn = turns[i];
    if (turn?.ticket !== undefined && turn.ticket.no === ticket.no && turn.ticket.gen === ticket.gen) {
      return i;
    }
  }
  return -1;
}

function placeTurn(turns: readonly LiveTurnRecord[], turn: LiveTurnRecord): readonly LiveTurnRecord[] {
  const index = findTurn(turns, turn.epoch, turn.turnNo);
  if (index >= 0) {
    const current = turns[index];
    if (current !== undefined && sameTurn(current, turn)) return turns;
    return replaceAt(turns, index, turn);
  }
  const appended = [...turns, turn];
  return appended.length <= MAX_TURNS ? appended : appended.slice(appended.length - MAX_TURNS);
}

function replaceAt<T>(items: readonly T[], index: number, next: T): readonly T[] {
  const copy = items.slice();
  copy[index] = next;
  return copy;
}

function putTask(
  tasks: Readonly<Record<string, LiveTaskRecord>>,
  task: LiveTaskRecord,
): Readonly<Record<string, LiveTaskRecord>> {
  return { ...tasks, [task.taskId]: task };
}

function withTaskId(order: readonly string[], taskId: string): readonly string[] {
  for (const id of order) {
    if (id === taskId) return order;
  }
  return [...order, taskId];
}

/**
 * 有界账本：已进入终态且投递已经结算（`delivered` 既不是 `pending` 也不是
 * `awaiting_speech`）的任务最多留 {@link MAX_TERMINAL_TASKS} 条。超出部分按
 * `taskOrder` 从最旧开始淘汰；`queued` / `running` 与仍在等播报的 `pending`、
 * 等正文的 `awaiting_speech` 任务永不参与，避免正文到达前投影被提前淘汰。
 */
function pruneSettledTerminalTasks(state: LiveSessionState): LiveSessionState {
  let settled = 0;
  for (const taskId of state.taskOrder) {
    const task = state.tasks[taskId];
    if (
      task !== undefined
      && isTerminal(task.state)
      && task.delivered !== 'pending'
      && task.delivered !== 'awaiting_speech'
    ) {
      settled += 1;
    }
  }
  if (settled <= MAX_TERMINAL_TASKS) return state;
  let excess = settled - MAX_TERMINAL_TASKS;
  const removed = new Set<string>();
  for (const taskId of state.taskOrder) {
    if (excess <= 0) break;
    const task = state.tasks[taskId];
    if (task === undefined) continue;
    if (
      !isTerminal(task.state)
      || task.delivered === 'pending'
      || task.delivered === 'awaiting_speech'
    ) {
      continue;
    }
    removed.add(taskId);
    excess -= 1;
  }
  if (removed.size === 0) return state;
  const tasks: Record<string, LiveTaskRecord> = {};
  const order: string[] = [];
  for (const taskId of state.taskOrder) {
    if (removed.has(taskId)) continue;
    const task = state.tasks[taskId];
    if (task === undefined) continue;
    tasks[taskId] = task;
    order.push(taskId);
  }
  return { ...state, tasks, taskOrder: order };
}

function isTerminal(state: LiveTaskState): boolean {
  return state === 'completed' || state === 'failed' || state === 'cancelled';
}

function isSilentTask(task: LiveTaskRecord): boolean {
  return task.source === 'memory_silent' || task.delivered === 'silent';
}

function isSilentReport(
  source: BackgroundTaskSource | undefined,
  silent: boolean | undefined,
  existing: LiveTaskRecord | undefined,
): boolean {
  if (silent === true || source === 'memory_silent') return true;
  return existing !== undefined && isSilentTask(existing);
}

function isCallId(callId: string | null | undefined): callId is string {
  return typeof callId === 'string' && callId !== '';
}

function supplementCallId(
  current: string | null | undefined,
  incoming: string | null | undefined,
): string | null | undefined {
  if (current !== undefined && current !== null && current !== '') return current;
  return incoming !== undefined ? incoming : current;
}

function trimmed(text: string | undefined): string | undefined {
  if (text === undefined) return undefined;
  const value = text.trim();
  return value === '' ? undefined : value;
}

function copyIds(ids: readonly string[] | undefined): readonly string[] {
  return ids === undefined ? [] : [...ids];
}

/**
 * 记账一条已回过 `send_tool_output` 的 callId。只保留最近的
 * {@link MAX_SENT_TOOL_CALL_IDS} 条：单连接的近期回执都够用，又不会无限增长。
 */
function rememberToolCallId(ids: readonly string[], callId: string): readonly string[] {
  const appended = [...ids, callId];
  return appended.length <= MAX_SENT_TOOL_CALL_IDS
    ? appended
    : appended.slice(-MAX_SENT_TOOL_CALL_IDS);
}

function dedupeIds(ids: readonly string[]): readonly string[] {
  const seen = new Set<string>();
  const out: string[] = [];
  for (const id of ids) {
    if (id === '' || seen.has(id)) continue;
    seen.add(id);
    out.push(id);
  }
  return out;
}

function oneLine(text: string): string {
  return text.split(/\s+/).filter((part) => part !== '').join(' ');
}

function codePointLength(text: string): number {
  let count = 0;
  for (const _char of text) count += 1;
  return count;
}

function clipCodePoints(text: string, max: number): string {
  if (max <= 0) return '';
  let out = '';
  let count = 0;
  for (const char of text) {
    if (count >= max) break;
    out += char;
    count += 1;
  }
  return out;
}

function sameTask(existing: LiveTaskRecord | undefined, next: LiveTaskRecord): boolean {
  if (existing === undefined) return false;
  return existing.taskId === next.taskId
    && existing.attemptId === next.attemptId
    && existing.turnNo === next.turnNo
    && existing.epoch === next.epoch
    && existing.source === next.source
    && existing.query === next.query
    && existing.canonicalUser === next.canonicalUser
    && existing.toolCallId === next.toolCallId
    && existing.state === next.state
    && existing.executed === next.executed
    && existing.unverifiedReplyCleared === next.unverifiedReplyCleared
    && existing.recovered === next.recovered
    && existing.summary === next.summary
    && existing.verbatim === next.verbatim
    && existing.needsConfirm === next.needsConfirm
    && existing.emotion === next.emotion
    && existing.startedAt === next.startedAt
    && existing.progressStage === next.progressStage
    && existing.delivered === next.delivered;
}

function sameTurn(a: LiveTurnRecord, b: LiveTurnRecord): boolean {
  return a.turnNo === b.turnNo
    && a.epoch === b.epoch
    && a.ticket?.no === b.ticket?.no
    && a.ticket?.gen === b.ticket?.gen
    && a.rawAsr === b.rawAsr
    && a.canonicalUser === b.canonicalUser
    && a.lane === b.lane
    && a.assistantSpoken === b.assistantSpoken
    && a.truncated === b.truncated
    && a.endedAtMs === b.endedAtMs
    && a.omniUserItemId === b.omniUserItemId
    && a.toolCallId === b.toolCallId
    && a.taskId === b.taskId
    && sameIds(a.omniAssistantItemIds, b.omniAssistantItemIds);
}

function sameIds(a: readonly string[], b: readonly string[]): boolean {
  if (a.length !== b.length) return false;
  for (let i = 0; i < a.length; i += 1) {
    if (a[i] !== b[i]) return false;
  }
  return true;
}

/** 句首客套/动作前缀：「帮我查一下黎曼猜想」→「黎曼猜想」。只剥句首，不碰正文。 */
const ASR_COURTESY_PREFIX =
  /^(?:麻烦|请|帮我|给我|替我|帮忙|你|再)?\s*(?:查一下|查一查|查查|搜一下|搜一搜|搜搜|找一下|看一下|看看|介绍一下|讲一下|讲讲|说说|告诉我|核实一下|确认一下|问一下|问一问)/u;
const ASR_TERM_LEAD = /^[\s\p{P}\p{S}]+/u;
const ASR_TERM_TAIL = /[\s\p{P}\p{S}]+$/u;

/**
 * 投影当前任务可用的「已核实实体/专名」精转上下文。
 *
 * 只认**当前代际、非静默、终态 `completed`** 的后台任务：它们带着 dsh 回来
 * 核实过的说法（只认 `canonicalUser`），而前台 `rawAsr` 与未纠错的任务查询
 * 都是可能听岔的初转，一个字都不读。所以这里既不遍历 `state.turns`，
 * 也不会出现对话行前缀。
 *
 * 排序：与 `query` 有字面重合的已核实实体优先，其余按最近完成顺序补齐；
 * 去重后空格拼接，按码点裁到 `maxChars`。没有已核实任务时返回空串。
 */
export function projectVerifiedAsrTerms(
  state: LiveSessionState,
  query: string,
  maxChars = 240,
): string {
  const budget = Number.isFinite(maxChars) ? Math.floor(maxChars) : 0;
  if (budget <= 0) return '';
  const queryKey = asrTermKey(query);
  const matching: string[] = [];
  const rest: string[] = [];
  const seen = new Set<string>();
  // `taskOrder` 是派发顺序，从后往前取 = 最近完成的已核实事实先排。
  for (let i = state.taskOrder.length - 1; i >= 0; i -= 1) {
    const taskId = state.taskOrder[i];
    if (taskId === undefined) continue;
    const task = state.tasks[taskId];
    if (task === undefined) continue;
    if (task.epoch !== state.epoch || isSilentTask(task) || task.state !== 'completed') continue;
    const term = verifiedAsrTerm(task);
    if (term === '') continue;
    const key = asrTermKey(term);
    if (key === '' || seen.has(key)) continue;
    seen.add(key);
    if (sharesVerifiedLiteral(queryKey, key)) matching.push(term);
    else rest.push(term);
  }
  // 有明确查询时只投影与当前任务相关的已核实实体，避免无关历史词条偏置精转。
  const selected = queryKey !== '' ? matching : rest;
  return joinAsrTerms(selected, budget);
}

/**
 * 一条已核实任务投影出的词。
 *
 * **只认 `canonicalUser`**：它是 dsh 用 `[原意: …]` 明确纠过的说法。完成任务的
 * `query` 仍是流式初转（可能听岔），没有纠错标签就没有「已核实」这件事，
 * 拿它当上下文只会把错字喂回精转器。所以这里不退回 `query`。
 */
function verifiedAsrTerm(task: LiveTaskRecord): string {
  const verified = trimmed(task.canonicalUser);
  if (verified === undefined) return '';
  const distilled = distillAsrTerm(verified);
  if (codePointLength(distilled) >= 2) return distilled;
  return oneLine(verified);
}

/** 剥掉句首「帮我查一下 / 介绍一下」这类客套动作，留下实体本身。 */
function distillAsrTerm(text: string): string {
  let value = oneLine(text).replace(ASR_TERM_LEAD, '').replace(ASR_TERM_TAIL, '');
  for (let i = 0; i < 3; i += 1) {
    const next = value
      .replace(ASR_COURTESY_PREFIX, '')
      .replace(ASR_TERM_LEAD, '')
      .replace(ASR_TERM_TAIL, '');
    if (next === value) break;
    value = next;
  }
  return value;
}

/** 去掉空白/标点后的归一化形状，只用于去重与字面重合判断。 */
function asrTermKey(text: string): string {
  return text.replace(COMPACT_DROP, '').toLowerCase();
}

/**
 * `query` 与已核实词是否有字面重合。
 * 两三个字的短查询只认包含关系：2-gram 会把「猜想」这类泛词也算成命中。
 */
function sharesVerifiedLiteral(queryKey: string, termKey: string): boolean {
  if (queryKey === '' || termKey === '') return false;
  if (queryKey.includes(termKey) || termKey.includes(queryKey)) return true;
  if (codePointLength(queryKey) < 4) return false;
  const queryBigrams = bigramsOf(queryKey);
  if (queryBigrams.size === 0) return false;
  let hits = 0;
  for (const gram of queryBigrams) {
    if (termKey.includes(gram)) hits += 1;
  }
  return hits >= 2 && hits / queryBigrams.size >= 0.5;
}

/** 空格拼接并按码点预算裁剪；首条就超预算时只裁这一条，不留半截空串。 */
function joinAsrTerms(terms: readonly string[], budget: number): string {
  const kept: string[] = [];
  let used = 0;
  for (const term of terms) {
    const need = codePointLength(term) + (kept.length === 0 ? 0 : 1);
    if (used + need <= budget) {
      kept.push(term);
      used += need;
      continue;
    }
    if (kept.length === 0) {
      const clipped = clipCodePoints(term, budget);
      if (clipped !== '') kept.push(clipped);
    }
    break;
  }
  return kept.join(' ');
}

/**
 * 当前连接最新一条已播报的可播后台任务是否仍在等待用户补充信息或确认。
 *
 * 反向扫描 `taskOrder`，只看当前代际里**最新一条非静默**任务：静默记忆
 * （`memory_silent` / `delivered === 'silent'`）不顶掉前一条可播追问。
 * 更新的可播任务一旦出现（queued/running/completed/failed/cancelled 都算），
 * 它就成为「最新」，前一条追问立刻不再待复；`lane.replaced` 推进 epoch 后，
 * 旧代际的追问同样不再算数。
 *
 * 只有**已播到用户耳朵里**（`spoken` / `interrupted`）的 completed 任务才可能
 * 进入待复：未播（`pending` / `awaiting_speech`）与已丢弃（`dropped`）都不算。
 * 最后看结论本身：`needsConfirm` 去空白后非空，或 `summary` 呈追问形态时为真；
 * 陈述句完成返回 `false`。
 */
export function hasAwaitingBackendReply(state: LiveSessionState): boolean {
  let latest: LiveTaskRecord | null = null;
  for (let i = 0; i < state.taskOrder.length; i += 1) {
    const taskId = state.taskOrder[i];
    if (taskId === undefined) continue;
    const task = state.tasks[taskId];
    if (task === undefined) continue;
    if (task.epoch !== state.epoch || isSilentTask(task)) continue;
    if (latest === null || task.updatedSeq >= latest.updatedSeq) {
      latest = task;
    }
  }
  if (latest === null) return false;
  if (latest.state !== 'completed') return false;
  if (latest.delivered !== 'spoken' && latest.delivered !== 'interrupted') return false;
  if ((latest.needsConfirm?.trim() ?? '') !== '') return true;
  const summary = latest.summary?.trim() ?? '';
  if (summary === '') return false;
  return AWAITING_SUMMARY_TAIL.test(summary) || AWAITING_SUMMARY_FORMS.test(summary);
}

/**
 * 当前连接最新一条非静默后台任务是否已完成并处于待播队列（`pending` / `awaiting_speech`）
 * 且结论正在等用户补参或确认。
 *
 * 与 {@link hasAwaitingBackendReply} 的唯一差别是投递态：那条只认**已经播到用户
 * 耳朵里**的追问，这条只认**还在待播队列里**的追问。两者共用同一套「最新一条」
 * 口径：当前代际、忽略静默记忆、按 `updatedSeq` 取最大；更新的可播任务一出现，
 * 前一条追问就不再算数。
 */
export function hasPendingBackendQuestion(state: LiveSessionState): boolean {
  let latest: LiveTaskRecord | null = null;
  for (let i = 0; i < state.taskOrder.length; i += 1) {
    const taskId = state.taskOrder[i];
    if (taskId === undefined) continue;
    const task = state.tasks[taskId];
    if (task === undefined) continue;
    if (task.epoch !== state.epoch || isSilentTask(task)) continue;
    if (latest === null || task.updatedSeq >= latest.updatedSeq) {
      latest = task;
    }
  }
  if (latest === null || latest.state !== 'completed') return false;
  if (latest.delivered !== 'pending' && latest.delivered !== 'awaiting_speech') return false;
  if ((latest.needsConfirm?.trim() ?? '') !== '') return true;
  const summary = latest.summary?.trim() ?? '';
  return AWAITING_SUMMARY_TAIL.test(summary) || AWAITING_SUMMARY_FORMS.test(summary);
}
