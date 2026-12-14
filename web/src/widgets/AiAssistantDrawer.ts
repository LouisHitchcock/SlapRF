import { Component } from "../core/component";
import { esc } from "../core/format";
import { icons } from "../core/icons";
import { navigateToRouteSection } from "../core/router";
import {
  AIAssistantSnapshot,
  AIChatMessage,
  AIProviderID,
  AiAssistantService,
  sharedAiAssistantService,
} from "../services/ai_assistant_service";
import { AiOrbRenderer, AiOrbVisualMode } from "./AiOrbRenderer";

const WAVEFORM_BARS = 24;
const HOLD_THRESHOLD_MS = 260;
const CAPTION_AUTO_HIDE_MS = 10000;

function formatAssistantMarkdown(raw: string): string {
  const safe = esc(raw);
  return safe
    .replace(/`([^`\n]+)`/g, '<code class="mono ai-inline-code">$1</code>')
    .replace(/\*\*([^*\n]+)\*\*/g, "<strong>$1</strong>")
    .replace(/\n/g, "<br/>");
}

function humanizeToolName(raw: string): string {
  switch (raw) {
    case "pilot_analytics":
      return "Analyzing pilot laps";
    case "practice_manage_laps":
      return "Updating practice laps";
    case "race_marshal_pilot":
      return "Updating race laps";
    case "race_manage_session":
      return "Configuring race";
    case "race_manage_heats":
      return "Updating heats";
    case "race_manage_rounds":
      return "Updating rounds";
    case "race_manage_stages":
      return "Updating stages";
    case "race_manage_roster":
      return "Updating pilot roster";
    case "race_control_heat":
      return "Controlling heat";
    case "race_get_standings":
      return "Checking standings";
    case "practice_manage_session":
    case "practice_control_session":
      return "Managing practice";
    case "pilots_list":
    case "pilots_upsert":
      return "Checking pilots";
    case "track_get":
    case "track_manage_gates":
    case "track_configure_rules":
      return "Updating track";
    case "ui_control":
      return "Controlling UI";
    case "system_get_overview":
      return "Checking system state";
    default:
      return raw.replace(/_/g, " ");
  }
}

function clamp(val: number, min: number, max: number): number {
  if (max < min) return min;
  return Math.min(Math.max(val, min), max);
}

/**
 * Siri-style always-floating voice-first AI Assistant Orb for SlapRF Portable.
 *
 * - Floats bottom-center whenever a local AI provider (`agy` or `claude`) is signed in & enabled.
 * - Renders a 60 FPS WebGL volumetric iridescent plasma sphere reacting to live microphone & speech energy.
 * - Supports both Click-to-Talk (tap once to speak, tap again to finish) and Push-to-Talk (press & hold, release to send).
 * - Displays a live 24-bar audio waveform + real-time transcription pill while speaking, and a sleek latest-message caption pill above the orb.
 * - Tucks History and Type-a-Command behind subtle edge satellite buttons on the rim of the orb; audio output routing lives in Settings.
 */
export class AiAssistantDrawer extends Component {
  private readonly svc: AiAssistantService;
  private orbRenderer: AiOrbRenderer | null = null;
  private orbCanvasEl!: HTMLCanvasElement;
  private orbBtnEl!: HTMLButtonElement;
  private dragGripEl!: HTMLElement;
  private historyBtnEl!: HTMLButtonElement;
  private typeBtnEl!: HTMLButtonElement;

  private livePillEl!: HTMLElement;
  private waveCanvasEl!: HTMLCanvasElement;
  private liveTranscriptEl!: HTMLElement;
  private liveHintEl!: HTMLElement;

  private captionPillEl!: HTMLElement;
  private captionToolEl!: HTMLElement;
  private captionTextEl!: HTMLElement;

  private typePopoverEl!: HTMLElement;
  private typeInputEl!: HTMLInputElement;
  private typeSubmitBtn!: HTMLButtonElement;

  private historyPopoverEl!: HTMLElement;
  private historyFeedEl!: HTMLElement;
  private providersEl!: HTMLElement;

  private historyOpen = false;
  private typeOpen = false;
  private dismissedMessageId = "";
  private captionHideTimer: number | null = null;
  private lastCaptionMsgKey = "";
  private lastHistorySig = "";
  private lastProvidersSig = "";

  // Push-to-talk / tap-to-talk pointer state
  private pttPointerId: number | null = null;
  private pttWasListeningOnDown = false;
  private pttIsHoldGesture = false;
  private pttHoldTimer: number | null = null;

  // Optional drag-to-reposition via rim grip
  private customPos: { left: number; top: number } | null = null;
  private dragPointerId: number | null = null;
  private dragStartX = 0;
  private dragStartY = 0;
  private dragOriginLeft = 0;
  private dragOriginTop = 0;

  // 60 FPS live waveform loop while listening
  private waveRafId = 0;
  private readonly waveBars = new Float32Array(WAVEFORM_BARS);
  private readonly smoothWaveBars = new Float32Array(WAVEFORM_BARS);

  constructor(el: HTMLElement, svc: AiAssistantService = sharedAiAssistantService) {
    super(el);
    this.svc = svc;

    this.buildFrame();

    this.orbRenderer = new AiOrbRenderer(this.orbCanvasEl, () => this.sampleOrbState());

    this.listen(el, "click", this.handleClick);
    this.listen(el, "submit", this.handleSubmit);

    this.orbBtnEl.addEventListener("pointerdown", this.handleOrbPointerDown);
    window.addEventListener("pointerup", this.handleOrbPointerUp);
    window.addEventListener("pointercancel", this.handleOrbPointerUp);

    this.dragGripEl.addEventListener("pointerdown", this.handleDragPointerDown);
    this.dragGripEl.addEventListener("pointermove", this.handleDragPointerMove);
    this.dragGripEl.addEventListener("pointerup", this.handleDragPointerUp);
    this.dragGripEl.addEventListener("pointercancel", this.handleDragPointerUp);
    this.dragGripEl.addEventListener("dblclick", this.handleResetPosition);

    window.addEventListener("resize", this.handleWindowResize);
    document.addEventListener("keydown", this.handleGlobalKeyDown);
    document.addEventListener("pointerdown", this.handleOutsidePointerDown);

    this.onDispose(() => {
      this.clearCaptionTimer();
      this.clearPttHoldTimer();
      this.stopWaveformLoop();
      this.orbRenderer?.destroy();
      this.orbRenderer = null;
      this.orbBtnEl.removeEventListener("pointerdown", this.handleOrbPointerDown);
      window.removeEventListener("pointerup", this.handleOrbPointerUp);
      window.removeEventListener("pointercancel", this.handleOrbPointerUp);
      this.dragGripEl.removeEventListener("pointerdown", this.handleDragPointerDown);
      this.dragGripEl.removeEventListener("pointermove", this.handleDragPointerMove);
      this.dragGripEl.removeEventListener("pointerup", this.handleDragPointerUp);
      this.dragGripEl.removeEventListener("pointercancel", this.handleDragPointerUp);
      this.dragGripEl.removeEventListener("dblclick", this.handleResetPosition);
      window.removeEventListener("resize", this.handleWindowResize);
      document.removeEventListener("keydown", this.handleGlobalKeyDown);
      document.removeEventListener("pointerdown", this.handleOutsidePointerDown);
    });

    this.onDispose(
      this.svc.subscribe((snap) => {
        this.sync(snap);
      })
    );
    this.sync(this.svc.snapshot);
  }

  private buildFrame(): void {
    this.el.className = "ai-orb-dock";
    this.el.hidden = true;
    this.el.setAttribute("role", "region");
    this.el.setAttribute("aria-label", "AI Assistant");
    this.el.setAttribute("data-testid", "ai-assistant-orb-dock");

    this.el.innerHTML = `
      <div class="ai-orb-stack">
        <div class="ai-history-popover" data-ai-history-popover data-testid="ai-history-popover" hidden>
          <div class="ai-history-head">
            <span class="ai-history-title">AI Assistant</span>
            <div class="ai-drawer-providers" data-ai-providers role="group" aria-label="AI provider" hidden></div>
            <div class="ai-history-actions">
              <button
                type="button"
                class="ai-orb-head-btn"
                data-ai-action="reset"
                data-testid="ai-history-reset-btn"
                title="Start new conversation"
                aria-label="Start new conversation"
              >
                ${icons.reset(14)}
              </button>
              <button
                type="button"
                class="ai-orb-head-btn"
                data-ai-action="settings"
                data-testid="ai-history-settings-btn"
                title="AI Assistant &amp; audio settings"
                aria-label="AI Assistant settings"
              >
                ${icons.sliders(14)}
              </button>
              <button
                type="button"
                class="ai-orb-head-btn"
                data-ai-action="close-history"
                title="Close conversation history"
                aria-label="Close conversation history"
              >
                ${icons.close(15)}
              </button>
            </div>
          </div>
          <div class="ai-history-feed" data-ai-feed></div>
        </div>

        <form
          class="ai-type-popover"
          data-ai-type-popover
          data-testid="ai-type-popover"
          data-non-credential-form
          autocomplete="off"
          hidden
        >
          <input
            type="text"
            class="ai-type-input"
            data-ai-input
            data-testid="ai-drawer-input"
            placeholder="Ask AI Assistant..."
            aria-label="Type a message to AI Assistant"
          />
          <button
            type="submit"
            class="ai-type-send-btn"
            data-ai-submit
            data-testid="ai-drawer-send-btn"
            title="Send"
            aria-label="Send"
          >
            ${icons.send(14)}
          </button>
        </form>

        <div class="ai-live-pill" data-ai-live-pill data-testid="ai-live-transcript-pill" hidden>
          <canvas class="ai-waveform-canvas" data-ai-waveform width="108" height="26" aria-hidden="true"></canvas>
          <div class="ai-live-copy">
            <div class="ai-live-transcript" data-ai-live-transcript></div>
            <div class="ai-live-hint" data-ai-live-hint></div>
          </div>
        </div>

        <div class="ai-caption-pill" data-ai-caption-pill data-testid="ai-latest-message-pill" hidden>
          <div class="ai-caption-tool" data-ai-caption-tool hidden></div>
          <div class="ai-caption-body">
            <div class="ai-caption-text" data-ai-caption-text></div>
            <button
              type="button"
              class="ai-caption-dismiss"
              data-ai-action="dismiss-caption"
              data-testid="ai-caption-dismiss-btn"
              title="Dismiss message"
              aria-label="Dismiss message"
            >
              ${icons.close(13)}
            </button>
          </div>
        </div>

        <div class="ai-orb-cluster">
          <button
            type="button"
            class="ai-orb-sat-btn is-left"
            data-ai-action="toggle-type"
            data-testid="ai-orb-type-btn"
            title="Type a command"
            aria-label="Type a command"
            aria-expanded="false"
          >
            ${icons.keyboard(13)}
          </button>

          <button
            type="button"
            class="ai-orb-core-btn"
            data-ai-orb-btn
            data-testid="ai-orb-btn"
            title="Click or hold to talk to AI Assistant (Ctrl+K)"
            aria-label="Talk to AI Assistant"
          >
            <canvas class="ai-orb-canvas" data-ai-orb-canvas width="152" height="152" aria-hidden="true"></canvas>
          </button>

          <button
            type="button"
            class="ai-orb-sat-btn is-right"
            data-ai-action="toggle-history"
            data-testid="ai-orb-history-btn"
            title="Conversation history"
            aria-label="Conversation history"
            aria-expanded="false"
          >
            ${icons.history(13)}
          </button>

          <div
            class="ai-orb-drag-grip"
            data-ai-drag-handle
            title="Drag to reposition (double-click to re-center)"
            aria-hidden="true"
          ></div>
        </div>
      </div>`;

    this.orbCanvasEl = this.el.querySelector<HTMLCanvasElement>("[data-ai-orb-canvas]")!;
    this.orbBtnEl = this.el.querySelector<HTMLButtonElement>("[data-ai-orb-btn]")!;
    this.dragGripEl = this.el.querySelector<HTMLElement>("[data-ai-drag-handle]")!;
    this.historyBtnEl = this.el.querySelector<HTMLButtonElement>('[data-ai-action="toggle-history"]')!;
    this.typeBtnEl = this.el.querySelector<HTMLButtonElement>('[data-ai-action="toggle-type"]')!;

    this.livePillEl = this.el.querySelector<HTMLElement>("[data-ai-live-pill]")!;
    this.waveCanvasEl = this.el.querySelector<HTMLCanvasElement>("[data-ai-waveform]")!;
    this.liveTranscriptEl = this.el.querySelector<HTMLElement>("[data-ai-live-transcript]")!;
    this.liveHintEl = this.el.querySelector<HTMLElement>("[data-ai-live-hint]")!;

    this.captionPillEl = this.el.querySelector<HTMLElement>("[data-ai-caption-pill]")!;
    this.captionToolEl = this.el.querySelector<HTMLElement>("[data-ai-caption-tool]")!;
    this.captionTextEl = this.el.querySelector<HTMLElement>("[data-ai-caption-text]")!;

    this.typePopoverEl = this.el.querySelector<HTMLElement>("[data-ai-type-popover]")!;
    this.typeInputEl = this.el.querySelector<HTMLInputElement>("[data-ai-input]")!;
    this.typeSubmitBtn = this.el.querySelector<HTMLButtonElement>("[data-ai-submit]")!;

    this.historyPopoverEl = this.el.querySelector<HTMLElement>("[data-ai-history-popover]")!;
    this.historyFeedEl = this.el.querySelector<HTMLElement>("[data-ai-feed]")!;
    this.providersEl = this.el.querySelector<HTMLElement>("[data-ai-providers]")!;
  }

  private sampleOrbState(): { mode: AiOrbVisualMode; level: number } {
    const snap = this.svc.snapshot;
    if (snap.listening) {
      return { mode: "listening", level: this.svc.getMicLevel() };
    }
    if (snap.audioOutput.speaking) {
      return { mode: "speaking", level: this.svc.audioOutput.getOutputLevel() };
    }
    if (snap.busy) {
      return { mode: "thinking", level: 0.55 };
    }
    return { mode: "idle", level: 0.06 };
  }

  private handleOrbPointerDown = (e: PointerEvent): void => {
    if (e.button !== 0 && e.pointerType === "mouse") return;
    e.preventDefault();
    const snap = this.svc.snapshot;
    if (!snap.available || !snap.config.enabled) return;

    // Close open popovers when pressing the orb to speak
    if (this.typeOpen) {
      this.typeOpen = false;
    }

    if (snap.busy) {
      this.svc.cancelActive();
      return;
    }

    if (!snap.voiceSupported) {
      this.typeOpen = true;
      this.sync(this.svc.snapshot);
      window.setTimeout(() => this.typeInputEl.focus(), 16);
      return;
    }

    this.pttPointerId = e.pointerId;
    this.pttWasListeningOnDown = snap.listening;
    this.pttIsHoldGesture = false;
    this.clearPttHoldTimer();

    if (!snap.listening) {
      this.svc.startVoiceListening({ holdToTalk: true });
      this.pttHoldTimer = window.setTimeout(() => {
        this.pttHoldTimer = null;
        if (this.pttPointerId !== null) {
          this.pttIsHoldGesture = true;
          this.svc.setHoldToTalkActive(true);
        }
      }, HOLD_THRESHOLD_MS);
    }
  };

  private handleOrbPointerUp = (e: PointerEvent): void => {
    if (this.pttPointerId === null || e.pointerId !== this.pttPointerId) return;
    this.pttPointerId = null;
    this.clearPttHoldTimer();

    if (this.pttWasListeningOnDown || this.pttIsHoldGesture) {
      // Second tap OR release of a Push-to-Talk hold -> immediately finalize and send!
      this.svc.finishVoiceListening();
    } else {
      // Quick tap (< 260ms) -> keep listening in Click-to-Talk mode until user taps again or pauses
      this.svc.setHoldToTalkActive(false);
    }
    this.pttWasListeningOnDown = false;
    this.pttIsHoldGesture = false;
  };

  private clearPttHoldTimer(): void {
    if (this.pttHoldTimer !== null) {
      window.clearTimeout(this.pttHoldTimer);
      this.pttHoldTimer = null;
    }
  }

  private handleDragPointerDown = (e: PointerEvent): void => {
    if (e.button !== 0 && e.pointerType === "mouse") return;
    e.preventDefault();
    e.stopPropagation();
    const rect = this.el.getBoundingClientRect();
    this.dragPointerId = e.pointerId;
    this.dragStartX = e.clientX;
    this.dragStartY = e.clientY;
    this.dragOriginLeft = rect.left;
    this.dragOriginTop = rect.top;
    this.el.classList.add("is-dragging");
    try {
      this.dragGripEl.setPointerCapture(e.pointerId);
    } catch {
      // Ignore synthetic events
    }
  };

  private handleDragPointerMove = (e: PointerEvent): void => {
    if (this.dragPointerId === null || e.pointerId !== this.dragPointerId) return;
    const dx = e.clientX - this.dragStartX;
    const dy = e.clientY - this.dragStartY;
    const rect = this.el.getBoundingClientRect();
    const w = rect.width || 96;
    const h = rect.height || 96;
    const vw = typeof window !== "undefined" && window.innerWidth > 0 ? window.innerWidth : 1280;
    const vh = typeof window !== "undefined" && window.innerHeight > 0 ? window.innerHeight : 800;
    this.customPos = {
      left: Math.round(clamp(this.dragOriginLeft + dx, 8, vw - w - 8)),
      top: Math.round(clamp(this.dragOriginTop + dy, 8, vh - h - 8)),
    };
    this.applyPosition();
  };

  private handleDragPointerUp = (e: PointerEvent): void => {
    if (this.dragPointerId === null || e.pointerId !== this.dragPointerId) return;
    try {
      if (this.dragGripEl.hasPointerCapture?.(e.pointerId)) {
        this.dragGripEl.releasePointerCapture(e.pointerId);
      }
    } catch {
      // Ignore
    }
    this.dragPointerId = null;
    this.el.classList.remove("is-dragging");
  };

  private handleResetPosition = (): void => {
    this.customPos = null;
    this.applyPosition();
  };

  private handleWindowResize = (): void => {
    if (!this.customPos || this.el.hidden) return;
    const rect = this.el.getBoundingClientRect();
    const w = rect.width || 96;
    const h = rect.height || 96;
    const vw = window.innerWidth || 1280;
    const vh = window.innerHeight || 800;
    this.customPos = {
      left: Math.round(clamp(this.customPos.left, 8, vw - w - 8)),
      top: Math.round(clamp(this.customPos.top, 8, vh - h - 8)),
    };
    this.applyPosition();
  };

  private applyPosition(): void {
    if (!this.customPos) {
      this.el.classList.remove("has-custom-pos");
      this.el.style.left = "";
      this.el.style.top = "";
      this.el.style.right = "";
      this.el.style.bottom = "";
      this.el.style.transform = "";
      return;
    }
    this.el.classList.add("has-custom-pos");
    this.el.style.left = `${this.customPos.left}px`;
    this.el.style.top = `${this.customPos.top}px`;
    this.el.style.right = "auto";
    this.el.style.bottom = "auto";
    this.el.style.transform = "none";
  }

  private handleOutsidePointerDown = (e: PointerEvent): void => {
    if (!this.historyOpen && !this.typeOpen) return;
    const target = e.target as Node | null;
    if (target && this.el.contains(target)) return;
    this.historyOpen = false;
    this.typeOpen = false;
    this.sync(this.svc.snapshot);
  };

  private handleGlobalKeyDown = (e: KeyboardEvent): void => {
    const snap = this.svc.snapshot;
    if (!snap.available || !snap.config.enabled) return;

    if ((e.ctrlKey || e.metaKey) && !e.altKey && e.key.toLowerCase() === "k") {
      e.preventDefault();
      if (e.shiftKey || !snap.voiceSupported) {
        this.typeOpen = !this.typeOpen;
        if (this.typeOpen) this.historyOpen = false;
        this.sync(this.svc.snapshot);
        if (this.typeOpen) {
          window.setTimeout(() => this.typeInputEl.focus(), 16);
        }
      } else {
        this.svc.toggleVoiceListening();
      }
      return;
    }

    if (e.key === "Escape") {
      if (snap.listening) {
        e.preventDefault();
        this.svc.stopVoiceListening();
        return;
      }
      if (this.typeOpen || this.historyOpen) {
        e.preventDefault();
        this.typeOpen = false;
        this.historyOpen = false;
        this.sync(this.svc.snapshot);
      }
    }
  };

  private handleClick = (e: Event): void => {
    const target = e.target as HTMLElement | null;
    if (!target) return;

    // Keyboard activation (Enter / Space) on the orb button when pttPointerId wasn't triggered
    const orbCore = target.closest<HTMLButtonElement>("[data-ai-orb-btn]");
    if (orbCore && (e as MouseEvent).detail === 0) {
      e.preventDefault();
      const snap = this.svc.snapshot;
      if (snap.busy) {
        this.svc.cancelActive();
      } else if (snap.voiceSupported) {
        this.svc.toggleVoiceListening();
      } else {
        this.typeOpen = !this.typeOpen;
        this.sync(snap);
        if (this.typeOpen) window.setTimeout(() => this.typeInputEl.focus(), 16);
      }
      return;
    }

    const actBtn = target.closest<HTMLElement>("[data-ai-action]");
    if (actBtn) {
      e.preventDefault();
      const act = actBtn.dataset.aiAction;
      if (act === "toggle-history") {
        this.historyOpen = !this.historyOpen;
        if (this.historyOpen) this.typeOpen = false;
        this.sync(this.svc.snapshot);
      } else if (act === "close-history") {
        this.historyOpen = false;
        this.sync(this.svc.snapshot);
      } else if (act === "toggle-type") {
        this.typeOpen = !this.typeOpen;
        if (this.typeOpen) this.historyOpen = false;
        this.sync(this.svc.snapshot);
        if (this.typeOpen) {
          window.setTimeout(() => this.typeInputEl.focus(), 16);
        }
      } else if (act === "dismiss-caption") {
        const lastMsg = this.latestAssistantMessage(this.svc.snapshot.messages);
        if (lastMsg) {
          this.dismissedMessageId = lastMsg.id;
        }
        this.svc.audioOutput.stopSpeaking();
        this.sync(this.svc.snapshot);
      } else if (act === "reset") {
        this.dismissedMessageId = "";
        void this.svc.resetChat();
      } else if (act === "settings") {
        this.historyOpen = false;
        this.typeOpen = false;
        this.sync(this.svc.snapshot);
        navigateToRouteSection("setup", "ai-mcp");
      }
      return;
    }

    const provBtn = target.closest<HTMLButtonElement>("button[data-ai-provider]");
    if (provBtn) {
      e.preventDefault();
      const next = provBtn.dataset.aiProvider as AIProviderID;
      if (next === "antigravity" || next === "claude") {
        void this.svc.updateConfig({ provider: next });
      }
    }
  };

  private handleSubmit = (e: Event): void => {
    e.preventDefault();
    const snap = this.svc.snapshot;
    if (snap.busy) {
      this.svc.cancelActive();
      return;
    }
    const text = this.typeInputEl.value.trim();
    if (!text) return;
    this.typeInputEl.value = "";
    this.typeOpen = false;
    this.dismissedMessageId = "";
    void this.svc.sendPrompt(text, { viaVoice: false });
  };

  private latestAssistantMessage(messages: AIChatMessage[]): AIChatMessage | null {
    for (let i = messages.length - 1; i >= 0; i--) {
      if (messages[i].role === "assistant") {
        return messages[i];
      }
    }
    return null;
  }

  private startWaveformLoop(): void {
    if (this.waveRafId) return;
    const draw = (): void => {
      if (!this.svc.snapshot.listening) {
        this.waveRafId = 0;
        return;
      }
      this.svc.sampleMicWaveformBars(this.waveBars);
      const ctx = this.waveCanvasEl.getContext("2d");
      if (ctx) {
        const dpr = Math.min(2, (typeof window !== "undefined" && window.devicePixelRatio) || 1);
        const cssW = 108;
        const cssH = 26;
        const pw = Math.round(cssW * dpr);
        const ph = Math.round(cssH * dpr);
        if (this.waveCanvasEl.width !== pw || this.waveCanvasEl.height !== ph) {
          this.waveCanvasEl.width = pw;
          this.waveCanvasEl.height = ph;
        }
        ctx.clearRect(0, 0, pw, ph);

        const gap = 2 * dpr;
        const barW = Math.max(2 * dpr, (pw - gap * (WAVEFORM_BARS - 1)) / WAVEFORM_BARS);
        const grad = ctx.createLinearGradient(0, ph, pw, 0);
        grad.addColorStop(0, "#38bdf8");
        grad.addColorStop(0.5, "#a855f7");
        grad.addColorStop(1, "#ec4899");
        ctx.fillStyle = grad;

        for (let i = 0; i < WAVEFORM_BARS; i++) {
          const target = this.waveBars[i];
          const cur = this.smoothWaveBars[i];
          const next = cur + (target - cur) * (target > cur ? 0.42 : 0.18);
          this.smoothWaveBars[i] = next;

          const h = Math.max(3 * dpr, Math.min(ph, next * ph * 0.94));
          const x = i * (barW + gap);
          const y = (ph - h) * 0.5;
          const rad = Math.min(barW * 0.5, h * 0.5);
          ctx.beginPath();
          if (typeof ctx.roundRect === "function") {
            ctx.roundRect(x, y, barW, h, rad);
          } else {
            ctx.rect(x, y, barW, h);
          }
          ctx.fill();
        }
      }
      this.waveRafId = window.requestAnimationFrame(draw);
    };
    this.waveRafId = window.requestAnimationFrame(draw);
  }

  private stopWaveformLoop(): void {
    if (this.waveRafId) {
      window.cancelAnimationFrame(this.waveRafId);
      this.waveRafId = 0;
    }
  }

  private clearCaptionTimer(): void {
    if (this.captionHideTimer !== null) {
      window.clearTimeout(this.captionHideTimer);
      this.captionHideTimer = null;
    }
  }

  private scheduleCaptionAutoHide(msgId: string): void {
    this.clearCaptionTimer();
    this.captionHideTimer = window.setTimeout(() => {
      this.captionHideTimer = null;
      if (this.captionPillEl.matches?.(":hover")) {
        this.scheduleCaptionAutoHide(msgId);
        return;
      }
      if (!this.svc.snapshot.busy && !this.svc.snapshot.audioOutput.speaking) {
        this.dismissedMessageId = msgId;
        this.sync(this.svc.snapshot);
      }
    }, CAPTION_AUTO_HIDE_MS);
  }

  private sync(snap: AIAssistantSnapshot): void {
    const visible = Boolean(snap.available && snap.config.enabled);
    this.el.hidden = !visible;
    this.orbRenderer?.setRunning(visible);

    if (!visible) {
      this.historyOpen = false;
      this.typeOpen = false;
      this.stopWaveformLoop();
      this.clearCaptionTimer();
      return;
    }

    const speaking = snap.audioOutput.speaking;
    this.el.classList.toggle("is-listening", snap.listening);
    this.el.classList.toggle("is-busy", snap.busy);
    this.el.classList.toggle("is-speaking", speaking);

    if (snap.listening) {
      this.orbBtnEl.title = snap.holdToTalk
        ? "Release to send command"
        : "Listening — click again when done";
      this.orbBtnEl.setAttribute("aria-label", "Finish speaking and send");
    } else if (snap.busy) {
      this.orbBtnEl.title = "Working — click to cancel";
      this.orbBtnEl.setAttribute("aria-label", "Cancel active AI request");
    } else if (speaking) {
      this.orbBtnEl.title = "Speaking — click or hold to interrupt and talk";
      this.orbBtnEl.setAttribute("aria-label", "Interrupt speech and talk to AI Assistant");
    } else {
      this.orbBtnEl.title = "Click or hold to talk to AI Assistant (Ctrl+K)";
      this.orbBtnEl.setAttribute("aria-label", "Talk to AI Assistant");
    }

    // 1. Live Waveform + Streaming Transcription Bubble
    if (snap.listening) {
      this.livePillEl.hidden = false;
      const transcript = snap.interimTranscript.trim();
      this.liveTranscriptEl.textContent = transcript || "Listening...";
      this.liveTranscriptEl.classList.toggle("is-placeholder", !transcript);
      this.liveHintEl.textContent = snap.holdToTalk
        ? "Release orb to send"
        : "Tap orb to send · Esc to cancel";
      this.startWaveformLoop();
    } else {
      this.livePillEl.hidden = true;
      this.stopWaveformLoop();
    }

    // 2. Satellite Rim Buttons & Popovers
    this.historyBtnEl.classList.toggle("is-active", this.historyOpen);
    this.historyBtnEl.setAttribute("aria-expanded", this.historyOpen ? "true" : "false");
    this.typeBtnEl.classList.toggle("is-active", this.typeOpen);
    this.typeBtnEl.setAttribute("aria-expanded", this.typeOpen ? "true" : "false");

    this.historyPopoverEl.hidden = !this.historyOpen;
    this.typePopoverEl.hidden = !this.typeOpen;
    this.typeSubmitBtn.disabled = snap.busy;

    if (this.historyOpen) {
      this.renderProviders(snap);
      this.renderHistoryFeed(snap);
    }

    // 3. Minimal Latest-Message Caption Pill (hidden when listening or viewing full history)
    const lastAssistant = this.latestAssistantMessage(snap.messages);
    const showVoiceError = Boolean(snap.voiceError && !snap.listening && !this.historyOpen);

    if (snap.listening || this.historyOpen) {
      this.captionPillEl.hidden = true;
      this.clearCaptionTimer();
      return;
    }

    if (showVoiceError) {
      this.captionPillEl.hidden = false;
      this.captionPillEl.classList.add("is-error");
      this.captionToolEl.hidden = true;
      this.captionTextEl.textContent = snap.voiceError;
      this.clearCaptionTimer();
      return;
    }

    this.captionPillEl.classList.remove("is-error");

    if (!lastAssistant || lastAssistant.id === this.dismissedMessageId) {
      this.captionPillEl.hidden = true;
      this.clearCaptionTimer();
      return;
    }

    const activeTool =
      [...lastAssistant.tools].reverse().find((t) => !t.done) ??
      (lastAssistant.streaming && lastAssistant.tools.length > 0
        ? lastAssistant.tools[lastAssistant.tools.length - 1]
        : null);

    const hasText = Boolean(lastAssistant.text.trim() || lastAssistant.error);
    if (!activeTool && !hasText && !lastAssistant.streaming) {
      this.captionPillEl.hidden = true;
      return;
    }

    this.captionPillEl.hidden = false;
    if (activeTool && lastAssistant.streaming) {
      this.captionToolEl.hidden = false;
      this.captionToolEl.innerHTML = `<span class="ai-tool-spinner" aria-hidden="true"></span><span>${esc(humanizeToolName(activeTool.tool))}…</span>`;
    } else if (lastAssistant.streaming && !hasText) {
      this.captionToolEl.hidden = false;
      this.captionToolEl.innerHTML = `<span class="ai-tool-spinner" aria-hidden="true"></span><span>Thinking…</span>`;
    } else {
      this.captionToolEl.hidden = true;
    }

    if (lastAssistant.error) {
      this.captionPillEl.classList.add("is-error");
      this.captionTextEl.textContent = lastAssistant.error;
    } else if (lastAssistant.text.trim()) {
      this.captionTextEl.innerHTML = formatAssistantMarkdown(lastAssistant.text.trim());
    } else {
      this.captionTextEl.innerHTML = "";
    }

    const msgStateKey = `${lastAssistant.id}:${lastAssistant.streaming ? "1" : "0"}:${speaking ? "1" : "0"}:${lastAssistant.text.length}:${lastAssistant.error || ""}`;
    if (msgStateKey !== this.lastCaptionMsgKey) {
      this.lastCaptionMsgKey = msgStateKey;
      if (!lastAssistant.streaming && !speaking) {
        this.scheduleCaptionAutoHide(lastAssistant.id);
      } else {
        this.clearCaptionTimer();
      }
    }
  }

  private renderProviders(snap: AIAssistantSnapshot): void {
    const loggedInProviders = snap.providers.filter((p) => p.installed && p.loggedIn);
    if (loggedInProviders.length <= 1) {
      this.providersEl.hidden = true;
      this.providersEl.innerHTML = "";
      this.lastProvidersSig = "single";
      return;
    }
    this.providersEl.hidden = false;
    const sig = JSON.stringify({
      active: snap.config.provider,
      busy: snap.busy,
      p: loggedInProviders.map((p) => p.id),
    });
    if (sig === this.lastProvidersSig) return;
    this.lastProvidersSig = sig;

    this.providersEl.innerHTML = loggedInProviders
      .map((p) => {
        const isActive = snap.config.provider === p.id;
        const shortName = p.id === "antigravity" ? "Antigravity" : "Claude";
        return `
          <button
            type="button"
            class="ai-provider-pill ${isActive ? "is-active" : ""}"
            data-ai-provider="${esc(p.id)}"
            data-testid="ai-provider-${esc(p.id)}"
            ${snap.busy ? "disabled" : ""}
          >
            <span class="ai-provider-dot is-online" aria-hidden="true"></span>
            <span>${esc(shortName)}</span>
          </button>`;
      })
      .join("");
  }

  private renderHistoryFeed(snap: AIAssistantSnapshot): void {
    const sig = JSON.stringify({
      m: snap.messages.map((m) => ({
        id: m.id,
        t: m.text,
        s: m.streaming,
        e: m.error,
        tc: m.tools.map((x) => `${x.id}:${x.done}:${x.durationMs ?? ""}`),
      })),
    });
    if (sig === this.lastHistorySig) return;
    this.lastHistorySig = sig;

    if (snap.messages.length === 0) {
      this.historyFeedEl.innerHTML = `
        <div class="ai-history-empty">
          No messages in this conversation yet. Click or hold the orb to talk.
        </div>`;
      return;
    }

    this.historyFeedEl.innerHTML = snap.messages
      .map((msg) => this.renderMessageBubble(msg))
      .join("");
    this.historyFeedEl.scrollTop = this.historyFeedEl.scrollHeight;
  }

  private renderMessageBubble(msg: AIChatMessage): string {
    if (msg.role === "user") {
      return `
        <div class="ai-msg ai-msg-user">
          <div class="ai-msg-bubble">
            ${msg.viaVoice ? `<span class="ai-msg-voice-tag" title="Spoken via microphone">${icons.mic(11)}</span>` : ""}
            <span>${esc(msg.text)}</span>
          </div>
        </div>`;
    }

    const toolsHtml =
      msg.tools.length > 0
        ? `<div class="ai-msg-tools">
            ${msg.tools
              .map(
                (t) => `
              <span class="ai-tool-chip ${t.done ? "is-done" : "is-running"}">
                <span class="ai-tool-chip-icon">${t.done ? icons.check(11) : '<span class="ai-tool-spinner"></span>'}</span>
                <span class="mono">${esc(t.tool)}</span>
              </span>`
              )
              .join("")}
          </div>`
        : "";

    const bodyHtml = msg.text
      ? `<div class="ai-msg-text">${formatAssistantMarkdown(msg.text)}</div>`
      : msg.streaming && msg.tools.length === 0 && !msg.error
        ? `<div class="ai-msg-thinking"><span class="ai-tool-spinner"></span><span>Thinking...</span></div>`
        : "";

    const errHtml = msg.error ? `<div class="ai-msg-error">${esc(msg.error)}</div>` : "";

    return `
      <div class="ai-msg ai-msg-assistant">
        ${toolsHtml}
        ${bodyHtml || errHtml ? `<div class="ai-msg-card">${bodyHtml}${errHtml}</div>` : ""}
      </div>`;
  }
}
