/**
 * TurnJudge：进程内的**声学判停**，回答「这一轮说完了吗」。
 *
 * 模型是 pipecat 的 Smart Turn v3.2（`models/smart-turn-v3.2-cpu.onnx`）——
 * 文件名与模型名都保留上游原名；「TurnJudge」是本项目这一层封装的名字。
 * 输入是 Whisper 风格 log-mel（80×800），特征提取在 `whisper-features.ts`（纯 TS）。
 *
 * 默认把 Whisper log-mel 特征提取与 `onnxruntime-node` 推理放到独立
 * `node:worker_threads` Worker 中执行，避免推理期间阻塞主线程（`loop_max_ms`）。
 * `mode: 'inline'` 保留原来的主线程路径，供对照测试与紧急回退。
 *
 * `onnxruntime-node` 只在第一次推理时动态 `import`，顶层不静态引入，
 * 纯逻辑单测因此不需要原生依赖。
 *
 * 故障安全：空 PCM、已停止、模型缺失、Worker 崩溃/异常退出、加载或推理异常
 * 一律返回 `-1`（调用方退回固定合并窗口），绝不把热路径打崩。
 */
import { existsSync } from 'node:fs';
import { Worker } from 'node:worker_threads';

import {
  computeWhisperLogMelFeatures,
  pcm16ToLast8Seconds,
  WHISPER_MAX_SAMPLES,
  WHISPER_N_FRAMES,
  WHISPER_N_MELS,
} from './whisper-features.ts';

export type TurnJudgeMode = 'worker' | 'inline';

export interface TurnJudgeOptions {
  /** 模型文件路径（`smart-turn-v3.2-cpu.onnx`）。 */
  readonly modelPath: string;
  readonly log?: (line: string) => void;
  /** 推理执行模式：默认 `'worker'`（独立 Worker 线程）；`'inline'` 为主线程同步执行。 */
  readonly mode?: TurnJudgeMode;
  /** 可选自定义 Worker 脚本 URL（缺省由 `resolveTurnJudgeWorkerUrl()` 解析）。 */
  readonly workerUrl?: URL;
}

/** 可以原样带给 Worker 的布尔型 Node 参数（TS 类型剥离 / 诊断噪声控制）。 */
const BOOLEAN_WORKER_ARGS: ReadonlySet<string> = new Set([
  '--experimental-strip-types',
  '--no-experimental-strip-types',
  '--experimental-transform-types',
  '--no-warnings',
  '--no-deprecation',
  '--enable-source-maps',
]);

/** 可以原样带给 Worker 的带值 Node 参数（模块钩子 / 条件导出）。 */
const VALUE_WORKER_ARGS: ReadonlySet<string> = new Set([
  '--import',
  '--loader',
  '--experimental-loader',
  '--require',
  '-r',
  '--conditions',
  '-C',
]);

/**
 * 从父进程 `execArgv` 里只保留 Worker 能用的参数。
 *
 * 直接透传会把 `--test`（Worker 会递归跑测试）、`-e`/`-p`、`--inspect*`、
 * `--watch*`、`--check` 等带进去，轻则报错重则换个进程语义。这里用白名单：
 * 布尔项原样保留；带值项支持 `--flag=val` 与 `--flag val` 两种形式，后者仅在
 * 下一个参数存在且不以 `-` 开头时成对保留（末尾连续缺值 flag 因此安全丢弃）。
 */
export function filterWorkerExecArgv(argv: readonly string[]): string[] {
  const filtered: string[] = [];
  for (let index = 0; index < argv.length; index += 1) {
    const arg = argv[index];
    if (arg === undefined) continue;

    if (BOOLEAN_WORKER_ARGS.has(arg)) {
      filtered.push(arg);
      continue;
    }

    const equals = arg.indexOf('=');
    if (equals > 0) {
      const name = arg.slice(0, equals);
      const value = arg.slice(equals + 1);
      if (VALUE_WORKER_ARGS.has(name) && value !== '') filtered.push(arg);
      continue;
    }

    if (!VALUE_WORKER_ARGS.has(arg)) continue;
    const next = argv[index + 1];
    if (next !== undefined && !next.startsWith('-')) {
      filtered.push(arg, next);
      index += 1;
    }
  }
  return filtered;
}

