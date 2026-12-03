import { stripVTControlCharacters } from 'node:util';
import type { Log } from './types.js';

type Level = 'trace' | 'debug' | 'info' | 'warn' | 'error' | 'fatal' | 'panic';
type LogFormat = 'pretty' | 'json';

interface LoggerOptions {
  verbose: boolean;
  format: LogFormat;
  secrets: string[];
  write: (text: string) => void;
}

interface ConnectionOptions {
  url: string;
  authToken: string;
  authMode: 'bearer' | 'oauth' | 'url';
  format: LogFormat;
  localUrl?: string;
}

function clean(text: string): string {
  return stripVTControlCharacters(text).replaceAll('\t', ' ')
    .replaceAll(/[\u0000-\u0009\u000b-\u001f\u007f-\u009f\u2028\u2029\u202a-\u202e\u2066-\u2069]/g, '');
}

function level(value: unknown): Level {
  const name = String(value).toLowerCase();
  if (name === 'warning' || name === 'wrn') return 'warn';
  if (name === 'err') return 'error';
  if (name === 'ftl') return 'fatal';
  if (name === 'pnc') return 'panic';
  if (name === 'dbg') return 'debug';
  if (name === 'trace' || name === 'debug' || name === 'warn' || name === 'error'
    || name === 'fatal' || name === 'panic') return name;
  return 'info';
}

function unpack(text: string, initialLevel: Level): { level: Level; message: string } {
  let message = clean(text);
  let severity = initialLevel;
  const details: string[] = [];
  // 每轮剥掉一层 JSON message 包装；保留错误详情，避免只剩笼统的失败标题。
  while (message) {
    let value: unknown;
    try { value = JSON.parse(message); } catch { break; }
    if (typeof value === 'string') {
      message = clean(value);
      continue;
    }
    if (!value || typeof value !== 'object' || Array.isArray(value)) break;
    const record = value as Record<string, unknown>;
    if (Object.hasOwn(record, 'level')) severity = level(record.level);
    const fields = record.fields;
    const nestedMessage = fields && typeof fields === 'object'
      ? (fields as Record<string, unknown>).message : undefined;
    const body = record.message ?? record.msg ?? nestedMessage;
    if (typeof body !== 'string') break;
    if (typeof record.error === 'string') details.push(clean(record.error));
    message = clean(body);
  }
  const tracing = message.match(/^(?:\d{4}-\d{2}-\d{2}T\S+\s+)?(TRACE|DEBUG|INFO|WARN|WARNING|ERROR|FATAL|PANIC|DBG|INF|WRN|ERR|FTL|PNC)\s+([\s\S]*)$/);
  if (tracing) {
    severity = level(tracing[1]);
    message = tracing[2]!;
  }
  if (details.length) message += `；${details.join('；')}`;
  return { level: severity, message };
}

export function createLogger(options: LoggerOptions): Log {
  const secrets = [...new Set(options.secrets.filter(Boolean).flatMap((secret) => [
    secret, encodeURIComponent(secret), JSON.stringify(secret).slice(1, -1),
  ]))].sort((a, b) => b.length - a.length);
  function redact(value: string): string {
    for (const secret of secrets) value = value.replaceAll(secret, '[已隐藏]');
    return value;
  }
  return (source, text): void => {
    const essential = source === 'error' || source === 'shutdown' || source === 'http';
    const entry = unpack(text, essential ? 'error' : 'info');
    const important = entry.level === 'warn' || entry.level === 'error'
      || entry.level === 'fatal' || entry.level === 'panic';
    if (!options.verbose && !essential && !important) return;
    const time = new Date().toISOString();
    const label = redact(clean(source).replaceAll('\n', ' '));
    for (const message of redact(entry.message).split('\n')) {
      if (!message) continue;
      options.write(options.format === 'json'
        ? `${JSON.stringify({ time, source: label, level: entry.level, message })}\n`
        : `${time} [${label}] ${entry.level.toUpperCase()} ${message}\n`);
    }
  };
}

export function renderConnectionInfo(options: ConnectionOptions): string {
  const url = clean(options.url).replaceAll('\n', '');
  const authToken = clean(options.authToken).replaceAll('\n', '');
  const localUrl = options.localUrl ? clean(options.localUrl).replaceAll('\n', '') : undefined;
  const instructions = {
    bearer: '在上游客户端设置 Authorization 请求头，值为 Bearer 加一个空格和下方访问令牌。',
    oauth: '在上游客户端选择 OAuth；浏览器打开本服务的授权页面后，使用下方授权凭据确认连接。',
    url: '完整 MCP 地址已包含访问凭据；将整行地址复制到上游客户端即可。',
  };
  // 连接信息是唯一允许显示访问凭据的输出；普通日志必须经过 createLogger 脱敏。
  if (options.format === 'json') {
    return `${JSON.stringify({
      time: new Date().toISOString(), source: 'ready', url, localUrl,
      authMode: options.authMode, authToken, instructions: instructions[options.authMode],
      ...(options.authMode === 'bearer' ? { headers: { Authorization: `Bearer ${authToken}` } } : {}),
    })}\n`;
  }
  const lines = ['', 'MCP 已就绪', 'MCP 入口（完整复制下一行）：', url, '', instructions[options.authMode]];
  if (options.authMode === 'bearer') lines.push('访问令牌（完整复制下一行）：', authToken);
  if (options.authMode === 'oauth') lines.push('OAuth 授权凭据（完整复制下一行）：', authToken);
  if (localUrl && localUrl !== url) lines.push('', '本地 MCP 入口：', localUrl);
  return `${lines.join('\n')}\n\n`;
}
