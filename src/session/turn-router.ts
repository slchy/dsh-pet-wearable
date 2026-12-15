/**
 * 主会话轮次机。16 个轮次槽都在这里。
 *
 * 命令进来，效果出去。不持有 `DshSession`，不碰进程，不调用播报回调。
 *
 * 轮次状态只住在 {@link TurnRouterState} 里，所有改变都经
 * `transition(state, event)`（S21）。本类只保留非状态缓冲：文本、用量、等待者、
 * 本轮回执/宿主事实集合、结算候选与自发轮 FSM。
 *
 * INV-8（这一层守得住的部分）：
 * 1. 子会话事件过不了 `openSessionId`（{@link isMainSession}）。
 * 2. `finally` 只回到 `idle` 或 `detached_running`（{@link TurnRouter.finishForeground}）。
 * 3. 过期票据的 `detachTurn` / `cancelTurn` 是空操作。
 * 4. 旧自发轮迟到的 `turn/start` 和残余消息被吞尾吃掉。
 * 5. 不带 `turn` 的宿主事实 / 播报来源只在当前 SDK 代次的 turn/start→turn/end
 *    窗口内归属；窗口外（含上一轮 turn/end 到本轮 turn/start 之间）一律丢弃。
 *    例外：`job/settled` 不参与本轮 AskResult，只作为之后 `tool-jobs` 完成通知的
 *    候选（同一 SDK 代次 + owner），并把这次有效结算作为宿主原生终局事件返回，
 *    可在空闲期到达。
 * 6. 前台轮自己的 `turn/end` 到达后进入 `ended`：之后到达的 tool 回执与宿主事实
 *    不再进入这一轮的 AskResult（R3-H4/S21.9）。
 *
 * 旧 `procGen` 不碰新进程是传输层的事，不在这台机器里。
 */
import {
  endsWithDanglingPrefix,
  hasSubstantivePrefix,
  normalizeForSubsumption,
  splitLeadingControlTags,
  stripDuplicateLeadingEmotion,
  tailSubsumesPrefix,
} from '../control-tags.ts';
import type { TurnTicket } from '../dialog-fsm.ts';
import { cleanForSpeech, EMOTION_LABELS } from '../emotion.ts';
import { extractBackgroundJobIdsFromNotice } from '../host-notice-parser.ts';
import { SpontaneousTurn } from '../spontaneous.ts';
import type { SessionToolReceipt } from '../subagent-continuation.ts';
import {
  hasBareTaskEnvelopeHeader,
  parseTaskResultEnvelope,
  splitTrailingTaskResultBlock,
  stripBareTaskEnvelopeForSpeech,
  type TaskResultEnvelope,
} from '../task-envelope.ts';
import {
  DshError,
  normalizeDispatchLabel,
  type AnnounceEvidence,
  type AsyncDispatchTarget,
  type CancelDecision,
  type DshTurnPhase,
  type HostCancelledEvent,
  type HostSettledEvent,
  type HostSettledStatus,
  type SessionSubagentFinishedFrame,
  type SessionSubagentStartedFrame,
  type StructuredReportItem,
  type TurnEffect,
} from './types.ts';
import {
  foregroundAccepts,
  initialTurnState,
  legacyTurnView,
  phaseOf,
  transition,
  type ForegroundState,
  type TurnEvent,
  type TurnRouterState,
} from './turn-state.ts';
import { foldStepUsage, type TokenUsage } from './usage.ts';

/** 本轮观察到的 tool/call；result 在 {@link TurnRouter.readToolReceipts} 里按 callId 配。 */
interface ToolCallObservation {
  readonly callId?: string;
  readonly name: string;
  readonly targetId?: string;
}

/**
 * 本轮观察到的 tool/result，只从结构化字段取 accepted / isError / targetId。
 *
 * 真实宿主的 data 是 `{turn, step, message: ToolResultMessage, error?}`：
 * callId 在 `message.toolCallId`、错误态在 `message.isError` 或顶层 `error`。
 * 顶层的 callId / accepted / targetId 只保留旧 fixture 兼容。
 */
interface ToolResultObservation {
  readonly callId?: string;
  readonly targetId?: string;
  readonly accepted?: boolean;
  readonly isError?: boolean;
}

/** 配好对的 call/result。`targetConflict` 只在两侧都给了目标且不同时为真。 */
interface PairedToolObservation {
  readonly call: ToolCallObservation;
  readonly result?: ToolResultObservation;
  readonly targetId?: string;
  readonly targetConflict: boolean;
}

/** 严格校验后的 `voice_report` 载荷；空字段在这里已被省略。 */
interface StructuredVoiceReport {
  readonly items: string[];
  /** 与本轮 `items` 一一对应的结构化条目；旧 `items` 载荷也映射成无来源的条目。 */
  readonly reportItems: StructuredReportItem[];
  readonly emotion?: string;
  readonly canonicalUser?: string;
  readonly needsConfirm?: string;
}

/** 本会话收到、尚未被 `tool-jobs` 完成通知消费的 `job/settled` 候选。 */
interface SettledJobCandidate {
  readonly jobId: string;
  /** 结算事件里的 owner；绑定通知时必须仍是当前主会话。 */
  readonly owner: string;
  /** 到达时的 SDK 代次；`null` = 调用方没给（单测直连轮次机）。 */
  readonly generation: number | null;
  /** 宿主原生结算给出的执行终态，透传进完成通知的 `AnnounceEvidence.status`。 */
  readonly status: HostSettledStatus;
  /** 结算附带的失败原因 / 最后消息；没有就不写。 */
  readonly detail?: string;
}

/**
 * 事件自带的轮号。没有数字轮号（含 `turn: undefined` 被 JSON 丢掉）返回 null。
 *
 * tool/call、tool/result 拿 null 就是不可判定，直接丢（R2 S14.3）；真实宿主的
 * `job/registered` / `subagent/catalog` / `user/message` 本来就不带 turn，改按
 * {@link TurnRouter.windowCovers} 的到达窗口归属。
 */
function eventTurn(data: Record<string, unknown> | undefined): number | null {
  const value = data?.['turn'];
  return typeof value === 'number' && Number.isFinite(value) ? value : null;
}

function stringField(
  data: Record<string, unknown> | undefined,
  key: string,
): string | undefined {
  const value = data?.[key];
  return typeof value === 'string' && value !== '' ? value : undefined;
}

/**
 * `job/settled.status` 的执行终态归一（S16.1）。
 *
 * 宿主对失败的写法不止一种（`failed` / `error` / `timed_out`）；其余有效结算
 * （含缺失或未知字符串）都按 `completed` 处理。取消/杀进程已在调用方过滤。
 */
function normalizeJobSettledStatus(raw: string | undefined): HostSettledStatus {
  return raw === 'failed' || raw === 'error' || raw === 'timed_out' ? 'failed' : 'completed';
}

function booleanField(
  data: Record<string, unknown> | undefined,
  key: string,
): boolean | undefined {
  const value = data?.[key];
  return typeof value === 'boolean' ? value : undefined;
}

function recordField(
  data: Record<string, unknown> | undefined,
  key: string,
): Record<string, unknown> | undefined {
  const value = data?.[key];
  if (value === null || typeof value !== 'object' || Array.isArray(value)) return undefined;
  return value as Record<string, unknown>;
}

function errorCodeField(value: unknown): string | number | undefined {
  if (typeof value === 'string') return value.trim() === '' ? undefined : value;
  if (typeof value === 'number' && Number.isFinite(value)) return value;
  return undefined;
}

function errorStatusField(value: unknown): number | undefined {
  return typeof value === 'number' && Number.isFinite(value) ? value : undefined;
}

/** `voice_report.emotion` 的唯一合法枚举：与 `EMOTION_LABELS` 的值集合同源。 */
const EMOTION_LABEL_VALUES = new Set<string>(Object.values(EMOTION_LABELS));

/** 宿主合法目标登记表容量；满时淘汰最旧一条，避免长会话无界增长。 */
const OBSERVED_HOST_TARGET_LIMIT = 512;

function isStringArray(value: unknown): value is string[] {
  return Array.isArray(value) && value.every((entry) => typeof entry === 'string');
}

/**
 * 严格校验 `voice_report` 载荷；任一字段不合法都返回 null。
 *
 * 带 `entries` 时：每项只允许 `speech` / `source_ids`，严格 fail-closed；
 * `speech` 去空白后保留非空项，`source_ids` 去空白、保序去重后仅在非空时保留。
 * 不带 `entries` 时保持旧 `items: string[]` 语义，同时把每条映射成无来源的结构化条目。
 */
function parseVoiceReport(value: Record<string, unknown>): StructuredVoiceReport | null {
  if (value['ok'] !== true) return null;

  const rawEntries = value['entries'];
  let reportItems: StructuredReportItem[];
  if (rawEntries !== undefined) {
    // 显式 null 不再是「没有 entries」：必须严格是数组，否则整份载荷 fail-closed。
    if (!Array.isArray(rawEntries)) return null;
    // entries 与旧 items 同时出现时，items 也必须是全字符串数组；但它不参与正文渲染。
    const rawItems = value['items'];
    if (rawItems !== undefined && !isStringArray(rawItems)) return null;
    reportItems = [];
    for (const rawEntry of rawEntries) {
      if (rawEntry === null || typeof rawEntry !== 'object' || Array.isArray(rawEntry)) return null;
      const entry = rawEntry as Record<string, unknown>;
      if (Object.keys(entry).some((key) => key !== 'speech' && key !== 'source_ids')) return null;
      const rawSpeech = entry['speech'];
      if (typeof rawSpeech !== 'string') return null;
      const speech = rawSpeech.trim();
      let targetIds: string[] | undefined;
      const rawSourceIds = entry['source_ids'];
      if (rawSourceIds !== undefined) {
        if (!isStringArray(rawSourceIds)) return null;
        const ids: string[] = [];
        for (const rawId of rawSourceIds) {
          const id = rawId.trim();
          if (id !== '' && !ids.includes(id)) ids.push(id);
        }
        if (ids.length > 0) targetIds = ids;
      }
      if (speech === '') continue;
      reportItems.push({
        speech,
        ...(targetIds === undefined ? {} : { targetIds }),
      });
    }
    if (reportItems.length === 0) return null;
  } else {
    const rawItems = value['items'];
    if (!Array.isArray(rawItems)) return null;
    const items: string[] = [];
    for (const entry of rawItems) {
      if (typeof entry !== 'string') return null;
      const trimmed = entry.trim();
      if (trimmed !== '') items.push(trimmed);
    }
    if (items.length === 0) return null;
    reportItems = items.map((speech) => ({ speech }));
  }
  const items = reportItems.map((item) => item.speech);

  const rawEmotion = value['emotion'];
  let emotion: string | undefined;
  if (rawEmotion !== undefined && rawEmotion !== null) {
    if (typeof rawEmotion !== 'string') return null;
    const trimmed = rawEmotion.trim();
    if (trimmed !== '') {
      if (!EMOTION_LABEL_VALUES.has(trimmed)) return null;
      emotion = trimmed;
    }
  }

  const rawCanonical = value['canonical_user'];
  let canonicalUser: string | undefined;
  if (rawCanonical !== undefined && rawCanonical !== null) {
    if (typeof rawCanonical !== 'string') return null;
    const normalized = rawCanonical.replace(/[\r\n]+/gu, ' ').trim();
    if (normalized !== '') canonicalUser = normalized;
  }

  const rawConfirm = value['needs_confirm'];
  let needsConfirm: string | undefined;
  if (rawConfirm !== undefined && rawConfirm !== null) {
    if (typeof rawConfirm !== 'string') return null;
    const trimmed = rawConfirm.trim();
    if (trimmed !== '') needsConfirm = trimmed;
  }

  return {
    items,
    reportItems,
    ...(emotion === undefined ? {} : { emotion }),
    ...(canonicalUser === undefined ? {} : { canonicalUser }),
    ...(needsConfirm === undefined ? {} : { needsConfirm }),
  };
}

/** 结构化汇报的规范渲染；`needs_confirm` 已在正文里时不重复追加。 */
function renderVoiceReport(report: StructuredVoiceReport): string {
  const emotion = report.emotion === undefined ? '' : `[${report.emotion}]`;
  const canonical = report.canonicalUser === undefined
    ? ''
    : `[原意: ${report.canonicalUser}]\n`;
  const body = `${emotion}${canonical}${report.items.join('\n')}`;
  return report.needsConfirm !== undefined && !body.includes(report.needsConfirm)
    ? `${body}\n${report.needsConfirm}`
    : body;
}

/**
 * 按本会话 `subagent/catalog` 登记的重名表把名称解析为唯一 `childId`。
 *
 * 仅当该名称恰好对应一个 `childId` 时返回；未登记或重名（`size > 1`）返回
 * `undefined`，由调用方 fail-closed 丢弃，绝不猜最新一个。
 */
function resolveUniqueSubagentId(
  name: string,
  subagentNameToIds: ReadonlyMap<string, ReadonlySet<string>>,
): string | undefined {
  const ids = subagentNameToIds.get(name);
  if (ids === undefined || ids.size !== 1) return undefined;
  const only = ids.values().next();
  return only.done === true ? undefined : only.value;
}

/**
 * 结构化汇报的来源只保留宿主登记过的目标；过滤为空时省略 `targetIds`。
 *
 * 每条 `source_ids` 先 trim：直接命中 `allowedTargets` 就保留（规范 ID 优先）；
 * 否则按本会话 `subagent/catalog` 的唯一 `name → childId` 别名归一后再命中，
 * 重名（歧义）或未命中一律丢弃（fail-closed，不做模糊匹配），并保序去重。
 */
function filterReportItems(
  items: readonly StructuredReportItem[],
  allowedTargets: ReadonlySet<string>,
  subagentNameToIds: ReadonlyMap<string, ReadonlySet<string>>,
): StructuredReportItem[] {
  return items.map((item) => {
    const targetIds: string[] = [];
    for (const rawId of item.targetIds ?? []) {
      const id = rawId.trim();
      if (id === '') continue;
      const resolved = allowedTargets.has(id)
        ? id
        : resolveUniqueSubagentId(id, subagentNameToIds);
      if (
        resolved === undefined
        || !allowedTargets.has(resolved)
        || targetIds.includes(resolved)
      ) {
        continue;
      }
      targetIds.push(resolved);
    }
    return targetIds.length === 0
      ? { speech: item.speech }
      : { speech: item.speech, targetIds };
  });
}

