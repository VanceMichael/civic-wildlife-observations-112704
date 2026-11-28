import assert from 'node:assert/strict';
import test from 'node:test';
import { MonitoringService } from '../src/service.js';

const SAMPLE = {
  animals: [
    { id: 'band-A', releaseAt: '2027-04-01T00:00:00Z', phase: 'early' },
    { id: 'band-B', releaseAt: '2027-04-02T00:00:00Z', phase: 'early' }
  ],
  trackers: [{ id: 'dev-1' }, { id: 'dev-2' }],
  bindings: [
    { id: 'b-A', tracker: 'dev-1', animal: 'band-A', from: '2027-04-01T00:00:00Z', until: '2027-04-03T00:00:00Z' },
    { id: 'b-B', tracker: 'dev-1', animal: 'band-B', from: '2027-04-03T00:00:00Z' }
  ],
  zones: [
    { id: 'west', serves: ['W1', 'SHARED'], support: ['east'] },
    { id: 'east', serves: ['E1', 'SHARED'], support: ['west'] }
  ],
  policies: [
    { id: 'early', checkDeviceAfterHours: 4, observeAfterHours: 8 },
    { id: 'settled', checkDeviceAfterHours: 12, observeAfterHours: 24 }
  ],
  signals: [],
  sightings: [],
  handoverNotes: [],
  patrolNotes: []
};

const at = (value) => ({ asOf: value });

function serviceWith(overrides = {}) {
  return new MonitoringService({ ...structuredClone(SAMPLE), ...overrides });
}

/* --------------------------------------------------------------------------
 * 采样归属：按采样时间，不按收到时间；设备复用；撤销与更正
 * ------------------------------------------------------------------------ */

test('归属按采样时刻的绑定，迟到积压的旧记录不会占用现任设备', () => {
  const service = serviceWith({
    signals: [
      {
        id: 'old',
        sample: 'old-sample',
        rev: 1,
        tracker: 'dev-1',
        at: '2027-04-02T05:00:00Z',
        receivedAt: '2027-04-05T00:00:00Z',
        zoneCode: 'W1'
      },
      {
        id: 'new',
        sample: 'new-sample',
        rev: 1,
        tracker: 'dev-1',
        at: '2027-04-03T05:00:00Z',
        receivedAt: '2027-04-05T00:00:00Z',
        zoneCode: 'E1'
      }
    ]
  });
  const oldSample = service.explainSample('old-sample', at('2027-04-06T00:00:00Z'));
  const newSample = service.explainSample('new-sample', at('2027-04-06T00:00:00Z'));
  assert.equal(oldSample.animal, 'band-A');
  assert.equal(oldSample.binding.id, 'b-A');
  assert.equal(newSample.animal, 'band-B');
  assert.equal(newSample.binding.id, 'b-B');
});

test('采样落在两段绑定之间时明确不能归属，并给出原因', () => {
  const service = serviceWith({
    animals: [
      { id: 'band-A', releaseAt: '2027-04-01T00:00:00Z', phase: 'early' },
      { id: 'band-B', releaseAt: '2027-04-02T00:00:00Z', phase: 'early' }
    ],
    bindings: [
      { id: 'b-A', tracker: 'dev-2', animal: 'band-A', from: '2027-04-01T00:00:00Z', until: '2027-04-03T00:00:00Z' },
      { id: 'b-B', tracker: 'dev-2', animal: 'band-B', from: '2027-04-04T00:00:00Z' }
    ],
    signals: [{ id: 'gap', sample: 'gap', rev: 1, tracker: 'dev-2', at: '2027-04-03T12:00:00Z', zoneCode: 'E1' }]
  });
  const sample = service.explainSample('gap', at('2027-04-05T00:00:00Z'));
  assert.equal(sample.status, 'unattributed');
  assert.equal(sample.credible, false);
  assert.match(sample.explanation, /采样时间/);
  assert.equal(sample.reasons[0].code, 'no_binding_at_sample_time');
});

test('同一采样收到更高 rev 的校正版本时，旧版不再作为证据', () => {
  const service = serviceWith({
    signals: [
      { id: 's1-r1', sample: 's1', rev: 1, tracker: 'dev-1', at: '2027-04-02T05:00:00Z', zoneCode: 'E1' },
      { id: 's1-r2', sample: 's1', rev: 2, tracker: 'dev-1', at: '2027-04-02T05:00:00Z', zoneCode: 'W1' }
    ]
  });
  const sample = service.explainSample('s1', at('2027-04-02T06:00:00Z'));
  assert.equal(sample.rev, 2);
  assert.equal(sample.zoneCode, 'W1');
  assert.equal(sample.revisions.find((row) => row.id === 's1-r1').effective, false);
  assert.equal(service.explainSignal('s1-r1', at('2027-04-02T06:00:00Z')).credible, false);
});

