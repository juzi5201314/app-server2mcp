import assert from 'node:assert/strict';
import test, { type TestContext } from 'node:test';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { UnauthorizedError, type OAuthClientProvider } from '@modelcontextprotocol/sdk/client/auth.js';
import { StreamableHTTPClientTransport } from '@modelcontextprotocol/sdk/client/streamableHttp.js';
import type { OAuthClientInformationMixed, OAuthTokens } from '@modelcontextprotocol/sdk/shared/auth.js';
import type { CodexBridge } from '../src/bridge.js';
import { startHttp } from '../src/http.js';
import { McpTools } from '../src/mcp.js';
import { parseProtocol } from '../src/schema.js';
import type { JsonObject, Operation, RpcId } from '../src/types.js';

const token = 'test-token-with-at-least-thirty-two-characters';
const headers = { authorization: `Bearer ${token}` };

async function fixture(t: TestContext, options: {
  authMode?: 'oauth' | 'url' | 'bearer'; token?: string; connect?: boolean;
} = {}) {
  const authMode = options.authMode ?? 'bearer';
  const authToken = options.token ?? token;
  const calls: Array<{ method: string; params: unknown }> = [];
  const responses: Array<{ id: RpcId; response: unknown }> = [];
  const operations = new Map<number, Operation>();
  const bridge = {
    startRequest(method: string, params: unknown): Operation {
      calls.push({ method, params });
      const operation: Operation = { id: calls.length, method, status: 'pending' };
      if (method === 'test/fail') {
        operation.status = 'failed';
        operation.error = { code: -32000, message: '模拟下游失败', data: { retryable: false } };
      }
      operations.set(operation.id, operation);
      return operation;
    },
    async waitOperation(id: number) {
      const operation = operations.get(id);
      if (!operation) throw new Error('操作不存在');
      return operation;
    },
    status: () => ({ state: 'ready', pendingOperations: 0, pendingRequests: 1, latestCursor: 0 }),
    pendingRequests: () => [{ id: 'approval-1', method: 'item/fileChange/requestApproval', params: {} }],
    async respond(id: RpcId, response: unknown) { responses.push({ id, response }); },
  } as unknown as CodexBridge;
  const catalog = parseProtocol({
    oneOf: [
      { properties: { method: { enum: ['thread/read'] }, params: { $ref: '#/definitions/ThreadRead' } }, required: ['params'] },
      { properties: { method: { enum: ['test/fail'] }, params: { type: 'null' } } },
    ],
    definitions: {
      ThreadRead: { type: 'object', properties: { threadId: { type: 'string' } }, required: ['threadId'] },
    },
  }, { oneOf: [] }, { oneOf: [] });
  const logs: string[] = [];
  const http = await startHttp({
    port: 0, token: authToken, authMode, allowedOrigins: [], tools: new McpTools(bridge, catalog),
    log: (_, message) => logs.push(message),
  });
  const path = authMode === 'url' ? `/mcp/${encodeURIComponent(authToken)}` : '/mcp';
  const url = new URL(`http://127.0.0.1:${http.port}${path}`);
  const responseTypes: string[] = [];
  const client = new Client({ name: 'app-server2mcp-test', version: '0.1.0' });
  t.after(async () => {
    await client.close();
    await http.stop();
  });
  const transport = new StreamableHTTPClientTransport(url, {
    requestInit: authMode === 'bearer' ? { headers: { authorization: `Bearer ${authToken}` } } : undefined,
    fetch: async (input, init) => {
      const response = await fetch(input, init);
      if (init?.method === 'POST' && response.status === 200) {
        responseTypes.push(response.headers.get('content-type') ?? '');
      }
      return response;
    },
  });
  if (options.connect !== false) await client.connect(transport);
  return { client, http, url, calls, responses, operations, responseTypes, logs };
}