/**
 * 把宿主错误 payload 归一成 {@link TurnErrorInfo}。
 *
 * 支持 `{ message, code, status }` 对象、裸字符串，以及 `reason.message` 兜底；
 * 没有可用 message 时返回 null，绝不把 `[object Object]` 当正文。
 */
function parseTurnError(value: unknown, fallbackMessage?: unknown): TurnErrorInfo | null {
  if (typeof value === 'string') {
    const message = value.trim();
    return message === '' ? null : { message };
  }
  if (value === null || typeof value !== 'object' || Array.isArray(value)) {
    const fallback = typeof fallbackMessage === 'string' ? fallbackMessage.trim() : '';
    return fallback === '' ? null : { message: fallback };
  }
  const record = value as Record<string, unknown>;
  const rawMessage = record['message'];
  const message = typeof rawMessage === 'string' && rawMessage.trim() !== ''
    ? rawMessage.trim()
    : typeof fallbackMessage === 'string' && fallbackMessage.trim() !== ''
      ? fallbackMessage.trim()
      : '';
  if (message === '') return null;
  const code = errorCodeField(record['code']);
  const remoteCode = errorCodeField(record['remoteCode']) ?? code;
  const status = errorStatusField(record['status']);
  return {
    message,
    ...(code === undefined ? {} : { code }),
    ...(remoteCode === undefined ? {} : { remoteCode }),
    ...(status === undefined ? {} : { status }),
  };
}

/** `turn/end.data.reason = { kind: 'error', error | message }` → 错误信息。 */
function turnErrorFromReason(
  data: Record<string, unknown> | undefined,
): TurnErrorInfo | null {
  const reason = recordField(data, 'reason');
  if (reason === undefined || reason['kind'] !== 'error') return null;
  return parseTurnError(reason['error'] ?? reason['message'], reason['message']);
}

/** `session.status` 直接携带的 `reason` / `error` → 错误信息。 */
function turnErrorFromStatusPayload(payload: {
  readonly reason?: unknown;
  readonly error?: unknown;
} | undefined): TurnErrorInfo | null {
  if (payload === undefined) return null;
  const reason = payload.reason;
  if (reason !== null && typeof reason === 'object' && !Array.isArray(reason)) {
    const record = reason as Record<string, unknown>;
    if (record['kind'] === 'error') {
      return parseTurnError(record['error'] ?? record['message'], record['message']);
    }
  }
  return payload.error === undefined ? null : parseTurnError(payload.error);
}

/** 宿主 `subagent-settled` 通知摘要里的中止措辞（短状态行，允许省略主语）。 */
const CANCELLED_SUBAGENT_SUMMARY =
  /\b(?:(?:was\s+)?stopped\s+before\s+it\s+finished|was\s+(?:interrupted|cancelled|canceled|aborted))\b/iu;

/** 宿主 `subagent-settled` 通知正文里的中止措辞（自由正文须锚定执行体，避免把业务对象取消误判为子代理中止）。 */
const CANCELLED_SUBAGENT_CONTENT =
  /\b(?:was\s+)?stopped\s+before\s+it\s+finished\b|\b(?:subagent|agent|child|session|task)\b[^.\n]{0,40}\bwas\s+(?:interrupted|cancelled|canceled|aborted)\b/iu;

/** 通知正文：字符串或 `{ type: 'text', text }` 数组块。 */
function noticeTexts(value: unknown): string[] {
  if (typeof value === 'string') return [value];
  if (!Array.isArray(value)) return [];
  const texts: string[] = [];
  for (const block of value) {
    if (block === null || typeof block !== 'object') continue;
    const record = block as Record<string, unknown>;
    if (record['type'] === 'text' && typeof record['text'] === 'string') {
      texts.push(record['text']);
    }
  }
  return texts;
}

/**
 * 这条 `user/message` 是不是「子代理被宿主中止」的通知。
 *
 * 只认宿主给的摘要/正文措辞，不从 child 自报字段或任务名猜。取消通知不能被
 * `observeAnnouncementSource` 当成完成证据播出去，否则用户会听到一条中止当结论。
 */
function isCancelledSubagentNotice(data: Record<string, unknown> | undefined): boolean {
  if (data === undefined) return false;
  const source = recordField(data, 'source');
  const summary = stringField(source, 'summary');
  if (summary !== undefined && CANCELLED_SUBAGENT_SUMMARY.test(summary)) return true;
  return noticeTexts(data['content']).some((text) => CANCELLED_SUBAGENT_CONTENT.test(text));
}

/**
 * `tool/call` 的参数在 `arguments` / `args` / `input` 里，且可能是 JSON 字符串。
 * 解析失败一律当空对象 —— 调用方只关心里面有没有目标 id。
 */
function toolArguments(data: Record<string, unknown> | undefined): Record<string, unknown> {
  for (const key of ['arguments', 'args', 'input'] as const) {
    const raw = data?.[key];
    if (typeof raw === 'string') {
      try {
        const parsed: unknown = JSON.parse(raw);
        if (parsed !== null && typeof parsed === 'object' && !Array.isArray(parsed)) {
          return parsed as Record<string, unknown>;
        }
      } catch {
        // 不是 JSON 就当没参数
      }
      continue;
    }
    if (raw !== null && typeof raw === 'object' && !Array.isArray(raw)) {
      return raw as Record<string, unknown>;
    }
  }
  return {};
}

function argumentString(
  args: Record<string, unknown>,
  keys: readonly string[],
): string | undefined {
  for (const key of keys) {
    const value = args[key];
    if (typeof value === 'string' && value.trim() !== '') return value.trim();
  }
  return undefined;
}

/**
 * `send_message` / `interrupt_agent` 的目标子代理 id，只从工具参数这一条宿主证据取。
 *
 * DSH 0.3 的工具参数用 `{ agent }`；同时兼容已有 `agent_id` / `agentId` /
 * `sessionId` / `childId` / `target`。不是合法 JSON 或没有目标字段时没有目标
 * （不拿别的字段猜）。调用方只在入参不是已知规范 ID 时用会话内唯一别名表
 * 把名称归一成真实 `childId`，重名歧义一律丢弃。
 */
const CONTROL_TOOL_TARGET_KEYS = [
  'agent',
  'agent_id',
  'agentId',
  'sessionId',
  'childId',
  'target',
] as const;

/** 本轮控制类工具：目标子代理可用于回执与取消，只有 send_message 构成异步派发。 */
function isControlToolName(name: string): boolean {
  return name === 'send_message' || name === 'interrupt_agent';
}

/** 是否已有可播的实质正文（先剥控制头、再播报前清洗后非空）。 */
function hasSubstantiveText(text: string): boolean {
  return cleanForSpeech(splitLeadingControlTags(text).body) !== '';
}

/**
 * `resolveTaskResultText()` 的成功且带信封分支（见 `src/agent.ts`）。
 *
 * 轮次机不能反向 import `agent.ts`（`agent → session → turn-router` 会成环），
 * 所以这里只复刻它的信封判据：顶层严格信封，或前文只有情绪头/原意头时尾随的合法信封。
 */
function hasResolvedTaskEnvelope(raw: string): boolean {
  if (parseTaskResultEnvelope(raw) !== null) return true;
  if (raw.trimStart().startsWith('【TASK_RESULT】')) return false;
  const trailing = splitTrailingTaskResultBlock(raw);
  if (trailing === null) return false;
  if (hasSubstantivePrefix(trailing.before)) return false;
  return parseTaskResultEnvelope(trailing.tail) !== null;
}

/** 自发多步合并时的前导头：拆分情绪标签与 `[原意: …]`，便于互补合并时不丢任一头。 */
interface SpontaneousStepParts {
  readonly header: string;
  readonly emotionHeader: string;
  readonly canonicalHeader: string;
  readonly body: string;
}

/** 单步自发正文的清洗结果；`invalid` 表示畸形顶层信封 / 裸信封头，必须 fail-closed。 */
type SpontaneousStep =
  | { readonly invalid: true }
  | {
      readonly invalid: false;
      readonly clean: string;
      readonly topLevelEnvelope: TaskResultEnvelope | null;
    };

/** 合并两步的互补前导头：同类型优先保留 `primary`，其缺失时继承 `secondary` 独有的头。 */
function combineSpontaneousHeaders(
  primary: SpontaneousStepParts,
  secondary: SpontaneousStepParts,
): string {
  const emotion = primary.emotionHeader !== '' ? primary.emotionHeader : secondary.emotionHeader;
  const canonical = primary.canonicalHeader !== '' ? primary.canonicalHeader : secondary.canonicalHeader;
  if (primary.emotionHeader !== '' && primary.canonicalHeader !== '') return primary.header;
  if (emotion === '' && canonical === '') return '';
  if (emotion !== '' && canonical === '') return emotion;
  if (emotion === '' && canonical !== '') return canonical;
  return `${emotion}${canonical}`;
}

/** 把合并正文重新封回同一个严格顶层 `【TASK_RESULT】` 信封，确保账本归属不丢。 */
function formatStrictTaskEnvelope(envelope: TaskResultEnvelope, body: string): string {
  return [
    '【TASK_RESULT】',
    `taskId=${envelope.taskId}`,
    `attemptId=${envelope.attemptId}`,
    `childId=${envelope.childId}`,
    `body=${body}`,
  ].join('\n');
}

function sameEnvelopeIdentity(a: TaskResultEnvelope, b: TaskResultEnvelope): boolean {
  return a.taskId === b.taskId && a.attemptId === b.attemptId && a.childId === b.childId;
}

/**
 * 从单步自发正文里提取可朗读正文（S10.1b）：
 * - 顶层 `【TASK_RESULT】` → 与 `VoiceAgent.onAnnounce` 同口径严格解析（`allowEmptyChildId: false`）；
 * - 尾随 `【TASK_RESULT】` → 先对前文做裸信封校验（畸形 fail-closed）；前文有实质正文时
 *   按 S10.2 同口径决定是否用合法信封正文补全，否则只保留前文；前文只有头部时拼回头部与信封正文；
 * - 裸 `taskId=/attemptId=` 头 → 合法取正文，畸形则 fail-closed；
 * - 其它普通正文原样返回。
 */
function extractSpontaneousStep(raw: string): SpontaneousStep {
  const withoutBom = raw.replace(/^\uFEFF/, '');
  if (withoutBom.trimStart().startsWith('【TASK_RESULT】')) {
    const envelope = parseTaskResultEnvelope(raw, { allowEmptyChildId: false });
    return envelope === null
      ? { invalid: true }
      : { invalid: false, clean: envelope.body, topLevelEnvelope: envelope };
  }

  const trailing = splitTrailingTaskResultBlock(raw);
  if (trailing !== null) {
    const bareBefore = stripBareTaskEnvelopeForSpeech(trailing.before);
    if (!bareBefore.matched && hasBareTaskEnvelopeHeader(trailing.before)) {
      return { invalid: true };
    }
    const cleanBefore = bareBefore.matched ? bareBefore.body : trailing.before;
    const tailEnvelope = parseTaskResultEnvelope(trailing.tail, { allowEmptyChildId: false });
    if (hasSubstantivePrefix(cleanBefore)) {
      const prefix = splitLeadingControlTags(cleanBefore);
      if (tailEnvelope !== null) {
        const prefixText = cleanForSpeech(prefix.body);
        const tailText = cleanForSpeech(tailEnvelope.body);
        if (
          (endsWithDanglingPrefix(prefixText) && [...tailText].length > [...prefixText].length)
          || tailSubsumesPrefix(prefixText, tailText)
        ) {
          return {
            invalid: false,
            clean: `${prefix.header}${stripDuplicateLeadingEmotion(prefix.header, tailEnvelope.body)}`,
            topLevelEnvelope: null,
          };
        }
      }
      // 尾随信封不合法 / 更短 / 不包含前文：只留前文，所有尾随块一并剥掉。
      return { invalid: false, clean: cleanBefore, topLevelEnvelope: null };
    }
    if (tailEnvelope === null) return { invalid: true };
    const prefix = cleanBefore.trim();
    return {
      invalid: false,
      clean: prefix === '' ? tailEnvelope.body : `${prefix}\n${tailEnvelope.body}`,
      topLevelEnvelope: null,
    };
  }

  const bare = stripBareTaskEnvelopeForSpeech(raw);
  if (bare.matched) return { invalid: false, clean: bare.body, topLevelEnvelope: null };
  if (hasBareTaskEnvelopeHeader(raw)) return { invalid: true };
  return { invalid: false, clean: raw, topLevelEnvelope: null };
}

/**
 * 自发轮多步 `assistant/message` 合并（S10.1b）。
 *
 * 返回 `null` 表示**保留原 `assistantText`**：首步/第二步畸形、两条不同严格顶层
 * 信封碰撞（绝不剥掉归属头变成无源公告）、或首步已是合法顶层信封且去重保留首步时，
 * 都不得覆盖或丢失原有信封身份。自由文本只做确定性的精确/子串去重。
 */
function mergeSpontaneousAssistantText(prevRaw: string, nextRaw: string): string | null {
  const prev = extractSpontaneousStep(prevRaw);
  // 首步就是畸形信封：保留原始文本，让 VoiceAgent 在播报口继续 fail-closed 丢弃。
  if (prev.invalid) return null;
  const next = extractSpontaneousStep(nextRaw);
  // 畸形第二步不能损坏合法首步：忽略它，保留首步原文。
  if (next.invalid) return null;

  // 严格顶层信封保护：两个不同账本身份的顶层信封绝不能剥掉信封头拼成普通正文，
  // 否则离线 VoiceAgent 会绕过归属校验写入无 sourceRefs 的普通 Outbox。
  const prevEnv = prev.topLevelEnvelope;
  const nextEnv = next.topLevelEnvelope;
  if (prevEnv !== null && nextEnv !== null && !sameEnvelopeIdentity(prevEnv, nextEnv)) {
    return null;
  }
  const strictEnvelope = prevEnv ?? nextEnv;

  const prevParts = splitLeadingControlTags(prev.clean);
  const nextParts = splitLeadingControlTags(next.clean);
  const prevNorm = normalizeForSubsumption(prevParts.body);
  const nextNorm = normalizeForSubsumption(nextParts.body);

  let mergedBody: string;
  // 相同 / 首步已包含第二步：首步若本身是合法顶层信封则原样保留（不丢
  // taskId/attemptId）；否则返回清洗后的首步（尾随信封已剥掉）。
  if (prevNorm !== '' && (nextNorm === prevNorm || prevNorm.includes(nextNorm))) {
    const combinedHeader = combineSpontaneousHeaders(prevParts, nextParts);
    if (prevEnv !== null && combinedHeader === prevParts.header) return null;
    mergedBody = `${combinedHeader}${prevParts.body}`;
  } else if (prevNorm !== '' && nextNorm.includes(prevNorm)) {
    // 第二步是首步的严格扩展：以扩展步头优先，仅补回首步独有的互补头。
    const combinedHeader = combineSpontaneousHeaders(nextParts, prevParts);
    mergedBody = `${combinedHeader}${nextParts.body}`;
  } else {
    // 互补的多步结论：两段都要，第二段只带正文，互补前导头统一收在最前面。
    const combinedHeader = combineSpontaneousHeaders(prevParts, nextParts);
    mergedBody = `${combinedHeader}${prevParts.body}\n${nextParts.body}`;
  }

  if (strictEnvelope !== null) {
    const wrapped = formatStrictTaskEnvelope(strictEnvelope, mergedBody);
    return parseTaskResultEnvelope(wrapped, { allowEmptyChildId: false }) === null
      ? null
      : wrapped;
  }
  return mergedBody;
}

