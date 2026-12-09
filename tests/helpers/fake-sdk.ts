import assert from 'node:assert/strict';
import { EventEmitter } from 'node:events';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type { TestContext } from 'node:test';

import { DshSession, type SessionOptions } from '../../src/session.ts';
import { LiveSideband } from '../../src/session/live-sideband.ts';
import { SdkProcess, type DshChild } from '../../src/session/sdk-process.ts';

export interface FakeSdkRpc {
  readonly id: number;
  readonly method: string;
  readonly params: {
    readonly sessionId?: string;
    readonly contentBlocks?: readonly { readonly text?: string }[];
    readonly [key: string]: unknown;
  };
}

export interface FakeSdkHostEvent {
  readonly type: string;
  readonly data: Record<string, unknown>;
}

export interface FakeSdkPromptPlan {
  readonly turn: number;
  readonly text?: string;
  readonly emit?: (sdk: FakeSdk, sessionId: string) => void;
  readonly afterEnd?: readonly FakeSdkHostEvent[];
  readonly hold?: boolean;
}

export interface FakeSdkOptions {
  readonly records?: FakeSdkRpc[];
  readonly plans?: ReadonlyMap<string, FakeSdkPromptPlan>;
  readonly resumeFailures?: ReadonlySet<string>;
  readonly defaultSessionId?: string;
  readonly onRpc?: (sdk: FakeSdk, rpc: FakeSdkRpc) => boolean;
}

/** 通过真实 JSON-RPC stdio 入口在进程内驱动 DshSession。 */
export class FakeSdk extends EventEmitter implements DshChild {
  readonly stdout = new EventEmitter();
  readonly stderr = null;
  readonly stdin = Object.assign(new EventEmitter(), {
    writable: true,
    write: (line: string) => {
      for (const part of line.split('\n')) {
        const trimmed = part.trim();
        if (trimmed === '') continue;
        this.handle(JSON.parse(trimmed) as FakeSdkRpc);
      }
      return true;
    },
    end: () => this.exit(),
  });

  private sequence = 0;
  private held: { readonly sessionId: string; readonly plan: FakeSdkPromptPlan } | null = null;
  readonly records: FakeSdkRpc[];
  readonly plans: ReadonlyMap<string, FakeSdkPromptPlan>;
  readonly resumeFailures: ReadonlySet<string>;
  readonly defaultSessionId: string;
  private readonly onRpc?: (sdk: FakeSdk, rpc: FakeSdkRpc) => boolean;

  constructor(options: FakeSdkOptions = {}) {
    super();
    this.records = options.records ?? [];
    this.plans = options.plans ?? new Map();
    this.resumeFailures = options.resumeFailures ?? new Set();
    this.defaultSessionId = options.defaultSessionId ?? 'fake-session-1';
    this.onRpc = options.onRpc;
  }

  exit(code = 0): void {
    if (!this.stdin.writable) return;
    this.stdin.writable = false;
    this.emit('close', code);
  }

  kill(): boolean {
    this.exit();
    return true;
  }

  send(frame: object): void {
    this.stdout.emit('data', Buffer.from(`${JSON.stringify({ jsonrpc: '2.0', ...frame })}\n`));
  }

  event(sessionId: string, type: string, data: Record<string, unknown>): void {
    this.send({
      method: 'session.event',
      params: { sessionId, event: { seq: ++this.sequence, type, data } },
    });
  }

  status(sessionId: string, status: string): void {
    this.send({ method: 'session.status', params: { sessionId, status } });
  }

  start(sessionId: string, turn: number): void {
    this.status(sessionId, 'running');
    this.event(sessionId, 'turn/start', { turn });
  }

  finish(sessionId: string, plan: FakeSdkPromptPlan): void {
    this.event(sessionId, 'assistant/message', {
      turn: plan.turn,
      message: { content: [{ type: 'text', text: plan.text ?? '[ASYNC]' }] },
    });
    this.event(sessionId, 'turn/end', {
      turn: plan.turn,
      reason: { kind: 'completed' },
    });
    for (const event of plan.afterEnd ?? []) {
      this.event(sessionId, event.type, event.data);
    }
    this.status(sessionId, 'idle');
  }

  finishTurn(sessionId: string, turn: number, text: string): void {
    this.finish(sessionId, { turn, text });
  }