test('厂商撤销校时错误的一段数据后，不会回退到更旧的版本', () => {
  const service = serviceWith({
    signals: [
      { id: 's2-r1', sample: 's2', rev: 1, tracker: 'dev-1', at: '2027-04-02T05:00:00Z', zoneCode: 'W1' },
      { id: 's2-r2', sample: 's2', rev: 2, tracker: 'dev-1', at: '2027-04-02T06:00:00Z', zoneCode: 'E1' }
    ]
  });
  const result = service.revokeSignal({ sample: 's2', reason: '校时错误' }, at('2027-04-02T07:00:00Z'));
  assert.deepEqual(result.affectedSamples, ['s2']);
  const sample = service.explainSample('s2', at('2027-04-02T07:00:00Z'));
  assert.equal(sample.status, 'revoked');
  assert.equal(sample.credible, false);
  assert.equal(sample.effectiveSignalId, null);
  assert.equal(sample.revisions.every((row) => row.usable === false), true);
  assert.equal(sample.revisions.find((row) => row.id === 's2-r1').effective, false);
});

test('晚到的校正版本在收到前不会被当作已知证据', () => {
  const service = serviceWith({
    signals: [
      { id: 's3-r1', sample: 's3', rev: 1, tracker: 'dev-1', at: '2027-04-02T05:00:00Z', zoneCode: 'E1' }
    ]
  });
  service.ingestSignal(
    {
      id: 's3-r2',
      sample: 's3',
      rev: 2,
      tracker: 'dev-1',
      at: '2027-04-02T05:00:00Z',
      zoneCode: 'W1',
      receivedAt: '2027-04-02T12:00:00Z'
    },
    at('2027-04-02T12:00:00Z')
  );
  assert.equal(service.explainSample('s3', at('2027-04-02T08:00:00Z')).rev, 1);
  assert.equal(service.explainSample('s3', at('2027-04-02T13:00:00Z')).rev, 2);
});

test('同一采样同一 rev 的两份传输记录不能冒充确定结论', () => {
  const service = serviceWith({
    signals: [
      { id: 'dup-a', sample: 'dup', rev: 1, tracker: 'dev-1', at: '2027-04-02T05:00:00Z', zoneCode: 'W1' },
      { id: 'dup-b', sample: 'dup', rev: 1, tracker: 'dev-1', at: '2027-04-02T05:00:00Z', zoneCode: 'E1' }
    ]
  });
  const sample = service.explainSample('dup', at('2027-04-02T06:00:00Z'));
  assert.equal(sample.status, 'ambiguous_revision');
  assert.equal(sample.credible, false);
});

/* --------------------------------------------------------------------------
 * 观察身份与补强
 * ------------------------------------------------------------------------ */

test('同种观察不能归属个体，必须归待核；确认后才能补强', () => {
  const service = serviceWith({
    sightings: [{ id: 'w-species', kind: 'species', zoneCode: 'W1', at: '2027-04-02T05:10:00Z' }]
  });
  const before = service.getAnimal('band-A', at('2027-04-02T06:00:00Z'));
  assert.equal(before.current.status, 'no_credible_evidence');
  assert.equal(service.listPendingSightings(at('2027-04-02T06:00:00Z')).length, 1);

  service.confirmSighting(
    'w-species',
    { animal: 'band-A', by: 'rescue-1' },
    at('2027-04-02T06:10:00Z')
  );
  const after = service.getAnimal('band-A', at('2027-04-02T06:20:00Z'));
  assert.equal(after.current.status, 'credible');
  assert.equal(after.current.zoneCode, 'W1');
});

test('“未见”不构成位置或状态证据', () => {
  const service = serviceWith({
    sightings: [{ id: 'w-none', kind: 'not-seen', zoneCode: 'W1', at: '2027-04-02T05:10:00Z' }]
  });
  const animal = service.getAnimal('band-A', at('2027-04-02T06:00:00Z'));
  assert.equal(animal.current.status, 'no_credible_evidence');
  assert.equal(animal.lastDirectObservations.length, 0);
});

