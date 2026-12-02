/**
 * TurnJudge 的 Worker 线程入口：Whisper log-mel 特征 + Smart Turn v3.2 ONNX 推理。
 *
 * 主线程（`turn-judge.ts`）只负责把最后 8 秒 PCM16 拷贝成 `ArrayBuffer` 并 transfer
 * 过来；这里在独立线程里加载 `onnxruntime-node`、算特征、跑推理，再把概率发回。
 * 这样 `loop_max_ms` 不再被 ~75–81 ms 的同步推理抬高。
 *
 * 线程内故障安全：模型加载失败只记一次日志并缓存失败状态，之后所有请求直接回
 * `-1`，不崩溃、也不反复重载；推理异常同样回 `-1`。顶层不静态 `import`
 * `onnxruntime-node`，只在第一次请求时动态 `import`。
 *
 * `parentPort === null` 时不挂任何监听 —— 本文件被普通模块加载时保持无副作用。
 */
import { parentPort, workerData } from 'node:worker_threads';

import {
  computeWhisperLogMelFeatures,
  pcm16ToLast8Seconds,
  WHISPER_N_FRAMES,
  WHISPER_N_MELS,
} from './whisper-features.ts';

type OrtModule = typeof import('onnxruntime-node');
type OrtSession = import('onnxruntime-node').InferenceSession;

interface TurnJudgeWorkerData {
  readonly modelPath?: unknown;
}

if (parentPort !== null) {
  const port = parentPort;
  const data = workerData as TurnJudgeWorkerData | null | undefined;
  const modelPath = data !== null && data !== undefined && typeof data.modelPath === 'string'
    ? data.modelPath
    : '';

  let ort: OrtModule | null = null;
  let session: OrtSession | null = null;
  let loading: Promise<OrtSession | null> | null = null;
  let loadFailed = false;
  let stopped = false;
  let chain: Promise<void> = Promise.resolve();

  const postLog = (line: string): void => {
    if (stopped) return;
    try {
      port.postMessage({ type: 'log', line });
    } catch {
      // 端口已关闭（正在停止）；日志没有接收方，直接丢弃。
    }
  };

  const ensureSession = async (): Promise<OrtSession | null> => {
    if (stopped || loadFailed) return null;
    if (session !== null) return session;
    if (loading !== null) return await loading;

    loading = (async (): Promise<OrtSession | null> => {
      try {
        const ortModule = await import('onnxruntime-node');
        const created = await ortModule.InferenceSession.create(modelPath, {
          executionMode: 'sequential',
          interOpNumThreads: 1,
          intraOpNumThreads: 1,
          graphOptimizationLevel: 'all',
        });
        if (stopped) {
          const releasing = created.release?.();
          if (releasing !== undefined) void releasing.catch(() => undefined);
          return null;
        }
        ort = ortModule;
        session = created;
        postLog(`[turn-judge] 声学判停模型已加载 ${modelPath}`);
        return created;
      } catch (err) {
        loadFailed = true;
        const detail = err instanceof Error ? err.message : String(err);
        postLog(`[turn-judge] 模型加载失败：${detail}`);
        return null;
      }
    })();

    return await loading;
  };

  const infer = async (pcm: ArrayBuffer): Promise<number> => {
    try {
      const activeSession = await ensureSession();
      if (activeSession === null || stopped) return -1;
      const ortModule = ort;
      if (ortModule === null) return -1;

      const features = computeWhisperLogMelFeatures(
        pcm16ToLast8Seconds(Buffer.from(pcm)),
        { doNormalize: true },
      );
      const input = new ortModule.Tensor('float32', features, [
        1,
        WHISPER_N_MELS,
        WHISPER_N_FRAMES,
      ]);
      const outputs = await activeSession.run({ input_features: input });
      const first = outputs['logits'] ?? Object.values(outputs)[0];
      if (first === undefined) return -1;
      const values = first.data as Float32Array | number[];
      const raw = values[0];
      if (raw === undefined) return -1;
      const probability = Number(raw);
      return Number.isFinite(probability) ? probability : -1;
    } catch (err) {
      const detail = err instanceof Error ? err.message : String(err);
      postLog(`[turn-judge] 推理失败：${detail}`);
      return -1;
    }
  };

  port.on('message', (message: unknown) => {
    if (typeof message !== 'object' || message === null) return;
    const record = message as Record<string, unknown>;
    const type = record['type'];

    if (type === 'stop') {
      stopped = true;
      const current = session;
      session = null;
      loading = null;
      ort = null;
      const releasing = current?.release?.();
      if (releasing !== undefined) void releasing.catch(() => undefined);
      port.close();
      return;
    }

    if (type !== 'predict') return;
    const id = record['id'];
    if (typeof id !== 'number') return;
    const pcm = record['pcm'];

    const run = async (): Promise<void> => {
      let probability = -1;
      try {
        if (pcm instanceof ArrayBuffer && !stopped) probability = await infer(pcm);
      } catch {
        probability = -1;
      }
      if (stopped) return;
      try {
        port.postMessage({ type: 'result', id, probability });
      } catch {
        // 端口已关闭（正在停止）；没有接收方，直接丢弃。
      }
    };

    chain = chain.then(run, run);
  });
}
