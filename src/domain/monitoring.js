import { badRequest, conflict, notFound, unprocessable } from './errors.js';
import { appendEvent, findById, makeId, ms, rows } from './data.js';
import { parseInstant, requireText } from './time.js';
import { CONFLICT_WINDOW_MS, resolveSample, sampleKey } from './signals.js';
import { classifySighting, directObservations } from './observations.js';
import { servingZones, zoneById } from './zones.js';

/* --------------------------------------------------------------------------
 * 证据汇总：当前归属、位置、新鲜度
 * ------------------------------------------------------------------------ */

export function credibleSignalsForAnimal(data, animalId, { asOf = Date.now(), since = null } = {}) {
  const result = [];
  for (const sample of new Set(rows(data, 'signals').map(sampleKey))) {
    const resolution = resolveSample(data, sample, { asOf });
    if (!resolution.credible || resolution.animal !== animalId) continue;
    if (since !== null && ms(resolution.at) < since) continue;
    result.push(resolution);
  }
  return result.sort((a, b) => Date.parse(b.at) - Date.parse(a.at) || String(b.sample).localeCompare(String(a.sample)));
}

export function directEvidenceForAnimal(data, animalId, { asOf = Date.now(), since = null } = {}) {
  return directObservations(data, animalId, { asOf }).filter(
    (observation) => since === null || Date.parse(observation.at) >= since
  );
}

export function recapturesForAnimal(data, animalId, { asOf = Date.now() } = {}) {
  return rows(data, 'recaptures')
    .filter((row) => row.animal === animalId && (row.status ?? 'confirmed') !== 'voided' && ms(row.at) <= asOf)
    .sort((a, b) => Date.parse(b.at) - Date.parse(a.at));
}

export function animalSnapshot(data, animalId, { asOf = Date.now(), includeConflict = true } = {}) {
  const animal = findById(data, 'animals', animalId);
  if (!animal) throw notFound(`动物 ${animalId}`);
  const signals = credibleSignalsForAnimal(data, animalId, { asOf });
  const observations = directEvidenceForAnimal(data, animalId, { asOf });
  const recaptures = recapturesForAnimal(data, animalId, { asOf });
  const current = currentEvidence(data, animalId, { asOf, signals, observations });
  const conflict = includeConflict
    ? conflictFrom(data, animalId, { signals, observations })
    : { conflicted: false };
  return { animal, signals, observations, recaptures, current, conflict };
}

function conflictFrom(data, animalId, { signals, observations }) {
  const signalRecords = [];
  const sightingRecords = [];
  for (const signal of signals) {
    if (!signal.zoneCode) continue;
    signalRecords.push({
      type: 'signal',
      id: signal.effectiveSignalId,
      sample: signal.sample,
      at: signal.at,
      zoneCode: signal.zoneCode,
      label: `设备采样 ${signal.sample}`
    });
  }
  for (const observation of observations) {
    if (!observation.zoneCode) continue;
    sightingRecords.push({
      type: 'sighting',
      id: observation.id,
      at: observation.at,
      zoneCode: observation.zoneCode,
      label: `直接观察 ${observation.id}（${observation.kind}）`
    });
  }
  const records = [...signalRecords, ...sightingRecords];
  if (records.length < 2 || signalRecords.length === 0 || sightingRecords.length === 0) {
    return { conflicted: false, records, pairs: [] };
  }
  records.sort((a, b) => Date.parse(b.at) - Date.parse(a.at) || String(b.id).localeCompare(String(a.id)));
  const latestMs = Date.parse(records[0].at);
  const windowStart = latestMs - CONFLICT_WINDOW_MS;
  const within = records.filter((record) => Date.parse(record.at) >= windowStart && Date.parse(record.at) <= latestMs);
  const pairs = [];
  for (const signal of within.filter((record) => record.type === 'signal')) {
    for (const sighting of within.filter((record) => record.type === 'sighting')) {
      const zonesA = servingZones(data, signal.zoneCode).map((zone) => zone.id);
      const zonesB = servingZones(data, sighting.zoneCode).map((zone) => zone.id);
      if (zonesA.length === 0 || zonesB.length === 0) continue;
      if (zonesA.some((id) => zonesB.includes(id))) continue;
      pairs.push({
        signal,
        sighting,
        reason: `${signal.label}（${signal.zoneCode}）与 ${sighting.label}（${sighting.zoneCode}）在十五分钟内出现，但两处没有共同负责组`,
        zonesA,
        zonesB
      });
    }
  }
  return {
    conflicted: pairs.length > 0,
    window: { from: new Date(windowStart).toISOString(), to: new Date(latestMs).toISOString() },
    records: within,
    pairs,
    animal: animalId
  };
}

/**
 * 当前可信位置只取“最新一条可信证据”。若最新证据是设备信号，
 * 且它落在某组范围；若最新是直接观察，则以观察位置为准。
 * 冲突时返回 disputed，不返回确定结论。
 */
