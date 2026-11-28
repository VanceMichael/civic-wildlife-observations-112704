import { badRequest, notFound } from './errors.js';
import { findById, makeId, ms, rows } from './data.js';
import { parseInstant, requireText } from './time.js';

export const CONFLICT_WINDOW_MS = 15 * 60 * 1000;

/* --------------------------------------------------------------------------
 * 一、采样版本与撤销
 *
 * - 同一 sample 只认 rev 最大的版本；旧版被新版取代后永不回退。
 * - 一条采样在查询时刻是否“已知”，用 receivedAt（缺省取采样时刻 at）判断；
 *   归属仍然只用采样时刻 at 和当时的绑定，绝不使用 receivedAt 猜位置。
 * - 撤销可以指向具体 signal、sample、tracker，或一段采样时间范围。
 *   撤销只影响被指向的版本；不会把旧版重新启用。
 * ------------------------------------------------------------------------ */

export function sampleKey(signal) {
  return signal.sample ?? signal.id;
}

export function knownAt(signal) {
  // 联调资料没有 receivedAt 时，把采样时刻视为已知时刻；这不用于归属判断。
  return ms(signal.receivedAt) ?? ms(signal.at);
}

export function revisionsBySample(data) {
  const groups = new Map();
  for (const signal of rows(data, 'signals')) {
    const key = sampleKey(signal);
    if (!groups.has(key)) groups.set(key, []);
    groups.get(key).push(signal);
  }
  for (const list of groups.values()) {
    list.sort((a, b) => Number(b.rev) - Number(a.rev) || String(b.id).localeCompare(String(a.id)));
  }
  return groups;
}

export function latestRevisionKnown(data, sample, asOf) {
  const revisions = (revisionsBySample(data).get(sample) ?? []).filter((signal) => {
    const known = knownAt(signal);
    return known !== null && known <= asOf;
  });
  if (revisions.length === 0) return null;
  return revisions[0];
}

function revocationKnowledge(row) {
  if (row.inline) return -Infinity;
  return ms(row.revokedAt) ?? -Infinity;
}

function revocationMatches(row, signal) {
  if (row.signal && row.signal !== signal.id) return false;
  if (row.sample && row.sample !== sampleKey(signal)) return false;
  if (row.tracker && row.tracker !== signal.tracker) return false;
  if (row.rev !== undefined && row.rev !== null && Number(row.rev) !== Number(signal.rev)) return false;
  const at = ms(signal.at);
  if (row.fromMs !== null || row.toMs !== null) {
    if (at === null) return false;
    if (row.fromMs !== null && at < row.fromMs) return false;
    if (row.toMs !== null && at > row.toMs) return false;
  }
  if (!row.signal && !row.sample && !row.tracker && row.fromMs === null && row.toMs === null) return false;
  return true;
}

export function revocationsForSignal(data, signal, { asOf = Number.POSITIVE_INFINITY } = {}) {
  const stored = rows(data, 'signalRevocations').map((row) => ({
    ...row,
    fromMs: row.from ? Date.parse(row.from) : null,
    toMs: row.to ? Date.parse(row.to) : null,
    revokedAtMs: revocationKnowledge(row)
  }));
  if (signal.revoked === true || signal.status === 'revoked') {
    stored.push({
      id: `${signal.id}:inline-revocation`,
      signal: signal.id,
      reason: signal.revokeReason ?? '信号记录本身标记为撤销',
      inline: true,
      revokedAtMs: -Infinity
    });
  }
  return stored.filter((row) => revocationMatches(row, signal) && row.revokedAtMs <= asOf);
}

/* --------------------------------------------------------------------------
 * 二、设备绑定
 *
 * 绑定是左闭右开区间。未写 until 的绑定在下一段同设备绑定开始时自动结束；
 * 没有下一段时保持开放。采样落在多个绑定内是“归属不唯一”，不能挑一个。
 * ------------------------------------------------------------------------ */

export function bindingIntervals(data, trackerId) {
  const list = rows(data, 'bindings')
    .filter((binding) => binding.tracker === trackerId && Number.isFinite(Date.parse(binding.from)))
    .sort((a, b) => Date.parse(a.from) - Date.parse(b.from) || String(a.id).localeCompare(String(b.id)));

  return list.map((binding, index) => {
    const startMs = Date.parse(binding.from);
    let endMs = binding.until ? Date.parse(binding.until) : null;
    const next = list[index + 1];
    if (next) {
      const nextStart = Date.parse(next.from);
      if (endMs === null || nextStart < endMs) endMs = nextStart;
    }
    return { ...binding, startMs, endMs, open: binding.until === undefined || binding.until === null };
  });
}

