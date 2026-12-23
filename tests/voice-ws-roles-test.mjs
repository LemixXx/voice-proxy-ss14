// Tests /ws roles: legacy combined, capture-only (browser in game mode) and listen-only (game client).
// Prerequisite: VoiceProxy with Voice:ApiKey set (default "dev-secret") on a clean instance, e.g. 5214.
// Run: node tests/voice-ws-roles-test.mjs
const BASE = process.env.VOICE_URL || 'http://localhost:5213';
const API_KEY = process.env.VOICE_API_KEY || 'dev-secret';
const WS_BASE = BASE.replace(/^http/, 'ws');
const RUN = Date.now().toString(36);
const ID_A = `roleA-${RUN}`;
const ID_B = `roleB-${RUN}`;
const ID_C = `roleC-${RUN}`;
const ZONE = `roles:${RUN}`;
const ZONE_C = `rolesC:${RUN}`;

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

function connectWs(search) {
  return new Promise((resolve) => {
    const ws = new WebSocket(`${WS_BASE}/ws?${search}`);
    ws.binaryType = 'arraybuffer';
    const c = { ws, texts: [], bins: [], closed: null };
    ws.onmessage = (ev) => {
      if (typeof ev.data === 'string') c.texts.push(JSON.parse(ev.data));
      else c.bins.push(new Uint8Array(ev.data));
    };
    ws.onclose = (ev) => { c.closed = { code: ev.code, reason: ev.reason }; };
    ws.onerror = () => {};
    resolve(c);
  });
}

const welcome = (c) => c.texts.find((m) => m.type === 'welcome');
const lastPresence = (c) => [...c.texts].reverse().find((m) => m.type === 'presence');
const wait = async (fn, timeout = 3000) => {
  const t0 = Date.now();
  while (Date.now() - t0 < timeout) {
    if (await fn()) return true;
    await sleep(40);
  }
  return false;
};

function frame(slot, seq) {
  const buf = new ArrayBuffer(4 + 640);
  const dv = new DataView(buf);
  dv.setUint16(0, slot, true);
  dv.setUint16(2, seq, true);
  const pcm = new Int16Array(buf, 4);
  for (let i = 0; i < 320; i++) pcm[i] = Math.round(Math.sin(i / 8) * 8000);
  return buf;
}