export function currentEvidence(data, animalId, { asOf = Date.now(), signals = null, observations = null } = {}) {
  const evidence = [];
  for (const signal of signals ?? credibleSignalsForAnimal(data, animalId, { asOf })) {
    if (!signal.zoneCode) continue;
    evidence.push({
      type: 'signal',
      id: signal.effectiveSignalId,
      sample: signal.sample,
      at: signal.at,
      zoneCode: signal.zoneCode,
      source: 'tracker'
    });
  }
  for (const observation of observations ?? directEvidenceForAnimal(data, animalId, { asOf })) {
    if (!observation.zoneCode) continue;
    evidence.push({
      type: 'sighting',
      id: observation.id,
      at: observation.at,
      zoneCode: observation.zoneCode,
      source: 'direct_observation'
    });
  }
  evidence.sort((a, b) => Date.parse(b.at) - Date.parse(a.at) || String(b.id).localeCompare(String(a.id)));
  if (evidence.length === 0) {
    return { status: 'no_credible_evidence', at: null, zoneCode: null, evidence: [] };
  }
  const latest = evidence[0];
  const latestMs = Date.parse(latest.at);
  const nearby = evidence.filter((record) => latestMs - Date.parse(record.at) <= CONFLICT_WINDOW_MS);
  // 只有“设备信号 vs 直接实见”才构成辖区不兼容；同类证据的移动/重复不按冲突处理。
  const signalsNearby = nearby.filter((record) => record.type === 'signal');
  const sightingsNearby = nearby.filter((record) => record.type === 'sighting');
  const incompatible = [];
  // 业务要求只把“设备信号 vs 直接实见”的不兼容交给救护人员裁定。
  for (const signal of signalsNearby) {
    for (const sighting of sightingsNearby) {
      const signalGroups = servingZones(data, signal.zoneCode).map((zone) => zone.id);
      const sightingGroups = servingZones(data, sighting.zoneCode).map((zone) => zone.id);
      if (signalGroups.length === 0 || sightingGroups.length === 0) continue;
      if (signalGroups.some((id) => sightingGroups.includes(id))) continue;
      incompatible.push({ signal, sighting, zonesA: signalGroups, zonesB: sightingGroups });
    }
  }
  if (incompatible.length > 0) {
    return {
      status: 'disputed',
      at: latest.at,
      zoneCode: latest.zoneCode,
      evidence: nearby,
      conflictPairs: incompatible,
      reason: '最近十五分钟内的设备信号与直接实见分属不兼容的辖区，需救护人员裁定，不能给出确定去向'
    };
  }
  return { status: 'credible', at: latest.at, zoneCode: latest.zoneCode, evidence: nearby, basis: latest };
}

/* --------------------------------------------------------------------------
 * 责任：辖区 → 当班组 → 已接手交接 → 支援
 * ------------------------------------------------------------------------ */

function onDutyGroups(data, zoneCode, asOf) {
  return servingZones(data, zoneCode, { at: asOf, onlyOnDuty: true }).map((zone) => zone.id);
}

/**
 * 初始责任基线：优先放归时登记的放归网格；否则取放归后最早一条仍可信的
 * 位置证据。只有该网格唯一对应一个组时，才建立基线。之后责任具有粘性，
 * 证据移动不会自动把责任转给新网格的组，必须经明确接手或救护裁定。
 */
export function establishedBaseline(data, animalId, { asOf = Date.now(), signals, observations } = {}) {
  const animal = findById(data, 'animals', animalId);
  if (!animal) return null;
  const releaseMs = ms(animal.releaseAt);

  if (animal.releaseZone) {
    const groups = onDutyGroups(data, animal.releaseZone, asOf);
    if (groups.length === 1) {
      return {
        group: groups[0],
        basis: 'release_zone',
        zoneCode: animal.releaseZone,
        at: animal.releaseAt,
        establishedAt: animal.releaseAt
      };
    }
    if (groups.length > 1) {
      return { group: null, basis: 'release_zone_shared', zoneCode: animal.releaseZone, candidateGroups: groups, at: animal.releaseAt };
    }
  }

  const evidence = [];
  for (const signal of signals) {
    if (signal.zoneCode) evidence.push({ type: 'signal', id: signal.effectiveSignalId, sample: signal.sample, at: signal.at, zoneCode: signal.zoneCode });
  }
  for (const observation of observations) {
    if (observation.zoneCode) evidence.push({ type: 'sighting', id: observation.id, at: observation.at, zoneCode: observation.zoneCode });
  }
  const eligible = evidence
    .filter((row) => releaseMs === null || Date.parse(row.at) >= releaseMs)
    .sort((a, b) => Date.parse(a.at) - Date.parse(b.at) || String(a.id).localeCompare(String(b.id)));
  if (eligible.length === 0) return null;

  const earliest = eligible[0];
  const groups = onDutyGroups(data, earliest.zoneCode, asOf);
  if (groups.length === 1) {
    return {
      group: groups[0],
      basis: 'earliest_credible_evidence',
      zoneCode: earliest.zoneCode,
      at: earliest.at,
      evidence: earliest
    };
  }
  if (groups.length > 1) {
    return {
      group: null,
      basis: 'earliest_zone_shared',
      zoneCode: earliest.zoneCode,
      candidateGroups: groups,
      at: earliest.at,
      evidence: earliest
    };
  }
  return { group: null, basis: 'earliest_zone_unserved', zoneCode: earliest.zoneCode, at: earliest.at, evidence: earliest };
}

/**
 * 交接在某个查询时刻的有效状态。写入时留下的 acceptedAt/voidedAt 让历史查询
 * 能看到“当时还没被撤销”，而不是用今天的撤销结果改写过去。
 */
export function effectiveHandoverStatus(note, asOf = Date.now()) {
  const at = typeof asOf === 'number' ? asOf : Date.parse(asOf);
  const acceptedAt = ms(note.acceptedAt);
  const voidedAt = ms(note.voidedAt);
  if (voidedAt !== null && voidedAt <= at) return 'voided';
  if (acceptedAt !== null && acceptedAt <= at) return 'accepted';
  // 撤销/接手发生在查询时刻之后：回看历史时仍是待接手。
  if (note.status === 'accepted' || note.status === 'voided') return 'requested';
  return note.status;
}

export function activeHandoverFor(data, animalId, { asOf = Date.now() } = {}) {
  return rows(data, 'handoverNotes').find(
    (note) =>
      note.animal === animalId &&
      effectiveHandoverStatus(note, asOf) === 'accepted' &&
      ms(note.acceptedAt) <= asOf
  ) ?? null;
}

export function pendingHandoversFor(data, animalId, { asOf = Date.now() } = {}) {
  return rows(data, 'handoverNotes')
    .filter((note) => note.animal === animalId && effectiveHandoverStatus(note, asOf) === 'requested')
    .sort((a, b) => Date.parse(a.issuedAt) - Date.parse(b.issuedAt) || String(a.id).localeCompare(String(b.id)));
}

export function pendingHandoverFor(data, animalId, { asOf = Date.now() } = {}) {
  return pendingHandoversFor(data, animalId, { asOf })[0] ?? null;
}

