"""Optional lightweight HTTP API for dynamic runtime overrides from Home Assistant."""

from __future__ import annotations

import logging
from typing import TYPE_CHECKING, Any

from aiohttp import web

if TYPE_CHECKING:
    from .app import HADeckApp

log = logging.getLogger("ha_deck.http")


class DeckHTTPServer:
    """Exposes simple JSON endpoints so HA rest_command/automations can drive the deck."""

    def __init__(self, app: HADeckApp, host: str = "0.0.0.0", port: int = 8765) -> None:
        self._deck_app = app
        self._host = host
        self._port = port
        self._runner: web.AppRunner | None = None

    async def start(self) -> None:
        web_app = web.Application()
        web_app.add_routes(
            [
                web.get("/health", self._handle_health),
                web.post("/api/page", self._handle_page),
                web.post("/api/toast", self._handle_toast),
                web.post("/api/key", self._handle_key),
                web.delete("/api/key/{key}", self._handle_clear_key),
                web.post("/api/infobar", self._handle_infobar),
                web.delete("/api/infobar", self._handle_clear_infobar),
                web.post("/api/brightness", self._handle_brightness),
                web.post("/api/sleep", self._handle_sleep),
                web.post("/api/wake", self._handle_wake),
            ]
        )
        self._runner = web.AppRunner(web_app)
        await self._runner.setup()
        site = web.TCPSite(self._runner, self._host, self._port)
        await site.start()
        log.info("HTTP API listening on http://%s:%d", self._host, self._port)

    async def stop(self) -> None:
        if self._runner:
            await self._runner.cleanup()
            self._runner = None

    async def _handle_health(self, _req: web.Request) -> web.Response:
        return web.json_response(self._deck_app.status_snapshot())

    async def _handle_page(self, req: web.Request) -> web.Response:
        body = await req.json()
        await self._deck_app.handle_command({"command": "set_page", **body})
        return web.json_response({"ok": True})

    async def _handle_toast(self, req: web.Request) -> web.Response:
        body = await req.json()
        await self._deck_app.handle_command({"command": "toast", **body})
        return web.json_response({"ok": True})

    async def _handle_key(self, req: web.Request) -> web.Response:
        body = await req.json()
        await self._deck_app.handle_command({"command": "set_key", **body})
        return web.json_response({"ok": True})

    async def _handle_clear_key(self, req: web.Request) -> web.Response:
        key_idx = int(req.match_info["key"])
        page = req.query.get("page")
        payload: dict[str, Any] = {"command": "clear_key", "key": key_idx}
        if page is not None:
            payload["page"] = page
        await self._deck_app.handle_command(payload)
        return web.json_response({"ok": True})

    async def _handle_infobar(self, req: web.Request) -> web.Response:
        body = await req.json()
        await self._deck_app.handle_command({"command": "set_infobar", **body})
        return web.json_response({"ok": True})

    async def _handle_clear_infobar(self, _req: web.Request) -> web.Response:
        await self._deck_app.handle_command({"command": "clear_infobar"})
        return web.json_response({"ok": True})

    async def _handle_brightness(self, req: web.Request) -> web.Response:
        body = await req.json()
        await self._deck_app.handle_command({"command": "brightness", **body})
        return web.json_response({"ok": True})

    async def _handle_sleep(self, _req: web.Request) -> web.Response:
        await self._deck_app.handle_command({"command": "sleep"})
        return web.json_response({"ok": True})

    async def _handle_wake(self, _req: web.Request) -> web.Response:
        await self._deck_app.handle_command({"command": "wake"})
        return web.json_response({"ok": True})
