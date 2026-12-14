import { Component } from "../core/component";
import { scanCustomSelects } from "../core/custom_select";
import { esc } from "../core/format";
import { icons } from "../core/icons";
import {
  AIAssistantSnapshot,
  AIEffortLevel,
  AIModelOption,
  AIProviderID,
  AIProviderInfo,
  AiAssistantService,
  isDesktopMcpSupported,
  sharedAiAssistantService,
} from "../services/ai_assistant_service";
import {
  capabilitiesSnapshot,
  resolveBackendUrl,
  subscribeCapabilities,
} from "../services/capabilities";
import {
  resolvePublicMcpEndpointUrl,
  subscribeWebMCPStatus,
  WebMCPStatus,
  webMCPStatusSnapshot,
} from "../services/webmcp_bridge";

function copyToClipboard(text: string): Promise<boolean> {
  if (typeof navigator !== "undefined" && navigator.clipboard?.writeText) {
    return navigator.clipboard
      .writeText(text)
      .then(() => true)
      .catch(() => fallbackExecCopy(text));
  }
  return Promise.resolve(fallbackExecCopy(text));
}

function fallbackExecCopy(text: string): boolean {
  if (typeof document === "undefined") return false;
  const ta = document.createElement("textarea");
  ta.value = text;
  ta.style.position = "fixed";
  ta.style.opacity = "0";
  document.body.appendChild(ta);
  ta.select();
  let ok = false;
  try {
    ok = document.execCommand("copy");
  } catch {
    ok = false;
  }
  document.body.removeChild(ta);
  return ok;
}

const DEFAULT_GEMINI_MODELS: AIModelOption[] = [
  { id: "", label: "Automatic (Default)" },
  { id: "gemini-4-hydrogen", label: "Gemini 4 Hydrogen" },
  { id: "gemini-4-carbon", label: "Gemini 4 Carbon" },
  { id: "gemini-4-neon", label: "Gemini 4 Neon" },
  { id: "gemini-pro-orchestrator-neon", label: "Orchestrator (Neon)" },
  { id: "gemini-pro-orchestrator", label: "Orchestrator (Carbon)" },
  { id: "gemini-pro-orchestrator-argon", label: "Orchestrator (Argon)" },
];

const DEFAULT_CLAUDE_MODELS: AIModelOption[] = [
  { id: "", label: "Automatic (Default)" },
  { id: "sonnet", label: "Claude Sonnet (Latest)" },
  { id: "opus", label: "Claude Opus (Latest)" },
  { id: "haiku", label: "Claude Haiku (Fast)" },
  { id: "fable", label: "Claude Fable" },
  { id: "claude-opus-5-5", label: "Claude Opus 5.5" },
  { id: "claude-sonnet-5-5", label: "Claude Sonnet 5.5" },
  { id: "claude-opus-4-6", label: "Claude Opus 4.6" },
  { id: "claude-sonnet-4-6", label: "Claude Sonnet 4.6" },
];

const DEFAULT_CLAUDE_FALLBACKS: AIModelOption[] = [
  { id: "", label: "None" },
  { id: "sonnet", label: "Claude Sonnet" },
  { id: "haiku", label: "Claude Haiku" },
];

const DEFAULT_CODEX_MODELS: AIModelOption[] = [{ id: "", label: "Automatic (Default)" }];

function isKnownProviderId(raw: unknown): raw is AIProviderID {
  return raw === "antigravity" || raw === "claude" || raw === "codex";
}

function effortDisplayLabel(lvl: AIEffortLevel): string {
  switch (lvl) {
    case "low":
      return "Low";
    case "medium":
      return "Medium";
    case "high":
      return "High";
    case "xhigh":
      return "Extra High";
    case "max":
      return "Max";
  }
}

function providerDisplayTitle(id: AIProviderID): string {
  if (id === "antigravity") return "Gemini";
  if (id === "codex") return "Codex";
  return "Claude";
}

function providerBadgeTag(id: AIProviderID): string {
  if (id === "antigravity") return "Antigravity";
  if (id === "codex") return "OpenAI Codex";
  return "Claude Code";
}

