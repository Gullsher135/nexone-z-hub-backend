import { Leave } from '../models/Leave.js';
import { datesBetween, dateKey, weekdayOfKey } from './time.js';

export const QUOTA_TYPES = ['casual', 'sick'];
const round = (n) => Math.round(n * 100) / 100;

// Working days of a leave that fall inside [from, to], skipping weekly off days and holidays.
export function workingDaysIn(l, from, to, settings) {
  const hol = new Set((settings.holidays || []).map((h) => h.date));
  const off = new Set(settings.weekendDays || []);
  const a = l.fromDate < from ? from : l.fromDate;
  const b = l.toDate > to ? to : l.toDate;
  if (a > b) return 0;
  return datesBetween(a, b).filter((d) => !hol.has(d) && !off.has(weekdayOfKey(d))).length * (l.fraction ?? 1);
}

// Leave days of one person in one year: what is used (approved) and what is waiting (pending), per type.
export async function leaveBalance(userId, settings, year = dateKey().slice(0, 4), { exceptLeave } = {}) {
  const from = `${year}-01-01`;
  const to = `${year}-12-31`;
  const f = { user: userId, status: { $in: ['approved', 'pending'] }, fromDate: { $lte: to }, toDate: { $gte: from } };
  if (exceptLeave) f._id = { $ne: exceptLeave };
  const leaves = await Leave.find(f).lean();
  const out = {};
  for (const k of QUOTA_TYPES) {
    const quota = settings.leaveQuota?.[k] ?? 0;
    const mine = leaves.filter((l) => l.type === k);
    const used = round(mine.filter((l) => l.status === 'approved').reduce((s, l) => s + workingDaysIn(l, from, to, settings), 0));
    const pending = round(mine.filter((l) => l.status === 'pending').reduce((s, l) => s + workingDaysIn(l, from, to, settings), 0));
    out[k] = { quota, used, pending, left: round(Math.max(0, quota - used - pending)) };
  }
  out.other = { used: leaves.filter((l) => l.type === 'other' && l.status === 'approved').reduce((s, l) => s + workingDaysIn(l, from, to, settings), 0) };
  return out;
}

// Would this leave go over the yearly quota? Looks at every calendar year the leave touches.
// Returns null when it fits, or a message when it does not.
export async function quotaProblem(userId, leave, settings, { exceptLeave } = {}) {
  if (!QUOTA_TYPES.includes(leave.type)) return null;
  const years = new Set([leave.fromDate.slice(0, 4), leave.toDate.slice(0, 4)]);
  for (const year of years) {
    const need = workingDaysIn(leave, `${year}-01-01`, `${year}-12-31`, settings);
    if (!need) continue;
    const bal = (await leaveBalance(userId, settings, year, { exceptLeave }))[leave.type];
    const free = round(Math.max(0, bal.quota - bal.used - bal.pending));
    if (need > free + 0.001) {
      return `This is ${round(need)} working day${need === 1 ? '' : 's'} of ${leave.type} leave in ${year}, but only ${free} of ${bal.quota} ${free === 1 ? 'is' : 'are'} left. Choose fewer days or another leave type.`;
    }
  }
  return null;
}
