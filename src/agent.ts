/**
 * 语音 agent 策略层：把 ASR 文本变成「可以直接朗读」的回复。
 *
 * 两层解耦：
 * - `session.ts` 只管怎么调 dsh、怎么续会话（机制）
 * - 这里管输出清洗（策略）。`cleanForSpeech` 的实现在 `emotion.ts`，
 *   合成器和本文件都从那里取；本文件继续转出同名。
 *
 * **人设与行为规则不在这里**：全文存放在 `mcp/profile.cordis.yml` 的
 * `personaPrefix`，由 dsh 作为系统提示词注入（部署时装成
 * `~/.dsh/profiles/sdk/cordis.patch.yml`）。提示词是「设定」，放系统层比每轮
 * 拼进用户消息服从度更高，也能稳定命中前缀缓存。这里只负责把模型吐出来的
 * 东西清洗成能念的一行字。
 *
 * 为什么必须清洗：TTS 会把 markdown 原样读出来——
 * `**加粗**` 念成「星号星号加粗星号星号」，列表念成「短横线」。
 * 模型的默认输出是给人看的，不是给嘴念的。
 */
import type { AnnounceEvidence, AskResult, ImageAttachment } from './session.ts';
import { DshSession } from './session.ts';
import type { AnnounceStore } from './announce-store.ts';
import { parseTaskResultEnvelope } from './background-task-ledger.ts';
import type {
  AgentAnnouncer,
  AgentProvider,
  AnnounceMeta,
  DelegateReason,
  RollbackOutcome,
} from './providers.ts';
import { cleanForSpeech, parseEmotion } from './emotion.ts';
import type { TurnTicket } from './dialog-fsm.ts';
import {
  SubagentContinuationAdapter,
  type ContinuationInput,
  type ContinuationResult,
} from './subagent-continuation.ts';

export { cleanForSpeech } from './emotion.ts';

/**
 * 异步移交标记。dsh 把任务派给 `subagent` / 后台 `job` 之后不再耽搁主对话，
 * 只回这一行；调用方据此结束本轮，结果稍后由 dsh 自己的回调轮经播报口流出。
 *
 * 中英文方括号都认。情绪标签可能挡在前面（`[开心][ASYNC]`），所以匹配的是
 * `parseEmotion()` 剥完情绪之后的剩余文本。
 */
const ASYNC_HANDOFF_TAG = /^\s*[\[【]\s*ASYNC\s*[\]】]\s*$/iu;
/** 保留首行 `[原意: …]` 给上游总线抽 `canonicalUser`，避免被 `cleanForSpeech` 啃掉左括号。 */
const CANONICAL_USER_TAG =
  /^\s*[\[【][^\S\r\n]*原意[^\S\r\n]*[:：][^\S\r\n]*([^\r\n\]】]*?)[^\S\r\n]*[\]】][^\S\r\n]*(?:\r?\n)?/u;

/**
 * dsh 的压缩阈值（token）—— 来自 profile 里的 `compaction-basic.thresholdRatio: 0.125`。
 *
 * 默认是 0.8（80 万 token 才动手），真机 212 轮的会话直接抛
 * `retainTokens >= thresholdTokens`，所以这里已经调成 0.125 ≈ 12.5 万。
 * **改 profile 时这个常量也要跟着改**，否则日志里的「接近压缩阈值」会报错地方。
 */
const COMPACTION_THRESHOLD = 125_000;

/**
 * 上下文规模的两个「该说话」的时刻。
 *
 * 压缩是**看不见的代价**：撞上它的那一轮会突然慢几秒，而 `ctx` 曲线本身看不出
 * 原因。所以只在两个点出声 —— 快到阈值了、刚被压过 —— 其余轮次一个字都不加。
 */
export function compactionNote(current: number | undefined, previous: number | undefined): string {
  if (current === undefined) {
    return '';
  }
  if (current >= COMPACTION_THRESHOLD * 0.8) {
    return `  ← 接近压缩阈值（${COMPACTION_THRESHOLD}）`;
  }
  if (previous !== undefined && previous > 0 && current < previous * 0.7) {
    return `  ← 刚压缩过（上一轮 ${previous}）：这一轮变慢可能是它`;
  }
  return '';
}

