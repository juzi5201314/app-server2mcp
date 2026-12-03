import { createHash, timingSafeEqual } from 'node:crypto';
import { createServer, type IncomingMessage, type ServerResponse } from 'node:http';
import { StreamableHTTPServerTransport } from '@modelcontextprotocol/sdk/server/streamableHttp.js';
import type { Server } from '@modelcontextprotocol/sdk/server/index.js';
import type { McpTools } from './mcp.js';
import type { Log } from './types.js';

interface HttpOptions {
  port: number;
  token: string;
  allowedOrigins: string[];
  tools: McpTools;
  log: Log;
}

function reply(res: ServerResponse, status: number, message: string): void {
  res.writeHead(status, { 'content-type': 'application/json' });
  res.end(JSON.stringify({ error: message }));
}

export async function startHttp(options: HttpOptions): Promise<{
  port: number;
  allowOrigin(origin: string): void;
  stop(): Promise<void>;
}> {
  const digest = createHash('sha256').update(`Bearer ${options.token}`).digest();
  const origins = new Set(options.allowedOrigins);
  const active = new Set<Server>();
  const server = createServer({ requestTimeout: 30000, headersTimeout: 10000 }, (req, res) => {
    res.setHeader('cache-control', 'no-store');
    void handle(req, res).catch((error: unknown) => {
      options.log('http', error instanceof Error ? error.message : String(error));
      if (!res.headersSent) reply(res, 500, 'MCP 请求处理失败');
      else res.destroy();
    });
  });

  async function handle(req: IncomingMessage, res: ServerResponse): Promise<void> {
    const origin = req.headers.origin;
    if (origin && !origins.has(origin)) return reply(res, 403, '不允许此 Origin');
    const provided = createHash('sha256').update(req.headers.authorization ?? '').digest();
    if (!timingSafeEqual(digest, provided)) {
      res.setHeader('www-authenticate', 'Bearer realm="app-server2mcp"');
      return reply(res, 401, '需要有效的 Bearer token');
    }
    if (req.url !== '/mcp') return reply(res, 404, '端点不存在，请使用 /mcp');
    if (req.method !== 'POST') {
      res.setHeader('allow', 'POST');
      return reply(res, 405, '请使用 Streamable HTTP POST；事件通过 bridge_events 读取');
    }
    if (!req.headers['content-type']?.split(';')[0]?.trim().match(/^application\/json$/i)) {
      return reply(res, 415, '请求必须使用 application/json');
    }

    // 文件和图像使用 base64 传输；显式限制单次 HTTP 请求，避免无限累积请求体。
    const chunks: Buffer[] = [];
    let size = 0;
    for await (const chunk of req) {
      size += chunk.length;
      if (size > 16 * 1024 * 1024) {
        res.setHeader('connection', 'close');
        return reply(res, 413, '单次 MCP 请求不能超过 16 MiB');
      }
      chunks.push(chunk);
    }
    let body: unknown;
    try {
      body = JSON.parse(Buffer.concat(chunks).toString('utf8'));
    } catch {
      return reply(res, 400, 'JSON 无法解析');
    }

    // Quick Tunnel 不支持 SSE；每次 HTTP 请求使用独立无状态 MCP transport。
    const mcp = options.tools.createServer();
    const transport = new StreamableHTTPServerTransport({
      sessionIdGenerator: undefined, enableJsonResponse: true,
    });
    active.add(mcp);
    const close = (): void => {
      active.delete(mcp);
      void mcp.close().catch((error: unknown) => options.log('http', String(error)));
    };
    res.once('close', close);
    await mcp.connect(transport);
    try {
      await transport.handleRequest(req, res, body);
    } catch (error) {
      close();
      throw error;
    }
  }

  await new Promise<void>((resolve, reject) => {
    server.once('error', reject);
    server.listen(options.port, '127.0.0.1', () => {
      server.off('error', reject);
      resolve();
    });
  });
  const address = server.address();
  if (!address || typeof address === 'string') throw new Error('无法读取 HTTP 监听地址');
  origins.add(`http://127.0.0.1:${address.port}`);
  origins.add(`http://localhost:${address.port}`);
  let stopped: Promise<void> | undefined;
  return {
    port: address.port,
    allowOrigin: (origin) => { origins.add(origin); },
    stop() {
      stopped ??= (async () => {
        const closed = new Promise<void>((resolve, reject) => server.close((error) => error ? reject(error) : resolve()));
        await Promise.allSettled([...active].map((mcp) => mcp.close()));
        server.closeAllConnections();
        await closed;
      })();
      return stopped;
    },
  };
}
