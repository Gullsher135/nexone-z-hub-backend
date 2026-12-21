// Study/work plans with reminders, lesson tutor and admin analyser. Uses the same free Gemini key.
import mongoose from 'mongoose';
import { User } from '../models/User.js';
import { Course, Enrollment, Quiz, QuizAttempt } from '../models/lms.js';
import { Project, WorkItem, Client } from '../models/flow.js';
import { Task } from '../models/crew.js';
import { Attendance } from '../models/Attendance.js';
import { StudentAttendance } from '../models/StudentAttendance.js';
import { Payment } from '../models/pay.js';
import { sendMail, mailEnabled } from '../utils/mailer.js';
import { notifyUsers } from '../utils/push.js';
import { addDays, dateKey, minutesOfDay, hhmmToMinutes, weekdayOfKey, TIME_RE } from '../utils/time.js';
import { HttpError, asyncHandler } from '../utils/helpers.js';

const { Schema } = mongoose;
export const Plan = mongoose.model('MyPlan', new Schema({
  user: { type: Schema.Types.ObjectId, ref: 'User', unique: true },
  goal: String, remind: Boolean, level: String, days: [Number], time: String, minutes: Number, weeks: Number, lastSent: String, email: Boolean, steps: [{ text: String, done: Boolean, doneAt: String }],
}));
const Cache = mongoose.model('AiCache', new Schema({ key: { type: String, unique: true }, value: Schema.Types.Mixed, n: Number, at: Date }));

