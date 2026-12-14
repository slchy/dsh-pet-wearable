/**
 * 会话公开类型，以及门面管道与轮次机之间的事件 / 效果。
 *
 * 效果是显式数据：轮次机不持有 `DshSession`，也不直接碰播报回调。
 */
import type { TokenUsage } from './usage.ts';
import type { SessionToolReceipt } from '../subagent-continuation.ts';

/** 自发播报通知的宿主来源类别。 */
export type AnnounceSourceKind = 'tool-jobs' | 'agent-message' | 'subagent-settled';

/** 宿主原生结算事件携带的执行终态。 */
export type HostSettledStatus = 'completed' | 'failed';

/** 宿主原生终局事件（`job/settled` 或 `subagent.finished`），用于即时落执行账。 */
export interface HostSettledEvent {
  readonly targetId: string;
  readonly kind: 'job' | 'continuable_subagent';
  readonly status: HostSettledStatus;
  readonly detail?: string;
}

/** 宿主原生取消/中止事件（`subagent.finished(aborted|cancelled)`、`subagent-settled` 停止通知、`job/settled(kill)`）。 */
export interface HostCancelledEvent {
  readonly targetId: string;
  readonly kind: 'job' | 'continuable_subagent';
  readonly reason: string;
}

/** 活跃子代理/后台任务的只读进度事件（不结算账本、不改终态）。 */
export interface HostProgressEvent {
  readonly targetId: string;
  readonly stage: string;
  readonly toolName?: string;
}

/** 工具名归类：按标识符边界匹配，先看搜索/抓取，再按读、写、命令、子任务、MCP 兜底。 */
function stageForToolName(toolName: string): string {
  const name = toolName.trim().toLowerCase();
  if (/(?:^|[^a-z0-9])(?:search|fetch|web|curl|http|browse|weather|bangumi)(?:$|[^a-z0-9])/u.test(name)) {
    return '搜索资料';
  }
  if (/(?:^|[^a-z0-9])(?:read|read_file|view_file|grep|ripgrep|glob|find|ls|list_dir)(?:$|[^a-z0-9])/u.test(name)) {
    return '查阅资料';
  }
  if (/(?:^|[^a-z0-9])(?:write|write_file|edit|edit_file|patch|apply_patch)(?:$|[^a-z0-9])/u.test(name)) {
    return '修改文件';
  }
  if (/(?:^|[^a-z0-9])(?:bash|pwsh|shell|exec|run_command|terminal)(?:$|[^a-z0-9])/u.test(name)) {
    return '运行命令';
  }
  if (/(?:^|[^a-z0-9])(?:subagent|subagent_fork|send_message)(?:$|[^a-z0-9])/u.test(name)) {
    return '协调子任务';
  }
  if (name.startsWith('mcp__')) return '查询工具';
  return '调用工具';
}

/** 将子代理 `session.event` 映射为简洁中文阶段词（无进展意义时返回 null）。 */
export function stageFromSubagentEvent(
  type: string,
  data: Record<string, unknown> | null | undefined,
): { readonly stage: string; readonly toolName?: string } | null {
  if (type === 'step/start') {
    if (data !== undefined && (data === null || typeof data !== 'object' || Array.isArray(data))) {
      return null;
    }
    const step = data?.['step'];
    if (step !== undefined && step !== 1) return null;
    return { stage: '开始分析' };
  }
  if (type !== 'tool/call') return null;
  if (data === null || typeof data !== 'object' || Array.isArray(data)) return null;
  let toolName: string | undefined;
  for (const key of ['name', 'tool', 'toolName'] as const) {
    const value = data[key];
    if (typeof value !== 'string' || value.trim() === '') continue;
    toolName = value;
    break;
  }
  if (toolName === undefined) return null;
  return { stage: stageForToolName(toolName), toolName };
}

/** 宿主侧观察到的异步目标身份（不是 child 自报的信封字段）。 */
export interface HostAsyncTarget {
  readonly targetId: string;
  /** 证据来自哪类宿主事件；只用于诊断，匹配只认 targetId。 */
  readonly kind?: 'job' | 'continuable_subagent';
  /** 触发该证据的宿主 `user/message.source.kind`。 */
  readonly sourceKind?: AnnounceSourceKind;
  /** 宿主 `user/message.data.id`（UUID），用于宿主级幂等键。 */
  readonly noticeId?: string;
  /** 活跃子代理尚未 `subagent.finished` 前发出的中间进度消息（不得结算 attempt）。 */
  readonly isProgress?: boolean;
  /** 宿主原生结算事件给出的成败态（`completed` / `failed`）。 */
  readonly status?: HostSettledStatus;
}

