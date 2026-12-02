// JARVIS study widget: Electron main process.
const { app, BrowserWindow, ipcMain, globalShortcut, Tray, Menu, nativeImage, screen, dialog, shell, safeStorage, powerMonitor } = require('electron');
const path = require('path');
const fs = require('fs');
const { execFileSync } = require('child_process');
const { Store } = require('./store');
const { AI, MODELS, DEFAULT_MODEL } = require('./ai');
const { ingestFile, SUPPORTED } = require('./ingest');

const HOTKEY = 'CommandOrControl+Shift+J';
const ORB_SIZE = 76; // window size; the visible orb is 64px with room for glow and badge
const EDGE_GAP = 6; // orb distance from the screen edge
const PANEL_WIDTH = 400;
const MARGIN = 12;
const HINT_PENALTY = 0.15;

let win = null;
let tray = null;
let store = null;
let ai = null;
let mode = 'expanded'; // 'expanded' | 'orb' | 'hidden'
const busy = new Map(); // key -> message
const errors = new Map(); // subjectId -> {date, message}
const inflight = new Map(); // subjectId -> Promise
const autoRetried = new Set(); // `${subjectId}:${date}` already auto-regenerated once
let lastDay = null;

if (!app.requestSingleInstanceLock()) {
  app.quit();
}

// ---------- helpers ----------
function todayKey(d = new Date()) {
  const y = d.getFullYear();
  const m = String(d.getMonth() + 1).padStart(2, '0');
  const day = String(d.getDate()).padStart(2, '0');
  return `${y}-${m}-${day}`;
}
function daysBetween(a, b) {
  const [ya, ma, da] = a.split('-').map(Number);
  const [yb, mb, db] = b.split('-').map(Number);
  return Math.round((Date.UTC(yb, mb - 1, db) - Date.UTC(ya, ma - 1, da)) / 86400000);
}

// ---------- API key storage ----------
// On macOS the key lives in the login keychain, written and read through Apple's /usr/bin/security
// tool. Keychain access is granted per code signature, and security's signature never changes, so
// rebuilding JARVIS.app (new ad-hoc signature each time) never triggers keychain prompts.
// The key is passed on stdin, never on the command line, so it can't be seen in `ps`.
const KEYCHAIN = { service: 'JARVIS Anthropic API Key', account: 'jarvis' };
const useKeychain = process.platform === 'darwin';
let apiKeyCache; // undefined = not loaded yet
let keyUnreadable = false; // a key was saved earlier but macOS wouldn't hand it back

function keychainRun(command) {
  return execFileSync('/usr/bin/security', ['-i'], { input: command + '\n', encoding: 'utf8', timeout: 8000, stdio: ['pipe', 'pipe', 'pipe'] });
}
function keychainRead() {
  try {
    const out = execFileSync('/usr/bin/security', ['find-generic-password', '-s', KEYCHAIN.service, '-a', KEYCHAIN.account, '-w'],
      { encoding: 'utf8', timeout: 8000, stdio: ['ignore', 'pipe', 'ignore'] }).trim();
    return out || null;
  } catch (_) {
    return null; // not found
  }
}
function keychainWrite(key) {
  if (!/^[A-Za-z0-9_-]+$/.test(key)) throw new Error('That API key contains unexpected characters. Copy it again from the Anthropic Console.');
  keychainRun(`add-generic-password -U -s "${KEYCHAIN.service}" -a "${KEYCHAIN.account}" -w "${key}"`);
}
function keychainDelete() {
  try {
    execFileSync('/usr/bin/security', ['delete-generic-password', '-s', KEYCHAIN.service, '-a', KEYCHAIN.account], { timeout: 8000, stdio: 'ignore' });
  } catch (_) { /* nothing stored */ }
}

// True if a key has been saved, without touching the keychain (safe to call before any window exists).
function hasStoredKey() {
  const s = store.data.settings;
  return !!(apiKeyCache || s.keyInKeychain || s.apiKeyEnc || s.apiKeyPlain);
}

let keyLoadAllowed = false; // set once the window is on screen: never risk a keychain prompt before that

function getApiKey() {
  if (apiKeyCache !== undefined) return apiKeyCache;
  if (!keyLoadAllowed) return null;
  const s = store.data.settings;
  let key = null;
  if (useKeychain && s.keyInKeychain) key = keychainRead();
  // Legacy storage from earlier versions (Electron safeStorage). Decrypting it from the packaged app
  // makes macOS show a blocking keychain prompt, so only the dev build migrates it automatically;
  // the installed app asks for the key once instead.
  if (!key && s.apiKeyEnc && !app.isPackaged && safeStorage.isEncryptionAvailable()) {
    try { key = safeStorage.decryptString(Buffer.from(s.apiKeyEnc, 'base64')); } catch (_) { key = null; }
  }
  if (!key && s.apiKeyPlain) key = s.apiKeyPlain;
  keyUnreadable = !key && hasStoredKey();
  if (key && useKeychain && (s.apiKeyEnc || s.apiKeyPlain || !s.keyInKeychain)) {
    try {
      keychainWrite(key);
      s.keyInKeychain = true;
      s.apiKeyEnc = null;
      s.apiKeyPlain = null;
      store.save();
      log('migrated API key to keychain');
    } catch (e) {
      log('keychain migration failed: ' + e.message);
    }
  }
  apiKeyCache = key;
  return key;
}

function setApiKey(key) {
  const s = store.data.settings;
  keyUnreadable = false;
  if (!key) {
    if (useKeychain) keychainDelete();
    s.keyInKeychain = false; s.apiKeyEnc = null; s.apiKeyPlain = null;
    apiKeyCache = null;
    return;
  }
  if (useKeychain) {
    keychainWrite(key);
    s.keyInKeychain = true; s.apiKeyEnc = null; s.apiKeyPlain = null;
  } else if (safeStorage.isEncryptionAvailable()) {
    s.apiKeyEnc = safeStorage.encryptString(key).toString('base64'); s.apiKeyPlain = null;
  } else {
    s.apiKeyPlain = key; s.apiKeyEnc = null;
  }
  apiKeyCache = key;
}

