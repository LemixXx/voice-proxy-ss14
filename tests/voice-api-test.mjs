// Tests the game-server API (X-Api-Key) and token-authoritative voice sessions.
// Prerequisite: the VoiceProxy server is running with Voice:ApiKey set (default "dev-secret"):
//   $env:Voice__ApiKey = "dev-secret"; dotnet run
// Run: node tests/voice-api-test.mjs
const BASE = process.env.VOICE_URL || 'http://localhost:5213';
const API_KEY = process.env.VOICE_API_KEY || 'dev-secret';
const WS_BASE = BASE.replace(/^http/, 'ws');
const RUN = Date.now().toString(36);
const ID_A = `playerA-${RUN}`;
const ID_B = `playerB-${RUN}`;

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
let failures = 0;
function check(label, cond, extra = '') {
  console.log(`${cond ? 'PASS' : 'FAIL'}  ${label}${cond ? '' : '  ' + extra}`);
  if (!cond) failures++;
}

async function api(method, path, body, key = API_KEY) {
  const headers = { 'Content-Type': 'application/json' };
  if (key != null) headers['X-Api-Key'] = key;
  const res = await fetch(`${BASE}${path}`, { method, headers, body: body === undefined ? undefined : JSON.stringify(body) });
  let json = null;
  try { json = await res.json(); } catch { /* no body */ }
  return { status: res.status, json };
}