  releaseHeld(): void {
    const held = this.held;
    this.held = null;
    if (held !== null) this.finish(held.sessionId, held.plan);
  }

  private handle(rpc: FakeSdkRpc): void {
    this.records.push(rpc);
    if (this.onRpc?.(this, rpc) === true) return;

    const { id, method, params } = rpc;
    const { sessionId } = params;
    switch (method) {
      case 'initialize':
      case 'session/fork':
        this.send({ id, result: {} });
        return;
      case 'session/create':
        this.send({ id, result: { sessionId: this.defaultSessionId } });
        return;
      case 'session/cancel':
        this.send({ id, result: { accepted: false } });
        return;
      case 'session/resume':
        if (sessionId !== undefined && this.resumeFailures.has(sessionId)) {
          this.send({ id, error: { code: -32001, message: 'fixture resume failure' } });
        } else {
          this.send({ id, result: { sessionId } });
        }
        return;
      case 'session/prompt': {
        const text = params.contentBlocks?.[0]?.text;
        const plan = text === undefined ? undefined : this.plans.get(text);
        if (sessionId === undefined || plan === undefined) {
          this.send({ id, error: { code: -32000, message: 'unplanned fixture prompt' } });
          return;
        }
        this.send({ id, result: {} });
        this.start(sessionId, plan.turn);
        plan.emit?.(this, sessionId);
        if (plan.hold === true) this.held = { sessionId, plan };
        else this.finish(sessionId, plan);
        return;
      }
      case 'shutdown':
        this.exit();
        return;
      default:
        this.send({ id, error: { code: -32000, message: `unplanned fixture RPC ${method}` } });
    }
  }
}

export interface FakeSdkHarnessOptions {
  readonly prefix: string;
  readonly parentSessionId?: string;
  readonly writeSessionFile?: boolean;
  readonly sessionOptions?: Omit<Partial<SessionOptions>, 'mode' | 'workDir' | 'sessionFile'>;
  readonly onRpc?: (sdk: FakeSdk, rpc: FakeSdkRpc) => boolean;
  readonly onSpawn?: (sdk: FakeSdk, index: number) => void;
}

export interface FakeSdkHarness {
  readonly session: DshSession;
  readonly plans: Map<string, FakeSdkPromptPlan>;
  readonly records: FakeSdkRpc[];
  readonly processes: FakeSdk[];
  readonly resumeFailures: Set<string>;
  readonly sessionFile: string;
  readonly dir: string;
  readonly latestSdk: () => FakeSdk;
}

/** 构造隔离的进程内 DshSession 夹具，并自动注册清理与 SDK 注入。 */
export function createFakeSdkHarness(
  t: TestContext,
  options: FakeSdkHarnessOptions,
): FakeSdkHarness {
  const dir = mkdtempSync(join(tmpdir(), options.prefix));
  const sessionFile = join(dir, 'session.json');
  const records: FakeSdkRpc[] = [];
  const plans = new Map<string, FakeSdkPromptPlan>();
  const resumeFailures = new Set<string>();
  const processes: FakeSdk[] = [];
  let session: DshSession | undefined;

  t.after(() => {
    try {
      for (const sdk of processes) sdk.exit();
      if (session !== undefined) {
        session.onAnnounce = null;
        session.stop();
      }
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  t.mock.method(LiveSideband.prototype, 'ensure', async () => {});
  t.mock.method(SdkProcess.prototype, 'spawnProgram', () => {
    const sdk = new FakeSdk({
      records,
      plans,
      resumeFailures,
      ...(options.parentSessionId === undefined ? {} : { defaultSessionId: options.parentSessionId }),
      ...(options.onRpc === undefined ? {} : { onRpc: options.onRpc }),
    });
    processes.push(sdk);
    options.onSpawn?.(sdk, processes.length - 1);
    return sdk;
  });

  if (options.writeSessionFile !== false && options.parentSessionId !== undefined) {
    writeFileSync(sessionFile, JSON.stringify({ id: options.parentSessionId }));
  }

  session = new DshSession({
    program: 'fake-sdk',
    mode: 'sdk',
    workDir: dir,
    sessionFile,
    ...options.sessionOptions,
  });

  return {
    session,
    plans,
    records,
    processes,
    resumeFailures,
    sessionFile,
    dir,
    latestSdk: () => {
      const sdk = processes.at(-1);
      assert.ok(sdk, 'fake SDK must be running');
      return sdk;
    },
  };
}
