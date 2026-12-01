import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import {
  appendFileSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  rmSync,
  statSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test, type TestContext } from 'node:test';
import { fileURLToPath } from 'node:url';

import { FileBackgroundTaskLedgerV2 } from '../src/background-task-ledger-v2.ts';
import { checkLedgerWalHealth, formatLedgerHealthReport } from '../src/ledger-health.ts';
import { DIALOG_SCENARIOS, runDialogScenarios } from '../src/pet/sim/dialog-scenarios.ts';

type WalRecord = Record<string, unknown>;

function createTempDirectory(t: TestContext): string {
  const directory = mkdtempSync(join(tmpdir(), 'tb-s5-runtime-'));
  t.after(() => {
    rmSync(directory, { recursive: true, force: true });
  });
  return directory;
}

function openLedger(
  t: TestContext,
  file: string,
  processEpoch: string,
): { ledger: FileBackgroundTaskLedgerV2; close: () => void } {
  const ledger = FileBackgroundTaskLedgerV2.open({ file, processEpoch });
  let closed = false;
  const close = (): void => {
    if (!closed) {
      closed = true;
      ledger.close();
    }
  };
  t.after(close);
  return { ledger, close };
}

function createCompletedTask(
  ledger: FileBackgroundTaskLedgerV2,
  query: string,
): { taskId: string; attemptId: string } {
  const { taskId, attemptId } = ledger.create({
    query,
    source: 'tool_call',
    silent: false,
  });
  ledger.start(taskId, attemptId);
  ledger.recordResult(
    taskId,
    attemptId,
    {
      attemptId,
      status: 'completed',
      summary: `${query} completed`,
      query,
    },
    { enqueue: false },
  );
  return { taskId, attemptId };
}

function enqueueAnnouncement(
  ledger: FileBackgroundTaskLedgerV2,
  sourceRef: { taskId: string; attemptId: string },
  speech: string,
): string {
  return ledger.outbox.enqueue({
    sourceRefs: [sourceRef],
    payload: { speech },
  }).announceId;
}

function seedHealthyWal(
  t: TestContext,
  epoch: string,
): { directory: string; file: string; ledger: FileBackgroundTaskLedgerV2; close: () => void } {
  const directory = createTempDirectory(t);
  const file = join(directory, 'ledger.jsonl');
  const { ledger, close } = openLedger(t, file, epoch);
  const sourceRef = createCompletedTask(ledger, `${epoch} task`);
  const announceId = enqueueAnnouncement(ledger, sourceRef, `${epoch} announcement`);
  ledger.outbox.recordAttempt(announceId, { kind: 'spoken' });
  return { directory, file, ledger, close };
}

function readWalRecords(file: string): WalRecord[] {
  return readFileSync(file, 'utf8')
    .split(/\r?\n/u)
    .filter((line) => line.length > 0)
    .map((line) => JSON.parse(line) as WalRecord);
}

function writeWalRecords(file: string, records: WalRecord[]): void {
  writeFileSync(file, `${records.map((record) => JSON.stringify(record)).join('\n')}\n`, 'utf8');
}

function replaceFirstSourceRefs(value: unknown): boolean {
  if (Array.isArray(value)) {
    for (const child of value) {
      if (replaceFirstSourceRefs(child)) return true;
    }
    return false;
  }
  if (value === null || typeof value !== 'object') return false;
  const record = value as Record<string, unknown>;
  if (Array.isArray(record['sourceRefs'])) {
    record['sourceRefs'] = [{ taskId: 'missing-task', attemptId: 'missing-attempt' }];
    return true;
  }
  for (const child of Object.values(record)) {
    if (replaceFirstSourceRefs(child)) return true;
  }
  return false;
}

