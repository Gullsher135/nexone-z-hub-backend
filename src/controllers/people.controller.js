// Parent magic link, public portfolio, copy-paste check and the admin morning briefing. No AI.
import crypto from 'crypto';
import mongoose from 'mongoose';
import { User } from '../models/User.js';
import { Assignment, Course, QuizAttempt, Submission } from '../models/lms.js';
import { StudentAttendance } from '../models/StudentAttendance.js';
import { snapshot } from './smart.controller.js';
import { notifyUsers } from '../utils/push.js';
import { addDays, dateKey } from '../utils/time.js';
import { cleanShow, visibleFacts } from '../utils/portfolio.js';
import { collectFacts } from './portfolio.controller.js';
import { HttpError, asyncHandler } from '../utils/helpers.js';

const { Schema } = mongoose;
const ref = { type: Schema.Types.ObjectId, ref: 'User' };
const ParentLink = mongoose.model('ParentLink', new Schema({ student: ref, hash: { type: String, unique: true }, expires: { type: Date, expires: 0 } }));
const Profile = mongoose.model('PublicProfile', new Schema({
  user: { ...ref, unique: true }, slug: { type: String, unique: true }, on: Boolean, headline: String, bio: String, skills: [String], links: [String],
  show: { type: Object, default: {} }, // which parts of the person's NexoneZ records may be shown (all off unless the person ticks them)
  indexable: { type: Boolean, default: false }, // may search engines list the page
  blocked: { type: Boolean, default: false }, blockedReason: String, blockedAt: Date, blockedBy: ref, // an admin can turn a public page off
}, { timestamps: true }));
const Sent = mongoose.model('BriefingSent', new Schema({ key: { type: String, unique: true }, at: { type: Date, default: Date.now, expires: 3 * 864e5 } }));
const clean = (v, n) => String(v || '').trim().slice(0, n);
const hash = (t) => crypto.createHash('sha256').update(String(t)).digest('hex');
const pct = (a, b) => (b ? Math.round((a / b) * 100) : null);

export const students = asyncHandler(async (req, res) => res.json({ rows: await User.find({ role: 'student', isActive: true }).select('name').sort('name').lean() }));

export const makeParentLink = asyncHandler(async (req, res) => {
  const s = mongoose.isValidObjectId(req.body.student) && await User.findOne({ _id: req.body.student, role: 'student' }).select('name');
  if (!s) throw new HttpError(404, 'Student not found');
  const token = crypto.randomBytes(24).toString('hex');
  await ParentLink.create({ student: s._id, hash: hash(token), expires: new Date(Date.now() + 30 * 864e5) });
  res.json({ token, name: s.name });
});

export const parentView = asyncHandler(async (req, res) => {
  const link = await ParentLink.findOne({ hash: hash(req.params.token), expires: { $gt: new Date() } }).lean();
  const s = link && await User.findById(link.student).select('name isActive').lean();
  if (!s?.isActive) throw new HttpError(404, 'This link has expired. Ask the academy for a new one.');
  const since = addDays(dateKey(), -30);
  const marks = await StudentAttendance.find({ student: s._id, date: { $gt: since }, status: { $ne: 'leave' } }).select('date status').lean();
  const quiz = await QuizAttempt.find({ student: s._id, status: 'graded', submittedAt: { $gt: new Date(Date.now() - 30 * 864e5) } }).select('score maxScore').lean();
  res.setHeader('X-Robots-Tag', 'noindex');
  res.json({ name: s.name, attendance: pct(marks.filter((m) => m.status !== 'absent').length, marks.length), absences: marks.filter((m) => m.status === 'absent').map((m) => m.date).sort().slice(-5), quiz: pct(quiz.reduce((n, q) => n + q.score, 0), quiz.reduce((n, q) => n + q.maxScore, 0)) });
});

