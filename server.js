const QRCode = require('qrcode'), express = require('express'), Database = require('better-sqlite3'), bcrypt = require('bcryptjs'),
  helmet = require('helmet'), rateLimit = require('express-rate-limit'),
  fs = require('fs'), path = require('path'), crypto = require('crypto');

const PROD = process.env.NODE_ENV === 'production';
if (PROD && !process.env.JWT_SECRET) throw new Error('JWT_SECRET is required in production');
const SECRET = process.env.JWT_SECRET || 'dev-only-secret';
const OFFICE = process.env.OFFICE_NAME || 'Main Office', VAN_SEATS = 14, CANCEL_CUTOFF_MS = 2 * 3600e3;
// All schedule logic uses UTC+08:00 (Philippines, Singapore, Kuala Lumpur)
const phMin = d => { const p = new Date(d.getTime() + 8 * 3600e3); return p.getUTCHours() * 60 + p.getUTCMinutes(); };
const phDate = d => new Date(d.getTime() + 8 * 3600e3).toISOString().slice(0, 10);
const phDow = d => new Date(d.getTime() + 8 * 3600e3).getUTCDay(); // 0 Sun ... 6 Sat; the shuttle runs Mon-Fri only
const dayStart = date => new Date(Date.parse(`${date}T00:00:00+08:00`)).toISOString();
const dayEnd = date => new Date(Date.parse(`${date}T00:00:00+08:00`) + 86400e3).toISOString();
const atHour = (date, h) => new Date(Date.parse(`${date}T${String(h).padStart(2, '0')}:00:00+08:00`)).toISOString();

// ---------- Database ----------
const db = new Database(process.env.DB_PATH || path.join(__dirname, 'shuttle.db'));
db.pragma('journal_mode = WAL'); db.pragma('foreign_keys = ON');
const hadTitles = !!db.prepare("SELECT 1 FROM sqlite_master WHERE name = 'special_titles'").get();
db.exec(fs.readFileSync(path.join(__dirname, 'schema.sql'), 'utf8'));
if (db.prepare("SELECT 1 FROM pragma_table_info('users') WHERE name = 'email'").get()) db.exec('ALTER TABLE users RENAME COLUMN email TO username'); // upgrade: old accounts keep their old sign-in text as the username
if (!db.prepare("SELECT 1 FROM pragma_table_info('users') WHERE name = 'must_change'").get()) db.exec('ALTER TABLE users ADD COLUMN must_change INTEGER NOT NULL DEFAULT 0');
if (!db.prepare("SELECT 1 FROM pragma_table_info('bookings') WHERE name = 'cancel_reason'").get()) db.exec('ALTER TABLE bookings ADD COLUMN cancel_reason TEXT');
if (!db.prepare("SELECT 1 FROM pragma_table_info('errands') WHERE name = 'cancel_reason'").get()) db.exec('ALTER TABLE errands ADD COLUMN cancel_reason TEXT');
if (!db.prepare("SELECT 1 FROM pragma_table_info('errands') WHERE name = 'people'").get()) db.exec("ALTER TABLE errands ADD COLUMN people TEXT NOT NULL DEFAULT '[]'");
if (!db.prepare("SELECT 1 FROM pragma_table_info('errands') WHERE name = 'driver_id'").get()) db.exec('ALTER TABLE errands ADD COLUMN driver_id INTEGER');
if (!db.prepare("SELECT 1 FROM pragma_table_info('errands') WHERE name = 'booked_by'").get()) db.exec('ALTER TABLE errands ADD COLUMN booked_by INTEGER'); // upgrade older databases
if (!db.prepare("SELECT 1 FROM pragma_table_info('users') WHERE name = 'disabled'").get()) db.exec('ALTER TABLE users ADD COLUMN disabled INTEGER NOT NULL DEFAULT 0');
if (!db.prepare("SELECT 1 FROM pragma_table_info('users') WHERE name = 'deleted'").get()) db.exec('ALTER TABLE users ADD COLUMN deleted INTEGER NOT NULL DEFAULT 0');

// Access levels and the navigation sections each can open. Admins edit this under "Manage Access Level Permissions"; the server enforces it on every request.
const ROLES = ['so', 'internal', 'driver', 'admin'];
const ASSIGNABLE = { so: ['shuttle', 'special', 'mine'], internal: ['shuttle', 'special', 'mine'], driver: ['driver', 'maintenance'], admin: ['admin', 'users', 'shuttle', 'special', 'mine', 'vanqr', 'maintenance'] };
const LOCKED = { admin: ['admin', 'users'] }; // the Admin level can never lose these
const DEFAULT_SECTIONS = { so: ['shuttle', 'mine'], internal: ['shuttle', 'special', 'mine'], driver: ['driver', 'maintenance'], admin: ['admin', 'users', 'shuttle', 'special', 'mine', 'vanqr'] };
const ORDER = ['admin', 'users', 'shuttle', 'special', 'mine', 'maintenance', 'driver', 'vanqr'];
ROLES.forEach(r => db.prepare('INSERT OR IGNORE INTO level_sections(role,sections) VALUES(?,?)').run(r, JSON.stringify(DEFAULT_SECTIONS[r])));
const INTERNAL_LEVELS = ['internal', 'admin']; // can use Special Trips
const sectionsFor = (role, isSuper) => {
  if (isSuper) return ['admin', 'users', 'shuttle', 'special', 'mine', 'vanqr']; // the super admin always has everything
  const row = db.prepare('SELECT sections FROM level_sections WHERE role = ?').get(role);
  let list = (row ? JSON.parse(row.sections) : DEFAULT_SECTIONS[role]).filter(x => ASSIGNABLE[role].includes(x));
  (LOCKED[role] || []).forEach(x => { if (!list.includes(x)) list.push(x); });
  return ORDER.filter(x => list.includes(x));
};
const shape = u => ({ id: u.id, name: u.name, username: u.username, role: u.role, is_super: !!u.is_super, must_change: !!u.must_change, disabled: !!u.disabled, sections: sectionsFor(u.role, !!u.is_super) });

function seed() {
  if (db.prepare('SELECT COUNT(*) c FROM users').get().c) return;
  const username = process.env.ADMIN_USERNAME || 'admin', pass = process.env.ADMIN_PASSWORD || 'admin1234';
  if (PROD && !process.env.ADMIN_PASSWORD) throw new Error('ADMIN_PASSWORD is required on first production start');
  db.prepare("INSERT INTO users(name,username,password_hash,role,is_super) VALUES('Admin',?,?,'admin',1)").run(username, bcrypt.hashSync(pass, 12));
  db.prepare('INSERT INTO routes(origin,destination,duration_min) VALUES(?,?,?)').run(OFFICE, 'Clark Main Gate', 20); // the only drop-off point
  if (!PROD) console.log(`Seeded. Admin: ${username} / ${pass}. There is no default driver: drivers register, then the super admin assigns the Driver level.`);
}
// Batches (UTC+08:00): 3:00, 3:30, 4:00, 4:30 PM, Monday to Friday only, created 14 days ahead.
const BATCHES = [[15, 0], [15, 30], [16, 0], [16, 30]];
function ensureTrips() {
  const rid = db.prepare('SELECT id FROM routes LIMIT 1').get().id;
  const has = db.prepare('SELECT 1 FROM trips WHERE route_id = ? AND departs_at = ?'), ins = db.prepare('INSERT INTO trips(route_id,departs_at,capacity) VALUES(?,?,?)');
  const base = new Date(Date.now() + 8 * 3600e3); base.setUTCHours(0, 0, 0, 0);
  for (let d = 0; d <= 14; d++) {
    const dow = new Date(base.getTime() + d * 86400e3).getUTCDay(); if (dow === 0 || dow === 6) continue;
    for (const [h, m] of BATCHES) {
      const iso = new Date(base.getTime() + d * 86400e3 + (h * 60 + m) * 60e3 - 8 * 3600e3).toISOString();
      if (iso > new Date().toISOString() && !has.get(rid, iso)) ins.run(rid, iso, VAN_SEATS);
    }
  }
}
seed(); ensureTrips(); setInterval(ensureTrips, 6 * 3600e3).unref();

