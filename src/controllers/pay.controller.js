import { FeeAccount, Payment, SalaryProfile, Payslip } from '../models/pay.js';
import { audit } from '../utils/audit.js';
import { User, STAFF_ROLES } from '../models/User.js';
import { Attendance } from '../models/Attendance.js';
import { Leave } from '../models/Leave.js';
import { getSettings } from '../models/Setting.js';
import { nextSeq } from '../models/Counter.js';
import { HttpError, asyncHandler, escapeRegex } from '../utils/helpers.js';
import { notifyUsers } from '../utils/push.js';
import { DATE_RE, MONTH_RE, addDays, dateKey, datesBetween } from '../utils/time.js';
import { withLock } from '../utils/mutex.js';
import * as v from '../utils/validate.js';
import { FIRST_PERIOD_MODES, computePayroll, periodFor, totals } from '../utils/payrollCalc.js';

const sid = (v) => String(v?._id || v);
const money = (n) => Math.round(Number(n) || 0);
const METHODS = ['cash', 'bank', 'jazzcash', 'easypaisa', 'other'];

// ===================== fees =====================
function summarize(acc, payments, today = dateKey()) {
  const total = Math.max(0, (acc.admissionFee || 0) + acc.courseFee - (acc.discount || 0));
  const paid = payments.reduce((s, p) => s + p.amount, 0);
  const balance = Math.max(0, total - paid);
  const dueSoFar = acc.installments.filter((i) => i.dueDate <= today).reduce((s, i) => s + i.amount, 0);
  const overdue = Math.max(0, Math.min(balance, dueSoFar - paid));
  // the first installment not yet covered by what has been paid
  let run = 0;
  let next = null;
  for (const i of [...acc.installments].sort((a, b) => a.dueDate.localeCompare(b.dueDate))) {
    run += i.amount;
    if (run > paid) { next = { dueDate: i.dueDate, amount: Math.min(i.amount, run - paid), label: i.label }; break; }
  }
  const status = balance === 0 ? 'paid' : overdue > 0 ? 'overdue' : 'due';
  return { total, paid, balance, overdue, next: balance ? next : null, status };
}

export const feeList = asyncHandler(async (req, res) => {
  const f = { role: 'student', isActive: true };
  if (req.query.batch) f.batch = req.query.batch;
  if (req.query.q) f.$or = [{ name: new RegExp(escapeRegex(req.query.q), 'i') }, { code: new RegExp(escapeRegex(req.query.q), 'i') }];
  const students = await User.find(f).select('name code rollNo batch').populate('batch', 'name').sort({ name: 1 }).limit(500).lean();
  const ids = students.map((s) => s._id);
  const [accs, pays] = await Promise.all([FeeAccount.find({ student: { $in: ids } }).lean(), Payment.find({ student: { $in: ids } }).select('student amount').lean()]);
  const am = new Map(accs.map((a) => [sid(a.student), a]));
  const pm = new Map();
  pays.forEach((p) => pm.set(sid(p.student), [...(pm.get(sid(p.student)) || []), p]));
  let items = students.map((s) => {
    const a = am.get(sid(s._id));
    return { ...s, plan: a ? summarize(a, pm.get(sid(s._id)) || []) : null };
  });
  if (req.query.status === 'noplan') items = items.filter((i) => !i.plan);
  else if (req.query.status) items = items.filter((i) => i.plan?.status === req.query.status);
  res.json({ items });
});

async function ledger(studentId) {
  const [student, acc, payments] = await Promise.all([
    User.findById(studentId).select('name code rollNo batch email phone').populate('batch', 'name').lean(),
    FeeAccount.findOne({ student: studentId }).lean(),
    Payment.find({ student: studentId }).populate('receivedBy', 'name').sort({ date: -1, createdAt: -1 }).lean(),
  ]);
  if (!student) throw new HttpError(404, 'Student not found');
  return { student, account: acc || null, summary: acc ? summarize(acc, payments) : null, payments };
}