export interface AgentReply extends AskResult {
  /** 清洗后、准备送 TTS 的文本 */
  speech: string;
  /** 情绪 key（`happy` / `proud` / `calm` / `worried` / `sulk`） */
  emotion: string;
  /** 这条回复是谁给的（见 `AgentReplyView.path`）。`VoiceAgent` 永远是 `dsh` */
  path?: 'fast' | 'dsh';
  /** 交给慢车道的原因（`VoiceAgent` 自己不会产生，由 `FrontedAgent` 覆盖） */
  delegate?: DelegateReason;
  /** dsh 已把本轮异步移交后台，结果稍后从播报口回流（见 {@link ASYNC_HANDOFF_TAG}） */
  asyncDispatched?: boolean;
  /** 异步移交的底层目标 id（`subagent` 的 `childId`/`agent_id` 或后台 `jobId`），回调时精确配对。 */
  asyncTargetId?: string;
  /** `subagent` 的 child id；与 target 分开保存，continuable 结算时两个都要匹配。 */
  asyncChildId?: string;
  /** child 所属的主会话 id，用于续作时核对 resume 结果。 */
  asyncParentSessionId?: string;
  /** 本次异步移交的是后台 job 还是可续作 child。 */
  asyncKind?: 'job' | 'continuable_subagent';
}

/** S24：没有播报出口时最多暂存多少条带账本信封的回调。 */
const STAGED_ANNOUNCEMENT_CAPACITY = 32;

interface StagedAnnouncement {
  readonly deliveryId: string;
  readonly speech: string;
  readonly emotion: string;
  readonly meta: AnnounceMeta;
}

export class VoiceAgent implements AgentProvider {
  /** 供日志/诊断显示 */
  readonly name = 'dsh';

  private readonly session: DshSession;
  private readonly log: (line: string) => void;
  /** 播报出口。第二个参数是情绪 key，没有就按平静处理 */
  private announcer: AgentAnnouncer | null = null;
  /** 上一轮的上下文规模，用来识别「刚压缩过」（见 `compactionHint`） */
  private lastContextTokens: number | undefined;
  /** 没有连接时把汇报存下来，等下次连上补播（null = 不持久化） */
  private readonly announceStore: AnnounceStore | null;
  /**
   * S24：断连期间到达的账本回调。它们**不能**进 `AnnounceStore` —— 那会绕过
   * 账本的身份校验和原子落盘；这里只按到达顺序暂存，等新出口接上再原样交出。
   */
  private readonly stagedAnnouncements: StagedAnnouncement[] = [];
  private readonly stagedDeliveryIds = new Set<string>();
  private disposed = false;
  /** ADR-0005 续作：显式 resume + 串行 ask，accepted 只认结构化宿主回执。 */
  private readonly continuation: SubagentContinuationAdapter;