// Only the 3rd batch (4:00 PM = 08:00 UTC) can have a 2nd van: up to 28 seats until 2:00 PM (06:00 UTC); it is added automatically past 14
// seats. After 2:00 PM, if 14 or fewer are reserved, the 2nd van is not available and the batch stays at 14.
const BOOKED = "COALESCE((SELECT SUM(seats) FROM bookings b WHERE b.trip_id = t.id AND b.status IN ('confirmed','done')), 0)";
const MAX_VANS = `(CASE WHEN substr(t.departs_at, 12, 5) = '08:00' AND (strftime('%Y-%m-%dT%H:%M:%fZ', 'now') < substr(t.departs_at, 1, 10) || 'T06:00:00.000Z' OR ${BOOKED} > t.capacity) THEN 2 ELSE 1 END)`;
const TRIP_SELECT = `SELECT t.id, t.departs_at, t.capacity, t.status, r.origin, r.destination, r.duration_min,
  t.capacity * ${MAX_VANS} AS total_seats, CASE WHEN ${BOOKED} > t.capacity THEN 2 ELSE 1 END AS drivers,
  t.capacity * ${MAX_VANS} - ${BOOKED} AS seats_left FROM trips t JOIN routes r ON r.id = t.route_id`;
const BOOKING_SELECT = `SELECT b.id, b.ref, b.seats, b.status, b.created_at, b.employee_type, b.trip_id, b.boarded_at, b.boarded_van, b.overridden, b.cancel_reason, t.departs_at,
  r.destination, b.passenger_name AS passenger, u.username FROM bookings b JOIN trips t ON t.id = b.trip_id JOIN routes r ON r.id = t.route_id JOIN users u ON u.id = b.user_id`;
const ERRAND_SELECT = 'SELECT id, ref, user_id, errand_type, starts_at, ends_at, requester_name, notes, status, overridden, cancel_reason, booked_by, driver_id, people, (SELECT name FROM users WHERE id = errands.driver_id) AS driver_name FROM errands';
// There are no built-in titles: an admin sets up the list; everyone with Special Trips access can also add one when booking.
if (!hadTitles) { // first start with shared titles: keep any titles users saved before
  if (db.prepare("SELECT 1 FROM sqlite_master WHERE name = 'trip_titles'").get()) { db.exec('INSERT OR IGNORE INTO special_titles(title,created_by) SELECT title, MIN(user_id) FROM trip_titles GROUP BY title'); db.exec('DROP TABLE trip_titles'); }
}

// ---------- Helpers ----------
const httpErr = (status, message) => Object.assign(new Error(message), { status });
const wrap = fn => (req, res, next) => { try { fn(req, res); } catch (e) { next(e); } };
const str = (v, max = 100) => { if (typeof v !== 'string' || !v.trim() || v.length > max) throw httpErr(400, 'Invalid text field'); return v.trim(); };
const int = (v, min, max) => { const n = Number(v); if (!Number.isInteger(n) || n < min || n > max) throw httpErr(400, `Value must be a whole number between ${min} and ${max}`); return n; };
const reasonOf = req => String(req.body?.reason ?? '').trim().slice(0, 200) || null; // an optional reason is stored with a cancellation
const time12 = iso => new Date(iso).toLocaleTimeString('en-PH', { hour: 'numeric', minute: '2-digit', timeZone: 'Asia/Manila' });
const userRow = id => { const u = db.prepare('SELECT * FROM users WHERE id = ?').get(id); if (!u || u.deleted) throw httpErr(404, 'User not found'); return u; };
// ---------- Sessions: inactivity limits, single active session, immediate invalidation ----------
const limitMin = u => u.is_super ? 5 : u.role === 'admin' ? 10 : 15; // minutes of inactivity: super admin 5, admin 10, everyone else 15
const SINGLE = (process.env.SINGLE_SESSION || 'admin').toLowerCase(); // 'admin' (default): admins can only be signed in on one device; 'all': everyone; 'off'
const sha = t => crypto.createHash('sha256').update(t).digest('hex');
const SESSION_MSG = { logout: 'You signed out.', replaced: 'You were signed out because this account signed in on another device.', password: 'Your password changed, so you were signed out. Please sign in again.', disabled: 'This account was disabled or removed by an admin.' };
function startSession(u) {
  const now = new Date().toISOString(), old = new Date(Date.now() - 86400e3).toISOString();
  if (SINGLE === 'all' || (SINGLE === 'admin' && u.role === 'admin')) db.prepare("UPDATE sessions SET ended_at = ?, ended_reason = 'replaced' WHERE user_id = ? AND ended_at IS NULL").run(now, u.id);
  db.prepare('DELETE FROM sessions WHERE (ended_at IS NOT NULL AND ended_at < ?) OR expires_at < ?').run(old, old);
  const token = crypto.randomBytes(32).toString('hex'), mins = limitMin(u);
  db.prepare('INSERT INTO sessions(token_hash,user_id,expires_at) VALUES(?,?,?)').run(sha(token), u.id, new Date(Date.now() + mins * 60e3).toISOString());
  return { token, session: { expires_in: mins * 60, limit_min: mins } };
}
const endSessions = (userId, reason, exceptHash = '') => db.prepare('UPDATE sessions SET ended_at = ?, ended_reason = ? WHERE user_id = ? AND ended_at IS NULL AND token_hash != ?').run(new Date().toISOString(), reason, userId, exceptHash);
const sessionInfo = (s, u) => ({ expires_in: Math.max(0, Math.round((new Date(s.expires_at) - Date.now()) / 1000)), limit_min: limitMin(u) });
function auth(req, _res, next) { // a valid, unexpired, unended session is required; the user and level are read fresh each time
  const tok = (req.headers.authorization || '').replace(/^Bearer /, '');
  const s = tok && db.prepare('SELECT * FROM sessions WHERE token_hash = ?').get(sha(tok));
  if (!s) return next(httpErr(401, 'Please sign in'));
  if (s.ended_at) return next(httpErr(401, SESSION_MSG[s.ended_reason] || 'Please sign in again.'));
  const u = db.prepare('SELECT * FROM users WHERE id = ?').get(s.user_id);
  if (!u || u.deleted || u.disabled) { db.prepare("UPDATE sessions SET ended_at = ?, ended_reason = 'disabled' WHERE token_hash = ?").run(new Date().toISOString(), s.token_hash); return next(httpErr(401, SESSION_MSG.disabled)); }
  if (new Date(s.expires_at) <= new Date()) { db.prepare("UPDATE sessions SET ended_at = ?, ended_reason = 'expired' WHERE token_hash = ?").run(new Date().toISOString(), s.token_hash); return next(httpErr(401, `You were signed out after ${limitMin(u)} minutes of inactivity.`)); }
  if (u.must_change && !['/api/me', '/api/me/password', '/api/auth/logout', '/api/session/extend'].includes(req.originalUrl.split('?')[0])) return next(httpErr(403, 'Your password was reset. Open Settings and set a new one first.'));
  if (req.method !== 'GET') { s.expires_at = new Date(Date.now() + limitMin(u) * 60e3).toISOString(); db.prepare('UPDATE sessions SET expires_at = ? WHERE token_hash = ?').run(s.expires_at, s.token_hash); } // an action counts as activity; background refreshes (GET) do not
  req.user = shape(u); req.sess = s; req.userRow = u; next();
}
const need = s => (req, _res, next) => next(req.user.sections.includes(s) ? undefined : httpErr(403, 'You don’t have access to this. Ask an admin.'));
const admin = (req, _res, next) => next(req.user.role === 'admin' ? undefined : httpErr(403, 'Admins only'));
const driver = (req, _res, next) => next(req.user.role === 'driver' ? undefined : httpErr(403, 'Drivers only'));