export const feeDetail = asyncHandler(async (req, res) => res.json(await ledger(req.params.studentId)));
export const myFees = asyncHandler(async (req, res) => res.json(await ledger(req.user._id)));

const MAX_MONEY = 100_000_000;
const amountOf = (x, label) => Math.round(v.number(x === undefined || x === '' ? 0 : x, label, { min: 0, max: MAX_MONEY }));
const sumPaid = async (studentId) => (await Payment.find({ student: studentId }).select('amount').lean()).reduce((a, p) => a + p.amount, 0);

// The running total of payments is kept on the fee account and moved with one atomic step, so two payments that arrive
// at the same moment cannot both pass the balance check. Accounts made before this was added get their total filled in first.
async function ensurePaidTotal(accId, studentId) {
  const acc = await FeeAccount.findById(accId).select('paidTotal').lean();
  if (acc && acc.paidTotal === undefined) {
    const total = await sumPaid(studentId);
    await FeeAccount.updateOne({ _id: accId, paidTotal: { $exists: false } }, { $set: { paidTotal: total } });
  }
}

export const setPlan = asyncHandler(async (req, res) => {
  const student = await User.findOne({ _id: req.params.studentId, role: 'student' });
  if (!student) throw new HttpError(404, 'Student not found');
  const b = v.object(req.body || {}, 'Request');
  const courseFee = amountOf(b.courseFee, 'Course fee');
  const admissionFee = amountOf(b.admissionFee, 'Admission fee');
  const discount = amountOf(b.discount, 'Discount');
  if (courseFee <= 0) throw new HttpError(400, 'Enter the course fee');
  if (discount > courseFee + admissionFee) throw new HttpError(400, 'Discount cannot be more than the fee');
  const installments = v.list(b.installments, 'Installments', { max: 60 }).map((i) => {
    v.object(i, 'Each installment');
    // due dates must be real days and within a sensible window (nobody is billed for the year 2099)
    return { label: v.text(i.label, 'Installment label', { max: 60 }), dueDate: v.date(i.dueDate, 'Installment due date', { pastDays: 365 * 5, futureDays: 365 * 6 }), amount: amountOf(i.amount, 'Installment amount') };
  });
  if (installments.some((i) => i.amount <= 0)) throw new HttpError(400, 'Every installment needs a due date and amount');
  const total = admissionFee + courseFee - discount;
  // The schedule includes the advance as its first row, so it always adds up to the full total.
  if (installments.length && installments.reduce((s, i) => s + i.amount, 0) !== total) throw new HttpError(400, `Installments must add up to the total fee (Rs ${total})`);
  const note = v.text(b.note, 'Note', { max: 500 });

  // Advance received at admission: only when the plan is first created. It is saved as a real payment with a receipt.
  const advIn = b.advance === undefined || b.advance === null ? {} : v.object(b.advance, 'Advance');
  const advance = amountOf(advIn.amount, 'Advance');
  const advDate = advIn.date ? v.date(advIn.date, 'Advance date', { pastDays: 365 * 3, futureDays: 0 }) : dateKey();
  if (advance > total) throw new HttpError(400, 'Advance cannot be more than the total fee');
  const method = METHODS.includes(advIn.method) ? advIn.method : 'cash';

  return withLock(`fees:${student._id}`, async () => {
    const existing = await FeeAccount.findOne({ student: student._id });
    if (existing) {
      await ensurePaidTotal(existing._id, student._id);
      const paid = await sumPaid(student._id);
      if (total < paid) throw new HttpError(409, `Rs ${paid} has already been received from this student, so the total fee cannot be less than that. Remove a payment first if it was a mistake.`);
    }
    // One atomic step decides who creates the plan, so saving it several times at once makes only one advance receipt.
    const r = await FeeAccount.findOneAndUpdate(
      { student: student._id },
      { $set: { courseFee, admissionFee, discount, installments, note }, $setOnInsert: { student: student._id, paidTotal: advance } },
      { upsert: true, new: true, setDefaultsOnInsert: true, includeResultMetadata: true }
    ).catch(async (e) => {
      if (e.code !== 11000) throw e;
      return FeeAccount.findOneAndUpdate({ student: student._id }, { $set: { courseFee, admissionFee, discount, installments, note } }, { new: true, includeResultMetadata: true });
    });
    const acc = r.value;
    const created = !r.lastErrorObject?.updatedExisting;
    let payment = null;
    if (created && advance > 0) {
      try {
        const n = await nextSeq('receipt');
        payment = await Payment.create({ receiptNo: `RCPT-${String(n).padStart(5, '0')}`, student: student._id, amount: advance, date: advDate, method, reference: v.text(advIn.reference, 'Reference', { max: 80 }), note: 'Advance', receivedBy: req.user._id });
      } catch (e) {
        await FeeAccount.updateOne({ _id: acc._id }, { $inc: { paidTotal: -advance } });
        throw e;
      }
    }
    await audit(req, 'fee.plan', { entity: 'FeeAccount', entityId: acc._id, summary: `Fee plan saved for ${student.name}: total Rs ${total}${payment ? `, advance Rs ${payment.amount}` : ''}`, details: { courseFee, admissionFee, discount, total, installments: installments.length, advance: payment ? payment.amount : 0 } });
    notifyUsers([student._id], { email: true, title: created ? 'Your fee plan is ready' : 'Your fee plan was updated', body: `Total Rs ${total}${payment ? ` · advance Rs ${payment.amount} received` : ''}`, tag: `plan-${student._id}`, urls: { student: '/learn/fees' } });
    return res.json({ account: acc, payment });
  });
});

