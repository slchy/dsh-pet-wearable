/**
 * ADR-0005 continuation 公开契约与三态适配器。
 *
 * 适配器不直接执行 child：它先显式恢复并核对主会话，再用主会话的一次串行
 * `askContinuation` 让模型调用 `send_message`。接受证据只认本轮结构化
 * `tool/result`，不从 assistant 文本猜工具名、目标或错误。
 */
import { parseEmotion } from './emotion.ts';
import { DshError } from './session/types.ts';

export interface SessionToolReceipt {
  readonly callId?: string;
  readonly name: string;
  readonly targetId?: string;
  readonly resultObserved: boolean;
  readonly isError?: boolean;
  readonly accepted?: boolean;
}

export interface ContinuationAskResult {
  readonly text: string;
  readonly sessionId: string | null;
  readonly resumed: boolean;
  readonly toolReceipts: readonly SessionToolReceipt[];
}

export interface SubagentContinuationHost {
  resumeForContinuation(expectedParentSessionId: string): Promise<{
    readonly sessionId: string | null;
    readonly resumed: boolean;
    /**
     * 成功 resume 时锁定的续作租约（S22）。**续作必需**：缺失或空白时适配器
     * 直接按 `missing_lease` 拒绝，绝不调用 `askContinuation`（S9.2）。失败时缺席。
     */
    readonly leaseId?: string;
  }>;
  askContinuation(prompt: string, leaseId?: string): Promise<ContinuationAskResult>;
  /** 宿主已知目标子代理仍在运行（已 `subagent.started` 尚未 `subagent.finished`）时返回 true。 */
  isChildBusy?(childId: string): boolean;
}

export interface ContinuationInput {
  readonly taskId: string;
  readonly oldAttemptId: string;
  readonly newAttemptId: string;
  readonly childId: string;
  readonly parentSessionId: string;
  readonly query: string;
  readonly reason: 'startup_recovery' | 'user_retry';
}

export interface ContinuationResult {
  readonly outcome: 'accepted' | 'rejected' | 'unknown';
  readonly targetId?: string;
  readonly reason?: string;
}

/**
 * 与 `isAsyncDispatchTag` 同一判定口径：剥掉可选情绪标签后，整段文本只有异步
 * 移交标记。这里不 import background-task-bus：continuation 是会话层契约，
 * 反向依赖会把 agent/session 拖进运行时环；情绪解析本身没有依赖。
 */
const ASYNC_ONLY = /^\s*[\[【]\s*ASYNC\s*[\]】]\s*$/iu;

function isAsyncOnly(text: string): boolean {
  const { rest } = parseEmotion(text);
  return ASYNC_ONLY.test(rest.trim());
}

/** timeout / 断线 / 未分类的宿主异常都是结果未知；明确 RPC 拒绝或未发出才是拒绝。 */
function outcomeForHostError(error: unknown): 'rejected' | 'unknown' {
  if (!(error instanceof DshError)) return 'unknown';
  switch (error.kind) {
    case 'rpc':
    case 'not_ready':
    case 'empty_answer':
      return 'rejected';
    case 'timeout':
    case 'disconnected':
      return 'unknown';
    default:
      return 'unknown';
  }
}

export class SubagentContinuationAdapter {
  private readonly host: SubagentContinuationHost;
  /** 本适配器进程内正在续作的 child；并发后到的同 child 请求直接拒绝（S9.1）。 */
  private readonly inFlightChildren = new Set<string>();

  constructor(host: SubagentContinuationHost) {
    this.host = host;
  }