// Small diagnostic log in the data folder (never contains the API key).
function log(msg) {
  try {
    const file = path.join(store.dir, 'jarvis.log');
    if (fs.existsSync(file) && fs.statSync(file).size > 200_000) fs.renameSync(file, file + '.1');
    fs.appendFileSync(file, `${new Date().toISOString()} ${msg}\n`);
  } catch (_) { /* logging must never break the app */ }
}

// ---------- spending meter ----------
function monthKey(d = new Date()) {
  return todayKey(d).slice(0, 7);
}
function monthSpend() {
  return (store.data.usage[monthKey()] || { cost: 0 }).cost;
}
const meter = {
  checkBudget() {
    const cap = Number(store.data.settings.monthlyBudget) || 0;
    const spent = monthSpend();
    if (cap > 0 && spent >= cap) {
      throw new Error(`Monthly budget of $${cap.toFixed(2)} reached ($${spent.toFixed(2)} spent). Raise it in CONFIG, or wait until next month.`);
    }
  },
  // purpose: 'problems' | 'grading' | 'reading'
  record(model, cost, usage, purpose = 'other') {
    const k = monthKey();
    const m = store.data.usage[k] || (store.data.usage[k] = { cost: 0, calls: 0, inputTokens: 0, outputTokens: 0 });
    m.cost += cost;
    m.calls += 1;
    m.byPurpose = m.byPurpose || {};
    m.byPurpose[purpose] = (m.byPurpose[purpose] || 0) + cost;
    m.inputTokens += (usage.input_tokens || 0) + (usage.cache_creation_input_tokens || 0) + (usage.cache_read_input_tokens || 0);
    m.outputTokens += usage.output_tokens || 0;
    store.save();
    pushState();
  },
};

function subjectProblems(subjectId) {
  return store.data.problems.filter((p) => p.subjectId === subjectId);
}
function lastAttempt(p) {
  return p.attempts.length ? p.attempts[p.attempts.length - 1] : null;
}

function mastery(subjectId) {
  const attempted = subjectProblems(subjectId)
    .filter((p) => p.attempts.length)
    .sort((a, b) => lastAttempt(b).at.localeCompare(lastAttempt(a).at))
    .slice(0, 20);
  if (!attempted.length) return null;
  return attempted.reduce((s, p) => s + lastAttempt(p).score, 0) / attempted.length;
}

function weakTopics(subjectId) {
  const by = new Map();
  for (const p of subjectProblems(subjectId)) {
    if (!p.attempts.length) continue;
    const t = by.get(p.topic) || { sum: 0, n: 0 };
    t.sum += lastAttempt(p).score; t.n += 1;
    by.set(p.topic, t);
  }
  return [...by.entries()]
    .map(([topic, t]) => ({ topic, avg: t.sum / t.n }))
    .filter((t) => t.avg < 0.6)
    .sort((a, b) => a.avg - b.avg)
    .slice(0, 5)
    .map((t) => t.topic);
}

function streak() {
  const days = new Set();
  for (const p of store.data.problems) for (const a of p.attempts) days.add(todayKey(new Date(a.at)));
  const d = new Date();
  if (!days.has(todayKey(d))) d.setDate(d.getDate() - 1);
  let n = 0;
  while (days.has(todayKey(d))) { n++; d.setDate(d.getDate() - 1); }
  return { days: n, activeToday: days.has(todayKey()) };
}

function weakestSubjectThisWeek() {
  const today = todayKey();
  let worst = null;
  for (const s of store.data.subjects) {
    const scores = [];
    for (const p of subjectProblems(s.id)) {
      const a = lastAttempt(p);
      if (a && daysBetween(todayKey(new Date(a.at)), today) < 7) scores.push(a.score);
    }
    if (!scores.length) continue;
    const avg = scores.reduce((x, y) => x + y, 0) / scores.length;
    if (avg < 0.75 && (!worst || avg < worst.avg)) worst = { id: s.id, code: s.code, name: s.name, avg };
  }
  return worst;
}

function computeState() {
  const today = todayKey();
  const s = store.data.settings;
  const key = getApiKey();
  const subjects = store.data.subjects.map((sub) => {
    const m = mastery(sub.id);
    const files = store.data.files
      .filter((f) => f.subjectId === sub.id)
      .sort((a, b) => a.uploadedAt.localeCompare(b.uploadedAt))
      .map((f) => ({ ...f, hasOriginal: !!store.originalPath(f.id) }));
    const err = errors.get(sub.id);
    return {
      ...sub,
      mastery: m,
      status: m == null ? 'nodata' : m >= 0.75 ? 'calibrated' : m >= 0.5 ? 'attn' : 'critical',
      files,
      daysToExam: sub.examDate ? daysBetween(today, sub.examDate) : null,
      todayIds: store.data.problems
        .filter((p) => p.subjectId === sub.id && p.source === 'daily' && p.date === today)
        .sort((a, b) => (a.kind === b.kind ? a.number - b.number : a.kind === 'mcq' ? -1 : 1))
        .map((p) => p.id),
      busy: busy.get(sub.id) || null,
      queued: queuedFor(sub.id, today),
      tomorrowReady: hasDaily(sub.id, tomorrowKey()),
      error: err && err.date === today ? err.message : null,
    };
  });
  const pendingToday = store.data.problems.filter((p) => p.source === 'daily' && p.date === today && !p.attempts.length).length;
  const skipped = store.data.problems.filter((p) => p.source === 'daily' && p.date < today && !p.attempts.length).length;
  return {
    today,
    settings: {
      name: s.name,
      model: s.model,
      hasKey: !!key,
      keyHint: key ? `…${key.slice(-4)}` : '',
      models: Object.entries(MODELS).map(([id, m]) => ({ id, ...m })),
      hotkey: 'Cmd+Shift+J',
      encrypted: !!(s.keyInKeychain || s.apiKeyEnc),
      keyUnreadable,
      monthlyBudget: Number(s.monthlyBudget) || 0,
      login: loginItemState(),
    },
    spend: {
      cost: monthSpend(),
      calls: (store.data.usage[monthKey()] || { calls: 0 }).calls,
      byPurpose: (store.data.usage[monthKey()] || {}).byPurpose || {},
      lastMonth: (() => {
        const d = new Date();
        d.setDate(1);
        d.setMonth(d.getMonth() - 1);
        return (store.data.usage[monthKey(d)] || { cost: 0 }).cost;
      })(),
    },
    subjects,
    problems: store.data.problems.filter((p) => p.date <= today), // hide prefetched future sets
    practiceSets: store.data.practiceSets,
    streak: streak(),
    weakest: weakestSubjectThisWeek(),
    pendingToday,
    skipped,
    busy: Object.fromEntries(busy),
    mode,
    supported: SUPPORTED,
  };
}

