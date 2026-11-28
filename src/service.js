import { badRequest, conflict, notFound, unprocessable } from './domain/errors.js';
import {
  appendEvent,
  findById,
  latestBusinessInstant,
  makeId,
  ms,
  normalizeData,
  rows,
  setClock
} from './domain/data.js';
import { parseInstant, requireText } from './domain/time.js';
import {
  affectedSamples,
  bindingIntervals,
  duplicateRevision,
  resolveAllSamples,
  resolveSample,
  sampleKey,
  signalCredibility,
  validateRevocationPayload,
  validateSignalPayload
} from './domain/signals.js';
import {
  classifySighting,
  confirmSighting,
  pendingSightings,
  validateSightingPayload
} from './domain/observations.js';
import {
  acceptHandover,
  activeHandoverFor,
  animalSnapshot,
  effectiveHandoverStatus,
  handoverValidity,
  pendingHandoverFor,
  recapturesForAnimal,
  reminderFor,
  requestHandover,
  requestSupport,
  resolveReview,
  responsibilityFor,
  voidHandover
} from './domain/monitoring.js';
import {
  claimTask,
  completeTask,
  createTask,
  decideTaskAtHandover,
  dispatchTask,
  requestReconfirmation,
  taskQueue,
  voidTasksForHandover
} from './domain/patrols.js';
import { isOnDuty, servingZones } from './domain/zones.js';

export class MonitoringService {
  constructor(initialData = {}) {
    this.data = normalizeData(initialData);
    // 资料是未来日期的虚构联调数据；未显式给出 asOf 时用资料内最晚业务时刻，
    // 避免把尚未发生的采样误判成“尚未收到”。
    this.clock = latestBusinessInstant(this.data);
    setClock(this.data, this.clock);
    // 载入时按当前业务时钟复核尚未接手的交接：迟到校正可能已让依据失效。
    if (this.clock !== null) this.#voidInvalidPendingHandovers({ asOf: this.clock, cause: 'startup_reconcile' });
  }

  snapshotData() {
    return structuredClone(this.data);
  }

  now(options = {}) {
    if (typeof options.asOf === 'number' && Number.isFinite(options.asOf)) return options.asOf;
    if (options.asOf) return parseInstant(options.asOf, 'asOf');
    return this.clock ?? Date.now();
  }

