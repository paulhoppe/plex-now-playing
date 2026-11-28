#!/usr/bin/env node
/* Plex Now Playing — local bridge.
 *
 * Runs on a computer on your home network (e.g. the Mac mini) and reports what's
 * playing on things a web page can't reach by itself:
 *   - Sonos rooms (local UPnP on port 1400), including AirPlay to Sonos
 *   - Apple Music (the Music app) on this Mac
 * It also serves the display page, so http://<this-mac>.local:8787/ works directly.
 *
 * Zero dependencies. Node 16+ (Node 16 is the last that runs on macOS 10.13).
 *   PORT=8787               port to listen on
 *   SONOS_HOSTS=ip,ip       skip discovery and use these speakers
 *   HIRES_ART=0             don't look up high-res covers on the iTunes Search API
 *   MUSIC_APP=0             don't read the Music app
 *   SONOS=0                 don't look for Sonos (e.g. a MacBook bridge that only reads Music)
 *   PEERS=host[:port],...   merge in other bridges' sources (e.g. a MacBook's Music app)
 *   APPLETV=host,...        Apple TVs to read (needs Python with pyatv; see bridge/appletv.py)
 *   PYTHON=/path/to/python3 Python that has pyatv installed (default: python3)
 */
import http from 'node:http';
import https from 'node:https';
import dgram from 'node:dgram';
import os from 'node:os';
import fs from 'node:fs';
import path from 'node:path';
import crypto from 'node:crypto';
import { execFile, spawn } from 'node:child_process';
import { fileURLToPath } from 'node:url';

const PORT = Number(process.env.PORT || 8787);
const HIRES = process.env.HIRES_ART !== '0';
const HIRES_PX = Number(process.env.HIRES_PX || 2000); // Apple serves up to 3000
const MUSIC_APP = process.env.MUSIC_APP !== '0' && process.platform === 'darwin' && parseInt(os.release(), 10) >= 19; // Music app: macOS 10.15+
const WEB_ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const HOSTNAME = os.hostname().replace(/\.local$/, '');

const log = (...a) => console.log(new Date().toISOString().slice(11, 19), ...a);
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const sha = (s) => crypto.createHash('sha1').update(s).digest('hex').slice(0, 12);

// ---------------------------------------------------------------- state
/** id -> { id, kind, room, state, title, artist, album, artKey, art: {url?|buf?,type?}, updated } */
const sources = new Map();

