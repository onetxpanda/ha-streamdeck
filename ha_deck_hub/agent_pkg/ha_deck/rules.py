"""Generic Jinja2 template evaluation and severity helpers for Home Assistant states.

Zero domain-specific logic lives here: any Home Assistant entity, template
problem sensor ("OK" / "warning|..." / "critical|..."), ESPHome fault_monitor
binary sensor (device_class safety/problem), or custom threshold can be wired
purely from config.yaml.
"""

from __future__ import annotations

import fnmatch
import logging
import re
from datetime import datetime, timezone
from typing import Any

from jinja2 import Environment, StrictUndefined, Undefined

log = logging.getLogger("ha_deck.rules")

SEVERITY_ORDER = {
    "off": 0,
    "info": 1,
    "active": 2,
    "heat": 2,
    "ok": 3,
    "warn": 4,
    "warning": 4,
    "crit": 5,
    "critical": 5,
}


class SafeUndefined(Undefined):
    """Graceful undefined handling so missing entities never crash rendering."""

    def __str__(self) -> str:
        return ""

    def __bool__(self) -> bool:
        return False


def normalize_severity(value: Any, default: str = "off") -> str:
    if value is None:
        return default
    s = str(value).strip().lower()
    if s in ("ok", "good", "green", "normal"):
        return "ok"
    if s in ("warn", "warning", "yellow", "amber"):
        return "warn"
    if s in ("crit", "critical", "red", "error", "danger", "alert"):
        return "crit"
    if s in ("info", "blue", "cool", "cooling"):
        return "info"
    if s in ("heat", "heating", "orange"):
        return "heat"
    if s in ("active", "on", "teal", "cyan"):
        return "active"
    if s in ("off", "idle", "none", "unknown", "unavailable", ""):
        return "off"
    return default


def severity_max(*values: Any) -> str:
    best = "off"
    best_rank = 0
    for val in values:
        if isinstance(val, (list, tuple, set)):
            norm = severity_max(*val)
        else:
            norm = normalize_severity(val, default="off")
        rank = SEVERITY_ORDER.get(norm, 0)
        if rank > best_rank:
            best_rank = rank
            best = norm
    return best


def _extract_problem(entity_id: str, state_obj: dict[str, Any] | None) -> tuple[str, str]:
    """Classify a single entity into (severity, detail_message).

    Supports:
    - HA template problem sensors: "OK", "warning|msg", "critical|msg", or any other non-OK text
    - Binary sensors: "on" with device_class=="safety" -> crit, else warn; "off" -> ok
    - Missing / unavailable / unknown -> warn (or handled by caller)
    """
    if not state_obj:
        return ("warn", f"{entity_id}: missing")

    raw = str(state_obj.get("state", "")).strip()
    attrs = state_obj.get("attributes") or {}
    friendly = str(attrs.get("friendly_name") or entity_id)
    domain = entity_id.split(".", 1)[0]

    if raw.lower() in ("unavailable", "unknown", ""):
        return ("warn", f"{friendly}: {raw or 'unknown'}")

    if domain == "binary_sensor":
        if raw.lower() == "on":
            dc = str(attrs.get("device_class") or "").lower()
            sev = "crit" if dc in ("safety", "smoke", "gas", "heat", "moisture") else "warn"
            return (sev, friendly)
        return ("ok", "")

    if raw.lower() == "ok":
        return ("ok", "")

    if "|" in raw:
        prefix, detail = raw.split("|", 1)
        p = prefix.strip().lower()
        if p in ("warning", "warn"):
            return ("warn", detail.strip() or friendly)
        if p in ("critical", "crit", "error", "danger"):
            return ("crit", detail.strip() or friendly)
        return ("warn", detail.strip() or raw)

    # Non-OK, non-prefixed problem string defaults to critical (matches HA pattern)
    return ("crit", raw)


