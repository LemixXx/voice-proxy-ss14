// Tests the local Piper TTS API: POST /api/v1/tts and GET /api/v1/tts/status.
// Prerequisite: the VoiceProxy server is running with Voice:ApiKey set (default "dev-secret"):
//   $env:Voice__ApiKey = "dev-secret"; dotnet run --urls http://localhost:5214
// Run: node tests/voice-tts-test.mjs
// When Piper/a Russian voice is installed (scripts/setup-tts.ps1), a real synthesis is
// checked; otherwise only validation/auth and the 503 path are exercised.
const BASE = process.env.VOICE_URL || 'http://localhost:5213';
const API_KEY = process.env.VOICE_API_KEY || 'dev-secret';

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
let failures = 0;
function check(label, cond, extra = '') {
  console.log(`${cond ? 'PASS' : 'FAIL'}  ${label}${cond ? '' : '  ' + extra}`);
  if (!cond) failures++;
}

async function tts(body, key = API_KEY) {
  const headers = { 'Content-Type': 'application/json' };
  if (key != null) headers['X-Api-Key'] = key;
  const res = await fetch(`${BASE}/api/v1/tts`, {
    method: 'POST',
    headers,
    body: body === undefined ? undefined : JSON.stringify(body),
  });
  const buf = Buffer.from(await res.arrayBuffer());
  let json = null;
  try { json = JSON.parse(buf.toString('utf8')); } catch { /* binary audio */ }
  return { status: res.status, headers: res.headers, buf, json };
}

async function main() {
  // wait for the server
  for (let i = 0; i < 60; i++) {
    try { if ((await fetch(`${BASE}/healthz`)).ok) break; } catch { /* retry */ }
    await sleep(250);
  }
  const health = await (await fetch(`${BASE}/healthz`)).json();
  check('healthz exposes tts fields', typeof health.ttsEnabled === 'boolean' && typeof health.ttsAvailable === 'boolean', JSON.stringify(health));

  // ---------- status
  const statusRes = await fetch(`${BASE}/api/v1/tts/status`);
  const status = statusRes.status === 200 ? await statusRes.json() : null;
  check('GET /api/v1/tts/status -> 200 with readiness fields',
    statusRes.status === 200 && typeof status.enabled === 'boolean' && typeof status.available === 'boolean'
      && Array.isArray(status.voices) && Array.isArray(status.formats) && typeof status.maxTextLength === 'number',
    `${statusRes.status} ${JSON.stringify(status)}`);
  const healthzAlias = await fetch(`${BASE}/api/v1/tts/healthz`);
  check('GET /api/v1/tts/healthz alias -> 200', healthzAlias.status === 200, `${healthzAlias.status}`);
  const available = !!status?.available;
  console.log(`INFO  tts available=${available} enabled=${status?.enabled} voices=${(status?.voices || []).map((v) => v.name).join(',') || '(none)'}`);

  // ---------- auth + validation (independent of installation)
  check('POST /tts without key -> 401', (await tts({ text: 'Привет' }, null)).status === 401);
  check('POST /tts with wrong key -> 401', (await tts({ text: 'Привет' }, 'nope')).status === 401);
  check('POST /tts empty text -> 400 text_required', await (async () => { const r = await tts({ text: '   ' }); return r.status === 400 && r.json?.error === 'text_required'; })());
  check('POST /tts missing text -> 400', (await tts({})).status === 400);
  const tooLong = 'а'.repeat((status?.maxTextLength || 500) + 1);
  check('POST /tts text over limit -> 400 text_too_long', await (async () => { const r = await tts({ text: tooLong }); return r.status === 400 && r.json?.error === 'text_too_long'; })());
  check('POST /tts unsupported format -> 400', await (async () => { const r = await tts({ text: 'Привет', format: 'mp3' }); return r.status === 400 && r.json?.error === 'unsupported_format'; })());
  check('POST /tts invalid sampleRate -> 400', (await tts({ text: 'Привет', sampleRate: 123 })).status === 400);
  if (available) {
    check('POST /tts unknown voice -> 400 unknown_voice', await (async () => { const r = await tts({ text: 'Привет', voice: 'no-such-voice' }); return r.status === 400 && r.json?.error === 'unknown_voice'; })());
  }

  if (!available) {
    // ---------- not installed / disabled: a valid request must be a clean 503 JSON, not a hang
    const r = await tts({ text: 'Привет, это проверка.' });
    check('POST /tts when unavailable -> 503 with error JSON', r.status === 503 && typeof r.json?.error === 'string' && r.json.error.startsWith('tts_'), `${r.status} ${r.buf.toString('utf8').slice(0, 200)}`);
    console.log(failures === 0 ? '\nALL PASSED (tts not installed: 503 path verified)' : `\n${failures} FAILED`);
    process.exit(failures === 0 ? 0 : 1);
  }

  // ---------- real synthesis (Russian voice)
  const phrase = 'Привет! Это проверка русского голосового синтеза.';
  const wav = await tts({ text: phrase, voice: 'ru' });
  const isRiff = wav.buf.length > 44 && wav.buf.toString('ascii', 0, 4) === 'RIFF' && wav.buf.toString('ascii', 8, 12) === 'WAVE';
  const wavRate = isRiff ? wav.buf.readUInt32LE(24) : 0;
  check('POST /tts Russian text -> 200 audio/wav RIFF', wav.status === 200 && (wav.headers.get('content-type') || '').includes('audio/wav') && isRiff, `${wav.status} ${wav.headers.get('content-type')} len=${wav.buf.length}`);
  check('wav is 16-bit mono with a real sample rate', wavRate > 0 && wav.buf.readUInt16LE(34) === 16 && wav.buf.readUInt16LE(22) === 1, `rate=${wavRate}`);
  check('wav carries X-Tts-Sample-Rate matching the header', Number(wav.headers.get('x-tts-sample-rate')) === wavRate, `header=${wav.headers.get('x-tts-sample-rate')} rate=${wavRate}`);
  check('wav reports cache state (miss on a cold cache, hit on reruns)', ['miss', 'hit'].includes(wav.headers.get('x-tts-cache')), wav.headers.get('x-tts-cache'));

  const wav2 = await tts({ text: phrase, voice: 'ru' });
  check('same text+voice again -> identical bytes from cache', wav2.status === 200 && wav2.buf.equals(wav.buf) && wav2.headers.get('x-tts-cache') === 'hit', `cache=${wav2.headers.get('x-tts-cache')} equal=${wav2.buf.equals(wav.buf)}`);

  const pcm = await tts({ text: phrase, format: 'pcm', sampleRate: 16000 });
  check('POST /tts format=pcm sampleRate=16000 -> 200 raw PCM16 at 16000 Hz',
    pcm.status === 200 && pcm.headers.get('x-tts-sample-rate') === '16000' && pcm.buf.length >= 2 && pcm.buf.length % 2 === 0
      && pcm.buf.toString('ascii', 0, 4) !== 'RIFF' && pcm.buf.length > 44,
    `${pcm.status} rate=${pcm.headers.get('x-tts-sample-rate')} len=${pcm.buf.length}`);

  const latin = await tts({ text: 'Hello, radio check.' });
  check('latin text is accepted and voiced by the Russian voice', latin.status === 200 && latin.buf.length > 44, `${latin.status} ${latin.buf.toString('utf8').slice(0, 120)}`);

  console.log(failures === 0 ? '\nALL PASSED' : `\n${failures} FAILED`);
  process.exit(failures === 0 ? 0 : 1);
}

main().catch((e) => { console.error(e); process.exit(2); });
