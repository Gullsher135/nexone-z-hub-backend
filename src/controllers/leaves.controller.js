import { Leave } from '../models/Leave.js';
import { getSettings } from '../models/Setting.js';
import { HttpError, asyncHandler } from '../utils/helpers.js';
import { addDays, dateKey } from '../utils/time.js';
import { notifyAdmins, notifyUsers } from '../utils/push.js';
import { audit } from '../utils/audit.js';
import { withLock } from '../utils/mutex.js';
import { quotaProblem } from '../utils/leaveBalance.js';
import * as v from '../utils/validate.js';

const TYPES = ['casual', 'sick', 'other'];

export const createLeave = asyncHandler(async (req, res) => {
  const b = v.object(req.body || {}, 'Request');
  const fromDate = v.date(b.fromDate, 'Start date', { pastDays: 120, futureDays: 365 * 2 });
  const toDate = v.date(b.toDate, 'End date', { pastDays: 120, futureDays: 365 * 2 });
  if (toDate < fromDate) throw new HttpError(400, 'End date cannot be before start date');
  if (toDate > addDays(fromDate, 60)) throw new HttpError(400, 'A leave request can cover at most 60 days');
  const reason = v.text(b.reason, 'Reason', { required: true, max: 500 });
  const type = b.type === undefined || b.type === '' ? 'casual' : b.type;
  if (!TYPES.includes(type)) throw new HttpError(400, 'Leave type must be casual, sick or other');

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
    const problem = await quotaProblem(req.user._id, { type, fromDate, toDate }, settings);
    if (problem) throw new HttpError(400, problem);

    const leave = await Leave.create({ user: req.user._id, type, fromDate, toDate, reason });
    notifyAdmins({ email: true, title: `Leave request from ${req.user.name}`, body: `${fromDate === toDate ? fromDate : `${fromDate} to ${toDate}`} · ${leave.type}`, tag: `leave-${leave._id}`, url: '/admin/leaves' });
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
    .populate('reviewedBy', 'name');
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
    await audit(req, 'leave.review', { entity: 'Leave', entityId: leave._id, summary: `Leave ${leave.fromDate}${leave.toDate !== leave.fromDate ? ` to ${leave.toDate}` : ''} (${leave.type}) ${status}${was !== 'pending' ? ` (was ${was})` : ''}`, details: { user: leave.user, from: was, to: status, note: reviewNote } });
    notifyUsers([leave.user], { email: true, title: `Your leave was ${status}`, body: `${leave.fromDate === leave.toDate ? leave.fromDate : `${leave.fromDate} to ${leave.toDate}`}${leave.reviewNote ? ` · ${leave.reviewNote}` : ''}`, tag: `leave-${leave._id}`, urls: { staff: '/time/leaves' } });
    return res.json({ leave, today: dateKey() });
  });
});
