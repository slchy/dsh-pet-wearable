/**
 * 传输代次：旧进程的 close / 强杀不能碰到新一代的 pending、exitError 和进程。
 */
import assert from 'node:assert/strict';
import { EventEmitter } from 'node:events';
import { test } from 'node:test';

import {
  SdkProcess,
  type DshChild,
  type DshSpawn,
  type SdkHost,
} from '../src/session/sdk-process.ts';

class FakeProc extends EventEmitter {
  readonly stdin = {
    writable: true,
    write: (_chunk: string): void => {},
    end: (_data: string, _encoding: 'utf8'): void => {},
    on: (_event: 'error', _listener: () => void): void => {},
  };
  readonly stdout = new EventEmitter();
  readonly stderr = new EventEmitter();
  readonly signals: Array<NodeJS.Signals | undefined> = [];

  kill(signal?: NodeJS.Signals): boolean {
    this.signals.push(signal);
    return true;
  }
}

interface RequestFrame {
  readonly id?: number;
  readonly method?: string;
}

/** 会按脚本回帧的假进程：写出请求时同步触发 `onRequest`，响应也从这里回。 */
class ScriptedProc extends EventEmitter {
  readonly stdin = {
    writable: true,
    write: (chunk: string): void => { this.handleWrite(chunk); },
    end: (_data: string, _encoding: 'utf8'): void => {},
    on: (_event: 'error', _listener: () => void): void => {},
  };
  readonly stdout = new EventEmitter();
  readonly stderr = new EventEmitter();
  readonly methods: string[] = [];
  onRequest: ((frame: RequestFrame) => void) | null = null;

  kill(_signal?: NodeJS.Signals): boolean {
    return true;
  }

  reply(id: number | undefined, result: unknown): void {
    this.stdout.emit('data', Buffer.from(`${JSON.stringify({ jsonrpc: '2.0', id, result })}\n`, 'utf8'));
  }

  replyError(id: number | undefined, message: string): void {
    this.stdout.emit('data', Buffer.from(
      `${JSON.stringify({ jsonrpc: '2.0', id, error: { code: -32601, message } })}\n`,
      'utf8',
    ));
  }

  private handleWrite(chunk: string): void {
    const frame = JSON.parse(chunk) as RequestFrame;
    if (typeof frame.method === 'string') this.methods.push(frame.method);
    this.onRequest?.(frame);
  }
}

function asChild(proc: FakeProc | ScriptedProc): DshChild {
  return proc as unknown as DshChild;
}

function host(partial: Partial<SdkHost> = {}): SdkHost {
  return {
    requestStop: () => {},
    clearTurns: () => {},
    onGenerationClosed: () => {},
    ensureLive: () => Promise.resolve(),
    livePort: () => null,
    onForkProbed: () => {},
    collectSuperseded: () => {},
    handleLine: () => {},
    ...partial,
  };
}

function processFor(opts: {
  host?: SdkHost;
  spawn?: DshSpawn;
  killAfter?: number;
}): SdkProcess {
  return new SdkProcess({
    program: 'dsh',
    workDir: 'C:\\tmp\\sdk-proc',
    timeoutMs: 1_000,
    provider: 'deepseek-official',
    model: 'deepseek-flash',
    log: () => {},
    host: opts.host ?? host(),
    spawn: opts.spawn,
    killAfter: opts.killAfter,
  });
}

test('旧进程 close 不 reject 新 pending、不写 exitError、不杀新进程', async () => {
  let generationsClosed = 0;
  const sdk = processFor({
    host: host({ onGenerationClosed: () => { generationsClosed += 1; } }),
  });
  const old = new FakeProc();
  const neu = new FakeProc();
  sdk.arm(asChild(old));
  sdk.arm(asChild(neu));

  let rejected = false;
  const pending = sdk.rpc('session/prompt', { text: '新的' }, 80);
  pending.then(() => {}, () => { rejected = true; });

  old.emit('close', 1);
  await Promise.resolve();
  assert.equal(rejected, false);
  assert.equal(sdk.exitError, null);
  assert.equal(generationsClosed, 0);
  assert.deepEqual(neu.signals, []);
  assert.deepEqual(old.signals, []);

  await assert.rejects(pending, /session\/prompt 超时/);
});

