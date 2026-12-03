import { createHash, randomBytes, timingSafeEqual } from 'node:crypto';
import express, { type RequestHandler, type Response } from 'express';
import { MemoryStore, rateLimit } from 'express-rate-limit';
import {
  InvalidClientMetadataError, InvalidGrantError, InvalidRequestError, InvalidScopeError,
  InvalidTargetError, InvalidTokenError, TemporarilyUnavailableError,
} from '@modelcontextprotocol/sdk/server/auth/errors.js';
import type { AuthorizationParams, OAuthServerProvider } from '@modelcontextprotocol/sdk/server/auth/provider.js';
import { createOAuthMetadata, mcpAuthMetadataRouter, mcpAuthRouter } from '@modelcontextprotocol/sdk/server/auth/router.js';
import type { AuthInfo } from '@modelcontextprotocol/sdk/server/auth/types.js';
import type { OAuthClientInformationFull, OAuthTokens } from '@modelcontextprotocol/sdk/shared/auth.js';
import type { Log } from './types.js';

interface OAuthOptions {
  issuerUrl: URL;
  ownerToken: string;
  log: Log;
  client?: { id: string; secret: string; redirectUris: string[] };
}

interface Authorization extends AuthorizationParams {
  clientId: string;
  scopes: string[];
  expiresAt: number;
}

interface Consent extends Authorization {
  cookieHash: Buffer;
  attempts: number;
}

interface AuthorizationCode extends Authorization {
  grantId?: string;
}

interface Grant {
  clientId: string;
  scopes: string[];
  expiresAt: number;
}

interface Token {
  kind: 'access' | 'refresh';
  grantId: string;
  expiresAt: number;
  used?: boolean;
}

const CONSENT_SECONDS = 300;
const CODE_SECONDS = 120;
const ACCESS_SECONDS = 900;
const REFRESH_SECONDS = 7 * 24 * 60 * 60;
const CLIENT_SECONDS = 30 * 24 * 60 * 60;
const LOOPBACK_HOSTS = new Set(['localhost', '127.0.0.1', '[::1]']);
const CONTENT_SECURITY_POLICY = "default-src 'none'; style-src 'unsafe-inline'; base-uri 'none'; frame-ancestors 'none'";

function now(): number { return Math.floor(Date.now() / 1000); }
function randomToken(): string { return randomBytes(32).toString('base64url'); }
function digest(value: string): Buffer { return createHash('sha256').update(value).digest(); }
function tokenKey(value: string): string { return digest(value).toString('hex'); }
function escapeHtml(value: string): string {
  return value.replace(/[&<>"']/g, (character) => ({
    '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;',
  })[character]!);
}

function validateRedirect(value: string): void {
  let url: URL;
  try { url = new URL(value); } catch { throw new InvalidClientMetadataError('回调地址必须是有效 URL'); }
  if (value.length > 2048 || url.username || url.password || url.hash
    || (url.protocol !== 'https:' && !(url.protocol === 'http:' && LOOPBACK_HOSTS.has(url.hostname)))) {
    throw new InvalidClientMetadataError('回调地址只允许 HTTPS 或本机 HTTP，且不能包含用户信息或 fragment');
  }
}

function allowCallback(res: Response, issuerOrigin: string, redirectUri: string): void {
  // opaque origin 不匹配 'self'，因此显式允许本服务和已校验的回调 origin。
  res.set('Content-Security-Policy', `${CONTENT_SECURITY_POLICY}; form-action 'self' ${issuerOrigin} ${new URL(redirectUri).origin}`);
}

