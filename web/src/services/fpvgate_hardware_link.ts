/**
 * FPVGate timing device connection manager (Native Go Server + Simulation).
 *
 * - Real Mode (SlapRF Server):
 *   Delegates FPVGate S3 HTTP + SSE sessions (`:80`, `/api/rh/*` across Wi-Fi LAN,
 *   Gate AP `192.168.4.1`, Ethernet, and USB-RNDIS `192.168.7.1`) and FPVGate C5MK
 *   USB serial sessions (`API 36`) directly to `fpvgateManager` (`/v1/fpvgate/*`).
 *
 * - Simulation Mode (Standalone Browser Demo & SlapRF Server):
 *   Delegates discovery and multi-device connect/disconnect to `TrackSimulator`
 *   (`/v1/sim/fpvgate/*`), running `fpvgate.SimGate <-> fpvgate.Client`.
 */

import { AppStore } from "../state/store";
import { ApiClient } from "./api_client";
import { capabilitiesSnapshot, openBackendConnectModal, resolveBackendUrl } from "./capabilities";
import { bindSimSerialStore, isBackendSerialPort, isSimulatedSerialPort, pickUsbPort } from "./sim_serial_port";

const SAVED_FPVGATE_TARGETS_KEY = "slaprf.fpvgate.targets.v1";

export const DEFAULT_FPVGATE_PORT = 80;
export const DEFAULT_FPVGATE_USB_NET_HOST = "192.168.7.1";
export const DEFAULT_FPVGATE_AP_HOST = "192.168.4.1";

export interface FPVGateDiscoveredDevice {
  host: string;
  port: number;
  transport?: "http" | "usbnet" | "usb";
  portName?: string;
  baudRate?: number;
  apiLevel?: number;
  schemaVersion?: number;
  uid?: string;
  gateId?: string;
  gateName?: string;
  wsPath?: string;
  capabilities?: string[];
  label?: string;
  timerId?: number;
  nodeCount?: number;
  radio?: number;
  rawMax?: number;
  board?: string;
  firmwareVersion?: string;
  connected?: boolean;
}

export interface FPVGateUSBPortInfo {
  name: string;
  isUsb?: boolean;
  vid?: string;
  pid?: string;
  serialNumber?: string;
  product?: string;
  isEspressif?: boolean;
  label?: string;
  timerId?: number;
  nodeCount?: number;
  baudRate?: number;
  apiLevel?: number;
  connected?: boolean;
}

export interface FPVGateClientDiagSnapshot {
  timerId: number;
  label: string;
  transport: "http" | "usbnet" | "usb" | "sim";
  endpoint: string;
  host?: string;
  port?: number;
  portName?: string;
  baudRate?: number;
  apiLevel?: number;
  schemaVersion?: number;
  wsConnected?: boolean;
  gateId?: string;
  uid?: string;
  gateName?: string;
  bootId?: number;
  sampleHz?: number;
  gain?: number;
  capabilities?: string[];
  identifying?: boolean;
  connected: boolean;
  firmwareVersion: string;
  board?: string;
  radio?: number;
  rawMax?: number;
  nodeCount: number;
  gateArmed: boolean;
  mirrorRace: boolean;
  clockSynced: boolean;
  clockSyncMs: number;
  heartbeatsRx: number;
  passesRx: number;
  slotRssi: number[];
  crossingFlag: boolean[];
  nodeEnterLevels: number[];
  nodeExitLevels: number[];
  nodeFreqsMhz: number[];
  freqErrors?: string[];
  lastError?: string;
  scanLive?: boolean;
  lastScan?: {
    seq: number;
    start: number;
    stop: number;
    step: number;
    passMs: number;
    live: boolean;
    partial?: boolean;
    values: number[];
  };
}

export interface SavedFPVGateTarget {
  timerId: number;
  label: string;
  transport?: "http" | "usbnet" | "usb";
  host: string;
  port: number;
  mirrorRace?: boolean;
  portName?: string;
  baudRate?: number;
}

type Listener = () => void;

