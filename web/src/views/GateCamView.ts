import { getAndroidBridge } from "../core/android_bridge";
import { Component } from "../core/component";
import { icons } from "../core/icons";
import {
  getCurrentParsedHash,
  onSectionAnchorChange,
  pushAppHash,
} from "../core/router";
import { resolveBackendUrl } from "../services/capabilities";
import { sharedGateCamService } from "../services/gatecam_service";
import type { AppStore } from "../state/store";

function esc(v: unknown): string {
  return String(v ?? "")
    .replace(/&/g, "&amp;")
    .replace(/</g, "&lt;")
    .replace(/>/g, "&gt;")
    .replace(/"/g, "&quot;");
}

interface GateLine {
  p1x: number;
  p1y: number;
  p2x: number;
  p2y: number;
  dirSign: number;
  bandHalfWidthNorm: number;
  locked: boolean;
}

interface CameraConfig {
  sourceMode?: string;
  usbDevice?: string;
  bridgeEndpoint?: string;
  targetFps: number;
  shutterUs: number;
  zoomRatio: number;
  focusMode: string;
  focusLocked: boolean;
  motionModel: string;
  sensitivity: number;
  lookbackHalfMs: number;
  rollingShutterComp: boolean;
}

interface CameraStatus {
  active: boolean;
  simulated?: boolean;
  sourceMode?: string;
  deviceName?: string;
  devicePath?: string;
  globalShutter?: boolean;
  fixedFocus?: boolean;
  captureWidth?: number;
  captureHeight?: number;
  bridgeRttMs?: number;
  frameWidth: number;
  frameHeight: number;
  actualFps: number;
  supportedFps: number[];
  shutterUs?: number;
  exposureUs: number;
  iso: number;
  zoomRatio: number;
  minZoomRatio?: number;
  maxZoomRatio?: number;
  focusMode?: string;
  ringSpanMs: number;
  lastError?: string;
}

interface DiscoveredCamBridge {
  hostname: string;
  endpoint: string;
  deviceName: string;
  globalShutter: boolean;
  active: boolean;
  actualFps: number;
  supportedFps?: number[];
}

interface DiscoveredUsbCamera {
  path: string;
  card: string;
  globalShutter: boolean;
  external?: boolean;
  maxFps: number;
  supportedFps?: number[];
}

interface SyncStatus {
  connected: boolean;
  slaprfUrl: string;
  clockLocked: boolean;
  syncErrorBoundMs: number;
  provenance?: {
    enterThresholdDbm?: number;
    exitThresholdDbm?: number;
    noiseFloorDbm?: number;
  };
  liveRssi?: Array<{
    slotIndex: number;
    callsign: string;
    rssiDbm: number;
  }>;
}

interface PassSummary {
  passId: number;
  createdAt: string;
  callsign: string;
  frequencyMhz: number;
  peakRssiDbm: number;
  holdMs: number;
  status: "AUTO" | "MANUAL" | "NEEDS_MANUAL" | "EXCLUDED";
  confidence: number;
  gateBiasMs?: number;
  lapNumber?: number;
  lapRfSec?: number;
  lapCamSec?: number;
  lapDeltaMs?: number;
  frameCount: number;
}

interface FrameObservation {
  index: number;
  relToRfMs: number;
  frameWidth: number;
  frameHeight: number;
  hasBlob: boolean;
  onTrack: boolean;
  blobCx: number;
  blobCy: number;
  blobBoxX: number;
  blobBoxY: number;
  blobBoxW: number;
  blobBoxH: number;
  blobAreaPx: number;
  signedDistPx: number;
}

interface PassRecord extends PassSummary {
  rfTimestampUs: number;
  camTimestampUs?: number;
  crossingFrameIdx: number;
  autoCrossingFrameIdx: number;
  rfNearestFrameIdx: number;
  framesPurged?: boolean;
  gateSnapshot: GateLine;
  rssiTrace?: Array<{
    relMs: number;
    rssiDbm: number;
  }>;
  frames: FrameObservation[];
}

interface SessionStats {
  totalPasses: number;
  validPasses: number;
  manualPasses: number;
  needsManualCount: number;
  excludedCount: number;
  meanBiasMs: number;
  stdBiasMs: number;
  p95AbsBiasMs: number;
  maxAbsBiasMs: number;
  lapCount: number;
  meanLapDeltaMs: number;
  stdLapDeltaMs: number;
  p95AbsLapDeltaMs: number;
  maxAbsLapDeltaMs: number;
}

interface StateSnapshot {
  version: string;
  enabled: boolean;
  embedded: boolean;
  gate: GateLine;
  camera: CameraConfig;
  camInfo: CameraStatus;
  sync: SyncStatus;
  stats: SessionStats;
  passes: PassSummary[];
}

type SubTab = "live" | "passes" | "review" | "stats" | "settings";
const SUBTAB_ORDER: SubTab[] = ["live", "passes", "review", "stats", "settings"];
type PlaySpeed = 0.1 | 0.25 | 0.5 | 1;

type DragState =
  | { kind: "p1" | "p2" }
  | {
      kind: "line";
      startNx: number;
      startNy: number;
      origP1x: number;
      origP1y: number;
      origP2x: number;
      origP2y: number;
    };

function fmtSigned(val: number | undefined | null, digits = 2, unit = "ms"): string {
  if (val === undefined || val === null || Number.isNaN(val)) return "--";
  const sign = val > 0 ? "+" : "";
  return `${sign}${val.toFixed(digits)} ${unit}`;
}

export class GateCamView extends Component {
  private readonly store: AppStore;
  private isActive = false;
  private subTab: SubTab = "live";
  private state: StateSnapshot | null = null;
  private inspectPass: PassRecord | null = null;
  private inspectPassId = 0;
  private inspectLoading = false;
  private inspectFrameIdx = 0;
  private playSpeed: PlaySpeed = 0.25;
  private timelineFullRange = false;

  private ws: WebSocket | null = null;
  private wsRetryTimer: number | null = null;
  private previewPollTimer: number | null = null;
  private playTimer: number | null = null;
  private playAccumFrames = 0;
  private playLastTickMs = 0;
  private settleTimers: number[] = [];
  private resizeObs: ResizeObserver | null = null;
  private dragState: DragState | null = null;
  private tlScrubId: number | null = null;
  private lastBoundsSig = "";
  private lastLiveFrameW = 640;
  private lastLiveFrameH = 360;
  private reviewPassSeq = 0;
  private frameBlobUrls = new Map<string, string>();
  private frameDecodeBusy = false;
  private pendingStageFrameIdx: number | null = null;
  private previewInFlight = false;
  private lastPreviewBlobUrl = "";
  private lastPreviewOkAtMs = 0;
  private lastPreviewSourceSig = "";
  private discoveredBridges: DiscoveredCamBridge[] = [];
  private discoveredUsbCams: DiscoveredUsbCamera[] = [];
  private bridgeScanBusy = false;
  private showCustomBridgeInput = false;

  // Horizontal swipe across GateCam sub-tabs ("live" | "passes" | "review" | "stats" | "settings")
  private swipeId: number | null = null;
  private swipeStartX = 0;
  private swipeStartY = 0;
  private swipeStartMs = 0;

  constructor(el: HTMLElement, store: AppStore) {
    super(el);
    this.store = store;

    this.listen(el, "click", (e) => this.handleClick(e as MouseEvent));
    this.listen(el, "change", (e) => this.handleChange(e));
    this.listen(el, "pointerdown", (e) => this.handlePointerDown(e as PointerEvent));

    const onWinMove = (e: PointerEvent) => this.handlePointerMove(e);
    const onWinUp = (e: PointerEvent) => this.handlePointerUp(e);
    const onScrollOrResize = () => this.syncNativePreviewBounds(true);
    const onAnimOrTransEnd = () => this.scheduleNativeBoundsSettle();

    window.addEventListener("pointermove", onWinMove);
    window.addEventListener("pointerup", onWinUp);
    window.addEventListener("pointercancel", onWinUp);
    window.addEventListener("resize", onScrollOrResize, { passive: true });
    window.addEventListener("scroll", onScrollOrResize, { capture: true, passive: true });
    window.addEventListener("animationend", onAnimOrTransEnd, true);
    window.addEventListener("transitionend", onAnimOrTransEnd, true);

    this.onDispose(() => {
      this.onDeactivate();
      window.removeEventListener("pointermove", onWinMove);
      window.removeEventListener("pointerup", onWinUp);
      window.removeEventListener("pointercancel", onWinUp);
      window.removeEventListener("resize", onScrollOrResize);
      window.removeEventListener("scroll", onScrollOrResize, true);
      window.removeEventListener("animationend", onAnimOrTransEnd, true);
      window.removeEventListener("transitionend", onAnimOrTransEnd, true);
    });

    this.onDispose(
      sharedGateCamService.subscribe(() => {
        if (this.isActive) {
          void this.refreshState();
        }
      })
    );

    const applyHashSubTab = (): void => {
      const parsed = getCurrentParsedHash();
      if (parsed.route !== "gatecam") return;
      const cand = (location.hash.replace(/^#\/?gatecam\/?/i, "").split(/[?#]/)[0] || "")
        .trim()
        .toLowerCase();
      if (
        cand === "live" ||
        cand === "passes" ||
        cand === "review" ||
        cand === "stats" ||
        cand === "settings"
      ) {
        this.setSubTab(cand, false);
      }
    };
    applyHashSubTab();
    this.onDispose(
      onSectionAnchorChange((_anchor, route) => {
        if (route === "gatecam") {
          applyHashSubTab();
        }
      })
    );

    if (!el.hidden && !el.classList.contains("is-swipe-peek")) {
      this.onActivate();
    }
  }

  private get isNativeUnderlay(): boolean {
    const b = getAndroidBridge();
    return Boolean(b && typeof b.setGateCamPreviewVisible === "function");
  }

  public override onActivate(): void {
    if (this.isActive) {
      this.scheduleNativeBoundsSettle();
      return;
    }
    this.isActive = true;
    this.lastBoundsSig = "";
    void this.refreshState();
    if (!this.isNativeUnderlay) {
      void this.scanHardwareSources();
    }
    this.connectWS();
    this.syncPreviewPollingAndUnderlay();
    this.scheduleNativeBoundsSettle();
  }

  public override onDeactivate(): void {
    this.isActive = false;
    this.clearSettleTimers();
    this.stopPlayback();
    this.clearFrameBlobCache();
    this.disconnectWS();
    if (this.previewPollTimer !== null) {
      window.clearInterval(this.previewPollTimer);
      this.previewPollTimer = null;
    }
    this.revokePreviewBlobUrl();
    this.resizeObs?.disconnect();
    this.resizeObs = null;
    this.lastBoundsSig = "";
    document.documentElement.classList.remove("is-gatecam-underlay");
    try {
      getAndroidBridge()?.setGateCamPreviewVisible?.(false);
    } catch {
      // Ignore bridge error
    }
  }

  private clearSettleTimers(): void {
    for (const id of this.settleTimers) {
      window.clearTimeout(id);
    }
    this.settleTimers = [];
  }

  private scheduleNativeBoundsSettle(): void {
    if (!this.isActive || !this.isNativeUnderlay) return;
    this.clearSettleTimers();
    window.requestAnimationFrame(() => this.syncNativePreviewBounds(true));
    for (const delayMs of [80, 180, 300, 500]) {
      this.settleTimers.push(
        window.setTimeout(() => {
          this.syncNativePreviewBounds(false);
        }, delayMs)
      );
    }
  }

  private async apiJson<T>(path: string, method = "GET", body?: unknown): Promise<T> {
    const res = await fetch(resolveBackendUrl(path), {
      method,
      headers: body !== undefined ? { "Content-Type": "application/json" } : undefined,
      body: body !== undefined ? JSON.stringify(body) : undefined,
    });
    if (!res.ok) {
      throw new Error(`HTTP ${res.status}`);
    }
    return (await res.json()) as T;
  }

  private async refreshState(): Promise<void> {
    try {
      this.state = await this.apiJson<StateSnapshot>("/v1/gatecam/state");
      if (this.subTab === "review" && !this.inspectPass && !this.inspectLoading) {
        const firstId = this.inspectPassId || this.state.passes[0]?.passId || 0;
        if (firstId > 0) {
          void this.loadReviewPass(firstId, false);
        }
      }
      if (this.isActive) {
        this.render();
      }
    } catch {
      // Ignore transient startup error
    }
  }

  private connectWS(): void {
    if (this.ws || !this.isActive) return;
    const httpUrl = resolveBackendUrl("/v1/gatecam/ws");
    const wsUrl = httpUrl.startsWith("https:")
      ? "wss:" + httpUrl.slice(6)
      : httpUrl.startsWith("http:")
        ? "ws:" + httpUrl.slice(5)
        : `${window.location.protocol === "https:" ? "wss:" : "ws:"}//${window.location.host}${httpUrl}`;
    try {
      const sock = new WebSocket(wsUrl);
      this.ws = sock;
      sock.onmessage = (ev) => {
        if (!this.isActive) return;
        try {
          const msg = JSON.parse(String(ev.data)) as { type: string; payload: unknown };
          if (msg.type === "status") {
            this.state = msg.payload as StateSnapshot;
            if (this.subTab !== "review" && !this.dragState) {
              this.render();
            }
          } else if (msg.type === "hud" && this.state) {
            const hud = msg.payload as { camera: CameraStatus; sync: SyncStatus };
            const prevW = this.state.camInfo.frameWidth;
            const prevH = this.state.camInfo.frameHeight;
            const prevSupLen = this.state.camInfo.supportedFps?.length ?? 0;
            this.state.camInfo = hud.camera;
            this.state.sync = hud.sync;
            if (
              this.subTab === "live" &&
              !this.dragState &&
              (prevW !== hud.camera.frameWidth ||
                prevH !== hud.camera.frameHeight ||
                prevSupLen !== (hud.camera.supportedFps?.length ?? 0))
            ) {
              this.render();
            } else if (this.subTab === "live") {
              this.patchHudLive();
              this.syncNativePreviewBounds(false);
            }
          } else if (msg.type === "pass_added" && this.state) {
            const pa = msg.payload as { pass: PassSummary; stats: SessionStats };
            this.state.passes = [
              pa.pass,
              ...this.state.passes.filter((x) => x.passId !== pa.pass.passId),
            ];
            this.state.stats = pa.stats;
            if (this.subTab === "review" && !this.inspectPass && !this.inspectLoading) {
              void this.loadReviewPass(pa.pass.passId, false);
            } else if (!this.dragState) {
              this.render();
            }
          } else if (msg.type === "pass_updated" && this.state) {
            const pu = msg.payload as { pass: PassSummary; stats: SessionStats };
            this.state.passes = this.state.passes.map((x) =>
              x.passId === pu.pass.passId ? pu.pass : x
            );
            this.state.stats = pu.stats;
            if (this.subTab === "review" && this.inspectPassId === pu.pass.passId && !this.playTimer) {
              // Refresh RSSI departure backfill if updated in background
              void this.loadReviewPass(pu.pass.passId, true);
            } else if (this.subTab !== "review") {
              this.render();
            }
          } else if (msg.type === "pass_deleted" && this.state) {
            const pd = msg.payload as { passId: number; stats: SessionStats };
            this.state.passes = this.state.passes.filter((x) => x.passId !== pd.passId);
            this.state.stats = pd.stats;
            if (this.inspectPassId === pd.passId) {
              this.stopPlayback();
              this.clearFrameBlobCache();
              this.inspectPass = null;
              this.inspectPassId = this.state.passes[0]?.passId ?? 0;
              if (this.subTab === "review" && this.inspectPassId > 0) {
                void this.loadReviewPass(this.inspectPassId, false);
              }
            }
            this.render();
          } else if (msg.type === "passes_cleared" && this.state) {
            const pc = msg.payload as { stats: SessionStats };
            this.state.passes = [];
            this.state.stats = pc.stats;
            this.stopPlayback();
            this.clearFrameBlobCache();
            this.inspectPass = null;
            this.inspectPassId = 0;
            this.render();
          }
        } catch {
          // Ignore malformed WS frame
        }
      };
      sock.onclose = () => {
        if (this.ws === sock) {
          this.ws = null;
        }
        if (this.isActive) {
          this.wsRetryTimer = window.setTimeout(() => this.connectWS(), 1200);
        }
      };
    } catch {
      // Ignore WebSocket dial error
    }
  }

  private disconnectWS(): void {
    if (this.wsRetryTimer !== null) {
      window.clearTimeout(this.wsRetryTimer);
      this.wsRetryTimer = null;
    }
    if (this.ws) {
      try {
        this.ws.close();
      } catch {
        // Ignore
      }
      this.ws = null;
    }
  }

  private get isPlaying(): boolean {
    return this.playTimer !== null;
  }

  private estimatePassFps(p: PassRecord | null): number {
    const frames = p?.frames ?? [];
    if (frames.length >= 3) {
      const spanMs = frames[frames.length - 1].relToRfMs - frames[0].relToRfMs;
      if (spanMs > 1) {
        const fps = ((frames.length - 1) * 1000) / spanMs;
        if (fps >= 20 && fps <= 360) return fps;
      }
    }
    return this.state?.camInfo?.actualFps || this.state?.camera?.targetFps || 240;
  }

  private startPlayback(): void {
    if (!this.inspectPass || (this.inspectPass.frames?.length ?? 0) === 0) return;
    this.stopPlayback(false);
    // If sitting on the very last frame when Play is pressed, restart from frame 0
    if (this.inspectFrameIdx >= this.inspectPass.frames.length - 1) {
      this.inspectFrameIdx = 0;
      this.renderInspectorDynamicOnly();
    }
    this.playAccumFrames = 0;
    this.playLastTickMs = performance.now();
    this.playTimer = window.setInterval(() => {
      const p = this.inspectPass;
      if (!p || p.frames.length === 0) {
        this.stopPlayback(true);
        return;
      }
      const now = performance.now();
      const dtSec = Math.min(0.12, Math.max(0.001, (now - this.playLastTickMs) / 1000));
      this.playLastTickMs = now;
      const fps = this.estimatePassFps(p);
      this.playAccumFrames += dtSec * fps * this.playSpeed;
      const step = Math.floor(this.playAccumFrames);
      if (step >= 1) {
        this.playAccumFrames -= step;
        const nextIdx = this.inspectFrameIdx + step;
        if (nextIdx >= p.frames.length - 1) {
          this.inspectFrameIdx = p.frames.length - 1;
          this.renderInspectorDynamicOnly();
          // Loop cleanly back to frame 0 after reaching end of clip
          this.inspectFrameIdx = 0;
        } else {
          this.inspectFrameIdx = nextIdx;
          this.renderInspectorDynamicOnly();
        }
      }
    }, 24);
    this.patchPlayButtonDom();
  }

  private stopPlayback(updateDom = true): void {
    if (this.playTimer !== null) {
      window.clearInterval(this.playTimer);
      this.playTimer = null;
    }
    this.playAccumFrames = 0;
    if (updateDom) {
      this.patchPlayButtonDom();
    }
  }

  private patchPlayButtonDom(): void {
    const btn = this.el.querySelector<HTMLButtonElement>('[data-gc-act="toggle-play"]');
    if (btn) {
      btn.classList.toggle("is-playing", this.isPlaying);
      btn.innerHTML = `${this.isPlaying ? icons.pause(13) : icons.play(13)}<span>${this.isPlaying ? "Pause" : "Play"}</span>`;
    }
  }

  private syncPreviewPollingAndUnderlay(): void {
    const wantLive = this.isActive && this.subTab === "live" && Boolean(this.state?.enabled);
    if (this.isNativeUnderlay) {
      document.documentElement.classList.toggle("is-gatecam-underlay", wantLive);
      try {
        getAndroidBridge()?.setGateCamPreviewVisible?.(wantLive);
      } catch {
        // Ignore
      }
      if (wantLive) {
        this.syncNativePreviewBounds(true);
        this.scheduleNativeBoundsSettle();
        const stage = this.el.querySelector<HTMLElement>("#gc-live-stage");
        if (stage && typeof ResizeObserver !== "undefined") {
          this.resizeObs?.disconnect();
          this.resizeObs = new ResizeObserver(() => this.syncNativePreviewBounds(true));
          this.resizeObs.observe(stage);
        }
      } else {
        this.resizeObs?.disconnect();
        this.resizeObs = null;
        this.lastBoundsSig = "";
      }
    } else {
      if (this.previewPollTimer !== null) {
        window.clearInterval(this.previewPollTimer);
        this.previewPollTimer = null;
      }
      this.previewInFlight = false;
      if (wantLive) {
        void this.pollLivePreviewFrame();
        this.previewPollTimer = window.setInterval(() => {
          void this.pollLivePreviewFrame();
        }, 85);
      }
    }
  }

  private revokePreviewBlobUrl(): void {
    if (this.lastPreviewBlobUrl) {
      try {
        URL.revokeObjectURL(this.lastPreviewBlobUrl);
      } catch {
        // Ignore
      }
      this.lastPreviewBlobUrl = "";
    }
    this.lastPreviewOkAtMs = 0;
  }

  private clearLivePreviewDisplay(): void {
    this.revokePreviewBlobUrl();
    const curImg = this.el.querySelector<HTMLImageElement>("[data-gc-remote-preview]");
    if (curImg) {
      curImg.removeAttribute("src");
      curImg.style.opacity = "0";
    }
    const emptyEl = this.el.querySelector<HTMLElement>("[data-gc-preview-empty]");
    if (emptyEl) {
      emptyEl.style.display = "flex";
    }
  }

  private sourceSignatureFor(ci: CameraStatus): string {
    return `${ci.sourceMode || ""}|${ci.devicePath || ""}|${ci.simulated ? "sim" : "hw"}`;
  }

  private async pollLivePreviewFrame(): Promise<void> {
    if (this.previewInFlight || !this.isActive || this.subTab !== "live") return;
    const img = this.el.querySelector<HTMLImageElement>("[data-gc-remote-preview]");
    if (!img) return;
    this.previewInFlight = true;
    const handleNoFrame = () => {
      if (!this.lastPreviewBlobUrl) return;
      const camInactive = this.state ? !this.state.camInfo.active : false;
      const staleMs = this.lastPreviewOkAtMs > 0 ? performance.now() - this.lastPreviewOkAtMs : 9999;
      if (camInactive || staleMs > 1600) {
        this.clearLivePreviewDisplay();
      }
    };
    try {
      const res = await fetch(resolveBackendUrl(`/v1/gatecam/preview.jpg?t=${Date.now()}`), {
        cache: "no-store",
      });
      if (!res.ok) {
        handleNoFrame();
        return;
      }
      const blob = await res.blob();
      if (blob.size < 64 || !this.isActive || this.subTab !== "live") {
        handleNoFrame();
        return;
      }
      const nextUrl = URL.createObjectURL(blob);
      await this.decodeImageUrl(nextUrl);
      if (!this.isActive || this.subTab !== "live") {
        URL.revokeObjectURL(nextUrl);
        return;
      }
      const prevUrl = this.lastPreviewBlobUrl;
      this.lastPreviewBlobUrl = nextUrl;
      this.lastPreviewOkAtMs = performance.now();
      if (this.state) {
        this.lastPreviewSourceSig = this.sourceSignatureFor(this.state.camInfo);
      }
      const curImg = this.el.querySelector<HTMLImageElement>("[data-gc-remote-preview]");
      if (curImg) {
        curImg.src = nextUrl;
        curImg.style.opacity = "";
      }
      const emptyEl = this.el.querySelector<HTMLElement>("[data-gc-preview-empty]");
      if (emptyEl) {
        emptyEl.style.display = "none";
      }
      if (prevUrl && prevUrl !== nextUrl) {
        try {
          URL.revokeObjectURL(prevUrl);
        } catch {
          // Ignore
        }
      }
    } catch {
      handleNoFrame();
    } finally {
      this.previewInFlight = false;
    }
  }

  private syncNativePreviewBounds(force: boolean): void {
    if (!this.isActive || !this.isNativeUnderlay || this.subTab !== "live") return;
    const stage = this.el.querySelector<HTMLElement>("#gc-live-stage");
    if (!stage) return;
    const r = stage.getBoundingClientRect();
    if (r.width <= 2 || r.height <= 2) return;
    const dpr = window.devicePixelRatio || 1;
    const sig = `${Math.round(r.left * 2)},${Math.round(r.top * 2)},${Math.round(r.width * 2)},${Math.round(r.height * 2)},${dpr.toFixed(2)}`;
    if (!force && sig === this.lastBoundsSig) return;
    this.lastBoundsSig = sig;
    try {
      getAndroidBridge()?.setGateCamPreviewBounds?.(r.left, r.top, r.width, r.height, dpr);
    } catch {
      // Ignore
    }
  }

  private patchHudLive(): void {
    if (!this.state) return;
    const nextSig = this.sourceSignatureFor(this.state.camInfo);
    if (this.lastPreviewSourceSig && nextSig !== this.lastPreviewSourceSig) {
      this.lastPreviewSourceSig = nextSig;
      this.clearLivePreviewDisplay();
    } else if (!this.state.camInfo.active && this.lastPreviewBlobUrl) {
      const staleMs = this.lastPreviewOkAtMs > 0 ? performance.now() - this.lastPreviewOkAtMs : 9999;
      if (staleMs > 1600) {
        this.clearLivePreviewDisplay();
      }
    }
    const hudTxt = this.el.querySelector<HTMLElement>("[data-gc-hud-text]");
    if (hudTxt) {
      hudTxt.textContent = this.fmtLiveTopStatus(this.state);
    }
    const emptySub = this.el.querySelector<HTMLElement>("[data-gc-preview-empty-sub]");
    if (emptySub) {
      emptySub.textContent = this.state.camInfo.lastError || "Waiting for camera stream…";
    }
    const syncDot = this.el.querySelector<HTMLElement>("[data-gc-sync-dot]");
    if (syncDot) {
      syncDot.classList.toggle(
        "is-up",
        Boolean(this.state.sync.connected && this.state.sync.clockLocked)
      );
    }
  }

  private fmtLiveTopStatus(st: StateSnapshot): string {
    const ci = st.camInfo;
    if (!ci.active) {
      return ci.lastError ? `Camera paused (${ci.lastError})` : "Starting camera…";
    }
    const parts: string[] = [];
    if (ci.actualFps > 0) parts.push(`${Math.round(ci.actualFps)} fps`);
    if (ci.captureWidth && ci.captureHeight) {
      parts.push(`${ci.captureWidth}×${ci.captureHeight}`);
    }
    if (ci.ringSpanMs > 0) parts.push(`${(ci.ringSpanMs / 1000).toFixed(1)}s`);
    if (st.camera.shutterUs > 0) {
      parts.push(`1/${Math.round(1_000_000 / st.camera.shutterUs)}s`);
    }
    const live = st.sync?.liveRssi ?? [];
    if (live.length > 0) {
      const top = live[0];
      parts.push(`${top.callsign} ${top.rssiDbm.toFixed(0)} dBm`);
    } else if (ci.sourceMode === "network" && ci.bridgeRttMs !== undefined) {
      parts.push(`LAN ${ci.bridgeRttMs.toFixed(1)}ms`);
    } else if (ci.iso) {
      parts.push(`ISO ${ci.iso}`);
    }
    return parts.join(" · ") || "Camera active";
  }

  private async scanHardwareSources(): Promise<void> {
    if (this.bridgeScanBusy) return;
    this.bridgeScanBusy = true;
    if (this.subTab === "settings") this.render();
    try {
      const res = await this.apiJson<{
        bridges?: DiscoveredCamBridge[];
        usbDevices?: DiscoveredUsbCamera[];
      }>("/v1/gatecam/bridges");
      this.discoveredBridges = res.bridges ?? [];
      this.discoveredUsbCams = res.usbDevices ?? [];
    } catch {
      // Ignore on pure WASM demo
    } finally {
      this.bridgeScanBusy = false;
      if (this.isActive && this.subTab === "settings") {
        this.render();
      }
    }
  }

  private setSubTab(next: SubTab, pushHistory = true): void {
    if (this.subTab === next) return;
    if (next !== "review") {
      this.stopPlayback(false);
    }
    this.subTab = next;
    if (pushHistory && getCurrentParsedHash().route === "gatecam") {
      const desired = next === "live" ? "#/gatecam" : `#/gatecam/${next}`;
      if (location.hash !== desired) {
        pushAppHash(desired);
      }
    }
    if (next === "review" && !this.inspectPass && !this.inspectLoading) {
      const targetId = this.inspectPassId || this.state?.passes[0]?.passId || 0;
      if (targetId > 0) {
        void this.loadReviewPass(targetId, false);
        return;
      }
    }
    if (next === "settings" && !this.isNativeUnderlay) {
      void this.scanHardwareSources();
    }
    this.render();
    this.scrollActiveTabIntoView();
  }

  private clearFrameBlobCache(): void {
    this.reviewPassSeq++;
    this.frameDecodeBusy = false;
    this.pendingStageFrameIdx = null;
    for (const objUrl of this.frameBlobUrls.values()) {
      try {
        URL.revokeObjectURL(objUrl);
      } catch {
        // Ignore
      }
    }
    this.frameBlobUrls.clear();
  }

  private frameUrlForPass(passId: number, idx: number): string {
    const key = `${passId}:${idx}`;
    return (
      this.frameBlobUrls.get(key) ??
      resolveBackendUrl(`/v1/gatecam/passes/${passId}/frames/${idx}.jpg`)
    );
  }

  private async fetchAndCacheFrameBlobUrl(
    passId: number,
    idx: number,
    seq: number
  ): Promise<string> {
    const key = `${passId}:${idx}`;
    const existing = this.frameBlobUrls.get(key);
    if (existing) return existing;
    const rawUrl = resolveBackendUrl(`/v1/gatecam/passes/${passId}/frames/${idx}.jpg`);
    try {
      const res = await fetch(rawUrl);
      if (!res.ok) return rawUrl;
      const blob = await res.blob();
      if (this.reviewPassSeq !== seq || !this.isActive) {
        return rawUrl;
      }
      const prev = this.frameBlobUrls.get(key);
      if (prev) return prev;
      const objUrl = URL.createObjectURL(blob);
      this.frameBlobUrls.set(key, objUrl);
      return objUrl;
    } catch {
      return rawUrl;
    }
  }

  private async decodeImageUrl(src: string): Promise<void> {
    const probe = new Image();
    probe.decoding = "async";
    probe.src = src;
    try {
      if (typeof probe.decode === "function") {
        await probe.decode();
      }
    } catch {
      // Ignore decode failure
    }
  }

  private prefetchPassFramesInBackground(p: PassRecord, seq: number): void {
    if (!p.frames || p.frames.length === 0 || p.framesPurged) return;
    const total = p.frames.length;
    const start = Math.max(0, Math.min(total - 1, p.crossingFrameIdx || 0));
    // Order outward from the crossing frame, then forward from 0 so both instant scrubbing and Play hit RAM
    const order: number[] = [];
    const seen = new Set<number>();
    const pushIdx = (k: number) => {
      if (k >= 0 && k < total && !seen.has(k)) {
        seen.add(k);
        order.push(k);
      }
    };
    pushIdx(start);
    for (let d = 1; d <= 20; d++) {
      pushIdx(start - d);
      pushIdx(start + d);
    }
    for (let k = 0; k < total; k++) {
      pushIdx(k);
    }

    let cursor = 0;
    const worker = async () => {
      while (cursor < order.length && this.reviewPassSeq === seq && this.isActive) {
        const idx = order[cursor++];
        await this.fetchAndCacheFrameBlobUrl(p.passId, idx, seq);
      }
    };
    // 3 lightweight concurrent loopback readers populate ~140 frames in ~120 ms without starving UI
    for (let w = 0; w < 3; w++) {
      void worker();
    }
  }

  private syncStageFrameAtomically(targetIdx: number): void {
    this.pendingStageFrameIdx = targetIdx;
    if (this.frameDecodeBusy) return;
    this.frameDecodeBusy = true;
    const seq = this.reviewPassSeq;

    void (async () => {
      try {
        while (this.pendingStageFrameIdx !== null && this.reviewPassSeq === seq && this.isActive) {
          const idx = this.pendingStageFrameIdx;
          this.pendingStageFrameIdx = null;
          const p = this.inspectPass;
          const f = p?.frames?.[idx];
          if (!p || !f) break;

          const url = p.framesPurged
            ? resolveBackendUrl(`/v1/gatecam/passes/${p.passId}/thumb.jpg`)
            : await this.fetchAndCacheFrameBlobUrl(p.passId, idx, seq);
          await this.decodeImageUrl(url);

          if (this.reviewPassSeq !== seq || !this.isActive || this.inspectPass?.passId !== p.passId) {
            break;
          }
          const img = this.el.querySelector<HTMLImageElement>("#gc-insp-img");
          const svg = this.el.querySelector<HTMLElement>("#gc-insp-svg");
          if (img) {
            img.src = url;
          }
          if (svg) {
            svg.innerHTML = this.renderInspectorOverlaySVG(p, f);
          }
        }
      } finally {
        if (this.reviewPassSeq === seq) {
          this.frameDecodeBusy = false;
        }
      }
    })();
  }

  private scrollActiveTabIntoView(): void {
    const activeBtn = this.el.querySelector<HTMLElement>(`[data-gc-tab="${this.subTab}"]`);
    activeBtn?.scrollIntoView({ block: "nearest", inline: "nearest", behavior: "smooth" });
  }

  private async openPassInReview(passId: number): Promise<void> {
    this.stopPlayback(false);
    this.subTab = "review";
    await this.loadReviewPass(passId, false);
    this.scrollActiveTabIntoView();
  }

  private async loadReviewPass(passId: number, keepCurrentFrame: boolean): Promise<void> {
    const switchingPass = !keepCurrentFrame || this.inspectPass?.passId !== passId;
    if (switchingPass) {
      this.stopPlayback(false);
      this.clearFrameBlobCache();
    }
    const seq = this.reviewPassSeq;
    this.inspectPassId = passId;
    this.inspectLoading = true;
    if (!keepCurrentFrame && !this.inspectPass) {
      this.render();
    }
    try {
      const p = await this.apiJson<PassRecord>(`/v1/gatecam/passes/${passId}`);
      if (this.inspectPassId !== passId || this.reviewPassSeq !== seq) return;
      const maxIdx = Math.max(0, (p.frames?.length ?? 1) - 1);
      const nextFrameIdx = keepCurrentFrame
        ? Math.max(0, Math.min(maxIdx, this.inspectFrameIdx))
        : Math.max(0, Math.min(maxIdx, p.crossingFrameIdx || 0));

      // Pre-decode the initial frame BEFORE swapping DOM so the new pass's image and OpenCV box
      // paint on the exact same frame with zero lingering image/box from the previous pass.
      if (switchingPass && (p.frames?.length ?? 0) > 0 && !p.framesPurged) {
        const initUrl = await this.fetchAndCacheFrameBlobUrl(p.passId, nextFrameIdx, seq);
        await this.decodeImageUrl(initUrl);
        if (this.inspectPassId !== passId || this.reviewPassSeq !== seq) return;
      }

      this.inspectPass = p;
      this.inspectFrameIdx = nextFrameIdx;
      if (switchingPass) {
        this.prefetchPassFramesInBackground(p, seq);
      }
    } catch {
      if (this.inspectPassId === passId) {
        this.inspectPass = null;
      }
    } finally {
      if (this.inspectPassId === passId) {
        this.inspectLoading = false;
      }
      if (this.isActive && this.reviewPassSeq === seq) {
        this.render();
      }
    }
  }

  private gateGeometrySVG(g: GateLine, interactive: boolean, W: number, H: number): string {
    const x1 = g.p1x * W;
    const y1 = g.p1y * H;
    const x2 = g.p2x * W;
    const y2 = g.p2y * H;
    const dx = x2 - x1;
    const dy = y2 - y1;
    const len = Math.hypot(dx, dy) || 1;
    const tx = dx / len;
    const ty = dy / len;
    const nx = g.dirSign * ty;
    const ny = -g.dirSign * tx;
    const mx = 0.5 * (x1 + x2);
    const my = 0.5 * (y1 + y2);
    const ax = mx + nx * 34;
    const ay = my + ny * 34;
    const hw = tx * 8;
    const hy = ty * 8;
    const bx = ax - nx * 10;
    const by = ay - ny * 10;

    return `
      ${
        interactive && !g.locked
          ? `<line x1="${x1.toFixed(1)}" y1="${y1.toFixed(1)}" x2="${x2.toFixed(1)}" y2="${y2.toFixed(1)}"
                   stroke="transparent" stroke-width="46" stroke-linecap="round" data-gc-handle="line" style="cursor:move;" />`
          : ""
      }
      <line x1="${x1.toFixed(1)}" y1="${y1.toFixed(1)}" x2="${x2.toFixed(1)}" y2="${y2.toFixed(1)}"
            stroke="#d4ff3a" stroke-width="2.6" pointer-events="none" />
      <line x1="${mx.toFixed(1)}" y1="${my.toFixed(1)}" x2="${bx.toFixed(1)}" y2="${by.toFixed(1)}"
            stroke="#d4ff3a" stroke-width="2.2" pointer-events="none" />
      <polygon points="${ax.toFixed(1)},${ay.toFixed(1)} ${(bx + hw).toFixed(1)},${(by + hy).toFixed(1)} ${(bx - hw).toFixed(1)},${(by - hy).toFixed(1)}"
               fill="#d4ff3a" pointer-events="none" />
      ${
        interactive && !g.locked
          ? `<g data-gc-handle="p1" style="cursor:grab;">
               <circle cx="${x1.toFixed(1)}" cy="${y1.toFixed(1)}" r="38" fill="transparent" />
               <circle cx="${x1.toFixed(1)}" cy="${y1.toFixed(1)}" r="10.5" fill="rgba(212,255,58,0.22)" stroke="#d4ff3a" stroke-width="2.4" />
               <circle cx="${x1.toFixed(1)}" cy="${y1.toFixed(1)}" r="3.2" fill="#d4ff3a" />
             </g>
             <g data-gc-handle="p2" style="cursor:grab;">
               <circle cx="${x2.toFixed(1)}" cy="${y2.toFixed(1)}" r="38" fill="transparent" />
               <circle cx="${x2.toFixed(1)}" cy="${y2.toFixed(1)}" r="10.5" fill="rgba(212,255,58,0.22)" stroke="#d4ff3a" stroke-width="2.4" />
               <circle cx="${x2.toFixed(1)}" cy="${y2.toFixed(1)}" r="3.2" fill="#d4ff3a" />
             </g>`
          : ""
      }
    `;
  }

  private renderBadge(status: PassSummary["status"], conf: number): string {
    if (status === "AUTO") {
      return `<span class="gc-badge is-auto">AUTO ${Math.round(conf * 100)}%</span>`;
    }
    if (status === "MANUAL") {
      return `<span class="gc-badge is-manual">MANUAL</span>`;
    }
    if (status === "EXCLUDED") {
      return `<span class="gc-badge is-excl">EXCLUDED</span>`;
    }
    return `<span class="gc-badge is-warn">REVIEW</span>`;
  }

  private renderPassCard(p: PassSummary): string {
    const subTxt =
      p.lapNumber && p.lapRfSec !== undefined
        ? `Lap ${p.lapNumber} · ${p.lapRfSec.toFixed(3)}s (${fmtSigned(p.lapDeltaMs, 2)})`
        : `Start Pass · ${p.peakRssiDbm.toFixed(0)} dBm`;
    const biasHtml =
      p.status === "NEEDS_MANUAL"
        ? `<span class="gc-pass-bias mono" style="color:var(--text-3);">No drone</span>`
        : `<span class="gc-pass-bias mono">${fmtSigned(p.gateBiasMs, 2)}</span>`;
    const thumbSrc = resolveBackendUrl(`/v1/gatecam/passes/${p.passId}/thumb.jpg`);
    const isSelected = p.passId === this.inspectPassId;
    return `
      <div class="gc-pass-card ${isSelected ? "is-selected" : ""}" data-gc-open-pass="${p.passId}">
        <img class="gc-pass-thumb" src="${thumbSrc}" alt="Pass ${p.passId}" loading="lazy" />
        <div class="gc-pass-meta">
          <div class="gc-pass-title">#${p.passId} ${esc(p.callsign)}</div>
          <div class="gc-pass-sub mono">${subTxt}</div>
        </div>
        <div class="gc-pass-right">
          ${biasHtml}
          ${this.renderBadge(p.status, p.confidence)}
        </div>
        <button type="button" class="gc-del-btn" data-gc-del-pass="${p.passId}" title="Delete pass #${p.passId}" aria-label="Delete pass #${p.passId}">
          ${icons.trash(14)}
        </button>
      </div>
    `;
  }

  private computeTimelineScale(p: PassRecord) {
    const W = 600;
    const H = 128;
    const padL = 48;
    const padR = 14;
    const padT = 8;
    const padB = 29;
    const plotW = W - padL - padR;
    const plotH = H - padT - padB;

    const frames = p.frames ?? [];
    const trace = p.rssiTrace ?? [];
    const clipMinMs = frames.length > 0 ? frames[0].relToRfMs : -300;
    const clipMaxMs = frames.length > 0 ? frames[frames.length - 1].relToRfMs : 300;

    // Use a fixed symmetric ±500 ms (1.0 s) ruler centered at 0 ms so pixel distance between the
    // yellow RF dot and green Cam dot always has the exact same millisecond scale from pass to pass.
    // Only step up to ±1000 ms (or ±2500 ms) if an outlier pass's visual crossing lies outside ±440 ms.
    const hasCamCrossing = p.status !== "NEEDS_MANUAL" && Boolean(p.camTimestampUs);
    const camRelMs = hasCamCrossing ? (p.camTimestampUs - p.rfTimestampUs) / 1000.0 : 0;
    const absCamMs = Math.abs(camRelMs);
    let halfSpanMs = 500;
    if (this.timelineFullRange) {
      halfSpanMs = 2500;
    } else if (absCamMs > 940) {
      halfSpanMs = 2500;
    } else if (absCamMs > 440) {
      halfSpanMs = 1000;
    }
    const minRel = -halfSpanMs;
    const maxRel = halfSpanMs;
    const spanMs = maxRel - minRel;

    const rawEnter = this.state?.sync?.provenance?.enterThresholdDbm;
    const enterDbm = typeof rawEnter === "number" && rawEnter > -115 && rawEnter < 0 ? rawEnter : null;

    const dbmVals: number[] = [];
    for (const s of trace) {
      if (s.rssiDbm > -118 && s.rssiDbm < 0) dbmVals.push(s.rssiDbm);
    }
    if (p.peakRssiDbm > -118 && p.peakRssiDbm < 0) dbmVals.push(p.peakRssiDbm);
    if (enterDbm !== null) dbmVals.push(enterDbm);

    let minDbm = -96;
    let maxDbm = -44;
    if (dbmVals.length > 0) {
      minDbm = Math.floor(Math.min(...dbmVals) - 3);
      maxDbm = Math.ceil(Math.max(...dbmVals) + 4.5);
      if (maxDbm - minDbm < 15) {
        const mid = 0.5 * (minDbm + maxDbm);
        minDbm = Math.floor(mid - 7.5);
        maxDbm = Math.ceil(mid + 7.5);
      }
      minDbm = Math.max(-116, minDbm);
      maxDbm = Math.min(-10, maxDbm);
    }
    const spanDbm = Math.max(1, maxDbm - minDbm);

    const xOfMs = (ms: number) => padL + ((ms - minRel) / spanMs) * plotW;
    const yOfDbm = (dbm: number) => {
      const clamped = Math.max(minDbm, Math.min(maxDbm, dbm));
      return padT + ((maxDbm - clamped) / spanDbm) * plotH;
    };

    return {
      W,
      H,
      padL,
      padR,
      padT,
      padB,
      plotW,
      plotH,
      minRel,
      maxRel,
      clipMinMs,
      clipMaxMs,
      minDbm,
      maxDbm,
      enterDbm,
      xOfMs,
      yOfDbm,
    };
  }

  private interpRssiAtMs(trace: PassRecord["rssiTrace"], relMs: number): number | null {
    if (!trace || trace.length === 0) return null;
    if (relMs <= trace[0].relMs) return trace[0].rssiDbm;
    const last = trace[trace.length - 1];
    if (relMs >= last.relMs) return last.rssiDbm;
    for (let i = 0; i < trace.length - 1; i++) {
      const a = trace[i];
      const b = trace[i + 1];
      if (relMs >= a.relMs && relMs <= b.relMs) {
        const dt = b.relMs - a.relMs;
        if (dt <= 0.001) return a.rssiDbm;
        return a.rssiDbm + ((relMs - a.relMs) / dt) * (b.rssiDbm - a.rssiDbm);
      }
    }
    return last.rssiDbm;
  }

  private renderTimelineSVG(p: PassRecord, curIdx: number): string {
    const frames = p.frames ?? [];
    if (frames.length === 0) return "";
    const sc = this.computeTimelineScale(p);
    const { W, H, padL, padR, padT, plotW, plotH, minRel, maxRel, clipMinMs, clipMaxMs, minDbm, maxDbm, enterDbm } = sc;
    const botY = padT + plotH;
    const midY = padT + plotH * 0.5;
    const midDbm = Math.round(0.5 * (minDbm + maxDbm));

    const trace = p.rssiTrace ?? [];
    let rssiPath = "";
    let rssiArea = "";
    trace.forEach((s, idx) => {
      const x = sc.xOfMs(s.relMs);
      const y = sc.yOfDbm(s.rssiDbm);
      rssiPath += `${idx === 0 ? "M" : "L"}${x.toFixed(1)},${y.toFixed(1)} `;
    });
    if (trace.length > 1) {
      const x0 = sc.xOfMs(trace[0].relMs).toFixed(1);
      const xN = sc.xOfMs(trace[trace.length - 1].relMs).toFixed(1);
      rssiArea = `${rssiPath}L${xN},${botY.toFixed(1)} L${x0},${botY.toFixed(1)} Z`;
    }

    const xClip0 = Math.max(padL, Math.min(padL + plotW, sc.xOfMs(clipMinMs)));
    const xClip1 = Math.max(padL, Math.min(padL + plotW, sc.xOfMs(clipMaxMs)));
    const clipW = Math.max(2, xClip1 - xClip0);

    // Fixed RF crossing point (0 ms) on the RSSI curve
    const xRF = sc.xOfMs(0);
    const rfZeroDbm = this.interpRssiAtMs(trace, 0) ?? p.peakRssiDbm;
    const yRF = sc.yOfDbm(rfZeroDbm);

    // Fixed visual camera crossing point on the RSSI curve
    const hasCamCrossing = p.status !== "NEEDS_MANUAL" && Boolean(p.camTimestampUs);
    const camRelMs = hasCamCrossing ? (p.camTimestampUs - p.rfTimestampUs) / 1000.0 : null;
    const xCam = camRelMs !== null ? sc.xOfMs(camRelMs) : null;
    const rfCamDbm = camRelMs !== null ? (this.interpRssiAtMs(trace, camRelMs) ?? rfZeroDbm) : null;
    const yCam = rfCamDbm !== null ? sc.yOfDbm(rfCamDbm) : null;

    // Moving playback cursor
    const curFrame = frames[curIdx];
    const curRel = curFrame?.relToRfMs ?? 0;
    const xCur = Math.max(padL, Math.min(padL + plotW, sc.xOfMs(curRel)));
    const curDbm = this.interpRssiAtMs(trace, curRel);
    const yCur = curDbm !== null ? sc.yOfDbm(curDbm) : midY;

    const fmtTick = (ms: number) =>
      Math.abs(ms) < 0.5
        ? "0 ms"
        : maxRel - minRel >= 1800
          ? `${ms > 0 ? "+" : ""}${(ms / 1000).toFixed(1)}s`
          : `${ms > 0 ? "+" : ""}${Math.round(ms)} ms`;

    const rfLabelOnLeft = xCam !== null && xCam >= xRF;
    const rfLblX = rfLabelOnLeft ? xRF - 6 : xRF + 6;
    const rfLblAnchor = rfLabelOnLeft ? "end" : "start";
    const rfLblY = padT + 10;

    return `
      <svg class="gc-tl-svg" id="gc-insp-timeline" data-gc-interactive="1" viewBox="0 0 ${W} ${H}">
        <defs>
          <linearGradient id="gc-tl-rf-grad" x1="0" y1="0" x2="0" y2="1">
            <stop offset="0%" class="gc-tl-rf-stop-top" />
            <stop offset="100%" class="gc-tl-rf-stop-bot" />
          </linearGradient>
          <clipPath id="gc-tl-clip">
            <rect x="${padL}" y="${padT - 6}" width="${plotW}" height="${plotH + 12}" />
          </clipPath>
        </defs>
        <rect x="${xClip0.toFixed(1)}" y="${padT}" width="${clipW.toFixed(1)}" height="${plotH}" fill="rgba(52, 211, 153, 0.08)" />
        <line x1="${xClip0.toFixed(1)}" y1="${padT}" x2="${xClip0.toFixed(1)}" y2="${botY}" stroke="rgba(52, 211, 153, 0.28)" stroke-dasharray="2 3" />
        <line x1="${xClip1.toFixed(1)}" y1="${padT}" x2="${xClip1.toFixed(1)}" y2="${botY}" stroke="rgba(52, 211, 153, 0.28)" stroke-dasharray="2 3" />

        <line x1="${padL}" y1="${padT}" x2="${W - padR}" y2="${padT}" stroke="rgba(163, 168, 179, 0.14)" />
        <line x1="${padL}" y1="${midY.toFixed(1)}" x2="${W - padR}" y2="${midY.toFixed(1)}" stroke="rgba(163, 168, 179, 0.18)" stroke-dasharray="3 4" />
        <line x1="${padL}" y1="${botY}" x2="${W - padR}" y2="${botY}" stroke="rgba(163, 168, 179, 0.24)" />

        <text x="12" y="${midY.toFixed(1)}" text-anchor="middle" transform="rotate(-90 12 ${midY.toFixed(1)})" fill="var(--text-3)" font-size="9" font-weight="600" font-family="monospace">dBm</text>
        <text x="${padL - 5}" y="${padT + 4}" text-anchor="end" fill="var(--text-3)" font-size="9.5" font-family="monospace">${maxDbm}</text>
        <text x="${padL - 5}" y="${(midY + 3).toFixed(1)}" text-anchor="end" fill="var(--text-3)" font-size="9.5" font-family="monospace">${midDbm}</text>
        <text x="${padL - 5}" y="${botY}" text-anchor="end" fill="var(--text-3)" font-size="9.5" font-family="monospace">${minDbm}</text>

        ${
          enterDbm !== null && enterDbm >= minDbm && enterDbm <= maxDbm
            ? `<line x1="${padL}" y1="${sc.yOfDbm(enterDbm).toFixed(1)}" x2="${W - padR}" y2="${sc.yOfDbm(enterDbm).toFixed(1)}"
                     stroke="rgba(251, 191, 36, 0.35)" stroke-width="1" stroke-dasharray="4 3" />`
            : ""
        }

        <g clip-path="url(#gc-tl-clip)">
          ${rssiArea ? `<path d="${rssiArea}" fill="url(#gc-tl-rf-grad)" />` : ""}
          ${rssiPath ? `<path d="${rssiPath}" fill="none" class="gc-tl-rssi-line" stroke-width="2" stroke-linejoin="round" />` : ""}

          ${
            xRF >= padL && xRF <= padL + plotW
              ? `<line x1="${xRF.toFixed(1)}" y1="${padT}" x2="${xRF.toFixed(1)}" y2="${botY}" class="gc-tl-rf-line" stroke-width="1.3" stroke-dasharray="3 2" />`
              : ""
          }
          ${
            xCam !== null && xCam >= padL && xCam <= padL + plotW
              ? `<line x1="${xCam.toFixed(1)}" y1="${padT}" x2="${xCam.toFixed(1)}" y2="${botY}" stroke="rgba(52, 211, 153, 0.55)" stroke-width="1.3" stroke-dasharray="3 2" />`
              : ""
          }

          <line id="gc-tl-playhead" class="gc-tl-playhead-line" x1="${xCur.toFixed(1)}" y1="${padT}" x2="${xCur.toFixed(1)}" y2="${botY}" stroke-width="1.5" />
          <circle id="gc-tl-playhead-dot" class="gc-tl-playhead-dot" cx="${xCur.toFixed(1)}" cy="${yCur.toFixed(1)}" r="3.2" stroke-width="1.7" visibility="${curDbm !== null ? "visible" : "hidden"}" />

          ${
            xRF >= padL && xRF <= padL + plotW
              ? `<circle class="gc-tl-marker-dot gc-tl-rf-dot" cx="${xRF.toFixed(1)}" cy="${yRF.toFixed(1)}" r="4.8" stroke-width="1.6" />`
              : ""
          }
          ${
            xCam !== null && yCam !== null && xCam >= padL && xCam <= padL + plotW
              ? `<circle class="gc-tl-marker-dot" cx="${xCam.toFixed(1)}" cy="${yCam.toFixed(1)}" r="4.8" fill="#34d399" stroke-width="1.6" />`
              : ""
          }
          ${
            xRF >= padL && xRF <= padL + plotW
              ? `<text x="${rfLblX.toFixed(1)}" y="${rfLblY.toFixed(1)}" text-anchor="${rfLblAnchor}" class="gc-tl-rf-lbl" font-size="9.5" font-weight="700" font-family="monospace">RF</text>`
              : ""
          }
        </g>

        <text x="${padL}" y="${H - 3}" text-anchor="start" fill="var(--text-3)" font-size="9.5" font-family="monospace">${fmtTick(minRel)}</text>
        ${
          xRF >= padL + 36 && xRF <= padL - 36 + plotW
            ? `<text x="${xRF.toFixed(1)}" y="${H - 3}" text-anchor="middle" fill="var(--text-3)" font-size="9.5" font-family="monospace">0 ms</text>`
            : ""
        }
        <text x="${W - padR}" y="${H - 3}" text-anchor="end" fill="var(--text-3)" font-size="9.5" font-family="monospace">${fmtTick(maxRel)}</text>
        <g id="gc-tl-playhead-handle" transform="translate(${xCur.toFixed(1)}, ${(botY + 7.5).toFixed(1)})" class="gc-tl-cur-handle">
          <line x1="0" y1="-7.5" x2="0" y2="-6" class="gc-tl-playhead-line" stroke-width="1.5" />
          <rect x="-11.5" y="-6" width="23" height="12" rx="6" class="gc-tl-cur-pill" />
          <line x1="-5.8" y1="0" x2="5.8" y2="0" class="gc-tl-cur-arrow" />
          <polyline points="-3.3,-2.5 -6.2,0 -3.3,2.5" fill="none" class="gc-tl-cur-arrow" />
          <polyline points="3.3,-2.5 6.2,0 3.3,2.5" fill="none" class="gc-tl-cur-arrow" />
        </g>
      </svg>
    `;
  }

  private renderInspectorOverlaySVG(p: PassRecord, f: FrameObservation | undefined): string {
    const W = f?.frameWidth || 640;
    const H = f?.frameHeight || 360;
    let out = this.gateGeometrySVG(p.gateSnapshot, false, W, H);
    if (p.frames) {
      const trackFrames: FrameObservation[] = [];
      const pts: string[] = [];
      for (const fr of p.frames) {
        if (fr.onTrack) {
          trackFrames.push(fr);
          pts.push(`${(fr.blobCx * W).toFixed(1)},${(fr.blobCy * H).toFixed(1)}`);
        }
      }
      if (pts.length >= 2) {
        out += `<polyline points="${pts.join(" ")}" fill="none" stroke="rgba(52,211,153,0.62)" stroke-width="2.2" stroke-linecap="round" stroke-linejoin="round" />`;
      }

      // Plot the yellow RF crossing point (relToRfMs === 0) directly along the drone's 2D trajectory
      // so you can immediately see whether RF triggered before or after the gate line.
      if (trackFrames.length >= 2) {
        const firstT = trackFrames[0];
        const lastT = trackFrames[trackFrames.length - 1];
        let rfX = 0;
        let rfY = 0;
        let anchorX: number | null = null;
        let anchorY: number | null = null;

        if (0 >= firstT.relToRfMs && 0 <= lastT.relToRfMs) {
          for (let i = 0; i < trackFrames.length - 1; i++) {
            const a = trackFrames[i];
            const b = trackFrames[i + 1];
            if (0 >= a.relToRfMs && 0 <= b.relToRfMs) {
              const dt = b.relToRfMs - a.relToRfMs;
              const u = dt > 0.01 ? (0 - a.relToRfMs) / dt : 0;
              rfX = (a.blobCx + u * (b.blobCx - a.blobCx)) * W;
              rfY = (a.blobCy + u * (b.blobCy - a.blobCy)) * H;
              break;
            }
          }
        } else {
          const totalDt = Math.max(1, lastT.relToRfMs - firstT.relToRfMs);
          const vxPerMs = ((lastT.blobCx - firstT.blobCx) * W) / totalDt;
          const vyPerMs = ((lastT.blobCy - firstT.blobCy) * H) / totalDt;
          if (0 < firstT.relToRfMs) {
            anchorX = firstT.blobCx * W;
            anchorY = firstT.blobCy * H;
            rfX = anchorX + vxPerMs * (0 - firstT.relToRfMs);
            rfY = anchorY + vyPerMs * (0 - firstT.relToRfMs);
          } else {
            anchorX = lastT.blobCx * W;
            anchorY = lastT.blobCy * H;
            rfX = anchorX + vxPerMs * (0 - lastT.relToRfMs);
            rfY = anchorY + vyPerMs * (0 - lastT.relToRfMs);
          }
        }

        const clampedX = Math.max(14, Math.min(W - 14, rfX));
        const clampedY = Math.max(18, Math.min(H - 14, rfY));
        if (anchorX !== null && anchorY !== null) {
          out += `<line x1="${anchorX.toFixed(1)}" y1="${anchorY.toFixed(1)}" x2="${clampedX.toFixed(1)}" y2="${clampedY.toFixed(1)}"
                        stroke="rgba(251,191,36,0.55)" stroke-width="1.6" stroke-dasharray="4 3" />`;
        }
        const lblY = clampedY > 28 ? clampedY - 9 : clampedY + 17;
        out += `
          <circle cx="${clampedX.toFixed(1)}" cy="${clampedY.toFixed(1)}" r="5.4" fill="#fbbf24" stroke="#0c0e12" stroke-width="1.8" />
          <text x="${clampedX.toFixed(1)}" y="${lblY.toFixed(1)}" text-anchor="middle" fill="#fbbf24" stroke="#0c0e12" stroke-width="2.6" paint-order="stroke" font-size="10.5" font-weight="800" font-family="monospace">RF</text>
        `;
      }

      if (f && f.hasBlob && f.onTrack) {
        const cx = f.blobCx * W;
        const cy = f.blobCy * H;
        const bx = f.blobBoxX * W;
        const by = f.blobBoxY * H;
        const bw = Math.max(12, f.blobBoxW * W);
        const bh = Math.max(12, f.blobBoxH * H);
        out += `
          <rect x="${bx.toFixed(1)}" y="${by.toFixed(1)}" width="${bw.toFixed(1)}" height="${bh.toFixed(1)}"
                rx="3" fill="none" stroke="#34d399" stroke-width="2" />
          <line x1="${(cx - 7).toFixed(1)}" y1="${cy.toFixed(1)}" x2="${(cx + 7).toFixed(1)}" y2="${cy.toFixed(1)}"
                stroke="#d4ff3a" stroke-width="2" />
          <line x1="${cx.toFixed(1)}" y1="${(cy - 7).toFixed(1)}" x2="${cx.toFixed(1)}" y2="${(cy + 7).toFixed(1)}"
                stroke="#d4ff3a" stroke-width="2" />
          <circle cx="${cx.toFixed(1)}" cy="${cy.toFixed(1)}" r="3.2" fill="#d4ff3a" />
        `;
      }
    }
    return out;
  }

  private renderInspectorDynamicOnly(): void {
    const p = this.inspectPass;
    if (!p) return;
    const f = p.frames?.[this.inspectFrameIdx];
    this.syncStageFrameAtomically(this.inspectFrameIdx);
    const dvrLbl = this.el.querySelector<HTMLElement>("#gc-dvr-time-lbl");
    if (dvrLbl && f) {
      dvrLbl.textContent = `${fmtSigned(f.relToRfMs, 1)} · ${this.inspectFrameIdx + 1}/${p.frames.length}`;
    }
    const readout = this.el.querySelector<HTMLElement>("#gc-tl-readout");
    if (readout && f) {
      const rfDbm = this.interpRssiAtMs(p.rssiTrace, f.relToRfMs);
      readout.textContent = rfDbm !== null ? `${rfDbm.toFixed(1)} dBm` : "-- dBm";
    }
    const pinBtn = this.el.querySelector<HTMLButtonElement>("#gc-btn-pin");
    if (pinBtn) {
      pinBtn.textContent = `Pin #${this.inspectFrameIdx + 1}`;
    }
    if ((p.frames?.length ?? 0) > 0) {
      const sc = this.computeTimelineScale(p);
      const curRel = f?.relToRfMs ?? 0;
      const xCur = Math.max(sc.padL, Math.min(sc.padL + sc.plotW, sc.xOfMs(curRel)));
      const playhead = this.el.querySelector<SVGLineElement>("#gc-tl-playhead");
      if (playhead) {
        playhead.setAttribute("x1", xCur.toFixed(1));
        playhead.setAttribute("x2", xCur.toFixed(1));
      }
      const playheadHandle = this.el.querySelector<SVGGElement>("#gc-tl-playhead-handle");
      if (playheadHandle) {
        playheadHandle.setAttribute(
          "transform",
          `translate(${xCur.toFixed(1)}, ${(sc.padT + sc.plotH + 7.5).toFixed(1)})`
        );
      }
      const curDbm = this.interpRssiAtMs(p.rssiTrace, curRel);
      const playheadDot = this.el.querySelector<SVGCircleElement>("#gc-tl-playhead-dot");
      if (playheadDot) {
        if (curDbm !== null) {
          playheadDot.setAttribute("cx", xCur.toFixed(1));
          playheadDot.setAttribute("cy", sc.yOfDbm(curDbm).toFixed(1));
          playheadDot.setAttribute("visibility", "visible");
        } else {
          playheadDot.setAttribute("visibility", "hidden");
        }
      }
    }
  }

  private renderReviewTab(st: StateSnapshot): string {
    if (st.passes.length === 0) {
      return `
        <div class="gc-side-card">
          <div class="gc-empty">No passes recorded yet. Fly through your start gate on the Live tab, then tap any pass to inspect its high-speed video and RF trace here.</div>
        </div>
      `;
    }
    const p = this.inspectPass;
    if (!p) {
      return `<div class="gc-side-card"><div class="gc-empty">Loading pass #${this.inspectPassId || st.passes[0].passId} frames…</div></div>`;
    }

    const allIds = st.passes.map((x) => x.passId);
    const curPos = allIds.indexOf(p.passId);
    // st.passes is newest-first: older pass is curPos + 1, newer pass is curPos - 1
    const olderId = curPos >= 0 && curPos < allIds.length - 1 ? allIds[curPos + 1] : 0;
    const newerId = curPos > 0 ? allIds[curPos - 1] : 0;

    const frames = p.frames ?? [];
    const f = frames[this.inspectFrameIdx];
    const fw = f?.frameWidth || 640;
    const fh = f?.frameHeight || 360;
    const frameSrc =
      frames.length > 0 && !p.framesPurged
        ? this.frameUrlForPass(p.passId, this.inspectFrameIdx)
        : resolveBackendUrl(`/v1/gatecam/passes/${p.passId}/thumb.jpg`);
    const curMs = f?.relToRfMs ?? 0;
    const rfDbm = this.interpRssiAtMs(p.rssiTrace, curMs);
    const roleShort = p.lapNumber ? `Lap ${p.lapNumber}` : "Start Pass";

    return `
      <div class="gc-insp-grid">
        <div class="gc-insp-main">
          <div class="gc-vf-card">
            <div class="gc-vf-bar is-top gc-review-top-bar">
              <div class="gc-review-title">
                <strong>#${p.passId} ${esc(p.callsign)}</strong>
                <span class="gc-review-sub mono">· ${roleShort}</span>
              </div>
              ${this.renderBadge(p.status, p.confidence)}
            </div>

            <div class="gc-vf-stage gc-review-stage" id="gc-review-stage" data-gc-act="pin-stage-point" title="Click the drone on the crossing frame to pin &amp; track its flight path" style="aspect-ratio:${fw} / ${fh};cursor:crosshair;">
              ${
                frames.length > 0
                  ? `<img id="gc-insp-img" class="gc-preview-img" src="${frameSrc}" alt="Frame ${this.inspectFrameIdx}" />
                     <svg id="gc-insp-svg" class="gc-overlay-svg" viewBox="0 0 ${fw} ${fh}" preserveAspectRatio="none">
                       ${this.renderInspectorOverlaySVG(p, f)}
                     </svg>
                     <span id="gc-dvr-time-lbl" class="gc-stage-frame-hud mono">
                       ${f ? fmtSigned(f.relToRfMs, 1) : "--"} · ${this.inspectFrameIdx + 1}/${frames.length}
                     </span>`
                  : `<div class="gc-empty">No video frames buffered for this pass.</div>`
              }
            </div>

            <div class="gc-vf-bar is-bottom gc-dvr-bar gc-dvr-bar-centered">
              <div class="gc-dvr-side" aria-hidden="true"></div>
              <div class="gc-dvr-transport">
                <button type="button" class="gc-bar-btn gc-nav-pass-btn" ${olderId ? `data-gc-open-pass="${olderId}"` : "disabled"} title="Previous pass" aria-label="Previous pass">
                  ${icons.chevronLeft(15)}
                </button>
                <button type="button" class="gc-bar-btn gc-play-btn ${this.isPlaying ? "is-playing" : ""}" data-gc-act="toggle-play">
                  ${this.isPlaying ? icons.pause(13) : icons.play(13)}<span>${this.isPlaying ? "Pause" : "Play"}</span>
                </button>
                <button type="button" class="gc-bar-btn gc-nav-pass-btn" ${newerId ? `data-gc-open-pass="${newerId}"` : "disabled"} title="Next pass" aria-label="Next pass">
                  ${icons.chevronRight(15)}
                </button>
              </div>
              <div class="gc-dvr-side is-right">
                <select class="gc-speed-select mono" data-gc-speed-select aria-label="Playback speed">
                  <option value="0.1" ${this.playSpeed === 0.1 ? "selected" : ""}>0.1x</option>
                  <option value="0.25" ${this.playSpeed === 0.25 ? "selected" : ""}>0.25x</option>
                  <option value="0.5" ${this.playSpeed === 0.5 ? "selected" : ""}>0.5x</option>
                  <option value="1" ${this.playSpeed === 1 ? "selected" : ""}>1.0x</option>
                </select>
              </div>
            </div>
          </div>

          <div class="gc-tl-card">
            <div class="gc-tl-head">
              <div class="gc-tl-legend">
                <span class="gc-tl-key"><i class="gc-tl-swatch is-rf"></i>RF</span>
                <span class="gc-tl-key"><i class="gc-tl-swatch is-cam"></i>Cam</span>
              </div>
              <div class="gc-tl-right">
                <span id="gc-tl-readout" class="gc-tl-readout mono">${rfDbm !== null ? `${rfDbm.toFixed(1)} dBm` : "-- dBm"}</span>
                <button type="button" class="btn btn-sm mono gc-tl-zoom-btn" data-gc-toggle="range">${this.timelineFullRange ? "1s" : "5s"}</button>
              </div>
            </div>
            ${this.renderTimelineSVG(p, this.inspectFrameIdx)}
          </div>
        </div>

        <div class="gc-insp-side">
          <div class="gc-kpi-grid">
            <div class="gc-kpi-box" title="Gate crossing bias (RF − Visual)">
              <span class="gc-kpi-lbl">BIAS</span>
              <strong class="gc-kpi-val mono">${fmtSigned(p.gateBiasMs, 1)}</strong>
            </div>
            <div class="gc-kpi-box" title="Radio lap time (SlapRF)">
              <span class="gc-kpi-lbl is-rf">RFT</span>
              <strong class="gc-kpi-val mono">${p.lapRfSec !== undefined ? `${p.lapRfSec.toFixed(3)}s` : "--"}</strong>
            </div>
            <div class="gc-kpi-box" title="Visual lap time (Camera)">
              <span class="gc-kpi-lbl is-cam">VT</span>
              <strong class="gc-kpi-val mono">${p.lapCamSec !== undefined ? `${p.lapCamSec.toFixed(3)}s` : "--"}</strong>
            </div>
            <div class="gc-kpi-box" title="Lap delta (RFT − VT)">
              <span class="gc-kpi-lbl">Δ</span>
              <strong class="gc-kpi-val mono">${fmtSigned(p.lapDeltaMs, 1)}</strong>
            </div>
          </div>

          <div class="gc-insp-actions-row">
            <button type="button" class="btn btn-sm btn-primary" id="gc-btn-pin" data-gc-act="pin-frame">Pin #${this.inspectFrameIdx + 1}</button>
            <button type="button" class="btn btn-sm" data-gc-act="restore-auto" title="Restore automatic CV frame #${p.autoCrossingFrameIdx + 1}">Auto</button>
            <button type="button" class="btn btn-sm" data-gc-act="toggle-exclude">${p.status === "EXCLUDED" ? "Include" : "Exclude"}</button>
            <button type="button" class="btn btn-sm btn-danger gc-insp-del-btn" data-gc-act="delete-current-pass" title="Delete pass #${p.passId}" aria-label="Delete pass #${p.passId}">
              ${icons.trash(14)}
            </button>
          </div>
        </div>
      </div>
    `;
  }

  private render(): void {
    if (!this.state) {
      this.el.innerHTML = `<div class="gatecam-page" data-gc-subtab="${this.subTab}"><div class="gatecam-stack"><div class="gc-empty">Loading GateCam…</div></div></div>`;
      return;
    }
    const st = this.state;
    const sync = st.sync;
    const passCount = st.passes.length;

    const topBarHtml = `
      <div class="races-page-topbar gatecam-page-topbar">
        <div class="rc-topbar-side is-left" aria-hidden="true"></div>
        <div class="rc-topleft-bar">
          <div class="sched-lineup-wrap rc-topleft-scroll-wrap">
            <div class="rc-topleft-seg sched-lineup" role="tablist" aria-label="GateCam workspace mode">
              <button type="button" role="tab" aria-selected="${this.subTab === "live"}" class="rc-topleft-btn rc-mode-btn ${this.subTab === "live" ? "is-active" : ""}" data-gc-tab="live">
                ${icons.camera(15)}<span>Live</span>
              </button>
              <button type="button" role="tab" aria-selected="${this.subTab === "passes"}" class="rc-topleft-btn rc-mode-btn ${this.subTab === "passes" ? "is-active" : ""}" data-gc-tab="passes">
                ${icons.timer(15)}<span>Passes${passCount > 0 ? ` (${passCount})` : ""}</span>
              </button>
              <button type="button" role="tab" aria-selected="${this.subTab === "review"}" class="rc-topleft-btn rc-mode-btn ${this.subTab === "review" ? "is-active" : ""}" data-gc-tab="review">
                ${icons.reviewCheck(15)}<span>Review</span>
              </button>
              <button type="button" role="tab" aria-selected="${this.subTab === "stats"}" class="rc-topleft-btn rc-mode-btn ${this.subTab === "stats" ? "is-active" : ""}" data-gc-tab="stats">
                ${icons.chart(15)}<span>Accuracy</span>
              </button>
              <button type="button" role="tab" aria-selected="${this.subTab === "settings"}" class="rc-topleft-btn rc-mode-btn ${this.subTab === "settings" ? "is-active" : ""}" data-gc-tab="settings">
                ${icons.sliders(15)}<span>CV Config</span>
              </button>
            </div>
          </div>
        </div>
        <div class="rc-topbar-side is-right" aria-hidden="true"></div>
      </div>
    `;

    let bodyHtml = "";
    if (this.subTab === "live") {
      const curSig = this.sourceSignatureFor(st.camInfo);
      if (this.lastPreviewSourceSig && curSig !== this.lastPreviewSourceSig) {
        this.lastPreviewSourceSig = curSig;
        this.revokePreviewBlobUrl();
      } else if (!st.camInfo.active && this.lastPreviewBlobUrl) {
        const staleMs = this.lastPreviewOkAtMs > 0 ? performance.now() - this.lastPreviewOkAtMs : 9999;
        if (staleMs > 1600) {
          this.revokePreviewBlobUrl();
        }
      }
      if (st.camInfo.frameWidth > 0 && st.camInfo.frameHeight > 0) {
        this.lastLiveFrameW = st.camInfo.frameWidth;
        this.lastLiveFrameH = st.camInfo.frameHeight;
      }
      const fw = this.lastLiveFrameW;
      const fh = this.lastLiveFrameH;
      const supFps = st.camInfo.supportedFps?.length ? st.camInfo.supportedFps : [60, 120];
      const curFocus = st.camInfo.focusMode || st.camera.focusMode || "gate";
      const syncUp = Boolean(sync.connected && sync.clockLocked);
      bodyHtml = `
        <div class="gc-live-grid">
          <div class="gc-vf-card">
            <div class="gc-vf-bar is-top">
              <div class="gc-vf-status">
                <span class="gc-sync-dot ${syncUp ? "is-up" : ""}" data-gc-sync-dot title="${sync.slaprfUrl === "in-process" ? "In-process 0.0 ms sync" : `Sync ±${sync.syncErrorBoundMs.toFixed(2)} ms`}"></span>
                <span class="gc-vf-status-txt mono" data-gc-hud-text>${esc(this.fmtLiveTopStatus(st))}</span>
              </div>
              <div class="gc-vf-bar-actions">
                <button type="button" class="gc-bar-btn" data-gc-act="flip-dir" title="Flip flight direction">Flip</button>
                <button type="button" class="gc-bar-btn ${st.gate.locked ? "is-locked" : ""}" data-gc-act="toggle-lock">
                  ${st.gate.locked ? "Locked" : "Lock"}
                </button>
              </div>
            </div>

            <div class="gc-vf-stage" id="gc-live-stage" data-gc-interactive="1" style="aspect-ratio:${fw} / ${fh}">
              ${
                !this.isNativeUnderlay
                  ? `<img class="gc-preview-img" data-gc-remote-preview ${this.lastPreviewBlobUrl ? `src="${this.lastPreviewBlobUrl}"` : `style="opacity:0;"`} alt="" />
                     <div data-gc-preview-empty style="position:absolute;inset:0;display:${this.lastPreviewBlobUrl ? "none" : "flex"};flex-direction:column;align-items:center;justify-content:center;gap:6px;padding:16px;text-align:center;color:var(--text-3);pointer-events:none;">
                       <span style="font-size:13px;font-weight:600;color:var(--text-2);">${st.camInfo.active ? "Connecting camera stream…" : "No active camera feed"}</span>
                       <span class="mono" data-gc-preview-empty-sub style="font-size:11px;opacity:0.85;">${esc(st.camInfo.lastError || "Waiting for camera stream…")}</span>
                     </div>`
                  : ""
              }
              <svg class="gc-overlay-svg" id="gc-live-svg" viewBox="0 0 ${fw} ${fh}" preserveAspectRatio="none">
                ${this.gateGeometrySVG(st.gate, true, fw, fh)}
              </svg>
            </div>

            <div class="gc-vf-bar is-bottom">
              <div class="gc-vf-group">
                ${
                  st.camInfo.fixedFocus
                    ? `<span class="gc-vf-lbl">Shutter</span>
                       <div class="gc-bar-seg mono" role="group" aria-label="Shutter speed">
                         <button type="button" class="${!st.camera.shutterUs ? "is-active" : ""}" data-gc-shutter="0">Auto</button>
                         <button type="button" class="${st.camera.shutterUs === 4000 ? "is-active" : ""}" data-gc-shutter="4000">1/250</button>
                         <button type="button" class="${st.camera.shutterUs === 2000 ? "is-active" : ""}" data-gc-shutter="2000">1/500</button>
                         <button type="button" class="${st.camera.shutterUs === 1000 ? "is-active" : ""}" data-gc-shutter="1000">1/1k</button>
                         <button type="button" class="${st.camera.shutterUs === 500 ? "is-active" : ""}" data-gc-shutter="500">1/2k</button>
                       </div>`
                    : `<span class="gc-vf-lbl">Focus</span>
                       <div class="gc-bar-seg" role="group" aria-label="Focus">
                         <button type="button" class="${curFocus === "gate" ? "is-active" : ""}" data-gc-focus="gate">3m</button>
                         <button type="button" class="${curFocus === "near" ? "is-active" : ""}" data-gc-focus="near">1m</button>
                         <button type="button" class="${curFocus === "inf" ? "is-active" : ""}" data-gc-focus="inf">∞</button>
                       </div>`
                }
              </div>
              <div class="gc-vf-group">
                ${
                  st.camInfo.simulated
                    ? `<button type="button" class="gc-bar-btn" data-gc-act="sim-pass">+ Sim</button>`
                    : ""
                }
                <span class="gc-vf-lbl">FPS</span>
                <div class="gc-bar-seg mono" role="group" aria-label="FPS">
                  ${supFps
                    .map(
                      (fps) =>
                        `<button type="button" class="${st.camera.targetFps === fps ? "is-active" : ""}" data-gc-fps="${fps}">${fps}</button>`
                    )
                    .join("")}
                </div>
              </div>
            </div>
          </div>

          <div class="gc-side-card">
            <div class="gc-card-head">
              <h3>Recent Passes${st.passes.length > 0 ? ` (${st.passes.length})` : ""}</h3>
              ${
                st.passes.length > 0
                  ? `<button type="button" class="btn btn-sm" data-gc-act="clear-passes">Clear All</button>`
                  : ""
              }
            </div>
            ${
              st.passes.length === 0
                ? `<div class="gc-empty">Drag the yellow gate line over your start gate and fly a pass — GateCam captures high-speed video + 50 Hz RF automatically.</div>`
                : `<div class="gc-pass-list">${st.passes.map((p) => this.renderPassCard(p)).join("")}</div>`
            }
          </div>
        </div>
      `;
    } else if (this.subTab === "passes") {
      bodyHtml = `
        <div class="gc-side-card">
          <div class="gc-card-head">
            <h3>Recorded Passes (${st.passes.length})</h3>
            <div style="display:flex;gap:8px;">
              <a class="btn btn-sm" href="${resolveBackendUrl("/v1/gatecam/export.zip")}" download>Export ZIP</a>
              ${
                st.passes.length > 0
                  ? `<button type="button" class="btn btn-sm" data-gc-act="clear-passes">Clear</button>`
                  : ""
              }
            </div>
          </div>
          ${
            st.passes.length === 0
              ? `<div class="gc-empty">No passes recorded yet.</div>`
              : `<div class="gc-pass-list">${st.passes.map((p) => this.renderPassCard(p)).join("")}</div>`
          }
        </div>
      `;
    } else if (this.subTab === "review") {
      bodyHtml = this.renderReviewTab(st);
    } else if (this.subTab === "stats") {
      const s = st.stats;
      bodyHtml = `
        <div class="gc-side-card">
          <div class="gc-card-head">
            <h3>Optical vs RF Accuracy</h3>
            <a class="btn btn-sm" href="${resolveBackendUrl("/v1/gatecam/export.zip")}" download>Export ZIP</a>
          </div>
          <div class="gc-stats-grid">
            <div class="gc-kpi">
              <div class="gc-kpi-label">Verified Passes / Laps</div>
              <div class="gc-kpi-val mono">${s.validPasses} / ${s.lapCount}</div>
            </div>
            <div class="gc-kpi">
              <div class="gc-kpi-label">Mean Start Bias (RF − Cam)</div>
              <div class="gc-kpi-val mono">${s.validPasses > 0 ? fmtSigned(s.meanBiasMs, 2) : "--"}</div>
            </div>
            <div class="gc-kpi">
              <div class="gc-kpi-label">Gate Jitter (1σ)</div>
              <div class="gc-kpi-val mono">${s.validPasses > 1 ? `${s.stdBiasMs.toFixed(2)} ms` : "--"}</div>
            </div>
            <div class="gc-kpi">
              <div class="gc-kpi-label">Mean Lap Delta</div>
              <div class="gc-kpi-val mono">${s.lapCount > 0 ? fmtSigned(s.meanLapDeltaMs, 2) : "--"}</div>
            </div>
            <div class="gc-kpi">
              <div class="gc-kpi-label">Lap P95 |Error|</div>
              <div class="gc-kpi-val mono">${s.lapCount > 0 ? `${s.p95AbsLapDeltaMs.toFixed(2)} ms` : "--"}</div>
            </div>
          </div>
        </div>
      `;
    } else if (this.subTab === "settings") {
      const srcMode = st.camera.sourceMode || "auto";
      const curUsbPath = st.camera.usbDevice || st.camInfo.devicePath || "";
      const curBridgeEp = st.camera.bridgeEndpoint || (srcMode === "network" ? st.camInfo.devicePath || "" : "");

      let selectedChoice = "auto";
      if (srcMode === "sim") {
        selectedChoice = "sim";
      } else if (srcMode === "usb") {
        const matchUsb =
          this.discoveredUsbCams.find((u) => u.path === curUsbPath) ?? this.discoveredUsbCams[0];
        selectedChoice = matchUsb ? `usb:${matchUsb.path}` : curUsbPath ? `usb:${curUsbPath}` : "auto";
      } else if (srcMode === "network") {
        if (this.showCustomBridgeInput) {
          selectedChoice = "network_custom";
        } else {
          const matchBridge = this.discoveredBridges.find((b) => b.endpoint === curBridgeEp);
          if (matchBridge) {
            selectedChoice = `network:${matchBridge.endpoint}`;
          } else if (curBridgeEp) {
            selectedChoice = `network:${curBridgeEp}`;
          } else {
            selectedChoice = "network_custom";
          }
        }
      }

      const usbOptionsHtml = this.discoveredUsbCams
        .map((u) => {
          const val = `usb:${u.path}`;
          const prefix = u.external || u.globalShutter ? "USB" : "Built-in";
          const label = `${prefix} · ${u.card} (${u.maxFps} FPS)`;
          return `<option value="${esc(val)}" ${selectedChoice === val ? "selected" : ""}>${esc(label)}</option>`;
        })
        .join("");

      const hasCurUsbInList = this.discoveredUsbCams.some((u) => `usb:${u.path}` === selectedChoice);
      const fallbackUsbOptionHtml =
        selectedChoice.startsWith("usb:") && !hasCurUsbInList
          ? `<option value="${esc(selectedChoice)}" selected>${esc(st.camInfo.deviceName || curUsbPath)}</option>`
          : "";

      const bridgeOptionsHtml = this.discoveredBridges
        .map((b) => {
          const val = `network:${b.endpoint}`;
          const label = `LAN · ${b.hostname} · ${b.deviceName || "Camera Bridge"} (${b.endpoint})`;
          return `<option value="${esc(val)}" ${selectedChoice === val ? "selected" : ""}>${esc(label)}</option>`;
        })
        .join("");

      const hasCurBridgeInList = this.discoveredBridges.some(
        (b) => `network:${b.endpoint}` === selectedChoice
      );
      const fallbackBridgeOptionHtml =
        selectedChoice.startsWith("network:") && !hasCurBridgeInList
          ? `<option value="${esc(selectedChoice)}" selected>LAN · ${esc(curBridgeEp)}</option>`
          : "";

      const activeDevTxt = st.camInfo.deviceName
        ? `${st.camInfo.deviceName}${st.camInfo.sourceMode === "network" && st.camInfo.devicePath ? ` (${st.camInfo.devicePath})` : ""}`
        : st.camInfo.simulated
          ? "Built-in Gate Simulator"
          : st.camInfo.lastError || "Not connected";
      const showDesktopSourceCard = !this.isNativeUnderlay;
      bodyHtml = `
        ${
          showDesktopSourceCard
            ? `<div class="gc-side-card" style="max-width:640px;margin-bottom:12px;">
                <div class="gc-card-head">
                  <h3>Camera Selection</h3>
                  <button type="button" class="btn btn-sm" data-gc-act="scan-bridges" ${this.bridgeScanBusy ? "disabled" : ""}>
                    ${this.bridgeScanBusy ? "Refreshing…" : "Refresh"}
                  </button>
                </div>
                <div class="gc-kv-list">
                  <div class="gc-kv-row" style="gap:10px;flex-wrap:wrap;">
                    <span>Camera</span>
                    <select class="input" style="min-width:260px;max-width:100%;flex:1;" data-gc-cfg="cameraChoice">
                      <option value="auto" ${selectedChoice === "auto" ? "selected" : ""}>Auto (Best High-Speed Camera)</option>
                      ${usbOptionsHtml}
                      ${fallbackUsbOptionHtml}
                      ${bridgeOptionsHtml}
                      ${fallbackBridgeOptionHtml}
                      <option value="network_custom" ${selectedChoice === "network_custom" ? "selected" : ""}>Network Bridge (Manual IP…)</option>
                      <option value="sim" ${selectedChoice === "sim" ? "selected" : ""}>Simulated Camera</option>
                    </select>
                  </div>
                  <div class="gc-kv-row">
                    <span>Active Stream</span>
                    <span class="mono" style="font-size:12px;color:var(--text-2);text-align:right;">
                      ${esc(activeDevTxt)}${st.camInfo.globalShutter ? ` · Global Shutter` : ""}${st.camInfo.bridgeRttMs !== undefined ? ` · RTT ${st.camInfo.bridgeRttMs.toFixed(1)} ms` : ""}
                    </span>
                  </div>
                  ${
                    selectedChoice === "network_custom"
                      ? `<div class="gc-kv-row" style="gap:8px;flex-wrap:wrap;">
                          <span>Bridge Host (:5485)</span>
                          <div style="display:flex;gap:6px;align-items:center;">
                            <input type="text" class="input mono" id="gc-bridge-ep-input" style="width:190px;"
                                   placeholder="e.g. 10.0.0.63:5485" value="${esc(st.camera.bridgeEndpoint || "")}" />
                            <button type="button" class="btn btn-sm" data-gc-act="apply-bridge">Connect</button>
                          </div>
                        </div>`
                      : ""
                  }
                </div>
              </div>`
            : ""
        }
        <div class="gc-side-card" style="max-width:640px;">
          <div class="gc-card-head"><h3>Computer Vision Configuration</h3></div>
          <div class="gc-kv-list">
            <div class="gc-kv-row">
              <span>Shutter Exposure</span>
              <select class="input mono" style="width:160px;" data-gc-cfg="shutterUs">
                <option value="0" ${!st.camera.shutterUs ? "selected" : ""}>Auto Exposure</option>
                <option value="4000" ${st.camera.shutterUs === 4000 ? "selected" : ""}>1/250 s (4.0 ms)</option>
                <option value="2000" ${st.camera.shutterUs === 2000 ? "selected" : ""}>1/500 s (2.0 ms)</option>
                <option value="1000" ${st.camera.shutterUs === 1000 ? "selected" : ""}>1/1000 s (1.0 ms)</option>
                <option value="500" ${st.camera.shutterUs === 500 ? "selected" : ""}>1/2000 s (0.5 ms)</option>
                <option value="250" ${st.camera.shutterUs === 250 ? "selected" : ""}>1/4000 s (0.25 ms)</option>
              </select>
            </div>
            <div class="gc-kv-row">
              <span>Background Subtractor</span>
              <select class="input" style="width:140px;" data-gc-cfg="motionModel">
                <option value="mog2" ${st.camera.motionModel === "mog2" ? "selected" : ""}>MOG2</option>
                <option value="knn" ${st.camera.motionModel === "knn" ? "selected" : ""}>KNN</option>
              </select>
            </div>
            <div class="gc-kv-row">
              <span>Foreground Sensitivity (${st.camera.sensitivity})</span>
              <input type="range" min="8" max="36" step="2" value="${st.camera.sensitivity}" data-gc-cfg="sensitivity" />
            </div>
            <div class="gc-kv-row">
              <span>${st.camInfo.globalShutter ? "Global Shutter Sensor (0.0 ms row skew)" : "Rolling-Shutter Row Compensation"}</span>
              <label class="switch">
                <input type="checkbox" data-gc-cfg="rollingShutterComp" ${st.camera.rollingShutterComp && !st.camInfo.globalShutter ? "checked" : ""} ${st.camInfo.globalShutter ? "disabled" : ""} />
                <span></span>
              </label>
            </div>
          </div>
        </div>
      `;
    }

    const prevSubTab = this.el.querySelector<HTMLElement>(".gatecam-page")?.dataset.gcSubtab;
    const prevPassScroll =
      prevSubTab === this.subTab
        ? this.el.querySelector<HTMLElement>(".gc-pass-list")?.scrollTop ?? 0
        : 0;
    this.el.innerHTML = `<div class="gatecam-page" data-gc-subtab="${this.subTab}">${topBarHtml}<div class="gatecam-stack">${bodyHtml}</div></div>`;
    if (prevPassScroll > 0) {
      const nextList = this.el.querySelector<HTMLElement>(".gc-pass-list");
      if (nextList) nextList.scrollTop = prevPassScroll;
    }
    this.syncPreviewPollingAndUnderlay();
  }

  private async handleClick(e: MouseEvent): Promise<void> {
    const t = e.target as HTMLElement | null;
    if (!t) return;

    const delBtn = t.closest<HTMLElement>("[data-gc-del-pass]");
    if (delBtn) {
      e.preventDefault();
      e.stopPropagation();
      const pid = Number(delBtn.dataset.gcDelPass);
      if (pid > 0) {
        await this.apiJson(`/v1/gatecam/passes/${pid}`, "DELETE").catch(() => undefined);
        await this.refreshState();
      }
      return;
    }

    const openCard = t.closest<HTMLElement>("[data-gc-open-pass]");
    if (openCard) {
      const pid = Number(openCard.dataset.gcOpenPass);
      if (pid > 0) void this.openPassInReview(pid);
      return;
    }

    const tabBtn = t.closest<HTMLElement>("[data-gc-tab]");
    if (tabBtn) {
      this.setSubTab(tabBtn.dataset.gcTab as SubTab);
      return;
    }

    // Independent speed selector: changes rate WITHOUT implicitly starting playback!
    const speedBtn = t.closest<HTMLElement>("[data-gc-speed]");
    if (speedBtn) {
      const sp = Number(speedBtn.dataset.gcSpeed) as PlaySpeed;
      if (sp === 0.1 || sp === 0.25 || sp === 0.5 || sp === 1) {
        this.playSpeed = sp;
        this.playAccumFrames = 0;
        this.playLastTickMs = performance.now();
        this.el.querySelectorAll<HTMLElement>("[data-gc-speed]").forEach((b) => {
          b.classList.toggle("is-active", Number(b.dataset.gcSpeed) === sp);
        });
      }
      return;
    }

    const fpsBtn = t.closest<HTMLElement>("[data-gc-fps]");
    if (fpsBtn && this.state) {
      const next = { ...this.state.camera, targetFps: Number(fpsBtn.dataset.gcFps) };
      this.state = await this.apiJson<StateSnapshot>("/v1/gatecam/camera", "PUT", next);
      this.render();
      return;
    }

    const shutterBtn = t.closest<HTMLElement>("[data-gc-shutter]");
    if (shutterBtn && this.state) {
      const next = { ...this.state.camera, shutterUs: Number(shutterBtn.dataset.gcShutter) };
      this.state = await this.apiJson<StateSnapshot>("/v1/gatecam/camera", "PUT", next);
      this.render();
      return;
    }

    const pickBridge = t.closest<HTMLElement>("[data-gc-pick-bridge]");
    if (pickBridge && this.state) {
      const next = {
        ...this.state.camera,
        sourceMode: "network",
        bridgeEndpoint: pickBridge.dataset.gcPickBridge || "",
      };
      this.state = await this.apiJson<StateSnapshot>("/v1/gatecam/camera", "PUT", next);
      this.render();
      return;
    }

    const pickUsb = t.closest<HTMLElement>("[data-gc-pick-usb]");
    if (pickUsb && this.state) {
      const next = {
        ...this.state.camera,
        sourceMode: "usb",
        usbDevice: pickUsb.dataset.gcPickUsb || "",
      };
      this.state = await this.apiJson<StateSnapshot>("/v1/gatecam/camera", "PUT", next);
      this.render();
      return;
    }

    const focusBtn = t.closest<HTMLElement>("[data-gc-focus]");
    if (focusBtn && this.state) {
      const next = { ...this.state.camera, focusMode: focusBtn.dataset.gcFocus, focusLocked: true };
      this.state = await this.apiJson<StateSnapshot>("/v1/gatecam/camera", "PUT", next);
      this.render();
      return;
    }

    const togBtn = t.closest<HTMLElement>("[data-gc-toggle]");
    if (togBtn) {
      if (togBtn.dataset.gcToggle === "range") {
        this.timelineFullRange = !this.timelineFullRange;
        this.render();
      }
      return;
    }

    const stepBtn = t.closest<HTMLElement>("[data-gc-step]");
    if (stepBtn && this.inspectPass) {
      this.stopPlayback(true);
      const d = Number(stepBtn.dataset.gcStep);
      this.inspectFrameIdx = Math.max(
        0,
        Math.min(this.inspectPass.frames.length - 1, this.inspectFrameIdx + d)
      );
      this.renderInspectorDynamicOnly();
      return;
    }

    const jumpBtn = t.closest<HTMLElement>("[data-gc-jump]");
    if (jumpBtn && this.inspectPass) {
      this.stopPlayback(true);
      this.inspectFrameIdx = Math.max(
        0,
        Math.min(this.inspectPass.frames.length - 1, Number(jumpBtn.dataset.gcJump))
      );
      this.renderInspectorDynamicOnly();
      return;
    }

    const actEl = t.closest<HTMLElement>("[data-gc-act]");
    if (!actEl || !this.state) return;
    const act = actEl.dataset.gcAct;
    if (act === "flip-dir") {
      const next = { ...this.state.gate, dirSign: -this.state.gate.dirSign };
      this.state = await this.apiJson<StateSnapshot>("/v1/gatecam/gate", "PUT", next);
      this.render();
    } else if (act === "toggle-lock") {
      const next = { ...this.state.gate, locked: !this.state.gate.locked };
      this.state = await this.apiJson<StateSnapshot>("/v1/gatecam/gate", "PUT", next);
      this.render();
    } else if (act === "sim-pass") {
      await this.apiJson("/v1/gatecam/dev:simulatePass", "POST", {});
      await this.refreshState();
    } else if (act === "clear-passes") {
      await this.apiJson("/v1/gatecam/passes:clear", "POST", {});
      await this.refreshState();
    } else if (act === "scan-bridges") {
      void this.scanHardwareSources();
    } else if (act === "apply-bridge") {
      const inp = this.el.querySelector<HTMLInputElement>("#gc-bridge-ep-input");
      const ep = inp?.value.trim() || "";
      this.revokePreviewBlobUrl();
      this.lastPreviewSourceSig = "";
      const next = {
        ...this.state.camera,
        sourceMode: ep ? "network" : this.state.camera.sourceMode || "auto",
        bridgeEndpoint: ep,
      };
      this.state = await this.apiJson<StateSnapshot>("/v1/gatecam/camera", "PUT", next);
      this.render();
    } else if (act === "toggle-play" && this.inspectPass) {
      if (this.isPlaying) {
        this.stopPlayback(true);
      } else {
        this.startPlayback();
      }
    } else if ((act === "pin-frame" || act === "pin-stage-point") && this.inspectPass) {
      this.stopPlayback(false);
      const payload: { frameIdx: number; x?: number; y?: number } = {
        frameIdx: this.inspectFrameIdx,
      };
      if (act === "pin-stage-point") {
        const rect = actEl.getBoundingClientRect();
        if (rect.width > 1 && rect.height > 1) {
          payload.x = Math.max(0, Math.min(1, (e.clientX - rect.left) / rect.width));
          payload.y = Math.max(0, Math.min(1, (e.clientY - rect.top) / rect.height));
        }
      }
      const res = await this.apiJson<{ pass: PassRecord; stats: SessionStats }>(
        `/v1/gatecam/passes/${this.inspectPass.passId}:pin`,
        "POST",
        payload
      );
      this.inspectPass = res.pass;
      await this.refreshState();
    } else if (act === "restore-auto" && this.inspectPass) {
      this.stopPlayback(false);
      const res = await this.apiJson<{ pass: PassRecord; stats: SessionStats }>(
        `/v1/gatecam/passes/${this.inspectPass.passId}:auto`,
        "POST",
        {}
      );
      this.inspectPass = res.pass;
      this.inspectFrameIdx = res.pass.crossingFrameIdx;
      await this.refreshState();
    } else if (act === "toggle-exclude" && this.inspectPass) {
      this.stopPlayback(false);
      const res = await this.apiJson<{ pass: PassRecord; stats: SessionStats }>(
        `/v1/gatecam/passes/${this.inspectPass.passId}:exclude`,
        "POST",
        { excluded: this.inspectPass.status !== "EXCLUDED" }
      );
      this.inspectPass = res.pass;
      this.render();
    } else if (act === "delete-current-pass" && this.inspectPass) {
      this.stopPlayback(false);
      const pid = this.inspectPass.passId;
      await this.apiJson(`/v1/gatecam/passes/${pid}`, "DELETE").catch(() => undefined);
      this.inspectPass = null;
      await this.refreshState();
      if (this.state && this.state.passes.length > 0) {
        void this.loadReviewPass(this.state.passes[0].passId, false);
      } else {
        this.render();
      }
    }
  }

  private async handleChange(e: Event): Promise<void> {
    const t = e.target as HTMLInputElement | HTMLSelectElement | null;
    if (!t) return;
    if (t instanceof HTMLSelectElement && t.hasAttribute("data-gc-speed-select")) {
      const sp = Number(t.value) as PlaySpeed;
      if (sp === 0.1 || sp === 0.25 || sp === 0.5 || sp === 1) {
        this.playSpeed = sp;
        this.playAccumFrames = 0;
        this.playLastTickMs = performance.now();
      }
      return;
    }
    if (!this.state || !t.dataset.gcCfg) return;
    const next = { ...this.state.camera };
    if (t.dataset.gcCfg === "cameraChoice") {
      const choice = t.value;
      this.showCustomBridgeInput = choice === "network_custom";
      this.revokePreviewBlobUrl();
      this.lastPreviewSourceSig = "";
      if (choice === "auto") {
        next.sourceMode = "auto";
        next.usbDevice = "";
        next.bridgeEndpoint = "";
      } else if (choice === "sim") {
        next.sourceMode = "sim";
      } else if (choice === "network_custom") {
        next.sourceMode = "network";
        this.render();
        return;
      } else if (choice.startsWith("usb:")) {
        const usbPath = choice.slice(4);
        next.sourceMode = "usb";
        next.usbDevice = usbPath;
        const dev = this.discoveredUsbCams.find((u) => u.path === usbPath);
        if (dev && dev.maxFps > 0 && (!dev.supportedFps?.includes(next.targetFps) || next.targetFps <= 30)) {
          next.targetFps = dev.maxFps;
        }
      } else if (choice.startsWith("network:")) {
        const ep = choice.slice(8);
        next.sourceMode = "network";
        next.bridgeEndpoint = ep;
        const br = this.discoveredBridges.find((b) => b.endpoint === ep);
        if (br?.supportedFps?.length && !br.supportedFps.includes(next.targetFps)) {
          next.targetFps = br.supportedFps[br.supportedFps.length - 1];
        }
      }
    } else if (t.dataset.gcCfg === "sourceMode") {
      next.sourceMode = t.value;
    } else if (t.dataset.gcCfg === "shutterUs") {
      next.shutterUs = Number(t.value);
    } else if (t.dataset.gcCfg === "motionModel") {
      next.motionModel = t.value;
    } else if (t.dataset.gcCfg === "sensitivity") {
      next.sensitivity = Number(t.value);
    } else if (t.dataset.gcCfg === "rollingShutterComp" && t instanceof HTMLInputElement) {
      next.rollingShutterComp = t.checked;
    }
    this.state = await this.apiJson<StateSnapshot>("/v1/gatecam/camera", "PUT", next);
    this.render();
  }

  private handlePointerDown(e: PointerEvent): void {
    const t = e.target as Element | null;
    const handle = t?.closest("[data-gc-handle]") as HTMLElement | null;
    if (handle && this.state && !this.state.gate.locked) {
      const stage = this.el.querySelector<HTMLElement>("#gc-live-stage");
      const r = stage?.getBoundingClientRect();
      if (!stage || !r || r.width <= 1 || r.height <= 1) return;
      e.preventDefault();
      e.stopPropagation();
      try {
        stage.setPointerCapture(e.pointerId);
      } catch {
        // Ignore if synthetic pointer event
      }
      const hType = handle.dataset.gcHandle;
      if (hType === "p1" || hType === "p2") {
        this.dragState = { kind: hType };
      } else if (hType === "line") {
        this.dragState = {
          kind: "line",
          startNx: (e.clientX - r.left) / r.width,
          startNy: (e.clientY - r.top) / r.height,
          origP1x: this.state.gate.p1x,
          origP1y: this.state.gate.p1y,
          origP2x: this.state.gate.p2x,
          origP2y: this.state.gate.p2y,
        };
      }
      return;
    }

    const tl = t?.closest("#gc-insp-timeline") as SVGSVGElement | null;
    if (tl && this.inspectPass) {
      e.preventDefault();
      this.tlScrubId = e.pointerId;
      try {
        tl.setPointerCapture(e.pointerId);
      } catch {
        // Ignore if synthetic pointer event
      }
      this.scrubTimelineByPointer(tl, e.clientX);
      return;
    }

    // Track horizontal swipe across GateCam sub-tabs on mobile when touching non-interactive areas
    if (
      e.pointerType !== "mouse" &&
      !t?.closest("[data-gc-interactive], input, select, button, a, .rc-topleft-seg")
    ) {
      this.swipeId = e.pointerId;
      this.swipeStartX = e.clientX;
      this.swipeStartY = e.clientY;
      this.swipeStartMs = performance.now();
    } else {
      this.swipeId = null;
    }
  }

  private handlePointerMove(e: PointerEvent): void {
    if (this.tlScrubId !== null && e.pointerId === this.tlScrubId) {
      const tl = this.el.querySelector<SVGSVGElement>("#gc-insp-timeline");
      if (tl && this.inspectPass) {
        this.scrubTimelineByPointer(tl, e.clientX);
      }
      return;
    }
    if (!this.dragState || !this.state) return;
    const stage = this.el.querySelector<HTMLElement>("#gc-live-stage");
    if (!stage) return;
    const r = stage.getBoundingClientRect();
    if (r.width <= 1 || r.height <= 1) return;
    const nx = (e.clientX - r.left) / r.width;
    const ny = (e.clientY - r.top) / r.height;

    if (this.dragState.kind === "p1") {
      this.state.gate.p1x = Math.max(0.01, Math.min(0.99, nx));
      this.state.gate.p1y = Math.max(0.01, Math.min(0.99, ny));
    } else if (this.dragState.kind === "p2") {
      this.state.gate.p2x = Math.max(0.01, Math.min(0.99, nx));
      this.state.gate.p2y = Math.max(0.01, Math.min(0.99, ny));
    } else {
      let dx = nx - this.dragState.startNx;
      let dy = ny - this.dragState.startNy;
      const minDx = Math.max(0.01 - this.dragState.origP1x, 0.01 - this.dragState.origP2x);
      const maxDx = Math.min(0.99 - this.dragState.origP1x, 0.99 - this.dragState.origP2x);
      const minDy = Math.max(0.01 - this.dragState.origP1y, 0.01 - this.dragState.origP2y);
      const maxDy = Math.min(0.99 - this.dragState.origP1y, 0.99 - this.dragState.origP2y);
      dx = Math.max(minDx, Math.min(maxDx, dx));
      dy = Math.max(minDy, Math.min(maxDy, dy));
      this.state.gate.p1x = this.dragState.origP1x + dx;
      this.state.gate.p1y = this.dragState.origP1y + dy;
      this.state.gate.p2x = this.dragState.origP2x + dx;
      this.state.gate.p2y = this.dragState.origP2y + dy;
    }

    const svg = this.el.querySelector<HTMLElement>("#gc-live-svg");
    if (svg) {
      const fw = this.state.camInfo.frameWidth || 640;
      const fh = this.state.camInfo.frameHeight || 360;
      svg.innerHTML = this.gateGeometrySVG(this.state.gate, true, fw, fh);
    }
  }

  private handlePointerUp(e: PointerEvent): void {
    if (this.tlScrubId !== null && e.pointerId === this.tlScrubId) {
      this.tlScrubId = null;
      return;
    }
    if (this.dragState && this.state) {
      this.dragState = null;
      void this.apiJson<StateSnapshot>("/v1/gatecam/gate", "PUT", this.state.gate).catch(
        () => undefined
      );
      return;
    }

    if (this.swipeId !== null && e.pointerId === this.swipeId) {
      this.swipeId = null;
      const dx = e.clientX - this.swipeStartX;
      const dy = e.clientY - this.swipeStartY;
      const dt = performance.now() - this.swipeStartMs;
      if (dt <= 450 && Math.abs(dx) >= 48 && Math.abs(dx) > Math.abs(dy) * 1.45) {
        const curIdx = SUBTAB_ORDER.indexOf(this.subTab);
        const nextIdx = dx < 0 ? curIdx + 1 : curIdx - 1;
        if (curIdx >= 0 && nextIdx >= 0 && nextIdx < SUBTAB_ORDER.length) {
          this.setSubTab(SUBTAB_ORDER[nextIdx]);
        }
      }
    }
  }

  private scrubTimelineByPointer(tl: SVGSVGElement, clientX: number): void {
    if (!this.inspectPass || this.inspectPass.frames.length === 0) return;
    const r = tl.getBoundingClientRect();
    if (r.width <= 1) return;
    const sc = this.computeTimelineScale(this.inspectPass);
    const svgX = ((clientX - r.left) / r.width) * sc.W;
    const frac = Math.max(0, Math.min(1, (svgX - sc.padL) / sc.plotW));
    const targetMs = sc.minRel + frac * (sc.maxRel - sc.minRel);
    let bestIdx = 0;
    let bestDist = Infinity;
    for (let i = 0; i < this.inspectPass.frames.length; i++) {
      const d = Math.abs(this.inspectPass.frames[i].relToRfMs - targetMs);
      if (d < bestDist) {
        bestDist = d;
        bestIdx = i;
      }
    }
    this.stopPlayback(true);
    this.inspectFrameIdx = bestIdx;
    this.renderInspectorDynamicOnly();
  }
}
