let NOTE_NAMES = ['C', 'C#', 'D', 'D#', 'E', 'F', 'F#', 'G', 'G#', 'A', 'A#', 'B'];
let IS_BLACK_KEY = [false, true, false, true, false, false, true, false, true, false, true, false];
let SCALES = {};
let DEFAULTS = {};
let params = {};

let audioCtx = null;
let processedBuffer = null;
let sourceNode = null;
let isPlaying = false;
let loopEnabled = true;
let playStartTime = 0;
let playOffset = 0;

let isRecording = false;
let micStream = null;
let micSource = null;
let recAnalyser = null;
let recProcessor = null;
let recChunks = [];
let recTimer = null;
let recStartTs = 0;
let liveAnalyserBuf = null;
let liveRecHistory = [];
let liveRecLatest = null;
let liveRecPeaks = [];
let liveMedianBuf = [0, 0, 0];
let liveMedianIdx = 0;
let liveLockedMidi = null;
let liveCenterMidi = 64;
let lastLiveSampleTs = 0;

let telemetry = null;
let waveformPeaks = null;
let clipDuration = 0;
let processDebounce = null;
let processInFlight = false;
let processQueued = false;
let hasUploadedAudio = false;

const el = {
  statusDot: document.getElementById('statusDot'),
  btnBypass: document.getElementById('btnBypass'),
  bypassLabel: document.getElementById('bypassLabel'),

  btnRecord: document.getElementById('btnRecord'),
  recordLabel: document.getElementById('recordLabel'),
  btnPlay: document.getElementById('btnPlay'),
  playIcon: document.getElementById('playIcon'),
  playLabel: document.getElementById('playLabel'),
  btnStop: document.getElementById('btnStop'),
  btnLoop: document.getElementById('btnLoop'),
  audioFileInput: document.getElementById('audioFileInput'),
  btnExportWav: document.getElementById('btnExportWav'),

  waveformCanvas: document.getElementById('waveformCanvas'),

  pitchCanvas: document.getElementById('pitchCanvas'),
  inputNoteReadout: document.getElementById('inputNoteReadout'),
  targetNoteReadout: document.getElementById('targetNoteReadout'),

  keySelect: document.getElementById('keySelect'),
  scaleSelect: document.getElementById('scaleSelect'),
  btnAutoKey: document.getElementById('btnAutoKey'),
  btnScaleAll: document.getElementById('btnScaleAll'),
};

function ensureAudioCtx() {
  if (!audioCtx) {
    const AC = window.AudioContext || window.webkitAudioContext;
    audioCtx = new AC();
  }
  if (audioCtx.state === 'suspended') audioCtx.resume();
  return audioCtx;
}

function midiToNoteName(midi) {
  if (!Number.isFinite(midi) || midi <= 0) return '--';
  const r = Math.round(midi);
  const pc = ((r % 12) + 12) % 12;
  const oct = Math.floor(r / 12) - 1;
  return `${NOTE_NAMES[pc]}${oct}`;
}

function formatTime(sec) {
  if (!Number.isFinite(sec) || sec < 0) sec = 0;
  const m = Math.floor(sec / 60);
  const rem = sec - m * 60;
  const s = Math.floor(rem);
  const t = Math.floor((rem - s) * 10);
  return `${m}:${String(s).padStart(2, '0')}.${t}`;
}

function buildScaleMask(root, scaleId) {
  const sc = SCALES[scaleId] || SCALES.minor;
  const mask = new Array(12).fill(false);
  if (sc && sc.intervals) {
    for (const iv of sc.intervals) mask[(root + iv) % 12] = true;
  }
  return mask;
}

function nearestScaleMidi(midi, mask, lockedMidi) {
  if (!mask || !mask.some(Boolean)) return Math.round(midi);
  const base = Math.round(midi);
  let best = base;
  let bestDist = 1e9;
  for (let off = -12; off <= 12; off++) {
    const cand = base + off;
    const pc = ((cand % 12) + 12) % 12;
    if (mask[pc]) {
      const d = Math.abs(midi - cand);
      if (d < bestDist) { bestDist = d; best = cand; }
    }
  }
  if (lockedMidi !== null) {
    const lpc = ((lockedMidi % 12) + 12) % 12;
    if (mask[lpc] && best !== lockedMidi && Math.abs(midi - lockedMidi) <= bestDist + 0.24) {
      return lockedMidi;
    }
  }
  return best;
}

