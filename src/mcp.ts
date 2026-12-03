import { Ajv, type ValidateFunction } from 'ajv';
import { Server } from '@modelcontextprotocol/sdk/server/index.js';
import { CallToolRequestSchema, ListToolsRequestSchema, type Tool } from '@modelcontextprotocol/sdk/types.js';
import type { CodexBridge } from './bridge.js';
import type { JsonObject, ProtocolCatalog, RpcError, RpcId } from './types.js';

const integer = { type: 'integer', minimum: 0 };
const wait = { type: 'integer', minimum: 0, maximum: 25000, default: 0 };

function tool(name: string, description: string, properties: Record<string, object>, required: string[] = []): Tool {
  return { name, description, inputSchema: { type: 'object', properties, required, additionalProperties: false } };
}

const bridgeTools: Tool[] = [
  tool('bridge_status', '读取本机桥接状态、事件游标和未完成请求数量。', {}),
  tool('bridge_operation', '读取 Codex 请求的状态和完整 result/error。pending 时继续查询同一个 id，切勿重复提交；waitMs 最多 25000。',
    { id: integer, waitMs: wait }, ['id']),
  tool('bridge_events', '按游标读取 Codex 通知、审批及请求完成事件。首次 after=0，后续使用 nextCursor。gap=true 表示历史已被覆盖，可读取 thread/read 重建状态。',
    { after: integer, limit: { type: 'integer', minimum: 1, maximum: 1000, default: 100 }, waitMs: wait }),
  tool('bridge_pending_requests', '列出所有等待客户端回复的服务端请求，包括审批、用户输入、动态工具和凭据刷新；不因事件历史覆盖而丢失。', {}),
  tool('bridge_respond', '回复一个服务端请求。id 保持原始字符串或数字类型；result 与 error 必须且只能选一个。先检查请求内容及对应 Response schema。不会自动同意审批。',
    { id: { type: ['string', 'integer'] }, result: {}, error: {
      type: 'object', properties: { code: { type: 'integer' }, message: { type: 'string' }, data: {} },
      required: ['code', 'message'], additionalProperties: false,
    } }, ['id']),
  tool('bridge_notify', '发送 Codex 客户端通知；使用 bridge_protocol 查询支持的通知。初始化通知由桥接管理。',
    { method: { type: 'string' }, params: {} }, ['method']),
  tool('bridge_protocol', '查询本机 Codex 的精确协议。省略 kind/name 返回目录；kind=request/notification 用原始方法名，kind=response 用响应类型名；server_requests 返回服务端请求联合 schema。',
    { kind: { enum: ['request', 'notification', 'response', 'server_requests'] }, name: { type: 'string' } }),
];

export class McpTools {
  readonly tools: Tool[];
  private readonly validators = new Map<string, ValidateFunction>();
  private readonly notifications = new Map<string, ValidateFunction>();
  private readonly methods = new Map<string, string>();

  constructor(private readonly bridge: CodexBridge, private readonly catalog: ProtocolCatalog) {
    this.tools = [...bridgeTools, ...catalog.requests.map((request) => ({
      name: request.name,
      description: `${request.description}\n返回 {id,method,status,result?,error?}。pending 时用 bridge_operation 查询；开发过程的通知和审批使用 bridge_events、bridge_pending_requests、bridge_respond。`,
      inputSchema: request.inputSchema,
    }))];
    const ajv = new Ajv({ strict: false, validateFormats: false });
    for (const entry of this.tools) this.validators.set(entry.name, ajv.compile(entry.inputSchema));
    for (const entry of catalog.requests) this.methods.set(entry.name, entry.method);
    for (const entry of catalog.notifications) this.notifications.set(entry.method, ajv.compile(entry.inputSchema));
  }