// ---------- launch at login ----------
// Only the packaged JARVIS.app registers itself; `npm start` would register the bare Electron binary.
function applyLoginItem() {
  if (!app.isPackaged || process.platform !== 'darwin') return;
  try {
    app.setLoginItemSettings({ openAtLogin: !!store.data.settings.openAtLogin });
  } catch (_) { /* reported via loginItemState() */ }
}
function loginItemState() {
  if (!app.isPackaged || process.platform !== 'darwin') return { supported: false };
  const s = app.getLoginItemSettings();
  // On macOS 13+, `status` can be 'requires-approval' until allowed in System Settings → Login Items.
  return { supported: true, enabled: !!store.data.settings.openAtLogin, active: !!s.openAtLogin, status: s.status || null };
}

function pushState() {
  if (win && !win.isDestroyed()) win.webContents.send('state', computeState());
}
function toast(message, kind = 'info') {
  if (win && !win.isDestroyed()) win.webContents.send('toast', { message, kind });
}
function setBusy(key, msg) {
  if (msg) busy.set(key, msg); else busy.delete(key);
  pushState();
}

// ---------- generation ----------
function historyFor(subjectId) {
  return subjectProblems(subjectId)
    .sort((a, b) => b.createdAt.localeCompare(a.createdAt))
    .slice(0, 40)
    .map((p) => ({
      date: p.date,
      kind: p.kind,
      topic: p.topic,
      result: p.attempts.length ? `${p.status} (${Math.round(lastAttempt(p).score * 100)}%)` : 'not attempted',
      snippet: p.prompt.replace(/\s+/g, ' ').slice(0, 140),
    }));
}

function sourcesFor(subjectId, onlyIds) {
  return store.data.files
    .filter((f) => f.subjectId === subjectId && (!onlyIds || !onlyIds.length || onlyIds.includes(f.id)))
    .sort((a, b) => a.uploadedAt.localeCompare(b.uploadedAt))
    .map((f) => ({ name: f.name, uploadedAt: f.uploadedAt, text: store.readNotes(f.id) }))
    .filter((f) => f.text.trim());
}

function saveProblems(subjectId, generated, extra) {
  const now = new Date().toISOString();
  return generated.map((g) => {
    store.data.counter += 1;
    const p = {
      id: store.id(),
      number: store.data.counter,
      subjectId,
      date: todayKey(),
      createdAt: now,
      ...extra,
      kind: g.kind,
      topic: g.topic,
      concepts: g.concepts,
      difficulty: g.difficulty,
      prompt: g.prompt,
      choices: g.choices,
      correctChoice: g.correctChoice,
      solution: g.solution,
      finalAnswer: g.finalAnswer,
      rubric: g.rubric,
      hints: g.hints,
      sourceRef: g.source,
      hintsRevealed: 0,
      inRetry: false,
      attempts: [],
      status: 'new',
    };
    store.data.problems.push(p);
    return p;
  });
}

// Daily sets are generated through the Message Batches API at half price. From PREFETCH_HOUR the
// widget queues tomorrow's sets so they're ready by morning; anything missing for today is queued
// on open. "Generate now" (full price) is always available as a fallback.
const PREFETCH_HOUR = 19;
const BATCH_GIVE_UP_MS = 26 * 3600 * 1000;

function tomorrowKey() {
  const d = new Date();
  d.setDate(d.getDate() + 1);
  return todayKey(d);
}
function hasDaily(subjectId, date) {
  return store.data.problems.some((p) => p.subjectId === subjectId && p.source === 'daily' && p.date === date);
}
function queuedFor(subjectId, date) {
  return store.data.batches.some((b) => b.forDate === date && b.items.some((i) => i.subjectId === subjectId));
}
function dailyArgs(sub, date) {
  return {
    subject: sub, sources: sourcesFor(sub.id), history: historyFor(sub.id), weakTopics: weakTopics(sub.id),
    mode: 'daily', mcq: 1, frq: 1, today: date,
  };
}

// Instant (full-price) generation of today's set for one subject.
async function generateDaily(subjectId, { replace = false } = {}) {
  if (inflight.has(subjectId)) return inflight.get(subjectId);
  const sub = store.data.subjects.find((s) => s.id === subjectId);
  const today = todayKey();
  if (!sub || (!replace && hasDaily(subjectId, today)) || !getApiKey()) return;
  const args = dailyArgs(sub, today);
  if (!args.sources.length) return;

  const job = (async () => {
    errors.delete(subjectId);
    setBusy(subjectId, replace ? 'Writing a new set' : 'Generating now');
    try {
      let result;
      for (let attempt = 1; ; attempt++) {
        try {
          result = await ai.generate(args);
          break;
        } catch (e) {
          // A problem failed the answer-key check: try once more before giving up.
          if (e.code !== 'VERIFY_FAILED' || attempt >= 2) throw e;
          log(`${sub.code}: generated set failed verification; retrying`);
        }
      }
      if (replace) removeOpenDaily(subjectId, today);
      if (!hasDaily(subjectId, today) || replace) saveProblems(subjectId, result.problems, { source: 'daily', setId: null, date: today });
      store.save();
      if (result.trimmed) toast(`${sub.code}: notes exceed the context budget, so older material was trimmed.`, 'warn');
    } catch (e) {
      errors.set(subjectId, { date: today, message: e.message });
    } finally {
      inflight.delete(subjectId);
      setBusy(subjectId, null);
    }
  })();
  inflight.set(subjectId, job);
  return job;
}

// Discard a day's daily problems that haven't been attempted (attempted ones stay in the archive).
function removeOpenDaily(subjectId, date) {
  store.data.problems = store.data.problems.filter((p) =>
    !(p.subjectId === subjectId && p.source === 'daily' && p.date === date && !p.attempts.length));
}

