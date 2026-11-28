/**
 * MCP 控制口的**默认端口推导**。
 *
 * 真机链路：`src/main.ts --listen 8766` 的控制口是 `listen + 2`（8768），
 * 而这两个 MCP server 原来把默认值写死成 8767。端口差一位不会报错 ——
 * 拍照、挂断的 fetch 打到没人监听的端口，用户只听到模型说「好的」，
 * 连接和相机都不动。
 *
 * 这里真的 spawn 两个 MCP server，配一个随机端口的假控制口，走完整 JSON-RPC：
 * 只有这样才能同时验证「默认端口是从 PHOTO_CTL_PORT 推出来的」与
 * 「显式 URL 仍然优先」。
 */
import assert from 'node:assert/strict';
import { spawn, type ChildProcessWithoutNullStreams } from 'node:child_process';
import { createServer, type IncomingMessage, type ServerResponse } from 'node:http';
import { test } from 'node:test';
import { fileURLToPath } from 'node:url';

const SESSION_SCRIPT = fileURLToPath(new URL('../mcp/mcp-session.mjs', import.meta.url));
const CAMERA_SCRIPT = fileURLToPath(new URL('../mcp/mcp-camera.mjs', import.meta.url));

interface SeenRequest {
  readonly method: string;
  readonly url: string;
}

type Handler = (req: IncomingMessage, res: ServerResponse) => void;

/** 起一个随机端口的假控制口；`seen` 按到达顺序记录每次请求。 */
async function withControlServer(
  handler: Handler,
  fn: (port: number, seen: SeenRequest[]) => Promise<void>,
): Promise<void> {
  const seen: SeenRequest[] = [];
  const server = createServer((req, res) => {
    seen.push({ method: req.method ?? '', url: req.url ?? '' });
    handler(req, res);
  });
  await new Promise<void>((resolve) => { server.listen(0, '127.0.0.1', resolve); });
  const address = server.address();
  const port = typeof address === 'object' && address !== null ? address.port : 0;
  assert.ok(port > 0, '假控制口没有拿到随机端口');
  try {
    await fn(port, seen);
  } finally {
    server.closeAllConnections();
    server.close();
  }
}

interface RpcMessage {
  readonly id?: unknown;
  readonly result?: unknown;
  readonly error?: unknown;
}

/** 最小 MCP 客户端：每行一条 JSON-RPC。 */
class McpClient {
  private readonly child: ChildProcessWithoutNullStreams;
  private buffer = '';
  private readonly pending = new Map<number, (value: RpcMessage) => void>();
  private nextId = 1;

  constructor(script: string, env: NodeJS.ProcessEnv) {
    this.child = spawn(process.execPath, [script], {
      env,
      stdio: ['pipe', 'pipe', 'pipe'],
    });
    this.child.stderr.resume();
    this.child.stdout.setEncoding('utf8');
    this.child.stdout.on('data', (chunk: string) => {
      this.buffer += chunk;
      let nl = this.buffer.indexOf('\n');
      while (nl >= 0) {
        const line = this.buffer.slice(0, nl).trim();
        this.buffer = this.buffer.slice(nl + 1);
        nl = this.buffer.indexOf('\n');
        if (line === '') continue;
        let message: RpcMessage;
        try {
          message = JSON.parse(line) as RpcMessage;
        } catch {
          continue;
        }
        if (typeof message.id !== 'number') continue;
        this.pending.get(message.id)?.(message);
        this.pending.delete(message.id);
      }
    });
  }

  async request(method: string, params?: unknown): Promise<RpcMessage> {
    const id = this.nextId++;
    const answer = new Promise<RpcMessage>((resolve, reject) => {
      const timer = setTimeout(() => {
        this.pending.delete(id);
        reject(new Error(`${method} 超时`));
      }, 5000);
      this.pending.set(id, (value) => {
        clearTimeout(timer);
        resolve(value);
      });
    });
    this.child.stdin.write(`${JSON.stringify({ jsonrpc: '2.0', id, method, params })}\n`);
    return await answer;
  }

  async initialize(): Promise<void> {
    await this.request('initialize', { protocolVersion: '2025-06-18' });
  }

  stop(): void {
    this.child.stdin.end();
    this.child.kill();
  }
}