  createServer(): Server {
    const server = new Server({ name: 'app-server2mcp', version: '0.2.2' }, {
      capabilities: { tools: {} },
      instructions: '此服务控制用户本机的 Codex。所有客户端共享一个本地 app-server。codex_* 参数包在 params 中，请求返回操作状态；pending 不代表失败，使用 bridge_operation 查询同一个 id。turn/start 完成只表示 turn 已启动，继续使用 bridge_events 直到 turn/completed；遇到服务端请求先检查 bridge_pending_requests 并用 bridge_respond 回复。取消任务用 codex_turn_interrupt。',
    });
    server.setRequestHandler(ListToolsRequestSchema, async () => ({ tools: this.tools }));
    server.setRequestHandler(CallToolRequestSchema, async (request, extra) => {
      try {
        const value = await this.call(request.params.name, request.params.arguments ?? {}, extra.signal);
        const structuredContent = value as JsonObject;
        return {
          content: [{ type: 'text' as const, text: JSON.stringify(value) }], structuredContent,
          ...(structuredContent.status === 'failed' ? { isError: true } : {}),
        };
      } catch (error) {
        return { isError: true, content: [{ type: 'text' as const,
          text: error instanceof Error ? error.message : String(error) }] };
      }
    });
    return server;
  }

  async call(name: string, args: JsonObject, signal?: AbortSignal): Promise<unknown> {
    const validate = this.validators.get(name);
    if (!validate) throw new Error(`未知 MCP 工具：${name}`);
    if (!validate(args)) throw new Error(`参数不符合协议：${JSON.stringify(validate.errors)}`);
    const method = this.methods.get(name);
    if (method) {
      const operation = this.bridge.startRequest(method, args.params);
      return this.bridge.waitOperation(operation.id, 100);
    }
    switch (name) {
      case 'bridge_status': return this.bridge.status();
      case 'bridge_operation': return this.bridge.waitOperation(args.id as number, (args.waitMs as number) ?? 0);
      case 'bridge_events': return this.bridge.pollEvents({
        after: (args.after as number) ?? 0, limit: (args.limit as number) ?? 100, waitMs: (args.waitMs as number) ?? 0,
      }, signal);
      case 'bridge_pending_requests': return { requests: this.bridge.pendingRequests() };
      case 'bridge_respond': {
        if (Object.hasOwn(args, 'result') === Object.hasOwn(args, 'error')) {
          throw new Error('必须且只能提供 result 或 error 其中一个');
        }
        await this.bridge.respond(args.id as RpcId, Object.hasOwn(args, 'result')
          ? { result: args.result } : { error: args.error as RpcError });
        return { accepted: true };
      }
      case 'bridge_notify': {
        const notification = this.notifications.get(args.method as string);
        if (!notification) throw new Error('未知或由桥接管理的客户端通知');
        const input = Object.hasOwn(args, 'params') ? { params: args.params } : {};
        if (!notification(input)) throw new Error(`通知参数不符合协议：${JSON.stringify(notification.errors)}`);
        await this.bridge.notify(args.method as string, args.params);
        return { sent: true };
      }
      case 'bridge_protocol': return this.protocol(args.kind as string | undefined, args.name as string | undefined);
      default: throw new Error(`未知 MCP 工具：${name}`);
    }
  }

  private protocol(kind?: string, name?: string): JsonObject {
    if (!kind) return {
      requests: this.catalog.requests.map(({ method, name }) => ({ method, tool: name })),
      notifications: this.catalog.notifications.map(({ method }) => method),
      responses: Object.keys(this.catalog.serverResponses),
    };
    if (kind === 'server_requests') return { schema: this.catalog.serverRequests };
    if (kind === 'response') {
      const schema = name && Object.hasOwn(this.catalog.serverResponses, name) ? this.catalog.serverResponses[name] : undefined;
      if (!schema) throw new Error('未知响应类型；省略 kind 查询可用名称');
      return { name, schema };
    }
    const entries = kind === 'request' ? this.catalog.requests : this.catalog.notifications;
    const entry = entries.find((entry) => entry.method === name);
    if (!entry) throw new Error('未知方法；省略 kind 查询可用名称');
    return { method: entry.method, inputSchema: entry.inputSchema };
  }
}
