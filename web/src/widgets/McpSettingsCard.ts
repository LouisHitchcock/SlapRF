import { Component } from "../core/component";
import { esc } from "../core/format";
import { icons } from "../core/icons";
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
 * Settings card for AI Agent control via Chrome WebMCP (free, built into Chrome) and
 * Native MCP (`/mcp` Streamable HTTP & `slaprf mcp` stdio for Claude, Gemini CLI, and ChatGPT).
 */
export class McpSettingsCard extends Component {
  private activeTab: McpSetupTab = "chrome";
  private copiedKey = "";
  private copyResetTimer: number | null = null;
  private status: WebMCPStatus = webMCPStatusSnapshot();

  constructor(el: HTMLElement) {
    super(el);

    this.listen(el, "click", (e) => {
      const target = e.target as HTMLElement;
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

  private renderTabBody(endpointUrl: string, authEnabled: boolean): string {
    const authNote = authEnabled
      ? `<div class="note mcp-auth-note">Basic authentication is active on this server. Add an <code class="mono">Authorization: Basic &lt;base64(user:pass)&gt;</code> header (or pass <code class="mono">-auth user:pass</code> to <code class="mono">slaprf mcp</code>).</div>`
      : "";

    switch (this.activeTab) {
      case "chrome": {
        return `
          <div class="mcp-tab-body">
            <p class="option-sub">Use Gemini in Chrome to control SlapRF in this tab with zero subscription cost.</p>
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
                  <div class="option-title">Open Gemini in Chrome and speak or type commands</div>
                  <div class="note">Keep this SlapRF tab open, click the Gemini button in Chrome's top-right toolbar, and ask: <code class="mono">"Set pilot 1 to OneEye on R1 and start practice."</code></div>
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
            <p class="option-sub">Connect Claude Code over Streamable HTTP or attach Claude Desktop with the <code class="mono">slaprf mcp</code> bridge.</p>
            ${this.renderSnippetBlock("claude-cli", "Claude Code CLI (Streamable HTTP)", claudeCliCmd)}
            ${this.renderSnippetBlock("claude-desktop", "Claude Desktop (claude_desktop_config.json)", claudeDesktopJson)}
            ${authNote}
          </div>`;
      }

      case "gemini": {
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
            <p class="option-sub">Add SlapRF to <code class="mono">~/.gemini/settings.json</code> for Gemini CLI or Antigravity.</p>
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

    const webMcpBadge = this.status.available
      ? `<span class="badge badge-good" data-testid="webmcp-status-badge">Active (${this.status.registeredCount} tools)</span>`
      : `<span class="badge" data-testid="webmcp-status-badge">Enable Chrome flag</span>`;

    const nativeMcpBadge = caps.portable
      ? `<span class="badge badge-good" data-testid="native-mcp-status-badge">Online (${toolCount} tools)</span>`
      : `<span class="badge" data-testid="native-mcp-status-badge">Requires SlapRF Server</span>`;

    const nativeSub = caps.portable
      ? `Listening on <code class="mono">${esc(endpointUrl)}</code> and <code class="mono">slaprf mcp</code>.`
      : `Browser Demo mode supports Chrome WebMCP directly. Run SlapRF Portable to expose <code class="mono">${esc(endpointUrl)}</code> to desktop AI apps.`;

    this.el.innerHTML = `
      <div class="card mcp-settings-card" data-testid="mcp-settings-card">
        <div class="mcp-status-grid">
          <div class="mcp-status-row">
            <div class="mcp-status-meta">
              <div class="option-title">Browser WebMCP (Gemini in Chrome)</div>
              <div class="note">${
                this.status.available
                  ? `Registered ${this.status.registeredCount} tools on <code class="mono">${esc(this.status.scope)}.modelContext</code>.`
                  : `Exposes all ${toolCount} SlapRF tools directly inside Chrome so Gemini in Chrome can control the app for free.`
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
            <button type="button" role="tab" data-mcp-tab="chrome" class="${this.activeTab === "chrome" ? "is-active" : ""}">Chrome Gemini</button>
            <button type="button" role="tab" data-mcp-tab="claude" class="${this.activeTab === "claude" ? "is-active" : ""}">Claude</button>
            <button type="button" role="tab" data-mcp-tab="gemini" class="${this.activeTab === "gemini" ? "is-active" : ""}">Gemini CLI</button>
            <button type="button" role="tab" data-mcp-tab="chatgpt" class="${this.activeTab === "chatgpt" ? "is-active" : ""}">ChatGPT / HTTP</button>
          </div>
        </div>

        ${this.renderTabBody(endpointUrl, authEnabled)}
      </div>`;
  }
}
