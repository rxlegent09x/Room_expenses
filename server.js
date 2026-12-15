require('node:process');
const path = require('path');
const express = require('express');
const { MongoClient } = require('mongodb');

const PORT = process.env.PORT || 3000;
const MONGO_URI = process.env.MONGO_URI || 'mongodb://127.0.0.1:27017';
const DB_NAME = process.env.DB_NAME || 'room_expenses';

const app = express();
app.set('view engine', 'ejs');
app.set('views', path.join(__dirname, 'views'));
app.use(express.urlencoded({ extended: true }));
app.use(express.static(path.join(__dirname, 'public')));

let db, members, items, history, meta;

// ---------- helpers ----------
const r6 = (n) => Math.round(n * 1e6) / 1e6;
const todayIST = () => new Date(Date.now() + 5.5 * 3600 * 1000).toISOString().slice(0, 10);
const addDays = (iso, n) => {
  const d = new Date(iso + 'T00:00:00Z');
  d.setUTCDate(d.getUTCDate() + n);
  return d.toISOString().slice(0, 10);
};
const fmtDate = (iso) =>
  iso ? new Date(iso + 'T00:00:00Z').toLocaleDateString('en-IN', { day: '2-digit', month: 'short', year: 'numeric', timeZone: 'UTC' }) : '';
const fmtMoney = (n) =>
  '₹' + (Number(n) || 0).toLocaleString('en-IN', { minimumFractionDigits: 2, maximumFractionDigits: 2 });

app.locals.fmtDate = fmtDate;
app.locals.fmtMoney = fmtMoney;

const toList = (v) => (v === undefined ? [] : Array.isArray(v) ? v : [v]);
const back = (res, to, kind, text) => res.redirect(`${to}?${kind}=${encodeURIComponent(text)}`);

// Split paise-exactly so shares always add up to the total.
function splitEqually(total, n) {
  const paise = Math.round(total * 100);
  const base = Math.floor(paise / n);
  const rem = paise - base * n;
  return Array.from({ length: n }, (_, i) => (base + (i < rem ? 1 : 0)) / 100);
}

// Apply a balance change and log it in history (the "mini bank" ledger).
async function postTransaction({ memberId, type, kind, amount, date, remarks }) {
  const signed = type === 'credit' ? amount : -amount;
  const res = await members.findOneAndUpdate(
    { id: memberId },
    {
      $inc: { balance: signed, [type === 'credit' ? 'credits' : 'debits']: amount },
      $set: { lastUpdated: date },
    },
    { returnDocument: 'after' }
  );
  const m = res && (res.value !== undefined ? res.value : res);
  if (!m) throw new Error('Member not found');
  await members.updateOne({ id: memberId }, { $set: { balance: r6(m.balance), debits: r6(m.debits), credits: r6(m.credits) } });
  await history.insertOne({
    at: new Date(),
    date,
    memberId,
    name: m.name,
    type,
    kind,
    amount,
    remarks: remarks || '',
    balanceAfter: r6(m.balance),
  });
}

// ---------- seed (from the sheet) ----------
async function seed() {
  if ((await members.countDocuments()) > 0) return;
  const D = '2026-12-10';
  await members.insertMany([
    { id: 1, name: 'Biswajit', balance: 1000, lastUpdated: D, debits: 0, credits: 1000, remarks: '' },
    { id: 2, name: 'Raj Kishor', balance: 1643.333333, lastUpdated: D, debits: 416.6666667, credits: 2060, remarks: '' },
    { id: 3, name: 'Baburu', balance: 1583.333333, lastUpdated: D, debits: 416.6666667, credits: 2000, remarks: '' },
    { id: 4, name: 'Rudra', balance: 1583.333333, lastUpdated: D, debits: 416.6666667, credits: 2000, remarks: '' },
  ]);
  await meta.updateOne({ _id: 'period' }, { $set: { from: '2026-12-10', to: '2027-01-01' } }, { upsert: true });

  const rows = [];
  for (let i = 0; i < 31; i++) {
    const date = addDays('2026-12-10', i);
    rows.push({ date, total: 0, each: 0, contri: 3, contributors: [2, 3, 4], shares: [], item: '', status: 'Not Yet' });
  }
  rows[0] = { ...rows[0], total: 1250, each: 1250 / 3, shares: [1250 / 3, 1250 / 3, 1250 / 3], item: 'Rice 🍚', status: 'Paid' };
  await items.insertMany(rows);

  const at = new Date('2026-12-10T00:00:00Z');
  const credits = [[1, 'Biswajit', 1000], [2, 'Raj Kishor', 2060], [3, 'Baburu', 2000], [4, 'Rudra', 2000]];
  const hist = credits.map(([memberId, name, amount]) => ({
    at, date: D, memberId, name, type: 'credit', kind: 'deposit', amount, remarks: 'Opening deposit', balanceAfter: amount,
  }));
  for (const [memberId, name, bal] of [[2, 'Raj Kishor', 1643.333333], [3, 'Baburu', 1583.333333], [4, 'Rudra', 1583.333333]]) {
    hist.push({ at, date: D, memberId, name, type: 'debit', kind: 'expense', amount: 416.6666667, remarks: 'Rice 🍚', balanceAfter: bal });
  }
  await history.insertMany(hist);
  console.log('Seeded database from sheet data');
}

