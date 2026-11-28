import { badRequest } from './errors.js';

const ISO_INSTANT = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(?:\.\d{1,3})?Z$/;

export function parseInstant(value, field) {
  if (typeof value !== 'string' || !ISO_INSTANT.test(value)) {
    throw badRequest(`${field} 必须是 UTC ISO 时间（例如 2027-02-01T07:00:00Z）`);
  }
  const ms = Date.parse(value);
  if (!Number.isFinite(ms)) throw badRequest(`${field} 不是有效时间`);
  return ms;
}

export function requireText(value, field, { max = 200 } = {}) {
  if (typeof value !== 'string' || value.trim() === '') {
    throw badRequest(`${field} 必须是非空字符串`);
  }
  const text = value.trim();
  if (text.length > max) throw badRequest(`${field} 不能超过 ${max} 个字符`);
  return text;
}

export function isInstant(value) {
  return typeof value === 'string' && ISO_INSTANT.test(value) && Number.isFinite(Date.parse(value));
}

export function compareInstants(a, b) {
  return Date.parse(a) - Date.parse(b);
}
