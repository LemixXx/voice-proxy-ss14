const BASE = process.env.VOICE_URL || '${BASE}';
const URL = BASE.replace(/^http/, 'ws') + '/ws';

function connect(name, extra = '') {
  return new Promise((resolve, reject) => {
    const ws = new WebSocket(`${URL}?name=${encodeURIComponent(name)}${extra}`);
    ws.binaryType = 'arraybuffer';
    const c = { ws, name, texts: [], bins: [] };
    ws.onmessage = (ev) => {
      if (typeof ev.data === 'string') c.texts.push(JSON.parse(ev.data));
      else c.bins.push(new Uint8Array(ev.data));
    };
    ws.onopen = () => resolve(c);
    ws.onerror = (e) => reject(new Error('ws error ' + name));
  });
}

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const send = (c, obj) => c.ws.send(JSON.stringify(obj));
function frame(slot, seq) {
  const buf = new ArrayBuffer(4 + 640);
  const dv = new DataView(buf);
  dv.setUint16(0, slot, true);
  dv.setUint16(2, seq, true);
  const pcm = new Int16Array(buf, 4);
  for (let i = 0; i < 320; i++) pcm[i] = Math.round(Math.sin(i / 8) * 8000);
  return buf;
}

let failures = 0;
function check(label, cond) {
  console.log(`${cond ? 'PASS' : 'FAIL'}  ${label}`);
  if (!cond) failures++;
}

async function main() {
  // wait for server
  for (let i = 0; i < 40; i++) {
    try {
      const r = await fetch(`${BASE}/healthz`);
      if (r.ok) break;
    } catch {}
    await sleep(250);
  }

  const page = await fetch(`${BASE}/`);
  check('index.html served', page.ok && (await page.text()).includes('Говорить'));
  const js = await fetch(`${BASE}/app.js`);
  check('app.js served', js.ok);
  const wl = await fetch(`${BASE}/voice-worklet.js`);
  check('voice-worklet.js served', wl.ok);
  const css = await fetch(`${BASE}/styles.css`);
  check('styles.css served', css.ok);

  const A = await connect('Алиса');
  const B = await connect('Боб');
  const C = await connect('Вера');
  await sleep(200);

  const wA = A.texts.find((m) => m.type === 'welcome');
  const wB = B.texts.find((m) => m.type === 'welcome');
  const wC = C.texts.find((m) => m.type === 'welcome');
  check('A got welcome with 3 modes', wA && wA.config.modes.length === 3 && wA.config.modes[0].key === 'whisper' && wA.config.modes[2].key === 'shout');
  check('slots unique', new Set([wA.self.slot, wB.self.slot, wC.self.slot]).size === 3);

  const lastPresence = (c) => [...c.texts].reverse().find((m) => m.type === 'presence');
  await sleep(100);
  check('presence lists 3 players', lastPresence(A).players.length === 3);

  const slotA = wA.self.slot;
  const slotB = wB.self.slot;
  const slotC = wC.self.slot;

  // Place A at (5,5), B at (6,5) => dist 1; C at (25,15) => dist ~22
  send(A, { type: 'move', x: 5, y: 5 });
  send(B, { type: 'move', x: 6, y: 5 });
  send(C, { type: 'move', x: 25, y: 15 });
  send(A, { type: 'mode', mode: 0 }); // whisper, range 3
  send(B, { type: 'mode', mode: 0 });
  send(C, { type: 'mode', mode: 0 });
  await sleep(150);

  // 1) A whispers to B at 1 tile
  A.bins.length = 0; B.bins.length = 0; C.bins.length = 0;
  send(A, { type: 'ptt', active: true });
  await sleep(60);
  const probe = frame(slotA, 1);
  A.ws.send(probe);
  await sleep(150);
  check('whisper at 1 tile reaches B', B.bins.length === 1);
  check('whisper at 22 tiles does not reach C', C.bins.length === 0);
  check('A does not echo to itself', A.bins.length === 0);
  const sent = new Uint8Array(probe);
  const got = B.bins[0] || new Uint8Array();
  const same = got.length === sent.length && sent.every((v, i) => v === got[i]);
  check('relayed frame is byte-identical', same);

  // 2) B moves to (10,5) => dist 5, still whisper => not heard
  send(B, { type: 'move', x: 10, y: 5 });
  await sleep(100);
  B.bins.length = 0;
  A.ws.send(frame(slotA, 2));
  await sleep(150);
  check('whisper at 5 tiles does not reach B', B.bins.length === 0);

  // 3) A switches to normal (range 10) => B at 5 tiles hears
  send(A, { type: 'mode', mode: 1 });
  await sleep(80);
  B.bins.length = 0; C.bins.length = 0;
  A.ws.send(frame(slotA, 3));
  await sleep(150);
  check('normal at 5 tiles reaches B', B.bins.length === 1);
  check('normal at 22 tiles does not reach C', C.bins.length === 0);

  // 4) A switches to shout (range 16) => B hears, C (22) still not
  send(A, { type: 'mode', mode: 2 });
  await sleep(80);
  B.bins.length = 0; C.bins.length = 0;
  A.ws.send(frame(slotA, 4));
  await sleep(150);
  check('shout at 5 tiles reaches B', B.bins.length === 1);
  check('shout at 22 tiles does not reach C', C.bins.length === 0);

  // 5) C moves to (18,5) => 13 tiles from A, shout reaches, normal wouldn't
  send(C, { type: 'move', x: 18, y: 5 });
  await sleep(100);
  C.bins.length = 0;
  A.ws.send(frame(slotA, 5));
  await sleep(150);
  check('shout at 13 tiles reaches C', C.bins.length === 1);
  send(A, { type: 'mode', mode: 1 });
  await sleep(80);
  C.bins.length = 0;
  A.ws.send(frame(slotA, 6));
  await sleep(150);
  check('normal at 13 tiles does not reach C', C.bins.length === 0);

  // 6) PTT off => nothing relayed even though frames are sent
  send(A, { type: 'ptt', active: false });
  await sleep(80);
  B.bins.length = 0; C.bins.length = 0;
  A.ws.send(frame(slotA, 7));
  await sleep(150);
  check('no relay while PTT is released', B.bins.length === 0 && C.bins.length === 0);

  // 7) Spoofed slot from B with A's slot is rejected
  send(B, { type: 'ptt', active: true });
  await sleep(60);
  A.bins.length = 0;
  B.ws.send(frame(slotA, 8));
  await sleep(150);
  check('spoofed slot rejected', A.bins.length === 0);

  // 8) Presence reflects mode/transmitting
  const p = lastPresence(B);
  const aInfo = p.players.find((x) => x.slot === slotA);
  check('presence shows A mode=1, transmitting=false', aInfo && aInfo.mode === 1 && aInfo.transmitting === false);

  // 9) Invalid mode ignored
  send(A, { type: 'mode', mode: 99 });
  await sleep(100);
  check('invalid mode ignored', lastPresence(A).players.find((x) => x.slot === slotA).mode === 1);

  // 10) Disconnect frees slot & presence updates
  A.ws.close();
  await sleep(250);
  check('after A leaves, presence has 2 players', lastPresence(B).players.length === 2);

  const health = await (await fetch(`${BASE}/healthz`)).json();
  check('healthz sessions=2', health.ok === true && health.sessions === 2);

  B.ws.close(); C.ws.close();
  await sleep(200);
  console.log(failures === 0 ? '\nALL PASSED' : `\n${failures} FAILED`);
  process.exit(failures === 0 ? 0 : 1);
}

main().catch((e) => { console.error(e); process.exit(2); });