/** 前台“当前这一轮”的轮号：armed 或 ended 且已绑轮，其余 null。 */
function roundTurn(foreground: ForegroundState): number | null {
  return foreground.kind === 'armed' || foreground.kind === 'ended' ? foreground.turn : null;
}

/** 子集取消的目标 id：去首尾空白、丢空串、保序去重。 */
function normalizeCancelIds(ids: readonly string[] | undefined): string[] {
  const result: string[] = [];
  const seen = new Set<string>();
  for (const raw of ids ?? []) {
    const id = raw.trim();
    if (id === '' || seen.has(id)) continue;
    seen.add(id);
    result.push(id);
  }
  return result;
}

export interface DetachedLease {
  readonly turnNo: number | null;
  readonly userText: string;
  text: string;
}

export interface TailSwallow {
  readonly phase: 'awaiting_old_turn_start' | 'awaiting_old_idle';
  readonly turnNo: number | null;
}

export interface StatusOutcome {
  readonly effects: TurnEffect[];
  readonly swallowed: boolean;
  readonly settledIdle: boolean;
}

/** 宿主明确回报的本轮错误（`turn/end.reason` / `session.status` payload）。 */
export interface TurnErrorInfo {
  readonly message: string;
  /** 远端错误码（与 `remoteCode` 同值，兼容两种读法）。 */
  readonly code?: string | number;
  readonly status?: number;
  readonly remoteCode?: string | number;
}

export interface TurnView {
  readonly turnPhase: DshTurnPhase;
  readonly detachedLease: DetachedLease | null;
  readonly tailSwallow: TailSwallow | null;
  readonly assistantText: string;
  readonly activeUserText: string;
  readonly activeTicket: TurnTicket | null;
  readonly spontaneous: SpontaneousTurn;
  readonly firstTokenMs: number | null;
  readonly usage: TokenUsage | null;
  readonly reportItems?: readonly StructuredReportItem[];
}

/**
 * 这条事件是不是当前打开的主会话。
 *
 * 空 id、还没打开、对不上 `openSessionId`，都不是。子会话只能进任务板。
 */
export function isMainSession(sessionId: unknown, openSessionId: string | null): boolean {
  return typeof sessionId === 'string'
    && sessionId !== ''
    && sessionId === openSessionId;
}

export class TurnRouter {
  private assistantText = '';
  /** 本轮宿主明确回报的错误；`askSdk` 在 idle 后优先看它。 */
  private turnError: TurnErrorInfo | null = null;
  private turnStartedAt = 0;
  private firstTokenMs: number | null = null;
  private turnUsage: TokenUsage | null = null;
  private onIdle: (() => void) | null = null;
  private activeUserText = '';
  /** 唯一的轮次状态。所有改变都经 `transition(...)`，这里不另存副本。 */
  private state: TurnRouterState = initialTurnState();
  private readonly spontaneous = new SpontaneousTurn();
  /** 本轮结构化回执的原料；`beginAsk` / `clearTurnState` 各自清空，绝不留到下一轮。 */
  private receiptCalls: ToolCallObservation[] = [];
  private receiptResults: ToolResultObservation[] = [];
  /**
   * 本轮宿主观察到的异步目标。`subagent/catalog` 的 child、`job/registered` 的 job
   * 各自一个集合；`send_message` 的目标不再从 tool/call 直接采信，改由
   * {@link readAsyncDispatches} 从**本轮配对成功的 call/result** 推出。
   * 同类别多个目标是单轮并发扇出；child 与 job 混用仍判归属不明。
   */
  private catalogChildren = new Set<string>();
  private registeredJobs = new Set<string>();
  /**
   * 本轮宿主标签映射（S3-2）：`childId → label` / `jobId → label`。
   * 只在本轮窗口内记录，`beginAsk` / `clearTurnState` 清空，避免跨轮/跨代泄漏。
   */
  private subagentLabels = new Map<string, string>();
  private jobLabels = new Map<string, string>();
  /**
   * 本会话 `subagent/catalog` 登记的 `name → Set<childId>` 别名表（DSH 0.3 工具参数/
   * `source_ids` 可能给名称而不是 UUID）。集合大小为 1 才是唯一可解析别名；
   * 重名（大小 > 1）按歧义 fail-closed 丢弃，绝不覆盖成最新 child。只由宿主事件
   * 写入；`clearTurnState`（`reset()` / stop / 换代）与 `clearActiveTargets` 清空。
   */
  private readonly subagentNameToIds = new Map<string, Set<string>>();
  /** 本会话 `subagent/catalog` 登记过的规范 childId；工具入参命中它时绝不按别名改写。 */
  private readonly knownSubagentIds = new Set<string>();
  /** 当前主会话仍存活的可续作子代理（id → 单调激活序号，用于过滤迟到取消确认）。 */
  private activeSubagents = new Map<string, number>();
  /** 当前主会话仍存活的后台作业（id → 单调激活序号，用于过滤迟到取消确认）。 */
  private activeJobs = new Map<string, number>();
  /**
   * 本轮到达窗口内已观测到终局的目标 id（A-S2.8）。
   *
   * 只收 `subagent.finished` / `job/settled` / `user/message(subagent-settled)`
   * 的有效终局；取消/中止/kill/teardown 不算。`beginAsk` / `clearTurnState` 清空。
   */
  private settledTargetsInTurn = new Set<string>();
  /** 活跃目标单调版本号：防止在途取消 RPC 迟到响应删掉期间重新派发的同 id 目标。 */
  private activeTargetSeq = 0;
  /**
   * 本轮前台已有实质正文后，宿主动作通知被拼在正文之后（S4）。
   * 后续若观测到新的异步派发则复置；`beginAsk` / `clearTurnState` 归零。
   */
  private foregroundNoticeSplicedAfterText = false;
  /** 前台/自发轮已锁存结构化汇报：后续自由文本不得覆盖或拼接。 */
  private foregroundStructuredReport = false;
  /** 放手租约已锁存结构化汇报：后续自由文本不得覆盖租约正文。 */
  private leaseStructuredReport = false;
  /** 本轮 `voice_report` 的 `callId → turn`；无 `meta` 时只认这里登记过的回退。 */
  private readonly voiceReportCalls = new Map<string, number>();
  /**
   * 前台轮 `voice_report` 的**原始**结构化条目：保留到读取/回合结算时再按最新的
   * `observedHostTargets` 与 `subagentNameToIds` 过滤，确保同轮晚到的
   * `subagent/catalog` 仍能正确归因。`finishForeground` 前由 session 取走。
   */
  private foregroundReportItems: StructuredReportItem[] | undefined;
  /** 放手租约轮的原始结构化条目；`turn/end` 结算时再按最新登记表过滤并随 announce 交出。 */
  private leaseReportItems: StructuredReportItem[] | undefined;
  /**
   * 自发轮 `voice_report` 的**原始**结构化条目；发出 announce 时再按本轮终局证据过滤，
   * 避免 `voice_report` 与 `user/message` 的到达次序造成串轮。
   */
  private spontaneousReportItems: StructuredReportItem[] | undefined;
  /**
   * 本会话经宿主事件外壳登记过的合法异步目标（childId / jobId）。
   *
   * 只写宿主事实与匹配成功的 `send_message` 回执，绝不从模型文本或工具参数采信。
   * 容量有界：超过 {@link OBSERVED_HOST_TARGET_LIMIT} 时淘汰最旧一条。
   */
  private readonly observedHostTargets = new Set<string>();
  /**
   * 当前自发轮的**全部**宿主通知证据；`turn/start` / `beginAsk` / 结算后清空。
   * 同一轮可以有多个 job 通知，不能后一条覆盖前一条。
   */
  private announceEvidences: AnnounceEvidence[] = [];
  /**
   * 同一 SDK 代次、本主会话收到且尚未被消费的 `job/settled` 候选。
   *
   * 真实 `tool-jobs` 完成通知按 `source.jobId` 或正文 `background job <jobId>`
   * 绑定候选；**没有 ID 的通知不再回退消费唯一候选**（S17 已彻底删除 F6）。
   * `job/settled` 通常在空闲期到达，不要求落在轮次窗口内；换代、
   * `reset`/`stop`（都走 `clearTurnState`）清空。
   */
  private settledJobs: SettledJobCandidate[] = [];

  /** 观察宿主 `subagent.started` / `subagent.finished` 生命周期事件（Slice 3 S7.1 / Slice 6 S16.1）。 */
  observeSubagentLifecycle(
    frame: SessionSubagentStartedFrame | SessionSubagentFinishedFrame,
    openSessionId: string | null,
    generation?: number,
  ): HostSettledEvent | null {
    // 子会话自己的生命周期、旧 SDK 代次迟到的事件都不能污染本主会话的活跃集合。
    if (!isMainSession(frame.parentSessionId, openSessionId)) return null;
    if (!this.windowGenerationMatches(generation)) return null;
    const childSessionId = frame.childSessionId.trim();
    if (childSessionId === '') return null;
    if (frame.kind === 'subagent_finished') {
      this.activeSubagents.delete(childSessionId);
      // 取消/中止不是执行终局：不写 completed，也不假装 failed。
      const status = (frame.status ?? '').toLowerCase();
      const stopReason = (frame.stopReason ?? '').toLowerCase();
      if (
        status === 'aborted' || status === 'cancelled' || status === 'canceled'
        || stopReason === 'aborted' || stopReason === 'cancelled' || stopReason === 'canceled'
      ) {
        return null;
      }
      const settled: HostSettledStatus = status === 'failed' || status === 'error'
        || stopReason === 'error' || stopReason === 'failed'
        ? 'failed'
        : 'completed';
      // A-S2.8：只有落在本轮到达窗口内的终局才算「本轮已消耗」。
      if (this.windowCovers(null, generation)) {
        this.noteSettledTargetInTurn(childSessionId);
      }
      return {
        targetId: childSessionId,
        kind: 'continuable_subagent',
        status: settled,
        ...(frame.lastAssistantMessage
          ? { detail: frame.lastAssistantMessage }
          : {}),
      };
    }
    this.markSubagentActive(childSessionId);
    // 前台轮到达窗口内观察到的 started 也算本轮宿主派发证据：与
    // `subagent/catalog` 落在同一个 Set 里自动去重，不判冲突。
    const foreground = this.state.foreground;
    if (
      foreground.kind === 'armed'
      && foreground.turn !== null
      && this.windowCovers(foreground.turn, generation)
    ) {
      this.catalogChildren.add(childSessionId);
      // 通知之后又派了新 child：新派发只看宿主事件。
      this.foregroundNoticeSplicedAfterText = false;
    }
    return null;
  }

  /** 观察宿主 `subagent.finished` 取消/中止帧，生成原生取消事件。 */
  observeSubagentCancellation(
    frame: SessionSubagentStartedFrame | SessionSubagentFinishedFrame,
    openSessionId: string | null,
    generation?: number,
  ): HostCancelledEvent | null {
    // 与 `observeSubagentLifecycle` 同一道会话与代次守卫：子会话/旧代帧不算数。
    if (!isMainSession(frame.parentSessionId, openSessionId)) return null;
    if (!this.windowGenerationMatches(generation)) return null;
    if (frame.kind !== 'subagent_finished') return null;
    const childSessionId = frame.childSessionId.trim();
    if (childSessionId === '') return null;
    const status = (frame.status ?? '').toLowerCase();
    const stopReason = (frame.stopReason ?? '').toLowerCase();
    const cancelled = status === 'aborted' || status === 'cancelled' || status === 'canceled'
      ? status
      : stopReason === 'aborted' || stopReason === 'cancelled' || stopReason === 'canceled'
        ? stopReason
        : undefined;
    if (cancelled === undefined) return null;
    return { targetId: childSessionId, kind: 'continuable_subagent', reason: cancelled };
  }

  /** 观察宿主 `job/settled(kill)` 或 `user/message(subagent-settled 停止通知)`，生成原生取消事件。 */
  observeHostCancellation(
    event: Record<string, unknown>,
    eventSessionId: unknown,
    openSessionId: string | null,
    generation?: number,
  ): HostCancelledEvent | null {
    if (!isMainSession(eventSessionId, openSessionId)) return null;
    const type = typeof event['type'] === 'string' ? event['type'] : '';
    const data = event['data'] as Record<string, unknown> | undefined;

    if (type === 'job/settled') {
      if (!this.windowGenerationMatches(generation)) return null;
      const jobId = stringField(data, 'jobId');
      const owner = stringField(data, 'owner');
      if (jobId === undefined || openSessionId === null || owner !== openSessionId) return null;
      // 结算即离开活跃集合；cause/status 的过滤只影响账本闭环，不影响这里。
      this.activeJobs.delete(jobId);
      const cause = stringField(data, 'cause');
      const rawStatus = stringField(data, 'status');
      // 进程换代 teardown 不是「用户取消」：即使同时带 status=killed 也不闭环账本。
      if (cause === 'teardown') return null;
      if (cause === 'kill' || rawStatus === 'killed') {
        return {
          targetId: jobId,
          kind: 'job',
          reason: cause === 'kill' ? 'host_job_kill' : 'host_job_killed',
        };
      }
      return null;
    }

    if (type !== 'user/message') return null;
    const source = recordField(data, 'source');
    const sourceKind = stringField(source, 'kind');
    const senderSessionId = sourceKind === 'subagent-settled'
      ? stringField(source, 'senderSessionId')?.trim()
      : undefined;
    // 到达窗口与 `observeAnnouncementSource` 同一套：带轮号比当前轮，不带轮号看窗口。
    // 只有真正落入当前轮窗口的宿主通知才置位前台正文保护，防止上一轮迟到通知误伤当前轮。
    const turn = eventTurn(data);
    // 停止通知是终局：该 child 不再是可以定向取消的活跃目标。终局通知可能晚于
    // turn/end 到达，所以不要求窗口仍开着；但仍须属于当前 SDK 代次，且带轮号时
    // 不得是上一轮迟到的旧终局（避免误删本轮刚续写的同名子代理）。
    if (
      senderSessionId !== undefined
      && senderSessionId !== ''
      && this.windowGenerationMatches(generation)
      && (turn === null || this.state.currentTurn === null || turn === this.state.currentTurn)
    ) {
      this.activeSubagents.delete(senderSessionId);
    }
    if (turn !== null) {
      if (this.state.currentTurn === null || turn !== this.state.currentTurn) return null;
      if (!this.windowGenerationMatches(generation)) return null;
    } else if (!this.windowCovers(null, generation)) {
      return null;
    }
    this.noteForegroundHostNotice(data);
    if (sourceKind !== 'subagent-settled') return null;
    if (senderSessionId === undefined || senderSessionId === '') return null;
    if (!isCancelledSubagentNotice(data)) return null;
    return {
      targetId: senderSessionId,
      kind: 'continuable_subagent',
      reason: 'host_subagent_stopped',
    };
  }

