import { isPrivateIp } from './maps.js';
import crypto from 'crypto';

export class HttpError extends Error {
  constructor(status, message) {
    super(message);
    this.status = status;
  }
}

// A value of the wrong type in a request (a number where text is expected, a list where an object is expected...)
// makes code like `x.trim()` throw a TypeError. That is the caller's mistake, so it is answered with 400, not 500.
const BAD_INPUT = /\.(trim|toLowerCase|toUpperCase|slice|map|filter|reduce|some|every|forEach|split|startsWith|endsWith|replace|includes|length|test)\b.*(is not a function|of undefined|of null)|is not iterable|is not a function|Cannot read propert|Cannot convert undefined or null/;
const isBadInput = (err, req) => err instanceof TypeError && ['POST', 'PUT', 'PATCH', 'DELETE'].includes(req.method) && BAD_INPUT.test(String(err.message));
export const asyncHandler = (fn) => (req, res, next) =>
  Promise.resolve(fn(req, res, next)).catch((err) => {
    if (isBadInput(err, req)) {
      console.warn(`Bad input on ${req.method} ${req.originalUrl}: ${err.message}`);
      return next(new HttpError(400, 'Some of the values sent have the wrong type. Please check the form and try again.'));
    }
    return next(err);
  });

export const escapeRegex = (s) => String(s).replace(/[.*+?^${}()|[\]\\]/g, '\\$&');

export const randomPassword = (len = 10) => {
  const chars = 'ABCDEFGHJKLMNPQRSTUVWXYZabcdefghijkmnpqrstuvwxyz23456789';
  let out = '';
  const bytes = crypto.randomBytes(len);
  for (let i = 0; i < len; i++) out += chars[bytes[i] % chars.length];
  return out;
};

export const pick = (obj, keys) =>
  keys.reduce((acc, k) => (obj[k] !== undefined ? { ...acc, [k]: obj[k] } : acc), {});

const stripV6 = (v) => String(v || '').split(',')[0].trim().replace(/^::ffff:/, '');

// Behind Render the visitor's real address arrives in a header set by the platform's edge, so it is trusted there.
// Anywhere else (a laptop, another host) a visitor could type that header themselves, so it is ignored unless
// TRUST_EDGE_HEADERS=true is set on purpose. Render sets RENDER=true for every service on its own.
export const trustEdgeHeaders = () => process.env.TRUST_EDGE_HEADERS === 'true' || (process.env.TRUST_EDGE_HEADERS !== 'false' && process.env.RENDER === 'true');

// The visitor's public IP. On Render the app only sees an internal proxy address (10.x.x.x),
// and the real address arrives in headers set by the platform's edge (Cloudflare). Those headers
// are trusted only when the direct peer is itself a private/internal address, so a visitor who
// reaches the app directly cannot fake them.
export const clientIp = (req) => {
  const peer = stripV6(req.ip);
  if (isPrivateIp(peer) && trustEdgeHeaders()) {
    const real = stripV6(req.headers['cf-connecting-ip']) || stripV6(req.headers['true-client-ip']);
    if (real) return real;
  }
  return peer;
};

export const csvEscape = (v) => {
  let s = v === null || v === undefined ? '' : String(v);
  // A cell that starts with = @ (or + / - followed by something that is not a plain number) would run as a formula in Excel.
  if (/^[=@\t\r]|^[+-](?![\d.,\s()+-]*$)/.test(s)) s = `'${s}`;
  return /[",\n]/.test(s) ? `"${s.replace(/"/g, '""')}"` : s;
};
