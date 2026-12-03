import assert from 'node:assert/strict';
import test from 'node:test';
import { createLogger, renderConnectionInfo } from '../src/logging.js';

function logger(verbose = false, format: 'pretty' | 'json' = 'pretty', secrets: string[] = []) {
  const output: string[] = [];
  const log = createLogger({ verbose, format, secrets, write: (text) => output.push(text) });
  return { log, output };
}

test('默认过滤下游启动信息，同时保留警告、错误及宿主异常', () => {
  const { log, output } = logger();
  log('cloudflared', '{"level":"info","message":"连接建立"}');
  log('cloudflared', '| https://generated.trycloudflare.com |');
  log('codex', '2026-12-03T11:00:00.000Z INFO codex_core: 初始化');
  log('bridge', 'Codex app-server 已完成初始化');
  log('codex-schema', '协议已生成');
  log('cloudflared', '{"level":"unknown","message":"未知等级"}');
  assert.equal(output.length, 0);

  log('cloudflared', '{"level":"warn","message":"正在重新连接"}');
  log('cloudflared', '{"level":"error","message":"连接失败"}');
  log('cloudflared', '{"level":"fatal","message":"致命错误"}');
  log('cloudflared', '{"level":"panic","message":"隧道异常"}');
  log('codex', '\u001b[2m2026-12-03T11:00:00.000Z\u001b[0m \u001b[33mWARN\u001b[0m codex_core: 配置警告');
  log('codex', '2026-12-03T11:00:00.000Z ERROR codex_core: 启动失败');
  for (const source of ['error', 'shutdown', 'http']) log(source, '需要显示的异常');
  assert.equal(output.length, 9);
  assert.ok(output.some((line) => line.includes('[cloudflared] WARN 正在重新连接')));
  assert.ok(output.some((line) => line.includes('[codex] WARN codex_core: 配置警告')));
  assert.ok(output.every((line) => !line.includes('\u001b')));
});

test('verbose 转发所有日志，并解开 JSON 包装与 msg 字段', () => {
  const { log, output } = logger(true, 'json');
  log('cloudflared', JSON.stringify({
    time: 'old-time', message: JSON.stringify({ level: 'debug', msg: '连接诊断', error: '网络详情' }),
  }));
  log('codex', JSON.stringify({ level: 'INFO', fields: { message: '读取配置' } }));
  log('cloudflared', '隧道地址横幅');
  log('bridge', '初始化完成');
  const records = output.map((line) => JSON.parse(line));
  assert.equal(records.length, 4);
  assert.equal(records[0].level, 'debug');
  assert.equal(records[0].message, '连接诊断；网络详情');
  assert.equal(records[1].message, '读取配置');
  assert.equal(records[2].level, 'info');
  assert.equal(records[3].message, '初始化完成');
  assert.deepEqual(Object.keys(records[0]).sort(), ['level', 'message', 'source', 'time']);
});

test('日志隐藏原始与 URL 编码凭据，包括 JSON 解包后的内容', () => {
  const secret = 'token/with+reserved?value="secret"';
  const encoded = encodeURIComponent(secret);
  for (const format of ['pretty', 'json'] as const) {
    const { log, output } = logger(true, format, [secret]);
    log('cloudflared', JSON.stringify({ level: 'error', message: `token=${secret}; url=https://example.com/mcp/${encoded}` }));
    log('bridge', `原始凭据 ${secret}`);
    const text = output.join('');
    assert.ok(!text.includes(secret));
    assert.ok(!text.includes(encoded));
    assert.ok(!text.includes(JSON.stringify(secret).slice(1, -1)));
    assert.equal(text.match(/\[已隐藏\]/g)?.length, 3);
  }
});

test('清除终端控制序列并为消息的每一行重新添加日志前缀', () => {
  const { log, output } = logger(true);
  log('codex\n伪来源', '\u001b[2J\u001b[HERROR 第一行\r覆盖\u0007\n\u001b]0;伪标题\u0007第二行');
  assert.equal(output.length, 2);
  assert.ok(output.every((line) => /^\d{4}-\d{2}-\d{2}T\S+ \[codex 伪来源\] ERROR /.test(line)));
  assert.ok(output[0]!.endsWith('第一行覆盖\n'));
  assert.ok(output[1]!.endsWith('第二行\n'));
  assert.ok(!output.join('').includes('伪标题'));
  assert.ok(!/[\u0000-\u0009\u000b-\u001f\u007f]/.test(output.join('')));
});

test('JSON 错误详情经过解码后仍清除终端控制序列', () => {
  const { log, output } = logger();
  log('cloudflared', JSON.stringify({ level: 'error', message: '连接失败', error: '\u001b[2J远端错误\u0007' }));
  assert.equal(output.length, 1);
  assert.ok(output[0]!.endsWith('连接失败；远端错误\n'));
  assert.ok(!/[\u0000-\u0009\u000b-\u001f\u007f]/.test(output[0]!));
});

test('Bearer 连接区块完整展示公网地址、独立令牌和本地入口', () => {
  const url = 'https://generated.trycloudflare.com/mcp';
  const authToken = 'copy-this-entire-access-token-without-prefix';
  const localUrl = 'http://127.0.0.1:3000/mcp';
  const rendered = renderConnectionInfo({ url, authToken, authMode: 'bearer', format: 'pretty', localUrl });
  const lines = rendered.split('\n');
  assert.ok(lines.includes(url));
  assert.ok(lines.includes(authToken));
  assert.ok(lines.includes(localUrl));
  assert.match(rendered, /Authorization/);
  assert.match(rendered, /Bearer/);
});

test('OAuth 和 URL 凭据模式提供对应的复制指引', () => {
  const authToken = 'oauth-local-authorization-secret';
  const oauth = renderConnectionInfo({
    url: 'https://example.com/mcp', authToken, authMode: 'oauth', format: 'pretty',
  });
  assert.ok(oauth.split('\n').includes(authToken));
  assert.match(oauth, /OAuth 授权凭据/);
  const url = `https://example.com/mcp/${encodeURIComponent(authToken)}`;
  const credential = renderConnectionInfo({ url, authToken, authMode: 'url', format: 'pretty' });
  assert.ok(credential.split('\n').includes(url));
  assert.match(credential, /完整 MCP 地址已包含访问凭据/);
});

test('JSON 连接信息只有一条 ready 记录，凭据字段可供客户端直接使用', () => {
  const options = {
    url: 'https://example.com/mcp', authToken: 'copy-entire-token',
    authMode: 'bearer' as const, format: 'json' as const,
  };
  const output = renderConnectionInfo(options);
  assert.equal(output.trimEnd().split('\n').length, 1);
  const record = JSON.parse(output);
  assert.equal(record.source, 'ready');
  assert.equal(record.url, options.url);
  assert.equal(record.authToken, options.authToken);
  assert.deepEqual(record.headers, { Authorization: `Bearer ${options.authToken}` });
});
