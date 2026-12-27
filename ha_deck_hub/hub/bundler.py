"""Deterministic tarball bundler and 1-line remote agent installer generator."""

from __future__ import annotations

import gzip
import hashlib
import io
import re
import tarfile
from pathlib import Path
from typing import Any

HERE = Path(__file__).resolve().parent
APP_ROOT = HERE.parent
AGENT_PKG_DIR = APP_ROOT / "agent_pkg"


def addon_version() -> str:
    for cand in (APP_ROOT / "config.yaml", Path("/app/config.yaml")):
        if cand.is_file():
            m = re.search(r'^version:\s*"?([\w.\-]+)"?', cand.read_text(encoding="utf-8"), re.M)
            if m:
                return m.group(1)
    ver_file = AGENT_PKG_DIR / "VERSION"
    return ver_file.read_text(encoding="utf-8").strip() if ver_file.is_file() else "0.0.0"


class AgentBundler:
    """Builds a deterministic .tar.gz of agent_pkg/ once at startup for remote Pis to self-update."""

    def __init__(self, out_path: Path = Path("/tmp/ha-deck-agent.tar.gz")) -> None:
        self.out_path = out_path
        self.version = addon_version()
        self.sha256 = ""
        self.size_bytes = 0
        self.build()

    def build(self) -> None:
        buf = io.BytesIO()
        with gzip.GzipFile(fileobj=buf, mode="wb", mtime=0) as gz:
            with tarfile.open(fileobj=gz, mode="w") as tf:
                files = sorted(
                    p for p in AGENT_PKG_DIR.rglob("*")
                    if p.is_file() and "__pycache__" not in p.parts and not p.name.endswith(".pyc")
                )
                for p in files:
                    rel = p.relative_to(AGENT_PKG_DIR).as_posix()
                    data = p.read_bytes()
                    if rel == "VERSION":
                        data = (self.version + "\n").encode("utf-8")
                    info = tarfile.TarInfo(name=rel)
                    info.size = len(data)
                    info.mtime = 0
                    info.mode = 0o644
                    info.uid = 0
                    info.gid = 0
                    info.uname = "root"
                    info.gname = "root"
                    tf.addfile(info, io.BytesIO(data))
        raw = buf.getvalue()
        self.sha256 = hashlib.sha256(raw).hexdigest()
        self.size_bytes = len(raw)
        self.out_path.write_bytes(raw)

    def manifest(self) -> dict[str, Any]:
        return {
            "code_version": self.version,
            "package_sha256": self.sha256,
            "package_size": self.size_bytes,
        }


