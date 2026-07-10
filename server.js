// ---------------------------------------------------------------------------
// Agent Ready — Voice AI POC backend
//
// Browser  <--WS-->  this Node server  <--WS-->  Gemini Live API
//
// The Gemini API key lives ONLY here. The browser never sees it. This server
// proxies audio in both directions and owns the persona + cost guardrails.
// ---------------------------------------------------------------------------
import 'dotenv/config';
import http from 'node:http';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import express from 'express';
import { WebSocketServer, WebSocket } from 'ws';
import { PERSONA } from './persona.js';

const __dirname = path.dirname(fileURLToPath(import.meta.url));

// --- config ----------------------------------------------------------------
const PORT = process.env.PORT || 3000;
const API_KEY = process.env.GEMINI_API_KEY;

// The ONLY model on this key that supports bidiGenerateContent (Live API).
const MODEL = 'models/gemini-2.5-flash-native-audio-latest';

// End-of-speech silence window (ms) before Gemini commits your turn. Lower =
// snappier, feels less laggy; too low = it may cut you off mid-sentence.
// 200ms is a good aggressive default; raise toward 400 if it interrupts you.
const SILENCE_MS = 200;

// Cost guardrails (free tier protection).
const MAX_CONCURRENT_SESSIONS = 2;
const SESSION_TIME_CAP_MS = 4 * 60 * 1000; // hard 4-minute cap per call

const GEMINI_URL =
  'wss://generativelanguage.googleapis.com/ws/' +
  'google.ai.generativelanguage.v1beta.GenerativeService.BidiGenerateContent' +
  `?key=${API_KEY}`;

if (!API_KEY) {
  console.error('FATAL: GEMINI_API_KEY missing from .env');
  process.exit(1);
}

// --- static frontend + http server -----------------------------------------
const app = express();
app.use(express.static(path.join(__dirname, 'public')));

const server = http.createServer(app);
const wss = new WebSocketServer({ server, path: '/ws' });

let activeSessions = 0;

// --- a single browser<->Gemini bridge ---------------------------------------
class Session {
  constructor(clientWs, id) {
    this.id = id;
    this.client = clientWs;
    this.gemini = null;
    this.ready = false;
    this.closed = false;

    this.log(`session open (active=${activeSessions})`);

    // Hard time cap: protects free-tier quota if a stranger hits the link.
    this.capTimer = setTimeout(() => {
      this.log('4-minute cap reached — closing');
      this.sendClient({ type: 'closed', reason: 'time-cap' });
      this.close();
    }, SESSION_TIME_CAP_MS);

    this.client.on('message', (data) => this.onClientMessage(data));
    this.client.on('close', () => this.close());
    this.client.on('error', (e) => {
      this.log(`client ws error: ${e.message}`);
      this.close();
    });

    this.connectGemini();
  }

  log(msg) {
    console.log(`[session ${this.id}] ${msg}`);
  }

  sendClient(obj) {
    if (this.client.readyState === WebSocket.OPEN) {
      this.client.send(JSON.stringify(obj));
    }
  }

  // --- open upstream Gemini connection & complete setup handshake ----------
  connectGemini() {
    this.gemini = new WebSocket(GEMINI_URL);

    this.gemini.on('open', () => {
      this.log('gemini ws open — sending setup');
      const setup = {
        setup: {
          model: MODEL,
          generationConfig: {
            responseModalities: ['AUDIO'],
          },
          systemInstruction: {
            parts: [{ text: PERSONA }],
          },
          // Ask Gemini to transcribe both sides so we can show a live
          // transcript in the browser (nice-to-have). Empty object = enable.
          inputAudioTranscription: {},
          outputAudioTranscription: {},
          // Automatic voice-activity detection / barge-in is ON by default,
          // but the default end-of-speech silence window is conservative,
          // which makes the agent feel slow to realise you've stopped talking.
          // Tighten it so turns commit fast. If it ever cuts you off
          // mid-thought, raise SILENCE_MS (e.g. 300–500).
          realtimeInputConfig: {
            automaticActivityDetection: {
              startOfSpeechSensitivity: 'START_SENSITIVITY_HIGH',
              endOfSpeechSensitivity: 'END_SENSITIVITY_HIGH',
              prefixPaddingMs: 20,
              silenceDurationMs: SILENCE_MS,
            },
          },
          // Keep a rolling window of recent conversation instead of replaying
          // the whole history each turn. Without this, long calls get slower
          // and slower as context grows; with it, latency stays flat.
          contextWindowCompression: {
            slidingWindow: {},
          },
        },
      };
      this.gemini.send(JSON.stringify(setup));
    });

    this.gemini.on('message', (data) => this.onGeminiMessage(data));

    this.gemini.on('close', (code, reason) => {
      this.log(`gemini ws closed code=${code} reason=${reason || 'n/a'}`);
      if (!this.closed) {
        this.sendClient({ type: 'closed', reason: 'gemini-closed' });
        this.close();
      }
    });

    this.gemini.on('error', (e) => {
      this.log(`gemini ws error: ${e.message}`);
      this.sendClient({ type: 'error', message: 'Upstream connection error.' });
      this.close();
    });
  }