  async continue(input: ContinuationInput): Promise<ContinuationResult> {
    // 入口同步检查：宿主已知 child 还在跑、或本适配器已有同 child 在途，都不再发第二条。
    if (
      this.host.isChildBusy?.(input.childId) === true
      || this.inFlightChildren.has(input.childId)
    ) {
      return { outcome: 'rejected', reason: 'child_busy' };
    }
    this.inFlightChildren.add(input.childId);
    try {
      let resumed: {
        readonly sessionId: string | null;
        readonly resumed: boolean;
        readonly leaseId?: string;
      } | null = null;
      try {
        resumed = await this.host.resumeForContinuation(input.parentSessionId);
      } catch (error) {
        return { outcome: outcomeForHostError(error) };
      }
      if (resumed === null) return { outcome: 'unknown' };
      // 恢复到了另一个主会话、或宿主明确没恢复：不得退化成普通 ask 或新会话。
      if (resumed.resumed !== true || resumed.sessionId !== input.parentSessionId) {
        return { outcome: 'rejected' };
      }
      // S9.2 / R5 G1：没有有效租约就绝不调用 askContinuation —— 无租约的“当前
      // parent”会让并发的另一条续作串到同一个会话上。
      const leaseId = resumed.leaseId;
      if (typeof leaseId !== 'string' || leaseId.trim() === '') {
        return { outcome: 'rejected', reason: 'missing_lease' };
      }

      let asked: ContinuationAskResult | null = null;
      try {
        // S22：租约随成功 resume 一起返回，必须原样交给 askContinuation。
        asked = await this.host.askContinuation(buildContinuationPrompt(input), leaseId);
      } catch (error) {
        return { outcome: outcomeForHostError(error) };
      }
      if (asked === null) return { outcome: 'unknown' };

      // askContinuation 也必须仍在本轮预期主会话上；换了会话就不是同一次续作。
      if (asked.resumed !== true || asked.sessionId !== input.parentSessionId) {
        return { outcome: 'rejected' };
      }

      const sends = (asked.toolReceipts ?? []).filter((item) => item.name === 'send_message');
      const noCallIdSends = sends.filter((item) => item.callId === undefined || item.callId === '');
      // 多条无 callId 的 send_message 无法判定哪一条对应哪个结果：归属不明。
      if (noCallIdSends.length > 1) {
        return { outcome: 'unknown' };
      }
      // S26.2：无 callId 的结果只有在“本轮恰好 1 个 send_message 调用”时才能配对。
      // 本轮还有别的 send_message 时它不构成成功投递证据，按拒绝交回（不是 unknown）。
      if (noCallIdSends.length === 1 && sends.length > 1) {
        return { outcome: 'rejected' };
      }

      const delivered = sends.some((item) =>
        item.resultObserved === true
        && item.isError !== true
        && item.accepted !== false
        && item.targetId === input.childId);

      if (!isAsyncOnly(asked.text)) return { outcome: 'rejected' };
      return delivered
        ? { outcome: 'accepted', targetId: input.childId }
        : { outcome: 'rejected' };
    } finally {
      this.inFlightChildren.delete(input.childId);
    }
  }
}

/** 续作 prompt：携带完整尝试身份，并要求 child 只用新 attemptId 回报多行信封。 */
export function buildContinuationPrompt(input: ContinuationInput): string {
  return [
    '这是内部续作指令，不是用户问题。',
    `taskId: ${input.taskId}`,
    `oldAttemptId: ${input.oldAttemptId}`,
    `newAttemptId: ${input.newAttemptId}`,
    `childId: ${input.childId}`,
    `续作原因: ${input.reason}`,
    '',
    '请只调用 send_message，把下面内容发给指定 child：',
    '请继续原任务。完成后向主会话回报，回报必须严格使用下面的多行信封：',
    '【TASK_RESULT】',
    `taskId=${input.taskId}`,
    `attemptId=${input.newAttemptId}`,
    `childId=${input.childId}`,
    'body=<把完整结果写在这里，可以跨多行>',
    '',
    '上述标记必须单独占一行，随后依次是 taskId=、attemptId=、childId=、body=；字段名和顺序都不要变，身份字段不要留空。',
    `不要使用旧 attemptId（oldAttemptId=${input.oldAttemptId}）结算，回报信封里的 attemptId 只能使用新的 attemptId=${input.newAttemptId}。`,
    '主会话本轮只返回 [ASYNC]。',
    '',
    `原始查询：${input.query}`,
  ].join('\n');
}