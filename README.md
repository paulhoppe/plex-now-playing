# Plex Now Playing

Full-screen album artwork for whatever is playing on your Plex server. It's a static page that runs on GitHub Pages and needs no server or build step.

**Live:** https://paulhoppe.github.io/plex-now-playing/

## How it works

1. **Sign in with Plex.** This is the standard Plex PIN sign-in. Your token is saved in this browser's `localStorage` only.
2. The page asks plex.tv for your servers. It then connects to your server's secure `*.plex.direct` address, trying the local address first, then the remote one, then Plex Relay.
3. Every 3 seconds it polls `/status/sessions` and shows the cover of the track that's playing on a black background.

## No browser chrome

- **In a browser tab:** the first click, tap or key press goes fullscreen, which hides the address bar and tabs. Add `?fs=0` to turn this off.
- **As an app (best for a dedicated screen):** install it so it always opens fullscreen with no browser UI. In Chrome or Edge, use ⋮ → Cast, save and share → Install page as app. On iPhone or iPad, use Share → Add to Home Screen.

## Controls

| Action | What it does |
| --- | --- |
| Double-click / `F` | Toggle fullscreen |
| `I` | Always show title & artist |
| ⚙︎ (top right, on mouse move) | Settings, switch server, sign out |

URL options: `?info=1` always shows the info, `?fill=1` crops the cover to fill the screen, and `?user=all` shows playback from any user (not only you).

When paused, the art dims. One minute after playback stops, the screen fades to black. The page keeps the screen awake where the browser supports Wake Lock.

## Requirements

- Your Plex server must allow secure connections: **Settings → Network → Secure connections: Preferred** (the default). GitHub Pages is HTTPS, so plain-HTTP connections are blocked by the browser.
- Chrome may ask to let this site **access devices on your local network**. Allow it so the page can reach your server directly. If you block it, the page falls back to the remote address or Plex Relay.

## Local development

```bash
python3 -m http.server 8000
```

Then open http://localhost:8000.
