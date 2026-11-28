import { badRequest, conflict, notFound, unprocessable } from './errors.js';
import { appendEvent, findById, makeId, ms, rows } from './data.js';
import { requireText } from './time.js';
import { activeHandoverFor, pendingHandoversFor, reminderFor } from './monitoring.js';

/* --------------------------------------------------------------------------
 * 巡护工单
 *
 * 工单的“领用”只是人员接下现场工作，不代表辖区责任转移。
 * 辖区接手由 handoverNotes 承担。历史已派工单永远保留，迟到校正只能
 * 触发重新确认，不能把已派任务改成从未派出。
 * ------------------------------------------------------------------------ */

const TASK_STATUSES = new Set(['open', 'dispatched', 'accepted', 'completed', 'returned', 'withdrawn', 'cancelled']);

export function validateTaskPayload(data, payload, { asOf = Date.now() } = {}) {
  const animalId = requireText(payload.animal, 'animal', { max: 80 });
  if (!findById(data, 'animals', animalId)) throw badRequest(`动物 ${animalId} 未登记`);
  const zone = payload.zone ? requireText(payload.zone, 'zone', { max: 80 }) : null;
  if (zone && !findById(data, 'zones', zone)) throw badRequest(`保护区 ${zone} 未登记`);
  const assignedZone = payload.assignedZone ? requireText(payload.assignedZone, 'assignedZone', { max: 80 }) : zone;
  if (assignedZone && !findById(data, 'zones', assignedZone)) throw badRequest(`保护区 ${assignedZone} 未登记`);
  const assignedGroup = payload.assignedGroup ? requireText(payload.assignedGroup, 'assignedGroup', { max: 80 }) : assignedZone;
  const origin = payload.origin ? requireText(payload.origin, 'origin', { max: 80 }) : null;
  if (origin && !findById(data, 'handoverNotes', origin)) throw badRequest(`交接 ${origin} 不存在`);
  const kind = payload.kind ? requireText(payload.kind, 'kind', { max: 40 }) : 'observe';
  return {
    id: makeId('pt', rows(data, 'patrolTasks').map((row) => row.id)),
    animal: animalId,
    zone,
    assignedZone,
    assignedGroup,
    origin,
    kind,
    reason: payload.reason ? requireText(payload.reason, 'reason', { max: 500 }) : null,
    status: 'open',
    createdAt: new Date(asOf).toISOString()
  };
}

export function createTask(data, payload, { asOf = Date.now(), actor = null } = {}) {
  const task = validateTaskPayload(data, payload, { asOf });
  const currentHandover = activeHandoverFor(data, task.animal, { asOf });
  if (currentHandover && task.assignedZone && task.assignedZone === currentHandover.from) {
    // 交接已接手后，原组不应再派出新的辖区任务；可由原组完成已有工单。
    throw unprocessable(
      'jurisdiction_handed_over',
      `辖区责任已由 ${currentHandover.from} 交接给 ${currentHandover.to}，不能向原组新派任务`,
      { handover: currentHandover }
    );
  }
  if (!currentHandover && task.assignedGroup) {
    // 尚未接手前，旧组继续负责；不得把同一任务同时派给争接的另一组。
    const pendingTo = pendingHandoversFor(data, task.animal, { asOf }).map((note) => note.to);
    if (pendingTo.includes(task.assignedGroup)) {
      throw unprocessable(
        'handover_not_accepted',
        `${task.assignedGroup} 尚未接手该鸟，不能向其新派辖区任务；原组继续负责至明确接手`,
        { pending: pendingTo }
      );
    }
  }
  if (data.patrolTasks.push(task)) {
    appendEvent(data, { type: 'patrol_task_created', animal: task.animal, task: task.id, actor });
  }
  return task;
}

export function dispatchTask(data, taskId, payload, { asOf = Date.now(), actor = null } = {}) {
  const task = findById(data, 'patrolTasks', taskId);
  if (!task) throw notFound(`巡护工单 ${taskId}`);
  if (!['open'].includes(task.status)) throw conflict('task_not_open', `工单状态为 ${task.status}`);
  task.status = 'dispatched';
  task.dispatchedAt = new Date(asOf).toISOString();
  task.dispatchedBy = actor ?? payload?.by ?? null;
  task.dispatchNote = payload?.note ? requireText(payload.note, 'note', { max: 300 }) : null;
  appendEvent(data, { type: 'patrol_task_dispatched', animal: task.animal, task: task.id });
  return task;
}

