import { createHash, timingSafeEqual } from 'node:crypto';
import { createServer, type IncomingMessage, type ServerResponse } from 'node:http';
import express, { type ErrorRequestHandler } from 'express';
import { StreamableHTTPServerTransport } from '@modelcontextprotocol/sdk/server/streamableHttp.js';
import type { Server } from '@modelcontextprotocol/sdk/server/index.js';
import type { AuthInfo } from '@modelcontextprotocol/sdk/server/auth/types.js';
import type { McpTools } from './mcp.js';
import { createOAuth } from './oauth.js';
import type { Log } from './types.js';

interface HttpOptions {
  port: number;
  token: string;
  authMode: 'oauth' | 'url' | 'bearer';
  oauthClient?: { id: string; secret: string; redirectUris: string[] };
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
  setPublicUrl(origin: string): void;
  stop(): Promise<void>;
}> {
  const digest = createHash('sha256').update(options.token).digest();
  const origins = new Set(options.allowedOrigins);
  const active = new Set<Server>();
  const app = express();
  app.disable('x-powered-by');
  let issuerUrl: URL;
  let oauth: ReturnType<typeof createOAuth> | undefined;
  const server = createServer({ requestTimeout: 30000, headersTimeout: 10000 }, app);
  app.use((req, res, next) => {
    res.setHeader('cache-control', 'no-store');
    if (oauth) oauth.handler(req, res, next);
    else next();
  });
  app.use((req, res) => {
    void handle(req, res).catch((error: unknown) => {
      logFailure(error, req);
      if (!res.headersSent) reply(res, 500, 'MCP 请求处理失败');
      else res.destroy();
    });
  });
  const handleError: ErrorRequestHandler = (error: unknown, req, res, _next) => {
    const parseError = error as { type?: string } | null;
    const statuses: Record<string, number> = {
      'entity.parse.failed': 400, 'request.aborted': 400, 'request.size.invalid': 400,
      'entity.too.large': 413, 'parameters.too.many': 413,
      'charset.unsupported': 415, 'encoding.unsupported': 415,
    };
    const status = parseError?.type && Object.hasOwn(statuses, parseError.type) ? statuses[parseError.type] : undefined;
    if (status) {
      // 表单和 JSON 解析异常可能携带原始凭据，只返回固定错误说明。
      if (!res.headersSent) reply(res, status, 'OAuth 请求体格式无效或超过大小限制');
      else res.destroy();
      return;
    }
    logFailure(error, req);
    if (!res.headersSent) reply(res, 500, 'HTTP 请求处理失败');
    else res.destroy();
  };
  app.use(handleError);

  function logFailure(error: unknown, req: IncomingMessage): void {
    let message = error instanceof Error ? error.message : String(error);
    const secrets = [options.token, encodeURIComponent(options.token), req.url ?? ''];
    for (const secret of secrets) if (secret) message = message.replaceAll(secret, '[已隐藏]');
    // 第三方错误可能包含解码后的错误 URL 凭据，URL 模式不记录这些错误详情。
    options.log('http', options.authMode === 'url' ? 'MCP 请求处理失败（URL 凭据已隐藏）' : message);
  }

  function rejectAuth(res: ServerResponse): void {
    if (options.authMode === 'oauth') {
      res.setHeader('www-authenticate', `Bearer resource_metadata="${new URL('/.well-known/oauth-protected-resource/mcp', issuerUrl).href}"`);
      return reply(res, 401, '需要有效的 OAuth access token');
    }
    if (options.authMode === 'bearer') {
      res.setHeader('www-authenticate', 'Bearer realm="app-server2mcp"');
      return reply(res, 401, '需要有效的 Bearer token');
    }
    return reply(res, 401, '需要包含有效凭据的 MCP URL');
  }

  async function handle(req: IncomingMessage, res: ServerResponse): Promise<void> {
    const origin = req.headers.origin;
    if (origin && !origins.has(origin)) return reply(res, 403, '不允许此 Origin');
    let url: URL;
    try { url = new URL(req.url ?? '/', issuerUrl); }
    catch { return reply(res, 400, '请求 URL 无法解析'); }
    let auth: AuthInfo | undefined;
    if (options.authMode === 'url') {
      const segment = url.pathname.startsWith('/mcp/') ? url.pathname.slice('/mcp/'.length) : '';
      let credential = '';
      try { if (segment && !segment.includes('/')) credential = decodeURIComponent(segment); }
      catch { return rejectAuth(res); }
      const provided = createHash('sha256').update(credential).digest();
      if (!timingSafeEqual(digest, provided)) return rejectAuth(res);
    } else {
      const credential = req.headers.authorization?.match(/^Bearer (.+)$/i)?.[1];
      if (!credential) return rejectAuth(res);
      if (options.authMode === 'oauth') {
        if (!oauth) return rejectAuth(res);
        try { auth = await oauth.verifyAccessToken(credential); }
        catch { return rejectAuth(res); }
        if (auth.resource?.href !== new URL('/mcp', issuerUrl).href
          || auth.expiresAt === undefined || auth.expiresAt <= Date.now() / 1000 || !auth.scopes.includes('mcp')) {
          return rejectAuth(res);
        }
      } else {
        const provided = createHash('sha256').update(credential).digest();
        if (!timingSafeEqual(digest, provided)) return rejectAuth(res);
      }
      if (url.pathname !== '/mcp') return reply(res, 404, '端点不存在，请使用 /mcp');
    }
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
      if (!active.delete(mcp)) return;
      void mcp.close().catch((error: unknown) => logFailure(error, req));
    };
    res.once('close', close);
    try {
      await mcp.connect(transport);
      await transport.handleRequest(Object.assign(req, { auth }), res, body);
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
  const setPublicUrl = (origin: string): void => {
    issuerUrl = new URL(origin);
    if (options.authMode === 'oauth') {
      oauth?.stop();
      oauth = createOAuth({ issuerUrl, ownerToken: options.token, log: options.log, client: options.oauthClient });
    }
  };
  try { setPublicUrl(`http://127.0.0.1:${address.port}`); }
  catch (error) {
    server.close();
    server.closeAllConnections();
    throw error;
  }
  origins.add(`http://127.0.0.1:${address.port}`);
  origins.add(`http://localhost:${address.port}`);
  let stopped: Promise<void> | undefined;
  return {
    port: address.port,
    allowOrigin: (origin) => { origins.add(origin); },
    setPublicUrl,
    stop() {
      stopped ??= (async () => {
        oauth?.stop();
        const closed = new Promise<void>((resolve, reject) => server.close((error) => error ? reject(error) : resolve()));
        await Promise.allSettled([...active].map((mcp) => mcp.close()));
        server.closeAllConnections();
        await closed;
      })();
      return stopped;
    },
  };
}
