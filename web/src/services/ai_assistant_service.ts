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

export type { AIAudioOutputDevice, AIAudioOutputSnapshot };

export type AIProviderID = "antigravity" | "claude";
export type AIEffortLevel = "low" | "medium" | "high";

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
}

export interface AIAssistantConfig {
  enabled: boolean;
  provider: AIProviderID;
  model?: string;
  effort?: AIEffortLevel;
  speakReplies: boolean;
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
  loaded: boolean;
  config: AIAssistantConfig;
  providers: AIProviderInfo[];
  activeConversationId: string;
  busy: boolean;
  drawerOpen: boolean;
  messages: AIChatMessage[];
  voiceSupported: boolean;
  listening: boolean;
  interimTranscript: string;
  voiceError: string;
  audioOutput: AIAudioOutputSnapshot;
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

const DEFAULT_CONFIG: AIAssistantConfig = {
  enabled: false,
  provider: "antigravity",
  effort: "low",
  speakReplies: true,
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
  private interimTranscript = "";
  private voiceError = "";

  private syncedOnce = false;
  private activeAbort: AbortController | null = null;
  private recognition: SpeechRecognitionLike | null = null;
  private replySpeaker: ((phrase: string) => void) | null = null;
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
    if (getAndroidBridge() || isIosHostApp()) {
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

  public get snapshot(): AIAssistantSnapshot {
    const eligible = this.isRuntimeEligible();
    const supported = eligible && this.serverSupported;
    const available = supported && this.providers.some((p) => p.installed && p.loggedIn);
    return {
      supported,
      available,
      loaded: this.loaded,
      config: { ...this.config },
      providers: this.providers.map((p) => ({ ...p })),
      activeConversationId: this.activeConversationId,
      busy: this.clientStreaming || this.serverBusy,
      drawerOpen: available && this.config.enabled && this.drawerOpen,
      messages: this.messages,
      voiceSupported: this.isVoiceSupported(),
      listening: this.listening,
      interimTranscript: this.interimTranscript,
      voiceError: this.voiceError,
      audioOutput: this.audioOutput.snapshot,
    };
  }

  public subscribe(fn: Listener): () => void {
    this.listeners.add(fn);
    return () => this.listeners.delete(fn);
  }

  public start(): void {
    void this.syncFromServer(false);
  }

  public async refreshNow(rescanBinaries = false): Promise<void> {
    this.syncedOnce = false;
    await this.syncFromServer(rescanBinaries);
  }

  public openDrawer(opts?: { startVoice?: boolean }): void {
    const snap = this.snapshot;
    if (!snap.available || !snap.config.enabled) return;
    this.drawerOpen = true;
    this.voiceError = "";
    this.emit();
    void this.audioOutput.refreshDevices(false);
    if (opts?.startVoice) {
      this.startVoiceListening();
    }
  }

  public closeDrawer(): void {
    if (!this.drawerOpen && !this.listening) return;
    this.stopVoiceListening();
    this.audioOutput.stopSpeaking();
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

  public async updateConfig(patch: Partial<AIAssistantConfig>): Promise<void> {
    if (!this.isRuntimeEligible()) return;
    const prev = { ...this.config };
    this.config = { ...this.config, ...patch };
    if (patch.enabled === false) {
      this.drawerOpen = false;
      this.stopVoiceListening();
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
      this.stopVoiceListening();
    } else {
      this.startVoiceListening();
    }
  }

  public startVoiceListening(): void {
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
    this.voiceError = "";
    this.interimTranscript = "";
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
    rec.continuous = false;
    rec.interimResults = true;
    rec.maxAlternatives = 1;

    let finalTranscript = "";
    let latestInterim = "";
    let submitted = false;

    rec.onresult = (ev) => {
      let interim = "";
      for (let i = ev.resultIndex; i < ev.results.length; i++) {
        const res = ev.results[i];
        const piece = res?.[0]?.transcript ?? "";
        if (res.isFinal) {
          finalTranscript += piece;
        } else {
          interim += piece;
        }
      }
      latestInterim = (finalTranscript + " " + interim).trim();
      this.interimTranscript = latestInterim;
      this.emit();
    };

    rec.onerror = (ev) => {
      this.listening = false;
      this.recognition = null;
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
      if (wasActive) {
        this.recognition = null;
        this.listening = false;
      }
      const textToSend = (finalTranscript || latestInterim).trim();
      this.interimTranscript = "";
      this.emit();
      if (!submitted && wasActive && textToSend) {
        submitted = true;
        void this.sendPrompt(textToSend, { viaVoice: true });
      }
    };

    this.recognition = rec;
    this.listening = true;
    this.drawerOpen = true;
    this.emit();

    try {
      rec.start();
    } catch {
      this.recognition = null;
      this.listening = false;
      this.voiceError = "Unable to start microphone capture.";
      this.emit();
    }
  }

  public stopVoiceListening(): void {
    const rec = this.recognition;
    this.recognition = null;
    if (this.listening || this.interimTranscript) {
      this.listening = false;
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
    this.voiceError = "";
    this.drawerOpen = true;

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
    this.emit();

    try {
      const res = await fetch(resolveBackendUrl("/v1/ai/chat"), {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ prompt, provider }),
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
        assistantMsg.error = errText;
        assistantMsg.streaming = false;
        this.emit();
        return;
      }

      if (!res.body) {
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
              this.applySSEPayload(payload, assistantMsg, () => `tool-${toolSeq++}`);
            }
          }
          nlIdx = buf.indexOf("\n");
        }
      }

      const tail = (buf + decoder.decode()).trim();
      if (tail.startsWith("data:")) {
        const payload = tail.slice(5).trim();
        if (payload) {
          this.applySSEPayload(payload, assistantMsg, () => `tool-${toolSeq++}`);
        }
      }

      assistantMsg.streaming = false;
      for (const t of assistantMsg.tools) {
        t.done = true;
      }
      this.emit();

      if (opts?.viaVoice && this.config.speakReplies && assistantMsg.text && !assistantMsg.error) {
        this.speakText(assistantMsg.text);
      }
    } catch (err) {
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
    nextToolId: () => string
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
    if (ev.provider === "antigravity" || ev.provider === "claude") {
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
          this.emit();
        }
        break;
      }
      case "done": {
        if (ev.text) {
          assistantMsg.text = ev.text;
        }
        if (typeof ev.durationMs === "number") {
          assistantMsg.durationMs = ev.durationMs;
        }
        assistantMsg.streaming = false;
        for (const t of assistantMsg.tools) {
          t.done = true;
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
      this.config = {
        enabled: Boolean(data.config.enabled),
        provider: data.config.provider === "claude" ? "claude" : "antigravity",
        model: data.config.model,
        effort:
          data.config.effort === "medium" || data.config.effort === "high"
            ? data.config.effort
            : "low",
        speakReplies: data.config.speakReplies !== false,
      };
    }
    this.providers = Array.isArray(data.providers)
      ? data.providers.map((p) => ({
          ...p,
          loggedIn: Boolean(p.loggedIn),
        }))
      : [];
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
