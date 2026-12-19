import test from 'node:test';
import assert from 'node:assert/strict';
import { computePayroll, periodFor, totals } from '../src/utils/payrollCalc.js';
import { isRealDate, isRealMonth, DATE_RE, MONTH_RE } from '../src/utils/time.js';
import { parseQuestions } from '../src/controllers/aiQuiz.controller.js';

const settings = (payroll = {}) => ({ holidays: [], weekendDays: [0], payroll });
const profile = { base: 50000, allowances: [] };
const everyDay = (from, to) => { const s = new Set(); for (let d = new Date(`${from}T00:00:00Z`); d <= new Date(`${to}T00:00:00Z`); d.setUTCDate(d.getUTCDate() + 1)) s.add(d.toISOString().slice(0, 10)); return s; };

test('period: calendar month and a custom start day', () => {
  assert.deepEqual(periodFor('2026-11', 1), { from: '2026-11-01', to: '2026-11-30' });
  assert.deepEqual(periodFor('2026-12', 5), { from: '2026-12-05', to: '2027-01-04' });
  assert.deepEqual(periodFor('2026-01', 28), { from: '2026-01-28', to: '2026-02-27' });
});

test('joined 16 Nov and worked every day: about half of 50,000', () => {
  const r = computePayroll({ user: { role: 'employee', joiningDate: '2026-11-16' }, profile, month: '2026-11', settings: settings(), covered: everyDay('2026-11-16', '2026-11-30'), today: '2026-12-01' });
  const slip = { ...r, items: [] }; totals(slip);
  assert.equal(r.workingDays, 25);
  assert.equal(slip.net, 26000);
  assert.equal(r.firstPeriod, true);
});

test('the next month after joining is a full salary', () => {
  const r = computePayroll({ user: { role: 'employee', joiningDate: '2026-11-16' }, profile, month: '2026-12', settings: settings(), covered: everyDay('2026-12-01', '2026-12-31'), today: '2027-01-01' });
  const slip = { ...r, items: [] }; totals(slip);
  assert.equal(slip.net, 50000);
  assert.equal(r.firstPeriod, false);
});

test('first period "full" pays the whole month, "skip" pays nothing for the part month', () => {
  const user = { role: 'employee', joiningDate: '2026-11-16' };
  const covered = everyDay('2026-11-16', '2026-11-30');
  const full = computePayroll({ user, profile, month: '2026-11', settings: settings({ firstPeriod: 'full' }), covered, today: '2026-12-01' });
  const slip = { ...full, items: [] }; totals(slip);
  assert.equal(slip.net, 50000);
  assert.equal(computePayroll({ user, profile, month: '2026-11', settings: settings({ firstPeriod: 'skip' }), covered, today: '2026-12-01' }).skipped, 'first-period');
});

test('no slip before the person joined or after the internship ended', () => {
  assert.equal(computePayroll({ user: { role: 'employee', joiningDate: '2026-12-10' }, profile, month: '2026-11', settings: settings(), covered: new Set(), today: '2026-12-19' }).skipped, 'not-employed');
  assert.equal(computePayroll({ user: { role: 'employee', joiningDate: '2026-11-16' }, profile, month: '2026-01', settings: settings(), covered: new Set(), today: '2026-12-19' }).skipped, 'not-employed');
  const intern = { role: 'intern', joiningDate: '2026-01-01', internship: { startDate: '2026-01-01', endDate: '2026-11-13' } };
  const r = computePayroll({ user: intern, profile: { base: 16000, allowances: [] }, month: '2026-11', settings: settings(), covered: everyDay('2026-11-01', '2026-11-13'), today: '2026-12-19' });
  assert.equal(r.absentDays, 0, 'days after the internship are not absences');
  assert.ok(r.notEmployedDays > 0);
  assert.equal(computePayroll({ user: intern, profile, month: '2026-12', settings: settings(), covered: new Set(), today: '2026-12-19' }).skipped, 'not-employed');
});

test('a salary start date later than joining is respected', () => {
  const r = computePayroll({ user: { role: 'employee', joiningDate: '2026-11-01' }, profile: { ...profile, salaryFrom: '2026-12-01' }, month: '2026-11', settings: settings(), covered: new Set(), today: '2026-12-19' });
  assert.equal(r.skipped, 'not-employed');
});

test('real dates and months only', () => {
  assert.equal(isRealDate('2026-02-31'), false);
  assert.equal(isRealDate('2026-13-45'), false);
  assert.equal(isRealDate('2028-02-29'), true);
  assert.equal(isRealDate('2026-02-29'), false);
  assert.equal(isRealMonth('2025-13'), false);
  assert.equal(DATE_RE.test('2026-02-31'), false);
  assert.equal(MONTH_RE.test('2026-11'), true);
});

test('AI quiz reply: only complete, sensible questions are kept', () => {
  const raw = JSON.stringify([
    { type: 'mcq', text: 'Q1', options: ['a', 'b', 'c', 'd'], correctIndex: 2, explanation: 'because' },
    { type: 'mcq', text: 'Bad index', options: ['a', 'b'], correctIndex: 5 },
    { type: 'mcq', text: 'Same options', options: ['a', 'A'], correctIndex: 0 },
    { type: 'tf', text: 'Sky is blue', correctIndex: 0 },
    { type: 'tf', text: 'Bad tf', correctIndex: 3 },
    { text: '', options: ['a', 'b'], correctIndex: 0 },
  ]);
  const q = parseQuestions(`Here you go:\n${raw}`, 10);
  assert.equal(q.length, 2);
  assert.equal(q[0].correctIndex, 2);
  assert.deepEqual(q[1].options, ['True', 'False']);
  assert.deepEqual(parseQuestions('not json', 5), []);
  assert.equal(parseQuestions(raw, 1).length, 1);
});