export const addPayment = asyncHandler(async (req, res) => {
  const student = await User.findOne({ _id: req.params.studentId, role: 'student' });
  if (!student) throw new HttpError(404, 'Student not found');
  const b = v.object(req.body || {}, 'Request');
  const amount = Math.round(v.number(b.amount, 'Amount', { min: 1, max: MAX_MONEY }));
  const date = b.date ? v.date(b.date, 'Date', { pastDays: 365 * 3, futureDays: 0 }) : dateKey(); // a receipt cannot be dated in the future
  const method = METHODS.includes(b.method) ? b.method : 'cash';
  const reference = v.text(b.reference, 'Reference', { max: 80 });
  const note = v.text(b.note, 'Note', { max: 300 });

  const acc = await FeeAccount.findOne({ student: student._id });
  if (!acc) throw new HttpError(400, 'Set the fee plan for this student first');
  await ensurePaidTotal(acc._id, student._id);
  const total = (acc.admissionFee || 0) + acc.courseFee - (acc.discount || 0);
  // Adds the amount only if it still fits inside the fee: this single database step is what keeps two payments at once honest.
  const reserved = await FeeAccount.findOneAndUpdate(
    { _id: acc._id, $expr: { $lte: [{ $add: [{ $ifNull: ['$paidTotal', 0] }, amount] }, total] } },
    { $inc: { paidTotal: amount } },
    { new: true }
  );
  if (!reserved) {
    const fresh = await FeeAccount.findById(acc._id).select('paidTotal').lean();
    throw new HttpError(400, `Only Rs ${Math.max(0, total - (fresh?.paidTotal || 0))} is outstanding for this student`);
  }
  let p;
  try {
    const n = await nextSeq('receipt');
    p = await Payment.create({ receiptNo: `RCPT-${String(n).padStart(5, '0')}`, student: student._id, amount, date, method, reference, note, receivedBy: req.user._id });
  } catch (e) {
    await FeeAccount.updateOne({ _id: acc._id }, { $inc: { paidTotal: -amount } }); // the receipt was not made: give the amount back
    throw e;
  }
  await audit(req, 'payment.add', { entity: 'Payment', entityId: p._id, summary: `Rs ${amount} received from ${student.name} (${p.receiptNo})`, details: { student: student._id, amount, method, date, reference } });
  notifyUsers([student._id], { email: true, title: `Payment received: Rs ${amount}`, body: `Receipt ${p.receiptNo}. Thank you.`, tag: `pay-${p._id}`, urls: { student: '/learn/fees' } });
  res.status(201).json({ payment: p });
});