test('直接读出环志的观察可归属；未登记环志只能待核', () => {
  const service = serviceWith();
  service.recordSighting(
    { kind: 'ring', animal: 'band-A', zoneCode: 'W1', at: '2027-04-02T05:00:00Z' },
    at('2027-04-02T05:01:00Z')
  );
  service.recordSighting(
    { kind: 'ring', ring: 'unknown-ring', zoneCode: 'W1', at: '2027-04-02T05:02:00Z' },
    at('2027-04-02T05:03:00Z')
  );
  assert.equal(service.getAnimal('band-A', at('2027-04-02T06:00:00Z')).current.zoneCode, 'W1');
  const pending = service.listPendingSightings(at('2027-04-02T06:00:00Z'));
  assert.equal(pending.length, 1);
  assert.equal(pending[0].ring, 'unknown-ring');
});

/* --------------------------------------------------------------------------
 * 设备信号与直接实见不兼容：留待救护人员裁定
 * ------------------------------------------------------------------------ */

test('十五分钟内设备信号与直接实见辖区不兼容时，不给出确定结论', () => {
  const service = serviceWith({
    signals: [{ id: 'sig', sample: 'sig', rev: 1, tracker: 'dev-1', at: '2027-04-02T05:00:00Z', zoneCode: 'E1' }],
    sightings: [{ id: 'seen', kind: 'ring', animal: 'band-A', zoneCode: 'W1', at: '2027-04-02T05:08:00Z' }]
  });
  const animal = service.getAnimal('band-A', at('2027-04-02T05:10:00Z'));
  assert.equal(animal.current.status, 'disputed');
  assert.equal(animal.responsibility.status, 'disputed');
  assert.equal(animal.responsibility.group, null);
  assert.match(animal.responsibility.reasons[0].message, /裁定/);
  assert.equal(animal.conflict.conflicted, true);
});

test('同区兼容的交界网格不算冲突，RG 式共用范围可以并存', () => {
  const service = serviceWith({
    signals: [{ id: 'sig', sample: 'sig', rev: 1, tracker: 'dev-1', at: '2027-04-02T05:00:00Z', zoneCode: 'SHARED' }],
    sightings: [{ id: 'seen', kind: 'ring', animal: 'band-A', zoneCode: 'W1', at: '2027-04-02T05:08:00Z' }]
  });
  const animal = service.getAnimal('band-A', at('2027-04-02T05:10:00Z'));
  assert.equal(animal.current.status, 'credible');
});

test('冲突后救护人员裁定可以解除待裁定状态', () => {
  const service = serviceWith({
    signals: [{ id: 'sig', sample: 'sig', rev: 1, tracker: 'dev-1', at: '2027-04-02T05:00:00Z', zoneCode: 'E1' }],
    sightings: [{ id: 'seen', kind: 'ring', animal: 'band-A', zoneCode: 'W1', at: '2027-04-02T05:08:00Z' }]
  });
  service.resolveReview(
    { animal: 'band-A', decision: '以直接观察为准', zoneCode: 'W1', responsibleGroup: 'west' },
    at('2027-04-02T05:20:00Z')
  );
  const responsibility = service.responsibilityAt('band-A', at('2027-04-02T05:30:00Z'));
  assert.notEqual(responsibility.status, 'disputed');
  assert.equal(responsibility.group, 'west');
});

/* --------------------------------------------------------------------------
 * 交接、支援与唯一负责组
 * ------------------------------------------------------------------------ */

test('未接手前旧组持续负责，新组明确接手后才转移', () => {
  const service = serviceWith({
    signals: [{ id: 'sig', sample: 'sig', rev: 1, tracker: 'dev-1', at: '2027-04-02T05:00:00Z', zoneCode: 'E1' }],
    handoverNotes: [
      { id: 'ho-1', animal: 'band-A', from: 'west', to: 'east', signal: 'sig', issuedAt: '2027-04-02T05:05:00Z' }
    ]
  });
  const before = service.responsibilityAt('band-A', at('2027-04-02T05:10:00Z'));
  assert.equal(before.status, 'handover_pending_old_group_continues');
  assert.equal(before.group, 'west');

  service.acceptHandover('ho-1', { by: 'east' }, at('2027-04-02T05:20:00Z'));
  const after = service.responsibilityAt('band-A', at('2027-04-02T05:30:00Z'));
  assert.equal(after.group, 'east');
  assert.equal(after.responsibilitySource, 'accepted_handover');
});