def render_install_script(hub_url: str, pair_code: str, ha_url: str = "") -> str:
    """Generate a safe, idempotent bash installer for Linux / Raspberry Pi hosts."""
    hub_clean = hub_url.rstrip("/")
    return f"""#!/usr/bin/env bash
set -euo pipefail

HUB_URL="{hub_clean}"
PAIR_CODE="{pair_code}"
DEFAULT_HA_URL="{ha_url}"
BASE_DIR="/opt/ha-deck"

if [ "$(id -u)" -ne 0 ]; then
  echo "Please run as root (e.g. curl ... | sudo bash)" >&2
  exit 1
fi

echo "==> Installing HA Deck self-updating agent into $BASE_DIR"
mkdir -p "$BASE_DIR/releases" "$BASE_DIR/cache"

# Ensure system packages for Stream Deck Neo USB HID + Pillow fonts
if command -v apt-get >/dev/null 2>&1; then
  if ! dpkg -s libhidapi-hidraw0 >/dev/null 2>&1 || ! dpkg -s fonts-dejavu-core >/dev/null 2>&1; then
    apt-get update -qq
    apt-get install -y -qq python3-venv python3-pip libhidapi-hidraw0 libhidapi-libusb0 libusb-1.0-0 fonts-dejavu-core curl
  fi
fi

# udev rule for Elgato Stream Deck Neo
cat >/etc/udev/rules.d/50-elgato-streamdeck.rules <<'UDEV'
SUBSYSTEM=="input", GROUP="input", MODE="0666"
SUBSYSTEM=="usb", ATTRS{{idVendor}}=="0fd9", MODE="0666"
KERNEL=="hidraw*", ATTRS{{idVendor}}=="0fd9", MODE="0666"
UDEV
udevadm control --reload-rules >/dev/null 2>&1 || true
udevadm trigger >/dev/null 2>&1 || true

# Create Python venv if missing
if [ ! -x "$BASE_DIR/venv/bin/python" ]; then
  python3 -m venv "$BASE_DIR/venv"
  "$BASE_DIR/venv/bin/pip" install --upgrade pip -q
fi

# Pair with HA Deck Hub to obtain permanent agent token
HOSTNAME_STR="$(hostname 2>/dev/null || echo ha-deck)"
PAIR_JSON="$(curl -fsSL -X POST "$HUB_URL/api/agent/pair" \\
  -H 'Content-Type: application/json' \\
  -d "{{\\"code\\":\\"$PAIR_CODE\\",\\"hostname\\":\\"$HOSTNAME_STR\\"}}")"

AGENT_TOKEN="$("$BASE_DIR/venv/bin/python" -c 'import json,sys; d=json.loads(sys.argv[1]); print(d["token"])' "$PAIR_JSON")"
AGENT_ID="$("$BASE_DIR/venv/bin/python" -c 'import json,sys; d=json.loads(sys.argv[1]); print(d["agent_id"])' "$PAIR_JSON")"
echo "==> Paired as $AGENT_ID"

# Preserve existing HA_URL and HA_TOKEN in secrets.env if already present
SECRETS="$BASE_DIR/secrets.env"
EXISTING_HA_URL=""
EXISTING_HA_TOKEN=""
if [ -f "$SECRETS" ]; then
  EXISTING_HA_URL="$(grep -E '^HA_URL=' "$SECRETS" | head -n1 | cut -d= -f2- || true)"
  EXISTING_HA_TOKEN="$(grep -E '^HA_TOKEN=' "$SECRETS" | head -n1 | cut -d= -f2- || true)"
fi
HA_URL_VAL="${{EXISTING_HA_URL:-$DEFAULT_HA_URL}}"

cat >"$SECRETS.part" <<EOF
# Home Assistant direct WebSocket credentials (loaded by systemd EnvironmentFile)
HA_URL=${{HA_URL_VAL}}
HA_TOKEN=${{EXISTING_HA_TOKEN}}

# HA Deck Hub sync & self-update credentials
HUB_URL=${{HUB_URL}}
AGENT_TOKEN=${{AGENT_TOKEN}}
EOF
chmod 600 "$SECRETS.part"
mv "$SECRETS.part" "$SECRETS"

# Pull initial agent package tarball & verify SHA-256
MANIFEST="$(curl -fsSL -H "Authorization: Bearer $AGENT_TOKEN" "$HUB_URL/api/agent/manifest")"
PKG_VER="$("$BASE_DIR/venv/bin/python" -c 'import json,sys; print(json.loads(sys.argv[1])["code_version"])' "$MANIFEST")"
PKG_SHA="$("$BASE_DIR/venv/bin/python" -c 'import json,sys; print(json.loads(sys.argv[1])["package_sha256"])' "$MANIFEST")"
REL_NAME="${{PKG_VER}}-${{PKG_SHA:0:8}}"
REL_DIR="$BASE_DIR/releases/$REL_NAME"
TMP_TGZ="$BASE_DIR/releases/.init.tar.gz"

echo "==> Downloading agent package v$PKG_VER ($PKG_SHA)"
curl -fsSL -H "Authorization: Bearer $AGENT_TOKEN" "$HUB_URL/api/agent/package.tar.gz" -o "$TMP_TGZ"
ACTUAL_SHA="$(sha256sum "$TMP_TGZ" | awk '{{print $1}}')"
if [ "$ACTUAL_SHA" != "$PKG_SHA" ]; then
  echo "ERROR: SHA-256 mismatch ($ACTUAL_SHA != $PKG_SHA)" >&2
  rm -f "$TMP_TGZ"
  exit 1
fi

rm -rf "$REL_DIR"
mkdir -p "$REL_DIR"
tar -xzf "$TMP_TGZ" -C "$REL_DIR"
rm -f "$TMP_TGZ"
printf '%s\\n' "$PKG_SHA" >"$REL_DIR/.package_sha256"

echo "==> Installing Python requirements"
"$BASE_DIR/venv/bin/pip" install --no-input -q -r "$REL_DIR/requirements.txt"

ln -sfn "$REL_DIR" "$BASE_DIR/current"

# Pull initial read-only boot cache of config.yaml from the HA Deck Hub
curl -fsSL -H "Authorization: Bearer $AGENT_TOKEN" "$HUB_URL/api/agent/config" -o "$BASE_DIR/cache/config.yaml"

# Remove legacy files if upgrading from an older layout
rm -rf "$BASE_DIR/ha_deck" "$BASE_DIR/assets" "$BASE_DIR/config.yaml"

# Install systemd service (handles EnvironmentFile, watchdog, restart, and update rollback)
cat >/etc/systemd/system/ha-deck.service <<'UNIT'
[Unit]
Description=HA Deck Home Assistant Stream Deck Neo Agent
After=network-online.target
Wants=network-online.target
StartLimitIntervalSec=120
StartLimitBurst=8

[Service]
Type=notify
TimeoutStartSec=20
TimeoutStopSec=10
WatchdogSec=15
WorkingDirectory=/opt/ha-deck
EnvironmentFile=-/opt/ha-deck/secrets.env
Environment=HA_DECK_DIR=/opt/ha-deck
Environment=PYTHONPATH=/opt/ha-deck/current
Environment=PYTHONUNBUFFERED=1
ExecStart=/opt/ha-deck/venv/bin/python -m ha_deck.app
ExecStopPost=-/bin/bash -c 'if [ "${{SERVICE_RESULT:-}}" != "success" ] && [ -f /opt/ha-deck/.pending_update ]; then AGE=$(( $(date +%s) - $(stat -c %Y /opt/ha-deck/.pending_update) )); if [ "$AGE" -lt 60 ] && [ -f /opt/ha-deck/.previous_release ]; then PREV="$(cat /opt/ha-deck/.previous_release)"; if [ -d "$PREV" ]; then echo "Rolling back failed update to $PREV (result=${{SERVICE_RESULT:-unknown}}, age=${{AGE}}s)" >&2; ln -sfn "$PREV" /opt/ha-deck/current; fi; fi; rm -f /opt/ha-deck/.pending_update; fi'
ExecStopPost=-/bin/bash -c 'if [ "${{SERVICE_RESULT:-}}" != "success" ]; then /opt/ha-deck/venv/bin/python -m ha_deck.failsafe "Service stopped"; fi'
Restart=always
RestartSec=2

[Install]
WantedBy=multi-user.target
UNIT

systemctl daemon-reload
systemctl enable ha-deck.service
systemctl restart ha-deck.service
echo "==> HA Deck agent $AGENT_ID installed and running (v$PKG_VER)!"
if [ -z "$EXISTING_HA_TOKEN" ]; then
  echo "NOTE: Set HA_TOKEN in $SECRETS and run 'systemctl restart ha-deck' to connect to Home Assistant."
fi
"""
