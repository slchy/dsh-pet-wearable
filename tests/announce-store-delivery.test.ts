import assert from 'node:assert/strict';
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { createRequire, syncBuiltinESMExports } from 'node:module';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';

import { AnnounceStore, type AnnounceEntry } from '../src/announce-store.ts';

function withQueue(run: (file: string) => void): void {
  const dir = mkdtempSync(join(tmpdir(), 'announce-delivery-'));
  try {
    run(join(dir, 'announce.jsonl'));
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
}

function open(file: string, maxItems = 20): AnnounceStore {
  const store = AnnounceStore.open({ file, maxItems });
  assert.ok(store);
  return store;
}

function identity(taskId: string, attemptId: string) {
  return { attemptId, deliveryId: `${taskId}:${attemptId}` };
}

test('durable delivery replay is idempotent and preserves the first report', () => withQueue((file) => {
  const extra = identity('task', 'a1');
  const store = open(file);
  assert.equal(store.push('first report', 'happy', 'task', extra), 1);
  const first = store.claim();
  const before = readFileSync(file);
  const reopened = open(file);

  // A replay that only carries the delivery key still addresses the original entry.
  assert.equal(reopened.push('replayed report', 'calm', undefined, extra), 1);
  assert.deepEqual(reopened.claim(), first);
  assert.deepEqual(readFileSync(file), before);
}));

test('two attempts of one task occupy separate durable entries and commit independently', () => withQueue((file) => {
  const store = open(file);
  const first = identity('task', 'a1');
  const second = identity('task', 'a2');
  assert.equal(store.push('same report', undefined, 'task', first), 1);
  assert.equal(store.push('same report', undefined, 'task', second), 2, 'taskId must not collapse distinct deliveries');
  const [oldEntry, newEntry] = store.claim();
  assert.ok(oldEntry && newEntry);
  assert.equal(oldEntry.deliveryId, first.deliveryId);
  assert.equal(newEntry.deliveryId, second.deliveryId);
  assert.notEqual(oldEntry.id, newEntry.id);

  store.commit([oldEntry.id]);
  store.commit([oldEntry.id]);
  assert.deepEqual(open(file).claim(), [newEntry]);
}));

test('durable entries exceed maxItems and only the oldest legacy entry is evicted', () => withQueue((file) => {
  const store = open(file, 2);
  assert.equal(store.push('durable 1', undefined, 'durable', identity('durable', 'a1')), 1);
  assert.equal(store.push('legacy 1', undefined, 'legacy-1'), 2);
  assert.equal(store.push('durable 2', undefined, 'other', identity('other', 'a1')), 3);
  assert.equal(store.push('legacy 2', undefined, 'legacy-2'), 4);
  assert.equal(store.push('durable 3', undefined, 'third', identity('third', 'a1')), 5);
  assert.equal(store.push('legacy 3', undefined, 'legacy-3'), 5);

  assert.deepEqual(open(file, 2).claim().map(({ text, deliveryId }) => [text, deliveryId]), [
    ['durable 1', 'durable:a1'],
    ['durable 2', 'other:a1'],
    ['legacy 2', undefined],
    ['durable 3', 'third:a1'],
    ['legacy 3', undefined],
  ]);
}));

test('JSONL round-trips delivery and announcement identity with speech metadata', () => withQueue((file) => {
  const extra = {
    ...identity('task', 'a1'),
    verbatim: true,
    needsConfirm: '要设提醒吗？',
    query: '帮我查门牌',
  };
  const store = open(file);
  assert.equal(store.push('门牌是 2107\n请逐字读出。', 'happy', 'task', extra), 1);
  const raw = readFileSync(file, 'utf8');
  assert.ok(raw.endsWith('\n'));
  const lines = raw.trimEnd().split('\n');
  assert.equal(lines.length, 1);
  const row = JSON.parse(lines.join('')) as AnnounceEntry;
  assert.ok(row.id);
  assert.equal(row.taskId, 'task');
  assert.equal(row.attemptId, extra.attemptId, 'attemptId must be written to JSONL');
  assert.equal(row.deliveryId, extra.deliveryId, 'deliveryId must be written to JSONL');
  const reopened = open(file);
  assert.deepEqual(reopened.claim(), [{
    id: row.id, t: row.t, text: '门牌是 2107\n请逐字读出。', emotion: 'happy', taskId: 'task', ...extra,
  }]);
  assert.deepEqual(reopened.claim(), [row], 'claim is non-destructive and keeps the persisted id');
}));

test('legacy JSONL skips bad rows and retains task dedupe, FIFO cap, stable ids and drain shape', () => withQueue((file) => {
  writeFileSync(file, [
    '{"t":1,"speech":"old speech field","taskId":"old","emotion":"calm"}',
    'not json',
    '{"t":2}',
    '{"t":3,"text":"second","taskId":"kept"}',
    '',
  ].join('\n'));
  const store = open(file, 2);
  const first = store.claim();
  assert.deepEqual(first.map(({ text }) => text), ['old speech field', 'second']);
  assert.ok(first.every((entry) => entry.id && !('attemptId' in entry) && !('deliveryId' in entry)));
  assert.deepEqual(open(file, 2).claim(), first);
  const before = readFileSync(file);
  assert.equal(store.push('duplicate old report', undefined, 'old'), 2);
  assert.deepEqual(readFileSync(file), before);

  assert.equal(store.push('newest', 'happy'), 2);
  assert.deepEqual(open(file, 2).claim().slice(0, 1), first.slice(1));
  assert.deepEqual(store.drain(), [{ text: 'second' }, { text: 'newest', emotion: 'happy' }]);
  assert.equal(store.size, 0);
}));

test('failed durable push and commit preserve the queue bytes for a later handoff', (t) => withQueue((file) => {
  const fs = createRequire(import.meta.url)('node:fs') as typeof import('node:fs');
  const store = open(file);
  const existing = { id: 'on-disk-id', t: 1, text: 'waiting', taskId: 'old', ...identity('old', 'a1') };
  writeFileSync(file, `${JSON.stringify(existing)}\n`);
  const before = readFileSync(file);
  const rename = fs.renameSync;
  let failures = 0;
  t.mock.method(fs, 'renameSync', (from: Parameters<typeof rename>[0], to: Parameters<typeof rename>[1]) => {
    if (String(to) === file) {
      failures += 1;
      throw Object.assign(new Error('injected queue rename failure'), { code: 'EIO' });
    }
    return rename(from, to);
  });
  syncBuiltinESMExports();
  const next = identity('new', 'a1');
  try {
    assert.equal(store.push('not written yet', 'happy', 'new', next), 0);
    assert.deepEqual(readFileSync(file), before);
    store.commit([existing.id]);
    assert.deepEqual(readFileSync(file), before);
    assert.equal(failures, 2, 'both queue replacements must encounter the injected failure');
  } finally {
    t.mock.restoreAll();
    syncBuiltinESMExports();
  }

  assert.equal(store.push('written after repair', 'happy', 'new', next), 2);
  const reopened = open(file);
  const [oldEntry, newEntry] = reopened.claim();
  assert.deepEqual(oldEntry, existing);
  assert.equal(newEntry?.deliveryId, next.deliveryId);
  reopened.commit([existing.id]);
  assert.deepEqual(open(file).claim(), [newEntry]);
}));

// S5 / A1–A5
// - durable delivery replay is idempotent and preserves the first report
// - two attempts of one task occupy separate durable entries and commit independently
// - durable entries exceed maxItems and only the oldest legacy entry is evicted
// - JSONL round-trips delivery and announcement identity with speech metadata
// - legacy JSONL skips bad rows and retains task dedupe, FIFO cap, stable ids and drain shape
// - failed durable push and commit preserve the queue bytes for a later handoff