test('两组争接时只能有一个负责组，另一起请求随之失效', () => {
  const service = serviceWith({
    signals: [{ id: 'sig', sample: 'sig', rev: 1, tracker: 'dev-1', at: '2027-04-02T05:00:00Z', zoneCode: 'SHARED' }],
    handoverNotes: [
      { id: 'ho-a', animal: 'band-A', from: 'west', to: 'east', signal: 'sig', issuedAt: '2027-04-02T05:05:00Z' },
      { id: 'ho-b', animal: 'band-A', from: 'east', to: 'west', signal: 'sig', issuedAt: '2027-04-02T05:06:00Z' }
    ]
  });
  service.acceptHandover('ho-a', { by: 'east' }, at('2027-04-02T05:10:00Z'));
  const ledger = service.handoverLedger();
  assert.equal(ledger.find((row) => row.id === 'ho-a').status, 'accepted');
  assert.equal(ledger.find((row) => row.id === 'ho-b').status, 'voided');
  assert.equal(service.responsibilityAt('band-A', at('2027-04-02T05:20:00Z')).group, 'east');
});

test('没有可信当前区域时可以请求支援，但支援不构成责任交接', () => {
  const service = serviceWith();
  const support = service.requestSupport(
    { animal: 'band-A', from: 'west', to: 'east', reason: '信号中断' },
    at('2027-04-02T06:00:00Z')
  );
  assert.equal(support.doesNotTransferResponsibility, true);
  const responsibility = service.responsibilityAt('band-A', at('2027-04-02T06:10:00Z'));
  assert.equal(responsibility.status, 'unknown');
  assert.equal(responsibility.group, null);
});

test('尚未接手的交接依据被撤销时，撤回请求且原组继续观察', () => {
  const service = serviceWith({
    signals: [{ id: 'sig', sample: 'sig', rev: 1, tracker: 'dev-1', at: '2027-04-02T05:00:00Z', zoneCode: 'E1' }],
    handoverNotes: [
      { id: 'ho-1', animal: 'band-A', from: 'west', to: 'east', signal: 'sig', issuedAt: '2027-04-02T05:05:00Z' }
    ]
  });
  const result = service.revokeSignal({ signal: 'sig', reason: '校时错误' }, at('2027-04-02T05:10:00Z'));
  assert.equal(result.impact.affectedHandovers.length, 1);
  const ledger = service.handoverLedger();
  assert.equal(ledger[0].status, 'voided');
  const responsibility = service.responsibilityAt('band-A', at('2027-04-02T05:20:00Z'));
  assert.notEqual(responsibility.group, 'east');
  assert.equal(responsibility.group, 'west');
  assert.match(responsibility.reasons.map((row) => row.message).join(' '), /west.*继续|继续负责/);
});

test('已接手的交接保留；迟到校正只要求重新确认，不抹掉历史', () => {
  const service = serviceWith({
    signals: [{ id: 'sig', sample: 'sig', rev: 1, tracker: 'dev-1', at: '2027-04-02T05:00:00Z', zoneCode: 'E1' }],
    handoverNotes: [
      { id: 'ho-1', animal: 'band-A', from: 'west', to: 'east', signal: 'sig', issuedAt: '2027-04-02T05:05:00Z' }
    ]
  });
  service.acceptHandover('ho-1', { by: 'east' }, at('2027-04-02T05:10:00Z'));
  const task = service.createPatrolTask(
    { animal: 'band-A', zone: 'east', assignedGroup: 'east', kind: 'observe' },
    at('2027-04-02T05:15:00Z')
  );
  service.dispatchPatrolTask(task.id, {}, at('2027-04-02T05:16:00Z'));
  service.completePatrolTask(task.id, { outcome: '已巡视' }, at('2027-04-02T05:30:00Z'));

  service.revokeSignal({ signal: 'sig', reason: '校时错误' }, at('2027-04-02T06:00:00Z'));

  const ledger = service.handoverLedger();
  assert.equal(ledger[0].status, 'accepted');
  const responsibility = service.responsibilityAt('band-A', at('2027-04-02T06:10:00Z'));
  assert.equal(responsibility.group, 'east');
  assert.equal(responsibility.reconfirmation.required, true);
  const tasks = service.patrolQueue({ status: 'completed', asOf: '2027-04-02T06:20:00Z' });
  assert.equal(tasks.length, 1);
  assert.equal(tasks[0].status, 'completed');
});