// ---------- App ----------
const app = express();
// Helmet's defaults force HTTPS, which breaks plain http://IP:3000. Only enable that once served over HTTPS: FORCE_HTTPS=1.
const HTTPS = process.env.FORCE_HTTPS === '1';
app.use(helmet({ hsts: HTTPS, contentSecurityPolicy: { directives: { defaultSrc: ["'self'"], scriptSrc: ["'self'", "'unsafe-inline'"], styleSrc: ["'self'", "'unsafe-inline'"], upgradeInsecureRequests: HTTPS ? [] : null } } }));
app.use(express.json({ limit: '10kb' }));
app.use(express.static(path.join(__dirname, 'public'), { setHeaders: res => res.set('Cache-Control', 'no-cache') })); // always load the latest page
const authLimiter = rateLimit({ windowMs: 15 * 60e3, limit: 40, standardHeaders: true, legacyHeaders: false });

const USERNAME_RE = /^[a-z0-9._-]{3,30}$/;
app.get('/api/config', (_req, res) => res.json({ office: OFFICE }));
app.post('/api/auth/register', authLimiter, wrap((req, res) => {
  const name = str(req.body.name), username = str(req.body.username, 30).toLowerCase(), pw = str(req.body.password, 200);
  if (!USERNAME_RE.test(username)) throw httpErr(400, 'Username must be 3 to 30 characters: letters, numbers, dot, dash or underscore');
  if (pw.length < 8) throw httpErr(400, 'Password needs at least 8 characters');
  if (db.prepare('SELECT 1 FROM users WHERE username = ?').get(username)) throw httpErr(409, 'That username is already taken');
  const id = db.prepare('INSERT INTO users(name,username,password_hash) VALUES(?,?,?)').run(name, username, bcrypt.hashSync(pw, 12)).lastInsertRowid; // starts as SO
  res.status(201).json({ ...startSession(userRow(id)), user: shape(userRow(id)) });
}));
app.post('/api/auth/login', authLimiter, wrap((req, res) => {
  const u = db.prepare('SELECT * FROM users WHERE username = ?').get(String(req.body.username || '').trim().toLowerCase());
  if (!u || u.deleted || !bcrypt.compareSync(String(req.body.password || ''), u.password_hash)) throw httpErr(401, 'Username or password is incorrect');
  if (u.disabled) throw httpErr(403, 'This account is disabled. Ask an admin.');
  res.json({ ...startSession(u), user: shape(u) });
}));
app.get('/api/me', auth, wrap((req, res) => res.json({ ...req.user, session: sessionInfo(req.sess, req.userRow) })));
app.post('/api/session/extend', auth, wrap((req, res) => { // "Stay logged in" and user activity: push the expiry forward
  const exp = new Date(Date.now() + limitMin(req.userRow) * 60e3).toISOString(); db.prepare('UPDATE sessions SET expires_at = ? WHERE token_hash = ?').run(exp, req.sess.token_hash);
  res.json(sessionInfo({ expires_at: exp }, req.userRow));
}));
app.post('/api/auth/logout', auth, wrap((req, res) => { db.prepare("UPDATE sessions SET ended_at = ?, ended_reason = 'logout' WHERE token_hash = ?").run(new Date().toISOString(), req.sess.token_hash); res.json({ ok: true }); }));
app.post('/api/me/username', authLimiter, auth, wrap((req, res) => { // change my own username (needs my password)
  const u = userRow(req.user.id), username = str(req.body.username, 30).toLowerCase();
  if (!USERNAME_RE.test(username)) throw httpErr(400, 'Username must be 3 to 30 characters: letters, numbers, dot, dash or underscore');
  if (!bcrypt.compareSync(String(req.body.password || ''), u.password_hash)) throw httpErr(400, 'Your password is incorrect');
  if (db.prepare('SELECT 1 FROM users WHERE username = ? AND id != ?').get(username, u.id)) throw httpErr(409, 'That username is already taken');
  db.prepare('UPDATE users SET username = ? WHERE id = ?').run(username, u.id);
  res.json(shape(userRow(u.id)));
}));
app.post('/api/me/password', authLimiter, auth, wrap((req, res) => { // change my own password
  const u = userRow(req.user.id), next = str(req.body.next, 200);
  if (!bcrypt.compareSync(String(req.body.current || ''), u.password_hash)) throw httpErr(400, 'Your current password is incorrect');
  if (next.length < 8) throw httpErr(400, 'The new password needs at least 8 characters');
  if (next === String(req.body.current)) throw httpErr(400, 'Choose a different password from the current one');
  db.prepare('UPDATE users SET password_hash = ?, must_change = 0 WHERE id = ?').run(bcrypt.hashSync(next, 12), u.id);
  endSessions(u.id, 'password', req.sess.token_hash); // every other device is signed out
  res.json({ ok: true });
}));

