import { HttpError } from './helpers.js';
import { DATE_RE, dateKey, addDays } from './time.js';

// Small checks shared by the controllers. Every one answers a bad value with a clear 400 instead of crashing with a 500.

// A text field. Numbers, objects and lists are refused instead of being turned into text by accident.
export function text(v, label, { required = false, max = 500, min = 0 } = {}) {
  if (v === undefined || v === null || v === '') {
    if (required) throw new HttpError(400, `${label} is required`);
    return undefined;
  }
  if (typeof v !== 'string') throw new HttpError(400, `${label} must be text`);
  const t = v.trim();
  if (!t && required) throw new HttpError(400, `${label} is required`);
  if (t.length < min) throw new HttpError(400, `${label} must be at least ${min} characters`);
  if (t.length > max) throw new HttpError(400, `${label} is too long (most ${max} characters)`);
  return t;
}

export function list(v, label, { max = 200 } = {}) {
  if (v === undefined || v === null) return [];
  if (!Array.isArray(v)) throw new HttpError(400, `${label} must be a list`);
  if (v.length > max) throw new HttpError(400, `${label} can have at most ${max} entries`);
  return v;
}

export function object(v, label) {
  if (v === null || typeof v !== 'object' || Array.isArray(v)) throw new HttpError(400, `${label} must be an object`);
  return v;
}

export function number(v, label, { min = -Infinity, max = Infinity, int = false } = {}) {
  if (v === '' || v === null || v === undefined || typeof v === 'boolean') throw new HttpError(400, `${label} must be a number`);
  const n = Number(v);
  if (!Number.isFinite(n)) throw new HttpError(400, `${label} must be a number`);
  if (int && !Number.isInteger(n)) throw new HttpError(400, `${label} must be a whole number`);
  if (n < min || n > max) throw new HttpError(400, `${label} must be between ${min} and ${max}`);
  return n;
}

// A real calendar date (YYYY-MM-DD), optionally limited to a sensible window around today.
export function date(v, label, { required = true, pastDays, futureDays } = {}) {
  if (v === undefined || v === null || v === '') {
    if (required) throw new HttpError(400, `${label} is required`);
    return undefined;
  }
  if (!DATE_RE.test(v)) throw new HttpError(400, `${label} must be a real date (YYYY-MM-DD)`);
  const today = dateKey();
  if (pastDays !== undefined && v < addDays(today, -pastDays)) throw new HttpError(400, `${label} is too far in the past`);
  if (futureDays !== undefined && v > addDays(today, futureDays)) throw new HttpError(400, `${label} is too far in the future`);
  return v;
}

export const EMAIL_RE = /^[^\s@]+@[^\s@]+\.[^\s@]+$/;
export function email(v, label = 'Email') {
  const t = text(v, label, { max: 160 });
  if (t && !EMAIL_RE.test(t)) throw new HttpError(400, `${label} is not a valid email address`);
  return t ? t.toLowerCase() : t;
}