test('真实 SDK 通过 JSON Streamable HTTP 初始化、发现工具并续查 pending 操作', async (t) => {
  const { client, calls, operations, responseTypes } = await fixture(t);
  assert.equal(client.getServerVersion()?.name, 'app-server2mcp');
  assert.ok(client.getServerCapabilities()?.tools);
  const listed = await client.listTools();
  assert.ok(listed.tools.some((tool) => tool.name === 'codex_thread_read'));
  assert.ok(listed.tools.some((tool) => tool.name === 'bridge_pending_requests'));

  const invalid = await client.callTool({ name: 'codex_thread_read', arguments: { params: { threadId: 42 } } });
  assert.equal(invalid.isError, true);
  assert.match(JSON.stringify(invalid.content), /参数不符合协议/);
  assert.equal(calls.length, 0);

  const pending = await client.callTool({ name: 'codex_thread_read', arguments: { params: { threadId: 'thread-1' } } });
  assert.deepEqual(pending.structuredContent, { id: 1, method: 'thread/read', status: 'pending' });
  assert.notEqual(pending.isError, true);
  assert.deepEqual(calls, [{ method: 'thread/read', params: { threadId: 'thread-1' } }]);
  operations.set(1, { id: 1, method: 'thread/read', status: 'completed', result: { thread: { id: 'thread-1' } } });
  const completed = await client.callTool({ name: 'bridge_operation', arguments: { id: 1 } });
  assert.deepEqual(completed.structuredContent, operations.get(1));
  assert.equal(calls.length, 1);
  assert.ok(responseTypes.length >= 5);
  assert.ok(responseTypes.every((type) => type.startsWith('application/json')));
});

test('上游收到下游错误，审批回复严格要求 result/error 二选一并保留 ID 类型', async (t) => {
  const { client, calls, responses } = await fixture(t);
  const failure = await client.callTool({ name: 'codex_test_fail' });
  assert.equal(failure.isError, true);
  assert.deepEqual(calls, [{ method: 'test/fail', params: undefined }]);
  assert.deepEqual(failure.structuredContent, {
    id: 1, method: 'test/fail', status: 'failed',
    error: { code: -32000, message: '模拟下游失败', data: { retryable: false } },
  });

  const pending = await client.callTool({ name: 'bridge_pending_requests' });
  assert.deepEqual(pending.structuredContent, {
    requests: [{ id: 'approval-1', method: 'item/fileChange/requestApproval', params: {} }],
  });
  for (const args of [
    { id: 'approval-1' },
    { id: 'approval-1', result: {}, error: { code: -1, message: '错误' } },
  ]) {
    const invalid = await client.callTool({ name: 'bridge_respond', arguments: args });
    assert.equal(invalid.isError, true);
    assert.match(JSON.stringify(invalid.content), /必须且只能/);
  }
  assert.equal(responses.length, 0);
  const result = await client.callTool({ name: 'bridge_respond', arguments: { id: 'approval-1', result: null } });
  assert.deepEqual(result.structuredContent, { accepted: true });
  const error: JsonObject = { code: -32603, message: '无法处理' };
  await client.callTool({ name: 'bridge_respond', arguments: { id: 7, error } });
  assert.deepEqual(responses, [
    { id: 'approval-1', response: { result: null } },
    { id: 7, response: { error } },
  ]);
  const unknown = await client.callTool({ name: 'missing_tool' });
  assert.equal(unknown.isError, true);
  assert.match(JSON.stringify(unknown.content), /未知 MCP 工具/);
});

