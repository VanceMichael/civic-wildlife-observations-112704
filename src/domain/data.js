import { isInstant } from './time.js';

export const COLLECTIONS = [
  'animals',
  'trackers',
  'bindings',
  'zones',
  'dutyPeriods',
  'signals',
  'signalRevocations',
  'sightings',
  'recaptures',
  'policies',
  'handoverNotes',
  'patrolNotes',
  'patrolTasks',
  'taskEvents',
  'supportRequests',
  'reviewResolutions',
  'events'
];

export function rows(data, name) {
  return Array.isArray(data?.[name]) ? data[name] : [];
}

export function findById(data, name, id) {
  return rows(data, name).find((row) => row.id === id) ?? null;
}

export function ms(value) {
  if (typeof value !== 'string' || !isInstant(value)) return null;
  return Date.parse(value);
}

export function makeId(prefix, existing) {
  const taken = new Set(existing);
  let n = 1;
  while (taken.has(`${prefix}-${String(n).padStart(3, '0')}`)) n += 1;
  return `${prefix}-${String(n).padStart(3, '0')}`;
}

/** 补齐联调资料中没有出现、但运行时会追加的集合。 */
export function normalizeData(input) {
  const data = structuredClone(input ?? {});
  for (const name of COLLECTIONS) {
    if (!Array.isArray(data[name])) data[name] = [];
  }
  // 联调资料中的 handoverNotes 是“已发出的接手请求”，没有显式 status 时按待接手处理。
  for (const note of data.handoverNotes) {
    if (!note.status) note.status = 'requested';
  }
  return data;
}

/** 联调资料里的最晚业务时刻，用作未显式给出 asOf 时的业务时钟。 */
export function latestBusinessInstant(data) {
  let best = null;
  // 只取“已经发生的事件”时刻；绑定区间端点（from/until）是计划边界，不能推进业务时钟。
  const fields = ['at', 'issuedAt', 'acceptedAt', 'receivedAt', 'revokedAt', 'releaseAt', 'createdAt', 'resolvedAt'];
  for (const name of COLLECTIONS) {
    for (const row of rows(data, name)) {
      for (const field of fields) {
        const value = row?.[field];
        if (typeof value !== 'string') continue;
        const parsed = Date.parse(value);
        if (!Number.isFinite(parsed)) continue;
        if (best === null || parsed > best) best = parsed;
      }
    }
  }
  return best;
}

/** 运行期业务时钟（不序列化进结构化资料），用于审计事件的业务时间。 */
export function setClock(data, value) {
  Object.defineProperty(data, '__clock', { value, writable: true, enumerable: false, configurable: true });
}

export function appendEvent(data, event) {
  const recordedAt =
    typeof data?.__clock === 'number' && Number.isFinite(data.__clock)
      ? new Date(data.__clock).toISOString()
      : new Date().toISOString();
  const row = {
    id: makeId('evt', rows(data, 'events').map((entry) => entry.id)),
    recordedAt,
    ...event
  };
  data.events.push(row);
  return row;
}
