#!/usr/bin/env node
// Play a song inside the NetEase client, preserving the list it belongs to.
//
// Why this shape: playback lives in native code. No public API, `orpheus://song/<id>`
// only navigates (verified), and the page exposes no play handle. So we drive the UI
// like a human: open the right list first, then double-click the row.
//
// Opening the right list matters: double-clicking a row makes that PAGE's list the
// play queue. Searching instead would replace the queue with search results, which is
// why "next" then wandered off the playlist.
//
// Usage:
//   node play.cjs --title "葬花" [--artist THT] [--context daily|playlist:<name>]
//   node play.cjs --query "葬花 THT"            (no context: search fallback)
//
// Output: one JSON line.

const http = require('http');

const PORT = Number(process.env.NETEASE_CDP_PORT || 9222);

function arg(name, dflt) {
  const i = process.argv.indexOf('--' + name);
  if (i >= 0 && process.argv[i + 1] && !process.argv[i + 1].startsWith('--')) return process.argv[i + 1];
  const eq = process.argv.find(a => a.startsWith('--' + name + '='));
  return eq ? eq.slice(name.length + 3) : dflt;
}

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
      send: (method, params = {}) => new Promise((res, rej) => {
        const myId = ++id;
        const t = setTimeout(() => { waiters.delete(myId); rej(new Error('timeout ' + method)); }, 12000);
        waiters.set(myId, { res, rej, t });
        ws.send(JSON.stringify({ id: myId, method, params }));
      }),
      eval: (expr) => new Promise((res, rej) => {
        const myId = ++id;
        const t = setTimeout(() => { waiters.delete(myId); rej(new Error('timeout eval')); }, 12000);
        waiters.set(myId, {
          res: r => res(r && r.result ? r.result.value : undefined),
          rej, t,
        });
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
      w.res(m.result);
    });
    ws.addEventListener('error', () => reject(new Error('ws error')));
  });
}

const sleep = ms => new Promise(r => setTimeout(r, ms));

// 点 (x, y)。注意：**不要发 mouseMoved** —— 它会触发 hover 重渲染，在后台窗口
// 被节流，实测每个 mouseMoved 固定卡 5 秒（3 次点击就是 15 秒）。
// 按下/抬起只需要 ~100ms，且对"点按钮/点行"足够。
async function clickAt(c, x, y, count = 1) {
  for (let i = 1; i <= count; i++) {
    await c.send('Input.dispatchMouseEvent', { type: 'mousePressed', x, y, button: 'left', clickCount: i });
    await c.send('Input.dispatchMouseEvent', { type: 'mouseReleased', x, y, button: 'left', clickCount: i });
    await sleep(80);
  }
}

// 按文本点一个元素；maxX 用于限定"侧边栏"（x 小于某个值）
//
// 性能要点：绝不能用 innerText —— 它 layout-dependent，每读一次强制重排；
// 页面上 3000+ 元素读下来实测要 10 秒。textContent 不触发布局，
// 且只在最后命中的那个元素上算一次 getBoundingClientRect。
async function clickText(c, text, opts = {}) {
  const raw = await c.eval(`(() => {
    const want = ${JSON.stringify(text)};
    const exact = ${opts.exact === false ? 'false' : 'true'};
    const maxX = ${opts.maxX || 0};
    const maxY = ${opts.maxY || 0};
    const all = document.querySelectorAll('a,button,span,div,li,p');
    for (let i = 0; i < all.length; i++) {
      const el = all[i];
      // 跳过容器：容器的 textContent 要拼接所有子孙文本，3000 个元素累计很重。
      // 短文本（推荐/每日推荐）命中的基本都是叶子级节点。
      if (el.childElementCount > 6) continue;
      const t = (el.textContent || '').trim();
      if (!t) continue;
      if (exact ? (t !== want) : (t.indexOf(want) < 0)) continue;
      if (t.length > want.length + 14) continue;
      const r = el.getBoundingClientRect();
      if (r.width < 16 || r.height < 10 || r.height > 80) continue;
      if (maxX && r.x > maxX) continue;
      if (maxY && r.y > maxY) continue;
      return JSON.stringify({ x: Math.round(r.x + r.width / 2), y: Math.round(r.y + r.height / 2) });
    }
    return '';
  })()`);
  if (!raw) return false;
  const p = JSON.parse(raw);
  await clickAt(c, p.x, p.y, 1);
  return true;
}

