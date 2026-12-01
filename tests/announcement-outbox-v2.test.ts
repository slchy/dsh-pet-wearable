/**
 * 切片 1 规格 `agents/specs/ledger-v2-slice1-outbox.md` 中 S1.1–S1.2、S2.1–S2.4 的契约测试。
 *
 * 覆盖：
 * - S1.1/S1.2：`AttemptRef` 只含 taskId/attemptId，读取、比较与去重校验；
 * - S2.1：独立 `announceId`（不由 `${taskId}:${attemptId}` 派生）、1:N 多次投递、
 *   `idempotencyKey` 幂等、0/1/N 源合批与 payload 全字段保真；
 * - S2.2：打断分级、早段重试上限、`remainingText` 回退链、终态幂等与冲突保护；
 * - S2.3：合批前台代播覆盖，全部源覆盖后才转 `delivered`；
 * - S2.4：`dismissPending` 三种清空范围、只读查询与创建顺序。
 *
 * 纪律：只经公开纯函数与 `InMemoryAnnouncementOutbox` 接口观察行为；所有时间戳显式传入，
 * 不读真实时钟，也不触碰文件系统。
 */
import assert from 'node:assert/strict';
import { test } from 'node:test';

import {
  DEFAULT_MAX_EARLY_RETRIES,
  InMemoryAnnouncementOutbox,
  OutboxTransitionError,
  applyDeliveryAttempt,
  classifyInterruptProgress,
  createAnnouncement,
} from '../src/announcement-outbox.ts';
import type {
  AnnouncementPayload,
  DeliveryAttemptOutcome,
  EnqueueAnnouncementInput,
  PersistedAnnouncement,
} from '../src/announcement-outbox.ts';
import { normalizeAttemptRefs, readAttemptRef, sameAttemptRef } from '../src/task-identity.ts';
import type { AttemptRef } from '../src/task-identity.ts';

// ---------------------------------------------------------------- 公共夹具

const T0 = 1_000;
const SPEECH = '报告核对完了：三处数字对不上，已标在第二页。';
const SUMMARY = '三处数字对不上';
const VERBATIM = '报告核对完了，第二页有三处标红。';
const REMAINING = '还剩最后一段：建议先复核第二页。';

const REF_A: AttemptRef = { taskId: 'task-a', attemptId: 'attempt-1' };
const REF_B: AttemptRef = { taskId: 'task-b', attemptId: 'attempt-1' };
const REF_C: AttemptRef = { taskId: 'task-a', attemptId: 'attempt-2' };

// 冒号拼接会得到同一个 deliveryId，但字段比较下是两次不同的执行。
const AMBIGUOUS_LEFT: AttemptRef = { taskId: 'a:b', attemptId: 'c' };
const AMBIGUOUS_RIGHT: AttemptRef = { taskId: 'a', attemptId: 'b:c' };

function addAnnouncement(
  outbox: InMemoryAnnouncementOutbox,
  overrides: Partial<EnqueueAnnouncementInput> = {},
): PersistedAnnouncement {
  return outbox.enqueue({ payload: { speech: SPEECH }, atMs: T0, ...overrides });
}

function pendingAnnouncement(
  overrides: Partial<EnqueueAnnouncementInput> = {},
): PersistedAnnouncement {
  return createAnnouncement({
    sourceRefs: [REF_A],
    payload: { speech: SPEECH, summary: SUMMARY, verbatim: VERBATIM },
    atMs: T0,
    ...overrides,
  });
}

function requireAnnouncement(
  outbox: InMemoryAnnouncementOutbox,
  announceId: string,
): PersistedAnnouncement {
  const found = outbox.get(announceId);
  assert.ok(found, `announcement ${announceId} should exist`);
  return found;
}

function idsOf(entries: readonly PersistedAnnouncement[]): string[] {
  return entries.map((entry) => entry.announceId);
}

// ---------------------------------------------------------------- S1.1/S1.2 执行尝试身份

test('S1.2 readAttemptRef 两项均须为非空字符串且只返回任务/尝试两项', () => {
  assert.deepEqual(readAttemptRef({ taskId: 'task-a', attemptId: 'attempt-1' }), REF_A);
  assert.deepEqual(readAttemptRef({ taskId: 'task a', attemptId: 'attempt/1' }), {
    taskId: 'task a',
    attemptId: 'attempt/1',
  });
  assert.deepEqual(
    Object.keys(readAttemptRef({ taskId: 'task-a', attemptId: 'attempt-1' }) ?? {}).sort(),
    ['attemptId', 'taskId'],
    'AttemptRef 不携带 deliveryId/announceId',
  );

  const malformed = [
    {},
    { taskId: 'task-a' },
    { attemptId: 'attempt-1' },
    { taskId: '', attemptId: 'attempt-1' },
    { taskId: 'task-a', attemptId: '' },
    { taskId: '', attemptId: '' },
    { taskId: 42, attemptId: 'attempt-1' },
    { taskId: 'task-a', attemptId: 42 },
    { taskId: null, attemptId: 'attempt-1' },
    { taskId: 'task-a', attemptId: null },
    { taskId: false, attemptId: 'attempt-1' },
    { taskId: 'task-a', attemptId: false },
    { taskId: ['task-a'], attemptId: 'attempt-1' },
    { taskId: 'task-a', attemptId: { value: 'attempt-1' } },
  ] as const;

  for (const fields of malformed) {
    assert.equal(readAttemptRef(fields), null, JSON.stringify(fields));
  }
});