test('同一代 close 会失败在途请求并记下 exitError', async () => {
  let generationsClosed = 0;
  const sdk = processFor({
    host: host({ onGenerationClosed: () => { generationsClosed += 1; } }),
  });
  const proc = new FakeProc();
  sdk.arm(asChild(proc));
  const pending = sdk.rpc('session/prompt', {}, 2_000);
  proc.emit('close', 9);
  await assert.rejects(pending, /sdk 进程退出（code=9）/);
  assert.match(sdk.exitError ?? '', /code=9/);
  assert.equal(generationsClosed, 1);
  assert.deepEqual(proc.signals, []);
});

test('代次往前走之后，stop 的强杀不会打到新进程', async () => {
  const sdk = processFor({ killAfter: 15 });
  const old = new FakeProc();
  const neu = new FakeProc();
  sdk.arm(asChild(old));
  assert.equal(sdk.stop(), true);
  sdk.arm(asChild(neu));
  await new Promise((resolve) => { setTimeout(resolve, 40); });
  assert.deepEqual(neu.signals, [], '新进程不能被上一代的强杀定时器碰到');
  assert.deepEqual(old.signals, [], '代次变了，连旧进程也不再 kill');
});

test('VOICE_LIVE_PORT 只写进这一次 spawn 的环境', () => {
  const seen: Array<{ command: string; args: readonly string[]; env: NodeJS.ProcessEnv }> = [];
  const sdk = processFor({
    spawn: (command, args, options) => {
      seen.push({ command, args, env: options.env });
      return asChild(new FakeProc());
    },
  });
  const before = process.env['VOICE_LIVE_PORT'];
  sdk.spawnProgram(['--profile', 'sdk'], 4321);
  assert.equal(seen[0]?.env['VOICE_LIVE_PORT'], '4321');
  assert.equal(process.env['VOICE_LIVE_PORT'], before, '不能写回宿主的 process.env');

  sdk.spawnProgram(['--version'], null);
  assert.equal(seen[1]?.env, process.env, '没端口时原样继承，不复制一份');

  const shim = new SdkProcess({
    program: 'C:\\tools\\dsh.cmd',
    workDir: 'C:\\tmp\\sdk-proc',
    timeoutMs: 1_000,
    provider: 'p',
    model: 'm',
    log: () => {},
    host: host(),
    spawn: (command, args) => {
      seen.push({ command, args, env: process.env });
      return asChild(new FakeProc());
    },
  });
  shim.spawnProgram(['--version'], null);
  const last = seen[2];
  if (process.platform === 'win32') {
    assert.equal(last?.command, process.env['COMSPEC'] ?? 'cmd.exe');
    assert.deepEqual(last?.args, ['/c', 'C:\\tools\\dsh.cmd', '--version']);
  } else {
    assert.equal(last?.command, 'C:\\tools\\dsh.cmd');
    assert.deepEqual(last?.args, ['--version']);
  }
});

test('handshake 期间 stop：initialize 的响应不能把进程标成就绪', async () => {
  let forkProbed = 0;
  let superseded = 0;
  const proc = new ScriptedProc();
  const sdk = processFor({
    host: host({
      onForkProbed: () => { forkProbed += 1; },
      collectSuperseded: () => { superseded += 1; },
    }),
    spawn: () => asChild(proc),
  });
  proc.onRequest = (frame) => {
    if (frame.method !== 'initialize') return;
    proc.reply(frame.id, {});
    sdk.stop();
  };

  await sdk.ensure();

  assert.equal(sdk.ready, false);
  assert.equal(sdk.hasProc, false);
  assert.equal(forkProbed, 0);
  assert.equal(superseded, 0);
});

test('handshake 期间换代：旧代握手不碰新进程也不报就绪', async () => {
  let forkProbed = 0;
  let superseded = 0;
  const first = new ScriptedProc();
  const second = new ScriptedProc();
  let genBeforeRearm = 0;
  const sdk = processFor({
    host: host({
      onForkProbed: () => { forkProbed += 1; },
      collectSuperseded: () => { superseded += 1; },
    }),
    spawn: () => asChild(first),
  });
  first.onRequest = (frame) => {
    if (frame.method !== 'initialize') return;
    genBeforeRearm = sdk.generation;
    first.reply(frame.id, {});
    sdk.arm(asChild(second));
  };
  second.onRequest = (frame) => {
    second.replyError(frame.id, 'unknown runtime method');
  };

  await sdk.ensure();

  assert.equal(sdk.ready, false);
  assert.equal(sdk.hasProc, true);
  assert.equal(sdk.generation, genBeforeRearm + 1);
  assert.deepEqual(second.methods, []);
  assert.equal(forkProbed, 0);
  assert.equal(superseded, 0);
});
