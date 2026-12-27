"""Hub sync client for ha-deck agents: live YAML config pull/push + atomic tarball self-updates.

Design:
- Home Assistant live state/actions remain direct (agent <-> HA Core via HA_TOKEN),
  so restarting or rebuilding the HA Deck App never interrupts live HA state updates.
- This module maintains a lightweight control connection to the HA Deck App (port 8766):
  * Persistent SSE stream (/api/agent/events) for instant config_updated / code_updated / restart pushes.
  * 30-second periodic check-in (/api/agent/checkin) reporting health, serial, code_version, config_hash.
  * Atomic SHA-256-verified tarball self-updater extracting into /opt/ha-deck/releases/<ver>-<sha8>,
    upgrading pip requirements only when requirements.txt changes, atomically flipping /opt/ha-deck/current,
    and exiting cleanly so systemd restarts into the new release (with crash rollback in ExecStopPost).
"""

from __future__ import annotations

import asyncio
import hashlib
import json
import logging
import os
import shutil
import socket
import subprocess
import sys
import tarfile
import time
from pathlib import Path
from typing import TYPE_CHECKING, Any

import aiohttp

if TYPE_CHECKING:
    from .app import HADeckApp

log = logging.getLogger("ha_deck.hub_sync")


def _read_text(path: Path, default: str = "") -> str:
    try:
        return path.read_text(encoding="utf-8").strip()
    except OSError:
        return default


def current_package_dir() -> Path:
    return Path(__file__).resolve().parent.parent


def current_code_version() -> str:
    return _read_text(current_package_dir() / "VERSION", "0.0.0")


def current_package_sha256() -> str:
    return _read_text(current_package_dir() / ".package_sha256", "")


def _safe_extract_tarball(tar_path: Path, dest_dir: Path) -> None:
    dest_resolved = dest_dir.resolve()
    with tarfile.open(tar_path, "r:gz") as tf:
        for member in tf.getmembers():
            target = (dest_dir / member.name).resolve()
            if target != dest_resolved and dest_resolved not in target.parents:
                raise ValueError(f"Unsafe path in agent tarball: {member.name}")
            if member.issym() or member.islnk():
                raise ValueError(f"Links not allowed in agent tarball: {member.name}")
        tf.extractall(dest_dir, filter="data")