function providerSubtitle(id: AIProviderID): string {
  if (id === "antigravity") {
    return "Local Gemini models via Antigravity (Hydrogen, Carbon, Neon, and Orchestrator).";
  }
  if (id === "codex") {
    return "Local OpenAI models via ChatGPT / Codex Desktop (exec --json & multi-turn session resume).";
  }
  return "Local Claude models via Claude Desktop / Claude Code (Sonnet, Opus, Haiku, and Fable).";
}

/**
 * Settings cards for the top-level `Settings -> AI Assistant` section:
 * - Box 1: `AI Assistant` (master enable, active AI chooser when >1 local AI provider is detected, voice replies, and headset output)
 * - Box 2: Selected AI provider box (`Gemini`, `Claude`, or `Codex`) with account status, `Sign in` / `Sign out`, model selector, and reasoning effort.
 */
export class AiAssistantSettingsCard extends Component {
  private readonly aiSvc: AiAssistantService;
  private aiSnap: AIAssistantSnapshot;

  constructor(el: HTMLElement, aiSvc: AiAssistantService = sharedAiAssistantService) {
    super(el);
    this.aiSvc = aiSvc;
    this.aiSnap = aiSvc.snapshot;

    this.listen(el, "change", (e) => {
      const target = e.target as HTMLElement;

      const sinkSel = target.closest<HTMLSelectElement>("select[data-ai-settings-sink]");
      if (sinkSel) {
        void this.aiSvc.setAudioSinkId(sinkSel.value);
        return;
      }

      const modelSel = target.closest<HTMLSelectElement>("select[data-ai-provider-model]");
      if (modelSel) {
        const prov = modelSel.dataset.aiProviderModel;
        if (isKnownProviderId(prov)) {
          void this.aiSvc.updateProviderSettings(prov, { model: modelSel.value });
        }
        return;
      }

      const fallbackSel = target.closest<HTMLSelectElement>("select[data-ai-provider-fallback]");
      if (fallbackSel) {
        const prov = fallbackSel.dataset.aiProviderFallback;
        if (isKnownProviderId(prov)) {
          void this.aiSvc.updateProviderSettings(prov, { fallbackModel: fallbackSel.value });
        }
        return;
      }

      const toggleIn = target.closest<HTMLInputElement>("input[data-ai-settings-toggle]");
      if (toggleIn) {
        const key = toggleIn.dataset.aiSettingsToggle;
        if (key === "enabled") {
          void this.aiSvc.updateConfig({ enabled: toggleIn.checked });
        } else if (key === "speakReplies") {
          void this.aiSvc.updateConfig({ speakReplies: toggleIn.checked });
        }
      }
    });

    this.listen(el, "click", (e) => {
      const target = e.target as HTMLElement;

      const provBtn = target.closest<HTMLButtonElement>("button[data-ai-select-provider]");
      if (provBtn) {
        const next = provBtn.dataset.aiSelectProvider;
        if (isKnownProviderId(next)) {
          void this.aiSvc.updateConfig({ provider: next });
        }
        return;
      }

      const effortBtn = target.closest<HTMLButtonElement>("button[data-ai-provider-effort]");
      if (effortBtn) {
        const prov = effortBtn.dataset.aiProviderEffort;
        const effort = effortBtn.dataset.effortValue as AIEffortLevel;
        if (
          isKnownProviderId(prov) &&
          (effort === "low" ||
            effort === "medium" ||
            effort === "high" ||
            effort === "xhigh" ||
            effort === "max")
        ) {
          void this.aiSvc.updateProviderSettings(prov, { effort });
        }
        return;
      }

      const loginBtn = target.closest<HTMLButtonElement>("button[data-ai-provider-login]");
      if (loginBtn) {
        const prov = loginBtn.dataset.aiProviderLogin;
        if (isKnownProviderId(prov)) {
          void this.aiSvc.startProviderLogin(prov);
        }
        return;
      }

      const logoutBtn = target.closest<HTMLButtonElement>("button[data-ai-provider-logout]");
      if (logoutBtn) {
        const prov = logoutBtn.dataset.aiProviderLogout;
        if (isKnownProviderId(prov)) {
          void this.aiSvc.logoutProvider(prov);
        }
        return;
      }

      const aiActBtn = target.closest<HTMLButtonElement>("button[data-ai-settings-action]");
      if (aiActBtn) {
        const act = aiActBtn.dataset.aiSettingsAction;
        if (act === "open-drawer") {
          if (!this.aiSnap.config.enabled) {
            void this.aiSvc.updateConfig({ enabled: true }).then(() => this.aiSvc.openDrawer());
          } else {
            this.aiSvc.openDrawer();
          }
        } else if (act === "detect-audio") {
          void this.aiSvc.detectAudioOutputs(true);
        } else if (act === "rescan-providers") {
          void this.aiSvc.refreshNow(true);
        }
      }
    });

    this.onDispose(
      this.aiSvc.subscribe((next) => {
        this.aiSnap = next;
        this.render();
      })
    );
    this.onDispose(
      subscribeCapabilities(() => {
        this.render();
      })
    );

    void this.aiSvc.detectAudioOutputs(false);
    this.render();
  }

