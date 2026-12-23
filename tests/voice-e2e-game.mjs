// End-to-end test of game sessions (token link + server-authoritative state) in headless Chrome.
// Prerequisite: VoiceProxy with Voice:ApiKey set (default "dev-secret") is running; ideally a clean
// instance on a dedicated port, e.g. VOICE_URL=http://localhost:5214.
// Run: node tests/voice-e2e-game.mjs
import { spawn } from 'node:child_process';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

const CHROME = process.env.CHROME_PATH || 'C:\\Program Files\\Google\\Chrome\\Application\\chrome.exe';
const BASE = process.env.VOICE_URL || 'http://localhost:5213';
const API_KEY = process.env.VOICE_API_KEY || 'dev-secret';
const SHOTS = process.env.VOICE_SHOTS_DIR || tmpdir();
const PORT = 9335;
const RUN = Date.now().toString(36);
const ID_A = `gameA-${RUN}`;
const ID_B = `gameB-${RUN}`;
const ZONE = `ship:test-${RUN}`;

const profile = mkdtempSync(join(tmpdir(), 'voice-e2e-game-'));
const chrome = spawn(CHROME, [
  '--headless=new', `--remote-debugging-port=${PORT}`, `--user-data-dir=${profile}`,
  '--no-first-run', '--no-default-browser-check',
  '--use-fake-ui-for-media-stream', '--use-fake-device-for-media-stream',
  '--autoplay-policy=no-user-gesture-required', 'about:blank',
], { stdio: 'ignore' });

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
let failures = 0;
function check(label, cond, extra = '') {
  console.log(`${cond ? 'PASS' : 'FAIL'}  ${label}${cond ? '' : '  ' + extra}`);
  if (!cond) failures++;
}

async function api(method, path, body) {
  const res = await fetch(`${BASE}${path}`, {
    method,
    headers: { 'Content-Type': 'application/json', 'X-Api-Key': API_KEY },
    body: body === undefined ? undefined : JSON.stringify(body),
  });
  let json = null;
  try { json = await res.json(); } catch { /* no body */ }
  return { status: res.status, json };
}
const setState = (id, body) => api('POST', `/api/v1/voice/sessions/${id}/state`, body);
const getSession = async (id) => (await api('GET', `/api/v1/voice/sessions/${id}`)).json;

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
  async tap(code, key, text) { await this.key('keyDown', code, key, text); await this.key('keyUp', code, key, text); }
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

const listText = (tab) => tab.eval(`[...document.querySelectorAll('#playerList .player')].map(li => li.textContent.trim()).join(' | ')`);
const speaking = (tab, name) => `[...document.querySelectorAll('#playerList .player')].some(li => li.textContent.includes('${name}') && li.classList.contains('speaking'))`;
const playerCount = (tab) => tab.eval(`document.querySelectorAll('#playerList .player').length`);