// ---------- routes ----------
app.get('/', async (req, res) => {
  const list = await members.find().sort({ id: 1 }).toArray();
  const period = (await meta.findOne({ _id: 'period' })) || {};
  const sum = (k) => list.reduce((s, m) => s + (m[k] || 0), 0);
  res.render('index', {
    page: 'balance', members: list, period,
    totals: { balance: sum('balance'), debits: sum('debits'), credits: sum('credits') },
    msg: req.query.msg, err: req.query.err,
  });
});

app.post('/members', async (req, res) => {
  const name = (req.body.name || '').trim();
  const opening = parseFloat(req.body.opening || '0') || 0;
  if (!name) return back(res, '/', 'err', 'Name is required');
  const last = await members.find().sort({ id: -1 }).limit(1).toArray();
  const id = last.length ? last[0].id + 1 : 1;
  const date = todayIST();
  await members.insertOne({ id, name, balance: 0, lastUpdated: date, debits: 0, credits: 0, remarks: '' });
  if (opening > 0) await postTransaction({ memberId: id, type: 'credit', kind: 'deposit', amount: opening, date, remarks: 'Opening deposit' });
  back(res, '/', 'msg', `${name} added`);
});

app.post('/members/:id/remarks', async (req, res) => {
  await members.updateOne({ id: +req.params.id }, { $set: { remarks: (req.body.remarks || '').trim() } });
  back(res, '/', 'msg', 'Remarks saved');
});

app.post('/bank/:action', async (req, res) => {
  const action = req.params.action; // deposit | withdraw
  if (!['deposit', 'withdraw'].includes(action)) return res.status(404).send('Not found');
  const memberId = +req.body.memberId;
  const amount = Math.round((parseFloat(req.body.amount) || 0) * 100) / 100;
  if (!(amount > 0)) return back(res, '/', 'err', 'Enter an amount greater than 0');
  const m = await members.findOne({ id: memberId });
  if (!m) return back(res, '/', 'err', 'Pick a member');
  if (action === 'withdraw' && amount > m.balance + 0.005) return back(res, '/', 'err', `${m.name} only has ${fmtMoney(m.balance)}`);
  await postTransaction({
    memberId, type: action === 'deposit' ? 'credit' : 'debit', kind: action, amount,
    date: todayIST(), remarks: (req.body.remarks || '').trim(),
  });
  back(res, '/', 'msg', `${action === 'deposit' ? 'Deposited' : 'Withdrew'} ${fmtMoney(amount)} for ${m.name}`);
});

app.post('/period', async (req, res) => {
  await meta.updateOne({ _id: 'period' }, { $set: { from: req.body.from, to: req.body.to } }, { upsert: true });
  back(res, '/', 'msg', 'Period updated');
});

// Item list (daily expenses)
app.get('/items', async (req, res) => {
  const [list, mem] = await Promise.all([items.find().sort({ date: 1 }).toArray(), members.find().sort({ id: 1 }).toArray()]);
  const paid = list.filter((i) => i.status === 'Paid');
  res.render('items', {
    page: 'items', items: list, members: mem, today: todayIST(),
    totalSpent: paid.reduce((s, i) => s + i.total, 0), paidDays: paid.length,
    msg: req.query.msg, err: req.query.err,
  });
});

app.post('/items/:date/expense', async (req, res) => {
  const date = req.params.date;
  const total = Math.round((parseFloat(req.body.total) || 0) * 100) / 100;
  const ids = toList(req.body.contributors).map(Number);
  const item = (req.body.item || '').trim();
  const row = await items.findOne({ date });
  if (!row) return back(res, '/items', 'err', 'Day not found');
  if (row.status === 'Paid') return back(res, '/items', 'err', 'Already paid. Undo it first to edit.');
  if (!(total > 0)) return back(res, '/items', 'err', 'Enter a total greater than 0');
  if (!ids.length) return back(res, '/items', 'err', 'Pick at least one contributor');
  if (!item) return back(res, '/items', 'err', 'Enter the item(s) bought');

  const shares = splitEqually(total, ids.length);
  for (let i = 0; i < ids.length; i++) {
    await postTransaction({ memberId: ids[i], type: 'debit', kind: 'expense', amount: shares[i], date, remarks: item });
  }
  await items.updateOne({ date }, { $set: { total, each: total / ids.length, contri: ids.length, contributors: ids, shares, item, status: 'Paid' } });
  back(res, '/items', 'msg', `${fmtDate(date)}: ${fmtMoney(total)} split between ${ids.length}`);
});

