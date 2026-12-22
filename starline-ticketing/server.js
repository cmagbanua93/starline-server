/* StarLine Field Ops — standalone server
 * Zero dependencies. Run with:  node server.js
 * Data stored in ./db.json
 */
const http = require('http');
const fs = require('fs');
const path = require('path');
const crypto = require('crypto');
const zlib = require('zlib');

const PORT = process.env.PORT || 3000;
const DB_FILE = process.env.DB_FILE || path.join(__dirname, 'db.json');
const PUBLIC = path.join(__dirname, 'public');
/* photos live next to the database (on the mounted volume), NOT inside db.json */
const PHOTO_DIR = process.env.PHOTO_DIR || path.join(path.dirname(DB_FILE), 'photos');
/* Everything here lives in one JSON file on one volume. BACKUP_TOKEN opens a
   read-only endpoint so a scheduled job elsewhere can keep copies off this disk. */
const BACKUP_TOKEN = process.env.BACKUP_TOKEN || '';
/* The monitoring service already knows who each PPPoE account belongs to (it
   joins the billing export to the router every cycle) and whether they are
   online right now. Tickets ask it rather than keeping a second customer list. */
const MONITOR_URL = (process.env.MONITOR_URL || '').replace(/\/$/, '');
const MONITOR_TOKEN = process.env.MONITOR_TOKEN || '';
/* The FTTH map owns the network inventory. A completed installation is written
   there, so the map becomes correct through ordinary work rather than upkeep. */
const FTTH_URL = (process.env.FTTH_URL || '').replace(/\/$/, '');
const FTTH_TOKEN = process.env.FTTH_TOKEN || '';
try { fs.mkdirSync(PHOTO_DIR, { recursive: true }); } catch (e) { console.error('Cannot create photo dir:', e.message); }

/* ---------------- database (JSON file) ---------------- */
/* Moving to a new Railway service: copy the old service's data in before loading it
   (only when IMPORT_FROM + IMPORT_TOKEN are set — see import-old.js). */
if (process.env.IMPORT_FROM && process.env.IMPORT_TOKEN) {
  try { require('child_process').execFileSync(process.execPath, [path.join(__dirname, 'import-old.js')], { stdio: 'inherit', timeout: 15 * 60 * 1000 }); }
  catch (e) { console.error('[import] did not complete — starting with the data already here'); }
}
let db = { users: [], tickets: [], sessions: {} };
try { db = JSON.parse(fs.readFileSync(DB_FILE, 'utf8')); } catch (e) {}
db.users = db.users || []; db.tickets = db.tickets || []; db.sessions = db.sessions || {};
db.settings = db.settings || { plans: [] };
db.requests = db.requests || [];
/* every movement of stock out of the warehouse to a technician, so "how much was
   released vs how much was used" can be answered exactly */
db.stockLog = db.stockLog || [];

/* ---------------- repair issue types ----------------
 * Each reported repair issue drives a different technician workflow. `flow` picks
 * the step template the app runs; admins can add their own issues and choose which
 * template they follow. */
const REPAIR_FLOWS = ['modem', 'connector', 'nap_reading', 'fiber_cut', 'main_nap', 'generic'];
const DEFAULT_REPAIR_ISSUES = [
  { id: 'ri_modem', label: 'Modem / ONU issue — needs repair or replacement', flow: 'modem' },
  { id: 'ri_connector', label: 'Defective connector', flow: 'connector' },
  { id: 'ri_reading', label: 'High reading — check the NAP box', flow: 'nap_reading' },
  { id: 'ri_fibercut', label: 'Fiber cut — NAP box to subscriber', flow: 'fiber_cut' },
  { id: 'ri_mainnap', label: 'Main NAP problem', flow: 'main_nap' }
];
if (!Array.isArray(db.settings.repairIssues) || !db.settings.repairIssues.length) {
  db.settings.repairIssues = DEFAULT_REPAIR_ISSUES.slice();
} else {
  /* tolerate an older plain-string list */
  db.settings.repairIssues = db.settings.repairIssues.map((x, i) => {
    if (typeof x === 'string') return { id: 'ri' + i + Date.now().toString(36), label: x, flow: 'generic' };
    return { id: x.id || 'ri' + i + Date.now().toString(36), label: String(x.label || ''), flow: REPAIR_FLOWS.includes(x.flow) ? x.flow : 'generic' };
  }).filter(x => x.label);
}

/* ---------------- elapsed-time helper ----------------
 * Stored as text as well as milliseconds so every screen (and any export) shows
 * the same wording without recomputing it. */
/* The installation form captures first and last name separately, because billing
   stores them separately and guessing where a Filipino name splits is how a
   wrong surname ends up on an invoice. Older tickets only have the single
   `cust_name`, so both shapes are read here and nowhere else. */
/* The GPS step stores a point as {lat, lng}, not a string. Stringifying it
   directly wrote "[object Object]" into billing's coordinates field. Billing
   stores "lat,lng" with no space, so that is what is produced here — and an
   unusable point yields nothing rather than a placeholder, since the merge rule
   then leaves whatever billing already had. */
function coordsText(v) {
  if (v && typeof v === 'object') {
    const lat = parseFloat(v.lat), lng = parseFloat(v.lng);
    if (Number.isFinite(lat) && Number.isFinite(lng)) return lat + ',' + lng;
    return '';
  }
  const s = String(v == null ? '' : v).trim();
  if (!s || s === '[object Object]') return '';
  /* tolerate "10.24, 123.79" typed by hand */
  const m = /^(-?\d+(?:\.\d+)?)\s*,\s*(-?\d+(?:\.\d+)?)$/.exec(s);
  return m ? m[1] + ',' + m[2] : s;
}

function subscriberFirst(d) {
  const f = String((d && d.cust_fname) || '').trim();
  if (f) return f;
  const parts = String((d && d.cust_name) || '').trim().split(/\s+/).filter(Boolean);
  return parts.length > 1 ? parts.slice(0, -1).join(' ') : (parts[0] || '');
}
function subscriberLast(d) {
  const l = String((d && d.cust_lname) || '').trim();
  if (l) return l;
  const parts = String((d && d.cust_name) || '').trim().split(/\s+/).filter(Boolean);
  return parts.length > 1 ? parts[parts.length - 1] : '';
}
function subscriberName(d) {
  const f = String((d && d.cust_fname) || '').trim();
  const l = String((d && d.cust_lname) || '').trim();
  const joined = [f, l].filter(Boolean).join(' ');
  return joined || String((d && d.cust_name) || '').trim();
}

function humanDuration(ms) {
  if (!(ms > 0)) return 'less than a minute';
  const mins = Math.floor(ms / 60000);
  if (mins < 1) return 'less than a minute';
  if (mins < 60) return mins + (mins === 1 ? ' minute' : ' minutes');
  const hrs = Math.floor(mins / 60), rm = mins % 60;
  if (hrs < 48) return hrs + (hrs === 1 ? ' hour' : ' hours') + (rm ? ' ' + rm + (rm === 1 ? ' minute' : ' minutes') : '');
  const days = Math.floor(hrs / 24), rh = hrs % 24;
  return days + (days === 1 ? ' day' : ' days') + (rh ? ' ' + rh + (rh === 1 ? ' hour' : ' hours') : '');
}
/* warehouse/office stock: cables are reel types {id, name, meters (per reel), qty (pcs)};
   items are any other stock {id, name, qty} */
db.warehouse = db.warehouse || { connectors: 0, cables: [], items: [] };
db.warehouse.connectors = Math.max(0, parseInt(db.warehouse.connectors) || 0);
db.warehouse.connBlue = Math.max(0, parseInt(db.warehouse.connBlue) || 0);
db.warehouse.connGreen = Math.max(0, parseInt(db.warehouse.connGreen) || 0);
db.warehouse.items = db.warehouse.items || [];
/* remnants handed back by technicians: part-used reels that are back at the office
   and can be re-issued. Kept apart from full reels so nobody re-issues one by
   accident thinking it holds a full 1000 m. */
db.warehouse.remnants = db.warehouse.remnants || [];

/* ---------------- reel register ----------------
 * Every physical reel is one object with a code that is written on its tag. That
 * code is what makes a reel accountable: it shows on the job that drew from it, in
 * the usage log, and in the register, so a reel cannot quietly leave the company.
 * A reel below REEL_EMPTY_M is spent; below REEL_LOW_M it is warned about, because
 * starting a long run on a nearly-empty reel is what forces a mid-span joint. */
const REEL_EMPTY_M = 2;
const REEL_LOW_M = 100;
/* Slack between a meter-mark reading and the system figure before it counts as a discrepancy. */
const READING_TOL_M = 5;
db.reelSeq = db.reelSeq || 0;
/* Append-only audit trail: issued, drawn, shortfall, returned, received, reconciled.
   Nothing edits a reel's metres without leaving a row here. */
db.reelLog = db.reelLog || [];

function cablePrefix(name) {
  const words = String(name || '').toUpperCase().replace(/[^A-Z0-9]+/g, ' ').trim().split(' ').filter(Boolean);
  let p = words.map(w => w[0]).join('').replace(/[^A-Z]/g, '');
  if (p.length < 2) p = String(name || '').toUpperCase().replace(/[^A-Z0-9]/g, '').slice(0, 3);
  return p.slice(0, 3) || 'CBL';
}
function nextReelCode(name) {
  db.reelSeq += 1;
  return cablePrefix(name) + '-' + String(db.reelSeq).padStart(4, '0');
}
function round2(n) { return Math.round((parseFloat(n) || 0) * 100) / 100; }

/* One row per reel event. `expected` vs `counted` on a reconcile is deliberately
   kept even when they match, so a clean count is evidence too. */
function logReel(reel, event, detail) {
  db.reelLog.push(Object.assign({
    id: 'rl' + Date.now().toString(36) + Math.random().toString(36).slice(2, 6),
    ts: Date.now(),
    reelId: reel ? reel.id : '', code: reel ? reel.code : '', name: reel ? reel.name : '',
    event
  }, detail || {}));
  if (db.reelLog.length > 20000) db.reelLog = db.reelLog.slice(-20000);
}

/* ---- FIC connectors: blue and green ----
   inv.connectors stays the TOTAL, so every older screen, report and the SMS keep
   adding up; connBlue / connGreen split it by colour. Whatever the two colours do
   not cover was counted before colours were tracked ("not sorted") — a job or a
   release of a colour the holder has run out of takes from that first, and the
   next daily count (or an admin adjust) sorts it. Same shape for db.warehouse. */
const CONN_COLOURS = ['blue', 'green'];
const connColour = c => { c = String(c || '').trim().toLowerCase(); return CONN_COLOURS.includes(c) ? c : ''; };
const CONN_NAME = { blue: 'FIC Connector (Blue)', green: 'FIC Connector (Green)', '': 'FIC Connector' };
const connKey = c => (c === 'blue' ? 'connBlue' : 'connGreen');
function connFix(inv) {
  inv.connBlue = Math.max(0, parseInt(inv.connBlue) || 0);
  inv.connGreen = Math.max(0, parseInt(inv.connGreen) || 0);
  inv.connectors = Math.max(0, parseInt(inv.connectors) || 0, inv.connBlue + inv.connGreen);
  return inv;
}
function connParts(inv) {
  inv = inv || {};
  const blue = Math.max(0, parseInt(inv.connBlue) || 0), green = Math.max(0, parseInt(inv.connGreen) || 0);
  const total = Math.max(0, parseInt(inv.connectors) || 0, blue + green);
  return { total, blue, green, unsorted: total - blue - green };
}
/* +qty adds to that colour (or to "not sorted" when none is given) */
function connAdd(inv, colour, qty) {
  const q = parseInt(qty) || 0;
  if (!q) return;
  connFix(inv);
  const c = connColour(colour);
  if (q > 0) { inv.connectors += q; if (c) inv[connKey(c)] += q; return; }
  connTake(inv, c, -q);
}
/* takes qty of a colour — that colour first, then "not sorted"; with no colour,
   "not sorted" first, then blue, then green. Returns what could not be covered. */
function connTake(inv, colour, qty) {
  let left = Math.max(0, parseInt(qty) || 0);
  connFix(inv);
  const c = connColour(colour);
  const fromKey = k => { const n = Math.min(inv[k], left); inv[k] -= n; inv.connectors -= n; left -= n; };
  const fromUnsorted = () => { const n = Math.min(connParts(inv).unsorted, left); inv.connectors -= n; left -= n; };
  if (c) { fromKey(connKey(c)); fromUnsorted(); }
  else { fromUnsorted(); fromKey('connBlue'); fromKey('connGreen'); }
  return left;
}
/* ---- NAP-install materials: the NAP box (enclosure) and its cassette(s) ----
   The technician picks sizes on the job; the matching issued item is found by its
   name the way the office typed it in Materials ("NAP Box 16 ports", "Cassette 1x8",
   "FBT cassette"…) and taken from their stock when the job is completed. */
const CASSETTE_OPTS = { '4-port cassette (1:4)': 4, '8-port cassette (1:8)': 8, '16-port cassette (1:16)': 16, 'FBT cassette (15/85 + 1:8)': 'fbt' };
function napMaterialMatch(itemName, kind, size) {
  const n = String(itemName || '').toLowerCase();
  const hasNum = k => new RegExp('(^|[^0-9])(1\\s*[:x×]\\s*)?' + k + '(?![0-9])').test(n);
  if (kind === 'enclosure') return /nap/.test(n) && !/cassette|fbt|plc|splitter/.test(n) && hasNum(size);
  if (kind === 'fbt') return /fbt/.test(n);
  if (kind === 'cassette') return /cassette|plc|splitter/.test(n) && !/fbt/.test(n) && hasNum(size);
  return false;
}
/* what a NAP job used, as [{kind, size, label}] */
function napMaterialsOf(d) {
  d = d || {};
  const out = [];
  const enc = parseInt(String(d.nap_enclosure || ''), 10);
  if ([8, 16].includes(enc)) out.push({ kind: 'enclosure', size: enc, label: `${enc}-port NAP box` });
  const cas = CASSETTE_OPTS[d.nap_cassette];
  if (cas === 'fbt') out.push({ kind: 'fbt', size: 8, label: 'FBT cassette (15/85 + 1:8)' });
  else if (cas) out.push({ kind: 'cassette', size: cas, label: `${cas}-port cassette` });
  if (String(d.nap_layout || '').startsWith('Sub-main') && d.nap_cassette) {
    const c2 = parseInt(d.nap_combo_ports, 10);
    if ([4, 8, 16].includes(c2)) out.push({ kind: 'cassette', size: c2, label: `${c2}-port cassette (second, inside the sub-main)` });
  }
  return out;
}
/* ---- required items, checked by the server at completion ----
   The app checks these too, but an app left open across an update runs the OLD
   step list (TKT-2026-0138 was completed without "NAP Box Used" and "Cassette Used"
   that way). Keep in step with WORKFLOWS in public/index.html. */
const REQUIRED_AT_COMPLETION = {
  installation: [
    ['arrival_photo', 'photo', '1. Arrival — Arrival Photo'], ['house_photo', 'photo', '2. House Photo'],
    ['cable_estimate', 'estimate', '3. Cable — Estimated Cable Needed'], ['cable_reel', 'text', '3. Cable — Cable Type Used'],
    ['cable_start', 'text', '3. Cable — Meters Left BEFORE'], ['cable_start_photo', 'photo', '3. Cable — Photo (Before)'],
    ['nap_id', 'text', '4. NAP Box / Area'], ['nap_port', 'text', '4. Port Number'], ['nap_photo', 'photo', '4. Photo of NAP Box Cassette'],
    ['reading_value', 'text', '5. Optical Reading'], ['reading_photo', 'photo', '5. Photo of Power Meter'],
    ['modem_photo', 'photo', '6. Photo of Modem/ONU'], ['modem_serial', 'text', '6. Modem Serial Number'],
    ['location', 'gps', '7. GPS Coordinates'],
    ['cable_end', 'text', '8. Cable — Meters Left AFTER'], ['cable_end_photo', 'photo', '8. Cable — Photo (After)'], ['connectors', 'fic', '8. FIC Connectors Used'],
    ['cust_fname', 'text', '9. First Name'], ['cust_lname', 'text', '9. Last Name'], ['cust_phone', 'text', '9. Contact Number'],
    ['cust_plan', 'text', '9. Subscribed Plan'], ['cust_address', 'text', '9. Complete Address'],
    ['speedtest_photo', 'photo', '10. Speed Test Photo'], ['signature', 'text', '10. Customer Signature'],
  ],
  nap_install: [
    ['cable_estimate', 'estimate', '1. Cable — Estimated Cable Needed'], ['cable_reel', 'text', '1. Cable — Cable Type Used'],
    ['cable_start', 'text', '1. Cable — Meters Left BEFORE'], ['cable_start_photo', 'photo', '1. Cable — Photo (Before)'],
    ['main_nap', 'text', '2. Feeding Box'], ['main_nap_port', 'text', '2. Port Used for the New NAP Box'],
    ['fiber_color', 'text', '2. Fiber Color'], ['main_nap_photo', 'photo', '2. Photo of Main NAP'],
    ['nap_id', 'text', '3. Which planned NAP box'], ['nap_enclosure', 'text', '3. NAP Box Used'], ['nap_cassette', 'text', '3. Cassette Used'],
    ['nap_box_photo', 'photo', '3. Photo of New NAP Box'], ['nap_reading', 'text', '3. NAP Box Reading'],
  ],
};
/* Photos are proof of each step, so they must be taken in step order — the
   reel's meter mark BEFORE lining cannot be photographed after the job is done.
   Checked only on jobs started after this rule went live (photoOrderFrom), so
   jobs already under way are not stuck. */
const PHOTO_STEPS = {
  installation: [['arrival_photo'], ['house_photo'], ['cable_start_photo'], ['nap_photo'], ['reading_photo'], ['modem_photo'], [], ['cable_end_photo'], [], ['speedtest_photo']],
  nap_install: [['cable_start_photo'], ['main_nap_photo'], ['nap_box_photo', 'nap_reading_photo'], ['post_photo'], ['cable_end_photo']],
  nap_survey: [['nap_box_photo', 'nap_reading_photo'], ['post_photo']],
};
const PHOTO_LABEL = { arrival_photo: 'Arrival Photo', house_photo: 'House Photo', cable_start_photo: 'Cable meter mark (Before)', nap_photo: 'NAP Box Cassette',
  reading_photo: 'Power Meter Reading', modem_photo: 'Modem/ONU', cable_end_photo: 'Cable meter mark (After)', speedtest_photo: 'Speed Test',
  main_nap_photo: 'Main NAP', nap_box_photo: 'New NAP Box', nap_reading_photo: 'NAP Reading', post_photo: 'Post with NAP Box' };
if (!db.settings.photoOrderFrom) db.settings.photoOrderFrom = Date.now();
if (!db.settings.repairOrderFrom) db.settings.repairOrderFrom = Date.now();   // repairs joined the photo-order check later
/* ---- strict cable rules (keep in step with CABLE_* in public/index.html) ----
   Jobs started before the rules went live keep the old optional repair fields. */
