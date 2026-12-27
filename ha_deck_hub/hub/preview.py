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
                "tortoise", "shield-check", "shield-alert", "water-percent", "water-off",
                "car-key", "car-wrench", "car-door", "fire", "snowflake", "fan",
                "home", "lightbulb", "thermometer", "radioactive", "wifi-off", "bell-alert",
                "lock", "lock-open", "power", "battery-low", "camera-retake", "grass", "weather-night",
            ]
            return [f"mdi:{n}" for n in sample if n in cps][:limit]
        prefix = [n for n in cps if n.startswith(q)]
        substr = [n for n in cps if q in n and not n.startswith(q)]
        return [f"mdi:{n}" for n in (prefix + substr)[:limit]]

    def render_icon_png(self, icon_name: str, color: str = "#e2e8f0", size: int = 48) -> bytes:
        spec = KeySpec(icon=icon_name, severity="off", color=color)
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

        ctx = {
            "states": ha_states,
            "page_index": page_idx,
            "page_name": str(page.get("name", f"Page {page_idx + 1}")),
            "page_count": len(pages),
            "brightness": int(deck_cfg.get("brightness", 80)),
            "ambient_lux": None,
            "ha_connected": True,
            "ha_live": True,
        }

        # Evaluate night mode
        night_expr = deck_cfg.get("night_mode")
        eval_night = self._is_truthy(self.engine.render_str(night_expr, ctx)) if night_expr is not None else False
        night_mode = eval_night if night_mode_override is None else bool(night_mode_override)

        # Evaluate 8 keys
        keys_out: list[dict[str, Any]] = []
        any_crit = False
        for idx in range(8):
            kcfg = keys_cfg.get(idx) if idx in keys_cfg else keys_cfg.get(str(idx))
            if not isinstance(kcfg, dict):
                spec = KeySpec()
                img = self.renderer.render_key(spec, night_mode=night_mode)
                keys_out.append({
                    "index": idx,
                    "configured": False,
                    "image": self._png_b64(img),
                    "evaluated": {},
                })
                continue

            sev = normalize_severity(self.engine.render_str(kcfg.get("severity", "info"), ctx))
            if sev == "crit":
                any_crit = True
            icon = self.engine.render_str(kcfg.get("icon"), ctx).strip()
            val = self.engine.render_str(kcfg.get("value"), ctx).strip()
            title = self.engine.render_str(kcfg.get("title"), ctx).strip()
            sub = self.engine.render_str(kcfg.get("subtitle"), ctx).strip()
            blink = self.engine.render_bool(kcfg.get("blink", False), ctx)
            bg = parse_hex_color(self.engine.render_str(kcfg.get("bg_color"), ctx))
            accent = parse_hex_color(self.engine.render_str(kcfg.get("accent_color"), ctx))

            sub_icons_out: list[tuple[str, tuple[int, int, int]]] = []
            raw_subs = kcfg.get("sub_icons")
            if isinstance(raw_subs, list):
                for item in raw_subs:
                    if isinstance(item, dict):
                        si = self.engine.render_str(item.get("icon"), ctx).strip()
                        sc = parse_hex_color(self.engine.render_str(item.get("color"), ctx)) or (100, 116, 139)
                        if si:
                            sub_icons_out.append((si, sc))

            spec = KeySpec(
                title=title,
                value=val,
                subtitle=sub,
                icon=icon,
                sub_icons=sub_icons_out,
                severity=sev,
                blink=blink,
                bg_color=bg,
                accent_color=accent,
            )
            img = self.renderer.render_key(spec, flash_phase=False, night_mode=night_mode)
            keys_out.append({
                "index": idx,
                "configured": True,
                "image": self._png_b64(img),
                "evaluated": {
                    "icon": icon,
                    "value": val,
                    "title": title,
                    "subtitle": sub,
                    "severity": sev,
                    "blink": blink,
                    "sub_icons": len(sub_icons_out),
                },
            })

        # Evaluate infobar
        bar_cfg = cfg.get("infobar") if isinstance(cfg.get("infobar"), dict) else {}
        bar_sev = normalize_severity(self.engine.render_str(bar_cfg.get("severity", "info"), ctx))
        if bar_sev == "crit":
            any_crit = True
        bar_center = self.engine.render_str(bar_cfg.get("center"), ctx).strip()
        bar_left = self.engine.render_str(bar_cfg.get("left"), ctx).strip()
        bar_right = self.engine.render_str(bar_cfg.get("right"), ctx).strip()
        bar_spec = InfobarSpec(
            left=bar_left,
            center=bar_center,
            right=bar_right,
            severity=bar_sev,
            page_index=page_idx,
            page_count=len(pages),
        )
        bar_img = self.renderer.render_infobar(bar_spec, flash_phase=False, night_mode=night_mode)

        # Evaluate touch LEDs
        led_cfg = cfg.get("touch_leds") if isinstance(cfg.get("touch_leds"), dict) else {}
        led_sev = normalize_severity(self.engine.render_str(led_cfg.get("severity", bar_sev), ctx))
        r, g, b = severity_led_rgb(led_sev, flash_phase=False, night_mode=night_mode)

        return {
            "ok": True,
            "errors": errors,
            "page_index": page_idx,
            "pages": [{"id": str(p.get("id", i)), "name": str(p.get("name", f"Page {i+1}"))} for i, p in enumerate(pages)],
            "night_mode_evaluated": eval_night,
            "night_mode_rendered": night_mode,
            "crit_breakout": any_crit,
            "keys": keys_out,
            "infobar": {
                "image": self._png_b64(bar_img),
                "evaluated": {"center": bar_center, "left": bar_left, "right": bar_right, "severity": bar_sev},
            },
            "touch_leds": {"rgb": [r, g, b], "hex": f"#{r:02x}{g:02x}{b:02x}", "severity": led_sev},
        }
