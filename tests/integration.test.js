// End-to-end checks against a real MongoDB. Skipped unless TEST_MONGODB_URI is set, e.g.
//   TEST_MONGODB_URI=mongodb://127.0.0.1:27017 npm test
import test from 'node:test';
import assert from 'node:assert/strict';

const URI = process.env.TEST_MONGODB_URI;
const skip = !URI;
process.env.JWT_SECRET ||= 'test-secret';
process.env.NODE_ENV = 'test';

let base; let server; let mongoose; let M;
const tok = {};
async function call(method, path, body, who = 'admin', headers = {}) {
  const r = await fetch(`${base}/api${path}`, { method, headers: { 'Content-Type': 'application/json', ...(tok[who] ? { Authorization: `Bearer ${tok[who]}` } : {}), ...headers }, body: body === undefined ? undefined : JSON.stringify(body) });
  let j = null; try { j = await r.json(); } catch { /* empty */ }
  return { s: r.status, j };
}

test('setup', { skip }, async () => {
  process.env.MONGODB_URI = `${URI.replace(/\/$/, '')}/nz_it_${Date.now()}`;
  mongoose = (await import('mongoose')).default;
  await mongoose.connect(process.env.MONGODB_URI);
  const { createApp } = await import('../src/app.js');
  M = {
    User: (await import('../src/models/User.js')).User,
    pay: await import('../src/models/pay.js'),
    Setting: await import('../src/models/Setting.js'),
  };
  await Promise.all(mongoose.modelNames().map((n) => mongoose.model(n).init()));
  await M.User.create({ name: 'Admin', email: 'admin@t.com', password: 'adminpass1', role: 'admin' });
  server = createApp().listen(0);
  base = `http://127.0.0.1:${server.address().port}`;
  tok.admin = (await call('POST', '/auth/login', { email: 'admin@t.com', password: 'adminpass1' }, null)).j.token;
  assert.ok(tok.admin);
});

test('payroll: part month, before joining, bad months, cycle', { skip }, async () => {
  const mk = async (name, joiningDate) => (await call('POST', '/users', { role: 'employee', name, joiningDate, password: 'pass12345' })).j.user;
  const a = await mk('Joined16Nov', '2026-11-16');
  const b = await mk('Joined10Dec', '2026-12-10');
  const c = await mk('Joined1Jan', '2026-01-01');
  for (const u of [a, b, c]) assert.equal((await call('PUT', `/pay/salaries/${u._id}`, { base: 50000 })).s, 200);
  const g = await call('POST', '/pay/payroll/generate', { month: '2026-11' });
  assert.equal(g.s, 200);
  const list = (await call('GET', '/pay/payroll?month=2026-11')).j.items;
  const slipA = list.find((x) => x.user.name === 'Joined16Nov');
  assert.ok(slipA, 'slip for the person who joined on 16 Nov');
  assert.equal(slipA.workingDays, 25);
  assert.equal(slipA.notEmployedDays, 12);
  assert.equal(slipA.notEmployedDeduction, 24000); // 12 pre-joining working days x 2000
  assert.ok(slipA.net <= 26000 && slipA.net >= 0);
  assert.ok(!list.find((x) => x.user.name === 'Joined10Dec'), 'nobody who joins in December gets a November slip');
  const jan = await call('POST', '/pay/payroll/generate', { month: '2026-01' });
  assert.equal(jan.s, 200);
  const janList = (await call('GET', '/pay/payroll?month=2026-01')).j.items;
  assert.ok(!janList.find((x) => x.user.name !== 'Joined1Jan'), 'no slip before joining');
  for (const m of ['2025-13', '2026-00', 'abc', 5, null, {}]) assert.equal((await call('POST', '/pay/payroll/generate', { month: m })).s, 400, `month ${JSON.stringify(m)}`);
  assert.equal((await call('POST', '/pay/payroll/generate', { month: '2030-01' })).s, 400);
  // first period modes
  assert.equal((await call('PUT', '/pay/payroll-rules', { firstPeriod: 'full' })).s, 200);
  await call('POST', '/pay/payroll/generate', { month: '2026-11' });
  const full = (await call('GET', '/pay/payroll?month=2026-11')).j.items.find((x) => x.user.name === 'Joined16Nov');
  assert.equal(full.notEmployedDeduction, 0);
  assert.equal((await call('PUT', '/pay/payroll-rules', { cycleDay: 5 })).s, 409, 'cycle cannot change once payslips exist');
  assert.equal((await call('PUT', '/pay/payroll-rules', { firstPeriod: 'zzz' })).s, 400);
  assert.equal((await call('POST', `/pay/payslips/${full._id}/pay`, { method: 'cash' })).s, 200);
  assert.equal((await call('POST', `/pay/payslips/${full._id}/pay`, { method: 'cash' })).s, 409);
  // wrong types
  const draft = janList[0];
  assert.equal((await call('PATCH', `/pay/payslips/${draft._id}`, { items: 'x' })).s, 400);
  assert.equal((await call('PUT', `/pay/salaries/${a._id}`, { base: 1000, allowances: 'x' })).s, 400);
});