/**
 * 交接请求是否仍有有效依据。尚未接手的请求如果依据被校正撤销，
 * 不能当作越界事实，原组持续负责。已接手的交接不会因此消失，
 * 只会要求重新确认当前去向。
 */
export function handoverValidity(data, note, { asOf = Date.now() } = {}) {
  const status = effectiveHandoverStatus(note, asOf);
  if (status === 'voided') {
    return { valid: false, code: 'handover_voided', message: note.voidReason ?? '交接请求已撤回' };
  }
  const sampleIds = new Set(note.basis?.sampleIds ?? []);
  if (note.signal) {
    const signal = findById(data, 'signals', note.signal);
    if (signal) sampleIds.add(sampleKey(signal));
  }
  if (sampleIds.size === 0) return { valid: true, code: 'no_sample_basis', sampleIds: [] };

  for (const sample of sampleIds) {
    const resolution = resolveSample(data, sample, { asOf });
    if (!resolution.credible || resolution.animal !== note.animal) {
      return {
        valid: false,
        code: 'basis_no_longer_credible',
        message: `交接依据采样 ${sample} 已${resolution.status === 'revoked' ? '被撤销' : '被更正或无法归属'}，不能继续作为越界依据`,
        sample,
        sampleStatus: resolution.status
      };
    }
  }
  return { valid: true, code: 'basis_credible', sampleIds: [...sampleIds] };
}

