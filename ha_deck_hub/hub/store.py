"""Persistent source-of-truth storage in /data for HA Deck decks, history, and paired agents."""

from __future__ import annotations

import hashlib
import json
import os
import re
import secrets
import time
from pathlib import Path
from typing import Any

import yaml

DEFAULT_DECK_YAML = """# HA Deck configuration (managed in Home Assistant)
homeassistant:
  url: http://homeassistant.local:8123
  command_event: ha_deck_command
  ping_interval_seconds: 8
  pong_timeout_seconds: 5
  stale_timeout_seconds: 15

deck:
  brightness: 80
  night_brightness: 12
  wake_brightness: 55
  crit_brightness: 75
  jpeg_quality: 92
  hold_ms: 650
  sleep_timeout_seconds: 0
  night_mode_when:
    entity: sun.sun
    op: eq
    value: below_horizon

http_api:
  enabled: true
  host: 0.0.0.0
  port: 8765

infobar:
  severity: ok
  center: "HA Deck Ready"

touch_leds:
  severity: ok

pages:
  - id: main
    name: Main
    keys:
      0:
        icon: mdi:home-check
        severity: ok
        on_press:
          - action: deck.toast
            message: "Hello from HA Deck"
            seconds: 3
"""

SAFE_ID_RE = re.compile(r"^[a-z0-9][a-z0-9_-]{0,47}$")


def sanitize_deck_id(raw: str) -> str:
    slug = re.sub(r"[^a-z0-9_-]+", "-", (raw or "").strip().lower()).strip("-_")
    if not slug or not SAFE_ID_RE.match(slug):
        raise ValueError("Deck ID must be 1-48 lowercase letters, digits, hyphens, or underscores")
    return slug


def sha256_text(text: str) -> str:
    return hashlib.sha256(text.encode("utf-8")).hexdigest()