function connectWs(search) {
  return new Promise((resolve) => {
    const ws = new WebSocket(`${WS_BASE}/ws?${search}`);
    ws.binaryType = 'arraybuffer';
    const c = { ws, texts: [], bins: [], closed: null, opened: false };
    ws.onopen = () => { c.opened = true; };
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
    await sleep(50);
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
  // wait for the server
  for (let i = 0; i < 60; i++) {
    try { if ((await fetch(`${BASE}/healthz`)).ok) break; } catch { /* retry */ }
    await sleep(250);
  }
  const health = await (await fetch(`${BASE}/healthz`)).json();
  check('healthz: game API enabled, demo allowed', health.gameApi === true && health.demo === true, JSON.stringify(health));
  const baselineSessions = health.sessions;

  // ---------- auth + validation
  check('API without key -> 401', (await api('POST', '/api/v1/voice/sessions', { name: 'X', zone: 'z' }, null)).status === 401);
  check('API with wrong key -> 401', (await api('POST', '/api/v1/voice/sessions', { name: 'X', zone: 'z' }, 'nope')).status === 401);
  const bad = async (body, label) => {
    const r = await api('POST', '/api/v1/voice/sessions', body);
    check(`validation: ${label} -> 400`, r.status === 400, `${r.status} ${JSON.stringify(r.json)}`);
  };
  await bad({ zone: 'z' }, 'missing name');
  await bad({ name: '  ', zone: 'z' }, 'blank name');
  await bad({ name: 'X', zone: 'bad zone!' }, 'bad zone');
  await bad({ name: 'X', zone: 'z', sessionId: 'has space' }, 'bad session id');
  await bad({ name: 'X', zone: 'z', mode: 7 }, 'bad mode');

  // ---------- create sessions + page connects by token
  const a = await api('POST', '/api/v1/voice/sessions', { sessionId: ID_A, name: 'Алиса', zone: 'helios:outpost', x: 10, y: 10 });
  check('create A -> 200, created, not connected, token + voiceUrl', a.status === 200 && a.json.created === true && a.json.connected === false && typeof a.json.token === 'string' && a.json.voiceUrl === `${BASE}/?token=${a.json.token}`, JSON.stringify(a.json));
  const slotA = a.json.slot;

  const wsA = await connectWs(`token=${encodeURIComponent(a.json.token)}`);
  await wait(() => welcome(wsA));
  const wA = welcome(wsA);
  check('A page connects by token: welcome is authoritative and carries server state', !!wA && wA.config.authoritative === true && wA.self.name === 'Алиса' && wA.self.x === 10 && wA.self.canSpeak === true && wA.config.zone === 'helios:outpost', JSON.stringify(wA && { self: wA.self, cfg: wA.config }));
  check('welcome exposes the three voice modes', wA && wA.config.modes.length === 3 && wA.config.modes[2].gain > 1);

  const badWs = await connectWs('token=not-a-real-token');
  await wait(() => badWs.closed);
  check('bad token -> error message + close 4001', badWs.closed && badWs.closed.code === 4001 && badWs.texts.some((m) => m.type === 'error' && m.code === 'invalid_token'), JSON.stringify({ closed: badWs.closed, texts: badWs.texts }));

  // second player in the same zone
  const b = await api('POST', '/api/v1/voice/sessions', { sessionId: ID_B, name: 'Боб', zone: 'helios:outpost', x: 12, y: 10 });
  const slotB = b.json.slot;
  const wsB = await connectWs(`token=${encodeURIComponent(b.json.token)}`);
  await wait(() => welcome(wsB));
  await wait(() => lastPresence(wsA)?.players.length === 2);
  check('A and B see each other in presence', lastPresence(wsA)?.players.length === 2 && lastPresence(wsB)?.players.length === 2);

  // ---------- per-player hearing ranges (tiles) and voice volume
  const def = await api('GET', `/api/v1/voice/sessions/${ID_A}`);
  check('default session: ranges [3,10,16], volume 1', def.status === 200 && Array.isArray(def.json.ranges) && def.json.ranges.join(',') === '3,10,16' && def.json.volume === 1, JSON.stringify(def.json));
  check('welcome: self carries range, ranges, volume; modes carry bounds', wA.self.range === 10 && Array.isArray(wA.self.ranges) && wA.self.ranges.join(',') === '3,10,16' && wA.self.volume === 1 && wA.config.modes[0].minRange === 1 && wA.config.modes[0].maxRange === 3 && wA.config.modes[1].minRange === 4 && wA.config.modes[1].maxRange === 10 && wA.config.modes[2].minRange === 10 && wA.config.modes[2].maxRange === 20, JSON.stringify({ self: wA.self, modes: wA.config.modes }));

  const upd = await api('POST', `/api/v1/voice/sessions/${ID_A}/state`, { ranges: [2, 6, 18], volume: 0.4 });
  check('state update stores ranges and volume', upd.status === 200 && upd.json.ranges.join(',') === '2,6,18' && upd.json.volume === 0.4, JSON.stringify(upd.json));
  check('presence exposes active range, ranges and volume', await wait(() => { const p = lastPresence(wsB)?.players.find((x) => x.id === ID_A); return p && p.range === 6 && p.ranges.join(',') === '2,6,18' && p.volume === 0.4; }));
  for (const [label, body, err] of [
    ['quiet 0 rejected', { ranges: [0, 6, 18] }, 'invalid_ranges'],
    ['quiet 4 rejected', { ranges: [4, 6, 18] }, 'invalid_ranges'],
    ['normal 3 rejected', { ranges: [2, 3, 18] }, 'invalid_ranges'],
    ['normal 11 rejected', { ranges: [2, 11, 18] }, 'invalid_ranges'],
    ['loud 9 rejected', { ranges: [2, 6, 9] }, 'invalid_ranges'],
    ['loud 21 rejected', { ranges: [2, 6, 21] }, 'invalid_ranges'],
    ['wrong length rejected', { ranges: [2, 6] }, 'invalid_ranges'],
    ['volume > 1 rejected', { volume: 1.5 }, 'invalid_volume'],
    ['volume < 0 rejected', { volume: -0.1 }, 'invalid_volume'],
  ]) {
    const bad = await api('POST', `/api/v1/voice/sessions/${ID_A}/state`, body);
    check(`validation: ${label}`, bad.status === 400 && bad.json?.error === err, JSON.stringify(bad));
  }
  check('invalid range/volume updates do not change the session', (await api('GET', `/api/v1/voice/sessions/${ID_A}`)).json.ranges.join(',') === '2,6,18');
  const bounds = await api('POST', `/api/v1/voice/sessions/${ID_A}/state`, { ranges: [1, 4, 20], volume: 1 });
  check('range bounds are inclusive ([1,4,20])', bounds.status === 200 && bounds.json.ranges.join(',') === '1,4,20', JSON.stringify(bounds.json));
  const bounds2 = await api('POST', `/api/v1/voice/sessions/${ID_A}/state`, { ranges: [3, 10, 10] });
  check('range bounds are inclusive ([3,10,10])', bounds2.status === 200 && bounds2.json.ranges.join(',') === '3,10,10', JSON.stringify(bounds2.json));
  const createBad = await api('POST', '/api/v1/voice/sessions', { sessionId: `bad-${RUN}`, name: 'X', zone: 'helios:outpost', ranges: [3, 11, 16] });
  check('create validates ranges', createBad.status === 400 && createBad.json?.error === 'invalid_ranges', JSON.stringify(createBad));
  const createBadVol = await api('POST', '/api/v1/voice/sessions', { sessionId: `bad2-${RUN}`, name: 'X', zone: 'helios:outpost', volume: 2 });
  check('create validates volume', createBadVol.status === 400 && createBadVol.json?.error === 'invalid_volume', JSON.stringify(createBadVol));
  await api('POST', `/api/v1/voice/sessions/${ID_A}/state`, { ranges: [3, 10, 16], volume: 1 });
  await wait(() => lastPresence(wsB)?.players.find((x) => x.id === ID_A)?.ranges.join(',') === '3,10,16');

  // ---------- server-driven PTT + relay
  wsA.bins.length = 0; wsB.bins.length = 0;
  check('relay: no audio while PTT is off', await (async () => { wsA.ws.send(frame(slotA, 1)); await sleep(150); return wsB.bins.length === 0; })());

  let r = await api('POST', `/api/v1/voice/sessions/${ID_A}/state`, { ptt: true });
  check('API sets PTT on -> state reflects it', r.status === 200 && r.json.transmitting === true, JSON.stringify(r.json));
  check('PTT on reaches both pages through presence', await wait(() => lastPresence(wsB)?.players.find((p) => p.id === ID_A)?.transmitting === true && lastPresence(wsA)?.players.find((p) => p.id === ID_A)?.transmitting === true));
  wsA.bins.length = 0; wsB.bins.length = 0;
  wsA.ws.send(frame(slotA, 2));
  check('relay: frame reaches B while API holds PTT (dist 2, normal range 10)', await wait(() => wsB.bins.length === 1));
  check('relay: frame is byte-identical', wsB.bins[0] && wsB.bins[0].length === 644 && wsB.bins[0][0] === (slotA & 0xff) && wsB.bins[0][1] === (slotA >> 8));

  // ---------- microphone loudness from the page (for the pulsing speaking indicator)
  wsA.ws.send(JSON.stringify({ type: 'voice', level: 0.73 }));
  check('page voice level is exposed in the session view', await wait(async () => (await api('GET', `/api/v1/voice/sessions/${ID_A}`)).json.voiceLevel === 0.73));
  const listResp = await api('GET', '/api/v1/voice/sessions');
  check('GET /sessions lists sessions with voiceLevel and ranges', listResp.status === 200 && Array.isArray(listResp.json) && listResp.json.some((s) => s.id === ID_A && s.voiceLevel === 0.73 && Array.isArray(s.ranges)), JSON.stringify(listResp.json).slice(0, 200));
  const listNoKey = await api('GET', '/api/v1/voice/sessions', undefined, null);
  check('GET /sessions requires the API key', listNoKey.status === 401);

  await api('POST', `/api/v1/voice/sessions/${ID_A}/state`, { ptt: false });
  await wait(() => lastPresence(wsB)?.players.find((p) => p.id === ID_A)?.transmitting === false);
  check('releasing PTT resets voiceLevel to 0', await wait(async () => (await api('GET', `/api/v1/voice/sessions/${ID_A}`)).json.voiceLevel === 0));
  wsA.ws.send(JSON.stringify({ type: 'voice', level: 0.9 }));
  await sleep(150);
  check('voice level is ignored while not transmitting', (await api('GET', `/api/v1/voice/sessions/${ID_A}`)).json.voiceLevel === 0);
  wsB.bins.length = 0;
  wsA.ws.send(frame(slotA, 3));
  await sleep(150);
  check('relay: API releases PTT -> frames are dropped', wsB.bins.length === 0);

  // ---------- server-driven position + mode
  await api('POST', `/api/v1/voice/sessions/${ID_A}/state`, { ptt: true, mode: 0 }); // whisper: 3 tiles
  await wait(() => lastPresence(wsB)?.players.find((p) => p.id === ID_A)?.mode === 0);
  wsB.bins.length = 0; wsA.ws.send(frame(slotA, 4));
  check('whisper at 2 tiles reaches B', await wait(() => wsB.bins.length === 1));

  await api('POST', `/api/v1/voice/sessions/${ID_B}/state`, { x: 15, y: 10 }); // dist 5
  await sleep(100);
  wsB.bins.length = 0; wsA.ws.send(frame(slotA, 5));
  await sleep(150);
  check('whisper at 5 tiles does not reach B', wsB.bins.length === 0);

  await api('POST', `/api/v1/voice/sessions/${ID_A}/state`, { mode: 1 }); // normal: 10 tiles
  await sleep(100);
  wsB.bins.length = 0; wsA.ws.send(frame(slotA, 6));
  check('normal at 5 tiles reaches B', await wait(() => wsB.bins.length === 1));

  await api('POST', `/api/v1/voice/sessions/${ID_B}/state`, { x: 30, y: 10 }); // dist 20
  await sleep(100);
  wsB.bins.length = 0; wsA.ws.send(frame(slotA, 7));
  await sleep(150);
  check('normal at 20 tiles does not reach B', wsB.bins.length === 0);

  await api('POST', `/api/v1/voice/sessions/${ID_A}/state`, { mode: 2 }); // shout: 16 tiles
  await sleep(100);
  wsB.bins.length = 0; wsA.ws.send(frame(slotA, 8));
  await sleep(150);
  check('shout at 20 tiles does not reach B', wsB.bins.length === 0);

  await api('POST', `/api/v1/voice/sessions/${ID_B}/state`, { x: 24, y: 10 }); // dist 14
  await sleep(100);
  wsB.bins.length = 0; wsA.ws.send(frame(slotA, 9));
  check('shout at 14 tiles reaches B', await wait(() => wsB.bins.length === 1));

  // ---------- custom hearing radii drive the relay
  await api('POST', `/api/v1/voice/sessions/${ID_A}/state`, { mode: 1, ranges: [1, 4, 12] }); // normal radius 4
  await api('POST', `/api/v1/voice/sessions/${ID_B}/state`, { x: 14.2, y: 10 }); // dist 4.2 from A (x=10)
  await wait(() => lastPresence(wsB)?.players.find((p) => p.id === ID_A)?.range === 4);
  wsB.bins.length = 0; wsA.ws.send(frame(slotA, 40));
  await sleep(150);
  check('custom normal radius 4: listener at 4.2 tiles is out of range', wsB.bins.length === 0);
  await api('POST', `/api/v1/voice/sessions/${ID_B}/state`, { x: 13, y: 10 }); // dist 3
  await sleep(100);
  wsB.bins.length = 0; wsA.ws.send(frame(slotA, 41));
  check('custom normal radius 4: listener at 3 tiles hears the speaker', await wait(() => wsB.bins.length === 1));
  await api('POST', `/api/v1/voice/sessions/${ID_A}/state`, { mode: 2 }); // loud radius 12
  await wait(() => lastPresence(wsB)?.players.find((p) => p.id === ID_A)?.range === 12);
  await api('POST', `/api/v1/voice/sessions/${ID_B}/state`, { x: 20, y: 10 }); // dist 10 -> inside 12
  await sleep(100);
  wsB.bins.length = 0; wsA.ws.send(frame(slotA, 42));
  check('custom loud radius 12: listener at 10 tiles hears the speaker', await wait(() => wsB.bins.length === 1));
  await api('POST', `/api/v1/voice/sessions/${ID_B}/state`, { x: 22.5, y: 10 }); // dist 12.5 -> outside 12
  await sleep(100);
  wsB.bins.length = 0; wsA.ws.send(frame(slotA, 43));
  await sleep(150);
  check('custom loud radius 12: listener at 12.5 tiles is out of range', wsB.bins.length === 0);
  await api('POST', `/api/v1/voice/sessions/${ID_A}/state`, { ranges: [3, 10, 16], mode: 1 }); // back to defaults
  await wait(() => lastPresence(wsB)?.players.find((p) => p.id === ID_A)?.ranges.join(',') === '3,10,16');
  await sleep(100);

  // ---------- zones isolate players completely
  await api('POST', `/api/v1/voice/sessions/${ID_B}/state`, { zone: 'helios:planet1' });
  check('zone change: B no longer sees A', await wait(() => lastPresence(wsB)?.players.length === 1 && lastPresence(wsB).players[0].id === ID_B), JSON.stringify(lastPresence(wsB)));
  check('zone change: A no longer sees B', await wait(() => lastPresence(wsA)?.players.length === 1 && lastPresence(wsA).players[0].id === ID_A));
  wsB.bins.length = 0; wsA.ws.send(frame(slotA, 10));
  await sleep(150);
  check('different zones never exchange audio even at 0 tiles', wsB.bins.length === 0);
  await api('POST', `/api/v1/voice/sessions/${ID_B}/state`, { zone: 'helios:outpost' });
  await wait(() => lastPresence(wsA)?.players.length === 2);

  // ---------- page cannot spoof position/name or toggle PTT in game mode; mode from the page still works
  wsA.ws.send(JSON.stringify({ type: 'move', x: 0, y: 0 }));
  wsA.ws.send(JSON.stringify({ type: 'rename', name: 'Взломщик' }));
  await sleep(150);
  const viewA = await api('GET', `/api/v1/voice/sessions/${ID_A}`);
  check('page move/rename are ignored in game mode', viewA.json.x === 10 && viewA.json.y === 10 && viewA.json.name === 'Алиса', JSON.stringify(viewA.json));

  await api('POST', `/api/v1/voice/sessions/${ID_B}/state`, { x: 14, y: 10 }); // dist 4
  await api('POST', `/api/v1/voice/sessions/${ID_A}/state`, { x: 10, y: 10, mode: 1, ptt: false });
  await sleep(120);
  wsA.ws.send(JSON.stringify({ type: 'ptt', active: true }));
  await sleep(200);
  check('page PTT message is ignored in game mode (PTT belongs to the game server)', lastPresence(wsA)?.players.find((p) => p.id === ID_A)?.transmitting === false && (await api('GET', `/api/v1/voice/sessions/${ID_A}`)).json.transmitting === false);
  wsB.bins.length = 0; wsA.ws.send(frame(slotA, 11));
  await sleep(150);
  check('frames are dropped while only the page asked for PTT', wsB.bins.length === 0);
  const pttOn = await api('POST', `/api/v1/voice/sessions/${ID_A}/state`, { ptt: true });
  check('API PTT still opens the mic', pttOn.json.transmitting === true && await wait(() => lastPresence(wsA)?.players.find((p) => p.id === ID_A)?.transmitting === true));
  wsB.bins.length = 0; wsA.ws.send(frame(slotA, 11));
  check('frames relay after game-server-driven PTT', await wait(() => wsB.bins.length === 1));
  await api('POST', `/api/v1/voice/sessions/${ID_A}/state`, { ptt: false });
  await wait(() => lastPresence(wsA)?.players.find((p) => p.id === ID_A)?.transmitting === false);
  wsA.ws.send(JSON.stringify({ type: 'mode', mode: 0 }));
  check('page mode message is still accepted in game mode', await wait(() => lastPresence(wsA)?.players.find((p) => p.id === ID_A)?.mode === 0));
  await api('POST', `/api/v1/voice/sessions/${ID_A}/state`, { mode: 1 });

  await api('POST', `/api/v1/voice/sessions/${ID_A}/state`, { canSpeak: false });
  check('server mute: canSpeak=false, transmitting=false in presence', await wait(() => { const p = lastPresence(wsA)?.players.find((x) => x.id === ID_A); return p && p.canSpeak === false && p.transmitting === false; }));
  await sleep(120);
  wsA.ws.send(JSON.stringify({ type: 'ptt', active: true }));
  await sleep(100);
  wsB.bins.length = 0; wsA.ws.send(frame(slotA, 12));
  await sleep(150);
  check('muted player cannot transmit (page PTT ignored, frames dropped)', lastPresence(wsA).players.find((x) => x.id === ID_A).transmitting === false && wsB.bins.length === 0);
  await api('POST', `/api/v1/voice/sessions/${ID_A}/state`, { canSpeak: true });

  // ---------- reconnect: page reload with the same token works; re-issue rotates token when detached
  wsA.ws.close();
  await wait(() => wsA.closed);
  await wait(() => lastPresence(wsB)?.players.length === 1);
  check('A page closed: session kept, B sees only itself', lastPresence(wsB)?.players.length === 1 && (await api('GET', `/api/v1/voice/sessions/${ID_A}`)).status === 200);

  const a2 = await api('POST', '/api/v1/voice/sessions', { sessionId: ID_A, name: 'Алиса', zone: 'helios:outpost', x: 10, y: 10, mode: 1 });
  check('re-issue for detached session: same slot, new token, created=false', a2.status === 200 && a2.json.created === false && a2.json.slot === slotA && a2.json.token !== a.json.token, JSON.stringify(a2.json));

  const oldWs = await connectWs(`token=${encodeURIComponent(a.json.token)}`);
  await wait(() => oldWs.closed);
  check('old token is rejected after re-issue', oldWs.closed?.code === 4001 && oldWs.texts.some((m) => m.type === 'error'));

  const wsA2 = await connectWs(`token=${encodeURIComponent(a2.json.token)}`);
  await wait(() => welcome(wsA2));
  check('new token connects and keeps the slot', welcome(wsA2)?.self.slot === slotA && welcome(wsA2).self.name === 'Алиса');

  // connecting the same link in a second tab replaces the first one (4004)
  const wsA3 = await connectWs(`token=${encodeURIComponent(a2.json.token)}`);
  await wait(() => welcome(wsA3));
  await wait(() => wsA2.closed);
  check('second tab with the same link replaces the first (close 4004)', wsA2.closed?.code === 4004 && !!welcome(wsA3));
  await wait(() => lastPresence(wsB)?.players.length === 2);
  check('presence still lists the player once', lastPresence(wsB)?.players.filter((p) => p.id === ID_A).length === 1);

  // creating again while connected keeps the token and returns connected=true
  const a3 = await api('POST', '/api/v1/voice/sessions', { sessionId: ID_A, name: 'Алиса', zone: 'helios:outpost', x: 11, y: 10 });
  check('re-issue while connected keeps token, connected=true, state updated', a3.json.token === a2.json.token && a3.json.connected === true && a3.json.slot === slotA);
  check('position update while connected is pushed to the page', await wait(() => lastPresence(wsA3)?.players.find((p) => p.id === ID_A)?.x === 11));

  // ---------- kick
  const del = await api('DELETE', `/api/v1/voice/sessions/${ID_B}`);
  check('DELETE connected session -> 204', del.status === 204);
  await wait(() => wsB.closed);
  check('kicked page is closed with 4003', wsB.closed?.code === 4003, JSON.stringify(wsB.closed));
  check('kicked player disappears from others', await wait(() => lastPresence(wsA3)?.players.length === 1));
  check('GET removed session -> 404', (await api('GET', `/api/v1/voice/sessions/${ID_B}`)).status === 404);
  check('DELETE unknown session -> 404', (await api('DELETE', `/api/v1/voice/sessions/${ID_B}`)).status === 404);
  check('state update for unknown session -> 404', (await api('POST', `/api/v1/voice/sessions/${ID_B}/state`, { x: 1 })).status === 404);

  const h2 = await (await fetch(`${BASE}/healthz`)).json();
  check('healthz: nothing transmitting, test zone has only A left', h2.transmitting === 0 && lastPresence(wsA3)?.players.length === 1, JSON.stringify(h2));
  // remove A so the test leaves nothing behind
  check('DELETE A -> 204', (await api('DELETE', `/api/v1/voice/sessions/${ID_A}`)).status === 204);
  await wait(() => wsA3.closed);
  check('A page closed by kick', wsA3.closed?.code === 4003);
  await sleep(150);
  check('both test sessions are gone', (await api('GET', `/api/v1/voice/sessions/${ID_A}`)).status === 404 && (await api('GET', `/api/v1/voice/sessions/${ID_B}`)).status === 404);
  void baselineSessions;
  console.log(failures === 0 ? '\nALL PASSED' : `\n${failures} FAILED`);
  process.exit(failures === 0 ? 0 : 1);
}

main().catch((e) => { console.error(e); process.exit(2); });
