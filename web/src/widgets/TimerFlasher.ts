import { downloadBinaryFile, isAndroidHostApp } from "../core/android_bridge";
import { Component } from "../core/component";
import { openCustomSelect } from "../core/custom_select";
import { esc } from "../core/format";
import { icons } from "../core/icons";
import { subscribeAppTheme } from "../core/theme";
import { ApiClient } from "../services/api_client";
import { capabilitiesSnapshot } from "../services/capabilities";
import {
  AntennaMode,
  BoardSelection,
  FIRMWARE_POE_BRIDGE_IMAGE_NAME,
  FlashProgress,
  HubLink,
  LATEST_FIRMWARE_VERSION,
  TIMER_BOARDS,
  TimerBoard,
  TimerBoardSpec,
  TimerReadout,
  cancelActiveFlash,
  fetchPoeBridgeFirmwareBin,
  firmwareImageNameFor,
  flashXiaoC5OverWebSerial,
  getTimerBoardSpec,
  isWebSerialSupported,
  parseBoardSelection,
  probeBleFirmwareImage,
  probeBoardFirmwareImage,
  probePoeBridgeFirmwareImage,
} from "../services/esp_flasher";
import {
  FLASHER_NEEDS_WEBSERIAL,
  WebSerialPort,
  acquireEspSerialPort,
  acquirePoeBridgeSerialPort,
  detectTimerBoardWithWebSerial,
  flashPoeBridgeWithEsptool,
  flashXiaoC5WithEsptool,
  flasherUsesWebSerial,
  hasBrowserWebSerial,
  isBackendRawWebSerialPort,
  isUnknownEspBoardError,
  readIdentityOverWebSerial,
  resolveFlasherSerialPort,
} from "../services/esptool_flasher";
import { createBackendPortHandle, isSimulatedUsbMode, pickUsbPort } from "../services/sim_serial_port";
import { recordKnownTimerReadout, usbPool } from "../services/timer_console";
import { AppStore } from "../state/store";

type WizardStepId = "device" | "network" | "identity" | "flash";

/** localStorage key for the last Hub connection choice ("usb" | "ble"). */
export const HUB_LINK_STORAGE_KEY = "slaprf.flasher.hubLink";

/** localStorage key for the selected ESP32-C5 timer board ("xiao_c5" | "waveshare_c5_zero"). */
export const BOARD_STORAGE_KEY = "slaprf.flasher.board";

/** localStorage key for the Waveshare ESP32-C5-Zero RF antenna switch ("ceramic" | "external"). */
export const ANTENNA_STORAGE_KEY = "slaprf.flasher.antenna";

function loadStoredHubLink(): HubLink {
  try {
    return window.localStorage.getItem(HUB_LINK_STORAGE_KEY) === "ble" ? "ble" : "usb";
  } catch {
    return "usb";
  }
}

function storeHubLink(link: HubLink): void {
  try {
    window.localStorage.setItem(HUB_LINK_STORAGE_KEY, link);
  } catch {
    // Storage unavailable (private mode); the choice just isn't remembered.
  }
}

function storeBoardSelection(board: BoardSelection): void {
  try {
    window.localStorage.setItem(BOARD_STORAGE_KEY, board);
  } catch {
    // Storage unavailable (private mode).
  }
  if (board !== "auto" && typeof window !== "undefined") {
    window.dispatchEvent(new CustomEvent("slaprf:board-change", { detail: board }));
  }
}

function loadStoredAntenna(): AntennaMode {
  try {
    return window.localStorage.getItem(ANTENNA_STORAGE_KEY) === "external" ? "external" : "ceramic";
  } catch {
    return "ceramic";
  }
}

function storeAntennaMode(mode: AntennaMode): void {
  try {
    window.localStorage.setItem(ANTENNA_STORAGE_KEY, mode);
  } catch {
    // Storage unavailable (private mode).
  }
}

/**
 * Interactive firmware flasher wizard for Seeed Studio XIAO ESP32-C5 Gate Timers and the
 * Waveshare ESP32-P4-WIFI6-POE-ETH PoE Bridge.
 *
 *   - Step 1 (`device`): Choose **Gate Timer** (XIAO ESP32-C5) or **PoE Bridge** (ESP32-P4).
 *   - Gate Timer flow (4 steps): `device` -> `network` (Hub vs Spoke) -> `identity` (H1 / T1-T6 + USB/BLE) -> `flash`.
 *   - PoE Bridge flow (2 steps): `device` -> `flash` (`slaprf-p4-poe-bridge.bin`).
 */
export class TimerFlasher extends Component {
  private readonly store: AppStore;
  private readonly api: ApiClient;
  private readonly onReadout?: (readout: TimerReadout) => void;
  private readonly hideTips: boolean;

  private step: WizardStepId = "device";
  private slideDir: "next" | "prev" | "none" = "none";
  private deviceKind: "timer" | "poe_bridge" = "timer";
  private timerRole: "hub" | "spoke" = "hub";
  private flashedNodes = new Set<string>();
  private timerLabel = "H1";

  private get role(): "hub" | "spoke" | "poe_bridge" {
    return this.deviceKind === "poe_bridge" ? "poe_bridge" : this.timerRole;
  }
  /** Keep the board's existing fingerprint when reflashing (vs. mint a new one). */
  private keepFingerprint = true;
  /** Selected ESP32-C5 gate timer board; always defaults to `"auto"` so users do not have to guess. */
  private boardSelection: BoardSelection = "auto";
  /** Selected RF antenna path for boards with an SPDT antenna switch (persisted). */
  private antennaMode: AntennaMode = loadStoredAntenna();
  /** Hub connection choice (persisted). Spokes ignore it and always flash the USB image. */
  private hubLink: HubLink = loadStoredHubLink();
  /** Whether the XIAO Bluetooth Hub image is served (null while the probe is running). */
  private bleImageAvailable: boolean | null = null;
  /** Whether the Waveshare C5-Zero USB image is served (null while the probe is running). */
  private waveshareUsbImageAvailable: boolean | null = null;
  /** Whether the Waveshare C5-Zero Bluetooth Hub image is served (null while the probe is running). */
  private waveshareBleImageAvailable: boolean | null = null;
  /** Whether the Waveshare C5-WIFI6-KIT USB image is served (null while the probe is running). */
  private waveshareKitUsbImageAvailable: boolean | null = null;
  /** Whether the Waveshare C5-WIFI6-KIT Bluetooth Hub image is served (null while the probe is running). */
  private waveshareKitBleImageAvailable: boolean | null = null;
  /** Whether the Waveshare C5-MINI-KIT USB image is served (null while the probe is running). */
  private waveshareMiniKitUsbImageAvailable: boolean | null = null;
  /** Whether the Waveshare C5-MINI-KIT Bluetooth Hub image is served (null while the probe is running). */
  private waveshareMiniKitBleImageAvailable: boolean | null = null;
  /** Whether the Waveshare C5-Pico USB image is served (null while the probe is running). */
  private wavesharePicoUsbImageAvailable: boolean | null = null;
  /** Whether the Waveshare C5-Pico Bluetooth Hub image is served (null while the probe is running). */
  private wavesharePicoBleImageAvailable: boolean | null = null;
  /** Whether the ESP32-P4 PoE Bridge image is served (null while the probe is running). */
  private poeBridgeImageAvailable: boolean | null = null;
  private detectingBoard = false;
  private detectSuccessMsg: string | null = null;
  private busy = false;
  private progress: FlashProgress | null = null;
  private lastSuccessMsg: string | null = null;
  private errorMsg: string | null = null;
  private showAllPorts = false;
  private lastHtml = "";