// Queue half-price batch generation for every eligible subject for `date`.
async function queueDaily(date, subjectIds) {
  if (!getApiKey()) return;
  const eligible = store.data.subjects.filter((s) => {
    if (!subjectIds.includes(s.id)) return false;
    const err = errors.get(s.id);
    if (err && err.date === date) return false; // don't hammer the API after a failure; user can retry
    return !hasDaily(s.id, date) && !queuedFor(s.id, date) && !inflight.has(s.id)
      && store.data.files.some((f) => f.subjectId === s.id);
  });
  if (!eligible.length) return;
  const items = eligible.map((s) => ({ customId: s.id, subjectId: s.id, args: dailyArgs(s, date) }))
    .filter((i) => i.args.sources.length);
  if (!items.length) return;
  try {
    const { id, trimmed } = await ai.submitBatch(items.map(({ customId, args }) => ({ customId, args })));
    store.data.batches.push({ id, forDate: date, submittedAt: new Date().toISOString(), items: items.map(({ customId, subjectId }) => ({ customId, subjectId })) });
    store.save();
    for (const cid of trimmed) {
      const s = store.data.subjects.find((x) => x.id === cid);
      if (s) toast(`${s.code}: notes exceed the context budget, so older material was trimmed.`, 'warn');
    }
  } catch (e) {
    for (const i of items) errors.set(i.subjectId, { date, message: e.message });
  }
}

async function pollBatches() {
  for (const b of [...store.data.batches]) {
    let results;
    try {
      results = await ai.collectBatch(b.id);
    } catch (e) {
      if (Date.now() - new Date(b.submittedAt).getTime() > BATCH_GIVE_UP_MS) {
        for (const i of b.items) errors.set(i.subjectId, { date: b.forDate, message: e.message });
        store.data.batches = store.data.batches.filter((x) => x.id !== b.id);
        store.save();
      }
      continue; // offline or transient: try again next tick
    }
    if (!results) continue; // still processing
    for (const i of b.items) {
      const r = results[i.customId];
      if (r && r.problems) {
        // Skip if "generate now" already produced this day's set while the batch was running.
        if (!hasDaily(i.subjectId, b.forDate) && store.data.subjects.some((s) => s.id === i.subjectId)) {
          saveProblems(i.subjectId, r.problems, { source: 'daily', setId: null, date: b.forDate });
        }
      } else {
        const message = (r && r.error) || 'No result returned for this subject.';
        log(`batch result for ${i.subjectId} @${b.forDate} failed: ${message}`);
        if (b.forDate === todayKey() && !autoRetried.has(`${i.subjectId}:${b.forDate}`)) {
          // Most often a set that failed the answer-key check: replace it right away (full price, once a day).
          autoRetried.add(`${i.subjectId}:${b.forDate}`);
          generateDaily(i.subjectId);
        } else {
          errors.set(i.subjectId, { date: b.forDate, message });
        }
      }
    }
    store.data.batches = store.data.batches.filter((x) => x.id !== b.id);
    store.save();
  }
}

let ticking = false;
async function tick() {
  if (ticking || !store) return;
  ticking = true;
  try {
    if (store.data.batches.length) await pollBatches();
    const ids = store.data.subjects.map((s) => s.id);
    await queueDaily(todayKey(), ids);
    if (new Date().getHours() >= PREFETCH_HOUR) await queueDaily(tomorrowKey(), ids);
  } finally {
    ticking = false;
    pushState();
  }
}

function checkDayRollover() {
  const t = todayKey();
  if (t !== lastDay) {
    lastDay = t;
    pushState();
  }
  tick();
}

// ---------- window ----------
function workAreaFor(bounds) {
  return screen.getDisplayMatching(bounds).workArea;
}
function panelHeight(area) {
  return Math.min(820, area.height - MARGIN * 2);
}

const clamp = (v, lo, hi) => Math.min(Math.max(v, lo), hi);

// The orb sits on a side edge of the screen (left by default). Its position is remembered.
function defaultOrbPos() {
  const a = screen.getPrimaryDisplay().workArea;
  return { x: a.x + EDGE_GAP, y: Math.round(a.y + a.height * 0.3) };
}
function orbPos() {
  const p = store.data.settings.orbPos || defaultOrbPos();
  const a = workAreaFor({ x: p.x, y: p.y, width: ORB_SIZE, height: ORB_SIZE });
  return { x: clamp(p.x, a.x, a.x + a.width - ORB_SIZE), y: clamp(p.y, a.y, a.y + a.height - ORB_SIZE) };
}
function snapOrb(p) {
  const a = workAreaFor({ x: p.x, y: p.y, width: ORB_SIZE, height: ORB_SIZE });
  const onRight = p.x + ORB_SIZE / 2 > a.x + a.width / 2;
  return {
    x: onRight ? a.x + a.width - ORB_SIZE - EDGE_GAP : a.x + EDGE_GAP,
    y: clamp(p.y, a.y + EDGE_GAP, a.y + a.height - ORB_SIZE - EDGE_GAP),
  };
}
// The panel opens from the orb: aligned to its side of the screen, top level with the orb.
function panelBoundsFromOrb() {
  const o = orbPos();
  const a = workAreaFor({ x: o.x, y: o.y, width: ORB_SIZE, height: ORB_SIZE });
  const h = panelHeight(a);
  const onRight = o.x + ORB_SIZE / 2 > a.x + a.width / 2;
  const x = onRight ? o.x + ORB_SIZE - PANEL_WIDTH : o.x;
  return {
    x: clamp(x, a.x, a.x + a.width - PANEL_WIDTH),
    y: clamp(o.y - 20, a.y + MARGIN, a.y + a.height - h - MARGIN),
    width: PANEL_WIDTH,
    height: h,
  };
}

function setMode(next) {
  if (!win) return;
  log(`mode ${mode} -> ${next}`);
  if (next === 'hidden') {
    mode = 'hidden';
    win.hide();
    updateTrayMenu();
    pushState();
    return;
  }
  mode = next;
  win.webContents.send('mode', mode);
  if (next === 'orb') win.setBounds({ ...orbPos(), width: ORB_SIZE, height: ORB_SIZE });
  else win.setBounds(panelBoundsFromOrb());
  if (!win.isVisible()) win.showInactive();
  if (next === 'expanded') win.focus();
  updateTrayMenu();
  if (next === 'expanded') checkDayRollover();
}