// ----- Shuttle (today only, from 12:00 PM, until each batch departs) -----
app.get('/api/trips', auth, need('shuttle'), wrap((_req, res) => {
  const now = new Date(), open = phMin(now) >= 720, iso = now.toISOString();
  const rows = db.prepare(`${TRIP_SELECT} WHERE t.status = 'scheduled' AND t.departs_at >= ? AND t.departs_at < ? ORDER BY t.departs_at`).all(dayStart(phDate(now)), dayEnd(phDate(now)));
  res.json(rows.map(r => ({ ...r, booking_open: open, bookable: open && r.departs_at > iso })));
}));
const book = db.transaction((u, tripId, force) => {
  const t = db.prepare(`${TRIP_SELECT} WHERE t.id = ?`).get(tripId);
  if (!t || t.status !== 'scheduled') throw httpErr(404, 'This trip is no longer available');
  if (!force) { // admin overrides skip the time window and seat limit
    const now = new Date();
    if (t.departs_at <= now.toISOString()) throw httpErr(403, 'Booking closed: this batch has already departed');
    if (phDate(new Date(t.departs_at)) !== phDate(now)) throw httpErr(403, 'Shuttle booking is for today’s batches only');
    if (phMin(now) < 720) throw httpErr(403, 'Booking opens at 12:00 PM');
    if (t.seats_left < 1) throw httpErr(409, t.departs_at.slice(11, 16) === '08:00' ? 'This batch is full. The 2nd van is only added when more than 14 seats are reserved before 2:00 PM.' : 'This trip is full');
  }
  if (db.prepare("SELECT 1 FROM bookings WHERE user_id = ? AND trip_id = ? AND status IN ('confirmed','done')").get(u.id, tripId)) throw httpErr(409, 'You already have a seat on this trip');
  const ref = 'SH-' + crypto.randomBytes(4).toString('hex').toUpperCase(), internal = INTERNAL_LEVELS.includes(u.role);
  db.prepare("INSERT INTO bookings(ref,user_id,trip_id,passenger_name,client_name,employee_type,overridden) VALUES(?,?,?,?,'',?,?)")
    .run(ref, u.id, tripId, u.name, internal ? 'Internal' : 'SO', force ? 1 : 0);
  return ref;
});
app.post('/api/bookings', auth, need('shuttle'), wrap((req, res) => {
  const ref = book(req.user, int(req.body.trip_id, 1, 1e9), false);
  res.status(201).json(db.prepare(`${BOOKING_SELECT} WHERE b.ref = ?`).get(ref));
}));
app.get('/api/bookings', auth, wrap((req, res) => res.json(db.prepare(`${BOOKING_SELECT} WHERE b.user_id = ? ORDER BY t.departs_at DESC`).all(req.user.id))));
app.delete('/api/bookings/:id', auth, wrap((req, res) => { // you can only cancel your own reservation
  const b = db.prepare(`${BOOKING_SELECT} WHERE b.id = ? AND b.user_id = ?`).get(req.params.id, req.user.id);
  if (!b) throw httpErr(404, 'Reservation not found');
  if (b.status !== 'confirmed' || b.boarded_at) throw httpErr(409, `This reservation is already ${b.boarded_at ? 'boarded' : b.status}`);
  if (new Date(b.departs_at) - Date.now() < CANCEL_CUTOFF_MS) throw httpErr(409, 'Reservations can’t be cancelled within 2 hours of departure. Ask an admin.');
  db.prepare("UPDATE bookings SET status = 'cancelled', cancel_reason = ? WHERE id = ?").run(reasonOf(req), b.id);
  res.json({ ok: true });
}));

// ----- Boarding: the QR is stuck in the van; the signed-in passenger scans it and is marked boarded -----
const boardSig = v => crypto.createHmac('sha256', SECRET).update(v).digest('hex').slice(0, 16);
app.post('/api/board', auth, need('shuttle'), wrap((req, res) => {
  const [van = '', sig = ''] = String(req.body.code || '').split('.');
  if (!/^VAN-\d$/.test(van) || sig.length !== 16 || !crypto.timingSafeEqual(Buffer.from(sig), Buffer.from(boardSig(van)))) throw httpErr(400, 'That is not a valid shuttle QR');
  const now = Date.now(), rows = db.prepare(`SELECT b.id, b.boarded_at, t.departs_at FROM bookings b JOIN trips t ON t.id = b.trip_id WHERE b.user_id = ? AND b.status = 'confirmed'`).all(req.user.id)
    .filter(r => phDate(new Date(r.departs_at)) === phDate(new Date(now)));
  if (!rows.length) throw httpErr(404, 'You have no active shuttle reservation for today');
  const r = rows.sort((a, b) => Math.abs(new Date(a.departs_at) - now) - Math.abs(new Date(b.departs_at) - now))[0], gap = (new Date(r.departs_at) - now) / 60e3;
  if (gap > 30) throw httpErr(403, `Boarding for your ${time12(r.departs_at)} batch opens 30 minutes before departure`);
  if (gap < -30) throw httpErr(403, `Boarding for your ${time12(r.departs_at)} batch has closed`);
  if (r.boarded_at) throw httpErr(409, 'You’re already boarded');
  db.prepare('UPDATE bookings SET boarded_at = ?, boarded_van = ? WHERE id = ?').run(new Date().toISOString(), van, r.id);
  res.json({ passenger: req.user.name, departs_at: r.departs_at, van });
}));

