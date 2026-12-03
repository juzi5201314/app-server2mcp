import { spawn, type ChildProcessWithoutNullStreams } from 'node:child_process';
import { setTimeout as delay } from 'node:timers/promises';

export interface ProcessExit {
  code: number | null;
  signal: NodeJS.Signals | null;
  error?: Error;
}

export interface ManagedProcessOptions {
  binary: string;
  args: string[];
  cwd?: string;
  env?: NodeJS.ProcessEnv;
  onExit?: (error: Error) => void;
}

export class ManagedProcess {
  readonly #child: ChildProcessWithoutNullStreams;
  readonly #started: Promise<void>;
  readonly #closed: Promise<void>;
  readonly exited: Promise<ProcessExit>;
  #stopping = false;
  #stopPromise?: Promise<void>;

  constructor(options: ManagedProcessOptions) {
    this.#child = spawn(options.binary, options.args, {
      cwd: options.cwd,
      env: options.env,
      stdio: 'pipe',
      detached: process.platform !== 'win32',
      windowsHide: true,
    });

    this.#started = new Promise<void>((resolve, reject) => {
      this.#child.once('spawn', resolve);
      this.#child.once('error', reject);
    });
    // 调用方可先订阅输出再等待 start，期间的启动失败仍由 start 交付。喵~
    void this.#started.catch(() => undefined);
    this.#closed = new Promise((resolve) => this.#child.once('close', () => resolve()));
    this.exited = new Promise<ProcessExit>((resolve) => {
      let settled = false;
      const finish = (result: ProcessExit) => {
        if (settled) return;
        settled = true;
        resolve(result);
        if (!this.#stopping) {
          const error = result.error ?? new Error(
            `${options.binary} 已退出（code=${result.code}, signal=${result.signal}）`,
          );
          // 先排空尾部输出并清理残留进程，再让调用方终止未完成的请求。喵~
          void this.stop().then(() => options.onExit?.(error), (failure: Error) => options.onExit?.(failure));
        }
      };
      this.#child.once('error', (error) => finish({ code: null, signal: null, error }));
      this.#child.once('exit', (code, signal) => finish({ code, signal }));
    });
  }

  get stdin() { return this.#child.stdin; }
  get stdout() { return this.#child.stdout; }
  get stderr() { return this.#child.stderr; }
  get pid() { return this.#child.pid; }

  start(): Promise<void> {
    return this.#started;
  }

  stop(): Promise<void> {
    this.#stopping = true;
    return this.#stopPromise ??= this.#stop();
  }

  async #stop(): Promise<void> {
    await this.#started.catch(() => undefined);
    if (!this.pid) return;
    this.#signal('SIGTERM');
    const deadline = Date.now() + 3_000;
    // POSIX 向整个组发信号，连同 Codex 启动的命令一起退出。喵~
    while (this.#isAlive() && Date.now() < deadline) await delay(25);
    if (this.#isAlive()) this.#signal('SIGKILL');
    await this.exited;
    let timer: ReturnType<typeof setTimeout> | undefined;
    await Promise.race([
      this.#closed,
      new Promise<void>((resolve) => { timer = setTimeout(resolve, Math.max(0, deadline - Date.now())); }),
    ]);
    clearTimeout(timer);
    this.stdin.destroy();
    this.stdout.destroy();
    this.stderr.destroy();
  }

  #isAlive(): boolean {
    if (process.platform === 'win32') {
      return this.#child.exitCode === null && this.#child.signalCode === null;
    }
    try {
      process.kill(-this.pid!, 0);
      return true;
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === 'ESRCH') return false;
      throw error;
    }
  }

  #signal(signal: NodeJS.Signals): void {
    try {
      if (process.platform === 'win32') this.#child.kill(signal);
      else process.kill(-this.pid!, signal);
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== 'ESRCH') throw error;
    }
  }
}