test('fees: parallel payments, parallel plans, plan below paid', { skip }, async () => {
  const s = (await call('POST', '/users', { role: 'student', name: 'Stu' })).j.user;
  const plan = { courseFee: 10000, installments: [], advance: { amount: 3000 } };
  const rs = await Promise.all([1, 2, 3, 4].map(() => call('PUT', `/pay/fees/${s._id}`, plan)));
  assert.ok(rs.every((r) => r.s === 200), JSON.stringify(rs.map((r) => r.j)));
  const led = (await call('GET', `/pay/fees/${s._id}`)).j;
  assert.equal(led.payments.length, 1, 'only one advance receipt');
  assert.equal(led.summary.paid, 3000);
  const pays = await Promise.all([call('POST', `/pay/fees/${s._id}/payments`, { amount: 7000 }), call('POST', `/pay/fees/${s._id}/payments`, { amount: 7000 })]);
  assert.deepEqual(pays.map((p) => p.s).sort(), [201, 400]);
  assert.equal((await call('GET', `/pay/fees/${s._id}`)).j.summary.paid, 10000);
  assert.equal((await call('PUT', `/pay/fees/${s._id}`, { courseFee: 3000 })).s, 409, 'plan cannot go below what is paid');
  const bad = [{ amount: 100, date: '2099-01-01' }, { amount: 1, date: '2026-02-31' }, { amount: -5 }, { amount: 'x' }];
  for (const b of bad) assert.equal((await call('POST', `/pay/fees/${s._id}/payments`, b)).s, 400, JSON.stringify(b));
  assert.equal((await call('PUT', `/pay/fees/${s._id}`, { courseFee: 10000, installments: 'x' })).s, 400);
  assert.equal((await call('PUT', `/pay/fees/${s._id}`, { courseFee: 10000, installments: [{ dueDate: '2099-01-01', amount: 10000 }] })).s, 400);
  // void gives the balance back
  const pid = led.payments[0]._id;
  assert.equal((await call('DELETE', `/pay/payments/${pid}`)).s, 200);
  assert.equal((await call('POST', `/pay/fees/${s._id}/payments`, { amount: 3000 })).s, 201);
});