app.post('/items/:date/undo', async (req, res) => {
  const date = req.params.date;
  const row = await items.findOne({ date });
  if (!row || row.status !== 'Paid') return back(res, '/items', 'err', 'Nothing to undo');
  for (let i = 0; i < row.contributors.length; i++) {
    await postTransaction({
      memberId: row.contributors[i], type: 'credit', kind: 'undo', amount: row.shares[i], date: todayIST(),
      remarks: `Reversal: ${row.item} (${fmtDate(date)})`,
    });
    // credits are for deposits only; undo should lower debits instead
    await members.updateOne({ id: row.contributors[i] }, { $inc: { credits: -row.shares[i], debits: -row.shares[i] } });
  }
  await items.updateOne({ date }, { $set: { total: 0, each: 0, shares: [], item: '', status: 'Not Yet' } });
  back(res, '/items', 'msg', `${fmtDate(date)} reverted`);
});

// Change the date of a day row (keeps history in sync for paid days)
app.post('/items/:date/date', async (req, res) => {
  const oldDate = req.params.date;
  const newDate = (req.body.date || '').trim();
  if (!/^\d{4}-\d{2}-\d{2}$/.test(newDate) || isNaN(new Date(newDate + 'T00:00:00Z'))) {
    return back(res, '/items', 'err', 'Pick a valid date');
  }
  if (newDate === oldDate) return res.redirect('/items');
  const row = await items.findOne({ date: oldDate });
  if (!row) return back(res, '/items', 'err', 'Day not found');
  if (await items.findOne({ date: newDate })) {
    return back(res, '/items', 'err', `${fmtDate(newDate)} already exists in the list`);
  }
  await items.updateOne({ date: oldDate }, { $set: { date: newDate } });
  if (row.status === 'Paid') {
    await history.updateMany(
      { date: oldDate, kind: 'expense', remarks: row.item, memberId: { $in: row.contributors } },
      { $set: { date: newDate } }
    );
  }
  back(res, '/items', 'msg', `Date changed to ${fmtDate(newDate)}`);
});

const isIso = (s) => /^\d{4}-\d{2}-\d{2}$/.test(s || '') && !isNaN(new Date(s + 'T00:00:00Z'));
const daysBetween = (a, b) => Math.round((new Date(b + 'T00:00:00Z') - new Date(a + 'T00:00:00Z')) / 86400000);

// Excel-style fill: add many dates at once (start, then end date or count, with a step)
app.post('/items/fill', async (req, res) => {
  const start = (req.body.start || '').trim();
  const step = Math.min(Math.max(parseInt(req.body.step) || 1, 1), 365);
  if (!isIso(start)) return back(res, '/items', 'err', 'Pick a valid start date');
  let count;
  if (isIso((req.body.end || '').trim())) {
    count = Math.floor(daysBetween(start, req.body.end.trim()) / step) + 1;
  } else {
    count = parseInt(req.body.count) || 0;
  }
  if (count < 1) return back(res, '/items', 'err', 'End date must be on/after the start date (or give a count)');
  if (count > 366) return back(res, '/items', 'err', 'Max 366 dates at a time');

  const existing = new Set((await items.find({}, { projection: { date: 1 } }).toArray()).map((r) => r.date));
  const defaults = (await members.find({ id: { $ne: 1 } }).sort({ id: 1 }).toArray()).map((m) => m.id);
  const rows = [];
  for (let i = 0; i < count; i++) {
    const date = addDays(start, i * step);
    if (existing.has(date)) continue;
    rows.push({ date, total: 0, each: 0, contri: defaults.length, contributors: defaults, shares: [], item: '', status: 'Not Yet' });
  }
  if (rows.length) await items.insertMany(rows);
  back(res, '/items', 'msg', `Added ${rows.length} date(s)` + (count - rows.length ? `, skipped ${count - rows.length} that already existed` : ''));
});

