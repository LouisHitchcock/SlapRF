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
import { AiOrbFrameState, AiOrbRenderer } from "./AiOrbRenderer";

const INNER_WAVE_SAMPLE_BARS = 16;
const DRAG_THRESHOLD_PX = 6;

function formatAssistantMarkdown(raw: string): string {
  const safe = esc(raw);
  return safe
    .replace(/`([^`\n]+)`/g, '<code class="mono ai-inline-code">$1</code>')
    .replace(/\*\*([^*\n]+)\*\*/g, "<strong>$1</strong>")
    .replace(/\n/g, "<br/>");
}

function clamp(val: number, min: number, max: number): number {
  if (max < min) return min;
  return Math.min(Math.max(val, min), max);
}

/**
 * Subtle Microphone Circle + Full Chat Window for the built-in AI Assistant (SlapRF Portable).
 *
 * - **Orb Mode (default)**:
 *   - Anchors underneath the left sidebar's Theme switcher by default, and can be dragged freely
 *     anywhere on screen simply by dragging the circle itself (no separate drag handle).
 *   - Stationary solid interior circle with a crisp Microphone icon and a quiet thin outer ring.
 *   - **Click once** to start listening (mic transforms into an in-circle live waveform, with a
 *     fixed-width scrolling live transcript strip directly underneath); **click again** to stop
 *     listening and send.
 *   - Shows interlocking rotating gears inside the circle while working, and an organic morphing
 *     voice ring while speaking — with no distracting rainbow swirls, no "Thinking" bubble, and
 *     no spoken-reply text bubble cluttering the screen.
 * - **Chat Mode (expanded)**:
 *   - Expanding to Chat hides the orb completely and opens a wider, draggable Chat Assistant window
 *     with distinct non-neon user vs assistant message surfaces.
 */
export class AiAssistantDrawer extends Component {
  private readonly svc: AiAssistantService;
  private orbRenderer: AiOrbRenderer | null = null;

  // Orb Mode elements
  private orbViewEl!: HTMLElement;
  private orbBtnEl!: HTMLButtonElement;
  private orbCanvasEl!: HTMLCanvasElement;
  private orbMicIconEl!: HTMLElement;
  private openChatBtnEl!: HTMLButtonElement;
  private liveTranscriptWrapEl!: HTMLElement;
  private liveTranscriptTextEl!: HTMLElement;
  private errorPillEl!: HTMLElement;
  private errorTextEl!: HTMLElement;

  // Chat Window Mode elements (replaces the orb completely when open)
  private chatWinEl!: HTMLElement;
  private chatHeadEl!: HTMLElement;
  private providersEl!: HTMLElement;
  private chatFeedEl!: HTMLElement;
  private chatInputEl!: HTMLInputElement;
  private chatMicBtnEl!: HTMLButtonElement;
  private chatSendBtnEl!: HTMLButtonElement;
  private chatLiveStripEl!: HTMLElement;
  private chatLiveTextEl!: HTMLElement;

  private readonly waveSampleBuf = new Float32Array(INNER_WAVE_SAMPLE_BARS);
  private dismissedErrorKey = "";
  private lastFeedSig = "";
  private lastProvidersSig = "";
  private lastMicCutOffState: boolean | null = null;

  // Chat Window dictation-to-textbox state (streams spoken words directly into chatInputEl; only sends on Send)
  private dictatingIntoInput = false;
  private dictationBaseInput = "";
  private lastSyncedDictationTranscript = "";

  // Drag / click gesture state (shared for dragging the orb itself OR dragging the chat window header)
  private customOrbPos: { left: number; top: number } | null = null;
  private customChatPos: { left: number; top: number } | null = null;
  private activePointerId: number | null = null;
  private pointerTargetKind: "orb" | "chat-head" | null = null;
  private pointerStartX = 0;
  private pointerStartY = 0;
  private pointerOriginLeft = 0;
  private pointerOriginTop = 0;
  private pointerDragged = false;

  private sidebarResizeObserver: ResizeObserver | null = null;
  private sidebarMutationObserver: MutationObserver | null = null;

  constructor(el: HTMLElement, svc: AiAssistantService = sharedAiAssistantService) {
    super(el);
    this.svc = svc;

    this.buildFrame();
    this.orbRenderer = new AiOrbRenderer(this.orbCanvasEl, () => this.sampleOrbState());

    this.listen(el, "click", this.handleClick);
    this.listen(el, "submit", this.handleSubmit);

    this.orbBtnEl.addEventListener("pointerdown", this.handleOrbPointerDown);
    this.chatHeadEl.addEventListener("pointerdown", this.handleChatHeadPointerDown);
    window.addEventListener("pointermove", this.handleGlobalPointerMove);
    window.addEventListener("pointerup", this.handleGlobalPointerUp);
    window.addEventListener("pointercancel", this.handleGlobalPointerUp);
    window.addEventListener("resize", this.handleWindowResize);
    window.addEventListener("keydown", this.handleGlobalKeyDown, true);

    this.observeSidebarThemeAnchor();

    this.onDispose(() => {
      this.orbRenderer?.destroy();
      this.orbRenderer = null;
      this.sidebarResizeObserver?.disconnect();
      this.sidebarResizeObserver = null;
      this.sidebarMutationObserver?.disconnect();
      this.sidebarMutationObserver = null;
      this.orbBtnEl.removeEventListener("pointerdown", this.handleOrbPointerDown);
      this.chatHeadEl.removeEventListener("pointerdown", this.handleChatHeadPointerDown);
      window.removeEventListener("pointermove", this.handleGlobalPointerMove);
      window.removeEventListener("pointerup", this.handleGlobalPointerUp);
      window.removeEventListener("pointercancel", this.handleGlobalPointerUp);
      window.removeEventListener("resize", this.handleWindowResize);
      window.removeEventListener("keydown", this.handleGlobalKeyDown, true);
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
      <div class="ai-orb-view" data-ai-orb-view data-testid="ai-orb-view">
        <div class="ai-error-pill" data-ai-error-pill data-testid="ai-error-pill" hidden>
          <span class="ai-error-text" data-ai-error-text></span>
          <button
            type="button"
            class="ai-error-dismiss"
            data-ai-action="dismiss-error"
            title="Dismiss"
            aria-label="Dismiss error"
          >
            ${icons.close(12)}
          </button>
        </div>

        <div class="ai-orb-cluster">
          <button
            type="button"
            class="ai-orb-core-btn"
            data-ai-orb-btn
            data-testid="ai-orb-btn"
            title="Click to talk to AI Assistant (drag to move)"
            aria-label="Talk to AI Assistant"
          >
            <canvas class="ai-orb-canvas" data-ai-orb-canvas width="136" height="136" aria-hidden="true"></canvas>
            <span class="ai-orb-mic-icon" data-ai-mic-icon aria-hidden="true">${icons.mic(18)}</span>
          </button>

          <button
            type="button"
            class="ai-orb-sat-btn"
            data-ai-action="open-chat"
            data-testid="ai-orb-chat-btn"
            title="Open chat window"
            aria-label="Open AI Assistant chat window"
          >
            ${icons.chat(12)}
          </button>
        </div>

        <div
          class="ai-live-transcript-strip"
          data-ai-live-strip
          data-testid="ai-live-transcript-pill"
          hidden
        >
          <div class="ai-live-transcript-scroll" data-ai-live-transcript></div>
        </div>
      </div>

      <div class="ai-chat-window" data-ai-chat-window data-testid="ai-chat-window" hidden>
        <div class="ai-chat-head" data-ai-chat-head>
          <div class="ai-chat-head-left">
            <span class="ai-chat-title">AI Assistant</span>
            <div class="ai-drawer-providers" data-ai-providers role="group" aria-label="AI provider" hidden></div>
          </div>
          <div class="ai-chat-actions">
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
              data-ai-action="close-chat"
              data-testid="ai-chat-close-btn"
              title="Collapse back to microphone button"
              aria-label="Collapse chat to microphone button"
            >
              ${icons.chevronDown(16)}
            </button>
          </div>
        </div>

        <div class="ai-chat-feed" data-ai-feed></div>

        <div class="ai-chat-live-bar" data-ai-chat-live-bar hidden>
          <span class="ai-chat-live-dot" aria-hidden="true"></span>
          <div class="ai-chat-live-scroll" data-ai-chat-live-text></div>
        </div>

        <form
          class="ai-chat-composer"
          data-ai-composer
          data-non-credential-form
          autocomplete="off"
        >
          <input
            type="text"
            class="ai-chat-input"
            data-ai-input
            data-testid="ai-drawer-input"
            placeholder="Message AI Assistant..."
            aria-label="Message AI Assistant"
          />
          <button
            type="button"
            class="ai-chat-mic-btn"
            data-ai-action="toggle-voice"
            data-testid="ai-chat-mic-btn"
            title="Click to talk"
            aria-label="Toggle voice input"
          >
            ${icons.mic(15)}
          </button>
          <button
            type="submit"
            class="ai-chat-send-btn"
            data-ai-submit
            data-testid="ai-drawer-send-btn"
            title="Send"
            aria-label="Send"
          >
            ${icons.send(14)}
          </button>
        </form>
      </div>`;

    this.orbViewEl = this.el.querySelector<HTMLElement>("[data-ai-orb-view]")!;
    this.orbBtnEl = this.el.querySelector<HTMLButtonElement>("[data-ai-orb-btn]")!;
    this.orbCanvasEl = this.el.querySelector<HTMLCanvasElement>("[data-ai-orb-canvas]")!;
    this.orbMicIconEl = this.el.querySelector<HTMLElement>("[data-ai-mic-icon]")!;
    this.openChatBtnEl = this.el.querySelector<HTMLButtonElement>('[data-ai-action="open-chat"]')!;
    this.liveTranscriptWrapEl = this.el.querySelector<HTMLElement>("[data-ai-live-strip]")!;
    this.liveTranscriptTextEl = this.el.querySelector<HTMLElement>("[data-ai-live-transcript]")!;
    this.errorPillEl = this.el.querySelector<HTMLElement>("[data-ai-error-pill]")!;
    this.errorTextEl = this.el.querySelector<HTMLElement>("[data-ai-error-text]")!;

    this.chatWinEl = this.el.querySelector<HTMLElement>("[data-ai-chat-window]")!;
    this.chatHeadEl = this.el.querySelector<HTMLElement>("[data-ai-chat-head]")!;
    this.providersEl = this.el.querySelector<HTMLElement>("[data-ai-providers]")!;
    this.chatFeedEl = this.el.querySelector<HTMLElement>("[data-ai-feed]")!;
    this.chatInputEl = this.el.querySelector<HTMLInputElement>("[data-ai-input]")!;
    this.chatMicBtnEl = this.el.querySelector<HTMLButtonElement>('[data-ai-action="toggle-voice"]')!;
    this.chatSendBtnEl = this.el.querySelector<HTMLButtonElement>("[data-ai-submit]")!;
    this.chatLiveStripEl = this.el.querySelector<HTMLElement>("[data-ai-chat-live-bar]")!;
    this.chatLiveTextEl = this.el.querySelector<HTMLElement>("[data-ai-chat-live-text]")!;
  }

  private observeSidebarThemeAnchor(): void {
    if (typeof document === "undefined") return;
    const sidebar = document.querySelector<HTMLElement>(".sidebar");
    if (!sidebar) return;

    if (typeof ResizeObserver === "function") {
      this.sidebarResizeObserver = new ResizeObserver(() => {
        if (!this.customOrbPos && !this.el.hidden && !this.svc.snapshot.drawerOpen) {
          this.applyPosition(false);
        }
      });
      this.sidebarResizeObserver.observe(sidebar);
    }

    if (typeof MutationObserver === "function") {
      this.sidebarMutationObserver = new MutationObserver(() => {
        if (!this.customOrbPos && !this.el.hidden && !this.svc.snapshot.drawerOpen) {
          this.applyPosition(false);
        }
      });
      this.sidebarMutationObserver.observe(sidebar, {
        attributes: true,
        subtree: true,
        attributeFilter: ["hidden", "class", "style"],
      });
    }
  }

  private sampleOrbState(): AiOrbFrameState {
    const snap = this.svc.snapshot;
    if (snap.listening) {
      this.svc.sampleMicWaveformBars(this.waveSampleBuf);
      return {
        mode: "listening",
        level: this.svc.getMicLevel(),
        bars: this.waveSampleBuf,
      };
    }
    if (snap.audioOutput.speaking) {
      return {
        mode: "speaking",
        level: this.svc.audioOutput.getOutputLevel(),
      };
    }
    if (snap.busy || snap.audioOutput.synthesizing) {
      return {
        mode: "thinking",
        level: 0.45,
      };
    }
    return {
      mode: "idle",
      level: 0,
    };
  }

  private handleOrbPointerDown = (e: PointerEvent): void => {
    if (e.button !== 0 && e.pointerType === "mouse") return;
    e.preventDefault();
    const snap = this.svc.snapshot;
    if (!snap.available || !snap.config.enabled) return;

    const rect = this.el.getBoundingClientRect();
    this.activePointerId = e.pointerId;
    this.pointerTargetKind = "orb";
    this.pointerStartX = e.clientX;
    this.pointerStartY = e.clientY;
    this.pointerOriginLeft = rect.left;
    this.pointerOriginTop = rect.top;
    this.pointerDragged = false;
  };

  private handleChatHeadPointerDown = (e: PointerEvent): void => {
    if (e.button !== 0 && e.pointerType === "mouse") return;
    const target = e.target as HTMLElement | null;
    if (target?.closest("button")) return;
    e.preventDefault();

    const rect = this.el.getBoundingClientRect();
    this.activePointerId = e.pointerId;
    this.pointerTargetKind = "chat-head";
    this.pointerStartX = e.clientX;
    this.pointerStartY = e.clientY;
    this.pointerOriginLeft = rect.left;
    this.pointerOriginTop = rect.top;
    this.pointerDragged = false;
  };

  private handleGlobalPointerMove = (e: PointerEvent): void => {
    if (this.activePointerId === null || e.pointerId !== this.activePointerId) return;
    const dx = e.clientX - this.pointerStartX;
    const dy = e.clientY - this.pointerStartY;
    if (!this.pointerDragged && Math.hypot(dx, dy) < DRAG_THRESHOLD_PX) {
      return;
    }
    this.pointerDragged = true;
    this.el.classList.add("is-dragging");

    const rect = this.el.getBoundingClientRect();
    const w = this.pointerTargetKind === "chat-head" ? rect.width || 480 : 68;
    const h = this.pointerTargetKind === "chat-head" ? rect.height || 540 : 68;
    const vw = typeof window !== "undefined" && window.innerWidth > 0 ? window.innerWidth : 1280;
    const vh = typeof window !== "undefined" && window.innerHeight > 0 ? window.innerHeight : 800;

    const nextPos = {
      left: Math.round(clamp(this.pointerOriginLeft + dx, 8, vw - w - 8)),
      top: Math.round(clamp(this.pointerOriginTop + dy, 8, vh - h - 8)),
    };
    if (this.pointerTargetKind === "chat-head") {
      this.customChatPos = nextPos;
      this.applyPosition(true);
    } else {
      this.customOrbPos = nextPos;
      this.applyPosition(false);
    }
  };

  private handleGlobalPointerUp = (e: PointerEvent): void => {
    if (this.activePointerId === null || e.pointerId !== this.activePointerId) return;
    const kind = this.pointerTargetKind;
    const wasDragged = this.pointerDragged;
    this.activePointerId = null;
    this.pointerTargetKind = null;
    this.pointerDragged = false;
    this.el.classList.remove("is-dragging");

    if (kind === "orb" && !wasDragged && e.type !== "pointercancel") {
      this.activateOrbClick();
    }
  };

  private isSelectedProviderCutOff(snap: AIAssistantSnapshot): boolean {
    const selected = snap.providers.find((p) => p.id === snap.config.provider);
    return !selected || !selected.installed || !selected.loggedIn;
  }

  private selectedProviderDisplayName(id: AIProviderID): string {
    return id === "antigravity" ? "Gemini" : id === "codex" ? "Codex" : "Claude";
  }

  private activateOrbClick(): void {
    const snap = this.svc.snapshot;
    if (!snap.available || !snap.config.enabled) return;

    if (this.isSelectedProviderCutOff(snap)) {
      navigateToRouteSection("setup", "ai-assistant");
      return;
    }

    if (snap.busy) {
      this.svc.cancelActive();
      return;
    }
    if (snap.audioOutput.speaking || snap.audioOutput.synthesizing) {
      this.svc.audioOutput.stopSpeaking();
      if (snap.voiceSupported) {
        this.svc.startVoiceListening();
      }
      return;
    }
    if (!snap.voiceSupported) {
      this.svc.openDrawer();
      window.setTimeout(() => this.chatInputEl.focus(), 16);
      return;
    }
    // Antigravity-style toggle: click once to start listening (waveform), click again to stop and send
    this.svc.toggleVoiceListening();
  }

  private isMobileViewport(): boolean {
    return typeof window !== "undefined" && window.innerWidth > 0 && window.innerWidth <= 860;
  }

  private handleWindowResize = (): void => {
    if (this.isMobileViewport()) {
      if (this.svc.snapshot.drawerOpen) {
        this.svc.closeDrawer();
      }
      this.el.hidden = true;
      this.orbRenderer?.setRunning(false);
      return;
    }
    this.sync(this.svc.snapshot);
  };

  private computeDefaultThemeUnderneathPos(): { left: number; top: number } | null {
    if (typeof document === "undefined" || typeof window === "undefined") return null;
    const themeRow = document.querySelector<HTMLElement>("[data-theme-toggler-row]");
    if (!themeRow) return null;
    const r = themeRow.getBoundingClientRect();
    if (r.width <= 0 || r.height <= 0) return null;

    const vh = window.innerHeight || 800;
    const vw = window.innerWidth || 1280;
    const orbBoxW = 68;
    const orbBoxH = 68;
    const centeredLeft = Math.round(r.left + r.width * 0.5 - orbBoxW * 0.5);
    const belowTop = Math.round(r.bottom + 12);
    return {
      left: clamp(centeredLeft, 8, vw - orbBoxW - 8),
      top: clamp(belowTop, 8, vh - orbBoxH - 12),
    };
  }

  private applyPosition(chatMode: boolean): void {
    const vw = typeof window !== "undefined" && window.innerWidth > 0 ? window.innerWidth : 1280;
    const vh = typeof window !== "undefined" && window.innerHeight > 0 ? window.innerHeight : 800;

    if (chatMode) {
      if (this.customChatPos) {
        const rect = this.chatWinEl.getBoundingClientRect();
        const w = rect.width || Math.min(480, vw - 24);
        const h = rect.height || Math.min(560, vh - 32);
        const clampedLeft = Math.round(clamp(this.customChatPos.left, 10, vw - w - 10));
        const clampedTop = Math.round(clamp(this.customChatPos.top, 10, vh - h - 10));
        this.el.classList.add("has-custom-pos");
        this.el.style.left = `${clampedLeft}px`;
        this.el.style.top = `${clampedTop}px`;
        this.el.style.right = "auto";
        this.el.style.bottom = "auto";
        this.el.style.transform = "none";
        return;
      }
      // Default chat window anchor: bottom-left (right over the sidebar/theme corner, cleanly inside viewport)
      this.el.classList.remove("has-custom-pos");
      this.el.style.left = "14px";
      this.el.style.bottom = "16px";
      this.el.style.top = "auto";
      this.el.style.right = "auto";
      this.el.style.transform = "none";
      return;
    }

    if (this.customOrbPos) {
      const clampedLeft = Math.round(clamp(this.customOrbPos.left, 8, vw - 76));
      const clampedTop = Math.round(clamp(this.customOrbPos.top, 8, vh - 76));
      this.el.classList.add("has-custom-pos");
      this.el.style.left = `${clampedLeft}px`;
      this.el.style.top = `${clampedTop}px`;
      this.el.style.right = "auto";
      this.el.style.bottom = "auto";
      this.el.style.transform = "none";
      this.syncOrbOverlayEdgeClamps(clampedLeft, vw);
      return;
    }

    const belowTheme = this.computeDefaultThemeUnderneathPos();
    if (belowTheme) {
      this.el.classList.remove("has-custom-pos");
      this.el.style.left = `${belowTheme.left}px`;
      this.el.style.top = `${belowTheme.top}px`;
      this.el.style.right = "auto";
      this.el.style.bottom = "auto";
      this.el.style.transform = "none";
      this.syncOrbOverlayEdgeClamps(belowTheme.left, vw);
      return;
    }

    // Mobile / fallback when desktop sidebar theme row is hidden
    this.el.classList.remove("has-custom-pos");
    this.el.style.left = "";
    this.el.style.top = "";
    this.el.style.right = "";
    this.el.style.bottom = "";
    this.el.style.transform = "";
    const fallbackRect = this.el.getBoundingClientRect();
    this.syncOrbOverlayEdgeClamps(fallbackRect.width > 0 ? fallbackRect.left : 14, vw);
  }

  /**
   * Keeps out-of-flow floating overlays (live transcript underneath, error pill above) centered on
   * the stationary 68x68 orb while clamping them inside the viewport if the orb is near a screen edge.
   */
  private syncOrbOverlayEdgeClamps(orbLeft: number, vw: number): void {
    const orbCenterX = orbLeft + 34;
    const stripHalfW = 98; // 196px / 2
    let stripShift = 0;
    if (orbCenterX - stripHalfW < 8) {
      stripShift = 8 - (orbCenterX - stripHalfW);
    } else if (orbCenterX + stripHalfW > vw - 8) {
      stripShift = vw - 8 - (orbCenterX + stripHalfW);
    }
    this.liveTranscriptWrapEl.style.setProperty("--ai-strip-shift-x", `${Math.round(stripShift)}px`);

    const errHalfW = 120; // 240px max-width / 2
    let errShift = 0;
    if (orbCenterX - errHalfW < 8) {
      errShift = 8 - (orbCenterX - errHalfW);
    } else if (orbCenterX + errHalfW > vw - 8) {
      errShift = vw - 8 - (orbCenterX + errHalfW);
    }
    this.errorPillEl.style.setProperty("--ai-error-shift-x", `${Math.round(errShift)}px`);
  }

  private applyFinalChatDictation(finalText: string): void {
    const cleanFinal = finalText.trim();
    const combined = [this.dictationBaseInput, cleanFinal].filter(Boolean).join(" ").trim();
    if (combined) {
      this.chatInputEl.value = combined;
    }
    this.dictatingIntoInput = false;
    this.dictationBaseInput = "";
    this.lastSyncedDictationTranscript = "";
    if (this.svc.snapshot.drawerOpen) {
      this.chatInputEl.focus();
      const end = this.chatInputEl.value.length;
      try {
        this.chatInputEl.setSelectionRange(end, end);
      } catch {
        // Ignore selection errors in non-interactive environments
      }
      this.chatInputEl.scrollLeft = this.chatInputEl.scrollWidth;
    }
  }

  private toggleChatVoiceDictation(): void {
    const snap = this.svc.snapshot;
    if (snap.listening) {
      // Clicking the mic icon while transcribing in the Chat Window stops recording WITHOUT sending,
      // depositing the transcribed text into the text box so the user only sends when clicking Send!
      this.svc.finishVoiceListening({
        autoSend: false,
        viaVoice: false,
        onFinalText: (finalText) => this.applyFinalChatDictation(finalText),
      });
      return;
    }
    this.dictationBaseInput = this.chatInputEl.value.trim();
    this.dictatingIntoInput = true;
    this.lastSyncedDictationTranscript = "";
    this.svc.startVoiceListening({
      autoSend: false,
      viaVoice: false,
      onFinalText: (finalText) => this.applyFinalChatDictation(finalText),
    });
  }

  private handleGlobalKeyDown = (e: KeyboardEvent): void => {
    if (this.isMobileViewport()) return;
    const snap = this.svc.snapshot;
    if (!snap.available || !snap.config.enabled) return;

    if ((e.ctrlKey || e.metaKey) && !e.altKey && e.key.toLowerCase() === "k") {
      e.preventDefault();
      e.stopImmediatePropagation();
      if (e.shiftKey || !snap.voiceSupported) {
        if (snap.drawerOpen) {
          this.svc.closeDrawer();
        } else {
          this.svc.openDrawer();
          window.setTimeout(() => this.chatInputEl.focus(), 16);
        }
      } else if (this.isSelectedProviderCutOff(snap)) {
        navigateToRouteSection("setup", "ai-assistant");
      } else if (snap.drawerOpen) {
        this.toggleChatVoiceDictation();
      } else {
        this.svc.toggleVoiceListening();
      }
      return;
    }

    if (e.key === "Escape") {
      if (snap.listening) {
        e.preventDefault();
        e.stopImmediatePropagation();
        if (snap.drawerOpen && this.dictatingIntoInput) {
          this.chatInputEl.value = this.dictationBaseInput;
          this.dictatingIntoInput = false;
          this.dictationBaseInput = "";
          this.lastSyncedDictationTranscript = "";
        }
        this.svc.stopVoiceListening();
        return;
      }
      if (snap.drawerOpen) {
        const targetNode = e.target instanceof Node ? e.target : null;
        const focusedInsideAssistant =
          (targetNode !== null && this.el.contains(targetNode)) ||
          (typeof document !== "undefined" &&
            document.activeElement !== null &&
            this.el.contains(document.activeElement));
        const hasOpenModalUnderneath =
          typeof document !== "undefined" &&
          Boolean(
            document.querySelector(
              ".slaprf-modal-backdrop:not([hidden]):not(.is-closing), .confirm-modal-backdrop:not([hidden]):not(.is-closing), .modal-backdrop:not([hidden]):not(.is-closing)"
            )
          );
        if (focusedInsideAssistant || !hasOpenModalUnderneath) {
          e.preventDefault();
          e.stopImmediatePropagation();
          this.svc.closeDrawer();
        }
      }
    }
  };

  private handleClick = (e: Event): void => {
    const target = e.target as HTMLElement | null;
    if (!target) return;

    // Keyboard activation (Enter / Space) on the orb button when pointerdown wasn't triggered
    const orbCore = target.closest<HTMLButtonElement>("[data-ai-orb-btn]");
    if (orbCore && (e as MouseEvent).detail === 0) {
      e.preventDefault();
      this.activateOrbClick();
      return;
    }

    const actBtn = target.closest<HTMLElement>("[data-ai-action]");
    if (actBtn) {
      e.preventDefault();
      const act = actBtn.dataset.aiAction;
      if (act === "open-chat") {
        if (this.svc.snapshot.listening) {
          this.dictationBaseInput = this.chatInputEl.value.trim();
          this.dictatingIntoInput = true;
          this.lastSyncedDictationTranscript = "";
          this.svc.setActiveVoiceSessionPolicy({
            autoSend: false,
            viaVoice: false,
            onFinalText: (finalText) => this.applyFinalChatDictation(finalText),
          });
        }
        this.svc.openDrawer();
        window.setTimeout(() => this.chatInputEl.focus(), 16);
      } else if (act === "close-chat") {
        if (this.svc.snapshot.listening) {
          this.dictatingIntoInput = false;
          this.dictationBaseInput = "";
          this.lastSyncedDictationTranscript = "";
          this.svc.setActiveVoiceSessionPolicy({
            autoSend: true,
            viaVoice: true,
            onFinalText: undefined,
          });
        }
        this.svc.closeDrawer();
      } else if (act === "toggle-voice") {
        const snap = this.svc.snapshot;
        if (snap.busy) {
          this.svc.cancelActive();
        } else {
          this.toggleChatVoiceDictation();
        }
      } else if (act === "dismiss-error") {
        this.dismissedErrorKey = this.currentErrorKey(this.svc.snapshot);
        this.sync(this.svc.snapshot);
      } else if (act === "reset") {
        this.dismissedErrorKey = "";
        this.dictatingIntoInput = false;
        this.dictationBaseInput = "";
        this.lastSyncedDictationTranscript = "";
        void this.svc.resetChat();
      } else if (act === "settings") {
        this.svc.closeDrawer();
        navigateToRouteSection("setup", "ai-assistant");
      }
      return;
    }

    const provBtn = target.closest<HTMLButtonElement>("button[data-ai-provider]");
    if (provBtn) {
      e.preventDefault();
      const next = provBtn.dataset.aiProvider as AIProviderID;
      if (next === "antigravity" || next === "claude" || next === "codex") {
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
    if (snap.listening) {
      // Clicking Send while actively transcribing automatically stops the recording
      // and sends whatever has been transcribed so far!
      const prefix = this.dictatingIntoInput ? this.dictationBaseInput : "";
      const capturedInterim = snap.interimTranscript.trim();
      const currentBoxText = this.chatInputEl.value.trim();
      const liveFallback =
        currentBoxText || [prefix, capturedInterim].filter(Boolean).join(" ").trim();
      this.dictatingIntoInput = false;
      this.dictationBaseInput = "";
      this.lastSyncedDictationTranscript = "";
      this.chatInputEl.value = "";
      this.dismissedErrorKey = "";
      this.svc.finishVoiceListening({
        autoSend: true,
        viaVoice: false,
        prefixText: prefix,
        fallbackText: liveFallback,
        capturedInterim,
        onFinalText: undefined,
      });
      return;
    }
    const text = this.chatInputEl.value.trim();
    if (!text) return;
    this.chatInputEl.value = "";
    this.dismissedErrorKey = "";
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

  private currentErrorKey(snap: AIAssistantSnapshot): string {
    if (snap.voiceError) return `voice:${snap.voiceError}`;
    const last = this.latestAssistantMessage(snap.messages);
    if (last?.error) return `msg:${last.id}:${last.error}`;
    return "";
  }

  private sync(snap: AIAssistantSnapshot): void {
    const visible = Boolean(snap.available && snap.config.enabled && !this.isMobileViewport());
    this.el.hidden = !visible;

    if (!visible) {
      this.orbRenderer?.setRunning(false);
      return;
    }

    const chatMode = Boolean(snap.drawerOpen);
    const speaking = snap.audioOutput.speaking;
    const thinking = snap.busy || snap.audioOutput.synthesizing;
    const providerCutOff = this.isSelectedProviderCutOff(snap);

    // Mutually exclusive: when expanded into Chat Mode, the orb goes away completely!
    this.orbViewEl.hidden = chatMode;
    this.chatWinEl.hidden = !chatMode;
    this.el.classList.toggle("is-chat-open", chatMode);
    this.el.classList.toggle("is-listening", snap.listening);
    this.el.classList.toggle("is-busy", thinking);
    this.el.classList.toggle("is-speaking", speaking);
    this.el.classList.toggle("is-provider-cutoff", providerCutOff);

    this.applyPosition(chatMode);
    this.orbRenderer?.setRunning(!chatMode);
    if (!chatMode) {
      this.orbRenderer?.kick();
    }

    if (!chatMode) {
      // Center microphone SVG is visible ONLY when idle; active states draw waveform / spinner / voice bars inside the circle
      const isIdle = !snap.listening && !thinking && !speaking;
      this.orbMicIconEl.hidden = !isIdle;
      if (this.lastMicCutOffState !== providerCutOff) {
        this.lastMicCutOffState = providerCutOff;
        this.orbMicIconEl.innerHTML = providerCutOff ? icons.micOff(18) : icons.mic(18);
      }

      if (providerCutOff && isIdle) {
        const provLabel = this.selectedProviderDisplayName(snap.config.provider);
        this.orbBtnEl.title = `${provLabel} is not signed in — click to open AI settings`;
        this.orbBtnEl.setAttribute("aria-label", `${provLabel} is not signed in — open AI settings`);
      } else if (snap.listening) {
        this.orbBtnEl.title = "Listening — click again to stop and send";
        this.orbBtnEl.setAttribute("aria-label", "Stop listening and send");
      } else if (thinking) {
        this.orbBtnEl.title = "Working — click to cancel";
        this.orbBtnEl.setAttribute("aria-label", "Cancel active AI request");
      } else if (speaking) {
        this.orbBtnEl.title = "Speaking — click to interrupt and talk";
        this.orbBtnEl.setAttribute("aria-label", "Interrupt speech and talk to AI Assistant");
      } else {
        this.orbBtnEl.title = "Click to talk to AI Assistant (drag to move)";
        this.orbBtnEl.setAttribute("aria-label", "Talk to AI Assistant");
      }

      // Fixed-width scrolling live transcription underneath the waveform circle (only while words are streaming in)
      const transcript = snap.interimTranscript.trim();
      if (snap.listening && transcript) {
        this.liveTranscriptWrapEl.hidden = false;
        this.liveTranscriptTextEl.textContent = transcript;
        this.liveTranscriptTextEl.scrollLeft = this.liveTranscriptTextEl.scrollWidth;
      } else {
        this.liveTranscriptWrapEl.hidden = true;
        this.liveTranscriptTextEl.textContent = "";
      }

      // No "Thinking" bubble and no spoken reply text bubble in orb mode — only surface actual errors
      const errKey = this.currentErrorKey(snap);
      const lastAssistant = this.latestAssistantMessage(snap.messages);
      const errMsg = snap.voiceError || lastAssistant?.error || "";
      if (errMsg && errKey !== this.dismissedErrorKey && !snap.listening) {
        this.errorPillEl.hidden = false;
        this.errorTextEl.textContent = errMsg;
      } else {
        this.errorPillEl.hidden = true;
      }
      return;
    }

    // Chat Window Mode sync
    this.renderProviders(snap);
    this.renderChatFeed(snap);

    this.chatMicBtnEl.hidden = !snap.voiceSupported;
    this.chatMicBtnEl.disabled = providerCutOff && !snap.listening;
    this.chatMicBtnEl.innerHTML = providerCutOff ? icons.micOff(15) : icons.mic(15);
    this.chatMicBtnEl.classList.toggle("is-listening", snap.listening);
    const provLabel = this.selectedProviderDisplayName(snap.config.provider);
    this.chatMicBtnEl.title = providerCutOff
      ? `${provLabel} is not signed in`
      : snap.listening
        ? "Listening — click to stop recording into text box"
        : "Dictate into message box";
    this.chatMicBtnEl.setAttribute(
      "aria-label",
      providerCutOff
        ? `${provLabel} is not signed in`
        : snap.listening
          ? "Stop voice dictation"
          : "Toggle voice input"
    );

    this.chatLiveStripEl.hidden = true;
    this.chatLiveTextEl.textContent = "";
    this.chatInputEl.disabled = providerCutOff;
    this.chatInputEl.classList.toggle("is-dictating", snap.listening);
    this.chatInputEl.placeholder = providerCutOff
      ? `Sign in to ${provLabel} in Settings to chat…`
      : snap.listening
        ? "Listening…"
        : "Message AI Assistant...";

    const chatTranscript = snap.interimTranscript.trim();
    if (snap.listening) {
      if (!this.dictatingIntoInput) {
        this.dictatingIntoInput = true;
        this.dictationBaseInput = this.chatInputEl.value.trim();
        this.lastSyncedDictationTranscript = "";
      }
      if (chatTranscript !== this.lastSyncedDictationTranscript) {
        this.lastSyncedDictationTranscript = chatTranscript;
        this.chatInputEl.value = [this.dictationBaseInput, chatTranscript]
          .filter(Boolean)
          .join(" ");
        this.chatInputEl.scrollLeft = this.chatInputEl.scrollWidth;
      }
    }

    if (snap.busy) {
      this.chatSendBtnEl.innerHTML = icons.stop(12);
      this.chatSendBtnEl.title = "Stop generating";
      this.chatSendBtnEl.setAttribute("aria-label", "Stop generating");
      this.chatSendBtnEl.classList.add("is-stop");
    } else {
      this.chatSendBtnEl.innerHTML = icons.send(14);
      this.chatSendBtnEl.title = "Send";
      this.chatSendBtnEl.setAttribute("aria-label", "Send");
      this.chatSendBtnEl.classList.remove("is-stop");
    }
  }

  private renderProviders(snap: AIAssistantSnapshot): void {
    const installedProviders = snap.providers.filter((p) => p.installed);
    if (installedProviders.length <= 1) {
      this.providersEl.hidden = true;
      this.providersEl.innerHTML = "";
      this.lastProvidersSig = "single";
      return;
    }
    this.providersEl.hidden = false;
    const sig = JSON.stringify({
      active: snap.config.provider,
      busy: snap.busy,
      p: installedProviders.map((p) => `${p.id}:${p.loggedIn}`),
    });
    if (sig === this.lastProvidersSig) return;
    this.lastProvidersSig = sig;

    this.providersEl.innerHTML = installedProviders
      .map((p) => {
        const isActive = snap.config.provider === p.id;
        const shortName =
          p.id === "antigravity" ? "Gemini" : p.id === "codex" ? "Codex" : "Claude";
        return `
          <button
            type="button"
            class="ai-provider-pill ${isActive ? "is-active" : ""}"
            data-ai-provider="${esc(p.id)}"
            data-testid="ai-provider-${esc(p.id)}"
            ${snap.busy ? "disabled" : ""}
          >
            <span class="ai-provider-dot ${p.loggedIn ? "is-online" : ""}" aria-hidden="true"></span>
            <span>${esc(shortName)}</span>
          </button>`;
      })
      .join("");
  }

  private renderChatFeed(snap: AIAssistantSnapshot): void {
    const sig = JSON.stringify({
      m: snap.messages.map((m) => ({
        id: m.id,
        t: m.text,
        s: m.streaming,
        e: m.error,
        tc: m.tools.map((x) => `${x.id}:${x.done}:${x.durationMs ?? ""}`),
      })),
    });
    if (sig === this.lastFeedSig) return;
    this.lastFeedSig = sig;

    if (snap.messages.length === 0) {
      this.chatFeedEl.innerHTML = `
        <div class="ai-history-empty">
          Ask AI Assistant to configure races, start practice, manage laps, or control any screen.
        </div>`;
      return;
    }

    this.chatFeedEl.innerHTML = snap.messages
      .map((msg) => this.renderMessageBubble(msg))
      .join("");
    this.chatFeedEl.scrollTop = this.chatFeedEl.scrollHeight;
  }

  private renderMessageBubble(msg: AIChatMessage): string {
    if (msg.role === "user") {
      return `
        <div class="ai-msg ai-msg-user">
          <div class="ai-msg-bubble">
            ${msg.viaVoice ? `<span class="ai-msg-voice-tag" title="Spoken via microphone">${icons.mic(12)}</span>` : ""}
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
        ? `<div class="ai-msg-thinking"><span class="ai-tool-spinner"></span><span>Working…</span></div>`
        : "";

    const errHtml = msg.error ? `<div class="ai-msg-error">${esc(msg.error)}</div>` : "";

    return `
      <div class="ai-msg ai-msg-assistant">
        ${toolsHtml}
        ${bodyHtml || errHtml ? `<div class="ai-msg-card">${bodyHtml}${errHtml}</div>` : ""}
      </div>`;
  }
}
