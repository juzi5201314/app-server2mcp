import assert from 'node:assert/strict';
import { createHash, randomBytes } from 'node:crypto';
import { createServer } from 'node:http';
import test, { type TestContext } from 'node:test';
import express from 'express';
import type { OAuthTokens } from '@modelcontextprotocol/sdk/shared/auth.js';
import { createOAuth } from '../src/oauth.js';

const ownerToken = 'test-owner-token-with-more-than-thirty-two-characters';
const issuerUrl = new URL('https://oauth.example');
const resource = new URL('/mcp', issuerUrl).href;
const redirectUri = 'https://client.example/oauth/callback';
const configuredClient = { id: 'configured-client', secret: 'configured-secret', redirectUris: [redirectUri] };

async function fixture(t: TestContext) {
  const oauth = createOAuth({ issuerUrl, ownerToken, log: () => {}, client: configuredClient });
  const app = express();
  app.use(oauth.handler);
  const server = createServer(app);
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  const address = server.address();
  assert.ok(address && typeof address === 'object');
  const url = `http://127.0.0.1:${address.port}`;
  t.after(async () => {
    oauth.stop();
    server.closeAllConnections();
    await new Promise<void>((resolve, reject) => server.close((error) => error ? reject(error) : resolve()));
  });

  async function register(overrides: Record<string, unknown> = {}) {
    return fetch(`${url}/register`, {
      method: 'POST', headers: { 'content-type': 'application/json' },
      body: JSON.stringify({
        redirect_uris: [redirectUri], token_endpoint_auth_method: 'none',
        client_name: '测试客户端', ...overrides,
      }),
    });
  }

  async function client(): Promise<string> {
    const response = await register();
    assert.equal(response.status, 201);
    const body = await response.json() as { client_id: string; client_secret?: string };
    assert.equal(body.client_secret, undefined);
    return body.client_id;
  }

  function post(path: string, body: Record<string, string>, headers: Record<string, string> = {}) {
    return fetch(`${url}${path}`, {
      method: 'POST', redirect: 'manual', headers, body: new URLSearchParams(body),
    });
  }

  async function authorize(clientId: string, overrides: Record<string, string> = {}) {
    const verifier = randomBytes(32).toString('base64url');
    const params = new URLSearchParams({
      client_id: clientId, redirect_uri: redirectUri, response_type: 'code', state: 'client-state',
      code_challenge_method: 'S256', code_challenge: createHash('sha256').update(verifier).digest('base64url'),
      resource, ...overrides,
    });
    const response = await fetch(`${url}/authorize?${params}`, { redirect: 'manual' });
    const html = await response.text();
    const nonce = html.match(/name="nonce" value="([^"]+)"/)?.[1] ?? '';
    const cookie = response.headers.get('set-cookie')?.split(';')[0] ?? '';
    return { verifier, response, html, nonce, cookie };
  }

  async function approve(clientId: string, secret?: string, overrides: Record<string, string> = {}) {
    const authorization = await authorize(clientId, overrides);
    assert.equal(authorization.response.status, 200);
    const response = await post('/consent', {
      nonce: authorization.nonce, owner_token: ownerToken, decision: 'allow',
    }, { origin: issuerUrl.origin, cookie: authorization.cookie });
    assert.equal(response.status, 303);
    const location = new URL(response.headers.get('location')!);
    assert.equal(location.origin, new URL(redirectUri).origin);
    assert.equal(location.searchParams.get('state'), 'client-state');
    assert.equal(location.searchParams.get('iss'), issuerUrl.href);
    const code = location.searchParams.get('code');
    assert.ok(code);
    const body = {
      client_id: clientId, grant_type: 'authorization_code', code,
      code_verifier: authorization.verifier, redirect_uri: redirectUri, resource,
      ...(secret ? { client_secret: secret } : {}),
    };
    return { body, authorization };
  }

  async function login(clientId: string, secret?: string) {
    const { body } = await approve(clientId, secret);
    const response = await post('/token', body);
    assert.equal(response.status, 200);
    const tokens = await response.json() as OAuthTokens;
    assert.ok(tokens.access_token);
    assert.ok(tokens.refresh_token);
    return tokens;
  }
  return { oauth, url, register, client, post, authorize, approve, login };
}

