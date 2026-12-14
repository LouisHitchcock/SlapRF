---
name: slaprf
description: >-
  Connect to, start, and control the SlapRF FPV Drone Gate Timer and Race Control application
  over Model Context Protocol (MCP) or HTTP REST. Use whenever the user asks to inspect or
  manage FPV pilots, VTX channels, track gates, ESP32-C5 or third-party timers, practice
  sessions, tournament race brackets, live heats, Race Announcer callouts, or SlapRF UI tabs.
---

# Controlling SlapRF (FPV Gate Timer & Race Control)

Use this skill to discover, launch, connect to, and operate a local or LAN **SlapRF Portable** server (`slaprf`) so every change reflects live in the user's open SlapRF browser window.

## 1. Check Connection & Start SlapRF If Needed

Before calling domain tools, verify how your agent is connected to SlapRF:

1. **If `slaprf` MCP tools are already loaded in your tool list** (for example `system_get_overview`, `race_manage_session`, `practice_manage_session`, `ui_control`):
   - Call `system_get_overview` first to inspect active timing mode (`slaprf`, `slaprf_ble`, `slaprf_net`, `rotorhazard`, `laprf`, `fpvgate`), `simulatorRunning`, active practice or race session, and connected timers.
2. **If `slaprf` MCP tools are NOT loaded yet, probe for a running SlapRF server**:
   ```bash
   curl -fsS http://127.0.0.1:8090/v1/capabilities
   ```
   - If the command succeeds (`"portable": true`), SlapRF is already running on `http://127.0.0.1:8090` and exposes Streamable HTTP MCP at `http://127.0.0.1:8090/mcp`.
3. **If no SlapRF server is running on `:8090`, start `slaprf`**:
   - Locate the `slaprf` binary on `PATH` (`which slaprf` on macOS/Linux or `where.exe slaprf` on Windows; common paths include `~/.local/bin/slaprf`, `/usr/local/bin/slaprf`, or `~/Downloads/slaprf-*`).
   - Start the live server in the background so the browser UI and MCP share the same engine:
     ```bash
     nohup slaprf >/dev/null 2>&1 &
     ```
     Pass `-no-browser` if the user asked to run headless, or `-lan` to accept LAN browser clients on `0.0.0.0:8090`.
   - Wait up to 3 seconds until `curl -fsS http://127.0.0.1:8090/v1/capabilities` returns HTTP 200.

## 2. Register the SlapRF MCP Server in Your Agent Client

Choose Streamable HTTP (`/mcp`) or `slaprf mcp` (`stdio`). When `slaprf` is running on `:8090`, `slaprf mcp` automatically bridges `stdio` JSON-RPC directly to `http://127.0.0.1:8090/mcp` so open browser tabs update in real time (`~12 ms`).

| Client | Registration Command or Config |
| :--- | :--- |
| **Antigravity (`agy`)** | `agy mcp add slaprf http://127.0.0.1:8090/mcp` |
| **Claude Code (`claude`)** | `claude mcp add --transport http slaprf http://127.0.0.1:8090/mcp` (or `claude mcp add slaprf -- slaprf mcp`) |
| **Claude Desktop (`claude_desktop_config.json`)** | Add `"slaprf": { "command": "slaprf", "args": ["mcp"] }` under `"mcpServers"` |
| **Password-Protected Server** | Pass `-H "Authorization: Basic <base64>"` for HTTP, or `slaprf mcp -auth user:pass` (or `SLAPRF_MCP_AUTH=user:pass`) for `stdio` |

> **Fallback when MCP registration requires a client restart**: If you cannot dynamically reload MCP tools mid-turn, you can call any `/v1/*` REST endpoint directly against `http://127.0.0.1:8090` after reading `GET http://127.0.0.1:8090/v1/specs/openapi.yaml`. Every REST mutation broadcasts `state_sync` over `/v1/ws/stream` to update the open SlapRF UI immediately.

## 3. Core Operational Workflows

### A. Pilots & VTX Channels
- Call `pilots_list` before creating or editing pilot slots so you preserve existing callsigns.
- Call `pilots_upsert` with `slotIndex` (`1..64`), `callsign`, `phonetic`, and `channelCode` (such as `R1`..`R8`, `F1`..`F8`, `E1`..`E8`, `B1`..`B8`, `A1`..`A8`, `L1`..`L8`, or DJI/HDZero/Walksnail codes) or `frequencyMhz`.

