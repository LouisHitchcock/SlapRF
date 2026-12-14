import {
  buildPracticeHash,
  buildRacesHash,
  getCurrentParsedHash,
  getPracticeTopBarContext,
  getRacesTopBarContext,
  navigateToRouteSection,
  PracticeViewTab,
  pushAppHash,
  RaceControlPane,
  RacesViewTab,
  requestRaceSetupFocus,
  RouteId,
} from "../core/router";
import { AppTheme, setAppTheme } from "../core/theme";
import { AppStore } from "../state/store";
import { Announcer, AnnouncerPrefs } from "./announcer";
import {
  inspectLiveUI,
  interactWithLiveUI,
  UIInspectParams,
  UIInteractParams,
} from "./ui_dom_controller";

export interface UIAnnouncerCommandUpdate {
  enabled?: boolean;
  qualifierLapCallouts?: boolean;
  raceLapCallouts?: boolean;
  keepScreenAwake?: boolean;
  voiceURI?: string;
  rate?: number;
  volume?: number;
}

export interface UICommandPayload {
  action: "navigate" | "focus_node" | "configure_announcer" | "speak" | "set_theme";
  view?: string;
  sessionId?: string;
  tab?: string;
  stage?: number;
  slotIndex?: number;
  section?: string;
  focusNode?: string;
  setupView?: "graph" | "table";
  zoom?: number;
  videoId?: string;
  onlyIfNotIn?: string[];
  announcer?: UIAnnouncerCommandUpdate;
  text?: string;
  theme?: "dark" | "light" | "auto";
}

export interface UIRPCRequestPayload {
  requestId: string;
  method: string;
  params?: Record<string, unknown>;
}

export interface RemoteFlasherController {
  runRemoteRead(params: { portName?: string }): Promise<unknown>;
  runRemoteDetect(params: { portName?: string }): Promise<unknown>;
  runRemoteFlash(params: Record<string, unknown>): Promise<unknown>;
  runRemoteErase(params: { portName?: string }): Promise<unknown>;
}

let activeFlasherView: RemoteFlasherController | null = null;

export function registerActiveFlasherView(ctrl: RemoteFlasherController): () => void {
  activeFlasherView = ctrl;
  return () => {
    if (activeFlasherView === ctrl) {
      activeFlasherView = null;
    }
  };
}

async function waitForMountedFlasherView(timeoutMs = 1500): Promise<RemoteFlasherController> {
  pushAppHash("#/flasher");
  const deadline = Date.now() + timeoutMs;
  while (!activeFlasherView && Date.now() < deadline) {
    await new Promise<void>((resolve) => window.setTimeout(resolve, 20));
  }
  if (!activeFlasherView) {
    throw new Error("Could not open the SlapRF Flasher view in the active browser tab.");
  }
  return activeFlasherView;
}

/**
 * Executes a bidirectional `"ui_rpc_request"` sent by the Go server over `/v1/ws/stream`
 * inside the live browser UI (navigating to `#/flasher` and running `esptool-js` with visible
 * on-screen progress bars).
 */
export async function executeRemoteUIRPC(req: UIRPCRequestPayload): Promise<unknown> {
  const params = (req.params && typeof req.params === "object" ? req.params : {}) as Record<string, unknown>;
  switch (req.method) {
    case "flasher.read": {
      const view = await waitForMountedFlasherView();
      return await view.runRemoteRead({ portName: typeof params.portName === "string" ? params.portName : undefined });
    }
    case "flasher.detect": {
      const view = await waitForMountedFlasherView();
      return await view.runRemoteDetect({ portName: typeof params.portName === "string" ? params.portName : undefined });
    }
    case "flasher.flash": {
      const view = await waitForMountedFlasherView();
      return await view.runRemoteFlash(params);
    }
    case "flasher.erase": {
      const view = await waitForMountedFlasherView();
      return await view.runRemoteErase({ portName: typeof params.portName === "string" ? params.portName : undefined });
    }
    case "ui.inspect": {
      return inspectLiveUI(params as unknown as UIInspectParams);
    }
    case "ui.interact": {
      return await interactWithLiveUI(params as unknown as UIInteractParams);
    }
    default:
      throw new Error(`Unsupported UI RPC method "${req.method}"`);
  }
}

function resolveRouteId(raw: string | undefined): RouteId | null {
  switch ((raw || "").trim().toLowerCase()) {
    case "practice":
    case "live":
      return "practice";
    case "race":
    case "races":
      return "races";
    case "pilot":
      return "pilot";
    case "pilots":
      return "pilots";
    case "gatecam":
    case "gate-cam":
      return "gatecam";
    case "laprf-emulator":
    case "laprf_emulator":
    case "emulator":
      return "laprf-emulator";
    case "sim":
    case "simulator":
      return "sim";
    case "network":
    case "timers":
    case "hardware":
      return "network";
    case "poe":
    case "poe-bridge":
    case "poe_bridge":
      return "poe";
    case "setup":
    case "settings":
      return "setup";
    case "flasher":
    case "firmware":
      return "flasher";
    case "debug":
    case "signals":
    case "rssi":
    case "console":
      return "debug";
    case "tutorials":
    case "tutorial":
      return "tutorials";
    case "about":
      return "about";
    default:
      return null;
  }
}

