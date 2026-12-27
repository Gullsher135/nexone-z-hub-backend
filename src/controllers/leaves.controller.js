import { Leave } from '../models/Leave.js';
import { getSettings } from '../models/Setting.js';
import { HttpError, asyncHandler } from '../utils/helpers.js';
import { addDays, dateKey, hhmmToMinutes, TIME_RE } from '../utils/time.js';
import { User, STAFF_ROLES } from '../models/User.js';
import { Attendance } from '../models/Attendance.js';
import { calcAttendance, isPartial } from '../utils/attendanceCalc.js';
import { notifyAdmins, notifyUsers } from '../utils/push.js';
import { audit } from '../utils/audit.js';
import { withLock } from '../utils/mutex.js';
import { quotaProblem } from '../utils/leaveBalance.js';
import * as v from '../utils/validate.js';

const TYPES = ['casual', 'sick', 'other'];
const span = (x) => (x.part === 'half' ? `${x.fromDate}, ${x.half} half` : x.part === 'hours' ? `${x.fromDate}, ${x.startTime} to ${x.endTime}` : x.fromDate === x.toDate ? x.fromDate : `${x.fromDate} to ${x.toDate}`);

function partOfDay(b, user, fromDate, toDate) {
  const part = b.part || 'full';
  if (part === 'full') return { part, fraction: 1 };
  if (!['half', 'hours'].includes(part)) throw new HttpError(400, 'Choose full day, half day or hours');
  if (fromDate !== toDate) throw new HttpError(400, 'Half-day and hourly leave are for one day only');
  if (part === 'half') {
    if (!['first', 'second'].includes(b.half)) throw new HttpError(400, 'Choose the first or second half');
    return { part, half: b.half, fraction: 0.5 };
  }
  const { startTime, endTime } = b;
  if (![startTime, endTime].every((t) => typeof t === 'string' && TIME_RE.test(t))) throw new HttpError(400, 'Choose the start and end time');
  const open = hhmmToMinutes(user.shift?.start || '09:00');
  const close = hhmmToMinutes(user.shift?.end || '18:00');
  const from = hhmmToMinutes(startTime);
  const to = hhmmToMinutes(endTime);
  if (from < open || to > close || to - from < 30 || to - from >= close - open) throw new HttpError(400, 'Hours must be inside your shift, at least 30 minutes and less than the whole day');
  return { part, startTime, endTime, fraction: Math.round(((to - from) / (close - open)) * 100) / 100 };
}

export const createLeave = asyncHandler(async (req, res) => {
  const b = v.object(req.body || {}, 'Request');
  const fromDate = v.date(b.fromDate, 'Start date', { pastDays: 120, futureDays: 365 * 2 });
  const toDate = v.date(b.toDate, 'End date', { pastDays: 120, futureDays: 365 * 2 });
  if (toDate < fromDate) throw new HttpError(400, 'End date cannot be before start date');
  if (toDate > addDays(fromDate, 60)) throw new HttpError(400, 'A leave request can cover at most 60 days');
  const reason = v.text(b.reason, 'Reason', { required: true, max: 500 });
  const type = b.type === undefined || b.type === '' ? 'casual' : b.type;
  if (!TYPES.includes(type)) throw new HttpError(400, 'Leave type must be casual, sick or other');

  const piece = partOfDay(b, req.user, fromDate, toDate);
  const boss = req.user.leaveManager && await User.findOne({ _id: req.user.leaveManager, isActive: true }).select('_id').lean();

  // The check and the save run one after another for the same person, so six requests at once make only one leave.
  return withLock(`leave:${req.user._id}`, async () => {
    const overlap = await Leave.exists({
      user: req.user._id,
      status: { $in: ['pending', 'approved'] },
      fromDate: { $lte: toDate },
      toDate: { $gte: fromDate },
    });
    if (overlap) throw new HttpError(409, 'You already have a leave request covering these dates');
    const settings = await getSettings();
    const problem = await quotaProblem(req.user._id, { type, fromDate, toDate, fraction: piece.fraction }, settings);
    if (problem) throw new HttpError(400, problem);

    const leave = await Leave.create({ user: req.user._id, type, fromDate, toDate, reason, ...piece, ...(boss ? { manager: boss._id, managerStatus: 'pending' } : {}) });
    if (boss) notifyUsers([boss._id], { email: true, title: `Leave request from ${req.user.name}`, body: `${span(leave)} · ${leave.type}`, tag: `leave-${leave._id}`, urls: { staff: '/time/leaves' } });
    else notifyAdmins({ email: true, title: `Leave request from ${req.user.name}`, body: `${span(leave)} · ${leave.type}`, tag: `leave-${leave._id}`, url: '/admin/leaves' });
    return res.status(201).json({ leave });
  });
});

