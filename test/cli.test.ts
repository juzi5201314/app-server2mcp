import assert from 'node:assert/strict';
import { execFile, type ExecFileException } from 'node:child_process';
import { mkdtemp, readFile, rm, stat } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test, { type TestContext } from 'node:test';
import { fileURLToPath } from 'node:url';
import { promisify } from 'node:util';

const execFileAsync = promisify(execFile);
const root = fileURLToPath(new URL('../', import.meta.url));
const entry = fileURLToPath(new URL('../src/main.ts', import.meta.url));
const token = 'private-cli-test-tunnel-token-0123456789';

interface CommandResult {
  code: number;
  stdout: string;
  stderr: string;
}

async function fixture(t: TestContext) {
  const directory = await mkdtemp(join(tmpdir(), 'app-server2mcp-cli-'));
  const configFile = join(directory, 'tunnel.json');
  t.after(() => rm(directory, { recursive: true, force: true }));
  const env = {
    ...process.env,
    APP_SERVER2MCP_CONFIG: configFile,
    CODEX_BIN: join(directory, 'missing-codex'),
    CLOUDFLARED_BIN: join(directory, 'missing-cloudflared'),
    CODEX_CWD: join(directory, 'missing-workspace'),
    PORT: 'invalid-port',
  };
  return {
    configFile,
    async run(args: string[]): Promise<CommandResult> {
      try {
        const result = await execFileAsync(process.execPath, ['--import', 'tsx', entry, ...args], {
          cwd: root, env, timeout: 5000, encoding: 'utf8',
        });
        return { code: 0, stdout: result.stdout, stderr: result.stderr };
      } catch (error) {
        const failure = error as ExecFileException & { stdout: string; stderr: string };
        if (typeof failure.code !== 'number') throw error;
        return { code: failure.code, stdout: failure.stdout, stderr: failure.stderr };
      }
    },
  };
}

function assertNoBackend(result: CommandResult, secrets: string[] = [token]): void {
  const output = result.stdout + result.stderr;
  for (const secret of secrets) assert.equal(output.includes(secret), false, 'CLI 输出不能泄露 token');
  assert.doesNotMatch(output, /"source"\s*:\s*"(?:credentials|ready|codex(?:-schema)?|cloudflared|mcp|bridge)"/);
}

test('真实 CLI 的固定隧道配置、查看和清除独立于后端运行环境', async (t) => {
  const { run, configFile } = await fixture(t);
  const configured = await run(['tunnel', 'configure', '--token', token, '--public-url', 'https://codex.example.com/']);
  assert.equal(configured.code, 0, configured.stdout + configured.stderr);
  assertNoBackend(configured);
  assert.match(configured.stdout, /已保存/);
  assert.equal(configured.stdout.includes(configFile), true);
  assert.deepEqual(JSON.parse(await readFile(configFile, 'utf8')), {
    token, publicUrl: 'https://codex.example.com',
  });

  const shown = await run(['tunnel', 'show']);
  assert.equal(shown.code, 0, shown.stdout + shown.stderr);
  assertNoBackend(shown);
  assert.match(shown.stdout, /https:\/\/codex\.example\.com/);
  assert.match(shown.stdout, /已配置/);

  const cleared = await run(['tunnel', 'clear']);
  assert.equal(cleared.code, 0, cleared.stdout + cleared.stderr);
  assertNoBackend(cleared);
  assert.match(cleared.stdout, /已清除/);
  await assert.rejects(stat(configFile), { code: 'ENOENT' });
});

test('主命令及隧道子命令帮助无需 Codex、cloudflared 或有效工作目录', async (t) => {
  const { run, configFile } = await fixture(t);
  const cases = [
    { args: ['--help'], expected: /--codex-bin/ },
    { args: ['tunnel', '--help'], expected: /tunnel configure/ },
    { args: ['tunnel', 'configure', '--help'], expected: /--token <token> --public-url/ },
    { args: ['tunnel', 'show', '--help'], expected: /tunnel show/ },
    { args: ['tunnel', 'clear', '--help'], expected: /tunnel clear/ },
  ];
  const results = await Promise.all(cases.map(async ({ args, expected }) => ({ result: await run(args), expected })));
  for (const { result, expected } of results) {
    assert.equal(result.code, 0, result.stdout + result.stderr);
    assertNoBackend(result);
    assert.match(result.stdout, expected);
  }
  await assert.rejects(stat(configFile), { code: 'ENOENT' });
});

test('配置命令的缺参及无效 token 返回非零退出码且不泄露凭据', async (t) => {
  const { run, configFile } = await fixture(t);
  const invalidToken = 'private invalid tunnel token';
  const cases = [
    { args: ['tunnel', 'configure'], expected: /必须同时提供 --token 和 --public-url/ },
    { args: ['tunnel', 'configure', '--token', token], expected: /必须同时提供 --token 和 --public-url/ },
    {
      args: ['tunnel', 'configure', '--token', invalidToken, '--public-url', 'https://codex.example.com'],
      expected: /token.*非空且不含空白/,
    },
  ];
  for (const { args, expected } of cases) {
    const result = await run(args);
    assert.notEqual(result.code, 0);
    assertNoBackend(result, [token, invalidToken]);
    assert.match(result.stdout + result.stderr, expected);
  }
  await assert.rejects(stat(configFile), { code: 'ENOENT' });
});
