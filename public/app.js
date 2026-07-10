// ---------------------------------------------------------------------------
// Browser client: mic capture -> our backend WS -> Gemini, and playback back.
// ---------------------------------------------------------------------------
const callBtn = document.getElementById('callBtn');
const dot = document.getElementById('dot');
const statusText = document.getElementById('statusText');
const transcriptEl = document.getElementById('transcript');

let ws = null;
let micStream = null;
let inCtx = null;          // capture AudioContext (device rate)
let workletNode = null;
let playCtx = null;        // playback AudioContext (24kHz)
let playHead = 0;          // scheduled playback time cursor
let sources = [];          // active playback sources (for barge-in flush)
let inCall = false;

function setStatus(text, cls) {
  statusText.textContent = text;
  dot.className = 'dot' + (cls ? ' ' + cls : '');
}

// --- transcript rendering (nice-to-have) -----------------------------------
let lastRole = null;
let lastLine = null;
function addTranscript(role, text) {
  if (role !== lastRole || !lastLine) {
    lastLine = document.createElement('div');
    lastLine.className = 'line ' + (role === 'user' ? 'you' : 'marcus');
    const who = document.createElement('span');
    who.className = 'who';
    who.textContent = role === 'user' ? 'You: ' : 'Marcus: ';
    lastLine.appendChild(who);
    lastLine.appendChild(document.createElement('span'));
    transcriptEl.appendChild(lastLine);
    lastRole = role;
  }
  lastLine.lastChild.textContent += text;
  transcriptEl.scrollTop = transcriptEl.scrollHeight;
}

// --- base64 helpers ---------------------------------------------------------
function b64FromArrayBuffer(buf) {
  const bytes = new Uint8Array(buf);
  let bin = '';
  for (let i = 0; i < bytes.length; i++) bin += String.fromCharCode(bytes[i]);
  return btoa(bin);
}
function int16FromB64(b64) {
  const bin = atob(b64);
  const bytes = new Uint8Array(bin.length);
  for (let i = 0; i < bin.length; i++) bytes[i] = bin.charCodeAt(i);
  return new Int16Array(bytes.buffer);
}

// --- playback (24kHz PCM16) -------------------------------------------------
function enqueueAudio(b64) {
  if (!playCtx) return;
  const pcm = int16FromB64(b64);
  const f32 = new Float32Array(pcm.length);
  for (let i = 0; i < pcm.length; i++) f32[i] = pcm[i] / 0x8000;

  const buffer = playCtx.createBuffer(1, f32.length, 24000);
  buffer.getChannelData(0).set(f32);

  const src = playCtx.createBufferSource();
  src.buffer = buffer;
  src.connect(playCtx.destination);

  const now = playCtx.currentTime;
  if (playHead < now) playHead = now;
  src.start(playHead);
  playHead += buffer.duration;

  setStatus('Marcus is speaking…', 'speaking');
  sources.push(src);
  src.onended = () => {
    sources = sources.filter((s) => s !== src);
    if (sources.length === 0 && inCall) setStatus('Listening…', 'live');
  };
}

// Barge-in: stop everything queued immediately.
function flushPlayback() {
  for (const s of sources) {
    try { s.stop(); } catch { /* already stopped */ }
  }
  sources = [];
  if (playCtx) playHead = playCtx.currentTime;
  if (inCall) setStatus('Listening…', 'live');
}

// --- call lifecycle ---------------------------------------------------------
async function startCall() {
  callBtn.disabled = true;
  setStatus('Connecting…');
  try {
    micStream = await navigator.mediaDevices.getUserMedia({
      audio: { channelCount: 1, echoCancellation: true, noiseSuppression: true },
    });
  } catch (e) {
    setStatus('Mic permission denied.');
    callBtn.disabled = false;
    return;
  }

  playCtx = new AudioContext({ sampleRate: 24000 });
  playHead = 0;

  const proto = location.protocol === 'https:' ? 'wss' : 'ws';
  ws = new WebSocket(`${proto}://${location.host}/ws`);

  ws.onmessage = (ev) => onServerMessage(JSON.parse(ev.data));
  ws.onclose = () => { if (inCall) endCall('Connection closed.'); };
  ws.onerror = () => setStatus('Connection error.');

  ws.onopen = () => setStatus('Waiting for Marcus to pick up…');
}

async function beginMic() {
  inCtx = new AudioContext();
  await inCtx.audioWorklet.addModule('pcm-recorder-worklet.js');
  const source = inCtx.createMediaStreamSource(micStream);
  workletNode = new AudioWorkletNode(inCtx, 'pcm-recorder', {
    processorOptions: { inputSampleRate: inCtx.sampleRate },
  });
  workletNode.port.onmessage = (e) => {
    if (ws && ws.readyState === WebSocket.OPEN) {
      ws.send(JSON.stringify({ type: 'audio', data: b64FromArrayBuffer(e.data) }));
    }
  };
  source.connect(workletNode);
  // Worklet has no audible output; connecting to destination keeps it pulling.
  workletNode.connect(inCtx.destination);
}

function onServerMessage(msg) {
  switch (msg.type) {
    case 'ready':
      inCall = true;
      callBtn.disabled = false;
      callBtn.textContent = 'End call';
      callBtn.classList.add('end');
      setStatus('Listening…', 'live');
      beginMic();
      break;
    case 'audio':
      enqueueAudio(msg.data);
      break;
    case 'interrupted':
      flushPlayback();
      break;
    case 'turn_complete':
      if (sources.length === 0 && inCall) setStatus('Listening…', 'live');
      break;
    case 'transcript':
      addTranscript(msg.role, msg.text);
      break;
    case 'closed':
      endCall(msg.reason === 'time-cap' ? 'Call ended (4-minute limit).' : 'Call ended.');
      break;
    case 'error':
      endCall(msg.message || 'Error.');
      break;
  }
}

function endCall(reason) {
  inCall = false;
  flushPlayback();
  try { workletNode && workletNode.disconnect(); } catch {}
  try { micStream && micStream.getTracks().forEach((t) => t.stop()); } catch {}
  try { inCtx && inCtx.close(); } catch {}
  try { playCtx && playCtx.close(); } catch {}
  try { if (ws && ws.readyState === WebSocket.OPEN) { ws.send(JSON.stringify({ type: 'stop' })); ws.close(); } } catch {}
  ws = null; micStream = null; inCtx = null; playCtx = null; workletNode = null;
  callBtn.textContent = 'Start call';
  callBtn.classList.remove('end');
  callBtn.disabled = false;
  setStatus(reason || 'Idle');
}

callBtn.addEventListener('click', () => {
  if (inCall) endCall('Idle');
  else startCall();
});