export function claimTask(data, taskId, payload, { asOf = Date.now() } = {}) {
  const task = findById(data, 'patrolTasks', taskId);
  if (!task) throw notFound(`巡护工单 ${taskId}`);
  if (task.status === 'completed') throw conflict('task_completed', '工单已完成');
  if (task.status === 'withdrawn') throw conflict('task_withdrawn', '工单已随交接请求撤回');
  if (task.status === 'cancelled') throw conflict('task_cancelled', '工单已取消');
  const by = payload?.by ? requireText(payload.by, 'by', { max: 80 }) : task.assignedGroup;
  if (!by) throw badRequest('领用必须指定 by 或工单已有 assignedGroup');
  let reclaimed = false;
  if (task.status === 'returned') {
    // 辖区接手时交还的工单，由接手组领取；原组不能继续假装在执行。
    if (!task.returnedTo || task.returnedTo !== by) {
      throw conflict('task_returned', `工单已交还给 ${task.returnedTo ?? '其他组'}，只有该组可以领取`);
    }
    task.reclaimedFrom = task.returnedTo;
    reclaimed = true;
  } else if (task.assignedGroup && by !== task.assignedGroup) {
    throw unprocessable('task_assigned_elsewhere', `该工单分派给 ${task.assignedGroup}，${by} 不能领取`);
  }
  task.status = 'accepted';
  task.acceptedAt = new Date(asOf).toISOString();
  task.acceptedBy = by;
  // 若同鸟已有其他组明确接手，本工单须交还，不能两组都以为对方在做。
  const handover = activeHandoverFor(data, task.animal, { asOf });
  if (handover && by !== handover.to) {
    task.status = 'returned';
    task.returnedAt = new Date(asOf).toISOString();
    task.returnReason = `辖区责任已由 ${handover.to} 接手（${handover.id}），该工单交还`;
    task.returnedTo = handover.to;
    delete task.acceptedAt;
    delete task.acceptedBy;
    appendEvent(data, { type: 'patrol_task_returned_on_claim', animal: task.animal, task: task.id, handover: handover.id });
    return { task, patrolNote: null, returned: true, handover };
  }
  if (reclaimed) {
    // 交还后的工单已转给接手组，辖区标签随之更新。
    task.assignedGroup = by;
    task.assignedZone = by;
    task.zone = by;
  }
  delete task.returnedAt;
  delete task.returnReason;
  delete task.returnedTo;
  // 领用仅是现场工作承接，不改变辖区责任。
  task.doesNotTransferJurisdiction = true;
  const note = {
    id: makeId('pn', rows(data, 'patrolNotes').map((row) => row.id)),
    animal: task.animal,
    zone: task.assignedZone ?? task.zone,
    origin: task.origin ?? null,
    task: task.id,
    kind: task.kind,
    acceptedAt: task.acceptedAt,
    by
  };
  data.patrolNotes.push(note);
  appendEvent(data, { type: 'patrol_task_accepted', animal: task.animal, task: task.id, by });
  return { task, patrolNote: note, returned: false };
}

export function completeTask(data, taskId, payload, { asOf = Date.now() } = {}) {
  const task = findById(data, 'patrolTasks', taskId);
  if (!task) throw notFound(`巡护工单 ${taskId}`);
  if (task.status === 'completed') return task;
  if (!['accepted', 'dispatched', 'open'].includes(task.status)) {
    throw conflict('task_not_completable', `工单状态为 ${task.status}`);
  }
  const by = payload?.by ? requireText(payload.by, 'by', { max: 80 }) : task.acceptedBy ?? task.assignedGroup;
  task.status = 'completed';
  task.completedAt = new Date(asOf).toISOString();
  task.completedBy = by ?? null;
  task.outcome = payload?.outcome ? requireText(payload.outcome, 'outcome', { max: 500 }) : null;
  appendEvent(data, { type: 'patrol_task_completed', animal: task.animal, task: task.id, by });
  return task;
}