class FPVGateHardwareLinkService {
  private backendSnapshots: FPVGateClientDiagSnapshot[] = [];
  private backendSavedTargets: SavedFPVGateTarget[] = [];
  private listeners = new Set<Listener>();
  private lastError = "";
  private pollTimer: number | null = null;
  private boundStore: AppStore | null = null;

  public subscribe(fn: Listener): () => void {
    this.listeners.add(fn);
    return () => this.listeners.delete(fn);
  }

  public onChange(fn: Listener): () => void {
    return this.subscribe(fn);
  }

  public get errorMessage(): string {
    return this.lastError;
  }

  private notify(): void {
    for (const fn of this.listeners) {
      fn();
    }
  }

  public getLastError(): string {
    return this.lastError;
  }

  public clearError(): void {
    this.lastError = "";
    this.notify();
  }

  public ensureStoreBound(store: AppStore): void {
    if (this.boundStore === store) return;
    this.boundStore = store;
    if (this.pollTimer !== null) {
      window.clearInterval(this.pollTimer);
    }
    this.pollTimer = window.setInterval(() => {
      if (
        !store.simulatorRunning &&
        (store.timingHardwareMode === "fpvgate" ||
          store.timingHardwareMode === "fpvgate_usbnet" ||
          store.timingHardwareMode === "fpvgate_usb") &&
        capabilitiesSnapshot().portable
      ) {
        void this.refreshStatus();
      }
    }, 1500);
  }

  public async refreshStatus(): Promise<void> {
    if (!capabilitiesSnapshot().portable) return;
    try {
      const resp = await fetch(resolveBackendUrl("/v1/fpvgate/connections"), {
        method: "GET",
        headers: { Accept: "application/json" },
        cache: "no-store",
      });
      if (!resp.ok) return;
      const data = (await resp.json()) as {
        connections?: FPVGateClientDiagSnapshot[];
        savedTargets?: SavedFPVGateTarget[];
      };
      this.backendSnapshots = Array.isArray(data.connections) ? data.connections : [];
      if (Array.isArray(data.savedTargets)) {
        this.backendSavedTargets = data.savedTargets;
      }
      this.notify();
    } catch {
      // Ignore transient network poll errors
    }
  }

  public snapshots(store?: AppStore): FPVGateClientDiagSnapshot[] {
    const activeStore = store ?? this.boundStore;
    if (activeStore?.simulatorRunning) {
      const units = activeStore.simState?.fpvgateUnits ?? [];
      const mode = activeStore.timingHardwareMode;
      const wantUSB = mode === "fpvgate_usb";
      const wantUSBNet = mode === "fpvgate_usbnet";
      return units
        .filter((u) => {
          if (!u.poweredOn || !u.connected) return false;
          const tr = (u.transport || "").toLowerCase();
          if (wantUSB) return tr === "usb" || (!tr && Boolean(u.portName));
          if (wantUSBNet) return tr === "usbnet" || (!tr && u.host === DEFAULT_FPVGATE_USB_NET_HOST);
          return tr !== "usb" && tr !== "usbnet";
        })
        .map((u) => {
          const isUsb = wantUSB || u.transport === "usb";
          const isUsbNet = !isUsb && (wantUSBNet || u.transport === "usbnet");
          return {
            timerId: u.timerId,
            label: u.label,
            transport: isUsb ? "usb" : isUsbNet ? "usbnet" : "http",
            endpoint: isUsb
              ? u.portName || `SIM-FG-USB${Math.max(1, u.timerId - 1)}`
              : isUsbNet
                ? "USB Net"
                : `${u.host || DEFAULT_FPVGATE_AP_HOST}:${u.port || DEFAULT_FPVGATE_PORT}`,
            host: u.host,
            port: u.port || DEFAULT_FPVGATE_PORT,
            portName: u.portName,
            baudRate: u.baudRate,
            apiLevel: u.apiLevel,
            schemaVersion: u.schemaVersion,
            wsConnected: u.wsConnected,
            gateId: u.gateId,
            uid: u.uid,
            gateName: u.gateName,
            sampleHz: u.sampleHz,
            gain: u.gain,
            capabilities: u.capabilities,
            identifying: Boolean(u.identifying),
            connected: Boolean(u.poweredOn && u.connected),
            firmwareVersion: u.firmwareVersion || "1.9.0-Multi-Alpha-6",
            board: u.board || (isUsb ? "FPVGateC5MK" : "FPVGateC5MKAIO"),
            radio: u.radio,
            rawMax: u.rawMax,
            nodeCount: u.nodeCount || 8,
            gateArmed: Boolean(u.gateArmed),
            mirrorRace: Boolean(u.mirrorRace),
            clockSynced: Boolean(u.poweredOn && u.connected),
            clockSyncMs: u.clockDeltaMs ?? 0.4,
            heartbeatsRx: u.heartbeatsRx ?? 0,
            passesRx: u.passesRx ?? 0,
            slotRssi: Array.isArray(u.slotRssi) ? u.slotRssi : [0, 0, 0, 0, 0, 0, 0, 0],
            crossingFlag: Array.isArray(u.crossingFlag)
              ? u.crossingFlag
              : [false, false, false, false, false, false, false, false],
            nodeEnterLevels: Array.isArray(u.nodeEnterLevels) ? u.nodeEnterLevels : [],
            nodeExitLevels: Array.isArray(u.nodeExitLevels) ? u.nodeExitLevels : [],
            nodeFreqsMhz: Array.isArray(u.nodeFreqsMhz) ? u.nodeFreqsMhz : [],
            freqErrors: Array.isArray(u.freqErrors) ? u.freqErrors : [],
            scanLive: u.scanLive,
            lastScan: u.lastScan,
          };
        });
    }
    if (activeStore) {
      const mode = activeStore.timingHardwareMode;
      if (mode === "fpvgate_usb") {
        return this.backendSnapshots.filter((s) => s.transport === "usb");
      }
      if (mode === "fpvgate_usbnet") {
        return this.backendSnapshots.filter((s) => s.transport === "usbnet");
      }
      if (mode === "fpvgate") {
        return this.backendSnapshots.filter((s) => s.transport !== "usb" && s.transport !== "usbnet");
      }
    }
    return [...this.backendSnapshots];
  }