// ----- Special Trips: a driver is booked for a trip on a weekday, any start and end time that day (the shuttle schedule is separate and unchanged) -----
app.get('/api/trip-titles', auth, need('special'), wrap((_req, res) => res.json({ titles: db.prepare('SELECT id, title FROM special_titles ORDER BY id').all() }))); // shared list
app.get('/api/drivers', auth, need('special'), wrap((_req, res) => res.json(db.prepare("SELECT id, name FROM users WHERE role = 'driver' AND deleted = 0 AND disabled = 0 ORDER BY name").all()))); // the people the super admin has assigned as drivers
app.get('/api/people', auth, need('special'), wrap((_req, res) => res.json(db.prepare('SELECT * FROM users WHERE deleted = 0 AND disabled = 0').all().map(shape).filter(u => u.role !== 'driver' && !u.is_super && u.sections.includes('special')).map(u => ({ id: u.id, name: u.name })).sort((a, b) => a.name.localeCompare(b.name))))); // who can be put on a trip
app.get('/api/errands/busy', auth, need('special'), wrap((req, res) => {
  const date = String(req.query.date || '');
  if (!/^\d{4}-\d{2}-\d{2}$/.test(date)) throw httpErr(400, 'Date must be YYYY-MM-DD');
  const errs = db.prepare("SELECT e.starts_at, e.ends_at, e.errand_type, e.requester_name, e.people, d.name AS driver_name FROM errands e LEFT JOIN users d ON d.id = e.driver_id WHERE e.status = 'confirmed' AND e.starts_at >= ? AND e.starts_at < ?").all(dayStart(date), dayEnd(date));
  const maint = db.prepare("SELECT m.starts_at, m.ends_at, m.kind, m.van, d.name AS driver_name FROM maintenance m JOIN users d ON d.id = m.driver_id WHERE m.status = 'confirmed' AND m.starts_at >= ? AND m.starts_at < ?").all(dayStart(date), dayEnd(date))
    .map(m => ({ starts_at: m.starts_at, ends_at: m.ends_at, errand_type: `Van maintenance: ${m.kind}${m.van ? ' (' + m.van.replace('-', ' ') + ')' : ''}`, requester_name: m.driver_name, people: '[]', driver_name: m.driver_name, maintenance: 1 }));
  res.json([...errs, ...maint].sort((x, y) => x.starts_at.localeCompare(y.starts_at))); // maintenance shows up as time the driver is busy
}));
const insertErrand = db.transaction((a, b, u, type, notes, force, by = null, driverId = null, titles = [type], people = []) => { // the driver is busy only from start to end, so other special trips can still be booked outside that window
  const day = phDate(a), start = a.toISOString();
  if (!force && db.prepare(`SELECT 1 FROM errands WHERE status = 'confirmed' AND driver_id = ? AND starts_at >= ? AND starts_at ${b ? '<' : '<='} ? AND COALESCE(ends_at, ?) > ?`).get(driverId, dayStart(day), b ? b.toISOString() : start, dayEnd(day), start))
    throw httpErr(409, 'That driver is already booked during that time');
  if (!force && db.prepare("SELECT 1 FROM maintenance WHERE status = 'confirmed' AND driver_id = ? AND starts_at < ? AND ends_at > ?").get(driverId, (b || a).toISOString(), start)) throw httpErr(409, 'That driver has van maintenance scheduled at that time');
  const ref = 'ER-' + crypto.randomBytes(4).toString('hex').toUpperCase();
  db.prepare("INSERT INTO errands(ref,user_id,errand_type,starts_at,ends_at,requester_name,client_name,notes,overridden,booked_by,driver_id,people) VALUES(?,?,?,?,?,?,'',?,?,?,?,?)")
    .run(ref, u.id, type, start, b ? b.toISOString() : null, u.name, String(notes || '').slice(0, 300), force ? 1 : 0, by, driverId, JSON.stringify(people));
  titles.forEach(t => db.prepare('INSERT OR IGNORE INTO special_titles(title,created_by) VALUES(?,?)').run(t, u.id)); // a new title is shared with everyone who can book special trips
  return ref;
});
const errandInput = body => { // [start, end]: both required, so the driver is only busy for that window and others can book other times
  const raw = Array.isArray(body.errand_types) ? body.errand_types : [body.errand_type]; // a trip can have several titles, e.g. Equipment pick-up + Groceries
  const titles = [...new Map(raw.map(t => String(t ?? '').trim().replace(/\s+/g, ' ')).filter(Boolean).map(t => [t.toLowerCase(), t])).values()];
  if (!titles.length || titles.length > 8 || titles.some(t => t.length > 60)) throw httpErr(400, 'Choose 1 to 8 titles (up to 60 characters each)');
  const title = titles.join(' + ');
  const a = new Date(body.starts_at), b = new Date(body.ends_at);
  if (isNaN(a)) throw httpErr(400, 'Choose a start time');
  if (isNaN(b)) throw httpErr(400, 'Choose an end time');
  if (b <= a) throw httpErr(400, 'The end time must be after the start time');
  const driverId = Number(body.driver_id);
  if (!db.prepare("SELECT 1 FROM users WHERE id = ? AND role = 'driver' AND deleted = 0 AND disabled = 0").get(driverId)) throw httpErr(400, 'Choose a driver');
  const ids = [...new Set((Array.isArray(body.people) ? body.people : []).map(Number))];
  const extras = (Array.isArray(body.extra_people) ? body.extra_people : []).map(n => String(n ?? '').trim().replace(/\s+/g, ' ')).filter(Boolean); // additional people who aren't users, typed in by name
  if ((!ids.length && !extras.length) || ids.length + extras.length > 10 || extras.some(n => n.length > 60)) throw httpErr(400, 'Choose who is on the trip (1 to 10 people, names up to 60 characters)');
  const people = ids.map(id => { const u = db.prepare('SELECT * FROM users WHERE id = ?').get(id), s = u && shape(u);
    if (!s || u.disabled || s.role === 'driver' || s.is_super || !s.sections.includes('special')) throw httpErr(400, 'Everyone on the trip must have Special Trips access'); return { id: s.id, name: s.name }; }).concat(extras.map(name => ({ id: null, name })));
  return [a, b, title, driverId, titles, people];
};
app.post('/api/errands', auth, need('special'), wrap((req, res) => {
  const [a, b, title, driverId, titles, people] = errandInput(req.body);
  if (a <= new Date()) throw httpErr(400, 'The start time must be in the future');
  if ([0, 6].includes(phDow(a))) throw httpErr(400, 'Special Trips run Monday to Friday only');
  if (b && phDate(b) !== phDate(a)) throw httpErr(400, 'A special trip must start and end on the same day');
  const ref = insertErrand(a, b, req.user, title, req.body.notes, false, null, driverId, titles, people);
  res.status(201).json(db.prepare(`${ERRAND_SELECT} WHERE ref = ?`).get(ref));
}));
app.get('/api/errands', auth, need('special'), wrap((req, res) => res.json(db.prepare( // my trips: ones I booked, ones booked for me, and ones I'm on (can_manage = I can mark Done or cancel)
  `${ERRAND_SELECT.replace(' FROM errands', ', (user_id = ? OR booked_by = ?) AS can_manage FROM errands')} WHERE user_id = ? OR booked_by = ? OR EXISTS (SELECT 1 FROM json_each(errands.people) WHERE json_extract(value, '$.id') = ?) ORDER BY starts_at DESC`)
  .all(req.user.id, req.user.id, req.user.id, req.user.id, req.user.id))));
