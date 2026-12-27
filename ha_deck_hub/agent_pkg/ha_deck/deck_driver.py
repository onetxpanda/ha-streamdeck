"""Stream Deck Neo USB HID driver wrapper built on python-elgato-streamdeck.

Handles:
- 8 LCD keys (96x96 JPEG)
- 248x58 Infobar (via set_touchscreen_image or raw Neo 0x0B HID output report)
- 2 capacitive touch points (indices 8 and 9)
- 2 touch-point RGB LEDs (indices 8 and 9)
- Brightness (0..100%), clean disconnect/reset, and automatic USB reconnect
"""

from __future__ import annotations

import logging
import threading
from typing import Callable

log = logging.getLogger("ha_deck.driver")

KeyCallback = Callable[[int, bool], None]


class NeoDriver:
    """Thread-safe wrapper around python-elgato-streamdeck for Stream Deck Neo."""

    def __init__(self) -> None:
        self._deck = None
        self._lock = threading.RLock()
        self.serial: str = ""
        self.firmware: str = ""
        self._on_key: KeyCallback | None = None

    @property
    def connected(self) -> bool:
        with self._lock:
            return self._deck is not None and self._deck.is_open()

    def connect(self, on_key: KeyCallback | None = None) -> bool:
        with self._lock:
            if self._deck is not None and self._deck.is_open():
                return True
            if on_key is not None:
                self._on_key = on_key

            try:
                from StreamDeck.DeviceManager import DeviceManager
            except Exception as exc:
                log.error("python-elgato-streamdeck not installed: %s", exc)
                return False

            try:
                decks = DeviceManager().enumerate()
            except Exception as exc:
                log.warning("Stream Deck USB enumerate failed: %s", exc)
                return False

            if not decks:
                return False

            # Prefer Stream Deck Neo if multiple decks are attached
            chosen = decks[0]
            for d in decks:
                if "neo" in (d.deck_type() or "").lower():
                    chosen = d
                    break

            try:
                chosen.open()
                chosen.reset()
                self.serial = (chosen.get_serial_number() or "").strip()
                self.firmware = (chosen.get_firmware_version() or "").strip()
                chosen.set_key_callback(self._raw_key_callback)
                self._deck = chosen
                log.info(
                    "Connected to %s (serial=%s, firmware=%s, keys=%s)",
                    chosen.deck_type(),
                    self.serial,
                    self.firmware,
                    chosen.key_count(),
                )
                return True
            except Exception as exc:
                log.warning("Failed to open Stream Deck: %s", exc)
                try:
                    chosen.close()
                except Exception:
                    pass
                self._deck = None
                return False

    def disconnect(self, blank: bool = False) -> None:
        with self._lock:
            deck = self._deck
            self._deck = None
            if deck is None:
                return
            try:
                if blank and deck.is_open():
                    deck.set_brightness(0)
                    deck.reset()
            except Exception:
                pass
            try:
                deck.close()
            except Exception:
                pass

    def _raw_key_callback(self, _deck, key: int, state: bool) -> None:
        cb = self._on_key
        if cb:
            try:
                cb(int(key), bool(state))
            except Exception as exc:
                log.warning("Key callback error (key=%s): %s", key, exc)

    def set_brightness(self, percent: int) -> None:
        pct = max(0, min(100, int(percent)))
        with self._lock:
            if not self._deck:
                return
            self._deck.set_brightness(pct)

    def set_key_image(self, key_index: int, jpeg_bytes: bytes) -> None:
        if not (0 <= key_index < 8):
            return
        with self._lock:
            if not self._deck:
                return
            self._deck.set_key_image(key_index, jpeg_bytes)

    def set_infobar_image(self, jpeg_bytes: bytes) -> None:
        with self._lock:
            if not self._deck:
                return
            if hasattr(self._deck, "set_screen_image"):
                self._deck.set_screen_image(jpeg_bytes)
                return
            if hasattr(self._deck, "set_infobar_image"):
                self._deck.set_infobar_image(jpeg_bytes)
                return
            # Raw Stream Deck Neo infobar HID report fallback (cmd 0x0B, 1024-byte packets)
            self._send_raw_neo_infobar(jpeg_bytes)

    def _send_raw_neo_infobar(self, jpeg_bytes: bytes) -> None:
        dev = getattr(self._deck, "device", None)
        if dev is None:
            return
        report_len = 1024
        header_len = 8
        max_payload = report_len - header_len
        page = 0
        offset = 0
        total = len(jpeg_bytes)
        while offset < total:
            chunk = jpeg_bytes[offset : offset + max_payload]
            last = 1 if (offset + len(chunk) >= total) else 0
            hdr = bytes(
                [
                    0x02,
                    0x0B,
                    0x00,
                    last,
                    len(chunk) & 0xFF,
                    (len(chunk) >> 8) & 0xFF,
                    page & 0xFF,
                    (page >> 8) & 0xFF,
                ]
            )
            pad = bytes(max_payload - len(chunk))
            dev.write(hdr + chunk + pad)
            offset += len(chunk)
            page += 1

    def set_touch_led(self, touch_index: int, r: int, g: int, b: int) -> None:
        if touch_index not in (0, 1):
            return
        r = max(0, min(255, int(r)))
        g = max(0, min(255, int(g)))
        b = max(0, min(255, int(b)))
        with self._lock:
            if not self._deck:
                return
            key_idx = 8 + touch_index
            if hasattr(self._deck, "set_key_color"):
                try:
                    self._deck.set_key_color(key_idx, r, g, b)
                    return
                except Exception:
                    pass
            # Raw Stream Deck Neo touch LED feature report fallback
            dev = getattr(self._deck, "device", None)
            if dev is not None:
                payload = bytearray(32)
                payload[0] = 0x03
                payload[1] = 0x06
                payload[2] = key_idx
                payload[3] = r
                payload[4] = g
                payload[5] = b
                dev.write_feature(bytes(payload))
