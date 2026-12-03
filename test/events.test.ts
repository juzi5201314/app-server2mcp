import assert from 'node:assert/strict';
import { test } from 'node:test';
import { EventBuffer } from '../src/events.js';

test('事件环形队列分页读取并准确报告被覆盖的游标', async () => {
  const events = new EventBuffer(3);
  for (let value = 1; value <= 5; value++) events.append('notification', { value });
  const first = await events.poll({ after: 0, limit: 2, waitMs: 0 });
  assert.deepEqual(first.events.map((event) => event.cursor), [3, 4]);
  assert.equal(first.gap, true);
  assert.equal(first.dropped, 2);
  assert.equal(first.nextCursor, 4);
  const second = await events.poll({ after: first.nextCursor, limit: 2, waitMs: 0 });
  assert.deepEqual(second.events.map((event) => event.cursor), [5]);
  assert.equal(second.gap, false);
  assert.equal(second.latestCursor, 5);
  assert.equal(second.oldestCursor, 3);
});

test('事件长轮询支持多读者唤醒、取消和关闭', async () => {
  const events = new EventBuffer(4);
  const first = events.poll({ after: 0, limit: 4, waitMs: 1000 });
  const second = events.poll({ after: 0, limit: 4, waitMs: 1000 });
  events.append('request', { id: 1 });
  assert.deepEqual((await first).events, (await second).events);

  const controller = new AbortController();
  const cancelled = events.poll({ after: 1, limit: 4, waitMs: 1000 }, controller.signal);
  controller.abort(new Error('客户端离开'));
  await assert.rejects(cancelled, /客户端离开/);

  const closed = events.poll({ after: 1, limit: 4, waitMs: 1000 });
  events.close(new Error('服务停止'));
  await assert.rejects(closed, /服务停止/);
});

test('空队列保持游标，拒绝服务重启前的未来游标', async () => {
  const events = new EventBuffer(2);
  const page = await events.poll({ after: 0, limit: 2, waitMs: 1 });
  assert.equal(page.nextCursor, 0);
  assert.equal(page.gap, false);
  await assert.rejects(events.poll({ after: 10, limit: 2, waitMs: 0 }), /游标无效/);
});