  // --- messages coming FROM the browser ------------------------------------
  onClientMessage(data) {
    let msg;
    try {
      msg = JSON.parse(data.toString());
    } catch {
      return;
    }

    if (!this.gemini || this.gemini.readyState !== WebSocket.OPEN) return;

    switch (msg.type) {
      case 'audio':
        // Raw PCM16 @ 16kHz mono, base64. Forward as realtimeInput.
        if (msg.data) {
          this.gemini.send(
            JSON.stringify({
              realtimeInput: {
                audio: { data: msg.data, mimeType: 'audio/pcm;rate=16000' },
              },
            })
          );
        }
        break;

      case 'text':
        // Text turn (used by the no-mic smoke test). Live API accepts text
        // input via clientContent.
        if (msg.text) {
          this.gemini.send(
            JSON.stringify({
              clientContent: {
                turns: [{ role: 'user', parts: [{ text: msg.text }] }],
                turnComplete: true,
              },
            })
          );
        }
        break;

      case 'stop':
        this.close();
        break;

      default:
        break;
    }
  }

  // --- messages coming FROM Gemini -----------------------------------------
  onGeminiMessage(data) {
    let msg;
    try {
      msg = JSON.parse(data.toString());
    } catch {
      return;
    }

    if (msg.setupComplete) {
      this.ready = true;
      this.log('setupComplete received — pipeline ready');
      this.sendClient({ type: 'ready' });
      return;
    }

    const sc = msg.serverContent;
    if (sc) {
      // Barge-in: model was interrupted. Tell browser to flush playback NOW.
      if (sc.interrupted) {
        this.sendClient({ type: 'interrupted' });
      }

      // Model audio out: raw PCM16 @ 24kHz mono, base64.
      const parts = sc.modelTurn?.parts || [];
      for (const part of parts) {
        const inline = part.inlineData;
        if (inline?.data && (inline.mimeType || '').startsWith('audio/')) {
          this.sendClient({ type: 'audio', data: inline.data });
        }
      }

      // Live transcripts (nice-to-have).
      if (sc.inputTranscription?.text) {
        this.sendClient({
          type: 'transcript',
          role: 'user',
          text: sc.inputTranscription.text,
        });
      }
      if (sc.outputTranscription?.text) {
        this.sendClient({
          type: 'transcript',
          role: 'model',
          text: sc.outputTranscription.text,
        });
      }

      if (sc.turnComplete) {
        this.sendClient({ type: 'turn_complete' });
      }
      return;
    }

    if (msg.goAway) {
      this.log(`gemini goAway: ${JSON.stringify(msg.goAway)}`);
    }
  }

  // --- teardown -------------------------------------------------------------
  close() {
    if (this.closed) return;
    this.closed = true;
    clearTimeout(this.capTimer);

    try {
      if (this.gemini && this.gemini.readyState === WebSocket.OPEN) {
        this.gemini.close();
      }
    } catch { /* ignore */ }

    try {
      if (this.client.readyState === WebSocket.OPEN) this.client.close();
    } catch { /* ignore */ }

    activeSessions = Math.max(0, activeSessions - 1);
    this.log(`session closed (active=${activeSessions})`);
  }
}

// --- accept browser connections + enforce concurrency cap -------------------
let nextId = 1;
wss.on('connection', (clientWs) => {
  if (activeSessions >= MAX_CONCURRENT_SESSIONS) {
    console.log('rejecting connection — concurrency cap reached');
    clientWs.send(
      JSON.stringify({
        type: 'error',
        message: 'Server busy (max concurrent demos reached). Try again shortly.',
      })
    );
    clientWs.close();
    return;
  }
  activeSessions += 1;
  new Session(clientWs, nextId++);
});

server.listen(PORT, () => {
  console.log(`\nAgent Ready Voice POC listening on http://localhost:${PORT}`);
  console.log(`Model: ${MODEL}`);
  console.log(
    `Guardrails: ${SESSION_TIME_CAP_MS / 1000}s/call cap, ` +
      `${MAX_CONCURRENT_SESSIONS} concurrent max\n`
  );
});
