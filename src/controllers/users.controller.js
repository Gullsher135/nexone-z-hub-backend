import { notifyUsers } from '../utils/push.js';
import { audit } from '../utils/audit.js';
import { User, ROLES } from '../models/User.js';
import { Batch } from '../models/Batch.js';
import { Attendance } from '../models/Attendance.js';
import { StudentAttendance } from '../models/StudentAttendance.js';
import { Leave } from '../models/Leave.js';
import { Enrollment, Submission, QuizAttempt, Course, PresentationEntry } from '../models/lms.js';
import { deleteStoredFiles } from '../utils/fileStore.js';
import { FeeAccount, Payment, SalaryProfile, Payslip } from '../models/pay.js';
import { Task } from '../models/crew.js';
import { detachUser } from './flow.controller.js';
import { Letter } from '../models/docs.js';
import { Competition } from '../models/Competition.js';
import { Notification } from '../models/Notification.js';
import { PushSubscription } from '../models/PushSubscription.js';
import { DeviceToken } from '../models/DeviceToken.js';
import { Notice } from '../models/crew.js';
import { Assignment, Quiz } from '../models/lms.js';
import { HttpError, asyncHandler, escapeRegex, pick } from '../utils/helpers.js';
import { env } from '../config/env.js';
import { cleanPassword } from '../utils/passwords.js';
import * as v from '../utils/validate.js';
import { DATE_RE, TIME_RE, dateKey } from '../utils/time.js';

const EDITABLE = [
  'name', 'email', 'contactEmail', 'internManager', 'phone', 'cnic', 'designation', 'department', 'joiningDate', 'shift',
  'internship', 'batch', 'rollNo', 'admissionDate', 'guardianName', 'guardianPhone',
];

const isStaffLogin = (role) => role !== 'student';

// Every editable field is checked for its type before it reaches the database.
const TEXT_LIMITS = { name: 120, phone: 30, cnic: 30, designation: 80, department: 80, rollNo: 40, guardianName: 120, guardianPhone: 30 };
function checkFields(d) {
  for (const [k, max] of Object.entries(TEXT_LIMITS)) {
    if (d[k] === undefined) continue;
    d[k] = v.text(d[k], k, { max }) ?? '';
  }
  if (d.email !== undefined) d.email = d.email === '' || d.email === null ? undefined : v.email(d.email);
  if (d.contactEmail !== undefined) d.contactEmail = d.contactEmail === '' || d.contactEmail === null ? undefined : v.email(d.contactEmail, 'Contact email');
  for (const k of ['joiningDate', 'admissionDate']) {
    if (d[k] === undefined) continue;
    d[k] = v.date(d[k], k === 'joiningDate' ? 'Joining date' : 'Admission date', { required: false, pastDays: 365 * 60, futureDays: 365 * 2 }) || undefined;
  }
  if (d.shift !== undefined) {
    v.object(d.shift, 'Shift');
    const sh = {};
    for (const k of ['start', 'end']) {
      if (d.shift[k] === undefined) continue;
      if (typeof d.shift[k] !== 'string' || !TIME_RE.test(d.shift[k])) throw new HttpError(400, 'Shift times must be HH:mm');
      sh[k] = d.shift[k];
    }
    if (d.shift.graceMinutes !== undefined) sh.graceMinutes = v.number(d.shift.graceMinutes, 'Grace minutes', { min: 0, max: 120, int: true });
    d.shift = sh;
  }
  if (d.internship !== undefined && d.internship !== null) {
    v.object(d.internship, 'Internship');
    const i = d.internship;
    d.internship = {
      startDate: v.date(i.startDate, 'Internship start', { required: false, pastDays: 365 * 10, futureDays: 365 * 5 }),
      endDate: v.date(i.endDate, 'Internship end', { required: false, pastDays: 365 * 10, futureDays: 365 * 5 }),
      mentor: v.text(i.mentor, 'Mentor', { max: 120 }),
    };
    if (d.internship.startDate && d.internship.endDate && d.internship.endDate < d.internship.startDate) throw new HttpError(400, 'Internship end cannot be before its start');
  }
  if (d.internManager !== undefined) d.internManager = d.internManager === true;
  return d;
}

// App-level guard in addition to the unique index, so the message is clear everywhere.
async function assertEmailFree(email, excludeId) {
  if (!email) return;
  const clash = await User.findOne({ email: String(email).toLowerCase().trim() }).select('_id');
  if (clash && String(clash._id) !== String(excludeId)) {
    throw new HttpError(409, 'A record with this email already exists');
  }
}

export const listUsers = asyncHandler(async (req, res) => {
  const { role, isActive, batch, q } = req.query;
  const page = Math.max(1, Number(req.query.page) || 1);
  const limit = Math.min(500, Math.max(1, Number(req.query.limit) || 50));

  const filter = {};
  if (role) filter.role = { $in: String(role).split(',') };
  if (isActive === 'true' || isActive === 'false') filter.isActive = isActive === 'true';
  if (batch) filter.batch = batch;
  if (q) {
    const rx = new RegExp(escapeRegex(q), 'i');
    filter.$or = [{ name: rx }, { email: rx }, { phone: rx }, { code: rx }, { rollNo: rx }];
  }

  const [items, total] = await Promise.all([
    User.find(filter)
      .populate('batch', 'name course')
      .sort({ createdAt: -1 })
      .skip((page - 1) * limit)
      .limit(limit),
    User.countDocuments(filter),
  ]);
  res.json({ items, total, page, pages: Math.ceil(total / limit) || 1 });
});

