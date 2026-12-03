#!/usr/bin/env -S node --import tsx
import assert from 'node:assert/strict';
import { createInterface } from 'node:readline';

assert.equal(process.argv[2], 'app-server', '必须先指定 app-server 子命令，再传入子命令参数');
assert.deepEqual(process.argv.slice(-2), ['--listen', 'stdio://'], '桥接必须显式指定 stdio 传输');

const lines = createInterface({ input: process.stdin });
const waiting = new Map<string | number, number>();
let initialized = false;

function send(message: unknown): void {
  process.stdout.write(`${JSON.stringify(message)}\n`);
}

lines.on('line', (line) => {
  const message = JSON.parse(line);
  if (message.method === 'initialize') {
    if (process.argv.includes('--bad-initialize')) {
      send({ id: message.id, error: { code: -32600, message: '初始化失败' } });
    } else {
      send({ id: message.id, result: { client: message.params.clientInfo.name, experimental: message.params.capabilities.experimentalApi } });
    }
    return;
  }
  if (message.method === 'initialized') {
    initialized = true;
    process.stderr.write('模拟 Codex 日志\n');
    return;
  }
  if (!initialized) process.exit(9);
  if (!message.method) {
    const id = waiting.get(message.id);
    waiting.delete(message.id);
    send({ id, result: { reply: message.result ?? message.error } });
    return;
  }
  switch (message.method) {
    case 'argv':
      send({ id: message.id, result: process.argv.slice(2) });
      break;
    case 'echo':
      send({ id: message.id, result: { params: message.params ?? null } });
      break;
    case 'fail':
      send({ id: message.id, error: { code: 4321, message: '模拟 RPC 错误', data: { field: 'cwd' } } });
      break;
    case 'approve': {
      const requestId = message.params.requestId;
      waiting.set(requestId, message.id);
      send({ id: requestId, method: 'item/commandExecution/requestApproval', params: { command: 'echo example' } });
      break;
    }
    case 'resolve':
      send({ method: 'serverRequest/resolved', params: { requestId: message.params.requestId, threadId: 'thread' } });
      send({ id: message.id, result: {} });
      break;
    case 'burst':
      for (let index = 0; index < message.params.count; index++) {
        send({ method: 'item/agentMessage/delta', params: { delta: String(index) } });
      }
      send({ id: message.id, result: {} });
      break;
    case 'notify':
      send({ method: 'notice', params: message.params });
      break;
    case 'crash':
      process.exit(17);
      break;
    case 'malformed':
      process.stdout.write('这不是 JSON\n');
      break;
    case 'hang':
      break;
  }
});