if (!db.settings.cableRuleFrom) db.settings.cableRuleFrom = Date.now();
const CABLE_RULE_DEFAULTS = { installation: 15, nap_install: 15, fiber_cut: 10, repair: 5, lateStartMin: 60 };
const CABLE_LOCK_KEYS = ['cable_used_yn', 'cable_estimate', 'cable_reel', 'cable_reel_name', 'cable_reel_code', 'cable_start', 'cable_start_override', 'cable_start_photo'];
function cableRules() { return Object.assign({}, CABLE_RULE_DEFAULTS, db.settings.cableRules || {}); }
const cableNo = (d) => /^No/.test(String((d || {}).cable_used_yn || ''));
function fieldOnSrv(d, f) { return f.when !== 'cable' || /^Yes/.test(String((d || {}).cable_used_yn || '')); }
function needsSrv(t, f) { return !!f.req && fieldOnSrv(t.data || {}, f) && !(f.newRule && (t.started || t.created || 0) < db.settings.cableRuleFrom); }
const photoTime = (d, k) => { const v = d[k]; const n = v && typeof v === 'object' && v.img ? Number(v.time) : NaN; return isFinite(n) && n > 0 ? n : null; };
/* block: the technician may not complete. flag: completes, but goes on the office's red list. */
function cableTiming(t) {
  const d = t.data || {}, out = { block: [], flag: [] };
  if (cableNo(d) || !((t.started || t.created || 0) >= db.settings.cableRuleFrom)) return out;
  const r = cableRules(), a = photoTime(d, 'cable_start_photo'), b = photoTime(d, 'cable_end_photo'), arr = photoTime(d, 'arrival_photo');
  const min = Number(r[t.type === 'repair' ? (t.issueFlow === 'fiber_cut' ? 'fiber_cut' : 'repair') : t.type]) || 0;
  const mins = (ms) => Math.max(0, Math.round(ms / 60000));
  if (a && b && min > 0 && b - a < min * 60000)
    out.block.push('Cable meter-mark photos: the AFTER photo was taken only ' + mins(b - a) + ' min after the BEFORE photo (at least ' + min +
      ' min is expected). The BEFORE photo must be taken at the reel before any cable is pulled — not at the end of the job. Call the office: only the office can complete this job now.');
  const late = Number(r.lateStartMin) || 0;
  if (a && arr && late > 0 && a - arr > late * 60000)
    out.flag.push('BEFORE cable photo taken ' + mins(a - arr) + ' min after the arrival photo');
  return out;
}
function flagCable(t, msgs, by) {
  if (!msgs.length) return;
  t.cableFlag = { at: Date.now(), by: by || '', msg: msgs.join(' · ') };
  delete t.stockReviewed;
}
/* The step lists themselves live in the app (WORKFLOWS / REPAIR_FLOWS in
   public/index.html). The server reads them from there at start, so its checks
   follow every flow — repairs included — without a second copy to keep in step.
   If they can't be read, the hand-kept lists above are used. */
const FLOWS = (() => {
  try {
    const src = fs.readFileSync(path.join(__dirname, 'public', 'index.html'), 'utf8');
    const grab = (n) => { const i = src.indexOf('const ' + n + ' = {'); const j = src.indexOf('\n};', i); if (i < 0 || j < 0) throw new Error(n + ' not found'); return src.slice(i, j + 3).replace('const ' + n, 'this.' + n); };
    const ctx = {}; require('vm').createContext(ctx);
    require('vm').runInContext(grab('WORKFLOWS') + '\n' + grab('REPAIR_FLOWS'), ctx, { timeout: 1000 });
    if (!ctx.WORKFLOWS || !ctx.REPAIR_FLOWS) throw new Error('empty');
    return { WORKFLOWS: ctx.WORKFLOWS, REPAIR_FLOWS: ctx.REPAIR_FLOWS };
  } catch (e) { console.warn('Could not read the step lists from index.html (' + e.message + ') — using the built-in lists'); return null; }
})();
function stepsOf(t) {
  if (!FLOWS) return null;
  if (t.type === 'repair') return FLOWS.REPAIR_FLOWS[t.issueFlow] || FLOWS.REPAIR_FLOWS.generic || FLOWS.WORKFLOWS.repair || null;
  return FLOWS.WORKFLOWS[t.type] || null;
}
const plain = (x) => String(x || '').replace(/&amp;/g, '&').replace(/<[^>]*>/g, '');
function hasValueSrv(d, f) {
  const v = d[f.k];
  if (f.k === 'cable_estimate' && d.cable_start !== undefined && d.cable_start !== '') return true;   // jobs from before the estimate existed
  if (f.type === 'fic') {
    if (d.connectors_blue !== undefined || d.connectors_green !== undefined) return (parseInt(d.connectors_blue) || 0) + (parseInt(d.connectors_green) || 0) >= (f.min || 0);
    return v != null && String(v) !== '' && (parseInt(v) || 0) >= (f.min || 0);
  }
  if (v == null || (typeof v === 'string' && v.trim() === '')) return false;
  if (f.type === 'photo') return !!(v && typeof v === 'object' && v.img);
  if (f.type === 'map_nap') return !!d.nap_device_id;
  if (f.type === 'gps') return !!(v && v.lat != null && v.lng != null);
  if (f.type === 'items_used') return Array.isArray(v) && v.length > 0;
  return true;
}
function photoOrderProblems(t) {
  const flow = stepsOf(t);
  const steps = flow ? flow.map((st) => st.fields.filter((f) => f.type === 'photo').map((f) => f.k)) : PHOTO_STEPS[t.type];
  if (flow) flow.forEach((st) => st.fields.forEach((f) => { if (f.type === 'photo' && !PHOTO_LABEL[f.k]) PHOTO_LABEL[f.k] = plain(f.label); }));
  const from = t.type === 'repair' ? db.settings.repairOrderFrom : db.settings.photoOrderFrom;
  if (!steps || !((t.started || t.created || 0) >= (from || Infinity))) return [];
  const d = t.data || {};
  const tm = (k) => { const v = d[k]; const n = v && typeof v === 'object' && v.img ? Number(v.time) : NaN; return isFinite(n) && n > 0 ? n : null; };
  const out = [];
  steps.forEach((keys, i) => keys.forEach((k) => {
    const a = tm(k); if (a === null) return;
    for (let j = i + 1; j < steps.length; j++) for (const l of steps[j]) {
      const b = tm(l);
      if (b !== null && a > b + 60000) { out.push(`"${PHOTO_LABEL[k] || k}" (step ${i + 1}) was taken after "${PHOTO_LABEL[l] || l}" (step ${j + 1})`); return; }
    }
  }));
  return out;
}
function missingAtCompletion(t) {
  const flow = stepsOf(t);
  if (flow) {
    const d = t.data || {}, out = [];
    if (t.type === 'modem_pullout' && !t.pppoeUsername) out.push('2. The Modem — PPPoE account in the modem');
    flow.forEach((st) => st.fields.forEach((f) => { if (needsSrv(t, f) && !hasValueSrv(d, f)) out.push(plain(st.title) + ' — ' + plain(f.label)); }));
    return out;
  }
  const list = REQUIRED_AT_COMPLETION[t.type];
  if (!list) return [];
  const d = t.data || {};
  const empty = (v) => v == null || String(v).trim() === '';
  return list.filter(([k, kind]) => {
    const v = d[k];
    if (kind === 'photo') return !(v && typeof v === 'object' && v.img);
    if (kind === 'gps') return !(v && v.lat != null && v.lng != null);
    if (kind === 'estimate') return empty(v) && empty(d.cable_start);   // jobs from before the estimate existed
    if (kind === 'fic') {
      if (d.connectors_blue !== undefined || d.connectors_green !== undefined) return (parseInt(d.connectors_blue) || 0) + (parseInt(d.connectors_green) || 0) < 1;
      return !(parseInt(v) >= 1);
    }
    return empty(v);
  }).map(([, , label]) => label);
}

/* the job's cassette choice decides the box size the map gets */
function napDerive(d) {
  const cas = CASSETTE_OPTS[d && d.nap_cassette];
  if (!cas) return;
  d.nap_ports = String(cas === 'fbt' ? 8 : cas);
  d.nap_tap = cas === 'fbt';
}

/* "this holder really has N of this colour" (office adjust): a colour going up is
   first taken out of the not-sorted pile, because that is what sorting them is. */
function connSet(inv, colour, target) {
  connFix(inv);
  const t = Math.max(0, parseInt(target) || 0);
  const c = connColour(colour);
  if (!c) { inv.connectors += t - connParts(inv).unsorted; return connFix(inv); }
  const k = connKey(c), delta = t - inv[k];
  if (delta > 0) { const move = Math.min(delta, connParts(inv).unsorted); inv[k] += move; inv[k] += delta - move; inv.connectors += delta - move; }
  else if (delta < 0) { inv[k] += delta; inv.connectors += delta; }
  return connFix(inv);
}
/* what a job says it used: { blue, green, plain } — plain = jobs entered before colours */
function connUsedOn(d) {
  d = d || {};
  const hasColour = d.connectors_blue !== undefined || d.connectors_green !== undefined;
  if (hasColour) return { blue: Math.max(0, parseInt(d.connectors_blue) || 0), green: Math.max(0, parseInt(d.connectors_green) || 0), plain: 0 };
  return { blue: 0, green: 0, plain: Math.max(0, parseInt(d.connectors) || 0) };
}

/* inventory model: { connectors: N, cables: [{id, code, name, meters, startMeters, state}] } */
let migratedReels = false;
db.users.forEach(u => {
  u.inv = u.inv || {};
  if (u.inv.connectors === undefined) u.inv.connectors = 0;
  if (!Array.isArray(u.inv.cables)) u.inv.cables = [];
  if (!Array.isArray(u.inv.items)) u.inv.items = [];
  if (typeof u.inv.cable === 'number') {
    if (u.inv.cable > 0) u.inv.cables.push({ id: 'r' + Date.now() + Math.random().toString(36).slice(2, 6), name: 'Stock cable', meters: u.inv.cable });
    delete u.inv.cable;
  }
  /* Backfill reels that pre-date the register, and rescue any that an over-draw
     already pushed below zero — those had silently vanished from every
     "meters > 0" list while still sitting in the file. */
  /* Connectors could be driven negative by the same unfloored subtraction. */
  if (u.inv.connectors < 0) { u.inv.connectors = 0; migratedReels = true; }
  connFix(u.inv);
  u.inv.cables.forEach(r => {
    if (!r.code) { r.code = nextReelCode(r.name); migratedReels = true; }
    if (r.meters < 0) {
      const short = round2(-r.meters);
      r.meters = 0;
      migratedReels = true;
      r.shortfall = round2((r.shortfall || 0) + short);
      logReel(r, 'shortfall_recovered', { techId: u.id, techName: u.name, meters: short,
        note: 'Reel was below zero from an unguarded over-draw and has been floored at 0 m.' });
    }
    r.meters = round2(r.meters);
    /* Set after the rescue above, never before: a reel that had been driven
       negative has no knowable starting length, and recording 0 would read as
       "nothing was ever on it" instead of "we cannot say". */
    if (r.startMeters === undefined) {
      if (r.shortfall > 0) r.startUnknown = true;
      else r.startMeters = round2(r.meters);
    }
    if (!r.state) r.state = r.meters <= REEL_EMPTY_M ? 'empty' : 'open';
    if (!r.issuedAt) r.issuedAt = r.issuedAt || Date.now();
  });
});

/* A rescue that only lived in memory would be undone by the next restart reading
   the same bad figures, so it is written back once at boot. */
if (migratedReels) { try { fs.writeFileSync(DB_FILE, JSON.stringify(db)); } catch (e) { console.error('reel migration save failed:', e.message); } }

/* The reel a technician should be drawing from for a given cable type: oldest
   issued first, so stock rotates and remnants do not pile up forever. */
function activeReelFor(u, cableName) {
  const n = String(cableName || '').trim().toLowerCase();
  return ((u && u.inv && u.inv.cables) || [])
    .filter(r => r.state === 'open' && r.meters > REEL_EMPTY_M && (!n || r.name.toLowerCase() === n))
    .sort((a, b) => (a.issuedAt || 0) - (b.issuedAt || 0))[0] || null;
}

let saveTimer = null;
function saveDB() {
  clearTimeout(saveTimer);
  saveTimer = setTimeout(() => {
    fs.writeFile(DB_FILE, JSON.stringify(db), err => { if (err) console.error('DB save failed:', err.message); });
  }, 150);
}

function flushDB() {
  clearTimeout(saveTimer);
  try { fs.writeFileSync(DB_FILE, JSON.stringify(db)); } catch (e) {}
}
process.on('SIGINT', () => { flushDB(); process.exit(0); });
process.on('SIGTERM', () => { flushDB(); process.exit(0); });

/* ---------------- photo storage (FIX 3) ----------------
 * Photos used to be kept as base64 data: URLs inside ticket.data, which meant
 * every copy of a ticket carried its images. They are now written once to
 * PHOTO_DIR, named by content hash, and referenced by a short "/photos/<hash>.jpg"
 * URL that the browser can cache forever.
 */
const IMG_EXT = { 'image/jpeg': '.jpg', 'image/jpg': '.jpg', 'image/png': '.png', 'image/webp': '.webp', 'image/gif': '.gif' };
const DATA_URL_RE = /^data:(image\/[a-zA-Z0-9.+-]+);base64,([\s\S]+)$/;

function storeDataUrl(dataUrl) {
  const m = DATA_URL_RE.exec(dataUrl);
  if (!m) return null;
  let buf;
  try { buf = Buffer.from(m[2].replace(/\s/g, ''), 'base64'); } catch (e) { return null; }
  if (!buf.length) return null;
  const file = crypto.createHash('sha1').update(buf).digest('hex') + (IMG_EXT[m[1].toLowerCase()] || '.bin');
  const full = path.join(PHOTO_DIR, file);
  try { if (!fs.existsSync(full)) fs.writeFileSync(full, buf); }
  catch (e) { console.error('Photo write failed:', e.message); return null; }
  return '/photos/' + file;
}

/* Walk an object and replace every inline data:image/... string with a /photos/ URL.
   Returns true if anything was moved out. */
function externalizePhotos(node, depth) {
  depth = depth || 0;
  if (!node || typeof node !== 'object' || depth > 6) return false;
  let changed = false;
  for (const k of Object.keys(node)) {
    const v = node[k];
    if (typeof v === 'string') {
      if (v.startsWith('data:image/')) {
        const url = storeDataUrl(v);
        if (url) { node[k] = url; changed = true; }
      }
    } else if (v && typeof v === 'object') {
      if (externalizePhotos(v, depth + 1)) changed = true;
    }
  }
  return changed;
}

/* One-time migration: pull every base64 image already sitting in db.json out to disk.
   A full copy of the original database is written next to it first, so this is
   reversible: stop the service, restore the .bak over db.json, redeploy the old build. */
(function migratePhotos() {
  const needsMigration = db.tickets.some(t => t.data && JSON.stringify(t.data).includes('data:image/'));
  if (!needsMigration) return;

  const backup = DB_FILE + '.pre-photo-migration.bak';
  try {
    if (!fs.existsSync(backup)) {
      fs.copyFileSync(DB_FILE, backup);
      console.log(`Backed up original database -> ${backup} (${(fs.statSync(backup).size / 1048576).toFixed(2)} MB)`);
    }
  } catch (e) {
    console.error('ABORTING MIGRATION — could not write backup:', e.message);
    return;   // never rewrite the database without a safety copy
  }

  let n = 0;
  db.tickets.forEach(t => { if (t.data && externalizePhotos(t.data)) n++; });
  if (n) {
    flushDB();
    console.log(`Moved inline photos out of ${n} ticket(s) -> ${PHOTO_DIR}`);
    try { console.log(`db.json is now ${(fs.statSync(DB_FILE).size / 1048576).toFixed(2)} MB`); } catch (e) {}
  }
})();

/* ---------------- password helpers ---------------- */
function hashPassword(pw) {
  const salt = crypto.randomBytes(16).toString('hex');
  const hash = crypto.scryptSync(pw, salt, 32).toString('hex');
  return salt + ':' + hash;
}
function checkPassword(pw, stored) {
  if (!stored) return false;
  const [salt, hash] = stored.split(':');
  const test = crypto.scryptSync(pw, salt, 32).toString('hex');
  return crypto.timingSafeEqual(Buffer.from(hash, 'hex'), Buffer.from(test, 'hex'));
}

/* Seed default admin on first run */
if (!db.users.length) {
  db.users.push({
    id: 'u' + Date.now(),
    username: 'admin',
    name: 'Administrator',
    role: 'admin',
    pass: hashPassword('admin123')
  });
  saveDB();
  console.log('Created default admin account -> username: admin  password: admin123');
  console.log('CHANGE THIS PASSWORD after first login (Technicians page > Change my password).');
}

/* ---------------- http helpers ---------------- */
/* Already-compressed payloads: gzipping them just burns CPU. */
const NO_GZIP = new Set(['image/jpeg', 'image/png', 'image/webp', 'image/gif', 'image/x-icon']);

/* Central writer: gzips when the client asked for it and it actually helps (FIX 4). */
/* The app's version. A phone that kept the app open across an update is still
   running the old screens (old steps, old checks) — every API reply carries the
   current build so the app can tell, and completions from an old build are refused. */
let APP_BUILD = 'dev';
try { APP_BUILD = crypto.createHash('sha1').update(fs.readFileSync(path.join(__dirname, 'public', 'index.html'))).digest('hex').slice(0, 10); } catch (e) {}
function sendBody(req, res, code, body, type, extra) {
  const headers = Object.assign({ 'Content-Type': type, 'X-App-Build': APP_BUILD }, extra || {});
  if (!Buffer.isBuffer(body)) body = Buffer.from(body);
  if (body.length > 1024 && !NO_GZIP.has(type) && /\bgzip\b/.test(String(req.headers['accept-encoding'] || ''))) {
    let gz = null;
    try { gz = zlib.gzipSync(body, { level: 6 }); } catch (e) {}
    if (gz && gz.length < body.length) {
      body = gz;
      headers['Content-Encoding'] = 'gzip';
      headers['Vary'] = headers['Vary'] ? headers['Vary'] + ', Accept-Encoding' : 'Accept-Encoding';
    }
  }
  headers['Content-Length'] = body.length;
  res.writeHead(code, headers);
  if (req.method === 'HEAD') return res.end();
  res.end(body);
}

function json(res, code, obj) {
  if (!Number.isInteger(code) || code < 100 || code > 599) code = 500;   // never a crash on a bad status
  return sendBody(res.req, res, code, Buffer.from(JSON.stringify(obj)), 'application/json');
}

/* Same as json(), but tags the payload so an unchanged poll costs a 304 with no
   body instead of the whole list (FIX 2). */