test('passwords, tokens, limiter, validation', { skip }, async () => {
  const u = (await call('POST', '/users', { role: 'student', name: 'Pw' })).j.user;
  const email = u.email;
  const login = await call('POST', '/auth/login', { email, password: 'nz123' }, null);
  assert.equal(login.s, 200);
  tok.stu = login.j.token;
  assert.equal(login.j.user.mustChangePassword, true);
  assert.equal((await call('GET', '/auth/me', undefined, 'stu')).s, 200);
  const blocked = await call('GET', '/lms/courses', undefined, 'stu');
  assert.equal(blocked.s, 403);
  assert.equal(blocked.j.code, 'PASSWORD_CHANGE_REQUIRED');
  assert.equal((await call('GET', '/pay/my-fees', undefined, 'stu')).s, 403);
  assert.equal((await call('POST', '/auth/change-password', { currentPassword: 'nz123', newPassword: 'nz123' }, 'stu')).s, 400);
  assert.equal((await call('POST', '/auth/change-password', { currentPassword: 'nz123', newPassword: 12345678 }, 'stu')).s, 400);
  const ch = await call('POST', '/auth/change-password', { currentPassword: 'nz123', newPassword: 'MyNewPass9' }, 'stu');
  assert.equal(ch.s, 200);
  assert.ok(ch.j.token);
  assert.equal((await call('GET', '/auth/me', undefined, 'stu')).s, 401, 'the old token stops working');
  tok.stu = ch.j.token;
  assert.equal((await call('GET', '/auth/me', undefined, 'stu')).s, 200);
  assert.equal((await call('GET', '/lms/courses', undefined, 'stu')).s, 200);
  // admin reset: numbers and short text are refused
  for (const pw of [12, '1234567', {}, ['abcdefgh']]) assert.equal((await call('POST', `/users/${u._id}/reset-password`, { password: pw })).s, 400, JSON.stringify(pw));
  assert.equal((await call('POST', `/users/${u._id}/reset-password`, { password: 'Another123' })).s, 200);
  assert.equal((await call('GET', '/auth/me', undefined, 'stu')).s, 401);
  // login with objects
  assert.equal((await call('POST', '/auth/login', { email, password: { $ne: 1 } }, null)).s, 400);
  assert.equal((await call('POST', '/auth/login', { email: { $gt: '' }, password: 'x' }, null)).s, 400);
  // per-account limiter: rotating forwarded addresses do not help
  const codes = [];
  for (let i = 0; i < 12; i++) codes.push((await call('POST', '/auth/login', { email, password: `wrong${i}` }, null, { 'X-Forwarded-For': `9.9.9.${i}` })).s);
  assert.ok(codes.includes(429), codes.join());
  // spoofed edge headers are ignored outside Render
  const { clientIp } = await import('../src/utils/helpers.js');
  assert.equal(clientIp({ ip: '127.0.0.1', headers: { 'cf-connecting-ip': '1.2.3.4' } }), '127.0.0.1');
  // wrong types give 400, not 500
  const bad = [
    ['POST', '/crew/notices', { title: 5 }], ['POST', '/crew/notices', { title: { a: 1 } }], ['POST', '/crew/tasks', { title: 7, assignee: 'x' }],
    ['PUT', '/settings', { leaveQuota: null }], ['PUT', '/settings', { office: null }], ['PUT', '/settings', { office: { lat: 999, lng: 0 } }],
    ['POST', '/flow/clients', { name: 5 }], ['POST', '/flow/projects', { name: 5 }], ['PATCH', `/users/${u._id}`, { email: 'nonsense' }],
    ['PUT', '/settings', { holidays: [{ date: '2026-02-31' }] }], ['POST', '/attendance/manual', { user: u._id, date: '2026-02-31', status: 'absent', note: 'x' }],
  ];
  for (const [m, p, b] of bad) { const r = await call(m, p, b); assert.equal(r.s, 400, `${m} ${p} ${JSON.stringify(b)} -> ${r.s} ${r.j?.message}`); }
});

test('leaves: parallel requests, quota, impossible dates, audit', { skip }, async () => {
  const e = (await call('POST', '/users', { role: 'employee', name: 'Emp', joiningDate: '2026-01-01', password: 'EmpPass123' })).j.user;
  tok.emp = (await call('POST', '/auth/login', { email: e.email, password: 'EmpPass123' }, null)).j.token;
  const body = { type: 'casual', fromDate: '2027-03-01', toDate: '2027-03-03', reason: 'trip' };
  const rs = await Promise.all(Array.from({ length: 6 }, () => call('POST', '/leaves', body, 'emp')));
  assert.equal(rs.filter((r) => r.s === 201).length, 1, rs.map((r) => r.s).join());
  assert.equal((await call('POST', '/leaves', { type: 'casual', fromDate: '2027-04-01', toDate: '2027-05-01', reason: 'long' }, 'emp')).s, 400, 'over the 10 day quota');
  assert.equal((await call('POST', '/leaves', { type: 'casual', fromDate: '2026-13-01', toDate: '2026-13-02', reason: 'x' }, 'emp')).s, 400);
  assert.equal((await call('POST', '/leaves', { type: 'casual', fromDate: '2027-06-01', toDate: '2027-06-02', reason: 5 }, 'emp')).s, 400);
  const lv = (await call('GET', '/leaves?status=pending')).j.items[0];
  assert.equal((await call('PATCH', `/leaves/${lv._id}/review`, { status: 'approved' })).s, 200);
  // role change and deactivate are audited
  await call('PATCH', `/users/${e._id}`, { role: 'intern' });
  await call('POST', `/users/${e._id}/deactivate`);
  const log = (await call('GET', '/audit?limit=100')).j;
  const acts = (log.items || log.logs || []).map((x) => x.action);
  assert.ok(acts.includes('user.access'), acts.join());
  assert.ok(acts.includes('leave.review'));
});

