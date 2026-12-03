import { randomBytes } from 'node:crypto';
import { statSync } from 'node:fs';
import { resolve } from 'node:path';
import { parseArgs } from 'node:util';
import type { SavedTunnel } from './tunnel-config.js';

export interface Config {
  port: number;
  cwd: string;
  codexBin: string;
  codexArgs: string[];
  cloudflaredBin: string;
  tunnel: boolean;
  tunnelRetries: number;
  tunnelProtocol?: 'auto' | 'quic' | 'http2';
  tunnelToken?: string;
  publicUrl?: string;
  authToken: string;
  allowedOrigins: string[];
  experimental: boolean;
  eventCapacity: number;
  verbose: boolean;
  logFormat: 'pretty' | 'json';
  authMode: 'oauth' | 'url' | 'bearer';
  oauthClient?: { id: string; secret: string; redirectUris: string[] };
}

export const help = `app-server2mcp：将本机 Codex app-server 暴露为远程 MCP

用法：app-server2mcp [选项]；源码运行：pnpm dev [选项]
  --cwd <目录>                Codex 项目工作目录（默认启动目录）
  --codex-bin <路径或命令>     Codex 可执行文件（默认从 PATH 查找 codex）
  --cloudflared-bin <路径>     cloudflared 可执行文件（默认从 PATH 查找）
  --port <端口>               本地监听端口（默认 3000，地址为 127.0.0.1）
  --auth-mode <oauth|url|bearer> 鉴权模式（默认 oauth）
  --auth-token <token>        本机访问凭据（默认每次随机生成）
  --oauth-client-id <ID>      可选的预注册 OAuth 客户端 ID
  --oauth-client-secret <密钥> 预注册客户端密钥，与 ID、回调配套
  --oauth-redirect-uri <URL>  预注册回调，可重复；使用客户端提供的重定向 URI
  --tunnel-token <token>      本次启动使用的 Cloudflare Tunnel token
  --public-url <HTTPS URL>    固定隧道 origin，不含 /mcp
  --tunnel / --no-tunnel      启用隧道 / 仅启动本地 MCP（默认启用）
  --tunnel-retries <次数>     临时隧道创建遇 429 时立即重试的次数（默认 10，0 关闭）
  --tunnel-protocol <auto|quic|http2> Cloudflare 连接协议（默认由 cloudflared 决定）
  --experimental             启用 Codex 实验协议（默认启用）
  --no-experimental          仅导出稳定协议
  --codex-arg <参数>          传给 app-server 的参数，可重复
  --event-capacity <条数>     保留的事件条数（默认 10000）
  --allowed-origin <origin>   额外允许的 Origin，可重复
  --verbose                  输出详细 Codex/cloudflared 日志（默认只保留警告与错误）
  --log-format <pretty|json>  日志格式（默认 pretty）
  --help                     显示帮助

固定隧道配置命令（保存后无需每次传 token）：
  tunnel configure --token <token> --public-url https://codex.example.com
  tunnel show
  tunnel clear

优先级：启动参数 > 环境变量 > 启动目录 .env > 保存的隧道配置 > 默认值。
APP_SERVER2MCP_CONFIG 可指定隧道配置文件；默认位于用户配置目录。
默认通过 OAuth 授权页输入本机访问凭据授权；启动后复制完整 MCP 入口。
url 模式的完整地址含访问密钥；bearer 模式使用 Authorization 请求头。
`;

function integer(value: string, name: string, min: number, max: number): number {
  const parsed = Number(value);
  if (!/^\d+$/.test(value) || !Number.isSafeInteger(parsed) || parsed < min || parsed > max) {
    throw new Error(`${name} 必须是 ${min}–${max} 的整数`);
  }
  return parsed;
}

function boolean(value: string | undefined, name: string, defaultValue: boolean): boolean {
  if (value === undefined) return defaultValue;
  if (value === 'true') return true;
  if (value === 'false') return false;
  throw new Error(`${name} 必须是 true 或 false`);
}

