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
import type {
  AnnounceEvidence,
  AskResult,
  AsyncDispatchTarget,
  HostCancelledEvent,
  HostProgressEvent,
  HostSettledEvent,
  ImageAttachment,
} from './session.ts';
import { DshSession } from './session.ts';
import type { AnnouncementOutbox } from './announcement-outbox.ts';
import type {
  AgentAnnouncer,
  AgentProvider,
  AnnounceMeta,
  CancelTargetsInput,
  DelegateReason,
  RollbackOutcome,
} from './providers.ts';
import { cleanForSpeech, parseEmotion, stripEmotionTags } from './emotion.ts';
import type { TurnTicket } from './dialog-fsm.ts';
import {
  hasBareTaskEnvelopeHeader,
  parseTaskResultEnvelope,
  splitTrailingTaskResultBlock,
  stripBareTaskEnvelopeForSpeech,
  type TaskResultEnvelope,
} from './task-envelope.ts';
import {
  SubagentContinuationAdapter,
  type ContinuationInput,
  type ContinuationResult,
} from './subagent-continuation.ts';

export { cleanForSpeech } from './emotion.ts';

/** 问句 / 索要信息 / 请求确认 —— 这些是正常对话，不是「空口承诺」。 */
const PROMISE_QUESTION_MARKERS: readonly string[] = [
  '?', '？', '吗', '请提供', '请说一下', '请把', '告诉我', '确认一下',
];

/** 零工具调用时，这些说法意味着「活还没落地」或「谎称已经落地」。 */
const UNBACKED_PROMISE_PATTERNS: readonly RegExp[] = [
  /我查一下/u,
  /我帮你查/u,
  /我查查/u,
  /我去查/u,
  /这就查/u,
  /我核实一下/u,
  /我看看/u,
  /我帮你改/u,
  /帮您改/u,
  /帮你改/u,
  /已经帮你(?:把[^，。！？]{0,12})?(?:改|取消|退|更新|修改|办)/u,
  /已帮您(?:把[^，。！？]{0,12})?(?:改|取消|退|更新|修改|办)/u,
  /已经取消了/u,
  /已经改好了/u,
  /办好了/u,
  /改好了/u,
];

/** 检测 dsh 在零工具调用时是否给出了未落地的待查/已办口头承诺。 */
export function looksLikeUnbackedPromise(speech: string, toolCount: number): boolean {
  if (toolCount > 0) return false;
  const text = speech.trim();
  if (text === '') return false;
  if (PROMISE_QUESTION_MARKERS.some((marker) => text.includes(marker))) return false;
  return UNBACKED_PROMISE_PATTERNS.some((pattern) => pattern.test(text));
}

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

/** 剥离可选情绪标签和 `[原意: …]` 后是否还剩可朗读正文。 */
function hasSubstantivePrefix(prefix: string): boolean {
  return cleanForSpeech(splitLeadingSpeechHeader(prefix).body) !== '';
}

/**
 * 拆掉开头的情绪标签与 `[原意: …]`（两者顺序都可能），保留原样的头。
 *
 * 头必须原样拼回正文：`[原意: …]` 由上游抽 `canonicalUser`，情绪标签决定语气；
 * 这里只负责找出「正文从哪开始」。
 */
function splitLeadingSpeechHeader(text: string): {
  readonly header: string;
  readonly body: string;
} {
  let header = '';
  let body = text;
  for (let round = 0; round < 2; round += 1) {
    const emotion = parseEmotion(body);
    if (emotion.rest !== body) {
      const consumed = body.length - emotion.rest.length;
      header += body.slice(0, consumed);
      body = emotion.rest;
      continue;
    }
    const canonical = CANONICAL_USER_TAG.exec(body);
    const matched = canonical?.[0] ?? '';
    if (matched !== '') {
      header += matched;
      body = body.slice(matched.length);
      continue;
    }
    break;
  }
  return { header, body };
}

