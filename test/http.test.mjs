import assert from 'node:assert/strict';
import test from 'node:test';
import { MonitoringService } from '../src/service.js';
import { createApp } from '../src/http/server.js';

async function withServer(fn) {
  const service = new MonitoringService({
    animals: [{ id: 'band-A', releaseAt: '2027-04-01T00:00:00Z', phase: 'early' }],
    trackers: [{ id: 'dev-1' }],
    bindings: [{ id: 'b-A', tracker: 'dev-1', animal: 'band-A', from: '2027-04-01T00:00:00Z' }],
    zones: [
      { id: 'west', serves: ['W1'] },
      { id: 'east', serves: ['E1'] }
    ],
    policies: [{ id: 'early', checkDeviceAfterHours: 4, observeAfterHours: 8 }]
  });
  const server = createApp(service);
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  const base = `http://127.0.0.1:${server.address().port}`;
  try {
    await fn({ base, service });
  } finally {
    await new Promise((resolve) => server.close(resolve));
  }
}

async function call(base, method, path, body, { asOf } = {}) {
  const url = new URL(path, base);
  if (asOf) url.searchParams.set('asOf', asOf);
  const response = await fetch(url, {
    method,
    headers: body ? { 'content-type': 'application/json' } : undefined,
    body: body ? JSON.stringify(body) : undefined
  });
  return { status: response.status, body: await response.json() };
}

test('HTTP：接收信号、解释采样、查看动物与提醒', async () => {
  await withServer(async ({ base }) => {
    const ingested = await call(
      base,
      'POST',
      '/signals',
      { id: 'x1', sample: 's1', rev: 1, tracker: 'dev-1', at: '2027-04-02T05:00:00Z', zoneCode: 'W1' },
      { asOf: '2027-04-02T05:01:00Z' }
    );
    assert.equal(ingested.status, 201);
    assert.equal(ingested.body.resolution.animal, 'band-A');

    const sample = await call(base, 'GET', '/samples/s1', null, { asOf: '2027-04-02T05:02:00Z' });
    assert.equal(sample.status, 200);
    assert.equal(sample.body.attribution.animal, 'band-A');
    assert.match(sample.body.explanation, /采样时间/);

    const animal = await call(base, 'GET', '/animals/band-A', null, { asOf: '2027-04-02T09:00:00Z' });
    assert.equal(animal.status, 200);
    assert.equal(animal.body.current.zoneCode, 'W1');
    assert.equal(animal.body.reminder.presumedDead, false);
  });
});

test('HTTP：校验错误返回 400，未知资源返回 404，冲突返回 409', async () => {
  await withServer(async ({ base }) => {
    const bad = await call(base, 'POST', '/signals', { sample: 's', rev: 0, tracker: 'dev-1', at: 'not-a-time' });
    assert.equal(bad.status, 400);
    assert.equal(bad.body.error.code, 'bad_request');

    const missing = await call(base, 'GET', '/samples/unknown');
    assert.equal(missing.status, 404);

    await call(
      base,
      'POST',
      '/signals',
      { id: 'dup1', sample: 's9', rev: 1, tracker: 'dev-1', at: '2027-04-02T05:00:00Z', zoneCode: 'W1' },
      { asOf: '2027-04-02T05:01:00Z' }
    );
    const conflict = await call(
      base,
      'POST',
      '/releases',
      { animal: 'band-A', releaseAt: '2027-04-03T00:00:00Z' },
      { asOf: '2027-04-03T00:01:00Z' }
    );
    assert.equal(conflict.status, 409);
    assert.equal(conflict.body.error.code, 'animal_exists');
  });
});

test('HTTP：公众接口不返回位置与设备字段', async () => {
  await withServer(async ({ base }) => {
    await call(
      base,
      'POST',
      '/sightings',
      { kind: 'ring', animal: 'band-A', zoneCode: 'W1', at: '2027-04-02T05:00:00Z' },
      { asOf: '2027-04-02T05:01:00Z' }
    );
    const publicView = await call(base, 'GET', '/public/observations');
    assert.equal(publicView.status, 200);
    const text = JSON.stringify(publicView.body);
    for (const forbidden of ['W1', 'band-A', 'dev-1', 'sightings', 'zoneCode']) {
      assert.equal(text.includes(forbidden), false, `公众响应不应出现 ${forbidden}`);
    }
  });
});

test('HTTP：巡护任务可领取并完成', async () => {
  await withServer(async ({ base }) => {
    const created = await call(
      base,
      'POST',
      '/patrol-tasks',
      { animal: 'band-A', zone: 'west', assignedGroup: 'west', reason: '常规巡护' },
      { asOf: '2027-04-02T05:00:00Z' }
    );
    assert.equal(created.status, 201);
    const id = created.body.id;

    const queue = await call(base, 'GET', '/patrol-tasks', null, { asOf: '2027-04-02T05:01:00Z' });
    assert.equal(queue.body[0].claimable, true);

    const claimed = await call(base, 'POST', `/patrol-tasks/${id}/claim`, { by: 'west' }, { asOf: '2027-04-02T05:02:00Z' });
    assert.equal(claimed.status, 200);
    assert.equal(claimed.body.task.status, 'accepted');

    const completed = await call(
      base,
      'POST',
      `/patrol-tasks/${id}/complete`,
      { outcome: '完成观察' },
      { asOf: '2027-04-02T06:00:00Z' }
    );
    assert.equal(completed.body.status, 'completed');
  });
});