test('S1.2 sameAttemptRef 按两项字段比较，不以拼接身份或缺失值通配', () => {
  assert.equal(sameAttemptRef(REF_A, { ...REF_A }), true);
  assert.equal(sameAttemptRef(REF_A, null), false);
  assert.equal(sameAttemptRef(REF_A, undefined), false);
  assert.equal(sameAttemptRef(REF_A, { ...REF_A, taskId: 'task-b' }), false);
  assert.equal(sameAttemptRef(REF_A, { ...REF_A, attemptId: 'attempt-2' }), false);
  assert.equal(sameAttemptRef({ ...REF_A, taskId: 'task-b' }, REF_A), false);
  assert.equal(sameAttemptRef(AMBIGUOUS_LEFT, AMBIGUOUS_RIGHT), false);
  assert.equal(sameAttemptRef(AMBIGUOUS_LEFT, { ...AMBIGUOUS_LEFT }), true);
});

test('S1.2 normalizeAttemptRefs 去重保序，非法元素抛 TypeError', () => {
  const input: readonly AttemptRef[] = [REF_A, REF_B, REF_A, REF_C, REF_B];
  assert.deepEqual(normalizeAttemptRefs(input), [REF_A, REF_B, REF_C]);
  assert.deepEqual(input, [REF_A, REF_B, REF_A, REF_C, REF_B], '纯函数不得改写入参');
  assert.equal(normalizeAttemptRefs([]).length, 0);
  assert.deepEqual(
    normalizeAttemptRefs([AMBIGUOUS_LEFT, AMBIGUOUS_RIGHT, AMBIGUOUS_LEFT]),
    [AMBIGUOUS_LEFT, AMBIGUOUS_RIGHT],
    '去重键必须能区分冒号拼接相同的两次执行',
  );
  const nulLeft: AttemptRef = { taskId: 'a\0b', attemptId: 'c' };
  const nulRight: AttemptRef = { taskId: 'a', attemptId: 'b\0c' };
  assert.deepEqual(
    normalizeAttemptRefs([nulLeft, nulRight, nulLeft]),
    [nulLeft, nulRight],
    '去重键必须能区分含 NUL 字节的两次执行（禁止分隔符拼接碰撞）',
  );

  const malformed: readonly unknown[] = [
    null,
    undefined,
    42,
    'attempt',
    {},
    { taskId: 'task-a' },
    { attemptId: 'attempt-1' },
    { taskId: '', attemptId: 'attempt-1' },
    { taskId: 'task-a', attemptId: '' },
    { taskId: 42, attemptId: 'attempt-1' },
  ];

  for (const value of malformed) {
    const label = JSON.stringify(value) ?? String(value);
    assert.throws(
      () => normalizeAttemptRefs([value as AttemptRef]),
      TypeError,
      label,
    );
  }
});

// ---------------------------------------------------------------- S2.2 打断分级

test('S2.2 classifyInterruptProgress 按确认出声、字数占比、时长占比分级', () => {
  assert.equal(classifyInterruptProgress({ audioConfirmed: false }), 'none');
  assert.equal(
    classifyInterruptProgress({
      audioConfirmed: false,
      spokenChars: 100,
      totalChars: 100,
      spokenMs: 1_000,
      totalMs: 1_000,
    }),
    'none',
    '未确认出声时进度数据不参与分级',
  );

  assert.equal(classifyInterruptProgress({ audioConfirmed: true }), 'early', '无进度数据保守判 early');
  assert.equal(classifyInterruptProgress({ audioConfirmed: true, spokenChars: 0, totalChars: 100 }), 'early');
  assert.equal(classifyInterruptProgress({ audioConfirmed: true, spokenChars: 49, totalChars: 100 }), 'early');
  assert.equal(classifyInterruptProgress({ audioConfirmed: true, spokenChars: 50, totalChars: 100 }), 'substantial');
  assert.equal(classifyInterruptProgress({ audioConfirmed: true, spokenChars: 100, totalChars: 100 }), 'substantial');

  // 字数与时长同时存在时，字数占比优先。
  assert.equal(
    classifyInterruptProgress({
      audioConfirmed: true,
      spokenChars: 10,
      totalChars: 100,
      spokenMs: 900,
      totalMs: 1_000,
    }),
    'early',
  );
  assert.equal(
    classifyInterruptProgress({
      audioConfirmed: true,
      spokenChars: 90,
      totalChars: 100,
      spokenMs: 10,
      totalMs: 1_000,
    }),
    'substantial',
  );

  // 没有有效字数时退到时长占比。
  assert.equal(classifyInterruptProgress({ audioConfirmed: true, spokenMs: 499, totalMs: 1_000 }), 'early');
  assert.equal(classifyInterruptProgress({ audioConfirmed: true, spokenMs: 500, totalMs: 1_000 }), 'substantial');
  assert.equal(
    classifyInterruptProgress({
      audioConfirmed: true,
      spokenChars: 10,
      totalChars: 0,
      spokenMs: 600,
      totalMs: 1_000,
    }),
    'substantial',
  );
  assert.equal(
    classifyInterruptProgress({
      audioConfirmed: true,
      totalChars: 100,
      spokenMs: 900,
      totalMs: 1_000,
    }),
    'substantial',
    '总字数已知但已播字数缺失时退到时长',
  );
  assert.equal(
    classifyInterruptProgress({ audioConfirmed: true, spokenMs: 900, totalMs: 0 }),
    'early',
    '总时长无效时仍按保守 early',
  );
});

