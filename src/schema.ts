import { execFile } from 'node:child_process';
import { mkdtemp, readFile, readdir, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { promisify } from 'node:util';
import type { JsonObject, Log, ProtocolCatalog, ProtocolMethod } from './types.js';

const execFileAsync = promisify(execFile);

function object(value: unknown, label: string): JsonObject {
  if (typeof value !== 'object' || value === null || Array.isArray(value)) {
    throw new Error(`Codex 协议中 ${label} 不是对象`);
  }
  return value as JsonObject;
}

function reachableDefinitions(schema: unknown, definitions: JsonObject): JsonObject {
  const included = new Map<string, unknown>();
  const visit = (value: unknown): void => {
    if (Array.isArray(value)) {
      value.forEach(visit);
    } else if (typeof value === 'object' && value !== null) {
      const node = value as JsonObject;
      if (typeof node.$ref === 'string') {
        if (!node.$ref.startsWith('#/definitions/')) {
          throw new Error(`Codex 协议包含不支持的引用：${node.$ref}`);
        }
        const name = node.$ref.slice('#/definitions/'.length).replaceAll('~1', '/').replaceAll('~0', '~');
        if (!Object.hasOwn(definitions, name)) {
          throw new Error(`Codex 协议缺少引用定义：${node.$ref}`);
        }
        if (!included.has(name)) {
          included.set(name, definitions[name]);
          visit(definitions[name]);
        }
      }
      Object.values(node).forEach(visit);
    }
  };
  visit(schema);
  return Object.fromEntries(included);
}

function parseMethods(schema: JsonObject, managedMethod: string): ProtocolMethod[] {
  if (!Array.isArray(schema.oneOf)) {
    throw new Error('Codex 协议缺少方法定义 oneOf');
  }
  const definitions = schema.definitions === undefined ? {} : object(schema.definitions, 'definitions');
  const names = new Set<string>();
  return schema.oneOf.flatMap((value): ProtocolMethod[] => {
    const variant = object(value, '方法分支');
    const properties = object(variant.properties, '方法属性');
    const methodSchema = object(properties.method, 'method');
    const method = Array.isArray(methodSchema.enum) ? methodSchema.enum[0] : undefined;
    if (typeof method !== 'string') {
      throw new Error('Codex 协议的方法名缺少字符串枚举');
    }
    if (method === managedMethod) return [];

    const name = `codex_${method.replaceAll(/[^a-zA-Z0-9_]/g, '_')}`;
    if (names.has(name)) throw new Error(`Codex 方法映射后的工具名冲突：${name}`);
    names.add(name);
    const params = properties.params;
    const required = Array.isArray(variant.required) && variant.required.includes('params');
    const referenced = reachableDefinitions(params, definitions);
    return [{
      method,
      name,
      description: `调用本机 Codex app-server 的 ${method}；params 按当前 CLI 协议原样传递。`,
      inputSchema: {
        type: 'object',
        properties: params === undefined ? {} : { params },
        ...(required ? { required: ['params'] } : {}),
        additionalProperties: false,
        ...(Object.keys(referenced).length > 0 ? { definitions: referenced } : {}),
      },
    }];
  });
}

export function parseProtocol(
  clientRequests: JsonObject,
  clientNotifications: JsonObject,
  serverRequests: JsonObject,
  serverResponses: Record<string, unknown> = {},
): ProtocolCatalog {
  return {
    requests: parseMethods(clientRequests, 'initialize'),
    notifications: parseMethods(clientNotifications, 'initialized'),
    serverRequests,
    serverResponses,
  };
}

export async function loadProtocol(options: {
  codexBin: string;
  cwd: string;
  experimental: boolean;
  log: Log;
  signal?: AbortSignal;
}): Promise<ProtocolCatalog> {
  const directory = await mkdtemp(join(tmpdir(), 'app-server2mcp-schema-'));
  try {
    const args = ['app-server', 'generate-json-schema', '--out', directory];
    if (options.experimental) args.push('--experimental');
    const { stdout, stderr } = await execFileAsync(options.codexBin, args, {
      cwd: options.cwd,
      timeout: 30_000,
      maxBuffer: 4 * 1024 * 1024,
      encoding: 'utf8',
      signal: options.signal,
    });
    if (stdout.trim()) options.log('codex-schema', stdout.trimEnd());
    if (stderr.trim()) options.log('codex-schema', stderr.trimEnd());

    const readSchema = async (file: string): Promise<JsonObject> =>
      object(JSON.parse(await readFile(join(directory, file), 'utf8')), file);
    const [requests, notifications, serverRequests, files] = await Promise.all([
      readSchema('ClientRequest.json'),
      readSchema('ClientNotification.json'),
      readSchema('ServerRequest.json'),
      readdir(directory, { recursive: true }),
    ]);
    const responses = await Promise.all(files.filter((file) => file.endsWith('Response.json')).map(readSchema));
    const serverResponses = Object.fromEntries(responses.map((schema) => {
      if (typeof schema.title !== 'string') throw new Error('Codex 响应协议缺少类型名 title');
      return [schema.title, schema];
    }));
    return parseProtocol(requests, notifications, serverRequests, serverResponses);
  } finally {
    await rm(directory, { recursive: true, force: true });
  }
}
