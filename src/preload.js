// Safe bridge between the widget UI and the main process.
const { contextBridge, ipcRenderer, webUtils } = require('electron');

async function call(channel, ...args) {
  const r = await ipcRenderer.invoke(channel, ...args);
  if (!r.ok) throw new Error(r.error);
  return r.data;
}

contextBridge.exposeInMainWorld('jarvis', {
  getState: () => call('state:get'),
  saveSettings: (s) => call('settings:save', s),
  clearKey: () => call('settings:clearKey'),
  testKey: () => call('settings:testKey'),

  addSubject: (s) => call('subject:add', s),
  updateSubject: (id, patch) => call('subject:update', id, patch),
  deleteSubject: (id) => call('subject:delete', id),

  pickFiles: () => call('files:pick'),
  ingestFiles: (subjectId, paths) => call('files:ingest', subjectId, paths),
  deleteFile: (id) => call('files:delete', id),
  rescanFile: (id) => call('files:rescan', id),
  replaceDaily: (subjectId) => call('daily:replace', subjectId),
  pathForFile: (file) => webUtils.getPathForFile(file),

  ensureDaily: () => call('daily:ensure'),
  retryDaily: (subjectId, how) => call('daily:retry', subjectId, how),

  hint: (id) => call('problem:hint', id),
  submit: (id, answer) => call('problem:submit', id, answer),
  retry: (id) => call('problem:retry', id),
  selfGrade: (id, verdict) => call('problem:selfGrade', id, verdict),

  generatePractice: (subjectId, size) => call('practice:generate', subjectId, size),
  deletePractice: (setId) => call('practice:delete', setId),

  exportProblems: (ids, format) => call('export', ids, format),

  setMode: (m) => call('win:mode', m),
  orbDragStart: () => call('orb:dragStart'),
  orbDragMove: () => ipcRenderer.send('orb:dragMove'),
  orbDragEnd: () => call('orb:dragEnd'),
  openExternal: (url) => call('open:external', url),
  openData: () => call('open:data'),

  onState: (fn) => ipcRenderer.on('state', (_e, s) => fn(s)),
  onMode: (fn) => ipcRenderer.on('mode', (_e, m) => fn(m)),
  onToast: (fn) => ipcRenderer.on('toast', (_e, t) => fn(t)),
});
