import { SoundTouchNode } from './vendor/index.js';

const $ = (s) => document.querySelector(s);
const clamp = (v, a, b) => Math.min(b, Math.max(a, v));
const pad = (n, w) => String(Math.round(n)).padStart(w, '0');

/* ---------- 7-segment displays ---------- */
const SEG = { '0':'abcdef','1':'bc','2':'abdeg','3':'abcdg','4':'bcfg','5':'acdfg','6':'acdefg','7':'abc','8':'abcdefg','9':'abcdfg','-':'g',' ':'' };
const SL = { a:[2,1.5,8,1.5], b:[8.5,2,8.5,8], c:[8.5,10,8.5,16], d:[2,16.5,8,16.5], e:[1.5,10,1.5,16], f:[1.5,2,1.5,8], g:[2,9,8,9] };
function makeDisplay(el, n, gapsAfter = []) {
  const NS = 'http://www.w3.org/2000/svg', digits = [];
  for (let i = 0; i < n; i++) {
    const svg = document.createElementNS(NS, 'svg'); svg.setAttribute('viewBox', '0 0 10 18');
    if (gapsAfter.includes(i)) svg.classList.add('gap');
    const segs = {};
    for (const k in SL) { const l = document.createElementNS(NS, 'line'); [l.x1, l.y1, l.x2, l.y2].forEach((p, j) => p.baseVal.value = SL[k][j]); svg.append(l); segs[k] = l; }
    el.append(svg); digits.push(segs);
  }
  let last = '';
  return (s) => {
    s = String(s).padStart(n, ' ').slice(-n); if (s === last) return; last = s;
    [...s].forEach((ch, i) => { const on = SEG[ch] || ''; for (const k in digits[i]) digits[i][k].classList.toggle('on', on.includes(k)); });
  };
}
const dMain = makeDisplay($('#d-main'), 12, [2, 5, 8]);
const dVari = makeDisplay($('#d-vari'), 3);
const dLevel = makeDisplay($('#d-level'), 3);
const dBpm = makeDisplay($('#d-bpm'), 3);

/* ---------- state ---------- */
const S = { vari: 100, semis: 0, filter: 0, chorus: 0, chRate: 0.8, echo: 0, echoTime: 0.3, reverb: 0, room: 2.5, level: 100, tape: true, rev: false, squelch: false };
const DEF = { ...S };
const T = { tracks: [], idx: 0, pos: 0, playing: false, src: null, srcRev: false, jog: 0, entry: '', entryMode: null, last: performance.now(), ang: 0, vel: 0 };
let ctx, st, N = {}, worklet = true;
let engine = 'soundtouch', ss = null, ssSemi = null; // pitch engine: 'signalsmith' (default, higher quality) or 'soundtouch' (fallback; force with ?engine=soundtouch)
let ENGINE_PREF = new URLSearchParams(location.search).get('engine'); try { ENGINE_PREF = ENGINE_PREF || localStorage.getItem('deck.engine'); } catch {}
const CUE_KEY = 'deck.cues.v1'; let cueStore = {}; try { cueStore = JSON.parse(localStorage.getItem(CUE_KEY) || '{}'); } catch {}
const NCUE = 5;
const storedCues = (k) => Array.from({ length: NCUE }, (_, i) => (cueStore[k] && cueStore[k][i] != null ? cueStore[k][i] : null));
function saveCues(tr) { const k = tr.id != null ? 'id:' + tr.id : 'f:' + tr.name; if (tr.cues.every((c) => c == null)) delete cueStore[k]; else cueStore[k] = tr.cues; try { localStorage.setItem(CUE_KEY, JSON.stringify(cueStore)); } catch {} }

/* ---------- audio graph ---------- */
let initP;
// Phones: iOS mutes Web Audio when the ringer switch is silent, and Safari/Chrome keep the context suspended until it is woken inside a tap.
// unlockAudio() runs on every gesture: it switches the page's audio session to "playback", loops a silent <audio> element (the classic
// iOS unmute trick) and resumes the context.
let unmuteEl = null;
function unlockAudio() {
  try { if (navigator.audioSession) navigator.audioSession.type = 'playback'; } catch {}
  try {
    if (!unmuteEl) {
      const sr = 8000, n = 800, buf = new ArrayBuffer(44 + n * 2), dv = new DataView(buf); // 0.1 s of 16-bit silence
      const S = (o, s) => [...s].forEach((c, i) => dv.setUint8(o + i, c.charCodeAt(0)));
      S(0, 'RIFF'); dv.setUint32(4, 36 + n * 2, true); S(8, 'WAVEfmt '); dv.setUint32(16, 16, true); dv.setUint16(20, 1, true); dv.setUint16(22, 1, true);
      dv.setUint32(24, sr, true); dv.setUint32(28, sr * 2, true); dv.setUint16(32, 2, true); dv.setUint16(34, 16, true); S(36, 'data'); dv.setUint32(40, n * 2, true);
      unmuteEl = new Audio(URL.createObjectURL(new Blob([buf], { type: 'audio/wav' })));
      unmuteEl.loop = true; unmuteEl.setAttribute('playsinline', ''); unmuteEl.setAttribute('x-webkit-airplay', 'deny'); unmuteEl.disableRemotePlayback = true;
    }
    if (unmuteEl.paused) unmuteEl.play().catch(() => {});
  } catch {}
  if (ctx && ctx.state !== 'running') ctx.resume().catch(() => {});
}
['pointerdown', 'touchend', 'click', 'keydown'].forEach((ev) => addEventListener(ev, unlockAudio, { capture: true, passive: true }));
async function initAudio() {
  if (ctx) { if (ctx.state !== 'running') await ctx.resume(); return; }
  return (initP ??= buildAudio().catch((e) => { initP = null; console.error('audio init failed', e); setNow('AUDIO ENGINE FAILED: ' + (e && e.message || e)); throw e; }));
}
async function buildAudio() {
  const c0 = new (window.AudioContext || window.webkitAudioContext)({ latencyHint: 'interactive' });
  c0.resume().catch(() => {}); unlockAudio(); // still inside the tap that started playback
  worklet = !!c0.audioWorklet; // undefined on plain-http pages (not a secure context)
  if (worklet && ENGINE_PREF !== 'soundtouch') {
    try {
      const mod = await import('./vendor/SignalsmithStretch.mjs');
      ss = await mod.default(c0, { numberOfInputs: 1, numberOfOutputs: 1, outputChannelCount: [2] });
      engine = 'signalsmith';
    } catch (e) { console.warn('Signalsmith engine unavailable; using SoundTouch', e); ss = null; }
  }
  if (worklet) await SoundTouchNode.register(c0, './vendor/soundtouch-processor.js'); // always: the engines can be switched live with E
  ctx = c0; ctx.onstatechange = () => { if (ctx.state === 'running') ui(); else if (T.playing) setNow('SOUND PAUSED BY THE BROWSER — TAP ANYWHERE TO RESUME'); };
  // publish only once the worklet is registered (synchronous graph build follows)
  if (!worklet) setNow('BASIC MODE (no HTTPS): pitch tied to speed, no pitch lock');
  const g = () => ctx.createGain();
  N.hp = ctx.createBiquadFilter(); N.hp.type = 'highpass'; N.hp.Q.value = 0.7;
  N.lp = ctx.createBiquadFilter(); N.lp.type = 'lowpass'; N.lp.Q.value = 0.7;
  N.bypass = g(); N.bypass.connect(N.hp);
  N.fxGate = g(); N.fxDry = g(); N.fxDry.gain.value = 0; N.fxOut = g(); // SQUELCH routes around the whole effects chain
  N.hp.connect(N.lp); newStretcher();
  // chorus
  const chIn = g(), chDry = g(), chWet = g(), chOut = g();
  N.chDry = chDry; N.chWet = chWet; N.lfos = [];
  chIn.gain.value = 1; N.lp.connect(N.fxGate); N.fxGate.connect(chIn); chIn.connect(chDry); chDry.connect(chOut); chWet.connect(chOut);
  [[0.018, 0], [0.027, Math.PI]].forEach(([base, ph]) => {
    const d = ctx.createDelay(0.1); d.delayTime.value = base;
    const lfo = ctx.createOscillator(); lfo.type = 'sine'; const depth = g(); depth.gain.value = 0.002;
    lfo.connect(depth); depth.connect(d.delayTime); lfo.start(ctx.currentTime + ph / (2 * Math.PI) / 0.8);
    chIn.connect(d); d.connect(chWet); N.lfos.push({ lfo, depth });
  });
  // echo
  const eDry = g(), eWet = g(), eOut = g(), fb = g(), fbLp = ctx.createBiquadFilter();
  fbLp.type = 'lowpass'; fbLp.frequency.value = 3500; fb.gain.value = 0.45; N.fb = fb;
  N.eDel = ctx.createDelay(2.0); N.eDel.delayTime.value = 0.3; N.eDry = eDry; N.eWet = eWet;
  chOut.connect(eDry); eDry.connect(eOut); chOut.connect(N.eDel); N.eDel.connect(eWet); eWet.connect(eOut);
  N.eDel.connect(fbLp); fbLp.connect(fb); fb.connect(N.eDel);
  // reverb
  const rDry = g(), rWet = g(), rOut = g(); N.rDry = rDry; N.rWet = rWet;
  N.conv = ctx.createConvolver(); eOut.connect(rDry); rDry.connect(rOut); eOut.connect(N.conv); N.conv.connect(rWet); rWet.connect(rOut);
  // master
  N.level = g(); N.comp = ctx.createDynamicsCompressor();
  N.comp.threshold.value = -6; N.comp.knee.value = 6; N.comp.ratio.value = 12; N.comp.attack.value = 0.003; N.comp.release.value = 0.1;
  rOut.connect(N.fxOut); N.fxOut.connect(N.level); N.lp.connect(N.fxDry); N.fxDry.connect(N.level); N.level.connect(N.comp); N.comp.connect(ctx.destination);
  N.rec = ctx.createMediaStreamDestination(); N.comp.connect(N.rec);
  const sp = ctx.createChannelSplitter(2); N.comp.connect(sp);
  N.an = [0, 1].map((i) => { const a = ctx.createAnalyser(); a.fftSize = 512; sp.connect(a, i); return a; });
  buildIR(); applyAll();
}

