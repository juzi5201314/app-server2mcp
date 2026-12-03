import assert from 'node:assert/strict';
import { once } from 'node:events';
import { access, mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { ManagedProcess } from '../src/process.js';
import { parseTunnelLog, startTunnel } from '../src/tunnel.js';

test('解析 plain/JSON 隧道地址，拒绝相似域名', () => {
  assert.equal(parseTunnelLog('| https://quiet-fox.trycloudflare.com |').url,
    'https://quiet-fox.trycloudflare.com');
  assert.equal(parseTunnelLog('{"message":"https://quiet-fox.trycloudflare.com"}').url,
    'https://quiet-fox.trycloudflare.com');
  assert.equal(parseTunnelLog('https://quiet-fox.trycloudflare.com.evil.example').url, undefined);
  assert.equal(parseTunnelLog('https://api.trycloudflare.com/tunnel').url, undefined);
});

test('仅从 metrics 启动日志提取回环 readiness 地址', () => {
  assert.equal(parseTunnelLog('{"message":"Starting metrics server on 127.0.0.1:32123/metrics"}').metricsUrl,
    'http://127.0.0.1:32123/ready');
  assert.equal(parseTunnelLog('Starting metrics server on 0.0.0.0:32123/metrics').metricsUrl, undefined);
  assert.equal(parseTunnelLog('url=http://127.0.0.1:32123/metrics').metricsUrl, undefined);
});

test('启动失败可被等待且只通知一次', async () => {
  const errors: Error[] = [];
  const child = new ManagedProcess({
    binary: 'app-server2mcp-not-a-real-program', args: [], onExit: (error) => errors.push(error),
  });
  await assert.rejects(child.start(), /ENOENT/);
  await child.stop();
  assert.equal((await child.exited).error, errors[0]);
  assert.equal(errors.length, 1);
});

test('保留子进程退出码和输出', async () => {
  const errors: Error[] = [];
  const child = new ManagedProcess({
    binary: process.execPath,
    args: ['-e', 'process.stdout.write("child-output"); process.exitCode = 7'],
    onExit: (error) => errors.push(error),
  });
  let output = '';
  child.stdout.on('data', (chunk) => { output += chunk.toString(); });
  await child.start();
  assert.equal((await child.exited).code, 7);
  await child.stop();
  assert.equal(output, 'child-output');
  assert.equal(errors.length, 1);
});

test('停止长寿命子进程幂等且不报告异常退出', async () => {
  const errors: Error[] = [];
  const child = new ManagedProcess({
    binary: process.execPath,
    args: ['-e', 'setInterval(() => {}, 1000); process.stdout.write("ready")'],
    onExit: (error) => errors.push(error),
  });
  const output = once(child.stdout, 'data');
  await child.start();
  await output;
  const stop = child.stop();
  assert.equal(child.stop(), stop);
  await stop;
  assert.deepEqual(errors, []);
  assert.notEqual((await child.exited).signal, null);
});

const fakeCloudflared = `#!${process.execPath}
const assert = require('node:assert/strict');
const fs = require('node:fs');
const http = require('node:http');
const args = process.argv.slice(2);
const config = args[args.indexOf('--config') + 1];
assert.deepEqual(JSON.parse(fs.readFileSync(config, 'utf8')), {});
console.error('config:' + config);
assert.equal(args[args.indexOf('--metrics') + 1], '127.0.0.1:0');
if (args.includes('run')) {
  assert.equal(process.env.TUNNEL_TOKEN, 'test-tunnel-secret');
  assert.equal(args.includes(process.env.TUNNEL_TOKEN), false);
  assert.equal(args.includes('--url'), false);
  console.error('token:' + process.env.TUNNEL_TOKEN);
} else {
  assert.equal(process.env.TUNNEL_TOKEN, undefined);
  assert.equal(args[args.indexOf('--url') + 1], 'http://127.0.0.1:4783');
  process.stdout.write('https://fake-');
  setTimeout(() => process.stdout.write('tunnel.trycloudflare.com\\n'), 15);
}
let requests = 0;
http.createServer((req, res) => {
  assert.equal(req.url, '/ready');
  requests++;
  console.error('ready-attempt:' + requests);
  res.writeHead(requests < 2 ? 503 : 200);
  res.end();
}).listen(0, '127.0.0.1', function () {
  console.error(JSON.stringify({message: 'Starting metrics server on 127.0.0.1:' + this.address().port + '/metrics'}));
});
`;

for (const named of [false, true]) {
  test(`${named ? '固定' : '临时'}隧道等待 /ready 且退出后清理临时配置`, {
    skip: process.platform === 'win32',
  }, async () => {
    const directory = await mkdtemp(join(tmpdir(), 'app-server2mcp-test-'));
    const binary = join(directory, 'cloudflared');
    await writeFile(binary, fakeCloudflared, { mode: 0o700 });
    const logs: string[] = [];
    const errors: Error[] = [];
    let tunnel: Awaited<ReturnType<typeof startTunnel>> | undefined;
    try {
      tunnel = await startTunnel({
        binary, port: 4783,
        token: named ? 'test-tunnel-secret' : undefined,
        publicUrl: named ? 'https://codex.example.com' : undefined,
        log: (_, message) => logs.push(message),
        onExit: (error) => errors.push(error),
      });
      assert.equal(tunnel.url, named ? 'https://codex.example.com' : 'https://fake-tunnel.trycloudflare.com');
      assert.ok(logs.includes('ready-attempt:1'));
      assert.equal(logs.some((line) => line.includes('test-tunnel-secret')), false);
      const config = logs.find((line) => line.startsWith('config:'))!.slice('config:'.length);
      await access(config);
      const stopping = tunnel.stop();
      assert.equal(tunnel.stop(), stopping);
      await stopping;
      await assert.rejects(access(config), /ENOENT/);
      assert.deepEqual(errors, []);
    } finally {
      await tunnel?.stop();
      await rm(directory, { recursive: true, force: true });
    }
  });
}

test('固定隧道缺少公网地址时不启动进程', async () => {
  await assert.rejects(startTunnel({
    binary: 'app-server2mcp-not-a-real-program', port: 4783, token: 'test-tunnel-secret',
    log: () => {}, onExit: () => {},
  }), /publicUrl/);
});

test('已取消的启动不创建子进程', async () => {
  const reason = new Error('测试取消');
  await assert.rejects(startTunnel({
    binary: 'app-server2mcp-not-a-real-program', port: 4783,
    signal: AbortSignal.abort(reason), log: () => {}, onExit: () => {},
  }), (error) => error === reason);
});

test('等待 readiness 时取消会终止子进程并清理配置', {
  skip: process.platform === 'win32',
}, async () => {
  const directory = await mkdtemp(join(tmpdir(), 'app-server2mcp-test-'));
  const binary = join(directory, 'cloudflared');
  await writeFile(binary, fakeCloudflared, { mode: 0o700 });
  const abort = new AbortController();
  let config: string | undefined;
  try {
    await assert.rejects(startTunnel({
      binary, port: 4783, signal: abort.signal,
      log: (_, message) => {
        if (message.startsWith('config:')) {
          config = message.slice('config:'.length);
          abort.abort();
        }
      },
      onExit: () => { assert.fail('主动取消不应报告进程异常'); },
    }), { name: 'AbortError' });
    assert.ok(config);
    await assert.rejects(access(config), /ENOENT/);
  } finally {
    await rm(directory, { recursive: true, force: true });
  }
});