// ---------------------------------------------------------------- helpers
const decode = (s) => (s || '')
  .replace(/&lt;/g, '<').replace(/&gt;/g, '>').replace(/&quot;/g, '"')
  .replace(/&apos;/g, "'").replace(/&#39;/g, "'").replace(/&amp;/g, '&');
const tag = (xml, name) => {
  const m = xml.match(new RegExp(`<${name}(?:\\s[^>]*)?>([\\s\\S]*?)</${name}>`));
  return m ? decode(m[1]).trim() : '';
};

// Minimal fetch-alike on node:http/https, so the bridge also runs on Node 16
// (the last Node that supports macOS 10.13, which has no global fetch).
function fetchWithTimeout(url, opts = {}, ms = 5000, redirects = 3) {
  return new Promise((resolve, reject) => {
    const u = new URL(url);
    const lib = u.protocol === 'https:' ? https : http;
    const headers = { ...(opts.headers || {}) };
    // Sonos doesn't accept chunked request bodies, so always send a length.
    if (opts.body != null) headers['Content-Length'] = Buffer.byteLength(opts.body);
    const req = lib.request(u, { method: opts.method || 'GET', headers, timeout: ms }, (res) => {
      if (res.statusCode >= 300 && res.statusCode < 400 && res.headers.location && redirects > 0) {
        res.resume();
        return resolve(fetchWithTimeout(new URL(res.headers.location, u).toString(), opts, ms, redirects - 1));
      }
      const chunks = [];
      res.on('data', (c) => chunks.push(c));
      res.on('end', () => {
        const buf = Buffer.concat(chunks);
        resolve({
          ok: res.statusCode >= 200 && res.statusCode < 300,
          status: res.statusCode,
          headers: { get: (k) => res.headers[k.toLowerCase()] || null },
          buffer: async () => buf,
          text: async () => buf.toString('utf8'),
          json: async () => JSON.parse(buf.toString('utf8')),
        });
      });
      res.on('error', reject);
    });
    req.on('timeout', () => req.destroy(new Error('timeout')));
    req.on('error', reject);
    if (opts.body) req.write(opts.body);
    req.end();
  });
}

// ---------------------------------------------------------------- high-res art (iTunes Search API)
const hiresCache = new Map(); // key -> url | null
const norm = (s) => (s || '').toLowerCase().normalize('NFKD').replace(/[̀-ͯ]/g, '')
  .replace(/\(.*?\)|\[.*?\]/g, '').replace(/[^a-z0-9]+/g, ' ').trim();

const firstArtist = (a) => (a || '').split(/\s*(?:,|&|\bfeat\.?|\bft\.?|\bwith\b|\bx\b|\/)\s*/i)[0].trim();
const namesMatch = (x, y) => x && y && (x === y || x.startsWith(y) || y.startsWith(x));
const artistsMatch = (mine, theirs) => {
  const a = norm(mine); const b = norm(theirs);
  const fa = norm(firstArtist(mine)); const fb = norm(firstArtist(theirs));
  return a.includes(b) || b.includes(a) || (fa && fa === fb);
};

async function itunesSearch(term, entity) {
  const q = new URLSearchParams({ term, media: 'music', entity, limit: '15' });
  const res = await fetchWithTimeout(`https://itunes.apple.com/search?${q}`, {}, 6000);
  if (!res.ok) throw new Error('itunes ' + res.status);
  return (await res.json()).results || [];
}

// Find Apple's artwork for a track. AirPlay metadata is often a bit off (multi-artist
// strings, album names that don't match the store), so try several searches:
// album by artist, song by artist, then the same with just the first artist.
async function hiresArt(artist, album, title) {
  const placeholder = (x) => /^unknown( artist| album| title)?$/i.test((x || '').trim());
  if (placeholder(artist)) artist = '';
  if (placeholder(album)) album = '';
  if (placeholder(title)) title = '';
  if (!HIRES || !artist || !(album || title)) return null;
  const key = [norm(artist), norm(album), norm(title)].join('|');
  if (hiresCache.has(key)) return hiresCache.get(key);
  hiresCache.set(key, null); // don't hammer the API while a lookup is in flight
  const tries = [];
  const artists = [...new Set([artist, firstArtist(artist)].filter(Boolean))];
  for (const a of artists) {
    if (album) tries.push({ term: `${a} ${album}`, entity: 'album', field: 'collectionName', want: album });
    if (title) tries.push({ term: `${a} ${title}`, entity: 'song', field: 'trackName', want: title });
  }
  try {
    for (const t of tries) {
      const results = await itunesSearch(t.term, t.entity);
      const want = norm(t.want);
      const hit = results.find((r) => artistsMatch(artist, r.artistName) && namesMatch(norm(r[t.field]), want));
      if (hit && hit.artworkUrl100) {
        const url = hit.artworkUrl100.replace(/\/\d+x\d+bb\./, `/${HIRES_PX}x${HIRES_PX}bb.`);
        hiresCache.set(key, url);
        log('hi-res art:', artist, '—', album || title, `(${t.entity} search)`);
        return url;
      }
    }
    log('no hi-res art found:', artist, '—', album, '/', title);
    return null;
  } catch (e) {
    hiresCache.delete(key);
    return null;
  }
}

// ---------------------------------------------------------------- Sonos
const SOAP = (service, action, body = '') => `<?xml version="1.0" encoding="utf-8"?>
<s:Envelope xmlns:s="http://schemas.xmlsoap.org/soap/envelope/" s:encodingStyle="http://schemas.xmlsoap.org/soap/encoding/">
<s:Body><u:${action} xmlns:u="urn:schemas-upnp-org:service:${service}:1">${body}</u:${action}></s:Body></s:Envelope>`;

async function sonosCall(ip, pathName, service, action, body = '<InstanceID>0</InstanceID>') {
  const res = await fetchWithTimeout(`http://${ip}:1400${pathName}`, {
    method: 'POST',
    headers: {
      'Content-Type': 'text/xml; charset="utf-8"',
      SOAPACTION: `"urn:schemas-upnp-org:service:${service}:1#${action}"`,
    },
    body: SOAP(service, action, body),
  }, 4000);
  if (!res.ok) throw new Error(`${ip} ${action} ${res.status}`);
  return res.text();
}

const knownSpeakers = new Set((process.env.SONOS_HOSTS || '').split(',').map((s) => s.trim()).filter(Boolean));
let coordinators = []; // [{ uuid, ip, room }]

function ssdpDiscover(ms = 3000) {
  return new Promise((resolve) => {
    const found = new Set();
    const sock = dgram.createSocket({ type: 'udp4', reuseAddr: true });
    const msg = Buffer.from([
      'M-SEARCH * HTTP/1.1', 'HOST: 239.255.255.250:1900', 'MAN: "ssdp:discover"', 'MX: 1',
      'ST: urn:schemas-upnp-org:device:ZonePlayer:1', '', '',
    ].join('\r\n'));
    sock.on('message', (buf, rinfo) => { if (/Sonos/i.test(buf.toString())) found.add(rinfo.address); });
    sock.on('error', () => {});
    sock.bind(() => {
      try { sock.setBroadcast(true); } catch {}
      for (let i = 0; i < 3; i++) setTimeout(() => sock.send(msg, 1900, '239.255.255.250', () => {}), i * 300);
    });
    setTimeout(() => { try { sock.close(); } catch {} resolve([...found]); }, ms);
  });
}

async function refreshTopology() {
  if (!process.env.SONOS_HOSTS) for (const ip of await ssdpDiscover()) knownSpeakers.add(ip);
  for (const ip of knownSpeakers) {
    try {
      const xml = decode(await sonosCall(ip, '/ZoneGroupTopology/Control', 'ZoneGroupTopology', 'GetZoneGroupState', ''));
      const groups = [];
      for (const g of xml.matchAll(/<ZoneGroup Coordinator="([^"]+)"[^>]*>([\s\S]*?)<\/ZoneGroup>/g)) {
        const members = [...g[2].matchAll(/<ZoneGroupMember\s[^>]*?UUID="([^"]+)"[^>]*?Location="http:\/\/([\d.]+):1400[^"]*"[^>]*?ZoneName="([^"]+)"([^>]*)>/g)]
          .map((m) => ({ uuid: m[1], ip: m[2], room: decode(m[3]), invisible: /Invisible="1"/.test(m[4]) }));
        members.forEach((m) => knownSpeakers.add(m.ip));
        const coord = members.find((m) => m.uuid === g[1]);
        if (!coord) continue;
        const rooms = [...new Set(members.filter((m) => !m.invisible).map((m) => m.room))];
        groups.push({ uuid: coord.uuid, ip: coord.ip, room: rooms.join(' + ') || coord.room });
      }
      if (groups.length) {
        const before = coordinators.map((c) => c.room).join(', ');
        coordinators = groups;
        const after = groups.map((c) => c.room).join(', ');
        if (before !== after) log('sonos rooms:', after);
        // drop sources for rooms that are no longer group coordinators
        for (const id of sources.keys()) if (id.startsWith('sonos:') && !groups.some((g) => 'sonos:' + g.uuid === id)) sources.delete(id);
        return;
      }
    } catch (e) { if (process.env.DEBUG) log("topology", ip, e.message); }
  }
}

