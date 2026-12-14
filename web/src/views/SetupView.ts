import { Component } from "../core/component";
import { Announcer } from "../services/announcer";
import {
  AiAssistantService,
  isDesktopMcpSupported,
  sharedAiAssistantService,
} from "../services/ai_assistant_service";
import { ApiClient } from "../services/api_client";
import {
  capabilitiesSnapshot,
  isServerDisconnectedLockout,
  subscribeCapabilities,
} from "../services/capabilities";
import { AppStore } from "../state/store";
import { isLapRFMode } from "../types/models";
import { AnnouncerSettings } from "../widgets/AnnouncerSettings";
import {
  AuthenticationSettingsCard,
  DataSourceCard,
  MultiGPSettingsCard,
  PersistenceSettings,
} from "../widgets/DataSourceCard";
import { DiagnosticsSettings } from "../widgets/DiagnosticsSettings";
import { GateCamSettingsCard } from "../widgets/GateCamSettingsCard";
import { LapRFEmulatorCard } from "../widgets/LapRFEmulatorCard";
import { AiAssistantSettingsCard, McpSettingsCard } from "../widgets/McpSettingsCard";

/** Settings page: label/description on the left, controls on the right. */
export class SetupView extends Component {
  private readonly store: AppStore;
  private readonly aiSvc: AiAssistantService;
  private readonly mcpCard: McpSettingsCard;

  constructor(
    el: HTMLElement,
    store: AppStore,
    api: ApiClient,
    announcer: Announcer,
    aiSvc: AiAssistantService = sharedAiAssistantService
  ) {
    super(el);
    this.store = store;
    this.aiSvc = aiSvc;

    el.innerHTML = `
      <div class="settings">
        <section class="settings-section" data-section-anchor="datasource">
          <div class="settings-intro">
            <h2>Datasource</h2>
            <p>Choose between standalone Demo mode and a SlapRF Server backend, or toggle track simulation.</p>
          </div>
          <div class="settings-cards" data-slot="source"></div>
        </section>

        <section class="settings-section" data-section-anchor="ai-assistant" data-slot="ai-assistant-section">
          <div class="settings-intro">
            <h2>AI Assistant</h2>
            <p>Control pilots, channels, practice sessions, race brackets, and hardware links by voice or chat with a local Gemini, Claude, or Codex account.</p>
          </div>
          <div class="settings-cards" data-slot="ai-assistant"></div>
        </section>

        <section class="settings-section" data-section-anchor="mcp" data-slot="mcp-section">
          <div class="settings-intro">
            <h2>MCP server</h2>
            <p>Host SlapRF's local Model Context Protocol server and connect installed desktop AI apps in one click.</p>
          </div>
          <div class="settings-cards" data-slot="mcp"></div>
        </section>

        <section class="settings-section" data-section-anchor="multigp" data-slot="multigp-section">
          <div class="settings-intro">
            <h2>MultiGP</h2>
            <p>Import chapter races, pull ZippyQ rounds, and push official heat times &amp; podium results directly to MultiGP.</p>
          </div>
          <div class="settings-cards" data-slot="multigp"></div>
        </section>

        <section class="settings-section" data-section-anchor="announcer">
          <div class="settings-intro">
            <h2>Announcer</h2>
            <p>Calls out lap times at the start timer using offline voices built into the app and browser.</p>
          </div>
          <div class="settings-cards" data-slot="announcer"></div>
        </section>

        <section class="settings-section" data-section-anchor="gatecam" data-slot="gatecam-section">
          <div class="settings-intro">
            <h2>GateCam</h2>
            <p>Unlock a dedicated high-speed start-gate camera verification section to correlate 60–240 FPS video trajectories with 50 Hz RF passes.</p>
          </div>
          <div class="card" data-slot="gatecam"></div>
        </section>

        <section class="settings-section" data-section-anchor="laprf-emulator" data-slot="emulator-section">
          <div class="settings-intro">
            <h2>LapRF 8-Way emulator</h2>
            <p>Hosts a local TCP :5403 LapRF 8-Way server so external LapRF-compatible timing clients can receive passes from SlapRF hardware.</p>
          </div>
          <div class="card" data-slot="laprf-emulator"></div>
        </section>

        <section class="settings-section" data-section-anchor="authentication">
          <div class="settings-intro">
            <h2>Authentication</h2>
            <p>Optionally require a username and password to sign in to this SlapRF instance.</p>
          </div>
          <div class="settings-cards" data-slot="authentication"></div>
        </section>

        <section class="settings-section" data-section-anchor="persistence">
          <div class="settings-intro">
            <h2>Persistence</h2>
            <p>Back up, restore, or reset all saved app data in this browser.</p>
          </div>
          <div class="settings-cards" data-slot="persistence"></div>
        </section>

        <section class="settings-section" data-section-anchor="diagnostics" data-slot="diagnostics-section">
          <div class="settings-intro">
            <h2>Diagnostics</h2>
            <p>Inspect, download, or clear diagnostic logs and adjust runtime log verbosity.</p>
          </div>
          <div class="settings-cards" data-slot="diagnostics"></div>
        </section>
      </div>`;

    this.adopt(new DataSourceCard(this.slot("source"), store, api));
    this.adopt(new AiAssistantSettingsCard(this.slot("ai-assistant"), aiSvc));
    this.mcpCard = this.adopt(new McpSettingsCard(this.slot("mcp"), aiSvc));
    this.adopt(new MultiGPSettingsCard(this.slot("multigp"), store, api));
    this.adopt(new AnnouncerSettings(this.slot("announcer"), announcer));
    this.adopt(new GateCamSettingsCard(this.slot("gatecam")));
    this.adopt(new LapRFEmulatorCard(this.slot("laprf-emulator"), store));
    this.adopt(new AuthenticationSettingsCard(this.slot("authentication")));
    this.adopt(new PersistenceSettings(this.slot("persistence"), api, announcer));
    this.adopt(new DiagnosticsSettings(this.slot("diagnostics"), api));

    this.onDispose(store.subscribe(["status", "config"], () => this.syncVisibility()));
    this.onDispose(subscribeCapabilities(() => this.syncVisibility()));
    this.onDispose(aiSvc.subscribe(() => this.syncVisibility()));
    this.syncVisibility();
  }