// Shift selected dates by +/- N days (all dates if none selected)
app.post('/items/shift', async (req, res) => {
  const n = parseInt(req.body.days);
  if (!n) return back(res, '/items', 'err', 'Enter days to shift, e.g. 1 or -1');
  let selected = toList(req.body.dates).filter(isIso);
  const all = await items.find().sort({ date: 1 }).toArray();
  const taken = new Set(all.map((r) => r.date));
  if (!selected.length) selected = all.map((r) => r.date);
  selected.sort();
  if (n > 0) selected.reverse(); // move the far end first so nothing collides
  let moved = 0, skipped = 0;
  for (const oldDate of selected) {
    const newDate = addDays(oldDate, n);
    if (taken.has(newDate)) { skipped++; continue; }
    const row = all.find((r) => r.date === oldDate);
    if (!row) continue;
    await items.updateOne({ date: oldDate }, { $set: { date: newDate } });
    if (row.status === 'Paid') {
      await history.updateMany(
        { date: oldDate, kind: 'expense', remarks: row.item, memberId: { $in: row.contributors } },
        { $set: { date: newDate } }
      );
    }
    taken.delete(oldDate); taken.add(newDate); moved++;
  }
  back(res, '/items', 'msg', `Shifted ${moved} date(s) by ${n} day(s)` + (skipped ? `, ${skipped} skipped (target date already exists)` : ''));
});

// Delete selected unpaid dates
app.post('/items/delete', async (req, res) => {
  const dates = toList(req.body.dates).filter(isIso);
  if (!dates.length) return back(res, '/items', 'err', 'Tick the dates to delete first');
  const r = await items.deleteMany({ date: { $in: dates }, status: { $ne: 'Paid' } });
  const kept = dates.length - r.deletedCount;
  back(res, '/items', 'msg', `Deleted ${r.deletedCount} date(s)` + (kept ? `, ${kept} paid date(s) kept (undo them first)` : ''));
});

app.post('/items/extend', async (req, res) => {
  const n = Math.min(Math.max(parseInt(req.body.days) || 7, 1), 60);
  const last = await items.find().sort({ date: -1 }).limit(1).toArray();
  const start = last.length ? addDays(last[0].date, 1) : todayIST();
  const defaults = (await members.find({ id: { $ne: 1 } }).sort({ id: 1 }).toArray()).map((m) => m.id);
  const rows = Array.from({ length: n }, (_, i) => ({
    date: addDays(start, i), total: 0, each: 0, contri: defaults.length, contributors: defaults, shares: [], item: '', status: 'Not Yet',
  }));
  await items.insertMany(rows);
  back(res, '/items', 'msg', `Added ${n} days`);
});

// History
app.get('/history', async (req, res) => {
  const q = {};
  if (req.query.member) q.memberId = +req.query.member;
  const [list, mem] = await Promise.all([
    history.find(q).sort({ at: -1, _id: -1 }).limit(300).toArray(),
    members.find().sort({ id: 1 }).toArray(),
  ]);
  res.render('history', { page: 'history', history: list, members: mem, selected: req.query.member || '' });
});

// Settlement
app.get('/settlement', async (req, res) => {
  const [mem, period] = await Promise.all([members.find().sort({ id: 1 }).toArray(), meta.findOne({ _id: 'period' })]);
  const pending = await items.countDocuments({ status: 'Not Yet' });
  res.render('settlement', {
    page: 'settlement', members: mem, period: period || {}, pending,
    pool: mem.reduce((s, m) => s + m.balance, 0), msg: req.query.msg, err: req.query.err,
  });
});

app.post('/settlement/:id', async (req, res) => {
  const m = await members.findOne({ id: +req.params.id });
  if (!m) return back(res, '/settlement', 'err', 'Member not found');
  if (m.balance <= 0.005) return back(res, '/settlement', 'err', `${m.name} has nothing to return`);
  await postTransaction({ memberId: m.id, type: 'debit', kind: 'settlement', amount: r6(m.balance), date: todayIST(), remarks: 'Settlement payout' });
  back(res, '/settlement', 'msg', `Paid out ${fmtMoney(m.balance)} to ${m.name}`);
});

// ---------- start ----------
(async () => {
  const client = new MongoClient(MONGO_URI);
  await client.connect();
  db = client.db(DB_NAME);
  members = db.collection('members');
  items = db.collection('items');
  history = db.collection('history');
  meta = db.collection('meta');
  await items.createIndex({ date: 1 }, { unique: true });
  await members.createIndex({ id: 1 }, { unique: true });
  await seed();
  app.listen(PORT, () => console.log(`Room expenses running on http://localhost:${PORT}`));
})().catch((e) => {
  console.error('Failed to start:', e.message);
  process.exit(1);
});