export const voidPayment = asyncHandler(async (req, res) => {
  const p = await Payment.findById(req.params.id);
  if (!p) throw new HttpError(404, 'Payment not found');
  await audit(req, 'payment.void', { entity: 'Payment', entityId: p._id, summary: `Payment ${p.receiptNo} of Rs ${p.amount} was removed`, details: { student: p.student, amount: p.amount, method: p.method, date: p.date, receiptNo: p.receiptNo } });
  const gone = await Payment.findOneAndDelete({ _id: p._id });
  if (gone) await FeeAccount.updateOne({ student: p.student, paidTotal: { $exists: true } }, { $inc: { paidTotal: -p.amount } });
  res.json({ message: 'Payment removed' });
});

export const receipt = asyncHandler(async (req, res) => {
  const p = await Payment.findById(req.params.id).populate('student', 'name code rollNo batch').populate('receivedBy', 'name').lean();
  if (!p) throw new HttpError(404, 'Receipt not found');
  if (req.user.role !== 'admin' && sid(p.student) !== sid(req.user._id)) throw new HttpError(403, 'Not allowed');
  await User.populate(p.student, { path: 'batch', select: 'name' });
  const acc = await FeeAccount.findOne({ student: p.student._id }).lean();
  const all = await Payment.find({ student: p.student._id }).select('amount').lean();
  res.json({ receipt: p, summary: acc ? summarize(acc, all) : null });
});

// ===================== salaries and payroll =====================
export const salaryList = asyncHandler(async (_req, res) => {
  const staff = await User.find({ role: { $in: STAFF_ROLES }, isActive: true }).select('name code role designation joiningDate').sort({ name: 1 }).lean();
  const profiles = await SalaryProfile.find({ user: { $in: staff.map((s) => s._id) } }).lean();
  const m = new Map(profiles.map((p) => [sid(p.user), p]));
  const settings = await getSettings();
  res.json({ items: staff.map((s) => ({ ...s, profile: m.get(sid(s._id)) || null })), rules: payrollRules(settings) });
});

const payrollRules = (settings) => ({ cycleDay: settings.payroll?.cycleDay || 1, firstPeriod: settings.payroll?.firstPeriod || 'prorate' });

export const getPayrollRules = asyncHandler(async (_req, res) => res.json({ rules: payrollRules(await getSettings()) }));

// How salary periods work: from which day of the month a period starts, and what someone who joins mid-period gets first.
export const setPayrollRules = asyncHandler(async (req, res) => {
  const b = v.object(req.body || {}, 'Request');
  const s = await getSettings();
  const before = payrollRules(s);
  const cycleDay = b.cycleDay === undefined ? before.cycleDay : v.number(b.cycleDay, 'Cycle day', { min: 1, max: 28, int: true });
  const firstPeriod = b.firstPeriod === undefined ? before.firstPeriod : b.firstPeriod;
  if (!FIRST_PERIOD_MODES.includes(firstPeriod)) throw new HttpError(400, 'First period must be prorate, full or skip');
  // Changing the cycle while there are payslips would make old and new periods overlap.
  if (cycleDay !== before.cycleDay && (await Payslip.exists({}))) {
    throw new HttpError(409, 'Payslips already exist, so the period start day can no longer be changed. (It is set once, at the start.)');
  }
  s.payroll = { cycleDay, firstPeriod };
  await s.save();
  await audit(req, 'payroll.rules', { entity: 'Setting', entityId: s._id, summary: `Payroll rules: period starts on day ${cycleDay}, first period ${firstPeriod}`, details: { before, after: { cycleDay, firstPeriod } } });
  res.json({ rules: payrollRules(s) });
});

