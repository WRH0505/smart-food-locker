// Smart Food Locker – web server
// Driver flow:   sticker -> /locker/:id -> tap student -> unlock -> door closes -> lock -> code + WhatsApp link
// Student flow:  WhatsApp link -> /pickup/:token (QR) -> scanner -> code match -> unlock -> door closes -> reset
const express = require('express');
const crypto = require('crypto');
const fs = require('fs');
const path = require('path');
const QRCode = require('qrcode');

const PORT = process.env.PORT || 3000;
const BASE_URL = (process.env.BASE_URL || `http://localhost:${PORT}`).replace(/\/$/, '');
const DEVICE_KEY = process.env.DEVICE_KEY || 'dev-key';          // shared secret for the ESP32
const ADMIN_PASSWORD = process.env.ADMIN_PASSWORD || 'admin';
const DELIVERY_TIMEOUT_MS = 2 * 60 * 1000;   // relock if the driver never opens the door
const COLLECT_TIMEOUT_MS = 2 * 60 * 1000;    // relock if the student never opens the door
const CODE_TTL_MS = 24 * 60 * 60 * 1000;     // one-time code lifetime
const DATA_FILE = process.env.DATA_FILE || path.join(__dirname, 'data.json');

// ---------- storage (simple JSON file) ----------
function load() {
  if (fs.existsSync(DATA_FILE)) return JSON.parse(fs.readFileSync(DATA_FILE, 'utf8'));
  return {
    students: [
      { id: 's1', name: 'Aisha Tan', phone: '60123456789' },
      { id: 's2', name: 'Ben Lim', phone: '60198765432' },
      { id: 's3', name: 'Chloe Wong', phone: '60111222333' },
    ],
    lockers: [
      { id: 'L1', name: 'Locker 1 – Hostel A lobby' },
      { id: 'L2', name: 'Locker 2 – Hostel B lobby' },
    ].map(l => ({ ...l, ...emptyState() })),
    log: [],
  };
}
function emptyState() {
  return { status: 'empty', lock: 'locked', doorOpen: false, doorWasOpened: false,
           studentId: null, code: null, token: null, codeExpires: null,
           waLink: null, waSent: false, since: Date.now(), oled: null };
}
let db = load();
const save = () => fs.writeFileSync(DATA_FILE, JSON.stringify(db, null, 2));
save();

const findLocker = id => db.lockers.find(l => l.id === id);
const findStudent = id => db.students.find(s => s.id === id);
function log(lockerId, msg) {
  db.log.unshift({ t: Date.now(), lockerId, msg });
  db.log.length = Math.min(db.log.length, 200);
  console.log(`[${lockerId}] ${msg}`);
}
function flash(locker, text, ms = 4000) { locker.oled = { text, until: Date.now() + ms }; }
function oledText(l) {
  if (l.oled && l.oled.until > Date.now()) return l.oled.text;
  return { empty: 'Ready\nScan sticker', delivering: 'Open door,\nplace food', occupied: 'Food inside\nShow your QR',
           collecting: 'Take food,\nclose door' }[l.status];
}
function setStatus(l, status, extra = {}) {
  Object.assign(l, extra, { status, since: Date.now(), doorWasOpened: l.doorOpen });
}

// ---------- WhatsApp ----------
function buildWhatsApp(student, locker, token) {
  const url = `${BASE_URL}/pickup/${token}`;
  const text = `Hi ${student.name}, your food is in ${locker.name}. ` +
               `Open this link and show the QR code to the locker scanner: ${url}`;
  return { url, text, waLink: `https://wa.me/${student.phone.replace(/\D/g, '')}?text=${encodeURIComponent(text)}` };
}
// Sends automatically if WhatsApp Cloud API credentials are set; otherwise the wa.me link
// is shown to the driver/admin as a one-tap fallback.
async function sendWhatsApp(student, text) {
  const { WHATSAPP_TOKEN, WHATSAPP_PHONE_ID } = process.env;
  if (!WHATSAPP_TOKEN || !WHATSAPP_PHONE_ID) return false;
  try {
    const r = await fetch(`https://graph.facebook.com/v20.0/${WHATSAPP_PHONE_ID}/messages`, {
      method: 'POST',
      headers: { Authorization: `Bearer ${WHATSAPP_TOKEN}`, 'Content-Type': 'application/json' },
      body: JSON.stringify({ messaging_product: 'whatsapp', to: student.phone.replace(/\D/g, ''),
                             type: 'text', text: { body: text, preview_url: true } }),
    });
    if (!r.ok) console.error('WhatsApp send failed', r.status, await r.text());
    return r.ok;
  } catch (e) { console.error('WhatsApp send error', e.message); return false; }
}