  public savedTargets(): SavedFPVGateTarget[] {
    if (this.backendSavedTargets.length > 0) {
      return [...this.backendSavedTargets];
    }
    return this.loadSavedTargets();
  }

  public loadSavedTargets(): SavedFPVGateTarget[] {
    try {
      const raw = window.localStorage.getItem(SAVED_FPVGATE_TARGETS_KEY);
      if (!raw) return [];
      const parsed = JSON.parse(raw) as SavedFPVGateTarget[];
      return Array.isArray(parsed) ? parsed : [];
    } catch {
      return [];
    }
  }

  private saveTarget(t: SavedFPVGateTarget): void {
    try {
      const list = this.loadSavedTargets().filter(
        (x) => !(x.host === t.host && x.port === t.port) && x.timerId !== t.timerId
      );
      list.push(t);
      window.localStorage.setItem(SAVED_FPVGATE_TARGETS_KEY, JSON.stringify(list.slice(-6)));
    } catch {
      // Ignore storage errors
    }
  }

  private removeSavedTarget(timerId: number): void {
    try {
      const list = this.loadSavedTargets().filter((x) => x.timerId !== timerId);
      window.localStorage.setItem(SAVED_FPVGATE_TARGETS_KEY, JSON.stringify(list));
    } catch {
      // Ignore storage errors
    }
  }

