/**
 * 主对话的形态：**只上记忆，不碰工具面**。
 *
 * 记忆 / 保活 / 检索跟工具面无关，单独上线。这几件事必须钉住，否则都会静默出问题：
 *
 *  1. 记忆的两个 MCP 挂丢了 —— `remember` 用不了，模型会**嘴上答应记住**却什么都
 *     没写；`search_sessions` 没了，它就开始凭印象编「你上次说过……」。
 *  2. 长期记忆靠 `MEMORY.md` 注入提示词 —— 注入清单里没有它，写在哪都没人读。
 *  3. 拍照与挂断仍在主对话 —— 这两条路不能因为记忆上线被挤掉。
 */
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { test } from 'node:test';

const rawYml = readFileSync(new URL('../mcp/camera.yml', import.meta.url), 'utf8');
const activeYml = rawYml
  .replace(/\r\n/g, '\n')
  .split('\n')
  .filter((line) => !/^\s*#/.test(line))
  .join('\n');

function hasActivePlugin(id: string): boolean {
  const escaped = id.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
  const match = new RegExp(`^(\\s*)-\\s+id:\\s*${escaped}\\s*$`, 'm').exec(activeYml);
  if (match === null) return false;
  const start = match.index + match[0].length;
  const rest = activeYml.slice(start);
  const nextEntry = rest.search(/^\s*-\s+id:/m);
  const block = nextEntry === -1 ? rest : rest.slice(0, nextEntry);
  return !/^\s*(?:disabled:\s*true|enabled:\s*false)\b/m.test(block);
}

test('记忆的读写两条路都挂着', () => {
  assert.equal(hasActivePlugin('mcp-memory'), true, 'remember 没了，模型会嘴上答应记住、实际什么都没写');
  assert.equal(hasActivePlugin('mcp-sessions'), true, 'search_sessions 没了，模型只能凭印象编「上次说过」');
});

test('长期记忆是注入进提示词的，不是每轮去查的', () => {
  assert.equal(hasActivePlugin('agent-instructions'), true, 'agent-instructions 是 MEMORY.md 的注入通道');
  assert.ok(
    /^\s*instructionFileCandidates:\s*\n\s+-\s+MEMORY\.md\b/m.test(activeYml),
    '注入清单里必须有 MEMORY.md，否则记忆文件写在哪都没人读',
  );
});

test('拍照与挂断仍在主对话', () => {
  assert.equal(hasActivePlugin('mcp-camera'), true);
  assert.equal(hasActivePlugin('mcp-session'), true);
});
