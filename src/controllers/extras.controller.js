// Doubt box, student watch list, feedback templates, daily updates and skill suggestions. No AI needed.
import mongoose from 'mongoose';
import { User } from '../models/User.js';
import { Course, Enrollment, QuizAttempt } from '../models/lms.js';
import { StudentAttendance } from '../models/StudentAttendance.js';
import { ai, Plan } from './smart.controller.js';
import { notifyUsers } from '../utils/push.js';
import { addDays, dateKey } from '../utils/time.js';
import { HttpError, asyncHandler } from '../utils/helpers.js';

const { Schema } = mongoose;
const by = { type: Schema.Types.ObjectId, ref: 'User' };
const Doubt = mongoose.model('Doubt', new Schema({ by, text: String, answers: [{ by, text: String, ai: Boolean }] }, { timestamps: true }));
const Templates = mongoose.model('FeedbackTemplate', new Schema({ user: { ...by, unique: true }, items: [String] }));
const Daily = mongoose.model('DailyUpdate', new Schema({ user: by, date: String, done: String, blocked: String }).index({ user: 1, date: 1 }, { unique: true }));
const clean = (v, n) => String(v || '').trim().slice(0, n);
const need = (v, n) => { const t = clean(v, n); if (!t) throw new HttpError(400, 'Write something first.'); return t; };
const find = async (id) => { const d = mongoose.isValidObjectId(id) && await Doubt.findById(id); if (!d) throw new HttpError(404, 'Question not found'); return d; };

export const listDoubts = asyncHandler(async (req, res) => {
  const rows = await Doubt.find().sort('-createdAt').limit(50).populate('by answers.by', 'name role').lean();
  res.json({ doubts: rows.map((d) => ({ ...d, canDelete: req.user.role === 'admin' || String(d.by?._id) === String(req.user._id) })) });
});
export const addDoubt = asyncHandler(async (req, res) => { const d = await Doubt.create({ by: req.user._id, text: need(req.body.text, 1000) });
  res.json({ ok: true });
  // The hint is written after replying, so posting never waits for (or fails with) the AI.
  ai(req, `Give a short hint, not a full solution, in the user's language. Plain text.\n\n${d.text}`)
    .then((text) => Doubt.updateOne({ _id: d._id }, { $push: { answers: { text, ai: true } } }))
    .catch((e) => console.error('doubt hint skipped:', e.message)); });
export const answerDoubt = asyncHandler(async (req, res) => {
  const d = await find(req.params.id);
  d.answers.push({ by: req.user._id, text: need(req.body.text, 2000) });
  await d.save();
  if (String(d.by) !== String(req.user._id)) await notifyUsers([d.by], { title: 'Your question has a new answer', body: d.text.slice(0, 100), tag: 'doubt' });
  res.json({ ok: true });
});
export const removeDoubt = asyncHandler(async (req, res) => {
  const d = await find(req.params.id);
  if (req.user.role !== 'admin' && String(d.by) !== String(req.user._id)) throw new HttpError(403, 'Not allowed');
  await d.deleteOne();
  res.json({ ok: true });
});

export const templates = asyncHandler(async (req, res) => res.json({ items: (await Templates.findOne({ user: req.user._id }).lean())?.items || [] }));
export const saveTemplates = asyncHandler(async (req, res) => {
  const items = (Array.isArray(req.body.items) ? req.body.items : []).map((t) => clean(t, 500)).filter(Boolean).slice(0, 30);
  await Templates.updateOne({ user: req.user._id }, { items }, { upsert: true });
  res.json({ ok: true });
});

// Last 30 days per student, plus practice sessions in the last 7. Teachers see only their own courses.
export const watch = asyncHandler(async (req, res) => {
  const match = { role: 'student', isActive: true };
  if (req.user.role !== 'admin') {
    const courses = await Course.find({ instructors: req.user._id }).distinct('_id');
    match._id = { $in: await Enrollment.find({ course: { $in: courses } }).distinct('student') };
  }
  const students = await User.find(match).select('name').lean();
  const ids = students.map((s) => s._id);
  const since = addDays(dateKey(), -30);
  const [marks, quizzes, plans] = await Promise.all([
    StudentAttendance.find({ student: { $in: ids }, date: { $gt: since }, status: { $ne: 'leave' } }).select('student status').lean(),
    QuizAttempt.find({ student: { $in: ids }, status: 'graded', submittedAt: { $gt: new Date(Date.now() - 30 * 864e5) } }).select('student score maxScore').lean(),
    Plan.find({ user: { $in: ids } }).select('user steps').lean(),
  ]);
  const pct = (a, b) => (b ? Math.round((a / b) * 100) : null);
  const rows = students.map((s) => {
    const mine = (list) => list.filter((x) => String(x.student) === String(s._id));
    const m = mine(marks);
    const q = mine(quizzes);
    const plan = plans.find((p) => String(p.user) === String(s._id));
    const attendance = pct(m.filter((x) => x.status !== 'absent').length, m.length);
    const quiz = pct(q.reduce((n, x) => n + x.score, 0), q.reduce((n, x) => n + x.maxScore, 0));
    const practice = plan ? plan.steps.filter((x) => x.doneAt > addDays(dateKey(), -7)).length : null;
    const risk = (attendance !== null && attendance < 75) || (quiz !== null && quiz < 60) || practice === 0;
    return { _id: s._id, name: s.name, attendance, quiz, practice, risk };
  });
  res.json({ rows: rows.sort((a, b) => b.risk - a.risk) });
});

export const saveDaily = asyncHandler(async (req, res) => {
  await Daily.updateOne({ user: req.user._id, date: dateKey() }, { done: need(req.body.done, 500), blocked: clean(req.body.blocked, 500) }, { upsert: true });
  res.json({ ok: true });
});
export const team = asyncHandler(async (req, res) => {
  const staff = await User.find({ role: { $in: ['employee', 'intern'] }, isActive: true }).select('name').lean();
  const ids = staff.map((s) => s._id);
  const [updates, plans] = await Promise.all([
    Daily.find({ user: { $in: ids }, date: { $gte: addDays(dateKey(), -1) } }).sort('-date').lean(),
    Plan.find({ user: { $in: ids } }).lean(),
  ]);
  res.json({ staff: staff.map((s) => {
    const p = plans.find((x) => String(x.user) === String(s._id));
    return { ...s, update: updates.find((u) => String(u.user) === String(s._id)), plan: p && { goal: p.goal, done: p.steps.filter((x) => x.done).length, total: p.steps.length } };
  }) });
});
export const suggest = asyncHandler(async (req, res) => {
  const user = mongoose.isValidObjectId(req.body.user) && await User.findOne({ _id: req.body.user, role: { $in: ['employee', 'intern'] } });
  if (!user) throw new HttpError(404, 'Person not found');
  await notifyUsers([user._id], { title: 'A skill goal is suggested for you', body: need(req.body.goal, 200), url: '/plan', tag: 'skill-goal' });
  res.json({ ok: true });
});