function origin(value: string): string {
  const url = new URL(value);
  if (!['http:', 'https:'].includes(url.protocol) || url.username || url.password ||
      url.pathname !== '/' || url.search || url.hash) {
    throw new Error('URL 必须是没有路径、查询参数或凭据的 HTTP(S) origin');
  }
  return url.origin;
}

function executable(value: string, name: string): string {
  if (!value.trim()) throw new Error(`${name} 不能为空`);
  // 带路径的可执行文件相对启动目录解析，不随 Codex 工作目录改变。
  return /[/\\]/.test(value) ? resolve(value) : value;
}

export function readConfig(env: NodeJS.ProcessEnv, args: string[], saved?: SavedTunnel): Config {
  const { values } = parseArgs({ args, options: {
    cwd: { type: 'string' }, port: { type: 'string' },
    'codex-bin': { type: 'string' }, 'cloudflared-bin': { type: 'string' },
    'auth-token': { type: 'string' }, 'tunnel-token': { type: 'string' }, 'public-url': { type: 'string' },
    tunnel: { type: 'boolean' }, 'no-tunnel': { type: 'boolean' },
    'tunnel-retries': { type: 'string' },
    'tunnel-protocol': { type: 'string' },
    experimental: { type: 'boolean' }, 'no-experimental': { type: 'boolean' },
    'codex-arg': { type: 'string', multiple: true },
    'event-capacity': { type: 'string' }, 'allowed-origin': { type: 'string', multiple: true },
    verbose: { type: 'boolean' }, 'log-format': { type: 'string' },
    'auth-mode': { type: 'string' }, 'oauth-client-id': { type: 'string' },
    'oauth-client-secret': { type: 'string' }, 'oauth-redirect-uri': { type: 'string', multiple: true },
  } });
  if (values.tunnel && values['no-tunnel']) throw new Error('--tunnel 和 --no-tunnel 不能同时使用');
  if (values.experimental && values['no-experimental']) {
    throw new Error('--experimental 和 --no-experimental 不能同时使用');
  }
  const logFormat = values['log-format'] ?? env.LOG_FORMAT ?? 'pretty';
  if (logFormat !== 'pretty' && logFormat !== 'json') {
    throw new Error('LOG_FORMAT / --log-format 必须是 pretty 或 json');
  }
  const authMode = values['auth-mode'] ?? env.MCP_AUTH_MODE ?? 'oauth';
  if (authMode !== 'oauth' && authMode !== 'url' && authMode !== 'bearer') {
    throw new Error('MCP_AUTH_MODE / --auth-mode 必须是 oauth、url 或 bearer');
  }
  const tunnelProtocol = values['tunnel-protocol'] ?? env.TUNNEL_PROTOCOL;
  if (tunnelProtocol !== undefined && tunnelProtocol !== 'auto' && tunnelProtocol !== 'quic' && tunnelProtocol !== 'http2') {
    throw new Error('TUNNEL_PROTOCOL / --tunnel-protocol 必须是 auto、quic 或 http2');
  }
  const clientId = values['oauth-client-id'] ?? env.OAUTH_CLIENT_ID;
  const clientSecret = values['oauth-client-secret'] ?? env.OAUTH_CLIENT_SECRET;
  const redirectUris = values['oauth-redirect-uri'] ?? env.OAUTH_REDIRECT_URIS?.split(',');
  let oauthClient: Config['oauthClient'];
  if (clientId !== undefined || clientSecret !== undefined || redirectUris !== undefined) {
    if (!clientId?.trim() || !clientSecret?.trim() || !redirectUris?.length) {
      throw new Error('预注册 OAuth 客户端必须同时配置 ID、密钥和至少一个回调 URI');
    }
    oauthClient = { id: clientId, secret: clientSecret, redirectUris: redirectUris.map((uri) => uri.trim()) };
  }
  const cwd = resolve(values.cwd ?? env.CODEX_CWD ?? process.cwd());
  if (!statSync(cwd).isDirectory()) throw new Error('CODEX_CWD 必须是存在的目录');
  const codexArgs: unknown = values['codex-arg'] ?? JSON.parse(env.CODEX_ARGS ?? '[]');
  if (!Array.isArray(codexArgs) || !codexArgs.every((arg) => typeof arg === 'string')) {
    throw new Error('CODEX_ARGS 必须是字符串组成的 JSON 数组');
  }
  if (codexArgs.some((arg) => /^--(?:listen|stdio)(?:=|$)/.test(arg))) {
    throw new Error('app-server2mcp 管理 stdio 传输，CODEX_ARGS 不能覆盖 --listen/--stdio');
  }
  const configuredAuthToken = values['auth-token'] ?? env.MCP_AUTH_TOKEN;
  const authToken = configuredAuthToken ?? randomBytes(32).toString('base64url');
  if (!/^[\x21-\x7e]{32,}$/.test(authToken)) {
    throw new Error('MCP_AUTH_TOKEN 至少需要 32 个无空格 ASCII 字符');
  }
  const configuredUrl = values['public-url'] ?? env.PUBLIC_URL ?? saved?.publicUrl;
  const publicUrl = configuredUrl ? origin(configuredUrl) : undefined;
  if (publicUrl && !publicUrl.startsWith('https://')) throw new Error('PUBLIC_URL 必须使用 HTTPS');
  const tunnelToken = values['tunnel-token'] ?? env.CLOUDFLARE_TUNNEL_TOKEN ?? saved?.token;
  if (tunnelToken !== undefined && (!tunnelToken || /\s/.test(tunnelToken))) {
    throw new Error('CLOUDFLARE_TUNNEL_TOKEN / --tunnel-token 不能为空或包含空白');
  }
  const tunnel = !values['no-tunnel'] && (values.tunnel ?? boolean(env.TUNNEL_ENABLED, 'TUNNEL_ENABLED', true));
  if (tunnel && tunnelToken && !publicUrl) {
    throw new Error('固定隧道必须同时配置 CLOUDFLARE_TUNNEL_TOKEN 和 PUBLIC_URL');
  }
  if (tunnel && publicUrl && !tunnelToken) {
    throw new Error('PUBLIC_URL 仅用于固定隧道，请同时配置 CLOUDFLARE_TUNNEL_TOKEN');
  }
  return {
    port: integer(values.port ?? env.PORT ?? '3000', 'PORT', 1, 65535),
    cwd, codexBin: executable(values['codex-bin'] ?? env.CODEX_BIN ?? 'codex', 'CODEX_BIN'), codexArgs,
    cloudflaredBin: executable(values['cloudflared-bin'] ?? env.CLOUDFLARED_BIN ?? 'cloudflared', 'CLOUDFLARED_BIN'),
    tunnel, tunnelToken, publicUrl, authToken,
    tunnelRetries: integer(values['tunnel-retries'] ?? env.TUNNEL_RETRIES ?? '10', 'TUNNEL_RETRIES', 0, Number.MAX_SAFE_INTEGER),
    tunnelProtocol,
    allowedOrigins: (values['allowed-origin'] ?? (env.ALLOWED_ORIGINS ?? '').split(',').filter(Boolean))
      .map((value) => origin(value.trim())),
    experimental: !values['no-experimental'] && (values.experimental ?? boolean(env.CODEX_EXPERIMENTAL, 'CODEX_EXPERIMENTAL', true)),
    eventCapacity: integer(values['event-capacity'] ?? env.EVENT_CAPACITY ?? '10000', 'EVENT_CAPACITY', 1, 1000000),
    verbose: values.verbose ?? boolean(env.LOG_VERBOSE, 'LOG_VERBOSE', false),
    logFormat,
    authMode, oauthClient,
  };
}
