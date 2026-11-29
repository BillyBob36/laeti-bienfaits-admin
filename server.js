'use strict';
// ============================================================================
// Laëti'Bienfaits — Backend admin
// API de contenu (JSON) + upload d'images + auth simple par mot de passe.
// Stockage : fichiers sur un volume persistant (DATA_DIR, ex. /data sur Coolify).
// ----------------------------------------------------------------------------
//  GET  /api/content        -> contenu courant (public ; lu par le site)
//  POST /api/content        -> enregistre le contenu (auth)
//  POST /api/login          -> { password } -> { token }
//  POST /api/upload         -> multipart "file" -> { url } (auth)
//  GET  /uploads/<fichier>  -> images/vidéos uploadées
//  GET  /admin/             -> console d'administration (statique)
// ============================================================================

const path = require('path');
const fs = require('fs');
const crypto = require('crypto');
const express = require('express');
const cors = require('cors');
const multer = require('multer');
const google = require('./google');
const webpush = require('web-push');

const PORT = process.env.PORT || 3000;
const DATA_DIR = process.env.DATA_DIR || path.join(__dirname, 'data');
const UPLOAD_DIR = path.join(DATA_DIR, 'uploads');
const CONTENT_FILE = path.join(DATA_DIR, 'content.json');
const PUSH_FILE = path.join(DATA_DIR, 'push_subs.json');
// Notifications push (Web Push / VAPID). Désactivé tant que les clés ne sont pas définies -> no-op.
const VAPID_PUBLIC = process.env.VAPID_PUBLIC || '';
const VAPID_PRIVATE = process.env.VAPID_PRIVATE || '';
const pushEnabled = () => !!(VAPID_PUBLIC && VAPID_PRIVATE);
if (pushEnabled()) { try { webpush.setVapidDetails(process.env.VAPID_SUBJECT || 'mailto:laetibienfaits@gmail.com', VAPID_PUBLIC, VAPID_PRIVATE); } catch (e) { console.warn('[push] VAPID KO : ' + e.message); } }
const ADMIN_PASSWORD = process.env.ADMIN_PASSWORD || 'laeti';
// Secret de signature des jetons. Dérivé du mot de passe si non fourni, pour que
// changer le mot de passe invalide aussi les anciennes sessions.
const SESSION_SECRET =
  process.env.SESSION_SECRET ||
  crypto.createHash('sha256').update('laeti-bienfaits::' + ADMIN_PASSWORD).digest('hex');
const TOKEN_TTL_MS = 1000 * 60 * 60 * 12; // 12 h

fs.mkdirSync(UPLOAD_DIR, { recursive: true });

// ---- Auth (jeton signé HMAC, sans dépendance) ------------------------------
function sign(exp) {
  return crypto.createHmac('sha256', SESSION_SECRET).update(String(exp)).digest('hex');
}
function makeToken() {
  const exp = Date.now() + TOKEN_TTL_MS;
  return Buffer.from(exp + '.' + sign(exp)).toString('base64url');
}
function verifyToken(token) {
  try {
    const raw = Buffer.from(String(token), 'base64url').toString('utf8');
    const dot = raw.indexOf('.');
    if (dot < 0) return false;
    const exp = Number(raw.slice(0, dot));
    const sig = raw.slice(dot + 1);
    if (!exp || Date.now() > exp) return false;
    const expected = sign(exp);
    if (sig.length !== expected.length) return false;
    return crypto.timingSafeEqual(Buffer.from(sig), Buffer.from(expected));
  } catch (e) {
    return false;
  }
}
function requireAuth(req, res, next) {
  const h = req.headers.authorization || '';
  const token = h.startsWith('Bearer ') ? h.slice(7) : '';
  if (verifyToken(token)) return next();
  return res.status(401).json({ error: 'Non autorisé — reconnectez-vous.' });
}

const app = express();
app.disable('x-powered-by');
app.use(cors()); // le contenu est public ; les écritures sont protégées par jeton
app.use(express.json({ limit: '4mb' }));
app.use(express.urlencoded({ extended: false }));

// ---- Connexion -------------------------------------------------------------
app.post('/api/login', (req, res) => {
  const pw = Buffer.from(String((req.body && req.body.password) || ''));
  const ref = Buffer.from(ADMIN_PASSWORD);
  const ok = pw.length === ref.length && crypto.timingSafeEqual(pw, ref);
  if (!ok) return res.status(401).json({ error: 'Mot de passe incorrect.' });
  res.json({ token: makeToken(), ttl: TOKEN_TTL_MS });
});

// Vérifie qu'un jeton est encore valide (au chargement de la console)
app.get('/api/session', requireAuth, (req, res) => res.json({ ok: true }));

// ---- Contenu ---------------------------------------------------------------
app.get('/api/content', (req, res) => {
  fs.readFile(CONTENT_FILE, 'utf8', (err, data) => {
    if (err) return res.json({}); // pas encore d'enregistrement -> site sur défauts
    res.type('application/json').send(data);
  });
});

app.post('/api/content', requireAuth, (req, res) => {
  const body = req.body;
  if (!body || typeof body !== 'object' || Array.isArray(body)) {
    return res.status(400).json({ error: 'Format de contenu invalide.' });
  }
  const tmp = CONTENT_FILE + '.tmp';
  fs.writeFile(tmp, JSON.stringify(body, null, 2), (err) => {
    if (err) return res.status(500).json({ error: "Échec de l'enregistrement." });
    fs.rename(tmp, CONTENT_FILE, (err2) => {
      if (err2) return res.status(500).json({ error: "Échec de l'enregistrement." });
      res.json({ ok: true, savedAt: new Date().toISOString() });
    });
  });
});

