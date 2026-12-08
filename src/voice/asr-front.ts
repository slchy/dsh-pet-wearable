/**
 * 这条连接的 ASR 前端：封段序号、帧静音、定稿时刻、插话闸。
 *
 * 车道的 `sealSeq` 和 ASR 的 `commitSeq` 不是同一个号。时钟接错只报一次，
 * 否则每一句都会刷一行，真故障反而看不见。
 */
import { voicingVerdict } from '../barge-voicing.ts';
import type { CommitSeq } from '../causal.ts';
import { EVENTS } from '../events.ts';
import { defaultLogSink } from '../logger.ts';
import type { CoreEffect, CoreEvent } from '../session-core.ts';
import {
  AsrCommitTracker,
  type AsrCommitCandidate,
  type AsrCommitRecord,
} from './asr-commit-history.ts';

export {
  detectCommitDivergence,
  type AsrCommitCandidate,
  type AsrCommitRecord,
  type AsrPartialSample,
} from './asr-commit-history.ts';

/** 封段水位表最多保留多少个 `commitSeq`（旧号先丢，与 `AsrCommitTracker` 同量级）。 */
const MAX_COMMIT_VOICED_AT = 32;
/**
 * 两把时钟量级差超过这个就认为接错了（≈11.6 天）。
 *
 * 与 `barge-voicing.ts` 的私有常量同值；那边没导出，这里也不能为了一个数去改签名。
 */
const CLOCK_MISMATCH_MS = 1e9;

/** 识别回调要碰对话层的那几步。时刻只从连接注入的 `now` 取。 */
export interface AsrFrontPorts {
  now(): number;
  /** 装配器最近一次有声帧的时刻，必须和 {@link AsrFrontPorts.now} 同一把尺。 */
  lastVoicedAtMs(): number;
  isSpeaking(): boolean;
  generation(): number;
  dispatch(event: CoreEvent): readonly CoreEffect[];
  notePartial(text: string): void;
  userPartial(): void;
  emitAsr(text: string, final: boolean): void;
  archive(name: string, fields?: Record<string, unknown>): void;
  decodeSettled(commitSeq: CommitSeq): void;
  /** 可选：读取底层 STT 按 `commitSeq` 冻结的权威记录（覆盖 `hangup` 与异步补发 commit）。 */
  commitRecord?(commitSeq: CommitSeq): AsrCommitRecord | null;
  readonly log?: (line: string) => void;
}

/**
 * 车道封段序号、前端静音、上一句定稿时刻。
 *
 * `noteFrame` 必须在 `assembler.addFrame` **之前**调用：封段是同步发生的，
 * 晚一步读到的是上一帧。
 */