function newStretcher() { // source -> st -> stOut -> filters. Replaced on every stop so buffered audio of the old track cannot leak.
  const g = ctx.createGain(); st = !worklet ? ctx.createGain() : engine === 'signalsmith' ? ss : new SoundTouchNode({ context: ctx });
  st.connect(g); g.connect(N.hp); N.stOut = g;
}
function setEngine(kind) { // live A/B between the pitch engines (key E); remembered for next time
  if (!worklet || !ctx || kind === engine || (kind === 'signalsmith' && !ss)) return;
  const wasPlaying = !!(T.playing && T.src); stopSource();
  if (engine === 'signalsmith') { ss.schedule({ active: false }); ssSemi = null; }
  try { if (st !== ss) st.disconnect(); N.stOut.disconnect(); if (engine === 'signalsmith') ss.disconnect(); } catch {}
  engine = kind; try { localStorage.setItem('deck.engine', kind); } catch {}
  newStretcher(); applyRate(); if (wasPlaying) startSource();
  setNow('PITCH ENGINE: ' + (kind === 'signalsmith' ? 'SIGNALSMITH (HIGHER QUALITY)' : 'SOUNDTOUCH'));
}
function resetStretcher() {
  if (!ctx || !worklet || !N.stOut) return;
  if (engine === 'signalsmith') { // one long-lived node: close the output, re-initialise it (clears buffered audio), reopen
    const g = N.stOut, t = ctx.currentTime;
    g.gain.cancelScheduledValues(t); g.gain.setValueAtTime(g.gain.value, t); g.gain.linearRampToValueAtTime(0, t + 0.008);
    ss.configure({}); g.gain.setValueAtTime(0, t + 0.012); g.gain.linearRampToValueAtTime(1, t + 0.03);
    applyRate(); return;
  }
  const oldN = st, oldG = N.stOut, t = ctx.currentTime;
  oldG.gain.cancelScheduledValues(t); oldG.gain.setValueAtTime(oldG.gain.value, t); oldG.gain.linearRampToValueAtTime(0, t + 0.008);
  setTimeout(() => { try { oldN.disconnect(); oldG.disconnect(); } catch {} }, 80);
  newStretcher(); applyRate();
}
function buildIR() {
  if (!ctx) return;
  const len = Math.max(0.2, S.room), sr = ctx.sampleRate, n = Math.floor(len * sr);
  const buf = ctx.createBuffer(2, n, sr);
  for (let c = 0; c < 2; c++) {
    const d = buf.getChannelData(c); let lp = 0;
    for (let i = 0; i < n; i++) {
      const t = i / n, env = Math.pow(1 - t, 3.2) * Math.exp(-t * 2);
      const k = 0.15 + 0.8 * Math.min(1, t * 1.5); // progressive darkening
      lp += (Math.random() * 2 - 1 - lp) * (1 - k * 0.92);
      d[i] = lp * env * 1.4;
    }
  }
  const t = ctx.currentTime;
  N.rWet.gain.cancelScheduledValues(t); N.rWet.gain.setTargetAtTime(0, t, 0.015);
  setTimeout(() => { N.conv.buffer = buf; applyReverbMix(); }, 70);
}
function applyReverbMix() {
  if (!ctx) return; const m = S.reverb / 100, t = ctx.currentTime;
  N.rDry.gain.setTargetAtTime(Math.cos(m * Math.PI / 2), t, 0.02);
  N.rWet.gain.setTargetAtTime(Math.sin(m * Math.PI / 2) * 1.2, t, 0.02);
}
const sq = () => S.squelch; // SQUELCH: effects rack bypassed (dry track)
const sqTc = (slow) => (sq() ? 0.006 : slow); // cut fast, let the effects back in smoothly
function applyFilter() {
  if (!ctx) return; const f = sq() ? 0 : S.filter / 100, t = ctx.currentTime;
  const lp = f < 0 ? 20000 * Math.pow(200 / 20000, -f) : 20000;
  const hp = f > 0 ? 20 * Math.pow(5000 / 20, f) : 20;
  N.lp.frequency.setTargetAtTime(lp, t, sqTc(0.02)); N.hp.frequency.setTargetAtTime(hp, t, sqTc(0.02));
}
function applyChorus() {
  if (!ctx) return; const m = S.chorus / 100, t = ctx.currentTime;
  N.chWet.gain.setTargetAtTime(m * 0.8, t, 0.02); N.chDry.gain.setTargetAtTime(1 - m * 0.3, t, 0.02);
  N.lfos.forEach(({ lfo, depth }) => { lfo.frequency.setTargetAtTime(S.chRate, t, 0.05); depth.gain.setTargetAtTime(0.0015 + 0.004 * m, t, 0.05); });
}
function applyEcho() {
  if (!ctx) return; const m = S.echo / 100, t = ctx.currentTime;
  N.eWet.gain.setTargetAtTime(m, t, 0.02); N.eDel.delayTime.setTargetAtTime(S.echoTime, t, 0.08);
  N.fb.gain.setTargetAtTime(sq() ? 0 : 0.45, t, sqTc(0.05)); // zero feedback empties the delay line, so no echo tail comes back on release
}
function applyLevel() { if (ctx) N.level.gain.setTargetAtTime(Math.pow(S.level / 100, 1.5), ctx.currentTime, 0.02); dLevel(pad(S.level, 3)); }
const semisEff = () => (S.squelch ? 0 : S.semis); // SQUELCH bypasses the pitch shift too (the knob keeps its value)
function stNeeded() { return worklet && (!S.tape || semisEff() !== 0); } // varispeed with no extra pitch shift is plain resampling: skip the stretcher (lower latency, less CPU)
// Position model: the source is scheduled at a known context time, so position = anchor + elapsed audio-clock time x rate (no frame-by-frame integration).
let ST_LAT_SS = 0.12; const CHAIN_LAT = 0.006; // pitch-engine delay (SoundTouch measured 133 ms; Signalsmith measured below), compressor look-ahead 6 ms
const stLat = () => (engine === 'signalsmith' ? ST_LAT_SS : 0.133);
function posNow(t) {
  if (!T.src) return T.pos;
  const p = T.anchorPos + ((t ?? ctx.currentTime) - T.anchorCtx) * T.anchorRate * T.anchorSign;
  return loop.state === 'on' ? wrapLoop(p, T.anchorSign) : p;
}
function reanchor() { if (T.src) { const t = ctx.currentTime; T.anchorPos = posNow(t); T.anchorCtx = t; } T.anchorRate = playRate(); T.anchorSign = dirRev() ? -1 : 1; }
function jogActive() { return Math.abs(T.jog) > 0.15; }
function jogMult() { return jogActive() ? 1 + 7 * (Math.abs(T.jog) - 0.15) / 0.85 : 1; }
function dirRev() { return S.rev !== (jogActive() && T.jog < 0); }
function effRate() { return clamp(S.vari / 100 * jogMult(), 0.0625, 16); }
function playRate() { return effRate() * (worklet ? 1 : Math.pow(2, semisEff() / 12)); }
function applyRate() {
  dVari(pad(S.vari, 3));
  if (!ctx) return;
  if (T.playing && T.src && T.srcViaST !== stNeeded()) { startSource(); return; } // pitch/pitch-lock changed the route
  reanchor();
  const r = effRate(), t = ctx.currentTime;
  if (T.src) T.src.playbackRate.setTargetAtTime(playRate(), t, 0.01);
  if (!worklet) return;
  const P = Math.pow(2, semisEff() / 12) * (S.tape ? r : 1); // wanted pitch factor
  if (engine === 'signalsmith') { // the source already runs at rate r (pitch x r): shift by P / r. Inactive when the engine isn't in the path (saves CPU).
    const semi = 12 * Math.log2(P / r), act = stNeeded();
    if (ssSemi === null || Math.abs(semi - ssSemi.s) > 1e-3 || act !== ssSemi.a) { ss.schedule({ active: act, semitones: semi }); ssSemi = { s: semi, a: act }; }
    return;
  }
  st.playbackRate.setTargetAtTime(r, t, 0.01);
  st.pitch.setTargetAtTime(P, t, 0.01);
}
function applyAll() { applyRate(); applyFilter(); applyChorus(); applyEcho(); applyReverbMix(); applyLevel(); }

