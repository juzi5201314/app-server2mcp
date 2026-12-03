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
  signal?: AbortSignal;
  log: Log;
  onExit: (error: Error) => void;
}

export function parseTunnelLog(line: string): { url?: string; metricsUrl?: string } {
  const url = line.match(/https:\/\/(?!api\.)[a-z0-9-]+\.trycloudflare\.com(?=[\s"/]|$)/)?.[0];
  const metrics = line.includes('Starting metrics server')
    ? line.match(/127\.0\.0\.1:(\d+)\/metrics/)?.[1]
    : undefined;
  return { url, metricsUrl: metrics ? `http://127.0.0.1:${metrics}/ready` : undefined };
}

export async function startTunnel(options: TunnelOptions): Promise<{
  url: string;
  stop(): Promise<void>;
}> {
  options.signal?.throwIfAborted();
  if (options.token && !options.publicUrl) {
    throw new Error('固定隧道需要配置 publicUrl，并在 Cloudflare 中设置域名到本地端口的路由');
  }

  const directory = await mkdtemp(join(tmpdir(), 'app-server2mcp-tunnel-'));
  let child: ManagedProcess | undefined;
  const abort = new AbortController();
  let ready = false;
  let stopping = false;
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
        rejectExit(error);
        if (ready && !stopping) options.onExit(error);
      },
    });
    let url = options.token ? options.publicUrl : undefined;
    let metricsUrl: string | undefined;
    const readers = [child.stdout, child.stderr].map((input) => createInterface({ input }));
    for (const reader of readers) {
      reader.on('line', (line: string) => {
        options.log('cloudflared', options.token ? line.replaceAll(options.token, '[已隐藏]') : line);
        const parsed = parseTunnelLog(line);
        if (!options.token && parsed.url) url = parsed.url;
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
    throw error;
  }
}
