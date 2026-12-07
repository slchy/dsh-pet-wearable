/**
 * Cordis 插件：拦截主对话直接同步调用外部 `mcp__*` 工具，强制改用 `subagent` 并发派发。
 */
export const name = 'mcp-subagent-guard';
export const inject = ['tools'];
export const DEFAULT_ALLOWED_MCP_SERVERS = Object.freeze(['camera', 'session']);

const MCP_SERVER_NAME_PATTERN = /^[A-Za-z0-9_-]{1,32}$/;
const MCP_TOOL_PREFIX = 'mcp__';

/**
 * 从 `mcp__<serverName>__<rawName>` 中取出 `<serverName>`，畸形名返回 `null`。
 *
 * 不能用一个含 `_` 的贪婪字符组去匹配 `([A-Za-z0-9_-]{1,32})__`：
 * `mcp__my-srv_2__a__b` 会把 `my-srv_2__a` 整段吃进服务名。这里先剥前缀，
 * 再取**第一个** `__` 作为分隔符，保证服务名与原始工具名的边界固定。
 */
export function parseMcpServerName(toolName) {
  if (typeof toolName !== 'string' || !toolName.startsWith(MCP_TOOL_PREFIX)) {
    return null;
  }

  const rest = toolName.slice(MCP_TOOL_PREFIX.length);
  const separator = rest.indexOf('__');
  if (separator < 1 || separator > 32) {
    return null;
  }

  const serverName = rest.slice(0, separator);
  if (!MCP_SERVER_NAME_PATTERN.test(serverName)) {
    return null;
  }

  const rawName = rest.slice(separator + 2);
  if (rawName.length === 0) {
    return null;
  }

  return serverName;
}

/**
 * 只认 `execution.agent.session.header` 里的权威子代理标记。
 *
 * `session/fork` 产生的分叉根会话带 `parentSession` / `isSeeded`，但那不是子代理；
 * 缺失结构或非法 `delegationDepth` 一律按主对话处理（fail-closed）。
 */
export function isSubagentExecution(execution) {
  const header = execution?.agent?.session?.header;
  if (header === null || typeof header !== 'object') {
    return false;
  }

  if (header.origin === 'subagent') {
    return true;
  }

  const delegationDepth = header.delegationDepth;
  return (
    typeof delegationDepth === 'number' &&
    Number.isSafeInteger(delegationDepth) &&
    delegationDepth > 0
  );
}

/**
 * 解析本机即时 MCP 白名单。显式 `allowedServers` 数组优先（空数组表示无白名单），
 * 否则回落到冻结的 `DEFAULT_ALLOWED_MCP_SERVERS`。非字符串与 trim 后空串忽略。
 */
function resolveAllowedServers(config) {
  const configured = config?.allowedServers;

  if (Array.isArray(configured)) {
    const servers = new Set();
    for (const item of configured) {
      if (typeof item !== 'string') {
        continue;
      }
      const serverName = item.trim();
      if (serverName.length > 0) {
        servers.add(serverName);
      }
    }
    return servers;
  }

  return new Set(DEFAULT_ALLOWED_MCP_SERVERS);
}

/**
 * 守卫判定：非 MCP 工具放行；白名单服务放行；子代理放行；
 * 其余非白名单外部 MCP 工具在主对话返回可执行的中文拒绝理由。
 */
export function evaluateMainAgentMcpGuard(execution, config) {
  const toolName = typeof execution?.name === 'string' ? execution.name : '';
  const serverName = parseMcpServerName(toolName);
  if (serverName === null) {
    return undefined;
  }

  if (resolveAllowedServers(config).has(serverName)) {
    return undefined;
  }

  if (isSubagentExecution(execution)) {
    return undefined;
  }

  return `禁止在主对话直接同步调用外部 MCP 工具 ${toolName}。请改用 subagent 异步派发该查询（同一轮多项独立查询请并发调用多个 subagent，子代理内部可直接调用该工具），拿到 ID 后立刻结束本轮并只回复 [ASYNC]。`;
}

/**
 * 注册到 `ctx.tools.guard(...)`。守卫生命周期由 dsh 的 tools 服务管理，这里不额外返回。
 */
export function apply(ctx, config) {
  ctx.tools.guard((execution) => evaluateMainAgentMcpGuard(execution, config));
}
