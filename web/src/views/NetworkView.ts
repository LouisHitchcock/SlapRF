import { Component } from "../core/component";
import { isCustomSelectOpenWithin, scanCustomSelects } from "../core/custom_select";
import { esc } from "../core/format";
import { icons } from "../core/icons";
import { scanSettingsIntroCollapse } from "../core/settings_intro";
import { getAppTheme, subscribeAppTheme } from "../core/theme";
import { ApiClient } from "../services/api_client";
import { capabilitiesSnapshot, resolveBackendUrl, subscribeCapabilities } from "../services/capabilities";
import {
  LapRFDiscoveredDevice,
  sharedLapRFLink,
} from "../services/laprf_hardware_link";
import {
  DEFAULT_FPVGATE_AP_HOST,
  DEFAULT_FPVGATE_PORT,
  FPVGateDiscoveredDevice,
  sharedFPVGateLink,
} from "../services/fpvgate_hardware_link";
import {
  DEFAULT_RH_ADMIN_PASS,
  DEFAULT_RH_ADMIN_USER,
  DEFAULT_RH_PORT,
  RHDiscoveredDevice,
  RHUSBPortInfo,
  sharedRHLink,
} from "../services/rh_hardware_link";
import { bindSimSerialStore, pickDiscoveredNetworkDevice } from "../services/sim_serial_port";
import {
  getKnownHardwareTimers,
  getPairedBluetoothHub,
  LiveSample,
  sharedTimerConsole,
  SlapRFNetworkDiscoveredDevice,
  TimerConsole,
  TimerStatus,
  usbPool,
} from "../services/timer_console";
import { timerColor } from "../state/selectors";
import { AppStore } from "../state/store";
import {
  DetectedTimer,
  isFPVGateMode,
  isLapRFMode,
  isRotorHazardMode,
  isSlapRFMode,
  normalizeTimingHardwareMode,
  TimingHardwareMode,
} from "../types/models";
import { channelColor, DBM_MAX, DBM_MIN, formatHardwareFreq, RACEBAND, racebandName } from "./debug/charts";

const NETWORK_PREFS_KEY = "slaprf.ui.network_prefs.v1";

function fmtCompactFrameCount(n: number): string {
  const v = Math.max(0, Math.round(n));
  if (v >= 1_000_000) return `${(v / 1_000_000).toFixed(2)}M`;
  if (v >= 10_000) return `${(v / 1_000).toFixed(1)}k`;
  return String(v);
}

function fmtRateBadgeHtml(rate: number): string {
  const clamped = Math.min(999.9, Math.max(0, Number.isFinite(rate) ? rate : 0));
  return `<span class="net-metric-pair"><span class="net-num-slot is-rate">${clamped.toFixed(1)}</span> <span>pkt/s</span></span>`;
}

function fmtFramesBadgeHtml(frames: number): string {
  return `<span class="net-metric-pair"><span class="net-num-slot is-frames">${fmtCompactFrameCount(frames)}</span> <span class="net-unit-desktop">frames rx</span><span class="net-unit-mobile">fr rx</span></span>`;
}

function fmtKpiFramesHtml(frames: number, rate: number): string {
  const clamped = Math.min(999.9, Math.max(0, Number.isFinite(rate) ? rate : 0));
  return `<span class="net-metric-pair"><span class="net-num-slot is-frames">${fmtCompactFrameCount(frames)}</span> <span class="note">(<span class="net-metric-pair"><span class="net-num-slot is-rate">${clamped.toFixed(1)}</span> <span>pkt/s</span></span>)</span></span>`;
}

function fmtEngineReceivedHtml(samples: number): string {
  return `<span class="net-metric-pair"><span class="net-num-slot is-frames">${fmtCompactFrameCount(samples)}</span> <span>samples</span></span>`;
}

function fmtMsAgoHtml(ms: number): string {
  const clamped = Math.min(9999, Math.max(0, Math.round(ms)));
  return `<span class="net-metric-pair"><span class="net-num-slot is-ms">${clamped}</span> <span>ms ago</span></span>`;
}

interface TopologyHubInfo {
  populated: boolean;
  online: boolean;
  label: string;
  fp: string;
  fw: string;
  mac: string;
  ch: number;
  viaUsb: boolean;
  emergencyMode: boolean;
  serverFrames?: number;
  engineFrames?: number;
  dbm?: number[];
  statusNote: string;
}

interface TopologySpokeInfo {
  slot: number;
  populated: boolean;
  /** True when the 2.4 GHz ESP-NOW link is actively streaming/synced (renders solid; false renders dashed). */
  espNowActive: boolean;
  inHubStatus: boolean;
  viaUsb: boolean;
  label: string;
  fp: string;
  fw: string;
  mac?: string;
  frames: number;
  msAgo?: number;
  beaconMsAgo?: number;
  seq?: number;
  dbm?: number[];
  ratePktPerSec: number;
  serverFrames: number;
  serverRssi?: number[];
  sourceNote: string;
}

/**
 * Dedicated Network page (`#/network`):
 * 1. Topology: Hub-and-Spoke radial/star diagram with Hub (Slot 1) in the center and 6 Spoke slots (Slots 2–7) around it.
 *    Active ESP-NOW links render solid; inactive/open slots render dashed.
 * 2. Timer: Inspector section below Topology showing the details and 5.8 GHz channel readings of the selected timer.
 */
export class NetworkView extends Component {
  private readonly store: AppStore;
  private readonly api: ApiClient;
  private readonly console: TimerConsole;
  private status: TimerStatus | null = null;
  private live: LiveSample | null = null;
  private liveAtMs = 0;
  /** Selected TDMA slot in the topology (1 = Center Hub, 2..7 = Child Spokes). */
  private selectedSlot: number | null = null;
  private userPickedSlot = false;
  private spokeRateTracker = new Map<number, { frames: number; atMs: number; ratePktPerSec: number }>();
  private signalEnabledCh: boolean[] = [true, true, true, true, true, true, true, true];
  private lastTopologyHtml = "";
  private lastTopologyStructKey = "";
  private lastTimerHtml = "";
  private lastTimerStructKey = "";
  private rafId = 0;
  private showAllPorts = false;
  private connError: string | null = null;
  /** Identify toggles sent but not yet confirmed by a status line (fingerprint -> wanted state). */
  private identifyPending = new Map<string, { on: boolean; atMs: number }>();
  /** True while "All Raceband" band survey is active (Hub & Spokes sweep R1..R8). */
  private surveyAllRaceband = false;
  private surveyError: string | null = null;
  private surveyLeaseTimer: number | null = null;
  private didResetTempHubChannels = false;
  private isViewActive = true;

  private laprfHost = "192.168.1.2";
  private laprfPort = 5403;
  private laprfBusy = false;
  private laprfScanning = false;
  private laprfScannedSubnet = "";
  private laprfDiscovered: LapRFDiscoveredDevice[] = [];
  private laprfError: string | null = null;
  private lastLaprfConnSig = "";
  private lastLaprfTimersStructSig = "";
  private livePollTimer: number | null = null;
  private livePollInFlight = false;
  private livePollTick = 0;

  private rhHost = "192.168.1.101";
  private rhPort = DEFAULT_RH_PORT;
  private rhUser = DEFAULT_RH_ADMIN_USER;
  private rhPass = DEFAULT_RH_ADMIN_PASS;
  private rhRevealPass = false;
  private rhCredPrompt: {
    scope: "manual" | "discovered" | "card";
    key: string;
    host: string;
    port: number;
    label: string;
    timerId?: number;
  } | null = null;
  private rhCredsByEndpoint = new Map<string, { user: string; pass: string }>();
  private rhBusy = false;
  private rhScanning = false;
  private rhScannedSubnet = "";
  private rhDiscovered: RHDiscoveredDevice[] = [];
  private rhError: string | null = null;
  private lastRhConnSig = "";
  private lastRhTimersStructSig = "";

  private rhUsbPorts: RHUSBPortInfo[] = [];
  private rhUsbSelectedPort = "";
  private rhUsbBaudRate = 0;
  private rhUsbShowAllPorts = false;
  private rhUsbRefreshing = false;
  private rhUsbLoadedOnce = false;
  private lastRhUsbConnSig = "";
  private lastRhUsbTimersStructSig = "";

  private fpvgateHost = DEFAULT_FPVGATE_AP_HOST;
  private fpvgatePort = DEFAULT_FPVGATE_PORT;
  private fpvgateBusy = false;
  private fpvgateDiscovered: FPVGateDiscoveredDevice[] = [];
  private fpvgateError: string | null = null;
  private lastFpvgateConnSig = "";
  private lastFpvgateTimersStructSig = "";
  private lastFpvgateUsbTimersStructSig = "";
  private modeSwitchBusy = false;
  private slaprfNetHost = "192.168.1.110";
  private slaprfNetPort = 5480;
  private lastSlaprfNetFieldsSig = "";
  private lastModeSelectorSig = "";
  private lastSlaprfConnSig = "";
  private lastExternalInlineSig = "";
  private lastNetSubbarSig = "";
  private lastRhAuthModalSig = "";
  private lastRenderedHardwareMode: TimingHardwareMode | "" = "";

  constructor(el: HTMLElement, store: AppStore, api: ApiClient) {
    super(el);
    this.store = store;
    this.api = api;
    this.console = usbPool.primaryConsole();
    this.loadPrefs();
    if (this.console.connected && this.console.lastStatus) {
      this.status = this.console.lastStatus;
    }

    el.innerHTML = `
      <div class="settings debug-page network-page">
        <section class="settings-section" data-section-anchor="connection">
          <div class="settings-intro" data-slot="connection-intro">
            <h2>Connection</h2>
            <p>Connect the Hub (or a Spoke) over USB-C to inspect the 2.4 GHz network and 5.8 GHz channel readings.</p>
          </div>
          <div class="debug-status-layout">
            <div class="card card-flush net-conn-card" data-slot="net-conn-card">
              <div class="net-conn-main">
                <div class="net-conn-fields">
                  <div class="net-conn-field is-mode">
                    <div class="net-conn-mode-select-host" data-slot="network-mode-selector"></div>
                  </div>
                  <div class="net-conn-mode-fields" data-slot="slaprf-net-connection" style="display:none"></div>
                  <div class="net-conn-mode-fields" data-slot="laprf-connection" style="display:none"></div>
                  <div class="net-conn-mode-fields" data-slot="rh-connection" style="display:none"></div>
                  <div class="net-conn-mode-fields" data-slot="fpvgate-connection" style="display:none"></div>
                </div>
                <div class="net-conn-actions">
                  <div class="net-conn-action-group" data-slot="connection"></div>
                  <div class="net-conn-action-group" data-slot="external-conn-actions" style="display:none"></div>
                </div>
              </div>
              <div class="net-conn-subbar" data-slot="net-conn-subbar" style="display:none"></div>
              <div data-slot="rh-auth-modal" style="display:none"></div>
            </div>
          </div>
        </section>

        <div data-slot="slaprf-sections" style="display:contents">
          <section class="settings-section" data-section-anchor="topology">
            <div class="settings-intro">
              <h2>Topology</h2>
              <p class="net-topo-intro-desktop">Parent Hub (Slot 1) in the center with 6 Spoke slots (Slots 2–7) around it. Active ESP-NOW links are solid; open or inactive slots are dashed. Click any slot to inspect it below.</p>
              <p class="net-topo-intro-mobile">Hub (Slot 1) and connected Spokes over 2.4 GHz ESP-NOW. Tap the Hub or any Spoke node in the graph to inspect it below.</p>
            </div>
            <div class="debug-status-layout" data-slot="topology"></div>
          </section>

          <section class="settings-section" data-section-anchor="timer">
            <div class="settings-intro">
              <h2>Timer</h2>
              <p>Identity, 2.4 GHz TDMA link stats, and live 5.8 GHz channel readings for the selected slot.</p>
            </div>
            <div class="debug-status-layout" data-slot="timer-detail"></div>
          </section>
        </div>

        <div data-slot="laprf-sections" style="display:none">
          <section class="settings-section" data-section-anchor="timer">
            <div class="settings-intro">
              <h2>LapRF timers</h2>
              <p>Live 8-slot RSSI readings (300–3500 scale), gate arming state, clock sync, and measured supply voltage for each LapRF 8-Way timer.</p>
            </div>
            <div class="debug-status-layout" data-slot="laprf-timers"></div>
          </section>
        </div>

        <div data-slot="rh-sections" style="display:none">
          <section class="settings-section" data-section-anchor="timer">
            <div class="settings-intro">
              <h2>RotorHazard devices</h2>
              <p>Live receiver node RSSI readings (0–255 scale), dual Enter/Exit hysteresis thresholds, gate arming state, and clock sync for each RotorHazard device.</p>
            </div>
            <div class="debug-status-layout" data-slot="rh-timers"></div>
          </section>
        </div>

        <div data-slot="rh-usb-sections" style="display:none">
          <section class="settings-section" data-section-anchor="timer">
            <div class="settings-intro">
              <h2>RotorHazard USB devices</h2>
              <p>Live receiver node RSSI readings (0-255 scale), dual Enter/Exit hysteresis thresholds, gate arming state, and serial RTT for each RotorHazard USB device.</p>
            </div>
            <div class="debug-status-layout" data-slot="rh-usb-timers"></div>
          </section>
        </div>

        <div data-slot="fpvgate-sections" style="display:none">
          <section class="settings-section" data-section-anchor="timer">
            <div class="settings-intro" data-slot="fpvgate-timers-intro">
              <h2>FPVGate Network timers</h2>
              <p>Live 10-bit C5 / RX5808 receiver RSSI readings (0-255 scale), dual Enter/Exit hysteresis thresholds, gate arming state, and microsecond clock sync over Wi-Fi or Ethernet.</p>
            </div>
            <div class="debug-status-layout" data-slot="fpvgate-timers"></div>
          </section>
        </div>

        <div data-slot="fpvgate-usb-sections" style="display:none">
          <section class="settings-section" data-section-anchor="timer">
            <div class="settings-intro">
              <h2>FPVGate USB Serial timers</h2>
              <p>Live C5MK receiver node RSSI readings (0-255 scale), dual Enter/Exit hysteresis thresholds, gate arming state, and serial RTT for each FPVGate USB Serial timer.</p>
            </div>
            <div class="debug-status-layout" data-slot="fpvgate-usb-timers"></div>
          </section>
        </div>
      </div>`;

    const unsubMain = this.console.subscribe({
      onConnect: () => {
        this.status = this.activeStatus();
        this.renderAll();
      },
      onStatus: (s) => {
        this.status = this.activeStatus();
        if (
          s.role === 1 &&
          s.freqsTemporary &&
          !this.surveyAllRaceband &&
          !this.didResetTempHubChannels &&
          capabilitiesSnapshot().portable &&
          !this.store.simulatorRunning
        ) {
          this.didResetTempHubChannels = true;
          void usbPool.hubConsole()?.send("CHANNELS RESET").catch(() => undefined);
        }
        this.renderAll();
      },
      onLive: (l) => {
        this.live = l;
        this.liveAtMs = Date.now();
        if (this.selectedSlot === 1 || (this.status?.role === 2 && this.selectedSlot === this.status.slot)) {
          this.scheduleLiveRefresh();
        }
      },
      onHubPackets: () => {
        this.scheduleLiveRefresh();
      },
      onHubLive: () => {
        this.scheduleLiveRefresh();
      },
      onConfig: () => {
        this.renderAll();
      },
      onDisconnect: () => {
        this.status = this.activeStatus();
        if (!this.status) {
          this.live = null;
          this.userPickedSlot = false;
          this.selectedSlot = 1;
          this.signalEnabledCh = [true, true, true, true, true, true, true, true];
          this.spokeRateTracker.clear();
          this.identifyPending.clear();
        }
        this.renderAll();
      },
    });

    const unsubState = usbPool.onChange(() => {
      this.status = this.activeStatus();
      this.renderAll();
    });

    const unsubBridge = this.api.hubBridge.subscribe(() => {
      this.scheduleLiveRefresh();
    });

    const unsubStore = this.store.subscribe(["status", "config", "telemetry"], () => {
      if (this.surveyAllRaceband && this.isLiveRaceHeatActive()) {
        void this.setSurveyMode(false);
        return;
      }
      if (this.store.timingHardwareMode !== this.lastRenderedHardwareMode) {
        this.renderAll();
        return;
      }
      this.scheduleLiveRefresh();
    });

    const unsubLaprf = sharedLapRFLink.subscribe(() => {
      this.scheduleLiveRefresh();
    });

    const unsubRh = sharedRHLink.subscribe(() => {
      this.scheduleLiveRefresh();
    });

    const unsubFpvgate = sharedFPVGateLink.subscribe(() => {
      this.scheduleLiveRefresh();
    });

    const unsubCaps = subscribeCapabilities(() => {
      this.renderAll();
    });

    this.livePollTimer = window.setInterval(() => {
      if (document.hidden) return;
      this.livePollTick++;
      const hwMode = this.store.timingHardwareMode;
      if (isSlapRFMode(hwMode)) {
        if (this.store.simulatorRunning) {
          this.scheduleLiveRefresh();
        } else {
          const s = this.activeStatus();
          if (
            s &&
            s.role === 2 &&
            !s.scanLive &&
            !s.emergencyMode &&
            this.livePollTick % 2 === 0 &&
            !this.livePollInFlight
          ) {
            this.livePollInFlight = true;
            void usbPool.mainConsole
              .send("STATUS?")
              .catch(() => undefined)
              .finally(() => {
                this.livePollInFlight = false;
              });
          }
          this.scheduleLiveRefresh();
        }
        return;
      }
      if (isLapRFMode(hwMode) || isRotorHazardMode(hwMode) || isFPVGateMode(hwMode)) {
        if (this.store.simulatorRunning) {
          if (!this.livePollInFlight) {
            this.livePollInFlight = true;
            void this.api
              .pollStatusNow()
              .catch(() => undefined)
              .finally(() => {
                this.livePollInFlight = false;
                this.scheduleLiveRefresh();
              });
          }
        } else {
          if (this.livePollTick % 2 === 0) {
            if (isLapRFMode(hwMode)) {
              void sharedLapRFLink.refreshStatus();
            } else if (isFPVGateMode(hwMode)) {
              void sharedFPVGateLink.refreshStatus();
            } else {
              void sharedRHLink.refreshStatus();
            }
          }
          this.scheduleLiveRefresh();
        }
      }
    }, 55);

    let touchSlotTap: {
      pointerId: number;
      startX: number;
      startY: number;
      slotNum?: number;
      identifyFp?: string;
      identifyWant?: boolean;
    } | null = null;

    this.listen(el, "pointerdown", (e) => {
      const pe = e as PointerEvent;
      if (pe.pointerType === "mouse" && pe.button !== 0) return;
      const idBtn = (pe.target as HTMLElement).closest<HTMLButtonElement>('[data-action="toggle-identify"]');
      const slotBtn = idBtn
        ? null
        : (pe.target as HTMLElement).closest<HTMLElement>('[data-action="select-topology-slot"]');
      if (!idBtn && !slotBtn) return;

      // On touch/pen screens, defer selection until pointerup so vertical scroll drags never accidentally select a slot.
      if (pe.pointerType !== "mouse") {
        touchSlotTap = {
          pointerId: pe.pointerId,
          startX: pe.clientX,
          startY: pe.clientY,
          slotNum: slotBtn ? Number(slotBtn.dataset.slotNum) : undefined,
          identifyFp: idBtn && !idBtn.disabled ? idBtn.dataset.fp || "" : undefined,
          identifyWant: idBtn && !idBtn.disabled ? idBtn.dataset.on !== "1" : undefined,
        };
        return;
      }

      if (idBtn) {
        if (!idBtn.disabled) void this.toggleIdentify(idBtn.dataset.fp || "", idBtn.dataset.on !== "1");
        return;
      }
      if (slotBtn) {
        this.selectTopologySlot(Number(slotBtn.dataset.slotNum));
      }
    });
    this.listen(el, "pointermove", (e) => {
      const pe = e as PointerEvent;
      if (touchSlotTap && pe.pointerId === touchSlotTap.pointerId) {
        if (Math.hypot(pe.clientX - touchSlotTap.startX, pe.clientY - touchSlotTap.startY) > 10) {
          touchSlotTap = null;
        }
      }
    });
    this.listen(el, "pointercancel", () => {
      touchSlotTap = null;
    });
    this.listen(el, "pointerup", (e) => {
      const pe = e as PointerEvent;
      if (!touchSlotTap || pe.pointerId !== touchSlotTap.pointerId) return;
      const pending = touchSlotTap;
      touchSlotTap = null;
      if (Math.hypot(pe.clientX - pending.startX, pe.clientY - pending.startY) > 10) return;
      if (pending.identifyFp !== undefined && pending.identifyWant !== undefined) {
        void this.toggleIdentify(pending.identifyFp, pending.identifyWant);
      } else if (pending.slotNum !== undefined && Number.isFinite(pending.slotNum)) {
        this.selectTopologySlot(pending.slotNum);
      }
    });
    this.listen(el, "click", (e) => void this.onClick(e));
    this.listen(el, "dblclick", (e) => this.onDblClick(e));
    this.listen(el, "input", (e) => {
      const t = e.target as HTMLInputElement;
      if (t.dataset.field === "slaprf-net-host") {
        this.slaprfNetHost = t.value;
        this.savePrefs();
      } else if (t.dataset.field === "slaprf-net-port") {
        const p = Number(t.value);
        if (Number.isFinite(p) && p > 0) {
          this.slaprfNetPort = p;
          this.savePrefs();
        }
      } else if (t.dataset.field === "laprf-host") {
        this.laprfHost = t.value;
      } else if (t.dataset.field === "laprf-port") {
        const p = Number(t.value);
        if (Number.isFinite(p) && p > 0) this.laprfPort = p;
      } else if (t.dataset.field === "rh-host") {
        this.rhHost = t.value;
      } else if (t.dataset.field === "rh-port") {
        const p = Number(t.value);
        if (Number.isFinite(p) && p > 0) this.rhPort = p;
      } else if (t.dataset.field === "fpvgate-host") {
        this.fpvgateHost = t.value;
      } else if (t.dataset.field === "fpvgate-port") {
        const p = Number(t.value);
        if (Number.isFinite(p) && p > 0) this.fpvgatePort = p;
      } else if (t.dataset.field === "rh-cred-user") {
        this.rhUser = t.value;
      } else if (t.dataset.field === "rh-cred-pass") {
        this.rhPass = t.value;
      }
    });
    this.listen(el, "keydown", (e) => {
      const ke = e as KeyboardEvent;
      const rowBtn = (ke.target as HTMLElement | null)?.closest<HTMLElement>('[data-action="net-signal-ch"]');
      if (rowBtn && (ke.key === "Enter" || ke.key === " ")) {
        ke.preventDefault();
        this.toggleSignalCh(Number(rowBtn.dataset.ch));
        return;
      }
      const t = ke.target as HTMLInputElement | null;
      if (
        ke.key === "Enter" &&
        t &&
        (t.dataset.field === "rh-cred-user" || t.dataset.field === "rh-cred-pass")
      ) {
        ke.preventDefault();
        void this.submitRhCredPrompt();
      } else if (ke.key === "Escape" && this.rhCredPrompt) {
        ke.preventDefault();
        this.rhCredPrompt = null;
        this.rhError = null;
        this.lastRhConnSig = "";
        this.lastRhTimersStructSig = "";
        this.renderAll();
      }
    });
    this.listen(el, "change", (e) => {
      const t = e.target as HTMLInputElement | HTMLSelectElement;
      if (t.dataset.field === "network-hardware-mode") {
        const next: TimingHardwareMode = normalizeTimingHardwareMode(t.value);
        void this.onChangeHardwareMode(next);
      } else if (t.matches("[data-all-ports]")) {
        this.showAllPorts = (t as HTMLInputElement).checked;
        this.savePrefs();
      } else if (t.dataset.field === "rh-usb-port") {
        this.rhUsbSelectedPort = t.value;
        this.lastRhUsbConnSig = "";
        this.renderAll();
      } else if (t.dataset.field === "rh-usb-baud") {
        const b = Number(t.value);
        this.rhUsbBaudRate = Number.isFinite(b) && b > 0 ? b : 0;
        this.lastRhUsbConnSig = "";
        this.renderAll();
      } else if (t.dataset.field === "rh-usb-all-ports") {
        this.rhUsbShowAllPorts = (t as HTMLInputElement).checked;
        void this.refreshRhUsbPorts();
      }
    });

    const unsubTheme = subscribeAppTheme(() => {
      this.lastTopologyHtml = "";
      this.lastTopologyStructKey = "";
      this.lastTimerHtml = "";
      this.lastTimerStructKey = "";
      this.lastLaprfConnSig = "";
      this.lastLaprfTimersStructSig = "";
      this.lastRhConnSig = "";
      this.lastRhTimersStructSig = "";
      this.lastRhUsbConnSig = "";
      this.lastRhUsbTimersStructSig = "";
      this.lastFpvgateConnSig = "";
      this.lastFpvgateTimersStructSig = "";
      this.lastFpvgateUsbTimersStructSig = "";
      this.lastModeSelectorSig = "";
      this.lastSlaprfConnSig = "";
      this.lastExternalInlineSig = "";
      this.lastNetSubbarSig = "";
      this.lastRhAuthModalSig = "";
      this.renderAll();
    });

    const onBeforeUnload = () => {
      this.releaseSurveyOnLeave();
    };
    const onVisibilityChange = () => {
      if (document.hidden && this.surveyAllRaceband) {
        this.releaseSurveyOnLeave();
        this.renderAll();
      }
    };
    window.addEventListener("beforeunload", onBeforeUnload);
    document.addEventListener("visibilitychange", onVisibilityChange);

    this.onDispose(() => {
      window.removeEventListener("beforeunload", onBeforeUnload);
      document.removeEventListener("visibilitychange", onVisibilityChange);
      this.releaseSurveyOnLeave();
      if (this.rafId !== 0) {
        window.cancelAnimationFrame(this.rafId);
        this.rafId = 0;
      }
      if (this.livePollTimer !== null) {
        window.clearInterval(this.livePollTimer);
        this.livePollTimer = null;
      }
      unsubMain();
      unsubState();
      unsubBridge();
      unsubStore();
      unsubLaprf();
      unsubRh();
      unsubFpvgate();
      unsubCaps();
      unsubTheme();
    });

    void this.syncInitialSurveyState();
    this.renderAll();
  }

  public override onActivate(): void {
    this.isViewActive = true;
    void this.syncInitialSurveyState();
    this.renderAll();
  }

  public override onDeactivate(): void {
    this.isViewActive = false;
    if (this.surveyAllRaceband) {
      this.releaseSurveyOnLeave();
      this.renderAll();
    } else {
      this.stopSurveyLeaseTimer();
    }
  }

  private slot(name: string): HTMLElement {
    return this.el.querySelector<HTMLElement>(`[data-slot="${name}"]`)!;
  }

  private loadPrefs(): void {
    try {
      const raw = window.localStorage.getItem(NETWORK_PREFS_KEY);
      if (!raw) return;
      const p = JSON.parse(raw) as Record<string, unknown>;
      if (typeof p.showAllPorts === "boolean") {
        this.showAllPorts = p.showAllPorts;
      }
      if (typeof p.slaprfNetHost === "string" && p.slaprfNetHost.trim()) {
        this.slaprfNetHost = p.slaprfNetHost.trim();
      }
      if (typeof p.slaprfNetPort === "number" && Number.isFinite(p.slaprfNetPort) && p.slaprfNetPort > 0) {
        this.slaprfNetPort = Math.round(p.slaprfNetPort);
      }
      if (Array.isArray(p.signalEnabledCh) && p.signalEnabledCh.length === 8) {
        this.signalEnabledCh = p.signalEnabledCh.map(Boolean);
      }
    } catch {
      // ignore
    }
  }

  private savePrefs(): void {
    try {
      window.localStorage.setItem(
        NETWORK_PREFS_KEY,
        JSON.stringify({
          showAllPorts: this.showAllPorts,
          slaprfNetHost: this.slaprfNetHost,
          slaprfNetPort: this.slaprfNetPort,
          signalEnabledCh: this.signalEnabledCh,
        })
      );
    } catch {
      // ignore
    }
  }

  /**
   * The last `LIVE` sample, only while the stream is still running. The Debug page (or its
   * self-test) turns `LIVE` on and off; a stale sample must not freeze the bars after it stops.
   */
  private freshLive(): LiveSample | null {
    return this.live && Date.now() - this.liveAtMs < 1000 ? this.live : null;
  }

  private isLiveRaceHeatActive(): boolean {
    const r = this.store.raceState;
    if (
      !r?.generated ||
      r.emergencyStopped ||
      r.lifecycle === "paused" ||
      r.lifecycle === "completed" ||
      r.lifecycle === "scrapped"
    ) {
      return false;
    }
    return Boolean(r.heats?.some((h) => h.state === "countdown" || h.state === "running"));
  }

  /**
   * Mirrors `tracker.ComputeActivePilotChannels`: maps enabled pilots onto the 8 hardware slots
   * (0 = disabled slot) and collects pilot callsigns per slot and per frequency.
   */
  private computeCourseChannelTable(): {
    slotMhz: number[];
    mhzPilots: Map<number, string[]>;
  } {
    const slotMhz = [0, 0, 0, 0, 0, 0, 0, 0];
    const mhzPilots = new Map<number, string[]>();
    const pilots = this.store.pilots ?? [];
    for (const p of pilots) {
      if (!p.enabled || p.frequencyMhz < 5180) continue;
      const list = mhzPilots.get(p.frequencyMhz) ?? [];
      if (p.callsign && !list.includes(p.callsign)) list.push(p.callsign);
      mhzPilots.set(p.frequencyMhz, list);
    }
    for (let ch = 0; ch < 8; ch++) {
      const p = pilots[ch];
      if (p && p.enabled && p.frequencyMhz >= 5180) {
        slotMhz[ch] = p.frequencyMhz;
      }
    }
    for (let i = 8; i < pilots.length; i++) {
      const p = pilots[i];
      if (!p?.enabled || p.frequencyMhz < 5180) continue;
      for (let ch = 0; ch < 8; ch++) {
        if (slotMhz[ch] === 0) {
          slotMhz[ch] = p.frequencyMhz;
          break;
        }
      }
    }
    return { slotMhz, mhzPilots };
  }

  /** Visible channel rows for the RSSI inspector in Pilot-channels mode vs All-Raceband survey mode. */
  private visibleBarSpecs(): Array<{ idx: number; mhz: number; pilot: string }> {
    const { slotMhz, mhzPilots } = this.computeCourseChannelTable();
    if (this.surveyAllRaceband) {
      return RACEBAND.map((mhz, idx) => ({
        idx,
        mhz,
        pilot: (mhzPilots.get(mhz) ?? []).join(", "),
      }));
    }
    const out: Array<{ idx: number; mhz: number; pilot: string }> = [];
    const seenMhz = new Set<number>();
    for (let ch = 0; ch < 8; ch++) {
      const mhz = slotMhz[ch];
      if (mhz < 5180 || seenMhz.has(mhz)) continue;
      seenMhz.add(mhz);
      out.push({
        idx: ch,
        mhz,
        pilot: (mhzPilots.get(mhz) ?? []).join(", "),
      });
    }
    return out;
  }