export class AsrFront {
  private readonly ports: AsrFrontPorts;
  /** 人类可读运维日志出口；缺省走进程级 `defaultLogSink`。 */
  private readonly log: (line: string) => void;
  /**
   * 车道封段序号（omni 的 `seal`）。
   *
   * 和 ASR 的 `commitSeq` **不是同一个号**：车道 20 ms 就起跑，ASR 150 ms 才切段。
   * ASR 那个号不在这里：`commit` 何时真发出去只有 ASR 自己知道。
   */
  private laneSealSeq = 0;
  /**
   * 最近一帧的**前端**静音时长（`AudioFrame.silenceMs`，能量门算的）。
   *
   * 落进 `asr.commit.front_silence_ms`。封段回调的 `silence_ms` 读的是同一帧的
   * 同一个数，所以两列相等。
   */
  private frameSilenceMs = 0;
  /** 最近一次 ASR 定稿的时刻（插话闸用，见 `barge-voicing.ts`） */
  private lastSentenceAtMs = Number.NEGATIVE_INFINITY;
  /**
   * 最近一次**被接受的新号封段**之后的定稿水位。
   *
   * 严格变大的 `commitSeq` 只看这把尺：上一号定稿之后有没有新声音，决定续说
   * 是真插话还是重复解码。同号 / 旧号 / 无号事件不能把它当基线，它也不会被
   * 旧封段的水位拖回去（R5-1/H19）。
   */
  private lastAcceptedCommitVoicedAtMs = Number.NEGATIVE_INFINITY;
  /** 时钟接错只报一次，免得每句话刷一行 */
  private clockMismatchLogged = false;
  /**
   * 最近一个**被接受**（未被 `pre-turn` 丢弃）的 `commitSeq`。
   *
   * 服务端重解码同一截缓冲时号不变；号变大只可能是用户又说了话。
   * 所以新号不能拿上一句的定稿时刻去判「重复解码」。
   */
  private lastAcceptedCommitSeq: CommitSeq | null = null;
  /**
   * 每个 `commitSeq` 封段瞬间的有声水位（`lastVoicedAtMs`）。
   *
   * 有界：只留最近 {@link MAX_COMMIT_VOICED_AT} 个号，否则一条长连接就是慢性泄漏。
   * 同号重插先删后插，保证淘汰顺序仍按插入时间。
   */
  private readonly commitVoicedAt = new Map<CommitSeq, number>();
  /** 按 ASR 的 `commitSeq` 记账（与 `QwenRealtimeAsr` 各自独立，只按精确号配对）。 */
  private readonly commitHistory = new AsrCommitTracker();
  /** 本句内产生的同号分歧候选；`onUtterance` 一次取走并清空。 */
  private readonly pendingCandidates: AsrCommitCandidate[] = [];
  /** 已经入过候选的号：同一号只留一条，重解码/重复定稿不重复入队。 */
  private readonly pendingSeqs = new Set<CommitSeq>();

  constructor(ports: AsrFrontPorts) {
    this.ports = ports;
    this.log = ports.log ?? defaultLogSink;
  }

  get sealSeq(): number {
    return this.laneSealSeq;
  }

  get lastFrameSilenceMs(): number {
    return this.frameSilenceMs;
  }

  /** 记下这一帧的能量门静音。必须在 `addFrame` 之前。 */
  noteFrame(silenceMs: number): void {
    this.frameSilenceMs = silenceMs;
  }

  /** 车道封段占一个号。只在 `onCommit` 里加，空封段不经过这里。 */
  nextSealSeq(): number {
    this.laneSealSeq += 1;
    return this.laneSealSeq;
  }

  /** 在 `commit` 真正发出的瞬间冻结该 `commitSeq` 之前的稳定 partial。 */
  noteCommit(commitSeq: CommitSeq): void {
    this.commitHistory.markCommitted(commitSeq);
    // 同一瞬间的有限有声水位：这句真正说完的时刻，比解码完成时刻更接近因果。
    // 非有限值（模拟器 / 还没接过上行）不记；同号重插先删后插，保淘汰顺序。
    const voicedAt = this.ports.lastVoicedAtMs();
    if (Number.isFinite(voicedAt)) {
      // 同号重插先删后插：该号挪到队尾，淘汰顺序仍按最后插入时间。
      this.commitVoicedAt.delete(commitSeq);
      this.commitVoicedAt.set(commitSeq, voicedAt);
      while (this.commitVoicedAt.size > MAX_COMMIT_VOICED_AT) {
        const oldest = this.commitVoicedAt.keys().next().value;
        if (oldest === undefined) break;
        this.commitVoicedAt.delete(oldest);
      }
    }
  }

  /** 查询指定 `commitSeq` 下的 partial 历史与定稿分歧记录。 */
  commitRecord(commitSeq: CommitSeq): AsrCommitRecord | null {
    const local = this.commitHistory.get(commitSeq);
    const provider = this.ports.commitRecord?.(commitSeq) ?? null;
    if (provider !== null && (local === null || (local.preCommitPartial === null && provider.preCommitPartial !== null))) {
      return provider;
    }
    return local;
  }