### B. Track Gates, Timing Rules & Simulated vs. Physical Timers
- **Check mode first**: Read `simulatorRunning` and `timingHardwareMode` from `system_get_overview`.
- **In Simulation Mode (`simulatorRunning: true`)**:
  1. Ensure flashed simulated boards exist via `sim_hardware_manage(target="slaprf_board", action="add", role="hub", label="H1")` and `role="timer", label="T1"`..`"T6"`.
  2. Connect simulated Hub `H1` via `sim_hardware_manage(target="hub_usb", action="set", connected=true)`. Never call physical `slaprf_hardware_manage` USB/TCP ports while in Simulation Mode.
  3. Assign timers to track gates with `track_manage_gates` and set `minLapTimeSec`, `startMode`, or detector mode (`dsp` vs `ml`) with `track_configure_rules`.
- **In Physical Hardware Mode (`simulatorRunning: false`)**:
  - For SlapRF USB, Bluetooth (`ble:<FINGERPRINT>`), or ESP32-P4 PoE Bridge (`host:5480`), use `slaprf_hardware_manage`.
  - For RotorHazard, ImmersionRC LapRF 8-Way, or FPVGate timers, use `external_hardware_manage`.
  - To flash or inspect an ESP32-C5 timer over USB, ensure a SlapRF browser tab is open and call `firmware_manage` (`confirm: true` for flash/erase).

### C. Practice Sessions & Lap Curation
1. List or create a session with `practice_list_sessions` and `practice_manage_session(action="create", name=...)`.
2. Enable active pilots in the session with `practice_manage_pilots(action="add", sessionId=..., slotIndex=...)`.
3. Start, pause, resume, or stop timing with `practice_control_session(action="start"|"pause"|"resume"|"stop", sessionId=...)`.
4. Query pilot statistics, fastest lap, consistency, and individual lap times with `pilot_analytics(scope="practice", sessionId=...)`, and delete or invalidate specific laps with `practice_manage_laps(action="delete_lap"|"set_invalidated", sessionId=..., lapId=...)`.

### D. Tournament Races, RESTful Bracket Editing & Lap Analytics
1. **Create & Check In Roster**:
   - Create a race via `race_manage_session(action="create", name=...)`.
   - Check `race_manage_roster` and set `checkedIn: true` on the exact pilots competing in this race (and `checkedIn: false` on inactive directory pilots).
2. **Generate Stages & Heats**:
   - Call `race_manage_session(action="configure", format="double_elimination"|"single_elimination"|"qualifying"|"open_qualifier"|"zippyq"|"finals_cta", finalsFormat="cta"|..., pilotsPerHeat=4, targetLaps=3, ...)` or `action="apply_template"`.
3. **Edit Stages, Rounds, Connections, Queue, Heats & Fixed-Slot Seats**:
   - **Stages**: `race_manage_stages` (`list`, `create`, `update`, `delete`, `activate`, `pause`, `resume`, `complete`, `advance`, `list_connections`, `upsert_connection`, `seed_connection`, `get_queue`, `enqueue_pilot`, `dequeue_pilot`).
   - **Rounds**: `race_manage_rounds` (`list`, `create`, `update`, `delete`, `duplicate`, `reshuffle`, `list_connections`, `upsert_connection`, `seed_connection`).
   - **Heats & Seats**: `race_manage_heats` (`list`, `add_heat`, `update_heat`, `delete_heat`, `get_seat`, `update_seat`, `clear_seat`, `unlock_seat`, `swap_seats`, `auto_assign_seats`).
4. **Run Live Heats & Curate Laps**:
   - Select, start, pause, stop, confirm, or reset heats with `race_control_heat`.
   - Query race-wide or heat-level fastest laps, consecutive windows, and pilot lap lists with `pilot_analytics(scope="race", sessionId=..., heatId=...)` (or `race_marshal_pilot(action="list_laps", heatId=...)`).
   - Delete or invalidate an individual race lap via `race_marshal_pilot(action="delete_lap"|"set_lap_invalidated", heatId=..., slotIndex=..., crossingId=...)` (or `lapNumber`), marshal placements/DNS/DNF with `race_marshal_pilot(action="marshal", ...)`, and inspect standings with `race_get_standings`.

## 4. Inspect Current UI Screen & Navigate Every View, Subtab & Subsection (`ui_control`)

- Call `ui_control(action="get_state")` (or check `uiScreen` in `system_get_overview`) to see which page, subtab, session, race, stage, heat, or pilot the user currently has open in their browser tab.
- Use `ui_control(action="navigate", view=..., tab=..., section=...)` to show the user any screen, workspace subtab, or scrollable subsection live:

