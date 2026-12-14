import { AppStore } from "../state/store";
import {
  buildSectionHash,
  getCurrentParsedHash,
  onSectionAnchorChange,
  replaceAppHash,
  RouteId,
} from "./router";

function slugifyHeading(text: string): string {
  return (text || "")
    .toLowerCase()
    .replace(/&/g, " and ")
    .replace(/[^a-z0-9]+/g, "-")
    .replace(/^-+|-+$/g, "");
}

function isVerticalSectionRoute(route: RouteId): boolean {
  return route !== "races" && route !== "practice" && route !== "gatecam";
}

const GATECAM_SUBTAB_SLUGS = new Set(["live", "passes", "review", "stats", "settings"]);

const SECTION_ANCHOR_ALIASES: Readonly<Record<string, readonly string[]>> = {
  rules: ["timing-rules"],
  "min-lap": ["timing-rules"],
  "start-mode": ["timing-rules"],
  detector: ["crossing-detector"],
  calibration: ["crossing-detector"],
  threshold: ["crossing-detector"],
  thresholds: ["crossing-detector"],
  "enter-exit": ["crossing-detector"],
  gates: ["track"],
  layout: ["track"],
  "ai-mcp": ["ai-assistant", "mcp"],
  ai: ["ai-assistant", "mcp"],
  "ai-assistant": ["ai-assistant", "mcp"],
  assistant: ["ai-assistant", "mcp"],
  gemini: ["ai-assistant", "mcp"],
  claude: ["ai-assistant", "mcp"],
  codex: ["ai-assistant", "mcp"],
  antigravity: ["ai-assistant", "mcp"],
  mcp: ["mcp", "ai-assistant"],
  "mcp-server": ["mcp"],
  "mcp-control": ["mcp"],
  skill: ["mcp"],
  server: ["datasource"],
  backend: ["datasource"],
  demo: ["datasource"],
  tts: ["announcer"],
  voice: ["announcer", "ai-assistant"],
  callouts: ["announcer"],
  emulator: ["laprf-emulator"],
  laprf: ["laprf-emulator"],
  auth: ["authentication"],
  security: ["authentication"],
  password: ["authentication"],
  backup: ["persistence"],
  database: ["persistence"],
  storage: ["persistence"],
  logs: ["diagnostics", "live-log"],
  logging: ["diagnostics", "live-log"],
  log: ["live-log", "diagnostics"],
  spectrum: ["spectrum-scan"],
  waterfall: ["spectrum-scan"],
  scan: ["spectrum-scan"],
  console: ["serial-console"],
  serial: ["serial-console", "serial"],
  noise: ["signal-noise"],
  signals: ["signal-noise"],
  rssi: ["signal-noise", "crossing-detector"],
  channels: ["monitored-channels", "timer"],
  selftest: ["self-test"],
  health: ["status-health", "status"],
  splits: ["section-splits"],
  sectors: ["section-splits"],
  laps: ["lap-comparison"],
  comparison: ["lap-comparison"],
  coaching: ["recommendations"],
  tips: ["recommendations"],
  flash: ["writer"],
  write: ["writer"],
  firmware: ["writer"],
  read: ["reader"],
  erase: ["eraser"],
  mesh: ["topology"],
  timers: ["timer", "boards"],
  devices: ["timer", "boards"],
  drones: ["pilots"],
  donate: ["donations"],
  support: ["donations"],
  license: ["licenses"],
};

function isSubTabOnlyAnchor(route: RouteId, anchor: string): boolean {
  return route === "gatecam" && GATECAM_SUBTAB_SLUGS.has(anchor.trim().toLowerCase());
}

function routeSafeId(route: RouteId, anchor: string): string {
  return `${route}-${anchor}`;
}

/**
 * Manages URL section anchors (`#/<route>/<section>`) on scrollable vertical pages:
 * 1. Updates the URL bar via `replaceState` as sections scroll into focus (without spamming Back history).
 * 2. Restores scroll position to the exact section across page refreshes (`F5`), bookmarks, and Back/Forward.
 */
export class SectionAnchorTracker {
  private readonly outletEl: HTMLElement;
  private readonly store: AppStore;
  private activeRoute: RouteId = "practice";
  private suppressSpyUntil = 0;
  private pendingInitialAnchor = "";
  private userHasScrolled = false;
  private rafId = 0;
  private settleTimers: number[] = [];
  private readonly unsubAnchor: () => void;
  private readonly unsubStore: () => void;

