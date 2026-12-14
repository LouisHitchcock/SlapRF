import {
  getAnalyticsTopBarContext,
  getCurrentParsedHash,
  getPracticeTopBarContext,
  getRacesTopBarContext,
  onAnalyticsTopBarContextChange,
  onPracticeTopBarContextChange,
  onRacesTopBarContextChange,
  onSectionAnchorChange,
  ROUTES,
  Router,
} from "../core/router";
import { getAppTheme, subscribeAppTheme } from "../core/theme";
import { AppStore } from "../state/store";
import { ApiClient } from "./api_client";

export interface UIViewContextPayload {
  route: string;
  hash: string;
  pageTitle: string;
  tab?: string;
  section?: string;
  stage?: number;
  setupView?: "graph" | "table";
  raceId?: string;
  raceName?: string;
  activeHeatId?: string;
  selectedHeatId?: string;
  practiceSessionId?: string;
  practiceSessionName?: string;
  practiceActive?: boolean;
  focusedPilotSlot?: number;
  focusedPilotCallsign?: string;
  analyticsScopeKind?: string;
  analyticsScopeId?: string;
  theme?: string;
}

let latestUIContext: UIViewContextPayload | null = null;
let activeContextBuilder: (() => UIViewContextPayload) | null = null;

export function getLatestUIViewContext(): UIViewContextPayload | null {
  if (activeContextBuilder) {
    latestUIContext = activeContextBuilder();
  }
  return latestUIContext ? { ...latestUIContext } : null;
}