/* ---------- transport ---------- */
const cur = () => T.tracks[T.idx];
function revOf(tr) {
  if (!tr.revBuf) {
    const b = tr.buffer, r = ctx.createBuffer(b.numberOfChannels, b.length, b.sampleRate);
    for (let c = 0; c < b.numberOfChannels; c++) { const s = b.getChannelData(c), d = r.getChannelData(c); for (let i = 0, n = s.length; i < n; i++) d[i] = s[n - 1 - i]; }
    tr.revBuf = r;
  }
  return tr.revBuf;
}
function stopSource() {
  if (!T.src) return;
  const s = T.src, g = T.srcGain, t = ctx.currentTime, viaST = T.srcViaST; T.src = null; T.srcGain = null;
  s.onended = null;
  try { g.gain.cancelScheduledValues(t); g.gain.setValueAtTime(g.gain.value, t); g.gain.linearRampToValueAtTime(0, t + 0.006); s.stop(t + 0.012); } catch {}
  setTimeout(() => { try { s.disconnect(); g.disconnect(); } catch {} }, 120);
  if (viaST) resetStretcher();
}
function startSource() {
  stopSource(); const tr = cur(); if (!tr || !ctx || !tr.buffer) return;
  if (tr.partial && (dirRev() || T.pos >= tr.headDur - 0.05)) return; // wait for the full decode
  const rv = dirRev(), buf = rv ? revOf(tr) : tr.buffer, s = ctx.createBufferSource(), g = ctx.createGain(), viaST = stNeeded(), t0 = ctx.currentTime + 0.004; // explicit start time gives an exact anchor
  s.buffer = buf; applyLoopRegion(s, rv, tr.buffer.duration);
  g.gain.setValueAtTime(0, t0); g.gain.linearRampToValueAtTime(1, t0 + 0.003); // 3 ms ramp-in avoids a click on jumps
  s.connect(g); g.connect(viaST ? st : N.bypass);
  const off = rv ? buf.duration - T.pos : T.pos;
  s.start(t0, clamp(off, 0, Math.max(0, buf.duration - 0.001)));
  T.anchorPos = T.pos; T.anchorCtx = t0; T.anchorRate = playRate(); T.anchorSign = rv ? -1 : 1;
  T.src = s; T.srcGain = g; T.srcViaST = viaST; T.srcRev = rv; T.lastCtx = t0; applyRate();
}
const dur = (tr) => (tr?.partial ? tr.dur : tr?.buffer ? tr.buffer.duration : tr?.dur || 0);
const LONG = 480; // seconds: longer library tracks are not pre-decoded as neighbours (too much memory)
const HEAD_MIN = 120; // seconds: library tracks longer than this start from a 60 s head clip while the full file decodes
async function ensureHead(tr) {
  const r = await fetch('/lib/head?id=' + tr.id); if (!r.ok) throw new Error('no head');
  const b = await ctx.decodeAudioData(await r.arrayBuffer()); tr.buffer = b; tr.partial = true; tr.headDur = b.duration; return b;
}
function ensureBuffer(tr) { // full decode, deduplicated; swaps a head clip for the full buffer when ready
  if (tr.buffer && !tr.partial) return Promise.resolve(tr.buffer);
  return (tr.loading ??= (async () => {
    try {
      await initAudio();
      const ab = tr.file ? await tr.file.arrayBuffer() : tr.url ? await (await fetch(tr.url)).arrayBuffer() : await (await fetch('/lib/file?id=' + tr.id)).arrayBuffer();
      const full = await ctx.decodeAudioData(ab);
      tr.buffer = full; tr.dur = full.duration; tr.partial = false; tr.revBuf = null;
      if (cur() === tr && T.playing && !T.src) startSource(); // resume after a head clip ran out / reverse was waiting
      else if (cur() === tr && T.playing && T.src) { /* head still playing: swap in place at the same position */ startSource(); }
      evict(); ui(); if (cur() === tr) prefetch(); return full; // neighbours decode only once the current track is complete
    } finally { tr.loading = null; }
  })());
}
function evict() { // keep prev/current/next decoded; library tracks can be 100MB+ once decoded
  T.tracks.forEach((t, i) => { if (Math.abs(i - T.idx) > 1 && t.buffer && !t.loading && (t.id != null || t.file || t.url)) { t.buffer = null; t.revBuf = null; t.partial = false; } });
}
async function play() {
  if (!cur()) { $('#file').click(); return; }
  await initAudio(); if (T.playing) { pause(); return; }
  const tr = cur(); if (!tr.buffer) { setNow('LOADING ' + tr.name + '…'); await ensureBuffer(tr); if (cur() !== tr) return; }
  if (tr.partial && !tr.loading) ensureBuffer(tr);
  T.playing = true; startSource(); ui(); prefetch();
  if (ctx.state !== 'running') ctx.resume().catch(() => {});
}
function pause() { T.playing = false; stopSource(); ui(); }
function stop() { cancelLoop(); T.playing = false; stopSource(); T.pos = 0; ui(); }
function seek(t) {
  const d = dur(cur()); T.pos = clamp(t, 0, Math.max(0, d - 0.01));
  if (T.playing) startSource();
}
function prefetch() { if (!ctx || cur()?.partial) return; [T.idx + 1, T.idx - 1].forEach((k) => { const n = T.tracks[k]; if (n && !n.buffer && !n.loading && (n.dur || 0) <= LONG) ensureBuffer(n).catch(() => {}); }); }
async function loadTrack(i, autoplay = true) {
  if (i < 0 || i >= T.tracks.length) return;
  cancelLoop(); T.idx = i; T.pos = 0; stopSource(); T.playing = false; ui(); renderLed();
  if (!autoplay) return;
  await initAudio(); const tr = cur();
  if (!tr.buffer) {
    setNow('LOADING ' + tr.name + '…');
    try {
      if (tr.id != null && tr.dur > HEAD_MIN) { try { await ensureHead(tr); ensureBuffer(tr).catch(() => {}); } catch { await ensureBuffer(tr); } }
      else await ensureBuffer(tr);
    } catch (e) { console.warn(e); setNow('LOAD FAILED: ' + tr.name); return; }
  } else if (tr.partial && !tr.loading) ensureBuffer(tr);
  if (cur() !== tr) return; // user picked another track meanwhile
  T.playing = true; startSource(); evict(); ui(); prefetch();
}
async function addFiles(files) {
  await initAudio(); const first = T.tracks.length; let ok = 0;
  for (const f of files) {
    try {
      const buffer = await ctx.decodeAudioData(await f.arrayBuffer());
      T.tracks.push({ name: f.name.replace(/\.[^.]+$/, ''), file: f, buffer, dur: buffer.duration, cues: storedCues('f:' + f.name.replace(/\.[^.]+$/, '')), local: true }); ok++;
    } catch (e) { console.warn('decode failed', f.name, e); setNow('DECODE FAILED: ' + f.name); }
  }
  renderLed();
  if (ok) loadTrack(first, true); else ui();
}
function nextTrack(auto) { if (T.idx + 1 < T.tracks.length) loadTrack(T.idx + 1, true); else if (auto) stop(); }
function prevTrack() { if (T.pos > 2 || T.idx === 0) seek(0); else loadTrack(T.idx - 1, true); }