function resolveRacesTarget(
  raw: string | undefined,
  hasRaceKey: boolean
): { tab: RacesViewTab; controlPane?: RaceControlPane } {
  switch ((raw || "").trim().toLowerCase()) {
    case "directory":
      return { tab: "directory" };
    case "pilots":
      return { tab: "pilots" };
    case "track":
      return { tab: "track" };
    case "format":
      return { tab: "format" };
    case "edit":
    case "setup":
    case "configure":
      return { tab: "edit" };
    case "control":
    case "run":
    case "live":
    case "heats":
      return { tab: "control", controlPane: "live" };
    case "queue":
      return { tab: "control", controlPane: "queue" };
    case "schedule":
      return { tab: "control", controlPane: "schedule" };
    case "standings":
    case "leaderboard":
      return { tab: "control", controlPane: "standings" };
    case "signals":
    case "rssi":
      return { tab: "control", controlPane: "signals" };
    case "review":
      return { tab: "review" };
    case "analytics":
      return { tab: "analytics" };
    case "multigp":
      return { tab: "multigp" };
    default:
      return hasRaceKey ? { tab: "control", controlPane: "live" } : { tab: "directory" };
  }
}

function resolvePracticePane(raw: string | undefined): { tab: PracticeViewTab; pane?: string } {
  switch ((raw || "").trim().toLowerCase()) {
    case "directory":
      return { tab: "directory" };
    case "track":
      return { tab: "session", pane: "track" };
    case "pilots":
      return { tab: "session", pane: "pilots" };
    case "run":
    case "overview":
    case "session":
    case "live":
      return { tab: "session", pane: "run" };
    case "laps":
      return { tab: "session", pane: "laps" };
    case "review":
      return { tab: "session", pane: "review" };
    case "trends":
      return { tab: "session", pane: "trends" };
    case "signals":
    case "rssi":
      return { tab: "session", pane: "signals" };
    case "analytics":
      return { tab: "session", pane: "analytics" };
    case "ai":
    case "ai-training":
    case "ml":
      return { tab: "session", pane: "ai" };
    default:
      return { tab: "directory" };
  }
}

/**
 * Applies a `"ui_command"` broadcast received from `/v1/ws/stream` (or invoked directly in-browser
 * via WebMCP) to navigate the open SlapRF UI, switch workspace sub-tabs, scroll to vertical
 * subsections, update Race Announcer preferences, speak custom PA announcements, or switch theme.
 */
