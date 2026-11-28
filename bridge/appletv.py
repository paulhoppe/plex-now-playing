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


def clean(s):
    return (s or "").replace("\x00", "").strip()


def resolve(host):
    try:
        return socket.gethostbyname(host)
    except OSError:
        return host


async def watch(host):
    loop = asyncio.get_running_loop()
    last = None
    last_art = None
    prev_pos = None
    prev_track = None
    atv = None
    conf = None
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
            state = STATE.get(p.device_state, "stopped")
            # An Apple TV 3 receiving AirPlay reports "Paused" even while playing, so
            # trust the position: if it moved since the last poll, it's playing.
            track = (p.title, p.artist, p.album)
            pos = p.position
            if state == "paused" and pos is not None:
                if prev_track == track and prev_pos is not None and pos != prev_pos:
                    state = "playing"
                elif prev_track is not None and prev_track != track and pos < 5:
                    state = "playing"  # a new track just started
            prev_pos, prev_track = pos, track
            key = (state, p.title, p.artist, p.album)
            if key != last:
                art_path = None
                if state != "stopped":
                    try:
                        art = await atv.metadata.artwork(width=1500, height=1500)
                        if art and art.bytes:
                            h = hashlib.sha1(art.bytes).hexdigest()[:12]
                            art_path = os.path.join(ART_DIR, h + (".png" if art.mimetype == "image/png" else ".jpg"))
                            with open(art_path, "wb") as f:
                                f.write(art.bytes)
                    except Exception:
                        art_path = None
                if last_art and last_art != art_path:
                    try:
                        os.remove(last_art)
                    except OSError:
                        pass
                last_art = art_path
                emit({
                    "id": "appletv:" + conf.identifier,
                    "name": conf.name,
                    "state": state,
                    "title": clean(p.title),
                    "artist": clean(p.artist),
                    "album": clean(p.album),
                    "art": art_path,
                })
                last = key
            await asyncio.sleep(2)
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
            await asyncio.sleep(15)


async def main(hosts):
    await asyncio.gather(*(watch(h) for h in hosts))


if __name__ == "__main__":
    if len(sys.argv) < 2:
        sys.exit("usage: appletv.py HOST [HOST ...]")
    asyncio.run(main(sys.argv[1:]))
