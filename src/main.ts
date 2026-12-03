#!/usr/bin/env node
import { existsSync } from 'node:fs';
import { loadEnvFile } from 'node:process';
import { CodexBridge } from './bridge.js';
import { help, readConfig } from './config.js';
import { startHttp } from './http.js';
import { McpTools } from './mcp.js';
import { createLogger, renderConnectionInfo } from './logging.js';
import { loadProtocol } from './schema.js';
import { startTunnel } from './tunnel.js';
import { readTunnelConfig, runTunnelCommand } from './tunnel-config.js';

async function main(): Promise<void> {
  const args = process.argv.slice(2).filter((arg, index) => !(index === 0 && arg === '--'));
  if (args[0] !== 'tunnel' && (args.includes('--help') || args.includes('-h'))) {
    process.stdout.write(help);
    return;
  }
  if (existsSync('.env')) loadEnvFile('.env');
  if (args[0] === 'tunnel') {
    process.stdout.write(await runTunnelCommand(args.slice(1), process.env));
    return;
  }
  const config = readConfig(process.env, args, await readTunnelConfig(process.env));
  const log = createLogger({
    verbose: config.verbose, format: config.logFormat,
    secrets: [config.authToken, config.tunnelToken, config.oauthClient?.secret]
      .filter((value): value is string => Boolean(value)),
    write: (text) => { process.stdout.write(text); },
  });
  const cleanup: (() => Promise<void>)[] = [];
  const abort = new AbortController();
  let stopping: Promise<void> | undefined;
  let interrupted = false;
  function shutdown(error?: Error): Promise<void> {
    if (error) {
      log('error', error.message);
      process.exitCode = 1;
    }
    interrupted = true;
    abort.abort();
    stopping ??= (async () => {
      for (const stop of [...cleanup].reverse()) {
        try { await stop(); } catch (error) {
          log('shutdown', String(error));
          process.exitCode = 1;
        }
      }
    })();
    return stopping;
  }
  const onSignal = (): void => { void shutdown(); };
  process.once('SIGINT', onSignal);
  process.once('SIGTERM', onSignal);
  const checkInterrupted = (): void => {
    if (interrupted) throw new Error('启动已中止');
  };

  try {
    const catalog = await loadProtocol({
      codexBin: config.codexBin, cwd: config.cwd, experimental: config.experimental, log, signal: abort.signal,
    });
    checkInterrupted();
    const bridge = new CodexBridge({
      binary: config.codexBin, cwd: config.cwd, args: config.codexArgs,
      experimental: config.experimental, eventCapacity: config.eventCapacity,
      log, onExit: (error) => { void shutdown(error); },
    });
    cleanup.push(() => bridge.stop());
    await bridge.start();
    checkInterrupted();
    const tools = new McpTools(bridge, catalog);
    const http = await startHttp({
      port: config.port, token: config.authToken, allowedOrigins: config.allowedOrigins, tools, log,
      authMode: config.authMode, oauthClient: config.oauthClient,
    });
    cleanup.push(() => http.stop());
    if (interrupted) { await http.stop(); checkInterrupted(); }
    const path = config.authMode === 'url' ? `/mcp/${encodeURIComponent(config.authToken)}` : '/mcp';
    const localUrl = `http://127.0.0.1:${http.port}${path}`;
    let url = localUrl;
    if (config.tunnel) {
      const tunnel = await startTunnel({
        binary: config.cloudflaredBin, port: http.port, token: config.tunnelToken,
        publicUrl: config.publicUrl, log, signal: abort.signal, onExit: (error) => { void shutdown(error); },
        retries: config.tunnelRetries, protocol: config.tunnelProtocol,
      });
      cleanup.push(() => tunnel.stop());
      if (interrupted) { await tunnel.stop(); checkInterrupted(); }
      http.allowOrigin(tunnel.url);
      http.setPublicUrl(tunnel.url);
      url = `${tunnel.url}${path}`;
    }
    process.stdout.write(renderConnectionInfo({
      url, localUrl: config.authMode === 'oauth' ? undefined : localUrl,
      authToken: config.authToken, authMode: config.authMode, format: config.logFormat,
    }));
  } catch (error) {
    if (interrupted) await shutdown();
    else await shutdown(error instanceof Error ? error : new Error(String(error)));
  }
}

void main().catch((error: unknown) => {
  process.stdout.write(`${JSON.stringify({ source: 'error', message: error instanceof Error ? error.message : String(error) })}\n`);
  process.exitCode = 1;
});
