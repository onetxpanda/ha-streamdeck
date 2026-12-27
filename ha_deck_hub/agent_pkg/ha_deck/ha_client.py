"""Async Home Assistant WebSocket API client with active ping/pong liveness watchdog."""

from __future__ import annotations

import asyncio
import json
import logging
import time
from typing import Any, Awaitable, Callable

import aiohttp

log = logging.getLogger("ha_deck.ha")

StateCallback = Callable[[], Awaitable[None] | None]
EventCallback = Callable[[dict[str, Any]], Awaitable[None] | None]


class HomeAssistantClient:
    """Maintains a verified live Home Assistant state mirror and executes service calls."""

    def __init__(
        self,
        url: str,
        token: str,
        on_change: StateCallback | None = None,
        on_deck_event: EventCallback | None = None,
        custom_event_type: str = "ha_deck_command",
        ping_interval_s: float = 8.0,
        pong_timeout_s: float = 5.0,
        stale_timeout_s: float = 15.0,
    ) -> None:
        self.url = url.rstrip("/")
        self.token = token.strip()
        self._on_change = on_change
        self._on_deck_event = on_deck_event
        self._custom_event_type = custom_event_type

        self.ping_interval_s = max(3.0, float(ping_interval_s))
        self.pong_timeout_s = max(2.0, float(pong_timeout_s))
        self.stale_timeout_s = max(8.0, float(stale_timeout_s))

        self.states: dict[str, dict[str, Any]] = {}
        self.connected: bool = False
        self.ha_running: bool = False
        self.auth_error: str | None = None
        self.disconnect_reason: str = "starting"
        self.last_verified_mono: float = 0.0

        self._ws: aiohttp.ClientWebSocketResponse | None = None
        self._msg_id: int = 0
        self._pending: dict[int, asyncio.Future[dict[str, Any]]] = {}
        self._stop = asyncio.Event()
        self._reconnect = asyncio.Event()
        self._initial_sync_done = asyncio.Event()

    @property
    def stale_age_s(self) -> float | None:
        if self.last_verified_mono <= 0.0:
            return None
        return max(0.0, time.monotonic() - self.last_verified_mono)

    @property
    def is_live(self) -> bool:
        """True ONLY when authenticated, HA is RUNNING, full state snapshot loaded, and pong is fresh."""
        if not self.connected or not self.ha_running or self.auth_error or self.last_verified_mono <= 0.0:
            return False
        return (time.monotonic() - self.last_verified_mono) <= self.stale_timeout_s

    def update_credentials(self, url: str, token: str) -> None:
        new_url = url.rstrip("/")
        new_token = token.strip()
        if new_url != self.url or new_token != self.token:
            log.info("Home Assistant credentials updated; triggering reconnect")
            self.url = new_url
            self.token = new_token
            self.auth_error = None
            self.disconnect_reason = "reconnecting"
            self._reconnect.set()
            if self._ws and not self._ws.closed:
                asyncio.create_task(self._ws.close())

    def stop(self) -> None:
        self._stop.set()
        self._reconnect.set()

    def _ws_url(self) -> str:
        if self.url.startswith("https://"):
            return "wss://" + self.url[len("https://") :] + "/api/websocket"
        if self.url.startswith("http://"):
            return "ws://" + self.url[len("http://") :] + "/api/websocket"
        return f"ws://{self.url}/api/websocket"

    async def _notify_change(self) -> None:
        if not self._on_change:
            return
        res = self._on_change()
        if asyncio.iscoroutine(res):
            await res

    async def _send_cmd(self, payload: dict[str, Any], timeout: float = 10.0) -> dict[str, Any]:
        if not self._ws or self._ws.closed:
            raise RuntimeError("Not connected to Home Assistant")
        self._msg_id += 1
        mid = self._msg_id
        payload = dict(payload)
        payload["id"] = mid
        fut: asyncio.Future[dict[str, Any]] = asyncio.get_running_loop().create_future()
        self._pending[mid] = fut
        try:
            await self._ws.send_json(payload)
            return await asyncio.wait_for(fut, timeout=timeout)
        finally:
            self._pending.pop(mid, None)

    async def call_service(
        self,
        service: str,
        target: dict[str, Any] | None = None,
        data: dict[str, Any] | None = None,
    ) -> bool:
        if not self.is_live:
            log.warning("Refusing call_service %s while HA link is stale/offline", service)
            return False
        if "." not in service:
            log.warning("Invalid HA service name %r (expected domain.service)", service)
            return False
        domain, svc = service.split(".", 1)
        payload: dict[str, Any] = {
            "type": "call_service",
            "domain": domain,
            "service": svc,
        }
        if target:
            payload["target"] = target
        if data:
            payload["service_data"] = data
        try:
            resp = await self._send_cmd(payload, timeout=10.0)
            ok = bool(resp.get("success", False))
            if not ok:
                log.warning("HA call_service %s failed: %s", service, resp.get("error"))
            return ok
        except Exception as exc:
            log.warning("HA call_service %s error: %s", service, exc)
            return False

    async def _close_ws_fast(self, ws: aiohttp.ClientWebSocketResponse) -> None:
        """Close WebSocket with a hard timeout so half-open TCP peers never hang reconnect."""
        try:
            await asyncio.wait_for(ws.close(), timeout=2.0)
        except Exception:
            pass
        # Force-abort underlying transport if still alive after close timeout
        try:
            conn = getattr(ws, "_conn", None)
            transport = getattr(conn, "transport", None) if conn else None
            if transport is not None and not transport.is_closing():
                transport.abort()
        except Exception:
            pass

    async def _ping_watchdog(self, ws: aiohttp.ClientWebSocketResponse) -> None:
        """Actively verifies round-trip liveness with HA's WebSocket ping/pong."""
        # Allow initial get_states (2000+ entities) up to 20s before enforcing 5s pong timeout
        try:
            await asyncio.wait_for(self._initial_sync_done.wait(), timeout=20.0)
        except asyncio.TimeoutError:
            if not ws.closed and not self._stop.is_set() and not self._reconnect.is_set():
                log.warning("HA initial state sync timed out after 20s; reconnecting")
                self.disconnect_reason = "sync_timeout"
                self.connected = False
                self.ha_running = False
                self.states.clear()
                await self._notify_change()
                await self._close_ws_fast(ws)
                return

        while not self._stop.is_set() and not self._reconnect.is_set() and not ws.closed:
            await asyncio.sleep(self.ping_interval_s)
            if ws.closed or self._stop.is_set() or self._reconnect.is_set():
                break
            try:
                resp = await self._send_cmd({"type": "ping"}, timeout=self.pong_timeout_s)
                if resp.get("type") == "pong":
                    self.last_verified_mono = time.monotonic()
                else:
                    raise RuntimeError(f"Unexpected pong response: {resp}")
            except Exception as exc:
                log.warning("HA WebSocket ping failed (%s); closing stale connection", exc)
                self.disconnect_reason = "ping_timeout"
                self.connected = False
                self.ha_running = False
                self.states.clear()
                await self._notify_change()
                await self._close_ws_fast(ws)
                break

    async def _startup_resync_watcher(self, ws: aiohttp.ClientWebSocketResponse) -> None:
        """While HA is still booting (state != RUNNING), poll get_config every 3s until RUNNING,
        then request a fresh full get_states snapshot so mid-boot entities are never missed."""
        while not self._stop.is_set() and not self._reconnect.is_set() and not ws.closed:
            if self.ha_running:
                return
            await asyncio.sleep(3.0)
            if ws.closed or self._stop.is_set() or self._reconnect.is_set() or self.ha_running:
                return
            try:
                cfg = await self._send_cmd({"type": "get_config"}, timeout=6.0)
                ha_state = ((cfg.get("result") or {}).get("state") or "").upper()
                if ha_state == "RUNNING":
                    log.info("Home Assistant reached RUNNING state; refreshing full entity snapshot")
                    st = await self._send_cmd({"type": "get_states"}, timeout=20.0)
                    if st.get("success"):
                        states_list = st.get("result") or []
                        self.states = {item["entity_id"]: item for item in states_list}
                        self.last_verified_mono = time.monotonic()
                        self.ha_running = True
                        self.connected = True
                        self.disconnect_reason = ""
                        log.info("Loaded %d Home Assistant entities (post-boot resync)", len(self.states))
                        await self._notify_change()
                        return
            except Exception as exc:
                log.debug("HA startup poll error: %s", exc)

    async def run(self) -> None:
        backoff = 1.0
        while not self._stop.is_set():
            self._reconnect.clear()
            if not self.token:
                self.connected = False
                self.states.clear()
                self.auth_error = "missing_token"
                self.disconnect_reason = "missing_token"
                await self._notify_change()
                try:
                    await asyncio.wait_for(self._reconnect.wait(), timeout=5.0)
                except asyncio.TimeoutError:
                    pass
                continue

            try:
                await self._connect_once()
                backoff = 1.0
            except asyncio.CancelledError:
                break
            except Exception as exc:
                self.disconnect_reason = type(exc).__name__
                log.warning("HA WebSocket disconnected (%s); retrying in %.0fs", exc, backoff)

            # Drop stale state cache immediately on any disconnect
            self.connected = False
            self.ha_running = False
            self.states.clear()
            self._ws = None
            for fut in self._pending.values():
                if not fut.done():
                    fut.set_exception(ConnectionError("HA WebSocket closed"))
            self._pending.clear()
            await self._notify_change()

            try:
                await asyncio.wait_for(self._reconnect.wait(), timeout=backoff)
            except asyncio.TimeoutError:
                pass
            backoff = min(backoff * 1.5, 5.0)

    async def _connect_once(self) -> None:
        ws_url = self._ws_url()
        log.info("Connecting to Home Assistant WebSocket: %s", ws_url)
        timeout = aiohttp.ClientTimeout(total=None, sock_connect=6, sock_read=None)
        async with aiohttp.ClientSession(timeout=timeout) as session:
            async with session.ws_connect(ws_url, heartbeat=10.0, max_msg_size=16 * 1024 * 1024) as ws:
                self._ws = ws
                self._msg_id = 0

                first = await asyncio.wait_for(ws.receive_json(), timeout=8.0)
                if first.get("type") != "auth_required":
                    raise RuntimeError(f"Unexpected HA hello: {first}")

                await ws.send_json({"type": "auth", "access_token": self.token})
                auth_resp = await asyncio.wait_for(ws.receive_json(), timeout=8.0)
                if auth_resp.get("type") != "auth_ok":
                    self.auth_error = str(auth_resp.get("message") or "invalid_auth")
                    self.disconnect_reason = "auth_failed"
                    log.error("Home Assistant auth failed: %s", self.auth_error)
                    await self._notify_change()
                    try:
                        await asyncio.wait_for(self._reconnect.wait(), timeout=20.0)
                    except asyncio.TimeoutError:
                        pass
                    return

                self.auth_error = None
                if self.disconnect_reason not in ("starting", "reconnecting"):
                    self.disconnect_reason = "starting"
                self._initial_sync_done.clear()
                log.info("Authenticated with Home Assistant (%s)", auth_resp.get("ha_version", "?"))

                # Subscribe FIRST (before get_states) so no state changes are lost in the race window
                self._msg_id += 1
                id_sub_state = self._msg_id
                await ws.send_json(
                    {"id": id_sub_state, "type": "subscribe_events", "event_type": "state_changed"}
                )

                self._msg_id += 1
                id_sub_started = self._msg_id
                await ws.send_json(
                    {"id": id_sub_started, "type": "subscribe_events", "event_type": "homeassistant_started"}
                )

                id_sub_custom = -1
                if self._custom_event_type:
                    self._msg_id += 1
                    id_sub_custom = self._msg_id
                    await ws.send_json(
                        {
                            "id": id_sub_custom,
                            "type": "subscribe_events",
                            "event_type": self._custom_event_type,
                        }
                    )

                self._msg_id += 1
                id_config = self._msg_id
                await ws.send_json({"id": id_config, "type": "get_config"})

                self._msg_id += 1
                id_states = self._msg_id
                await ws.send_json({"id": id_states, "type": "get_states"})

                ping_task = asyncio.create_task(self._ping_watchdog(ws), name="ha_ping")
                resync_task: asyncio.Task[None] | None = None
                ha_config_state: str | None = None
                try:
                    async for msg in ws:
                        if self._stop.is_set() or self._reconnect.is_set():
                            break
                        if msg.type == aiohttp.WSMsgType.TEXT:
                            data = json.loads(msg.data)
                            mtype = data.get("type")
                            mid = data.get("id")

                            if mtype == "pong":
                                self.last_verified_mono = time.monotonic()
                                if mid in self._pending:
                                    fut = self._pending.pop(mid)
                                    if not fut.done():
                                        fut.set_result(data)

                            elif mtype == "result":
                                if mid == id_config and data.get("success"):
                                    ha_config_state = str((data.get("result") or {}).get("state") or "RUNNING").upper()
                                    if ha_config_state == "RUNNING":
                                        self.ha_running = True
                                        if self.connected:
                                            self.disconnect_reason = ""
                                    else:
                                        self.ha_running = False
                                        self.disconnect_reason = "ha_starting"
                                        log.info("Home Assistant is still booting (state=%s); waiting for RUNNING before restoring tiles", ha_config_state)
                                        if resync_task is None or resync_task.done():
                                            resync_task = asyncio.create_task(self._startup_resync_watcher(ws), name="ha_boot_resync")
                                    if self.connected:
                                        await self._notify_change()
                                elif mid == id_states and data.get("success"):
                                    states_list = data.get("result") or []
                                    self.states = {item["entity_id"]: item for item in states_list}
                                    self.last_verified_mono = time.monotonic()
                                    self.connected = True
                                    self._initial_sync_done.set()
                                    if ha_config_state is None:
                                        self.ha_running = True
                                    if self.ha_running:
                                        self.disconnect_reason = ""
                                    log.info("Loaded %d Home Assistant entities (ha_state=%s)", len(self.states), ha_config_state or "unknown")
                                    await self._notify_change()
                                elif mid in self._pending:
                                    fut = self._pending.pop(mid)
                                    if not fut.done():
                                        fut.set_result(data)

                            elif mtype == "event":
                                self.last_verified_mono = time.monotonic()
                                ev = data.get("event") or {}
                                etype = ev.get("event_type")
                                if etype == "state_changed":
                                    edata = ev.get("data") or {}
                                    eid = edata.get("entity_id")
                                    new_state = edata.get("new_state")
                                    if eid:
                                        if new_state is None:
                                            self.states.pop(eid, None)
                                        else:
                                            self.states[eid] = new_state
                                        if self.ha_running:
                                            await self._notify_change()
                                elif etype == "homeassistant_started":
                                    log.info("Received homeassistant_started; refreshing full entity snapshot")
                                    self._msg_id += 1
                                    id_states = self._msg_id
                                    ha_config_state = "RUNNING"
                                    self.ha_running = True
                                    self.disconnect_reason = ""
                                    await ws.send_json({"id": id_states, "type": "get_states"})
                                elif etype == self._custom_event_type and self._on_deck_event:
                                    res = self._on_deck_event(ev.get("data") or {})
                                    if asyncio.iscoroutine(res):
                                        await res

                        elif msg.type in (aiohttp.WSMsgType.CLOSED, aiohttp.WSMsgType.ERROR):
                            self.disconnect_reason = "ws_closed"
                            break
                finally:
                    ping_task.cancel()
                    if resync_task is not None:
                        resync_task.cancel()
                    for t in (ping_task, resync_task):
                        if t is not None:
                            try:
                                await t
                            except asyncio.CancelledError:
                                pass
