// End-to-end test in headless Chrome with a fake microphone.
// Prerequisite: the VoiceProxy server is running on http://localhost:5213.
// Run: node tests/voice-e2e.mjs
import { spawn } from 'node:child_process';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

const CHROME = process.env.CHROME_PATH || 'C:\\Program Files\\Google\\Chrome\\Application\\chrome.exe';
const BASE = process.env.VOICE_URL || 'http://localhost:5213';
const PORT = 9333;
const SHOTS = process.env.VOICE_SHOTS_DIR || tmpdir();
const profile = mkdtempSync(join(tmpdir(), 'voice-e2e-'));
const chrome = spawn(CHROME, [
  '--headless=new',
  `--remote-debugging-port=${PORT}`,
  `--user-data-dir=${profile}`,
  '--no-first-run', '--no-default-browser-check',
  '--use-fake-ui-for-media-stream',
  '--use-fake-device-for-media-stream',
  '--autoplay-policy=no-user-gesture-required',
  'about:blank',
], { stdio: 'ignore' });

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
let failures = 0;
function check(label, cond, extra = '') {
  console.log(`${cond ? 'PASS' : 'FAIL'}  ${label}${cond ? '' : '  ' + extra}`);
  if (!cond) failures++;
}

class Tab {
  constructor(ws) { this.ws = ws; this.id = 0; this.pending = new Map(); this.errors = []; }
  static async open(url) {
    const res = await fetch(`http://localhost:${PORT}/json/new?${encodeURIComponent(url)}`, { method: 'PUT' });
    const info = await res.json();
    const ws = new WebSocket(info.webSocketDebuggerUrl);
    await new Promise((res, rej) => { ws.onopen = res; ws.onerror = rej; });
    const tab = new Tab(ws);
    ws.onmessage = (ev) => {
      const msg = JSON.parse(ev.data);
      if (msg.id && tab.pending.has(msg.id)) { tab.pending.get(msg.id)(msg); tab.pending.delete(msg.id); }
      if (msg.method === 'Runtime.exceptionThrown') tab.errors.push('exception: ' + (msg.params.exceptionDetails.exception?.description || msg.params.exceptionDetails.text));
      if (msg.method === 'Runtime.consoleAPICalled' && msg.params.type === 'error') tab.errors.push('console.error: ' + msg.params.args.map(a => a.value ?? a.description).join(' '));
    };
    await tab.send('Runtime.enable');
    await tab.send('Page.enable');
    // Fixed desktop viewport so the whole layout (and the side panel) is on screen.
    await tab.send('Emulation.setDeviceMetricsOverride', { width: 1440, height: 900, deviceScaleFactor: 1, mobile: false });
    return tab;
  }
  send(method, params = {}) {
    const id = ++this.id;
    this.ws.send(JSON.stringify({ id, method, params }));
    return new Promise((res) => this.pending.set(id, res));
  }
  async eval(expr) {
    const r = await this.send('Runtime.evaluate', { expression: expr, returnByValue: true, awaitPromise: true });
    if (r.result?.exceptionDetails) throw new Error('eval failed: ' + JSON.stringify(r.result.exceptionDetails));
    return r.result?.result?.value;
  }
  async key(type, code, key, text) {
    await this.send('Input.dispatchKeyEvent', { type, code, key, text, windowsVirtualKeyCode: key.toUpperCase().charCodeAt(0) });
  }
  async tap(code, key, text) {
    await this.key('keyDown', code, key, text);
    await this.key('keyUp', code, key, text);
  }
  async front() { await this.send('Page.bringToFront'); await sleep(150); }
  async waitFor(expr, timeout = 8000) {
    const t0 = Date.now();
    while (Date.now() - t0 < timeout) {
      try {
        if (await this.eval(expr)) return true;
      } catch {
        // the page may still be navigating / loading its DOM
      }
      await sleep(100);
    }
    return false;
  }
  async shot(file) {
    const r = await this.send('Page.captureScreenshot', { format: 'png' });
    writeFileSync(join(SHOTS, file), Buffer.from(r.result.data, 'base64'));
  }
}

const listText = (tab) => tab.eval(`document.getElementById('playerList').innerText.replace(/\\n/g, ' | ')`);
const aliceSpeaking = (tab) => `[...document.querySelectorAll('#playerList .player')].some(li => li.textContent.includes('Алиса') && li.classList.contains('speaking'))`;

