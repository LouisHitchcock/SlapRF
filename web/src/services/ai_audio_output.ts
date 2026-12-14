import { resolveBackendUrl } from "./capabilities";
import { PIPER_VOICES, PiperNeuralTts } from "./piper_tts";

export interface AIAudioOutputDevice {
  deviceId: string;
  label: string;
}

export interface AIAudioOutputSnapshot {
  sinkSelectionSupported: boolean;
  devices: AIAudioOutputDevice[];
  selectedSinkId: string;
  labelsUnlocked: boolean;
  speaking: boolean;
}

const AI_SINK_STORAGE_KEY = "slaprf.ai.audio_sink.v1";

type SetSinkIdAudioElement = HTMLAudioElement & {
  setSinkId?: (sinkId: string) => Promise<void>;
};

type SetSinkIdAudioContext = AudioContext & {
  setSinkId?: (sinkId: string) => Promise<void>;
};

function supportsAudioSetSinkId(): boolean {
  if (typeof HTMLMediaElement === "undefined") return false;
  return typeof (HTMLMediaElement.prototype as { setSinkId?: unknown }).setSinkId === "function";
}

function readStoredSinkId(): string {
  if (typeof window === "undefined") return "";
  try {
    return (window.localStorage.getItem(AI_SINK_STORAGE_KEY) ?? "").trim();
  } catch {
    return "";
  }
}

function writeStoredSinkId(sinkId: string): void {
  if (typeof window === "undefined") return;
  try {
    if (!sinkId) {
      window.localStorage.removeItem(AI_SINK_STORAGE_KEY);
    } else {
      window.localStorage.setItem(AI_SINK_STORAGE_KEY, sinkId);
    }
  } catch {
    // Ignore storage errors
  }
}

/**
 * Dedicated audio output controller for the SlapRF In-App AI Assistant.
 *
 * Completely isolated from the PA `Announcer` (`announcer.ts`) so conversations with the AI
 * Assistant during an active race or practice route directly to the Race Director's chosen
 * headset (`setSinkId`) and never leak onto the flight-line PA speakers or interrupt lap callouts.
 */
export class AiAudioOutputService {
  private devices: AIAudioOutputDevice[] = [];
  private selectedSinkId = readStoredSinkId();
  private labelsUnlocked = false;
  private speaking = false;

  private audioEl: SetSinkIdAudioElement | null = null;
  private activeBlobUrl = "";
  private activeAbort: AbortController | null = null;
  private offlineCtx: SetSinkIdAudioContext | null = null;
  private offlinePiper: PiperNeuralTts | null = null;
  private deviceListenerAttached = false;
  private readonly listeners = new Set<(snap: AIAudioOutputSnapshot) => void>();

  public get snapshot(): AIAudioOutputSnapshot {
    return {
      sinkSelectionSupported: supportsAudioSetSinkId(),
      devices: this.devices.map((d) => ({ ...d })),
      selectedSinkId: this.selectedSinkId,
      labelsUnlocked: this.labelsUnlocked,
      speaking: this.speaking,
    };
  }

  public subscribe(fn: (snap: AIAudioOutputSnapshot) => void): () => void {
    this.listeners.add(fn);
    this.ensureDeviceChangeListener();
    return () => this.listeners.delete(fn);
  }

  private emit(): void {
    const snap = this.snapshot;
    for (const fn of this.listeners) {
      fn(snap);
    }
  }

  private ensureDeviceChangeListener(): void {
    if (this.deviceListenerAttached) return;
    if (typeof navigator === "undefined" || !navigator.mediaDevices?.addEventListener) return;
    this.deviceListenerAttached = true;
    navigator.mediaDevices.addEventListener("devicechange", () => {
      void this.refreshDevices(false);
    });
  }

  public async refreshDevices(unlockWithMicPrompt = false): Promise<AIAudioOutputSnapshot> {
    this.ensureDeviceChangeListener();
    if (typeof navigator === "undefined" || !navigator.mediaDevices?.enumerateDevices) {
      return this.snapshot;
    }

    if (unlockWithMicPrompt && navigator.mediaDevices.getUserMedia) {
      try {
        const stream = await navigator.mediaDevices.getUserMedia({ audio: true });
        for (const track of stream.getTracks()) {
          track.stop();
        }
      } catch {
        // User declined mic permission; continue with whatever outputs browser exposes
      }
    }

    try {
      const raw = await navigator.mediaDevices.enumerateDevices();
      const outs = raw.filter((d) => d.kind === "audiooutput");
      const seen = new Set<string>();
      const list: AIAudioOutputDevice[] = [];
      let anyLabel = false;
      let idx = 1;

      for (const d of outs) {
        const id = (d.deviceId || "").trim();
        if (id === "communications") continue;
        const normId = id === "default" ? "" : id;
        if (seen.has(normId)) continue;
        seen.add(normId);
        const cleanLabel = (d.label || "").trim();
        if (cleanLabel) {
          anyLabel = true;
        }
        const label =
          normId === ""
            ? cleanLabel
              ? cleanLabel.replace(/^Default\s*[-–:]\s*/i, "Default · ")
              : "System Default Output"
            : cleanLabel || `Audio Output ${idx}`;
        if (normId !== "") idx++;
        list.push({ deviceId: normId, label });
      }

      if (!seen.has("")) {
        list.unshift({ deviceId: "", label: "System Default Output" });
      }

      this.devices = list;
      this.labelsUnlocked = anyLabel;
      this.emit();
    } catch {
      // Ignore enumerateDevices failure on restricted environments
    }

    return this.snapshot;
  }