  constructor(
    session: DshSession,
    log: (line: string) => void = () => {},
    announceStore: AnnounceStore | null = null,
  ) {
    this.session = session;
    this.log = log;
    // ⚠️ 不能写成构造函数参数属性：Node 22 的类型擦除不支持，tsc 通过、跑起来
    // 直接 ERR_UNSUPPORTED_TYPESCRIPT_SYNTAX（`dialog-fsm.ts` 里也记过这条）。
    this.announceStore = announceStore;
    this.continuation = new SubagentContinuationAdapter(this.session);

    // 后台作业结算后 dsh 会自己开一轮；把那轮文本清洗成可朗读的句子交出去
    this.session.onAnnounce = (text: string, evidence?: AnnounceEvidence) => {
      // S24.3：关闭之后到达的回调不再进入任何出口或离线队列；只记身份。
      if (this.disposed) {
        const dropped = parseTaskResultEnvelope(text);
        if (dropped !== null) {
          this.log(`  后台    已关闭，丢弃任务回调 ${dropped.taskId}:${dropped.attemptId}`);
        }
        return;
      }
      // ADR-0005：child 必须回多行信封。信封只用于路由，正文才可播；
      // 标记在但形状不合法时整条丢弃，绝不把 taskId/attemptId 念给用户。
      const envelope = parseTaskResultEnvelope(text);
      if (envelope === null && text.trimStart().startsWith('【TASK_RESULT】')) {
        this.log('  后台    任务结果信封不合法，丢弃');
        return;
      }
      const content = envelope?.body ?? text;
      // 后台汇报也可能带情绪标签，同样处理
      const leading = parseEmotion(content);
      let emotion = leading.emotion;
      const rest = leading.rest;
      // 异步移交标记不是给人听的内容，静默丢掉
      if (ASYNC_HANDOFF_TAG.test(rest.trim())) {
        return;
      }
      const canonical = CANONICAL_USER_TAG.exec(rest);
      const canonicalPrefix = canonical !== null ? (canonical[0] ?? '') : '';
      let body = canonicalPrefix !== '' ? rest.slice(canonicalPrefix.length) : rest;
      // `[原意: …]` 可能排在情绪标签前面（child 的正文约定先写身份后写语气）。
      // 只按开头解析会把它当成 `calm`，所以剥掉身份行后再读一次开头的标签。
      if (canonicalPrefix !== '') {
        const tagged = parseEmotion(body);
        if (tagged.rest !== body) {
          emotion = tagged.emotion;
          body = tagged.rest;
        }
      }
      const speech = cleanForSpeech(body);
      if (!speech) {
        return;
      }
      const out = canonicalPrefix !== '' ? `${canonicalPrefix.trimEnd()}\n${speech}` : speech;
      const meta: AnnounceMeta | undefined = envelope === null
        ? (evidence === undefined ? undefined : { targetId: evidence.targetId })
        : {
            taskId: envelope.taskId,
            attemptId: envelope.attemptId,
            deliveryId: `${envelope.taskId}:${envelope.attemptId}`,
            childId: envelope.childId,
            // 目标只认宿主事件（`user/message.source`）；信封里的 childId 是
            // child 自报字段，不能拿来冒充 target，否则伪造信封即可满足匹配。
            ...(evidence === undefined ? {} : { targetId: evidence.targetId }),
          };
      if (this.announcer === null) {
        // 带信封 = 账本路径的结果。没有播报出口时**不能**直接塞进离线队列：
        // 那会绕过账本的身份校验和原子落盘，条目之后还可能被补播。
        // 持久结果由账本负责；断连期间的这一份按 S24 暂存，等新出口接上再交出。
        if (envelope !== null) {
          if (meta !== undefined) {
            this.stageAnnouncement(out, emotion, meta);
          } else {
            this.log(
              `  后台    有账本信封但没有播报出口且缺少身份 → 只审计 ${envelope.taskId}:${envelope.attemptId}`,
            );
          }
          return;
        }
        // 无信封的 legacy 文本保持原行为：没有连接就攒进离线待补播。
        const pending = this.announceStore?.push(speech, emotion) ?? 0;
        this.log(`  后台    没有连接，存入待补播（积压 ${pending} 条）`);
        return;
      }
      if (envelope !== null) {
        // S16.6 / R2-M6：严格归属校验（信封 + 宿主证据）在播报出口里完成。
        // 在校验通过之前，日志不得出现回调正文或其预览，只记身份。
        this.log(
          `  后台    任务回调 ${envelope.taskId}:${envelope.attemptId} → 交给播报出口`,
        );
      } else {
        this.log(`  后台    任务完成 → 播报 ${JSON.stringify(speech.slice(0, 60))}`);
      }
      this.announcer(out, emotion, meta);
    };
  }

  /**
   * 设置播报出口。连接建立时设、断开时清 —— 后台任务属于**会话**，
   * 但播报要落到当时在线的那个连接上。
   *
   * S24.2：新出口接上时，把断连期间暂存的回调按到达顺序原样交出；
   * `setAnnouncer(null)` 只摘出口，不清暂存（下一次接上时还要补交）。
   */
  setAnnouncer(cb: AgentAnnouncer | null): void {
    if (this.disposed) {
      this.announcer = null;
      return;
    }
    this.announcer = cb;
    if (cb === null || this.stagedAnnouncements.length === 0) return;
    const staged = this.stagedAnnouncements.splice(0, this.stagedAnnouncements.length);
    this.stagedDeliveryIds.clear();
    for (const item of staged) {
      cb(item.speech, item.emotion, item.meta);
    }
  }

  /**
   * S24.3：关闭时整体丢弃暂存。只记身份，不把回调正文写进日志。
   *
   * 当前生产装配没有调用它；它存在是为了让“连接对象被丢弃”有明确的
   * 生命周期终点，也让测试能证明暂存不会漏到下一个出口。
   */
  dispose(): void {
    if (this.disposed) return;
    this.disposed = true;
    this.announcer = null;
    const staged = this.stagedAnnouncements.splice(0, this.stagedAnnouncements.length);
    this.stagedDeliveryIds.clear();
    for (const item of staged) {
      const taskId = item.meta.taskId ?? '?';
      const attemptId = item.meta.attemptId ?? '?';
      this.log(`  后台    关闭时丢弃暂存回调 ${taskId}:${attemptId}`);
    }
  }