  constructor(outletEl: HTMLElement, store: AppStore) {
    this.outletEl = outletEl;
    this.store = store;

    window.addEventListener("scroll", this.handleScroll, { passive: true });
    window.addEventListener("wheel", this.markUserInteracted, { passive: true });
    window.addEventListener("touchmove", this.markUserInteracted, { passive: true });

    this.unsubAnchor = onSectionAnchorChange((anchor, route) => {
      if (route !== this.activeRoute || isSubTabOnlyAnchor(route, anchor)) return;
      if (!anchor && !isVerticalSectionRoute(route)) return;
      this.pendingInitialAnchor = anchor;
      this.scrollToAnchorWithRetry(anchor, true);
    });

    // Re-align initial anchor once store hydration populates dynamic cards (if user hasn't scrolled manually)
    this.unsubStore = this.store.subscribe(["config", "status", "laps", "practice", "race"], () => {
      if (this.pendingInitialAnchor && !this.userHasScrolled) {
        this.ensureAutoAnchors();
        if (this.scrollToAnchor(this.pendingInitialAnchor, false)) {
          this.pendingInitialAnchor = "";
        }
      }
    });
  }

  public onRouteMounted(route: RouteId, savedScrollY?: number, wasCached = false): void {
    this.clearSettleTimers();
    this.activeRoute = route;
    this.userHasScrolled = false;

    const parsed = getCurrentParsedHash();
    const rawTarget = parsed.route === route ? (parsed.sectionAnchor ?? "") : "";
    const targetAnchor = isSubTabOnlyAnchor(route, rawTarget) ? "" : rawTarget;

    if (!isVerticalSectionRoute(route)) {
      if (targetAnchor) {
        this.pendingInitialAnchor = targetAnchor;
        this.suppressSpyUntil = performance.now() + 500;
        this.scrollToAnchorWithRetry(targetAnchor, false);
        return;
      }
      this.pendingInitialAnchor = "";
      this.suppressSpyUntil = performance.now() + 350;
      window.scrollTo({ top: wasCached && savedScrollY ? savedScrollY : 0, behavior: "auto" });
      return;
    }

    this.ensureAutoAnchors();

    // When returning to an already-mounted cached route WITHOUT an explicit section target in the URL,
    // restore its exact savedScrollY synchronously on frame 0.
    if (!targetAnchor && wasCached && typeof savedScrollY === "number") {
      this.pendingInitialAnchor = "";
      this.suppressSpyUntil = performance.now() + 380;
      window.scrollTo({ top: savedScrollY, behavior: "auto" });
      return;
    }

    this.pendingInitialAnchor = targetAnchor;

    if (!targetAnchor) {
      this.suppressSpyUntil = performance.now() + 320;
      window.scrollTo({ top: 0, behavior: "auto" });
      return;
    }

    // Explicit #/<route>/<section> target (initial mount or cached view): scroll immediately with async settle retry
    this.suppressSpyUntil = performance.now() + 500;
    this.scrollToAnchorWithRetry(targetAnchor, wasCached);
  }

  public destroy(): void {
    this.clearSettleTimers();
    if (this.rafId) {
      window.cancelAnimationFrame(this.rafId);
      this.rafId = 0;
    }
    window.removeEventListener("scroll", this.handleScroll);
    window.removeEventListener("wheel", this.markUserInteracted);
    window.removeEventListener("touchmove", this.markUserInteracted);
    this.unsubAnchor();
    this.unsubStore();
  }

  private clearSettleTimers(): void {
    for (const t of this.settleTimers) {
      window.clearTimeout(t);
    }
    this.settleTimers = [];
  }

  private markUserInteracted = (): void => {
    this.userHasScrolled = true;
    this.pendingInitialAnchor = "";
  };

  private activeViewRoot(): ParentNode {
    return (
      this.outletEl.querySelector<HTMLElement>(".view.is-active:not([hidden])") ??
      this.outletEl.querySelector<HTMLElement>(".view:not([hidden])") ??
      this.outletEl
    );
  }

  private ensureAutoAnchors(): void {
    const root = this.activeViewRoot();
    const used = new Set<string>();
    root.querySelectorAll<HTMLElement>("[data-section-anchor]").forEach((el) => {
      const a = el.dataset.sectionAnchor || "";
      if (a) {
        used.add(a);
        if (!el.id) el.id = `sec-${routeSafeId(this.activeRoute, a)}`;
      }
    });

    root.querySelectorAll<HTMLElement>("section.settings-section, .card, .rc-canvas-panel").forEach((sec) => {
      if (sec.dataset.sectionAnchor) return;
      const heading = sec.querySelector("h2, h3, .card-title, .rc-panel-title");
      const base = slugifyHeading(heading?.textContent ?? "");
      if (!base) return;
      let slug = base;
      let i = 2;
      while (used.has(slug)) {
        slug = `${base}-${i++}`;
      }
      used.add(slug);
      sec.dataset.sectionAnchor = slug;
      if (!sec.id) sec.id = `sec-${routeSafeId(this.activeRoute, slug)}`;
    });
  }