  public async scanLan(
    store: AppStore,
    api: ApiClient,
    port = DEFAULT_FPVGATE_PORT
  ): Promise<{ subnet: string; devices: FPVGateDiscoveredDevice[] }> {
    this.lastError = "";
    if (store.simulatorRunning) {
      const res = await api.simFPVGateDiscover();
      if (res.devices.length === 0) {
        const rawUnits = store.simState?.fpvgateUnits ?? [];
        const fallback =
          rawUnits.length > 0
            ? rawUnits
            : [
                {
                  timerId: 2,
                  label: "F1",
                  host: "192.168.1.101",
                  port: DEFAULT_FPVGATE_PORT,
                  nodeCount: 8,
                  board: "FPVGateC5MKAIO",
                  firmwareVersion: "1.9.0-Multi-Alpha-6",
                  poweredOn: true,
                  connected: false,
                },
                {
                  timerId: 3,
                  label: "F2",
                  host: "192.168.1.102",
                  port: DEFAULT_FPVGATE_PORT,
                  nodeCount: 8,
                  board: "FPVGateC5MKAIO",
                  firmwareVersion: "1.9.0-Multi-Alpha-6",
                  poweredOn: true,
                  connected: false,
                },
              ];
        this.notify();
        return {
          subnet: res.subnet || "192.168.1.0/24 (Simulated)",
          devices: fallback
            .filter((u) => u.poweredOn)
            .map((u, idx) => ({
              host: u.host || `192.168.1.${101 + idx}`,
              port: u.port || DEFAULT_FPVGATE_PORT,
              label: u.label || `F${idx + 1}`,
              timerId: u.timerId,
              nodeCount: u.nodeCount || 8,
              board: u.board || "FPVGateC5MKAIO",
              firmwareVersion: u.firmwareVersion || "1.9.0-Multi-Alpha-6",
              connected: Boolean(u.poweredOn && u.connected),
            })),
        };
      }
      this.notify();
      return res;
    }

    const caps = capabilitiesSnapshot();
    if (!caps.portable) {
      openBackendConnectModal("real-hardware");
      throw new Error("Connect to a SlapRF Server to discover FPVGate timers.");
    }

    await this.refreshStatus();
    const resp = await fetch(
      resolveBackendUrl(`/v1/fpvgate/network/devices?port=${encodeURIComponent(String(port || DEFAULT_FPVGATE_PORT))}`),
      {
        method: "GET",
        headers: { Accept: "application/json" },
      }
    );
    if (!resp.ok) {
      throw new Error(`FPVGate scan failed (HTTP ${resp.status})`);
    }
    const data = (await resp.json()) as {
      devices: Array<{
        host: string;
        port: number;
        firmwareVersion?: string;
        board?: string;
        radio?: number;
        nodeCount?: number;
        rawMax?: number;
      }>;
    };
    const connectedEps = new Set(
      this.backendSnapshots.filter((s) => s.connected).map((s) => s.endpoint)
    );
    const devices: FPVGateDiscoveredDevice[] = (data.devices ?? []).map((d, idx) => {
      const p = d.port || DEFAULT_FPVGATE_PORT;
      const ep = `${d.host}:${p}`;
      return {
        host: d.host,
        port: p,
        label: `F${idx + 1}`,
        nodeCount: d.nodeCount || 8,
        board: d.board,
        firmwareVersion: d.firmwareVersion,
        radio: d.radio,
        rawMax: d.rawMax,
        connected: connectedEps.has(ep),
      };
    });
    this.notify();
    return { subnet: "Wi-Fi AP + LAN", devices };
  }

  public async connectUsbNetworking(store: AppStore, api: ApiClient): Promise<void> {
    this.lastError = "";
    if (store.simulatorRunning) {
      const units = store.simState?.fpvgateUnits ?? [];
      const target = units.find((u) => !u.connected && u.poweredOn) ?? units[0];
      const timerId = target?.timerId ?? 2;
      await api.simFPVGateAction({
        action: "connect",
        timerId,
      });
      this.notify();
      return;
    }

    if (!capabilitiesSnapshot().portable) {
      openBackendConnectModal("real-hardware");
      this.lastError = "Connect to a SlapRF Server to link physical FPVGate USB Net devices.";
      this.notify();
      throw new Error(this.lastError);
    }

    const resp = await fetch(resolveBackendUrl("/v1/fpvgate/connections"), {
      method: "POST",
      headers: { "Content-Type": "application/json", Accept: "application/json" },
      body: JSON.stringify({
        transport: "usbnet",
        host: DEFAULT_FPVGATE_USB_NET_HOST,
        port: DEFAULT_FPVGATE_PORT,
      }),
    });
    const payload = (await resp.json().catch(() => ({}))) as {
      error?: string;
      connection?: FPVGateClientDiagSnapshot;
    };
    await this.refreshStatus();
    await api.refresh().catch(() => undefined);

    if (!resp.ok || payload.error) {
      const msg =
        "Could not reach an FPVGate S3 over USB Net. Make sure the USB-C cable is plugged into the S3 native USB port on Windows or Linux (on macOS, use FPVGate (Network) over Wi-Fi).";
      this.lastError = msg;
      this.notify();
      throw new Error(msg);
    }
    this.notify();
  }

