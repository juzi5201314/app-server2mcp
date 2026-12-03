import { randomUUID } from 'node:crypto';
import { mkdir, readFile, rename, rm, writeFile } from 'node:fs/promises';
import { homedir } from 'node:os';
import { basename, dirname, join, resolve } from 'node:path';
import { parseArgs } from 'node:util';

export interface SavedTunnel {
  token: string;
  publicUrl: string;
}

const tunnelHelp = `固定 Cloudflare Tunnel 配置：
  app-server2mcp tunnel configure --token <token> --public-url <https-origin>
  app-server2mcp tunnel show
  app-server2mcp tunnel clear
  app-server2mcp tunnel --help

configure 保存固定隧道凭据和公网域名；show 不显示凭据；clear 仅删除配置文件。
在 Cloudflare 中配置该域名到本地 MCP 服务的路由；这些命令不会启动服务。
APP_SERVER2MCP_CONFIG 可指定配置文件位置。
`;

export function tunnelConfigPath(env: NodeJS.ProcessEnv): string {
  if (env.APP_SERVER2MCP_CONFIG !== undefined) {
    if (!env.APP_SERVER2MCP_CONFIG.trim()) throw new Error('APP_SERVER2MCP_CONFIG 必须是非空文件路径');
    return resolve(env.APP_SERVER2MCP_CONFIG);
  }
  const root = env.XDG_CONFIG_HOME || (process.platform === 'win32' ? env.APPDATA : undefined)
    || join(homedir(), '.config');
  return resolve(root, 'app-server2mcp', 'config.json');
}

function validateTunnel(value: unknown): SavedTunnel {
  if (typeof value !== 'object' || value === null || Array.isArray(value)
    || Object.keys(value).length !== 2 || !('token' in value) || !('publicUrl' in value)) {
    throw new Error('隧道配置必须且只能包含 token 和 publicUrl');
  }
  if (typeof value.token !== 'string' || !value.token || /\s/u.test(value.token)) {
    throw new Error('隧道 token 必须是非空且不含空白的字符串');
  }
  // 检查原始形式，避免 URL 解析器把带路径或反斜线的输入归一化成 origin。喵~
  const invalidUrl = () => new Error('publicUrl 必须是没有路径、查询参数或凭据的 HTTPS origin');
  if (typeof value.publicUrl !== 'string' || !/^https:\/\/[^/?#@\\\s]+\/?$/iu.test(value.publicUrl)) {
    throw invalidUrl();
  }
  let url: URL;
  try { url = new URL(value.publicUrl); }
  catch { throw invalidUrl(); }
  if (url.protocol !== 'https:' || url.username || url.password || url.pathname !== '/' || url.search || url.hash) {
    throw invalidUrl();
  }
  return { token: value.token, publicUrl: url.origin };
}

export async function readTunnelConfig(env: NodeJS.ProcessEnv): Promise<SavedTunnel | undefined> {
  let content: string;
  try { content = await readFile(tunnelConfigPath(env), 'utf8'); }
  catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') return undefined;
    throw error;
  }
  let value: unknown;
  try { value = JSON.parse(content); }
  catch { throw new Error('隧道配置文件不是有效 JSON，请重新 configure 或 clear'); }
  return validateTunnel(value);
}

async function saveTunnel(path: string, tunnel: SavedTunnel): Promise<void> {
  await mkdir(dirname(path), { recursive: true, mode: 0o700 });
  const temporary = join(dirname(path), `.${basename(path)}.${randomUUID()}.tmp`);
  try {
    // 临时文件与目标在同一目录，rename 原子替换；覆盖时同时恢复凭据文件权限。喵~
    await writeFile(temporary, `${JSON.stringify(tunnel, null, 2)}\n`, { flag: 'wx', mode: 0o600 });
    await rename(temporary, path);
  } finally {
    await rm(temporary, { force: true });
  }
}

export async function runTunnelCommand(args: string[], env: NodeJS.ProcessEnv): Promise<string> {
  if (args.length === 0 || (args.length === 1 && (args[0] === '--help' || args[0] === '-h'))
    || (args.length === 2 && ['configure', 'show', 'clear'].includes(args[0] ?? '')
      && (args[1] === '--help' || args[1] === '-h'))) {
    return tunnelHelp;
  }
  const command = args[0];
  if (command === 'configure') {
    let values: { token?: string; 'public-url'?: string };
    try {
      ({ values } = parseArgs({
        args: args.slice(1), strict: true, allowPositionals: false,
        options: { token: { type: 'string' }, 'public-url': { type: 'string' } },
      }));
    } catch {
      // parseArgs 的原始错误可能包含命令行中的凭据，不直接向用户回显。喵~
      throw new Error('configure 仅接受 --token <token> 与 --public-url <https-origin>');
    }
    if (values.token === undefined || values['public-url'] === undefined) {
      throw new Error('configure 必须同时提供 --token 和 --public-url');
    }
    const tunnel = validateTunnel({ token: values.token, publicUrl: values['public-url'] });
    const path = tunnelConfigPath(env);
    await saveTunnel(path, tunnel);
    return `已保存固定隧道配置。\n配置文件：${path}\n公网地址：${tunnel.publicUrl}\ntoken：已配置（不显示）\n`;
  }
  if ((command !== 'show' && command !== 'clear') || args.length !== 1) {
    throw new Error('隧道命令仅支持 configure、show、clear 和 --help');
  }
  const path = tunnelConfigPath(env);
  if (command === 'clear') {
    await rm(path, { force: true });
    return `已清除固定隧道配置：${path}\n`;
  }
  const tunnel = await readTunnelConfig(env);
  return tunnel
    ? `配置文件：${path}\n公网地址：${tunnel.publicUrl}\ntoken：已配置（不显示）\n`
    : `配置文件：${path}\n公网地址：未配置\ntoken：未配置\n`;
}
