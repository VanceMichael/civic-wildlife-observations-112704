import { badRequest, notFound } from './errors.js';
import { findById, makeId, ms, rows } from './data.js';
import { parseInstant, requireText } from './time.js';
export const SIGHTING_KINDS = new Set(['ring', 'species', 'not-seen']);

export function sightingKnownAt(sighting) {
  return ms(sighting.receivedAt) ?? ms(sighting.at);
}

/**
 * 观察记录的可信含义：
 * - ring：读出环志，可直接确认个体；
 * - species：只认出同种，即使观察者写了动物也不能据此归属，只能待核；
 * - not-seen：未观察到，不构成“某只鸟在某地”的直接证据。
 * 救护人员把 species 观察明确确认为同一只鸟后，它才成为可补强位置/状态的直接观察。
 */
export function classifySighting(data, sighting, { asOf = Date.now() } = {}) {
  const asOfMs = typeof asOf === 'number' ? asOf : Date.parse(asOf);
  const known = sightingKnownAt(sighting);
  if (known === null || known > asOfMs) {
    return {
      kind: sighting.kind,
      status: 'not_known_yet',
      direct: false,
      animal: null,
      reasons: [{ code: 'sighting_not_received_yet', message: `观察 ${sighting.id} 在查询时刻尚未收到` }]
    };
  }
  if (sighting.status === 'rejected') {    return {
      kind: sighting.kind,
      status: 'rejected',
      direct: false,
      animal: null,
      reasons: [{ code: 'sighting_rejected', message: sighting.rejectReason ?? '该观察已被救护人员否决' }]
    };
  }
  // 观察记录本身的采样时刻晚于查询时刻：当时尚未发生，不能拿来推断当前。
  if (ms(sighting.at) !== null && ms(sighting.at) > asOfMs) {
    return {
      kind: sighting.kind,
      status: 'not_known_yet',
      direct: false,
      animal: null,
      reasons: [{ code: 'sighting_in_future', message: `观察 ${sighting.id} 的时间晚于查询时刻，不能作为当前证据` }]
    };
  }

  if (sighting.kind === 'not-seen') {
    return {
      kind: sighting.kind,
      status: 'not_seen',
      direct: false,
      animal: null,
      reasons: [{ code: 'not_seen_is_not_direct_observation', message: '“未见”只说明该次巡护未观察到目标，不能当作位置或状态证据' }]
    };
  }

  if (sighting.kind === 'ring') {
    const animalId = sighting.animal ?? sighting.ring;
    const animal = animalId ? findById(data, 'animals', animalId) : null;
    if (!animal) {
      return {
        kind: sighting.kind,
        status: 'pending_review',
        direct: false,
        animal: null,
        reasons: [
          {
            code: 'ring_not_registered',
            message: `读出的环志 ${animalId ?? '（缺失）'} 尚未登记为放归动物，不能归属，只能待核`
          }
        ]
      };
    }
    return {
      kind: sighting.kind,
      status: 'confirmed',
      direct: true,
      animal: animal.id,
      identityBasis: 'ring_read',
      reasons: [{ code: 'direct_ring_read', message: `巡护员直接读出环志 ${animal.id}，观察可归属该鸟` }]
    };
  }

  if (sighting.kind === 'species') {
    const confirmedAnimal = sighting.confirmedAnimal ?? (sighting.status === 'confirmed' ? sighting.animal : null);
    if (confirmedAnimal) {
      // 确认发生在查询时刻之后时，当时仍只是待核，不能用未来确认回填历史。
      if (ms(sighting.confirmedAt) !== null && ms(sighting.confirmedAt) > asOfMs) {
        return {
          kind: sighting.kind,
          status: 'pending_review',
          direct: false,
          animal: null,
          reasons: [{ code: 'confirmation_after_query_time', message: '身份确认发生在查询时刻之后，当时仍只能待在核' }]
        };
      }
      const animal = findById(data, 'animals', confirmedAnimal);
      if (!animal) {
        return {
          kind: sighting.kind,
          status: 'pending_review',
          direct: false,
          animal: null,
          reasons: [{ code: 'confirmed_animal_unknown', message: `确认指向的动物 ${confirmedAnimal} 未登记` }]
        };
      }
      return {
        kind: sighting.kind,
        status: 'confirmed',
        direct: true,
        animal: animal.id,
        identityBasis: sighting.identityBasis ?? 'rescue_confirmation',
        reasons: [
          {
            code: 'confirmed_same_animal',
            message: `救护人员已确认该同种观察是 ${animal.id}，可作为位置或状态的补强证据`
          }
        ]
      };
    }
    return {
      kind: sighting.kind,
      status: 'pending_review',
      direct: false,
      animal: null,
      reasons: [
        {
          code: 'species_only_identity_unknown',
          message: '只识别到同种鸟，不能确定是哪一只，不能归属到具体个体，只能进入待核'
        }
      ]
    };
  }

  return {
    kind: sighting.kind,
    status: 'invalid',
    direct: false,
    animal: null,
    reasons: [{ code: 'unknown_sighting_kind', message: `未知观察类型 ${sighting.kind}` }]
  };
}