// ---------------------------------------------------------------- S2.1 独立身份与多对多

test('S2.1 同一 AttemptRef 无 idempotencyKey 时每次 enqueue 都生成独立 announceId', () => {
  const outbox = new InMemoryAnnouncementOutbox();
  const first = addAnnouncement(outbox, { sourceRefs: [REF_A], atMs: 1_000 });
  const second = addAnnouncement(outbox, { sourceRefs: [REF_A], atMs: 1_001 });
  const derived = `${REF_A.taskId}:${REF_A.attemptId}`;

  assert.ok(first.announceId.length > 0);
  assert.ok(second.announceId.length > 0);
  assert.notEqual(first.announceId, derived);
  assert.notEqual(second.announceId, derived);
  assert.notEqual(first.announceId, second.announceId);
  assert.deepEqual(idsOf(outbox.listPending()), [first.announceId, second.announceId]);
  assert.equal(outbox.listAll().length, 2, '同一 AttemptRef 的两次投递都必须保留');
});

test('S2.1 相同 idempotencyKey 幂等返回既有记录且不覆盖内容', () => {
  const outbox = new InMemoryAnnouncementOutbox();
  const key = 'task-a:attempt-1:result';
  const first = outbox.enqueue({
    sourceRefs: [REF_A],
    payload: { speech: SPEECH },
    idempotencyKey: key,
    atMs: 1_000,
  });
  const neighbour = addAnnouncement(outbox, { sourceRefs: [REF_B], atMs: 1_001 });
  const replay = outbox.enqueue({
    sourceRefs: [REF_A],
    payload: { speech: '重放不得覆盖原文' },
    idempotencyKey: key,
    atMs: 1_500,
  });

  assert.equal(replay.announceId, first.announceId);
  assert.equal(replay.payload.speech, SPEECH);
  assert.equal(replay.createdAtMs, 1_000);
  assert.equal(replay.idempotencyKey, key);
  assert.equal(outbox.listAll().length, 2, '同 key 不得重复建条');
  assert.deepEqual(idsOf(outbox.listPending()), [first.announceId, neighbour.announceId]);

  outbox.recordAttempt(first.announceId, { kind: 'spoken' }, 2_000);
  const replayAfterDelivery = outbox.enqueue({
    sourceRefs: [REF_A],
    payload: { speech: SPEECH },
    idempotencyKey: key,
    atMs: 2_500,
  });
  assert.equal(replayAfterDelivery.announceId, first.announceId);
  assert.equal(replayAfterDelivery.status, 'delivered');
  assert.equal(replayAfterDelivery.attempts.length, 1);
  assert.equal(outbox.listAll().length, 2);
});

test('S2.1 sourceRefs 支持 0 源、1 源与 N 源合批', () => {
  const outbox = new InMemoryAnnouncementOutbox();
  const explicitNone = addAnnouncement(outbox, { sourceRefs: [], atMs: 1_000 });
  const omittedNone = addAnnouncement(outbox, { atMs: 1_001 });
  const oneSource = addAnnouncement(outbox, { sourceRefs: [REF_A], atMs: 1_002 });
  const manySources = addAnnouncement(outbox, { sourceRefs: [REF_A, REF_B], atMs: 1_003 });

  assert.equal(explicitNone.sourceRefs.length, 0);
  assert.equal(omittedNone.sourceRefs.length, 0);
  assert.deepEqual(oneSource.sourceRefs, [REF_A]);
  assert.deepEqual(manySources.sourceRefs, [REF_A, REF_B]);
  assert.equal(outbox.listPending().length, 4);
});