  /** 取走并清空当前待定稿整句内产生的所有同 `commitSeq` 分歧候选。 */
  takePendingCandidates(): readonly AsrCommitCandidate[] {
    if (this.pendingCandidates.length === 0) return [];
    const taken = this.pendingCandidates.splice(0);
    this.pendingSeqs.clear();
    return taken;
  }

  /** 清空当前待定稿整句的分歧候选（如连接重置/关闭）。 */
  clearPendingCandidates(): void {
    this.pendingCandidates.length = 0;
    this.pendingSeqs.clear();
  }

  onPartial(text: string, commitSeq?: CommitSeq): void {
    this.log(`  … ${text}`);
    this.ports.archive(EVENTS.asrPartial, {
      text,
      ...(commitSeq === undefined ? {} : { commit_seq: commitSeq }),
    });
    // 插话的**声学**闸：服务端会把同一截缓冲再解一遍，在尾静音上吐 `Thank you`，
    // 它一旦 ≥2 个字就把正在播的回答整条掐掉（真机两次各丢一整条答案）。
    // 判据不是语种、不是音量、也不是「距上次有声多久」，而是
    // **这一段定稿之后还有没有新的声音** —— 见 `barge-voicing.ts`。
    const gated = this.gatedByVoicing(commitSeq);
    if (this.ports.isSpeaking() && gated) {
      this.log(`  … ${text}（这段已出过定稿、之后没有新声音 → 重复解码，不算插话）`);
      return;
    }
    // **开轮前录的那一段**由内核挡（`SessionCore` → `kernel.ts::isPreTurnCommit`，
    // 全仓唯一的因果屏障）：产出它的 commit 早于开轮时刻，说明这些音频是在我们
    // 出声之前录的 —— 那不可能真是插话，是我们抢在用户说完之前开了口。
    const genBefore = this.ports.generation();
    const effects = this.ports.dispatch({
      type: 'partial',
      text,
      ...(commitSeq === undefined ? {} : { commitSeq }),
    });
    // 被内核丢掉时**什么都不许碰**：不进装配器（否则记成「用户还在说」）、
    // 不收宠物话筒、也不打断旁白 —— 它压根不是这一轮的话。
    if (effects.some((effect) => effect.type === 'drop' && effect.why === 'pre-turn')) {
      this.log(`  … ${text}（开轮前录的那段还在解 → 不算插话）`);
      return;
    }
    // 只按精确的号记账。该号已被 `noteCommit` 冻结时，tracker 会自动把这一版
    // 标成 `postCommit`，绝不覆写 commit 前的稳定文本。被声学闸判成重复解码的
    // 那一版也不进账：它不是新的语音。
    if (commitSeq !== undefined && !gated) {
      this.commitHistory.recordPartial(commitSeq, text, this.ports.now(), false);
    }
    if (text.trim() !== '') {
      this.ports.emitAsr(text, false);
    }
    // 判停的**文本判据**：中间结果在出 = 用户还在说。只传信号不拼文本，
    // 中间结果会反复改写，拼起来是乱的。
    this.ports.notePartial(text);
    // 用户已经开口了，「嗯，我看看」这种回执就没必要了
    // 宠物要在**用户刚开口**就收手，不能等到这句话定稿
    this.ports.userPartial();
    // 代次变了 = 内核真的判了插话（`audio.stop` 由 `KernelPorts.stopDeviceAudio` 执行，
    // 这里不再另找那个效果 —— 两处各判一遍迟早漂）。
    if (this.ports.generation() !== genBefore) {
      this.log('  打断    听到识别结果 → 停止播放，已排队的轮次作废');
    }
  }

