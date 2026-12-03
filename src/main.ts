#!/usr/bin/env node
import { existsSync } from 'node:fs';
import { loadEnvFile } from 'node:process';
import { CodexBridge } from './bridge.js';
import { help, readConfig } from './config.js';
import { startHttp } from './http.js';
import { McpTools } from './mcp.js';
import { loadProtocol } from './schema.js';
import { startTunnel } from './tunnel.js';
import { readTunnelConfig, runTunnelCommand } from './tunnel-config.js';
import type { Log } from './types.js';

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
  const log: Log = (source, message) => {
    for (const secret of [config.authToken, config.tunnelToken]) {
      if (secret) message = message.replaceAll(secret, '[已隐藏]');
    }
    process.stdout.write(`${JSON.stringify({ time: new Date().toISOString(), source, message })}\n`);
  };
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
    });
    cleanup.push(() => http.stop());
    if (interrupted) { await http.stop(); checkInterrupted(); }
    log('mcp', `本地入口：http://127.0.0.1:${http.port}/mcp；已注册 ${tools.tools.length} 个工具`);
    if (config.generatedToken) {
      // 仅在启动时显示新生成的凭据，其余日志一律隐藏此 token。
      process.stdout.write(`${JSON.stringify({ source: 'credentials', MCP_AUTH_TOKEN: config.authToken,
        message: '自动生成的 token 仅对本次进程有效；将它配置为上游 Authorization: Bearer <token>' })}\n`);
    }
    if (config.tunnel) {
      const tunnel = await startTunnel({
        binary: config.cloudflaredBin, port: http.port, token: config.tunnelToken,
        publicUrl: config.publicUrl, log, signal: abort.signal, onExit: (error) => { void shutdown(error); },
      });
      cleanup.push(() => tunnel.stop());
      if (interrupted) { await tunnel.stop(); checkInterrupted(); }
      http.allowOrigin(tunnel.url);
      log('ready', `公网 MCP 入口：${tunnel.url}/mcp`);
    } else {
      log('ready', '本地 MCP 已就绪；隧道已关闭');
    }
  } catch (error) {
    if (interrupted) await shutdown();
    else await shutdown(error instanceof Error ? error : new Error(String(error)));
  }
}

void main().catch((error: unknown) => {
  process.stdout.write(`${JSON.stringify({ source: 'error', message: error instanceof Error ? error.message : String(error) })}\n`);
  process.exitCode = 1;
});