  constructor(
    el: HTMLElement,
    store: AppStore,
    api: ApiClient,
    onReadout?: (readout: TimerReadout) => void,
    options?: { hideTips?: boolean }
  ) {
    super(el);
    this.store = store;
    this.api = api;
    this.onReadout = onReadout;
    this.hideTips = !!options?.hideTips;

    this.listen(el, "click", (e) => {
      const t = e.target as HTMLElement;

      if (t.closest("[data-cancel-flash]")) {
        cancelActiveFlash();
        if (!flasherUsesWebSerial()) {
          void usbPool.mainConsole.disconnectCleanly().catch(() => undefined);
        }
        this.busy = false;
        this.progress = null;
        this.errorMsg = null;
        this.slideDir = "none";
        this.render();
        return;
      }

      if (this.busy) return;

      const gotoStepBtn = t.closest<HTMLElement>("[data-goto-step]");
      if (gotoStepBtn) {
        const targetStep = gotoStepBtn.dataset.gotoStep as WizardStepId;
        this.navigateToStep(targetStep);
        return;
      }

      const pickDevice = t.closest<HTMLElement>("[data-pick-device]");
      if (pickDevice) {
        const nextDevice: "timer" | "poe_bridge" =
          pickDevice.dataset.pickDevice === "poe_bridge" ? "poe_bridge" : "timer";
        if (nextDevice !== this.deviceKind) {
          this.deviceKind = nextDevice;
          this.timerLabel =
            nextDevice === "poe_bridge"
              ? "PoE Bridge"
              : this.timerRole === "hub"
                ? "H1"
                : this.suggestSpokeLabel();
          this.errorMsg = null;
          this.lastSuccessMsg = null;
          this.slideDir = "none";
          this.render();
        }
        return;
      }

      const pickRole = t.closest<HTMLElement>("[data-pick-role]");
      if (pickRole) {
        const rawRole = pickRole.dataset.pickRole;
        if (rawRole === "poe_bridge") {
          this.deviceKind = "poe_bridge";
          this.timerLabel = "PoE Bridge";
          this.errorMsg = null;
          this.lastSuccessMsg = null;
          this.slideDir = "none";
          this.render();
          return;
        }
        const nextRole: "hub" | "spoke" = rawRole === "spoke" ? "spoke" : "hub";
        if (this.deviceKind !== "timer" || nextRole !== this.timerRole) {
          this.deviceKind = "timer";
          this.timerRole = nextRole;
          this.timerLabel = nextRole === "hub" ? "H1" : this.suggestSpokeLabel();
          this.errorMsg = null;
          this.lastSuccessMsg = null;
          this.slideDir = "none";
          this.render();
        }
        return;
      }

      const pickHubLink = t.closest<HTMLButtonElement>("[data-hub-link]");
      if (pickHubLink) {
        if (pickHubLink.disabled) return;
        const next: HubLink = pickHubLink.dataset.hubLink === "ble" ? "ble" : "usb";
        if (next !== this.hubLink) {
          this.hubLink = next;
          storeHubLink(next);
          this.errorMsg = null;
          this.lastSuccessMsg = null;
          this.slideDir = "none";
          this.render();
        }
        return;
      }

      const pickAntenna = t.closest<HTMLButtonElement>("[data-antenna-mode]");
      if (pickAntenna) {
        if (pickAntenna.disabled) return;
        const nextAnt: AntennaMode = pickAntenna.dataset.antennaMode === "external" ? "external" : "ceramic";
        if (nextAnt !== this.antennaMode) {
          this.antennaMode = nextAnt;
          storeAntennaMode(nextAnt);
          this.errorMsg = null;
          this.lastSuccessMsg = null;
          this.slideDir = "none";
          this.render();
        }
        return;
      }

      if (t.closest("[data-wizard-next]")) {
        this.advanceStep();
        return;
      }

      if (t.closest("[data-wizard-prev]")) {
        this.retreatStep();
        return;
      }

      if (t.closest("[data-finish-wizard]") || t.closest("[data-flash-another]")) {
        this.errorMsg = null;
        this.detectSuccessMsg = null;
        this.lastSuccessMsg = null;
        this.progress = null;
        if (this.role === "spoke") {
          this.timerLabel = this.suggestSpokeLabel();
        }
        this.goToStep("device", "prev");
        return;
      }

      if (t.closest("[data-detect-board]")) {
        void this.detectBoardNow();
        return;
      }

      if (t.closest("[data-flash-usb]")) {
        void this.flashUsb();
        return;
      }

      if (t.closest("[data-download-bin]")) {
        void this.downloadBin();
        return;
      }
    });

    this.listen(el, "keydown", (e) => {
      if (e.key === "Enter") {
        const target = e.target as HTMLElement;
        if (target.matches("[data-timer-label]")) {
          e.preventDefault();
          this.advanceStep();
        }
      }
    });

    this.listen(el, "change", (e) => {
      const target = e.target as HTMLInputElement | HTMLSelectElement;
      if (target.matches("[data-timer-label]")) {
        this.timerLabel = (target as HTMLSelectElement).value;
        this.errorMsg = null;
        return;
      }
      if (target.matches("[data-firmware-board]")) {
        const nextSel: BoardSelection = parseBoardSelection((target as HTMLSelectElement).value);
        if (nextSel !== this.boardSelection) {
          this.boardSelection = nextSel;
          storeBoardSelection(nextSel);
          this.errorMsg = null;
          this.detectSuccessMsg = null;
          this.lastSuccessMsg = null;
          this.slideDir = "none";
          this.render();
        }
        return;
      }
      if (target.matches("[data-erase-before-flash]")) {
        this.keepFingerprint = !(target as HTMLInputElement).checked;
        this.slideDir = "none";
        this.render();
      }
    });

    const unsubPool = usbPool.onChange(() => {
      if (!this.busy && this.step === "flash") {
        this.slideDir = "none";
        this.render();
      }
    });
    this.onDispose(unsubPool);
    let disposed = false;
    this.onDispose(() => {
      disposed = true;
    });
    void probeBleFirmwareImage().then((ok) => {
      if (disposed) return;
      this.bleImageAvailable = ok;
      if (!this.busy) {
        this.slideDir = "none";
        this.render();
      }
    });
    void probeBoardFirmwareImage("waveshare_c5_zero", "usb").then((ok) => {
      if (disposed) return;
      this.waveshareUsbImageAvailable = ok;
      if (!this.busy) {
        this.slideDir = "none";
        this.render();
      }
    });
    void probeBoardFirmwareImage("waveshare_c5_zero", "ble").then((ok) => {
      if (disposed) return;
      this.waveshareBleImageAvailable = ok;
      if (!this.busy) {
        this.slideDir = "none";
        this.render();
      }
    });
    void probeBoardFirmwareImage("waveshare_c5_wifi6_kit", "usb").then((ok) => {
      if (disposed) return;
      this.waveshareKitUsbImageAvailable = ok;
      if (!this.busy) {
        this.slideDir = "none";
        this.render();
      }
    });
    void probeBoardFirmwareImage("waveshare_c5_wifi6_kit", "ble").then((ok) => {
      if (disposed) return;
      this.waveshareKitBleImageAvailable = ok;
      if (!this.busy) {
        this.slideDir = "none";
        this.render();
      }
    });
    void probeBoardFirmwareImage("waveshare_c5_mini_kit", "usb").then((ok) => {
      if (disposed) return;
      this.waveshareMiniKitUsbImageAvailable = ok;
      if (!this.busy) {
        this.slideDir = "none";
        this.render();
      }
    });
    void probeBoardFirmwareImage("waveshare_c5_mini_kit", "ble").then((ok) => {
      if (disposed) return;
      this.waveshareMiniKitBleImageAvailable = ok;
      if (!this.busy) {
        this.slideDir = "none";
        this.render();
      }
    });
    void probeBoardFirmwareImage("waveshare_c5_pico", "usb").then((ok) => {
      if (disposed) return;
      this.wavesharePicoUsbImageAvailable = ok;
      if (!this.busy) {
        this.slideDir = "none";
        this.render();
      }
    });
    void probeBoardFirmwareImage("waveshare_c5_pico", "ble").then((ok) => {
      if (disposed) return;
      this.wavesharePicoBleImageAvailable = ok;
      if (!this.busy) {
        this.slideDir = "none";
        this.render();
      }
    });
    void probePoeBridgeFirmwareImage().then((ok) => {
      if (disposed) return;
      this.poeBridgeImageAvailable = ok;
      if (!this.busy) {
        this.slideDir = "none";
        this.render();
      }
    });
    this.onDispose(
      subscribeAppTheme(() => {
        if (!this.busy) {
          this.slideDir = "none";
          this.render();
        }
      })
    );

    this.render();
  }

  private get orderedSteps(): Array<{ id: WizardStepId; title: string; short: string }> {
    if (this.deviceKind === "poe_bridge") {
      return [
        { id: "device", title: "Select device", short: "Device" },
        { id: "flash", title: "Flash bridge", short: "Flash" },
      ];
    }
    return [
      { id: "device", title: "Select device", short: "Device" },
      { id: "network", title: "Select role", short: "Role" },
      { id: "identity", title: "Configure timer", short: "Configure" },
      { id: "flash", title: "Flash timer", short: "Flash" },
    ];
  }

  private goToStep(next: WizardStepId, dir: "next" | "prev" | "none"): void {
    this.step = next;
    this.slideDir = dir;
    this.errorMsg = null;
    this.detectSuccessMsg = null;
    this.lastSuccessMsg = null;
    this.progress = null;
    this.render();
  }

  private navigateToStep(target: WizardStepId): void {
    const steps = this.orderedSteps.map((s) => s.id);
    const curIdx = steps.indexOf(this.step);
    const targetIdx = steps.indexOf(target);
    if (targetIdx === -1 || targetIdx === curIdx) return;

    if (targetIdx > curIdx && this.deviceKind === "timer") {
      const idIdx = steps.indexOf("identity");
      if (idIdx >= 0 && curIdx <= idIdx && targetIdx > idIdx) {
        if (!this.validateIdentityStep()) return;
      }
    }

    this.goToStep(target, targetIdx > curIdx ? "next" : "prev");
  }

  private labelOptionsForRole(role: "hub" | "spoke" | "poe_bridge" = this.role): string[] {
    if (role === "poe_bridge") return ["PoE Bridge"];
    return role === "hub" ? ["H1"] : ["T1", "T2", "T3", "T4", "T5", "T6"];
  }

  private normalizeLabelForRole(raw: string, role: "hub" | "spoke" | "poe_bridge" = this.role): string {
    if (role === "poe_bridge") return "PoE Bridge";
    if (role === "hub") return "H1";
    const clean = raw.trim().toUpperCase();
    const opts = this.labelOptionsForRole("spoke");
    if (opts.includes(clean)) return clean;
    return this.suggestSpokeLabel();
  }

  private validateIdentityStep(): boolean {
    this.timerLabel = this.normalizeLabelForRole(this.timerLabel, this.role);
    return true;
  }

  private advanceStep(): void {
    if (this.step === "device") {
      if (this.deviceKind === "poe_bridge") {
        this.goToStep("flash", "next");
      } else {
        this.goToStep("network", "next");
      }
      return;
    }
    if (this.step === "network") {
      this.goToStep("identity", "next");
      return;
    }
    if (this.step === "identity") {
      if (!this.validateIdentityStep()) return;
      this.goToStep("flash", "next");
    }
  }

  private retreatStep(): void {
    if (this.step === "flash") {
      this.goToStep(this.deviceKind === "poe_bridge" ? "device" : "identity", "prev");
      return;
    }
    if (this.step === "identity") {
      this.goToStep("network", "prev");
      return;
    }
    if (this.step === "network") {
      this.goToStep("device", "prev");
    }
  }

  private get roleLabel(): string {
    return this.role === "hub" ? "Hub" : this.role === "poe_bridge" ? "PoE Bridge" : "Spoke";
  }

  private get resolvedBoard(): TimerBoard {
    return this.boardSelection === "auto" ? "xiao_c5" : this.boardSelection;
  }

  private get selectedBoardSpec(): TimerBoardSpec {
    return getTimerBoardSpec(this.resolvedBoard);
  }

  private get effectiveAntennaMode(): AntennaMode {
    return this.boardSelection !== "auto" && this.selectedBoardSpec.hasAntennaSwitch ? this.antennaMode : "ceramic";
  }

  private bleImageAvailableForBoard(board: TimerBoard): boolean | null {
    if (board === "waveshare_c5_zero") return this.waveshareBleImageAvailable;
    if (board === "waveshare_c5_wifi6_kit") return this.waveshareKitBleImageAvailable;
    if (board === "waveshare_c5_mini_kit") return this.waveshareMiniKitBleImageAvailable;
    if (board === "waveshare_c5_pico") return this.wavesharePicoBleImageAvailable;
    return this.bleImageAvailable;
  }

  private get currentBleImageAvailable(): boolean | null {
    if (this.boardSelection === "auto") return this.bleImageAvailable;
    return this.bleImageAvailableForBoard(this.boardSelection);
  }

  /** Hub link actually used for the next flash: Bluetooth only for a Hub when the selected board's BLE image exists. */
  private get effectiveHubLink(): HubLink {
    return this.role === "hub" && this.hubLink === "ble" && this.currentBleImageAvailable === true ? "ble" : "usb";
  }

  /** Firmware image file the next flash / download will use (resolves `"auto"` to the default XIAO image until USB probe runs). */
  public get selectedImageName(): string {
    return firmwareImageNameFor(this.role, this.effectiveHubLink, this.resolvedBoard);
  }

  private async detectBoardNow(): Promise<void> {
    if (this.busy || this.detectingBoard) return;
    const useEsptool = flasherUsesWebSerial();
    if (!useEsptool && !isSimulatedUsbMode()) {
      this.errorMsg = FLASHER_NEEDS_WEBSERIAL;
      this.slideDir = "none";
      this.render();
      return;
    }
    const pendingPortPromise = useEsptool ? acquireEspSerialPort() : null;
    this.detectingBoard = true;
    this.errorMsg = null;
    this.detectSuccessMsg = null;
    this.lastSuccessMsg = null;
    this.slideDir = "none";
    this.render();
    try {
      if (useEsptool && pendingPortPromise) {
        const detected = await detectTimerBoardWithWebSerial(pendingPortPromise);
        this.boardSelection = detected.board;
        storeBoardSelection(detected.board);
        this.detectSuccessMsg = `Detected ${detected.boardName} (${detected.reason}).`;
      } else {
        const simPort = await pickUsbPort({ showAllPorts: this.showAllPorts, transport: "usb" });
        const existingSlot = usbPool.findOwnerOfPort(simPort);
        const snap =
          existingSlot && existingSlot.connected
            ? await existingSlot.readSnapshot().catch(() => null)
            : await readIdentityOverWebSerial(simPort as unknown as WebSerialPort, 350).catch(() => null);
        const simBoard: TimerBoard =
          snap?.status?.board === "waveshare_c5_zero" ||
          snap?.status?.board === "waveshare_c5_wifi6_kit" ||
          snap?.status?.board === "waveshare_c5_mini_kit" ||
          snap?.status?.board === "waveshare_c5_pico"
            ? snap.status.board
            : "xiao_c5";
        const spec = getTimerBoardSpec(simBoard);
        this.boardSelection = simBoard;
        storeBoardSelection(simBoard);
        this.detectSuccessMsg = `Detected ${spec.name}.`;
      }
    } catch (err) {
      if (isUnknownEspBoardError(err)) {
        this.errorMsg = null;
        this.showUndetectedBoardModal();
        return;
      }
      const msg = err instanceof Error ? err.message : String(err);
      if (!/No port selected|aborted|cancelled/i.test(msg)) {
        this.errorMsg = msg;
      }
    } finally {
      this.detectingBoard = false;
      this.slideDir = "none";
      this.render();
    }
  }

  private getModalMountParent(): HTMLElement {
    const rootNode = this.el.getRootNode();
    return rootNode instanceof ShadowRoot
      ? rootNode.querySelector<HTMLElement>(".docs-flasher-theme-root") ?? document.body
      : document.body;
  }

