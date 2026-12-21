// Student practice tests must not repeat the teacher's quiz questions, even reworded.
// These helpers compare a generated question with every question the teachers already have in the course.
const STOP = new Set('the and for are was were with that this from what which when where who whom why how does did not you your have has had can will would should could about into than then them they their there here been being its our out any all one two also more most some such only over under after before between each other very just which while these those'.split(' '));

export const words = (t) => new Set(
  String(t || '').toLowerCase().replace(/[^a-z0-9\u0600-\u06ff\s]/g, ' ').split(/\s+/).filter((w) => w.length > 2 && !STOP.has(w)),
);

// True when two questions are about the same thing: most of the shorter one's words appear in the other, or they overlap a lot overall.
export function tooSimilar(a, b) {
  const A = words(a); const B = words(b);
  if (!A.size || !B.size) return false;
  let shared = 0;
  for (const w of A) if (B.has(w)) shared += 1;
  return shared / Math.min(A.size, B.size) >= 0.7 || shared / (A.size + B.size - shared) >= 0.5;
}

const asText = (q) => `${q.text} ${q.options?.[q.correctIndex] ?? ''}`;

// Keeps only questions that are new compared with the teacher's (and with each other).
export function freshQuestions(generated, teacherQuestions) {
  const known = teacherQuestions.map(asText);
  const kept = [];
  for (const q of generated) {
    const t = asText(q);
    if (known.some((k) => tooSimilar(t, k))) continue;
    if (kept.some((k) => tooSimilar(t, asText(k)))) continue;
    kept.push(q);
  }
  return kept;
}