function formatParamValue(key, val) {
  const n = Number(val);
  switch (key) {
    case 'refA4': return `${n.toFixed(n % 1 === 0 ? 0 : 1)} Hz`;
    case 'retuneSpeed': return `${Math.round(n)} ms`;
    case 'noteClarity':
    case 'robotLock':
    case 'correctionAmount':
      return `${Math.round(n)}%`;
    case 'detuneCents':
      return `${n > 0 ? '+' : ''}${Math.round(n)}c`;
    case 'transpose':
      return `${n > 0 ? '+' : ''}${Math.round(n)} st`;
    case 'formantShift':
      return `${n > 0 ? '+' : ''}${n.toFixed(2).replace(/\.00$/, '.0')} st`;
    default: return String(val);
  }
}

function paintRange(input) {
  const min = parseFloat(input.min);
  const max = parseFloat(input.max);
  const val = parseFloat(input.value);
  const pct = max > min ? ((val - min) / (max - min)) * 100 : 0;
  input.style.background = `linear-gradient(90deg, rgba(34,211,238,0.58) 0%, rgba(34,211,238,0.58) ${pct}%, #0a101b ${pct}%, #0a101b 100%)`;
}

function sampleLiveRecordingPitch() {
  if (!isRecording || !recAnalyser || !audioCtx) return;
  const now = performance.now();
  if (now - lastLiveSampleTs < 25) return;
  lastLiveSampleTs = now;

  if (!liveAnalyserBuf || liveAnalyserBuf.length !== recAnalyser.fftSize) {
    liveAnalyserBuf = new Float32Array(recAnalyser.fftSize);
  }
  recAnalyser.getFloatTimeDomainData(liveAnalyserBuf);

  const buf = liveAnalyserBuf;
  const len = buf.length;
  let sumSq = 0;
  let peak = 0;
  let zc = 0;
  for (let i = 0; i < len; i++) {
    const v = buf[i];
    sumSq += v * v;
    const a = Math.abs(v);
    if (a > peak) peak = a;
    if (i > 0 && buf[i - 1] * v < 0) zc++;
  }
  const rms = Math.sqrt(sumSq / len);
  const rmsDb = rms > 1e-7 ? 20 * Math.log10(rms) : -120;
  const zcr = zc / len;

  liveRecPeaks.push(Math.min(1, peak * 1.6));
  if (liveRecPeaks.length > 240) liveRecPeaks.shift();

  let frame = { dm: 0, cm: 0, v: false };
  const sr = audioCtx.sampleRate;
  const maxZcr = 4400 / sr;

  if (rmsDb > -48 && zcr < maxZcr) {
    const yinSr = sr * 0.5;
    const dLen = len >> 1;
    const dec = new Float32Array(dLen);
    for (let i = 0; i < dLen; i++) dec[i] = 0.5 * (buf[i * 2] + buf[i * 2 + 1]);

    const tauMin = Math.max(8, Math.floor(yinSr / 1000));
    const tauMax = Math.min(420, Math.ceil(yinSr / 65));
    const W = Math.min(380, dLen - tauMax - 2);
    const cmndf = new Float32Array(tauMax + 2);
    cmndf[0] = 1;
    let runSum = 0;
    for (let tau = 1; tau <= tauMax; tau++) {
      let s = 0;
      for (let j = 0; j < W; j++) {
        const d = dec[j] - dec[j + tau];
        s += d * d;
      }
      runSum += s;
      cmndf[tau] = runSum > 1e-12 ? (s * tau) / runSum : 1;
    }

    let tauEst = -1;
    for (let tau = tauMin; tau < tauMax; tau++) {
      if (cmndf[tau] < 0.16) {
        while (tau + 1 < tauMax && cmndf[tau + 1] < cmndf[tau]) tau++;
        tauEst = tau;
        break;
      }
    }

    if (tauEst > 1 && tauEst < tauMax) {
      const s0 = cmndf[tauEst - 1], s1 = cmndf[tauEst], s2 = cmndf[tauEst + 1];
      const denom = 2 * (2 * s1 - s2 - s0);
      let betterTau = tauEst;
      if (Math.abs(denom) > 1e-9) {
        const delta = (s2 - s0) / denom;
        if (Math.abs(delta) < 1) betterTau = tauEst + delta;
      }
      const freq = yinSr / betterTau;
      if (Number.isFinite(freq) && freq >= 65 && freq <= 1000) {
        let rawMidi = 69 + 12 * Math.log2(freq / (params.refA4 || 440));
        liveMedianBuf[liveMedianIdx] = rawMidi;
        liveMedianIdx = (liveMedianIdx + 1) % 3;
        const sorted = [...liveMedianBuf].sort((a, b) => a - b);
        if (sorted[1] > 20 && Math.abs(rawMidi - sorted[1]) > 5) rawMidi = sorted[1];

        const targetMidi = nearestScaleMidi(rawMidi, params.scaleMask, liveLockedMidi);
        liveLockedMidi = targetMidi;
        const corr = (params.correctionAmount ?? 90) / 100;
        const outMidi = params.enabled ? (rawMidi + (targetMidi - rawMidi) * corr) : rawMidi;

        frame = { dm: rawMidi, cm: outMidi, v: true };

        if (Math.abs(rawMidi - liveCenterMidi) > 4.5) {
          liveCenterMidi += (rawMidi - liveCenterMidi) * 0.1;
        } else {
          liveCenterMidi += (rawMidi - liveCenterMidi) * 0.025;
        }
      }
    }
  } else {
    liveLockedMidi = null;
  }

  liveRecLatest = frame;
  liveRecHistory.push(frame);
  if (liveRecHistory.length > 200) liveRecHistory.shift();
}

