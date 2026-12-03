import assert from 'node:assert/strict';
import { once } from 'node:events';
import { access, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test, type TestContext } from 'node:test';
import { createLogger } from '../src/logging.js';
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

test('仅识别临时隧道创建的明确 429 错误，支持日志和 JSON 包装', () => {
  for (const line of [
    'quick tunnel provisioning failed with status 429',
    '2026-12-03T12:00:00Z ERR quick tunnel provisioning failed with status 429: too many requests',
    JSON.stringify({ level: 'error', message: 'quick tunnel provisioning failed with status 429' }),
  ]) {
    assert.equal(parseTunnelLog(line).rateLimited, true);
  }
  for (const line of [
    'quick tunnel provisioning failed with status 4290',
    'quick tunnel provisioning failed with status 503',
    'metrics port=429', 'HTTP 429 from unrelated service',
  ]) {
    assert.equal(parseTunnelLog(line).rateLimited, false);
  }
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

function fakeCloudflared(protocol?: 'auto' | 'quic' | 'http2'): string {
  return `#!${process.execPath}
const assert = require('node:assert/strict');
const fs = require('node:fs');
const http = require('node:http');
const args = process.argv.slice(2);
const config = args[args.indexOf('--config') + 1];
assert.deepEqual(JSON.parse(fs.readFileSync(config, 'utf8')), {});
console.error('config:' + config);
assert.equal(args[args.indexOf('--metrics') + 1], '127.0.0.1:0');
const expectedProtocol = ${JSON.stringify(protocol ?? null)};
if (expectedProtocol === null) {
  assert.equal(args.includes('--protocol'), false);
} else {
  const index = args.indexOf('--protocol');
  assert.equal(args.filter((arg) => arg === '--protocol').length, 1);
  assert.equal(args[index + 1], expectedProtocol);
  if (args.includes('run')) assert.ok(index < args.indexOf('run'));
}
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
}

for (const { named, protocol } of [
  { named: false, protocol: undefined },
  { named: true, protocol: undefined },
  { named: false, protocol: 'http2' },
  { named: true, protocol: 'http2' },
  { named: false, protocol: 'auto' },
  { named: false, protocol: 'quic' },
] as const) {
  test(`${named ? '固定' : '临时'}隧道使用${protocol ?? '默认'}协议，等待 /ready 并清理配置`, {
    skip: process.platform === 'win32',
  }, async () => {
    const directory = await mkdtemp(join(tmpdir(), 'app-server2mcp-test-'));
    const binary = join(directory, 'cloudflared');
    await writeFile(binary, fakeCloudflared(protocol), { mode: 0o700 });
    const logs: string[] = [];
    const displayed: string[] = [];
    const defaultLog = createLogger({
      verbose: false, format: 'pretty', secrets: ['test-tunnel-secret'],
      write: (text) => displayed.push(text),
    });
    const errors: Error[] = [];
    let tunnel: Awaited<ReturnType<typeof startTunnel>> | undefined;
    try {
      tunnel = await startTunnel({
        binary, port: 4783, protocol,
        token: named ? 'test-tunnel-secret' : undefined,
        publicUrl: named ? 'https://codex.example.com' : undefined,
        log: (source, message) => { logs.push(message); defaultLog(source, message); },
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
      assert.equal(displayed.length, 0, '正常启动和主动退出不应重放缓存的诊断输出');
    } finally {
      await tunnel?.stop();
      await rm(directory, { recursive: true, force: true });
    }
  });
}

for (const stream of ['stdout', 'stderr'] as const) {
  test(`隧道退出时保留 ${stream} 的 CLI 首行错误和尾部诊断，且默认日志可见`, {
    skip: process.platform === 'win32',
  }, async () => {
    const directory = await mkdtemp(join(tmpdir(), 'app-server2mcp-diagnostic-'));
    const binary = join(directory, 'cloudflared');
    const token = 'test-tunnel-secret-with-enough-length';
    const script = `#!${process.execPath}
const output = process.${stream};
const token = process.env.TUNNEL_TOKEN;
const lines = ['Incorrect Usage: flag provided but not defined: --unsupported token=' + token];
for (let index = 0; index < 60; index++) lines.push('Usage detail ' + index + ': ' + 'x'.repeat(1400));
lines.push('Final diagnostic: token=' + token);
output.write(lines.join('\\n') + '\\n', () => { process.exitCode = 1; });
`;
    await writeFile(binary, script, { mode: 0o700 });
    const displayed: string[] = [];
    const log = createLogger({
      verbose: false, format: 'pretty', secrets: [token], write: (text) => displayed.push(text),
    });
    const exits: Error[] = [];
    try {
      await assert.rejects(startTunnel({
        binary, port: 4783, token, publicUrl: 'https://codex.example.com', log,
        onExit: (error) => exits.push(error),
      }), (error: unknown) => {
        assert.ok(error instanceof Error);
        assert.match(error.message, /Incorrect Usage: flag provided but not defined: --unsupported/);
        assert.match(error.message, /Final diagnostic:/);
        assert.match(error.message, /code=1/);
        assert.ok(error.message.length <= 21_000, '诊断正文和退出说明应有明确的长度上界');
        assert.ok(!error.message.includes(token), '抛出的错误对象也不能携带隧道 token');
        assert.ok(!error.message.includes('x'.repeat(1001)), '单行诊断不能无限增长');
        log('error', error.message);
        return true;
      });
      const output = displayed.join('');
      assert.match(output, /Incorrect Usage: flag provided but not defined: --unsupported/);
      assert.match(output, /Final diagnostic:/);
      assert.ok(!output.includes(token));
      assert.equal(exits.length, 0, '启动失败由 startTunnel 抛出，不重复回调运行期退出');
    } finally {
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
  await writeFile(binary, fakeCloudflared(), { mode: 0o700 });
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

async function retryFixture(t: TestContext, failures: number, error: string, exitCode = 1) {
  const directory = await mkdtemp(join(tmpdir(), 'app-server2mcp-retry-'));
  t.after(() => rm(directory, { recursive: true, force: true }));
  const binary = join(directory, 'cloudflared');
  const counter = join(directory, 'attempts');
  const script = `#!${process.execPath}
const fs = require('node:fs');
const http = require('node:http');
const counter = ${JSON.stringify(counter)};
const attempt = fs.existsSync(counter) ? Number(fs.readFileSync(counter, 'utf8')) + 1 : 1;
fs.writeFileSync(counter, String(attempt));
if (attempt <= ${failures}) {
  console.error(JSON.stringify({ level: 'error', message: ${JSON.stringify(error)} }));
  process.exitCode = ${exitCode};
} else {
  console.error('https://retry-success.trycloudflare.com');
  http.createServer((req, res) => { res.writeHead(200); res.end(); }).listen(0, '127.0.0.1', function () {
    console.error(JSON.stringify({ level: 'info', message: 'Starting metrics server on 127.0.0.1:' + this.address().port + '/metrics' }));
  });
}
`;
  await writeFile(binary, script, { mode: 0o700 });
  return { binary, attempts: async () => Number(await readFile(counter, 'utf8')) };
}

function retryLogger() {
  const messages: string[] = [];
  const displayed: string[] = [];
  const defaultLog = createLogger({
    verbose: false, format: 'pretty', secrets: [], write: (text) => displayed.push(text),
  });
  function log(source: string, message: string): void {
    messages.push(message);
    defaultLog(source, message);
  }
  return { log, messages, displayed };
}

const provisioning429 = 'quick tunnel provisioning failed with status 429';

test('临时隧道前两次被限流后立即重试并正常就绪', {
  skip: process.platform === 'win32',
}, async (t) => {
  const fixture = await retryFixture(t, 2, provisioning429);
  const logs = retryLogger();
  const exits: Error[] = [];
  const tunnel = await startTunnel({
    binary: fixture.binary, port: 4783, log: logs.log, onExit: (error) => exits.push(error),
  });
  try {
    assert.equal(tunnel.url, 'https://retry-success.trycloudflare.com');
    assert.equal(await fixture.attempts(), 3);
    assert.equal(logs.messages.filter((message) => /warn/i.test(message) && message.includes('重试')).length, 2);
    assert.match(logs.displayed.join(''), /429/);
    assert.match(logs.displayed.join(''), /立即重试/);
    assert.equal(exits.length, 0);
  } finally {
    await tunnel.stop();
  }
});

for (const configuredRetries of [undefined, 2, 0]) {
  const limit = configuredRetries ?? 10;
  test(`临时隧道连续 429 ${configuredRetries === undefined ? '默认' : '显式配置'}重试 ${limit} 次后报错`, {
    skip: process.platform === 'win32',
  }, async (t) => {
    const fixture = await retryFixture(t, 100, provisioning429);
    const logs = retryLogger();
    await assert.rejects(startTunnel({
      binary: fixture.binary, port: 4783, log: logs.log,
      ...(configuredRetries === undefined ? {} : { retries: configuredRetries }),
      onExit: () => assert.fail('启动阶段失败应直接抛出'),
    }), (error: unknown) => {
      assert.ok(error instanceof Error);
      assert.match(error.message, /429/);
      assert.match(error.message, /限流|请求过多/);
      assert.match(error.message, /quick tunnel provisioning failed with status 429/);
      return true;
    });
    assert.equal(await fixture.attempts(), limit + 1);
    const retries = logs.messages.filter((message) => /warn/i.test(message) && message.includes('重试'));
    assert.equal(retries.length, limit);
    for (const [index, message] of retries.entries()) {
      assert.match(message, /立即重试/);
      assert.ok(message.includes(`第 ${index + 1}/${limit} 次`));
    }
  });
}

test('收到立即重试提示时取消启动不会再创建 cloudflared 进程', {
  skip: process.platform === 'win32',
}, async (t) => {
  const fixture = await retryFixture(t, 100, provisioning429);
  const controller = new AbortController();
  let retries = 0;
  await assert.rejects(startTunnel({
    binary: fixture.binary, port: 4783, signal: controller.signal,
    log: (_, message) => {
      if (/warn/i.test(message) && message.includes('重试')) {
        retries++;
        controller.abort();
      }
    },
    onExit: () => assert.fail('主动取消不应回调运行期退出'),
  }), { name: 'AbortError' });
  assert.equal(retries, 1);
  assert.equal(await fixture.attempts(), 1);
});

test('其他启动错误不会被 429 策略重复执行', {
  skip: process.platform === 'win32',
}, async (t) => {
  const failure = 'quick tunnel provisioning failed with status 503';
  const fixture = await retryFixture(t, 100, failure);
  const logs = retryLogger();
  await assert.rejects(startTunnel({
    binary: fixture.binary, port: 4783, log: logs.log,
    onExit: () => assert.fail('启动阶段失败应直接抛出'),
  }), (error: unknown) => {
    assert.ok(error instanceof Error);
    assert.ok(error.message.includes(failure));
    return true;
  });
  assert.equal(await fixture.attempts(), 1);
  assert.equal(logs.messages.filter((message) => /warn/i.test(message) && message.includes('重试')).length, 0);
});

for (const named of [false, true]) {
  test(`${named ? '固定隧道' : '零退出码'}的 429 文本不会触发临时隧道重试`, {
    skip: process.platform === 'win32',
  }, async (t) => {
    const fixture = await retryFixture(t, 100, provisioning429, named ? 1 : 0);
    const logs = retryLogger();
    await assert.rejects(startTunnel({
      binary: fixture.binary, port: 4783, log: logs.log,
      token: named ? 'test-tunnel-token' : undefined,
      publicUrl: named ? 'https://codex.example.com' : undefined,
      onExit: () => assert.fail('启动阶段失败应直接抛出'),
    }), /quick tunnel provisioning failed with status 429/);
    assert.equal(await fixture.attempts(), 1);
    assert.equal(logs.messages.filter((message) => /warn/i.test(message) && message.includes('重试')).length, 0);
  });
}