export function responsibilityFor(data, animalId, { asOf = Date.now(), snapshot = null } = {}) {
  const snap = snapshot ?? animalSnapshot(data, animalId, { asOf });
  const current = snap.current;
  const accepted = activeHandoverFor(data, animalId, { asOf });
  const pending = pendingHandoverFor(data, animalId, { asOf });
  const pendingValidity = pending ? handoverValidity(data, pending, { asOf }) : null;
  const review = effectiveReviewFor(data, animalId, { asOf });
  const baseline = establishedBaseline(data, animalId, {
    asOf,
    signals: snap.signals,
    observations: snap.observations
  });
  const reasons = [];

  /** 责任具有粘性：接受过的交接或救护裁定才改变承担组，位置变化本身不改变。 */
  const incumbent = (() => {
    if (accepted) {
      return {
        group: accepted.to,
        source: 'accepted_handover',
        handover: accepted,
        since: accepted.acceptedAt,
        previousGroup: accepted.from
      };
    }
    const decidedAfterBaseline =
      review?.responsibleGroup &&
      (!baseline?.at || Date.parse(review.resolvedAt) >= Date.parse(baseline.at));
    if (decidedAfterBaseline) {
      return { group: review.responsibleGroup, source: 'rescue_review', review, since: review.resolvedAt };
    }
    // 交接请求的 from 明确写明了谁在承担观察；仅在请求依据仍有效时采用。
    if (pending?.from && pendingValidity?.valid) {
      return { group: pending.from, source: 'pending_handover_origin', since: pending.issuedAt, pendingHandover: pending };
    }
    // 依据被校正撤销而撤回的交接：原组继续观察，不能因校正把观察责任清空。
    const originHandover = rows(data, 'handoverNotes')
      .filter(
        (note) =>
          note.animal === animalId &&
          note.from &&
          ms(note.issuedAt) !== null &&
          ms(note.issuedAt) <= asOf &&
          effectiveHandoverStatus(note, asOf) !== 'accepted'
      )
      .sort((a, b) => Date.parse(b.issuedAt) - Date.parse(a.issuedAt))
      .at(0);
    if (originHandover) {
      return {
        group: originHandover.from,
        source: 'handover_origin_preserved',
        since: originHandover.issuedAt,
        originHandover
      };
    }
    if (baseline?.group) {
      return { group: baseline.group, source: baseline.basis, since: baseline.at, baseline };
    }
    return null;
  })();

  if (current.status === 'disputed') {
    const latestEvidenceMs = Math.max(...current.evidence.map((row) => Date.parse(row.at)));
    const reviewAfterConflict = review?.zoneCode && ms(review.resolvedAt) >= latestEvidenceMs;
    if (!reviewAfterConflict) {
      return {
        status: 'disputed',
        zoneCode: current.zoneCode,
        group: null,
        incumbentGroup: incumbent?.group ?? null,
        current,
        review,
        conflict: snap.conflict,
        pendingHandover: pending && pendingValidity.valid ? pending : null,
        reasons: [
          {
            code: 'evidence_conflict_needs_rescue_review',
            message:
              `${current.reason}；巡护端不得据此自行选择辖区` +
              (incumbent?.group ? `。在裁定前 ${incumbent.group} 维持日常观察，但不得声称已确认新去向` : '')
          }
        ]
      };
    }
    const groups = review.responsibleGroup
      ? [review.responsibleGroup]
      : onDutyGroups(data, review.zoneCode, asOf);
    return {
      status: groups.length === 1 ? 'review_resolved' : 'shared_jurisdiction',
      zoneCode: review.zoneCode,
      group: groups.length === 1 ? groups[0] : null,
      candidateGroups: groups,
      current,
      review,
      reasons: [
        {
          code: 'rescue_review_resolved',
          message: `救护人员已裁定为 ${review.zoneCode}${groups.length === 1 ? `，由 ${groups[0]} 负责` : '，尚未指定单一负责组'}`
        }
      ]
    };
  }

  if (current.status === 'no_credible_evidence') {
    const basisValidity = incumbent?.source === 'accepted_handover'
      ? handoverValidity(data, incumbent.handover, { asOf })
      : { valid: true };
    const reconfirmation = incumbent?.source === 'accepted_handover' && !basisValidity.valid
      ? {
          required: true,
          requiredAt: incumbent.handover.reconfirmationRequiredAt ?? new Date(asOf).toISOString(),
          reason: incumbent.handover.reconfirmationReason ?? basisValidity.message,
          note: '交接历史保留；校正确实改变了证据基础，需重新确认当前去向'
        }
      : null;
    return {
      status: incumbent ? 'incumbent_no_current_zone' : 'unknown',
      zoneCode: null,
      group: incumbent?.group ?? null,
      incumbentGroup: incumbent?.group ?? null,
      responsibilitySource: incumbent?.source ?? null,
      reconfirmation,
      current,
      review,
      reasons: [
        {
          code: 'no_credible_current_zone',
          message:
            '当前没有可信位置；' +
            (incumbent?.group
              ? `${incumbent.group} 作为原承担组继续日常观察，但不得声称已完成辖区交接`
              : '无法确定承担观察的组') +
            '。可以请求相邻区支援观察，支援不等于对外责任转移。'
        }
      ]
    };
  }

  // 有尚未接手且依据仍有效的交接请求：旧组继续负责直至新组明确接手。
  if (pending && pendingValidity.valid && pending.from) {
    const servingNow = servingZones(data, current.zoneCode).map((zone) => zone.id);
    return {
      status: 'handover_pending_old_group_continues',
      zoneCode: current.zoneCode,
      group: pending.from,
      incumbentGroup: pending.from,
      requestedGroup: pending.to,
      incumbentOutsideCurrentZone: !servingNow.includes(pending.from),
      pendingHandover: pending,
      current,
      review,
      reasons: [
        {
          code: 'old_group_continues_until_accept',
          message:
            `已向 ${pending.to} 发出交接请求（${pending.id}），但尚未明确接手；` +
            `${pending.from} 继续负责，观察任务不得提前停止` +
            (servingNow.includes(pending.from) ? '' : `。注意当前 ${current.zoneCode} 已不在 ${pending.from} 的观察范围`)
        }
      ]
    };
  }

  if (incumbent?.group) {
    const servingNow = servingZones(data, current.zoneCode).map((zone) => zone.id);
    const stillServes = servingNow.includes(incumbent.group);
    const pendingToIncumbent = pending && pendingValidity.valid && pending.from === incumbent.group;
    reasons.push({
      code: incumbent.source === 'accepted_handover' ? 'accepted_handover' : incumbent.source,
      message:
        incumbent.source === 'accepted_handover'
          ? `${incumbent.group} 已接手来自 ${incumbent.previousGroup} 的交接（${incumbent.handover.id}），在明确再次交接前持续负责`
          : `${incumbent.group} 自 ${incumbent.since} 起承担观察责任；位置证据变化本身不会自动转移责任`
    });
    let reconfirmation = null;
    if (incumbent.source === 'accepted_handover') {
      const basisValidity = handoverValidity(data, incumbent.handover, { asOf });
      if (!stillServes || !basisValidity.valid) {
        reconfirmation = {
          required: true,
          requiredAt: incumbent.handover.reconfirmationRequiredAt ?? new Date(asOf).toISOString(),
          reason: incumbent.handover.reconfirmationReason ?? (!basisValidity.valid
            ? basisValidity.message
            : `当前可信位置 ${current.zoneCode} 已不在 ${incumbent.group} 的观察范围`),
          note: '交接历史保留，但迟到校正或新证据可能改变当前去向，需重新确认；已完成的历史任务不会被算作从未派出'
        };
      }
    }
    if (!stillServes) {
      reasons.push({
        code: 'incumbent_outside_current_zone',
        message:
          `当前可信位置 ${current.zoneCode} 不在 ${incumbent.group} 的观察范围；` +
          `应发起交接，但 ${incumbent.group} 仍负责至新组明确接手`
      });
    }
    if (pendingToIncumbent) {
      reasons.push({
        code: 'handover_pending_old_group_continues',
        message: `已向 ${pending.to} 发出交接请求（${pending.id}），尚未接手`
      });
    } else if (pending && !pendingValidity.valid) {
      reasons.push({
        code: 'pending_handover_basis_invalid',
        message: `交接请求 ${pending.id} 的依据已失效（${pendingValidity.message}），不应据此调动其他组；${incumbent.group} 继续负责`
      });
    }
    return {
      status: 'served',
      zoneCode: current.zoneCode,
      group: incumbent.group,
      incumbentGroup: incumbent.group,
      responsibilitySource: incumbent.source,
      incumbentOutsideCurrentZone: !stillServes,
      currentResponsibleGroups: onDutyGroups(data, current.zoneCode, asOf),
      pendingHandover: pending && pendingValidity.valid ? pending : null,
      invalidPendingHandover: pending && !pendingValidity.valid ? { ...pending, validity: pendingValidity } : null,
      reconfirmation,
      current,
      review,
      reasons
    };
  }

  // 没有已建立的承担组：只能依据当前证据给出候选，不制造既成事实。
  const groups = onDutyGroups(data, current.zoneCode, asOf);
  const allGroups = servingZones(data, current.zoneCode).map((zone) => zone.id);
  if (groups.length === 0) {
    reasons.push({
      code: allGroups.length ? 'no_group_on_duty' : 'no_serving_group',
      message: allGroups.length
        ? `${current.zoneCode} 由 ${allGroups.join('、')} 负责，但查询时刻没有组在负责时段内`
        : `${current.zoneCode} 没有组登记负责范围`
    });
    return { status: 'unassigned', zoneCode: current.zoneCode, group: null, candidateGroups: allGroups, current, review, reasons };
  }
  if (groups.length > 1) {
    return {
      status: 'shared_jurisdiction',
      zoneCode: current.zoneCode,
      group: null,
      candidateGroups: groups,
      current,
      review,
      pendingHandover: pending && pendingValidity.valid ? pending : null,
      ignoredPendingHandover: pending && !pendingValidity.valid ? { ...pending, validity: pendingValidity } : null,
      reasons: [
        {
          code: 'shared_jurisdiction',
          message:
            `${current.zoneCode} 同时位于 ${groups.join('、')} 的负责范围，` +
            (pending && pendingValidity.valid
              ? `已向 ${pending.to} 发出交接请求，仍须其明确接手；在此之前不默认归任何一方`
              : '必须由救护人员指定或由一组明确接手，不能默认归任何一方')
        }
      ]
    };
  }
  return {
    status: 'provisional',
    zoneCode: current.zoneCode,
    group: groups[0],
    candidateGroups: groups,
    pendingHandover: pending && pendingValidity.valid ? pending : null,
    current,
    review,
    reasons: [
      {
        code: 'no_established_incumbent',
        message: `${current.zoneCode} 目前由 ${groups[0]} 单独负责，但尚未建立明确的持续责任；建议救护人员确认`
      }
    ]
  };
}

