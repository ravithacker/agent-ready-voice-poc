// ---------------------------------------------------------------------------
// No-microphone smoke test.
//
// Connects to OUR backend WebSocket exactly like the browser would, waits for
// the pipeline to be ready, sends a TEXT turn instead of mic audio, and counts
// the audio bytes Gemini streams back. This proves the full round-trip
// (browser -> backend -> Gemini Live API -> backend -> browser) minus the mic.
//
// Usage:  node smoke-test.js        (server must already be running)
//   or:   PORT=3000 node smoke-test.js
// ---------------------------------------------------------------------------
import { WebSocket } from 'ws';

const PORT = process.env.PORT || 3000;
const URL = `ws://localhost:${PORT}/ws`;

const ws = new WebSocket(URL);

let audioBytes = 0;
let audioChunks = 0;
let modelTranscript = '';
let ready = false;

const fail = (m) => { console.error('SMOKE TEST FAILED:', m); process.exit(1); };
const timeout = setTimeout(() => fail('timed out after 45s'), 45000);

ws.on('open', () => console.log(`connected to backend at ${URL}`));

ws.on('message', (raw) => {
  const msg = JSON.parse(raw.toString());
  switch (msg.type) {
    case 'ready':
      ready = true;
      console.log('backend reports pipeline READY (Gemini setupComplete OK)');
      console.log('sending text turn as the "agent" caller...');
      ws.send(JSON.stringify({
        type: 'text',
        text: "Hi Marcus, this is Jordan, a local real-estate agent. I saw your house is for sale by owner — do you have a quick minute?",
      }));
      break;
    case 'audio':
      audioChunks++;
      audioBytes += Buffer.from(msg.data, 'base64').length;
      break;
    case 'transcript':
      if (msg.role === 'model') modelTranscript += msg.text;
      break;
    case 'turn_complete':
      clearTimeout(timeout);
      console.log('\n--- RESULT ---');
      console.log(`audio chunks received: ${audioChunks}`);
      console.log(`audio bytes received : ${audioBytes} (PCM16 @ 24kHz)`);
      const secs = (audioBytes / 2 / 24000).toFixed(2);
      console.log(`~= ${secs}s of spoken reply`);
      if (modelTranscript) console.log(`Marcus (transcript): ${modelTranscript.trim()}`);
      if (audioBytes > 0) {
        console.log('\nSMOKE TEST PASSED: end-to-end audio round-trip works.');
        ws.send(JSON.stringify({ type: 'stop' }));
        ws.close();
        process.exit(0);
      } else {
        fail('turn completed but no audio bytes were received');
      }
      break;
    case 'error':
    case 'closed':
      fail(`server said: ${msg.message || msg.reason}`);
      break;
  }
});

ws.on('error', (e) => fail(`ws error: ${e.message}`));
ws.on('close', () => { if (!ready) fail('closed before ready'); });