  public async setSelectedSinkId(sinkId: string): Promise<void> {
    const clean = (sinkId || "").trim();
    this.selectedSinkId = clean === "default" ? "" : clean;
    writeStoredSinkId(this.selectedSinkId);
    await this.applySinkToActiveOutputs();
    this.emit();
  }

  private resolveEffectiveSinkId(): string {
    if (!this.selectedSinkId) return "";
    if (this.devices.length > 0 && !this.devices.some((d) => d.deviceId === this.selectedSinkId)) {
      return "";
    }
    return this.selectedSinkId;
  }

  private async applySinkToActiveOutputs(): Promise<void> {
    if (!supportsAudioSetSinkId()) return;
    const sink = this.resolveEffectiveSinkId();
    if (this.audioEl && typeof this.audioEl.setSinkId === "function") {
      try {
        await this.audioEl.setSinkId(sink);
      } catch {
        // Fallback to default output if selected headset disconnected mid-session
      }
    }
    if (this.offlineCtx && typeof this.offlineCtx.setSinkId === "function") {
      try {
        await this.offlineCtx.setSinkId(sink);
      } catch {
        // Fallback to default output
      }
    }
  }

  public stopSpeaking(): void {
    if (this.activeAbort) {
      this.activeAbort.abort();
      this.activeAbort = null;
    }
    if (this.audioEl) {
      try {
        this.audioEl.pause();
        this.audioEl.removeAttribute("src");
        this.audioEl.load?.();
      } catch {
        // Ignore media element reset errors
      }
    }
    if (this.activeBlobUrl) {
      try {
        URL.revokeObjectURL(this.activeBlobUrl);
      } catch {
        // Ignore
      }
      this.activeBlobUrl = "";
    }
    if (this.speaking) {
      this.speaking = false;
      this.emit();
    }
  }

  public async speak(text: string): Promise<void> {
    const clean = (text || "").trim();
    if (!clean) return;

    this.stopSpeaking();
    const abortCtrl = new AbortController();
    this.activeAbort = abortCtrl;
    this.speaking = true;
    this.emit();

    try {
      const res = await fetch(resolveBackendUrl("/v1/ai/tts"), {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ text: clean }),
        signal: abortCtrl.signal,
      });

      if (abortCtrl.signal.aborted) return;

      if (res.ok) {
        const buf = await res.arrayBuffer();
        if (abortCtrl.signal.aborted || buf.byteLength === 0) return;
        await this.playAudioBytes(buf, res.headers.get("content-type") || "audio/mpeg", abortCtrl.signal);
        return;
      }

      // Offline field fallback: synthesize locally via isolated Piper ONNX AudioContext routed to selected headset sink
      await this.playOfflineFallback(clean, abortCtrl.signal);
    } catch {
      if (!abortCtrl.signal.aborted) {
        await this.playOfflineFallback(clean, abortCtrl.signal).catch(() => undefined);
      }
    } finally {
      if (this.activeAbort === abortCtrl) {
        this.activeAbort = null;
        this.speaking = false;
        this.emit();
      }
    }
  }

  private async playAudioBytes(buf: ArrayBuffer, mimeType: string, signal: AbortSignal): Promise<void> {
    if (typeof Audio === "undefined") return;
    if (!this.audioEl) {
      this.audioEl = new Audio() as SetSinkIdAudioElement;
      this.audioEl.preload = "auto";
    }
    await this.applySinkToActiveOutputs();
    if (signal.aborted) return;

    const blob = new Blob([buf], { type: mimeType });
    const url = URL.createObjectURL(blob);
    this.activeBlobUrl = url;
    const el = this.audioEl;
    el.src = url;

    await new Promise<void>((resolve) => {
      const finish = () => {
        el.removeEventListener("ended", finish);
        el.removeEventListener("error", finish);
        signal.removeEventListener("abort", finish);
        resolve();
      };
      el.addEventListener("ended", finish, { once: true });
      el.addEventListener("error", finish, { once: true });
      signal.addEventListener("abort", finish, { once: true });
      const playPromise = el.play();
      if (playPromise && typeof playPromise.catch === "function") {
        playPromise.catch(finish);
      }
    });

    if (this.activeBlobUrl === url) {
      try {
        URL.revokeObjectURL(url);
      } catch {
        // Ignore
      }
      this.activeBlobUrl = "";
    }
  }

  private async playOfflineFallback(text: string, signal: AbortSignal): Promise<void> {
    if (signal.aborted || typeof window === "undefined") return;
    const AudioCtx =
      window.AudioContext ||
      (window as unknown as { webkitAudioContext?: typeof AudioContext }).webkitAudioContext;
    if (!AudioCtx) return;

    if (!this.offlineCtx) {
      this.offlineCtx = new AudioCtx() as SetSinkIdAudioContext;
    }
    await this.applySinkToActiveOutputs();
    if (this.offlineCtx.state === "suspended") {
      await this.offlineCtx.resume().catch(() => undefined);
    }
    if (!this.offlinePiper) {
      this.offlinePiper = new PiperNeuralTts(() => undefined);
    }
    const defaultVoiceUri = PIPER_VOICES[0]?.uri || "piper:en_US-lessac-medium";
    if (!signal.aborted) {
      await this.offlinePiper.speak(text, defaultVoiceUri, 1.05, 0.95, this.offlineCtx);
    }
  }
}

export const sharedAiAudioOutput = new AiAudioOutputService();