/* --------------------------------------------------------------------------
 * 交接
 * ------------------------------------------------------------------------ */

export function validateHandoverRequest(data, payload, { asOf = Date.now() } = {}) {
  const animalId = requireText(payload.animal, 'animal', { max: 80 });
  if (!findById(data, 'animals', animalId)) throw badRequest(`动物 ${animalId} 未登记`);
  const to = requireText(payload.to, 'to', { max: 80 });
  if (!findById(data, 'zones', to)) throw badRequest(`保护区 ${to} 未登记`);
  const signalId = payload.signal ? requireText(payload.signal, 'signal', { max: 80 }) : null;
  if (signalId && !findById(data, 'signals', signalId)) throw badRequest(`信号 ${signalId} 不存在`);
  const from = payload.from ? requireText(payload.from, 'from', { max: 80 }) : null;
  if (from && !findById(data, 'zones', from)) throw badRequest(`保护区 ${from} 未登记`);
  const reason = payload.reason ? requireText(payload.reason, 'reason', { max: 500 }) : null;
  return {
    id: makeId('ho', rows(data, 'handoverNotes').map((row) => row.id)),
    animal: animalId,
    from,
    to,
    signal: signalId,
    reason,
    status: 'requested',
    issuedAt: payload.issuedAt ? new Date(parseInstant(payload.issuedAt, 'issuedAt')).toISOString() : new Date(asOf).toISOString()
  };
}

export function requestHandover(data, payload, { asOf = Date.now() } = {}) {
  const note = validateHandoverRequest(data, payload, { asOf });
  const snapshot = animalSnapshot(data, note.animal, { asOf });
  if (snapshot.current.status === 'disputed') {
    throw unprocessable(
      'evidence_disputed',
      '同一只鸟最近十五分钟内的可信记录辖区不兼容，必须由救护人员裁定后才能发起交接',
      { conflict: snapshot.conflict, current: snapshot.current }
    );
  }
  const pending = pendingHandoverFor(data, note.animal, { asOf });
  if (pending && pending.to === note.to) {
    throw conflict('handover_already_pending', `已向 ${note.to} 发出待接手交接 ${pending.id}`, { handover: pending });
  }
  // 允许多个组就同一只鸟提出接手，但最终只能有一个组被接受；
  // 在接受前旧组继续负责。
  const active = activeHandoverFor(data, note.animal, { asOf });
  if (active) {
    throw conflict('handover_active', `该鸟的观察责任已由 ${active.to} 接手（${active.id}）`, { handover: active });
  }
  if (!snapshot.current.zoneCode) {
    throw unprocessable('no_credible_current_zone', '当前没有可信位置；可以请求支援，但不能发起辖区交接');
  }
  if (note.from && note.from === note.to) {
    throw badRequest('交接的 from 与 to 不能相同');
  }
  const responsibility = responsibilityFor(data, note.animal, { asOf, snapshot });
  // 交接请求本身就是“谁在承担观察”的正式登记：除非已有明确接手或救护裁定
  // 指向另一个组，否则允许 from 作为发起方原组。仅凭位置证据推导的基线
  // 不足以否定请求中写明的原组。
  const authoritativeIncumbent =
    responsibility.responsibilitySource === 'accepted_handover' ||
    responsibility.responsibilitySource === 'rescue_review'
      ? responsibility.group
      : null;
  if (note.from && authoritativeIncumbent && authoritativeIncumbent !== note.from) {
    throw conflict('from_not_incumbent', `${note.from} 不是当前承担观察的组（现为 ${authoritativeIncumbent}）`, {
      responsibility
    });
  }
  // 越界交接正是“原组不负责新网格”的情形，因此不能要求 from 负责当前网格。
  // from 只需是已登记保护区，并在请求中明确其为当前承担观察的旧组。
  if (payload.signal) {
    const sample = sampleKey(findById(data, 'signals', payload.signal));
    const resolution = resolveSample(data, sample, { asOf });
    if (!resolution.credible || resolution.animal !== note.animal) {
      throw unprocessable('handover_basis_not_credible', '交接依据的信号不是该鸟的有效可信信号', {
        sample,
        status: resolution.status
      });
    }
  }
  const basisZone = snapshot.current.zoneCode;
  const toZone = findById(data, 'zones', note.to);
  if (!toZone.serves.includes(basisZone)) {
    throw unprocessable(
      'to_not_serving_zone',
      `${note.to} 的观察范围不包含 ${basisZone}，不能承担该辖区的对外责任；如仅是协助观察，请发起支援请求`,
      { zoneCode: basisZone, serves: toZone.serves, support: toZone.support ?? [] }
    );
  }
  note.status = 'requested';
  note.basis = { zoneCode: snapshot.current.zoneCode, at: snapshot.current.at, status: snapshot.current.status };
  data.handoverNotes.push(note);
  appendEvent(data, { type: 'handover_requested', animal: note.animal, handover: note.id, from: note.from, to: note.to });
  return note;
}

