/**
 * 后台任务执行尝试身份（Schema v2）。
 *
 * 本模块是纯函数：没有 I/O、没有时钟、没有随机，也没有模块级可变状态。
 * 执行身份与投递身份彻底解耦：`AttemptRef` 只表达 `(taskId, attemptId)`，
 * 不含任何 `deliveryId` / `announceId`；缺失字段永远不是通配符。
 */

/**
 * 全仓后台任务 / 尝试执行状态的唯一规范并集（账本、总线、Live 投影共用）。
 */
export type TaskExecutionState =
  | 'queued'
  | 'running'
  | 'completed'
  | 'failed'
  | 'cancelled'
  | 'unknown';

export const TASK_EXECUTION_STATES: readonly TaskExecutionState[] = [
  'queued',
  'running',
  'completed',
  'failed',
  'cancelled',
  'unknown',
] as const;

/** 是否为执行终态。 */
export function isTerminalTaskState(state: TaskExecutionState): boolean {
  return state === 'completed' || state === 'failed' || state === 'cancelled';
}

/**
 * 单次执行尝试的最小显式身份（Schema v2）。
 *
 * 与投递身份彻底解耦：这里不包含 `deliveryId` / `announceId`。
 */
export interface AttemptRef {
  readonly taskId: string;
  readonly attemptId: string;
}

export interface AttemptRefFields {
  readonly taskId?: unknown;
  readonly attemptId?: unknown;
}

function nonEmptyString(value: unknown): string | null {
  return typeof value === 'string' && value !== '' ? value : null;
}

/** 读出一条执行尝试引用；`taskId` 或 `attemptId` 任一缺失/非空校验不通过即返回 `null`。 */
export function readAttemptRef(fields: AttemptRefFields): AttemptRef | null {
  const taskId = nonEmptyString(fields?.taskId);
  const attemptId = nonEmptyString(fields?.attemptId);
  if (taskId === null || attemptId === null) return null;
  return { taskId, attemptId };
}

/** 比较两条执行尝试引用是否指向同一次执行。 */
export function sameAttemptRef(a: AttemptRef, b: AttemptRef | null | undefined): boolean {
  if (b === null || b === undefined) return false;
  return a.taskId === b.taskId && a.attemptId === b.attemptId;
}

/** 构造 `AttemptRef` 的单射去重键（避免分隔符拼接在含 `\0` 字符时碰撞）。 */
export function attemptRefKey(ref: AttemptRef): string {
  return JSON.stringify([ref.taskId, ref.attemptId]);
}

/** 校验并去重保序一组执行尝试引用；含非法元素时抛 `TypeError`。 */
export function normalizeAttemptRefs(refs: readonly AttemptRef[]): readonly AttemptRef[] {
  const normalized: AttemptRef[] = [];
  const seen = new Set<string>();
  let index = 0;
  for (const ref of refs) {
    const attemptRef = readAttemptRef(ref);
    if (attemptRef === null) {
      throw new TypeError(`Invalid attempt ref at index ${index}`);
    }
    const key = attemptRefKey(attemptRef);
    if (!seen.has(key)) {
      seen.add(key);
      normalized.push(attemptRef);
    }
    index += 1;
  }
  return normalized;
}