test('S2.1 payload 全字段保真并初始化待播状态', () => {
  assert.equal(DEFAULT_MAX_EARLY_RETRIES, 2);

  const outbox = new InMemoryAnnouncementOutbox();
  const fullPayload: AnnouncementPayload = {
    speech: SPEECH,
    summary: SUMMARY,
    verbatim: VERBATIM,
    emotion: 'calm',
    query: '核对第二页数字',
    needsConfirm: '要我把差异整理成清单吗',
    verbatimRequired: true,
  };
  const created = addAnnouncement(outbox, {
    sourceRefs: [REF_A],
    payload: fullPayload,
    atMs: 1_234,
  });
  const exactSpeech = '第一行：报告核对完了\n第二行：三处数字对不上（第 2 页）';
  const exact = addAnnouncement(outbox, {
    payload: { speech: exactSpeech },
    atMs: 1_235,
  });

  assert.deepEqual(created.payload, fullPayload);
  assert.equal(exact.payload.speech, exactSpeech, 'speech 必须逐字保留');
  assert.equal(created.status, 'pending');
  assert.equal(created.createdAtMs, 1_234);
  assert.equal(created.updatedAtMs, 1_234);
  assert.equal(created.maxEarlyRetries, DEFAULT_MAX_EARLY_RETRIES);
  assert.equal(created.earlyInterruptCount, 0);
  assert.equal(created.attempts.length, 0);
  assert.equal(created.coveredRefs.length, 0);
  assert.equal(created.remainingText, undefined);
  assert.equal(created.idempotencyKey, undefined);
  assert.deepEqual(created.sourceRefs, [REF_A]);
});

test('S2.1 speech 必填非空：空串、纯空白与缺失都拒绝建条', () => {
  const outbox = new InMemoryAnnouncementOutbox();

  for (const speech of ['', '   ', '\n\t ']) {
    assert.throws(
      () => outbox.enqueue({ payload: { speech } }),
      `speech=${JSON.stringify(speech)}`,
    );
  }
  assert.throws(() => outbox.enqueue({ payload: {} as AnnouncementPayload }), 'speech 缺失');
  assert.equal(outbox.listAll().length, 0, '被拒绝的 enqueue 不得留下条目');
});

// ---------------------------------------------------------------- S2.2 打断分级与重试上限

test('S2.2 none/early 打断在重试上限内保持 pending，超过上限转 partially_delivered', () => {
  const outbox = new InMemoryAnnouncementOutbox();
  const created = addAnnouncement(outbox, {
    sourceRefs: [REF_A],
    payload: { speech: SPEECH, verbatim: VERBATIM },
  });
  assert.equal(created.maxEarlyRetries, DEFAULT_MAX_EARLY_RETRIES);

  const first = outbox.recordAttempt(
    created.announceId,
    { kind: 'interrupted', progress: 'none' },
    2_000,
  );
  assert.equal(first.status, 'pending');
  assert.equal(first.earlyInterruptCount, 1);
  assert.deepEqual(first.attempts.map((attempt) => attempt.attemptSeq), [1]);
  assert.deepEqual(idsOf(outbox.listPending()), [created.announceId]);
  assert.equal(outbox.listPartialNotes().length, 0);

  const second = outbox.recordAttempt(
    created.announceId,
    { kind: 'interrupted', progress: 'early' },
    3_000,
  );
  assert.equal(second.status, 'pending');
  assert.equal(second.earlyInterruptCount, 2);
  assert.deepEqual(second.attempts.map((attempt) => attempt.attemptSeq), [1, 2]);
  assert.deepEqual(idsOf(outbox.listPending()), [created.announceId]);
  assert.equal(outbox.get(created.announceId)?.remainingText, undefined);

  const third = outbox.recordAttempt(
    created.announceId,
    { kind: 'interrupted', progress: 'early', remainingText: REMAINING },
    4_000,
  );
  assert.equal(third.status, 'partially_delivered');
  assert.equal(third.earlyInterruptCount, 3);
  assert.equal(third.remainingText, REMAINING);
  assert.deepEqual(third.attempts.map((attempt) => attempt.attemptSeq), [1, 2, 3]);
  assert.equal(outbox.listPending().length, 0);
  assert.deepEqual(idsOf(outbox.listPartialNotes()), [created.announceId]);
});

test('S2.2 早段重试超限按 outcome→verbatim→summary→speech 落 remainingText', () => {
  const cases: ReadonlyArray<{
    readonly payload: AnnouncementPayload;
    readonly outcome: DeliveryAttemptOutcome;
    readonly expected: string;
  }> = [
    {
      payload: { speech: SPEECH, verbatim: VERBATIM, summary: SUMMARY },
      outcome: { kind: 'interrupted', progress: 'none', remainingText: REMAINING },
      expected: REMAINING,
    },
    {
      payload: { speech: SPEECH, verbatim: VERBATIM, summary: SUMMARY },
      outcome: { kind: 'interrupted', progress: 'none' },
      expected: VERBATIM,
    },
    {
      payload: { speech: SPEECH, summary: SUMMARY },
      outcome: { kind: 'interrupted', progress: 'early' },
      expected: SUMMARY,
    },
    {
      payload: { speech: SPEECH },
      outcome: { kind: 'interrupted', progress: 'early' },
      expected: SPEECH,
    },
  ];

  for (const item of cases) {
    const outbox = new InMemoryAnnouncementOutbox();
    const created = addAnnouncement(outbox, {
      sourceRefs: [REF_A],
      payload: item.payload,
    });

    outbox.recordAttempt(created.announceId, { kind: 'interrupted', progress: 'none' }, 2_000);
    outbox.recordAttempt(created.announceId, { kind: 'interrupted', progress: 'none' }, 3_000);
    const partial = outbox.recordAttempt(created.announceId, item.outcome, 4_000);

    assert.equal(partial.status, 'partially_delivered');
    assert.equal(partial.remainingText, item.expected);
    assert.equal(outbox.listPending().length, 0);
    assert.deepEqual(idsOf(outbox.listPartialNotes()), [created.announceId]);
  }
});