function encodeMonoWavBase64(samples, sampleRate) {
  const len = samples.length;
  const dataSize = len * 2;
  const buf = new ArrayBuffer(44 + dataSize);
  const v = new DataView(buf);
  const str = (off, s) => { for (let i = 0; i < s.length; i++) v.setUint8(off + i, s.charCodeAt(i)); };

  str(0, 'RIFF');
  v.setUint32(4, 36 + dataSize, true);
  str(8, 'WAVE');
  str(12, 'fmt ');
  v.setUint32(16, 16, true);
  v.setUint16(20, 1, true);
  v.setUint16(22, 1, true);
  v.setUint32(24, sampleRate, true);
  v.setUint32(28, sampleRate * 2, true);
  v.setUint16(32, 2, true);
  v.setUint16(34, 16, true);
  str(36, 'data');
  v.setUint32(40, dataSize, true);

  let pos = 44;
  for (let i = 0; i < len; i++) {
    const s = Math.max(-1, Math.min(1, samples[i]));
    v.setInt16(pos, s < 0 ? s * 0x8000 : s * 0x7fff, true);
    pos += 2;
  }

  const bytes = new Uint8Array(buf);
  let binary = '';
  const chunk = 0x8000;
  for (let i = 0; i < bytes.length; i += chunk) {
    binary += String.fromCharCode.apply(null, bytes.subarray(i, i + chunk));
  }
  return btoa(binary);
}

async function runBackendProcess(wavBase64 = null, autoPlay = false) {
  if (!wavBase64 && !hasUploadedAudio) return;
  if (processInFlight) {
    if (!wavBase64) processQueued = true;
    return;
  }
  processInFlight = true;

  try {
    const body = { params };
    if (wavBase64) body.wavBase64 = wavBase64;

    const resp = await fetch('/api/process', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(body),
    });
    const data = await resp.json();
    if (!resp.ok || !data.ok) {
      throw new Error(data.error || 'Processing failed');
    }

    hasUploadedAudio = true;
    telemetry = data.telemetry;
    clipDuration = telemetry.duration || 0;

    if (data.appliedKey && params.autoKey) {
      params.rootNote = data.appliedKey.rootNote;
      params.scaleId = data.appliedKey.scaleId;
      params.scaleMask = [...data.appliedKey.scaleMask];
      syncControlsFromParams();
    }

    const audioResp = await fetch(data.audioUrl);
    const arrayBuf = await audioResp.arrayBuffer();
    const ctx = ensureAudioCtx();
    const decoded = await ctx.decodeAudioData(arrayBuf);

    const wasPlaying = isPlaying;
    const prevPos = getPlaybackPos();
    processedBuffer = decoded;
    clipDuration = decoded.duration;
    computeWaveformPeaks(decoded);

    if (autoPlay) {
      play(0);
    } else if (wasPlaying) {
      play(prevPos % decoded.duration);
    }
    syncUI();
  } catch (err) {
    console.error(err);
  } finally {
    processInFlight = false;
    if (processQueued) {
      processQueued = false;
      runBackendProcess(null, false);
    }
  }
}

function scheduleReprocess() {
  if (!hasUploadedAudio) return;
  if (processDebounce) clearTimeout(processDebounce);
  processDebounce = setTimeout(() => runBackendProcess(null, false), 140);
}