/**
 * 按调用方模块的扩展名选择 Worker 入口。
 *
 * 源码态（`.ts`）选同目录的 `turn-judge-worker.ts`；编译产物（`.js` / `.mjs` /
 * 其他）选 `turn-judge-worker.js`。`packages/dsh-voice-web` 把语音栈编译到
 * `lib/voice/turn-judge.js` 后，Worker 因此会正确加载 `lib/voice/turn-judge-worker.js`。
 */
export function resolveTurnJudgeWorkerUrl(baseUrl: string = import.meta.url): URL {
  const url = new URL(baseUrl);
  const extension = url.pathname.endsWith('.ts') ? '.ts' : '.js';
  return new URL(`./turn-judge-worker${extension}`, url);
}

type OrtModule = typeof import('onnxruntime-node');
type OrtSession = import('onnxruntime-node').InferenceSession;

/**
 * 拷贝调用方 PCM 的末尾最多 8 秒完整 PCM16 样本。
 *
 * 与 `pcm16ToLast8Seconds` 的取样窗口逐字节对齐；只把独立拷贝 transfer 给 Worker，
 * 调用方原始 `Buffer` 绝不被 detach。
 */
function copyPcmTail(pcm: Buffer): ArrayBuffer {
  const samples = pcm.length >> 1;
  const take = Math.min(samples, WHISPER_MAX_SAMPLES);
  const startByte = (samples - take) * 2;
  const byteLength = take * 2;
  const copy = new Uint8Array(byteLength);
  copy.set(pcm.subarray(startByte, startByte + byteLength));
  return copy.buffer;
}

/** 一条排队中的推理请求；`stop()` / Worker 死亡时要能立刻把它收口。 */
class PendingPrediction {
  readonly id: number;
  readonly promise: Promise<number>;
  private settledFlag = false;
  private resolvePromise: (probability: number) => void = () => {};

  constructor(id: number) {
    this.id = id;
    this.promise = new Promise<number>((resolve) => {
      this.resolvePromise = resolve;
    });
  }

  get settled(): boolean {
    return this.settledFlag;
  }

  settle(probability: number): void {
    if (this.settledFlag) return;
    this.settledFlag = true;
    this.resolvePromise(probability);
  }
}

/** 声学判停：默认 Worker 线程推理，`inline` 为主线程同步推理。 */
export class TurnJudge {
  readonly modelPath: string;
  readonly mode: TurnJudgeMode;

  private readonly log: (line: string) => void;
  private readonly workerUrl: URL;
  private ort: OrtModule | null = null;
  private session: OrtSession | null = null;
  private loading: Promise<OrtSession | null> | null = null;
  private inlineRunning = false;
  private stopped = false;
  private chain: Promise<unknown> = Promise.resolve();

  private worker: Worker | null = null;
  private inFlight: PendingPrediction | null = null;
  private readonly pending = new Set<PendingPrediction>();
  private nextRequestId = 0;
  private consecutiveCrashes = 0;

  constructor(opts: TurnJudgeOptions) {
    this.modelPath = opts.modelPath;
    this.mode = opts.mode ?? 'worker';
    this.log = opts.log ?? (() => {});
    this.workerUrl = opts.workerUrl ?? resolveTurnJudgeWorkerUrl();
  }

  // ---------------------------------------------------------------- inline 模式

  private async ensureInlineSession(): Promise<OrtSession | null> {
    if (this.stopped) return null;
    if (this.session !== null) return this.session;
    if (this.loading !== null) return await this.loading;

    this.loading = (async (): Promise<OrtSession | null> => {
      try {
        if (this.modelPath === '' || !existsSync(this.modelPath)) {
          this.log(`[turn-judge] 模型不存在：${this.modelPath || '(空路径)'}`);
          return null;
        }
        const ortModule = await import('onnxruntime-node');
        const session = await ortModule.InferenceSession.create(this.modelPath, {
          executionMode: 'sequential',
          interOpNumThreads: 1,
          intraOpNumThreads: 1,
          graphOptimizationLevel: 'all',
        });
        if (this.stopped) {
          const releasing = session.release?.();
          if (releasing !== undefined) void releasing.catch(() => undefined);
          return null;
        }
        this.ort = ortModule;
        this.session = session;
        this.log(`[turn-judge] 声学判停模型已加载 ${this.modelPath}`);
        return session;
      } catch (err) {
        const detail = err instanceof Error ? err.message : String(err);
        this.log(`[turn-judge] 模型加载失败：${detail}`);
        return null;
      }
    })();

    return await this.loading;
  }

  private releaseInlineSession(): void {
    const session = this.session;
    this.session = null;
    this.loading = null;
    const releasing = session?.release?.();
    if (releasing !== undefined) void releasing.catch(() => undefined);
  }

