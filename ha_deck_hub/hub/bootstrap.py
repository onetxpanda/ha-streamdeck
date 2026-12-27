#!/usr/bin/env python3
"""Immutable launcher for self-updating ha-deck agents.

Installed once at /opt/ha-deck/bootstrap.py (never overwritten by agent tarballs).
Runs /opt/ha-deck/current/ha_deck/app.py and automatically rolls back to
/opt/ha-deck/.previous_release if a newly updated release crashes within 15s.
"""

from __future__ import annotations

import os
import sys
import time
from pathlib import Path

BASE_DIR = Path(os.environ.get("HA_DECK_DIR", "/opt/ha-deck"))
CURRENT_LINK = BASE_DIR / "current"
PREV_FILE = BASE_DIR / ".previous_release"
PENDING_FILE = BASE_DIR / ".pending_update"


def _rollback(reason: str) -> None:
    if not PREV_FILE.is_file():
        return
    prev = Path(PREV_FILE.read_text(encoding="utf-8").strip())
    if not prev.is_dir():
        return
    sys.stderr.write(f"[bootstrap] Rolling back failed update to {prev} ({reason})\n")
    sys.stderr.flush()
    tmp_link = BASE_DIR / ".current.rollback"
    if tmp_link.exists() or tmp_link.is_symlink():
        tmp_link.unlink()
    os.symlink(prev, tmp_link)
    os.replace(tmp_link, CURRENT_LINK)
    PENDING_FILE.unlink(missing_ok=True)


def main() -> None:
    target = CURRENT_LINK.resolve() if CURRENT_LINK.exists() else BASE_DIR
    sys.path.insert(0, str(target))
    started = time.monotonic()
    try:
        from ha_deck.app import main as app_main

        app_main()
    except SystemExit as exc:
        code = exc.code if isinstance(exc.code, int) else 1
        if code != 0 and PENDING_FILE.is_file() and (time.monotonic() - started) < 15.0:
            _rollback(f"SystemExit({code}) within 15s")
        raise
    except BaseException as exc:
        if PENDING_FILE.is_file() and (time.monotonic() - started) < 15.0:
            _rollback(f"{type(exc).__name__}: {exc}")
        raise


if __name__ == "__main__":
    main()