test('deleting a person leaves nothing behind', { skip }, async () => {
  const { Competition } = await import('../src/models/Competition.js');
  const { Notification } = await import('../src/models/Notification.js');
  const a = (await call('POST', '/users', { role: 'student', name: 'A' })).j.user;
  const b = (await call('POST', '/users', { role: 'student', name: 'B' })).j.user;
  const c = (await call('POST', '/lms/competitions', { title: 'Cup', studentIds: [a._id, b._id] })).j.competition;
  await Notification.create({ user: a._id, title: 'x' });
  assert.equal((await call('DELETE', `/users/${a._id}?force=true`)).s, 200);
  const fresh = await Competition.findById(c._id);
  assert.equal(fresh.participants.length, 1);
  assert.equal(await Notification.countDocuments({ user: a._id }), 0);
  const sum = (await call('GET', '/lms/competitions')).j.items.find((x) => x._id === c._id);
  assert.equal(sum.participants, 1);
});

test('learn: parallel quiz submits, null grade, class notes, AI quiz', { skip }, async () => {
  const course = (await call('POST', '/lms/courses', { title: 'Web 101', status: 'published' })).j.course;
  await call('PATCH', `/lms/courses/${course._id}`, { status: 'published' });
  const st = (await call('POST', '/users', { role: 'student', name: 'Quiz Kid', password: 'QuizKid123' })).j.user;
  tok.kid = (await call('POST', '/auth/login', { email: st.email, password: 'QuizKid123' }, null)).j.token;
  await call('POST', `/lms/courses/${course._id}/enroll`, { studentIds: [st._id] });
  const qz = (await call('POST', `/lms/courses/${course._id}/quizzes`, { title: 'One go', maxAttempts: 1, questions: [{ type: 'mcq', text: '1+1?', options: ['1', '2'], correctIndex: 1 }] })).j.quiz;
  const sub = await Promise.all(Array.from({ length: 6 }, () => call('POST', `/lms/quizzes/${qz._id}/attempt`, { responses: [{ question: qz.questions[0]._id, choice: 1 }] }, 'kid')));
  assert.equal(sub.filter((r) => r.s === 201).length, 1, sub.map((r) => r.s).join());
  const { QuizAttempt } = await import('../src/models/lms.js');
  assert.equal(await QuizAttempt.countDocuments({ quiz: qz._id }), 1);

  const as = (await call('POST', `/lms/courses/${course._id}/assignments`, { title: 'HW', dueDate: '2026-02-31' }));
  assert.equal(as.s, 400, 'impossible due date');
  const a = (await call('POST', `/lms/courses/${course._id}/assignments`, { title: 'HW', dueDate: '2027-01-10', maxPoints: 10 })).j.assignment;
  assert.equal((await call('POST', `/lms/courses/${course._id}/assignments`, { title: 5 })).s, 400);
  const { Submission } = await import('../src/models/lms.js');
  const sdoc = await Submission.create({ assignment: a._id, course: course._id, student: st._id, text: 'done' });
  for (const g of [null, '', undefined]) assert.equal((await call('PATCH', `/lms/submissions/${sdoc._id}/grade`, { grade: g })).s, 400, `grade ${g}`);
  assert.equal((await call('PATCH', `/lms/submissions/${sdoc._id}/grade`, { grade: 7 })).s, 200);

  // class note lesson with a file the AI can read
  const up = await fetch(`${base}/api/lms/files?course=${course._id}&kind=lesson&name=board.png&type=image%2Fpng`, { method: 'POST', headers: { 'Content-Type': 'application/octet-stream', Authorization: `Bearer ${tok.admin}` }, body: Buffer.from('89504e470d0a1a0a', 'hex') });
  assert.equal(up.status, 201);
  const file = (await up.json()).file;
  const cur = await call('PUT', `/lms/courses/${course._id}/curriculum`, { sections: [{ title: 'Week 1', lessons: [{ title: 'HTML basics', type: 'class', classDate: '2026-12-12', content: 'Tags, attributes, links', files: [file] }] }] });
  assert.equal(cur.s, 200, cur.j?.message);
  const lesson = cur.j.course.sections[0].lessons[0];
  assert.equal(lesson.type, 'class');
  assert.equal(lesson.files.length, 1);
  assert.equal((await call('PUT', `/lms/courses/${course._id}/curriculum`, { sections: [{ title: 'W', lessons: [{ title: 'x', type: 'class', classDate: '2026-02-31' }] }] })).s, 400);
  assert.equal((await call('PUT', `/lms/courses/${course._id}/curriculum`, { sections: [null] })).s, 400);
  const dl = await fetch(`${base}/api/lms/files/${file.file}`, { headers: { Authorization: `Bearer ${tok.kid}` } });
  assert.equal(dl.status, 200, 'an enrolled student can download the class file');
  // AI quiz: a student may not use it; without a key the teacher gets a clear message
  delete process.env.GEMINI_API_KEY;
  assert.equal((await call('POST', `/lms/courses/${course._id}/ai-quiz`, { lessonId: lesson._id }, 'kid')).s, 403);
  assert.equal((await call('POST', `/lms/courses/${course._id}/ai-quiz`, { lessonId: lesson._id, count: 99 })).s, 400);
  assert.equal((await call('POST', `/lms/courses/${course._id}/ai-quiz`, {})).s, 400);
  assert.equal((await call('POST', `/lms/courses/${course._id}/ai-quiz`, { lessonId: lesson._id, count: 5 })).s, 503);
});