// Orb dragging: the renderer reports pointer activity; the main process moves the window
// using the real cursor position, so it works across displays and scaling.
let orbDrag = null;
function orbDragStart() {
  if (mode !== 'orb') return;
  const c = screen.getCursorScreenPoint();
  const b = win.getBounds();
  orbDrag = { dx: c.x - b.x, dy: c.y - b.y, startX: b.x, startY: b.y };
}
function orbDragMove() {
  if (!orbDrag) return;
  const c = screen.getCursorScreenPoint();
  win.setPosition(Math.round(c.x - orbDrag.dx), Math.round(c.y - orbDrag.dy));
}
function orbDragEnd() {
  if (!orbDrag) return 'none';
  const b = win.getBounds();
  const moved = Math.hypot(b.x - orbDrag.startX, b.y - orbDrag.startY);
  orbDrag = null;
  if (moved < 5) {
    setMode('expanded'); // a click, not a drag
    return 'click';
  }
  store.data.settings.orbPos = snapOrb(b);
  store.save();
  win.setBounds({ ...store.data.settings.orbPos, width: ORB_SIZE, height: ORB_SIZE }, true);
  return 'drag';
}

function toggle() {
  if (mode === 'expanded') setMode('orb');
  else setMode('expanded');
}

function createWindow() {
  // Start as the orb, unless setup (name + API key) still needs doing.
  // Decided without reading the keychain, so a slow or blocked keychain can never hide the window.
  mode = store.data.settings.name && hasStoredKey() ? 'orb' : 'expanded';
  const start = mode === 'orb' ? { ...orbPos(), width: ORB_SIZE, height: ORB_SIZE } : panelBoundsFromOrb();
  win = new BrowserWindow({
    ...start,
    acceptFirstMouse: true, // one click on the orb expands it, even when another app is focused
    frame: false,
    transparent: true,
    resizable: false,
    maximizable: false,
    fullscreenable: false,
    minimizable: false,
    skipTaskbar: true,
    hasShadow: false,
    alwaysOnTop: true,
    show: false,
    backgroundColor: '#00000000',
    title: 'JARVIS',
    webPreferences: {
      preload: path.join(__dirname, 'preload.js'),
      contextIsolation: true,
      sandbox: true,
      nodeIntegration: false,
      spellcheck: false,
    },
  });
  win.setAlwaysOnTop(true, 'floating');
  win.setVisibleOnAllWorkspaces(true, { visibleOnFullScreen: true });
  win.loadFile(path.join(__dirname, 'renderer', 'index.html'));
  win.once('ready-to-show', () => {
    if (mode === 'orb') win.showInactive(); else win.show();
    log(`window shown mode=${mode} bounds=${JSON.stringify(win.getBounds())} visible=${win.isVisible()}`);
    // Now that the window is up, load the key. If it can't be read, open the panel so CONFIG can fix it.
    setTimeout(() => {
      keyLoadAllowed = true;
      const ok = !!getApiKey();
      log(`api key readable=${ok}${keyUnreadable ? ' (saved but unreadable)' : ''}`);
      if (!ok && mode === 'orb') setMode('expanded');
      pushState();
      tick();
    }, 50);
  });
  win.webContents.setWindowOpenHandler(({ url }) => {
    if (/^https:\/\//.test(url)) shell.openExternal(url);
    return { action: 'deny' };
  });
  win.webContents.on('will-navigate', (e) => e.preventDefault());
}

function trayIcon() {
  // Draw a small ring (arc-reactor) as a macOS template image.
  const size = 32;
  const buf = Buffer.alloc(size * size * 4);
  const c = (size - 1) / 2;
  for (let y = 0; y < size; y++) {
    for (let x = 0; x < size; x++) {
      const r = Math.hypot(x - c, y - c);
      let a = 0;
      if (Math.abs(r - 12) < 1.6) a = 255;
      else if (r < 5) a = 255;
      const i = (y * size + x) * 4;
      buf[i] = 0; buf[i + 1] = 0; buf[i + 2] = 0; buf[i + 3] = a;
    }
  }
  const img = nativeImage.createFromBitmap(buf, { width: size, height: size, scaleFactor: 2 });
  img.setTemplateImage(true);
  return img;
}

function updateTrayMenu() {
  if (!tray) return;
  tray.setContextMenu(Menu.buildFromTemplate([
    { label: 'Expand JARVIS', accelerator: HOTKEY, enabled: mode !== 'expanded', click: () => setMode('expanded') },
    { label: 'Collapse to orb', enabled: mode !== 'orb', click: () => setMode('orb') },
    { label: 'Hide completely', enabled: mode !== 'hidden', click: () => setMode('hidden') },
    { type: 'separator' },
    { label: 'Reset position', click: () => { delete store.data.settings.orbPos; store.save(); setMode(mode === 'hidden' ? 'orb' : mode); } },
    { label: 'Open data folder', click: () => shell.openPath(store.dir) },
    ...(app.isPackaged ? [{
      label: 'Launch at login', type: 'checkbox', checked: !!store.data.settings.openAtLogin,
      click: (item) => { store.data.settings.openAtLogin = item.checked; store.save(); applyLoginItem(); pushState(); },
    }] : []),
    { type: 'separator' },
    { label: 'Quit JARVIS', click: () => app.quit() },
  ]));
}

// ---------- export ----------
function problemToMarkdown(p) {
  const sub = store.data.subjects.find((s) => s.id === p.subjectId);
  const a = lastAttempt(p);
  const L = 'ABCDEFGH';
  let md = `## #${String(p.number).padStart(3, '0')} · ${sub ? sub.code : '?'} · ${p.kind.toUpperCase()} · ${p.date}\n\n`;
  md += `**Topic:** ${p.topic}${p.source === 'practice' ? ' · Midterm practice' : ''}  \n**Source:** ${p.sourceRef || '-'}\n\n`;
  md += `${p.prompt}\n\n`;
  if (p.kind === 'mcq') md += p.choices.map((c, i) => `- **${L[i]}.** ${c}`).join('\n') + '\n\n';
  if (a) {
    const ans = p.kind === 'mcq' ? `${L[a.answer]}. ${p.choices[a.answer]}` : a.selfGraded ? '(self-graded)' : a.answer;
    md += `**Your answer:** ${ans}\n\n**Result:** ${a.verdict.toUpperCase()} · ${Math.round(a.score * 100)}%${a.hintsUsed ? ` (${a.hintsUsed} hint${a.hintsUsed > 1 ? 's' : ''})` : ''}\n\n`;
    if (a.feedback) md += `**Feedback:** ${a.feedback}\n\n`;
  } else {
    md += `**Result:** Not attempted\n\n`;
  }
  md += `**Hints:**\n\n${p.hints.map((h, i) => `${i + 1}. ${h}`).join('\n')}\n\n`;
  md += `### Solution\n\n${p.solution}\n\n**Final answer:** ${p.kind === 'mcq' ? `${L[p.correctChoice]}. ${p.choices[p.correctChoice]}` : p.finalAnswer}\n\n---\n\n`;
  return md;
}

async function exportProblems(ids, format) {
  const set = new Set(ids);
  const problems = store.data.problems.filter((p) => set.has(p.id)).sort((a, b) => a.date.localeCompare(b.date) || a.number - b.number);
  if (!problems.length) throw new Error('Nothing to export with the current filter.');
  const header = `# JARVIS Problem Log\n\nExported ${new Date().toLocaleString()} · ${problems.length} problem${problems.length > 1 ? 's' : ''}\n\n---\n\n`;
  const md = header + problems.map(problemToMarkdown).join('');
  const ext = format === 'pdf' ? 'pdf' : 'md';
  const { canceled, filePath } = await dialog.showSaveDialog(win, {
    defaultPath: path.join(app.getPath('documents'), `jarvis-log-${todayKey()}.${ext}`),
    filters: [{ name: ext.toUpperCase(), extensions: [ext] }],
  });
  if (canceled || !filePath) return null;
  if (format !== 'pdf') {
    fs.writeFileSync(filePath, md, 'utf8');
    return filePath;
  }
  const katex = require('katex');
  const { render } = require('./shared/md');
  const katexCss = path.join(path.dirname(require.resolve('katex')), 'katex.min.css');
  // Render each problem's markdown fragments with math to HTML.
  const body = render(md, katex);
  const html = `<!doctype html><html><head><meta charset="utf-8"><link rel="stylesheet" href="file://${katexCss}">
<style>body{font:11pt/1.5 -apple-system,Helvetica,Arial,sans-serif;color:#111;margin:0;padding:0 8px}
code,pre{font-family:Menlo,monospace;font-size:9.5pt;background:#f3f5f7}pre{padding:8px;white-space:pre-wrap}
hr{border:0;border-top:1px solid #ccc;margin:18px 0}.md-h strong{font-size:13pt}li{margin:2px 0}</style></head><body>${body}</body></html>`;
  const tmp = path.join(store.dir, 'export-tmp.html');
  fs.writeFileSync(tmp, html, 'utf8');
  const pdfWin = new BrowserWindow({ show: false, webPreferences: { sandbox: true, contextIsolation: true } });
  try {
    await pdfWin.loadFile(tmp);
    const data = await pdfWin.webContents.printToPDF({ pageSize: 'Letter', printBackground: false, margins: { top: 0.6, bottom: 0.6, left: 0.6, right: 0.6 } });
    fs.writeFileSync(filePath, data);
  } finally {
    pdfWin.destroy();
    try { fs.unlinkSync(tmp); } catch (_) {}
  }
  return filePath;
}

// ---------- IPC ----------
function handle(channel, fn) {
  ipcMain.handle(channel, async (_e, ...args) => {
    try {
      return { ok: true, data: await fn(...args) };
    } catch (err) {
      return { ok: false, error: err.message || String(err) };
    }
  });
}

function registerIpc() {
  handle('state:get', () => computeState());

  handle('settings:save', async ({ name, apiKey, model, monthlyBudget, openAtLogin }) => {
    const s = store.data.settings;
    if (typeof openAtLogin === 'boolean') {
      s.openAtLogin = openAtLogin;
      store.save();
      applyLoginItem();
      updateTrayMenu();
      pushState();
      return true;
    }
    if (monthlyBudget !== undefined) {
      const b = Number(monthlyBudget);
      if (!Number.isFinite(b) || b < 0) throw new Error('Budget must be a positive number (0 = no cap).');
      s.monthlyBudget = Math.round(b * 100) / 100;
    }
    if (typeof name === 'string') s.name = name.trim().slice(0, 40);
    if (model && MODELS[model]) s.model = model;
    if (typeof apiKey === 'string' && apiKey.trim()) setApiKey(apiKey.trim());
    store.save();
    pushState();
    errors.clear();
    tick();
    return true;
  });
  handle('settings:clearKey', () => { setApiKey(null); store.save(); pushState(); return true; });
  handle('settings:testKey', () => ai.testKey());

  handle('subject:add', ({ code, name }) => {
    code = String(code || '').trim().toUpperCase().slice(0, 14);
    if (!code) throw new Error('Subject code is required (e.g. PHYS 1B).');
    if (store.data.subjects.some((s) => s.code === code)) throw new Error(`${code} already exists.`);
    const sub = { id: store.id(), code, name: String(name || '').trim().slice(0, 60), createdAt: new Date().toISOString(), examDate: null, examFileIds: [] };
    store.data.subjects.push(sub);
    store.save(); pushState();
    return sub.id;
  });
  handle('subject:update', (id, patch) => {
    const sub = store.data.subjects.find((s) => s.id === id);
    if (!sub) throw new Error('Subject not found');
    if ('code' in patch) {
      const code = String(patch.code || '').trim().toUpperCase().slice(0, 14);
      if (!code) throw new Error('Subject code is required.');
      sub.code = code;
    }
    if ('name' in patch) sub.name = String(patch.name || '').trim().slice(0, 60);
    if ('examDate' in patch) sub.examDate = patch.examDate || null;
    if ('examFileIds' in patch) sub.examFileIds = Array.isArray(patch.examFileIds) ? patch.examFileIds : [];
    store.save(); pushState();
    return true;
  });
  handle('subject:delete', (id) => {
    for (const f of store.data.files.filter((f) => f.subjectId === id)) store.deleteNotes(f.id);
    store.data.files = store.data.files.filter((f) => f.subjectId !== id);
    store.data.problems = store.data.problems.filter((p) => p.subjectId !== id);
    store.data.practiceSets = store.data.practiceSets.filter((s) => s.subjectId !== id);
    store.data.subjects = store.data.subjects.filter((s) => s.id !== id);
    store.save(); pushState();
    return true;
  });

  handle('files:pick', async () => {
    const r = await dialog.showOpenDialog(win, {
      properties: ['openFile', 'multiSelections'],
      filters: [{ name: 'Lecture material', extensions: SUPPORTED.map((e) => e.slice(1)) }],
    });
    return r.canceled ? [] : r.filePaths;
  });
  handle('files:ingest', async (subjectId, paths) => {
    const sub = store.data.subjects.find((s) => s.id === subjectId);
    if (!sub) throw new Error('Pick a subject first.');
    const done = [];
    const failed = [];
    const warnings = [];
    for (const p of paths) {
      const name = path.basename(p);
      const key = `ingest:${name}`;
      setBusy(key, `Reading ${name}`);
      try {
        const { text, method, warning } = await ingestFile(p, { ai, nativeImage });
        if (!text || !text.trim()) throw new Error('No readable content found.');
        const existing = store.data.files.find((f) => f.subjectId === subjectId && f.name === name);
        const rec = existing || { id: store.id(), subjectId, name };
        // Re-uploading a file keeps its place in lecture order.
        Object.assign(rec, { ext: path.extname(p).toLowerCase(), uploadedAt: rec.uploadedAt || new Date().toISOString(), chars: text.length, method });
        store.writeNotes(rec.id, text);
        try { store.saveOriginal(rec.id, p); } catch (e) { log(`could not keep original of ${name}: ${e.message}`); }
        if (!existing) store.data.files.push(rec);
        store.save();
        done.push(name);
        if (warning) warnings.push(`${name}: ${warning}`);
        log(`ingested ${name} method=${method} chars=${text.length}`);
      } catch (e) {
        failed.push({ name, error: e.message });
      } finally {
        setBusy(key, null);
      }
    }
    for (const w of warnings) toast(w, 'warn');
    pushState();
    if (done.length) {
      errors.delete(subjectId);
      tick();
    }
    return { done, failed };
  });
  // Re-read a file from its stored original (e.g. after reading improvements). Notes uploaded before
  // originals were kept can't be re-scanned; the user re-drops those instead.
  handle('files:rescan', async (fileId) => {
    const rec = store.data.files.find((f) => f.id === fileId);
    if (!rec) throw new Error('File not found.');
    const src = store.originalPath(fileId);
    if (!src) throw new Error(`No stored copy of ${rec.name}. Drop the file onto JARVIS again to re-read it.`);
    const key = `ingest:${rec.name}`;
    setBusy(key, `Re-reading ${rec.name}`);
    try {
      // ingestFile names things after the path; use a temp copy with the real name for better transcription.
      const tmp = path.join(app.getPath('temp'), rec.name);
      fs.copyFileSync(src, tmp);
      try {
        const { text, method } = await ingestFile(tmp, { ai, nativeImage });
        store.writeNotes(rec.id, text);
        Object.assign(rec, { chars: text.length, method });
        store.save();
        log(`rescanned ${rec.name} method=${method} chars=${text.length}`);
      } finally {
        try { fs.unlinkSync(tmp); } catch (_) {}
      }
    } finally {
      setBusy(key, null);
    }
    return true;
  });
  handle('files:delete', (fileId) => {
    store.deleteNotes(fileId);
    store.data.files = store.data.files.filter((f) => f.id !== fileId);
    for (const s of store.data.subjects) s.examFileIds = (s.examFileIds || []).filter((id) => id !== fileId);
    store.save(); pushState();
    return true;
  });

  handle('daily:ensure', () => { tick(); return true; });
  // Replace today's unattempted problems for a subject with a fresh set (full price, immediate).
  handle('daily:replace', (subjectId) => {
    if (!getApiKey()) throw new Error('Add your API key in CONFIG first.');
    generateDaily(subjectId, { replace: true });
    return true;
  });
  // how: 'batch' (half price, usually minutes) or 'now' (full price, immediate)
  handle('daily:retry', async (subjectId, how) => {
    errors.delete(subjectId);
    if (how === 'now') generateDaily(subjectId);
    else { await queueDaily(todayKey(), [subjectId]); pushState(); }
    return true;
  });

  handle('problem:hint', (id) => {
    const p = store.data.problems.find((x) => x.id === id);
    if (!p) throw new Error('Problem not found');
    // The penalty is applied at submit time, so hints viewed after answering are free.
    p.hintsRevealed = Math.min(p.hints.length, (p.hintsRevealed || 0) + 1);
    store.save(); pushState();
    return p.hintsRevealed;
  });
  handle('problem:submit', async (id, answer) => {
    const p = store.data.problems.find((x) => x.id === id);
    if (!p) throw new Error('Problem not found');
    const hintsUsed = p.hintsRevealed || 0;
    let result;
    if (p.kind === 'mcq') {
      const idx = Number(answer);
      if (!(idx >= 0 && idx < p.choices.length)) throw new Error('Select an answer first.');
      const correct = idx === p.correctChoice;
      result = { answer: idx, verdict: correct ? 'correct' : 'incorrect', rawScore: correct ? 1 : 0, feedback: '', misconceptions: [] };
    } else {
      const text = String(answer || '').trim();
      if (!text) throw new Error('Write an answer first.');
      setBusy(`grade:${id}`, 'Analyzing your answer');
      try {
        const g = await ai.grade({ problem: p, answer: text, hintsUsed });
        result = { answer: text, verdict: g.verdict, rawScore: g.score, feedback: g.feedback, misconceptions: g.misconceptions };
      } finally {
        setBusy(`grade:${id}`, null);
      }
    }
    const score = Math.round(Math.max(0, result.rawScore * (1 - HINT_PENALTY * hintsUsed)) * 100) / 100;
    p.attempts.push({ at: new Date().toISOString(), ...result, score, hintsUsed });
    p.status = result.verdict;
    p.inRetry = false;
    store.save(); pushState();
    return true;
  });
  // FRQ self-grading after revealing the solution: free, no API call.
  handle('problem:selfGrade', (id, verdict) => {
    const p = store.data.problems.find((x) => x.id === id);
    if (!p) throw new Error('Problem not found');
    const RAW = { correct: 1, partial: 0.5, incorrect: 0 };
    if (!(verdict in RAW)) throw new Error('Pick solved, partly, or missed.');
    const hintsUsed = p.hintsRevealed || 0;
    const score = Math.round(Math.max(0, RAW[verdict] * (1 - HINT_PENALTY * hintsUsed)) * 100) / 100;
    p.attempts.push({ at: new Date().toISOString(), answer: '', selfGraded: true, verdict, rawScore: RAW[verdict], feedback: '', misconceptions: [], score, hintsUsed });
    p.status = verdict;
    p.inRetry = false;
    store.save(); pushState();
    return true;
  });
  handle('problem:retry', (id) => {
    const p = store.data.problems.find((x) => x.id === id);
    if (!p) throw new Error('Problem not found');
    p.inRetry = true;
    p.hintsRevealed = 0;
    store.save(); pushState();
    return true;
  });

  handle('practice:generate', async (subjectId, size) => {
    const sub = store.data.subjects.find((s) => s.id === subjectId);
    if (!sub) throw new Error('Subject not found');
    const n = [5, 10, 15].includes(size) ? size : 5;
    const sources = sourcesFor(subjectId, sub.examFileIds);
    if (!sources.length) throw new Error(`Upload notes for ${sub.code} first.`);
    const key = `practice:${subjectId}`;
    if (busy.has(key)) throw new Error('A practice set is already being generated.');
    setBusy(key, `Compiling ${n}-question exam simulation`);
    try {
      const mcq = Math.ceil(n / 2);
      const { problems, trimmed } = await ai.generate({
        subject: sub, sources, history: historyFor(subjectId), weakTopics: weakTopics(subjectId),
        mode: 'practice', mcq, frq: n - mcq, today: todayKey(), examDate: sub.examDate,
      });
      const setId = store.id();
      const saved = saveProblems(subjectId, problems, { source: 'practice', setId });
      store.data.practiceSets.push({ id: setId, subjectId, createdAt: new Date().toISOString(), size: saved.length, problemIds: saved.map((p) => p.id) });
      store.save();
      if (trimmed) toast('Covered material exceeds the context budget; older material was trimmed. Narrow the coverage for better focus.', 'warn');
      return setId;
    } finally {
      setBusy(key, null);
    }
  });
  handle('practice:delete', (setId) => {
    const set = store.data.practiceSets.find((s) => s.id === setId);
    if (!set) return true;
    const ids = new Set(set.problemIds);
    store.data.problems = store.data.problems.filter((p) => !ids.has(p.id));
    store.data.practiceSets = store.data.practiceSets.filter((s) => s.id !== setId);
    store.save(); pushState();
    return true;
  });

  handle('export', (ids, format) => exportProblems(ids, format));

  handle('win:mode', (m) => { setMode(m); return true; });
  handle('orb:dragStart', () => { orbDragStart(); return true; });
  ipcMain.on('orb:dragMove', () => orbDragMove());
  handle('orb:dragEnd', () => orbDragEnd());
  handle('open:external', (url) => { if (/^https:\/\//.test(url)) shell.openExternal(url); return true; });
  handle('open:data', () => shell.openPath(store.dir));
}

// ---------- lifecycle ----------
app.whenReady().then(() => {
  // JARVIS_DATA_DIR lets you point at a separate data folder (e.g. for testing).
  store = new Store(process.env.JARVIS_DATA_DIR || path.join(app.getPath('userData'), 'jarvis-data'));
  const modelId = () => (MODELS[store.data.settings.model] ? store.data.settings.model : DEFAULT_MODEL);
  ai = new AI(() => ({ apiKey: getApiKey(), model: modelId() }), meter);
  log(`start v${app.getVersion()} packaged=${app.isPackaged} openedAtLogin=${!!app.getLoginItemSettings().wasOpenedAtLogin}`);
  registerIpc();
  applyLoginItem();
  if (process.platform === 'darwin' && app.dock) app.dock.hide();
  createWindow();

  tray = new Tray(trayIcon());
  tray.setToolTip('JARVIS');
  updateTrayMenu();

  if (!globalShortcut.register(HOTKEY, toggle)) {
    win.webContents.once('did-finish-load', () => toast('Could not register Cmd+Shift+J (another app uses it). Use the menu-bar icon.', 'warn'));
  }

  lastDay = todayKey();
  win.webContents.once('did-finish-load', () => tick());

  // Dev aid: JARVIS_SNAPSHOT=/path/prefix captures each tab to PNG, then quits.
  if (process.env.JARVIS_SNAPSHOT) {
    win.webContents.once('did-finish-load', async () => {
      const prefix = process.env.JARVIS_SNAPSHOT;
      const wait = (ms) => new Promise((r) => setTimeout(r, ms));
      await wait(1200);
      fs.writeFileSync(`${prefix}-start-${mode}.png`, (await win.webContents.capturePage()).toPNG());
      setMode('expanded');
      await wait(400);
      for (const tab of ['hud', 'archive', 'exam', 'config']) {
        await win.webContents.executeJavaScript(`document.querySelector('[data-tab="${tab}"]').click(); ${process.env.JARVIS_SNAPSHOT_JS || ''}`);
        await wait(500);
        const img = await win.webContents.capturePage();
        fs.writeFileSync(`${prefix}-${tab}.png`, img.toPNG());
      }
      app.quit();
    });
  }
  setInterval(checkDayRollover, 60 * 1000);
  powerMonitor.on('resume', checkDayRollover);
});

app.on('second-instance', () => setMode('expanded'));
app.on('will-quit', () => globalShortcut.unregisterAll());
app.on('window-all-closed', () => app.quit());
