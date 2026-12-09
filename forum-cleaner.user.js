// ==UserScript==
// @name         Forum Cleaner (spaces.im)
// @namespace    forum-cleaner
// @version      2.3
// @author       @https
// @homepageURL  https://spaces.im/mysite/index/https/?Link_id=1437335
// @description  Массовое удаление тем в разделах форума: панель, прогресс, настройки, повторы при ошибках
// @match        https://spaces.im/forums/*
// @run-at       document-idle
// @noframes
// @grant        none
// ==/UserScript==

(() => {
  'use strict';
  if (window.__forumCleaner) { window.__forumCleaner.toggle(); return; }

  /* ───────────── настройки ───────────── */
  const LS = 'fc_settings_v3';
  const DEF = { conc: 2, delay: 300, gap: 250, retries: 4, skipPinned: true, skipClosed: false, dryRun: false, skipIds: '' };
  const S = { ...DEF };
  try { Object.assign(S, JSON.parse(localStorage.getItem(LS) || '{}')); } catch (e) {}
  const save = () => { try { localStorage.setItem(LS, JSON.stringify(S)); } catch (e) {} };

  /* ───────────── состояние ───────────── */
  const run = { state: 'idle' }; // idle | running | paused | stopping
  const st = { found: 0, deleted: 0, failed: 0, skipped: 0, t0: 0, failedList: [], act: '' };
  const logLines = [];
  let ui = null;

  const sleep = ms => new Promise(r => setTimeout(r, ms));
  const gate = async () => { while (run.state === 'paused') await sleep(200); return run.state === 'stopping'; };
  const skipSet = () => new Set((S.skipIds.match(/\d{5,}/g) || []));

  function log(msg) {
    const t = new Date().toTimeString().slice(0, 8);
    logLines.push(t + '  ' + msg);
    if (logLines.length > 400) logLines.shift();
    console.log('[FC] ' + msg);
    if (ui) { ui.log.textContent = logLines.slice(-120).join('\n'); ui.log.scrollTop = ui.log.scrollHeight; }
  }

  /* ───────────── сеть ───────────── */
  let nextSlot = 0, cool = 0, lvl = 0, okStreak = 0;
  const FLOOD = /слишком\s+(часто|много)|не\s+так\s+быстро|подождите\s+\d+|too many requests|flood/i;
  const effConc = () => Math.max(1, S.conc - Math.floor(lvl / 2));

  async function slot() {
    const now = Date.now();
    const t = Math.max(now, nextSlot, cool);
    nextSlot = t + S.gap + lvl * 150;
    if (t > now) await sleep(t - now);
  }
  function limited(why, retryAfter) {
    lvl = Math.min(lvl + 1, 8); okStreak = 0;
    const wait = Math.min(60, retryAfter || 4 * Math.pow(2, lvl - 1));
    cool = Math.max(cool, Date.now() + wait * 1000);
    log('⏳ ' + why + ' — пауза ' + wait + ' с, замедляюсь');
  }

  async function http(url, tries = 5) {
    let err;
    for (let i = 0; i < tries; i++) {
      await slot();
      const ctl = new AbortController();
      const to = setTimeout(() => ctl.abort(), 25000);   // зависший запрос не должен вешать всё
      try {
        const r = await fetch(url, { credentials: 'include', cache: 'no-store', signal: ctl.signal });
        if (r.status === 429 || r.status === 503) {
          limited('сайт ответил ' + r.status, parseInt(r.headers.get('Retry-After'), 10) || 0);
          err = new Error('HTTP ' + r.status); continue;
        }
        if (!r.ok) { err = new Error('HTTP ' + r.status); await sleep(500 * (i + 1)); continue; }
        const text = await r.text();
        if (text.length < 6000 && FLOOD.test(text)) {
          limited('сайт просит подождать'); err = new Error('лимит запросов'); continue;
        }
        if (++okStreak >= 25 && lvl > 0) { lvl--; okStreak = 0; }
        return text;
      } catch (e) {
        err = ctl.signal.aborted ? new Error('таймаут 25 с') : e;
        await sleep(500 * (i + 1));
      } finally { clearTimeout(to); }
    }
    throw err;
  }

  // чтение списка с повторами, чтобы одна ошибка не убивала весь запуск
  async function listRetry(u, path) {
    let err;
    for (let i = 0; i < 4; i++) {
      try { return await listPage(u, path); }
      catch (e) { err = e; log('! список не загрузился (' + e.message + '), попытка ' + (i + 1) + '/4'); await sleep(3000); }
    }
    throw err;
  }
  const parse = html => new DOMParser().parseFromString(html, 'text/html');

  const pageNum = u => {
    const m = u.match(/\/p(\d+)(?:\/|\?|$)/) || u.match(/[?&](?:P|Page|p)=(\d+)/);
    return m ? +m[1] : 1;
  };

  function findNext(doc, curUrl, forumPath) {
    const cur = pageNum(curUrl);
    for (const a of doc.querySelectorAll('a[href]')) {
      let u;
      try { u = new URL(a.getAttribute('href'), curUrl); } catch (e) { continue; }
      if (u.origin !== location.origin || !u.pathname.startsWith(forumPath)) continue;
      if (pageNum(u.pathname + u.search) === cur + 1) return u.href;
    }
    return null;
  }

  async function listPage(url, forumPath) {
    const doc = parse(await http(url));
    const root = doc.querySelector('.page-layout__main') || doc.body;
    const topics = [], seen = new Set();
    root.querySelectorAll('a[href*="/forums/topic/"]').forEach(a => {
      const m = (a.getAttribute('href') || '').match(/\/forums\/topic\/(\d+)/);
      if (!m || seen.has(m[1])) return;
      seen.add(m[1]);
      topics.push({
        id: m[1],
        title: ((a.querySelector('.t-strong_item') || a).textContent || '').trim().replace(/\s+/g, ' ').slice(0, 50) || m[1],
        pinned: !!a.querySelector('.ico_forum_pin'),
        closed: !!a.querySelector('.ico_forum_closed'),
      });
    });
    return { topics, next: findNext(doc, url, forumPath) };
  }

  async function delTopic(id) {
    const doc = parse(await http(location.origin + '/forums/topic_delete/?Id=' + id + '&Tp=1', 5));
    const yes = doc.querySelector('a[href*="Sure=1"]');
    if (!yes) throw new Error('нет ссылки «Да» (нет прав / сессия?)');
    await http(new URL(yes.getAttribute('href'), location.origin).href, 5);
  }

  /* ───────────── движок ───────────── */
  function skipReason(t) {
    if (skipSet().has(t.id)) return 'исключение';
    if (S.skipPinned && t.pinned) return 'закреплена';
    if (S.skipClosed && t.closed) return 'закрыта';
    return null;
  }

  async function countForum(f) {
    const seen = new Set(), visited = new Set();
    let u = f.url, n = 0, sk = 0;
    while (u && !visited.has(u) && visited.size < 1000) {
      if (await gate()) return { n, sk };
      visited.add(u);
      const p = await listRetry(u, f.path);
      for (const t of p.topics) {
        if (seen.has(t.id)) continue;
        seen.add(t.id);
        skipReason(t) ? sk++ : n++;
      }
      u = p.next;
    }
    return { n, sk };
  }

  async function cleanForum(f) {
    const tries = new Map(), failed = new Set();
    let pending = [];
    const fail = t => {
      failed.add(t.id); st.failed++; st.failedList.push(t);
      log('✗ не удалилась: ' + t.title + ' (' + t.id + ')');
    };
    while (true) {
      if (await gate()) { if (pending.length) log('Не проверено: ' + pending.length + ' — запусти ещё раз, проверю'); return; }
      // сканируем с первой страницы, пока не найдём что удалять
      st.act = 'читаю список…'; render();
      const seen = new Set(), visited = new Set();
      let cands = [], u = f.url;
      while (u && !visited.has(u) && visited.size < 1000) {
        visited.add(u);
        const p = await listRetry(u, f.path);
        p.topics.forEach(t => seen.add(t.id));
        cands = p.topics.filter(t => !skipReason(t) && !failed.has(t.id));
        if (cands.length) break;
        u = p.next;
        if (await gate()) return;
      }
      // проверяем то, что отправили на удаление в прошлом проходе
      for (const t of pending) {
        if (!seen.has(t.id)) continue;
        st.deleted--;
        const n = (tries.get(t.id) || 0) + 1;
        tries.set(t.id, n);
        if (n >= S.retries) fail(t);
        else log('↻ осталась в списке, повторю: ' + t.title);
      }
      pending = [];
      render();
      cands = cands.filter(t => !failed.has(t.id));
      if (!cands.length) return;

      let i = 0;
      while (i < cands.length) {
        if (await gate()) return;
        const n = effConc();
        const batch = cands.slice(i, i + n); i += n;
        let errs = 0;
        await Promise.all(batch.map(async t => {
          try {
            st.act = 'удаляю: ' + t.title.slice(0, 28);
            await delTopic(t.id);
            st.deleted++; pending.push(t);
            log('→ ' + t.title);
            render();
          } catch (e) {
            errs++;
            const k = (tries.get(t.id) || 0) + 1;
            tries.set(t.id, k);
            log('! ' + t.title + ': ' + e.message);
            if (k >= S.retries) fail(t);
          }
        }));
        render();
        await sleep(S.delay + (errs ? 1500 : 0));
      }
    }
  }

  async function start(forums) {
    if (run.state !== 'idle') return;
    Object.assign(st, { found: 0, deleted: 0, failed: 0, skipped: 0, t0: Date.now(), failedList: [], act: '' });
    lvl = 0; okStreak = 0; cool = 0;
    st.act = 'считаю темы…';
    run.state = 'running'; render();
    try {
      log('Сканирую темы…');
      for (const f of forums) {
        const c = await countForum(f);
        st.found += c.n; st.skipped += c.sk;
        log(f.name + ': к удалению ' + c.n + ', пропущу ' + c.sk);
        render();
      }
      if (run.state === 'stopping') throw new Error('остановлено');
      if (S.dryRun) {
        log('ПРОБНЫЙ ЗАПУСК: ничего не удалено. Было бы удалено: ' + st.found);
      } else {
        st.t0 = Date.now();
        let left = 0;
        for (const f of forums) {
          if (run.state === 'stopping') break;
          log('Раздел: ' + f.name);
          await cleanForum(f);
          if (run.state === 'stopping') break;
          const r = await countForum(f);           // честная проверка в конце
          left += r.n;
          log(f.name + ': осталось ' + r.n + (r.n ? ' — нажми Старт ещё раз' : ' — пусто ✔'));
        }
        log('Итог: удалено ' + st.deleted + ', ошибок ' + st.failed + ', осталось ' + left + (run.state === 'stopping' ? ' (остановлено)' : ''));
      }
    } catch (e) {
      log('Стоп: ' + e.message);
    }
    st.act = '';
    run.state = 'idle'; render();
  }

  /* ───────────── определение разделов ───────────── */
  function detect() {
    const m = location.pathname.match(/^\/forums\/forum\/[^/]+/);
    if (m) {
      const path = m[0] + '/';
      const name = (document.title.split(' : ')[0] || 'Раздел').trim();
      return { type: 'forum', forums: [{ name, path, url: location.origin + path }] };
    }
    if (/^\/forums\/(category\/|$)/.test(location.pathname)) {
      const root = document.querySelector('.page-layout__main') || document;
      const map = new Map();
      root.querySelectorAll('a[href*="/forums/forum/"]').forEach(a => {
        let u; try { u = new URL(a.href); } catch (e) { return; }
        const m2 = u.pathname.match(/^\/forums\/forum\/[^/]+/);
        if (!m2) return;
        const path = m2[0] + '/';
        const name = (a.textContent || '').trim().replace(/\s+/g, ' ').slice(0, 50);
        const prev = map.get(path);
        if (!prev || name.length > prev.name.length) map.set(path, { name: name || path, path, url: location.origin + path });
      });
      return { type: 'category', forums: [...map.values()] };
    }
    return { type: 'none', forums: [] };
  }

  /* ───────────── интерфейс ───────────── */
  const AUTHOR_URL = 'https://spaces.im/mysite/index/https/?Link_id=1437335';
  const VERSION = '2.3';
  const POS_KEY = 'fc_pos_v1';

  const IC = {
    sweep: '<svg viewBox="0 0 24 24" width="24" height="24" fill="currentColor"><path d="M15 16h4v2h-4zm0-8h7v2h-7zm0 4h6v2h-6zM3 18c0 1.1.9 2 2 2h6c1.1 0 2-.9 2-2V8H3v10zM14 5h-3l-1-1H6L5 5H2v2h12V5z"/></svg>',
    play: '<svg viewBox="0 0 24 24" width="22" height="22" fill="currentColor"><path d="M8 5v14l11-7z"/></svg>',
    pause: '<svg viewBox="0 0 24 24" width="22" height="22" fill="currentColor"><path d="M6 5h4v14H6zm8 0h4v14h-4z"/></svg>',
    stop: '<svg viewBox="0 0 24 24" width="22" height="22" fill="currentColor"><path d="M6 6h12v12H6z"/></svg>',
    min: '<svg viewBox="0 0 24 24" width="22" height="22" fill="currentColor"><path d="M19 13H5v-2h14z"/></svg>',
    chev: '<svg class="chev" viewBox="0 0 24 24" width="22" height="22" fill="currentColor"><path d="M7.4 8.6 12 13.2l4.6-4.6L16 7.2l-4 4-4-4z" transform="translate(0 1.5)"/></svg>',
  };

  const CSS = `
  :host{all:initial}
  *{box-sizing:border-box;font-family:Roboto,system-ui,-apple-system,"Segoe UI",sans-serif;-webkit-tap-highlight-color:transparent}
  .fab{position:fixed;right:16px;bottom:calc(16px + env(safe-area-inset-bottom));width:60px;height:60px;border-radius:18px;background:#ffb4a9;color:#561e18;display:flex;align-items:center;justify-content:center;box-shadow:0 6px 18px rgba(0,0,0,.45);z-index:2147483646;cursor:grab;touch-action:none;user-select:none;-webkit-user-select:none;transition:transform .12s}
  .fab:active{transform:scale(.94)}
  .fab[hidden]{display:none}
  .panel{position:fixed;right:12px;bottom:12px;width:min(390px,calc(100vw - 16px));max-height:calc(100vh - 16px);display:flex;flex-direction:column;background:#1b1b1f;color:#e4e2e6;border-radius:28px;box-shadow:0 12px 40px rgba(0,0,0,.6),0 0 0 1px rgba(255,255,255,.06);z-index:2147483647;overflow:hidden;font-size:14px}
  .panel[hidden]{display:none}
  .bar{display:flex;align-items:center;gap:12px;padding:14px 12px 12px 16px;background:linear-gradient(135deg,#4a2420 0%,#2b1b1a 100%);cursor:grab;touch-action:none;user-select:none;-webkit-user-select:none;flex:none}
  .bar:active{cursor:grabbing}
  .logo{width:42px;height:42px;border-radius:14px;background:#ffb4a9;color:#561e18;display:flex;align-items:center;justify-content:center;flex:none}
  .ttl{flex:1;min-width:0}
  .ttl h1{margin:0;font-size:18px;font-weight:600;letter-spacing:.2px;color:#ffdad5}
  .chip{display:inline-flex;align-items:center;gap:6px;margin-top:3px;font-size:12px;color:#d8c2be}
  .dot{width:8px;height:8px;border-radius:50%;background:#7bd88f}
  .panel[data-state=running] .dot{background:#ffb4a9;animation:pulse 1s infinite}
  .panel[data-state=paused] .dot{background:#ffd479}
  .panel[data-state=stopping] .dot{background:#ff6b6b}
  @keyframes pulse{50%{opacity:.3;transform:scale(1.5)}}
  .ib{width:42px;height:42px;border:0;border-radius:50%;background:rgba(255,255,255,.08);color:#ffdad5;display:flex;align-items:center;justify-content:center;cursor:pointer;flex:none}
  .ib:active{background:rgba(255,255,255,.2)}
  .scroll{overflow:auto;padding:12px;display:flex;flex-direction:column;gap:10px;overscroll-behavior:contain}
  .card{background:#26262b;border-radius:20px;padding:14px}
  .tgt{font-size:13px;color:#c9c5ca;line-height:1.45}
  .tgt b{color:#fff;font-weight:600}
  .tgl{max-height:140px;overflow:auto;margin-top:8px;display:flex;flex-direction:column;gap:2px}
  .tgl label{display:flex;gap:12px;align-items:center;padding:8px 6px;border-radius:12px}
  .tgl label:active{background:#303036}
  .prog{display:flex;align-items:center;gap:14px}
  .ring{position:relative;width:104px;height:104px;flex:none}
  .ring svg{width:100%;height:100%;transform:rotate(-90deg)}
  .ring circle{fill:none;stroke-width:9;stroke-linecap:round}
  .ring .bg{stroke:#3a3a41}
  .ring .fg{stroke:#ffb4a9;stroke-dasharray:263.9;stroke-dashoffset:263.9;transition:stroke-dashoffset .3s}
  .pct{position:absolute;inset:0;display:flex;align-items:center;justify-content:center;font-size:22px;font-weight:600;color:#ffdad5}
  .grid{flex:1;display:grid;grid-template-columns:1fr 1fr;gap:8px}
  .tile{background:#303036;border-radius:14px;padding:8px 10px}
  .tile b{display:block;font-size:20px;font-weight:600;line-height:1.15}
  .tile span{font-size:11px;color:#a9a5ad}
  .tile.ok b{color:#7bd88f}.tile.er b{color:#ff8a80}
  .meta{text-align:center;font-size:12px;color:#a9a5ad;min-height:16px}
  .acts{display:flex;gap:10px}
  .btn{border:0;height:56px;border-radius:18px;font-size:16px;font-weight:600;display:flex;align-items:center;justify-content:center;gap:8px;cursor:pointer;transition:transform .1s,filter .1s}
  .btn:active:not(:disabled){transform:scale(.96);filter:brightness(1.15)}
  .btn:disabled{opacity:.38;cursor:default}
  .main{flex:1;background:#ffb4a9;color:#561e18}
  .main.armed{background:#ffd479;color:#3b2a00;animation:shake .35s}
  @keyframes shake{25%{transform:translateX(-4px)}75%{transform:translateX(4px)}}
  .sec{width:56px;background:#3a3a41;color:#ffdad5}
  .sec.stop{background:#5c2b28;color:#ffb4a9}
  details.card{padding:0}
  summary{list-style:none;display:flex;align-items:center;justify-content:space-between;padding:14px 16px;font-weight:600;font-size:15px;cursor:pointer}
  summary::-webkit-details-marker{display:none}
  details[open] .chev{transform:rotate(180deg)}
  .chev{transition:transform .2s;color:#a9a5ad}
  .set{padding:0 16px 14px;display:flex;flex-direction:column;gap:14px}
  .sl{display:flex;flex-direction:column;gap:2px}
  .sl .t{display:flex;justify-content:space-between;font-size:13px;color:#c9c5ca}
  .sl output{color:#ffb4a9;font-weight:600}
  input[type=range]{width:100%;accent-color:#ffb4a9;height:28px;margin:0}
  .sw{display:flex;align-items:center;justify-content:space-between;gap:12px;font-size:14px;cursor:pointer}
  .sw input{position:absolute;opacity:0;pointer-events:none}
  .sw i{flex:none;width:52px;height:30px;border-radius:15px;background:#3a3a41;border:2px solid #8f8c94;position:relative;transition:.2s}
  .sw i::after{content:"";position:absolute;top:5px;left:5px;width:16px;height:16px;border-radius:50%;background:#8f8c94;transition:.2s}
  .sw input:checked + i{background:#ffb4a9;border-color:#ffb4a9}
  .sw input:checked + i::after{left:25px;top:3px;width:20px;height:20px;background:#561e18}
  textarea{width:100%;min-height:62px;resize:vertical;background:#1b1b1f;color:#fff;border:1px solid #4a4a52;border-radius:12px;padding:10px;font-size:16px}
  textarea:focus{outline:2px solid #ffb4a9;border-color:transparent}
  .hint{font-size:12px;color:#8f8c94;line-height:1.4}
  .logbox{margin:0 12px 12px;background:#131316;border-radius:14px;padding:10px;height:130px;overflow:auto;font:12px/1.5 ui-monospace,Menlo,Consolas,monospace;white-space:pre-wrap;color:#b9b5bd}
  .row{display:flex;gap:8px;padding:0 12px 12px}
  .tonal{flex:1;border:0;height:40px;border-radius:20px;background:#3a3a41;color:#ffdad5;font-size:13px;cursor:pointer}
  .tonal:active{filter:brightness(1.3)}
  footer{text-align:center;font-size:12px;color:#8f8c94;padding:2px 0 6px}
  footer a{color:#ffb4a9;text-decoration:none;font-weight:600}
  footer a:active{text-decoration:underline}
  input[type=checkbox].cb{width:22px;height:22px;accent-color:#ffb4a9;flex:none}
  ::-webkit-scrollbar{width:6px}::-webkit-scrollbar-thumb{background:#4a4a52;border-radius:3px}
  `;

  const HTML = `
  <div class="fab" id="fab" role="button" aria-label="Forum Cleaner">${IC.sweep}</div>
  <section class="panel" id="panel" hidden data-state="idle">
    <header class="bar" id="drag">
      <div class="logo">${IC.sweep}</div>
      <div class="ttl"><h1>Forum Cleaner</h1><div class="chip"><i class="dot"></i><span id="statusTxt">Готов</span></div></div>
      <button class="ib" id="close" aria-label="Свернуть">${IC.min}</button>
    </header>
    <div class="scroll">
      <div class="card tgt" id="targets"></div>
      <div class="card prog">
        <div class="ring"><svg viewBox="0 0 100 100"><circle class="bg" cx="50" cy="50" r="42"/><circle class="fg" id="ringFg" cx="50" cy="50" r="42"/></svg><div class="pct" id="pct">0%</div></div>
        <div class="grid">
          <div class="tile"><b id="sFound">0</b><span>найдено</span></div>
          <div class="tile ok"><b id="sDel">0</b><span>удалено</span></div>
          <div class="tile er"><b id="sFail">0</b><span>ошибок</span></div>
          <div class="tile"><b id="sSkip">0</b><span>пропущено</span></div>
        </div>
      </div>
      <div class="meta" id="meta"></div>
      <div class="acts">
        <button class="btn main" id="bStart"><span id="startIc">${IC.play}</span><span id="startLbl">Старт</span></button>
        <button class="btn sec" id="bPause" disabled aria-label="Пауза">${IC.pause}</button>
        <button class="btn sec stop" id="bStop" disabled aria-label="Стоп">${IC.stop}</button>
      </div>
      <details class="card">
        <summary>Настройки ${IC.chev}</summary>
        <div class="set">
          <div class="sl"><div class="t"><span>Параллельных запросов</span><output id="o_conc"></output></div><input type="range" data-k="conc" data-o="o_conc" min="1" max="10" step="1"></div>
          <div class="sl"><div class="t"><span>Интервал между запросами, мс</span><output id="o_gap"></output></div><input type="range" data-k="gap" data-o="o_gap" min="0" max="2000" step="50"></div>
          <div class="sl"><div class="t"><span>Пауза между пачками, мс</span><output id="o_delay"></output></div><input type="range" data-k="delay" data-o="o_delay" min="0" max="3000" step="50"></div>
          <div class="sl"><div class="t"><span>Попыток на тему</span><output id="o_retries"></output></div><input type="range" data-k="retries" data-o="o_retries" min="1" max="10" step="1"></div>
          <label class="sw"><span>Не трогать закреплённые</span><input type="checkbox" data-k="skipPinned"><i></i></label>
          <label class="sw"><span>Не трогать закрытые</span><input type="checkbox" data-k="skipClosed"><i></i></label>
          <label class="sw"><span>Пробный запуск (только счёт)</span><input type="checkbox" data-k="dryRun"><i></i></label>
          <div><div class="t" style="font-size:13px;color:#c9c5ca;margin-bottom:6px">Не удалять ID тем</div><textarea data-k="skipIds" placeholder="22148499 22148479"></textarea></div>
          <div class="hint">Скрипт сам замедляется, если сайт просит подождать. Если всё равно сыпятся ошибки — поставь параллельность 1 и интервал 500–1000.</div>
        </div>
      </details>
      <details class="card" open>
        <summary>Журнал ${IC.chev}</summary>
        <div class="logbox" id="log"></div>
        <div class="row">
          <button class="tonal" id="bCopy">Копировать</button>
          <button class="tonal" id="bFailed">ID ошибок</button>
          <button class="tonal" id="bReload">Обновить стр.</button>
        </div>
      </details>
      <footer>Автор: <a href="${AUTHOR_URL}" target="_blank" rel="noopener noreferrer">@https</a> · v${VERSION}</footer>
    </div>
  </section>`;

  let selected = new Set();
  let armedTimer = null, armed = false, lastHref = '';

  /* ── позиции / перетаскивание ── */
  const loadPos = () => { try { return JSON.parse(localStorage.getItem(POS_KEY) || '{}'); } catch (e) { return {}; } };
  const savePos = (key, el) => {
    const p = loadPos(); const r = el.getBoundingClientRect();
    p[key] = { x: r.left, y: r.top };
    try { localStorage.setItem(POS_KEY, JSON.stringify(p)); } catch (e) {}
  };
  function place(el, x, y) {
    const w = el.offsetWidth, h = el.offsetHeight;
    x = Math.max(4, Math.min(innerWidth - w - 4, x));
    y = Math.max(4, Math.min(innerHeight - h - 4, y));
    el.style.left = x + 'px'; el.style.top = y + 'px';
    el.style.right = 'auto'; el.style.bottom = 'auto';
  }
  function restorePos(key, el) {
    const p = loadPos()[key];
    if (p) place(el, p.x, p.y);
  }
  function makeDraggable(handle, el, key, onTap) {
    let id = null, sx = 0, sy = 0, ox = 0, oy = 0, moved = false;
    handle.addEventListener('pointerdown', e => {
      if (e.target.closest('button,a')) return;
      id = e.pointerId; moved = false;
      try { handle.setPointerCapture(id); } catch (err) {}
      const r = el.getBoundingClientRect();
      sx = e.clientX; sy = e.clientY; ox = r.left; oy = r.top;
    });
    handle.addEventListener('pointermove', e => {
      if (id === null || e.pointerId !== id) return;
      const dx = e.clientX - sx, dy = e.clientY - sy;
      if (!moved && Math.hypot(dx, dy) < 6) return;
      moved = true;
      place(el, ox + dx, oy + dy);
    });
    const end = e => {
      if (id === null || (e && e.pointerId !== id)) return;
      try { handle.releasePointerCapture(id); } catch (err) {}
      id = null;
      if (moved) savePos(key, el); else if (onTap) onTap();
    };
    handle.addEventListener('pointerup', end);
    handle.addEventListener('pointercancel', end);
  }

  function buildUI() {
    const host = document.createElement('div');
    host.id = 'forum-cleaner-host';
    const root = host.attachShadow({ mode: 'open' });
    root.innerHTML = '<style>' + CSS + '</style>' + HTML;
    document.documentElement.appendChild(host);
    const $ = id => root.getElementById(id);
    ui = {
      host, root, fab: $('fab'), panel: $('panel'), drag: $('drag'), close: $('close'), targets: $('targets'),
      sFound: $('sFound'), sDel: $('sDel'), sFail: $('sFail'), sSkip: $('sSkip'),
      ring: $('ringFg'), pct: $('pct'), meta: $('meta'), status: $('statusTxt'),
      start: $('bStart'), startLbl: $('startLbl'), startIc: $('startIc'), pause: $('bPause'), stop: $('bStop'),
      log: $('log'), copy: $('bCopy'), failed: $('bFailed'), reload: $('bReload'),
    };

    makeDraggable(ui.fab, ui.fab, 'fab', () => toggle(true));
    makeDraggable(ui.drag, ui.panel, 'panel', null);
    ui.close.onclick = () => toggle(false);
    restorePos('fab', ui.fab);

    root.querySelectorAll('[data-k]').forEach(el => {
      const k = el.dataset.k;
      const out = el.dataset.o ? $(el.dataset.o) : null;
      if (el.type === 'checkbox') el.checked = !!S[k]; else el.value = S[k];
      if (out) out.textContent = S[k];
      const apply = () => {
        if (el.type === 'checkbox') S[k] = el.checked;
        else if (el.type === 'range') { S[k] = parseInt(el.value, 10); if (out) out.textContent = S[k]; }
        else S[k] = el.value;
        save();
        if (k === 'dryRun') render();
      };
      el.addEventListener(el.type === 'range' ? 'input' : 'change', apply);
    });

    ui.start.onclick = () => {
      if (run.state !== 'idle') return;
      const forums = detect().forums.filter(f => selected.has(f.path));
      if (!forums.length) { log('Нет разделов для обработки. Открой раздел форума.'); return; }
      if (!S.dryRun && !armed) {
        armed = true;
        ui.start.classList.add('armed');
        ui.startLbl.textContent = 'Точно? Нажми ещё раз';
        armedTimer = setTimeout(disarm, 4000);
        return;
      }
      disarm();
      start(forums);
    };
    ui.pause.onclick = () => {
      if (run.state === 'running') { run.state = 'paused'; log('Пауза'); }
      else if (run.state === 'paused') { run.state = 'running'; log('Продолжаю'); }
      render();
    };
    ui.stop.onclick = () => {
      if (run.state === 'running' || run.state === 'paused') { run.state = 'stopping'; log('Останавливаю…'); render(); }
    };
    ui.copy.onclick = async () => {
      try { await navigator.clipboard.writeText(logLines.join('\n')); ui.copy.textContent = 'Скопировано ✓'; }
      catch (e) { ui.copy.textContent = 'Не вышло'; }
      setTimeout(() => ui.copy.textContent = 'Копировать', 1500);
    };
    ui.failed.onclick = () => {
      const ids = st.failedList.map(t => t.id).join(' ');
      log(ids ? 'Не удалились ID: ' + ids : 'Ошибок нет');
    };
    ui.reload.onclick = () => location.reload();

    addEventListener('resize', () => {
      [ui.fab, ui.panel].forEach(el => { if (el.style.left) { const r = el.getBoundingClientRect(); place(el, r.left, r.top); } });
    });
  }

  function disarm() {
    armed = false; clearTimeout(armedTimer);
    if (ui) { ui.start.classList.remove('armed'); render(); }
  }

  function renderTargets() {
    const d = detect();
    ui.targets.innerHTML = '';
    if (d.type === 'forum') {
      selected = new Set(d.forums.map(f => f.path));
      ui.targets.append('Раздел: ');
      const b = document.createElement('b'); b.textContent = d.forums[0].name; ui.targets.append(b);
    } else if (d.type === 'category' && d.forums.length) {
      const prev = selected;
      selected = new Set(d.forums.map(f => f.path).filter(p => !prev.size || prev.has(p)));
      ui.targets.append('Категория — выбери разделы (' + d.forums.length + '):');
      const box = document.createElement('div'); box.className = 'tgl';
      d.forums.forEach(f => {
        const l = document.createElement('label');
        const c = document.createElement('input'); c.type = 'checkbox'; c.className = 'cb'; c.checked = selected.has(f.path);
        c.onchange = () => { c.checked ? selected.add(f.path) : selected.delete(f.path); };
        const s = document.createElement('span'); s.textContent = f.name;
        l.append(c, s); box.append(l);
      });
      ui.targets.append(box);
    } else {
      selected = new Set();
      ui.targets.textContent = 'Открой раздел форума (список тем) или категорию с разделами.';
    }
  }

  function render() {
    if (!ui) return;
    ui.sFound.textContent = st.found; ui.sDel.textContent = st.deleted;
    ui.sFail.textContent = st.failed; ui.sSkip.textContent = st.skipped;
    const done = st.deleted + st.failed;
    const total = Math.max(st.found, done);
    const pct = total ? Math.min(100, Math.round(done / total * 100)) : 0;
    ui.pct.textContent = pct + '%';
    ui.ring.style.strokeDashoffset = (263.9 * (1 - pct / 100)).toFixed(1);
    ui.panel.dataset.state = run.state;
    const names = { idle: 'Готов', running: 'Работает', paused: 'Пауза', stopping: 'Остановка…' };
    ui.status.textContent = names[run.state];
    let meta = '';
    if (run.state === 'idle') meta = st.t0 ? 'Завершено' : '';
    else if (run.state === 'paused') meta = 'Пауза';
    else if (run.state === 'stopping') meta = 'Останавливаю…';
    else if (st.deleted > 0) {
      const mins = (Date.now() - st.t0) / 60000, speed = st.deleted / Math.max(mins, 0.01);
      const eta = Math.ceil((total - done) / Math.max(speed, 0.1));
      meta = Math.round(speed) + ' тем/мин · осталось ~' + eta + ' мин' + (st.act ? ' · ' + st.act : '');
    } else meta = st.act || 'Работаю…';
    ui.meta.textContent = meta;
    const idle = run.state === 'idle';
    if (!armed) {
      ui.startLbl.textContent = idle ? (S.dryRun ? 'Пробный запуск' : 'Старт') : 'Идёт…';
      ui.startIc.innerHTML = IC.play;
    }
    ui.start.disabled = !idle;
    ui.pause.disabled = idle || run.state === 'stopping';
    ui.pause.innerHTML = run.state === 'paused' ? IC.play : IC.pause;
    ui.stop.disabled = idle || run.state === 'stopping';
    ui.failed.style.display = st.failedList.length ? '' : 'none';
  }

  function toggle(force) {
    if (!ui) return;
    const show = force === undefined ? ui.panel.hidden : force;
    ui.panel.hidden = !show;
    ui.fab.hidden = show;
    if (show) {
      restorePos('panel', ui.panel);
      if (ui.panel.style.left) { const r = ui.panel.getBoundingClientRect(); place(ui.panel, r.left, r.top); }
      if (run.state === 'idle') renderTargets();
      render();
    } else {
      restorePos('fab', ui.fab);
    }
  }

  window.addEventListener('beforeunload', e => {
    if (run.state !== 'idle') { e.preventDefault(); e.returnValue = ''; }
  });

  buildUI();
  render();
  log('Forum Cleaner готов.');
  setInterval(() => {
    if (location.href !== lastHref) {
      lastHref = location.href;
      if (run.state === 'idle' && ui && !ui.panel.hidden) renderTargets();
    }
  }, 800);

  window.__forumCleaner = { toggle };
})();
