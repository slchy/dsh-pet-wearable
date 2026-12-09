/**
 * 主动开口的提示词：标成系统提示，有图没图说法不一样。
 */
import assert from 'node:assert/strict';
import { test } from 'node:test';

import { proactivePrompt } from '../src/pet/proactive.ts';

const greet = { kind: 'greet', awayMs: 12 * 60_000 } as const;
const chatter = { kind: 'chatter', idleMs: 25 * 60_000 } as const;

test('提示词：标成系统提示，有图没图说法不一样', () => {
  const withImage = proactivePrompt(greet, true);
  const without = proactivePrompt(greet, false);
  assert.match(withImage, /系统提示，不是用户说的话/);
  assert.match(withImage, /12 分钟/);
  assert.match(withImage, /画面/);
  assert.match(without, /不要假装看见了什么/);
  assert.match(proactivePrompt(chatter, false), /25 分钟/);
});

test('不足一分钟也说一分钟，不说零分钟', () => {
  assert.match(proactivePrompt({ kind: 'greet', awayMs: 10_000 }, false), /1 分钟/);
});
