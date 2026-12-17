// Late notes, batch progress, monthly teaching plans. Activities reach students only after an admin approves.
import crypto from 'crypto';
import mongoose from 'mongoose';
import { Attendance } from '../models/Attendance.js';
import { StudentAttendance } from '../models/StudentAttendance.js';
import { Batch } from '../models/Batch.js';
import { User } from '../models/User.js';
import { Notification } from '../models/Notification.js';
import { QuizAttempt, Course, Quiz } from '../models/lms.js';
import { notifyUsers, notifyAdmins } from '../utils/push.js';
import { addDays, dateKey, currentMonth, weekdayOfKey } from '../utils/time.js';
import { HttpError, asyncHandler } from '../utils/helpers.js';

const Plan = mongoose.model('CoachPlan', new mongoose.Schema({
  batch: { type: mongoose.Schema.Types.ObjectId, ref: 'Batch' },
  month: String,
  plan: String,
  week: String,
  report: String,
  activities: [{ title: String, details: String, announced: { type: Boolean, default: false } }],
}).index({ batch: 1, month: 1 }, { unique: true }));

const LATE_LIMIT = 3; // late days
const LATE_DAYS = 14; // window, and the gap between two notes

async function sendLateNotes() {
  const rows = await Attendance.aggregate([
    { $match: { status: 'late', date: { $gt: addDays(dateKey(), -LATE_DAYS) } } },
    { $group: { _id: '$user', n: { $sum: 1 } } },
    { $match: { n: { $gte: LATE_LIMIT } } },
  ]);
  for (const r of rows) {
    const recent = await Notification.exists({ user: r._id, tag: 'late-note', createdAt: { $gt: new Date(Date.now() - LATE_DAYS * 864e5) } });
    if (!recent) await notifyUsers([r._id], { title: 'A gentle reminder about timing', body: `We noticed ${r.n} late arrivals in the last ${LATE_DAYS} days. If something is making mornings difficult, please talk to us. We would be glad to help.`, tag: 'late-note' });
  }
}

const studentsOf = (batch) => User.find({ role: 'student', isActive: true, batch }).distinct('_id');
const pct = (a, b) => (b ? Math.round((a / b) * 100) : null);

async function statsFor(batch, days = 30, ago = 0) {
  const students = await studentsOf(batch);
  const until = addDays(dateKey(), -ago);
  const since = addDays(until, -days);
  const marks = await StudentAttendance.find({ student: { $in: students }, date: { $gt: since, $lte: until }, status: { $ne: 'leave' } }).select('status').lean();
  const tries = await QuizAttempt.find({ student: { $in: students }, status: 'graded', submittedAt: { $gt: new Date(`${since}T23:59:59+05:00`), $lte: new Date(`${until}T23:59:59+05:00`) } }).select('quiz score maxScore').lean();
  const byQuiz = {};
  for (const t of tries) {
    const q = (byQuiz[t.quiz] ||= [0, 0]);
    q[0] += t.score;
    q[1] += t.maxScore;
  }
  const weakIds = Object.keys(byQuiz).filter((k) => pct(...byQuiz[k]) < 60);
  return {
    weak: (await Quiz.find({ _id: { $in: weakIds } }).select('title').lean()).map((q) => q.title),
    students: students.length,
    attendance: pct(marks.filter((m) => m.status !== 'absent').length, marks.length),
    quizzes: pct(tries.reduce((s, t) => s + t.score, 0), tries.reduce((s, t) => s + t.maxScore, 0)),
  };
}

const tips = (s) => [
  s.attendance !== null && s.attendance < 75 ? 'Attendance is low: call absent students and start each class with a short activity.' : 'Keep attendance steady: appreciate regular students.',
  s.quizzes !== null && s.quizzes < 60 ? 'Quiz scores are weak: revise last week’s topic and pair stronger with weaker students.' : 'Add one practical task each week to stretch students.',
].join('\n');

const BASIC = [
  { title: 'Peer teaching hour', details: 'Pairs explain one topic to each other, then share it with the class.' },
  { title: 'Mini project challenge', details: 'Small teams build something with this week’s topic and demo it.' },
];

async function askAI(text) {
  const r = await fetch(`https://generativelanguage.googleapis.com/v1beta/models/${process.env.GEMINI_MODEL || 'gemini-3.5-flash-lite'}:generateContent`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', 'x-goog-api-key': process.env.GEMINI_API_KEY },
    signal: AbortSignal.timeout(30000),
    body: JSON.stringify({ contents: [{ parts: [{ text }] }], generationConfig: { responseMimeType: 'application/json' } }),
  });
  if (!r.ok) throw new Error(`status ${r.status}`);
  return JSON.parse((await r.json()).candidates[0].content.parts.map((p) => p.text || '').join(''));
}

// Only course name and class averages go to the AI, never student names.
async function makePlan(batch) {
  const stats = await statsFor(batch._id);
  let out = { plan: tips(stats), activities: BASIC };
  if (process.env.GEMINI_API_KEY) {
    try {
      const j = await askAI(`Course: ${batch.course || batch.name}. Last 30 days: ${JSON.stringify(stats)} (percentages, null means no data). Reply with only JSON {"plan":"a 4 week teaching plan with ways to improve progress, plain text","activities":[{"title":"","details":""}]} with 3 new, interesting, free class activities.`);
      if (typeof j.plan !== 'string' || !Array.isArray(j.activities)) throw new Error('bad shape');
      out = { plan: j.plan, activities: j.activities.map((a) => ({ title: String(a.title || ''), details: String(a.details || '') })) };
    } catch (e) { console.error('coach AI failed, using basic plan:', e.message); }
  }
  return Plan.findOneAndUpdate({ batch: batch._id, month: currentMonth() }, out, { upsert: true, new: true });
}