  private getVisibleSections(): HTMLElement[] {
    this.ensureAutoAnchors();
    const root = this.activeViewRoot();
    const list: HTMLElement[] = [];
    root.querySelectorAll<HTMLElement>("[data-section-anchor]").forEach((el) => {
      if (!el.dataset.sectionAnchor) return;
      const r = el.getBoundingClientRect();
      if (r.height > 0 && r.width > 0) {
        list.push(el);
      }
    });
    return list;
  }

  private findMatchingSection(rawAnchor: string): HTMLElement | null {
    const slug = slugifyHeading(rawAnchor);
    if (!slug) return null;
    const sections = this.getVisibleSections();
    const exact = sections.find((el) => el.dataset.sectionAnchor === slug);
    if (exact) return exact;

    const aliases = SECTION_ANCHOR_ALIASES[slug];
    if (aliases) {
      for (const cand of aliases) {
        const hit = sections.find((el) => el.dataset.sectionAnchor === cand);
        if (hit) return hit;
      }
    }

    return (
      sections.find((el) => {
        const a = el.dataset.sectionAnchor || "";
        return a.includes(slug) || slug.includes(a);
      }) ?? null
    );
  }

  private scrollToAnchorWithRetry(anchor: string, smooth: boolean): void {
    this.clearSettleTimers();
    if (this.scrollToAnchor(anchor, smooth)) {
      this.pendingInitialAnchor = "";
      return;
    }
    const t1 = window.setTimeout(() => {
      if (this.scrollToAnchor(anchor, smooth)) {
        this.pendingInitialAnchor = "";
      }
    }, 60);
    const t2 = window.setTimeout(() => {
      if (this.scrollToAnchor(anchor, smooth)) {
        this.pendingInitialAnchor = "";
      }
    }, 180);
    this.settleTimers.push(t1, t2);
  }

  private scrollToAnchor(anchor: string, smooth: boolean): boolean {
    if (!anchor) {
      this.suppressSpyUntil = performance.now() + (smooth ? 450 : 220);
      window.scrollTo({ top: 0, behavior: smooth ? "smooth" : "auto" });
      return true;
    }

    const match = this.findMatchingSection(anchor);
    if (!match) return false;

    const topbarH = document.querySelector<HTMLElement>(".topbar")?.offsetHeight || 64;
    const subHeaderH =
      document.querySelector<HTMLElement>(".view.is-active .races-page-topbar, .view.is-active .practice-page-topbar")
        ?.offsetHeight || 0;
    const targetTop = Math.max(
      0,
      Math.round(window.scrollY + match.getBoundingClientRect().top - topbarH - subHeaderH - 18)
    );
    this.suppressSpyUntil = performance.now() + (smooth ? 520 : 280);
    window.scrollTo({ top: targetTop, behavior: smooth ? "smooth" : "auto" });
    return true;
  }

  private handleScroll = (): void => {
    if (!isVerticalSectionRoute(this.activeRoute)) return;
    if (this.rafId !== 0) return;
    this.rafId = window.requestAnimationFrame(() => {
      this.rafId = 0;
      this.syncActiveSectionToHash();
    });
  };

  private syncActiveSectionToHash(): void {
    if (!isVerticalSectionRoute(this.activeRoute)) return;
    if (performance.now() < this.suppressSpyUntil) return;

    const sections = this.getVisibleSections();
    if (sections.length <= 1) {
      return;
    }

    const scrollY = window.scrollY;
    if (scrollY < 56) {
      replaceAppHash(buildSectionHash(this.activeRoute, undefined));
      return;
    }

    const topbarH = document.querySelector<HTMLElement>(".topbar")?.offsetHeight || 64;
    const focusLine = topbarH + 96;
    const docH = document.documentElement.scrollHeight;
    const atPageBottom = window.innerHeight + scrollY >= docH - 28;

    let activeEl: HTMLElement = sections[0];
    if (atPageBottom) {
      for (const el of sections) {
        const r = el.getBoundingClientRect();
        if (r.top < window.innerHeight * 0.78) {
          activeEl = el;
        }
      }
    } else {
      for (const el of sections) {
        const r = el.getBoundingClientRect();
        if (r.top <= focusLine) {
          activeEl = el;
        } else {
          break;
        }
      }
    }

    // If still on the very first section near top, keep base URL clean unless scrolled past its header
    const firstRect = sections[0].getBoundingClientRect();
    const anchor =
      activeEl === sections[0] && firstRect.top > topbarH - 24
        ? undefined
        : activeEl.dataset.sectionAnchor;

    replaceAppHash(buildSectionHash(this.activeRoute, anchor));
  }
}
