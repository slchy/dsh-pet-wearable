/**
 * S5：Web 同步包里的 `AnnounceStore` 全字段保真。
 *
 * `npm run test:web` 会先执行 `sync:voice`，把仓根 `src/announce-store.ts` 复制到
 * `src/voice/announce-store.ts`；本文件直接 import 同步副本，保证 Web 包随 tarball
 * 发布的队列实现与 CLI / 部署侧是同一份，而不是一份停更的旧拷贝。
 *
 * 期望：往返保真用例在当前桩上是 RED（`push` 还没落盘 extra，`read` 也不解析）；
 * 假值过滤与旧行兼容是守护用例，实现前后都应保持 GREEN。
 */
import assert from 'node:assert/strict';
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';

import { AnnounceStore, type AnnounceExtra } from '../src/voice/announce-store.ts';

function openStore(file: string): AnnounceStore {
  const store = AnnounceStore.open({ file, log: () => {} });
  assert.ok(store, 'file 非空时 open 必须返回实例');
  return store;
}

/** 直接看磁盘上的 JSONL，证明字段是落盘的而不是只在内存里转了一圈。 */
function rawLines(file: string): Record<string, unknown>[] {
  return readFileSync(file, 'utf8')
    .split('\n')
    .filter((line) => line.trim() !== '')
    .map((line) => JSON.parse(line) as Record<string, unknown>);
}

test('push 的 verbatim / needsConfirm / query 在重新 open 后完整保真', () => {
  const dir = mkdtempSync(join(tmpdir(), 'announce-web-fidelity-'));
  const file = join(dir, 'announce.jsonl');
  const extra: AnnounceExtra = {
    verbatim: true,
    needsConfirm: '要确认吗',
    query: '查日程',
  };
  try {
    const first = openStore(file);
    assert.equal(first.push('逐字内容', 'happy', 'web-bg-1', extra), 1);

    // 新的实例 = 模拟进程重启：只能从 JSONL 读回，不能靠进程内的残留状态。
    const reopened = openStore(file);
    const entries = reopened.claim();
    assert.equal(entries.length, 1);
    const entry = entries[0];
    assert.ok(entry, '重新 open 后应当能 claim 到一条');
    assert.equal(entry.text, '逐字内容');
    assert.equal(entry.emotion, 'happy');
    assert.equal(entry.taskId, 'web-bg-1');
    assert.equal(entry.verbatim, true, 'verbatim 必须原样落盘并读回');
    assert.equal(entry.needsConfirm, '要确认吗');
    assert.equal(entry.query, '查日程');

    const raw = rawLines(file);
    assert.equal(raw.length, 1);
    const line = raw[0];
    assert.ok(line);
    assert.equal(line['verbatim'], true);
    assert.equal(line['needsConfirm'], '要确认吗');
    assert.equal(line['query'], '查日程');

    reopened.commit([entry.id]);
    assert.equal(reopened.claim().length, 0, 'commit 之后队列应当清空');
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('verbatim: false 与空串不落盘多余键', () => {
  const dir = mkdtempSync(join(tmpdir(), 'announce-web-blank-'));
  const file = join(dir, 'announce.jsonl');
  const blank: AnnounceExtra = { verbatim: false, needsConfirm: '', query: '' };
  try {
    const store = openStore(file);
    store.push('不需要逐字也不必确认的一条', 'calm', 'web-bg-2', blank);

    const raw = rawLines(file);
    assert.equal(raw.length, 1);
    const line = raw[0];
    assert.ok(line);
    // 既有字段照常落盘，只是三个新键一个都不许多出来。
    assert.equal(line['text'], '不需要逐字也不必确认的一条');
    assert.equal(line['emotion'], 'calm');
    assert.equal(line['taskId'], 'web-bg-2');
    assert.equal('verbatim' in line, false, 'verbatim: false 不应落盘');
    assert.equal('needsConfirm' in line, false, '空串 needsConfirm 不应落盘');
    assert.equal('query' in line, false, '空串 query 不应落盘');

    const entries = openStore(file).claim();
    assert.equal(entries.length, 1);
    const entry = entries[0];
    assert.ok(entry);
    assert.equal(entry.verbatim, undefined);
    assert.equal(entry.needsConfirm, undefined);
    assert.equal(entry.query, undefined);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('不含新字段的旧 JSONL 行仍可 claim，三个新字段均为 undefined', () => {
  const dir = mkdtempSync(join(tmpdir(), 'announce-web-legacy-'));
  const file = join(dir, 'announce.jsonl');
  try {
    writeFileSync(file, [
      JSON.stringify({
        id: 'legacy-1',
        t: 1,
        text: '旧格式的一条',
        emotion: 'happy',
        taskId: 'old-task',
      }),
      // 更旧的行连 id 都没有：仍按「位置 + 内容」稳定派生。
      JSON.stringify({ t: 2, text: '没有 id 的旧行' }),
      // 旧行里带着假值：读出来统一归一成「没有」，不能变成 false / 空串。
      JSON.stringify({
        id: 'legacy-3',
        t: 3,
        text: '旧行带着假值',
        verbatim: false,
        needsConfirm: '',
        query: '',
      }),
      '',
    ].join('\n'));

    const entries = openStore(file).claim();
    assert.equal(entries.length, 3);

    const first = entries[0];
    assert.ok(first);
    assert.equal(first.id, 'legacy-1');
    assert.equal(first.text, '旧格式的一条');
    assert.equal(first.emotion, 'happy');
    assert.equal(first.taskId, 'old-task');
    assert.equal(first.verbatim, undefined, '旧行没有 verbatim，读出来应当是 undefined');
    assert.equal(first.needsConfirm, undefined);
    assert.equal(first.query, undefined);

    const second = entries[1];
    assert.ok(second);
    assert.match(second.id, /^legacy-/u, '没有 id 的旧行仍应派生 id');
    assert.equal(second.text, '没有 id 的旧行');
    assert.equal(second.verbatim, undefined);
    assert.equal(second.needsConfirm, undefined);
    assert.equal(second.query, undefined);

    const third = entries[2];
    assert.ok(third);
    assert.equal(third.text, '旧行带着假值');
    assert.equal(third.verbatim, undefined, 'verbatim: false 读回来就是「没有」');
    assert.equal(third.needsConfirm, undefined);
    assert.equal(third.query, undefined);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});