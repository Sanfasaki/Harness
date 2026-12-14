#!/usr/bin/env node
// Volume bridge to the NetEase desktop client through its CEF debug port.
//
// Why: the Windows per-app session volume is a *separate knob* from the client's own
// player volume. Touching the session volume gives an audible change but the client
// re-asserts its own level on every track start ("the slider jumps back"). With the
// debug port we drive the client's real volume instead, so both sides agree.
//
// Protocol (same shape as volume.ps1 so bridge.py barely changes):
//   cmd file   {seq, app, set}      -> applied when seq increases (latest wins)
//   state file {t, ok, volume,...}  <- rewritten every few seconds
//
// Requirements: client started with --remote-debugging-port=<port>; Node >= 22.

const fs = require('fs');
const http = require('http');

function arg(name, dflt) {
  const hit = process.argv.find(a => a.startsWith('--' + name + '='));
  return hit ? hit.slice(name.length + 3) : dflt;
}

const STATE = arg('state', 'volume-state.json');
const CMD = arg('cmd', 'volume-cmd.json');
const PORT = Number(arg('port', '9222'));
const PARENT = Number(arg('parent', '0'));
const READ_EVERY_MS = Number(arg('readEvery', '3000'));
const TICK_MS = 120;
const HOLD_HOVER_MS = 1500;

const sleep = ms => new Promise(r => setTimeout(r, ms));

function getJson(path) {
  return new Promise((resolve, reject) => {
    http.get(`http://127.0.0.1:${PORT}${path}`, res => {
      let b = '';
      res.on('data', c => (b += c));
      res.on('end', () => { try { resolve(JSON.parse(b)); } catch (e) { reject(e); } });
    }).on('error', reject).setTimeout(3000, function () { this.destroy(new Error('timeout')); });
  });
}

class Cdp {
  constructor(url) {
    this.ws = new WebSocket(url);
    this.id = 0;
    this.waiters = new Map();
    this.ready = new Promise((resolve, reject) => {
      this.ws.addEventListener('open', () => resolve());
      this.ws.addEventListener('error', () => reject(new Error('ws error')));
    });
    this.ws.addEventListener('message', ev => {
      let m; try { m = JSON.parse(ev.data); } catch (e) { return; }
      if (m.id && this.waiters.has(m.id)) {
        const w = this.waiters.get(m.id); this.waiters.delete(m.id);
        m.error ? w.reject(new Error(JSON.stringify(m.error))) : w.resolve(m.result);
      }
    });
  }
  send(method, params = {}, timeout = 6000) {
    const id = ++this.id;
    return new Promise((resolve, reject) => {
      const t = setTimeout(() => { this.waiters.delete(id); reject(new Error('cdp timeout ' + method)); }, timeout);
      this.waiters.set(id, {
        resolve: v => { clearTimeout(t); resolve(v); },
        reject: e => { clearTimeout(t); reject(e); },
      });
      this.ws.send(JSON.stringify({ id, method, params }));
    });
  }
  async eval(expression) {
    const r = await this.send('Runtime.evaluate', { expression, returnByValue: true, awaitPromise: true });
    if (r.exceptionDetails) throw new Error(r.exceptionDetails.text || 'eval error');
    const v = r.result;
    return v && ('value' in v) ? v.value : v;
  }
  close() { try { this.ws.close(); } catch (e) {} }
}

// The icon's aria-label changes with the level (Volume1/2/3), so match the prefix.
const FIND_ICON = `(() => {
  const els = Array.from(document.querySelectorAll('[aria-label^="Volume"]'))
    .map(el => { const r = el.getBoundingClientRect();
                 return { x: Math.round(r.x + r.width/2), y: Math.round(r.y + r.height/2), w: Math.round(r.width) }; })
    .filter(o => o.w > 4);
  return els[0] || null;
})()`;

const HAS_SLIDER = `!!document.querySelector('input[type=range][min="0"][max="1"]')`;

const READ_SLIDER = `(() => {
  const el = document.querySelector('input[type=range][min="0"][max="1"]');
  return el ? Number(el.value) : null;
})()`;

const SET_SLIDER = ratio => `(() => {
  const el = document.querySelector('input[type=range][min="0"][max="1"]');
  if (!el) return null;
  const setter = Object.getOwnPropertyDescriptor(window.HTMLInputElement.prototype, 'value').set;
  setter.call(el, String(${ratio}));
  el.dispatchEvent(new Event('input', { bubbles: true }));
  el.dispatchEvent(new Event('change', { bubbles: true }));
  return Number(el.value);
})()`;

