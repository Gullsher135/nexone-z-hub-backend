// Pure helpers for the public portfolio: what a person may show, and a first draft written ONLY from real records.
// Nothing in here touches the database, so it is easy to test.

export const SHOW_KEYS = ['courses', 'certificates', 'quiz', 'assignments', 'attendance', 'competitions', 'work'];

export const pct = (a, b) => (b > 0 ? Math.round((a / b) * 100) : null);

// Only a real `true` turns a category on. Anything else (missing, "true", 1) stays private.
export function cleanShow(input) {
  const src = input && typeof input === 'object' ? input : {};
  return Object.fromEntries(SHOW_KEYS.map((k) => [k, src[k] === true]));
}

const has = (v) => (Array.isArray(v) ? v.length > 0 : v !== null && v !== undefined);

// Keep only the categories the person ticked, and only if there is something to show.
export function visibleFacts(facts, show) {
  const on = cleanShow(show);
  const out = {};
  for (const k of SHOW_KEYS) if (on[k] && facts && has(facts[k])) out[k] = facts[k];
  return out;
}

const plural = (n, one, many = `${one}s`) => `${n} ${n === 1 ? one : many}`;
const ROLE_LABEL = { student: 'Student', intern: 'Intern', employee: 'Team member', teacher: 'Instructor', admin: 'Team member' };

function cutAtSentence(text, max) {
  if (text.length <= max) return text;
  const head = text.slice(0, max);
  const end = Math.max(head.lastIndexOf('. '), head.lastIndexOf('.'));
  return end > 40 ? head.slice(0, end + 1) : head.slice(0, max - 1).trimEnd() + '.';
}

// A starting point for the headline, bio and skills. `use` = the categories the person ticked; nothing else is mentioned.
export function buildDraft(facts, role, use) {
  const f = visibleFacts(facts || {}, use);
  const label = ROLE_LABEL[role] || 'Member';
  const sentences = [];
  const skills = [];
  let headline = `${label} at NexoneZ Software House`;

  const courses = f.courses || [];
  if (role === 'teacher' && courses.length) {
    headline = `Instructor at NexoneZ Software House`;
    sentences.push(`I teach ${courses.slice(0, 3).map((c) => c.title).join(', ')} at NexoneZ Software House.`);
  } else if (courses.length) {
    const main = [...courses].sort((a, b) => (b.percent || 0) - (a.percent || 0))[0];
    const done = courses.filter((c) => c.completed);
    headline = `${main.title} ${role === 'student' ? 'student' : 'learner'} at NexoneZ`;
    sentences.push(main.completed ? `I have completed ${main.title} at NexoneZ Software House.` : `I am learning ${main.title} at NexoneZ Software House${main.percent ? ` (${main.percent}% complete)` : ''}.`);
    if (done.length > 1) sentences.push(`I have completed ${plural(done.length, 'course')}.`);
  }
  for (const c of courses) {
    for (const s of [c.category, c.title.replace(/\s*\(.*?\)\s*/g, '').trim()]) if (s && s.length <= 40 && !skills.includes(s)) skills.push(s);
  }
  if (f.certificates?.length) sentences.push(`I have earned ${plural(f.certificates.length, 'certificate')} from NexoneZ.`);
  const scores = [];
  if (f.quiz) scores.push(`a quiz average of ${f.quiz.percent}% over ${plural(f.quiz.count, 'quiz', 'quizzes')}`);
  if (f.assignments) scores.push(`an assignment average of ${f.assignments.percent}% over ${plural(f.assignments.count, 'graded assignment')}`);
  if (scores.length) sentences.push(`I have ${scores.join(' and ')}.`);
  if (f.attendance) sentences.push(`My class attendance is ${f.attendance.percent}%.`);
  if (f.competitions?.length) {
    const won = f.competitions.find((c) => c.award || c.rank);
    sentences.push(won ? `I took part in ${plural(f.competitions.length, 'competition')}, including ${won.title}${won.award ? ` (${won.award})` : ` (rank ${won.rank})`}.` : `I took part in ${plural(f.competitions.length, 'competition')}.`);
  }
  if (f.work) sentences.push(`I have completed ${plural(f.work.tasksDone, 'task')} across ${plural(f.work.projects, 'project')} at NexoneZ.`);
  if (!sentences.length) sentences.push(`I am ${/^[aeiou]/i.test(label) ? 'an' : 'a'} ${label.toLowerCase()} at NexoneZ Software House.`);
  return { headline: headline.slice(0, 120), bio: cutAtSentence(sentences.join(' '), 600), skills: skills.slice(0, 8) };
}

// The same facts as plain lines, for the AI to polish (it is told to invent nothing).
export function factsText(facts, use) {
  const f = visibleFacts(facts || {}, use);
  const lines = [];
  if (f.courses?.length) lines.push(`Courses: ${f.courses.map((c) => `${c.title}${c.completed ? ' (completed)' : c.percent ? ` (${c.percent}%)` : ''}`).join('; ')}`);
  if (f.certificates?.length) lines.push(`Certificates earned: ${f.certificates.length}`);
  if (f.quiz) lines.push(`Quiz average: ${f.quiz.percent}% over ${f.quiz.count} quizzes`);
  if (f.assignments) lines.push(`Assignment average: ${f.assignments.percent}% over ${f.assignments.count} graded assignments`);
  if (f.attendance) lines.push(`Class attendance: ${f.attendance.percent}%`);
  if (f.competitions?.length) lines.push(`Competitions: ${f.competitions.map((c) => `${c.title}${c.award ? ` (${c.award})` : c.rank ? ` (rank ${c.rank})` : ''}`).join('; ')}`);
  if (f.work) lines.push(`Work at NexoneZ: ${f.work.tasksDone} tasks done across ${f.work.projects} projects`);
  return lines.join('\n');
}