  /**
   * S24.1：有界 FIFO（容量 32，按 deliveryId 去重）。同一投递只保留第一份；
   * 溢出淘汰最早一条。这里不写账本、不写 AnnounceStore、不播报。
   */
  private stageAnnouncement(speech: string, emotion: string, meta: AnnounceMeta): void {
    const taskId = meta.taskId ?? '?';
    const attemptId = meta.attemptId ?? '?';
    if (this.disposed) {
      this.log(`  后台    已关闭，丢弃任务回调 ${taskId}:${attemptId}`);
      return;
    }
    const deliveryId = meta.deliveryId;
    if (deliveryId === undefined || deliveryId === '') {
      this.log(`  后台    有账本信封但没有播报出口且缺少 deliveryId → 只审计 ${taskId}:${attemptId}`);
      return;
    }
    if (this.stagedDeliveryIds.has(deliveryId)) {
      this.log(`  后台    暂存回调已存在 ${taskId}:${attemptId}，保留首份、忽略后到`);
      return;
    }
    if (this.stagedAnnouncements.length >= STAGED_ANNOUNCEMENT_CAPACITY) {
      const evicted = this.stagedAnnouncements.shift();
      if (evicted !== undefined) {
        this.stagedDeliveryIds.delete(evicted.deliveryId);
        this.log(
          `  后台    暂存回调溢出淘汰 ${evicted.meta.taskId ?? '?'}:${evicted.meta.attemptId ?? '?'}`,
        );
      }
    }
    this.stagedAnnouncements.push({ deliveryId, speech, emotion, meta });
    this.stagedDeliveryIds.add(deliveryId);
    this.log(`  后台    没有播报出口，暂存任务回调 ${taskId}:${attemptId}`);
  }

  /** 放手那一轮跑完之后把答案交出去（回注记忆，见 `DshSession.onDetachedAnswer`）。 */
  setDetachedAnswerSink(
    cb: ((userText: string, answer: string, spoken: boolean) => void) | null,
  ): void {
    this.session.onDetachedAnswer = cb;
  }

  /** 当前会话 id（新会话时为 null，第一次 ask 之后才有值）。 */
  get sessionId(): string | null {
    return this.session.currentSessionId;
  }

  /** 主动开新会话。语音里对应「重新开始」这类指令。 */
  reset(): void {
    this.session.reset();
  }

  /** 逐句合成：把原始 token 增量接到调用方（`null` 摘掉）。 */
  attachLiveSink(sink: ((text: string) => void) | null): void {
    this.session.onLiveSink = sink;
  }

  /** 取消在途一轮（快车道胜出后，慢车道那一轮已经没人要了）。 */
  cancelTurn(ticket?: TurnTicket): void {
    this.session.cancelTurn(ticket);
  }

  /**
   * 放手：不取消 dsh 那一轮，只把「有人在等它」摘掉（见 `DshSession.detachTurn`）。
   *
   * **曾经漏了这个方法**：`FrontedAgent` 里是 `this.inner.detachTurn?.(ticket)`，
   * 可选调用遇到 undefined 就静默空转 —— 于是"插话后委派轮跑完还能听到答案 /
   * 答案会回注记忆"从来没发生过，日志里连一行都不出。
   */
  detachTurn(ticket?: TurnTicket): void {
    this.session.detachTurn(ticket);
  }

  /** dsh 手上有没有活儿（含放手的委派轮）。 */
  dshBusy(): boolean {
    return this.session.isBusy();
  }

  /** 硬中断：SIGINT 给 dsh 子进程（会退出，下一轮重启）。 */
  interruptTurn(): void {
    this.session.interruptTurn();
  }

  /**
   * 撤回上一轮：慢车道那一轮**已经答完**（取消来不及）、但用户听到的是快车道的答案 ——
   * 把那一轮从 dsh 的会话历史里切掉（`session/fork`），下次续上一段前缀。
   */
  rollbackTurn(ticket?: TurnTicket): void {
    this.session.rollbackTurn(ticket);
  }

  /**
   * 上一次撤回的结果（给「补上下文」决定措辞用，取一次就清）。
   *
   * 原样转出 `unknown` / `pending`：它们没有最终回执，消费端必须保守说明，
   * 不能在这里折成 `failed` 或 `ok`。
   */
  takeRollbackOutcome(): RollbackOutcome {
    return this.session.takeRollbackOutcome();
  }

