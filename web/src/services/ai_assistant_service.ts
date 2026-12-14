import { getAndroidBridge, isIosHostApp } from "../core/android_bridge";
import {
  AIAudioOutputDevice,
  AIAudioOutputSnapshot,
  AiAudioOutputService,
  sharedAiAudioOutput,
} from "./ai_audio_output";
import {
  capabilitiesSnapshot,
  isServerDisconnectedLockout,
  resolveBackendUrl,
  subscribeCapabilities,
} from "./capabilities";
import { getLatestUIViewContext } from "./ui_context_tracker";

export type { AIAudioOutputDevice, AIAudioOutputSnapshot };

export function isMobileClientRuntime(): boolean {
  if (getAndroidBridge() || isIosHostApp()) {
    return true;
  }
  if (typeof navigator !== "undefined") {
    const ua = navigator.userAgent || "";
    const isIpadDesktopUA =
      navigator.platform === "MacIntel" && (navigator.maxTouchPoints ?? 0) > 1;
    if (/\b(Android|iPhone|iPad|iPod|Mobile)\b/i.test(ua) || isIpadDesktopUA) {
      return true;
    }
  }
  return false;
}

export function isDesktopMcpSupported(): boolean {
  if (isMobileClientRuntime()) {
    return false;
  }
  const caps = capabilitiesSnapshot();
  return Boolean(caps.portable && caps.mcpEndpoint !== false);
}

export type AIProviderID = "antigravity" | "claude" | "codex";
export type AIEffortLevel = "low" | "medium" | "high" | "xhigh" | "max";

export interface AIModelOption {
  id: string;
  label: string;
  description?: string;
}

export interface AIProviderSettings {
  model?: string;
  effort?: AIEffortLevel;
  fallbackModel?: string;
}

export interface AIProviderInfo {
  id: AIProviderID;
  name: string;
  binaryName: string;
  installed: boolean;
  loggedIn: boolean;
  account?: string;
  binaryPath?: string;
  version?: string;
  detail: string;
  models?: AIModelOption[];
  efforts?: AIEffortLevel[];
  fallbackModels?: AIModelOption[];
}

export interface AIAssistantConfig {
  enabled: boolean;
  provider: AIProviderID;
  model?: string;
  effort?: AIEffortLevel;
  speakReplies: boolean;
  providerSettings?: Partial<Record<AIProviderID, AIProviderSettings>>;
}

export interface AIAssistantStatusResponse {
  supported: boolean;
  available?: boolean;
  config: AIAssistantConfig;
  providers: AIProviderInfo[];
  activeConversationId?: string;
  busy: boolean;
}

export interface AIChatToolCall {
  id: string;
  tool: string;
  args?: unknown;
  done: boolean;
  durationMs?: number;
}

export interface AIChatMessage {
  id: string;
  role: "user" | "assistant";
  text: string;
  viaVoice?: boolean;
  provider?: AIProviderID;
  tools: AIChatToolCall[];
  streaming?: boolean;
  error?: string;
  durationMs?: number;
}

export interface AIAssistantSnapshot {
  supported: boolean;
  available: boolean;
  /** True when the Settings -> AI Assistant section should be shown (either >=1 provider signed in, or user just signed out during this session so they can sign back in). */
  settingsAvailable: boolean;
  loaded: boolean;
  config: AIAssistantConfig;
  providers: AIProviderInfo[];
  activeConversationId: string;
  busy: boolean;
  drawerOpen: boolean;
  messages: AIChatMessage[];
  voiceSupported: boolean;
  listening: boolean;
  holdToTalk: boolean;
  interimTranscript: string;
  voiceError: string;
  audioOutput: AIAudioOutputSnapshot;
  loggingInProvider: AIProviderID | null;
  loggingOutProvider: AIProviderID | null;
}

export interface VoiceSessionFinishPolicy {
  autoSend?: boolean;
  viaVoice?: boolean;
  prefixText?: string;
  fallbackText?: string;
  capturedInterim?: string;
  onFinalText?: (finalText: string) => void;
}

interface SpeechRecognitionAlternativeLike {
  transcript: string;
}

interface SpeechRecognitionResultLike {
  readonly isFinal: boolean;
  readonly length: number;
  [index: number]: SpeechRecognitionAlternativeLike;
}

interface SpeechRecognitionEventLike {
  readonly resultIndex: number;
  readonly results: {
    readonly length: number;
    [index: number]: SpeechRecognitionResultLike;
  };
}

interface SpeechRecognitionErrorEventLike {
  readonly error: string;
}

interface SpeechRecognitionLike {
  lang: string;
  continuous: boolean;
  interimResults: boolean;
  maxAlternatives: number;
  onresult: ((ev: SpeechRecognitionEventLike) => void) | null;
  onerror: ((ev: SpeechRecognitionErrorEventLike) => void) | null;
  onend: (() => void) | null;
  start(): void;
  stop(): void;
  abort(): void;
}

type SpeechRecognitionCtor = new () => SpeechRecognitionLike;

function getSpeechRecognitionCtor(): SpeechRecognitionCtor | null {
  if (typeof window === "undefined") return null;
  const w = window as unknown as {
    SpeechRecognition?: SpeechRecognitionCtor;
    webkitSpeechRecognition?: SpeechRecognitionCtor;
  };
  return w.SpeechRecognition ?? w.webkitSpeechRecognition ?? null;
}