// ---- Upload d'images / vidéos ----------------------------------------------
const storage = multer.diskStorage({
  destination: (req, file, cb) => cb(null, UPLOAD_DIR),
  filename: (req, file, cb) => {
    const m = (file.originalname || '').toLowerCase().match(/\.(jpe?g|png|webp|avif|gif|mp4)$/);
    const ext = m ? m[0] : '.jpg';
    const name = Date.now().toString(36) + '-' + crypto.randomBytes(4).toString('hex') + ext;
    cb(null, name);
  },
});
const upload = multer({
  storage,
  limits: { fileSize: 20 * 1024 * 1024 }, // 20 Mo
  fileFilter: (req, file, cb) => {
    if (/^image\/(jpe?g|png|webp|avif|gif)$/.test(file.mimetype) || file.mimetype === 'video/mp4') {
      cb(null, true);
    } else {
      cb(new Error('Type de fichier non supporté (images ou MP4 uniquement).'));
    }
  },
});
const VIDEO_MAX_MO = 6; // vidéos plus légères que les images autorisées : chargement rapide sur téléphone
app.post('/api/upload', requireAuth, (req, res) => {
  upload.single('file')(req, res, (err) => {
    if (err) return res.status(400).json({ error: err.code === 'LIMIT_FILE_SIZE' ? 'Fichier trop lourd (20 Mo maximum).' : err.message });
    if (!req.file) return res.status(400).json({ error: 'Aucun fichier reçu.' });
    if (req.file.mimetype === 'video/mp4' && req.file.size > VIDEO_MAX_MO * 1024 * 1024) {
      fs.unlink(req.file.path, () => {});
      return res.status(400).json({ error: 'Vidéo trop lourde : ' + VIDEO_MAX_MO + ' Mo maximum.' });
    }
    res.json({ url: '/uploads/' + req.file.filename, name: req.file.originalname });
  });
});

// ============================================================================
// RENDEZ-VOUS — demandes (Phase 1 : disponibilités + créneaux + demandes)
// Heures stockées en heure locale FR (Europe/Paris) : date "YYYY-MM-DD" + "HH:MM".
// ============================================================================
const AVAIL_FILE = path.join(DATA_DIR, 'availability.json');
const BOOK_FILE = path.join(DATA_DIR, 'bookings.json');
const DEFAULT_AVAIL = {
  weekly: { '0': [], '1': [], '2': [], '3': [], '4': [], '5': [], '6': [] }, // 0 = dimanche
  weekOverrides: {}, // semaines spécifiques : { "<lundi YYYY-MM-DD>": { "0":[...], ..., "6":[...] } }
  slotInterval: 30, defaultDuration: 60, minNoticeHours: 24, horizonDays: 28, blockedDates: [],
};
function readJson(file, fb) { try { return JSON.parse(fs.readFileSync(file, 'utf8')); } catch (e) { return fb; } }
function writeJson(file, obj, cb) {
  const tmp = file + '.tmp';
  fs.writeFile(tmp, JSON.stringify(obj, null, 2), (e) => { if (e) return cb(e); fs.rename(tmp, file, cb); });
}
function hm(t) { const p = String(t).split(':'); return (+p[0]) * 60 + (+p[1]); }
function pad(min) { const h = Math.floor(min / 60), m = min % 60; return String(h).padStart(2, '0') + ':' + String(m).padStart(2, '0'); }
function overlap(a1, a2, b1, b2) { return a1 < b2 && b1 < a2; }
// Temps bloqué par un RDV. Une demande pas encore validée bloque la durée max d'une séance (Laetitia fixe la vraie durée en confirmant).
const MAX_RDV_MIN = 90;
function blockMin(x, fb) { return x.status === 'pending' ? Math.max(MAX_RDV_MIN, x.durationMin || 0) : (x.durationMin || fb); }
function parisParts(d) {
  const f = new Intl.DateTimeFormat('en-CA', { timeZone: 'Europe/Paris', year: 'numeric', month: '2-digit', day: '2-digit', hour: '2-digit', minute: '2-digit', hour12: false });
  const p = {}; f.formatToParts(d).forEach((x) => { if (x.type !== 'literal') p[x.type] = x.value; });
  return { date: p.year + '-' + p.month + '-' + p.day, minutes: (+p.hour) * 60 + (+p.minute) };
}
function dowOf(ds) {
  const wd = new Intl.DateTimeFormat('en-US', { timeZone: 'Europe/Paris', weekday: 'short' }).format(new Date(ds + 'T12:00:00Z'));
  return ['Sun', 'Mon', 'Tue', 'Wed', 'Thu', 'Fri', 'Sat'].indexOf(wd);
}
// Lundi (YYYY-MM-DD) de la semaine contenant ds — clé des semaines spécifiques.
function mondayOf(ds) {
  const d = new Date(ds + 'T12:00:00Z');
  const dow = d.getUTCDay(); // 0 = dimanche
  d.setUTCDate(d.getUTCDate() + (dow === 0 ? -6 : 1 - dow));
  return d.toISOString().slice(0, 10);
}
// Le créneau (date/heure/durée) est-il occupé dans l'agenda Google ? (congés « journée entière » OU événement à heure fixe)
// excludeId = gcalId à ignorer (pour ne pas bloquer un RDV sur lui-même lors d'un déplacement).
async function googleConflict(date, time, durMin, excludeId) {
  if (!google.enabled()) return false;
  const fromISO = new Date(date + 'T00:00:00Z').toISOString();
  const toISO = new Date(date + 'T23:59:59Z').toISOString();
  const t = hm(time), end = t + durMin;
  try { const bd = await google.blockedDays(fromISO, toISO); if (bd.indexOf(date) >= 0) return true; } catch (e) {}
  try {
    const evs = await google.busyTimed(fromISO, toISO);
    return evs.some((ev) => {
      if (excludeId && ev.id === excludeId) return false;
      const s = parisParts(new Date(ev.start)), e = parisParts(new Date(ev.end));
      if (s.date === date && e.date === date) return overlap(s.minutes, e.minutes, t, end);
      return s.date <= date && e.date >= date && !(e.date === date && e.minutes <= 0);
    });
  } catch (e) {}
  return false;
}