async function main() {
  for (let i = 0; i < 60; i++) {
    try { if ((await fetch(`http://localhost:${PORT}/json/version`)).ok) break; } catch {}
    await sleep(200);
  }

  // ---------- A joins alone: the page asks for the mic and starts capturing right away
  const a = await Tab.open(`${BASE}/?name=` + encodeURIComponent('Алиса'));
  check('A: connected', await a.waitFor(`document.getElementById('connBadge').textContent === 'на связи'`));
  check('A: mic active after granting permission', await a.waitFor(`document.getElementById('micBadge').textContent === 'активен'`), await a.eval(`document.getElementById('micBadge').textContent + ' | ' + document.getElementById('micStatus').textContent`));
  check('A: microphone continuously captured (meter > 0)', await a.waitFor(`parseInt(document.getElementById('micMeter').style.width) > 0`, 5000), await a.eval(`document.getElementById('micMeter').style.width`));
  check('A: PTT button enabled', await a.eval(`!document.getElementById('pttBtn').disabled`));
  check('A: PTT off by default', await a.eval(`document.getElementById('pttBadge').textContent === 'выключена'`));

  // ---------- B joins; A becomes a background tab while B is in front
  const b = await Tab.open(`${BASE}/?name=` + encodeURIComponent('Боб'));
  await b.waitFor(`document.getElementById('connBadge').textContent === 'на связи'`);
  check('B: mic active', await b.waitFor(`document.getElementById('micBadge').textContent === 'активен'`));
  check('B: sees both players', await b.waitFor(`document.querySelectorAll('#playerList .player').length === 2`));

  // Bob walks toward Alice with WASD until the list shows her in range.
  await b.front();
  const readDist = async () => {
    const txt = await b.eval(`(() => { const li = [...document.querySelectorAll('#playerList .player')].find(x => x.textContent.includes('Алиса')); return li ? li.textContent : ''; })()`);
    const m = txt.match(/([0-9.]+)\s*м/);
    return m ? Number(m[1]) : NaN;
  };
  for (let step = 0; step < 14; step++) {
    const d0 = await readDist();
    if (!(d0 > 2.2)) break;
    let moved = false;
    for (const [code, key, backCode, backKey] of [['KeyD', 'd', 'KeyA', 'a'], ['KeyA', 'a', 'KeyD', 'd'], ['KeyS', 's', 'KeyW', 'w'], ['KeyW', 'w', 'KeyS', 's']]) {
      await b.key('keyDown', code, key, key);
      await sleep(200);
      await b.key('keyUp', code, key);
      await sleep(140);
      const d1 = await readDist();
      if (d1 < d0 - 0.1) { moved = true; break; }
      await b.key('keyDown', backCode, backKey, backKey);
      await sleep(240);
      await b.key('keyUp', backCode, backKey);
      await sleep(140);
    }
    if (!moved) break;
  }
  const dClose = await readDist();
  check('B: walked up to Alice with WASD (dist <= 5 tiles)', dClose <= 5, `dist=${dClose} | ${await listText(b)}`);
  check('B: Alice in audible range', await b.waitFor(`document.getElementById('heardBadge').textContent === 'слышно: 1'`, 2000), await b.eval(`document.getElementById('heardBadge').textContent`) + ' | ' + await listText(b));

  // ---------- A is a background tab: hold V there, B (front tab) must hear her
  await a.key('keyDown', 'KeyV', 'v', 'v');
  await sleep(300);
  const bgHeard = await b.waitFor(aliceSpeaking(b), 3000);
  check('A transmits from a background tab; B hears A speaking', bgHeard, await listText(b));
  await a.key('keyUp', 'KeyV', 'v');
  await sleep(900);
  check('B: A stops being marked speaking after V is released', await b.waitFor(`[...document.querySelectorAll('#playerList .player')].some(li => li.textContent.includes('Алиса') && !li.classList.contains('speaking'))`, 3000), await listText(b));

  // ---------- A in front: keyboard PTT and mode switching
  await a.front();
  check('A: sees 1 audible neighbor', await a.waitFor(`document.getElementById('heardBadge').textContent === 'слышно: 1'`, 2000), await a.eval(`document.getElementById('heardBadge').textContent`));
  await a.key('keyDown', 'KeyV', 'v', 'v');
  await sleep(250);
  check('A: PTT live while V held', await a.eval(`document.getElementById('pttBadge').textContent === 'в эфире' && document.getElementById('pttBtn').classList.contains('active') && document.getElementById('micMeter').classList.contains('live')`));
  await a.tap('Digit1', '1', '1');
  await sleep(200);
  check('A: key 1 selects "Тихо" mode', await a.eval(`document.querySelector('.mode.active')?.dataset.mode === '0'`));
  check('A: PTT stays live after changing mode', await a.eval(`document.getElementById('pttBadge').textContent === 'в эфире'`));
  await a.tap('Digit3', '3', '3');
  await sleep(200);
  check('A: key 3 selects "Громко" mode', await a.eval(`document.querySelector('.mode.active')?.dataset.mode === '2'`));
  await a.tap('Digit2', '2', '2');
  await sleep(200);
  check('A: key 2 selects "Средне" mode', await a.eval(`document.querySelector('.mode.active')?.dataset.mode === '1'`));
  check('A: clicking a mode button switches mode', await a.eval(`(document.querySelector('.mode[data-mode="0"]').click(), document.querySelector('.mode.active')?.dataset.mode === '0')`));
  await a.eval(`document.querySelector('.mode[data-mode="1"]').click()`);
  await a.key('keyUp', 'KeyV', 'v');
  await sleep(300);
  check('A: PTT off after releasing V', await a.eval(`document.getElementById('pttBadge').textContent === 'выключена'`));

  // ---------- real mouse press on the "Говорить" button
  const box = await a.eval(`(() => { const r = document.getElementById('pttBtn').getBoundingClientRect(); return { x: r.x + r.width / 2, y: r.y + r.height / 2 }; })()`);
  await a.send('Input.dispatchMouseEvent', { type: 'mousePressed', x: box.x, y: box.y, button: 'left', clickCount: 1 });
  await sleep(250);
  check('A: PTT live while mouse button is held', await a.eval(`document.getElementById('pttBadge').textContent === 'в эфире'`));
  check('B: hears A while mouse PTT is held', await b.waitFor(`document.getElementById('heardBadge').textContent === 'слышно: 1' && true`, 1000));
  await a.send('Input.dispatchMouseEvent', { type: 'mouseReleased', x: box.x, y: box.y, button: 'left', clickCount: 1 });
  await sleep(300);
  check('A: PTT off on mouse release', await a.eval(`document.getElementById('pttBadge').textContent === 'выключена'`));
  await sleep(700);

  // ---------- losing focus releases PTT
  await a.key('keyDown', 'KeyV', 'v', 'v');
  await sleep(150);
  await a.eval(`window.dispatchEvent(new Event('blur'))`);
  await sleep(150);
  check('A: PTT released on window blur', await a.eval(`document.getElementById('pttBadge').textContent === 'выключена'`));
  await a.key('keyUp', 'KeyV', 'v');

  // ---------- B talks to A (A receives from a background tab)
  await b.front();
  await b.key('keyDown', 'KeyV', 'v', 'v');
  await sleep(250);
  const h1 = await (await fetch(`${BASE}/healthz`)).json();
  check('server: one transmitting session while B holds PTT', h1.transmitting === 1 && h1.sessions === 2, JSON.stringify(h1));
  await b.key('keyUp', 'KeyV', 'v');
  await sleep(300);
  const h2 = await (await fetch(`${BASE}/healthz`)).json();
  check('server: no transmitting sessions after release', h2.transmitting === 0, JSON.stringify(h2));

  // ---------- B mutes A
  const muted = await b.eval(`(() => { const btn = [...document.querySelectorAll('#playerList .player')].find(li => li.textContent.includes('Алиса'))?.querySelector('.mute-btn'); btn?.click(); return !!btn; })()`);
  await sleep(250);
  check('B: mute button mutes Alice', muted && await b.eval(`!!document.querySelector('#playerList .mute-btn.muted')`));

  // ---------- listener mode (no microphone)
  const c = await Tab.open(`${BASE}/?name=` + encodeURIComponent('Наблюдатель') + '&listen=1');
  check('C (listener): connected, no mic, PTT disabled', await c.waitFor(`document.getElementById('connBadge').textContent === 'на связи' && document.getElementById('micBadge').textContent === 'слушатель' && document.getElementById('pttBtn').disabled`));
  await c.shot('voice-ui-listener.png');

  // ---------- screenshots
  await a.front();
  await sleep(500);
  await a.shot('voice-ui-a.png');
  await b.front();
  await sleep(400);
  await b.shot('voice-ui-b.png');

  check('A: no JS errors', a.errors.length === 0, a.errors.join(' ; '));
  check('B: no JS errors', b.errors.length === 0, b.errors.join(' ; '));
  check('C: no JS errors', c.errors.length === 0, c.errors.join(' ; '));

  console.log(failures === 0 ? '\nALL PASSED' : `\n${failures} FAILED`);
}

main().catch((e) => { console.error(e); failures++; }).finally(async () => {
  try { chrome.kill(); } catch {}
  await sleep(400);
  try { rmSync(profile, { recursive: true, force: true }); } catch {}
  process.exit(failures === 0 ? 0 : 1);
});
