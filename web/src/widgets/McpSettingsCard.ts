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
  subscribeCapabilities,
} from "../services/capabilities";
import {
  resolvePublicMcpEndpointUrl,
  subscribeWebMCPStatus,
  WebMCPStatus,
  webMCPStatusSnapshot,
} from "../services/webmcp_bridge";

type McpSetupTab = "chrome" | "claude" | "gemini" | "chatgpt";

const CHROME_WEBMCP_FLAG_URL = "chrome://flags/#enable-webmcp-testing";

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
 * Settings card for In-App AI & Voice control (`agy` / `claude`), Chrome WebMCP,
 * and Native MCP (`/mcp` Streamable HTTP & `slaprf mcp` stdio).
 */
export class McpSettingsCard extends Component {
  private readonly aiSvc: AiAssistantService;
  private activeTab: McpSetupTab = "chrome";
  private copiedKey = "";
  private copyResetTimer: number | null = null;
  private status: WebMCPStatus = webMCPStatusSnapshot();
  private aiSnap: AIAssistantSnapshot;
  private rescanning = false;

  constructor(el: HTMLElement, aiSvc: AiAssistantService = sharedAiAssistantService) {
    super(el);
    this.aiSvc = aiSvc;
    this.aiSnap = aiSvc.snapshot;

    this.listen(el, "change", (e) => {
      const target = e.target as HTMLElement;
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

      const provCard = target.closest<HTMLButtonElement>("button[data-ai-select-provider]");
      if (provCard) {
        const next = provCard.dataset.aiSelectProvider as AIProviderID;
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
        } else if (act === "rescan" && !this.rescanning) {
          this.rescanning = true;
          this.render();
          void this.aiSvc.refreshNow(true).finally(() => {
            this.rescanning = false;
            this.render();
          });
        }
        return;
      }

      const tabBtn = target.closest<HTMLButtonElement>("button[data-mcp-tab]");
      if (tabBtn) {
        const next = tabBtn.dataset.mcpTab as McpSetupTab;
        if (next && next !== this.activeTab) {
          this.activeTab = next;
          this.render();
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

  private renderSnippetBlock(key: string, label: string, code: string): string {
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
    const providers =
      snap.providers.length > 0
        ? snap.providers
        : [
            {
              id: "antigravity" as AIProviderID,
              name: "Antigravity",
              binaryName: "agy",
              installed: false,
              detail: "Install the Antigravity CLI (agy) and sign in once to use Google Antigravity.",
            },
            {
              id: "claude" as AIProviderID,
              name: "Claude Code",
              binaryName: "claude",
              installed: false,
              detail: "Install Claude Code (claude) and sign in with a Claude Pro or Max account.",
            },
          ];

    const cardsHtml = providers
      .map((p) => {
        const selected = snap.config.provider === p.id;
        const badgeHtml = p.installed
          ? `<span class="badge badge-good" data-testid="ai-provider-badge-${esc(p.id)}">Detected</span>`
          : `<span class="badge" data-testid="ai-provider-badge-${esc(p.id)}">Not found</span>`;
        const binMeta = p.installed && p.binaryPath
          ? `<div class="mcp-ai-provider-path mono">${esc(p.binaryPath)}${p.version ? ` (${esc(p.version)})` : ""}</div>`
          : "";
        return `
          <button
            type="button"
            class="mcp-ai-provider-card ${selected ? "is-selected" : ""}"
            data-ai-select-provider="${esc(p.id)}"
            data-testid="ai-provider-option-${esc(p.id)}"
            aria-pressed="${selected ? "true" : "false"}"
          >
            <div class="mcp-ai-provider-top">
              <div class="mcp-ai-provider-title">
                <span class="mcp-ai-radio ${selected ? "is-checked" : ""}" aria-hidden="true"></span>
                <span>${esc(p.name)}</span>
                <code class="mono mcp-ai-bin-tag">${esc(p.binaryName)}</code>
              </div>
              ${badgeHtml}
            </div>
            <div class="mcp-ai-provider-detail">${esc(p.detail)}</div>
            ${binMeta}
          </button>`;
      })
      .join("");

    return `
      <div class="mcp-inapp-ai-section" data-testid="inapp-ai-settings-section">
        <div class="option-row">
          <div>
            <div class="option-title">In-App AI &amp; Voice Assistant</div>
            <div class="option-sub">Show the AI and microphone button (<code class="mono">Ctrl+K</code>) in the top bar to control SlapRF directly using your local Antigravity or Claude Code CLI.</div>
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

        <div class="mcp-ai-providers-head">
          <span class="mcp-ai-providers-label">Backend AI provider</span>
          <button
            type="button"
            class="btn btn-ghost btn-sm mcp-ai-rescan-btn"
            data-ai-settings-action="rescan"
            ${this.rescanning ? "disabled" : ""}
          >
            ${icons.reset(13)}<span>${this.rescanning ? "Scanning..." : "Re-scan CLIs"}</span>
          </button>
        </div>

        <div class="mcp-ai-providers-grid">
          ${cardsHtml}
        </div>

        <div class="option-row mcp-ai-voice-row">
          <div>
            <div class="option-title">Speak replies on voice commands</div>
            <div class="option-sub">Read short AI confirmations aloud through the Race Announcer voice when you use the microphone.</div>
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
      </div>

      <div class="mcp-setup-divider"></div>`;
  }

  private renderTabBody(endpointUrl: string, authEnabled: boolean): string {
    const authNote = authEnabled
      ? `<div class="note mcp-auth-note">Basic authentication is active on this server. Add an <code class="mono">Authorization: Basic &lt;base64(user:pass)&gt;</code> header (or pass <code class="mono">-auth user:pass</code> to <code class="mono">slaprf mcp</code>).</div>`
      : "";

    switch (this.activeTab) {
      case "chrome": {
        return `
          <div class="mcp-tab-body">
            <p class="option-sub">Control SlapRF in this browser tab with Chrome WebMCP at zero subscription cost.</p>
            <ol class="steps mcp-steps">
              <li>
                <div class="step-body">
                  <div class="option-title">Enable WebMCP in Chrome 146+</div>
                  <div class="note">Paste <code class="mono">${esc(CHROME_WEBMCP_FLAG_URL)}</code> into the Chrome address bar, set it to <strong>Enabled</strong>, and relaunch Chrome.</div>
                  <div class="mcp-step-actions">
                    ${this.renderCopyButton("chrome-flag", "Copy Chrome flag URL", CHROME_WEBMCP_FLAG_URL)}
                  </div>
                </div>
              </li>
              <li>
                <div class="step-body">
                  <div class="option-title">Open a WebMCP assistant in Chrome</div>
                  <div class="note">Use Gemini in Chrome (as WebMCP preview rolls out) or install Google's free <strong>Model Context Tool Inspector</strong> Chrome extension with a free Google AI Studio API key, then ask: <code class="mono">"Set pilot 1 to OneEye on R1 and start practice."</code></div>
                </div>
              </li>
            </ol>
          </div>`;
      }

      case "claude": {
        const claudeCliCmd = authEnabled
          ? `claude mcp add --transport http slaprf ${endpointUrl} --header "Authorization: Basic <BASE64_USER_PASS>"`
          : `claude mcp add --transport http slaprf ${endpointUrl}`;
        const claudeDesktopJson = JSON.stringify(
          {
            mcpServers: {
              slaprf: {
                command: "slaprf",
                args: authEnabled ? ["mcp", "-url", endpointUrl.replace(/\/mcp$/, ""), "-auth", "user:pass"] : ["mcp"],
              },
            },
          },
          null,
          2
        );
        return `
          <div class="mcp-tab-body">
            <p class="option-sub">Connect Claude Code over Streamable HTTP or attach Claude Desktop (including the free plan) with the <code class="mono">slaprf mcp</code> bridge.</p>
            ${this.renderSnippetBlock("claude-cli", "Claude Code CLI (Streamable HTTP)", claudeCliCmd)}
            ${this.renderSnippetBlock("claude-desktop", "Claude Desktop (claude_desktop_config.json)", claudeDesktopJson)}
            ${authNote}
          </div>`;
      }

      case "gemini": {
        const agyCmd = authEnabled
          ? `agy mcp add -H "Authorization: Basic <BASE64_USER_PASS>" slaprf ${endpointUrl}`
          : `agy mcp add slaprf ${endpointUrl}`;
        const geminiConfig: Record<string, unknown> = {
          httpUrl: endpointUrl,
        };
        if (authEnabled) {
          geminiConfig.headers = {
            Authorization: "Basic <BASE64_USER_PASS>",
          };
        }
        const geminiJson = JSON.stringify(
          {
            mcpServers: {
              slaprf: geminiConfig,
            },
          },
          null,
          2
        );
        return `
          <div class="mcp-tab-body">
            <p class="option-sub">Register SlapRF in Google Antigravity (<code class="mono">agy</code>) or add it to <code class="mono">~/.gemini/settings.json</code> for Gemini CLI.</p>
            ${this.renderSnippetBlock("agy-cli", "Google Antigravity CLI", agyCmd)}
            ${this.renderSnippetBlock("gemini-json", "Gemini CLI (~/.gemini/settings.json)", geminiJson)}
            ${authNote}
          </div>`;
      }

      case "chatgpt": {
        const stdioCmd = authEnabled ? `slaprf mcp -auth user:pass` : `slaprf mcp`;
        return `
          <div class="mcp-tab-body">
            <p class="option-sub">Connect ChatGPT Desktop, Cursor, or any MCP 2025-06-18 client over Streamable HTTP or <code class="mono">stdio</code>.</p>
            ${this.renderSnippetBlock("http-endpoint", "Streamable HTTP MCP endpoint", endpointUrl)}
            ${this.renderSnippetBlock("stdio-cmd", "Local stdio command (auto-bridges to running server)", stdioCmd)}
            ${authNote}
          </div>`;
      }
    }
  }

  private render(): void {
    const caps = capabilitiesSnapshot();
    const endpointUrl = resolvePublicMcpEndpointUrl();
    const authEnabled = Boolean(caps.portable && caps.authRequired);
    const toolCount = this.status.registeredCount || this.status.catalogCount || 39;
    const showInAppAi = Boolean(caps.portable && this.aiSnap.supported);

    const webMcpBadge = this.status.available
      ? `<span class="badge badge-good" data-testid="webmcp-status-badge">Active (${this.status.registeredCount} tools)</span>`
      : `<span class="badge" data-testid="webmcp-status-badge">Enable Chrome flag</span>`;

    const nativeMcpBadge = caps.portable
      ? `<span class="badge badge-good" data-testid="native-mcp-status-badge">Online (${toolCount} tools)</span>`
      : `<span class="badge" data-testid="native-mcp-status-badge">Requires SlapRF Server</span>`;

    const nativeSub = caps.portable
      ? `Listening on <code class="mono">${esc(endpointUrl)}</code> and <code class="mono">slaprf mcp</code>.`
      : `Browser Demo mode supports Chrome WebMCP directly. Run SlapRF Portable to use the In-App AI Assistant or expose <code class="mono">${esc(endpointUrl)}</code> to desktop AI apps.`;

    this.el.innerHTML = `
      <div class="card mcp-settings-card" data-testid="mcp-settings-card">
        ${showInAppAi ? this.renderInAppAiSection() : ""}

        <div class="mcp-status-grid">
          <div class="mcp-status-row">
            <div class="mcp-status-meta">
              <div class="option-title">Browser WebMCP (Chrome 146+)</div>
              <div class="note">${
                this.status.available
                  ? `Registered ${this.status.registeredCount} tools on <code class="mono">${esc(this.status.scope)}.modelContext</code>.`
                  : `Exposes all ${toolCount} SlapRF tools directly inside Chrome so WebMCP assistants can control this tab for free.`
              }</div>
            </div>
            <div class="mcp-status-right">${webMcpBadge}</div>
          </div>

          <div class="mcp-status-row">
            <div class="mcp-status-meta">
              <div class="option-title">Native MCP Server (Streamable HTTP &amp; stdio)</div>
              <div class="note">${nativeSub}</div>
            </div>
            <div class="mcp-status-right">${nativeMcpBadge}</div>
          </div>
        </div>

        <div class="mcp-setup-divider"></div>

        <div class="mcp-tabs-bar">
          <div class="segmented" role="tablist" aria-label="AI client setup instructions">
            <button type="button" role="tab" data-mcp-tab="chrome" class="${this.activeTab === "chrome" ? "is-active" : ""}">Chrome WebMCP</button>
            <button type="button" role="tab" data-mcp-tab="claude" class="${this.activeTab === "claude" ? "is-active" : ""}">Claude</button>
            <button type="button" role="tab" data-mcp-tab="gemini" class="${this.activeTab === "gemini" ? "is-active" : ""}">Antigravity / Gemini</button>
            <button type="button" role="tab" data-mcp-tab="chatgpt" class="${this.activeTab === "chatgpt" ? "is-active" : ""}">ChatGPT / HTTP</button>
          </div>
        </div>

        ${this.renderTabBody(endpointUrl, authEnabled)}
      </div>`;
  }
}