/** 自发播报轮带的宿主证据：这条结果对应哪个 child / job。 */
export type AnnounceEvidence = HostAsyncTarget;

/** `voice_report` 经宿主解析与校验后的单条结构化汇报项。 */
export interface StructuredReportItem {
  readonly speech: string;
  /** 宿主校验通过的原始异步目标 ID 列表（`childId` / `jobId`），未命中宿主登记表的模型伪造 ID 一律剥离。 */
  readonly targetIds?: readonly string[];
}

/** 单条宿主侧异步派发目标（来自本轮可核验的 subagent / job 宿主事件）。 */
export interface AsyncDispatchTarget {
  readonly targetId: string;
  readonly childId?: string;
  readonly parentSessionId?: string;
  readonly kind: 'job' | 'continuable_subagent';
  /** 宿主事件携带的独立子任务标签（`subagent/catalog.label` / `job/registered.label`）。 */
  readonly label?: string;
}

/**
 * 合法宿主异步目标的唯一判据（A-S2.9）。
 *
 * `targetId` 去空白后必须非空，且 `kind` 只能是被收编的两类宿主目标。
 * agent / Live / Cascade 的收编判定都走这里，不再各自抄一份条件。
 */
export function isLegalHostAsyncTarget(target: AsyncDispatchTarget): boolean {
  return target.targetId.trim() !== ''
    && (target.kind === 'job' || target.kind === 'continuable_subagent');
}

/**
 * 宿主派发标签的唯一边界规范化（S3-1）。
 *
 * 只接受非空字符串：任意空白（含 `\t` / `\r` / `\n` / 全角空格）折叠成单个
 * ASCII 空格并 `trim()`；按 Unicode 码点截断到 60，绝不劈开代理对 / emoji；
 * 无效值统一返回 `undefined`，调用方据此**省略** `label` 键。
 */
export function normalizeDispatchLabel(value: unknown): string | undefined {
  if (typeof value !== 'string') return undefined;
  const text = value.replace(/[\s\u0085]+/gu, ' ').trim();
  if (text === '') return undefined;
  const points = [...text];
  const clipped = (points.length > 60 ? points.slice(0, 60).join('') : text).trim();
  return clipped === '' ? undefined : clipped;
}

export interface AskResult {
  text: string;
  toolReceipts?: readonly SessionToolReceipt[];
  /** 本次实际使用的会话 id（新会话时是刚拿到的） */
  sessionId: string | null;
  usage: TokenUsage | null;
  durationMs: number;
  /** 首个输出 token 的耗时（ms）。没有流式钩子时缺席 —— 缺了记 undefined，不拿 0 冒充 */
  firstTokenMs?: number;
  /** 是否沿用了已有会话 */
  resumed: boolean;
  /**
   * 这一轮被**放手**了（见 `detachTurn`）：dsh 还在跑，答案之后从播报口出来。
   *
   * 上层看到它就别把空 `text` 当失败 —— 那只是「这一轮不再等它」。
   */
  detached?: boolean;
  /**
   * 本轮由宿主事件观察到的异步目标：本轮**匹配成功**的 `send_message`
   * tool/result（resultObserved、非 error、非 accepted:false），或本轮的
   * `job/registered` / `subagent/catalog`。是否异步移交只由这些结构化目标推导；
   * 缺失时调用方不得用信封自报字段补位，也不得从上一轮或旧 SDK 代次的事件补。
   *
   * 真实宿主的 `job/registered` / `subagent/catalog` 不带 `turn`，按当前 SDK
   * 代次与本轮 `turn/start` → `turn/end` 的到达窗口归属；窗口外迟到的事件不算。
   */
  asyncTargetId?: string;
  asyncChildId?: string;
  asyncParentSessionId?: string;
  asyncKind?: 'job' | 'continuable_subagent';
  /** 本轮观测到的全部宿主侧异步派发目标（含单轮多 subagent 并发扇出）。 */
  readonly asyncDispatches?: readonly AsyncDispatchTarget[];
  /** 本轮经宿主校验的 `voice_report` 结构化汇报条目（缺省表示非结构化汇报）。 */
  readonly reportItems?: readonly StructuredReportItem[];
}

/**
 * 随提示一起下发的图片（ACP `image` content block）。
 *
 * 实测（2026-11-06）：`deepseek-flash` 的 `input_modalities` 是 `["text","image"]`，
 * 而 dsh 的 ACP 层本来就支持 image 块，mimeType 只收
 * png / jpeg / webp / gif，且 data 必须是**标准 base64**（不能带 `data:` 前缀）。
 */