const SONOS_STATE = { PLAYING: 'playing', TRANSITIONING: 'playing', PAUSED_PLAYBACK: 'paused', STOPPED: 'stopped' };

async function pollSonos(c) {
  const id = 'sonos:' + c.uuid;
  try {
    const [ti, pi] = await Promise.all([
      sonosCall(c.ip, '/MediaRenderer/AVTransport/Control', 'AVTransport', 'GetTransportInfo'),
      sonosCall(c.ip, '/MediaRenderer/AVTransport/Control', 'AVTransport', 'GetPositionInfo'),
    ]);
    const state = SONOS_STATE[tag(ti, 'CurrentTransportState')] || 'stopped';
    const meta = tag(pi, 'TrackMetaData'); // DIDL-Lite, already entity-decoded once
    const uri = tag(pi, 'TrackURI');
    let title = tag(meta, 'dc:title');
    let artist = tag(meta, 'dc:creator');
    let album = tag(meta, 'upnp:album');
    const stream = tag(meta, 'r:streamContent');
    // Radio streams put "Artist - Title" in streamContent
    if (stream && / - /.test(stream) && !/^x-sonos-(htastream|vli)/.test(uri)) {
      const [a, ...t] = stream.split(' - ');
      artist = a.trim(); title = t.join(' - ').trim(); album = album || tag(meta, 'dc:title');
    }
    if (/^x-rincon:/.test(uri)) return; // grouped member; coordinator reports it
    const isTv = /^x-sonos-htastream:/.test(uri);
    const isAirplay = /airplay/i.test(uri);
    let artPath = tag(meta, 'upnp:albumArtURI');
    const artUrl = artPath ? (artPath.startsWith('http') ? artPath : `http://${c.ip}:1400${artPath}`) : null;

    const prev = sources.get(id);
    const artKey = sha([artist, album || title, artUrl].join('|'));
    const item = {
      id, kind: 'sonos', room: c.room, state: isTv ? 'stopped' : state,
      service: isAirplay ? 'AirPlay' : 'Sonos',
      title, artist, album, artKey,
      // On a new track, give the hi-res lookup a moment before showing Sonos's own (smaller)
      // cover, so the picture changes once instead of twice.
      art: prev && prev.artKey === artKey ? prev.art : { url: artUrl, waitUntil: Date.now() + HIRES_WAIT_MS },
      updated: Date.now(),
    };
    if (!title && !artUrl) item.state = 'stopped';
    sources.set(id, item);
    if (!(prev && prev.artKey === artKey) && item.state !== 'stopped') {
      hiresArt(artist, album, title).then((u) => {
        const cur = sources.get(id);
        if (cur && cur.artKey === artKey) cur.art = u ? { url: u, hires: true } : { url: cur.art.url };
      });
    }
  } catch (e) { if (process.env.DEBUG) log("sonos", c.room, e.message);
    const prev = sources.get(id);
    if (prev) prev.state = 'stopped';
  }
}