// ---------- state machine ----------
async function onDoorChange(l, open) {
  l.doorOpen = open;
  if (open) { l.doorWasOpened = true; return; }
  if (!l.doorWasOpened) return; // only act on a real open -> closed cycle

  if (l.status === 'delivering') {
    // Door closed after food placed: lock, make one-time code, notify student
    const student = findStudent(l.studentId);
    const code = crypto.randomBytes(16).toString('hex');
    const token = crypto.randomBytes(16).toString('base64url');
    const wa = buildWhatsApp(student, l, token);
    setStatus(l, 'occupied', { lock: 'locked', code, token, codeExpires: Date.now() + CODE_TTL_MS,
                               waLink: wa.waLink, waSent: false });
    log(l.id, `Door closed, locked. Code generated for ${student.name}.`);
    save();
    l.waSent = await sendWhatsApp(student, wa.text);
    log(l.id, l.waSent ? 'WhatsApp sent automatically.' : 'WhatsApp link ready (manual send).');
  } else if (l.status === 'collecting') {
    log(l.id, 'Door closed after pickup. Locked, code deleted, ready again.');
    Object.assign(l, emptyState(), { doorOpen: false });
    flash(l, 'Thank you!\nEnjoy your meal');
  }
  save();
}

function onScan(l, code) {
  const ok = l.status === 'occupied' && l.code && l.codeExpires > Date.now() &&
    typeof code === 'string' && code.length === l.code.length &&
    crypto.timingSafeEqual(Buffer.from(code), Buffer.from(l.code));
  if (!ok) {
    flash(l, 'Invalid code\nTry again');
    log(l.id, 'Scan rejected.');
    save();
    return false;
  }
  setStatus(l, 'collecting', { lock: 'unlocked' });
  flash(l, 'Unlocked!\nTake your food');
  log(l.id, `Code matched for ${findStudent(l.studentId)?.name}. Door unlocked.`);
  save();
  return true;
}

// Timeouts: if a door is unlocked but nobody opens it, lock it again
setInterval(() => {
  const now = Date.now();
  for (const l of db.lockers) {
    if (l.status === 'delivering' && !l.doorWasOpened && now - l.since > DELIVERY_TIMEOUT_MS) {
      log(l.id, 'Delivery timed out (door never opened). Relocked.');
      Object.assign(l, emptyState());
      save();
    } else if (l.status === 'collecting' && !l.doorWasOpened && now - l.since > COLLECT_TIMEOUT_MS) {
      log(l.id, 'Pickup timed out (door never opened). Relocked, code still valid.');
      setStatus(l, 'occupied', { lock: 'locked' });
      save();
    }
  }
}, 5000);

// ---------- HTTP ----------
const app = express();
app.use(express.json());
const page = f => (req, res) => res.sendFile(path.join(__dirname, 'public', f));

function requireDevice(req, res, next) {
  if (req.get('X-Device-Key') !== DEVICE_KEY) return res.status(401).json({ error: 'bad device key' });
  next();
}
function requireAdmin(req, res, next) {
  const [, b64 = ''] = (req.get('Authorization') || '').split(' ');
  const [, pass] = Buffer.from(b64, 'base64').toString().split(':');
  if (pass === ADMIN_PASSWORD) return next();
  res.set('WWW-Authenticate', 'Basic realm="Locker admin"').status(401).send('Login required');
}
function lockerParam(req, res, next) {
  req.locker = findLocker(req.params.id);
  if (!req.locker) return res.status(404).json({ error: 'locker not found' });
  next();
}

// Pages
app.get('/', (req, res) => res.redirect('/admin'));
app.get('/locker/:id', page('driver.html'));
app.get('/pickup/:token', page('pickup.html'));
app.get('/sim/:id', page('sim.html'));
app.get('/admin', requireAdmin, page('admin.html'));
app.use('/static', express.static(path.join(__dirname, 'public')));
app.get('/static/jsQR.js', (req, res) => res.sendFile(require.resolve('jsqr/dist/jsQR.js')));