/**
 * 前文是不是停在悬空系词 / 虚词 / 未完结标点上。
 *
 * 典型：`…新版是。`、`…答案是：`、`…因为，`。这类前缀看起来有正文，其实是
 * 模型被截断后硬补的句号；后面尾随信封里的完整正文才是答案。
 */
const DANGLING_PREFIX_TAIL =
  /(?:是|为|在|有|叫|由|给|的|把|被|和|跟|与|对|向|从|于|让|使|成|做|说|称|即|就|都|也|还|又|而|但|却|所以|因为|如果|虽然|但是|然后|以及|或者|还是)[。！？!?；;：:，,、…—]*$|[：:，,、；;…—]+[。！？!?]?$/u;

function endsWithDanglingPrefix(text: string): boolean {
  const trimmed = text.trimEnd();
  if (trimmed === '') return false;
  return DANGLING_PREFIX_TAIL.test(trimmed);
}

/**
 * 比较尾随信封正文是否扩展了前文的归一（S10.2）：NFKC + 小写 + 去空白与
 * Unicode 标点/符号。只用于包含判断，不用于输出。
 */
function normalizeForSubsumption(text: string): string {
  return text.normalize('NFKC').toLowerCase().replace(/[\s\p{P}\p{S}]/gu, '');
}

/**
 * 尾随信封正文（原始码点与归一后均更长）是否严格扩展了前文。空前文或纯标点差异不算扩展。
 */
function tailSubsumesPrefix(prefixText: string, tailText: string): boolean {
  if ([...tailText].length <= [...prefixText].length) return false;
  const normPrefix = normalizeForSubsumption(prefixText);
  if (normPrefix === '') return false;
  const normTail = normalizeForSubsumption(tailText);
  return [...normTail].length > [...normPrefix].length && normTail.includes(normPrefix);
}

/**
 * 前文头里已有情绪标签时，剥掉尾随信封正文开头（或 `[原意: …]` 之后）重复的那个（如 `[平静]`）。
 *
 * 只剥确实属于情绪表的前导标签：`[笑]` 这类自造标签或普通方括号正文原样保留。
 */
function stripDuplicateLeadingEmotion(header: string, body: string): string {
  if (stripEmotionTags(header) === header) return body;
  const canonical = CANONICAL_USER_TAG.exec(body);
  const canonicalPrefix = canonical?.[0] ?? '';
  let rest = canonicalPrefix !== '' ? body.slice(canonicalPrefix.length) : body;
  for (let round = 0; round < 2; round += 1) {
    const leading = parseEmotion(rest);
    if (leading.rest === rest) break;
    const consumed = rest.slice(0, rest.length - leading.rest.length);
    if (stripEmotionTags(consumed).trim() !== '') break;
    rest = leading.rest;
  }
  return `${canonicalPrefix}${rest}`;
}

/**
 * 统一解析顶层、裸头或尾随附带的 `【TASK_RESULT】` 信封：
 * - 首行是 `【TASK_RESULT】`：严格解析，畸形返回 `invalid`；
 * - 前文已有实质正文、后段另起一行附带 `【TASK_RESULT】`：保留前文正文并彻底剥除尾随信封块，
 *   不提取尾随块路由元信息（避免污染宿主 Phase B 归属），同时防止 UUID 泄漏到语音/账本；
 *   若前文明显被截断（悬空系词/虚词/未完结标点）且尾随正文更长，则采用尾随信封的完整正文，
 *   只保留前文开头的 `[原意: …]` / 情绪头；
 * - 前文仅有 `[原意: …]` / 情绪头、无实质正文：按严格信封解析尾段，合法则拼回前文头与正文，畸形返回 `invalid`；
 * - 没有 `【TASK_RESULT】` 首行的裸 `taskId=/attemptId=/body=` 块：合法则只返回正文；
 *   裸头存在但正文缺失/为空/夹带保留身份行时 fail-closed。
 */
