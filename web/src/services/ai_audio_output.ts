import { resolveBackendUrl } from "./capabilities";
import { FOLA_PIPER_VOICE_URI, ORUS_PIPER_VOICE_URI, PiperNeuralTts } from "./piper_tts";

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
  synthesizing: boolean;
}

const AI_SINK_STORAGE_KEY = "slaprf.ai.audio_sink.v1";
const ENVELOPE_HZ = 50;

type SetSinkIdAudioElement = HTMLAudioElement & {
  setSinkId?: (sinkId: string) => Promise<void>;
};

type SetSinkIdAudioContext = AudioContext & {
  setSinkId?: (sinkId: string) => Promise<void>;
};

interface FetchedTTSChunk {
  text: string;
  buf: ArrayBuffer | null;
  mimeType: string;
}

function supportsAudioSetSinkId(): boolean {
  if (typeof window !== "undefined") {
    const AudioCtx =
      window.AudioContext ||
      (window as unknown as { webkitAudioContext?: typeof AudioContext }).webkitAudioContext;
    if (AudioCtx && typeof (AudioCtx.prototype as { setSinkId?: unknown }).setSinkId === "function") {
      return true;
    }
  }
  if (typeof HTMLMediaElement === "undefined") return false;
  return typeof (HTMLMediaElement.prototype as { setSinkId?: unknown }).setSinkId === "function";
}

