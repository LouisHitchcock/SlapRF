import { Component } from "../core/component";
import { esc } from "../core/format";
import { icons } from "../core/icons";
import {
  AIAssistantSnapshot,
  AIProviderID,
  AiAssistantService,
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

/**
 * Settings card for Native MCP (`/mcp` Streamable HTTP & `slaprf mcp` stdio)
 * and, when a signed-in local AI CLI (`agy` or `claude`) is detected, the
 * In-App AI Assistant preferences.
 */
export class McpSettingsCard extends Component {
  private readonly aiSvc: AiAssistantService;
  private copiedKey = "";
  private copyResetTimer: number | null = null;
  private status: WebMCPStatus = webMCPStatusSnapshot();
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
        const next = provBtn.dataset.aiSelectProvider as AIProviderID;
        if (next === "antigravity" || next === "claude") {
          void this.aiSvc.updateConfig({ provider: next });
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

    this.render();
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

  private renderEndpointRow(key: string, label: string, code: string): string {
    return `
      <div class="mcp-snippet">
        <div class="mcp-snippet-head">
          <span class="mcp-snippet-label">${esc(label)}</span>
          ${this.renderCopyButton(key, "Copy", code)}
        </div>
        <pre class="mcp-snippet-pre mono"><code>${esc(code)}</code></pre>
      </div>`;
  }

  private renderInAppAiSection(): string {
    const snap = this.aiSnap;
    const loggedInProviders = snap.providers.filter((p) => p.installed && p.loggedIn);
    if (loggedInProviders.length === 0) {
      return "";
    }

    const activeProv =
      loggedInProviders.find((p) => p.id === snap.config.provider) ?? loggedInProviders[0];
    const providerSummary = activeProv.account
      ? `${activeProv.name} (${activeProv.account})`
      : activeProv.name;

    const multiProviderRow =
      loggedInProviders.length > 1
        ? `
        <div class="option-row">
          <div>
            <div class="option-title">Active AI provider</div>
            <div class="option-sub">Choose which signed-in local AI account powers the assistant.</div>
          </div>
          <div class="segmented" role="group" aria-label="Active AI provider">
            ${loggedInProviders
              .map(
                (p) => `
              <button
                type="button"
                data-ai-select-provider="${esc(p.id)}"
                data-testid="ai-provider-option-${esc(p.id)}"
                class="${snap.config.provider === p.id ? "is-active" : ""}"
              >${esc(p.name)}</button>`
              )
              .join("")}
          </div>
        </div>`
        : "";

    return `
      <div class="mcp-inapp-ai-section" data-testid="inapp-ai-settings-section">
        <div class="option-row">
          <div>
            <div class="option-title">In-App AI Assistant</div>
            <div class="option-sub">Connected to ${esc(providerSummary)}. Show the AI helper below the sidebar theme switcher (<code class="mono">Ctrl+K</code>).</div>
          </div>
          <div class="option-actions mcp-inapp-ai-actions">
            ${
              snap.config.enabled
                ? `<button type="button" class="btn btn-sm" data-ai-settings-action="open-drawer" data-testid="open-ai-drawer-btn">${icons.sparkles(14)}<span>Open AI</span></button>`
                : ""
            }
            <label class="switch switch-lg">
              <input
                type="checkbox"
                data-ai-settings-toggle="enabled"
                data-testid="inapp-ai-enable-toggle"
                ${snap.config.enabled ? "checked" : ""}
              />
              <span></span>
            </label>
          </div>
        </div>
        ${multiProviderRow}
        <div class="option-row mcp-ai-voice-row">
          <div>
            <div class="option-title">Speak replies on voice commands</div>
            <div class="option-sub">Play natural conversational AI replies on a separate audio channel from the PA Race Announcer.</div>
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
        ${this.renderAiAudioSinkRow(snap)}
      </div>
      <div class="mcp-setup-divider"></div>`;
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
    if (!caps.portable) {
      this.el.innerHTML = "";
      return;
    }

    const endpointUrl = resolvePublicMcpEndpointUrl();
    const authEnabled = Boolean(caps.authRequired);
    const stdioCmd = authEnabled ? "slaprf mcp -auth user:pass" : "slaprf mcp";
    const skillInstallCmd = "slaprf skill install";
    const skillDownloadUrl = resolveBackendUrl("/v1/specs/SKILL.md");
    const toolCount = this.status.registeredCount || this.status.catalogCount || 41;
    const aiSectionHtml = this.aiSnap.available ? this.renderInAppAiSection() : "";

    this.el.innerHTML = `
      <div class="card mcp-settings-card" data-testid="mcp-settings-card">
        ${aiSectionHtml}
        <div class="mcp-status-grid">
          <div class="mcp-status-row">
            <div class="mcp-status-meta">
              <div class="option-title">Native MCP Server &amp; Agent Skill</div>
              <div class="note">Connect Antigravity, Claude Code, or Claude Desktop over Streamable HTTP or <code class="mono">stdio</code>, or install the standalone SlapRF skill.</div>
            </div>
            <div class="mcp-status-right">
              <span class="badge badge-good" data-testid="native-mcp-status-badge">Online (${toolCount} tools)</span>
            </div>
          </div>
        </div>
        <div class="mcp-tab-body">
          ${this.renderEndpointRow("http-endpoint", "Streamable HTTP endpoint", endpointUrl)}
          ${this.renderEndpointRow("stdio-cmd", "Local stdio command", stdioCmd)}
          <div class="mcp-snippet" data-testid="mcp-skill-snippet">
            <div class="mcp-snippet-head">
              <span class="mcp-snippet-label">Install SlapRF skill (Antigravity &amp; Claude Code)</span>
              <div class="option-actions">
                <a
                  class="laprf-emulator-copy-pill"
                  href="${esc(skillDownloadUrl)}"
                  download="SKILL.md"
                  data-testid="download-skill-md-link"
                >
                  <span>Download SKILL.md</span>
                </a>
                ${this.renderCopyButton("skill-install", "Copy", skillInstallCmd)}
              </div>
            </div>
            <pre class="mcp-snippet-pre mono"><code>${esc(skillInstallCmd)}</code></pre>
          </div>
        </div>
      </div>`;
  }
}
