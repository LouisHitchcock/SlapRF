import {
  buildPracticeHash,
  buildRacesHash,
  getCurrentParsedHash,
  navigateToRouteSection,
  PracticeViewTab,
  pushAppHash,
  RacesViewTab,
  RouteId,
} from "../core/router";
import { AppTheme, setAppTheme } from "../core/theme";
import { AppStore } from "../state/store";
import { Announcer, AnnouncerPrefs } from "./announcer";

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
  action: "navigate" | "configure_announcer" | "speak" | "set_theme";
  view?: string;
  sessionId?: string;
  tab?: string;
  stage?: number;
  slotIndex?: number;
  section?: string;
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

function resolveRacesTab(raw: string | undefined, hasRaceKey: boolean): RacesViewTab {
  switch ((raw || "").trim().toLowerCase()) {
    case "directory":
      return "directory";
    case "pilots":
      return "pilots";
    case "track":
      return "track";
    case "format":
    case "setup":
      return "format";
    case "edit":
      return "edit";
    case "control":
    case "run":
    case "heats":
      return "control";
    case "review":
    case "leaderboard":
    case "standings":
      return "review";
    case "analytics":
      return "analytics";
    case "multigp":
      return "multigp";
    default:
      return hasRaceKey ? "control" : "directory";
  }
}

/**
 * Applies a `"ui_command"` broadcast received from `/v1/ws/stream` (or invoked directly in-browser
 * via WebMCP) to navigate the open SlapRF UI, update Race Announcer preferences, speak custom PA
 * announcements, or switch Dark/Light theme.
 */
export function applyRemoteUICommand(
  cmd: UICommandPayload | null | undefined,
  deps: { store: AppStore; announcer: Announcer }
): void {
  if (!cmd || typeof cmd !== "object") return;

  switch (cmd.action) {
    case "navigate": {
      const route = resolveRouteId(cmd.view);
      if (!route) return;

      if (Array.isArray(cmd.onlyIfNotIn) && cmd.onlyIfNotIn.length > 0) {
        const curRoute = getCurrentParsedHash().route;
        for (const skip of cmd.onlyIfNotIn) {
          if (resolveRouteId(skip) === curRoute) {
            return;
          }
        }
      }

      if (route === "races") {
        let raceKey = (cmd.sessionId || "").trim();
        if (raceKey === "current" || raceKey === "active") {
          raceKey = deps.store.activeRaceId || deps.store.raceState?.raceId || "";
        }
        const tab = resolveRacesTab(cmd.tab, Boolean(raceKey));
        pushAppHash(buildRacesHash(tab, raceKey || undefined, cmd.stage));
        return;
      }

      if (route === "practice") {
        let sid = (cmd.sessionId || "").trim();
        if (sid === "current" || sid === "active") {
          sid =
            deps.store.practiceState?.activeSessionId ||
            deps.store.practiceState?.selectedSessionId ||
            "";
        }
        const tab: PracticeViewTab =
          (cmd.tab || "").trim().toLowerCase() === "directory"
            ? "directory"
            : sid || (cmd.tab || "").trim().toLowerCase() === "session"
              ? "session"
              : "directory";
        pushAppHash(buildPracticeHash(tab, sid || undefined));
        return;
      }

      if (route === "tutorials" && cmd.videoId?.trim()) {
        pushAppHash(`#/tutorials/${encodeURIComponent(cmd.videoId.trim())}`);
        return;
      }

      const section = (cmd.section || "").trim();
      if (section) {
        navigateToRouteSection(route, section);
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
