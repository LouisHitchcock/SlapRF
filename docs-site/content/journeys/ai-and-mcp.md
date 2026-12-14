---
title: AI Assistant, MCP Server & Agent Skill
linkTitle: AI, MCP & Agent Skill
weight: 7
---

SlapRF Portable exposes its full timing engine, bracket editor, hardware links, and live browser UI over the **Model Context Protocol (MCP)**. You can talk to SlapRF directly inside the app or drive it externally from **Antigravity**, **Claude Code**, **Claude Desktop**, or any MCP client.

## 1. In-App AI Assistant & Headset Audio

When you run `slaprf` on a desktop machine where `agy` (Antigravity) or `claude` (Claude Code) is installed and signed in, SlapRF displays the **SlapRF AI** dock below the sidebar theme switcher (`Ctrl+K`).

1. Click **SlapRF AI** (or press `Ctrl+K`) to open the draggable overlay.
2. Click the microphone icon to speak a command, or type a request such as `Create a 6-pilot Double Elimination race with Chase the Ace finals`.
3. If two or more audio outputs are connected, select your headset from the **Output** dropdown in the AI overlay header (or under **Settings > AI & MCP**).

AI spoken replies play on their own audio channel (`setSinkId`) so private conversations with the assistant go to your headset while the **Race Announcer** continues calling lap times and heat horns on the main flight-line speakers.

## 2. Install the Standalone SlapRF Skill (`SKILL.md`)

If you prefer to work inside Antigravity, Claude Code, or Claude Desktop instead of the in-app overlay, install the official `slaprf` skill. The skill teaches your agent how to check if `slaprf` is running, start the server if needed, connect over MCP, and operate pilots, timers, brackets, and UI tabs.

### Install with the `slaprf` CLI

Run one command to install `SKILL.md` into both `~/.gemini/antigravity/skills/slaprf/SKILL.md` and `~/.claude/skills/slaprf/SKILL.md`:

```bash
slaprf skill install
```

| Flag | Purpose |
| :--- | :--- |
| `slaprf skill install -target antigravity` | Install only into `~/.gemini/antigravity/skills/slaprf/SKILL.md` |
| `slaprf skill install -target claude` | Install only into `~/.claude/skills/slaprf/SKILL.md` |
| `slaprf skill install -dir ./my-project/.agents/skills/slaprf` | Write `SKILL.md` into a custom directory |
| `slaprf skill print` | Print `SKILL.md` to `stdout` |

### Download `SKILL.md` Directly

You can also download [SKILL.md](../../skills/slaprf/SKILL.md) directly from this documentation site or from **Settings > AI & MCP** (`GET /v1/specs/SKILL.md`) and upload it to a **Claude Desktop** Project.

## 3. Connect External MCP Clients

SlapRF Portable supports two MCP transports simultaneously:

| Transport | Endpoint or Command | Behavior |
| :--- | :--- | :--- |
| **Streamable HTTP** | `http://127.0.0.1:8090/mcp` | Connects directly to the running `slaprf` server over HTTP POST and SSE. |
| **Local `stdio`** | `slaprf mcp` | Bridges `stdio` JSON-RPC to the live `http://127.0.0.1:8090/mcp` server when running, or opens `slaprf.db` directly when headless. |

### Antigravity

```bash
agy mcp add slaprf http://127.0.0.1:8090/mcp
```

### Claude Code

```bash
claude mcp add --transport http slaprf http://127.0.0.1:8090/mcp
```

### Claude Desktop (`claude_desktop_config.json`)

```json
{
  "mcpServers": {
    "slaprf": {
      "command": "slaprf",
      "args": ["mcp"]
    }
  }
}
```

If HTTP Basic Authentication is enabled in **Settings > Authentication**, pass `-auth user:pass` (or set `SLAPRF_MCP_AUTH=user:pass`) to `slaprf mcp`.