class HubSyncClient:
    """Syncs source-of-truth config and self-updating code packages from the HA Deck App."""

    def __init__(
        self,
        app: HADeckApp,
        hub_url: str,
        agent_token: str,
        base_dir: Path,
        checkin_interval_s: float = 30.0,
    ) -> None:
        self.app = app
        self.hub_url = hub_url.rstrip("/")
        self.agent_token = agent_token.strip()
        self.base_dir = base_dir
        self.checkin_interval_s = max(10.0, float(checkin_interval_s))

        self.cache_dir = base_dir / "cache"
        self.cache_config_path = self.cache_dir / "config.yaml"
        self.releases_dir = base_dir / "releases"
        self.current_link = base_dir / "current"
        self.prev_release_file = base_dir / ".previous_release"
        self.pending_update_file = base_dir / ".pending_update"

        self.code_version = current_code_version()
        self.package_sha256 = current_package_sha256()
        self.hub_connected: bool = False
        self.last_checkin_mono: float = 0.0
        self.last_error: str = ""
        self._stop = asyncio.Event()
        self._update_lock = asyncio.Lock()

    def _headers(self) -> dict[str, str]:
        return {
            "Authorization": f"Bearer {self.agent_token}",
            "X-Agent-Version": self.code_version,
        }

    def stop(self) -> None:
        self._stop.set()

    def status_dict(self) -> dict[str, Any]:
        return {
            "hub_url": self.hub_url,
            "hub_connected": self.hub_connected,
            "code_version": self.code_version,
            "package_sha256": self.package_sha256,
            "config_hash": self.app.config_hash,
            "last_checkin_age_s": round(time.monotonic() - self.last_checkin_mono, 1) if self.last_checkin_mono > 0 else None,
            "last_error": self.last_error or None,
        }

    async def pull_config(self, session: aiohttp.ClientSession, force: bool = False) -> bool:
        """Fetch latest source-of-truth YAML from the HA Deck App and hot-apply it."""
        url = f"{self.hub_url}/api/agent/config"
        try:
            async with session.get(url, headers=self._headers(), timeout=aiohttp.ClientTimeout(total=15)) as resp:
                if resp.status != 200:
                    self.last_error = f"config HTTP {resp.status}"
                    log.warning("Hub config pull failed: HTTP %d", resp.status)
                    return False
                raw_text = await resp.text()
                remote_hash = (resp.headers.get("X-Config-Hash") or "").strip() or hashlib.sha256(
                    raw_text.encode("utf-8")
                ).hexdigest()
        except Exception as exc:
            self.last_error = f"config fetch: {exc}"
            log.warning("Hub config fetch error: %s", exc)
            return False

        if not force and remote_hash == self.app.config_hash:
            return True

        ok = self.app.apply_config_text(raw_text, source="hub", config_hash=remote_hash)
        if ok:
            try:
                self.cache_dir.mkdir(parents=True, exist_ok=True)
                tmp = self.cache_config_path.with_suffix(".yaml.part")
                tmp.write_text(raw_text, encoding="utf-8")
                os.replace(tmp, self.cache_config_path)
            except OSError as exc:
                log.warning("Could not write read-only boot cache %s: %s", self.cache_config_path, exc)
            # Apply rendered keys & brightness to USB immediately before confirming sync via checkin
            try:
                self.app.render_all()
            except Exception as exc:
                log.warning("Immediate render after hub config apply failed: %s", exc)
            self.last_error = ""
            log.info("Applied updated config from hub (hash=%s)", remote_hash[:12])
        return ok

    async def check_and_apply_code_update(
        self,
        session: aiohttp.ClientSession,
        target_version: str | None = None,
        target_sha: str | None = None,
    ) -> bool:
        """Download, verify, unpack, and atomically activate a new agent package tarball."""
        if not self.current_link.is_symlink() and not self.releases_dir.exists():
            # Not running under versioned release symlink layout; skip self-overwrite
            log.debug("Skipping self-update (no release symlink layout at %s)", self.base_dir)
            return False

        async with self._update_lock:
            if not target_sha or not target_version:
                try:
                    async with session.get(
                        f"{self.hub_url}/api/agent/manifest",
                        headers=self._headers(),
                        timeout=aiohttp.ClientTimeout(total=10),
                    ) as resp:
                        if resp.status != 200:
                            return False
                        manifest = await resp.json()
                        target_version = str(manifest.get("code_version") or "")
                        target_sha = str(manifest.get("package_sha256") or "")
                except Exception as exc:
                    log.warning("Hub manifest check failed: %s", exc)
                    return False

            if not target_sha:
                return False
            if target_sha == self.package_sha256 and (not target_version or target_version == self.code_version):
                return False

            log.info(
                "Hub has new agent package: version=%s (local=%s), sha=%s",
                target_version,
                self.code_version,
                target_sha[:12],
            )
            self.app.set_updating(True)
            self.releases_dir.mkdir(parents=True, exist_ok=True)
            dl_path = self.releases_dir / ".download.tar.gz"
            try:
                hasher = hashlib.sha256()
                async with session.get(
                    f"{self.hub_url}/api/agent/package.tar.gz",
                    headers=self._headers(),
                    timeout=aiohttp.ClientTimeout(total=120),
                ) as resp:
                    if resp.status != 200:
                        log.error("Package download failed: HTTP %d", resp.status)
                        self.app.set_updating(False)
                        return False
                    with open(dl_path, "wb") as fh:
                        async for chunk in resp.content.iter_chunked(65536):
                            fh.write(chunk)
                            hasher.update(chunk)
                actual_sha = hasher.hexdigest()
                if actual_sha != target_sha:
                    log.error("Package SHA-256 mismatch: expected %s got %s", target_sha[:12], actual_sha[:12])
                    dl_path.unlink(missing_ok=True)
                    self.app.set_updating(False)
                    return False

                safe_ver = "".join(c if (c.isalnum() or c in ".-_") else "_" for c in (target_version or "pkg"))
                release_name = f"{safe_ver}-{actual_sha[:8]}"
                staging = self.releases_dir / f".staging-{release_name}"
                final_dir = self.releases_dir / release_name
                if staging.exists():
                    shutil.rmtree(staging, ignore_errors=True)
                staging.mkdir(parents=True, exist_ok=True)
                _safe_extract_tarball(dl_path, staging)
                dl_path.unlink(missing_ok=True)

                if not (staging / "ha_deck" / "app.py").is_file():
                    raise ValueError("Extracted package missing ha_deck/app.py")
                (staging / ".package_sha256").write_text(actual_sha + "\n", encoding="utf-8")

                # Update pip dependencies only if requirements.txt changed
                cur_req = _read_text(current_package_dir() / "requirements.txt")
                new_req = _read_text(staging / "requirements.txt")
                if new_req and new_req != cur_req:
                    log.info("Agent requirements.txt changed; installing updated dependencies")
                    proc = await asyncio.to_thread(
                        subprocess.run,
                        [sys.executable, "-m", "pip", "install", "--no-input", "-q", "-r", str(staging / "requirements.txt")],
                        capture_output=True,
                        text=True,
                        timeout=300,
                    )
                    if proc.returncode != 0:
                        raise RuntimeError(f"pip install failed: {proc.stderr[-500:]}")

                if final_dir.exists():
                    shutil.rmtree(final_dir, ignore_errors=True)
                os.replace(staging, final_dir)

                # Record previous release for automatic crash rollback in systemd ExecStopPost
                if self.current_link.is_symlink():
                    try:
                        prev_target = str(self.current_link.resolve())
                        self.prev_release_file.write_text(prev_target + "\n", encoding="utf-8")
                    except OSError:
                        pass
                self.pending_update_file.write_text(f"{release_name}\n{int(time.time())}\n", encoding="utf-8")

                # Atomically swap /opt/ha-deck/current symlink
                tmp_link = self.base_dir / ".current.tmp"
                if tmp_link.exists() or tmp_link.is_symlink():
                    tmp_link.unlink()
                os.symlink(final_dir, tmp_link)
                os.replace(tmp_link, self.current_link)

                # Prune old releases (keep current, previous, and newest 3)
                self._prune_old_releases(keep={final_dir.name, Path(_read_text(self.prev_release_file)).name})

                log.info("Activated release %s; restarting service to load new code", release_name)
                self.app.request_stop()
                return True
            except Exception as exc:
                self.last_error = f"update failed: {exc}"
                log.error("Self-update failed (staying on %s): %s", self.code_version, exc)
                dl_path.unlink(missing_ok=True)
                self.app.set_updating(False)
                return False

    def _prune_old_releases(self, keep: set[str]) -> None:
        try:
            dirs = [d for d in self.releases_dir.iterdir() if d.is_dir() and not d.name.startswith(".")]
            dirs.sort(key=lambda d: d.stat().st_mtime, reverse=True)
            for d in dirs[3:]:
                if d.name not in keep:
                    shutil.rmtree(d, ignore_errors=True)
        except OSError:
            pass

    async def _do_checkin(self, session: aiohttp.ClientSession) -> None:
        snap = self.app.status_snapshot()
        payload = {
            "hostname": socket.gethostname(),
            "code_version": self.code_version,
            "package_sha256": self.package_sha256,
            "config_hash": self.app.config_hash,
            "deck_connected": snap.get("deck_connected"),
            "deck_serial": snap.get("deck_serial"),
            "deck_firmware": snap.get("deck_firmware"),
            "ha_connected": snap.get("ha_connected"),
            "ha_live": snap.get("ha_live"),
            "ha_entities": snap.get("ha_entities"),
            "ha_disconnect_reason": snap.get("ha_disconnect_reason"),
            "night_mode": snap.get("night_mode"),
            "applied_brightness": snap.get("applied_brightness"),
        }
        try:
            async with session.post(
                f"{self.hub_url}/api/agent/checkin",
                headers=self._headers(),
                json=payload,
                timeout=aiohttp.ClientTimeout(total=10),
            ) as resp:
                if resp.status != 200:
                    self.last_error = f"checkin HTTP {resp.status}"
                    return
                data = await resp.json()
                self.last_checkin_mono = time.monotonic()
                self.last_error = ""
                remote_cfg_hash = str(data.get("config_hash") or "")
                remote_pkg_sha = str(data.get("package_sha256") or "")
                remote_ver = str(data.get("code_version") or "")
                if remote_cfg_hash and remote_cfg_hash != self.app.config_hash:
                    await self.pull_config(session)
                if remote_pkg_sha and remote_pkg_sha != self.package_sha256:
                    await self.check_and_apply_code_update(session, remote_ver, remote_pkg_sha)
        except Exception as exc:
            self.last_error = f"checkin: {exc}"
            log.debug("Hub check-in error: %s", exc)

    async def _checkin_loop(self, session: aiohttp.ClientSession) -> None:
        await self._do_checkin(session)
        while not self._stop.is_set():
            try:
                await asyncio.wait_for(self._stop.wait(), timeout=self.checkin_interval_s)
                break
            except asyncio.TimeoutError:
                await self._do_checkin(session)

    async def _sse_loop(self, session: aiohttp.ClientSession) -> None:
        backoff = 2.0
        while not self._stop.is_set():
            try:
                timeout = aiohttp.ClientTimeout(total=None, sock_connect=8, sock_read=90)
                async with session.get(
                    f"{self.hub_url}/api/agent/events",
                    headers=self._headers(),
                    timeout=timeout,
                ) as resp:
                    if resp.status != 200:
                        self.hub_connected = False
                        self.last_error = f"events HTTP {resp.status}"
                        log.warning("Hub SSE rejected (HTTP %d); retrying in %.0fs", resp.status, backoff)
                    else:
                        self.hub_connected = True
                        backoff = 2.0
                        log.info("Connected to HA Deck hub SSE: %s", self.hub_url)
                        ev_name = "message"
                        data_lines: list[str] = []
                        async for raw_line in resp.content:
                            if self._stop.is_set():
                                break
                            line = raw_line.decode("utf-8", errors="replace").rstrip("\r\n")
                            if not line:
                                if data_lines:
                                    await self._handle_event(session, ev_name, "\n".join(data_lines))
                                ev_name = "message"
                                data_lines = []
                            elif line.startswith(":"):
                                continue
                            elif line.startswith("event:"):
                                ev_name = line[6:].strip()
                            elif line.startswith("data:"):
                                data_lines.append(line[5:].strip())
            except asyncio.CancelledError:
                break
            except Exception as exc:
                self.hub_connected = False
                self.last_error = f"sse: {exc}"
                log.debug("Hub SSE disconnected (%s); retrying in %.0fs", exc, backoff)

            self.hub_connected = False
            try:
                await asyncio.wait_for(self._stop.wait(), timeout=backoff)
                break
            except asyncio.TimeoutError:
                pass
            backoff = min(backoff * 1.5, 20.0)

    async def _handle_event(self, session: aiohttp.ClientSession, event_name: str, data_str: str) -> None:
        try:
            payload = json.loads(data_str) if data_str else {}
        except ValueError:
            payload = {}
        if event_name == "config_updated":
            log.info("Hub pushed config_updated (hash=%s)", str(payload.get("config_hash") or "")[:12])
            await self.pull_config(session, force=True)
            await self._do_checkin(session)
        elif event_name == "code_updated":
            log.info("Hub pushed code_updated (version=%s)", payload.get("code_version"))
            await self.check_and_apply_code_update(
                session,
                str(payload.get("code_version") or ""),
                str(payload.get("package_sha256") or ""),
            )
        elif event_name == "restart":
            log.info("Hub requested agent restart")
            self.app.show_toast("Restarting…", seconds=2.0)
            await asyncio.sleep(0.3)
            self.app.request_stop()

    async def run(self) -> None:
        async with aiohttp.ClientSession() as session:
            # Immediate config sync on startup so we always boot on the hub's source-of-truth YAML
            await self.pull_config(session)
            tasks = [
                asyncio.create_task(self._sse_loop(session), name="hub_sse"),
                asyncio.create_task(self._checkin_loop(session), name="hub_checkin"),
            ]
            try:
                await self._stop.wait()
            finally:
                for t in tasks:
                    t.cancel()
                await asyncio.gather(*tasks, return_exceptions=True)
