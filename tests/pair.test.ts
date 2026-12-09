/**
 * `pair.ts new` 的监听安全提示只走 checkBindSafety。
 *
 * 规则矩阵（本机误报 / token+TLS 缺一不可 / 拒绝文案）已在 `bind-policy.test.ts`
 * 覆盖；这里只留一条真实 CLI 冒烟，确认 `src/pair.ts` 真的接上了那道闸。
 */
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { fileURLToPath } from 'node:url';

const root = fileURLToPath(new URL('..', import.meta.url));

function runNew(host: string): Promise<{ code: number | null; stdout: string; stderr: string }> {
  const dir = mkdtempSync(join(tmpdir(), 'pair-bind-'));
  const file = join(dir, 'tokens.txt');
  return new Promise((resolve, reject) => {
    const child = spawn(process.execPath, [
      join(root, 'src', 'pair.ts'),
      'new',
      '--host', host,
      '--port', '9',
      '--file', file,
    ], { cwd: root, stdio: ['ignore', 'pipe', 'pipe'] });
    let stdout = '';
    let stderr = '';
    const cleanup = (): void => { rmSync(dir, { recursive: true, force: true }); };
    child.stdout.setEncoding('utf8');
    child.stdout.on('data', (chunk: string) => { stdout += chunk; });
    child.stderr.setEncoding('utf8');
    child.stderr.on('data', (chunk: string) => { stderr += chunk; });
    child.on('error', (error) => {
      cleanup();
      reject(error);
    });
    child.on('close', (code) => {
      cleanup();
      resolve({ code, stdout, stderr });
    });
  });
}

test('pair new：非本机明文由 checkBindSafety 警告，配对串照常生成', async () => {
  const result = await runNew('203.0.113.10');
  assert.equal(result.code, 0, result.stderr);
  assert.match(result.stderr, /拒绝监听 203\.0\.113\.10/, '非本机明文必须给出拒绝监听警告');
  assert.match(result.stderr, /MIAI_TLS_KEY/, '补救说明应来自 checkBindSafety');
  assert.match(result.stdout, /tcp:\/\/203\.0\.113\.10:9/, '警告不影响正常生成');
  assert.match(result.stdout, /dshpet:\/\/pair\?/, '配对串必须真的产出来');
});
