// Local JSON persistence for JARVIS. Everything lives in the app's userData folder.
const fs = require('fs');
const path = require('path');
const crypto = require('crypto');

const DEFAULT_DATA = () => ({
  version: 3,
  settings: {
    name: '',
    apiKeyEnc: null, // encrypted with Electron safeStorage (base64)
    apiKeyPlain: null, // only used if safeStorage is unavailable
    model: 'claude-sonnet-5-5',
    monthlyBudget: 4, // USD; 0 = no cap
    openAtLogin: true, // only applied when running as the packaged JARVIS.app
  },
  usage: {}, // 'YYYY-MM' -> {cost, calls, inputTokens, outputTokens}
  batches: [], // pending Message Batches: {id, forDate, submittedAt, items: [{customId, subjectId}]}
  subjects: [], // {id, code, name, createdAt, examDate, examFileIds: []}
  files: [], // {id, subjectId, name, ext, uploadedAt, chars, method}
  problems: [], // see ai.js / main.js for shape
  practiceSets: [], // {id, subjectId, createdAt, size, problemIds}
  counter: 0, // mission file numbering
});

class Store {
  constructor(dir) {
    this.dir = dir;
    this.notesDir = path.join(dir, 'notes');
    this.originalsDir = path.join(dir, 'originals'); // copies of uploads, so they can be re-scanned
    this.file = path.join(dir, 'data.json');
    fs.mkdirSync(this.notesDir, { recursive: true });
    fs.mkdirSync(this.originalsDir, { recursive: true });
    this.data = this._load();
  }

  _load() {
    try {
      const raw = JSON.parse(fs.readFileSync(this.file, 'utf8'));
      const base = DEFAULT_DATA();
      const data = { ...base, ...raw, settings: { ...base.settings, ...(raw.settings || {}) } };
      if ((raw.version || 1) < 3) {
        // v3: Sonnet with half-price batched daily sets and a $4/month cap.
        data.settings.model = base.settings.model;
        data.settings.monthlyBudget = base.settings.monthlyBudget;
        data.version = 3;
      }
      return data;
    } catch (e) {
      if (e.code !== 'ENOENT') {
        // Corrupt file: keep a backup rather than silently discarding it.
        try { fs.copyFileSync(this.file, this.file + '.corrupt-' + Date.now()); } catch (_) {}
      }
      return DEFAULT_DATA();
    }
  }

  save() {
    const tmp = this.file + '.tmp';
    fs.writeFileSync(tmp, JSON.stringify(this.data, null, 2));
    fs.renameSync(tmp, this.file);
  }

  id() {
    return crypto.randomUUID();
  }

  // ---- notes text (extracted from uploads) ----
  writeNotes(fileId, text) {
    fs.writeFileSync(path.join(this.notesDir, fileId + '.txt'), text, 'utf8');
  }
  readNotes(fileId) {
    try { return fs.readFileSync(path.join(this.notesDir, fileId + '.txt'), 'utf8'); } catch (_) { return ''; }
  }
  deleteNotes(fileId) {
    try { fs.unlinkSync(path.join(this.notesDir, fileId + '.txt')); } catch (_) {}
    for (const f of this.listOriginals(fileId)) {
      try { fs.unlinkSync(path.join(this.originalsDir, f)); } catch (_) {}
    }
  }

  // ---- original uploads ----
  listOriginals(fileId) {
    try { return fs.readdirSync(this.originalsDir).filter((f) => f.startsWith(fileId + '.')); } catch (_) { return []; }
  }
  saveOriginal(fileId, srcPath) {
    for (const f of this.listOriginals(fileId)) {
      try { fs.unlinkSync(path.join(this.originalsDir, f)); } catch (_) {}
    }
    const dest = path.join(this.originalsDir, fileId + path.extname(srcPath).toLowerCase());
    if (path.resolve(srcPath) !== path.resolve(dest)) fs.copyFileSync(srcPath, dest);
    return dest;
  }
  originalPath(fileId) {
    const f = this.listOriginals(fileId)[0];
    return f ? path.join(this.originalsDir, f) : null;
  }
}

module.exports = { Store };
