// Sends malformed input to every route and lists the ones that answer 500. Run: TEST_MONGODB_URI=... node tests/fuzz.mjs
import mongoose from 'mongoose';
process.env.JWT_SECRET ||= 'x'; process.env.NODE_ENV = 'production';
process.env.MONGODB_URI = `${process.env.TEST_MONGODB_URI}/nz_fuzz_${Date.now()}`;
await mongoose.connect(process.env.MONGODB_URI);
const { createApp } = await import('../src/app.js');
const { default: router } = await import('../src/routes/index.js');
const { User } = await import('../src/models/User.js');
await Promise.all(mongoose.modelNames().map((n) => mongoose.model(n).init()));
await User.create({ name: 'Admin', email: 'a@t.com', password: 'adminpass1', role: 'admin' });
const server = createApp().listen(0);
const base = `http://127.0.0.1:${server.address().port}/api`;
const login = async (email, password) => (await (await fetch(`${base}/auth/login`, { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ email, password }) })).json()).token;
const admin = await login('a@t.com', 'adminpass1');
const mk = async (b) => (await (await fetch(`${base}/users`, { method: 'POST', headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${admin}` }, body: JSON.stringify({ password: 'Passw0rd123', ...b }) })).json()).user;
const emp = await mk({ role: 'employee', name: 'E', joiningDate: '2026-01-01' });
const stu = await mk({ role: 'student', name: 'S' });
const tch = await mk({ role: 'teacher', name: 'T', email: 't@t.com' });
const tokens = { admin, emp: await login(emp.email, 'Passw0rd123'), stu: await login(stu.email, 'Passw0rd123'), tch: await login('t@t.com', 'Passw0rd123') };
const oid = emp._id;
const routes = [];
for (const l of router.stack) if (l.route) for (const m of Object.keys(l.route.methods)) routes.push([m.toUpperCase(), l.route.path]);
const SKIP = /\/lms\/files|\/documents|cron|office-sync|\/ai\/draft|\/smart\/|\/coach|share|\/push\/test|resolve-map/;
const bodies = [{}, { title: 5, name: 5, text: 5, reason: 5, label: 5 }, { title: { a: 1 }, name: ['x'], email: {}, password: {}, date: 5, month: 5 }, { items: 'x', allowances: 'x', installments: 'x', questions: 'x', sections: 'x', records: 'x', studentIds: 'x', students: 'x', batches: 'x' }, { amount: 'x', base: 'x', date: '2026-02-31', fromDate: '2026-13-01', toDate: '2026-13-02', dueDate: '2026-02-31' }, { office: null, leaveQuota: null, holidays: null, weekendDays: 'x', status: {}, role: {}, kind: {} }];
const bad = new Map();
let n = 0;
for (const who of ['admin', 'emp', 'stu', 'tch']) {
  for (const [m, path] of routes) {
    if (SKIP.test(path)) continue;
    const url = path.replace(/:\w+/g, oid);
    for (const body of (m === 'GET' || m === 'DELETE') ? [undefined] : bodies) {
      const r = await fetch(`${base}${url}${m === 'GET' ? '?month=5&date=x&from=x&to=x&limit=x&page=x&q[$ne]=1&status[$ne]=1' : ''}`, { method: m, headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${tokens[who]}` }, body: body === undefined ? undefined : JSON.stringify(body) }).catch((e) => ({ status: -1, e }));
      n++;
      if (r.status >= 500 || r.status === -1) { const k = `${m} ${path}`; if (!bad.has(k)) bad.set(k, { status: r.status, who, body: JSON.stringify(body)?.slice(0, 90), msg: r.json ? (await r.json().catch(() => ({}))).message : '' }); }
    }
  }
}
console.log(`requests: ${n}`);
console.log(`routes answering 5xx: ${bad.size}`);
for (const [k, v] of bad) console.log(k, JSON.stringify(v));
await mongoose.connection.dropDatabase(); await mongoose.disconnect(); server.close(); process.exit(0);
