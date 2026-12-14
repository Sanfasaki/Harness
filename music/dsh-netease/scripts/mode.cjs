#!/usr/bin/env node
// Read or change the NetEase client's play mode through its debug port.
//
// Play mode is pure client state: no public API, no config file, and Windows SMTC
// does not expose it. The only lever is the client's own button, whose state is
// carried by aria-label:
//
//   order      顺序播放
//   loop       列表循环
//   singleloop 单曲循环
//   shuffle    随机播放
//   heartbeat  心动模式（按相似歌曲推荐，不跟列表走）
//
// Clicking walks that ring; the exact order is read back each time, so we never
// depend on it.
//
// Usage:
//   node mode.cjs                 print current mode
//   node mode.cjs --next          click once, print the new mode
//   node mode.cjs --set=loop      click until target reached, print result
//
// Output: one JSON line. Exit 0 on success, 2 when the client is unreachable,
// 3 when the button cannot be found on the current page.

const http = require('http');

const PORT = Number(process.env.NETEASE_CDP_PORT || 9222);
const ARIA = ['order', 'loop', 'singleloop', 'shuffle', 'heartbeat'];

function getJson(path, timeout = 3000) {
  return new Promise((resolve, reject) => {
    const req = http.get(`http://127.0.0.1:${PORT}${path}`, res => {
      let b = '';
      res.on('data', c => (b += c));
      res.on('end', () => { try { resolve(JSON.parse(b)); } catch (e) { reject(e); } });
    });
    req.on('error', reject);
    req.setTimeout(timeout, () => req.destroy(new Error('timeout')));
  });
}

function connect(url) {
  return new Promise((resolve, reject) => {
    const ws = new WebSocket(url, { perMessageDeflate: false });
    let id = 0;
    const waiters = new Map();
    ws.addEventListener('open', () => resolve({
      eval: (expr, timeout = 8000) => new Promise((res, rej) => {
        const myId = ++id;
        const t = setTimeout(() => { waiters.delete(myId); rej(new Error('eval timeout')); }, timeout);
        waiters.set(myId, { res, rej, t });
        ws.send(JSON.stringify({ id: myId, method: 'Runtime.evaluate', params: { expression: expr, returnByValue: true } }));
      }),
      close: () => { try { ws.close(); } catch (e) {} },
    }));
    ws.addEventListener('message', ev => {
      let m; try { m = JSON.parse(ev.data); } catch (e) { return; }
      const w = waiters.get(m.id);
      if (!w) return;
      clearTimeout(w.t); waiters.delete(m.id);
      if (m.error) return w.rej(new Error(JSON.stringify(m.error)));
      const r = m.result && m.result.result;
      if (r && r.subtype === 'error') return w.rej(new Error(r.description));
      w.res(r && ('value' in r) ? r.value : r);
    });
    ws.addEventListener('error', () => reject(new Error('ws error')));
  });
}

const FIND = `Array.from(document.querySelectorAll('footer span')).filter(e => {
  const a = e.getAttribute('aria-label');
  return ${JSON.stringify(ARIA)}.indexOf(a) >= 0 && e.getBoundingClientRect().width > 4;
})[0]`;

const READ = `(() => {
  const el = ${FIND};
  if (!el) return null;
  return JSON.stringify({ mode: el.getAttribute('aria-label'), title: el.getAttribute('title') });
})()`;

const CLICK = `(() => {
  const el = ${FIND};
  if (!el) return 'not-found';
  const r = el.getBoundingClientRect();
  const x = r.x + r.width / 2, y = r.y + r.height / 2;
  for (const t of ['mousedown', 'mouseup', 'click']) {
    el.dispatchEvent(new MouseEvent(t, { bubbles: true, cancelable: true, clientX: x, clientY: y }));
  }
  return 'ok';
})()`;

const sleep = ms => new Promise(r => setTimeout(r, ms));

async function read(c) {
  const raw = await c.eval(READ);
  return raw ? JSON.parse(raw) : null;
}

(async () => {
  const arg = process.argv[2] || '';
  let targets;
  try {
    targets = await getJson('/json/list');
  } catch (e) {
    console.log(JSON.stringify({ ok: false, error: 'cdp-unreachable', detail: String(e.message || e) }));
    process.exit(2);
  }
  const page = (targets || []).find(t => t.type === 'page');
  if (!page) {
    console.log(JSON.stringify({ ok: false, error: 'no-page-target' }));
    process.exit(2);
  }

  const c = await connect(page.webSocketDebuggerUrl);
  try {
    let cur = await read(c);
    if (!cur) {
      console.log(JSON.stringify({ ok: false, error: 'mode-button-not-found' }));
      process.exit(3);
    }

    if (arg === '--next') {
      await c.eval(CLICK);
      await sleep(700);
      cur = await read(c);
      console.log(JSON.stringify({ ok: true, changed: true, current: cur }));
      return;
    }

    if (arg.startsWith('--set=')) {
      const want = arg.slice('--set='.length).trim();
      if (ARIA.indexOf(want) < 0) {
        console.log(JSON.stringify({ ok: false, error: 'bad-mode', allowed: ARIA }));
        process.exit(4);
      }
      let clicks = 0;
      while (cur && cur.mode !== want && clicks < ARIA.length) {
        await c.eval(CLICK);
        await sleep(700);
        cur = await read(c);
        clicks++;
      }
      console.log(JSON.stringify({ ok: !!(cur && cur.mode === want), clicks, current: cur }));
      return;
    }

    console.log(JSON.stringify({ ok: true, current: cur }));
  } finally {
    c.close();
  }
})().catch(e => {
  console.log(JSON.stringify({ ok: false, error: 'exception', detail: String(e.message || e) }));
  process.exit(1);
});
