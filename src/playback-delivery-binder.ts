import {
  isPlaybackDeliveryComplete,
  settlePlaybackToDeliveryOutcome,
  type AnnouncementOutbox,
  type DeliveryAttemptOutcome,
  type PersistedAnnouncement,
} from './announcement-outbox.ts';
import type { TicketCoordinate } from './causal.ts';
import type { PlaybackSettlement } from './engine-contract.ts';
import type { TurnOutcomeReconciliation } from './providers.ts';

export interface BoundForegroundAnnouncement {
  readonly announceId: string;
  readonly remainingText: string;
  readonly spokenText?: string;
  readonly explicitPause?: boolean;
}

export interface PlaybackDeliverySettleResult {
  readonly announceId: string;
  readonly announcement: PersistedAnnouncement;
  readonly outcome: DeliveryAttemptOutcome;
}

function ticketKey(ticket: TicketCoordinate): string {
  return `${ticket.no}:${ticket.gen}`;
}

/**
 * 本轮前台播放与 Outbox 公告之间的**临时**绑定表。
 *
 * 只保存 `ticket → announceId` 元数据，生命周期跟随本轮播放：没有计时器、
 * 不写 WAL、不持有独立认领状态机。票据结算或释放时即清空，未结算票据按
 * FIFO 限量淘汰，防止长期未结算的轮次无限占用内存。
 */
export class PlaybackDeliveryBinder {
  private readonly maxTrackedTickets: number;
  private readonly bound = new Map<string, BoundForegroundAnnouncement[]>();

  constructor(maxTrackedTickets = 64) {
    this.maxTrackedTickets = Number.isFinite(maxTrackedTickets) && maxTrackedTickets > 0
      ? maxTrackedTickets
      : 64;
  }

  bind(ticket: TicketCoordinate, entries: readonly BoundForegroundAnnouncement[]): void {
    const accepted: BoundForegroundAnnouncement[] = [];
    for (const entry of entries) {
      const announceId = entry.announceId.trim();
      if (announceId === '') continue;
      accepted.push(announceId === entry.announceId ? entry : { ...entry, announceId });
    }
    if (accepted.length === 0) return;

    const key = ticketKey(ticket);
    let bucket = this.bound.get(key);
    if (bucket === undefined) {
      if (this.bound.size >= this.maxTrackedTickets) {
        const oldest = this.bound.keys().next();
        if (!oldest.done) this.bound.delete(oldest.value);
      }
      bucket = [];
      this.bound.set(key, bucket);
    }
    const seen = new Set(bucket.map((entry) => entry.announceId));
    for (const entry of accepted) {
      if (seen.has(entry.announceId)) continue;
      seen.add(entry.announceId);
      bucket.push(entry);
    }
  }

  boundIdsFor(ticket: TicketCoordinate): readonly string[] {
    const bucket = this.bound.get(ticketKey(ticket));
    return bucket === undefined ? [] : bucket.map((entry) => entry.announceId);
  }

  settle(
    reconciliation: TurnOutcomeReconciliation,
    outbox: AnnouncementOutbox,
    onError?: (announceId: string, error: unknown) => void,
  ): readonly PlaybackDeliverySettleResult[] {
    const key = ticketKey(reconciliation.ticket);
    const entries = this.bound.get(key);
    this.bound.delete(key);
    if (entries === undefined || entries.length === 0) return [];
    // Fail-closed：旧三字段调用方拿不到完整播放事实时，绝不猜「已送达」，
    // 公告保持原状等下一次真结算。
    if (
      reconciliation.inject === undefined
      || typeof reconciliation.heardMs !== 'number'
      || typeof reconciliation.totalAudioMs !== 'number'
      || typeof reconciliation.generationComplete !== 'boolean'
    ) {
      return [];
    }
    const settlement: PlaybackSettlement = {
      ticket: reconciliation.ticket,
      inject: reconciliation.inject,
      truncated: reconciliation.truncated,
      heardMs: reconciliation.heardMs,
      totalAudioMs: reconciliation.totalAudioMs,
      generationComplete: reconciliation.generationComplete,
      endedAtMs: reconciliation.endedAtMs,
    };
    const results: PlaybackDeliverySettleResult[] = [];
    // U4-S4：同票绑定 >= 2 条连续音频时无法切分条目边界。未完整播完的结算
    // 里既有「整轮合并转写」又有逐条 remainingText，任何按整轮字数/时长做
    // substantial 判定都会把后项提前核销；这里统一保守按 early 打断逐条保留。
    const isMultiItem = entries.length >= 2;
    const playbackComplete = isPlaybackDeliveryComplete(settlement);
    for (const entry of entries) {
      const current = outbox.get(entry.announceId);
      if (
        current === undefined
        || current.status === 'delivered'
        || current.status === 'dismissed'
      ) {
        continue;
      }
      const fullRemaining = entry.remainingText !== ''
        ? entry.remainingText
        : (current.remainingText ?? current.payload.speech);
      let outcome: DeliveryAttemptOutcome | null;
      if (isMultiItem && !playbackComplete) {
        // 零音频 / 非法时长保持 pending，不消耗早段重试计数。
        const invalidDuration = !Number.isFinite(settlement.totalAudioMs)
          || !Number.isFinite(settlement.heardMs);
        outcome = invalidDuration || settlement.totalAudioMs <= 0 || settlement.heardMs <= 0
          ? null
          : {
              kind: 'interrupted',
              progress: 'early',
              remainingText: fullRemaining,
              ...(entry.explicitPause === true ? { explicitPause: true } : {}),
            };
      } else {
        outcome = settlePlaybackToDeliveryOutcome(settlement, {
          remainingText: fullRemaining,
          ...(entry.spokenText === undefined ? {} : { spokenText: entry.spokenText }),
          ...(entry.explicitPause === undefined ? {} : { explicitPause: entry.explicitPause }),
        });
      }
      // 零音频 / 非法时长：不消耗早段重试计数，公告保持 pending。
      if (outcome === null) continue;
      try {
        const updated = outbox.recordAttempt(entry.announceId, outcome, settlement.endedAtMs);
        results.push({ announceId: entry.announceId, announcement: updated, outcome });
      } catch (error) {
        onError?.(entry.announceId, error);
      }
    }
    return results;
  }

  clear(ticket: TicketCoordinate): void {
    this.bound.delete(ticketKey(ticket));
  }

  clearAll(): void {
    this.bound.clear();
  }
}