function isNativeHtmlMediaPlay(): boolean {
  if (typeof HTMLMediaElement === "undefined") return false;
  if (typeof HTMLMediaElement.prototype.play !== "function") return false;
  try {
    return Function.prototype.toString.call(HTMLMediaElement.prototype.play).includes("[native code]");
  } catch {
    return false;
  }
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

function cleanSpeechChunk(raw: string): string {
  return raw
    .replace(/```[\s\S]*?```/g, " ")
    .replace(/`([^`]+)`/g, "$1")
    .replace(/\*\*([^*]+)\*\*/g, "$1")
    .replace(/\*([^*]+)\*/g, "$1")
    .replace(/\[([^\]]+)\]\([^)]+\)/g, "$1")
    .replace(/^#+\s+/gm, "")
    .replace(/\s+/g, " ")
    .trim();
}

/**
 * Splits streaming assistant text into complete speakable sentences while preserving
 * decimal numbers (like `12.43s` or `v1.0`) so Sentence 1 begins synthesizing immediately
 * while the LLM is still streaming Sentence 2.
 */
export function extractCompletedSpeechSentences(
  rawText: string,
  alreadyConsumedChars: number,
  flushRemainder: boolean
): { sentences: string[]; nextConsumedChars: number } {
  const sentences: string[] = [];
  let cursor = Math.max(0, Math.min(alreadyConsumedChars, rawText.length));

  while (cursor < rawText.length) {
    // Skip leading whitespace
    while (cursor < rawText.length && /\s/.test(rawText[cursor])) {
      cursor++;
    }
    if (cursor >= rawText.length) break;

    let splitAt = -1;
    for (let i = cursor; i < rawText.length; i++) {
      const ch = rawText[i];
      const next = i + 1 < rawText.length ? rawText[i + 1] : "";
      const prev = i > 0 ? rawText[i - 1] : "";

      if (ch === "\n" && i - cursor >= 14) {
        splitAt = i + 1;
        break;
      }

      if (ch === "." || ch === "!" || ch === "?") {
        // Don't split inside decimals (`12.48`) or abbreviations without trailing whitespace
        if (ch === "." && /\d/.test(prev) && /\d/.test(next)) {
          continue;
        }
        if (/\s/.test(next) && i - cursor >= 12) {
          splitAt = i + 1;
          break;
        }
      }

      // Split long clauses at em-dash / colon / semicolon once >= 48 chars accumulated
      if ((ch === ";" || ch === ":" || ch === "—") && /\s/.test(next) && i - cursor >= 48) {
        splitAt = i + 1;
        break;
      }
    }

    if (splitAt < 0) {
      if (flushRemainder) {
        const tail = cleanSpeechChunk(rawText.slice(cursor));
        if (tail) {
          sentences.push(tail);
        }
        cursor = rawText.length;
      }
      break;
    }

    const piece = cleanSpeechChunk(rawText.slice(cursor, splitAt));
    cursor = splitAt;
    if (piece) {
      sentences.push(piece);
    }
  }

  return { sentences, nextConsumedChars: cursor };
}

/**
 * Dedicated audio output controller for the built-in AI Assistant.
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
  private synthesizing = false;

  private playbackCtx: SetSinkIdAudioContext | null = null;
  private activeSource: AudioBufferSourceNode | null = null;
  private activeSourceStartCtxTime = 0;
  private lastAppliedCtxSink: string | null = null;
  private audioEl: SetSinkIdAudioElement | null = null;
  private lastAppliedMediaSink: string | null = null;
  private activeBlobUrl = "";
  private activeAbort: AbortController | null = null;
  private activeEnvelope: Float32Array | null = null;
  private offlinePiper: PiperNeuralTts | null = null;
  private deviceListenerAttached = false;

  // Streaming sentence-pipeline state
  private streamAbort: AbortController | null = null;
  private streamConsumedChars = 0;
  private streamSpokenCharsTotal = 0;
  private streamQueue: Array<Promise<FetchedTTSChunk>> = [];
  private streamActive = false;
  private streamDraining = false;

  private readonly listeners = new Set<(snap: AIAudioOutputSnapshot) => void>();

  public get snapshot(): AIAudioOutputSnapshot {
    return {
      sinkSelectionSupported: supportsAudioSetSinkId(),
      devices: this.devices.map((d) => ({ ...d })),
      selectedSinkId: this.selectedSinkId,
      labelsUnlocked: this.labelsUnlocked,
      speaking: this.speaking,
      synthesizing: this.synthesizing,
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

  /**
   * Returns instantaneous normalized speech amplitude (`0..1`) at 60 FPS so the
   * AI Assistant orb pulses organically in sync with the spoken reply.
   */
  public getOutputLevel(): number {
    if (!this.speaking) return 0;
    if (this.activeEnvelope && this.playbackCtx && this.activeSource) {
      const elapsedSec = Math.max(0, this.playbackCtx.currentTime - this.activeSourceStartCtxTime);
      const idx = Math.floor(elapsedSec * ENVELOPE_HZ);
      if (idx >= 0 && idx < this.activeEnvelope.length) {
        return this.activeEnvelope[idx];
      }
    }
    if (this.activeEnvelope && this.audioEl && !this.audioEl.paused) {
      const idx = Math.floor((this.audioEl.currentTime || 0) * ENVELOPE_HZ);
      if (idx >= 0 && idx < this.activeEnvelope.length) {
        return this.activeEnvelope[idx];
      }
    }
    const t = (typeof performance !== "undefined" ? performance.now() : Date.now()) * 0.001;
    return 0.36 + 0.28 * Math.abs(Math.sin(t * 7.8)) + 0.16 * Math.abs(Math.sin(t * 13.3 + 1.1));
  }

  private ensurePlaybackContext(): SetSinkIdAudioContext | null {
    if (this.playbackCtx) return this.playbackCtx;
    if (typeof window === "undefined") return null;
    const AudioCtx =
      window.AudioContext ||
      (window as unknown as { webkitAudioContext?: typeof AudioContext }).webkitAudioContext;
    if (!AudioCtx) return null;
    try {
      this.playbackCtx = new AudioCtx() as SetSinkIdAudioContext;
      this.lastAppliedCtxSink = null;
      return this.playbackCtx;
    } catch {
      return null;
    }
  }

  /**
   * Pre-warms both the dedicated AI Assistant `AudioContext` (unlocking it inside the user's
   * microphone gesture so multi-sentence replies never hit autoplay blocks) and the backend
   * Edge Read-Aloud TLS+WebSocket connection.
   */
  public prewarm(): void {
    const ctx = this.ensurePlaybackContext();
    if (ctx) {
      if (ctx.state === "suspended") {
        void ctx.resume().catch(() => undefined);
      }
      void this.applySinkToActiveOutputs();
    }
    void fetch(resolveBackendUrl("/v1/ai/tts/prewarm"), { method: "POST" }).catch(() => undefined);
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
    if (
      this.playbackCtx &&
      typeof this.playbackCtx.setSinkId === "function" &&
      this.lastAppliedCtxSink !== sink
    ) {
      try {
        await this.playbackCtx.setSinkId(sink);
        this.lastAppliedCtxSink = sink;
      } catch {
        // Fallback to default output if selected headset disconnected mid-session
      }
    }
    if (
      this.audioEl &&
      typeof this.audioEl.setSinkId === "function" &&
      this.lastAppliedMediaSink !== sink
    ) {
      try {
        await this.audioEl.setSinkId(sink);
        this.lastAppliedMediaSink = sink;
      } catch {
        // Fallback to default output if selected headset disconnected mid-session
      }
    }
  }

  public stopSpeaking(): void {
    this.streamActive = false;
    this.streamQueue = [];
    this.streamConsumedChars = 0;
    this.streamSpokenCharsTotal = 0;
    if (this.streamAbort) {
      this.streamAbort.abort();
      this.streamAbort = null;
    }
    if (this.activeAbort) {
      this.activeAbort.abort();
      this.activeAbort = null;
    }
    this.activeEnvelope = null;
    if (this.activeSource) {
      const src = this.activeSource;
      this.activeSource = null;
      try {
        src.onended = null;
        src.stop();
        src.disconnect();
      } catch {
        // Ignore buffer source stop errors
      }
    }
    if (this.offlinePiper) {
      try {
        this.offlinePiper.stop();
      } catch {
        // Ignore offline Piper stop errors
      }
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
    const wasActive = this.speaking || this.synthesizing;
    this.speaking = false;
    this.synthesizing = false;
    if (wasActive) {
      this.emit();
    }
  }

  private markSpeechPlaybackStarted(): void {
    if (!this.speaking || this.synthesizing) {
      this.synthesizing = false;
      this.speaking = true;
      this.emit();
    }
  }

  /**
   * Starts a pipelined multi-sentence TTS stream so each sentence begins synthesizing
   * the instant its punctuation arrives rather than waiting for the full LLM turn to finish.
   */
  public beginSpeechStream(): void {
    this.stopSpeaking();
    this.streamActive = true;
    this.streamAbort = new AbortController();
    this.streamConsumedChars = 0;
    this.streamSpokenCharsTotal = 0;
    this.streamQueue = [];
  }

  public pushSpeechStreamText(accumulatedRawText: string): void {
    if (!this.streamActive || !this.streamAbort) return;
    if (this.streamSpokenCharsTotal >= 340) return;

    const { sentences, nextConsumedChars } = extractCompletedSpeechSentences(
      accumulatedRawText,
      this.streamConsumedChars,
      false
    );
    this.streamConsumedChars = nextConsumedChars;
    this.enqueueSpeechSentences(sentences, this.streamAbort.signal);
  }

  public finishSpeechStream(finalRawText: string): void {
    if (!this.streamActive || !this.streamAbort) return;
    if (this.streamSpokenCharsTotal < 340) {
      const { sentences, nextConsumedChars } = extractCompletedSpeechSentences(
        finalRawText,
        this.streamConsumedChars,
        true
      );
      this.streamConsumedChars = nextConsumedChars;
      this.enqueueSpeechSentences(sentences, this.streamAbort.signal);
    }
    this.streamActive = false;
  }

  private enqueueSpeechSentences(sentences: string[], signal: AbortSignal): void {
    if (sentences.length === 0 || signal.aborted) return;
    let pushed = 0;
    for (const s of sentences) {
      if (!s || this.streamSpokenCharsTotal >= 340) break;
      const budget = 360 - this.streamSpokenCharsTotal;
      const clipped = s.length > budget ? `${s.slice(0, budget)}...` : s;
      this.streamSpokenCharsTotal += clipped.length;
      // Launch TTS HTTP fetch immediately in parallel so sentence N+1 prefetches while sentence N plays!
      this.streamQueue.push(this.fetchTTSChunk(clipped, signal));
      pushed++;
    }
    if (pushed > 0 && !this.speaking && !this.synthesizing) {
      this.synthesizing = true;
      this.emit();
    }
    if (!this.streamDraining && this.streamQueue.length > 0) {
      void this.drainSpeechStreamQueue(signal);
    }
  }

  private async fetchTTSChunk(text: string, signal: AbortSignal): Promise<FetchedTTSChunk> {
    for (let attempt = 0; attempt < 2; attempt++) {
      if (signal.aborted) {
        return { text, buf: null, mimeType: "audio/mpeg" };
      }
      try {
        const res = await fetch(resolveBackendUrl("/v1/ai/tts"), {
          method: "POST",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify({ text }),
          signal,
        });
        if (signal.aborted) {
          return { text, buf: null, mimeType: "audio/mpeg" };
        }
        if (res.ok) {
          const buf = await res.arrayBuffer();
          if (!signal.aborted && buf.byteLength > 0) {
            return {
              text,
              buf,
              mimeType: res.headers.get("content-type") || "audio/mpeg",
            };
          }
        }
      } catch {
        // Retry once on transient network hiccup unless aborted
      }
      if (attempt === 0 && !signal.aborted && typeof window !== "undefined") {
        await new Promise<void>((resolve) => window.setTimeout(resolve, 140));
      }
    }
    return { text, buf: null, mimeType: "audio/mpeg" };
  }

  private async drainSpeechStreamQueue(signal: AbortSignal): Promise<void> {
    this.streamDraining = true;
    try {
      while (this.streamQueue.length > 0 && !signal.aborted) {
        if (!this.speaking && !this.synthesizing) {
          this.synthesizing = true;
          this.emit();
        }
        const nextPromise = this.streamQueue.shift()!;
        const chunk = await nextPromise;
        if (signal.aborted) break;

        if (chunk.buf && chunk.buf.byteLength > 0) {
          await this.playAudioBytes(chunk.buf, chunk.mimeType, signal);
        } else {
          await this.playOfflineFallback(chunk.text, signal).catch(() => undefined);
        }
      }
    } finally {
      this.streamDraining = false;
      if (!signal.aborted && this.streamQueue.length === 0 && !this.streamActive) {
        this.activeEnvelope = null;
        if (this.speaking || this.synthesizing) {
          this.synthesizing = false;
          this.speaking = false;
          this.emit();
        }
      }
    }
  }

  public async speak(text: string): Promise<void> {
    const clean = (text || "").trim();
    if (!clean) return;

    this.stopSpeaking();
    const abortCtrl = new AbortController();
    this.activeAbort = abortCtrl;
    this.synthesizing = true;
    this.speaking = false;
    this.emit();

    try {
      const chunk = await this.fetchTTSChunk(clean, abortCtrl.signal);
      if (abortCtrl.signal.aborted) return;

      if (chunk.buf && chunk.buf.byteLength > 0) {
        await this.playAudioBytes(chunk.buf, chunk.mimeType, abortCtrl.signal);
        return;
      }

      await this.playOfflineFallback(clean, abortCtrl.signal);
    } catch {
      if (!abortCtrl.signal.aborted) {
        await this.playOfflineFallback(clean, abortCtrl.signal).catch(() => undefined);
      }
    } finally {
      if (this.activeAbort === abortCtrl) {
        this.activeAbort = null;
        this.activeEnvelope = null;
        this.synthesizing = false;
        this.speaking = false;
        this.emit();
      }
    }
  }

  private computeAudioEnvelope(decoded: AudioBuffer): Float32Array | null {
    if (!decoded || decoded.length === 0) return null;
    const sr = decoded.sampleRate || 24000;
    const ch0 = decoded.getChannelData(0);
    const samplesPerBin = Math.max(1, Math.floor(sr / ENVELOPE_HZ));
    const bins = Math.ceil(ch0.length / samplesPerBin);
    const env = new Float32Array(bins);
    let peak = 0.04;
    for (let b = 0; b < bins; b++) {
      const start = b * samplesPerBin;
      const end = Math.min(ch0.length, start + samplesPerBin);
      let sumSq = 0;
      for (let i = start; i < end; i++) {
        sumSq += ch0[i] * ch0[i];
      }
      const rms = Math.sqrt(sumSq / Math.max(1, end - start));
      env[b] = rms;
      if (rms > peak) peak = rms;
    }
    for (let b = 0; b < bins; b++) {
      env[b] = Math.min(1, Math.pow(env[b] / peak, 0.72));
    }
    return env;
  }

  /**
   * Plays synthesized speech on `AiAudioOutputService`'s dedicated `AudioContext` (`playbackCtx`),
   * completely separate from `Announcer`'s `AudioContext` (`keepAwake`) and exempt from Chromium's
   * `HTMLMediaElement` `AudioFocusManager` / `MediaSession` preemption so countdown beeps, start
   * horns, gate pips, and PA callouts never interrupt or silence the AI Assistant (whether routed
   * to separate speakers/headphones or mixed concurrently on the same headphone).
   */
  private async playAudioBytes(buf: ArrayBuffer, mimeType: string, signal: AbortSignal): Promise<void> {
    if (signal.aborted) return;

    const rawCtx = isNativeHtmlMediaPlay() ? this.ensurePlaybackContext() : null;
    const ctx =
      rawCtx && (!this.resolveEffectiveSinkId() || typeof rawCtx.setSinkId === "function")
        ? rawCtx
        : null;
    if (ctx && buf.byteLength >= 32) {
      await this.applySinkToActiveOutputs();
      if (signal.aborted) return;

      let decoded: AudioBuffer | null = null;
      try {
        decoded = await ctx.decodeAudioData(buf.slice(0));
      } catch {
        decoded = null;
      }
      if (signal.aborted) return;

      if (decoded && decoded.length > 0) {
        if (ctx.state !== "running") {
          await Promise.race([
            ctx.resume().catch(() => undefined),
            new Promise<void>((r) => setTimeout(r, 50)),
          ]);
        }
        if (signal.aborted) return;

        if (ctx.state === "running") {
          this.activeEnvelope = this.computeAudioEnvelope(decoded);
          const src = ctx.createBufferSource();
          src.buffer = decoded;
          src.connect(ctx.destination);
          this.activeSource = src;
          this.activeSourceStartCtxTime = ctx.currentTime;
          this.markSpeechPlaybackStarted();
          const safetyMs = Math.max(250, Math.ceil((decoded.duration || 0.25) * 1000) + 250);

          await new Promise<void>((resolve) => {
            let settled = false;
            let safetyTimer = 0;
            const finish = () => {
              if (settled) return;
              settled = true;
              if (safetyTimer) {
                clearTimeout(safetyTimer);
                safetyTimer = 0;
              }
              signal.removeEventListener("abort", finish);
              src.onended = null;
              if (this.activeSource === src) {
                this.activeSource = null;
              }
              try {
                src.stop();
              } catch {
                // Already ended
              }
              try {
                src.disconnect();
              } catch {
                // Ignore disconnect errors
              }
              resolve();
            };
            src.onended = finish;
            signal.addEventListener("abort", finish, { once: true });
            safetyTimer = window.setTimeout(finish, safetyMs);
            try {
              src.start(0);
            } catch {
              finish();
            }
          });
          return;
        }
      }
    }

    await this.playAudioBytesViaMediaElementFallback(buf, mimeType, signal);
  }

  private async playAudioBytesViaMediaElementFallback(
    buf: ArrayBuffer,
    mimeType: string,
    signal: AbortSignal
  ): Promise<void> {
    if (typeof Audio === "undefined") {
      this.markSpeechPlaybackStarted();
      return;
    }
    if (!this.audioEl) {
      this.audioEl = new Audio() as SetSinkIdAudioElement;
      this.audioEl.preload = "auto";
      this.lastAppliedMediaSink = null;
    }
    await this.applySinkToActiveOutputs();
    if (signal.aborted) return;

    const blob = new Blob([buf], { type: mimeType });
    const url = URL.createObjectURL(blob);
    this.activeBlobUrl = url;
    const el = this.audioEl;
    el.src = url;

    await new Promise<void>((resolve) => {
      let settled = false;
      let started = false;
      const onStarted = () => {
        if (settled || started) return;
        started = true;
        el.removeEventListener("playing", onStarted);
        if (!signal.aborted) {
          this.markSpeechPlaybackStarted();
        }
      };
      const finish = () => {
        if (settled) return;
        settled = true;
        el.removeEventListener("playing", onStarted);
        el.removeEventListener("ended", finish);
        el.removeEventListener("error", finish);
        signal.removeEventListener("abort", finish);
        resolve();
      };
      el.addEventListener("playing", onStarted, { once: true });
      el.addEventListener("ended", finish, { once: true });
      el.addEventListener("error", finish, { once: true });
      signal.addEventListener("abort", finish, { once: true });
      const playPromise = el.play();
      if (playPromise && typeof playPromise.then === "function") {
        playPromise.then(onStarted, finish);
      } else {
        onStarted();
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

  private resolveDistinctOfflineVoiceUri(): string {
    // Always use a different voice from the active Race Announcer (`gate-timer.announcer`, default Orus)
    // so even when 100% offline at a field without internet, AI Assistant and Race Announcer never sound identical!
    let announcerVoice = ORUS_PIPER_VOICE_URI;
    try {
      const raw = typeof window !== "undefined" ? window.localStorage.getItem("gate-timer.announcer") : null;
      if (raw) {
        const parsed = JSON.parse(raw) as { voiceURI?: string };
        if (typeof parsed?.voiceURI === "string" && parsed.voiceURI.trim()) {
          announcerVoice = parsed.voiceURI.trim();
        }
      }
    } catch {
      // Ignore storage errors
    }
    return announcerVoice === FOLA_PIPER_VOICE_URI ? ORUS_PIPER_VOICE_URI : FOLA_PIPER_VOICE_URI;
  }

  private async playOfflineFallback(text: string, signal: AbortSignal): Promise<void> {
    if (signal.aborted || typeof window === "undefined") return;
    const ctx = this.ensurePlaybackContext();
    if (!ctx) {
      this.markSpeechPlaybackStarted();
      return;
    }
    await this.applySinkToActiveOutputs();
    if (ctx.state !== "running") {
      await Promise.race([
        ctx.resume().catch(() => undefined),
        new Promise<void>((r) => setTimeout(r, 50)),
      ]);
    }
    if (ctx.state !== "running") {
      this.markSpeechPlaybackStarted();
      return;
    }
    if (!this.offlinePiper) {
      this.offlinePiper = new PiperNeuralTts(() => undefined);
    }
    const distinctVoiceUri = this.resolveDistinctOfflineVoiceUri();
    if (!signal.aborted) {
      this.markSpeechPlaybackStarted();
      await this.offlinePiper.speak(text, distinctVoiceUri, 1.04, 0.95, ctx);
    }
  }
}

export const sharedAiAudioOutput = new AiAudioOutputService();
