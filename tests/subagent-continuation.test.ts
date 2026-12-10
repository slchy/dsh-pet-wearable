/**
 * ADR-0005 S7 continuation 三态测试。Fake host 只返回结构化 toolReceipts，
 * 不从消息正文推断工具名、目标、错误或 accepted 状态。
 */
import assert from 'node:assert/strict';
import { test } from 'node:test';

import type {
  ContinuationAskResult,
  ContinuationInput,
  SessionToolReceipt,
  SubagentContinuationHost,
} from '../src/subagent-continuation.ts';
import { DshError } from '../src/session.ts';

const INPUT: ContinuationInput = {
  taskId: 'task-17',
  oldAttemptId: 'attempt-old',
  newAttemptId: 'attempt-new',
  childId: 'child-7',
  parentSessionId: 'parent-session',
  query: '把报告补完',
  reason: 'user_retry',
};

function receipt(overrides: Partial<SessionToolReceipt> = {}): SessionToolReceipt {
  return {
    callId: 'call-1',
    name: 'send_message',
    targetId: INPUT.childId,
    resultObserved: true,
    ...overrides,
  };
}

function askResult(
  text: string,
  toolReceipts: readonly SessionToolReceipt[] = [],
): ContinuationAskResult {
  return {
    text,
    sessionId: INPUT.parentSessionId,
    resumed: true,
    toolReceipts,
  };
}

async function adapterFor(host: SubagentContinuationHost) {
  const continuation = await import('../src/subagent-continuation.ts');
  assert.equal(
    typeof continuation.SubagentContinuationAdapter,
    'function',
    'S7 requires a runtime SubagentContinuationAdapter export',
  );
  return new continuation.SubagentContinuationAdapter(host);
}

function fixedHost(result: ContinuationAskResult): {
  readonly host: SubagentContinuationHost;
  readonly calls: { resume: string[]; prompts: string[] };
} {
  const calls = { resume: [] as string[], prompts: [] as string[] };
  const host: SubagentContinuationHost = {
    resumeForContinuation: async (expectedParentSessionId) => {
      calls.resume.push(expectedParentSessionId);
      // S9.2：成功 resume 必须带回非空 leaseId，否则 adapter 会在 ask 前按 missing_lease 拒绝。
      return { sessionId: INPUT.parentSessionId, resumed: true, leaseId: 'test-lease' };
    },
    askContinuation: async (prompt) => {
      calls.prompts.push(prompt);
      return result;
    },
  };
  return { host, calls };
}

test('S7-P1 resume 后核对 parentSessionId，错配时拒绝且不 ask', async () => {
  const calls = { prompts: 0 };
  const host: SubagentContinuationHost = {
    resumeForContinuation: async () => ({ sessionId: 'different-parent', resumed: true }),
    askContinuation: async () => {
      calls.prompts += 1;
      return askResult('[ASYNC]', [receipt()]);
    },
  };

  const adapter = await adapterFor(host);
  assert.deepEqual(await adapter.continue(INPUT), { outcome: 'rejected' });
  assert.equal(calls.prompts, 0, 'resume 到另一主会话后不能发送续作');
});

test('S7-P1 resume 明确失败时拒绝，不开新主会话也不发送 prompt', async () => {
  const calls = { prompts: 0 };
  const host: SubagentContinuationHost = {
    resumeForContinuation: async () => ({ sessionId: null, resumed: false }),
    askContinuation: async () => {
      calls.prompts += 1;
      return askResult('[ASYNC]', [receipt()]);
    },
  };

  const adapter = await adapterFor(host);
  const result = await adapter.continue(INPUT);
  assert.equal(result.outcome, 'rejected');
  assert.equal(calls.prompts, 0, 'resume 失败后不可偷偷创建会话继续');
});

test('S7-P2 本轮目标 child 的成功 send_message result 即 accepted', async () => {
  const { host, calls } = fixedHost(askResult('[ASYNC]', [receipt()]));
  const adapter = await adapterFor(host);

  assert.deepEqual(await adapter.continue(INPUT), {
    outcome: 'accepted',
    targetId: INPUT.childId,
  });
  assert.deepEqual(calls.resume, [INPUT.parentSessionId]);
  assert.equal(calls.prompts.length, 1);
});

test('S7-P2 唯一一条无 callId 的 send_message 可与成功 result 配对', async () => {
  const { host } = fixedHost(askResult('[ASYNC]', [receipt({ callId: undefined, accepted: true })]));
  const adapter = await adapterFor(host);

  assert.equal((await adapter.continue(INPUT)).outcome, 'accepted');
});

test('S7-P3 只有 [ASYNC] 文本时拒绝', async () => {
  const { host } = fixedHost(askResult('[ASYNC]'));
  const adapter = await adapterFor(host);

  assert.equal((await adapter.continue(INPUT)).outcome, 'rejected');
});

test('S7-P3 只有 send_message call、没有 result 时不能 accepted', async () => {
  const { host, calls } = fixedHost(askResult('[ASYNC]', [receipt({ resultObserved: false })]));
  const adapter = await adapterFor(host);

  assert.notEqual((await adapter.continue(INPUT)).outcome, 'accepted');
  assert.equal(calls.prompts.length, 1);
});

test('S7-P3 正常文本中的 send_message call 缺 result 时不能 accepted', async () => {
  const { host, calls } = fixedHost(askResult('本轮结束。', [receipt({ resultObserved: false })]));
  const adapter = await adapterFor(host);

  assert.notEqual((await adapter.continue(INPUT)).outcome, 'accepted');
  assert.equal(calls.prompts.length, 1);
});