  private toggleSignalCh(idx: number): void {
    if (idx < 0 || idx >= 8) return;
    this.signalEnabledCh[idx] = !this.signalEnabledCh[idx];
    this.savePrefs();
    this.renderAll();
  }

  private onDblClick(e: Event): void {
    const btn = (e.target as HTMLElement | null)?.closest<HTMLElement>('[data-action="net-signal-ch"]');
    if (!btn) return;
    const idx = Number(btn.dataset.ch);
    if (idx < 0 || idx >= 8) return;
    const visible = this.visibleBarSpecs().map((b) => b.idx);
    const enabledVisible = visible.filter((i) => this.signalEnabledCh[i]);
    const isSolo = this.signalEnabledCh[idx] && enabledVisible.length === 1;
    this.signalEnabledCh = this.signalEnabledCh.map((_, i) => (isSolo ? true : i === idx));
    this.savePrefs();
    this.renderAll();
  }

  private stopSurveyLeaseTimer(): void {
    if (this.surveyLeaseTimer !== null) {
      window.clearInterval(this.surveyLeaseTimer);
      this.surveyLeaseTimer = null;
    }
  }

  private activeSurveyUrl(): string {
    const mode = this.store.timingHardwareMode;
    return resolveBackendUrl(
      mode === "slaprf_ble"
        ? "/v1/slaprf/bluetooth/survey"
        : mode === "slaprf_net"
          ? "/v1/slaprf/network/survey"
          : "/v1/slaprf/usb/survey"
    );
  }

  private startSurveyLeaseTimer(): void {
    this.stopSurveyLeaseTimer();
    this.surveyLeaseTimer = window.setInterval(() => {
      if (!this.surveyAllRaceband) {
        this.stopSurveyLeaseTimer();
        return;
      }
      if (!this.isViewActive || this.el.hidden || document.hidden || this.isLiveRaceHeatActive()) {
        this.releaseSurveyOnLeave();
        this.renderAll();
        return;
      }
      if (capabilitiesSnapshot().portable && !this.store.simulatorRunning) {
        void fetch(this.activeSurveyUrl(), {
          method: "PUT",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify({ on: true, renew: true }),
        })
          .then(async (r) => {
            if (!r.ok) {
              this.surveyAllRaceband = false;
              this.stopSurveyLeaseTimer();
              this.renderAll();
              return;
            }
            const data = (await r.json().catch(() => ({}))) as { active?: boolean };
            if (data.active === false) {
              this.surveyAllRaceband = false;
              this.stopSurveyLeaseTimer();
              this.renderAll();
            }
          })
          .catch(() => undefined);
      }
    }, 5000);
  }

  private async syncInitialSurveyState(): Promise<void> {
    if (!capabilitiesSnapshot().portable || this.store.simulatorRunning || !isSlapRFMode(this.store.timingHardwareMode)) {
      return;
    }
    try {
      const resp = await fetch(this.activeSurveyUrl());
      if (!resp.ok) return;
      const data = (await resp.json()) as { active?: boolean };
      this.surveyAllRaceband = Boolean(data.active);
      if (this.surveyAllRaceband) {
        this.startSurveyLeaseTimer();
      } else if (usbPool.hubConsole()?.lastStatus?.freqsTemporary && !this.didResetTempHubChannels) {
        this.didResetTempHubChannels = true;
        void usbPool.hubConsole()?.send("CHANNELS RESET").catch(() => undefined);
      }
      this.renderAll();
    } catch {
      // ignore
    }
  }

  private async setSurveyMode(want: boolean): Promise<void> {
    this.surveyError = null;
    if (want && this.isLiveRaceHeatActive()) {
      this.surveyError = "Cannot measure all Raceband while a race heat is running.";
      this.renderAll();
      return;
    }
    this.surveyAllRaceband = want;
    if (want) {
      this.startSurveyLeaseTimer();
    } else {
      this.stopSurveyLeaseTimer();
    }
    if (capabilitiesSnapshot().portable && !this.store.simulatorRunning) {
      try {
        const resp = await fetch(this.activeSurveyUrl(), {
          method: "PUT",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify({ on: want }),
        });
        if (!resp.ok) {
          const body = (await resp.json().catch(() => ({}))) as { error?: string };
          this.surveyAllRaceband = false;
          this.stopSurveyLeaseTimer();
          this.surveyError = body.error || "Could not switch channel survey mode.";
        }
      } catch {
        this.surveyAllRaceband = false;
        this.stopSurveyLeaseTimer();
        this.surveyError = "Could not reach SlapRF Server.";
      }
    } else {
      const hub = usbPool.hubConsole() ?? sharedTimerConsole;
      if (hub.connected) {
        const freqs = want ? RACEBAND : this.computeCourseChannelTable().slotMhz;
        void hub.send(`CHANNELS RESET\nRF 1\nNETCHANNELS ${freqs.join(",")}`).catch(() => undefined);
      }
    }
    this.renderAll();
  }