export function acceptHandover(data, handoverId, payload, { asOf = Date.now() } = {}) {
  const note = findById(data, 'handoverNotes', handoverId);
  if (!note) throw notFound(`交接 ${handoverId}`);
  const at = payload.at ? parseInstant(payload.at, 'at') : asOf;
  if (effectiveHandoverStatus(note, at) === 'voided') {
    throw conflict('handover_voided', '该交接请求已撤回，不能接手', { handover: note });
  }
  if (effectiveHandoverStatus(note, at) === 'accepted') throw conflict('handover_already_accepted', '该交接已接手', { handover: note });
  if (at < Date.parse(note.issuedAt)) throw badRequest('接手时间不能早于交接请求发出时间');
  if (at > asOf) throw badRequest('接手时间不能晚于当前业务时刻');
  const by = requireText(payload.by ?? note.to, 'by', { max: 80 });
  if (!findById(data, 'zones', by)) throw badRequest(`保护区 ${by} 未登记`);
  if (by !== note.to) throw badRequest(`必须由被请求方 ${note.to} 接手`);
  // 追溯补录的接手早于系统撤销：接手事实成立，保留交接历史。
  if (Number.isFinite(ms(note.voidedAt)) && at < ms(note.voidedAt)) {
    delete note.voidedAt;
    delete note.voidReason;
    delete note.voidedBy;
  }

  const snapshot = animalSnapshot(data, note.animal, { asOf: at });
  if (snapshot.current.status === 'disputed') {
    throw unprocessable('evidence_disputed', '接手时发现辖区证据冲突，需救护人员裁定', { conflict: snapshot.conflict });
  }
  // 联调资料可能只记录发起时的 signal 而未写 basis；按发起时刻重放该依据。
  let requestedZone = note.basis?.zoneCode ?? null;
  if (!requestedZone && note.signal) {
    const signal = findById(data, 'signals', note.signal);
    if (signal) {
      const issuedAt = ms(note.issuedAt) ?? at;
      const issued = resolveSample(data, sampleKey(signal), { asOf: issuedAt });
      if (issued.credible && issued.animal === note.animal) requestedZone = issued.zoneCode;
    }
  }
  if (requestedZone !== null && snapshot.current.zoneCode !== requestedZone) {
    throw unprocessable(
      'handover_basis_changed',
      `交接依据的位置已变化：请求时 ${requestedZone}，当前 ${snapshot.current.zoneCode ?? '未知'}；需要重新确认`,
      { requestedBasis: requestedZone, current: snapshot.current }
    );
  }
  if (!snapshot.current.zoneCode) {
    throw unprocessable('no_credible_current_zone', '没有可信当前区域，不能完成辖区接手；可请求支援');
  }
  const toZone = findById(data, 'zones', note.to);
  if (!toZone.serves.includes(snapshot.current.zoneCode)) {
    throw unprocessable(
      'to_not_serving_zone',
      `${note.to} 的观察范围不包含 ${snapshot.current.zoneCode}，不能承担该辖区；如仅协助观察请使用支援请求`,
      { zoneCode: snapshot.current.zoneCode, serves: toZone.serves }
    );
  }

  // 负责组只能有一个：接手前必须确认当前没有其他组已经接手。
  const existing = rows(data, 'handoverNotes').find(
    (row) =>
      row.animal === note.animal &&
      row.id !== note.id &&
      effectiveHandoverStatus(row, at) === 'accepted' &&
      ms(row.acceptedAt) <= at
  );
  if (existing) {
    throw conflict('already_handed_over', `该鸟已由 ${existing.to} 接手`, { handover: existing });
  }

  note.status = 'accepted';
  note.acceptedAt = new Date(at).toISOString();
  note.acceptedBy = by;
  // 负责组只能有一个：同鸟其他尚未接手的请求随之失效。
  for (const other of rows(data, 'handoverNotes')) {
    if (other.animal !== note.animal || other.id === note.id || other.status !== 'requested') continue;
    other.status = 'voided';
    other.voidedAt = note.acceptedAt;
    other.voidReason = `已由 ${by} 接手 ${note.id}，其他争接请求不再有效`;
    other.voidedBy = 'system:accepted_elsewhere';
  }
  appendEvent(data, { type: 'handover_accepted', animal: note.animal, handover: note.id, from: note.from, to: note.to, at: note.acceptedAt });

  // 接手时，原组在途工单必须明确处理：保留历史，但标记交还，由新组重新领取。
  for (const task of rows(data, 'patrolTasks')) {
    if (task.animal !== note.animal || task.status === 'completed') continue;
    if (task.assignedZone && task.assignedZone !== note.from) continue;
    if (['withdrawn', 'cancelled', 'returned'].includes(task.status)) continue;
    task.statusBeforeHandover = task.status;
    task.status = 'returned';
    task.returnedAt = new Date(asOf).toISOString();
    task.returnedTo = note.to;
    task.returnReason = `辖区责任由 ${note.from} 交给 ${note.to}（${note.id}），原组现场工作须明确交还或由原组完成`;
    task.doesNotTransferJurisdiction = true;
  }
  return note;
}

export function voidHandover(data, handoverId, payload, { asOf = Date.now() } = {}) {
  const note = findById(data, 'handoverNotes', handoverId);
  if (!note) throw notFound(`交接 ${handoverId}`);
  const status = effectiveHandoverStatus(note, asOf);
  if (status === 'accepted') {
    throw conflict('handover_already_accepted', '已接手的交接不能撤回；如需变更须重新发起交接', { handover: note });
  }
  if (status === 'voided') return note;
  const reason = payload.reason ? requireText(payload.reason, 'reason', { max: 500 }) : '依据已被撤销';
  note.status = 'voided';
  note.voidedAt = new Date(asOf).toISOString();
  note.voidReason = reason;
  note.voidedBy = payload.by ?? 'manual';
  // 尚未接手的交接撤回后，原组继续负责，不改变历史巡护工单。
  for (const task of rows(data, 'patrolTasks')) {
    if (task.origin === note.id && task.status === 'open') {
      task.status = 'withdrawn';
      task.withdrawnAt = new Date(asOf).toISOString();
    }
  }
  appendEvent(data, { type: 'handover_voided', animal: note.animal, handover: note.id, reason });
  return note;
}

/* --------------------------------------------------------------------------
 * 支援请求：没有可信当前区域时也可发起，但不构成对外责任交接
 * ------------------------------------------------------------------------ */