const DAILY_LIMIT = 15;
// Counts one AI use for this person today; refuses when the daily allowance is spent.
export async function useAiAllowance(req) {
  if (!process.env.GEMINI_API_KEY) throw new HttpError(503, 'AI is not set up yet. Add GEMINI_API_KEY on the server.');
  const key = `use:${req.user._id}:${dateKey()}`;
  const use = await Cache.findOneAndUpdate({ key }, { $inc: { n: 1 } }, { upsert: true, new: true });
  if (use.n > (req.user.role === 'student' ? DAILY_LIMIT : DAILY_LIMIT * 4)) throw new HttpError(429, 'Your AI limit for today is used up. Try again tomorrow.');
  // Returned so a caller can give the use back when the AI itself failed (the person got nothing for it).
  return () => Cache.updateOne({ key, n: { $gt: 0 } }, { $inc: { n: -1 } }).catch(() => {});
}
export async function ai(req, prompt, opts = {}) {
  const refund = await useAiAllowance(req);
  const lang = { roman: 'Reply in Roman Urdu.', urdu: 'Reply in Urdu script.' }[req.headers['x-lang']];
  if (lang && !opts.json) prompt = `${lang}\n${prompt}`; // a reply that must be JSON stays in English
  const r = await fetch(`https://generativelanguage.googleapis.com/v1beta/models/${process.env.GEMINI_MODEL || 'gemini-3.5-flash-lite'}:generateContent`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', 'x-goog-api-key': process.env.GEMINI_API_KEY },
    signal: AbortSignal.timeout(30000),
    body: JSON.stringify({ contents: [{ parts: [{ text: prompt }] }] }),
  }).catch(() => null);
  const text = r?.ok ? ((await r.json()).candidates?.[0]?.content?.parts || []).map((p) => p.text || '').join('').trim() : '';
  if (!text) {
    await refund();
    throw new HttpError(502, r?.status === 429 ? 'Free AI limit reached. Try again later.' : 'AI could not answer. Please try again.');
  }
  return text;
}
const clean = (v, n) => String(v || '').trim().slice(0, n);
const lines = (t) => t.split('\n').map((l) => l.replace(/^[\s\-*\d.)#]+/, '').replace(/\*\*/g, '').trim()).filter(Boolean).slice(0, 14);

// Weak quizzes (latest try under 60% in 30 days) join a student's plan once. No AI needed.
export const getPlan = asyncHandler(async (req, res) => {
  const plan = await Plan.findOne({ user: req.user._id });
  if (plan && req.user.role === 'student') {
    const latest = new Map((await QuizAttempt.find({ student: req.user._id, status: 'graded', submittedAt: { $gt: new Date(Date.now() - 30 * 864e5) } }).sort('submittedAt').lean()).map((t) => [String(t.quiz), t]));
    const weak = [...latest.values()].filter((t) => t.maxScore && t.score / t.maxScore < 0.6).map((t) => t.quiz);
    let added = false;
    for (const q of await Quiz.find({ _id: { $in: weak } }).select('title').lean()) {
      const text = `Revise weak quiz topic: ${q.title}`;
      if (!plan.steps.some((s) => s.text === text)) { plan.steps.push({ text, done: false }); added = true; }
    }
    if (added) await plan.save(); // a plain read must not write to the database every time
  }
  res.json({ plan });
});

export const addSteps = asyncHandler(async (req, res) => {
  const plan = await Plan.findOne({ user: req.user._id });
  if (!plan) throw new HttpError(404, 'Make a plan first.');
  for (const text of lines(clean(req.body.steps, 3000))) if (plan.steps.length < 80) plan.steps.push({ text, done: false });
  await plan.save();
  res.json({ ok: true });
});

function schedule(body) {
  const days = [...new Set((Array.isArray(body.days) ? body.days : []).map(Number))].filter((d) => Number.isInteger(d) && d >= 0 && d <= 6);
  if (!days.length) throw new HttpError(400, 'Choose at least one practice day.');
  if (!TIME_RE.test(body.time)) throw new HttpError(400, 'Choose a practice time.');
  const num = (v, min, max, d) => Math.min(max, Math.max(min, Math.round(Number(v)) || d));
  return { days, time: body.time, minutes: num(body.minutes, 10, 240, 45), weeks: num(body.weeks, 1, 12, 4), remind: body.remind !== false, email: body.email === true };
}

export const savePlan = asyncHandler(async (req, res) => {
  const goal = clean(req.body.goal, 500);
  if (!goal) throw new HttpError(400, 'Write your goal first.');
  const when = schedule(req.body);
  const level = clean(req.body.level, 20) || 'beginner';
  const count = Math.min(36, when.days.length * when.weeks);
  const own = clean(req.body.steps, 6000).split('\n').map((l) => l.trim()).filter(Boolean).slice(0, 60);
  const steps = own.length ? own : (await ai(req, `Make a learning plan. Goal: "${goal}". Level: ${level}. Exactly ${count} sessions of ${when.minutes} minutes, in order. One line per session: topic, what to practise, and what to finish. Free resources only. Include revision sessions and a final mini project. No headings. Use the language of the goal.`))
    .split('\n').map((l) => l.replace(/^[\s\-*\d.)#]+/, '').replace(/\*\*/g, '').trim()).filter(Boolean).slice(0, count);
  const plan = await Plan.findOneAndUpdate({ user: req.user._id }, { goal, level, ...when, $unset: { lastSent: 1 }, steps: steps.map((text) => ({ text, done: false })) }, { upsert: true, new: true });
  res.json({ plan });
});

// Change days or time without losing progress.
export const saveSchedule = asyncHandler(async (req, res) => {
  const plan = await Plan.findOneAndUpdate({ user: req.user._id }, { ...schedule(req.body), $unset: { lastSent: 1 } }, { new: true });
  if (!plan) throw new HttpError(404, 'Make a plan first.');
  res.json({ plan });
});

export const toggleStep = asyncHandler(async (req, res) => {
  const plan = await Plan.findOne({ user: req.user._id });
  const step = plan?.steps.id(req.params.step);
  if (!step) throw new HttpError(404, 'Step not found');
  step.done = !step.done;
  step.doneAt = step.done ? dateKey() : undefined;
  await plan.save();
  res.json({ plan });
});

export const help = asyncHandler(async (req, res) => {
  const question = clean(req.body.question, 1000);
  if (!question) throw new HttpError(400, 'Write your question first.');
  const plan = await Plan.findOne({ user: req.user._id }).lean();
  const context = plan ? `Their goal: ${plan.goal}. Next step: ${plan.steps.find((s) => !s.done)?.text || 'all done'}.` : '';
  res.json({ text: await ai(req, `You are a patient mentor. ${context} Answer briefly in plain text, in the user's language. Guide them; do not do graded work for them.\n\nQuestion: ${question}`) });
});

export const lessonHelp = asyncHandler(async (req, res) => {
  const { course: id, lesson: lessonId } = req.params;
  if (!mongoose.isValidObjectId(id) || !(await Enrollment.exists({ course: id, student: req.user._id }))) throw new HttpError(403, 'You are not enrolled in this course.');
  const course = await Course.findById(id);
  const lesson = course?.sections.flatMap((s) => [...s.lessons]).find((l) => String(l._id) === lessonId);
  if (!lesson?.content) throw new HttpError(400, 'This lesson has no reading text for AI to use.');
  const mode = req.body.mode === 'practice' ? 'practice' : 'explain';
  const key = `${mode}:${lessonId}:${course.updatedAt.getTime()}`;
  let text = (await Cache.findOne({ key }))?.value;
  if (!text) {
    const task = mode === 'practice' ? 'Write 5 practice questions, then an answer key at the end.' : 'Explain it simply with one example, first in English, then a short Roman Urdu summary.';
    text = await ai(req, `${task} Plain text, use only this lesson.\n\n${lesson.title}\n${lesson.content.slice(0, 8000)}`);
    await Cache.updateOne({ key }, { value: text }, { upsert: true });
  }
  res.json({ text });
});

const tally = async (Model, match = {}) => Object.fromEntries((await Model.aggregate([{ $match: match }, { $group: { _id: '$status', n: { $sum: 1 } } }])).map((r) => [r._id, r.n]));
const pct = (a, b) => (b ? Math.round((a / b) * 100) : null);

// Totals and percentages only: no names and no money amounts leave the server.
export async function snapshot() {
  const today = dateKey();
  const since = addDays(today, -30);
  const ago = (d) => new Date(Date.now() - d * 864e5);
  const paid = async (from, to) => (await Payment.aggregate([{ $match: { date: { $gt: addDays(today, -from), $lte: addDays(today, -to) } } }, { $group: { _id: null, t: { $sum: '$amount' } } }]))[0]?.t || 0;
  const [people, projects, work, tasks, staffMarks, classMarks, clients, overdueWork, overdueTasks, quiz, now, before] = await Promise.all([
    User.aggregate([{ $match: { isActive: true } }, { $group: { _id: '$role', n: { $sum: 1 } } }]),
    tally(Project), tally(WorkItem), tally(Task),
    tally(Attendance, { date: { $gt: since } }), tally(StudentAttendance, { date: { $gt: since } }),
    Client.countDocuments(),
    WorkItem.countDocuments({ status: { $ne: 'done' }, dueDate: { $lt: today } }),
    Task.countDocuments({ status: { $ne: 'done' }, dueDate: { $lt: today } }),
    QuizAttempt.aggregate([{ $match: { status: 'graded', submittedAt: { $gt: ago(30) } } }, { $group: { _id: null, s: { $sum: '$score' }, m: { $sum: '$maxScore' } } }]),
    paid(30, 0), paid(60, 30),
  ]);
  const sum = (o) => Object.values(o).reduce((a, b) => a + b, 0);
  return {
    activePeople: Object.fromEntries(people.map((p) => [p._id, p.n])), clients, projects, workItems: work, overdueWorkItems: overdueWork, officeTasks: tasks, overdueTasks,
    staffLatePercent30d: pct(staffMarks.late || 0, sum(staffMarks)),
    studentAttendancePercent30d: pct(sum(classMarks) - (classMarks.absent || 0) - (classMarks.leave || 0), sum(classMarks) - (classMarks.leave || 0)),
    quizAveragePercent30d: quiz[0] ? pct(quiz[0].s, quiz[0].m) : null,
    feeCollectionChangePercent: before ? Math.round(((now - before) / before) * 100) : null,
  };
}

export const getAnalysis = asyncHandler(async (req, res) => res.json({ stats: await snapshot(), report: (await Cache.findOne({ key: 'analysis' }).lean()) || null }));

export const makeAnalysis = asyncHandler(async (req, res) => {
  const stats = await snapshot();
  const text = await ai(req, `You advise the owner of a small software house that also runs training classes. Data (null means no data, do not guess): ${JSON.stringify(stats)}. Write plain text: overall progress, top 3 problems, then 5 low-cost growth strategies, each with a first step this week and a number to track. Base claims on the data and say when you are assuming.`);
  await Cache.updateOne({ key: 'analysis' }, { value: text, at: new Date() }, { upsert: true });
  res.json({ ok: true });
});

// Sends the next unfinished session at the chosen day and time (Pakistan time), once a day.
export async function sendPlanReminders(at = new Date()) {
  const today = dateKey(at);
  const now = minutesOfDay(at);
  for (const p of await Plan.find({ remind: true, days: weekdayOfKey(today), lastSent: { $ne: today } }).lean()) {
    const late = now - hhmmToMinutes(p.time);
    const next = p.steps.find((s) => !s.done);
    if (late < 0 || late > 60 || !next) continue;
    const claim = await Plan.updateOne({ _id: p._id, lastSent: { $ne: today } }, { lastSent: today }); // never send twice
    if (!claim.modifiedCount) continue;
    const user = await User.findById(p.user).select('role email name').lean();
    const url = user?.role === 'student' ? '/learn/plan' : user?.role === 'teacher' ? '/teach/plan' : '/plan';
    await notifyUsers([p.user], { title: `Practice time: ${p.minutes} minutes`, body: next.text.slice(0, 200), url, tag: 'my-plan' });
    if (p.email && user?.email && mailEnabled()) {
      const body = `Practice time (${p.minutes} minutes): ${next.text.slice(0, 500)}`;
      const safe = body.replace(/[&<>]/g, (ch) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;' })[ch]);
      await sendMail({ to: user.email, toName: user.name, subject: 'Your practice reminder', text: body, html: `<p>${safe}</p>` });
    }
  }
}

export function startPlanReminderLoop() {
  return setInterval(() => sendPlanReminders().catch((e) => console.error('plan reminders failed', e.message)), 5 * 60 * 1000);
}