test('payroll: absent days are flagged, the admin decides what is deducted', { skip }, async () => {
  const Leave = (await import('../src/models/Leave.js')).Leave;
  const u = (await call('POST', '/users', { role: 'employee', name: 'Flagged Person', joiningDate: '2026-01-01', password: 'pass12345' })).j.user;
  assert.equal((await call('PUT', `/pay/salaries/${u._id}`, { base: 30000 })).s, 200);
  const mkLeave = (date, status) => Leave.create({ user: u._id, type: 'casual', fromDate: date, toDate: date, reason: 'test', status });
  await mkLeave('2026-11-10', 'approved'); // excused
  await mkLeave('2026-11-11', 'pending'); // waits for a decision
  await mkLeave('2026-11-12', 'rejected'); // refused but the person stayed away
  assert.equal((await call('POST', '/pay/payroll/generate', { month: '2026-11' })).s, 200);
  let slip = (await call('GET', '/pay/payroll?month=2026-11')).j.items.find((x) => x.user.name === 'Flagged Person');
  const dates = slip.absentDetails.map((d) => d.date);
  assert.ok(!dates.includes('2026-11-10'), 'approved leave is never flagged');
  assert.ok(!dates.includes('2026-11-11'), 'a pending leave is not flagged yet');
  assert.ok(slip.holdDates.includes('2026-11-11'));
  assert.equal(slip.absentDetails.find((d) => d.date === '2026-11-12').reason, 'rejected');
  assert.equal(slip.absentDetails.find((d) => d.date !== '2026-11-12').reason, 'no-leave');
  assert.equal(slip.absentDeduction, 0, 'nothing is deducted automatically');
  assert.equal(slip.net, 30000);
  // the admin ticks one day
  const bad = await call('PATCH', `/pay/payslips/${slip._id}`, { items: [], deductDates: ['2026-11-10'] });
  assert.equal(bad.s, 400, 'only flagged days can be ticked');
  const ok = await call('PATCH', `/pay/payslips/${slip._id}`, { items: [], deductDates: ['2026-11-12'] });
  assert.equal(ok.s, 200);
  const perDay = Math.round(30000 / slip.workingDays);
  assert.equal(ok.j.payslip.absentDeduction, perDay);
  assert.equal(ok.j.payslip.net, 30000 - perDay);
  // refreshing the draft keeps the admin's choice
  await call('POST', '/pay/payroll/generate', { month: '2026-11' });
  slip = (await call('GET', '/pay/payroll?month=2026-11')).j.items.find((x) => x.user.name === 'Flagged Person');
  assert.deepEqual(slip.deductDates, ['2026-11-12']);
  assert.equal(slip.net, 30000 - perDay);
  // un-tick it again
  const cleared = await call('PATCH', `/pay/payslips/${slip._id}`, { items: [], deductDates: [] });
  assert.equal(cleared.j.payslip.net, 30000);
  // paid slips are locked
  assert.equal((await call('POST', `/pay/payslips/${slip._id}/pay`, { method: 'cash' })).s, 200);
  assert.equal((await call('PATCH', `/pay/payslips/${slip._id}`, { items: [], deductDates: ['2026-11-12'] })).s, 409);
});

