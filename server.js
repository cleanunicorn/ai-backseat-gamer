require('dotenv').config();
const express = require('express');
const http = require('http');
const path = require('path');
const { WebSocketServer } = require('ws');
const { getPersonality, getPersonalityOrder, PERSONALITIES } = require('./src/personalities');

const PORT = parseInt(process.env.PORT || '3000', 10);

const OPENAI_BASE_URL = (process.env.OPENAI_BASE_URL || 'http://localhost:8080/v1').replace(/\/$/, '');
const OPENAI_API_KEY = process.env.OPENAI_API_KEY || 'sk-no-key';
const OPENAI_MODEL = process.env.OPENAI_MODEL || 'qwen2.5-vl-7b-instruct';

// Qwen3-TTS VoiceDesign wrapper (tts/server.py)
const TTS_BASE_URL = (process.env.TTS_BASE_URL || 'http://localhost:8180').replace(/\/$/, '');
const TTS_INSTRUCT = process.env.TTS_INSTRUCT || '';
const TTS_LANGUAGE = process.env.TTS_LANGUAGE || 'English';
const TTS_ENABLED = (process.env.TTS_ENABLED || 'true').toLowerCase() !== 'false';

const MAX_HISTORY = 6;

const app = express();
app.use(express.static(path.join(__dirname, 'public')));

app.get('/api/personalities', (_req, res) => {
  const order = getPersonalityOrder();
  res.json(order.map(key => ({
    key,
    name: PERSONALITIES[key].name,
    emoji: PERSONALITIES[key].emoji,
    color: PERSONALITIES[key].color,
  })));
});

app.get('/api/config', (_req, res) => {
  res.json({
    model: OPENAI_MODEL,
    ttsEnabled: TTS_ENABLED,
    ttsLanguage: TTS_LANGUAGE,
  });
});

const server = http.createServer(app);
const wss = new WebSocketServer({ server });

function buildSystemPrompt(personalityKey, gameContext, recentComments) {
  const p = getPersonality(personalityKey);
  let sys = `${p.system}

RULES FOR YOUR COMMENTARY:
- Keep responses to 1-2 short sentences MAX. This will be spoken aloud.
- Be specific about what you SEE in the screenshot. Reference actual UI, HP bars, enemies, inventory, etc.
- Never break character.
- Comment on what IS happening or just happened, not what they're "about to do".
- No meta commentary about being an AI or watching a stream.
- Respond with ONLY the commentary line. No quotes, no attribution.`;
  if (gameContext) {
    sys += `\n\nThe player is currently playing: ${gameContext}. Use game-specific terminology when possible.`;
  }
  return sys;
}

async function generateComment({ dataUrl, personalityKey, gameContext, recentComments }) {
  const system = buildSystemPrompt(personalityKey, gameContext, recentComments);
  const body = {
    model: OPENAI_MODEL,
    max_tokens: 256,
    temperature: 0.95,
    messages: [
      { role: 'system', content: system },
      {
        role: 'user',
        content: [
          { type: 'image_url', image_url: { url: dataUrl } },
          { type: 'text', text: 'React to the current gameplay moment. Use the image as the context' },
        ],
      },
    ],
  };

  const res = await fetch(`${OPENAI_BASE_URL}/chat/completions`, {
    method: 'POST',
    headers: {
      'Content-Type': 'application/json',
      Authorization: `Bearer ${OPENAI_API_KEY}`,
    },
    body: JSON.stringify(body),
  });

  if (!res.ok) {
    const text = await res.text();
    throw new Error(`LLM ${res.status}: ${text.slice(0, 300)}`);
  }
  const json = await res.json();
  return (json.choices?.[0]?.message?.content || '').trim();
}

async function synthesize(text) {
  const payload = { text, language: TTS_LANGUAGE };
  if (TTS_INSTRUCT) payload.instruct = TTS_INSTRUCT;

  const res = await fetch(`${TTS_BASE_URL}/tts`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify(payload),
  });

  if (!res.ok) {
    const t = await res.text();
    throw new Error(`TTS ${res.status}: ${t.slice(0, 300)}`);
  }
  const buf = Buffer.from(await res.arrayBuffer());
  return { base64: buf.toString('base64'), mime: 'audio/wav' };
}

wss.on('connection', (ws) => {
  const state = {
    personality: 'snarky',
    gameContext: '',
    history: [],
    busy: false,
  };

  const send = (obj) => {
    if (ws.readyState === ws.OPEN) ws.send(JSON.stringify(obj));
  };

  send({ type: 'hello', model: OPENAI_MODEL, ttsEnabled: TTS_ENABLED });

  ws.on('message', async (raw) => {
    let msg;
    try { msg = JSON.parse(raw.toString()); } catch { return; }

    if (msg.type === 'config') {
      if (typeof msg.personality === 'string') state.personality = msg.personality;
      if (typeof msg.gameContext === 'string') state.gameContext = msg.gameContext;
      return;
    }

    if (msg.type === 'frame') {
      if (state.busy) { send({ type: 'skipped', reason: 'busy' }); return; }
      if (!msg.dataUrl || !msg.dataUrl.startsWith('data:image/')) return;
      state.busy = true;
      const t0 = Date.now();
      try {
        const comment = await generateComment({
          dataUrl: msg.dataUrl,
          personalityKey: state.personality,
          gameContext: state.gameContext,
          recentComments: state.history,
        });
        if (!comment) { send({ type: 'skipped', reason: 'empty' }); return; }

        state.history.push(comment);
        if (state.history.length > MAX_HISTORY) state.history.shift();

        const payload = {
          type: 'comment',
          text: comment,
          personality: state.personality,
          latencyMs: Date.now() - t0,
        };

        if (TTS_ENABLED) {
          try {
            const { base64, mime } = await synthesize(comment);
            payload.audio = base64;
            payload.audioMime = mime;
          } catch (err) {
            payload.ttsError = err.message;
          }
        }

        send(payload);
      } catch (err) {
        send({ type: 'error', message: err.message });
      } finally {
        state.busy = false;
      }
    }
  });
});

server.listen(PORT, () => {
  console.log(`ai-backseat-gamer listening on http://localhost:${PORT}`);
  console.log(`LLM: ${OPENAI_BASE_URL} (${OPENAI_MODEL})`);
  console.log(`TTS: ${TTS_ENABLED ? `${TTS_BASE_URL} (qwen3-tts VoiceDesign, lang=${TTS_LANGUAGE})` : 'disabled'}`);
});