async function sonosLoop() {
  let last = 0;
  for (;;) {
    if (Date.now() - last > 60_000 || !coordinators.length) { await refreshTopology(); last = Date.now(); }
    await Promise.all(coordinators.map(pollSonos));
    await sleep(coordinators.length ? 1000 : 10_000);
  }
}

// ---------------------------------------------------------------- Apple Music (Music app on this Mac)
const MUSIC_SCRIPT = `
if application "Music" is not running then return "stopped"
tell application "Music"
  set ps to player state as text
  if ps is "stopped" then return "stopped"
  set t to current track
  set out to ps & linefeed & (name of t) & linefeed & (artist of t) & linefeed & (album of t) & linefeed & (persistent ID of t)
  return out
end tell`;

const ART_SCRIPT = (file) => `
tell application "Music"
  set t to current track
  if (count of artworks of t) is 0 then return "none"
  set d to raw data of artwork 1 of t
end tell
set f to open for access (POSIX file "${file}") with write permission
set eof f to 0
write d to f
close access f
return "ok"`;

const osa = (script) => new Promise((resolve, reject) =>
  execFile('osascript', ['-e', script], { timeout: 8000 }, (err, out) => (err ? reject(err) : resolve(out.trim()))));

let musicWarned = false;
async function pollMusic() {
  const id = 'music:' + HOSTNAME;
  try {
    const out = await osa(MUSIC_SCRIPT);
    if (out === 'stopped') { sources.delete(id); return; }
    const [st, title, artist, album, pid] = out.split('\n');
    const state = st === 'playing' ? 'playing' : 'paused';
    const prev = sources.get(id);
    const artKey = sha(pid + album);
    const item = {
      id, kind: 'music', room: `${HOSTNAME} (Music)`, service: 'Apple Music', state, title, artist, album, artKey,
      art: prev && prev.artKey === artKey ? prev.art : null, updated: Date.now(),
    };
    sources.set(id, item);
    if (!(prev && prev.artKey === artKey)) {
      const file = path.join(os.tmpdir(), `pnp-music-art-${process.pid}`);
      osa(ART_SCRIPT(file)).then((r) => {
        const cur = sources.get(id);
        if (r === 'ok' && cur && cur.artKey === artKey && !(cur.art && cur.art.hires)) {
          const buf = fs.readFileSync(file);
          cur.art = { buf, type: buf[0] === 0x89 ? 'image/png' : 'image/jpeg' };
        }
      }).catch(() => {});
      hiresArt(artist, album, title).then((u) => {
        const cur = sources.get(id);
        if (u && cur && cur.artKey === artKey) cur.art = { url: u, hires: true };
      });
    }
  } catch (e) {
    if (!musicWarned) { musicWarned = true; log(`Music not readable (allow Automation access in System Settings → Privacy):`, e.message.split('\n')[0]); }
    sources.delete(id);
  }
}