export function voidTasksForHandover(data, handoverId, { asOf = Date.now() } = {}) {
  const changed = [];
  for (const task of rows(data, 'patrolTasks')) {
    if (task.origin !== handoverId) continue;
    if (task.status === 'completed' || task.status === 'returned' || task.status === 'withdrawn') continue;
    if (task.status === 'accepted') {
      // 人员已领用的现场工作不能假装从未派出；只标记交还，保留巡护记录。
      task.status = 'returned';
      task.returnedAt = new Date(asOf).toISOString();
      task.returnReason = '交接请求依据被撤销，已领用的现场工作交还原组，巡护记录保留';
    } else {
      task.status = 'withdrawn';
      task.withdrawnAt = new Date(asOf).toISOString();
      task.withdrawReason = '交接请求依据被撤销';
    }
    changed.push(task);
  }
  return changed;
}

/**
 * 辖区接手时对已派工单作出明确决定：
 * - return：交还，由新组重新领取；
 * - complete_by_original：明确仍由原组完成，避免两组都以为对方在做。
 * 已完成的历史工单不受影响。
 */
export function decideTaskAtHandover(data, taskId, decision, payload, { asOf = Date.now() } = {}) {
  const task = findById(data, 'patrolTasks', taskId);
  if (!task) throw notFound(`巡护工单 ${taskId}`);
  const handover = activeHandoverFor(data, task.animal, { asOf });
  if (!handover) throw conflict('no_active_handover', '该鸟没有已接手的交接，无需决定工单归属');
  if (task.status === 'completed') throw conflict('task_completed', '已完成的工单保留原记录，不能改写');
  if (!['open', 'dispatched', 'accepted', 'returned'].includes(task.status)) {
    throw conflict('task_not_decidable', `工单状态为 ${task.status}`);
  }
  if (decision === 'return') {
    task.status = 'returned';
    task.returnedAt = new Date(asOf).toISOString();
    task.returnedTo = handover.to;
    task.returnReason = payload?.reason ? requireText(payload.reason, 'reason', { max: 500 }) : `辖区由 ${handover.to} 接手，工单交还`;
  } else if (decision === 'complete_by_original') {
    task.status = 'accepted';
    task.keepWithOriginal = true;
    task.jurisdictionHandover = handover.id;
    task.keepReason = payload?.reason
      ? requireText(payload.reason, 'reason', { max: 500 })
      : `已派出，由原组 ${handover.from} 明确完成，不由接手组 ${handover.to} 重复出动`;
    task.doesNotTransferJurisdiction = true;
  } else {
    throw badRequest("decision 必须是 return 或 complete_by_original");
  }
  appendEvent(data, {
    type: 'patrol_task_handover_decision',
    animal: task.animal,
    task: task.id,
    decision,
    handover: handover.id
  });
  return task;
}

/** 迟到校正后的重新确认：只生成提醒/标记，不改历史。 */
export function requestReconfirmation(data, animalId, { asOf = Date.now(), reason = '迟到校正改变了当前去向' } = {}) {
  const reminder = reminderFor(data, animalId, { asOf });
  const record = {
    id: makeId('rc', rows(data, 'taskEvents').map((row) => row.id)),
    animal: animalId,
    type: 'reconfirmation_requested',
    reason,
    reminderKind: reminder.kind,
    createdAt: new Date(asOf).toISOString()
  };
  data.taskEvents.push(record);
  appendEvent(data, { type: 'reconfirmation_requested', animal: animalId, record: record.id, reason });
  return record;
}

export function taskQueue(data, { zone = null, status = null } = {}) {
  return rows(data, 'patrolTasks')
    .filter((task) => (zone ? task.assignedZone === zone || task.zone === zone : true))
    .filter((task) => (status ? task.status === status : ['open', 'dispatched'].includes(task.status)))
    .map((task) => ({
      ...task,
      claimable: ['open', 'dispatched'].includes(task.status),
      jurisdictionTransfer: false
    }))
    .sort((a, b) => Date.parse(a.createdAt) - Date.parse(b.createdAt));
}