function jsonCached(req, res, obj) {
  const body = Buffer.from(JSON.stringify(obj));
  const etag = '"' + crypto.createHash('sha1').update(body).digest('base64') + '"';
  if (req.headers['if-none-match'] === etag) {
    /* the build goes on a 304 too: the browser keeps the cached reply's headers
       otherwise, and an old build number there made the app say "updated" forever */
    res.writeHead(304, { 'ETag': etag, 'Cache-Control': 'no-cache', 'X-App-Build': APP_BUILD });
    return res.end();
  }
  return sendBody(req, res, 200, body, 'application/json', { 'ETag': etag, 'Cache-Control': 'no-cache' });
}
function readBody(req) {
  return new Promise((resolve, reject) => {
    let size = 0; const chunks = [];
    req.on('data', c => {
      size += c.length;
      if (size > 40 * 1024 * 1024) { reject(new Error('Payload too large')); req.destroy(); return; }
      chunks.push(c);
    });
    req.on('end', () => {
      try { resolve(chunks.length ? JSON.parse(Buffer.concat(chunks).toString()) : {}); }
      catch (e) { reject(new Error('Invalid JSON')); }
    });
    req.on('error', reject);
  });
}
function auth(req) {
  const h = req.headers.authorization || '';
  const token = h.startsWith('Bearer ') ? h.slice(7) : null;
  if (!token || !db.sessions[token]) return null;
  const user = db.users.find(u => u.id === db.sessions[token]);
  return user ? { user, token } : null;
}
function publicUser(u) { return { id: u.id, username: u.username, name: u.name, role: u.role, phone: u.phone || '', smsReport: u.smsReport !== false, inv: u.inv || { connectors: 0, cables: [], items: [] } }; }

/* ---------------- customer lookup (via the monitoring service) ----------------
 * The API key stays on this server: the technician's browser never sees it, and
 * a monitoring outage degrades to "lookup unavailable" rather than blocking the
 * job — the customer name can always still be typed by hand.
 */
function lookupError(message, code) {
  const e = new Error(message);
  e.code = code;
  e.isLookup = true;
  return e;
}

/* ---------------- writing an installation onto the FTTH map ----------------
 * Two systems, two databases: this write cannot be atomic with completing the
 * job. So the job always completes, and the map write is queued and retried.
 * A ticket carries its own sync state, and nothing is ever silently dropped.
 */
async function ftthCall(method, pathname, body) {
  if (!FTTH_URL || !FTTH_TOKEN) throw lookupError('The FTTH map is not connected (FTTH_URL / FTTH_TOKEN).', 503);
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), 15000);
  try {
    const r = await fetch(FTTH_URL + pathname, {
      method,
      headers: { 'x-api-key': FTTH_TOKEN, 'content-type': 'application/json' },
      body: body === undefined ? undefined : JSON.stringify(body),
      signal: controller.signal
    });
    let out = {};
    try { out = JSON.parse(await r.text()); } catch (e) {}
    if (!r.ok) throw lookupError(out.error || ('FTTH map returned HTTP ' + r.status), r.status);
    return out;
  } catch (err) {
    /* only our own errors carry an HTTP status; an aborted fetch has code 20, which
       came back to the phone as "Invalid status code: 20" */
    if (err.isLookup) throw err;
    throw lookupError(
      err.name === 'AbortError' ? 'The FTTH map did not answer in time.' : 'Cannot reach the FTTH map right now.',
      502
    );
  } finally {
    clearTimeout(timer);
  }
}

/* Everything the map needs about the subscriber, taken from the job the
   technician actually did. */
function installPayload(t) {
  const d = t.data || {};
  const loc = d.location || {};
  return {
    ticketId: t.id,
    portId: d.nap_port_id,
    /* The modem came from a former subscriber (the technician confirmed it), or billing
       has already given this PPPoE account to this subscriber: the old pin on the map
       gives it up instead of refusing the job. */
    releasePppoe: !!(d.reused_from || (t.billingSync && t.billingSync.state === 'done')),
    subscriber: {
      name: subscriberName(d) || t.customer || '',
      address: d.cust_address || t.address || '',
      phone: d.cust_phone || t.phone || '',
      pppoe_username: t.pppoeUsername || '',
      plan: d.cust_plan || '',
      onu_serial: d.modem_serial || '',
      lat: loc.lat, lng: loc.lng,
      drop_length_m: d.cable_used,
      installed_on: t.completed ? new Date(t.completed).toISOString().slice(0, 10) : null,
      account_no: t.accountNo || '',
      notes: d.final_notes || ''
    }
  };
}

/* ---- a new NAP box onto the map ----
 * The technician recorded where the box is, how big it is and which port feeds
 * it. Without this the office retyped all of that onto the map, or nobody did,
 * and the box stayed invisible to the port picker and to outage tracing. */
/* An existing box being registered (put up before the ticketing system): it goes on
   the map and into billing's areas like a new box, but nothing is installed, drawn
   from stock or connected. */
const isNapJob = t => !!t && (t.type === 'nap_install' || t.type === 'nap_survey');

function napInstallPayload(t) {
  const d = t.data || {};
  const loc = d.location || {};
  const name = String(d.nap_id || '').trim();
  return {
    ticketId: t.id,
    /* Picked from the office's planned boxes: the map finishes that box (its name, moved to this GPS). */
    plannedId: d.nap_planned_id || undefined,
    /* Sub-main box: second cassette on port 1 of the first (see FTTH addCompanionCassette). */
    combo: String(d.nap_layout || '').startsWith('Sub-main') ? { secondary_ports: parseInt(d.nap_combo_ports, 10) || 8 } : undefined,
    nap: {
      name,
      area: name,                       // one value names the box and its billing area
      lat: loc.lat, lng: loc.lng,
      port_count: parseInt(d.nap_ports, 10) || 0,
      tap: !!d.nap_tap || CASSETTE_OPTS[d.nap_cassette] === 'fbt',
      enclosure_ports: parseInt(String(d.nap_enclosure || ''), 10) || undefined,
      address: String(d.main_nap || '').trim(),
      notes: [
        d.nap_reading !== undefined && d.nap_reading !== '' ? 'Reading at install: ' + d.nap_reading + ' dBm' : '',
        String(d.final_notes || '').trim(),
        t.type === 'nap_survey' ? 'Existing box, registered on survey job ' + t.number : 'Installed on job ' + t.number,
      ].filter(Boolean).join(' · '),
    },
    feeder: d.feeder_port_id ? {
      from_port_id: d.feeder_port_id,
      fiber_color: d.fiber_color && d.fiber_color !== 'No Color' ? d.fiber_color : '',
      cable_length_m: d.cable_used,
    } : null,
  };
}

/* What a NAP job still needs before the map will take it. Shared by the push and
   by the pending list, so the office is never told "retry" about a job that
   cannot land, nor told something is missing that the push would accept. */
function napInstallMissing(t) {
  const d = t.data || {};
  const loc = d.location || {};
  const missing = [];
  if (!String(d.nap_id || '').trim()) missing.push('the new box has no name');
  if (loc.lat == null || loc.lng == null) missing.push('no GPS coordinates were captured');
  /* The box size is NOT required. Only a name and a location are, because those
     are the two things that cannot be recovered later from the office — the
     pole is in the field. Jobs finished before the size field existed are placed
     with no ports and the size is set on the map afterwards; a box at the right
     pole is worth far more than no box at all. */
  return missing;
}

/* ---- the new box, registered as a billing Area ----
 * A box put up today does not exist in billing, so the first subscriber hung
 * off it cannot be filed under it — the area picker has no such entry, and the
 * push refuses to write an area billing does not know. Someone had to remember
 * to add it by hand; when they forgot, it surfaced hours later as a failed push
 * with the technician long gone.
 *
 * Deliberately separate from placing the box on the map: they are different
 * systems, and one being down must not cost the other. Idempotent at the
 * billing end, so a re-completed job re-registers nothing. */
/* Which name this box's billing Area should carry.
 *
 * The job names the box when it is installed, because at that moment the box
 * exists nowhere else. From then on the MAP owns the name: it is where boxes get
 * renamed when the tagging is corrected, and a job is a record of one day's work
 * rather than a register of what the box is called today.
 *
 * So once the box is on the map, its map name wins. Without this, correcting a
 * name on the map left billing holding the name typed at installation, and the
 * two drifted apart silently — with a rename every few months, permanently. */
function napAreaName(t) {
  const s = t.ftthSync || {};
  const onMap = s.state === 'done' ? String(s.deviceName || '').trim() : '';
  return onMap || String((t.data || {}).nap_id || '').trim();
}

async function registerBillingArea(t) {
  const name = napAreaName(t);
  if (!name) return;
  /* A box the technician named in the field (not on the office's plan) only reaches
     billing once an admin has approved — or corrected — its name. */
  const d0 = t.data || {};
  if (d0.nap_unplanned && !d0.nap_name_approved) {
    t.areaSync = { state: 'review', at: Date.now(), message: `New box "${name}" was not on the map's plan — its name is waiting for the office to approve` };
    return saveDB();
  }
  if (!MONITOR_URL || !MONITOR_TOKEN) {
    t.areaSync = { state: 'off', message: 'Billing is not connected', at: Date.now() };
    return saveDB();
  }
  try {
    const r = await fetch(MONITOR_URL + '/api/billing-area', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', 'x-api-key': MONITOR_TOKEN },
      body: JSON.stringify({ area: name }),
      signal: AbortSignal.timeout(45000),
    });
    const out = await r.json().catch(() => ({}));
    if (r.ok && out.ok) {
      t.areaSync = {
        state: 'done', at: Date.now(), area: out.area, created: !!out.created,
        message: out.created
          ? '"' + out.area + '" added to billing\'s area list'
          : '"' + out.area + '" was already one of billing\'s areas',
      };
    } else {
      t.areaSync = { state: 'failed', at: Date.now(), error: out.error || ('billing returned HTTP ' + r.status) };
      console.error(`[area] NAP job ${t.number} (${name}) not registered: ${t.areaSync.error}`);
    }
  } catch (e) {
    t.areaSync = { state: 'failed', at: Date.now(), error: e.name === 'TimeoutError' ? 'billing did not answer in time' : e.message };
    console.error(`[area] NAP job ${t.number} (${name}) not registered: ${t.areaSync.error}`);
  }
  /* A sub-main box also holds its second cassette (AREA-LCP1-SUB1-NAP1), which is
     its own billing area: subscribers on it are filed under that name. */
  const comp = t.ftthSync && t.ftthSync.state === 'done' ? String(t.ftthSync.companionName || '').trim() : '';
  if (t.areaSync && t.areaSync.state === 'done' && comp) {
    try {
      const r2 = await fetch(MONITOR_URL + '/api/billing-area', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', 'x-api-key': MONITOR_TOKEN },
        body: JSON.stringify({ area: comp }),
        signal: AbortSignal.timeout(45000),
      });
      const o2 = await r2.json().catch(() => ({}));
      if (r2.ok && o2.ok) t.areaSync.message += ` · "${o2.area}" (second cassette) ${o2.created ? 'added too' : 'already there'}`;
      else t.areaSync = { state: 'failed', at: Date.now(), error: `second cassette "${comp}": ` + (o2.error || ('billing returned HTTP ' + r2.status)) };
    } catch (e) {
      t.areaSync = { state: 'failed', at: Date.now(), error: `second cassette "${comp}": ` + (e.name === 'TimeoutError' ? 'billing did not answer in time' : e.message) };
    }
  }
  saveDB();
}

async function pushNapInstall(t) {
  const d = t.data || {};
  if (!FTTH_URL || !FTTH_TOKEN) {
    t.ftthSync = { state: 'off', message: 'The FTTH map is not connected', at: Date.now() };
    return saveDB();
  }
  /* Say exactly what is missing rather than retrying something that cannot
     succeed — these are the technician's to fix, not the network's. */
  const missing = napInstallMissing(t);
  if (missing.length) {
    t.ftthSync = { state: 'manual', message: 'Not placed on the map — ' + missing.join('; '), at: Date.now() };
    return saveDB();
  }

  const prior = t.ftthSync || {};
  t.ftthSync = { state: 'pending', attempts: (prior.attempts || 0) + 1, lastTry: Date.now() };
  saveDB();
  try {
    /* Survey of an existing box: if the map already has a box by this name, it is the
       same box — keep the map's one rather than planting a second pin. */
    /* Survey: the box is ON the map (picked from it; older jobs matched by name).
       The map box gets the surveyed post's GPS and is marked active — no second pin. */
    if (t.type === 'nap_survey') {
      let devId = d.nap_device_id || prior.deviceId || '';
      if (!devId) {
        const want = String(d.nap_id || '').trim().toUpperCase();
        const out = await ftthCall('GET', '/api/nap-candidates?q=' + encodeURIComponent(want));
        const hit = (out.naps || []).find(n => String(n.name || '').trim().toUpperCase() === want || String(n.area || '').trim().toUpperCase() === want);
        if (hit) devId = hit.id;
      }
      if (devId) {
        const loc = d.location || {};
        const body = { status: 'active' };
        if (loc.lat != null && loc.lng != null) { body.lat = loc.lat; body.lng = loc.lng; }
        const r = await ftthCall('PATCH', '/api/devices/' + encodeURIComponent(devId), body);
        const dev = r.device || {};
        t.ftthSync = { state: 'done', at: Date.now(), deviceId: devId, deviceName: dev.name || d.nap_id, created: false, alreadyThere: true,
          message: `"${dev.name || d.nap_id}" on the map: ${body.lat != null ? 'moved to the surveyed post GPS and ' : ''}marked active` };
        return saveDB();
      }
    }
    const r = await ftthCall('POST', '/api/nap-installs', napInstallPayload(t));
    const dev = r.device || {};
    /* Spell out what the box still needs by hand. A box placed from an old job
       carries its pole and its name but nothing else, and the office has no way
       of knowing that unless the job says so. */
    const sized = [4, 8, 12, 16].includes(parseInt((t.data || {}).nap_ports, 10));
    const todo = [];
    if (!sized) todo.push('set its size — it was placed with no ports');
    if (!r.link) todo.push('draw the cable run from its feeding box');
    t.ftthSync = {
      state: 'done', at: Date.now(), deviceId: dev.id, deviceName: dev.name,
      companionId: r.companion ? r.companion.id : undefined,
      companionName: r.companion ? r.companion.name : undefined,
      created: r.created !== false,
      linked: !!r.link,
      sized,
      movedMeters: r.planned ? r.movedMeters : undefined,
      message: (r.planned ? `Planned box finished on the map — pin moved ${r.movedMeters} m to the actual post`
        : r.created === false ? 'Already on the map' : 'Placed on the map at the recorded GPS')
        + (todo.length ? ' — still to do on the map: ' + todo.join('; ') : ' and connected to its feeding box')
        + (r.companion ? ` · second cassette "${r.companion.name}" added on port 1` : ''),
    };
  } catch (e) {
    const permanent = e.code === 400;
    t.ftthSync = {
      state: permanent ? 'blocked' : 'pending', at: Date.now(),
      attempts: t.ftthSync.attempts, error: e.message,
    };
    console.error(`[ftth] NAP job ${t.number} not placed: ${e.message}`);
  }
  saveDB();
}

async function pushInstall(t) {
  const d = t.data || {};
  if (!d.nap_port_id) {
    /* The NAP was typed by hand rather than picked, so there is no port on the
       map to attach to. Say so plainly instead of retrying forever. */
    t.ftthSync = { state: 'manual', message: 'NAP entered by hand — the map was not updated', at: Date.now() };
    return saveDB();
  }
  if (!FTTH_URL || !FTTH_TOKEN) {
    t.ftthSync = { state: 'off', message: 'The FTTH map is not connected', at: Date.now() };
    return saveDB();
  }
  const prior = t.ftthSync || {};
  t.ftthSync = { state: 'pending', attempts: (prior.attempts || 0) + 1, lastTry: Date.now() };
  saveDB();
  try {
    const r = await ftthCall('POST', '/api/installations', installPayload(t));
    t.ftthSync = {
      state: 'done',
      subscriberId: r.subscriber ? r.subscriber.id : null,
      alreadyThere: !!r.already,
      freed: r.freed ? `${r.freed.name} (now ${r.freed.status}) gave up ${t.pppoeUsername}` : undefined,
      attempts: t.ftthSync.attempts,
      at: Date.now()
    };
    console.log(`[ftth] ticket ${t.number} written to the map (subscriber ${t.ftthSync.subscriberId})`);
  } catch (e) {
    /* A refusal is not an outage. The map saying "that port is taken" or "that
       username is already here" will say the same thing in five minutes, so it
       stops and asks for a person instead of retrying for ever. Only genuine
       unreachability keeps its place in the queue. */
    const permanent = [400, 404, 409].includes(e.code);
    t.ftthSync = Object.assign({}, t.ftthSync, {
      state: permanent ? 'blocked' : 'pending',
      error: e.message
    });
    console.error(`[ftth] ticket ${t.number} ${permanent ? 'refused by the map' : 'not written yet'}: ${e.message}`);
  }
  saveDB();
}

/* ---- pushing a finished installation into billing ----
 * The office used to retype every completed install into TaokiNinam overnight.
 * This does it at the moment the technician closes the job.
 *
 * It is deliberately fire-and-record: the technician's phone never waits on
 * billing, and a failure is kept on the ticket rather than thrown away, because
 * nobody is reviewing these and a silent failure would be worse than the typing
 * it replaces. The monitor holds the billing credentials and does the actual
 * three-step write; this only decides when and with what. */
/* A repair where the technician replaced the modem with one pulled out from a
   disconnected / deactivated subscriber. The PPPoE account lives in the modem, so
   billing moves that account to this subscriber and switches off the old one
   (still inside the defective unit). Same fire-and-record rules as installs. */
const SWAP_ACTION = 'Replaced with a modem from a deactivated account';
/* Every "Action Taken" where the subscriber ends up on a different PPPoE account
   (the old "new unit" wording counts too, for jobs started before the change). */