test('HTTP 拒绝无效 token 与 Origin，并明确返回 GET、路径和正文错误', async (t) => {
  const { http, url } = await fixture(t);
  for (const authorization of ['', 'Bearer incorrect']) {
    const denied = await fetch(url, { headers: { authorization } });
    assert.equal(denied.status, 401);
    assert.equal(denied.headers.get('www-authenticate'), 'Bearer realm="app-server2mcp"');
    await denied.arrayBuffer();
  }
  const blocked = await fetch(url, { headers: { ...headers, origin: 'https://untrusted.example' } });
  assert.equal(blocked.status, 403);
  await blocked.arrayBuffer();

  http.allowOrigin('https://trusted.example');
  const allowed = await fetch(url, { headers: { ...headers, origin: 'https://trusted.example' } });
  assert.equal(allowed.status, 405);
  assert.equal(allowed.headers.get('allow'), 'POST');
  assert.equal(allowed.headers.get('cache-control'), 'no-store');
  await allowed.arrayBuffer();

  const missing = await fetch(new URL('/missing', url), { headers });
  assert.equal(missing.status, 404);
  await missing.arrayBuffer();
  const contentType = await fetch(url, { method: 'POST', headers, body: '{}' });
  assert.equal(contentType.status, 415);
  await contentType.arrayBuffer();
  const malformed = await fetch(url, {
    method: 'POST', headers: { ...headers, 'content-type': 'application/json' }, body: '{',
  });
  assert.equal(malformed.status, 400);
  assert.deepEqual(await malformed.json(), { error: 'JSON 无法解析' });
});

test('URL 模式不需要 headers，真实 SDK 可完成初始化、发现与工具调用', async (t) => {
  const secret = 'url-secret-with-special-characters+/=%?#:@';
  const { client, url, calls, responseTypes } = await fixture(t, { authMode: 'url', token: secret });
  assert.equal(client.getServerVersion()?.name, 'app-server2mcp');
  assert.ok((await client.listTools()).tools.some((tool) => tool.name === 'codex_thread_read'));
  const pending = await client.callTool({ name: 'codex_thread_read', arguments: { params: { threadId: 'url-thread' } } });
  assert.deepEqual(pending.structuredContent, { id: 1, method: 'thread/read', status: 'pending' });
  assert.deepEqual(calls, [{ method: 'thread/read', params: { threadId: 'url-thread' } }]);
  assert.ok(responseTypes.every((type) => type.startsWith('application/json')));
  const get = await fetch(url);
  assert.equal(get.status, 405);
  await get.arrayBuffer();
  const withQuery = new URL(url);
  withQuery.searchParams.set('client', 'gemini');
  const queried = await fetch(withQuery);
  assert.equal(queried.status, 405);
  await queried.arrayBuffer();
});

test('URL 模式拒绝缺失、错误、双重编码和 query 凭据，Header 不能绕过', async (t) => {
  const secret = 'url-secret-with-special-characters+/=%?#:@';
  const { url, logs } = await fixture(t, { authMode: 'url', token: secret });
  const invalidPaths = [
    '/mcp', '/mcp/', '/mcp/wrong-secret', '/mcp/%XX',
    `/mcp?token=${encodeURIComponent(secret)}`,
    `/mcp?access_token=${encodeURIComponent(secret)}`,
    `/mcp/${encodeURIComponent(encodeURIComponent(secret))}`,
    `/mcp/${encodeURIComponent(secret)}/extra`,
  ];
  for (const path of invalidPaths) {
    const response = await fetch(new URL(path, url), {
      headers: { authorization: `Bearer ${secret}` }, redirect: 'manual',
    });
    assert.equal(response.status, 401, path);
    assert.equal(response.headers.get('location'), null);
    const text = await response.text();
    assert.equal(text.includes(secret), false);
    assert.equal(text.includes(encodeURIComponent(secret)), false);
    assert.equal(text.includes('wrong-secret'), false);
  }
  assert.equal(logs.join('\n').includes(secret), false);
  assert.equal(logs.join('\n').includes(encodeURIComponent(secret)), false);
});