export const getUser = asyncHandler(async (req, res) => {
  const user = await User.findById(req.params.id).populate('batch', 'name course');
  if (!user) throw new HttpError(404, 'User not found');
  res.json({ user });
});

export const createUser = asyncHandler(async (req, res) => {
  const { role } = req.body || {};
  if (!ROLES.includes(role)) throw new HttpError(400, 'Role must be admin, employee, intern, student or teacher');
  if (!req.body.name) throw new HttpError(400, 'Name is required');

  if (typeof req.body.name !== 'string') throw new HttpError(400, 'Name must be text');
  const data = checkFields(pick(req.body, EDITABLE));
  data.role = role;
  await assertEmailFree(data.email);

  // Email is optional: when it is left empty the model creates <ID>@nexonez.com. Password defaults to nz123.
  if (req.body.password) {
    const pw = cleanPassword(req.body.password);
    if (pw.error) throw new HttpError(400, pw.error);
    data.password = pw.value;
    data.mustChangePassword = false;
  }
  if (isStaffLogin(role)) {
    if (!data.joiningDate) data.joiningDate = dateKey();
  } else if (data.batch) {
    const b = await Batch.findById(data.batch);
    if (!b) throw new HttpError(400, 'Batch not found');
  }
  const tempPassword = req.body.password || env.defaultPassword;
  if (role !== 'intern') delete data.internship;

  const user = await User.create(data);
  res.status(201).json({ user, tempPassword });
});

export const updateUser = asyncHandler(async (req, res) => {
  const user = await User.findById(req.params.id);
  if (!user) throw new HttpError(404, 'User not found');

  const isSelf = String(user._id) === String(req.user._id);
  if (isSelf && (req.body.isActive === false || (req.body.role && req.body.role !== user.role))) {
    throw new HttpError(400, 'You cannot deactivate or change the role of your own account');
  }

  const changes = checkFields(pick(req.body, EDITABLE));
  await assertEmailFree(changes.email, user._id);
  if (req.body.name !== undefined && !changes.name) throw new HttpError(400, 'Name is required');
  const wasManagerBefore = user.internManager === true;
  // What the person was before this edit, so the audit log can show the real change.
  const wasRole = user.role;
  const wasActive = user.isActive;
  if (changes.shift) changes.shift = { ...(user.shift?.toObject?.() || {}), ...changes.shift };
  Object.assign(user, changes);
  if (typeof req.body.isActive === 'boolean') user.isActive = req.body.isActive;
  if (req.body.role && ROLES.includes(req.body.role) && !isSelf) user.role = req.body.role;
  if (user.role !== 'intern') user.internship = undefined;
  if (user.role !== 'student') user.batch = undefined;

  const wasManager = wasManagerBefore;
  await user.save();
  if (user.internManager !== wasManager) {
    await audit(req, 'user.internManager', { entity: 'User', entityId: user._id, summary: `${user.name}: intern manager ${user.internManager ? 'on' : 'off'}` });
    if (user.internManager) notifyUsers([user._id], { email: true, title: 'You can now manage interns', body: 'Open NexoneZ Flow to make projects for interns and assign them cards.', tag: 'intern-manager', urls: { staff: '/flow/interns' } });
  }
  if (wasRole !== user.role || wasActive !== user.isActive) await audit(req, 'user.access', { entity: 'User', entityId: user._id, summary: `${user.name}: ${wasRole !== user.role ? `role ${wasRole} to ${user.role}` : ''}${wasActive !== user.isActive ? ` account ${user.isActive ? 'activated' : 'deactivated'}` : ''}`.trim(), details: { role: [wasRole, user.role], isActive: [wasActive, user.isActive] } });
  await user.populate('batch', 'name course');
  res.json({ user });
});

export const setActive = (isActive) =>
  asyncHandler(async (req, res) => {
    const user = await User.findById(req.params.id);
    if (!user) throw new HttpError(404, 'User not found');
    if (!isActive && String(user._id) === String(req.user._id)) {
      throw new HttpError(400, 'You cannot deactivate your own account');
    }
    const was = user.isActive;
    user.isActive = isActive;
    await user.save();
    if (was !== isActive) await audit(req, 'user.access', { entity: 'User', entityId: user._id, summary: `${user.name}: account ${isActive ? 'activated' : 'deactivated'}`, details: { isActive: [was, isActive] } });
    res.json({ user });
  });

