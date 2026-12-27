// Portfolio extras: facts from the person's own NexoneZ records, a draft written only from those facts,
// and the admin's list of public profiles with a switch to turn one off.
import mongoose from 'mongoose';
import { User } from '../models/User.js';
import { Assignment, Course, Enrollment, QuizAttempt, Submission } from '../models/lms.js';
import { Competition } from '../models/Competition.js';
import { StudentAttendance } from '../models/StudentAttendance.js';
import { WorkItem } from '../models/flow.js';
import { audit } from '../utils/audit.js';
import { awardText } from '../utils/competition.js';
import { notifyUsers } from '../utils/push.js';
import { HttpError, asyncHandler } from '../utils/helpers.js';
import { SHOW_KEYS, buildDraft, factsText, pct } from '../utils/portfolio.js';

const Profile = () => mongoose.model('PublicProfile'); // registered by people.controller.js

// Everything the system knows about this person that could go on a portfolio. Computed live, so it is never out of date.
export async function collectFacts(user) {
  const uid = user._id;
  const facts = {};
  if (user.role === 'student') {
    const enrols = await Enrollment.find({ student: uid }).populate('course', 'title category level status sections').lean();
    facts.courses = enrols.filter((e) => e.course && e.course.status === 'published').map((e) => {
      const ids = new Set((e.course.sections || []).flatMap((s) => (s.lessons || []).map((l) => String(l._id))));
      const done = (e.completedLessons || []).filter((id) => ids.has(String(id))).length;
      return { title: e.course.title, category: e.course.category || '', level: e.course.level || '', percent: pct(done, ids.size) ?? 0, completed: !!e.completedAt };
    });
    const certs = enrols.filter((e) => e.certificate?.code && e.course).map((e) => ({ title: e.course.title, code: e.certificate.code, issuedAt: e.certificate.issuedAt, kind: 'course' }));
    const comps = await Competition.find({ published: true, 'participants.student': uid }).select('title date participants').lean();
    facts.competitions = comps.map((c) => {
      const p = c.participants.find((x) => String(x.student) === String(uid));
      return { title: c.title, date: c.date || '', rank: p.rank || null, award: awardText(p) };
    });
    comps.forEach((c) => {
      const p = c.participants.find((x) => String(x.student) === String(uid));
      if (p?.certificate?.code) certs.push({ title: c.title, code: p.certificate.code, issuedAt: p.certificate.issuedAt, kind: 'competition' });
    });
    facts.certificates = certs;
    const attempts = await QuizAttempt.find({ student: uid, status: 'graded' }).select('score maxScore').lean();
    facts.quiz = attempts.length ? { percent: pct(attempts.reduce((n, a) => n + a.score, 0), attempts.reduce((n, a) => n + a.maxScore, 0)) ?? 0, count: attempts.length } : null;
    const subs = await Submission.find({ student: uid, grade: { $ne: null } }).select('assignment grade').lean();
    if (subs.length) {
      const max = new Map((await Assignment.find({ _id: { $in: subs.map((s) => s.assignment) } }).select('maxPoints').lean()).map((a) => [String(a._id), a.maxPoints || 100]));
      facts.assignments = { percent: pct(subs.reduce((n, s) => n + s.grade, 0), subs.reduce((n, s) => n + (max.get(String(s.assignment)) || 100), 0)) ?? 0, count: subs.length };
    } else facts.assignments = null;
    const marks = await StudentAttendance.find({ student: uid, status: { $ne: 'leave' } }).select('status').lean();
    facts.attendance = marks.length ? { percent: pct(marks.filter((m) => m.status !== 'absent').length, marks.length) ?? 0, classes: marks.length } : null;
  } else if (user.role === 'teacher') {
    const taught = await Course.find({ instructors: uid, status: 'published' }).select('title category level').lean();
    facts.courses = taught.map((c) => ({ title: c.title, category: c.category || '', level: c.level || '', percent: null, completed: false }));
  } else {
    const done = await WorkItem.find({ assignee: uid, status: 'done' }).select('project').lean();
    facts.work = done.length ? { tasksDone: done.length, projects: new Set(done.map((d) => String(d.project))).size } : null;
  }
  return facts;
}

// What each tick-box would show, a draft written from it, and the facts for the AI. `use` = comma list of ticked categories.
export const academics = asyncHandler(async (req, res) => {
  const facts = await collectFacts(req.user);
  const use = Object.fromEntries(String(req.query.use || '').split(',').filter((k) => SHOW_KEYS.includes(k)).map((k) => [k, true]));
  res.json({ role: req.user.role, facts, draft: buildDraft(facts, req.user.role, use), aiFacts: factsText(facts, use) });
});

// ---- admin ----
export const profilesList = asyncHandler(async (req, res) => {
  const q = String(req.query.q || '').trim().toLowerCase();
  const rows = await Profile().find().sort('-updatedAt').limit(500).populate('user', 'name code role isActive').lean();
  const out = rows.filter((r) => r.user && (!q || `${r.user.name} ${r.user.code}`.toLowerCase().includes(q))).map((r) => ({
    user: { _id: r.user._id, name: r.user.name, code: r.user.code, role: r.user.role, isActive: r.user.isActive },
    slug: r.slug, on: !!r.on, headline: r.headline || '', blocked: !!r.blocked, blockedReason: r.blockedReason || '', updatedAt: r.updatedAt,
  }));
  res.json({ rows: out });
});

export const profileBlock = asyncHandler(async (req, res) => {
  const { userId } = req.params;
  if (!mongoose.isValidObjectId(userId)) throw new HttpError(404, 'Profile not found');
  const blocked = req.body?.blocked === true;
  const reason = String(req.body?.reason || '').trim().slice(0, 200);
  const profile = await Profile().findOneAndUpdate({ user: userId }, blocked ? { blocked: true, blockedReason: reason, blockedAt: new Date(), blockedBy: req.user._id } : { blocked: false, blockedReason: '', $unset: { blockedAt: 1, blockedBy: 1 } }, { new: true });
  if (!profile) throw new HttpError(404, 'This person has not made a public profile');
  const person = await User.findById(userId).select('name code').lean();
  await audit(req, blocked ? 'profile.block' : 'profile.unblock', { entity: 'PublicProfile', entityId: profile._id, summary: `${blocked ? 'Turned off' : 'Turned back on'} the public profile of ${person?.name || userId}${blocked && reason ? `: ${reason}` : ''}`, details: { user: userId } });
  notifyUsers([userId], { title: blocked ? 'Your public profile was turned off' : 'Your public profile is back on', body: blocked ? (reason || 'Please contact the administration.') : 'People with your link can see it again.', tag: `profile-${userId}` }).catch(() => {});
  res.json({ profile });
});
