# Voice AI Demo — real-time browser voice chat

A tiny proof-of-concept: talk to an AI over your browser mic in real time. The
AI plays **Marcus**, a for-sale-by-owner homeowner in Austin. You're a
real-estate agent trying to win his listing. You can interrupt him mid-sentence
(barge-in) and he reacts, like a real phone call.

Powered by the Google Gemini Live API. Your mic audio streams to a small Node
server, which relays it to Gemini and streams the spoken reply back.

## Run it

```bash
npm install
npm start
```

Then open **http://localhost:3000** in Chrome, click **Start call**, allow the
microphone, and start talking.

- Mic access requires `localhost` or HTTPS (browser rule). Works best in Chrome.
- Each call auto-ends after **4 minutes** (keeps API usage tiny).
- To change who the AI plays, edit `persona.js`.

## No-mic smoke test

With the server running, in a second terminal:

```bash
npm run smoke
```

This sends a typed line instead of mic audio and confirms Gemini streams spoken
audio back — proving the whole pipeline works without needing a microphone.

## How it fits together

```
Browser mic ──WebSocket──> Node server ──WebSocket──> Gemini Live API
   (playback) <────────────    (relay)   <────────────  (spoken reply)
```

The Gemini API key lives only on the server (in `.env`), never in the browser.