test('I-A5 T-A10 成功投递后普通正文仍 accepted', async () => {
  const { host } = fixedHost(askResult('我已经通知了子代理。', [receipt()]));
  const adapter = await adapterFor(host);

  assert.equal((await adapter.continue(INPUT)).outcome, 'accepted');
});

test('S7-P3 正常结束且没有工具回执时拒绝', async () => {
  const { host } = fixedHost(askResult('本轮正常结束。'));
  const adapter = await adapterFor(host);

  assert.equal((await adapter.continue(INPUT)).outcome, 'rejected');
});

test('S7-P4 目标 child 不匹配时拒绝', async () => {
  const { host } = fixedHost(askResult('[ASYNC]', [receipt({ targetId: 'another-child' })]));
  const adapter = await adapterFor(host);

  assert.equal((await adapter.continue(INPUT)).outcome, 'rejected');
});

test('S7-P4 tool error 时拒绝', async () => {
  const { host } = fixedHost(askResult('[ASYNC]', [receipt({ isError: true })]));
  const adapter = await adapterFor(host);

  assert.equal((await adapter.continue(INPUT)).outcome, 'rejected');
});

test('S7-P4 结构化 result 明确 accepted:false 时拒绝', async () => {
  const { host } = fixedHost(askResult('[ASYNC]', [receipt({ accepted: false })]));
  const adapter = await adapterFor(host);

  assert.equal((await adapter.continue(INPUT)).outcome, 'rejected');
});

test('S7-P5 孤立 tool/result 不是成功的 send_message 回执', async () => {
  // S8 只根据本轮 tool/call 配对；没有 call 的结果不能生成 send_message 回执。
  const orphanResult: SessionToolReceipt = {
    name: 'tool/result',
    targetId: INPUT.childId,
    resultObserved: true,
    accepted: true,
  };
  for (const text of ['报告已经整理完毕。', '[ASYNC]']) {
    const { host } = fixedHost(askResult(text, [orphanResult]));
    const adapter = await adapterFor(host);
    assert.equal((await adapter.continue(INPUT)).outcome, 'rejected', `孤立结果不能确认投递：${text}`);
  }
});

test('S7-P6 多条无 callId 的 send_message 结果归属不明，返回 unknown 且只 ask 一次', async () => {
  const calls = { ask: 0 };
  const ambiguous = [
    receipt({ callId: undefined, resultObserved: false }),
    receipt({ callId: undefined, resultObserved: false }),
  ];
  const host: SubagentContinuationHost = {
    resumeForContinuation: async () => ({
      sessionId: INPUT.parentSessionId,
      resumed: true,
      leaseId: 'test-lease',
    }),
    askContinuation: async () => {
      calls.ask += 1;
      return askResult('[ASYNC]', ambiguous);
    },
  };
  const adapter = await adapterFor(host);

  assert.equal((await adapter.continue(INPUT)).outcome, 'unknown');
  assert.equal(calls.ask, 1, '归属不明后不得自动重发');
});

test('S7-P6 timeout 与 disconnected 均为 unknown，不自动重发', async (t) => {
  for (const kind of ['timeout', 'disconnected'] as const) {
    await t.test(kind, async () => {
      let asks = 0;
      const host: SubagentContinuationHost = {
        resumeForContinuation: async () => ({
          sessionId: INPUT.parentSessionId,
          resumed: true,
          leaseId: 'test-lease',
        }),
        askContinuation: async () => {
          asks += 1;
          throw new DshError('host transport ended', { kind });
        },
      };
      const adapter = await adapterFor(host);

      assert.equal((await adapter.continue(INPUT)).outcome, 'unknown');
      assert.equal(asks, 1, `${kind} 后不能自动重发`);
    });
  }
});

test('S7-P6 resume 断线时不 ask、不自动重开或重试', async () => {
  let asks = 0;
  let resumes = 0;
  const host: SubagentContinuationHost = {
    resumeForContinuation: async () => {
      resumes += 1;
      throw new DshError('resume transport ended', { kind: 'disconnected' });
    },
    askContinuation: async () => {
      asks += 1;
      return askResult('[ASYNC]', [receipt()]);
    },
  };
  const adapter = await adapterFor(host);

  assert.notEqual((await adapter.continue(INPUT)).outcome, 'accepted');
  assert.equal(resumes, 1);
  assert.equal(asks, 0);
});

test('S7-P7 prompt 带 old/new attempt 与 child，并要求只回报新 attempt', async () => {
  const continuation = await import('../src/subagent-continuation.ts');
  assert.equal(
    typeof continuation.buildContinuationPrompt,
    'function',
    'S7 requires a runtime buildContinuationPrompt export',
  );
  const prompt = continuation.buildContinuationPrompt(INPUT);

  assert.match(prompt, /attempt-old/);
  assert.match(prompt, /attempt-new/);
  assert.match(prompt, /child-7/);
  assert.match(prompt, /attemptId=attempt-new/);
  assert.match(prompt, /不要使用旧 attemptId/);
  assert.match(prompt, /【TASK_RESULT】/u);
  assert.doesNotMatch(prompt, /[\[【［]\s*ASYNC\s*[\]】］]/iu);
});

// S7 coverage matrix:
// P1 resume identity/failure: the first two tests.
// P2 accepted evidence: the callId and unique no-callId success tests.
// P3 text/call/result completion gates: the five completion-gate tests.
// P4 target and tool-result rejection: target, error, and accepted:false tests.
// P5 orphan result rejection: the unmatched-result test.
// P6 unknown/no-retry: ambiguous ownership, timeout/disconnect, and resume disconnect.
// P7/P8 prompt identity and old-attempt prohibition: the prompt contract test.
