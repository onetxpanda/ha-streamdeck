"""Main application loop, freshness guard, systemd watchdog, and YAML hot-reloader."""

from __future__ import annotations

import asyncio
import hashlib
import logging
import os
import signal
import socket
import time
from pathlib import Path
from typing import Any

import aiohttp
import yaml

from .deck_driver import NeoDriver
from .declarative import (
    eval_condition,
    parse_summary_entity,
    resolve_infobar_fields,
    resolve_key_fields,
    resolve_night_mode,
)
from .failsafe import paint_offline_screen
from .ha_client import HomeAssistantClient
from .http_api import DeckHTTPServer
from .hub_sync import HubSyncClient, current_code_version
from .renderer import InfobarSpec, KeySpec, NeoRenderer, parse_hex_color, severity_led_rgb
from .rules import TemplateEngine, normalize_severity

log = logging.getLogger("ha_deck.app")


def sd_notify(message: str) -> None:
    """Send a systemd sd_notify datagram (READY=1, WATCHDOG=1, STATUS=...) if supervised."""
    addr = os.environ.get("NOTIFY_SOCKET")
    if not addr:
        return
    if addr.startswith("@"):
        addr = "\0" + addr[1:]
    try:
        with socket.socket(socket.AF_UNIX, socket.SOCK_DGRAM) as sock:
            sock.sendto(message.encode("utf-8"), addr)
    except Exception:
        pass


def load_env_file(path: Path) -> dict[str, str]:
    out: dict[str, str] = {}
    if not path.is_file():
        return out
    for raw in path.read_text(encoding="utf-8").splitlines():
        line = raw.strip()
        if not line or line.startswith("#") or "=" not in line:
            continue
        k, v = line.split("=", 1)
        out[k.strip()] = v.strip().strip('"').strip("'")
    return out


def format_age(seconds: float | None) -> str:
    if seconds is None:
        return "NEVER"
    s = int(seconds)
    if s < 60:
        return f"{s}s ago"
    if s < 3600:
        return f"{s // 60}m ago"
    return f"{s // 3600}h ago"