/* ---------- UI plumbing ---------- */
function setNow(s) { $('#now').textContent = s; }
function ui() {
  $('#play').classList.toggle('on', T.playing); $('#play').textContent = T.playing ? 'PAUSE' : 'PLAY';
  const tr = cur();
  setNow(tr ? `${pad(T.idx + 1, 2)}/${pad(T.tracks.length, 2)}  ${tr.name}  [${tr.dur || tr.buffer ? fmtT(dur(tr)) : '--:--'}]` : 'NO DISC');
  pads.forEach((_, i) => { $('#cl' + (i + 1)).classList.toggle('on', tr?.cues[i] != null); const c = tr?.cues[i]; pads[i].querySelector('small').textContent = c != null ? fmtT(c) : ''; });
  ['lock', 'rev'].forEach((k) => $('#b-' + k).classList.toggle('on', k === 'lock' ? !S.tape : S[k]));
  $('#b-loop').classList.toggle('on', loop.state === 'on'); $('#b-loop').classList.toggle('looprec', loop.state === 'mark');
  if (loop.state !== 'off') setNow(loop.state === 'mark' ? 'LOOP IN SET — PRESS LOOP AGAIN TO SET OUT AND LOOP' : `LOOP ${fmtT(loop.lo)}–${fmtT(loop.hi)} (${(loop.hi - loop.lo).toFixed(2)} S) — PRESS LOOP TO RELEASE`);
  renderLed(true);
}
const fmtT = (s) => `${pad(Math.floor(s / 60), 2)}:${pad(Math.floor(s % 60), 2)}`;


/* ---------- BPM: analyse once per track, show (track BPM x current speed) live ---------- */
const BPM_KEY = 'deck.bpm.v1'; let bpmStore = {}; try { bpmStore = JSON.parse(localStorage.getItem(BPM_KEY) || '{}'); } catch {}
const bpmKey = (tr) => (tr.id != null ? 'id:' + tr.id : 'f:' + tr.name + ':' + Math.round(tr.dur || 0));
async function analyzeBpm(buf) { // onset envelope (low band + high band energy rises) -> autocorrelation -> tempo
  const sr = buf.sampleRate, hop = 256, secs = Math.min(buf.duration, 100), start = Math.max(0, Math.floor((buf.duration - secs) / 2 * sr));
  const frames = Math.floor(secs * sr / hop); if (frames < 400) return 0;
  const d0 = buf.getChannelData(0), d1 = buf.numberOfChannels > 1 ? buf.getChannelData(1) : d0, low = new Float32Array(frames), high = new Float32Array(frames);
  const al = 1 - Math.exp(-2 * Math.PI * 150 / sr); let lp = 0, t0 = performance.now();
  const pause = async () => { if (performance.now() - t0 > 12) { await new Promise((r) => setTimeout(r)); t0 = performance.now(); } }; // keep the UI responsive
  for (let f = 0; f < frames; f++) {
    let el = 0, eh = 0; const o = start + f * hop;
    for (let i = 0; i < hop; i++) { const x = 0.5 * (d0[o + i] + d1[o + i]); lp += al * (x - lp); const h = x - lp; el += lp * lp; eh += h * h; }
    low[f] = Math.log(1e-6 + el / hop); high[f] = Math.log(1e-6 + eh / hop);
    if ((f & 127) === 0) await pause();
  }
  const env = new Float32Array(frames); let mean = 0;
  for (let f = 1; f < frames; f++) { env[f] = Math.min(6, Math.max(0, low[f] - low[f - 1]) + 0.7 * Math.max(0, high[f] - high[f - 1])); mean += env[f]; }
  mean /= frames; for (let f = 0; f < frames; f++) env[f] -= mean;
  const fps = sr / hop, lmin = Math.floor(fps * 60 / 200), lmax = Math.ceil(fps * 60 / 55), ac = new Float32Array(2 * lmax + 3);
  for (let L = lmin - 1; L <= 2 * lmax + 1; L++) {
    let s = 0; for (let i = 0; i + L < frames; i++) s += env[i] * env[i + L]; ac[L] = s / (frames - L);
    if ((L & 7) === 0) await pause();
  }
  let best = -1, bestScore = -Infinity;
  for (let L = lmin; L <= lmax; L++) {
    const bpm = 60 * fps / L, prior = Math.exp(-0.5 * Math.pow(Math.log2(bpm / 120) / 0.9, 2));
    const score = (ac[L] + 0.5 * ac[2 * L]) * prior;
    if (score > bestScore) { bestScore = score; best = L; }
  }
  if (best < 0 || ac[best] <= 0) return 0;
  const y0 = ac[best - 1], y1 = ac[best], y2 = ac[best + 1], den = y0 - 2 * y1 + y2, off = den < 0 ? clamp(0.5 * (y0 - y2) / den, -0.5, 0.5) : 0;
  let bpm = 60 * fps / (best + off);
  while (bpm < 76) bpm *= 2; while (bpm >= 152) bpm /= 2; // fold half/double-time into 76–152 (octave ambiguity is inherent; B flips it)
  return bpm;
}
const MUL_KEY = 'deck.bpmmul.v1'; let bpmMulStore = {}; try { bpmMulStore = JSON.parse(localStorage.getItem(MUL_KEY) || '{}'); } catch {}
function cycleBpmMul() { // B: auto -> x2 -> /2 -> auto (fixes half/double-time detection, remembered per track)
  const t = cur(); if (!t || !t.bpm) return; const k = bpmKey(t), m = bpmMulStore[k] || 1, n = m === 1 ? 2 : m === 2 ? 0.5 : 1;
  if (n === 1) delete bpmMulStore[k]; else bpmMulStore[k] = n; try { localStorage.setItem(MUL_KEY, JSON.stringify(bpmMulStore)); } catch {}
  setNow(`BPM ${n === 1 ? 'AUTO' : n === 2 ? '×2' : '÷2'}: ${Math.round(t.bpm * n)}`);
}
function scheduleBpm(tr) {
  if (!tr || tr.bpm !== undefined || tr.bpmBusy || !tr.buffer || tr.partial) return;
  const c = bpmStore[bpmKey(tr)]; if (c !== undefined) { tr.bpm = c; return; }
  tr.bpmBusy = true; const buf = tr.buffer;
  analyzeBpm(buf).then((b) => { tr.bpm = b; bpmStore[bpmKey(tr)] = b; try { localStorage.setItem(BPM_KEY, JSON.stringify(bpmStore)); } catch {} }).catch(() => { tr.bpm = 0; }).finally(() => { tr.bpmBusy = false; });
}

/* ---------- LED track listing (the "TOC") ---------- */
let ledKey = null, serverOk = true; // serverOk=false when hosted as a plain static site (no /lib API)
function renderLed(highlightOnly) {
  const box = $('#ledlist'), n = T.tracks.length;
  const total = T.tracks.reduce((s, t) => s + dur(t), 0);
  $('#led').classList.toggle('empty', !n); // the footer "add files" row only shows once there are tracks (the empty disc has its own hints)
  $('#ledhead').textContent = n ? `TOC  ${pad(n, 2)} TRK  ${total >= 3600 ? Math.floor(total / 3600) + ':' : ''}${fmtT(total % 3600)}` : 'NO DISC';
  const key = T.tracks.map((t) => t.name + (t.dur | 0)).join('|');
  if (!n) {
    if (ledKey !== '') {
      ledKey = ''; box.innerHTML = '';
      const hints = serverOk ? [['DROP AUDIO FILES HERE', 'file'], ['CLICK TO ADD FILES', 'file'], ['OR PASTE A YOUTUBE LINK', ''], ['ABOVE TO ADD ITS AUDIO', '']].concat(samplesList.length ? [['— OR TRY THE SAMPLE', 'sample']] : []) : [['DROP AUDIO FILES HERE', 'file'], ['CLICK TO ADD FILES', 'file']];
      hints.forEach(([s, act]) => { const d = document.createElement('div'); d.className = 'row hint'; d.textContent = s; if (act) { d.classList.add('clk'); d.onclick = () => (act === 'file' ? $('#file').click() : addSamples(true)); } box.append(d); });
    }
    return;
  }
  if (key !== ledKey) {
    ledKey = key; box.innerHTML = '';
    T.tracks.forEach((t, i) => {
      const d = document.createElement('div'); d.className = 'row'; d.dataset.i = i;
      const nm = document.createElement('span'); nm.className = 'nm'; nm.textContent = t.name.toUpperCase();
      const tm = document.createElement('span'); tm.className = 'tm'; tm.textContent = dur(t) ? fmtT(dur(t)) : '--:--';
      d.append(document.createTextNode(pad(i + 1, 2) + ' '), nm, tm);
      d.onclick = () => loadTrack(i, true);
      box.append(d);
    });
  }
  [...box.children].forEach((d, i) => {
    const on = i === T.idx; if (d.classList.contains('cur') !== on) { d.classList.toggle('cur', on); if (on) d.scrollIntoView({ block: 'nearest' }); }
    d.firstChild.textContent = (on ? (T.playing ? '▶' : '■') : ' ') + pad(i + 1, 2) + ' ';
  });
}