export interface ImageAttachment {
  mimeType: 'image/png' | 'image/jpeg' | 'image/webp' | 'image/gif';
  /** 标准 base64，不带 data URL 前缀 */
  data: string;
}

export interface SessionOptions {
  /**
   * dsh 可执行文件。服务器上 `~/node22/bin` 只在交互式 zsh 的 PATH 里，
   * 非交互式（systemd / ssh 命令）拿不到，所以建议用 DSH_BIN 指定绝对路径。
   */
  program?: string;
  /** 固定工作目录：既是 dsh 的 cwd，也是沙箱的 workspaceRoot */
  workDir: string;
  /**
   * 会话 id 的持久化位置。不给就看环境变量 `VOICE_AGENT_SESSION`，
   * 再没有才是 ~/.voice-agent/session.json（见文件头：第二个实例必须换路径）。
   */
  sessionFile?: string;
  timeoutMs?: number;
  /** 超时后取消在途轮并等待 idle 的宽限期（毫秒，缺省 2000 ms）。 */
  readonly cancelGraceMs?: number;
  /** 额外的 profile patch 文件（用于挂 MCP 工具等） */
  patch?: string;
  log?: (line: string) => void;
  /**
   * 调用方式。
   *
   * - `headless`：每轮起一个新进程（`dsh headless --json`），简单但每轮多 2–3 s 冷启动。
   * - `sdk`：一个常驻进程通过 stdio JSON-RPC 服务多轮（`dsh --profile sdk`），
   *   省掉进程启动与会话重加载。会话 id 由客户端指定，所以首次自己生成。
   */
  mode?: 'headless' | 'sdk';
  /** sdk 模式必填：provider 路由，实测为 deepseek-official */
  provider?: string;
  /** sdk 模式必填：模型名。实测可用 deepseek-flash / deepseek-v4-pro */
  model?: string;
  /**
   * 流式门槛：这么多 token 之内不流式，超了才把缓冲一次性放出去。
   *
   * 默认 20 —— 语音回复的中位长度就在这附近，短答走流式只会多几次 TTS 调用。
   */
  liveTokenThreshold?: number;
}

/**
 * `DshError` 的稳定机器分类。调用方只认这个字段，**绝不看 message**：
 * 同一类错误换个语言/换个措辞（甚至文案里带“超时/未就绪”）都不能改变分类。
 *
 * - `rpc`：宿主明确回了 JSON-RPC error（请求有没有生效由方法语义决定）
 * - `timeout`：请求或单轮等待超时（结果未知）
 * - `disconnected`：SDK 子进程退出 / 传输断开（结果未知）
 * - `not_ready`：进程或 stdio 不可用，请求根本没发出去
 * - `empty_answer`：请求成功但没有任何文本
 * - `turn_error`：宿主 `turn/end` / `session.status` 明确回报本轮错误
 */
export type DshErrorKind =
  | 'rpc'
  | 'timeout'
  | 'disconnected'
  | 'not_ready'
  | 'empty_answer'
  | 'turn_error';

/** 与 {@link DshErrorKind} 一一对应的稳定码，便于日志/跨进程比较。 */
export type DshErrorCode =
  | 'DSH_RPC_ERROR'
  | 'DSH_TIMEOUT'
  | 'DSH_DISCONNECTED'
  | 'DSH_NOT_READY'
  | 'DSH_EMPTY_ANSWER'
  | 'DSH_TURN_ERROR';

const CODE_BY_KIND: Readonly<Record<DshErrorKind, DshErrorCode>> = {
  rpc: 'DSH_RPC_ERROR',
  timeout: 'DSH_TIMEOUT',
  disconnected: 'DSH_DISCONNECTED',
  not_ready: 'DSH_NOT_READY',
  empty_answer: 'DSH_EMPTY_ANSWER',
  turn_error: 'DSH_TURN_ERROR',
};

export interface DshErrorOptions {
  readonly kind?: DshErrorKind;
  /** 不传时从 `kind` 推导；两者都传时以传进来的为准。 */
  readonly code?: DshErrorCode;
  readonly cause?: unknown;
  /** 宿主 `turn/end` / `session.status` 错误里带的 HTTP / 业务状态码（若有）。 */
  readonly status?: number;
  /** 宿主错误里的远端错误码（若有；可能是字符串或数字）。 */
  readonly remoteCode?: string | number;
}

/**
 * 会话层公共错误。
 *
 * 构造签名向后兼容：`new DshError(message)` 仍然可用，只是没有结构分类。
 * 生产抛错点按场景填 `kind`（同时得到稳定 `code`），**不要把 message 当分类器**。
 */
