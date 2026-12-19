import { addDays, addMonths, datesBetween, monthRange, weekdayOfKey } from './time.js';
import { employedOn } from './attendanceCalc.js';

// Pure money maths for salaries (no database), so it can be tested on its own.

export const FIRST_PERIOD_MODES = ['prorate', 'full', 'skip'];

// The days a payslip covers. cycleDay 1 is the calendar month; 5 means the 5th up to the 4th of the next month.
export function periodFor(month, cycleDay = 1) {
  const c = Math.min(28, Math.max(1, Math.floor(Number(cycleDay)) || 1));
  if (c === 1) return monthRange(month);
  const next = addMonths(month, 1);
  const pad = (n) => String(n).padStart(2, '0');
  return { from: `${month}-${pad(c)}`, to: addDays(`${next}-${pad(c)}`, -1) };
}

// The first day this person is paid for: the joining day, or a later "salary from" date set for them.
export const payStartOf = (user, profile) => {
  const joined = user.joiningDate || (user.createdAt ? new Date(user.createdAt).toISOString().slice(0, 10) : '0000-00-00');
  return profile?.salaryFrom && profile.salaryFrom > joined ? profile.salaryFrom : joined;
};

// Working days of a period: not a weekly off day and not a holiday.
export function workingDaysOf(period, settings) {
  const hol = new Set((settings.holidays || []).map((h) => h.date));
  const off = new Set(settings.weekendDays || []);
  return datesBetween(period.from, period.to).filter((d) => !hol.has(d) && !off.has(weekdayOfKey(d)));
}

/**
 * Salary of one person for one period.
 * Returns null when there is nothing to pay (they had not started yet, had already left, or the first part-period is skipped).
 * covered = dates where the person was present, late, or on approved leave.
 */
export function computePayroll({ user, profile, month, settings, covered, today }) {
  const rules = settings.payroll || {};
  const period = periodFor(month, rules.cycleDay);
  const working = workingDaysOf(period, settings);
  const start = payStartOf(user, profile);
  const person = { ...user, joiningDate: user.joiningDate || start }; // a person with no joining date on file counts as employed from the start
  const payable = (d) => d >= start && employedOn(person, d);

  const paidWorking = working.filter(payable);
  if (!paidWorking.length) return { skipped: 'not-employed', period };

  const startedInside = start > period.from && start <= period.to;
  const mode = FIRST_PERIOD_MODES.includes(rules.firstPeriod) ? rules.firstPeriod : 'prorate';
  if (startedInside && mode === 'skip') return { skipped: 'first-period', period };

  const notEmployed = working.filter((d) => !payable(d));
  // "full" pays a whole month to someone who joined mid-period, but days after an internship ended are never paid.
  const charged = startedInside && mode === 'full' ? notEmployed.filter((d) => d >= start) : notEmployed;

  const counted = paidWorking.filter((d) => d <= today);
  const absent = counted.filter((d) => !covered.has(d)).length;

  const allowTotal = (profile.allowances || []).reduce((s, a) => s + (Number(a.amount) || 0), 0);
  const perDay = working.length ? profile.base / working.length : 0;
  const perDayFull = working.length ? (profile.base + allowTotal) / working.length : 0;
  return {
    period,
    base: profile.base,
    allowances: (profile.allowances || []).map((a) => ({ label: a.label, amount: a.amount })),
    workingDays: working.length,
    paidDays: counted.length - absent,
    absentDays: absent,
    perDay: Math.round(perDay),
    absentDeduction: Math.round(perDay * absent),
    notEmployedDays: charged.length,
    notEmployedDeduction: Math.round(perDayFull * charged.length),
    firstPeriod: startedInside,
  };
}

// Totals of a payslip: gross, deductions and what is actually paid. Never below zero.
export const totals = (s) => {
  const allow = (s.allowances || []).reduce((a, x) => a + x.amount, 0);
  const plus = (s.items || []).filter((i) => i.amount > 0).reduce((a, x) => a + x.amount, 0);
  const minus = (s.items || []).filter((i) => i.amount < 0).reduce((a, x) => a - x.amount, 0);
  s.gross = s.base + allow + plus;
  s.deductions = (s.absentDeduction || 0) + (s.notEmployedDeduction || 0) + minus;
  s.net = Math.max(0, s.gross - s.deductions);
};