function consentPage(client: OAuthClientInformationFull, consent: Consent, nonce: string): string {
  return `<!doctype html><html lang="zh-CN"><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1">
<title>授权本机 Codex</title><style>body{font:16px system-ui;line-height:1.6;max-width:38rem;margin:8vh auto;padding:1.5rem;color:#17231d;background:#f4f7f5}main{background:white;padding:2rem;border:1px solid #d3dfd7;border-radius:1rem}h1{line-height:1.25}code{overflow-wrap:anywhere}input{box-sizing:border-box;width:100%;padding:.8rem;margin:.5rem 0 1rem;font:inherit}button{font:inherit;padding:.7rem 1.1rem;margin-right:.5rem;cursor:pointer}button[value=allow]{color:white;background:#175c37;border:1px solid #175c37}small{color:#526158}</style>
<main><h1>授权本机 Codex</h1><p><strong>${escapeHtml(client.client_name ?? client.client_id)}</strong> 请求连接你的本机开发环境。</p>
<p>回调域名：<strong>${escapeHtml(new URL(consent.redirectUri).host)}</strong><br><small>${escapeHtml(consent.redirectUri)}</small></p>
<p>允许后，该客户端可通过 Codex 读取和修改本机项目文件、执行命令并管理开发会话；具体操作仍受本机 Codex 的权限与审批设置约束。</p>
<form action="/consent" method="post"><input type="hidden" name="nonce" value="${nonce}">
<label for="owner-token">输入启动终端显示的 OAuth 授权凭据</label><input id="owner-token" name="owner_token" type="password" autocomplete="off" required>
<button name="decision" value="allow">允许连接</button><button name="decision" value="deny" formnovalidate>拒绝</button></form>
<p><small>仅在确认客户端身份与回调域名后授权。授权凭据不会发送给客户端；服务重启后需要重新授权。</small></p></main></html>`;
}