  /** 使用某业务时刻执行写入，并把时钟推进到该时刻，使审计事件与业务时间一致。 */
  #withClock(asOf, fn) {
    if (asOf > (this.clock ?? -Infinity)) {
      this.clock = asOf;
      setClock(this.data, asOf);
    }
    return fn();
  }

  listAnimals(options = {}) {
    const asOf = this.now(options);
    return rows(this.data, 'animals').map((animal) => ({
      ...animal,
      responsibility: responsibilityFor(this.data, animal.id, { asOf }),
      reminder: reminderFor(this.data, animal.id, { asOf }).kind
    }));
  }

  getAnimal(animalId, options = {}) {
    const asOf = this.now(options);
    const snapshot = animalSnapshot(this.data, animalId, { asOf });
    const responsibility = responsibilityFor(this.data, animalId, { asOf, snapshot });
    const reminder = reminderFor(this.data, animalId, { asOf });
    return {
      animal: snapshot.animal,
      current: snapshot.current,
      responsibility,
      reminder,
      conflict: snapshot.conflict,
      lastCredibleSignals: snapshot.signals.slice(0, 5),
      lastDirectObservations: snapshot.observations.slice(0, 5),
      recaptures: snapshot.recaptures,
      evidence: this.evidenceTrail(animalId, { asOf })
    };
  }
  /* ------------------------------------------------------------------------
   * 放归、重捕、换绑
   * ---------------------------------------------------------------------- */

  registerRelease(payload, options = {}) {
    const asOf = this.now(options);
    return this.#withClock(asOf, () => this.#registerRelease(payload, asOf));
  }

  #registerRelease(payload, asOf) {
    const id = requireText(payload.animal ?? payload.id, 'animal', { max: 80 });
    if (findById(this.data, 'animals', id)) throw conflict('animal_exists', `动物 ${id} 已登记`);
    const releaseAt = payload.releaseAt ? parseInstant(payload.releaseAt, 'releaseAt') : asOf;
    const phase = payload.phase ? requireText(payload.phase, 'phase', { max: 40 }) : 'early';
    if (!findById(this.data, 'policies', phase)) throw badRequest(`阶段 ${phase} 没有对应策略`);
    const animal = {
      id,
      releaseAt: new Date(releaseAt).toISOString(),
      phase,
      species: payload.species ? requireText(payload.species, 'species', { max: 120 }) : null,
      note: payload.note ? requireText(payload.note, 'note', { max: 500 }) : null
    };
    this.data.animals.push(animal);

    let binding = null;
    let reused = [];
    if (payload.tracker) {
      const trackerId = requireText(payload.tracker, 'tracker', { max: 80 });
      if (!findById(this.data, 'trackers', trackerId)) this.data.trackers.push({ id: trackerId });
      const from = parseInstant(payload.bindingFrom ?? animal.releaseAt, 'bindingFrom');
      // 下一季复用设备：上一只鸟的开放绑定在本次放归绑定时结束。
      reused = this.#closeOpenBindingsOnTracker(trackerId, id, from, { asOf, closePrevious: payload.closePrevious });
      binding = this.#addBinding(
        { tracker: trackerId, animal: id, from: new Date(from).toISOString(), until: payload.bindingUntil ?? null, reason: 'release' },
        { asOf }
      );
    }
    appendEvent(this.data, { type: 'release_registered', animal: id, binding: binding?.id ?? null, at: animal.releaseAt });
    return { animal, binding, reused };
  }

  registerRecapture(payload, options = {}) {
    const asOf = this.now(options);
    return this.#withClock(asOf, () => this.#registerRecapture(payload, asOf));
  }

  #registerRecapture(payload, asOf) {
    const animalId = requireText(payload.animal, 'animal', { max: 80 });
    if (!findById(this.data, 'animals', animalId)) throw badRequest(`动物 ${animalId} 未登记`);
    const at = payload.at ? parseInstant(payload.at, 'at') : asOf;
    if (at > asOf + 5 * 60_000) throw badRequest('重捕时间不能明显晚于当前时间');
    const record = {
      id: makeId('rcp', rows(this.data, 'recaptures').map((row) => row.id)),
      animal: animalId,
      at: new Date(at).toISOString(),
      zoneCode: payload.zoneCode ? requireText(payload.zoneCode, 'zoneCode', { max: 80 }) : null,
      condition: payload.condition ? requireText(payload.condition, 'condition', { max: 120 }) : null,
      note: payload.note ? requireText(payload.note, 'note', { max: 500 }) : null,
      status: 'confirmed'
    };
    let newBinding = null;
    let reused = [];
    if (payload.tracker && payload.tracker !== payload.previousTracker) {
      const trackerId = requireText(payload.tracker, 'tracker', { max: 80 });
      if (!findById(this.data, 'trackers', trackerId)) this.data.trackers.push({ id: trackerId });
      reused = this.#closeOpenBindingsOnTracker(trackerId, animalId, at, { asOf, closePrevious: payload.closePrevious });
      newBinding = this.#addBinding(
        { tracker: trackerId, animal: animalId, from: new Date(at).toISOString(), until: null, reason: 'recapture' },
        { asOf }
      );
      record.newBinding = newBinding;
      record.reusedBindings = reused;
    }
    this.data.recaptures.push(record);
    appendEvent(this.data, { type: 'recapture_registered', animal: animalId, recapture: record.id, at: record.at });
    return record;
  }

  changeBinding(payload, options = {}) {
    const asOf = this.now(options);
    return this.#withClock(asOf, () => this.#changeBinding(payload, asOf));
  }

  #changeBinding(payload, asOf) {
    const animalId = requireText(payload.animal, 'animal', { max: 80 });
    if (!findById(this.data, 'animals', animalId)) throw badRequest(`动物 ${animalId} 未登记`);
    const trackerId = requireText(payload.tracker, 'tracker', { max: 80 });
    if (!findById(this.data, 'trackers', trackerId)) this.data.trackers.push({ id: trackerId });
    const from = payload.from ? parseInstant(payload.from, 'from') : asOf;
    const previous = this.activeBindingForAnimal(animalId, from);
    if (previous && payload.closePrevious !== false) {
      const previousEnd = ms(previous.until);
      if (previousEnd === null || from < previousEnd) {
        previous.until = new Date(from).toISOString();
        previous.closedByChange = true;
      }
    }
    // 设备可能下一季重新使用：同一设备上属于其他鸟的开放绑定，在换绑时刻结束。
    // 这只是结束设备归属，不改变历史采样按采样时刻归属的规则。
    const reused = this.#closeOpenBindingsOnTracker(trackerId, animalId, from, {
      asOf,
      closePrevious: payload.closePrevious
    });
    const binding = this.#addBinding(
      {
        tracker: trackerId,
        animal: animalId,
        from: new Date(from).toISOString(),
        until: payload.until ? new Date(parseInstant(payload.until, 'until')).toISOString() : null,
        reason: payload.reason ?? 'rebind'
      },
      { asOf }
    );
    appendEvent(this.data, { type: 'binding_changed', animal: animalId, binding: binding.id, tracker: trackerId, from: binding.from });
    this.#reconcileAnimal(animalId, { asOf, cause: 'binding_changed' });
    return { binding, previous, reused };
  }

  /**
   * 设备跨季复用时，结束同一设备上其他动物的开放绑定。
   * 不删除、不改写历史采样；采样仍按各自采样时刻落在哪段绑定判断归属。
   */
  #closeOpenBindingsOnTracker(trackerId, animalId, from, { asOf, closePrevious }) {
    const reused = [];
    for (const binding of rows(this.data, 'bindings')) {
      if (binding.tracker !== trackerId || binding.animal === animalId) continue;
      const start = ms(binding.from);
      const end = ms(binding.until);
      if (start === null || start >= from) continue;
      if (end !== null && end <= from) continue;
      if (closePrevious === false) {
        throw conflict('binding_overlap', `设备 ${trackerId} 的 ${binding.id} 仍绑定 ${binding.animal}，需先结束该绑定`, {
          existing: binding
        });
      }
      binding.until = new Date(from).toISOString();
      binding.closedByReuse = true;
      binding.reusedAt = new Date(asOf).toISOString();
      reused.push(binding);
    }
    return reused;
  }

  activeBindingForAnimal(animalId, at) {    const atMs = typeof at === 'number' ? at : Date.parse(at);
    const bindings = rows(this.data, 'bindings')
      .filter((row) => row.animal === animalId)
      .sort((a, b) => Date.parse(b.from) - Date.parse(a.from));
    return bindings.find((row) => {
      const from = Date.parse(row.from);
      const until = row.until ? Date.parse(row.until) : null;
      return from <= atMs && (until === null || atMs < until);
    }) ?? null;
  }

  #addBinding(payload, { asOf }) {
    const from = parseInstant(payload.from, 'from');
    const until = payload.until ? parseInstant(payload.until, 'until') : null;
    if (until !== null && until <= from) throw badRequest('绑定的 until 必须晚于 from');
    const trackerId = requireText(payload.tracker, 'tracker', { max: 80 });
    const animalId = requireText(payload.animal, 'animal', { max: 80 });
    const overlap = bindingIntervals(this.data, trackerId).find((existing) => {
      const start = Math.max(existing.startMs, from);
      const end = Math.min(existing.endMs ?? Number.POSITIVE_INFINITY, until ?? Number.POSITIVE_INFINITY);
      return start < end;
    });
    if (overlap) {
      throw conflict('binding_overlap', `设备 ${trackerId} 在 ${overlap.from} 起的绑定与现有 ${overlap.id} 重叠`, {
        existing: overlap
      });
    }
    const binding = {
      id: makeId('b', rows(this.data, 'bindings').map((row) => row.id)),
      tracker: trackerId,
      animal: animalId,
      from: new Date(from).toISOString(),
      ...(until === null ? {} : { until: new Date(until).toISOString() }),
      reason: payload.reason ?? null,
      registeredAt: new Date(asOf).toISOString()
    };
    this.data.bindings.push(binding);
    return binding;
  }

  /* ------------------------------------------------------------------------
   * 信号接收与校正
   * ---------------------------------------------------------------------- */

  ingestSignal(payload, options = {}) {
    const asOf = this.now(options);
    return this.#withClock(asOf, () => this.#ingestSignal(payload, asOf));
  }

  #ingestSignal(payload, asOf) {
    const candidate = validateSignalPayload(this.data, payload, { asOf });
    const existing = duplicateRevision(this.data, candidate);
    if (existing.length > 0) {
      const same = existing.find(
        (row) =>
          row.tracker === candidate.tracker &&
          row.at === candidate.at &&
          (row.zoneCode ?? null) === candidate.zoneCode
      );
      if (same) {
        return {
          duplicate: true,
          signal: same,
          resolution: resolveSample(this.data, candidate.sample, { asOf })
        };
      }
      // 同一 sample + rev 但内容不同：保存后会被标为 ambiguous_revision。
    }
    const signal = {
      id: payload.id ? requireText(payload.id, 'id', { max: 80 }) : makeId('x', rows(this.data, 'signals').map((row) => row.id)),
      ...candidate
    };
    if (findById(this.data, 'signals', signal.id)) throw conflict('signal_exists', `信号 ${signal.id} 已存在`);
    this.data.signals.push(signal);
    appendEvent(this.data, {
      type: 'signal_ingested',
      animal: null,
      signal: signal.id,
      sample: signal.sample,
      rev: signal.rev,
      at: signal.at
    });

    const impact = this.#reconcileSamples([candidate.sample], { asOf, cause: 'signal_ingested' });
    return { duplicate: false, signal, resolution: resolveSample(this.data, candidate.sample, { asOf }), impact };
  }

  revokeSignal(payload, options = {}) {
    const asOf = this.now(options);
    return this.#withClock(asOf, () => {
      const revocation = validateRevocationPayload(this.data, payload, { asOf });
      const affected = affectedSamples(this.data, revocation);
      if (affected.length === 0) throw unprocessable('revocation_matches_nothing', '撤销条件没有匹配任何信号版本');
      this.data.signalRevocations.push(revocation);
      appendEvent(this.data, {
        type: 'signal_revocation_recorded',
        revocation: revocation.id,
        samples: affected,
        reason: revocation.reason
      });
      const impact = this.#reconcileSamples(affected, { asOf, cause: 'signal_revoked' });
      return {
        revocation,
        affectedSamples: affected,
        resolutions: affected.map((sample) => resolveSample(this.data, sample, { asOf })),
        impact
      };
    });
  }

  explainSample(sample, options = {}) {
    const asOf = this.now(options);
    const resolution = resolveSample(this.data, sample, { asOf });
    return {
      ...resolution,
      explanation: resolution.status === 'attributed' || resolution.credible
        ? `采样 ${sample} 的 rev ${resolution.rev} 在采样时间 ${resolution.at} 落入绑定 ${resolution.binding?.id}；归属只按采样时刻，与收到时间无关。`
        : `采样 ${sample} 暂不能归属：${resolution.reasons.map((row) => row.message).join('；')}`
    };
  }

  listSamples(options = {}) {
    const asOf = this.now(options);
    return resolveAllSamples(this.data, { asOf }).map((resolution) => ({
      ...resolution,
      explanation:
        resolution.status === 'attributed'
          ? `采样 ${resolution.sample} 归属 ${resolution.animal}（按采样时间 ${resolution.at} 的绑定 ${resolution.binding.id}）`
          : `采样 ${resolution.sample} 暂不能归属：${resolution.reasons.map((row) => row.message).join('；')}`
    }));
  }

  explainSignal(id, options = {}) {
    const asOf = this.now(options);
    const credibility = signalCredibility(this.data, id, { asOf });
    const signal = findById(this.data, 'signals', id);
    if (!signal) throw notFound(`信号 ${id}`);
    return {
      signal,
      ...credibility,
      explanation: credibility.credible
        ? `信号 ${id} 属于采样 ${sampleKey(signal)} 的有效最新版本，可按采样时间 ${signal.at} 归属`
        : `信号 ${id} 不能作为可信证据：${credibility.reason}`
    };
  }

  /* ------------------------------------------------------------------------
   * 观察
   * ---------------------------------------------------------------------- */

  recordSighting(payload, options = {}) {
    const asOf = this.now(options);
    return this.#withClock(asOf, () => {
      const sighting = validateSightingPayload(this.data, payload, { asOf });
      if (Date.parse(sighting.at) > asOf + 5 * 60_000) throw badRequest('观察时间不能明显晚于当前时间');
      this.data.sightings.push(sighting);
      appendEvent(this.data, { type: 'sighting_recorded', sighting: sighting.id, kind: sighting.kind, animal: sighting.animal ?? null });
      return { sighting, classification: classifySighting(this.data, sighting, { asOf }) };
    });
  }

  confirmSighting(sightingId, payload, options = {}) {
    const asOf = this.now(options);
    return this.#withClock(asOf, () => {
      const sighting = confirmSighting(this.data, sightingId, payload, { asOf });
      appendEvent(this.data, { type: 'sighting_confirmed', sighting: sighting.id, animal: sighting.confirmedAnimal });
      const affectedAnimals = new Set([sighting.confirmedAnimal]);
      const impact = {};
      for (const animalId of affectedAnimals) impact[animalId] = this.#reconcileAnimal(animalId, { asOf, cause: 'sighting_confirmed' });
      return { sighting, classification: classifySighting(this.data, sighting, { asOf }), impact };
    });
  }

  listSightings(options = {}) {
    const asOf = this.now(options);
    return rows(this.data, 'sightings').map((sighting) => ({
      ...sighting,
      classification: classifySighting(this.data, sighting, { asOf })
    }));
  }

  listPendingSightings(options = {}) {
    return pendingSightings(this.data, { asOf: this.now(options) });
  }

  /* ------------------------------------------------------------------------
   * 交接、支援、巡护
   * ---------------------------------------------------------------------- */

  requestHandover(payload, options = {}) {
    const asOf = this.now(options);
    return this.#withClock(asOf, () => {
      const note = requestHandover(this.data, payload, { asOf });
      // 记录发起时所依据的采样，便于日后校正撤销时精确回溯。
      const snapshot = animalSnapshot(this.data, note.animal, { asOf });
      note.basis = {
        ...note.basis,
        sampleIds: snapshot.current.evidence.filter((row) => row.type === 'signal').map((row) => row.sample),
        evidenceIds: snapshot.current.evidence.map((row) => row.id)
      };
      return note;
    });
  }

  acceptHandover(handoverId, payload, options = {}) {
    const asOf = this.now(options);
    return this.#withClock(asOf, () => {
      const accepted = acceptHandover(this.data, handoverId, payload ?? {}, { asOf });
      // 接手时已在领域层把原组在途工单标记为交还（域内一次完成，避免漏项）。
      const affectedTasks = rows(this.data, 'patrolTasks').filter(
        (task) =>
          task.animal === accepted.animal &&
          task.returnedTo === accepted.to &&
          task.returnedAt === accepted.acceptedAt
      );
      if (affectedTasks.length > 0) {
        appendEvent(this.data, {
          type: 'patrol_tasks_returned_at_handover',
          animal: accepted.animal,
          handover: accepted.id,
          tasks: affectedTasks.map((task) => task.id)
        });
      }
      this.#reconcileAnimal(accepted.animal, { asOf, cause: 'handover_accepted' });
      return { handover: accepted, affectedTasks };
    });
  }

  voidHandover(handoverId, payload, options = {}) {
    const asOf = this.now(options);
    return this.#withClock(asOf, () => voidHandover(this.data, handoverId, payload ?? {}, { asOf }));
  }

  requestSupport(payload, options = {}) {
    const asOf = this.now(options);
    return this.#withClock(asOf, () => requestSupport(this.data, payload, { asOf }));
  }

  resolveReview(payload, options = {}) {
    const asOf = this.now(options);
    return this.#withClock(asOf, () => resolveReview(this.data, payload, { asOf }));
  }

  createPatrolTask(payload, options = {}) {
    const asOf = this.now(options);
    return this.#withClock(asOf, () => createTask(this.data, payload, { asOf, actor: options.actor ?? null }));
  }

  dispatchPatrolTask(taskId, payload, options = {}) {
    const asOf = this.now(options);
    return this.#withClock(asOf, () => dispatchTask(this.data, taskId, payload ?? {}, { asOf, actor: options.actor ?? null }));
  }

  claimPatrolTask(taskId, payload, options = {}) {
    const asOf = this.now(options);
    return this.#withClock(asOf, () => claimTask(this.data, taskId, payload ?? {}, { asOf }));
  }

  completePatrolTask(taskId, payload, options = {}) {
    const asOf = this.now(options);
    return this.#withClock(asOf, () => completeTask(this.data, taskId, payload ?? {}, { asOf }));
  }

  decidePatrolTask(taskId, decision, payload, options = {}) {
    const asOf = this.now(options);
    return this.#withClock(asOf, () => decideTaskAtHandover(this.data, taskId, decision, payload ?? {}, { asOf }));
  }

  patrolQueue(query = {}) {
    const asOf = this.now(query);
    return taskQueue(this.data, { zone: query.zone ?? null, status: query.status ?? null }).map((task) => {
      const animal = findById(this.data, 'animals', task.animal);
      const responsibility = animal ? responsibilityFor(this.data, task.animal, { asOf }) : null;
      return {
        ...task,
        animal: task.animal,
        phase: animal?.phase ?? null,
        reminder: animal ? reminderFor(this.data, task.animal, { asOf }).kind : null,
        currentResponsibility: responsibility?.status ?? null,
        responsibleGroup: responsibility?.group ?? null,
        claimHint: task.claimable ? '值班组可在线领取' : task.status
      };
    });
  }

  /* ------------------------------------------------------------------------
   * 管理查询
   * ---------------------------------------------------------------------- */

  responsibilityAt(animalId, options = {}) {
    return responsibilityFor(this.data, animalId, { asOf: this.now(options) });
  }

  reminder(animalId, options = {}) {
    return reminderFor(this.data, animalId, { asOf: this.now(options) });
  }

  reminders(options = {}) {
    const asOf = this.now(options);
    return rows(this.data, 'animals').map((animal) => reminderFor(this.data, animal.id, { asOf }));
  }

  listPatrolNotes(query = {}) {
    return rows(this.data, 'patrolNotes').filter((note) =>
      query.animal ? note.animal === query.animal : true
    );
  }

  dutyForZone(zoneId, options = {}) {
    const asOf = this.now(options);
    const zone = findById(this.data, 'zones', zoneId);
    if (!zone) throw notFound(`保护区 ${zoneId}`);
    return {
      zone: zone.id,
      onDuty: isOnDuty(this.data, zone.id, asOf),
      periods: rows(this.data, 'dutyPeriods').filter((row) => row.zone === zone.id),
      serves: zone.serves,
      support: zone.support
    };
  }

  dailyReport(query = {}) {
    if (!query.date) throw badRequest('date 必须是 YYYY-MM-DD');
    const date = requireText(query.date, 'date', { max: 10 });
    if (!/^\d{4}-\d{2}-\d{2}$/.test(date)) throw badRequest('date 必须是 YYYY-MM-DD');
    const start = Date.parse(`${date}T00:00:00.000Z`);
    const end = start + 24 * 3600 * 1000 - 1;
    const at = query.at ? parseInstant(query.at, 'at') : end;

    const duty = rows(this.data, 'zones').map((zone) => ({
      zone: zone.id,
      serves: zone.serves,
      periods: rows(this.data, 'dutyPeriods').filter(
        (period) => period.zone === zone.id && ms(period.from) <= end && (ms(period.until) ?? Number.POSITIVE_INFINITY) >= start
      ),
      onDutyAt: isOnDuty(this.data, zone.id, at)
    }));

    const animals = rows(this.data, 'animals').map((animal) => {
      const snapshot = animalSnapshot(this.data, animal.id, { asOf: at, includeConflict: false });
      const responsibility = responsibilityFor(this.data, animal.id, { asOf: at, snapshot });
      return {
        animal: animal.id,
        phase: animal.phase,
        currentZone: snapshot.current.zoneCode,
        currentStatus: snapshot.current.status,
        responsibility: {
          status: responsibility.status,
          group: responsibility.group,
          previousGroup: responsibility.previousGroup ?? null,
          zoneCode: responsibility.zoneCode,
          reasons: responsibility.reasons
        },
        reminder: reminderFor(this.data, animal.id, { asOf: at }).kind
      };
    });

    // 当天发生或撤回的交接，便于负责人追溯是谁发起、为何撤回。
    // 按当日结束时点呈现，未来的接手/撤销字段不外泄。
    const visibleAt = (value) => (ms(value) !== null && ms(value) <= at ? value : null);
    const handovers = rows(this.data, 'handoverNotes')
      .filter((note) => {
        for (const field of ['issuedAt', 'acceptedAt', 'voidedAt']) {
          const value = ms(note[field]);
          if (value !== null && value >= start && value <= end) return true;
        }
        return false;
      })
      .map((note) => {
        const status = effectiveHandoverStatus(note, at);
        return {
          id: note.id,
          animal: note.animal,
          from: note.from ?? null,
          to: note.to,
          status,
          issuedAt: note.issuedAt,
          acceptedAt: visibleAt(note.acceptedAt),
          voidedAt: visibleAt(note.voidedAt),
          reason: note.reason ?? null,
          voidReason: status === 'voided' ? note.voidReason ?? null : null
        };
      });

    return { date, at: new Date(at).toISOString(), duty, animals, handovers };
  }

  handoverLedger(query = {}) {
    const asOf = this.now(query);
    return rows(this.data, 'handoverNotes')
      .filter((note) => (query.animal ? note.animal === query.animal : true))
      .map((note) => {
        const validity = handoverValidity(this.data, note, { asOf });
        const effectiveStatus = effectiveHandoverStatus(note, asOf);
        return {
          ...note,
          recordStatus: note.status,
          status: effectiveStatus,
          basisValidity: validity,
          canAccept: effectiveStatus === 'requested' && validity.valid,
          events: rows(this.data, 'events').filter((event) => event.handover === note.id),
          tasks: rows(this.data, 'patrolTasks')
            .filter((task) => task.origin === note.id)
            .map((task) => ({ id: task.id, status: task.status, returnedAt: task.returnedAt ?? null }))
        };
      });
  }

  evidenceTrail(animalId, options = {}) {
    const asOf = this.now(options);
    const trail = [];
    for (const sample of new Set(rows(this.data, 'signals').map(sampleKey))) {
      const resolution = resolveSample(this.data, sample, { asOf });
      const attributedToAnimal =
        resolution.animal === animalId || resolution.attribution?.binding?.animal === animalId;
      if (!attributedToAnimal) continue;
      trail.push({
        kind: 'signal',
        sample,
        tracker: resolution.tracker,
        status: resolution.status,
        credible: resolution.credible,
        at: resolution.at,
        zoneCode: resolution.zoneCode,
        affectsMonitoring: resolution.credible,
        why: resolution.reasons.map((row) => row.message)
      });
    }
    for (const sighting of rows(this.data, 'sightings')) {
      const classification = classifySighting(this.data, sighting, { asOf });
      if (classification.animal === animalId || (sighting.animal === animalId)) {
        trail.push({
          kind: 'sighting',
          id: sighting.id,
          status: classification.status,
          direct: classification.direct,
          at: sighting.at,
          zoneCode: sighting.zoneCode ?? null,
          affectsMonitoring: classification.direct,
          why: classification.reasons.map((row) => row.message)
        });
      }
    }
    for (const recapture of recapturesForAnimal(this.data, animalId, { asOf })) {
      trail.push({
        kind: 'recapture',
        id: recapture.id,
        status: 'confirmed',
        at: recapture.at,
        zoneCode: recapture.zoneCode ?? null,
        affectsMonitoring: true,
        why: ['明确重捕记录，可排除“设备静默即死亡”的推断']
      });
    }
    for (const review of rows(this.data, 'reviewResolutions').filter((row) => row.animal === animalId && ms(row.resolvedAt) <= asOf)) {
      trail.push({
        kind: 'review',
        id: review.id,
        status: 'resolved',
        at: review.resolvedAt,
        zoneCode: review.zoneCode ?? null,
        affectsMonitoring: true,
        why: [`救护人员裁定：${review.decision}`]
      });
    }
    return trail.sort((a, b) => Date.parse(b.at) - Date.parse(a.at));
  }

  auditLog(query = {}) {
    return rows(this.data, 'events')
      .filter((event) => (query.animal ? event.animal === query.animal : true))
      .filter((event) => (query.type ? event.type === query.type : true));
  }

  publicObservations(options = {}) {
    const asOf = this.now(options);
    return rows(this.data, 'sightings')
      .map((sighting) => ({ sighting, classification: classifySighting(this.data, sighting, { asOf }) }))
      .filter(({ classification }) => classification.status !== 'not_known_yet')
      .map(({ sighting, classification }) => {
        const animal = classification.animal ? findById(this.data, 'animals', classification.animal) : null;
        // 公众窗口不含网格位置、设备编号、采样编号或观察者辖区。
        return {
          observationStage: classification.direct ? 'confirmed_individual' : classification.status,
          phase: animal?.phase ?? 'under_review',
          kind: sighting.kind,
          at: sighting.at,
          condition: sighting.condition ?? null,
          species: sighting.species ?? animal?.species ?? null
        };
      });
  }

  /* ------------------------------------------------------------------------
   * 内部：证据变化后的重算
   * ---------------------------------------------------------------------- */

  #voidInvalidPendingHandovers({ asOf, cause }) {
    for (const handover of rows(this.data, 'handoverNotes')) {
      if (handover.status !== 'requested') continue;
      const validity = handoverValidity(this.data, handover, { asOf });
      if (validity.valid) continue;
      handover.status = 'voided';
      handover.voidedAt = new Date(asOf).toISOString();
      handover.voidReason = validity.message;
      handover.voidedBy = `system:${cause}`;
      voidTasksForHandover(this.data, handover.id, { asOf });
      appendEvent(this.data, { type: 'handover_voided_by_correction', animal: handover.animal, handover: handover.id, cause });
    }
  }

  #reconcileSamples(samples, { asOf, cause }) {
    const animals = new Set();
    const affectedHandovers = [];
    for (const handover of rows(this.data, 'handoverNotes')) {
      const sampleBasis = new Set(handover.basis?.sampleIds ?? []);
      if (handover.signal) {
        const signal = findById(this.data, 'signals', handover.signal);
        if (signal) sampleBasis.add(sampleKey(signal));
      }
      if (![...sampleBasis].some((sample) => samples.includes(sample))) continue;

      if (handover.status === 'accepted') {
        // 已接手的交接保留历史，只要求重新确认当前去向。
        animals.add(handover.animal);
        affectedHandovers.push(handover);
        continue;
      }
      if (handover.status === 'requested') {
        // 尚未接手：撤销的是越界依据，要撤回相关交接请求且不影响原组持续观察。
        const validity = handoverValidity(this.data, handover, { asOf });
        if (!validity.valid) {
          handover.status = 'voided';
          handover.voidedAt = new Date(asOf).toISOString();
          handover.voidReason = validity.message;
          handover.voidedBy = 'system:correction';
          voidTasksForHandover(this.data, handover.id, { asOf });
          appendEvent(this.data, {
            type: 'handover_voided_by_correction',
            animal: handover.animal,
            handover: handover.id,
            cause,
            sample: validity.sample ?? null
          });
          affectedHandovers.push(handover);
        }
        animals.add(handover.animal);
      }
    }

    const impact = {};
    for (const animalId of animals) impact[animalId] = this.#reconcileAnimal(animalId, { asOf, cause });
    return { affectedSamples: samples, affectedHandovers, animals: impact };
  }

  #reconcileAnimal(animalId, { asOf, cause }) {
    const snapshot = animalSnapshot(this.data, animalId, { asOf });
    const accepted = activeHandoverFor(this.data, animalId, { asOf });
    const pending = pendingHandoverFor(this.data, animalId, { asOf });
    const action = { animal: animalId, cause, current: snapshot.current, accepted: accepted?.id ?? null, pending: pending?.id ?? null };

    if (accepted) {
      // 已接手的历史保留；只有当前证据已无法支撑接手方向时才要求重新确认。
      const stillServing = snapshot.current.status === 'credible' && snapshot.current.zoneCode
        ? servingZones(this.data, snapshot.current.zoneCode).some((zone) => zone.id === accepted.to)
        : false;
      const basisValid = handoverValidity(this.data, accepted, { asOf }).valid;
      // 迟到校正已由撤销/更正流程留下重新确认请求，或可在此发现证据变化；两者幂等。
      const already = accepted.reconfirmationRequiredAt;
      if ((!stillServing || !basisValid) && !already) {
        accepted.reconfirmationRequiredAt = new Date(asOf).toISOString();
        accepted.reconfirmationReason = !basisValid
          ? handoverValidity(this.data, accepted, { asOf }).message
          : snapshot.current.status === 'credible'
            ? `当前可信位置 ${snapshot.current.zoneCode} 不在接手组 ${accepted.to} 的负责范围`
            : '当前没有可信位置，需要重新确认去向';
        action.reconfirmation = requestReconfirmation(this.data, animalId, { asOf, reason: accepted.reconfirmationReason });
      } else if (already) {
        action.reconfirmationAlreadyRequested = accepted.reconfirmationRequiredAt;
      }
    }
    if (pending) {
      // 尚未接手：只按依据是否仍可信判断，不能因为“目标组不负责当前网格”就擅自改成既定事实。
      const validity = handoverValidity(this.data, pending, { asOf });
      if (!validity.valid) {
        pending.status = 'voided';
        pending.voidedAt = new Date(asOf).toISOString();
        pending.voidReason = validity.message;
        pending.voidedBy = `system:${cause}`;
        voidTasksForHandover(this.data, pending.id, { asOf });
        appendEvent(this.data, {
          type: 'handover_voided_by_correction',
          animal: animalId,
          handover: pending.id,
          cause
        });
        action.pendingVoided = pending.id;
      }
    }
    // 冲突出现时，明确告知巡护端这是待裁定，而不是确定辖区。
    if (snapshot.current.status === 'disputed') {
      action.disputed = snapshot.conflict;
    }
    return action;
  }
}

export function createService(data) {
  return new MonitoringService(data);
}