test('TB-R3.1 checks an open WAL without changing bytes or breaking its writer lock', (t) => {
  const directory = createTempDirectory(t);
  const file = join(directory, 'open-ledger.jsonl');
  const { ledger } = openLedger(t, file, 'health-open-writer');

  const completedTask = createCompletedTask(ledger, 'completed task');
  const pendingTask = createCompletedTask(ledger, 'pending announcement task');
  enqueueAnnouncement(ledger, completedTask, 'pending speech');
  const deliveredAnnouncementId = enqueueAnnouncement(ledger, pendingTask, 'delivered speech');
  ledger.outbox.recordAttempt(deliveredAnnouncementId, { kind: 'spoken' });

  const lockFile = `${file}.lock`;
  const lockStatBefore = statSync(lockFile);
  const walStatBefore = statSync(file);
  const dirEntriesBefore = readdirSync(directory).sort();
  const bytesBeforeCheck = readFileSync(file);
  const report = checkLedgerWalHealth(file);
  const bytesAfterCheck = readFileSync(file);
  const lockStatAfter = statSync(lockFile);
  const walStatAfter = statSync(file);
  const dirEntriesAfter = readdirSync(directory).sort();

  assert.equal(report.ok, true);
  assert.equal(report.summary.coldReplayEquivalent, true);
  assert.equal(report.findings.filter((finding) => finding.severity === 'error').length, 0);
  assert.equal(report.summary.taskCount, 2);
  assert.equal(report.summary.announcementCount, 2);
  assert.equal(report.summary.pendingAnnouncements, 1);
  assert.deepEqual(bytesAfterCheck, bytesBeforeCheck);
  assert.deepEqual(dirEntriesAfter, dirEntriesBefore);
  assert.equal(walStatAfter.size, walStatBefore.size);
  assert.equal(walStatAfter.mtimeMs, walStatBefore.mtimeMs);
  assert.equal(lockStatAfter.ino, lockStatBefore.ino);
  assert.equal(lockStatAfter.size, lockStatBefore.size);
  assert.equal(lockStatAfter.mtimeMs, lockStatBefore.mtimeMs);

  const formatted = formatLedgerHealthReport(report);
  assert.ok(formatted.length > 0);
  assert.match(formatted, /\b(?:ok|healthy|pass)\b/iu);
  assert.ok(formatted.includes(String(report.summary.taskCount)));
  assert.ok(formatted.includes(String(report.summary.announcementCount)));
  assert.ok(formatted.includes(String(report.summary.pendingAnnouncements)));

  createCompletedTask(ledger, 'task written after health check');
  const afterWriteReport = checkLedgerWalHealth(file);

  assert.equal(afterWriteReport.ok, true);
  assert.equal(afterWriteReport.summary.taskCount, report.summary.taskCount + 1);
  assert.ok(readFileSync(file).length > bytesBeforeCheck.length);
});

test('TB-R3.1 reports a missing WAL as an error', (t) => {
  const directory = createTempDirectory(t);
  const report = checkLedgerWalHealth(join(directory, 'missing.jsonl'));

  assert.equal(report.ok, false);
  assert.ok(
    report.findings.some(
      (finding) => finding.code === 'file_missing' && finding.severity === 'error',
    ),
  );
});

test('TB-R3.1 accepts a torn final line as a warning when cold replay remains equivalent', (t) => {
  const fixture = seedHealthyWal(t, 'torn-tail');
  fixture.close();

  appendFileSync(fixture.file, '{"schema":2,"ledgerSeq":99', 'utf8');

  const report = checkLedgerWalHealth(fixture.file);

  assert.equal(report.summary.tornTailLines, 1);
  assert.ok(
    report.findings.some(
      (finding) => finding.code === 'torn_tail' && finding.severity === 'warn',
    ),
  );
  assert.equal(report.summary.coldReplayEquivalent, true);
  assert.equal(report.ok, true);
});

test('TB-R3.1 rejects malformed JSON in the middle of a WAL', (t) => {
  const fixture = seedHealthyWal(t, 'corrupt-json');
  fixture.close();

  const lines = readFileSync(fixture.file, 'utf8')
    .split(/\r?\n/u)
    .filter((line) => line.length > 0);
  assert.ok(lines.length >= 2);
  lines.splice(1, 0, '{"malformed":');
  writeFileSync(fixture.file, `${lines.join('\n')}\n`, 'utf8');

  const report = checkLedgerWalHealth(fixture.file);

  assert.equal(report.ok, false);
  assert.ok(
    report.findings.some(
      (finding) => finding.code === 'corrupt_json' && finding.severity === 'error',
    ),
  );
});

test('TB-R3.1 rejects WAL rows with an unsupported schema', (t) => {
  const fixture = seedHealthyWal(t, 'bad-schema');
  fixture.close();

  const records = readWalRecords(fixture.file);
  const first = records[0];
  assert.ok(first !== undefined);
  first['schema'] = 1;
  writeWalRecords(fixture.file, records);

  const report = checkLedgerWalHealth(fixture.file);

  assert.equal(report.ok, false);
  assert.ok(
    report.findings.some(
      (finding) => finding.code === 'bad_schema' && finding.severity === 'error',
    ),
  );
});

test('TB-R3.1 rejects non-monotonic ledger sequence numbers', (t) => {
  const fixture = seedHealthyWal(t, 'non-monotonic-seq');
  fixture.close();

  const records = readWalRecords(fixture.file);
  const first = records[0];
  const second = records[1];
  assert.ok(first !== undefined && second !== undefined);
  second['ledgerSeq'] = first['ledgerSeq'];
  writeWalRecords(fixture.file, records);

  const report = checkLedgerWalHealth(fixture.file);

  assert.equal(report.ok, false);
  assert.ok(
    report.findings.some(
      (finding) => finding.code === 'non_monotonic_seq' && finding.severity === 'error',
    ),
  );
});