export function bindingAt(data, trackerId, at) {
  const atMs = typeof at === 'number' ? at : Date.parse(at);
  if (!Number.isFinite(atMs)) return { status: 'invalid_time', active: [], intervals: bindingIntervals(data, trackerId) };
  const intervals = bindingIntervals(data, trackerId);
  const active = intervals.filter((binding) => atMs >= binding.startMs && (binding.endMs === null || atMs < binding.endMs));
  if (active.length === 1) return { status: 'active', active, intervals };
  if (active.length > 1) return { status: 'ambiguous', active, intervals };
  return { status: 'none', active: [], intervals };
}

function intervalLabel(binding) {
  const end = binding.until ?? (binding.endMs === null ? '开放' : new Date(binding.endMs).toISOString());
  return `${binding.id} [${binding.from}, ${end})`;
}

function nearestBindingHint(intervals, atMs) {
  let best = null;
  for (const binding of intervals) {
    const distance =
      atMs < binding.startMs
        ? binding.startMs - atMs
        : binding.endMs !== null && atMs >= binding.endMs
          ? atMs - binding.endMs
          : 0;
    if (best === null || distance < best.distance) best = { binding, distance };
  }
  if (!best) return null;
  return `最近的绑定是 ${intervalLabel(best.binding)}`;
}

export function attributionForRevision(data, signal) {
  const tracker = findById(data, 'trackers', signal.tracker);
  const reasons = [];
  if (!tracker) {
    reasons.push({ code: 'unknown_tracker', message: `设备 ${signal.tracker} 未登记，不能归属` });
    return { status: 'unattributed', animal: null, binding: null, reasons };
  }
  const atMs = ms(signal.at);
  if (atMs === null) {
    reasons.push({ code: 'invalid_sample_time', message: '采样时间缺失或无效，不能按采样时刻查询绑定' });
    return { status: 'unattributed', animal: null, binding: null, reasons };
  }

  const lookup = bindingAt(data, signal.tracker, atMs);
  if (lookup.status === 'none') {
    const hint = nearestBindingHint(lookup.intervals, atMs);
    reasons.push({
      code: 'no_binding_at_sample_time',
      message:
        `采样时间 ${signal.at} 不在设备 ${signal.tracker} 的任何绑定区间内；` +
        `不能用收到时间代替采样时间推断归属${hint ? `。${hint}` : ''}`
    });
    return { status: 'unattributed', animal: null, binding: null, reasons, intervals: lookup.intervals };
  }
  if (lookup.status === 'ambiguous') {
    reasons.push({
      code: 'ambiguous_binding',
      message: `采样时间 ${signal.at} 同时落在 ${lookup.active.map((binding) => binding.id).join('、')} 内，归属不唯一`
    });
    return { status: 'unattributed', animal: null, binding: null, reasons, intervals: lookup.intervals };
  }

  const binding = lookup.active[0];
  const animal = findById(data, 'animals', binding.animal);
  if (!animal) {
    reasons.push({ code: 'unknown_animal', message: `绑定 ${binding.id} 指向未登记的动物 ${binding.animal}` });
    return { status: 'unattributed', animal: null, binding, reasons };
  }
  reasons.push({
    code: 'binding_at_sample_time',
    message: `采样时间 ${signal.at} 落在 ${binding.id} 内，该绑定当时把设备 ${signal.tracker} 登记给 ${animal.id}`
  });
  return { status: 'attributed', animal: animal.id, animalRecord: animal, binding, reasons };
}

/* --------------------------------------------------------------------------
 * 三、解释一条采样
 * ------------------------------------------------------------------------ */

