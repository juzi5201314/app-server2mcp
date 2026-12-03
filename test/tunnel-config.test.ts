import assert from 'node:assert/strict';
import { access, chmod, mkdir, mkdtemp, readFile, readdir, rm, stat, writeFile } from 'node:fs/promises';
import { homedir, tmpdir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { test, type TestContext } from 'node:test';
import { readTunnelConfig, runTunnelCommand, tunnelConfigPath } from '../src/tunnel-config.js';

async function fixture(t: TestContext) {
  const directory = await mkdtemp(join(tmpdir(), 'app-server2mcp-config-test-'));
  t.after(() => rm(directory, { recursive: true, force: true }));
  const path = join(directory, 'private', 'config.json');
  return { directory, path, env: { APP_SERVER2MCP_CONFIG: path } };
}

test('配置路径优先使用显式文件，其次使用平台配置目录', () => {
  assert.equal(tunnelConfigPath({ APP_SERVER2MCP_CONFIG: './local.json', XDG_CONFIG_HOME: '/ignored' }),
    resolve('local.json'));
  assert.equal(tunnelConfigPath({ XDG_CONFIG_HOME: './xdg' }), resolve('xdg/app-server2mcp/config.json'));
  assert.equal(tunnelConfigPath({}), join(homedir(), '.config', 'app-server2mcp', 'config.json'));
  if (process.platform === 'win32') {
    assert.equal(tunnelConfigPath({ APPDATA: './appdata' }), resolve('appdata/app-server2mcp/config.json'));
  }
  assert.throws(() => tunnelConfigPath({ APP_SERVER2MCP_CONFIG: '  ' }), /非空文件路径/);
});

test('保存完整配置并规范化域名；输出从不回显 token', async (t) => {
  const { path, env } = await fixture(t);
  assert.equal(await readTunnelConfig(env), undefined);
  const token = 'secret-first-tunnel-token';
  const output = await runTunnelCommand([
    'configure', '--token', token, '--public-url', 'https://CODEX.example.com:443/',
  ], env);
  assert.deepEqual(await readTunnelConfig(env), { token, publicUrl: 'https://codex.example.com' });
  assert.deepEqual(JSON.parse(await readFile(path, 'utf8')), { token, publicUrl: 'https://codex.example.com' });
  for (const text of [output, await runTunnelCommand(['show'], env)]) {
    assert.ok(text.includes(path));
    assert.ok(text.includes('https://codex.example.com'));
    assert.ok(text.includes('已配置'));
    assert.equal(text.includes(token), false);
  }
  if (process.platform !== 'win32') {
    assert.equal((await stat(dirname(path))).mode & 0o777, 0o700);
    assert.equal((await stat(path)).mode & 0o777, 0o600);
  }
});

test('原子覆盖配置且不留下临时文件，覆盖后权限恢复为 0600', async (t) => {
  const { path, env } = await fixture(t);
  await runTunnelCommand(['configure', '--token', 'old-token', '--public-url', 'https://old.example'], env);
  await chmod(path, 0o644);
  await runTunnelCommand(['configure', '--token', 'new-token', '--public-url', 'https://new.example'], env);
  assert.deepEqual(await readTunnelConfig(env), { token: 'new-token', publicUrl: 'https://new.example' });
  assert.deepEqual(await readdir(dirname(path)), ['config.json']);
  if (process.platform !== 'win32') assert.equal((await stat(path)).mode & 0o777, 0o600);
});

test('非法输入不覆盖已有配置，也不泄露输入内容', async (t) => {
  const { env } = await fixture(t);
  const saved = { token: 'saved-token', publicUrl: 'https://saved.example' };
  await runTunnelCommand(['configure', '--token', saved.token, '--public-url', saved.publicUrl], env);
  const invalidUrls = [
    'http://example.com', 'https://example.com/mcp', 'https://example.com/a/..',
    'https://example.com?token=private-value', 'https://example.com#private-value',
    'https://private-value@example.com', 'https://@example.com', 'https://example.com?',
    'https:example.com', 'https://example.com\\', ' https://example.com', 'private-value',
  ];
  for (const publicUrl of invalidUrls) {
    await assert.rejects(runTunnelCommand(['configure', '--token', 'private-value', '--public-url', publicUrl], env),
      (error: unknown) => error instanceof Error && /HTTPS origin/.test(error.message) && !error.message.includes('private-value'));
  }
  for (const token of ['', 'secret value', 'secret\nvalue', ' secret']) {
    await assert.rejects(runTunnelCommand(['configure', '--token', token, '--public-url', saved.publicUrl], env), /不含空白/);
  }
  for (const args of [
    ['configure'], ['configure', '--public-url', saved.publicUrl],
    ['configure', '--token', 'private-value'], ['configure', '--private-value'],
    ['show', 'private-value'], ['unknown-private-value'],
  ]) {
    await assert.rejects(runTunnelCommand(args, { ...env, CLOUDFLARE_TUNNEL_TOKEN: 'private-value' }),
      (error: unknown) => error instanceof Error && !error.message.includes('private-value'));
  }
  assert.deepEqual(await readTunnelConfig(env), saved);
});

test('损坏 JSON 和错误结构明确报错，不回显凭据或静默忽略', async (t) => {
  const { path, env } = await fixture(t);
  await mkdir(dirname(path));
  await writeFile(path, '{"token":"private-value",');
  await assert.rejects(readTunnelConfig(env),
    (error: unknown) => error instanceof Error && /有效 JSON/.test(error.message) && !error.message.includes('private-value'));
  for (const value of [
    null, [], { token: 'private-value' },
    { token: 'private-value', publicUrl: 'https://codex.example', extra: true },
    { token: 42, publicUrl: 'https://codex.example' },
    { token: 'private-value', publicUrl: 'http://codex.example' },
  ]) {
    await writeFile(path, JSON.stringify(value));
    await assert.rejects(runTunnelCommand(['show'], env),
      (error: unknown) => error instanceof Error && !error.message.includes('private-value'));
  }
  await rm(path);
  await mkdir(path);
  await assert.rejects(readTunnelConfig(env), { code: 'EISDIR' });
});

test('clear 只删配置文件，保留目录与相邻文件，重复执行成功', async (t) => {
  const { path, env } = await fixture(t);
  await runTunnelCommand(['configure', '--token', 'private-value', '--public-url', 'https://codex.example'], env);
  const neighbor = join(dirname(path), 'unrelated.txt');
  await writeFile(neighbor, '保留');
  assert.equal((await runTunnelCommand(['clear'], env)).includes('private-value'), false);
  await assert.rejects(access(path), { code: 'ENOENT' });
  assert.equal(await readFile(neighbor, 'utf8'), '保留');
  assert.ok((await stat(dirname(path))).isDirectory());
  await runTunnelCommand(['clear'], env);
  assert.equal(await readTunnelConfig(env), undefined);
  assert.match(await runTunnelCommand(['show'], env), /未配置/);
});

test('帮助不会创建配置目录', async (t) => {
  const { path, env } = await fixture(t);
  for (const args of [[], ['--help'], ['configure', '--help'], ['show', '--help'], ['clear', '--help']]) {
    assert.match(await runTunnelCommand(args, env), /configure --token/);
  }
  await assert.rejects(access(dirname(path)), { code: 'ENOENT' });
});