// the disc: every library track is a track on the CD (lazy-loaded on select)
// Optional sample tracks: samples/samples.json ([{name,url,dur}]) lists audio that ships with a deployment. None are built in.
let samplesP = null, samplesList = [];
const loadSamples = () => (samplesP ??= fetch('samples/samples.json').then((r) => (r.ok ? r.json() : Promise.reject())).then((l) => (Array.isArray(l) ? l : [])).catch(() => []).then((l) => (samplesList = l)));
async function addSamples(select) {
  const list = await loadSamples(); let first = -1;
  list.forEach((s, k) => {
    let n = T.tracks.findIndex((t) => t.url === s.url);
    if (n < 0) { T.tracks.push({ name: s.name, url: s.url, dur: s.dur || 0, buffer: null, cues: storedCues('url:' + s.url) }); n = T.tracks.length - 1; }
    if (k === 0) first = n;
  });
  if (select && !T.playing && first >= 0) { T.idx = first; T.pos = 0; }
  renderLed(); ui();
}
const LIBRARY_MODE = /[?&]library\b/.test(location.search); // ?library loads everything the server knows about
const SESSION_KEY = 'deck.session.v1';
function saveSession() {
  if (LIBRARY_MODE) return;
  try { localStorage.setItem(SESSION_KEY, JSON.stringify(T.tracks.filter((t) => t.id != null && !t.local).map((t) => ({ id: t.id, title: t.name, dur: t.dur || 0 })))); } catch {}
}
function applyFeatures(lib) { const noYt = !!(lib.features && lib.features.youtube === false); $('#ytform').style.display = noYt ? 'none' : ''; document.body.classList.toggle('noserver', noYt); } // no yt-dlp on the server: hide the field and its docs
function addServerTrack(t, select) { // put a server-side track on the disc (YouTube import / existing library hit)
  let n = T.tracks.findIndex((x) => x.id === t.id);
  if (n < 0) { T.tracks.push({ id: t.id, name: t.title, dur: t.dur || 0, buffer: null, cues: storedCues('id:' + t.id) }); n = T.tracks.length - 1; }
  if (select && !T.playing && cur()?.id !== t.id) { T.idx = n; T.pos = 0; }
  saveSession(); renderLed(); ui(); return n;
}
async function initDisc() {
  await loadSamples();
  try {
    if (LIBRARY_MODE) {
      const lib = await (await fetch('/lib/tracks' + location.search)).json(); applyFeatures(lib);
      T.tracks = (lib.tracks || []).map((r) => ({ id: r.id, name: r.title, kind: r.kind, dur: r.dur || 0, buffer: null, cues: storedCues('id:' + r.id) }));
    } else {
      let saved = []; try { saved = JSON.parse(localStorage.getItem(SESSION_KEY) || '[]'); } catch {}
      const lib = await (await fetch('/lib/tracks?ids=' + encodeURIComponent(saved.map((s) => s.id).join(',')))).json(); applyFeatures(lib);
      const have = new Map((lib.tracks || []).map((r) => [r.id, r]));
      T.tracks = saved.filter((s) => have.has(s.id)).map((s) => ({ id: s.id, name: have.get(s.id).title, dur: have.get(s.id).dur || s.dur || 0, buffer: null, cues: storedCues('id:' + s.id) }));
    }
    T.idx = 0; renderLed(); ui();
  } catch (e) { // static hosting: no library/YouTube API, so hide that UI; files are added from disk
    console.info('no deck server (static mode)'); serverOk = false; $('#ytform').style.display = 'none'; document.body.classList.add('noserver'); ledKey = null; T.tracks = []; addSamples(true); // static hosting: no library, so start with the sample on the disc
  }
}

/* ---------- YouTube -> library (server-side background jobs) ---------- */
let jobPoll = null; const seenDone = new Set();
function renderJobs(jobs) {
  const box = $('#ytjobs'); box.innerHTML = '';
  jobs.filter((j) => j.state !== 'done' || Date.now() / 1000 - (j.t1 || 0) < 20).slice(-5).forEach((j) => {
    const d = document.createElement('div'); d.className = j.state === 'error' ? 'err' : j.state === 'done' ? 'ok' : '';
    d.textContent = `${j.state === 'done' ? '✓' : j.state === 'error' ? '✗' : '…'} ${j.title || j.url} — ${j.status}`; box.append(d);
  });
}
async function pollJobs() {
  try {
    const jobs = (await (await fetch('/lib/jobs')).json()).jobs || [];
    renderJobs(jobs);
    const fresh = jobs.filter((j) => j.state === 'done' && j.status === 'added' && !seenDone.has(j.id));
    fresh.forEach((j) => seenDone.add(j.id));
    fresh.forEach((j) => { if (j.track) addServerTrack(j.track, true); });
    if (jobs.some((j) => j.state === 'queued' || j.state === 'running')) jobPoll = setTimeout(pollJobs, 1500); else jobPoll = null;
  } catch { jobPoll = setTimeout(pollJobs, 4000); }
}
const YT_URL = /^https?:\/\/((www|m|music)\.)?(youtube\.com|youtu\.be)\//i;
function jobLine(text, cls) { const d = document.createElement('div'); d.className = cls || ''; d.textContent = text; $('#ytjobs').prepend(d); setTimeout(() => d.remove(), 15000); return d; }
async function searchLibrary(q) { return (await (await fetch('/lib/tracks?q=' + encodeURIComponent(q) + '&limit=40')).json()); }
let previewLine = null, previewTimer = 0;
$('#yt').addEventListener('input', () => { // live match count while typing a search
  clearTimeout(previewTimer); const q = $('#yt').value.trim();
  if (previewLine) { previewLine.remove(); previewLine = null; }
  if (!q || YT_URL.test(q)) return;
  previewTimer = setTimeout(async () => {
    try {
      const r = await searchLibrary(q); if ($('#yt').value.trim() !== q) return;
      previewLine = jobLine(r.tracks.length ? `${r.total} match${r.total === 1 ? '' : 'es'}: ${r.tracks.slice(0, 3).map((t) => t.title).join(' · ')}${r.total > 3 ? ' …' : ''} — ENTER adds ${r.tracks.length === r.total ? 'them' : 'the first ' + r.tracks.length}` : 'no matches', 'hintline');
    } catch {}
  }, 160);
});
$('#ytform').onsubmit = async (e) => {
  e.preventDefault(); const q = $('#yt').value.trim(); if (!q) return;
  if (previewLine) { previewLine.remove(); previewLine = null; }
  try {
    if (YT_URL.test(q)) { // YouTube link: import (or, if already in the library, add it to the disc like a normal pick)
      const r = await (await fetch('/lib/add', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ url: q }) })).json();
      if (r.existing) { addServerTrack(r.existing, true); $('#yt').value = ''; jobLine(`✓ ${r.existing.title} — added`, 'ok'); return; }
      if (r.error) { jobLine('✗ ' + r.error, 'err'); return; }
      $('#yt').value = ''; clearTimeout(jobPoll); pollJobs();
    } else { // library search: add every match to the disc
      const r = await searchLibrary(q);
      if (!r.tracks.length) { jobLine(`no tracks match "${q}"`, 'err'); return; }
      const before = T.tracks.length; let first = -1;
      r.tracks.forEach((t, k) => { const n = addServerTrack(t, k === 0); if (k === 0) first = n; });
      $('#yt').value = ''; const added = T.tracks.length - before;
      jobLine(`✓ ${added} added${added < r.tracks.length ? ` (${r.tracks.length - added} already on the disc)` : ''}${r.total > r.tracks.length ? ` — ${r.total - r.tracks.length} more matches, refine the search` : ''}`, 'ok');
    }
  } catch { jobLine('✗ could not reach server', 'err'); }
};
(async () => { const jobs = (await (await fetch('/lib/jobs')).json().catch(() => ({}))).jobs || []; jobs.forEach((j) => { if (j.state === 'done') seenDone.add(j.id); }); if (jobs.some((j) => j.state === 'queued' || j.state === 'running')) pollJobs(); })();