export const setSalary = asyncHandler(async (req, res) => {
  const u = await User.findOne({ _id: req.params.userId, role: { $in: STAFF_ROLES } });
  if (!u) throw new HttpError(404, 'Employee not found');
  const b = v.object(req.body || {}, 'Request');
  const base = Math.round(v.number(b.base, 'Monthly salary', { min: 0, max: MAX_MONEY }));
  if (base <= 0) throw new HttpError(400, 'Enter the monthly salary');
  const allowances = v.list(b.allowances, 'Allowances', { max: 30 })
    .map((a) => { v.object(a, 'Each allowance'); return { label: v.text(a.label, 'Allowance label', { max: 60 }), amount: money(a.amount) }; })
    .filter((a) => a.label && a.amount > 0);
  const salaryFrom = b.salaryFrom ? v.date(b.salaryFrom, 'Salary start date', { pastDays: 365 * 10, futureDays: 365 * 2 }) : undefined;
  const before = await SalaryProfile.findOne({ user: u._id }).lean();
  const update = salaryFrom ? { $set: { base, allowances, salaryFrom } } : { $set: { base, allowances }, $unset: { salaryFrom: '' } };
  const p = await SalaryProfile.findOneAndUpdate({ user: u._id }, update, { upsert: true, new: true, setDefaultsOnInsert: true });
  await audit(req, 'salary.set', { entity: 'SalaryProfile', entityId: p._id, summary: `Salary of ${u.name} set to Rs ${base}${before ? ` (was Rs ${before.base})` : ''}`, details: { user: u._id, before: before ? { base: before.base, allowances: before.allowances, salaryFrom: before.salaryFrom } : null, after: { base, allowances, salaryFrom } } });
  res.json({ profile: p });
});

// Where a person was present, late or on approved leave inside the period.
// Which days are excused? Present / late / manual "leave" attendance and APPROVED leave requests. Days inside a still-pending
// request are put on hold (the admin has not decided yet), and days inside a rejected request are remembered so the payslip can say
// "leave rejected". Everything else that is missing is flagged for the admin, never deducted by itself.
async function coveredDays(user, period) {
  const [att, leaves] = await Promise.all([
    Attendance.find({ user: user._id, date: { $gte: period.from, $lte: period.to }, status: { $in: ['present', 'late', 'leave'] } }).select('date').lean(),
    Leave.find({ user: user._id, status: { $in: ['approved', 'pending', 'rejected'] }, fromDate: { $lte: period.to }, toDate: { $gte: period.from } }).lean(),
  ]);
  const covered = new Set(att.map((a) => a.date));
  const held = new Set();
  const rejected = new Set();
  leaves.forEach((l) => {
    // An approved half day or a few hours does not excuse a day with no attendance at all.
    if (l.status === 'approved' && ['half', 'hours'].includes(l.part)) return;
    const target = l.status === 'pending' ? held : l.status === 'rejected' ? rejected : covered; // no status (old data) counts as approved
    datesBetween(l.fromDate < period.from ? period.from : l.fromDate, l.toDate > period.to ? period.to : l.toDate).forEach((d) => target.add(d));
  });
  return { covered, held, rejected };
}

// Works out one person's slip. Returns { skipped } when nothing is due, or the numbers.
async function compute(user, profile, month, settings, deductDates = []) {
  const period = periodFor(month, settings.payroll?.cycleDay);
  const { covered, held, rejected } = await coveredDays(user, period);
  const out = computePayroll({ user, profile, month, settings, covered, held, rejected, deductDates, today: dateKey() });
  if (out.skipped) return out;
  return { ...out, periodFrom: out.period.from, periodTo: out.period.to };
}

// Exported so the money maths can be tested on its own.
export { summarize, compute, totals };

const checkMonth = (month, settings) => {
  if (!MONTH_RE.test(month)) throw new HttpError(400, 'Choose a real month (YYYY-MM)');
  if (month < '2020-01') throw new HttpError(400, 'That month is too far in the past');
  if (periodFor(month, settings.payroll?.cycleDay).from > dateKey()) throw new HttpError(400, 'You cannot run payroll for a future period');
};

