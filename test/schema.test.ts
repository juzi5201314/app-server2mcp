import assert from 'node:assert/strict';
import test from 'node:test';
import { parseProtocol } from '../src/schema.js';
import type { JsonObject } from '../src/types.js';

function method(name: string, params?: unknown, required = false): JsonObject {
  return {
    properties: {
      method: { enum: [name] },
      ...(params === undefined ? {} : { params }),
    },
    required: required ? ['method', 'params'] : ['method'],
  };
}

test('方法保留必填、可选、null 参数，并隐藏桥接层管理的握手', () => {
  const requests = {
    oneOf: [
      method('initialize', { type: 'object' }, true),
      method('thread/start', { $ref: '#/definitions/ThreadStart' }, true),
      method('account/logout', { type: 'null' }),
      method('remoteControl/enable', { anyOf: [{ type: 'object' }, { type: 'null' }] }),
    ],
    definitions: { ThreadStart: { type: 'object', properties: { cwd: { type: 'string' } } } },
  };
  const notifications = { oneOf: [method('initialized'), method('future/notification')] };
  const catalog = parseProtocol(requests, notifications, {}, { ExampleResponse: { type: 'object' } });

  assert.deepEqual(catalog.requests.map((entry) => entry.name), [
    'codex_thread_start', 'codex_account_logout', 'codex_remoteControl_enable',
  ]);
  assert.deepEqual(catalog.requests[0]?.inputSchema.required, ['params']);
  assert.deepEqual(catalog.requests[1]?.inputSchema.properties, { params: { type: 'null' } });
  assert.equal(catalog.requests[1]?.inputSchema.required, undefined);
  assert.deepEqual(catalog.requests[2]?.inputSchema.properties, {
    params: { anyOf: [{ type: 'object' }, { type: 'null' }] },
  });
  assert.deepEqual(catalog.notifications.map((entry) => entry.method), ['future/notification']);
  assert.deepEqual(catalog.notifications[0]?.inputSchema.properties, {});
  assert.deepEqual(catalog.serverResponses, { ExampleResponse: { type: 'object' } });
});

test('只导出引用闭包，并保留递归引用与转义后的定义名', () => {
  const definitions = {
    Root: { type: 'object', properties: { node: { $ref: '#/definitions/Node~1Value' } } },
    'Node/Value': { anyOf: [{ type: 'null' }, { $ref: '#/definitions/Root' }] },
    Unused: { type: 'string' },
  };
  const schema = {
    oneOf: [method('tree/read', { $ref: '#/definitions/Root' }, true)],
    definitions,
  };
  const catalog = parseProtocol(schema, { oneOf: [] }, {});
  assert.deepEqual(catalog.requests[0]?.inputSchema.definitions, {
    Root: definitions.Root,
    'Node/Value': definitions['Node/Value'],
  });
  assert.deepEqual(catalog.requests[0]?.inputSchema.properties, { params: { $ref: '#/definitions/Root' } });
  assert.equal(Object.hasOwn(definitions, 'Unused'), true);
});

test('缺失引用和冲突工具名使协议加载失败，避免发布无法调用的工具', () => {
  assert.throws(() => parseProtocol({
    oneOf: [method('test/read', { $ref: '#/definitions/Missing' })],
  }, { oneOf: [] }, {}), /缺少引用定义/);
  assert.throws(() => parseProtocol({
    oneOf: [method('test/read'), method('test_read')],
  }, { oneOf: [] }, {}), /工具名冲突/);
});
