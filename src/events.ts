export interface BridgeEvent {
  cursor: number;
  time: string;
  kind: 'notification' | 'request' | 'operation' | 'bridge';
  data: unknown;
}

export interface EventPage {
  events: BridgeEvent[];
  nextCursor: number;
  oldestCursor: number;
  latestCursor: number;
  gap: boolean;
  dropped: number;
}

export interface EventPoll {
  after: number;
  limit: number;
  waitMs: number;
}

export class EventBuffer {
  // 容量固定，游标连续递增；环形数组避免满队列时搬移全部事件。
  private readonly entries: Array<BridgeEvent | undefined>;
  private cursor = 0;
  private readonly listeners = new Set<() => void>();
  private closed?: Error;

  constructor(private readonly capacity: number) {
    if (!Number.isSafeInteger(capacity) || capacity < 1) {
      throw new Error('事件容量必须是正整数');
    }
    this.entries = new Array(capacity);
  }

  get latestCursor(): number {
    return this.cursor;
  }

  append(kind: BridgeEvent['kind'], data: unknown): BridgeEvent {
    const event = { cursor: ++this.cursor, time: new Date().toISOString(), kind, data };
    const index = (event.cursor - 1) % this.capacity;
    console.assert(index >= 0 && index < this.capacity, '事件环形数组索引超界');
    this.entries[index] = event;
    for (const listener of this.listeners) listener();
    return event;
  }

  close(error: Error): void {
    this.closed = error;
    for (const listener of this.listeners) listener();
  }

  async poll(options: EventPoll, signal?: AbortSignal): Promise<EventPage> {
    const { after, limit, waitMs } = options;
    if (!Number.isSafeInteger(after) || after < 0 || after > this.cursor) {
      throw new Error('事件游标无效；服务重启后请从 after=0 重新读取');
    }
    if (!Number.isSafeInteger(limit) || limit < 1 || limit > 1000) {
      throw new Error('事件数量必须在 1 到 1000 之间');
    }
    if (!Number.isInteger(waitMs) || waitMs < 0 || waitMs > 25_000) {
      throw new Error('事件等待时间必须在 0 到 25000 毫秒之间');
    }
    signal?.throwIfAborted();
    if (after === this.cursor && waitMs > 0 && !this.closed) {
      await new Promise<void>((resolve) => {
        const finish = (): void => {
          clearTimeout(timer);
          this.listeners.delete(finish);
          signal?.removeEventListener('abort', finish);
          resolve();
        };
        const timer = setTimeout(finish, waitMs);
        this.listeners.add(finish);
        signal?.addEventListener('abort', finish, { once: true });
      });
    }
    signal?.throwIfAborted();
    if (this.closed) throw this.closed;

    const oldestCursor = Math.max(1, this.cursor - this.capacity + 1);
    const dropped = Math.max(0, oldestCursor - after - 1);
    const first = Math.max(after + 1, oldestCursor);
    const end = Math.min(this.cursor, first + limit - 1);
    const events: BridgeEvent[] = [];
    for (let cursor = first; cursor <= end; cursor++) {
      const event = this.entries[(cursor - 1) % this.capacity];
      console.assert(event?.cursor === cursor, '事件环形数组游标不连续');
      events.push(event!);
    }
    return {
      events,
      nextCursor: events.at(-1)?.cursor ?? after,
      oldestCursor,
      latestCursor: this.cursor,
      gap: dropped > 0,
      dropped,
    };
  }
}
