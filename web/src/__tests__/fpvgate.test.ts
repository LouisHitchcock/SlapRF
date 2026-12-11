import { Router } from "../core/router";
import { Sidebar } from "../layout/Sidebar";
import { assembleRealState, splitRealState } from "../services/engine_persistence";
import { sharedFPVGateLink } from "../services/fpvgate_hardware_link";
import { enterThresholdAt, exitThresholdAt, rhThresholdAt } from "../state/selectors";
import { isFPVGateMode, isNode255Mode, isRotorHazardMode, isSlapRFMode } from "../types/models";
import { DebugView } from "../views/DebugView";
import { NetworkView } from "../views/NetworkView";
import { SimView } from "../views/SimView";
import { TrackEditor } from "../widgets/TrackEditor";
import {
  describe,
  expect,
  flushMicrotasks,
  it,
  makeDetectedTimer,
  makeFullState,
  makeGate,
  makeMockApiClient,
  makePilot,
  makeStore,
  mountHtml,
} from "./harness";

describe("FPVGate (Network), FPVGate (USB Net) & FPVGate (USB Serial) — Models, Persistence, Simulator, NetworkView & DebugView", () => {
  it("classifies fpvgate, fpvgate_usbnet, and fpvgate_usb as FPVGate and 0-255 node scale modes while keeping RotorHazard distinct", () => {
    expect(isFPVGateMode("fpvgate")).toBe(true);
    expect(isFPVGateMode("fpvgate_usbnet")).toBe(true);
    expect(isFPVGateMode("fpvgate_usb")).toBe(true);
    expect(isFPVGateMode("rotorhazard")).toBe(false);
    expect(isFPVGateMode("slaprf")).toBe(false);

    expect(isNode255Mode("fpvgate")).toBe(true);
    expect(isNode255Mode("fpvgate_usbnet")).toBe(true);
    expect(isNode255Mode("fpvgate_usb")).toBe(true);
    expect(isNode255Mode("rotorhazard")).toBe(true);
    expect(isNode255Mode("rotorhazard_usb")).toBe(true);
    expect(isNode255Mode("slaprf")).toBe(false);
    expect(isNode255Mode("laprf")).toBe(false);

    expect(isRotorHazardMode("fpvgate")).toBe(false);
    expect(isSlapRFMode("fpvgate")).toBe(false);

    const store = makeStore({
      timingHardwareMode: "fpvgate_usbnet",
      pilots: [makePilot(1, { rhEnterThreshold: 112, rhExitThreshold: 82 })],
      gates: [makeGate(1, { assignedTimerId: 2, role: "START_FINISH", rhEnterThresholds: [132], rhExitThresholds: [96] })],
    });
    expect(rhThresholdAt(store, 1, 1)).toEqual({
      enter: 132,
      exit: 96,
      enterCalibrated: true,
      exitCalibrated: true,
    });
    expect(enterThresholdAt(store, 1, 1)).toEqual({ dbm: 132, calibrated: true });
    expect(exitThresholdAt(store, 1, 1)).toEqual({ dbm: 96, calibrated: true });
  });

  it("round-trips savedFPVGate* scoped gates and timers through IndexedDB splitRealState/assembleRealState", () => {
    const split = splitRealState({
      timingHardwareMode: "fpvgate",
      elapsedUs: 1000,
      raceArmed: true,
      rules: {},
      pilots: [{ slotIndex: 1, callsign: "FPVOne", channel: 1 }],
      gates: [{ gateId: 1, name: "Start", role: "START_FINISH", trackOrder: 0, assignedTimerId: 2 }],
      timers: [{ timerId: 2, timerLabel: "F1" }],
      savedFPVGateGates: [{ gateId: 1, name: "FPV Start", role: "START_FINISH", trackOrder: 0, assignedTimerId: 2 }],
      savedFPVGateTimers: [{ timerId: 2, timerLabel: "F1", fingerprint: "FG000002" }],
      hasSavedFPVGateState: true,
      savedFPVGateUSBNetGates: [{ gateId: 1, name: "USBNet Gate", role: "START_FINISH", trackOrder: 0, assignedTimerId: 2 }],
      savedFPVGateUSBNetTimers: [{ timerId: 2, timerLabel: "F1", fingerprint: "FG000002" }],
      hasSavedFPVGateUSBNetState: true,
      savedFPVGateUSBGates: [{ gateId: 1, name: "C5MK Gate", role: "START_FINISH", trackOrder: 0, assignedTimerId: 2 }],
      savedFPVGateUSBTimers: [{ timerId: 2, timerLabel: "F1", fingerprint: "FG000002" }],
      hasSavedFPVGateUSBState: true,
      laps: [],
      crossings: [],
      filtered: [],
    });

    const reassembled = assembleRealState(split.config, split.laps, split.crossings, split.filtered)!;
    expect(reassembled).not.toBeNull();
    expect(reassembled.timingHardwareMode).toBe("fpvgate");
    expect(reassembled.hasSavedFPVGateState).toBe(true);
    expect(reassembled.hasSavedFPVGateUSBNetState).toBe(true);
    expect(reassembled.hasSavedFPVGateUSBState).toBe(true);
    expect((reassembled.savedFPVGateGates as Array<{ name: string }>)[0].name).toBe("FPV Start");
    expect((reassembled.savedFPVGateUSBNetGates as Array<{ name: string }>)[0].name).toBe("USBNet Gate");
    expect((reassembled.savedFPVGateUSBGates as Array<{ name: string }>)[0].name).toBe("C5MK Gate");
    expect((reassembled.savedFPVGateTimers as Array<{ fingerprint: string }>)[0].fingerprint).toBe("FG000002");
  });

  it("renders FPVGate (Network) Simulator, NetworkView, TrackEditor, and DebugView with 8-node C5 & 1-node RX5808", async () => {
    const store = makeStore({
      simulatorRunning: true,
      timingHardwareMode: "fpvgate",
      pilots: [
        makePilot(1, { callsign: "Vanover", channel: 1, rhEnterThreshold: 95, rhExitThreshold: 70 }),
        makePilot(2, { callsign: "Headsup", channel: 3, rhEnterThreshold: 105, rhExitThreshold: 78 }),
      ],
      gates: [
        makeGate(1, { assignedTimerId: 2, timerLabel: "F1", role: "START_FINISH", trackOrder: 0 }),
        makeGate(2, { assignedTimerId: 3, timerLabel: "F2", role: "SECTOR_GATE", trackOrder: 1 }),
      ],
      timers: [
        makeDetectedTimer(2, {
          timerLabel: "F1",
          fingerprint: "FG000002",
          firmwareVersion: "v1.4.2-c5",
          endpointAddr: "192.168.1.101:80",
          online: true,
        }),
        makeDetectedTimer(3, {
          timerLabel: "F2",
          fingerprint: "FG000003",
          firmwareVersion: "v1.4.2",
          endpointAddr: "192.168.1.102:80",
          online: true,
        }),
      ],
      simState: {
        running: true,
        speedMultiplier: 5,
        pilots: [],
        fpvgateUnits: [
          {
            timerId: 2,
            label: "F1",
            transport: "network",
            host: "192.168.1.101",
            port: 80,
            nodeCount: 8,
            radio: 2,
            rawMax: 1023,
            firmwareVersion: "v1.4.2-c5",
            board: "FPVGateC5MKAIO",
            poweredOn: true,
            connected: true,
            mirrorRace: true,
            gateArmed: true,
            clockDeltaMs: 0.4,
            heartbeatsRx: 42,
            passesRx: 3,
            nodeFreqsMhz: [5658, 0, 5732, 0, 0, 0, 0, 0],
            nodeEnterLevels: [95, 90, 105, 90, 90, 90, 90, 90],
            nodeExitLevels: [70, 70, 78, 70, 70, 70, 70, 70],
            slotRssi: [88, 0, 32, 0, 0, 0, 0, 0],
            assignedGateId: 1,
            assignedGateName: "#1 Start / Finish",
          },
          {
            timerId: 3,
            label: "F2",
            transport: "network",
            host: "192.168.1.102",
            port: 80,
            nodeCount: 1,
            radio: 1,
            rawMax: 255,
            firmwareVersion: "v1.4.2",
            board: "FPVGateS3_2",
            poweredOn: true,
            connected: true,
            mirrorRace: false,
            gateArmed: true,
            clockDeltaMs: -0.6,
            heartbeatsRx: 38,
            passesRx: 2,
            nodeFreqsMhz: [5658],
            nodeEnterLevels: [95],
            nodeExitLevels: [70],
            slotRssi: [44],
            assignedGateId: 2,
            assignedGateName: "#2 Split 1",
          },
        ],
      },
    });

    const snaps = sharedFPVGateLink.snapshots(store);
    expect(snaps).toHaveLength(2);
    expect(snaps[0].label).toBe("F1");
    expect(snaps[0].nodeCount).toBe(8);
    expect(snaps[0].mirrorRace).toBe(true);
    expect(snaps[1].label).toBe("F2");
    expect(snaps[1].nodeCount).toBe(1);
    expect(snaps[1].mirrorRace).toBe(false);

    const { api, calls } = makeMockApiClient(store);
    const router = new Router();
    const root = mountHtml(`
      <aside id="sb-fpv"></aside>
      <div id="sim-fpv"></div>
      <div id="net-fpv"></div>
      <div id="trk-fpv"></div>
      <div id="dbg-fpv"></div>
    `);
    const sb = new Sidebar(root.querySelector("#sb-fpv")!, store, router);
    const simView = new SimView(root.querySelector("#sim-fpv")!, store, api);
    const netView = new NetworkView(root.querySelector("#net-fpv")!, store, api, router);
    const trkEd = new TrackEditor(root.querySelector("#trk-fpv")!, store, api);
    const dbgView = new DebugView(root.querySelector("#dbg-fpv")!, api, store);

    try {
      await flushMicrotasks();

      // SimView renders Simulated FPVGate Network timers with Host:Port, 8 nodes (C5) / 1 node (RX5808), and Timer LED/Audio toggle
      const simTxt = root.querySelector("#sim-fpv")!.textContent ?? "";
      expect(simTxt).toContain("Simulated FPVGate Network timers");
      expect(simTxt).toContain("8 nodes (C5)");
      expect(simTxt).toContain("1 node (RX5808)");
      expect(simTxt).toContain("Timer LED/Audio");

      const mirrorChk = root.querySelector<HTMLInputElement>(
        '#sim-fpv input[data-field="fpvgate-mirror"][data-timer-id="3"]'
      )!;
      expect(mirrorChk).not.toBeNull();
      expect(mirrorChk.checked).toBe(false);
      mirrorChk.checked = true;
      mirrorChk.dispatchEvent(new Event("change", { bubbles: true }));
      await flushMicrotasks();
      expect(
        calls.some(
          (c) =>
            c.method === "simFPVGateAction" &&
            (c.args[0] as { action?: string; timerId?: number; mirrorRace?: boolean })?.action === "update" &&
            (c.args[0] as { timerId?: number })?.timerId === 3 &&
            (c.args[0] as { mirrorRace?: boolean })?.mirrorRace === true
        )
      ).toBe(true);

      // NetworkView defaults manual host input to Gate Wi-Fi AP 192.168.4.1 and renders connected LAN timers
      const hostInput = root.querySelector<HTMLInputElement>("#net-fpv input[data-field='fpvgate-host']")!;
      expect(hostInput).not.toBeNull();
      expect(hostInput.value).toBe("192.168.4.1");

      const netTxt = root.querySelector("#net-fpv")!.textContent ?? "";
      expect(netTxt).toContain("FPVGate Network timers");
      expect(netTxt).toContain("192.168.1.101:80");
      expect(netTxt).toContain("192.168.1.102:80");
      expect(netTxt).toContain("10-bit C5 · 8 nodes");
      expect(netTxt).toContain("RX5808 · 1 node");
      expect(netTxt).toContain("FPVGateC5MKAIO · v1.4.2-c5");
      expect(netTxt).toContain("Timer LED/Audio: On");
      expect(netTxt).toContain("Timer LED/Audio: Off");

      // TrackEditor uses 0-255 RSSI Enter / Exit thresholds for FPVGate
      const trkTxt = root.querySelector("#trk-fpv")!.textContent ?? "";
      expect(trkTxt).toContain("F1");
      expect(trkTxt).toContain("F2");

      // DebugView renders FPVGate status & runs HTTP + SSE self-test
      const dbgStatusTxt = root.querySelector("#dbg-fpv [data-slot='status']")!.textContent ?? "";
      expect(dbgStatusTxt).toContain("FPVGate v1.4.2-c5");
      expect(dbgStatusTxt).toContain("Sim FPVGate");

      const selfTestBtn = root.querySelector<HTMLButtonElement>("#dbg-fpv [data-action='selftest']")!;
      expect(selfTestBtn.disabled).toBe(false);
      selfTestBtn.click();
      await flushMicrotasks();
      const selfTestTxt = root.querySelector("#dbg-fpv [data-slot='selftest']")!.textContent ?? "";
      expect(selfTestTxt).toContain("HTTP + SSE link");
      expect(selfTestTxt).toContain("Timer & radio");
      expect(selfTestTxt).toContain("C5 (10-bit)");
    } finally {
      sb.destroy();
      simView.destroy();
      netView.destroy();
      trkEd.destroy();
      dbgView.destroy();
      router.clearListeners();
    }
  });

  it("renders FPVGate (USB Net) with one-click Connect USB and zero IP/port input fields", async () => {
    const store = makeStore({
      simulatorRunning: true,
      timingHardwareMode: "fpvgate_usbnet",
      pilots: [makePilot(1, { callsign: "USBNetPilot", channel: 1, rhEnterThreshold: 98, rhExitThreshold: 72 })],
      gates: [makeGate(1, { assignedTimerId: 2, timerLabel: "F1", role: "START_FINISH", trackOrder: 0 })],
      timers: [
        makeDetectedTimer(2, {
          timerLabel: "F1",
          fingerprint: "FG000002",
          firmwareVersion: "1.9.0-Multi-Alpha-6",
          online: false,
        }),
      ],
      simState: {
        running: true,
        speedMultiplier: 5,
        pilots: [],
        fpvgateUnits: [
          {
            timerId: 2,
            label: "F1",
            transport: "usbnet",
            host: "192.168.7.1",
            port: 80,
            nodeCount: 8,
            radio: 2,
            rawMax: 1023,
            firmwareVersion: "1.9.0-Multi-Alpha-6",
            board: "FPVGateC5MKAIO",
            poweredOn: true,
            connected: false,
            mirrorRace: true,
            gateArmed: true,
            clockDeltaMs: 0.3,
            heartbeatsRx: 20,
            passesRx: 1,
            nodeFreqsMhz: [5658, 0, 0, 0, 0, 0, 0, 0],
            nodeEnterLevels: [98, 90, 90, 90, 90, 90, 90, 90],
            nodeExitLevels: [72, 70, 70, 70, 70, 70, 70, 70],
            slotRssi: [74, 0, 0, 0, 0, 0, 0, 0],
            assignedGateId: 1,
            assignedGateName: "#1 Start / Finish",
          },
        ],
      },
    });

    const { api, calls } = makeMockApiClient(store);
    const router = new Router();
    const root = mountHtml(`
      <div id="sim-fg-usbnet"></div>
      <div id="net-fg-usbnet"></div>
    `);
    const simView = new SimView(root.querySelector("#sim-fg-usbnet")!, store, api);
    const netView = new NetworkView(root.querySelector("#net-fg-usbnet")!, store, api, router);

    try {
      await flushMicrotasks();

      // Zero IP or port inputs in FPVGate (USB Net)!
      const connSlot = root.querySelector<HTMLElement>("#net-fg-usbnet [data-slot='fpvgate-connection']")!;
      expect(connSlot.style.display).toBe("none");
      expect(root.querySelector("#net-fg-usbnet input[data-field='fpvgate-host']")).toBeNull();
      expect(root.querySelector("#net-fg-usbnet input[data-field='fpvgate-port']")).toBeNull();

      // SimView shows USB Net badge instead of IP input
      expect(root.querySelector("#sim-fg-usbnet")!.textContent ?? "").toContain("Simulated FPVGate USB Net timers");
      expect(root.querySelector("#sim-fg-usbnet input[data-field='fpvgate-host']")).toBeNull();

      // Clicking Connect USB links directly without prompting for an IP
      const connectBtn = root.querySelector<HTMLButtonElement>("#net-fg-usbnet [data-action='fpvgate-usbnet-connect']")!;
      expect(connectBtn).not.toBeNull();
      expect(connectBtn.textContent ?? "").toContain("Connect USB");
      connectBtn.click();
      await flushMicrotasks();

      expect(
        calls.some(
          (c) =>
            c.method === "simFPVGateAction" &&
            (c.args[0] as { action?: string; timerId?: number })?.action === "connect" &&
            (c.args[0] as { timerId?: number })?.timerId === 2
        )
      ).toBe(true);

      // Simulate connected state and verify card shows USB Net (no confusing IP address)
      store.simState!.fpvgateUnits![0].connected = true;
      store.hydrate(
        makeFullState({
          simulatorRunning: true,
          timingHardwareMode: "fpvgate_usbnet",
          pilots: store.pilots,
          gates: store.nodes,
          timers: store.detectedTimers,
          simState: store.simState!,
        })
      );
      await flushMicrotasks();
      await new Promise<void>((r) => window.requestAnimationFrame(() => r()));

      const netTxt = root.querySelector("#net-fg-usbnet")!.textContent ?? "";
      expect(netTxt).toContain("FPVGate USB Net timer");
      expect(netTxt).toContain("USB Net");
      expect(netTxt).not.toContain("192.168.7.1");
    } finally {
      simView.destroy();
      netView.destroy();
      router.clearListeners();
    }
  });

  it("renders FPVGate (USB Serial) C5MK serial mode with 0-255 spectrum scan & USB port picker", async () => {
    const store = makeStore({
      simulatorRunning: true,
      timingHardwareMode: "fpvgate_usb",
      pilots: [makePilot(1, { callsign: "C5Pilot", channel: 5, rhEnterThreshold: 100, rhExitThreshold: 74 })],
      gates: [makeGate(1, { assignedTimerId: 2, timerLabel: "F1", role: "START_FINISH", trackOrder: 0 })],
      timers: [
        makeDetectedTimer(2, {
          timerLabel: "F1",
          fingerprint: "FG000002",
          firmwareVersion: "API 36",
          endpointAddr: "SIM-FG-USB1",
          online: true,
        }),
      ],
      simState: {
        running: true,
        speedMultiplier: 5,
        pilots: [],
        fpvgateUnits: [
          {
            timerId: 2,
            label: "F1",
            transport: "usb",
            host: "192.168.7.1",
            port: 80,
            portName: "SIM-FG-USB1",
            baudRate: 115200,
            apiLevel: 36,
            nodeCount: 8,
            radio: 2,
            rawMax: 255,
            firmwareVersion: "FPVGate C5MK (API 36)",
            poweredOn: true,
            connected: true,
            gateArmed: true,
            clockDeltaMs: 0.2,
            heartbeatsRx: 30,
            passesRx: 1,
            nodeFreqsMhz: [0, 0, 0, 0, 5805, 0, 0, 0],
            nodeEnterLevels: [90, 90, 90, 90, 100, 90, 90, 90],
            nodeExitLevels: [70, 70, 70, 70, 74, 70, 70, 70],
            slotRssi: [18, 18, 18, 18, 92, 18, 18, 18],
            assignedGateId: 1,
            assignedGateName: "#1 Start / Finish",
          },
        ],
      },
    });

    const { api, calls } = makeMockApiClient(store);
    const router = new Router();
    const root = mountHtml(`
      <div id="sim-fg-usb"></div>
      <div id="net-fg-usb"></div>
      <div id="dbg-fg-usb"></div>
    `);
    const simView = new SimView(root.querySelector("#sim-fg-usb")!, store, api);
    const netView = new NetworkView(root.querySelector("#net-fg-usb")!, store, api, router);
    const dbgView = new DebugView(root.querySelector("#dbg-fg-usb")!, api, store);

    try {
      await flushMicrotasks();

      expect(root.querySelector("#sim-fg-usb")!.textContent ?? "").toContain("Simulated FPVGate USB Serial devices");
      expect(root.querySelector("#net-fg-usb")!.textContent ?? "").toContain("FPVGate USB Serial timers");
      expect(root.querySelector("#net-fg-usb")!.textContent ?? "").toContain("SIM-FG-USB1");

      const specSec = root.querySelector<HTMLElement>("#dbg-fg-usb [data-section-anchor='spectrum-scan']")!;
      expect(specSec.hidden).toBe(false);
      const scanOnceBtn = root.querySelector<HTMLButtonElement>("#dbg-fg-usb [data-action='scan']")!;
      expect(scanOnceBtn.disabled).toBe(false);
      scanOnceBtn.click();
      await flushMicrotasks();
      expect(
        calls.some(
          (c) =>
            c.method === "runFPVGateUSBScan" &&
            (c.args[0] as { mode?: string })?.mode === "once"
        )
      ).toBe(true);
    } finally {
      simView.destroy();
      netView.destroy();
      dbgView.destroy();
      router.clearListeners();
    }
  });
});
