#!/usr/bin/env node
/**
 * 后台任务账本 v2 WAL 结构性体检命令行工具。
 *
 *   node scripts/check-ledger-wal.ts <wal 路径>
 *   node scripts/check-ledger-wal.ts --strict <wal 路径>
 *
 * 默认只报告、退出码恒为 0（不把脆判据硬编成门禁）；
 * 传 `--strict` 且报告 `ok === false` 时才以退出码 1 失败。
 * 用法错误（缺路径 / 未知选项）退出码为 2。
 */
import { checkLedgerWalHealth, formatLedgerHealthReport } from '../src/ledger-health.ts';

const USAGE = '用法: node scripts/check-ledger-wal.ts [--strict] <wal 路径>';

function main(argv: readonly string[]): number {
  let strict = false;
  let walPath: string | undefined;

  for (const arg of argv) {
    if (arg === '--strict') {
      strict = true;
      continue;
    }
    if (arg.startsWith('-')) {
      console.error(`${USAGE}\n未知选项: ${arg}`);
      return 2;
    }
    if (walPath !== undefined) {
      console.error(`${USAGE}\n只接受一个 WAL 路径`);
      return 2;
    }
    walPath = arg;
  }

  if (walPath === undefined) {
    console.error(USAGE);
    return 2;
  }

  const report = checkLedgerWalHealth(walPath);
  console.log(formatLedgerHealthReport(report));

  return strict && !report.ok ? 1 : 0;
}

const exitCode = main(process.argv.slice(2));
if (exitCode !== 0) {
  process.exitCode = exitCode;
}