  private renderInAppAiCard(): string {
    const snap = this.aiSnap;
    const installedProviders = snap.providers.filter((p) => p.installed);
    const loggedInProviders = installedProviders.filter((p) => p.loggedIn);
    if (installedProviders.length === 0 || (loggedInProviders.length === 0 && !snap.settingsAvailable)) {
      return "";
    }

    const selectedProv =
      installedProviders.find((p) => p.id === snap.config.provider) ??
      loggedInProviders[0] ??
      installedProviders[0];
    const selectedLabel = providerDisplayTitle(selectedProv.id);
    const connectionStatusLine = selectedProv.loggedIn
      ? `Connected to ${selectedProv.account ? `${selectedLabel} (${selectedProv.account})` : selectedLabel}.`
      : `${selectedLabel} is selected, not signed in yet.`;

    const isEnabled = Boolean(snap.config.enabled);

    // Show the backend chooser whenever AI Assistant is enabled and >1 local AI provider is detected
    const chooserProviders = installedProviders.length > 1 ? installedProviders : loggedInProviders;
    const multiProviderRow =
      isEnabled && chooserProviders.length > 1
        ? `
        <div class="option-row">
          <div>
            <div class="option-title">Active AI backend</div>
            <div class="option-sub">Choose which detected local AI provider powers the floating AI Assistant.</div>
          </div>
          <div class="segmented" role="group" aria-label="Active AI provider">
            ${chooserProviders
              .map((p) => {
                const isSelected = selectedProv.id === p.id;
                const title = providerDisplayTitle(p.id);
                return `
              <button
                type="button"
                data-ai-select-provider="${esc(p.id)}"
                data-testid="ai-provider-option-${esc(p.id)}"
                class="${isSelected ? "is-active" : ""}"
                title="Switch to ${esc(title)}"
              >${esc(title)}</button>`;
              })
              .join("")}
          </div>
        </div>`
        : "";

    const enabledSubRowsHtml = isEnabled
      ? `
          ${multiProviderRow}
          <div class="option-row mcp-ai-voice-row">
            <div>
              <div class="option-title">Speak replies aloud</div>
              <div class="option-sub">Stream natural conversational replies on an isolated audio channel separate from the PA Race Announcer.</div>
            </div>
            <label class="switch">
              <input
                type="checkbox"
                data-ai-settings-toggle="speakReplies"
                data-testid="inapp-ai-speak-toggle"
                ${snap.config.speakReplies ? "checked" : ""}
              />
              <span></span>
            </label>
          </div>
          ${this.renderAiAudioSinkRow(snap)}`
      : "";

    return `
      <div class="card mcp-settings-card" data-testid="inapp-ai-settings-section">
        <div class="mcp-inapp-ai-section">
          <div class="option-row">
            <div>
              <div class="option-title">AI Assistant</div>
              <div class="option-sub">${esc(connectionStatusLine)} Show the floating voice-first AI Assistant button below Theme (<code class="mono">Ctrl+K</code> to talk).</div>
            </div>
            <div class="option-actions mcp-inapp-ai-actions">
              <label class="switch switch-lg">
                <input
                  type="checkbox"
                  data-ai-settings-toggle="enabled"
                  data-testid="inapp-ai-enable-toggle"
                  ${isEnabled ? "checked" : ""}
                />
                <span></span>
              </label>
            </div>
          </div>
          ${enabledSubRowsHtml}
        </div>
      </div>`;
  }

