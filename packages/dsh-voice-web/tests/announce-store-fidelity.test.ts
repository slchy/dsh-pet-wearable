/**
 * Web 同步包里的 Schema v2 单文件账本 + AnnouncementOutbox 全字段往返保真。
 *
 * `npm run test:web` 会先执行 `sync:voice`，把仓根 `src/background-task-ledger-v2.ts`
 * 与 `src/announcement-outbox.ts` 同步到 `src/voice/`；本测试直接验证同步副本的持久
 * payload 保真、状态迁移与跨重启恢复，确保 Web 包随 tarball 发布的实现与 CLI 一致。
 */
import assert from 'node:assert/strict';
import { mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';

import { InMemoryAnnouncementOutbox } from '../src/voice/announcement-outbox.ts';
import { FileBackgroundTaskLedgerV2 } from '../src/voice/background-task-ledger-v2.ts';

test('同步的 FileBackgroundTaskLedgerV2 outbox 跨重启完整保留 speech / verbatim / needsConfirm / query', () => {
  const dir = mkdtempSync(join(tmpdir(), 'outbox-web-fidelity-'));
  const file = join(dir, 'background-tasks.jsonl');
  try {
    const first = FileBackgroundTaskLedgerV2.open({ file, processEpoch: 'web-epoch-1' });
    let announceId = '';
    try {
      const ref = first.create({
        taskId: 'web-bg-1',
        attemptId: 'attempt-1',
        query: '查日程',
        source: 'tool_call',
        silent: false,
      });
      first.start(ref.taskId, ref.attemptId);
      const recorded = first.recordResult(ref.taskId, ref.attemptId, {
        attemptId: ref.attemptId,
        status: 'completed',
        summary: '日程摘要',
        speech: '逐字内容',
        verbatim: '逐字内容',
        emotion: 'happy',
        query: '查日程',
        needsConfirm: '要确认吗',
        verbatimRequired: true,
      });
      assert.equal(recorded.outcome, 'recorded');
      assert.ok(recorded.announcement !== undefined);
      announceId = recorded.announcement.announceId;
    } finally {
      first.close();
    }

    const raw = readFileSync(file, 'utf8').trimEnd().split('\n').map((line) => JSON.parse(line) as Record<string, unknown>);
    assert.ok(raw.some((row) => row['type'] === 'announce.enqueued'));

    const reopened = FileBackgroundTaskLedgerV2.open({ file, processEpoch: 'web-epoch-2' });
    try {
      const pending = reopened.outbox.listPending();
      assert.equal(pending.length, 1);
      const entry = pending[0];
      assert.ok(entry);
      assert.equal(entry.announceId, announceId);
      assert.deepEqual(entry.sourceRefs, [{ taskId: 'web-bg-1', attemptId: 'attempt-1' }]);
      assert.equal(entry.payload.speech, '逐字内容');
      assert.equal(entry.payload.emotion, 'happy');
      assert.equal(entry.payload.verbatim, '逐字内容');
      assert.equal(entry.payload.verbatimRequired, true);
      assert.equal(entry.payload.needsConfirm, '要确认吗');
      assert.equal(entry.payload.query, '查日程');

      reopened.outbox.recordAttempt(entry.announceId, { kind: 'spoken' });
      assert.equal(reopened.outbox.listPending().length, 0);
    } finally {
      reopened.close();
    }
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('同步的 InMemoryAnnouncementOutbox 保持待播与部分投递注记隔离', () => {
  const outbox = new InMemoryAnnouncementOutbox();
  const created = outbox.enqueue({
    sourceRefs: [],
    payload: { speech: '不需要逐字也不必确认的一条', emotion: 'calm' },
  });
  assert.equal(outbox.listPending().length, 1);
  assert.equal(created.payload.verbatim, undefined);
  assert.equal(created.payload.needsConfirm, undefined);
  assert.equal(created.payload.query, undefined);

  outbox.recordAttempt(created.announceId, {
    kind: 'interrupted',
    progress: 'substantial',
    remainingText: '后半段内容',
  });
  assert.equal(outbox.listPending().length, 0);
  assert.equal(outbox.listPartialNotes()[0]?.remainingText, '后半段内容');
});