export const myLeaves = asyncHandler(async (req, res) => {
  const items = await Leave.find({ user: req.user._id }).sort({ createdAt: -1 }).limit(100);
  res.json({ items });
});

export const cancelLeave = asyncHandler(async (req, res) => {
  const leave = await Leave.findOne({ _id: req.params.id, user: req.user._id });
  if (!leave) throw new HttpError(404, 'Leave request not found');
  if (leave.status !== 'pending') throw new HttpError(400, 'Only pending requests can be cancelled');
  await Leave.deleteOne({ _id: leave._id, status: 'pending' });
  res.json({ message: 'Cancelled' });
});

export const listLeaves = asyncHandler(async (req, res) => {
  const filter = {};
  if (req.query.status) filter.status = String(req.query.status);
  if (req.query.user) filter.user = String(req.query.user);
  const items = await Leave.find(filter)
    .sort({ status: 1, createdAt: -1 })
    .limit(300)
    .populate('user', 'name code role')
    .populate('reviewedBy', 'name')
    .populate('manager', 'name');
  res.json({ items });
});

export const reviewLeave = asyncHandler(async (req, res) => {
  const b = v.object(req.body || {}, 'Request');
  const { status } = b;
  if (!['approved', 'rejected'].includes(status)) throw new HttpError(400, 'Status must be approved or rejected');
  const reviewNote = v.text(b.reviewNote, 'Note', { max: 300 }) ?? '';
  const leave = await Leave.findById(req.params.id);
  if (!leave) throw new HttpError(404, 'Leave request not found');
  const was = leave.status;

  return withLock(`leave:${leave.user}`, async () => {
    if (status === 'approved') {
      if (leave.managerStatus === 'pending' && b.skipManager !== true) {
        const err = new HttpError(409, 'The leave manager has not answered yet.');
        err.code = 'MANAGER_PENDING';
        throw err;
      }
      // A leave bigger than what is left of the yearly quota needs the admin to say so on purpose (override).
      const problem = await quotaProblem(leave.user, leave, await getSettings(), { exceptLeave: leave._id });
      if (problem && b.override !== true) {
        const err = new HttpError(409, `${problem} The admin can still approve it on purpose.`);
        err.code = 'QUOTA_EXCEEDED';
        throw err;
      }
      if (problem) await audit(req, 'leave.override', { entity: 'Leave', entityId: leave._id, summary: `Leave approved beyond the yearly quota: ${problem}` });
    }
    leave.status = status;
    leave.reviewNote = reviewNote;
    leave.reviewedBy = req.user._id;
    leave.reviewedAt = new Date();
    await leave.save();
    if (isPartial(leave)) await recalcDay(leave);
    await audit(req, 'leave.review', { entity: 'Leave', entityId: leave._id, summary: `Leave ${leave.fromDate}${leave.toDate !== leave.fromDate ? ` to ${leave.toDate}` : ''} (${leave.type}) ${status}${was !== 'pending' ? ` (was ${was})` : ''}`, details: { user: leave.user, from: was, to: status, note: reviewNote } });
    notifyUsers([leave.user], { email: true, title: `Your leave was ${status}`, body: `${span(leave)}${leave.reviewNote ? ` · ${leave.reviewNote}` : ''}`, tag: `leave-${leave._id}`, urls: { staff: '/time/leaves' } });
    return res.json({ leave, today: dateKey() });
  });
});

