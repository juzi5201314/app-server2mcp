import { createInterface, type Interface } from 'node:readline';
import { EventBuffer, type EventPage, type EventPoll } from './events.js';
import { ManagedProcess } from './process.js';
import type { JsonObject, Log, Operation, PendingRequest, RpcError, RpcId } from './types.js';

interface BridgeOptions {
  binary: string;
  cwd: string;
  args: string[];
  experimental: boolean;
  log: Log;
  eventCapacity: number;
  onExit: (error: Error) => void;
}

type BridgeState = 'idle' | 'starting' | 'ready' | 'failed' | 'stopping' | 'stopped';

function isObject(value: unknown): value is JsonObject {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function isId(value: unknown): value is RpcId {
  return typeof value === 'string' || (typeof value === 'number' && Number.isFinite(value));
}

export class CodexBridge {
  private child?: ManagedProcess;
  private output?: Interface;
  private logs?: Interface;
  private state: BridgeState = 'idle';
  private nextId = 0;
  // 完成记录淘汰后 ID 变为稀疏集合；Map 保留任意时长的待处理请求并支持点查。
  private readonly operations = new Map<number, Operation>();
  private readonly requests = new Map<RpcId, PendingRequest>();
  private readonly replying = new Set<RpcId>();
  private readonly waiters = new Map<number, Set<() => void>>();
  private readonly events: EventBuffer;
  // 已完成操作最多保留 1000 项；进行中的操作独立留在 Map，不参与淘汰。
  private readonly completed: Array<number | undefined> = new Array(1000);
  private completedIndex = 0;
  private stopPromise?: Promise<void>;

  constructor(private readonly options: BridgeOptions) {
    this.events = new EventBuffer(options.eventCapacity);
  }

  async start(): Promise<void> {
    if (this.state !== 'idle') throw new Error('Codex app-server 只能启动一次');
    this.state = 'starting';
    this.child = new ManagedProcess({
      binary: this.options.binary,
      args: ['app-server', ...this.options.args, '--listen', 'stdio://'],
      cwd: this.options.cwd,
      onExit: (error) => this.fail(error),
    });
    this.output = createInterface({ input: this.child.stdout });
    this.logs = createInterface({ input: this.child.stderr });
    this.output.on('line', (line) => this.receive(line));
    this.logs.on('line', (line) => this.options.log('codex', line));
    this.child.stdin.on('error', (error) => this.fail(error));
    try {
      await this.child.start();
      if (this.state !== 'starting') throw new Error('Codex app-server 在初始化前退出');
      const operation = this.submit('initialize', {
        clientInfo: { name: 'app_server2mcp', title: 'app-server2mcp', version: '0.2.0' },
        capabilities: { experimentalApi: this.options.experimental },
      });
      const initialized = await this.waitOperation(operation.id, 25_000);
      if (initialized.status !== 'completed') {
        throw new Error(initialized.error?.message ?? 'Codex app-server 初始化超时');
      }
      await this.write({ method: 'initialized' });
      if (this.state !== 'starting') throw new Error('Codex app-server 初始化期间退出');
      this.state = 'ready';
      this.events.append('bridge', { state: this.state });
      this.options.log('bridge', 'Codex app-server 已完成初始化');
    } catch (error) {
      const failure = error instanceof Error ? error : new Error(String(error));
      this.fail(failure);
      await this.child.stop();
      throw failure;
    }
  }

  startRequest(method: string, params?: unknown): Operation {
    this.requireReady();
    if (method === 'initialize') throw new Error('initialize 由桥接进程管理');
    return this.submit(method, params);
  }

  getOperation(id: number): Operation {
    const operation = this.operations.get(id);
    if (!operation) throw new Error(`操作 ${id} 不存在或已超出最近 1000 条完成记录`);
    return { ...operation };
  }

  async waitOperation(id: number, waitMs: number): Promise<Operation> {
    if (!Number.isInteger(waitMs) || waitMs < 0 || waitMs > 25_000) {
      throw new Error('操作等待时间必须在 0 到 25000 毫秒之间');
    }
    const operation = this.getOperation(id);
    if (operation.status !== 'pending' || waitMs === 0) return operation;
    return new Promise<Operation>((resolve) => {
      const finish = (): void => {
        clearTimeout(timer);
        listeners.delete(finish);
        if (listeners.size === 0) this.waiters.delete(id);
        resolve(this.getOperation(id));
      };
      const timer = setTimeout(finish, waitMs);
      const listeners = this.waiters.get(id) ?? new Set<() => void>();
      listeners.add(finish);
      this.waiters.set(id, listeners);
    });
  }

  async notify(method: string, params?: unknown): Promise<void> {
    this.requireReady();
    if (method === 'initialized') throw new Error('initialized 由桥接进程管理');
    await this.write({ method, ...(params === undefined ? {} : { params }) });
  }

  pendingRequests(): PendingRequest[] {
    return [...this.requests.values()].map((request) => ({ ...request }));
  }

  async respond(id: RpcId, response: { result?: unknown; error?: RpcError }): Promise<void> {
    this.requireReady();
    if (!this.requests.has(id)) throw new Error(`服务端请求 ${String(id)} 不存在或已经处理`);
    if (this.replying.has(id)) throw new Error(`服务端请求 ${String(id)} 正在回复`);
    const hasResult = Object.hasOwn(response, 'result');
    const hasError = Object.hasOwn(response, 'error');
    if (hasResult === hasError) throw new Error('回复必须且只能包含 result 或 error');
    this.replying.add(id);
    try {
      await this.write({ id, ...response });
      this.requests.delete(id);
    } finally {
      this.replying.delete(id);
    }
  }

  pollEvents(options: EventPoll, signal?: AbortSignal): Promise<EventPage> {
    return this.events.poll(options, signal);
  }

  status(): {
    state: BridgeState;
    pendingOperations: number;
    pendingRequests: number;
    latestCursor: number;
  } {
    let pendingOperations = 0;
    for (const operation of this.operations.values()) {
      if (operation.status === 'pending') pendingOperations++;
    }
    return {
      state: this.state,
      pendingOperations,
      pendingRequests: this.requests.size,
      latestCursor: this.events.latestCursor,
    };
  }

  stop(): Promise<void> {
    this.stopPromise ??= this.shutdown();
    return this.stopPromise;
  }

  private async shutdown(): Promise<void> {
    this.state = 'stopping';
    const error = new Error('Codex app-server 已停止');
    this.failPending(error);
    this.requests.clear();
    this.events.close(error);
    await this.child?.stop();
    this.output?.close();
    this.logs?.close();
    this.state = 'stopped';
  }

  private requireReady(): void {
    if (this.state !== 'ready') throw new Error(`Codex app-server 当前不可用：${this.state}`);
  }

  private submit(method: string, params?: unknown): Operation {
    const operation: Operation = { id: ++this.nextId, method, status: 'pending' };
    this.operations.set(operation.id, operation);
    void this.write({ id: operation.id, method, ...(params === undefined ? {} : { params }) })
      .catch((error: Error) => this.fail(error));
    return { ...operation };
  }

  private async write(message: JsonObject): Promise<void> {
    const child = this.child;
    if (!child || (this.state !== 'ready' && this.state !== 'starting')) {
      throw new Error('Codex app-server 输入通道不可用');
    }
    try {
      const line = `${JSON.stringify(message)}\n`;
      await new Promise<void>((resolve, reject) => {
        child.stdin.write(line, (error) => error ? reject(error) : resolve());
      });
    } catch (error) {
      const failure = error instanceof Error ? error : new Error(String(error));
      this.fail(failure);
      throw failure;
    }
  }

  private receive(line: string): void {
    if (this.state !== 'starting' && this.state !== 'ready') return;
    try {
      let message: unknown;
      try {
        message = JSON.parse(line);
      } catch {
        throw new Error('Codex app-server 输出不是有效 JSON');
      }
      if (!isObject(message)) throw new Error('Codex app-server 输出不是 JSON-RPC 对象');
      if (typeof message.method === 'string') {
        if (Object.hasOwn(message, 'id')) {
          if (!isId(message.id)) throw new Error('Codex app-server 请求 ID 无效');
          const request: PendingRequest = { id: message.id, method: message.method };
          if (Object.hasOwn(message, 'params')) request.params = message.params;
          this.requests.set(request.id, request);
          this.events.append('request', request);
        } else {
          if (message.method === 'serverRequest/resolved' && isObject(message.params)) {
            const id = message.params.requestId;
            if (isId(id)) this.requests.delete(id);
          }
          this.events.append('notification', message);
        }
        return;
      }
      if (typeof message.id !== 'number') throw new Error('Codex app-server 响应 ID 无效');
      const operation = this.operations.get(message.id);
      if (!operation || operation.status !== 'pending') {
        throw new Error(`Codex app-server 返回未知或已完成的操作：${message.id}`);
      }
      if (Object.hasOwn(message, 'error')) {
        if (!isObject(message.error) || typeof message.error.code !== 'number'
          || typeof message.error.message !== 'string') {
          throw new Error('Codex app-server 返回无效错误对象');
        }
        operation.status = 'failed';
        operation.error = message.error as unknown as RpcError;
      } else if (Object.hasOwn(message, 'result')) {
        operation.status = 'completed';
        operation.result = message.result;
      } else {
        throw new Error('Codex app-server 响应缺少 result 或 error');
      }
      this.settle(operation);
    } catch (error) {
      this.fail(error instanceof Error ? error : new Error(String(error)));
    }
  }

  private settle(operation: Operation): void {
    const previous = this.completed[this.completedIndex];
    if (previous !== undefined) this.operations.delete(previous);
    console.assert(this.completedIndex >= 0 && this.completedIndex < 1000, '完成记录索引超界');
    this.completed[this.completedIndex] = operation.id;
    this.completedIndex = (this.completedIndex + 1) % 1000;
    this.events.append('operation', { id: operation.id, method: operation.method, status: operation.status });
    const listeners = this.waiters.get(operation.id);
    if (listeners) for (const listener of listeners) listener();
  }

  private failPending(error: Error): void {
    for (const operation of this.operations.values()) {
      if (operation.status !== 'pending') continue;
      operation.status = 'failed';
      operation.error = { code: -32000, message: error.message };
      this.settle(operation);
    }
  }

  private fail(error: Error): void {
    if (this.state === 'failed' || this.state === 'stopping' || this.state === 'stopped') return;
    this.state = 'failed';
    this.failPending(error);
    this.requests.clear();
    this.events.append('bridge', { state: this.state, error: error.message });
    this.options.log('bridge', error.message);
    void this.child?.stop().catch((stopError: unknown) => {
      this.options.log('bridge', String(stopError));
    });
    this.options.onExit(error);
  }
}