function stopSource() {
  if (sourceNode) {
    try {
      sourceNode.onended = null;
      sourceNode.stop();
      sourceNode.disconnect();
    } catch (_) {}
    sourceNode = null;
  }
}

function getPlaybackPos() {
  if (!processedBuffer) return 0;
  if (!isPlaying || !audioCtx) return playOffset;
  const elapsed = audioCtx.currentTime - playStartTime;
  const dur = processedBuffer.duration;
  if (dur <= 0) return 0;
  return loopEnabled ? (elapsed % dur) : Math.min(dur, elapsed);
}

function play(fromSec = null) {
  if (!processedBuffer) return;
  const ctx = ensureAudioCtx();
  stopSource();

  const dur = processedBuffer.duration;
  if (fromSec !== null) {
    playOffset = Math.max(0, Math.min(dur - 0.01, fromSec));
  } else if (playOffset >= dur - 0.02) {
    playOffset = 0;
  }

  const src = ctx.createBufferSource();
  src.buffer = processedBuffer;
  src.loop = loopEnabled;
  src.connect(ctx.destination);
  src.onended = () => {
    if (sourceNode === src && !loopEnabled && isPlaying) {
      isPlaying = false;
      playOffset = 0;
      sourceNode = null;
      syncUI();
    }
  };
  src.start(0, playOffset);
  sourceNode = src;
  playStartTime = ctx.currentTime - playOffset;
  isPlaying = true;
  syncUI();
}

function pause() {
  if (!isPlaying) return;
  playOffset = getPlaybackPos();
  stopSource();
  isPlaying = false;
  syncUI();
}

function stopPlayback() {
  stopSource();
  isPlaying = false;
  playOffset = 0;
  syncUI();
}

async function startRecording() {
  stopPlayback();
  const ctx = ensureAudioCtx();
  micStream = await navigator.mediaDevices.getUserMedia({
    audio: { echoCancellation: false, noiseSuppression: false, autoGainControl: false, channelCount: 1 },
    video: false,
  });
  micSource = ctx.createMediaStreamSource(micStream);

  recAnalyser = ctx.createAnalyser();
  recAnalyser.fftSize = 2048;

  recChunks = [];
  liveRecHistory = [];
  liveRecLatest = null;
  liveRecPeaks = [];
  liveLockedMidi = null;
  liveMedianBuf = [0, 0, 0];

  recProcessor = ctx.createScriptProcessor(4096, 1, 1);
  recProcessor.onaudioprocess = (e) => {
    if (!isRecording) return;
    const ch = e.inputBuffer.getChannelData(0);
    recChunks.push(new Float32Array(ch));
  };
  const silentSink = ctx.createGain();
  silentSink.gain.value = 0;
  micSource.connect(recAnalyser);
  micSource.connect(recProcessor);
  recProcessor.connect(silentSink);
  silentSink.connect(ctx.destination);

  isRecording = true;
  recStartTs = performance.now();
  recTimer = setInterval(() => {
    el.recordLabel.textContent = `Stop (${formatTime((performance.now() - recStartTs) / 1000)})`;
  }, 60);
  syncUI();
}

async function stopRecording() {
  if (!isRecording) return;
  isRecording = false;
  if (recTimer) { clearInterval(recTimer); recTimer = null; }
  if (recAnalyser) { try { recAnalyser.disconnect(); } catch (_) {} recAnalyser = null; }
  if (recProcessor) { try { recProcessor.disconnect(); } catch (_) {} recProcessor = null; }
  if (micSource) { try { micSource.disconnect(); } catch (_) {} micSource = null; }
  if (micStream) { micStream.getTracks().forEach((t) => t.stop()); micStream = null; }

  const total = recChunks.reduce((a, c) => a + c.length, 0);
  if (total > 0 && audioCtx) {
    const merged = new Float32Array(total);
    let off = 0;
    for (const c of recChunks) { merged.set(c, off); off += c.length; }
    recChunks = [];

    const wavB64 = encodeMonoWavBase64(merged, audioCtx.sampleRate);
    await runBackendProcess(wavB64, true);
  }
  syncUI();
}