async function connect() {
  const targets = await getJson('/json/list');
  const page = targets.find(t => t.type === 'page');
  if (!page) throw new Error('no page target');
  const cdp = new Cdp(page.webSocketDebuggerUrl);
  await cdp.ready;
  return cdp;
}

function writeState(obj) {
  try {
    const tmp = STATE + '.tmp';
    fs.writeFileSync(tmp, JSON.stringify(obj));
    fs.renameSync(tmp, STATE);
  } catch (e) { /* state is advisory */ }
}

let cdp = null;
let lastSeq = -1;
let lastKnown = -1;
let hovering = false;
let lastAction = 0;

async function ensureCdp() {
  if (cdp) return cdp;
  cdp = await connect();
  hovering = false;
  return cdp;
}

// Keep the pointer on the icon across a burst of writes: the popup stays mounted,
// so only the first command pays the hover cost.
async function ensureHover(c, force = false) {
  if (!force && hovering && Date.now() - lastAction < HOLD_HOVER_MS) return true;
  const icon = await c.eval(FIND_ICON);
  if (!icon) { hovering = false; return false; }
  await c.send('Input.dispatchMouseEvent', { type: 'mouseMoved', x: icon.x, y: icon.y });
  hovering = true;
  for (let i = 0; i < 8; i++) {          // poll instead of a fixed sleep
    await sleep(60);
    if (await c.eval(HAS_SLIDER)) return true;
  }
  return true;
}

async function parkPointer(c) {
  if (!hovering) return;
  hovering = false;
  try { await c.send('Input.dispatchMouseEvent', { type: 'mouseMoved', x: 2, y: 2 }); } catch (e) {}
}

function readCmd() {
  try {
    if (!fs.existsSync(CMD)) return null;
    return JSON.parse(fs.readFileSync(CMD, 'utf8'));
  } catch (e) { return null; }
}

async function loop() {
  let lastRead = 0;
  while (true) {
    if (PARENT > 0) {
      try { process.kill(PARENT, 0); } catch (e) { process.exit(0); }
    }

    // latest command wins: dragging emits many, intermediates are noise
    const cmd = readCmd();
    if (cmd && typeof cmd.seq === 'number' && cmd.seq > lastSeq) {
      lastSeq = cmd.seq;
      if (typeof cmd.set === 'number') {
        lastAction = Date.now();
        const target = Math.max(0, Math.min(100, cmd.set));
        try {
          const c = await ensureCdp();
          const ok = await ensureHover(c);
          if (ok) {
            const got = await c.eval(SET_SLIDER(target / 100));
            if (typeof got === 'number') {
              lastKnown = Math.round(got * 100);
              writeState({ t: Date.now(), ok: true, app: cmd.app || 'cloudmusic',
                           scope: 'client', volume: lastKnown, muted: false, source: 'cdp' });
            }
          }
        } catch (e) {
          cdp = null; hovering = false;
          writeState({ t: Date.now(), ok: false, error: String(e.message || e), source: 'cdp' });
        }
      }
    }

    // release the popup once the user stops dragging
    if (hovering && Date.now() - lastAction > HOLD_HOVER_MS) {
      try { const c = await ensureCdp(); await parkPointer(c); } catch (e) { cdp = null; }
    }

    // periodic read so the GUI follows changes made inside the client
    if (Date.now() - lastRead > READ_EVERY_MS) {
      lastRead = Date.now();
      try {
        const c = await ensureCdp();
        const ok = await ensureHover(c);
        if (ok) {
          const v = await c.eval(READ_SLIDER);
          if (typeof v === 'number') {
            lastKnown = Math.round(v * 100);
            writeState({ t: Date.now(), ok: true, app: 'cloudmusic', scope: 'client',
                         volume: lastKnown, muted: false, source: 'cdp' });
          }
        } else {
          let keep = lastKnown;
          if (keep < 0) {
            try { keep = JSON.parse(fs.readFileSync(STATE, 'utf8')).volume; } catch (e) { keep = 0; }
          }
          writeState({ t: Date.now(), ok: true, app: 'cloudmusic', scope: 'client',
                       volume: keep, muted: false, source: 'cdp', available: false });
        }
      } catch (e) {
        cdp = null; hovering = false;
        writeState({ t: Date.now(), ok: false, error: String(e.message || e), source: 'cdp' });
      }
    }

    await sleep(TICK_MS);
  }
}

loop().catch(e => {
  writeState({ t: Date.now(), ok: false, error: String(e.message || e), source: 'cdp' });
  process.exit(1);
});