test('letters: many warnings can be issued, not just one', { skip }, async () => {
  const a = (await call('POST', '/users', { role: 'employee', name: 'Warn A', password: 'pass12345' })).j.user;
  const b = (await call('POST', '/users', { role: 'employee', name: 'Warn B', password: 'pass12345' })).j.user;
  const body = (u) => ({ type: 'warning', userId: u._id, severity: 'warning', subject: 'Attendance', reason: 'Late several times this month, please improve.' });
  for (const u of [a, b, a]) assert.equal((await call('POST', '/docs/letters', body(u))).s, 201);
});

test('login limiter: successful sign-ins never lock a shared WiFi out; CORS refusal is a 403', { skip }, async () => {
  const u = (await call('POST', '/users', { role: 'student', name: 'Shared Wifi', password: 'pass12345' })).j.user;
  const codes = [];
  for (let i = 0; i < 40; i += 1) codes.push((await call('POST', '/auth/login', { email: u.email, password: 'pass12345' }, null)).s);
  assert.ok(codes.every((c) => c === 200), `statuses: ${[...new Set(codes)]}`);
  const r = await call('GET', '/health', undefined, null, { Origin: 'https://evil.example' });
  assert.equal(r.s, 403);
});

test('backup keeps authors and no secrets; library is limited to what a person may open; batch names ignore case; deleting is audited', { skip }, async () => {
  const emp = (await call('POST', '/users', { role: 'employee', name: 'Lib Emp', password: 'pass12345' })).j.user;
  tok.libemp = (await call('POST', '/auth/login', { email: emp.email, password: 'pass12345' }, null)).j.token;
  await call('POST', '/crew/notices', { title: 'Backup notice', body: 'x', audience: 'everyone' });
  const bk = await call('GET', '/more/backup');
  assert.equal(bk.s, 200);
  const notice = bk.j.notices.find((n) => n.title === 'Backup notice');
  assert.ok(notice && notice.author, 'who wrote a notice survives the backup');
  assert.ok(!JSON.stringify(bk.j.users).includes('$2'), 'no password hashes in a backup');
  assert.ok(Array.isArray(bk.j.auditlogs), 'the audit trail is part of the backup');
  const course = (await call('POST', '/lms/courses', { title: 'Library Course' })).j.course;
  await call('PUT', `/lms/courses/${course._id}/curriculum`, { sections: [{ title: 'S', lessons: [{ title: 'L', type: 'reading', content: 'ZEBRAWORD secret lesson' }] }] });
  assert.equal((await call('GET', '/more/library?q=ZEBRAWORD')).j.rows.length, 1, 'admin finds it');
  assert.equal((await call('GET', '/more/library?q=ZEBRAWORD', undefined, 'libemp')).j.rows.length, 0, 'staff who do not teach it do not');
  assert.equal((await call('POST', `/lms/courses/${course._id}/batches`, { name: 'Morning' })).s, 201);
  assert.equal((await call('POST', `/lms/courses/${course._id}/batches`, { name: 'morning' })).s, 409);
  const gone = (await call('POST', '/users', { role: 'student', name: 'To Delete', password: 'pass12345' })).j.user;
  assert.equal((await call('DELETE', `/users/${gone._id}`)).s, 200);
  const au = await call('GET', '/audit?action=user.delete');
  assert.ok(au.j.items.some((i) => /To Delete/.test(i.summary)), 'permanent deletion is written to the audit log');
});