async function musicLoop() {
  for (;;) { await pollMusic(); await sleep(2000); }
}

// ---------------------------------------------------------------- Apple TV (via bridge/appletv.py + pyatv)
const APPLETV = (process.env.APPLETV || '').split(',').map((s) => s.trim()).filter(Boolean);

function appleTvLoop() {
  const script = path.join(path.dirname(fileURLToPath(import.meta.url)), 'appletv.py');
  const py = process.env.PYTHON || 'python3';
  const child = spawn(py, [script, ...APPLETV], { stdio: ['ignore', 'pipe', 'pipe'] });
  const mine = new Set();
  let buf = '';
  child.stdout.on('data', (d) => {
    buf += d;
    let i;
    while ((i = buf.indexOf('\n')) >= 0) {
      const line = buf.slice(0, i); buf = buf.slice(i + 1);
      let m; try { m = JSON.parse(line); } catch { continue; }
      mine.add(m.id);
      const prev = sources.get(m.id);
      const artKey = sha([m.artist, m.album, m.title].join('|')); // per track
      const same = prev && prev.artKey === artKey;
      let art = same ? prev.art : null;
      // The Apple TV's own (small) artwork often arrives a few seconds after the track
      // starts; use it until/unless the hi-res lookup finds something better.
      if (m.art && !(art && art.hires)) {
        try { const b = fs.readFileSync(m.art); art = { buf: b, type: b[0] === 0x89 ? 'image/png' : 'image/jpeg' }; } catch {}
      }
      sources.set(m.id, {
        id: m.id, kind: 'appletv', room: m.name, service: 'Apple TV', state: m.state,
        title: m.title, artist: m.artist, album: m.album, artKey, art, updated: Date.now(),
      });
      if (!same && m.state !== 'stopped') {
        hiresArt(m.artist, m.album, m.title).then((u) => {
          const cur = sources.get(m.id);
          if (u && cur && cur.artKey === artKey) cur.art = { url: u, hires: true };
        });
      }
    }
  });
  child.stderr.on('data', (d) => { if (process.env.DEBUG) log('appletv:', String(d).trim()); });
  child.on('error', (e) => log('appletv reader failed to start:', e.message));
  child.on('exit', (code) => {
    for (const id of mine) sources.delete(id);
    log(`appletv reader exited (${code}); restarting in 15s`);
    setTimeout(appleTvLoop, 15000);
  });
}

