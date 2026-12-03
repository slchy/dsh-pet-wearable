/**
 * 早于 `bindHandoff` 落盘到达的未绑定宿主事件收件箱。
 *
 * 仅在存在在途轮次时由调用方写入，绑定成功后按到达顺序取出匹配条目交给正常入口重放，
 * 绑定失败时丢弃匹配条目并记审计，在途轮次归零时整箱清空。
 *
 * 纯内存且不依赖任何 `node:*` 模块：浏览器包与 Web 插件复用同一份实现。
 * 审计只允许使用 {@link describeUnboundHostEvent}，它只含事件类型与身份/目标 id，
 * 绝不泄露播报正文。
 */
import type { AnnounceMeta } from './providers.ts';
import type { HostCancelledEvent, HostSettledEvent } from './session/types.ts';

export const UNBOUND_HOST_EVENT_INBOX_CAPACITY = 64;

export type UnboundHostEvent =
  | { readonly type: 'settled'; readonly event: HostSettledEvent }
  | { readonly type: 'cancelled'; readonly event: HostCancelledEvent }
  | {
      readonly type: 'announcement';
      readonly taskId?: string;
      readonly attemptId?: string;
      readonly targetId?: string;
      readonly rawText: string;
      readonly emotion?: string;
      readonly query?: string;
      readonly meta?: AnnounceMeta;
    };

export interface UnboundHostEventMatch {
  readonly taskId?: string;
  readonly attemptId?: string;
  readonly kind?: 'job' | 'continuable_subagent';
  readonly targetId?: string;
  /**
   * 只约束「仅按目标匹配」的条目：`settled`、`cancelled` 与不同时带非空
   * `(taskId, attemptId)` 的 `announcement` 必须入箱序号严格大于该值才命中。
   * 带完整信封身份公告仍按精确身份匹配，不受此限。
   */
  readonly afterSeq?: number;
}

interface StagedEntry {
  readonly event: UnboundHostEvent;
  readonly key: string;
  /** 单调递增入箱序号；用于区分重叠轮次的因果先后。 */
  readonly seq: number;
}

export interface UnboundHostEventInboxOptions {
  readonly capacity?: number;
  readonly onEvict?: (event: UnboundHostEvent) => void;
  readonly onDrop?: (event: UnboundHostEvent, reason: string) => void;
  readonly onDuplicate?: (event: UnboundHostEvent) => void;
}

/** 审计用的身份描述：事件类型 + 目标/信封 id，绝不含 `rawText`。 */
export function describeUnboundHostEvent(event: UnboundHostEvent): string {
  if (event.type === 'settled') return `settled:${event.event.targetId.trim()}`;
  if (event.type === 'cancelled') return `cancelled:${event.event.targetId.trim()}`;
  const taskId = event.taskId?.trim() ?? '';
  const attemptId = event.attemptId?.trim() ?? '';
  const targetId = event.targetId?.trim() ?? '';
  if (taskId !== '' && attemptId !== '') {
    return targetId === ''
      ? `announcement:${taskId}:${attemptId}`
      : `announcement:${taskId}:${attemptId}@${targetId}`;
  }
  return `announcement:${targetId}`;
}

/**
 * 去重键。`undefined` 表示这条事件没有可匹配的身份，必须拒收。
 *
 * - `settled` / `cancelled`：`(类型, kind, targetId)`；
 * - `announcement`：有完整 `(taskId, attemptId)` 时按该身份（与 targetId 无关），
 *   否则只带 `targetId` 时按目标。半残身份（只有 taskId 或只有 attemptId）拒收。
 */
