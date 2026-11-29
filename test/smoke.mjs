// Headless-Chrome smoke test. Usage: node test/smoke.mjs [url] [screenshot.png]
// Needs Node 22+ and Chrome/Chromium (set CHROME=/path/to/chrome if not on macOS). The deck server must be running with some tracks.
import { spawn } from 'node:child_process';
import fs from 'node:fs';
const URL_ = process.argv[2] || 'http://127.0.0.1:8831/?library', SHOT = process.argv[3];
const CHROME = process.env.CHROME || '/Applications/Google Chrome.app/Contents/MacOS/Google Chrome';
const PORT = 9400 + Math.floor(Math.random() * 400);
const p = spawn(CHROME, ['--headless=new', '--disable-gpu', '--no-sandbox', '--autoplay-policy=no-user-gesture-required', `--remote-debugging-port=${PORT}`, `--user-data-dir=${fs.mkdtempSync('/tmp/deck-smoke-')}`, 'about:blank'], { stdio: 'ignore' });
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
await sleep(3000);
const tab = (await (await fetch(`http://127.0.0.1:${PORT}/json`)).json()).find((t) => t.type === 'page');
const ws = new WebSocket(tab.webSocketDebuggerUrl); await new Promise((r) => (ws.onopen = r));
let id = 0; const pend = new Map(), errs = [];
ws.onmessage = (e) => { const m = JSON.parse(e.data); if (m.id && pend.has(m.id)) { pend.get(m.id)(m); pend.delete(m.id); } if (m.method === 'Runtime.exceptionThrown') errs.push(m.params.exceptionDetails.exception?.description || m.params.exceptionDetails.text); };
const send = (method, params = {}) => new Promise((r) => { const i = ++id; pend.set(i, r); ws.send(JSON.stringify({ id: i, method, params })); });
await send('Runtime.enable'); await send('Page.enable');
await send('Emulation.setDeviceMetricsOverride', { width: Number(process.env.SHOT_W || 700), height: Number(process.env.SHOT_H || 1000), deviceScaleFactor: 1, mobile: false });
await send("Page.navigate", { url: URL_ }); await sleep(5000);
const res = await send('Runtime.evaluate', { awaitPromise: true, returnByValue: true, expression: `(async () => {
  const w = (ms) => new Promise((r) => setTimeout(r, ms)), out = {};
  const rows = () => document.querySelectorAll('#ledlist .row');
  out.tracks = rows().length; if (!out.tracks) return out;
  rows()[Math.min(2, out.tracks - 1)].click(); await w(2500);
  out.playing = deck.T.playing && !!deck.T.src; out.pos = +deck.T.pos.toFixed(1);
  deck.K.vari.set(80); deck.K.reverb.set(40); deck.K.chorus.set(40); deck.K.echo.set(30); await w(500);
  document.querySelector('#next').click(); await w(2500); out.afterNext = deck.T.idx;
  let n = null; HTMLAnchorElement.prototype.click = function () { n = this.href; };
  document.querySelector('#b-rec').click(); await w(2000); document.querySelector('#b-rec').click(); await w(1500);
  const u = new Uint8Array(await (await fetch(n)).arrayBuffer()); out.recordHead = String.fromCharCode(...u.slice(0, 4)) + '/' + String.fromCharCode(...u.slice(8, 12));
  return out; })()` });
console.log(JSON.stringify(res.result.result.value), 'errors:', errs);
if (SHOT) fs.writeFileSync(SHOT, Buffer.from((await send('Page.captureScreenshot', { format: 'png' })).result.data, 'base64'));
p.kill();
const v = res.result.result.value;
process.exit(!errs.length && v && v.tracks > 0 && v.playing && v.recordHead === 'FORM/AIFF' ? 0 : 1);