  private renderProviderBox(prov: AIProviderInfo): string {
    if (!prov.installed) {
      return "";
    }

    const snap = this.aiSnap;
    const ps = this.aiSvc.getProviderSettings(prov.id);
    const title = providerDisplayTitle(prov.id);
    const isActive = snap.config.provider === prov.id && prov.loggedIn;
    const isLoggingIn = snap.loggingInProvider === prov.id;
    const isLoggingOut = snap.loggingOutProvider === prov.id;

    const models: AIModelOption[] =
      prov.models && prov.models.length > 0
        ? prov.models
        : prov.id === "claude"
          ? DEFAULT_CLAUDE_MODELS
          : prov.id === "codex"
            ? DEFAULT_CODEX_MODELS
            : DEFAULT_GEMINI_MODELS;

    const selectedModel = ps.model ?? "";
    const modelListHasCurrent = models.some((m) => m.id === selectedModel);
    const effectiveModels = modelListHasCurrent
      ? models
      : [...models, { id: selectedModel, label: selectedModel }];

    const efforts: AIEffortLevel[] =
      prov.efforts && prov.efforts.length > 0
        ? prov.efforts
        : prov.id === "claude" || prov.id === "codex"
          ? ["low", "medium", "high", "xhigh", "max"]
          : ["low", "medium", "high", "xhigh"];
    const selectedEffort: AIEffortLevel = efforts.includes(ps.effort ?? "low")
      ? (ps.effort ?? "low")
      : "low";

    const statusMetaParts: string[] = [];
    if (prov.loggedIn) {
      statusMetaParts.push(prov.account ? `Signed in as ${prov.account}` : "Signed in");
    } else {
      statusMetaParts.push("Detected on this machine — sign in once to use with AI Assistant");
    }
    if (prov.version) {
      statusMetaParts.push(prov.version);
    }

    const signOutBtnHtml = `
      <button
        type="button"
        class="btn btn-sm"
        data-ai-provider-logout="${esc(prov.id)}"
        data-testid="ai-provider-logout-${esc(prov.id)}"
        ${isLoggingOut ? "disabled" : ""}
      >${esc(isLoggingOut ? "Signing out…" : "Sign out")}</button>`;

    let rightActionsHtml = "";
    if (prov.loggedIn) {
      rightActionsHtml = isActive
        ? `<span class="badge badge-good" data-testid="ai-provider-badge-${esc(prov.id)}">Active</span>${signOutBtnHtml}`
        : `<button
             type="button"
             class="btn btn-sm"
             data-ai-select-provider="${esc(prov.id)}"
             data-testid="ai-provider-use-${esc(prov.id)}"
           >Use ${esc(title)}</button>${signOutBtnHtml}`;
    } else {
      rightActionsHtml = `
        <button
          type="button"
          class="btn btn-sm btn-primary"
          data-ai-provider-login="${esc(prov.id)}"
          data-testid="ai-provider-login-${esc(prov.id)}"
          ${isLoggingIn ? "disabled" : ""}
        >${esc(isLoggingIn ? `Waiting for ${title} browser sign-in…` : `Sign in with ${title}`)}</button>`;
    }

    const fallbackOptions =
      prov.id === "claude"
        ? prov.fallbackModels && prov.fallbackModels.length > 0
          ? prov.fallbackModels
          : DEFAULT_CLAUDE_FALLBACKS
        : [];
    const selectedFallback = ps.fallbackModel ?? "";
    const fallbackRowHtml =
      prov.id === "claude"
        ? `
        <div class="option-row">
          <div>
            <div class="option-title">Overload fallback model</div>
            <div class="option-sub">Automatic backup model when the primary Claude model is at capacity.</div>
          </div>
          <div class="option-actions">
            <select
              class="input input-sm mcp-ai-model-select"
              data-ai-provider-fallback="${esc(prov.id)}"
              data-testid="ai-provider-fallback-${esc(prov.id)}"
              aria-label="${esc(title)} fallback model"
            >
              ${fallbackOptions
                .map(
                  (opt) =>
                    `<option value="${esc(opt.id)}" ${opt.id === selectedFallback ? "selected" : ""}>${esc(opt.label)}</option>`
                )
                .join("")}
            </select>
          </div>
        </div>`
        : "";

    return `
      <div
        class="card mcp-settings-card mcp-provider-settings-box ${isActive ? "is-active-provider" : ""}"
        data-testid="ai-provider-card-${esc(prov.id)}"
      >
        <div class="mcp-status-row">
          <div class="mcp-status-meta">
            <div class="mcp-provider-box-heading">
              <span class="option-title">${esc(title)}</span>
              <span class="mcp-ai-bin-tag mono">${esc(providerBadgeTag(prov.id))}</span>
            </div>
            <div class="note">${esc(providerSubtitle(prov.id))}</div>
            <div class="mcp-provider-account-line" data-testid="ai-provider-account-${esc(prov.id)}">${esc(statusMetaParts.join(" · "))}</div>
          </div>
          <div class="mcp-status-right option-actions">
            ${rightActionsHtml}
          </div>
        </div>

        <div class="mcp-setup-divider"></div>

        <div class="mcp-inapp-ai-section">
          <div class="option-row">
            <div>
              <div class="option-title">Model</div>
              <div class="option-sub">${
                prov.id === "antigravity"
                  ? "Select Hydrogen for fastest voice control, Carbon for balanced tasks, or Neon / Orchestrator for deep planning."
                  : prov.id === "codex"
                    ? "Select which OpenAI model powers Codex commands, or leave Automatic to follow your Codex default."
                    : "Select Sonnet for responsive everyday control, Opus for deep bracket planning, or Haiku for fastest replies."
              }</div>
            </div>
            <div class="option-actions">
              <select
                class="input input-sm mcp-ai-model-select"
                data-ai-provider-model="${esc(prov.id)}"
                data-testid="ai-provider-model-${esc(prov.id)}"
                aria-label="${esc(title)} model"
              >
                ${effectiveModels
                  .map(
                    (m) =>
                      `<option value="${esc(m.id)}" ${m.id === selectedModel ? "selected" : ""}>${esc(m.label)}</option>`
                  )
                  .join("")}
              </select>
            </div>
          </div>

          <div class="option-row">
            <div>
              <div class="option-title">Reasoning effort</div>
              <div class="option-sub">Lower effort responds faster for live voice commands; higher effort thinks longer on complex multi-stage brackets.</div>
            </div>
            <div class="segmented" role="group" aria-label="${esc(title)} reasoning effort">
              ${efforts
                .map(
                  (lvl) => `
                <button
                  type="button"
                  data-ai-provider-effort="${esc(prov.id)}"
                  data-effort-value="${esc(lvl)}"
                  data-testid="ai-provider-effort-${esc(prov.id)}-${esc(lvl)}"
                  class="${selectedEffort === lvl ? "is-active" : ""}"
                >${esc(effortDisplayLabel(lvl))}</button>`
                )
                .join("")}
            </div>
          </div>

          ${fallbackRowHtml}
        </div>
      </div>`;
  }