export function applyRemoteUICommand(
  cmd: UICommandPayload | null | undefined,
  deps: { store: AppStore; announcer: Announcer }
): void {
  if (!cmd || typeof cmd !== "object") return;

  switch (cmd.action) {
    case "focus_node":
    case "navigate": {
      const effectiveView =
        cmd.action === "focus_node" && !(cmd.view || "").trim() ? "races" : cmd.view;
      const route = resolveRouteId(effectiveView);
      if (!route) return;

      if (Array.isArray(cmd.onlyIfNotIn) && cmd.onlyIfNotIn.length > 0) {
        const curRoute = getCurrentParsedHash().route;
        for (const skip of cmd.onlyIfNotIn) {
          if (resolveRouteId(skip) === curRoute) {
            return;
          }
        }
      }

      const rawTab =
        cmd.action === "focus_node" && !(cmd.tab || "").trim()
          ? "setup"
          : (cmd.tab || "").trim();
      const section = (cmd.section || "").trim();
      const rawFocusNode = (cmd.focusNode || "").trim();
      const rawSetupView = (cmd.setupView || "").trim().toLowerCase();
      const setupView: "graph" | "table" | undefined =
        rawSetupView === "graph" || rawSetupView === "table" ? rawSetupView : undefined;

      if (route === "races") {
        let raceKey = (cmd.sessionId || "").trim();
        if (raceKey === "current" || raceKey === "active") {
          raceKey = "";
        }
        const hasSetupFocus = Boolean(rawFocusNode || setupView || cmd.action === "focus_node");
        if (!raceKey && (hasSetupFocus || (rawTab.toLowerCase() !== "directory" && rawTab !== ""))) {
          raceKey =
            getRacesTopBarContext().raceId ||
            deps.store.activeRaceId ||
            deps.store.raceState?.raceId ||
            deps.store.races?.[0]?.raceId ||
            "";
        }
        const target = hasSetupFocus && !rawTab
          ? { tab: "edit" as RacesViewTab }
          : resolveRacesTarget(rawTab, Boolean(raceKey));
        const isSetupTab = target.tab === "edit" || target.tab === "format";
        const effectiveFocusNode =
          rawFocusNode || (isSetupTab && section ? section : "");

        if (isSetupTab || hasSetupFocus || effectiveFocusNode) {
          // Whenever an AI agent opens or configures Race Setup, automatically choose Visual Nodes ("graph")
          // and dismiss the "How would you like to configure this race?" layout chooser unless "table" was explicitly requested.
          const effectiveSetupView: "graph" | "table" = setupView ?? "graph";
          requestRaceSetupFocus({
            raceKey: raceKey || undefined,
            stage: cmd.stage,
            focusNode: effectiveFocusNode || undefined,
            setupView: effectiveSetupView,
            zoom: typeof cmd.zoom === "number" && cmd.zoom > 0 ? cmd.zoom : undefined,
          });
          pushAppHash(
            buildRacesHash("edit", raceKey || undefined, cmd.stage)
          );
          return;
        }

        pushAppHash(
          buildRacesHash(
            target.tab,
            raceKey || undefined,
            cmd.stage,
            target.controlPane,
            section || undefined
          )
        );
        return;
      }

      if (route === "practice") {
        let sid = (cmd.sessionId || "").trim();
        if (sid === "current" || sid === "active") {
          sid = "";
        }
        const resolved = rawTab
          ? resolvePracticePane(rawTab)
          : sid
            ? { tab: "session" as PracticeViewTab, pane: "run" }
            : { tab: "directory" as PracticeViewTab };
        if (!sid && resolved.tab === "session") {
          sid =
            getPracticeTopBarContext().sessionId ||
            deps.store.practiceState?.selectedSessionId ||
            deps.store.practiceState?.activeSessionId ||
            deps.store.practiceSessions?.[0]?.sessionId ||
            "";
        }
        pushAppHash(
          buildPracticeHash(resolved.tab, sid || undefined, resolved.pane, section || undefined)
        );
        return;
      }

      if (route === "gatecam") {
        const gcTab = rawTab.toLowerCase();
        if (
          gcTab === "live" ||
          gcTab === "passes" ||
          gcTab === "review" ||
          gcTab === "stats" ||
          gcTab === "settings"
        ) {
          const frag = section ? `#${encodeURIComponent(section)}` : "";
          pushAppHash(`#/gatecam/${gcTab}${frag}`);
          return;
        }
      }

      if (route === "tutorials" && cmd.videoId?.trim()) {
        pushAppHash(`#/tutorials/${encodeURIComponent(cmd.videoId.trim())}`);
        return;
      }

      if (route === "pilot" && typeof cmd.slotIndex === "number" && cmd.slotIndex >= 1) {
        deps.store.setLiveFocus(cmd.slotIndex);
      }

      const effectiveSection = section || rawTab;
      if (effectiveSection) {
        navigateToRouteSection(route, effectiveSection);
        return;
      }

      pushAppHash(`#/${route}`);
      return;
    }

    case "configure_announcer": {
      const a = cmd.announcer;
      if (!a || typeof a !== "object") return;
      const patch: Partial<AnnouncerPrefs> = {};
      if (typeof a.enabled === "boolean") patch.enabled = a.enabled;
      if (typeof a.qualifierLapCallouts === "boolean") patch.qualifierLapCallouts = a.qualifierLapCallouts;
      if (typeof a.raceLapCallouts === "boolean") patch.raceLapCallouts = a.raceLapCallouts;
      if (typeof a.keepScreenAwake === "boolean") patch.keepScreenAwake = a.keepScreenAwake;
      if (typeof a.voiceURI === "string" && a.voiceURI.trim()) {
        patch.voiceURI = a.voiceURI.trim();
        patch.voiceExplicit = true;
      }
      if (typeof a.rate === "number" && Number.isFinite(a.rate)) {
        patch.rate = Math.max(0.5, Math.min(2.0, a.rate));
      }
      if (typeof a.volume === "number" && Number.isFinite(a.volume)) {
        patch.volume = Math.max(0, Math.min(1.0, a.volume));
      }
      deps.announcer.update(patch);
      return;
    }

    case "speak": {
      const phrase = (cmd.text || "").trim();
      if (phrase) {
        deps.announcer.speakImmediate(phrase);
      }
      return;
    }

    case "set_theme": {
      const rawTheme = (cmd.theme || "").trim().toLowerCase();
      let resolved: AppTheme = "dark";
      if (rawTheme === "light") {
        resolved = "light";
      } else if (rawTheme === "auto") {
        resolved =
          typeof window !== "undefined" &&
          window.matchMedia?.("(prefers-color-scheme: light)").matches
            ? "light"
            : "dark";
      }
      setAppTheme(resolved);
      return;
    }
  }
}