// the employee, or the admin who booked it for them, can mark Done or cancel
const ownErrand = req => { const e = db.prepare(`${ERRAND_SELECT} WHERE id = ? AND (user_id = ? OR booked_by = ?)`).get(req.params.id, req.user.id, req.user.id); if (!e) throw httpErr(404, 'Special trip not found'); if (e.status !== 'confirmed') throw httpErr(409, `This special trip is already ${e.status}`); return e; };
// Edit a trip: titles (places), people, notes, the start and end time (same day) and the driver. The booker, the person it's for, or any admin can.
app.patch('/api/errands/:id', auth, need('special'), wrap((req, res) => {
  const e = req.user.role === 'admin' ? db.prepare(`${ERRAND_SELECT} WHERE id = ?`).get(int(req.params.id, 1, 1e9)) : ownErrand(req), body = req.body;
  if (!e) throw httpErr(404, 'Special trip not found');
  if (e.status !== 'confirmed') throw httpErr(409, `This special trip is already ${e.status}`);
  const raw = Array.isArray(body.errand_types) ? body.errand_types : [];
  const titles = [...new Map(raw.map(t => String(t ?? '').trim().replace(/\s+/g, ' ')).filter(Boolean).map(t => [t.toLowerCase(), t])).values()];
  if (!titles.length || titles.length > 8 || titles.some(t => t.length > 60)) throw httpErr(400, 'Choose 1 to 8 titles (up to 60 characters each)');
  const ids = [...new Set((Array.isArray(body.people) ? body.people : []).map(Number))];
  const extras = (Array.isArray(body.extra_people) ? body.extra_people : []).map(n => String(n ?? '').trim().replace(/\s+/g, ' ')).filter(Boolean);
  if ((!ids.length && !extras.length) || ids.length + extras.length > 10 || extras.some(n => n.length > 60)) throw httpErr(400, 'Choose who is on the trip (1 to 10 people, names up to 60 characters)');
  const people = ids.map(id => { const u = db.prepare('SELECT * FROM users WHERE id = ?').get(id), s = u && shape(u);
    if (!s || u.disabled || s.role === 'driver' || s.is_super || !s.sections.includes('special')) throw httpErr(400, 'Everyone on the trip must have Special Trips access'); return { id: s.id, name: s.name }; }).concat(extras.map(name => ({ id: null, name })));
  const a = body.starts_at ? new Date(body.starts_at) : new Date(e.starts_at), b = body.ends_at ? new Date(body.ends_at) : e.ends_at ? new Date(e.ends_at) : null;
  if (isNaN(a) || (b && isNaN(b))) throw httpErr(400, 'Choose a valid time');
  if (b && b <= a) throw httpErr(400, 'The end time must be after the start time');
  if (b && phDate(b) !== phDate(a)) throw httpErr(400, 'A special trip must start and end on the same day');
  if (a.toISOString() !== new Date(e.starts_at).toISOString() && a <= new Date()) throw httpErr(400, 'The new start time must be in the future');
  const driverId = body.driver_id === undefined ? e.driver_id : Number(body.driver_id);
  if (body.driver_id !== undefined && !db.prepare("SELECT 1 FROM users WHERE id = ? AND role = 'driver' AND deleted = 0 AND disabled = 0").get(driverId)) throw httpErr(400, 'Choose a driver');
  if (driverId && db.prepare(`SELECT 1 FROM errands WHERE status = 'confirmed' AND id != ? AND driver_id = ? AND starts_at ${b ? '<' : '<='} ? AND COALESCE(ends_at, ?) > ?`).get(e.id, driverId, (b || a).toISOString(), dayEnd(phDate(a)), a.toISOString()))
    throw httpErr(409, 'That driver is already booked during that time');
  if (driverId && db.prepare("SELECT 1 FROM maintenance WHERE status = 'confirmed' AND driver_id = ? AND starts_at < ? AND ends_at > ?").get(driverId, (b || a).toISOString(), a.toISOString())) throw httpErr(409, 'That driver has van maintenance scheduled at that time');
  db.prepare('UPDATE errands SET errand_type = ?, people = ?, notes = ?, starts_at = ?, ends_at = ?, driver_id = ? WHERE id = ?')
    .run(titles.join(' + '), JSON.stringify(people), body.notes === undefined ? e.notes : String(body.notes ?? '').slice(0, 300), a.toISOString(), b ? b.toISOString() : null, driverId, e.id);
  titles.forEach(t => db.prepare('INSERT OR IGNORE INTO special_titles(title,created_by) VALUES(?,?)').run(t, req.user.id));
  res.json(db.prepare(`${ERRAND_SELECT} WHERE id = ?`).get(e.id));
}));
app.delete('/api/errands/:id', auth, wrap((req, res) => {
  const e = ownErrand(req);
  if (new Date(e.starts_at) - Date.now() < CANCEL_CUTOFF_MS) throw httpErr(409, 'Special trips can’t be cancelled within 2 hours of the start. Ask an admin.');
  db.prepare("UPDATE errands SET status = 'cancelled', cancel_reason = ? WHERE id = ?").run(reasonOf(req), e.id); res.json({ ok: true });
}));
app.post('/api/errands/:id/done', auth, wrap((req, res) => { // the employee taps Done; this records the real end time and frees the driver
  const e = ownErrand(req);
  if (new Date(e.starts_at) > new Date()) throw httpErr(409, 'You can mark it done once it has started');
  db.prepare("UPDATE errands SET status = 'done', ends_at = ? WHERE id = ?").run(new Date().toISOString(), e.id); res.json({ ok: true });
}));

// ----- Driver: today's batches and live boarded list (manual boarding for anyone who can't scan) -----
app.get('/api/driver/trips', auth, driver, wrap((_req, res) => res.json(db.prepare(`${TRIP_SELECT} WHERE t.status = 'scheduled' AND t.departs_at >= ? AND t.departs_at < ? ORDER BY t.departs_at`).all(dayStart(phDate(new Date())), dayEnd(phDate(new Date()))))));
app.get('/api/driver/special', auth, driver, wrap((req, res) => res.json(db.prepare(`${ERRAND_SELECT} WHERE driver_id = ? AND starts_at >= ? AND status != 'cancelled' ORDER BY starts_at LIMIT 100`).all(req.user.id, dayStart(phDate(new Date())))))); // special trips assigned to this driver, today onward
app.get('/api/driver/manifest/:id', auth, driver, wrap((req, res) => res.json(db.prepare(
  "SELECT b.id, b.passenger_name, b.employee_type, b.boarded_at, b.boarded_van, t.departs_at FROM bookings b JOIN trips t ON t.id = b.trip_id WHERE b.trip_id = ? AND b.status IN ('confirmed','done') ORDER BY b.passenger_name").all(int(req.params.id, 1, 1e9)))));
app.post('/api/driver/board', auth, driver, wrap((req, res) => {
  const b = db.prepare('SELECT * FROM bookings WHERE id = ?').get(int(req.body.booking_id, 1, 1e9));
  if (!b || b.trip_id !== int(req.body.trip_id, 1, 1e9) || b.status !== 'confirmed') throw httpErr(404, 'Active reservation not found on this batch');
  if (b.boarded_at) throw httpErr(409, `${b.passenger_name} is already boarded`);
  db.prepare("UPDATE bookings SET boarded_at = ?, boarded_van = 'Driver' WHERE id = ?").run(new Date().toISOString(), b.id); res.json({ ok: true });
}));

// ----- Van maintenance: a driver books time for oil change, car wash, refuelling and so on. That time is blocked for special trips. -----
const MAINT_SELECT = 'SELECT m.id, m.ref, m.driver_id, m.kind, m.van, m.starts_at, m.ends_at, m.notes, m.status, m.cancel_reason, u.name AS driver_name FROM maintenance m JOIN users u ON u.id = m.driver_id';
app.get('/api/maintenance', auth, need('maintenance'), wrap((req, res) => {
  const from = dayStart(phDate(new Date()));
  res.json(req.user.role === 'driver' ? db.prepare(`${MAINT_SELECT} WHERE m.driver_id = ? AND m.ends_at >= ? AND m.status != 'cancelled' ORDER BY m.starts_at`).all(req.user.id, from)
    : db.prepare(`${MAINT_SELECT} WHERE m.ends_at >= ? AND m.status != 'cancelled' ORDER BY m.starts_at`).all(from));
}));
app.post('/api/maintenance', auth, need('maintenance'), driver, wrap((req, res) => {
  const kind = str(req.body.kind, 60), van = ['VAN-1', 'VAN-2'].includes(req.body.van) ? req.body.van : null, a = new Date(req.body.starts_at), b = new Date(req.body.ends_at);
  if (isNaN(a) || isNaN(b)) throw httpErr(400, 'Choose a start and an end time');
  if (b <= a) throw httpErr(400, 'The end time must be after the start time');
  if (phDate(a) !== phDate(b)) throw httpErr(400, 'Maintenance must start and end on the same day');
  if (b <= new Date()) throw httpErr(400, 'Choose a time in the future');
  if (db.prepare("SELECT 1 FROM errands WHERE status = 'confirmed' AND driver_id = ? AND starts_at < ? AND COALESCE(ends_at, ?) > ?").get(req.user.id, b.toISOString(), dayEnd(phDate(a)), a.toISOString())
    || db.prepare("SELECT 1 FROM maintenance WHERE status = 'confirmed' AND driver_id = ? AND starts_at < ? AND ends_at > ?").get(req.user.id, b.toISOString(), a.toISOString()))
    throw httpErr(409, 'You already have a special trip or maintenance booked in that time');
  const ref = 'MT-' + crypto.randomBytes(4).toString('hex').toUpperCase();
  db.prepare('INSERT INTO maintenance(ref,driver_id,kind,van,starts_at,ends_at,notes) VALUES(?,?,?,?,?,?,?)').run(ref, req.user.id, kind, van, a.toISOString(), b.toISOString(), String(req.body.notes || '').slice(0, 300));
  res.status(201).json(db.prepare(`${MAINT_SELECT} WHERE m.ref = ?`).get(ref));
}));
app.delete('/api/maintenance/:id', auth, driver, wrap((req, res) => { // a driver cancels their own
  if (!db.prepare("UPDATE maintenance SET status = 'cancelled', cancel_reason = ? WHERE id = ? AND driver_id = ? AND status = 'confirmed'").run(reasonOf(req), int(req.params.id, 1, 1e9), req.user.id).changes) throw httpErr(404, 'Maintenance booking not found');
  res.json({ ok: true });
}));