test('交接接手时在途工单交还，已完成工单保留原记录', () => {
  const service = serviceWith({
    signals: [{ id: 'sig', sample: 'sig', rev: 1, tracker: 'dev-1', at: '2027-04-02T05:00:00Z', zoneCode: 'E1' }],
    handoverNotes: [
      { id: 'ho-1', animal: 'band-A', from: 'west', to: 'east', signal: 'sig', issuedAt: '2027-04-02T05:05:00Z' }
    ]
  });
  const done = service.createPatrolTask(
    { animal: 'band-A', zone: 'west', assignedGroup: 'west' },
    at('2027-04-02T05:06:00Z')
  );
  service.dispatchPatrolTask(done.id, {}, at('2027-04-02T05:07:00Z'));
  service.completePatrolTask(done.id, {}, at('2027-04-02T05:08:00Z'));

  const open = service.createPatrolTask(
    { animal: 'band-A', zone: 'west', assignedGroup: 'west' },
    at('2027-04-02T05:09:00Z')
  );
  service.dispatchPatrolTask(open.id, {}, at('2027-04-02T05:09:30Z'));

  const accepted = service.acceptHandover('ho-1', { by: 'east' }, at('2027-04-02T05:10:00Z'));
  assert.equal(accepted.affectedTasks.length, 1);
  assert.equal(accepted.affectedTasks[0].id, open.id);
  assert.equal(accepted.affectedTasks[0].status, 'returned');
  assert.equal(service.snapshotData().patrolTasks.find((row) => row.id === done.id).status, 'completed');
});

test('已派工单在接手后可以明确由原组完成，避免两组重复出动', () => {
  const service = serviceWith({
    signals: [{ id: 'sig', sample: 'sig', rev: 1, tracker: 'dev-1', at: '2027-04-02T05:00:00Z', zoneCode: 'E1' }],
    handoverNotes: [
      { id: 'ho-1', animal: 'band-A', from: 'west', to: 'east', signal: 'sig', issuedAt: '2027-04-02T05:05:00Z' }
    ]
  });
  const task = service.createPatrolTask(
    { animal: 'band-A', zone: 'west', assignedGroup: 'west' },
    at('2027-04-02T05:06:00Z')
  );
  service.dispatchPatrolTask(task.id, {}, at('2027-04-02T05:07:00Z'));
  service.acceptHandover('ho-1', { by: 'east' }, at('2027-04-02T05:10:00Z'));

  const kept = service.decidePatrolTask(
    task.id,
    'complete_by_original',
    { reason: '巡护员已在现场，完成后交接' },
    at('2027-04-02T05:12:00Z')
  );
  assert.equal(kept.status, 'accepted');
  assert.equal(kept.keepWithOriginal, true);
  service.completePatrolTask(task.id, { outcome: '原组完成' }, at('2027-04-02T05:40:00Z'));
  assert.equal(service.snapshotData().patrolTasks.find((row) => row.id === task.id).status, 'completed');
});

/* --------------------------------------------------------------------------
 * 提醒
 * ------------------------------------------------------------------------ */

test('设备长期静默时区分设备检查、现场观察与明确重捕，且不推断死亡', () => {
  const service = serviceWith({
    signals: [{ id: 'sig', sample: 'sig', rev: 1, tracker: 'dev-1', at: '2027-04-02T05:00:00Z', zoneCode: 'W1' }]
  });
  const stale = service.reminder('band-A', at('2027-04-10T00:00:00Z'));
  assert.equal(stale.kind, 'device_check');
  assert.equal(stale.presumedDead, false);
  assert.equal(stale.presumedMissing, false);

  service.registerRecapture(
    { animal: 'band-A', at: '2027-04-10T00:00:00Z', zoneCode: 'W1', condition: '健康' },
    at('2027-04-10T00:10:00Z')
  );
  const recaptured = service.reminder('band-A', at('2027-04-10T00:20:00Z'));
  assert.equal(recaptured.kind, 'recapture_confirmed');
  assert.equal(recaptured.presumedDead, false);
  assert.ok(recaptured.actions.includes('no_mortality_presumption'));
});

test('设备仍新鲜但长期没有直接观察时，提醒现场观察', () => {
  const service = serviceWith({
    signals: [{ id: 'sig', sample: 'sig', rev: 1, tracker: 'dev-1', at: '2027-04-02T05:00:00Z', zoneCode: 'W1' }]
  });
  const reminder = service.reminder('band-A', at('2027-04-02T08:00:00Z'));
  assert.equal(reminder.kind, 'field_observation');
  assert.ok(reminder.actions.includes('observe_field'));
});