function showMain() {
  const tr = cur();
  if (T.entryMode) {
    const e = T.entry.padStart(4, '0');
    dMain(T.entryMode === 'T' ? pad(+T.entry || 0, 3) + '000000000' : '000001' + '0' + e.slice(0, 2) + '0' + e.slice(2));
    return;
  }
  const p = Math.max(0, T.pos);
  dMain(pad(tr ? T.idx + 1 : 0, 3) + pad(tr ? 1 : 0, 3) + pad(Math.floor(p / 60), 3) + pad(Math.floor(p % 60), 3));
}


/* ---------- LOOP: 3-press looper ---------- */
// press 1: mark the loop IN point (the audio you hear at that instant). press 2: mark OUT and loop IN..OUT. press 3: release.
// The loop is a native loop region on the live track source, so VARISPEED, PITCH, PITCH LOCK and all effects still apply to it.
// Releasing lets playback carry on from wherever the playhead is.
const loop = { state: 'off', a: 0, lo: 0, hi: 0 }; // state: 'off' | 'mark' (IN set) | 'on'
const LOOP_MIN = 0.05; // seconds
function wrapLoop(p, sign) { // fold an unbounded playhead back into the loop region
  const L = loop.hi - loop.lo;
  if (sign > 0 && p >= loop.hi) return loop.lo + ((p - loop.lo) % L);
  if (sign < 0 && p <= loop.lo) return loop.hi - ((loop.hi - p) % L);
  return p;
}
function applyLoopRegion(s, rv, d) { // d = full track duration; the reversed buffer mirrors the region
  if (loop.state === 'on') { s.loopStart = rv ? d - loop.hi : loop.lo; s.loopEnd = rv ? d - loop.lo : loop.hi; s.loop = true; } else s.loop = false;
}
function loopPress(ts) {
  const tr = cur();
  if (loop.state === 'off') {
    if (!ctx || !T.playing || !T.src || !tr) { setNow('PLAY A TRACK, THEN PRESS LOOP'); return; }
    loop.a = heardPos(ts ?? performance.now()); loop.state = 'mark';
  } else if (loop.state === 'mark') {
    const b = heardPos(ts ?? performance.now()), lo = Math.min(loop.a, b), hi = Math.max(loop.a, b);
    if (hi - lo < LOOP_MIN) { loop.state = 'off'; setNow('LOOP TOO SHORT'); ui(); return; }
    if (tr.partial && hi > tr.headDur - 0.1) { loop.state = 'off'; setNow('TRACK STILL LOADING — TRY AGAIN IN A MOMENT'); ui(); return; }
    loop.lo = lo; loop.hi = hi; loop.state = 'on';
    if (T.src) { reanchor(); applyLoopRegion(T.src, T.srcRev, tr.buffer.duration); } // Chrome wraps an already-passed region start immediately
    T.anchorPos = T.srcRev ? hi : lo; T.anchorCtx = ctx.currentTime; T.anchorRate = playRate(); T.anchorSign = T.srcRev ? -1 : 1;
  } else cancelLoop();
  ui();
}
function cancelLoop() {
  if (loop.state === 'off') return;
  if (loop.state === 'on' && T.src) { reanchor(); T.pos = posNow(); T.src.loop = false; } // carry on from the current playhead
  loop.state = 'off'; ui();
}

/* ---------- knobs ---------- */
const SET_KEY = 'deck.settings.v1'; let setTm, setReady = false; // settings persistence state; declared before the knobs bind (bindKnob calls set() immediately)
function bindKnob(el, cfg, roEl) {
  let v = cfg.def;
  const snap = (x, fine) => { const s = fine ? cfg.fine : cfg.step; return clamp(Math.round(x / s) * s, cfg.min, cfg.max); };
  const set = (nv) => {
    v = +nv.toFixed(3); el.style.setProperty('--a', (-135 + 270 * (v - cfg.min) / (cfg.max - cfg.min)) + 'deg');
    cfg.onChange(v); if (roEl) roEl.textContent = cfg.fmt(v); saveSettings();
  };
  let y0, v0;
  el.addEventListener('pointerdown', (e) => { el.setPointerCapture(e.pointerId); y0 = e.clientY; v0 = v; e.preventDefault(); });
  el.addEventListener('pointermove', (e) => {
    if (!el.hasPointerCapture(e.pointerId)) return;
    const raw = v0 + (y0 - e.clientY) / (e.shiftKey ? 700 : 160) * (cfg.max - cfg.min);
    set(snap(raw, e.shiftKey));
  });
  el.addEventListener('wheel', (e) => { e.preventDefault(); set(snap(v + (e.deltaY < 0 ? 1 : -1) * (e.shiftKey ? cfg.fine : cfg.step), true)); }, { passive: false });
  el.addEventListener('dblclick', () => set(cfg.def));
  set(cfg.def);
  return { set, get: () => v };
}
const K = {};
K.vari = bindKnob($('#k-vari'), { min: 50, max: 150, def: 100, step: 1, fine: 1, fmt: (v) => v, onChange: (v) => { S.vari = v; applyRate(); } });
K.level = bindKnob($('#k-level'), { min: 0, max: 100, def: 100, step: 1, fine: 1, fmt: (v) => v, onChange: (v) => { S.level = v; applyLevel(); } });
const fx = [
  ['PITCH', 'semis', { min: -12, max: 12, def: 0, step: 1, fine: 0.1, fmt: (v) => (v > 0 ? '+' : '') + v.toFixed(1) + ' ST', onChange: (v) => { S.semis = v; applyRate(); } }],
  ['FILTER', 'filter', { min: -100, max: 100, def: 0, step: 1, fine: 1, fmt: (v) => v === 0 ? 'OFF' : v < 0 ? 'LP ' + Math.round(20000 * Math.pow(0.01, -v / 100)) : 'HP ' + Math.round(20 * Math.pow(250, v / 100)), onChange: (v) => { S.filter = v; applyFilter(); } }],
  ['CHORUS', 'chorus', { min: 0, max: 100, def: 0, step: 1, fine: 1, fmt: (v) => v + '%', onChange: (v) => { S.chorus = v; applyChorus(); } }],
  ['CHO RATE', 'chRate', { min: 0.1, max: 8, def: 0.8, step: 0.1, fine: 0.05, fmt: (v) => v.toFixed(2) + ' HZ', onChange: (v) => { S.chRate = v; applyChorus(); } }],
  ['ECHO', 'echo', { min: 0, max: 100, def: 0, step: 1, fine: 1, fmt: (v) => v + '%', onChange: (v) => { S.echo = v; applyEcho(); } }],
  ['ECHO TIME', 'echoTime', { min: 0.05, max: 1.5, def: 0.3, step: 0.01, fine: 0.005, fmt: (v) => Math.round(v * 1000) + ' MS', onChange: (v) => { S.echoTime = v; applyEcho(); } }],
  ['REVERB', 'reverb', { min: 0, max: 100, def: 0, step: 1, fine: 1, fmt: (v) => v + '%', onChange: (v) => { S.reverb = v; applyReverbMix(); } }],
  ['ROOM', 'room', { min: 0.3, max: 8, def: 2.5, step: 0.1, fine: 0.05, fmt: (v) => v.toFixed(1) + ' S', onChange: (() => { let tm; return (v) => { S.room = v; clearTimeout(tm); tm = setTimeout(buildIR, 120); }; })() }],
];
for (const [label, key, cfg] of fx) {
  const w = document.createElement('div'); w.className = 'fxk';
  w.innerHTML = `<span class="cl">${label}</span><div class="knob fx"></div><div class="ro"></div>`;
  $('#fxgrid').append(w); K[key] = bindKnob(w.querySelector('.knob'), cfg, w.querySelector('.ro'));
}

/* ---------- controls ---------- */
$('#play').onclick = play; $('#stop').onclick = stop;
$('#prev').onclick = prevTrack; $('#next').onclick = () => nextTrack(false);
$('#b-add').onclick = () => $('#file').click();
$('#ledfoot').onclick = () => $('#file').click();
$('#file').onchange = (e) => { addFiles([...e.target.files]); e.target.value = ''; };
$('#b-lock').onclick = () => { S.tape = !S.tape; applyRate(); ui(); saveSettings(); };
$('#b-rev').onclick = () => { S.rev = !S.rev; if (T.playing) startSource(); ui(); saveSettings(); };
$('#b-loop').onclick = (e) => loopPress(e.timeStamp);
$('#b-reset').onclick = () => { for (const k in K) K[k].set({ vari: 100, level: 100 }[k] ?? fx.find((f) => f[1] === k)[2].def); S.tape = true; S.rev = false; setSquelch(false); cancelLoop(); if (T.playing) startSource(); ui(); };