async function main() {
  for (let i = 0; i < 60; i++) {
    try { if ((await fetch(`http://localhost:${PORT}/json/version`)).ok) break; } catch { /* retry */ }
    await sleep(200);
  }

  // ---------- game server creates two sessions
  const a = await api('POST', '/api/v1/voice/sessions', { sessionId: ID_A, name: 'Капитан', zone: ZONE, x: 100, y: 100 });
  const b = await api('POST', '/api/v1/voice/sessions', { sessionId: ID_B, name: 'Инженер', zone: ZONE, x: 102, y: 100 });
  check('API created two game sessions with voice links', a.status === 200 && b.status === 200 && a.json.voiceUrl.includes('?token='), JSON.stringify(a.json));

  // ---------- page A opened from the game link
  const tabA = await Tab.open(a.json.voiceUrl);
  check('A: page connects by token', await tabA.waitFor(`document.getElementById('connBadge').textContent === 'на связи'`));
  check('A: mic active, PTT on the page is status-only', await tabA.waitFor(`document.getElementById('micBadge').textContent === 'активен' && document.getElementById('pttBtn').disabled && document.getElementById('pttBtn').querySelector('small').textContent.includes('Говорить')`), await tabA.eval(`document.getElementById('micBadge').textContent + ' | ' + document.getElementById('pttBtn').innerText.replace(/\\n/g, ' ')`));
  check('A: page volume slider is read-only in game mode', await tabA.eval(`document.getElementById('volume').disabled && document.getElementById('volumeLabel').textContent.includes('настройках игры')`), await tabA.eval(`document.getElementById('volume').disabled + ' | ' + document.getElementById('volumeLabel').textContent`));
  check('A: title uses the character name from the server', await tabA.eval(`document.title.includes('Капитан')`), await tabA.eval(`document.title`));
  check('A: game-mode help text points to the in-game settings (no WASD)', await tabA.eval(`document.querySelector('.stage-help').textContent.includes('Options → Voice') && document.querySelector('.stage-help').textContent.includes('Говорить') && !document.querySelector('.stage-help').textContent.includes('WASD')`), await tabA.eval(`document.querySelector('.stage-help').textContent`));
  check('A: sees itself in the player list', await tabA.waitFor(`document.getElementById('playerList').textContent.includes('Капитан')`));

  // ---------- page B opens too
  const tabB = await Tab.open(b.json.voiceUrl);
  await tabB.waitFor(`document.getElementById('connBadge').textContent === 'на связи'`);
  check('B: mic active', await tabB.waitFor(`document.getElementById('micBadge').textContent === 'активен'`));
  await tabA.front();
  check('A: list shows both players in the zone', await tabA.waitFor(`document.querySelectorAll('#playerList .player').length === 2`), String(await playerCount(tabA)));
  await tabB.front();
  check('B: sees "Капитан" at 2.0 m', await tabB.waitFor(`document.getElementById('playerList').textContent.includes('Капитан') && document.getElementById('playerList').textContent.includes('2.0 м')`), await listText(tabB));

  // ---------- WASD must not move the character in game mode
  await tabB.front();
  await tabB.key('keyDown', 'KeyD', 'd', 'd');
  await sleep(500);
  await tabB.key('keyUp', 'KeyD', 'd');
  await sleep(150);
  const bPos = await getSession(ID_B);
  check('B: WASD does not move the character (position is server-owned)', bPos.x === 102 && bPos.y === 100, JSON.stringify({ x: bPos.x, y: bPos.y }));

  // ---------- server moves a player -> pages update
  await tabB.front();
  await setState(ID_A, { x: 106, y: 100 });
  check('B: distance updates when the server moves A (4.0 m)', await tabB.waitFor(`document.getElementById('playerList').textContent.includes('4.0 м')`, 3000), await listText(tabB));

  // ---------- per-player hearing ranges and volume from the game settings (server state)
  await setState(ID_A, { ranges: [2, 6, 18], volume: 0.5 });
  check('A: mode buttons show the hearing ranges from the game settings', await tabA.waitFor(`document.querySelector('.mode[data-mode="0"] small').textContent.includes('2') && document.querySelector('.mode[data-mode="1"] small').textContent.includes('6') && document.querySelector('.mode[data-mode="2"] small').textContent.includes('18')`), await tabA.eval(`[...document.querySelectorAll('.mode small')].map(e => e.textContent).join(',')`));
  check('A: page volume slider mirrors the in-game volume', await tabA.waitFor(`document.getElementById('volume').value === '50' && document.getElementById('volume').disabled`), await tabA.eval(`document.getElementById('volume').value + ' | ' + document.getElementById('volume').disabled`));
  await setState(ID_A, { ranges: [3, 10, 16], volume: 1 });
  check('A: ranges and volume return to defaults', await tabA.waitFor(`document.getElementById('volume').value === '100' && document.querySelector('.mode[data-mode="1"] small').textContent.includes('10')`), await tabA.eval(`document.getElementById('volume').value + ' | ' + [...document.querySelectorAll('.mode small')].map(e => e.textContent).join(',')`));

  // ---------- server-driven PTT: B hears A while A holds the mic
  await tabA.front();
  await setState(ID_A, { ptt: true });
  check('A: PTT badge goes live from server state', await tabA.waitFor(`document.getElementById('pttBadge').textContent === 'в эфире' && document.getElementById('pttBtn').classList.contains('active')`), await tabA.eval(`document.getElementById('pttBadge').textContent`));
  check('A: PTT button stays status-only while the server holds PTT', await tabA.eval(`document.getElementById('pttBtn').disabled && document.getElementById('pttBtn').querySelector('strong').textContent === 'В эфире'`), await tabA.eval(`document.getElementById('pttBtn').disabled + ' | ' + document.getElementById('pttBtn').innerText.replace(/\\n/g, ' ')`));
  await tabB.front();
  check('B: hears A speaking while server holds PTT (A tab is in background)', await tabB.waitFor(speaking(tabB, 'Капитан'), 3500), await listText(tabB));
  check('A: background tab does not cancel server-driven PTT (no stray ptt messages)', (await getSession(ID_A)).transmitting === true);
  await setState(ID_A, { ptt: false });
  check('B: A stops speaking when the server closes PTT', await tabB.waitFor(`!(${speaking(tabB, 'Капитан')})`, 3000), await listText(tabB));
  await tabA.front();
  check('A: PTT badge goes off from server state', await tabA.waitFor(`document.getElementById('pttBadge').textContent === 'тишина'`));

  // ---------- page PTT (V) is ignored in game mode: PTT is controlled only by the game server
  await tabA.key('keyDown', 'KeyV', 'v', 'v');
  await sleep(350);
  check('A: holding V on the page does not set transmitting in game mode', (await getSession(ID_A)).transmitting === false && (await tabA.eval(`!document.getElementById('pttBtn').classList.contains('active')`)));
  await tabA.key('keyUp', 'KeyV', 'v');
  await sleep(150);
  check('A: V release keeps transmitting off', (await getSession(ID_A)).transmitting === false);

  // ---------- mode switching from the server and from the page
  await setState(ID_A, { mode: 0 });
  check('A: mode button follows server mode (Тихо)', await tabA.waitFor(`document.querySelector('.mode.active')?.dataset.mode === '0'`));
  await tabB.front();
  check('B: sees A in "Тихо" mode', await tabB.waitFor(`document.getElementById('playerList').textContent.includes('Тихо')`), await listText(tabB));

  // ---------- distance / mode gating with server coordinates
  await setState(ID_B, { x: 104, y: 100 }); // dist 2 from A (106)
  await setState(ID_A, { ptt: true, mode: 0 }); // whisper 3, dist 2
  check('B: whisper at 2 m is audible', await tabB.waitFor(`document.getElementById('heardBadge').textContent === 'слышно: 1' && ${speaking(tabB, 'Капитан')}`, 3500), await listText(tabB));
  await setState(ID_B, { x: 130, y: 100 }); // dist 24
  check('B: at 24 m nobody is audible', await tabB.waitFor(`document.getElementById('heardBadge').textContent === 'слышно: 0'`, 2500), await tabB.eval(`document.getElementById('heardBadge').textContent + ' | ' + (${listTextExpr(tabB)})`));
  await setState(ID_A, { mode: 2 }); // shout 16, still 24 m
  await sleep(700);
  check('B: shout at 24 m is not audible', (await tabB.eval(`document.getElementById('heardBadge').textContent`)) === 'слышно: 0');
  await setState(ID_B, { x: 118, y: 100 }); // dist 12
  check('B: shout at 12 m is audible', await tabB.waitFor(`document.getElementById('heardBadge').textContent === 'слышно: 1'`, 2500), await tabB.eval(`document.getElementById('heardBadge').textContent`));
  await setState(ID_A, { mode: 1 }); // normal 10, 12 m
  check('B: normal at 12 m is not audible', await tabB.waitFor(`document.getElementById('heardBadge').textContent === 'слышно: 0'`, 2500), await tabB.eval(`document.getElementById('heardBadge').textContent`));
  await setState(ID_A, { mode: 2 });
  check('B: back to shout at 12 m is audible', await tabB.waitFor(`document.getElementById('heardBadge').textContent === 'слышно: 1'`, 2500));
  await setState(ID_A, { ptt: false });

  // ---------- custom hearing radius from the game settings changes who is audible
  await setState(ID_A, { x: 100, y: 100, mode: 1, ranges: [3, 5, 12] });
  await setState(ID_B, { x: 107, y: 100 }); // 7 m from A
  await sleep(250);
  await setState(ID_A, { ptt: true });
  check('B: normal radius 5 at 7 m is out of range', await tabB.waitFor(`document.getElementById('heardBadge').textContent === 'слышно: 0'`, 2500), await tabB.eval(`document.getElementById('heardBadge').textContent + ' | ' + (${listTextExpr(tabB)})`));
  await setState(ID_A, { ranges: [3, 10, 12] });
  check('B: normal radius 10 at 7 m is heard (frames + list)', await tabB.waitFor(`document.getElementById('heardBadge').textContent === 'слышно: 1' && ${speaking(tabB, 'Капитан')}`, 3500), await tabB.eval(`document.getElementById('heardBadge').textContent + ' | ' + (${listTextExpr(tabB)})`));
  await setState(ID_A, { ptt: false, ranges: [3, 10, 16] });
  await sleep(150);

  // ---------- server mute (canSpeak=false) disables PTT on the page
  await tabA.front();
  await setState(ID_A, { canSpeak: false, ptt: true });
  check('A: server mute disables the PTT button and shows "только приём"', await tabA.waitFor(`document.getElementById('pttBtn').disabled && document.getElementById('pttBadge').textContent === 'только приём' && !document.getElementById('pttBtn').classList.contains('active')`), await tabA.eval(`document.getElementById('pttBadge').textContent + ' | disabled=' + document.getElementById('pttBtn').disabled`));
  await tabA.key('keyDown', 'KeyV', 'v', 'v');
  await sleep(250);
  check('A: V does nothing while muted', (await getSession(ID_A)).transmitting === false);
  await tabA.key('keyUp', 'KeyV', 'v');
  await setState(ID_A, { canSpeak: true });
  check('A: unmute restores the status-only label (button stays disabled in game mode)', await tabA.waitFor(`document.getElementById('pttBtn').disabled && document.getElementById('pttBadge').textContent === 'тишина' && document.getElementById('pttBtn').querySelector('strong').textContent === 'Говорить'`), await tabA.eval(`document.getElementById('pttBtn').disabled + ' | ' + document.getElementById('pttBtn').innerText.replace(/\\n/g, ' ')`));

  // ---------- kick: page reports the link is no longer valid and stops reconnecting
  const del = await api('DELETE', `/api/v1/voice/sessions/${ID_A}`);
  check('kick A -> 204', del.status === 204);
  check('A: page shows "ссылка недействительна" after kick', await tabA.waitFor(`document.getElementById('connBadge').textContent === 'ссылка недействительна'`, 3000), await tabA.eval(`document.getElementById('connBadge').textContent`));
  await sleep(2200);
  check('A: page does not reconnect after kick', (await api('GET', `/api/v1/voice/sessions/${ID_A}`)).status === 404 && (await tabA.eval(`document.getElementById('connBadge').textContent`)) === 'ссылка недействительна');
  await tabB.front();
  check('B: kicked player disappears from the list', await tabB.waitFor(`document.querySelectorAll('#playerList .player').length === 1`, 3000), await listText(tabB));

  // ---------- invalid link page
  const tabC = await Tab.open(`${BASE}/?token=definitely-not-valid-${RUN}`);
  check('C: invalid token shows "ссылка устарела"', await tabC.waitFor(`document.getElementById('connBadge').textContent === 'ссылка устарела'`, 4000), await tabC.eval(`document.getElementById('connBadge').textContent`));
  await sleep(1900);
  check('C: invalid token page does not keep reconnecting', (await tabC.eval(`document.getElementById('connBadge').textContent`)) === 'ссылка устарела');

  // ---------- re-create A, reconnect, take a screenshot of the game view
  const a2 = await api('POST', '/api/v1/voice/sessions', { sessionId: ID_A, name: 'Капитан', zone: ZONE, x: 104, y: 100 });
  const tabA2 = await Tab.open(a2.json.voiceUrl);
  check('A2: reconnects with a fresh link from the game server', await tabA2.waitFor(`document.getElementById('connBadge').textContent === 'на связи' && document.getElementById('micBadge').textContent === 'активен'`));
  await setState(ID_A, { ptt: true, mode: 2 });
  await tabB.front();
  await tabB.waitFor(`document.getElementById('heardBadge').textContent === 'слышно: 1' && ${speaking(tabB, 'Капитан')}`, 3000);
  await sleep(700);
  await tabB.shot('voice-ui-game.png');
  await setState(ID_A, { ptt: false });

  check('A: no JS errors', tabA.errors.length === 0, tabA.errors.join(' ; '));
  check('A2: no JS errors', tabA2.errors.length === 0, tabA2.errors.join(' ; '));
  check('B: no JS errors', tabB.errors.length === 0, tabB.errors.join(' ; '));
  check('C: no JS errors', tabC.errors.length === 0, tabC.errors.join(' ; '));

  await api('DELETE', `/api/v1/voice/sessions/${ID_A}`);
  await api('DELETE', `/api/v1/voice/sessions/${ID_B}`);
  console.log(failures === 0 ? '\nALL PASSED' : `\n${failures} FAILED`);
}

function listTextExpr(tab) {
  return `[...document.querySelectorAll('#playerList .player')].map(li => li.textContent).join(' | ')`;
}

main().catch((e) => { console.error(e); failures++; }).finally(async () => {
  try { await api('DELETE', `/api/v1/voice/sessions/${ID_A}`); } catch { /* ignore */ }
  try { await api('DELETE', `/api/v1/voice/sessions/${ID_B}`); } catch { /* ignore */ }
  try { chrome.kill(); } catch { /* ignore */ }
  await sleep(400);
  try { rmSync(profile, { recursive: true, force: true }); } catch { /* ignore */ }
  process.exit(failures === 0 ? 0 : 1);
});