function computeWaveformPeaks(buffer) {
  const raw = buffer.getChannelData(0);
  const nBins = 240;
  const peaks = new Float32Array(nBins);
  const step = Math.max(1, Math.floor(raw.length / nBins));
  let maxP = 0.01;
  for (let i = 0; i < nBins; i++) {
    let m = 0;
    const s = i * step;
    const e = Math.min(raw.length, s + step);
    for (let j = s; j < e; j += 2) {
      const v = Math.abs(raw[j]);
      if (v > m) m = v;
    }
    peaks[i] = m;
    if (m > maxP) maxP = m;
  }
  const scale = 1 / Math.max(0.2, maxP);
  for (let i = 0; i < nBins; i++) peaks[i] = Math.min(1, peaks[i] * scale);
  waveformPeaks = peaks;
}

function drawWaveform(posSec) {
  const canvas = el.waveformCanvas;
  const rect = canvas.getBoundingClientRect();
  const dpr = Math.min(window.devicePixelRatio || 1, 2);
  if (canvas.width !== Math.round(rect.width * dpr)) {
    canvas.width = Math.round(rect.width * dpr);
    canvas.height = Math.round(rect.height * dpr);
  }
  const ctx = canvas.getContext('2d');
  const w = rect.width;
  const h = rect.height;
  if (!w || !h) return;

  ctx.save();
  ctx.scale(dpr, dpr);
  ctx.fillStyle = '#0a0f18';
  ctx.fillRect(0, 0, w, h);

  ctx.strokeStyle = 'rgba(148, 163, 184, 0.15)';
  ctx.beginPath();
  ctx.moveTo(0, h * 0.5);
  ctx.lineTo(w, h * 0.5);
  ctx.stroke();

  if (isRecording && liveRecPeaks.length > 0) {
    const bw = w / 240;
    const startIdx = Math.max(0, 240 - liveRecPeaks.length);
    for (let i = 0; i < liveRecPeaks.length; i++) {
      const x = (startIdx + i) * bw;
      const amp = Math.max(0.04, liveRecPeaks[i]) * (h * 0.44);
      ctx.fillStyle = '#ef4444';
      ctx.fillRect(x + 0.5, h * 0.5 - amp, Math.max(1, bw - 1), amp * 2);
    }
  } else if (waveformPeaks && clipDuration > 0) {
    const frac = Math.max(0, Math.min(1, posSec / clipDuration));
    const playX = frac * w;
    const bw = w / waveformPeaks.length;
    for (let i = 0; i < waveformPeaks.length; i++) {
      const x = i * bw;
      const amp = Math.max(0.04, waveformPeaks[i]) * (h * 0.44);
      ctx.fillStyle = x <= playX ? '#22d3ee' : 'rgba(148, 163, 184, 0.36)';
      ctx.fillRect(x + 0.5, h * 0.5 - amp, Math.max(1, bw - 1), amp * 2);
    }
    ctx.strokeStyle = '#f8fafc';
    ctx.lineWidth = 1.6;
    ctx.beginPath();
    ctx.moveTo(playX, 0);
    ctx.lineTo(playX, h);
    ctx.stroke();
  }
  ctx.restore();
}

function findTelemetryFrame(posSec) {
  if (!telemetry || !telemetry.frames || telemetry.frames.length === 0) return null;
  const frames = telemetry.frames;
  let lo = 0, hi = frames.length - 1;
  while (lo < hi) {
    const mid = (lo + hi) >> 1;
    if (frames[mid].t < posSec) lo = mid + 1;
    else hi = mid;
  }
  return { idx: lo, frame: frames[lo] };
}

