import assert from 'node:assert/strict';
import test, { type TestContext } from 'node:test';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { StreamableHTTPClientTransport } from '@modelcontextprotocol/sdk/client/streamableHttp.js';
import type { CodexBridge } from '../src/bridge.js';
import { startHttp } from '../src/http.js';
import { McpTools } from '../src/mcp.js';
import { parseProtocol } from '../src/schema.js';
import type { JsonObject, Operation, RpcId } from '../src/types.js';

const token = 'test-token-with-at-least-thirty-two-characters';
const headers = { authorization: `Bearer ${token}` };

async function fixture(t: TestContext) {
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
  const http = await startHttp({
    port: 0, token, allowedOrigins: [], tools: new McpTools(bridge, catalog), log: () => {},
  });
  const url = new URL(`http://127.0.0.1:${http.port}/mcp`);
  const responseTypes: string[] = [];
  const client = new Client({ name: 'app-server2mcp-test', version: '0.1.0' });
  t.after(async () => {
    await client.close();
    await http.stop();
  });
  const transport = new StreamableHTTPClientTransport(url, {
    requestInit: { headers },
    fetch: async (input, init) => {
      const response = await fetch(input, init);
      if (init?.method === 'POST' && response.status === 200) {
        responseTypes.push(response.headers.get('content-type') ?? '');
      }
      return response;
    },
  });
  await client.connect(transport);
  return { client, http, url, calls, responses, operations, responseTypes };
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