  public onActivate(): void {
    void this.aiSvc.refreshNow(false);
    void this.mcpCard.refresh();
  }

  private syncVisibility(): void {
    const caps = capabilitiesSnapshot();
    const lockedOut = isServerDisconnectedLockout();
    const sim = lockedOut ? false : this.store.simulatorRunning;
    const isLapRF = isLapRFMode(this.store.timingHardwareMode);
    const aiVisible = caps.portable && this.aiSvc.snapshot.settingsAvailable;

    const mgpSec = this.el.querySelector<HTMLElement>('[data-slot="multigp-section"]');
    if (mgpSec) {
      mgpSec.style.display = sim || caps.portable || lockedOut ? "" : "none";
    }
    const aiSec = this.el.querySelector<HTMLElement>('[data-slot="ai-assistant-section"]');
    if (aiSec) {
      aiSec.style.display = aiVisible ? "" : "none";
    }
    const mcpSec = this.el.querySelector<HTMLElement>('[data-slot="mcp-section"]');
    if (mcpSec) {
      mcpSec.style.display = isDesktopMcpSupported() ? "" : "none";
    }
    const emuSec = this.el.querySelector<HTMLElement>('[data-slot="emulator-section"]');
    if (emuSec) {
      emuSec.style.display = caps.portable && !isLapRF ? "" : "none";
    }
    const gcSec = this.el.querySelector<HTMLElement>('[data-slot="gatecam-section"]');
    if (gcSec) {
      gcSec.style.display = caps.portable && (caps.gatecamSupported ?? true) ? "" : "none";
    }

    this.el.querySelectorAll<HTMLElement>(".settings-section").forEach((sec) => {
      if (sec.dataset.sectionAnchor === "datasource") return;
      sec.classList.toggle("is-server-locked", lockedOut);
      (sec as HTMLElement & { inert?: boolean }).inert = lockedOut;
      if (lockedOut) {
        sec.setAttribute("aria-disabled", "true");
      } else {
        sec.removeAttribute("aria-disabled");
      }
    });
  }
}