test('OAuth 发布与固定 issuer 一致的发现文档，DCR 只注册身份而不授予本机访问', async (t) => {
  const { url, oauth, client, authorize } = await fixture(t);
  for (const path of ['/.well-known/oauth-protected-resource', '/.well-known/oauth-protected-resource/mcp']) {
    const response = await fetch(`${url}${path}`);
    assert.equal(response.status, 200);
    assert.equal(response.headers.get('cache-control'), 'no-store');
    const metadata = await response.json() as { resource: string; authorization_servers: string[]; scopes_supported: string[] };
    assert.equal(metadata.resource, resource);
    assert.deepEqual(metadata.authorization_servers, [issuerUrl.href]);
    assert.deepEqual(metadata.scopes_supported, ['mcp']);
  }
  const metadata = await (await fetch(`${url}/.well-known/oauth-authorization-server`)).json() as Record<string, unknown>;
  assert.equal(metadata.issuer, issuerUrl.href);
  assert.equal(metadata.authorization_endpoint, new URL('/authorize', issuerUrl).href);
  assert.deepEqual(metadata.code_challenge_methods_supported, ['S256']);
  assert.deepEqual(metadata.token_endpoint_auth_methods_supported, ['client_secret_post', 'none']);
  await assert.rejects(oauth.verifyAccessToken(ownerToken));
  const clientId = await client();
  await assert.rejects(oauth.verifyAccessToken(clientId));
  const authorization = await authorize(clientId);
  assert.equal(authorization.response.status, 200);
  assert.equal(authorization.response.headers.get('location'), null);
  assert.match(authorization.response.headers.get('set-cookie')!, /HttpOnly/);
  assert.match(authorization.response.headers.get('set-cookie')!, /Secure/);
  assert.match(authorization.response.headers.get('set-cookie')!, /SameSite=Strict/);
  assert.match(authorization.response.headers.get('content-security-policy')!, /frame-ancestors 'none'/);
  assert.equal(authorization.response.headers.get('referrer-policy'), 'no-referrer');
  assert.match(authorization.html, /client\.example/);
  assert.ok(!authorization.html.includes(ownerToken));
});

test('OAuth 同意必须同时匹配 owner 凭据、会话 cookie、随机事务与 Origin，事务只能使用一次', async (t) => {
  const { client, authorize, post } = await fixture(t);
  const authorization = await authorize(await client());
  const body = { nonce: authorization.nonce, owner_token: ownerToken, decision: 'allow' };
  const headers = { origin: issuerUrl.origin, cookie: authorization.cookie };
  for (const [requestBody, requestHeaders] of [
    [{ ...body, owner_token: 'wrong-owner-token' }, headers],
    [body, { ...headers, origin: 'https://attacker.example' }],
    [body, { ...headers, cookie: 'app-server2mcp-consent=incorrect' }],
    [{ ...body, nonce: 'incorrect' }, headers],
    [body, { cookie: authorization.cookie }],
  ] as Array<[Record<string, string>, Record<string, string>]>) {
    const response = await post('/consent', requestBody, requestHeaders);
    assert.equal(response.status, 403);
    assert.equal(response.headers.get('location'), null);
    await response.arrayBuffer();
  }
  const accepted = await post('/consent', body, headers);
  assert.equal(accepted.status, 303);
  await accepted.arrayBuffer();
  const replay = await post('/consent', body, headers);
  assert.equal(replay.status, 403);
  await replay.arrayBuffer();
});

test('OAuth 接受 Origin 为 null 的同意表单，但仍要求匹配随机事务与会话 cookie', async (t) => {
  const { client, authorize, post } = await fixture(t);
  const authorization = await authorize(await client());
  const authorizationPolicy = authorization.response.headers.get('content-security-policy')!;
  assert.match(authorizationPolicy, /default-src 'none'/);
  assert.doesNotMatch(authorizationPolicy, /(?:^|;)\s*form-action\b/);
  assert.match(authorization.html, /<form action="\/consent" method="post">/);
  const body = { nonce: authorization.nonce, owner_token: ownerToken, decision: 'allow' };
  for (const [requestBody, cookie] of [
    [{ ...body, owner_token: 'wrong-owner-token' }, authorization.cookie],
    [{ ...body, nonce: 'incorrect' }, authorization.cookie],
    [body, 'app-server2mcp-consent=incorrect'],
  ] as Array<[Record<string, string>, string]>) {
    const rejected = await post('/consent', requestBody, { origin: 'null', cookie });
    assert.equal(rejected.status, 403);
    await rejected.arrayBuffer();
  }
  const response = await post('/consent', body, { origin: 'null', cookie: authorization.cookie });
  assert.equal(response.status, 303);
  assert.doesNotMatch(response.headers.get('content-security-policy')!, /(?:^|;)\s*form-action\b/);
  assert.ok(new URL(response.headers.get('location')!).searchParams.has('code'));
});