// Settings persist across reloads: every knob plus the LOCK / REV / SQUELCH toggles. Saved debounced on change, restored once the knobs are bound.
function saveSettings() { if (!setReady) return; clearTimeout(setTm); setTm = setTimeout(() => { try { localStorage.setItem(SET_KEY, JSON.stringify(S)); } catch {} }, 250); }


// ---- CUE pads ----
// press: set (empty pad) or jump (set pad) on pointer-DOWN. Playing: jump and keep playing. Paused: audition while held, return to the cue on release.
// Shift+press = set here (overwrite). Alt/right-click, or C then the pad (touch) = clear. Keys 1/2/3 do the same with Shift/Alt.
const pads = [...document.querySelectorAll('.pad')]; pads.forEach((b, i) => { b.innerHTML = `${i + 1}<small></small>`; });
let previewing = null, clearArmed = 0;
let cueTrim = -300; try { const s = localStorage.getItem('deck.cuetrim'); if (s !== null) cueTrim = +s || 0; } catch {} // ms; + = later in the track. Default -300: cues land a beat before the press, since people press after they hear the moment
function heardCtx(ts = performance.now()) { // chain-output render time of the sample the listener hears at wall time ts
  const ots = ctx.getOutputTimestamp ? ctx.getOutputTimestamp() : null;
  return ots && ots.contextTime ? ots.contextTime + (ts - ots.performanceTime) / 1000 : ctx.currentTime + (ts - performance.now()) / 1000 - (ctx.outputLatency || 0) - ctx.baseLatency;
}
function heardPos(evTs) { // track position of the audio the listener hears at the moment of the input event
  const tr = cur(); if (!tr) return 0;
  if (!(T.playing && T.src && ctx)) return clamp(T.pos, 0, dur(tr) || T.pos);
  const hc = heardCtx(evTs ?? performance.now());
  const lat = CHAIN_LAT + (T.srcViaST ? stLat() : 0), k = T.anchorRate * T.anchorSign;
  return clamp(posNow(hc) - lat * k + cueTrim / 1000 * k, 0, dur(tr) || T.pos);
}
function flashPad(i) { pads[i].classList.add('hit'); setTimeout(() => pads[i].classList.remove('hit'), 140); }
function armClear(on) { clearArmed = on ? setTimeout(() => armClear(false), 3000) : (clearTimeout(clearArmed), 0); document.querySelector('.k[data-m="C"]').classList.toggle('armed', !!on); }
async function cueDown(i, m = {}) {
  const tr = cur(); if (!tr) return;
  if (!ctx) await initAudio();
  if (m.alt || clearArmed) { armClear(false); if (tr.cues[i] != null) { tr.cues[i] = null; saveCues(tr); ui(); } flashPad(i); return; }
  if (m.shift || tr.cues[i] == null) { tr.cues[i] = heardPos(m.ts); saveCues(tr); ui(); flashPad(i); return; }
  flashPad(i); const c = tr.cues[i];
  if (T.playing) seek(c);
  else if (tr.buffer) { T.pos = c; previewing = i; T.playing = true; startSource(); ui(); }
  else { T.pos = c; ui(); }
}
function cueUp(i) {
  if (previewing !== i) return; previewing = null;
  T.playing = false; stopSource(); const c = cur()?.cues[i]; if (c != null) T.pos = c; ui();
}
pads.forEach((b, i) => {
  b.style.touchAction = 'manipulation'; b.title = 'press: set / jump · Shift: set here · Alt or right-click (or C then pad): clear';
  b.addEventListener('pointerdown', (e) => { e.preventDefault(); try { b.setPointerCapture(e.pointerId); } catch {} cueDown(i, { shift: e.shiftKey, alt: e.altKey || e.button === 2, ts: e.timeStamp }); });
  ['pointerup', 'pointercancel'].forEach((ev) => b.addEventListener(ev, () => cueUp(i)));
  b.addEventListener('contextmenu', (e) => e.preventDefault());
});

// keypad
document.querySelectorAll('.k').forEach((b) => b.addEventListener('click', () => {
  const m = b.dataset.m, t = b.textContent;
  if (b.id === 'enter') { commitEntry(); return; }
  if (m === 'C') { if (T.entryMode) { T.entry = ''; T.entryMode = null; } else armClear(!clearArmed); return; }
  if (m === 'T') { T.entryMode = T.entryMode === 'T' ? 'M' : 'T'; T.entry = ''; return; }
  if (/\d/.test(t)) { if (!T.entryMode) T.entryMode = 'T'; T.entry = (T.entry + t).slice(-4); }
}));
function commitEntry() {
  if (T.entryMode === 'T') loadTrack(clamp((+T.entry || 1) - 1, 0, T.tracks.length - 1), true);
  else if (T.entryMode === 'M') { const e = T.entry.padStart(4, '0'); seek(+e.slice(0, 2) * 60 + +e.slice(2)); }
  T.entry = ''; T.entryMode = null;
}

// jog lever
{
  const jog = $('#jog'), slot = jog.parentElement; let drag = false;
  const move = (e) => { const r = slot.getBoundingClientRect(); T.jog = clamp(((e.clientX - r.left) / r.width) * 2 - 1, -1, 1); jog.style.left = 50 + T.jog * 34 + '%'; onJog(); };
  jog.addEventListener('pointerdown', (e) => { drag = true; jog.setPointerCapture(e.pointerId); });
  jog.addEventListener('pointermove', (e) => { if (drag) move(e); });
  const end = () => { drag = false; T.jog = 0; jog.style.left = '50%'; onJog(); };
  jog.addEventListener('pointerup', end); jog.addEventListener('pointercancel', end);
}
function onJog() { if (T.playing && dirRev() !== T.srcRev) startSource(); applyRate(); }

// record: capture the master output as PCM and write 24-bit AIFF (or WAV)
let recNode, recChunks, recording = false;
function ext80(rate) { // IEEE 754 80-bit extended, big-endian (AIFF sample rate)
  const e = Math.floor(Math.log2(rate)), m = BigInt(Math.round(rate * Math.pow(2, 63 - e))), out = new Uint8Array(10);
  const exp = 16383 + e; out[0] = exp >> 8; out[1] = exp & 255;
  for (let i = 0; i < 8; i++) out[2 + i] = Number((m >> BigInt(56 - 8 * i)) & 255n);
  return out;
}
function encodePCM(chunks, sr) { // 24-bit AIFF
  const ch = chunks.length, frames = chunks[0].reduce((n, c) => n + c.length, 0), dataLen = frames * ch * 3;
  const buf = new ArrayBuffer(54 + dataLen), dv = new DataView(buf), u8 = new Uint8Array(buf);
  const str = (o, s) => [...s].forEach((c, i) => u8[o + i] = c.charCodeAt(0));
  str(0, 'FORM'); dv.setUint32(4, 46 + dataLen); str(8, 'AIFF');
  str(12, 'COMM'); dv.setUint32(16, 18); dv.setUint16(20, ch); dv.setUint32(22, frames); dv.setUint16(26, 24); u8.set(ext80(sr), 28);
  str(38, 'SSND'); dv.setUint32(42, dataLen + 8); dv.setUint32(46, 0); dv.setUint32(50, 0);
  let o = 54;
  for (let ci = 0; ci < chunks[0].length; ci++) {
    const n = chunks[0][ci].length;
    for (let i = 0; i < n; i++) for (let c = 0; c < ch; c++) {
      const v = Math.round(clamp(chunks[c][ci][i], -1, 1) * 8388607);
      u8[o++] = (v >> 16) & 255; u8[o++] = (v >> 8) & 255; u8[o++] = v & 255;
    }
  }
  return new Blob([buf], { type: 'audio/aiff' });
}
function toggleRec() {
  if (!ctx) return;
  if (recording) return stopRec();
  recChunks = [[], []]; recNode = ctx.createScriptProcessor(4096, 2, 2);
  const mute = ctx.createGain(); mute.gain.value = 0;
  recNode.onaudioprocess = (e) => { for (let c = 0; c < 2; c++) recChunks[c].push(new Float32Array(e.inputBuffer.getChannelData(c))); };
  N.comp.connect(recNode); recNode.connect(mute); mute.connect(ctx.destination);
  recording = true; $('#b-rec').classList.add('on');
}
function stopRec() {
  recording = false; $('#b-rec').classList.remove('on');
  try { N.comp.disconnect(recNode); recNode.disconnect(); } catch {} recNode.onaudioprocess = null;
  if (!recChunks[0].length) return;
  const blob = encodePCM(recChunks, ctx.sampleRate); recChunks = null;
  const a = document.createElement('a'); a.href = URL.createObjectURL(blob); a.download = `sox-live-${Date.now()}.aif`;
  a.click(); setTimeout(() => URL.revokeObjectURL(a.href), 60000);
}
$('#b-rec').onclick = toggleRec;