// A half-day or hourly decision made after the person checked in: work out late and early minutes again.
async function recalcDay(leave) {
  const record = await Attendance.findOne({ user: leave.user, date: leave.fromDate });
  if (!record?.checkIn) return;
  const user = await User.findById(leave.user);
  if (!user) return;
  Object.assign(record, calcAttendance(user, record.checkIn, record.checkOut, leave.status === 'approved' ? leave : null));
  await record.save();
}

// ----- leave manager (first approval) -----
export const teamLeaves = asyncHandler(async (req, res) => {
  const items = await Leave.find({ manager: req.user._id }).sort({ createdAt: -1 }).limit(100).populate('user', 'name code');
  res.json({ items });
});

export const managerReview = asyncHandler(async (req, res) => {
  const b = v.object(req.body || {}, 'Request');
  if (!['approved', 'rejected'].includes(b.status)) throw new HttpError(400, 'Status must be approved or rejected');
  const note = v.text(b.note, 'Note', { max: 300 }) ?? '';
  const set = { managerStatus: b.status, managerNote: note };
  if (b.status === 'rejected') Object.assign(set, { status: 'rejected', reviewNote: note, reviewedBy: req.user._id, reviewedAt: new Date() });
  // One update with all the conditions, so a second click or a late answer changes nothing.
  const leave = await Leave.findOneAndUpdate({ _id: req.params.id, manager: req.user._id, status: 'pending', managerStatus: 'pending' }, set, { new: true }).populate('user', 'name');
  if (!leave) throw new HttpError(404, 'This request is not waiting for you');
  await audit(req, 'leave.manager', { entity: 'Leave', entityId: leave._id, summary: `Leave manager ${b.status} leave of ${leave.user?.name} (${span(leave)})` });
  if (b.status === 'approved') notifyAdmins({ email: true, title: `Leave request from ${leave.user?.name}`, body: `${span(leave)} · approved by ${req.user.name}`, tag: `leave-${leave._id}`, url: '/admin/leaves' });
  else notifyUsers([leave.user._id], { email: true, title: 'Your leave was rejected', body: `${span(leave)}${note ? ` · ${note}` : ''}`, tag: `leave-${leave._id}`, urls: { staff: '/time/leaves' } });
  res.json({ leave });
});

export const managerList = asyncHandler(async (_req, res) => {
  const staff = await User.find({ role: { $in: STAFF_ROLES }, isActive: true }).select('name code role leaveManager').sort({ name: 1 }).lean();
  res.json({ staff });
});

export const setManager = asyncHandler(async (req, res) => {
  const user = await User.findOne({ _id: req.params.userId, role: { $in: STAFF_ROLES } });
  if (!user) throw new HttpError(404, 'Employee or intern not found');
  const id = req.body?.manager || null;
  const boss = id && await User.findOne({ _id: String(id), role: 'employee', isActive: true }).select('name').lean();
  if (id && (!boss || String(boss._id) === String(user._id))) throw new HttpError(400, 'Choose another active employee as leave manager');
  await User.updateOne({ _id: user._id }, boss ? { leaveManager: boss._id } : { $unset: { leaveManager: '' } });
  // Requests still waiting for the old manager move to the new one, or go straight to the admin.
  await Leave.updateMany({ user: user._id, status: 'pending', managerStatus: 'pending' }, boss ? { manager: boss._id } : { $unset: { manager: '', managerStatus: '' } });
  await audit(req, 'leave.manager.set', { entity: 'User', entityId: user._id, summary: `Leave manager of ${user.name}: ${boss?.name || 'none'}` });
  res.json({ manager: boss?._id || null });
});