function drawPitchTracker(posSec) {
  const canvas = el.pitchCanvas;
  const rect = canvas.getBoundingClientRect();
  const dpr = Math.min(window.devicePixelRatio || 1, 2);
  if (canvas.width !== Math.round(rect.width * dpr)) {
    canvas.width = Math.round(rect.width * dpr);
    canvas.height = Math.round(rect.height * dpr);
  }
  const ctx = canvas.getContext('2d');
  const w = rect.width;
  const h = rect.height;
  if (!w || !h) return;

  ctx.save();
  ctx.scale(dpr, dpr);
  ctx.fillStyle = '#090d14';
  ctx.fillRect(0, 0, w, h);

  const axisW = 44;
  const plotW = w - axisW;
  const span = 20;

  let centerMidi = isRecording ? liveCenterMidi : 64;
  if (!isRecording && telemetry && telemetry.frames) {
    let sum = 0, cnt = 0;
    for (const f of telemetry.frames) {
      if (f.v && f.dm > 24 && f.dm < 100) { sum += f.dm; cnt++; }
    }
    if (cnt > 0) centerMidi = sum / cnt;
  }

  const minMidi = centerMidi - span * 0.5;
  const maxMidi = centerMidi + span * 0.5;
  const midiToY = (m) => h - ((m - minMidi) / (maxMidi - minMidi)) * h;
  const rowH = h / span;
  const mask = params.scaleMask || new Array(12).fill(true);

  for (let m = Math.floor(minMidi); m <= Math.ceil(maxMidi); m++) {
    const pc = ((m % 12) + 12) % 12;
    const inScale = mask[pc];
    const isRoot = pc === params.rootNote;
    const yC = midiToY(m);
    const yT = yC - rowH * 0.5;

    if (isRoot && inScale) {
      ctx.fillStyle = 'rgba(34, 211, 238, 0.12)';
      ctx.fillRect(axisW, yT, plotW, rowH);
    } else if (inScale) {
      ctx.fillStyle = 'rgba(34, 211, 238, 0.045)';
      ctx.fillRect(axisW, yT, plotW, rowH);
    } else if (IS_BLACK_KEY[pc]) {
      ctx.fillStyle = 'rgba(0, 0, 0, 0.25)';
      ctx.fillRect(axisW, yT, plotW, rowH);
    }

    ctx.strokeStyle = isRoot ? 'rgba(34, 211, 238, 0.34)' : inScale ? 'rgba(148, 163, 184, 0.14)' : 'rgba(148, 163, 184, 0.04)';
    ctx.beginPath();
    ctx.moveTo(axisW, yC);
    ctx.lineTo(w, yC);
    ctx.stroke();

    ctx.fillStyle = IS_BLACK_KEY[pc] ? '#111827' : '#1b2434';
    ctx.fillRect(0, yT + 0.5, axisW - 2, Math.max(1, rowH - 1));
    if (inScale) {
      ctx.fillStyle = isRoot ? '#22d3ee' : '#10b981';
      ctx.fillRect(axisW - 5, yT + 1, 3, Math.max(2, rowH - 2));
    }

    ctx.fillStyle = isRoot ? '#67e8f9' : inScale ? '#cbd5e1' : '#475569';
    ctx.font = '10px ui-monospace, SFMono-Regular, Menlo, monospace';
    ctx.textAlign = 'right';
    ctx.textBaseline = 'middle';
    ctx.fillText(midiToNoteName(m), axisW - 8, yC);
  }

  const drawCurves = (frames, xMapper) => {
    const strokeTrace = (getter, color, width, dashed) => {
      ctx.save();
      ctx.beginPath();
      ctx.rect(axisW, 0, plotW, h);
      ctx.clip();
      ctx.strokeStyle = color;
      ctx.lineWidth = width;
      ctx.lineJoin = 'round';
      if (dashed) ctx.setLineDash([4, 4]);
      ctx.beginPath();
      let drawing = false;
      let prevM = 0;
      for (let i = 0; i < frames.length; i++) {
        const f = frames[i];
        const m = getter(f);
        if (!f.v || m <= 12 || (drawing && Math.abs(m - prevM) > 10)) {
          drawing = false;
          continue;
        }
        const x = xMapper(f, i);
        const y = midiToY(m);
        if (!drawing) { ctx.moveTo(x, y); drawing = true; }
        else ctx.lineTo(x, y);
        prevM = m;
      }
      ctx.stroke();
      ctx.restore();
    };
    strokeTrace((f) => f.dm, 'rgba(251, 191, 36, 0.85)', 1.8, true);
    strokeTrace((f) => f.cm, '#22d3ee', 2.5, false);
  };

  if (isRecording && liveRecHistory.length > 1) {
    const maxPts = 200;
    const stepX = plotW / (maxPts - 1);
    const offsetX = axisW + (maxPts - liveRecHistory.length) * stepX;
    drawCurves(liveRecHistory, (_, i) => offsetX + i * stepX);

    const last = liveRecHistory[liveRecHistory.length - 1];
    if (last.v && last.cm > 12) {
      ctx.fillStyle = '#fbbf24';
      ctx.beginPath();
      ctx.arc(w - 4, midiToY(last.dm), 3.2, 0, Math.PI * 2);
      ctx.fill();
      ctx.fillStyle = '#22d3ee';
      ctx.beginPath();
      ctx.arc(w - 4, midiToY(last.cm), 4.5, 0, Math.PI * 2);
      ctx.fill();
    }
  } else if (telemetry && telemetry.frames && telemetry.frames.length > 1 && clipDuration > 0) {
    const tToX = (t) => axisW + (t / clipDuration) * plotW;
    drawCurves(telemetry.frames, (f) => tToX(f.t));

    const px = tToX(posSec);
    ctx.strokeStyle = 'rgba(248, 250, 252, 0.85)';
    ctx.lineWidth = 1.5;
    ctx.beginPath();
    ctx.moveTo(px, 0);
    ctx.lineTo(px, h);
    ctx.stroke();
  }

  ctx.restore();
}