  private async predictInline(pcm: Buffer): Promise<number> {
    if (this.stopped) {
      this.log('[turn-judge] 已停止，跳过推理');
      return -1;
    }
    if (pcm.length === 0) {
      this.log('[turn-judge] 空 PCM，跳过推理');
      return -1;
    }

    this.nextRequestId += 1;
    const entry = new PendingPrediction(this.nextRequestId);
    this.pending.add(entry);

    const run = async (): Promise<void> => {
      if (entry.settled) return;
      if (this.stopped) {
        this.log('[turn-judge] 已停止，跳过推理');
        this.settle(entry, -1);
        return;
      }
      const session = await this.ensureInlineSession();
      if (session === null || this.stopped || entry.settled) {
        this.settle(entry, -1);
        return;
      }
      const ortModule = this.ort;
      if (ortModule === null) {
        this.settle(entry, -1);
        return;
      }

      this.inlineRunning = true;
      try {
        const features = computeWhisperLogMelFeatures(pcm16ToLast8Seconds(pcm), {
          doNormalize: true,
        });
        if (this.stopped || entry.settled) {
          this.settle(entry, -1);
          return;
        }
        const input = new ortModule.Tensor('float32', features, [
          1,
          WHISPER_N_MELS,
          WHISPER_N_FRAMES,
        ]);
        const outputs = await session.run({ input_features: input });
        if (this.stopped || entry.settled) {
          this.settle(entry, -1);
          return;
        }
        const first = outputs['logits'] ?? Object.values(outputs)[0];
        if (first === undefined) {
          this.settle(entry, -1);
          return;
        }
        const data = first.data as Float32Array | number[];
        const value = data[0];
        const probability = value === undefined ? -1 : Number(value);
        this.settle(entry, Number.isFinite(probability) && probability >= 0 ? probability : -1);
      } catch (err) {
        if (!this.stopped && !entry.settled) {
          const detail = err instanceof Error ? err.message : String(err);
          this.log(`[turn-judge] 推理失败：${detail}`);
        }
        this.settle(entry, -1);
      } finally {
        this.inlineRunning = false;
        if (this.stopped) this.releaseInlineSession();
      }
    };

    const next = this.chain.then(run, run);
    this.chain = next.catch(() => undefined);
    return await entry.promise;
  }

  // ---------------------------------------------------------------- worker 模式

  private async predictInWorker(pcm: Buffer): Promise<number> {
    if (this.stopped) {
      this.log('[turn-judge] 已停止，跳过推理');
      return -1;
    }
    if (pcm.length === 0) {
      this.log('[turn-judge] 空 PCM，跳过推理');
      return -1;
    }
    if (this.modelPath === '' || !existsSync(this.modelPath)) {
      this.log(`[turn-judge] 模型不存在：${this.modelPath || '(空路径)'}`);
      return -1;
    }

    const buffer = copyPcmTail(pcm);
    this.nextRequestId += 1;
    const entry = new PendingPrediction(this.nextRequestId);
    this.pending.add(entry);

    const run = async (): Promise<void> => {
      try {
        await this.dispatch(entry, buffer);
      } catch (err) {
        const detail = err instanceof Error ? err.message : String(err);
        this.log(`[turn-judge] Worker 推理失败：${detail}`);
        this.settle(entry, -1);
      }
    };
    const next = this.chain.then(run, run);
    this.chain = next.catch(() => undefined);
    return await entry.promise;
  }

  private async dispatch(entry: PendingPrediction, buffer: ArrayBuffer): Promise<void> {
    if (entry.settled) return;
    if (this.stopped) {
      this.settle(entry, -1);
      return;
    }

    const worker = this.ensureWorker();
    if (worker === null) {
      this.settle(entry, -1);
      return;
    }

    this.inFlight = entry;
    worker.ref();
    try {
      worker.postMessage({ type: 'predict', id: entry.id, pcm: buffer }, [buffer]);
    } catch (err) {
      const detail = err instanceof Error ? err.message : String(err);
      this.log(`[turn-judge] Worker 投递失败：${detail}`);
      this.onWorkerDead(worker, `postMessage: ${detail}`);
      void worker.terminate().catch(() => undefined);
      return;
    }

    await entry.promise;
  }

