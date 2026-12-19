// Runs jobs with the same key one after another. This closes "two requests at the same moment" races
// (double leave requests, a quiz submitted six times at once) while the app runs as one server process,
// which is how it runs on Render. Money and quiz rules also have database-level guards where that is possible.
const tails = new Map();

export function withLock(key, job) {
  const prev = tails.get(key) || Promise.resolve();
  const run = prev.catch(() => {}).then(job);
  const tail = run.catch(() => {});
  tails.set(key, tail);
  tail.then(() => { if (tails.get(key) === tail) tails.delete(key); });
  return run;
}