// ----- Admin -----
app.use('/api/admin', auth, admin);
app.get('/api/admin/stats', wrap((_req, res) => res.json(db.prepare(`SELECT
  (SELECT COUNT(*) FROM bookings WHERE status != 'cancelled') AS bookings, (SELECT COUNT(*) FROM errands WHERE status != 'cancelled') AS errands,
  (SELECT COUNT(*) FROM users WHERE role IN ('so','internal') AND deleted = 0) AS employees, (SELECT COUNT(*) FROM trips WHERE status = 'scheduled' AND departs_at > ?) AS upcoming_trips`).get(new Date().toISOString()))));
app.get('/api/admin/users', wrap((_req, res) => res.json(db.prepare('SELECT * FROM users WHERE deleted = 0 ORDER BY role, name').all().map(shape))));
app.post('/api/admin/users', wrap((req, res) => { // add a user by hand, like the registration page; they must set their own password at first sign-in
  const name = str(req.body.name), username = str(req.body.username, 30).toLowerCase(), role = req.body.role;
  if (!USERNAME_RE.test(username)) throw httpErr(400, 'Username must be 3 to 30 characters: letters, numbers, dot, dash or underscore');
  if (db.prepare('SELECT 1 FROM users WHERE username = ?').get(username)) throw httpErr(409, 'That username is already taken');
  if (!['so', 'internal', 'driver'].includes(role)) throw httpErr(400, 'Choose SO, BMGO-Internal or Driver. Admin is given later, to a BMGO-Internal employee.');
  if (role === 'driver' && !req.user.is_super) throw httpErr(403, 'Only the super admin can assign drivers');
  const given = String(req.body.password ?? '').trim(), temp = given || crypto.randomBytes(9).toString('base64url');
  if (given && given.length < 8) throw httpErr(400, 'The password needs at least 8 characters');
  const id = db.prepare('INSERT INTO users(name,username,password_hash,role,must_change) VALUES(?,?,?,?,1)').run(name, username, bcrypt.hashSync(temp, 12), role).lastInsertRowid;
  res.status(201).json({ user: shape(userRow(id)), temp });
}));
app.patch('/api/admin/users/:id', wrap((req, res) => { // any admin edits name, username, access level and disabled; only the super admin assigns or removes drivers; admin is only for BMGO-Internal employees
  const id = int(req.params.id, 1, 1e9), t = userRow(id), b = req.body;
  if (t.is_super) throw httpErr(403, 'The super admin can’t be edited');
  if (id === req.user.id) throw httpErr(400, 'Use Settings to change your own details');
  const name = b.name === undefined ? t.name : str(b.name, 100);
  let username = t.username;
  if (b.username !== undefined) {
    const next = str(b.username, 30).toLowerCase();
    if (next !== t.username.toLowerCase()) {
      if (!USERNAME_RE.test(next)) throw httpErr(400, 'Username must be 3 to 30 characters: letters, numbers, dot, dash or underscore');
      if (db.prepare('SELECT 1 FROM users WHERE username = ? AND id != ?').get(next, id)) throw httpErr(409, 'That username is already taken');
      username = next;
    }
  }
  const role = b.role ?? t.role;
  if (!ROLES.includes(role)) throw httpErr(400, 'Choose an access level');
  if (role !== t.role) {
    if ((role === 'driver' || t.role === 'driver') && !req.user.is_super) throw httpErr(403, 'Only the super admin can assign or remove drivers');
    if (role === 'admin' && t.role !== 'internal') throw httpErr(400, 'Admin is only for BMGO-Internal employees. Make them BMGO-Internal first.');
  }
  const disabled = b.disabled === undefined ? t.disabled : (b.disabled ? 1 : 0);
  db.prepare('UPDATE users SET name = ?, username = ?, role = ?, disabled = ? WHERE id = ?').run(name, username, role, disabled, id); // past bookings keep the name they were made under
  if (disabled && !t.disabled) endSessions(id, 'disabled'); // disabling signs them out immediately
  res.json(shape(userRow(id)));
}));
app.delete('/api/admin/users/:id', wrap((req, res) => { // removes the account (hidden everywhere, signed out); past bookings keep the name they were made under
  const id = int(req.params.id, 1, 1e9), t = userRow(id);
  if (t.is_super) throw httpErr(403, 'The super admin can’t be deleted');
  if (id === req.user.id) throw httpErr(400, 'You can’t delete your own account');
  if (t.role === 'driver' && !req.user.is_super) throw httpErr(403, 'Only the super admin can remove drivers');
  db.prepare("UPDATE users SET deleted = 1, disabled = 1, password_hash = '', username = 'deleted-' || id || '-' || username WHERE id = ?").run(id);
  endSessions(id, 'disabled'); res.json({ ok: true });
}));
const levelList = () => ROLES.map(r => ({ role: r, sections: sectionsFor(r, false), assignable: ASSIGNABLE[r], locked: LOCKED[r] || [] }));
app.get('/api/admin/levels', wrap((_req, res) => res.json(levelList())));
app.patch('/api/admin/levels/:role', wrap((req, res) => { // which navigation sections an access level can open
  const role = req.params.role; if (!ROLES.includes(role)) throw httpErr(404, 'Access level not found');
  if (role === 'admin' && !req.user.is_super) throw httpErr(403, 'Only the super admin can change what the Admin access level can open');
  const want = (Array.isArray(req.body.sections) ? req.body.sections : []).filter(x => ASSIGNABLE[role].includes(x));
  const sections = [...new Set([...(LOCKED[role] || []), ...want])];
  if (!sections.length) throw httpErr(400, 'Select at least one section');
  db.prepare('UPDATE level_sections SET sections = ? WHERE role = ?').run(JSON.stringify(sections), role);
  res.json(levelList());
}));
app.post('/api/admin/users/:id/reset-password', wrap((req, res) => { // for someone who forgot their password; the super admin can't be reset by another admin
  const id = int(req.params.id, 1, 1e9), t = userRow(id);
  if (t.is_super) throw httpErr(403, 'The super admin’s password can’t be reset by another admin');
  if (id === req.user.id) throw httpErr(400, 'Use Settings to change your own password');
  const temp = crypto.randomBytes(9).toString('base64url');
  db.prepare('UPDATE users SET password_hash = ?, must_change = 1 WHERE id = ?').run(bcrypt.hashSync(temp, 12), id);
  endSessions(id, 'password'); // signed out everywhere
  res.json({ temp }); // shown once to the admin, who passes it on
}));
const titleWrite = (fn) => wrap((req, res) => { try { res.json(fn(req)); } catch (e) { throw e.code === 'SQLITE_CONSTRAINT_UNIQUE' ? httpErr(409, 'That title already exists') : e; } });
app.post('/api/admin/trip-titles', titleWrite(req => { db.prepare('INSERT INTO special_titles(title,created_by) VALUES(?,?)').run(str(req.body.title, 60), req.user.id); return { ok: true }; }));
app.patch('/api/admin/trip-titles/:id', titleWrite(req => { // renames the option for future bookings; trips already booked keep the title they were booked with
  if (!db.prepare('UPDATE special_titles SET title = ? WHERE id = ?').run(str(req.body.title, 60), int(req.params.id, 1, 1e9)).changes) throw httpErr(404, 'Title not found'); return { ok: true }; }));