class HADeckApp:
    """Coordinates Home Assistant state, YAML rules, dynamic overrides, and Stream Deck Neo."""

    def __init__(self, config_path: Path, secrets_path: Path, base_dir: Path | None = None) -> None:
        self.base_dir = base_dir or config_path.parent
        self.config_path = config_path
        self.secrets_path = secrets_path

        self.config: dict[str, Any] = {}
        self.config_hash: str = ""
        self._config_mtime: float = 0.0

        self.engine = TemplateEngine()
        self.renderer = NeoRenderer()
        self.driver = NeoDriver()

        self.ha: HomeAssistantClient | None = None
        self.http_server: DeckHTTPServer | None = None
        self.hub_sync: HubSyncClient | None = None

        self.page_index: int = 0
        self.brightness: int = 80
        self._applied_brightness: int | None = None
        self.sleeping: bool = False
        self.last_activity: float = time.monotonic()

        # Night mode state
        self._night_mode_active: bool = False
        self._night_wake_until: float = 0.0

        self._toast_text: str = ""
        self._toast_until: float = 0.0
        self._flash_phase: bool = False
        self._has_blinking_key: bool = False
        self._connect_ring_idx: int = 0
        self._updating: bool = False
        self._last_minute_str: str = ""
        self._was_live: bool = False
        self._last_render_ok_mono: float = time.monotonic()

        # Dynamic runtime overrides: (page_idx, key_idx) -> dict
        self._key_overrides: dict[tuple[int, int], dict[str, Any]] = {}
        self._infobar_override: dict[str, Any] | None = None
        self._image_cache: dict[str, bytes] = {}
        # Generic async image cache for image_entity / image_url keys:
        # slot_key -> (cache_token, image_bytes, fetched_mono)
        self._slot_images: dict[str, tuple[str, bytes, float]] = {}
        self._slot_fetch_inflight: dict[str, str] = {}
        self._slot_fetch_failed: dict[str, tuple[str, float]] = {}

        # Generic in-progress ("pending") key states for slow async HA actions
        # (page_idx, key_idx) -> {"value", "severity", "until", "watch": {eid: prev_state}, "toast"}
        self._pending_keys: dict[tuple[int, int], dict[str, Any]] = {}

        # Interactive climate setpoint adjuster (ephemeral UI session; HA remains source of truth)
        self._climate_adjust: dict[str, Any] | None = None
        self._climate_commit_task: asyncio.Task[None] | None = None

        # Render deduplication hashes (only push changed JPEGs over USB)
        self._last_key_hash: dict[int, bytes] = {}
        self._last_infobar_hash: bytes | None = None
        self._last_led_rgb: dict[int, tuple[int, int, int]] = {}

        # Button press / hold tracking
        self._press_times: dict[int, float] = {}
        self._hold_fired: set[int] = set()
        self._hold_tasks: dict[int, asyncio.Task[None]] = {}

        self._dirty = asyncio.Event()
        self._stop = asyncio.Event()
        self._loop: asyncio.AbstractEventLoop | None = None

    @staticmethod
    def _is_truthy(val: Any) -> bool:
        if isinstance(val, bool):
            return val
        return str(val or "").strip().lower() in ("true", "1", "yes", "on")

    def _apply_brightness(self, pct: int) -> None:
        pct = max(0, min(100, int(pct)))
        if self._applied_brightness != pct:
            self.driver.set_brightness(pct)
            self._applied_brightness = pct

    def _load_secrets(self) -> tuple[str, str]:
        env_vals = load_env_file(self.secrets_path)
        url = (
            os.environ.get("HA_URL")
            or env_vals.get("HA_URL")
            or (self.config.get("homeassistant") or {}).get("url")
            or "http://homeassistant.local:8123"
        )
        token = os.environ.get("HA_TOKEN") or env_vals.get("HA_TOKEN") or ""
        return url, token

    def _load_hub_credentials(self) -> tuple[str, str]:
        env_vals = load_env_file(self.secrets_path)
        hub_url = (os.environ.get("HUB_URL") or env_vals.get("HUB_URL") or "").strip()
        agent_token = (os.environ.get("AGENT_TOKEN") or env_vals.get("AGENT_TOKEN") or "").strip()
        return hub_url, agent_token

    def apply_config_text(self, raw_text: str, source: str = "file", config_hash: str | None = None) -> bool:
        try:
            raw = yaml.safe_load(raw_text) or {}
            if not isinstance(raw, dict):
                raise ValueError("config.yaml root must be a mapping")
            self.config = raw
            self.config_hash = config_hash or hashlib.sha256(raw_text.encode("utf-8")).hexdigest()
            deck_cfg = self.config.get("deck") or {}
            self.brightness = int(deck_cfg.get("brightness", self.brightness))
            self.renderer.jpeg_quality = int(deck_cfg.get("jpeg_quality", 92))
            if self.ha:
                ha_cfg = self.config.get("homeassistant") or {}
                self.ha.stale_timeout_s = max(8.0, float(ha_cfg.get("stale_timeout_seconds", 15)))
                self.ha.ping_interval_s = max(3.0, float(ha_cfg.get("ping_interval_seconds", 8)))
                self.ha.pong_timeout_s = max(2.0, float(ha_cfg.get("pong_timeout_seconds", 5)))
                url, token = self._load_secrets()
                self.ha.update_credentials(url, token)
            pages = self._pages()
            if pages and self.page_index >= len(pages):
                self.page_index = 0
            self._invalidate_render_cache()
            self._slot_images.clear()
            self._slot_fetch_failed.clear()
            self._dirty.set()
            log.info("Loaded config from %s (%d pages, hash=%s)", source, len(pages), self.config_hash[:12])
            return True
        except Exception as exc:
            log.error("Failed to load config from %s: %s", source, exc)
            return False

    def load_config(self) -> bool:
        if not self.config_path.is_file():
            return False
        try:
            raw_text = self.config_path.read_text(encoding="utf-8")
            self._config_mtime = self.config_path.stat().st_mtime
            return self.apply_config_text(raw_text, source=str(self.config_path))
        except Exception as exc:
            log.error("Failed to read %s: %s", self.config_path, exc)
            return False

    def _invalidate_render_cache(self) -> None:
        self._last_key_hash.clear()
        self._last_infobar_hash = None
        self._last_led_rgb.clear()
        self._applied_brightness = None

    def _pages(self) -> list[dict[str, Any]]:
        pages = self.config.get("pages")
        return pages if isinstance(pages, list) else []

    def _deck_cfg(self) -> dict[str, Any]:
        cfg = self.config.get("deck")
        return cfg if isinstance(cfg, dict) else {}

    def _resolve_page_index(self, page_ref: Any) -> int:
        pages = self._pages()
        if not pages:
            return 0
        if isinstance(page_ref, int):
            if page_ref < 0:
                return self.page_index
            return max(0, min(page_ref, len(pages) - 1))
        if isinstance(page_ref, str):
            low = page_ref.strip().lower()
            for idx, pg in enumerate(pages):
                if str(pg.get("id", "")).lower() == low or str(pg.get("name", "")).lower() == low:
                    return idx
        return self.page_index

    def show_toast(self, message: str, seconds: float = 4.0) -> None:
        self._toast_text = str(message).strip()
        self._toast_until = time.monotonic() + max(0.5, float(seconds))
        self._dirty.set()

    def set_page(self, page_ref: Any) -> None:
        pages = self._pages()
        if not pages:
            return
        idx = self._resolve_page_index(page_ref)
        if idx != self.page_index:
            self.page_index = idx
            self._invalidate_render_cache()
            self._dirty.set()

    def next_page(self) -> None:
        pages = self._pages()
        if len(pages) > 1:
            self.page_index = (self.page_index + 1) % len(pages)
            self._invalidate_render_cache()
            self._dirty.set()

    def prev_page(self) -> None:
        pages = self._pages()
        if len(pages) > 1:
            self.page_index = (self.page_index - 1) % len(pages)
            self._invalidate_render_cache()
            self._dirty.set()

    def set_brightness(self, pct: int) -> None:
        pct = max(0, min(100, int(pct)))
        self.brightness = pct
        if pct == 0:
            self.sleep()
        else:
            self.sleeping = False
            self.last_activity = time.monotonic()
            self._apply_brightness(pct)
            self._dirty.set()

    def sleep(self) -> None:
        if not self.sleeping:
            self.sleeping = True
            self.driver.set_brightness(0)
            self.driver.set_touch_led(0, 0, 0, 0)
            self.driver.set_touch_led(1, 0, 0, 0)
            self._last_led_rgb.clear()

    def wake(self) -> None:
        self.last_activity = time.monotonic()
        if self.sleeping:
            self.sleeping = False
            self._apply_brightness(max(20, self.brightness))
            self._invalidate_render_cache()
            self._dirty.set()

    def status_snapshot(self) -> dict[str, Any]:
        pages = self._pages()
        cur_name = pages[self.page_index].get("name", "") if pages else ""
        return {
            "ok": True,
            "deck_connected": self.driver.connected,
            "deck_serial": self.driver.serial,
            "deck_firmware": self.driver.firmware,
            "ha_connected": bool(self.ha and self.ha.connected),
            "ha_live": bool(self.ha and self.ha.is_live),
            "ha_stale_age_s": round(self.ha.stale_age_s, 1) if (self.ha and self.ha.stale_age_s is not None) else None,
            "ha_auth_error": self.ha.auth_error if self.ha else None,
            "ha_disconnect_reason": self.ha.disconnect_reason if self.ha else None,
            "ha_entities": len(self.ha.states) if self.ha else 0,
            "page_index": self.page_index,
            "page_name": cur_name,
            "brightness": self.brightness,
            "applied_brightness": self._applied_brightness,
            "night_mode": self._night_mode_active,
            "sleeping": self.sleeping,
            "code_version": current_code_version(),
            "config_hash": self.config_hash,
            "hub": self.hub_sync.status_dict() if self.hub_sync else None,
        }

    async def _fetch_slot_image(self, slot_key: str, url: str, cache_token: str) -> None:
        try:
            headers = {}
            if self.ha and self.ha.token and url.startswith(self.ha.url):
                headers["Authorization"] = f"Bearer {self.ha.token}"
            async with aiohttp.ClientSession(timeout=aiohttp.ClientTimeout(total=10)) as sess:
                async with sess.get(url, headers=headers) as resp:
                    if resp.status == 200:
                        data = await resp.read()
                        if data:
                            self._slot_images[slot_key] = (cache_token, data, time.monotonic())
                            self._slot_fetch_failed.pop(slot_key, None)
                            self._dirty.set()
                            return
                    log.warning("Image fetch for slot %s returned HTTP %s", slot_key, resp.status)
        except Exception as exc:
            log.warning("Image fetch for slot %s failed: %s", slot_key, exc)
        finally:
            if self._slot_fetch_inflight.get(slot_key) == cache_token:
                self._slot_fetch_inflight.pop(slot_key, None)
        self._slot_fetch_failed[slot_key] = (cache_token, time.monotonic())

    def _schedule_slot_image_fetch(self, slot_key: str, url: str, cache_token: str) -> None:
        if not self._loop or self._loop.is_closed():
            return
        if self._slot_fetch_inflight.get(slot_key) == cache_token:
            return
        failed = self._slot_fetch_failed.get(slot_key)
        if failed and failed[0] == cache_token and (time.monotonic() - failed[1]) < 10.0:
            return
        self._slot_fetch_inflight[slot_key] = cache_token
        self._loop.create_task(self._fetch_slot_image(slot_key, url, cache_token))

    @staticmethod
    def _parse_crop_box(raw: Any) -> tuple[float, float, float, float] | None:
        if not raw:
            return None
        if isinstance(raw, (list, tuple)) and len(raw) == 4:
            parts = raw
        else:
            s = str(raw).strip()
            if not s:
                return None
            parts = [p.strip() for p in s.split(",") if p.strip()]
            if len(parts) != 4:
                return None
        try:
            vals = [float(p) for p in parts]
        except (TypeError, ValueError):
            return None
        if any(v > 1.0 for v in vals):
            vals = [v / 100.0 for v in vals]
        x1 = max(0.0, min(1.0, vals[0]))
        y1 = max(0.0, min(1.0, vals[1]))
        x2 = max(0.0, min(1.0, vals[2]))
        y2 = max(0.0, min(1.0, vals[3]))
        if x2 <= x1 or y2 <= y1:
            return None
        return (x1, y1, x2, y2)

    async def _fetch_image_url(self, url: str) -> bytes | None:
        if url in self._image_cache:
            return self._image_cache[url]
        try:
            headers = {}
            if self.ha and self.ha.token and url.startswith(self.ha.url):
                headers["Authorization"] = f"Bearer {self.ha.token}"
            async with aiohttp.ClientSession(timeout=aiohttp.ClientTimeout(total=8)) as sess:
                async with sess.get(url, headers=headers) as resp:
                    if resp.status == 200:
                        data = await resp.read()
                        if len(self._image_cache) > 32:
                            self._image_cache.clear()
                        self._image_cache[url] = data
                        return data
        except Exception as exc:
            log.warning("Failed to fetch image URL %s: %s", url, exc)
        return None

    async def handle_command(self, cmd: dict[str, Any]) -> None:
        action = str(cmd.get("command") or cmd.get("action") or "").strip().lower()
        if action == "set_page":
            self.wake()
            self.set_page(cmd.get("page", 0))
        elif action == "toast":
            self.wake()
            self.show_toast(str(cmd.get("message") or cmd.get("text") or ""), float(cmd.get("seconds", 5.0)))
        elif action == "set_key":
            self.wake()
            pidx = self._resolve_page_index(cmd.get("page", -1))
            kidx = int(cmd.get("key", 0))
            if 0 <= kidx < 8:
                override = dict(cmd)
                if cmd.get("image_url"):
                    img = await self._fetch_image_url(str(cmd["image_url"]))
                    if img:
                        override["image_bytes"] = img
                self._key_overrides[(pidx, kidx)] = override
                self._last_key_hash.pop(kidx, None)
                self._dirty.set()
        elif action == "clear_key":
            pidx = self._resolve_page_index(cmd.get("page", -1))
            kidx = int(cmd.get("key", 0))
            self._key_overrides.pop((pidx, kidx), None)
            self._last_key_hash.pop(kidx, None)
            self._dirty.set()
        elif action == "set_infobar":
            self.wake()
            override = dict(cmd)
            if cmd.get("image_url"):
                img = await self._fetch_image_url(str(cmd["image_url"]))
                if img:
                    override["image_bytes"] = img
            self._infobar_override = override
            self._last_infobar_hash = None
            self._dirty.set()
        elif action == "clear_infobar":
            self._infobar_override = None
            self._last_infobar_hash = None
            self._dirty.set()
        elif action == "brightness":
            self.set_brightness(int(cmd.get("brightness", cmd.get("level", 80))))
        elif action == "sleep":
            self.sleep()
        elif action == "wake":
            self.wake()

    def _make_ctx(self) -> dict[str, Any]:
        states = self.ha.states if self.ha else {}
        pages = self._pages()
        cur_page = pages[self.page_index] if pages else {}
        return self.engine.make_context(
            states,
            extra={
                "deck": {
                    "page_index": self.page_index,
                    "page_count": len(pages),
                    "page_name": cur_page.get("name", ""),
                    "page_id": cur_page.get("id", ""),
                    "brightness": self.brightness,
                    "night_mode": self._night_mode_active,
                    "ha_connected": bool(self.ha and self.ha.is_live),
                    "ha_auth_error": self.ha.auth_error if self.ha else "missing_token",
                }
            },
        )

    def _clear_resolved_pending(self) -> bool:
        """Expire pending key overlays on timeout or as soon as any watched entity changes."""
        if not self._pending_keys:
            return False
        now_m = time.monotonic()
        states = self.ha.states if self.ha else {}
        changed = False
        for pk in list(self._pending_keys.keys()):
            info = self._pending_keys[pk]
            expired = now_m >= info["until"]
            entity_changed = False
            for eid, prev_val in info.get("watch", {}).items():
                cur_val = (states.get(eid) or {}).get("state")
                if cur_val != prev_val:
                    entity_changed = True
                    break
            if expired or entity_changed:
                self._pending_keys.pop(pk, None)
                self._last_key_hash.pop(pk[1], None)
                if entity_changed and info.get("toast") and self._toast_text == info.get("toast"):
                    self._toast_text = ""
                    self._toast_until = 0.0
                changed = True
        return changed

    def _build_key_spec(
        self, page_idx: int, key_idx: int, key_cfg: dict[str, Any] | None, ctx: dict[str, Any]
    ) -> KeySpec:
        pending = self._pending_keys.get((page_idx, key_idx))
        if pending and time.monotonic() < pending["until"]:
            return KeySpec(
                value=str(pending.get("value", "")),
                icon=str(pending.get("icon", "")),
                icon_size=int(pending.get("icon_size", 58)),
                severity=normalize_severity(pending.get("severity"), default="info"),
                blink=False,
            )

        override = self._key_overrides.get((page_idx, key_idx))
        if override:
            return KeySpec(
                title=str(override.get("title", "")),
                value=str(override.get("value", "")),
                subtitle=str(override.get("subtitle", "")),
                icon=str(override.get("icon", "")),
                icon_size=int(override.get("icon_size", 58)),
                severity=normalize_severity(override.get("severity"), default="info"),
                bg_color=override.get("bg_color"),
                fg_color=override.get("fg_color"),
                accent_color=override.get("accent_color"),
                progress=int(override["progress"]) if override.get("progress") is not None else None,
                blink=bool(override.get("blink", False)),
                image_bytes=override.get("image_bytes"),
            )

        if not key_cfg:
            return KeySpec()

        states_map = self.ha.states if self.ha else {}
        resolved = resolve_key_fields(key_cfg, states_map, self.engine, ctx)
        title = resolved["title"]
        value = resolved["value"]
        subtitle = resolved["subtitle"]
        icon = resolved["icon"]
        icon_size = resolved["icon_size"]
        sub_icon = resolved["sub_icon"]
        sub_icon_color = resolved["sub_icon_color"]
        sub_icon_size = resolved["sub_icon_size"]
        sub_icons = resolved["sub_icons"]
        severity = resolved["severity"]
        bg_color = resolved["bg_color"]
        fg_color = resolved["fg_color"]
        accent_color = resolved["accent_color"]
        prog_val = resolved["progress"]
        blink = resolved["blink"]

        # Highlight the currently selected key during interactive climate adjustment
        if (
            self._climate_adjust
            and time.monotonic() < self._climate_adjust["until"]
            and self._climate_adjust.get("page_idx") == page_idx
            and self._climate_adjust.get("key_idx") == key_idx
        ):
            accent_color = "#ffffff"

        img_bytes: bytes | None = None
        slot_key = f"{page_idx}:{key_idx}"

        if key_cfg.get("image"):
            p = Path(str(self.engine.render(key_cfg["image"], ctx)))
            if not p.is_absolute():
                p = self.config_path.parent / p
            if p.is_file():
                img_bytes = p.read_bytes()
        elif key_cfg.get("image_entity") and self.ha:
            eid = str(self.engine.render(key_cfg["image_entity"], ctx)).strip()
            st_obj = self.ha.states.get(eid) if eid else None
            ent_state = str((st_obj or {}).get("state") or "")
            pic = ((st_obj or {}).get("attributes") or {}).get("entity_picture")
            if pic and ent_state.lower() not in ("unavailable", "unknown", ""):
                url = str(pic) if str(pic).startswith(("http://", "https://")) else f"{self.ha.url}{pic}"
                refresh_s = float(key_cfg.get("image_refresh_seconds", 0) or 0)
                bucket = int(time.monotonic() // refresh_s) if refresh_s > 0 else 0
                cache_token = f"{url}|{ent_state}|{bucket}"
                cached = self._slot_images.get(slot_key)
                if cached and cached[0] == cache_token:
                    img_bytes = cached[1]
                else:
                    if cached and cached[0].split("|", 1)[0] == url:
                        img_bytes = cached[1]
                    self._schedule_slot_image_fetch(slot_key, url, cache_token)
            else:
                self._slot_images.pop(slot_key, None)
        elif key_cfg.get("image_url"):
            url = str(self.engine.render(key_cfg["image_url"], ctx)).strip()
            if url:
                refresh_s = float(key_cfg.get("image_refresh_seconds", 0) or 0)
                bucket = int(time.monotonic() // refresh_s) if refresh_s > 0 else 0
                cache_token = f"{url}|{bucket}"
                cached = self._slot_images.get(slot_key)
                if cached and cached[0] == cache_token:
                    img_bytes = cached[1]
                else:
                    if cached and cached[0].split("|", 1)[0] == url:
                        img_bytes = cached[1]
                    self._schedule_slot_image_fetch(slot_key, url, cache_token)

        crop_cfg = key_cfg.get("image_crop") if isinstance(key_cfg.get("image_crop"), dict) else {}
        crop_box_raw = self.engine.render(crop_cfg.get("box", ""), ctx) if crop_cfg.get("box") else ""
        crop_box = self._parse_crop_box(crop_box_raw)
        crop_color = str(self.engine.render(crop_cfg.get("color", ""), ctx)).strip() if crop_cfg.get("color") else None
        crop_padding = float(crop_cfg.get("padding", 0.25))
        crop_min_frac = float(crop_cfg.get("min_frac", 0.25))
        image_fit = str(key_cfg.get("image_fit", "cover")).strip().lower()
        image_border = bool(key_cfg.get("image_border", False))

        return KeySpec(
            title=title,
            value=value,
            subtitle=subtitle,
            icon=icon,
            icon_size=icon_size,
            sub_icon=sub_icon,
            sub_icon_color=sub_icon_color,
            sub_icon_size=sub_icon_size,
            sub_icons=sub_icons,
            severity=severity,
            bg_color=bg_color or None,
            fg_color=fg_color or None,
            accent_color=accent_color or None,
            progress=prog_val,
            blink=blink,
            image_bytes=img_bytes,
            image_fit=image_fit,
            image_crop_box=crop_box,
            image_crop_color=crop_color or None,
            image_crop_padding=crop_padding,
            image_crop_min_frac=crop_min_frac,
            image_border=image_border,
        )

    _CLOCKWISE_RING = (0, 1, 2, 3, 7, 6, 5, 4)

    def set_updating(self, active: bool) -> None:
        val = bool(active)
        if val != self._updating:
            self._updating = val
            if val and self.sleeping:
                self.sleeping = False
            self._invalidate_render_cache()
            self._dirty.set()

    def _is_connecting(self) -> bool:
        if not self.ha or self.ha.is_live or self.ha.auth_error:
            return False
        return (self.ha.disconnect_reason or "") in ("starting", "reconnecting")

    def _is_animating(self) -> bool:
        return self._updating or self._is_connecting()

    def _render_updating_screen(self) -> None:
        """Green clockwise 30% circle race shown while downloading/activating a code update."""
        if self.sleeping:
            self.sleeping = False
        self._night_mode_active = False
        self._apply_brightness(max(50, self.brightness))

        active_idx = self._CLOCKWISE_RING[self._connect_ring_idx % len(self._CLOCKWISE_RING)]
        cards = [
            KeySpec(circle_color="#22c55e", circle_frac=0.30, bg_color="#000000") if i == active_idx else KeySpec()
            for i in range(8)
        ]
        bar = InfobarSpec(center="Updating…", severity="ok", page_index=0, page_count=1)
        self._has_blinking_key = False

        for idx, spec in enumerate(cards):
            self._push_key(idx, spec)
        self._push_infobar(bar)
        r, g, b = severity_led_rgb("ok", False)
        self._push_led(0, r, g, b)
        self._push_led(1, r, g, b)

    def _render_offline_screen(self) -> None:
        """Offline screen shown whenever HA link is missing, unauthenticated, or stale.

        Clears all live entity tiles so stale status is never mistaken for live data.
        Also wakes the deck if it was sleeping so a disconnect is immediately visible.
        """
        if self.sleeping:
            self.sleeping = False
        self._night_mode_active = False
        self._apply_brightness(max(50, self.brightness))

        auth_err = self.ha.auth_error if self.ha else "missing_token"
        reason = (self.ha.disconnect_reason if self.ha else "no_client") or "offline"
        stale_age = self.ha.stale_age_s if self.ha else None
        connecting = self._is_connecting()

        if auth_err == "missing_token":
            sev = "warn"
            bar_text = f"Set HA_TOKEN in {self.secrets_path.name}"
            blink = False
        elif reason == "ha_starting":
            sev = "warn"
            bar_text = "Home Assistant starting…"
            blink = False
        elif connecting:
            sev = "info"
            bar_text = "Connecting…"
            blink = False
        else:
            sev = "crit"
            if auth_err:
                bar_text = "HA auth failed"
            elif stale_age is None:
                bar_text = "No HA link"
            else:
                bar_text = f"No HA link ({format_age(stale_age)})"
            blink = True

        if connecting:
            active_idx = self._CLOCKWISE_RING[self._connect_ring_idx % len(self._CLOCKWISE_RING)]
            cards = [
                KeySpec(circle_color="#38bdf8", circle_frac=0.30, bg_color="#000000") if i == active_idx else KeySpec()
                for i in range(8)
            ]
        else:
            cards = [
                KeySpec(value="N", severity=sev, blink=blink),
                KeySpec(value="O", severity=sev, blink=blink),
                KeySpec(),
                KeySpec(),
                KeySpec(value="C", severity=sev, blink=blink),
                KeySpec(value="O", severity=sev, blink=blink),
                KeySpec(value="N", severity=sev, blink=blink),
                KeySpec(value="N", severity=sev, blink=blink),
            ]
        bar = InfobarSpec(
            center=bar_text,
            severity=sev,
            page_index=0,
            page_count=1,
            toast=self._toast_text if time.monotonic() < self._toast_until else "",
        )
        led_sev = sev
        self._has_blinking_key = blink

        for idx, spec in enumerate(cards):
            self._push_key(idx, spec)
        self._push_infobar(bar)
        r, g, b = severity_led_rgb(led_sev, self._flash_phase)
        self._push_led(0, r, g, b)
        self._push_led(1, r, g, b)

    def _push_key(self, key_idx: int, spec: KeySpec, night_mode: bool = False) -> None:
        img = self.renderer.render_key(spec, flash_phase=self._flash_phase, night_mode=night_mode)
        jpg = self.renderer.to_key_jpeg(img)
        digest = hashlib.sha1(jpg).digest()
        if self._last_key_hash.get(key_idx) != digest:
            self.driver.set_key_image(key_idx, jpg)
            self._last_key_hash[key_idx] = digest

    def _push_infobar(self, spec: InfobarSpec, night_mode: bool = False) -> None:
        img = self.renderer.render_infobar(spec, flash_phase=self._flash_phase, night_mode=night_mode)
        jpg = self.renderer.to_infobar_jpeg(img)
        digest = hashlib.sha1(jpg).digest()
        if self._last_infobar_hash != digest:
            self.driver.set_infobar_image(jpg)
            self._last_infobar_hash = digest

    def _push_led(self, touch_idx: int, r: int, g: int, b: int) -> None:
        rgb = (r, g, b)
        if self._last_led_rgb.get(touch_idx) != rgb:
            self.driver.set_touch_led(touch_idx, r, g, b)
            self._last_led_rgb[touch_idx] = rgb

    def render_all(self) -> None:
        if not self.driver.connected:
            return

        if self._updating:
            self._render_updating_screen()
            self._last_render_ok_mono = time.monotonic()
            return

        live = bool(self.ha and self.ha.is_live)
        if live != self._was_live:
            self._was_live = live
            self._invalidate_render_cache()
            if not live:
                self._slot_images.clear()
                self._slot_fetch_failed.clear()
                self._cancel_climate_adjust(commit=False)
                log.warning("HA link became STALE/OFFLINE; clearing data tiles and showing offline screen")
            else:
                log.info("HA link is LIVE; restoring dashboard")

        if not live:
            self._render_offline_screen()
            self._last_render_ok_mono = time.monotonic()
            return

        if self.sleeping:
            self._last_render_ok_mono = time.monotonic()
            return

        self._clear_resolved_pending()

        pages = self._pages()
        if not pages:
            return

        ctx = self._make_ctx()
        page = pages[self.page_index]
        keys_cfg = page.get("keys") or {}
        deck_cfg = self._deck_cfg()

        # Build all 8 key specs + infobar spec first so we know whether any critical alert is active
        key_specs: list[KeySpec] = []
        any_blink = False
        any_crit = False
        for key_idx in range(8):
            kcfg = keys_cfg.get(key_idx) if isinstance(keys_cfg, dict) else None
            if kcfg is None and isinstance(keys_cfg, dict):
                kcfg = keys_cfg.get(str(key_idx))
            spec = self._build_key_spec(self.page_index, key_idx, kcfg, ctx)
            if spec.severity == "crit":
                any_crit = True
            if spec.blink:
                any_blink = True
            key_specs.append(spec)

        # Build 248x58 infobar spec
        adjust_active = bool(self._climate_adjust and time.monotonic() < self._climate_adjust["until"])
        active_toast = self._toast_text if time.monotonic() < self._toast_until else ""
        if adjust_active and self._climate_adjust:
            bar_spec = InfobarSpec(
                adjust_label=self._climate_adjust["label"],
                adjust_value=self._format_climate_adjust_value(self._climate_adjust),
                severity="info",
                page_index=self.page_index,
                page_count=len(pages),
                page_name=str(page.get("name", "")),
            )
        elif self._infobar_override:
            ov = self._infobar_override
            bar_spec = InfobarSpec(
                left=str(ov.get("left", "")),
                center=str(ov.get("center", "")),
                right=str(ov.get("right", "")),
                severity=normalize_severity(ov.get("severity"), default="info"),
                page_index=self.page_index,
                page_count=len(pages),
                page_name=str(page.get("name", "")),
                toast=active_toast,
                image_bytes=ov.get("image_bytes"),
            )
        else:
            bar_cfg = page.get("infobar") or self.config.get("infobar") or {}
            bar_res = resolve_infobar_fields(bar_cfg, self.ha.states if self.ha else {}, self.engine, ctx)
            bar_spec = InfobarSpec(
                left=bar_res["left"],
                center=bar_res["center"],
                right=bar_res["right"],
                severity=bar_res["severity"],
                page_index=self.page_index,
                page_count=len(pages),
                page_name=str(page.get("name", "")),
                toast=active_toast,
            )
        if bar_spec.severity == "crit":
            any_crit = True
            any_blink = True
        self._has_blinking_key = any_blink

        # Night/evening brightness + dark-adapted palette (crit alerts break out to full brightness)
        now_m = time.monotonic()
        want_night = resolve_night_mode(deck_cfg, self.ha.states if self.ha else {}, self.engine, ctx)
        want_evening = self._is_truthy(self.engine.render(deck_cfg.get("evening_mode", False), ctx)) if deck_cfg.get("evening_mode") else False
        night_woken = now_m < self._night_wake_until or adjust_active

        effective_night = bool(want_night and not any_crit)
        use_night_palette = bool(effective_night and deck_cfg.get("night_palette", True))
        if effective_night != self._night_mode_active:
            self._night_mode_active = effective_night
            self._invalidate_render_cache()
            log.info("Night mode %s (crit=%s, palette=%s)", "ON" if effective_night else "OFF", any_crit, use_night_palette)

        if any_crit and want_night:
            target_b = int(deck_cfg.get("crit_brightness", max(70, self.brightness)))
        elif effective_night:
            if night_woken:
                target_b = int(deck_cfg.get("night_wake_brightness", 50))
            else:
                target_b = int(deck_cfg.get("night_brightness", 12))
        elif want_evening:
            target_b = int(deck_cfg.get("evening_brightness", max(35, int(self.brightness * 0.55))))
        else:
            target_b = self.brightness
        self._apply_brightness(target_b)

        for key_idx, spec in enumerate(key_specs):
            self._push_key(key_idx, spec, night_mode=use_night_palette)
        self._push_infobar(bar_spec, night_mode=use_night_palette)

        # Render touch RGB LEDs (left = 0, right = 1)
        if adjust_active:
            # Cool blue on left (-), warm orange on right (+)
            scale = 0.45 if use_night_palette else 1.0
            self._push_led(0, int(40 * scale), int(150 * scale), int(255 * scale))
            self._push_led(1, int(255 * scale), int(110 * scale), int(20 * scale))
        else:
            led_cfg = self.config.get("touch_leds") or {}
            for tidx, name in ((0, "left"), (1, "right")):
                tcfg = led_cfg.get(name) if isinstance(led_cfg, dict) else None
                if isinstance(tcfg, dict):
                    if tcfg.get("color"):
                        c_str = str(self.engine.render(tcfg["color"], ctx))
                        r, g, b = parse_hex_color(c_str, (0, 0, 0))
                    else:
                        sev = normalize_severity(self.engine.render(tcfg.get("severity", bar_spec.severity), ctx), default="off")
                        r, g, b = severity_led_rgb(sev, self._flash_phase, night_mode=use_night_palette)
                else:
                    sev = (
                        normalize_severity(self.engine.render(led_cfg.get("severity", bar_spec.severity), ctx), default="off")
                        if isinstance(led_cfg, dict)
                        else bar_spec.severity
                    )
                    r, g, b = severity_led_rgb(sev, self._flash_phase, night_mode=use_night_palette)
                self._push_led(tidx, r, g, b)

        self._last_render_ok_mono = time.monotonic()

    @staticmethod
    def _fmt_temp(val: float) -> str:
        return f"{int(round(val))}" if abs(val - round(val)) < 0.05 else f"{val:.1f}"

    def _format_climate_adjust_value(self, adj: dict[str, Any]) -> str:
        unit = adj.get("unit", "°")
        if adj.get("is_range"):
            return f"{self._fmt_temp(adj['low'])}–{self._fmt_temp(adj['high'])}{unit}"
        return f"{self._fmt_temp(adj['temp'])}{unit}"

    async def _commit_climate_adjust(self, snap: dict[str, Any]) -> None:
        if not self.ha or not self.ha.is_live:
            return
        eid = snap["entity_id"]
        if snap.get("is_range"):
            data = {"target_temp_low": snap["low"], "target_temp_high": snap["high"]}
        else:
            data = {"temperature": snap["temp"]}
        ok = await self.ha.call_service("climate.set_temperature", target={"entity_id": eid}, data=data)
        if not ok:
            self.show_toast(f"{snap.get('label', 'Thermostat')} update failed", 3.0)

    def _cancel_climate_adjust(self, commit: bool = False) -> None:
        task = self._climate_commit_task
        if task:
            task.cancel()
            self._climate_commit_task = None
        adj = self._climate_adjust
        self._climate_adjust = None
        if adj:
            self._last_key_hash.pop(adj.get("key_idx", -1), None)
            self._last_infobar_hash = None
            if commit and adj.get("dirty") and self._loop and not self._loop.is_closed():
                self._loop.create_task(self._commit_climate_adjust(dict(adj)))
            self._dirty.set()

    def _open_climate_adjust(self, act: dict[str, Any], ctx: dict[str, Any], key_idx: int | None) -> None:
        if not self.ha or not self.ha.is_live:
            self.show_toast("HA offline — action blocked", 2.5)
            return
        eid = str(self.engine.render(act.get("entity_id", ""), ctx)).strip()
        label = str(self.engine.render(act.get("label", ""), ctx)).strip()
        st_obj = self.ha.states.get(eid) if eid else None
        attrs = (st_obj or {}).get("attributes") or {}
        if not label:
            label = str(attrs.get("friendly_name") or eid)

        # Tap the same thermostat key again to exit adjust mode (committing any pending change)
        if (
            self._climate_adjust
            and time.monotonic() < self._climate_adjust["until"]
            and self._climate_adjust.get("entity_id") == eid
            and self._climate_adjust.get("key_idx") == key_idx
        ):
            self._cancel_climate_adjust(commit=True)
            return

        # Flush any previous adjuster session before switching to this thermostat
        if self._climate_adjust:
            self._cancel_climate_adjust(commit=True)

        state = str((st_obj or {}).get("state") or "unavailable").lower()
        if state in ("unavailable", "unknown", ""):
            self.show_toast(f"{label} off", 3.0)
            return
        if state == "off":
            self.show_toast(f"{label} is off", 3.0)
            return

        low = attrs.get("target_temp_low")
        high = attrs.get("target_temp_high")
        single = attrs.get("temperature")

        is_range = low is not None and high is not None
        if not is_range and single is None:
            self.show_toast(f"{label} has no setpoint", 3.0)
            return

        step = float(act.get("step", 1.0))
        timeout = max(3.0, float(act.get("timeout", 10.0)))
        min_temp = float(attrs.get("min_temp", 45.0))
        max_temp = float(attrs.get("max_temp", 95.0))

        self._toast_text = ""
        self._toast_until = 0.0
        self._climate_adjust = {
            "entity_id": eid,
            "label": label,
            "page_idx": self.page_index,
            "key_idx": key_idx,
            "is_range": is_range,
            "low": float(low) if is_range else 0.0,
            "high": float(high) if is_range else 0.0,
            "temp": float(single) if (not is_range and single is not None) else 0.0,
            "step": step,
            "min_temp": min_temp,
            "max_temp": max_temp,
            "unit": "°",
            "timeout": timeout,
            "until": time.monotonic() + timeout,
            "dirty": False,
        }
        if key_idx is not None:
            self._last_key_hash.pop(key_idx, None)
        self._last_infobar_hash = None
        self._dirty.set()

    def _step_climate_adjust(self, delta: int) -> None:
        adj = self._climate_adjust
        if not adj or time.monotonic() >= adj["until"]:
            self._cancel_climate_adjust(commit=True)
            return
        adj["until"] = time.monotonic() + adj["timeout"]
        step = adj["step"]
        min_t = adj["min_temp"]
        max_t = adj["max_temp"]

        if adj["is_range"]:
            band = adj["high"] - adj["low"]
            new_low = adj["low"] + delta * step
            new_high = adj["high"] + delta * step
            if new_low < min_t:
                new_low = min_t
                new_high = min(max_t, min_t + band)
            if new_high > max_t:
                new_high = max_t
                new_low = max(min_t, max_t - band)
            adj["low"] = round(new_low, 1)
            adj["high"] = round(new_high, 1)
        else:
            adj["temp"] = round(max(min_t, min(max_t, adj["temp"] + delta * step)), 1)

        adj["dirty"] = True
        self._last_infobar_hash = None
        self._dirty.set()

        # Debounce rapid +/- presses so one clean service call goes to HA
        if self._climate_commit_task:
            self._climate_commit_task.cancel()
        if self._loop and not self._loop.is_closed():
            snap = dict(adj)

            async def _debounced_commit() -> None:
                try:
                    await asyncio.sleep(0.7)
                    if self._climate_adjust and self._climate_adjust.get("entity_id") == snap["entity_id"]:
                        self._climate_adjust["dirty"] = False
                    await self._commit_climate_adjust(snap)
                except asyncio.CancelledError:
                    pass

            self._climate_commit_task = self._loop.create_task(_debounced_commit())

    async def _run_actions(self, actions: Any, ctx: dict[str, Any], key_idx: int | None = None) -> None:
        if not actions:
            return
        if isinstance(actions, dict):
            actions = [actions]
        states_snap = dict(self.ha.states) if self.ha else {}
        for act in actions:
            if not isinstance(act, dict):
                continue
            if isinstance(act.get("when"), dict):
                if not eval_condition(act["when"], states_snap):
                    continue
            kind = str(act.get("action") or "").strip().lower()
            if kind == "ha.call_service":
                if not self.ha or not self.ha.is_live:
                    self.show_toast("HA offline — action blocked", 2.5)
                    continue
                svc = str(self.engine.render(act.get("service", ""), ctx))
                target = self._render_nested(act.get("target"), ctx)
                data = self._render_nested(act.get("data"), ctx)

                # Optional generic pending overlay while waiting on slow async HA devices
                pend_cfg = act.get("pending")
                if isinstance(pend_cfg, dict) and key_idx is not None:
                    p_val = str(self.engine.render(pend_cfg.get("value", ""), ctx))
                    p_icon = str(self.engine.render(pend_cfg.get("icon", ""), ctx)).strip()
                    p_icon_sz = int(pend_cfg.get("icon_size", 58))
                    p_sev = str(self.engine.render(pend_cfg.get("severity", "info"), ctx))
                    p_sec = max(2.0, float(pend_cfg.get("seconds", 30.0)))
                    p_toast = str(self.engine.render(pend_cfg.get("toast", ""), ctx))
                    watch_list = pend_cfg.get("clear_on_change") or []
                    watch_snap = {
                        str(eid): (self.ha.states.get(str(eid)) or {}).get("state")
                        for eid in watch_list
                    }
                    self._pending_keys[(self.page_index, key_idx)] = {
                        "value": p_val,
                        "icon": p_icon,
                        "icon_size": p_icon_sz,
                        "severity": p_sev,
                        "until": time.monotonic() + p_sec,
                        "watch": watch_snap,
                        "toast": p_toast,
                    }
                    self._last_key_hash.pop(key_idx, None)
                    if p_toast:
                        self.show_toast(p_toast, p_sec)
                    else:
                        self._dirty.set()

                ok = await self.ha.call_service(svc, target=target, data=data)
                if not ok and key_idx is not None:
                    self._pending_keys.pop((self.page_index, key_idx), None)
                    self._last_key_hash.pop(key_idx, None)
                    self.show_toast(f"Failed: {svc}", 3.5)
                elif act.get("toast"):
                    msg = str(self.engine.render(act["toast"], ctx))
                    toast_sec = float(act.get("toast_seconds", 3.0))
                    self.show_toast(msg if ok else f"Failed: {svc}", toast_sec)
            elif kind == "deck.set_page":
                self.set_page(act.get("page", 0))
            elif kind == "deck.page":
                pg_target = str(act.get("page", "next")).strip().lower()
                if pg_target == "next":
                    self.next_page()
                elif pg_target == "prev":
                    self.prev_page()
                else:
                    self.set_page(act.get("page", 0))
            elif kind == "deck.next_page":
                self.next_page()
            elif kind == "deck.prev_page":
                self.prev_page()
            elif kind == "deck.toast":
                if act.get("from_summary_entity") and self.ha:
                    _, _, msg = parse_summary_entity(str(act["from_summary_entity"]), self.ha.states)
                elif act.get("from_entity") and self.ha:
                    st_obj = self.ha.states.get(str(act["from_entity"])) or {}
                    attr = act.get("from_attribute")
                    raw_v = (st_obj.get("attributes") or {}).get(attr) if attr else st_obj.get("state")
                    prefix = str(act.get("prefix") or "")
                    msg = f"{prefix}{raw_v}" if raw_v is not None else ""
                else:
                    msg = str(self.engine.render(act.get("message", ""), ctx))
                if msg:
                    self.show_toast(msg, float(act.get("seconds", 4.5)))
            elif kind == "deck.cycle_brightness":
                levels = [int(x) for x in (act.get("levels") or [100, 75, 45, 20])]
                next_lvl = levels[0]
                for i, lvl in enumerate(levels):
                    if self.brightness >= lvl - 3:
                        next_lvl = levels[(i + 1) % len(levels)]
                        break
                self.set_brightness(next_lvl)
                self.show_toast(f"Brightness {next_lvl}%", 2.0)
            elif kind == "deck.sleep":
                self.sleep()
            elif kind == "deck.wake":
                self.wake()
            elif kind == "ha.adjust_climate":
                self._open_climate_adjust(act, ctx, key_idx=key_idx)
            elif kind == "ha.cycle_preset":
                if not self.ha or not self.ha.is_live:
                    self.show_toast("HA offline — action blocked", 2.5)
                    continue
                eid = str(act.get("entity_id", ""))
                presets = act.get("presets") or (
                    self.ha.states.get(eid, {}).get("attributes", {}).get("preset_modes") or []
                )
                cur = (self.ha.states.get(eid, {}).get("attributes", {}) or {}).get("preset_mode")
                if presets:
                    nxt = presets[(presets.index(cur) + 1) % len(presets)] if cur in presets else presets[0]
                    ok = await self.ha.call_service(
                        "climate.set_preset_mode", target={"entity_id": eid}, data={"preset_mode": nxt}
                    )
                    self.show_toast(f"Mode: {nxt}" if ok else "Mode change failed", 2.5)

    def _render_nested(self, obj: Any, ctx: dict[str, Any]) -> Any:
        if isinstance(obj, str):
            return self.engine.render(obj, ctx)
        if isinstance(obj, list):
            return [self._render_nested(x, ctx) for x in obj]
        if isinstance(obj, dict):
            return {k: self._render_nested(v, ctx) for k, v in obj.items()}
        return obj

    def _key_cfg_for(self, key_idx: int) -> dict[str, Any] | None:
        pages = self._pages()
        if not pages:
            return None
        keys_cfg = pages[self.page_index].get("keys") or {}
        if not isinstance(keys_cfg, dict):
            return None
        return keys_cfg.get(key_idx) or keys_cfg.get(str(key_idx))

    async def _on_button_event(self, key_idx: int, pressed: bool) -> None:
        if self.sleeping:
            if pressed:
                self.wake()
            return

        self.last_activity = time.monotonic()
        if pressed and self._night_mode_active:
            wake_s = max(3.0, float(self._deck_cfg().get("night_wake_seconds", 15)))
            self._night_wake_until = self.last_activity + wake_s
            self._dirty.set()

        # When HA is offline/stale, block all HA actions; only allow brightness toggle on key 7
        if not self.ha or not self.ha.is_live:
            if pressed and key_idx == 7:
                await self._run_actions({"action": "deck.cycle_brightness", "levels": [100, 75, 45, 20]}, self._make_ctx())
            return

        # Touch points (8 = left, 9 = right)
        if key_idx in (8, 9):
            if pressed:
                if self._climate_adjust and time.monotonic() < self._climate_adjust["until"]:
                    self._step_climate_adjust(-1 if key_idx == 8 else 1)
                elif key_idx == 8:
                    self.prev_page()
                else:
                    self.next_page()
            return

        kcfg = self._key_cfg_for(key_idx) or {}
        if pressed and self._climate_adjust:
            # Pressing any non-climate key exits adjust mode cleanly first
            press_acts = kcfg.get("on_press") or []
            if isinstance(press_acts, dict):
                press_acts = [press_acts]
            is_climate_key = any(
                isinstance(a, dict) and str(a.get("action") or "").strip().lower() == "ha.adjust_climate"
                for a in press_acts
            )
            if not is_climate_key:
                self._cancel_climate_adjust(commit=True)
        hold_ms = int(kcfg.get("hold_ms", self._deck_cfg().get("hold_ms", 650)))

        if pressed:
            self._press_times[key_idx] = time.monotonic()
            self._hold_fired.discard(key_idx)
            old_task = self._hold_tasks.pop(key_idx, None)
            if old_task:
                old_task.cancel()

            if kcfg.get("on_hold"):
                async def _wait_hold(idx: int, delay_s: float) -> None:
                    try:
                        await asyncio.sleep(delay_s)
                        if idx in self._press_times:
                            self._hold_fired.add(idx)
                            cfg_now = self._key_cfg_for(idx) or {}
                            await self._run_actions(cfg_now.get("on_hold"), self._make_ctx(), key_idx=idx)
                    except asyncio.CancelledError:
                        pass

                self._hold_tasks[key_idx] = asyncio.create_task(_wait_hold(key_idx, hold_ms / 1000.0))
        else:
            self._press_times.pop(key_idx, None)
            t = self._hold_tasks.pop(key_idx, None)
            if t:
                t.cancel()
            if key_idx in self._hold_fired:
                self._hold_fired.discard(key_idx)
                return
            if kcfg.get("on_press"):
                await self._run_actions(kcfg.get("on_press"), self._make_ctx(), key_idx=key_idx)
            else:
                ctx = self._make_ctx()
                resolved = resolve_key_fields(kcfg, self.ha.states if self.ha else {}, self.engine, ctx)
                if resolved.get("tap_message"):
                    self.show_toast(resolved["tap_message"], float(kcfg.get("tap_message_seconds", 4.5)))

    async def _watch_files_loop(self) -> None:
        """Standalone-only local config.yaml hot reload (unused in hub-managed mode)."""
        while not self._stop.is_set():
            await asyncio.sleep(1.5)
            try:
                if self.config_path.is_file():
                    mt = self.config_path.stat().st_mtime
                    if mt != self._config_mtime:
                        log.info("Detected change in %s; reloading", self.config_path)
                        self.load_config()
            except Exception as exc:
                log.warning("File watch error: %s", exc)

    async def _tick_loop(self) -> None:
        """Handles USB reconnect, freshness checks, clock/toast updates, crit flash, and sd_notify."""
        last_wd = 0.0
        was_toast = False
        while not self._stop.is_set():
            await asyncio.sleep(0.08 if self._is_animating() else 0.75)
            now_m = time.monotonic()

            # Pet systemd watchdog every ~4s only if render loop is not stuck
            if now_m - last_wd >= 4.0 and (now_m - self._last_render_ok_mono) < 12.0:
                sd_notify("WATCHDOG=1")
                last_wd = now_m

            if not self.driver.connected:
                if self.driver.connect(on_key=self._handle_driver_key_threadsafe):
                    self.driver.set_brightness(0 if self.sleeping else self.brightness)
                    self._invalidate_render_cache()
                    self._dirty.set()
                continue

            # Advance green circle race while updating (takes priority over HA offline state)
            if self._updating:
                self._connect_ring_idx = (self._connect_ring_idx + 1) % len(self._CLOCKWISE_RING)
                self._dirty.set()
                continue

            # Detect transition to stale immediately (even before TCP finishes timing out)
            live_now = bool(self.ha and self.ha.is_live)
            need_render = False

            if live_now != self._was_live:
                need_render = True

            # Refresh stale age counter & red flash while offline/stale (or clockwise race while connecting)
            if not live_now:
                if self._is_connecting():
                    self._connect_ring_idx = (self._connect_ring_idx + 1) % len(self._CLOCKWISE_RING)
                else:
                    self._flash_phase = not self._flash_phase
                need_render = True
            else:
                # Refresh clock when minute ticks over
                cur_min = time.strftime("%Y%m%d%H%M")
                if cur_min != self._last_minute_str:
                    self._last_minute_str = cur_min
                    need_render = True

                # Return to dim night brightness once temporary touch-wake window expires
                if self._night_wake_until > 0 and now_m >= self._night_wake_until:
                    self._night_wake_until = 0.0
                    need_render = True

                # Expire interactive climate adjuster after idle timeout
                if self._climate_adjust and now_m >= self._climate_adjust["until"]:
                    self._cancel_climate_adjust(commit=True)
                    need_render = True

                # Expire or resolve pending key overlays
                if self._clear_resolved_pending():
                    need_render = True

                # Refresh when a toast expires
                toast_active = bool(self._toast_text and now_m < self._toast_until)
                if was_toast and not toast_active:
                    self._toast_text = ""
                    need_render = True
                was_toast = toast_active

                # Flash only when a critical key/infobar is active
                if self._has_blinking_key:
                    self._flash_phase = not self._flash_phase
                    need_render = True

                # Refresh periodic image_refresh_seconds keys (e.g. live camera snapshots)
                pages = self._pages()
                if pages:
                    keys_cfg = pages[self.page_index].get("keys") or {}
                    if isinstance(keys_cfg, dict):
                        for k_idx, k_cfg in keys_cfg.items():
                            if isinstance(k_cfg, dict) and float(k_cfg.get("image_refresh_seconds", 0) or 0) > 0:
                                sk = f"{self.page_index}:{k_idx}"
                                cached = self._slot_images.get(sk)
                                if not cached or (now_m - cached[2]) >= float(k_cfg["image_refresh_seconds"]):
                                    need_render = True
                                    break

                # Idle sleep check (never sleep while a critical alert is active)
                sleep_s = int(self._deck_cfg().get("sleep_timeout_seconds", 0))
                if sleep_s > 0 and not self.sleeping and not self._has_blinking_key:
                    if (now_m - self.last_activity) >= sleep_s:
                        self.sleep()

            if need_render:
                self._dirty.set()

    def _handle_driver_key_threadsafe(self, key_idx: int, pressed: bool) -> None:
        if self._loop and not self._loop.is_closed():
            asyncio.run_coroutine_threadsafe(self._on_button_event(key_idx, pressed), self._loop)

    async def _render_loop(self) -> None:
        while not self._stop.is_set():
            try:
                await asyncio.wait_for(self._dirty.wait(), timeout=5.0)
            except asyncio.TimeoutError:
                self._last_render_ok_mono = time.monotonic()
                continue
            self._dirty.clear()
            if not self._is_animating():
                await asyncio.sleep(0.05)
                self._dirty.clear()
            try:
                self.render_all()
            except Exception as exc:
                log.warning("Render error (will reconnect USB if lost): %s", exc)
                self.driver.disconnect()

    async def run(self) -> None:
        self._loop = asyncio.get_running_loop()
        hub_url, agent_token = self._load_hub_credentials()
        if hub_url and agent_token:
            # In hub-managed mode, prefer the read-only cached hub config if present for instant boot
            cache_cfg = self.base_dir / "cache" / "config.yaml"
            if cache_cfg.is_file():
                self.apply_config_text(cache_cfg.read_text(encoding="utf-8"), source="hub_cache")
            elif self.config_path.is_file():
                self.load_config()
            self.hub_sync = HubSyncClient(self, hub_url=hub_url, agent_token=agent_token, base_dir=self.base_dir)
        else:
            self.load_config()

        url, token = self._load_secrets()
        ha_cfg = self.config.get("homeassistant") or {}
        self.ha = HomeAssistantClient(
            url=url,
            token=token,
            on_change=lambda: self._dirty.set(),
            on_deck_event=self.handle_command,
            custom_event_type=str(ha_cfg.get("command_event", "ha_deck_command")),
            ping_interval_s=float(ha_cfg.get("ping_interval_seconds", 8)),
            pong_timeout_s=float(ha_cfg.get("pong_timeout_seconds", 5)),
            stale_timeout_s=float(ha_cfg.get("stale_timeout_seconds", 15)),
        )

        if self.driver.connect(on_key=self._handle_driver_key_threadsafe):
            self.driver.set_brightness(self.brightness)
            self._dirty.set()

        http_cfg = self.config.get("http_api") or {}
        if http_cfg.get("enabled", True):
            self.http_server = DeckHTTPServer(
                self,
                host=str(http_cfg.get("host", "0.0.0.0")),
                port=int(http_cfg.get("port", 8765)),
            )
            await self.http_server.start()

        sd_notify("READY=1\nSTATUS=Running ha-deck")

        tasks = [
            asyncio.create_task(self.ha.run(), name="ha_ws"),
            asyncio.create_task(self._tick_loop(), name="tick"),
            asyncio.create_task(self._render_loop(), name="render"),
        ]
        if self.hub_sync:
            tasks.append(asyncio.create_task(self.hub_sync.run(), name="hub_sync"))
        else:
            tasks.append(asyncio.create_task(self._watch_files_loop(), name="watch_files"))

        await self._stop.wait()
        sd_notify("STOPPING=1")
        for t in tasks:
            t.cancel()
        await asyncio.gather(*tasks, return_exceptions=True)
        if self.http_server:
            await self.http_server.stop()
        # Paint explicit offline screen on normal stop, but keep the green Updating screen across self-update restarts
        if self.driver.connected and not self._updating:
            paint_offline_screen(self.driver, self.renderer, reason="Service stopped", brightness=self.brightness)
        self.driver.disconnect(blank=False)

    def request_stop(self) -> None:
        self._stop.set()
        if self.ha:
            self.ha.stop()
        if self.hub_sync:
            self.hub_sync.stop()


def main() -> None:
    logging.basicConfig(
        level=os.environ.get("LOG_LEVEL", "INFO").upper(),
        format="%(asctime)s [%(levelname)s] %(name)s: %(message)s",
    )
    base_dir = Path(os.environ.get("HA_DECK_DIR", "/opt/ha-deck"))
    config_path = Path(os.environ.get("HA_DECK_CONFIG", base_dir / "config.yaml"))
    secrets_path = Path(os.environ.get("HA_DECK_SECRETS", base_dir / "secrets.env"))

    app = HADeckApp(config_path=config_path, secrets_path=secrets_path, base_dir=base_dir)

    async def _runner() -> None:
        loop = asyncio.get_running_loop()
        for sig in (signal.SIGINT, signal.SIGTERM):
            loop.add_signal_handler(sig, app.request_stop)
        await app.run()

    try:
        asyncio.run(_runner())
    except KeyboardInterrupt:
        pass


if __name__ == "__main__":
    main()