export const resetPassword = asyncHandler(async (req, res) => {
  const user = await User.findById(req.params.id);
  if (!user) throw new HttpError(404, 'User not found');
  if (!isStaffLogin(user.role) && !user.email) {
    throw new HttpError(400, 'Add the student\'s email first, then you can give them a login');
  }

  // Same starting password every new login gets (nz123 unless DEFAULT_PASSWORD is set): easy to hand out, and the person must change it on first login.
  let tempPassword = env.defaultPassword;
  if (req.body?.password !== undefined && req.body?.password !== null && req.body?.password !== '') {
    const pw = cleanPassword(req.body.password);
    if (pw.error) throw new HttpError(400, pw.error);
    tempPassword = pw.value;
  }
  user.password = tempPassword;
  user.mustChangePassword = true;
  await user.save();
  await audit(req, 'user.password-reset', { entity: 'User', entityId: user._id, summary: `Password reset for ${user.name}` });
  res.json({ tempPassword });
});

export const deleteUser = asyncHandler(async (req, res) => {
  const user = await User.findById(req.params.id);
  if (!user) throw new HttpError(404, 'User not found');
  if (String(user._id) === String(req.user._id)) {
    throw new HttpError(400, 'You cannot delete your own account');
  }
  const [a, s, l, pm, ps, lt] = await Promise.all([
    Attendance.exists({ user: user._id }),
    StudentAttendance.exists({ student: user._id }),
    Leave.exists({ user: user._id }),
    Payment.exists({ student: user._id }),
    Payslip.exists({ user: user._id, status: 'paid' }),
    Letter.exists({ user: user._id }),
  ]);
  const hasHistory = a || s || l || pm || ps || lt;
  if (hasHistory && req.query.force !== 'true') {
    throw new HttpError(409, 'This person has attendance, payment or letter history. Deactivate instead of deleting, or delete permanently together with all their records.');
  }
  if (hasHistory) {
    // Permanent delete: remove their records first so nothing is left pointing at a missing person.
    await Promise.all([
      Attendance.deleteMany({ user: user._id }),
      StudentAttendance.deleteMany({ student: user._id }),
      Leave.deleteMany({ user: user._id }),
    ]);
  }
  await Promise.all([
    Enrollment.deleteMany({ student: user._id }),
    Submission.deleteMany({ student: user._id }),
    QuizAttempt.deleteMany({ student: user._id }),
    PresentationEntry.deleteMany({ student: user._id }),
    deleteStoredFiles({ owner: user._id, kind: 'submission' }),
    FeeAccount.deleteMany({ student: user._id }),
    Payment.deleteMany({ student: user._id }),
    SalaryProfile.deleteMany({ user: user._id }),
    Payslip.deleteMany({ user: user._id }),
    Task.deleteMany({ assignee: user._id }),
    detachUser(user._id),
    Letter.deleteMany({ user: user._id }),
    Course.updateMany({ instructors: user._id }, { $pull: { instructors: user._id } }),
    // nothing may be left pointing at a person who no longer exists
    Competition.updateMany({ 'participants.student': user._id }, { $pull: { participants: { student: user._id } } }),
    Competition.updateMany({ createdBy: user._id }, { $unset: { createdBy: '' } }),
    Notification.deleteMany({ user: user._id }),
    PushSubscription.deleteMany({ user: user._id }),
    DeviceToken.deleteMany({ user: user._id }),
    Notice.updateMany({ readBy: user._id }, { $pull: { readBy: user._id } }),
    Assignment.updateMany({ students: user._id }, { $pull: { students: user._id } }),
    Quiz.updateMany({ students: user._id }, { $pull: { students: user._id } }),
  ]);
  await audit(req, 'user.delete', { entity: 'User', entityId: user._id, summary: `Permanently deleted ${user.role} ${user.name} (${user.code || user.email || user._id}) and all their records`, details: { role: user.role, code: user.code, force: req.query.force === 'true' } });
  await user.deleteOne();
  res.json({ message: 'Deleted' });
});

// Bulk import of students: { batch, students: [{ name, phone, rollNo, email }] }
export const importStudents = asyncHandler(async (req, res) => {
  const { batch, students } = req.body || {};
  if (!Array.isArray(students) || !students.length) throw new HttpError(400, 'No students provided');
  if (students.length > 500) throw new HttpError(400, 'Maximum 500 students per import');
  const b = await Batch.findById(batch);
  if (!b) throw new HttpError(400, 'Batch not found');

  const created = [];
  const errors = [];
  for (let i = 0; i < students.length; i++) {
    const row = students[i];
    if (!row?.name?.trim()) {
      errors.push({ row: i + 1, message: 'Name is missing' });
      continue;
    }
    try {
      await assertEmailFree(row.email || undefined);
      const u = await User.create({
        role: 'student',
        batch: b._id,
        name: row.name,
        phone: row.phone || undefined,
        rollNo: row.rollNo ? String(row.rollNo) : undefined,
        email: row.email || undefined,
        admissionDate: new Date().toISOString().slice(0, 10),
      });
      created.push(u._id);
    } catch (e) {
      errors.push({ row: i + 1, name: row.name, message: e.message });
    }
  }
  res.status(201).json({ created: created.length, errors });
});