function updatePitchMonitor(posSec) {
  let f = null;
  if (isRecording) {
    f = liveRecLatest;
  } else if (isPlaying) {
    const hit = findTelemetryFrame(posSec);
    f = hit ? hit.frame : null;
  }

  if (f && f.v && f.dm > 0) {
    el.inputNoteReadout.textContent = midiToNoteName(f.dm);
    el.targetNoteReadout.textContent = midiToNoteName(f.cm);
  } else {
    el.inputNoteReadout.textContent = '--';
    el.targetNoteReadout.textContent = '--';
  }
}

function syncUI() {
  const hasClip = Boolean(processedBuffer);
  el.btnPlay.disabled = !hasClip || isRecording;
  el.btnStop.disabled = !hasClip || isRecording;
  el.btnExportWav.disabled = !hasClip || isRecording;

  const autoOn = Boolean(params.autoKey);
  el.btnAutoKey.classList.toggle('active', autoOn);
  el.btnAutoKey.textContent = autoOn ? 'Auto Key: ON' : 'Auto Key: OFF';

  el.btnRecord.classList.toggle('recording', isRecording);
  if (!isRecording) el.recordLabel.textContent = 'Record';

  el.playIcon.innerHTML = isPlaying ? '&#10074;&#10074;' : '&#9654;';
  el.playLabel.textContent = isPlaying ? 'Pause' : 'Play';
  el.btnLoop.classList.toggle('active', loopEnabled);

  const on = Boolean(params.enabled);
  el.btnBypass.classList.toggle('active', on);
  el.btnBypass.classList.toggle('bypassed', !on);
  el.bypassLabel.textContent = on ? 'Autotune On' : 'Bypassed';

  el.statusDot.classList.toggle('rec', isRecording);
  el.statusDot.classList.toggle('live', !isRecording && isPlaying);
}

function syncControlsFromParams() {
  el.keySelect.value = String(params.rootNote);
  el.scaleSelect.value = params.scaleId || 'minor';
  document.querySelectorAll('[data-param]').forEach((input) => {
    const k = input.dataset.param;
    if (params[k] === undefined) return;
    input.value = String(params[k]);
    paintRange(input);
    const out = document.getElementById(`val_${k}`);
    if (out) out.textContent = formatParamValue(k, params[k]);
  });
  syncUI();
}

