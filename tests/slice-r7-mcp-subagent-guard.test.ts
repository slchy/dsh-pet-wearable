/**
 * Slice R7 contracts for external MCP access, authoritative subagent identity,
 * Cordis registration, profile wiring, and local profile installation.
 */
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { existsSync, mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { fileURLToPath } from 'node:url';

import { emotionTagList } from '../src/emotion.ts';

const { installProfilePatch } = await import(
  new URL('../scripts/install-profile-patch.mjs', import.meta.url).href
) as {
  installProfilePatch: (options?: {
    readonly profileSrc?: string;
    readonly guardSrc?: string;
    readonly dshHome?: string;
  }) => { readonly profileDst: string; readonly guardDst: string };
};

const {
  apply,
  DEFAULT_ALLOWED_MCP_SERVERS,
  evaluateMainAgentMcpGuard,
  inject,
  isSubagentExecution,
  name,
  parseMcpServerName,
} = await import(new URL('../mcp/mcp-subagent-guard.mjs', import.meta.url).href) as {
  apply: (
    ctx: { readonly tools: { guard(fn: (execution: unknown) => string | undefined): () => void } },
    config?: { readonly allowedServers?: readonly string[] },
  ) => void;
  DEFAULT_ALLOWED_MCP_SERVERS: readonly string[];
  evaluateMainAgentMcpGuard: (
    execution: unknown,
    config?: { readonly allowedServers?: readonly string[] },
  ) => string | undefined;
  inject: readonly string[];
  isSubagentExecution: (execution: unknown) => boolean;
  name: string;
  parseMcpServerName: (toolName: unknown) => string | null;
};

const repositoryRoot = fileURLToPath(new URL('..', import.meta.url));

function executionWithHeader(name: string, header: Record<string, unknown>) {
  return { name, agent: { session: { header } } };
}

function assertMainAgentRefusal(reason: unknown, toolName: string): asserts reason is string {
  assert.ok(typeof reason === 'string', `主对话应拒绝 ${toolName}`);
  assert.ok(reason.length > 0, `对 ${toolName} 的拒绝理由不能为空`);
  assert.match(reason, /[\u4e00-\u9fff]/, '拒绝理由应使用中文');

  for (const requiredText of [toolName, '禁止', '子代理', '主对话']) {
    assert.ok(reason.includes(requiredText), `拒绝理由应包含「${requiredText}」`);
  }
}

function parseGuardInsert(section: string): {
  readonly id: string;
  readonly pluginPath: string;
  readonly hasAllowedServersKey: boolean;
  readonly allowedServers: readonly string[];
} {
  const normalized = section.replace(/\r\n/g, '\n');
  const id = /^\s*-\s+id:\s*(\S+)\s*$/mu.exec(normalized)?.[1];
  const pluginPath = /^\s+name:\s*['"]?([^'"\n]+?)['"]?\s*$/mu.exec(normalized)?.[1];

  // 只认 `allowedServers:` 这个键正下方的缩进列表项：键名本身必须出现，
  // 遇到更浅的行或别的键就停止，绝不把 config 下别的列表项混进来。
  const lines = normalized.split('\n');
  const keyIndex = lines.findIndex((line) => /^\s*allowedServers:\s*$/u.test(line));
  if (keyIndex < 0) {
    return {
      id: id ?? '',
      pluginPath: pluginPath ?? '',
      hasAllowedServersKey: false,
      allowedServers: [],
    };
  }

  const keyLine = lines[keyIndex] ?? '';
  const keyIndent = keyLine.length - keyLine.trimStart().length;
  const allowedServers: string[] = [];
  let itemIndent: number | null = null;
  for (const line of lines.slice(keyIndex + 1)) {
    const trimmed = line.trim();
    if (trimmed === '' || trimmed.startsWith('#')) continue;

    const indent = line.length - line.trimStart().length;
    if (indent < keyIndent) break;

    const item = /^\s*-\s+['"]?([^'"\s]+)['"]?\s*$/u.exec(line);
    if (item === null) break; // 出现非列表行（别的键），列表到此为止
    if (itemIndent === null) itemIndent = indent;
    if (indent !== itemIndent) break; // 缩进变了，不是 allowedServers 的直接列表项
    allowedServers.push(item[1] ?? '');
  }

  return {
    id: id ?? '',
    pluginPath: pluginPath ?? '',
    hasAllowedServersKey: true,
    allowedServers,
  };
}

test('S7.1a MCP 工具名解析只接受规范服务名与非空原始工具名', () => {
  assert.equal(parseMcpServerName('mcp__jio__jio_sw_1'), 'jio');
  assert.equal(parseMcpServerName('mcp__camera__take_photo'), 'camera');
  assert.equal(parseMcpServerName('mcp__my-srv_2__a__b'), 'my-srv_2');

  for (const toolName of [
    'subagent',
    'subagent_fork',
    'remember',
    'search_sessions',
    'bash',
    'pwsh',
    'read_file',
  ]) {
    assert.equal(parseMcpServerName(toolName), null, `${toolName} 不是 MCP 工具`);
  }

  for (const toolName of [
    '',
    null,
    undefined,
    123,
    'mcp____foo',
    'mcp__jio__',
    'mcp__bad space__x',
    'mcp__a',
    `mcp__${'a'.repeat(33)}__x`,
  ]) {
    assert.equal(parseMcpServerName(toolName), null, `${String(toolName)} 应判为畸形工具名`);
  }
});

test('S7.1b 非 MCP 工具在主对话和子代理中均放行', () => {
  const toolNames = [
    'subagent',
    'subagent_fork',
    'remember',
    'search_sessions',
    'bash',
    'pwsh',
    'read_file',
  ];
  const subagentHeader = { origin: 'subagent' };

  for (const toolName of toolNames) {
    assert.equal(evaluateMainAgentMcpGuard({ name: toolName }), undefined, `${toolName} 主对话放行`);
    assert.equal(
      evaluateMainAgentMcpGuard(executionWithHeader(toolName, subagentHeader)),
      undefined,
      `${toolName} 子代理放行`,
    );
  }
});

test('默认 MCP 白名单是冻结的本机设备、会话与记忆服务', () => {
  assert.deepEqual(DEFAULT_ALLOWED_MCP_SERVERS, ['camera', 'session', 'memory', 'sessions']);
  assert.equal(Object.isFrozen(DEFAULT_ALLOWED_MCP_SERVERS), true);
});

test('S7.1c 默认、自定义和显式空白名单只放行配置中的 MCP 服务', () => {
  for (const toolName of [
    'mcp__camera__take_photo',
    'mcp__session__end_session',
    'mcp__memory__remember',
    'mcp__sessions__search_sessions',
  ]) {
    assert.equal(evaluateMainAgentMcpGuard({ name: toolName }), undefined);
    assert.equal(
      evaluateMainAgentMcpGuard(executionWithHeader(toolName, { origin: 'subagent' })),
      undefined,
    );
  }

  const customConfig = {
    allowedServers: ['  local  ', '', 'custom', 'local', 42, null] as unknown as readonly string[],
  };
  assert.equal(evaluateMainAgentMcpGuard({ name: 'mcp__local__read' }, customConfig), undefined);
  assert.equal(evaluateMainAgentMcpGuard({ name: 'mcp__custom__lookup' }, customConfig), undefined);
  assertMainAgentRefusal(
    evaluateMainAgentMcpGuard({ name: 'mcp__camera__take_photo' }, customConfig),
    'mcp__camera__take_photo',
  );
  assertMainAgentRefusal(
    evaluateMainAgentMcpGuard({ name: 'mcp__jio__jio_sw_1' }, customConfig),
    'mcp__jio__jio_sw_1',
  );

  const emptyConfig = { allowedServers: [] };
  for (const toolName of [
    'mcp__camera__take_photo',
    'mcp__session__end_session',
    'mcp__memory__remember',
    'mcp__sessions__search_sessions',
  ]) {
    assertMainAgentRefusal(evaluateMainAgentMcpGuard({ name: toolName }, emptyConfig), toolName);
  }
});

test('S7.2a isSubagentExecution 接受权威 origin 与正安全整数 delegationDepth', () => {
  const authoritativeExecutions = [
    { origin: 'subagent' },
    { delegationDepth: 1 },
    { delegationDepth: 2 },
    { origin: 'subagent', delegationDepth: 1, parentSession: 'root-1' },
  ];

  for (const header of authoritativeExecutions) {
    assert.equal(isSubagentExecution({ agent: { session: { header } } }), true);
  }
});

test('S7.2b session/fork 分叉根会话不构成子代理身份', () => {
  const forkRootHeaders = [
    { parentSession: 'root-1', isSeeded: true },
    { parentSession: 'root-1', isSeeded: true, delegationDepth: 0 },
  ];

  for (const header of forkRootHeaders) {
    assert.equal(isSubagentExecution({ agent: { session: { header } } }), false);
  }
});

test('S7.2c 缺失结构与无效 delegationDepth 均按主对话处理', () => {
  const executions = [
    undefined,
    null,
    {},
    { agent: undefined },
    { agent: {} },
    { agent: { session: {} } },
    { agent: { session: { header: {} } } },
    ...[0, -1, Number.NaN, Number.POSITIVE_INFINITY, 1.5, '1'].map((delegationDepth) => ({
      agent: { session: { header: { delegationDepth } } },
    })),
    { agent: { session: { header: { origin: 'root' } } } },
  ];

  for (const execution of executions) {
    assert.equal(isSubagentExecution(execution), false);
  }
});

test('S7.2d 非白名单外部 MCP 只允许子代理执行', () => {
  const toolNames = ['mcp__jio__jio_sw_1', 'mcp__search__web_lookup'];
  const mainExecutions = [
    (toolName: string) => ({ name: toolName }),
    (toolName: string) => executionWithHeader(toolName, { parentSession: 'root-1', isSeeded: true }),
    (toolName: string) => executionWithHeader(toolName, { parentSession: 'root-1', isSeeded: true, delegationDepth: 0 }),
  ];

  for (const toolName of toolNames) {
    assert.equal(
      evaluateMainAgentMcpGuard(executionWithHeader(toolName, { origin: 'subagent' })),
      undefined,
      `子代理应可调用 ${toolName}`,
    );
    for (const makeExecution of mainExecutions) {
      assertMainAgentRefusal(evaluateMainAgentMcpGuard(makeExecution(toolName)), toolName);
    }
  }
});

test('S7.3a Cordis 插件注册一次守卫并按传入配置判定', () => {
  assert.equal(name, 'mcp-subagent-guard');
  assert.deepEqual(inject, ['tools']);

  const registeredGuards: Array<(execution: unknown) => string | undefined> = [];
  let registrationCount = 0;
  const ctx = {
    tools: {
      guard(fn: (execution: unknown) => string | undefined): () => void {
        registrationCount += 1;
        registeredGuards.push(fn);
        return () => undefined;
      },
    },
  };
  const config = { allowedServers: ['local'] };

  assert.equal(apply(ctx, config), undefined);
  assert.equal(registrationCount, 1);
  assert.equal(registeredGuards.length, 1);

  const guard = registeredGuards[0]!;
  assertMainAgentRefusal(guard({ name: 'mcp__jio__jio_sw_1' }), 'mcp__jio__jio_sw_1');
  assert.equal(
    guard(executionWithHeader('mcp__jio__jio_sw_1', { origin: 'subagent' })),
    undefined,
  );
  assert.equal(guard({ name: 'mcp__local__read' }), undefined);
  assertMainAgentRefusal(guard({ name: 'mcp__camera__take_photo' }), 'mcp__camera__take_photo');
});

test('S7.3b Cordis profile 末尾挂载 MCP 子代理守卫和本机白名单', () => {
  const profile = readFileSync(join(repositoryRoot, 'mcp', 'profile.cordis.yml'), 'utf8');
  const sections = profile.split(/\r?\n(?=- )/).filter((section) => section.trim().length > 0);
  const guardSection = sections.find((section) => section.includes('id: mcp-subagent-guard'));

  assert.ok(guardSection, 'profile 必须注册 mcp-subagent-guard');
  assert.equal(sections[sections.length - 1], guardSection, '守卫插入节点必须追加在 profile 末尾');

  const guard = parseGuardInsert(guardSection);
  assert.equal(guard.id, 'mcp-subagent-guard');
  assert.equal(guard.pluginPath, './mcp-subagent-guard.mjs', '守卫必须从部署目录内的插件文件加载');
  assert.equal(guard.hasAllowedServersKey, true, '守卫配置必须显式声明 allowedServers 键');
  for (const server of ['camera', 'session', 'memory', 'sessions']) {
    assert.ok(guard.allowedServers.includes(server), `allowedServers 必须包含 ${server}`);
  }

  for (const existingPlugin of ['llm-deepseek', 'compaction-basic', 'system-prompt']) {
    assert.ok(profile.includes(`- id: ${existingPlugin}`), `profile 必须保留 ${existingPlugin}`);
  }
  assert.ok(profile.includes(emotionTagList()), 'profile 必须保留全部八个情绪标签');
  const lines = profile.split(/\r?\n/);
  const start = lines.findIndex((line) => line.trimStart().startsWith('personaPrefix: |-'));
  assert.ok(start >= 0, 'profile 必须保留 personaPrefix 字面块');
  const body: string[] = [];
  for (let i = start + 1; i < lines.length; i += 1) {
    const line = lines[i] ?? '';
    if (line.trim() === '') {
      body.push(line);
      continue;
    }
    if (line.length - line.trimStart().length < 6) break;
    body.push(line);
  }
  const personaSize = body.map((line) => line.slice(6)).join('\n').trim().length;
  assert.ok(personaSize < 3200, `personaPrefix 长度应小于 3200，实际为 ${personaSize}`);
});

test('S7.3c 安装脚本在独立 DSH_HOME 中逐字节安装 profile 与守卫插件，并在缺源时 fail-closed', () => {
  const dshHome = mkdtempSync(join(tmpdir(), 'slice-r7-mcp-subagent-guard-'));
  const installScript = join(repositoryRoot, 'scripts', 'install-profile-patch.mjs');
  const installedProfile = join(dshHome, 'profiles', 'sdk', 'cordis.patch.yml');
  const installedGuard = join(dshHome, 'profiles', 'sdk', 'mcp-subagent-guard.mjs');

  try {
    const result = spawnSync(process.execPath, [installScript], {
      cwd: repositoryRoot,
      env: { ...process.env, DSH_HOME: dshHome },
      encoding: 'utf8',
    });

    assert.equal(
      result.status,
      0,
      result.error?.message ?? result.stderr ?? '安装脚本应以退出码 0 完成',
    );
    assert.equal(existsSync(installedProfile), true, '安装脚本应生成 cordis.patch.yml');
    assert.equal(existsSync(installedGuard), true, '安装脚本应生成 mcp-subagent-guard.mjs');
    assert.deepEqual(
      readFileSync(installedProfile),
      readFileSync(join(repositoryRoot, 'mcp', 'profile.cordis.yml')),
    );
    assert.deepEqual(
      readFileSync(installedGuard),
      readFileSync(join(repositoryRoot, 'mcp', 'mcp-subagent-guard.mjs')),
    );

    const missingHome = join(dshHome, 'missing-source-home');
    assert.throws(
      () => installProfilePatch({
        guardSrc: join(dshHome, 'nonexistent-guard.mjs'),
        dshHome: missingHome,
      }),
      /找不到/,
    );
    assert.equal(existsSync(join(missingHome, 'profiles', 'sdk', 'cordis.patch.yml')), false);
    assert.throws(
      () => installProfilePatch({
        profileSrc: join(dshHome, 'nonexistent-profile.yml'),
        dshHome: missingHome,
      }),
      /找不到/,
    );
    assert.equal(existsSync(join(missingHome, 'profiles', 'sdk', 'mcp-subagent-guard.mjs')), false);
  } finally {
    rmSync(dshHome, { recursive: true, force: true });
  }
});