test('S2.2 substantial 打断立即转 partially_delivered 且不计入早段重试', () => {
  const outbox = new InMemoryAnnouncementOutbox();
  const created = addAnnouncement(outbox, {
    sourceRefs: [REF_A],
    payload: { speech: SPEECH, summary: SUMMARY },
  });

  const partial = outbox.recordAttempt(
    created.announceId,
    { kind: 'interrupted', progress: 'substantial' },
    2_000,
  );

  assert.equal(partial.status, 'partially_delivered');
  assert.equal(partial.remainingText, SUMMARY);
  assert.equal(partial.earlyInterruptCount, 0);
  assert.deepEqual(partial.attempts.map((attempt) => attempt.attemptSeq), [1]);
  assert.equal(outbox.listPending().length, 0);
  assert.deepEqual(idsOf(outbox.listPartialNotes()), [created.announceId]);
});

test('S2.2 spoken / covered_foreground 转 delivered 并退出待播与部分注记', () => {
  const outcomes: readonly DeliveryAttemptOutcome[] = [
    { kind: 'spoken', spokenText: '全文播完' },
    { kind: 'covered_foreground', reason: '前台已代播' },
  ];

  for (const outcome of outcomes) {
    const outbox = new InMemoryAnnouncementOutbox();
    const created = addAnnouncement(outbox, { sourceRefs: [REF_A] });
    const delivered = outbox.recordAttempt(created.announceId, outcome, 2_000);

    assert.equal(delivered.status, 'delivered');
    assert.equal(delivered.remainingText, undefined);
    assert.equal(delivered.attempts.length, 1);
    assert.equal(delivered.attempts[0]!.outcome.kind, outcome.kind);
    assert.equal(outbox.listPending().length, 0);
    assert.equal(outbox.listPartialNotes().length, 0);
    assert.deepEqual(idsOf(outbox.listAll()), [created.announceId]);
  }
});

test('S2.2 spoken / covered_foreground 显式清空残留的 remainingText', () => {
  const spoken = applyDeliveryAttempt(
    { ...pendingAnnouncement(), remainingText: REMAINING },
    { kind: 'spoken' },
    2_000,
  );
  assert.equal(spoken.announcement.status, 'delivered');
  assert.equal(spoken.announcement.remainingText, undefined);

  const covered = applyDeliveryAttempt(
    { ...pendingAnnouncement(), remainingText: REMAINING },
    { kind: 'covered_foreground', reason: '前台代播' },
    3_000,
  );
  assert.equal(covered.announcement.status, 'delivered');
  assert.equal(covered.announcement.remainingText, undefined);
});

// ---------------------------------------------------------------- S2.3 合批前台代播覆盖

test('S2.3 单源播报被前台覆盖后立刻转 delivered', () => {
  const outbox = new InMemoryAnnouncementOutbox();
  const created = addAnnouncement(outbox, { sourceRefs: [REF_A], atMs: 1_000 });

  outbox.markSourceCovered(REF_A, '前台已代播', 2_000);

  const delivered = requireAnnouncement(outbox, created.announceId);
  assert.equal(delivered.status, 'delivered');
  assert.deepEqual(delivered.coveredRefs, [REF_A]);
  assert.equal(delivered.updatedAtMs, 2_000);
  assert.equal(delivered.attempts.length, 1);

  const attempt = delivered.attempts[0]!;
  assert.equal(attempt.attemptSeq, 1);
  assert.equal(attempt.atMs, 2_000);
  const outcome = attempt.outcome;
  assert.ok(outcome.kind === 'covered_foreground');
  assert.equal(outcome.reason, '前台已代播');

  assert.equal(outbox.listPending().length, 0);
  assert.equal(outbox.listPartialNotes().length, 0);
});