export const generatePayroll = asyncHandler(async (req, res) => {
  const month = typeof req.body?.month === 'string' ? req.body.month : '';
  const settings = await getSettings();
  checkMonth(month, settings);
  return withLock(`payroll:${month}`, async () => {
    const profiles = await SalaryProfile.find().populate('user').lean();
    if (!profiles.length) throw new HttpError(400, 'Set salaries for employees first');
    let created = 0;
    let updated = 0;
    const skipped = [];
    for (const p of profiles) {
      if (!p.user || !p.user.isActive || !STAFF_ROLES.includes(p.user.role)) continue;
      const existing = await Payslip.findOne({ user: p.user._id, month });
      // days the admin already ticked stay ticked when a draft is refreshed
      const base = await compute(p.user, p, month, settings, existing?.deductDates || []);
      if (base.skipped) {
        // Nothing is due (not started yet, already left, or first part-period skipped). A draft made earlier by mistake is removed.
        if (existing?.status === 'draft') await existing.deleteOne();
        if (!existing || existing.status === 'draft') skipped.push({ name: p.user.name, reason: base.skipped });
        continue;
      }
      if (existing?.status === 'paid') continue;
      const slip = existing || new Payslip({ user: p.user._id, month, items: [] });
      Object.assign(slip, base);
      totals(slip);
      try {
        await slip.save();
      } catch (e) {
        if (e.code !== 11000) throw e;
        continue; // another request made it a moment ago
      }
      existing ? updated++ : created++;
    }
    await audit(req, 'payroll.generate', { entity: 'Payslip', summary: `Payroll for ${month}: ${created} created, ${updated} updated${skipped.length ? `, ${skipped.length} not due` : ''}`, details: { month, created, updated, skipped } });
    return res.json({ created, updated, skipped });
  });
});

export const payrollList = asyncHandler(async (req, res) => {
  const settings = await getSettings();
  const month = req.query.month || dateKey().slice(0, 7);
  if (!MONTH_RE.test(month)) throw new HttpError(400, 'Choose a real month (YYYY-MM)');
  const items = await Payslip.find({ month }).populate('user', 'name code role designation joiningDate').sort({ createdAt: 1 }).lean();
  const period = periodFor(month, settings.payroll?.cycleDay);
  res.json({ month, period, rules: payrollRules(settings), items, totalNet: items.reduce((s, i) => s + i.net, 0), paidNet: items.filter((i) => i.status === 'paid').reduce((s, i) => s + i.net, 0) });
});

export const updatePayslip = asyncHandler(async (req, res) => {
  const slip = await Payslip.findById(req.params.id);
  if (!slip) throw new HttpError(404, 'Payslip not found');
  if (slip.status === 'paid') throw new HttpError(409, 'This payslip is already paid and cannot be changed');
  const b = v.object(req.body || {}, 'Request');
  const items = v.list(b.items, 'Payslip lines', { max: 40 })
    .map((i) => { v.object(i, 'Each payslip line'); return { label: v.text(i.label, 'Line label', { max: 80 }), amount: Math.round(v.number(i.amount === '' || i.amount === undefined ? 0 : i.amount, 'Line amount', { min: -MAX_MONEY, max: MAX_MONEY })) }; })
    .filter((i) => i.label && i.amount !== 0);
  const note = b.note === undefined ? undefined : v.text(b.note, 'Note', { max: 300 }) ?? '';
  const before = { net: slip.net, items: slip.items.map((i) => ({ label: i.label, amount: i.amount })), deductDates: [...(slip.deductDates || [])] };
  slip.items = items;
  if (note !== undefined) slip.note = note;
  // The admin decides which flagged absent days cost money. Only days the system flagged on this payslip can be ticked.
  if (b.deductDates !== undefined) {
    const flagged = new Set((slip.absentDetails || []).map((d) => d.date));
    const picked = [...new Set(v.list(b.deductDates, 'Days to deduct', { max: 400 }).map((d) => String(d)))];
    const bad = picked.filter((d) => !flagged.has(d));
    if (bad.length) throw new HttpError(400, `These days are not flagged on this payslip: ${bad.slice(0, 3).join(', ')}`);
    slip.deductDates = picked.sort();
    slip.absentDeduction = slip.workingDays > 0 ? Math.round((slip.base / slip.workingDays) * picked.length) : 0;
  }
  totals(slip);
  await slip.save();
  await audit(req, 'payslip.edit', { entity: 'Payslip', entityId: slip._id, summary: `Payslip ${slip.month} edited: net Rs ${before.net} to Rs ${slip.net}`, details: { user: slip.user, before, after: { net: slip.net, items, deductDates: slip.deductDates } } });
  res.json({ payslip: slip });
});