  private renderAiAudioSinkRow(snap: AIAssistantSnapshot): string {
    const out = snap.audioOutput;
    if (!snap.config.speakReplies || !out.sinkSelectionSupported) {
      return "";
    }
    const hasMultiple = out.devices.length > 1;
    const effective = out.devices.some((d) => d.deviceId === out.selectedSinkId)
      ? out.selectedSinkId
      : "";
    return `
      <div class="option-row" data-testid="inapp-ai-sink-row">
        <div>
          <div class="option-title">AI audio output (Headset)</div>
          <div class="option-sub">Route AI voice replies to your headset while the Race Announcer plays on the main speakers.</div>
        </div>
        <div class="option-actions">
          ${
            hasMultiple
              ? `<select class="input input-sm" data-ai-settings-sink data-testid="inapp-ai-sink-select" aria-label="AI Assistant audio output">
                  ${out.devices
                    .map(
                      (d) =>
                        `<option value="${esc(d.deviceId)}" ${d.deviceId === effective ? "selected" : ""}>${esc(d.label)}</option>`
                    )
                    .join("")}
                </select>`
              : !out.labelsUnlocked
                ? `<button type="button" class="btn btn-sm" data-ai-settings-action="detect-audio" data-testid="inapp-ai-detect-audio-btn">${icons.headphones(14)}<span>Detect Headsets</span></button>`
                : `<span class="note">System Default Output</span>`
          }
        </div>
      </div>`;
  }