const url = (u) => (/^https?:\/\/[^\s]{3,300}$/i.test(u) ? u : null);
export const myProfile = asyncHandler(async (req, res) => res.json({ profile: await Profile.findOne({ user: req.user._id }).lean() }));
export const saveProfile = asyncHandler(async (req, res) => {
  const slug = (await Profile.findOne({ user: req.user._id }).select('slug').lean())?.slug || crypto.randomBytes(6).toString('hex');
  const list = (v, n, f) => (Array.isArray(v) ? v : []).map((x) => f(clean(x, 300))).filter(Boolean).slice(0, n);
  const links = list(req.body.links, 6, url);
  const asked = (Array.isArray(req.body.links) ? req.body.links : []).map((x) => clean(x, 300)).filter(Boolean).length;
  const profile = await Profile.findOneAndUpdate({ user: req.user._id }, { slug, on: req.body.on === true, headline: clean(req.body.headline, 120), bio: clean(req.body.bio, 600), skills: list(req.body.skills, 15, (x) => x.slice(0, 40)), links, show: cleanShow(req.body.show), indexable: req.body.indexable === true }, { upsert: true, new: true });
  res.json({ profile, ignored: Math.max(0, asked - links.length) }); // `ignored` = links that were not kept (not a web address, or more than 6)
});
export const portfolio = asyncHandler(async (req, res) => {
  const p = await Profile.findOne({ slug: String(req.params.slug), on: true }).lean();
  const u = p && !p.blocked && await User.findOne({ _id: p.user, isActive: true }).select('name role').lean();
  if (!u) throw new HttpError(404, 'Profile not found');
  const academics = Object.values(cleanShow(p.show)).some(Boolean) ? visibleFacts(await collectFacts({ _id: p.user, role: u.role }), p.show) : {};
  res.json({ name: u.name, role: u.role, headline: p.headline, bio: p.bio, skills: p.skills, links: p.links, academics, indexable: p.indexable === true });
});

// Word-triple overlap between hand-in notes of one assignment. A hint for the teacher, not proof.
const grams = (t) => { const w = String(t).toLowerCase().split(/\W+/).filter(Boolean); return new Set(w.slice(2).map((_, i) => w.slice(i, i + 3).join(' '))); };
export const similarList = asyncHandler(async (req, res) => {
  const courses = req.user.role === 'admin' ? {} : { _id: { $in: await Course.find({ instructors: req.user._id }).distinct('_id') } };
  res.json({ rows: await Assignment.find({ course: { $in: await Course.find(courses).distinct('_id') } }).sort('-createdAt').limit(40).select('title').lean() });
});
export const similar = asyncHandler(async (req, res) => {
  const a = mongoose.isValidObjectId(req.params.id) && await Assignment.findById(req.params.id).select('course').lean();
  if (!a || (req.user.role !== 'admin' && !(await Course.exists({ _id: a.course, instructors: req.user._id })))) throw new HttpError(404, 'Assignment not found');
  const subs = (await Submission.find({ assignment: req.params.id, text: { $exists: true } }).populate('student', 'name').select('text student').limit(200).lean()).filter((s) => s.text?.trim().length > 80).map((s) => ({ name: s.student?.name, g: grams(s.text) }));
  const pairs = [];
  for (let i = 0; i < subs.length; i += 1) for (let j = i + 1; j < subs.length; j += 1) {
    const both = [...subs[i].g].filter((x) => subs[j].g.has(x)).length;
    const score = pct(both, Math.min(subs[i].g.size, subs[j].g.size));
    if (score >= 60) pairs.push({ a: subs[i].name, b: subs[j].name, score });
  }
  res.json({ pairs: pairs.sort((x, y) => y.score - x.score).slice(0, 30), checked: subs.length });
});

// Once a day at 8am Pakistan time, to every active admin.
export async function sendBriefing(at = new Date()) {
  const today = dateKey(at);
  if (Number(new Intl.DateTimeFormat('en-GB', { timeZone: 'Asia/Karachi', hour: '2-digit', hourCycle: 'h23' }).format(at)) !== 8) return;
  if (!(await Sent.create({ key: today }).then(() => true, () => false))) return;
  const s = await snapshot();
  const body = `Overdue work ${s.overdueWorkItems + s.overdueTasks}. Staff late ${s.staffLatePercent30d ?? '-'}%. Student attendance ${s.studentAttendancePercent30d ?? '-'}%. Quiz avg ${s.quizAveragePercent30d ?? '-'}%. Fees vs last month ${s.feeCollectionChangePercent ?? '-'}%.`;
  await notifyUsers(await User.find({ role: 'admin', isActive: true }).distinct('_id'), { title: 'Good morning: today at NexoneZ', body, url: '/admin/analyser', tag: 'briefing' });
}
export const startBriefingLoop = () => setInterval(() => sendBriefing().catch((e) => console.error('briefing failed', e.message)), 10 * 60 * 1000);
