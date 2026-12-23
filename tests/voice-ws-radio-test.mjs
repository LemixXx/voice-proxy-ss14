// Tests radio channels: cross-zone/cross-distance routing by channel membership,
// the 0x8000 flag bit in the frame slot field, proximity routing unchanged without a tx channel,
// PATCH semantics for channels/txChannel, and the 2-channel limit.
// Prerequisite: VoiceProxy with Voice:ApiKey set (default "dev-secret") on a clean instance, e.g. 5214.
// Run: node tests/voice-ws-radio-test.mjs
const BASE = process.env.VOICE_URL || 'http://localhost:5213';
const API_KEY = process.env.VOICE_API_KEY || 'dev-secret';
const WS_BASE = BASE.replace(/^http/, 'ws');
const RUN = Date.now().toString(36);
const ID_A = `radioA-${RUN}`;
const ID_B = `radioB-${RUN}`;
const ID_C = `radioC-${RUN}`;
const ZONE_A = `radioA:${RUN}`;
const ZONE_B = `radioB:${RUN}`; // different zone on purpose: radio ignores zones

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
const slotOf = (bytes) => new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength).getUint16(0, true);
const seqOf = (bytes) => new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength).getUint16(2, true);
const pcmSame = (got, sent) => got.length === sent.length && got.slice(4).every((v, i) => v === sent.slice(4)[i]);