  /** 后台任务状态的一句话事实（来自 dsh 自己的事件，不发请求）。 */
  taskStatus(): string {
    return this.session.taskStatus();
  }

  /**
   * ADR-0005 续作入口：显式 resume 预期 parent，再用同一条串行队列让主模型
   * 调 `send_message`。接受证据只认本轮结构化 tool/result，不从文本猜。
   */
  continueSubagent(input: ContinuationInput): Promise<ContinuationResult> {
    return this.continuation.continue(input);
  }

  async reply(
    asrText: string,
    image?: ImageAttachment,
    note?: string,
    turn?: { readonly ticket: TurnTicket },
  ): Promise<AgentReply> {
    // 人设与规则由 dsh 作为系统提示词注入（见 mcp/profile.cordis.yml），这里只发
    // 本轮真正变化的东西：可选的系统注记 + 哥说的话。
    const context = note === undefined ? '' : `（系统注记：${note}）\n`;
    const prompt = `${context}哥刚才说：\n${asrText}`;
    const r = await this.session.ask(prompt, image, turn);
    // 情绪标签在最开头；剥掉它，剩下的才是要念的话
    const { emotion, rest } = parseEmotion(r.text);
    // dsh 已把这一轮异步移交后台：不要当失败，也不要有声 —— 结果稍后从播报口回流
    if (ASYNC_HANDOFF_TAG.test(rest.trim())) {
      this.log('  dsh     异步移交后台，本轮主对话结束');
      // 旧版 DshSession 可能只给 `[ASYNC]`；新版若已从 host 事件带出目标身份，
      // 这里必须原样透传，后续才能先 bind handoff 再接收 child 回调。
      const asyncMeta = r as AskResult & {
        readonly asyncTargetId?: string;
        readonly asyncChildId?: string;
        readonly asyncParentSessionId?: string;
        readonly asyncKind?: 'job' | 'continuable_subagent';
      };
      return {
        ...r,
        text: '',
        speech: '',
        emotion,
        path: 'dsh',
        asyncDispatched: true,
        ...(asyncMeta.asyncTargetId === undefined ? {} : { asyncTargetId: asyncMeta.asyncTargetId }),
        ...(asyncMeta.asyncChildId === undefined ? {} : { asyncChildId: asyncMeta.asyncChildId }),
        ...(asyncMeta.asyncParentSessionId === undefined
          ? {}
          : { asyncParentSessionId: asyncMeta.asyncParentSessionId }),
        ...(asyncMeta.asyncKind === undefined ? {} : { asyncKind: asyncMeta.asyncKind }),
      };
    }
    const speech = cleanForSpeech(rest);
    if (!speech) {
      // 放手的那一轮：这一轮已经作废，空答复不是失败 —— 真正的答案之后从播报口出来
      if (r.detached === true) {
        this.log('  dsh     已放手（用户走了），答案之后从播报口出');
        return { ...r, speech: '', emotion, path: 'dsh' };
      }
      throw new Error('清洗后没有可朗读的内容');
    }
    const usage = r.usage;
    this.log(
      `  dsh     ${(r.durationMs / 1000).toFixed(2)} s  `
      + `${r.resumed ? '续会话' : '新会话'}  `
      + `情绪=${emotion}  `
      + `tokens=${usage?.inputTokens ?? '?'}/${usage?.outputTokens ?? '?'}`
      + ` cache=${usage?.cacheReadTokens ?? 0}`
      // 上下文规模：压缩阈值（12.5 万）看的是这条，累加的 input 看不出问题
      + ` ctx=${usage?.contextTokens ?? '?'}`
      + this.compactionHint(usage?.contextTokens),
    );
    return { ...r, speech, emotion, path: 'dsh' };
  }

  /**
   * 压缩提示：`ctx` 本身只会一路涨，看不出「刚才那轮为什么慢了三秒」。
   *
   * dsh 的 `compaction-basic` 在 `thresholdRatio 0.125`（≈12.5 万）触发，压缩本身
   * 要一次模型调用、还可能「先压缩再重试」，那一轮会明显变慢。这里只在
   * **接近阈值**和**刚压完（ctx 骤降）**两个时刻各打一句，平时不出声。
   */
  private compactionHint(contextTokens: number | undefined): string {
    const note = compactionNote(contextTokens, this.lastContextTokens);
    if (contextTokens !== undefined) {
      this.lastContextTokens = contextTokens;
    }
    return note;
  }
}