const weekStart = () => addDays(dateKey(), -((weekdayOfKey(dateKey()) + 6) % 7));

// Compares the last 7 days with the 7 before. The activity joins the month plan and waits for approval.
async function makeWeekly(batch) {
  const now = await statsFor(batch._id, 7);
  const before = await statsFor(batch._id, 7, 7);
  const show = (n) => (n === null ? 'no data' : `${n}%`);
  let report = `Attendance: ${show(before.attendance)} → ${show(now.attendance)}\nQuizzes: ${show(before.quizzes)} → ${show(now.quizzes)}\nWeak quizzes: ${now.weak.join(', ') || 'none found'}\n${tips(now)}`;
  let activity = null;
  if (process.env.GEMINI_API_KEY) {
    try {
      const j = await askAI(`Course: ${batch.course || batch.name}. This week: ${JSON.stringify(now)}. Previous week: ${JSON.stringify(before)}. Null means no data, do not guess it. Reply with only JSON {"steps":"2 or 3 practical steps for the instructor, plain text","activity":{"title":"","details":""}}. The activity must be free.`);
      if (typeof j.steps !== 'string') throw new Error('bad shape');
      report += `\n\nAI suggestions:\n${j.steps}`;
      if (j.activity?.title) activity = { title: String(j.activity.title), details: String(j.activity.details || '') };
    } catch (e) { console.error('weekly AI failed, using basic report:', e.message); }
  }
  return Plan.findOneAndUpdate({ batch: batch._id, month: currentMonth() }, { $set: { week: weekStart(), report }, ...(activity && { $push: { activities: activity } }) }, { new: true });
}

const instructorsOf = async (batch) => (await Course.findById(batch.courseId).select('instructors').lean())?.instructors || [];

export const overview = asyncHandler(async (req, res) => {
  // admin sees every batch; an instructor only the batches of courses they teach
  const own = req.user.role === 'admin' ? {} : { courseId: { $in: await Course.find({ instructors: req.user._id }).distinct('_id') } };
  const batches = await Batch.find({ isActive: true, ...own }).lean();
  res.json({ batches: await Promise.all(batches.map(async (b) => ({ _id: b._id, name: b.name, course: b.course, stats: await statsFor(b._id), plan: await Plan.findOne({ batch: b._id, month: currentMonth() }).lean() }))) });
});

export const generate = asyncHandler(async (req, res) => {
  const b = await Batch.findById(req.params.id);
  if (!b) throw new HttpError(404, 'Batch not found');
  await makePlan(b);
  res.json({ plan: await makeWeekly(b) });
});

export const announce = asyncHandler(async (req, res) => {
  const { id, activity } = req.params;
  const p = await Plan.findOneAndUpdate({ _id: id, activities: { $elemMatch: { _id: activity, announced: false } } }, { $set: { 'activities.$.announced': true } }, { new: true });
  if (!p) throw new HttpError(409, 'Already announced or not found');
  const a = p.activities.id(activity);
  await notifyUsers(await studentsOf(p.batch), { title: `New activity: ${a.title}`, body: a.details });
  res.json({ ok: true });
});

async function runDaily() {
  await sendLateNotes();
  for (const b of await Batch.find({ isActive: true })) {
    const s = await statsFor(b._id);
    if ((s.attendance ?? 100) < 60 || (s.quizzes ?? 100) < 60) await notifyAdmins({ title: `${b.name} needs attention`, body: `Attendance ${s.attendance ?? '-'}%, quizzes ${s.quizzes ?? '-'}%`, url: '/admin/learn/coach', tag: `coach-${b._id}` });
    if (s.students && !(await Plan.exists({ batch: b._id, month: currentMonth() }))) {
      await makePlan(b);
      await notifyAdmins({ title: `Teaching plan ready: ${b.name}`, body: 'Review it and approve the activities.', url: '/admin/learn/coach', tag: `plan-${b._id}` });
    }
    const current = await Plan.findOne({ batch: b._id, month: currentMonth() });
    if (current && current.week !== weekStart()) {
      await makeWeekly(b);
      const note = { title: `Weekly report ready: ${b.name}`, body: 'Open Batch coach to read it.', tag: `week-${b._id}` };
      await notifyAdmins({ ...note, url: '/admin/learn/coach' });
      await notifyUsers(await instructorsOf(b), { ...note, url: '/teach/coach' });
    }
  }
}

// Called once a day by cron-job.org. Replies at once, then works, so the timer does not time out.
export const daily = (req, res) => {
  const key = Buffer.from(process.env.CRON_KEY || '');
  const given = Buffer.from(String(req.query.key || req.headers['x-cron-key'] || ''));
  if (!key.length || key.length !== given.length || !crypto.timingSafeEqual(key, given)) return res.status(401).json({ message: 'Wrong or missing CRON_KEY' });
  res.json({ ok: true, started: true });
  runDaily().catch((e) => console.error('coach daily failed', e));
};
