// Renders build/icon.png (1024x1024) — the arc-reactor app icon. Run: npx electron scripts/make-icon.js
const { app, BrowserWindow } = require('electron');
const fs = require('fs');
const path = require('path');

const html = `<!doctype html><html><body style="margin:0;background:transparent">
<div style="position:absolute;left:100px;top:100px;width:824px;height:824px;border-radius:185px;
  background:radial-gradient(circle at 50% 42%,#123247 0%,#08141d 62%,#050c12 100%);
  box-shadow:inset 0 0 0 6px rgba(111,216,245,.35), inset 0 0 90px rgba(111,216,245,.18);overflow:hidden">
  <div style="position:absolute;inset:0;background:
    linear-gradient(rgba(111,216,245,.05) 2px,transparent 2px) 0 0/48px 48px,
    linear-gradient(90deg,rgba(111,216,245,.05) 2px,transparent 2px) 0 0/48px 48px"></div>
  <svg viewBox="0 0 824 824" width="824" height="824" style="position:absolute;inset:0">
    <defs>
      <radialGradient id="core"><stop offset="0" stop-color="#fff"/><stop offset=".35" stop-color="#d4f6ff"/><stop offset=".7" stop-color="#6fd8f5"/><stop offset="1" stop-color="#6fd8f5" stop-opacity="0"/></radialGradient>
      <filter id="glow" x="-50%" y="-50%" width="200%" height="200%"><feGaussianBlur stdDeviation="9" result="b"/><feMerge><feMergeNode in="b"/><feMergeNode in="SourceGraphic"/></feMerge></filter>
    </defs>
    <g filter="url(#glow)" fill="none" stroke="#6fd8f5" stroke-linecap="round">
      <path d="M412 132 A280 280 0 0 1 692 412" stroke-width="30"/>
      <path d="M692 412 A280 280 0 0 1 560 650" stroke-width="30"/>
      <path d="M250 640 A280 280 0 0 1 132 412" stroke-width="30" stroke-opacity=".6"/>
      <circle cx="412" cy="412" r="185" stroke-width="14" stroke-dasharray="34 22" stroke-opacity=".7"/>
    </g>
    <circle cx="412" cy="412" r="120" fill="url(#core)"/>
    <circle cx="412" cy="412" r="58" fill="#fff" filter="url(#glow)"/>
  </svg>
</div></body></html>`;

app.whenReady().then(async () => {
  const win = new BrowserWindow({ width: 1024, height: 1024, show: false, transparent: true, frame: false, useContentSize: true, webPreferences: { offscreen: true } });
  win.webContents.setZoomFactor(1);
  await win.loadURL('data:text/html;charset=utf-8,' + encodeURIComponent(html));
  await new Promise((r) => setTimeout(r, 400));
  const img = await win.webContents.capturePage();
  const out = path.join(__dirname, '..', 'build', 'icon.png');
  fs.writeFileSync(out, img.resize({ width: 1024, height: 1024, quality: 'best' }).toPNG());
  console.log('wrote', out, img.getSize());
  app.quit();
});