export function createOAuth(options: OAuthOptions): {
  handler: RequestHandler;
  verifyAccessToken(token: string): Promise<AuthInfo>;
  stop(): void;
} {
  const issuer = new URL(options.issuerUrl.href);
  if (issuer.username || issuer.password || issuer.search || issuer.hash || issuer.pathname !== '/'
    || (issuer.protocol !== 'https:' && !(issuer.protocol === 'http:' && LOOPBACK_HOSTS.has(issuer.hostname)))) {
    throw new Error('OAuth issuer 必须是 HTTPS 根地址或本机 HTTP 根地址');
  }
  const resource = new URL('/mcp', issuer);
  const ownerHash = digest(options.ownerToken);
  const secureCookie = issuer.protocol === 'https:';
  const cookieName = `${secureCookie ? '__Host-' : ''}app-server2mcp-consent`;
  const cookieOptions = { httpOnly: true, secure: secureCookie, sameSite: 'strict' as const, path: '/' };
  // OAuth 是冷路径；随机字符串键需要点查，容量和有效期共同限制公网请求占用的内存。
  const clients = new Map<string, { info: OAuthClientInformationFull; expiresAt: number }>();
  const consents = new Map<string, Consent>();
  const codes = new Map<string, AuthorizationCode>();
  const grants = new Map<string, Grant>();
  const tokens = new Map<string, Token>();
  const rateLimitStores: MemoryStore[] = [];

  function prune(): void {
    const time = now();
    for (const [key, value] of clients) if (value.expiresAt <= time) clients.delete(key);
    for (const [key, value] of consents) if (value.expiresAt <= time) consents.delete(key);
    for (const [key, value] of codes) if (value.expiresAt <= time) codes.delete(key);
    for (const [key, value] of grants) if (value.expiresAt <= time) grants.delete(key);
    for (const [key, value] of tokens) {
      if (value.expiresAt <= time || !grants.has(value.grantId)) tokens.delete(key);
    }
  }

  function capacity(size: number, limit: number): void {
    if (size >= limit) throw new TemporarilyUnavailableError('OAuth 请求数量已达上限，请稍后重试');
  }

  function validateResource(value: URL | undefined): void {
    if (value?.href !== resource.href) throw new InvalidTargetError('resource 必须是本服务的完整 MCP 地址');
  }

  function validateScopes(scopes: string[] | undefined): string[] {
    if (scopes?.some((scope) => scope !== 'mcp')) throw new InvalidScopeError('仅支持 mcp scope');
    return ['mcp'];
  }

  function storeClient(info: OAuthClientInformationFull, expiresAt: number): OAuthClientInformationFull {
    if (!info.redirect_uris.length || info.redirect_uris.length > 10) {
      throw new InvalidClientMetadataError('必须注册 1 至 10 个回调地址');
    }
    info.redirect_uris.forEach(validateRedirect);
    const method = info.token_endpoint_auth_method ?? 'client_secret_post';
    if (method !== 'none' && method !== 'client_secret_post') {
      throw new InvalidClientMetadataError('仅支持 none 或 client_secret_post 客户端认证');
    }
    if ((info.client_name?.length ?? 0) > 256
      || info.grant_types?.some((grant) => grant !== 'authorization_code' && grant !== 'refresh_token')
      || (info.grant_types && !info.grant_types.includes('authorization_code'))
      || info.response_types?.some((response) => response !== 'code')
      || (info.response_types && !info.response_types.includes('code'))
      || (info.scope !== undefined && info.scope !== 'mcp')) {
      throw new InvalidClientMetadataError('客户端元数据不符合授权码流程或 mcp scope 要求');
    }
    prune();
    capacity(clients.size, 256);
    const client: OAuthClientInformationFull = {
      client_id: info.client_id, client_id_issued_at: info.client_id_issued_at,
      client_secret: info.client_secret, client_secret_expires_at: info.client_secret_expires_at,
      client_name: info.client_name, redirect_uris: info.redirect_uris,
      token_endpoint_auth_method: method, grant_types: ['authorization_code', 'refresh_token'],
      response_types: ['code'], scope: 'mcp',
    };
    clients.set(client.client_id, { info: client, expiresAt });
    return client;
  }

  if (options.client) {
    storeClient({
      client_id: options.client.id, client_secret: options.client.secret,
      client_name: '预注册客户端', redirect_uris: options.client.redirectUris,
      token_endpoint_auth_method: 'client_secret_post', client_secret_expires_at: 0,
    }, Infinity);
  }

  function revokeGrant(grantId: string): void {
    grants.delete(grantId);
    for (const [key, token] of tokens) if (token.grantId === grantId) tokens.delete(key);
  }

  function getCode(clientId: string, value: string): AuthorizationCode {
    const code = codes.get(tokenKey(value));
    if (!code || code.expiresAt <= now() || code.clientId !== clientId) throw new InvalidGrantError('授权码无效或已过期');
    if (code.grantId) {
      revokeGrant(code.grantId);
      throw new InvalidGrantError('授权码已使用，该次授权已撤销');
    }
    return code;
  }

  function issueTokens(grantId: string, grant: Grant): OAuthTokens {
    const accessToken = randomToken();
    const refreshToken = randomToken();
    const accessExpiry = Math.min(now() + ACCESS_SECONDS, grant.expiresAt);
    tokens.set(tokenKey(accessToken), { kind: 'access', grantId, expiresAt: accessExpiry });
    tokens.set(tokenKey(refreshToken), { kind: 'refresh', grantId, expiresAt: grant.expiresAt });
    return {
      access_token: accessToken, refresh_token: refreshToken,
      token_type: 'Bearer', expires_in: accessExpiry - now(), scope: grant.scopes.join(' '),
    };
  }

  function tokenCapacity(): void {
    prune();
    capacity(tokens.size + 1, 4096);
  }

  function redirect(res: Response, authorization: Authorization, result: { code: string } | { error: string }): void {
    const callback = new URL(authorization.redirectUri);
    for (const [key, value] of Object.entries(result)) callback.searchParams.set(key, value);
    if (authorization.state !== undefined) callback.searchParams.set('state', authorization.state);
    callback.searchParams.set('iss', issuer.href);
    allowCallback(res, issuer.origin, authorization.redirectUri);
    res.redirect(303, callback.href);
  }

  const provider: OAuthServerProvider = {
    clientsStore: {
      getClient(clientId) {
        const client = clients.get(clientId);
        return client && client.expiresAt > now() ? client.info : undefined;
      },
      registerClient(info) {
        return storeClient({ ...info, client_id: randomToken(), client_id_issued_at: now() }, now() + CLIENT_SECONDS);
      },
    },
    async authorize(client, params, res) {
      validateResource(params.resource);
      const scopes = validateScopes(params.scopes);
      if (!/^[A-Za-z0-9_-]{43}$/.test(params.codeChallenge)) throw new InvalidRequestError('需要有效的 S256 code_challenge');
      validateRedirect(params.redirectUri);
      prune();
      capacity(consents.size, 128);
      const nonce = randomToken();
      const cookie = randomToken();
      const consent: Consent = {
        ...params, scopes, clientId: client.client_id, cookieHash: digest(cookie),
        expiresAt: now() + CONSENT_SECONDS, attempts: 0,
      };
      consents.set(nonce, consent);
      res.cookie(cookieName, cookie, { ...cookieOptions, maxAge: CONSENT_SECONDS * 1000 });
      allowCallback(res, issuer.origin, params.redirectUri);
      res.type('html').send(consentPage(client, consent, nonce));
    },
    async challengeForAuthorizationCode(client, value) {
      return getCode(client.client_id, value).codeChallenge;
    },
    async exchangeAuthorizationCode(client, value, _verifier, redirectUri, target) {
      const code = getCode(client.client_id, value);
      validateResource(target);
      if (redirectUri !== undefined && redirectUri !== code.redirectUri) throw new InvalidGrantError('回调地址与授权请求不一致');
      tokenCapacity();
      capacity(grants.size, 128);
      const grantId = randomToken();
      const grant: Grant = { clientId: code.clientId, scopes: code.scopes, expiresAt: now() + REFRESH_SECONDS };
      grants.set(grantId, grant);
      code.grantId = grantId;
      return issueTokens(grantId, grant);
    },
    async exchangeRefreshToken(client, value, scopes, target) {
      const token = tokens.get(tokenKey(value));
      const grant = token && grants.get(token.grantId);
      if (!token || token.kind !== 'refresh' || !grant || grant.clientId !== client.client_id
        || token.expiresAt <= now() || grant.expiresAt <= now()) throw new InvalidGrantError('刷新令牌无效或已过期');
      if (token.used) {
        revokeGrant(token.grantId);
        throw new InvalidGrantError('刷新令牌已使用，该次授权已撤销');
      }
      validateResource(target);
      validateScopes(scopes);
      tokenCapacity();
      // 保留已使用令牌直到该授权过期，检测重放后撤销整个授权族。
      token.used = true;
      return issueTokens(token.grantId, grant);
    },
    async verifyAccessToken(value) {
      const token = tokens.get(tokenKey(value));
      const grant = token && grants.get(token.grantId);
      if (!token || token.kind !== 'access' || !grant || token.expiresAt <= now() || grant.expiresAt <= now()) {
        throw new InvalidTokenError('访问令牌无效或已过期');
      }
      return { token: value, clientId: grant.clientId, scopes: grant.scopes, expiresAt: token.expiresAt, resource };
    },
    async revokeToken(client, request) {
      const token = tokens.get(tokenKey(request.token));
      if (token && grants.get(token.grantId)?.clientId === client.client_id) revokeGrant(token.grantId);
    },
  };

  const handler = express.Router();
  handler.use((_req, res, next) => {
    res.set({
      'Cache-Control': 'no-store', 'Referrer-Policy': 'no-referrer', 'X-Content-Type-Options': 'nosniff',
      'Content-Security-Policy': `${CONTENT_SECURITY_POLICY}; form-action 'self'`,
    });
    next();
  });
  // cloudflared 共用本机来源地址；不信任可伪造的转发请求头，按整个服务限速。
  function rateLimitOptions(): { keyGenerator: () => string; store: MemoryStore } {
    const store = new MemoryStore();
    rateLimitStores.push(store);
    return { keyGenerator: () => 'server', store };
  }
  handler.post('/consent', rateLimit({
    ...rateLimitOptions(), windowMs: 15 * 60 * 1000, limit: 60,
    standardHeaders: true, legacyHeaders: false, message: { error: 'too_many_requests' },
  }), express.urlencoded({ extended: false, limit: '4kb' }), (req, res) => {
    const nonce = typeof req.body?.nonce === 'string' ? req.body.nonce : '';
    const consent = consents.get(nonce);
    const cookie = req.headers.cookie?.split(';').map((value) => value.trim())
      .find((value) => value.startsWith(`${cookieName}=`))?.slice(cookieName.length + 1) ?? '';
    if (!consent || consent.expiresAt <= now() || !timingSafeEqual(consent.cookieHash, digest(cookie))) {
      res.status(403).send('授权请求已过期或会话不匹配，请从客户端重新发起授权');
      return;
    }
    // 某些浏览器会为授权表单发送 Origin: null；随机 nonce 和同站会话 cookie 仍绑定原授权页。
    if (req.headers.origin !== issuer.origin && req.headers.origin !== 'null') {
      res.status(403).send('授权来源不匹配，请从客户端重新发起授权');
      return;
    }
    if (req.body.decision === 'deny') {
      consents.delete(nonce);
      res.clearCookie(cookieName, cookieOptions);
      redirect(res, consent, { error: 'access_denied' });
      return;
    }
    if (req.body.decision !== 'allow') {
      res.status(400).send('请选择允许或拒绝');
      return;
    }
    const provided = typeof req.body.owner_token === 'string' ? req.body.owner_token : '';
    if (!timingSafeEqual(ownerHash, digest(provided))) {
      consent.attempts += 1;
      if (consent.attempts >= 5) consents.delete(nonce);
      res.status(403).send('授权凭据无效，请返回后重试或从客户端重新发起授权');
      return;
    }
    prune();
    if (codes.size >= 128) {
      res.status(503).send('待兑换授权码已达上限，请稍后重试');
      return;
    }
    consents.delete(nonce);
    res.clearCookie(cookieName, cookieOptions);
    const code = randomToken();
    codes.set(tokenKey(code), {
      clientId: consent.clientId, scopes: consent.scopes, state: consent.state,
      redirectUri: consent.redirectUri, codeChallenge: consent.codeChallenge,
      resource: consent.resource, expiresAt: now() + CODE_SECONDS,
    });
    options.log('oauth', '本机用户已批准一次客户端授权');
    redirect(res, consent, { code });
  });
  handler.post('/token', express.urlencoded({ extended: false, limit: '4kb' }), (req, res, next) => {
    if (req.body?.grant_type === 'authorization_code'
      && (typeof req.body.code_verifier !== 'string' || !/^[A-Za-z0-9._~-]{43,128}$/.test(req.body.code_verifier))) {
      res.status(400).json(new InvalidRequestError('code_verifier 必须符合 PKCE 的 43 至 128 字符要求').toResponseObject());
      return;
    }
    next();
  });
  const metadataOptions = { provider, issuerUrl: issuer, scopesSupported: ['mcp'] };
  handler.get('/.well-known/oauth-protected-resource', (_req, res) => {
    res.set('Access-Control-Allow-Origin', '*').json({
      resource: resource.href, authorization_servers: [issuer.href], scopes_supported: ['mcp'],
      resource_name: 'app-server2mcp',
    });
  });
  handler.use(mcpAuthMetadataRouter({
    oauthMetadata: {
      ...createOAuthMetadata(metadataOptions),
      revocation_endpoint_auth_methods_supported: ['client_secret_post', 'none'],
    },
    resourceServerUrl: resource, scopesSupported: ['mcp'], resourceName: 'app-server2mcp',
  }));
  handler.use(mcpAuthRouter({
    ...metadataOptions, resourceServerUrl: resource,
    authorizationOptions: { rateLimit: rateLimitOptions() }, tokenOptions: { rateLimit: rateLimitOptions() },
    clientRegistrationOptions: { rateLimit: rateLimitOptions() }, revocationOptions: { rateLimit: rateLimitOptions() },
  }));
  const cleanup = setInterval(prune, 60_000);
  cleanup.unref();
  return {
    handler, verifyAccessToken: provider.verifyAccessToken.bind(provider),
    stop() {
      clearInterval(cleanup);
      for (const store of rateLimitStores) store.shutdown();
      clients.clear(); consents.clear(); codes.clear(); grants.clear(); tokens.clear();
    },
  };
}
