"""Shared declarative condition, rule, and value evaluator for HA Deck.

Used identically by both the live Stream Deck agent and the Hub preview renderer
so visual configurations require zero Jinja while remaining 100% compatible with
Jinja template strings wherever present.
"""

from __future__ import annotations

from typing import Any

from .rules import TemplateEngine, normalize_severity

UNAVAILABLE_STATES = {"unavailable", "unknown", "none", ""}


def _get_state_obj(entity_id: str, states_map: dict[str, dict[str, Any]]) -> dict[str, Any] | None:
    if not entity_id:
        return None
    return states_map.get(str(entity_id).strip())


def _is_available(entity_id: str, states_map: dict[str, dict[str, Any]]) -> bool:
    obj = _get_state_obj(entity_id, states_map)
    if not obj:
        return False
    raw = str(obj.get("state", "")).strip().lower()
    return raw not in UNAVAILABLE_STATES


def _get_raw_value(entity_id: str, attribute: str | None, states_map: dict[str, dict[str, Any]]) -> Any:
    obj = _get_state_obj(entity_id, states_map)
    if not obj:
        return None
    if attribute:
        attrs = obj.get("attributes") or {}
        return attrs.get(attribute)
    return obj.get("state")


def parse_summary_entity(entity_id: str, states_map: dict[str, dict[str, Any]]) -> tuple[str, str, str]:
    """Parse a pipe-delimited 'severity|mdi:icon|message' sensor into (severity, icon, message)."""
    if not _is_available(entity_id, states_map):
        return ("warn", "mdi:help-circle", "Status unknown")
    raw = str((_get_state_obj(entity_id, states_map) or {}).get("state", "")).strip()
    parts = [p.strip() for p in raw.split("|")]
    sev = normalize_severity(parts[0] if len(parts) >= 1 else "warn", default="warn")
    icon = parts[1] if len(parts) >= 2 and parts[1] else "mdi:help-circle"
    msg = parts[2] if len(parts) >= 3 and parts[2] else raw
    return (sev, icon, msg)


def _to_float(val: Any) -> float | None:
    if val is None or isinstance(val, bool):
        return None
    try:
        return float(str(val).strip())
    except (TypeError, ValueError):
        return None


def eval_condition(cond: Any, states_map: dict[str, dict[str, Any]]) -> bool:
    """Evaluate a structured condition dict (leaf check or all/any group)."""
    if not isinstance(cond, dict):
        return False

    # Compound condition group: {match: "all"|"any", conditions: [...]}
    if isinstance(cond.get("conditions"), list):
        sub = [c for c in cond["conditions"] if isinstance(c, dict)]
        if not sub:
            return False
        mode = str(cond.get("match") or "all").strip().lower()
        if mode == "any":
            return any(eval_condition(c, states_map) for c in sub)
        return all(eval_condition(c, states_map) for c in sub)

    entity_id = str(cond.get("entity") or "").strip()
    if not entity_id:
        return False
    op = str(cond.get("op") or "eq").strip().lower()
    attr = str(cond.get("attribute") or "").strip() or None
    expected = cond.get("value")

    if op == "available":
        return _is_available(entity_id, states_map)
    if op == "unavailable":
        return not _is_available(entity_id, states_map)
    if op == "summary_is":
        sev, _, _ = parse_summary_entity(entity_id, states_map)
        return sev == normalize_severity(expected, default="")

    actual = _get_raw_value(entity_id, attr, states_map)
    if actual is None:
        if op == "ne":
            return True
        return False

    actual_s = str(actual).strip()
    expected_s = "" if expected is None else str(expected).strip()

    if op == "eq":
        fa, fe = _to_float(actual), _to_float(expected)
        if fa is not None and fe is not None:
            return fa == fe
        return actual_s.lower() == expected_s.lower()
    if op == "ne":
        fa, fe = _to_float(actual), _to_float(expected)
        if fa is not None and fe is not None:
            return fa != fe
        return actual_s.lower() != expected_s.lower()
    if op == "in":
        if isinstance(expected, (list, tuple, set)):
            allowed = {str(x).strip().lower() for x in expected}
        else:
            allowed = {p.strip().lower() for p in expected_s.split(",") if p.strip()}
        return actual_s.lower() in allowed
    if op == "not_in":
        if isinstance(expected, (list, tuple, set)):
            allowed = {str(x).strip().lower() for x in expected}
        else:
            allowed = {p.strip().lower() for p in expected_s.split(",") if p.strip()}
        return actual_s.lower() not in allowed
    if op == "contains":
        return expected_s.lower() in actual_s.lower()

    fa, fe = _to_float(actual), _to_float(expected)
    if fa is None or fe is None:
        return False
    if op == "gt":
        return fa > fe
    if op == "gte":
        return fa >= fe
    if op == "lt":
        return fa < fe
    if op == "lte":
        return fa <= fe
    return False


