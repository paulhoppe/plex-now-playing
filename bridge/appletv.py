#!/usr/bin/env python3
"""Apple TV now-playing reader for the bridge (uses pyatv).

Started by bridge/server.mjs when APPLETV is set. Prints one JSON object per line
whenever something changes:
  {"id": "...", "name": "...", "state": "playing|paused|stopped",
   "title": "...", "artist": "...", "album": "...", "art": "/path/to/file" | null}

Usage: appletv.py HOST [HOST ...]     (IP addresses or .local names)
Needs: pip install pyatv
"""
import asyncio
import hashlib
import json
import os
import socket
import sys
import tempfile
import warnings

warnings.filterwarnings("ignore")

import pyatv  # noqa: E402
from pyatv.const import DeviceState, Protocol  # noqa: E402

STATE = {
    DeviceState.Playing: "playing",
    DeviceState.Loading: "playing",
    DeviceState.Seeking: "playing",
    DeviceState.Paused: "paused",
}
ART_DIR = tempfile.mkdtemp(prefix="pnp-appletv-")


def emit(obj):
    sys.stdout.write(json.dumps(obj) + "\n")
    sys.stdout.flush()


PLACEHOLDERS = {"unknown artist", "unknown album", "unknown title", "unknown"}


def clean(s):
    s = (s or "").replace("\x00", "").strip()
    # AirPlay starts with placeholder text until the real metadata arrives
    return "" if s.lower() in PLACEHOLDERS else s


def resolve(host):
    try:
        return socket.gethostbyname(host)
    except OSError:
        return host


POLL = 1.0          # seconds between now-playing checks
ART_RETRY_FOR = 30  # keep asking for artwork this long after a track starts


async def fetch_art(atv):
    try:
        art = await atv.metadata.artwork(width=1500, height=1500)
    except Exception:
        return None
    if not art or not art.bytes:
        return None
    h = hashlib.sha1(art.bytes).hexdigest()[:12]
    path = os.path.join(ART_DIR, h + (".png" if art.mimetype == "image/png" else ".jpg"))
    if not os.path.exists(path):
        with open(path, "wb") as f:
            f.write(art.bytes)
    return path


async def watch(host):
    loop = asyncio.get_running_loop()
    last = None          # (state, title, artist, album) last emitted
    art_path = None      # artwork file for the current track
    track_started = 0.0
    prev_pos = None
    prev_track = None
    last_move = 0.0
    atv = None
    conf = None

    def send(state, p):
        emit({
            "id": "appletv:" + conf.identifier,
            "name": conf.name,
            "state": state,
            "title": clean(p.title),
            "artist": clean(p.artist),
            "album": clean(p.album),
            "art": art_path,
        })

    while True:
        try:
            if atv is None:
                found = await pyatv.scan(loop, hosts=[resolve(host)], timeout=5)
                if not found:
                    raise RuntimeError("not found")
                conf = found[0]
                # Old Apple TVs (ATV 3) report now-playing over DMAP; newer ones need MRP/Companion pairing.
                protocol = Protocol.DMAP if conf.get_service(Protocol.DMAP) else None
                atv = await pyatv.connect(conf, loop, protocol=protocol) if protocol else await pyatv.connect(conf, loop)
            p = await atv.metadata.playing()
            now = loop.time()
            state = STATE.get(p.device_state, "stopped")
            track = (p.title, p.artist, p.album)
            pos = p.position
            new_track = track != prev_track
            # An Apple TV 3 receiving AirPlay reports "Paused" even while playing, so
            # trust the position: if it moved in the last few seconds, it's playing.
            if pos is not None and (new_track or pos != prev_pos):
                last_move = now
            if state == "paused" and pos is not None and now - last_move < 3:
                state = "playing"
            prev_pos, prev_track = pos, track

            if new_track:
                old = art_path
                art_path = None
                track_started = now
                if old:
                    try:
                        os.remove(old)
                    except OSError:
                        pass

            key = (state,) + track
            if key != last:
                send(state, p)            # title first, without waiting for artwork
                last = key
            if state != "stopped" and art_path is None and now - track_started < ART_RETRY_FOR:
                art_path = await fetch_art(atv)
                if art_path:
                    send(state, p)        # artwork arrived (often a few seconds late)
            await asyncio.sleep(POLL)
        except Exception as e:  # disconnected, asleep, unreachable: retry
            if atv is not None:
                try:
                    atv.close()
                except Exception:
                    pass
            atv = None
            if last is None or last[0] != "stopped":
                if conf is not None:
                    emit({"id": "appletv:" + conf.identifier, "name": conf.name, "state": "stopped",
                          "title": "", "artist": "", "album": "", "art": None, "error": str(e)})
                last = ("stopped", None, None, None)
            await asyncio.sleep(5)


async def main(hosts):
    await asyncio.gather(*(watch(h) for h in hosts))


if __name__ == "__main__":
    if len(sys.argv) < 2:
        sys.exit("usage: appletv.py HOST [HOST ...]")
    asyncio.run(main(sys.argv[1:]))