export function directObservations(data, animalId, { asOf = Date.now(), zonesOnly = false } = {}) {
  return rows(data, 'sightings')
    .map((sighting) => ({ sighting, classification: classifySighting(data, sighting, { asOf }) }))
    .filter(({ sighting, classification }) => {
      if (!classification.direct || classification.animal !== animalId) return false;
      if (zonesOnly && !sighting.zoneCode) return false;
      return true;
    })
    .map(({ sighting, classification }) => ({
      id: sighting.id,
      at: sighting.at,
      receivedAt: sighting.receivedAt ?? null,
      zoneCode: sighting.zoneCode ?? null,
      kind: sighting.kind,
      condition: sighting.condition ?? null,
      note: sighting.note ?? null,
      identityBasis: classification.identityBasis,
      classification
    }))
    .sort((a, b) => Date.parse(b.at) - Date.parse(a.at) || String(b.id).localeCompare(String(a.id)));
}

export function pendingSightings(data, { asOf = Date.now() } = {}) {
  return rows(data, 'sightings')
    .map((sighting) => ({ sighting, classification: classifySighting(data, sighting, { asOf }) }))
    .filter(({ classification }) => classification.status === 'pending_review')
    .map(({ sighting, classification }) => ({ ...sighting, classification }));
}

export function validateSightingPayload(data, payload, { asOf = Date.now() } = {}) {
  const kind = requireText(payload.kind, 'kind', { max: 20 });
  if (!SIGHTING_KINDS.has(kind)) throw badRequest('kind 必须是 ring、species 或 not-seen');
  const at = parseInstant(payload.at, 'at');
  const zoneCode = requireText(payload.zoneCode, 'zoneCode', { max: 80 });
  const receivedAt = payload.receivedAt ? parseInstant(payload.receivedAt, 'receivedAt') : asOf;
  const id = makeId('w', rows(data, 'sightings').map((row) => row.id));

  if (kind === 'ring') {
    const animalId = payload.animal ?? payload.ring ?? null;
    if (animalId && !findById(data, 'animals', animalId)) {
      // 读出未登记环志仍要保留为待核线索，不能直接归属。
      return {
        id,
        kind,
        animal: null,
        ring: requireText(animalId, 'ring', { max: 80 }),
        zoneCode,
        at: new Date(at).toISOString(),
        receivedAt: new Date(receivedAt).toISOString(),
        observerZone: payload.observerZone ? requireText(payload.observerZone, 'observerZone', { max: 80 }) : null,
        condition: payload.condition ? requireText(payload.condition, 'condition', { max: 120 }) : null,
        note: payload.note ? requireText(payload.note, 'note', { max: 500 }) : null,
        status: 'pending_review',
        pendingReason: 'ring_not_registered'
      };
    }
    return {
      id,
      kind,
      animal: animalId ? requireText(animalId, 'animal', { max: 80 }) : null,
      ring: payload.ring ? requireText(payload.ring, 'ring', { max: 80 }) : null,
      zoneCode,
      at: new Date(at).toISOString(),
      receivedAt: new Date(receivedAt).toISOString(),
      observerZone: payload.observerZone ? requireText(payload.observerZone, 'observerZone', { max: 80 }) : null,
      condition: payload.condition ? requireText(payload.condition, 'condition', { max: 120 }) : null,
      note: payload.note ? requireText(payload.note, 'note', { max: 500 }) : null,
      status: 'recorded'
    };
  }
  if (kind === 'species') {
    if (payload.animal) throw badRequest('只识别到同种鸟时不能直接填写 animal；如已由救护人员确认，请走确认接口');
    return {
      id,
      kind,
      zoneCode,
      at: new Date(at).toISOString(),
      receivedAt: new Date(receivedAt).toISOString(),
      species: payload.species ? requireText(payload.species, 'species', { max: 120 }) : null,
      observerZone: payload.observerZone ? requireText(payload.observerZone, 'observerZone', { max: 80 }) : null,
      condition: payload.condition ? requireText(payload.condition, 'condition', { max: 120 }) : null,
      note: payload.note ? requireText(payload.note, 'note', { max: 500 }) : null,
      status: 'pending_review'
    };
  }
  return {
    id,
    kind,
    zoneCode,
    at: new Date(at).toISOString(),
    receivedAt: new Date(receivedAt).toISOString(),
    observerZone: payload.observerZone ? requireText(payload.observerZone, 'observerZone', { max: 80 }) : null,
    note: payload.note ? requireText(payload.note, 'note', { max: 500 }) : null,
    status: 'recorded'
  };
}

export function confirmSighting(data, sightingId, payload, { asOf = Date.now() } = {}) {
  const sighting = findById(data, 'sightings', sightingId);
  if (!sighting) throw notFound(`观察 ${sightingId}`);
  if (sighting.kind !== 'species') throw badRequest('只有“仅识别同种”的观察需要并可以进行身份确认');
  const animalId = requireText(payload.animal, 'animal', { max: 80 });
  if (!findById(data, 'animals', animalId)) throw badRequest(`动物 ${animalId} 未登记`);
  const by = requireText(payload.by ?? payload.confirmedBy, 'by', { max: 80 });
  const atMs = payload.at ? parseInstant(payload.at, 'at') : asOf;
  if (atMs > asOf) throw badRequest('确认时间不能晚于当前业务时刻');
  sighting.confirmedAnimal = animalId;
  sighting.confirmedBy = by;
  sighting.confirmedAt = new Date(atMs).toISOString();
  sighting.identityBasis = payload.identityBasis ? requireText(payload.identityBasis, 'identityBasis', { max: 120 }) : 'rescue_confirmation';
  sighting.status = 'confirmed';
  return sighting;
}

/* 观察只负责“能否确认个体”。设备信号与直接实见的辖区冲突在 monitoring.js 中
 * 统一按十五分钟窗口判定，避免两套规则漂移。 */
