"""Standalone fail-safe screen painter for systemd ExecStopPost / crash / shutdown.

Guarantees the Stream Deck Neo NEVER remains showing stale green/yellow/red data
if ha-deck stops, crashes, is killed, or the systemd watchdog terminates it.
"""

from __future__ import annotations

import logging
import sys

from .deck_driver import NeoDriver
from .renderer import InfobarSpec, KeySpec, NeoRenderer

log = logging.getLogger("ha_deck.failsafe")


def paint_offline_screen(
    driver: NeoDriver,
    renderer: NeoRenderer,
    reason: str = "Service stopped",
    brightness: int = 80,
) -> None:
    """Immediately replaces all 8 keys, infobar, and touch LEDs with NO CONN."""
    if not driver.connected:
        return
    try:
        driver.set_brightness(max(40, min(100, brightness)))
    except Exception:
        pass

    cards = [
        KeySpec(value="N", severity="crit"),
        KeySpec(value="O", severity="crit"),
        KeySpec(),
        KeySpec(),
        KeySpec(value="C", severity="crit"),
        KeySpec(value="O", severity="crit"),
        KeySpec(value="N", severity="crit"),
        KeySpec(value="N", severity="crit"),
    ]
    for idx, spec in enumerate(cards):
        try:
            img = renderer.render_key(spec)
            driver.set_key_image(idx, renderer.to_key_jpeg(img))
        except Exception as exc:
            log.warning("Failed to paint failsafe key %d: %s", idx, exc)

    try:
        bar = InfobarSpec(
            center=reason,
            severity="crit",
            page_index=0,
            page_count=1,
        )
        driver.set_infobar_image(renderer.to_infobar_jpeg(renderer.render_infobar(bar)))
    except Exception as exc:
        log.warning("Failed to paint failsafe infobar: %s", exc)

    try:
        driver.set_touch_led(0, 255, 0, 0)
        driver.set_touch_led(1, 255, 0, 0)
    except Exception:
        pass


def main() -> None:
    logging.basicConfig(level=logging.INFO, format="%(asctime)s [%(levelname)s] %(name)s: %(message)s")
    reason = " ".join(sys.argv[1:]).strip() or "Service stopped"
    driver = NeoDriver()
    if not driver.connect():
        log.info("No Stream Deck Neo attached during failsafe cleanup")
        return
    try:
        paint_offline_screen(driver, NeoRenderer(), reason=reason)
        log.info("Painted failsafe NO CONN screen on Stream Deck Neo (%s)", reason)
    finally:
        driver.disconnect(blank=False)


if __name__ == "__main__":
    main()
