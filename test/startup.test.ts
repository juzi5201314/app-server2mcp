import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { mkdtemp, rm, writeFile } from 'node:fs/promises';
import { createServer } from 'node:net';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test, { type TestContext } from 'node:test';
import { fileURLToPath } from 'node:url';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { StreamableHTTPClientTransport } from '@modelcontextprotocol/sdk/client/streamableHttp.js';
import type { Operation } from '../src/types.js';

const token = 'startup/token+with-reserved-characters-and-enough-length';
const main = fileURLToPath(new URL('../src/main.ts', import.meta.url));
const tsx = import.meta.resolve('tsx');

const fakeCodex = `#!${process.execPath}
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const readline = require('node:readline');
const args = process.argv.slice(2);
assert.equal(args[0], 'app-server');
if (args.includes('generate-json-schema')) {
  const directory = args[args.indexOf('--out') + 1];
  const schemas = {
    'ClientRequest.json': { oneOf: [
      { properties: { method: { enum: ['initialize'] }, params: { type: 'object' } } },
      { properties: { method: { enum: ['test/echo'] }, params: { type: 'object' } }, required: ['params'] },
    ] },
    'ClientNotification.json': { oneOf: [{ properties: { method: { enum: ['initialized'] } } }] },
    'ServerRequest.json': { oneOf: [] },
    'TestEchoResponse.json': { title: 'TestEchoResponse', type: 'object' },
  };
  for (const [name, schema] of Object.entries(schemas)) {
    fs.writeFileSync(path.join(directory, name), JSON.stringify(schema));
  }
  console.log('模拟 schema info 噪音');
} else {
  assert.deepEqual(args.slice(-2), ['--listen', 'stdio://']);
  let initialized = false;
  const lines = readline.createInterface({ input: process.stdin });
  lines.on('line', (line) => {
    const message = JSON.parse(line);
    if (message.method === 'initialize') {
      console.error(JSON.stringify({ level: 'info', message: '模拟 Codex info 噪音' }));
      console.error(JSON.stringify({ level: 'warn', message: '模拟 Codex 警告 token=' + ${JSON.stringify(token)} }));
      console.log(JSON.stringify({ id: message.id, result: { userAgent: 'startup-test' } }));
    } else if (message.method === 'initialized') {
      initialized = true;
    } else {
      assert.equal(initialized, true);
      assert.equal(message.method, 'test/echo');
      console.log(JSON.stringify({ id: message.id, result: message.params }));
    }
  });
}
`;

async function unusedPort(): Promise<number> {
  const server = createServer();
  await new Promise<void>((resolve, reject) => {
    server.once('error', reject);
    server.listen(0, '127.0.0.1', resolve);
  });
  const address = server.address();
  assert.ok(address && typeof address !== 'string');
  await new Promise<void>((resolve, reject) => server.close((error) => error ? reject(error) : resolve()));
  return address.port;
}