test('S2.3 合批播报须覆盖全部 sourceRefs 才转 delivered', () => {
  const outbox = new InMemoryAnnouncementOutbox();
  const batch = addAnnouncement(outbox, { sourceRefs: [REF_A, REF_B], atMs: 1_000 });
  const single = addAnnouncement(outbox, { sourceRefs: [REF_A], atMs: 1_001 });
  const system = addAnnouncement(outbox, { atMs: 1_002 });

  outbox.markSourceCovered(REF_A, '前台合批第一段', 2_000);

  const partiallyCovered = requireAnnouncement(outbox, batch.announceId);
  assert.equal(partiallyCovered.status, 'pending');
  assert.deepEqual(partiallyCovered.coveredRefs, [REF_A]);
  assert.equal(partiallyCovered.attempts.length, 0, '未完成覆盖不产生播报 attempt');
  assert.deepEqual(idsOf(outbox.listPending()), [batch.announceId, system.announceId]);
  assert.equal(requireAnnouncement(outbox, single.announceId).status, 'delivered');
  assert.equal(
    requireAnnouncement(outbox, system.announceId).status,
    'pending',
    '0 源播报没有关联任务，不得被任意覆盖命中',
  );

  outbox.markSourceCovered(REF_B, '前台合批第二段', 3_000);

  const delivered = requireAnnouncement(outbox, batch.announceId);
  assert.equal(delivered.status, 'delivered');
  assert.deepEqual(delivered.coveredRefs, [REF_A, REF_B]);
  assert.equal(delivered.updatedAtMs, 3_000);
  assert.equal(delivered.attempts.length, 1);

  const outcome = delivered.attempts[0]!.outcome;
  assert.ok(outcome.kind === 'covered_foreground');
  assert.equal(outcome.reason, '前台合批第二段');
  assert.deepEqual(idsOf(outbox.listPending()), [system.announceId]);
  assert.equal(outbox.listPartialNotes().length, 0);
});

// ---------------------------------------------------------------- S2.4 显式取消与只读查询

test('S2.4 dismissPending 无 filter 清空全部 pending，不影响终态条目', () => {
  const outbox = new InMemoryAnnouncementOutbox();
  const first = addAnnouncement(outbox, { sourceRefs: [REF_A], atMs: 1_000 });
  const second = addAnnouncement(outbox, { sourceRefs: [REF_B], atMs: 1_001 });
  const system = addAnnouncement(outbox, { atMs: 1_002 });
  const delivered = addAnnouncement(outbox, { sourceRefs: [REF_C], atMs: 1_003 });
  const partial = addAnnouncement(outbox, { sourceRefs: [REF_C], atMs: 1_004 });

  outbox.recordAttempt(delivered.announceId, { kind: 'spoken' }, 1_100);
  outbox.recordAttempt(
    partial.announceId,
    { kind: 'interrupted', progress: 'substantial', remainingText: REMAINING },
    1_100,
  );

  outbox.dismissPending('用户清空了待播', undefined, 2_000);

  assert.equal(outbox.listPending().length, 0);
  for (const entry of [first, second, system]) {
    const dismissed = requireAnnouncement(outbox, entry.announceId);
    assert.equal(dismissed.status, 'dismissed');
    assert.equal(dismissed.updatedAtMs, 2_000);
    assert.equal(dismissed.attempts.length, 1);
    assert.equal(dismissed.remainingText, undefined);

    const outcome = dismissed.attempts[0]!.outcome;
    assert.ok(outcome.kind === 'dismissed');
    assert.equal(outcome.reason, '用户清空了待播');
  }

  assert.equal(requireAnnouncement(outbox, delivered.announceId).status, 'delivered');
  assert.equal(requireAnnouncement(outbox, delivered.announceId).attempts.length, 1);
  assert.equal(requireAnnouncement(outbox, partial.announceId).status, 'partially_delivered');
  assert.deepEqual(idsOf(outbox.listPartialNotes()), [partial.announceId]);
});

test('S2.4 dismissPending 按 announceIds 定点清空', () => {
  const outbox = new InMemoryAnnouncementOutbox();
  const first = addAnnouncement(outbox, { sourceRefs: [REF_A], atMs: 1_000 });
  const second = addAnnouncement(outbox, { sourceRefs: [REF_B], atMs: 1_001 });
  const third = addAnnouncement(outbox, { atMs: 1_002 });
  const fourth = addAnnouncement(outbox, { atMs: 1_003 });

  outbox.dismissPending('定点清空', { announceIds: [first.announceId, third.announceId] }, 2_000);

  assert.equal(requireAnnouncement(outbox, first.announceId).status, 'dismissed');
  assert.equal(requireAnnouncement(outbox, third.announceId).status, 'dismissed');
  assert.equal(requireAnnouncement(outbox, second.announceId).status, 'pending');
  assert.equal(requireAnnouncement(outbox, fourth.announceId).status, 'pending');
  assert.deepEqual(idsOf(outbox.listPending()), [second.announceId, fourth.announceId]);
});