  /** 目标子代理在当前主会话与当前 SDK 代次下是否仍在运行。 */
  isChildActive(childSessionId: string): boolean {
    return this.activeSubagents.has(childSessionId);
  }

  /** 测试与门面读槽。热路径用下面的窄读取，不经过这份快照。 */
  view(): TurnView {
    const compat = legacyTurnView(this.state);
    const foreground = this.state.foreground;
    const reportItems = this.filteredForegroundReportItems();
    return {
      turnPhase: compat.turnPhase,
      detachedLease: compat.detachedLease,
      tailSwallow: compat.tailSwallow,
      assistantText: this.assistantText,
      activeUserText: this.activeUserText,
      activeTicket: foreground.kind === 'none' ? null : foreground.ticket,
      spontaneous: this.spontaneous,
      firstTokenMs: this.firstTokenMs,
      usage: this.turnUsage,
      ...(reportItems === undefined ? {} : { reportItems }),
    };
  }

  readPhase(): DshTurnPhase {
    return phaseOf(this.state);
  }

  readTicket(): TurnTicket | null {
    const foreground = this.state.foreground;
    return foreground.kind === 'none' ? null : foreground.ticket;
  }

  readAssistantText(): string {
    return this.assistantText;
  }

  /** 前台轮的结构化汇报条目（按最新宿主目标/别名表过滤）；`finishForeground` 后清空。 */
  readReportItems(): readonly StructuredReportItem[] | undefined {
    return this.filteredForegroundReportItems();
  }

  /** 延迟解析前台轮的原始 `voice_report` 条目：读取时按最新登记表过滤。 */
  private filteredForegroundReportItems(): StructuredReportItem[] | undefined {
    const raw = this.foregroundReportItems;
    if (raw === undefined) return undefined;
    return filterReportItems(raw, this.observedHostTargets, this.subagentNameToIds);
  }

  readFirstToken(): number | null {
    return this.firstTokenMs;
  }

  readUsage(): TokenUsage | null {
    return this.turnUsage;
  }

  /** 本轮宿主明确回报的错误；`armForeground` / `noteTurnStart` / 清轮状态时归零。 */
  readTurnError(): TurnErrorInfo | null {
    return this.turnError;
  }

  /**
   * 当前轮是否属于还在等结果的前台轮。
   *
   * 放手租约不记在这里：它的 `ask` 早已在 `detachTurn` 时放手，没有任何调用方
   * 会读这个错误；若并发的新前台轮还在跑，记下来反而会把旧委派轮的错误算到
   * 新轮头上。`armForeground` / `noteTurnStart` 会把上一轮的错误清零。
   */
  private turnOwnsError(turn: number | null): boolean {
    const foreground = this.state.foreground;
    if (foreground.kind !== 'armed' && foreground.kind !== 'ended') return false;
    if (turn === null) return foreground.kind === 'armed' && foreground.turn === null;
    return foreground.turn === turn;
  }

  /** 有前台轮在等 idle（含已收到 `turn/end`、只差 idle 的收尾段）。 */
  private hasActiveForeground(): boolean {
    const foreground = this.state.foreground;
    return foreground.kind === 'armed' || foreground.kind === 'ended';
  }

  /** 发一条事件并同步自发轮的抑制态（有租约就按住）。 */
  private apply(event: TurnEvent) {
    const result = transition(this.state, event);
    this.state = result.state;
    this.syncSpontaneous();
    return result;
  }

  /**
   * 消费结构化 `voice_report` 工具结果；未命中、归属不符或失败返回 `false`。
   *
   * `tool/call` 只登记本轮 `voice_report` 的 `callId → turn`；`tool/result` 优先
   * 采用 `meta.kind === 'voice_report'` 的权威载荷，缺省时才回退到同一 callId
   * 对应的 JSON 文本块。成功渲染后覆盖本轮自由文本并锁存，后续自由文本不得再改写。
   * 错误结果与非法载荷一律不碰 `assistantText` / 租约。
   */
  observeStructuredReport(
    type: string,
    data: Record<string, unknown> | undefined,
  ): boolean {
    if (type !== 'tool/call' && type !== 'tool/result') return false;
    const turn = eventTurn(data);
    if (turn === null) return false;
    const target = this.structuredReportTarget(turn);
    if (target === null) return false;

    const nested = recordField(data, 'result');
    const message = recordField(data, 'message');
    // 真实 `tool/result` 的 callId 在 `message.toolCallId`；顶层只兼容旧 fixture。
    const callId = stringField(message, 'toolCallId')
      ?? stringField(data, 'callId')
      ?? stringField(nested, 'callId');

    if (type === 'tool/call') {
      const name = stringField(data, 'name') ?? stringField(nested, 'name');
      if (name === 'voice_report' && callId !== undefined) {
        this.voiceReportCalls.set(callId, turn);
      }
      return false;
    }

    // 失败回执绝不能污染结构化汇报或租约正文。
    if (
      booleanField(data, 'isError') === true
      || booleanField(message, 'isError') === true
      || booleanField(nested, 'isError') === true
      || (data?.['error'] !== undefined && data?.['error'] !== null)
    ) {
      return false;
    }

    // 仅认本轮已登记的 `voice_report` 调用，防止其它工具伪造 `meta` 或 JSON 篡改汇报。
    if (callId === undefined || this.voiceReportCalls.get(callId) !== turn) {
      return false;
    }

    const rawMeta = data?.['meta'];
    const hasMeta = rawMeta !== undefined && rawMeta !== null;
    const meta = recordField(data, 'meta');
    let report: StructuredVoiceReport | null = null;
    if (hasMeta) {
      // `meta` 已存在：必须为对象且 `kind === 'voice_report'`，非法直接拒绝，绝不回退文本。
      if (meta === undefined || meta['kind'] !== 'voice_report') return false;
      report = parseVoiceReport(meta);
      if (report === null) return false;
    } else {
      const raw = noticeTexts(message?.['content']).join('').trim();
      if (raw === '') return false;
      let payload: unknown = null;
      try {
        payload = JSON.parse(raw);
      } catch {
        return false;
      }
      if (payload === null || typeof payload !== 'object' || Array.isArray(payload)) {
        return false;
      }
      report = parseVoiceReport(payload as Record<string, unknown>);
      if (report === null) return false;
    }
    if (report === null) return false;

    const rendered = renderVoiceReport(report);
    if (target === 'lease') {
      const result = this.apply({ type: 'assistant_text', text: rendered, turn });
      const output = result.output;
      if (output === undefined || output.type !== 'assistant_routed' || output.to !== 'lease') {
        return false;
      }
      this.leaseStructuredReport = true;
      // 保留原始条目：同轮晚到的 `subagent/catalog` 可能在 `turn/end` 之前到达，
      // 到 lease 结算时再按最新登记表过滤。
      this.leaseReportItems = report.reportItems;
      return true;
    }
    if (target === 'spontaneous') {
      // 先存原始条目：`voice_report` 可能早于最后一条 `user/message` 到达，
      // 等 `consumeMainStatus(settle)` 时再按本轮终局宿主证据做严格过滤。
      this.spontaneousReportItems = report.reportItems;
      this.assistantText = rendered;
      this.foregroundStructuredReport = true;
      return true;
    }
    this.assistantText = rendered;
    this.foregroundStructuredReport = true;
    // 保留原始条目：晚到的 `subagent/catalog` 到达后，读取 / 回合结算时再解析。
    this.foregroundReportItems = report.reportItems;
    return true;
  }

  /** 清理非当前放手租约轮次的 `voice_report` 调用映射，避免新前台轮误清在途租约的 JSON 回退。 */
  private clearForegroundVoiceReportCalls(): void {
    const leaseTurn = this.state.lease.kind === 'bound' ? this.state.lease.turn : null;
    if (leaseTurn === null) {
      this.voiceReportCalls.clear();
      return;
    }
    for (const [callId, turn] of this.voiceReportCalls) {
      if (turn !== leaseTurn) this.voiceReportCalls.delete(callId);
    }
  }

  /** 结构化工具事件的归属：活跃前台轮、匹配的放手租约轮或活跃自发轮。 */
  private structuredReportTarget(
    turn: number,
  ): 'foreground' | 'spontaneous' | 'lease' | null {
    if (foregroundAccepts(this.state, turn)) return 'foreground';
    const lease = this.state.lease;
    if (lease.kind === 'bound' && lease.turn === turn) return 'lease';
    if (
      this.spontaneous.isActive
      && this.state.currentTurn === turn
      && this.state.tail.kind === 'none'
    ) {
      return 'spontaneous';
    }
    return null;
  }

  /**
   * 收一条本轮 `tool/call` / `tool/result`。
   *
   * 只认前台轮自己的 turn：`turn/start` 之前、旧轮号、或自己已经 `turn/end`
   * （`ended`）之后到达的工具事件一律丢掉，否则上一轮迟到的事件会混进本轮回执。
   * **没有 `turn` 字段的事件不可判定归属，同样丢掉**（R2 S14.3）。
   */
  observeToolReceipt(type: string, data: Record<string, unknown> | undefined): void {
    if (type !== 'tool/call' && type !== 'tool/result') return;
    const turn = eventTurn(data);
    if (!foregroundAccepts(this.state, turn)) return;

    const nested = recordField(data, 'result');
    const message = recordField(data, 'message');
    // 真实 `tool/result` 的 callId 在 `message.toolCallId`；顶层 callId 只兼容旧 fixture。
    const callId = stringField(message, 'toolCallId') ?? stringField(data, 'callId') ?? stringField(nested, 'callId');
    // 显式 top-level targetId（含 tool/result 目标）是规范 ID：绝不按别名表改写。
    const explicitTarget = stringField(data, 'targetId')
      ?? stringField(message, 'targetId')
      ?? stringField(nested, 'targetId');

    if (type === 'tool/call') {
      const name = stringField(data, 'name') ?? stringField(nested, 'name');
      if (name === undefined) return;
      // `send_message` / `interrupt_agent` 的目标通常在工具参数里；顶层 targetId 只是兼容旧 fixture。
      // 工具入参只在不是已知规范 ID 时按唯一别名解析；重名歧义返回 undefined（丢弃未归因目标）。
      const targetId = explicitTarget !== undefined
        ? explicitTarget
        : isControlToolName(name)
          ? this.resolveToolArgumentTarget(argumentString(toolArguments(data), CONTROL_TOOL_TARGET_KEYS))
          : undefined;
      const observedCall: ToolCallObservation = {
        name,
        ...(callId === undefined ? {} : { callId }),
        ...(targetId === undefined ? {} : { targetId }),
      };
      this.receiptCalls.push(observedCall);
      if (name === 'send_message') {
        const sendTarget = this.successfulSendMessageTargetForCall(observedCall);
        if (sendTarget !== undefined) {
          this.noteObservedHostTarget(sendTarget);
          this.markSubagentActive(sendTarget);
          this.foregroundNoticeSplicedAfterText = false;
        }
      }
      return;
    }

    const accepted = booleanField(data, 'accepted') ?? booleanField(nested, 'accepted');
    // 错误态：`message.isError===true` 或存在 `data.error`；顶层 isError 仍兼容。
    // 只把明确的 false 传下去，缺失仍是 undefined（不拿“没写”冒充成功或失败）。
    const topError = booleanField(data, 'isError');
    const messageError = booleanField(message, 'isError');
    const nestedError = booleanField(nested, 'isError');
    const hasErrorField = data?.['error'] !== undefined && data?.['error'] !== null;
    const isError = topError === true || messageError === true || nestedError === true || hasErrorField
      ? true
      : (topError ?? messageError ?? nestedError);
    this.receiptResults.push({
      ...(callId === undefined ? {} : { callId }),
      ...(explicitTarget === undefined ? {} : { targetId: explicitTarget }),
      ...(accepted === undefined ? {} : { accepted }),
      ...(isError === undefined ? {} : { isError }),
    });
    const observed = this.receiptResults[this.receiptResults.length - 1];
    if (observed !== undefined) {
      const sendTarget = this.successfulSendMessageTarget(observed);
      if (sendTarget !== undefined) {
        // 成功投递过的子代理可定向取消；同时这是通知之后的新异步派发，
        // 新派发只看宿主事件。
        this.noteObservedHostTarget(sendTarget);
        this.markSubagentActive(sendTarget);
        this.foregroundNoticeSplicedAfterText = false;
      }
    }
  }

  /**
   * 模型侧工具入参的目标归一（`send_message` / `interrupt_agent` 的 `arguments.agent` 等）。
   *
   * - 已存在于 `knownSubagentIds` 或 `observedHostTargets` 的规范 ID 原样保留；
   * - 未登记的名称按 `subagentNameToIds` 唯一别名解析；
   * - 重名歧义（集合大小 > 1）返回 `undefined`，绝不猜某个子代理；
   * - 完全未知的原始值保留（兼容既有显式 childId 参数）。
   */
  private resolveToolArgumentTarget(raw: string | undefined): string | undefined {
    if (raw === undefined) return undefined;
    if (this.knownSubagentIds.has(raw) || this.observedHostTargets.has(raw)) return raw;
    if (!this.subagentNameToIds.has(raw)) return raw;
    return resolveUniqueSubagentId(raw, this.subagentNameToIds);
  }