test('OAuth 拒绝授权只返回 access_denied，并保留客户端 state', async (t) => {
  const { client, authorize, post } = await fixture(t);
  const authorization = await authorize(await client());
  const response = await post('/consent', { nonce: authorization.nonce, decision: 'deny' }, {
    origin: issuerUrl.origin, cookie: authorization.cookie,
  });
  assert.equal(response.status, 303);
  const location = new URL(response.headers.get('location')!);
  assert.equal(location.searchParams.get('error'), 'access_denied');
  assert.equal(location.searchParams.get('state'), 'client-state');
  assert.equal(location.searchParams.get('code'), null);
});

test('OAuth 授权码绑定 PKCE、client、resource 与 callback，重放会撤销已签发令牌', async (t) => {
  const { oauth, client, approve, post } = await fixture(t);
  const clientId = await client();
  const otherClientId = await client();
  const { body } = await approve(clientId);
  for (const override of [
    { code_verifier: randomBytes(32).toString('base64url') },
    { client_id: otherClientId },
    { resource: 'https://other.example/mcp' },
    { redirect_uri: 'https://attacker.example/callback' },
  ]) {
    const response = await post('/token', { ...body, ...override });
    assert.equal(response.status, 400);
    await response.arrayBuffer();
  }
  const response = await post('/token', body);
  assert.equal(response.status, 200);
  const tokens = await response.json() as OAuthTokens;
  const auth = await oauth.verifyAccessToken(tokens.access_token);
  assert.equal(auth.clientId, clientId);
  assert.equal(auth.resource?.href, resource);
  assert.deepEqual(auth.scopes, ['mcp']);
  assert.ok(auth.expiresAt! > Date.now() / 1000);
  await assert.rejects(oauth.verifyAccessToken(tokens.refresh_token!));
  const replay = await post('/token', body);
  assert.equal(replay.status, 400);
  await replay.arrayBuffer();
  await assert.rejects(oauth.verifyAccessToken(tokens.access_token));
  const weak = await approve(clientId, undefined, {
    code_challenge: createHash('sha256').update('a').digest('base64url'),
  });
  const weakVerifier = await post('/token', { ...weak.body, code_verifier: 'a' });
  assert.equal(weakVerifier.status, 400);
  assert.equal((await weakVerifier.json() as { error: string }).error, 'invalid_request');
});

test('OAuth 刷新令牌拒绝跨客户端与提权，轮换后重放会撤销整个授权族', async (t) => {
  const { oauth, client, login, post } = await fixture(t);
  const clientId = await client();
  const otherClientId = await client();
  const initial = await login(clientId);
  const body = { client_id: clientId, grant_type: 'refresh_token', refresh_token: initial.refresh_token!, resource };
  for (const override of [
    { client_id: otherClientId }, { resource: 'https://other.example/mcp' }, { scope: 'admin' },
  ] as Array<Record<string, string>>) {
    const response = await post('/token', { ...body, ...override });
    assert.equal(response.status, 400);
    await response.arrayBuffer();
  }
  const response = await post('/token', body);
  assert.equal(response.status, 200);
  const refreshed = await response.json() as OAuthTokens;
  assert.notEqual(refreshed.refresh_token, initial.refresh_token);
  assert.notEqual(refreshed.access_token, initial.access_token);
  await oauth.verifyAccessToken(refreshed.access_token);
  const replay = await post('/token', body);
  assert.equal(replay.status, 400);
  await replay.arrayBuffer();
  await assert.rejects(oauth.verifyAccessToken(initial.access_token));
  await assert.rejects(oauth.verifyAccessToken(refreshed.access_token));
  const revokedRefresh = await post('/token', { ...body, refresh_token: refreshed.refresh_token! });
  assert.equal(revokedRefresh.status, 400);
  await revokedRefresh.arrayBuffer();
});

test('OAuth 撤销只接受所属客户端，停止服务使全部内存授权失效', async (t) => {
  const { oauth, client, login, post } = await fixture(t);
  const clientId = await client();
  const otherClientId = await client();
  const tokens = await login(clientId);
  const wrongClient = await post('/revoke', { client_id: otherClientId, token: tokens.refresh_token! });
  assert.equal(wrongClient.status, 200);
  await wrongClient.arrayBuffer();
  await oauth.verifyAccessToken(tokens.access_token);
  const response = await post('/revoke', { client_id: clientId, token: tokens.refresh_token! });
  assert.equal(response.status, 200);
  await response.arrayBuffer();
  await assert.rejects(oauth.verifyAccessToken(tokens.access_token));
  const active = await login(clientId);
  oauth.stop();
  await assert.rejects(oauth.verifyAccessToken(active.access_token));
});