app.delete('/api/admin/trip-titles/:id', wrap((req, res) => { if (!db.prepare('DELETE FROM special_titles WHERE id = ?').run(int(req.params.id, 1, 1e9)).changes) throw httpErr(404, 'Title not found'); res.json({ ok: true }); }));
app.get('/api/admin/month', wrap((req, res) => { // reservation counts per day for the calendar
  const m = String(req.query.month || ''); if (!/^\d{4}-\d{2}$/.test(m)) throw httpErr(400, 'Month must be YYYY-MM');
  const b = db.prepare("SELECT date(t.departs_at, '+8 hours') d, COUNT(*) c FROM bookings b JOIN trips t ON t.id = b.trip_id WHERE b.status != 'cancelled' AND date(t.departs_at, '+8 hours') LIKE ? GROUP BY d").all(m + '-%');
  const e = db.prepare("SELECT date(starts_at, '+8 hours') d, COUNT(*) c FROM errands WHERE status != 'cancelled' AND date(starts_at, '+8 hours') LIKE ? GROUP BY d").all(m + '-%');
  const out = {}; b.forEach(r => (out[r.d] = { date: r.d, bookings: r.c, errands: 0 })); e.forEach(r => ((out[r.d] ||= { date: r.d, bookings: 0, errands: 0 }).errands = r.c));
  res.json(Object.values(out));
}));
app.get('/api/admin/day', wrap((req, res) => {
  const date = String(req.query.date || ''); if (!/^\d{4}-\d{2}-\d{2}$/.test(date)) throw httpErr(400, 'Date must be YYYY-MM-DD');
  const s = dayStart(date), e = dayEnd(date);
  res.json({ trips: db.prepare(`${TRIP_SELECT} WHERE t.status = 'scheduled' AND t.departs_at >= ? AND t.departs_at < ? ORDER BY t.departs_at`).all(s, e),
    bookings: db.prepare(`${BOOKING_SELECT} WHERE t.departs_at >= ? AND t.departs_at < ? ORDER BY t.departs_at, b.created_at`).all(s, e),
    errands: db.prepare(`${ERRAND_SELECT} WHERE starts_at >= ? AND starts_at < ? ORDER BY starts_at`).all(s, e),
    maintenance: db.prepare(`${MAINT_SELECT} WHERE m.starts_at >= ? AND m.starts_at < ? ORDER BY m.starts_at`).all(s, e) });
}));
// Failsafe: book on behalf of a user who can't book (ignores the time window, seat limits and section access)
app.post('/api/admin/override/shuttle', wrap((req, res) => {
  const u = shape(userRow(int(req.body.user_id, 1, 1e9)));
  if (!['so', 'internal'].includes(u.role)) throw httpErr(400, 'Book for an SO or BMGO-Internal user, not an admin or driver');
  const ref = book(u, int(req.body.trip_id, 1, 1e9), true);
  res.status(201).json(db.prepare(`${BOOKING_SELECT} WHERE b.ref = ?`).get(ref));
}));
app.post('/api/admin/override/special', wrap((req, res) => {
  const u = shape(userRow(int(req.body.user_id, 1, 1e9)));
  if (!['so', 'internal'].includes(u.role)) throw httpErr(400, 'Book for an SO or BMGO-Internal user, not an admin or driver');
  const [a, b, title, driverId, titles, people] = errandInput(req.body), ref = insertErrand(a, b, u, title, req.body.notes, true, req.user.id, driverId, titles, people);
  res.status(201).json(db.prepare(`${ERRAND_SELECT} WHERE ref = ?`).get(ref));
}));
app.delete('/api/admin/bookings/:id', wrap((req, res) => { if (!db.prepare("UPDATE bookings SET status = 'cancelled', cancel_reason = ? WHERE id = ?").run(reasonOf(req), req.params.id).changes) throw httpErr(404, 'Not found'); res.json({ ok: true }); }));
app.post('/api/admin/errands/:id/done', wrap((req, res) => { // an admin can mark any started special trip done: records the real end and frees the driver
  const e = db.prepare('SELECT id, starts_at, status FROM errands WHERE id = ?').get(int(req.params.id, 1, 1e9));
  if (!e) throw httpErr(404, 'Special trip not found');
  if (e.status !== 'confirmed') throw httpErr(409, `This special trip is already ${e.status}`);
  if (new Date(e.starts_at) > new Date()) throw httpErr(409, 'It can be marked done once it has started');
  db.prepare("UPDATE errands SET status = 'done', ends_at = ? WHERE id = ?").run(new Date().toISOString(), e.id); res.json({ ok: true });
}));
app.delete('/api/admin/maintenance/:id', wrap((req, res) => { if (!db.prepare("UPDATE maintenance SET status = 'cancelled', cancel_reason = ? WHERE id = ?").run(reasonOf(req), int(req.params.id, 1, 1e9)).changes) throw httpErr(404, 'Not found'); res.json({ ok: true }); }));
app.delete('/api/admin/errands/:id', wrap((req, res) => { if (!db.prepare("UPDATE errands SET status = 'cancelled', cancel_reason = ? WHERE id = ?").run(reasonOf(req), req.params.id).changes) throw httpErr(404, 'Not found'); res.json({ ok: true }); }));
app.get('/api/admin/van-qr', (req, res, next) => { // print one per van; passengers scan it on boarding
  const base = (process.env.PUBLIC_URL || `${req.protocol}://${req.get('host')}`).replace(/\/$/, '');
  Promise.all([1, 2].map(n => { const van = `VAN-${n}`; return QRCode.toString(`${base}/#board=${van}.${boardSig(van)}`, { type: 'svg', margin: 1, width: 220 }).then(svg => ({ van, svg })); }))
    .then(vans => res.json({ base, vans })).catch(next);
});

app.use('/api', (_req, _res, next) => next(httpErr(404, 'Not found')));
app.use((err, _req, res, _next) => {
  if (!err.status) console.error(err);
  res.status(err.status || 500).json({ error: err.status ? err.message : 'Something went wrong on our side' });
});
app.listen(process.env.PORT || 3000, () => console.log(`Shuttle running on :${process.env.PORT || 3000}`));
