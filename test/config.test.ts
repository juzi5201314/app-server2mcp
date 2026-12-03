import assert from 'node:assert/strict';
import { resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import test from 'node:test';
import { readConfig } from '../src/config.js';

const token = 'test-token-with-at-least-thirty-two-characters';

test('默认生成本机访问凭据，命令行配置优先于环境变量', () => {
  const defaults = readConfig({}, []);
  assert.match(defaults.authToken, /^[A-Za-z0-9_-]{43}$/);
  assert.equal(defaults.tunnel, true);

  const config = readConfig({
    PORT: '3001', MCP_AUTH_TOKEN: token, CODEX_ARGS: '["--enable","old-feature"]',
    CODEX_EXPERIMENTAL: 'false', ALLOWED_ORIGINS: 'https://example.com/, http://localhost:8080',
  }, ['--port', '4321', '--no-tunnel', '--experimental', '--codex-arg=--enable', '--codex-arg=new-feature']);
  assert.equal(config.port, 4321);
  assert.equal(config.authToken, token);
  assert.equal(config.tunnel, false);
  assert.equal(config.experimental, true);
  assert.deepEqual(config.codexArgs, ['--enable', 'new-feature']);
  assert.deepEqual(config.allowedOrigins, ['https://example.com', 'http://localhost:8080']);
});

test('拒绝无效端口、事件容量、布尔值和访问令牌', () => {
  for (const port of ['0', '65536', '1.5', '3000abc']) {
    assert.throws(() => readConfig({ PORT: port }, []), /PORT/);
  }
  assert.throws(() => readConfig({ EVENT_CAPACITY: '0' }, []), /EVENT_CAPACITY/);
  assert.throws(() => readConfig({ TUNNEL_ENABLED: 'yes' }, []), /TUNNEL_ENABLED/);
  assert.throws(() => readConfig({ CODEX_EXPERIMENTAL: '1' }, []), /CODEX_EXPERIMENTAL/);
  for (const invalid of ['short', 'a'.repeat(31), `${'a'.repeat(32)} `, '中'.repeat(32)]) {
    assert.throws(() => readConfig({ MCP_AUTH_TOKEN: invalid }, []), /MCP_AUTH_TOKEN/);
  }
});

test('固定隧道必须同时配置 token 与 HTTPS origin，拒绝 URL 中的路径及凭据', () => {
  assert.throws(() => readConfig({ CLOUDFLARE_TUNNEL_TOKEN: 'cloudflare-token' }, []), /PUBLIC_URL/);
  assert.throws(() => readConfig({ PUBLIC_URL: 'https://codex.example.com' }, []), /CLOUDFLARE_TUNNEL_TOKEN/);
  for (const publicUrl of [
    'http://codex.example.com', 'https://codex.example.com/mcp',
    'https://user:password@codex.example.com', 'https://codex.example.com?token=secret',
  ]) {
    assert.throws(() => readConfig({
      CLOUDFLARE_TUNNEL_TOKEN: 'cloudflare-token', PUBLIC_URL: publicUrl,
    }, []), /HTTPS|origin/);
  }
  const config = readConfig({
    CLOUDFLARE_TUNNEL_TOKEN: 'cloudflare-token', PUBLIC_URL: 'https://codex.example.com/',
  }, []);
  assert.equal(config.publicUrl, 'https://codex.example.com');
  assert.equal(config.tunnelToken, 'cloudflare-token');
});

test('拒绝覆盖受管传输的 Codex 参数、非字符串参数和非目录工作路径', () => {
  for (const arg of ['--listen', '--listen=ws://127.0.0.1:5000', '--stdio']) {
    assert.throws(() => readConfig({ CODEX_ARGS: JSON.stringify([arg]) }, []), /不能覆盖/);
  }
  assert.throws(() => readConfig({ CODEX_ARGS: '[12]' }, []), /字符串/);
  assert.throws(() => readConfig({ CODEX_ARGS: '{}' }, []), /字符串/);
  assert.throws(() => readConfig({ CODEX_ARGS: '[' }, []), SyntaxError);
  assert.throws(() => readConfig({ CODEX_CWD: fileURLToPath(import.meta.url) }, []), /目录/);
});

test('所有新增命令行配置覆盖环境变量与保存的隧道配置', () => {
  const cwd = fileURLToPath(new URL('.', import.meta.url));
  const cliToken = 'cli-auth-token-with-at-least-thirty-two-characters';
  const config = readConfig({
    CODEX_CWD: process.cwd(), CODEX_BIN: 'env-codex', CLOUDFLARED_BIN: 'env-cloudflared',
    MCP_AUTH_TOKEN: token, CLOUDFLARE_TUNNEL_TOKEN: 'env-tunnel-token',
    PUBLIC_URL: 'https://env.example.com', EVENT_CAPACITY: '200',
    ALLOWED_ORIGINS: 'https://env.example.com', TUNNEL_ENABLED: 'false', CODEX_EXPERIMENTAL: 'true',
  }, [
    '--cwd', cwd, '--codex-bin', 'cli-codex', '--cloudflared-bin', 'cli-cloudflared',
    '--auth-token', cliToken, '--tunnel-token', 'cli-tunnel-token',
    '--public-url', 'https://cli.example.com/', '--event-capacity', '300',
    '--allowed-origin', 'https://first.example.com/', '--allowed-origin', 'http://localhost:8081',
    '--tunnel', '--no-experimental',
  ], { token: 'saved-tunnel-token', publicUrl: 'https://saved.example.com' });
  assert.equal(config.cwd, resolve(cwd));
  assert.equal(config.codexBin, 'cli-codex');
  assert.equal(config.cloudflaredBin, 'cli-cloudflared');
  assert.equal(config.authToken, cliToken);
  assert.equal(config.tunnelToken, 'cli-tunnel-token');
  assert.equal(config.publicUrl, 'https://cli.example.com');
  assert.equal(config.eventCapacity, 300);
  assert.deepEqual(config.allowedOrigins, ['https://first.example.com', 'http://localhost:8081']);
  assert.equal(config.tunnel, true);
  assert.equal(config.experimental, false);
});

test('命令行显式访问令牌不会被当成自动生成的令牌', () => {
  const config = readConfig({}, ['--auth-token', token]);
  assert.equal(config.authToken, token);
});

test('相对可执行文件路径基于启动目录解析，不随 Codex 工作目录变化', () => {
  const cwd = fileURLToPath(new URL('.', import.meta.url));
  const cli = readConfig({}, [
    '--cwd', cwd, '--codex-bin', './bin/codex', '--cloudflared-bin', 'tools/cloudflared',
  ]);
  assert.equal(cli.cwd, resolve(cwd));
  assert.equal(cli.codexBin, resolve('bin/codex'));
  assert.equal(cli.cloudflaredBin, resolve('tools/cloudflared'));

  const env = readConfig({
    CODEX_CWD: cwd, CODEX_BIN: '../tools/codex', CLOUDFLARED_BIN: './tools/cloudflared',
  }, []);
  assert.equal(env.codexBin, resolve('../tools/codex'));
  assert.equal(env.cloudflaredBin, resolve('tools/cloudflared'));

  const bare = readConfig({ CODEX_BIN: 'codex-custom', CLOUDFLARED_BIN: 'cloudflared-custom' }, []);
  assert.equal(bare.codexBin, 'codex-custom');
  assert.equal(bare.cloudflaredBin, 'cloudflared-custom');
});

test('保存的固定隧道可直接加载，环境变量和命令行分别覆盖对应字段', () => {
  const saved = { token: 'saved-tunnel-token', publicUrl: 'https://saved.example.com/' };
  const restored = readConfig({}, [], saved);
  assert.equal(restored.tunnelToken, saved.token);
  assert.equal(restored.publicUrl, 'https://saved.example.com');
  assert.equal(restored.tunnel, true);

  const environment = readConfig({
    CLOUDFLARE_TUNNEL_TOKEN: 'env-tunnel-token', PUBLIC_URL: 'https://env.example.com',
  }, [], saved);
  assert.equal(environment.tunnelToken, 'env-tunnel-token');
  assert.equal(environment.publicUrl, 'https://env.example.com');

  const partial = readConfig({ CLOUDFLARE_TUNNEL_TOKEN: 'env-tunnel-token' }, [
    '--public-url', 'https://cli.example.com',
  ], saved);
  assert.equal(partial.tunnelToken, 'env-tunnel-token');
  assert.equal(partial.publicUrl, 'https://cli.example.com');
  const disabled = readConfig({}, ['--no-tunnel'], saved);
  assert.equal(disabled.tunnel, false);
});

test('拒绝同时启用和关闭隧道或实验协议', () => {
  for (const args of [
    ['--tunnel', '--no-tunnel'], ['--no-tunnel', '--tunnel'],
    ['--experimental', '--no-experimental'], ['--no-experimental', '--experimental'],
  ]) {
    assert.throws(() => readConfig({}, args), /冲突|同时/);
  }
});

test('新增命令行选项遵守令牌、容量、origin 与固定隧道校验', () => {
  assert.throws(() => readConfig({}, ['--auth-token', 'short']), /MCP_AUTH_TOKEN|auth-token/);
  for (const capacity of ['0', '1000001', '1.5', '1e3']) {
    assert.throws(() => readConfig({}, ['--event-capacity', capacity]), /EVENT_CAPACITY|event-capacity/);
  }
  assert.throws(() => readConfig({}, ['--allowed-origin', 'https://client.example.com/path']), /origin/);
  assert.throws(() => readConfig({}, ['--tunnel-token', 'token']), /PUBLIC_URL|public-url/);
  assert.throws(() => readConfig({}, ['--public-url', 'https://codex.example.com']), /CLOUDFLARE_TUNNEL_TOKEN|tunnel-token/);
  assert.throws(() => readConfig({}, [
    '--tunnel-token', 'token', '--public-url', 'http://codex.example.com',
  ]), /HTTPS/);
});

test('默认日志简洁，详细输出与 JSON 格式可显式启用并校验', () => {
  const defaults = readConfig({}, []);
  assert.equal(defaults.verbose, false);
  assert.equal(defaults.logFormat, 'pretty');
  const config = readConfig({ LOG_FORMAT: 'json', LOG_VERBOSE: 'false' }, ['--verbose', '--log-format', 'pretty']);
  assert.equal(config.verbose, true);
  assert.equal(config.logFormat, 'pretty');
  assert.equal(readConfig({ LOG_FORMAT: 'json', LOG_VERBOSE: 'true' }, []).verbose, true);
  assert.throws(() => readConfig({}, ['--log-format', 'invalid']), /LOG_FORMAT/);
  assert.throws(() => readConfig({ LOG_VERBOSE: 'yes' }, []), /LOG_VERBOSE/);
});

test('429 默认重试十次，CLI 覆盖环境配置，零次关闭重试并拒绝无效次数', () => {
  assert.equal(readConfig({}, []).tunnelRetries, 10);
  assert.equal(readConfig({ TUNNEL_RETRIES: '4' }, []).tunnelRetries, 4);
  assert.equal(readConfig({ TUNNEL_RETRIES: '4' }, ['--tunnel-retries', '20']).tunnelRetries, 20);
  assert.equal(readConfig({}, ['--tunnel-retries', '0']).tunnelRetries, 0);
  for (const invalid of ['-1', '1.5', 'NaN', 'Infinity', '9007199254740992']) {
    assert.throws(() => readConfig({}, [`--tunnel-retries=${invalid}`]), /TUNNEL_RETRIES/);
    assert.throws(() => readConfig({ TUNNEL_RETRIES: invalid }, []), /TUNNEL_RETRIES/);
  }
});

test('隧道协议默认由 cloudflared 决定，显式 CLI 协议覆盖环境变量', () => {
  assert.equal(readConfig({}, []).tunnelProtocol, undefined);
  assert.equal(readConfig({ TUNNEL_PROTOCOL: 'http2' }, []).tunnelProtocol, 'http2');
  for (const protocol of ['auto', 'quic', 'http2']) {
    assert.equal(readConfig({ TUNNEL_PROTOCOL: 'http2' }, ['--tunnel-protocol', protocol]).tunnelProtocol, protocol);
  }
  assert.throws(() => readConfig({ TUNNEL_PROTOCOL: 'http1' }, []), /TUNNEL_PROTOCOL/);
  assert.throws(() => readConfig({}, ['--tunnel-protocol', 'udp']), /tunnel-protocol/);
});

test('默认使用 OAuth，允许显式切换鉴权模式和预注册客户端', () => {
  assert.equal(readConfig({}, []).authMode, 'oauth');
  assert.equal(readConfig({ MCP_AUTH_MODE: 'bearer' }, ['--auth-mode', 'url']).authMode, 'url');
  assert.equal(readConfig({ MCP_AUTH_MODE: 'bearer' }, []).authMode, 'bearer');
  assert.throws(() => readConfig({}, ['--auth-mode', 'none']), /MCP_AUTH_MODE/);
  assert.throws(() => readConfig({}, ['--oauth-client-id', 'gemini']), /同时配置/);
  const config = readConfig({}, [
    '--oauth-client-id', 'gemini', '--oauth-client-secret', 'client-secret',
    '--oauth-redirect-uri', 'https://client.example/callback',
  ]);
  assert.deepEqual(config.oauthClient, {
    id: 'gemini', secret: 'client-secret', redirectUris: ['https://client.example/callback'],
  });
});
