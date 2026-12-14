import { parseHashState, resetRouterStateForTest, Router } from "../core/router";
import { scanCustomSelects } from "../core/custom_select";
import { SectionAnchorTracker } from "../core/section_anchors";
import { getAppTheme, setAppTheme } from "../core/theme";
import { Announcer } from "../services/announcer";
import { AiAudioOutputService, extractCompletedSpeechSentences } from "../services/ai_audio_output";
import { AiAssistantService } from "../services/ai_assistant_service";
import { ApiClient } from "../services/api_client";
import { probeCapabilities } from "../services/capabilities";
import { bindSimSerialStore, resetSimulatedTimerFirmwareStates } from "../services/sim_serial_port";
import { usbPool } from "../services/timer_console";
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
import { Sidebar } from "../layout/Sidebar";
import { RacesView } from "../views/RacesView";
import { PracticeView } from "../views/PracticeView";
import { SetupView } from "../views/SetupView";
import { PracticeReviewTab } from "../views/live/PracticeReviewTab";
import { PilotPanel } from "../views/live/PilotPanel";
import { AiAssistantDrawer } from "../widgets/AiAssistantDrawer";
import { AiAssistantSettingsCard, McpSettingsCard } from "../widgets/McpSettingsCard";
import { UIInspectResult, UIInteractResult } from "../services/ui_dom_controller";
import {
  describe,
  expect,
  it,
  makeEventPilot,
  makeHeat,
  makeMockApiClient,
  makePilot,
  makeRaceSetupConfig,
  makeRaceState,
  makeRound,
  makeSeat,
  makeStage,
  makeStore,
  mountHtml,
  spyOn,
} from "./harness";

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

  it("renders McpSettingsCard only in Portable mode without WebMCP or CLI mcp-add snippet tabs", async () => {
    const prevSaved = window.localStorage.getItem("slaprf.backend.url");
    const fetchSpy = spyOn(window, "fetch");
    try {
      fetchSpy.mockImplementation(async (input: RequestInfo | URL) => {
        const url = typeof input === "string" ? input : input instanceof URL ? input.toString() : input.url;
        if (url.endsWith("/v1/capabilities")) {
          return new Response(
            JSON.stringify({
              portable: true,
              version: "v2.5.0",
              hostname: "race-desk",
              storageBackend: "bbolt",
              nativeEngine: true,
              nativeUsb: true,
            }),
            { status: 200, headers: { "Content-Type": "application/json" } }
          );
        }
        return new Response("not found", { status: 404 });
      });
      await probeCapabilities();

      const aiSvc = new AiAssistantService();
      const wrap = mountHtml(`<div></div>`);
      const card = new McpSettingsCard(wrap, aiSvc);
      expect(wrap.querySelector('[data-testid="mcp-settings-card"]') !== null).toBe(true);
      expect(wrap.querySelector('[data-testid="mcp-server-enable-toggle"]') !== null).toBe(true);
      expect(wrap.querySelector('[data-testid="webmcp-status-badge"]')).toBe(null);
      expect(wrap.querySelector('[data-testid="mcp-skill-snippet"]')).toBe(null);
      expect(wrap.querySelector('[data-testid="download-skill-md-link"]')).toBe(null);
      expect(wrap.textContent?.includes("chrome://flags/#enable-webmcp-testing")).toBe(false);
      expect(wrap.textContent?.includes("claude mcp add")).toBe(false);
      expect(wrap.textContent?.includes("agy mcp add")).toBe(false);
      expect(wrap.textContent?.includes("slaprf skill install")).toBe(false);
      card.destroy();
    } finally {
      fetchSpy.restore();
      if (prevSaved === null) {
        window.localStorage.removeItem("slaprf.backend.url");
      } else {
        window.localStorage.setItem("slaprf.backend.url", prevSaved);
      }
      await probeCapabilities();
    }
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

  it("hides AI helper when not signed in, tucks it below Sidebar Theme when signed in, and opens a draggable overlay", async () => {
    const prevSaved = window.localStorage.getItem("slaprf.backend.url");
    const fetchSpy = spyOn(window, "fetch");
    resetRouterStateForTest();
    const router = new Router();
    const store = new AppStore();
    try {
      window.localStorage.removeItem("slaprf.backend.url");
      // 1. Browser Demo mode (`portable: false` via 404 on /v1/capabilities)
      fetchSpy.mockImplementation(async () => new Response("not found", { status: 404 }));
      const demoCaps = await probeCapabilities();
      expect(demoCaps.portable).toBe(false);

      const aiSvc = new AiAssistantService();
      await aiSvc.refreshNow();
      expect(aiSvc.snapshot.available).toBe(false);

      // 2. Desktop Portable mode (`portable: true`), first with NO provider logged in -> AI helper completely hidden
      let agyLoggedIn = false;
      fetchSpy.mockImplementation(async (input: RequestInfo | URL, init?: RequestInit) => {
        const url = typeof input === "string" ? input : input instanceof URL ? input.toString() : input.url;
        if (url.endsWith("/v1/capabilities")) {
          return new Response(
            JSON.stringify({
              portable: true,
              version: "v2.5.0",
              hostname: "race-desk",
              storageBackend: "bbolt",
              nativeEngine: true,
              nativeUsb: true,
            }),
            { status: 200, headers: { "Content-Type": "application/json" } }
          );
        }
        if (url.includes("/v1/ai/status")) {
          return new Response(
            JSON.stringify({
              supported: true,
              available: agyLoggedIn,
              config: { enabled: true, provider: "antigravity", effort: "low", speakReplies: true },
              providers: [
                {
                  id: "antigravity",
                  name: "Antigravity",
                  binaryName: "agy",
                  installed: true,
                  loggedIn: agyLoggedIn,
                  account: agyLoggedIn ? "pilot@slaprf.app" : "",
                  binaryPath: "/home/pilot/.local/bin/agy",
                  detail: agyLoggedIn ? "Signed in as pilot@slaprf.app." : "Not signed in.",
                },
                {
                  id: "claude",
                  name: "Claude Code",
                  binaryName: "claude",
                  installed: true,
                  loggedIn: false,
                  detail: "Not signed in.",
                },
              ],
              busy: false,
            }),
            { status: 200, headers: { "Content-Type": "application/json" } }
          );
        }
        if (url.endsWith("/v1/ai/chat") && init?.method === "POST") {
          const sse = [
            `data: {"type":"start","provider":"antigravity"}`,
            `data: {"type":"tool_start","provider":"antigravity","tool":"race_manage_session"}`,
            `data: {"type":"tool_done","provider":"antigravity","tool":"race_manage_session","durationMs":180}`,
            `data: {"type":"delta","provider":"antigravity","text":"Created your 6-pilot Double Elimination race."}`,
            `data: {"type":"done","provider":"antigravity","conversationId":"conv-7","text":"Created your 6-pilot Double Elimination race.","durationMs":620}`,
            "",
          ].join("\n\n");
          return new Response(sse, {
            status: 200,
            headers: { "Content-Type": "text/event-stream; charset=utf-8" },
          });
        }
        return new Response("not found", { status: 404 });
      });

      const portCaps = await probeCapabilities();
      expect(portCaps.portable).toBe(true);
      await aiSvc.refreshNow(true);
      expect(aiSvc.snapshot.available).toBe(false);

      const hostRoot = mountHtml(
        `<aside class="sidebar" data-sidebar></aside><div data-ai-card></div><div data-mcp-card></div><div data-drawer></div>`
      );
      const sidebarEl = hostRoot.querySelector<HTMLElement>("[data-sidebar]")!;
      const aiSettingsEl = hostRoot.querySelector<HTMLElement>("[data-ai-card]")!;
      const mcpSettingsEl = hostRoot.querySelector<HTMLElement>("[data-mcp-card]")!;
      const drawerEl = hostRoot.querySelector<HTMLElement>("[data-drawer]")!;

      const sidebar = new Sidebar(sidebarEl, store, router, aiSvc);
      const aiCard = new AiAssistantSettingsCard(aiSettingsEl, aiSvc);
      const portableCard = new McpSettingsCard(mcpSettingsEl, aiSvc);
      const drawer = new AiAssistantDrawer(drawerEl, aiSvc);

      // Not tucked under sidebar Theme anymore; floating orb stays hidden until signed into Antigravity or Claude
      expect(sidebarEl.querySelector('[data-testid="sidebar-ai-dock"]')).toBe(null);
      expect(drawerEl.hidden).toBe(true);
      expect(aiSettingsEl.querySelector('[data-testid="inapp-ai-settings-section"]')).toBe(null);
      expect(mcpSettingsEl.querySelector('[data-testid="mcp-settings-card"]') !== null).toBe(true);

      // 3. Sign into Antigravity -> subtle Microphone Circle appears automatically underneath Sidebar Theme!
      agyLoggedIn = true;
      await aiSvc.refreshNow(true);
      expect(aiSvc.snapshot.available).toBe(true);
      expect(drawerEl.hidden).toBe(false);
      expect(drawerEl.getAttribute("aria-label")).toBe("AI Assistant");
      expect(drawerEl.textContent?.includes("SlapRF AI")).toBe(false);
      expect(aiSettingsEl.querySelector('[data-testid="inapp-ai-settings-section"]') !== null).toBe(true);

      // No bottom drag handle; orb view is visible by default with centered mic icon, while chat window is hidden
      expect(drawerEl.querySelector("[data-ai-drag-handle]")).toBe(null);
      const orbView = drawerEl.querySelector<HTMLElement>('[data-testid="ai-orb-view"]')!;
      const chatWindow = drawerEl.querySelector<HTMLElement>('[data-testid="ai-chat-window"]')!;
      const orbBtn = drawerEl.querySelector<HTMLButtonElement>('[data-testid="ai-orb-btn"]')!;
      expect(orbView.hidden).toBe(false);
      expect(chatWindow.hidden).toBe(true);
      expect(drawerEl.querySelector('[data-testid="ai-drawer-audio-bar"]')).toBe(null);

      // Drag the orb directly by clicking & moving the orb button itself (> 6px drag does NOT trigger voice toggle)
      orbBtn.dispatchEvent(
        new PointerEvent("pointerdown", { pointerId: 1, button: 0, clientX: 60, clientY: 500, bubbles: true })
      );
      window.dispatchEvent(
        new PointerEvent("pointermove", { pointerId: 1, clientX: 240, clientY: 280, bubbles: true })
      );
      window.dispatchEvent(
        new PointerEvent("pointerup", { pointerId: 1, clientX: 240, clientY: 280, bubbles: true })
      );
      expect(drawerEl.style.left !== "").toBe(true);
      expect(drawerEl.style.top !== "").toBe(true);

      // Stream SSE tool calls & reply -> in Orb mode, NO "Thinking" or spoken-reply text bubble is shown on screen!
      await aiSvc.sendPrompt("Create a 6-pilot Double Elimination race");
      expect(aiSvc.snapshot.activeConversationId).toBe("conv-7");
      expect(drawerEl.querySelector('[data-testid="ai-latest-message-pill"]')).toBe(null);
      expect(orbView.hidden).toBe(false);
      expect(chatWindow.hidden).toBe(true);

      // Expanding to Chat mode hides the orb completely and reveals the wider non-neon Chat Window with history & input
      drawerEl.querySelector<HTMLButtonElement>('[data-testid="ai-orb-chat-btn"]')!.click();
      expect(orbView.hidden).toBe(true);
      expect(chatWindow.hidden).toBe(false);
      expect(chatWindow.textContent?.includes("race_manage_session")).toBe(true);
      expect(chatWindow.textContent?.includes("Created your 6-pilot Double Elimination race.")).toBe(true);
      expect(chatWindow.querySelector('[data-testid="ai-drawer-input"]') !== null).toBe(true);

      // Collapsing Chat mode hides the Chat Window and brings back the Microphone Circle
      drawerEl.querySelector<HTMLButtonElement>('[data-testid="ai-chat-close-btn"]')!.click();
      expect(chatWindow.hidden).toBe(true);
      expect(orbView.hidden).toBe(false);

      drawer.destroy();
      aiCard.destroy();
      portableCard.destroy();
      sidebar.destroy();
    } finally {
      router.destroyWindowListeners();
      fetchSpy.restore();
      if (prevSaved === null) {
        window.localStorage.removeItem("slaprf.backend.url");
      } else {
        window.localStorage.setItem("slaprf.backend.url", prevSaved);
      }
      await probeCapabilities();
    }
  });

  it("syncs usbPool.mainConsole with /v1/sim/slaprf/hub-usb without loopback PUTs when AI connects simulated Hub", async () => {
    const prevSaved = window.localStorage.getItem("slaprf.backend.url");
    let backendHubConnected = false;
    let putCount = 0;

    const fetchSpy = spyOn(window, "fetch");
    fetchSpy.mockImplementation((async (input: RequestInfo | URL, init?: RequestInit) => {
      const url = typeof input === "string" ? input : input instanceof URL ? input.toString() : input.url;
      const method = (init?.method || "GET").toUpperCase();
      if (url.endsWith("/v1/capabilities")) {
        return new Response(
          JSON.stringify({
            portable: true,
            version: "0.0.16",
            hostname: "race-desk",
            storageBackend: "bbolt",
            nativeEngine: true,
            nativeUsb: true,
          }),
          { status: 200, headers: { "Content-Type": "application/json" } }
        );
      }
      if (url.includes("/v1/sim/slaprf/hub-usb")) {
        if (method === "PUT") {
          putCount++;
          const parsed = JSON.parse(String(init?.body || "{}")) as { connected?: boolean };
          backendHubConnected = Boolean(parsed.connected);
        }
        return new Response(JSON.stringify({ connected: backendHubConnected }), {
          status: 200,
          headers: { "Content-Type": "application/json" },
        });
      }
      if (url.includes("/v1/sim/slaprf/usb-hellos")) {
        return new Response(new Uint8Array(0), { status: 200 });
      }
      return new Response(JSON.stringify({ ok: true }), {
        status: 200,
        headers: { "Content-Type": "application/json" },
      });
    }) as typeof window.fetch);

    try {
      window.localStorage.setItem("slaprf.backend.url", "http://127.0.0.1:8090");
      await probeCapabilities();

      const store = makeStore({ simulatorRunning: true, timingHardwareMode: "slaprf" });
      resetSimulatedTimerFirmwareStates();
      bindSimSerialStore(store);
      await usbPool.disconnectSimulatedPorts();
      expect(usbPool.mainConsole.connected).toBe(false);

      // Simulate backend MCP/REST setting /v1/sim/slaprf/hub-usb = true and firing state_sync
      backendHubConnected = true;
      await usbPool.syncSimHubFromBackend();
      expect(usbPool.mainConsole.connected).toBe(true);
      expect(usbPool.mainConsole.lastStatus?.label).toBe("H1");
      expect(putCount).toBe(0);

      // Simulate backend MCP/REST setting /v1/sim/slaprf/hub-usb = false and firing state_sync
      backendHubConnected = false;
      await usbPool.syncSimHubFromBackend();
      expect(usbPool.mainConsole.connected).toBe(false);
      expect(putCount).toBe(0);
    } finally {
      await usbPool.disconnectSimulatedPorts();
      fetchSpy.restore();
      if (prevSaved === null) {
        window.localStorage.removeItem("slaprf.backend.url");
      } else {
        window.localStorage.setItem("slaprf.backend.url", prevSaved);
      }
      await probeCapabilities();
    }
  });

  it("navigates all Race, Practice, and GateCam sub-tabs (Signals -> Run, Schedule, Standings) and scrolls subsections even on cached views", () => {
    const prevHash = location.hash;
    resetRouterStateForTest();
    const router = new Router();
    const store = makeStore({
      simulatorRunning: true,
      practiceState: {
        initialized: true,
        activeSessionId: "warmup-pack",
        selectedSessionId: "warmup-pack",
        sessions: [
          {
            sessionId: "warmup-pack",
            name: "Warmup Pack",
            active: true,
            paused: false,
            createdAt: "2026-12-13T20:00:00Z",
            pilotSlots: [1, 2],
            tags: [],
          },
        ],
      },
    });
    const fakeAnnouncer = {
      prefs: { enabled: true },
      updatePrefs: () => undefined,
      speakImmediate: () => undefined,
    } as unknown as Announcer;

    const outlet = mountHtml(`
      <div class="view is-active">
        <section class="settings-section" data-section-anchor="datasource" style="height:500px"><h2>Datasource</h2></section>
        <section class="settings-section" data-section-anchor="persistence" style="height:500px"><h2>Persistence</h2></section>
      </div>
    `);
    const tracker = new SectionAnchorTracker(outlet, store);
    const scrollCalls: number[] = [];
    const scrollSpy = spyOn(window, "scrollTo");
    scrollSpy.mockImplementation(((arg?: ScrollToOptions | number) => {
      if (typeof arg === "object" && arg && typeof arg.top === "number") {
        scrollCalls.push(arg.top);
      }
    }) as typeof window.scrollTo);

    try {
      const raceId = store.raceState.raceId || "race-1";

      // Race Signals -> Run -> Schedule -> Standings -> Track#timing-rules (omitting sessionId resolves active race!)
      applyRemoteUICommand({ action: "navigate", view: "races", sessionId: raceId, tab: "signals" }, { store, announcer: fakeAnnouncer });
      expect(location.hash).toBe(`#/races/${encodeURIComponent(raceId)}/signals`);
      expect(parseHashState(location.hash)?.races?.controlPane).toBe("signals");

      applyRemoteUICommand({ action: "navigate", view: "races", tab: "run" }, { store, announcer: fakeAnnouncer });
      expect(location.hash).toBe(`#/races/${encodeURIComponent(raceId)}/control`);
      expect(parseHashState(location.hash)?.races?.tab).toBe("control");

      applyRemoteUICommand({ action: "navigate", view: "races", tab: "schedule" }, { store, announcer: fakeAnnouncer });
      expect(location.hash).toBe(`#/races/${encodeURIComponent(raceId)}/schedule`);
      expect(parseHashState(location.hash)?.races?.controlPane).toBe("schedule");

      applyRemoteUICommand({ action: "navigate", view: "races", tab: "standings" }, { store, announcer: fakeAnnouncer });
      expect(location.hash).toBe(`#/races/${encodeURIComponent(raceId)}/standings`);
      expect(parseHashState(location.hash)?.races?.controlPane).toBe("standings");

      applyRemoteUICommand(
        { action: "navigate", view: "races", tab: "track", section: "timing-rules" },
        { store, announcer: fakeAnnouncer }
      );
      expect(location.hash).toBe(`#/races/${encodeURIComponent(raceId)}/track#timing-rules`);
      expect(parseHashState(location.hash)?.sectionAnchor).toBe("timing-rules");

      // Practice Signals -> Run -> Pilots -> Track#crossing-detector
      applyRemoteUICommand({ action: "navigate", view: "practice", tab: "signals" }, { store, announcer: fakeAnnouncer });
      expect(location.hash).toBe("#/practice/warmup-pack/signals");
      expect(parseHashState(location.hash)?.practice?.pane).toBe("signals");

      applyRemoteUICommand({ action: "navigate", view: "practice", tab: "run" }, { store, announcer: fakeAnnouncer });
      expect(location.hash).toBe("#/practice/warmup-pack");

      applyRemoteUICommand(
        { action: "navigate", view: "practice", tab: "track", section: "crossing-detector" },
        { store, announcer: fakeAnnouncer }
      );
      expect(location.hash).toBe("#/practice/warmup-pack/track#crossing-detector");
      expect(parseHashState(location.hash)?.sectionAnchor).toBe("crossing-detector");

      // GateCam sub-tab
      applyRemoteUICommand({ action: "navigate", view: "gatecam", tab: "passes" }, { store, announcer: fakeAnnouncer });
      expect(location.hash).toBe("#/gatecam/passes");

      // Cached Settings view subsection scrolling (`wasCached = true` must still scroll to `persistence`, not 0!)
      scrollCalls.length = 0;
      applyRemoteUICommand({ action: "navigate", view: "settings", section: "persistence" }, { store, announcer: fakeAnnouncer });
      expect(location.hash).toBe("#/setup/persistence");
      tracker.onRouteMounted("setup", 0, true);
      expect(scrollCalls.some((top) => top > 100)).toBe(true);
    } finally {
      tracker.destroy();
      scrollSpy.restore();
      router.destroyWindowListeners();
      location.hash = prevHash;
    }
  });

  it("isolates AI Assistant voice replies onto selectable headset audio sink and renders SKILL.md controls", async () => {
    const prevSaved = window.localStorage.getItem("slaprf.backend.url");
    const prevSink = window.localStorage.getItem("slaprf.ai.audio_sink.v1");
    window.localStorage.removeItem("slaprf.ai.audio_sink.v1");

    const navMedia = navigator.mediaDevices;
    const prevEnum = navMedia?.enumerateDevices;
    let mockDevices: MediaDeviceInfo[] = [
      { deviceId: "default", groupId: "g1", kind: "audiooutput", label: "PA Speakers", toJSON: () => ({}) },
    ];
    if (navMedia) {
      navMedia.enumerateDevices = async () => mockDevices;
    }

    const protoAny = HTMLMediaElement.prototype as unknown as {
      setSinkId?: (id: string) => Promise<void>;
    };
    const prevSetSinkId = protoAny.setSinkId;
    const appliedSinks: string[] = [];
    protoAny.setSinkId = async (id: string) => {
      appliedSinks.push(id);
    };
    const playSpy = spyOn(HTMLMediaElement.prototype, "play");
    playSpy.mockImplementation(async function (this: HTMLMediaElement) {
      window.setTimeout(() => this.dispatchEvent(new Event("ended")), 5);
    });

    let ttsCalls = 0;
    const fetchSpy = spyOn(window, "fetch");
    fetchSpy.mockImplementation((async (input: RequestInfo | URL) => {
      const url = typeof input === "string" ? input : input instanceof URL ? input.toString() : input.url;
      if (url.endsWith("/v1/capabilities")) {
        return new Response(
          JSON.stringify({
            portable: true,
            version: "0.0.16",
            hostname: "race-desk",
            storageBackend: "bbolt",
            nativeEngine: true,
            nativeUsb: true,
          }),
          { status: 200, headers: { "Content-Type": "application/json" } }
        );
      }
      if (url.includes("/v1/ai/status")) {
        return new Response(
          JSON.stringify({
            supported: true,
            available: true,
            config: { enabled: true, provider: "antigravity", effort: "low", speakReplies: true },
            providers: [
              {
                id: "antigravity",
                name: "Antigravity",
                binaryName: "agy",
                installed: true,
                loggedIn: true,
                account: "director@slaprf.app",
                detail: "Signed in",
              },
            ],
            busy: false,
          }),
          { status: 200, headers: { "Content-Type": "application/json" } }
        );
      }
      if (url.endsWith("/v1/ai/tts")) {
        ttsCalls++;
        return new Response(new Uint8Array([0x49, 0x44, 0x33, 0x04]), {
          status: 200,
          headers: { "Content-Type": "audio/mpeg" },
        });
      }
      return new Response("{}", { status: 200, headers: { "Content-Type": "application/json" } });
    }) as typeof window.fetch);

    try {
      window.localStorage.removeItem("slaprf.backend.url");
      await probeCapabilities();

      const audioOut = new AiAudioOutputService();
      const aiSvc = new AiAssistantService(audioOut);
      await aiSvc.refreshNow(true);
      await audioOut.refreshDevices(false);

      const host = mountHtml(`<div data-ai-card></div><div data-mcp-card></div><div data-drawer></div>`);
      const aiCard = new AiAssistantSettingsCard(host.querySelector("[data-ai-card]")!, aiSvc);
      const card = new McpSettingsCard(host.querySelector("[data-mcp-card]")!, aiSvc);
      const drawer = new AiAssistantDrawer(host.querySelector("[data-drawer]")!, aiSvc);

      // Audio output selector lives strictly in Settings (never inside the floating orb overlay); no SKILL.md clutter in MCP server card
      expect(host.querySelector('[data-testid="ai-drawer-audio-bar"]')).toBe(null);
      expect(host.querySelector('[data-testid="mcp-skill-snippet"]')).toBe(null);
      expect(host.querySelector('[data-testid="download-skill-md-link"]')).toBe(null);

      // Plug in a second audio output (USB Racing Headset) -> Output dropdown appears in Settings!
      mockDevices = [
        { deviceId: "default", groupId: "g1", kind: "audiooutput", label: "PA Speakers", toJSON: () => ({}) },
        {
          deviceId: "usb-headset-1",
          groupId: "g2",
          kind: "audiooutput",
          label: "USB Racing Headset",
          toJSON: () => ({}),
        },
      ];
      await audioOut.refreshDevices(false);
      expect(host.querySelector('[data-testid="inapp-ai-sink-select"]') !== null).toBe(true);

      // Verify sentence-pipelined TTS splitter preserves decimal lap times ("11.84s") while splitting sentences early!
      const splitMid = extractCompletedSpeechSentences(
        "Din has the fastest lap at 11.84s. Deleted Pilot 3's 1.92s short",
        0,
        false
      );
      expect(splitMid.sentences.length).toBe(1);
      expect(splitMid.sentences[0]).toBe("Din has the fastest lap at 11.84s.");
      const splitEnd = extractCompletedSpeechSentences(
        "Din has the fastest lap at 11.84s. Deleted Pilot 3's 1.92s short lap.",
        splitMid.nextConsumedChars,
        true
      );
      expect(splitEnd.sentences.length).toBe(1);
      expect(splitEnd.sentences[0]).toBe("Deleted Pilot 3's 1.92s short lap.");

      // Select headset and stream 2 sentences via pipelined speech stream -> routes to setSinkId("usb-headset-1")
      await aiSvc.setAudioSinkId("usb-headset-1");
      audioOut.beginSpeechStream();
      audioOut.pushSpeechStreamText("Din has the fastest lap at 11.84s. Deleted ");
      audioOut.finishSpeechStream("Din has the fastest lap at 11.84s. Deleted Pilot 3's short lap.");
      await new Promise<void>((r) => window.setTimeout(r, 80));
      expect(ttsCalls).toBe(2);
      expect(appliedSinks.includes("usb-headset-1")).toBe(true);

      drawer.destroy();
      aiCard.destroy();
      card.destroy();
    } finally {
      playSpy.restore();
      if (prevSetSinkId === undefined) {
        delete protoAny.setSinkId;
      } else {
        protoAny.setSinkId = prevSetSinkId;
      }
      if (navMedia && prevEnum) {
        navMedia.enumerateDevices = prevEnum;
      }
      fetchSpy.restore();
      if (prevSink === null) {
        window.localStorage.removeItem("slaprf.ai.audio_sink.v1");
      } else {
        window.localStorage.setItem("slaprf.ai.audio_sink.v1", prevSink);
      }
      if (prevSaved === null) {
        window.localStorage.removeItem("slaprf.backend.url");
      } else {
        window.localStorage.setItem("slaprf.backend.url", prevSaved);
      }
      await probeCapabilities();
    }
  });

  it("smoothly zooms & pans DAG Setup nodes (Semifinals -> Finals -> Pilot Roster) and scrolls Table columns horizontally", async () => {
    const prevHash = location.hash;
    const prevSetupView = window.localStorage.getItem("slaprf.rc.setupView.v1");
    const prevPilotsCol = window.localStorage.getItem("slaprf.rc.tablePilotsCollapsed.v1");
    resetRouterStateForTest();
    const router = new Router();

    const s1 = makeStage(1, {
      id: "stage-1",
      index: 1,
      title: "Knockout Bracket",
      format: "single_elimination",
      status: "pending",
      prerequisitesMet: true,
    });
    const rQuarter = makeRound("r-qf", {
      stageIndex: 1,
      round: 1,
      order: 1,
      column: 1,
      bracketLane: "winners",
      stageFormat: "single_elimination",
      title: "Quarterfinals",
      posX: 460,
      posY: 110,
      hasPos: true,
    });
    const rSemi = makeRound("r-semi", {
      stageIndex: 1,
      round: 2,
      order: 2,
      column: 2,
      bracketLane: "winners",
      stageFormat: "single_elimination",
      title: "Semifinals",
      posX: 920,
      posY: 140,
      hasPos: true,
    });
    const rFinals = makeRound("r-finals", {
      stageIndex: 1,
      round: 3,
      order: 3,
      column: 3,
      bracketLane: "finals",
      stageFormat: "single_elimination",
      title: "Finals",
      posX: 1380,
      posY: 160,
      hasPos: true,
    });
    const heats = [
      makeHeat("QF-1", {
        id: "QF-1",
        shortLabel: "QF-1",
        title: "Quarterfinal 1",
        roundId: "r-qf",
        stageIndex: 1,
        number: 1,
        seats: [makeSeat(0, 1), makeSeat(1, 2), makeSeat(2, 3), makeSeat(3, 4)],
      }),
      makeHeat("QF-2", {
        id: "QF-2",
        shortLabel: "QF-2",
        title: "Quarterfinal 2",
        roundId: "r-qf",
        stageIndex: 1,
        number: 2,
        seats: [makeSeat(0, 5), makeSeat(1, 6), makeSeat(2, 7), makeSeat(3, 8)],
      }),
      makeHeat("SF-1", {
        id: "SF-1",
        shortLabel: "SF-1",
        title: "Semifinal 1",
        roundId: "r-semi",
        stageIndex: 1,
        number: 1,
        seats: [makeSeat(0, 0), makeSeat(1, 0), makeSeat(2, 0), makeSeat(3, 0)],
      }),
      makeHeat("F-1", {
        id: "F-1",
        shortLabel: "F-1",
        title: "Grand Final",
        roundId: "r-finals",
        stageIndex: 1,
        number: 1,
        seats: [makeSeat(0, 0), makeSeat(1, 0), makeSeat(2, 0), makeSeat(3, 0)],
      }),
    ];

    const race = makeRaceState({
      raceId: "race-focus-cup",
      lifecycle: "setup",
      generated: true,
      templateId: "single_elimination",
      config: makeRaceSetupConfig({
        eventName: "Focus Cup",
        structure: "bracket_only",
        mainFormat: "single_elimination",
      }),
      roster: [1, 2, 3, 4, 5, 6, 7, 8].map((i) => makeEventPilot(i)),
      stages: [s1],
      rounds: [rQuarter, rSemi, rFinals],
      heats,
    });

    const store = makeStore({
      simulatorRunning: true,
      activeRaceId: "race-focus-cup",
      raceState: race,
      races: [race],
    });
    const { api } = makeMockApiClient(store);
    const fakeAnnouncer = {
      prefs: { enabled: false },
      settings: { enabled: false },
      supported: false,
      subscribe: () => () => undefined,
      update: () => undefined,
      speakImmediate: () => undefined,
    } as unknown as Announcer;

    // Ensure full-size desktop container so [data-rc-viewport] and [data-dte-scroll] have real layout geometry
    const host = mountHtml(
      `<style>
        [data-focus-races-host] { width: 1200px; height: 740px; display: flex; flex-direction: column; overflow: hidden; }
        [data-focus-races-host] .races-page { width: 100%; height: 740px; display: flex; flex-direction: column; position: relative; }
        [data-focus-races-host] [data-rc-viewport] { width: 1200px; height: 700px; position: relative; overflow: hidden; }
        [data-focus-races-host] [data-rc-world] { position: absolute; left: 0; top: 0; transform-origin: 0 0; }
        [data-focus-races-host] [data-round-node] { position: absolute; left: 0; top: 0; width: 320px; min-height: 240px; }
        [data-focus-races-host] [data-dte-scroll] { width: 620px; overflow-x: auto; display: flex; }
        [data-focus-races-host] [data-dte-pilots-col],
        [data-focus-races-host] [data-dte-round-col] { flex: 0 0 340px; width: 340px; }
      </style>
      <div data-focus-races-host></div>`
    );
    const viewEl = host.querySelector<HTMLElement>("[data-focus-races-host]")!;
    location.hash = "#/races/focus-cup/control";
    const racesView = new RacesView(viewEl, store, api, fakeAnnouncer);

    const waitMs = (ms: number) => new Promise<void>((r) => window.setTimeout(r, ms));

    try {
      // 0. Plain AI navigation to Race Setup automatically chooses Visual Nodes ("graph") and suppresses the layout chooser dialog!
      window.localStorage.setItem("slaprf.rc.forceSetupViewIntro", "1");
      window.localStorage.removeItem("slaprf.rc.setupViewRemembered.v1");
      applyRemoteUICommand(
        { action: "navigate", view: "races", tab: "setup" },
        { store, announcer: fakeAnnouncer }
      );
      await waitMs(80);
      expect(document.querySelector("[data-setup-view-wizard]")).toBe(null);
      expect(viewEl.querySelector("[data-rc-viewport]") !== null).toBe(true);
      window.localStorage.removeItem("slaprf.rc.forceSetupViewIntro");

      // 1. "Show me the semifinals" in DAG mode -> switches from Run to Setup, zooms in, and centers Semifinals!
      applyRemoteUICommand(
        { action: "focus_node", focusNode: "semifinals", setupView: "graph" },
        { store, announcer: fakeAnnouncer }
      );
      await waitMs(650);

      let vp = viewEl.querySelector<HTMLElement>("[data-rc-viewport]")!;
      expect(vp !== null).toBe(true);
      let vpRect = vp.getBoundingClientRect();
      const semiEl = viewEl.querySelector<HTMLElement>('[data-round-node="r-semi"]')!;
      expect(semiEl !== null).toBe(true);
      expect(semiEl.classList.contains("is-selected-node")).toBe(true);
      const semiRect = semiEl.getBoundingClientRect();
      const semiCenterX = semiRect.left + semiRect.width / 2;
      expect(Math.abs(semiCenterX - (vpRect.left + vpRect.width / 2)) < 30).toBe(true);

      // 2. "Now let's see the finals" -> smoothly pans camera to center Finals!
      applyRemoteUICommand(
        { action: "focus_node", focusNode: "finals" },
        { store, announcer: fakeAnnouncer }
      );
      await waitMs(650);

      vp = viewEl.querySelector<HTMLElement>("[data-rc-viewport]")!;
      vpRect = vp.getBoundingClientRect();
      const finalsEl = viewEl.querySelector<HTMLElement>('[data-round-node="r-finals"]')!;
      expect(finalsEl.classList.contains("is-selected-node")).toBe(true);
      const finalsRect = finalsEl.getBoundingClientRect();
      const finalsCenterX = finalsRect.left + finalsRect.width / 2;
      expect(Math.abs(finalsCenterX - (vpRect.left + vpRect.width / 2)) < 30).toBe(true);

      // 3. "Show me the pilot roster" -> smoothly pans camera onto stage1-pilots-in!
      applyRemoteUICommand(
        { action: "focus_node", focusNode: "pilot roster" },
        { store, announcer: fakeAnnouncer }
      );
      await waitMs(650);

      vp = viewEl.querySelector<HTMLElement>("[data-rc-viewport]")!;
      vpRect = vp.getBoundingClientRect();
      const pilotsNodeEl = viewEl.querySelector<HTMLElement>('[data-round-node="stage1-pilots-in"]')!;
      expect(pilotsNodeEl !== null).toBe(true);
      expect(pilotsNodeEl.classList.contains("is-selected-node")).toBe(true);
      const pilotsRect = pilotsNodeEl.getBoundingClientRect();
      const pilotsCenterX = pilotsRect.left + pilotsRect.width / 2;
      expect(Math.abs(pilotsCenterX - (vpRect.left + vpRect.width / 2)) < 30).toBe(true);

      // 4. Table mode: focusing Finals horizontally scrolls [data-dte-scroll] to frame the Finals column!
      applyRemoteUICommand(
        { action: "focus_node", focusNode: "finals", setupView: "table" },
        { store, announcer: fakeAnnouncer }
      );
      await waitMs(600);

      const scroller = viewEl.querySelector<HTMLElement>("[data-dte-scroll]")!;
      expect(scroller !== null).toBe(true);
      expect(scroller.scrollLeft > 200).toBe(true);

      // 5. Table mode: focusing Pilot Roster scrolls [data-dte-scroll] back to left=0!
      applyRemoteUICommand(
        { action: "focus_node", focusNode: "pilot roster", setupView: "table" },
        { store, announcer: fakeAnnouncer }
      );
      await waitMs(600);
      expect(viewEl.querySelector<HTMLElement>("[data-dte-scroll]")!.scrollLeft < 20).toBe(true);
    } finally {
      racesView.destroy();
      router.destroyWindowListeners();
      if (prevSetupView === null) {
        window.localStorage.removeItem("slaprf.rc.setupView.v1");
      } else {
        window.localStorage.setItem("slaprf.rc.setupView.v1", prevSetupView);
      }
      if (prevPilotsCol === null) {
        window.localStorage.removeItem("slaprf.rc.tablePilotsCollapsed.v1");
      } else {
        window.localStorage.setItem("slaprf.rc.tablePilotsCollapsed.v1", prevPilotsCol);
      }
      location.hash = prevHash;
    }
  });

  it("inspects and operates fine-grained live DOM controls across Signals checkboxes, Network pointerdown Hub, CustomSelect dropdowns, Practice Review RSSI modal, and Laps", async () => {
    // 1. Signals "All" chip, custom [role="checkbox"] pilot trace toggles, Network pointerdown Hub H1, and upgraded CustomSelect dropdown
    let selectedAllCount = 0;
    let pilot1TraceChecked = true;
    let selectedTopologySlot: number | null = null;
    let selectedHwMode = "slaprf";

    const host = mountHtml(`
      <div class="view is-active" data-ui-dom-test-root>
        <section class="card" data-section="signals">
          <header class="card-head"><h2>Signals</h2></header>
          <div class="rc-sig-pilot-bar">
            <button type="button" class="btn btn-xs" data-race-sig-pilot="all">All</button>
            <button type="button" class="btn btn-xs is-active" data-race-sig-pilot="1">
              <span>OneEye</span>
              <span class="sig-pilot-check" data-sig-pilot-check="1" role="checkbox" aria-checked="true" aria-label="Toggle OneEye trace"></span>
            </button>
          </div>
        </section>
        <section class="card" data-section="topology">
          <header class="card-head"><h2>Topology</h2></header>
          <div class="topology-grid">
            <div class="topology-slot" data-action="select-topology-slot" data-slot-index="0">
              <strong>H1</strong> · Hub · Online
            </div>
            <div class="topology-slot" data-action="select-topology-slot" data-slot-index="1">
              <strong>T1</strong> · Gate 1 · Online
            </div>
          </div>
        </section>
        <section class="card" data-section="connection">
          <header class="card-head"><h2>Connection</h2></header>
          <div class="option-row">
            <div class="option-title">Timing Hardware</div>
            <select class="input" data-test-hw-select>
              <option value="slaprf" selected>SlapRF ESP-NOW</option>
              <option value="rotorhazard">RotorHazard</option>
              <option value="laprf">ImmersionRC LapRF</option>
            </select>
          </div>
        </section>
      </div>
    `);

    scanCustomSelects(host);

    host.addEventListener("click", (e) => {
      const t = e.target as HTMLElement;
      const checkEl = t.closest<HTMLElement>("[data-sig-pilot-check]");
      if (checkEl) {
        e.stopPropagation();
        pilot1TraceChecked = !pilot1TraceChecked;
        checkEl.setAttribute("aria-checked", pilot1TraceChecked ? "true" : "false");
        return;
      }
      if (t.closest('[data-race-sig-pilot="all"]')) {
        selectedAllCount += 1;
      }
    });

    // Exactly like NetworkView.ts: Topology slots listen ONLY to pointerdown (left mouse button), NOT click!
    host.addEventListener("pointerdown", (e) => {
      const pe = e as PointerEvent;
      if (pe.pointerType === "mouse" && pe.button !== 0) return;
      const slotEl = (e.target as HTMLElement).closest<HTMLElement>('[data-action="select-topology-slot"]');
      if (slotEl) {
        selectedTopologySlot = Number(slotEl.dataset.slotIndex);
        slotEl.classList.add("is-selected");
      }
    });

    const hwSelect = host.querySelector<HTMLSelectElement>("[data-test-hw-select]")!;
    hwSelect.addEventListener("change", () => {
      selectedHwMode = hwSelect.value;
    });

    // Inspect visible controls
    const snap = (await executeRemoteUIRPC({
      requestId: "rpc-1",
      method: "ui.inspect",
      params: {},
    })) as UIInspectResult;
    expect(snap.ok).toBe(true);
    expect(snap.elements.some((e) => e.kind === "button" && e.label === "All")).toBe(true);
    expect(snap.elements.some((e) => e.kind === "checkbox" && e.label === "Toggle OneEye trace" && e.checked === true)).toBe(true);
    expect(snap.elements.some((e) => e.kind === "node" && e.label.includes("H1"))).toBe(true);
    const selectSnap = snap.elements.find((e) => e.kind === "select" && e.label === "Timing Hardware");
    expect(selectSnap !== undefined).toBe(true);
    expect(selectSnap!.options?.length).toBe(3);

    // Signals: click "All" and uncheck OneEye's trace checkbox via set_checked
    await executeRemoteUIRPC({
      requestId: "rpc-2",
      method: "ui.interact",
      params: { operation: "click", target: "All" },
    });
    expect(selectedAllCount).toBe(1);

    const uncheckRes = (await executeRemoteUIRPC({
      requestId: "rpc-3",
      method: "ui.interact",
      params: { operation: "set_checked", target: "Toggle OneEye trace", checked: false },
    })) as UIInteractResult;
    expect(pilot1TraceChecked).toBe(false);
    expect(uncheckRes.matched?.checked).toBe(false);

    // Calling set_checked(false) again is idempotent (does not double-toggle back to true!)
    await executeRemoteUIRPC({
      requestId: "rpc-3b",
      method: "ui.interact",
      params: { operation: "set_checked", target: "Toggle OneEye trace", checked: false },
    });
    expect(pilot1TraceChecked).toBe(false);

    // Network: click Hub "H1" -> triggers pointerdown listener!
    await executeRemoteUIRPC({
      requestId: "rpc-4",
      method: "ui.interact",
      params: { operation: "click", target: "H1" },
    });
    expect(selectedTopologySlot).toBe(0);

    // CustomSelect dropdown: open_dropdown visually mounts .custom-select-popover, then select_option picks RotorHazard and closes it
    const openDropRes = (await executeRemoteUIRPC({
      requestId: "rpc-5",
      method: "ui.interact",
      params: { operation: "open_dropdown", target: "Timing Hardware" },
    })) as UIInteractResult;
    expect(document.querySelector(".custom-select-popover") !== null).toBe(true);
    expect(openDropRes.openDropdown?.options.length).toBe(3);

    const selOptRes = (await executeRemoteUIRPC({
      requestId: "rpc-6",
      method: "ui.interact",
      params: { operation: "select_option", target: "Timing Hardware", option: "RotorHazard" },
    })) as UIInteractResult;
    expect(selectedHwMode).toBe("rotorhazard");
    expect(selOptRes.selectedOption?.value).toBe("rotorhazard");
    expect(document.querySelector(".custom-select-popover")).toBe(null);

    // 2. Practice Review + RSSI Lap Editor Modal ("Add Break" & "Auto-Label") + PilotPanel "Clear Laps" ConfirmModal
    let toggledLapIds: number[] = [];
    let addedBreaks: Array<{ slotIndex: number; tsUs: number }> = [];
    let autoLabeledSessions: string[] = [];
    let clearedPilotSlots: number[] = [];

    const practiceStore = makeStore({
      selectedPilot: 1,
      mlStatus: {
        detectorMode: "classic",
        liveTune: false,
        activeModelId: "",
        models: [],
        training: { running: false, epoch: 0, totalEpochs: 0, loss: 0, valAcc: 0 },
        teacher: { ready: true, activePackId: "qwen", downloading: false, progressPct: 100, packs: [] },
      } as unknown as AppStore["mlStatus"],
      laps: [
        {
          lapId: 101,
          slotIndex: 1,
          callsign: "Pilot 1",
          lapNumber: 1,
          lapTimeSec: 14.25,
          completedAtUs: 20_000_000,
          isBestLap: false,
          sectors: [],
        },
        {
          lapId: 102,
          slotIndex: 1,
          callsign: "Pilot 1",
          lapNumber: 2,
          lapTimeSec: 11.8,
          completedAtUs: 31_800_000,
          isBestLap: true,
          sectors: [],
        },
      ],
      practiceState: {
        initialized: true,
        activeSessionId: "pack-1",
        selectedSessionId: "pack-1",
        sessions: [
          {
            sessionId: "pack-1",
            name: "Pack 1",
            active: false,
            paused: false,
            createdAt: "2026-12-13T20:00:00Z",
            pilots: [makePilot(1)],
            pilotSlots: [1],
            tags: [],
            laps: [
              {
                lapId: 101,
                slotIndex: 1,
                callsign: "Pilot 1",
                lapNumber: 1,
                lapTimeSec: 14.25,
                completedAtUs: 20_000_000,
                isBestLap: false,
                sectors: [],
              },
              {
                lapId: 102,
                slotIndex: 1,
                callsign: "Pilot 1",
                lapNumber: 2,
                lapTimeSec: 11.8,
                completedAtUs: 31_800_000,
                isBestLap: true,
                sectors: [],
              },
            ],
            crossings: [],
            breaks: [],
          },
        ],
      },
    });

    practiceStore.selectPilot(1);

    const baseMock = makeMockApiClient(practiceStore);
    const mockApi = Object.assign(baseMock.api, {
      practiceAction: async (body: Record<string, unknown>) => {
        if (body.action === "toggle_session_lap" && typeof body.lapId === "number") {
          toggledLapIds.push(body.lapId);
        }
        if (body.action === "clear_pilot_laps" && typeof body.slotIndex === "number") {
          clearedPilotSlots.push(body.slotIndex);
        }
        if (body.action === "add_session_break" && typeof body.slotIndex === "number") {
          addedBreaks.push({ slotIndex: body.slotIndex, tsUs: Number(body.timestampUs || 0) });
        }
        return { ok: true };
      },
      addBreak: async (slotIndex: number, tsUs: number) => {
        addedBreaks.push({ slotIndex, tsUs });
        return { ok: true };
      },
      labelPracticeSession: async (sid: string) => {
        autoLabeledSessions.push(sid);
        return { crossingsCount: 3, decisions: [] };
      },
      ensurePracticeSessionTrace: async () => undefined,
    }) as unknown as ApiClient;

    const reviewHost = mountHtml(`
      <div class="view is-active">
        <div data-review-mount></div>
        <div data-pilot-panel-mount></div>
      </div>
    `);
    const reviewTab = new PracticeReviewTab(
      reviewHost.querySelector<HTMLElement>("[data-review-mount]")!,
      practiceStore,
      mockApi,
      practiceStore,
      mockApi,
      "pack-1"
    );
    const pilotPanel = new PilotPanel(
      reviewHost.querySelector<HTMLElement>("[data-pilot-panel-mount]")!,
      practiceStore,
      mockApi
    );

    try {
      // Scroll down to Lap 2 in Review
      const scrollRes = (await executeRemoteUIRPC({
        requestId: "rpc-7",
        method: "ui.interact",
        params: { operation: "scroll_to", target: "Lap 2" },
      })) as UIInteractResult;
      expect(scrollRes.ok).toBe(true);

      // Scratch Lap 1 in Review
      await executeRemoteUIRPC({
        requestId: "rpc-8",
        method: "ui.interact",
        params: { operation: "click", target: "Scratch lap (L1)" },
      });
      expect(toggledLapIds).toEqual([101]);

      // Open RSSI Editor modal for Lap 2
      const openModalRes = (await executeRemoteUIRPC({
        requestId: "rpc-9",
        method: "ui.interact",
        params: { operation: "click", target: "RSSI (L2)" },
      })) as UIInteractResult;
      expect(Boolean(openModalRes.activeModal)).toBe(true);
      expect(document.querySelector(".lap-editor-backdrop") !== null).toBe(true);

      // Inside the RSSI Editor modal, click "Add Break" and "Auto-Label"
      await executeRemoteUIRPC({
        requestId: "rpc-10",
        method: "ui.interact",
        params: { operation: "click", target: "Add Break" },
      });
      expect(addedBreaks.length).toBe(1);

      await executeRemoteUIRPC({
        requestId: "rpc-11",
        method: "ui.interact",
        params: { operation: "click", target: "Auto-Label" },
      });
      expect(autoLabeledSessions).toEqual(["pack-1"]);

      // Close the RSSI Editor modal
      await executeRemoteUIRPC({
        requestId: "rpc-12",
        method: "ui.interact",
        params: { operation: "click", target: "Close" },
      });
      expect(document.querySelector(".lap-editor-backdrop")).toBe(null);

      // Click "Clear Laps" on PilotPanel -> opens ConfirmModal -> confirm "Clear Laps" in modal!
      const clearClickRes = (await executeRemoteUIRPC({
        requestId: "rpc-13",
        method: "ui.interact",
        params: { operation: "click", target: "Clear Laps" },
      })) as UIInteractResult;
      expect(clearClickRes.activeModal).toBe("Clear Pilot Laps?");

      await executeRemoteUIRPC({
        requestId: "rpc-14",
        method: "ui.interact",
        params: { operation: "click", target: "Clear Laps" },
      });
      expect(clearedPilotSlots).toEqual([1]);
    } finally {
      document.querySelectorAll(".slaprf-modal-backdrop, .confirm-modal-backdrop, .custom-select-popover").forEach((n) => n.remove());
      reviewTab.destroy();
      pilotPanel.destroy();
    }
  });

  it("never re-downloads full .rfbin session traces on live Signals crossings and merges 50 Hz frames incrementally in place", () => {
    const prevHash = location.hash;
    const store = makeStore({
      simulatorRunning: true,
      practiceState: {
        initialized: true,
        activeSessionId: "long-sim-pack",
        selectedSessionId: "long-sim-pack",
        sessions: [
          {
            sessionId: "long-sim-pack",
            name: "Long Sim Pack",
            active: true,
            paused: false,
            createdAt: "2026-12-13T20:00:00Z",
            pilots: [makePilot(1)],
            pilotSlots: [1],
            tags: [],
            laps: [],
            crossings: [],
            breaks: [],
          },
        ],
      },
    });

    // Seed initial cached .rfbin frame at t = 10s, then stream live frames spanning a full 15-min sliding window up to t = 40m
    store.setSessionTrace("long-sim-pack", [
      { timerId: 1, timestampUs: 10_000_000, rssi: [-85, -88, -88, -88] },
    ]);
    const tStartUs = 1_500_000_000; // 25m
    const tEndUs = 2_400_000_000;   // 40m (15-min continuous window in RAM, well past initial t=10s cachedMaxUs)
    store.ingestTelemetry({ timerId: 1, timestampUs: tStartUs, rssi: [-84, -88, -88, -88] });
    store.ingestTelemetry({ timerId: 1, timestampUs: tEndUs, rssi: [-32, -88, -88, -88] });

    const mock = makeMockApiClient(store);
    location.hash = "#/practice/long-sim-pack/signals";
    const host = mountHtml(`<div data-practice-sig-host></div>`);
    const view = new PracticeView(host.querySelector<HTMLElement>("[data-practice-sig-host]")!, store, mock.api);

    try {
      mock.calls.length = 0;

      // Verify O(1) in-place incremental merge on 50 Hz telemetry frames (same array reference, no full concat reallocation)
      const mergedBefore = store.sessionTraceHistoryFor("long-sim-pack", 1, true);
      const lenBefore = mergedBefore.length;
      store.ingestTelemetry({ timerId: 1, timestampUs: tEndUs + 20_000, rssi: [-35, -88, -88, -88] });
      const mergedAfter = store.sessionTraceHistoryFor("long-sim-pack", 1, true);
      expect(mergedAfter).toBe(mergedBefore);
      expect(mergedAfter.length).toBe(lenBefore + 1);

      // Emit a live gate crossing while viewing Practice -> Signals: ZERO redundant ensurePracticeSessionTrace HTTP calls!
      store.ingestCrossing({
        eventId: 500,
        gateId: 1,
        gateName: "T1",
        isStartFinish: true,
        slotIndex: 1,
        callsign: "Pilot 1",
        frequencyMhz: 5658,
        peakRssiDbm: -32,
        timestampUs: tEndUs + 10_000,
        laprfPeakHeight: 1900,
        beamwidthMs: 280,
        estimatedSpeedMph: 24,
        holdMs: 360,
        aboveEnterMs: 180,
        aboveEnterAreaDbSec: 2.1,
        passAreaDbSec: 3.2,
        passingNumber: 1,
      });

      const traceDownloads = mock.calls.filter((c) => c.method === "ensurePracticeSessionTrace");
      expect(traceDownloads.length).toBe(0);
    } finally {
      view.destroy();
      location.hash = prevHash;
    }
  });

  it("keeps the orb in thinking state across the LLM->TTS synthesis gap until audio playback begins", async () => {
    const prevSaved = window.localStorage.getItem("slaprf.backend.url");
    let resolveTTSFetch: ((res: Response) => void) | null = null;
    let triggerAudioEnded: (() => void) | null = null;

    const origPlay = HTMLMediaElement.prototype.play;
    HTMLMediaElement.prototype.play = function (this: HTMLMediaElement) {
      const audioEl = this;
      triggerAudioEnded = () => {
        audioEl.dispatchEvent(new Event("ended"));
      };
      audioEl.dispatchEvent(new Event("playing"));
      return Promise.resolve();
    };

    const fetchSpy = spyOn(window, "fetch");
    fetchSpy.mockImplementation((async (input: RequestInfo | URL, init?: RequestInit) => {
      const url = typeof input === "string" ? input : input instanceof URL ? input.toString() : input.url;
      const method = (init?.method || "GET").toUpperCase();

      if (url.endsWith("/v1/capabilities")) {
        return new Response(JSON.stringify({ portable: true, usbSerial: true, version: "test" }), {
          status: 200,
          headers: { "Content-Type": "application/json" },
        });
      }
      if (url.includes("/v1/ai/status")) {
        return new Response(
          JSON.stringify({
            supported: true,
            available: true,
            config: { enabled: true, provider: "antigravity", effort: "low", speakReplies: true },
            providers: [
              {
                id: "antigravity",
                name: "Antigravity",
                binaryName: "agy",
                installed: true,
                loggedIn: true,
                detail: "Ready",
              },
            ],
            busy: false,
          }),
          { status: 200, headers: { "Content-Type": "application/json" } }
        );
      }
      if (url.endsWith("/v1/ai/chat") && method === "POST") {
        const sse = [
          `data: ${JSON.stringify({ type: "start", provider: "antigravity", conversationId: "conv-gap" })}`,
          `data: ${JSON.stringify({ type: "delta", text: "Switched to the Track tab." })}`,
          `data: ${JSON.stringify({ type: "done", text: "Switched to the Track tab.", durationMs: 420 })}`,
          "",
        ].join("\n");
        return new Response(sse, { status: 200, headers: { "Content-Type": "text/event-stream" } });
      }
      if (url.endsWith("/v1/ai/tts") && method === "POST") {
        return await new Promise<Response>((resolve) => {
          resolveTTSFetch = resolve;
        });
      }
      return new Response("{}", { status: 200, headers: { "Content-Type": "application/json" } });
    }) as typeof window.fetch);

    try {
      window.localStorage.removeItem("slaprf.backend.url");
      await probeCapabilities();

      const audioOut = new AiAudioOutputService();
      const aiSvc = new AiAssistantService(audioOut);
      await aiSvc.refreshNow(true);

      const host = mountHtml(`<div data-drawer></div>`);
      const drawerEl = host.querySelector<HTMLElement>("[data-drawer]")!;
      const drawer = new AiAssistantDrawer(drawerEl, aiSvc);
      const micIcon = drawerEl.querySelector<HTMLElement>("[data-ai-mic-icon]")!;

      // Send voice prompt: `/v1/ai/chat` completes immediately, while `/v1/ai/tts` is still synthesizing!
      await aiSvc.sendPrompt("Go to track", { viaVoice: true });

      // Crucial regression check: chat stream is done (`busy === false`), TTS is still synthesizing (`synthesizing === true`),
      // so the orb MUST stay in thinking state (`is-busy`, mic icon hidden) and NOT drop back to idle!
      expect(aiSvc.snapshot.busy).toBe(false);
      expect(aiSvc.snapshot.audioOutput.synthesizing).toBe(true);
      expect(aiSvc.snapshot.audioOutput.speaking).toBe(false);
      expect(drawerEl.classList.contains("is-busy")).toBe(true);
      expect(drawerEl.classList.contains("is-speaking")).toBe(false);
      expect(micIcon.hidden).toBe(true);

      // Now finish TTS synthesis with a valid PCM WAV header -> playback starts -> transitions directly from thinking to speaking!
      const pcmSamples = 1600;
      const wavBuf = new ArrayBuffer(44 + pcmSamples * 2);
      const dv = new DataView(wavBuf);
      const writeAscii = (off: number, s: string) => {
        for (let i = 0; i < s.length; i++) dv.setUint8(off + i, s.charCodeAt(i));
      };
      writeAscii(0, "RIFF");
      dv.setUint32(4, 36 + pcmSamples * 2, true);
      writeAscii(8, "WAVEfmt ");
      dv.setUint32(16, 16, true);
      dv.setUint16(20, 1, true);
      dv.setUint16(22, 1, true);
      dv.setUint32(24, 8000, true);
      dv.setUint32(28, 16000, true);
      dv.setUint16(32, 2, true);
      dv.setUint16(34, 16, true);
      writeAscii(36, "data");
      dv.setUint32(40, pcmSamples * 2, true);

      expect(resolveTTSFetch !== null).toBe(true);
      resolveTTSFetch!(
        new Response(new Uint8Array(wavBuf), {
          status: 200,
          headers: { "Content-Type": "audio/wav" },
        })
      );
      await new Promise<void>((r) => window.setTimeout(r, 25));

      expect(aiSvc.snapshot.audioOutput.synthesizing).toBe(false);
      expect(aiSvc.snapshot.audioOutput.speaking).toBe(true);
      expect(drawerEl.classList.contains("is-busy")).toBe(false);
      expect(drawerEl.classList.contains("is-speaking")).toBe(true);
      expect(micIcon.hidden).toBe(true);

      // Clicking the orb while speaking MUST stop speech cleanly back to idle WITHOUT auto-starting a new recording!
      const winSR = window as unknown as { SpeechRecognition?: unknown; webkitSpeechRecognition?: unknown };
      const prevSR = winSR.SpeechRecognition;
      let recStartedCount = 0;
      winSR.SpeechRecognition = class {
        public lang = "en-US";
        public continuous = true;
        public interimResults = true;
        public maxAlternatives = 1;
        public onresult: unknown = null;
        public onerror: unknown = null;
        public onend: (() => void) | null = null;
        public start(): void {
          recStartedCount++;
        }
        public stop(): void {
          this.onend?.();
        }
        public abort(): void {}
      };
      try {
        const orbBtn = drawerEl.querySelector<HTMLButtonElement>('[data-testid="ai-orb-btn"]')!;
        orbBtn.dispatchEvent(
          new PointerEvent("pointerdown", { bubbles: true, button: 0, pointerId: 7, clientX: 20, clientY: 20 })
        );
        window.dispatchEvent(
          new PointerEvent("pointerup", { bubbles: true, button: 0, pointerId: 7, clientX: 20, clientY: 20 })
        );
        await new Promise<void>((r) => window.setTimeout(r, 15));

        expect(aiSvc.snapshot.audioOutput.speaking).toBe(false);
        expect(aiSvc.snapshot.audioOutput.synthesizing).toBe(false);
        expect(aiSvc.snapshot.listening).toBe(false);
        expect(recStartedCount).toBe(0);
        expect(drawerEl.classList.contains("is-speaking")).toBe(false);
        expect(drawerEl.classList.contains("is-busy")).toBe(false);
        expect(micIcon.hidden).toBe(false);

        // Clicking a SECOND time from idle starts recording the new question
        orbBtn.dispatchEvent(
          new PointerEvent("pointerdown", { bubbles: true, button: 0, pointerId: 8, clientX: 20, clientY: 20 })
        );
        window.dispatchEvent(
          new PointerEvent("pointerup", { bubbles: true, button: 0, pointerId: 8, clientX: 20, clientY: 20 })
        );
        expect(aiSvc.snapshot.listening).toBe(true);
        expect(recStartedCount).toBe(1);
        aiSvc.stopVoiceListening();
      } finally {
        if (prevSR === undefined) {
          delete winSR.SpeechRecognition;
        } else {
          winSR.SpeechRecognition = prevSR;
        }
      }

      drawer.destroy();
    } finally {
      HTMLMediaElement.prototype.play = origPlay;
      fetchSpy.restore();
      if (prevSaved === null) {
        window.localStorage.removeItem("slaprf.backend.url");
      } else {
        window.localStorage.setItem("slaprf.backend.url", prevSaved);
      }
      await probeCapabilities();
    }
  });

  it("dictates into the Chat Window input without auto-sending on Mic stop, and auto-stops & sends when clicking Send while recording", async () => {
    const prevSaved = window.localStorage.getItem("slaprf.backend.url");
    const winAny = window as unknown as {
      SpeechRecognition?: unknown;
      webkitSpeechRecognition?: unknown;
    };
    const origSR = winAny.SpeechRecognition;
    const origWebkitSR = winAny.webkitSpeechRecognition;

    class MockSpeechRecognition {
      public static latest: MockSpeechRecognition | null = null;
      public lang = "en-US";
      public continuous = false;
      public interimResults = false;
      public maxAlternatives = 1;
      public onresult: ((ev: unknown) => void) | null = null;
      public onerror: ((ev: unknown) => void) | null = null;
      public onend: (() => void) | null = null;

      constructor() {
        MockSpeechRecognition.latest = this;
      }
      public start(): void {}
      public stop(): void {
        this.onend?.();
      }
      public abort(): void {
        this.onend?.();
      }
      public emitTranscript(text: string, isFinal: boolean): void {
        const resultItem = Object.assign([{ transcript: text }], { isFinal, length: 1 });
        this.onresult?.({
          resultIndex: 0,
          results: Object.assign([resultItem], { length: 1 }),
        });
      }
    }

    winAny.SpeechRecognition = MockSpeechRecognition;
    winAny.webkitSpeechRecognition = MockSpeechRecognition;

    const sentPrompts: string[] = [];
    const fetchSpy = spyOn(window, "fetch");
    fetchSpy.mockImplementation((async (input: RequestInfo | URL, init?: RequestInit) => {
      const url = typeof input === "string" ? input : input instanceof URL ? input.toString() : input.url;
      const method = (init?.method || "GET").toUpperCase();

      if (url.endsWith("/v1/capabilities")) {
        return new Response(JSON.stringify({ portable: true, usbSerial: true, version: "test" }), {
          status: 200,
          headers: { "Content-Type": "application/json" },
        });
      }
      if (url.includes("/v1/ai/status")) {
        return new Response(
          JSON.stringify({
            supported: true,
            available: true,
            config: { enabled: true, provider: "antigravity", effort: "low", speakReplies: true },
            providers: [
              {
                id: "antigravity",
                name: "Antigravity",
                binaryName: "agy",
                installed: true,
                loggedIn: true,
                detail: "Ready",
              },
            ],
            busy: false,
          }),
          { status: 200, headers: { "Content-Type": "application/json" } }
        );
      }
      if (url.endsWith("/v1/ai/chat") && method === "POST") {
        const parsed = JSON.parse(String(init?.body || "{}")) as { prompt?: string };
        sentPrompts.push(parsed.prompt || "");
        const sse = [
          `data: ${JSON.stringify({ type: "start", provider: "antigravity", conversationId: "conv-dictate" })}`,
          `data: ${JSON.stringify({ type: "done", text: "Done.", durationMs: 50 })}`,
          "",
        ].join("\n");
        return new Response(sse, { status: 200, headers: { "Content-Type": "text/event-stream" } });
      }
      return new Response("{}", { status: 200, headers: { "Content-Type": "application/json" } });
    }) as typeof window.fetch);

    try {
      window.localStorage.removeItem("slaprf.backend.url");
      await probeCapabilities();

      const audioOut = new AiAudioOutputService();
      const aiSvc = new AiAssistantService(audioOut);
      await aiSvc.refreshNow(true);

      const host = mountHtml(`<div data-drawer></div>`);
      const drawerEl = host.querySelector<HTMLElement>("[data-drawer]")!;
      const drawer = new AiAssistantDrawer(drawerEl, aiSvc);

      // Open Chat Window
      drawerEl.querySelector<HTMLButtonElement>('[data-testid="ai-orb-chat-btn"]')!.click();
      const chatInput = drawerEl.querySelector<HTMLInputElement>('[data-testid="ai-drawer-input"]')!;
      const chatMicBtn = drawerEl.querySelector<HTMLButtonElement>('[data-testid="ai-chat-mic-btn"]')!;
      const chatForm = drawerEl.querySelector<HTMLFormElement>("[data-ai-composer]")!;

      // Flow 1: Start recording in Chat Window -> speak -> click Mic icon again -> stops recording WITHOUT sending, text stays in box!
      chatMicBtn.click();
      expect(aiSvc.snapshot.listening).toBe(true);
      MockSpeechRecognition.latest!.emitTranscript("Swap Ramon and OneEye", true);
      expect(chatInput.value).toBe("Swap Ramon and OneEye");
      expect(sentPrompts.length).toBe(0);

      chatMicBtn.click();
      expect(aiSvc.snapshot.listening).toBe(false);
      expect(sentPrompts.length).toBe(0);
      expect(chatInput.value).toBe("Swap Ramon and OneEye");

      // Only sends when the user explicitly submits / clicks Send
      chatForm.dispatchEvent(new Event("submit", { bubbles: true, cancelable: true }));
      await new Promise<void>((r) => window.setTimeout(r, 20));
      expect(sentPrompts).toEqual(["Swap Ramon and OneEye"]);
      expect(chatInput.value).toBe("");

      // Flow 2: Start recording in Chat Window -> speak -> click Send directly WITHOUT stopping Mic first -> auto-stops & sends!
      chatMicBtn.click();
      expect(aiSvc.snapshot.listening).toBe(true);
      MockSpeechRecognition.latest!.emitTranscript("Start the heat", false);
      expect(chatInput.value).toBe("Start the heat");

      chatForm.dispatchEvent(new Event("submit", { bubbles: true, cancelable: true }));
      await new Promise<void>((r) => window.setTimeout(r, 20));
      expect(aiSvc.snapshot.listening).toBe(false);
      expect(chatInput.value).toBe("");
      expect(sentPrompts).toEqual(["Swap Ramon and OneEye", "Start the heat"]);

      // Flow 3: Full-screen Lap RSSI Editor modal (.slaprf-modal-backdrop.lap-editor-backdrop) opens:
      // AI Assistant orb AND chat window MUST stay hit-testable on top (z-index > modal) and Escape inside AI Assistant must not close the modal!
      aiSvc.closeDrawer();
      const modalBackdrop = document.createElement("div");
      modalBackdrop.className = "slaprf-modal-backdrop lap-editor-backdrop is-entered";
      modalBackdrop.innerHTML = `<div class="slaprf-modal card rc-modal-xl lap-editor-modal"><h3>Lap RSSI Editor</h3></div>`;
      let modalClosedByEsc = false;
      const onModalKeyDown = (ev: KeyboardEvent) => {
        if (ev.key === "Escape") {
          modalClosedByEsc = true;
        }
      };
      window.addEventListener("keydown", onModalKeyDown, true);
      document.body.appendChild(modalBackdrop);

      try {
        const orbZ = Number(window.getComputedStyle(drawerEl).zIndex);
        const modalZ = Number(window.getComputedStyle(modalBackdrop).zIndex);
        expect(orbZ > modalZ).toBe(true);

        const orbBtn = drawerEl.querySelector<HTMLButtonElement>('[data-testid="ai-orb-btn"]')!;
        const orbRect = orbBtn.getBoundingClientRect();
        const hitAtOrb = document.elementFromPoint(
          orbRect.left + orbRect.width * 0.5,
          orbRect.top + orbRect.height * 0.5
        );
        expect(hitAtOrb !== null && drawerEl.contains(hitAtOrb)).toBe(true);

        // Open Chat Window on top of the RSSI modal -> hit-test hits chat window, and Escape while focused inside chat closes chat without closing modal!
        aiSvc.openDrawer();
        chatInput.focus();
        const inputRect = chatInput.getBoundingClientRect();
        const hitAtInput = document.elementFromPoint(
          inputRect.left + inputRect.width * 0.5,
          inputRect.top + inputRect.height * 0.5
        );
        expect(hitAtInput === chatInput).toBe(true);

        chatInput.dispatchEvent(new KeyboardEvent("keydown", { key: "Escape", bubbles: true, cancelable: true }));
        expect(aiSvc.snapshot.drawerOpen).toBe(false);
        expect(modalClosedByEsc).toBe(false);
      } finally {
        window.removeEventListener("keydown", onModalKeyDown, true);
        modalBackdrop.remove();
      }

      drawer.destroy();
    } finally {
      winAny.SpeechRecognition = origSR;
      winAny.webkitSpeechRecognition = origWebkitSR;
      fetchSpy.restore();
      if (prevSaved === null) {
        window.localStorage.removeItem("slaprf.backend.url");
      } else {
        window.localStorage.setItem("slaprf.backend.url", prevSaved);
      }
      await probeCapabilities();
    }
  });

  it("keeps AI Assistant WebAudio speech playing uninterrupted when Announcer fires countdown & start_horn beeps and preserves post-tool sentences", async () => {
    const prevSaved = window.localStorage.getItem("slaprf.backend.url");
    let createdContexts = 0;
    class RunningTestAudioContext {
      public state: AudioContextState = "running";
      public currentTime = 0;
      public destination = {} as AudioDestinationNode;
      public sinkId = "";
      constructor() {
        createdContexts++;
      }
      public async resume(): Promise<void> {
        this.state = "running";
      }
      public async suspend(): Promise<void> {
        this.state = "suspended";
      }
      public async close(): Promise<void> {
        this.state = "closed";
      }
      public async setSinkId(id: string): Promise<void> {
        this.sinkId = id;
      }
      public async decodeAudioData(): Promise<AudioBuffer> {
        const samples = new Float32Array(2400);
        samples.fill(0.25);
        return {
          length: samples.length,
          duration: 0.3,
          sampleRate: 8000,
          numberOfChannels: 1,
          getChannelData: () => samples,
          copyFromChannel: () => {},
          copyToChannel: () => {},
        } as unknown as AudioBuffer;
      }
      public createBufferSource(): AudioBufferSourceNode {
        const src = {
          buffer: null as AudioBuffer | null,
          onended: null as (() => void) | null,
          timer: 0,
          connect: () => src,
          disconnect: () => {},
          start: () => {
            src.timer = window.setTimeout(() => {
              src.onended?.();
            }, 180);
          },
          stop: () => {
            if (src.timer) window.clearTimeout(src.timer);
          },
        };
        return src as unknown as AudioBufferSourceNode;
      }
      public createOscillator() {
        const osc = {
          type: "sine",
          frequency: { value: 440, setValueAtTime: () => {} },
          connect: () => osc,
          start: () => {},
          stop: () => {},
        };
        return osc;
      }
      public createGain() {
        const g = {
          gain: {
            value: 1,
            setValueAtTime: () => {},
            linearRampToValueAtTime: () => {},
            exponentialRampToValueAtTime: () => {},
          },
          connect: () => g,
        };
        return g;
      }
      public createBiquadFilter() {
        const f = {
          type: "lowpass",
          frequency: { value: 2000, setValueAtTime: () => {} },
          connect: () => f,
        };
        return f;
      }
    }
    const audioCtxSpy = spyOn(window, "AudioContext");
    audioCtxSpy.mockImplementation(() => new RunningTestAudioContext() as unknown as AudioContext);

    const store = new AppStore();
    const announcer = new Announcer(store);
    announcer.update({ enabled: true });
    announcer.wakeAudio();

    const spokenSentences: string[] = [];
    // Build a 320ms 8kHz PCM WAV so WebAudio BufferSource stays actively playing while start_horn fires
    const pcmSamples = 2560;
    const wavBuf = new ArrayBuffer(44 + pcmSamples * 2);
    const dv = new DataView(wavBuf);
    const writeAscii = (off: number, s: string) => {
      for (let i = 0; i < s.length; i++) dv.setUint8(off + i, s.charCodeAt(i));
    };
    writeAscii(0, "RIFF");
    dv.setUint32(4, 36 + pcmSamples * 2, true);
    writeAscii(8, "WAVEfmt ");
    dv.setUint32(16, 16, true);
    dv.setUint16(20, 1, true);
    dv.setUint16(22, 1, true);
    dv.setUint32(24, 8000, true);
    dv.setUint32(28, 16000, true);
    dv.setUint16(32, 2, true);
    dv.setUint16(34, 16, true);
    writeAscii(36, "data");
    dv.setUint32(40, pcmSamples * 2, true);

    const fetchSpy = spyOn(window, "fetch");
    fetchSpy.mockImplementation((async (input: RequestInfo | URL, init?: RequestInit) => {
      const url = typeof input === "string" ? input : input instanceof URL ? input.toString() : input.url;
      const method = (init?.method || "GET").toUpperCase();

      if (url.endsWith("/v1/capabilities")) {
        return new Response(JSON.stringify({ portable: true, usbSerial: true, version: "test" }), {
          status: 200,
          headers: { "Content-Type": "application/json" },
        });
      }
      if (url.includes("/v1/ai/status")) {
        return new Response(
          JSON.stringify({
            supported: true,
            available: true,
            config: { enabled: true, provider: "antigravity", effort: "low", speakReplies: true },
            providers: [
              {
                id: "antigravity",
                name: "Antigravity",
                binaryName: "agy",
                installed: true,
                loggedIn: true,
                detail: "Ready",
              },
            ],
            busy: false,
          }),
          { status: 200, headers: { "Content-Type": "application/json" } }
        );
      }
      if (url.endsWith("/v1/ai/chat") && method === "POST") {
        // Simulate pre-tool sentence -> race_control_heat tool -> post-tool sentence -> `done` with shorter post-tool text
        const sse = [
          `data: ${JSON.stringify({ type: "start", provider: "antigravity", conversationId: "conv-horn" })}`,
          `data: ${JSON.stringify({ type: "delta", text: "Switching to the Run tab and starting Heat 2.\n\n" })}`,
          `data: ${JSON.stringify({ type: "tool_start", provider: "antigravity", tool: "race_control_heat" })}`,
          `data: ${JSON.stringify({ type: "tool_done", provider: "antigravity", tool: "race_control_heat", durationMs: 40 })}`,
          `data: ${JSON.stringify({ type: "delta", text: "Heat 2 countdown is underway!" })}`,
          `data: ${JSON.stringify({ type: "done", text: "Heat 2 countdown is underway!", durationMs: 220 })}`,
          "",
        ].join("\n");
        return new Response(sse, { status: 200, headers: { "Content-Type": "text/event-stream" } });
      }
      if (url.endsWith("/v1/ai/tts") && method === "POST") {
        const body = JSON.parse(String(init?.body || "{}")) as { text?: string };
        spokenSentences.push(body.text || "");
        return new Response(new Uint8Array(wavBuf.slice(0)), {
          status: 200,
          headers: { "Content-Type": "audio/wav" },
        });
      }
      return new Response("{}", { status: 200, headers: { "Content-Type": "application/json" } });
    }) as typeof window.fetch);

    try {
      window.localStorage.removeItem("slaprf.backend.url");
      await probeCapabilities();

      const audioOut = new AiAudioOutputService();
      const aiSvc = new AiAssistantService(audioOut);
      await aiSvc.refreshNow(true);

      await aiSvc.sendPrompt("Go to Run and start the next heat", { viaVoice: true });
      await new Promise<void>((r) => window.setTimeout(r, 40));

      // Both pre-tool AND post-tool sentences must be queued & synthesized (done event never truncates pre-tool text!)
      expect(spokenSentences).toEqual([
        "Switching to the Run tab and starting Heat 2.",
        "Heat 2 countdown is underway!",
      ]);
      expect(aiSvc.snapshot.audioOutput.speaking).toBe(true);

      // Fire countdown_start + start_horn (Announcer.clear() + playLongStartBeep()) mid-speech!
      store.ingestRace(makeRaceState({ lifecycle: "active" }), null, { kind: "countdown_start" });
      store.ingestRace(makeRaceState({ lifecycle: "active" }), null, { kind: "start_horn" });

      // AI Assistant and Announcer use two separate independent AudioContext instances, and AI speech stays uninterrupted!
      expect(createdContexts >= 2).toBe(true);
      expect(aiSvc.snapshot.audioOutput.speaking).toBe(true);

      audioOut.stopSpeaking();
      announcer.stop();
    } finally {
      audioCtxSpy.restore();
      fetchSpy.restore();
      if (prevSaved === null) {
        window.localStorage.removeItem("slaprf.backend.url");
      } else {
        window.localStorage.setItem("slaprf.backend.url", prevSaved);
      }
      await probeCapabilities();
    }
  });

  it("renders separate Gemini and Claude settings boxes with per-provider model/effort controls and active backend chooser", async () => {
    const prevSaved = window.localStorage.getItem("slaprf.backend.url");
    let aiEnabled = true;
    let claudeLoggedIn = false;
    let codexInstalled = false;
    let codexLoggedIn = false;
    let activeProvider: "antigravity" | "claude" | "codex" = "antigravity";
    const providerSettings: Record<
      "antigravity" | "claude" | "codex",
      { model?: string; effort?: string; fallbackModel?: string }
    > = {
      antigravity: { model: "gemini-4-hydrogen", effort: "low" },
      claude: { model: "sonnet", effort: "medium", fallbackModel: "" },
      codex: { model: "gpt-6-luna", effort: "low" },
    };
    let loginTriggeredFor = "";

    const buildStatus = () => ({
      supported: true,
      available: true,
      config: {
        enabled: aiEnabled,
        provider: activeProvider,
        model: providerSettings[activeProvider].model,
        effort: providerSettings[activeProvider].effort,
        speakReplies: true,
        providerSettings,
      },
      providers: [
        {
          id: "antigravity",
          name: "Gemini",
          binaryName: "agy",
          installed: true,
          loggedIn: true,
          account: "miguel.localhost@gmail.com",
          version: "agy 1.5.30",
          detail: "Signed in as miguel.localhost@gmail.com.",
          models: [
            { id: "", label: "Automatic (Default)" },
            { id: "gemini-4-hydrogen", label: "Gemini 4 Hydrogen" },
            { id: "gemini-4-neon", label: "Gemini 4 Neon" },
          ],
          efforts: ["low", "medium", "high", "xhigh"],
        },
        {
          id: "claude",
          name: "Claude",
          binaryName: "claude",
          installed: true,
          loggedIn: claudeLoggedIn,
          account: claudeLoggedIn ? "miguel@claude.ai" : "",
          version: "2.1.345 (Claude Code)",
          detail: claudeLoggedIn ? "Signed in as miguel@claude.ai." : "Detected on this machine.",
          models: [
            { id: "", label: "Automatic (Default)" },
            { id: "sonnet", label: "Claude Sonnet (Latest)" },
            { id: "claude-opus-5-5", label: "Claude Opus 5.5" },
          ],
          efforts: ["low", "medium", "high", "xhigh", "max"],
          fallbackModels: [
            { id: "", label: "None" },
            { id: "haiku", label: "Claude Haiku" },
          ],
        },
        {
          id: "codex",
          name: "Codex",
          binaryName: "codex",
          installed: codexInstalled,
          loggedIn: codexInstalled && codexLoggedIn,
          account: codexInstalled && codexLoggedIn ? "ChatGPT" : "",
          version: codexInstalled ? "codex-cli 0.177.4" : "",
          detail: codexInstalled && codexLoggedIn ? "Signed in via ChatGPT." : "Not signed in.",
          models: [
            { id: "", label: "Automatic (Default)" },
            { id: "gpt-6-luna", label: "GPT-6-Luna" },
          ],
          efforts: ["low", "medium", "high", "xhigh", "max"],
        },
      ],
      busy: false,
    });

    const fetchSpy = spyOn(window, "fetch");
    fetchSpy.mockImplementation((async (input: RequestInfo | URL, init?: RequestInit) => {
      const url = typeof input === "string" ? input : input instanceof URL ? input.toString() : input.url;
      const method = (init?.method || "GET").toUpperCase();
      if (url.endsWith("/v1/capabilities")) {
        return new Response(
          JSON.stringify({
            portable: true,
            version: "0.0.16",
            hostname: "macbook-pro",
            storageBackend: "bbolt",
            nativeEngine: true,
            nativeUsb: true,
          }),
          { status: 200, headers: { "Content-Type": "application/json" } }
        );
      }
      if (url.includes("/v1/ai/status")) {
        return new Response(JSON.stringify(buildStatus()), {
          status: 200,
          headers: { "Content-Type": "application/json" },
        });
      }
      if (url.endsWith("/v1/ai/config") && method === "PUT") {
        const body = JSON.parse(String(init?.body || "{}")) as {
          enabled?: boolean;
          provider?: "antigravity" | "claude" | "codex";
          providerSettings?: Record<
            "antigravity" | "claude" | "codex",
            { model?: string; effort?: string; fallbackModel?: string }
          >;
        };
        if (typeof body.enabled === "boolean") {
          aiEnabled = body.enabled;
        }
        if (body.provider) {
          activeProvider = body.provider;
        }
        if (body.providerSettings) {
          for (const k of ["antigravity", "claude", "codex"] as const) {
            if (body.providerSettings[k]) {
              providerSettings[k] = { ...providerSettings[k], ...body.providerSettings[k] };
            }
          }
        }
        return new Response(JSON.stringify(buildStatus()), {
          status: 200,
          headers: { "Content-Type": "application/json" },
        });
      }
      if (url.endsWith("/v1/ai/providers/claude:login") && method === "POST") {
        loginTriggeredFor = "claude";
        claudeLoggedIn = true;
        return new Response(JSON.stringify({ ok: true, provider: "claude", loggedIn: true }), {
          status: 200,
          headers: { "Content-Type": "application/json" },
        });
      }
      if (url.endsWith("/v1/ai/providers/claude:logout") && method === "POST") {
        claudeLoggedIn = false;
        return new Response(JSON.stringify(buildStatus()), {
          status: 200,
          headers: { "Content-Type": "application/json" },
        });
      }
      return new Response("{}", { status: 200, headers: { "Content-Type": "application/json" } });
    }) as typeof window.fetch);

    try {
      window.localStorage.removeItem("slaprf.backend.url");
      await probeCapabilities();

      const aiSvc = new AiAssistantService();
      await aiSvc.refreshNow(true);

      const store = makeStore();
      const api = makeMockApiClient() as unknown as ApiClient;
      const announcer = new Announcer(store);
      const host = mountHtml(`<div data-setup></div><div data-drawer></div>`);
      const setupView = new SetupView(
        host.querySelector<HTMLElement>("[data-setup]")!,
        store,
        api,
        announcer,
        aiSvc
      );
      const drawerEl = host.querySelector<HTMLElement>("[data-drawer]")!;
      const drawer = new AiAssistantDrawer(drawerEl, aiSvc);

      // AI Assistant and MCP server are two distinct top-level `.settings-section` blocks
      const aiSection = host.querySelector<HTMLElement>('[data-section-anchor="ai-assistant"]')!;
      const mcpSection = host.querySelector<HTMLElement>('[data-section-anchor="mcp"]')!;
      expect(aiSection !== null).toBe(true);
      expect(mcpSection !== null).toBe(true);
      expect(host.querySelector('[data-section-anchor="ai-mcp"]')).toBe(null);
      expect(aiSection.querySelector("h2")?.textContent).toBe("AI Assistant");
      expect(mcpSection.querySelector("h2")?.textContent).toBe("MCP server");
      expect(aiSection.style.display).toBe("");
      expect(mcpSection.style.display).toBe("");

      // AI Assistant section renders AI Assistant card + ONLY the selected provider (Gemini), while MCP control renders Native MCP card
      const aiCards = Array.from(aiSection.querySelectorAll('[data-slot="ai-assistant"] .card'));
      expect(aiCards.length).toBe(2);
      expect(aiCards[0].getAttribute("data-testid")).toBe("inapp-ai-settings-section");
      expect(aiCards[1].getAttribute("data-testid")).toBe("ai-provider-card-antigravity");
      expect(
        aiSection.querySelector('[data-testid="ai-provider-logout-antigravity"]') !== null
      ).toBe(true);
      expect(aiSection.querySelector('[data-testid="mcp-settings-card"]')).toBe(null);
      expect(mcpSection.querySelector('[data-testid="mcp-settings-card"]') !== null).toBe(true);
      expect(host.querySelector('[data-testid="ai-provider-card-claude"]')).toBe(null);

      // Active AI backend chooser shows ONLY detected providers (Codex is NOT installed yet -> NO Codex option!)
      expect(host.querySelector('[data-testid="ai-provider-option-antigravity"]') !== null).toBe(true);
      expect(host.querySelector('[data-testid="ai-provider-option-claude"]') !== null).toBe(true);
      expect(host.querySelector('[data-testid="ai-provider-option-codex"]')).toBe(null);

      // Gemini is signed in -> floating orb shows normal microphone icon (NOT cut off)
      expect(drawerEl.classList.contains("is-provider-cutoff")).toBe(false);
      expect(drawerEl.querySelector("[data-ai-mic-icon] line")).toBe(null);

      // Select Gemini 4 Neon + High effort inside the Gemini box
      const geminiModelSel = host.querySelector<HTMLSelectElement>(
        '[data-testid="ai-provider-model-antigravity"]'
      )!;
      geminiModelSel.value = "gemini-4-neon";
      geminiModelSel.dispatchEvent(new Event("change", { bubbles: true }));
      await new Promise<void>((r) => window.setTimeout(r, 10));
      expect(providerSettings.antigravity.model).toBe("gemini-4-neon");

      host
        .querySelector<HTMLButtonElement>('[data-testid="ai-provider-effort-antigravity-high"]')!
        .click();
      await new Promise<void>((r) => window.setTimeout(r, 10));
      expect(providerSettings.antigravity.effort).toBe("high");

      // Switch chooser to Claude (currently NOT signed in):
      // 1) Gemini box disappears and ONLY the Claude box renders with `Sign in with Claude`
      // 2) Floating orb shows strikethrough microphone (`is-provider-cutoff` + `<line x1="2" y1="2" x2="22" y2="22">`)
      host.querySelector<HTMLButtonElement>('[data-testid="ai-provider-option-claude"]')!.click();
      await new Promise<void>((r) => window.setTimeout(r, 10));
      expect(host.querySelector('[data-testid="ai-provider-card-antigravity"]')).toBe(null);
      expect(host.querySelector('[data-testid="ai-provider-card-claude"]') !== null).toBe(true);
      expect(drawerEl.classList.contains("is-provider-cutoff")).toBe(true);
      expect(drawerEl.querySelector("[data-ai-mic-icon] line") !== null).toBe(true);

      // Switching back to Gemini immediately restores the normal microphone icon
      host.querySelector<HTMLButtonElement>('[data-testid="ai-provider-option-antigravity"]')!.click();
      await new Promise<void>((r) => window.setTimeout(r, 10));
      expect(drawerEl.classList.contains("is-provider-cutoff")).toBe(false);
      expect(drawerEl.querySelector("[data-ai-mic-icon] line")).toBe(null);

      // Switch back to Claude, configure Claude Opus 5.5, and click `Sign in with Claude`
      host.querySelector<HTMLButtonElement>('[data-testid="ai-provider-option-claude"]')!.click();
      await new Promise<void>((r) => window.setTimeout(r, 10));
      const claudeModelSel = host.querySelector<HTMLSelectElement>(
        '[data-testid="ai-provider-model-claude"]'
      )!;
      claudeModelSel.value = "claude-opus-5-5";
      claudeModelSel.dispatchEvent(new Event("change", { bubbles: true }));
      await new Promise<void>((r) => window.setTimeout(r, 10));
      expect(providerSettings.claude.model).toBe("claude-opus-5-5");
      expect(providerSettings.antigravity.model).toBe("gemini-4-neon");

      const loginBtn = host.querySelector<HTMLButtonElement>(
        '[data-testid="ai-provider-login-claude"]'
      )!;
      expect(loginBtn !== null).toBe(true);
      loginBtn.click();
      await new Promise<void>((r) => window.setTimeout(r, 20));
      expect(loginTriggeredFor).toBe("claude");
      expect(host.querySelector('[data-testid="ai-provider-badge-claude"]')?.textContent).toBe(
        "Active"
      );
      expect(host.querySelector('[data-testid="ai-provider-logout-claude"]') !== null).toBe(true);
      expect(drawerEl.classList.contains("is-provider-cutoff")).toBe(false);

      // Click `Sign out` inside the Claude box -> calls POST /v1/ai/providers/claude:logout, flips to `Sign in with Claude`, and cuts off mic orb!
      host.querySelector<HTMLButtonElement>('[data-testid="ai-provider-logout-claude"]')!.click();
      await new Promise<void>((r) => window.setTimeout(r, 20));
      expect(claudeLoggedIn).toBe(false);
      expect(aiSvc.snapshot.config.provider).toBe("claude");
      expect(host.querySelector('[data-testid="ai-provider-logout-claude"]')).toBe(null);
      expect(host.querySelector('[data-testid="ai-provider-login-claude"]') !== null).toBe(true);
      expect(drawerEl.classList.contains("is-provider-cutoff")).toBe(true);

      // Toggling AI Assistant OFF hides the selected provider box and sub-options; toggling ON restores it
      const enableToggle = host.querySelector<HTMLInputElement>(
        '[data-testid="inapp-ai-enable-toggle"]'
      )!;
      enableToggle.checked = false;
      enableToggle.dispatchEvent(new Event("change", { bubbles: true }));
      await new Promise<void>((r) => window.setTimeout(r, 10));
      expect(host.querySelector('[data-testid="ai-provider-card-claude"]')).toBe(null);
      expect(host.querySelector('[data-testid="ai-provider-option-antigravity"]')).toBe(null);
      expect(host.querySelector('[data-testid="inapp-ai-speak-toggle"]')).toBe(null);
      expect(host.querySelector('[data-testid="inapp-ai-settings-section"]') !== null).toBe(true);
      expect(mcpSection.querySelector('[data-testid="mcp-settings-card"]') !== null).toBe(true);

      const reEnableToggle = host.querySelector<HTMLInputElement>(
        '[data-testid="inapp-ai-enable-toggle"]'
      )!;
      reEnableToggle.checked = true;
      reEnableToggle.dispatchEvent(new Event("change", { bubbles: true }));
      await new Promise<void>((r) => window.setTimeout(r, 10));
      expect(host.querySelector('[data-testid="ai-provider-card-claude"]') !== null).toBe(true);

      // Detect Codex signed in -> switch to Codex -> Active + Sign out; then simulate external Codex logout -> refresh detects logout, shows Sign in with Codex & strikethrough mic!
      codexInstalled = true;
      codexLoggedIn = true;
      await aiSvc.refreshNow(true);
      expect(host.querySelector('[data-testid="ai-provider-option-codex"]') !== null).toBe(true);
      expect(host.querySelector('[data-testid="ai-provider-card-codex"]')).toBe(null);

      host.querySelector<HTMLButtonElement>('[data-testid="ai-provider-option-codex"]')!.click();
      await new Promise<void>((r) => window.setTimeout(r, 10));
      expect(host.querySelector('[data-testid="ai-provider-card-claude"]')).toBe(null);
      expect(host.querySelector('[data-testid="ai-provider-card-codex"]') !== null).toBe(true);
      expect(host.querySelector('[data-testid="ai-provider-badge-codex"]')?.textContent).toBe(
        "Active"
      );
      expect(host.querySelector('[data-testid="ai-provider-logout-codex"]') !== null).toBe(true);
      expect(drawerEl.classList.contains("is-provider-cutoff")).toBe(false);

      // User logs out of Codex externally and refreshes Settings
      codexLoggedIn = false;
      await aiSvc.refreshNow(false);
      expect(aiSvc.snapshot.config.provider).toBe("codex");
      expect(host.querySelector('[data-testid="ai-provider-login-codex"]') !== null).toBe(true);
      expect(drawerEl.classList.contains("is-provider-cutoff")).toBe(true);
      expect(drawerEl.querySelector("[data-ai-mic-icon] line") !== null).toBe(true);

      drawer.destroy();
      setupView.destroy();
    } finally {
      fetchSpy.restore();
      if (prevSaved === null) {
        window.localStorage.removeItem("slaprf.backend.url");
      } else {
        window.localStorage.setItem("slaprf.backend.url", prevSaved);
      }
      await probeCapabilities();
    }
  });

  it("toggles local MCP server Running/Stopped and connects/disconnects detected desktop AI apps in one click", async () => {
    const prevSaved = window.localStorage.getItem("slaprf.backend.url");
    let mcpEnabled = true;
    let claudeCodeConnected = true;
    let claudeDesktopConnected = false;

    const buildMcpStatus = () => ({
      enabled: mcpEnabled,
      endpoint: "http://127.0.0.1:8090/mcp",
      toolCount: 41,
      clients: [
        {
          id: "antigravity",
          name: "Antigravity",
          transport: "http",
          installed: true,
          connected: true,
          detail: "Connected over Streamable HTTP (/mcp).",
        },
        {
          id: "claude-code",
          name: "Claude Code",
          transport: "http",
          installed: true,
          connected: claudeCodeConnected,
          detail: claudeCodeConnected
            ? "Connected over Streamable HTTP (/mcp)."
            : "Connects over Streamable HTTP (/mcp).",
        },
        {
          id: "claude-desktop",
          name: "Claude Desktop",
          transport: "stdio",
          installed: true,
          connected: claudeDesktopConnected,
          detail: claudeDesktopConnected
            ? "Connected via local stdio bridge · Set Always allow in Claude Settings → Connectors."
            : "Connects via local stdio bridge (slaprf mcp).",
          needsRestart: true,
        },
        {
          id: "codex",
          name: "OpenAI Codex",
          transport: "http",
          installed: false,
          connected: false,
          detail: "Connects over Streamable HTTP (/mcp).",
        },
      ],
    });

    const fetchSpy = spyOn(window, "fetch");
    fetchSpy.mockImplementation((async (input: RequestInfo | URL, init?: RequestInit) => {
      const url = typeof input === "string" ? input : input instanceof URL ? input.toString() : input.url;
      const method = (init?.method || "GET").toUpperCase();
      if (url.endsWith("/v1/capabilities")) {
        return new Response(
          JSON.stringify({
            portable: true,
            version: "v2.5.0",
            hostname: "race-desk",
            storageBackend: "bbolt",
            nativeEngine: true,
            nativeUsb: true,
          }),
          { status: 200, headers: { "Content-Type": "application/json" } }
        );
      }
      if (url.endsWith("/v1/mcp/status")) {
        return new Response(JSON.stringify(buildMcpStatus()), {
          status: 200,
          headers: { "Content-Type": "application/json" },
        });
      }
      if (url.endsWith("/v1/mcp/config") && method === "PUT") {
        const body = JSON.parse(String(init?.body || "{}")) as { enabled?: boolean };
        mcpEnabled = Boolean(body.enabled);
        return new Response(JSON.stringify(buildMcpStatus()), {
          status: 200,
          headers: { "Content-Type": "application/json" },
        });
      }
      if (url.endsWith("/v1/mcp/clients/claude-desktop:connect") && method === "POST") {
        claudeDesktopConnected = true;
        return new Response(JSON.stringify(buildMcpStatus()), {
          status: 200,
          headers: { "Content-Type": "application/json" },
        });
      }
      if (url.endsWith("/v1/mcp/clients/claude-code:disconnect") && method === "POST") {
        claudeCodeConnected = false;
        return new Response(JSON.stringify(buildMcpStatus()), {
          status: 200,
          headers: { "Content-Type": "application/json" },
        });
      }
      return new Response("{}", { status: 200, headers: { "Content-Type": "application/json" } });
    }) as typeof window.fetch);

    try {
      window.localStorage.removeItem("slaprf.backend.url");
      await probeCapabilities();

      const host = mountHtml(`<div data-mcp></div>`);
      const card = new McpSettingsCard(host.querySelector<HTMLElement>("[data-mcp]")!);
      await card.refresh();

      // Only installed apps render (Codex is not installed -> omitted)
      expect(host.querySelector('[data-testid="mcp-client-row-antigravity"]') !== null).toBe(true);
      expect(host.querySelector('[data-testid="mcp-client-row-claude-code"]') !== null).toBe(true);
      expect(host.querySelector('[data-testid="mcp-client-row-claude-desktop"]') !== null).toBe(true);
      expect(host.querySelector('[data-testid="mcp-client-row-codex"]')).toBe(null);

      // Connect Claude Desktop -> flips to Connected + Disconnect button + Restart hint
      host.querySelector<HTMLButtonElement>('[data-testid="mcp-client-connect-claude-desktop"]')!.click();
      await new Promise<void>((r) => window.setTimeout(r, 20));
      expect(host.querySelector('[data-testid="mcp-client-badge-claude-desktop"]')?.textContent).toBe(
        "Connected"
      );
      expect(host.querySelector('[data-testid="mcp-client-disconnect-claude-desktop"]') !== null).toBe(
        true
      );
      expect(host.textContent?.includes("Restart Claude Desktop to apply")).toBe(true);

      // Disconnect Claude Code -> flips to Not connected + Connect button
      host.querySelector<HTMLButtonElement>('[data-testid="mcp-client-disconnect-claude-code"]')!.click();
      await new Promise<void>((r) => window.setTimeout(r, 20));
      expect(host.querySelector('[data-testid="mcp-client-badge-claude-code"]')?.textContent).toBe(
        "Not connected"
      );
      expect(host.querySelector('[data-testid="mcp-client-connect-claude-code"]') !== null).toBe(true);

      // Stop Local MCP server -> badge becomes Stopped and endpoint row hides
      const toggle = host.querySelector<HTMLInputElement>('[data-testid="mcp-server-enable-toggle"]')!;
      toggle.checked = false;
      toggle.dispatchEvent(new Event("change", { bubbles: true }));
      await new Promise<void>((r) => window.setTimeout(r, 20));
      expect(host.querySelector('[data-testid="native-mcp-status-badge"]')?.textContent).toBe("Stopped");
      expect(host.querySelector('[data-testid="mcp-endpoint-row"]')).toBe(null);

      card.destroy();
    } finally {
      fetchSpy.restore();
      if (prevSaved === null) {
        window.localStorage.removeItem("slaprf.backend.url");
      } else {
        window.localStorage.setItem("slaprf.backend.url", prevSaved);
      }
      await probeCapabilities();
    }
  });

  it("hides both AI Assistant and MCP server Settings sections on mobile hosts (Android / iOS)", async () => {
    const prevSaved = window.localStorage.getItem("slaprf.backend.url");
    const winAny = window as unknown as { SlapRFAndroid?: Record<string, unknown> };
    const prevBridge = winAny.SlapRFAndroid;

    let serverMcpEndpoint = false;
    const fetchSpy = spyOn(window, "fetch");
    fetchSpy.mockImplementation((async (input: RequestInfo | URL) => {
      const url = typeof input === "string" ? input : input instanceof URL ? input.toString() : input.url;
      if (url.endsWith("/v1/capabilities")) {
        return new Response(
          JSON.stringify({
            portable: true,
            version: "v2.5.0",
            hostname: "android-host",
            storageBackend: "bbolt",
            nativeEngine: true,
            nativeUsb: true,
            mcpEndpoint: serverMcpEndpoint,
          }),
          { status: 200, headers: { "Content-Type": "application/json" } }
        );
      }
      return new Response("{}", { status: 200, headers: { "Content-Type": "application/json" } });
    }) as typeof window.fetch);

    try {
      // Case 1: Connecting to an Android/iOS server (`mcpEndpoint: false`) -> hides both sections even without JS bridge
      window.localStorage.removeItem("slaprf.backend.url");
      await probeCapabilities();

      const aiSvc = new AiAssistantService();
      await aiSvc.refreshNow(true);

      const store = makeStore();
      const api = makeMockApiClient() as unknown as ApiClient;
      const announcer = new Announcer(store);
      const host = mountHtml(`<div data-setup></div>`);
      const setupView = new SetupView(
        host.querySelector<HTMLElement>("[data-setup]")!,
        store,
        api,
        announcer,
        aiSvc
      );

      const aiSection = host.querySelector<HTMLElement>('[data-section-anchor="ai-assistant"]')!;
      const mcpSection = host.querySelector<HTMLElement>('[data-section-anchor="mcp"]')!;
      expect(aiSection.style.display).toBe("none");
      expect(mcpSection.style.display).toBe("none");
      expect(mcpSection.querySelector('[data-testid="mcp-settings-card"]')).toBe(null);

      // Case 2: Mobile WebView (`SlapRFAndroid.isAndroidApp() === true`) connected to a server with `mcpEndpoint: true` -> still hidden!
      serverMcpEndpoint = true;
      winAny.SlapRFAndroid = {
        isAndroidApp: () => true,
        speak: () => undefined,
        stopSpeech: () => undefined,
        isSpeaking: () => false,
        setKeepScreenOn: () => undefined,
        setThemeMode: () => undefined,
        getLanStatusJson: () => JSON.stringify({ enabled: false, port: 0, urls: [] }),
        setLanEnabled: () => JSON.stringify({ enabled: false, port: 0, urls: [] }),
        saveBase64File: () => undefined,
      };
      await probeCapabilities();
      expect(aiSection.style.display).toBe("none");
      expect(mcpSection.style.display).toBe("none");

      setupView.destroy();
    } finally {
      if (prevBridge === undefined) {
        delete winAny.SlapRFAndroid;
      } else {
        winAny.SlapRFAndroid = prevBridge;
      }
      fetchSpy.restore();
      if (prevSaved === null) {
        window.localStorage.removeItem("slaprf.backend.url");
      } else {
        window.localStorage.setItem("slaprf.backend.url", prevSaved);
      }
      await probeCapabilities();
    }
  });
});
