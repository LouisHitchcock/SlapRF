// Interactive zero-dependency GateCam Timing Verification Viewer for SlapRF documentation.
// Extracts `gatecam-verification.zip` bundles directly in the browser, verifies `SHA256SUMS`
// client-side via Web Crypto (`SHA-256`), and renders lap-time accuracy statistics, distributions,
// speed-vs-bias scatter, synchronized 5.8 GHz RSSI traces, and 120 FPS optical crossing frames.

export interface GateCamDatasetOption {
  label: string;
  src: string;
}

export interface GateCamViewerConfig {
  title: string;
  bundleUrl: string;
  datasets?: GateCamDatasetOption[];
}

export interface GateCamGateLine {
  p1x: number;
  p1y: number;
  p2x: number;
  p2y: number;
  dirSign: number;
  bandHalfWidthNorm: number;
  locked?: boolean;
}

export interface GateCamRSSISample {
  timestampUs: number;
  relMs: number;
  rssiDbm: number;
}

export interface GateCamEvidenceFrame {
  index: number;
  sensorTimestampNs: number;
  exposureTimeNs: number;
  rollingShutterSkewNs: number;
  frameWidth: number;
  frameHeight: number;
  sensorRotDeg?: number;
  hasBlob: boolean;
  onTrack: boolean;
  blobCx: number;
  blobCy: number;
  blobBoxX: number;
  blobBoxY: number;
  blobBoxW: number;
  blobBoxH: number;
  blobAreaPx: number;
  flowVx: number;
  flowVy: number;
  signedDistPx: number;
  frameTimestampUs: number;
  relToRfMs: number;
  frameFile?: string;
}

export interface GateCamEvidencePass {
  passId: number;
  createdAt: string;
  gateId: number;
  gateName: string;
  slotIndex: number;
  callsign: string;
  frequencyMhz: number;
  peakRssiDbm: number;
  holdMs: number;
  estimatedSpeedMph: number;
  status: string;
  autoStatus?: string;
  confidence: number;
  rfTimestampUs: number;
  camTimestampUs?: number;
  crossingFrameIdx: number;
  rfNearestFrameIdx?: number;
  autoFractionalFrame?: number;
  frameCount: number;
  gateBiasMs?: number;
  gateBiasFrames?: number;
  spatialBiasCm?: number;
  lapNumber?: number;
  lapRfSec?: number;
  lapCamSec?: number;
  lapDeltaMs?: number;
  gateSnapshot?: GateCamGateLine;
  crossingThumbFile?: string;
  rssiTrace?: GateCamRSSISample[];
  frames?: GateCamEvidenceFrame[];
}

export interface GateCamHistogramBin {
  label: string;
  minMs: number;
  maxMs: number;
  count: number;
}

export interface GateCamSpeedBucket {
  label: string;
  count: number;
  meanBiasMs: number;
  stdBiasMs: number;
}

export interface GateCamSessionStats {
  totalPasses: number;
  validPasses: number;
  manualPasses: number;
  needsManualCount: number;
  excludedCount: number;
  meanBiasMs: number;
  stdBiasMs: number;
  p95AbsBiasMs: number;
  maxAbsBiasMs: number;
  meanBiasCm: number;
  lapCount: number;
  meanLapDeltaMs: number;
  stdLapDeltaMs: number;
  p95AbsLapDeltaMs: number;
  maxAbsLapDeltaMs: number;
  histogram: GateCamHistogramBin[];
  lapHistogram?: GateCamHistogramBin[];
  speedBuckets: GateCamSpeedBucket[];
}

export interface GateCamProvenance {
  releaseTag?: string;
  commitHash?: string;
  timingHardwareMode?: string;
  simulatorRunning?: boolean;
  timerLabel?: string;
  firmwareVersion?: string;
  noiseFloorDbm?: number;
  enterThresholdDbm?: number;
  exitThresholdDbm?: number;
  minCrossingSec?: number;
  rfSensitivityPct?: number;
}

export interface GateCamReport {
  schemaVersion?: number;
  generatedAtUtc?: string;
  version?: string;
  gate: GateCamGateLine;
  camera: {
    targetFps: number;
    shutterUs: number;
    rollingShutterComp: boolean;
    lookbackHalfMs: number;
    motionModel: string;
  };
  camInfo: {
    simulated?: boolean;
    frameWidth: number;
    frameHeight: number;
    actualFps: number;
    opencvVersion: string;
  };
  sync: {
    connected: boolean;
    clockLocked: boolean;
    minRttUs: number;
    syncErrorBoundMs: number;
    provenance?: GateCamProvenance;
  };
  provenance?: GateCamProvenance;
  stats: GateCamSessionStats;
  passes?: GateCamEvidencePass[];
  evidencePasses?: GateCamEvidencePass[];
}

export interface BundleIntegrityResult {
  status: "verified" | "failed" | "unsigned";
  checkedFiles: number;
  detail: string;
}

export interface ParsedGateCamBundle {
  report: GateCamReport;
  passes: GateCamEvidencePass[];
  framesByPath: Map<string, Uint8Array>;
  integrity: BundleIntegrityResult;
  byteSize: number;
}

const bundleCache = new Map<string, Promise<ParsedGateCamBundle>>();

export async function extractGateCamBundle(buf: ArrayBuffer): Promise<ParsedGateCamBundle> {
  const bytes = new Uint8Array(buf);
  const view = new DataView(buf);

  let eocd = -1;
  const minOff = Math.max(0, bytes.length - 65557);
  for (let i = bytes.length - 22; i >= minOff; i--) {
    if (view.getUint32(i, true) === 0x06054b50) {
      eocd = i;
      break;
    }
  }
  if (eocd < 0) {
    throw new Error("Invalid GateCam ZIP archive (missing central directory)");
  }

  const cdEntries = view.getUint16(eocd + 10, true);
  let cdPos = view.getUint32(eocd + 16, true);
  const decoder = new TextDecoder();
  const rawFiles = new Map<string, Uint8Array>();

  for (let e = 0; e < cdEntries; e++) {
    if (cdPos + 46 > bytes.length || view.getUint32(cdPos, true) !== 0x02014b50) {
      break;
    }
    const method = view.getUint16(cdPos + 10, true);
    const compSize = view.getUint32(cdPos + 20, true);
    const nameLen = view.getUint16(cdPos + 28, true);
    const extraLen = view.getUint16(cdPos + 30, true);
    const commentLen = view.getUint16(cdPos + 32, true);
    const localOff = view.getUint32(cdPos + 42, true);
    const name = decoder.decode(bytes.subarray(cdPos + 46, cdPos + 46 + nameLen));
    cdPos += 46 + nameLen + extraLen + commentLen;

    if (name.endsWith("/")) continue;
    if (localOff + 30 > bytes.length || view.getUint32(localOff, true) !== 0x04034b50) {
      throw new Error(`Corrupt ZIP local header for ${name}`);
    }
    const lNameLen = view.getUint16(localOff + 26, true);
    const lExtraLen = view.getUint16(localOff + 28, true);
    const dataStart = localOff + 30 + lNameLen + lExtraLen;
    const slice = bytes.subarray(dataStart, dataStart + compSize);

    if (method === 0) {
      rawFiles.set(name, slice);
    } else if (method === 8) {
      if (typeof DecompressionStream === "undefined") {
        throw new Error("Browser does not support DecompressionStream");
      }
      const ds = new DecompressionStream("deflate-raw");
      const copy = new Uint8Array(slice.byteLength);
      copy.set(slice);
      const stream = new Blob([copy]).stream().pipeThrough(ds);
      const ab = await new Response(stream).arrayBuffer();
      rawFiles.set(name, new Uint8Array(ab));
    } else {
      throw new Error(`Unsupported ZIP compression method ${method} on ${name}`);
    }
  }

  const reportBytes = rawFiles.get("gatecam-report.json");
  if (!reportBytes) {
    throw new Error("Archive does not contain gatecam-report.json");
  }
  const report = JSON.parse(decoder.decode(reportBytes)) as GateCamReport;

  const integrity = await verifySHA256Manifest(rawFiles, decoder);
  const framesByPath = new Map<string, Uint8Array>();
  for (const [k, v] of rawFiles.entries()) {
    if (k.toLowerCase().endsWith(".jpg")) {
      framesByPath.set(k, v);
    }
  }

  let passes: GateCamEvidencePass[] = [];
  if (Array.isArray(report.evidencePasses) && report.evidencePasses.length > 0) {
    passes = report.evidencePasses.slice().sort((a, b) => a.passId - b.passId);
  } else if (Array.isArray(report.passes)) {
    // Fallback for legacy bundles exported before schemaVersion 1
    passes = report.passes
      .slice()
      .sort((a, b) => a.passId - b.passId)
      .map((p) => {
        const frames: GateCamEvidenceFrame[] = [];
        const prefix = `passes/pass_${String(p.passId).padStart(3, "0")}_frame_`;
        for (const path of framesByPath.keys()) {
          if (path.startsWith(prefix)) {
            const idxStr = path.slice(prefix.length).replace(/\.jpg$/i, "");
            const idx = parseInt(idxStr, 10);
            if (!Number.isNaN(idx)) {
              const fps = report.camInfo?.actualFps || report.camera?.targetFps || 120;
              const relMs = (idx - p.crossingFrameIdx) * (1000 / fps) - (p.gateBiasMs ?? 0);
              frames.push({
                index: idx,
                sensorTimestampNs: 0,
                exposureTimeNs: 0,
                rollingShutterSkewNs: 0,
                frameWidth: report.camInfo?.frameWidth || 640,
                frameHeight: report.camInfo?.frameHeight || 360,
                hasBlob: false,
                onTrack: idx === p.crossingFrameIdx,
                blobCx: 0.5,
                blobCy: 0.5,
                blobBoxX: 0,
                blobBoxY: 0,
                blobBoxW: 0,
                blobBoxH: 0,
                blobAreaPx: 0,
                flowVx: 0,
                flowVy: 0,
                signedDistPx: 0,
                frameTimestampUs: 0,
                relToRfMs: Number(relMs.toFixed(2)),
                frameFile: path,
              });
            }
          }
        }
        frames.sort((a, b) => a.index - b.index);
        return { ...p, gateSnapshot: p.gateSnapshot || report.gate, frames };
      });
  }

  if (!report.stats.lapHistogram || report.stats.lapHistogram.length === 0) {
    const deltas: number[] = [];
    for (const p of passes) {
      if (typeof p.lapDeltaMs === "number") deltas.push(p.lapDeltaMs);
    }
    report.stats.lapHistogram = computeHistogramBins(deltas);
  }

  return {
    report,
    passes,
    framesByPath,
    integrity,
    byteSize: bytes.byteLength,
  };
}

export function computeHistogramBins(values: number[]): GateCamHistogramBin[] {
  const edges: Array<[string, number, number]> = [
    ["< -12 ms", -1e9, -12],
    ["-12..-8 ms", -12, -8],
    ["-8..-4 ms", -8, -4],
    ["-4..0 ms", -4, 0],
    ["0..+4 ms", 0, 4],
    ["+4..+8 ms", 4, 8],
    ["+8..+12 ms", 8, 12],
    ["> +12 ms", 12, 1e9],
  ];
  const bins: GateCamHistogramBin[] = edges.map(([label, minMs, maxMs]) => ({
    label,
    minMs,
    maxMs,
    count: 0,
  }));
  for (const v of values) {
    for (let i = 0; i < edges.length; i++) {
      const [, minMs, maxMs] = edges[i];
      if (v >= minMs && (v < maxMs || i === edges.length - 1)) {
        bins[i].count++;
        break;
      }
    }
  }
  return bins;
}

