/**
 * OpenAI-compatible HTTP STT 的交付链恢复测试。
 *
 * 场景：宿主（`onSentence`）在第一句上抛错。provider 的保序交付链必须把这次
 * 回调失败隔离在这一句上，而不是让它变成 `deliveryChain` 的 rejection ——
 * 否则后续 commit 的 then 回调永远不会执行，`inFlight` 停在高位，
 * `decoding()` 一直为 true，`whenDecoded()` 永远等不到。
 *
 * 假 HTTP 用注入的 `fetchImpl` + 受控 Promise 实现（不触网）：四发请求全部
 * 先在途，再逆序放行响应，用来验证交付顺序只看 `commitSeq`，不看响应到达顺序。
 */
import assert from 'node:assert/strict';
import test from 'node:test';

import { openAiHttpStt } from '../src/openai-stt.ts';

const SETTLE_TIMEOUT_MS = 1_500;

interface Deferred<T> {
  readonly promise: Promise<T>;
  resolve(value: T): void;
}

function deferred<T>(): Deferred<T> {
  let resolve!: (value: T) => void;
  const promise = new Promise<T>((settle) => {
    resolve = settle;
  });
  return { promise, resolve };
}

function transcriptResponse(text: string): Response {
  return new Response(JSON.stringify({ text }), {
    status: 200,
    headers: { 'content-type': 'application/json' },
  });
}

/** 等 Promise 落定；到点没落定返回 false，并清掉计时器，不留悬着的 timer。 */
async function resolvesWithin(promise: Promise<void>, timeoutMs: number): Promise<boolean> {
  let timer: NodeJS.Timeout | undefined;
  try {
    return await Promise.race([
      promise.then(() => true),
      new Promise<boolean>((resolve) => {
        timer = setTimeout(() => { resolve(false); }, timeoutMs);
      }),
    ]);
  } finally {
    if (timer !== undefined) clearTimeout(timer);
  }
}

function nextMacrotask(): Promise<void> {
  return new Promise<void>((resolve) => { setTimeout(resolve, 0); });
}

test(
  'onSentence 首次抛错不毒死 deliveryChain：后续定稿按 commitSeq 交付且 decoding 归零',
  { timeout: 5_000 },
  async () => {
    const gates: Array<Deferred<Response>> = [];
    const fetchImpl: typeof fetch = async () => {
      const gate = deferred<Response>();
      gates.push(gate);
      return gate.promise;
    };

    const deliveries: Array<{ text: string; index: number; commitSeq: number | undefined }> = [];
    const errors: Error[] = [];
    const logs: string[] = [];
    const unhandled: unknown[] = [];
    const boom = new Error('宿主 onSentence 第一句处理失败');

    const onUnhandled = (reason: unknown): void => {
      unhandled.push(reason);
    };
    process.on('unhandledRejection', onUnhandled);

    const session = openAiHttpStt(
      {
        apiKey: 'sk-delivery-recovery',
        baseUrl: 'https://stt.example.invalid/v1',
        fetchImpl,
      },
      (line) => { logs.push(line); },
    ).open({
      onSentence: (text, index, commitSeq) => {
        deliveries.push({ text, index, commitSeq });
        if (deliveries.length === 1) throw boom;
      },
      onError: (error) => { errors.push(error); },
    });

    try {
      const commitFrame = (marker: number): void => {
        session.feed(Buffer.alloc(640, marker), true);
        session.commit?.();
      };
      commitFrame(1);
      commitFrame(2);
      commitFrame(3);
      commitFrame(4);

      assert.equal(gates.length, 4, '四发 commit 都应各自发出一条假 HTTP 请求');
      assert.equal(session.decoding?.(), true, '四发都在途时 decoding 应为 true');
      const decoded = session.whenDecoded?.();
      assert.ok(decoded !== null && decoded !== undefined, '在途时 whenDecoded 必须返回 Promise');

      // 后三句先回、第一句最后回：交付必须等 commitSeq=1，不能按响应到达顺序抢跑。
      gates[3]?.resolve(transcriptResponse('第四句'));
      gates[2]?.resolve(transcriptResponse('第三句'));
      gates[1]?.resolve(transcriptResponse('第二句'));
      await nextMacrotask();
      assert.equal(deliveries.length, 0, '第一句的 HTTP 响应还没回，后续定稿不得抢先交付');
      assert.equal(session.decoding?.(), true, '只回了后三句时 decoding 仍应为 true');

      gates[0]?.resolve(transcriptResponse('第一句'));

      const settled = await resolvesWithin(decoded, SETTLE_TIMEOUT_MS);
      assert.equal(
        settled,
        true,
        `whenDecoded 应在四句全部交付后结束（${SETTLE_TIMEOUT_MS} ms 内未结束；`
          + `decoding=${String(session.decoding?.())}，已交付 ${deliveries.length} 句）`,
      );

      assert.deepEqual(
        deliveries.map(({ text, commitSeq }) => ({ text, commitSeq })),
        [
          { text: '第一句', commitSeq: 1 },
          { text: '第二句', commitSeq: 2 },
          { text: '第三句', commitSeq: 3 },
          { text: '第四句', commitSeq: 4 },
        ],
        '后续结果不能丢、不能重、不能乱序',
      );
      for (let i = 1; i < deliveries.length; i += 1) {
        assert.ok(
          deliveries[i]!.index > deliveries[i - 1]!.index,
          `句序应单调递增，实际为 ${deliveries.map((entry) => entry.index).join(',')}`,
        );
      }

      assert.equal(session.decoding?.(), false, '全部交付后 decoding 应归零');
      assert.equal(session.whenDecoded?.(), null, '归零后 whenDecoded 应返回 null');

      // 给错误通道和 unhandledRejection 一个事件循环拍。
      await nextMacrotask();

      // 回调异常必须可观测：走 onError 或日志都行，但不能静默吞掉。
      const surfaced = errors.some((error) => error.message.includes(boom.message))
        || logs.some((line) => line.includes(boom.message));
      assert.equal(
        surfaced,
        true,
        'onSentence 抛出的异常应经 onError 或日志可观测，不能静默吞掉',
      );
      assert.deepEqual(unhandled, [], 'handler 异常不应变成 deliveryChain 的未处理 rejection');
    } finally {
      process.off('unhandledRejection', onUnhandled);
      session.close();
    }
  },
);