  /**
   * 本轮配对。
   *
   * - 有 callId：严格按 callId 配对，与到达顺序无关；
   * - 无 callId：只有「本轮恰好 1 个 send_message 调用（不论带不带 callId）、
   *   它尚未被按 callId 配对、且恰好 1 条无 callId 结果」时才配对（S26.2）；
   * - 没有 tool/call 的孤立 tool/result 不生成任何配对。
   *
   * call 与 result 两侧都给出 `targetId` 且不同时记 `targetConflict`：
   * 调用侧不得覆盖结果侧，回执也不再给出单一目标（R2 S14.4）。
   */
  private pairToolObservations(): PairedToolObservation[] {
    const used = new Set<number>();
    const resultForCall = new Map<number, ToolResultObservation>();

    this.receiptCalls.forEach((call, callIndex) => {
      if (call.callId === undefined) return;
      const index = this.receiptResults.findIndex(
        (candidate, resultIndex) => !used.has(resultIndex) && candidate.callId === call.callId,
      );
      const result = index >= 0 ? this.receiptResults[index] : undefined;
      if (result === undefined) return;
      used.add(index);
      resultForCall.set(callIndex, result);
    });

    const freeNoCallIdResults: number[] = [];
    this.receiptResults.forEach((result, index) => {
      if (result.callId === undefined && !used.has(index)) freeNoCallIdResults.push(index);
    });

    const sendCallIndices: number[] = [];
    this.receiptCalls.forEach((call, index) => {
      if (call.name === 'send_message') sendCallIndices.push(index);
    });

    const onlySendCall = sendCallIndices.length === 1 ? sendCallIndices[0] : undefined;
    const onlyFreeResult = freeNoCallIdResults.length === 1 ? freeNoCallIdResults[0] : undefined;
    if (
      onlySendCall !== undefined
      && onlyFreeResult !== undefined
      && !resultForCall.has(onlySendCall)
    ) {
      const result = this.receiptResults[onlyFreeResult];
      if (result !== undefined) {
        resultForCall.set(onlySendCall, result);
        used.add(onlyFreeResult);
      }
    }

    const pairs: PairedToolObservation[] = [];
    this.receiptCalls.forEach((call, index) => {
      const result = resultForCall.get(index);
      const callTarget = call.targetId;
      const resultTarget = result?.targetId;
      const targetConflict = callTarget !== undefined
        && resultTarget !== undefined
        && callTarget !== resultTarget;
      const targetId = targetConflict ? undefined : (callTarget ?? resultTarget);
      pairs.push({
        call,
        ...(result === undefined ? {} : { result }),
        ...(targetId === undefined ? {} : { targetId }),
        targetConflict,
      });
    });
    return pairs;
  }

  /**
   * 刚观察到的 result 若与 `send_message` 确定性成功配对，返回该目标 id。
   *
   * 无 `callId` 的回执不得暂定抢占带 `callId` 的 `send_message` 调用（否则该调用
   * 随后到达的精确失败回执会被提前登记的活跃目标与复置的保护位污染）。
   */
  private successfulSendMessageTarget(result: ToolResultObservation): string | undefined {
    if (result.isError === true || result.accepted === false) return undefined;
    const pair = this.pairToolObservations().find((candidate) => (
      candidate.result === result
      && candidate.call.name === 'send_message'
      && !candidate.targetConflict
      && (result.callId !== undefined || candidate.call.callId === undefined)
    ));
    return pair?.targetId;
  }

  /** `tool/result` 先于 `tool/call` 乱序到达时，call 落地后再补做同样的确定性成功配对。 */
  private successfulSendMessageTargetForCall(call: ToolCallObservation): string | undefined {
    const pair = this.pairToolObservations().find((candidate) => (
      candidate.call === call
      && candidate.call.name === 'send_message'
      && candidate.result !== undefined
      && candidate.result.isError !== true
      && candidate.result.accepted !== false
      && !candidate.targetConflict
      && (call.callId !== undefined ? candidate.result.callId === call.callId : candidate.result.callId === undefined)
    ));
    return pair?.targetId;
  }

  /** 本轮结构化回执。归属冲突的对不给出单一目标，因此不可能被判成成功投递。 */
  readToolReceipts(): readonly SessionToolReceipt[] {
    return this.pairToolObservations().map(({ call, result, targetId }) => ({
      ...(call.callId === undefined ? {} : { callId: call.callId }),
      name: call.name,
      ...(targetId === undefined ? {} : { targetId }),
      resultObserved: result !== undefined,
      ...(result?.isError === undefined ? {} : { isError: result.isError }),
      ...(result?.accepted === undefined ? {} : { accepted: result.accepted }),
    }));
  }

  /** 本轮是否存在 `send_message` 的 call/result 目标冲突（continuation 必须按 unknown 处理）。 */
  hasAttributionConflict(): boolean {
    return this.pairToolObservations().some(
      (pair) => pair.call.name === 'send_message' && pair.targetConflict,
    );
  }

  /**
   * 宿主事件里的异步目标证据。
   *
   * - `job/registered`：真正的 jobId（不是 child 自报）；
   * - `subagent/catalog`：真正的 childId。
   *
   * 真实宿主的这两类事件**不带 `turn`**（`SessionEventMap` 的 data 只有
   * jobId/owner/kind/label/startedAt/toolCall 与 childId/childCreatedAt/version/mode…）。
   * 归属规则（S21.5 / S26.1）：
   *
   * 1. `job/registered` 带 `toolCall.callId`：无论是否落在到达窗口内，只有该
   *    callId 等于本前台轮已观察到的某个 `tool/call.callId` 时才收；不匹配直接
   *    丢弃，也不留候选（R3-H1）。
   * 2. 带数字 `turn`：必须等于本前台轮号（`foregroundAccepts`），否则丢弃。
   * 3. 不带 `turn`：只认当前 SDK 代次里、本轮 `turn/start` 之后、该轮 `turn/end`
   *    之前到达的事件（{@link windowCovers}）。窗口在 `turn/end` 关闭，所以上一轮
   *    结束到本轮开始之间到达的宿主事实不会落进本轮。
   *
   * `job/settled` 不参与本轮 AskResult，只作为之后 `tool-jobs` 完成通知的候选，
   * 并作为宿主原生终局事件返回；它通常在空闲期到达，因此不受前台轮窗口限制，
   * 但仍要求本 SDK 代次、`owner` 是当前主会话（{@link recordSettledJob}）。
   *
   * 同类别多目标由 {@link readAsyncDispatches} 作为扇出返回；child 与 job 跨类别
   * 混用仍判归属不明，绝不用信封字段补位。
   * 旧 SDK 代次的帧更早一步在 `SdkProcess` 的每代 stdout 守卫处被丢弃；代次变化时
   * `clearTurnState` 会关窗并清空候选，不会把旧代事实带进新代（R2 S14.2）。
   */
  observeHostFact(
    event: Record<string, unknown>,
    eventSessionId: unknown,
    openSessionId: string | null,
    generation?: number,
  ): HostSettledEvent | null {
    if (!isMainSession(eventSessionId, openSessionId)) return null;
    const type = typeof event['type'] === 'string' ? event['type'] : '';
    const data = event['data'] as Record<string, unknown> | undefined;
    // 结算候选不属于任何一轮，空闲期也必须收；owner / 代次在记录时校验。
    if (type === 'job/settled') {
      // 必须在 recordSettledJob 过滤 kill / teardown 之前移出活跃集合：
      // 任何终态的 job 都不再是可以定向取消的目标。
      const settledJobId = stringField(data, 'jobId');
      const settledOwner = stringField(data, 'owner');
      if (
        settledJobId !== undefined
        && (settledOwner === undefined || settledOwner === openSessionId)
      ) {
        this.activeJobs.delete(settledJobId);
      }
      const settled = this.recordSettledJob(data, openSessionId, generation);
      if (settled !== null) this.noteObservedHostTarget(settled.targetId);
      // A-S2.8：job/settled 不要求带轮号，但同样只在当前到达窗口内算本轮消耗。
      if (settled !== null && this.windowCovers(null, generation)) {
        this.noteSettledTargetInTurn(settled.targetId);
      }
      return settled;
    }
    if (type !== 'job/registered' && type !== 'subagent/catalog') return null;

    // 开着的是别的 SDK 代次的窗口：旧代事件即使漏到这一层也不能收货。
    if (!this.windowGenerationMatches(generation)) return null;

    if (type === 'subagent/catalog') {
      // `subagent/catalog` 的身份/别名映射属于会话级事实：只要主会话与代次合法就无条件登记，
      // 不再被已关闭的 `turn` 门控丢弃（保证晚到的同名登记也能标出重名歧义）。
      this.recordSubagentCatalogIdentity(data);
    }

    if (type === 'job/registered') {
      const toolCall = recordField(data, 'toolCall');
      const callId = stringField(toolCall, 'callId') ?? stringField(data, 'callId');
      if (callId !== undefined) {
        const turn = roundTurn(this.state.foreground);
        if (turn === null) return null;
        const eventTurnNo = eventTurn(data);
        if (eventTurnNo !== null && eventTurnNo !== turn) return null;
        if (!this.observedCallIds().has(callId)) return null;
        this.recordHostFact(type, data);
        return null;
      }
    }

    const turn = eventTurn(data);
    if (turn !== null) {
      if (!foregroundAccepts(this.state, turn)) return null;
      this.recordHostFact(type, data);
      return null;
    }
    // 不带轮号：只认开着的本轮窗口。窗口轮号与前台轮号必须是同一轮 —— 否则那是
    // 被顶掉的旧自发轮（吞尾）的窗口，不能算进本轮。
    const foreground = this.state.foreground;
    if (
      foreground.kind === 'armed'
      && foreground.turn !== null
      && this.windowCovers(foreground.turn, generation)
    ) {
      this.recordHostFact(type, data);
    }
    return null;
  }

  /** 记下本轮窗口内已经到达终局的目标（A-S2.8，按 trim 后的目标 id 去重）。 */
  private noteSettledTargetInTurn(targetId: string): void {
    const id = targetId.trim();
    if (id !== '') this.settledTargetsInTurn.add(id);
  }

  /** 会话级 `subagent/catalog` 身份与别名登记（仅用于规范 ID 优先与重名消歧，不扩充宿主目标表）。 */
  private recordSubagentCatalogIdentity(
    data: Record<string, unknown> | undefined,
  ): void {
    const childId = stringField(data, 'childId');
    if (childId === undefined) return;
    this.knownSubagentIds.add(childId);
    const rawName = data?.['name'];
    const name = typeof rawName === 'string' ? rawName.trim() : '';
    if (name !== '') {
      let ids = this.subagentNameToIds.get(name);
      if (ids === undefined) {
        ids = new Set<string>();
        this.subagentNameToIds.set(name, ids);
      }
      ids.add(childId);
    }
  }

  /** 窗口内直接观察到的宿主事实。 */
  private recordHostFact(
    type: string,
    data: Record<string, unknown> | undefined,
  ): void {
    if (type === 'job/registered') {
      const jobId = stringField(data, 'jobId');
      if (jobId !== undefined) {
        this.noteObservedHostTarget(jobId);
        this.registeredJobs.add(jobId);
        const label = normalizeDispatchLabel(data?.['label']);
        if (label !== undefined) this.jobLabels.set(jobId, label);
        this.markJobActive(jobId);
        // 通知之后又登记了新 job：新派发只看宿主事件。
        this.foregroundNoticeSplicedAfterText = false;
      }
      return;
    }
    const childId = stringField(data, 'childId');
    if (childId !== undefined) {
      this.noteObservedHostTarget(childId);
      this.catalogChildren.add(childId);
      const label = normalizeDispatchLabel(data?.['label']);
      if (label !== undefined) this.subagentLabels.set(childId, label);
      this.markSubagentActive(childId);
      this.foregroundNoticeSplicedAfterText = false;
    }
  }

  /**
   * 登记一条宿主事件外壳给出的合法异步目标（childId / jobId）。
   *
   * 只允许宿主事实与匹配成功的 `send_message` 回执调用；重复出现时刷新为新，
   * 超过 {@link OBSERVED_HOST_TARGET_LIMIT} 时淘汰最旧一条。
   */
  private noteObservedHostTarget(targetId: string | undefined): void {
    const id = targetId?.trim();
    if (id === undefined || id === '') return;
    this.observedHostTargets.delete(id);
    this.observedHostTargets.add(id);
    while (this.observedHostTargets.size > OBSERVED_HOST_TARGET_LIMIT) {
      const oldest = this.observedHostTargets.values().next();
      if (oldest.done === true) break;
      this.observedHostTargets.delete(oldest.value);
    }
  }

  /** 本前台轮已经观察到的 `tool/call.callId`（S26.1 的唯一证据）。 */
  private observedCallIds(): Set<string> {
    const callIds = new Set<string>();
    for (const call of this.receiptCalls) {
      if (call.callId !== undefined) callIds.add(call.callId);
    }
    return callIds;
  }

  /**
   * 记一条 `job/settled` 候选，并把这次有效结算作为宿主原生终局事件返回（S16.1）。
   *
   * 只收本主会话（`owner === openSessionId`）的结算：child 会话自己的 job 也会
   * 发同样的事件，不能拿来给主会话的完成通知当目标。`cause==='teardown'` 与
   * 模型 `job_kill`（`cause==='kill'`）的结算不会触发 `tool-jobs` 完成通知，
   * 不能留下候选。`job/settled` 不带 `turn`，所以不受轮次窗口限制。
   *
   * 状态按 {@link normalizeJobSettledStatus} 归一（失败态保真）；`detail` 取
   * `detail` / `error` / `message` 里第一个非空字符串，供执行层落账与播报。
   */
  private recordSettledJob(
    data: Record<string, unknown> | undefined,
    openSessionId: string | null,
    generation: number | undefined,
  ): HostSettledEvent | null {
    const jobId = stringField(data, 'jobId');
    if (jobId === undefined) return null;
    const owner = stringField(data, 'owner');
    if (openSessionId === null || owner === undefined || owner !== openSessionId) return null;
    const cause = stringField(data, 'cause');
    const rawStatus = stringField(data, 'status');
    // teardown / 模型 job_kill 的结算不会触发完成通知；status=killed 同样不是候选。
    if (cause === 'teardown' || cause === 'kill' || rawStatus === 'killed') return null;
    const status = normalizeJobSettledStatus(rawStatus);
    const rawDetail = stringField(data, 'detail')
      ?? stringField(data, 'error')
      ?? stringField(data, 'message');
    const trimmedDetail = rawDetail?.trim();
    const detail = trimmedDetail === undefined || trimmedDetail === '' ? undefined : trimmedDetail;
    // 换代后的旧候选不再算数；同一 job 的重复结算只保留一份。
    this.settledJobs = this.settledJobs.filter((candidate) => (
      candidate.jobId !== jobId
      && (candidate.generation === null || generation === undefined || candidate.generation === generation)
    ));
    this.settledJobs.push({
      jobId,
      owner,
      generation: generation ?? null,
      status,
      ...(detail === undefined ? {} : { detail }),
    });
    return {
      targetId: jobId,
      kind: 'job',
      status,
      ...(detail === undefined ? {} : { detail }),
    };
  }