class HubStore:
    """Manages /data/decks/*.yaml, /data/history/, and /data/hub.json."""

    def __init__(self, data_dir: Path) -> None:
        self.data_dir = data_dir
        self.decks_dir = data_dir / "decks"
        self.history_dir = data_dir / "history"
        self.state_file = data_dir / "hub.json"
        self.decks_dir.mkdir(parents=True, exist_ok=True)
        self.history_dir.mkdir(parents=True, exist_ok=True)

        self._state: dict[str, Any] = self._load_state()
        if not list(self.decks_dir.glob("*.yaml")):
            self.save_deck("main", DEFAULT_DECK_YAML, record_history=False)

    def _load_state(self) -> dict[str, Any]:
        if self.state_file.is_file():
            try:
                raw = json.loads(self.state_file.read_text(encoding="utf-8"))
                if isinstance(raw, dict):
                    raw.setdefault("agents", {})
                    raw.setdefault("pair_codes", {})
                    return raw
            except Exception:
                pass
        return {"agents": {}, "pair_codes": {}}

    def _save_state(self) -> None:
        tmp = self.state_file.with_suffix(".json.part")
        tmp.write_text(json.dumps(self._state, indent=2), encoding="utf-8")
        os.replace(tmp, self.state_file)

    # ---------------- Decks (Source of Truth YAML) ----------------
    def deck_path(self, deck_id: str) -> Path:
        return self.decks_dir / f"{sanitize_deck_id(deck_id)}.yaml"

    def list_decks(self) -> list[dict[str, Any]]:
        out = []
        for p in sorted(self.decks_dir.glob("*.yaml")):
            raw = p.read_text(encoding="utf-8")
            st = p.stat()
            out.append({
                "id": p.stem,
                "config_hash": sha256_text(raw),
                "size_bytes": len(raw.encode("utf-8")),
                "updated_at": st.st_mtime,
            })
        return out

    def get_deck(self, deck_id: str) -> dict[str, Any]:
        did = sanitize_deck_id(deck_id)
        p = self.deck_path(did)
        if not p.is_file():
            raise FileNotFoundError(f"Deck '{did}' not found")
        raw = p.read_text(encoding="utf-8")
        parsed = yaml.safe_load(raw) or {}
        return {
            "id": did,
            "yaml": raw,
            "parsed": parsed,
            "config_hash": sha256_text(raw),
            "updated_at": p.stat().st_mtime,
            "history": self.list_history(did),
        }

    def save_deck(self, deck_id: str, raw_yaml: str, record_history: bool = True) -> dict[str, Any]:
        did = sanitize_deck_id(deck_id)
        parsed = yaml.safe_load(raw_yaml)
        if not isinstance(parsed, dict):
            raise ValueError("Deck YAML root must be a mapping")
        p = self.deck_path(did)
        new_hash = sha256_text(raw_yaml)
        if record_history and p.is_file():
            old_raw = p.read_text(encoding="utf-8")
            old_hash = sha256_text(old_raw)
            if old_hash != new_hash:
                hdir = self.history_dir / did
                hdir.mkdir(parents=True, exist_ok=True)
                stamp = time.strftime("%Y%m%d-%H%M%S", time.gmtime())
                (hdir / f"{stamp}_{old_hash[:8]}.yaml").write_text(old_raw, encoding="utf-8")
                # Keep newest 30 revisions
                revs = sorted(hdir.glob("*.yaml"), key=lambda x: x.stat().st_mtime, reverse=True)
                for old in revs[30:]:
                    old.unlink(missing_ok=True)
        tmp = p.with_suffix(".yaml.part")
        tmp.write_text(raw_yaml, encoding="utf-8")
        os.replace(tmp, p)
        return self.get_deck(did)

    def delete_deck(self, deck_id: str) -> None:
        did = sanitize_deck_id(deck_id)
        decks = self.list_decks()
        if len(decks) <= 1:
            raise ValueError("Cannot delete the last remaining deck")
        p = self.deck_path(did)
        if not p.is_file():
            raise FileNotFoundError(f"Deck '{did}' not found")
        p.unlink()

    def list_history(self, deck_id: str) -> list[dict[str, Any]]:
        did = sanitize_deck_id(deck_id)
        hdir = self.history_dir / did
        if not hdir.is_dir():
            return []
        revs = sorted(hdir.glob("*.yaml"), key=lambda x: x.stat().st_mtime, reverse=True)
        return [
            {"id": r.name, "saved_at": r.stat().st_mtime, "size_bytes": r.stat().st_size}
            for r in revs[:30]
        ]

    def restore_history(self, deck_id: str, rev_id: str) -> dict[str, Any]:
        did = sanitize_deck_id(deck_id)
        if "/" in rev_id or "\\" in rev_id or ".." in rev_id or not rev_id.endswith(".yaml"):
            raise ValueError("Invalid revision id")
        rev_path = self.history_dir / did / rev_id
        if not rev_path.is_file():
            raise FileNotFoundError("Revision not found")
        return self.save_deck(did, rev_path.read_text(encoding="utf-8"), record_history=True)

    # ---------------- Pairing & Agents ----------------
    def create_pair_code(self, deck_id: str = "main", name: str = "") -> dict[str, Any]:
        did = sanitize_deck_id(deck_id)
        if not self.deck_path(did).is_file():
            raise FileNotFoundError(f"Deck '{did}' not found")
        now = time.time()
        # Prune expired codes
        codes = self._state["pair_codes"]
        for k in [k for k, v in codes.items() if float(v.get("expires_at", 0)) < now]:
            codes.pop(k, None)
        code = secrets.token_hex(4).upper()
        entry = {
            "code": code,
            "deck_id": did,
            "name": (name or "").strip()[:60],
            "created_at": now,
            "expires_at": now + 900.0,
        }
        codes[code] = entry
        self._save_state()
        return entry

    def redeem_pair_code(self, code: str, hostname: str = "", ip: str = "") -> dict[str, Any]:
        clean = (code or "").strip().upper()
        entry = self._state["pair_codes"].get(clean)
        if not entry or float(entry.get("expires_at", 0)) < time.time():
            raise PermissionError("Invalid or expired pairing code")
        self._state["pair_codes"].pop(clean, None)

        agent_id = f"agent_{secrets.token_hex(6)}"
        token = secrets.token_urlsafe(32)
        agent = {
            "id": agent_id,
            "name": entry.get("name") or hostname or agent_id,
            "deck_id": entry["deck_id"],
            "token": token,
            "created_at": time.time(),
            "last_seen": time.time(),
            "ip": ip,
            "hostname": hostname,
            "code_version": "",
            "package_sha256": "",
            "config_hash": "",
            "health": {},
        }
        self._state["agents"][agent_id] = agent
        self._save_state()
        return dict(agent)

    def auth_agent(self, token: str) -> dict[str, Any] | None:
        tok = (token or "").strip()
        if not tok:
            return None
        for agent in self._state["agents"].values():
            if secrets.compare_digest(agent.get("token", ""), tok):
                return agent
        return None

    def record_checkin(self, agent_id: str, ip: str, payload: dict[str, Any]) -> dict[str, Any]:
        agent = self._state["agents"].get(agent_id)
        if not agent:
            raise KeyError("Unknown agent")
        agent["last_seen"] = time.time()
        if ip:
            agent["ip"] = ip
        if payload.get("hostname"):
            agent["hostname"] = str(payload["hostname"])[:64]
        for k in ("code_version", "package_sha256", "config_hash", "deck_serial", "deck_firmware"):
            if k in payload and payload[k] is not None:
                agent[k] = str(payload[k])
        agent["health"] = {
            "deck_connected": payload.get("deck_connected"),
            "ha_connected": payload.get("ha_connected"),
            "ha_live": payload.get("ha_live"),
            "ha_entities": payload.get("ha_entities"),
            "ha_disconnect_reason": payload.get("ha_disconnect_reason"),
            "night_mode": payload.get("night_mode"),
            "applied_brightness": payload.get("applied_brightness"),
        }
        self._save_state()
        return dict(agent)

    def update_agent(self, agent_id: str, name: str | None = None, deck_id: str | None = None) -> dict[str, Any]:
        agent = self._state["agents"].get(agent_id)
        if not agent:
            raise KeyError("Unknown agent")
        if name is not None and name.strip():
            agent["name"] = name.strip()[:60]
        if deck_id is not None:
            did = sanitize_deck_id(deck_id)
            if not self.deck_path(did).is_file():
                raise FileNotFoundError(f"Deck '{did}' not found")
            agent["deck_id"] = did
        self._save_state()
        return self.public_agent(agent)

    def delete_agent(self, agent_id: str) -> bool:
        if agent_id in self._state["agents"]:
            self._state["agents"].pop(agent_id, None)
            self._save_state()
            return True
        return False

    def public_agent(self, agent: dict[str, Any], connected_ids: set[str] | None = None) -> dict[str, Any]:
        out = {k: v for k, v in agent.items() if k != "token"}
        age = time.time() - float(agent.get("last_seen") or 0)
        out["sse_connected"] = bool(connected_ids and agent["id"] in connected_ids)
        out["online"] = out["sse_connected"] or age < 90.0
        return out

    def list_agents(self, connected_ids: set[str] | None = None) -> list[dict[str, Any]]:
        return [
            self.public_agent(a, connected_ids)
            for a in sorted(self._state["agents"].values(), key=lambda x: x.get("created_at", 0))
        ]

    def agents_for_deck(self, deck_id: str) -> list[str]:
        return [aid for aid, a in self._state["agents"].items() if a.get("deck_id") == deck_id]