// Disponibilités
app.get('/api/availability', (req, res) => res.json(readJson(AVAIL_FILE, DEFAULT_AVAIL)));
app.post('/api/availability', requireAuth, (req, res) => {
  const a = req.body;
  if (!a || typeof a !== 'object' || Array.isArray(a)) return res.status(400).json({ error: 'Format invalide.' });
  writeJson(AVAIL_FILE, a, (e) => (e ? res.status(500).json({ error: 'Échec.' }) : res.json({ ok: true })));
});

// Créneaux libres (public) : ?duration=minutes
function nextDate(ds) { const d = new Date(ds + 'T12:00:00Z'); d.setUTCDate(d.getUTCDate() + 1); return d.toISOString().slice(0, 10); }
app.get('/api/slots', async (req, res) => {
  const av = readJson(AVAIL_FILE, DEFAULT_AVAIL);
  const taken = readJson(BOOK_FILE, []).filter((b) => b.status === 'pending' || b.status === 'confirmed');
  const dur = Math.max(15, parseInt(req.query.duration, 10) || av.defaultDuration || 60);
  const now = parisParts(new Date());
  // Plage : un mois précis (?month=YYYY-MM, sans aucune limite d'horizon) ou, par défaut, ~2 mois à partir d'aujourd'hui.
  let fromDate, toDate;
  const mm = String(req.query.month || '').match(/^(\d{4})-(\d{2})$/);
  if (mm) {
    const y = +mm[1], m = +mm[2];
    const first = mm[1] + '-' + mm[2] + '-01';
    const lastDay = new Date(Date.UTC(y, m, 0)).getUTCDate();
    fromDate = first < now.date ? now.date : first;
    toDate = mm[1] + '-' + mm[2] + '-' + String(lastDay).padStart(2, '0');
  } else {
    fromDate = now.date;
    toDate = parisParts(new Date(Date.now() + 62 * 86400000)).date;
  }
  // Anti-doublon : plages occupées dans Google Agenda (ramenées en heure locale FR)
  let busyLocal = [];
  if (google.enabled()) {
    try {
      const busy = await google.busyRanges(new Date(fromDate + 'T00:00:00Z').toISOString(), new Date(toDate + 'T23:59:59Z').toISOString());
      busyLocal = busy.map((r) => { const s = parisParts(new Date(r.start)), e = parisParts(new Date(r.end)); return { sd: s.date, sm: s.minutes, ed: e.date, em: e.minutes }; });
    } catch (e) { busyLocal = []; }
  }
  // Jours entièrement bloqués (événements « journée entière » de l'agenda : congés, absences…)
  let gBlocked = [];
  if (google.enabled()) {
    try { gBlocked = await google.blockedDays(new Date(fromDate + 'T00:00:00Z').toISOString(), new Date(toDate + 'T23:59:59Z').toISOString()); } catch (e) { gBlocked = []; }
  }
  function busyClash(ds, t, d) {
    return busyLocal.some((b) => {
      if (b.sd === ds && b.ed === ds) return overlap(b.sm, b.em, t, t + d);
      return b.sd <= ds && b.ed >= ds && !(b.ed === ds && b.em <= 0);
    });
  }
  const out = [];
  // Heures cochables : toutes les 1h30 (09:30,11:00,12:30,14:00,15:30,17:00,18:30) + 13:00,14:30,16:00 (grille du samedi)
  const FIXED = [570, 660, 750, 780, 840, 870, 930, 960, 1020, 1110];
  let cur = fromDate, guard = 0;
  while (cur <= toDate && guard < 400) {
    const ds = cur; cur = nextDate(cur); guard++;
    if ((av.blockedDates || []).indexOf(ds) >= 0 || gBlocked.indexOf(ds) >= 0) continue;
    // Semaine spécifique (override) prioritaire ; sinon modèle par défaut « toutes les semaines ».
    const wk = av.weekOverrides && av.weekOverrides[mondayOf(ds)];
    const raw = wk ? (wk[String(dowOf(ds))] || []) : ((av.weekly && av.weekly[String(dowOf(ds))]) || []);
    if (!raw.length) continue;
    // Heures cochées ce jour-là. Nouveau format : ["09:30","11:00"]. Ancien format : [{start,end}] -> heures fixes comprises dans une plage.
    let selMin;
    if (typeof raw[0] === 'string') {
      selMin = raw.map(hm).filter((m) => FIXED.indexOf(m) >= 0);
    } else {
      const wins = raw.map((w) => ({ s: hm(w.start), e: hm(w.end) }));
      selMin = FIXED.filter((t) => wins.some((w) => w.s <= t && t < w.e));
    }
    if (!selMin.length) continue;
    const bkDay = taken.filter((b) => b.date === ds).map((b) => ({ s: hm(b.time), e: hm(b.time) + blockMin(b, dur) }));
    // Décalage « RDV long » généralisé (cascade) : on parcourt les créneaux cochés dans l'ordre ; si un RDV occupe
    // un créneau et déborde sur le suivant, ce suivant est proposé à l'heure de fin du RDV (ex. RDV 2h à 15h30 -> 17h00 devient 17h30).
    // Seuls les créneaux situés à 1h30 ou plus du début du RDV sont décalés ; un créneau plus proche (grille du samedi :
    // 15h30 / 16h00) est une alternative au RDV pris -> il est fermé, pas décalé.
    const cands = [];
    let floor = -1, from = -1;
    selMin.slice().sort((a, b) => a - b).forEach((t0) => {
      const t = t0 < floor && t0 >= from ? floor : t0;
      cands.push(t);
      const bk = bkDay.find((b) => b.s === t0 || b.s === t);
      if (bk && bk.e > floor) { floor = bk.e; from = bk.s + MAX_RDV_MIN; }
    });
    const slots = [];
    cands.sort((a, b) => a - b).forEach((t) => {
      if (ds === now.date && t < now.minutes + (av.minNoticeHours || 0) * 60) return;
      if (bkDay.some((b) => overlap(b.s, b.e, t, t + dur))) return;
      if (busyClash(ds, t, dur)) return;
      const p = pad(t);
      if (slots.indexOf(p) < 0) slots.push(p);
    });
    if (slots.length) out.push({ date: ds, slots });
  }
  res.json({ duration: dur, month: mm ? (mm[1] + '-' + mm[2]) : null, days: out });
});