async function verifySHA256Manifest(
  rawFiles: Map<string, Uint8Array>,
  decoder: TextDecoder,
): Promise<BundleIntegrityResult> {
  const manifestBytes = rawFiles.get("SHA256SUMS");
  if (!manifestBytes) {
    return {
      status: "unsigned",
      checkedFiles: 0,
      detail: "No SHA256SUMS manifest found in archive",
    };
  }
  if (typeof crypto === "undefined" || !crypto.subtle) {
    return {
      status: "unsigned",
      checkedFiles: 0,
      detail: "Web Crypto unavailable in this context",
    };
  }

  const lines = decoder
    .decode(manifestBytes)
    .split(/\r?\n/)
    .map((l) => l.trim())
    .filter((l) => l.length > 0);
  if (lines.length === 0) {
    return { status: "failed", checkedFiles: 0, detail: "Empty SHA256SUMS manifest" };
  }

  const listed = new Set<string>();
  for (const line of lines) {
    const sep = line.indexOf("  ");
    if (sep !== 64) {
      return { status: "failed", checkedFiles: 0, detail: `Malformed SHA256SUMS entry: ${line}` };
    }
    const expectedHex = line.slice(0, 64).toLowerCase();
    const filePath = line.slice(66);
    const content = rawFiles.get(filePath);
    if (!content) {
      return { status: "failed", checkedFiles: listed.size, detail: `Missing signed file: ${filePath}` };
    }
    const copy = new Uint8Array(content.byteLength);
    copy.set(content);
    const hashBuf = await crypto.subtle.digest("SHA-256", copy);
    const actualHex = Array.from(new Uint8Array(hashBuf))
      .map((b) => b.toString(16).padStart(2, "0"))
      .join("");
    if (actualHex !== expectedHex) {
      return {
        status: "failed",
        checkedFiles: listed.size,
        detail: `SHA-256 mismatch on ${filePath}`,
      };
    }
    listed.add(filePath);
  }

  for (const existing of rawFiles.keys()) {
    if (existing !== "SHA256SUMS" && !listed.has(existing)) {
      return {
        status: "failed",
        checkedFiles: listed.size,
        detail: `Unsigned extra file in archive: ${existing}`,
      };
    }
  }

  return {
    status: "verified",
    checkedFiles: listed.size,
    detail: `SHA-256 verified (${listed.size} files)`,
  };
}

function loadCachedBundle(
  url: string,
  onProgress?: (subtext: string) => void,
): Promise<ParsedGateCamBundle> {
  const hit = bundleCache.get(url);
  if (hit) {
    onProgress?.("Verifying bundle and SHA-256 manifest…");
    return hit;
  }
  const p = (async () => {
    onProgress?.("Downloading bundle and verifying SHA-256 manifest…");
    const resp = await fetch(url);
    if (!resp.ok) {
      throw new Error(`HTTP ${resp.status} loading ${url}`);
    }

    let buf: ArrayBuffer;
    const totalHeader = Number(resp.headers.get("Content-Length") || "0");
    if (resp.body && typeof resp.body.getReader === "function") {
      const reader = resp.body.getReader();
      const chunks: Uint8Array[] = [];
      let received = 0;
      while (true) {
        const { done, value } = await reader.read();
        if (done) break;
        if (value) {
          chunks.push(value);
          received += value.byteLength;
          const mbDone = (received / (1024 * 1024)).toFixed(1);
          if (totalHeader > 0) {
            const mbTotal = (totalHeader / (1024 * 1024)).toFixed(1);
            onProgress?.(`Downloading bundle (${mbDone} / ${mbTotal} MB) and verifying…`);
          } else {
            onProgress?.(`Downloading bundle (${mbDone} MB) and verifying…`);
          }
        }
      }
      const merged = new Uint8Array(received);
      let pos = 0;
      for (const c of chunks) {
        merged.set(c, pos);
        pos += c.byteLength;
      }
      buf = merged.buffer;
    } else {
      buf = await resp.arrayBuffer();
    }

    onProgress?.("Verifying bundle and SHA-256 manifest…");
    return extractGateCamBundle(buf);
  })();
  bundleCache.set(url, p);
  p.catch(() => bundleCache.delete(url));
  return p;
}

function fmtSignedMs(v: number | undefined): string {
  if (typeof v !== "number" || Number.isNaN(v)) return "n/a";
  return `${v >= 0 ? "+" : ""}${v.toFixed(2)} ms`;
}

export function datasetSlugFromSrc(src: string): string {
  const clean = src.split("?")[0].split("#")[0];
  const base = clean.split("/").pop() || "";
  return base.replace(/\.zip$/i, "");
}