// SQUELCH: toggle; bypasses the effects rack (filter, chorus, echo, reverb) and cuts their tails
function setSquelch(on) {
  S.squelch = on === undefined ? !S.squelch : on;
  if (ctx) { // route around the effects chain: its input and output close (tails cut), the dry path opens; knob values keep adjusting the chain underneath
    const t = ctx.currentTime, k = S.squelch ? 0.006 : 0.025;
    N.fxGate.gain.setTargetAtTime(S.squelch ? 0 : 1, t, k); N.fxOut.gain.setTargetAtTime(S.squelch ? 0 : 1, t, k); N.fxDry.gain.setTargetAtTime(S.squelch ? 1 : 0, t, k);
  }
  applyFilter(); applyEcho(); applyRate(); // filter opens, echo feedback empties, pitch shift is bypassed while squelched
  $('#b-sq').classList.toggle('on', S.squelch); document.querySelector('.rack').classList.toggle('squelched', S.squelch);
  saveSettings();
}
$('#b-sq').onclick = () => setSquelch();

// keyboard
addEventListener('keydown', (e) => {
  if (e.target.tagName === 'INPUT') return;
  if (e.code === 'Space') { e.preventDefault(); play(); }
  else if (e.code === 'ArrowRight') seek(T.pos + 5); else if (e.code === 'ArrowLeft') seek(T.pos - 5);
  else if (e.code === 'ArrowUp') { e.preventDefault(); K.vari.set(clamp(S.vari + 1, 50, 150)); }
  else if (e.code === 'ArrowDown') { e.preventDefault(); K.vari.set(clamp(S.vari - 1, 50, 150)); }
  else if (e.code === 'KeyR') toggleRec();
  else if (e.code === 'Slash') toggleLegend();
  else if (e.code === 'Escape' && !$('#legendwrap').hidden) toggleLegend(false);
  else if (e.metaKey || e.ctrlKey) return;
  else if (e.code === 'Comma' || e.code === 'Period') { cueTrim = clamp(cueTrim + (e.code === 'Period' ? 5 : -5), -500, 500); try { localStorage.setItem('deck.cuetrim', cueTrim); } catch {} setNow(`CUE TRIM ${cueTrim > 0 ? '+' : ''}${cueTrim} MS`); }
  else if (e.code === 'KeyN') nextTrack(false);
  else if (e.code === 'KeyP') prevTrack();
  else if (e.code === 'KeyS') stop();
  else if (e.code === 'KeyK') $('#b-lock').click();
  else if (e.code === 'KeyB') cycleBpmMul();
  else if (e.code === 'KeyE') setEngine(engine === 'signalsmith' ? 'soundtouch' : 'signalsmith');
  else if (e.code === 'KeyX' && !e.repeat) setSquelch();
  else if (e.code === 'KeyV') $('#b-rev').click();
  else if (e.code === 'KeyL') loopPress(e.timeStamp);
  else if (e.code === 'BracketRight') K.semis.set(clamp(S.semis + 1, -12, 12));
  else if (e.code === 'BracketLeft') K.semis.set(clamp(S.semis - 1, -12, 12));
  else if (e.code === 'Backslash') K.semis.set(0);
  else if (/^(Digit|Numpad)[1-5]$/.test(e.code) && !e.repeat && !e.ctrlKey && !e.metaKey) cueDown(+e.code.slice(-1) - 1, { shift: e.shiftKey, alt: e.altKey, ts: e.timeStamp });
});

addEventListener('keyup', (e) => { if (/^(Digit|Numpad)[1-5]$/.test(e.code)) cueUp(+e.code.slice(-1) - 1); });

// controls legend (modal; playback and hotkeys keep running underneath)
function toggleLegend(on) { const w = $('#legendwrap'); w.hidden = on === undefined ? !w.hidden : !on; }
$('#legendbtn').onclick = () => toggleLegend(true);
$('#legendwrap').addEventListener('pointerdown', (e) => { if (e.target === $('#legendwrap')) toggleLegend(false); });

// drag & drop
const deck = $('#deck');
addEventListener('dragover', (e) => { e.preventDefault(); deck.classList.add('drag'); });
addEventListener('dragleave', () => deck.classList.remove('drag'));
addEventListener('drop', (e) => { e.preventDefault(); deck.classList.remove('drag'); addFiles([...e.dataTransfer.files]); });

// mobile scale
function fit() {
  const vw = Math.min(innerWidth, screen.width || innerWidth), s = Math.min(1, (vw - 8) / 612), st_ = $('#stage');
  st_.style.transformOrigin = 'top left'; st_.style.transform = `scale(${s})`;
  st_.style.marginLeft = Math.max(0, (vw - 612 * s) / 2) + 'px';
  st_.style.height = $('#deck').offsetHeight * s + 'px'; st_.style.width = '612px';
}
addEventListener('resize', fit); fit();

/* ---------- main loop ---------- */
const disc = $('#disc'), vu = [...document.querySelectorAll('#vu b')], tbuf = new Float32Array(512);
function tick(now) {
  { const t = cur(); scheduleBpm(t); dBpm(t && t.bpm ? pad(Math.min(999, t.bpm * (bpmMulStore[bpmKey(t)] || 1) * playRate()), 3) : '---'); }
  const dt = Math.min(0.1, (now - T.last) / 1000); T.last = now;
  const tr = cur();
  if (tr && tr.buffer) {
    const sign = dirRev() ? -1 : 1;
    if (T.playing && T.src) { T.pos = posNow(); }
    else if (jogActive()) { T.pos = clamp(T.pos + dt * playRate() * (T.jog < 0 ? -1 : 1) * 1, 0, dur(tr)); }
    const d = dur(tr);
    if (T.playing && tr.partial && T.src && T.pos >= tr.headDur - 0.05) { stopSource(); setNow('LOADING FULL TRACK…'); if (!tr.loading) ensureBuffer(tr).catch(() => setNow('LOAD FAILED: ' + tr.name)); } // head clip exhausted; full decode resumes playback (retry if the first fetch failed)
    if (T.playing) {
      if (T.pos >= d) { T.pos = d; nextTrack(true); }
      else if (T.pos <= 0 && sign < 0) { T.pos = 0; stop(); }
    }
  }
  const target = T.playing ? playRate() * (dirRev() ? -1 : 1) * 1.6 * 360 : 0;
  T.vel += (target - T.vel) * Math.min(1, dt * 4); T.ang = (T.ang + T.vel * dt) % 360;
  disc.style.transform = `rotate(${T.ang}deg)`;
  showMain();
  if (ctx && N.an) N.an.forEach((a, i) => {
    a.getFloatTimeDomainData(tbuf); let p = 0; for (let j = 0; j < tbuf.length; j++) p = Math.max(p, Math.abs(tbuf[j]));
    vu[i].style.setProperty('--v', clamp(100 * (1 + Math.log10(p + 1e-4) / 3), 0, 100) + '%');
  });
  requestAnimationFrame(tick);
}
requestAnimationFrame(tick);
(() => {
  let sv = null; try { sv = JSON.parse(localStorage.getItem(SET_KEY) || 'null'); } catch {}
  if (sv && typeof sv === 'object') {
    for (const k in K) if (typeof sv[k] === 'number' && isFinite(sv[k])) K[k].set(sv[k]);
    if (typeof sv.tape === 'boolean') S.tape = sv.tape;
    if (typeof sv.rev === 'boolean') S.rev = sv.rev;
    if (sv.squelch === true) setSquelch(true);
  }
  setReady = true;
})();
ui(); initDisc();

window.deck = { get unmute() { return unmuteEl; }, setEngine, get engine() { return engine; }, get ss() { return ss; }, analyzeBpm, loop, loopPress, heardPos, posNow, addFiles, play, pause, stop, seek, S, T, K, get ctx() { return ctx; }, get st() { return st; }, get N() { return N; } };