// 在当前列表页里找标题匹配的行并双击
// 定位一行并双击。核心是"一次滚到位"，不要靠反复滚动逼近：
//   1. 用序号算出目标在列表里的位置，直接设滚动容器的 scrollTop（O(1)）
//   2. 轮询等虚拟列表把这一行渲染出来
//   3. scrollIntoView 微调，重取坐标后双击
// 之前的实现是"盲滚 → 找 → 再盲滚"，深位置要滚 4 轮，实测 12 秒还可能点空。
async function doubleClickRow(c, title, artist, indexStr, totalStr) {
  const idx = parseInt(indexStr, 10);
  const total = parseInt(totalStr, 10);

  const FIND_ROW = `(() => {
    const rows = Array.from(document.querySelectorAll('[class*="MetaCardWrapper"]'));
    const norm = s => (s || '').replace(/\\s+/g, '').toLowerCase();
    const tn = norm(${JSON.stringify(title)}), an = norm(${JSON.stringify(artist || '')});
    const items = rows.map(el => ({ n: norm(el.textContent), txt: (el.textContent || '').replace(/\\s+/g, ' ').trim(), el }));
    let pick = items.find(o => o.n.indexOf(tn) >= 0 && an && o.n.indexOf(an) >= 0);
    if (!pick) pick = items.find(o => o.n.indexOf(tn) >= 0);
    if (!pick) return JSON.stringify({ inDom: false });
    const r = pick.el.getBoundingClientRect();
    return JSON.stringify({ inDom: true, txt: pick.txt.slice(0, 50), y: Math.round(r.y), visible: r.y >= 60 && r.y <= innerHeight - 140, vh: innerHeight });
  })()`;

  // 按序号估算滚动位置：行高从当前渲染的行反推，头部偏移从第一行的 offsetTop 反推
  const scrollToEstimate = `(() => {
    const sc = Array.from(document.querySelectorAll('[class*="scrollCss"]')).find(el => el.scrollHeight > el.clientHeight + 4);
    if (!sc) return 'no-scroller';
    const rows = Array.from(document.querySelectorAll('[class*="MetaCardWrapper"]'));
    if (!rows.length) return 'no-rows';
    const r0 = rows[0].getBoundingClientRect();
    const rN = rows[rows.length - 1].getBoundingClientRect();
    const step = rows.length > 1 ? (rN.y - r0.y) / (rows.length - 1) : 56;
    const scRect = sc.getBoundingClientRect();
    // 第一行内容相对滚动容器顶部的偏移
    const headOffset = (r0.y - scRect.y) + sc.scrollTop;
    const want = headOffset + ${isNaN(idx) ? -1 : idx} * step - sc.clientHeight * 0.4;
    sc.scrollTop = Math.max(0, Math.min(want, sc.scrollHeight - sc.clientHeight));
    return JSON.stringify({ step: Math.round(step), headOffset: Math.round(headOffset), setTo: Math.round(sc.scrollTop) });
  })()`;

  const posOf = `(() => {
    const rows = Array.from(document.querySelectorAll('[class*="MetaCardWrapper"]'));
    const norm = s => (s || '').replace(/\\s+/g, '').toLowerCase();
    const tn = norm(${JSON.stringify(title)}), an = norm(${JSON.stringify(artist || '')});
    const items = rows.map(el => ({ n: norm(el.textContent), txt: (el.textContent || '').replace(/\\s+/g, ' ').trim(), el }));
    let pick = items.find(o => o.n.indexOf(tn) >= 0 && an && o.n.indexOf(an) >= 0);
    if (!pick) pick = items.find(o => o.n.indexOf(tn) >= 0);
    if (!pick) return '';
    const r = pick.el.getBoundingClientRect();
    if (r.y < 60 || r.y > innerHeight - 140) return '';
    return JSON.stringify({ txt: pick.txt.slice(0, 50), x: Math.round(r.x + r.width / 2), y: Math.round(r.y + r.height / 2) });
  })()`;

  // 阶段一：行不在 DOM 时，用"设 scrollTop + 对已渲染行 scrollIntoView"把它逼出来。
  // 虚拟列表的 scrollHeight 是动态的（只算已渲染的行），所以第一次设到深位置
  // 会被截断（实测 4393 被截到 1127）。每轮滚动撑大一点，几轮后就能到位。
  let st = JSON.parse((await c.eval(FIND_ROW)) || '{"inDom":false}');
  if (!st.inDom && !isNaN(idx)) {
    for (let attempt = 0; attempt < 16; attempt++) {
      await c.eval(scrollToEstimate);
      // 对已渲染的行做一次 scrollIntoView —— 它会触发真实的 scroll 事件，
      // 虚拟列表据此重新计算可见窗口（纯设 scrollTop 是触发不了的）。
      await c.eval(`(() => {
        const rows = Array.from(document.querySelectorAll('[class*="MetaCardWrapper"]'));
        if (rows.length) rows[rows.length - 1].scrollIntoView({ block: 'start' });
        return 1;
      })()`);
      await new Promise(r => setTimeout(r, 400));
      st = JSON.parse((await c.eval(FIND_ROW)) || '{"inDom":false}');
      if (st.inDom) break;
    }
  }
  if (!st.inDom) return { picked: { txt: '(not rendered)' }, clicked: false };

  // 阶段二：滚进视口（这一步实测 50ms 内到位且稳定）
  await c.eval(`(() => {
    const rows = Array.from(document.querySelectorAll('[class*="MetaCardWrapper"]'));
    const norm = s => (s || '').replace(/\\s+/g, '').toLowerCase();
    const tn = norm(${JSON.stringify(title)}), an = norm(${JSON.stringify(artist || '')});
    const items = rows.map(el => ({ n: norm(el.textContent), el }));
    let pick = items.find(o => o.n.indexOf(tn) >= 0 && an && o.n.indexOf(an) >= 0);
    if (!pick) pick = items.find(o => o.n.indexOf(tn) >= 0);
    if (pick) pick.el.scrollIntoView({ block: 'center' });
    return 1;
  })()`);
  await new Promise(r => setTimeout(r, 350));

  // 阶段三：重取坐标并双击
  const _t3 = Date.now();
  const posRaw = await c.eval(posOf);
  if (!posRaw) return { picked: { txt: st.txt || '(found but not in viewport)' }, clicked: false };
  const pos = JSON.parse(posRaw);
  await clickAt(c, pos.x, pos.y, 2);
  return { picked: { txt: pos.txt }, clicked: true };
}