function parseDatasetUrlState(
  datasets: GateCamDatasetOption[] | undefined,
  loc: Pick<Location, "search" | "hash">,
): { datasetIdx: number; passId: number | null; hadLegacyQuery: boolean } {
  if (!datasets || datasets.length === 0) {
    return { datasetIdx: 0, passId: null, hadLegacyQuery: false };
  }
  let token = "";
  let passId: number | null = null;
  let hadLegacyQuery = false;

  const rawHash = (loc.hash || "").replace(/^#+/, "").replace(/^\/+/, "").trim();
  if (rawHash) {
    const parts = rawHash.split("/").filter(Boolean);
    if (parts.length > 0) {
      try {
        token = decodeURIComponent(parts[0]);
      } catch {
        token = parts[0];
      }
    }
    if (parts.length > 1) {
      const m = /^pass-(\d+)$/i.exec(parts[1]);
      if (m) {
        passId = parseInt(m[1], 10);
      }
    }
  }

  const params = new URLSearchParams(loc.search || "");
  const qBundle = params.get("bundle");
  if (qBundle) {
    hadLegacyQuery = true;
    if (!token) {
      token = qBundle.trim();
    }
  }

  if (!token) {
    return { datasetIdx: 0, passId, hadLegacyQuery };
  }

  const lower = token.toLowerCase();
  const stripped = lower.replace(/\.zip$/i, "");
  const hit = datasets.findIndex((d) => {
    const slug = datasetSlugFromSrc(d.src).toLowerCase();
    const fname = (d.src.split("/").pop() || "").toLowerCase();
    return (
      slug === stripped ||
      fname === lower ||
      d.src.toLowerCase().endsWith(lower) ||
      d.label.toLowerCase() === lower
    );
  });
  return {
    datasetIdx: hit >= 0 ? hit : 0,
    passId,
    hadLegacyQuery,
  };
}

export class GateCamBenchmarkViewer {
  private readonly host: HTMLElement;
  private readonly cfg: GateCamViewerConfig;

  private activeUrl: string;
  private activeDatasetIdx = -1;
  private pendingUrlPassId: number | null = null;
  private localBlobUrl: string | null = null;
  private localLabel: string | null = null;
  private bundle: ParsedGateCamBundle | null = null;
  private objectUrls = new Map<string, string>();

  private selectedPassId = 0;
  private selectedFramePos = 0;
  private showOverlay = true;
  private isPlaying = false;
  private loopEnabled = true;
  private playbackRate = 0.1;
  private playRafId: number | null = null;
  private lastPlayTs = 0;
  private playCursorMs = 0;
  private endHoldRemainingMs = 0;

  // Live DVR DOM references for zero-thrash 60 FPS scrubbing and playback
  private frameImgEl: HTMLImageElement | null = null;
  private overlaySvgEl: SVGSVGElement | null = null;
  private overlayBlobGroupEl: SVGGElement | null = null;
  private hudTopEl: HTMLDivElement | null = null;
  private hudBottomRightEl: HTMLDivElement | null = null;
  private playBtnEl: HTMLButtonElement | null = null;
  private loopBtnEl: HTMLButtonElement | null = null;
  private camCueBtnEl: HTMLButtonElement | null = null;
  private rfCueBtnEl: HTMLButtonElement | null = null;
  private speedBtns = new Map<number, HTMLButtonElement>();
  private scrubberFillEl: HTMLDivElement | null = null;
  private scrubberThumbEl: HTMLDivElement | null = null;
  private rssiPlayheadLineEl: SVGLineElement | null = null;
  private rssiPlayheadDotEl: SVGCircleElement | null = null;
  private rssiPlayheadHandleEl: SVGGElement | null = null;
  private rssiRange: {
    minRel: number;
    maxRel: number;
    padL: number;
    plotW: number;
    padT: number;
    plotH: number;
    minDbm: number;
    maxDbm: number;
  } | null = null;

  private cardEl!: HTMLDivElement;
  private titleEl!: HTMLSpanElement;
  private crumbPickerEl!: HTMLDivElement;
  private crumbTriggerEl!: HTMLButtonElement;
  private crumbMenuEl!: HTMLDivElement;
  private datasetMenuBtns: HTMLButtonElement[] = [];
  private bodyEl!: HTMLDivElement;
  private dlLinkEl!: HTMLAnchorElement;

  constructor(host: HTMLElement, cfg: GateCamViewerConfig) {
    this.host = host;
    this.cfg = cfg;
    let initialIdx = 0;
    if (cfg.datasets && cfg.datasets.length > 0 && typeof window !== "undefined") {
      const parsedState = parseDatasetUrlState(cfg.datasets, window.location);
      initialIdx = parsedState.datasetIdx;
      this.pendingUrlPassId = parsedState.passId;
      this.activeDatasetIdx = initialIdx;
      this.syncLocationUrl(initialIdx, this.pendingUrlPassId, false);
      window.addEventListener("hashchange", () => this.onLocationChange());
      window.addEventListener("popstate", () => this.onLocationChange());
    }
    this.activeUrl =
      cfg.datasets && cfg.datasets.length > 0 ? cfg.datasets[initialIdx].src : cfg.bundleUrl;
    const initialLabel =
      cfg.datasets && cfg.datasets.length > 0 ? cfg.datasets[initialIdx].label : cfg.title;
    this.buildShell(initialLabel, initialIdx);
    if (this.activeUrl) {
      void this.loadUrl(this.activeUrl);
    }
  }

  private syncLocationUrl(datasetIdx: number, passId: number | null, pushHistory = false): void {
    const datasets = this.cfg.datasets;
    if (!datasets || datasets.length === 0 || typeof window === "undefined" || !window.history?.replaceState) {
      return;
    }
    const nextUrl = new URL(window.location.href);
    nextUrl.searchParams.delete("bundle");
    if (datasetIdx < 0 || datasetIdx >= datasets.length) {
      nextUrl.hash = "";
    } else {
      const slug = datasetSlugFromSrc(datasets[datasetIdx].src);
      if (slug) {
        nextUrl.hash = passId && passId > 0 ? `#${slug}/pass-${passId}` : `#${slug}`;
      }
    }
    if (nextUrl.toString() === window.location.href) {
      return;
    }
    if (pushHistory && window.history.pushState) {
      window.history.pushState(null, "", nextUrl.toString());
    } else {
      window.history.replaceState(null, "", nextUrl.toString());
    }
  }

  private onLocationChange(): void {
    const datasets = this.cfg.datasets;
    if (!datasets || datasets.length === 0 || typeof window === "undefined") {
      return;
    }
    if (!this.host.isConnected) {
      return;
    }
    const rawHash = (window.location.hash || "").replace(/^#+/, "").trim();
    const qBundle = new URLSearchParams(window.location.search).get("bundle");
    if (!rawHash && !qBundle && this.localBlobUrl) {
      return;
    }
    const parsedState = parseDatasetUrlState(datasets, window.location);
    const nextDs = datasets[parsedState.datasetIdx];
    if (!nextDs) return;

    if (parsedState.datasetIdx !== this.activeDatasetIdx || this.activeUrl !== nextDs.src) {
      this.stopPlayback();
      this.clearLocalBlob();
      this.activeDatasetIdx = parsedState.datasetIdx;
      this.pendingUrlPassId = parsedState.passId;
      this.titleEl.textContent = nextDs.label;
      this.datasetMenuBtns.forEach((b, j) => b.classList.toggle("is-active", j === parsedState.datasetIdx));
      this.syncLocationUrl(parsedState.datasetIdx, parsedState.passId, false);
      void this.loadUrl(nextDs.src);
      return;
    }

    if (parsedState.passId && this.bundle) {
      const target = this.bundle.passes.find((p) => p.passId === parsedState.passId);
      if (target && target.passId !== this.selectedPassId) {
        this.stopPlayback();
        this.selectedPassId = target.passId;
        this.selectCrossingFrameForPass(target);
        this.render();
      }
    }
  }

  private buildShell(datasetTitle: string, initialIdx = 0): void {
    this.host.classList.add("doc-gatecam-viewer", "not-prose");

    this.cardEl = document.createElement("div");
    this.cardEl.className = "doc-gc-card";

    // File input + top-level actions (mounted into the page breadcrumb bar)
    const fileInput = document.createElement("input");
    fileInput.type = "file";
    fileInput.accept = ".zip,application/zip";
    fileInput.hidden = true;
    fileInput.addEventListener("change", () => {
      const f = fileInput.files?.[0];
      if (f) {
        void this.loadLocalFile(f);
      }
      fileInput.value = "";
    });

    const openBtn = document.createElement("button");
    openBtn.type = "button";
    openBtn.className = "doc-gc-btn";
    openBtn.innerHTML = `<svg viewBox="0 0 20 20" width="13" height="13" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="M3 14.5v1.5a1.5 1.5 0 0 0 1.5 1.5h11a1.5 1.5 0 0 0 1.5-1.5v-1.5"/><polyline points="6.5 7.5 10 4 13.5 7.5"/><line x1="10" y1="4" x2="10" y2="13.5"/></svg><span>Inspect Local .zip</span>`;
    openBtn.addEventListener("click", () => fileInput.click());

    this.dlLinkEl = document.createElement("a");
    this.dlLinkEl.className = "doc-gc-btn is-primary";
    this.dlLinkEl.href = this.activeUrl;
    this.dlLinkEl.setAttribute("download", "");
    this.dlLinkEl.innerHTML = `<svg viewBox="0 0 20 20" width="13" height="13" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="M10 3v10"/><polyline points="6 9.5 10 13.5 14 9.5"/><line x1="4" y1="16.5" x2="16" y2="16.5"/></svg><span>Download .zip</span>`;

    const actions = document.createElement("div");
    actions.className = "doc-gc-actions";
    actions.append(fileInput, openBtn, this.dlLinkEl);

    // Dataset selector dropdown segment for the breadcrumb: `... > GateCam Inspector > [ Dataset ▾ ]`
    const pickerWrap = document.createElement("div");
    pickerWrap.className = "doc-gc-crumb-picker";
    this.crumbPickerEl = pickerWrap;

    const triggerBtn = document.createElement("button");
    triggerBtn.type = "button";
    triggerBtn.className = "doc-gc-crumb-trigger";
    triggerBtn.setAttribute("aria-haspopup", "listbox");
    triggerBtn.setAttribute("aria-expanded", "false");
    triggerBtn.title = "Switch verification dataset";

    const titleEl = document.createElement("span");
    titleEl.className = "doc-gc-crumb-label";
    titleEl.textContent = datasetTitle;
    this.titleEl = titleEl;

    const chevronSpan = document.createElement("span");
    chevronSpan.className = "doc-gc-crumb-caret";
    chevronSpan.innerHTML = `<svg viewBox="0 0 16 16" width="13" height="13" fill="none" stroke="currentColor" stroke-width="2.1" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><polyline points="4 6 8 10 12 6"/></svg>`;
    triggerBtn.append(titleEl, chevronSpan);
    this.crumbTriggerEl = triggerBtn;

    const crumbMenu = document.createElement("div");
    crumbMenu.className = "doc-gc-crumb-menu";
    crumbMenu.setAttribute("role", "listbox");
    crumbMenu.hidden = true;
    this.crumbMenuEl = crumbMenu;

    const closeCrumbMenu = () => {
      crumbMenu.hidden = true;
      triggerBtn.setAttribute("aria-expanded", "false");
    };

    this.datasetMenuBtns = [];
    const datasets = this.cfg.datasets || [];
    datasets.forEach((ds, idx) => {
      const opt = document.createElement("button");
      opt.type = "button";
      opt.setAttribute("role", "option");
      opt.className = "doc-gc-crumb-opt" + (idx === initialIdx ? " is-active" : "");
      opt.innerHTML = `<span class="doc-gc-crumb-opt-name">${escapeHtml(ds.label)}</span><svg class="doc-gc-crumb-check" viewBox="0 0 16 16" width="13" height="13" fill="none" stroke="currentColor" stroke-width="2.3" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><polyline points="3.5 8.5 6.5 11.5 12.5 4.5"/></svg>`;
      opt.addEventListener("click", (e) => {
        e.stopPropagation();
        closeCrumbMenu();
        this.stopPlayback();
        this.clearLocalBlob();
        this.activeDatasetIdx = idx;
        this.pendingUrlPassId = null;
        this.titleEl.textContent = ds.label;
        this.datasetMenuBtns.forEach((b, j) => b.classList.toggle("is-active", j === idx));
        this.syncLocationUrl(idx, null, true);
        void this.loadUrl(ds.src);
      });
      this.datasetMenuBtns.push(opt);
      crumbMenu.appendChild(opt);
    });

    triggerBtn.addEventListener("click", (e) => {
      e.stopPropagation();
      const nextOpen = crumbMenu.hidden;
      crumbMenu.hidden = !nextOpen;
      triggerBtn.setAttribute("aria-expanded", nextOpen ? "true" : "false");
    });

    pickerWrap.append(triggerBtn, crumbMenu);

    const sepSvg = document.createElementNS("http://www.w3.org/2000/svg", "svg");
    sepSvg.setAttribute("class", "doc-gc-crumb-arrow");
    sepSvg.setAttribute("viewBox", "0 0 24 24");
    sepSvg.setAttribute("fill", "none");
    sepSvg.setAttribute("stroke", "currentColor");
    sepSvg.setAttribute("stroke-width", "2");
    sepSvg.setAttribute("aria-hidden", "true");
    sepSvg.innerHTML = `<path stroke-linecap="round" stroke-linejoin="round" d="M9 5l7 7-7 7"/>`;

    // Attach directly into Hextra's page breadcrumb row if present; otherwise render standalone bar
    const mainEl = this.host.closest("main#content");
    const pageCrumbRow = mainEl?.querySelector<HTMLElement>(":scope > div:first-child") ?? null;
    let standaloneTopBar: HTMLDivElement | null = null;

    if (pageCrumbRow && !pageCrumbRow.classList.contains("content")) {
      pageCrumbRow.classList.add("doc-gc-breadcrumb-bar", "not-prose");
      const trail = document.createElement("div");
      trail.className = "doc-gc-crumb-trail";
      while (pageCrumbRow.firstChild) {
        const node = pageCrumbRow.firstChild;
        if (node instanceof HTMLElement) {
          node.classList.remove("hx:font-medium", "hx:text-gray-700", "hx:dark:text-gray-100");
        }
        trail.appendChild(node);
      }
      trail.append(sepSvg, pickerWrap);
      pageCrumbRow.append(trail, actions);
    } else {
      standaloneTopBar = document.createElement("div");
      standaloneTopBar.className = "doc-gc-breadcrumb-bar is-standalone not-prose";
      const trail = document.createElement("div");
      trail.className = "doc-gc-crumb-trail";
      const rootSpan = document.createElement("span");
      rootSpan.className = "doc-gc-crumb-ancestor";
      rootSpan.textContent = this.cfg.title;
      trail.append(rootSpan, sepSvg, pickerWrap);
      standaloneTopBar.append(trail, actions);
    }

    this.bodyEl = document.createElement("div");
    this.bodyEl.className = "doc-gc-body";
    this.showLoadingState(
      "Loading dataset",
      this.activeUrl
        ? "Downloading bundle and verifying SHA-256 manifest…"
        : "Drop a GateCam .zip bundle or click Inspect Local .zip",
      Boolean(this.activeUrl),
    );

    // Drag-and-drop local .zip anywhere onto the viewer card
    this.cardEl.addEventListener("dragover", (e) => {
      e.preventDefault();
      this.cardEl.classList.add("is-dragover");
    });
    this.cardEl.addEventListener("dragleave", (e) => {
      if (e.target === this.cardEl) {
        this.cardEl.classList.remove("is-dragover");
      }
    });
    this.cardEl.addEventListener("drop", (e) => {
      e.preventDefault();
      this.cardEl.classList.remove("is-dragover");
      const f = e.dataTransfer?.files?.[0];
      if (f) {
        void this.loadLocalFile(f);
      }
    });

    document.addEventListener("click", (e) => {
      const target = e.target as Node;
      if (this.crumbMenuEl && !this.crumbMenuEl.hidden && !this.crumbPickerEl.contains(target)) {
        closeCrumbMenu();
      }
      const openMenus = this.cardEl.querySelectorAll<HTMLElement>(".doc-gc-speed-menu:not([hidden])");
      openMenus.forEach((menu) => {
        if (!menu.parentElement?.contains(target)) {
          menu.hidden = true;
          menu.parentElement?.querySelector(".doc-gc-speed-trigger")?.setAttribute("aria-expanded", "false");
        }
      });
    });

    this.cardEl.appendChild(this.bodyEl);
    if (standaloneTopBar) {
      this.host.replaceChildren(standaloneTopBar, this.cardEl);
    } else {
      this.host.replaceChildren(this.cardEl);
    }
  }

  private clearLocalBlob(): void {
    if (this.localBlobUrl) {
      URL.revokeObjectURL(this.localBlobUrl);
      this.localBlobUrl = null;
    }
    this.localLabel = null;
  }

  private revokeFrameUrls(): void {
    for (const u of this.objectUrls.values()) {
      URL.revokeObjectURL(u);
    }
    this.objectUrls.clear();
  }

  private stopPlayback(): void {
    this.isPlaying = false;
    if (this.playRafId !== null) {
      window.cancelAnimationFrame(this.playRafId);
      this.playRafId = null;
    }
    this.syncPlayButtonDOM();
  }

  private togglePlayback(): void {
    const pass = this.currentPass();
    const frames = pass?.frames || [];
    if (frames.length <= 1) return;

    if (this.isPlaying) {
      this.stopPlayback();
      return;
    }

    // If paused on the very last frame, restart from frame 0
    if (this.selectedFramePos >= frames.length - 1) {
      this.selectedFramePos = 0;
      this.syncDVRFrameDOM();
    }
    this.isPlaying = true;
    this.endHoldRemainingMs = 0;
    this.playCursorMs = frames[this.selectedFramePos].relToRfMs;
    this.lastPlayTs = 0;
    this.syncPlayButtonDOM();
    this.playRafId = window.requestAnimationFrame((ts) => this.onPlayTick(ts));
  }

  private onPlayTick(nowTs: number): void {
    if (!this.isPlaying) return;
    const pass = this.currentPass();
    const frames = pass?.frames || [];
    if (frames.length <= 1) {
      this.stopPlayback();
      return;
    }

    const prevTs = this.lastPlayTs > 0 ? this.lastPlayTs : nowTs;
    const dtWallMs = Math.min(80, Math.max(0, nowTs - prevTs));
    this.lastPlayTs = nowTs;

    if (this.endHoldRemainingMs > 0) {
      this.endHoldRemainingMs -= dtWallMs;
      if (this.endHoldRemainingMs <= 0) {
        this.selectedFramePos = 0;
        this.playCursorMs = frames[0].relToRfMs;
        this.syncDVRFrameDOM();
      }
      this.playRafId = window.requestAnimationFrame((ts) => this.onPlayTick(ts));
      return;
    }

    const minMs = frames[0].relToRfMs;
    const maxMs = frames[frames.length - 1].relToRfMs;
    let nextCursorMs = this.playCursorMs + dtWallMs * this.playbackRate;

    // If a legacy/sparse archive has a >25 ms missing-frame gap, step directly across the dead gap
    // instead of stalling playback for seconds on a static frame.
    for (let i = 0; i < frames.length - 1; i++) {
      const a = frames[i].relToRfMs;
      const b = frames[i + 1].relToRfMs;
      if (b - a > 25 && this.playCursorMs <= a + 12.5 && nextCursorMs > a + 12.5 && nextCursorMs < b) {
        nextCursorMs = b;
        break;
      }
    }
    this.playCursorMs = nextCursorMs;

    if (this.playCursorMs >= maxMs) {
      this.playCursorMs = maxMs;
      this.selectedFramePos = frames.length - 1;
      this.syncDVRFrameDOM();
      if (this.loopEnabled) {
        this.endHoldRemainingMs = 240;
        this.playRafId = window.requestAnimationFrame((ts) => this.onPlayTick(ts));
      } else {
        this.stopPlayback();
      }
      return;
    }

    // Advance to nearest frame at playCursorMs
    let bestIdx = 0;
    let bestDiff = Infinity;
    for (let i = 0; i < frames.length; i++) {
      const diff = Math.abs(frames[i].relToRfMs - this.playCursorMs);
      if (diff < bestDiff) {
        bestDiff = diff;
        bestIdx = i;
      }
    }
    if (bestIdx !== this.selectedFramePos && this.playCursorMs >= minMs) {
      this.selectedFramePos = bestIdx;
      this.syncDVRFrameDOM(this.playCursorMs);
    } else {
      this.syncContinuousPlayheadDOM(pass!, frames, this.playCursorMs);
    }

    this.playRafId = window.requestAnimationFrame((ts) => this.onPlayTick(ts));
  }

  private syncPlayButtonDOM(): void {
    if (!this.playBtnEl) return;
    this.playBtnEl.classList.toggle("is-playing", this.isPlaying);
    this.playBtnEl.innerHTML = this.isPlaying
      ? `<svg viewBox="0 0 20 20" width="13" height="13" fill="currentColor" aria-hidden="true"><rect x="4.5" y="3.5" width="3.8" height="13" rx="1"/><rect x="11.7" y="3.5" width="3.8" height="13" rx="1"/></svg><span>Pause</span>`
      : `<svg viewBox="0 0 20 20" width="13" height="13" fill="currentColor" aria-hidden="true"><polygon points="5.5,3.5 16.5,10 5.5,16.5"/></svg><span>Play</span>`;
  }

  private scrubToFramePos(nextPos: number, pause = true): void {
    const pass = this.currentPass();
    const frames = pass?.frames || [];
    if (frames.length === 0) return;
    if (pause && this.isPlaying) {
      this.stopPlayback();
    }
    const clamped = Math.max(0, Math.min(frames.length - 1, nextPos));
    this.selectedFramePos = clamped;
    this.playCursorMs = frames[clamped].relToRfMs;
    this.syncDVRFrameDOM();
  }

  private scrubToRelMs(targetRelMs: number, pause = true): void {
    const pass = this.currentPass();
    const frames = pass?.frames || [];
    if (frames.length === 0) return;
    let bestIdx = 0;
    let bestDiff = Infinity;
    for (let i = 0; i < frames.length; i++) {
      const diff = Math.abs(frames[i].relToRfMs - targetRelMs);
      if (diff < bestDiff) {
        bestDiff = diff;
        bestIdx = i;
      }
    }
    this.scrubToFramePos(bestIdx, pause);
  }

  private showLoadingState(title: string, subtext: string, spinning = true): (nextSub: string) => void {
    this.bodyEl.innerHTML = `
      <div class="doc-gc-loading" role="status" aria-live="polite">
        <div class="doc-gc-loading-title">${escapeHtml(title)}</div>
        ${spinning ? `<div class="doc-gc-lr-track" aria-hidden="true"><div class="doc-gc-lr-bar"></div></div>` : ""}
        <div class="doc-gc-loading-sub" data-gc-loading-sub="1">${escapeHtml(subtext)}</div>
      </div>
    `;
    const subEl = this.bodyEl.querySelector<HTMLElement>('[data-gc-loading-sub="1"]');
    return (nextSub: string) => {
      if (subEl) subEl.textContent = nextSub;
    };
  }

  private async loadUrl(url: string): Promise<void> {
    this.stopPlayback();
    this.activeUrl = url;
    this.dlLinkEl.href = url;
    this.dlLinkEl.download = url.split("/").pop() || "gatecam-verification.zip";
    const setSub = this.showLoadingState(
      "Loading dataset",
      "Downloading bundle and verifying SHA-256 manifest…",
      true,
    );
    try {
      const parsed = await loadCachedBundle(url, (msg) => {
        if (this.activeUrl === url) setSub(msg);
      });
      if (this.activeUrl !== url) return;
      this.applyBundle(parsed);
    } catch (err) {
      if (this.activeUrl !== url) return;
      const msg = err instanceof Error ? err.message : String(err);
      this.bodyEl.innerHTML = `<div class="doc-gc-error">Failed to load verification bundle: ${escapeHtml(msg)}</div>`;
    }
  }

  public async loadLocalFile(file: File): Promise<void> {
    this.stopPlayback();
    this.activeUrl = "";
    this.activeDatasetIdx = -1;
    this.pendingUrlPassId = null;
    this.clearLocalBlob();
    this.titleEl.textContent = file.name;
    this.datasetMenuBtns.forEach((b) => b.classList.remove("is-active"));
    this.syncLocationUrl(-1, null, false);
    const setSub = this.showLoadingState(
      "Loading dataset",
      `Reading ${file.name} and verifying SHA-256 manifest…`,
      true,
    );
    try {
      const buf = await file.arrayBuffer();
      setSub(`Verifying ${file.name} SHA-256 manifest…`);
      const parsed = await extractGateCamBundle(buf);
      this.localBlobUrl = URL.createObjectURL(file);
      this.localLabel = file.name;
      this.dlLinkEl.href = this.localBlobUrl;
      this.dlLinkEl.download = file.name;
      this.applyBundle(parsed);
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err);
      this.bodyEl.innerHTML = `<div class="doc-gc-error">Could not parse ${escapeHtml(file.name)}: ${escapeHtml(msg)}</div>`;
    }
  }

  private applyBundle(parsed: ParsedGateCamBundle): void {
    this.revokeFrameUrls();
    this.bundle = parsed;
    const requestedPass =
      this.pendingUrlPassId !== null
        ? parsed.passes.find((p) => p.passId === this.pendingUrlPassId)
        : undefined;
    this.pendingUrlPassId = null;
    // Default selection: URL-requested pass if valid, else first paired lap if present, else first pass
    const firstLap = parsed.passes.find((p) => (p.lapNumber ?? 0) > 0);
    const initial = requestedPass || firstLap || parsed.passes[0];
    this.selectedPassId = initial ? initial.passId : 0;
    this.selectCrossingFrameForPass(initial);
    this.render();
  }

  private selectCrossingFrameForPass(pass: GateCamEvidencePass | undefined): void {
    this.selectedFramePos = 0;
    if (!pass || !pass.frames || pass.frames.length === 0) return;
    const hit = pass.frames.findIndex((f) => f.index === pass.crossingFrameIdx);
    this.selectedFramePos = hit >= 0 ? hit : Math.floor(pass.frames.length / 2);
  }

  private getFrameObjectUrl(path: string | undefined): string | null {
    if (!path || !this.bundle) return null;
    const cached = this.objectUrls.get(path);
    if (cached) return cached;
    const bytes = this.bundle.framesByPath.get(path);
    if (!bytes) return null;
    const copy = new Uint8Array(bytes.byteLength);
    copy.set(bytes);
    const url = URL.createObjectURL(new Blob([copy], { type: "image/jpeg" }));
    this.objectUrls.set(path, url);
    return url;
  }

  private currentPass(): GateCamEvidencePass | undefined {
    if (!this.bundle) return undefined;
    return (
      this.bundle.passes.find((p) => p.passId === this.selectedPassId) ||
      this.bundle.passes[0]
    );
  }

  private render(): void {
    if (!this.bundle) return;
    const { report, integrity, passes, byteSize } = this.bundle;
    const stats = report.stats;
    const prov = report.provenance || report.sync?.provenance || {};
    const isSimulated = Boolean(report.camInfo?.simulated || prov.simulatorRunning);
    const fps = report.camInfo?.actualFps || report.camera?.targetFps || 120;
    const framePeriodMs = 1000 / fps;

    const root = document.createElement("div");
    root.className = "doc-gc-content";

    // 1. Provenance & Verification Strip
    const strip = document.createElement("div");
    strip.className = "doc-gc-provenance";

    const sourceBadge = document.createElement("span");
    if (isSimulated) {
      sourceBadge.className = "doc-gc-pill is-simulated";
      sourceBadge.textContent = "SIMULATED WALKTHROUGH";
      sourceBadge.title = "Deterministic simulated dataset demonstrating the GateCam solver and inspector.";
    } else {
      sourceBadge.className = "doc-gc-pill is-verified-hw";
      sourceBadge.textContent = `FIELD CAPTURE (${Math.round(fps)} FPS)`;
      sourceBadge.title = "Captured on physical hardware with Android Camera2 and SlapRF.";
    }
    strip.appendChild(sourceBadge);

    const shaBadge = document.createElement("span");
    if (integrity.status === "verified") {
      shaBadge.className = "doc-gc-pill is-sha-ok";
      shaBadge.textContent = integrity.detail;
    } else if (integrity.status === "failed") {
      shaBadge.className = "doc-gc-pill is-sha-fail";
      shaBadge.textContent = integrity.detail;
    } else {
      shaBadge.className = "doc-gc-pill is-neutral";
      shaBadge.textContent = integrity.detail;
    }
    strip.appendChild(shaBadge);

    const addMetaChip = (text: string) => {
      const chip = document.createElement("span");
      chip.className = "doc-gc-meta-chip";
      chip.textContent = text;
      strip.appendChild(chip);
    };

    if (this.localLabel) {
      addMetaChip(`File: ${this.localLabel}`);
    }
    if (prov.releaseTag) {
      const mode = prov.timingHardwareMode ? ` (${prov.timingHardwareMode})` : "";
      addMetaChip(`Engine: ${prov.releaseTag}${mode}`);
    }
    if (report.sync?.clockLocked) {
      addMetaChip(`Clock sync: +/-${report.sync.syncErrorBoundMs.toFixed(2)} ms`);
    }
    if (prov.enterThresholdDbm && prov.exitThresholdDbm) {
      addMetaChip(`Thresholds: ${prov.enterThresholdDbm}/${prov.exitThresholdDbm} dBm`);
    }
    addMetaChip(
      `Camera: ${Math.round(fps)} FPS${report.camera?.rollingShutterComp ? " · Rolling-shutter comp" : ""} · ${(byteSize / 1024).toFixed(0)} KB`,
    );

    root.appendChild(strip);

    if (isSimulated) {
      const simBanner = document.createElement("div");
      simBanner.className = "doc-gc-sim-note";
      simBanner.textContent =
        "Demo pack: deterministic 10-lap single-pilot simulation generated by GateCam's 120 FPS rolling-shutter solver to preview the inspector controls. Click Inspect Local .zip (or drag any gatecam-verification.zip file onto this window) to audit a physical field run.";
      root.appendChild(simBanner);
    }

    // 2. 4-Card Lap-Time Accuracy Scorecard
    const kpiGrid = document.createElement("div");
    kpiGrid.className = "doc-gc-kpis";
    const cards: Array<{ label: string; value: string; sub: string }> = [
      {
        label: "Completed Laps",
        value: `${stats.lapCount}`,
        sub: `${stats.validPasses}/${stats.totalPasses} valid gate passes`,
      },
      {
        label: "Mean Lap Error (RF - Visual)",
        value: fmtSignedMs(stats.meanLapDeltaMs),
        sub: "Clock and line-offset invariant",
      },
      {
        label: "Lap Jitter (1 SD)",
        value: `+/-${stats.stdLapDeltaMs.toFixed(2)} ms`,
        sub: `1 frame = ${framePeriodMs.toFixed(2)} ms @ ${Math.round(fps)} FPS`,
      },
      {
        label: "95% Within",
        value: `+/-${stats.p95AbsLapDeltaMs.toFixed(2)} ms`,
        sub: `Max error ${stats.maxAbsLapDeltaMs.toFixed(2)} ms · Gate bias ${fmtSignedMs(stats.meanBiasMs)}`,
      },
    ];
    for (const c of cards) {
      const el = document.createElement("div");
      el.className = "doc-gc-kpi";
      el.innerHTML = `<div class="doc-gc-kpi-label">${escapeHtml(c.label)}</div><div class="doc-gc-kpi-val">${escapeHtml(c.value)}</div><div class="doc-gc-kpi-sub">${escapeHtml(c.sub)}</div>`;
      kpiGrid.appendChild(el);
    }
    root.appendChild(kpiGrid);

    // 3. Interactive High-Speed Video + 5.8 GHz RSSI Inspector + Lap Table
    if (passes.length > 0) {
      root.appendChild(this.buildInspectorPanel(passes, prov, fps));
      root.appendChild(this.buildPassTable(passes));
    }

    this.bodyEl.replaceChildren(root);
  }

  private stepPass(delta: number): void {
    if (!this.bundle) return;
    const list = this.bundle.passes;
    if (list.length === 0) return;
    const curIdx = list.findIndex((p) => p.passId === this.selectedPassId);
    const nextIdx = (curIdx >= 0 ? curIdx : 0) + delta;
    if (nextIdx < 0 || nextIdx >= list.length) return;
    this.stopPlayback();
    const target = list[nextIdx];
    this.selectedPassId = target.passId;
    if (this.activeDatasetIdx >= 0) {
      this.syncLocationUrl(this.activeDatasetIdx, target.passId, false);
    }
    this.selectCrossingFrameForPass(target);
    this.render();
  }

  private buildInspectorPanel(
    passes: GateCamEvidencePass[],
    prov: GateCamProvenance,
    fps: number,
  ): HTMLElement {
    const wrap = document.createElement("div");
    wrap.className = "doc-gc-inspector";

    const pass = this.currentPass();
    if (!pass) return wrap;

    const passIdx = Math.max(0, passes.findIndex((p) => p.passId === pass.passId));
    const prevPassObj = passIdx > 0 ? passes[passIdx - 1] : null;
    const nextPassObj = passIdx < passes.length - 1 ? passes[passIdx + 1] : null;

    const frames = pass.frames || [];
    const safePos = Math.max(0, Math.min(frames.length - 1, this.selectedFramePos));
    this.selectedFramePos = safePos;
    const curFrame: GateCamEvidenceFrame | undefined = frames[safePos];

    // Pre-warm object URLs for smooth zero-flicker DVR playback
    for (const fr of frames) {
      if (fr.frameFile) this.getFrameObjectUrl(fr.frameFile);
    }

    const grid = document.createElement("div");
    grid.className = "doc-gc-inspector-grid";

    // Left Column: High-Speed DVR Video Player
    const frameCol = document.createElement("div");
    frameCol.className = "doc-gc-dvr-deck";
    frameCol.tabIndex = 0;
    frameCol.setAttribute("aria-label", `GateCam ${Math.round(fps)} FPS DVR video player`);
    frameCol.addEventListener("keydown", (e) => {
      if (e.key === " ") {
        e.preventDefault();
        this.togglePlayback();
      } else if (e.key === "ArrowLeft" || e.key === ",") {
        e.preventDefault();
        this.scrubToFramePos(this.selectedFramePos - 1, true);
      } else if (e.key === "ArrowRight" || e.key === ".") {
        e.preventDefault();
        this.scrubToFramePos(this.selectedFramePos + 1, true);
      } else if (e.key === "[" || e.key === "PageUp") {
        e.preventDefault();
        this.stepPass(-1);
      } else if (e.key === "]" || e.key === "PageDown") {
        e.preventDefault();
        this.stepPass(1);
      }
    });

    const viewport = document.createElement("div");
    viewport.className = "doc-gc-viewport";
    viewport.title = "Click video to Play or Pause (Left/Right arrows step 1 frame)";
    viewport.addEventListener("click", (e) => {
      if ((e.target as HTMLElement).closest(".doc-gc-hud-toggle")) return;
      this.togglePlayback();
    });

    const imgPath = curFrame?.frameFile || pass.crossingThumbFile;
    const imgUrl = this.getFrameObjectUrl(imgPath);
    this.frameImgEl = null;
    if (imgUrl) {
      const img = document.createElement("img");
      img.className = "doc-gc-frame-img";
      img.src = imgUrl;
      img.alt = `Pass #${pass.passId} ${pass.callsign} optical verification frame`;
      this.frameImgEl = img;
      viewport.appendChild(img);
    } else {
      const empty = document.createElement("div");
      empty.className = "doc-gc-frame-empty";
      empty.textContent = "Frame JPEG not included in bundle";
      viewport.appendChild(empty);
    }

    this.overlaySvgEl = this.buildGateOverlaySVG(pass, curFrame);
    this.overlaySvgEl.style.display = this.showOverlay ? "" : "none";
    viewport.appendChild(this.overlaySvgEl);

    const hudTop = document.createElement("div");
    hudTop.className = "doc-gc-hud-top";
    this.hudTopEl = hudTop;
    viewport.appendChild(hudTop);

    const hudToggle = document.createElement("button");
    hudToggle.type = "button";
    hudToggle.className = "doc-gc-hud-toggle" + (this.showOverlay ? " is-active" : "");
    hudToggle.textContent = this.showOverlay ? "Overlay: ON" : "Overlay: OFF";
    hudToggle.title = "Show or hide the Gate Plane Line, drone path, and RF marker";
    hudToggle.addEventListener("click", (e) => {
      e.stopPropagation();
      this.showOverlay = !this.showOverlay;
      hudToggle.classList.toggle("is-active", this.showOverlay);
      hudToggle.textContent = this.showOverlay ? "Overlay: ON" : "Overlay: OFF";
      if (this.overlaySvgEl) {
        this.overlaySvgEl.style.display = this.showOverlay ? "" : "none";
      }
    });
    viewport.appendChild(hudToggle);

    const hudBottomRight = document.createElement("div");
    hudBottomRight.className = "doc-gc-hud-counter";
    this.hudBottomRightEl = hudBottomRight;
    viewport.appendChild(hudBottomRight);

    frameCol.appendChild(viewport);

    // DVR Scrubber Timeline + Centered Transport Bar ([ < ] [ Play ] [ > ])
    if (frames.length > 0) {
      const playerControls = document.createElement("div");
      playerControls.className = "doc-gc-dvr-controls";

      // 1. Continuous Scrubber Track with Optical Crossing (Cam) and RF Trigger (RF) pins
      const minMs = frames[0].relToRfMs;
      const maxMs = frames[frames.length - 1].relToRfMs;
      const spanMs = Math.max(0.001, maxMs - minMs);
      const pctOfMs = (ms: number) =>
        Math.max(0, Math.min(100, ((ms - minMs) / spanMs) * 100));

      const scrubWrap = document.createElement("div");
      scrubWrap.className = "doc-gc-scrub-wrap";

      const trackHit = document.createElement("div");
      trackHit.className = "doc-gc-scrub-hit";

      const rail = document.createElement("div");
      rail.className = "doc-gc-scrub-rail";

      const fill = document.createElement("div");
      fill.className = "doc-gc-scrub-fill";
      this.scrubberFillEl = fill;
      rail.appendChild(fill);

      const camRelMs =
        typeof pass.gateBiasMs === "number"
          ? -pass.gateBiasMs
          : frames.find((f) => f.index === pass.crossingFrameIdx)?.relToRfMs;
      if (typeof camRelMs === "number" && camRelMs >= minMs && camRelMs <= maxMs) {
        const camPin = document.createElement("div");
        camPin.className = "doc-gc-scrub-pin is-cam";
        camPin.style.left = `${pctOfMs(camRelMs).toFixed(2)}%`;
        camPin.title = `Optical Gate Crossing (${camRelMs >= 0 ? "+" : ""}${camRelMs.toFixed(2)} ms vs RF)`;
        rail.appendChild(camPin);
      }

      if (0 >= minMs && 0 <= maxMs) {
        const rfPin = document.createElement("div");
        rfPin.className = "doc-gc-scrub-pin is-rf";
        rfPin.style.left = `${pctOfMs(0).toFixed(2)}%`;
        rfPin.title = "SlapRF Crossing Timestamp (0.00 ms)";
        rail.appendChild(rfPin);
      }

      const thumb = document.createElement("div");
      thumb.className = "doc-gc-scrub-thumb";
      this.scrubberThumbEl = thumb;
      rail.appendChild(thumb);

      trackHit.appendChild(rail);

      const scrubFromPointer = (clientX: number) => {
        const rect = rail.getBoundingClientRect();
        if (rect.width <= 0) return;
        const ratio = Math.max(0, Math.min(1, (clientX - rect.left) / rect.width));
        const targetMs = minMs + ratio * spanMs;
        this.scrubToRelMs(targetMs, true);
      };

      let draggingScrub = false;
      trackHit.addEventListener("selectstart", (e) => e.preventDefault());
      trackHit.addEventListener("pointerdown", (e) => {
        e.preventDefault();
        window.getSelection?.()?.removeAllRanges();
        draggingScrub = true;
        try {
          trackHit.setPointerCapture(e.pointerId);
        } catch {
          // Ignore synthetic PointerEvent without active OS pointer id
        }
        scrubFromPointer(e.clientX);
      });
      trackHit.addEventListener("pointermove", (e) => {
        if (!draggingScrub) return;
        e.preventDefault();
        scrubFromPointer(e.clientX);
      });
      const endScrub = (e: PointerEvent) => {
        if (!draggingScrub) return;
        draggingScrub = false;
        try {
          trackHit.releasePointerCapture(e.pointerId);
        } catch {
          // ignore
        }
      };
      trackHit.addEventListener("pointerup", endScrub);
      trackHit.addEventListener("pointercancel", endScrub);

      scrubWrap.appendChild(trackHit);
      playerControls.appendChild(scrubWrap);

      // 2. DVR Transport Row: [Cam | RF]   [ < | Play/Pause | > ]   [Loop | Speed]
      const transportRow = document.createElement("div");
      transportRow.className = "doc-gc-transport-row";

      // Left: Cue Jump Pills (Cam / RF)
      const cueGroup = document.createElement("div");
      cueGroup.className = "doc-gc-transport-group is-left";

      const camPos = frames.findIndex((f) => f.index === pass.crossingFrameIdx);
      this.camCueBtnEl = null;
      if (camPos >= 0) {
        const camBtn = document.createElement("button");
        camBtn.type = "button";
        camBtn.className = "doc-gc-cue-btn is-cam";
        camBtn.innerHTML = `<i class="doc-gc-cue-dot is-cam"></i><span>Cam</span>`;
        camBtn.title = "Jump to optical Gate Plane Line crossing frame";
        camBtn.addEventListener("click", () => this.scrubToFramePos(camPos, true));
        this.camCueBtnEl = camBtn;
        cueGroup.appendChild(camBtn);
      }

      const rfPos =
        typeof pass.rfNearestFrameIdx === "number"
          ? frames.findIndex((f) => f.index === pass.rfNearestFrameIdx)
          : -1;
      this.rfCueBtnEl = null;
      if (rfPos >= 0) {
        const rfBtn = document.createElement("button");
        rfBtn.type = "button";
        rfBtn.className = "doc-gc-cue-btn is-rf";
        rfBtn.innerHTML = `<i class="doc-gc-cue-dot is-rf"></i><span>RF</span>`;
        rfBtn.title = "Jump to frame nearest SlapRF crossing timestamp (0 ms)";
        rfBtn.addEventListener("click", () => this.scrubToFramePos(rfPos, true));
        this.rfCueBtnEl = rfBtn;
        cueGroup.appendChild(rfBtn);
      }

      // Center: [ < Prev Pass ] [ Play / Pause ] [ Next Pass > ]
      const centerTransport = document.createElement("div");
      centerTransport.className = "doc-gc-transport-group is-center";

      const prevPassBtn = document.createElement("button");
      prevPassBtn.type = "button";
      prevPassBtn.className = "doc-gc-nav-btn";
      prevPassBtn.disabled = !prevPassObj;
      prevPassBtn.setAttribute("aria-label", "Previous pass");
      prevPassBtn.title = prevPassObj
        ? `Previous: Pass #${prevPassObj.passId} (${prevPassObj.lapNumber ? `Lap ${prevPassObj.lapNumber}` : "Start"})`
        : "First pass";
      prevPassBtn.innerHTML = `<svg viewBox="0 0 16 16" width="14" height="14" fill="none" stroke="currentColor" stroke-width="2.2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><polyline points="10 3.5 5.5 8 10 12.5"/></svg>`;
      prevPassBtn.addEventListener("click", () => this.stepPass(-1));

      const playBtn = document.createElement("button");
      playBtn.type = "button";
      playBtn.className = "doc-gc-play-btn";
      playBtn.addEventListener("click", () => this.togglePlayback());
      this.playBtnEl = playBtn;
      this.syncPlayButtonDOM();

      const nextPassBtn = document.createElement("button");
      nextPassBtn.type = "button";
      nextPassBtn.className = "doc-gc-nav-btn";
      nextPassBtn.disabled = !nextPassObj;
      nextPassBtn.setAttribute("aria-label", "Next pass");
      nextPassBtn.title = nextPassObj
        ? `Next: Pass #${nextPassObj.passId} (${nextPassObj.lapNumber ? `Lap ${nextPassObj.lapNumber}` : "Start"})`
        : "Last pass";
      nextPassBtn.innerHTML = `<svg viewBox="0 0 16 16" width="14" height="14" fill="none" stroke="currentColor" stroke-width="2.2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><polyline points="6 3.5 10.5 8 6 12.5"/></svg>`;
      nextPassBtn.addEventListener("click", () => this.stepPass(1));

      centerTransport.append(prevPassBtn, playBtn, nextPassBtn);

      // Right: Loop + Playback Speed Dropdown
      const rightGroup = document.createElement("div");
      rightGroup.className = "doc-gc-transport-group is-right";

      const loopBtn = document.createElement("button");
      loopBtn.type = "button";
      loopBtn.className = "doc-gc-ctrl-btn" + (this.loopEnabled ? " is-active" : "");
      loopBtn.title = "Loop clip playback";
      loopBtn.textContent = "Loop";
      loopBtn.addEventListener("click", () => {
        this.loopEnabled = !this.loopEnabled;
        loopBtn.classList.toggle("is-active", this.loopEnabled);
      });
      this.loopBtnEl = loopBtn;

      const speedGroup = document.createElement("div");
      speedGroup.className = "doc-gc-speed-dropdown";

      const speedTrigger = document.createElement("button");
      speedTrigger.type = "button";
      speedTrigger.className = "doc-gc-speed-trigger";
      speedTrigger.setAttribute("aria-haspopup", "listbox");
      speedTrigger.setAttribute("aria-expanded", "false");
      speedTrigger.title = "Playback speed";

      const updateTriggerLabel = () => {
        speedTrigger.innerHTML = `<span class="doc-gc-speed-prefix">Speed</span><strong>${this.playbackRate}x</strong><svg viewBox="0 0 16 16" width="11" height="11" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><polyline points="4 6 8 10 12 6"/></svg>`;
      };
      updateTriggerLabel();

      const speedMenu = document.createElement("div");
      speedMenu.className = "doc-gc-speed-menu";
      speedMenu.setAttribute("role", "listbox");
      speedMenu.hidden = true;

      const closeMenu = () => {
        speedMenu.hidden = true;
        speedTrigger.setAttribute("aria-expanded", "false");
      };

      this.speedBtns.clear();
      for (const rate of [0.05, 0.1, 0.25, 0.5, 1]) {
        const opt = document.createElement("button");
        opt.type = "button";
        opt.setAttribute("role", "option");
        opt.dataset.rate = String(rate);
        opt.className =
          "doc-gc-speed-option" + (this.playbackRate === rate ? " is-active" : "");
        const desc = rate === 1 ? "Real-time" : `${Math.round(1 / rate)}x slow`;
        opt.innerHTML = `<span class="doc-gc-speed-opt-rate">${rate}x</span><span class="doc-gc-speed-opt-desc">${desc}</span>`;
        opt.addEventListener("click", (e) => {
          e.stopPropagation();
          this.playbackRate = rate;
          this.speedBtns.forEach((btn, r) => btn.classList.toggle("is-active", r === rate));
          updateTriggerLabel();
          closeMenu();
        });
        this.speedBtns.set(rate, opt);
        speedMenu.appendChild(opt);
      }

      speedTrigger.addEventListener("click", (e) => {
        e.stopPropagation();
        const nextOpen = speedMenu.hidden;
        speedMenu.hidden = !nextOpen;
        speedTrigger.setAttribute("aria-expanded", nextOpen ? "true" : "false");
      });

      speedGroup.append(speedTrigger, speedMenu);
      rightGroup.append(loopBtn, speedGroup);

      transportRow.append(cueGroup, centerTransport, rightGroup);
      playerControls.appendChild(transportRow);
      frameCol.appendChild(playerControls);
    }

    // Right Column: Synchronized RSSI Trace + 4-up Timing KPI Strip
    const traceCol = document.createElement("div");
    traceCol.className = "doc-gc-trace-col";
    traceCol.append(
      this.buildRSSITraceSVG(pass, curFrame, prov),
      this.buildPassMetricsGrid(pass, curFrame, fps),
    );

    grid.append(frameCol, traceCol);
    wrap.appendChild(grid);
    this.syncDVRFrameDOM();
    return wrap;
  }

  private syncDVRFrameDOM(cursorOverrideMs?: number): void {
    const pass = this.currentPass();
    if (!pass) return;
    const frames = pass.frames || [];
    const safePos = Math.max(0, Math.min(frames.length - 1, this.selectedFramePos));
    const curFrame: GateCamEvidenceFrame | undefined = frames[safePos];

    if (this.frameImgEl && curFrame?.frameFile) {
      const nextUrl = this.getFrameObjectUrl(curFrame.frameFile);
      if (nextUrl && this.frameImgEl.src !== nextUrl) {
        this.frameImgEl.src = nextUrl;
      }
    }

    if (this.overlayBlobGroupEl) {
      const W = curFrame?.frameWidth || this.bundle?.report.camInfo?.frameWidth || 640;
      const H = curFrame?.frameHeight || this.bundle?.report.camInfo?.frameHeight || 360;
      this.overlayBlobGroupEl.innerHTML = this.renderOverlayBlobMarkup(curFrame, W, H);
    }

    if (this.hudTopEl) {
      const lapLbl = pass.lapNumber ? `Lap ${pass.lapNumber}` : "Start Pass";
      this.hudTopEl.textContent = `Pass #${pass.passId} (${lapLbl}) · ${pass.callsign}`;
    }

    if (this.hudBottomRightEl) {
      if (frames.length > 0 && curFrame) {
        const sign = curFrame.relToRfMs >= 0 ? "+" : "";
        this.hudBottomRightEl.textContent = `${sign}${curFrame.relToRfMs.toFixed(1)} ms · ${safePos + 1}/${frames.length}`;
        this.hudBottomRightEl.hidden = false;
      } else {
        this.hudBottomRightEl.hidden = true;
      }
    }

    if (frames.length > 0 && curFrame) {
      if (this.camCueBtnEl) {
        this.camCueBtnEl.classList.toggle("is-active", curFrame.index === pass.crossingFrameIdx);
      }
      if (this.rfCueBtnEl && typeof pass.rfNearestFrameIdx === "number") {
        this.rfCueBtnEl.classList.toggle("is-active", curFrame.index === pass.rfNearestFrameIdx);
      }
      const playheadMs = typeof cursorOverrideMs === "number" ? cursorOverrideMs : curFrame.relToRfMs;
      this.syncContinuousPlayheadDOM(pass, frames, playheadMs);
    }
  }

  private syncContinuousPlayheadDOM(
    pass: GateCamEvidencePass,
    frames: GateCamEvidenceFrame[],
    playheadMs: number,
  ): void {
    if (frames.length === 0) return;
    const minMs = frames[0].relToRfMs;
    const maxMs = frames[frames.length - 1].relToRfMs;
    const spanMs = Math.max(0.001, maxMs - minMs);
    const pct = Math.max(0, Math.min(100, ((playheadMs - minMs) / spanMs) * 100));
    if (this.scrubberFillEl) {
      this.scrubberFillEl.style.width = `${pct.toFixed(2)}%`;
    }
    if (this.scrubberThumbEl) {
      this.scrubberThumbEl.style.left = `${pct.toFixed(2)}%`;
    }

    if (this.rssiPlayheadLineEl && this.rssiRange) {
      const { minRel, maxRel, padL, plotW, padT, plotH, minDbm, maxDbm } = this.rssiRange;
      const x = padL + ((playheadMs - minRel) / Math.max(1, maxRel - minRel)) * plotW;
      const xClamped = Math.max(padL, Math.min(padL + plotW, x));
      this.rssiPlayheadLineEl.setAttribute("x1", xClamped.toFixed(1));
      this.rssiPlayheadLineEl.setAttribute("x2", xClamped.toFixed(1));
      if (this.rssiPlayheadHandleEl) {
        this.rssiPlayheadHandleEl.setAttribute(
          "transform",
          `translate(${xClamped.toFixed(1)}, ${(padT + plotH + 8).toFixed(1)})`,
        );
      }
      if (this.rssiPlayheadDotEl) {
        const curDbm = this.interpRssiAtMs(pass.rssiTrace, playheadMs);
        if (curDbm !== null) {
          const yClamped =
            padT +
            ((maxDbm - Math.max(minDbm, Math.min(maxDbm, curDbm))) / Math.max(1, maxDbm - minDbm)) *
              plotH;
          this.rssiPlayheadDotEl.setAttribute("cx", xClamped.toFixed(1));
          this.rssiPlayheadDotEl.setAttribute("cy", yClamped.toFixed(1));
          this.rssiPlayheadDotEl.setAttribute("visibility", "visible");
        } else {
          this.rssiPlayheadDotEl.setAttribute("visibility", "hidden");
        }
      }
    }
  }

  private interpRssiAtMs(
    trace: GateCamRSSISample[] | undefined,
    relMs: number,
  ): number | null {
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

  private renderOverlayBlobMarkup(
    frame: GateCamEvidenceFrame | undefined,
    W: number,
    H: number,
  ): string {
    if (!frame?.hasBlob) return "";
    const bx = frame.blobBoxX * W;
    const by = frame.blobBoxY * H;
    const bw = Math.max(12, frame.blobBoxW * W);
    const bh = Math.max(10, frame.blobBoxH * H);
    const cx = frame.blobCx * W;
    const cy = frame.blobCy * H;
    return `
      <rect x="${bx.toFixed(1)}" y="${by.toFixed(1)}" width="${bw.toFixed(1)}" height="${bh.toFixed(1)}" rx="3" fill="rgba(52, 211, 153, 0.14)" stroke="#34d399" stroke-width="2"/>
      <circle cx="${cx.toFixed(1)}" cy="${cy.toFixed(1)}" r="3.4" fill="#d4ff3a"/>
      <text x="${(bx + bw + 6).toFixed(1)}" y="${(cy + 4).toFixed(1)}" fill="#f8fafc" font-size="11" font-family="JetBrains Mono, monospace" paint-order="stroke" stroke="#0f172a" stroke-width="3">d=${frame.signedDistPx >= 0 ? "+" : ""}${frame.signedDistPx.toFixed(1)} px</text>
    `;
  }

  private buildGateOverlaySVG(
    pass: GateCamEvidencePass,
    frame: GateCamEvidenceFrame | undefined,
  ): SVGSVGElement {
    const g = pass.gateSnapshot || this.bundle!.report.gate;
    const W = frame?.frameWidth || this.bundle?.report.camInfo?.frameWidth || 640;
    const H = frame?.frameHeight || this.bundle?.report.camInfo?.frameHeight || 360;

    const p1x = g.p1x * W;
    const p1y = g.p1y * H;
    const p2x = g.p2x * W;
    const p2y = g.p2y * H;
    const dx = p2x - p1x;
    const dy = p2y - p1y;
    const segLen = Math.hypot(dx, dy) || 1;
    const tx = dx / segLen;
    const ty = dy / segLen;
    const dir = g.dirSign < 0 ? -1 : 1;
    const nx = dir * ty;
    const ny = -dir * tx;
    const bandPx = Math.max(40, (g.bandHalfWidthNorm || 0.18) * W);

    const c1x = p1x - nx * bandPx;
    const c1y = p1y - ny * bandPx;
    const c2x = p1x + nx * bandPx;
    const c2y = p1y + ny * bandPx;
    const c3x = p2x + nx * bandPx;
    const c3y = p2y + ny * bandPx;
    const c4x = p2x - nx * bandPx;
    const c4y = p2y - ny * bandPx;

    const midX = (p1x + p2x) * 0.5;
    const midY = (p1y + p2y) * 0.5;
    const arrX = midX + nx * 34;
    const arrY = midY + ny * 34;
    const baseX = arrX - nx * 10;
    const baseY = arrY - ny * 10;
    const hw = tx * 8;
    const hy = ty * 8;

    let trackMarkup = "";
    const trackFrames: GateCamEvidenceFrame[] = [];
    const pts: string[] = [];
    if (pass.frames) {
      for (const fr of pass.frames) {
        if (fr.onTrack) {
          trackFrames.push(fr);
          pts.push(`${(fr.blobCx * W).toFixed(1)},${(fr.blobCy * H).toFixed(1)}`);
        }
      }
    }
    if (pts.length >= 2) {
      trackMarkup += `<polyline points="${pts.join(" ")}" fill="none" stroke="rgba(52, 211, 153, 0.62)" stroke-width="2.2" stroke-linecap="round" stroke-linejoin="round"/>`;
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
        trackMarkup += `<line x1="${anchorX.toFixed(1)}" y1="${anchorY.toFixed(1)}" x2="${clampedX.toFixed(1)}" y2="${clampedY.toFixed(1)}" stroke="rgba(251, 191, 36, 0.55)" stroke-width="1.6" stroke-dasharray="4 3"/>`;
      }
      const lblY = clampedY > 28 ? clampedY - 9 : clampedY + 17;
      trackMarkup += `
        <circle cx="${clampedX.toFixed(1)}" cy="${clampedY.toFixed(1)}" r="5.2" fill="#fbbf24" stroke="#0c0e12" stroke-width="1.8"/>
        <text x="${clampedX.toFixed(1)}" y="${lblY.toFixed(1)}" text-anchor="middle" fill="#fbbf24" stroke="#0c0e12" stroke-width="2.6" paint-order="stroke" font-size="10.5" font-weight="800" font-family="JetBrains Mono, monospace">RF</text>
      `;
    }

    const svgNS = "http://www.w3.org/2000/svg";
    const svg = document.createElementNS(svgNS, "svg");
    svg.setAttribute("viewBox", `0 0 ${W} ${H}`);
    svg.setAttribute("class", "doc-gc-overlay-svg");
    svg.innerHTML = `
      <polygon points="${c1x.toFixed(1)},${c1y.toFixed(1)} ${c2x.toFixed(1)},${c2y.toFixed(1)} ${c3x.toFixed(1)},${c3y.toFixed(1)} ${c4x.toFixed(1)},${c4y.toFixed(1)}" fill="rgba(212, 255, 58, 0.06)" stroke="rgba(212, 255, 58, 0.28)" stroke-dasharray="5 4" stroke-width="1.2"/>
      <line x1="${p1x.toFixed(1)}" y1="${p1y.toFixed(1)}" x2="${p2x.toFixed(1)}" y2="${p2y.toFixed(1)}" stroke="#d4ff3a" stroke-width="2.6"/>
      <line x1="${midX.toFixed(1)}" y1="${midY.toFixed(1)}" x2="${baseX.toFixed(1)}" y2="${baseY.toFixed(1)}" stroke="#d4ff3a" stroke-width="2.2"/>
      <polygon points="${arrX.toFixed(1)},${arrY.toFixed(1)} ${(baseX + hw).toFixed(1)},${(baseY + hy).toFixed(1)} ${(baseX - hw).toFixed(1)},${(baseY - hy).toFixed(1)}" fill="#d4ff3a"/>
      ${trackMarkup}
      <g data-overlay-blob="1">${this.renderOverlayBlobMarkup(frame, W, H)}</g>
    `;
    this.overlayBlobGroupEl = svg.querySelector("g[data-overlay-blob]");
    return svg;
  }

  private buildRSSITraceSVG(
    pass: GateCamEvidencePass,
    curFrame: GateCamEvidenceFrame | undefined,
    prov: GateCamProvenance,
  ): HTMLElement {
    const box = document.createElement("div");
    box.className = "doc-gc-trace-card";

    const head = document.createElement("div");
    head.className = "doc-gc-trace-head";
    head.innerHTML = `<span class="doc-gc-panel-title">5.8 GHz RSSI vs. Optical Crossing</span><span class="doc-gc-trace-legend"><span class="doc-gc-legend-item"><i class="is-rf"></i>RF</span><span class="doc-gc-legend-item"><i class="is-cam"></i>Cam</span><span class="doc-gc-legend-item"><i class="is-frame"></i>Playhead</span></span>`;
    box.appendChild(head);

    const trace = pass.rssiTrace || [];
    const W = 452;
    const H = 186;
    const padL = 48;
    const padR = 14;
    const padT = 16;
    const padB = 34;
    const plotW = W - padL - padR;
    const plotH = H - padT - padB;
    const botY = padT + plotH;
    const midY = padT + plotH * 0.5;

    const frames = pass.frames || [];
    const clipMinMs = frames.length > 0 ? frames[0].relToRfMs : -250;
    const clipMaxMs = frames.length > 0 ? frames[frames.length - 1].relToRfMs : 250;

    const camRelMs = typeof pass.gateBiasMs === "number" ? -pass.gateBiasMs : null;
    const absCamMs = camRelMs !== null ? Math.abs(camRelMs) : 0;
    const halfSpanMs = absCamMs > 940 ? 2500 : absCamMs > 440 ? 1000 : 500;
    const minRel = -halfSpanMs;
    const maxRel = halfSpanMs;

    const dbmVals: number[] = [];
    for (const s of trace) {
      if (s.rssiDbm > -118 && s.rssiDbm < 0) dbmVals.push(s.rssiDbm);
    }
    if (pass.peakRssiDbm > -118 && pass.peakRssiDbm < 0) dbmVals.push(pass.peakRssiDbm);
    if (prov.enterThresholdDbm && prov.enterThresholdDbm > -115 && prov.enterThresholdDbm < 0) {
      dbmVals.push(prov.enterThresholdDbm);
    }

    let minDbm = -96;
    let maxDbm = -40;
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
    const midDbm = Math.round(0.5 * (minDbm + maxDbm));
    this.rssiRange = { minRel, maxRel, padL, plotW, padT, plotH, minDbm, maxDbm };

    const xOf = (ms: number) => padL + ((ms - minRel) / Math.max(1, maxRel - minRel)) * plotW;
    const yOf = (dbm: number) =>
      padT + ((maxDbm - Math.max(minDbm, Math.min(maxDbm, dbm))) / Math.max(1, maxDbm - minDbm)) * plotH;

    let pathD = "";
    let areaD = "";
    trace.forEach((pt, idx) => {
      const cmd = idx === 0 ? "M" : "L";
      pathD += `${cmd}${xOf(pt.relMs).toFixed(1)},${yOf(pt.rssiDbm).toFixed(1)} `;
    });
    if (trace.length > 1) {
      const x0 = xOf(trace[0].relMs).toFixed(1);
      const xN = xOf(trace[trace.length - 1].relMs).toFixed(1);
      areaD = `${pathD}L${xN},${botY.toFixed(1)} L${x0},${botY.toFixed(1)} Z`;
    }

    const xClip0 = Math.max(padL, Math.min(padL + plotW, xOf(clipMinMs)));
    const xClip1 = Math.max(padL, Math.min(padL + plotW, xOf(clipMaxMs)));
    const clipW = Math.max(2, xClip1 - xClip0);
    const fmtTick = (ms: number) =>
      Math.abs(ms) < 0.5
        ? "0 ms"
        : maxRel - minRel >= 1800
          ? `${ms > 0 ? "+" : ""}${(ms / 1000).toFixed(1)}s`
          : `${ms > 0 ? "+" : ""}${Math.round(ms)} ms`;

    const xRF = xOf(0);
    const rfZeroDbm = this.interpRssiAtMs(trace, 0) ?? pass.peakRssiDbm;
    const yRF = yOf(rfZeroDbm);
    const xCam = camRelMs !== null ? xOf(camRelMs) : null;
    const rfCamDbm = camRelMs !== null ? (this.interpRssiAtMs(trace, camRelMs) ?? rfZeroDbm) : null;
    const yCam = rfCamDbm !== null ? yOf(rfCamDbm) : null;
    const curRel = curFrame ? curFrame.relToRfMs : 0;
    const xCur = Math.max(padL, Math.min(padL + plotW, xOf(curRel)));
    const curDbm = this.interpRssiAtMs(trace, curRel);
    const yCur = curDbm !== null ? yOf(curDbm) : midY;
    const clipId = `doc-gc-clip-${pass.passId}`;
    const gradId = `doc-gc-rf-grad-${pass.passId}`;

    // Place "RF" inside the plot right next to the vertical RF crossing line, stepping away from Cam
    const rfLabelOnLeft = xCam !== null && xCam >= xRF;
    const rfLblX = rfLabelOnLeft ? xRF - 6 : xRF + 6;
    const rfLblAnchor = rfLabelOnLeft ? "end" : "start";
    const rfLblY = padT + 11;

    let threshMarkup = "";
    if (prov.enterThresholdDbm && prov.enterThresholdDbm >= minDbm && prov.enterThresholdDbm <= maxDbm) {
      const yEnt = yOf(prov.enterThresholdDbm);
      threshMarkup += `<line x1="${padL}" y1="${yEnt.toFixed(1)}" x2="${W - padR}" y2="${yEnt.toFixed(1)}" class="doc-gc-svg-thresh"/>`;
    }

    const svgWrap = document.createElement("div");
    svgWrap.className = "doc-gc-svg-wrap doc-gc-rssi-interactive";
    svgWrap.title = "Click or drag along the RSSI curve to scrub video frames";
    svgWrap.innerHTML = `<svg viewBox="0 0 ${W} ${H}" class="doc-gc-svg" role="img" aria-label="Synchronized RSSI and camera crossing timeline">
      <defs>
        <linearGradient id="${gradId}" x1="0" y1="0" x2="0" y2="1">
          <stop offset="0%" class="doc-gc-svg-rssi-stop-top"/>
          <stop offset="100%" class="doc-gc-svg-rssi-stop-bot"/>
        </linearGradient>
        <clipPath id="${clipId}">
          <rect x="${padL}" y="${padT - 6}" width="${plotW}" height="${plotH + 12}"/>
        </clipPath>
      </defs>
      <rect x="${xClip0.toFixed(1)}" y="${padT}" width="${clipW.toFixed(1)}" height="${plotH}" fill="rgba(52, 211, 153, 0.08)"/>
      <line x1="${xClip0.toFixed(1)}" y1="${padT}" x2="${xClip0.toFixed(1)}" y2="${botY}" stroke="rgba(52, 211, 153, 0.28)" stroke-dasharray="2 3"/>
      <line x1="${xClip1.toFixed(1)}" y1="${padT}" x2="${xClip1.toFixed(1)}" y2="${botY}" stroke="rgba(52, 211, 153, 0.28)" stroke-dasharray="2 3"/>
      <line x1="${padL}" y1="${padT}" x2="${W - padR}" y2="${padT}" class="doc-gc-svg-grid-top"/>
      <line x1="${padL}" y1="${midY.toFixed(1)}" x2="${W - padR}" y2="${midY.toFixed(1)}" class="doc-gc-svg-grid" stroke-dasharray="3 4"/>
      <line x1="${padL}" y1="${botY}" x2="${W - padR}" y2="${botY}" class="doc-gc-svg-grid"/>
      ${threshMarkup}
      <g clip-path="url(#${clipId})">
        ${areaD ? `<path d="${areaD}" fill="url(#${gradId})"/>` : ""}
        ${pathD ? `<path d="${pathD.trim()}" fill="none" class="doc-gc-svg-rssi" stroke-linejoin="round"/>` : `<text x="${W / 2}" y="${H / 2}" text-anchor="middle" class="doc-gc-svg-note">No 50 Hz RSSI samples recorded for this pass</text>`}
        <line x1="${xRF.toFixed(1)}" y1="${padT}" x2="${xRF.toFixed(1)}" y2="${botY}" class="doc-gc-svg-rf-line"/>
        ${xCam !== null ? `<line x1="${xCam.toFixed(1)}" y1="${padT}" x2="${xCam.toFixed(1)}" y2="${botY}" class="doc-gc-svg-cam-line"/>` : ""}
        <line data-rssi-playhead="1" x1="${xCur.toFixed(1)}" y1="${padT}" x2="${xCur.toFixed(1)}" y2="${botY}" class="doc-gc-svg-cur-line"/>
        <circle data-rssi-playhead-dot="1" cx="${xCur.toFixed(1)}" cy="${yCur.toFixed(1)}" r="3.2" class="doc-gc-svg-cur-dot" visibility="${curDbm !== null ? "visible" : "hidden"}"/>
        ${pathD ? `<circle cx="${xRF.toFixed(1)}" cy="${yRF.toFixed(1)}" r="4.8" class="doc-gc-svg-rf-dot"/>` : ""}
        ${pathD && xCam !== null && yCam !== null ? `<circle cx="${xCam.toFixed(1)}" cy="${yCam.toFixed(1)}" r="4.8" class="doc-gc-svg-cam-dot"/>` : ""}
        <text x="${rfLblX.toFixed(1)}" y="${rfLblY.toFixed(1)}" text-anchor="${rfLblAnchor}" class="doc-gc-svg-rf-lbl">RF</text>
      </g>
      <text x="12" y="${midY.toFixed(1)}" text-anchor="middle" transform="rotate(-90 12 ${midY.toFixed(1)})" class="doc-gc-svg-axis-unit">dBm</text>
      <text x="${padL - 5}" y="${padT + 8}" text-anchor="end" class="doc-gc-svg-axis">${maxDbm}</text>
      <text x="${padL - 5}" y="${(midY + 3).toFixed(1)}" text-anchor="end" class="doc-gc-svg-axis">${midDbm}</text>
      <text x="${padL - 5}" y="${botY}" text-anchor="end" class="doc-gc-svg-axis">${minDbm}</text>
      <text x="${padL}" y="${H - 5}" text-anchor="start" class="doc-gc-svg-axis">${fmtTick(minRel)}</text>
      <text x="${xRF.toFixed(1)}" y="${H - 5}" text-anchor="middle" class="doc-gc-svg-axis">0 ms</text>
      <text x="${W - padR}" y="${H - 5}" text-anchor="end" class="doc-gc-svg-axis">${fmtTick(maxRel)}</text>
      <g data-rssi-playhead-handle="1" transform="translate(${xCur.toFixed(1)}, ${(botY + 8).toFixed(1)})" class="doc-gc-svg-cur-handle">
        <line x1="0" y1="-8" x2="0" y2="-6.5" class="doc-gc-svg-cur-line"/>
        <rect x="-12" y="-6.5" width="24" height="13" rx="6.5" class="doc-gc-svg-cur-pill"/>
        <line x1="-6.2" y1="0" x2="6.2" y2="0" class="doc-gc-svg-cur-arrow"/>
        <polyline points="-3.6,-2.7 -6.6,0 -3.6,2.7" fill="none" class="doc-gc-svg-cur-arrow"/>
        <polyline points="3.6,-2.7 6.6,0 3.6,2.7" fill="none" class="doc-gc-svg-cur-arrow"/>
      </g>
    </svg>`;

    const svgEl = svgWrap.querySelector("svg")!;
    this.rssiPlayheadLineEl = svgEl.querySelector("line[data-rssi-playhead]");
    this.rssiPlayheadDotEl = svgEl.querySelector("circle[data-rssi-playhead-dot]");
    this.rssiPlayheadHandleEl = svgEl.querySelector("g[data-rssi-playhead-handle]");

    let draggingChart = false;
    const scrubChart = (clientX: number) => {
      const rect = svgEl.getBoundingClientRect();
      if (rect.width <= 0) return;
      const svgX = ((clientX - rect.left) / rect.width) * W;
      const ratio = Math.max(0, Math.min(1, (svgX - padL) / plotW));
      const ms = minRel + ratio * (maxRel - minRel);
      this.scrubToRelMs(ms, true);
    };
    svgEl.addEventListener("selectstart", (e) => e.preventDefault());
    svgEl.addEventListener("pointerdown", (e) => {
      e.preventDefault();
      window.getSelection?.()?.removeAllRanges();
      draggingChart = true;
      try {
        svgEl.setPointerCapture(e.pointerId);
      } catch {
        // Ignore synthetic PointerEvent without active OS pointer id
      }
      scrubChart(e.clientX);
    });
    svgEl.addEventListener("pointermove", (e) => {
      if (!draggingChart) return;
      e.preventDefault();
      scrubChart(e.clientX);
    });
    const stopChartDrag = (e: PointerEvent) => {
      if (!draggingChart) return;
      draggingChart = false;
      try {
        svgEl.releasePointerCapture(e.pointerId);
      } catch {
        // ignore
      }
    };
    svgEl.addEventListener("pointerup", stopChartDrag);
    svgEl.addEventListener("pointercancel", stopChartDrag);

    box.appendChild(svgWrap);
    return box;
  }

  private buildPassMetricsGrid(
    pass: GateCamEvidencePass,
    curFrame: GateCamEvidenceFrame | undefined,
    fps: number,
  ): HTMLElement {
    const wrap = document.createElement("div");
    wrap.className = "doc-gc-metrics-wrap";

    const grid = document.createElement("div");
    grid.className = "doc-gc-metrics";
    const frameMs = 1000 / Math.max(1, fps);
    const items: Array<{ label: string; val: string; sub: string; title: string; accent?: boolean }> = [
      {
        label: "RF Lap Time",
        val: typeof pass.lapRfSec === "number" && pass.lapRfSec > 0 ? `${pass.lapRfSec.toFixed(3)} s` : "Start Pass",
        sub: "SlapRF 5.8 GHz timer",
        title: "SlapRF 5.8 GHz Lap Duration",
      },
      {
        label: "Visual Lap Time",
        val: typeof pass.lapCamSec === "number" && pass.lapCamSec > 0 ? `${pass.lapCamSec.toFixed(3)} s` : "Start Pass",
        sub: `${Math.round(fps)} FPS gate camera`,
        title: "Optical Gate-Camera Lap Duration",
      },
      {
        label: "Lap Error (RF - Visual)",
        val: typeof pass.lapDeltaMs === "number" ? fmtSignedMs(pass.lapDeltaMs) : "Start Pass",
        sub: "Difference between RF and camera",
        title: "Lap Timing Error (Lap_RF - Lap_Visual)",
        accent: typeof pass.lapDeltaMs === "number",
      },
      {
        label: "Gate Crossing Bias",
        val: typeof pass.gateBiasMs === "number" ? fmtSignedMs(pass.gateBiasMs) : "-",
        sub:
          typeof pass.gateBiasMs === "number"
            ? `${(pass.gateBiasMs / frameMs).toFixed(1)} frames vs gate line`
            : "Single-pass offset",
        title: "Single-pass Gate Crossing Offset (t_RF - t_Visual)",
      },
    ];
    for (const item of items) {
      const cell = document.createElement("div");
      cell.className = "doc-gc-metric-cell" + (item.accent ? " is-accent" : "");
      cell.title = item.title;
      cell.innerHTML = `<span class="doc-gc-metric-k">${escapeHtml(item.label)}</span><span class="doc-gc-metric-v">${escapeHtml(item.val)}</span><span class="doc-gc-metric-sub">${escapeHtml(item.sub)}</span>`;
      grid.appendChild(cell);
    }
    wrap.appendChild(grid);

    const meta = document.createElement("div");
    meta.className = "doc-gc-pass-meta";
    meta.textContent = `Peak RSSI ${pass.peakRssiDbm.toFixed(1)} dBm · Track ${(pass.confidence * 100).toFixed(0)}%${curFrame ? ` · Rolling-shutter skew ${(curFrame.rollingShutterSkewNs / 1e6).toFixed(1)} ms` : ""}`;
    wrap.appendChild(meta);

    return wrap;
  }

  private buildPassTable(passes: GateCamEvidencePass[]): HTMLElement {
    const uniquePilots = new Set(passes.map((p) => p.callsign)).size;
    const multiPilot = uniquePilots > 1;
    const maxAbsDelta = Math.max(
      20,
      ...passes
        .filter((p) => typeof p.lapDeltaMs === "number")
        .map((p) => Math.abs(p.lapDeltaMs as number)),
    );

    const wrap = document.createElement("div");
    wrap.className = "doc-gc-table-wrap";

    const table = document.createElement("table");
    table.className = "doc-gc-table";
    table.innerHTML = `<thead><tr>
      <th>Pass</th>
      ${multiPilot ? "<th>Pilot</th>" : "<th>Time</th>"}
      <th>Lap</th>
      <th>RF Lap Time</th>
      <th>Visual Lap Time</th>
      <th>Lap Error (RF - Visual)</th>
      <th>Gate Crossing Bias</th>
      <th>Peak RSSI</th>
    </tr></thead>`;

    const tbody = document.createElement("tbody");
    for (const p of passes) {
      const tr = document.createElement("tr");
      if (p.passId === this.selectedPassId) {
        tr.className = "is-selected";
      }

      let deltaCellHtml = "-";
      if (typeof p.lapDeltaMs === "number") {
        const d = p.lapDeltaMs;
        const halfPct = Math.min(50, (Math.abs(d) / maxAbsDelta) * 50);
        const leftPct = d < 0 ? 50 - halfPct : 50;
        const cls = Math.abs(d) <= 15 ? "is-tight" : "";
        deltaCellHtml = `<div class="doc-gc-delta-cell">
          <span class="doc-gc-delta-val">${fmtSignedMs(d)}</span>
          <span class="doc-gc-delta-track" aria-hidden="true">
            <i class="doc-gc-delta-zero"></i>
            <b class="doc-gc-delta-bar ${cls}" style="left:${leftPct.toFixed(1)}%;width:${Math.max(2, halfPct).toFixed(1)}%"></b>
          </span>
        </div>`;
      }

      tr.innerHTML = `
        <td>#${p.passId}</td>
        ${multiPilot ? `<td>${escapeHtml(p.callsign)}</td>` : `<td class="is-mono">${escapeHtml(p.createdAt)}</td>`}
        <td>${p.lapNumber ? `Lap ${p.lapNumber}` : "Start"}</td>
        <td class="is-mono">${typeof p.lapRfSec === "number" && p.lapRfSec > 0 ? `${p.lapRfSec.toFixed(3)} s` : "-"}</td>
        <td class="is-mono">${typeof p.lapCamSec === "number" && p.lapCamSec > 0 ? `${p.lapCamSec.toFixed(3)} s` : "-"}</td>
        <td class="is-mono">${deltaCellHtml}</td>
        <td class="is-mono">${typeof p.gateBiasMs === "number" ? fmtSignedMs(p.gateBiasMs) : "-"}</td>
        <td class="is-mono">${p.peakRssiDbm.toFixed(1)} dBm</td>
      `;
      tr.addEventListener("click", () => {
        this.stopPlayback();
        this.selectedPassId = p.passId;
        if (this.activeDatasetIdx >= 0) {
          this.syncLocationUrl(this.activeDatasetIdx, p.passId, false);
        }
        this.selectCrossingFrameForPass(p);
        this.render();
      });
      tbody.appendChild(tr);
    }
    table.appendChild(tbody);
    wrap.appendChild(table);
    return wrap;
  }
}

function escapeHtml(s: string): string {
  return s
    .replace(/&/g, "&amp;")
    .replace(/</g, "&lt;")
    .replace(/>/g, "&gt;")
    .replace(/"/g, "&quot;");
}
