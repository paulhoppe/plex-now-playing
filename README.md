# Plex Now Playing

Full-screen album artwork for whatever is playing at home: Plex, Sonos rooms (including AirPlay to Sonos) and Apple Music. The page is static and runs on GitHub Pages. Sonos and Apple Music need a small optional bridge running on a Mac at home.

**Live:** https://paulhoppe.github.io/plex-now-playing/

## How it works

1. **Sign in with Plex.** This is the standard Plex PIN sign-in. Your token is saved in this browser's `localStorage` only.
2. The page asks plex.tv for your servers. It then connects to your server's secure `*.plex.direct` address, trying the local address first, then the remote one, then Plex Relay.
3. Every 3 seconds it polls `/status/sessions` and shows the cover of the track that's playing on a black background.

## Sonos, AirPlay and Apple Music (local bridge)

A web page can't talk to Sonos speakers directly, so [`bridge/server.mjs`](bridge/server.mjs) does it. It's a zero-dependency Node script you run on a Mac at home (the Mac mini is ideal). It reports:

- **Every Sonos room** (grouped rooms show as one), including Apple Music, Spotify and radio playing on Sonos, and **AirPlay from an iPhone or Mac to a Sonos speaker**.
- **Apple TVs** listed in `APPLETV` (via [pyatv](https://pyatv.dev), see [`bridge/appletv.py`](bridge/appletv.py)). An older Apple TV 3 used as an AirPlay receiver (like the Hi-Fi Streamer) needs no pairing. Set `PYTHON` to a Python that has `pyatv` installed.
- **The Music app** on the Mac running the bridge, on macOS 10.15 or later (macOS asks once to allow it to control Music).
- **High-res covers:** for each track it looks up Apple's artwork (up to 3000px) on the iTunes Search API. This sends the artist and album name to Apple; set `HIRES_ART=0` to turn it off.

Install it on the Mac mini (needs Node 16+; `brew install node`, or set `NODE=/path/to/node`). `PEERS` pulls in the Music app from the computer you actually play on:

```bash
git clone https://github.com/paulhoppe/plex-now-playing.git ~/plex-now-playing
PEERS=pauls-macbook-pro.local APPLETV=Hi-Fi-Streamer-Optical-1.local PYTHON=~/.local/pyatv/bin/python ~/plex-now-playing/bridge/install.sh
```

On the MacBook, install a Music-only bridge from this repo:

```bash
SONOS=0 ./bridge/install.sh
```

The page only needs the Mac mini's address; the Mac mini relays what the MacBook reports, and drops it while the MacBook is asleep or away.

This runs the bridge at login and keeps it running. Then either:

- **Open the bridge directly** (most reliable): `http://<mac-mini>.local:8787/` serves the same page. Or
- **Keep using GitHub Pages:** open ⚙︎ → *Local bridge* and enter `<mac-mini>.local:8787`, or add `?bridge=<mac-mini>.local:8787` to the URL. Chrome asks once to allow local network access. Safari and Firefox block this, so use the direct address there.

In ⚙︎ → *Show*, pick **auto** (whatever is playing, switching to a new source when the current one stops) or a single room, for a screen that only follows the kitchen, for example. `?room=Kitchen` does the same from the URL.

**Apple Music on an iPhone:** iOS doesn't share what's playing with other devices, so the phone itself can't be read. It shows up when the phone plays *through* Sonos: AirPlay to a Sonos speaker, or the Sonos app.

Not covered: newer Apple TVs and HomePods (they need pairing first), and AirPlay to other speakers.

## No browser chrome

- **In a browser tab:** the first click, tap or key press goes fullscreen, which hides the address bar and tabs. Add `?fs=0` to turn this off.
- **As an app (best for a dedicated screen):** install it so it always opens fullscreen with no browser UI. In Chrome or Edge, use ⋮ → Cast, save and share → Install page as app. On iPhone or iPad, use Share → Add to Home Screen.

## Controls

| Action | What it does |
| --- | --- |
| Double-click / `F` | Toggle fullscreen |
| `I` | Always show title & artist |
| ⚙︎ (top right, on mouse move) | Settings, switch server, sign out |

URL options: `?info=1` always shows the info, `?fill=1` crops the cover to fill the screen, `?user=all` shows Plex playback from any user (not only you), `?room=<name>` follows one room, and `?bridge=<host:port>` sets the bridge. URL options aren't saved.

When paused, the art dims. One minute after playback stops, the screen fades to black. The page keeps the screen awake where the browser supports Wake Lock.

## Requirements

- Your Plex server must allow secure connections: **Settings → Network → Secure connections: Preferred** (the default). GitHub Pages is HTTPS, so plain-HTTP connections are blocked by the browser.
- Chrome may ask to let this site **access devices on your local network**. Allow it so the page can reach your server directly. If you block it, the page falls back to the remote address or Plex Relay.

## Local development

```bash
node bridge/server.mjs
```

Then open http://localhost:8787. (Set `DEBUG=1` for bridge errors.)