export function buildUIViewContextSnapshot(store: AppStore): UIViewContextPayload {
  const parsed = getCurrentParsedHash();
  const route = parsed.route || "races";
  const routeMeta = ROUTES.find((r) => r.id === route);
  const hash = typeof location !== "undefined" ? location.hash || `#/${route}` : `#/${route}`;

  let tab = "";
  let stage = 0;
  let setupView: "graph" | "table" | undefined;
  let raceId = "";
  let raceName = "";
  let activeHeatId = "";
  let practiceSessionId = "";
  let practiceSessionName = "";
  let practiceActive: boolean | undefined;
  let analyticsScopeKind = "";
  let analyticsScopeId = "";

  if (route === "races") {
    const rCtx = getRacesTopBarContext();
    const parsedTab = parsed.races?.tab ?? rCtx.tab ?? "directory";
    if (parsedTab === "control") {
      tab = parsed.races?.controlPane && parsed.races.controlPane !== "live" ? parsed.races.controlPane : "run";
    } else if (parsedTab === "edit" || parsedTab === "format") {
      tab = "setup";
      try {
        setupView =
          typeof window !== "undefined" && window.localStorage.getItem("slaprf.rc.setupView.v1") === "table"
            ? "table"
            : "graph";
      } catch {
        setupView = "graph";
      }
    } else {
      tab = parsedTab;
    }
    stage = parsed.races?.stage ?? rCtx.activeStage ?? 1;
    raceId = rCtx.raceId || store.activeRaceId || store.raceState?.raceId || "";
    raceName = rCtx.raceName || store.raceState?.config?.eventName || "";
    activeHeatId = store.raceState?.activeHeatId || "";
  } else if (route === "practice") {
    const pCtx = getPracticeTopBarContext();
    if ((parsed.practice?.tab ?? pCtx.tab) === "directory") {
      tab = "directory";
    } else {
      tab = parsed.practice?.pane || pCtx.pane || "run";
    }
    practiceSessionId =
      pCtx.sessionId ||
      store.practiceState?.selectedSessionId ||
      store.practiceState?.activeSessionId ||
      "";
    practiceSessionName = pCtx.sessionName || "";
    practiceActive = pCtx.active;
  } else if (route === "pilot") {
    const aCtx = getAnalyticsTopBarContext();
    analyticsScopeKind = parsed.analytics?.kind || aCtx.scopeKind || "";
    analyticsScopeId = parsed.analytics?.id || aCtx.scopeId || "";
  } else if (route === "gatecam") {
    const m = hash.match(/^#\/gatecam\/([a-z0-9_-]+)/i);
    tab = m ? m[1].toLowerCase() : "live";
  }

  const focusedSlot = store.selectedPilotSlot || 0;
  const focusedPilot = focusedSlot > 0 ? store.pilot(focusedSlot) : undefined;

  const baseTitle = routeMeta?.title || route;
  const pageTitle = tab && tab !== "directory" ? `${baseTitle} · ${tab}` : baseTitle;

  const ctx: UIViewContextPayload = {
    route,
    hash,
    pageTitle,
    theme: getAppTheme(),
  };
  if (tab) ctx.tab = tab;
  if (parsed.sectionAnchor) ctx.section = parsed.sectionAnchor;
  if (stage > 0) ctx.stage = stage;
  if (setupView) ctx.setupView = setupView;
  if (raceId) ctx.raceId = raceId;
  if (raceName) ctx.raceName = raceName;
  if (activeHeatId) ctx.activeHeatId = activeHeatId;
  if (practiceSessionId) ctx.practiceSessionId = practiceSessionId;
  if (practiceSessionName) ctx.practiceSessionName = practiceSessionName;
  if (typeof practiceActive === "boolean") ctx.practiceActive = practiceActive;
  if (focusedSlot > 0) {
    ctx.focusedPilotSlot = focusedSlot;
    if (focusedPilot?.callsign) {
      ctx.focusedPilotCallsign = focusedPilot.callsign;
    }
  }
  if (analyticsScopeKind) ctx.analyticsScopeKind = analyticsScopeKind;
  if (analyticsScopeId) ctx.analyticsScopeId = analyticsScopeId;

  return ctx;
}

/**
 * Keeps the backend (`PUT /v1/ui/state` + `/v1/ws/stream` `"ui_context"`) continuously
 * synchronized with whichever page, subtab, session, race, stage, heat, or pilot the user
 * currently has open so both in-app AI and external MCP clients have full screen awareness.
 */
export class UIContextTracker {
  private readonly store: AppStore;
  private readonly api: ApiClient;
  private readonly unsubs: Array<() => void> = [];
  private debounceTimer: number | null = null;
  private periodicTimer: number | null = null;
  private lastSentSig = "";

  constructor(store: AppStore, api: ApiClient, router: Router) {
    this.store = store;
    this.api = api;

    const builder = () => buildUIViewContextSnapshot(this.store);
    activeContextBuilder = builder;
    latestUIContext = builder();

    const scheduleSync = () => this.schedulePush(false);
    this.unsubs.push(router.subscribe(scheduleSync));
    this.unsubs.push(onRacesTopBarContextChange(scheduleSync));
    this.unsubs.push(onPracticeTopBarContextChange(scheduleSync));
    this.unsubs.push(onAnalyticsTopBarContextChange(scheduleSync));
    this.unsubs.push(onSectionAnchorChange(scheduleSync));
    this.unsubs.push(subscribeAppTheme(scheduleSync));
    this.unsubs.push(store.subscribe(["selection", "race", "practice"], scheduleSync));

    if (typeof window !== "undefined") {
      const onHash = () => this.schedulePush(false);
      window.addEventListener("hashchange", onHash);
      this.unsubs.push(() => window.removeEventListener("hashchange", onHash));

      // Re-assert context every 8s if WebSocket reconnected after a server restart
      this.periodicTimer = window.setInterval(() => {
        this.pushNow(true);
      }, 8000);
    }

    this.schedulePush(true);
  }

  private schedulePush(force: boolean): void {
    latestUIContext = buildUIViewContextSnapshot(this.store);
    if (this.debounceTimer !== null) {
      return;
    }
    this.debounceTimer = window.setTimeout(() => {
      this.debounceTimer = null;
      this.pushNow(force);
    }, 45);
  }

  public pushNow(force = false): void {
    const snap = buildUIViewContextSnapshot(this.store);
    latestUIContext = snap;
    const sig = JSON.stringify(snap);
    if (!force && sig === this.lastSentSig) {
      return;
    }
    if (typeof this.api.reportUIViewContext === "function" && this.api.reportUIViewContext(snap)) {
      this.lastSentSig = sig;
    }
  }

  public destroy(): void {
    if (this.debounceTimer !== null) {
      window.clearTimeout(this.debounceTimer);
      this.debounceTimer = null;
    }
    if (this.periodicTimer !== null) {
      window.clearInterval(this.periodicTimer);
      this.periodicTimer = null;
    }
    for (const fn of this.unsubs) {
      fn();
    }
    this.unsubs.length = 0;
    if (activeContextBuilder) {
      activeContextBuilder = null;
    }
  }
}