// Nouvelle demande (public)
app.post('/api/booking', (req, res) => {
  const b = req.body || {};
  const name = String(b.name || '').trim(), phone = String(b.phone || '').trim();
  const date = String(b.date || '').trim(), time = String(b.time || '').trim();
  if (!name || !/^[+0-9 .]{6,20}$/.test(phone) || !/^\d{4}-\d{2}-\d{2}$/.test(date) || !/^\d{2}:\d{2}$/.test(time)) {
    return res.status(400).json({ error: 'Informations incomplètes ou invalides.' });
  }
  const av = readJson(AVAIL_FILE, DEFAULT_AVAIL);
  const dur = Math.max(15, parseInt(b.duration, 10) || av.defaultDuration || 60);
  const books = readJson(BOOK_FILE, []);
  const clash = books.some((x) => (x.status === 'pending' || x.status === 'confirmed') && x.date === date && overlap(hm(x.time), hm(x.time) + blockMin(x, dur), hm(time), hm(time) + dur));
  if (clash) return res.status(409).json({ error: "Ce créneau vient d'être pris, merci d'en choisir un autre." });
  let firstname = String(b.firstname || '').trim(), lastname = String(b.lastname || '').trim();
  if (!firstname && name) { const _p = name.split(/\s+/); firstname = _p.shift() || ''; if (!lastname) lastname = _p.join(' '); }
  const email = String(b.email || '').trim();
  const rec = {
    id: Date.now().toString(36) + crypto.randomBytes(3).toString('hex'),
    token: crypto.randomBytes(16).toString('hex'),
    name: name.slice(0, 80), firstname: firstname.slice(0, 60), lastname: lastname.slice(0, 60),
    phone: phone.slice(0, 20), email: email.slice(0, 120),
    prestation: String(b.prestation || '').slice(0, 120), motif: String(b.motif || '').slice(0, 500),
    date, time, durationMin: dur, status: 'pending', createdAt: new Date().toISOString(),
  };
  books.push(rec);
  writeJson(BOOK_FILE, books, (e) => {
    if (e) return res.status(500).json({ error: 'Échec.' });
    upsertPatient(rec); // alimente l'annuaire patients avec les rendez-vous pris en ligne
    sendPush('🗓️ Nouvelle demande de RDV', rec.name + ' — ' + frWhen(rec) + (rec.motif ? ' · ' + rec.motif : ''), '/admin/'); // notif appli Laetitia
    // Laetitia est notifiée par Google Agenda (événement « ⏳ DEMANDE » + email « nouveaux événements ») — plus de SMS pour elle.
    if (google.enabled()) google.createEvent(rec).then(function (id) { if (id) { const bb = readJson(BOOK_FILE, []); const k = bb.findIndex((x) => x.id === rec.id); if (k >= 0) { bb[k].gcalId = id; writeJson(BOOK_FILE, bb, () => {}); } } });
    res.json({ ok: true });
  });
});

// Liste des demandes (console)
app.get('/api/bookings', requireAuth, (req, res) => res.json(readJson(BOOK_FILE, [])));
// Accepter / refuser / ajuster (console)
app.post('/api/bookings/:id', requireAuth, async (req, res) => {
  const books = readJson(BOOK_FILE, []);
  const i = books.findIndex((x) => x.id === req.params.id);
  if (i < 0) return res.status(404).json({ error: 'Demande introuvable.' });
  const u = req.body || {};
  // --- Modification complète d'un RDV existant (horaires + coordonnées + motif) depuis l'application ---
  if (u.reschedule) {
    const b0 = books[i];
    const nd = String(u.date || b0.date), nt = String(u.time || b0.time);
    if (!/^\d{4}-\d{2}-\d{2}$/.test(nd) || !/^\d{2}:\d{2}$/.test(nt)) return res.status(400).json({ error: 'Date ou heure invalide.' });
    const ndur = u.durationMin ? Math.max(15, parseInt(u.durationMin, 10)) : (b0.durationMin || 60);
    const clash = books.some((x, j) => j !== i && (x.status === 'pending' || x.status === 'confirmed') && x.date === nd && overlap(hm(x.time), hm(x.time) + blockMin(x, ndur), hm(nt), hm(nt) + ndur));
    if (clash) return res.status(409).json({ error: "Ce créneau est déjà pris par un autre rendez-vous. Choisissez une autre date ou une autre heure." });
    if (await googleConflict(nd, nt, ndur, b0.gcalId)) return res.status(409).json({ error: "Ce créneau est occupé dans votre agenda Google (congés ou autre événement). Choisissez un autre moment." });
    if (typeof u.firstname === 'string') b0.firstname = u.firstname.trim().slice(0, 60);
    if (typeof u.lastname === 'string') b0.lastname = u.lastname.trim().slice(0, 60);
    if (b0.firstname || b0.lastname) b0.name = ((b0.firstname || '') + ' ' + (b0.lastname || '')).trim();
    if (typeof u.phone === 'string') b0.phone = u.phone.trim().slice(0, 20);
    if (typeof u.email === 'string') b0.email = u.email.trim().slice(0, 120);
    if (typeof u.prestation === 'string') b0.prestation = u.prestation.slice(0, 120);
    if (typeof u.motif === 'string') b0.motif = u.motif.slice(0, 500);
    if ((nd !== b0.date || nt !== b0.time) && b0.status !== 'cancelled') b0.reminderSent = false; // RDV déplacé -> nouveau rappel J-2
    b0.date = nd; b0.time = nt; b0.durationMin = ndur;
    return writeJson(BOOK_FILE, books, (e) => {
      if (e) return res.status(500).json({ error: 'Échec.' });
      const b = books[i];
      upsertPatient(b); // garde l'annuaire à jour (coordonnées, motif habituel)
      if (u.sendReschedule && u.customSms) sendSms(b.phone, u.customSms); // prévenir le patient (optionnel)
      if (google.enabled()) google.updateEvent(b); // met à jour l'événement -> ancien créneau libéré, nouveau bloqué
      res.json({ ok: true, booking: b });
    });
  }
  const prevStatus = books[i].status;
  if (u.status && ['pending', 'confirmed', 'refused', 'cancelled'].indexOf(u.status) >= 0) books[i].status = u.status;
  if (books[i].status === 'confirmed' && prevStatus !== 'confirmed') books[i].reminderSent = false; // (re)confirmé -> rappel à prévoir
  if (u.durationMin) books[i].durationMin = Math.max(15, parseInt(u.durationMin, 10));
  if (typeof u.sendReminder === 'boolean') books[i].sendReminder = u.sendReminder;
  if (books[i].status === 'cancelled') { books[i].reminderSent = true; books[i].sendReminder = false; }
  if (typeof u.note === 'string') books[i].adminNote = u.note.slice(0, 300);
  writeJson(BOOK_FILE, books, (e) => {
    if (e) return res.status(500).json({ error: 'Échec.' });
    const b = books[i];
    if (b.status === 'confirmed') { if (u.sendConfirm !== false) notifyClient(b, u.customSms); google.confirmEvent(b); }
    else if (b.status === 'refused') { if (u.sendRefuse !== false) notifyClient(b, u.customSms); google.deleteEvent(b); }
    else if (b.status === 'cancelled') { if (u.sendCancel) notifyClient(b, u.customSms); google.deleteEvent(b); }
    res.json({ ok: true, booking: b });
  });
});