// --- Driver API (opened by scanning the sticker on the locker) ---
app.get('/api/lockers/:id', lockerParam, (req, res) => {
  const l = req.locker;
  res.json({
    id: l.id, name: l.name, status: l.status, doorOpen: l.doorOpen,
    students: l.status === 'empty' ? db.students.map(({ id, name }) => ({ id, name })) : [],
    student: l.studentId ? findStudent(l.studentId)?.name : null,
    // the fallback link is only useful to whoever just delivered, right after locking
    waLink: l.status === 'occupied' && !l.waSent && Date.now() - l.since < 10 * 60 * 1000 ? l.waLink : null,
    waSent: l.waSent,
  });
});
app.post('/api/lockers/:id/deliver', lockerParam, (req, res) => {
  const l = req.locker, s = findStudent(req.body.studentId);
  if (!s) return res.status(400).json({ error: 'unknown student' });
  if (l.status !== 'empty') return res.status(409).json({ error: 'Locker is not empty' });
  setStatus(l, 'delivering', { lock: 'unlocked', studentId: s.id });
  log(l.id, `Driver delivering for ${s.name}. Door unlocked.`);
  save();
  res.json({ ok: true });
});

// --- Student pickup page ---
function byToken(req, res, next) {
  req.locker = db.lockers.find(l => l.token && l.token === req.params.token);
  next();
}
app.get('/api/pickup/:token', byToken, (req, res) => {
  const l = req.locker;
  if (!l) return res.json({ status: 'done' });
  if (l.codeExpires < Date.now()) return res.json({ status: 'expired' });
  res.json({ status: l.status, locker: l.name, student: findStudent(l.studentId)?.name });
});
app.get('/api/pickup/:token/qr.svg', byToken, async (req, res) => {
  const l = req.locker;
  if (!l || l.status !== 'occupied') return res.status(404).end();
  res.type('image/svg+xml').send(await QRCode.toString(l.code, { type: 'svg', margin: 2, errorCorrectionLevel: 'M' }));
});

// --- Device API (ESP32 or the browser simulator) ---
app.get('/api/device/:id/state', requireDevice, lockerParam, (req, res) => {
  res.json({ lock: req.locker.lock, oled: oledText(req.locker), status: req.locker.status });
});
app.post('/api/device/:id/door', requireDevice, lockerParam, async (req, res) => {
  await onDoorChange(req.locker, !!req.body.open);
  res.json({ lock: req.locker.lock, oled: oledText(req.locker) });
});
app.post('/api/device/:id/scan', requireDevice, lockerParam, (req, res) => {
  const ok = onScan(req.locker, String(req.body.code || '').trim());
  res.json({ ok, lock: req.locker.lock, oled: oledText(req.locker) });
});

// --- Admin API ---
app.get('/api/admin', requireAdmin, (req, res) => {
  res.json({
    baseUrl: BASE_URL,
    lockers: db.lockers.map(l => ({ id: l.id, name: l.name, status: l.status, lock: l.lock, doorOpen: l.doorOpen,
      student: findStudent(l.studentId)?.name || null, waLink: l.waLink, waSent: l.waSent, since: l.since,
      pickupUrl: l.token ? `${BASE_URL}/pickup/${l.token}` : null })),
    students: db.students, log: db.log.slice(0, 50),
  });
});
app.post('/api/admin/students', requireAdmin, (req, res) => {
  const name = String(req.body.name || '').trim(), phone = String(req.body.phone || '').replace(/\D/g, '');
  if (!name || phone.length < 8) return res.status(400).json({ error: 'Name and phone (with country code) required' });
  db.students.push({ id: 's' + crypto.randomBytes(4).toString('hex'), name, phone });
  save(); res.json({ ok: true });
});
app.delete('/api/admin/students/:sid', requireAdmin, (req, res) => {
  if (db.lockers.some(l => l.studentId === req.params.sid)) return res.status(409).json({ error: 'Student has food in a locker' });
  db.students = db.students.filter(s => s.id !== req.params.sid);
  save(); res.json({ ok: true });
});
app.post('/api/admin/lockers', requireAdmin, (req, res) => {
  const name = String(req.body.name || '').trim();
  if (!name) return res.status(400).json({ error: 'Name required' });
  const id = 'L' + (Math.max(0, ...db.lockers.map(l => parseInt(l.id.slice(1)) || 0)) + 1);
  db.lockers.push({ id, name, ...emptyState() });
  save(); res.json({ ok: true });
});
app.post('/api/admin/lockers/:id/reset', requireAdmin, lockerParam, (req, res) => {
  Object.assign(req.locker, emptyState(), { doorOpen: req.locker.doorOpen });
  log(req.locker.id, 'Reset by admin.');
  save(); res.json({ ok: true });
});
app.get('/api/admin/lockers/:id/sticker.svg', requireAdmin, lockerParam, async (req, res) => {
  res.type('image/svg+xml').send(await QRCode.toString(`${BASE_URL}/locker/${req.locker.id}`, { type: 'svg', margin: 2 }));
});

app.listen(PORT, () => console.log(`Food locker server on ${BASE_URL}  (admin password: ${ADMIN_PASSWORD === 'admin' ? 'admin' : '***'})`));