async function init() {
  const res = await fetch('/api/scales');
  const cfg = await res.json();
  NOTE_NAMES = cfg.noteNames;
  IS_BLACK_KEY = cfg.isBlackKey;
  SCALES = cfg.scales;
  DEFAULTS = cfg.defaults;
  params = { ...DEFAULTS, scaleMask: [...DEFAULTS.scaleMask] };

  NOTE_NAMES.forEach((name, idx) => {
    const opt = document.createElement('option');
    opt.value = String(idx);
    opt.textContent = name;
    el.keySelect.appendChild(opt);
  });
  for (const [id, sc] of Object.entries(SCALES)) {
    if (id === 'custom') continue;
    const opt = document.createElement('option');
    opt.value = id;
    opt.textContent = sc.name;
    el.scaleSelect.appendChild(opt);
  }

  document.querySelectorAll('[data-param]').forEach((input) => {
    const k = input.dataset.param;
    input.addEventListener('input', () => {
      params[k] = parseFloat(input.value);
      paintRange(input);
      const out = document.getElementById(`val_${k}`);
      if (out) out.textContent = formatParamValue(k, params[k]);
      scheduleReprocess();
    });
    input.addEventListener('dblclick', () => {
      if (DEFAULTS[k] !== undefined) {
        params[k] = DEFAULTS[k];
        input.value = String(DEFAULTS[k]);
        paintRange(input);
        const out = document.getElementById(`val_${k}`);
        if (out) out.textContent = formatParamValue(k, params[k]);
        scheduleReprocess();
      }
    });
  });

  el.keySelect.addEventListener('change', () => {
    params.autoKey = false;
    params.rootNote = parseInt(el.keySelect.value, 10);
    params.scaleMask = buildScaleMask(params.rootNote, params.scaleId);
    syncUI();
    scheduleReprocess();
  });

  el.scaleSelect.addEventListener('change', () => {
    params.autoKey = false;
    params.scaleId = el.scaleSelect.value;
    params.scaleMask = buildScaleMask(params.rootNote, params.scaleId);
    syncUI();
    scheduleReprocess();
  });

  el.btnAutoKey.addEventListener('click', () => {
    params.autoKey = !params.autoKey;
    if (params.autoKey && telemetry && telemetry.detected) {
      params.rootNote = telemetry.suggestedRoot;
      params.scaleId = telemetry.suggestedScaleId;
      params.scaleMask = buildScaleMask(params.rootNote, params.scaleId);
      syncControlsFromParams();
      scheduleReprocess();
    } else {
      syncUI();
    }
  });

  el.btnScaleAll.addEventListener('click', () => {
    params.autoKey = false;
    params.scaleId = 'chromatic';
    params.scaleMask = new Array(12).fill(true);
    syncControlsFromParams();
    scheduleReprocess();
  });

  el.btnBypass.addEventListener('click', () => {
    params.enabled = !params.enabled;
    syncUI();
    scheduleReprocess();
  });

  el.btnRecord.addEventListener('click', () => {
    if (isRecording) stopRecording();
    else startRecording().catch((err) => alert(`Microphone error: ${err.message}`));
  });

  el.btnPlay.addEventListener('click', () => {
    if (isPlaying) pause();
    else play();
  });

  el.btnStop.addEventListener('click', stopPlayback);

  el.btnLoop.addEventListener('click', () => {
    loopEnabled = !loopEnabled;
    if (sourceNode) sourceNode.loop = loopEnabled;
    syncUI();
  });

  el.audioFileInput.addEventListener('change', async (e) => {
    const file = e.target.files && e.target.files[0];
    if (!file) return;
    try {
      stopPlayback();
      const ctx = ensureAudioCtx();
      const decoded = await ctx.decodeAudioData(await file.arrayBuffer());
      const len = decoded.length;
      const mono = new Float32Array(len);
      const chCount = decoded.numberOfChannels;
      for (let ch = 0; ch < chCount; ch++) {
        const data = decoded.getChannelData(ch);
        for (let i = 0; i < len; i++) mono[i] += data[i] / chCount;
      }
      const wavB64 = encodeMonoWavBase64(mono, decoded.sampleRate);
      await runBackendProcess(wavB64, true);
    } catch (err) {
      alert(`Could not load audio: ${err.message}`);
    }
    el.audioFileInput.value = '';
  });

  el.btnExportWav.addEventListener('click', () => {
    const a = document.createElement('a');
    a.href = `/api/export?t=${Date.now()}`;
    a.download = 'farsis_autotune.wav';
    document.body.appendChild(a);
    a.click();
    a.remove();
  });

  el.waveformCanvas.addEventListener('pointerdown', (e) => {
    if (!processedBuffer) return;
    const rect = el.waveformCanvas.getBoundingClientRect();
    const frac = Math.max(0, Math.min(1, (e.clientX - rect.left) / rect.width));
    const sec = frac * processedBuffer.duration;
    playOffset = sec;
    if (isPlaying) play(sec);
  });

  window.addEventListener('keydown', (e) => {
    if (e.target && ['INPUT', 'SELECT', 'TEXTAREA'].includes(e.target.tagName)) return;
    if (e.code === 'Space') {
      e.preventDefault();
      if (!el.btnPlay.disabled) el.btnPlay.click();
    } else if (e.key === 'r' || e.key === 'R') {
      e.preventDefault();
      el.btnRecord.click();
    } else if (e.key === 'b' || e.key === 'B') {
      e.preventDefault();
      el.btnBypass.click();
    }
  });

  syncControlsFromParams();

  function tick() {
    if (isRecording) {
      sampleLiveRecordingPitch();
      const recSec = (performance.now() - recStartTs) / 1000;
      drawWaveform(recSec);
      drawPitchTracker(recSec);
      updatePitchMonitor(recSec);
    } else {
      const pos = getPlaybackPos();
      drawWaveform(pos);
      drawPitchTracker(pos);
      updatePitchMonitor(pos);
    }
    requestAnimationFrame(tick);
  }
  tick();
}

init();