async function searchAndPlay(c, query) {
  const boxRaw = await c.eval(`(() => {
    const el = document.querySelector('input');
    if (!el) return '';
    const r = el.getBoundingClientRect();
    return JSON.stringify({ x: Math.round(r.x + r.width / 2), y: Math.round(r.y + r.height / 2) });
  })()`);
  if (!boxRaw) return { ok: false, error: 'search-box-not-found' };
  const box = JSON.parse(boxRaw);
  await clickAt(c, box.x, box.y, 1);
  await sleep(300);
  await c.eval(`(() => { const el = document.querySelector('input'); if (el) { el.focus(); el.select && el.select(); } return 1; })()`);
  await c.send('Input.insertText', { text: query });
  await sleep(400);
  for (const type of ['keyDown', 'keyUp']) {
    await c.send('Input.dispatchKeyEvent', {
      type, key: 'Enter', code: 'Enter',
      windowsVirtualKeyCode: 13, nativeVirtualKeyCode: 13,
      text: type === 'keyDown' ? '\r' : undefined,
    });
  }
  await sleep(3000);
  const hit = await doubleClickRow(c, query.split(/\s+/)[0], '');
  if (hit && hit.clicked) return { ok: true, via: 'search-row', query, picked: hit.picked };
  // 退路：点"播放"按钮（播放整个结果列表）
  const played = await clickText(c, '播放', { exact: true, maxY: 800 });
  return played ? { ok: true, via: 'search-play-button', query } : { ok: false, error: 'no-play-target' };
}