test('TB-R3.1 rejects announcement source references to missing task attempts', (t) => {
  const fixture = seedHealthyWal(t, 'orphan-source-ref');
  fixture.close();

  const records = readWalRecords(fixture.file);
  assert.ok(records.some((record) => replaceFirstSourceRefs(record)));
  writeWalRecords(fixture.file, records);

  const report = checkLedgerWalHealth(fixture.file);

  assert.equal(report.ok, false);
  assert.ok(
    report.findings.some(
      (finding) => finding.code === 'orphan_source_ref' && finding.severity === 'error',
    ),
  );
});

test('TB-R3.2 keeps default CLI findings non-blocking and makes strict errors fail', (t) => {
  const fixture = seedHealthyWal(t, 'cli-corrupt-json');
  fixture.close();

  const scriptPath = fileURLToPath(
    new URL('../scripts/check-ledger-wal.ts', import.meta.url),
  );

  const healthyResult = spawnSync(process.execPath, [scriptPath, fixture.file], {
    encoding: 'utf8',
  });
  assert.equal(healthyResult.error, undefined);
  assert.equal(healthyResult.status, 0);
  assert.equal(healthyResult.stderr, '');
  assert.ok(healthyResult.stdout.length > 0);

  const strictHealthyResult = spawnSync(process.execPath, [scriptPath, '--strict', fixture.file], {
    encoding: 'utf8',
  });
  assert.equal(strictHealthyResult.error, undefined);
  assert.equal(strictHealthyResult.status, 0);
  assert.equal(strictHealthyResult.stderr, '');
  assert.match(strictHealthyResult.stdout, /\bOK\b/u);

  const tornFixture = seedHealthyWal(t, 'cli-torn-tail');
  tornFixture.close();
  appendFileSync(tornFixture.file, '{"schema":2,"kind":"truncated"', 'utf8');
  const strictWarnResult = spawnSync(process.execPath, [scriptPath, '--strict', tornFixture.file], {
    encoding: 'utf8',
  });
  assert.equal(strictWarnResult.error, undefined);
  assert.equal(strictWarnResult.status, 0);
  assert.equal(strictWarnResult.stderr, '');
  assert.match(strictWarnResult.stdout, /torn_tail/u);

  const lines = readFileSync(fixture.file, 'utf8')
    .split(/\r?\n/u)
    .filter((line) => line.length > 0);
  assert.ok(lines.length >= 2);
  lines.splice(1, 0, '{"malformed":');
  writeFileSync(fixture.file, `${lines.join('\n')}\n`, 'utf8');

  const warningResult = spawnSync(process.execPath, [scriptPath, fixture.file], {
    encoding: 'utf8',
  });
  assert.equal(warningResult.error, undefined);
  assert.equal(warningResult.status, 0);
  assert.equal(warningResult.stderr, '');
  assert.match(warningResult.stdout, /corrupt_json|corrupt json/iu);

  const strictResult = spawnSync(process.execPath, [scriptPath, fixture.file, '--strict'], {
    encoding: 'utf8',
  });
  assert.equal(strictResult.error, undefined);
  assert.equal(strictResult.status, 1);
  assert.equal(strictResult.stderr, '');
  assert.match(strictResult.stdout, /corrupt_json|corrupt json/iu);
});

test('TB-R4 runs all dialog scenarios, including the three temporary-ledger scenarios', async () => {
  assert.ok(DIALOG_SCENARIOS.length >= 10);

  const scenarioNames = DIALOG_SCENARIOS.map((scenario) => scenario.name);
  assert.ok(scenarioNames.some((name) => name.includes('重启') && name.includes('补播')));
  assert.ok(scenarioNames.some((name) => /clear/iu.test(name) && name.includes('永不复活')));
  assert.ok(
    scenarioNames.some(
      (name) =>
        name.includes('原生')
        && /settled/iu.test(name)
        && name.includes('先到')
        && name.includes('自发轮')
        && name.includes('正文')
        && name.includes('后到'),
    ),
  );

  const results = await runDialogScenarios();

  assert.equal(results.length, DIALOG_SCENARIOS.length);
  assert.deepEqual(
    results.map((result) => result.name),
    scenarioNames,
  );
  for (const result of results) {
    assert.equal(result.ok, true, `${result.name} failed: ${result.error ?? 'unknown error'}`);
  }
});
