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
                "ambient_lux": None,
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

            sev = normalize_severity(self._eval_str(kcfg.get("severity", "off"), ctx, "off"), default="off")
            if sev == "crit":
                any_crit = True
            icon = self._eval_str(kcfg.get("icon", ""), ctx).strip()
            icon_size = int(kcfg.get("icon_size", 58))
            val = self._eval_str(kcfg.get("value", ""), ctx).strip()
            title = self._eval_str(kcfg.get("title", ""), ctx).strip()
            sub = self._eval_str(kcfg.get("subtitle", ""), ctx).strip()
            sub_icon = self._eval_str(kcfg.get("sub_icon", ""), ctx).strip()
            sub_icon_color = self._eval_str(kcfg.get("sub_icon_color", ""), ctx).strip() or None
            sub_icon_size = int(kcfg.get("sub_icon_size", 0))
            blink = self._is_truthy(self.engine.render(kcfg.get("blink", sev == "crit"), ctx))
            bg = self._eval_str(kcfg.get("bg_color"), ctx).strip() or None if kcfg.get("bg_color") else None
            fg = self._eval_str(kcfg.get("fg_color"), ctx).strip() or None if kcfg.get("fg_color") else None
            accent = self._eval_str(kcfg.get("accent_color"), ctx).strip() or None if kcfg.get("accent_color") else None

            prog_val: int | None = None
            if kcfg.get("progress") is not None:
                try:
                    p = int(round(float(self._eval_str(kcfg.get("progress"), ctx))))
                    if 0 <= p <= 100:
                        prog_val = p
                except (TypeError, ValueError):
                    prog_val = None

            sub_icons_out: list[tuple[str, str | None]] | None = None
            raw_subs = kcfg.get("sub_icons")
            if isinstance(raw_subs, list):
                parsed: list[tuple[str, str | None]] = []
                for item in raw_subs:
                    if isinstance(item, dict):
                        si = self._eval_str(item.get("icon", ""), ctx).strip()
                        sc = self._eval_str(item.get("color", ""), ctx).strip() or None
                        if si:
                            parsed.append((si, sc))
                if parsed:
                    sub_icons_out = parsed

            spec = KeySpec(
                title=title,
                value=val,
                subtitle=sub,
                icon=icon,
                icon_size=icon_size,
                sub_icon=sub_icon,
                sub_icon_color=sub_icon_color,
                sub_icon_size=sub_icon_size,
                sub_icons=sub_icons_out,
                severity=sev,
                bg_color=bg,
                fg_color=fg,
                accent_color=accent,
                progress=prog_val,
                blink=blink,
            )
            key_specs.append((
                idx,
                True,
                spec,
                {
                    "icon": icon,
                    "value": val,
                    "title": title,
                    "subtitle": sub,
                    "severity": sev,
                    "blink": blink,
                    "sub_icons": len(sub_icons_out or []),
                },
            ))

        # Evaluate infobar
        bar_cfg = page.get("infobar") or cfg.get("infobar") or {}
        if not isinstance(bar_cfg, dict):
            bar_cfg = {}
        bar_sev = normalize_severity(self._eval_str(bar_cfg.get("severity", "off"), ctx, "off"), default="off")
        if bar_sev == "crit":
            any_crit = True
        bar_center = self._eval_str(bar_cfg.get("center", ""), ctx).strip()
        bar_left = self._eval_str(bar_cfg.get("left", ""), ctx).strip()
        bar_right = self._eval_str(bar_cfg.get("right", ""), ctx).strip()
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
        night_expr = deck_cfg.get("night_mode")
        eval_night = self._is_truthy(self.engine.render(night_expr, ctx)) if night_expr else False
        effective_night = bool(eval_night and not any_crit) if night_mode_override is None else bool(night_mode_override)

        keys_out: list[dict[str, Any]] = []
        for idx, configured, spec, meta in key_specs:
            img = self.renderer.render_key(spec, flash_phase=False, night_mode=effective_night)
            keys_out.append({
                "index": idx,
                "configured": configured,
                "image": self._png_b64(img),
                "evaluated": meta,
            })

        bar_img = self.renderer.render_infobar(bar_spec, flash_phase=False, night_mode=effective_night)

        # Evaluate touch LEDs
        led_cfg = cfg.get("touch_leds") if isinstance(cfg.get("touch_leds"), dict) else {}
        led_sev = normalize_severity(self._eval_str(led_cfg.get("severity", bar_sev), ctx, bar_sev), default=bar_sev)
        r, g, b = severity_led_rgb(led_sev, pulse_phase=False, night_mode=effective_night)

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
                "evaluated": {"center": bar_center, "left": bar_left, "right": bar_right, "severity": bar_sev},
            },
            "touch_leds": {"rgb": [r, g, b], "hex": f"#{r:02x}{g:02x}{b:02x}", "severity": led_sev},
        }