  /**
   * Prompts the user at flash time when `Auto-detect` discovers a board with two physical antennas
   * (`Waveshare ESP32-C5-Zero`: onboard ceramic vs external U.FL / IPEX-1), defaulting to `ceramic`.
   * Uses the standard `.slaprf-modal-backdrop` + `.slaprf-modal.card` structure and updates selection
   * in place so touch / mobile view gestures never lose their DOM target.
   */
  private promptDualAntennaChoice(boardName: string): Promise<AntennaMode> {
    const mountParent = this.getModalMountParent();

    return new Promise<AntennaMode>((resolve, reject) => {
      let selected: AntennaMode = "ceramic";
      const backdrop = document.createElement("div");
      backdrop.className = "slaprf-modal-backdrop";
      backdrop.dataset.antennaPromptModal = "1";
      backdrop.setAttribute("role", "dialog");
      backdrop.setAttribute("aria-modal", "true");
      backdrop.setAttribute("aria-label", "Choose Antenna");

      backdrop.innerHTML = `
        <div class="slaprf-modal card" role="document">
          <div class="slaprf-modal-head">
            <div class="slaprf-modal-title-row">
              <span class="slaprf-modal-icon">${icons.wifi(17)}</span>
              <h3>Choose Antenna</h3>
            </div>
            <button type="button" class="btn btn-ghost btn-xs" data-antenna-prompt-cancel="1" aria-label="Close">
              ${icons.close(15)}
            </button>
          </div>
          <div class="slaprf-modal-body">
            <div class="slaprf-modal-msg">
              <p>Detected <strong>${esc(boardName)}</strong>. This board contains two antennas. Which antenna do you want to use?</p>
            </div>
            <div class="flasher-ant-choice-list" role="radiogroup" aria-label="5.8 GHz antenna">
              <button
                type="button"
                role="radio"
                aria-checked="true"
                class="flasher-ant-choice-row is-selected"
                data-antenna-prompt-pick="ceramic"
              >
                <span class="flasher-ant-choice-radio" aria-hidden="true"></span>
                <span class="flasher-ant-choice-copy">
                  <strong>Onboard Ceramic</strong>
                  <span>Uses the built-in 2.4 / 5 GHz ceramic antenna on the board.</span>
                </span>
              </button>
              <button
                type="button"
                role="radio"
                aria-checked="false"
                class="flasher-ant-choice-row"
                data-antenna-prompt-pick="external"
              >
                <span class="flasher-ant-choice-radio" aria-hidden="true"></span>
                <span class="flasher-ant-choice-copy">
                  <strong>External U.FL / IPEX</strong>
                  <span>Uses an external 2.4 / 5 GHz antenna connected to the IPEX-1 socket.</span>
                </span>
              </button>
            </div>
          </div>
          <div class="slaprf-modal-foot">
            <button type="button" class="btn btn-ghost" data-antenna-prompt-cancel="1">Cancel</button>
            <button type="button" class="btn btn-armed" data-antenna-prompt-confirm="1">
              ${icons.check(15)}
              <span>Continue &amp; Flash</span>
            </button>
          </div>
        </div>`;

      const syncSelection = () => {
        backdrop.querySelectorAll<HTMLElement>("[data-antenna-prompt-pick]").forEach((btn) => {
          const isSel = btn.dataset.antennaPromptPick === selected;
          btn.classList.toggle("is-selected", isSel);
          btn.setAttribute("aria-checked", isSel ? "true" : "false");
        });
      };

      const cleanup = () => {
        window.removeEventListener("keydown", onKeyDown, true);
        backdrop.remove();
      };
      const cancel = () => {
        cleanup();
        reject(new Error("Cancelled."));
      };
      const onKeyDown = (ev: KeyboardEvent) => {
        if (ev.key === "Escape") {
          ev.preventDefault();
          ev.stopPropagation();
          cancel();
        }
      };

      backdrop.addEventListener("click", (ev) => {
        const t = ev.target as HTMLElement | null;
        if (!t) return;
        if (t === backdrop || t.closest("[data-antenna-prompt-cancel]")) {
          cancel();
          return;
        }
        const pickBtn = t.closest<HTMLElement>("[data-antenna-prompt-pick]");
        if (pickBtn) {
          selected = pickBtn.dataset.antennaPromptPick === "external" ? "external" : "ceramic";
          syncSelection();
          return;
        }
        if (t.closest("[data-antenna-prompt-confirm]")) {
          cleanup();
          resolve(selected);
        }
      });

      window.addEventListener("keydown", onKeyDown, true);
      mountParent.appendChild(backdrop);
      backdrop.querySelector<HTMLButtonElement>("[data-antenna-prompt-confirm]")?.focus();
    });
  }

  /**
   * Shown when `Auto-detect` connects to an ESP32-C5 board whose exact variant could not be identified,
   * offering a one-click jump back to Step 3 (`Configure Hub` / `Configure Spoke`) to select firmware manually.
   */
  private showUndetectedBoardModal(): void {
    const mountParent = this.getModalMountParent();
    mountParent.querySelectorAll("[data-undetected-board-modal]").forEach((el) => el.remove());

    const backdrop = document.createElement("div");
    backdrop.className = "slaprf-modal-backdrop";
    backdrop.dataset.undetectedBoardModal = "1";
    backdrop.setAttribute("role", "dialog");
    backdrop.setAttribute("aria-modal", "true");
    backdrop.setAttribute("aria-label", "Could Not Auto-Detect Board");

    backdrop.innerHTML = `
      <div class="slaprf-modal card" role="document">
        <div class="slaprf-modal-head">
          <div class="slaprf-modal-title-row">
            <span class="slaprf-modal-icon">${icons.alertTriangle(17)}</span>
            <h3>Could Not Auto-Detect Board</h3>
          </div>
          <button type="button" class="btn btn-ghost btn-xs" data-undetected-close="1" aria-label="Close">
            ${icons.close(15)}
          </button>
        </div>
        <div class="slaprf-modal-body">
          <div class="slaprf-modal-msg">
            <p>SlapRF connected to an ESP32-C5 chip over USB, but could not automatically identify which board model it is.</p>
            <p>Go back to Step 3 and select your board firmware from the <strong>Firmware</strong> dropdown.</p>
          </div>
        </div>
        <div class="slaprf-modal-foot">
          <button type="button" class="btn btn-ghost" data-undetected-close="1">Cancel</button>
          <button type="button" class="btn btn-armed" data-undetected-goto-step3="1">
            <span>Select Firmware in Step 3</span>
            ${icons.chevronRight(15)}
          </button>
        </div>
      </div>`;

    const cleanup = () => {
      window.removeEventListener("keydown", onKeyDown, true);
      backdrop.remove();
    };
    const onKeyDown = (ev: KeyboardEvent) => {
      if (ev.key === "Escape") {
        ev.preventDefault();
        ev.stopPropagation();
        cleanup();
      }
    };

    backdrop.addEventListener("click", (ev) => {
      const t = ev.target as HTMLElement | null;
      if (!t) return;
      if (t === backdrop || t.closest("[data-undetected-close]")) {
        cleanup();
        return;
      }
      if (t.closest("[data-undetected-goto-step3]")) {
        cleanup();
        this.errorMsg = null;
        if (this.step !== "identity") {
          this.goToStep("identity", "prev");
        }
        window.requestAnimationFrame(() => {
          const sel = this.el.querySelector<HTMLSelectElement>("[data-firmware-board]");
          if (sel) openCustomSelect(sel);
        });
      }
    });

    window.addEventListener("keydown", onKeyDown, true);
    mountParent.appendChild(backdrop);
    backdrop.querySelector<HTMLButtonElement>("[data-undetected-goto-step3]")?.focus();
  }

  /** Next spoke name (T1–T6) not already used by a detected timer or one flashed this session. */
  private suggestSpokeLabel(): string {
    const taken = new Set<string>();
    for (const d of this.store.detectedTimers) {
      if (!d.isHub && d.timerLabel) taken.add(d.timerLabel.trim().toUpperCase());
    }
    for (const key of this.flashedNodes) {
      if (key.startsWith("spoke:")) taken.add(key.slice(6));
    }
    for (let n = 1; n <= 6; n++) {
      if (!taken.has(`T${n}`)) return `T${n}`;
    }
    return "T1";
  }

  public applyReadout(info: TimerReadout): void {
    recordKnownTimerReadout(info);
    if (this.busy) return;
    this.deviceKind = "timer";
    this.timerRole = info.role;
    this.timerLabel = this.normalizeLabelForRole(info.timerLabel || "", info.role);
    if (
      info.status?.board === "waveshare_c5_zero" ||
      info.status?.board === "waveshare_c5_wifi6_kit" ||
      info.status?.board === "waveshare_c5_mini_kit" ||
      info.status?.board === "waveshare_c5_pico"
    ) {
      this.boardSelection = info.status.board;
      storeBoardSelection(this.boardSelection);
    } else if (info.status && !info.status.board) {
      this.boardSelection = "xiao_c5";
      storeBoardSelection(this.boardSelection);
    }
    const readAnt = info.status?.ant ?? info.antennaMode;
    if (readAnt === "external" || readAnt === "ceramic") {
      this.antennaMode = readAnt;
      storeAntennaMode(readAnt);
    }
    this.slideDir = "none";
    this.render();
  }

  /** Re-reads stored antenna and Hub link preferences while keeping Firmware on `Auto-detect` by default. */
  public syncStoredPrefs(): void {
    if (this.busy) return;
    this.boardSelection = "auto";
    this.antennaMode = loadStoredAntenna();
    this.hubLink = loadStoredHubLink();
    this.slideDir = "none";
    this.render();
  }

  /** Pre-selects a board role ("hub" | "spoke" | "poe_bridge") when launched from contextual docs buttons. */
  public selectRole(nextRole: "hub" | "spoke" | "poe_bridge"): void {
    if (this.busy) return;
    if (nextRole === "poe_bridge") {
      this.deviceKind = "poe_bridge";
      this.timerLabel = "PoE Bridge";
      this.step = "flash";
    } else {
      this.deviceKind = "timer";
      this.timerRole = nextRole;
      this.timerLabel = nextRole === "hub" ? "H1" : this.suggestSpokeLabel();
      this.step = "network";
    }
    this.errorMsg = null;
    this.lastSuccessMsg = null;
    this.progress = null;
    this.slideDir = "none";
    this.render();
  }