export function stripMarkdownForSpeech(raw: string): string {
  const cleaned = raw
    .replace(/```[\s\S]*?```/g, " ")
    .replace(/`([^`]+)`/g, "$1")
    .replace(/\*\*([^*]+)\*\*/g, "$1")
    .replace(/\*([^*]+)\*/g, "$1")
    .replace(/\[([^\]]+)\]\([^)]+\)/g, "$1")
    .replace(/^#+\s+/gm, "")
    .replace(/\s+/g, " ")
    .trim();
  if (cleaned.length <= 280) return cleaned;
  const clipped = cleaned.slice(0, 280);
  const lastPeriod = Math.max(clipped.lastIndexOf(". "), clipped.lastIndexOf("! "), clipped.lastIndexOf("? "));
  return lastPeriod > 80 ? clipped.slice(0, lastPeriod + 1) : `${clipped}...`;
}

type Listener = (snap: AIAssistantSnapshot) => void;

function normalizeEffortLevel(raw: unknown): AIEffortLevel {
  if (raw === "medium" || raw === "high" || raw === "xhigh" || raw === "max") {
    return raw;
  }
  return "low";
}

const DEFAULT_CONFIG: AIAssistantConfig = {
  enabled: false,
  provider: "antigravity",
  effort: "low",
  speakReplies: true,
  providerSettings: {
    antigravity: { effort: "low" },
    claude: { effort: "low" },
    codex: { effort: "low" },
  },
};

let nextMsgSeq = 1;

export class AiAssistantService {
  public readonly audioOutput: AiAudioOutputService;
  private serverSupported = false;
  private loaded = false;
  private config: AIAssistantConfig = { ...DEFAULT_CONFIG };
  private providers: AIProviderInfo[] = [];
  private activeConversationId = "";
  private serverBusy = false;
  private clientStreaming = false;
  private drawerOpen = false;
  private messages: AIChatMessage[] = [];
  private listening = false;
  private holdToTalk = false;
  private interimTranscript = "";
  private voiceError = "";
  private loggingInProvider: AIProviderID | null = null;
  private loggingOutProvider: AIProviderID | null = null;
  private signedOutInSession = false;
  private loginPollTimer: number | null = null;

  private syncedOnce = false;
  private focusListenersBound = false;
  private lastFocusRefreshAt = 0;
  private lastWorkerPrewarmAt = 0;
  private activeAbort: AbortController | null = null;
  private recognition: SpeechRecognitionLike | null = null;
  private replySpeaker: ((phrase: string) => void) | null = null;

  // Live microphone analyser for 60 FPS WebGL orb & waveform visualizer
  private micStream: MediaStream | null = null;
  private micAudioCtx: AudioContext | null = null;
  private micAnalyser: AnalyserNode | null = null;
  private micFreqBuf: Uint8Array<ArrayBuffer> | null = null;
  private micTimeBuf: Uint8Array<ArrayBuffer> | null = null;
  private micSessionSeq = 0;
  private lastTranscriptPulseAt = 0;

  private readonly listeners = new Set<Listener>();

  constructor(audioOutput: AiAudioOutputService = sharedAiAudioOutput) {
    this.audioOutput = audioOutput;
    this.audioOutput.subscribe(() => {
      this.emit();
    });
    subscribeCapabilities(() => {
      this.syncedOnce = false;
      if (!this.isRuntimeEligible()) {
        this.drawerOpen = false;
        this.stopVoiceListening();
        this.audioOutput.stopSpeaking();
      }
      void this.syncFromServer(false);
    });
  }

  public isRuntimeEligible(): boolean {
    if (isMobileClientRuntime()) {
      return false;
    }
    const caps = capabilitiesSnapshot();
    return Boolean(caps.portable && !isServerDisconnectedLockout());
  }

  public isVoiceSupported(): boolean {
    return Boolean(getSpeechRecognitionCtor());
  }

  public registerReplySpeaker(fn: ((phrase: string) => void) | null): void {
    this.replySpeaker = fn;
  }

  /**
   * Samples live microphone RMS energy (`0..1`) at 60 FPS while listening,
   * blending real Web Audio `AnalyserNode` levels with transcript cadence pulses.
   */
  public getMicLevel(): number {
    if (!this.listening) return 0;
    const now = typeof performance !== "undefined" ? performance.now() : Date.now();
    let level = 0;

    if (this.micAnalyser && this.micTimeBuf) {
      this.micAnalyser.getByteTimeDomainData(this.micTimeBuf);
      let sumSq = 0;
      for (let i = 0; i < this.micTimeBuf.length; i++) {
        const centered = (this.micTimeBuf[i] - 128) / 128;
        sumSq += centered * centered;
      }
      const rms = Math.sqrt(sumSq / this.micTimeBuf.length);
      level = Math.min(1, Math.pow(rms * 5.2, 0.78));
    }

    const sinceWordMs = now - this.lastTranscriptPulseAt;
    if (sinceWordMs >= 0 && sinceWordMs < 360) {
      const decay = 1 - sinceWordMs / 360;
      const pulse = decay * (0.45 + 0.3 * Math.abs(Math.sin(now * 0.022)));
      if (pulse > level) level = pulse;
    }

    return Math.max(0.08, level);
  }

  /**
   * Populates `bars` (`0..1` per bar) with real-time speech-band frequency bars
   * for the floating Push-to-Talk live transcription waveform pill.
   */
  public sampleMicWaveformBars(bars: Float32Array): void {
    const n = bars.length;
    if (n === 0) return;
    if (!this.listening) {
      bars.fill(0.08);
      return;
    }

    const now = (typeof performance !== "undefined" ? performance.now() : Date.now()) * 0.001;
    if (this.micAnalyser && this.micFreqBuf) {
      this.micAnalyser.getByteFrequencyData(this.micFreqBuf);
      // Focus on human speech bands (~120 Hz .. 4.2 kHz -> lower 45% of bins)
      const usableBins = Math.max(n, Math.floor(this.micFreqBuf.length * 0.46));
      let anyEnergy = false;
      for (let i = 0; i < n; i++) {
        // Mirror outward from center so vocal fundamental sits prominently in the middle
        const distFromCenter = Math.abs(i - (n - 1) / 2) / Math.max(1, (n - 1) / 2);
        const binIdx = Math.min(
          usableBins - 1,
          Math.floor(distFromCenter * (usableBins - 1) * 0.85) + 1
        );
        const raw = this.micFreqBuf[binIdx] / 255;
        const shaped = Math.min(1, Math.pow(raw * 1.45, 0.82));
        if (shaped > 0.06) anyEnergy = true;
        bars[i] = Math.max(0.1, shaped);
      }
      if (anyEnergy) return;
    }

    // Fallback animated ambient/transcript waveform when browser hasn't attached raw getUserMedia stream yet
    const base = this.getMicLevel();
    for (let i = 0; i < n; i++) {
      const centerWeight = 1 - 0.55 * Math.abs(i - (n - 1) / 2) / Math.max(1, (n - 1) / 2);
      const wave =
        0.5 +
        0.32 * Math.sin(now * 8.4 + i * 0.62) +
        0.18 * Math.cos(now * 13.1 - i * 0.95);
      bars[i] = Math.min(1, Math.max(0.1, base * centerWeight * (0.55 + 0.75 * wave)));
    }
  }

  public get snapshot(): AIAssistantSnapshot {
    const eligible = this.isRuntimeEligible();
    const supported = eligible && this.serverSupported;
    const anyInstalled = this.providers.some((p) => p.installed);
    const available = supported && this.providers.some((p) => p.installed && p.loggedIn);
    const settingsAvailable =
      available || (supported && this.signedOutInSession && anyInstalled);
    return {
      supported,
      available,
      settingsAvailable,
      loaded: this.loaded,
      config: { ...this.config },
      providers: this.providers.map((p) => ({ ...p })),
      activeConversationId: this.activeConversationId,
      busy: this.clientStreaming || this.serverBusy,
      drawerOpen: available && this.config.enabled && this.drawerOpen,
      messages: this.messages,
      voiceSupported: this.isVoiceSupported(),
      listening: this.listening,
      holdToTalk: this.holdToTalk,
      interimTranscript: this.interimTranscript,
      voiceError: this.voiceError,
      audioOutput: this.audioOutput.snapshot,
      loggingInProvider: this.loggingInProvider,
      loggingOutProvider: this.loggingOutProvider,
    };
  }

  public subscribe(fn: Listener): () => void {
    this.listeners.add(fn);
    return () => this.listeners.delete(fn);
  }

  public start(): void {
    this.bindWindowFocusListeners();
    void this.syncFromServer(false);
  }

  private bindWindowFocusListeners(): void {
    if (this.focusListenersBound || typeof window === "undefined") return;
    this.focusListenersBound = true;
    const onResume = () => {
      if (typeof document !== "undefined" && document.visibilityState === "hidden") {
        return;
      }
      const now = Date.now();
      if (now - this.lastFocusRefreshAt < 2500) return;
      this.lastFocusRefreshAt = now;
      if (this.isRuntimeEligible()) {
        void this.refreshNow(false);
      }
    };
    window.addEventListener("focus", onResume);
    if (typeof document !== "undefined") {
      document.addEventListener("visibilitychange", onResume);
    }
  }

  public async refreshNow(rescanBinaries = false): Promise<void> {
    this.syncedOnce = false;
    await this.syncFromServer(rescanBinaries);
  }

  public prewarmWorker(): void {
    if (!this.isRuntimeEligible()) return;
    const now = Date.now();
    if (now - this.lastWorkerPrewarmAt < 4000) return;
    this.lastWorkerPrewarmAt = now;
    void fetch(resolveBackendUrl("/v1/ai/prewarm"), { method: "POST" }).catch(() => undefined);
  }

  public openDrawer(opts?: { startVoice?: boolean }): void {
    const snap = this.snapshot;
    if (!snap.available || !snap.config.enabled) return;
    this.drawerOpen = true;
    this.voiceError = "";
    this.emit();
    this.prewarmWorker();
    void this.audioOutput.refreshDevices(false);
    if (opts?.startVoice) {
      this.startVoiceListening();
    }
  }

  public closeDrawer(): void {
    if (!this.drawerOpen) return;
    this.drawerOpen = false;
    this.emit();
  }

  public toggleDrawer(): void {
    if (this.drawerOpen) {
      this.closeDrawer();
    } else {
      this.openDrawer();
    }
  }

  public getProviderSettings(provider: AIProviderID): AIProviderSettings {
    const ps = this.config.providerSettings?.[provider];
    return {
      model: ps?.model ?? (this.config.provider === provider ? this.config.model ?? "" : ""),
      effort: normalizeEffortLevel(
        ps?.effort ?? (this.config.provider === provider ? this.config.effort : "low")
      ),
      fallbackModel: ps?.fallbackModel ?? "",
    };
  }

  public async updateProviderSettings(
    provider: AIProviderID,
    patch: AIProviderSettings
  ): Promise<void> {
    const current = this.getProviderSettings(provider);
    const merged: AIProviderSettings = { ...current, ...patch };
    await this.updateConfig({
      providerSettings: {
        ...(this.config.providerSettings ?? {}),
        [provider]: merged,
      },
    });
  }

  public async startProviderLogin(provider: AIProviderID): Promise<void> {
    if (!this.isRuntimeEligible()) return;
    this.stopLoginPoll();
    this.loggingInProvider = provider;
    this.emit();
    try {
      const res = await fetch(resolveBackendUrl(`/v1/ai/providers/${provider}:login`), {
        method: "POST",
      });
      if (!res.ok) {
        this.loggingInProvider = null;
        this.emit();
        return;
      }
      const data = (await res.json()) as { loggedIn?: boolean; authUrl?: string };
      if (data.loggedIn) {
        this.loggingInProvider = null;
        await this.refreshNow(true);
        return;
      }
      // Poll `/v1/ai/status?refresh=1` every 2s for up to 60s until interactive browser OAuth completes
      if (typeof window !== "undefined") {
        let attempts = 0;
        const poll = async () => {
          attempts++;
          await this.refreshNow(true);
          const nowLoggedIn = this.providers.some((p) => p.id === provider && p.loggedIn);
          if (nowLoggedIn) {
            this.stopLoginPoll();
            this.loggingInProvider = null;
            // Automatically switch to the newly signed-in provider if the current provider isn't signed in
            const activeOk = this.providers.some(
              (p) => p.id === this.config.provider && p.loggedIn
            );
            if (!activeOk) {
              await this.updateConfig({ provider, enabled: true });
            } else {
              this.emit();
            }
            return;
          }
          if (attempts >= 30 || this.loggingInProvider !== provider) {
            this.stopLoginPoll();
            this.loggingInProvider = null;
            this.emit();
            return;
          }
          this.loginPollTimer = window.setTimeout(() => void poll(), 2000);
        };
        this.loginPollTimer = window.setTimeout(() => void poll(), 2000);
      }
    } catch {
      this.loggingInProvider = null;
      this.emit();
    }
  }

  private stopLoginPoll(): void {
    if (this.loginPollTimer !== null && typeof window !== "undefined") {
      window.clearTimeout(this.loginPollTimer);
    }
    this.loginPollTimer = null;
  }

  public async logoutProvider(provider: AIProviderID): Promise<void> {
    if (!this.isRuntimeEligible() || this.loggingOutProvider) return;
    this.stopLoginPoll();
    if (this.loggingInProvider === provider) {
      this.loggingInProvider = null;
    }
    if (this.config.provider === provider) {
      this.cancelActive();
    }
    this.loggingOutProvider = provider;
    this.emit();
    try {
      const res = await fetch(resolveBackendUrl(`/v1/ai/providers/${provider}:logout`), {
        method: "POST",
      });
      if (!res.ok) {
        return;
      }
      this.signedOutInSession = true;
      const data = (await res.json()) as AIAssistantStatusResponse;
      this.applyServerStatus(data);
    } catch {
      // Ignore transient network error
    } finally {
      this.loggingOutProvider = null;
      this.emit();
    }
  }

  public async updateConfig(patch: Partial<AIAssistantConfig>): Promise<void> {
    if (!this.isRuntimeEligible()) return;
    const prev: AIAssistantConfig = {
      ...this.config,
      providerSettings: this.config.providerSettings ? { ...this.config.providerSettings } : undefined,
    };
    const nextProviderSettings = patch.providerSettings
      ? { ...(this.config.providerSettings ?? {}), ...patch.providerSettings }
      : this.config.providerSettings;
    this.config = {
      ...this.config,
      ...patch,
      providerSettings: nextProviderSettings,
    };
    if (patch.enabled === false) {
      this.drawerOpen = false;
      this.stopVoiceListening();
      this.audioOutput.stopSpeaking();
    }
    this.emit();
    try {
      const res = await fetch(resolveBackendUrl("/v1/ai/config"), {
        method: "PUT",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify(patch),
      });
      if (!res.ok) {
        this.config = prev;
        this.emit();
        return;
      }
      const data = (await res.json()) as AIAssistantStatusResponse;
      this.applyServerStatus(data);
    } catch {
      this.config = prev;
      this.emit();
    }
  }

  public async resetChat(): Promise<void> {
    this.cancelActive();
    this.messages = [];
    this.activeConversationId = "";
    this.voiceError = "";
    this.emit();
    if (!this.isRuntimeEligible()) return;
    try {
      const res = await fetch(resolveBackendUrl("/v1/ai:reset"), {
        method: "POST",
      });
      if (res.ok) {
        const data = (await res.json()) as AIAssistantStatusResponse;
        this.applyServerStatus(data);
      }
    } catch {
      // Ignore transient network error
    }
  }

  public cancelActive(): void {
    this.stopVoiceListening();
    this.audioOutput.stopSpeaking();
    if (this.activeAbort) {
      this.activeAbort.abort();
      this.activeAbort = null;
    }
    if (this.clientStreaming) {
      this.clientStreaming = false;
      const last = this.messages[this.messages.length - 1];
      if (last && last.role === "assistant" && last.streaming) {
        last.streaming = false;
        if (!last.text && !last.error) {
          last.error = "Cancelled.";
        }
      }
      this.emit();
    }
    if (this.isRuntimeEligible()) {
      void fetch(resolveBackendUrl("/v1/ai:cancel"), { method: "POST" }).catch(() => undefined);
    }
  }

  public toggleVoiceListening(): void {
    if (this.listening) {
      this.finishVoiceListening();
    } else {
      this.startVoiceListening();
    }
  }

  private startMicAnalyser(): void {
    this.stopMicAnalyser();
    if (typeof window === "undefined" || typeof navigator === "undefined") return;
    if (!navigator.mediaDevices?.getUserMedia) return;
    const AudioCtx =
      window.AudioContext ||
      (window as unknown as { webkitAudioContext?: typeof AudioContext }).webkitAudioContext;
    if (!AudioCtx) return;

    const seq = ++this.micSessionSeq;
    void navigator.mediaDevices
      .getUserMedia({
        audio: {
          echoCancellation: true,
          noiseSuppression: true,
          autoGainControl: true,
        },
      })
      .then(async (stream) => {
        if (seq !== this.micSessionSeq || !this.listening) {
          for (const t of stream.getTracks()) t.stop();
          return;
        }
        this.micStream = stream;
        const ctx = new AudioCtx();
        this.micAudioCtx = ctx;
        if (ctx.state === "suspended") {
          await ctx.resume().catch(() => undefined);
        }
        const source = ctx.createMediaStreamSource(stream);
        const analyser = ctx.createAnalyser();
        analyser.fftSize = 128;
        analyser.smoothingTimeConstant = 0.72;
        source.connect(analyser);
        this.micAnalyser = analyser;
        this.micFreqBuf = new Uint8Array(analyser.frequencyBinCount);
        this.micTimeBuf = new Uint8Array(analyser.fftSize);
      })
      .catch(() => {
        // SpeechRecognition still runs cleanly even if raw getUserMedia stream isn't attached
      });
  }

  private stopMicAnalyser(): void {
    this.micSessionSeq++;
    this.micAnalyser = null;
    this.micFreqBuf = null;
    this.micTimeBuf = null;
    if (this.micStream) {
      for (const track of this.micStream.getTracks()) {
        try {
          track.stop();
        } catch {
          // Ignore
        }
      }
      this.micStream = null;
    }
    if (this.micAudioCtx) {
      const ctx = this.micAudioCtx;
      this.micAudioCtx = null;
      void ctx.close().catch(() => undefined);
    }
  }

  private userRequestedVoiceStop = false;
  private voiceFinishPolicy: VoiceSessionFinishPolicy = { autoSend: true, viaVoice: true };
  private voiceStopSafetyTimer: number | null = null;
  private activeVoiceFinalizer: (() => void) | null = null;

  private clearVoiceStopSafetyTimer(): void {
    if (this.voiceStopSafetyTimer !== null && typeof window !== "undefined") {
      window.clearTimeout(this.voiceStopSafetyTimer);
    }
    this.voiceStopSafetyTimer = null;
  }

  private autoSelectRaceVisualNodesIfPrompted(): void {
    if (typeof document === "undefined") return;
    const wizard = document.querySelector<HTMLElement>("[data-setup-view-wizard]");
    if (!wizard) return;
    const graphBtn = wizard.querySelector<HTMLElement>('[data-pick-setup-view="graph"]');
    graphBtn?.click();
    const confirmBtn = wizard.querySelector<HTMLElement>("[data-setup-view-confirm]");
    confirmBtn?.click();
  }

  public setActiveVoiceSessionPolicy(patch: VoiceSessionFinishPolicy): void {
    this.voiceFinishPolicy = { ...this.voiceFinishPolicy, ...patch };
  }

  public startVoiceListening(opts?: { holdToTalk?: boolean } & VoiceSessionFinishPolicy): void {
    const Ctor = getSpeechRecognitionCtor();
    if (!Ctor) {
      this.voiceError = "Browser voice input is not available in this browser.";
      this.emit();
      return;
    }
    if (this.clientStreaming) {
      return;
    }
    this.stopVoiceListening();
    this.audioOutput.stopSpeaking();
    this.autoSelectRaceVisualNodesIfPrompted();
    const autoSendDefault = opts?.autoSend ?? true;
    const viaVoiceDefault = opts?.viaVoice ?? autoSendDefault;
    this.prewarmWorker();
    if (viaVoiceDefault && this.config.speakReplies) {
      this.audioOutput.prewarm();
    }
    this.voiceError = "";
    this.interimTranscript = "";
    this.holdToTalk = Boolean(opts?.holdToTalk);
    this.userRequestedVoiceStop = false;
    this.voiceFinishPolicy = {
      autoSend: autoSendDefault,
      viaVoice: viaVoiceDefault,
      prefixText: opts?.prefixText,
      fallbackText: opts?.fallbackText,
      capturedInterim: opts?.capturedInterim,
      onFinalText: opts?.onFinalText,
    };
    void this.audioOutput.refreshDevices(false);

    let rec: SpeechRecognitionLike;
    try {
      rec = new Ctor();
    } catch {
      this.voiceError = "Unable to start microphone speech recognition.";
      this.emit();
      return;
    }

    rec.lang = (typeof navigator !== "undefined" && navigator.language) || "en-US";
    // Always run continuous recognition so click-to-talk stays listening across natural pauses
    // until the user clicks the microphone button again (or hits Send in the chat composer).
    rec.continuous = true;
    rec.interimResults = true;
    rec.maxAlternatives = 1;

    let accumulatedFinal = "";
    let sessionFinal = "";
    let latestCombined = "";
    let finalized = false;

    const finalizeVoiceSession = () => {
      if (finalized) return;
      finalized = true;
      this.clearVoiceStopSafetyTimer();
      if (this.activeVoiceFinalizer === finalizeVoiceSession) {
        this.activeVoiceFinalizer = null;
      }
      const wasActive = this.recognition === rec;
      if (wasActive) {
        this.recognition = null;
        this.listening = false;
        this.holdToTalk = false;
        this.stopMicAnalyser();
      }
      const rawFinal = (
        `${accumulatedFinal} ${sessionFinal}`.replace(/\s+/g, " ").trim() || latestCombined
      ).trim();
      const policy = this.voiceFinishPolicy;
      this.voiceFinishPolicy = { autoSend: true, viaVoice: true };
      this.interimTranscript = "";

      if (!wasActive) {
        this.emit();
        return;
      }

      if (policy.autoSend === false) {
        policy.onFinalText?.(rawFinal);
        this.emit();
        return;
      }

      const prefix = (policy.prefixText ?? "").trim();
      const fallback = (policy.fallbackText ?? "").trim();
      const capturedInterim = policy.capturedInterim?.trim();
      const hasNewFlushedWords = Boolean(
        rawFinal && capturedInterim !== undefined && rawFinal !== capturedInterim
      );
      const fromSpeech = [prefix, rawFinal].filter(Boolean).join(" ").trim();
      const textToSend = (
        hasNewFlushedWords ? fromSpeech || fallback : fallback || fromSpeech
      ).trim();

      if (textToSend) {
        void this.sendPrompt(textToSend, { viaVoice: policy.viaVoice ?? true });
        return;
      }
      this.emit();
    };

    this.activeVoiceFinalizer = finalizeVoiceSession;

    rec.onresult = (ev) => {
      let currentSessionFinal = "";
      let interim = "";
      for (let i = 0; i < ev.results.length; i++) {
        const res = ev.results[i];
        const piece = res?.[0]?.transcript ?? "";
        if (res.isFinal) {
          currentSessionFinal += " " + piece;
        } else {
          interim += piece;
        }
      }
      sessionFinal = currentSessionFinal.trim();
      latestCombined = `${accumulatedFinal} ${sessionFinal} ${interim}`
        .replace(/\s+/g, " ")
        .trim();
      this.interimTranscript = latestCombined;
      this.lastTranscriptPulseAt =
        typeof performance !== "undefined" ? performance.now() : Date.now();
      this.emit();
    };

    rec.onerror = (ev) => {
      if (ev.error === "no-speech" && this.recognition === rec && !this.userRequestedVoiceStop) {
        // Keep listening through quiet thinking pauses until user clicks again
        return;
      }
      this.clearVoiceStopSafetyTimer();
      if (this.activeVoiceFinalizer === finalizeVoiceSession) {
        this.activeVoiceFinalizer = null;
      }
      finalized = true;
      this.listening = false;
      this.holdToTalk = false;
      this.recognition = null;
      this.voiceFinishPolicy = { autoSend: true, viaVoice: true };
      this.stopMicAnalyser();
      if (ev.error === "aborted" || ev.error === "no-speech") {
        this.interimTranscript = "";
        this.emit();
        return;
      }
      if (ev.error === "not-allowed" || ev.error === "service-not-allowed") {
        this.voiceError = "Microphone permission was denied. Allow microphone access in your browser bar.";
      } else {
        this.voiceError = `Voice input error: ${ev.error}`;
      }
      this.interimTranscript = "";
      this.emit();
    };

    rec.onend = () => {
      const wasActive = this.recognition === rec;
      if (wasActive && this.listening && !this.userRequestedVoiceStop) {
        // Browser auto-ended after a pause while user has not clicked stop yet: carry over final words and resume!
        if (sessionFinal) {
          accumulatedFinal = `${accumulatedFinal} ${sessionFinal}`.replace(/\s+/g, " ").trim();
          sessionFinal = "";
        }
        try {
          rec.start();
          return;
        } catch {
          // Fall through and finalize if restart is disallowed
        }
      }
      finalizeVoiceSession();
    };

    this.recognition = rec;
    this.listening = true;
    this.startMicAnalyser();
    this.emit();

    try {
      rec.start();
    } catch {
      this.clearVoiceStopSafetyTimer();
      this.activeVoiceFinalizer = null;
      this.recognition = null;
      this.listening = false;
      this.holdToTalk = false;
      this.voiceFinishPolicy = { autoSend: true, viaVoice: true };
      this.stopMicAnalyser();
      this.voiceError = "Unable to start microphone capture.";
      this.emit();
    }
  }

  /**
   * Upgrades an in-flight click-started session into Push-to-Talk hold mode once the user
   * has held the orb down past the hold threshold.
   */
  public setHoldToTalkActive(held: boolean): void {
    if (!this.listening) return;
    if (this.holdToTalk !== held) {
      this.holdToTalk = held;
      this.emit();
    }
  }

  /**
   * Cleanly finishes voice capture (either auto-sending in Orb Mode / Send-while-recording,
   * or depositing finalized dictated text into the Chat Window input box without sending).
   */
  public finishVoiceListening(override?: VoiceSessionFinishPolicy): void {
    if (override) {
      this.voiceFinishPolicy = { ...this.voiceFinishPolicy, ...override };
    }
    const rec = this.recognition;
    if (!rec) return;
    this.userRequestedVoiceStop = true;
    this.holdToTalk = false;
    this.stopMicAnalyser();
    this.clearVoiceStopSafetyTimer();
    const finalizer = this.activeVoiceFinalizer;
    if (finalizer && typeof window !== "undefined") {
      this.voiceStopSafetyTimer = window.setTimeout(() => {
        finalizer();
      }, 120);
    }
    try {
      rec.stop();
    } catch {
      if (finalizer) {
        finalizer();
      } else {
        this.stopVoiceListening();
      }
    }
  }

  /**
   * Aborts voice capture without sending or committing any partial transcript (used on Esc / cancel).
   */
  public stopVoiceListening(): void {
    this.userRequestedVoiceStop = true;
    this.clearVoiceStopSafetyTimer();
    this.activeVoiceFinalizer = null;
    this.voiceFinishPolicy = { autoSend: true, viaVoice: true };
    const rec = this.recognition;
    this.recognition = null;
    this.stopMicAnalyser();
    if (this.listening || this.interimTranscript || this.holdToTalk) {
      this.listening = false;
      this.holdToTalk = false;
      this.interimTranscript = "";
      this.emit();
    }
    if (rec) {
      try {
        rec.abort();
      } catch {
        // Ignore abort errors
      }
    }
  }

  public speakText(text: string): void {
    const clean = stripMarkdownForSpeech(text);
    if (!clean) return;
    if (this.replySpeaker) {
      this.replySpeaker(clean);
      return;
    }
    void this.audioOutput.speak(clean);
  }

  public async setAudioSinkId(sinkId: string): Promise<void> {
    await this.audioOutput.setSelectedSinkId(sinkId);
  }

  public async detectAudioOutputs(unlockWithMicPrompt = false): Promise<void> {
    await this.audioOutput.refreshDevices(unlockWithMicPrompt);
  }

  public async sendPrompt(rawPrompt: string, opts?: { viaVoice?: boolean }): Promise<void> {
    const prompt = rawPrompt.trim();
    if (!prompt || !this.isRuntimeEligible() || this.clientStreaming) {
      return;
    }
    this.stopVoiceListening();
    this.audioOutput.stopSpeaking();
    this.autoSelectRaceVisualNodesIfPrompted();
    this.voiceError = "";

    const provider = this.config.provider;
    const userMsg: AIChatMessage = {
      id: `msg-${nextMsgSeq++}`,
      role: "user",
      text: prompt,
      viaVoice: Boolean(opts?.viaVoice),
      provider,
      tools: [],
    };
    const assistantMsg: AIChatMessage = {
      id: `msg-${nextMsgSeq++}`,
      role: "assistant",
      text: "",
      provider,
      tools: [],
      streaming: true,
    };

    this.messages = [...this.messages, userMsg, assistantMsg];
    this.clientStreaming = true;
    const abortCtrl = new AbortController();
    this.activeAbort = abortCtrl;

    const streamTTS = Boolean(opts?.viaVoice && this.config.speakReplies && !this.replySpeaker);
    if (streamTTS) {
      this.audioOutput.beginSpeechStream();
    }
    this.emit();

    const uiContext = getLatestUIViewContext();

    try {
      const res = await fetch(resolveBackendUrl("/v1/ai/chat"), {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          prompt,
          provider,
          ...(uiContext ? { uiContext } : {}),
        }),
        signal: abortCtrl.signal,
      });

      if (!res.ok) {
        let errText = `HTTP ${res.status}`;
        try {
          const errJson = (await res.json()) as { error?: string };
          if (errJson?.error) errText = errJson.error;
        } catch {
          // Ignore parse error
        }
        if (streamTTS) this.audioOutput.stopSpeaking();
        assistantMsg.error = errText;
        assistantMsg.streaming = false;
        this.emit();
        if (res.status === 422) {
          void this.refreshNow(true);
        }
        return;
      }

      if (!res.body) {
        if (streamTTS) this.audioOutput.stopSpeaking();
        assistantMsg.error = "Empty response stream from server.";
        assistantMsg.streaming = false;
        this.emit();
        return;
      }

      const reader = res.body.getReader();
      const decoder = new TextDecoder();
      let buf = "";
      let toolSeq = 1;

      while (true) {
        const { value, done } = await reader.read();
        if (done) break;
        buf += decoder.decode(value, { stream: true });
        let nlIdx = buf.indexOf("\n");
        while (nlIdx >= 0) {
          const line = buf.slice(0, nlIdx).trim();
          buf = buf.slice(nlIdx + 1);
          if (line.startsWith("data:")) {
            const payload = line.slice(5).trim();
            if (payload) {
              this.applySSEPayload(payload, assistantMsg, () => `tool-${toolSeq++}`, streamTTS);
            }
          }
          nlIdx = buf.indexOf("\n");
        }
      }

      const tail = (buf + decoder.decode()).trim();
      if (tail.startsWith("data:")) {
        const payload = tail.slice(5).trim();
        if (payload) {
          this.applySSEPayload(payload, assistantMsg, () => `tool-${toolSeq++}`, streamTTS);
        }
      }

      assistantMsg.streaming = false;
      for (const t of assistantMsg.tools) {
        t.done = true;
      }
      this.emit();

      if (assistantMsg.error) {
        if (streamTTS) this.audioOutput.stopSpeaking();
      } else if (streamTTS) {
        this.audioOutput.finishSpeechStream(assistantMsg.text);
      } else if (opts?.viaVoice && this.config.speakReplies && assistantMsg.text && this.replySpeaker) {
        this.speakText(assistantMsg.text);
      }
    } catch (err) {
      if (streamTTS) this.audioOutput.stopSpeaking();
      if (abortCtrl.signal.aborted) {
        assistantMsg.streaming = false;
        if (!assistantMsg.text && !assistantMsg.error) {
          assistantMsg.error = "Cancelled.";
        }
      } else {
        assistantMsg.streaming = false;
        assistantMsg.error = err instanceof Error ? err.message : String(err);
      }
      this.emit();
    } finally {
      if (this.activeAbort === abortCtrl) {
        this.activeAbort = null;
      }
      this.clientStreaming = false;
      this.serverBusy = false;
      this.emit();
    }
  }

  private applySSEPayload(
    payload: string,
    assistantMsg: AIChatMessage,
    nextToolId: () => string,
    streamTTS: boolean
  ): void {
    let ev: {
      type?: string;
      provider?: string;
      conversationId?: string;
      tool?: string;
      args?: unknown;
      text?: string;
      error?: string;
      durationMs?: number;
    };
    try {
      ev = JSON.parse(payload);
    } catch {
      return;
    }

    if (ev.conversationId) {
      this.activeConversationId = ev.conversationId;
    }
    if (ev.provider === "antigravity" || ev.provider === "claude" || ev.provider === "codex") {
      assistantMsg.provider = ev.provider;
    }

    switch (ev.type) {
      case "start":
        break;
      case "tool_start": {
        assistantMsg.tools.push({
          id: nextToolId(),
          tool: ev.tool || "tool",
          args: ev.args,
          done: false,
        });
        this.emit();
        break;
      }
      case "tool_done": {
        const pending =
          assistantMsg.tools.find((t) => !t.done && t.tool === ev.tool) ??
          assistantMsg.tools.find((t) => !t.done);
        if (pending) {
          pending.done = true;
          if (typeof ev.durationMs === "number") {
            pending.durationMs = ev.durationMs;
          }
        }
        this.emit();
        break;
      }
      case "delta": {
        if (ev.text) {
          assistantMsg.text += ev.text;
          if (streamTTS) {
            this.audioOutput.pushSpeechStreamText(assistantMsg.text);
          }
          this.emit();
        }
        break;
      }
      case "done": {
        if (ev.text && (!assistantMsg.text || ev.text.length >= assistantMsg.text.length)) {
          assistantMsg.text = ev.text;
        }
        if (typeof ev.durationMs === "number") {
          assistantMsg.durationMs = ev.durationMs;
        }
        assistantMsg.streaming = false;
        for (const t of assistantMsg.tools) {
          t.done = true;
        }
        if (streamTTS && !assistantMsg.error && assistantMsg.text.trim()) {
          this.audioOutput.finishSpeechStream(assistantMsg.text);
        }
        this.emit();
        break;
      }
      case "error": {
        assistantMsg.error = ev.error || "AI command failed.";
        assistantMsg.streaming = false;
        for (const t of assistantMsg.tools) {
          t.done = true;
        }
        this.emit();
        break;
      }
    }
  }

  private applyServerStatus(data: AIAssistantStatusResponse): void {
    this.loaded = true;
    this.serverSupported = Boolean(data.supported);
    if (data.config) {
      const activeProv: AIProviderID =
        data.config.provider === "claude"
          ? "claude"
          : data.config.provider === "codex"
            ? "codex"
            : "antigravity";
      const rawPS = data.config.providerSettings ?? {};
      const providerSettings: Partial<Record<AIProviderID, AIProviderSettings>> = {
        antigravity: {
          model: rawPS.antigravity?.model ?? (activeProv === "antigravity" ? data.config.model : ""),
          effort: normalizeEffortLevel(
            rawPS.antigravity?.effort ?? (activeProv === "antigravity" ? data.config.effort : "low")
          ),
          fallbackModel: rawPS.antigravity?.fallbackModel ?? "",
        },
        claude: {
          model: rawPS.claude?.model ?? (activeProv === "claude" ? data.config.model : ""),
          effort: normalizeEffortLevel(
            rawPS.claude?.effort ?? (activeProv === "claude" ? data.config.effort : "low")
          ),
          fallbackModel: rawPS.claude?.fallbackModel ?? "",
        },
        codex: {
          model: rawPS.codex?.model ?? (activeProv === "codex" ? data.config.model : ""),
          effort: normalizeEffortLevel(
            rawPS.codex?.effort ?? (activeProv === "codex" ? data.config.effort : "low")
          ),
          fallbackModel: rawPS.codex?.fallbackModel ?? "",
        },
      };
      this.config = {
        enabled: Boolean(data.config.enabled),
        provider: activeProv,
        model: data.config.model,
        effort: normalizeEffortLevel(data.config.effort),
        speakReplies: data.config.speakReplies !== false,
        providerSettings,
      };
    }
    this.providers = Array.isArray(data.providers)
      ? data.providers.map((p) => ({
          ...p,
          loggedIn: Boolean(p.loggedIn),
        }))
      : [];
    if (
      this.loggingInProvider &&
      this.providers.some((p) => p.id === this.loggingInProvider && p.loggedIn)
    ) {
      this.stopLoginPoll();
      this.loggingInProvider = null;
    }
    this.activeConversationId = data.activeConversationId ?? "";
    this.serverBusy = Boolean(data.busy);
    const anyLoggedIn = this.providers.some((p) => p.installed && p.loggedIn);
    if (!this.serverSupported || !anyLoggedIn || !this.config.enabled) {
      this.drawerOpen = false;
    }
    this.emit();
  }

  private async syncFromServer(rescanBinaries: boolean): Promise<void> {
    if (!this.isRuntimeEligible()) {
      this.serverSupported = false;
      this.loaded = true;
      this.emit();
      return;
    }
    if (this.syncedOnce && !rescanBinaries) {
      this.emit();
      return;
    }
    this.syncedOnce = true;
    try {
      const path = rescanBinaries ? "/v1/ai/status?refresh=1" : "/v1/ai/status";
      const res = await fetch(resolveBackendUrl(path));
      if (!res.ok) {
        this.serverSupported = false;
        this.loaded = true;
        this.emit();
        return;
      }
      const data = (await res.json()) as AIAssistantStatusResponse;
      this.applyServerStatus(data);
    } catch {
      this.loaded = true;
      this.emit();
    }
  }

  private emit(): void {
    const snap = this.snapshot;
    for (const fn of this.listeners) {
      fn(snap);
    }
  }
}

export const sharedAiAssistantService = new AiAssistantService();