function dedupeKeyOf(event: UnboundHostEvent): string | undefined {
  if (event.type === 'settled') {
    const targetId = event.event.targetId.trim();
    if (targetId === '') return undefined;
    return `settled\u0000${event.event.kind}\u0000${targetId}`;
  }
  if (event.type === 'cancelled') {
    const targetId = event.event.targetId.trim();
    if (targetId === '') return undefined;
    return `cancelled\u0000${event.event.kind}\u0000${targetId}`;
  }
  const taskId = event.taskId?.trim() ?? '';
  const attemptId = event.attemptId?.trim() ?? '';
  const targetId = event.targetId?.trim() ?? '';
  if (taskId !== '' && attemptId !== '') {
    return `announcement:ref\u0000${taskId}\u0000${attemptId}`;
  }
  if (targetId !== '') {
    return `announcement:target\u0000${targetId}`;
  }
  return undefined;
}

/**
 * 是否是「纯目标条目」：`settled` / `cancelled`，或不同时带非空
 * `(taskId, attemptId)` 的公告。带完整信封身份的公告按精确执行身份匹配，
 * 不参与按目标序号的剪除。
 */
function isTargetOnlyEntry(event: UnboundHostEvent): boolean {
  if (event.type === 'settled' || event.type === 'cancelled') return true;
  const taskId = event.taskId?.trim() ?? '';
  const attemptId = event.attemptId?.trim() ?? '';
  return taskId === '' || attemptId === '';
}

/**
 * 一条入箱事件是否命中绑定。
 *
 * - `settled` / `cancelled` 只认 `(kind, targetId)`，必须同时给出；
 * - 带完整信封的 `announcement` 只认 `(taskId, attemptId)` —— 即使 `targetId`
 *   故意错配也要取出，交给 S6 全判据复核；
 * - 无信封的 `announcement` 只认 `targetId`。
 * - 给了 `match.afterSeq` 时，仅按目标匹配的条目还要求入箱序号严格更大：
 *   重叠轮次里后启动的一轮不能吞掉前一轮遗留的目标事件。
 */
function matchesEntry(entry: StagedEntry, match: UnboundHostEventMatch): boolean {
  const event = entry.event;
  const matchTarget = match.targetId?.trim() ?? '';
  const afterSeq = match.afterSeq;
  const isAfterCutoff = afterSeq === undefined || entry.seq > afterSeq;
  if (event.type === 'settled' || event.type === 'cancelled') {
    return isAfterCutoff
      && match.kind !== undefined
      && matchTarget !== ''
      && event.event.kind === match.kind
      && event.event.targetId.trim() === matchTarget;
  }
  const entryTaskId = event.taskId?.trim() ?? '';
  const entryAttemptId = event.attemptId?.trim() ?? '';
  if (entryTaskId !== '' && entryAttemptId !== '') {
    const matchTaskId = match.taskId?.trim() ?? '';
    const matchAttemptId = match.attemptId?.trim() ?? '';
    // 信封公告按精确执行身份匹配，跨轮重放也认得出，不受 afterSeq 限制。
    return matchTaskId !== ''
      && matchAttemptId !== ''
      && entryTaskId === matchTaskId
      && entryAttemptId === matchAttemptId;
  }
  return isAfterCutoff
    && matchTarget !== ''
    && (event.targetId?.trim() ?? '') === matchTarget;
}

/** 非有限正整数与非法值一律回退默认容量；合法值向下取整后至少为 1。 */
function normalizeCapacity(requested: number | undefined): number {
  if (requested === undefined || !Number.isFinite(requested)) {
    return UNBOUND_HOST_EVENT_INBOX_CAPACITY;
  }
  const floored = Math.floor(requested);
  return floored >= 1 ? floored : UNBOUND_HOST_EVENT_INBOX_CAPACITY;
}

export class UnboundHostEventInbox {
  private readonly capacity: number;
  private readonly onEvict: ((event: UnboundHostEvent) => void) | undefined;
  private readonly onDrop: ((event: UnboundHostEvent, reason: string) => void) | undefined;
  private readonly onDuplicate: ((event: UnboundHostEvent) => void) | undefined;
  private readonly entries: StagedEntry[] = [];
  private readonly keys = new Set<string>();
  /** 单调递增入箱序号；只在接受新条目时加一。 */
  private seq = 0;