(async () => {
  const title = arg('title', '');
  const artist = arg('artist', '');
  const query = arg('query', '');
  const indexStr = arg('index', '');
  const totalStr = arg('total', '');
  const context = arg('context', '');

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

  const tConnect = Date.now();
  const c = await connect(page.webSocketDebuggerUrl);
  try {
    // 等目标行出现，而不是死等一个固定秒数：客户端拉列表是联网的，
    // 快的时候 1 秒内就好，死等 2.8 秒纯属浪费。
    // 注意只等"列表已经渲染出这一行"用于判断页面就绪；点击前的可见性、
    // 滚动重排由 doubleClickRow 自己按"滚→查"重试处理。
    // 只等"列表已经渲染出行"，不等具体某一行：
    // 虚拟列表初始只渲染前 ~25 行，深位置的目标行根本还没进 DOM，
    // 等它出现会一直等到超时（实测每次白等 5 秒）。
    async function waitForList(timeoutMs = 4000) {
      const start = Date.now();
      while (Date.now() - start < timeoutMs) {
        const n = await c.eval(`document.querySelectorAll('[class*="MetaCardWrapper"]').length`);
        if (n > 3) return true;
        await sleep(120);
      }
      return false;
    }

    // ── 1) 先打开正确的列表页（决定播放队列）──────────────
    let navigated = 'none';
    let waited = 0;
    const t0 = Date.now();
    if (context === 'daily') {
      let _t = Date.now();
      const okHome = await clickText(c, '推荐', { maxX: 200, maxY: 200 });
      await sleep(500);
      _t = Date.now();
      const okDaily = await clickText(c, '每日推荐', { exact: false, maxY: 400 });
      if (okDaily) {
        const tw = Date.now();
        await waitForList();
      }
      waited = Date.now() - t0;
      navigated = okHome && okDaily ? 'daily' : 'daily-partial';
    } else if (context.startsWith('playlist:')) {
      const name = context.slice('playlist:'.length);
      // 侧边栏里的名字和 API 不完全一样：API 返回 "<用户名>喜欢的音乐"，
      // 客户端显示的是"我喜欢的音乐"。挨个试，别因为一个名字就退回搜索
      // （退回搜索会把播放队列换掉，正是要避免的事）。
      const candidates = [name];
      if (/喜欢的音乐$/.test(name)) candidates.push('我喜欢的音乐');
      const stripped = name.replace(/[^的]*喜欢的音乐$/, '喜欢的音乐');
      if (stripped !== name) candidates.push(stripped);
      let opened = '';
      for (const cand of candidates) {
        const ok = await clickText(c, cand, { maxX: 240, maxY: 1200 });
        if (ok) { opened = cand; break; }
      }
      if (opened) {
        const tw = Date.now();
        await waitForList();
      }
      waited = Date.now() - t0;
      navigated = opened ? 'playlist:' + opened : 'playlist-not-found';
    }

    // ── 2) 在列表里双击目标歌 ────────────────────────────
    if (navigated !== 'none' && navigated.indexOf('not-found') < 0) {
  const td = Date.now();
      const _td = Date.now();
      const hit = await doubleClickRow(c, title, artist, indexStr, totalStr);
      if (hit && hit.clicked) {
        await sleep(1200);
        console.log(JSON.stringify({ ok: true, via: 'list-row', context, navigated, picked: hit.picked }));
        return;
      }
      // 列表里没这首歌：退回搜索（会换掉队列，但至少能播）
    }

    // ── 3) 兜底：搜索 ────────────────────────────────────
    const q = query || [title, artist].filter(Boolean).join(' ').trim();
    if (!q) {
      console.log(JSON.stringify({ ok: false, error: 'no-query' }));
      process.exit(4);
    }
    const res = await searchAndPlay(c, q);
    console.log(JSON.stringify(Object.assign({ context, navigated }, res)));
  } finally {
    c.close();
  }
})().catch(e => {
  console.log(JSON.stringify({ ok: false, error: 'exception', detail: String(e.message || e) }));
  process.exit(1);
});