async function main() {
  for (let i = 0; i < 60; i++) {
    try { if ((await fetch(`${BASE}/healthz`)).ok) break; } catch { /* retry */ }
    await sleep(250);
  }

  // A and C share a zone (2 tiles apart); B is in another zone far away.
  const a = await api('POST', '/api/v1/voice/sessions', { sessionId: ID_A, name: 'Алиса', zone: ZONE_A, x: 10, y: 10 });
  const b = await api('POST', '/api/v1/voice/sessions', { sessionId: ID_B, name: 'Боб', zone: ZONE_B, x: 500, y: 500 });
  const c = await api('POST', '/api/v1/voice/sessions', { sessionId: ID_C, name: 'Вера', zone: ZONE_A, x: 12, y: 10 });
  check('created sessions A, B, C', a.status === 200 && b.status === 200 && c.status === 200, JSON.stringify([a.status, b.status, c.status]));
  const slotA = a.json.slot;

  const va0 = await getSession(ID_A);
  check('default view: channels=[], txChannel=null', Array.isArray(va0.channels) && va0.channels.length === 0 && va0.txChannel === null, JSON.stringify(va0));

  const capA = await connectWs(`token=${encodeURIComponent(a.json.token)}&role=capture`);
  const lisA = await connectWs(`token=${encodeURIComponent(a.json.token)}&role=listen`);
  const lisB = await connectWs(`token=${encodeURIComponent(b.json.token)}&role=listen`);
  const combB = await connectWs(`token=${encodeURIComponent(b.json.token)}`);
  const lisC = await connectWs(`token=${encodeURIComponent(c.json.token)}&role=listen`);
  check('all sockets connected', await wait(() => welcome(capA) && welcome(lisA) && welcome(lisB) && welcome(combB) && welcome(lisC)));

  // ---------- channel membership + radio transmission from A on "radio1"
  let r = await setState(ID_B, { channels: ['radio1'] });
  check('B joins radio1 (view exposes channels/txChannel)', r.status === 200 && r.json.channels.join(',') === 'radio1' && r.json.txChannel === null, JSON.stringify(r.json));
  r = await setState(ID_A, { channels: ['radio1'], txChannel: 'radio1', ptt: true });
  check('A: channels + txChannel + ptt stored', r.status === 200 && r.json.channels.join(',') === 'radio1' && r.json.txChannel === 'radio1' && r.json.transmitting === true, JSON.stringify(r.json));
  const list = await api('GET', '/api/v1/voice/sessions');
  const listA = list.json.find((s) => s.id === ID_A);
  const listB = list.json.find((s) => s.id === ID_B);
  check('GET /sessions exposes channels/txChannel', listA?.channels.join(',') === 'radio1' && listA?.txChannel === 'radio1' && listB?.channels.join(',') === 'radio1', JSON.stringify([listA, listB]));

  capA.bins.length = 0; lisA.bins.length = 0; lisB.bins.length = 0; combB.bins.length = 0; lisC.bins.length = 0;
  const f1 = frame(slotA, 1);
  capA.ws.send(f1);
  await wait(() => lisB.bins.length === 1 && combB.bins.length === 1, 2000);
  await sleep(150);
  check('radio frame reaches channel member in another zone (listen + combined)', lisB.bins.length === 1 && combB.bins.length === 1, `${lisB.bins.length}/${combB.bins.length}`);
  check('radio frame does NOT reach near non-member in speaker zone', lisC.bins.length === 0, String(lisC.bins.length));
  check('radio frame does not echo to speaker sockets', capA.bins.length === 0 && lisA.bins.length === 0, `${capA.bins.length}/${lisA.bins.length}`);
  const got1 = lisB.bins[0] || new Uint8Array();
  const sent1 = new Uint8Array(f1);
  check('radio frame: slot has 0x8000 flag, seq preserved, size 644', got1.length === 644 && slotOf(got1) === (slotA | 0x8000) && seqOf(got1) === 1, `slot=${slotOf(got1)} seq=${seqOf(got1)} len=${got1.length} wantSlot=${slotA | 0x8000}`);
  check('radio frame: PCM payload byte-identical after the slot field', pcmSame(got1, sent1));

  // ---------- explicit txChannel=null -> back to proximity, no flag bit
  r = await setState(ID_A, { txChannel: null });
  check('explicit txChannel=null clears to proximity (ptt/membership kept)', r.status === 200 && r.json.txChannel === null && r.json.transmitting === true && r.json.channels.join(',') === 'radio1', JSON.stringify(r.json));
  lisB.bins.length = 0; combB.bins.length = 0; lisC.bins.length = 0;
  const f2 = frame(slotA, 2);
  capA.ws.send(f2);
  await wait(() => lisC.bins.length === 1, 2000);
  await sleep(150);
  check('proximity frame reaches near C in same zone', lisC.bins.length === 1, String(lisC.bins.length));
  check('proximity frame does NOT cross zones to radio member B', lisB.bins.length === 0 && combB.bins.length === 0, `${lisB.bins.length}/${combB.bins.length}`);
  const got2 = lisC.bins[0] || new Uint8Array();
  check('proximity frame: slot WITHOUT 0x8000 bit, byte-identical', got2.length === 644 && slotOf(got2) === slotA && got2.every((v, i) => v === new Uint8Array(f2)[i]), `slot=${got2.length >= 2 ? slotOf(got2) : -1} want=${slotA}`);

  // ---------- PATCH semantics: updates without channels/txChannel change neither
  r = await setState(ID_A, { txChannel: 'radio1' });
  check('txChannel set again for radio', r.status === 200 && r.json.txChannel === 'radio1');
  r = await setState(ID_A, { x: 10, y: 10 });
  check('state update without channels/txChannel keeps both (PATCH)', r.status === 200 && r.json.txChannel === 'radio1' && r.json.channels.join(',') === 'radio1', JSON.stringify(r.json));
  lisB.bins.length = 0; lisC.bins.length = 0;
  capA.ws.send(frame(slotA, 3));
  await wait(() => lisB.bins.length === 1, 2000);
  await sleep(150);
  check('still radio after PATCH update without txChannel (B gets flagged frame, C nothing)', lisB.bins.length === 1 && slotOf(lisB.bins[0] || new Uint8Array()) === (slotA | 0x8000) && lisC.bins.length === 0, `${lisB.bins.length}/${lisC.bins.length}`);

  // ---------- leaving / rejoining a channel
  r = await setState(ID_B, { channels: [] });
  check('B leaves all channels with empty array', r.status === 200 && r.json.channels.length === 0, JSON.stringify(r.json));
  lisB.bins.length = 0; combB.bins.length = 0;
  capA.ws.send(frame(slotA, 4));
  await sleep(250);
  check('after leaving, B no longer receives radio frames', lisB.bins.length === 0 && combB.bins.length === 0, `${lisB.bins.length}/${combB.bins.length}`);
  r = await setState(ID_B, { channels: ['radio1', 'radio2'] });
  check('B joins two channels', r.status === 200 && r.json.channels.join(',') === 'radio1,radio2', JSON.stringify(r.json));
  lisB.bins.length = 0;
  capA.ws.send(frame(slotA, 5));
  check('after rejoining, B receives radio frames again', await wait(() => lisB.bins.length === 1, 2000));

  // ---------- validation: limit of 2 channels, key length, txChannel type
  let bad = await setState(ID_A, { channels: ['a', 'b', 'c'] });
  check('three unique channels -> 400 invalid_channels', bad.status === 400 && bad.json?.error === 'invalid_channels', JSON.stringify(bad));
  check('rejected update leaves membership unchanged', (await getSession(ID_A)).channels.join(',') === 'radio1');
  bad = await setState(ID_A, { channels: ['x'.repeat(65)] });
  check('channel key > 64 chars -> 400 invalid_channels', bad.status === 400 && bad.json?.error === 'invalid_channels', JSON.stringify(bad));
  bad = await setState(ID_A, { channels: [''] });
  check('empty channel key -> 400 invalid_channels', bad.status === 400 && bad.json?.error === 'invalid_channels', JSON.stringify(bad));
  bad = await setState(ID_A, { txChannel: 'x'.repeat(65) });
  check('txChannel > 64 chars -> 400 invalid_tx_channel', bad.status === 400 && bad.json?.error === 'invalid_tx_channel', JSON.stringify(bad));
  bad = await setState(ID_A, { txChannel: 5 });
  check('txChannel of wrong JSON type -> 400 invalid_tx_channel', bad.status === 400 && bad.json?.error === 'invalid_tx_channel', JSON.stringify(bad));
  check('txChannel unchanged after rejected updates', (await getSession(ID_A)).txChannel === 'radio1');
  r = await setState(ID_A, { channels: ['radio1', 'radio1'] });
  check('duplicate channel keys are deduplicated', r.status === 200 && r.json.channels.join(',') === 'radio1', JSON.stringify(r.json));
  r = await setState(ID_A, { channels: [' radio1 ', 'radio2'] });
  check('channel keys are trimmed', r.status === 200 && r.json.channels.join(',') === 'radio1,radio2', JSON.stringify(r.json));
  await setState(ID_A, { channels: ['radio1'] });

  // ---------- PTT / canSpeak gate radio too
  await setState(ID_A, { ptt: false });
  lisB.bins.length = 0;
  capA.ws.send(frame(slotA, 6));
  await sleep(200);
  check('ptt=false: radio frames are dropped', lisB.bins.length === 0, String(lisB.bins.length));
  await setState(ID_A, { canSpeak: false, ptt: true });
  const vaMuted = await getSession(ID_A);
  check('canSpeak=false forces transmitting=false even with ptt+txChannel', vaMuted.canSpeak === false && vaMuted.transmitting === false && vaMuted.txChannel === 'radio1', JSON.stringify(vaMuted));
  lisB.bins.length = 0;
  capA.ws.send(frame(slotA, 7));
  await sleep(200);
  check('canSpeak=false: radio frames are dropped', lisB.bins.length === 0, String(lisB.bins.length));
  await setState(ID_A, { canSpeak: true, ptt: false });

  // ---------- cleanup (also closes sockets with 4003)
  check('DELETE A -> 204', (await api('DELETE', `/api/v1/voice/sessions/${ID_A}`)).status === 204);
  check('DELETE B -> 204', (await api('DELETE', `/api/v1/voice/sessions/${ID_B}`)).status === 204);
  check('DELETE C -> 204', (await api('DELETE', `/api/v1/voice/sessions/${ID_C}`)).status === 204);
  await wait(() => capA.closed && lisB.closed && lisC.closed, 2000);
  check('kicked radio sockets close with 4003', capA.closed?.code === 4003 && lisB.closed?.code === 4003 && lisC.closed?.code === 4003,
    JSON.stringify({ a: capA.closed, b: lisB.closed, c: lisC.closed }));

  console.log(failures === 0 ? '\nALL PASSED' : `\n${failures} FAILED`);
  process.exit(failures === 0 ? 0 : 1);
}

main().catch((e) => { console.error(e); process.exit(2); });