  /**
   * 这段转写是不是「同一截缓冲的重复解码」。
   *
   * 严格变大的新号按 {@link lastAcceptedCommitVoicedAtMs} 判：上一个被接受的
   * 封段之后还有没有新声音；同号 / 旧号 / 无号沿用车道的 `lastSentenceAtMs`。
   * 判据见 `barge-voicing.ts`。时钟接错时**报一次** —— 那一版闸会静默失效
   * （`20261123-051448` 第 4 轮被 `Okay` 打断就是这么漏的），不报等于没有仪表。
   */
  gatedByVoicing(commitSeq?: CommitSeq): boolean {
    const freshCommit = commitSeq !== undefined
      && this.lastAcceptedCommitSeq !== null
      && commitSeq > this.lastAcceptedCommitSeq;
    const baseline = freshCommit ? this.lastAcceptedCommitVoicedAtMs : this.lastSentenceAtMs;
    const verdict = voicingVerdict(this.ports.lastVoicedAtMs(), baseline);
    if (verdict === 'clock-mismatch' && !this.clockMismatchLogged) {
      this.clockMismatchLogged = true;
      this.log(
        '  ✗ 插话闸   两把时钟不同源'
        + `（有声 ${this.ports.lastVoicedAtMs()} / 定稿 ${baseline}）`
        + ' → 闸失效，检查 UtteranceAssembler 的 now',
      );
    }
    return verdict === 'silent';
  }