  /**
   * Non-interactive remote board auto-detection driven by MCP (`POST /v1/firmware:detect`)
   * inside the open `#/flasher` UI tab. Updates the wizard's Firmware dropdown and status banner live on screen.
   */
  public async runRemoteDetect(rawPortName?: string): Promise<Record<string, unknown>> {
    if (this.busy || this.detectingBoard) {
      throw new Error("Flasher UI is currently busy with another operation.");
    }
    this.deviceKind = "timer";
    this.step = "identity";
    this.detectingBoard = true;
    this.errorMsg = null;
    this.detectSuccessMsg = null;
    this.lastSuccessMsg = null;
    this.slideDir = "none";
    this.render();

    try {
      const { port, portName } = await resolveFlasherSerialPort(rawPortName, false);
      const detected = await detectTimerBoardWithWebSerial(Promise.resolve(port));
      this.boardSelection = detected.board;
      storeBoardSelection(detected.board);
      this.detectSuccessMsg = `Detected ${detected.boardName} (${detected.reason}).`;
      return {
        ok: true,
        portName,
        detectedBoard: detected,
      };
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err);
      this.errorMsg = msg;
      throw err instanceof Error ? err : new Error(msg);
    } finally {
      this.detectingBoard = false;
      this.slideDir = "none";
      this.render();
    }
  }

  /**
   * Non-interactive remote firmware flash driven by MCP (`POST /v1/firmware:flash`)
   * inside the open `#/flasher` UI tab. Switches the wizard to Step 4 (`Ready to flash`),
   * renders live `0% -> 100%` progress bars on screen via `esptool-js`, and returns the verified readout.
   */
  public async runRemoteFlash(params: {
    portName?: string;
    target?: string;
    board?: string;
    role?: string;
    hubLink?: string;
    timerLabel?: string;
    keepFingerprint?: boolean;
    fingerprint?: string;
    antennaMode?: string;
  }): Promise<Record<string, unknown>> {
    if (this.busy || this.detectingBoard) {
      throw new Error("Flasher UI is currently busy with another operation.");
    }
    const rawTarget = (params.target || "").trim().toLowerCase();
    const isBridgeTarget = rawTarget === "p4_poe_bridge" || rawTarget === "s3_eth_poe_bridge" || rawTarget === "poe_bridge";

    if (isBridgeTarget) {
      this.deviceKind = "poe_bridge";
      this.timerLabel = "PoE Bridge";
      this.step = "flash";
      this.busy = true;
      this.errorMsg = null;
      this.lastSuccessMsg = null;
      this.slideDir = "none";
      this.progress = {
        stage: "connecting",
        percent: 1,
        detail: "Preparing PoE Bridge USB serial port…",
      };
      this.render();

      const onProgress = (p: FlashProgress) => {
        this.progress = p;
        this.slideDir = "none";
        if (!this.updateProgressInPlace("PoE Bridge")) {
          this.render();
        }
      };

      try {
        const { port, portName } = await resolveFlasherSerialPort(params.portName, true);
        let explicitBytes: Uint8Array | null = null;
        if (rawTarget === "s3_eth_poe_bridge") {
          explicitBytes = (await fetchPoeBridgeFirmwareBin("esp32s3")).bytes;
        } else if (rawTarget === "p4_poe_bridge") {
          explicitBytes = (await fetchPoeBridgeFirmwareBin("esp32p4")).bytes;
        }
        const verified = await flashPoeBridgeWithEsptool(port, explicitBytes, onProgress);
        this.flashedNodes.add("poe_bridge");
        const ipPart = verified?.ip && verified.ip !== "0.0.0.0" ? ` · IP ${verified.ip}:5480` : "";
        this.lastSuccessMsg = verified
          ? `PoE Bridge flashed (${verified.board} · ${verified.fw}${ipPart}). Connect over Ethernet on Network → SlapRF (Network).`
          : "PoE Bridge flashed. Connect your Hub and PoE Ethernet cable, then connect on Network → SlapRF (Network).";
        return {
          ok: true,
          portName,
          target: verified?.board && /S3/i.test(verified.board) ? "s3_eth_poe_bridge" : "p4_poe_bridge",
          verified,
          message: this.lastSuccessMsg,
        };
      } catch (err) {
        const msg = err instanceof Error ? err.message : String(err);
        this.errorMsg = msg;
        throw err instanceof Error ? err : new Error(msg);
      } finally {
        this.busy = false;
        this.progress = null;
        this.slideDir = "none";
        this.render();
      }
    }

    const nextRole: "hub" | "spoke" = (params.role || "").trim().toLowerCase() === "spoke" ? "spoke" : "hub";
    const nextLink: HubLink = nextRole === "hub" && (params.hubLink || "").trim().toLowerCase() === "ble" ? "ble" : "usb";
    const rawBoard = (params.board || "").trim().toLowerCase();
    const parsedBoard: BoardSelection =
      rawBoard === "xiao_c5" ||
      rawBoard === "waveshare_c5_zero" ||
      rawBoard === "waveshare_c5_wifi6_kit" ||
      rawBoard === "waveshare_c5_mini_kit" ||
      rawBoard === "waveshare_c5_pico"
        ? rawBoard
        : "auto";
    const explicitFP = /^[0-9a-f]{8}$/i.test((params.fingerprint || "").trim())
      ? params.fingerprint!.trim().toUpperCase()
      : undefined;
    const rawAnt = (params.antennaMode || "").trim().toLowerCase();
    const explicitAnt: AntennaMode | undefined =
      rawAnt === "external" || rawAnt === "ufl" || rawAnt === "ipex"
        ? "external"
        : rawAnt === "onboard" || rawAnt === "ceramic"
          ? "ceramic"
          : undefined;

    this.deviceKind = "timer";
    this.timerRole = nextRole;
    this.hubLink = nextLink;
    this.boardSelection = parsedBoard;
    if (explicitAnt) {
      this.antennaMode = explicitAnt;
      storeAntennaMode(explicitAnt);
    }
    const cleanLabel = this.normalizeLabelForRole(
      (params.timerLabel || "").trim() || (nextRole === "hub" ? "H1" : this.suggestSpokeLabel()),
      nextRole
    );
    this.timerLabel = cleanLabel;
    this.keepFingerprint = explicitFP ? false : params.keepFingerprint !== false;
    this.step = "flash";
    this.busy = true;
    this.errorMsg = null;
    this.lastSuccessMsg = null;
    this.slideDir = "none";
    this.progress = {
      stage: "connecting",
      percent: 1,
      detail: `Preparing USB port to flash ${cleanLabel}…`,
    };
    this.render();

    const bleHub = this.role === "hub" && nextLink === "ble";
    const label = `${this.role === "hub" ? (bleHub ? "Bluetooth Hub" : "Hub") : "Spoke"} "${cleanLabel}"`;
    const onProgress = (p: FlashProgress) => {
      this.progress = p;
      this.slideDir = "none";
      if (!this.updateProgressInPlace(cleanLabel)) {
        this.render();
      }
    };

    try {
      const { port: flashedPort, portName } = await resolveFlasherSerialPort(params.portName, false);
      let autoDetectedLabel = "";
      let resolvedBoardId: TimerBoard = this.resolvedBoard;

      const written =
        this.boardSelection === "auto"
          ? await flashXiaoC5WithEsptool(
              flashedPort,
              async (detected, existing) => {
                const targetBoard = detected.board;
                resolvedBoardId = targetBoard;
                autoDetectedLabel = detected.boardName;
                const targetBleOk = this.bleImageAvailableForBoard(targetBoard);
                const targetLink: HubLink =
                  this.role === "hub" && this.hubLink === "ble" && targetBleOk !== false ? "ble" : "usb";
                const targetSpec = getTimerBoardSpec(targetBoard);
                let targetAnt: AntennaMode = "ceramic";
                if (targetSpec.hasAntennaSwitch) {
                  const existingAnt = existing?.status?.ant ?? existing?.antennaMode;
                  targetAnt =
                    explicitAnt ?? (existingAnt === "external" ? "external" : this.antennaMode === "external" ? "external" : "ceramic");
                  this.antennaMode = targetAnt;
                  storeAntennaMode(targetAnt);
                }
                const { bytes } = await this.api.fetchFirmwareImage(
                  this.role,
                  cleanLabel,
                  explicitFP,
                  targetLink,
                  targetBoard,
                  targetAnt
                );
                return { bytes, boardName: detected.boardName };
              },
              label,
              onProgress,
              this.keepFingerprint,
              true
            )
          : await flashXiaoC5WithEsptool(
              flashedPort,
              async (detected) => {
                const explicitBoard = this.boardSelection as TimerBoard;
                resolvedBoardId = explicitBoard;
                if (explicitBoard === "waveshare_c5_wifi6_kit" && detected.flashMB > 0 && detected.flashMB < 16) {
                  throw new Error(
                    `Connected board has ${detected.flashMB} MB flash (${detected.boardName}), which cannot run Waveshare ESP32-C5-WIFI6-KIT (16 MB) firmware.`
                  );
                }
                const targetLink: HubLink =
                  this.role === "hub" && this.hubLink === "ble" && this.bleImageAvailableForBoard(explicitBoard) !== false
                    ? "ble"
                    : "usb";
                const { bytes } = await this.api.fetchFirmwareImage(
                  this.role,
                  cleanLabel,
                  explicitFP,
                  targetLink,
                  explicitBoard,
                  explicitAnt ?? this.effectiveAntennaMode
                );
                return { bytes, boardName: getTimerBoardSpec(explicitBoard).name };
              },
              label,
              onProgress,
              this.keepFingerprint
            );

      if (written) {
        recordKnownTimerReadout(written);
        this.onReadout?.(written);
      }
      if (!this.store.simulatorRunning) {
        await this.api.provisionTimer(this.role, cleanLabel, written?.fingerprint ?? "");
      }
      this.flashedNodes.add(this.role === "hub" ? "hub" : `spoke:${cleanLabel.toUpperCase()}`);

      let autoConnectedHub = false;
      if (
        this.role === "hub" &&
        !bleHub &&
        !this.store.simulatorRunning &&
        capabilitiesSnapshot().portable &&
        isBackendRawWebSerialPort(flashedPort) &&
        !usbPool.slots.some((s) => s.connected)
      ) {
        const slot0 = usbPool.slots[0];
        if (slot0) {
          await slot0
            .connectWithPort(createBackendPortHandle(flashedPort.portName), false, 2400)
            .catch(() => undefined);
          autoConnectedHub = slot0.connected;
        }
      }

      const fpNote = written?.fingerprintKept
        ? `kept its fingerprint ${written.fingerprint}`
        : `got new fingerprint ${written?.fingerprint ?? ""}`;
      const verified = written?.verified;
      const verifyNote = verified
        ? ` Read back OK: ${verified.timerLabel || cleanLabel} · ${verified.role === "hub" ? "Hub" : "Spoke"} · ${verified.firmwareVersion}.`
        : " The board did not answer the readback yet.";
      const readyNote = autoConnectedHub
        ? " Hub H1 is now connected over USB and ready to time laps."
        : bleHub
          ? " Connect to it from the SlapRF app over Bluetooth."
          : "";
      const autoPrefix = autoDetectedLabel ? `Auto-detected ${autoDetectedLabel} · ` : "";
      this.lastSuccessMsg = `${autoPrefix}${label} flashed (${fpNote}).${verifyNote}${readyNote}`;

      return {
        ok: true,
        portName,
        target: "timer",
        board: resolvedBoardId,
        role: this.role,
        hubLink: bleHub ? "ble" : "usb",
        timerLabel: cleanLabel,
        fingerprint: written?.fingerprint ?? "",
        fingerprintKept: Boolean(written?.fingerprintKept),
        firmwareVersion: written?.firmwareVersion || LATEST_FIRMWARE_VERSION,
        detectedBoard: written?.detectedBoard ?? null,
        verified: verified ?? null,
        autoConnectedHub,
        message: this.lastSuccessMsg,
      };
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err);
      this.errorMsg = msg;
      throw err instanceof Error ? err : new Error(msg);
    } finally {
      this.busy = false;
      this.progress = null;
      this.slideDir = "none";
      this.render();
    }
  }

  private async flashUsb(): Promise<void> {
    if (!this.validateIdentityStep()) {
      return;
    }
    if (this.role === "poe_bridge") {
      await this.flashPoeBridge();
      return;
    }
    const cleanLabel = this.timerLabel.trim();
    const bleHub = this.role === "hub" && this.effectiveHubLink === "ble";
    const label = `${this.role === "hub" ? (bleHub ? "Bluetooth Hub" : "Hub") : "Spoke"} "${cleanLabel}"`;
    const useEsptool = flasherUsesWebSerial();
    // Acquire the WebSerial port synchronously inside the click handler before re-rendering DOM.
    const pendingPortPromise = useEsptool ? acquireEspSerialPort() : null;

    this.busy = true;
    this.errorMsg = null;
    this.lastSuccessMsg = null;
    this.slideDir = "none";
    this.progress = {
      stage: "connecting",
      percent: 1,
      detail:
        this.boardSelection === "auto"
          ? "Select the ESP32-C5 USB port to auto-detect and flash…"
          : `Select the ${this.selectedBoardSpec.shortName} USB port to flash…`,
    };
    this.render();

    const onProgress = (p: FlashProgress) => {
      this.progress = p;
      this.slideDir = "none";
      if (!this.updateProgressInPlace(cleanLabel)) {
        this.render();
      }
    };

    try {
      let written: TimerReadout | null;
      let flashedPort: WebSerialPort | null = null;
      let autoDetectedLabel = "";
      if (useEsptool && pendingPortPromise) {
        flashedPort = await pendingPortPromise;
        if (this.boardSelection === "auto") {
          written = await flashXiaoC5WithEsptool(
            flashedPort,
            async (detected) => {
              const targetBoard = detected.board;
              autoDetectedLabel = detected.boardName;
              const targetBleOk = this.bleImageAvailableForBoard(targetBoard);
              const targetLink: HubLink =
                this.role === "hub" && this.hubLink === "ble" && targetBleOk === true ? "ble" : "usb";
              const targetSpec = getTimerBoardSpec(targetBoard);
              let targetAnt: AntennaMode = "ceramic";
              if (targetSpec.hasAntennaSwitch) {
                onProgress({
                  stage: "bootloader",
                  percent: 13,
                  detail: `Detected ${detected.boardName} · waiting for antenna choice…`,
                });
                targetAnt = await this.promptDualAntennaChoice(detected.boardName);
                this.antennaMode = targetAnt;
                storeAntennaMode(targetAnt);
              }
              const { bytes } = await this.api.fetchFirmwareImage(
                this.role,
                cleanLabel,
                undefined,
                targetLink,
                targetBoard,
                targetAnt
              );
              return { bytes, boardName: detected.boardName };
            },
            label,
            onProgress,
            this.keepFingerprint,
            true
          );
        } else {
          const explicitBoard = this.boardSelection;
          written = await flashXiaoC5WithEsptool(
            flashedPort,
            async (detected) => {
              if (explicitBoard === "waveshare_c5_wifi6_kit" && detected.flashMB > 0 && detected.flashMB < 16) {
                throw new Error(
                  `Connected board has ${detected.flashMB} MB flash (${detected.boardName}), which cannot run Waveshare ESP32-C5-WIFI6-KIT (16 MB) firmware. Select Auto-detect or ${detected.boardName} in Step 3.`
                );
              }
              const { bytes } = await this.api.fetchFirmwareImage(
                this.role,
                cleanLabel,
                undefined,
                this.effectiveHubLink,
                explicitBoard,
                this.effectiveAntennaMode
              );
              return { bytes, boardName: getTimerBoardSpec(explicitBoard).name };
            },
            label,
            onProgress,
            this.keepFingerprint
          );
        }
      } else {
        if (!isSimulatedUsbMode()) throw new Error(FLASHER_NEEDS_WEBSERIAL);
        // Simulation / Demo mode: always open the USB device picker so the user chooses which simulated
        // board (such as a newly added Unflashed board or an existing timer) to flash.
        const simPort = await pickUsbPort({
          showAllPorts: this.showAllPorts,
          transport: "usb",
        });
        let simBoard: TimerBoard = this.resolvedBoard;
        let simAnt: AntennaMode = this.effectiveAntennaMode;
        if (this.boardSelection === "auto") {
          const existingSlotForAuto = usbPool.findOwnerOfPort(simPort);
          const snap =
            existingSlotForAuto && existingSlotForAuto.connected
              ? await existingSlotForAuto.readSnapshot().catch(() => null)
              : await readIdentityOverWebSerial(simPort as unknown as WebSerialPort, 350).catch(() => null);
          if (
            snap?.status?.board === "waveshare_c5_zero" ||
            snap?.status?.board === "waveshare_c5_wifi6_kit" ||
            snap?.status?.board === "waveshare_c5_mini_kit" ||
            snap?.status?.board === "waveshare_c5_pico"
          ) {
            simBoard = snap.status.board;
          }
          const detectedSimSpec = getTimerBoardSpec(simBoard);
          autoDetectedLabel = detectedSimSpec.name;
          if (detectedSimSpec.hasAntennaSwitch) {
            onProgress({
              stage: "bootloader",
              percent: 13,
              detail: `Detected ${detectedSimSpec.name} · waiting for antenna choice…`,
            });
            simAnt = await this.promptDualAntennaChoice(detectedSimSpec.name);
            this.antennaMode = simAnt;
            storeAntennaMode(simAnt);
          } else {
            simAnt = "ceramic";
          }
        }
        const simBleOk = this.bleImageAvailableForBoard(simBoard);
        const simLink: HubLink =
          this.role === "hub" && this.hubLink === "ble" && simBleOk === true ? "ble" : "usb";
        onProgress({ stage: "connecting", percent: 1, detail: `Building ${label} firmware image…` });
        const { bytes } = await this.api.fetchFirmwareImage(
          this.role,
          cleanLabel,
          undefined,
          simLink,
          simBoard,
          simAnt
        );
        const existingSlot = usbPool.findOwnerOfPort(simPort);
        const portOwner =
          existingSlot && existingSlot.connected
            ? {
                takeActivePort: async () => {
                  const p = await existingSlot.releasePortForWrite();
                  if (!p) return null;
                  return {
                    port: p,
                    reopen: (opts?: { expectApp?: boolean }) =>
                      existingSlot.reopenPortAfterFlash(p, opts?.expectApp ?? true),
                  };
                },
              }
            : {
                takeActivePort: async () => ({
                  port: simPort,
                  reopen: async () => undefined,
                }),
              };
        written = await flashXiaoC5OverWebSerial(
          bytes,
          label,
          onProgress,
          this.showAllPorts,
          this.keepFingerprint,
          portOwner
        );
        if (this.store.simulatorRunning) {
          await this.api.refresh();
        }
        const verifiedSim =
          existingSlot && existingSlot.connected
            ? await existingSlot.readSnapshot().catch(() => null)
            : await readIdentityOverWebSerial(simPort as unknown as WebSerialPort, 450).catch(() => null);
        if (verifiedSim && written) {
          written = {
            ...written,
            ...verifiedSim,
            fingerprintKept: written.fingerprintKept,
          };
        }
      }

      if (written) {
        recordKnownTimerReadout(written);
        this.onReadout?.(written);
      }
      if (!this.store.simulatorRunning) {
        await this.api.provisionTimer(this.role, cleanLabel, written?.fingerprint ?? "");
      }
      this.flashedNodes.add(this.role === "hub" ? "hub" : `spoke:${cleanLabel.toUpperCase()}`);

      // When flashing Hub H1 on Android or a local SlapRF Server with no Hub connected yet,
      // automatically bring the newly flashed Hub online so the user can jump straight to timing laps.
      let autoConnectedHub = false;
      if (
        this.role === "hub" &&
        !bleHub &&
        !this.store.simulatorRunning &&
        capabilitiesSnapshot().portable &&
        flashedPort &&
        isBackendRawWebSerialPort(flashedPort) &&
        !usbPool.slots.some((s) => s.connected)
      ) {
        const slot0 = usbPool.slots[0];
        if (slot0) {
          await slot0
            .connectWithPort(createBackendPortHandle(flashedPort.portName), false, 2400)
            .catch(() => undefined);
          autoConnectedHub = slot0.connected;
        }
      }

      const fpNote = written?.fingerprintKept
        ? `kept its fingerprint ${written.fingerprint}`
        : `got new fingerprint ${written?.fingerprint ?? ""}`;
      const verified = useEsptool ? (written as { verified?: TimerReadout | null } | null)?.verified : undefined;
      const verifyNote =
        verified === undefined
          ? ""
          : verified
            ? ` Read back OK: ${verified.timerLabel || cleanLabel} · ${verified.role === "hub" ? "Hub" : "Spoke"} · ${verified.firmwareVersion}.`
            : " The board did not answer the readback; unplug and replug it, then use Reader to check.";
      const readyNote = autoConnectedHub
        ? " Hub H1 is now connected over USB and ready to time laps."
        : bleHub
          ? " Connect to it from the SlapRF app over Bluetooth."
          : "";
      const autoPrefix = autoDetectedLabel ? `Auto-detected ${autoDetectedLabel} · ` : "";
      this.lastSuccessMsg = `${autoPrefix}${label} flashed (${fpNote}).${verifyNote}${readyNote}`;
    } catch (err) {
      if (isUnknownEspBoardError(err)) {
        this.errorMsg = null;
        this.showUndetectedBoardModal();
      } else {
        const msg = err instanceof Error ? err.message : String(err);
        if (/No port selected|aborted|cancelled/i.test(msg)) {
          this.errorMsg = null;
        } else {
          this.errorMsg = msg;
        }
      }
    } finally {
      this.busy = false;
      this.progress = null;
      this.slideDir = "none";
      this.render();
    }
  }

  private updateProgressInPlace(cleanLabel: string): boolean {
    if (this.step !== "flash" || !this.progress) return false;
    const statusEl = this.el.querySelector<HTMLElement>(".flasher-progress-status");
    const pctEl = this.el.querySelector<HTMLElement>(".flasher-progress-pct");
    const fillEl = this.el.querySelector<HTMLElement>(".flasher-meter .meter-fill");
    const btnTextEl = this.el.querySelector<HTMLElement>(".flasher-btn-flash span:last-child");
    if (!statusEl || !pctEl || !fillEl) return false;
    const pct = Math.max(0, Math.min(100, Math.round(this.progress.percent)));
    statusEl.textContent = this.progress.detail;
    pctEl.textContent = `${pct}%`;
    fillEl.style.width = `${pct}%`;
    if (btnTextEl) {
      btnTextEl.textContent = `Flashing ${cleanLabel}… (${pct}%)`;
    }
    return true;
  }

  private async flashPoeBridge(): Promise<void> {
    const useEsptool = flasherUsesWebSerial();
    if (!useEsptool && !isSimulatedUsbMode()) {
      this.errorMsg = FLASHER_NEEDS_WEBSERIAL;
      this.render();
      return;
    }
    const pendingPortPromise = useEsptool ? acquirePoeBridgeSerialPort() : null;

    this.busy = true;
    this.errorMsg = null;
    this.lastSuccessMsg = null;
    this.slideDir = "none";
    this.progress = {
      stage: "connecting",
      percent: 1,
      detail: "Select the PoE Bridge USB-C port to flash…",
    };
    this.render();

    const onProgress = (p: FlashProgress) => {
      this.progress = p;
      this.slideDir = "none";
      if (!this.updateProgressInPlace("PoE Bridge")) {
        this.render();
      }
    };

    try {
      if (useEsptool && pendingPortPromise) {
        const port = await pendingPortPromise;
        const verified = await flashPoeBridgeWithEsptool(port, null, onProgress);
        this.flashedNodes.add("poe_bridge");
        const isS3Bridge = Boolean(verified?.board && /S3/i.test(verified.board));
        const ipPart = verified?.ip && verified.ip !== "0.0.0.0" ? ` · IP ${verified.ip}:5480` : "";
        const usbPart = verified?.usbConnected
          ? isS3Bridge
            ? " · UART Hub attached"
            : ` · USB-A attached (${verified.usbVid}:${verified.usbPid})`
          : "";
        this.lastSuccessMsg = verified
          ? `PoE Bridge flashed (${verified.board} · ${verified.fw}${ipPart}${usbPart}). Connect over Ethernet on Network → SlapRF (Network).`
          : "PoE Bridge flashed. Connect your Hub and PoE Ethernet cable, then connect on Network → SlapRF (Network).";
      } else {
        await fetchPoeBridgeFirmwareBin();
        this.flashedNodes.add("poe_bridge");
        this.lastSuccessMsg = "Simulated PoE Bridge ready on 192.168.1.110:5480.";
      }
    } catch (err) {
      if (isUnknownEspBoardError(err)) {
        this.errorMsg = null;
        this.showUndetectedBoardModal();
      } else {
        const msg = err instanceof Error ? err.message : String(err);
        if (/No port selected|aborted|cancelled/i.test(msg)) {
          this.errorMsg = null;
        } else {
          this.errorMsg = msg;
        }
      }
    } finally {
      this.busy = false;
      this.progress = null;
      this.slideDir = "none";
      this.render();
    }
  }

  private async downloadBin(): Promise<void> {
    if (!this.validateIdentityStep()) {
      return;
    }
    try {
      if (this.role === "poe_bridge") {
        const { bytes, filename } = await fetchPoeBridgeFirmwareBin();
        downloadBinaryFile(filename, "application/octet-stream", bytes);
        return;
      }
      const cleanLabel = this.timerLabel.trim();
      const { bytes, filename } = await this.api.fetchFirmwareImage(
        this.role,
        cleanLabel,
        undefined,
        this.effectiveHubLink,
        this.resolvedBoard,
        this.effectiveAntennaMode
      );
      downloadBinaryFile(filename, "application/octet-stream", bytes);
    } catch (err) {
      this.errorMsg = err instanceof Error ? err.message : String(err);
      this.slideDir = "none";
      this.render();
    }
  }

  private renderStepper(): string {
    const steps = this.orderedSteps;
    const currentIndex = steps.findIndex((s) => s.id === this.step);

    return `
      <div class="flasher-wizard-stepper" role="tablist" aria-label="Firmware flasher steps">
        ${steps
          .map((s, idx) => {
            const isCurrent = idx === currentIndex;
            const isDone = idx < currentIndex;
            const stateCls = isCurrent ? "is-current" : isDone ? "is-done" : "is-upcoming";
            return `
              <button
                type="button"
                class="flasher-step-pill ${stateCls}"
                data-goto-step="${s.id}"
                ${this.busy ? "disabled" : ""}
                aria-current="${isCurrent ? "step" : "false"}"
              >
                <span class="flasher-step-circle">${isDone ? "✓" : idx + 1}</span>
                <span class="flasher-step-label-full">${esc(s.title)}</span>
                <span class="flasher-step-label-short">${esc(s.short)}</span>
              </button>`;
          })
          .join(`<span class="flasher-step-divider" aria-hidden="true"></span>`)}
      </div>`;
  }

  /**
   * Step 1: Device picker using spacious 2-column pictorial cards.
   * Choose **Gate Timer** (XIAO ESP32-C5) or **PoE Bridge** (Waveshare ESP32-P4-WIFI6-POE-ETH).
   */
  private renderStepDevice(): string {
    const isTimer = this.deviceKind === "timer";
    const isBridge = this.deviceKind === "poe_bridge";
    const isAndroid = isAndroidHostApp();
    const bridgeFlashed = this.flashedNodes.has("poe_bridge");
    const flashedTimers = [...this.flashedNodes].filter((k) => k === "hub" || k.startsWith("spoke:")).length;
    const totalSteps = this.orderedSteps.length;

    return `
      <div class="flasher-wizard-body">
        <div class="flasher-wizard-intro">
          <div class="flasher-wizard-head">
            <h3 class="flasher-pane-title">What are you flashing?</h3>
            <span class="note flasher-step-count">Step 1 of ${totalSteps}</span>
          </div>
          <p>Select the board connected over USB-C.</p>
        </div>

        <div class="flasher-pictorial-grid" role="radiogroup" aria-label="Target device">
          <button
            type="button"
            role="radio"
            aria-checked="${isTimer}"
            class="flasher-pictorial-card ${isTimer ? "is-active" : ""}"
            data-pick-device="timer"
            ${this.busy ? "disabled" : ""}
          >
            <div class="flasher-pictorial-head">
              <span class="flasher-pictorial-title">Gate Timer</span>
              <span class="badge ${isTimer ? "tone-good" : ""}">${
                flashedTimers > 0 ? `✓ ${flashedTimers} flashed` : "ESP32-C5"
              }</span>
            </div>
            <div class="flasher-pictorial-art">
              ${this.renderPictorialDeviceTimer()}
            </div>
            <p class="flasher-pictorial-desc">
              ESP32-C5 5.8 GHz gate timer (Seeed XIAO or Waveshare). Flash as your track Hub or as a wireless Spoke.
            </p>
          </button>

          <button
            type="button"
            role="radio"
            aria-checked="${isBridge}"
            class="flasher-pictorial-card ${isBridge ? "is-active" : ""}"
            data-pick-device="poe_bridge"
            ${this.busy ? "disabled" : ""}
          >
            <div class="flasher-pictorial-head">
              <span class="flasher-pictorial-title">PoE Bridge</span>
              <span class="badge ${isBridge ? "tone-good" : ""}">${bridgeFlashed ? "✓ Flashed" : "ESP32-P4 · PoE"}</span>
            </div>
            <div class="flasher-pictorial-art">
              ${this.renderPictorialRolePoeBridge()}
            </div>
            <p class="flasher-pictorial-desc">
              Waveshare ESP32-P4-WIFI6-POE-ETH bridge. Connects a USB Hub timer to SlapRF over Ethernet.
            </p>
          </button>
        </div>

        ${
          this.hideTips
            ? ""
            : `<div class="flasher-tips" role="note" aria-label="Tips for a reliable flash">
          <div class="flasher-tips-head">${icons.info(14)}<span>Tips for a reliable flash</span></div>
          <ul class="flasher-tips-list">
            <li><strong>Use a USB-C data cable</strong> rather than a charge-only lead.</li>
            <li><strong>${isAndroid ? "Plug straight into your phone" : "Plug straight into the computer"}</strong> without unpowered USB hubs.</li>
            <li><strong>Flash one board at a time</strong>${hasBrowserWebSerial() ? " in Chrome, Edge, or Opera" : ""}; power-cycle if unresponsive.</li>
          </ul>
        </div>`
        }

        <div class="flasher-wizard-nav is-end">
          <button type="button" class="btn" data-wizard-next="1" ${this.busy ? "disabled" : ""}>
            <span>Next</span>
            ${icons.chevronRight(15)}
          </button>
        </div>
      </div>`;
  }

  /**
   * Step 2 (Gate Timer): Role picker using 2-column pictorial cards.
   * Pick **Hub** (one per network) or **Spoke** (up to 6 track timers).
   */
  private renderStepNetwork(): string {
    const isHub = this.timerRole === "hub";
    const isSpoke = this.timerRole === "spoke";
    const isAndroid = isAndroidHostApp();
    const hostNoun = isAndroid ? "this phone" : "this computer";
    const hubFlashed = this.flashedNodes.has("hub");
    const flashedSpokes = [...this.flashedNodes].filter((k) => k.startsWith("spoke:")).length;

    return `
      <div class="flasher-wizard-body">
        <div class="flasher-wizard-intro">
          <div class="flasher-wizard-head">
            <h3 class="flasher-pane-title">What role will this timer play?</h3>
            <span class="note flasher-step-count">Step 2 of 4</span>
          </div>
          <p>One <strong>Hub</strong> connects to ${hostNoun} over USB-C, Bluetooth, or a PoE Bridge, and collects passes from up to 6 <strong>Spokes</strong> on the track.</p>
        </div>

        <div class="flasher-pictorial-grid" role="radiogroup" aria-label="Timer role">
          <button
            type="button"
            role="radio"
            aria-checked="${isHub}"
            class="flasher-pictorial-card ${isHub ? "is-active" : ""}"
            data-pick-role="hub"
            ${this.busy ? "disabled" : ""}
          >
            <div class="flasher-pictorial-head">
              <span class="flasher-pictorial-title">Hub</span>
              <span class="badge ${isHub ? "tone-good" : ""}">${hubFlashed ? "✓ Flashed" : "H1 · 1 per track"}</span>
            </div>
            <div class="flasher-pictorial-art">
              ${this.renderPictorialRoleHub()}
            </div>
            <p class="flasher-pictorial-desc">
              Start / Finish gate timer connected to ${hostNoun} (or PoE Bridge). Collects every Spoke's passes over ESP-NOW.
            </p>
          </button>

          <button
            type="button"
            role="radio"
            aria-checked="${isSpoke}"
            class="flasher-pictorial-card ${isSpoke ? "is-active" : ""}"
            data-pick-role="spoke"
            ${this.busy ? "disabled" : ""}
          >
            <div class="flasher-pictorial-head">
              <span class="flasher-pictorial-title">Spoke</span>
              <span class="badge ${isSpoke ? "tone-good" : ""}">${
                flashedSpokes > 0 ? `✓ ${flashedSpokes} flashed` : "Up to 6 · Track timers"
              }</span>
            </div>
            <div class="flasher-pictorial-art">
              ${this.renderPictorialRoleSpoke()}
            </div>
            <p class="flasher-pictorial-desc">
              Placed around the track to time split gates. Sends its passes wirelessly to Hub H1 over ESP-NOW.
            </p>
          </button>
        </div>

        <div class="flasher-wizard-nav">
          <button type="button" class="btn" data-wizard-prev="1" ${this.busy ? "disabled" : ""}>
            ${icons.chevronLeft(15)}
            <span>Back</span>
          </button>
          <button type="button" class="btn" data-wizard-next="1" ${this.busy ? "disabled" : ""}>
            <span>Next</span>
            ${icons.chevronRight(15)}
          </button>
        </div>
      </div>`;
  }

  /**
   * Hub connection choice (Hub role only): USB cable (default image) or Bluetooth (BLE Hub image).
   * The Bluetooth option is disabled with a note when the selected board's BLE image isn't served.
   */
  private renderHubLinkChoice(): string {
    const bleAvail = this.currentBleImageAvailable;
    const bleMissing = bleAvail === false;
    const checking = bleAvail === null;
    const bleImgName = firmwareImageNameFor("hub", "ble", this.board);
    const link = this.effectiveHubLink;
    const helper = bleMissing
      ? "Bluetooth hub firmware is not included in this build yet. Use the USB cable for now."
      : checking
        ? "Checking for the Bluetooth hub firmware image."
        : link === "ble"
          ? "Wireless hub: connect from the SlapRF app over Bluetooth (solo 1-gate or with up to 6 Spokes)."
          : "Wired hub: plug the Hub into this device with a USB-C cable.";
    const bleDisabled = this.busy || bleAvail !== true;
    return `
        <div class="flasher-hub-link" data-hub-link-choice="1">
          <div class="flasher-hub-link-text">
            <strong id="flasher-hub-link-label">Hub connection</strong>
            <span data-hub-link-help="1">${esc(helper)}</span>
          </div>
          <div class="segmented" role="radiogroup" aria-labelledby="flasher-hub-link-label">
            <button
              type="button"
              role="radio"
              aria-checked="${link === "usb"}"
              class="${link === "usb" ? "is-active" : ""}"
              data-hub-link="usb"
              ${this.busy ? "disabled" : ""}
            >USB cable</button>
            <button
              type="button"
              role="radio"
              aria-checked="${link === "ble"}"
              class="${link === "ble" ? "is-active" : ""}"
              data-hub-link="ble"
              ${bleDisabled ? "disabled" : ""}
              ${bleMissing ? `title="Bluetooth hub firmware (${esc(bleImgName)}) is not available in this build"` : ""}
            >Bluetooth</button>
          </div>
        </div>`;
  }

  /**
   * RF antenna path choice, rendered only for boards with an onboard SPDT RF switch (GPIO26 on
   * Waveshare ESP32-C5-Zero) so users with an external U.FL / IPEX-1 5.8 GHz antenna route RF cleanly.
   */
  private renderAntennaChoice(): string {
    if (!this.selectedBoardSpec.hasAntennaSwitch) return "";
    const ant = this.antennaMode;
    const helper =
      ant === "external"
        ? "Uses the external IPEX-1 (U.FL) connector. Attach a 5.8 GHz antenna before powering on."
        : "Uses the onboard ceramic antenna (no external U.FL antenna required).";
    return `
        <div class="flasher-hub-link" data-antenna-choice="1">
          <div class="flasher-hub-link-text">
            <strong id="flasher-antenna-label">5.8 GHz antenna</strong>
            <span data-antenna-help="1">${esc(helper)}</span>
          </div>
          <div class="segmented" role="radiogroup" aria-labelledby="flasher-antenna-label">
            <button
              type="button"
              role="radio"
              aria-checked="${ant === "ceramic"}"
              class="${ant === "ceramic" ? "is-active" : ""}"
              data-antenna-mode="ceramic"
              ${this.busy ? "disabled" : ""}
            >Onboard ceramic</button>
            <button
              type="button"
              role="radio"
              aria-checked="${ant === "external"}"
              class="${ant === "external" ? "is-active" : ""}"
              data-antenna-mode="external"
              ${this.busy ? "disabled" : ""}
            >External U.FL / IPEX</button>
          </div>
        </div>`;
  }

  /** Pictorial for the Gate Timer device card: Spokes ──▶ C5 ◀── Laptop (C5 circle highlighted). */
  private renderPictorialDeviceTimer(): string {
    return `
      <svg class="flasher-pic-svg" viewBox="0 0 280 68" fill="none" aria-hidden="true">
        <defs>
          <marker id="pic-arrow-dev-c5" viewBox="0 0 10 10" refX="8" refY="5" markerWidth="6" markerHeight="6" orient="auto">
            <path d="M 1 1.5 L 8.5 5 L 1 8.5 z" fill="currentColor" />
          </marker>
        </defs>

        <line x1="52" y1="14" x2="114" y2="30" class="flasher-pic-link is-dim" marker-end="url(#pic-arrow-dev-c5)" />
        <line x1="52" y1="34" x2="114" y2="34" class="flasher-pic-link is-dim" marker-end="url(#pic-arrow-dev-c5)" />
        <line x1="52" y1="54" x2="114" y2="38" class="flasher-pic-link is-dim" marker-end="url(#pic-arrow-dev-c5)" />
        <line x1="214" y1="34" x2="166" y2="34" class="flasher-pic-link" marker-end="url(#pic-arrow-dev-c5)" />

        <g transform="translate(40, 14)"><circle r="9" class="flasher-pic-node is-dim-node" /></g>
        <g transform="translate(40, 34)"><circle r="9" class="flasher-pic-node is-dim-node" /></g>
        <g transform="translate(40, 54)"><circle r="9" class="flasher-pic-node is-dim-node" /></g>

        <g transform="translate(140, 34)">
          <circle r="22" class="flasher-pic-node is-hub-node is-host-node" />
          <text y="3.8" text-anchor="middle" class="flasher-pic-node-title is-host-title">C5</text>
        </g>

        <g transform="translate(238, 34)">
          <rect x="-22" y="-20" width="44" height="40" rx="8" class="flasher-pic-node" />
          <rect x="-11" y="-8" width="22" height="13" rx="1.5" stroke="currentColor" stroke-width="1.5" />
          <path d="M-15 8 H15" stroke="currentColor" stroke-width="1.6" stroke-linecap="round" />
        </g>
      </svg>`;
  }

  /** Pictorial for the Hub role: Spokes ──▶ Hub ◀── Laptop (USB-C). */
  private renderPictorialRoleHub(): string {
    return `
      <svg class="flasher-pic-svg" viewBox="0 0 280 68" fill="none" aria-hidden="true">
        <defs>
          <marker id="pic-arrow-role-hub" viewBox="0 0 10 10" refX="8" refY="5" markerWidth="6" markerHeight="6" orient="auto">
            <path d="M 1 1.5 L 8.5 5 L 1 8.5 z" fill="currentColor" />
          </marker>
        </defs>

        <line x1="52" y1="14" x2="114" y2="30" class="flasher-pic-link is-dim" marker-end="url(#pic-arrow-role-hub)" />
        <line x1="52" y1="34" x2="114" y2="34" class="flasher-pic-link is-dim" marker-end="url(#pic-arrow-role-hub)" />
        <line x1="52" y1="54" x2="114" y2="38" class="flasher-pic-link is-dim" marker-end="url(#pic-arrow-role-hub)" />
        <line x1="214" y1="34" x2="166" y2="34" class="flasher-pic-link" marker-end="url(#pic-arrow-role-hub)" />

        <g transform="translate(40, 14)"><circle r="9" class="flasher-pic-node is-dim-node" /></g>
        <g transform="translate(40, 34)"><circle r="9" class="flasher-pic-node is-dim-node" /></g>
        <g transform="translate(40, 54)"><circle r="9" class="flasher-pic-node is-dim-node" /></g>

        <g transform="translate(140, 34)">
          <circle r="22" class="flasher-pic-node is-hub-node is-host-node" />
          <text y="3.5" text-anchor="middle" class="flasher-pic-node-title is-host-title">Hub</text>
        </g>

        <g transform="translate(238, 34)">
          <rect x="-22" y="-20" width="44" height="40" rx="8" class="flasher-pic-node" />
          <rect x="-11" y="-8" width="22" height="13" rx="1.5" stroke="currentColor" stroke-width="1.5" />
          <path d="M-15 8 H15" stroke="currentColor" stroke-width="1.6" stroke-linecap="round" />
        </g>
      </svg>`;
  }

  /** Pictorial for the Spoke role: Spoke ──ESP-NOW──▶ Hub. */
  private renderPictorialRoleSpoke(): string {
    return `
      <svg class="flasher-pic-svg" viewBox="0 0 280 68" fill="none" aria-hidden="true">
        <defs>
          <marker id="pic-arrow-role-spoke" viewBox="0 0 10 10" refX="8" refY="5" markerWidth="6" markerHeight="6" orient="auto">
            <path d="M 1 1.5 L 8.5 5 L 1 8.5 z" fill="currentColor" />
          </marker>
        </defs>

        <line x1="96" y1="34" x2="182" y2="34" class="flasher-pic-link" marker-end="url(#pic-arrow-role-spoke)" />
        <text x="139" y="26" text-anchor="middle" class="flasher-pic-link-label">ESP-NOW LR</text>

        <g transform="translate(72, 34)">
          <circle r="20" class="flasher-pic-node is-host-node" />
          <text y="3.5" text-anchor="middle" class="flasher-pic-node-title is-host-title">Spoke</text>
        </g>

        <g transform="translate(208, 34)">
          <circle r="20" class="flasher-pic-node is-dim-node" />
          <text y="3.5" text-anchor="middle" class="flasher-pic-node-title is-dim">Hub</text>
        </g>
      </svg>`;
  }

  /** Pictorial for the PoE Bridge role: USB Hub ──USB-A──▶ P4 Bridge ──PoE──▶ Laptop. */
  private renderPictorialRolePoeBridge(): string {
    return `
      <svg class="flasher-pic-svg" viewBox="0 0 280 68" fill="none" aria-hidden="true">
        <defs>
          <marker id="pic-arrow-role-bridge" viewBox="0 0 10 10" refX="8" refY="5" markerWidth="6" markerHeight="6" orient="auto">
            <path d="M 1 1.5 L 8.5 5 L 1 8.5 z" fill="currentColor" />
          </marker>
        </defs>
        <line x1="68" y1="34" x2="112" y2="34" class="flasher-pic-link is-dim" marker-end="url(#pic-arrow-role-bridge)" />
        <line x1="168" y1="34" x2="212" y2="34" class="flasher-pic-link" marker-end="url(#pic-arrow-role-bridge)" />
        <text x="190" y="25" text-anchor="middle" class="flasher-pic-link-label">PoE</text>
        <g transform="translate(46, 34)">
          <circle r="19" class="flasher-pic-node is-dim-node" />
          <text y="3.5" text-anchor="middle" class="flasher-pic-node-title is-dim">Hub</text>
        </g>
        <g transform="translate(140, 34)">
          <rect x="-24" y="-19" width="48" height="38" rx="8" class="flasher-pic-node is-host-node" />
          <text y="3.8" text-anchor="middle" class="flasher-pic-node-title is-host-title">P4</text>
        </g>
        <g transform="translate(238, 34)">
          <rect x="-22" y="-20" width="44" height="40" rx="8" class="flasher-pic-node" />
          <rect x="-11" y="-8" width="22" height="13" rx="1.5" stroke="currentColor" stroke-width="1.5" />
          <path d="M-15 8 H15" stroke="currentColor" stroke-width="1.6" stroke-linecap="round" />
        </g>
      </svg>`;
  }

  private renderStepIdentity(): string {
    const isHub = this.timerRole === "hub";
    const options = this.labelOptionsForRole(this.timerRole);
    const currentLabel = this.normalizeLabelForRole(this.timerLabel, this.timerRole);
    this.timerLabel = currentLabel;

    return `
      <div class="flasher-wizard-body">
        <div class="flasher-wizard-intro">
          <div class="flasher-wizard-head">
            <h3 class="flasher-pane-title">${isHub ? "Configure Hub" : "Configure Spoke"}</h3>
            <span class="note flasher-step-count">Step 3 of 4</span>
          </div>
          <p>${
            isHub
              ? "The Hub is always named <strong>H1</strong>. Choose whether this Hub will connect over a USB cable or Bluetooth."
              : "Pick a timer label (<strong>T1</strong>-<strong>T6</strong>) shown across Track, Network, and Debug."
          }</p>
        </div>

        <div class="flasher-wifi-inputs flasher-two-col">
          <div class="flasher-field">
            <label class="flasher-field-label">Timer name</label>
            ${
              isHub
                ? `<div class="input input-readonly mono" aria-label="Timer name" aria-readonly="true">
                    <span>H1</span>
                    <span class="badge">Fixed</span>
                  </div>
                  <span class="flasher-field-help">Read-only · The track Hub is always H1.</span>`
                : `<select
                    class="input mono"
                    data-timer-label="1"
                    aria-label="Timer name"
                    ${this.busy ? "disabled" : ""}
                  >
                    ${options
                      .map(
                        (opt) =>
                          `<option value="${esc(opt)}" ${opt === currentLabel ? "selected" : ""}>${esc(opt)}</option>`
                      )
                      .join("")}
                  </select>
                  <span class="flasher-field-help">Pick T1-T6 for each Spoke timer on your track.</span>`
            }
          </div>

          <div class="flasher-field">
            <label class="flasher-field-label">C5 Board</label>
            <div class="flasher-board-row">
              <select
                class="input"
                data-firmware-board="1"
                aria-label="C5 Board"
                ${this.busy || this.detectingBoard ? "disabled" : ""}
              >
                <option value="auto" ${this.boardSelection === "auto" ? "selected" : ""}>Auto-detect</option>
                ${TIMER_BOARDS.map(
                  (b) =>
                    `<option value="${esc(b.id)}" ${b.id === this.boardSelection ? "selected" : ""}>${esc(b.name)} · SlapRF ${LATEST_FIRMWARE_VERSION}</option>`
                ).join("")}
              </select>
              ${
                flasherUsesWebSerial() || isSimulatedUsbMode()
                  ? `<button
                      type="button"
                      class="btn flasher-detect-btn"
                      data-detect-board="1"
                      ${this.busy || this.detectingBoard ? "disabled" : ""}
                      title="Detect connected ESP32-C5 board over USB now"
                    >
                      ${this.detectingBoard ? icons.spinner(14) : icons.target(14)}
                      <span>${this.detectingBoard ? "Detecting…" : "Detect"}</span>
                    </button>`
                  : ""
              }
            </div>
            <span class="flasher-field-help">${
              this.boardSelection === "auto"
                ? "Detects your connected ESP32-C5 board automatically when flashing over USB."
                : this.boardSelection === "waveshare_c5_zero"
                  ? "Waveshare ESP32-C5-Zero firmware (onboard RGB LED + selectable 5.8 GHz antenna)."
                  : this.boardSelection === "waveshare_c5_wifi6_kit"
                    ? "Waveshare ESP32-C5-WIFI6-KIT firmware (onboard RGB LED · use USB port next to RST)."
                    : this.boardSelection === "waveshare_c5_mini_kit"
                      ? "Waveshare ESP32-C5-MINI-KIT firmware (onboard RGB LED + external antenna)."
                      : this.boardSelection === "waveshare_c5_pico"
                        ? "Waveshare ESP32-C5-Pico firmware (onboard RGB LED + external antenna)."
                        : "Official firmware for Seeed Studio XIAO ESP32-C5."
            }</span>
          </div>
        </div>

        ${isHub ? this.renderHubLinkChoice() : ""}
        ${this.renderAntennaChoice()}

        <div class="flasher-wizard-nav">
          <button type="button" class="btn" data-wizard-prev="1" ${this.busy ? "disabled" : ""}>
            ${icons.chevronLeft(15)}
            <span>Back</span>
          </button>
          <button type="button" class="btn" data-wizard-next="1" ${this.busy ? "disabled" : ""}>
            <span>Next</span>
            ${icons.chevronRight(15)}
          </button>
        </div>
      </div>`;
  }

  private renderStepFlash(webSerialOk: boolean): string {
    const isBridge = this.role === "poe_bridge";
    const bridgeMissing = isBridge && this.poeBridgeImageAvailable === false;
    const isHub = this.role === "hub";
    const isAndroid = isAndroidHostApp();
    const isAutoBoard = !isBridge && this.boardSelection === "auto";
    const boardSpec = this.selectedBoardSpec;
    const cleanLabel = isBridge ? "PoE Bridge" : this.timerLabel.trim() || (isHub ? "H1" : this.suggestSpokeLabel());
    const bleHub = isHub && this.effectiveHubLink === "ble";
    const boardMissing =
      !isBridge &&
      !isAutoBoard &&
      !isSimulatedUsbMode() &&
      ((this.boardSelection === "waveshare_c5_zero" &&
        (bleHub ? this.waveshareBleImageAvailable === false : this.waveshareUsbImageAvailable === false)) ||
        (this.boardSelection === "waveshare_c5_wifi6_kit" &&
          (bleHub ? this.waveshareKitBleImageAvailable === false : this.waveshareKitUsbImageAvailable === false)) ||
        (this.boardSelection === "waveshare_c5_mini_kit" &&
          (bleHub
            ? this.waveshareMiniKitBleImageAvailable === false
            : this.waveshareMiniKitUsbImageAvailable === false)) ||
        (this.boardSelection === "waveshare_c5_pico" &&
          (bleHub
            ? this.wavesharePicoBleImageAvailable === false
            : this.wavesharePicoUsbImageAvailable === false)));
    const imageMissing = bridgeMissing || boardMissing;
    const baseLinkSummary = isBridge
      ? "USB-A ↔ PoE Ethernet (:5480)"
      : isHub
        ? bleHub
          ? isAndroid ? "Bluetooth → Phone" : "Bluetooth → App"
          : isAndroid ? "USB-C → Phone" : "USB-C → Computer"
        : "2.4 GHz ESP-NOW → Hub";
    const linkSummary =
      !isBridge && !isAutoBoard && boardSpec.hasAntennaSwitch
        ? `${baseLinkSummary} · ${this.antennaMode === "external" ? "U.FL" : "Ceramic"}`
        : baseLinkSummary;
    const eraseBeforeFlash = !this.keepFingerprint;
    const totalSteps = this.orderedSteps.length;

    const pct = this.progress ? this.progress.percent : this.lastSuccessMsg ? 100 : 0;
    const statusText = this.progress
      ? this.progress.detail
      : this.lastSuccessMsg
        ? `✓ ${this.lastSuccessMsg}`
        : bridgeMissing
          ? "PoE Bridge firmware image (slaprf-p4-poe-bridge.bin) is not included in this build."
          : boardMissing
            ? `${boardSpec.name} firmware image (${this.selectedImageName}) is not included in this build.`
            : isAutoBoard
              ? `Ready to auto-detect and flash ${cleanLabel}. Choose the USB port after clicking Flash ${cleanLabel} to USB.`
              : `Ready to flash ${cleanLabel}. Choose the USB board when prompted after clicking Flash ${cleanLabel} to USB.`;

    return `
      <div class="flasher-wizard-body">
        <div class="flasher-wizard-intro">
          <div class="flasher-wizard-head">
            <h3 class="flasher-pane-title">Ready to flash ${esc(cleanLabel)}</h3>
            <span class="note flasher-step-count">Step ${totalSteps} of ${totalSteps}</span>
          </div>
          <p>${
            isBridge
              ? `Plug your <strong>Waveshare ESP32-P4-WIFI6-POE-ETH</strong> USB-C port into this computer and click <strong>Flash PoE Bridge to USB</strong>.`
              : isAutoBoard
                ? `Plug in your <strong>ESP32-C5</strong> timer board over USB-C and ${hasBrowserWebSerial() || isSimulatedUsbMode() ? "click" : "tap"} <strong>Flash ${esc(cleanLabel)} to USB</strong>. SlapRF detects your board model automatically and verifies it after flashing.`
                : hasBrowserWebSerial() || isSimulatedUsbMode()
                  ? `Plug in your <strong>${esc(boardSpec.name)}</strong> and click <strong>Flash ${esc(cleanLabel)} to USB</strong> to select the target USB board. After flashing, the board is read back once to confirm it works.`
                  : `Plug in your <strong>${esc(boardSpec.name)}</strong> over USB-C and tap <strong>Flash ${esc(cleanLabel)} to USB</strong> to select the target USB board. After flashing, the board is read back once to confirm it works.`
          }</p>
        </div>

        <div class="flasher-summary-grid">
          <div class="flasher-summary-cell">
            <span class="flasher-summary-label">${isBridge ? "Device" : "Timer"}</span>
            <strong class="flasher-summary-value mono">${esc(cleanLabel)}</strong>
          </div>
          <div class="flasher-summary-cell">
            <span class="flasher-summary-label">Role</span>
            <span class="flasher-summary-value"><span class="badge ${isHub || isBridge ? "tone-good" : ""}">${isBridge ? "ESP32-P4 · Serial Bridge" : isHub ? "Hub · Slot 1" : "Spoke · Slots 2–7"}</span></span>
          </div>
          <div class="flasher-summary-cell">
            <span class="flasher-summary-label">${isBridge ? "Firmware" : "Board"}</span>
            <span class="flasher-summary-value mono">${isBridge ? esc(FIRMWARE_POE_BRIDGE_IMAGE_NAME) : `${isAutoBoard ? "Auto-detect" : esc(boardSpec.shortName)} · ${LATEST_FIRMWARE_VERSION}`}</span>
          </div>
          <div class="flasher-summary-cell">
            <span class="flasher-summary-label">Link</span>
            <span class="flasher-summary-value">${esc(linkSummary)}</span>
          </div>
        </div>

        ${
          isBridge
            ? ""
            : `<label class="flasher-erase-toggle-row">
          <div class="flasher-erase-toggle-text">
            <strong>Erase before flash</strong>
            <span>Wipe existing board identity and assign a brand-new ID (leave off when updating an existing timer).</span>
          </div>
          <span class="switch">
            <input
              type="checkbox"
              data-erase-before-flash="1"
              ${eraseBeforeFlash ? "checked" : ""}
              ${this.busy ? "disabled" : ""}
            />
            <span></span>
          </span>
        </label>`
        }

        <div class="flasher-progress ${this.busy ? "is-flashing" : ""} ${this.lastSuccessMsg && !this.busy ? "is-complete" : ""}">
          <div class="flasher-progress-top">
            <span class="flasher-progress-status">${esc(statusText)}</span>
            <span class="mono flasher-progress-pct">${pct}%</span>
          </div>
          <div class="meter flasher-meter">
            <span class="meter-fill ${this.lastSuccessMsg && !this.busy ? "tone-good" : ""}" style="width:${pct}%"></span>
          </div>
          <div class="flasher-progress-foot">
            <span class="note">Flashing runs over USB, or download the pre-configured .bin image</span>
            <div class="flasher-progress-foot-actions">
              <button
                type="button"
                class="btn btn-sm btn-ghost"
                data-download-bin="1"
                ${this.busy || imageMissing ? "disabled" : ""}
                title="Download the pre-configured .bin image"
              >
                <span>Download .bin</span>
              </button>
            </div>
          </div>
        </div>

        ${
          !webSerialOk
            ? `<p class="note">${FLASHER_NEEDS_WEBSERIAL}</p>`
            : ""
        }

        <div class="flasher-wizard-nav">
          ${
            this.busy
              ? `<button
                  type="button"
                  class="btn btn-bad"
                  data-cancel-flash="1"
                >
                  ${icons.close(15)}
                  <span>Cancel</span>
                </button>`
              : `<button
                  type="button"
                  class="btn"
                  data-wizard-prev="1"
                >
                  ${icons.chevronLeft(15)}
                  <span>Back</span>
                </button>`
          }

          ${
            this.lastSuccessMsg && !this.busy
              ? `<button
                  type="button"
                  class="btn flasher-btn-flash"
                  data-finish-wizard="1"
                >
                  ${icons.check(15)}
                  <span>Finish</span>
                </button>`
              : `<button
                  type="button"
                  class="btn flasher-btn-flash"
                  data-flash-usb="1"
                  ${this.busy || !webSerialOk || imageMissing ? "disabled" : ""}
                >
                  <span class="flasher-zap-icon">${icons.zap(15)}</span>
                  <span>${this.busy ? `Flashing ${esc(cleanLabel)}… (${pct}%)` : `Flash ${esc(cleanLabel)} to USB`}</span>
                </button>`
          }
        </div>
      </div>`;
  }

  private render(): void {
    const webSerialOk = isWebSerialSupported();
    const animClass =
      this.slideDir === "next"
        ? "is-slide-next"
        : this.slideDir === "prev"
          ? "is-slide-prev"
          : "";

    let stepContent = "";
    switch (this.step) {
      case "device":
        stepContent = this.renderStepDevice();
        break;
      case "network":
        stepContent = this.renderStepNetwork();
        break;
      case "identity":
        stepContent = this.renderStepIdentity();
        break;
      case "flash":
        stepContent = this.renderStepFlash(webSerialOk);
        break;
    }

    const nextHtml = `
      <div class="flasher flasher-wizard">
        ${this.renderStepper()}

        <div class="flasher-wizard-viewport">
          <div class="flasher-wizard-stage ${animClass}">
            ${stepContent}
          </div>
        </div>

        ${
          this.step !== "flash" && this.progress
            ? `
          <div class="flasher-progress">
            <div class="flasher-progress-top">
              <span>${esc(this.progress.detail)}</span>
              <span class="mono">${this.progress.percent}%</span>
            </div>
            <div class="meter flasher-meter">
              <span class="meter-fill tone-good" style="width:${this.progress.percent}%"></span>
            </div>
          </div>`
            : ""
        }

        ${
          this.step !== "flash" && (this.detectSuccessMsg || this.lastSuccessMsg) && !this.busy
            ? `<div class="flasher-banner is-ok">✓ ${esc(this.detectSuccessMsg ?? this.lastSuccessMsg ?? "")}</div>`
            : ""
        }

        ${
          this.errorMsg && !this.busy
            ? `<div class="flasher-banner is-err">${esc(this.errorMsg)}</div>`
            : ""
        }
      </div>`;
    if (nextHtml === this.lastHtml && this.slideDir === "none") return;
    this.lastHtml = nextHtml;
    this.el.innerHTML = nextHtml;
  }
}