  public async connectDevice(
    store: AppStore,
    api: ApiClient,
    opts: {
      host: string;
      port?: number;
      mirrorRace?: boolean;
      preferredLabel?: string;
      preferredTimerId?: number;
    }
  ): Promise<void> {
    const cleanHost = opts.host.trim();
    const cleanPort = opts.port && opts.port > 0 ? Math.round(opts.port) : DEFAULT_FPVGATE_PORT;
    if (!cleanHost) {
      this.lastError = "Enter an FPVGate IP address or hostname (for example 192.168.4.1 or fpvgate.local).";
      this.notify();
      throw new Error(this.lastError);
    }

    this.lastError = "";
    if (store.simulatorRunning) {
      await api.simFPVGateAction({
        action: "connect-host",
        host: cleanHost,
        port: cleanPort,
        label: opts.preferredLabel,
        mirrorRace: opts.mirrorRace,
      });
      this.notify();
      return;
    }

    if (!capabilitiesSnapshot().portable) {
      openBackendConnectModal("real-hardware");
      this.lastError = "Connect to a SlapRF Server to link physical FPVGate devices.";
      this.notify();
      throw new Error(this.lastError);
    }

    const resp = await fetch(resolveBackendUrl("/v1/fpvgate/connections"), {
      method: "POST",
      headers: { "Content-Type": "application/json", Accept: "application/json" },
      body: JSON.stringify({
        timerId: opts.preferredTimerId ?? 0,
        label: opts.preferredLabel?.trim() || "",
        transport: "http",
        host: cleanHost,
        port: cleanPort,
        ...(opts.mirrorRace !== undefined ? { mirrorRace: opts.mirrorRace } : {}),
      }),
    });
    const payload = (await resp.json().catch(() => ({}))) as {
      error?: string;
      connection?: FPVGateClientDiagSnapshot;
    };
    await this.refreshStatus();
    await api.refresh().catch(() => undefined);

    if (!resp.ok || payload.error) {
      const msg = payload.error || `Could not connect to FPVGate timer at ${cleanHost}:${cleanPort}.`;
      this.lastError = msg;
      this.notify();
      throw new Error(msg);
    }

    if (payload.connection) {
      this.saveTarget({
        timerId: payload.connection.timerId,
        label: payload.connection.label,
        transport: "http",
        host: cleanHost,
        port: cleanPort,
        mirrorRace: payload.connection.mirrorRace,
      });
    }
    this.notify();
  }

  public async connectUsb(store: AppStore, api: ApiClient, baudRate = 0): Promise<void> {
    this.lastError = "";
    if (!store.simulatorRunning && !capabilitiesSnapshot().portable) {
      openBackendConnectModal("real-hardware");
      this.lastError = "Connect to a SlapRF Server to link physical FPVGate USB devices.";
      this.notify();
      throw new Error(this.lastError);
    }

    bindSimSerialStore(store);
    const selected = await pickUsbPort({ showAllPorts: true, transport: "usb", vendor: "fpvgate" });
    if (store.simulatorRunning || isSimulatedSerialPort(selected)) {
      const simTimerId = isSimulatedSerialPort(selected) ? selected.simulatedTimerId : 2;
      const units = store.simState?.fpvgateUnits ?? [];
      const u = units.find((x) => x.timerId === simTimerId);
      const portName =
        (isSimulatedSerialPort(selected) && selected.simulatedPortName) ||
        u?.portName?.trim() ||
        `SIM-FG-USB${Math.max(1, simTimerId - 1)}`;
      await this.connectUSBDevice(store, api, {
        portName,
        baudRate,
        preferredLabel: u?.label,
        preferredTimerId: simTimerId,
      });
      return;
    }

    if (!isBackendSerialPort(selected)) {
      throw new Error("Expected a native OS USB port from SlapRF Server.");
    }
    await this.connectUSBDevice(store, api, {
      portName: selected.portName,
      baudRate,
    });
  }

