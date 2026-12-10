/**
 * 协议纯函数：唯一委派工具 schema、短人设边界、上下文拼装与坏 JSON。
 */
import assert from 'node:assert/strict';
import { test } from 'node:test';

import {
  composeInstructions,
  DELEGATE_TOOL,
  MAX_STATIC_MEMORY_CHARS,
  parseDelegateRequest,
} from '../src/omni/protocol.ts';
import {
  OMNI_SHORT_INSTRUCTIONS,
  PERSONA_NAME,
  PERSONA_ROLE,
} from '../src/persona.ts';

test('DELEGATE_TOOL 暴露唯一委派工具与完整必填参数 schema', () => {
  assert.equal(DELEGATE_TOOL.type, 'function');
  assert.equal(DELEGATE_TOOL.name, 'delegate_to_assistant');
  assert.equal(DELEGATE_TOOL.parameters.type, 'object');
  assert.deepEqual(DELEGATE_TOOL.parameters.required, ['request', 'reason']);
  assert.deepEqual(
    Object.keys(DELEGATE_TOOL.parameters.properties).sort(),
    ['reason', 'request'],
  );
  assert.equal(DELEGATE_TOOL.parameters.properties.request.type, 'string');
  assert.equal(DELEGATE_TOOL.parameters.properties.reason.type, 'string');
  assert.ok(DELEGATE_TOOL.description.trim().length > 0);
  assert.ok(DELEGATE_TOOL.parameters.properties.request.description.trim().length > 0);
});

test('OMNI_SHORT_INSTRUCTIONS 非空、身份明确且不泄漏内部工具名或控制标记', () => {
  const text = OMNI_SHORT_INSTRUCTIONS.trim();
  assert.ok(text.length > 0);
  assert.ok(text.startsWith(`你是${PERSONA_NAME}`));
  assert.ok(text.includes(PERSONA_ROLE));

  const clauses = text.split('。').map((clause) => clause.trim()).filter((clause) => clause !== '');
  assert.ok(clauses.length >= 4, '短人设应由多条职责边界组成');
  assert.ok(clauses.some((clause) => clause.includes('日常闲聊')));
  assert.ok(clauses.some((clause) => clause.includes('事实查证')));
  assert.ok(clauses.some((clause) => clause.includes('交给后台')));

  for (const leaked of [
    'delegate_to_assistant',
    'cancel_background_task',
    '调用工具',
    '[[DELEGATE]]',
    '[ASYNC]',
    'TASK_RESULT',
  ]) {
    assert.equal(text.includes(leaked), false, `短人设泄漏了内部标记「${leaked}」`);
  }
  assert.equal(text.includes('不超过'), false, '不要给字数上限');
  assert.equal(text.includes('20 个字'), false);
});

test('composeInstructions 只追加非空事实并保持上下文顺序', () => {
  assert.equal(composeInstructions({}), OMNI_SHORT_INSTRUCTIONS);
  assert.equal(
    composeInstructions({ dynamicContext: ' \n\t', memoryContext: '  ', clock: ' \n' }),
    OMNI_SHORT_INSTRUCTIONS,
  );
  assert.equal(
    composeInstructions({ instructions: 'BASE', dynamicContext: '', memoryContext: '', clock: '' }),
    'BASE',
  );

  const clock = '当前日期：2026年11月24日 星期二（北京时间）';
  const memoryContext = '对花生过敏';
  const dynamicContext = '在公司';
  const withFacts = composeInstructions({ clock, memoryContext, dynamicContext });
  assert.ok(withFacts.startsWith(OMNI_SHORT_INSTRUCTIONS));
  assert.ok(withFacts.endsWith(dynamicContext));
  const clockAt = withFacts.indexOf(clock);
  const memoryAt = withFacts.indexOf(memoryContext);
  const dynamicAt = withFacts.indexOf(dynamicContext);
  assert.ok(clockAt > OMNI_SHORT_INSTRUCTIONS.length);
  assert.ok(clockAt < memoryAt && memoryAt < dynamicAt);
  for (const hint of ['调用工具', '要不要调', '查询实时信息', '应一声', 'delegate_to_assistant']) {
    assert.equal(withFacts.includes(hint), false, `上下文泄漏了工具暗示「${hint}」`);
  }
});

test('长期记忆超过 600 字截断，不加省略号', () => {
  const memory = `头${'记'.repeat(600)}`;
  const text = composeInstructions({ memoryContext: memory });
  const marker = '\n\n【关于哥的已知长期记忆（仅供如实回答，不要主动复述）】\n';
  assert.equal(text.startsWith(OMNI_SHORT_INSTRUCTIONS), true);
  const fact = text.slice(OMNI_SHORT_INSTRUCTIONS.length + marker.length);
  assert.equal(fact, `头${'记'.repeat(MAX_STATIC_MEMORY_CHARS - 1)}`);
  assert.equal(fact.length, MAX_STATIC_MEMORY_CHARS);
  assert.equal(fact.endsWith('…'), false);
});

test('parseDelegateRequest：坏 JSON 返回 null，完整 request 去掉空白', () => {
  assert.equal(parseDelegateRequest('{"request":'), null);
  assert.equal(parseDelegateRequest('{'), null);
  assert.equal(parseDelegateRequest(''), null);
  assert.equal(parseDelegateRequest(null), null);
  assert.equal(parseDelegateRequest(1), null);
  assert.equal(parseDelegateRequest({}), null);
  assert.equal(parseDelegateRequest({ request: 1 }), null);
  assert.equal(parseDelegateRequest({ request: '   ' }), null);
  assert.equal(parseDelegateRequest('{"request":"  记一下  "}'), '记一下');
  assert.equal(parseDelegateRequest({ request: '提醒我' }), '提醒我');
});
