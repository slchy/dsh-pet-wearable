/**
 * 后台任务身份：账本身份三项齐全，legacy 只有 taskId。
 *
 * 这个模块是纯函数：没有 I/O、没有时钟、没有随机，也没有模块级可变状态。
 * 判据只有一条 —— 缺失字段永远不是通配符；`deliveryId` 由
 * `taskId + ':' + attemptId` 确定性推出，所以只给 `attemptId`（或只给
 * `deliveryId`）也能得到同一份完整身份。
 */

/** 持久账本里的任务/执行/投递身份。三项同源，互相可校验。 */
export interface LedgerTaskIdentity {
  readonly kind: 'ledger';
  readonly taskId: string;
  readonly attemptId: string;
  readonly deliveryId: string;
}

/** 没有账本身份的旧协议条目，只按 taskId 归属。 */
export interface LegacyTaskIdentity {
  readonly kind: 'legacy';
  readonly taskId: string;
}

export type TaskIdentity = LedgerTaskIdentity | LegacyTaskIdentity;

export interface TaskIdentityFields {
  readonly taskId?: unknown;
  readonly attemptId?: unknown;
  readonly deliveryId?: unknown;
}

/** 投递身份的唯一算法：`${taskId}:${attemptId}`。 */
export function deliveryIdOf(taskId: string, attemptId: string): string {
  return `${taskId}:${attemptId}`;
}

function nonEmptyString(value: unknown): string | null {
  return typeof value === 'string' && value !== '' ? value : null;
}

/**
 * 读出一份身份。
 *
 * - `taskId` 必须是非空字符串，否则 `null`；
 * - `attemptId` 与 `deliveryId` 都没给 → `legacy`；
 * - 两者都给：都非空，且 `deliveryId === deliveryIdOf(taskId, attemptId)`；
 * - 只给 `attemptId`：`deliveryId` 由算法推出；
 * - 只给 `deliveryId`：必须以 `${taskId}:` 开头，余下部分非空，作为 `attemptId`。
 *
 * 空串、非字符串、不一致一律 `null`（畸形身份，不猜）。
 */
export function readTaskIdentity(fields: TaskIdentityFields): TaskIdentity | null {
  const taskId = nonEmptyString(fields.taskId);
  if (taskId === null) return null;

  const hasAttempt = fields.attemptId !== undefined;
  const hasDelivery = fields.deliveryId !== undefined;
  if (!hasAttempt && !hasDelivery) return { kind: 'legacy', taskId };

  if (hasAttempt) {
    const attemptId = nonEmptyString(fields.attemptId);
    if (attemptId === null) return null;
    const expected = deliveryIdOf(taskId, attemptId);
    if (!hasDelivery) return { kind: 'ledger', taskId, attemptId, deliveryId: expected };
    const deliveryId = nonEmptyString(fields.deliveryId);
    if (deliveryId === null || deliveryId !== expected) return null;
    return { kind: 'ledger', taskId, attemptId, deliveryId };
  }

  const deliveryId = nonEmptyString(fields.deliveryId);
  if (deliveryId === null) return null;
  const prefix = `${taskId}:`;
  if (!deliveryId.startsWith(prefix)) return null;
  const attemptId = deliveryId.slice(prefix.length);
  if (attemptId === '') return null;
  return { kind: 'ledger', taskId, attemptId, deliveryId };
}

/**
 * 两份身份是否指同一条投递。`b === null`（畸形/缺失）永远为 false。
 *
 * kind 不同直接 false；ledger 三项全等；legacy 只需 taskId 相等。
 */
export function sameTaskIdentity(a: TaskIdentity, b: TaskIdentity | null): boolean {
  if (b === null) return false;
  if (a.kind !== b.kind) return false;
  if (a.kind === 'legacy') {
    return b.kind === 'legacy' && a.taskId === b.taskId;
  }
  return b.kind === 'ledger'
    && a.taskId === b.taskId
    && a.attemptId === b.attemptId
    && a.deliveryId === b.deliveryId;
}