/**
 * 后台作业状态（`job/registered` / `job/settled` / `subagent/catalog`）。
 *
 * 这些事实是**快车道照实说「还在跑 / 刚跑完」的唯一依据**。判错的后果不是慢，
 * 而是对着用户编进度 —— 所以每一条都要有测试钉住。
 */
import assert from 'node:assert/strict';
import { test } from 'node:test';

import { TaskBoard } from '../src/task-board.ts';

const MAIN = 'main-session';

function board(clock: { now: number }): TaskBoard {
  return new TaskBoard(() => MAIN, () => clock.now);
}

test('作业注册后在跑，结算后变「刚结束」', () => {
  const clock = { now: 1_000 };
  const b = board(clock);

  assert.equal(b.runningJobs().length, 0);
  assert.ok(b.describe().length > 0, '没有任务时也要给出非空事实');

  b.observe(MAIN, 'job/registered', {
    jobId: 'bash-1', kind: 'bash', label: 'sleep 20', startedAt: 1_000,
  });
  clock.now = 13_000;
  assert.equal(b.runningJobs().length, 1);
  const running = b.describe();
  assert.match(running, /(?:^|[^\d])1\s*个/u, `要带对在跑任务数量，实际：${running}`);
  assert.ok(running.includes('bash'), `要带上工具名，实际：${running}`);
  assert.ok(running.includes('sleep 20'), `要带上任务名，实际：${running}`);
  assert.match(running, /12\s*秒/, `要带对已跑秒数，实际：${running}`);

  b.observe(MAIN, 'job/settled', { jobId: 'bash-1', settledAt: 13_000 });
  clock.now = 16_000;
  assert.equal(b.runningJobs().length, 0);
  const after = b.describe();
  assert.ok(after.length > 0);
  assert.ok(after.includes('bash'), `结算后仍要带工具名，实际：${after}`);
  assert.ok(after.includes('sleep 20'), `结算后仍要带任务名，实际：${after}`);
  assert.match(after, /3\s*秒/, `要带对刚结束的秒数，实际：${after}`);
});

test('结算记录会过期：两分钟后再问就是「没有」', () => {
  const clock = { now: 0 };
  const b = board(clock);
  b.observe(MAIN, 'job/registered', { jobId: 'j', kind: 'bash', label: '旧任务', startedAt: 0 });
  b.observe(MAIN, 'job/settled', { jobId: 'j', settledAt: 0 });
  clock.now = 60_000;
  const recent = b.describe();
  assert.ok(recent.includes('旧任务'), `两分钟内要记得刚结束的作业，实际：${recent}`);
  clock.now = 121_000;
  const expired = b.describe();
  assert.ok(expired.length > 0);
  assert.ok(!expired.includes('旧任务'), `超过两分钟不该再提，实际：${expired}`);
});

test('子代理的作业单独标出来 —— 它带的是自己的 sessionId', () => {
  const clock = { now: 0 };
  const b = board(clock);
  b.observe('child-1', 'job/registered', {
    jobId: 'bash-2', kind: 'bash', label: 'sleep 20', startedAt: 0,
  });
  clock.now = 5_000;
  assert.equal(b.runningJobs().length, 1);
  assert.equal(b.runningJobs()[0]?.owner, 'child-1');
  const text = b.describe();
  assert.ok(text.includes('子代理'), `要标出这是子代理的作业，实际：${text}`);
  assert.ok(text.includes('bash') && text.includes('sleep 20'), text);
  assert.match(text, /5\s*秒/, text);
});

test('派出子代理也算在跑；子代理自己的作业报上来后不重复计', () => {
  const clock = { now: 0 };
  const b = board(clock);
  b.observe(MAIN, 'subagent/catalog', {
    version: 0, childId: 'child-1', childCreatedAt: 0, label: '算加法',
  });
  const dispatched = b.describe();
  assert.ok(dispatched.includes('算加法'), `要带上子代理任务名，实际：${dispatched}`);
  assert.equal((dispatched.match(/子代理/g) ?? []).length, 1, '派出只算一条');

  // 子代理自己的作业报上来后，不再重复计一个「已派出」
  b.observe('child-1', 'job/registered', { jobId: 'b', kind: 'bash', label: 'sleep 1', startedAt: 0 });
  assert.equal((b.describe().match(/子代理/g) ?? []).length, 1);
  assert.ok(b.describe().includes('sleep 1'), b.describe());

  // 结算 + 主会话又开一轮（结果说出来了）→ 彻底干净
  b.observe('child-1', 'job/settled', { jobId: 'b', settledAt: 0 });
  b.observe(MAIN, 'turn/start', { turn: 2 });
  const clean = b.describe();
  assert.equal((clean.match(/子代理/g) ?? []).length, 0, '结果说出来后不该再挂子代理');
  assert.ok(clean.includes('sleep 1'), `刚结束的作业仍是可回答的事实，实际：${clean}`);
});

test('别的会话的 turn/start 不会清掉子代理', () => {
  const clock = { now: 0 };
  const b = board(clock);
  b.observe(MAIN, 'subagent/catalog', { childId: 'c', childCreatedAt: 0, label: '查天气' });
  b.observe('child-1', 'turn/start', { turn: 1 });
  const text = b.describe();
  assert.ok(text.includes('查天气'), `别的会话开轮不该清掉子代理，实际：${text}`);
  assert.equal((text.match(/子代理/g) ?? []).length, 1);
});

test('坏载荷不炸，也不留下脏记录', () => {
  const b = board({ now: 0 });
  b.observe(MAIN, 'job/registered', { kind: 'bash' });
  b.observe(MAIN, 'job/settled', { jobId: '不存在' });
  b.observe(MAIN, 'subagent/catalog', {});
  b.observe(MAIN, '未知类型', { whatever: 1 });
  b.observe(MAIN, 'job/registered', undefined);
  const text = b.describe();
  assert.equal(b.runningJobs().length, 0);
  assert.ok(text.length > 0);
  assert.ok(!text.includes('不存在'), `不该留下坏载荷的脏记录，实际：${text}`);
});

test('描述过长会被截断，不把整条命令塞给模型', () => {
  const b = board({ now: 0 });
  b.observe(MAIN, 'job/registered', {
    jobId: 'j', kind: 'bash', label: 'curl -s https://example.com/a/b/c | grep -o "x" | head -3',
  });
  const text = b.describe();
  assert.ok(text.includes('…'), text);
  assert.ok(!text.includes('head -3'), '尾部应被截掉');
});
