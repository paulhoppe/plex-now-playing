#!/bin/zsh
# Installs the Now Playing bridge as a LaunchAgent so it starts at login and keeps running.
# Run it on the Mac that should host the bridge (e.g. the Mac mini), from this repo:
#   ./bridge/install.sh            install / update
#   ./bridge/install.sh uninstall  remove
# Settings are passed through as environment variables, e.g.
#   PEERS=pauls-macbook-pro.local ./bridge/install.sh     (Mac mini: Sonos + the MacBook's Music app)
#   SONOS=0 ./bridge/install.sh                           (MacBook: Music app only)
# Supported: PORT SONOS MUSIC_APP HIRES_ART PEERS APPLETV PYTHON
set -euo pipefail

LABEL=org.paulhoppe.nowplaying-bridge
PLIST="$HOME/Library/LaunchAgents/$LABEL.plist"
REPO="$(cd "$(dirname "$0")/.." && pwd)"
LOG="$HOME/Library/Logs/nowplaying-bridge.log"

if [[ "${1:-}" == "uninstall" ]]; then
  launchctl bootout "gui/$(id -u)/$LABEL" 2>/dev/null || true
  rm -f "$PLIST"
  echo "Removed $LABEL."
  exit 0
fi

NODE="${NODE:-$(command -v node || true)}"
if [[ -z "$NODE" ]]; then
  echo "Node.js 16+ is required (brew install node, or set NODE=/path/to/node)" >&2
  exit 1
fi

ENVXML=""
for k in PORT SONOS MUSIC_APP HIRES_ART PEERS APPLETV PYTHON; do
  v="${(P)k:-}"
  [[ -n "$v" ]] && ENVXML+="    <key>$k</key><string>$v</string>"$'\n'
done

mkdir -p "$HOME/Library/LaunchAgents"
cat > "$PLIST" <<EOF
<?xml version="1.0" encoding="UTF-8"?>
<!DOCTYPE plist PUBLIC "-//Apple//DTD PLIST 1.0//EN" "http://www.apple.com/DTDs/PropertyList-1.0.dtd">
<plist version="1.0">
<dict>
  <key>Label</key><string>$LABEL</string>
  <key>ProgramArguments</key>
  <array><string>$NODE</string><string>$REPO/bridge/server.mjs</string></array>
  <key>WorkingDirectory</key><string>$REPO</string>
  <key>EnvironmentVariables</key>
  <dict>
$ENVXML  </dict>
  <key>RunAtLoad</key><true/>
  <key>KeepAlive</key><true/>
  <key>StandardOutPath</key><string>$LOG</string>
  <key>StandardErrorPath</key><string>$LOG</string>
</dict>
</plist>
EOF

launchctl bootout "gui/$(id -u)/$LABEL" 2>/dev/null || true
launchctl bootstrap "gui/$(id -u)" "$PLIST" 2>/dev/null || launchctl load -w "$PLIST"
echo "Bridge running: http://$(scutil --get LocalHostName).local:${PORT:-8787}/"
echo "Log: $LOG"
