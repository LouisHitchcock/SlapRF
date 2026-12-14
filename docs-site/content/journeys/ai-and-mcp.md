---
title: AI Assistant & MCP Server
linkTitle: AI Assistant & MCP
weight: 7
---

Desktop builds of the SlapRF App (Windows, macOS, and Linux) include a built-in voice and chat **AI Assistant** and a local **Model Context Protocol (MCP)** server with 42 tools. Control pilots, channels, practice sessions, race brackets, heats, hardware links, and UI screens by voice inside SlapRF or from **Antigravity**, **Claude Code**, **Claude Desktop**, and **OpenAI Codex**.

> [!NOTE]
> **AI Assistant** and **MCP server** run on desktop SlapRF builds (`Windows`, `macOS`, and `Linux`). Browser-only Demo Mode (`https://slaprf.app`) and mobile builds (`Android`, `iOS`, and `iPadOS`) hide both features.

## Free Tiers & Supported Apps

You do not need a paid AI subscription to control SlapRF with natural language. Several options include a free tier that works immediately after you sign in:

| Provider / App | Free Tier | In-App AI Assistant | External MCP Client | Pricing Notes |
| :--- | :---: | :---: | :---: | :--- |
| **Gemini (`Antigravity`)** | {{< yes >}} | {{< yes >}} | {{< yes >}} | Free tier included with a Google account in Antigravity. |
| **OpenAI Codex (`ChatGPT` / `Codex`)** | {{< yes >}} | {{< yes >}} | {{< yes >}} | Free tier included with an OpenAI account. |
| **Claude Desktop** | {{< yes >}} | {{< no >}} | {{< yes >}} | Free Claude plan works via **Settings -> MCP server -> Claude Desktop**. |
| **Claude Code (`claude` CLI)** | {{< no >}} | {{< yes >}} | {{< yes >}} | Requires a paid Claude subscription (Pro / Max) or API billing. |

> [!TIP]
> To use the **In-App AI Assistant** (`Ctrl+K`) at zero cost, install **Antigravity** (Gemini) or **Codex**. If you use a free **Claude** account, connect **Claude Desktop** under **Settings -> MCP server** instead of Claude Code.

## 1. In-App AI Assistant

SlapRF connects to local AI backends installed on your desktop, including CLIs bundled inside desktop applications:

| Backend | Local App or CLI | Free Tier | Models & Controls |
| :--- | :--- | :---: | :--- |
| **Gemini** | **Antigravity** (`agy`) | {{< yes >}} | `Gemini 4 Hydrogen`, `Gemini 4 Carbon`, `Gemini 4 Neon`, and `Orchestrator` (`Low` to `Extra High` reasoning effort). |
| **Codex** | **ChatGPT Desktop** or **Codex Desktop** (`codex`) | {{< yes >}} | Local OpenAI models from your Codex profile (`Low` to `Max` reasoning effort). |
| **Claude** | **Claude Code** (`claude`, standalone or bundled in Claude Desktop) | {{< no >}} | `Sonnet`, `Opus`, `Haiku`, and `Fable` (`Low` to `Max` reasoning effort, plus an overload fallback model). Paid Claude plan required. |

### Voice Circle & Chat Window

When at least one detected provider is signed in, SlapRF displays a circular microphone button below the sidebar **Theme** switcher. Drag the circle anywhere on screen to reposition it.

- **Speak a command (`Ctrl+K` or `Cmd+K`)**: Click the microphone once to start listening. The circle displays a red recording waveform with a live transcript strip directly underneath. Stop speaking or click again to send your request.
- **Stop an active reply**: While the assistant is thinking (spinning indicator) or speaking back (blue waveform), click the circle once (or press `Ctrl+K`) to cancel and return to idle. Click again when you are ready to ask a new question.
- **Open the Chat Window (`Ctrl+Shift+K` or `Cmd+Shift+K`)**: Click the chat icon on the edge of the circle to open the full draggable chat window. In the chat window, clicking the microphone dictates into the text box without sending until you click **Send**. Clicking **Send** while recording stops transcription and sends immediately.

### Configure `Settings -> AI Assistant`

Open **Settings -> AI Assistant** (`#/setup/ai-assistant`) to configure accounts, models, and audio routing:

- **Active AI backend**: If two or more providers are installed on your machine, select **Gemini**, **Claude**, or **Codex**. SlapRF shows only the configuration card for the selected provider. If you select a provider that is not signed in, the floating microphone shows a strikethrough icon; click it to return to **Settings -> AI Assistant** and sign in.
- **Speak replies aloud & AI audio output (Headset)**: Route spoken AI replies to your headset (`setSinkId`). AI replies play on an isolated audio channel so conversations with the assistant never interrupt or mix into the **Race Announcer** or start horns on the flight-line speakers.
- **Sign in & Sign out**: Click **Sign in with Gemini**, **Sign in with Claude**, or **Sign in with Codex** to authenticate in your browser, or click **Sign out** to disconnect that provider.
- **Model & Reasoning effort**: Select `Low` effort for fast live voice commands during practice and heats, or raise effort when planning multi-stage tournament brackets.