class TemplateEngine:
    """Evaluates Jinja2 templates against the current Home Assistant state dict."""

    def __init__(self) -> None:
        self._env = Environment(
            undefined=SafeUndefined,
            autoescape=False,
            trim_blocks=True,
            lstrip_blocks=True,
        )
        self._cache: dict[str, Any] = {}

    def _compile(self, template_str: str):
        compiled = self._cache.get(template_str)
        if compiled is None:
            compiled = self._env.from_string(template_str)
            self._cache[template_str] = compiled
        return compiled

    def make_context(
        self,
        states_map: dict[str, dict[str, Any]],
        extra: dict[str, Any] | None = None,
    ) -> dict[str, Any]:
        def states(entity_id: str, default: str = "unknown") -> str:
            obj = states_map.get(entity_id)
            if not obj:
                return default
            val = obj.get("state")
            return default if val is None else str(val)

        def state_attr(entity_id: str, attr: str, default: Any = None) -> Any:
            obj = states_map.get(entity_id)
            if not obj:
                return default
            attrs = obj.get("attributes") or {}
            return attrs.get(attr, default)

        def is_state(entity_id: str, expected: Any) -> bool:
            cur = states(entity_id, "")
            if isinstance(expected, (list, tuple, set)):
                return cur in [str(x) for x in expected]
            return cur == str(expected)

        def is_available(entity_id: str) -> bool:
            cur = states(entity_id, "unavailable").lower()
            return cur not in ("unavailable", "unknown", "")

        def float_state(entity_id: str, default: float | None = None) -> float | None:
            try:
                return float(states(entity_id, ""))
            except (TypeError, ValueError):
                return default

        def int_state(entity_id: str, default: int | None = None) -> int | None:
            f = float_state(entity_id, None)
            return default if f is None else int(round(f))

        def fmt_num(value: Any, decimals: int = 0, suffix: str = "", fallback: str = "--") -> str:
            try:
                num = float(value)
                if decimals <= 0:
                    return f"{round(num):.0f}{suffix}"
                return f"{num:.{decimals}f}{suffix}"
            except (TypeError, ValueError):
                return fallback

        def entities_matching(pattern: str) -> list[str]:
            return sorted(eid for eid in states_map.keys() if fnmatch.fnmatch(eid, pattern))

        def csv_items(entity_id: str, ignore: tuple[str, ...] = ("", "OK", "ok", "unknown", "unavailable")) -> list[str]:
            raw = states(entity_id, "")
            if raw in ignore:
                return []
            return [part.strip() for part in raw.split(",") if part.strip() and part.strip() not in ignore]

        def problem_severity(entities: str | list[str]) -> str:
            if isinstance(entities, str):
                eids = entities_matching(entities) if ("*" in entities or "?" in entities) else [entities]
            else:
                eids = []
                for item in entities:
                    if "*" in item or "?" in item:
                        eids.extend(entities_matching(item))
                    else:
                        eids.append(item)
            if not eids:
                return "off"
            best = "ok"
            for eid in eids:
                sev, _ = _extract_problem(eid, states_map.get(eid))
                if SEVERITY_ORDER.get(sev, 0) > SEVERITY_ORDER.get(best, 0):
                    best = sev
            return best

        def active_problems(entities: str | list[str]) -> list[dict[str, str]]:
            if isinstance(entities, str):
                eids = entities_matching(entities) if ("*" in entities or "?" in entities) else [entities]
            else:
                eids = []
                for item in entities:
                    if "*" in item or "?" in item:
                        eids.extend(entities_matching(item))
                    else:
                        eids.append(item)
            out: list[dict[str, str]] = []
            for eid in eids:
                sev, detail = _extract_problem(eid, states_map.get(eid))
                if sev in ("warn", "crit"):
                    attrs = (states_map.get(eid) or {}).get("attributes") or {}
                    title = str(attrs.get("friendly_name") or eid)
                    title = re.sub(r"^[^:]+:\s*", "", title)
                    out.append({"entity_id": eid, "severity": sev, "title": title, "detail": detail})
            out.sort(key=lambda item: -SEVERITY_ORDER.get(item["severity"], 0))
            return out

        def short_label(text: str, max_len: int = 12) -> str:
            cleaned = str(text or "").replace("_", " ").strip()
            if len(cleaned) <= max_len:
                return cleaned
            return cleaned[: max_len - 1].rstrip() + "…"

        def age_text(ts_value: Any) -> str:
            raw = str(ts_value or "").strip()
            if not raw or raw.lower() in ("unknown", "unavailable", "none"):
                return ""
            try:
                if raw.endswith("Z"):
                    raw = raw[:-1] + "+00:00"
                dt = datetime.fromisoformat(raw)
                if dt.tzinfo is None:
                    dt = dt.replace(tzinfo=timezone.utc)
                secs = max(0, int((datetime.now(timezone.utc) - dt.astimezone(timezone.utc)).total_seconds()))
                if secs < 60:
                    return f"{secs}s ago"
                if secs < 3600:
                    return f"{secs // 60}m ago"
                if secs < 86400:
                    return f"{secs // 3600}h ago"
                return f"{secs // 86400}d ago"
            except Exception:
                return ""

        ctx: dict[str, Any] = {
            "states": states,
            "state_attr": state_attr,
            "is_state": is_state,
            "is_available": is_available,
            "float_state": float_state,
            "int_state": int_state,
            "fmt_num": fmt_num,
            "entities_matching": entities_matching,
            "csv_items": csv_items,
            "problem_severity": problem_severity,
            "active_problems": active_problems,
            "severity_max": severity_max,
            "short_label": short_label,
            "age_text": age_text,
            "now": datetime.now,
        }
        if extra:
            ctx.update(extra)
        return ctx

    def render(self, value: Any, ctx: dict[str, Any]) -> Any:
        if not isinstance(value, str):
            return value
        if "{{" not in value and "{%" not in value:
            return value
        try:
            return self._compile(value).render(**ctx).strip()
        except Exception as exc:
            log.warning("Template error in %r: %s", value[:80], exc)
            return ""