function revisionSummary(data, revision, { asOf, effectiveId }) {
  const known = knownAt(revision);
  const knownAsOf = known !== null && known <= asOf;
  const revocations = revocationsForSignal(data, revision, { asOf });
  return {
    id: revision.id,
    rev: revision.rev,
    tracker: revision.tracker,
    at: revision.at,
    zoneCode: revision.zoneCode ?? null,
    receivedAt: revision.receivedAt ?? null,
    knownAt: known === null ? null : new Date(known).toISOString(),
    knownAsOf,
    effective: revision.id === effectiveId,
    usable: revision.id === effectiveId && revocations.length === 0,
    revokedAsOf: revocations.length > 0,
    revocations,
    attribution: attributionForRevision(data, revision)
  };
}

/**
 * @param {object} options.asOf 查询时刻（毫秒）。决定“哪些版本已经收到/撤销已知”，
 *   但不影响归属；归属始终由采样时刻与当时绑定决定。
 */
export function resolveSample(data, sample, { asOf = Date.now() } = {}) {
  const all = revisionsBySample(data).get(sample) ?? [];
  if (all.length === 0) throw notFound(`采样 ${sample}`);
  const effective = latestRevisionKnown(data, sample, asOf);
  const effectiveId = effective?.id ?? null;
  const revisions = all.map((revision) => revisionSummary(data, revision, { asOf, effectiveId }));

  if (!effective) {
    return {
      sample,
      tracker: all[0].tracker,
      effectiveSignalId: null,
      latestKnownSignalId: null,
      rev: null,
      at: null,
      zoneCode: null,
      receivedAt: null,
      status: 'not_received_yet',
      credible: false,
      animal: null,
      binding: null,
      attribution: null,
      revisions,
      revocations: [],
      reasons: [{ code: 'not_received_yet', message: `采样 ${sample} 在查询时刻尚未收到任何版本` }]
    };
  }

  const sameRev = all.filter(
    (revision) => Number(revision.rev) === Number(effective.rev) && (knownAt(revision) ?? Infinity) <= asOf
  );
  const duplicated = sameRev.length > 1;
  const revocations = revocationsForSignal(data, effective, { asOf });
  const revoked = revocations.length > 0;
  const attribution = attributionForRevision(data, effective);

  let status;
  let reasons;
  if (duplicated) {
    status = 'ambiguous_revision';
    reasons = [
      {
        code: 'duplicate_revision',
        message: `采样 ${sample} 存在多个 rev ${effective.rev} 的传输记录（${sameRev.map((row) => row.id).join('、')}），不能确定哪一版有效`
      }
    ];
  } else if (revoked) {
    status = 'revoked';
    reasons = [
      {
        code: 'effective_revision_revoked',
        message: `采样 ${sample} 的有效版本 rev ${effective.rev} 已被撤销，不能作为归属依据；不会回退到旧版`,
        revocations
      }
    ];
  } else {
    status = attribution.status;
    reasons = attribution.reasons;
  }

  const credible =
    status === 'attributed' && !revoked && ms(effective.at) !== null && Date.parse(effective.at) <= asOf;

  if (status === 'attributed' && !credible && Date.parse(effective.at) > asOf) {
    reasons.push({
      code: 'sample_time_in_future',
      message: `采样时间 ${effective.at} 晚于查询时刻，不能作为当前去向或新鲜度依据`
    });
  }

  return {
    sample,
    tracker: effective.tracker,
    effectiveSignalId: revoked || duplicated ? null : effective.id,
    latestKnownSignalId: effective.id,
    rev: effective.rev,
    at: effective.at,
    zoneCode: effective.zoneCode ?? null,
    receivedAt: effective.receivedAt ?? null,
    status,
    credible,
    animal: attribution.animal,
    binding: attribution.binding,
    attribution,
    revisions,
    revocations,
    reasons
  };
}

export function allSamples(data) {
  return [...revisionsBySample(data).keys()];
}

export function resolveAllSamples(data, options) {
  return allSamples(data).map((sample) => resolveSample(data, sample, options));
}

/** 解释某条传输记录，而不是整条采样。 */
export function signalCredibility(data, signalOrId, { asOf = Date.now() } = {}) {
  const signal = typeof signalOrId === 'string' ? findById(data, 'signals', signalOrId) : signalOrId;
  if (!signal) return { credible: false, effective: false, reason: 'signal_not_found', resolution: null };
  const resolution = resolveSample(data, sampleKey(signal), { asOf });
  const isEffective = resolution.latestKnownSignalId === signal.id;
  const credible = isEffective && resolution.credible;
  let reason = 'effective_credible_sample';
  if (!isEffective) {
    if (resolution.latestKnownSignalId === null) reason = 'not_received_yet';
    else if (resolution.status === 'revoked') reason = 'signal_revoked';
    else if (resolution.status === 'ambiguous_revision') reason = 'ambiguous_revision';
    else reason = 'superseded_revision';
  } else if (!resolution.credible) {
    if (resolution.status === 'attributed') reason = 'sample_time_in_future';
    else reason = resolution.status;
  }
  return { credible, effective: isEffective, reason, resolution };
}