test('URL 模式保留 Origin 验证，Bearer 模式不会接受 URL 凭据', async (t) => {
  const urlMode = await fixture(t, { authMode: 'url' });
  const blocked = await fetch(urlMode.url, { headers: { origin: 'https://untrusted.example' } });
  assert.equal(blocked.status, 403);
  await blocked.arrayBuffer();
  const bearerMode = await fixture(t, { authMode: 'bearer' });
  const wrongModeUrl = new URL(`/mcp/${encodeURIComponent(token)}`, bearerMode.url);
  const denied = await fetch(wrongModeUrl);
  assert.equal(denied.status, 401);
  await denied.arrayBuffer();
  const wrongPath = await fetch(wrongModeUrl, { headers });
  assert.equal(wrongPath.status, 404);
  await wrongPath.arrayBuffer();
  const ordinaryQuery = await fetch(new URL('/mcp?client=gemini', bearerMode.url), { headers });
  assert.equal(ordinaryQuery.status, 405);
  await ordinaryQuery.arrayBuffer();
});

test('OAuth 模式暴露发现端点且 owner token 无法直接调用 MCP', async (t) => {
  const { http, url } = await fixture(t, { authMode: 'oauth', connect: false });
  for (const supplied of [{}, headers]) {
    const denied = await fetch(url, { headers: supplied });
    assert.equal(denied.status, 401);
    assert.equal(denied.headers.get('www-authenticate'),
      `Bearer resource_metadata="${url.origin}/.well-known/oauth-protected-resource/mcp"`);
    assert.equal((await denied.text()).includes(token), false);
  }
  const discovery = await fetch(new URL('/.well-known/oauth-protected-resource/mcp', url), {
    headers: { origin: 'https://gemini.google.com' },
  });
  assert.equal(discovery.status, 200);
  const metadata = await discovery.json() as { resource: string; authorization_servers: string[] };
  assert.equal(metadata.resource, `${url.origin}/mcp`);
  assert.ok(metadata.authorization_servers.some((issuer) => new URL(issuer).origin === url.origin));

  http.setPublicUrl('https://codex.example.com');
  const changed = await fetch(new URL('/.well-known/oauth-protected-resource/mcp', url));
  assert.equal(changed.status, 200);
  const updated = await changed.json() as { resource: string; authorization_servers: string[] };
  assert.equal(updated.resource, 'https://codex.example.com/mcp');
  assert.ok(updated.authorization_servers.some((issuer) => new URL(issuer).origin === 'https://codex.example.com'));
  const unauthorized = await fetch(url);
  assert.equal(unauthorized.status, 401);
  assert.equal(unauthorized.headers.get('www-authenticate'),
    'Bearer resource_metadata="https://codex.example.com/.well-known/oauth-protected-resource/mcp"');
  await unauthorized.arrayBuffer();
});

