import { resetRouterStateForTest, Router } from "../core/router";
import { getAppTheme, setAppTheme } from "../core/theme";
import { Announcer } from "../services/announcer";
import { ApiClient } from "../services/api_client";
import {
  applyRemoteUICommand,
  executeRemoteUIRPC,
  registerActiveFlasherView,
} from "../services/ui_remote_control";
import {
  ModelContextLike,
  WebMCPBridge,
  webMCPStatusSnapshot,
  WebMCPToolDefinition,
} from "../services/webmcp_bridge";
import { AppStore } from "../state/store";
import { McpSettingsCard } from "../widgets/McpSettingsCard";
import { describe, expect, it, makeMockApiClient, mountHtml } from "./harness";

describe("WebMCPBridge, UI remote control, and Settings AI & MCP card", () => {
  it("registers the full SlapRF MCP tool catalog on document.modelContext and executes tools end-to-end", async () => {
    const registered = new Map<string, WebMCPToolDefinition>();
    const docAny = document as unknown as { modelContext?: ModelContextLike };
    const prevDocCtx = docAny.modelContext;
    let syncCalls = 0;

    // Mock WASM `/mcp` JSON-RPC responder if running in pure JS unit harness without loaded WASM
    const winAny = window as unknown as {
      slaprfWasm?: {
        request: (
          method: string,
          url: string,
          body: string,
          headers: Record<string, string>
        ) => { status: number; headers: Record<string, string>; body: string };
      };
    };
    const prevWasm = winAny.slaprfWasm;
    let lastCalledTool = "";
    let lastCalledArgs: Record<string, unknown> = {};

    if (!winAny.slaprfWasm) {
      winAny.slaprfWasm = {
        request: (_method: string, url: string, body: string) => {
          if (url === "/mcp") {
            const rpc = JSON.parse(body) as {
              id: number;
              method: string;
              params?: { name?: string; arguments?: Record<string, unknown> };
            };
            if (rpc.method === "initialize") {
              return {
                status: 200,
                headers: { "mcp-session-id": "test-sess-1" },
                body: JSON.stringify({
                  jsonrpc: "2.0",
                  id: rpc.id,
                  result: { protocolVersion: "2025-06-18", capabilities: { tools: {} } },
                }),
              };
            }
            if (rpc.method === "tools/list") {
              return {
                status: 200,
                headers: { "mcp-session-id": "test-sess-1" },
                body: JSON.stringify({
                  jsonrpc: "2.0",
                  id: rpc.id,
                  result: {
                    tools: [
                      {
                        name: "pilots_upsert",
                        description: "Create or update pilot",
                        inputSchema: { type: "object" },
                        annotations: { readOnlyHint: false },
                      },
                      {
                        name: "system_get_overview",
                        description: "Get system overview",
                        inputSchema: { type: "object" },
                        annotations: { readOnlyHint: true },
                      },
                      {
                        name: "ui_control",
                        description: "Control UI and announcer",
                        inputSchema: { type: "object" },
                        annotations: { readOnlyHint: false },
                      },
                    ],
                  },
                }),
              };
            }
            if (rpc.method === "tools/call") {
              lastCalledTool = rpc.params?.name || "";
              lastCalledArgs = rpc.params?.arguments ?? {};
              return {
                status: 200,
                headers: { "mcp-session-id": "test-sess-1" },
                body: JSON.stringify({
                  jsonrpc: "2.0",
                  id: rpc.id,
                  result: {
                    content: [{ type: "text", text: JSON.stringify({ ok: true, tool: lastCalledTool }) }],
                    structuredContent: { ok: true, tool: lastCalledTool },
                  },
                }),
              };
            }
          }
          return { status: 404, headers: {}, body: "{}" };
        },
      };
    }

    try {
      docAny.modelContext = {
        registerTool: (tool) => {
          registered.set(tool.name, tool);
        },
        unregisterTool: (name) => {
          registered.delete(name);
        },
      };

      const store = new AppStore();
      const api = makeMockApiClient(store) as unknown as ApiClient & {
        syncAfterDirectWasmCall: () => Promise<void>;
      };
      api.syncAfterDirectWasmCall = async () => {
        syncCalls++;
      };

      const bridge = new WebMCPBridge(api);
      const stop = bridge.start();
      const snap = await bridge.refreshRegistration();

      expect(snap.available).toBe(true);
      expect(snap.scope).toBe("document");
      expect(snap.registeredCount >= 3).toBe(true);
      expect(registered.has("pilots_upsert")).toBe(true);
      expect(registered.has("system_get_overview")).toBe(true);
      expect(registered.has("ui_control")).toBe(true);

      // Invoke a read-only tool -> should not trigger mutating sync
      const roTool = registered.get("system_get_overview")!;
      await roTool.execute({});
      expect(syncCalls).toBe(0);

      // Invoke a mutating tool -> should trigger syncAfterDirectWasmCall
      const mutTool = registered.get("pilots_upsert")!;
      await mutTool.execute({ slotIndex: 1, callsign: "OneEye", channelCode: "R1" });
      expect(syncCalls).toBe(1);
      if (!prevWasm) {
        expect(lastCalledTool).toBe("pilots_upsert");
        expect(lastCalledArgs.callsign).toBe("OneEye");
      }
      expect(webMCPStatusSnapshot().lastToolCall?.name).toBe("pilots_upsert");
      expect(webMCPStatusSnapshot().lastToolCall?.ok).toBe(true);

      stop();
      expect(registered.size).toBe(0);
    } finally {
      if (prevDocCtx === undefined) {
        delete docAny.modelContext;
      } else {
        docAny.modelContext = prevDocCtx;
      }
      if (!prevWasm) {
        delete winAny.slaprfWasm;
      } else {
        winAny.slaprfWasm = prevWasm;
      }
    }
  });

  it("applies remote UI commands for route navigation, announcer settings, speech, and theme", () => {
    const prevHash = location.hash;
    const prevTheme = getAppTheme();
    try {
      resetRouterStateForTest();
      const router = new Router();
      const store = new AppStore();
      const announcer = new Announcer(store);
      let spoken = "";
      announcer.speakImmediate = (phrase: string) => {
        spoken = phrase;
      };

      applyRemoteUICommand(
        { action: "navigate", view: "settings", section: "ai-mcp" },
        { store, announcer }
      );
      expect(router.route).toBe("setup");
      expect(location.hash).toBe("#/setup/ai-mcp");

      applyRemoteUICommand(
        { action: "navigate", view: "races", sessionId: "friday-whoops", tab: "heats" },
        { store, announcer }
      );
      expect(router.route).toBe("races");
      expect(location.hash).toBe("#/races/friday-whoops/control");

      // Conditional screen-follow (`onlyIfNotIn`) stays put when already watching Races
      applyRemoteUICommand(
        { action: "navigate", view: "pilots", onlyIfNotIn: ["pilots", "practice", "races"] },
        { store, announcer }
      );
      expect(router.route).toBe("races");
      expect(location.hash).toBe("#/races/friday-whoops/control");

      applyRemoteUICommand(
        {
          action: "configure_announcer",
          announcer: { enabled: true, qualifierLapCallouts: true, raceLapCallouts: true, volume: 0.75 },
        },
        { store, announcer }
      );
      expect(announcer.settings.enabled).toBe(true);
      expect(announcer.settings.raceLapCallouts).toBe(true);
      expect(announcer.settings.volume).toBe(0.75);

      applyRemoteUICommand(
        { action: "speak", text: "Pilots arm your quads for Heat 1" },
        { store, announcer }
      );
      expect(spoken).toBe("Pilots arm your quads for Heat 1");

      applyRemoteUICommand({ action: "set_theme", theme: "light" }, { store, announcer });
      expect(getAppTheme()).toBe("light");
      applyRemoteUICommand({ action: "set_theme", theme: "dark" }, { store, announcer });
      expect(getAppTheme()).toBe("dark");

      router.destroyWindowListeners();
    } finally {
      setAppTheme(prevTheme);
      location.hash = prevHash;
    }
  });

  it("renders McpSettingsCard with live status badges and switches Chrome, Claude, Gemini CLI, and ChatGPT tabs", () => {
    const wrap = mountHtml(`<div></div>`);
    const card = new McpSettingsCard(wrap);
    expect(wrap.querySelector('[data-testid="mcp-settings-card"]') !== null).toBe(true);
    expect(wrap.textContent?.includes("chrome://flags/#enable-webmcp-testing")).toBe(true);

    const claudeTab = wrap.querySelector<HTMLButtonElement>('button[data-mcp-tab="claude"]');
    expect(claudeTab !== null).toBe(true);
    claudeTab!.click();
    expect(wrap.textContent?.includes("claude mcp add --transport http slaprf")).toBe(true);

    const geminiTab = wrap.querySelector<HTMLButtonElement>('button[data-mcp-tab="gemini"]');
    geminiTab!.click();
    expect(wrap.textContent?.includes("~/.gemini/settings.json")).toBe(true);
    expect(wrap.textContent?.includes("httpUrl")).toBe(true);

    const chatgptTab = wrap.querySelector<HTMLButtonElement>('button[data-mcp-tab="chatgpt"]');
    chatgptTab!.click();
    expect(wrap.textContent?.includes("slaprf mcp")).toBe(true);

    card.destroy();
  });

  it("navigates to #/flasher and drives the mounted FlasherView controller on executeRemoteUIRPC", async () => {
    const prevHash = location.hash;
    resetRouterStateForTest();
    const router = new Router();
    const unregister = registerActiveFlasherView({
      runRemoteRead: async ({ portName }) => ({ ok: true, kind: "timer", portName: portName || "/dev/ttyACM0" }),
      runRemoteDetect: async ({ portName }) => ({ ok: true, board: "xiao_c5", portName: portName || "auto" }),
      runRemoteFlash: async (params) => ({ ok: true, role: params.role, timerLabel: params.timerLabel }),
      runRemoteErase: async ({ portName }) => ({ ok: true, erased: true, portName: portName || "auto" }),
    });
    try {
      const flashRes = (await executeRemoteUIRPC({
        requestId: "uirpc-1",
        method: "flasher.flash",
        params: { role: "hub", timerLabel: "H1" },
      })) as { ok: boolean; role: string; timerLabel: string };
      expect(router.route).toBe("flasher");
      expect(location.hash).toBe("#/flasher");
      expect(flashRes.ok).toBe(true);
      expect(flashRes.role).toBe("hub");
      expect(flashRes.timerLabel).toBe("H1");
    } finally {
      unregister();
      router.destroyWindowListeners();
      location.hash = prevHash;
    }
  });
});