async function main() {
  for (let i = 0; i < 60; i++) {
    try { if ((await fetch(`${BASE}/healthz`)).ok) break; } catch { /* retry */ }
    await sleep(250);
  }

  const a = await api('POST', '/api/v1/voice/sessions', { sessionId: ID_A, name: 'Алиса', zone: ZONE, x: 10, y: 10 });
  const b = await api('POST', '/api/v1/voice/sessions', { sessionId: ID_B, name: 'Боб', zone: ZONE, x: 12, y: 10 });
  check('created sessions A and B', a.status === 200 && b.status === 200, JSON.stringify([a.status, b.status]));
  const tokenA = a.json.token;
  const tokenB = b.json.token;
  const slotA = a.json.slot;
  const slotB = b.json.slot;

  // ---------- capture + listen for session A, legacy combined + listen for session B
  const capA = await connectWs(`token=${encodeURIComponent(tokenA)}&role=capture`);
  check('A capture: welcome role=capture, gameAudio=false', await wait(() => welcome(capA)) && welcome(capA).role === 'capture' && welcome(capA).gameAudio === false, JSON.stringify(welcome(capA)));
  const lisA = await connectWs(`token=${encodeURIComponent(tokenA)}&role=listen`);
  check('A listen: welcome role=listen, gameAudio=true', await wait(() => welcome(lisA)) && welcome(lisA).role === 'listen' && welcome(lisA).gameAudio === true, JSON.stringify(welcome(lisA)));

  const combB = await connectWs(`token=${encodeURIComponent(tokenB)}`);
  check('B combined (no role): welcome role=combined', await wait(() => welcome(combB)) && welcome(combB).role === 'combined' && welcome(combB).gameAudio === false, JSON.stringify(welcome(combB)));
  const lisB = await connectWs(`token=${encodeURIComponent(tokenB)}&role=listen`);
  check('B listen: welcome role=listen', await wait(() => welcome(lisB)) && welcome(lisB).role === 'listen', JSON.stringify(welcome(lisB)));

  check('presence reaches listen socket with zone/connected fields', await wait(() => {
    const p = lastPresence(lisA)?.players;
    return p && p.length === 2 && p.every((x) => x.zone === ZONE && x.connected === true);
  }), JSON.stringify(lastPresence(lisA)));

  // connected means the capture/combined socket only
  check('session A connected=true with capture socket', (await getSession(ID_A)).connected === true);
  const c = await api('POST', '/api/v1/voice/sessions', { sessionId: ID_C, name: 'Вера', zone: ZONE_C, x: 10, y: 10 });
  const lisC = await connectWs(`token=${encodeURIComponent(c.json.token)}&role=listen`);
  check('C listen connects', await wait(() => welcome(lisC)));
  check('listen-only session is NOT connected but still exists', (await getSession(ID_C)).connected === false && (await api('GET', `/api/v1/voice/sessions/${ID_C}`)).status === 200);

  // ---------- A speaks (API PTT) from capture socket -> B listen + B combined receive, A capture does not
  await setState(ID_A, { ptt: true });
  check('A transmitting visible in presence', await wait(() => lastPresence(lisA)?.players.find((p) => p.id === ID_A)?.transmitting === true));

  capA.bins.length = 0; lisA.bins.length = 0; combB.bins.length = 0; lisB.bins.length = 0;
  const f1 = frame(slotA, 1);
  capA.ws.send(f1);
  await wait(() => lisB.bins.length === 1 && combB.bins.length === 1, 2000);
  await sleep(120);
  check('A capture frame reaches B listen', lisB.bins.length === 1, String(lisB.bins.length));
  check('A capture frame reaches B legacy combined', combB.bins.length === 1, String(combB.bins.length));
  check('A capture socket does not receive audio', capA.bins.length === 0, String(capA.bins.length));
  check('A listen socket does not receive its own audio', lisA.bins.length === 0, String(lisA.bins.length));
  const sent = new Uint8Array(f1);
  const got = lisB.bins[0] || new Uint8Array();
  check('relayed frame byte-identical', got.length === sent.length && sent.every((v, i) => v === got[i]));

  // ---------- B speaks from combined socket -> A listen receives, A capture (capture-only) does NOT
  await setState(ID_A, { ptt: false });
  await setState(ID_B, { ptt: true });
  check('B transmitting visible in presence', await wait(() => lastPresence(lisA)?.players.find((p) => p.id === ID_B)?.transmitting === true));
  capA.bins.length = 0; lisA.bins.length = 0; combB.bins.length = 0; lisB.bins.length = 0;
  combB.ws.send(frame(slotB, 2));
  await wait(() => lisA.bins.length === 1, 2000);
  await sleep(120);
  check('B combined frame reaches A listen', lisA.bins.length === 1, String(lisA.bins.length));
  check('B combined frame does NOT reach A capture-only socket', capA.bins.length === 0, String(capA.bins.length));
  check('B does not echo to its own sockets', lisB.bins.length === 0 && combB.bins.length === 0, `${lisB.bins.length}/${combB.bins.length}`);

  // ---------- listen socket cannot send binary audio
  await setState(ID_A, { ptt: true });
  await setState(ID_B, { ptt: false });
  await wait(() => lastPresence(lisA)?.players.find((p) => p.id === ID_A)?.transmitting === true);
  combB.bins.length = 0; lisB.bins.length = 0;
  lisA.ws.send(frame(slotA, 3));
  await sleep(200);
  check('binary frame from listen socket is ignored', combB.bins.length === 0 && lisB.bins.length === 0, `${combB.bins.length}/${lisB.bins.length}`);
  check('listen socket stays open after rejected binary', lisA.closed === null && lisA.ws.readyState === WebSocket.OPEN);

  // ---------- role replacement: capture replaces only capture; listen replaces only listen
  const capA2 = await connectWs(`token=${encodeURIComponent(tokenA)}&role=capture`);
  await wait(() => welcome(capA2));
  check('new capture replaces old capture with 4004', await wait(() => capA.closed) && capA.closed.code === 4004, JSON.stringify(capA.closed));
  await sleep(150);
  check('capture replacement does not touch listen socket', lisA.closed === null && lisA.ws.readyState === WebSocket.OPEN);

  const lisA2 = await connectWs(`token=${encodeURIComponent(tokenA)}&role=listen`);
  await wait(() => welcome(lisA2));
  check('new listen replaces old listen with 4004', await wait(() => lisA.closed) && lisA.closed.code === 4004, JSON.stringify(lisA.closed));
  await sleep(150);
  check('listen replacement does not touch capture socket', capA2.closed === null && capA2.ws.readyState === WebSocket.OPEN);

  // combined is a capture-role socket: replacing it leaves the listen socket alone
  const combB2 = await connectWs(`token=${encodeURIComponent(tokenB)}`);
  await wait(() => welcome(combB2));
  check('new combined replaces old combined with 4004', await wait(() => combB.closed) && combB.closed.code === 4004, JSON.stringify(combB.closed));
  await sleep(150);
  check('combined replacement does not touch listen socket', lisB.closed === null && lisB.ws.readyState === WebSocket.OPEN);

  // replacement resets A's PTT; server PTT on again -> new capture sends, new listen receives via B listen
  await setState(ID_A, { ptt: true });
  await wait(() => lastPresence(lisA2)?.players.find((p) => p.id === ID_A)?.transmitting === true);
  lisB.bins.length = 0; combB2.bins.length = 0; capA2.bins.length = 0; lisA2.bins.length = 0;
  capA2.ws.send(frame(slotA, 4));
  await wait(() => lisB.bins.length === 1, 2000);
  await sleep(120);
  check('replaced capture still relays to B listen', lisB.bins.length === 1, String(lisB.bins.length));
  check('replaced combined still receives audio', combB2.bins.length === 1, String(combB2.bins.length));
  check('new capture-only does not receive audio from B? (own session excluded)', capA2.bins.length === 0 && lisA2.bins.length === 0, `${capA2.bins.length}/${lisA2.bins.length}`);

  // ---------- cleanup (also closes sockets with 4003)
  check('DELETE A -> 204', (await api('DELETE', `/api/v1/voice/sessions/${ID_A}`)).status === 204);
  check('DELETE B -> 204', (await api('DELETE', `/api/v1/voice/sessions/${ID_B}`)).status === 204);
  check('DELETE C -> 204', (await api('DELETE', `/api/v1/voice/sessions/${ID_C}`)).status === 204);
  await wait(() => capA2.closed && lisA2.closed && lisB.closed && lisC.closed, 2000);
  check('kicked role sockets close with 4003', capA2.closed?.code === 4003 && lisA2.closed?.code === 4003 && lisB.closed?.code === 4003 && lisC.closed?.code === 4003,
    JSON.stringify({ a: capA2.closed, al: lisA2.closed, b: lisB.closed, c: lisC.closed }));

  console.log(failures === 0 ? '\nALL PASSED' : `\n${failures} FAILED`);
  process.exit(failures === 0 ? 0 : 1);
}

main().catch((e) => { console.error(e); process.exit(2); });
