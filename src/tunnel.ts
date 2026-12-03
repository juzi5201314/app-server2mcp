import { mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createInterface } from 'node:readline';
import { setTimeout as delay } from 'node:timers/promises';
import { ManagedProcess } from './process.js';
import type { Log } from './types.js';

export interface TunnelOptions {
  binary: string;
  port: number;
  token?: string;
  publicUrl?: string;
  retries?: number;
  protocol?: 'auto' | 'quic' | 'http2';
  signal?: AbortSignal;
  log: Log;
  onExit: (error: Error) => void;
}

export function parseTunnelLog(line: string): { url?: string; metricsUrl?: string; rateLimited: boolean } {
  const url = line.match(/https:\/\/(?!api\.)[a-z0-9-]+\.trycloudflare\.com(?=[\s"/]|$)/)?.[0];
  const metrics = line.includes('Starting metrics server')
    ? line.match(/127\.0\.0\.1:(\d+)\/metrics/)?.[1]
    : undefined;
  const rateLimited = /\bquick tunnel provisioning failed with status 429(?=[:\s"\\]|$)/i.test(line);
  return { url, metricsUrl: metrics ? `http://127.0.0.1:${metrics}/ready` : undefined, rateLimited };
}

interface Tunnel {
  url: string;
  stop(): Promise<void>;
}

class TunnelRateLimitError extends Error {}

export async function startTunnel(options: TunnelOptions): Promise<Tunnel> {
  const maxRetries = options.retries ?? 10;
  for (let retries = 0; ; retries++) {
    try {
      return await startTunnelAttempt(options);
    } catch (error) {
      if (!(error instanceof TunnelRateLimitError) || options.signal?.aborted) throw error;
      if (retries === maxRetries) {
        error.message = `Cloudflare 临时隧道创建被限流（HTTP 429）：已重试 ${retries} 次，达到配置上限，请稍后重试或使用固定隧道。\n${error.message}`;
        throw error;
      }
      options.log('cloudflared', `WARN Cloudflare 临时隧道创建被限流（HTTP 429，请求过于频繁）；立即重试（第 ${retries + 1}/${maxRetries} 次）`);
    }
  }
}

async function startTunnelAttempt(options: TunnelOptions): Promise<Tunnel> {
  options.signal?.throwIfAborted();
  if (options.token && !options.publicUrl) {
    throw new Error('固定隧道需要配置 publicUrl，并在 Cloudflare 中设置域名到本地端口的路由');
  }

  const directory = await mkdtemp(join(tmpdir(), 'app-server2mcp-tunnel-'));
  let child: ManagedProcess | undefined;
  const abort = new AbortController();
  let ready = false;
  let stopping = false;
  let rateLimited = false;
  // 首 8 行保留 CLI 参数错误，尾 12 行保留退出原因；每行最多 1000 字符，总存储有界。
  const firstLines: string[] = [];
  const lastLines: string[] = [];
  let omitted = false;
  const secrets = options.token ? [...new Set([
    options.token, encodeURIComponent(options.token), JSON.stringify(options.token).slice(1, -1),
  ])].sort((a, b) => b.length - a.length) : [];
  function redact(text: string): string {
    for (const secret of secrets) text = text.replaceAll(secret, '[已隐藏]');
    return text;
  }
  function diagnose(error: Error): Error {
    const lines = [...firstLines, ...(omitted ? ['…中间输出已省略…'] : []), ...lastLines];
    error.message = redact(error.message);
    if (lines.length) error.message += `\ncloudflared 诊断输出：\n${lines.join('\n')}`;
    return error;
  }
  let stopPromise: Promise<void> | undefined;
  const stop = (): Promise<void> => stopPromise ??= (async () => {
    stopping = true;
    abort.abort();
    options.signal?.removeEventListener('abort', onAbort);
    try { await child?.stop(); }
    finally { await rm(directory, { recursive: true, force: true }); }
  })();
  const onAbort = () => {
    abort.abort(options.signal?.reason);
    void stop().catch(options.onExit);
  };
  options.signal?.addEventListener('abort', onAbort, { once: true });

  try {
    options.signal?.throwIfAborted();
    const config = join(directory, 'config.yml');
    // 显式空配置隔离用户已有的 named tunnel/ingress 设置，不改动用户配置。喵~
    await writeFile(config, '{}\n', { mode: 0o600 });
    abort.signal.throwIfAborted();
    const args = [
      'tunnel', '--config', config, '--no-autoupdate', '--loglevel', 'info',
      '--output', 'json', '--metrics', '127.0.0.1:0', '--grace-period', '2s',
    ];
    if (options.protocol) args.push('--protocol', options.protocol);
    const env = { ...process.env };
    delete env.MCP_AUTH_TOKEN;
    // 隧道模式和凭据完全由项目配置决定，避免继承 shell 中的另一条隧道。喵~
    for (const name of Object.keys(env)) {
      if (name.startsWith('TUNNEL_')) delete env[name];
    }
    if (options.token) {
      args.push('run');
      env.TUNNEL_TOKEN = options.token;
    } else {
      args.push('--url', `http://127.0.0.1:${options.port}`);
    }

    let rejectExit!: (error: Error) => void;
    const failed = new Promise<never>((_, reject) => { rejectExit = reject; });
    void failed.catch(() => undefined);
    child = new ManagedProcess({
      binary: options.binary,
      args,
      env,
      onExit(error) {
        void child!.exited.then(({ code }) => {
          const failure = !options.token && !ready && rateLimited && code !== null && code !== 0
            ? new TunnelRateLimitError(error.message) : error;
          rejectExit(failure);
          if (ready && !stopping) options.onExit(diagnose(failure));
        });
      },
    });
    let url = options.token ? options.publicUrl : undefined;
    let metricsUrl: string | undefined;
    const readers = [child.stdout, child.stderr].map((input) => createInterface({ input }));
    for (const reader of readers) {
      reader.on('line', (line: string) => {
        const safeLine = redact(line);
        if (safeLine.trim()) {
          const bounded = safeLine.length > 1000 ? `${safeLine.slice(0, 999)}…` : safeLine;
          if (firstLines.length < 8) firstLines.push(bounded);
          else {
            if (lastLines.length === 12) { lastLines.shift(); omitted = true; }
            lastLines.push(bounded);
          }
        }
        options.log('cloudflared', safeLine);
        const parsed = parseTunnelLog(line);
        if (parsed.rateLimited) rateLimited = true;
        if (!options.token && parsed.url) { url = parsed.url; rateLimited = false; }
        if (parsed.metricsUrl) metricsUrl = parsed.metricsUrl;
      });
    }
    const waitReady = async (): Promise<string> => {
      await child!.start();
      const deadline = Date.now() + 60_000;
      while (Date.now() < deadline) {
        abort.signal.throwIfAborted();
        if (url && metricsUrl) {
          try {
            const response = await fetch(metricsUrl, {
              signal: AbortSignal.any([abort.signal, AbortSignal.timeout(1_000)]),
            });
            await response.body?.cancel();
            if (response.status === 200) return url;
          } catch (error) {
            if (abort.signal.aborted) throw error;
          }
        }
        await delay(200, undefined, { signal: abort.signal });
      }
      throw new Error('Cloudflare Tunnel 在 60 秒内未就绪，请检查网络和隧道配置');
    };
    const publicUrl = await Promise.race([waitReady(), failed]);
    ready = true;
    return { url: publicUrl, stop };
  } catch (error) {
    await stop();
    if (!options.signal?.aborted && error instanceof Error) throw diagnose(error);
    throw error;
  }
}
