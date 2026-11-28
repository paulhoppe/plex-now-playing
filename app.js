/* Plex Now Playing — fullscreen album art for whatever is playing at home.
 *
 * Sources:
 *   - Plex: signs in with Plex (PIN flow), finds your server via plex.tv and polls
 *     /status/sessions directly from the browser.
 *   - Local bridge (optional, bridge/server.mjs): Sonos rooms (incl. AirPlay to Sonos)
 *     and the Music app on the Mac running it.
 * Nothing leaves your browser except requests to plex.tv, your Plex server and your bridge.
 */
(() => {
  'use strict';

  const PRODUCT = 'Plex Now Playing';
  const POLL_MS = 1500;
  const ART_SIZE = 1600;
  const IDLE_CLEAR_MS = 60_000; // fade to black this long after playback stops
  const META_FLASH_MS = 8000;   // show title/artist this long after a track change

  const $ = (id) => document.getElementById(id);
  const params = new URLSearchParams(location.search);
  const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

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
    { onlyMine: true, includeVideo: false, alwaysInfo: false, fill: false, bridgeUrl: '', room: 'auto', skipPlex: false },
    store.get('settings', {})
  );
  // URL options apply to this page load only; they aren't saved unless changed in Settings.
  const stored = { ...settings };
  const fromUrl = new Set();
  const urlOpt = (name, key, fn) => { if (params.has(name)) { settings[key] = fn(params.get(name)); fromUrl.add(key); } };
  urlOpt('info', 'alwaysInfo', (v) => v === '1');
  urlOpt('fill', 'fill', (v) => v === '1');
  urlOpt('user', 'onlyMine', (v) => v !== 'all');
  urlOpt('room', 'room', (v) => v || 'auto');
  urlOpt('bridge', 'bridgeUrl', (v) => normBridge(v));
  let lastSaved = { ...settings };
  const saveSettings = () => {
    for (const k of Object.keys(settings)) {
      if (settings[k] !== lastSaved[k]) fromUrl.delete(k); // changed in the UI: save it
    }
    const out = { ...settings };
    for (const k of fromUrl) out[k] = stored[k];
    store.set('settings', out);
    lastSaved = { ...settings };
  };

  function normBridge(s) {
    s = (s || '').trim().replace(/\/+$/, '');
    if (!s) return '';
    if (!/^https?:\/\//.test(s)) s = 'http://' + s;
    if (!/:\d+$/.test(new URL(s).host) && !/:\d+/.test(s.replace(/^https?:\/\//, ''))) s += ':8787';
    return s;
  }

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
    settings.skipPlex = false; saveSettings();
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

  // ---------- Plex server discovery ----------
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

  // Only HTTPS connections work from an HTTPS page (plex.direct certs).
  async function pickConnection(server) {
    const conns = (server.connections || []).filter((c) => (c.protocol === 'https' || location.protocol === 'http:') && c.uri);
    const direct = conns.filter((c) => !c.relay).sort((a, b) => Number(b.local) - Number(a.local));
    const relay = conns.filter((c) => c.relay);
    const token = server.accessToken;
    if (direct.length) {
      try { return await Promise.any(direct.map((c) => probe(c.uri, token))); } catch {}
    }
    for (const c of relay) {
      try { return await probe(c.uri, token, 8000); } catch {}
    }
    throw new Error('Could not reach the Plex server over HTTPS. In Plex, set Settings → Network → Secure connections to "Preferred" or "Required", and allow this site to access your local network if your browser asks.');
  }

  // ---------- local bridge ----------
  // From an https page (GitHub Pages) Chrome allows http://<lan-ip> requests only as
  // "local network access" (the browser asks once). Images go through fetch → blob
  // for the same reason.
  const bridge = { base: '', ok: false, lastError: '' };
  // Tried automatically when no bridge is set (Settings → Local bridge overrides it).
  const DEFAULT_BRIDGE = 'http://pauls-mac-mini.local:8787';

  function bridgeFetch(path, opts = {}) {
    const sameOrigin = bridge.base === location.origin;
    return fetch(bridge.base + path, sameOrigin ? opts : { ...opts, targetAddressSpace: 'local' });
  }

  async function detectBridge() {
    // Served by the bridge itself?
    if (location.protocol === 'http:' && !settings.bridgeUrl) {
      try {
        const r = await fetch('/api/now', { cache: 'no-store' });
        if (r.ok && (await r.json()).sources) return location.origin;
      } catch {}
    }
    return settings.bridgeUrl || DEFAULT_BRIDGE;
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
  function hint(text) {
    const p = document.createElement('p');
    p.className = 'hint';
    p.textContent = text;
    return p;
  }

  function bridgeField(body, onSaved) {
    const l = document.createElement('label');
    l.className = 'field';
    l.textContent = 'Local bridge (Sonos, Apple Music)';
    const row = document.createElement('div');
    row.className = 'row';
    const input = document.createElement('input');
    input.type = 'text';
    input.placeholder = 'pauls-mac-mini.local:8787';
    input.value = settings.bridgeUrl || (bridge.base === location.origin ? '' : bridge.base);
    input.spellcheck = false;
    input.autocapitalize = 'off';
    const save = button('Save', 'secondary small', async () => {
      settings.bridgeUrl = normBridge(input.value);
      saveSettings();
      bridge.base = await detectBridge();
      bridge.ok = false;
      await pollBridge();
      status.textContent = !bridge.base ? 'Bridge off.' : bridge.ok ? 'Connected.' : `Can't reach the bridge: ${bridge.lastError}`;
      if (onSaved) onSaved();
    });
    row.append(input, save);
    const status = hint(bridge.base ? (bridge.ok ? `Connected to ${bridge.base}` : `Not connected: ${bridge.lastError || 'waiting…'}`) : 'Run bridge/server.mjs on a Mac at home to add Sonos rooms and Apple Music.');
    l.append(row);
    body.append(l, status);
  }

  function showSignIn(msg) {
    // On https (GitHub Pages) most browsers block requests to the http bridge, so the
    // reliable way to Sonos / Apple TV / Music is to open the bridge's own copy of this page.
    const bridgeBlocked = location.protocol === 'https:' && bridge.base && !bridge.ok;
    showPanel(msg || 'Shows full-screen cover art for whatever is playing at home.', (body) => {
      if (bridgeBlocked) {
        body.append(button('Open home display (Sonos, Apple TV, Music)', 'primary', () => {
          location.href = bridge.base + '/' + location.search;
        }));
        body.append(hint(`Opens ${bridge.base.replace(/^https?:\/\//, '')}, the bridge's copy of this page. Works on your home network.`));
      }
      body.append(button('Sign in with Plex', bridgeBlocked ? 'secondary' : 'primary', () => startSignIn().catch(fatal)));
      if (bridge.base && !bridgeBlocked) {
        body.append(button('Continue without Plex', 'secondary', () => {
          settings.skipPlex = true; saveSettings(); hidePanel(); startPolling();
        }));
      }
      bridgeField(body, () => { if (bridge.ok) showSignIn(msg); });
      body.append(hint('Your Plex token is stored only in this browser. Nothing is sent anywhere except plex.tv, your Plex server and your bridge.'));
    });
  }

  function chooseServer(servers) {
    return new Promise((resolve) => {
      showPanel('Pick a Plex server:', (body) => {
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
    const parts = [];
    if (plex.server) parts.push(`Plex: ${plex.server.name}`);
    if (bridge.ok) parts.push(`Bridge: ${bridge.base.replace(/^https?:\/\//, '')}`);
    showPanel(parts.join(' · '), (body) => {
      // Room / source picker
      const l = document.createElement('label');
      l.className = 'field';
      l.textContent = 'Show';
      const sel = document.createElement('select');
      const opts = [['auto', 'Whatever is playing (auto)']];
      const seen = new Map();
      for (const c of lastCandidates) seen.set(c.id, `${c.room} — ${c.service}`);
      const byRoom = lastCandidates.find((c) => (c.room || '').toLowerCase() === settings.room.toLowerCase());
      const selected = byRoom ? byRoom.id : settings.room;
      if (selected !== 'auto' && !seen.has(selected)) seen.set(selected, selected);
      for (const [id, name] of seen) opts.push([id, name]);
      for (const [v, t] of opts) {
        const o = document.createElement('option');
        o.value = v; o.textContent = t; o.selected = v === selected;
        sel.append(o);
      }
      sel.addEventListener('change', () => { settings.room = sel.value; saveSettings(); current = null; tick(); });
      l.append(sel);
      body.append(l);

      const toggle = (key, label) => {
        const t = document.createElement('label');
        const cb = document.createElement('input');
        cb.type = 'checkbox';
        cb.checked = !!settings[key];
        cb.addEventListener('change', () => { settings[key] = cb.checked; saveSettings(); applySettings(); tick(); });
        t.append(cb, document.createTextNode(label));
        body.append(t);
      };
      toggle('onlyMine', 'Plex: only my own playback');
      toggle('includeVideo', 'Plex: also show movies & TV posters');
      toggle('alwaysInfo', 'Always show title & artist');
      toggle('fill', 'Fill the whole screen (crop)');

      bridgeField(body);

      body.append(button('Done', 'primary', hidePanel));
      if (plex.server) body.append(button('Switch Plex server', 'secondary', () => { store.del('server'); location.reload(); }));
      if (plex.token) {
        body.append(button('Sign out of Plex', 'secondary', () => {
          store.del('token'); store.del('server'); settings.skipPlex = !!bridge.base; saveSettings(); location.reload();
        }));
      } else {
        body.append(button('Sign in with Plex', 'secondary', () => startSignIn().catch(fatal)));
      }
    });
  }

  function applySettings() {
    document.body.classList.toggle('mode-fill', !!settings.fill);
    updateMetaVisibility();
  }

  // ---------- UI: artwork ----------
  const art = [$('artA'), $('artB')];
  let front = 0;
  let currentArtKey = null;
  let objectUrls = [null, null];
  let metaFlashUntil = 0;
  let lastActivity = Date.now();

  // art: { key, url, blob } — blob=true means fetch it (local-network bridge)
  async function showArt(a) {
    const key = a ? a.key : null;
    if (key === currentArtKey) return;
    currentArtKey = key;
    if (!a) { art.forEach((el) => el.classList.remove('on')); return; }
    let src = a.url;
    let objUrl = null;
    if (a.blob) {
      try {
        const r = await bridgeFetch(a.url.slice(bridge.base.length));
        if (!r.ok) throw new Error(String(r.status));
        objUrl = src = URL.createObjectURL(await r.blob());
      } catch { if (currentArtKey === key) currentArtKey = null; return; }
    }
    if (currentArtKey !== key) { if (objUrl) URL.revokeObjectURL(objUrl); return; }
    const img = new Image();
    img.onload = () => {
      if (currentArtKey !== key) { if (objUrl) URL.revokeObjectURL(objUrl); return; }
      const back = 1 - front;
      art[back].src = src;
      if (objectUrls[back]) { const old = objectUrls[back]; setTimeout(() => URL.revokeObjectURL(old), 2000); }
      objectUrls[back] = objUrl;
      art[back].classList.add('on');
      art[front].classList.remove('on');
      front = back;
    };
    img.onerror = () => { if (currentArtKey === key) currentArtKey = null; };
    img.src = src;
  }

  function setMeta(item) {
    const meta = $('meta');
    if (!item) { meta.classList.remove('has'); return; }
    $('title').textContent = item.title || '';
    const sub = [item.artist, item.album].filter(Boolean).join(' — ');
    $('sub').textContent = [sub, item.room].filter(Boolean).join(' · ');
    meta.classList.add('has');
  }

  function updateMetaVisibility() {
    const now = Date.now();
    const show = settings.alwaysInfo || now < metaFlashUntil || now - lastActivity < 3000;
    document.body.classList.toggle('show-meta', show);
  }

  // ---------- Plex source ----------
  const plex = { token: null, server: null, uri: null, user: null, failures: 0 };

  function isMine(item) {
    if (!settings.onlyMine || !plex.user) return true;
    const u = item.User || {};
    const names = [plex.user.username, plex.user.title, plex.user.email].filter(Boolean).map((s) => s.toLowerCase());
    return String(u.id) === String(plex.user.id) || names.includes(String(u.title || '').toLowerCase());
  }

  function thumbFor(item) {
    if (item.type === 'track') return item.parentThumb || item.thumb || item.grandparentThumb;
    if (item.type === 'episode') return item.grandparentThumb || item.parentThumb || item.thumb;
    return item.thumb;
  }

  function plexArtUrl(thumb) {
    const q = new URLSearchParams({
      width: ART_SIZE, height: ART_SIZE, minSize: 1, upscale: 1,
      url: thumb, 'X-Plex-Token': plex.server.accessToken,
    });
    return `${plex.uri}/photo/:/transcode?${q.toString()}`;
  }

  async function pollPlex() {
    if (!plex.uri) return [];
    try {
      const res = await fetch(`${plex.uri}/status/sessions?X-Plex-Token=${encodeURIComponent(plex.server.accessToken)}`, {
        headers: { Accept: 'application/json' },
        cache: 'no-store',
      });
      if (res.status === 401) {
        store.del('token'); store.del('server'); plex.uri = null;
        if (!bridge.ok) showSignIn('Your Plex sign-in expired. Please sign in again.');
        return [];
      }
      if (!res.ok) throw new Error(String(res.status));
      const data = await res.json();
      plex.failures = 0;
      const items = ((data.MediaContainer && data.MediaContainer.Metadata) || []).filter((m) =>
        (m.type === 'track' || (settings.includeVideo && (m.type === 'movie' || m.type === 'episode'))) && isMine(m));
      return items.map((m) => {
        const st = m.Player && m.Player.state;
        const thumb = thumbFor(m);
        const isTrack = m.type === 'track';
        return {
          id: 'plex:' + ((m.Player && m.Player.machineIdentifier) || m.sessionKey),
          service: 'Plex',
          room: (m.Player && (m.Player.title || m.Player.product)) || 'Plex',
          state: st === 'paused' ? 'paused' : 'playing',
          title: m.title,
          artist: isTrack ? (m.originalTitle || m.grandparentTitle) : m.grandparentTitle,
          album: isTrack ? m.parentTitle : m.year,
          trackKey: 'plex:' + (m.ratingKey || m.key),
          art: thumb ? { key: 'plex:' + thumb, url: plexArtUrl(thumb), blob: false } : null,
        };
      });
    } catch (e) {
      plex.failures++;
      if (plex.failures >= 5) {
        plex.failures = 0;
        try { plex.uri = await pickConnection(plex.server); } catch {}
      }
      return [];
    }
  }

  // ---------- bridge source ----------
  async function pollBridge() {
    if (!bridge.base) return [];
    try {
      const r = await bridgeFetch('/api/now', { cache: 'no-store' });
      if (!r.ok) throw new Error('HTTP ' + r.status);
      const data = await r.json();
      bridge.ok = true; bridge.lastError = '';
      return (data.sources || []).filter((s) => s.state !== 'stopped' && (s.title || s.art)).map((s) => ({
        id: s.id,
        service: s.service || s.kind,
        room: s.room,
        state: s.state,
        title: s.title,
        artist: s.artist,
        album: s.album,
        trackKey: s.id + ':' + [s.artist, s.title].join('|'),
        art: s.art ? { key: s.art, url: bridge.base + s.art, blob: true } : null,
        artPending: !!s.artPending,
        startedAt: s.startedAgo != null ? Date.now() - s.startedAgo : undefined,
      }));
    } catch (e) {
      bridge.ok = false;
      bridge.lastError = e.message === 'Failed to fetch'
        ? 'blocked or offline (allow local network access, or open the bridge address directly)'
        : e.message;
      return [];
    }
  }

  // ---------- picking what to show ----------
  let current = null;      // id of the source on screen
  let lastCandidates = [];
  let stoppedAt = 0;
  let shownTrack = null;

  // When each source started playing, as seen by this page (the bridge reports its own,
  // which also covers sources that were already playing when the page loaded).
  const PLAY_GAP_MS = 8000;
  const playSeen = new Map(); // id -> { since, lastSeen }
  function startedAt(c) {
    const now = Date.now();
    let p = playSeen.get(c.id);
    if (!p || now - p.lastSeen > PLAY_GAP_MS) p = { since: now, lastSeen: now };
    p.lastSeen = now;
    if (c.startedAt != null) p.since = c.startedAt;
    playSeen.set(c.id, p);
    return p.since;
  }

  function choose(cands) {
    if (settings.room !== 'auto') {
      const want = settings.room.toLowerCase();
      cands = cands.filter((c) => c.id === settings.room || (c.room || '').toLowerCase() === want);
    }
    // Follow whatever was started most recently; a track change doesn't count as a start.
    const playing = cands.filter((c) => c.state === 'playing')
      .map((c) => ({ c, t: startedAt(c) + (c.id === current ? 1 : 0) })) // ties: stay put
      .sort((a, b) => b.t - a.t);
    if (playing.length) return playing[0].c;
    const cur = cands.find((c) => c.id === current);
    if (cur) return cur;                    // paused: keep showing it (dimmed)
    if (settings.room !== 'auto') return cands[0] || null;
    return null;
  }

  function render(item) {
    if (!item) {
      if (!stoppedAt) stoppedAt = Date.now();
      document.body.classList.add('paused');
      if (!shownTrack || Date.now() - stoppedAt > IDLE_CLEAR_MS) {
        showArt(null); setMeta(null); shownTrack = null; current = null;
        document.title = PRODUCT;
        document.body.classList.add('idle');
      }
      return;
    }
    stoppedAt = 0;
    document.body.classList.remove('idle');
    current = item.id;
    document.body.classList.toggle('paused', item.state === 'paused');
    if (item.trackKey !== shownTrack) {
      shownTrack = item.trackKey;
      metaFlashUntil = Date.now() + META_FLASH_MS;
      document.title = `${item.title || item.room} — ${PRODUCT}`;
    }
    setMeta(item);
    if (!item.artPending) showArt(item.art);
    updateMetaVisibility();
  }

  let pollTimer = null;
  let polling = false;
  async function tick() {
    clearTimeout(pollTimer);
    const [p, b] = await Promise.all([pollPlex(), pollBridge()]);
    lastCandidates = [...p, ...b];
    render(choose(lastCandidates));
    if (polling) pollTimer = setTimeout(tick, POLL_MS);
  }
  function startPolling() {
    if (polling) return;
    polling = true;
    keepAwake();
    tick();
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
  addEventListener('keydown', (e) => {
    if (e.target instanceof HTMLInputElement || e.target instanceof HTMLSelectElement) return;
    if (e.key !== 'f' && e.key !== 'F') autoFullscreen(e);
    if (e.key === 'f' || e.key === 'F') toggleFullscreen();
    if (e.key === 'i' || e.key === 'I') { settings.alwaysInfo = !settings.alwaysInfo; saveSettings(); updateMetaVisibility(); }
    if (e.key === 'Escape' && !panel.hidden && polling) hidePanel();
  });
  $('gear').addEventListener('click', showSettings);

  async function keepAwake() {
    try { if ('wakeLock' in navigator && document.visibilityState === 'visible') await navigator.wakeLock.request('screen'); } catch {}
  }
  document.addEventListener('visibilitychange', () => {
    if (document.visibilityState === 'visible' && polling) { keepAwake(); tick(); }
  });

  // ---------- boot ----------
  function fatal(e) {
    console.error(e);
    showPanel(e && e.message ? e.message : String(e), (body) => {
      body.append(button('Try again', 'primary', () => location.reload()));
      if (bridge.ok) body.append(button('Continue without Plex', 'secondary', () => { hidePanel(); startPolling(); }));
      body.append(button('Sign out of Plex', 'secondary', () => { store.del('token'); store.del('server'); location.reload(); }));
    });
  }

  async function connectPlex() {
    showPanel('Finding your Plex server…');
    try {
      plex.user = await plexTv('/user', { token: plex.token });
    } catch (e) {
      if (e.status === 401) { store.del('token'); plex.token = null; return false; }
      throw e;
    }
    const servers = await listServers(plex.token);
    if (!servers.length) throw new Error('No Plex servers found on this account.');
    const savedId = store.get('server');
    let server = servers.find((s) => s.clientIdentifier === savedId);
    if (!server) {
      const owned = servers.filter((s) => s.owned);
      server = servers.length === 1 ? servers[0] : owned.length === 1 ? owned[0] : await chooseServer(servers);
    }
    store.set('server', server.clientIdentifier);
    plex.server = server;
    showPanel(`Connecting to ${server.name}…`);
    plex.uri = await pickConnection(server);
    return true;
  }

  async function boot() {
    applySettings();
    bridge.base = await detectBridge();
    if (bridge.base) await pollBridge();

    plex.token = store.get('token');
    if (!plex.token && store.get('pin')) {
      showPanel('Finishing sign-in…');
      plex.token = await finishSignIn();
      if (plex.token) store.set('token', plex.token);
    }

    if (plex.token) {
      try {
        if (!(await connectPlex())) return showSignIn('Please sign in to Plex again.');
      } catch (e) {
        if (!bridge.ok) throw e;
        console.warn('Plex unavailable, continuing with bridge only:', e);
      }
    } else if (!bridge.ok && !(settings.skipPlex && bridge.base)) {
      // No Plex and no reachable bridge: nothing to show yet, so ask.
      return showSignIn();
    }
    // With a working bridge, start straight away; Plex sign-in stays in ⚙︎ Settings.

    hidePanel();
    startPolling();
  }

  boot().catch(fatal);
})();