const SWAP_ACTIONS = ['New modem — different PPPoE account (e.g. sl170)', SWAP_ACTION, 'Modem replaced with a new unit'];
function isModemSwap(t) {
  return t && t.type === 'repair' && t.data && SWAP_ACTIONS.includes(t.data.modem_action) && String(t.data.swap_pppoe || '').trim()
    && String(t.data.swap_pppoe).trim().toLowerCase() !== String(t.pppoeUsername || '').trim().toLowerCase();
}
async function pushModemSwap(t) {
  const d = t.data || {};
  const who = String(t.pppoeUsername || t.accountNo || '').trim();
  if (!who) {
    t.billingSync = { state: 'blocked', at: Date.now(),
      error: 'This repair is not linked to a subscriber in billing, so the replacement modem cannot be moved to anyone. Link the customer, then send it again.' };
    saveDB();
    return;
  }
  t.billingSync = { state: 'pending', at: Date.now() };
  saveDB();
  try {
    const r = await fetch(MONITOR_URL + '/api/billing-modem-swap', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', 'x-api-key': MONITOR_TOKEN },
      body: JSON.stringify({ customer: String(t.pppoeUsername || '').trim(), account: String(t.accountNo || '').trim(), newUsername: String(d.swap_pppoe).trim().toLowerCase(), ticket: t.number, serial: d.modem_serial || '' }),
      signal: AbortSignal.timeout(60000),
    });
    const out = await r.json().catch(() => ({}));
    if (r.ok && out.ok) {
      t.billingSync = { state: 'done', at: Date.now(), recordId: out.recordId, steps: out.steps || [] };
      /* From now on this subscriber is reached through the new account. */
      t.pppoeUsername = String(d.swap_pppoe).trim().toLowerCase();
    } else {
      const bad = (out.steps || []).find(x => x.status === 'failed');
      t.billingSync = { state: 'failed', at: Date.now(), steps: out.steps || [],
        error: out.error || (bad && (bad.detail || `the ${bad.step} step failed`)) || `billing returned HTTP ${r.status}` };
      console.error(`[billing] ticket ${t.number} modem swap not recorded: ${t.billingSync.error}`);
    }
  } catch (e) {
    t.billingSync = { state: 'failed', at: Date.now(), error: e.name === 'TimeoutError' ? 'billing did not answer in time' : e.message };
  }
  saveDB();
}

/* ---- a box the office drew on the FTTH map by hand ----
 * Boxes put up before the ticketing system (or added straight on the map) never
 * went through a NAP-install job, so nothing ever added them to billing's area
 * list — and the first subscriber hung off one was refused by billing. The map
 * is where boxes are made, so a box that exists on the map is a real box: add
 * it to billing's areas just before the subscriber push. A name that is on
 * neither the map nor billing is still refused (that is the typo guard). */
async function mapBoxOnFtth(name) {
  try {
    const out = await ftthCall('GET', '/api/nap-candidates?q=' + encodeURIComponent(name));
    const want = name.toUpperCase();
    return (out.naps || []).some(n => String(n.name || '').trim().toUpperCase() === want ||
                                      String(n.area || '').trim().toUpperCase() === want);
  } catch (e) { return false; }
}
async function ensureMapBoxArea(t) {
  const d = t.data || {};
  const name = String(d.nap_id || '').trim();
  if (!name) return { ok: true };
  const known = catalogCache.data && (catalogCache.data.areas || []);
  if (known && known.includes(name)) return { ok: true };
  const fromMap = !!d.nap_device_id || await mapBoxOnFtth(name);
  if (!fromMap) return { ok: true, skipped: true };          // billing decides, as before
  try {
    const r = await fetch(MONITOR_URL + '/api/billing-area', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', 'x-api-key': MONITOR_TOKEN },
      body: JSON.stringify({ area: name }),
      signal: AbortSignal.timeout(45000),
    });
    const out = await r.json().catch(() => ({}));
    if (!(r.ok && out.ok)) return { ok: false, error: out.error || ('billing returned HTTP ' + r.status) };
    if (catalogCache.data && !catalogCache.data.areas.includes(out.area || name)) catalogCache.data.areas.push(out.area || name);
    if (out.created) {
      t.areaSync = { state: 'done', at: Date.now(), area: out.area || name, created: true,
        message: '"' + (out.area || name) + '" was on the FTTH map but not in billing — added to billing\'s area list' };
      console.log(`[area] ${t.number}: added map box "${out.area || name}" to billing`);
    }
    return { ok: true, created: !!out.created };
  } catch (e) {
    return { ok: false, error: e.name === 'TimeoutError' ? 'billing did not answer in time' : e.message };
  }
}

/* ---- modem pulled out ----
 * Non-payment / cancelled: billing is switched off on the old account, the PPPoE
 * account is disabled on the MikroTik and kept as a spare (same name), and the map
 * pin is marked disconnected. Defective: nothing changes in billing or on the router.
 * Done by the monitor (/api/billing-pullout); retried by hand from the report. */
async function pushPullout(t) {
  const d = t.data || {};
  if (!t.pppoeUsername) { t.pulloutSync = { state: 'blocked', at: Date.now(), error: 'no PPPoE account linked to this job' }; return saveDB(); }
  if (!MONITOR_URL || !MONITOR_TOKEN) { t.pulloutSync = { state: 'off', at: Date.now(), error: 'billing/monitor is not connected' }; return saveDB(); }
  t.pulloutSync = { state: 'pending', at: Date.now() };
  saveDB();
  try {
    const r = await fetch(MONITOR_URL + '/api/billing-pullout', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', 'x-api-key': MONITOR_TOKEN },
      body: JSON.stringify({ username: t.pppoeUsername, account: t.accountNo || '', reason: d.pullout_reason || '',
        condition: d.modem_condition || '', dropRemoved: /^yes/i.test(String(d.drop_removed || '')), ticketId: t.number }),
      signal: AbortSignal.timeout(120000),
    });
    const out = await r.json().catch(() => ({}));
    t.pulloutSync = { state: out.ok ? 'done' : 'failed', at: Date.now(), steps: out.steps || [], error: out.ok ? '' : (out.error || 'monitor returned HTTP ' + r.status) };
  } catch (e) {
    t.pulloutSync = { state: 'failed', at: Date.now(), error: e.name === 'TimeoutError' ? 'the monitor did not answer in time' : e.message };
  }
  saveDB();
}

async function pushBilling(t) {
  if (!MONITOR_URL || !MONITOR_TOKEN) return;
  if (isModemSwap(t)) return pushModemSwap(t);
  if (t.type !== 'installation') return;
  const d = t.data || {};
  const username = String(t.pppoeUsername || '').trim();
  if (!username) {
    t.billingSync = { state: 'blocked', at: Date.now(),
      error: 'No PPPoE account is linked to this job, so there is nothing in billing to update.' };
    saveDB();
    return;
  }
  /* Step 9 is the only source for the subscriber's name now, so an empty one is
     a real gap rather than something to paper over. Pushing blank names would
     silently leave whatever billing already held — usually a placeholder — and
     nobody would ever know. Surfacing it costs one line in the failures panel
     and a click of "Send to billing again" once the name is filled in. */
  const first = subscriberFirst(d), last = subscriberLast(d);
  if (!first && !last) {
    t.billingSync = { state: 'blocked', at: Date.now(),
      error: 'No customer name was entered at Step 9, so billing has nothing to update. Add the name to the job, then send it to billing again.' };
    saveDB();
    return;
  }

  /* The install date is the day the work finished, which is what billing calls
     the subscription date. */
  const done = new Date(t.completed || Date.now());
  const installDate = `${done.getFullYear()}-${String(done.getMonth() + 1).padStart(2, '0')}-${String(done.getDate()).padStart(2, '0')}`;

  const areaOk = await ensureMapBoxArea(t);
  if (!areaOk.ok) {
    t.billingSync = { state: 'failed', at: Date.now(),
      error: `NAP box "${String(d.nap_id || '').trim()}" is on the FTTH map but could not be added to billing's areas: ${areaOk.error}` };
    console.error(`[billing] ticket ${t.number} (${username}) not pushed: ${t.billingSync.error}`);
    saveDB();
    return;
  }

  const payload = {
    username,
    fname: first, lname: last,
    address: String(d.cust_address || t.address || '').trim(),
    area: String(d.nap_id || '').trim(),        // the NAP box name IS the billing area
    phone: String(d.cust_phone || t.phone || '').trim(),
    email: String(d.cust_email || '').trim(),
    coordinates: coordsText(d.location),
    installDate,
    port: String(d.nap_port || '').trim(),
    plan: String(d.cust_plan || '').trim(),
  };

  t.billingSync = { state: 'pending', at: Date.now() };
  saveDB();
  try {
    const r = await fetch(MONITOR_URL + '/api/billing-push', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', 'x-api-key': MONITOR_TOKEN },
      body: JSON.stringify(payload),
      signal: AbortSignal.timeout(150000),
    });
    const out = await r.json().catch(() => ({}));
    if (r.ok && out.ok) {
      t.billingSync = { state: 'done', at: Date.now(), recordId: out.recordId, steps: out.steps || [] };
      /* A new subscriber's account number (given by billing, or assigned during the
         push) comes back with the answer, so the job shows it straight away. */
      const acct = String(out.accountNo || out.account || '').trim();
      if (acct) {
        t.accountNo = acct;
        t.data = t.data || {};
        if (!t.data.cust_account) t.data.cust_account = acct;
      }
    } else {
      /* The monitor reports a step failure in the step itself, not as a
         top-level error. Showing "HTTP 502" instead of "the record did not come
         back with the values that were sent" defeats the point of surfacing it
         at all, so the step's own words win. */
      const bad = (out.steps || []).find(x => x.status === 'failed');
      const why = out.error
        || (bad && (bad.detail || `the ${bad.step} step failed`))
        || `billing returned HTTP ${r.status}`;
      /* The PPPoE account belongs to another active subscriber: retrying would
         never help (and must never succeed) — it needs a person to fix the job. */
      t.billingSync = { state: out.code === 'IN_USE' || r.status === 409 ? 'blocked' : 'failed', at: Date.now(), error: why, steps: out.steps || [] };
      console.error(`[billing] ticket ${t.number} (${username}) not pushed: ${t.billingSync.error}`);
    }
  } catch (e) {
    t.billingSync = { state: 'failed', at: Date.now(), error: e.name === 'TimeoutError' ? 'billing did not answer in time' : e.message };
    console.error(`[billing] ticket ${t.number} (${username}) not pushed: ${t.billingSync.error}`);
  }
  saveDB();
}

/* A failed push is retried on the same clock as the map push. Retrying is safe:
   the monitor skips billing that is already on and a plan that already matches,
   so a repeat cannot move a due date or text the subscriber twice. */
const BILLING_RETRY_MS = 10 * 60 * 1000;
setInterval(() => {
  db.tickets
    .filter(t => t.status === 'completed' && t.billingSync && t.billingSync.state === 'failed')
    .slice(0, 3)
    .forEach(t => { pushBilling(t); });
}, BILLING_RETRY_MS).unref?.();

/* Anything still pending is retried in the background — a redeploy of the map
   during a completion costs a few minutes, not a lost port assignment. */
const FTTH_RETRY_MS = 5 * 60 * 1000;
setInterval(() => {
  const waiting = db.tickets.filter(t => t.ftthSync && t.ftthSync.state === 'pending');
  waiting.slice(0, 5).forEach(t => {
    if (isNapJob(t)) pushNapInstall(t);
    else pushInstall(t);
  });
  /* An area that did not register is retried on the same heartbeat — billing
     being briefly unreachable should cost a few minutes, not a manual entry
     nobody remembers to make. The map write runs first where the box is already
     placed, so the name sent to billing is the one the map holds now. */
  db.tickets
    .filter(t => t.status === 'completed' && isNapJob(t) &&
                 t.areaSync && t.areaSync.state === 'failed')
    .slice(0, 5)
    .forEach(t => {
      const placed = t.ftthSync && t.ftthSync.state === 'done';
      (placed ? pushNapInstall(t).catch(() => {}) : Promise.resolve())
        .then(() => registerBillingArea(t));
    });
}, FTTH_RETRY_MS).unref?.();

let catalogCache = { at: 0, data: null };

async function monitorLookup(pathAndQuery, timeoutMs) {
  if (!MONITOR_URL || !MONITOR_TOKEN) {
    throw lookupError('Customer lookup is not set up yet (MONITOR_URL / MONITOR_TOKEN).', 503);
  }
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), timeoutMs || 12000);
  try {
    const r = await fetch(MONITOR_URL + pathAndQuery, {
      headers: { 'x-api-key': MONITOR_TOKEN },
      signal: controller.signal
    });
    let body = {};
    try { body = JSON.parse(await r.text()); } catch (e) {}
    if (!r.ok) throw lookupError(body.error || ('Lookup failed (HTTP ' + r.status + ')'), r.status === 404 ? 404 : 502);
    return body;
  } catch (err) {
    /* only our own errors carry an HTTP status; an aborted fetch has code 20, which
       came back to the phone as "Invalid status code: 20" */
    if (err.isLookup) throw err;
    throw lookupError(
      err.name === 'AbortError'
        ? 'The monitoring service did not answer in time.'
        : 'Cannot reach the monitoring service right now.',
      502
    );
  } finally {
    clearTimeout(timer);
  }
}

/* ---------------- ticket list shaping (FIX 1) ----------------
 * The list endpoint must never carry image payloads. Every other field is kept
 * so the dashboard, tech list and usage report still render from the list alone;
 * only inline data: blobs are dropped. Post-migration the images are short
 * /photos/ URLs, so nothing is stripped and _partial is false.
 */
function isInlineBlob(v) { return typeof v === 'string' && v.startsWith('data:'); }

function lightData(data) {
  if (!data || typeof data !== 'object') return { data: data, stripped: false };
  let stripped = false;
  const out = Array.isArray(data) ? [] : {};
  for (const k of Object.keys(data)) {
    const v = data[k];
    if (isInlineBlob(v)) { stripped = true; continue; }
    if (v && typeof v === 'object') {
      const inner = lightData(v);
      if (inner.stripped) stripped = true;
      out[k] = inner.data;
    } else out[k] = v;
  }
  return { data: out, stripped };
}

function ticketSummary(t) {
  const light = lightData(t.data);
  const s = Object.assign({}, t, { data: light.data });
  if (light.stripped) s._partial = true;   // client re-fetches the full ticket when opened
  return s;
}
/* Records stock leaving the warehouse for a technician. `qty` is pieces (reels for
   cable) and `meters` the cable length that represents, so the usage report can
   compare metres released against metres consumed. */
/* daily count + 4:45 PM SMS stock report — see stockday.js */
/* An installation the technician started on an earlier day (Manila time) and never
   completed. The modem is pre-activated, so the subscriber is usually already online
   — and billing only starts when the job is completed. Such a job holds back the
   technician's next installation until it is finished, unless the office has put it
   on hold (subscriber not home, waiting for materials…). */
/* ---- jobs left from a previous day ----
   Any job (installation, repair, NAP) given to a technician on an earlier day and
   not completed — whether started or not — must be done before they start or
   raise a job from today. The old jobs themselves can be worked in any order.
   The office can put a job on hold when it really cannot be finished yet. */
/* the day the job was given to the technician — starting it later does not make it "today's" */
function jobDay(t) {
  return stockDay.manilaDay(t.assignedAt || t.created);
}
function unfinishedJobs(user, exceptId) {
  const today = stockDay.manilaDay();
  /* a NAP survey is office paperwork for a box that already exists — it neither holds
     back other work nor is held back by it */
  return db.tickets.filter(t => t.assignedTo === user.id && (t.status === 'open' || t.status === 'in_progress')
    && t.type !== 'nap_survey' && t.id !== exceptId && !(t.hold && t.hold.at) && jobDay(t) < today);
}
function unfinishedMessage(list) {
  const names = list.slice(0, 3).map(t => `${t.number}${t.pppoeUsername ? ' (' + t.pppoeUsername + ')' : t.customer ? ' (' + t.customer + ')' : ''}`).join(', ');
  return `Finish your unfinished job${list.length === 1 ? '' : 's'} from a previous day first: ${names}${list.length > 3 ? ' and ' + (list.length - 3) + ' more' : ''}. Complete ${list.length === 1 ? 'it' : 'them'} (or ask the office to put ${list.length === 1 ? 'it' : 'them'} on hold), then start the new job.`;
}
const stockDay = require('./stockday')({ db, saveDB, logStock, logReel, round2, REEL_EMPTY_M, READING_TOL_M, connParts, connFix, CONN_NAME });

function logStock(tech, kind, name, qty, meters, source, by, codes) {
  const q = parseFloat(qty) || 0;
  if (!tech || !q) return;
  db.stockLog.push({
    id: 's' + Date.now().toString(36) + Math.random().toString(36).slice(2, 6),
    ts: Date.now(),
    techId: tech.id, techName: tech.name,
    kind, name: String(name || '').trim() || (kind === 'connector' ? CONN_NAME[''] : ''),
    qty: q, meters: parseFloat(meters) || 0,
    codes: Array.isArray(codes) ? codes.slice() : (codes ? [codes] : []),
    source: source || 'direct', by: by || ''
  });
  if (db.stockLog.length > 5000) db.stockLog = db.stockLog.slice(-5000);
}

function addItemTo(u, name, qty) {
  u.inv = u.inv || { connectors: 0, cables: [], items: [] };
  u.inv.items = u.inv.items || [];
  const n = String(name || '').trim();
  const q = parseInt(qty) || 0;
  if (!n || q === 0) return;
  const ex = u.inv.items.find(i => i.name.toLowerCase() === n.toLowerCase());
  if (ex) { ex.qty += q; if (ex.qty <= 0) u.inv.items = u.inv.items.filter(i => i !== ex); }
  else if (q > 0) u.inv.items.push({ name: n, qty: q });
}
/* Issues one physical reel to a technician and gives it its code. `existing` carries
   a remnant being re-issued, so a part-used reel keeps the code already on its tag
   rather than being reborn as a fresh one. Returns the reel for logging. */
function addStockTo(u, cableName, cableMeters, connectors, existing, by, connectorColour) {
  u.inv = u.inv || { connectors: 0, cables: [] };
  u.inv.cables = u.inv.cables || [];
  let reel = null;
  const name = String(cableName || '').trim();
  const meters = round2(cableMeters);
  if (name && meters > 0) {
    reel = existing ? Object.assign({}, existing, { meters }) : {
      id: 'r' + Date.now().toString(36) + Math.random().toString(36).slice(2, 6),
      code: nextReelCode(name), name, meters, startMeters: meters
    };
    reel.state = 'open';
    reel.issuedAt = Date.now();
    u.inv.cables.push(reel);
    logReel(reel, existing ? 'reissued' : 'issued', {
      techId: u.id, techName: u.name, meters, by: by || ''
    });
  }
  connAdd(u.inv, connectorColour, connectors);
  return reel;
}

/* ---------------- static files ---------------- */
const MIME = { '.html': 'text/html', '.js': 'text/javascript', '.css': 'text/css', '.png': 'image/png', '.jpg': 'image/jpeg', '.svg': 'image/svg+xml', '.json': 'application/json', '.ico': 'image/x-icon' };
function serveStatic(req, res, urlPath) {
  let p = urlPath === '/' ? '/index.html' : urlPath;
  p = path.normalize(p).replace(/^(\.\.[/\\])+/, '');
  const file = path.join(PUBLIC, p);
  if (!file.startsWith(PUBLIC)) { res.writeHead(403); res.end(); return; }
  fs.readFile(file, (err, data) => {
    if (err) { res.writeHead(404); res.end('Not found'); return; }
    if (path.extname(file) === '.html') {
      data = Buffer.from(data.toString().replace(/__APP_BUILD__/g, APP_BUILD));
      return sendBody(req, res, 200, data, 'text/html', { 'Cache-Control': 'no-cache' });
    }
    sendBody(req, res, 200, data, MIME[path.extname(file)] || 'application/octet-stream');
  });
}