  /** 当前 SDK 代次、当前主会话下尚未消费的结算候选。 */
  private settledJobCandidates(
    generation: number | undefined,
    openSessionId: string | null,
  ): SettledJobCandidate[] {
    return this.settledJobs.filter((candidate) => (
      (openSessionId === null || candidate.owner === openSessionId)
      && (generation === undefined || candidate.generation === null || candidate.generation === generation)
    ));
  }

  /** 绑定后消费；只移除这一条（同一 job 的重复结算已在记录时去重）。 */
  private consumeSettledJob(
    jobId: string,
    generation: number | undefined,
    openSessionId: string | null,
  ): void {
    const index = this.settledJobs.findIndex((candidate) => (
      candidate.jobId === jobId
      && (openSessionId === null || candidate.owner === openSessionId)
      && (generation === undefined || candidate.generation === null || candidate.generation === generation)
    ));
    if (index >= 0) this.settledJobs.splice(index, 1);
  }

  /**
   * 开着的到达窗口是否覆盖 `turn`；`turn === null` 只问窗口是否开着。
   *
   * `generation` 由门面传当前 SDK 代次。单测直连轮次机时可以不给；给了就必须
   * 与开窗代次一致，防止旧代窗口收纳新代/旧代混杂的宿主事实。
   */
  private windowCovers(turn: number | null, generation: number | undefined): boolean {
    const window = this.state.window;
    if (window.kind !== 'open') return false;
    if (turn !== null && turn !== window.turn) return false;
    return this.windowGenerationMatches(generation);
  }

  /** 开窗代次是否与传入的当前代次一致；窗口已关或调用方没给代次时不做判断。 */
  private windowGenerationMatches(generation: number | undefined): boolean {
    if (generation === undefined) return true;
    const window = this.state.window;
    if (window.kind !== 'open') return true;
    return window.generation === null || generation === window.generation;
  }

  /**
   * 自发播报轮的来源。只认主会话 `user/message.source`：
   * `agent-message` / `subagent-settled` 带 `senderSessionId`，
   * `tool-jobs` 可能带 `jobId`（旧宿主外壳），真实 dsh-tool-jobs 的完成通知
   * 则只有 `{kind, form:'notice', summary}`，jobId 在正文 `background job <id>` 里。
   *
   * 同一条自发轮可能收到多条宿主通知（例如两个 job 同轮结算，或先来
   * `agent-message` 进度、后来 `subagent-settled` 终局）。它们全部进
   * {@link announceEvidences}，由 `consumeMainStatus` 选主证据并整批交出：
   *
   * - `agent-message`：恒为中继进度（`isProgress: true`）。它只是 child 发给主
   *   会话的消息，绝不代表 child 执行结束；即使没观察过 `subagent.started`
   *   （可续作 child 的第二次 attempt 宿主不会再发）也一样。同 child 已有终局
   *   `subagent-settled` 时不降级。
   * - `subagent-settled`：终局（`isProgress: false`）。同 child 的旧条目（含进度）
   *   原地升级替换。
   * - `tool-jobs`：显式 `source.jobId` 优先；否则从正文提取
   *   `background job <jobId>`，只接受本主会话 + 本 SDK 代次 `settledJobs` 里
   *   确实存在的 id（正文伪造的 id 一律拒绝），并把候选的 `status` 透传进证据。
   *   **没有显式 ID、正文也提取不到 ID 时直接忽略**：S17 已彻底删除
   *   「无 ID 时消费唯一候选」的回退。
   *
   * 真实宿主的 `user/message` data 是 `UserMessage{id,content,source}`，**不带 turn**。
   * 归属：
   *
   * - 带数字 `turn`：必须等于当前轮（`turn/start` 记下的轮号），不等丢弃；
   * - 不带 `turn`：只认当前 SDK 代次、本轮 `turn/start` 之后、`turn/end` 之前的窗口。
   *   dsh-agent-loop 在 `turn()` 里先 append `turn/start`，再在 `step()` 里 append
   *   `user/message`，所以自发轮（非前台 ask）的来源也落在窗口内。窗口在
   *   `turn/end` 关闭，上一轮结束到本轮开始之间的迟到来源不会算进本轮。
   *
   * 旧 SDK 代次的帧在 `SdkProcess` 的每代 stdout 守卫处已被丢弃（R2 S14.2）。
   */
  observeAnnouncementSource(
    event: Record<string, unknown>,
    eventSessionId: unknown,
    openSessionId: string | null,
    generation?: number,
  ): void {
    if (!isMainSession(eventSessionId, openSessionId)) return;
    const type = typeof event['type'] === 'string' ? event['type'] : '';
    if (type === 'turn/start') {
      this.announceEvidences = [];
      return;
    }
    if (type !== 'user/message') return;
    const data = event['data'] as Record<string, unknown> | undefined;
    const source = recordField(data, 'source');
    const kind = stringField(source, 'kind');
    const turn = eventTurn(data);
    // `subagent-settled` 是终局（终局或停止）：该 child 不再是可以定向取消的活跃
    // 目标。终局通知可能晚于 turn/end 到达，所以不要求窗口仍开着；但仍须属于当前
    // SDK 代次，且带轮号时不得是上一轮迟到的旧终局（避免误删本轮刚续写的子代理）。
    if (
      kind === 'subagent-settled'
      && this.windowGenerationMatches(generation)
      && (turn === null || this.state.currentTurn === null || turn === this.state.currentTurn)
    ) {
      const settledChildId = stringField(source, 'senderSessionId')?.trim();
      if (settledChildId !== undefined && settledChildId !== '') {
        this.activeSubagents.delete(settledChildId);
      }
    }
    if (turn !== null) {
      if (this.state.currentTurn === null || turn !== this.state.currentTurn) return;
      if (!this.windowGenerationMatches(generation)) return;
    } else if (!this.windowCovers(null, generation)) {
      return;
    }
    // S4：落入当前轮窗口的完成/进度/停止通知夹在前台正文之后时置位保护，两处置位幂等。
    this.noteForegroundHostNotice(data);
    // 宿主 `user/message.data.id` 是通知级幂等键；空白 id 当没有。
    const noticeId = stringField(data, 'id')?.trim();
    const notice = noticeId === undefined || noticeId === '' ? {} : { noticeId };
    if (kind === 'agent-message' || kind === 'subagent-settled') {
      const targetId = stringField(source, 'senderSessionId')?.trim();
      if (targetId === undefined || targetId === '') return;
      // 宿主明确说「子代理被中止」：这不是终局完成证据，不能拿去当播报归属，
      // 也不能让取消通知压过同轮真正的完成通知。
      if (kind === 'subagent-settled' && isCancelledSubagentNotice(data)) return;
      // 真实宿主通知里的目标才进合法目标表；模型文本与工具参数永远写不进来。
      this.noteObservedHostTarget(targetId);
      // A-S2.8：有效 subagent-settled 终局，按目标 id 记入本轮消耗。
      if (kind === 'subagent-settled') this.noteSettledTargetInTurn(targetId);
      // 同一宿主终局通知可能被重复投递：`user/message.data.id` 是通知级幂等键，
      // 同 child 同非空 noticeId 已在证据里时原样返回，不重复覆盖、不增项。
      if (
        kind === 'subagent-settled'
        && noticeId !== undefined
        && noticeId !== ''
        && this.announceEvidences.some((item) => (
          item.targetId === targetId
          && item.sourceKind === 'subagent-settled'
          && item.noticeId === noticeId
        ))
      ) {
        return;
      }
      const evidence: AnnounceEvidence = {
        targetId,
        kind: 'continuable_subagent',
        sourceKind: kind,
        ...notice,
        // S12.1：`agent-message` 只是 child → 主会话的中继/进度消息，绝非执行终局。
        // 不能按 `activeSubagents` 判断：可续作 child 的第二次 attempt 宿主不会再发
        // `subagent.started`，此时 `activeSubagents` 不含目标，进度会被误判成终局。
        isProgress: kind === 'agent-message',
      };
      if (kind === 'agent-message') {
        // 同轮先到的 `subagent-settled` 已是终局：后到的进度不能把它降级。
        const settled = this.announceEvidences.some((item) => (
          item.targetId === targetId
          && item.isProgress === false
          && item.sourceKind === 'subagent-settled'
        ));
        if (settled) return;
      }
      // 同 child 只留一条：进度被终局原地替换（S2-run1 同轮合并）。
      const index = this.announceEvidences.findIndex((item) => item.targetId === targetId);
      if (index >= 0) this.announceEvidences[index] = evidence;
      else this.announceEvidences.push(evidence);
      return;
    }
    if (kind !== 'tool-jobs') return;

    const candidates = this.settledJobCandidates(generation, openSessionId);
    const explicitJobId = stringField(source, 'jobId')?.trim();
    if (explicitJobId !== undefined && explicitJobId !== '') {
      // 显式 jobId 优先（兼容旧宿主）；与唯一候选不一致时归属不明，不绑。
      if (candidates.length === 1 && candidates[0]?.jobId !== explicitJobId) return;
      const matched = candidates.find((candidate) => candidate.jobId === explicitJobId);
      this.noteObservedHostTarget(explicitJobId);
      this.announceEvidences.push({
        targetId: explicitJobId,
        kind: 'job',
        sourceKind: 'tool-jobs',
        ...notice,
        isProgress: false,
        ...(matched !== undefined && matched.status
          ? { status: matched.status }
          : {}),
      });
      this.consumeSettledJob(explicitJobId, generation, openSessionId);
      return;
    }

    const extracted = extractBackgroundJobIdsFromNotice(data);
    if (extracted.length > 0) {
      // 只认已观察到的结算候选：正文里伪造的 id 不能凭自己变成目标。
      const byJobId = new Map(candidates.map((candidate) => [candidate.jobId, candidate]));
      for (const jobId of extracted) {
        const candidate = byJobId.get(jobId);
        if (candidate === undefined) continue;
        this.noteObservedHostTarget(jobId);
        this.announceEvidences.push({
          targetId: jobId,
          kind: 'job',
          sourceKind: 'tool-jobs',
          ...notice,
          isProgress: false,
          status: candidate.status,
        });
        this.consumeSettledJob(jobId, generation, openSessionId);
      }
      return;
    }

    // S17：既没有显式 `source.jobId`，正文也提取不到 `background job <jobId>` ——
    // 这条完成通知没有可核验的目标。**不再回退消费唯一候选**（F6 已彻底删除）：
    // 不推入任何 evidence、不消费 `settledJobs`，等宿主给出带 ID 的通知。
  }

  /**
   * 本轮观测到的全部宿主侧异步派发目标（供单轮多目标并发扇出使用）。
   *
   * 按首次出现顺序去重；`send_message` 的成功投递证据优先于 catalog（后者可能是
   * 快照重放）。同类别多目标可以构成扇出，但 child 证据与 job 证据混用仍属归属
   * 不明；任一 `send_message` 配对目标冲突时整轮 fail-closed 返回空数组。
   */
  readAsyncDispatches(_generation?: number): readonly AsyncDispatchTarget[] {
    const pairs = this.pairToolObservations();
    const sendTargets = new Set<string>();
    for (const pair of pairs) {
      if (pair.call.name !== 'send_message') continue;
      // 两侧目标冲突：整轮归属不明，调用侧目标不能顶替结果侧。
      if (pair.targetConflict) return [];
      if (pair.result === undefined) continue;
      if (pair.result.isError === true || pair.result.accepted === false) continue;
      if (pair.targetId !== undefined) {
        sendTargets.add(pair.targetId);
      }
    }
    if (sendTargets.size > 0) {
      if (this.registeredJobs.size > 0) return [];
      return [...sendTargets].map((targetId) => ({
        targetId,
        childId: targetId,
        kind: 'continuable_subagent' as const,
        ...this.labelField(this.subagentLabels, targetId),
      }));
    }
    if (this.catalogChildren.size > 0) {
      if (this.registeredJobs.size > 0) return [];
      return [...this.catalogChildren].map((targetId) => ({
        targetId,
        childId: targetId,
        kind: 'continuable_subagent' as const,
        ...this.labelField(this.subagentLabels, targetId),
      }));
    }
    if (this.registeredJobs.size > 0) {
      return [...this.registeredJobs].map((targetId) => ({
        targetId,
        kind: 'job' as const,
        ...this.labelField(this.jobLabels, targetId),
      }));
    }
    return [];
  }

  /** 本轮窗口内是否已观测到该目标的终局事件（A-S2.8，按 trim 后 id 匹配）。 */
  wasAsyncTargetSettledInTurn(targetId: string): boolean {
    const id = targetId.trim();
    return id !== '' && this.settledTargetsInTurn.has(id);
  }

  /** 有合法标签才展开 `label` 属性；空值绝不生成 `label: undefined`。 */
  private labelField(
    labels: ReadonlyMap<string, string>,
    targetId: string,
  ): { readonly label?: string } {
    const label = labels.get(targetId);
    return label === undefined ? {} : { label };
  }

  /**
   * 本轮宿主侧异步目标。只有唯一候选才返回；多个候选属于归属不明，
   * 调用方不得用信封自报字段补位。
   *
   * `send_message` 目标只来自**本轮配对成功的** call/result（R2 S14.1）：
   * 仅有 call、无 result、result 为 error 或 `accepted:false` 都不产生目标。
   * call 与 result 两侧目标不同时按归属冲突处理，不产生任何身份（R2 S14.4）。
   */
  readAsyncDispatch(_generation?: number): AsyncDispatchTarget | undefined {
    const dispatches = this.readAsyncDispatches(_generation);
    return dispatches.length === 1 ? dispatches[0] : undefined;
  }

  /** `askSdk` 发 prompt 之前清本轮文本、用量和首 token 时刻。 */
  beginAsk(startedAt: number): void {
    this.assistantText = '';
    this.turnUsage = null;
    this.turnStartedAt = startedAt;
    this.firstTokenMs = null;
    this.receiptCalls = [];
    this.receiptResults = [];
    this.catalogChildren.clear();
    this.registeredJobs.clear();
    this.subagentLabels.clear();
    this.jobLabels.clear();
    this.foregroundNoticeSplicedAfterText = false;
    this.foregroundStructuredReport = false;
    this.foregroundReportItems = undefined;
    this.spontaneousReportItems = undefined;
    this.clearForegroundVoiceReportCalls();
    // 新 ask 是新的归属上下文：本轮 turn/start 还没来，上一轮残留的窗口不能
    // 收纳这中间到达的宿主事实/播报来源（迟到事件在上一轮 turn/end 已关窗）。
    this.apply({ type: 'begin_ask' });
    this.announceEvidences = [];
    this.settledTargetsInTurn.clear();
  }