  public async connectUSBDevice(
    store: AppStore,
    api: ApiClient,
    opts: {
      portName: string;
      baudRate?: number;
      preferredLabel?: string;
      preferredTimerId?: number;
    }
  ): Promise<void> {
    const cleanPort = opts.portName.trim();
    if (!cleanPort) {
      this.lastError = "Select an FPVGate USB serial port.";
      this.notify();
      throw new Error(this.lastError);
    }

    this.lastError = "";
    if (store.simulatorRunning) {
      await api.simFPVGateAction({
        action: "connect-port",
        portName: cleanPort,
        baudRate: opts.baudRate || 0,
        label: opts.preferredLabel,
      });
      this.notify();
      return;
    }

    const resp = await fetch(resolveBackendUrl("/v1/fpvgate/connections"), {
      method: "POST",
      headers: { "Content-Type": "application/json", Accept: "application/json" },
      body: JSON.stringify({
        timerId: opts.preferredTimerId ?? 0,
        label: opts.preferredLabel?.trim() || "",
        transport: "usb",
        portName: cleanPort,
        baudRate: opts.baudRate || 0,
      }),
    });
    const payload = (await resp.json().catch(() => ({}))) as {
      error?: string;
      connection?: FPVGateClientDiagSnapshot;
    };
    await this.refreshStatus();
    await api.refresh().catch(() => undefined);

    if (!resp.ok || payload.error) {
      const msg = payload.error || `Could not open FPVGate USB port ${cleanPort}.`;
      this.lastError = msg;
      this.notify();
      throw new Error(msg);
    }
    this.notify();
  }

  public async disconnectDevice(store: AppStore, api: ApiClient, timerId: number): Promise<void> {
    this.lastError = "";
    if (store.simulatorRunning) {
      await api.simFPVGateAction({ action: "disconnect", timerId });
      this.notify();
      return;
    }
    if (!capabilitiesSnapshot().portable) return;
    await fetch(resolveBackendUrl(`/v1/fpvgate/connections/${encodeURIComponent(String(timerId))}`), {
      method: "DELETE",
      headers: { Accept: "application/json" },
    }).catch(() => undefined);
    this.removeSavedTarget(timerId);
    await this.refreshStatus();
    await api.refresh().catch(() => undefined);
    this.notify();
  }

  public async disconnectAll(store: AppStore, api: ApiClient): Promise<void> {
    const list = this.snapshots(store);
    for (const s of list) {
      await this.disconnectDevice(store, api, s.timerId);
    }
  }

  public async setMirrorRace(
    store: AppStore,
    api: ApiClient,
    timerId: number,
    mirrorRace: boolean
  ): Promise<void> {
    if (store.simulatorRunning) {
      await api.simFPVGateAction({ action: "update", timerId, mirrorRace });
      this.notify();
      return;
    }
    if (!capabilitiesSnapshot().portable) return;
    await fetch(resolveBackendUrl(`/v1/fpvgate/connections/${encodeURIComponent(String(timerId))}:mirror-race`), {
      method: "POST",
      headers: { "Content-Type": "application/json", Accept: "application/json" },
      body: JSON.stringify({ mirrorRace }),
    });
    await this.refreshStatus();
    this.notify();
  }

  public async triggerTestPass(
    store: AppStore,
    api: ApiClient,
    timerId: number,
    nodeIndex = 0
  ): Promise<void> {
    if (store.simulatorRunning) {
      await api.simFPVGateAction({ action: "test-pass", timerId, nodeIndex });
      this.notify();
      return;
    }
    if (!capabilitiesSnapshot().portable) return;
    const resp = await fetch(
      resolveBackendUrl(`/v1/fpvgate/connections/${encodeURIComponent(String(timerId))}:test-pass`),
      {
        method: "POST",
        headers: { "Content-Type": "application/json", Accept: "application/json" },
        body: JSON.stringify({ node: nodeIndex }),
      }
    );
    if (!resp.ok) {
      const payload = (await resp.json().catch(() => ({}))) as { error?: string };
      throw new Error(payload.error || `Test pass failed (HTTP ${resp.status})`);
    }
    await api.refresh().catch(() => undefined);
  }