  private render(): void {
    const caps = capabilitiesSnapshot();
    if (!caps.portable || !this.aiSnap.settingsAvailable) {
      this.el.innerHTML = "";
      return;
    }

    const aiAssistantCardHtml = this.renderInAppAiCard();

    // Render ONLY the single box for the currently selected detected AI backend while AI Assistant is enabled
    let providerBoxesHtml = "";
    if (this.aiSnap.supported && this.aiSnap.settingsAvailable && this.aiSnap.config.enabled) {
      const installed = this.aiSnap.providers.filter((p) => p.installed);
      const selectedProv =
        installed.find((p) => p.id === this.aiSnap.config.provider) ??
        installed.find((p) => p.loggedIn) ??
        installed[0];
      if (selectedProv) {
        providerBoxesHtml = this.renderProviderBox(selectedProv);
      }
    }

    this.el.innerHTML = `
      ${aiAssistantCardHtml}
      ${providerBoxesHtml}`;

    scanCustomSelects(this.el);
  }
}

export type MCPClientID = "antigravity" | "claude-code" | "claude-desktop" | "codex";

export interface MCPClientInfo {
  id: MCPClientID;
  name: string;
  transport: "http" | "stdio";
  installed: boolean;
  connected: boolean;
  configPath?: string;
  detail: string;
  needsRestart?: boolean;
}

export interface MCPServerStatusResponse {
  supported?: boolean;
  enabled: boolean;
  endpoint: string;
  toolCount: number;
  clients: MCPClientInfo[];
}

function isKnownMcpClientId(raw: unknown): raw is MCPClientID {
  return (
    raw === "antigravity" ||
    raw === "claude-code" ||
    raw === "claude-desktop" ||
    raw === "codex"
  );
}

/**
 * Settings card for the top-level `Settings -> MCP server` section:
 * - Master Start / Stop toggle for SlapRF's local `/mcp` server + endpoint URL copy button
 * - 1-click `Connect` / `Disconnect` rows for detected local AI apps (`Antigravity`, `Claude Code`, `Claude Desktop`, `OpenAI Codex`).
 */
export class McpSettingsCard extends Component {
  private copiedKey = "";
  private copyResetTimer: number | null = null;
  private status: WebMCPStatus = webMCPStatusSnapshot();
  private mcpStatus: MCPServerStatusResponse = {
    enabled: true,
    endpoint: "",
    toolCount: 41,
    clients: [],
  };
  private busyServerToggle = false;
  private busyClientId: MCPClientID | null = null;
  private readonly justToggledClients = new Set<MCPClientID>();
  private errorMessage = "";

  constructor(el: HTMLElement, _aiSvc?: AiAssistantService) {
    super(el);

    this.listen(el, "change", (e) => {
      const target = e.target as HTMLElement;
      const toggle = target.closest<HTMLInputElement>("input[data-mcp-server-toggle]");
      if (toggle) {
        void this.setServerEnabled(toggle.checked);
      }
    });

    this.listen(el, "click", (e) => {
      const target = e.target as HTMLElement;

      const connectBtn = target.closest<HTMLButtonElement>("button[data-mcp-client-connect]");
      if (connectBtn) {
        const id = connectBtn.dataset.mcpClientConnect;
        if (isKnownMcpClientId(id)) {
          void this.setClientConnection(id, "connect");
        }
        return;
      }

      const disconnectBtn = target.closest<HTMLButtonElement>("button[data-mcp-client-disconnect]");
      if (disconnectBtn) {
        const id = disconnectBtn.dataset.mcpClientDisconnect;
        if (isKnownMcpClientId(id)) {
          void this.setClientConnection(id, "disconnect");
        }
        return;
      }

      const copyBtn = target.closest<HTMLButtonElement>("button[data-copy-key]");
      if (copyBtn) {
        const key = copyBtn.dataset.copyKey || "";
        const val = copyBtn.dataset.copyValue || "";
        if (!val) return;
        void copyToClipboard(val).then((ok) => {
          if (!ok) return;
          this.copiedKey = key;
          if (this.copyResetTimer !== null) {
            window.clearTimeout(this.copyResetTimer);
          }
          this.render();
          this.copyResetTimer = window.setTimeout(() => {
            this.copiedKey = "";
            this.copyResetTimer = null;
            this.render();
          }, 1800);
        });
      }
    });

    this.onDispose(() => {
      if (this.copyResetTimer !== null) {
        window.clearTimeout(this.copyResetTimer);
      }
    });
    this.onDispose(
      subscribeWebMCPStatus((next) => {
        this.status = next;
        this.render();
      })
    );
    this.onDispose(
      subscribeCapabilities(() => {
        void this.refresh();
        this.render();
      })
    );

    this.render();
    void this.refresh();
  }

