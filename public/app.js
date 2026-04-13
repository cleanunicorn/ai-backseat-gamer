const els = {
  pickBtn: document.getElementById('pickBtn'),
  startBtn: document.getElementById('startBtn'),
  stopBtn: document.getElementById('stopBtn'),
  personality: document.getElementById('personality'),
  interval: document.getElementById('interval'),
  mute: document.getElementById('mute'),
  gameContext: document.getElementById('gameContext'),
  preview: document.getElementById('preview'),
  log: document.getElementById('log'),
  status: document.getElementById('status'),
  player: document.getElementById('player'),
};

let stream = null;
let ws = null;
let timer = null;
let captureCanvas = document.createElement('canvas');
const audioQueue = [];
let audioPlaying = false;

const setStatus = (text, cls = 'idle') => {
  els.status.textContent = text;
  els.status.className = `status ${cls}`;
};

async function loadPersonalities() {
  const res = await fetch('/api/personalities');
  const list = await res.json();
  els.personality.innerHTML = list
    .map(p => `<option value="${p.key}">${p.emoji} ${p.name}</option>`)
    .join('');
  els.personality.value = 'snarky';
}

function connectWS() {
  const proto = location.protocol === 'https:' ? 'wss' : 'ws';
  ws = new WebSocket(`${proto}://${location.host}`);
  ws.onopen = () => { setStatus('connected', 'ok'); sendConfig(); };
  ws.onclose = () => { setStatus('disconnected', 'err'); ws = null; setTimeout(connectWS, 1500); };
  ws.onerror = () => setStatus('ws error', 'err');
  ws.onmessage = (evt) => {
    const msg = JSON.parse(evt.data);
    if (msg.type === 'comment') onComment(msg);
    else if (msg.type === 'error') addLogError(msg.message);
    else if (msg.type === 'skipped') { /* ignore */ }
  };
}

function sendConfig() {
  if (!ws || ws.readyState !== WebSocket.OPEN) return;
  ws.send(JSON.stringify({
    type: 'config',
    personality: els.personality.value,
    gameContext: els.gameContext.value.trim(),
  }));
}

els.personality.addEventListener('change', sendConfig);
els.gameContext.addEventListener('change', sendConfig);

async function pickSource() {
  try {
    stream = await navigator.mediaDevices.getDisplayMedia({
      video: { frameRate: 15 },
      audio: false,
    });
    els.preview.srcObject = stream;
    els.startBtn.disabled = false;
    setStatus('source ready', 'ok');
    stream.getVideoTracks()[0].addEventListener('ended', stopCapture);
  } catch (err) {
    setStatus(`pick failed: ${err.message}`, 'err');
  }
}

function captureFrame() {
  if (!stream) return null;
  const track = stream.getVideoTracks()[0];
  const settings = track.getSettings();
  const w = Math.min(settings.width || 1280, 1280);
  const scale = w / (settings.width || w);
  const h = Math.round((settings.height || 720) * scale);
  captureCanvas.width = w;
  captureCanvas.height = h;
  const ctx = captureCanvas.getContext('2d');
  ctx.drawImage(els.preview, 0, 0, w, h);
  return captureCanvas.toDataURL('image/jpeg', 0.7);
}

function tick() {
  if (!ws || ws.readyState !== WebSocket.OPEN) return;
  const dataUrl = captureFrame();
  if (!dataUrl) return;
  ws.send(JSON.stringify({ type: 'frame', dataUrl }));
  setStatus('thinking…', 'busy');
}

function startCapture() {
  if (!stream) return;
  const secs = Math.max(2, parseInt(els.interval.value, 10) || 8);
  sendConfig();
  tick();
  timer = setInterval(tick, secs * 1000);
  els.startBtn.disabled = true;
  els.stopBtn.disabled = false;
}

function stopCapture() {
  if (timer) { clearInterval(timer); timer = null; }
  if (stream) { stream.getTracks().forEach(t => t.stop()); stream = null; }
  els.preview.srcObject = null;
  els.startBtn.disabled = true;
  els.stopBtn.disabled = true;
  setStatus('stopped', 'idle');
}

function onComment(msg) {
  setStatus(`ok (${msg.latencyMs}ms)`, 'ok');
  const li = document.createElement('li');
  li.innerHTML = `<div class="text"></div><div class="meta"></div>`;
  li.querySelector('.text').textContent = msg.text;
  li.querySelector('.meta').textContent =
    `${msg.personality} · ${msg.latencyMs}ms${msg.ttsError ? ' · tts: ' + msg.ttsError : ''}`;
  els.log.prepend(li);

  if (msg.audio && !els.mute.checked) {
    audioQueue.push({ base64: msg.audio, mime: msg.audioMime });
    drainAudio();
  }
}

function addLogError(text) {
  setStatus('error', 'err');
  const li = document.createElement('li');
  li.className = 'err';
  li.textContent = text;
  els.log.prepend(li);
}

function drainAudio() {
  if (audioPlaying || audioQueue.length === 0) return;
  const { base64, mime } = audioQueue.shift();
  audioPlaying = true;
  const src = `data:${mime};base64,${base64}`;
  els.player.src = src;
  els.player.play().catch(err => {
    audioPlaying = false;
    addLogError(`audio: ${err.message}`);
  });
  els.player.onended = () => { audioPlaying = false; drainAudio(); };
}

els.pickBtn.addEventListener('click', pickSource);
els.startBtn.addEventListener('click', startCapture);
els.stopBtn.addEventListener('click', stopCapture);

loadPersonalities().then(connectWS);