/* --------------------------------------------------------------------------
 * 四、写入校验
 * ------------------------------------------------------------------------ */

export function validateSignalPayload(data, payload, { asOf = Date.now() } = {}) {
  const sample = requireText(payload.sample, 'sample', { max: 80 });
  const tracker = requireText(payload.tracker, 'tracker', { max: 80 });
  const at = parseInstant(payload.at, 'at');
  if (!findById(data, 'trackers', tracker)) throw badRequest(`设备 ${tracker} 未登记`);
  if (!Number.isInteger(Number(payload.rev)) || Number(payload.rev) < 1) throw badRequest('rev 必须是正整数');
  const receivedAt = payload.receivedAt ? parseInstant(payload.receivedAt, 'receivedAt') : asOf;
  const zoneCode =
    payload.zoneCode === undefined || payload.zoneCode === null ? null : requireText(payload.zoneCode, 'zoneCode', { max: 80 });
  return {
    sample,
    tracker,
    at: new Date(at).toISOString(),
    rev: Number(payload.rev),
    receivedAt: new Date(receivedAt).toISOString(),
    zoneCode,
    note: payload.note ? requireText(payload.note, 'note', { max: 500 }) : null
  };
}

export function duplicateRevision(data, candidate) {
  return rows(data, 'signals').filter(
    (signal) => sampleKey(signal) === candidate.sample && Number(signal.rev) === candidate.rev
  );
}

export function validateRevocationPayload(data, payload, { asOf = Date.now() } = {}) {
  const signalId = payload.signal ? requireText(payload.signal, 'signal', { max: 80 }) : null;
  if (signalId && !findById(data, 'signals', signalId)) throw badRequest(`信号 ${signalId} 不存在`);
  const sample = payload.sample ? requireText(payload.sample, 'sample', { max: 80 }) : null;
  if (sample && !revisionsBySample(data).has(sample)) throw badRequest(`采样 ${sample} 不存在`);
  const tracker = payload.tracker ? requireText(payload.tracker, 'tracker', { max: 80 }) : null;
  if (tracker && !findById(data, 'trackers', tracker)) throw badRequest(`设备 ${tracker} 未登记`);
  const rev = payload.rev === undefined || payload.rev === null ? null : Number(payload.rev);
  if (rev !== null && (!Number.isInteger(rev) || rev < 1)) throw badRequest('rev 必须是正整数');
  const from = payload.from ? parseInstant(payload.from, 'from') : null;
  const to = payload.to ? parseInstant(payload.to, 'to') : null;
  if (from !== null && to !== null && from > to) throw badRequest('from 不能晚于 to');
  if (!signalId && !sample && !tracker && from === null && to === null) {
    throw badRequest('撤销必须指定 signal、sample、tracker 或采样时间范围');
  }
  const reason = payload.reason ? requireText(payload.reason, 'reason', { max: 500 }) : '厂商撤销校时错误数据';
  return {
    id: makeId('rv', rows(data, 'signalRevocations').map((row) => row.id)),
    signal: signalId,
    sample,
    tracker,
    rev,
    from: from === null ? null : new Date(from).toISOString(),
    to: to === null ? null : new Date(to).toISOString(),
    reason,
    revokedAt: payload.revokedAt ? new Date(parseInstant(payload.revokedAt, 'revokedAt')).toISOString() : new Date(asOf).toISOString()
  };
}

export function affectedSamples(data, revocation) {
  const sampleSet = new Set();
  const row = { ...revocation, fromMs: revocation.from ? Date.parse(revocation.from) : null, toMs: revocation.to ? Date.parse(revocation.to) : null };
  for (const signal of rows(data, 'signals')) {
    if (revocationMatches(row, signal)) sampleSet.add(sampleKey(signal));
  }
  return [...sampleSet];
}