/** MCP 进程的干净环境：删掉所有显式 URL，只留本次要验证的变量。 */
function mcpEnv(overrides: Record<string, string>): NodeJS.ProcessEnv {
  const env: NodeJS.ProcessEnv = { ...process.env };
  for (const name of ['SESSION_CTL_URL', 'PHOTO_CTL_URL', 'PHOTO_CTL_HQ_URL', 'PHOTO_CAPS_URL']) {
    delete env[name];
  }
  return { ...env, ...overrides };
}

async function waitForRequest(
  seen: SeenRequest[],
  predicate: (request: SeenRequest) => boolean,
  label: string,
): Promise<SeenRequest> {
  const deadline = Date.now() + 5000;
  while (Date.now() < deadline) {
    const hit = seen.find(predicate);
    if (hit !== undefined) return hit;
    await new Promise<void>((resolve) => { setTimeout(resolve, 10); });
  }
  assert.fail(`没有等到 ${label}；已收到 ${JSON.stringify(seen)}`);
}

function succeeded(answer: RpcMessage): void {
  const result = answer.result as { isError?: boolean } | undefined;
  assert.notEqual(result?.isError, true, JSON.stringify(answer));
}

test('mcp-session 未设 SESSION_CTL_URL 时按 PHOTO_CTL_PORT 打 /end_session', async () => {
  await withControlServer((req, res) => {
    if (req.method === 'POST' && req.url === '/end_session') {
      res.writeHead(200, { 'content-type': 'application/json' }).end('{}');
      return;
    }
    res.writeHead(404).end();
  }, async (port, seen) => {
    const client = new McpClient(SESSION_SCRIPT, mcpEnv({ PHOTO_CTL_PORT: String(port) }));
    try {
      await client.initialize();
      succeeded(await client.request('tools/call', { name: 'end_session', arguments: {} }));
      await waitForRequest(
        seen,
        (item) => item.method === 'POST' && item.url === '/end_session',
        `POST 127.0.0.1:${port}/end_session`,
      );
    } finally {
      client.stop();
    }
  });
});

test('mcp-camera 未设 PHOTO_CAPS_URL 时按 PHOTO_CTL_PORT 打 /capabilities', async () => {
  await withControlServer((req, res) => {
    if (req.method === 'GET' && req.url === '/capabilities') {
      res.writeHead(200, { 'content-type': 'application/json' })
        .end(JSON.stringify({ capture: { glance: { needsUser: false } } }));
      return;
    }
    res.writeHead(404).end();
  }, async (port, seen) => {
    const client = new McpClient(CAMERA_SCRIPT, mcpEnv({ PHOTO_CTL_PORT: String(port) }));
    try {
      await client.initialize();
      const answer = await client.request('tools/list');
      const payload = answer.result as { tools?: Array<{ name?: string }> } | undefined;
      assert.deepEqual(
        (payload?.tools ?? []).map((tool) => tool.name),
        ['take_photo'],
        '能力口返回 glance 后应当只有一个拍照工具',
      );
      await waitForRequest(
        seen,
        (item) => item.method === 'GET' && item.url === '/capabilities',
        `GET 127.0.0.1:${port}/capabilities`,
      );
    } finally {
      client.stop();
    }
  });
});

test('显式 SESSION_CTL_URL 仍优先于 PHOTO_CTL_PORT', async () => {
  await withControlServer((_req, res) => {
    res.writeHead(500).end('fallback-must-not-be-used');
  }, async (fallbackPort, fallbackSeen) => {
    await withControlServer((req, res) => {
      if (req.method === 'POST' && req.url === '/custom_end') {
        res.writeHead(200, { 'content-type': 'application/json' }).end('{}');
        return;
      }
      res.writeHead(404).end();
    }, async (explicitPort, explicitSeen) => {
      const client = new McpClient(SESSION_SCRIPT, mcpEnv({
        PHOTO_CTL_PORT: String(fallbackPort),
        SESSION_CTL_URL: `http://127.0.0.1:${explicitPort}/custom_end`,
      }));
      try {
        await client.initialize();
        succeeded(await client.request('tools/call', { name: 'end_session', arguments: {} }));
        await waitForRequest(
          explicitSeen,
          (item) => item.method === 'POST' && item.url === '/custom_end',
          'POST 显式 SESSION_CTL_URL',
        );
        assert.deepEqual(fallbackSeen, [], '显式 URL 优先，不应再打 PHOTO_CTL_PORT');
      } finally {
        client.stop();
      }
    });
  });
});