export class DshError extends Error {
  readonly kind: DshErrorKind | undefined;
  readonly code: DshErrorCode | undefined;
  readonly status: number | undefined;
  readonly remoteCode: string | number | undefined;

  constructor(message: string, options: DshErrorOptions = {}) {
    super(message, options.cause === undefined ? undefined : { cause: options.cause });
    this.kind = options.kind;
    this.code = options.code ?? (options.kind === undefined ? undefined : CODE_BY_KIND[options.kind]);
    this.status = options.status;
    this.remoteCode = options.remoteCode;
  }
}

/**
 * 主会话一轮的相位。`askSdk` 的 `finally` 只按它归位：
 * `session/prompt` 抛错时不能把 `onIdle` 留在槽上，否则 `isBusy()` 永远为真。
 *
 * - `idle`：没有在等的主轮，也没有放手后还在跑的委派轮
 * - `prompting_rpc`：正在等 `session/prompt` 的响应
 * - `awaiting_idle`：prompt 已被接受，在等这条主会话的 `idle`
 * - `detached_running`：调用方已经放手，dsh 那一轮还在跑
 */
export type DshTurnPhase = 'idle' | 'prompting_rpc' | 'awaiting_idle' | 'detached_running';

/** 轮次机交给门面执行的效果。机器自己不调用播报回调。 */
export type TurnEffect =
  | { readonly type: 'log'; readonly line: string }
  | {
    readonly type: 'detached-answer';
    readonly userText: string;
    readonly answer: string;
    readonly spoken: boolean;
  }
  | {
    readonly type: 'announce';
    readonly text: string;
    readonly evidence?: AnnounceEvidence;
    readonly evidences?: readonly AnnounceEvidence[];
    readonly reportItems?: readonly StructuredReportItem[];
  };

/** `cancelTurn` 的决定。RPC 与宽限定时由门面执行。 */
export type CancelDecision =
  | { readonly type: 'noop' }
  | { readonly type: 'stale'; readonly line: string }
  | { readonly type: 'unsupported' }
  | {
    readonly type: 'cancel';
    readonly sessionId: string;
    readonly graceWaiter: (() => void) | null;
    readonly droppedLease: boolean;
    readonly cancelMain: boolean;
    readonly childIds: readonly string[];
    readonly jobIds: readonly string[];
  };

/** sdk 解析后交回门面的 JSON-RPC 通知。响应在传输层就地结算。 */
export interface JsonRpcNotice {
  readonly method: string;
  readonly params: Record<string, unknown>;
}

export interface SessionEventFrame {
  readonly kind: 'event';
  readonly sessionId: string;
  readonly type: string;
  readonly seq: number | null;
  readonly inserted: number;
  readonly data: Record<string, unknown> | undefined;
  readonly event: Record<string, unknown>;
}

export interface SessionStatusFrame {
  readonly kind: 'status';
  readonly sessionId: unknown;
  readonly status: string;
  /** 宿主回报的本轮结束原因（`{ kind: 'error', error }` 等），原样保留。 */
  readonly reason?: unknown;
  /** 宿主 `session.status` 直接携带的错误 payload（若有）。 */
  readonly error?: unknown;
}

export interface SessionSubagentStartedFrame {
  readonly kind: 'subagent_started';
  readonly parentSessionId: string;
  readonly childSessionId: string;
}

export interface SessionSubagentFinishedFrame {
  readonly kind: 'subagent_finished';
  readonly parentSessionId: string;
  readonly childSessionId: string;
  readonly agentId?: string;
  readonly status?: string;
  readonly stopReason?: string;
  readonly lastAssistantMessage?: string;
}

export type SessionFrame =
  | SessionEventFrame
  | SessionStatusFrame
  | SessionSubagentStartedFrame
  | SessionSubagentFinishedFrame;

function asRecord(value: unknown): Record<string, unknown> | undefined {
  if (value === null || typeof value !== 'object' || Array.isArray(value)) return undefined;
  return value as Record<string, unknown>;
}

/** 非空白字符串；缺失、类型不对或 trim 后为空都返回 undefined。 */
function nonEmptyString(value: unknown): string | undefined {
  if (typeof value !== 'string') return undefined;
  const trimmed = value.trim();
  return trimmed === '' ? undefined : trimmed;
}

/** `assistantMessageText` 的递归深度上限：宿主载荷不可信，绝不无界下钻。 */
const ASSISTANT_MESSAGE_MAX_DEPTH = 8;

