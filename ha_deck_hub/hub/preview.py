"""Pixel-exact live Stream Deck Neo preview renderer reusing agent_pkg/ha_deck."""

from __future__ import annotations

import base64
import io
import sys
from pathlib import Path
from typing import Any

import yaml

# Import exact renderer & rules engine shipped to remote agents
AGENT_PKG_DIR = Path(__file__).resolve().parent.parent / "agent_pkg"
if str(AGENT_PKG_DIR) not in sys.path:
    sys.path.insert(0, str(AGENT_PKG_DIR))

from ha_deck.declarative import resolve_infobar_fields, resolve_key_fields, resolve_night_mode
from ha_deck.renderer import InfobarSpec, KeySpec, NeoRenderer, parse_hex_color, severity_led_rgb
from ha_deck.rules import TemplateEngine, normalize_severity


class DeckPreviewer:
    """Renders any HA Deck YAML against live HA states into base64 PNGs for the visual UI."""

    def __init__(self) -> None:
        self.engine = TemplateEngine()
        self.renderer = NeoRenderer()

    def search_mdi(self, query: str, limit: int = 40) -> list[str]:
        q = (query or "").strip().lower().removeprefix("mdi:")
        cps = self.renderer._mdi_codepoints
        if not cps:
            return []
        if not q:
            sample = [
                "home", "lightbulb", "thermometer", "power", "lock", "lock-open",
                "shield-check", "shield-alert", "bell-alert", "water-percent", "fire", "snowflake",
                "fan", "wifi-off", "battery-low", "weather-night", "door", "window-open",
                "garage", "play", "pause", "volume-high", "television", "camera",
            ]
            return [f"mdi:{n}" for n in sample if n in cps][:limit]
        prefix = [n for n in cps if n.startswith(q)]
        substr = [n for n in cps if q in n and not n.startswith(q)]
        return [f"mdi:{n}" for n in (prefix + substr)[:limit]]

    def render_icon_png(self, icon_name: str, color: str = "#e2e8f0", size: int = 48) -> bytes:
        spec = KeySpec(icon=icon_name, severity="off", fg_color=color)
        img = self.renderer.render_key(spec).resize((size, size))
        buf = io.BytesIO()
        img.save(buf, format="PNG")
        return buf.getvalue()

    @staticmethod
    def _is_truthy(val: Any) -> bool:
        if isinstance(val, bool):
            return val
        return str(val or "").strip().lower() in ("true", "1", "yes", "on")

    @staticmethod
    def _png_b64(img: Any) -> str:
        buf = io.BytesIO()
        img.save(buf, format="PNG")
        return "data:image/png;base64," + base64.b64encode(buf.getvalue()).decode("ascii")

    def _eval_str(self, val: Any, ctx: dict[str, Any], default: str = "") -> str:
        if val is None:
            return default
        out = self.engine.render(val, ctx)
        return default if out is None else str(out)

    def render(
        self,
        raw_yaml: str,
        ha_states: dict[str, dict[str, Any]],
        page_index: int = 0,
        night_mode_override: bool | None = None,
    ) -> dict[str, Any]:
        errors: list[str] = []
        try:
            cfg = yaml.safe_load(raw_yaml) or {}
            if not isinstance(cfg, dict):
                return {"ok": False, "errors": ["YAML root must be a mapping"]}
        except Exception as exc:
            return {"ok": False, "errors": [f"YAML syntax error: {exc}"]}

        pages = cfg.get("pages") if isinstance(cfg.get("pages"), list) else []
        if not pages:
            return {"ok": False, "errors": ["Config must define at least one page under pages:"]}
        page_idx = max(0, min(int(page_index), len(pages) - 1))
        page = pages[page_idx] or {}
        keys_cfg = page.get("keys") if isinstance(page.get("keys"), dict) else {}
        deck_cfg = cfg.get("deck") if isinstance(cfg.get("deck"), dict) else {}

        ctx = self.engine.make_context(
            ha_states,
            extra={
                "page_index": page_idx,
                "page_name": str(page.get("name", f"Page {page_idx + 1}")),
                "page_count": len(pages),
                "brightness": int(deck_cfg.get("brightness", 80)),
                "ha_connected": True,
                "ha_live": True,
            },
        )

        # Evaluate 8 keys first so we know if any crit breaks out of night mode
        key_specs: list[tuple[int, bool, KeySpec, dict[str, Any]]] = []
        any_crit = False
        for idx in range(8):
            kcfg = keys_cfg.get(idx) if idx in keys_cfg else keys_cfg.get(str(idx))
            if not isinstance(kcfg, dict):
                key_specs.append((idx, False, KeySpec(), {}))
                continue

            res = resolve_key_fields(kcfg, ha_states, self.engine, ctx)
            if res["severity"] == "crit":
                any_crit = True

            spec = KeySpec(
                title=res["title"],
                value=res["value"],
                subtitle=res["subtitle"],
                icon=res["icon"],
                icon_size=res["icon_size"],
                sub_icon=res["sub_icon"],
                sub_icon_color=res["sub_icon_color"],
                sub_icon_size=res["sub_icon_size"],
                sub_icons=res["sub_icons"],
                severity=res["severity"],
                bg_color=res["bg_color"],
                fg_color=res["fg_color"],
                accent_color=res["accent_color"],
                progress=res["progress"],
                blink=res["blink"],
            )
            key_specs.append((
                idx,
                True,
                spec,
                {
                    "icon": res["icon"],
                    "value": res["value"],
                    "title": res["title"],
                    "subtitle": res["subtitle"],
                    "severity": res["severity"],
                    "blink": res["blink"],
                    "sub_icons": len(res["sub_icons"] or []),
                    "tap_message": res.get("tap_message") or "",
                    "matched_rule_idx": res.get("matched_rule_idx"),
                    "sub_icon_matches": res.get("sub_icon_matches") or [],
                },
            ))

        # Evaluate infobar
        bar_cfg = page.get("infobar") or cfg.get("infobar") or {}
        if not isinstance(bar_cfg, dict):
            bar_cfg = {}
        bar_res = resolve_infobar_fields(bar_cfg, ha_states, self.engine, ctx)
        bar_sev = bar_res["severity"]
        if bar_sev == "crit":
            any_crit = True
        bar_center = bar_res["center"]
        bar_left = bar_res["left"]
        bar_right = bar_res["right"]
        bar_spec = InfobarSpec(
            left=bar_left,
            center=bar_center,
            right=bar_right,
            severity=bar_sev,
            page_index=page_idx,
            page_count=len(pages),
            page_name=str(page.get("name", "")),
        )

        # Evaluate night mode (crit breaks out unless explicitly overridden in UI toggle)
        eval_night = resolve_night_mode(deck_cfg, ha_states, self.engine, ctx)
        effective_night = bool(eval_night and not any_crit) if night_mode_override is None else bool(night_mode_override)
        use_night_palette = bool(effective_night and deck_cfg.get("night_palette", True))

        keys_out: list[dict[str, Any]] = []
        for idx, configured, spec, meta in key_specs:
            img = self.renderer.render_key(spec, flash_phase=False, night_mode=use_night_palette)
            keys_out.append({
                "index": idx,
                "configured": configured,
                "image": self._png_b64(img),
                "evaluated": meta,
            })

        bar_img = self.renderer.render_infobar(bar_spec, flash_phase=False, night_mode=use_night_palette)

        # Evaluate touch LEDs
        led_cfg = cfg.get("touch_leds") if isinstance(cfg.get("touch_leds"), dict) else {}
        led_sev = normalize_severity(self._eval_str(led_cfg.get("severity", bar_sev), ctx, bar_sev), default=bar_sev)
        r, g, b = severity_led_rgb(led_sev, pulse_phase=False, night_mode=use_night_palette)

        return {
            "ok": True,
            "errors": errors,
            "page_index": page_idx,
            "pages": [{"id": str(p.get("id", i)), "name": str(p.get("name", f"Page {i+1}"))} for i, p in enumerate(pages)],
            "night_mode_evaluated": eval_night,
            "night_mode_rendered": effective_night,
            "crit_breakout": any_crit,
            "keys": keys_out,
            "infobar": {
                "image": self._png_b64(bar_img),
                "evaluated": {
                    "center": bar_center,
                    "left": bar_left,
                    "right": bar_right,
                    "severity": bar_sev,
                    "matched_rule_idx": bar_res.get("matched_rule_idx"),
                },
            },
            "touch_leds": {"rgb": [r, g, b], "hex": f"#{r:02x}{g:02x}{b:02x}", "severity": led_sev},
        }