  /**
   * 发 `session/prompt` 之前：自发轮的尾巴重新武装；对不上轮号的旧尾巴作废。
   * 放手租约留着（还没 `turn/end`），但自发轮不能跟它叠在一起。
   */
  prepareIncomingPrompt(): void {
    this.apply({ type: 'prepare_prompt', spontaneousActive: this.spontaneous.isActive });
    this.spontaneous.reset();
    // 上一自发轮没结完的结构化条目不能跟着新 prompt 一起进下一轮。
    this.spontaneousReportItems = undefined;
  }

  /**
   * 从写票据开始，这一轮进入 `prompting_rpc`。返回的 promise 在 idle 或放手时 resolve。
   *
   * 已放手的旧轮不再有人等：新 ask 接手时先显式 `finish` 它，再 arm。除此之外
   * 任何非空前台都拒绝 arm —— 静默覆盖会把还活着的等待者与票据一起弄丢（S21.8）。
   */
  armForeground(ticket: TurnTicket | null, text: string): Promise<void> {
    if (this.state.foreground.kind === 'detached') {
      this.apply({ type: 'finish' });
    }
    const result = transition(this.state, { type: 'arm', ticket });
    if (!result.accepted) {
      throw new DshError('已有一个前台轮在等 idle，不能重复 arm', { kind: 'not_ready' });
    }
    // 新前台轮开始：上一轮的错误绝不能读进这一轮。放在 accepted 之后，
    // 重复 arm 被拒时不能顺手清掉仍在等 idle 的那一轮的错误。
    this.turnError = null;
    this.foregroundStructuredReport = false;
    this.foregroundReportItems = undefined;
    this.clearForegroundVoiceReportCalls();
    this.state = result.state;
    this.syncSpontaneous();
    this.activeUserText = text;
    return new Promise<void>((resolve) => { this.onIdle = resolve; });
  }

  markAwaitingIdle(): void {
    this.apply({ type: 'awaiting_idle' });
  }

  /**
   * `askSdk` 的 `finally`。只回到 `idle` 或 `detached_running`。
   * 返回值只表示**这一次** ask 被放手了，不表示旧租约已经没了。
   */
  finishForeground(): boolean {
    const result = transition(this.state, { type: 'finish' });
    this.onIdle = null;
    if (!result.accepted) return false;
    this.foregroundReportItems = undefined;
    this.state = result.state;
    this.syncSpontaneous();
    const output = result.output;
    return output !== undefined && output.type === 'finished' ? output.detached : false;
  }

  takeCancelled(): boolean {
    const result = transition(this.state, { type: 'take_cancel' });
    if (!result.accepted) return false;
    this.state = result.state;
    this.syncSpontaneous();
    const output = result.output;
    return output !== undefined && output.type === 'cancel_taken' ? output.cancelled : false;
  }

  noteFirstToken(now: number): void {
    if (this.firstTokenMs === null && this.turnStartedAt > 0) {
      this.firstTokenMs = now - this.turnStartedAt;
    }
  }

  recordUsage(step: TokenUsage): void {
    this.turnUsage = foldStepUsage(this.turnUsage, step);
  }

  /**
   * 停进程、换会话、进程退出、握手换代共用这一处。
   * 只清一轮对话的在途态，不动等待者（调用方还要用它把等待者叫醒）。
   */
  clearTurnState(): void {
    this.state = initialTurnState();
    this.turnError = null;
    this.assistantText = '';
    this.activeUserText = '';
    this.receiptCalls = [];
    this.receiptResults = [];
    this.catalogChildren.clear();
    this.registeredJobs.clear();
    this.subagentLabels.clear();
    this.jobLabels.clear();
    this.subagentNameToIds.clear();
    this.knownSubagentIds.clear();
    this.activeSubagents.clear();
    this.activeJobs.clear();
    this.foregroundNoticeSplicedAfterText = false;
    this.foregroundStructuredReport = false;
    this.leaseStructuredReport = false;
    this.foregroundReportItems = undefined;
    this.leaseReportItems = undefined;
    this.spontaneousReportItems = undefined;
    // `reset()` / stop / 换代：旧会话登记的宿主目标不能再给新会话当来源。
    this.observedHostTargets.clear();
    this.voiceReportCalls.clear();
    // 换代 / reset / stop：旧会话的结算候选不能给新会话的通知当目标。
    this.settledJobs = [];
    this.announceEvidences = [];
    this.settledTargetsInTurn.clear();
    this.spontaneous.suppress(false);
    this.spontaneous.reset();
  }

  /**
   * 放手：**不取消** dsh 那一轮，只把「有人在等它」摘掉。
   *
   * 带了票据而当前票据为 null，或 `{no, gen}` 对不上，直接丢掉。
   * `hasProc === false` 同样是空操作（进程不在，没有可放手的一轮）。
   */
  detachTurn(ticket: TurnTicket | undefined, hasProc: boolean): TurnEffect[] {
    if (!hasProc) return [];
    if (ticket !== undefined && !this.ticketMatches(ticket)) {
      return [{ type: 'log', line: `  放手    票据过期（#${ticket.no}/${ticket.gen}）→ 丢弃` }];
    }
    const result = transition(this.state, {
      type: 'detach',
      userText: this.activeUserText,
      text: this.assistantText.trim(),
    });
    if (!result.accepted) return [];
    this.state = result.state;
    this.syncSpontaneous();
    // 结构化锁存跟着这一轮的答案走：放手后仍须挡住迟到的自由文本。
    this.leaseStructuredReport = this.foregroundStructuredReport;
    this.foregroundStructuredReport = false;
    // 结构化条目也移交租约；没有锁存时清掉旧租约残留，绝不跨轮复用。
    this.leaseReportItems = this.leaseStructuredReport ? this.foregroundReportItems : undefined;
    this.foregroundReportItems = undefined;
    const effects: TurnEffect[] = [];
    if (result.state.lease.kind === 'unbound') {
      // 还没收到 turn/start：下一次 turn/end 就是它的（dsh 串行，不会有别人的）
      effects.push({ type: 'log', line: '  放手    放手的时刻还没开轮 → 认下一次 turn/end' });
    }
    const fire = this.onIdle;
    this.onIdle = null;
    fire?.();
    return effects;
  }

  /**
   * 取消决定。过期票据、没有进程、没有会话、既没主活也没活跃后台目标，都是空操作。
   * 真正发 `session/cancel` 和宽限定时的是门面。
   *
   * - 带票：只取消匹配的前台轮，`childIds` / `jobIds` 恒为空，绝不误杀后台目标。
   * - 无票：收集本轮活跃后台目标；有主活时照常推进取消迁移，只有后台目标时
   *   主相位保持 `idle`（`cancelMain: false`）。
   */
  cancelTurn(input: {
    readonly ticket?: TurnTicket;
    readonly hasProc: boolean;
    readonly sessionId: string | null;
    readonly supported?: boolean;
    readonly targets?: {
      readonly cancelMain?: boolean;
      readonly childIds?: readonly string[];
      readonly jobIds?: readonly string[];
    };
  }): CancelDecision {
    if (input.targets !== undefined) {
      return this.cancelTurnTargets(input, input.targets);
    }
    const waiter = this.onIdle;
    const hasMainWork = waiter !== null || this.state.lease.kind !== 'none';
    const childIds = input.ticket === undefined ? [...this.activeSubagents.keys()] : [];
    const jobIds = input.ticket === undefined ? [...this.activeJobs.keys()] : [];
    if (
      !input.hasProc
      || input.sessionId === null
      || (!hasMainWork && childIds.length === 0 && jobIds.length === 0)
    ) {
      return { type: 'noop' };
    }
    if (input.ticket !== undefined && !this.ticketMatches(input.ticket)) {
      return {
        type: 'stale',
        line: `  取消    票据过期（#${input.ticket.no}/${input.ticket.gen}）→ 丢弃`,
      };
    }
    // 宿主不认 session/cancel：不置位取消态、不丢放手租约、不动相位。
    // 放在 noop / stale 之后：过期票据仍然优先被丢弃。
    if (input.supported === false) {
      return { type: 'unsupported' };
    }
    if (!hasMainWork) {
      // 只有后台目标：没有前台轮可迁移，主相位保持 idle。
      return {
        type: 'cancel',
        sessionId: input.sessionId,
        graceWaiter: null,
        droppedLease: false,
        cancelMain: false,
        childIds,
        jobIds,
      };
    }
    const droppedLease = this.state.lease.kind !== 'none';
    const result = transition(this.state, { type: 'cancel' });
    if (!result.accepted) return { type: 'noop' };
    this.state = result.state;
    this.syncSpontaneous();
    if (droppedLease) {
      this.leaseStructuredReport = false;
      this.leaseReportItems = undefined;
    }
    return {
      type: 'cancel',
      sessionId: input.sessionId,
      graceWaiter: waiter,
      droppedLease,
      cancelMain: true,
      childIds,
      jobIds,
    };
  }

  /**
   * 子集取消：只按显式目标推进，绝不把 `activeSubagents` / `activeJobs` 里的
   * 兄弟目标并进来。`cancelMain !== true` 时主会话前台状态与放手租约原样保留。
   */
  private cancelTurnTargets(
    input: {
      readonly ticket?: TurnTicket;
      readonly hasProc: boolean;
      readonly sessionId: string | null;
      readonly supported?: boolean;
    },
    targets: {
      readonly cancelMain?: boolean;
      readonly childIds?: readonly string[];
      readonly jobIds?: readonly string[];
    },
  ): CancelDecision {
    const wantMain = targets.cancelMain === true;
    const childIds = normalizeCancelIds(targets.childIds);
    const jobIds = normalizeCancelIds(targets.jobIds);
    if (
      !input.hasProc
      || input.sessionId === null
      || (!wantMain && childIds.length === 0 && jobIds.length === 0)
    ) {
      return { type: 'noop' };
    }
    if (input.ticket !== undefined && !this.ticketMatches(input.ticket)) {
      return {
        type: 'stale',
        line: `  取消    票据过期（#${input.ticket.no}/${input.ticket.gen}）→ 丢弃`,
      };
    }
    if (input.supported === false) return { type: 'unsupported' };

    const hasMainWork = this.onIdle !== null || this.state.lease.kind !== 'none';
    if (!wantMain) {
      return {
        type: 'cancel',
        sessionId: input.sessionId,
        graceWaiter: null,
        droppedLease: false,
        cancelMain: false,
        childIds,
        jobIds,
      };
    }
    if (!hasMainWork) {
      if (childIds.length === 0 && jobIds.length === 0) return { type: 'noop' };
      // 主轮目标但当前没有主活：只下发显式子集，主相位保持 idle。
      return {
        type: 'cancel',
        sessionId: input.sessionId,
        graceWaiter: null,
        droppedLease: false,
        cancelMain: false,
        childIds,
        jobIds,
      };
    }

    const waiter = this.onIdle;
    const droppedLease = this.state.lease.kind !== 'none';
    const result = transition(this.state, { type: 'cancel' });
    if (!result.accepted) return { type: 'noop' };
    this.state = result.state;
    this.syncSpontaneous();
    if (droppedLease) {
      this.leaseStructuredReport = false;
      this.leaseReportItems = undefined;
    }
    return {
      type: 'cancel',
      sessionId: input.sessionId,
      graceWaiter: waiter,
      droppedLease,
      cancelMain: true,
      childIds,
      jobIds,
    };
  }

  /** 活跃目标当前单调版本号：供门面在发起取消 RPC 前留快照，避免迟到确认误删重派目标。 */
  readActiveTargetSeq(): number {
    return this.activeTargetSeq;
  }

  /** 清空活跃子代理与作业（`session/fork` 切换主会话 ID 时调用，避免旧目标串到新会话）。 */
  clearActiveTargets(): void {
    this.activeSubagents.clear();
    this.activeJobs.clear();
    this.subagentNameToIds.clear();
    this.knownSubagentIds.clear();
    // 换主会话：上一个会话登记的目标不能再给新会话的汇报当来源。
    this.observedHostTargets.clear();
  }

  /** 宿主确认已中断的子代理：从活跃集合移除；给了 `maxSeq` 时只删不晚于该版本的条目。 */
  forgetActiveSubagents(childIds: readonly string[], maxSeq?: number): void {
    for (const childId of childIds) {
      const seq = this.activeSubagents.get(childId);
      if (seq !== undefined && (maxSeq === undefined || seq <= maxSeq)) {
        this.activeSubagents.delete(childId);
      }
    }
  }

  /** 宿主确认已终止的后台作业：从活跃集合移除；给了 `maxSeq` 时只删不晚于该版本的条目。 */
  forgetActiveJobs(jobIds: readonly string[], maxSeq?: number): void {
    for (const jobId of jobIds) {
      const seq = this.activeJobs.get(jobId);
      if (seq !== undefined && (maxSeq === undefined || seq <= maxSeq)) {
        this.activeJobs.delete(jobId);
      }
    }
  }

  private markSubagentActive(childId: string): void {
    this.activeTargetSeq += 1;
    this.activeSubagents.set(childId, this.activeTargetSeq);
  }

  private markJobActive(jobId: string): void {
    this.activeTargetSeq += 1;
    this.activeJobs.set(jobId, this.activeTargetSeq);
  }

  /** 取消宽限到期：等待者还是当初那个才叫醒。 */
  releaseGrace(waiter: (() => void) | null): void {
    if (waiter !== null && this.onIdle === waiter) {
      this.onIdle = null;
      waiter();
    }
  }

  /** 当前代进程退出：把还在等 idle 的那一轮放开。`clearTurnState` 不清这个槽。 */
  wakeIdle(): void {
    if (this.onIdle === null) return;
    const fire = this.onIdle;
    this.onIdle = null;
    fire();
  }