test('portfolio: facts from records, privacy switches, saved link, admin can turn a page off', { skip }, async () => {
  const mkTok = async (u, key) => { tok[key] = (await call('POST', '/auth/login', { email: u.email, password: 'pass12345' }, null)).j.token; };
  const stu = (await call('POST', '/users', { role: 'student', name: 'Folio Student', password: 'pass12345' })).j.user;
  await mkTok(stu, 'folio');
  const course = (await call('POST', '/lms/courses', { title: 'Folio Course (FC)', category: 'Web Development' })).j.course;
  await call('PUT', `/lms/courses/${course._id}/curriculum`, { sections: [{ title: 'S', lessons: [{ title: 'L1', type: 'reading', content: 'x' }, { title: 'L2', type: 'reading', content: 'y' }] }] });
  await call('PATCH', `/lms/courses/${course._id}`, { status: 'published' });
  await call('POST', `/lms/courses/${course._id}/enroll`, { studentIds: [stu._id] });
  const lessons = (await call('GET', `/lms/courses/${course._id}`)).j.course.sections[0].lessons;
  for (const l of lessons) await call('POST', `/lms/courses/${course._id}/progress`, { lessonId: l._id }, 'folio');
  const quiz = (await call('POST', `/lms/courses/${course._id}/quizzes`, { title: 'Folio quiz', questions: [{ type: 'mcq', text: 'q', options: ['a', 'b'], correctIndex: 1, points: 1 }] })).j.quiz;
  await call('POST', `/lms/quizzes/${quiz._id}/attempt`, { responses: [{ question: quiz.questions[0]._id, choice: 1 }] }, 'folio');
  const asg = (await call('POST', `/lms/courses/${course._id}/assignments`, { title: 'Folio task', maxPoints: 20 })).j.assignment;
  await call('POST', `/lms/assignments/${asg._id}/submit`, { text: 'done' }, 'folio');
  const sub = (await call('GET', `/lms/assignments/${asg._id}/submissions`)).j.items[0];
  assert.equal((await call('PATCH', `/lms/submissions/${sub._id}/grade`, { grade: 15 })).s, 200);

  // what the system knows (nothing is public yet)
  const a = (await call('GET', '/more/profile/academics', undefined, 'folio')).j;
  assert.equal(a.facts.courses[0].percent, 100);
  assert.equal(a.facts.courses[0].completed, true);
  assert.equal(a.facts.certificates.length, 1);
  assert.equal(a.facts.quiz.percent, 100);
  assert.equal(a.facts.assignments.percent, 75);
  assert.equal(a.facts.attendance, null);
  assert.ok(!/quiz|certificate/i.test(a.draft.bio), 'nothing ticked, so nothing is mentioned');
  const d2 = (await call('GET', '/more/profile/academics?use=quiz,assignments', undefined, 'folio')).j;
  assert.match(d2.draft.bio, /quiz average of 100%/);
  assert.match(d2.aiFacts, /Assignment average: 75%/);
  assert.ok(!/certificate/i.test(d2.draft.bio));

  // save: links that are not web addresses are reported, the rest is kept
  const saved = await call('POST', '/more/profile', { on: true, headline: 'Dev', bio: 'Hello', skills: ['js'], links: ['https://github.com/folio', 'javascript:alert(1)'], show: { courses: true, quiz: true, certificates: 'yes' }, indexable: false }, 'folio');
  assert.equal(saved.s, 200);
  assert.equal(saved.j.ignored, 1);
  assert.deepEqual(saved.j.profile.links, ['https://github.com/folio']);
  assert.equal(saved.j.profile.show.certificates, false, 'only a real true counts');
  const mine = (await call('GET', '/more/profile', undefined, 'folio')).j.profile;
  assert.equal(mine.slug, saved.j.profile.slug, 'the link can be shown again later');

  // the public page: no login, only what was ticked
  const pub = await call('GET', `/public/portfolio/${mine.slug}`, undefined, null);
  assert.equal(pub.s, 200);
  assert.deepEqual(Object.keys(pub.j.academics).sort(), ['courses', 'quiz']);
  assert.equal(pub.j.academics.quiz.percent, 100);
  assert.equal(pub.j.indexable, false);
  assert.ok(!JSON.stringify(pub.j).includes('NZC-'), 'certificate codes stay private until ticked');
  await call('POST', '/more/profile', { on: true, headline: 'Dev', bio: 'Hello', skills: [], links: [], show: { certificates: true, attendance: true } }, 'folio');
  const pub2 = (await call('GET', `/public/portfolio/${mine.slug}`, undefined, null)).j;
  assert.deepEqual(Object.keys(pub2.academics), ['certificates'], 'attendance is ticked but there are no classes, so it is left out');
  assert.match(pub2.academics.certificates[0].code, /^NZ/);
  await call('POST', '/more/profile', { on: true, headline: 'Dev', bio: 'Hello', skills: [], links: [], show: {} }, 'folio');
  assert.deepEqual((await call('GET', `/public/portfolio/${mine.slug}`, undefined, null)).j.academics, {});

  // admin: list, turn off, turn on
  assert.equal((await call('GET', '/more/profiles', undefined, 'folio')).s, 403);
  assert.equal((await call('POST', `/more/profiles/${stu._id}/block`, { blocked: true }, 'folio')).s, 403);
  const list = (await call('GET', '/more/profiles?q=Folio')).j.rows;
  assert.ok(list.some((r) => r.user.name === 'Folio Student' && r.on && !r.blocked));
  assert.equal((await call('POST', `/more/profiles/${stu._id}/block`, { blocked: true, reason: 'Wrong claims' })).s, 200);
  assert.equal((await call('GET', `/public/portfolio/${mine.slug}`, undefined, null)).s, 404, 'a turned-off page is gone for visitors');
  const after = (await call('GET', '/more/profile', undefined, 'folio')).j.profile;
  assert.equal(after.blocked, true);
  assert.equal(after.blockedReason, 'Wrong claims');
  const saveWhileBlocked = await call('POST', '/more/profile', { on: true, headline: 'Dev', bio: 'Hello', skills: [], links: [], show: {} }, 'folio');
  assert.equal(saveWhileBlocked.j.profile.blocked, true, 'saving again does not lift the admin switch');
  assert.equal((await call('GET', `/public/portfolio/${mine.slug}`, undefined, null)).s, 404);
  assert.equal((await call('POST', `/more/profiles/${stu._id}/block`, { blocked: false })).s, 200);
  assert.equal((await call('GET', `/public/portfolio/${mine.slug}`, undefined, null)).s, 200);
  const au = (await call('GET', '/audit?action=profile.block')).j.items;
  assert.ok(au.some((i) => /Folio Student/.test(i.summary)));
  assert.equal((await call('POST', `/more/profiles/${(await call('POST', '/users', { role: 'student', name: 'No Profile', password: 'pass12345' })).j.user._id}/block`, { blocked: true })).s, 404);
});

