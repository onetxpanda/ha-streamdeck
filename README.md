# HA Deck

Home Assistant App (add-on) and self-updating agent for **Elgato Stream Deck Neo** controllers.

## Architecture

- **HA Deck App (Home Assistant):**
  - Stores each deck's YAML configuration in `/data/decks/<deck>.yaml` (backed up automatically by Home Assistant) with 30-revision rollback history.
  - Provides an **Ingress Web UI** with a live pixel-exact Stream Deck Neo preview (rendered against live Home Assistant states), a visual key/infobar/settings editor, a raw YAML editor, and a Devices & Updates panel.
  - Serves a SHA-256-verified agent package tarball (`/api/agent/package.tar.gz`) and SSE push stream on port `8766`.
- **Stream Deck Agent (Linux / Raspberry Pi):**
  - Connects **directly to Home Assistant** over WebSocket using its own `HA_TOKEN` (so updating or restarting the HA Deck App never interrupts live Home Assistant state updates, and any disconnect paints `N O / C O N N`).
  - Subscribes to the HA Deck App over SSE for instant config hot-reloads on save, and downloads, verifies, unpacks, and swaps versioned code tarballs while `systemd` handles service restarts, `EnvironmentFile` secret loading, watchdog supervision, and automatic crash rollback via `ExecStopPost`.

## Installing the App Repository

Add `https://github.com/onetxpanda/ha-streamdeck` as a custom App repository in Home Assistant (**Settings → Apps → App Store → Repositories**), install **HA Deck**, and open its Ingress UI to pair a device with the 1-line installer.