  public async identifyDevice(
    store: AppStore,
    api: ApiClient,
    timerId: number,
    on = true
  ): Promise<void> {
    if (store.simulatorRunning) {
      await api.simFPVGateAction({ action: "identify", timerId, on });
      this.notify();
      return;
    }
    if (!capabilitiesSnapshot().portable) return;
    const resp = await fetch(
      resolveBackendUrl(`/v1/fpvgate/connections/${encodeURIComponent(String(timerId))}:identify`),
      {
        method: "POST",
        headers: { "Content-Type": "application/json", Accept: "application/json" },
        body: JSON.stringify({ on }),
      }
    );
    if (!resp.ok) {
      const payload = (await resp.json().catch(() => ({}))) as { error?: string };
      throw new Error(payload.error || `Identify failed (HTTP ${resp.status})`);
    }
    await this.refreshStatus();
  }

  public async runUSBScan(
    store: AppStore,
    api: ApiClient,
    opts: {
      timerId: number;
      mode: "once" | "live" | "stop";
      start: number;
      stop: number;
      step: number;
    }
  ) {
    if (store.simulatorRunning) {
      const res = await api.runFPVGateUSBScan(opts);
      this.notify();
      return res;
    }
    const resp = await fetch(
      resolveBackendUrl(`/v1/fpvgate/connections/${encodeURIComponent(String(opts.timerId))}:scan`),
      {
        method: "POST",
        headers: { "Content-Type": "application/json", Accept: "application/json" },
        body: JSON.stringify({
          mode: opts.mode,
          start: opts.start,
          stop: opts.stop,
          step: opts.step,
        }),
      }
    );
    const payload = (await resp.json().catch(() => ({}))) as {
      ok?: boolean;
      error?: string;
      scanLive?: boolean;
      scan?: FPVGateClientDiagSnapshot["lastScan"];
    };
    if (!resp.ok || payload.error) {
      throw new Error(payload.error || `Spectrum scan failed (HTTP ${resp.status})`);
    }
    await this.refreshStatus();
    return payload;
  }

  public async listUSBPorts(store: AppStore, showAll = false): Promise<FPVGateUSBPortInfo[]> {
    if (store.simulatorRunning) {
      const units = store.simState?.fpvgateUnits ?? [];
      return units
        .filter((u) => u.poweredOn)
        .map((u, idx) => {
          const portName = u.portName?.trim() || `SIM-FG-USB${idx + 1}`;
          return {
            name: portName,
            isUsb: true,
            product: `Simulated FPVGate C5MK USB (${u.nodeCount === 1 ? 1 : 8} nodes)`,
            label: u.label?.trim() || `F${Math.max(1, u.timerId - 1)}`,
            timerId: u.timerId,
            nodeCount: u.nodeCount === 1 ? 1 : 8,
            baudRate: u.baudRate || 115200,
            apiLevel: u.apiLevel || 36,
            connected: Boolean(u.poweredOn && u.connected),
          };
        });
    }
    if (!capabilitiesSnapshot().portable) {
      return [];
    }
    const resp = await fetch(
      resolveBackendUrl(`/v1/fpvgate/usb/ports${showAll ? "?all=1" : ""}`),
      {
        method: "GET",
        headers: { Accept: "application/json" },
        cache: "no-store",
      }
    );
    if (!resp.ok) {
      throw new Error(`USB port enumeration failed (HTTP ${resp.status})`);
    }
    const data = (await resp.json()) as { ports?: FPVGateUSBPortInfo[] };
    const connectedPorts = new Set(
      this.backendSnapshots
        .filter((s) => s.connected && s.transport === "usb")
        .map((s) => (s.portName || s.endpoint).toUpperCase())
    );
    return (data.ports ?? []).map((p) => ({
      ...p,
      connected: connectedPorts.has(p.name.toUpperCase()),
    }));
  }

  public hasActiveConnection(store?: AppStore): boolean {
    return this.snapshots(store).some((s) => s.connected);
  }
}

export const fpvgateHardwareLink = new FPVGateHardwareLinkService();
export const sharedFPVGateLink = fpvgateHardwareLink;