  public async refresh(): Promise<void> {
    if (!isDesktopMcpSupported()) return;
    try {
      const res = await fetch(resolveBackendUrl("/v1/mcp/status"));
      if (!res.ok) return;
      const data = (await res.json()) as Partial<MCPServerStatusResponse>;
      this.applyMcpStatus(data);
    } catch {
      // Keep last known status on transient network failure
    }
  }

  private applyMcpStatus(data: Partial<MCPServerStatusResponse>): void {
    if (typeof data.supported === "boolean") {
      this.mcpStatus.supported = data.supported;
    }
    if (typeof data.enabled === "boolean") {
      this.mcpStatus.enabled = data.enabled;
    }
    if (typeof data.endpoint === "string" && data.endpoint) {
      this.mcpStatus.endpoint = data.endpoint;
    }
    if (typeof data.toolCount === "number" && data.toolCount > 0) {
      this.mcpStatus.toolCount = data.toolCount;
    }
    if (Array.isArray(data.clients)) {
      this.mcpStatus.clients = data.clients;
    }
    this.render();
  }

  private async setServerEnabled(enabled: boolean): Promise<void> {
    if (this.busyServerToggle) return;
    const prev = this.mcpStatus.enabled;
    this.mcpStatus.enabled = enabled;
    this.busyServerToggle = true;
    this.errorMessage = "";
    this.render();
    try {
      const res = await fetch(resolveBackendUrl("/v1/mcp/config"), {
        method: "PUT",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ enabled }),
      });
      if (!res.ok) {
        this.mcpStatus.enabled = prev;
        return;
      }
      const data = (await res.json()) as Partial<MCPServerStatusResponse>;
      this.applyMcpStatus(data);
    } catch {
      this.mcpStatus.enabled = prev;
    } finally {
      this.busyServerToggle = false;
      this.render();
    }
  }

  private async setClientConnection(
    clientId: MCPClientID,
    action: "connect" | "disconnect"
  ): Promise<void> {
    if (this.busyClientId) return;
    this.busyClientId = clientId;
    this.errorMessage = "";
    this.render();
    try {
      const res = await fetch(
        resolveBackendUrl(`/v1/mcp/clients/${clientId}:${action}`),
        { method: "POST" }
      );
      if (!res.ok) {
        let msg = `Failed to ${action} ${clientId} (HTTP ${res.status}).`;
        try {
          const errJson = (await res.json()) as { error?: string };
          if (errJson?.error) msg = errJson.error;
        } catch {
          // Ignore parse error
        }
        this.errorMessage = msg;
        return;
      }
      this.justToggledClients.add(clientId);
      const data = (await res.json()) as Partial<MCPServerStatusResponse>;
      this.applyMcpStatus(data);
    } catch (err) {
      this.errorMessage = err instanceof Error ? err.message : String(err);
    } finally {
      this.busyClientId = null;
      this.render();
    }
  }

  private renderCopyButton(key: string, label: string, value: string): string {
    const isCopied = this.copiedKey === key;
    return `
      <button
        type="button"
        class="laprf-emulator-copy-pill ${isCopied ? "is-copied" : ""}"
        data-copy-key="${esc(key)}"
        data-copy-value="${esc(value)}"
      >
        <span class="laprf-emulator-copy-icon">${isCopied ? icons.check(14) : icons.copy(14)}</span>
        <span>${esc(isCopied ? "Copied" : label)}</span>
      </button>`;
  }

  private renderClientRow(client: MCPClientInfo): string {
    const isBusy = this.busyClientId === client.id;
    const disabled = !this.mcpStatus.enabled || this.busyClientId !== null;
    const transportTag = client.transport === "stdio" ? "stdio · slaprf mcp" : "HTTP · /mcp";
    const showRestartHint =
      Boolean(client.needsRestart) && this.justToggledClients.has(client.id);

    const statusBadge = client.connected
      ? `<span class="badge badge-good" data-testid="mcp-client-badge-${esc(client.id)}">Connected</span>`
      : `<span class="note" data-testid="mcp-client-badge-${esc(client.id)}">Not connected</span>`;

    const actionBtn = client.connected
      ? `<button
           type="button"
           class="btn btn-sm"
           data-mcp-client-disconnect="${esc(client.id)}"
           data-testid="mcp-client-disconnect-${esc(client.id)}"
           ${disabled ? "disabled" : ""}
         >${esc(isBusy ? "Disconnecting…" : "Disconnect")}</button>`
      : `<button
           type="button"
           class="btn btn-sm btn-primary"
           data-mcp-client-connect="${esc(client.id)}"
           data-testid="mcp-client-connect-${esc(client.id)}"
           ${disabled ? "disabled" : ""}
         >${esc(isBusy ? "Connecting…" : "Connect")}</button>`;

    return `
      <div class="option-row" data-testid="mcp-client-row-${esc(client.id)}">
        <div>
          <div class="mcp-provider-box-heading">
            <span class="option-title">${esc(client.name)}</span>
            <span class="mcp-ai-bin-tag mono">${esc(transportTag)}</span>
          </div>
          <div class="option-sub">
            ${esc(client.detail)}${
              showRestartHint
                ? `<span class="mcp-restart-hint"> · Restart ${esc(client.name)} to apply</span>`
                : ""
            }
          </div>
        </div>
        <div class="option-actions">
          ${statusBadge}
          ${actionBtn}
        </div>
      </div>`;
  }

  private render(): void {
    if (!isDesktopMcpSupported() || this.mcpStatus.supported === false) {
      this.el.innerHTML = "";
      return;
    }

    const enabled = this.mcpStatus.enabled;
    const endpointUrl = this.mcpStatus.endpoint || resolvePublicMcpEndpointUrl();
    const toolCount =
      this.mcpStatus.toolCount ||
      this.status.registeredCount ||
      this.status.catalogCount ||
      41;
    const installedClients = this.mcpStatus.clients.filter((c) => c.installed);

    const badgeHtml = enabled
      ? `<span class="badge badge-good" data-testid="native-mcp-status-badge">Running · ${toolCount} tools</span>`
      : `<span class="badge" data-testid="native-mcp-status-badge">Stopped</span>`;

    const endpointHtml = enabled
      ? `<div class="mcp-endpoint-inline" data-testid="mcp-endpoint-row">
           <code class="mono mcp-endpoint-code">${esc(endpointUrl)}</code>
           ${this.renderCopyButton("http-endpoint", "Copy URL", endpointUrl)}
         </div>`
      : `<div class="note">Local MCP server is stopped. Turn on the switch to accept connections from desktop AI apps.</div>`;

    const clientsSectionHtml =
      installedClients.length > 0
        ? `
        <div class="mcp-setup-divider"></div>
        <div class="mcp-clients-section ${enabled ? "" : "is-disabled"}" data-testid="mcp-detected-clients">
          <div class="mcp-clients-header">Detected apps</div>
          ${installedClients.map((c) => this.renderClientRow(c)).join("")}
        </div>`
        : "";

    const errorHtml = this.errorMessage
      ? `<div class="mcp-auth-note note" role="alert">${esc(this.errorMessage)}</div>`
      : "";

    this.el.innerHTML = `
      <div class="card mcp-settings-card" data-testid="mcp-settings-card">
        <div class="option-row">
          <div>
            <div class="mcp-provider-box-heading">
              <span class="option-title">Local MCP server</span>
              ${badgeHtml}
            </div>
            ${endpointHtml}
          </div>
          <div class="option-actions">
            <label class="switch switch-lg">
              <input
                type="checkbox"
                data-mcp-server-toggle
                data-testid="mcp-server-enable-toggle"
                aria-label="Enable local MCP server"
                ${enabled ? "checked" : ""}
                ${this.busyServerToggle ? "disabled" : ""}
              />
              <span></span>
            </label>
          </div>
        </div>
        ${clientsSectionHtml}
        ${errorHtml}
      </div>`;
  }
}