test('S2.4 dismissPending 按 taskId 命中任一 sourceRefs', () => {
  const outbox = new InMemoryAnnouncementOutbox();
  const single = addAnnouncement(outbox, { sourceRefs: [REF_A], atMs: 1_000 });
  const otherTask = addAnnouncement(outbox, { sourceRefs: [REF_B], atMs: 1_001 });
  const batch = addAnnouncement(outbox, { sourceRefs: [REF_A, REF_B], atMs: 1_002 });
  const system = addAnnouncement(outbox, { atMs: 1_003 });
  const delivered = addAnnouncement(outbox, { sourceRefs: [REF_A], atMs: 1_004 });
  outbox.recordAttempt(delivered.announceId, { kind: 'spoken' }, 1_100);

  outbox.dismissPending('任务已取消', { taskId: REF_A.taskId }, 2_000);

  assert.equal(requireAnnouncement(outbox, single.announceId).status, 'dismissed');
  assert.equal(requireAnnouncement(outbox, batch.announceId).status, 'dismissed');
  assert.equal(requireAnnouncement(outbox, otherTask.announceId).status, 'pending');
  assert.equal(requireAnnouncement(outbox, system.announceId).status, 'pending');
  assert.equal(requireAnnouncement(outbox, delivered.announceId).status, 'delivered');
  assert.equal(requireAnnouncement(outbox, delivered.announceId).attempts.length, 1);

  outbox.dismissPending('重复清空', { taskId: REF_A.taskId }, 3_000);

  assert.equal(
    requireAnnouncement(outbox, single.announceId).attempts.length,
    1,
    '已 dismissed 的条目不得重复追加 attempt',
  );
  assert.equal(requireAnnouncement(outbox, batch.announceId).attempts.length, 1);
  assert.deepEqual(idsOf(outbox.listPending()), [otherTask.announceId, system.announceId]);
});

test('S2.4 listPending 按创建顺序只含 pending，listPartialNotes 只含带剩余文本的部分投递', () => {
  const outbox = new InMemoryAnnouncementOutbox();
  const first = addAnnouncement(outbox, { atMs: 1_000 });
  const second = addAnnouncement(outbox, { atMs: 1_001 });
  const third = addAnnouncement(outbox, { atMs: 1_002 });

  assert.deepEqual(idsOf(outbox.listPending()), [
    first.announceId,
    second.announceId,
    third.announceId,
  ]);

  outbox.recordAttempt(second.announceId, { kind: 'spoken' }, 2_000);
  assert.deepEqual(idsOf(outbox.listPending()), [first.announceId, third.announceId]);

  outbox.dismissPending('定点清空', { announceIds: [first.announceId] }, 3_000);
  assert.deepEqual(idsOf(outbox.listPending()), [third.announceId]);

  outbox.recordAttempt(third.announceId, { kind: 'interrupted', progress: 'early' }, 4_000);
  const partial = addAnnouncement(outbox, { atMs: 5_000 });
  outbox.recordAttempt(
    partial.announceId,
    { kind: 'interrupted', progress: 'substantial' },
    6_000,
  );

  assert.deepEqual(idsOf(outbox.listPending()), [third.announceId], '早段打断仍留在待播队列');
  const notes = outbox.listPartialNotes();
  assert.deepEqual(idsOf(notes), [partial.announceId]);
  assert.ok((notes[0]?.remainingText ?? '').length > 0, '部分注记必须带非空 remainingText');
  assert.equal(outbox.listAll().length, 4);
  assert.equal(outbox.get('missing-announcement'), undefined);
});

// ---------------------------------------------------------------- S2.2 终态幂等与冲突

test('S2.2 同语义终态重放 changed=false，冲突迁移抛 OutboxTransitionError', () => {
  const pending = pendingAnnouncement();

  const delivered = applyDeliveryAttempt(
    pending,
    { kind: 'spoken', spokenText: '全文' },
    2_000,
  );
  assert.equal(delivered.changed, true);
  assert.equal(delivered.announcement.status, 'delivered');
  assert.equal(delivered.announcement.remainingText, undefined);

  const spokenReplay = applyDeliveryAttempt(delivered.announcement, { kind: 'spoken' }, 3_000);
  assert.equal(spokenReplay.changed, false);
  assert.equal(spokenReplay.announcement.status, 'delivered');
  assert.equal(spokenReplay.announcement.attempts.length, 1);

  const coveredReplay = applyDeliveryAttempt(
    delivered.announcement,
    { kind: 'covered_foreground', reason: '迟到的覆盖' },
    4_000,
  );
  assert.equal(coveredReplay.changed, false);
  assert.equal(coveredReplay.announcement.status, 'delivered');
  assert.equal(coveredReplay.announcement.attempts.length, 1);

  const dismissed = applyDeliveryAttempt(
    { ...pending, remainingText: REMAINING },
    { kind: 'dismissed', reason: '用户取消' },
    2_000,
  );
  assert.equal(dismissed.changed, true);
  assert.equal(dismissed.announcement.status, 'dismissed');
  assert.equal(dismissed.announcement.remainingText, undefined);

  const dismissedReplay = applyDeliveryAttempt(
    dismissed.announcement,
    { kind: 'dismissed', reason: '用户取消' },
    3_000,
  );
  assert.equal(dismissedReplay.changed, false);
  assert.equal(dismissedReplay.announcement.status, 'dismissed');
  assert.equal(dismissedReplay.announcement.attempts.length, 1);

  const partial = applyDeliveryAttempt(
    pending,
    { kind: 'interrupted', progress: 'substantial', remainingText: REMAINING },
    2_000,
  );
  assert.equal(partial.changed, true);
  assert.equal(partial.announcement.status, 'partially_delivered');

  const partialReplay = applyDeliveryAttempt(
    partial.announcement,
    { kind: 'interrupted', progress: 'substantial' },
    3_000,
  );
  assert.equal(partialReplay.changed, false);
  assert.equal(partialReplay.announcement.status, 'partially_delivered');
  assert.equal(partialReplay.announcement.remainingText, REMAINING);
  assert.equal(partialReplay.announcement.attempts.length, 1);

  assert.equal(pending.status, 'pending', 'applyDeliveryAttempt 不得改写入参');
  assert.equal(pending.attempts.length, 0);

  assert.throws(
    () => applyDeliveryAttempt(dismissed.announcement, { kind: 'spoken' }, 3_000),
    OutboxTransitionError,
    'dismissed 后 spoken 是冲突迁移',
  );
  assert.throws(
    () => applyDeliveryAttempt(delivered.announcement, { kind: 'dismissed', reason: '迟到' }, 3_000),
    OutboxTransitionError,
    'delivered 后 dismissed 是冲突迁移',
  );
});

