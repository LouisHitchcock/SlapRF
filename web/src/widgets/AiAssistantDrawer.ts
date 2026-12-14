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

const QUICK_PROMPTS: ReadonlyArray<{ label: string; prompt: string }> = [
  {
    label: "6-pilot Double Elim + Chase the Ace",
    prompt: "Create a new race with 6 pilots using Double Elimination with Chase the Ace finals.",
  },
  {
    label: "Start warmup practice",
    prompt: "Create and start a warmup practice session.",
  },
  {
    label: "Assign pilot channel",
    prompt: "Check the pilot directory and tell me which channels are currently assigned.",
  },
  {
    label: "System & timer overview",
    prompt: "Give me a quick status check of timing, active mode, and connected timers.",
  },
];

function formatAssistantMarkdown(raw: string): string {
  const safe = esc(raw);
  return safe
    .replace(/`([^`\n]+)`/g, '<code class="mono ai-inline-code">$1</code>')
    .replace(/\*\*([^*\n]+)\*\*/g, "<strong>$1</strong>")
    .replace(/\n/g, "<br/>");
}

/**
 * Non-blocking floating AI & Voice Race Director drawer for SlapRF Portable.
 * Streams live MCP tool executions (`agy` or `claude`) while the main UI updates in real time.
 */
export class AiAssistantDrawer extends Component {
  private readonly svc: AiAssistantService;
  private feedEl!: HTMLElement;
  private providersEl!: HTMLElement;
  private bannerEl!: HTMLElement;
  private inputEl!: HTMLInputElement;
  private micBtn!: HTMLButtonElement;
  private submitBtn!: HTMLButtonElement;
  private resetBtn!: HTMLButtonElement;
  private lastOpen = false;
  private lastFeedSig = "";
  private lastProvidersSig = "";

  constructor(el: HTMLElement, svc: AiAssistantService = sharedAiAssistantService) {
    super(el);
    this.svc = svc;

    this.buildFrame();

    this.listen(el, "click", this.handleClick);
    this.listen(el, "submit", this.handleSubmit);
    document.addEventListener("keydown", this.handleGlobalKeyDown);
    this.onDispose(() => {
      document.removeEventListener("keydown", this.handleGlobalKeyDown);
    });

    this.onDispose(
      this.svc.subscribe((snap) => {
        this.sync(snap);
      })
    );
    this.sync(this.svc.snapshot);
  }

  private buildFrame(): void {
    this.el.className = "ai-drawer";
    this.el.hidden = true;
    this.el.setAttribute("role", "dialog");
    this.el.setAttribute("aria-label", "SlapRF AI Assistant");
    this.el.setAttribute("data-testid", "ai-assistant-drawer");

    this.el.innerHTML = `
      <div class="ai-drawer-head">
        <div class="ai-drawer-brand">
          <span class="ai-drawer-brand-icon" aria-hidden="true">${icons.sparkles(16)}</span>
          <span class="ai-drawer-title">SlapRF AI</span>
        </div>
        <div class="ai-drawer-providers" data-ai-providers role="group" aria-label="AI provider"></div>
        <div class="ai-drawer-head-actions">
          <button
            type="button"
            class="ai-drawer-icon-btn"
            data-ai-action="reset"
            title="Start new conversation"
            aria-label="Start new conversation"
          >
            ${icons.reset(15)}
          </button>
          <button
            type="button"
            class="ai-drawer-icon-btn"
            data-ai-action="settings"
            title="AI &amp; MCP settings"
            aria-label="AI &amp; MCP settings"
          >
            ${icons.sliders(15)}
          </button>
          <button
            type="button"
            class="ai-drawer-icon-btn"
            data-ai-action="close"
            title="Close AI Assistant (Esc)"
            aria-label="Close AI Assistant"
          >
            ${icons.close(16)}
          </button>
        </div>
      </div>

      <div class="ai-drawer-feed" data-ai-feed></div>
      <div class="ai-drawer-banner" data-ai-banner hidden></div>

      <form class="ai-drawer-form" data-non-credential-form autocomplete="off">
        <button
          type="button"
          class="ai-drawer-mic-btn"
          data-ai-action="voice"
          data-testid="ai-drawer-mic-btn"
          title="Speak a command"
          aria-label="Speak a command"
        >
          ${icons.mic(16)}
        </button>
        <input
          type="text"
          class="ai-drawer-input"
          data-ai-input
          data-testid="ai-drawer-input"
          placeholder="Ask SlapRF to set up a race, pilots, or practice..."
          aria-label="Command for SlapRF AI"
        />
        <button
          type="submit"
          class="ai-drawer-send-btn"
          data-ai-submit
          data-testid="ai-drawer-send-btn"
          title="Send command"
          aria-label="Send command"
        >
          ${icons.send(15)}
        </button>
      </form>`;

    this.feedEl = this.el.querySelector<HTMLElement>("[data-ai-feed]")!;
    this.providersEl = this.el.querySelector<HTMLElement>("[data-ai-providers]")!;
    this.bannerEl = this.el.querySelector<HTMLElement>("[data-ai-banner]")!;
    this.inputEl = this.el.querySelector<HTMLInputElement>("[data-ai-input]")!;
    this.micBtn = this.el.querySelector<HTMLButtonElement>('[data-ai-action="voice"]')!;
    this.submitBtn = this.el.querySelector<HTMLButtonElement>("[data-ai-submit]")!;
    this.resetBtn = this.el.querySelector<HTMLButtonElement>('[data-ai-action="reset"]')!;
  }

  private handleGlobalKeyDown = (e: KeyboardEvent): void => {
    const snap = this.svc.snapshot;
    if (!snap.supported || !snap.config.enabled) return;

    if ((e.ctrlKey || e.metaKey) && !e.shiftKey && !e.altKey && e.key.toLowerCase() === "k") {
      e.preventDefault();
      this.svc.toggleDrawer();
      return;
    }

    if (e.key === "Escape" && snap.drawerOpen) {
      if (snap.listening) {
        e.preventDefault();
        this.svc.stopVoiceListening();
        return;
      }
      e.preventDefault();
      this.svc.closeDrawer();
    }
  };

  private handleSubmit = (e: Event): void => {
    e.preventDefault();
    const snap = this.svc.snapshot;
    if (snap.busy) {
      this.svc.cancelActive();
      return;
    }
    const text = this.inputEl.value.trim();
    if (!text) return;
    this.inputEl.value = "";
    void this.svc.sendPrompt(text, { viaVoice: false });
  };

  private handleClick = (e: Event): void => {
    const target = e.target as HTMLElement;

    const provBtn = target.closest<HTMLButtonElement>("button[data-ai-provider]");
    if (provBtn) {
      const next = provBtn.dataset.aiProvider as AIProviderID;
      if (next === "antigravity" || next === "claude") {
        void this.svc.updateConfig({ provider: next });
      }
      return;
    }

    const promptBtn = target.closest<HTMLButtonElement>("button[data-ai-quick-prompt]");
    if (promptBtn) {
      const prompt = promptBtn.dataset.aiQuickPrompt || "";
      if (prompt) {
        void this.svc.sendPrompt(prompt, { viaVoice: false });
      }
      return;
    }

    const speakBtn = target.closest<HTMLButtonElement>("button[data-ai-speak-id]");
    if (speakBtn) {
      const msgId = speakBtn.dataset.aiSpeakId || "";
      const msg = this.svc.snapshot.messages.find((m) => m.id === msgId);
      if (msg?.text) {
        this.svc.speakText(msg.text);
      }
      return;
    }

    const actionEl = target.closest<HTMLElement>("[data-ai-action]");
    switch (actionEl?.dataset.aiAction) {
      case "close":
        this.svc.closeDrawer();
        break;
      case "reset":
        void this.svc.resetChat();
        break;
      case "settings":
        this.svc.closeDrawer();
        navigateToRouteSection("setup", "ai-mcp");
        break;
      case "voice":
        this.svc.toggleVoiceListening();
        break;
    }
  };

  private sync(snap: AIAssistantSnapshot): void {
    const isOpen = snap.supported && snap.drawerOpen;
    this.el.hidden = !isOpen;
    this.el.classList.toggle("is-open", isOpen);

    if (!isOpen) {
      this.lastOpen = false;
      return;
    }

    const justOpened = !this.lastOpen;
    this.lastOpen = true;

    this.syncProviders(snap);
    this.syncFeed(snap);
    this.syncBannerAndControls(snap);

    if (justOpened && !snap.listening) {
      window.setTimeout(() => {
        if (this.lastOpen && document.activeElement !== this.inputEl) {
          this.inputEl.focus();
        }
      }, 20);
    }
  }

  private syncProviders(snap: AIAssistantSnapshot): void {
    const sig = `${snap.config.provider}:${snap.busy ? 1 : 0}:${snap.providers
      .map((p) => `${p.id}:${p.installed ? 1 : 0}`)
      .join("|")}`;
    if (sig === this.lastProvidersSig) return;
    this.lastProvidersSig = sig;

    const items =
      snap.providers.length > 0
        ? snap.providers
        : [
            {
              id: "antigravity" as AIProviderID,
              name: "Antigravity",
              binaryName: "agy",
              installed: false,
              detail: "",
            },
            {
              id: "claude" as AIProviderID,
              name: "Claude",
              binaryName: "claude",
              installed: false,
              detail: "",
            },
          ];

    this.providersEl.innerHTML = items
      .map((p) => {
        const active = snap.config.provider === p.id;
        const shortLabel = p.id === "antigravity" ? "Antigravity" : "Claude";
        const title = p.installed
          ? `${p.name} (${p.binaryName} detected)`
          : `${p.name} (${p.binaryName} not found on PATH)`;
        return `
          <button
            type="button"
            class="ai-provider-pill ${active ? "is-active" : ""} ${p.installed ? "" : "is-missing"}"
            data-ai-provider="${esc(p.id)}"
            ${snap.busy ? "disabled" : ""}
            title="${esc(title)}"
            aria-pressed="${active ? "true" : "false"}"
          >
            <span class="ai-provider-dot ${p.installed ? "is-ok" : ""}" aria-hidden="true"></span>
            <span>${esc(shortLabel)}</span>
          </button>`;
      })
      .join("");
  }

  private syncFeed(snap: AIAssistantSnapshot): void {
    const activeProv = snap.providers.find((p) => p.id === snap.config.provider);
    const feedSig = JSON.stringify({
      p: snap.config.provider,
      inst: activeProv?.installed ?? true,
      msgs: snap.messages.map((m) => ({
        id: m.id,
        t: m.text,
        s: m.streaming,
        e: m.error,
        tools: m.tools.map((tc) => `${tc.id}:${tc.tool}:${tc.done ? 1 : 0}`),
      })),
    });
    if (feedSig === this.lastFeedSig) return;
    this.lastFeedSig = feedSig;

    if (snap.messages.length === 0) {
      const missingBanner =
        activeProv && !activeProv.installed
          ? `<div class="ai-empty-warn">
               <strong>${esc(activeProv.name)} CLI (<code class="mono">${esc(activeProv.binaryName)}</code>) was not found.</strong>
               <span>${esc(activeProv.detail)}</span>
             </div>`
          : "";
      const provLabel = snap.config.provider === "claude" ? "Claude Code" : "Antigravity";
      this.feedEl.innerHTML = `
        <div class="ai-drawer-empty">
          ${missingBanner}
          <div class="ai-empty-lead">
            Speak or type what you want to set up. SlapRF runs commands through <strong>${esc(provLabel)}</strong> and updates this screen live.
          </div>
          <div class="ai-quick-chips">
            ${QUICK_PROMPTS.map(
              (q) => `
                <button type="button" class="ai-quick-chip" data-ai-quick-prompt="${esc(q.prompt)}">
                  ${esc(q.label)}
                </button>`
            ).join("")}
          </div>
        </div>`;
      return;
    }

    this.feedEl.innerHTML = snap.messages.map((m) => this.renderMessage(m)).join("");
    this.feedEl.scrollTop = this.feedEl.scrollHeight;
  }

  private renderMessage(m: AIChatMessage): string {
    if (m.role === "user") {
      return `
        <div class="ai-msg ai-msg-user">
          <div class="ai-bubble ai-bubble-user">
            ${m.viaVoice ? `<span class="ai-voice-tag" title="Spoken via microphone">${icons.mic(12)}</span>` : ""}
            <span>${esc(m.text)}</span>
          </div>
        </div>`;
    }

    const toolsHtml =
      m.tools.length > 0
        ? `<div class="ai-tool-list">
             ${m.tools
               .map(
                 (tc) => `
                   <div class="ai-tool-pill ${tc.done ? "is-done" : "is-running"}">
                     <span class="ai-tool-icon" aria-hidden="true">${
                       tc.done ? icons.check(12) : '<span class="ai-tool-spinner"></span>'
                     }</span>
                     <span class="mono">${esc(tc.tool)}</span>
                   </div>`
               )
               .join("")}
           </div>`
        : "";

    const bodyHtml = m.text
      ? `<div class="ai-assistant-text">${formatAssistantMarkdown(m.text)}</div>`
      : m.streaming && m.tools.length === 0
        ? `<div class="ai-thinking-row"><span class="ai-tool-spinner"></span><span>Thinking...</span></div>`
        : "";

    const errHtml = m.error ? `<div class="ai-msg-error">${esc(m.error)}</div>` : "";

    const metaFoot =
      !m.streaming && m.text && !m.error
        ? `<div class="ai-msg-foot">
             <span class="ai-msg-meta">${m.provider === "claude" ? "Claude Code" : "Antigravity"}${
               m.durationMs ? ` · ${(m.durationMs / 1000).toFixed(1)}s` : ""
             }</span>
             <button
               type="button"
               class="ai-speak-btn"
               data-ai-speak-id="${esc(m.id)}"
               title="Read reply aloud"
               aria-label="Read reply aloud"
             >
               ${icons.speaker(13)}
             </button>
           </div>`
        : "";

    return `
      <div class="ai-msg ai-msg-assistant">
        ${toolsHtml}
        ${bodyHtml}
        ${errHtml}
        ${metaFoot}
      </div>`;
  }

  private syncBannerAndControls(snap: AIAssistantSnapshot): void {
    if (snap.listening) {
      this.bannerEl.hidden = false;
      this.bannerEl.className = "ai-drawer-banner is-listening";
      const preview = snap.interimTranscript
        ? `"${esc(snap.interimTranscript)}"`
        : "Listening... speak your command now.";
      this.bannerEl.innerHTML = `<span class="ai-listening-dot" aria-hidden="true"></span><span>${preview}</span>`;
    } else if (snap.voiceError) {
      this.bannerEl.hidden = false;
      this.bannerEl.className = "ai-drawer-banner is-error";
      this.bannerEl.textContent = snap.voiceError;
    } else {
      this.bannerEl.hidden = true;
      this.bannerEl.innerHTML = "";
    }

    this.micBtn.hidden = !snap.voiceSupported;
    this.micBtn.disabled = snap.busy;
    this.micBtn.classList.toggle("is-listening", snap.listening);
    this.micBtn.title = snap.listening ? "Stop listening" : "Speak a command";
    this.micBtn.setAttribute("aria-label", snap.listening ? "Stop listening" : "Speak a command");

    this.inputEl.disabled = snap.busy;
    this.inputEl.placeholder = snap.listening
      ? "Listening..."
      : snap.busy
        ? "Running command..."
        : "Ask SlapRF to set up a race, pilots, or practice...";

    this.resetBtn.disabled = snap.messages.length === 0 && !snap.activeConversationId && !snap.busy;

    if (snap.busy) {
      this.submitBtn.classList.add("is-stop");
      this.submitBtn.title = "Cancel active AI command";
      this.submitBtn.setAttribute("aria-label", "Cancel active AI command");
      this.submitBtn.innerHTML = icons.stop(14);
    } else {
      this.submitBtn.classList.remove("is-stop");
      this.submitBtn.title = "Send command";
      this.submitBtn.setAttribute("aria-label", "Send command");
      this.submitBtn.innerHTML = icons.send(15);
    }
  }
}