def eval_value_source(vs: Any, states_map: dict[str, dict[str, Any]]) -> str:
    """Evaluate a declarative value_source block into a display string."""
    if not isinstance(vs, dict):
        return ""
    kind = str(vs.get("kind") or "literal").strip().lower()
    if kind == "literal":
        return str(vs.get("value") or "")
    entity_id = str(vs.get("entity") or "").strip()
    if not entity_id:
        return str(vs.get("fallback") or "")
    if kind == "summary_message":
        _, _, msg = parse_summary_entity(entity_id, states_map)
        return msg

    attr = str(vs.get("attribute") or "").strip() if kind == "entity_attr" else None
    if not _is_available(entity_id, states_map):
        return str(vs.get("fallback") if vs.get("fallback") is not None else "--")
    raw = _get_raw_value(entity_id, attr, states_map)
    if raw is None or str(raw).strip().lower() in UNAVAILABLE_STATES:
        return str(vs.get("fallback") if vs.get("fallback") is not None else "--")

    suffix = str(vs.get("suffix") or "")
    decimals = vs.get("decimals")
    if decimals is not None and str(decimals) != "":
        num = _to_float(raw)
        if num is not None:
            d = int(decimals)
            if d <= 0:
                return f"{round(num):.0f}{suffix}"
            return f"{num:.{d}f}{suffix}"
    return f"{raw}{suffix}"


def _is_truthy(val: Any) -> bool:
    if isinstance(val, bool):
        return val
    return str(val or "").strip().lower() in ("true", "1", "yes", "on")


def _rstr(engine: TemplateEngine, val: Any, ctx: dict[str, Any]) -> str:
    if val is None:
        return ""
    out = engine.render(val, ctx)
    return "" if out is None else str(out)


def resolve_key_fields(
    kcfg: dict[str, Any],
    states_map: dict[str, dict[str, Any]],
    engine: TemplateEngine,
    ctx: dict[str, Any],
) -> dict[str, Any]:
    """Evaluate all display fields of a key (declarative rules + optional Jinja fallback)."""
    summary_eid = str(kcfg.get("summary_entity") or "").strip()
    summary_msg = ""
    if summary_eid:
        s_sev, s_icon, summary_msg = parse_summary_entity(summary_eid, states_map)
        severity = s_sev
        icon = s_icon
    else:
        severity = normalize_severity(_rstr(engine, kcfg.get("severity", "off"), ctx), default="off")
        icon = _rstr(engine, kcfg.get("icon", ""), ctx).strip()

    tap_message = _rstr(engine, kcfg.get("tap_message", ""), ctx) or summary_msg

    title = _rstr(engine, kcfg.get("title", ""), ctx)
    subtitle = _rstr(engine, kcfg.get("subtitle", ""), ctx)
    if isinstance(kcfg.get("value_source"), dict):
        value = eval_value_source(kcfg["value_source"], states_map)
    else:
        value = _rstr(engine, kcfg.get("value", ""), ctx)

    icon_size = int(kcfg.get("icon_size", 58))
    sub_icon = _rstr(engine, kcfg.get("sub_icon", ""), ctx).strip()
    sub_icon_color = _rstr(engine, kcfg.get("sub_icon_color", ""), ctx).strip() or None
    sub_icon_size = int(kcfg.get("sub_icon_size", 0))
    bg_color = _rstr(engine, kcfg.get("bg_color"), ctx).strip() or None if kcfg.get("bg_color") else None
    fg_color = _rstr(engine, kcfg.get("fg_color"), ctx).strip() or None if kcfg.get("fg_color") else None
    accent_color = _rstr(engine, kcfg.get("accent_color"), ctx).strip() or None if kcfg.get("accent_color") else None

    if "blink" in kcfg and kcfg.get("blink") is not None:
        blink = _is_truthy(engine.render(kcfg.get("blink"), ctx))
    else:
        blink = severity == "crit"

    # Evaluate ordered declarative state rules (first matching rule wins)
    matched_rule_idx: int | None = None
    rules = kcfg.get("rules")
    if isinstance(rules, list):
        for r_idx, rule in enumerate(rules):
            if not isinstance(rule, dict):
                continue
            when = rule.get("when")
            if when and not eval_condition(when, states_map):
                continue
            matched_rule_idx = r_idx
            if rule.get("severity"):
                severity = normalize_severity(rule["severity"], default=severity)
                if "blink" not in rule:
                    blink = severity == "crit"
            if rule.get("icon"):
                icon = str(rule["icon"]).strip()
            if rule.get("value") is not None and rule.get("value") != "":
                value = _rstr(engine, rule["value"], ctx)
            if rule.get("title") is not None and rule.get("title") != "":
                title = _rstr(engine, rule["title"], ctx)
            if rule.get("subtitle") is not None and rule.get("subtitle") != "":
                subtitle = _rstr(engine, rule["subtitle"], ctx)
            if rule.get("tap_message") is not None and rule.get("tap_message") != "":
                tap_message = _rstr(engine, rule["tap_message"], ctx)
            if "blink" in rule and rule.get("blink") is not None:
                blink = _is_truthy(rule["blink"])
            if rule.get("bg_color"):
                bg_color = str(rule["bg_color"]).strip()
            if rule.get("fg_color"):
                fg_color = str(rule["fg_color"]).strip()
            if rule.get("accent_color"):
                accent_color = str(rule["accent_color"]).strip()
            break

    # Evaluate sub_icons (supports declarative `when` + `active_color` OR Jinja `color`)
    sub_icons: list[tuple[str, str | None]] | None = None
    sub_icon_matches: list[bool] = []
    if isinstance(kcfg.get("sub_icons"), list):
        parsed: list[tuple[str, str | None]] = []
        for item in kcfg["sub_icons"]:
            if not isinstance(item, dict):
                continue
            ic = _rstr(engine, item.get("icon", ""), ctx).strip()
            if not ic:
                continue
            if isinstance(item.get("when"), dict) and item.get("active_color"):
                matched = eval_condition(item["when"], states_map)
                sub_icon_matches.append(matched)
                col = str(item["active_color"]).strip() if matched else (str(item.get("color") or "#475569").strip() or None)
            else:
                sub_icon_matches.append(False)
                col = _rstr(engine, item.get("color", ""), ctx).strip() or None
            parsed.append((ic, col))
        if parsed:
            sub_icons = parsed

    prog_val: int | None = None
    if kcfg.get("progress") is not None:
        raw_prog = engine.render(kcfg.get("progress"), ctx)
        num = _to_float(raw_prog)
        if num is not None:
            p = int(round(num))
            if 0 <= p <= 100:
                prog_val = p

    return {
        "title": title,
        "value": value,
        "subtitle": subtitle,
        "icon": icon,
        "icon_size": icon_size,
        "sub_icon": sub_icon,
        "sub_icon_color": sub_icon_color,
        "sub_icon_size": sub_icon_size,
        "sub_icons": sub_icons,
        "severity": severity,
        "bg_color": bg_color,
        "fg_color": fg_color,
        "accent_color": accent_color,
        "progress": prog_val,
        "blink": blink,
        "tap_message": tap_message,
        "matched_rule_idx": matched_rule_idx,
        "sub_icon_matches": sub_icon_matches,
    }


