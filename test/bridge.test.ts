import assert from 'node:assert/strict';
import { fileURLToPath } from 'node:url';
import { test, type TestContext } from 'node:test';
import { CodexBridge } from '../src/bridge.js';

const fixture = fileURLToPath(new URL('./fixtures/fake-codex.ts', import.meta.url));

async function createBridge(t: TestContext, eventCapacity = 100, args: string[] = []): Promise<{
  bridge: CodexBridge;
  exits: Error[];
  logs: string[];
}> {
  const exits: Error[] = [];
  const logs: string[] = [];
  const bridge = new CodexBridge({
    binary: fixture,
    cwd: process.cwd(),
    args,
    experimental: true,
    eventCapacity,
    log: (source, message) => logs.push(`${source}: ${message}`),
    onExit: (error) => exits.push(error),
  });
  t.after(() => bridge.stop());
  await bridge.start();
  return { bridge, exits, logs };
}

test('完成初始化、并发请求关联及原始 RPC 错误转发', async (t) => {
  const { bridge, exits, logs } = await createBridge(t);
  assert.equal(bridge.status().state, 'ready');
  const one = bridge.startRequest('echo', { value: '第一项' });
  const two = bridge.startRequest('echo', { value: '第二项' });
  assert.equal(one.status, 'pending');
  const results = await Promise.all([bridge.waitOperation(one.id, 1000), bridge.waitOperation(two.id, 1000)]);
  assert.deepEqual(results.map((operation) => operation.result), [{ params: { value: '第一项' } }, { params: { value: '第二项' } }]);
  const failed = bridge.startRequest('fail');
  assert.deepEqual((await bridge.waitOperation(failed.id, 1000)).error, {
    code: 4321, message: '模拟 RPC 错误', data: { field: 'cwd' },
  });
  assert.ok(logs.some((line) => line.includes('模拟 Codex 日志')));
  assert.deepEqual(exits, []);
});

test('app-server 专属参数位于子命令之后，受管 stdio 参数位于最后', async (t) => {
  const { bridge } = await createBridge(t, 100, ['--analytics-default-enabled']);
  const operation = bridge.startRequest('argv');
  assert.deepEqual((await bridge.waitOperation(operation.id, 1000)).result, [
    'app-server', '--analytics-default-enabled', '--listen', 'stdio://',
  ]);
});

test('审批可独立读取和回复，事件覆盖不会丢失待处理请求', async (t) => {
  const { bridge } = await createBridge(t, 3);
  const one = bridge.startRequest('approve', { requestId: 7 });
  const two = bridge.startRequest('approve', { requestId: '7' });
  const barrier = bridge.startRequest('echo');
  await bridge.waitOperation(barrier.id, 1000);
  assert.equal(bridge.pendingRequests().length, 2);
  const burst = bridge.startRequest('burst', { count: 20 });
  await bridge.waitOperation(burst.id, 1000);
  assert.equal((await bridge.pollEvents({ after: 0, limit: 3, waitMs: 0 })).gap, true);
  assert.equal(bridge.pendingRequests().length, 2);
  assert.equal((await bridge.waitOperation(one.id, 1)).status, 'pending');
  await bridge.respond('7', { result: { decision: 'accept' } });
  await bridge.respond(7, { error: { code: -32603, message: '拒绝' } });
  assert.deepEqual((await bridge.waitOperation(two.id, 1000)).result, { reply: { decision: 'accept' } });
  assert.deepEqual((await bridge.waitOperation(one.id, 1000)).result, { reply: { code: -32603, message: '拒绝' } });
  assert.deepEqual(bridge.pendingRequests(), []);
  await assert.rejects(bridge.respond(7, { result: {} }), /不存在/);
});

test('外部解决的服务端请求会从待处理列表移除', async (t) => {
  const { bridge } = await createBridge(t);
  bridge.startRequest('approve', { requestId: 'external' });
  const resolution = bridge.startRequest('resolve', { requestId: 'external' });
  await bridge.waitOperation(resolution.id, 1000);
  assert.deepEqual(bridge.pendingRequests(), []);
  await assert.rejects(bridge.respond('external', { result: {} }), /不存在/);
});

test('完成记录上限不会淘汰待处理操作或破坏正在等待的结果', async (t) => {
  const { bridge } = await createBridge(t, 3);
  const pending = bridge.startRequest('hang');
  const requests = Array.from({ length: 1001 }, (_, index) => bridge.startRequest('echo', index));
  const results = await Promise.all(requests.map((operation) => bridge.waitOperation(operation.id, 2000)));
  assert.ok(results.every((operation) => operation.status === 'completed'));
  assert.throws(() => bridge.getOperation(requests[0]!.id), /不存在/);
  assert.equal(bridge.getOperation(pending.id).status, 'pending');
  assert.deepEqual(bridge.getOperation(requests.at(-1)!.id).result, { params: 1000 });
});

test('客户端通知不创建操作并保留下游通知', async (t) => {
  const { bridge } = await createBridge(t);
  const after = bridge.status().latestCursor;
  await bridge.notify('notify', { value: '通知参数' });
  const barrier = bridge.startRequest('echo');
  await bridge.waitOperation(barrier.id, 1000);
  const page = await bridge.pollEvents({ after, limit: 100, waitMs: 0 });
  assert.ok(page.events.some((event) => event.kind === 'notification'
    && JSON.stringify(event.data) === JSON.stringify({ method: 'notice', params: { value: '通知参数' } })));
});

for (const method of ['crash', 'malformed']) {
  test(`下游 ${method} 后所有等待操作失败并通知宿主`, async (t) => {
    const { bridge, exits } = await createBridge(t);
    const held = bridge.startRequest('hang');
    const failing = bridge.startRequest(method);
    const results = await Promise.all([bridge.waitOperation(held.id, 1000), bridge.waitOperation(failing.id, 1000)]);
    assert.ok(results.every((operation) => operation.status === 'failed'));
    assert.equal(exits.length, 1);
    assert.equal(bridge.status().state, 'failed');
    assert.throws(() => bridge.startRequest('echo'), /不可用/);
  });
}

test('关闭进程使等待操作及时结束且不报告意外退出', async (t) => {
  const { bridge, exits } = await createBridge(t);
  const operation = bridge.startRequest('hang');
  const waiting = bridge.waitOperation(operation.id, 1000);
  await bridge.stop();
  assert.equal((await waiting).status, 'failed');
  assert.equal(bridge.status().state, 'stopped');
  assert.deepEqual(exits, []);
});

test('初始化错误使启动失败', async (t) => {
  const bridge = new CodexBridge({
    binary: fixture,
    cwd: process.cwd(),
    args: ['--bad-initialize'],
    experimental: false,
    eventCapacity: 10,
    log: () => {},
    onExit: () => {},
  });
  t.after(() => bridge.stop());
  await assert.rejects(bridge.start(), /初始化失败/);
});