  constructor(options?: UnboundHostEventInboxOptions) {
    this.capacity = normalizeCapacity(options?.capacity);
    this.onEvict = options?.onEvict;
    this.onDrop = options?.onDrop;
    this.onDuplicate = options?.onDuplicate;
  }

  get size(): number {
    return this.entries.length;
  }

  /** 当前入箱序号；调用方可把它作为后续匹配的因果下界。 */
  currentSeq(): number {
    return this.seq;
  }

  /**
   * 入箱。没有可匹配身份返回 `false`；同键首份胜出（`onDuplicate`）并保留首份；
   * 满载时淘汰最早一条（`onEvict`）。
   */
  stage(event: UnboundHostEvent): boolean {
    const key = dedupeKeyOf(event);
    if (key === undefined) return false;
    if (this.keys.has(key)) {
      this.onDuplicate?.(event);
      return false;
    }
    if (this.entries.length >= this.capacity) {
      const evicted = this.entries.shift();
      if (evicted !== undefined) {
        this.keys.delete(evicted.key);
        this.onEvict?.(evicted.event);
      }
    }
    this.seq += 1;
    this.entries.push({ event, key, seq: this.seq });
    this.keys.add(key);
    return true;
  }

  /** 按到达顺序取出并移除全部匹配条目；不调用 `onDrop`。 */
  drainFor(match: UnboundHostEventMatch): readonly UnboundHostEvent[] {
    const removed: UnboundHostEvent[] = [];
    for (let index = 0; index < this.entries.length;) {
      const entry = this.entries[index];
      if (entry === undefined) {
        index += 1;
        continue;
      }
      if (!matchesEntry(entry, match)) {
        index += 1;
        continue;
      }
      this.entries.splice(index, 1);
      this.keys.delete(entry.key);
      removed.push(entry.event);
    }
    return removed;
  }

  /** 移除全部匹配条目，按到达顺序逐条 `onDrop(entry, reason)`。 */
  dropFor(match: UnboundHostEventMatch, reason: string): number {
    const removed: UnboundHostEvent[] = [];
    for (let index = 0; index < this.entries.length;) {
      const entry = this.entries[index];
      if (entry === undefined) {
        index += 1;
        continue;
      }
      if (!matchesEntry(entry, match)) {
        index += 1;
        continue;
      }
      this.entries.splice(index, 1);
      this.keys.delete(entry.key);
      removed.push(entry.event);
    }
    for (const event of removed) this.onDrop?.(event, reason);
    return removed.length;
  }

  /** 清空全箱；给了 `reason` 才按到达顺序逐条 `onDrop`。 */
  clear(reason?: string): number {
    const removed = this.entries.splice(0, this.entries.length);
    this.keys.clear();
    if (reason !== undefined) {
      for (const entry of removed) this.onDrop?.(entry.event, reason);
    }
    return removed.length;
  }

  /**
   * 移除入箱序号不大于 `maxSeq` 的纯目标条目（不影响带完整信封身份的公告）。
   *
   * `settled` / `cancelled` 与不同时带非空 `(taskId, attemptId)` 的公告都算纯目标条目；
   * 给了 `reason` 才按到达顺序逐条 `onDrop`。
   */
  pruneTargetAtOrBefore(maxSeq: number, reason?: string): number {
    const removed: UnboundHostEvent[] = [];
    for (let index = 0; index < this.entries.length;) {
      const entry = this.entries[index];
      if (entry === undefined) {
        index += 1;
        continue;
      }
      if (!isTargetOnlyEntry(entry.event) || entry.seq > maxSeq) {
        index += 1;
        continue;
      }
      this.entries.splice(index, 1);
      this.keys.delete(entry.key);
      removed.push(entry.event);
    }
    if (reason !== undefined) {
      for (const event of removed) this.onDrop?.(event, reason);
    }
    return removed.length;
  }
}