  private ensureWorker(): Worker | null {
    if (this.worker !== null) return this.worker;
    // 熔断后不再重建：连续两次意外崩溃且期间无成功推理。
    if (this.consecutiveCrashes >= 2) return null;

    try {
      const worker = new Worker(this.workerUrl, {
        execArgv: filterWorkerExecArgv(process.execArgv),
        workerData: { modelPath: this.modelPath },
      });
      worker.on('message', (message: unknown) => {
        this.onWorkerMessage(worker, message);
      });
      worker.on('error', (error: Error) => {
        this.onWorkerDead(worker, `error: ${error.message}`);
      });
      worker.on('exit', (code: number) => {
        this.onWorkerExit(worker, code);
      });
      worker.on('messageerror', (error: Error) => {
        this.onWorkerDead(worker, `messageerror: ${error.message}`);
        void worker.terminate().catch(() => undefined);
      });
      this.worker = worker;
      // 空闲 Worker 不拖住进程退出；有在途请求时 dispatch() 会先 ref()。
      worker.unref();
      return worker;
    } catch (err) {
      const detail = err instanceof Error ? err.message : String(err);
      this.log(`[turn-judge] Worker 启动失败：${detail}`);
      this.consecutiveCrashes += 1;
      if (this.consecutiveCrashes >= 2) this.logCircuitOpen();
      return null;
    }
  }

  private onWorkerMessage(worker: Worker, message: unknown): void {
    if (this.worker !== worker) return;
    if (typeof message !== 'object' || message === null) return;
    const record = message as Record<string, unknown>;
    const type = record['type'];

    if (type === 'log') {
      const line = record['line'];
      if (typeof line === 'string') this.log(line);
      return;
    }

    if (type !== 'result') return;
    const entry = this.inFlight;
    if (entry === null) return;
    if (record['id'] !== entry.id) return;

    const probability = record['probability'];
    if (typeof probability === 'number' && Number.isFinite(probability) && probability >= 0) {
      this.consecutiveCrashes = 0;
      this.finishInFlight(probability);
      return;
    }
    this.finishInFlight(-1);
  }

  private onWorkerDead(worker: Worker, detail: string): void {
    if (this.worker !== worker) return;
    this.worker = null;
    this.recordWorkerCrash(detail);
  }

  private onWorkerExit(worker: Worker, code: number): void {
    if (this.worker !== worker) return;
    // 没有在途请求的正常退出只清理句柄，不计崩溃、不误报。
    if (this.inFlight === null && code === 0) {
      this.worker = null;
      return;
    }
    this.onWorkerDead(worker, `exit code ${code}`);
  }

  private recordWorkerCrash(detail: string): void {
    this.finishInFlight(-1);
    this.consecutiveCrashes += 1;
    this.log(`[turn-judge] Worker 异常退出（${detail}），本次推理返回 -1`);
    if (this.consecutiveCrashes >= 2) this.logCircuitOpen();
  }

  private logCircuitOpen(): void {
    this.log('[turn-judge] Worker 连续崩溃 2 次，触发熔断并暂停声学判停');
  }

  private finishInFlight(probability: number): void {
    const entry = this.inFlight;
    if (entry === null) return;
    this.inFlight = null;
    this.settle(entry, probability);
    this.worker?.unref();
  }

  private settle(entry: PendingPrediction, probability: number): void {
    this.pending.delete(entry);
    if (this.inFlight === entry) {
      this.inFlight = null;
      this.worker?.unref();
    }
    entry.settle(probability);
  }

  /**
   * 判断这段音频之后「用户说完了吗」。
   *
   * @param pcm 16 kHz 单声道 PCM16；建议给整轮（内部截最近 8 秒、前补零）
   * @returns 概率 0..1；不可用时返回 -1（调用方应退回固定合并窗口）
   */
  async predict(pcm: Buffer): Promise<number> {
    return this.mode === 'inline' ? await this.predictInline(pcm) : await this.predictInWorker(pcm);
  }

  /**
   * 幂等：标记停止，立刻把在途/排队的 worker 推理收口为 `-1`，终止 Worker，
   * 并释放 inline 模式的 ONNX session（进程退出 / 插件卸载时调用）。
   */
  stop(): void {
    if (this.stopped) return;
    this.stopped = true;

    const worker = this.worker;
    this.worker = null;
    this.finishInFlight(-1);
    for (const entry of [...this.pending]) this.settle(entry, -1);
    this.pending.clear();
    if (worker !== null) {
      void worker.terminate().catch(() => undefined);
    }

    if (!this.inlineRunning) {
      this.releaseInlineSession();
    } else {
      this.loading = null;
    }
  }
}
