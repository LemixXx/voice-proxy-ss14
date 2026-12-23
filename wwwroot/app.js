(() => {
  'use strict';

  const TARGET_RATE = 16000;
  // Playback jitter buffer: how far ahead of "now" incoming frames are scheduled.
  // 180 ms absorbs relay/CPU stalls that used to underrun and rasp the voice.
  const JITTER_SECONDS = 0.18;
  const MAX_SCHEDULE_AHEAD_SECONDS = 0.45;
  const PTT_KEY = 'KeyV';
  const MODE_HEX = ['#6fb5ff', '#4be3a1', '#ffbb55'];

  const params = new URLSearchParams(location.search);
  // Game mode: the page is opened by the game server with a one-time link (?token=...).
  // Position, zone, mode and PTT then come from the server; the page only captures and plays audio.
  const token = params.get('token') || '';
  const gameMode = !!token;
  const listenerMode = !gameMode && (params.get('listen') === '1' || params.get('listen') === 'true');
  const initialName = gameMode ? '' : (sanitizeName(params.get('name')) || `Пилот-${Math.floor(1000 + Math.random() * 9000)}`);

  const $ = (id) => document.getElementById(id);

  const ui = {
    connBadge: $('connBadge'),
    roomBadge: $('roomBadge'),
    micBadge: $('micBadge'),
    micMeter: $('micMeter'),
    micStatus: $('micStatus'),
    retryMic: $('retryMic'),
    pttBadge: $('pttBadge'),
    pttBtn: $('pttBtn'),
    audioHint: $('audioHint'),
    heardBadge: $('heardBadge'),
    hearOthers: $('hearOthers'),
    volume: $('volume'),
    playerList: $('playerList'),
  };
  const modeButtons = Array.from(document.querySelectorAll('.mode'));

  const S = {
    ws: null,
    connected: false,
    ready: false,
    reconnectTimer: null,
    fatal: false,
    fatalShown: false,
    gameMode: gameMode,

    config: null,
    myId: null,
    mySlot: null,
    players: new Map(),
    bySlot: new Map(),
    display: new Map(),

    x: 15,
    y: 9,
    mode: 1,
    ptt: false,
    canSpeak: true,
    serverVolume: 1,
    ranges: null,
    wasMoving: false,

    cam: { x: 15, y: 9, tile: 32, fitted: false },

    micReady: false,
    micStream: null,
    micLevel: 0,

    keys: new Set(),
    sendSeq: 0,
    lastVoiceSent: 0,
    lastMoveSent: 0,
    lastMoveX: 0,
    lastMoveY: 0,

    muted: new Set(),
    lastHeard: new Map(),
    speakers: new Map(),
    audio: {
      ctx: null,
      master: null,
      workletLoaded: false,
      source: null,
      captureNode: null,
      silent: null,
    },

    tile: 32,
    viewW: 960,
    viewH: 576,
    dpr: 1,
    stars: [],
    lastFrame: performance.now(),
    lastList: 0,
    lastUnlockTry: 0,
  };

  // ---------------------------------------------------------------- utilities

  function sanitizeName(raw) {
    if (!raw) return '';
    return String(raw)
      .replace(/[\u0000-\u001f\u007f]/g, '')
      .trim()
      .slice(0, 24);
  }

  function clamp(v, lo, hi) {
    return Math.max(lo, Math.min(hi, v));
  }

  function round2(v) {
    return Math.round(v * 100) / 100;
  }

  function formatRange(v) {
    return Number.isInteger(v) ? String(v) : v.toFixed(1);
  }

  function playerColor(slot) {
    const hue = Math.round((slot * 137.508) % 360);
    return `hsl(${hue} 78% 64%)`;
  }

  function modeHex(mode) {
    return MODE_HEX[mode] || MODE_HEX[1];
  }

  // Active hearing radius of a player in tiles: per-player setting from the game server,
  // falling back to the default range of the mode from the page config.
  function playerRange(p) {
    if (p && typeof p.range === 'number' && Number.isFinite(p.range)) return p.range;
    const mode = S.config && S.config.modes ? (S.config.modes[p && p.mode] || S.config.modes[1]) : null;
    return mode ? Number(mode.range) : 10;
  }

  function hexToRgba(hex, alpha) {
    const n = parseInt(hex.slice(1), 16);
    const r = (n >> 16) & 255;
    const gr = (n >> 8) & 255;
    const b = n & 255;
    return `rgba(${r}, ${gr}, ${b}, ${alpha})`;
  }

  function isTypingTarget(target) {
    if (!target) return false;
    if (target.isContentEditable) return true;
    if (target.tagName === 'TEXTAREA') return true;
    if (target.tagName === 'INPUT') {
      const type = (target.getAttribute('type') || 'text').toLowerCase();
      return !['range', 'checkbox', 'radio', 'button', 'submit', 'reset'].includes(type);
    }
    return false;
  }

  // ------------------------------------------------------------------- audio

  function masterVolume() {
    const level = S.gameMode ? S.serverVolume : Number(ui.volume.value) / 100;
    return level * (ui.hearOthers.checked ? 1 : 0);
  }

  function applyMasterVolume() {
    const ac = S.audio.ctx;
    if (!ac || !S.audio.master) return;
    S.audio.master.gain.setTargetAtTime(masterVolume(), ac.currentTime, 0.03);
  }

  async function ensureAudio() {
    if (S.audio.ctx) return S.audio.ctx;
    const Ctor = window.AudioContext || window.webkitAudioContext;
    if (!Ctor) throw new Error('Web Audio API не поддерживается браузером');
    const ac = new Ctor();
    S.audio.ctx = ac;
    const master = ac.createGain();
    master.gain.value = masterVolume();
    master.connect(ac.destination);
    S.audio.master = master;
    ac.addEventListener('statechange', updateAudioHint);
    updateAudioHint();
    return ac;
  }

  function updateAudioHint() {
    const ac = S.audio.ctx;
    const blocked = !ac || ac.state !== 'running';
    ui.audioHint.classList.toggle('hidden', !blocked);
  }

  function unlockAudio() {
    const ac = S.audio.ctx;
    if (!ac) {
      ensureAudio().then(updateAudioHint).catch(() => {});
      return;
    }
    if (ac.state === 'suspended') {
      ac.resume().then(updateAudioHint).catch(() => {});
    } else {
      updateAudioHint();
    }
  }

  window.addEventListener('pointerdown', unlockAudio, true);
  window.addEventListener('keydown', unlockAudio, true);

  function setMicBadge(text, cls) {
    ui.micBadge.textContent = text;
    ui.micBadge.className = `badge ${cls}`;
  }

  function describeMicError(err) {
    if (!window.isSecureContext) {
      return 'Нужен HTTPS или http://localhost — иначе браузер блокирует микрофон.';
    }
    switch (err && err.name) {
      case 'NotAllowedError':
      case 'SecurityError':
        return 'Доступ к микрофону запрещён. Разрешите его в настройках сайта и нажмите «Повторить запрос».';
      case 'NotFoundError':
      case 'DevicesNotFoundError':
        return 'Микрофон не найден. Подключите устройство и нажмите «Повторить запрос».';
      case 'NotReadableError':
        return 'Микрофон занят другим приложением или недоступен.';
      default:
        return `Не удалось включить микрофон: ${(err && err.message) || 'неизвестная ошибка'}`;
    }
  }

  function setMicError(message) {
    S.micReady = false;
    setMicBadge('нет доступа', 'badge-err');
    ui.micStatus.textContent = message;
    ui.retryMic.classList.remove('hidden');
    ui.pttBtn.disabled = true;
    setPtt(false);
  }

  async function initMic() {
    if (listenerMode) return;
    ui.retryMic.classList.add('hidden');

    if (!navigator.mediaDevices || !navigator.mediaDevices.getUserMedia) {
      setMicError('Браузер не даёт доступ к микрофону. Откройте страницу по HTTPS или через http://localhost.');
      return;
    }

    setMicBadge('запрос…', 'badge-warn');
    ui.micStatus.textContent = 'Разрешите доступ к микрофону в окне браузера…';

    try {
      const ac = await ensureAudio();

      if (S.micStream) {
        for (const track of S.micStream.getTracks()) track.stop();
        S.micStream = null;
      }

      const stream = await navigator.mediaDevices.getUserMedia({
        audio: {
          echoCancellation: true,
          noiseSuppression: true,
          autoGainControl: true,
          channelCount: 1,
        },
        video: false,
      });
      S.micStream = stream;

      if (!S.audio.workletLoaded) {
        await ac.audioWorklet.addModule(new URL('voice-worklet.js', location.href).href);
        S.audio.workletLoaded = true;
      }

      if (S.audio.captureNode) {
        try { S.audio.captureNode.disconnect(); } catch { /* ignore */ }
        try { S.audio.source.disconnect(); } catch { /* ignore */ }
      }

      const source = ac.createMediaStreamSource(stream);
      const node = new AudioWorkletNode(ac, 'voice-capture', {
        numberOfInputs: 1,
        numberOfOutputs: 1,
        outputChannelCount: [1],
        channelCount: 1,
        channelCountMode: 'explicit',
      });
      const silent = ac.createGain();
      silent.gain.value = 0;
      source.connect(node);
      node.connect(silent);
      silent.connect(ac.destination);

      S.audio.source = source;
      S.audio.captureNode = node;
      S.audio.silent = silent;

      node.port.onmessage = (event) => onMicFrame(event.data);

      S.micReady = true;
      setMicBadge('активен', 'badge-ok');
      ui.micStatus.textContent = S.gameMode
        ? 'Микрофон пишется постоянно. Звук уходит в эфир, пока в игре зажата клавиша «Говорить» (настраивается в SS14: Options → Voice); чужие голоса воспроизводятся в самой игре, вкладку можно свернуть.'
        : 'Микрофон пишется постоянно. В эфир звук уходит только пока зажата кнопка «Говорить».';
      updatePttVisual();

      for (const track of stream.getAudioTracks()) {
        track.addEventListener('ended', () => {
          setPtt(false);
          setMicError('Микрофон отключился. Подключите устройство и нажмите «Повторить запрос».');
        });
      }

      updateAudioHint();
      unlockAudio();
    } catch (err) {
      setMicError(describeMicError(err));
    }
  }

  // Called continuously by the worklet: ~50 frames/s, 320 samples each.
  // Frames are only put on the wire while push-to-talk is held.
  function onMicFrame(buffer) {
    const pcm = new Int16Array(buffer);

    let sum = 0;
    for (let i = 0; i < pcm.length; i++) {
      const v = pcm[i] / 32768;
      sum += v * v;
    }
    const rms = Math.sqrt(sum / pcm.length);
    const db = 20 * Math.log10(Math.max(rms, 0.00001));
    const level = clamp((db + 60) / 60, 0, 1);
    S.micLevel = S.micLevel * 0.55 + level * 0.45;

    // Voice activity level for the speaking indicator: maps -48..-12 dB to 0..1 with a soft
    // noise gate, so normal speech is immediately visible and silence stays at zero.
    const voiceLevel = db < -46 ? 0 : clamp((db + 48) / 36, 0, 1);

    const ws = S.ws;
    if (!S.ptt || !S.micReady || !S.ready || !ws || ws.readyState !== WebSocket.OPEN || S.mySlot == null) {
      return;
    }

    // Report the microphone loudness (~25 times per second) so the speaking indicator above the
    // character can pulse in time with the voice. Sent only while PTT is held.
    const now = performance.now();
    if (now - S.lastVoiceSent >= 40) {
      S.lastVoiceSent = now;
      sendJson({ type: 'voice', level: Math.round(voiceLevel * 100) / 100 });
    }

    const frame = new ArrayBuffer(4 + pcm.byteLength);
    const view = new DataView(frame);
    view.setUint16(0, S.mySlot, true);
    view.setUint16(2, S.sendSeq++ & 0xffff, true);
    new Uint8Array(frame, 4).set(new Uint8Array(pcm.buffer, pcm.byteOffset, pcm.byteLength));
    ws.send(frame);
  }

  function computeGain(speaker) {
    const cfg = S.config;
    if (!cfg) return 0;
    const mode = cfg.modes[speaker.mode] || cfg.modes[1];
    const range = playerRange(speaker);
    if (range <= 0) return 0;
    const dx = speaker.x - S.x;
    const dy = speaker.y - S.y;
    const dist = Math.hypot(dx, dy);
    if (dist >= range) return 0;
    // Smooth distance fade: full loudness near the speaker, gradually quieter further away,
    // silent at the edge of the hearing radius.
    const t = clamp(dist / range, 0, 1);
    const attenuation = 0.5 * (1 + Math.cos(Math.PI * t));
    return mode.gain * attenuation;
  }

  function playFrame(slot, pcm) {
    const speaker = S.bySlot.get(slot);
    if (!speaker || speaker.id === S.myId) return;
    if (S.muted.has(slot) || !ui.hearOthers.checked) return;

    const ac = S.audio.ctx;
    if (!ac || ac.state !== 'running') {
      updateAudioHint();
      return;
    }

    const gain = computeGain(speaker);
    if (gain <= 0.002) return;

    const samples = pcm.length;
    const f32 = new Float32Array(samples);
    for (let i = 0; i < samples; i++) f32[i] = pcm[i] / 32768;

    const buffer = ac.createBuffer(1, samples, TARGET_RATE);
    buffer.getChannelData(0).set(f32);

    let sp = S.speakers.get(slot);
    if (!sp) {
      const gainNode = ac.createGain();
      gainNode.gain.value = gain;
      gainNode.connect(S.audio.master);
      sp = { gain: gainNode, nextTime: 0, jitter: JITTER_SECONDS };
      S.speakers.set(slot, sp);
    }

    sp.gain.gain.setTargetAtTime(gain, ac.currentTime, 0.06);

    const src = ac.createBufferSource();
    src.buffer = buffer;
    src.connect(sp.gain);

    const now = ac.currentTime;
    if (sp.nextTime < now + 0.012) sp.nextTime = now + sp.jitter;
    if (sp.nextTime > now + MAX_SCHEDULE_AHEAD_SECONDS) sp.nextTime = now + sp.jitter;

    try {
      src.start(sp.nextTime);
    } catch {
      try { src.disconnect(); } catch { /* ignore */ }
      return;
    }
    sp.nextTime += buffer.duration;
    src.onended = () => {
      try { src.disconnect(); } catch { /* ignore */ }
    };

    S.lastHeard.set(slot, performance.now());
  }

  // ---------------------------------------------------------------- PTT/mode

  function sendJson(obj) {
    const ws = S.ws;
    if (ws && ws.readyState === WebSocket.OPEN) ws.send(JSON.stringify(obj));
  }

  function setPtt(active) {
    // Game sessions: PTT is controlled by the game server (hold N in game).
    // The page only mirrors server state, so browser focus changes never alter it.
    if (S.gameMode) return;
    if (active && (listenerMode || !S.micReady || !S.ready || !S.canSpeak)) active = false;
    if (S.ptt === active) return;
    S.ptt = active;
    sendJson({ type: 'ptt', active });
    updatePttVisual();
  }

  function updatePttVisual() {
    const live = S.ptt && S.canSpeak;
    ui.pttBtn.classList.toggle('active', live);
    ui.pttBadge.textContent = live ? 'в эфире' : (S.gameMode ? 'тишина' : 'выключена');
    ui.pttBadge.className = `badge ${live ? 'badge-live' : 'badge-off'}`;
    ui.micMeter.classList.toggle('live', live);

    const title = ui.pttBtn.querySelector('strong');
    const sub = ui.pttBtn.querySelector('small');
    if (!S.canSpeak) {
      ui.pttBtn.disabled = true;
      ui.pttBadge.textContent = 'только приём';
      ui.pttBadge.className = 'badge badge-off';
      if (title) title.textContent = 'Только приём';
      if (sub) sub.textContent = S.gameMode ? 'передача сейчас недоступна' : 'режим слушателя (?listen=1)';
      return;
    }
    if (S.gameMode) {
      // Status-only on the page: PTT is the rebindable in-game Voice key (Options → Voice).
      ui.pttBtn.disabled = true;
      if (title) title.textContent = live ? 'В эфире' : 'Говорить';
      if (sub) sub.textContent = 'удерживайте клавишу «Говорить» в игре';
      return;
    }
    if (!listenerMode) {
      ui.pttBtn.disabled = !S.micReady;
      if (title) title.textContent = 'Говорить';
      if (sub) sub.innerHTML = 'удерживайте кнопку или <kbd>V</kbd>';
    }
  }

  // Game sessions: the server owns our position, mode, ranges, volume, PTT and speaking permission.
  function applyServerSelf(p) {
    S.x = p.x;
    S.y = p.y;
    S.canSpeak = p.canSpeak !== false;
    if (S.mode !== p.mode) {
      S.mode = p.mode;
      updateModeButtons();
    }
    if (Array.isArray(p.ranges) && S.config && p.ranges.length === S.config.modes.length) {
      const changed = !S.ranges || S.ranges.some((v, i) => v !== p.ranges[i]);
      if (changed) {
        S.ranges = p.ranges.slice();
        updateModeButtonRanges();
      }
    }
    if (typeof p.volume === 'number' && Number.isFinite(p.volume)) {
      const v = clamp(p.volume, 0, 1);
      if (Math.abs(v - S.serverVolume) > 0.0005) {
        S.serverVolume = v;
        applyServerVolumeUi();
        applyMasterVolume();
      }
    }
    S.ptt = !!p.transmitting && S.canSpeak;
  }

  // In game mode the page volume slider mirrors the in-game Options → Voice setting (read-only).
  function applyServerVolumeUi() {
    ui.volume.value = String(Math.round(S.serverVolume * 100));
  }

  function updateModeButtons() {
    for (const btn of modeButtons) {
      btn.classList.toggle('active', Number(btn.dataset.mode) === S.mode);
    }
  }

  function modeRange(idx) {
    if (S.ranges && typeof S.ranges[idx] === 'number') return S.ranges[idx];
    const mode = S.config && S.config.modes[idx];
    return mode ? mode.range : 0;
  }

  function updateModeButtonRanges() {
    if (!S.config) return;
    for (const btn of modeButtons) {
      const idx = Number(btn.dataset.mode);
      const rangeEl = btn.querySelector('small');
      if (rangeEl) rangeEl.textContent = `${formatRange(modeRange(idx))} м`;
    }
  }

  function configureModeButtons() {
    if (!S.config) return;
    for (const btn of modeButtons) {
      const idx = Number(btn.dataset.mode);
      const mode = S.config.modes[idx];
      if (!mode) continue;
      const titleEl = btn.querySelector('span');
      if (titleEl) titleEl.textContent = mode.title;
    }
    updateModeButtonRanges();
    updateModeButtons();
  }

  function setMode(mode) {
    if (!S.config || mode < 0 || mode >= S.config.modes.length || S.mode === mode) return;
    S.mode = mode;
    sendJson({ type: 'mode', mode });
    updateModeButtons();
  }

  // ---------------------------------------------------------------- WebSocket

  function setConn(kind) {
    if (kind === 'on') {
      ui.connBadge.textContent = 'на связи';
      ui.connBadge.className = 'badge badge-ok';
    } else if (kind === 'connecting') {
      ui.connBadge.textContent = 'соединение…';
      ui.connBadge.className = 'badge badge-warn';
    } else {
      ui.connBadge.textContent = 'нет связи';
      ui.connBadge.className = 'badge badge-err';
    }
  }

  function resetVoiceRoom() {
    for (const sp of S.speakers.values()) {
      try { sp.gain.disconnect(); } catch { /* ignore */ }
    }
    S.speakers.clear();
    S.players.clear();
    S.bySlot.clear();
    S.display.clear();
    S.lastHeard.clear();
    S.muted.clear();
    S.ready = false;
    S.ptt = false;
    S.canSpeak = true;
    S.ranges = null;
    ui.roomBadge.textContent = 'в эфире: 0';
  }

  function connect() {
    if (S.fatal) return;
    if (S.ws && (S.ws.readyState === WebSocket.OPEN || S.ws.readyState === WebSocket.CONNECTING)) return;

    setConn('connecting');
    // Relative to the current page so the proxy can be mounted both at / and at /voice/.
    const url = new URL('ws', location.href);
    url.protocol = location.protocol === 'https:' ? 'wss:' : 'ws:';
    url.search = '';
    if (token) {
      url.searchParams.set('token', token);
      // Game mode: this browser page only captures the microphone. Other players' audio is
      // delivered to the SS14 client via a separate listen socket (/ws?token=...&role=listen).
      url.searchParams.set('role', 'capture');
    } else {
      url.searchParams.set('name', initialName);
      url.searchParams.set('listen', listenerMode ? '1' : '0');
    }
    const ws = new WebSocket(url.href);
    ws.binaryType = 'arraybuffer';
    S.ws = ws;

    ws.onopen = () => {
      S.connected = true;
      setConn('connecting');
    };

    ws.onclose = (event) => {
      if (S.ws !== ws) return;
      S.connected = false;
      setPtt(false);
      resetVoiceRoom();

      // 4001 invalid/expired link, 4003 removed by the game server, 4004 opened in another tab.
      if (S.fatal || event.code === 4001 || event.code === 4003 || event.code === 4004) {
        S.fatal = true;
        if (!S.fatalShown) {
          ui.connBadge.textContent = event.code === 4004 ? 'открыто в другом окне' : 'ссылка недействительна';
          ui.connBadge.className = 'badge badge-err';
        }
        return;
      }

      setConn('off');
      clearTimeout(S.reconnectTimer);
      S.reconnectTimer = setTimeout(connect, 1500);
    };

    ws.onerror = () => { /* onclose handles reconnect */ };

    ws.onmessage = (event) => {
      if (typeof event.data === 'string') {
        handleText(event.data);
      } else if (event.data instanceof ArrayBuffer) {
        handleBinary(event.data);
      }
    };
  }

  function handleText(raw) {
    let msg;
    try {
      msg = JSON.parse(raw);
    } catch {
      return;
    }
    if (!msg || typeof msg !== 'object') return;

    if (msg.type === 'error') {
      S.fatal = true;
      S.fatalShown = true;
      ui.connBadge.textContent = msg.code === 'invalid_token' ? 'ссылка устарела' : 'доступ закрыт';
      ui.connBadge.className = 'badge badge-err';
      return;
    }

    if (msg.type === 'welcome') {
      S.config = msg.config;
      S.gameMode = !!msg.config.authoritative;
      S.myId = msg.self.id;
      S.mySlot = msg.self.slot;
      S.x = msg.self.x;
      S.y = msg.self.y;
      S.mode = msg.self.mode;
      S.ptt = !!msg.self.transmitting && msg.self.canSpeak !== false;
      S.canSpeak = msg.self.canSpeak !== false;
      S.ready = true;
      if (S.gameMode) applyServerSelf(msg.self);
      configureModeButtons();
      applyPlayers(msg.players || []);
      updatePttVisual();
      if (msg.self.name) document.title = `OBSCUR · ${msg.self.name}`;
      setConn('on');
    } else if (msg.type === 'presence') {
      applyPlayers(msg.players || []);
      updatePttVisual();
    }
  }

  function handleBinary(buf) {
    // Game mode: the page is capture-only; playback happens in the SS14 client.
    if (S.gameMode) return;
    if (buf.byteLength < 6) return;
    const view = new DataView(buf);
    const slot = view.getUint16(0, true);
    const pcmBytes = buf.byteLength - 4;
    if ((pcmBytes & 1) !== 0) return;
    const pcm = new Int16Array(buf, 4, pcmBytes / 2);
    playFrame(slot, pcm);
  }

  function applyPlayers(list) {
    const next = new Map();
    const bySlot = new Map();

    for (const raw of list) {
      const p = Object.assign({}, raw);
      if (p.id === S.myId) {
        if (S.gameMode) {
          applyServerSelf(p);
        } else {
          p.x = S.x;
          p.y = S.y;
          p.mode = S.mode;
          p.transmitting = S.ptt;
          p.canSpeak = S.canSpeak;
        }
      }
      next.set(p.id, p);
      bySlot.set(p.slot, p);
      if (!S.display.has(p.id)) S.display.set(p.id, { x: p.x, y: p.y });
    }

    for (const id of Array.from(S.display.keys())) {
      if (!next.has(id)) S.display.delete(id);
    }
    for (const slot of Array.from(S.speakers.keys())) {
      if (!bySlot.has(slot)) {
        const sp = S.speakers.get(slot);
        try { sp.gain.disconnect(); } catch { /* ignore */ }
        S.speakers.delete(slot);
      }
    }
    for (const slot of Array.from(S.lastHeard.keys())) {
      if (!bySlot.has(slot)) S.lastHeard.delete(slot);
    }
    for (const slot of Array.from(S.muted)) {
      if (!bySlot.has(slot)) S.muted.delete(slot);
    }

    S.players = next;
    S.bySlot = bySlot;
    ui.roomBadge.textContent = `в эфире: ${S.players.size}`;
  }

  // --------------------------------------------------------------- player list

  function renderPlayerList(now) {
    const frag = document.createDocumentFragment();
    const entries = Array.from(S.players.values()).map((p) => {
      const isSelf = p.id === S.myId;
      const d = isSelf ? { x: S.x, y: S.y } : (S.display.get(p.id) || { x: p.x, y: p.y });
      const dist = isSelf ? 0 : Math.hypot(d.x - S.x, d.y - S.y);
      return { p, isSelf, dist };
    }).sort((a, b) => {
      if (a.isSelf !== b.isSelf) return a.isSelf ? -1 : 1;
      return a.dist - b.dist;
    });

    let heard = 0;
    for (const { p, isSelf, dist } of entries) {
      const mode = S.config.modes[p.mode] || S.config.modes[1];
      const range = playerRange(p);
      const inRange = isSelf || dist < range;
      const muted = S.muted.has(p.slot);
      const audible = !isSelf && inRange && !muted;
      if (audible) heard++;

      // Game mode has no browser playback, so the speaking indicator follows presence
      // (server-driven transmitting). Demo/combined mode keeps using received audio frames.
      const speaking = isSelf
        ? S.ptt
        : (S.gameMode
          ? (p.transmitting && p.canSpeak !== false)
          : (now - (S.lastHeard.get(p.slot) || 0) < 400));

      const li = document.createElement('li');
      li.className = 'player'
        + (isSelf ? ' me' : '')
        + (speaking ? ' speaking' : '')
        + ((!isSelf && (!inRange || muted)) ? ' inaudible' : '');

      const dot = document.createElement('span');
      dot.className = 'player-dot';
      dot.style.background = playerColor(p.slot);

      const main = document.createElement('span');
      main.className = 'player-main';

      const name = document.createElement('span');
      name.className = 'player-name';
      name.textContent = p.name + (isSelf ? ' (вы)' : '');

      const meta = document.createElement('span');
      meta.className = 'player-meta';
      meta.textContent = isSelf
        ? `${mode.title} · ${formatRange(range)} м`
        : `${mode.title} · ${dist.toFixed(1)} м`;

      main.append(name, meta);

      const state = document.createElement('span');
      if (speaking) {
        state.className = 'player-state live';
        state.textContent = 'говорит';
      } else if (isSelf) {
        state.className = 'player-state off';
        state.textContent = listenerMode ? 'слушатель' : 'молчит';
      } else if (muted) {
        state.className = 'player-state off';
        state.textContent = 'выкл';
      } else if (!inRange) {
        state.className = 'player-state off';
        state.textContent = 'далеко';
      } else {
        state.className = 'player-state';
        state.textContent = 'слышно';
      }

      li.append(dot, main, state);

      if (!isSelf) {
        const btn = document.createElement('button');
        btn.type = 'button';
        btn.className = `mute-btn${muted ? ' muted' : ''}`;
        btn.dataset.mute = String(p.slot);
        btn.title = muted ? 'Включить звук игрока' : 'Заглушить игрока';
        btn.textContent = muted ? '🔇' : '🔊';
        li.append(btn);
      }

      frag.append(li);
    }

    ui.playerList.replaceChildren(frag);
    ui.heardBadge.textContent = `слышно: ${heard}`;
    ui.heardBadge.className = `badge ${heard > 0 ? 'badge-ok' : 'badge-off'}`;
  }

  // --------------------------------------------------------------------- loop

  function frame(now) {
    ui.micMeter.style.width = `${Math.round(clamp(S.micLevel, 0, 1) * 100)}%`;

    if (now - S.lastList > 200) {
      S.lastList = now;
      renderPlayerList(now);
    }

    // If the server opens our mic (or someone starts talking) while the audio context is still
    // suspended, keep trying to resume it; it succeeds as soon as the browser allows playback.
    const ac = S.audio.ctx;
    if (ac && ac.state === 'suspended' && S.ready && now - S.lastUnlockTry > 1000) {
      S.lastUnlockTry = now;
      ac.resume().then(updateAudioHint).catch(() => {});
    }

    requestAnimationFrame(frame);
  }

  // --------------------------------------------------------------------- init

  function bindUi() {
    ui.retryMic.addEventListener('click', initMic);

    for (const btn of modeButtons) {
      btn.addEventListener('click', () => setMode(Number(btn.dataset.mode)));
    }

    ui.volume.addEventListener('input', applyMasterVolume);
    ui.hearOthers.addEventListener('change', applyMasterVolume);

    ui.playerList.addEventListener('click', (event) => {
      const btn = event.target.closest('button[data-mute]');
      if (!btn) return;
      const slot = Number(btn.dataset.mute);
      if (S.muted.has(slot)) S.muted.delete(slot);
      else S.muted.add(slot);
    });

    ui.pttBtn.addEventListener('pointerdown', (event) => {
      if (ui.pttBtn.disabled) return;
      event.preventDefault();
      try { ui.pttBtn.setPointerCapture(event.pointerId); } catch { /* ignore */ }
      setPtt(true);
    });
    const stopPtt = () => setPtt(false);
    ui.pttBtn.addEventListener('pointerup', stopPtt);
    ui.pttBtn.addEventListener('pointercancel', stopPtt);
    ui.pttBtn.addEventListener('lostpointercapture', stopPtt);
    ui.pttBtn.addEventListener('contextmenu', (event) => event.preventDefault());

    window.addEventListener('keydown', (event) => {
      if (isTypingTarget(event.target)) return;
      if (event.code === PTT_KEY) {
        if (!event.repeat) setPtt(true);
        event.preventDefault();
        return;
      }
      if (event.code === 'Digit1' || event.code === 'Numpad1') {
        setMode(0);
        event.preventDefault();
        return;
      }
      if (event.code === 'Digit2' || event.code === 'Numpad2') {
        setMode(1);
        event.preventDefault();
        return;
      }
      if (event.code === 'Digit3' || event.code === 'Numpad3') {
        setMode(2);
        event.preventDefault();
        return;
      }
    });

    window.addEventListener('keyup', (event) => {
      if (event.code === PTT_KEY) {
        setPtt(false);
        return;
      }
    });

    window.addEventListener('blur', () => {
      setPtt(false);
    });

    document.addEventListener('visibilitychange', () => {
      if (document.hidden) {
        setPtt(false);
      }
    });
  }

  function init() {
    bindUi();
    ensureAudio().then(updateAudioHint).catch(() => {});

    if (gameMode) {
      const help = document.querySelector('.stage-help');
      if (help) {
        help.innerHTML = '<span>Позиция, громкость и клавиши — из настроек игры (Options → Voice)</span>'
          + '<span>Удерживайте клавишу «Говорить» в игре</span>'
          + '<span>Режим: клавиша в игре или <kbd>1</kbd> <kbd>2</kbd> <kbd>3</kbd> здесь</span>';
      }
      // Volume is controlled by the in-game Options → Voice setting; the slider only mirrors it.
      ui.volume.disabled = true;
      const volumeLabel = $('volumeLabel');
      if (volumeLabel) volumeLabel.textContent = 'Громкость (в настройках игры)';
      applyServerVolumeUi();
    }

    if (listenerMode) {
      setMicBadge('слушатель', 'badge-ok');
      ui.micStatus.textContent = 'Режим слушателя: микрофон не используется. Двигайтесь и слушайте, кто окажется рядом.';
      ui.retryMic.classList.add('hidden');
      ui.pttBtn.disabled = true;
      const title = ui.pttBtn.querySelector('strong');
      const sub = ui.pttBtn.querySelector('small');
      if (title) title.textContent = 'Только приём';
      if (sub) sub.textContent = 'режим слушателя (?listen=1)';
    } else {
      initMic();
    }

    document.title = gameMode ? 'OBSCUR · Голосовой чат' : `OBSCUR · ${initialName}`;
    connect();
    requestAnimationFrame(frame);
  }

  init();
})();