## 2. Local MCP Server (`Settings -> MCP server`)

Open **Settings -> MCP server** (`#/setup/mcp`) to manage external MCP access to your running SlapRF instance:

1. Use the **Local MCP server** switch to start or stop `http://127.0.0.1:8090/mcp`, or click **Copy URL** to copy the endpoint.
2. Under **Detected apps**, click **Connect** or **Disconnect** next to any installed desktop client:

| Desktop App | Free Tier | Transport | What `Connect` Configures |
| :--- | :---: | :--- | :--- |
| **Antigravity** | {{< yes >}} | `HTTP · /mcp` | Registers `slaprf` in `~/.gemini/config/mcp_config.json` with 27 core timing and UI tools marked eager. |
| **OpenAI Codex** | {{< yes >}} | `HTTP · /mcp` | Registers `slaprf` in `~/.codex/config.toml` over Streamable HTTP. |
| **Claude Desktop** | {{< yes >}} | `stdio · slaprf mcp` | Registers `slaprf mcp` in `claude_desktop_config.json`. Restart Claude Desktop once after connecting, then open **Claude Desktop -> Settings -> Connectors -> slaprf** and set tool permissions to **Always allow**. |
| **Claude Code** | {{< no >}} | `HTTP · /mcp` | Registers `slaprf` in `~/.claude.json` over Streamable HTTP (paid Claude plan required). |

### MCP Transports & Manual CLI Setup

SlapRF supports two MCP transports at the same time:

| Transport | Endpoint or Command | Behavior |
| :--- | :--- | :--- |
| **Streamable HTTP** | `http://127.0.0.1:8090/mcp` | Connects directly to the running `slaprf` server over HTTP POST and SSE, including live browser UI navigation (`ui_control`). |
| **Local `stdio`** | `slaprf mcp` | Bridges `stdio` JSON-RPC to the live `http://127.0.0.1:8090/mcp` server when running, or opens `slaprf.db` directly when headless (`-standalone`). |

If you configure an MCP client from a terminal or connect over a LAN (`slaprf -lan`), you can also register SlapRF manually:

```bash
# Antigravity
agy mcp add slaprf http://127.0.0.1:8090/mcp

# Claude Code
claude mcp add --transport http slaprf http://127.0.0.1:8090/mcp

# OpenAI Codex
codex mcp add slaprf --url http://127.0.0.1:8090/mcp
```

For **Claude Desktop** (`claude_desktop_config.json`):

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

If HTTP Basic Authentication is enabled in **Settings -> Authentication**, pass `-auth user:pass` (or set `SLAPRF_MCP_AUTH=user:pass`) to `slaprf mcp`, or pass an `Authorization` header when registering the HTTP `/mcp` URL.

## 3. Standalone SlapRF Agent Skill (`SKILL.md`)

If you drive SlapRF directly from Antigravity, Claude Code, Claude Desktop, or Codex without using the in-app assistant, install the standalone `slaprf` agent skill. The skill documents how to check if `slaprf` is running, start the server, call MCP tools, inspect OpenAPI and AsyncAPI schemas, and edit multi-stage race brackets.

### Install with the `slaprf` CLI

Run one command to install `SKILL.md` into `~/.gemini/antigravity/skills/slaprf/SKILL.md`, `~/.claude/skills/slaprf/SKILL.md`, and `~/.codex/skills/slaprf/SKILL.md`:

```bash
slaprf skill install
```

| Command | Purpose |
| :--- | :--- |
| `slaprf skill install -target antigravity` | Install only into `~/.gemini/antigravity/skills/slaprf/SKILL.md`. |
| `slaprf skill install -target claude` | Install only into `~/.claude/skills/slaprf/SKILL.md`. |
| `slaprf skill install -target codex` | Install only into `~/.codex/skills/slaprf/SKILL.md`. |
| `slaprf skill install -dir <path>` | Write `SKILL.md` into a custom folder (for example `./.agents/skills/slaprf`). |
| `slaprf skill print` | Print `SKILL.md` to `stdout`. |

### Download `SKILL.md` Directly

Download [SKILL.md](../../skills/slaprf/SKILL.md) from this documentation site or fetch `GET /v1/specs/SKILL.md` from a running SlapRF server to upload it to a **Claude Desktop** Project.
