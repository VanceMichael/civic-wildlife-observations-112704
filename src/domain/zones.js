import { findById, ms, rows } from './data.js';

export function zoneById(data, id) {
  return findById(data, 'zones', id);
}

export function serves(zone, zoneCode) {
  return Array.isArray(zone?.serves) && zone.serves.includes(zoneCode);
}

export function supports(zone, zoneCode) {
  return Array.isArray(zone?.support) && zone.support.includes(zoneCode);
}

/**
 * 观察范围（serves）决定辖区责任；support 只是愿意支援的相邻区，
 * 不产生对外责任。一个网格可能同时位于多个组的范围（如 RG）。
 */
export function servingZones(data, zoneCode, { at = null, onlyOnDuty = false } = {}) {
  if (!zoneCode) return [];
  return rows(data, 'zones').filter((zone) => {
    if (!serves(zone, zoneCode)) return false;
    if (!onlyOnDuty || at === null) return true;
    return isOnDuty(data, zone.id, at);
  });
}

export function supportingZones(data, zoneCode) {
  return rows(data, 'zones').filter((zone) => supports(zone, zoneCode));
}

export function dutyPeriodsFor(data, zoneId) {
  return rows(data, 'dutyPeriods').filter((period) => period.zone === zoneId && Number.isFinite(ms(period.from)));
}

/**
 * 未登记负责时段的组按常驻处理，便于只提供 serves/support 的联调资料继续工作。
 * 如果某组登记了若干时段，则只有落在时段内才算当班。
 */
export function isOnDuty(data, zoneId, at) {
  const atMs = typeof at === 'number' ? at : ms(at);
  if (!Number.isFinite(atMs)) return false;
  const periods = dutyPeriodsFor(data, zoneId);
  if (periods.length === 0) return true;
  return periods.some((period) => {
    const from = ms(period.from);
    const until = period.until ? ms(period.until) : null;
    return atMs >= from && (until === null || atMs < until);
  });
}

export function jurisdictionsCompatible(data, zoneCodeA, zoneCodeB) {
  if (!zoneCodeA || !zoneCodeB) return { comparable: false, compatible: null, zonesA: [], zonesB: [], shared: [] };
  const zonesA = servingZones(data, zoneCodeA).map((zone) => zone.id);
  const zonesB = servingZones(data, zoneCodeB).map((zone) => zone.id);
  const shared = zonesA.filter((id) => zonesB.includes(id));
  return { comparable: true, compatible: shared.length > 0, zonesA, zonesB, shared };
}

/** 直接观察的辖区范围冲突：两边都有明确范围，却没有任何共同负责组。 */
export function zoningConflict(data, zoneCodeA, zoneCodeB) {
  const result = jurisdictionsCompatible(data, zoneCodeA, zoneCodeB);
  return result.comparable && result.compatible === false;
}

export function describeZone(data, zoneCode) {
  if (!zoneCode) return '未知网格';
  const list = servingZones(data, zoneCode);
  return `${zoneCode}（${list.length ? list.map((zone) => zone.id).join('、') : '无组登记负责'}）`;
}