  private releaseSurveyOnLeave(): void {
    this.stopSurveyLeaseTimer();
    if (!this.surveyAllRaceband) return;
    this.surveyAllRaceband = false;
    if (capabilitiesSnapshot().portable && !this.store.simulatorRunning) {
      void fetch(this.activeSurveyUrl(), {
        method: "PUT",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ on: false }),
        keepalive: true,
      }).catch(() => undefined);
    } else {
      const hub = usbPool.hubConsole() ?? sharedTimerConsole;
      if (hub.connected) {
        const freqs = this.computeCourseChannelTable().slotMhz;
        void hub.send(`CHANNELS RESET\nRF 1\nNETCHANNELS ${freqs.join(",")}`).catch(() => undefined);
      }
    }
  }

  private activeStatus(): TimerStatus | null {
    const primary = usbPool.mainConsole;
    if (primary.connected && primary.lastStatus) {
      return primary.lastStatus;
    }
    return null;
  }

  private scheduleLiveRefresh(): void {
    if (this.rafId !== 0) return;
    this.rafId = window.requestAnimationFrame(() => {
      this.rafId = 0;
      this.renderAll();
    });
  }

  /**
   * In Simulator mode (`store.simState.running`), maps pilot-slot-indexed RSSI from the 50 Hz
   * WASM simulator onto the 8 monitored channel frequencies (`freqs`, e.g. R1..R8).
   * Returns `undefined` in real-hardware mode so real timers use genuine hardware `dbm` frames.
   */
  private mapSimPilotRssiToFreqs(
    timerId: number | undefined,
    fallbackRssi: number[] | undefined,
    baseFloorDbm: number | undefined,
    freqs: number[]
  ): number[] | undefined {
    if (!this.store.simulatorRunning) return undefined;
    const liveWasm = timerId !== undefined ? window.slaprfWasm?.getSimTimerRssi?.(timerId) : null;
    const assignedNode =
      timerId !== undefined
        ? this.store.nodes.find((n) => (n.assignedTimerId ?? n.gateId) === timerId)
        : undefined;
    const assignedHist = assignedNode ? this.store.historyFor(assignedNode.gateId) : [];
    const liveNodeRssi =
      assignedHist.length > 0
        ? assignedHist[assignedHist.length - 1].rssi
        : assignedNode && Array.isArray(assignedNode.lastRssi) && assignedNode.lastRssi.some((v) => v < 0)
          ? assignedNode.lastRssi
          : undefined;
    const simTimer =
      timerId !== undefined
        ? this.store.simState?.timers?.find((t) => t.timerId === timerId)
        : undefined;
    const baseFloor = Math.round(baseFloorDbm || -92);
    // Prefer 50 Hz WebSocket node telemetry over 0.5 Hz (/v1/status) simState.timers snapshots!
    let rawRssi: number[] | undefined =
      Array.isArray(liveWasm) && liveWasm.some((v) => v < 0)
        ? liveWasm
        : Array.isArray(liveNodeRssi) && liveNodeRssi.some((v) => v < 0)
          ? liveNodeRssi
          : assignedNode && Array.isArray(fallbackRssi) && fallbackRssi.some((v) => v < 0)
            ? fallbackRssi
            : undefined;
    if (!rawRssi && this.store.nodes.length > 0) {
      // Off-track collector Hub sits near the Start/Finish table: derive live 50 Hz RSSI from Start gate
      const startNode = this.store.nodes[0];
      const hist = this.store.historyFor(startNode.gateId);
      const srcRssi =
        hist.length > 0
          ? hist[hist.length - 1].rssi
          : Array.isArray(startNode.lastRssi) && startNode.lastRssi.some((v) => v < 0)
            ? startNode.lastRssi
            : undefined;
      if (srcRssi) {
        rawRssi = srcRssi.map((v) => Math.max(baseFloor, v - 3.5 + (Math.random() - 0.5) * 1.0));
      }
    }
    if (!rawRssi) {
      rawRssi =
        Array.isArray(simTimer?.lastRssi) && simTimer!.lastRssi.some((v) => v < 0)
          ? simTimer!.lastRssi
          : Array.isArray(fallbackRssi) && fallbackRssi.some((v) => v < 0)
            ? fallbackRssi
            : undefined;
    }

    const pilots = this.store.pilots ?? [];
    const roundHalf = (x: number) => Math.round(x * 2) / 2;
    const out: number[] = [];
    for (let i = 0; i < 8; i++) {
      if (!this.signalEnabledCh[i]) {
        out.push(-128);
        continue;
      }
      const wantFreq = freqs[i] ?? 0;
      if (wantFreq < 5180) {
        out.push(-128);
        continue;
      }
      const floorVal = baseFloor - (i % 2) * 0.5;
      const matchIdx = pilots.findIndex(
        (p) => p.enabled && p.frequencyMhz > 0 && Math.abs(p.frequencyMhz - wantFreq) <= 8
      );
      let val: number;
      if (rawRssi && matchIdx >= 0 && matchIdx < rawRssi.length && rawRssi[matchIdx] < 0) {
        const detLoss = Math.abs(pilots[matchIdx].frequencyMhz - wantFreq) * 1.4;
        const jitter = (Math.random() - 0.5) * 0.6;
        val = roundHalf(Math.max(floorVal - 2, rawRssi[matchIdx] - detLoss + jitter));
      } else {
        val = roundHalf(floorVal + (Math.random() - 0.5) * 1.6);
      }
      out.push(Math.max(-120, Math.min(-15, val)));
    }
    return out;
  }

  /** True/false = identify state of `fp` as reported by the USB-connected board; null = not reachable. */
  private identifyActual(fp: string): boolean | null {
    const direct = usbPool.findByFingerprint(fp);
    if (direct && direct.lastStatus && !direct.lastStatus.emergencyMode) {
      return Boolean(direct.lastStatus.identify);
    }
    const hub = usbPool.hubConsole();
    if (hub && hub.lastStatus && !hub.lastStatus.emergencyMode) {
      if ((hub.lastStatus.fp || "").toUpperCase() === fp) return Boolean(hub.lastStatus.identify);
      return (hub.lastStatus.identifyFp || "").toUpperCase() === fp;
    }
    return null;
  }

  private async toggleIdentify(fp: string, on: boolean): Promise<void> {
    const FP = fp.toUpperCase();
    if (!FP) return;
    this.identifyPending.set(FP, { on, atMs: Date.now() });
    this.renderAll();
    try {
      const target = usbPool.findByFingerprint(FP) ?? usbPool.hubConsole() ?? usbPool.primaryConsole();
      await target.setIdentify(FP, on);
    } catch {
      this.identifyPending.delete(FP); // Old firmware ("unknown command") or disconnected
      this.renderAll();
    }
  }

  /**
   * Identify toggle for timer `fp`. Shown only when the USB-connected board can reach it (the board
   * itself, or a Spoke of the connected Hub). Turning on needs a live link; turning off always works.
   */
  private renderIdentifyButton(fp: string, linked: boolean, label: string): string {
    const FP = (fp || "").toUpperCase();
    if (!/^[0-9A-F]{8}$/.test(FP) || FP.startsWith("53504B")) return "";
    const actual = this.identifyActual(FP);
    if (actual === null) return "";
    let on = actual;
    const pending = this.identifyPending.get(FP);
    if (pending) {
      if (pending.on === actual || Date.now() - pending.atMs > 4000) {
        this.identifyPending.delete(FP);
      } else {
        on = pending.on;
      }
    }
    const enabled = on || linked;
    const title = on
      ? `${label}'s LED is strobing (3 quick flashes, pause). Click to stop.`
      : linked
        ? `Strobe ${label}'s LED (3 quick flashes, pause) until you switch it off, to find which board it is`
        : `${label} isn't linked right now`;
    return `
      <button type="button" class="btn btn-sm ${on ? "btn-armed" : "btn-unarmed"}" style="min-width:106px;justify-content:center" data-action="toggle-identify" data-fp="${FP}" data-on="${on ? 1 : 0}" aria-pressed="${on}" ${enabled ? "" : "disabled"} title="${esc(title)}">
        ${icons.target(14)}<span>${on ? "Identifying" : "Identify"}</span>
      </button>`;
  }

  private selectTopologySlot(slotNum: number): void {
    if (slotNum >= 1 && slotNum <= 7) {
      this.selectedSlot = slotNum;
      this.userPickedSlot = true;
      this.renderAll();
      this.savePrefs();
    }
  }

  private async onClick(e: Event): Promise<void> {
    const t = (e.target as HTMLElement).closest<HTMLElement>("[data-action]");
    if (!t) return;
    switch (t.dataset.action) {
      case "select-topology-slot":
        this.selectTopologySlot(Number(t.dataset.slotNum));
        break;
      case "net-signal-ch":
        this.toggleSignalCh(Number(t.dataset.ch));
        break;
      case "set-channel-scope": {
        const wantSurvey = t.dataset.scope === "raceband";
        if (wantSurvey !== this.surveyAllRaceband) {
          await this.setSurveyMode(wantSurvey);
        }
        break;
      }
      case "select-usb-slot": {
        const s = usbPool.mainConsole.lastStatus;
        if (s?.role === 1) {
          this.selectTopologySlot(1);
        } else if (s?.role === 2 && s.slot >= 2 && s.slot <= 7) {
          this.selectTopologySlot(s.slot);
        } else {
          this.renderAll();
        }
        break;
      }
      case "open-usb-slot-actions":
      case "disconnect-usb-slot": {
        this.connError = null;
        await usbPool.mainConsole.disconnectCleanly();
        this.renderAll();
        break;
      }
      case "forget-ble-device": {
        this.connError = null;
        await usbPool.mainConsole.forgetBluetoothDevice();
        this.renderAll();
        break;
      }
      case "cancel-connect": {
        this.connError = null;
        await usbPool.mainConsole.cancelConnect();
        this.renderAll();
        break;
      }
      case "network-disconnect-active": {
        await this.disconnectActiveHardware();
        break;
      }
      case "connect-add": {
        this.connError = null;
        try {
          const isWirelessOrNet =
            this.store.timingHardwareMode === "slaprf_ble" ||
            this.store.timingHardwareMode === "slaprf_net";
          const c = await usbPool.connectMain(isWirelessOrNet ? false : this.showAllPorts);
          const s = c.status;
          if (s?.role === 1) {
            this.selectTopologySlot(1);
          } else if (s?.role === 2 && s.slot >= 2 && s.slot <= 7) {
            this.selectTopologySlot(s.slot);
          }
        } catch (err) {
          const msg = err instanceof Error ? err.message : String(err);
          if (!/No port selected|aborted|cancelled|cancel/i.test(msg)) {
            this.connError = msg;
          }
        }
        this.renderAll();
        break;
      }
      case "slaprf-net-connect": {
        this.connError = null;
        try {
          const s = await usbPool.connectNetworkEndpoint(this.slaprfNetHost, this.slaprfNetPort || 5480);
          if (s?.role === 1) {
            this.selectTopologySlot(1);
          } else if (s?.role === 2 && s.slot >= 2 && s.slot <= 7) {
            this.selectTopologySlot(s.slot);
          }
        } catch (err) {
          const msg = err instanceof Error ? err.message : String(err);
          if (!/No port selected|aborted|cancelled|cancel/i.test(msg)) {
            this.connError = msg;
          }
        }
        this.renderAll();
        break;
      }
      case "slaprf-net-scan": {
        this.connError = null;
        bindSimSerialStore(this.store);
        try {
          const chosen = await pickDiscoveredNetworkDevice<SlapRFNetworkDiscoveredDevice>({
            title: "Select a SlapRF PoE Bridge",
            listAriaLabel: "Discovered SlapRF PoE Bridges",
            scanningText: `Scanning LAN for SlapRF PoE Bridges on UDP :${this.slaprfNetPort || 5480}…`,
            emptyText: `No SlapRF PoE Bridges discovered on UDP :${this.slaprfNetPort || 5480}`,
            loadChoices: async () => {
              const res = await this.api.discoverSlapRFNetwork();
              return (res.devices ?? [])
                .filter((d) => !d.connected)
                .map((d, idx) => {
                  const ep = `${d.host}:${d.port || 5480}`;
                  const boardName = d.board || "ESP32-P4 PoE Bridge";
                  const attached =
                    d.usbConnected === false
                      ? " · USB-A empty"
                      : d.label
                        ? ` · ${d.label}${d.fingerprint ? ` (${d.fingerprint})` : ""}`
                        : d.usbProduct
                          ? ` · ${d.usbProduct}`
                          : d.usbVid && d.usbPid
                            ? ` · USB ${d.usbVid}:${d.usbPid}`
                            : "";
                  const busySuffix = d.tcpConnected
                    ? ` · In use${d.tcpPeer ? ` by ${d.tcpPeer}` : ""}`
                    : "";
                  return {
                    id: `slaprf-net-${ep}-${idx}`,
                    label: `${ep} · ${boardName}${attached}${busySuffix}`,
                    value: d,
                    simTimerId: d.timerId,
                  };
                });
            },
          });
          if (chosen.tcpConnected) {
            const ep = `${chosen.host}:${chosen.port || 5480}`;
            throw new Error(
              `PoE Bridge ${ep} is already in use${chosen.tcpPeer ? ` by ${chosen.tcpPeer}` : ""}. Disconnect the active client first.`
            );
          }
          this.slaprfNetHost = chosen.host;
          this.slaprfNetPort = chosen.port || 5480;
          this.savePrefs();
          this.lastSlaprfNetFieldsSig = "";
          this.renderAll();
          if (usbPool.mainConsole.connected) {
            await usbPool.mainConsole.disconnectCleanly();
          }
          const s = await usbPool.connectNetworkEndpoint(this.slaprfNetHost, this.slaprfNetPort);
          if (s?.role === 1) {
            this.selectTopologySlot(1);
          } else if (s?.role === 2 && s.slot >= 2 && s.slot <= 7) {
            this.selectTopologySlot(s.slot);
          }
        } catch (err) {
          const msg = err instanceof Error ? err.message : String(err);
          if (!/No device selected|No port selected|aborted|cancelled|cancel/i.test(msg)) {
            this.connError = msg;
          }
        } finally {
          this.lastSlaprfNetFieldsSig = "";
          this.renderAll();
        }
        break;
      }
      case "laprf-connect-eth": {
        if (this.laprfBusy) break;
        this.laprfBusy = true;
        this.laprfError = null;
        this.lastLaprfConnSig = "";
        this.renderAll();
        try {
          await sharedLapRFLink.connectEthernet(
            this.store,
            this.api,
            this.laprfHost,
            this.laprfPort
          );
        } catch (err) {
          this.laprfError = err instanceof Error ? err.message : String(err);
        } finally {
          this.laprfBusy = false;
          this.lastLaprfConnSig = "";
          this.lastLaprfTimersStructSig = "";
          this.renderAll();
        }
        break;
      }
      case "laprf-scan-lan": {
        if (this.laprfBusy) break;
        this.laprfError = null;
        bindSimSerialStore(this.store);
        try {
          const chosen = await pickDiscoveredNetworkDevice<LapRFDiscoveredDevice>({
            title: "Select a LapRF 8-Way timer",
            listAriaLabel: "Discovered LapRF 8-Way timers",
            scanningText: `Scanning LAN for LapRF 8-Way timers on TCP :${this.laprfPort || 5403}…`,
            emptyText: `No powered-on LapRF 8-Way timers found on TCP :${this.laprfPort || 5403}`,
            loadChoices: async () => {
              const res = await sharedLapRFLink.discover(this.store, this.api);
              this.laprfScannedSubnet = res.subnet;
              this.laprfDiscovered = res.devices;
              const connectedEndpoints = new Set(
                sharedLapRFLink
                  .snapshots(this.store)
                  .filter((s) => s.connected)
                  .map((s) => s.endpoint)
              );
              return res.devices
                .filter((d) => !d.connected && !connectedEndpoints.has(`${d.host}:${d.port || 5403}`))
                .map((d, idx) => {
                  const ep = `${d.host}:${d.port || 5403}`;
                  const lbl = d.label?.trim() || `L${idx + 1}`;
                  const vStr = d.voltageMv && d.voltageMv > 0 ? ` (${(d.voltageMv / 1000).toFixed(1)} V)` : "";
                  return {
                    id: `laprf-${ep}`,
                    label: `${ep} · Immersive RC LapRF 8-Way · ${lbl}${vStr}`,
                    value: d,
                    simTimerId: d.timerId,
                  };
                });
            },
          });
          this.laprfHost = chosen.host;
          this.laprfPort = chosen.port || 5403;
          this.laprfBusy = true;
          this.lastLaprfConnSig = "";
          this.renderAll();
          await sharedLapRFLink.connectEthernet(
            this.store,
            this.api,
            this.laprfHost,
            this.laprfPort,
            chosen.label || ""
          );
        } catch (err) {
          const msg = err instanceof Error ? err.message : String(err);
          if (!/No device selected|No port selected|aborted|cancelled|cancel/i.test(msg)) {
            this.laprfError = msg;
          }
        } finally {
          this.laprfBusy = false;
          this.lastLaprfConnSig = "";
          this.lastLaprfTimersStructSig = "";
          this.renderAll();
        }
        break;
      }
      case "laprf-connect-usb": {
        if (this.laprfBusy) break;
        this.laprfBusy = true;
        this.laprfError = null;
        this.lastLaprfConnSig = "";
        this.renderAll();
        try {
          await sharedLapRFLink.connectUsb(this.store, this.api);
        } catch (err) {
          const msg = err instanceof Error ? err.message : String(err);
          if (!/No port selected|aborted|cancelled|cancel/i.test(msg)) {
            this.laprfError = msg;
          }
        } finally {
          this.laprfBusy = false;
          this.lastLaprfConnSig = "";
          this.lastLaprfTimersStructSig = "";
          this.renderAll();
        }
        break;
      }
      case "laprf-disconnect": {
        const timerId = Number(t.dataset.timerId);
        if (Number.isFinite(timerId)) {
          this.laprfError = null;
          await sharedLapRFLink.disconnect(this.store, this.api, timerId).catch(() => undefined);
          this.lastLaprfConnSig = "";
          this.lastLaprfTimersStructSig = "";
          this.renderAll();
        }
        break;
      }
      case "rh-toggle-pass": {
        this.rhRevealPass = !this.rhRevealPass;
        const inp = this.el.querySelector<HTMLInputElement>('input[data-field="rh-cred-pass"]');
        if (inp) {
          inp.type = this.rhRevealPass ? "text" : "password";
        }
        const label = this.rhRevealPass ? "Hide admin password" : "Reveal admin password";
        t.setAttribute("aria-label", label);
        t.title = label;
        t.innerHTML = this.rhRevealPass ? icons.eyeOff(15) : icons.eye(15);
        this.lastRhConnSig = "";
        this.lastRhTimersStructSig = "";
        break;
      }
      case "rh-open-manual-creds": {
        const host = this.rhHost.trim() || "192.168.1.101";
        const port = this.rhPort || DEFAULT_RH_PORT;
        await this.tryConnectRotorHazard({
          host,
          port,
          label: `${host}:${port}`,
        });
        break;
      }
      case "rh-open-device-creds": {
        const host = t.dataset.host || "192.168.1.101";
        const port = Number(t.dataset.port) || DEFAULT_RH_PORT;
        const label = t.dataset.label || `${host}:${port}`;
        const timerId = Number(t.dataset.timerId) || undefined;
        const scope = t.dataset.credScope === "card" ? "card" : "discovered";
        this.openRhCredPrompt({
          scope,
          key: `${scope}:${timerId ?? ""}:${host}:${port}`,
          host,
          port,
          label,
          timerId,
        });
        break;
      }
      case "rh-cred-backdrop": {
        if (e.target !== t) break;
        this.rhCredPrompt = null;
        this.rhError = null;
        this.lastRhConnSig = "";
        this.lastRhTimersStructSig = "";
        this.renderAll();
        break;
      }
      case "rh-cred-cancel": {
        this.rhCredPrompt = null;
        this.rhError = null;
        this.lastRhConnSig = "";
        this.lastRhTimersStructSig = "";
        this.renderAll();
        break;
      }
      case "rh-cred-submit": {
        await this.submitRhCredPrompt();
        break;
      }
      case "rh-scan-lan": {
        if (this.rhBusy) break;
        this.rhError = null;
        bindSimSerialStore(this.store);
        try {
          const chosen = await pickDiscoveredNetworkDevice<RHDiscoveredDevice>({
            title: "Select a RotorHazard timer",
            listAriaLabel: "Discovered RotorHazard timers",
            scanningText: `Scanning LAN for RotorHazard servers on port ${this.rhPort || DEFAULT_RH_PORT}…`,
            emptyText: `No powered-on RotorHazard servers found on port ${this.rhPort || DEFAULT_RH_PORT}`,
            loadChoices: async () => {
              const res = await sharedRHLink.scanLan(this.store, this.api, this.rhPort);
              this.rhScannedSubnet = res.subnet;
              this.rhDiscovered = res.devices;
              const connectedEndpoints = new Set(
                sharedRHLink
                  .snapshots(this.store)
                  .filter((s) => s.connected)
                  .map((s) => s.endpoint)
              );
              return res.devices
                .filter((d) => !d.connected && !connectedEndpoints.has(`${d.host}:${d.port || DEFAULT_RH_PORT}`))
                .map((d, idx) => {
                  const ep = `${d.host}:${d.port || DEFAULT_RH_PORT}`;
                  const rawLbl = d.label?.trim() || "";
                  const dLabel = rawLbl
                    ? /^rh(\d+)$/i.test(rawLbl)
                      ? `R${rawLbl.slice(2)}`
                      : rawLbl
                    : `R${idx + 1}`;
                  const nodesMeta = d.nodeCount ? `${d.nodeCount} nodes` : "8 nodes";
                  const verMeta = d.serverVersion ? ` · v${d.serverVersion}` : "";
                  return {
                    id: `rh-${ep}`,
                    label: `${ep} · RotorHazard (${nodesMeta}${verMeta}) · ${dLabel}`,
                    value: { ...d, label: dLabel },
                    simTimerId: d.timerId,
                  };
                });
            },
          });
          this.rhHost = chosen.host;
          this.rhPort = chosen.port || DEFAULT_RH_PORT;
          this.lastRhConnSig = "";
          this.renderAll();
          await this.tryConnectRotorHazard({
            host: this.rhHost,
            port: this.rhPort,
            label: chosen.label || `${this.rhHost}:${this.rhPort}`,
            timerId: chosen.timerId,
          });
        } catch (err) {
          const msg = err instanceof Error ? err.message : String(err);
          if (!/No device selected|No port selected|aborted|cancelled|cancel/i.test(msg)) {
            this.rhError = msg;
          }
        } finally {
          this.lastRhConnSig = "";
          this.lastRhTimersStructSig = "";
          this.renderAll();
        }
        break;
      }
      case "rh-usb-refresh": {
        await this.refreshRhUsbPorts();
        break;
      }
      case "rh-usb-connect": {
        if (this.rhBusy) break;
        this.rhBusy = true;
        this.rhError = null;
        this.lastRhUsbConnSig = "";
        this.lastRhUsbTimersStructSig = "";
        this.renderAll();
        try {
          await sharedRHLink.connectUsb(this.store, this.api);
        } catch (err) {
          const msg = err instanceof Error ? err.message : String(err);
          if (!/No port selected|aborted|cancelled|cancel/i.test(msg)) {
            this.rhError = msg;
          }
        } finally {
          this.rhBusy = false;
          this.lastRhUsbConnSig = "";
          this.lastRhUsbTimersStructSig = "";
          this.renderAll();
        }
        break;
      }
      case "rh-disconnect": {
        const timerId = Number(t.dataset.timerId);
        if (Number.isFinite(timerId)) {
          this.rhError = null;
          await sharedRHLink.disconnectDevice(this.store, this.api, timerId).catch(() => undefined);
          this.lastRhConnSig = "";
          this.lastRhTimersStructSig = "";
          this.lastRhUsbConnSig = "";
          this.lastRhUsbTimersStructSig = "";
          this.renderAll();
        }
        break;
      }
      case "fpvgate-connect-http": {
        if (this.fpvgateBusy) break;
        this.fpvgateBusy = true;
        this.fpvgateError = null;
        this.lastFpvgateConnSig = "";
        this.lastFpvgateTimersStructSig = "";
        this.renderAll();
        try {
          await sharedFPVGateLink.connectDevice(this.store, this.api, {
            host: this.fpvgateHost,
            port: this.fpvgatePort,
          });
        } catch (err) {
          this.fpvgateError = err instanceof Error ? err.message : String(err);
        } finally {
          this.fpvgateBusy = false;
          this.lastFpvgateConnSig = "";
          this.lastFpvgateTimersStructSig = "";
          this.renderAll();
        }
        break;
      }
      case "fpvgate-scan-lan": {
        bindSimSerialStore(this.store);
        try {
          const chosen = await pickDiscoveredNetworkDevice<FPVGateDiscoveredDevice>({
            title: "Select an FPVGate timer",
            listAriaLabel: "Discovered FPVGate timers",
            scanningText: `Scanning FPVGate Wi-Fi AP (192.168.4.1) and LAN for timers on port ${this.fpvgatePort || DEFAULT_FPVGATE_PORT}…`,
            emptyText: `No powered-on FPVGate S3 timers found on port ${this.fpvgatePort || DEFAULT_FPVGATE_PORT}`,
            loadChoices: async () => {
              const res = await sharedFPVGateLink.scanLan(this.store, this.api, this.fpvgatePort);
              this.fpvgateDiscovered = res.devices;
              const connectedEndpoints = new Set(
                sharedFPVGateLink
                  .snapshots(this.store)
                  .filter((s) => s.connected)
                  .map((s) => s.endpoint)
              );
              return res.devices
                .filter((d) => !d.connected && !connectedEndpoints.has(`${d.host}:${d.port || DEFAULT_FPVGATE_PORT}`))
                .map((d, idx) => {
                  const ep = `${d.host}:${d.port || DEFAULT_FPVGATE_PORT}`;
                  const dLabel = d.label?.trim() || `F${idx + 1}`;
                  const boardMeta = d.board || "FPVGate S3";
                  const nodesMeta = d.nodeCount ? `${d.nodeCount} nodes` : "8 nodes";
                  const verMeta = d.firmwareVersion ? ` · v${d.firmwareVersion}` : "";
                  return {
                    id: `fpvgate-${ep}`,
                    label: `${ep} · ${boardMeta} (${nodesMeta}${verMeta}) · ${dLabel}`,
                    value: { ...d, label: dLabel },
                    simTimerId: d.timerId,
                  };
                });
            },
          });
          this.fpvgateHost = chosen.host;
          this.fpvgatePort = chosen.port || DEFAULT_FPVGATE_PORT;
          this.fpvgateBusy = true;
          this.fpvgateError = null;
          this.lastFpvgateConnSig = "";
          this.renderAll();
          await sharedFPVGateLink.connectDevice(this.store, this.api, {
            host: this.fpvgateHost,
            port: this.fpvgatePort,
            preferredLabel: chosen.label,
            preferredTimerId: chosen.timerId,
          });
        } catch (err) {
          const msg = err instanceof Error ? err.message : String(err);
          if (!/No device selected|No port selected|aborted|cancelled|cancel/i.test(msg)) {
            this.fpvgateError = msg;
          }
        } finally {
          this.fpvgateBusy = false;
          this.lastFpvgateConnSig = "";
          this.lastFpvgateTimersStructSig = "";
          this.renderAll();
        }
        break;
      }
      case "fpvgate-usbnet-connect": {
        if (this.fpvgateBusy) break;
        this.fpvgateBusy = true;
        this.fpvgateError = null;
        this.lastFpvgateTimersStructSig = "";
        this.renderAll();
        try {
          await sharedFPVGateLink.connectUsbNetworking(this.store, this.api);
        } catch (err) {
          this.fpvgateError = err instanceof Error ? err.message : String(err);
        } finally {
          this.fpvgateBusy = false;
          this.lastFpvgateTimersStructSig = "";
          this.renderAll();
        }
        break;
      }
      case "fpvgate-usb-connect": {
        if (this.fpvgateBusy) break;
        this.fpvgateBusy = true;
        this.fpvgateError = null;
        this.lastFpvgateUsbTimersStructSig = "";
        this.renderAll();
        try {
          await sharedFPVGateLink.connectUsb(this.store, this.api);
        } catch (err) {
          const msg = err instanceof Error ? err.message : String(err);
          if (!/No port selected|aborted|cancelled|cancel/i.test(msg)) {
            this.fpvgateError = msg;
          }
        } finally {
          this.fpvgateBusy = false;
          this.lastFpvgateUsbTimersStructSig = "";
          this.renderAll();
        }
        break;
      }
      case "fpvgate-disconnect": {
        const timerId = Number(t.dataset.timerId);
        if (Number.isFinite(timerId)) {
          this.fpvgateError = null;
          await sharedFPVGateLink.disconnectDevice(this.store, this.api, timerId).catch(() => undefined);
          this.lastFpvgateConnSig = "";
          this.lastFpvgateTimersStructSig = "";
          this.lastFpvgateUsbTimersStructSig = "";
          this.renderAll();
        }
        break;
      }
      case "fpvgate-toggle-mirror": {
        const timerId = Number(t.dataset.timerId);
        const want = t.dataset.mirror !== "1";
        if (Number.isFinite(timerId)) {
          await sharedFPVGateLink.setMirrorRace(this.store, this.api, timerId, want).catch((err) => {
            this.fpvgateError = err instanceof Error ? err.message : String(err);
          });
          this.lastFpvgateTimersStructSig = "";
          this.renderAll();
        }
        break;
      }
      case "fpvgate-test-pass": {
        const timerId = Number(t.dataset.timerId);
        if (Number.isFinite(timerId)) {
          await sharedFPVGateLink.triggerTestPass(this.store, this.api, timerId, 0).catch((err) => {
            this.fpvgateError = err instanceof Error ? err.message : String(err);
          });
          this.renderAll();
        }
        break;
      }
      case "fpvgate-identify": {
        const timerId = Number(t.dataset.timerId);
        const wantOn = t.dataset.identifying !== "1";
        if (Number.isFinite(timerId)) {
          await sharedFPVGateLink.identifyDevice(this.store, this.api, timerId, wantOn).catch((err) => {
            this.fpvgateError = err instanceof Error ? err.message : String(err);
          });
          this.lastFpvgateTimersStructSig = "";
          this.renderAll();
        }
        break;
      }
    }
  }

  private buildTopologyState(): {
    hub: TopologyHubInfo;
    spokes: Map<number, TopologySpokeInfo>;
  } {
    const s = this.activeStatus();
    const hubConsole = usbPool.hubConsole();
    const hubUsbStatus = s && s.role === 1 ? s : hubConsole?.connected ? hubConsole.lastStatus : null;
    const activeHubConsole = hubConsole ?? sharedTimerConsole;
    const freqs = this.surveyAllRaceband ? [...RACEBAND] : this.computeCourseChannelTable().slotMhz;
    const detectedTimers: DetectedTimer[] = this.store.detectedTimers;
    const ch = hubUsbStatus?.channel || s?.channel || 1;
    const nowMs = performance.now();

    const hubGate = this.store.nodes.find((g) => (g.assignedTimerId ?? g.gateId) === 1);
    const hubServerTimer = detectedTimers.find((t) => t.isHub || t.timerId === 1);
    const hubEngineFrames = Math.max(hubServerTimer?.framesRxCount ?? 0, hubGate?.framesRxCount ?? 0);

    const isBleLink =
      this.store.timingHardwareMode === "slaprf_ble" || activeHubConsole.transportLabel === "Bluetooth";
    let hub: TopologyHubInfo;
    if (hubUsbStatus && hubUsbStatus.role === 1) {
      const rfActive = !hubUsbStatus.emergencyMode && hubUsbStatus.rf?.enabled !== false && !hubUsbStatus.scanLive;
      const hubSlotLive = activeHubConsole.hubSlotLive.get(1);
      const simDbm = rfActive
        ? this.mapSimPilotRssiToFreqs(
            hubServerTimer?.timerId ?? 1,
            hubGate?.lastRssi ?? hubServerTimer?.lastRssi,
            hubGate?.noiseFloorDbm ?? hubServerTimer?.noiseFloorDbm ?? hubUsbStatus.rf?.floorDb,
            freqs
          )
        : [-128, -128, -128, -128, -128, -128, -128, -128];
      const liveDbm =
        s && s.role === 1 && this.freshLive()?.dbm?.length === 8
          ? this.freshLive()!.dbm
          : simDbm?.length === 8
            ? simDbm
            : hubSlotLive?.dbm?.length === 8
              ? hubSlotLive.dbm
              : activeHubConsole.hubLastDbm?.length === 8
                ? activeHubConsole.hubLastDbm
                : hubUsbStatus.dbm?.length === 8
                  ? hubUsbStatus.dbm
                  : undefined;
      const hubFrames = Math.max(
        activeHubConsole.hubOwnFrames,
        hubGate?.framesRxCount ?? 0,
        hubServerTimer?.framesRxCount ?? 0
      );
      hub = {
        populated: true,
        online: !hubUsbStatus.emergencyMode,
        label: hubUsbStatus.label || hubServerTimer?.timerLabel || "H1",
        fp: hubUsbStatus.fp || "-",
        fw: hubUsbStatus.fw || "-",
        mac: hubUsbStatus.chip?.mac || "-",
        ch,
        viaUsb: true,
        emergencyMode: Boolean(hubUsbStatus.emergencyMode),
        serverFrames: hubFrames,
        engineFrames: hubEngineFrames,
        dbm: liveDbm,
        statusNote: hubUsbStatus.emergencyMode
          ? "Emergency mode"
          : isBleLink
            ? "Bluetooth · Active"
            : `${activeHubConsole.transportLabel} · Beacon master`,
      };
    } else if (
      activeHubConsole.connected &&
      (activeHubConsole.lastConfig?.role === "hub" || activeHubConsole.transportLabel === "Bluetooth")
    ) {
      // Connected Hub whose first JSON STATUS line is still arriving (e.g. Bluetooth Hub right after
      // connect or while streaming binary 5.8 GHz windows): populate immediately from config / BLE port.
      const cfg = activeHubConsole.lastConfig;
      const rawPortName =
        activeHubConsole.rawPort && "portName" in activeHubConsole.rawPort
          ? String((activeHubConsole.rawPort as { portName?: string }).portName || "")
          : "";
      const bleFp = /^ble:[0-9a-f]{8}$/i.test(rawPortName) ? rawPortName.slice(4).toUpperCase() : "";
      const fp = cfg?.fingerprint || bleFp || hubServerTimer?.fingerprint || "-";
      const knownHub =
        fp !== "-"
          ? getKnownHardwareTimers().find((t) => t.role === "hub" && t.fp.toUpperCase() === fp.toUpperCase())
          : undefined;
      const hubSlotLive = activeHubConsole.hubSlotLive.get(1);
      const liveDbm =
        hubSlotLive?.dbm?.length === 8
          ? hubSlotLive.dbm
          : activeHubConsole.hubLastDbm?.length === 8
            ? activeHubConsole.hubLastDbm
            : undefined;
      const hubFrames = Math.max(
        activeHubConsole.hubOwnFrames,
        hubGate?.framesRxCount ?? 0,
        hubServerTimer?.framesRxCount ?? 0
      );
      hub = {
        populated: true,
        online: true,
        label: cfg?.timerLabel || knownHub?.label || hubServerTimer?.timerLabel || "H1",
        fp,
        fw: cfg?.firmwareVersion || knownHub?.fw || hubServerTimer?.firmwareVersion || "-",
        mac: knownHub?.mac || "-",
        ch,
        viaUsb: true,
        emergencyMode: false,
        serverFrames: hubFrames,
        engineFrames: hubEngineFrames,
        dbm: liveDbm,
        statusNote: isBleLink ? "Bluetooth · Active" : `${activeHubConsole.transportLabel} · Beacon master`,
      };
    } else if (s && s.role === 2) {
      const rawBeaconMsAgo = s.beaconMsAgo ?? s.hub?.beaconMsAgo;
      const beaconMsAgo = rawBeaconMsAgo !== undefined && rawBeaconMsAgo >= 0x80000000 ? 0 : rawBeaconMsAgo;
      const hasSlot = !s.emergencyMode && s.slot >= 2;
      const beaconFresh = beaconMsAgo !== undefined && beaconMsAgo < 2500;
      const linked = hasSlot && beaconFresh;
      const parentLabel = s.hub?.label || "";
      const parentFp = s.hub?.fp || "";
      const parentFw = s.hub?.fw || s.fw;
      const parentMac = s.hub?.mac || "—";
      const liveEngineDbm = linked
        ? this.mapSimPilotRssiToFreqs(
            hubServerTimer?.timerId ?? 1,
            hubGate?.lastRssi ?? hubServerTimer?.lastRssi,
            hubGate?.noiseFloorDbm ?? hubServerTimer?.noiseFloorDbm,
            freqs
          )
        : undefined;
      hub = {
        populated: linked,
        online: linked,
        label: linked ? parentLabel : "",
        fp: linked ? parentFp || "—" : "—",
        fw: linked ? parentFw || "—" : "—",
        mac: linked ? parentMac : "—",
        ch,
        viaUsb: false,
        emergencyMode: false,
        serverFrames: linked ? hubEngineFrames : 0,
        engineFrames: linked ? hubEngineFrames : 0,
        dbm: liveEngineDbm,
        statusNote: linked ? `Sync beacon locked` : hasSlot ? "Beacon lost" : "Not connected",
      };
    } else {
      const isConnecting =
        !activeHubConsole.connected &&
        (activeHubConsole.connecting || activeHubConsole.reconnecting || activeHubConsole.busyLabel === "Connecting");
      hub = {
        populated: false,
        online: false,
        label: "",
        fp: "—",
        fw: "—",
        mac: "—",
        ch: 1,
        viaUsb: false,
        emergencyMode: false,
        statusNote: isConnecting ? activeHubConsole.connectStatus || "Waiting for connection…" : "Not connected",
      };
    }

    const spokes = new Map<number, TopologySpokeInfo>();

    // 1. If connected to a Hub over USB, populate active Spokes detected by the Hub
    if (hubUsbStatus && hubUsbStatus.role === 1 && Array.isArray(hubUsbStatus.spokes)) {
      for (const sp of hubUsbStatus.spokes) {
        if (sp.slot >= 2 && sp.slot <= 7) {
          const rawFp = (sp.fp || "").toUpperCase();
          const isFallbackFp = !rawFp || rawFp.startsWith("53504B");
          const matchedDt = !isFallbackFp
            ? detectedTimers.find((t) => !t.isHub && (t.fingerprint || "").toUpperCase() === rawFp)
            : undefined;
          const gate = matchedDt ? this.store.nodes.find((g) => g.assignedTimerId === matchedDt.timerId) : undefined;
          const slotLive = activeHubConsole.hubSlotLive.get(sp.slot);
          const frames = Math.max(
            sp.frames ?? 0,
            slotLive?.frames ?? 0,
            gate?.framesRxCount ?? 0,
            matchedDt?.framesRxCount ?? 0
          );
          const statusMsAgo = sp.msAgo !== undefined && sp.msAgo >= 0x80000000 ? 0 : sp.msAgo;
          const msAgo =
            slotLive && slotLive.lastFrameAtMs > 0
              ? Math.max(0, Date.now() - slotLive.lastFrameAtMs)
              : statusMsAgo;
          // Ignore synthetic slot placeholders that have never transmitted and Spokes that are no longer active
          if (isFallbackFp && frames === 0) continue;
          if (msAgo !== undefined && msAgo >= 5000) continue;

          const fp = !isFallbackFp && rawFp ? rawFp : `SLOT${sp.slot}`;
          const prevRate = this.spokeRateTracker.get(sp.slot);
          let ratePktPerSec = prevRate?.ratePktPerSec ?? 25;
          if (prevRate) {
            const dtSec = (nowMs - prevRate.atMs) / 1000;
            if (frames > prevRate.frames && dtSec >= 0.75) {
              const instRate = (frames - prevRate.frames) / dtSec;
              ratePktPerSec = prevRate.ratePktPerSec > 0 ? prevRate.ratePktPerSec * 0.6 + instRate * 0.4 : instRate;
              this.spokeRateTracker.set(sp.slot, { frames, atMs: nowMs, ratePktPerSec });
            } else if (frames < prevRate.frames) {
              ratePktPerSec = frames > 0 ? 25 : 0;
              this.spokeRateTracker.set(sp.slot, { frames, atMs: nowMs, ratePktPerSec });
            } else if (frames === prevRate.frames && dtSec >= 1.8) {
              ratePktPerSec = prevRate.ratePktPerSec * 0.4;
              if (ratePktPerSec < 0.5) ratePktPerSec = 0;
              this.spokeRateTracker.set(sp.slot, { frames, atMs: nowMs, ratePktPerSec });
            }
          } else {
            this.spokeRateTracker.set(sp.slot, { frames, atMs: nowMs, ratePktPerSec: frames > 0 ? 25 : 0 });
          }
          const activelyReceiving = frames > 0 && (msAgo === undefined || msAgo < 2500);
          const cleanSpLabel = isFallbackFp ? "" : sp.label;
          const simSpokeDbm = activelyReceiving
            ? this.mapSimPilotRssiToFreqs(
                matchedDt?.timerId ?? sp.slot,
                gate?.lastRssi ?? matchedDt?.lastRssi,
                gate?.noiseFloorDbm ?? matchedDt?.noiseFloorDbm ?? slotLive?.floor,
                freqs
              )
            : undefined;
          const liveSpokeDbm =
            simSpokeDbm ??
            (activelyReceiving && slotLive?.dbm?.length === 8 ? slotLive.dbm : undefined);
          const sourceNote =
            frames === 0
              ? `Joined · 0 frames rx`
              : msAgo !== undefined && msAgo >= 2500
                ? `Stale (${(msAgo / 1000).toFixed(1)}s ago)`
                : `${ratePktPerSec.toFixed(1)} pkt/s · ${frames} frames`;
          spokes.set(sp.slot, {
            slot: sp.slot,
            populated: true,
            espNowActive: activelyReceiving,
            inHubStatus: true,
            viaUsb: false,
            label: matchedDt?.timerLabel || cleanSpLabel || "",
            fp,
            fw: sp.fw || matchedDt?.firmwareVersion || hubUsbStatus.fw,
            mac: sp.mac,
            frames,
            msAgo,
            seq: slotLive?.seq ?? sp.seq,
            dbm: liveSpokeDbm ?? sp.dbm,
            ratePktPerSec,
            serverFrames: Math.max(matchedDt?.framesRxCount ?? 0, gate?.framesRxCount ?? 0),
            serverRssi: liveSpokeDbm,
            sourceNote,
          });
        }
      }
    }

    // 2. Populate Spoke if the main USB connection is a Spoke
    const c = usbPool.mainConsole;
    const spStatus = c.connected ? c.lastStatus : null;
    if (spStatus && spStatus.role === 2) {
      const slotNum = spStatus.slot >= 2 && spStatus.slot <= 7 ? spStatus.slot : 2;
      const rawBeaconMsAgo = spStatus.beaconMsAgo ?? spStatus.hub?.beaconMsAgo;
      const beaconMsAgo = rawBeaconMsAgo !== undefined && rawBeaconMsAgo >= 0x80000000 ? 0 : rawBeaconMsAgo;
      const hasSlot = !spStatus.emergencyMode && spStatus.slot >= 2;
      const beaconFresh = beaconMsAgo !== undefined && beaconMsAgo < 2500;
      const linked = hasSlot && beaconFresh;
      const sFp = (spStatus.fp || "").toUpperCase();
      const matchedDt = sFp ? detectedTimers.find((t) => (t.fingerprint || "").toUpperCase() === sFp) : undefined;
      const gate = matchedDt ? this.store.nodes.find((g) => g.assignedTimerId === matchedDt.timerId) : undefined;
      const existingFromHub = spokes.get(slotNum);
      const isCurrentConsole = s === spStatus;
      const rfActive = !spStatus.emergencyMode && spStatus.rf?.enabled !== false && !spStatus.scanLive;
      const liveSpokeDbm = rfActive
        ? this.mapSimPilotRssiToFreqs(
            matchedDt?.timerId ?? slotNum,
            gate?.lastRssi ?? matchedDt?.lastRssi,
            gate?.noiseFloorDbm ?? matchedDt?.noiseFloorDbm ?? spStatus.rf?.floorDb,
            freqs
          )
        : [-128, -128, -128, -128, -128, -128, -128, -128];
      spokes.set(slotNum, {
        slot: slotNum,
        populated: true,
        espNowActive: linked || Boolean(existingFromHub?.espNowActive),
        inHubStatus: linked || Boolean(existingFromHub?.inHubStatus),
        viaUsb: true,
        label: spStatus.label || matchedDt?.timerLabel || existingFromHub?.label || "",
        fp: spStatus.fp || existingFromHub?.fp || "—",
        fw: spStatus.fw || existingFromHub?.fw || "—",
        mac: spStatus.chip?.mac || existingFromHub?.mac,
        frames: existingFromHub?.frames ?? gate?.framesRxCount ?? matchedDt?.framesRxCount ?? 0,
        msAgo: existingFromHub?.msAgo,
        beaconMsAgo,
        seq: existingFromHub?.seq ?? spStatus.sweeps,
        dbm:
          isCurrentConsole && this.freshLive()?.dbm?.length === 8
            ? this.freshLive()!.dbm
            : liveSpokeDbm?.length === 8
              ? liveSpokeDbm
              : spStatus.dbm?.length === 8
                ? spStatus.dbm
                : existingFromHub?.dbm,
        ratePktPerSec: existingFromHub?.ratePktPerSec ?? (linked ? 25 : 0),
        serverFrames: Math.max(matchedDt?.framesRxCount ?? 0, gate?.framesRxCount ?? 0),
        serverRssi: liveSpokeDbm,
        sourceNote: spStatus.emergencyMode
          ? `Emergency mode · ${c.transportLabel}`
          : linked
            ? `${c.transportLabel} · Synced (${beaconMsAgo ?? 0} ms)`
            : hasSlot
              ? `${c.transportLabel} · Beacon lost`
              : `${c.transportLabel} · Searching for Hub`,
      });
    }

    // 3. Fill any remaining slots (2..7) with empty placeholders (no pre-assigned timer name)
    for (let slotNum = 2; slotNum <= 7; slotNum++) {
      if (!spokes.has(slotNum)) {
        spokes.set(slotNum, {
          slot: slotNum,
          populated: false,
          espNowActive: false,
          inHubStatus: false,
          viaUsb: false,
          label: "",
          fp: "—",
          fw: "—",
          frames: 0,
          ratePktPerSec: 0,
          serverFrames: 0,
          sourceNote: "Open slot",
        });
      }
    }

    return { hub, spokes };
  }

  private isMobileTopologyViewport(): boolean {
    return (
      typeof window !== "undefined" &&
      typeof window.matchMedia === "function" &&
      window.matchMedia("(max-width: 860px)").matches
    );
  }

  private ensureSelectedSlot(hub: TopologyHubInfo, spokes: Map<number, TopologySpokeInfo>): number {
    const s = this.activeStatus();
    const isMobile = this.isMobileTopologyViewport();
    if (this.userPickedSlot && this.selectedSlot !== null && this.selectedSlot >= 1 && this.selectedSlot <= 7) {
      // On mobile, empty spoke slots are hidden, so never stay stuck on an unpopulated spoke slot.
      if (!isMobile || this.selectedSlot === 1 || spokes.get(this.selectedSlot)?.populated) {
        return this.selectedSlot;
      }
      this.userPickedSlot = false;
    }
    if (this.selectedSlot !== null && this.selectedSlot >= 2 && this.selectedSlot <= 7) {
      const sp = spokes.get(this.selectedSlot);
      if (sp?.populated) return this.selectedSlot;
    }
    if (s && s.role === 2 && s.slot >= 2 && s.slot <= 7) {
      this.selectedSlot = s.slot;
      return this.selectedSlot;
    }
    if (this.store.timingHardwareMode === "slaprf_ble" && hub.populated) {
      this.selectedSlot = 1;
      return 1;
    }
    const firstActiveSpoke = [...spokes.values()].find((sp) => sp.espNowActive);
    if (firstActiveSpoke) {
      this.selectedSlot = firstActiveSpoke.slot;
      return this.selectedSlot;
    }
    const firstPopulatedSpoke = [...spokes.values()].find((sp) => sp.populated);
    if (firstPopulatedSpoke) {
      this.selectedSlot = firstPopulatedSpoke.slot;
      return this.selectedSlot;
    }
    this.selectedSlot = 1;
    return 1;
  }

  private connectionLockState(): {
    locked: boolean;
    connectedCount: number;
    busy: boolean;
  } {
    const mode = this.store.timingHardwareMode;
    if (this.modeSwitchBusy) {
      return { locked: true, connectedCount: 0, busy: true };
    }
    if (isLapRFMode(mode)) {
      const connectedCount = sharedLapRFLink.snapshots(this.store).filter((s) => s.connected).length;
      const busy = this.laprfBusy;
      return { locked: connectedCount > 0 || busy, connectedCount, busy };
    }
    if (isRotorHazardMode(mode)) {
      const connectedCount = sharedRHLink.snapshots(this.store).filter((s) => s.connected).length;
      const busy = this.rhBusy;
      return { locked: connectedCount > 0 || busy, connectedCount, busy };
    }
    if (isFPVGateMode(mode)) {
      const connectedCount = sharedFPVGateLink.snapshots(this.store).filter((s) => s.connected).length;
      const busy = this.fpvgateBusy;
      return { locked: connectedCount > 0 || busy, connectedCount, busy };
    }
    const connectedCount = usbPool.slots.filter((c) => c.connected).length;
    const busy = usbPool.slots.some((c) => c.connecting || c.reconnecting || Boolean(c.busyLabel));
    return { locked: connectedCount > 0 || busy, connectedCount, busy };
  }

  private async onChangeHardwareMode(next: TimingHardwareMode): Promise<void> {
    if (this.connectionLockState().locked || next === this.store.timingHardwareMode) {
      this.renderAll();
      return;
    }
    this.connError = null;
    this.laprfError = null;
    this.rhError = null;
    this.rhCredPrompt = null;
    this.rhUsbLoadedOnce = false;
    this.fpvgateError = null;
    this.releaseSurveyOnLeave();
    this.modeSwitchBusy = true;
    this.renderAll();
    try {
      await this.api.setTimingHardwareMode(next);
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err);
      this.connError = msg;
    } finally {
      this.modeSwitchBusy = false;
      this.lastLaprfConnSig = "";
      this.lastLaprfTimersStructSig = "";
      this.lastRhConnSig = "";
      this.lastRhTimersStructSig = "";
      this.lastRhUsbConnSig = "";
      this.lastRhUsbTimersStructSig = "";
      this.lastFpvgateConnSig = "";
      this.lastFpvgateTimersStructSig = "";
      this.lastFpvgateUsbTimersStructSig = "";
      this.lastSlaprfConnSig = "";
      this.lastExternalInlineSig = "";
      this.lastNetSubbarSig = "";
      this.lastRhAuthModalSig = "";
      this.renderAll();
    }
  }

  private async disconnectActiveHardware(): Promise<void> {
    const mode = this.store.timingHardwareMode;
    if (isSlapRFMode(mode)) {
      this.connError = null;
      await usbPool.disconnectAllCleanly();
      this.renderAll();
      return;
    }
    if (isLapRFMode(mode)) {
      if (this.laprfBusy) return;
      this.laprfBusy = true;
      this.laprfError = null;
      this.lastLaprfConnSig = "";
      this.renderAll();
      try {
        const snaps = sharedLapRFLink.snapshots(this.store).filter((s) => s.connected);
        for (const s of snaps) {
          await sharedLapRFLink.disconnect(this.store, this.api, s.timerId).catch(() => undefined);
        }
        if (mode === "laprf" && this.laprfDiscovered.length > 0) {
          const res = await sharedLapRFLink.discover(this.store, this.api).catch(() => null);
          if (res) {
            this.laprfScannedSubnet = res.subnet;
            this.laprfDiscovered = res.devices;
          }
        }
      } finally {
        this.laprfBusy = false;
        this.lastLaprfConnSig = "";
        this.lastLaprfTimersStructSig = "";
        this.renderAll();
      }
      return;
    }
    if (isRotorHazardMode(mode)) {
      if (this.rhBusy) return;
      this.rhBusy = true;
      this.rhError = null;
      this.lastRhConnSig = "";
      this.lastRhUsbConnSig = "";
      this.renderAll();
      try {
        const snaps = sharedRHLink.snapshots(this.store).filter((s) => s.connected);
        for (const s of snaps) {
          await sharedRHLink.disconnectDevice(this.store, this.api, s.timerId).catch(() => undefined);
        }
        if (this.rhDiscovered.length > 0 && mode === "rotorhazard") {
          const res = await sharedRHLink.scanLan(this.store, this.api, this.rhPort).catch(() => null);
          if (res) {
            this.rhScannedSubnet = res.subnet;
            this.rhDiscovered = res.devices;
          }
        } else if (!this.store.simulatorRunning && mode === "rotorhazard_usb") {
          await this.refreshRhUsbPorts();
        }
      } finally {
        this.rhBusy = false;
        this.lastRhConnSig = "";
        this.lastRhTimersStructSig = "";
        this.lastRhUsbConnSig = "";
        this.lastRhUsbTimersStructSig = "";
        this.renderAll();
      }
      return;
    }
    if (isFPVGateMode(mode)) {
      if (this.fpvgateBusy) return;
      this.fpvgateBusy = true;
      this.fpvgateError = null;
      this.lastFpvgateConnSig = "";
      this.renderAll();
      try {
        await sharedFPVGateLink.disconnectAll(this.store, this.api);
      } finally {
        this.fpvgateBusy = false;
        this.lastFpvgateConnSig = "";
        this.lastFpvgateTimersStructSig = "";
        this.lastFpvgateUsbTimersStructSig = "";
        this.renderAll();
      }
    }
  }

  private renderSlapRFNetworkActions(
    bleMode: boolean,
    netMode = false
  ): { actionsHtml: string; subbarHtml: string } {
    const supported = TimerConsole.supported();
    const main = usbPool.mainConsole;
    const poolBusy = usbPool.slots.find((c) => c.busyLabel)?.busyLabel ?? null;
    const connectingState = !main.connected && main.connecting;
    const reconnectingState = !main.connected && main.reconnecting;
    const fallbackBusy = reconnectingState ? "Reconnecting" : connectingState ? "Connecting" : "";
    const busyText = main.busyLabel || poolBusy || fallbackBusy;
    const busy = busyText.length > 0;
    const isConnectingFlow = !main.connected && (busy || connectingState || reconnectingState);
    const liveConnectStatus =
      main.connectStatus ||
      (reconnectingState
        ? main.reconnectAttempt > 0
          ? `Reconnecting (attempt ${main.reconnectAttempt} of ${main.maxReconnectAttempts})…`
          : "Reconnecting…"
        : bleMode
          ? "Waiting for Bluetooth LE connection…"
          : netMode
            ? `Connecting to ${this.slaprfNetHost}:${this.slaprfNetPort || 5480}…`
            : "Waiting for connection…");

    let actionsHtml = "";
    if (main.connected) {
      const s = main.lastStatus;
      const cfg = main.lastConfig;
      const isOther = main.isOtherDevice;
      const isWriting = main.writing;
      const label = isOther
        ? "Other"
        : s?.label || cfg?.timerLabel || (s?.role === 1 || cfg?.role === "hub" ? "H1" : netMode ? "Bridge" : "USB");
      const fp = s?.fp || cfg?.fingerprint || "";
      const fpNote = fp ? ` (${fp})` : "";
      const viaBluetooth = bleMode || main.transportLabel === "Bluetooth";
      const viaEthernet = netMode || main.transportLabel === "Ethernet";
      if (viaBluetooth) {
        actionsHtml = `
          <button
            type="button"
            class="btn net-conn-btn"
            data-action="disconnect-usb-slot"
            data-usb-slot="${main.slotIndex}"
            ${isWriting ? "disabled" : ""}
            title="${esc(`Disconnect ${label}${fpNote}`)}"
          >
            ${icons.plugOff(14)}
            <span>Disconnect</span>
          </button>
          <button
            type="button"
            class="btn net-conn-btn"
            data-action="forget-ble-device"
            data-usb-slot="${main.slotIndex}"
            ${isWriting ? "disabled" : ""}
            title="${esc(`Disconnect and forget ${label}${fpNote}`)}"
          >
            ${icons.trash(14)}
            <span>Forget Device</span>
          </button>`;
      } else if (viaEthernet) {
        actionsHtml = `
          <button
            type="button"
            class="btn net-conn-btn"
            data-action="disconnect-usb-slot"
            data-usb-slot="${main.slotIndex}"
            ${isWriting ? "disabled" : ""}
            title="${esc(`Disconnect ${label}${fpNote}`)}"
          >
            ${icons.plugOff(14)}
            <span>Disconnect</span>
          </button>
          <button
            type="button"
            class="btn net-conn-btn"
            data-action="slaprf-net-scan"
            ${supported && !isWriting ? "" : "disabled"}
            title="Discover SlapRF PoE Bridges on the local network (UDP :5480)"
          >
            ${icons.target(14)}
            <span>Discover</span>
          </button>`;
      } else {
        actionsHtml = `
          <button
            type="button"
            class="btn net-conn-btn"
            data-action="disconnect-usb-slot"
            data-usb-slot="${main.slotIndex}"
            ${isWriting ? "disabled" : ""}
            title="${esc(`Disconnect ${label}${fpNote}`)}"
          >
            ${icons.plugOff(14)}
            <span>Disconnect USB</span>
          </button>`;
      }
    } else if (netMode) {
      actionsHtml = `
        <button
          type="button"
          class="btn net-conn-btn"
          data-action="slaprf-net-connect"
          ${supported && !busy ? "" : "disabled"}
          title="${esc(`Connect to PoE Bridge at ${this.slaprfNetHost}:${this.slaprfNetPort || 5480}`)}"
        >
          ${icons.wifi(14)}
          <span>${busy ? `${esc(busyText)}…` : "Connect"}</span>
        </button>
        <button
          type="button"
          class="btn net-conn-btn"
          data-action="slaprf-net-scan"
          ${supported && !busy ? "" : "disabled"}
          title="Discover SlapRF PoE Bridges on the local network (UDP :5480)"
        >
          ${icons.target(14)}
          <span>Discover</span>
        </button>
        ${
          isConnectingFlow
            ? `<button
                 type="button"
                 class="btn btn-ghost net-conn-btn"
                 data-action="cancel-connect"
                 title="Cancel connection attempt"
               >
                 <span>Cancel</span>
               </button>`
            : ""
        }`;
    } else {
      const pairedBleHub = bleMode ? getPairedBluetoothHub() : null;
      const connectText = bleMode ? (pairedBleHub ? "Connect" : "Pair Device") : "Connect USB";
      const connectTitle = bleMode
        ? pairedBleHub
          ? `Connect to paired Bluetooth Hub ${pairedBleHub.label} (${pairedBleHub.fp})`
          : "Pair a SlapRF Bluetooth Hub"
        : "Connect a USB device";
      actionsHtml = `
        <button
          type="button"
          class="btn net-conn-btn"
          data-action="connect-add"
          ${supported && !busy ? "" : "disabled"}
          title="${esc(connectTitle)}"
        >
          ${bleMode ? icons.wifi(14) : icons.plug(14)}
          <span>${busy ? `${esc(busyText)}…` : connectText}</span>
        </button>
        ${
          isConnectingFlow
            ? `<button
                 type="button"
                 class="btn btn-ghost net-conn-btn"
                 data-action="cancel-connect"
                 title="Cancel connection attempt"
               >
                 <span>Cancel</span>
               </button>`
            : ""
        }`;
    }

    const subbarParts: string[] = [];
    if (isConnectingFlow) {
      subbarParts.push(
        `<div class="debug-usb-busy-wrap">
          <div class="slaprf-indeterminate-track" role="progressbar" aria-label="${esc(busyText)}">
            <div class="slaprf-indeterminate-bar"></div>
          </div>
          <div class="debug-usb-busy-status" role="status" aria-live="polite">${esc(liveConnectStatus)}</div>
        </div>`
      );
    }
    if (!supported) {
      subbarParts.push(
        bleMode
          ? `<div class="sim-error-note">Connect a SlapRF Server or open the mobile app to connect a Bluetooth Hub.</div>`
          : netMode
            ? `<div class="sim-error-note">Connect a SlapRF Server to connect to a PoE Ethernet Bridge on your network.</div>`
            : `<div class="sim-error-note">Connect a SlapRF Server to open physical USB serial ports.</div>`
      );
    }
    if (this.connError && !isConnectingFlow) {
      subbarParts.push(`<div class="sim-error-note">${esc(this.connError)}</div>`);
    }
    return { actionsHtml, subbarHtml: subbarParts.join("") };
  }

  private patchNetConnSubbar(html: string): void {
    const subbarHost = this.el.querySelector<HTMLElement>('[data-slot="net-conn-subbar"]');
    if (!subbarHost) return;
    const activeEl = document.activeElement as HTMLElement | null;
    if (activeEl && subbarHost.contains(activeEl) && activeEl.tagName === "INPUT") {
      return;
    }
    const trimmed = html.trim();
    subbarHost.style.display = trimmed ? "" : "none";
    if (trimmed !== this.lastNetSubbarSig) {
      this.lastNetSubbarSig = trimmed;
      subbarHost.innerHTML = trimmed;
    }
  }

  private renderTopConnectionControls(mode: TimingHardwareMode): void {
    const sim = this.store.simulatorRunning;
    const caps = capabilitiesSnapshot();
    const omitDirectUsb = caps.portable && !caps.nativeUsb && !sim;
    const canUseExternal = sim || caps.portable;
    let effectiveMode: TimingHardwareMode =
      !canUseExternal && mode !== "slaprf" ? "slaprf" : mode;
    if (omitDirectUsb) {
      if (effectiveMode === "slaprf") effectiveMode = "slaprf_ble";
      else if (effectiveMode === "laprf_usb") effectiveMode = "laprf";
      else if (effectiveMode === "rotorhazard_usb") effectiveMode = "rotorhazard";
      else if (effectiveMode === "fpvgate_usb" || effectiveMode === "fpvgate_usbnet") effectiveMode = "fpvgate";
    }

    const isBleMode = effectiveMode === "slaprf_ble";
    const isNetMode = effectiveMode === "slaprf_net";
    const isLapRFNet = effectiveMode === "laprf";
    const isLapRFUSB = effectiveMode === "laprf_usb";
    const isLapRF = isLapRFNet || isLapRFUSB;
    const isRHNet = effectiveMode === "rotorhazard";
    const isRHUSB = effectiveMode === "rotorhazard_usb";
    const isFPVGateNet = effectiveMode === "fpvgate";
    const isFPVGateUSBNet = effectiveMode === "fpvgate_usbnet";
    const isFPVGateUSB = effectiveMode === "fpvgate_usb";
    const isSlapRF =
      !isLapRF && !isRHNet && !isRHUSB && !isFPVGateNet && !isFPVGateUSBNet && !isFPVGateUSB;

    const connIntro = this.el.querySelector<HTMLElement>('[data-slot="connection-intro"]');
    if (connIntro && connIntro.dataset.introMode !== effectiveMode) {
      connIntro.dataset.introMode = effectiveMode;
      connIntro.classList.remove("has-intro-collapse");
      const introText = isFPVGateUSB
        ? "Select your timing device and connect standalone FPVGate C5MK / NodeMode receiver boards over USB-C serial (115200 baud)."
        : isFPVGateUSBNet
          ? "Select your timing device and connect an FPVGate S3 / C5MK AIO timer over its native USB-C port on Windows or Linux (USB Net). On macOS, iOS, or Android, select FPVGate (Network) to connect over Wi-Fi."
          : isFPVGateNet
            ? "Select your timing device and connect FPVGate S3 / C5MK AIO timers over Wi-Fi (192.168.4.1 Gate AP or shared router LAN) or Ethernet."
            : isRHUSB
              ? "Select your timing device and connect RotorHazard USB serial nodes over USB-C / CDC (ESP32-C5, STM32, Arduino, or RP2040)."
              : isRHNet
                ? "Select your timing device and enter a RotorHazard server IP address and port to sign in with admin credentials."
                : isLapRFUSB
                  ? "Select your timing device and connect a LapRF 8-Way timer over USB CDC serial (115200 baud)."
                  : isLapRFNet
                    ? "Select your timing device and connect to a LapRF 8-Way timer over Ethernet IP (TCP :5403)."
                    : isBleMode
                      ? "Select your timing device and connect to the Hub over <strong>Bluetooth</strong> to inspect pairing status, 2.4 GHz ESP-NOW Spokes, and live 5.8 GHz readings."
                      : isNetMode
                        ? "Select your timing device and connect to a SlapRF <strong>PoE Ethernet Bridge</strong> (TCP/UDP :5480) to inspect the attached USB Hub, 2.4 GHz ESP-NOW Spokes, and live 5.8 GHz readings."
                        : "Select your timing device and connect the Hub (or a Spoke) over <strong>USB-C</strong> to inspect the 2.4 GHz network and 5.8 GHz readings.";
      connIntro.innerHTML = `<h2>Connection</h2><p>${introText}</p>`;
      scanSettingsIntroCollapse(connIntro);
    }

    const lock = this.connectionLockState();

    const modeHost = this.el.querySelector<HTMLElement>('[data-slot="network-mode-selector"]');
    if (modeHost && !isCustomSelectOpenWithin(modeHost)) {
      const modeSig = `${effectiveMode}|${canUseExternal ? 1 : 0}|${omitDirectUsb ? 1 : 0}|${lock.locked ? 1 : 0}`;
      if (modeSig !== this.lastModeSelectorSig || modeHost.childElementCount === 0) {
        this.lastModeSelectorSig = modeSig;
        const lockTitle = lock.locked
          ? 'title="Disconnect active device to switch timing system"'
          : "";
        modeHost.innerHTML = `
          <select
            name="network-timing-hardware-mode"
            data-field="network-hardware-mode"
            class="input net-conn-input net-timing-mode-select"
            aria-label="Timing system"
            ${lock.locked ? `disabled ${lockTitle}` : ""}
          >
            ${omitDirectUsb ? "" : `<option value="slaprf" ${effectiveMode === "slaprf" ? "selected" : ""}>SlapRF (USB)</option>`}
            <option value="slaprf_ble" ${effectiveMode === "slaprf_ble" ? "selected" : ""} ${canUseExternal ? "" : 'disabled title="Connect a SlapRF Server or enable Simulation active to select SlapRF (Bluetooth)"'}>SlapRF (Bluetooth)</option>
            <option value="slaprf_net" ${effectiveMode === "slaprf_net" ? "selected" : ""} ${canUseExternal ? "" : 'disabled title="Connect a SlapRF Server or enable Simulation active to select SlapRF (Network)"'}>SlapRF (Network)</option>
            <option value="laprf" ${effectiveMode === "laprf" ? "selected" : ""} ${canUseExternal ? "" : 'disabled title="Connect a SlapRF Server or enable Simulation active to select LapRF 8-Way (Network)"'}>LapRF 8-Way (Network)</option>
            ${omitDirectUsb ? "" : `<option value="laprf_usb" ${effectiveMode === "laprf_usb" ? "selected" : ""} ${canUseExternal ? "" : 'disabled title="Connect a SlapRF Server or enable Simulation active to select LapRF 8-Way (USB)"'}>LapRF 8-Way (USB)</option>`}
            <option value="rotorhazard" ${effectiveMode === "rotorhazard" ? "selected" : ""} ${canUseExternal ? "" : 'disabled title="Connect a SlapRF Server or enable Simulation active to select RotorHazard (Network)"'}>RotorHazard (Network)</option>
            ${omitDirectUsb ? "" : `<option value="rotorhazard_usb" ${effectiveMode === "rotorhazard_usb" ? "selected" : ""} ${canUseExternal ? "" : 'disabled title="Connect a SlapRF Server or enable Simulation active to select RotorHazard (USB)"'}>RotorHazard (USB)</option>`}
            <option value="fpvgate" ${effectiveMode === "fpvgate" ? "selected" : ""} ${canUseExternal ? "" : 'disabled title="Connect a SlapRF Server or enable Simulation active to select FPVGate (Network)"'}>FPVGate (Network)</option>
            ${omitDirectUsb ? "" : `<option value="fpvgate_usbnet" ${effectiveMode === "fpvgate_usbnet" ? "selected" : ""} ${canUseExternal ? "" : 'disabled title="Connect a SlapRF Server or enable Simulation active to select FPVGate (USB Net)"'}>FPVGate (USB Net)</option>`}
            ${omitDirectUsb ? "" : `<option value="fpvgate_usb" ${effectiveMode === "fpvgate_usb" ? "selected" : ""} ${canUseExternal ? "" : 'disabled title="Connect a SlapRF Server or enable Simulation active to select FPVGate (USB Serial)"'}>FPVGate (USB Serial)</option>`}
          </select>`;
        scanCustomSelects(modeHost);
      }
    }

    const slaprfConnHost = this.el.querySelector<HTMLElement>('[data-slot="connection"]');
    const slaprfNetConnHost = this.el.querySelector<HTMLElement>('[data-slot="slaprf-net-connection"]');
    const extActionsHost = this.el.querySelector<HTMLElement>('[data-slot="external-conn-actions"]');
    const laprfConnHost = this.el.querySelector<HTMLElement>('[data-slot="laprf-connection"]');
    const rhConnHost = this.el.querySelector<HTMLElement>('[data-slot="rh-connection"]');
    const fpvgateConnHost = this.el.querySelector<HTMLElement>('[data-slot="fpvgate-connection"]');

    if (slaprfConnHost) slaprfConnHost.style.display = isSlapRF ? "flex" : "none";
    if (slaprfNetConnHost) slaprfNetConnHost.style.display = isNetMode ? "flex" : "none";
    if (extActionsHost) extActionsHost.style.display = !isSlapRF ? "flex" : "none";
    if (laprfConnHost) laprfConnHost.style.display = isLapRFNet ? "flex" : "none";
    if (rhConnHost) rhConnHost.style.display = isRHNet ? "flex" : "none";
    if (fpvgateConnHost) fpvgateConnHost.style.display = isFPVGateNet ? "flex" : "none";

    if (isNetMode && slaprfNetConnHost) {
      const activeEl = document.activeElement as HTMLElement | null;
      const focusedInside = Boolean(activeEl && slaprfNetConnHost.contains(activeEl) && activeEl.tagName === "INPUT");
      const netSig = `${lock.locked ? 1 : 0}|${this.slaprfNetHost}|${this.slaprfNetPort}`;
      if (!focusedInside && netSig !== this.lastSlaprfNetFieldsSig) {
        this.lastSlaprfNetFieldsSig = netSig;
        const disAttr = lock.locked ? "disabled" : "";
        slaprfNetConnHost.innerHTML = `
          <div class="net-conn-field is-ip">
            <input
              class="input mono net-conn-input"
              type="text"
              value="${esc(this.slaprfNetHost)}"
              data-field="slaprf-net-host"
              placeholder="192.168.1.110"
              aria-label="SlapRF PoE Bridge IP"
              title="SlapRF PoE Bridge IP or hostname"
              ${disAttr}
            />
          </div>
          <div class="net-conn-field is-port-num">
            <input
              class="input mono net-conn-input"
              type="number"
              value="${this.slaprfNetPort}"
              data-field="slaprf-net-port"
              aria-label="SlapRF PoE Bridge TCP port"
              title="SlapRF PoE Bridge TCP/UDP port (default 5480)"
              ${disAttr}
            />
          </div>`;
      }
    }

    if (isSlapRF && slaprfConnHost) {
      const { actionsHtml, subbarHtml } = this.renderSlapRFNetworkActions(isBleMode, isNetMode);
      if (actionsHtml !== this.lastSlaprfConnSig) {
        this.lastSlaprfConnSig = actionsHtml;
        slaprfConnHost.innerHTML = actionsHtml;
      }
      this.patchNetConnSubbar(subbarHtml);
      return;
    }

    if (extActionsHost) {
      const extSig = `${effectiveMode}|${lock.connectedCount}|${lock.busy ? 1 : 0}|${canUseExternal ? 1 : 0}`;
      if (extSig !== this.lastExternalInlineSig) {
        this.lastExternalInlineSig = extSig;
        const isConnected = lock.connectedCount > 0;
        const primaryActionHtml =
          isLapRFUSB || isRHUSB || isFPVGateUSBNet || isFPVGateUSB
            ? isConnected
              ? `<button
                   type="button"
                   class="btn net-conn-btn"
                   data-action="network-disconnect-active"
                   ${lock.busy ? "disabled" : ""}
                   title="Disconnect active USB connection"
                 >
                   ${icons.plugOff(14)}
                   <span>Disconnect USB</span>
                 </button>`
              : isLapRFUSB
                ? `<button
                     type="button"
                     class="btn net-conn-btn"
                     data-action="laprf-connect-usb"
                     ${lock.busy ? "disabled" : ""}
                     title="Connect a LapRF 8-Way timer over USB"
                   >
                     ${icons.plug(14)}
                     <span>${lock.busy ? "Connecting…" : "Connect USB"}</span>
                   </button>`
                : isFPVGateUSBNet
                  ? `<button
                       type="button"
                       class="btn net-conn-btn"
                       data-action="fpvgate-usbnet-connect"
                       ${lock.busy ? "disabled" : ""}
                       title="Connect an FPVGate S3 / C5MK AIO timer over USB-C networking (Windows and Linux)"
                     >
                       ${icons.plug(14)}
                       <span>${lock.busy ? "Connecting…" : "Connect USB"}</span>
                     </button>`
                  : isFPVGateUSB
                    ? `<button
                         type="button"
                         class="btn net-conn-btn"
                         data-action="fpvgate-usb-connect"
                         ${lock.busy ? "disabled" : ""}
                         title="Connect an FPVGate C5MK / NodeMode receiver over USB-C serial"
                       >
                         ${icons.plug(14)}
                         <span>${lock.busy ? "Connecting…" : "Connect USB"}</span>
                       </button>`
                    : `<button
                         type="button"
                         class="btn net-conn-btn"
                         data-action="rh-usb-connect"
                         ${lock.busy ? "disabled" : ""}
                         title="Connect a RotorHazard timer over USB"
                       >
                         ${icons.plug(14)}
                         <span>${lock.busy ? "Connecting…" : "Connect USB"}</span>
                       </button>`
            : isLapRFNet
              ? `<button
                   type="button"
                   class="btn net-conn-btn"
                   data-action="laprf-connect-eth"
                   ${lock.busy ? "disabled" : ""}
                 >
                   ${icons.wifi(14)}
                   <span>${lock.busy ? "Connecting…" : "Connect"}</span>
                 </button>
                 <button
                   type="button"
                   class="btn net-conn-btn"
                   data-action="laprf-scan-lan"
                   ${lock.busy || !canUseExternal ? "disabled" : ""}
                   title="Discover LapRF 8-Way timers on the local network"
                 >
                   ${icons.target(14)}
                   <span>Discover</span>
                 </button>`
              : isFPVGateNet
                ? `<button
                     type="button"
                     class="btn net-conn-btn"
                     data-action="fpvgate-connect-http"
                     ${lock.busy ? "disabled" : ""}
                   >
                     ${icons.wifi(14)}
                     <span>${lock.busy ? "Connecting…" : "Connect"}</span>
                   </button>
                   <button
                     type="button"
                     class="btn net-conn-btn"
                     data-action="fpvgate-scan-lan"
                     ${lock.busy || !canUseExternal ? "disabled" : ""}
                     title="Discover FPVGate S3 timers on Timer Wi-Fi AP (192.168.4.1) or LAN"
                   >
                     ${icons.target(14)}
                     <span>Discover</span>
                   </button>`
                : `<button
                     type="button"
                     class="btn net-conn-btn"
                     data-action="rh-open-manual-creds"
                     ${lock.busy ? "disabled" : ""}
                   >
                     ${icons.wifi(14)}
                     <span>${lock.busy ? "Connecting…" : "Connect"}</span>
                   </button>
                   <button
                     type="button"
                     class="btn net-conn-btn"
                     data-action="rh-scan-lan"
                     ${lock.busy || !canUseExternal ? "disabled" : ""}
                     title="Discover RotorHazard servers on the local network"
                   >
                     ${icons.target(14)}
                     <span>Discover</span>
                   </button>`;
        extActionsHost.innerHTML = primaryActionHtml;
      }
    }
  }

  private renderAll(): void {
    const mode = this.store.timingHardwareMode;
    this.lastRenderedHardwareMode = mode;
    const isBleMode = mode === "slaprf_ble";
    const isLapRF = isLapRFMode(mode);
    const isRHNet = mode === "rotorhazard";
    const isRHUSB = mode === "rotorhazard_usb";
    const isFPVGateNet = mode === "fpvgate";
    const isFPVGateUSBNet = mode === "fpvgate_usbnet";
    const isFPVGateUSB = mode === "fpvgate_usb";

    this.renderTopConnectionControls(mode);
    if (!isRHNet) {
      this.patchRhAuthModal();
    }

    const slaprfWrap = this.el.querySelector<HTMLElement>('[data-slot="slaprf-sections"]');
    const laprfWrap = this.el.querySelector<HTMLElement>('[data-slot="laprf-sections"]');
    const rhWrap = this.el.querySelector<HTMLElement>('[data-slot="rh-sections"]');
    const rhUsbWrap = this.el.querySelector<HTMLElement>('[data-slot="rh-usb-sections"]');
    const fpvgateWrap = this.el.querySelector<HTMLElement>('[data-slot="fpvgate-sections"]');
    const fpvgateUsbWrap = this.el.querySelector<HTMLElement>('[data-slot="fpvgate-usb-sections"]');
    if (slaprfWrap)
      slaprfWrap.style.display =
        !isLapRF && !isRHNet && !isRHUSB && !isFPVGateNet && !isFPVGateUSBNet && !isFPVGateUSB
          ? "contents"
          : "none";
    if (laprfWrap) laprfWrap.style.display = isLapRF ? "contents" : "none";
    if (rhWrap) rhWrap.style.display = isRHNet ? "contents" : "none";
    if (rhUsbWrap) rhUsbWrap.style.display = isRHUSB ? "contents" : "none";
    if (fpvgateWrap) fpvgateWrap.style.display = isFPVGateNet || isFPVGateUSBNet ? "contents" : "none";
    if (fpvgateUsbWrap) fpvgateUsbWrap.style.display = isFPVGateUSB ? "contents" : "none";

    if (isLapRF) {
      this.renderLapRFView();
      return;
    }
    if (isRHNet) {
      this.renderRotorHazardView();
      return;
    }
    if (isRHUSB) {
      this.renderRotorHazardUSBView();
      return;
    }
    if (isFPVGateNet || isFPVGateUSBNet) {
      this.renderFPVGateView(isFPVGateUSBNet);
      return;
    }
    if (isFPVGateUSB) {
      this.renderFPVGateUSBView();
      return;
    }

    if (slaprfWrap) {
      const introSig = isBleMode ? "ble" : "usb";
      const topoSec = slaprfWrap.querySelector<HTMLElement>('[data-section-anchor="topology"]');
      if (topoSec) {
        topoSec.hidden = false;
        topoSec.style.display = "";
      }
      const timerIntro = slaprfWrap.querySelector<HTMLElement>('[data-section-anchor="timer"] > .settings-intro');
      if (timerIntro && timerIntro.dataset.introMode !== introSig) {
        timerIntro.dataset.introMode = introSig;
        timerIntro.classList.remove("has-intro-collapse");
        timerIntro.innerHTML = isBleMode
          ? `<h2>Timer</h2><p>Identity, Bluetooth LE + 2.4 GHz ESP-NOW link stats, and live 5.8 GHz channel readings for the selected slot.</p>`
          : `<h2>Timer</h2><p>Identity, 2.4 GHz TDMA link stats, and live 5.8 GHz channel readings for the selected slot.</p>`;
        scanSettingsIntroCollapse(timerIntro);
      }
    }

    const { hub, spokes } = this.buildTopologyState();
    const sel = this.ensureSelectedSlot(hub, spokes);
    this.renderTopologySection(hub, spokes, sel);
    this.renderTimerSection(hub, spokes, sel);
  }

  private renderLapRFView(): void {
    const isUSBMode = this.store.timingHardwareMode === "laprf_usb";
    const connHost = this.slot("laprf-connection");
    const timersHost = this.slot("laprf-timers");
    const snaps = sharedLapRFLink.snapshots(this.store);
    const errText = this.laprfError || sharedLapRFLink.errorMessage || "";

    this.patchNetConnSubbar(errText ? `<div class="sim-error-note">${esc(errText)}</div>` : "");

    if (!isUSBMode) {
      const activeEl = document.activeElement as HTMLElement | null;
      const focusedInsideConn = Boolean(
        activeEl && connHost.contains(activeEl) && activeEl.tagName === "INPUT"
      );

      const connSig = JSON.stringify({
        busy: this.laprfBusy,
        scanning: this.laprfScanning,
        subnet: this.laprfScannedSubnet,
        discovered: this.laprfDiscovered,
        connectedEndpoints: snaps.filter((s) => s.connected).map((s) => s.endpoint),
      });

      if (!focusedInsideConn && connSig !== this.lastLaprfConnSig) {
        this.lastLaprfConnSig = connSig;
        const laprfLockAttr = this.laprfBusy ? "disabled" : "";
        connHost.innerHTML = `
          <div class="net-conn-field is-ip">
            <input
              class="input mono net-conn-input"
              type="text"
              value="${esc(this.laprfHost)}"
              data-field="laprf-host"
              placeholder="192.168.1.2"
              aria-label="LapRF Ethernet IP"
              title="LapRF Ethernet IP"
              ${laprfLockAttr}
            />
          </div>
          <div class="net-conn-field is-port-num">
            <input
              class="input mono net-conn-input"
              type="number"
              value="${this.laprfPort}"
              data-field="laprf-port"
              aria-label="LapRF TCP port"
              title="LapRF TCP port"
              ${laprfLockAttr}
            />
          </div>`;
      }
    }

    const connectedSnaps = snaps.filter((s) => s.connected);
    const engineRxForTimer = (timerId: number): number => {
      const dt = this.store.detectedTimers.find((t) => t.timerId === timerId);
      const gate = this.store.nodes.find((g) => g.assignedTimerId === timerId);
      return Math.max(dt?.framesRxCount ?? 0, gate?.framesRxCount ?? 0);
    };

    const structSig = JSON.stringify({
      usb: isUSBMode ? 1 : 0,
      snaps: connectedSnaps.map((s) => ({
        id: s.timerId,
        label: s.label,
        ep: s.endpoint,
        tr: s.transport,
        conn: s.connected,
        freqs: s.slotFreqsMhz ?? [],
        thresholds: s.slotThresholds ?? [],
      })),
    });

    const pctRssi = (val: number) =>
      Math.max(0, Math.min(100, ((val - 300) / (3400 - 300)) * 100));

    if (structSig === this.lastLaprfTimersStructSig && connectedSnaps.length > 0) {
      for (const snap of connectedSnaps) {
        const card = timersHost.querySelector<HTMLElement>(`[data-laprf-card="${snap.timerId}"]`);
        if (!card) continue;
        const voltEl = card.querySelector<HTMLElement>('[data-laprf-kpi="voltage"]');
        const voltText = snap.voltageMv > 0 ? `${(snap.voltageMv / 1000).toFixed(1)} V` : "—";
        if (voltEl && voltEl.textContent !== voltText) voltEl.textContent = voltText;

        const gateEl = card.querySelector<HTMLElement>('[data-laprf-kpi="gate-state"]');
        const gateText = !snap.connected ? "Offline" : snap.gateArmed ? "Armed" : "Standby";
        if (gateEl && gateEl.textContent !== gateText) gateEl.textContent = gateText;

        const rtcEl = card.querySelector<HTMLElement>('[data-laprf-kpi="rtc"]');
        const rtcText = !snap.connected
          ? "—"
          : snap.rtcSynced
            ? `Synced (${snap.rtcOffsetMs >= 0 ? "+" : ""}${Math.round(snap.rtcOffsetMs)} ms)`
            : "Syncing…";
        if (rtcEl && rtcEl.textContent !== rtcText) rtcEl.textContent = rtcText;

        const rxEl = card.querySelector<HTMLElement>('[data-laprf-kpi="engine-rx"]');
        const rxHtml = fmtEngineReceivedHtml(engineRxForTimer(snap.timerId));
        if (rxEl && rxEl.innerHTML !== rxHtml) rxEl.innerHTML = rxHtml;

        for (let idx = 0; idx < 8; idx++) {
          const freq = snap.slotFreqsMhz?.[idx] ?? 0;
          const active = freq > 0;
          const val = snap.slotRssi?.[idx] ?? 0;
          const valid = Boolean(active && snap.connected && val > 0);
          const widthStr = `${(valid ? pctRssi(val) : 0).toFixed(1)}%`;
          const valStr = !active ? "" : valid ? `${Math.round(val)}` : "—";
          const fillEl = card.querySelector<HTMLElement>(`[data-laprf-bar-fill="${idx}"]`);
          if (fillEl && fillEl.style.width !== widthStr) fillEl.style.width = widthStr;
          const valEl = card.querySelector<HTMLElement>(`[data-laprf-bar-val="${idx}"]`);
          if (valEl) {
            if (valEl.textContent !== valStr) valEl.textContent = valStr;
            valEl.classList.toggle("mono", valid);
          }
        }
      }
      return;
    }

    this.lastLaprfTimersStructSig = structSig;

    if (connectedSnaps.length === 0) {
      const emptyBarsHtml = Array.from({ length: 8 }, (_, idx) => `
        <div class="debug-net-inspector-bar-row net-node-bar-row is-muted">
          <span class="net-node-bar-label">
            <span class="debug-ch-inline" style="background:transparent;box-shadow:inset 0 0 0 1.5px #64748b"></span>
            <strong>Slot ${idx + 1}</strong> <span class="muted mono">—</span>
          </span>
          <div class="debug-bar-track" style="position:relative">
            <span class="debug-bar-fill" data-laprf-bar-fill="${idx}" style="width:0%"></span>
          </div>
          <span class="net-node-bar-val" data-laprf-bar-val="${idx}">—</span>
        </div>`).join("");

      timersHost.innerHTML = `
        <div style="display:flex;flex-direction:column;gap:14px">
          <div class="card card-flush" data-laprf-card="0" data-empty-shell="1">
            <div class="net-device-card-head">
              <span class="debug-led-status">
                <span class="timer-color-dot is-off" title="Disconnected"></span>
                <span class="debug-head-note">
                  <strong>—</strong> · <span class="mono">—</span>
                </span>
              </span>
              <div class="debug-connect-actions">
                <span class="badge">—</span>
              </div>
            </div>

            <div class="debug-net-inspector-kpis net-device-card-kpis">
              <div class="debug-net-inspector-kpi">
                <span class="debug-net-inspector-kpi-label">Supply voltage</span>
                <strong class="debug-net-inspector-kpi-val mono" data-laprf-kpi="voltage">—</strong>
              </div>
              <div class="debug-net-inspector-kpi">
                <span class="debug-net-inspector-kpi-label">Timer state</span>
                <strong class="debug-net-inspector-kpi-val" data-laprf-kpi="gate-state">—</strong>
              </div>
              <div class="debug-net-inspector-kpi">
                <span class="debug-net-inspector-kpi-label">Clock sync</span>
                <strong class="debug-net-inspector-kpi-val mono" data-laprf-kpi="rtc">—</strong>
              </div>
              <div class="debug-net-inspector-kpi">
                <span class="debug-net-inspector-kpi-label">Engine received</span>
                <strong class="debug-net-inspector-kpi-val mono">—</strong>
              </div>
            </div>

            <div class="net-device-card-body">
              <div class="debug-subbox">
                <div class="debug-net-inspector-bars-wrap">
                  <div class="debug-subbar">
                    <span class="debug-chart-title">8-slot receiver RSSI (300–3500 scale)</span>
                    <span class="note">Tick mark = slot crossing threshold</span>
                  </div>
                  <div class="debug-net-inspector-bars">${emptyBarsHtml}</div>
                </div>
              </div>
            </div>
          </div>
        </div>`;
      return;
    }

    timersHost.innerHTML = `
      <div style="display:flex;flex-direction:column;gap:14px">
        ${connectedSnaps
          .map((snap) => {
            const color = timerColor(this.store, snap.timerId);
            const engineRxHtml = fmtEngineReceivedHtml(engineRxForTimer(snap.timerId));
            const voltText = snap.voltageMv > 0 ? `${(snap.voltageMv / 1000).toFixed(1)} V` : "—";
            const gateText = !snap.connected ? "Offline" : snap.gateArmed ? "Armed" : "Standby";
            const rtcText = !snap.connected
              ? "—"
              : snap.rtcSynced
                ? `Synced (${snap.rtcOffsetMs >= 0 ? "+" : ""}${Math.round(snap.rtcOffsetMs)} ms)`
                : "Syncing…";

            const barsHtml = Array.from({ length: 8 }, (_, idx) => {
              const freq = snap.slotFreqsMhz?.[idx] ?? 0;
              const active = freq > 0;
              const val = snap.slotRssi?.[idx] ?? 0;
              const valid = Boolean(active && snap.connected && val > 0);
              const widthPct = valid ? pctRssi(val) : 0;
              const thresh = snap.slotThresholds?.[idx] || 800;
              const threshPct = pctRssi(thresh);
              const labelHtml = active
                ? `<span class="debug-ch-inline" style="background:#94a3b8"></span><strong>Slot ${idx + 1}</strong> <span class="muted mono">${esc(formatHardwareFreq(freq))}</span>`
                : `<span class="debug-ch-inline" style="background:transparent;box-shadow:inset 0 0 0 1.5px #64748b"></span><strong>Slot ${idx + 1}</strong> <span class="muted">Disabled</span>`;

              return `
                <div class="debug-net-inspector-bar-row net-node-bar-row ${active ? "" : "is-muted"}">
                  <span class="net-node-bar-label">${labelHtml}</span>
                  <div class="debug-bar-track" style="position:relative">
                    <span class="debug-bar-fill" data-laprf-bar-fill="${idx}" style="width:${widthPct.toFixed(1)}%"></span>
                    ${
                      active
                        ? `<span class="net-bar-thresh-tick is-laprf" title="Threshold ${Math.round(thresh)}" style="left:${threshPct.toFixed(1)}%"></span>`
                        : ""
                    }
                  </div>
                  <span class="net-node-bar-val ${valid ? "mono" : ""}" data-laprf-bar-val="${idx}">${!active ? "" : valid ? `${Math.round(val)}` : "—"}</span>
                </div>`;
            }).join("");

            return `
              <div class="card card-flush" data-laprf-card="${snap.timerId}">
                <div class="net-device-card-head is-laprf-card-head">
                  <span class="debug-led-status net-device-head-title">
                    <span class="timer-color-dot ${snap.connected ? "is-live" : "is-off"}" style="--c:${esc(color)}" title="${snap.connected ? "Connected" : "Disconnected"}"></span>
                    <span class="debug-head-note">
                      <strong>${esc(snap.label)}</strong> · <span class="mono">${esc(snap.endpoint)}</span>
                    </span>
                  </span>
                  <div class="debug-connect-actions">
                    ${
                      !isUSBMode
                        ? `<button class="btn net-conn-btn" type="button" data-action="laprf-disconnect" data-timer-id="${snap.timerId}">
                             ${icons.plugOff(14)}<span>Disconnect</span>
                           </button>`
                        : ""
                    }
                  </div>
                </div>

                <div class="debug-net-inspector-kpis net-device-card-kpis">
                  <div class="debug-net-inspector-kpi">
                    <span class="debug-net-inspector-kpi-label">Supply voltage</span>
                    <strong class="debug-net-inspector-kpi-val mono" data-laprf-kpi="voltage">${voltText}</strong>
                  </div>
                  <div class="debug-net-inspector-kpi">
                    <span class="debug-net-inspector-kpi-label">Timer state</span>
                    <strong class="debug-net-inspector-kpi-val" data-laprf-kpi="gate-state">${gateText}</strong>
                  </div>
                  <div class="debug-net-inspector-kpi">
                    <span class="debug-net-inspector-kpi-label">Clock sync</span>
                    <strong class="debug-net-inspector-kpi-val mono" data-laprf-kpi="rtc">${rtcText}</strong>
                  </div>
                  <div class="debug-net-inspector-kpi">
                    <span class="debug-net-inspector-kpi-label">Engine received</span>
                    <strong class="debug-net-inspector-kpi-val mono" data-laprf-kpi="engine-rx">${engineRxHtml}</strong>
                  </div>
                </div>

                <div class="net-device-card-body">
                  <div class="debug-subbox">
                    <div class="debug-net-inspector-bars-wrap">
                      <div class="debug-subbar">
                        <span class="debug-chart-title">8-slot receiver RSSI (300–3500 scale)</span>
                        <span class="note">Tick mark = slot crossing threshold</span>
                      </div>
                      <div class="debug-net-inspector-bars">${barsHtml}</div>
                    </div>
                  </div>
                </div>
              </div>`;
          })
          .join("")}
      </div>`;
  }

  private defaultRhCredsFor(host: string, port: number, timerId?: number): { user: string; pass: string } {
    const ep = `${host}:${port || DEFAULT_RH_PORT}`;
    const cached = this.rhCredsByEndpoint.get(ep);
    if (cached) {
      return { user: cached.user, pass: cached.pass };
    }
    if (this.store.simulatorRunning) {
      const units = this.store.simState?.rotorhazardUnits ?? [];
      const u = units.find(
        (x) =>
          (timerId && x.timerId === timerId) ||
          ((x.host || x.hostIp) === host && (x.port || DEFAULT_RH_PORT) === (port || DEFAULT_RH_PORT))
      );
      if (u) {
        return {
          user: u.adminUser ?? DEFAULT_RH_ADMIN_USER,
          pass: u.adminPass ?? DEFAULT_RH_ADMIN_PASS,
        };
      }
    }
    const saved = sharedRHLink
      .loadSavedTargets()
      .find((t) => t.host === host && (t.port || DEFAULT_RH_PORT) === (port || DEFAULT_RH_PORT));
    if (saved?.adminUser) {
      return { user: saved.adminUser, pass: DEFAULT_RH_ADMIN_PASS };
    }
    return { user: DEFAULT_RH_ADMIN_USER, pass: DEFAULT_RH_ADMIN_PASS };
  }

  private async tryConnectRotorHazard(target: {
    host: string;
    port: number;
    label: string;
    timerId?: number;
  }): Promise<void> {
    if (this.rhBusy) return;
    const ep = `${target.host}:${target.port || DEFAULT_RH_PORT}`;
    const cached = this.rhCredsByEndpoint.get(ep);
    this.rhBusy = true;
    this.rhError = null;
    this.lastRhConnSig = "";
    this.lastRhTimersStructSig = "";
    this.renderAll();
    try {
      await sharedRHLink.connectDevice(this.store, this.api, {
        host: target.host,
        port: target.port,
        adminUser: cached?.user ?? "",
        adminPass: cached?.pass ?? "",
        preferredLabel: target.label !== ep ? target.label : undefined,
        preferredTimerId: target.timerId,
      });
      this.rhCredPrompt = null;
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err);
      if (/authentication|unauthorized|401|403|password|credentials/i.test(msg)) {
        this.rhCredsByEndpoint.delete(ep);
        this.rhBusy = false;
        this.openRhCredPrompt({
          scope: "manual",
          key: `manual:${target.host}:${target.port}`,
          host: target.host,
          port: target.port,
          label: target.label,
          timerId: target.timerId,
        });
        return;
      }
      this.rhError = msg;
    } finally {
      this.rhBusy = false;
      this.lastRhConnSig = "";
      this.lastRhTimersStructSig = "";
      this.renderAll();
    }
  }

  private openRhCredPrompt(target: {
    scope: "manual" | "discovered" | "card";
    key: string;
    host: string;
    port: number;
    label: string;
    timerId?: number;
  }): void {
    const creds = this.defaultRhCredsFor(target.host, target.port, target.timerId);
    this.rhCredPrompt = target;
    this.rhUser = creds.user;
    this.rhPass = creds.pass;
    this.rhRevealPass = false;
    this.rhError = null;
    this.lastRhConnSig = "";
    this.lastRhTimersStructSig = "";
    this.renderAll();
    const passInp = this.el.querySelector<HTMLInputElement>('input[data-field="rh-cred-pass"]');
    passInp?.focus();
    passInp?.select();
  }

  private async submitRhCredPrompt(): Promise<void> {
    if (this.rhBusy || !this.rhCredPrompt) return;
    const target = this.rhCredPrompt;
    const ep = `${target.host}:${target.port || DEFAULT_RH_PORT}`;
    this.rhBusy = true;
    this.rhError = null;
    this.lastRhConnSig = "";
    this.lastRhTimersStructSig = "";
    this.renderAll();
    try {
      await sharedRHLink.connectDevice(this.store, this.api, {
        host: target.host,
        port: target.port,
        adminUser: this.rhUser,
        adminPass: this.rhPass,
        preferredLabel: target.label !== ep ? target.label : undefined,
        preferredTimerId: target.timerId,
      });
      this.rhCredsByEndpoint.set(ep, { user: this.rhUser, pass: this.rhPass });
      this.rhCredPrompt = null;
    } catch (err) {
      this.rhError = err instanceof Error ? err.message : String(err);
    } finally {
      this.rhBusy = false;
      this.lastRhConnSig = "";
      this.lastRhTimersStructSig = "";
      this.lastRhUsbConnSig = "";
      this.lastRhUsbTimersStructSig = "";
      this.renderAll();
    }
  }

  private patchRhAuthModal(): void {
    const modalHost = this.el.querySelector<HTMLElement>('[data-slot="rh-auth-modal"]');
    if (!modalHost) return;
    const prompt = this.store.timingHardwareMode === "rotorhazard" ? this.rhCredPrompt : null;
    if (!prompt) {
      modalHost.style.display = "none";
      if (this.lastRhAuthModalSig !== "") {
        this.lastRhAuthModalSig = "";
        modalHost.innerHTML = "";
      }
      return;
    }

    modalHost.style.display = "";
    const sig = `${prompt.key}|${this.rhBusy ? 1 : 0}|${this.rhError || ""}`;
    if (sig === this.lastRhAuthModalSig) {
      return;
    }
    this.lastRhAuthModalSig = sig;

    const eyeLabel = this.rhRevealPass ? "Hide admin password" : "Reveal admin password";
    const ep = `${prompt.host}:${prompt.port || DEFAULT_RH_PORT}`;
    const targetIdentity =
      prompt.label && prompt.label !== ep ? `${prompt.label} · ${ep}` : ep;

    modalHost.innerHTML = `
      <div class="slaprf-modal-backdrop confirm-modal-backdrop" data-rh-creds-prompt="1" data-action="rh-cred-backdrop">
        <div class="slaprf-modal card" role="dialog" aria-modal="true" aria-labelledby="rh-auth-modal-title" style="width:min(380px,calc(100vw - 32px))">
          <div class="slaprf-modal-head">
            <div class="slaprf-modal-title-row">
              <h3 id="rh-auth-modal-title">RotorHazard Authentication</h3>
            </div>
            <button type="button" class="btn btn-ghost btn-xs" data-action="rh-cred-cancel" aria-label="Close">
              ${icons.close(15)}
            </button>
          </div>
          <form class="slaprf-modal-body" data-non-credential-form autocomplete="off" style="display:flex;flex-direction:column;gap:12px">
            <div class="mono" style="font-size:12.5px;color:var(--text-2)">${esc(targetIdentity)}</div>
            ${this.rhError ? `<div class="sim-error-note" style="margin:0">${esc(this.rhError)}</div>` : ""}
            <div style="display:flex;flex-direction:column;gap:5px">
              <label class="muted" for="rh-auth-user-input" style="font-size:11px;text-transform:uppercase;letter-spacing:0.04em">Username</label>
              <input
                id="rh-auth-user-input"
                class="input mono net-conn-input"
                type="text"
                value="${esc(this.rhUser)}"
                data-field="rh-cred-user"
                placeholder="Username"
                aria-label="Admin Username"
                title="Admin Username"
                autocomplete="off"
                spellcheck="false"
                style="width:100%"
              />
            </div>
            <div style="display:flex;flex-direction:column;gap:5px">
              <label class="muted" for="rh-auth-pass-input" style="font-size:11px;text-transform:uppercase;letter-spacing:0.04em">Password</label>
              <div class="flasher-pass-wrap" style="width:100%">
                <input
                  id="rh-auth-pass-input"
                  class="input flasher-pass-input mono net-conn-input"
                  type="${this.rhRevealPass ? "text" : "password"}"
                  value="${esc(this.rhPass)}"
                  data-field="rh-cred-pass"
                  placeholder="Password"
                  aria-label="Admin Password"
                  title="Admin Password"
                  autocomplete="off"
                  spellcheck="false"
                  style="width:100%;padding-right:32px"
                />
                <button
                  type="button"
                  class="flasher-pass-toggle"
                  data-action="rh-toggle-pass"
                  aria-label="${eyeLabel}"
                  title="${eyeLabel}"
                >
                  ${this.rhRevealPass ? icons.eyeOff(15) : icons.eye(15)}
                </button>
              </div>
            </div>
          </form>
          <div class="slaprf-modal-foot" style="justify-content:flex-end">
            <button class="btn btn-armed net-conn-btn" type="button" data-action="rh-cred-submit" ${this.rhBusy ? "disabled" : ""}>
              ${icons.wifi(14)}<span>${this.rhBusy ? "Authenticating…" : "Authenticate"}</span>
            </button>
          </div>
        </div>
      </div>`;
  }

  private renderRotorHazardView(): void {
    const connHost = this.slot("rh-connection");
    const timersHost = this.slot("rh-timers");
    const snaps = sharedRHLink.snapshots(this.store);
    const errText = this.rhError || sharedRHLink.errorMessage || "";

    const activeEl = document.activeElement as HTMLElement | null;
    const focusedInsideConn = Boolean(
      activeEl && connHost.contains(activeEl) && activeEl.tagName === "INPUT"
    );
    const focusedInsideTimers = Boolean(
      activeEl && timersHost.contains(activeEl) && activeEl.tagName === "INPUT"
    );

    this.patchRhAuthModal();

    const connSig = JSON.stringify({
      busy: this.rhBusy,
      host: this.rhHost,
      port: this.rhPort,
      err: errText,
      connectedEndpoints: snaps.filter((s) => s.connected).map((s) => s.endpoint),
    });

    const rhSubbarParts: string[] = [];
    if (errText && !this.rhCredPrompt) {
      rhSubbarParts.push(`<div class="sim-error-note">${esc(errText)}</div>`);
    }
    this.patchNetConnSubbar(rhSubbarParts.join(""));

    if (!focusedInsideConn && connSig !== this.lastRhConnSig) {
      this.lastRhConnSig = connSig;
      const rhLockAttr = this.rhBusy ? "disabled" : "";
      connHost.innerHTML = `
        <div class="net-conn-field is-ip">
          <input
            class="input mono net-conn-input"
            type="text"
            value="${esc(this.rhHost)}"
            data-field="rh-host"
            placeholder="192.168.1.101"
            aria-label="RotorHazard Host IP"
            title="RotorHazard Host IP"
            ${rhLockAttr}
          />
        </div>
        <div class="net-conn-field is-port-num">
          <input
            class="input mono net-conn-input"
            type="number"
            value="${this.rhPort}"
            data-field="rh-port"
            aria-label="RotorHazard HTTP port"
            title="RotorHazard HTTP port"
            ${rhLockAttr}
          />
        </div>`;
    }

    const connectedSnaps = snaps.filter((s) => s.connected);
    const engineRxForTimer = (timerId: number): number => {
      const dt = this.store.detectedTimers.find((t) => t.timerId === timerId);
      const gate = this.store.nodes.find((g) => g.assignedTimerId === timerId);
      return Math.max(dt?.framesRxCount ?? 0, gate?.framesRxCount ?? 0);
    };

    const pctRssi = (val: number) => Math.max(0, Math.min(100, (val / 255) * 100));

    const structSig = JSON.stringify({
      snaps: connectedSnaps.map((s) => ({
        id: s.timerId,
        label: s.label,
        ep: s.endpoint,
        conn: s.connected,
        authOk: s.authOk,
        authKnown: s.authKnown,
        ver: s.serverVersion,
        nodes: s.nodeCount,
        freqs: s.nodeFreqsMhz ?? [],
        enters: s.nodeEnterLevels ?? [],
        exits: s.nodeExitLevels ?? [],
      })),
    });

    if (!focusedInsideTimers && structSig === this.lastRhTimersStructSig && connectedSnaps.length > 0) {
      for (const snap of connectedSnaps) {
        const card = timersHost.querySelector<HTMLElement>(`[data-rh-card="${snap.timerId}"]`);
        if (!card) continue;
        const gateEl = card.querySelector<HTMLElement>('[data-rh-kpi="gate-state"]');
        const gateText = !snap.connected ? "Offline" : snap.gateArmed ? "Armed" : "Standby";
        if (gateEl && gateEl.textContent !== gateText) gateEl.textContent = gateText;

        const clkEl = card.querySelector<HTMLElement>('[data-rh-kpi="clock"]');
        const clkText = !snap.connected
          ? "—"
          : snap.clockSynced
            ? `Synced (${Math.abs(snap.clockOffsetMs) < 0.5 ? "<1" : snap.clockOffsetMs.toFixed(1)} ms RTT)`
            : "Syncing…";
        if (clkEl && clkEl.textContent !== clkText) clkEl.textContent = clkText;

        const rxEl = card.querySelector<HTMLElement>('[data-rh-kpi="engine-rx"]');
        const rxHtml = fmtEngineReceivedHtml(engineRxForTimer(snap.timerId));
        if (rxEl && rxEl.innerHTML !== rxHtml) rxEl.innerHTML = rxHtml;

        const nodeCount = Math.max(1, Math.min(8, snap.nodeCount || 8));
        for (let idx = 0; idx < nodeCount; idx++) {
          const freq = snap.nodeFreqsMhz?.[idx] ?? 0;
          const active = freq > 0;
          const val = snap.slotRssi?.[idx] ?? 0;
          const crossing = Boolean(snap.crossingFlag?.[idx]);
          const valid = Boolean(active && snap.connected && val > 0);
          const widthStr = `${(valid ? pctRssi(val) : 0).toFixed(1)}%`;
          const isCross = Boolean(active && snap.connected && crossing);
          const valStr = !active
            ? ""
            : !snap.connected
              ? "—"
              : `${Math.round(val)}`;
          const fillEl = card.querySelector<HTMLElement>(`[data-rh-bar-fill="${idx}"]`);
          if (fillEl && fillEl.style.width !== widthStr) fillEl.style.width = widthStr;
          const crossEl = card.querySelector<HTMLElement>(`[data-rh-bar-cross="${idx}"]`);
          if (crossEl) {
            const wantCrossHtml = isCross
              ? `<span class="net-unit-desktop">CROSSING</span><span class="net-unit-mobile">XING</span>`
              : "";
            if (crossEl.innerHTML !== wantCrossHtml) crossEl.innerHTML = wantCrossHtml;
            crossEl.hidden = !isCross;
          }
          const valEl = card.querySelector<HTMLElement>(`[data-rh-bar-val="${idx}"]`);
          if (valEl) {
            if (valEl.textContent !== valStr) valEl.textContent = valStr;
            valEl.classList.toggle("mono", Boolean(active && snap.connected));
            valEl.classList.toggle("is-crossing", isCross);
          }
        }
      }
      return;
    }

    if (focusedInsideTimers) {
      return;
    }
    this.lastRhTimersStructSig = structSig;

    if (connectedSnaps.length === 0) {
      const emptyBarsHtml = Array.from({ length: 8 }, (_, idx) => `
        <div class="debug-net-inspector-bar-row net-node-bar-row is-muted">
          <span class="net-node-bar-label">
            <span class="debug-ch-inline" style="background:transparent;box-shadow:inset 0 0 0 1.5px #64748b"></span>
            <strong>Node ${idx + 1}</strong> <span class="muted mono">—</span>
          </span>
          <div class="debug-bar-track" style="position:relative">
            <span class="debug-bar-fill" data-rh-bar-fill="${idx}" style="width:0%"></span>
          </div>
          <span class="net-node-bar-val" data-rh-bar-val="${idx}">—</span>
        </div>`).join("");

      timersHost.innerHTML = `
        <div style="display:flex;flex-direction:column;gap:14px">
          <div class="card card-flush" data-rh-card="0" data-empty-shell="1">
            <div class="net-device-card-head">
              <span class="debug-led-status">
                <span class="timer-color-dot is-off" title="Disconnected"></span>
                <span class="debug-head-note">
                  <strong>—</strong> · <span class="mono">—</span>
                </span>
              </span>
              <div class="debug-connect-actions">
                <span class="badge">—</span>
              </div>
            </div>

            <div class="debug-net-inspector-kpis net-device-card-kpis">
              <div class="debug-net-inspector-kpi">
                <span class="debug-net-inspector-kpi-label">Server &amp; Auth</span>
                <strong class="debug-net-inspector-kpi-val">—</strong>
              </div>
              <div class="debug-net-inspector-kpi">
                <span class="debug-net-inspector-kpi-label">Timer state</span>
                <strong class="debug-net-inspector-kpi-val" data-rh-kpi="gate-state">—</strong>
              </div>
              <div class="debug-net-inspector-kpi">
                <span class="debug-net-inspector-kpi-label">Clock sync</span>
                <strong class="debug-net-inspector-kpi-val mono" data-rh-kpi="clock">—</strong>
              </div>
              <div class="debug-net-inspector-kpi">
                <span class="debug-net-inspector-kpi-label">Engine received</span>
                <strong class="debug-net-inspector-kpi-val mono">—</strong>
              </div>
            </div>

            <div class="net-device-card-body">
              <div class="debug-subbox">
                <div class="debug-net-inspector-bars-wrap">
                  <div class="debug-subbar">
                    <span class="debug-chart-title">8-node receiver RSSI (0–255 scale)</span>
                    <span class="note">Yellow tick = Exit · Green tick = Enter</span>
                  </div>
                  <div class="debug-net-inspector-bars">${emptyBarsHtml}</div>
                </div>
              </div>
            </div>
          </div>
        </div>`;
      return;
    }

    timersHost.innerHTML = `
      <div style="display:flex;flex-direction:column;gap:14px">
        ${connectedSnaps
          .map((snap) => {
            const color = timerColor(this.store, snap.timerId);
            const engineRxHtml = fmtEngineReceivedHtml(engineRxForTimer(snap.timerId));
            const nodeCount = Math.max(1, Math.min(8, snap.nodeCount || 8));
            const rawSnapLbl = snap.label?.trim() || "";
            const snapLabel = rawSnapLbl
              ? /^rh(\d+)$/i.test(rawSnapLbl)
                ? `R${rawSnapLbl.slice(2)}`
                : rawSnapLbl
              : `R${Math.max(1, snap.timerId - 1)}`;
            const authBadge = !snap.connected
              ? `<span class="badge">Offline</span>`
              : !snap.authKnown
                ? `<span class="badge">Auth pending</span>`
                : snap.authOk
                  ? `<span class="badge badge-good">Auth OK</span>`
                  : `<span class="badge badge-warn" title="Sign in with admin credentials to tune frequencies and arm gates">Guest (Read-only)</span>`;
            const serverText = !snap.connected
              ? "—"
              : `${snap.serverVersion ? `v${snap.serverVersion}` : "Connected"}${snap.authKnown ? (snap.authOk ? " · Admin" : " · Guest") : ""}`;
            const gateText = !snap.connected ? "Offline" : snap.gateArmed ? "Armed" : "Standby";
            const clkText = !snap.connected
              ? "—"
              : snap.clockSynced
                ? `Synced (${Math.abs(snap.clockOffsetMs) < 0.5 ? "<1" : snap.clockOffsetMs.toFixed(1)} ms RTT)`
                : "Syncing…";

            const barsHtml = Array.from({ length: nodeCount }, (_, idx) => {
              const freq = snap.nodeFreqsMhz?.[idx] ?? 0;
              const active = freq > 0;
              const val = snap.slotRssi?.[idx] ?? 0;
              const crossing = Boolean(snap.crossingFlag?.[idx]);
              const valid = Boolean(active && snap.connected && val > 0);
              const widthPct = valid ? pctRssi(val) : 0;
              const enterLvl = snap.nodeEnterLevels?.[idx] || 95;
              const exitLvl = snap.nodeExitLevels?.[idx] || 70;
              const enterPct = pctRssi(enterLvl);
              const exitPct = pctRssi(exitLvl);
              const labelHtml = active
                ? `<span class="debug-ch-inline" style="background:#94a3b8"></span><strong>Node ${idx + 1}</strong> <span class="muted mono">${esc(formatHardwareFreq(freq))}</span>`
                : `<span class="debug-ch-inline" style="background:transparent;box-shadow:inset 0 0 0 1.5px #64748b"></span><strong>Node ${idx + 1}</strong> <span class="muted">Disabled</span>`;
              const isCross = Boolean(active && snap.connected && crossing);
              const valStr = !active
                ? ""
                : !snap.connected
                  ? "—"
                  : `${Math.round(val)}`;
              const isNumVal = Boolean(active && snap.connected);

              return `
                <div class="debug-net-inspector-bar-row net-node-bar-row ${active ? "" : "is-muted"}">
                  <span class="net-node-bar-label">${labelHtml}</span>
                  <div class="debug-bar-track" style="position:relative">
                    <span class="debug-bar-fill" data-rh-bar-fill="${idx}" style="width:${widthPct.toFixed(1)}%"></span>
                    ${
                      active
                        ? `<span class="net-bar-thresh-tick is-rh-exit" title="Exit threshold ${Math.round(exitLvl)}" style="left:${exitPct.toFixed(1)}%"></span>
                           <span class="net-bar-thresh-tick is-rh-enter" title="Enter threshold ${Math.round(enterLvl)}" style="left:${enterPct.toFixed(1)}%"></span>
                           <span class="net-node-crossing-tag mono" data-rh-bar-cross="${idx}" ${isCross ? "" : "hidden"}>${isCross ? `<span class="net-unit-desktop">CROSSING</span><span class="net-unit-mobile">XING</span>` : ""}</span>`
                        : ""
                    }
                  </div>
                  <span class="net-node-bar-val ${isNumVal ? "mono" : ""} ${isCross ? "is-crossing" : ""}" data-rh-bar-val="${idx}">${valStr}</span>
                </div>`;
            }).join("");

            return `
              <div class="card card-flush" data-rh-card="${snap.timerId}">
                <div class="net-device-card-head is-rh-net-card-head">
                  <span class="debug-led-status net-device-head-title">
                    <span class="timer-color-dot ${snap.connected ? "is-live" : "is-off"}" style="--c:${esc(color)}" title="${snap.connected ? "Connected" : "Disconnected"}"></span>
                    <span class="debug-head-note">
                      <strong>${esc(snapLabel)}</strong> · <span class="mono">${esc(snap.endpoint)}</span>
                    </span>
                  </span>
                  <div class="net-device-head-badges">
                    ${authBadge}
                    <span class="badge">${nodeCount} nodes</span>
                  </div>
                  <div class="net-device-head-btn">
                    <button class="btn net-conn-btn" type="button" data-action="rh-disconnect" data-timer-id="${snap.timerId}">
                      ${icons.plugOff(14)}<span>Disconnect</span>
                    </button>
                  </div>
                </div>

                <div class="debug-net-inspector-kpis net-device-card-kpis">
                  <div class="debug-net-inspector-kpi">
                    <span class="debug-net-inspector-kpi-label">Server &amp; Auth</span>
                    <strong class="debug-net-inspector-kpi-val">${esc(serverText)}</strong>
                  </div>
                  <div class="debug-net-inspector-kpi">
                    <span class="debug-net-inspector-kpi-label">Timer state</span>
                    <strong class="debug-net-inspector-kpi-val" data-rh-kpi="gate-state">${gateText}</strong>
                  </div>
                  <div class="debug-net-inspector-kpi">
                    <span class="debug-net-inspector-kpi-label">Clock sync</span>
                    <strong class="debug-net-inspector-kpi-val mono" data-rh-kpi="clock">${clkText}</strong>
                  </div>
                  <div class="debug-net-inspector-kpi">
                    <span class="debug-net-inspector-kpi-label">Engine received</span>
                    <strong class="debug-net-inspector-kpi-val mono" data-rh-kpi="engine-rx">${engineRxHtml}</strong>
                  </div>
                </div>

                <div class="net-device-card-body">
                  <div class="debug-subbox">
                    <div class="debug-net-inspector-bars-wrap">
                      <div class="debug-subbar">
                        <span class="debug-chart-title">${nodeCount}-node receiver RSSI (0–255 scale)</span>
                        <span class="note">Yellow tick = Exit · Green tick = Enter</span>
                      </div>
                      <div class="debug-net-inspector-bars">${barsHtml}</div>
                    </div>
                  </div>
                </div>
              </div>`;
          })
          .join("")}
      </div>`;
  }

  private async refreshRhUsbPorts(): Promise<void> {
    if (this.rhUsbRefreshing) return;
    this.rhUsbRefreshing = true;
    this.lastRhUsbConnSig = "";
    this.renderAll();
    try {
      this.rhUsbPorts = await sharedRHLink.listUSBPorts(this.store, this.rhUsbShowAllPorts);
      this.rhUsbLoadedOnce = true;
    } catch (err) {
      this.rhError = err instanceof Error ? err.message : String(err);
    } finally {
      this.rhUsbRefreshing = false;
      this.lastRhUsbConnSig = "";
      this.renderAll();
    }
  }

  private renderRotorHazardUSBView(): void {
    const timersHost = this.slot("rh-usb-timers");
    const snaps = sharedRHLink.snapshots(this.store).filter((s) => s.connected);
    const errText = this.rhError || sharedRHLink.errorMessage || "";
    this.patchNetConnSubbar(errText ? `<div class="sim-error-note">${esc(errText)}</div>` : "");

    const engineRxForTimer = (timerId: number): number => {
      const dt = this.store.detectedTimers.find((t) => t.timerId === timerId);
      const gate = this.store.nodes.find((g) => g.assignedTimerId === timerId);
      return Math.max(dt?.framesRxCount ?? 0, gate?.framesRxCount ?? 0);
    };

    const pctRssi = (val: number) => Math.max(0, Math.min(100, (val / 255) * 100));
    const structSig = JSON.stringify({
      snaps: snaps.map((s) => ({
        id: s.timerId,
        label: s.label,
        ep: s.portName || s.endpoint,
        baud: s.baudRate || 115200,
        api: s.apiLevel || 36,
        conn: s.connected,
        ver: s.serverVersion,
        nodes: s.nodeCount,
        freqs: s.nodeFreqsMhz ?? [],
        enters: s.nodeEnterLevels ?? [],
        exits: s.nodeExitLevels ?? [],
      })),
    });

    if (structSig === this.lastRhUsbTimersStructSig && snaps.length > 0) {
      for (const snap of snaps) {
        const card = timersHost.querySelector<HTMLElement>(`[data-rh-usb-card="${snap.timerId}"]`);
        if (!card) continue;
        const gateEl = card.querySelector<HTMLElement>('[data-rh-kpi="gate-state"]');
        const gateText = !snap.connected ? "Offline" : snap.gateArmed ? "Armed" : "Standby";
        if (gateEl && gateEl.textContent !== gateText) gateEl.textContent = gateText;

        const clkEl = card.querySelector<HTMLElement>('[data-rh-kpi="clock"]');
        const clkText = !snap.connected
          ? "—"
          : snap.clockSynced
            ? `Synced (${Math.abs(snap.clockOffsetMs) < 0.5 ? "<1" : snap.clockOffsetMs.toFixed(1)} ms RTT)`
            : "Syncing…";
        if (clkEl && clkEl.textContent !== clkText) clkEl.textContent = clkText;

        const rxEl = card.querySelector<HTMLElement>('[data-rh-kpi="engine-rx"]');
        const rxHtml = fmtEngineReceivedHtml(engineRxForTimer(snap.timerId));
        if (rxEl && rxEl.innerHTML !== rxHtml) rxEl.innerHTML = rxHtml;

        const nodeCount = Math.max(1, Math.min(8, snap.nodeCount || 8));
        for (let idx = 0; idx < nodeCount; idx++) {
          const freq = snap.nodeFreqsMhz?.[idx] ?? 0;
          const active = freq > 0;
          const val = snap.slotRssi?.[idx] ?? 0;
          const crossing = Boolean(snap.crossingFlag?.[idx]);
          const valid = Boolean(active && snap.connected && val > 0);
          const widthStr = `${(valid ? pctRssi(val) : 0).toFixed(1)}%`;
          const isCross = Boolean(active && snap.connected && crossing);
          const valStr = !active ? "" : !snap.connected ? "—" : `${Math.round(val)}`;
          const fillEl = card.querySelector<HTMLElement>(`[data-rh-bar-fill="${idx}"]`);
          if (fillEl && fillEl.style.width !== widthStr) fillEl.style.width = widthStr;
          const crossEl = card.querySelector<HTMLElement>(`[data-rh-bar-cross="${idx}"]`);
          if (crossEl) {
            const wantCrossHtml = isCross
              ? `<span class="net-unit-desktop">CROSSING</span><span class="net-unit-mobile">XING</span>`
              : "";
            if (crossEl.innerHTML !== wantCrossHtml) crossEl.innerHTML = wantCrossHtml;
            crossEl.hidden = !isCross;
          }
          const valEl = card.querySelector<HTMLElement>(`[data-rh-bar-val="${idx}"]`);
          if (valEl) {
            if (valEl.textContent !== valStr) valEl.textContent = valStr;
            valEl.classList.toggle("mono", Boolean(active && snap.connected));
            valEl.classList.toggle("is-crossing", isCross);
          }
        }
      }
      return;
    }

    this.lastRhUsbTimersStructSig = structSig;

    if (snaps.length === 0) {
      const emptyBarsHtml = Array.from({ length: 8 }, (_, idx) => `
        <div class="debug-net-inspector-bar-row net-node-bar-row is-muted">
          <span class="net-node-bar-label">
            <span class="debug-ch-inline" style="background:transparent;box-shadow:inset 0 0 0 1.5px #64748b"></span>
            <strong>Node ${idx + 1}</strong> <span class="muted mono">—</span>
          </span>
          <div class="debug-bar-track" style="position:relative">
            <span class="debug-bar-fill" data-rh-bar-fill="${idx}" style="width:0%"></span>
          </div>
          <span class="net-node-bar-val" data-rh-bar-val="${idx}">—</span>
        </div>`).join("");

      timersHost.innerHTML = `
        <div style="display:flex;flex-direction:column;gap:14px">
          <div class="card card-flush" data-rh-usb-card="0" data-empty-shell="1">
            <div class="net-device-card-head">
              <span class="debug-led-status">
                <span class="timer-color-dot is-off" title="Disconnected"></span>
                <span class="debug-head-note">
                  <strong>—</strong> · <span class="mono">—</span>
                </span>
              </span>
              <div class="debug-connect-actions">
                <span class="badge">—</span>
              </div>
            </div>

            <div class="debug-net-inspector-kpis net-device-card-kpis">
              <div class="debug-net-inspector-kpi">
                <span class="debug-net-inspector-kpi-label">Serial protocol</span>
                <strong class="debug-net-inspector-kpi-val mono">—</strong>
              </div>
              <div class="debug-net-inspector-kpi">
                <span class="debug-net-inspector-kpi-label">Timer state</span>
                <strong class="debug-net-inspector-kpi-val" data-rh-kpi="gate-state">—</strong>
              </div>
              <div class="debug-net-inspector-kpi">
                <span class="debug-net-inspector-kpi-label">Serial RTT</span>
                <strong class="debug-net-inspector-kpi-val mono" data-rh-kpi="clock">—</strong>
              </div>
              <div class="debug-net-inspector-kpi">
                <span class="debug-net-inspector-kpi-label">Engine received</span>
                <strong class="debug-net-inspector-kpi-val mono">—</strong>
              </div>
            </div>

            <div class="net-device-card-body">
              <div class="debug-subbox">
                <div class="debug-net-inspector-bars-wrap">
                  <div class="debug-subbar">
                    <span class="debug-chart-title">8-node receiver RSSI (0-255 scale)</span>
                    <span class="note">Yellow tick = Exit · Green tick = Enter</span>
                  </div>
                  <div class="debug-net-inspector-bars">${emptyBarsHtml}</div>
                </div>
              </div>
            </div>
          </div>
        </div>`;
      return;
    }

    timersHost.innerHTML = `
      <div style="display:flex;flex-direction:column;gap:14px">
        ${snaps
          .map((snap) => {
            const color = timerColor(this.store, snap.timerId);
            const engineRxHtml = fmtEngineReceivedHtml(engineRxForTimer(snap.timerId));
            const nodeCount = Math.max(1, Math.min(8, snap.nodeCount || 8));
            const rawSnapLbl = snap.label?.trim() || "";
            const snapLabel = rawSnapLbl
              ? /^rh(\d+)$/i.test(rawSnapLbl)
                ? `R${rawSnapLbl.slice(2)}`
                : rawSnapLbl
              : `R${Math.max(1, snap.timerId - 1)}`;
            const portStr = snap.portName || snap.endpoint;
            const apiLvl = snap.apiLevel || 36;
            const baudRate = snap.baudRate || 115200;
            const protoText = !snap.connected ? "—" : `API ${apiLvl} · ${baudRate} baud`;
            const gateText = !snap.connected ? "Offline" : snap.gateArmed ? "Armed" : "Standby";
            const clkText = !snap.connected
              ? "—"
              : snap.clockSynced
                ? `Synced (${Math.abs(snap.clockOffsetMs) < 0.5 ? "<1" : snap.clockOffsetMs.toFixed(1)} ms RTT)`
                : "Syncing…";

            const barsHtml = Array.from({ length: nodeCount }, (_, idx) => {
              const freq = snap.nodeFreqsMhz?.[idx] ?? 0;
              const active = freq > 0;
              const val = snap.slotRssi?.[idx] ?? 0;
              const crossing = Boolean(snap.crossingFlag?.[idx]);
              const valid = Boolean(active && snap.connected && val > 0);
              const widthPct = valid ? pctRssi(val) : 0;
              const enterLvl = snap.nodeEnterLevels?.[idx] || 95;
              const exitLvl = snap.nodeExitLevels?.[idx] || 70;
              const enterPct = pctRssi(enterLvl);
              const exitPct = pctRssi(exitLvl);
              const labelHtml = active
                ? `<span class="debug-ch-inline" style="background:#94a3b8"></span><strong>Node ${idx + 1}</strong> <span class="muted mono">${esc(formatHardwareFreq(freq))}</span>`
                : `<span class="debug-ch-inline" style="background:transparent;box-shadow:inset 0 0 0 1.5px #64748b"></span><strong>Node ${idx + 1}</strong> <span class="muted">Disabled</span>`;
              const isCross = Boolean(active && snap.connected && crossing);
              const valStr = !active ? "" : !snap.connected ? "-" : `${Math.round(val)}`;
              const isNumVal = Boolean(active && snap.connected);

              return `
                <div class="debug-net-inspector-bar-row net-node-bar-row ${active ? "" : "is-muted"}">
                  <span class="net-node-bar-label">${labelHtml}</span>
                  <div class="debug-bar-track" style="position:relative">
                    <span class="debug-bar-fill" data-rh-bar-fill="${idx}" style="width:${widthPct.toFixed(1)}%"></span>
                    ${
                      active
                        ? `<span class="net-bar-thresh-tick is-rh-exit" title="Exit threshold ${Math.round(exitLvl)}" style="left:${exitPct.toFixed(1)}%"></span>
                           <span class="net-bar-thresh-tick is-rh-enter" title="Enter threshold ${Math.round(enterLvl)}" style="left:${enterPct.toFixed(1)}%"></span>
                           <span class="net-node-crossing-tag mono" data-rh-bar-cross="${idx}" ${isCross ? "" : "hidden"}>${isCross ? `<span class="net-unit-desktop">CROSSING</span><span class="net-unit-mobile">XING</span>` : ""}</span>`
                        : ""
                    }
                  </div>
                  <span class="net-node-bar-val ${isNumVal ? "mono" : ""} ${isCross ? "is-crossing" : ""}" data-rh-bar-val="${idx}">${valStr}</span>
                </div>`;
            }).join("");

            return `
              <div class="card card-flush" data-rh-usb-card="${snap.timerId}">
                <div class="net-device-card-head is-rh-usb-card-head">
                  <span class="debug-led-status net-device-head-title">
                    <span class="timer-color-dot ${snap.connected ? "is-live" : "is-off"}" style="--c:${esc(color)}" title="${snap.connected ? "Connected" : "Disconnected"}"></span>
                    <span class="debug-head-note">
                      <strong>${esc(snapLabel)}</strong> · <span class="mono">${esc(portStr)}</span>
                    </span>
                  </span>
                  <div class="net-device-head-badges">
                    ${snap.connected ? `<span class="badge badge-good mono">API ${apiLvl}</span>` : `<span class="badge">Offline</span>`}
                    <span class="badge">${nodeCount} nodes</span>
                  </div>
                </div>

                <div class="debug-net-inspector-kpis net-device-card-kpis">
                  <div class="debug-net-inspector-kpi">
                    <span class="debug-net-inspector-kpi-label">Serial protocol</span>
                    <strong class="debug-net-inspector-kpi-val mono">${esc(protoText)}</strong>
                  </div>
                  <div class="debug-net-inspector-kpi">
                    <span class="debug-net-inspector-kpi-label">Timer state</span>
                    <strong class="debug-net-inspector-kpi-val" data-rh-kpi="gate-state">${gateText}</strong>
                  </div>
                  <div class="debug-net-inspector-kpi">
                    <span class="debug-net-inspector-kpi-label">Serial RTT</span>
                    <strong class="debug-net-inspector-kpi-val mono" data-rh-kpi="clock">${clkText}</strong>
                  </div>
                  <div class="debug-net-inspector-kpi">
                    <span class="debug-net-inspector-kpi-label">Engine received</span>
                    <strong class="debug-net-inspector-kpi-val mono" data-rh-kpi="engine-rx">${engineRxHtml}</strong>
                  </div>
                </div>

                <div class="net-device-card-body">
                  <div class="debug-subbox">
                    <div class="debug-net-inspector-bars-wrap">
                      <div class="debug-subbar">
                        <span class="debug-chart-title">${nodeCount}-node receiver RSSI (0-255 scale)</span>
                        <span class="note">Yellow tick = Exit · Green tick = Enter</span>
                      </div>
                      <div class="debug-net-inspector-bars">${barsHtml}</div>
                    </div>
                  </div>
                </div>
              </div>`;
          })
          .join("")}
      </div>`;
  }

  private renderFPVGateView(isUSBNet = false): void {
    const connHost = this.slot("fpvgate-connection");
    const timersHost = this.slot("fpvgate-timers");
    const timersIntro = this.el.querySelector<HTMLElement>('[data-slot="fpvgate-timers-intro"]');
    const introKey = isUSBNet ? "usbnet" : "net";
    if (timersIntro && timersIntro.dataset.introMode !== introKey) {
      timersIntro.dataset.introMode = introKey;
      timersIntro.classList.remove("has-intro-collapse");
      timersIntro.innerHTML = isUSBNet
        ? `<h2>FPVGate USB Net timer</h2><p>Live 10-bit C5 / RX5808 receiver RSSI readings (0-255 scale), dual Enter/Exit hysteresis thresholds, timer arming state, and microsecond clock sync over S3 USB-C.</p>`
        : `<h2>FPVGate Network timers</h2><p>Live 10-bit C5 / RX5808 receiver RSSI readings (0-255 scale), dual Enter/Exit hysteresis thresholds, timer arming state, and microsecond clock sync over Wi-Fi or Ethernet.</p>`;
      scanSettingsIntroCollapse(timersIntro);
    }

    const snaps = sharedFPVGateLink.snapshots(this.store);
    const errText = this.fpvgateError || sharedFPVGateLink.errorMessage || "";

    const activeEl = document.activeElement as HTMLElement | null;
    const focusedInsideConn = Boolean(
      activeEl && connHost.contains(activeEl) && activeEl.tagName === "INPUT"
    );

    this.patchNetConnSubbar(errText ? `<div class="sim-error-note">${esc(errText)}</div>` : "");

    if (!isUSBNet) {
      const connSig = JSON.stringify({
        busy: this.fpvgateBusy,
        host: this.fpvgateHost,
        port: this.fpvgatePort,
        connectedEndpoints: snaps.filter((s) => s.connected).map((s) => s.endpoint),
      });

      if (!focusedInsideConn && connSig !== this.lastFpvgateConnSig) {
        this.lastFpvgateConnSig = connSig;
        const disAttr = this.fpvgateBusy ? "disabled" : "";
        connHost.innerHTML = `
          <div class="net-conn-field is-ip">
            <input
              class="input mono net-conn-input"
              type="text"
              value="${esc(this.fpvgateHost)}"
              data-field="fpvgate-host"
              placeholder="192.168.4.1"
              aria-label="FPVGate Host IP"
              title="FPVGate S3 IP or hostname (192.168.4.1 Timer Wi-Fi AP, fpvgate.local, or router LAN IP)"
              ${disAttr}
            />
          </div>
          <div class="net-conn-field is-port-num">
            <input
              class="input mono net-conn-input"
              type="number"
              value="${this.fpvgatePort}"
              data-field="fpvgate-port"
              aria-label="FPVGate HTTP port"
              title="FPVGate HTTP port (default 80)"
              ${disAttr}
            />
          </div>`;
      }
    } else if (connHost.childElementCount > 0) {
      this.lastFpvgateConnSig = "";
      connHost.innerHTML = "";
    }

    const connectedSnaps = snaps.filter((s) => s.connected);
    const engineRxForTimer = (timerId: number): number => {
      const dt = this.store.detectedTimers.find((t) => t.timerId === timerId);
      const gate = this.store.nodes.find((g) => g.assignedTimerId === timerId);
      return Math.max(dt?.framesRxCount ?? 0, gate?.framesRxCount ?? 0);
    };
    const pctRssi = (val: number) => Math.max(0, Math.min(100, (val / 255) * 100));

    const structSig = JSON.stringify({
      snaps: connectedSnaps.map((s) => ({
        id: s.timerId,
        label: s.label,
        ep: s.endpoint,
        conn: s.connected,
        ver: s.firmwareVersion,
        board: s.board,
        rawMax: s.rawMax,
        schemaVer: s.schemaVersion ?? 0,
        wsConn: Boolean(s.wsConnected),
        sampleHz: s.sampleHz ?? 0,
        identifying: Boolean(s.identifying),
        mirror: s.mirrorRace,
        nodes: s.nodeCount,
        freqs: s.nodeFreqsMhz ?? [],
        enters: s.nodeEnterLevels ?? [],
        exits: s.nodeExitLevels ?? [],
      })),
    });

    if (structSig === this.lastFpvgateTimersStructSig && connectedSnaps.length > 0) {
      for (const snap of connectedSnaps) {
        const card = timersHost.querySelector<HTMLElement>(`[data-fpvgate-card="${snap.timerId}"]`);
        if (!card) continue;
        const gateEl = card.querySelector<HTMLElement>('[data-fpvgate-kpi="gate-state"]');
        const gateText = !snap.connected ? "Offline" : snap.gateArmed ? "Armed" : "Standby";
        if (gateEl && gateEl.textContent !== gateText) gateEl.textContent = gateText;

        const clkEl = card.querySelector<HTMLElement>('[data-fpvgate-kpi="clock"]');
        const clkText = !snap.connected
          ? "-"
          : snap.clockSynced
            ? `Synced (±${snap.clockSyncMs < 0.5 ? "<0.5" : snap.clockSyncMs.toFixed(1)} ms)`
            : "Syncing…";
        if (clkEl && clkEl.textContent !== clkText) clkEl.textContent = clkText;

        const rxEl = card.querySelector<HTMLElement>('[data-fpvgate-kpi="engine-rx"]');
        const rxHtml = fmtEngineReceivedHtml(engineRxForTimer(snap.timerId));
        if (rxEl && rxEl.innerHTML !== rxHtml) rxEl.innerHTML = rxHtml;

        const nodeCount = Math.max(1, Math.min(8, snap.nodeCount || 8));
        for (let idx = 0; idx < nodeCount; idx++) {
          const freq = snap.nodeFreqsMhz?.[idx] ?? 0;
          const active = freq > 0;
          const val = snap.slotRssi?.[idx] ?? 0;
          const crossing = Boolean(snap.crossingFlag?.[idx]);
          const valid = Boolean(active && snap.connected && val > 0);
          const widthStr = `${(valid ? pctRssi(val) : 0).toFixed(1)}%`;
          const isCross = Boolean(active && snap.connected && crossing);
          const valStr = !active ? "" : !snap.connected ? "-" : `${Math.round(val)}`;
          const fillEl = card.querySelector<HTMLElement>(`[data-fpvgate-bar-fill="${idx}"]`);
          if (fillEl && fillEl.style.width !== widthStr) fillEl.style.width = widthStr;
          const crossEl = card.querySelector<HTMLElement>(`[data-fpvgate-bar-cross="${idx}"]`);
          if (crossEl) {
            const wantCrossHtml = isCross
              ? `<span class="net-unit-desktop">CROSSING</span><span class="net-unit-mobile">XING</span>`
              : "";
            if (crossEl.innerHTML !== wantCrossHtml) crossEl.innerHTML = wantCrossHtml;
            crossEl.hidden = !isCross;
          }
          const valEl = card.querySelector<HTMLElement>(`[data-fpvgate-bar-val="${idx}"]`);
          if (valEl) {
            if (valEl.textContent !== valStr) valEl.textContent = valStr;
            valEl.classList.toggle("mono", Boolean(active && snap.connected));
            valEl.classList.toggle("is-crossing", isCross);
          }
        }
      }
      return;
    }

    this.lastFpvgateTimersStructSig = structSig;

    if (connectedSnaps.length === 0) {
      const emptyBarsHtml = Array.from({ length: 8 }, (_, idx) => `
        <div class="debug-net-inspector-bar-row net-node-bar-row is-muted">
          <span class="net-node-bar-label">
            <span class="debug-ch-inline" style="background:transparent;box-shadow:inset 0 0 0 1.5px #64748b"></span>
            <strong>Node ${idx + 1}</strong> <span class="muted mono">-</span>
          </span>
          <div class="debug-bar-track" style="position:relative">
            <span class="debug-bar-fill" data-fpvgate-bar-fill="${idx}" style="width:0%"></span>
          </div>
          <span class="net-node-bar-val" data-fpvgate-bar-val="${idx}">-</span>
        </div>`).join("");

      timersHost.innerHTML = `
        <div style="display:flex;flex-direction:column;gap:14px">
          <div class="card card-flush" data-fpvgate-card="0" data-empty-shell="1">
            <div class="net-device-card-head">
              <span class="debug-led-status">
                <span class="timer-color-dot is-off" title="Disconnected"></span>
                <span class="debug-head-note">
                  <strong>-</strong> · <span class="mono">-</span>
                </span>
              </span>
              <div class="debug-connect-actions">
                <span class="badge">-</span>
              </div>
            </div>
            <div class="debug-net-inspector-kpis net-device-card-kpis">
              <div class="debug-net-inspector-kpi">
                <span class="debug-net-inspector-kpi-label">Board &amp; Firmware</span>
                <strong class="debug-net-inspector-kpi-val">-</strong>
              </div>
              <div class="debug-net-inspector-kpi">
                <span class="debug-net-inspector-kpi-label">Timer state</span>
                <strong class="debug-net-inspector-kpi-val" data-fpvgate-kpi="gate-state">-</strong>
              </div>
              <div class="debug-net-inspector-kpi">
                <span class="debug-net-inspector-kpi-label">Clock sync</span>
                <strong class="debug-net-inspector-kpi-val mono" data-fpvgate-kpi="clock">-</strong>
              </div>
              <div class="debug-net-inspector-kpi">
                <span class="debug-net-inspector-kpi-label">Engine received</span>
                <strong class="debug-net-inspector-kpi-val mono">-</strong>
              </div>
            </div>
            <div class="net-device-card-body">
              <div class="debug-subbox">
                <div class="debug-net-inspector-bars-wrap">
                  <div class="debug-subbar">
                    <span class="debug-chart-title">8-node receiver RSSI (0-255 scale)</span>
                    <span class="note">Yellow tick = Exit · Green tick = Enter</span>
                  </div>
                  <div class="debug-net-inspector-bars">${emptyBarsHtml}</div>
                </div>
              </div>
            </div>
          </div>
        </div>`;
      return;
    }

    timersHost.innerHTML = `
      <div style="display:flex;flex-direction:column;gap:14px">
        ${connectedSnaps
          .map((snap) => {
            const color = timerColor(this.store, snap.timerId);
            const engineRxHtml = fmtEngineReceivedHtml(engineRxForTimer(snap.timerId));
            const nodeCount = Math.max(1, Math.min(8, snap.nodeCount || 8));
            const snapLabel = snap.label?.trim() || `F${Math.max(1, snap.timerId - 1)}`;
            const isC5 = (snap.rawMax ?? 0) >= 1023 || snap.radio === 2 || nodeCount > 1;
            const rxBadge = isC5
              ? `<span class="badge badge-good">10-bit C5 · ${nodeCount} nodes</span>`
              : `<span class="badge">RX5808 · 1 node</span>`;
            const isV1 = Boolean((snap.schemaVersion ?? 0) >= 1 || snap.wsConnected || (snap.apiLevel ?? 0) >= 3);
            const wsBadge = snap.wsConnected
              ? `<span class="badge badge-good" title="FPVGate Timing API v1 WebSocket (/api/v1/ws)">WS v1${snap.sampleHz ? ` · ${snap.sampleHz} Hz` : ""}</span>`
              : isV1
                ? `<span class="badge" title="FPVGate Timing API v1 (/api/v1/*)">API v1${snap.sampleHz ? ` · ${snap.sampleHz} Hz` : ""}</span>`
                : "";
            const canIdentify =
              isV1 ||
              (Array.isArray(snap.capabilities) && snap.capabilities.some((c) => c.toLowerCase() === "identify"));
            const identifyBtn = canIdentify
              ? `<button
                      type="button"
                      class="btn btn-ghost btn-xs ${snap.identifying ? "btn-armed" : ""}"
                      data-action="fpvgate-identify"
                      data-timer-id="${snap.timerId}"
                      data-identifying="${snap.identifying ? "1" : "0"}"
                      title="Pulse this FPVGate timer's LEDs and chirp its buzzer for 15 seconds"
                    >${snap.identifying ? "Identifying…" : "Identify"}</button>`
              : "";
            const fwClean = (snap.firmwareVersion ?? "").replace(/^v/i, "");
            const boardText = !snap.connected
              ? "-"
              : `${snap.board || "FPVGate S3"}${fwClean ? ` · v${fwClean}` : ""}`;
            const gateText = !snap.connected ? "Offline" : snap.gateArmed ? "Armed" : "Standby";
            const clkText = !snap.connected
              ? "-"
              : snap.clockSynced
                ? `Synced (±${snap.clockSyncMs < 0.5 ? "<0.5" : snap.clockSyncMs.toFixed(1)} ms)`
                : "Syncing…";

            const barsHtml = Array.from({ length: nodeCount }, (_, idx) => {
              const freq = snap.nodeFreqsMhz?.[idx] ?? 0;
              const active = freq > 0;
              const val = snap.slotRssi?.[idx] ?? 0;
              const crossing = Boolean(snap.crossingFlag?.[idx]);
              const valid = Boolean(active && snap.connected && val > 0);
              const widthPct = valid ? pctRssi(val) : 0;
              const enterLvl = snap.nodeEnterLevels?.[idx] || 120;
              const exitLvl = snap.nodeExitLevels?.[idx] || 92;
              const enterPct = pctRssi(enterLvl);
              const exitPct = pctRssi(exitLvl);
              const labelHtml = active
                ? `<span class="debug-ch-inline" style="background:#94a3b8"></span><strong>Node ${idx + 1}</strong> <span class="muted mono">${esc(formatHardwareFreq(freq))}</span>`
                : `<span class="debug-ch-inline" style="background:transparent;box-shadow:inset 0 0 0 1.5px #64748b"></span><strong>Node ${idx + 1}</strong> <span class="muted">Disabled</span>`;
              const isCross = Boolean(active && snap.connected && crossing);
              const valStr = !active ? "" : !snap.connected ? "-" : `${Math.round(val)}`;
              const isNumVal = Boolean(active && snap.connected);

              return `
                <div class="debug-net-inspector-bar-row net-node-bar-row ${active ? "" : "is-muted"}">
                  <span class="net-node-bar-label">${labelHtml}</span>
                  <div class="debug-bar-track" style="position:relative">
                    <span class="debug-bar-fill" data-fpvgate-bar-fill="${idx}" style="width:${widthPct.toFixed(1)}%"></span>
                    ${
                      active
                        ? `<span class="net-bar-thresh-tick is-rh-exit" title="Exit threshold ${Math.round(exitLvl)}" style="left:${exitPct.toFixed(1)}%"></span>
                           <span class="net-bar-thresh-tick is-rh-enter" title="Enter threshold ${Math.round(enterLvl)}" style="left:${enterPct.toFixed(1)}%"></span>
                           <span class="net-node-crossing-tag mono" data-fpvgate-bar-cross="${idx}" ${isCross ? "" : "hidden"}>${isCross ? `<span class="net-unit-desktop">CROSSING</span><span class="net-unit-mobile">XING</span>` : ""}</span>`
                        : ""
                    }
                  </div>
                  <span class="net-node-bar-val ${isNumVal ? "mono" : ""} ${isCross ? "is-crossing" : ""}" data-fpvgate-bar-val="${idx}">${valStr}</span>
                </div>`;
            }).join("");

            const displayEndpoint =
              isUSBNet || snap.transport === "usbnet" ? "USB Net" : snap.endpoint;

            return `
              <div class="card card-flush" data-fpvgate-card="${snap.timerId}">
                <div class="net-device-card-head is-rh-net-card-head">
                  <span class="debug-led-status net-device-head-title">
                    <span class="timer-color-dot ${snap.connected ? "is-live" : "is-off"}" style="--c:${esc(color)}" title="${snap.connected ? "Connected" : "Disconnected"}"></span>
                    <span class="debug-head-note">
                      <strong>${esc(snapLabel)}</strong> · <span class="mono">${esc(displayEndpoint)}</span>
                    </span>
                  </span>
                  <div class="net-device-head-badges">
                    ${rxBadge}
                    ${wsBadge}
                    <button
                      type="button"
                      class="btn btn-ghost btn-xs"
                      data-action="fpvgate-toggle-mirror"
                      data-timer-id="${snap.timerId}"
                      data-mirror="${snap.mirrorRace ? "1" : "0"}"
                      title="Mirror SlapRF race start/stop to this FPVGate S3's built-in LEDs, speaker, and LCD"
                    >${snap.mirrorRace ? "Timer LED/Audio: On" : "Timer LED/Audio: Off"}</button>
                    ${identifyBtn}
                    <button
                      type="button"
                      class="btn btn-ghost btn-xs"
                      data-action="fpvgate-test-pass"
                      data-timer-id="${snap.timerId}"
                      title="${isV1 ? "Send a synthetic pass on Slot 1 (/api/v1/passes/test)" : "Send a test pass on Node 1 (/api/rh/testPass)"}"
                    >Test pass</button>
                  </div>
                  <div class="net-device-head-btn">
                    <button class="btn net-conn-btn" type="button" data-action="fpvgate-disconnect" data-timer-id="${snap.timerId}">
                      ${icons.plugOff(14)}<span>Disconnect</span>
                    </button>
                  </div>
                </div>

                <div class="debug-net-inspector-kpis net-device-card-kpis">
                  <div class="debug-net-inspector-kpi">
                    <span class="debug-net-inspector-kpi-label">Board &amp; Firmware</span>
                    <strong class="debug-net-inspector-kpi-val">${esc(boardText)}</strong>
                  </div>
                  <div class="debug-net-inspector-kpi">
                    <span class="debug-net-inspector-kpi-label">Timer state</span>
                    <strong class="debug-net-inspector-kpi-val" data-fpvgate-kpi="gate-state">${gateText}</strong>
                  </div>
                  <div class="debug-net-inspector-kpi">
                    <span class="debug-net-inspector-kpi-label">Clock sync</span>
                    <strong class="debug-net-inspector-kpi-val mono" data-fpvgate-kpi="clock">${clkText}</strong>
                  </div>
                  <div class="debug-net-inspector-kpi">
                    <span class="debug-net-inspector-kpi-label">Engine received</span>
                    <strong class="debug-net-inspector-kpi-val mono" data-fpvgate-kpi="engine-rx">${engineRxHtml}</strong>
                  </div>
                </div>

                <div class="net-device-card-body">
                  <div class="debug-subbox">
                    <div class="debug-net-inspector-bars-wrap">
                      <div class="debug-subbar">
                        <span class="debug-chart-title">${nodeCount}-node receiver RSSI (0-255 scale${isC5 ? " · 10-bit C5" : ""})</span>
                        <span class="note">Yellow tick = Exit · Green tick = Enter</span>
                      </div>
                      <div class="debug-net-inspector-bars">${barsHtml}</div>
                    </div>
                  </div>
                </div>
              </div>`;
          })
          .join("")}
      </div>`;
  }

  private renderFPVGateUSBView(): void {
    const timersHost = this.slot("fpvgate-usb-timers");
    const snaps = sharedFPVGateLink.snapshots(this.store).filter((s) => s.connected);
    const errText = this.fpvgateError || sharedFPVGateLink.errorMessage || "";
    this.patchNetConnSubbar(errText ? `<div class="sim-error-note">${esc(errText)}</div>` : "");

    const engineRxForTimer = (timerId: number): number => {
      const dt = this.store.detectedTimers.find((t) => t.timerId === timerId);
      const gate = this.store.nodes.find((g) => g.assignedTimerId === timerId);
      return Math.max(dt?.framesRxCount ?? 0, gate?.framesRxCount ?? 0);
    };
    const pctRssi = (val: number) => Math.max(0, Math.min(100, (val / 255) * 100));
    const structSig = JSON.stringify({
      snaps: snaps.map((s) => ({
        id: s.timerId,
        label: s.label,
        ep: s.portName || s.endpoint,
        baud: s.baudRate || 115200,
        api: s.apiLevel || 36,
        conn: s.connected,
        ver: s.firmwareVersion,
        nodes: s.nodeCount,
        freqs: s.nodeFreqsMhz ?? [],
        enters: s.nodeEnterLevels ?? [],
        exits: s.nodeExitLevels ?? [],
      })),
    });

    if (structSig === this.lastFpvgateUsbTimersStructSig && snaps.length > 0) {
      for (const snap of snaps) {
        const card = timersHost.querySelector<HTMLElement>(`[data-fpvgate-usb-card="${snap.timerId}"]`);
        if (!card) continue;
        const gateEl = card.querySelector<HTMLElement>('[data-fpvgate-kpi="gate-state"]');
        const gateText = !snap.connected ? "Offline" : snap.gateArmed ? "Armed" : "Standby";
        if (gateEl && gateEl.textContent !== gateText) gateEl.textContent = gateText;

        const clkEl = card.querySelector<HTMLElement>('[data-fpvgate-kpi="clock"]');
        const clkText = !snap.connected
          ? "-"
          : snap.clockSynced
            ? `Synced (${Math.abs(snap.clockSyncMs) < 0.5 ? "<1" : snap.clockSyncMs.toFixed(1)} ms RTT)`
            : "Syncing…";
        if (clkEl && clkEl.textContent !== clkText) clkEl.textContent = clkText;

        const rxEl = card.querySelector<HTMLElement>('[data-fpvgate-kpi="engine-rx"]');
        const rxHtml = fmtEngineReceivedHtml(engineRxForTimer(snap.timerId));
        if (rxEl && rxEl.innerHTML !== rxHtml) rxEl.innerHTML = rxHtml;

        const nodeCount = Math.max(1, Math.min(8, snap.nodeCount || 8));
        for (let idx = 0; idx < nodeCount; idx++) {
          const freq = snap.nodeFreqsMhz?.[idx] ?? 0;
          const active = freq > 0;
          const val = snap.slotRssi?.[idx] ?? 0;
          const crossing = Boolean(snap.crossingFlag?.[idx]);
          const valid = Boolean(active && snap.connected && val > 0);
          const widthStr = `${(valid ? pctRssi(val) : 0).toFixed(1)}%`;
          const isCross = Boolean(active && snap.connected && crossing);
          const valStr = !active ? "" : !snap.connected ? "-" : `${Math.round(val)}`;
          const fillEl = card.querySelector<HTMLElement>(`[data-fpvgate-bar-fill="${idx}"]`);
          if (fillEl && fillEl.style.width !== widthStr) fillEl.style.width = widthStr;
          const crossEl = card.querySelector<HTMLElement>(`[data-fpvgate-bar-cross="${idx}"]`);
          if (crossEl) {
            const wantCrossHtml = isCross
              ? `<span class="net-unit-desktop">CROSSING</span><span class="net-unit-mobile">XING</span>`
              : "";
            if (crossEl.innerHTML !== wantCrossHtml) crossEl.innerHTML = wantCrossHtml;
            crossEl.hidden = !isCross;
          }
          const valEl = card.querySelector<HTMLElement>(`[data-fpvgate-bar-val="${idx}"]`);
          if (valEl) {
            if (valEl.textContent !== valStr) valEl.textContent = valStr;
            valEl.classList.toggle("mono", Boolean(active && snap.connected));
            valEl.classList.toggle("is-crossing", isCross);
          }
        }
      }
      return;
    }

    this.lastFpvgateUsbTimersStructSig = structSig;

    if (snaps.length === 0) {
      const emptyBarsHtml = Array.from({ length: 8 }, (_, idx) => `
        <div class="debug-net-inspector-bar-row net-node-bar-row is-muted">
          <span class="net-node-bar-label">
            <span class="debug-ch-inline" style="background:transparent;box-shadow:inset 0 0 0 1.5px #64748b"></span>
            <strong>Node ${idx + 1}</strong> <span class="muted mono">-</span>
          </span>
          <div class="debug-bar-track" style="position:relative">
            <span class="debug-bar-fill" data-fpvgate-bar-fill="${idx}" style="width:0%"></span>
          </div>
          <span class="net-node-bar-val" data-fpvgate-bar-val="${idx}">-</span>
        </div>`).join("");

      timersHost.innerHTML = `
        <div style="display:flex;flex-direction:column;gap:14px">
          <div class="card card-flush" data-fpvgate-usb-card="0" data-empty-shell="1">
            <div class="net-device-card-head">
              <span class="debug-led-status">
                <span class="timer-color-dot is-off" title="Disconnected"></span>
                <span class="debug-head-note">
                  <strong>-</strong> · <span class="mono">-</span>
                </span>
              </span>
              <div class="debug-connect-actions">
                <span class="badge">-</span>
              </div>
            </div>
            <div class="debug-net-inspector-kpis net-device-card-kpis">
              <div class="debug-net-inspector-kpi">
                <span class="debug-net-inspector-kpi-label">Serial protocol</span>
                <strong class="debug-net-inspector-kpi-val mono">-</strong>
              </div>
              <div class="debug-net-inspector-kpi">
                <span class="debug-net-inspector-kpi-label">Timer state</span>
                <strong class="debug-net-inspector-kpi-val" data-fpvgate-kpi="gate-state">-</strong>
              </div>
              <div class="debug-net-inspector-kpi">
                <span class="debug-net-inspector-kpi-label">Serial RTT</span>
                <strong class="debug-net-inspector-kpi-val mono" data-fpvgate-kpi="clock">-</strong>
              </div>
              <div class="debug-net-inspector-kpi">
                <span class="debug-net-inspector-kpi-label">Engine received</span>
                <strong class="debug-net-inspector-kpi-val mono">-</strong>
              </div>
            </div>
            <div class="net-device-card-body">
              <div class="debug-subbox">
                <div class="debug-net-inspector-bars-wrap">
                  <div class="debug-subbar">
                    <span class="debug-chart-title">8-node receiver RSSI (0-255 scale)</span>
                    <span class="note">Yellow tick = Exit · Green tick = Enter</span>
                  </div>
                  <div class="debug-net-inspector-bars">${emptyBarsHtml}</div>
                </div>
              </div>
            </div>
          </div>
        </div>`;
      return;
    }

    timersHost.innerHTML = `
      <div style="display:flex;flex-direction:column;gap:14px">
        ${snaps
          .map((snap) => {
            const color = timerColor(this.store, snap.timerId);
            const engineRxHtml = fmtEngineReceivedHtml(engineRxForTimer(snap.timerId));
            const nodeCount = Math.max(1, Math.min(8, snap.nodeCount || 8));
            const snapLabel = snap.label?.trim() || `F${Math.max(1, snap.timerId - 1)}`;
            const portStr = snap.portName || snap.endpoint;
            const apiLvl = snap.apiLevel || 36;
            const baudRate = snap.baudRate || 115200;
            const protoText = !snap.connected ? "-" : `C5MK · API ${apiLvl} · ${baudRate} baud`;
            const gateText = !snap.connected ? "Offline" : snap.gateArmed ? "Armed" : "Standby";
            const clkText = !snap.connected
              ? "-"
              : snap.clockSynced
                ? `Synced (${Math.abs(snap.clockSyncMs) < 0.5 ? "<1" : snap.clockSyncMs.toFixed(1)} ms RTT)`
                : "Syncing…";

            const barsHtml = Array.from({ length: nodeCount }, (_, idx) => {
              const freq = snap.nodeFreqsMhz?.[idx] ?? 0;
              const active = freq > 0;
              const val = snap.slotRssi?.[idx] ?? 0;
              const crossing = Boolean(snap.crossingFlag?.[idx]);
              const valid = Boolean(active && snap.connected && val > 0);
              const widthPct = valid ? pctRssi(val) : 0;
              const enterLvl = snap.nodeEnterLevels?.[idx] || 120;
              const exitLvl = snap.nodeExitLevels?.[idx] || 92;
              const enterPct = pctRssi(enterLvl);
              const exitPct = pctRssi(exitLvl);
              const labelHtml = active
                ? `<span class="debug-ch-inline" style="background:#94a3b8"></span><strong>Node ${idx + 1}</strong> <span class="muted mono">${esc(formatHardwareFreq(freq))}</span>`
                : `<span class="debug-ch-inline" style="background:transparent;box-shadow:inset 0 0 0 1.5px #64748b"></span><strong>Node ${idx + 1}</strong> <span class="muted">Disabled</span>`;
              const isCross = Boolean(active && snap.connected && crossing);
              const valStr = !active ? "" : !snap.connected ? "-" : `${Math.round(val)}`;
              const isNumVal = Boolean(active && snap.connected);

              return `
                <div class="debug-net-inspector-bar-row net-node-bar-row ${active ? "" : "is-muted"}">
                  <span class="net-node-bar-label">${labelHtml}</span>
                  <div class="debug-bar-track" style="position:relative">
                    <span class="debug-bar-fill" data-fpvgate-bar-fill="${idx}" style="width:${widthPct.toFixed(1)}%"></span>
                    ${
                      active
                        ? `<span class="net-bar-thresh-tick is-rh-exit" title="Exit threshold ${Math.round(exitLvl)}" style="left:${exitPct.toFixed(1)}%"></span>
                           <span class="net-bar-thresh-tick is-rh-enter" title="Enter threshold ${Math.round(enterLvl)}" style="left:${enterPct.toFixed(1)}%"></span>
                           <span class="net-node-crossing-tag mono" data-fpvgate-bar-cross="${idx}" ${isCross ? "" : "hidden"}>${isCross ? `<span class="net-unit-desktop">CROSSING</span><span class="net-unit-mobile">XING</span>` : ""}</span>`
                        : ""
                    }
                  </div>
                  <span class="net-node-bar-val ${isNumVal ? "mono" : ""} ${isCross ? "is-crossing" : ""}" data-fpvgate-bar-val="${idx}">${valStr}</span>
                </div>`;
            }).join("");

            return `
              <div class="card card-flush" data-fpvgate-usb-card="${snap.timerId}">
                <div class="net-device-card-head is-rh-net-card-head">
                  <span class="debug-led-status net-device-head-title">
                    <span class="timer-color-dot ${snap.connected ? "is-live" : "is-off"}" style="--c:${esc(color)}" title="${snap.connected ? "Connected" : "Disconnected"}"></span>
                    <span class="debug-head-note">
                      <strong>${esc(snapLabel)}</strong> · <span class="mono">${esc(portStr)}</span>
                    </span>
                  </span>
                  <div class="net-device-head-badges">
                    <span class="badge badge-good">Connected</span>
                    <span class="badge">${nodeCount} nodes</span>
                  </div>
                  <div class="net-device-head-btn">
                    <button class="btn net-conn-btn" type="button" data-action="fpvgate-disconnect" data-timer-id="${snap.timerId}">
                      ${icons.plugOff(14)}<span>Disconnect</span>
                    </button>
                  </div>
                </div>
                <div class="debug-net-inspector-kpis net-device-card-kpis">
                  <div class="debug-net-inspector-kpi">
                    <span class="debug-net-inspector-kpi-label">Serial protocol</span>
                    <strong class="debug-net-inspector-kpi-val mono">${esc(protoText)}</strong>
                  </div>
                  <div class="debug-net-inspector-kpi">
                    <span class="debug-net-inspector-kpi-label">Timer state</span>
                    <strong class="debug-net-inspector-kpi-val" data-fpvgate-kpi="gate-state">${gateText}</strong>
                  </div>
                  <div class="debug-net-inspector-kpi">
                    <span class="debug-net-inspector-kpi-label">Serial RTT</span>
                    <strong class="debug-net-inspector-kpi-val mono" data-fpvgate-kpi="clock">${clkText}</strong>
                  </div>
                  <div class="debug-net-inspector-kpi">
                    <span class="debug-net-inspector-kpi-label">Engine received</span>
                    <strong class="debug-net-inspector-kpi-val mono" data-fpvgate-kpi="engine-rx">${engineRxHtml}</strong>
                  </div>
                </div>
                <div class="net-device-card-body">
                  <div class="debug-subbox">
                    <div class="debug-net-inspector-bars-wrap">
                      <div class="debug-subbar">
                        <span class="debug-chart-title">${nodeCount}-node receiver RSSI (0-255 scale)</span>
                        <span class="note">Yellow tick = Exit · Green tick = Enter</span>
                      </div>
                      <div class="debug-net-inspector-bars">${barsHtml}</div>
                    </div>
                  </div>
                </div>
              </div>`;
          })
          .join("")}
      </div>`;
  }

  private renderSpokeNodeCard(sp: TopologySpokeInfo, isSelected: boolean): string {
    const slotNum = sp.slot;
    if (!sp.populated) {
      return `
        <button type="button" class="debug-topo-node is-spoke is-empty is-inactive-link ${isSelected ? "is-selected" : ""}" data-action="select-topology-slot" data-slot-num="${slotNum}" aria-pressed="${isSelected}" title="TDMA Slot ${slotNum} (Empty) · click to view slot details">
          <div class="debug-topo-node-head">
            <span class="debug-topo-slot-tag">Slot ${slotNum} · Spoke</span>
            <span class="badge">Empty</span>
          </div>
        </button>`;
    }

    const active = sp.espNowActive;
    const dotClass = active ? "is-spoke" : sp.inHubStatus ? "is-warn" : "";
    const stateBadgeClass = active ? "badge-good" : sp.inHubStatus ? "badge-warn" : "";
    const stateBadgeText = active ? "ESP-NOW Active" : sp.viaUsb ? "USB-C" : sp.inHubStatus ? "Stale" : "Inactive";
    const cardStatusText = active
      ? sp.viaUsb
        ? "Synced via USB-C"
        : "Streaming telemetry"
      : sp.viaUsb
        ? "Connected via USB-C"
        : sp.inHubStatus
          ? "No recent frames"
          : "Inactive · not joined";

    return `
      <button type="button" class="debug-topo-node is-spoke is-populated ${active ? "is-active-link" : "is-inactive-link"} ${isSelected ? "is-selected" : ""}" data-action="select-topology-slot" data-slot-num="${slotNum}" aria-pressed="${isSelected}" title="Click to inspect ${esc(sp.label)} (TDMA Slot ${slotNum})">
        <div class="debug-topo-node-head">
          <span class="debug-topo-slot-tag">Slot ${slotNum} · Spoke${sp.viaUsb ? " · USB" : ""}</span>
          <span class="badge ${stateBadgeClass}">${stateBadgeText}</span>
        </div>
        <div class="debug-topo-node-main">
          <span class="status-dot ${dotClass}"></span>
          <strong class="debug-topo-node-label">${esc(sp.label)}</strong>
          <span class="badge mono">${esc(sp.fp)}</span>
        </div>
        <div class="debug-topo-node-foot">
          <span>${esc(cardStatusText)}</span>
          <span class="mono">${esc(sp.fw)}</span>
        </div>
      </button>`;
  }

  private renderTopologySection(hub: TopologyHubInfo, spokes: Map<number, TopologySpokeInfo>, selectedSlot: number): void {
    const s = this.activeStatus();
    const populatedSpokes = [...spokes.values()].filter((sp) => sp.populated);
    const activeSpokes = populatedSpokes.filter((sp) => sp.espNowActive);
    const tiedCount = populatedSpokes.length;
    const activeCount = activeSpokes.length;

    let topLed = "";
    let topText = "";
    if (s && s.role === 1) {
      topLed = s.emergencyMode ? "is-emergency" : tiedCount > 0 && activeCount === 0 ? "is-warn" : "is-up";
      topText = s.emergencyMode
        ? `${esc(hub.label)} · Hub (Slot 1) · Emergency mode active (2.4 GHz beacon paused)`
        : `${esc(hub.label)} · Hub (Slot 1) · ${activeCount}/${tiedCount} child Spoke${tiedCount === 1 ? "" : "s"} active on 2.4 GHz Ch ${hub.ch}`;
    } else if (s && s.role === 2) {
      const ownSpoke = spokes.get(s.slot >= 2 ? s.slot : 2);
      topLed = s.emergencyMode ? "is-emergency" : "is-spoke";
      topText = s.emergencyMode
        ? `${esc(s.label || "T1")} · Spoke · Emergency mode active`
        : ownSpoke?.espNowActive
          ? `${esc(s.label || "T1")} · Spoke (Slot ${s.slot}) · Synced to Hub ${esc(hub.label)} on 2.4 GHz Ch ${hub.ch}`
          : `${esc(s.label || "T1")} · Spoke · Searching for Hub sync beacon on 2.4 GHz…`;
    } else if (hub.populated || tiedCount > 0) {
      topLed = activeCount > 0 ? "is-up" : "";
      topText = `Offline preview · click Connect in the top bar for live 2.4 GHz ESP-NOW telemetry`;
    } else {
      topLed = "";
      topText = `Off · click Connect in the top bar to inspect the 2.4 GHz Hub & Spoke topology`;
    }

    const leftSlots = [2, 3, 4].map((n) => spokes.get(n)!);
    const rightSlots = [5, 6, 7].map((n) => spokes.get(n)!);

    const leftCardsHtml = leftSlots.map((sp) => this.renderSpokeNodeCard(sp, selectedSlot === sp.slot)).join("");
    const rightCardsHtml = rightSlots.map((sp) => this.renderSpokeNodeCard(sp, selectedSlot === sp.slot)).join("");

    const leftPaths = [
      { slot: 2, y: 40, d: "M 0 40 C 52 40, 48 120, 100 120" },
      { slot: 3, y: 120, d: "M 0 120 L 100 120" },
      { slot: 4, y: 200, d: "M 0 200 C 52 200, 48 120, 100 120" },
    ]
      .map(({ slot, y, d }) => {
        const sp = spokes.get(slot)!;
        const cls = sp.espNowActive ? "is-active" : sp.populated ? "is-populated" : "is-empty";
        const sel = selectedSlot === slot ? "is-selected" : "";
        return `
          <path class="debug-topo-link ${cls} ${sel}" d="${d}" vector-effect="non-scaling-stroke" />
          <circle class="debug-topo-joint ${cls} ${sel}" cx="3" cy="${y}" r="3.2" />`;
      })
      .join("");

    const rightPaths = [
      { slot: 5, y: 40, d: "M 0 120 C 52 120, 48 40, 100 40" },
      { slot: 6, y: 120, d: "M 0 120 L 100 120" },
      { slot: 7, y: 200, d: "M 0 120 C 52 120, 48 200, 100 200" },
    ]
      .map(({ slot, y, d }) => {
        const sp = spokes.get(slot)!;
        const cls = sp.espNowActive ? "is-active" : sp.populated ? "is-populated" : "is-empty";
        const sel = selectedSlot === slot ? "is-selected" : "";
        return `
          <path class="debug-topo-link ${cls} ${sel}" d="${d}" vector-effect="non-scaling-stroke" />
          <circle class="debug-topo-joint ${cls} ${sel}" cx="97" cy="${y}" r="3.2" />`;
      })
      .join("");

    const isBleHub =
      this.store.timingHardwareMode === "slaprf_ble" ||
      (usbPool.hubConsole() ?? sharedTimerConsole).transportLabel === "Bluetooth";
    const isEthHub =
      this.store.timingHardwareMode === "slaprf_net" ||
      (usbPool.hubConsole() ?? sharedTimerConsole).transportLabel === "Ethernet";
    const hubSelected = selectedSlot === 1;
    const hubDotClass = hub.emergencyMode ? "is-emergency" : hub.online ? "is-up" : hub.populated ? "is-warn" : "";
    const hubBadgeClass = hub.online ? "badge-good" : hub.populated ? "badge-warn" : "";
    const hubBadgeText = hub.viaUsb
      ? isBleHub
        ? "Bluetooth · Active"
        : isEthHub
          ? "Ethernet · Active"
          : "USB-C · Active"
      : hub.online
        ? "Online"
        : hub.populated
          ? "Idle"
          : "Empty";

    const topologyHtml = `
      <div class="debug-status-topbar">
        <span class="debug-led-status">
          <span class="status-dot ${topLed}"></span>
          <span class="debug-head-note">${topText}</span>
        </span>
        <div class="debug-connect-actions">
          <span class="badge ${hub.online ? "badge-good" : ""}">Hub · Slot 1</span>
          <span class="badge ${activeCount > 0 ? "badge-good" : tiedCount > 0 ? "badge-warn" : ""} mono">${activeCount}/6 Spokes Active</span>
        </div>
      </div>

      <div class="debug-topology-board">
        <div class="debug-topo-col is-spokes-left">
          ${leftCardsHtml}
        </div>

        <svg class="debug-topo-svg is-left" viewBox="0 0 100 240" preserveAspectRatio="none" aria-hidden="true">
          ${leftPaths}
        </svg>

        <div class="debug-topo-col is-hub-center">
          <button type="button" class="debug-topo-node is-hub ${hub.populated ? "is-populated" : "is-empty"} ${hub.online ? "is-active-link" : "is-inactive-link"} ${hubSelected ? "is-selected" : ""}" data-action="select-topology-slot" data-slot-num="1" aria-pressed="${hubSelected}" title="Click to inspect Parent Hub (TDMA Slot 1)">
            <div class="debug-topo-node-head">
              <span class="debug-topo-slot-tag">Slot 1 · Hub</span>
              <span class="badge ${hubBadgeClass}">${hubBadgeText}</span>
            </div>
            ${
              hub.populated
                ? `<div class="debug-topo-node-main">
                    <span class="status-dot ${hubDotClass}"></span>
                    <strong class="debug-topo-node-label">${esc(hub.label)}</strong>
                    ${hub.fp && hub.fp !== "—" ? `<span class="badge mono">${esc(hub.fp)}</span>` : ""}
                  </div>
                  <div class="debug-topo-node-foot">
                    <span>${esc(hub.statusNote)}</span>
                    <span class="mono">Ch ${hub.ch} · ${activeCount}/${tiedCount} active</span>
                  </div>`
                : ""
            }
          </button>
        </div>

        <svg class="debug-topo-svg is-right" viewBox="0 0 100 240" preserveAspectRatio="none" aria-hidden="true">
          ${rightPaths}
        </svg>

        <div class="debug-topo-col is-spokes-right">
          ${rightCardsHtml}
        </div>
      </div>

      <div class="debug-topology-legend">
        <span class="debug-topo-legend-item"><span class="debug-topo-legend-line is-solid"></span><span>Solid = ESP-NOW active</span></span>
        <span class="debug-topo-legend-item"><span class="debug-topo-legend-line is-dashed"></span><span>Dashed = Inactive / empty slot</span></span>
        <span class="note">Click the center Hub or any Spoke slot to inspect its details below.</span>
      </div>

      ${this.renderMobileTopologyGraph(hub, populatedSpokes, selectedSlot)}`;

    const topoStructKey = [
      topLed,
      topText,
      selectedSlot,
      hub.populated ? "1" : "0",
      hub.online ? "1" : "0",
      hub.emergencyMode ? "1" : "0",
      hub.viaUsb ? "1" : "0",
      hub.label,
      hub.fp,
      hub.ch,
      hub.statusNote,
      ...[2, 3, 4, 5, 6, 7].map((n) => {
        const sp = spokes.get(n)!;
        return `${n}:${sp.populated ? 1 : 0}:${sp.espNowActive ? 1 : 0}:${sp.inHubStatus ? 1 : 0}:${sp.viaUsb ? 1 : 0}:${sp.label}:${sp.fp}:${sp.fw}`;
      }),
    ].join("|");

    const topoHost = this.slot("topology");
    if (topoStructKey === this.lastTopologyStructKey && topoHost.querySelector("[data-mobile-topology-graph]")) {
      for (const sp of populatedSpokes) {
        const rateEl = topoHost.querySelector<HTMLElement>(`[data-mnode-rate="${sp.slot}"]`);
        if (rateEl) {
          const nextNum = String(Math.min(999, Math.max(1, Math.round(sp.ratePktPerSec))));
          if (rateEl.textContent !== nextNum) {
            rateEl.textContent = nextNum;
          }
        }
      }
      return;
    }

    this.lastTopologyStructKey = topoStructKey;
    if (topologyHtml !== this.lastTopologyHtml) {
      this.lastTopologyHtml = topologyHtml;
      topoHost.innerHTML = topologyHtml;
    }
  }

  /**
   * Compact visual Hub-and-Spoke graph for mobile viewports (`<= 860px`):
   * - Always shows the Hub (Slot 1), even when disconnected/empty.
   * - Only shows connected/populated Spokes (`populated === true`), hiding empty slots so users
   *   never see or accidentally select phantom empty slots on a phone screen.
   */
  private renderMobileTopologyGraph(
    hub: TopologyHubInfo,
    populatedSpokes: TopologySpokeInfo[],
    selectedSlot: number
  ): string {
    const n = populatedSpokes.length;
    const W = 320;
    let H = 104;
    let hubPt = { x: 160, y: 38 };
    let spokePts: Array<{ x: number; y: number }> = [];
    let curveDir: "horiz" | "vert" = "horiz";

    if (n === 1) {
      H = 92;
      hubPt = { x: 86, y: 46 };
      spokePts = [{ x: 234, y: 46 }];
      curveDir = "horiz";
    } else if (n === 2) {
      H = 148;
      hubPt = { x: 160, y: 34 };
      spokePts = [
        { x: 88, y: 114 },
        { x: 232, y: 114 },
      ];
      curveDir = "vert";
    } else if (n === 3) {
      H = 154;
      hubPt = { x: 160, y: 34 };
      spokePts = [
        { x: 54, y: 118 },
        { x: 160, y: 118 },
        { x: 266, y: 118 },
      ];
      curveDir = "vert";
    } else if (n === 4) {
      H = 166;
      hubPt = { x: 160, y: 83 };
      spokePts = [
        { x: 52, y: 44 },
        { x: 52, y: 122 },
        { x: 268, y: 44 },
        { x: 268, y: 122 },
      ];
      curveDir = "horiz";
    } else if (n === 5) {
      H = 212;
      hubPt = { x: 160, y: 106 };
      spokePts = [
        { x: 52, y: 36 },
        { x: 52, y: 106 },
        { x: 52, y: 176 },
        { x: 268, y: 66 },
        { x: 268, y: 146 },
      ];
      curveDir = "horiz";
    } else if (n >= 6) {
      H = 212;
      hubPt = { x: 160, y: 106 };
      spokePts = [
        { x: 52, y: 36 },
        { x: 52, y: 106 },
        { x: 52, y: 176 },
        { x: 268, y: 36 },
        { x: 268, y: 106 },
        { x: 268, y: 176 },
      ];
      curveDir = "horiz";
    }

    const svgPathsHtml = populatedSpokes
      .slice(0, 6)
      .map((sp, idx) => {
        const pt = spokePts[idx];
        const cls = sp.espNowActive ? "is-active" : "is-populated";
        const sel = selectedSlot === sp.slot ? "is-selected" : "";
        let d: string;
        if (n === 1) {
          d = `M ${hubPt.x} ${hubPt.y} L ${pt.x} ${pt.y}`;
        } else if (curveDir === "vert") {
          const cy1 = hubPt.y + (pt.y - hubPt.y) * 0.54;
          const cy2 = hubPt.y + (pt.y - hubPt.y) * 0.46;
          d = `M ${hubPt.x} ${hubPt.y} C ${hubPt.x} ${cy1.toFixed(1)}, ${pt.x} ${cy2.toFixed(1)}, ${pt.x} ${pt.y}`;
        } else {
          const mx = (pt.x + hubPt.x) * 0.5;
          d = `M ${pt.x} ${pt.y} C ${mx.toFixed(1)} ${pt.y}, ${mx.toFixed(1)} ${hubPt.y}, ${hubPt.x} ${hubPt.y}`;
        }
        const midX = (hubPt.x + pt.x) * 0.5;
        const midY = (hubPt.y + pt.y) * 0.5;
        return `
          <path class="debug-topo-link ${cls} ${sel}" d="${d}" vector-effect="non-scaling-stroke" />
          <circle class="debug-topo-joint ${cls} ${sel}" cx="${midX.toFixed(1)}" cy="${midY.toFixed(1)}" r="2.8" />`;
      })
      .join("");

    const isBleHub =
      this.store.timingHardwareMode === "slaprf_ble" ||
      (usbPool.hubConsole() ?? sharedTimerConsole).transportLabel === "Bluetooth";
    const isEthHub =
      this.store.timingHardwareMode === "slaprf_net" ||
      (usbPool.hubConsole() ?? sharedTimerConsole).transportLabel === "Ethernet";
    const hubSelected = selectedSlot === 1;
    const hubDotClass = hub.emergencyMode ? "is-emergency" : hub.online ? "is-up" : hub.populated ? "is-warn" : "";
    const hubTitle = hub.populated && hub.label ? hub.label : "Hub";
    const hubSub = hub.emergencyMode
      ? "Emergency"
      : hub.viaUsb
        ? isBleHub
          ? `BLE · Ch ${hub.ch}`
          : isEthHub
            ? `PoE · Ch ${hub.ch}`
            : `USB · Ch ${hub.ch}`
        : hub.online
          ? `Ch ${hub.ch} · Sync`
          : hub.populated
            ? "Idle"
            : "Empty";

    const hubNodeHtml = `
      <button
        type="button"
        class="net-mnode is-hub ${hub.populated ? "is-populated" : "is-empty"} ${hub.online ? "is-active-link" : "is-inactive-link"} ${hubSelected ? "is-selected" : ""}"
        style="left:${((hubPt.x / W) * 100).toFixed(2)}%;top:${((hubPt.y / H) * 100).toFixed(2)}%"
        data-action="select-topology-slot"
        data-slot-num="1"
        aria-pressed="${hubSelected}"
        title="Inspect Hub (Slot 1)"
      >
        <span class="net-mnode-main">
          <span class="status-dot ${hubDotClass}"></span>
          <strong class="net-mnode-title">${esc(hubTitle)}</strong>
        </span>
        <span class="net-mnode-sub mono">${esc(hubSub)}</span>
      </button>`;

    const spokeNodesHtml = populatedSpokes
      .slice(0, 6)
      .map((sp, idx) => {
        const pt = spokePts[idx];
        const isSel = selectedSlot === sp.slot;
        const active = sp.espNowActive;
        const dotClass = active ? "is-spoke" : sp.inHubStatus ? "is-warn" : "";
        const spTitle = sp.label || `S${sp.slot}`;
        const spSubHtml = active
          ? sp.viaUsb
            ? "USB-C"
            : `<span class="net-metric-pair"><span class="net-num-slot is-int3" data-mnode-rate="${sp.slot}">${Math.min(999, Math.max(1, Math.round(sp.ratePktPerSec)))}</span> <span>pkt/s</span></span>`
          : sp.viaUsb
            ? "USB-C"
            : "Stale";
        return `
          <button
            type="button"
            class="net-mnode is-spoke is-populated ${active ? "is-active-link" : "is-inactive-link"} ${isSel ? "is-selected" : ""}"
            style="left:${((pt.x / W) * 100).toFixed(2)}%;top:${((pt.y / H) * 100).toFixed(2)}%"
            data-action="select-topology-slot"
            data-slot-num="${sp.slot}"
            aria-pressed="${isSel}"
            title="Inspect ${esc(spTitle)} (Slot ${sp.slot})"
          >
            <span class="net-mnode-main">
              <span class="status-dot ${dotClass}"></span>
              <strong class="net-mnode-title">${esc(spTitle)}</strong>
            </span>
            <span class="net-mnode-sub mono">${spSubHtml}</span>
          </button>`;
      })
      .join("");

    const footNote =
      n === 0
        ? hub.online
          ? "No Spokes linked yet · powered-on Spokes appear here automatically."
          : isBleHub
            ? "Connect Hub H1 over Bluetooth to view linked Spokes."
            : isEthHub
              ? "Connect Hub H1 over Ethernet to view linked Spokes."
              : "Connect Hub H1 over USB-C to view linked Spokes."
        : "Tap Hub or any Spoke node to inspect it below.";

    return `
      <div class="net-mobile-graph" data-mobile-topology-graph>
        <div class="net-mobile-graph-stage" style="height:${H}px">
          <svg class="net-mobile-graph-svg" viewBox="0 0 ${W} ${H}" preserveAspectRatio="none" aria-hidden="true">
            ${svgPathsHtml}
          </svg>
          ${hubNodeHtml}
          ${spokeNodesHtml}
        </div>
        <div class="net-mobile-graph-foot">
          <span class="note">${esc(footNote)}</span>
        </div>
      </div>`;
  }

  private renderRssiBars(dbmSource: number[] | null | undefined, sourceLabel: string, titleText: string): string {
    const pct = (x: number) => Math.max(0, Math.min(100, ((x - DBM_MIN) / (DBM_MAX - DBM_MIN)) * 100));
    const specs = this.visibleBarSpecs();
    const isLight = getAppTheme() === "light";
    const activeCount = specs.filter((b) => this.signalEnabledCh[b.idx]).length;
    const raceActive = this.isLiveRaceHeatActive();

    const barsBodyHtml =
      specs.length === 0
        ? `<p class="note">No active pilot channels in the current session. Enable pilots on <strong>Pilots</strong> or switch to <strong>All Raceband</strong> above.</p>`
        : `<div class="debug-net-inspector-bars">
            ${specs
              .map(({ idx, mhz, pilot }) => {
                const band = racebandName(mhz) || formatHardwareFreq(mhz) || `Ch${idx + 1}`;
                const col = channelColor(idx);
                const onCh = Boolean(this.signalEnabledCh[idx]);
                const dotGlow = isLight ? "0 0 0 1px rgba(15, 23, 42, 0.2)" : `0 0 7px ${col}`;
                const val = dbmSource ? dbmSource[idx] : undefined;
                const valid = onCh && val !== undefined && val > -127 && val < 0;
                const widthPct = valid ? pct(val!) : 0;
                const title = `Click to toggle ${band} (${mhz} MHz${pilot ? ` · ${pilot}` : ""}) monitoring on/off · double-click to solo`;
                return `
                  <div class="debug-net-inspector-bar-row is-interactive ${onCh ? "" : "is-muted"}" data-bar-row="${idx}" data-action="net-signal-ch" data-ch="${idx}" role="button" tabindex="0" aria-pressed="${onCh}" title="${esc(title)}">
                    <span class="debug-bar-label net-ch-bar-label mono"><span class="debug-ch-inline" data-bar-dot style="${onCh ? `background:${col};box-shadow:${dotGlow}` : `background:transparent;box-shadow:inset 0 0 0 1.5px ${col}`}"></span><strong>${esc(band)}</strong> ${mhz}</span>
                    <div class="debug-bar-track">
                      <span class="debug-bar-fill" data-bar-fill="${idx}" style="width:${widthPct.toFixed(1)}%"></span>
                    </div>
                    <span class="debug-bar-value mono" data-bar-val="${idx}">${!onCh ? "Off" : valid ? `${val!.toFixed(1)} dBm` : "—"}</span>
                  </div>`;
              })
              .join("")}
          </div>`;

    const rightMetaHtml = this.surveyError
      ? `<span class="note debug-tone-bad">${esc(this.surveyError)}</span>`
      : this.surveyAllRaceband
        ? `<span class="note">Lap detection paused · <span class="mono" data-net-bar-source>${esc(sourceLabel)}</span></span>`
        : `<span class="note mono" data-net-bar-source>${esc(sourceLabel)}</span>`;

    return `
      <div class="debug-net-inspector-bars-wrap" data-net-bars>
        <div class="debug-subbox-head debug-net-bars-head">
          <span class="debug-subbox-title is-active">${icons.signal(14)}<span>${titleText}</span></span>
          <div class="segmented debug-net-scope-seg" role="group" aria-label="Measured channels">
            <button type="button" class="${!this.surveyAllRaceband ? "is-active" : ""}" data-action="set-channel-scope" data-scope="pilots" title="Measure only the active pilots' channels (default)">Pilot channels</button>
            <button type="button" class="${this.surveyAllRaceband ? "is-active" : ""}" data-action="set-channel-scope" data-scope="raceband" ${raceActive && !this.surveyAllRaceband ? "disabled" : ""} title="${raceActive ? "Unavailable while a race heat is running" : "Temporarily measure all 8 Raceband channels (R1–R8) across Hub and Spokes"}">All Raceband</button>
          </div>
        </div>
        <div class="debug-subbar debug-net-bars-subbar">
          ${
            specs.length > 0
              ? `<span class="note debug-live-ch-hint" data-net-ch-note><span class="mono">${activeCount}/${specs.length}</span> active · click row to toggle · double-click to solo</span>`
              : `<span class="note">0 active</span>`
          }
          ${rightMetaHtml}
        </div>
        ${barsBodyHtml}
      </div>`;
  }

  private patchTimerLiveValues(
    host: HTMLElement,
    opts: {
      rateHtml: string;
      framesHtml: string;
      kpiFramesHtml: string;
      lastFrameHtml: string;
      seqText: string;
      engineRxHtml: string;
      sourceLabel: string;
      dbmSource: number[] | null | undefined;
    }
  ): boolean {
    if (!host.querySelector("[data-net-bars]")) {
      return false;
    }
    const pct = (x: number) => Math.max(0, Math.min(100, ((x - DBM_MIN) / (DBM_MAX - DBM_MIN)) * 100));
    const topRate = host.querySelector<HTMLElement>("[data-net-top-rate]");
    if (topRate && topRate.innerHTML !== opts.rateHtml) topRate.innerHTML = opts.rateHtml;
    const topFrames = host.querySelector<HTMLElement>("[data-net-top-frames]");
    if (topFrames && topFrames.innerHTML !== opts.framesHtml) topFrames.innerHTML = opts.framesHtml;

    const kpiFrames = host.querySelector<HTMLElement>('[data-net-kpi="frames"]');
    if (kpiFrames && kpiFrames.innerHTML !== opts.kpiFramesHtml) kpiFrames.innerHTML = opts.kpiFramesHtml;
    const kpiLast = host.querySelector<HTMLElement>('[data-net-kpi="last-frame"]');
    if (kpiLast && kpiLast.innerHTML !== opts.lastFrameHtml) kpiLast.innerHTML = opts.lastFrameHtml;
    const kpiSeq = host.querySelector<HTMLElement>('[data-net-kpi="seq"]');
    if (kpiSeq && kpiSeq.textContent !== opts.seqText) kpiSeq.textContent = opts.seqText;
    const kpiEngineRx = host.querySelector<HTMLElement>('[data-net-kpi="engine-rx"]');
    if (kpiEngineRx && kpiEngineRx.innerHTML !== opts.engineRxHtml) kpiEngineRx.innerHTML = opts.engineRxHtml;

    const barSource = host.querySelector<HTMLElement>("[data-net-bar-source]");
    if (barSource && barSource.textContent !== opts.sourceLabel) barSource.textContent = opts.sourceLabel;

    for (let idx = 0; idx < 8; idx++) {
      const fillEl = host.querySelector<HTMLElement>(`[data-bar-fill="${idx}"]`);
      const valEl = host.querySelector<HTMLElement>(`[data-bar-val="${idx}"]`);
      if (!fillEl && !valEl) continue;
      const onCh = Boolean(this.signalEnabledCh[idx]);
      const val = opts.dbmSource ? opts.dbmSource[idx] : undefined;
      const valid = onCh && val !== undefined && val > -127 && val < 0;
      const widthStr = `${(valid ? pct(val!) : 0).toFixed(1)}%`;
      const valStr = !onCh ? "Off" : valid ? `${val!.toFixed(1)} dBm` : "—";

      if (fillEl && fillEl.style.width !== widthStr) fillEl.style.width = widthStr;
      if (valEl && valEl.textContent !== valStr) valEl.textContent = valStr;
    }
    return true;
  }

  private renderTimerSection(hub: TopologyHubInfo, spokes: Map<number, TopologySpokeInfo>, selectedSlot: number): void {
    const s = this.activeStatus();
    const barSpecKey = [
      this.surveyAllRaceband ? "rb" : "pilots",
      this.isLiveRaceHeatActive() ? "race1" : "race0",
      this.surveyError ?? "",
      ...this.visibleBarSpecs().map((b) => `${b.idx}:${b.mhz}:${b.pilot}`),
    ].join(";");
    const detailHost = this.slot("timer-detail");

    if (selectedSlot === 1) {
      if (!hub.populated) {
        const isBleEmpty = this.store.timingHardwareMode === "slaprf_ble";
        const isNetEmpty = this.store.timingHardwareMode === "slaprf_net";
        const emptyHubHtml = `
          <div class="debug-status-topbar">
            <span class="debug-led-status">
              <span class="status-dot"></span>
              <span class="debug-head-note"><strong>${isBleEmpty ? "Bluetooth Hub" : isNetEmpty ? "PoE Ethernet Bridge" : "TDMA Slot 1"}</strong> · ${isBleEmpty ? "No Bluetooth Hub connected" : isNetEmpty ? "No PoE Bridge connected" : "Empty parent Hub slot"}</span>
            </span>
            <div class="debug-connect-actions">
              <span class="badge">${isBleEmpty ? "Bluetooth · Idle" : isNetEmpty ? "Ethernet · Idle" : "Slot 1 · Empty"}</span>
            </div>
          </div>
          <div class="debug-subbox">
            <p class="note">${
              isBleEmpty
                ? "No SlapRF Bluetooth Hub is currently connected. Click Pair Device (or Connect) above to link wirelessly. Use Forget Device when connected, or hold BOOT on the Hub for 3 s, to pair with a new device."
                : isNetEmpty
                  ? "No SlapRF PoE Ethernet Bridge is currently connected. Enter its IP address (or click Discover) above to connect to your USB Hub over Ethernet."
                  : "No Hub timer is currently connected on TDMA Slot 1. Connect your Hub over USB-C to coordinate the 2.4 GHz network."
            }</p>
          </div>`;
        this.lastTimerStructKey = isBleEmpty ? "empty-1-ble" : isNetEmpty ? "empty-1-net" : "empty-1";
        if (emptyHubHtml !== this.lastTimerHtml) {
          this.lastTimerHtml = emptyHubHtml;
          detailHost.innerHTML = emptyHubHtml;
        }
        return;
      }

      const hubConsole = usbPool.hubConsole() ?? sharedTimerConsole;
      const isBleHub = this.store.timingHardwareMode === "slaprf_ble" || hubConsole.transportLabel === "Bluetooth";
      const isEthHub = this.store.timingHardwareMode === "slaprf_net" || hubConsole.transportLabel === "Ethernet";
      const populatedSpokes = [...spokes.values()].filter((sp) => sp.populated);
      const activeSpokes = populatedSpokes.filter((sp) => sp.espNowActive);
      const totalSpokeFrames = populatedSpokes.reduce((acc, sp) => acc + (sp.frames ?? 0), 0);
      const totalSpokeRate = populatedSpokes.reduce((acc, sp) => acc + (sp.ratePktPerSec ?? 0), 0);
      const hubOwnFrames = hub.serverFrames ?? 0;
      const totalFrames = totalSpokeFrames + hubOwnFrames;
      const hubOwnRate = hub.online
        ? s && s.role === 1 && s.sweepHz
          ? isBleHub
            ? s.sweepHz
            : s.sweepHz / 2
          : 50
        : 0;
      const totalRate = totalSpokeRate + hubOwnRate;
      let minMsAgo: number | null =
        hubConsole.hubLastFrameAtMs > 0
          ? Math.max(0, Date.now() - hubConsole.hubLastFrameAtMs)
          : null;
      let latestSpokeSeq: number | null = null;
      for (const sp of populatedSpokes) {
        if ((sp.frames ?? 0) > 0 && sp.msAgo !== undefined) {
          if (minMsAgo === null || sp.msAgo < minMsAgo) minMsAgo = sp.msAgo;
        }
        if ((sp.frames ?? 0) > 0 && sp.seq !== undefined) {
          if (latestSpokeSeq === null || sp.seq > latestSpokeSeq) latestSpokeSeq = sp.seq;
        }
      }
      const lastFrameHtml =
        minMsAgo !== null
          ? fmtMsAgoHtml(minMsAgo)
          : hub.online && (hubOwnFrames > 0 || (s && s.role === 1 && s.sweeps > 0))
            ? `<span class="net-metric-pair"><span class="net-num-slot is-ms">&lt;20</span> <span>ms ago</span></span>`
            : "No frames yet";
      const hubSweepSeq =
        hubConsole.hubLastSeq !== undefined
          ? `#${hubConsole.hubLastSeq}`
          : s && s.role === 1 && s.sweeps > 0
            ? `#${s.sweeps}`
            : this.freshLive()?.n !== undefined
              ? `#${this.freshLive()!.n}`
              : hubOwnFrames > 0
                ? `#${hubOwnFrames}`
                : latestSpokeSeq !== null
                  ? `#${latestSpokeSeq}`
                  : "—";

      const ledClass = hub.emergencyMode ? "is-emergency" : hub.online ? "is-up" : hub.populated ? "is-warn" : "";
      const sourceLabel = hub.dbm
        ? hub.viaUsb
          ? isBleHub
            ? "Direct via Bluetooth"
            : "Direct via USB-C"
          : "Engine telemetry"
        : "Waiting for 5.8 GHz sweep data";
      const idBtnHtml = this.renderIdentifyButton(hub.fp, hub.online, hub.label);
      const childSummaryHtml =
        populatedSpokes.length > 0
          ? `${activeSpokes.length}/${populatedSpokes.length} active (${populatedSpokes.map((c) => esc(c.label)).join(", ")})`
          : "None tied yet";
      const hubEngineRxHtml = fmtEngineReceivedHtml(hub.engineFrames ?? 0);
      const structKey = [
        "slot1",
        getAppTheme(),
        isBleHub ? "ble" : "usb",
        ledClass,
        hub.label,
        hub.statusNote,
        hub.online ? "1" : "0",
        hub.viaUsb ? "1" : "0",
        hub.fp,
        hub.fw,
        hub.mac,
        hub.ch,
        childSummaryHtml,
        idBtnHtml,
        barSpecKey,
        this.signalEnabledCh.join(","),
      ].join("|");

      const hubRateHtml = fmtRateBadgeHtml(totalRate);
      const hubFramesHtml = fmtFramesBadgeHtml(totalFrames);
      const hubKpiFramesHtml = fmtKpiFramesHtml(totalFrames, totalRate);

      if (
        structKey === this.lastTimerStructKey &&
        this.patchTimerLiveValues(detailHost, {
          rateHtml: hubRateHtml,
          framesHtml: hubFramesHtml,
          kpiFramesHtml: hubKpiFramesHtml,
          lastFrameHtml,
          seqText: hubSweepSeq,
          engineRxHtml: hubEngineRxHtml,
          sourceLabel,
          dbmSource: hub.dbm,
        })
      ) {
        return;
      }

      const barsHtml = this.renderRssiBars(
        hub.dbm,
        sourceLabel,
        isBleHub
          ? `5.8 GHz channels at ${esc(hub.label)} (Bluetooth Hub)`
          : `5.8 GHz channels at ${esc(hub.label)} (Hub · Slot 1)`
      );

      const timerHtml = `
        <div class="debug-status-topbar is-net-timer-topbar">
          <span class="debug-led-status">
            <span class="status-dot ${ledClass}"></span>
            <span class="debug-head-note"><strong>${esc(hub.label)}</strong> · ${isBleHub ? "Bluetooth Hub" : "Parent Hub (TDMA Slot 1)"} · ${esc(hub.statusNote)}</span>
          </span>
          <div class="debug-connect-actions">
            <span class="badge ${hub.online ? "badge-good" : "badge-warn"} mono" data-net-top-rate>${hubRateHtml}</span>
            <span class="badge mono" data-net-top-frames>${hubFramesHtml}</span>
            ${hub.fp && hub.fp !== "—" ? `<span class="badge mono net-top-fp-badge">${esc(hub.fp)}</span>` : ""}
            ${idBtnHtml}
          </div>
        </div>

        <div class="debug-net-inspector-kpis">
          <div class="debug-net-inspector-kpi">
            <span class="debug-net-inspector-kpi-label">Frames received by Hub</span>
            <strong class="debug-net-inspector-kpi-val mono" data-net-kpi="frames">${hubKpiFramesHtml}</strong>
          </div>
          <div class="debug-net-inspector-kpi">
            <span class="debug-net-inspector-kpi-label">Last frame at Hub</span>
            <strong class="debug-net-inspector-kpi-val mono" data-net-kpi="last-frame">${lastFrameHtml}</strong>
          </div>
          <div class="debug-net-inspector-kpi">
            <span class="debug-net-inspector-kpi-label">Latest sweep seq #</span>
            <strong class="debug-net-inspector-kpi-val mono" data-net-kpi="seq">${hubSweepSeq}</strong>
          </div>
          <div class="debug-net-inspector-kpi">
            <span class="debug-net-inspector-kpi-label">Engine received</span>
            <strong class="debug-net-inspector-kpi-val mono" data-net-kpi="engine-rx">${hubEngineRxHtml}</strong>
          </div>
        </div>

        <div class="debug-timer-detail-grid">
          <div class="debug-subbox">
            <div class="debug-subbox-head">
              <span class="debug-subbox-title is-active">${icons.wifi(14)}<span>${isBleHub ? "Identity &amp; Bluetooth link" : "Identity &amp; 2.4 GHz coordination"}</span></span>
              <span class="badge ${hub.online ? "badge-good" : ""}">${hub.viaUsb ? (isBleHub ? "Bluetooth Connected" : "USB-C Connected") : hub.online ? "Online" : "Offline"}</span>
            </div>
            <div class="debug-net-node-banner is-hub">
              <div class="debug-net-node-main">
                <span class="debug-net-role-tag is-hub">${isBleHub ? "HUB · BLUETOOTH" : "HUB · PARENT"}</span>
                <strong class="debug-net-node-name">${esc(hub.label)}</strong>
              </div>
              <span class="badge mono">${esc(hub.fp)}</span>
            </div>
            <dl class="debug-kv-list">
              ${
                isBleHub
                  ? `<div class="debug-kv-row">
                       <dt>Transport</dt>
                       <dd>Bluetooth LE <span class="note">· ${s?.ble ? `${(s.ble.intervalUs / 1000).toFixed(2).replace(/\.00$/, "")} ms · ${s.ble.rssi} dBm` : "Slot 1 Hub"}</span></dd>
                     </div>
                     <div class="debug-kv-row">
                       <dt>BLE pairing</dt>
                       <dd>${s?.ble ? (s.ble.pairingMode ? "Open pairing mode" : s.ble.paired === false ? "Unpaired" : "Paired to this device") : "Paired"}</dd>
                     </div>
                     <div class="debug-kv-row">
                       <dt>2.4 GHz link</dt>
                       <dd>ESP-NOW (6 Mbps OFDM) <span class="note">· Ch ${hub.ch}</span></dd>
                     </div>
                     <div class="debug-kv-row">
                       <dt>Child Spokes</dt>
                       <dd>${childSummaryHtml}</dd>
                     </div>`
                  : `<div class="debug-kv-row">
                       <dt>TDMA slot</dt>
                       <dd>Slot 1 <span class="note">· ${isEthHub ? "Beacon master &amp; PoE Ethernet collector" : "Beacon master &amp; USB collector"}</span></dd>
                     </div>
                     <div class="debug-kv-row">
                       <dt>2.4 GHz link</dt>
                       <dd>ESP-NOW (6 Mbps OFDM) <span class="note">· Ch ${hub.ch}</span></dd>
                     </div>
                     <div class="debug-kv-row">
                       <dt>Child Spokes</dt>
                       <dd>${childSummaryHtml}</dd>
                     </div>`
              }
              <div class="debug-kv-row">
                <dt>Firmware &amp; MAC</dt>
                <dd><span class="mono">${esc(hub.fw)}</span> <span class="note mono">· ${esc(hub.mac)}</span></dd>
              </div>
            </dl>
          </div>

          <div class="debug-subbox">
            ${barsHtml}
          </div>
        </div>`;

      this.lastTimerStructKey = structKey;
      if (timerHtml !== this.lastTimerHtml) {
        this.lastTimerHtml = timerHtml;
        detailHost.innerHTML = timerHtml;
      }
      return;
    }

    const sp = spokes.get(selectedSlot);
    if (!sp || !sp.populated) {
      const emptyTimerHtml = `
        <div class="debug-status-topbar">
          <span class="debug-led-status">
            <span class="status-dot"></span>
            <span class="debug-head-note"><strong>TDMA Slot ${selectedSlot}</strong> · Empty child Spoke slot</span>
          </span>
          <div class="debug-connect-actions">
            <span class="badge">Slot ${selectedSlot} · Empty</span>
          </div>
        </div>
        <div class="debug-subbox">
          <p class="note">No child Spoke timer is currently occupying TDMA Slot ${selectedSlot}. Power on a Spoke configured for this Hub or flash a timer in the Flasher tab to join the 2.4 GHz network.</p>
        </div>`;
      this.lastTimerStructKey = `empty-${selectedSlot}`;
      if (emptyTimerHtml !== this.lastTimerHtml) {
        this.lastTimerHtml = emptyTimerHtml;
        detailHost.innerHTML = emptyTimerHtml;
      }
      return;
    }

    const rate = sp.ratePktPerSec ?? 0;
    const frames = sp.frames ?? 0;
    const spokeIdx = sp.slot >= 2 ? sp.slot - 2 : 0;
    const tdmaGap = Math.floor(spokeIdx / 3);
    const tdmaOffsetUs = 300 + (spokeIdx % 3) * 3500;
    const dbmSource =
      sp.dbm && sp.dbm.length === 8
        ? sp.dbm
        : sp.espNowActive && sp.serverRssi && sp.serverRssi.some((v) => v < 0)
          ? sp.serverRssi.map((v) => Math.round(v))
          : null;
    const sourceLabel = dbmSource
      ? sp.viaUsb
        ? "Direct via USB-C"
        : `Via Hub ${esc(hub.label)}`
      : "Waiting for Spoke window frames…";
    const lastFrameHtml = sp.viaUsb
      ? sp.beaconMsAgo !== undefined
        ? fmtMsAgoHtml(sp.beaconMsAgo)
        : "Waiting…"
      : sp.msAgo !== undefined && frames > 0
        ? fmtMsAgoHtml(sp.msAgo)
        : "No frames yet";
    const seqText = sp.seq !== undefined && frames > 0 ? `#${sp.seq}` : "—";
    const spEngineRxHtml = fmtEngineReceivedHtml(sp.serverFrames ?? 0);
    const idBtnHtml = this.renderIdentifyButton(sp.fp, sp.espNowActive, sp.label);
    const structKey = [
      `slot${sp.slot}`,
      getAppTheme(),
      sp.espNowActive ? "1" : "0",
      sp.viaUsb ? "1" : "0",
      sp.label,
      sp.fp,
      sp.fw,
      sp.mac ?? "",
      hub.label,
      hub.fp,
      hub.ch,
      idBtnHtml,
      barSpecKey,
      this.signalEnabledCh.join(","),
    ].join("|");

    const spRateHtml = fmtRateBadgeHtml(rate);
    const spFramesHtml = fmtFramesBadgeHtml(frames);
    const spKpiFramesHtml = fmtKpiFramesHtml(frames, rate);

    if (
      structKey === this.lastTimerStructKey &&
      this.patchTimerLiveValues(detailHost, {
        rateHtml: spRateHtml,
        framesHtml: spFramesHtml,
        kpiFramesHtml: spKpiFramesHtml,
        lastFrameHtml,
        seqText,
        engineRxHtml: spEngineRxHtml,
        sourceLabel,
        dbmSource,
      })
    ) {
      return;
    }

    const barsHtml = this.renderRssiBars(
      dbmSource,
      sourceLabel,
      `5.8 GHz channels received from ${esc(sp.label)} (Slot ${sp.slot})`
    );

    const timerHtml = `
      <div class="debug-status-topbar is-net-timer-topbar">
        <span class="debug-led-status">
          <span class="status-dot ${sp.espNowActive ? "is-spoke" : "is-warn"}"></span>
          <span class="debug-head-note"><strong>${esc(sp.label)}</strong> · Child Spoke (TDMA Slot ${sp.slot}) · ${sp.espNowActive ? `ESP-NOW active with ${esc(hub.label)}` : "ESP-NOW inactive"}</span>
        </span>
        <div class="debug-connect-actions">
          <span class="badge ${sp.espNowActive ? "badge-good" : "badge-warn"} mono" data-net-top-rate>${spRateHtml}</span>
          <span class="badge mono" data-net-top-frames>${spFramesHtml}</span>
          <span class="badge mono net-top-fp-badge">${esc(sp.fp)}</span>
          ${idBtnHtml}
        </div>
      </div>

      <div class="debug-net-inspector-kpis">
        <div class="debug-net-inspector-kpi">
          <span class="debug-net-inspector-kpi-label">Frames received by Hub</span>
          <strong class="debug-net-inspector-kpi-val mono" data-net-kpi="frames">${spKpiFramesHtml}</strong>
        </div>
        <div class="debug-net-inspector-kpi">
          <span class="debug-net-inspector-kpi-label">${sp.viaUsb ? "Last Hub beacon" : "Last frame at Hub"}</span>
          <strong class="debug-net-inspector-kpi-val mono" data-net-kpi="last-frame">${lastFrameHtml}</strong>
        </div>
        <div class="debug-net-inspector-kpi">
          <span class="debug-net-inspector-kpi-label">Latest sweep seq #</span>
          <strong class="debug-net-inspector-kpi-val mono" data-net-kpi="seq">${seqText}</strong>
        </div>
        <div class="debug-net-inspector-kpi">
          <span class="debug-net-inspector-kpi-label">Engine received</span>
          <strong class="debug-net-inspector-kpi-val mono" data-net-kpi="engine-rx">${spEngineRxHtml}</strong>
        </div>
      </div>

      <div class="debug-timer-detail-grid">
        <div class="debug-subbox">
          <div class="debug-subbox-head">
            <span class="debug-subbox-title is-active">${icons.cpu(14)}<span>Spoke identity &amp; TDMA schedule</span></span>
            <span class="badge ${sp.espNowActive ? "badge-good" : "badge-warn"}">${sp.espNowActive ? `Slot ${sp.slot} · Active` : `Slot ${sp.slot} · Inactive`}</span>
          </div>
          <div class="debug-net-node-banner is-spoke">
            <div class="debug-net-node-main">
              <span class="debug-net-role-tag is-spoke">SPOKE · CHILD</span>
              <strong class="debug-net-node-name">${esc(sp.label)}</strong>
            </div>
            <span class="badge mono">${esc(sp.fp)}</span>
          </div>
          <dl class="debug-kv-list">
            <div class="debug-kv-row">
              <dt>Assigned TDMA slot</dt>
              <dd>Slot ${sp.slot} of 7 <span class="note">· gap ${tdmaGap}, +${(tdmaOffsetUs / 1000).toFixed(1)} ms</span></dd>
            </div>
            <div class="debug-kv-row">
              <dt>Parent Hub</dt>
              <dd><strong>${esc(hub.label)}</strong> <span class="note">· TDMA Slot 1 (${esc(hub.fp)})</span></dd>
            </div>
            <div class="debug-kv-row">
              <dt>2.4 GHz ESP-NOW link</dt>
              <dd>${sp.espNowActive ? `Active · Ch ${hub.ch}` : `Inactive · Ch ${hub.ch}`}</dd>
            </div>
            <div class="debug-kv-row">
              <dt>Firmware &amp; MAC</dt>
              <dd><span class="mono">${esc(sp.fw)}</span>${sp.mac ? ` <span class="note mono">· ${esc(sp.mac)}</span>` : ""}</dd>
            </div>
          </dl>
        </div>

        <div class="debug-subbox">
          ${barsHtml}
        </div>
      </div>`;

    this.lastTimerStructKey = structKey;
    if (timerHtml !== this.lastTimerHtml) {
      this.lastTimerHtml = timerHtml;
      detailHost.innerHTML = timerHtml;
    }
  }
}