async function start(t: TestContext, authMode?: 'url') {
  const directory = await mkdtemp(join(tmpdir(), 'app-server2mcp-startup-'));
  t.after(() => rm(directory, { recursive: true, force: true }));
  const binary = join(directory, 'codex');
  await writeFile(binary, fakeCodex, { mode: 0o700 });
  const port = await unusedPort();
  const env = { ...process.env };
  for (const name of Object.keys(env)) {
    if (/^(?:CODEX_|CLOUDFLARE_|CLOUDFLARED_|MCP_|OAUTH_|TUNNEL_)/.test(name)
      || ['PUBLIC_URL', 'EVENT_CAPACITY', 'ALLOWED_ORIGINS', 'LOG_VERBOSE', 'LOG_FORMAT', 'NODE_OPTIONS'].includes(name)) {
      delete env[name];
    }
  }
  env.APP_SERVER2MCP_CONFIG = join(directory, 'saved-tunnel.json');
  const args = [
    '--import', tsx, main, '--no-tunnel', '--port', String(port),
    '--codex-bin', binary, '--auth-token', token,
  ];
  if (authMode) args.push('--auth-mode', authMode);
  const child = spawn(process.execPath, args, { cwd: directory, env, stdio: 'pipe' });
  let stdout = '';
  let stderr = '';
  child.stdout.setEncoding('utf8');
  child.stderr.setEncoding('utf8');
  child.stdout.on('data', (chunk: string) => { stdout += chunk; });
  child.stderr.on('data', (chunk: string) => { stderr += chunk; });
  const closed = new Promise<{ code: number | null; signal: NodeJS.Signals | null }>((resolve) => {
    child.once('close', (code, signal) => resolve({ code, signal }));
  });
  async function stop(): Promise<void> {
    if (child.exitCode === null && child.signalCode === null) child.kill('SIGTERM');
    const timer = setTimeout(() => child.kill('SIGKILL'), 5000);
    try {
      const result = await closed;
      assert.deepEqual(result, { code: 0, signal: null }, `${stdout}\n${stderr}`);
    } finally {
      clearTimeout(timer);
    }
  }
  t.after(stop);
  await new Promise<void>((resolve, reject) => {
    const timer = setTimeout(() => finish(new Error(`模拟启动未就绪：${stdout}\n${stderr}`)), 8000);
    function finish(error?: Error): void {
      clearTimeout(timer);
      child.stdout.off('data', check);
      child.off('error', finish);
      child.off('close', exited);
      if (error) reject(error);
      else resolve();
    }
    function check(): void {
      const complete = authMode === 'url'
        ? stdout.includes('将整行地址复制到上游客户端即可。')
        : stdout.includes(`\n${token}\n`);
      if (stdout.includes('\nMCP 已就绪\n') && stdout.includes('模拟 Codex 警告') && complete) finish();
    }
    function exited(): void { finish(new Error(`模拟启动提前退出：${stdout}\n${stderr}`)); }
    child.stdout.on('data', check);
    child.once('error', finish);
    child.once('close', exited);
    check();
  });
  const path = authMode === 'url' ? `/mcp/${encodeURIComponent(token)}` : '/mcp';
  return { url: `http://127.0.0.1:${port}${path}`, output: () => stdout, stop };
}

test('默认 OAuth 启动面板清晰展示完整地址和凭据，并过滤正常下游日志', {
  skip: process.platform === 'win32',
}, async (t) => {
  const app = await start(t);
  const output = app.output();
  assert.ok(output.split('\n').includes(app.url));
  assert.ok(output.split('\n').includes(token));
  assert.match(output, /OAuth 授权凭据/);
  assert.match(output, /WARN 模拟 Codex 警告 token=\[已隐藏\]/);
  assert.doesNotMatch(output, /模拟 Codex info 噪音|模拟 schema info 噪音/);
  const response = await fetch(app.url);
  assert.equal(response.status, 401);
  assert.match(response.headers.get('www-authenticate') ?? '', /resource_metadata=/);
  await response.arrayBuffer();
  await app.stop();
});

test('URL 模式展示的完整地址可直接通过真实 MCP SDK 调用模拟 Codex', {
  skip: process.platform === 'win32',
}, async (t) => {
  const app = await start(t, 'url');
  const output = app.output();
  assert.ok(output.split('\n').includes(app.url));
  assert.match(app.url, /\/mcp\/startup%2Ftoken%2B/);
  assert.doesNotMatch(output, /模拟 Codex info 噪音|模拟 schema info 噪音/);
  const client = new Client({ name: 'startup-test', version: '0.1.0' });
  t.after(() => client.close());
  await client.connect(new StreamableHTTPClientTransport(new URL(app.url)));
  const listed = await client.listTools();
  assert.ok(listed.tools.some((tool) => tool.name === 'codex_test_echo'));
  const result = await client.callTool({ name: 'codex_test_echo', arguments: { params: { message: '贯通调用' } } });
  assert.ok(result.structuredContent && typeof result.structuredContent === 'object');
  let operation = result.structuredContent as unknown as Operation;
  if (operation.status === 'pending') {
    const completed = await client.callTool({ name: 'bridge_operation', arguments: { id: operation.id, waitMs: 1000 } });
    assert.ok(completed.structuredContent && typeof completed.structuredContent === 'object');
    operation = completed.structuredContent as unknown as Operation;
  }
  assert.equal(operation.status, 'completed');
  assert.deepEqual(operation.result, { message: '贯通调用' });
  await client.close();
  await app.stop();
});