/* --------------------------------------------------------------------------
 * 下一季：新放归、设备复用、在线可领取工单
 * ------------------------------------------------------------------------ */

test('下一季新登记放归并复用旧设备时，历史采样仍按各自采样时刻归属', () => {
  const service = serviceWith({
    animals: [
      { id: 'band-A', releaseAt: '2027-04-01T00:00:00Z', phase: 'early' },
      { id: 'band-B', releaseAt: '2027-04-02T00:00:00Z', phase: 'early' }
    ],
    signals: [
      { id: 'last-season', sample: 'last-season', rev: 1, tracker: 'dev-1', at: '2027-04-02T05:00:00Z', zoneCode: 'W1' }
    ]
  });
  const before = service.snapshotData().bindings.find((row) => row.animal === 'band-B');
  assert.equal(before.until, undefined);
  service.registerRelease(
    { animal: 'band-C', releaseAt: '2027-10-01T00:00:00Z', phase: 'early', tracker: 'dev-1' },
    at('2027-10-01T00:00:00Z')
  );
  const binding = service.snapshotData().bindings.find((row) => row.animal === 'band-C');
  assert.equal(binding.tracker, 'dev-1');
  const closed = service.snapshotData().bindings.find((row) => row.animal === 'band-B');
  assert.equal(closed.until, '2027-10-01T00:00:00.000Z');
  assert.equal(service.explainSample('last-season', at('2027-10-02T00:00:00Z')).animal, 'band-A');
  assert.equal(service.explainSample('last-season', at('2027-10-02T00:00:00Z')).binding.id, 'b-A');

  const task = service.createPatrolTask(
    { animal: 'band-C', zone: 'west', assignedGroup: 'west', reason: '新季首巡' },
    at('2027-10-01T01:00:00Z')
  );
  const queue = service.patrolQueue({ asOf: '2027-10-01T02:00:00Z' });
  assert.equal(queue.find((row) => row.id === task.id).claimable, true);
  const claimed = service.claimPatrolTask(task.id, { by: 'west' }, at('2027-10-01T03:00:00Z'));
  assert.equal(claimed.task.status, 'accepted');
  assert.equal(claimed.task.doesNotTransferJurisdiction, true);
});

/* --------------------------------------------------------------------------
 * 管理查询与公众窗口
 * ------------------------------------------------------------------------ */

test('值班负责人可按天查询承担组、交接原因与证据影响', () => {
  const service = serviceWith({
    signals: [{ id: 'sig', sample: 'sig', rev: 1, tracker: 'dev-1', at: '2027-04-02T05:00:00Z', zoneCode: 'E1' }],
    handoverNotes: [
      { id: 'ho-1', animal: 'band-A', from: 'west', to: 'east', signal: 'sig', issuedAt: '2027-04-02T05:05:00Z' }
    ]
  });
  service.voidHandover('ho-1', { reason: '远端校时错误' }, at('2027-04-02T05:06:00Z'));
  const report = service.dailyReport({ date: '2027-04-02', at: '2027-04-02T05:30:00Z' });
  assert.equal(report.animals.find((row) => row.animal === 'band-A').responsibility.group, 'west');
  const ledger = service.handoverLedger();
  assert.equal(ledger[0].status, 'voided');
  assert.equal(ledger[0].events.some((event) => event.type === 'handover_voided'), true);

  const trail = service.evidenceTrail('band-A', at('2027-04-02T05:30:00Z'));
  assert.equal(trail.some((row) => row.kind === 'signal' && row.sample === 'sig'), true);
});

test('公众窗口不泄露位置、设备身份或采样编号', () => {
  const service = serviceWith({
    sightings: [
      { id: 'w-1', kind: 'ring', animal: 'band-A', zoneCode: 'W1', at: '2027-04-02T05:00:00Z', condition: '活跃' },
      { id: 'w-2', kind: 'species', zoneCode: 'E1', at: '2027-04-02T05:10:00Z' }
    ]
  });
  const rows = service.publicObservations(at('2027-04-02T06:00:00Z'));
  assert.equal(rows.length, 2);
  for (const row of rows) {
    const keys = Object.keys(row);
    for (const forbidden of ['zoneCode', 'tracker', 'sample', 'animal', 'id', 'observerZone']) {
      assert.equal(keys.includes(forbidden), false, `公众字段不应包含 ${forbidden}`);
    }
  }
  assert.equal(rows[0].observationStage, 'confirmed_individual');
  assert.equal(rows[1].observationStage, 'pending_review');
});