| `view` | Supported `tab` Values | Supported `section` Values (Scrolls Into View) |
| :--- | :--- | :--- |
| `races` | `directory`, `setup`, `track`, `pilots`, `queue`, `run`, `schedule`, `standings`, `review`, `signals`, `analytics`, `multigp` | On `track`: `track`, `crossing-detector`, `timing-rules`. On `analytics`: `overview`, `lap-comparison`, `section-splits`, `recommendations`. |
| `practice` | `directory`, `track`, `pilots`, `run`, `laps`, `review`, `trends`, `signals`, `analytics`, `ai` | On `track`: `track`, `crossing-detector`, `timing-rules`. On `analytics`: `overview`, `lap-comparison`, `section-splits`, `recommendations`. |
| `settings` | (optional) | `datasource`, `ai-assistant`, `mcp`, `multigp`, `announcer`, `gatecam`, `laprf-emulator`, `authentication`, `persistence`, `diagnostics` |
| `network` | (optional) | `connection`, `topology`, `timer` |
| `debug` | (optional) | `connection`, `self-test`, `status-health`, `monitored-channels`, `signal-noise`, `spectrum-scan`, `serial-console`, `live-log` |
| `gatecam` | `live`, `passes`, `review`, `stats`, `settings` | Any visible settings card heading |
| `sim` | (optional) | `course`, `pilots`, `boards`, `multigp` |
| `flasher` | (optional) | `reader`, `writer`, `eraser` |
| `poe` | (optional) | `status`, `network`, `serial`, `maintenance` |
| `laprf-emulator` | (optional) | `status`, `connection` |
| `pilot` | (optional, pass `slotIndex`) | `overview`, `lap-comparison`, `section-splits`, `recommendations` |
| `pilots`, `tutorials`, `about` | (optional, pass `videoId` for `tutorials`) | On `about`: `version`, `author`, `youtube`, `github`, `donations`, `licenses` |

- When opening or configuring **Race Setup**, always default to **Visual Nodes** (`setupView="graph"`, chosen automatically unless the user explicitly asks for Table format). To focus, pan, and zoom onto a specific node in Race Setup (or horizontally scroll to that column in Table mode), call `ui_control(action="focus_node", focusNode="semifinals"|"finals"|"pilot roster"|"winners round 1"|"all", setupView="graph"|"table", zoom=...)`.
- **Fine-Grained Live Panel & Widget Controls (`inspect`, `click`, `toggle`, `set_checked`, `open_dropdown`, `select_option`, `set_value`, `scroll_to`)**:
  - Call `ui_control(action="inspect", query=...)` to snapshot every visible button, checkbox, switch, dropdown (with full option lists), input, lap table row, topology node, and active modal on the user's open screen with `ref` IDs (`e1`, `e2`, ...).
  - Operate any UI control directly by `ref` or `target` label:
    - **Signals**: `ui_control(action="click", target="All")` to select all pilots, or `ui_control(action="set_checked", target="Toggle OneEye trace", checked=false)` to toggle individual pilot traces.
    - **Network**: `ui_control(action="click", target="H1")` (or `"T1".."T6"`) to select the Hub or any Spoke timer in Topology and open its detail panel.
    - **Laps & Review / RSSI Editor**: `ui_control(action="scroll_to", target="Lap 5")` to scroll to a lap row, `ui_control(action="click", target="RSSI (Lap 5)")` to open its RSSI crossing editor modal, `ui_control(action="click", target="Add Break")` or `ui_control(action="click", target="Auto-Label")` inside the modal, `ui_control(action="click", target="Scratch Lap 5")` to cross out/invalidate a lap, or `ui_control(action="click", target="Clear Laps")` (and then confirm in the modal reported by `activeModal`).
    - **Dropdowns**: `ui_control(action="open_dropdown", target="...")` to open a dropdown menu visually on screen, and `ui_control(action="select_option", target="...", option="...")` to pick an option.
- To announce flight-line messages over the PA speakers, call `ui_control(action="speak", text="Heat 1 pilots to the flight line")`, and wait briefly for the announcement to play before starting the heat horn.
- To mute, unmute, or change Race Announcer settings, call `ui_control(action="configure_announcer", announcer={...})`.

## 5. Full API & Stream Schema Discovery

SlapRF embeds its complete OpenAPI 3.1.0 and AsyncAPI 3.0.0 specifications inside the binary:
- Call `slaprf_api_search(query="...", includeSchema=true)` (or `spec="asyncapi"` for WebSocket messages) to inspect exact YAML request/response schemas before calling `slaprf_api_call(method=..., path="/v1/...", body=...)`.
- To wait for live lap crossings, heat completions, or hardware events without polling loops, call `events_wait` or `telemetry_sample_rf`.