def resolve_infobar_fields(
    bar_cfg: dict[str, Any],
    states_map: dict[str, dict[str, Any]],
    engine: TemplateEngine,
    ctx: dict[str, Any],
) -> dict[str, Any]:
    """Evaluate infobar severity & text (supports ordered declarative rules OR Jinja strings)."""
    rules = bar_cfg.get("rules")
    if isinstance(rules, list) and rules:
        for r_idx, rule in enumerate(rules):
            if not isinstance(rule, dict):
                continue
            when = rule.get("when")
            if when and not eval_condition(when, states_map):
                continue
            sev = normalize_severity(rule.get("severity", "warn"), default="warn")
            if rule.get("text_from_summary"):
                s_sev, _, s_msg = parse_summary_entity(str(rule["text_from_summary"]), states_map)
                center = s_msg
                if not rule.get("severity"):
                    sev = s_sev
            elif rule.get("text_from_entity"):
                center = str(_get_raw_value(str(rule["text_from_entity"]), None, states_map) or "")
            else:
                center = _rstr(engine, rule.get("center", ""), ctx)
            return {
                "severity": sev,
                "center": center,
                "left": _rstr(engine, rule.get("left", ""), ctx),
                "right": _rstr(engine, rule.get("right", ""), ctx),
                "matched_rule_idx": r_idx,
            }
        return {
            "severity": normalize_severity(bar_cfg.get("default_severity", bar_cfg.get("severity", "ok")), default="ok"),
            "center": _rstr(engine, bar_cfg.get("default_center", bar_cfg.get("center", "")), ctx),
            "left": _rstr(engine, bar_cfg.get("default_left", bar_cfg.get("left", "")), ctx),
            "right": _rstr(engine, bar_cfg.get("default_right", bar_cfg.get("right", "")), ctx),
            "matched_rule_idx": None,
        }

    return {
        "severity": normalize_severity(_rstr(engine, bar_cfg.get("severity", "off"), ctx), default="off"),
        "center": _rstr(engine, bar_cfg.get("center", ""), ctx),
        "left": _rstr(engine, bar_cfg.get("left", ""), ctx),
        "right": _rstr(engine, bar_cfg.get("right", ""), ctx),
        "matched_rule_idx": None,
    }


def resolve_night_mode(
    deck_cfg: dict[str, Any],
    states_map: dict[str, dict[str, Any]],
    engine: TemplateEngine,
    ctx: dict[str, Any],
) -> bool:
    """Evaluate deck night mode via declarative `night_mode_when` OR legacy `night_mode`."""
    if isinstance(deck_cfg.get("night_mode_when"), dict):
        return eval_condition(deck_cfg["night_mode_when"], states_map)
    if deck_cfg.get("night_mode"):
        return _is_truthy(engine.render(deck_cfg.get("night_mode"), ctx))
    return False