test('OAuth 预注册客户端必须提供其 secret；DCR 拒绝危险回调与不支持的认证方式', async (t) => {
  const { oauth, approve, post, register } = await fixture(t);
  const { body } = await approve(configuredClient.id);
  const missingSecret = await post('/token', body);
  assert.equal(missingSecret.status, 400);
  await missingSecret.arrayBuffer();
  const correct = await post('/token', { ...body, client_secret: configuredClient.secret });
  assert.equal(correct.status, 200);
  const tokens = await correct.json() as OAuthTokens;
  await oauth.verifyAccessToken(tokens.access_token);
  for (const uri of [
    'https://user:pass@client.example/callback', 'https://client.example/callback#fragment',
    'http://client.example/callback', 'javascript:alert(1)',
  ]) {
    const response = await register({ redirect_uris: [uri] });
    assert.equal(response.status, 400);
    await response.arrayBuffer();
  }
  const unsupported = await register({ token_endpoint_auth_method: 'client_secret_basic' });
  assert.equal(unsupported.status, 400);
  await unsupported.arrayBuffer();
  const loopback = await register({ redirect_uris: ['http://127.0.0.1:32123/callback'] });
  assert.equal(loopback.status, 201);
  await loopback.arrayBuffer();
  const registered = await register({ token_endpoint_auth_method: undefined });
  assert.equal(registered.status, 201);
  const confidential = await registered.json() as { client_id: string; client_secret: string; token_endpoint_auth_method: string };
  assert.ok(confidential.client_secret);
  assert.equal(confidential.token_endpoint_auth_method, 'client_secret_post');
  const dynamic = await approve(confidential.client_id, confidential.client_secret);
  const dynamicTokens = await post('/token', dynamic.body);
  assert.equal(dynamicTokens.status, 200);
  await oauth.verifyAccessToken((await dynamicTokens.json() as OAuthTokens).access_token);
});

test('OAuth 拒绝非本机资源、未知 scope、plain PKCE 与未注册回调，客户端名称不能注入 HTML', async (t) => {
  const { client, authorize, register } = await fixture(t);
  const clientId = await client();
  for (const override of [
    { resource: 'https://other.example/mcp' }, { scope: 'admin' },
    { code_challenge_method: 'plain' }, { code_challenge: 'invalid' },
  ] as Array<Record<string, string>>) {
    const result = await authorize(clientId, override);
    assert.equal(result.response.status, 302);
    assert.ok(new URL(result.response.headers.get('location')!).searchParams.has('error'));
  }
  const invalidRedirect = await authorize(clientId, { redirect_uri: 'https://attacker.example/callback' });
  assert.equal(invalidRedirect.response.status, 400);
  assert.equal(invalidRedirect.response.headers.get('location'), null);
  const registered = await register({ client_name: '<img src=x onerror=alert(1)>' });
  assert.equal(registered.status, 201);
  const { client_id: escapedClientId } = await registered.json() as { client_id: string };
  const escaped = await authorize(escapedClientId);
  assert.ok(!escaped.html.includes('<img'));
  assert.match(escaped.html, /&lt;img/);
});

test('OAuth 拒绝过期同意、授权码和访问令牌，刷新不延长七天绝对授权期限', async (t) => {
  const { oauth, client, authorize, approve, login, post } = await fixture(t);
  let time = Date.now();
  t.mock.method(Date, 'now', () => time);
  const clientId = await client();
  const consent = await authorize(clientId);
  time += 301_000;
  const expiredConsent = await post('/consent', { nonce: consent.nonce, owner_token: ownerToken, decision: 'allow' }, {
    origin: issuerUrl.origin, cookie: consent.cookie,
  });
  assert.equal(expiredConsent.status, 403);
  await expiredConsent.arrayBuffer();
  const { body } = await approve(clientId);
  time += 121_000;
  const expiredCode = await post('/token', body);
  assert.equal(expiredCode.status, 400);
  await expiredCode.arrayBuffer();
  const tokens = await login(clientId);
  time += 901_000;
  await assert.rejects(oauth.verifyAccessToken(tokens.access_token));
  const refreshed = await post('/token', {
    client_id: clientId, grant_type: 'refresh_token', refresh_token: tokens.refresh_token!, resource,
  });
  assert.equal(refreshed.status, 200);
  const next = await refreshed.json() as OAuthTokens;
  await oauth.verifyAccessToken(next.access_token);
  time += 7 * 24 * 60 * 60 * 1000;
  const expiredRefresh = await post('/token', {
    client_id: clientId, grant_type: 'refresh_token', refresh_token: next.refresh_token!, resource,
  });
  assert.equal(expiredRefresh.status, 400);
  await expiredRefresh.arrayBuffer();
});
