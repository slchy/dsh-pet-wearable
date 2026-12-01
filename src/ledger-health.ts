/**
 * 后台任务账本 v2 WAL 结构性体检与冷回放等价核验（纯只读，不碰生产单写者锁）。
 *
 * 仅校验与模型/时延/数量无关的结构性不变量，并做两次独立冷回放等价比对。
 * 目标 WAL 只被 `existsSync` / `readFileSync` 读取；所有回放都发生在
 * `mkdtempSync(join(tmpdir(), 'ledger-health-'))` 下的独立副本上，完成后清理。
 */

import {
  existsSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import { FileBackgroundTaskLedgerV2 } from './background-task-ledger-v2.ts';
import type {
  PersistedAttemptV2,
  PersistedBackgroundTaskV2,
} from './background-task-ledger-v2.ts';
import type { PersistedAnnouncement } from './announcement-outbox.ts';
import { attemptRefKey } from './task-identity.ts';

export type LedgerHealthSeverity = 'error' | 'warn';

export interface LedgerHealthFinding {
  readonly code: string;
  readonly severity: LedgerHealthSeverity;
  readonly message: string;
  readonly line?: number;
}

export interface LedgerHealthSummary {
  readonly file: string;
  readonly lineCount: number;
  readonly ledgerSeq: number;
  readonly taskCount: number;
  readonly announcementCount: number;
  readonly pendingAnnouncements: number;
  readonly tornTailLines: number;
  readonly coldReplayEquivalent: boolean;
}

export interface LedgerHealthReport {
  readonly ok: boolean;
  readonly summary: LedgerHealthSummary;
  readonly findings: readonly LedgerHealthFinding[];
}

/** 单次冷回放的规范排序视图；两次回放逐字段比较。 */
interface LedgerColdView {
  readonly ledgerSeq: number;
  readonly tasks: readonly PersistedBackgroundTaskV2[];
  readonly announcements: readonly PersistedAnnouncement[];
}

interface RawInspection {
  readonly lineCount: number;
  readonly lastSeq: number;
  readonly tornTailLines: number;
  readonly hasCompactionOrPrune: boolean;
}

interface ColdReplayResult {
  readonly equivalent: boolean;
  readonly view?: LedgerColdView;
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function errorMessage(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

function emptySummary(file: string): LedgerHealthSummary {
  return {
    file,
    lineCount: 0,
    ledgerSeq: 0,
    taskCount: 0,
    announcementCount: 0,
    pendingAnnouncements: 0,
    tornTailLines: 0,
    coldReplayEquivalent: false,
  };
}

/**
 * 逐行检查原始 WAL。
 *
 * 没有换行结尾、且最后一个非空行 JSON 解析失败时视为崩溃截断尾行（`warn`）；
 * 其余解析失败的行是真正的损坏（`error`）。`ledgerSeq` 必须严格递增。
 */
function inspectRawLines(
  text: string | undefined,
  findings: LedgerHealthFinding[],
): RawInspection {
  if (text === undefined) {
    return { lineCount: 0, lastSeq: 0, tornTailLines: 0, hasCompactionOrPrune: false };
  }

  const segments = text.split('\n');
  if (segments.length > 0 && segments[segments.length - 1] === '') {
    segments.pop();
  }
  const endsWithNewline = text.endsWith('\n');
  let lastNonEmptyIndex = -1;
  for (let index = segments.length - 1; index >= 0; index -= 1) {
    const candidate = segments[index] ?? '';
    const line = candidate.endsWith('\r') ? candidate.slice(0, -1) : candidate;
    if (line.length > 0) {
      lastNonEmptyIndex = index;
      break;
    }
  }

  let lineCount = 0;
  let lastSeq = 0;
  let tornTailLines = 0;
  let hasCompactionOrPrune = false;

  for (let index = 0; index < segments.length; index += 1) {
    const rawLine = segments[index] ?? '';
    const line = rawLine.endsWith('\r') ? rawLine.slice(0, -1) : rawLine;
    if (line.length === 0) continue;
    lineCount += 1;
    const lineNumber = index + 1;

    let parsed: unknown;
    try {
      parsed = JSON.parse(line);
    } catch (error) {
      if (!endsWithNewline && index === lastNonEmptyIndex) {
        tornTailLines += 1;
        findings.push({
          code: 'torn_tail',
          severity: 'warn',
          line: lineNumber,
          message: `第 ${lineNumber} 行位于文件末尾且无换行，JSON 不完整（按崩溃截断尾行处理）：${errorMessage(error)}`,
        });
      } else {
        findings.push({
          code: 'corrupt_json',
          severity: 'error',
          line: lineNumber,
          message: `第 ${lineNumber} 行 JSON 解析失败：${errorMessage(error)}`,
        });
      }
      continue;
    }

    if (!isRecord(parsed)) {
      findings.push({
        code: 'bad_schema',
        severity: 'error',
        line: lineNumber,
        message: `第 ${lineNumber} 行不是 JSON 对象，缺少 schema=2`,
      });
      continue;
    }

    if (parsed['schema'] !== 2) {
      findings.push({
        code: 'bad_schema',
        severity: 'error',
        line: lineNumber,
        message: `第 ${lineNumber} 行 schema=${String(parsed['schema'])}，期望 schema=2`,
      });
      continue;
    }

    const seq = parsed['ledgerSeq'];
    if (typeof seq !== 'number' || !Number.isSafeInteger(seq) || seq <= lastSeq) {
      findings.push({
        code: 'non_monotonic_seq',
        severity: 'error',
        line: lineNumber,
        message: `第 ${lineNumber} 行 ledgerSeq=${String(seq)} 未严格大于前一有效序号 ${lastSeq}`,
      });
    } else {
      lastSeq = seq;
    }

    if (parsed['type'] === 'task.pruned' || parsed['type'] === 'ledger.snapshot') {
      hasCompactionOrPrune = true;
    }
  }

  return { lineCount, lastSeq, tornTailLines, hasCompactionOrPrune };
}

function coldView(ledger: FileBackgroundTaskLedgerV2): LedgerColdView {
  return {
    ledgerSeq: ledger.ledgerSeq,
    tasks: [...ledger.list()].sort((left, right) => left.taskId.localeCompare(right.taskId)),
    announcements: [...ledger.outbox.listAll()]
      .sort((left, right) => left.announceId.localeCompare(right.announceId)),
  };
}

/**
 * 把原字节写到两个独立临时副本，分别以 `autoCompact: false` 冷回放。
 *
 * 副本目录和副本锁都在系统临时目录内，绝不触碰原 WAL 或其 `.lock`。
 */
function replayColdCopies(
  rawBytes: Uint8Array,
  findings: LedgerHealthFinding[],
): ColdReplayResult {
  let tempDir: string | undefined;
  let ledger1: FileBackgroundTaskLedgerV2 | undefined;
  let ledger2: FileBackgroundTaskLedgerV2 | undefined;
  let view1: LedgerColdView | undefined;
  let view2: LedgerColdView | undefined;

  try {
    tempDir = mkdtempSync(join(tmpdir(), 'ledger-health-'));
    const copy1 = join(tempDir, 'replay-1.jsonl');
    const copy2 = join(tempDir, 'replay-2.jsonl');
    writeFileSync(copy1, rawBytes);
    writeFileSync(copy2, rawBytes);

    const openFailures: string[] = [];

    try {
      ledger1 = FileBackgroundTaskLedgerV2.open({
        file: copy1,
        processEpoch: 'health-cold-1',
        autoCompact: { enabled: false },
      });
      view1 = coldView(ledger1);
    } catch (error) {
      openFailures.push(`replay-1: ${errorMessage(error)}`);
    }

    try {
      ledger2 = FileBackgroundTaskLedgerV2.open({
        file: copy2,
        processEpoch: 'health-cold-2',
        autoCompact: { enabled: false },
      });
      view2 = coldView(ledger2);
    } catch (error) {
      openFailures.push(`replay-2: ${errorMessage(error)}`);
    }

    if (openFailures.length > 0) {
      findings.push({
        code: 'cold_replay_failed',
        severity: 'error',
        message: `冷回放打开失败（${openFailures.length}/2）：${openFailures.join('；')}`,
      });
    }

    if (view1 !== undefined && view2 !== undefined) {
      if (JSON.stringify(view1) !== JSON.stringify(view2)) {
        findings.push({
          code: 'cold_replay_divergence',
          severity: 'error',
          message: '两次独立冷回放得到的 ledgerSeq / 任务 / Outbox 公告视图不一致',
        });
        return { equivalent: false, view: view1 };
      }
      return { equivalent: true, view: view1 };
    }
    return { equivalent: false, view: view1 ?? view2 };
  } catch (error) {
    findings.push({
      code: 'cold_replay_failed',
      severity: 'error',
      message: `冷回放临时副本准备失败：${errorMessage(error)}`,
    });
    return { equivalent: false };
  } finally {
    for (const ledger of [ledger1, ledger2]) {
      if (ledger === undefined) continue;
      try {
        ledger.close();
      } catch {
        // close 只释放临时副本上的锁；失败不阻断后续清理。
      }
    }
    if (tempDir !== undefined) {
      try {
        rmSync(tempDir, { recursive: true, force: true });
      } catch {
        // 残留目录只可能位于系统临时目录，不影响纯只读体检结论。
      }
    }
  }
}

function checkAttemptPayload(
  task: PersistedBackgroundTaskV2,
  attempt: PersistedAttemptV2,
  findings: LedgerHealthFinding[],
): void {
  const where = `任务 ${task.taskId} 的 attempt ${attempt.attemptId}`;
  const result = attempt.result;
  const deferred = attempt.deferredResult;
  const terminal = attempt.state === 'completed' || attempt.state === 'failed';

  if (terminal) {
    if (result === undefined) {
      findings.push({
        code: 'terminal_result_mismatch',
        severity: 'error',
        message: `${where} 处于终态 ${attempt.state} 但缺少 result`,
      });
    } else if (result.status !== attempt.state || result.attemptId !== attempt.attemptId) {
      findings.push({
        code: 'terminal_result_mismatch',
        severity: 'error',
        message: `${where} 的 result(status=${result.status}, attemptId=${result.attemptId}) 与状态 ${attempt.state} 不一致`,
      });
    }
  } else if (result !== undefined) {
    findings.push({
      code: 'non_terminal_has_result',
      severity: 'error',
      message: `${where} 处于非终态 ${attempt.state} 却带有 result`,
    });
  }

  if (result !== undefined && deferred !== undefined) {
    findings.push({
      code: 'result_and_deferred_coexist',
      severity: 'error',
      message: `${where} 同时带有 result 与 deferredResult`,
    });
  }

  if (attempt.cancelRequested === true && result !== undefined) {
    findings.push({
      code: 'cancel_pending_with_result',
      severity: 'error',
      message: `${where} 在 cancelRequested=true 时仍带有 result`,
    });
  }

  if (deferred !== undefined && attempt.cancelRequested !== true) {
    findings.push({
      code: 'deferred_without_cancel_request',
      severity: 'error',
      message: `${where} 带有 deferredResult 但 cancelRequested !== true`,
    });
  }
}

function checkTaskInvariants(
  tasks: readonly PersistedBackgroundTaskV2[],
  findings: LedgerHealthFinding[],
): void {
  const taskIds = new Set<string>();

  for (const task of tasks) {
    if (taskIds.has(task.taskId)) {
      findings.push({
        code: 'duplicate_task_id',
        severity: 'error',
        message: `任务 ${task.taskId} 重复出现`,
      });
    }
    taskIds.add(task.taskId);

    const attemptIds = new Set<string>();
    for (const attempt of task.attempts) {
      if (attemptIds.has(attempt.attemptId)) {
        findings.push({
          code: 'duplicate_attempt_id',
          severity: 'error',
          message: `任务 ${task.taskId} 内 attempt ${attempt.attemptId} 重复`,
        });
      }
      attemptIds.add(attempt.attemptId);
    }

    const active = task.attempts.find((attempt) => attempt.attemptId === task.activeAttemptId);
    if (active === undefined) {
      findings.push({
        code: 'missing_active_attempt',
        severity: 'error',
        message: `任务 ${task.taskId} 的 activeAttemptId=${task.activeAttemptId} 不在 attempts 中`,
      });
    } else if (active.supersededBy !== undefined) {
      findings.push({
        code: 'active_attempt_superseded',
        severity: 'error',
        message: `任务 ${task.taskId} 的活动 attempt ${active.attemptId} 仍带 supersededBy=${active.supersededBy}`,
      });
    }

    for (const attempt of task.attempts) {
      if (attempt.supersededBy !== undefined && !attemptIds.has(attempt.supersededBy)) {
        findings.push({
          code: 'dangling_superseded_by',
          severity: 'error',
          message: `任务 ${task.taskId} 的 attempt ${attempt.attemptId} 指向不存在的 supersededBy=${attempt.supersededBy}`,
        });
      }
      checkAttemptPayload(task, attempt, findings);
    }
  }
}

function checkAnnouncementInvariants(
  tasks: readonly PersistedBackgroundTaskV2[],
  announcements: readonly PersistedAnnouncement[],
  hasCompactionOrPrune: boolean,
  findings: LedgerHealthFinding[],
): void {
  const attemptsByTask = new Map<string, Set<string>>();
  for (const task of tasks) {
    const attemptIds = attemptsByTask.get(task.taskId) ?? new Set<string>();
    for (const attempt of task.attempts) attemptIds.add(attempt.attemptId);
    attemptsByTask.set(task.taskId, attemptIds);
  }

  const announceIds = new Set<string>();
  const idempotencyKeys = new Set<string>();

  for (const announcement of announcements) {
    const where = `公告 ${announcement.announceId}`;

    if (announceIds.has(announcement.announceId)) {
      findings.push({
        code: 'duplicate_announce_id',
        severity: 'error',
        message: `${where} 重复出现`,
      });
    }
    announceIds.add(announcement.announceId);

    const idempotencyKey = announcement.idempotencyKey;
    if (idempotencyKey !== undefined && idempotencyKey !== '') {
      if (idempotencyKeys.has(idempotencyKey)) {
        findings.push({
          code: 'duplicate_idempotency_key',
          severity: 'error',
          message: `${where} 的 idempotencyKey=${idempotencyKey} 与其他公告重复`,
        });
      }
      idempotencyKeys.add(idempotencyKey);
    }

    if (announcement.payload.speech.trim() === '') {
      findings.push({
        code: 'empty_announcement_speech',
        severity: 'error',
        message: `${where} 的 payload.speech 为空`,
      });
    }

    if (!hasCompactionOrPrune) {
      for (const ref of announcement.sourceRefs) {
        const attemptIds = attemptsByTask.get(ref.taskId);
        if (attemptIds === undefined || !attemptIds.has(ref.attemptId)) {
          findings.push({
            code: 'orphan_source_ref',
            severity: 'error',
            message: `${where} 的 sourceRef (${ref.taskId}, ${ref.attemptId}) 在回放任务集合中不存在`,
          });
        }
      }
    }

    if (announcement.coveredRefs.length > 0) {
      const sourceKeys = new Set(announcement.sourceRefs.map(attemptRefKey));
      for (const ref of announcement.coveredRefs) {
        if (!sourceKeys.has(attemptRefKey(ref))) {
          findings.push({
            code: 'covered_ref_not_in_sources',
            severity: 'error',
            message: `${where} 的 coveredRef (${ref.taskId}, ${ref.attemptId}) 不在 sourceRefs 中`,
          });
        }
      }
    }

    if (announcement.status !== 'pending' && announcement.attempts.length === 0) {
      findings.push({
        code: 'terminal_announcement_no_attempts',
        severity: 'error',
        message: `${where} 已是终态 ${announcement.status} 但没有投递记录`,
      });
    }
  }
}

/**
 * 纯只读体检：读取 `file` 的原始字节，做逐行结构校验、两次独立冷回放等价比对，
 * 以及基于回放视图的身份 / 状态 / 投递一致性检查。
 */
export function checkLedgerWalHealth(file: string): LedgerHealthReport {
  const findings: LedgerHealthFinding[] = [];

  if (!existsSync(file)) {
    findings.push({
      code: 'file_missing',
      severity: 'error',
      message: `WAL 文件不存在：${file}`,
    });
    return { ok: false, summary: emptySummary(file), findings };
  }

  let rawBytes: Uint8Array;
  try {
    rawBytes = readFileSync(file);
  } catch (error) {
    findings.push({
      code: 'file_unreadable',
      severity: 'error',
      message: `WAL 文件无法读取：${errorMessage(error)}`,
    });
    return { ok: false, summary: emptySummary(file), findings };
  }

  let text: string | undefined;
  try {
    text = new TextDecoder('utf-8', { fatal: true }).decode(rawBytes);
  } catch (error) {
    findings.push({
      code: 'corrupt_utf8',
      severity: 'error',
      message: `WAL 不是合法 UTF-8：${errorMessage(error)}`,
    });
  }

  const raw = inspectRawLines(text, findings);
  const replay = replayColdCopies(rawBytes, findings);

  if (replay.view !== undefined) {
    checkTaskInvariants(replay.view.tasks, findings);
    checkAnnouncementInvariants(
      replay.view.tasks,
      replay.view.announcements,
      raw.hasCompactionOrPrune,
      findings,
    );
  }

  const summary: LedgerHealthSummary = {
    file,
    lineCount: raw.lineCount,
    ledgerSeq: replay.view?.ledgerSeq ?? raw.lastSeq,
    taskCount: replay.view?.tasks.length ?? 0,
    announcementCount: replay.view?.announcements.length ?? 0,
    pendingAnnouncements:
      replay.view?.announcements.filter((announcement) => announcement.status === 'pending')
        .length ?? 0,
    tornTailLines: raw.tornTailLines,
    coldReplayEquivalent: replay.equivalent,
  };

  const ok = replay.equivalent && findings.every((finding) => finding.severity !== 'error');
  return { ok, summary, findings };
}

export function formatLedgerHealthReport(report: LedgerHealthReport): string {
  const { summary } = report;
  const lines: string[] = [
    `Ledger WAL health: ${report.ok ? 'OK' : 'FAILED'}`,
    `file: ${summary.file}`,
    `ledgerSeq: ${summary.ledgerSeq}`,
    `lines=${summary.lineCount}`,
    `tasks=${summary.taskCount}`,
    `announcements=${summary.announcementCount}`,
    `pending=${summary.pendingAnnouncements}`,
    `tornTailLines=${summary.tornTailLines}`,
    `coldReplayEquivalent=${summary.coldReplayEquivalent}`,
  ];

  if (report.findings.length === 0) {
    lines.push('findings: none');
    return lines.join('\n');
  }

  lines.push(`findings: ${report.findings.length}`);
  for (const finding of report.findings) {
    const level = finding.severity === 'error' ? 'ERROR' : 'WARN';
    const location = finding.line === undefined ? '' : ` (line ${finding.line})`;
    lines.push(`  [${level}] ${finding.code}${location}: ${finding.message}`);
  }
  return lines.join('\n');
}
