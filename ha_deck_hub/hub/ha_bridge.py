"""Lightweight Home Assistant / Supervisor bridge for live preview rendering & entity autocomplete."""

from __future__ import annotations

import logging
import os
import time
from typing import Any

import aiohttp

log = logging.getLogger("ha_deck.hub.ha")


class SupervisorHABridge:
    """Reads live HA entity states & host network address using SUPERVISOR_TOKEN."""

    def __init__(self) -> None:
        self.token = os.environ.get("SUPERVISOR_TOKEN", "").strip()
        self.core_url = os.environ.get("HA_CORE_URL", "http://supervisor/core").rstrip("/")
        self.supervisor_url = "http://supervisor"
        self._states_cache: dict[str, dict[str, Any]] = {}
        self._states_ts: float = 0.0
        self._host_ip: str | None = None

    @property
    def available(self) -> bool:
        return bool(self.token)

    def _headers(self) -> dict[str, str]:
        return {"Authorization": f"Bearer {self.token}"}

    async def get_states(self, max_age_s: float = 2.0) -> dict[str, dict[str, Any]]:
        now = time.monotonic()
        if self._states_cache and (now - self._states_ts) < max_age_s:
            return self._states_cache
        if not self.token:
            return self._states_cache
        try:
            async with aiohttp.ClientSession(timeout=aiohttp.ClientTimeout(total=10)) as session:
                async with session.get(f"{self.core_url}/api/states", headers=self._headers()) as resp:
                    if resp.status == 200:
                        items = await resp.json()
                        self._states_cache = {item["entity_id"]: item for item in items if "entity_id" in item}
                        self._states_ts = now
        except Exception as exc:
            log.warning("Failed to fetch HA states via Supervisor API: %s", exc)
        return self._states_cache

    async def host_ip(self) -> str:
        if self._host_ip:
            return self._host_ip
        if not self.token:
            return "homeassistant.local"
        try:
            async with aiohttp.ClientSession(timeout=aiohttp.ClientTimeout(total=5)) as session:
                async with session.get(f"{self.supervisor_url}/network/info", headers=self._headers()) as resp:
                    if resp.status == 200:
                        data = (await resp.json()).get("data") or {}
                        for iface in data.get("interfaces") or []:
                            if iface.get("primary"):
                                addrs = (iface.get("ipv4") or {}).get("address") or []
                                if addrs:
                                    self._host_ip = str(addrs[0]).split("/")[0]
                                    return self._host_ip
        except Exception as exc:
            log.debug("Could not detect Supervisor primary IP: %s", exc)
        return "homeassistant.local"

    async def advertise_hub_url(self, options_advertise: str = "", port: int = 8766) -> str:
        if options_advertise and options_advertise.strip():
            return options_advertise.strip().rstrip("/")
        ip = await self.host_ip()
        return f"http://{ip}:{port}"