export function requestSupport(data, payload, { asOf = Date.now() } = {}) {
  const animalId = requireText(payload.animal, 'animal', { max: 80 });
  if (!findById(data, 'animals', animalId)) throw badRequest(`动物 ${animalId} 未登记`);
  const to = requireText(payload.to, 'to', { max: 80 });
  if (!findById(data, 'zones', to)) throw badRequest(`保护区 ${to} 未登记`);
  const snapshot = animalSnapshot(data, animalId, { asOf });
  const from = payload.from ? requireText(payload.from, 'from', { max: 80 }) : null;
  const request = {
    id: makeId('sup', rows(data, 'supportRequests').map((row) => row.id)),
    animal: animalId,
    from,
    to,
    reason: payload.reason ? requireText(payload.reason, 'reason', { max: 500 }) : '当前没有可信区域，请求相邻区支援观察',
    status: 'requested',
    doesNotTransferResponsibility: true,
    createdAt: new Date(asOf).toISOString(),
    basis: { current: snapshot.current }
  };
  data.supportRequests.push(request);
  appendEvent(data, { type: 'support_requested', animal: animalId, support: request.id, from, to });
  return request;
}

/* --------------------------------------------------------------------------
 * 救护人员裁定
 * ------------------------------------------------------------------------ */

export function resolveReview(data, payload, { asOf = Date.now() } = {}) {
  const animalId = requireText(payload.animal, 'animal', { max: 80 });
  if (!findById(data, 'animals', animalId)) throw badRequest(`动物 ${animalId} 未登记`);
  const zoneCode = payload.zoneCode ? requireText(payload.zoneCode, 'zoneCode', { max: 80 }) : null;
  const responsibleGroup = payload.responsibleGroup ? requireText(payload.responsibleGroup, 'responsibleGroup', { max: 80 }) : null;
  if (responsibleGroup && !findById(data, 'zones', responsibleGroup)) throw badRequest(`保护区 ${responsibleGroup} 未登记`);
  if (zoneCode && responsibleGroup) {
    const group = zoneById(data, responsibleGroup);
    if (!group.serves.includes(zoneCode)) {
      throw unprocessable('group_not_serving_zone', `${responsibleGroup} 的观察范围不包含 ${zoneCode}`);
    }
  }
  const payloadRecord = {
    id: makeId('rvw', rows(data, 'reviewResolutions').map((row) => row.id)),
    animal: animalId,
    decision: requireText(payload.decision, 'decision', { max: 120 }),
    zoneCode,
    responsibleGroup,
    basis: payload.basis ?? null,
    note: payload.note ? requireText(payload.note, 'note', { max: 500 }) : null,
    resolvedAt: payload.resolvedAt ? new Date(parseInstant(payload.resolvedAt, 'resolvedAt')).toISOString() : new Date(asOf).toISOString()
  };
  data.reviewResolutions.push(payloadRecord);
  appendEvent(data, { type: 'review_resolved', animal: animalId, review: payloadRecord.id, decision: payloadRecord.decision });
  return payloadRecord;
}

export function effectiveReviewFor(data, animalId, { asOf = Date.now() } = {}) {
  return rows(data, 'reviewResolutions')
    .filter((row) => row.animal === animalId && ms(row.resolvedAt) <= asOf)
    .sort((a, b) => Date.parse(b.resolvedAt) - Date.parse(a.resolvedAt))
    .at(0) ?? null;
}

/* --------------------------------------------------------------------------
 * 巡检提醒
 * ------------------------------------------------------------------------ */

function policyFor(data, animal, { asOf = Date.now() } = {}) {
  const phase = phaseFor(data, animal, { asOf });
  const policy = rows(data, 'policies').find((row) => row.id === phase.id) ?? null;
  return {
    id: policy?.id ?? phase.id ?? 'unknown',
    checkDeviceAfterHours: Number(policy?.checkDeviceAfterHours ?? 24),
    observeAfterHours: Number(policy?.observeAfterHours ?? 48)
  };
}