function resolveTaskResultText(
  raw: string,
  opts: { readonly allowEmptyChildId?: boolean } = {},
):
  | { readonly ok: true; readonly content: string; readonly envelope: TaskResultEnvelope | null; readonly rewritten: boolean }
  | { readonly ok: false } {
  const top = parseTaskResultEnvelope(raw, opts);
  if (top !== null) {
    return { ok: true, content: top.body, envelope: top, rewritten: true };
  }
  if (raw.trimStart().startsWith('【TASK_RESULT】')) {
    return { ok: false };
  }
  const trailing = splitTrailingTaskResultBlock(raw);
  if (trailing !== null) {
    const bareBefore = stripBareTaskEnvelopeForSpeech(trailing.before);
    if (!bareBefore.matched && hasBareTaskEnvelopeHeader(trailing.before)) {
      return { ok: false };
    }
    const cleanBefore = bareBefore.matched ? bareBefore.body : trailing.before;
    const tailEnvelope = parseTaskResultEnvelope(trailing.tail, opts);
    if (hasSubstantivePrefix(cleanBefore)) {
      const prefix = splitLeadingSpeechHeader(cleanBefore);
      const prefixText = cleanForSpeech(prefix.body);
      const tailText = tailEnvelope === null ? '' : cleanForSpeech(tailEnvelope.body);
      if (
        tailEnvelope !== null
        && (
          (endsWithDanglingPrefix(prefixText) && [...tailText].length > [...prefixText].length)
          || tailSubsumesPrefix(prefixText, tailText)
        )
      ) {
        return {
          ok: true,
          content: `${prefix.header}${stripDuplicateLeadingEmotion(prefix.header, tailEnvelope.body)}`,
          envelope: null,
          rewritten: true,
        };
      }
      return { ok: true, content: cleanBefore, envelope: null, rewritten: true };
    }
    if (tailEnvelope === null) {
      return { ok: false };
    }
    const prefix = cleanBefore.trim();
    const content = prefix === '' ? tailEnvelope.body : `${prefix}\n${tailEnvelope.body}`;
    return { ok: true, content, envelope: tailEnvelope, rewritten: true };
  }
  const bare = stripBareTaskEnvelopeForSpeech(raw);
  if (bare.matched) {
    return { ok: true, content: bare.body, envelope: null, rewritten: true };
  }
  if (hasBareTaskEnvelopeHeader(raw)) {
    return { ok: false };
  }
  return { ok: true, content: raw, envelope: null, rewritten: false };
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
  readonly asyncKind?: 'job' | 'continuable_subagent';
  /** 本轮观测到的全部宿主侧异步派发目标（含单轮多 subagent 并发扇出）。 */
  readonly asyncDispatches?: readonly AsyncDispatchTarget[];
}

/**
 * 宿主是否真的观测到了本轮异步目标。
 *
 * 只认结构化字段：`asyncTargetId` / `asyncChildId` / `asyncDispatches`。
 * 模型在正文里写 `[ASYNC]` 不算证据 —— 没有这些字段的裸标记必须纠正重试。
 */