  /**
   * 认轮次边界。子会话（对不上 `openSessionId`）直接丢掉。
   */
  observeTurnBoundary(
    event: Record<string, unknown>,
    eventSessionId: unknown,
    openSessionId: string | null,
    hasAnnounce: boolean,
    generation?: number,
  ): TurnEffect[] {
    const type = typeof event['type'] === 'string' ? event['type'] : '';
    if (type !== 'turn/start' && type !== 'turn/end') return [];
    if (!isMainSession(eventSessionId, openSessionId)) return [];
    const data = event['data'] as Record<string, unknown> | undefined;
    const turn = typeof data?.['turn'] === 'number' ? data['turn'] : null;
    if (type === 'turn/start') {
      this.noteTurnStart(turn, generation);
      return [];
    }
    return this.noteTurnEnd(turn, data, hasAnnounce);
  }

  /** `turn/start`：开到达窗口，并把轮号安到前台、放手租约或吞尾上，三处不会抢同一个号。 */
  noteTurnStart(turn: number | null, generation?: number): void {
    // 新一轮开始：上一轮的错误（含对不上轮号的迟到错误）不能留到这一轮。
    this.turnError = null;
    // 新一轮的来源还没到（`user/message` 随后写）；上一轮的证据不能留到这一轮。
    this.announceEvidences = [];
    const prevCurrentTurn = this.state.currentTurn;
    const prevTailKind = this.state.tail.kind;
    // 不带 `turn` 的宿主事实/播报来源只能落在这个窗口里（真实宿主的事件不带 turn）。
    this.apply({ type: 'turn_start', turn, generation: generation ?? null });
    // 只有真正开了新的前台/自发轮才清掉前台结构化锁存：旧自发轮吞尾、放手租约自身开轮
    // 以及同一轮重复到达的 turn/start 都不得破坏已锁存的权威汇报。
    const lease = this.state.lease;
    const leaseOwnStart = lease.kind === 'bound' && turn !== null && lease.turn === turn;
    const swallowedOldTurn = prevTailKind === 'awaiting_old_turn_start';
    const duplicateSameTurn = turn !== null && prevCurrentTurn === turn;
    if (!leaseOwnStart && !swallowedOldTurn && !duplicateSameTurn) {
      this.foregroundStructuredReport = false;
      this.clearForegroundVoiceReportCalls();
    }
  }

  /**
   * `turn/end`：关掉这一轮的到达窗口；轮号对得上才结算租约。
   *
   * 新前台轮已经开始时，不再武装会吞掉它 idle 的尾巴。
   */
  noteTurnEnd(
    turn: number | null,
    data: Record<string, unknown> | undefined,
    hasAnnounce: boolean,
  ): TurnEffect[] {
    // 只把错误记到它真正所属的当前轮（前台或自发轮）：旧轮迟到、已被新轮顶掉、
    // 放手租约都不能污染下一轮。记账发生在 apply 之前，`turn_end` 一执行前台就变成
    // `ended`，那时再判归属已经晚了。
    const spontaneousOwnsError = this.spontaneous.isActive
      && (turn === null
        ? this.state.currentTurn === null
        : this.state.currentTurn === turn);
    if (this.turnOwnsError(turn) || spontaneousOwnsError) {
      const error = turnErrorFromReason(data);
      if (error !== null) this.turnError = error;
    }
    // 窗口先关：同一轮后续到达的宿主事实/播报来源不能再算进来。
    const result = this.apply({ type: 'turn_end', turn });
    const output = result.output;
    if (output === undefined || output.type !== 'lease_settled') return [];
    // 租约已结算：结构化锁存与条目随答案一起交出去，不能带到下一轮。
    // 原始条目在此按最新的宿主目标表与别名表过滤，晚到的 `subagent/catalog` 可正确归因。
    this.leaseStructuredReport = false;
    const rawReportItems = this.leaseReportItems;
    this.leaseReportItems = undefined;
    const reportItems = rawReportItems === undefined
      ? undefined
      : filterReportItems(rawReportItems, this.observedHostTargets, this.subagentNameToIds);

    const userText = output.lease.userText;
    const text = output.lease.text.trim();
    if (text === '') return [];
    // 回注记忆先于「要不要补播」：答案是真的，用户听没听到是另一回事。
    // `onIdle === null` 表示没有新一轮在等 → 下面会走播报，用户能听到。
    const willSpeak = this.onIdle === null && hasAnnounce;
    const effects: TurnEffect[] = [
      { type: 'detached-answer', userText, answer: text, spoken: willSpeak },
    ];
    if (this.onIdle !== null) {
      effects.push({ type: 'log', line: '  放手    答案回来时用户已经问了新问题 → 不补播（已回注记忆）' });
      return effects;
    }
    if (hasAnnounce) {
      const reason = data?.['reason'] as Record<string, unknown> | undefined;
      const kind = typeof reason?.['kind'] === 'string' ? reason['kind'] : '';
      effects.push({
        type: 'log',
        line: `  放手    委派轮跑完了${kind === '' ? '' : `（${kind}）`} → 答案转成播报`,
      });
      effects.push({ type: 'announce', text, ...(reportItems === undefined ? {} : { reportItems }) });
    }
    return effects;
  }

  /** 与 `transition(assistant_text)` 同一归属判据，用于写入前检查结构化锁存。 */
  private assistantTextLandsOnLease(turn: number | null): boolean {
    const foreground = this.state.foreground;
    const lease = this.state.lease;
    const foregroundOwns = foreground.kind === 'armed'
      && foreground.turn !== null
      && turn === foreground.turn;
    if (lease.kind === 'none' || foregroundOwns) return false;
    if (lease.kind === 'bound') return turn === lease.turn;
    return foreground.kind !== 'armed'
      && foreground.kind !== 'ended'
      && this.state.tail.kind === 'none';
  }

  /**
   * 这条 `assistant/message` 归放手租约（写租约正文）还是前台轮。
   *
   * @returns `true` = 写进了前台 `assistantText`，调用方可以累加 usage / 首 token
   */
  acceptAssistantText(data: Record<string, unknown> | undefined, text: string): boolean {
    const raw = data?.['turn'];
    const explicit = typeof raw === 'number' ? raw : null;
    // 结构化汇报一旦锁存，同一目标后续到达的自由文本不得覆盖或拼接。租约必须在
    // `apply` 之前拦住，否则会先把 `lease.text` 冲掉；前台/自发仍需按 `apply` 返回
    // 归属结果，好让调用方继续记账 usage 而不改写已锁存的 `assistantText`。
    if (this.assistantTextLandsOnLease(explicit ?? this.state.currentTurn)) {
      if (this.leaseStructuredReport) return false;
    }
    const result = this.apply({ type: 'assistant_text', text, turn: explicit });
    const output = result.output;
    if (output === undefined || output.type !== 'assistant_routed') return false;
    if (output.to !== 'foreground') return false;
    if (this.foregroundStructuredReport) return true;
    // S1/S4：已有实质正文时，后续清洗后无可播内容的消息不能把正文冲掉。
    // - 自发轮：多步追加，不是后一条覆盖前一条（S1）；
    // - 前台轮：宿主通知被拼在正文之后（S4），或正文是合法任务信封且本轮没有
    //   新的异步派发目标（S4 条件 3）；
    // - 其余前台轮保持既有覆盖语义；新派发只看宿主事件。
    if (hasSubstantiveText(this.assistantText) && !hasSubstantiveText(text)) {
      if (
        this.spontaneous.isActive
        || this.foregroundNoticeSplicedAfterText
        || (hasResolvedTaskEnvelope(this.assistantText) && this.readAsyncDispatches().length === 0)
      ) {
        return true;
      }
    }
    // S10.1b：自发轮的多条 assistant/message 是同一轮的多步结论，不能后一条
    // 覆盖前一条。只在这个分支做合并；前台轮与单步自发轮的原有语义不变。
    if (
      this.spontaneous.isActive
      && (hasSubstantiveText(this.assistantText)
        || splitLeadingControlTags(this.assistantText).header !== '')
      && hasSubstantiveText(text)
    ) {
      const merged = mergeSpontaneousAssistantText(this.assistantText, text);
      if (merged !== null) this.assistantText = merged;
      return true;
    }
    this.assistantText = text;
    return true;
  }

  /**
   * 主会话宿主通知被拼在前台正文之后（S4）。
   *
   * 只认三类通知来源；前台已武装且已有实质正文时置位。停止通知与完成/进度
   * 通知走的是同一判据（`observeHostCancellation` / `observeAnnouncementSource`
   * 都会调用，置位幂等）。
   */
  private noteForegroundHostNotice(data: Record<string, unknown> | undefined): void {
    const source = recordField(data, 'source');
    const kind = stringField(source, 'kind');
    if (kind !== 'subagent-settled' && kind !== 'agent-message' && kind !== 'tool-jobs') return;
    if (this.state.foreground.kind !== 'armed') return;
    if (!hasSubstantiveText(this.assistantText)) return;
    this.foregroundNoticeSplicedAfterText = true;
  }

  /**
   * 主会话的 `session.status`，带上「这次 idle 算不算数」的结论。
   *
   * - 子会话：什么都不过。
   * - 被旧轮尾巴占着的 `idle`：吞掉一次，`swallowed = true`；若这条尾巴其实已被
   *   新前台轮顶掉（`superseded`），解除保护后照常处理。
   * - 还有未结的放手租约：照旧推进自发轮与等待者，但归属有重叠歧义，
   *   `settledIdle = false`，超时宽限等待者不能据此提前复用子进程。
   * - 其余有效 `idle`：`settledIdle = true`。
   */
  consumeStatusOutcome(
    status: string,
    eventSessionId: unknown,
    openSessionId: string | null,
    payload?: { readonly reason?: unknown; readonly error?: unknown },
  ): StatusOutcome {
    if (!isMainSession(eventSessionId, openSessionId)) {
      return { effects: [], swallowed: false, settledIdle: false };
    }
    // 有的宿主把本轮错误挂在 `session.status` 而不是 `turn/end.reason`：
    // 前台轮或自发轮还在等 idle 时同样要记下来，交给 `askSdk` / 自发轮结算透传。
    if (this.hasActiveForeground() || this.spontaneous.isActive) {
      const error = turnErrorFromStatusPayload(payload);
      if (error !== null) this.turnError = error;
    }
    if (status === 'idle') {
      const result = this.apply({ type: 'status_idle' });
      const output = result.output;
      const swallowed = output !== undefined && output.type === 'idle' ? output.swallowed : false;
      if (swallowed) {
        // 这是被顶掉的旧轮自己的 idle，不是当前前台轮的收尾：不叫醒任何人。
        return { effects: [], swallowed: true, settledIdle: false };
      }
    }
    // 在推进等待者之前记下：租约一旦结清就不能再用来判断这次 idle 的归属。
    const hasDetachedLease = this.state.lease.kind !== 'none';
    const sessionId = typeof eventSessionId === 'string' ? eventSessionId : '';
    const effects = this.consumeMainStatus(status, sessionId);
    return {
      effects,
      swallowed: false,
      settledIdle: status === 'idle' && !hasDetachedLease,
    };
  }

  /** 既有签名保持不变：只取效果，不暴露吞尾/结算结论。 */
  consumeStatus(
    status: string,
    eventSessionId: unknown,
    openSessionId: string | null,
  ): TurnEffect[] {
    return this.consumeStatusOutcome(status, eventSessionId, openSessionId).effects;
  }

  /** 已经通过会话与吞尾守卫的主会话状态。 */
  private consumeMainStatus(status: string, sessionId: string): TurnEffect[] {
    if (this.state.lease.kind !== 'none') {
      this.syncSpontaneous();
      if (status === 'idle' && this.onIdle !== null) {
        const fire = this.onIdle;
        this.onIdle = null;
        fire();
      }
      return [];
    }
    const waiting = this.onIdle !== null;
    const verdict = this.spontaneous.onStatus(status, waiting);
    if (verdict === 'begin') {
      // 自发轮次开始：清掉上一轮的残留文本，否则会把旧回复当成本次结果播出去
      this.assistantText = '';
      this.foregroundStructuredReport = false;
      this.foregroundReportItems = undefined;
      this.spontaneousReportItems = undefined;
      this.clearForegroundVoiceReportCalls();
      return [{ type: 'log', line: '[sdk] 后台任务结算 → agent 自发开了一轮（不是我们催的）' }];
    }
    if (verdict === 'settle') {
      const text = this.assistantText.trim();
      this.assistantText = '';
      this.foregroundStructuredReport = false;
      this.foregroundReportItems = undefined;
      const rawReportItems = this.spontaneousReportItems;
      this.spontaneousReportItems = undefined;
      this.clearForegroundVoiceReportCalls();
      // 整批取走并清空：同一轮的多条宿主通知都要交给播报出口，不能后覆盖前。
      const evidences = this.announceEvidences;
      this.announceEvidences = [];
      // 结构化条目的来源只认本轮**终局**宿主证据；进度消息、旧轮 child-old 与
      // 模型编造的 ID 一律剥离。`voice_report` 与 `user/message` 到达次序不影响结果。
      const reportItems = rawReportItems === undefined
        ? undefined
        : filterReportItems(
            rawReportItems,
            new Set(
              evidences
                .filter((item) => item.isProgress !== true)
                .map((item) => item.targetId.trim())
                .filter((targetId) => targetId !== ''),
            ),
            this.subagentNameToIds,
          );
      // 主证据优先选终局（非进度）；全是进度时退到最后一个，保证不丢归属。
      const evidence = evidences.find((item) => item.isProgress !== true)
        ?? evidences[evidences.length - 1];
      // A-S3.2：清洗后无可播内容的自发轮不产出 announce。正常结束记一条 noop，
      // 让「空回调」在日志里可见；本轮有错误时沿用既有错误日志，不再记 noop。
      if (!hasSubstantiveText(text)) {
        return this.turnError === null
          ? [{ type: 'log', line: `callback_turn_empty_noop session=${sessionId}` }]
          : [];
      }
      return [{
        type: 'announce',
        text,
        ...(evidence === undefined ? {} : { evidence }),
        ...(evidences.length === 0 ? {} : { evidences }),
        ...(reportItems === undefined ? {} : { reportItems }),
      }];
    }
    if (status === 'idle' && this.onIdle !== null) {
      const fire = this.onIdle;
      this.onIdle = null;
      fire();
    }
    return [];
  }

  /**
   * 传入的票据是不是「当前正在臂上的那一轮」。
   *
   * 票据为 null 时一律不是：轮次已经收尾（或还没写上票据），过期票据不能靠这个空窗放行。
   */
  private ticketMatches(ticket: TurnTicket): boolean {
    const active = this.readTicket();
    return active !== null && ticket.no === active.no && ticket.gen === active.gen;
  }

  /** 有放手租约时按住自发轮，没有时放开。 */
  private syncSpontaneous(): void {
    this.spontaneous.suppress(this.state.lease.kind !== 'none');
  }
}