export const payPayslip = asyncHandler(async (req, res) => {
  const method = METHODS.includes(req.body?.method) ? req.body.method : 'bank';
  // Only one request can move a slip from draft to paid.
  const slip = await Payslip.findOneAndUpdate({ _id: req.params.id, status: 'draft' }, { $set: { status: 'paid', paidAt: new Date(), method } }, { new: true });
  if (!slip) {
    if (!(await Payslip.exists({ _id: req.params.id }))) throw new HttpError(404, 'Payslip not found');
    throw new HttpError(409, 'Already paid');
  }
  await audit(req, 'payslip.pay', { entity: 'Payslip', entityId: slip._id, summary: `Payslip ${slip.month} marked paid: Rs ${slip.net} by ${slip.method}`, details: { user: slip.user, net: slip.net, method: slip.method } });
  notifyUsers([slip.user], { email: true, title: `Salary paid for ${slip.month}`, body: `Rs ${slip.net} by ${slip.method}`, tag: `slip-${slip._id}`, urls: { staff: '/payslips' } });
  res.json({ payslip: slip });
});

export const deletePayslip = asyncHandler(async (req, res) => {
  const slip = await Payslip.findById(req.params.id);
  if (!slip) throw new HttpError(404, 'Payslip not found');
  if (slip.status === 'paid') throw new HttpError(409, 'A paid payslip cannot be deleted');
  await audit(req, 'payslip.delete', { entity: 'Payslip', entityId: slip._id, summary: `Payslip ${slip.month} deleted (Rs ${slip.net})`, details: { user: slip.user, net: slip.net } });
  await Payslip.deleteOne({ _id: slip._id, status: 'draft' });
  res.json({ message: 'Deleted' });
});

export const myPayslips = asyncHandler(async (req, res) => {
  const items = await Payslip.find({ user: req.user._id, status: 'paid' }).sort({ month: -1 }).lean();
  res.json({ items });
});

export const payslip = asyncHandler(async (req, res) => {
  const slip = await Payslip.findById(req.params.id).populate('user', 'name code role designation department joiningDate').lean();
  if (!slip) throw new HttpError(404, 'Payslip not found');
  if (req.user.role !== 'admin' && (sid(slip.user) !== sid(req.user._id) || slip.status !== 'paid')) throw new HttpError(403, 'Not allowed');
  res.json({ payslip: slip });
});

// ===================== overview =====================
export const overview = asyncHandler(async (_req, res) => {
  const month = dateKey().slice(0, 7);
  const students = await User.find({ role: 'student', isActive: true }).select('_id').lean();
  const ids = students.map((s) => s._id);
  const [accs, pays, slips] = await Promise.all([FeeAccount.find({ student: { $in: ids } }).lean(), Payment.find({ student: { $in: ids } }).lean(), Payslip.find({ month }).lean()]);
  const pm = new Map();
  pays.forEach((p) => pm.set(sid(p.student), [...(pm.get(sid(p.student)) || []), p]));
  let outstanding = 0;
  let overdueCount = 0;
  let overdueAmount = 0;
  for (const a of accs) {
    const s = summarize(a, pm.get(sid(a.student)) || []);
    outstanding += s.balance;
    if (s.overdue > 0) { overdueCount++; overdueAmount += s.overdue; }
  }
  res.json({
    collectedThisMonth: pays.filter((p) => p.date.startsWith(month)).reduce((s, p) => s + p.amount, 0),
    outstanding, overdueCount, overdueAmount,
    withoutPlan: students.length - accs.length,
    payrollMonth: month, payrollNet: slips.reduce((s, p) => s + p.net, 0), payrollPaid: slips.filter((p) => p.status === 'paid').length, payrollTotal: slips.length,
  });
});