// ============================================================================
// SMS (smsmode) + acceptation / refus par lien sécurisé (token)
// ============================================================================
const SMS_API_KEY = process.env.SMSMODE_API_KEY || '';
const SMS_SENDER = (process.env.SMS_SENDER || 'LaetiBienf').slice(0, 11);
const OWNER_PHONE = process.env.OWNER_PHONE || '0673962183';
const PUBLIC_BASE = (process.env.PUBLIC_BASE || 'https://laeti-admin.lamidetlm.com').replace(/\/$/, '');

function normPhone(p) {
  let d = String(p).replace(/[^0-9+]/g, '');
  if (d[0] === '+') d = d.slice(1);
  else if (d.slice(0, 2) === '00') d = d.slice(2);
  else if (d[0] === '0') d = '33' + d.slice(1); // numéro français
  return d;
}
function escHtml(s) { return String(s == null ? '' : s).replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;').replace(/"/g, '&quot;'); }
function frWhen(b) { const p = b.date.split('-'); return p[2] + '/' + p[1] + '/' + p[0] + ' à ' + b.time; }

// --- Modèles de SMS (éditables par Laetitia depuis la console) ---
const TPL_FILE = path.join(DATA_DIR, 'sms_templates.json');
const DEFAULT_TPL = {
  confirm: "Bonjour {prenom}, votre rendez-vous du {date} à {heure} avec Laeti'Bienfaits est CONFIRMÉ, à très vite ! Ne pas répondre à ce SMS.",
  reminder: "Rappel : votre rendez-vous du {date} à {heure} avec Laeti'Bienfaits, c'est dans 2 jours, à très vite ! Ne pas répondre à ce SMS.",
  refuse: "Bonjour {prenom}, votre demande de RDV du {date} à {heure} n'a pas été retenue. Appelez le 06 73 96 21 83 pour un autre créneau. Ne pas répondre à ce SMS.",
  cancel: "Bonjour {prenom}, votre RDV du {date} à {heure} avec Laeti'Bienfaits est ANNULÉ. Pour reprendre RDV appelez le 06 73 96 21 83. Ne pas répondre à ce SMS.",
};
function smsTemplates() { return Object.assign({}, DEFAULT_TPL, readJson(TPL_FILE, {})); }
function firstNameOf(b) { return b.firstname || String(b.name || '').trim().split(/\s+/)[0] || ''; }
function fillTpl(tpl, b) {
  const p = String(b.date || '').split('-');
  return String(tpl)
    .replace(/{prenom}/g, firstNameOf(b))
    .replace(/{nom}/g, b.lastname || '')
    .replace(/{date}/g, p[2] ? (p[2] + '/' + p[1] + '/' + p[0]) : '')
    .replace(/{heure}/g, b.time || '')
    .replace(/{motif}/g, b.prestation || b.motif || '');
}
function isMobileFR(phone) { const d = String(phone || '').replace(/[^0-9+]/g, '').replace(/^\+33/, '0').replace(/^0033/, '0'); return /^0[67]\d{8}$/.test(d); }

async function sendSms(to, text) {
  if (!SMS_API_KEY) { console.warn('[sms] clé API absente — SMS ignoré'); return; }
  try {
    const r = await fetch('https://rest.smsmode.com/sms/v1/messages', {
      method: 'POST',
      headers: { 'X-Api-Key': SMS_API_KEY, 'Content-Type': 'application/json', 'Accept': 'application/json' },
      body: JSON.stringify({ recipient: { to: normPhone(to) }, body: { text: text }, from: SMS_SENDER }),
    });
    if (!r.ok) console.warn('[sms] échec ' + r.status + ' : ' + (await r.text().catch(() => '')));
  } catch (e) { console.warn('[sms] erreur : ' + e.message); }
}
function notifyClient(b, customSms) {
  const tpl = smsTemplates();
  if (b.status === 'confirmed') sendSms(b.phone, customSms || fillTpl(tpl.confirm, b));
  else if (b.status === 'refused') sendSms(b.phone, customSms || fillTpl(tpl.refuse, b));
  else if (b.status === 'cancelled') sendSms(b.phone, customSms || fillTpl(tpl.cancel, b));
}

function rdvPage(title, inner) {
  return '<!doctype html><html lang="fr"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1">'
    + '<title>' + title + " — Laeti'Bienfaits</title><style>"
    + 'body{margin:0;font-family:-apple-system,BlinkMacSystemFont,Segoe UI,sans-serif;background:#eef4ea;color:#2b3a26;display:grid;place-items:center;min-height:100vh;padding:20px}'
    + '.box{background:#fff;max-width:440px;width:100%;border-radius:20px;padding:30px 26px;box-shadow:0 20px 60px -28px rgba(43,58,38,.5)}'
    + 'h1{font-size:21px;margin:0 0 14px}.lbl{text-transform:uppercase;letter-spacing:.12em;font-size:12px;font-weight:700;color:#5f7d5c;margin:0 0 8px}'
    + '.card{background:#f7f3ed;border:1px solid rgba(122,155,118,.3);border-radius:14px;padding:16px 18px;margin-bottom:8px;line-height:1.6}'
    + '.big{font-size:20px;font-weight:700;margin-top:6px}label{display:block;font-weight:600;font-size:14px;margin:16px 0 6px}'
    + 'input{width:100%;padding:12px;font-size:16px;border:1px solid rgba(122,155,118,.4);border-radius:10px;box-sizing:border-box}'
    + 'button{width:100%;margin-top:12px;padding:15px;font-size:16px;font-weight:700;border:0;border-radius:12px;cursor:pointer;color:#fff}'
    + '.ok{background:#5f7d5c}.no{background:#b0392b}p{line-height:1.6}</style></head><body><div class="box">' + inner + '</div></body></html>';
}

// Page ouverte depuis le SMS / l'agenda : Laetitia accepte ou refuse
app.get('/r/:token', (req, res) => {
  const books = readJson(BOOK_FILE, []);
  const b = books.find((x) => x.token === req.params.token);
  res.type('html');
  if (!b) return res.send(rdvPage('Lien invalide', '<h1>Lien invalide</h1><p>Cette demande est introuvable.</p>'));
  if (b.status !== 'pending') return res.send(rdvPage('Déjà traité', '<h1>Déjà traité</h1><p>Cette demande a déjà été <b>' + (b.status === 'confirmed' ? 'confirmée ✅' : 'refusée') + '</b>.</p>'));
  const inner = '<p class="lbl">Demande de rendez-vous</p>'
    + '<div class="card"><div><b>' + escHtml(b.name) + '</b> — ' + escHtml(b.phone) + '</div>'
    + '<div>' + escHtml(b.prestation || b.motif || '—') + '</div>'
    + '<div class="big">' + frWhen(b) + '</div></div>'
    + '<form method="post" action="/r/' + b.token + '">'
    + '<label>Durée du rendez-vous (minutes)</label>'
    + '<input name="durationMin" type="number" value="' + b.durationMin + '" min="15" step="15">'
    + '<button class="ok" name="action" value="confirm" type="submit">✅ Confirmer le rendez-vous</button>'
    + '<button class="no" name="action" value="refuse" type="submit">❌ Refuser</button></form>';
  res.send(rdvPage('Demande de RDV', inner));
});
app.post('/r/:token', (req, res) => {
  const books = readJson(BOOK_FILE, []);
  const i = books.findIndex((x) => x.token === req.params.token);
  res.type('html');
  if (i < 0) return res.send(rdvPage('Lien invalide', '<h1>Lien invalide</h1>'));
  if (books[i].status !== 'pending') return res.send(rdvPage('Déjà traité', '<h1>Déjà traité</h1><p>Cette demande a déjà été traitée.</p>'));
  if (req.body.action === 'confirm') {
    books[i].status = 'confirmed';
    if (req.body.durationMin) books[i].durationMin = Math.max(15, parseInt(req.body.durationMin, 10));
  } else if (req.body.action === 'refuse') {
    books[i].status = 'refused';
  } else {
    return res.send(rdvPage('Erreur', '<h1>Action inconnue</h1>'));
  }
  writeJson(BOOK_FILE, books, () => {});
  notifyClient(books[i]);
  if (books[i].status === 'confirmed') google.confirmEvent(books[i]); else google.deleteEvent(books[i]);
  const ok = books[i].status === 'confirmed';
  res.send(rdvPage("C'est fait", '<h1>' + (ok ? '✅ Rendez-vous confirmé' : '❌ Rendez-vous refusé') + '</h1><p>' + (ok ? 'Le client va recevoir un SMS de confirmation.' : 'Le client va être prévenu par SMS.') + '</p>'));
});

// Rappels J-2 (vérifié toutes les heures, envoyés en journée à partir de 10h)
function checkReminders() {
  if (parisParts(new Date()).minutes < 10 * 60) return; // pas de SMS en pleine nuit
  const books = readJson(BOOK_FILE, []);
  const tpl = smsTemplates();
  const target = parisParts(new Date(Date.now() + 2 * 86400000)).date;
  let changed = false;
  books.forEach((b) => {
    // Un rappel ne peut pas déjà être parti pour un RDV à plus de 2 jours : marqueur hérité d'un ancien créneau -> on le réarme.
    if (b.status === 'confirmed' && b.reminderSent && b.date > target) { b.reminderSent = false; changed = true; }
    if (b.status === 'confirmed' && b.date === target && !b.reminderSent && b.sendReminder !== false) {
      sendSms(b.phone, fillTpl(tpl.reminder, b));
      b.reminderSent = true; changed = true;
    }
  });
  if (changed) writeJson(BOOK_FILE, books, () => {});
}
setInterval(checkReminders, 3600 * 1000);

// ============================================================================
// MESSAGES SMS (modèles éditables) — Lot 1
// ============================================================================
app.get('/api/sms-templates', requireAuth, (req, res) => res.json(smsTemplates()));
app.post('/api/sms-templates', requireAuth, (req, res) => {
  const b = req.body || {};
  const out = {
    confirm: String(b.confirm != null ? b.confirm : DEFAULT_TPL.confirm).slice(0, 480),
    reminder: String(b.reminder != null ? b.reminder : DEFAULT_TPL.reminder).slice(0, 480),
    refuse: String(b.refuse != null ? b.refuse : DEFAULT_TPL.refuse).slice(0, 480),
    cancel: String(b.cancel != null ? b.cancel : DEFAULT_TPL.cancel).slice(0, 480),
  };
  writeJson(TPL_FILE, out, (e) => (e ? res.status(500).json({ error: 'Échec.' }) : res.json({ ok: true })));
});

// ============================================================================
// ANNUAIRE PATIENTS — Lot 2
// ============================================================================
const PAT_FILE = path.join(DATA_DIR, 'patients.json');
function newId() { return Date.now().toString(36) + crypto.randomBytes(3).toString('hex'); }
function phoneKey(p) { return String(p || '').replace(/[^0-9]/g, ''); }
function upsertPatient(b) {
  const pats = readJson(PAT_FILE, []);
  const k = phoneKey(b.phone);
  let p = k ? pats.find((x) => phoneKey(x.phone) === k) : null;
  if (!p) { p = { id: newId(), createdAt: new Date().toISOString() }; pats.push(p); }
  p.firstname = b.firstname || p.firstname || '';
  p.lastname = b.lastname || p.lastname || '';
  p.phone = b.phone || p.phone || '';
  if (b.email) p.email = b.email;
  if (b.prestation || b.motif) p.motif = b.prestation || b.motif;
  p.updatedAt = new Date().toISOString();
  writeJson(PAT_FILE, pats, () => {});
}
app.get('/api/patients', requireAuth, (req, res) => res.json(readJson(PAT_FILE, [])));
app.post('/api/patients', requireAuth, (req, res) => {
  const b = req.body || {};
  const pats = readJson(PAT_FILE, []);
  let p = b.id ? pats.find((x) => x.id === b.id) : null;
  if (!p) { p = { id: newId(), createdAt: new Date().toISOString() }; pats.push(p); }
  ['firstname', 'lastname', 'phone', 'email', 'motif', 'notes'].forEach((kk) => { if (b[kk] != null) p[kk] = String(b[kk]).slice(0, 600); });
  p.updatedAt = new Date().toISOString();
  writeJson(PAT_FILE, pats, (e) => (e ? res.status(500).json({ error: 'Échec.' }) : res.json({ ok: true, patient: p })));
});
app.post('/api/patients/delete', requireAuth, (req, res) => {
  const id = (req.body || {}).id;
  const pats = readJson(PAT_FILE, []).filter((x) => x.id !== id);
  writeJson(PAT_FILE, pats, (e) => (e ? res.status(500).json({ error: 'Échec.' }) : res.json({ ok: true })));
});
function csvCell(v) { v = String(v == null ? '' : v); return /[";\n]/.test(v) ? '"' + v.replace(/"/g, '""') + '"' : v; }
function parseCsvLine(line) {
  const out = []; let cur = '', q = false;
  for (let i = 0; i < line.length; i++) { const c = line[i];
    if (q) { if (c === '"') { if (line[i + 1] === '"') { cur += '"'; i++; } else q = false; } else cur += c; }
    else { if (c === '"') q = true; else if (c === ';' || c === ',') { out.push(cur); cur = ''; } else cur += c; } }
  out.push(cur); return out.map((s) => s.trim());
}
app.get('/api/patients/export', requireAuth, (req, res) => {
  const pats = readJson(PAT_FILE, []);
  const cols = ['firstname', 'lastname', 'phone', 'email', 'motif', 'notes'];
  const head = ['Prenom', 'Nom', 'Telephone', 'Email', 'Motif', 'Notes'].join(';');
  const rows = pats.map((p) => cols.map((c) => csvCell(p[c])).join(';'));
  res.type('text/csv; charset=utf-8').set('Content-Disposition', 'attachment; filename="patients.csv"').send('﻿' + head + '\n' + rows.join('\n'));
});
app.post('/api/patients/import', requireAuth, (req, res) => {
  const csv = String((req.body || {}).csv || '');
  const lines = csv.split(/\r?\n/).filter((l) => l.trim());
  if (!lines.length) return res.json({ ok: true, added: 0, updated: 0 });
  const pats = readJson(PAT_FILE, []);
  let added = 0, updated = 0;
  const start = /pr[ée]nom|firstname|t[ée]l|phone/i.test(lines[0]) ? 1 : 0;
  for (let i = start; i < lines.length; i++) {
    const c = parseCsvLine(lines[i]);
    const firstname = c[0] || '', lastname = c[1] || '', phone = c[2] || '', email = c[3] || '', motif = c[4] || '', notes = c[5] || '';
    if (!firstname && !lastname && !phone) continue;
    const k = phoneKey(phone);
    let p = k ? pats.find((x) => phoneKey(x.phone) === k) : null;
    if (!p) { p = { id: newId(), createdAt: new Date().toISOString() }; pats.push(p); added++; } else updated++;
    p.firstname = firstname || p.firstname || ''; p.lastname = lastname || p.lastname || ''; p.phone = phone || p.phone || '';
    p.email = email || p.email || ''; p.motif = motif || p.motif || ''; p.notes = notes || p.notes || '';
    p.updatedAt = new Date().toISOString();
  }
  writeJson(PAT_FILE, pats, (e) => (e ? res.status(500).json({ error: 'Échec.' }) : res.json({ ok: true, added, updated })));
});

// ============================================================================
// CRÉATION DE RDV PAR LAETITIA (confirmé direct) — Lot 3
// ============================================================================
app.post('/api/rdv-create', requireAuth, async (req, res) => {
  const b = req.body || {};
  const firstname = String(b.firstname || '').trim(), lastname = String(b.lastname || '').trim();
  const phone = String(b.phone || '').trim();
  const date = String(b.date || '').trim(), time = String(b.time || '').trim();
  if (!firstname || !lastname || !/^\d{4}-\d{2}-\d{2}$/.test(date) || !/^\d{2}:\d{2}$/.test(time)) {
    return res.status(400).json({ error: 'Informations incomplètes ou invalides.' });
  }
  const av = readJson(AVAIL_FILE, DEFAULT_AVAIL);
  const dur = Math.max(15, parseInt(b.duration, 10) || av.defaultDuration || 60);
  const books = readJson(BOOK_FILE, []);
  const clash = books.some((x) => (x.status === 'pending' || x.status === 'confirmed') && x.date === date && overlap(hm(x.time), hm(x.time) + blockMin(x, dur), hm(time), hm(time) + dur));
  if (clash) return res.status(409).json({ error: "Ce créneau est déjà occupé, choisissez-en un autre." });
  if (await googleConflict(date, time, dur, null)) return res.status(409).json({ error: "Ce créneau est occupé dans votre agenda Google (congés ou autre événement). Choisissez un autre moment." });
  const rec = {
    id: newId(), token: crypto.randomBytes(16).toString('hex'),
    name: (firstname + ' ' + lastname).trim(), firstname, lastname,
    phone: phone.slice(0, 20), email: String(b.email || '').slice(0, 120),
    prestation: String(b.prestation || b.motif || '').slice(0, 120), motif: String(b.motif || '').slice(0, 500),
    date, time, durationMin: dur, status: 'confirmed', source: 'admin',
    sendReminder: b.sendReminder !== false, createdAt: new Date().toISOString(),
  };
  books.push(rec);
  upsertPatient(rec);
  writeJson(BOOK_FILE, books, (e) => {
    if (e) return res.status(500).json({ error: 'Échec.' });
    if (b.sendConfirm !== false && isMobileFR(rec.phone)) notifyClient(rec, b.customSms);
    if (google.enabled()) google.createEvent(Object.assign({}, rec, { confirmed: true })).then((id) => { if (id) { const bb = readJson(BOOK_FILE, []); const k = bb.findIndex((x) => x.id === rec.id); if (k >= 0) { bb[k].gcalId = id; writeJson(BOOK_FILE, bb, () => {}); } } });
    res.json({ ok: true, booking: rec });
  });
});

// ============================================================================
// Notifications push (Web Push / VAPID) — alerte Laetitia à chaque nouvelle demande
// ============================================================================
app.get('/api/push/key', (req, res) => res.type('text/plain').send(VAPID_PUBLIC || ''));
app.get('/api/push/status', requireAuth, (req, res) => res.json({ enabled: pushEnabled(), count: readJson(PUSH_FILE, []).length }));
app.post('/api/push/subscribe', requireAuth, (req, res) => {
  const sub = req.body;
  if (!sub || !sub.endpoint) return res.status(400).json({ error: 'Abonnement invalide.' });
  const subs = readJson(PUSH_FILE, []);
  if (!subs.some((s) => s.endpoint === sub.endpoint)) subs.push(sub);
  writeJson(PUSH_FILE, subs, (e) => (e ? res.status(500).json({ error: 'Échec.' }) : res.json({ ok: true })));
});
app.post('/api/push/test', requireAuth, async (req, res) => {
  await sendPush('🔔 Notifications activées', 'Vous serez prévenue ici à chaque nouvelle demande de rendez-vous.', '/admin/');
  res.json({ ok: true });
});
async function sendPush(title, body, url) {
  if (!pushEnabled()) return;
  const subs = readJson(PUSH_FILE, []);
  if (!subs.length) return;
  const payload = JSON.stringify({ title: title, body: body, url: url || '/admin/' });
  const keep = [];
  await Promise.all(subs.map(async (s) => {
    try { await webpush.sendNotification(s, payload); keep.push(s); }
    catch (e) { const c = e && e.statusCode; if (c !== 404 && c !== 410) keep.push(s); } // 404/410 = abonnement expiré -> retiré
  }));
  if (keep.length !== subs.length) writeJson(PUSH_FILE, keep, () => {});
}

// ---- Statiques -------------------------------------------------------------
app.use('/uploads', express.static(UPLOAD_DIR, { maxAge: '7d', fallthrough: false }));
// La console admin n'est servie que sur le domaine canonique. Ailleurs (ancien sous-domaine
// laeti-admin.lamidetlm.com, conservé pour /api /uploads /r) -> 301 vers laeti-bienfaits.fr/admin/.
function adminCanonicalHost(req) {
  const host = (req.headers.host || '').toLowerCase();
  return host.indexOf('laeti-bienfaits.fr') !== -1 || /^(localhost|127\.0\.0\.1)(:\d+)?$/.test(host); // + essais en local
}
app.use('/admin', (req, res, next) => {
  if (req.headers.host && !adminCanonicalHost(req)) return res.redirect(301, 'https://laeti-bienfaits.fr' + req.originalUrl);
  next();
});
app.use('/admin', express.static(path.join(__dirname, 'admin'), { extensions: ['html'] }));
app.get('/api/health', (req, res) => res.json({ ok: true }));
app.get('/', (req, res) => res.redirect(req.headers.host && !adminCanonicalHost(req) ? 'https://laeti-bienfaits.fr/admin/' : '/admin/'));

app.listen(PORT, process.env.HOST || undefined, () => { // HOST=127.0.0.1 en local : pas d'accès depuis le réseau
  console.log('[laeti-admin] écoute sur :' + PORT + ' — données dans ' + DATA_DIR);
});