// ---------------------------------------------------------------- peers (other bridges)
// e.g. the Mac mini bridge (Sonos) pulls in the Music app from a MacBook bridge, so the
// page only needs one bridge address.
const PEERS = (process.env.PEERS || '').split(',').map((s) => s.trim()).filter(Boolean)
  .map((s) => (/^https?:\/\//.test(s) ? s : 'http://' + s).replace(/\/+$/, ''))
  .map((s) => (/:\d+$/.test(s) ? s : s + ':8787'));

async function peerLoop(base) {
  let down = false;
  for (;;) {
    const mine = new Set();
    try {
      const r = await fetchWithTimeout(base + '/api/now', {}, 4000);
      if (!r.ok) throw new Error('HTTP ' + r.status);
      const data = await r.json();
      for (const s of data.sources || []) {
        if (s.via) continue; // only the peer's own sources, never what it got from others
        const artKey = s.art ? (new URL(s.art, base).searchParams.get('v') || s.art) : '';
        sources.set(s.id, {
          ...s, via: base, artKey,
          art: s.art ? { url: base + s.art, hires: artKey.endsWith('h') } : null,
        });
        mine.add(s.id);
      }
      if (down) { down = false; log('peer back:', base); }
    } catch (e) {
      if (!down) { down = true; log('peer unreachable:', base, e.message); }
    }
    for (const [id, s] of sources) if (s.via === base && !mine.has(id)) sources.delete(id);
    await sleep(1000);
  }
}

// ---------------------------------------------------------------- HTTP
const MIME = { '.html': 'text/html; charset=utf-8', '.js': 'text/javascript', '.css': 'text/css', '.png': 'image/png', '.webmanifest': 'application/manifest+json', '.json': 'application/json', '.svg': 'image/svg+xml' };
const STATIC = new Set(['/index.html', '/app.js', '/style.css', '/manifest.webmanifest', '/icon-192.png', '/icon-512.png']);

function cors(req, res) {
  res.setHeader('Access-Control-Allow-Origin', '*');
  res.setHeader('Access-Control-Allow-Methods', 'GET, OPTIONS');
  res.setHeader('Access-Control-Allow-Headers', '*');
  // Chrome Private/Local Network Access preflight from https pages (e.g. GitHub Pages)
  if (req.headers['access-control-request-private-network']) res.setHeader('Access-Control-Allow-Private-Network', 'true');
  if (req.headers['access-control-request-local-network']) res.setHeader('Access-Control-Allow-Local-Network', 'true');
}

// When each source started playing, so the page can follow whatever was started most
// recently (e.g. AirPlay started while Sonos keeps playing). A short pause or a blip in
// the Apple TV's state doesn't count as a new start.
const PLAY_GAP_MS = 8000;
const playing = new Map(); // id -> { since, lastSeen }
function trackStarts() {
  const now = Date.now();
  for (const s of sources.values()) {
    if (s.state !== 'playing') continue;
    const p = playing.get(s.id);
    if (p && now - p.lastSeen < PLAY_GAP_MS) p.lastSeen = now;
    else playing.set(s.id, { since: now, lastSeen: now });
  }
  for (const [id, p] of playing) if (now - p.lastSeen > 60_000) playing.delete(id);
}
setInterval(trackStarts, 500);
const startedAgo = (s) => {
  const p = s.state === 'playing' && playing.get(s.id);
  return p ? Date.now() - p.since : undefined;
};

const HIRES_WAIT_MS = 1500;
const artWaiting = (s) => !!(s.art && s.art.waitUntil && s.art.waitUntil > Date.now());
const publicItem = (s) => ({
  id: s.id, kind: s.kind, room: s.room, service: s.service, state: s.state,
  title: s.title, artist: s.artist, album: s.album,
  // v changes whenever the image does (track change, late Apple TV art, hi-res swap)
  artPending: artWaiting(s) || undefined, // the page keeps the old cover a moment longer
  art: !artWaiting(s) && s.art && (s.art.url || s.art.buf)
    ? `/api/art?id=${encodeURIComponent(s.id)}&v=${s.via ? s.artKey : `${s.artKey}-${s.art.hires ? 'h' : s.art.buf ? 'b' + s.art.buf.length : 'u'}`}` : null,
  updated: s.updated,
  startedAgo: startedAgo(s), // ms since it started playing (bridge clock independent)
  via: s.via ? s.via.replace(/^https?:\/\//, '') : undefined,
});

// Remote art (Sonos, Apple, peers) is downloaded once and kept with the source, so the
// page gets it instantly. Started as soon as the art is known, before the page asks.
const imageCache = new Map(); // url -> Promise<{buf,type}>
function loadImage(url) {
  if (!imageCache.has(url)) {
    const p = fetchWithTimeout(url, {}, 15000).then(async (up) => {
      if (!up.ok) throw new Error(String(up.status));
      return { buf: await up.buffer(), type: up.headers.get('content-type') || 'image/jpeg' };
    });
    p.catch(() => imageCache.delete(url));
    imageCache.set(url, p);
    while (imageCache.size > 40) imageCache.delete(imageCache.keys().next().value);
  }
  return imageCache.get(url);
}
function prefetchArt() {
  for (const s of sources.values()) if (s.art && s.art.url && s.state !== 'stopped') loadImage(s.art.url).catch(() => {});
}
setInterval(prefetchArt, 1000);

async function serveArt(req, res, id) {
  const s = sources.get(id);
  const art = s && s.art;
  if (!art) { res.writeHead(404); return res.end(); }
  if (art.buf) {
    res.writeHead(200, { 'Content-Type': art.type, 'Cache-Control': 'public, max-age=86400' });
    return res.end(art.buf);
  }
  try {
    const img = await loadImage(art.url);
    res.writeHead(200, { 'Content-Type': img.type, 'Cache-Control': 'public, max-age=86400' });
    res.end(img.buf);
  } catch {
    res.writeHead(502); res.end();
  }
}

http.createServer(async (req, res) => {
  cors(req, res);
  if (req.method === 'OPTIONS') { res.writeHead(204); return res.end(); }
  const u = new URL(req.url, 'http://x');
  if (u.pathname === '/api/now') {
    res.writeHead(200, { 'Content-Type': 'application/json', 'Cache-Control': 'no-store' });
    return res.end(JSON.stringify({ bridge: HOSTNAME, sources: [...sources.values()].map(publicItem) }));
  }
  if (u.pathname === '/api/art') return serveArt(req, res, u.searchParams.get('id'));
  const p = u.pathname === '/' ? '/index.html' : u.pathname;
  if (STATIC.has(p)) {
    res.writeHead(200, { 'Content-Type': MIME[path.extname(p)] || 'application/octet-stream', 'Cache-Control': 'no-cache' });
    return fs.createReadStream(path.join(WEB_ROOT, p)).pipe(res);
  }
  res.writeHead(404); res.end();
}).listen(PORT, () => {
  log(`bridge on http://${HOSTNAME}.local:${PORT}/  (api: /api/now)`);
  if (process.env.SONOS !== '0') sonosLoop();
  if (MUSIC_APP) musicLoop();
  for (const p of PEERS) { log('peer:', p); peerLoop(p); }
  if (APPLETV.length) { log('apple tv:', APPLETV.join(', ')); appleTvLoop(); }
});
