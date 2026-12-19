import crypto from 'crypto';
import { getSettings } from '../models/Setting.js';
import { HttpError, asyncHandler, clientIp } from '../utils/helpers.js';
import { DATE_RE } from '../utils/time.js';
import { isPrivateIp, normalizeIpRule, resolveMapLink } from '../utils/maps.js';
import * as v from '../utils/validate.js';

const publicView = (s) => ({
  organization: s.organization,
  weekendDays: s.weekendDays,
  holidays: s.holidays,
  requireQr: s.requireQr,
  office: { name: s.office?.name, enforceGeofence: !!s.office?.enforceGeofence },
});

export const getSettingsHandler = asyncHandler(async (req, res) => {
  const s = await getSettings();
  res.json({ settings: req.user.role === 'admin' ? s : publicView(s) });
});

export const updateSettings = asyncHandler(async (req, res) => {
  const s = await getSettings();
  const b = v.object(req.body || {}, 'Request');

  if (b.organization !== undefined) s.organization = v.text(b.organization, 'Organisation name', { max: 80 }) || 'NexoneZ';
  if (b.weekendDays !== undefined) {
    if (!Array.isArray(b.weekendDays) || b.weekendDays.some((d) => !Number.isInteger(d) || d < 0 || d > 6)) {
      throw new HttpError(400, 'weekendDays must be numbers 0-6');
    }
    s.weekendDays = [...new Set(b.weekendDays)];
  }
  if (b.leaveQuota !== undefined) {
    v.object(b.leaveQuota, 'Leave quota');
    for (const k of ['casual', 'sick']) {
      if (b.leaveQuota[k] === undefined) continue;
      const n = Number(b.leaveQuota[k]);
      if (!Number.isFinite(n) || n < 0 || n > 366) throw new HttpError(400, 'Leave days must be between 0 and 366');
      s.leaveQuota[k] = n;
    }
  }
  if (b.holidays !== undefined) {
    if (!Array.isArray(b.holidays) || b.holidays.length > 400 || b.holidays.some((h) => h === null || typeof h !== 'object' || !DATE_RE.test(h.date || ''))) {
      throw new HttpError(400, 'Each holiday needs a real date (YYYY-MM-DD)');
    }
    const seen = new Set();
    s.holidays = b.holidays
      .map((h) => ({ date: v.date(h.date, 'Holiday date', { pastDays: 365 * 10, futureDays: 365 * 5 }), name: v.text(h.name, 'Holiday name', { max: 80 }) || 'Holiday' }))
      .filter((h) => !seen.has(h.date) && seen.add(h.date));
  }
  if (b.office !== undefined) {
    const o = v.object(b.office, 'Office');
    if (o.lat !== undefined && o.lat !== null && o.lat !== '') s.office.lat = v.number(o.lat, 'Latitude', { min: -90, max: 90 });
    if (o.lng !== undefined && o.lng !== null && o.lng !== '') s.office.lng = v.number(o.lng, 'Longitude', { min: -180, max: 180 });
    if (o.name !== undefined) s.office.name = v.text(o.name, 'Office name', { max: 80 }) || 'NexoneZ Office';
    if (o.radiusMeters !== undefined) s.office.radiusMeters = Math.min(5000, Math.max(20, Number(o.radiusMeters) || 150));
    if (o.enforceGeofence !== undefined) s.office.enforceGeofence = !!o.enforceGeofence;
    if (s.office.enforceGeofence && (s.office.lat == null || s.office.lng == null)) {
      throw new HttpError(400, 'Set the office latitude and longitude before enabling the location check');
    }
  }
  if (b.allowedIps !== undefined) {
    const raw = (Array.isArray(b.allowedIps) ? b.allowedIps : String(b.allowedIps).split(/[,\n]/))
      .map((x) => String(x).trim())
      .filter(Boolean);
    const bad = raw.filter((x) => !normalizeIpRule(x));
    if (bad.length) {
      throw new HttpError(400, `Not a valid IP address: ${bad.join(', ')}. Use a form like 203.0.113.25 or 203.0.113.*`);
    }
    s.allowedIps = [...new Set(raw.map(normalizeIpRule))];
  }
  if (b.autoIpEnabled !== undefined) s.autoIpEnabled = !!b.autoIpEnabled;
  if (b.enforceIp !== undefined) {
    s.enforceIp = !!b.enforceIp;
    if (s.enforceIp && !s.allowedIps.length && !(s.autoIpEnabled && s.autoIp?.ip)) {
      throw new HttpError(400, 'Add at least one allowed IP address before enabling the network check');
    }
  }
  if (b.requireQr !== undefined) s.requireQr = !!b.requireQr;

  await s.save();
  res.json({ settings: s });
});

// The address the server sees for this request. The admin uses it at the office to fill the allowed IP list.
export const myIp = asyncHandler(async (req, res) => {
  const ip = clientIp(req);
  res.json({
    ip,
    isPrivate: isPrivateIp(ip),
    // Shown only when the address looks wrong, to help find out which proxy hides the real one.
    seen: { peer: String(req.ip || ''), forwardedFor: String(req.headers['x-forwarded-for'] || ''), cf: String(req.headers['cf-connecting-ip'] || '') },
  });
});

// Turns a pasted Google Maps link (or "lat, lng" text) into coordinates for the office location.
export const resolveMap = asyncHandler(async (req, res) => {
  const link = String(req.body?.link || '').trim();
  if (!link) throw new HttpError(400, 'Paste a Google Maps link or coordinates first');
  let found = null;
  try {
    found = await resolveMapLink(link);
  } catch {
    throw new HttpError(502, 'Could not open that link right now. Open it in Google Maps, copy the coordinates from the address bar and paste them here.');
  }
  if (!found) {
    throw new HttpError(422, 'No location found in that link. Use the Share button in Google Maps, or paste coordinates such as 33.5651, 71.4429.');
  }
  res.json(found);
});

// Admin: make (or replace) the secret link that a device at the office keeps open.
export const rotateSyncKey = asyncHandler(async (_req, res) => {
  const s = await getSettings();
  s.officeSyncKey = crypto.randomBytes(18).toString('hex');
  await s.save();
  res.json({ settings: s });
});

const sameKey = (a, b) => {
  const x = Buffer.from(String(a || ''));
  const y = Buffer.from(String(b || ''));
  return x.length > 0 && x.length === y.length && crypto.timingSafeEqual(x, y);
};

// Public, but only with the secret key. A device at the office calls this every minute; the address the
// server sees is the office's current public IP, which is then allowed for check-in.
export const officeSync = asyncHandler(async (req, res) => {
  const s = await getSettings();
  if (!s.autoIpEnabled || !sameKey(req.params.key, s.officeSyncKey)) {
    throw new HttpError(404, 'This link is not valid, or the automatic office IP option is turned off.');
  }
  const ip = clientIp(req);
  if (!ip || isPrivateIp(ip)) {
    throw new HttpError(400, 'The server cannot see a public internet address for this device.');
  }
  const stale = !s.autoIp?.seenAt || Date.now() - new Date(s.autoIp.seenAt).getTime() > 5 * 60 * 1000;
  if (s.autoIp?.ip !== ip || stale) {
    s.autoIp = { ip, seenAt: new Date() };
    await s.save();
  }
  res.json({ ok: true, ip });
});