/* Stored photos: content-addressed, so they can be cached forever (FIX 3).
   The 40-hex-character name is the capability — these URLs are unguessable but
   not session-checked, because <img src> cannot send the Bearer token. */
function servePhoto(req, res, urlPath) {
  const name = path.basename(urlPath);
  if (!/^[A-Za-z0-9._-]+$/.test(name) || name.startsWith('.')) { res.writeHead(404); return res.end('Not found'); }
  const file = path.join(PHOTO_DIR, name);
  if (!file.startsWith(PHOTO_DIR)) { res.writeHead(403); return res.end(); }
  fs.readFile(file, (err, data) => {
    if (err) { res.writeHead(404); res.end('Not found'); return; }
    sendBody(req, res, 200, data, MIME[path.extname(file)] || 'application/octet-stream', {
      'Cache-Control': 'public, max-age=31536000, immutable'
    });
  });
}

/* ---------------- server ---------------- */
const server = http.createServer(async (req, res) => {
  const url = new URL(req.url, 'http://x');
  const p = url.pathname;

  try {
    if (p.startsWith('/photos/')) return servePhoto(req, res, p);
    if (!p.startsWith('/api/')) return serveStatic(req, res, p);

    /* ---- login ---- */
    if (p === '/api/login' && req.method === 'POST') {
      const { username, password } = await readBody(req);
      const user = db.users.find(u => u.username === String(username || '').trim().toLowerCase());
      if (!user || !checkPassword(String(password || ''), user.pass))
        return json(res, 401, { error: 'Wrong username or password' });
      const token = crypto.randomBytes(24).toString('hex');
      db.sessions[token] = user.id; saveDB();
      return json(res, 200, { token, user: publicUser(user) });
    }

    /* ---- backup (machine-to-machine, own token, read-only) ----
       Returns the whole database plus the list of photo files, so a scheduled
       job can store a dated copy somewhere other than this volume. */
    if (p === '/api/backup' && (req.method === 'GET' || req.method === 'HEAD')) {
      if (!BACKUP_TOKEN) return json(res, 503, { error: 'Backups are disabled: set BACKUP_TOKEN on this service.' });
      const supplied = Buffer.from(String(req.headers['x-api-key'] || ''));
      const expected = Buffer.from(BACKUP_TOKEN);
      const ok = supplied.length === expected.length && crypto.timingSafeEqual(supplied, expected);
      if (!ok) return json(res, 401, { error: 'Bad or missing API key' });

      let photos = [];
      try { photos = fs.readdirSync(PHOTO_DIR).filter(n => !n.startsWith('.')); } catch (e) {}
      return json(res, 200, {
        takenAt: new Date().toISOString(),
        counts: {
          tickets: db.tickets.length,
          users: db.users.length,
          requests: db.requests.length,
          stockLog: db.stockLog.length,
          photos: photos.length
        },
        photos,
        db
      });
    }

    /* ---- StarLine Billing link (machine-to-machine, own token) ----
       The billing app shows a subscriber's tickets on their profile and can raise
       a repair ticket from there. BILLING_TOKEN must match TICKETING_TOKEN on the
       billing service. Only these three calls are open to it. */
    if (p.startsWith('/api/billing-link/')) {
      const BILLING_TOKEN = process.env.BILLING_TOKEN || '';
      if (!BILLING_TOKEN) return json(res, 503, { error: 'Billing link is disabled: set BILLING_TOKEN on this service.' });
      const supplied = Buffer.from(String(req.headers['x-api-key'] || ''));
      const expected = Buffer.from(BILLING_TOKEN);
      if (!(supplied.length === expected.length && crypto.timingSafeEqual(supplied, expected)))
        return json(res, 401, { error: 'Bad or missing API key' });

      const brief = t => ({
        id: t.id, number: t.number, type: t.type, subject: t.subject, status: t.status, priority: t.priority,
        issue: t.issue || '', message: t.message || '', assignedName: t.assignedName || '', createdBy: t.createdBy || '',
        created: t.created, started: t.started, completed: t.completed,
        accountNo: t.accountNo || '', pppoeUsername: t.pppoeUsername || ''
      });

      if (p === '/api/billing-link/tickets' && req.method === 'GET') {
        const u = String(url.searchParams.get('pppoe') || '').trim().toLowerCase();
        const a = String(url.searchParams.get('account') || '').trim();
        if (!u && !a) return json(res, 400, { error: 'pppoe or account is required' });
        const list = db.tickets
          .filter(t => (u && (t.pppoeUsername || '').toLowerCase() === u) ||
                       (a && (t.accountNo === a || (t.data && t.data.cust_account === a))))
          .sort((x, y) => (y.created || 0) - (x.created || 0))
          .map(brief);
        return json(res, 200, { tickets: list });
      }
      if (p === '/api/billing-link/meta' && req.method === 'GET') {
        return json(res, 200, {
          technicians: db.users.filter(u => u.role !== 'admin').map(u => ({ id: u.id, name: u.name })),
          repairIssues: (db.settings.repairIssues || []).map(x => ({ id: x.id, label: x.label }))
        });
      }
      if (p === '/api/billing-link/tickets' && req.method === 'POST') {
        const b = await readBody(req);
        if (!b.subject || !b.customer) return json(res, 400, { error: 'Subject and customer are required' });
        const seq = String(db.tickets.length + 1).padStart(4, '0');
        const assignee = db.users.find(u => u.id === b.assignedTo) || null;
        const issue = (db.settings.repairIssues || []).find(x => x.id === b.issueId);
        const t = {
          id: 'id' + Date.now() + Math.random().toString(36).slice(2, 6),
          number: `TKT-${new Date().getFullYear()}-${seq}`,
          type: 'repair',
          priority: [1, 2, 3].includes(parseInt(b.priority)) ? parseInt(b.priority) : 2,
          subject: String(b.subject).trim(),
          customer: String(b.customer).trim(),
          phone: String(b.phone || '').trim(),
          address: String(b.address || '').trim(),
          message: String(b.message || '').trim(),
          accountNo: String(b.accountNo || '').trim(),
          pppoeUsername: String(b.pppoeUsername || '').trim().toLowerCase(),
          assignedTo: assignee ? assignee.id : null,
          assignedName: assignee ? assignee.name : null,
          assignedAt: assignee ? Date.now() : null,
          status: 'open', created: Date.now(), started: null, completed: null,
          data: {}, step: 0,
          createdBy: 'Billing: ' + String(b.createdBy || 'staff').trim(),
          createdByRole: 'admin',
          issueId: issue ? issue.id : null,
          issue: issue ? issue.label : String(b.issue || '').trim(),
          issueFlow: issue ? issue.flow : 'generic'
        };
        db.tickets.push(t); saveDB();
        return json(res, 200, { ticket: brief(t) });
      }
      return json(res, 404, { error: 'Not found' });
    }

    /* ---- everything below requires auth ---- */
    const session = auth(req);
    if (!session) return json(res, 401, { error: 'Not logged in' });
    const me = session.user;
    const isAdmin = me.role === 'admin';

    if (p === '/api/logout' && req.method === 'POST') {
      delete db.sessions[session.token]; saveDB();
      return json(res, 200, { ok: true });
    }
    if (p === '/api/me' && req.method === 'GET') return json(res, 200, { user: publicUser(me) });

    /* end-of-shift count, daily stock report, staff mobile numbers (stockday.js) */
    if (p.startsWith('/api/stock/') || /^\/api\/users\/[\w.]+\/phone$/.test(p)) {
      const handled = await stockDay.routes(req, res, p, me, isAdmin, json, readBody);
      if (handled !== false) return;
      return json(res, 403, { error: 'Admin only' });
    }

    /* ---- customer lookup for the ticket screens ----
       Any logged-in user may search; the key never leaves this server. */
    if (p === '/api/lookup/customers' && req.method === 'GET') {
      try {
        const q = url.searchParams.get('q') || '';
        return json(res, 200, await monitorLookup('/api/customers?limit=15&q=' + encodeURIComponent(q)));
      } catch (e) {
        return json(res, e.code || 500, { error: e.message });
      }
    }
    /* Can this PPPoE account go into another modem? (warns the technician before linking) */
    const statusOne = p.match(/^\/api\/lookup\/pppoe-status\/(.+)$/);
    if (statusOne && req.method === 'GET') {
      try {
        /* name = the new subscriber, so re-linking a job's own account is not flagged.
           Billing's export can take a while, hence the longer wait. */
        const forName = url.searchParams.get('name') || '';
        return json(res, 200, await monitorLookup('/api/billing-pppoe-status/' + encodeURIComponent(decodeURIComponent(statusOne[1])) +
          (forName ? '?name=' + encodeURIComponent(forName) : ''), 40000));
      } catch (e) {
        return json(res, 200, { state: 'unknown', error: e.message });
      }
    }
    const lookupOne = p.match(/^\/api\/lookup\/customers\/(.+)$/);
    if (lookupOne && req.method === 'GET') {
      try {
        return json(res, 200, await monitorLookup('/api/customers/' + encodeURIComponent(decodeURIComponent(lookupOne[1]))));
      } catch (e) {
        return json(res, e.code || 500, { error: e.message });
      }
    }

    /* Retry a push by hand. Safe to press repeatedly: the monitor skips billing
       that is already on and a plan that already matches, so this cannot move a
       live due date or text a subscriber twice. */
    /* Its own binding: `m` is declared further down this scope, so assigning to
       it here would touch it before initialisation. */
    const pullRetry = p.match(/^\/api\/tickets\/([\w.]+)\/pullout-retry$/);
    if (pullRetry && req.method === 'POST') {
      if (!isAdmin) return json(res, 403, { error: 'Admin only' });
      const t = db.tickets.find(x => x.id === pullRetry[1]);
      if (!t || t.type !== 'modem_pullout' || t.status !== 'completed') return json(res, 400, { error: 'Only a completed modem pull-out can be sent again.' });
      await pushPullout(t);
      return json(res, 200, { pulloutSync: t.pulloutSync || null });
    }
    const retryMatch = p.match(/^\/api\/tickets\/([\w.]+)\/billing-retry$/);
    if (retryMatch && req.method === 'POST') {
      if (!isAdmin) return json(res, 403, { error: 'Admin only' });
      const t = db.tickets.find(x => x.id === retryMatch[1]);
      if (!t) return json(res, 404, { error: 'Ticket not found' });
      if (t.status !== 'completed' || (t.type !== 'installation' && !isModemSwap(t))) {
        return json(res, 400, { error: 'Only a completed installation or modem replacement can be pushed to billing.' });
      }
      await pushBilling(t);
      return json(res, 200, { billingSync: t.billingSync || null });
    }

    /* ---- the lists billing owns ----
       Areas and plans are billing's to define, so the ticket offers exactly what
       billing will accept rather than keeping its own copy that drifts. Cached
       briefly so a phone opening a job does not hit TaokiNinam every time. */
    if (p === '/api/billing-catalog' && req.method === 'GET') {
      const now = Date.now();
      if (catalogCache.data && now - catalogCache.at < 10 * 60 * 1000) {
        return json(res, 200, catalogCache.data);
      }
      try {
        const c = await monitorLookup('/api/billing-catalog');
        catalogCache = { at: now, data: { configured: true, areas: c.areas || [], products: c.products || [] } };
        return json(res, 200, catalogCache.data);
      } catch (e) {
        /* Never block a technician mid-job: fall back to whatever was last seen,
           and otherwise say plainly that the list could not be loaded. */
        if (catalogCache.data) return json(res, 200, Object.assign({ stale: true }, catalogCache.data));
        return json(res, 200, { configured: false, areas: [], products: [], error: e.message });
      }
    }

    /* ---- what still has to be typed into billing ----
       Installations finish during the day; billing is caught up at night. This
       is that night's worklist, worked out by comparing each completed job with
       what billing currently holds. It clears itself: once TaokiNinam matches,
       the row stops appearing. Nothing to tick off. */
    /* ---- one-time repair: installs whose billing record lost its Area / NAP ----
       The job knows the box (nap_id, picked on the map); billing is asked what it
       holds now, and only records with a blank Area or NAP are offered for fixing.
       The monitor does the writes in the background (billing-tools.js). */
    if (p === '/api/billing/area-check' && req.method === 'GET') {
      if (!isAdmin) return json(res, 403, { error: 'Admin only' });
      if (!MONITOR_URL || !MONITOR_TOKEN) return json(res, 503, { error: 'Billing is not connected (MONITOR_URL / MONITOR_TOKEN).' });
      const jobs = db.tickets.filter(t => t.type === 'installation' && t.status === 'completed' && String(t.pppoeUsername || '').trim())
        .sort((a, b) => (b.completed || 0) - (a.completed || 0));
      try {
        const r = await fetch(MONITOR_URL + '/api/billing-records', {
          method: 'POST', headers: { 'Content-Type': 'application/json', 'x-api-key': MONITOR_TOKEN },
          body: JSON.stringify({ usernames: jobs.map(t => t.pppoeUsername) }), signal: AbortSignal.timeout(120000),
        });
        const out = await r.json().catch(() => ({}));
        if (!r.ok) return json(res, 502, { error: out.error || ('billing returned HTTP ' + r.status) });
        const recs = out.records || {};
        const seen = new Set();
        const rows = [];
        for (const t of jobs) {
          const u = String(t.pppoeUsername).trim().toLowerCase();
          if (seen.has(u)) continue;                       // newest job for each account wins
          seen.add(u);
          const d = t.data || {}, box = String(d.nap_id || '').trim(), b = recs[u];
          let state;
          if (!b || !b.found) state = b && b.duplicate ? 'duplicate' : 'not_found';
          else if (!box) state = 'no_box';
          else if (!b.area || !b.nap) state = 'missing';
          else if (b.area.trim().toUpperCase() !== box.toUpperCase()) state = 'different';
          else continue;                                   // already right — not listed
          rows.push({ ticketId: t.id, number: t.number, completed: t.completed, customer: t.customer || '', username: u,
            box, port: String(d.nap_port || '').trim(), billingArea: b && b.area || '', billingNap: b && b.nap || '', accountNo: b && b.account || '', state });
        }
        return json(res, 200, { checked: seen.size, rows });
      } catch (e) {
        return json(res, 502, { error: e.name === 'TimeoutError' ? 'billing did not answer in time' : e.message });
      }
    }
    if (p === '/api/billing/area-fix') {
      if (!isAdmin) return json(res, 403, { error: 'Admin only' });
      if (!MONITOR_URL || !MONITOR_TOKEN) return json(res, 503, { error: 'Billing is not connected (MONITOR_URL / MONITOR_TOKEN).' });
      try {
        let r;
        if (req.method === 'POST') {
          const b = await readBody(req);
          const ids = new Set(Array.isArray(b.ids) ? b.ids : []);
          const items = db.tickets.filter(t => ids.has(t.id) && t.type === 'installation' && t.status === 'completed' && t.pppoeUsername && (t.data || {}).nap_id)
            .map(t => ({ username: t.pppoeUsername, area: String(t.data.nap_id).trim(), port: String(t.data.nap_port || '').trim(), ticket: t.number }));
          if (!items.length) return json(res, 400, { error: 'Nothing selected.' });
          r = await fetch(MONITOR_URL + '/api/billing-batch', { method: 'POST', headers: { 'Content-Type': 'application/json', 'x-api-key': MONITOR_TOKEN },
            body: JSON.stringify({ kind: 'details', items }), signal: AbortSignal.timeout(30000) });
        } else {
          r = await fetch(MONITOR_URL + '/api/billing-batch', { headers: { 'x-api-key': MONITOR_TOKEN }, signal: AbortSignal.timeout(15000) });
        }
        const out = await r.json().catch(() => ({}));
        return json(res, r.ok ? 200 : (r.status === 409 ? 409 : 502), r.ok ? out : { error: out.error || ('billing returned HTTP ' + r.status) });
      } catch (e) {
        return json(res, 502, { error: e.name === 'TimeoutError' ? 'billing did not answer in time' : e.message });
      }
    }

    if (p === '/api/billing-catchup' && req.method === 'GET') {
      if (!isAdmin) return json(res, 403, { error: 'Admin only' });
      const installs = db.tickets
        .filter(t => t.type === 'installation' && t.status === 'completed')
        .sort((a, b) => (b.completed || 0) - (a.completed || 0));

      /* One lookup per distinct account, a few at a time. */
      const names = [...new Set(installs.map(t => t.pppoeUsername).filter(Boolean))];
      const live = new Map();
      for (let i = 0; i < names.length; i += 6) {
        await Promise.all(names.slice(i, i + 6).map(async u => {
          try { live.set(u, (await monitorLookup('/api/customers/' + encodeURIComponent(u))).customer); }
          catch (e) { live.set(u, null); }
        }));
      }

      const rows = [];
      for (const t of installs) {
        const d = t.data || {};
        const row = {
          ticketId: t.id, number: t.number, completed: t.completed, tech: t.assignedName || '',
          username: t.pppoeUsername || '',
          name: subscriberName(d) || t.customer || '',
          phone: d.cust_phone || t.phone || '',
          address: d.cust_address || t.address || '',
          plan: d.cust_plan || '',
          nap: d.nap_id || '', port: d.nap_port || '',
          onu: d.modem_serial || '',
          reasons: []
        };
        if (!row.username) {
          row.reasons.push('no PPPoE account linked to this job');
        } else {
          const c = live.get(row.username);
          if (!c) {
            row.reasons.push('that PPPoE account is not in billing yet');
          } else {
            row.billing = { name: c.customerName || '', accountNo: c.accountNo || '', napBox: c.napBox || '' };
            const billingName = String(c.customerName || '').trim();
            if (!billingName || billingName.toLowerCase() === row.username.toLowerCase()) {
              row.reasons.push('billing still shows the PPPoE username as the name');
            }
            if (!String(c.accountNo || '').trim()) row.reasons.push('no account number — not activated yet');
            if (row.nap && !String(c.napBox || '').trim()) row.reasons.push('NAP and port not recorded in billing');
          }
        }
        if (row.reasons.length) rows.push(row);
      }
      /* Pushes that did not land. With the push fully automatic nobody is
         watching it happen, so the one place an admin looks at billing is the
         one place these have to surface. */
      const pushes = db.tickets
        .filter(t => (t.type === 'installation' || isModemSwap(t)) && t.billingSync &&
                     ['failed', 'blocked', 'pending'].includes(t.billingSync.state))
        .sort((a, b) => (b.billingSync.at || 0) - (a.billingSync.at || 0))
        .slice(0, 50)
        .map(t => ({
          ticketId: t.id, number: t.number,
          customer: subscriberName(t.data) || t.customer || '',
          username: t.pppoeUsername || '',
          state: t.billingSync.state,
          error: t.billingSync.error || '',
          at: t.billingSync.at || 0,
          steps: t.billingSync.steps || [],
        }));
      return json(res, 200, { rows, checked: installs.length, pushes });
    }

    /* ---- planned NAP boxes + the network around them, for the technician's map ---- */
    if (p === '/api/ftth/planned' && req.method === 'GET') {
      try {
        return json(res, 200, await ftthCall('GET', '/api/planned-naps'));
      } catch (e) {
        return json(res, e.code || 500, { error: e.message });
      }
    }
    /* Approve (or correct) the name of a box that was installed without being planned. */
    /* The office has looked into a job's cable/stock discrepancy: it leaves the red alert. */
    const stockRev = p.match(/^\/api\/tickets\/([\w.]+)\/stock-reviewed$/);
    if (stockRev && req.method === 'POST') {
      if (!isAdmin) return json(res, 403, { error: 'Admin only' });
      const t = db.tickets.find(x => x.id === stockRev[1]);
      if (!t) return json(res, 404, { error: 'Ticket not found' });
      const rb = await readBody(req);
      const note = String(rb.note || '').trim();
      t.stockReviewed = { at: Date.now(), by: me.name, note };
      /* Settle the reel's open figures for this job too, so its "Needs attention" line clears. */
      const code = (t.data || {}).cable_reel_code;
      const reels = [];
      db.users.forEach(u => ((u.inv && u.inv.cables) || []).forEach(r => reels.push(r)));
      (db.warehouse.remnants || []).forEach(r => reels.push(r));
      const reel = code ? reels.find(r => r.code === code) : null;
      if (reel) {
        const dsc = parseFloat(t.data.cable_discrepancy) || 0, sh = parseFloat(t.data.cable_shortfall) || 0;
        if (dsc) reel.discrepancy = Math.max(0, round2((reel.discrepancy || 0) - dsc));
        if (sh) reel.shortfall = Math.max(0, round2((reel.shortfall || 0) - sh));
        logReel(reel, 'reviewed', { ticketId: t.id, ticketRef: t.ref || '', meters: round2(dsc + sh), by: me.name, note: note || 'Discrepancy reviewed by the office' });
      }
      saveDB();
      return json(res, 200, { ticket: t });
    }
    const approveNap = p.match(/^\/api\/tickets\/([\w.]+)\/approve-nap-name$/);
    if (approveNap && req.method === 'POST') {
      if (!isAdmin) return json(res, 403, { error: 'Admin only' });
      const t = db.tickets.find(x => x.id === approveNap[1]);
      if (!isNapJob(t)) return json(res, 404, { error: 'NAP installation ticket not found' });
      const ab = await readBody(req);
      const name = String(ab.name || '').trim();
      if (!name) return json(res, 400, { error: 'name required' });
      t.data = t.data || {};
      t.data.nap_id = name;
      t.data.nap_name_approved = true;
      /* Rename the box on the map too, so map, ticket and billing say the same thing. */
      if (t.ftthSync && t.ftthSync.deviceId) {
        try {
          await ftthCall('PATCH', '/api/devices/' + encodeURIComponent(t.ftthSync.deviceId), { name, area: name });
          t.ftthSync.deviceName = name;
          /* Its second cassette follows the box's name: <box>-NAP1. */
          if (t.ftthSync.companionId) {
            const cn = name + '-NAP1';
            await ftthCall('PATCH', '/api/devices/' + encodeURIComponent(t.ftthSync.companionId), { name: cn, area: cn });
            t.ftthSync.companionName = cn;
          }
        } catch (e) {
          return json(res, e.code || 502, { error: 'Could not rename the box on the map: ' + e.message });
        }
      }
      saveDB();
      await registerBillingArea(t);
      return json(res, 200, { ticket: t });
    }

    /* ---- the FTTH map, for the port picker in step 4 ---- */
    if (p === '/api/ftth/naps' && req.method === 'GET') {
      try {
        const qs = url.searchParams.toString();
        return json(res, 200, await ftthCall('GET', '/api/nap-candidates' + (qs ? '?' + qs : '')));
      } catch (e) {
        return json(res, e.code || 500, { error: e.message });
      }
    }
    if ((p === '/api/ftth/reserve' || p === '/api/ftth/release') && req.method === 'POST') {
      const rb = await readBody(req);
      const portId = String(rb.portId || '').trim();
      const rt = db.tickets.find(x => x.id === rb.ticketId);
      if (!rt) return json(res, 404, { error: 'Ticket not found' });
      if (!isAdmin && rt.assignedTo !== me.id) return json(res, 403, { error: 'Not your ticket' });
      if (!portId) return json(res, 400, { error: 'portId required' });
      try {
        const action = p.endsWith('reserve') ? 'reserve' : 'release';
        return json(res, 200, await ftthCall('POST', `/api/ports/${encodeURIComponent(portId)}/${action}`, { ticketId: rt.id, purpose: rb.purpose === 'feeder' ? 'feeder' : undefined }));
      } catch (e) {
        return json(res, e.code || 500, { error: e.message });
      }
    }

    /* Jobs that finished but whose map write has not gone through yet.
       "Never attempted" counts too: a job completed before the map integration
       existed carries no ftthSync at all, so filtering on ftthSync alone left
       exactly the backlog that needs attention invisible. */
    if (p === '/api/ftth/pending' && req.method === 'GET') {
      const mapped = ['installation', 'nap_install', 'nap_survey'];
      const list = db.tickets
        .filter(t => t.status === 'completed' && mapped.includes(t.type))
        .filter(t => !t.ftthSync || ['pending', 'blocked', 'manual', 'off'].includes(t.ftthSync.state))
        .filter(t => isAdmin || t.assignedTo === me.id)
        .sort((a, b) => (b.completed || 0) - (a.completed || 0))
        .map(t => ({
          id: t.id, number: t.number, type: t.type, customer: t.customer,
          completed: t.completed,
          ftthSync: t.ftthSync || { state: 'never', message: 'This job finished before it could be written to the map.' },
          /* What a NAP job would still need, so the office can see why a retry
             will not land before spending a click on it. */
          missing: isNapJob(t) ? napInstallMissing(t) : undefined,
        }));
      return json(res, 200, { pending: list });
    }
    const retryOne = p.match(/^\/api\/ftth\/retry\/([\w.]+)$/);
    if (retryOne && req.method === 'POST') {
      if (!isAdmin) return json(res, 403, { error: 'Admin only' });
      const rt = db.tickets.find(x => x.id === retryOne[1]);
      if (!rt) return json(res, 404, { error: 'Ticket not found' });
      /* A NAP job places a box; a subscriber job hangs someone off a port. They
         are different writes. Sending a NAP job through the subscriber push made
         it fail on a missing drop port and report "NAP entered by hand", which
         is both wrong and unfixable from the office. */
      if (isNapJob(rt)) {
        /* Both halves of "this box now exists": on the map, and in billing's
           area list. Run together so the office presses one button. */
        await pushNapInstall(rt);
        await registerBillingArea(rt);
      } else await pushInstall(rt);
      return json(res, 200, { ftthSync: rt.ftthSync, areaSync: rt.areaSync || null });
    }

    if (p === '/api/password' && req.method === 'POST') {
      const { oldPassword, newPassword } = await readBody(req);
      if (!checkPassword(String(oldPassword || ''), me.pass)) return json(res, 400, { error: 'Current password is wrong' });
      if (String(newPassword || '').length < 6) return json(res, 400, { error: 'New password must be at least 6 characters' });
      me.pass = hashPassword(String(newPassword)); saveDB();
      return json(res, 200, { ok: true });
    }

    /* ---- settings (plans) ---- */
    if (p === '/api/settings' && req.method === 'GET') return json(res, 200, { settings: db.settings });
    if (p === '/api/settings' && req.method === 'PUT') {
      if (!isAdmin) return json(res, 403, { error: 'Admin only' });
      const b = await readBody(req);
      if (Array.isArray(b.plans)) db.settings.plans = b.plans.map(x => String(x).trim()).filter(Boolean);
      if (b.cableRules && typeof b.cableRules === 'object') {
        const cr = {};
        Object.keys(CABLE_RULE_DEFAULTS).forEach(k => { const n = parseInt(b.cableRules[k]); cr[k] = isFinite(n) && n >= 0 ? Math.min(n, 600) : CABLE_RULE_DEFAULTS[k]; });
        db.settings.cableRules = cr;
      }
      if (Array.isArray(b.repairIssues)) {
        db.settings.repairIssues = b.repairIssues.map((x, i) => ({
          id: (x && x.id) || 'ri' + i + Date.now().toString(36) + Math.random().toString(36).slice(2, 5),
          label: String((x && x.label) || '').trim(),
          flow: (x && REPAIR_FLOWS.includes(x.flow)) ? x.flow : 'generic'
        })).filter(x => x.label);
      }
      saveDB();
      return json(res, 200, { settings: db.settings });
    }

    /* ---- warehouse inventory ---- */
    if (p === '/api/warehouse' && req.method === 'GET') return json(res, 200, { warehouse: db.warehouse });
    if (p === '/api/warehouse' && req.method === 'POST') {
      if (!isAdmin) return json(res, 403, { error: 'Admin only' });
      const b = await readBody(req);
      const name = String(b.cableName || '').trim();
      const meters = parseFloat(b.reelMeters) || 0;
      const qty = parseInt(b.qty) || 0;
      if (name && meters > 0 && qty !== 0) {
        const existing = db.warehouse.cables.find(c => c.name.toLowerCase() === name.toLowerCase() && c.meters === meters);
        if (existing) { existing.qty += qty; if (existing.qty <= 0) db.warehouse.cables = db.warehouse.cables.filter(c => c !== existing); }
        else if (qty > 0) db.warehouse.cables.push({ id: 'w' + Date.now() + Math.random().toString(36).slice(2, 6), name, meters, qty });
      }
      if (b.connSet !== undefined) connSet(db.warehouse, b.connSet, b.connTarget);
      else if (b.connectors !== undefined) connAdd(db.warehouse, b.connColour, b.connectors);
      /* generic items (modems, clamps, hooks, patch cords, ...) */
      const itemName = String(b.itemName || '').trim();
      const itemQty = parseInt(b.itemQty) || 0;
      if (itemName && itemQty !== 0) {
        const ex = db.warehouse.items.find(i => i.name.toLowerCase() === itemName.toLowerCase());
        if (ex) { ex.qty += itemQty; if (ex.qty <= 0) db.warehouse.items = db.warehouse.items.filter(i => i !== ex); }
        else if (itemQty > 0) db.warehouse.items.push({ id: 'i' + Date.now() + Math.random().toString(36).slice(2, 6), name: itemName, qty: itemQty });
      }
      if (b.removeCable) db.warehouse.cables = db.warehouse.cables.filter(c => c.id !== b.removeCable);
      if (b.removeItem) db.warehouse.items = db.warehouse.items.filter(i => i.id !== b.removeItem);
      saveDB();
      return json(res, 200, { warehouse: db.warehouse });
    }

    /* ---- material requests ---- */
    if (p === '/api/requests' && req.method === 'GET') {
      const list = isAdmin ? db.requests : db.requests.filter(r => r.techId === me.id);
      return json(res, 200, { requests: list });
    }
    if (p === '/api/requests' && req.method === 'POST') {
      const b = await readBody(req);
      const kind = String(b.kind || '').trim();       // 'cable' | 'connector' | 'item'
      const name = String(b.name || b.cableName || '').trim();
      const qty = parseInt(b.qty || b.cableReels || b.connectors) || 0;
      if (!['cable', 'connector', 'item'].includes(kind)) return json(res, 400, { error: 'Select an item to request' });
      const colour = kind === 'connector' ? connColour(b.colour || b.connColour || (/green/i.test(name) ? 'green' : /blue/i.test(name) ? 'blue' : '')) : '';
      if (kind === 'connector' && !colour) return json(res, 400, { error: 'Pick blue or green FIC connectors.' });
      if (qty <= 0) return json(res, 400, { error: 'Enter a quantity greater than zero' });
      let cableMeters = 0;
      if (kind === 'cable') {
        const wh = db.warehouse.cables.find(c => c.name.toLowerCase() === name.toLowerCase());
        if (!wh) return json(res, 400, { error: 'That cable type is not in the warehouse inventory' });
        cableMeters = qty * wh.meters;
      }
      if (kind === 'item') {
        const wh = db.warehouse.items.find(i => i.name.toLowerCase() === name.toLowerCase());
        if (!wh) return json(res, 400, { error: 'That item is not in the warehouse inventory' });
      }
      const r = {
        id: 'q' + Date.now() + Math.random().toString(36).slice(2, 6),
        techId: me.id, techName: me.name,
        kind, name: kind === 'connector' ? CONN_NAME[colour] : name, qty, cableMeters, colour: colour || undefined,
        note: String(b.note || '').trim(),
        status: 'pending', created: Date.now()
      };
      db.requests.push(r); saveDB();
      return json(res, 200, { request: r });
    }
    let m = p.match(/^\/api\/requests\/([\w.]+)$/);
    if (m && req.method === 'PUT') {
      const r = db.requests.find(x => x.id === m[1]);
      if (!r) return json(res, 404, { error: 'Request not found' });
      const b = await readBody(req);
      const action = b.action;
      if (action === 'cancel') {
        if (r.techId !== me.id && !isAdmin) return json(res, 403, { error: 'Not your request' });
        if (r.status !== 'pending') return json(res, 400, { error: 'Only pending requests can be cancelled' });
        r.status = 'cancelled';
      } else {
        if (!isAdmin) return json(res, 403, { error: 'Admin only' });
        if (action === 'approve') {
          if (r.status !== 'pending') return json(res, 400, { error: 'Only pending requests can be approved' });
          r.status = 'approved';
        } else if (action === 'reject') {
          if (!['pending', 'approved'].includes(r.status)) return json(res, 400, { error: 'Already processed' });
          r.status = 'rejected';
        } else if (action === 'release') {
          if (!['pending', 'approved'].includes(r.status)) return json(res, 400, { error: 'Already processed' });
          const tech = db.users.find(u => u.id === r.techId);
          if (!tech) return json(res, 400, { error: 'Technician no longer exists' });
          /* take the items out of warehouse stock and move to the technician */
          const kind = r.kind || (r.cableName ? 'cable' : 'connector');       // legacy support
          const name = r.name || r.cableName;
          const qty = r.qty || r.cableReels || r.connectors || 0;
          if (kind === 'cable' && name && qty > 0) {
            const wh = db.warehouse.cables.find(c => c.name.toLowerCase() === name.toLowerCase());
            if (!wh) return json(res, 400, { error: 'No "' + name + '" cable in warehouse inventory. Add it first (Requests tab > Warehouse Inventory).' });
            if (wh.qty < qty) return json(res, 400, { error: 'Not enough stock: request needs ' + qty + ' reel(s) of ' + wh.name + ' (' + wh.meters + ' m/reel) but warehouse has only ' + wh.qty + '.' });
            wh.qty -= qty;
            if (wh.qty <= 0) db.warehouse.cables = db.warehouse.cables.filter(c => c !== wh);
            const issued = [];
            for (let i = 0; i < qty; i++) {
              const reel = addStockTo(tech, wh.name, wh.meters, 0, null, me.name);
              if (reel) issued.push(reel.code);
            }
            r.reelCodes = issued;
            logStock(tech, 'cable', wh.name, qty, qty * wh.meters, 'request', me.name, issued);
          } else if (kind === 'connector' && qty > 0) {
            const colour = connColour(r.colour || (/green/i.test(name || '') ? 'green' : /blue/i.test(name || '') ? 'blue' : ''));
            const wp = connParts(db.warehouse);
            const avail = colour ? wp[colour] + wp.unsorted : wp.total;
            if (avail < qty) return json(res, 400, { error: `Not enough ${CONN_NAME[colour]} in the warehouse: requested ${qty}, available ${colour ? wp[colour] : wp.total}${colour && wp.unsorted ? ' (+' + wp.unsorted + ' not sorted by colour)' : ''}.` });
            connTake(db.warehouse, colour, qty);
            addStockTo(tech, '', 0, qty, null, me.name, colour);
            logStock(tech, 'connector', CONN_NAME[colour], qty, 0, 'request', me.name);
          } else if (kind === 'item' && name && qty > 0) {
            const wh = db.warehouse.items.find(i => i.name.toLowerCase() === name.toLowerCase());
            if (!wh) return json(res, 400, { error: 'No "' + name + '" in warehouse inventory. Add it first.' });
            if (wh.qty < qty) return json(res, 400, { error: 'Not enough stock: requested ' + qty + ' of ' + wh.name + ' but warehouse has only ' + wh.qty + '.' });
            wh.qty -= qty;
            if (wh.qty <= 0) db.warehouse.items = db.warehouse.items.filter(i => i !== wh);
            addItemTo(tech, wh.name, qty);
            logStock(tech, 'item', wh.name, qty, 0, 'request', me.name);
          }
          /* legacy combined requests (cable + connectors in one) */
          if (!r.kind && r.cableName && r.connectors > 0) {
            if (connParts(db.warehouse).total < r.connectors) return json(res, 400, { error: 'Not enough FIC connectors in warehouse.' });
            connTake(db.warehouse, '', r.connectors);
            addStockTo(tech, '', 0, r.connectors);
            logStock(tech, 'connector', 'FIC Connector', r.connectors, 0, 'request', me.name);
          }
          r.status = 'released'; r.released = Date.now();
        } else return json(res, 400, { error: 'Unknown action' });
        r.decidedBy = me.name;
      }
      r.updated = Date.now();
      saveDB();
      return json(res, 200, { request: r });
    }

    /* ---- stock ledger: what was released to whom ---- */
    if (p === '/api/stocklog' && req.method === 'GET') {
      const list = isAdmin ? db.stockLog : db.stockLog.filter(s => s.techId === me.id);
      return json(res, 200, { stockLog: list });
    }

    /* ---- users (admin) ---- */
    if (p === '/api/users' && req.method === 'GET') {
      if (!isAdmin) return json(res, 403, { error: 'Admin only' });
      return json(res, 200, { users: db.users.map(publicUser) });
    }
    if (p === '/api/users' && req.method === 'POST') {
      if (!isAdmin) return json(res, 403, { error: 'Admin only' });
      const b = await readBody(req);
      const username = String(b.username || '').trim().toLowerCase();
      const name = String(b.name || '').trim();
      const password = String(b.password || '');
      if (!username || !name || password.length < 6)
        return json(res, 400, { error: 'Name, username and a password of 6+ characters are required' });
      if (db.users.some(u => u.username === username)) return json(res, 400, { error: 'Username already taken' });
      const u = { id: 'u' + Date.now() + Math.random().toString(36).slice(2, 6), username, name, role: b.role === 'admin' ? 'admin' : 'tech', pass: hashPassword(password), inv: { connectors: 0, cables: [], items: [] } };
      db.users.push(u); saveDB();
      return json(res, 200, { user: publicUser(u) });
    }
    m = p.match(/^\/api\/users\/([\w.]+)$/);
    if (m && req.method === 'DELETE') {
      if (!isAdmin) return json(res, 403, { error: 'Admin only' });
      if (m[1] === me.id) return json(res, 400, { error: 'You cannot delete your own account' });
      db.users = db.users.filter(u => u.id !== m[1]);
      Object.keys(db.sessions).forEach(t => { if (db.sessions[t] === m[1]) delete db.sessions[t]; });
      saveDB();
      return json(res, 200, { ok: true });
    }
    m = p.match(/^\/api\/users\/([\w.]+)\/inventory$/);
    if (m && req.method === 'POST') {
      if (!isAdmin) return json(res, 403, { error: 'Admin only' });
      const b = await readBody(req);
      const u = db.users.find(x => x.id === m[1]);
      if (!u) return json(res, 404, { error: 'User not found' });
      if (b.connSet !== undefined) {
        const before = connParts(u.inv), col = connColour(b.connSet);
        connSet(u.inv, col, b.connTarget);
        const after = connParts(u.inv);
        /* only a real change in the number held goes in the ledger (sorting colours is not stock moving) */
        if (after.total > before.total) logStock(u, 'connector', CONN_NAME[col], after.total - before.total, 0, 'direct', me.name);
      }
      const directReel = addStockTo(u, b.cableName, b.cableMeters, b.connSet !== undefined ? 0 : b.connectors, null, me.name, b.connColour);
      /* stock handed over directly (not through a request) still belongs in the ledger */
      if (String(b.cableName || '').trim() && (parseFloat(b.cableMeters) || 0) > 0)
        logStock(u, 'cable', b.cableName, 1, b.cableMeters, 'direct', me.name, directReel ? [directReel.code] : []);
      if ((parseInt(b.connectors) || 0) > 0)
        logStock(u, 'connector', CONN_NAME[connColour(b.connColour)], parseInt(b.connectors), 0, 'direct', me.name);
      /* both colours handed over at once (＋ Stock) */
      ['blue', 'green'].forEach(c => {
        const q = parseInt(b['connectors_' + c]) || 0;
        if (!q) return;
        connAdd(u.inv, c, q);
        if (q > 0) logStock(u, 'connector', CONN_NAME[c], q, 0, 'direct', me.name);
      });
      if (b.itemName !== undefined && b.itemQty !== undefined) {
        addItemTo(u, b.itemName, b.itemQty);
        if ((parseInt(b.itemQty) || 0) > 0) logStock(u, 'item', b.itemName, parseInt(b.itemQty), 0, 'direct', me.name);
      }
      /* Re-issuing a remnant keeps the code already written on its physical tag,
         so its history stays in one thread instead of restarting as a new reel. */
      if (b.issueRemnantId) {
        const rem = (db.warehouse.remnants || []).find(r => r.id === b.issueRemnantId);
        if (!rem) return json(res, 400, { error: 'That remnant is no longer in the office stock.' });
        db.warehouse.remnants = db.warehouse.remnants.filter(r => r.id !== rem.id);
        addStockTo(u, rem.name, rem.meters, 0, rem, me.name);
        logStock(u, 'cable', rem.name, 1, rem.meters, 'remnant', me.name, [rem.code]);
      }
      /* Removing or re-typing a reel's metres by hand is exactly the move that
         would hide a missing reel, so both leave a row in the register. */
      if (b.removeReel) {
        const gone = (u.inv.cables || []).find(r => r.id === b.removeReel);
        if (gone) logReel(gone, 'removed', {
          techId: u.id, techName: u.name, meters: gone.meters, by: me.name,
          note: String(b.reason || '').trim() || 'Removed from the technician\'s stock by an admin.'
        });
        u.inv.cables = (u.inv.cables || []).filter(r => r.id !== b.removeReel);
      }
      if (b.setReelId && b.setReelMeters !== undefined) {
        const reel = (u.inv.cables || []).find(r => r.id === b.setReelId);
        if (reel) {
          const before = round2(reel.meters);
          reel.meters = Math.max(0, round2(b.setReelMeters));
          logReel(reel, 'adjusted', {
            techId: u.id, techName: u.name, before, after: reel.meters,
            variance: round2(reel.meters - before), by: me.name,
            note: String(b.reason || '').trim() || 'Metres set by an admin.'
          });
          if (reel.meters > REEL_EMPTY_M && reel.state === 'empty') reel.state = 'open';
          if (reel.meters <= REEL_EMPTY_M && reel.state === 'open') reel.state = 'empty';
        }
      }
      saveDB();
      return json(res, 200, { user: publicUser(u) });
    }

    /* ---- reel register ----
     * The point of this block is that a reel can only leave the system through a
     * door that records who opened it. */
    if (p === '/api/reels' && req.method === 'GET') {
      const rows = [];
      db.users.forEach(u => {
        if (isAdmin || u.id === me.id) {
          ((u.inv && u.inv.cables) || []).forEach(r => rows.push(Object.assign({}, r, {
            holder: 'tech', techId: u.id, techName: u.name,
            low: r.state === 'open' && r.meters <= REEL_LOW_M
          })));
        }
      });
      if (isAdmin) {
        (db.warehouse.remnants || []).forEach(r => rows.push(Object.assign({}, r, { holder: 'office' })));
      }
      return json(res, 200, {
        reels: rows,
        log: isAdmin ? db.reelLog.slice(-500).reverse() : [],
        thresholds: { empty: REEL_EMPTY_M, low: REEL_LOW_M }
      });
    }

    m = p.match(/^\/api\/reels\/([\w.]+)\/(return|cancel-return|transfer|receive|reconcile|writeoff)$/);
    if (m && req.method === 'POST') {
      const b = await readBody(req);
      const action = m[2];
      let owner = null, reel = null;
      db.users.forEach(u => {
        const hit = ((u.inv && u.inv.cables) || []).find(r => r.id === m[1]);
        if (hit) { owner = u; reel = hit; }
      });
      const remnant = (db.warehouse.remnants || []).find(r => r.id === m[1]);

      if (action === 'return') {
        /* The technician hands a reel back. It leaves their job list straight away
           so they cannot keep drawing from it, but it stays on their record as
           "returning" until an admin confirms it physically arrived — that gap is
           the whole point, and it is what a quietly kept reel shows up as. */
        if (!reel) return json(res, 404, { error: 'Reel not found' });
        if (!isAdmin && owner.id !== me.id) return json(res, 403, { error: 'That reel is not issued to you' });
        if (reel.state === 'returning') return json(res, 400, { error: 'That reel is already marked for return' });
        reel.prevState = reel.state;          // so a cancelled return puts it back exactly as it was
        reel.state = 'returning';
        reel.returnedAt = Date.now();
        logReel(reel, 'return_started', {
          techId: owner.id, techName: owner.name, meters: reel.meters, by: me.name,
          note: String(b.reason || '').trim() || 'Technician is returning the reel to the office.'
        });
        saveDB();
        return json(res, 200, { ok: true, reel });
      }

      if (action === 'cancel-return') {
        /* The reel was marked for return but is still good to use: it goes back on
           the technician's stock as it was. The technician can undo their own tap;
           the office can cancel any return. Logged either way. */
        if (!reel) return json(res, 404, { error: 'Reel not found' });
        if (!isAdmin && owner.id !== me.id) return json(res, 403, { error: 'That reel is not issued to you' });
        if (reel.state !== 'returning') return json(res, 400, { error: 'That reel is not marked for return' });
        reel.state = reel.prevState && reel.prevState !== 'returning' ? reel.prevState : (reel.meters > REEL_EMPTY_M ? 'open' : 'empty');
        delete reel.prevState; delete reel.returnedAt;
        logReel(reel, 'return_cancelled', {
          techId: owner.id, techName: owner.name, meters: reel.meters, by: me.name,
          note: String(b.reason || '').trim() || (isAdmin ? 'Still usable — kept with the technician.' : 'Technician undid the return.')
        });
        saveDB();
        return json(res, 200, { ok: true, reel });
      }

      if (action === 'transfer') {
        /* Hand a technician's reel (returning or in use) straight to another
           technician, without a trip through the office. Same reel, same code. */
        if (!isAdmin) return json(res, 403, { error: 'Admin only' });
        if (!reel) return json(res, 404, { error: 'Only a reel a technician holds can be moved this way.' });
        const to = db.users.find(u => u.id === String(b.toUserId || ''));
        if (!to || to.role !== 'tech') return json(res, 400, { error: 'Pick the technician to give it to.' });
        if (to.id === owner.id) return json(res, 400, { error: 'That technician already holds this reel.' });
        owner.inv.cables = owner.inv.cables.filter(r => r.id !== reel.id);
        if (reel.state === 'returning') reel.state = reel.prevState && reel.prevState !== 'returning' ? reel.prevState : 'open';
        if (reel.meters <= REEL_EMPTY_M) reel.state = 'empty';
        else if (reel.state === 'empty') reel.state = 'open';
        delete reel.prevState; delete reel.returnedAt;
        reel.issuedAt = Date.now();
        to.inv = to.inv || { connectors: 0, cables: [], items: [] };
        to.inv.cables = to.inv.cables || [];
        to.inv.cables.push(reel);
        logReel(reel, 'transferred', {
          techId: to.id, techName: to.name, fromTechId: owner.id, fromTechName: owner.name, meters: reel.meters, by: me.name,
          note: `From ${owner.name} to ${to.name}` + (String(b.reason || '').trim() ? ' — ' + String(b.reason).trim() : '')
        });
        saveDB();
        return json(res, 200, { ok: true, reel });
      }

      if (action === 'receive') {
        if (!isAdmin) return json(res, 403, { error: 'Admin only' });
        if (!reel) return json(res, 404, { error: 'Reel not found' });
        /* Received metres are counted at the office, not assumed from the app. */
        const counted = b.counted === undefined || b.counted === '' ? round2(reel.meters) : Math.max(0, round2(b.counted));
        const expected = round2(reel.meters);
        reel.meters = counted;
        reel.state = counted <= REEL_EMPTY_M ? 'spent' : 'office';
        reel.holderNote = '';
        logReel(reel, 'received', {
          techId: owner.id, techName: owner.name, expected, counted,
          variance: round2(counted - expected), by: me.name
        });
        owner.inv.cables = owner.inv.cables.filter(r => r.id !== reel.id);
        if (counted > REEL_EMPTY_M) db.warehouse.remnants.push(reel);
        saveDB();
        return json(res, 200, { ok: true, reel });
      }

      if (action === 'reconcile') {
        /* A physical count. The counted figure is never auto-filled from what the
           system expected — an admin who just taps through would otherwise record
           agreement that nobody actually checked. */
        const target = reel || remnant;
        if (!target) return json(res, 404, { error: 'Reel not found' });
        if (!isAdmin && (!owner || owner.id !== me.id)) return json(res, 403, { error: 'That reel is not issued to you' });
        if (b.counted === undefined || b.counted === null || b.counted === '') {
          return json(res, 400, { error: 'Enter the metres actually measured on the reel.' });
        }
        const counted = Math.max(0, round2(b.counted));
        const expected = round2(target.meters);
        target.meters = counted;
        target.lastCountAt = Date.now();
        if (counted <= REEL_EMPTY_M && target.state === 'open') target.state = 'empty';
        if (counted > REEL_EMPTY_M && target.state === 'empty') target.state = 'open';
        logReel(target, 'reconciled', {
          techId: owner ? owner.id : '', techName: owner ? owner.name : 'Office',
          expected, counted, variance: round2(counted - expected), by: me.name,
          note: String(b.note || '').trim()
        });
        saveDB();
        return json(res, 200, { ok: true, reel: target, expected, counted, variance: round2(counted - expected) });
      }

      if (action === 'writeoff') {
        if (!isAdmin) return json(res, 403, { error: 'Admin only' });
        const target = reel || remnant;
        if (!target) return json(res, 404, { error: 'Reel not found' });
        if (!String(b.reason || '').trim()) return json(res, 400, { error: 'A write-off needs a reason.' });
        target.state = 'written_off';
        logReel(target, 'written_off', {
          techId: owner ? owner.id : '', techName: owner ? owner.name : 'Office',
          meters: round2(target.meters), by: me.name, note: String(b.reason).trim()
        });
        if (owner) owner.inv.cables = owner.inv.cables.filter(r => r.id !== target.id);
        db.warehouse.remnants = (db.warehouse.remnants || []).filter(r => r.id !== target.id);
        saveDB();
        return json(res, 200, { ok: true });
      }
    }

    m = p.match(/^\/api\/users\/([\w.]+)\/password$/);
    if (m && req.method === 'POST') {
      if (!isAdmin) return json(res, 403, { error: 'Admin only' });
      const b = await readBody(req);
      const u = db.users.find(x => x.id === m[1]);
      if (!u) return json(res, 404, { error: 'User not found' });
      if (String(b.newPassword || '').length < 6) return json(res, 400, { error: 'Password must be at least 6 characters' });
      u.pass = hashPassword(String(b.newPassword)); saveDB();
      return json(res, 200, { ok: true });
    }

    /* ---- tickets ---- */
    if (p === '/api/tickets' && req.method === 'GET') {
      const list = isAdmin ? db.tickets : db.tickets.filter(t => t.assignedTo === me.id);
      /* summaries only, and a 304 when nothing has changed since the last poll */
      return jsonCached(req, res, { tickets: list.map(ticketSummary) });
    }
    if (p === '/api/tickets' && req.method === 'POST') {
      const b = await readBody(req);
      if (!b.subject || !b.customer) return json(res, 400, { error: 'Subject and customer are required' });
      const seq = String(db.tickets.length + 1).padStart(4, '0');
      /* Technicians may raise their own jobs, but only ever for themselves —
         they cannot assign work to a colleague, and they cannot delete anything. */
      const assignee = isAdmin ? db.users.find(u => u.id === b.assignedTo) : me;
      if (!isAdmin) {
        const left = b.type === 'nap_survey' ? [] : unfinishedJobs(me);
        if (left.length) return json(res, 409, { code: 'INSTALL_PENDING', tickets: left.map(x => x.number), error: unfinishedMessage(left) });
      }
      const t = {
        id: 'id' + Date.now() + Math.random().toString(36).slice(2, 6),
        number: String(b.number || '').trim() || `TKT-${new Date().getFullYear()}-${seq}`,
        type: ['repair', 'nap_install', 'nap_survey', 'modem_pullout'].includes(b.type) ? b.type : 'installation',
        priority: [1, 2, 3].includes(parseInt(b.priority)) ? parseInt(b.priority) : 3,
        subject: String(b.subject).trim(),
        customer: String(b.customer).trim(),
        phone: String(b.phone || '').trim(),
        address: String(b.address || '').trim(),
        message: String(b.message || '').trim(),
        /* Set when the customer was picked from billing rather than typed.
           pppoeUsername is the key everything else joins on. */
        accountNo: String(b.accountNo || '').trim(),
        pppoeUsername: String(b.pppoeUsername || '').trim().toLowerCase(),
        assignedTo: assignee ? assignee.id : null,
        assignedName: assignee ? assignee.name : null,
        assignedAt: assignee ? Date.now() : null,
        status: 'open',
        created: Date.now(),
        started: null,
        completed: null,
        data: {},
        step: 0,
        createdBy: me.name,
        createdByRole: me.role
      };
      /* a repair carries the reported issue, which decides the technician's steps */
      if (t.type === 'repair') {
        const issue = (db.settings.repairIssues || []).find(x => x.id === b.issueId || x.label === b.issue);
        t.issueId = issue ? issue.id : null;
        t.issue = issue ? issue.label : String(b.issue || '').trim();
        t.issueFlow = issue ? issue.flow : 'generic';
      }
      if (t.type === 'installation') {
        /* The name typed at creation is a label for this job, nothing more. It
           used to pre-fill First/Last at Step 9, which meant a placeholder like
           "Walk-in Brgy 3" could be tapped past and land on the subscriber's
           invoices. Step 9 now starts empty, so the technician standing with the
           customer is the one who supplies the name that reaches billing.

           Address and phone are different: they are dispatch details the office
           genuinely knows up front, and they are not identity. */
        t.data.cust_address = t.address; t.data.cust_phone = t.phone;
        if (t.accountNo) t.data.cust_account = t.accountNo;
      }
      db.tickets.push(t); saveDB();
      return json(res, 200, { ticket: t });
    }
    m = p.match(/^\/api\/tickets\/([\w.]+)$/);
    if (m) {
      const t = db.tickets.find(x => x.id === m[1]);
      if (!t) return json(res, 404, { error: 'Ticket not found' });
      if (!isAdmin && t.assignedTo !== me.id) return json(res, 403, { error: 'Not your ticket' });

      if (req.method === 'GET') return json(res, 200, { ticket: t });

      if (req.method === 'PUT') {
        const b = await readBody(req);
        /* A technician who worked a day and did not count their stock at the end of
           it counts before starting a new job. Only the start is held back: work on
           a job already under way carries on. */
        if (!isAdmin && t.status === 'open' && b.status === 'in_progress' && t.type !== 'nap_survey') {
          const missed = stockDay.pendingCountDay(me);
          if (missed) return json(res, 409, { code: 'COUNT_REQUIRED', day: missed,
            error: `Do your stock count for ${missed} first (Stock count on your job list), then start this job.` });
          if (jobDay(t) >= stockDay.manilaDay()) {
            const left = unfinishedJobs(me, t.id);
            if (left.length) return json(res, 409, { code: 'INSTALL_PENDING', tickets: left.map(x => x.number), error: unfinishedMessage(left) });
          }
        }
        if (!isAdmin && t.type !== 'nap_survey') me.lastWorkDay = stockDay.manilaDay();   // a survey uses no stock
        if (isAdmin) {
          ['subject', 'customer', 'phone', 'address', 'message', 'number'].forEach(k => { if (b[k] !== undefined) t[k] = String(b[k]).trim(); });
          if (b.assignedTo !== undefined) {
            const a = db.users.find(u => u.id === b.assignedTo);
            if ((a ? a.id : null) !== t.assignedTo) t.assignedAt = a ? Date.now() : null;
            t.assignedTo = a ? a.id : null; t.assignedName = a ? a.name : null;
          }
          if (b.priority !== undefined && [1, 2, 3].includes(parseInt(b.priority))) t.priority = parseInt(b.priority);
          /* office: an unfinished installation that should not block the technician */
          if (b.hold !== undefined) {
            t.hold = b.hold ? { at: Date.now(), by: me.name, reason: String(b.hold === true ? '' : b.hold).trim().slice(0, 200) } : null;
            if (!t.hold) delete t.hold;
          }
          /* re-classifying a repair swaps in that issue's step list */
          if (b.issueId !== undefined && t.type === 'repair') {
            const issue = (db.settings.repairIssues || []).find(x => x.id === b.issueId);
            const wasFlow = t.issueFlow;
            t.issueId = issue ? issue.id : null;
            t.issue = issue ? issue.label : '';
            t.issueFlow = issue ? issue.flow : 'generic';
            if (t.issueFlow !== wasFlow && t.status !== 'completed') t.step = 0;
          }
        }
        /* The technician programs the PPPoE credentials into the modem, so the
           technician is who knows the account. Linking it is theirs to do — the
           office is asleep while the work happens. */
        if (b.pppoeUsername !== undefined) t.pppoeUsername = String(b.pppoeUsername).trim().toLowerCase();
        if (b.accountNo !== undefined) t.accountNo = String(b.accountNo).trim();

        if (b.data !== undefined) {
          /* a client that is still holding a summary must not be able to blank out
             photos it never received */
          const incoming = b.data && typeof b.data === 'object' ? b.data : {};
          externalizePhotos(incoming);                       // base64 -> /photos/ URL (FIX 3)
          const prev = t.data || {};
          Object.keys(prev).forEach(k => {
            const pv = prev[k], nv = incoming[k];
            if (pv && typeof pv === 'object' && pv.img && nv && typeof nv === 'object' && nv.img === undefined) nv.img = pv.img;
          });
          /* Figures the server works out at completion are kept even if a client
             sends back an older copy of the job without them. */
          ['cable_drawn', 'cable_start_system', 'cable_reel_code', 'cable_reel_name', 'cable_shortfall',
           'cable_discrepancy', 'cable_review', 'connector_shortfall', 'material_shortfall', 'nap_materials_used'].forEach(k => {
            if (prev[k] !== undefined && incoming[k] === undefined) incoming[k] = prev[k];
          });
          /* The reel and BEFORE reading are fixed once the BEFORE photo is taken and the
             technician has moved past that step; "Yes, cable used" is fixed as soon as
             the photo exists. Only the office can change them after that. */
          if (!isAdmin && prev.cable_start_photo && prev.cable_start_photo.img) {
            const flow = stepsOf(t);
            const si = flow ? flow.findIndex((st) => st.fields.some((f) => f.k === 'cable_start_photo')) : -1;
            const passed = si >= 0 && Math.max(parseInt(prev.step_reached) || 0, t.step || 0) > si;
            CABLE_LOCK_KEYS.forEach((k) => {
              if (k !== 'cable_used_yn' && !passed) return;
              if (prev[k] !== undefined) incoming[k] = prev[k]; else delete incoming[k];
            });
          }
          if (isNapJob(t)) napDerive(incoming);
          /* a surveyed box is named in the field, so its billing area waits for the office */
          /* picked from the map: the map's name goes to billing as it is; a typed name (old app) waits for the office */
          if (t.type === 'nap_survey') incoming.nap_unplanned = !incoming.nap_device_id;
          /* the colour split is the record; the plain total follows it */
          if (incoming.connectors_blue !== undefined || incoming.connectors_green !== undefined) {
            incoming.connectors_blue = Math.max(0, parseInt(incoming.connectors_blue) || 0);
            incoming.connectors_green = Math.max(0, parseInt(incoming.connectors_green) || 0);
            incoming.connectors = incoming.connectors_blue + incoming.connectors_green;
          }
          t.data = incoming;
        }
        if (b.status === 'completed' && t.status !== 'completed' && !isAdmin) {
          const build = String(req.headers['x-app-build'] || '');
          if (build !== APP_BUILD) {
            if (b.data !== undefined) saveDB();     // keep what they entered; only the completion waits
            return json(res, 409, { code: 'APP_OUTDATED', build: APP_BUILD,
              error: 'The app was updated. It will reload now — then open the job and press Complete Job again.' });
          }
          const timing = cableTiming(t);
          if (timing.block.length) { flagCable(t, timing.block.map((m) => m.split('. ')[0]), me.name); saveDB(); }
          const missing = missingAtCompletion(t).concat(photoOrderProblems(t), timing.block);
          if (missing.length) {
            if (b.step !== undefined) t.step = b.step;
            saveDB();
            return json(res, 409, { code: 'STEPS_MISSING', missing,
              error: 'This job cannot be completed yet:\n• ' + missing.join('\n• ') });
          }
        }
        if (b.step !== undefined) t.step = b.step;
        if (b.status !== undefined && ['open', 'in_progress', 'completed'].includes(b.status)) {
          t.status = b.status;
          /* ---- job clock ----
             starts the moment the technician picks the job up, so the closing
             remark measures actual work time, not how long it sat in the queue */
          if (b.status !== 'open' && !t.started) t.started = b.started || Date.now();
          t.completed = b.status === 'completed' ? (b.completed || Date.now()) : null;
          if (b.status === 'completed') {
            const startTs = t.started || t.created;
            t.durationMs = Math.max(0, t.completed - startTs);
            t.durationText = humanDuration(t.durationMs);
            t.data = t.data || {};
            t.data.auto_remark = 'Completed in ' + t.durationText + ' from the time the technician started work.';
            const timing = cableTiming(t);
            const msgs = timing.block.map((m) => m.split('. ')[0]).concat(timing.flag);
            if (msgs.length && !(t.cableFlag && t.cableFlag.msg === msgs.join(' · '))) flagCable(t, msgs, t.assignedName || me.name);
          } else {
            /* reopened — the old closing figures no longer describe this job */
            delete t.durationMs; delete t.durationText;
            if (t.data) delete t.data.auto_remark;
          }
          /* Keep the single-name field in step with the split ones, so reports,
             the FTTH push and older screens all read the same subscriber. */
          if (b.status === 'completed' && t.data) {
            const n = subscriberName(t.data);
            if (n) t.data.cust_name = n;
          }

          const wasApplied = !!t.invApplied;     // stock already taken by an earlier completion
          /* Deduct materials from the technician's inventory once, on first completion */
          if (b.status === 'completed' && !t.invApplied && t.assignedTo) {
            const tech = db.users.find(u => u.id === t.assignedTo);
            if (tech) {
              tech.inv = tech.inv || { connectors: 0, cables: [] };
              tech.inv.cables = tech.inv.cables || [];
              let cableUsed = 0;
              if (t.data && cableNo(t.data)) {
                cableUsed = 0;                                   // "no fiber cable" — leftovers of a reel pick are ignored
              } else if (t.data && t.data.cable_start !== undefined && t.data.cable_end !== undefined) {
                cableUsed = (parseFloat(t.data.cable_start) || 0) - (parseFloat(t.data.cable_end) || 0);
                if (cableUsed < 0) cableUsed = 0;
                t.data.cable_used = Math.round(cableUsed * 100) / 100;
              } else if (t.data && t.data.cable_length) {
                cableUsed = parseFloat(t.data.cable_length) || 0;
                t.data.cable_used = Math.round(cableUsed * 100) / 100;
              }
              /* Deduct from the specific reel the technician selected.
                 A reel can never go below zero: before the floor was added an
                 over-draw made `meters` negative, which dropped the reel out of
                 every "meters > 0" list — so the reel and its remaining cable
                 disappeared from stock instead of raising a question. Now the
                 draw is capped at what the reel actually held and the excess is
                 recorded as a shortfall for the admin to settle. */
              if (cableUsed > 0 && t.data && t.data.cable_reel) {
                const reel = tech.inv.cables.find(r => r.id === t.data.cable_reel);
                const d0 = t.data || {};
                const startN = parseFloat(d0.cable_start), endN = parseFloat(d0.cable_end);
                const byReading = reel && !isNaN(startN) && !isNaN(endN) && endN >= 0 && startN <= round2(reel.meters) + READING_TOL_M;
                if (reel && byReading) {
                  /* Start/end jobs: the reel is set to the AFTER reading, so the system always
                     matches what is physically on the reel. When the technician's BEFORE reading
                     was lower than the system figure, the gap is recorded as a discrepancy for
                     the office instead of quietly disappearing. */
                  const before = round2(reel.meters);
                  const after = round2(Math.min(endN, before));
                  const gap = round2(before - startN);
                  reel.meters = after;
                  reel.lastUsedAt = Date.now();
                  t.data.cable_reel_name = reel.name;
                  t.data.cable_reel_code = reel.code;
                  t.data.cable_drawn = round2(cableUsed);
                  t.data.cable_start_system = before;
                  logReel(reel, 'drawn', {
                    techId: tech.id, techName: tech.name, ticketId: t.id, ticketRef: t.ref || '',
                    meters: round2(cableUsed), before, after: reel.meters
                  });
                  if (gap > READING_TOL_M) {
                    reel.discrepancy = round2((reel.discrepancy || 0) + gap);
                    t.data.cable_discrepancy = gap;
                    t.data.cable_review =
                      'Reel ' + reel.code + ' should have had ' + before + ' m, but the technician read ' + startN +
                      ' m before the job. ' + gap + ' m is missing from the reel — check the meter-mark photo, then count the reel.';
                    t.needsStockReview = true;
                    delete t.stockReviewed;
                    logReel(reel, 'reading_discrepancy', {
                      techId: tech.id, techName: tech.name, ticketId: t.id, ticketRef: t.ref || '',
                      meters: gap, expected: before, counted: startN, variance: round2(-gap), note: t.data.cable_review
                    });
                  }
                  if (reel.meters <= REEL_EMPTY_M && reel.state === 'open') {
                    reel.state = 'empty';
                    logReel(reel, 'emptied', { techId: tech.id, techName: tech.name, after: reel.meters });
                  }
                } else if (reel) {
                  const before = round2(reel.meters);
                  const drawn = Math.min(cableUsed, before);
                  reel.meters = round2(before - drawn);
                  reel.lastUsedAt = Date.now();
                  t.data.cable_reel_name = reel.name;
                  t.data.cable_reel_code = reel.code;
                  t.data.cable_drawn = round2(drawn);
                  logReel(reel, 'drawn', {
                    techId: tech.id, techName: tech.name, ticketId: t.id, ticketRef: t.ref || '',
                    meters: round2(drawn), before, after: reel.meters
                  });
                  if (cableUsed > before + 0.001) {
                    const short = round2(cableUsed - before);
                    reel.shortfall = round2((reel.shortfall || 0) + short);
                    t.data.cable_shortfall = short;
                    t.data.cable_review =
                      'This job recorded ' + round2(cableUsed) + ' m but reel ' + reel.code +
                      ' only held ' + before + ' m. ' + short + ' m is unaccounted — check whether a' +
                      ' second reel was used, or the meter reading was misread.';
                    t.needsStockReview = true;
                    delete t.stockReviewed;
                    logReel(reel, 'shortfall', {
                      techId: tech.id, techName: tech.name, ticketId: t.id, ticketRef: t.ref || '',
                      meters: short, note: t.data.cable_review
                    });
                  }
                  if (reel.meters <= REEL_EMPTY_M && reel.state === 'open') {
                    reel.state = 'empty';
                    logReel(reel, 'emptied', { techId: tech.id, techName: tech.name, after: reel.meters });
                  }
                }
              }
              /* Connectors were unfloored too: issuing 10 and reporting 12 used
                 left a negative count that read as stock owed back rather than
                 as a discrepancy. */
              const cu = connUsedOn(t.data);
              const short = connTake(tech.inv, 'blue', cu.blue) + connTake(tech.inv, 'green', cu.green) + connTake(tech.inv, '', cu.plain);
              if (short > 0) {
                t.data.connector_shortfall = short;
                t.needsStockReview = true;
              }
              /* issued items (modems, clamps, patch cords, ...) consumed on this job */
              const usedItems = Array.isArray(t.data && t.data.items_used) ? t.data.items_used : [];
              const cleanItems = [];
              usedItems.forEach(it => {
                const name = String((it && it.name) || '').trim();
                const q = parseInt(it && it.qty) || 0;
                if (!name || q <= 0) return;
                addItemTo(tech, name, -q);
                cleanItems.push({ name, qty: q });
              });
              if (cleanItems.length) t.data.items_used = cleanItems;
              /* the NAP box and cassette(s) of a NAP installation */
              if (t.type === 'nap_install') {
                const used = [], missing = [];
                napMaterialsOf(t.data).forEach(m => {
                  const it = (tech.inv.items || []).find(i => i.qty > 0 && napMaterialMatch(i.name, m.kind, m.size));
                  if (it) { addItemTo(tech, it.name, -1); used.push({ name: it.name, qty: 1 }); }
                  else missing.push(m.label);
                });
                if (used.length) t.data.items_used = (t.data.items_used || []).concat(used);
                t.data.nap_materials_used = used;
                if (missing.length) { t.data.material_shortfall = missing; t.needsStockReview = true; }
              }
              /* the pulled-out modem comes back into the technician's hands */
              if (t.type === 'modem_pullout' && t.pppoeUsername) {
                const good = /^working/i.test(String((t.data || {}).modem_condition || ''));
                const nm = `Pulled-out modem ${t.pppoeUsername} (${good ? 'working' : 'defective'})`;
                addItemTo(tech, nm, 1);
                logStock(tech, 'item', nm, 1, 0, 'pullout ' + t.number, me.name);
                t.data.pullout_item = nm;
              }
              t.invApplied = true;
            }
          }
          /* A NAP job closed without its box / cassette (old app) and then reopened and
             filled in: those were never taken from stock, so take them now — once. */
          if (b.status === 'completed' && wasApplied && t.type === 'nap_install' && t.assignedTo && t.data &&
              !(t.data.nap_materials_used || []).length && !(t.data.material_shortfall || []).length && napMaterialsOf(t.data).length) {
            const tech = db.users.find(u => u.id === t.assignedTo);
            if (tech) {
              tech.inv = tech.inv || { connectors: 0, cables: [] };
              const used = [], missing = [];
              napMaterialsOf(t.data).forEach(m => {
                const it = (tech.inv.items || []).find(i => i.qty > 0 && napMaterialMatch(i.name, m.kind, m.size));
                if (it) { addItemTo(tech, it.name, -1); used.push({ name: it.name, qty: 1 }); }
                else missing.push(m.label);
              });
              if (used.length) t.data.items_used = (t.data.items_used || []).concat(used);
              t.data.nap_materials_used = used;
              if (missing.length) { t.data.material_shortfall = missing; t.needsStockReview = true; }
            }
          }
          if (b.status === 'completed' && wasApplied && t.assignedTo && t.data && t.data.cable_reel) {
            /* Re-completed after a reopen (e.g. the office fixed a wrongly typed
               meter reading). Stock was taken the first time, so only the
               DIFFERENCE in cable used goes back to, or comes off, the reel. */
            const tech = db.users.find(u => u.id === t.assignedTo);
            const reel = tech && tech.inv && (tech.inv.cables || []).find(r => r.id === t.data.cable_reel);
            const st = parseFloat(t.data.cable_start), en = parseFloat(t.data.cable_end);
            const len = parseFloat(t.data.cable_length);
            const newUsed = (!isNaN(st) && !isNaN(en)) ? Math.max(0, round2(st - en)) : (!isNaN(len) ? round2(len) : null);
            const oldUsed = parseFloat(t.data.cable_drawn !== undefined ? t.data.cable_drawn : t.data.cable_used) || 0;
            if (reel && newUsed !== null && Math.abs(newUsed - oldUsed) > 0.001) {
              const before = round2(reel.meters);
              reel.meters = Math.max(0, round2(before - (newUsed - oldUsed)));
              if (reel.meters > REEL_EMPTY_M && reel.state === 'empty') reel.state = 'open';
              if (reel.meters <= REEL_EMPTY_M && reel.state === 'open') reel.state = 'empty';
              logReel(reel, 'corrected', {
                techId: tech.id, techName: tech.name, ticketId: t.id, ticketRef: t.ref || '', by: me.name,
                meters: round2(newUsed - oldUsed), before, after: reel.meters,
                note: `Job ${t.number} corrected after reopening: cable used ${oldUsed} m → ${newUsed} m`
              });
              t.data.cable_used = newUsed;
              t.data.cable_drawn = newUsed;
              /* a reading-discrepancy that came from the wrong figure is re-checked */
              const sys = parseFloat(t.data.cable_start_system);
              if (!isNaN(sys) && !isNaN(st)) {
                const gap = round2(sys - st);
                if (gap <= READING_TOL_M && t.data.cable_discrepancy) {
                  reel.discrepancy = Math.max(0, round2((reel.discrepancy || 0) - t.data.cable_discrepancy));
                  delete t.data.cable_discrepancy; delete t.data.cable_review;
                  if (!t.data.cable_shortfall && !t.data.connector_shortfall) t.needsStockReview = false;
                }
              }
            }
          }
        }
        t.updated = Date.now(); t.updatedBy = me.name;
        saveDB();
        /* A finished installation belongs on the map. The technician is not kept
           waiting for it: the reply goes back now and the write is queued. */
        if (t.status === 'completed' && t.type === 'installation' &&
            (!t.ftthSync || !['done', 'manual'].includes(t.ftthSync.state))) {
          pushInstall(t).catch(e => console.error('[ftth] push failed:', e.message));
        }
        /* A finished NAP installation becomes a box on the map, with the cable
           run back to whatever feeds it. */
        if (t.status === 'completed' && isNapJob(t) &&
            (!t.ftthSync || !['done', 'manual'].includes(t.ftthSync.state))) {
          /* …then the box's name registered as a billing Area, so the first
             subscriber on it can be filed under it without anyone adding it by
             hand. Run after the map write rather than beside it: the map write
             brings back the box's current name, which is the name billing should
             get. A failure to place the box still lets the area be registered
             from the job's own name. */
          pushNapInstall(t)
            .catch(e => console.error('[ftth] NAP push failed:', e.message))
            .then(() => registerBillingArea(t))
            .catch(e => console.error('[area] register failed:', e.message));
        } else if (t.status === 'completed' && isNapJob(t) &&
                   (!t.areaSync || t.areaSync.state !== 'done')) {
          registerBillingArea(t).catch(e => console.error('[area] register failed:', e.message));
        }
        /* And into billing, on the same terms: queued, never blocking the phone.
           A push that already succeeded is not repeated — the monitor would skip
           the work anyway, but not asking at all is cheaper and keeps the
           ticket's record of what happened intact. */
        if (t.status === 'completed' && (t.type === 'installation' || isModemSwap(t)) &&
            (!t.billingSync || !['done', 'manual'].includes(t.billingSync.state))) {
          pushBilling(t).catch(e => console.error('[billing] push failed:', e.message));
        }
        if (t.status === 'completed' && t.type === 'modem_pullout' &&
            (!t.pulloutSync || !['done'].includes(t.pulloutSync.state))) {
          pushPullout(t).catch(e => console.error('[pullout] failed:', e.message));
        }
        return json(res, 200, { ticket: t });
      }
      if (req.method === 'DELETE') {
        if (!isAdmin) return json(res, 403, { error: 'Admin only' });
        db.tickets = db.tickets.filter(x => x.id !== m[1]); saveDB();
        return json(res, 200, { ok: true });
      }
    }

    return json(res, 404, { error: 'Unknown endpoint' });
  } catch (e) {
    return json(res, 500, { error: e.message });
  }
});

server.listen(PORT, () => {
  const nets = require('os').networkInterfaces();
  console.log('StarLine Field Ops server running:');
  console.log(`  Local:   http://localhost:${PORT}`);
  for (const name of Object.keys(nets))
    for (const net of nets[name])
      if (net.family === 'IPv4' && !net.internal)
        console.log(`  Network: http://${net.address}:${PORT}   <- technicians on the same Wi-Fi/LAN use this`);
});