/**
 * `subagent.finished.lastAssistantMessage` 可能是字符串、文本块数组，或带
 * `content` / `text` 的嵌套消息对象；只在非空时带回。
 *
 * 数组只收 `{ type: 'text', text: string }` 块，逐块 `nonEmptyString` 后用
 * `'\n'` 拼接 —— 既不会把相邻文本块无分隔粘在一起，也不会混入图片块或空串。
 * 普通对象优先递归读 `content`（字符串或块数组），其次读非空 `text`。
 * `depth` / `visiting` 只防宿主给出环或超深嵌套：沿当前递归路径判断，退出时释放。
 */
function assistantMessageText(
  value: unknown,
  depth = 0,
  visiting: WeakSet<object> = new WeakSet<object>(),
): string | undefined {
  if (typeof value === 'string') return nonEmptyString(value);
  if (Array.isArray(value)) {
    const parts: string[] = [];
    for (const block of value) {
      const item = asRecord(block);
      if (item === undefined || item['type'] !== 'text') continue;
      const text = nonEmptyString(item['text']);
      if (text !== undefined) parts.push(text);
    }
    return parts.length === 0 ? undefined : parts.join('\n');
  }
  if (depth >= ASSISTANT_MESSAGE_MAX_DEPTH) return undefined;
  const record = asRecord(value);
  if (record === undefined || visiting.has(record)) return undefined;
  visiting.add(record);
  try {
    const content = assistantMessageText(record['content'], depth + 1, visiting);
    if (content !== undefined) return content;
    return nonEmptyString(record['text']);
  } finally {
    visiting.delete(record);
  }
}

/** 只认出主会话的几类通知。别的方法、坏帧都丢掉。 */
export function classifySessionFrame(note: JsonRpcNotice): SessionFrame | null {
  if (note.method === 'subagent.started') {
    const parentSessionId = nonEmptyString(note.params['parentSessionId']);
    const childSessionId = nonEmptyString(note.params['childSessionId']);
    if (parentSessionId === undefined || childSessionId === undefined) return null;
    return { kind: 'subagent_started', parentSessionId, childSessionId };
  }
  if (note.method === 'subagent.finished') {
    const parentSessionId = nonEmptyString(note.params['parentSessionId']);
    const childSessionId = nonEmptyString(note.params['childSessionId']);
    if (parentSessionId === undefined || childSessionId === undefined) return null;
    const agentId = nonEmptyString(note.params['agentId']);
    const status = nonEmptyString(note.params['status']);
    const stopReason = nonEmptyString(note.params['stopReason']);
    const lastMsg = assistantMessageText(note.params['lastAssistantMessage']);
    // 宿主有时把多项目结论只放在 `summary` / `result`；它们是 `lastAssistantMessage`
    // 之外的候选来源，但绝不能覆盖更完整、或已经包含自身的最后消息。
    const fallbackSummary = assistantMessageText(note.params['summary'])
      ?? assistantMessageText(note.params['result']);
    const lastAssistantMessage = lastMsg === undefined
      ? fallbackSummary
      : fallbackSummary !== undefined
        && fallbackSummary.length > lastMsg.length
        && !lastMsg.includes(fallbackSummary)
        ? fallbackSummary
        : lastMsg;
    return {
      kind: 'subagent_finished',
      parentSessionId,
      childSessionId,
      ...(agentId === undefined ? {} : { agentId }),
      ...(status === undefined ? {} : { status }),
      ...(stopReason === undefined ? {} : { stopReason }),
      ...(lastAssistantMessage === undefined ? {} : { lastAssistantMessage }),
    };
  }
  if (note.method === 'session.event') {
    const raw = note.params['event'];
    if (raw === null || typeof raw !== 'object') return null;
    const event = raw as Record<string, unknown>;
    const data = asRecord(event['data']);
    const inserted = data?.['inserted'];
    const seq = event['seq'];
    const sessionId = note.params['sessionId'];
    const type = event['type'];
    return {
      kind: 'event',
      sessionId: typeof sessionId === 'string' ? sessionId : '',
      type: typeof type === 'string' ? type : '',
      seq: typeof seq === 'number' ? seq : null,
      inserted: Array.isArray(inserted) ? inserted.length : 0,
      data,
      event,
    };
  }
  if (note.method === 'session.status') {
    const status = note.params['status'];
    const reason = note.params['reason'];
    const error = note.params['error'];
    return {
      kind: 'status',
      sessionId: note.params['sessionId'],
      status: typeof status === 'string' ? status : '',
      ...(reason === undefined ? {} : { reason }),
      ...(error === undefined ? {} : { error }),
    };
  }
  return null;
}
