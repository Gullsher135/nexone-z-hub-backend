import test from 'node:test';
import assert from 'node:assert/strict';
import { SHOW_KEYS, buildDraft, cleanShow, factsText, pct, visibleFacts } from '../src/utils/portfolio.js';

const facts = {
  courses: [{ title: 'Artificial Intelligence (AI)', category: 'Artificial Intelligence', level: 'beginner', percent: 62, completed: false }, { title: 'Web Basics', category: 'Web', level: 'beginner', percent: 100, completed: true }],
  certificates: [{ title: 'Web Basics', code: 'NZC-1', kind: 'course' }],
  quiz: { percent: 85, count: 4 },
  assignments: { percent: 78, count: 3 },
  attendance: { percent: 92, classes: 40 },
  competitions: [{ title: 'Hackathon', date: '2026-11-01', rank: 1, award: '1st Position' }],
  work: null,
};

test('portfolio: only a real true turns a category on', () => {
  const s = cleanShow({ quiz: true, courses: 'true', attendance: 1, junk: true });
  assert.deepEqual(Object.keys(s), SHOW_KEYS);
  assert.equal(s.quiz, true);
  assert.equal(s.courses, false);
  assert.equal(s.attendance, false);
  assert.deepEqual(cleanShow(null), cleanShow(undefined));
  assert.ok(Object.values(cleanShow('x')).every((v) => v === false));
});

test('portfolio: unticked or empty categories never leave the server', () => {
  assert.deepEqual(visibleFacts(facts, {}), {});
  const v = visibleFacts(facts, { quiz: true, work: true, certificates: true });
  assert.deepEqual(Object.keys(v).sort(), ['certificates', 'quiz']); // work is ticked but empty
});

test('portfolio: percentages', () => {
  assert.equal(pct(1, 3), 33);
  assert.equal(pct(0, 0), null);
});

test('portfolio: the draft only talks about ticked categories and invents nothing', () => {
  const none = buildDraft(facts, 'student', {});
  assert.equal(none.headline, 'Student at NexoneZ Software House');
  assert.ok(!/quiz|attendance|certificate|%/i.test(none.bio), none.bio);
  const q = buildDraft(facts, 'student', { quiz: true, assignments: true });
  assert.match(q.bio, /quiz average of 85% over 4 quizzes/);
  assert.match(q.bio, /assignment average of 78% over 3 graded assignments/);
  assert.ok(!/attendance|certificate|Hackathon/i.test(q.bio));
  const all = buildDraft(facts, 'student', Object.fromEntries(SHOW_KEYS.map((k) => [k, true])));
  assert.match(all.headline, /student at NexoneZ/);
  assert.match(all.bio, /certificate/);
  assert.match(all.bio, /attendance is 92%/);
  assert.match(all.bio, /Hackathon \(1st Position\)/);
  assert.ok(all.bio.length <= 600);
  assert.ok(all.skills.includes('Artificial Intelligence') && all.skills.includes('Web'));
});

test('portfolio: draft for a teacher and for staff', () => {
  const t = buildDraft({ courses: [{ title: 'Python', category: 'Programming', percent: null, completed: false }] }, 'teacher', { courses: true });
  assert.equal(t.headline, 'Instructor at NexoneZ Software House');
  assert.match(t.bio, /I teach Python/);
  const w = buildDraft({ work: { tasksDone: 12, projects: 3 } }, 'intern', { work: true });
  assert.match(w.bio, /completed 12 tasks across 3 projects/);
  assert.equal(w.headline, 'Intern at NexoneZ Software House');
});

test('portfolio: the facts text for the AI follows the same ticks', () => {
  const t = factsText(facts, { quiz: true, attendance: true });
  assert.match(t, /Quiz average: 85% over 4 quizzes/);
  assert.match(t, /Class attendance: 92%/);
  assert.ok(!/Courses:|Certificates/.test(t));
  assert.equal(factsText(facts, {}), '');
});