  onSentence(text: string, index: number, commitSeq?: CommitSeq): void {
    this.log(`  句 ${index}  ${JSON.stringify(text)}`);
    // `commit_seq` 是这条定稿的出生证：档案里 `asr.sentence` 与 `asr.commit` 的配对
    // 一直靠「窗口里只有一条 commit」这个假设，一句封了两次段时 ①b 只能记 null。
    // 带上它，`latency-report.ts` 能精确配对（老档案没有这个字段，退回原判据）。
    const stamp = commitSeq === undefined ? {} : { commit_seq: commitSeq };
    this.ports.archive(EVENTS.asrSentence, { text, index, ...stamp });
    // 解码窗口结束（`.completed` 回来了）—— 这是**事实**，与「这段文本用不用」
    // 无关，所以放在所有丢弃判据之前。共享内核据此放掉 `awaitingDecode`；
    // 迟到的 `.completed` 由内核按 `commitSeq` 比较挡掉，不会抹掉更新的那一发。
    if (commitSeq !== undefined) {
      this.ports.decodeSettled(commitSeq);
    }
    // 上面那句已经出过结论、之后一直没人说话 → 这一条是同一截缓冲的重复解码。
    // 但**换了新的 `commitSeq`** 就是另一截缓冲：服务端重解码同一段时号不变，
    // 号变大只能说明用户又说了话，不能拿上一句的定稿时刻把续说判成静音。
    // 新号用单独的水位判（见 `gatedByVoicing`），同号/旧号/无号才用通用定稿水位。
    const freshCommit = commitSeq !== undefined
      && (this.lastAcceptedCommitSeq === null || commitSeq > this.lastAcceptedCommitSeq);
    // 即使新号要放行，也跑一遍闸：`clock-mismatch` 的告警只在这里打，且只打一次。
    if (this.gatedByVoicing(commitSeq) && !freshCommit) {
      this.log(`  句 ${index}  ↳ 定稿之后没有新声音 → 重复解码，丢弃`);
      return;
    }
    // **开轮前录的那一段**的判据只在内核里有一份。这里连开轮都不开 ——
    // 用户下一句会重新说到它。
    const genBefore = this.ports.generation();
    const effects = this.ports.dispatch({
      type: 'sentence',
      text,
      ...(commitSeq === undefined ? {} : { commitSeq }),
    });
    if (effects.some((effect) => effect.type === 'drop' && effect.why === 'pre-turn')) {
      this.log(`  句 ${index}  ↳ 开轮前录的那段定稿 → 不当插话，也不开轮`);
      this.ports.archive(EVENTS.asrSentence, { text, index, ...stamp, dropped: 'pre-turn' });
      return;
    }
    // 接受这一句：推进因果水位。`pre-turn` 已在上面提前 return，那里既不推进
    // `lastAcceptedCommitSeq`，也不改 `lastSentenceAtMs` / `lastAcceptedCommitVoicedAtMs`。
    const advancesCommit = commitSeq !== undefined
      && (this.lastAcceptedCommitSeq === null || commitSeq >= this.lastAcceptedCommitSeq);
    if (commitSeq !== undefined) {
      this.lastAcceptedCommitSeq = this.lastAcceptedCommitSeq === null
        ? commitSeq
        : (Math.max(this.lastAcceptedCommitSeq, commitSeq) as CommitSeq);
    }
    // 通用定稿水位：同号 / 旧号 / 无号事件拿它当「上一句」。
    // 定稿时刻取**封段瞬间的有声水位**而不是 `.completed` 回来的时刻：解码慢一段
    // 不代表用户还在说，拿晚到的 now 会把紧接着的续说判成静音（R5-1/H19）。
    const now = this.ports.now();
    const voicedAt = this.ports.lastVoicedAtMs();
    const clockMismatch = !Number.isFinite(voicedAt) || Math.abs(voicedAt - now) > CLOCK_MISMATCH_MS;
    if (clockMismatch) {
      // 没有音频证据 / 两把时钟不同源：保持原行为，定稿时刻就是现在。
      // 量级差由 `gatedByVoicing()` 报一次 `clock-mismatch`，不在这里重复报。
      this.lastSentenceAtMs = now;
    } else {
      // 只取当前有声水位，绝不用旧号的封段水位 —— 否则会把旧号拖回去。
      this.lastSentenceAtMs = Math.min(now, voicedAt);
    }
    // 新号基线：只有严格变大的下一号才用它。该号有封段水位时取那个时刻
    // （这一句真正说完的瞬间），否则退回通用定稿水位；同样绝不倒退。
    if (clockMismatch) {
      if (advancesCommit) {
        this.lastAcceptedCommitVoicedAtMs = now;
      } else if (commitSeq === undefined) {
        this.lastAcceptedCommitVoicedAtMs = Math.max(this.lastAcceptedCommitVoicedAtMs, now);
      }
    } else if (advancesCommit) {
      const committedVoicedAt = commitSeq === undefined ? undefined : this.commitVoicedAt.get(commitSeq);
      if (committedVoicedAt !== undefined && Math.abs(committedVoicedAt - now) <= CLOCK_MISMATCH_MS) {
        this.lastAcceptedCommitVoicedAtMs = Math.min(now, committedVoicedAt);
      } else {
        this.lastAcceptedCommitVoicedAtMs = this.lastSentenceAtMs;
      }
    }
    if (commitSeq === undefined) {
      this.lastAcceptedCommitVoicedAtMs = Math.max(
        this.lastAcceptedCommitVoicedAtMs,
        this.lastSentenceAtMs,
      );
    }
    // 只在**同一个号**内配对：这一号有没有预提交 partial、定稿是不是说岔了，
    // 全由 tracker 回答。跨号绝不产生候选。
    if (commitSeq !== undefined && text.trim() !== '') {
      const local = this.commitHistory.recordFinal(commitSeq, text);
      const provider = this.ports.commitRecord?.(commitSeq) ?? null;
      const record = provider !== null && provider.preCommitPartial !== null && provider.finalSentence !== null
        ? provider
        : local;
      if (
        record.diverged
        && record.preCommitPartial !== null
        && record.stableAtMs !== null
        && record.finalSentence !== null
        && !this.pendingSeqs.has(commitSeq)
      ) {
        this.pendingSeqs.add(commitSeq);
        this.pendingCandidates.push({
          commitSeq,
          preCommitPartial: record.preCommitPartial,
          stableAtMs: record.stableAtMs,
          finalSentence: record.finalSentence,
          editRatio: record.editRatio,
        });
      }
    }
    if (text.trim() !== '') {
      this.ports.emitAsr(text, true);
    }
    // 打断有两处入口（中间结果 / 定稿），日志必须都打 —— 否则统计打断率会漏掉
    // 「短促插话只出定稿」那一半，真机上就是 4 次里少记 1 次。
    if (this.ports.generation() !== genBefore) {
      this.log('  打断    听到定稿 → 停止播放，已排队的轮次作废');
    }
  }
}