test('真实 MCP SDK 完成 OAuth 发现、DCR、同意和授权码兑换后调用工具', async (t) => {
  const { client, url, calls, logs } = await fixture(t, { authMode: 'oauth', connect: false });
  const redirectUri = 'https://client.example/oauth/callback';
  const state: {
    information?: OAuthClientInformationMixed;
    tokens?: OAuthTokens;
    verifier?: string;
    authorizationUrl?: URL;
  } = {};
  const provider: OAuthClientProvider = {
    redirectUrl: redirectUri,
    clientMetadata: {
      client_name: 'SDK OAuth 集成测试', redirect_uris: [redirectUri],
      grant_types: ['authorization_code', 'refresh_token'], response_types: ['code'],
      token_endpoint_auth_method: 'none', scope: 'mcp',
    },
    state: () => 'sdk-oauth-state',
    clientInformation: () => state.information,
    saveClientInformation(information) { state.information = information; },
    tokens: () => state.tokens,
    saveTokens(tokens) { state.tokens = tokens; },
    saveCodeVerifier(verifier) { state.verifier = verifier; },
    codeVerifier() { assert.ok(state.verifier); return state.verifier; },
    redirectToAuthorization(authorizationUrl) { state.authorizationUrl = authorizationUrl; },
  };
  const requests: Array<{ path: string; status: number }> = [];
  const tracedFetch: typeof fetch = async (input, init) => {
    const response = await fetch(input, init);
    const path = new URL(input instanceof Request ? input.url : String(input)).pathname;
    requests.push({ path, status: response.status });
    return response;
  };
  const transport = new StreamableHTTPClientTransport(url, { authProvider: provider, fetch: tracedFetch });
  await assert.rejects(client.connect(transport), UnauthorizedError);
  assert.ok(state.information?.client_id);
  assert.ok(state.authorizationUrl);
  assert.equal(state.authorizationUrl.searchParams.get('resource'), url.href);
  assert.equal(state.authorizationUrl.searchParams.get('code_challenge_method'), 'S256');

  const authorization = await fetch(state.authorizationUrl, { redirect: 'manual' });
  assert.equal(authorization.status, 200);
  const html = await authorization.text();
  const nonce = html.match(/name="nonce" value="([^"]+)"/)?.[1];
  const cookie = authorization.headers.get('set-cookie')?.split(';')[0];
  assert.ok(nonce);
  assert.ok(cookie);
  const consent = await fetch(new URL('/consent', url), {
    method: 'POST', redirect: 'manual', headers: { origin: url.origin, cookie },
    body: new URLSearchParams({ nonce, owner_token: token, decision: 'allow' }),
  });
  assert.equal(consent.status, 303);
  const callback = new URL(consent.headers.get('location')!);
  await consent.arrayBuffer();
  assert.equal(`${callback.origin}${callback.pathname}`, redirectUri);
  assert.equal(callback.searchParams.get('state'), 'sdk-oauth-state');
  assert.equal(callback.searchParams.get('iss'), `${url.origin}/`);
  const code = callback.searchParams.get('code');
  assert.ok(code);
  await transport.finishAuth(code);
  assert.ok(state.tokens?.access_token);
  assert.notEqual(state.tokens.access_token, token);
  await client.connect(new StreamableHTTPClientTransport(url, { authProvider: provider, fetch: tracedFetch }));
  assert.ok((await client.listTools()).tools.some((tool) => tool.name === 'codex_thread_read'));
  const result = await client.callTool({ name: 'codex_thread_read', arguments: { params: { threadId: 'oauth-thread' } } });
  assert.deepEqual(result.structuredContent, { id: 1, method: 'thread/read', status: 'pending' });
  assert.deepEqual(calls, [{ method: 'thread/read', params: { threadId: 'oauth-thread' } }]);
  for (const expected of [
    { path: '/mcp', status: 401 },
    { path: '/.well-known/oauth-protected-resource/mcp', status: 200 },
    { path: '/.well-known/oauth-authorization-server', status: 200 },
    { path: '/register', status: 201 }, { path: '/token', status: 200 },
  ]) {
    assert.ok(requests.some((request) => request.path === expected.path && request.status === expected.status),
      JSON.stringify(expected));
  }
  for (const secret of [token, code, state.tokens.access_token, state.tokens.refresh_token!]) {
    assert.equal(logs.join('\n').includes(secret), false);
  }
});

test('OAuth 请求体解析保留客户端错误状态且响应和日志不泄露原始正文', async (t) => {
  const { url, logs } = await fixture(t, { authMode: 'oauth', connect: false });
  const secret = 'private-parser-input-that-must-not-be-logged';
  const invalidJson = await fetch(new URL('/register', url), {
    method: 'POST', headers: { 'content-type': 'application/json' }, body: `{"secret":"${secret}",`,
  });
  assert.equal(invalidJson.status, 400);
  assert.equal((await invalidJson.text()).includes(secret), false);
  const oversized = await fetch(new URL('/consent', url), {
    method: 'POST', headers: { origin: url.origin },
    body: new URLSearchParams({ owner_token: secret.repeat(200) }),
  });
  assert.equal(oversized.status, 413);
  assert.equal((await oversized.text()).includes(secret), false);
  assert.equal(logs.join('\n').includes(secret), false);
});