test('lesson links: only web addresses are accepted (no javascript: links)', { skip }, async () => {
  const course = (await call('POST', '/lms/courses', { title: 'Link safety' })).j.course;
  const put = (url) => call('PUT', `/lms/courses/${course._id}/curriculum`, { sections: [{ title: 'S', lessons: [{ title: 'L', type: 'link', url }] }] });
  assert.equal((await put('javascript:alert(1)')).s, 400);
  assert.equal((await put('JAVASCRIPT:alert(1)')).s, 400);
  assert.equal((await put('data:text/html,<script>1</script>')).s, 400);
  assert.equal((await put('ftp://files.example.com/a')).s, 400);
  assert.equal((await put('https://www.youtube.com/watch?v=abc')).s, 200);
  assert.equal((await put('')).s, 200);
});

test('check-in message uses the same 12-hour clock as the app', { skip }, async () => {
  const u = (await call('POST', '/users', { role: 'employee', name: 'Clock Person', joiningDate: '2026-01-01', password: 'pass12345' })).j.user;
  tok.clock = (await call('POST', '/auth/login', { email: u.email, password: 'pass12345' }, null)).j.token;
  const r = await call('POST', '/attendance/check-in', {}, 'clock');
  assert.equal(r.s, 200);
  assert.match(r.j.message, /^Checked in at \d{1,2}:\d{2} (am|pm)$/);
});

test('teardown', { skip }, async () => {
  await mongoose.connection.dropDatabase();
  await mongoose.disconnect();
  server.close();
});