function hasObservedAsyncTarget(r: AskResult): boolean {
  return (r.asyncTargetId?.trim() ?? '') !== ''
    || (r.asyncChildId?.trim() ?? '') !== ''
    || (r.asyncDispatches?.length ?? 0) > 0;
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
  /** 统一播报 Outbox；没有账本或 Web 非持久化场景可为 null。 */
  private readonly outbox: AnnouncementOutbox | null;
  private disposed = false;
  /** ADR-0005 续作：显式 resume + 串行 ask，accepted 只认结构化宿主回执。 */
  private readonly continuation: SubagentContinuationAdapter;

  constructor(
    session: DshSession,
    log: (line: string) => void = () => {},
    outbox: AnnouncementOutbox | null = null,
  ) {
    this.session = session;
    this.log = log;
    // ⚠️ 不能写成构造函数参数属性：Node 22 的类型擦除不支持，tsc 通过、跑起来
    // 直接 ERR_UNSUPPORTED_TYPESCRIPT_SYNTAX（`dialog-fsm.ts` 里也记过这条）。
    this.outbox = outbox;
    this.continuation = new SubagentContinuationAdapter(this.session);

    // 后台作业结算后 dsh 会自己开一轮；把那轮文本清洗成可朗读的句子交出去。
    // 主证据之外还带同轮全部宿主证据（多个 job、进度→终局），必须整批透传。
    this.session.onAnnounce = (
      text: string,
      evidence?: AnnounceEvidence,
      evidences?: readonly AnnounceEvidence[],
    ) => {
      // S24.3：关闭之后到达的回调不再进入任何出口或离线队列；只记身份。
      if (this.disposed) {
        const dropped = parseTaskResultEnvelope(text);
        if (dropped !== null) {
          this.log(`  后台    已关闭，丢弃任务回调 ${dropped.taskId}:${dropped.attemptId}`);
        }
        return;
      }
      // ADR-0005：child 必须回多行信封。信封只用于路由，正文才可播；
      // 标记在但形状不合法时整条丢弃，绝不把 taskId/attemptId 念给用户；
      // 模型在前文已写出实质结论、文末另起一行附带信封块时，只留前文结论并剥除尾随信封。
      const resolved = resolveTaskResultText(text, { allowEmptyChildId: false });
      if (!resolved.ok) {
        this.log('  后台    任务结果信封不合法，丢弃');
        return;
      }
      const envelope = resolved.envelope;
      const content = resolved.content;
      // 后台汇报也可能带情绪标签，同样处理
      const leading = parseEmotion(content);
      let emotion: string | undefined = leading.emotion;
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
      // 宿主证据只从事件外壳取；信封里的 childId 是 child 自报字段，不能拿来冒充 target。
      const hostMeta = {
        ...(evidence === undefined ? {} : { targetId: evidence.targetId }),
        ...(evidence?.sourceKind === undefined ? {} : { sourceKind: evidence.sourceKind }),
        ...(evidence?.noticeId === undefined ? {} : { noticeId: evidence.noticeId }),
        ...(evidence?.isProgress === undefined ? {} : { isProgress: evidence.isProgress }),
        ...(evidence?.status === undefined ? {} : { status: evidence.status }),
        ...(evidences === undefined ? {} : { evidences }),
      };
      const meta: AnnounceMeta | undefined = envelope === null
        ? (evidence === undefined && evidences === undefined ? undefined : hostMeta)
        : {
            taskId: envelope.taskId,
            attemptId: envelope.attemptId,
            childId: envelope.childId,
            ...hostMeta,
          };
      if (this.announcer === null) {
        // S14.2：进度不是终局。没有播报出口时也不得把中继进度塞进补播 Outbox，
        // 否则重连后会被当成任务结论念给用户；只留审计。
        if (
          evidence?.isProgress === true
          || (evidences !== undefined
            && evidences.length > 0
            && evidences.every((item) => item.isProgress === true))
        ) {
          this.log(
            `  后台    离线进度通知仅审计 ${evidence?.targetId ?? '无目标'}（不入补播 Outbox）`,
          );
          return;
        }
        if (envelope !== null) {
          // 带账本信封的回调由账本负责持久化；没有播报出口时只记身份，
          // 不再维护任何私藏暂存队列。
          this.log(
            `  后台    有账本信封但没有播报出口 → 只记身份 ${envelope.taskId}:${envelope.attemptId}`,
          );
          return;
        }
        // 非账本普通通知：没有连接就交给统一 Outbox，等下次连上补播。
        const outbox = this.outbox;
        if (outbox === null) {
          this.log('  后台    没有连接且没有 Outbox，普通通知仅审计');
          return;
        }
        try {
          const noticeId = evidence?.noticeId;
          outbox.enqueue({
            sourceRefs: [],
            payload: { speech, ...(emotion === undefined ? {} : { emotion }) },
            // 宿主通知 UUID 就是幂等键：同一通知重放不能补播两遍。
            ...(noticeId === undefined || noticeId.trim() === ''
              ? {}
              : { idempotencyKey: noticeId }),
          });
          this.log('  后台    没有连接，存入待补播 Outbox');
        } catch (error) {
          this.log(`  后台    没有连接，Outbox 入队失败：${(error as Error).message}`);
        }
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
   * 断连期间的非账本通知由统一 Outbox 保留，重连后直接补播；这里不再暂存。
   */
  setAnnouncer(cb: AgentAnnouncer | null): void {
    this.announcer = this.disposed ? null : cb;
  }

  /** 注册宿主原生结算事件钩子（S16.1）。关闭之后注册不生效。 */
  setNativeSettledHandler(cb: ((event: HostSettledEvent) => void) | null): void {
    this.session.onNativeSettled = this.disposed ? null : cb;
  }

  /** 注册宿主原生取消事件钩子。关闭之后注册不生效。 */
  setNativeCancelledHandler(cb: ((event: HostCancelledEvent) => void) | null): void {
    this.session.onNativeCancelled = this.disposed ? null : cb;
  }

  /** 注册宿主活跃子代理进度事件钩子。关闭之后注册不生效。 */
  setNativeProgressHandler(cb: ((event: HostProgressEvent) => void) | null): void {
    this.session.onNativeProgress = this.disposed ? null : cb;
  }

  /** 关闭后到达的回调不再进入任何出口；持久条目已在账本 Outbox 中。 */
  dispose(): void {
    if (this.disposed) return;
    this.disposed = true;
    this.announcer = null;
    this.session.onNativeSettled = null;
    this.session.onNativeCancelled = null;
    this.session.onNativeProgress = null;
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

  /** 按目标子集定向取消指定主轮、子代理或后台作业，不误杀兄弟任务。 */
  cancelTargets(targets: CancelTargetsInput): void {
    this.session.cancelTargets(targets);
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
    // S6.3：无工具且无后台目标的裸 `[ASYNC]` 自动纠正一次。最多两轮：
    // attempt 0 首答，attempt 1 纠正重答；第二次无论结果如何都不再重试。
    const correctionPrompt = `${context}（系统纠正：你上一轮没有调用任何工具或 subagent，`
      + '却输出了 [ASYNC]，后台实际上没有开始执行。现在必须立刻调用 subagent 或所需工具去办，'
      + '在拿到后台 ID 之后再回复 [ASYNC]；如果不需要后台任务，就直接给出具体答复，'
      + `不要再输出 [ASYNC]。）\n哥刚才说：\n${asrText}`;
    let r = await this.session.ask(prompt, image, turn);
    for (let attempt = 0; attempt < 2; attempt += 1) {
      // S2：同步回复也可能是顶层或尾随的任务结果信封（带 UUID 头）。必须先拆信封再清洗，
      // 否则 `taskId=` / `attemptId=` 会被当正文念出去、污染 summary 与账本。
      // 标记在但形状不合法 → fail-closed，绝不把畸形头泄漏到 speech / text。
      const resolved = resolveTaskResultText(r.text, { allowEmptyChildId: true });
      if (!resolved.ok) {
        this.log('  dsh     任务结果信封不合法，拒绝输出');
        throw this.attachObservedAsyncTargets(new Error('任务结果信封不合法'), r);
      }
      const envelope = resolved.envelope;
      const content = resolved.content;
      const textRewritten = resolved.rewritten;
      // 情绪标签在最开头；剥掉它，剩下的才是要念的话
      const leading = parseEmotion(content);
      let emotion = leading.emotion;
      const rest = leading.rest;
      const receipts = r.toolReceipts ?? [];
      const toolsSummary = `tools=${receipts.length}${receipts.length > 0 ? `[${receipts.map((t) => t.name).join(',')}]` : ''}`;
      // S12.1：`[原意: …]` 可能单独挡在 `[ASYNC]` 前面（`[原意: …]\n\n[ASYNC]`），
      // 也可能排在情绪标签之前或之后。**判异步之前就要把两种头都剥掉**，否则
      // `[原意: …]\n\n[ASYNC]` 会漏过裸异步判定，被 `cleanForSpeech` 啃成 `ASYNC]` 念出去。
      const canonical = CANONICAL_USER_TAG.exec(rest);
      const canonicalPrefix = canonical !== null ? (canonical[0] ?? '') : '';
      let body = canonicalPrefix !== '' ? rest.slice(canonicalPrefix.length) : rest;
      // 约定先写身份后写语气：剥掉身份行后再读一次开头的标签，否则情绪会丢成 `calm`。
      if (canonicalPrefix !== '') {
        const tagged = parseEmotion(body);
        if (tagged.rest !== body) {
          emotion = tagged.emotion;
          body = tagged.rest;
        }
      }
      // dsh 已把这一轮异步移交后台：不要当失败，也不要有声 —— 结果稍后从播报口回流。
      // 合法任务结果信封不是异步移交标记，即使正文恰好含 `[ASYNC]` 也按同步结果处理。
      if (envelope === null && ASYNC_HANDOFF_TAG.test(body.trim())) {
        const observedTarget = hasObservedAsyncTarget(r);
        if (attempt === 0 && receipts.length === 0 && !observedTarget && r.detached !== true) {
          // S6.3a/b：首轮裸 [ASYNC] 不直接当成功移交，追加恰好一次纠正调用。
          this.log('  dsh     收到无工具且无后台目标的裸 [ASYNC]，自动纠正重试一次');
          r = await this.session.ask(correctionPrompt, undefined, turn);
          continue;
        }
        if (receipts.length === 0 && !observedTarget && r.detached !== true) {
          // S6.3c：纠正轮仍是无工具无目标的裸 [ASYNC] → fail-closed，静默结束。
          this.log('  dsh     纠正后仍是无工具裸 [ASYNC]，本轮静默结束');
          return {
            ...r,
            text: '',
            speech: '',
            emotion,
            path: 'dsh',
            toolReceipts: receipts,
            asyncDispatched: true,
          };
        }
        this.log(`  dsh     异步移交后台，本轮主对话结束  ${toolsSummary}`);
        // 旧版 DshSession 可能只给 `[ASYNC]`；新版若已从 host 事件带出目标身份，
        // 这里必须原样透传，后续才能先 bind handoff 再接收 child 回调。
        const asyncMeta = r as AskResult & {
          readonly asyncTargetId?: string;
          readonly asyncChildId?: string;
          readonly asyncParentSessionId?: string;
          readonly asyncKind?: 'job' | 'continuable_subagent';
          readonly asyncDispatches?: readonly AsyncDispatchTarget[];
        };
        return {
          ...r,
          text: '',
          speech: '',
          emotion,
          path: 'dsh',
          toolReceipts: receipts,
          asyncDispatched: true,
          ...(asyncMeta.asyncDispatches === undefined || asyncMeta.asyncDispatches.length === 0
            ? {}
            : { asyncDispatches: asyncMeta.asyncDispatches }),
          ...(asyncMeta.asyncTargetId === undefined ? {} : { asyncTargetId: asyncMeta.asyncTargetId }),
          ...(asyncMeta.asyncChildId === undefined ? {} : { asyncChildId: asyncMeta.asyncChildId }),
          ...(asyncMeta.asyncParentSessionId === undefined
            ? {}
            : { asyncParentSessionId: asyncMeta.asyncParentSessionId }),
          ...(asyncMeta.asyncKind === undefined ? {} : { asyncKind: asyncMeta.asyncKind }),
        };
      }
      // 与 `onAnnounce` 同口径：可选的 `[原意: …]` 首行原样保留给上游抽
      // `canonicalUser`（`cleanForSpeech` 会啃掉左括号），标签后的正文才清洗。
      const speech = cleanForSpeech(body);
      if (!speech) {
        // 放手的那一轮：这一轮已经作废，空答复不是失败 —— 真正的答案之后从播报口出来
        if (r.detached === true) {
          this.log('  dsh     已放手（用户走了），答案之后从播报口出');
          return {
            ...r,
            ...(textRewritten ? { text: content } : {}),
            speech: '',
            emotion,
            path: 'dsh',
          };
        }
        throw this.attachObservedAsyncTargets(new Error('清洗后没有可朗读的内容'), r);
      }
      const out = canonicalPrefix !== '' ? `${canonicalPrefix.trimEnd()}\n${speech}` : speech;
      const usage = r.usage;
      this.log(
        `  dsh     ${(r.durationMs / 1000).toFixed(2)} s  `
        + `${r.resumed ? '续会话' : '新会话'}  `
        + `情绪=${emotion}  `
        + `tokens=${usage?.inputTokens ?? '?'}/${usage?.outputTokens ?? '?'}`
        + ` cache=${usage?.cacheReadTokens ?? 0}`
        // 上下文规模：压缩阈值（12.5 万）看的是这条，累加的 input 看不出问题
        + ` ctx=${usage?.contextTokens ?? '?'}`
        + this.compactionHint(usage?.contextTokens)
        + ` ${toolsSummary}`,
      );
      if (looksLikeUnbackedPromise(speech, receipts.length)) {
        this.log('  dsh     ⚠ 空工具口头承诺（toolCalls=0，回复含待查/已办表述）');
      }
      return {
        ...r,
        // 信封只用于路由：对外 `text` 也不得带 UUID 头，否则上游会把它当正文。
        ...(textRewritten ? { text: content } : {}),
        speech: out,
        emotion,
        path: 'dsh',
        toolReceipts: receipts,
      };
    }
    // 两轮都已走完：attempt 1 的每个分支都会 return 或抛错，这里只是类型兜底。
    throw new Error('无工具裸 [ASYNC] 纠正轮未产出结果');
  }

  /** 把本轮已观测到的异步宿主目标附到异常上，便于中止路径定向收尾已派发子代理/作业。 */
  private attachObservedAsyncTargets(error: Error, r: AskResult): Error {
    const asyncMeta = r as AskResult & {
      readonly asyncTargetId?: string;
      readonly asyncChildId?: string;
      readonly asyncParentSessionId?: string;
      readonly asyncKind?: 'job' | 'continuable_subagent';
      readonly asyncDispatches?: readonly AsyncDispatchTarget[];
    };
    const asyncDispatches = asyncMeta.asyncDispatches;
    const asyncTargetId = (asyncMeta.asyncTargetId ?? '').trim();
    const asyncChildId = (asyncMeta.asyncChildId ?? '').trim();
    if ((asyncDispatches?.length ?? 0) === 0 && asyncTargetId === '' && asyncChildId === '') {
      return error;
    }
    return Object.assign(error, {
      ...(asyncDispatches === undefined || asyncDispatches.length === 0 ? {} : { asyncDispatches }),
      ...(asyncTargetId === '' ? {} : { asyncTargetId }),
      ...(asyncChildId === '' ? {} : { asyncChildId }),
      ...(asyncMeta.asyncParentSessionId === undefined || asyncMeta.asyncParentSessionId === ''
        ? {}
        : { asyncParentSessionId: asyncMeta.asyncParentSessionId }),
      ...(asyncMeta.asyncKind === undefined ? {} : { asyncKind: asyncMeta.asyncKind }),
    });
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