test('S2.2 maxEarlyRetries 可覆盖，边界按 <= 保持 pending', () => {
  const created = pendingAnnouncement({ maxEarlyRetries: 1 });
  assert.equal(created.maxEarlyRetries, 1);

  const first = applyDeliveryAttempt(
    created,
    { kind: 'interrupted', progress: 'none' },
    2_000,
  );
  assert.equal(first.announcement.status, 'pending');
  assert.equal(first.announcement.earlyInterruptCount, 1);

  const second = applyDeliveryAttempt(
    first.announcement,
    { kind: 'interrupted', progress: 'early' },
    3_000,
  );
  assert.equal(second.announcement.status, 'partially_delivered');
  assert.equal(second.announcement.earlyInterruptCount, 2);
  assert.equal(second.announcement.remainingText, VERBATIM);
});

test('S2.1/S2.2 outbox 禁止调用方伪造 announceId、拦截非法 outcome 并防引用别名篡改', () => {
  const outbox = new InMemoryAnnouncementOutbox();

  const injectedFirst = outbox.enqueue({
    announceId: `${REF_A.taskId}:${REF_A.attemptId}`,
    sourceRefs: [REF_A],
    payload: { speech: SPEECH },
    atMs: 1_000,
  } as unknown as Parameters<typeof outbox.enqueue>[0]);
  const injectedSecond = outbox.enqueue({
    announceId: `${REF_A.taskId}:${REF_A.attemptId}`,
    sourceRefs: [REF_A],
    payload: { speech: SPEECH },
    atMs: 1_001,
  } as unknown as Parameters<typeof outbox.enqueue>[0]);
  assert.notEqual(injectedFirst.announceId, `${REF_A.taskId}:${REF_A.attemptId}`);
  assert.notEqual(injectedSecond.announceId, `${REF_A.taskId}:${REF_A.attemptId}`);
  assert.notEqual(injectedFirst.announceId, injectedSecond.announceId);

  const mutableOutcome: {
    kind: 'interrupted';
    progress: 'none' | 'early' | 'substantial';
    remainingText?: string;
  } = {
    kind: 'interrupted',
    progress: 'early',
    remainingText: '前半段',
  };
  const afterInterrupt = outbox.recordAttempt(injectedFirst.announceId, mutableOutcome, 2_000);
  mutableOutcome.progress = 'substantial';
  mutableOutcome.remainingText = '被外部篡改';
  (afterInterrupt as { status: string }).status = 'dismissed';
  const reread = requireAnnouncement(outbox, injectedFirst.announceId);
  assert.equal(reread.status, 'pending');
  const firstRecord = reread.attempts[0];
  assert.ok(firstRecord !== undefined && firstRecord.outcome.kind === 'interrupted');
  assert.equal(firstRecord.outcome.progress, 'early');
  assert.equal(firstRecord.outcome.remainingText, '前半段');

  assert.throws(
    () => outbox.recordAttempt(
      injectedSecond.announceId,
      { kind: 'bogus_kind' } as unknown as DeliveryAttemptOutcome,
      2_100,
    ),
    (error: unknown) => error instanceof TypeError || error instanceof OutboxTransitionError,
  );
  assert.throws(
    () => outbox.recordAttempt(
      injectedSecond.announceId,
      { kind: 'interrupted', progress: 'unknown_progress' } as unknown as DeliveryAttemptOutcome,
      2_200,
    ),
    (error: unknown) => error instanceof TypeError || error instanceof OutboxTransitionError,
  );
  const untouched = requireAnnouncement(outbox, injectedSecond.announceId);
  assert.equal(untouched.status, 'pending');
  assert.equal(untouched.earlyInterruptCount, 0);
  assert.equal(untouched.attempts.length, 0);
});


