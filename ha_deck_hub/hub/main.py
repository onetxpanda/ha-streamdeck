"""HA Deck Hub server: Ingress Web UI (:8099) + Agent Sync/SSE/Update API (:8766)."""

from __future__ import annotations

import asyncio
import json
import logging
import os
import signal
import time
from pathlib import Path
from typing import Any

from aiohttp import web
import yaml

from .bundler import AgentBundler, render_install_script
from .ha_bridge import SupervisorHABridge
from .preview import DeckPreviewer
from .store import HubStore

log = logging.getLogger("ha_deck.hub")
STATIC_DIR = Path(__file__).resolve().parent / "static"


def _load_addon_options(data_dir: Path) -> dict[str, Any]:
    p = data_dir / "options.json"
    if p.is_file():
        try:
            return json.loads(p.read_text(encoding="utf-8")) or {}
        except Exception:
            pass
    return {}


class HADeckHub:
    def __init__(self, data_dir: Path, ingress_port: int = 8099, agent_port: int = 8766) -> None:
        self.data_dir = data_dir
        self.ingress_port = ingress_port
        self.agent_port = agent_port
        self.options = _load_addon_options(data_dir)
        self.store = HubStore(data_dir)
        self.bundler = AgentBundler()
        self.ha = SupervisorHABridge()
        self.previewer = DeckPreviewer()

        # Active SSE subscriber queues: agent_id -> set[asyncio.Queue]
        self._sse_queues: dict[str, set[asyncio.Queue[tuple[str, dict[str, Any]]]]] = {}
        # Sync confirmation waiters: (agent_id, config_hash) -> list[asyncio.Event]
        self._sync_waiters: dict[tuple[str, str], list[asyncio.Event]] = {}

    def connected_agent_ids(self) -> set[str]:
        return {aid for aid, qs in self._sse_queues.items() if qs}

    def push_to_agent(self, agent_id: str, event: str, payload: dict[str, Any]) -> int:
        sent = 0
        for q in list(self._sse_queues.get(agent_id, ())):
            try:
                q.put_nowait((event, payload))
                sent += 1
            except asyncio.QueueFull:
                pass
        return sent

    def push_to_deck(self, deck_id: str, event: str, payload: dict[str, Any]) -> int:
        sent = 0
        for aid in self.store.agents_for_deck(deck_id):
            sent += self.push_to_agent(aid, event, payload)
        return sent

    async def push_and_wait_sync(self, deck_id: str, config_hash: str, timeout_s: float = 4.0) -> tuple[int, int, int]:
        """Push config_updated over SSE and wait briefly for connected agents to confirm via checkin."""
        t0 = time.monotonic()
        connected = self.connected_agent_ids()
        targets = [aid for aid in self.store.agents_for_deck(deck_id) if aid in connected]
        waiters: list[tuple[tuple[str, str], asyncio.Event]] = []
        for aid in targets:
            ev = asyncio.Event()
            key = (aid, config_hash)
            self._sync_waiters.setdefault(key, []).append(ev)
            waiters.append((key, ev))
        pushed = self.push_to_deck(deck_id, "config_updated", {"deck_id": deck_id, "config_hash": config_hash})
        if waiters:
            try:
                await asyncio.wait_for(
                    asyncio.gather(*(ev.wait() for _, ev in waiters)),
                    timeout=timeout_s,
                )
            except asyncio.TimeoutError:
                pass
            finally:
                for key, ev in waiters:
                    lst = self._sync_waiters.get(key)
                    if lst and ev in lst:
                        lst.remove(ev)
                    if lst is not None and not lst:
                        self._sync_waiters.pop(key, None)
        synced = sum(1 for _, ev in waiters if ev.is_set())
        elapsed_ms = int(round((time.monotonic() - t0) * 1000))
        return pushed, synced, elapsed_ms

    # ==================== Ingress Web UI & Admin API (:8099) ====================
    def build_ingress_app(self) -> web.Application:
        app = web.Application(client_max_size=4 * 1024 * 1024)
        app.router.add_get("/", self._ui_index)
        app.router.add_get("/index.html", self._ui_index)
        app.router.add_get("/app.js", self._ui_js)
        app.router.add_get("/api/overview", self._api_overview)
        app.router.add_get("/api/decks/{deck_id}", self._api_get_deck)
        app.router.add_put("/api/decks/{deck_id}", self._api_save_deck)
        app.router.add_post("/api/decks", self._api_create_deck)
        app.router.add_delete("/api/decks/{deck_id}", self._api_delete_deck)
        app.router.add_post("/api/decks/{deck_id}/restore", self._api_restore_deck)
        app.router.add_post("/api/yaml/dump", self._api_yaml_dump)
        app.router.add_post("/api/yaml/parse", self._api_yaml_parse)
        app.router.add_post("/api/preview", self._api_preview)
        app.router.add_get("/api/ha/entities", self._api_ha_entities)
        app.router.add_get("/api/ha/services", self._api_ha_services)
        app.router.add_get("/api/mdi/search", self._api_mdi_search)
        app.router.add_get("/api/mdi/icon", self._api_mdi_icon)
        app.router.add_post("/api/agents/pair", self._api_create_pair)
        app.router.add_patch("/api/agents/{agent_id}", self._api_update_agent)
        app.router.add_delete("/api/agents/{agent_id}", self._api_delete_agent)
        app.router.add_post("/api/agents/{agent_id}/command", self._api_agent_command)
        return app

    async def _ui_index(self, request: web.Request) -> web.Response:
        return web.Response(
            text=(STATIC_DIR / "index.html").read_text(encoding="utf-8"),
            content_type="text/html",
            headers={"Cache-Control": "no-store"},
        )

    async def _ui_js(self, request: web.Request) -> web.Response:
        return web.Response(
            text=(STATIC_DIR / "app.js").read_text(encoding="utf-8"),
            content_type="application/javascript",
            headers={"Cache-Control": "no-store"},
        )

    async def _api_overview(self, request: web.Request) -> web.Response:
        hub_url = await self.ha.advertise_hub_url(self.options.get("advertise_url", ""), self.agent_port)
        return web.json_response({
            "version": self.bundler.version,
            "package": self.bundler.manifest(),
            "hub_url": hub_url,
            "ha_bridge_available": self.ha.available,
            "decks": self.store.list_decks(),
            "agents": self.store.list_agents(self.connected_agent_ids()),
        })

    async def _api_get_deck(self, request: web.Request) -> web.Response:
        deck_id = request.match_info["deck_id"]
        try:
            return web.json_response(self.store.get_deck(deck_id))
        except (ValueError, FileNotFoundError) as exc:
            return web.json_response({"error": str(exc)}, status=404)

    async def _api_save_deck(self, request: web.Request) -> web.Response:
        deck_id = request.match_info["deck_id"]
        body = await request.json()
        raw_yaml = body.get("yaml")
        if not isinstance(raw_yaml, str) or not raw_yaml.strip():
            return web.json_response({"error": "Missing yaml string"}, status=400)
        try:
            saved = self.store.save_deck(deck_id, raw_yaml, record_history=True)
        except Exception as exc:
            return web.json_response({"error": str(exc)}, status=400)
        pushed, synced, sync_ms = await self.push_and_wait_sync(saved["id"], saved["config_hash"])
        saved["pushed_agents"] = pushed
        saved["synced_agents"] = synced
        saved["sync_ms"] = sync_ms
        log.info(
            "Saved deck '%s' (hash=%s, pushed=%d, synced=%d in %dms)",
            saved["id"],
            saved["config_hash"][:12],
            pushed,
            synced,
            sync_ms,
        )
        return web.json_response(saved)

    async def _api_create_deck(self, request: web.Request) -> web.Response:
        body = await request.json()
        deck_id = str(body.get("id") or "")
        clone_from = body.get("clone_from")
        raw_yaml = body.get("yaml")
        try:
            if not raw_yaml and clone_from:
                raw_yaml = self.store.get_deck(str(clone_from))["yaml"]
            if not raw_yaml:
                from .store import DEFAULT_DECK_YAML
                raw_yaml = DEFAULT_DECK_YAML
            created = self.store.save_deck(deck_id, raw_yaml, record_history=False)
            return web.json_response(created)
        except Exception as exc:
            return web.json_response({"error": str(exc)}, status=400)

    async def _api_delete_deck(self, request: web.Request) -> web.Response:
        try:
            self.store.delete_deck(request.match_info["deck_id"])
            return web.json_response({"ok": True})
        except Exception as exc:
            return web.json_response({"error": str(exc)}, status=400)

    async def _api_restore_deck(self, request: web.Request) -> web.Response:
        deck_id = request.match_info["deck_id"]
        body = await request.json()
        rev_id = str(body.get("revision") or "")
        try:
            restored = self.store.restore_history(deck_id, rev_id)
        except Exception as exc:
            return web.json_response({"error": str(exc)}, status=400)
        pushed, synced, sync_ms = await self.push_and_wait_sync(restored["id"], restored["config_hash"])
        restored["pushed_agents"] = pushed
        restored["synced_agents"] = synced
        restored["sync_ms"] = sync_ms
        return web.json_response(restored)

    async def _api_yaml_dump(self, request: web.Request) -> web.Response:
        body = await request.json()
        obj = body.get("config")
        if not isinstance(obj, dict):
            return web.json_response({"error": "config must be an object"}, status=400)
        # Normalize page key indices back to integers so YAML stays clean
        for pg in obj.get("pages") or []:
            if isinstance(pg, dict) and isinstance(pg.get("keys"), dict):
                norm: dict[int, Any] = {}
                for k, v in pg["keys"].items():
                    try:
                        norm[int(k)] = v
                    except (ValueError, TypeError):
                        pass
                pg["keys"] = dict(sorted(norm.items()))
        dumped = yaml.safe_dump(obj, sort_keys=False, allow_unicode=True, width=120)
        return web.json_response({"yaml": dumped})

    async def _api_yaml_parse(self, request: web.Request) -> web.Response:
        body = await request.json()
        try:
            parsed = yaml.safe_load(str(body.get("yaml") or "")) or {}
            if not isinstance(parsed, dict):
                raise ValueError("YAML root must be a mapping")
            return web.json_response({"ok": True, "config": parsed})
        except Exception as exc:
            return web.json_response({"ok": False, "error": str(exc)}, status=400)

    async def _api_preview(self, request: web.Request) -> web.Response:
        body = await request.json()
        raw_yaml = str(body.get("yaml") or "")
        page_idx = int(body.get("page_index") or 0)
        night_override = body.get("night_mode")
        if night_override is not None:
            night_override = bool(night_override)
        states = await self.ha.get_states()
        res = self.previewer.render(raw_yaml, states, page_index=page_idx, night_mode_override=night_override)
        return web.json_response(res)

    async def _api_ha_entities(self, request: web.Request) -> web.Response:
        q = (request.query.get("q") or "").strip().lower()
        domain_filter = (request.query.get("domain") or "").strip().lower()
        states = await self.ha.get_states(max_age_s=5.0)
        domain_options: dict[str, list[str]] = {
            "binary_sensor": ["on", "off"],
            "light": ["on", "off"],
            "switch": ["on", "off"],
            "input_boolean": ["on", "off"],
            "fan": ["on", "off"],
            "automation": ["on", "off"],
            "lock": ["locked", "unlocked", "locking", "unlocking", "jammed"],
            "cover": ["open", "closed", "opening", "closing"],
            "sun": ["above_horizon", "below_horizon"],
            "person": ["home", "not_home"],
            "device_tracker": ["home", "not_home"],
            "media_player": ["playing", "paused", "idle", "off", "standby"],
        }
        items = []
        for eid, st in states.items():
            dom = eid.split(".", 1)[0]
            if domain_filter and dom != domain_filter:
                continue
            attrs = st.get("attributes") or {}
            fn = str(attrs.get("friendly_name") or "")
            if q and q not in eid.lower() and q not in fn.lower():
                continue
            attr_keys = []
            attr_values: dict[str, str] = {}
            attr_options: dict[str, list[str]] = {}
            for ak, av in attrs.items():
                if ak in ("friendly_name", "icon", "entity_picture", "supported_features", "attribution"):
                    continue
                if len(attr_keys) >= 20:
                    break
                attr_keys.append(ak)
                if isinstance(av, (str, int, float, bool)) or av is None:
                    attr_values[ak] = "" if av is None else str(av)[:40]
            if dom == "climate":
                attr_options["hvac_action"] = ["heating", "cooling", "idle", "fan", "drying", "off"]
                if isinstance(attrs.get("preset_modes"), list):
                    attr_options["preset_mode"] = [str(x) for x in attrs["preset_modes"]]
                if isinstance(attrs.get("fan_modes"), list):
                    attr_options["fan_mode"] = [str(x) for x in attrs["fan_modes"]]
                if "fan" in attrs:
                    attr_options["fan"] = ["on", "off", "auto"]
            opts: list[str] = []
            if isinstance(attrs.get("options"), list):
                opts = [str(x) for x in attrs["options"]]
            elif dom == "climate" and isinstance(attrs.get("hvac_modes"), list):
                opts = [str(x) for x in attrs["hvac_modes"]]
            elif dom in domain_options:
                opts = list(domain_options[dom])
            cur_state = str(st.get("state") if st.get("state") is not None else "")
            if cur_state and cur_state not in ("unknown", "unavailable") and cur_state not in opts and len(opts) > 0:
                opts.append(cur_state)
            items.append({
                "entity_id": eid,
                "domain": dom,
                "name": fn,
                "state": cur_state,
                "attrs": attr_keys,
                "attr_values": attr_values,
                "attr_options": attr_options,
                "options": opts[:20],
            })
        items.sort(key=lambda x: x["entity_id"])
        return web.json_response({"entities": items, "total": len(states)})

    async def _api_ha_services(self, request: web.Request) -> web.Response:
        services = await self.ha.get_services()
        return web.json_response({"services": services, "total": len(services)})

    async def _api_mdi_search(self, request: web.Request) -> web.Response:
        q = request.query.get("q") or ""
        return web.json_response({"icons": self.previewer.search_mdi(q, limit=48)})

    async def _api_mdi_icon(self, request: web.Request) -> web.Response:
        name = request.query.get("name") or "mdi:help"
        color = request.query.get("color") or "#e2e8f0"
        png = self.previewer.render_icon_png(name, color=color, size=48)
        return web.Response(body=png, content_type="image/png", headers={"Cache-Control": "max-age=86400"})

    async def _api_create_pair(self, request: web.Request) -> web.Response:
        body = await request.json()
        deck_id = str(body.get("deck_id") or "main")
        name = str(body.get("name") or "")
        try:
            entry = self.store.create_pair_code(deck_id=deck_id, name=name)
        except Exception as exc:
            return web.json_response({"error": str(exc)}, status=400)
        hub_url = await self.ha.advertise_hub_url(self.options.get("advertise_url", ""), self.agent_port)
        install_cmd = f"curl -fsSL '{hub_url}/install.sh?code={entry['code']}' | sudo bash"
        return web.json_response({**entry, "hub_url": hub_url, "install_command": install_cmd})

    async def _api_update_agent(self, request: web.Request) -> web.Response:
        aid = request.match_info["agent_id"]
        body = await request.json()
        try:
            updated = self.store.update_agent(aid, name=body.get("name"), deck_id=body.get("deck_id"))
        except Exception as exc:
            return web.json_response({"error": str(exc)}, status=400)
        if body.get("deck_id"):
            deck = self.store.get_deck(updated["deck_id"])
            self.push_to_agent(aid, "config_updated", {"deck_id": deck["id"], "config_hash": deck["config_hash"]})
        return web.json_response(updated)

    async def _api_delete_agent(self, request: web.Request) -> web.Response:
        aid = request.match_info["agent_id"]
        if not self.store.delete_agent(aid):
            return web.json_response({"error": "Unknown agent"}, status=404)
        return web.json_response({"ok": True})

    async def _api_agent_command(self, request: web.Request) -> web.Response:
        aid = request.match_info["agent_id"]
        body = await request.json()
        cmd = str(body.get("command") or "")
        agents = {a["id"]: a for a in self.store.list_agents()}
        if aid not in agents:
            return web.json_response({"error": "Unknown agent"}, status=404)
        if cmd == "config_updated":
            deck = self.store.get_deck(agents[aid]["deck_id"])
            payload = {"deck_id": deck["id"], "config_hash": deck["config_hash"]}
        elif cmd == "code_updated":
            payload = self.bundler.manifest()
        elif cmd == "restart":
            payload = {}
        else:
            return web.json_response({"error": "Unknown command"}, status=400)
        sent = self.push_to_agent(aid, cmd, payload)
        return web.json_response({"ok": True, "delivered": sent > 0})

    # ==================== Agent Sync & Update API (:8766) ====================
    def build_agent_app(self) -> web.Application:
        app = web.Application(client_max_size=1 * 1024 * 1024)
        app.router.add_get("/health", self._agent_health)
        app.router.add_get("/install.sh", self._agent_install_sh)
        app.router.add_post("/api/agent/pair", self._agent_pair)
        app.router.add_get("/api/agent/manifest", self._agent_manifest)
        app.router.add_get("/api/agent/config", self._agent_config)
        app.router.add_get("/api/agent/package.tar.gz", self._agent_package)
        app.router.add_post("/api/agent/checkin", self._agent_checkin)
        app.router.add_get("/api/agent/events", self._agent_events)
        return app

    def _require_agent(self, request: web.Request) -> dict[str, Any]:
        auth = request.headers.get("Authorization", "")
        tok = auth[7:].strip() if auth.startswith("Bearer ") else request.query.get("token", "")
        agent = self.store.auth_agent(tok)
        if not agent:
            raise web.HTTPUnauthorized(text="Invalid agent token")
        return agent

    async def _agent_health(self, request: web.Request) -> web.Response:
        return web.json_response({"ok": True, **self.bundler.manifest()})

    async def _agent_install_sh(self, request: web.Request) -> web.Response:
        code = (request.query.get("code") or "").strip().upper()
        if not code:
            return web.Response(status=400, text="Missing ?code=PAIR_CODE\n")
        hub_url = await self.ha.advertise_hub_url(self.options.get("advertise_url", ""), self.agent_port)
        # Extract default HA URL from deck config if available
        ha_url = ""
        try:
            entry = self.store._state.get("pair_codes", {}).get(code)
            did = entry["deck_id"] if entry else "main"
            ha_url = str((self.store.get_deck(did)["parsed"].get("homeassistant") or {}).get("url") or "")
        except Exception:
            pass
        script = render_install_script(hub_url=hub_url, pair_code=code, ha_url=ha_url)
        return web.Response(text=script, content_type="text/x-shellscript")

    async def _agent_pair(self, request: web.Request) -> web.Response:
        body = await request.json()
        try:
            agent = self.store.redeem_pair_code(
                str(body.get("code") or ""),
                hostname=str(body.get("hostname") or ""),
                ip=request.remote or "",
            )
        except PermissionError as exc:
            return web.json_response({"error": str(exc)}, status=403)
        log.info("Paired new Stream Deck agent %s (%s -> deck '%s')", agent["id"], agent["ip"], agent["deck_id"])
        return web.json_response({
            "agent_id": agent["id"],
            "token": agent["token"],
            "deck_id": agent["deck_id"],
            **self.bundler.manifest(),
        })

    async def _agent_manifest(self, request: web.Request) -> web.Response:
        agent = self._require_agent(request)
        deck = self.store.get_deck(agent["deck_id"])
        return web.json_response({
            "agent_id": agent["id"],
            "deck_id": deck["id"],
            "config_hash": deck["config_hash"],
            **self.bundler.manifest(),
        })

    async def _agent_config(self, request: web.Request) -> web.Response:
        agent = self._require_agent(request)
        deck = self.store.get_deck(agent["deck_id"])
        return web.Response(
            text=deck["yaml"],
            content_type="text/yaml",
            headers={
                "X-Config-Hash": deck["config_hash"],
                "X-Deck-Id": deck["id"],
                "Cache-Control": "no-store",
            },
        )

    async def _agent_package(self, request: web.Request) -> web.Response:
        self._require_agent(request)
        return web.FileResponse(
            path=self.bundler.out_path,
            headers={
                "X-Package-Version": self.bundler.version,
                "X-Package-SHA256": self.bundler.sha256,
                "Cache-Control": "no-store",
            },
        )

    async def _agent_checkin(self, request: web.Request) -> web.Response:
        agent = self._require_agent(request)
        body = await request.json()
        payload = body if isinstance(body, dict) else {}
        self.store.record_checkin(agent["id"], request.remote or "", payload)
        reported_hash = str(payload.get("config_hash") or "")
        if reported_hash:
            for ev in self._sync_waiters.get((agent["id"], reported_hash), ()):
                ev.set()
        deck = self.store.get_deck(agent["deck_id"])
        return web.json_response({
            "ok": True,
            "deck_id": deck["id"],
            "config_hash": deck["config_hash"],
            **self.bundler.manifest(),
        })

    async def _agent_events(self, request: web.Request) -> web.StreamResponse:
        agent = self._require_agent(request)
        aid = agent["id"]
        resp = web.StreamResponse(
            status=200,
            headers={
                "Content-Type": "text/event-stream",
                "Cache-Control": "no-cache",
                "Connection": "keep-alive",
                "X-Accel-Buffering": "no",
            },
        )
        await resp.prepare(request)
        q: asyncio.Queue[tuple[str, dict[str, Any]]] = asyncio.Queue(maxsize=32)
        self._sse_queues.setdefault(aid, set()).add(q)
        log.info("Agent %s connected to SSE stream (%s)", aid, request.remote)
        try:
            # Send initial sync manifest right away
            deck = self.store.get_deck(agent["deck_id"])
            init_data = json.dumps({"deck_id": deck["id"], "config_hash": deck["config_hash"], **self.bundler.manifest()})
            await resp.write(f"event: hello\ndata: {init_data}\n\n".encode("utf-8"))
            while True:
                try:
                    ev, payload = await asyncio.wait_for(q.get(), timeout=25.0)
                    msg = f"event: {ev}\ndata: {json.dumps(payload)}\n\n"
                    await resp.write(msg.encode("utf-8"))
                except asyncio.TimeoutError:
                    await resp.write(b": keepalive\n\n")
        except (asyncio.CancelledError, ConnectionResetError, BrokenPipeError):
            pass
        finally:
            self._sse_queues.get(aid, set()).discard(q)
            log.info("Agent %s disconnected from SSE stream", aid)
        return resp

    async def run(self) -> None:
        ingress_runner = web.AppRunner(self.build_ingress_app(), access_log=None)
        agent_runner = web.AppRunner(self.build_agent_app(), access_log=None)
        await ingress_runner.setup()
        await agent_runner.setup()
        await web.TCPSite(ingress_runner, "0.0.0.0", self.ingress_port).start()
        await web.TCPSite(agent_runner, "0.0.0.0", self.agent_port).start()
        log.info(
            "HA Deck Hub v%s ready — Ingress UI :%d, Agent API :%d (pkg sha=%s, %d bytes)",
            self.bundler.version,
            self.ingress_port,
            self.agent_port,
            self.bundler.sha256[:12],
            self.bundler.size_bytes,
        )
        stop_ev = asyncio.Event()
        loop = asyncio.get_running_loop()
        for sig in (signal.SIGINT, signal.SIGTERM):
            try:
                loop.add_signal_handler(sig, stop_ev.set)
            except NotImplementedError:
                pass
        await stop_ev.wait()
        await ingress_runner.cleanup()
        await agent_runner.cleanup()


def main() -> None:
    logging.basicConfig(
        level=os.environ.get("LOG_LEVEL", "INFO").upper(),
        format="%(asctime)s [%(levelname)s] %(name)s: %(message)s",
    )
    data_dir = Path(os.environ.get("HA_DECK_HUB_DATA", "/data"))
    ingress_port = int(os.environ.get("INGRESS_PORT", "8099"))
    agent_port = int(os.environ.get("AGENT_PORT", "8766"))
    hub = HADeckHub(data_dir=data_dir, ingress_port=ingress_port, agent_port=agent_port)
    asyncio.run(hub.run())


if __name__ == "__main__":
    main()