export function reminderFor(data, animalId, { asOf = Date.now() } = {}) {
  const snap = animalSnapshot(data, animalId, { asOf });
  const phase = phaseFor(data, snap.animal, { asOf });
  const policy = policyFor(data, snap.animal, { asOf });
  const nowMs = asOf;

  const lastSignal = snap.signals[0] ?? null;
  const lastObservation = snap.observations[0] ?? null;
  const lastRecapture = snap.recaptures[0] ?? null;
  const lastSignalMs = lastSignal ? Date.parse(lastSignal.at) : null;
  const lastObservationMs = lastObservation ? Date.parse(lastObservation.at) : null;
  const releaseMs = ms(snap.animal.releaseAt);
  const signalAgeHours = lastSignalMs === null ? null : Math.max(0, (nowMs - lastSignalMs) / 3600e3);
  const observationAgeHours = lastObservationMs === null ? null : Math.max(0, (nowMs - lastObservationMs) / 3600e3);
  const sinceReleaseHours = releaseMs === null ? null : Math.max(0, (nowMs - releaseMs) / 3600e3);

  const deviceDue = signalAgeHours === null || signalAgeHours >= policy.checkDeviceAfterHours;
  const observationDue = observationAgeHours === null || observationAgeHours >= policy.observeAfterHours;
  // 放归初期设备检查更频繁；阶段本身只调整现场观察的紧迫度。
  const earlyPhase = snap.animal.phase === 'early' || (sinceReleaseHours !== null && sinceReleaseHours < 24);

  // 存在属于该鸟的设备采样、但因未归属/未收到/已撤销而不能作为当前证据时，
  // 提醒措辞要区分“设备从未报信”与“信号在，但不能归属”。
  const unusableSamples = [];
  for (const sample of new Set(rows(data, 'signals').map(sampleKey))) {
    const resolution = resolveSample(data, sample, { asOf });
    if (resolution.credible) continue;
    const belongsToAnimal =
      resolution.animal === animalId ||
      resolution.attribution?.binding?.animal === animalId ||
      // 被更正/撤销的旧版本曾归属该鸟，仍应视为“与该鸟相关但当前不可用”。
      resolution.revisions.some(
        (revision) => revision.attribution?.animal === animalId || revision.attribution?.binding?.animal === animalId
      );
    if (!belongsToAnimal) continue;
    unusableSamples.push({ sample, status: resolution.status });
  }

  const actions = [];
  let kind;
  let summary;
  if (lastRecapture) {
    // 已有明确重捕：不把设备静默解读为死亡/失踪。
    kind = 'recapture_confirmed';
    summary = `已有明确重捕记录 ${lastRecapture.id}（${lastRecapture.at}），不得推断死亡或失踪`;
    actions.push('no_mortality_presumption');
    if (deviceDue) actions.push('check_tracker');
  } else if (!lastSignal) {
    kind = 'device_check';
    summary =
      unusableSamples.length > 0
        ? `有 ${unusableSamples.length} 条与该鸟相关的采样，但目前都不能作为当前可信位置（如 ${unusableSamples
            .slice(0, 2)
            .map((row) => `${row.sample}:${row.status}`)
            .join('、')}）；应先检查设备与数据来源，不得据此推断动物出事`
        : '从未收到可信设备信号，应检查设备状态；不得据此推断动物出事';
    actions.push('check_tracker');
  } else if (deviceDue && observationDue) {
    // 设备静默且现场也久未确认：两者都该做，但提醒类别标为设备检查。
    kind = 'device_check';
    const observationText =
      observationAgeHours === null ? '且从未确认过个体' : `且已 ${observationAgeHours.toFixed(1)} 小时没有确认个体的直接观察`;
    summary =
      `设备信号已静默 ${signalAgeHours.toFixed(1)} 小时（门槛 ${policy.checkDeviceAfterHours} 小时），` +
      `${observationText}；应先做设备检查并安排现场观察，不得自动定为死亡或失踪`;
    actions.push('check_tracker', 'observe_field');
  } else if (deviceDue) {
    kind = 'device_check';
    summary = `设备信号已静默 ${signalAgeHours.toFixed(1)} 小时（门槛 ${policy.checkDeviceAfterHours} 小时），应先做设备检查；不得自动定为死亡或失踪`;
    actions.push('check_tracker');
  } else if (observationDue) {
    kind = 'field_observation';
    summary =
      observationAgeHours === null
        ? `设备仍有新鲜信号，但还没有确认个体的直接观察（门槛 ${policy.observeAfterHours} 小时），应安排现场观察`
        : `设备仍有新鲜信号，但已 ${observationAgeHours.toFixed(1)} 小时没有确认个体的直接观察（门槛 ${policy.observeAfterHours} 小时），应安排现场观察`;
    actions.push('observe_field');
  } else {
    kind = 'none';
    summary = '证据新鲜，无需提醒';
  }
  if (snap.current.status === 'disputed') actions.push('rescue_identity_review');

  const explanation = [];
  explanation.push(`阶段 ${phase.id}：设备检查门槛 ${policy.checkDeviceAfterHours} 小时，现场观察门槛 ${policy.observeAfterHours} 小时`);
  explanation.push(lastSignalMs === null ? '没有可信设备信号' : `最近可信信号在 ${lastSignal.at}，已 ${signalAgeHours.toFixed(2)} 小时`);
  explanation.push(lastObservationMs === null ? '没有已确认个体的直接观察' : `最近直接观察在 ${lastObservation.at}，已 ${observationAgeHours.toFixed(2)} 小时`);
  if (lastRecapture) explanation.push(`已有明确重捕记录 ${lastRecapture.id}（${lastRecapture.at}）`);
  if (snap.current.status === 'disputed') explanation.push('当前辖区证据冲突，需救护人员裁定');
  if (lastRecapture && lastRecapture.at >= (lastSignal?.at ?? '')) explanation.push('重捕时间不早于最后信号，设备静默不改变“已明确重捕”的结论');

  return {
    animal: animalId,
    phase,
    policy,
    kind,
    summary,
    actions,
    earlyPhase,
    // 设备静默绝不能被自动翻译成死亡或失踪；只有明确重捕/确认才能改变这一默认。
    presumedDead: false,
    presumedMissing: false,
    deviceSilent: deviceDue,
    staleDevice: deviceDue,
    staleObservation: observationDue,
    lastCredibleSignal: lastSignal ? { sample: lastSignal.sample, at: lastSignal.at, zoneCode: lastSignal.zoneCode } : null,
    lastDirectObservation: lastObservation
      ? { id: lastObservation.id, at: lastObservation.at, zoneCode: lastObservation.zoneCode, kind: lastObservation.kind }
      : null,
    lastRecapture: lastRecapture ? { id: lastRecapture.id, at: lastRecapture.at, zoneCode: lastRecapture.zoneCode ?? null } : null,
    agesHours: { signal: signalAgeHours, observation: observationAgeHours, sinceRelease: sinceReleaseHours },
    current: snap.current,
    explanation
  };
}

export function phaseFor(data, animal, { asOf = Date.now() } = {}) {
  const releaseMs = ms(animal.releaseAt);
  const settled = rows(data, 'policies').find((row) => row.id === 'settled');
  const early = rows(data, 'policies').find((row) => row.id === 'early');
  if (releaseMs === null) return { id: animal.phase ?? null, derived: false };
  // 未显式登记阶段时，按放归后时长推导：early 策略的设备检查门槛用于划分早期窗口。
  const earlyHours = Number(early?.checkDeviceAfterHours ?? 4);
  const settledAfterHours = Number(settled?.observeAfterHours ?? earlyHours * 2);
  const elapsedHours = (asOf - releaseMs) / 3600e3;
  const id = animal.phase ?? (elapsedHours >= settledAfterHours ? 'settled' : 'early');
  return {
    id,
    derived: animal.phase === undefined || animal.phase === null,
    declaredPhase: animal.phase ?? null,
    hoursSinceRelease: elapsedHours,
    earlyWindowHours: earlyHours
  };
}

export function allReminders(data, { asOf = Date.now() } = {}) {
  return rows(data, 'animals').map((animal) => reminderFor(data, animal.id, { asOf }));
}
