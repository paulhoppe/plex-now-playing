/* Plex Now Playing — fullscreen album art for whatever is playing on your Plex server.
 * Fully static: signs in with Plex (PIN flow), finds your server via plex.tv,
 * and polls /status/sessions directly from the browser. Nothing leaves your browser
 * except requests to plex.tv and your own Plex server.
 */
(() => {
  'use strict';

  const PRODUCT = 'Plex Now Playing';
  const POLL_MS = 3000;
  const ART_SIZE = 1600;
  const IDLE_CLEAR_MS = 60_000; // fade to black this long after playback stops
  const META_FLASH_MS = 8000;   // show title/artist this long after a track change

  const $ = (id) => document.getElementById(id);
  const params = new URLSearchParams(location.search);

  // ---------- persisted state ----------
  const store = {
    get(k, d = null) {
      try { const v = localStorage.getItem('pnp.' + k); return v === null ? d : JSON.parse(v); } catch { return d; }
    },
    set(k, v) { try { localStorage.setItem('pnp.' + k, JSON.stringify(v)); } catch {} },
    del(k) { try { localStorage.removeItem('pnp.' + k); } catch {} },
  };

  let clientId = store.get('clientId');
  if (!clientId) {
    clientId = (crypto.randomUUID ? crypto.randomUUID() : String(Math.random()).slice(2) + Date.now());
    store.set('clientId', clientId);
  }

  const settings = Object.assign(
    { onlyMine: true, includeVideo: false, alwaysInfo: false, fill: false },
    store.get('settings', {})
  );
  if (params.has('info')) settings.alwaysInfo = params.get('info') === '1';
  if (params.has('fill')) settings.fill = params.get('fill') === '1';
  if (params.has('user')) settings.onlyMine = params.get('user') !== 'all';
  const saveSettings = () => store.set('settings', settings);

  // ---------- plex.tv API ----------
  const plexQS = (extra = {}) => new URLSearchParams({
    'X-Plex-Product': PRODUCT,
    'X-Plex-Client-Identifier': clientId,
    'X-Plex-Device-Name': PRODUCT,
    'X-Plex-Platform': 'Web',
    ...extra,
  }).toString();

  async function plexTv(path, { method = 'GET', token } = {}) {
    const qs = plexQS(token ? { 'X-Plex-Token': token } : {});
    const res = await fetch(`https://plex.tv/api/v2${path}${path.includes('?') ? '&' : '?'}${qs}`, {
      method,
      headers: { Accept: 'application/json' },
    });
    if (!res.ok) { const e = new Error(`plex.tv ${path} → ${res.status}`); e.status = res.status; throw e; }
    return res.json();
  }

  async function startSignIn() {
    const pin = await plexTv('/pins?strong=true', { method: 'POST' });
    store.set('pin', { id: pin.id, code: pin.code });
    const forwardUrl = location.origin + location.pathname + location.search;
    const authParams = new URLSearchParams({
      clientID: clientId,
      code: pin.code,
      forwardUrl,
      'context[device][product]': PRODUCT,
    });
    location.href = `https://app.plex.tv/auth#?${authParams.toString()}`;
  }

  async function finishSignIn() {
    const pin = store.get('pin');
    if (!pin) return null;
    for (let i = 0; i < 20; i++) {
      try {
        const p = await plexTv(`/pins/${pin.id}`);
        if (p.authToken) { store.del('pin'); return p.authToken; }
      } catch (e) {
        if (e.status === 404) break; // pin expired
      }
      await sleep(1500);
    }
    store.del('pin');
    return null;
  }

  // ---------- server discovery ----------
  async function listServers(token) {
    const resources = await plexTv('/resources?includeHttps=1&includeRelay=1', { token });
    return resources.filter((r) => (r.provides || '').split(',').includes('server'));
  }

  async function probe(uri, token, ms = 5000) {
    const ctrl = new AbortController();
    const t = setTimeout(() => ctrl.abort(), ms);
    try {
      const res = await fetch(`${uri}/identity?X-Plex-Token=${encodeURIComponent(token)}`, {
        headers: { Accept: 'application/json' },
        signal: ctrl.signal,
      });
      if (!res.ok) throw new Error(String(res.status));
      return uri;
    } finally { clearTimeout(t); }
  }

  // Pages are served over HTTPS, so only HTTPS connections work (plex.direct certs).
  async function pickConnection(server) {
    const conns = (server.connections || []).filter((c) => c.protocol === 'https' && c.uri);
    const direct = conns.filter((c) => !c.relay).sort((a, b) => Number(b.local) - Number(a.local));
    const relay = conns.filter((c) => c.relay);
    const token = server.accessToken;
    if (direct.length) {
      try { return await Promise.any(direct.map((c) => probe(c.uri, token))); } catch {}
    }
    for (const c of relay) {
      try { return await probe(c.uri, token, 8000); } catch {}
    }
    throw new Error('Could not reach the server over HTTPS. In Plex, set Settings → Network → Secure connections to "Preferred" or "Required", and allow this site to access your local network if your browser asks.');
  }

  // ---------- UI: panel ----------
  const panel = $('panel');
  function showPanel(msg, build) {
    $('panelMsg').textContent = msg || '';
    const body = $('panelBody');
    body.replaceChildren();
    if (build) build(body);
    panel.hidden = false;
  }
  const hidePanel = () => { panel.hidden = true; };
  function button(label, cls, onClick) {
    const b = document.createElement('button');
    b.className = cls;
    b.textContent = label;
    b.addEventListener('click', onClick);
    return b;
  }

  function showSignIn(msg) {
    showPanel(msg || 'Shows full-screen cover art for whatever is playing on your Plex server.', (body) => {
      body.append(button('Sign in with Plex', 'primary', () => startSignIn().catch(fatal)));
      const hint = document.createElement('p');
      hint.className = 'hint';
      hint.textContent = 'Your Plex token is stored only in this browser. Nothing is sent anywhere except plex.tv and your own server.';
      body.append(hint);
    });
  }

  function chooseServer(servers) {
    return new Promise((resolve) => {
      showPanel('Pick a server:', (body) => {
        for (const s of servers) {
          const b = document.createElement('button');
          b.className = 'server';
          b.textContent = s.name;
          const small = document.createElement('small');
          small.textContent = s.owned ? 'Your server' : `Shared by ${s.sourceTitle || 'someone else'}`;
          b.append(small);
          b.addEventListener('click', () => resolve(s));
          body.append(b);
        }
      });
    });
  }

  function showSettings() {
    showPanel(state.server ? `Connected to ${state.server.name}` : '', (body) => {
      const toggle = (key, label) => {
        const l = document.createElement('label');
        const cb = document.createElement('input');
        cb.type = 'checkbox';
        cb.checked = !!settings[key];
        cb.addEventListener('change', () => { settings[key] = cb.checked; saveSettings(); applySettings(); poll(); });
        l.append(cb, document.createTextNode(label));
        body.append(l);
      };
      toggle('onlyMine', 'Only show my own playback');
      toggle('includeVideo', 'Also show movies & TV posters');
      toggle('alwaysInfo', 'Always show title & artist');
      toggle('fill', 'Fill the whole screen (crop)');
      body.append(button('Done', 'primary', hidePanel));
      body.append(button('Switch server', 'secondary', () => { store.del('server'); location.reload(); }));
      body.append(button('Sign out', 'secondary', () => {
        store.del('token'); store.del('server'); location.reload();
      }));
    });
  }

  function applySettings() {
    document.body.classList.toggle('mode-fill', !!settings.fill);
    updateMetaVisibility();
  }

  // ---------- UI: artwork ----------
  const art = [$('artA'), $('artB')];
  let front = 0;
  let currentArtUrl = null;
  let metaFlashUntil = 0;
  let lastActivity = Date.now();

  function artUrl(thumb) {
    const q = new URLSearchParams({
      width: ART_SIZE, height: ART_SIZE, minSize: 1, upscale: 1,
      url: thumb, 'X-Plex-Token': state.server.accessToken,
    });
    return `${state.uri}/photo/:/transcode?${q.toString()}`;
  }

  function showArt(url) {
    if (url === currentArtUrl) return;
    currentArtUrl = url;
    if (!url) {
      art.forEach((a) => a.classList.remove('on'));
      return;
    }
    const img = new Image();
    img.onload = () => {
      if (currentArtUrl !== url) return;
      const back = 1 - front;
      art[back].src = url;
      art[back].classList.add('on');
      art[front].classList.remove('on');
      front = back;
    };
    img.src = url;
  }

  function setMeta(item) {
    const meta = $('meta');
    if (!item) { meta.classList.remove('has'); return; }
    const isTrack = item.type === 'track';
    $('title').textContent = item.title || '';
    $('sub').textContent = isTrack
      ? [item.originalTitle || item.grandparentTitle, item.parentTitle].filter(Boolean).join(' — ')
      : [item.grandparentTitle, item.year].filter(Boolean).join(' · ');
    meta.classList.add('has');
  }

  function updateMetaVisibility() {
    const now = Date.now();
    const show = settings.alwaysInfo || now < metaFlashUntil || now - lastActivity < 3000;
    document.body.classList.toggle('show-meta', show);
  }

  // ---------- polling ----------
  const state = { token: null, server: null, uri: null, user: null, key: null, stoppedAt: 0, failures: 0 };

  function isMine(item) {
    if (!settings.onlyMine || !state.user) return true;
    const u = item.User || {};
    const names = [state.user.username, state.user.title, state.user.email].filter(Boolean).map((s) => s.toLowerCase());
    return String(u.id) === String(state.user.id) || names.includes(String(u.title || '').toLowerCase());
  }

  function pickSession(items) {
    const wanted = items.filter((m) =>
      (m.type === 'track' || (settings.includeVideo && (m.type === 'movie' || m.type === 'episode'))) && isMine(m));
    const rank = (m) => (m.Player && m.Player.state === 'playing' ? 0 : m.Player && m.Player.state === 'buffering' ? 1 : 2);
    wanted.sort((a, b) => rank(a) - rank(b));
    return wanted[0] || null;
  }

  function thumbFor(item) {
    if (item.type === 'track') return item.parentThumb || item.thumb || item.grandparentThumb;
    if (item.type === 'episode') return item.grandparentThumb || item.parentThumb || item.thumb;
    return item.thumb;
  }

  let pollTimer = null;
  async function poll() {
    clearTimeout(pollTimer);
    try {
      const res = await fetch(`${state.uri}/status/sessions?X-Plex-Token=${encodeURIComponent(state.server.accessToken)}`, {
        headers: { Accept: 'application/json' },
        cache: 'no-store',
      });
      if (res.status === 401) { store.del('token'); store.del('server'); return showSignIn('Your Plex sign-in expired. Please sign in again.'); }
      if (!res.ok) throw new Error(String(res.status));
      const data = await res.json();
      state.failures = 0;
      render(pickSession((data.MediaContainer && data.MediaContainer.Metadata) || []));
    } catch (e) {
      state.failures++;
      if (state.failures >= 5) {
        state.failures = 0;
        try { state.uri = await pickConnection(state.server); } catch {}
      }
    }
    pollTimer = setTimeout(poll, POLL_MS);
  }

  function render(item) {
    if (!item) {
      if (!state.stoppedAt) state.stoppedAt = Date.now();
      document.body.classList.add('paused');
      if (Date.now() - state.stoppedAt > IDLE_CLEAR_MS) {
        showArt(null); setMeta(null); state.key = null;
      }
      return;
    }
    state.stoppedAt = 0;
    const paused = item.Player && item.Player.state === 'paused';
    document.body.classList.toggle('paused', paused);
    const key = item.ratingKey || item.key;
    if (key !== state.key) {
      state.key = key;
      metaFlashUntil = Date.now() + META_FLASH_MS;
      document.title = `${item.title} — ${PRODUCT}`;
    }
    setMeta(item);
    const thumb = thumbFor(item);
    showArt(thumb ? artUrl(thumb) : null);
    updateMetaVisibility();
  }

  // ---------- chrome: cursor, fullscreen, wake lock ----------
  function onActivity() {
    lastActivity = Date.now();
    document.body.classList.add('active');
    document.body.classList.remove('idle-cursor');
    updateMetaVisibility();
  }
  ['mousemove', 'mousedown', 'touchstart', 'keydown'].forEach((ev) => addEventListener(ev, onActivity, { passive: true }));
  setInterval(() => {
    if (Date.now() - lastActivity > 3000) {
      document.body.classList.remove('active');
      if (panel.hidden) document.body.classList.add('idle-cursor');
    }
    updateMetaVisibility();
  }, 1000);

  function toggleFullscreen() {
    if (document.fullscreenElement) document.exitFullscreen().catch(() => {});
    else document.documentElement.requestFullscreen?.({ navigationUI: 'hide' }).catch(() => {});
  }
  $('stage').addEventListener('dblclick', toggleFullscreen);

  // Browsers only allow fullscreen from a user gesture, so go fullscreen on the
  // first click, tap or key press on the artwork. Installed as an app
  // (manifest display: fullscreen) there is no browser chrome to begin with.
  const standalone = matchMedia('(display-mode: fullscreen), (display-mode: standalone)').matches || navigator.standalone;
  let autoFsDone = !!standalone || params.get('fs') === '0';
  function autoFullscreen(e) {
    if (autoFsDone || !panel.hidden || e.target === $('gear')) return;
    if (!document.documentElement.requestFullscreen) { autoFsDone = true; return; }
    autoFsDone = true;
    if (!document.fullscreenElement) document.documentElement.requestFullscreen({ navigationUI: 'hide' }).catch(() => {});
  }
  $('stage').addEventListener('click', autoFullscreen);
  addEventListener('keydown', (e) => { if (e.key !== 'f' && e.key !== 'F') autoFullscreen(e); });
  addEventListener('keydown', (e) => {
    if (e.target instanceof HTMLInputElement) return;
    if (e.key === 'f' || e.key === 'F') toggleFullscreen();
    if (e.key === 'i' || e.key === 'I') { settings.alwaysInfo = !settings.alwaysInfo; saveSettings(); updateMetaVisibility(); }
    if (e.key === 'Escape' && !panel.hidden && state.server) hidePanel();
  });
  $('gear').addEventListener('click', showSettings);

  let wakeLock = null;
  async function keepAwake() {
    try { if ('wakeLock' in navigator && document.visibilityState === 'visible') wakeLock = await navigator.wakeLock.request('screen'); } catch {}
  }
  document.addEventListener('visibilitychange', () => {
    if (document.visibilityState === 'visible') { keepAwake(); if (state.uri) poll(); }
  });

  // ---------- boot ----------
  function fatal(e) {
    console.error(e);
    showPanel(e && e.message ? e.message : String(e), (body) => {
      body.append(button('Try again', 'primary', () => location.reload()));
      body.append(button('Sign out', 'secondary', () => { store.del('token'); store.del('server'); location.reload(); }));
    });
  }
  const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

  async function boot() {
    applySettings();
    state.token = store.get('token');
    if (!state.token && store.get('pin')) {
      showPanel('Finishing sign-in…');
      state.token = await finishSignIn();
      if (state.token) store.set('token', state.token);
    }
    if (!state.token) return showSignIn();

    showPanel('Finding your Plex server…');
    try {
      state.user = await plexTv('/user', { token: state.token });
    } catch (e) {
      if (e.status === 401) { store.del('token'); return showSignIn('Please sign in again.'); }
      throw e;
    }

    const servers = await listServers(state.token);
    if (!servers.length) throw new Error('No Plex servers found on this account.');
    const savedId = store.get('server');
    let server = servers.find((s) => s.clientIdentifier === savedId);
    if (!server) {
      const owned = servers.filter((s) => s.owned);
      server = servers.length === 1 ? servers[0] : owned.length === 1 ? owned[0] : await chooseServer(servers);
    }
    store.set('server', server.clientIdentifier);
    state.server = server;

    showPanel(`Connecting to ${server.name}…`);
    state.uri = await pickConnection(server);
    hidePanel();
    keepAwake();
    poll();
  }

  boot().catch(fatal);
})();
