import { downloadBinaryFile, downloadTextFile } from "../core/android_bridge";
import { Router } from "../core/router";
import { Sidebar } from "../layout/Sidebar";
import {
  ANDROID_SYSTEM_VOICE_URI,
  Announcer,
  formatSpokenHeatLabel,
  lapCallout,
  spokenName,
} from "../services/announcer";
import {
  assembleNumericPhonemeIds,
  buildPiperNumberVocabWords,
  DEFAULT_PIPER_VOICE_URI,
  FOLA_PIPER_VOICE_URI,
  getPiperVoice,
  normalizeVoiceFolderUrl,
  ORUS_PIPER_VOICE_URI,
  PIPER_VOICES,
  PiperNeuralTts,
  prepareTextForPiper,
  readPreviewVoiceQuery,
  resolvePiperVoiceUrls,
  splitLapNumberIntoVocabWords,
  splitPiperClauses,
  tightenPiperClausePauses,
  trimPiperClauseEdges,
} from "../services/piper_tts";
import { VoiceTester } from "../widgets/VoiceTester";
import {
  clearAcceptedVoiceLicenses,
  hasAcceptedVoiceLicense,
  parseVoiceLicenseMarkdown,
} from "../services/voice_license";
import { AnnouncerSettings } from "../widgets/AnnouncerSettings";
import { usbPool, type TimerStatus } from "../services/timer_console";
import {
  beforeEach,
  describe,
  expect,
  it,
  makeCrossing,
  makeGate,
  makeHeat,
  makeLap,
  makePilot,
  makeRaceState,
  makeSeat,
  makeStore,
  mountHtml,
  spyOn,
} from "./harness";

interface FakeAudioRig {
  oscillatorsStarted: number[];
  spokenTexts: string[];
  cancelCalls: number;
  rejectWithNotAllowed: boolean;
  finishCurrentSpeech: () => void;
}

function installFakeSpeechAndAudio(): FakeAudioRig {
  const rig: FakeAudioRig = {
    oscillatorsStarted: [],
    spokenTexts: [],
    cancelCalls: 0,
    rejectWithNotAllowed: false,
    finishCurrentSpeech: () => {},
  };

  let activeUtterance: SpeechSynthesisUtterance | null = null;
  rig.finishCurrentSpeech = () => {
    const u = activeUtterance;
    activeUtterance = null;
    if (u && typeof u.onend === "function") {
      u.onend(new Event("end") as SpeechSynthesisEvent);
    }
  };

  class FakeAudioContext {
    public currentTime = 0;
    public state: AudioContextState = "running";
    public destination = {} as AudioDestinationNode;

    public createOscillator() {
      let freq = 440;
      const osc = {
        type: "sine",
        frequency: {
          value: 440,
          setValueAtTime: (v: number) => {
            freq = v;
          },
        },
        connect: (next: unknown) => next,
        start: () => {
          rig.oscillatorsStarted.push(Math.round(freq * 100) / 100);
        },
        stop: () => {},
      };
      return osc;
    }

    public createGain() {
      const gainNode = {
        gain: {
          value: 1,
          setValueAtTime: () => {},
          linearRampToValueAtTime: () => {},
          exponentialRampToValueAtTime: () => {},
          cancelScheduledValues: () => {},
        },
        connect: (next: unknown) => next,
      };
      return gainNode;
    }

    public createBiquadFilter() {
      return {
        type: "lowpass",
        frequency: { value: 2000, setValueAtTime: () => {} },
        connect: (next: unknown) => next,
      };
    }

    public createBufferSource() {
      return {
        buffer: null,
        connect: (next: unknown) => next,
        start: () => {},
      };
    }

    public decodeAudioData(): Promise<AudioBuffer> {
      return Promise.resolve({} as AudioBuffer);
    }

    public resume(): Promise<void> {
      this.state = "running";
      return Promise.resolve();
    }

    public suspend(): Promise<void> {
      this.state = "suspended";
      return Promise.resolve();
    }
  }

  spyOn(window, "AudioContext").mockImplementation(
    () => new FakeAudioContext() as unknown as AudioContext
  );

  class FakeSpeechSynthesisUtterance {
    public text: string;
    public lang = "en-US";
    public voice: SpeechSynthesisVoice | null = null;
    public volume = 1;
    public rate = 1;
    public pitch = 1;
    public onend: ((ev: SpeechSynthesisEvent) => unknown) | null = null;
    public onerror: ((ev: SpeechSynthesisErrorEvent) => unknown) | null = null;
    constructor(text = "") {
      this.text = text;
    }
  }

  spyOn(window, "SpeechSynthesisUtterance").mockImplementation(
    (text?: unknown) =>
      new FakeSpeechSynthesisUtterance(typeof text === "string" ? text : "") as unknown as SpeechSynthesisUtterance
  );

  // Force a local English browser voice so Announcer uses browser SpeechSynthesis deterministically
  const fakeVoice = {
    voiceURI: "Google US English",
    name: "Google US English",
    lang: "en-US",
    localService: true,
    default: true,
  } as SpeechSynthesisVoice;

  if ("speechSynthesis" in window) {
    spyOn(window.speechSynthesis, "getVoices").mockReturnValue([fakeVoice]);
    spyOn(window.speechSynthesis, "cancel").mockImplementation(() => {
      rig.cancelCalls++;
      activeUtterance = null;
    });
    spyOn(window.speechSynthesis, "resume").mockImplementation(() => {});
    spyOn(window.speechSynthesis, "speak").mockImplementation((u: unknown) => {
      const utt = u as SpeechSynthesisUtterance;
      activeUtterance = utt;
      if (rig.rejectWithNotAllowed) {
        utt.onerror?.({ error: "not-allowed" } as unknown as SpeechSynthesisErrorEvent);
        return;
      }
      rig.spokenTexts.push(utt.text);
    });
  }

  return rig;
}

describe("services/announcer — Phonetic Names, Lap Formatting, Queue Dedup & Winner Horn Regression", () => {
  beforeEach(() => {
    window.localStorage.setItem(
      "gate-timer.announcer",
      JSON.stringify({
        enabled: true,
        raceLapCallouts: false,
        keepScreenAwake: false,
        voiceURI: "Google US English",
        voiceExplicit: true,
        rate: 1.1,
        volume: 0.8,
      })
    );
  });

  it("formats all-caps callsigns, preserves CamelCase word boundaries, honors phonetics, and trims trailing zeros", () => {
    expect(spokenName("VANOVER")).toBe("Vanover");
    expect(spokenName("MeWo")).toBe("MeWo");
    expect(spokenName("FreeLove")).toBe("FreeLove");
    expect(spokenName("MCK", "MinChan Kim")).toBe("MinChan Kim");
    expect(spokenName("   ")).toBe("");

    expect(lapCallout("VANOVER", 14.0)).toBe("Vanover, 14");
    expect(lapCallout("VANOVER", 14.8)).toBe("Vanover, 14.8");
    expect(lapCallout("VANOVER", 14.08)).toBe("Vanover, 14.08");
    expect(lapCallout("MCK", 11.4, "MinChan")).toBe("MinChan, 11.4");
  });

  it("sanitizes out-of-range or corrupt localStorage preferences back to safe bounds", () => {
    installFakeSpeechAndAudio();
    window.localStorage.setItem(
      "gate-timer.announcer",
      JSON.stringify({
        enabled: "not-a-bool",
        rate: 99.5, // outside 0.8..1.6 -> reset to 1.0
        volume: -5, // outside 0..1 -> reset to 1
        voiceURI: "   ",
      })
    );
    const store = makeStore();
    const ann = new Announcer(store);
    try {
      expect(ann.settings.enabled).toBe(false);
      expect(ann.settings.rate).toBe(1.0);
      expect(ann.settings.volume).toBe(1);
      expect(ann.settings.voiceURI).toBe("Google US English");
    } finally {
      ann.stop();
    }
  });

  it("deduplicates queued laps for the same pilot in practice so stale back-to-back laps are never spoken", async () => {
    const rig = installFakeSpeechAndAudio();
    const store = makeStore({
      pilots: [
        makePilot(1, { callsign: "VANOVER" }),
        makePilot(2, { callsign: "HEADSUP", phoneticName: "Heads Up" }),
      ],
    });
    const ann = new Announcer(store);
    try {
      // Pilot 1 finishes Lap 1 -> starts speaking immediately
      store.ingestLap(makeLap(1, 1, 1, 14.25), []);
      expect(rig.spokenTexts).toEqual(["Vanover, 14.25"]);

      // While Pilot 1's utterance is still speaking, Pilot 2 logs two laps back-to-back (15.10 then 14.05)
      store.ingestLap(makeLap(2, 2, 1, 15.1), []);
      store.ingestLap(makeLap(3, 2, 2, 14.05), []);

      // Finish Pilot 1's utterance and wait past BETWEEN_CALLOUTS_MS (80ms) breath timer
      rig.finishCurrentSpeech();
      await new Promise((r) => window.setTimeout(r, 110));

      // Pilot 2's older 15.1s lap was replaced in queue by their newer 14.05s lap!
      expect(rig.spokenTexts).toEqual(["Vanover, 14.25", "Heads Up, 14.05"]);
    } finally {
      ann.stop();
    }
  });

  it("plays gate-pass confirmation beeps during a live race heat while suppressing spoken laps unless raceLapCallouts is on", async () => {
    const rig = installFakeSpeechAndAudio();
    const runningHeat = makeHeat("W1-H1", {
      state: "running",
      seats: [
        makeSeat(0, 1, { status: "racing" }),
        makeSeat(1, 2, { status: "dq" }), // DQ pilot must be ignored!
      ],
    });
    const race = makeRaceState({
      mode: "race",
      lifecycle: "active",
      activeHeatId: "W1-H1",
      heats: [runningHeat],
    });
    const store = makeStore({
      pilots: [makePilot(1, { callsign: "VANOVER" }), makePilot(2, { callsign: "EVAN" })],
      raceState: race,
    });
    const ann = new Announcer(store);

    try {
      const oscBefore = rig.oscillatorsStarted.length;
      // DQ pilot crossing -> neither beep nor speech
      store.ingestLap(makeLap(1, 2, 1, 13.5), []);
      expect(rig.spokenTexts).toHaveLength(0);

      // Active racing pilot crossing with raceLapCallouts=false -> plays gate-pass beep (~1046.5 Hz), NO speech!
      store.ingestCrossing(makeCrossing(10, 1, 1, 5_000_000, { startedLap: true }));
      store.ingestLap(makeLap(2, 1, 1, 13.2), []);
      expect(rig.oscillatorsStarted.length).toBeGreaterThan(oscBefore);
      expect(rig.oscillatorsStarted).toContain(1046.5);
      expect(rig.spokenTexts).toHaveLength(0);

      // Enable raceLapCallouts -> now speaks pilot laps during live heat
      ann.update({ raceLapCallouts: true });
      store.ingestLap(makeLap(3, 1, 2, 12.95), []);
      expect(rig.spokenTexts).toEqual(["Vanover, 12.95"]);

      // Queue another pilot's lap + a race-level holeshot announcement while Pilot 1 is still speaking,
      // then toggle raceLapCallouts OFF mid-heat -> queued pilot lap is purged, race announcement stays!
      store.ingestLap(makeLap(4, 2, 1, 13.1), []);
      store.ingestRace(race, null, { kind: "holeshot", slotIndex: 1, callsign: "VANOVER" });
      ann.update({ raceLapCallouts: false });

      rig.finishCurrentSpeech();
      await new Promise((r) => window.setTimeout(r, 110));
      expect(rig.spokenTexts).toEqual(["Vanover, 12.95", "Holeshot Vanover"]);
    } finally {
      ann.stop();
    }
  });

  it("defaults qualifierLapCallouts ON for qualifying & open_qualifier heats and toggles independently from raceLapCallouts", () => {
    const rig = installFakeSpeechAndAudio();
    const qualHeat = makeHeat("OQ-H1", {
      state: "running",
      stageFormat: "open_qualifier",
      seats: [makeSeat(0, 1, { status: "racing" })],
    });
    const race = makeRaceState({
      mode: "race",
      lifecycle: "active",
      activeHeatId: "OQ-H1",
      heats: [qualHeat],
    });
    const store = makeStore({
      pilots: [makePilot(1, { callsign: "VANOVER" })],
      raceState: race,
    });
    const ann = new Announcer(store);

    try {
      expect(ann.settings.qualifierLapCallouts).toBe(true);
      expect(ann.settings.raceLapCallouts).toBe(false);
      expect(ann.isLapCalloutsActiveForStage("open_qualifier")).toBe(true);
      expect(ann.isLapCalloutsActiveForStage("double_elimination")).toBe(false);

      // Qualifier lap speaks by default!
      store.ingestLap(makeLap(1, 1, 1, 12.44), []);
      expect(rig.spokenTexts).toEqual(["Vanover, 12.44"]);

      // Toggle off for qualifier via toggleLapCalloutsForStage -> mutes qualifier lap callouts
      ann.toggleLapCalloutsForStage("open_qualifier");
      expect(ann.isLapCalloutsActiveForStage("open_qualifier")).toBe(false);
      rig.finishCurrentSpeech();
      store.ingestLap(makeLap(2, 1, 2, 12.18), []);
      expect(rig.spokenTexts).toEqual(["Vanover, 12.44"]);
    } finally {
      ann.stop();
    }
  });

  it("always announces laps in practice mode even when both qualifierLapCallouts and raceLapCallouts are muted", () => {
    const rig = installFakeSpeechAndAudio();
    const runningHeat = makeHeat("W1-H1", {
      state: "running",
      stageFormat: "double_elimination",
      seats: [makeSeat(0, 1, { status: "racing" })],
    });
    const race = makeRaceState({
      mode: "race",
      lifecycle: "paused",
      activeHeatId: "W1-H1",
      heats: [runningHeat],
    });
    const store = makeStore({
      operatingMode: "practice",
      pilots: [makePilot(1, { callsign: "VANOVER" })],
      raceState: race,
    });
    const ann = new Announcer(store);

    try {
      ann.update({ enabled: true, qualifierLapCallouts: false, raceLapCallouts: false });
      expect(ann.settings.qualifierLapCallouts).toBe(false);
      expect(ann.settings.raceLapCallouts).toBe(false);

      // In practice mode, lap announcements are ALWAYS on when master announcer is enabled
      store.ingestLap(makeLap(1, 1, 1, 11.88), []);
      expect(rig.spokenTexts).toEqual(["Vanover, 11.88"]);
    } finally {
      ann.stop();
    }
  });

  it("suppresses spoken lap times when toggled off during a live Control race even when raceState.mode is 'practice' (coexistence regression test)", () => {
    const rig = installFakeSpeechAndAudio();
    const qualHeat = makeHeat("Q1-1", {
      state: "running",
      stageFormat: "qualifying",
      seats: [makeSeat(0, 1, { status: "racing" })],
    });
    const raceHeat = makeHeat("W1-1", {
      state: "waiting",
      stageFormat: "single_elimination",
      seats: [makeSeat(0, 1, { status: "racing" })],
    });
    // Real Go engine keeps raceState.mode = "practice" while races run alongside stopped practice sessions
    const race = makeRaceState({
      mode: "practice",
      lifecycle: "active",
      activeHeatId: "Q1-1",
      heats: [qualHeat, raceHeat],
    });
    const store = makeStore({
      operatingMode: "practice",
      pilots: [makePilot(1, { callsign: "VANOVER" })],
      practiceState: { initialized: true, activeSessionId: "", selectedSessionId: "", sessions: [] },
      raceState: race,
    });
    const ann = new Announcer(store);

    try {
      // Turn off qualifier lap callouts -> MUST NOT announce lap time on Q1-1!
      ann.update({ enabled: true, qualifierLapCallouts: false, raceLapCallouts: false });
      rig.spokenTexts.length = 0;

      store.ingestLap(makeLap(1, 1, 1, 11.42), []);
      expect(rig.spokenTexts).toEqual([]);

      // Switch to Race heat W1-1 with raceLapCallouts=false -> MUST NOT announce lap time!
      const raceRunning = makeRaceState({
        mode: "practice",
        lifecycle: "active",
        activeHeatId: "W1-1",
        heats: [
          { ...qualHeat, state: "confirmed" },
          { ...raceHeat, state: "running" },
        ],
      });
      store.ingestRace(raceRunning, null, null);
      store.ingestLap(makeLap(2, 1, 1, 10.95), []);
      expect(rig.spokenTexts).toEqual([]);

      // Toggle raceLapCallouts ON -> now speaks lap time!
      ann.update({ raceLapCallouts: true });
      store.ingestLap(makeLap(3, 1, 2, 10.77), []);
      expect(rig.spokenTexts).toEqual(["Vanover, 10.77"]);
    } finally {
      ann.stop();
    }
  });

  it("plays the celebratory dual-chord winner horn AND speaks '<Winner> finishes 1st' after the horn completes (regression test)", async () => {
    const rig = installFakeSpeechAndAudio();
    const finalsHeat = makeHeat("GF-1", {
      state: "running",
      startMode: "heads_up",
      stageFormat: "double_elimination",
      bracketLane: "finals",
      seats: [makeSeat(0, 1, { callsign: "VANOVER", status: "finished", position: 1 })],
    });
    const race = makeRaceState({
      mode: "race",
      lifecycle: "active",
      activeHeatId: "GF-1",
      heats: [finalsHeat],
    });
    const store = makeStore({
      pilots: [makePilot(1, { callsign: "VANOVER" }), makePilot(2, { callsign: "BMSWEB", phoneticName: "Thomas" })],
      raceState: race,
    });
    const ann = new Announcer(store);

    try {
      // Dispatch competitive 1st-place finish announcement
      store.ingestRace(race, null, {
        kind: "pilot_finished",
        heatId: "GF-1",
        slotIndex: 1,
        callsign: "VANOVER",
        position: 1,
        competitive: true,
      });

      // Dual-hit stadium chord oscillators (523.25, 659.25, 783.99, 587.33, 739.99, 880 Hz) MUST fire immediately
      expect(rig.oscillatorsStarted).toContain(523.25);
      expect(rig.oscillatorsStarted).toContain(880);

      // Wait for the ~660ms horn hold timer to fire and pump the priority-front winner callout!
      await new Promise((r) => window.setTimeout(r, 720));
      expect(rig.spokenTexts).toContain("Vanover finishes 1st");

      // Finish 1st-place speech and wait past 80ms breath hold, then verify 2nd-place competitive & emergency-stop preemptions
      rig.finishCurrentSpeech();
      await new Promise((r) => window.setTimeout(r, 110));

      store.ingestRace(race, null, {
        kind: "pilot_finished",
        heatId: "GF-1",
        slotIndex: 2,
        callsign: "BMSWEB",
        position: 2,
        competitive: true,
      });
      expect(rig.spokenTexts[rig.spokenTexts.length - 1]).toBe("Thomas finishes 2nd");

      // Emergency stop immediately cancels current speech and announces emergency stop after cancel hold
      store.ingestRace(race, null, { kind: "emergency_stop" });
      expect(rig.cancelCalls).toBeGreaterThanOrEqual(1);
      await new Promise((r) => window.setTimeout(r, 180));
      expect(rig.spokenTexts[rig.spokenTexts.length - 1]).toBe(
        "Emergency stop! Land immediately!"
      );
    } finally {
      ann.stop();
    }
  });

  it("announces pilot_last_lap cleanly (coalescing with queued lap callouts when ON, and never falling through to practice when another heat is running)", async () => {
    const rig = installFakeSpeechAndAudio();
    const h1 = makeHeat("Q1-1", {
      state: "finished",
      stageFormat: "single_elimination",
      targetLaps: 3,
      seats: [makeSeat(0, 1, { callsign: "VANOVER", status: "finished" })],
    });
    const h2 = makeHeat("Q1-2", {
      state: "running",
      stageFormat: "single_elimination",
      targetLaps: 3,
      seats: [
        makeSeat(0, 2, { callsign: "MINCHAN", status: "racing" }),
        makeSeat(1, 3, { callsign: "EVAN", status: "racing" }),
      ],
    });
    // Even if activeHeatId momentarily points to finished Q1-1, getLiveRunningRaceHeat() must find running Q1-2!
    const race = makeRaceState({
      mode: "race",
      lifecycle: "active",
      activeHeatId: "Q1-1",
      heats: [h1, h2],
    });
    const store = makeStore({
      pilots: [
        makePilot(1, { callsign: "VANOVER" }),
        makePilot(2, { callsign: "MINCHAN" }),
        makePilot(3, { callsign: "EVAN" }),
      ],
      raceState: race,
    });
    const ann = new Announcer(store);

    try {
      // Non-seated pilot 1 lap must NOT fall through to practice speech while Q1-2 is running!
      store.ingestLap(makeLap(1, 1, 1, 11.5), []);
      expect(rig.spokenTexts).toEqual([]);

      // With raceLapCallouts OFF, pilot_last_lap speaks "<Pilot>, last lap"
      store.ingestRace(race, null, {
        kind: "pilot_last_lap",
        heatId: "Q1-2",
        slotIndex: 2,
        callsign: "MINCHAN",
      });
      expect(rig.spokenTexts).toEqual(["Minchan, last lap"]);

      // While Minchan is still speaking, turn raceLapCallouts ON and emit Evan's lap + pilot_last_lap -> coalesces into "Evan, 11.82, last lap"!
      ann.update({ raceLapCallouts: true });
      store.ingestLap(makeLap(2, 3, 2, 11.82), []);
      store.ingestRace(race, null, {
        kind: "pilot_last_lap",
        heatId: "Q1-2",
        slotIndex: 3,
        callsign: "EVAN",
      });
      rig.finishCurrentSpeech();
      await new Promise((r) => window.setTimeout(r, 110));
      expect(rig.spokenTexts).toEqual(["Minchan, last lap", "Evan, 11.82, last lap"]);
    } finally {
      ann.stop();
    }
  });

  it("does not re-sound the airhorn on heat_finished when hornAlreadySounded is true and says 'Heat complete'", async () => {
    const rig = installFakeSpeechAndAudio();
    const h1 = makeHeat("Q1-1", {
      state: "running",
      stageFormat: "qualifying",
      targetLaps: 0,
      seats: [makeSeat(0, 1, { callsign: "FAERRY", status: "racing" })],
    });
    const race = makeRaceState({
      mode: "race",
      lifecycle: "active",
      activeHeatId: "Q1-1",
      heats: [h1],
    });
    const store = makeStore({
      pilots: [makePilot(1, { callsign: "FAERRY" })],
      raceState: race,
    });
    const ann = new Announcer(store);
    let airhornCalls = 0;
    const origPlay = ann.playHeatEndAirhorn.bind(ann);
    ann.playHeatEndAirhorn = () => {
      airhornCalls++;
      origPlay();
    };

    try {
      store.ingestRace(race, null, {
        kind: "overtime",
        heatId: "Q1-1",
        timedOut: true,
      });
      expect(airhornCalls).toBe(1);

      store.ingestRace(race, null, {
        kind: "heat_finished",
        heatId: "Q1-1",
        hornAlreadySounded: true,
      });
      expect(airhornCalls).toBe(1);
      expect(rig.spokenTexts).toContain("Heat complete");
    } finally {
      ann.stop();
    }
  });

  it("announces 'Timing system connected' and 'Timing system disconnected' when announcer is enabled", async () => {
    const rig = installFakeSpeechAndAudio();
    const main = usbPool.mainConsole;
    main.applyBackendSlotSnapshot({
      slotIndex: 0,
      connected: false,
      probing: false,
      reconnecting: false,
      reconnectAttempt: 0,
      maxReconnectAttempts: 5,
      reconnectFailed: false,
      isOtherDevice: false,
    });

    const store = makeStore({ timingHardwareMode: "slaprf" });
    const ann = new Announcer(store);
    try {
      const hubStatus = {
        fw: "0.1.7",
        role: 1,
        fp: "AA11BB22",
        label: "H1",
        emergencyMode: false,
      } as unknown as TimerStatus;

      main.applyBackendSlotSnapshot({
        slotIndex: 0,
        portName: "COM10",
        connected: true,
        probing: false,
        reconnecting: false,
        reconnectAttempt: 0,
        maxReconnectAttempts: 5,
        reconnectFailed: false,
        isOtherDevice: false,
        lastStatus: hubStatus,
      });

      await new Promise((r) => window.setTimeout(r, 120));
      expect(rig.spokenTexts).toEqual(["Timing system connected"]);
      rig.finishCurrentSpeech();
      await new Promise((r) => window.setTimeout(r, 100));

      main.applyBackendSlotSnapshot({
        slotIndex: 0,
        connected: false,
        probing: false,
        reconnecting: false,
        reconnectAttempt: 0,
        maxReconnectAttempts: 5,
        reconnectFailed: false,
        isOtherDevice: false,
      });

      await new Promise((r) => window.setTimeout(r, 120));
      expect(rig.spokenTexts).toEqual(["Timing system connected", "Timing system disconnected"]);
    } finally {
      main.applyBackendSlotSnapshot({
        slotIndex: 0,
        connected: false,
        probing: false,
        reconnecting: false,
        reconnectAttempt: 0,
        maxReconnectAttempts: 5,
        reconnectFailed: false,
        isOtherDevice: false,
      });
      ann.stop();
    }
  });

  it("tracks timing connection state silently while muted and announces subsequent transitions once enabled", async () => {
    const rig = installFakeSpeechAndAudio();
    window.localStorage.setItem(
      "gate-timer.announcer",
      JSON.stringify({
        enabled: false,
        raceLapCallouts: false,
        keepScreenAwake: false,
        voiceURI: "Google US English",
        rate: 1.0,
        volume: 0.8,
      })
    );

    const store = makeStore({
      timingHardwareMode: "laprf",
      simulatorRunning: true,
      simState: {
        running: true,
        speedMultiplier: 1,
        pilots: [],
        timers: [],
        laprfUnits: [
          {
            timerId: 2,
            label: "LapRF-1",
            host: "192.168.1.50",
            port: 5403,
            poweredOn: true,
            connected: false,
            gateArmed: true,
            voltageMv: 12100,
            rtcDeltaMs: 0,
            slotRssi: [0, 0, 0, 0, 0, 0, 0, 0],
            slotFreqsMhz: [],
            slotThresholds: [],
          },
        ],
      } as never,
    });
    const ann = new Announcer(store);
    try {
      // Connect while announcer is OFF -> no speech, but internal state tracks connected=true
      store.applyStatus({
        gates: store.nodes,
        timers: [],
        timingHardwareMode: "laprf",
        simulatorRunning: true,
        raceArmed: true,
        laprfEmulatorStatus: store.laprfEmulator,
        simState: {
          running: true,
          speedMultiplier: 1,
          pilots: [],
          timers: [],
          laprfUnits: [
            {
              timerId: 2,
              label: "LapRF-1",
              host: "192.168.1.50",
              port: 5403,
              poweredOn: true,
              connected: true,
              gateArmed: true,
              voltageMv: 12100,
              rtcDeltaMs: 0,
              slotRssi: [0, 0, 0, 0, 0, 0, 0, 0],
              slotFreqsMhz: [],
              slotThresholds: [],
            },
          ],
        } as never,
      });
      await new Promise((r) => window.setTimeout(r, 120));
      expect(rig.spokenTexts).toEqual([]);

      // Turn announcer ON -> says "Announcer on"
      ann.update({ enabled: true });
      expect(rig.spokenTexts).toEqual(["Announcer on"]);
      rig.finishCurrentSpeech();
      await new Promise((r) => window.setTimeout(r, 130));

      // Disconnect while announcer is ON -> says "Timing system disconnected"
      store.applyStatus({
        gates: store.nodes,
        timers: [],
        timingHardwareMode: "laprf",
        simulatorRunning: true,
        raceArmed: true,
        laprfEmulatorStatus: store.laprfEmulator,
        simState: {
          running: true,
          speedMultiplier: 1,
          pilots: [],
          timers: [],
          laprfUnits: [],
        } as never,
      });
      await new Promise((r) => window.setTimeout(r, 120));
      expect(rig.spokenTexts).toEqual(["Announcer on", "Timing system disconnected"]);
    } finally {
      ann.stop();
    }
  });

  it("routes speech, keep-screen-on, and file exports through SlapRFAndroid bridge when inside native Android WebView", () => {
    window.localStorage.removeItem("gate-timer.announcer");
    installFakeSpeechAndAudio();
    const spokenAndroid: string[] = [];
    let speaking = false;
    let keepScreen = false;
    let savedFile: { name: string; mime: string; b64: string } | null = null;
    const win = window as unknown as { SlapRFAndroid?: unknown };
    win.SlapRFAndroid = {
      isAndroidApp: () => true,
      speak: (text: string) => {
        spokenAndroid.push(text);
        speaking = true;
      },
      stopSpeech: () => {
        speaking = false;
      },
      isSpeaking: () => speaking,
      setKeepScreenOn: (on: boolean) => {
        keepScreen = on;
      },
      setThemeMode: () => undefined,
      getLanStatusJson: () => JSON.stringify({ enabled: false, port: 0, urls: [] }),
      setLanEnabled: () => JSON.stringify({ enabled: true, port: 8090, urls: ["http://192.168.1.20:8090"] }),
      saveBase64File: (name: string, mime: string, b64: string) => {
        savedFile = { name, mime, b64 };
      },
    };

    const store = makeStore({
      operatingMode: "practice",
      pilots: [makePilot(1, { callsign: "FAERRY" })],
    });
    const ann = new Announcer(store);
    try {
      expect(keepScreen).toBe(true);
      ann.update({ keepScreenAwake: false });
      expect(keepScreen).toBe(false);
      expect(ann.activeVoiceURI()).toBe(ANDROID_SYSTEM_VOICE_URI);
      expect(ann.voices().some((v) => v.voiceURI === ANDROID_SYSTEM_VOICE_URI)).toBe(true);

      ann.update({ enabled: true });
      expect(spokenAndroid).toEqual(["Announcer on"]);

      downloadTextFile("backup.json", "application/json", '{"hello":"android"}');
      expect(savedFile).not.toBeNull();
      expect(savedFile!.name).toBe("backup.json");
      expect(atob(savedFile!.b64)).toBe('{"hello":"android"}');

      downloadBinaryFile("slaprf-H1.bin", "application/octet-stream", new Uint8Array([0xe9, 0x05, 0x02, 0x20]));
      expect(savedFile!.name).toBe("slaprf-H1.bin");
      expect(savedFile!.mime).toBe("application/octet-stream");
      expect(atob(savedFile!.b64).charCodeAt(0)).toBe(0xe9);

      // Sidebar keeps #/flasher visible inside the Android app so users can flash timers over USB-C OTG
      const navRoot = mountHtml(`<aside></aside>`);
      const router = new Router();
      const sb = new Sidebar(navRoot.querySelector("aside")!, store, router);
      try {
        const flasherItems = navRoot.querySelectorAll<HTMLElement>('[data-route="flasher"]');
        expect(flasherItems.length > 0).toBe(true);
        expect(flasherItems[0].style.display).not.toBe("none");
      } finally {
        sb.destroy();
        router.clearListeners();
      }
    } finally {
      ann.stop();
      delete win.SlapRFAndroid;
    }
  });

  it("bridges iOS WKWebView messageHandlers.slaprf and __slaprf_sync__ prompt calls", () => {
    window.localStorage.removeItem("gate-timer.announcer");
    installFakeSpeechAndAudio();
    const posted: Array<Record<string, unknown>> = [];
    const prefsMap = new Map<string, string>();
    let lanEnabled = false;
    let speaking = false;
    const origPrompt = window.prompt;
    const win = window as unknown as {
      webkit?: { messageHandlers?: { slaprf?: { postMessage(msg: unknown): void } } };
    };

    window.prompt = ((message?: string): string | null => {
      if (typeof message === "string" && message.startsWith("__slaprf_sync__:")) {
        const req = JSON.parse(message.slice("__slaprf_sync__:".length)) as Record<string, unknown>;
        switch (req.op) {
          case "getLanStatusJson":
            return JSON.stringify({
              enabled: lanEnabled,
              port: lanEnabled ? 8090 : 0,
              urls: lanEnabled ? ["http://192.168.1.44:8090"] : [],
            });
          case "setLanEnabled":
            lanEnabled = Boolean(req.enabled);
            return JSON.stringify({
              enabled: lanEnabled,
              port: lanEnabled ? 8090 : 0,
              urls: lanEnabled ? ["http://192.168.1.44:8090"] : [],
            });
          case "getStringPref":
            return prefsMap.get(String(req.key ?? "")) ?? "";
          case "isSpeaking":
            return speaking ? "1" : "0";
        }
      }
      return "";
    }) as typeof window.prompt;

    win.webkit = {
      messageHandlers: {
        slaprf: {
          postMessage(msg: unknown) {
            const m = msg as Record<string, unknown>;
            posted.push(m);
            if (m.op === "speak") speaking = true;
            if (m.op === "stopSpeech") speaking = false;
            if (m.op === "setStringPref") prefsMap.set(String(m.key ?? ""), String(m.value ?? ""));
          },
        },
      },
    };

    const store = makeStore({
      operatingMode: "practice",
      pilots: [makePilot(1, { callsign: "MAVERICK" })],
    });
    const ann = new Announcer(store);
    try {
      expect(ann.voices().some((v) => v.name === "iOS System Voice")).toBe(true);
      ann.update({ enabled: true });
      expect(posted.some((m) => m.op === "speak" && m.text === "Announcer on")).toBe(true);

      downloadTextFile("race.csv", "text/csv", "pilot,lap\nMAVERICK,12.34\n");
      const saveMsg = posted.find((m) => m.op === "saveBase64File");
      expect(saveMsg).toBeDefined();
      expect(saveMsg!.filename).toBe("race.csv");
      expect(atob(String(saveMsg!.base64Data))).toBe("pilot,lap\nMAVERICK,12.34\n");
    } finally {
      ann.stop();
      window.prompt = origPrompt;
      delete win.webkit;
    }
  });

  it("recovers from browser autoplay not-allowed errors on first click or single Announcer button press", () => {
    const rig = installFakeSpeechAndAudio();
    rig.rejectWithNotAllowed = true;

    const store = makeStore({
      operatingMode: "practice",
      pilots: [makePilot(1, { callsign: "FAERRY" })],
    });
    const ann = new Announcer(store);
    try {
      // Simulate a lap crossing while browser autoplay blocks speechSynthesis.speak with not-allowed
      store.ingestLap(makeLap(1, 1, 1, 12.45), []);
      expect(rig.spokenTexts).toEqual([]);

      // First user click anywhere on the page unlocks audio and replays the blocked lap callout
      rig.rejectWithNotAllowed = false;
      window.dispatchEvent(new MouseEvent("click", { bubbles: true }));
      expect(rig.spokenTexts).toEqual(["Faerry, 12.45"]);
    } finally {
      ann.stop();
    }

    const ann3 = new Announcer(store);
    try {
      // If a callout is blocked by autoplay and the user clicks the Announcer toggle button,
      // a single click wakes it ("Announcer on") instead of turning it off
      rig.spokenTexts.length = 0;
      rig.rejectWithNotAllowed = true;
      store.ingestLap(makeLap(2, 1, 2, 12.11), []);
      expect(rig.spokenTexts).toEqual([]);

      rig.rejectWithNotAllowed = false;
      ann3.toggleEnabledFromGesture();
      expect(ann3.settings.enabled).toBe(true);
      expect(rig.spokenTexts).toEqual(["Announcer on"]);
    } finally {
      ann3.stop();
    }
  });

  it("supports Off, Enter, Peak, and Exit crossing beep modes across all timers without double-beeping", () => {
    const rig = installFakeSpeechAndAudio();
    const store = makeStore({
      pilots: [
        makePilot(1, {
          callsign: "FAERRY",
          enabled: true,
          channel: 1,
          enterThreshold: -58,
          exitThreshold: -68,
        }),
      ],
      gates: [
        makeGate(1, {
          role: "START_FINISH",
          trackOrder: 1,
          assignedTimerId: 1,
          ruleOverrides: { beepMode: "off", beepOnCross: false },
        }),
        makeGate(2, { role: "SECTOR_GATE", trackOrder: 2, assignedTimerId: 2 }),
      ],
      rules: {
        minLapSec: 5,
        maxLapSec: 120,
        minCrossingSec: 0.12,
        beepOnCross: true,
        beepMode: "peak",
      },
    });
    const ann = new Announcer(store);
    try {
      const startIdx = rig.oscillatorsStarted.length;
      const nonKeepAwake = () => rig.oscillatorsStarted.slice(startIdx).filter((hz) => hz !== 440);

      // 1. Gate 1 overridden to "off" stays silent across a full pass
      store.ingestTelemetry({ timerId: 1, seqNum: 1, timestampUs: 1_000_000, rssi: [-85] });
      store.ingestTelemetry({ timerId: 1, seqNum: 2, timestampUs: 1_050_000, rssi: [-38] });
      store.ingestTelemetry({ timerId: 1, seqNum: 3, timestampUs: 1_200_000, rssi: [-72] });
      expect(nonKeepAwake()).toEqual([]);

      // 2. "peak" mode on Gate 2: silent on enter & climb, fires right as the signal crests (-32 dBm -> -34.6 dBm) BEFORE reaching exit (-68 dBm)!
      store.ingestTelemetry({ timerId: 2, seqNum: 1, timestampUs: 2_000_000, rssi: [-85] });
      store.ingestTelemetry({ timerId: 2, seqNum: 2, timestampUs: 2_040_000, rssi: [-54] }); // enter: silent
      store.ingestTelemetry({ timerId: 2, seqNum: 3, timestampUs: 2_080_000, rssi: [-41] }); // climbing: silent
      store.ingestTelemetry({ timerId: 2, seqNum: 4, timestampUs: 2_120_000, rssi: [-32] }); // apex over gate: silent
      store.ingestTelemetry({ timerId: 2, seqNum: 5, timestampUs: 2_140_000, rssi: [-33.1] }); // 1st falling sample: silent
      expect(nonKeepAwake()).toEqual([]);

      // 2nd falling sample (-34.6 dBm, 2.6 dB drop from -32 dBm peak, still 33.4 dB above -68 dBm exit!): fires peak beep immediately!
      store.ingestTelemetry({ timerId: 2, seqNum: 6, timestampUs: 2_160_000, rssi: [-34.6] });
      expect(nonKeepAwake()).toEqual([1479.98]);

      // Continuing to fly away and dropping below exit (-68 dBm) does NOT fire a second beep
      store.ingestTelemetry({ timerId: 2, seqNum: 7, timestampUs: 2_250_000, rssi: [-50] });
      store.ingestTelemetry({ timerId: 2, seqNum: 8, timestampUs: 2_380_000, rssi: [-71] });
      store.ingestCrossing(makeCrossing(2, 1, 2, 2_120_000, { isStartFinish: false }));
      expect(nonKeepAwake()).toEqual([1479.98]);

      // 3. "enter" mode: fires immediately on entry (-52 >= -58), silent at peak and exit
      store.hydrate({
        ...storeSnapshotMinimal(store),
        gates: [
          makeGate(1, { role: "START_FINISH", trackOrder: 1, assignedTimerId: 1 }),
          makeGate(2, { role: "SECTOR_GATE", trackOrder: 2, assignedTimerId: 2 }),
        ],
        rules: {
          minLapSec: 5,
          maxLapSec: 120,
          minCrossingSec: 0.12,
          beepOnCross: true,
          beepMode: "enter",
        },
      });
      store.ingestTelemetry({ timerId: 1, seqNum: 10, timestampUs: 4_000_000, rssi: [-52] });
      expect(nonKeepAwake().length).toBe(2);
      store.ingestTelemetry({ timerId: 1, seqNum: 11, timestampUs: 4_080_000, rssi: [-35] });
      store.ingestTelemetry({ timerId: 1, seqNum: 12, timestampUs: 4_200_000, rssi: [-72] });
      expect(nonKeepAwake().length).toBe(2);

      // 4. "exit" mode: silent on entry and peak, fires immediately on exit (-70 <= -68)
      store.hydrate({
        ...storeSnapshotMinimal(store),
        rules: {
          minLapSec: 5,
          maxLapSec: 120,
          minCrossingSec: 0.12,
          beepOnCross: true,
          beepMode: "exit",
        },
      });
      store.ingestTelemetry({ timerId: 2, seqNum: 20, timestampUs: 5_000_000, rssi: [-52] });
      store.ingestTelemetry({ timerId: 2, seqNum: 21, timestampUs: 5_080_000, rssi: [-35] });
      store.ingestTelemetry({ timerId: 2, seqNum: 22, timestampUs: 5_120_000, rssi: [-38] });
      expect(nonKeepAwake().length).toBe(2);

      store.ingestTelemetry({ timerId: 2, seqNum: 23, timestampUs: 5_240_000, rssi: [-70] });
      expect(nonKeepAwake().length).toBe(3);

      // 5. "peak" mode ignores shallow approach jitter lacking area-under-the-curve, then fires on the real pass peak!
      store.hydrate({
        ...storeSnapshotMinimal(store),
        rules: {
          minLapSec: 5,
          maxLapSec: 120,
          minCrossingSec: 0.12,
          beepOnCross: true,
          beepMode: "peak",
        },
      });
      // Approach ripple on Gate 2 (enter = -58, exit = -68): crosses to -54.8 dBm (+3.2 dB) for 100 ms (~0.18 dB*s),
      // then dips into the hysteresis band (-62 dBm) and even drops out (-70 dBm) — must NOT beep!
      store.ingestTelemetry({ timerId: 2, seqNum: 30, timestampUs: 7_000_000, rssi: [-74] });
      store.ingestTelemetry({ timerId: 2, seqNum: 31, timestampUs: 7_040_000, rssi: [-56.2] });
      store.ingestTelemetry({ timerId: 2, seqNum: 32, timestampUs: 7_080_000, rssi: [-54.8] });
      store.ingestTelemetry({ timerId: 2, seqNum: 33, timestampUs: 7_110_000, rssi: [-56.4] });
      store.ingestTelemetry({ timerId: 2, seqNum: 34, timestampUs: 7_140_000, rssi: [-62.0] });
      store.ingestTelemetry({ timerId: 2, seqNum: 35, timestampUs: 7_220_000, rssi: [-70.0] });
      expect(nonKeepAwake().length).toBe(3);

      // 2.0 s later, the real strong gate pass (-36 dBm) arrives and fires once right as the crest turns over!
      store.ingestTelemetry({ timerId: 2, seqNum: 36, timestampUs: 9_100_000, rssi: [-53] });
      store.ingestTelemetry({ timerId: 2, seqNum: 37, timestampUs: 9_150_000, rssi: [-42] });
      store.ingestTelemetry({ timerId: 2, seqNum: 38, timestampUs: 9_200_000, rssi: [-36] });
      store.ingestTelemetry({ timerId: 2, seqNum: 39, timestampUs: 9_225_000, rssi: [-37.2] });
      store.ingestTelemetry({ timerId: 2, seqNum: 40, timestampUs: 9_250_000, rssi: [-39.0] });
      expect(nonKeepAwake().length).toBe(4);

      // 6. AI detector mode: bypasses Classic enter/exit telemetry threshold gate so a -56 dBm 25mW pass
      //    on T2 (inside [-58..-68 dBm]) ALWAYS plays the crossing beep when AI confirms the crossing!
      store.ingestMLStatus({
        ...store.mlStatus,
        config: {
          ...store.mlStatus.config,
          detectorMode: "ai",
          activeModelId: "ai-base-v0",
          liveTuneEnabled: false,
        },
      });
      store.ingestTelemetry({ timerId: 2, seqNum: 50, timestampUs: 12_000_000, rssi: [-56.0] });
      store.ingestTelemetry({ timerId: 2, seqNum: 51, timestampUs: 12_280_000, rssi: [-62.0] });
      expect(nonKeepAwake().length).toBe(4); // Silent until AI crossing event arrives
      store.ingestCrossing(makeCrossing(99, 2, 1, 12_000_000, { isStartFinish: false }));
      expect(nonKeepAwake().length).toBe(5); // Plays immediately even while RSSI is -62 dBm!
    } finally {
      ann.stop();
    }
  });

  it("suppresses repeat crossing beeps and duplicate start-gate pilot name callouts inside minLapSec", () => {
    const rig = installFakeSpeechAndAudio();
    const store = makeStore({
      pilots: [
        makePilot(1, {
          callsign: "OneEye",
          enabled: true,
          channel: 7,
          enterThreshold: -58,
          exitThreshold: -68,
        }),
      ],
      gates: [
        makeGate(1, { role: "START_FINISH", trackOrder: 1, assignedTimerId: 1 }),
        makeGate(2, { role: "SECTOR_GATE", trackOrder: 2, assignedTimerId: 2 }),
      ],
      rules: {
        minLapSec: 12,
        maxLapSec: 120,
        minCrossingSec: 0.12,
        beepOnCross: true,
        beepMode: "peak",
      },
    });
    const ann = new Announcer(store);
    ann.update({ enabled: true, voiceURI: "system", voiceExplicit: true });
    rig.spokenTexts.length = 0;
    try {
      const startIdx = rig.oscillatorsStarted.length;
      const nonKeepAwake = () => rig.oscillatorsStarted.slice(startIdx).filter((hz) => hz !== 440);

      // 1. First peak on H1 at t = 10.0s (arming/takeoff pass): beeps ONCE and speaks "OneEye" ONCE
      store.ingestTelemetry({ timerId: 1, seqNum: 1, timestampUs: 10_000_000, rssi: [-82] });
      store.ingestTelemetry({ timerId: 1, seqNum: 2, timestampUs: 10_050_000, rssi: [-50] });
      store.ingestTelemetry({ timerId: 1, seqNum: 3, timestampUs: 10_120_000, rssi: [-42] });
      store.ingestTelemetry({ timerId: 1, seqNum: 4, timestampUs: 10_145_000, rssi: [-43.5] });
      store.ingestTelemetry({ timerId: 1, seqNum: 5, timestampUs: 10_170_000, rssi: [-46.0] });
      store.ingestTelemetry({ timerId: 1, seqNum: 6, timestampUs: 10_300_000, rssi: [-74] });
      store.ingestCrossing(
        makeCrossing(714, 1, 1, 10_120_000, { isStartFinish: true, startedLap: true })
      );
      expect(nonKeepAwake().length).toBe(1);
      expect(rig.spokenTexts).toEqual(["OneEye"]);

      // 2. Second stronger peak 1.2s later (t = 11.3s < minLapSec 12s) supersedes the start pass:
      //    MUST NOT beep again and MUST NOT repeat "OneEye"!
      store.ingestTelemetry({ timerId: 1, seqNum: 7, timestampUs: 11_200_000, rssi: [-48] });
      store.ingestTelemetry({ timerId: 1, seqNum: 8, timestampUs: 11_320_000, rssi: [-36] });
      store.ingestTelemetry({ timerId: 1, seqNum: 9, timestampUs: 11_345_000, rssi: [-37.5] });
      store.ingestTelemetry({ timerId: 1, seqNum: 10, timestampUs: 11_370_000, rssi: [-40.0] });
      store.ingestTelemetry({ timerId: 1, seqNum: 11, timestampUs: 11_520_000, rssi: [-74] });
      store.ingestCrossing(
        makeCrossing(715, 1, 1, 11_320_000, { isStartFinish: true, startedLap: true })
      );
      expect(nonKeepAwake().length).toBe(1);
      expect(rig.spokenTexts).toEqual(["OneEye"]);

      // 3. Another H1 bounce 2.85s later (t = 14.2s, still inside 12s minLapSec): stays silent!
      store.ingestTelemetry({ timerId: 1, seqNum: 12, timestampUs: 14_100_000, rssi: [-49] });
      store.ingestTelemetry({ timerId: 1, seqNum: 13, timestampUs: 14_200_000, rssi: [-41] });
      store.ingestTelemetry({ timerId: 1, seqNum: 14, timestampUs: 14_230_000, rssi: [-42.6] });
      store.ingestTelemetry({ timerId: 1, seqNum: 15, timestampUs: 14_260_000, rssi: [-45.0] });
      store.ingestTelemetry({ timerId: 1, seqNum: 16, timestampUs: 14_400_000, rssi: [-74] });
      expect(nonKeepAwake().length).toBe(1);

      // 4. Sector gate T1 (timerId=2) crossed 4.5s into the lap (t = 15.8s): STILL beeps cleanly!
      store.ingestTelemetry({ timerId: 2, seqNum: 20, timestampUs: 15_700_000, rssi: [-50] });
      store.ingestTelemetry({ timerId: 2, seqNum: 21, timestampUs: 15_800_000, rssi: [-40] });
      store.ingestTelemetry({ timerId: 2, seqNum: 22, timestampUs: 15_830_000, rssi: [-41.5] });
      store.ingestTelemetry({ timerId: 2, seqNum: 23, timestampUs: 15_860_000, rssi: [-44.0] });
      store.ingestTelemetry({ timerId: 2, seqNum: 24, timestampUs: 16_000_000, rssi: [-74] });
      expect(nonKeepAwake().length).toBe(2);

      // 5. Completing the lap at H1 after minLapSec has elapsed (t = 24.5s >= 10.12s + 12s): beeps cleanly!
      store.ingestTelemetry({ timerId: 1, seqNum: 30, timestampUs: 24_400_000, rssi: [-48] });
      store.ingestTelemetry({ timerId: 1, seqNum: 31, timestampUs: 24_500_000, rssi: [-38] });
      store.ingestTelemetry({ timerId: 1, seqNum: 32, timestampUs: 24_530_000, rssi: [-39.6] });
      store.ingestTelemetry({ timerId: 1, seqNum: 33, timestampUs: 24_560_000, rssi: [-42.0] });
      store.ingestTelemetry({ timerId: 1, seqNum: 34, timestampUs: 24_700_000, rssi: [-74] });
      expect(nonKeepAwake().length).toBe(3);
    } finally {
      ann.stop();
    }
  });

  it("elects a single audio leader across multiple open browser tabs so callouts and beeps never echo", async () => {
    const rig = installFakeSpeechAndAudio();
    const makeTabStore = () =>
      makeStore({
        pilots: [
          makePilot(4, {
            callsign: "OneEye",
            enabled: true,
            channel: 3,
            enterThreshold: -58,
            exitThreshold: -68,
          }),
        ],
        gates: [makeGate(1, { role: "START_FINISH", trackOrder: 1, assignedTimerId: 1 })],
        rules: {
          minLapSec: 5,
          maxLapSec: 120,
          minCrossingSec: 0.12,
          beepOnCross: true,
          beepMode: "peak",
        },
      });
    const storeTabA = makeTabStore();
    const storeTabB = makeTabStore();
    const annTabA = new Announcer(storeTabA);
    annTabA.update({ enabled: true, voiceURI: "system", voiceExplicit: true });
    const annTabB = new Announcer(storeTabB);
    // Allow BroadcastChannel claim message from Tab B to deliver to Tab A
    await new Promise((r) => window.setTimeout(r, 15));
    rig.spokenTexts.length = 0;
    try {
      expect(annTabB.isPassiveAudioLeader()).toBe(true);
      expect(annTabA.isPassiveAudioLeader()).toBe(false);

      const startIdx = rig.oscillatorsStarted.length;
      const nonKeepAwake = () => rig.oscillatorsStarted.slice(startIdx).filter((hz) => hz !== 440);

      // Both open tabs receive the exact same WebSocket telemetry + start-gate crossing for OneEye:
      // ONLY the leader tab (Tab B) beeps once and speaks "OneEye" once!
      for (const s of [storeTabA, storeTabB]) {
        s.ingestTelemetry({ timerId: 1, seqNum: 1, timestampUs: 10_000_000, rssi: [-82] });
        s.ingestTelemetry({ timerId: 1, seqNum: 2, timestampUs: 10_050_000, rssi: [-50] });
        s.ingestTelemetry({ timerId: 1, seqNum: 3, timestampUs: 10_120_000, rssi: [-42] });
        s.ingestTelemetry({ timerId: 1, seqNum: 4, timestampUs: 10_145_000, rssi: [-43.5] });
        s.ingestTelemetry({ timerId: 1, seqNum: 5, timestampUs: 10_170_000, rssi: [-46.0] });
        s.ingestTelemetry({ timerId: 1, seqNum: 6, timestampUs: 10_300_000, rssi: [-74] });
        s.ingestCrossing(
          makeCrossing(2, 1, 4, 10_120_000, { isStartFinish: true, startedLap: true })
        );
      }
      expect(nonKeepAwake().length).toBe(1);
      expect(rig.spokenTexts).toEqual(["OneEye"]);
      rig.finishCurrentSpeech();

      // Focusing/clicking Tab A transfers leadership to Tab A; completed lap delivered to both tabs speaks ONCE!
      annTabA.claimAudioLeadership(true);
      await new Promise((r) => window.setTimeout(r, 15));
      expect(annTabA.isPassiveAudioLeader()).toBe(true);
      expect(annTabB.isPassiveAudioLeader()).toBe(false);

      for (const s of [storeTabA, storeTabB]) {
        s.ingestLap(makeLap(1, 4, 1, 16.24, { callsign: "OneEye", completedAtUs: 26_360_000 }), []);
      }
      await new Promise((r) => window.setTimeout(r, 140));
      expect(rig.spokenTexts).toEqual(["OneEye", "OneEye, 16.24"]);
      rig.finishCurrentSpeech();

      // Closing Tab A releases its lease so Tab B automatically resumes audio leadership!
      annTabA.stop();
      await new Promise((r) => window.setTimeout(r, 15));
      expect(annTabB.isPassiveAudioLeader()).toBe(true);
      storeTabB.ingestCrossing(
        makeCrossing(9, 1, 4, 40_000_000, { isStartFinish: true, startedLap: true })
      );
      await new Promise((r) => window.setTimeout(r, 140));
      expect(rig.spokenTexts).toEqual(["OneEye", "OneEye, 16.24", "OneEye"]);
    } finally {
      annTabA.stop();
      annTabB.stop();
    }
  });

  it("expands compact heat and Chase the Ace short codes into natural spoken phrases", () => {
    expect(formatSpokenHeatLabel({ id: "Q1-1", shortLabel: "Q1-H1" })).toBe(
      "Qualifying Round 1, Heat 1"
    );
    expect(formatSpokenHeatLabel({ id: "Q2-3", shortLabel: "Q2-H3" })).toBe(
      "Qualifying Round 2, Heat 3"
    );
    expect(formatSpokenHeatLabel({ id: "CTA-1", shortLabel: "CTA-H1" })).toBe(
      "Chase the Ace, Heat 1"
    );
    expect(formatSpokenHeatLabel({ id: "CTA-1", shortLabel: "CTA-G1" })).toBe(
      "Chase the Ace, Heat 1"
    );
    expect(formatSpokenHeatLabel({ id: "W1-2", shortLabel: "W1-H2" })).toBe(
      "Winners Round 1, Heat 2"
    );
    expect(formatSpokenHeatLabel({ id: "L1-1", shortLabel: "L1-H1" })).toBe(
      "Redemption Round 1, Heat 1"
    );
    expect(formatSpokenHeatLabel({ id: "C1-1", shortLabel: "C-H1" })).toBe("C Main");
    expect(formatSpokenHeatLabel({ id: "GF-1", shortLabel: "GF-H1" })).toBe("Grand Final");
    expect(formatSpokenHeatLabel({ title: "Qualifying R2 · Heat 1" })).toBe(
      "Qualifying Round 2, Heat 1"
    );
  });

  it("keeps Settings voice download label and percentage geometry fixed across 0%..100%", () => {
    const store = makeStore();
    const announcer = new Announcer(store);
    const piperURI = announcer.piperVoices()[0]!.uri;

    let currentPct: number | null = 0;
    let isCached = false;
    spyOn(announcer.piper, "preloadVoice").mockImplementation(() => Promise.resolve());
    spyOn(announcer.piper, "getDownloadProgress").mockImplementation(() => currentPct);
    spyOn(announcer.piper, "isVoiceCached").mockImplementation(() => isCached);
    announcer.update({ voiceURI: piperURI });

    const root = mountHtml(`<div class="settings" style="width:760px"><div class="settings-cards"></div></div>`);
    const slot = root.querySelector<HTMLElement>(".settings-cards")!;
    const widget = new AnnouncerSettings(slot, announcer);

    try {
      const selectBefore = slot.querySelector<HTMLSelectElement>('select[name="voice"]')!;
      const barBefore = slot.querySelector<HTMLElement>(".announcer-dl-note .slaprf-indeterminate-bar")!;
      expect(barBefore).not.toBeNull();
      const testBtn0 = slot.querySelector<HTMLElement>('[data-action="test"]')!.getBoundingClientRect();
      const note0 = slot.querySelector<HTMLElement>(".announcer-dl-note")!.getBoundingClientRect();
      const track0 = slot.querySelector<HTMLElement>(".announcer-dl-note .slaprf-indeterminate-track")!.getBoundingClientRect();
      const pct0 = slot.querySelector<HTMLElement>("[data-neural-pct]")!.getBoundingClientRect();
      expect(Math.abs(track0.width - note0.width)).toBeLessThan(0.5);

      expect(slot.querySelector<HTMLButtonElement>('[data-action="test"]')!.disabled).toBe(true);
      for (const pct of [1, 8, 9, 10, 11, 42, 88, 99, 100]) {
        currentPct = pct;
        // Trigger announcer subscribers via piper status callback
        (announcer.piper as unknown as { onStatusChange: () => void }).onStatusChange();

        const pctEl = slot.querySelector<HTMLElement>("[data-neural-pct]")!;
        expect(pctEl.textContent).toBe(`${pct}%`);
        expect(slot.querySelector('select[name="voice"]')).toBe(selectBefore);
        expect(slot.querySelector(".announcer-dl-note .slaprf-indeterminate-bar")).toBe(barBefore);

        const testBtnRect = slot.querySelector<HTMLElement>('[data-action="test"]')!.getBoundingClientRect();
        const noteRect = slot.querySelector<HTMLElement>(".announcer-dl-note")!.getBoundingClientRect();
        const trackRect = slot.querySelector<HTMLElement>(".announcer-dl-note .slaprf-indeterminate-track")!.getBoundingClientRect();
        const pctRect = pctEl.getBoundingClientRect();

        expect(Math.abs(testBtnRect.left - testBtn0.left)).toBeLessThan(0.25);
        expect(Math.abs(noteRect.left - note0.left)).toBeLessThan(0.25);
        expect(Math.abs(noteRect.width - note0.width)).toBeLessThan(0.25);
        expect(Math.abs(trackRect.width - noteRect.width)).toBeLessThan(0.5);
        expect(Math.abs(pctRect.left - pct0.left)).toBeLessThan(0.25);
        expect(Math.abs(pctRect.right - pct0.right)).toBeLessThan(0.25);
      }

      currentPct = null;
      isCached = true;
      (announcer.piper as unknown as { onStatusChange: () => void }).onStatusChange();
      expect(slot.querySelector<HTMLButtonElement>('[data-action="test"]')!.disabled).toBe(false);
      expect(slot.querySelector(".announcer-dl-note .slaprf-indeterminate-track")).toBeNull();
      expect(slot.textContent).toContain("Offline neural voice cached in browser storage (OPFS)");
    } finally {
      widget.destroy();
      announcer.stop();
    }
  });

  it("uses the selected neural voice consistently across Test voice, Announcer off, and Announcer on when AudioContext.resume() resolves asynchronously", async () => {
    const rig = installFakeSpeechAndAudio();
    // Override AudioContext so state starts "suspended" and only flips to "running" asynchronously,
    // matching real Android WebView and iOS WKWebView behavior.
    class AsyncAudioContext {
      public state: AudioContextState = "suspended";
      public currentTime = 0;
      public destination = {};
      public createOscillator() {
        return {
          type: "sine",
          frequency: { value: 440, setValueAtTime: () => {} },
          connect: (n: unknown) => n,
          start: () => {},
          stop: () => {},
        };
      }
      public createGain() {
        return {
          gain: {
            value: 1,
            setValueAtTime: () => {},
            linearRampToValueAtTime: () => {},
            exponentialRampToValueAtTime: () => {},
            cancelScheduledValues: () => {},
          },
          connect: (n: unknown) => n,
        };
      }
      public decodeAudioData() {
        return Promise.resolve({} as AudioBuffer);
      }
      public async resume(): Promise<void> {
        await new Promise((r) => window.setTimeout(r, 5));
        this.state = "running";
      }
      public async suspend(): Promise<void> {
        this.state = "suspended";
      }
    }
    spyOn(window, "AudioContext").mockImplementation(() => new AsyncAudioContext() as unknown as AudioContext);

    const store = makeStore();
    const ann = new Announcer(store);
    const folaURI = ann.piperVoices()[0]!.uri;
    const piperSpoken: Array<{ text: string; uri: string }> = [];

    spyOn(ann.piper, "preloadVoice").mockImplementation(() => Promise.resolve());
    spyOn(ann.piper, "isVoiceLoaded").mockReturnValue(false);
    spyOn(ann.piper, "isVoiceCached").mockReturnValue(false);
    spyOn(ann.piper, "speak").mockImplementation(async (...args: unknown[]) => {
      piperSpoken.push({ text: String(args[0]), uri: String(args[1]) });
    });

    try {
      // 1. Switch to Fola neural voice while not yet loaded -> Test voice must use Fola (never OS voice)
      ann.update({ voiceURI: folaURI });
      ann.test("Vanover, 12.34");
      await new Promise((r) => window.setTimeout(r, 25));

      // 2. Toggle Announcer OFF -> speaks "Announcer off" in Fola, then suspends AudioContext
      ann.update({ enabled: false });
      await new Promise((r) => window.setTimeout(r, 25));

      // 3. Click Test voice while Announcer is OFF (AudioContext suspended) -> still speaks in Fola
      ann.test("Heads Up, 11.90");
      await new Promise((r) => window.setTimeout(r, 25));

      // 4. Toggle Announcer ON (AudioContext resumes asynchronously) -> speaks "Announcer on" in Fola
      ann.update({ enabled: true });
      await new Promise((r) => window.setTimeout(r, 25));

      expect(rig.spokenTexts).toEqual([]);
      expect(piperSpoken).toEqual([
        { text: "Vanover, 12.34", uri: folaURI },
        { text: "Announcer off", uri: folaURI },
        { text: "Heads Up, 11.90", uri: folaURI },
        { text: "Announcer on", uri: folaURI },
      ]);
    } finally {
      ann.stop();
    }
  });

  it("registers Orus Studio as default offline neural voice with local + CDN fallback URLs", () => {
    expect(DEFAULT_PIPER_VOICE_URI).toBe(ORUS_PIPER_VOICE_URI);
    const orus = getPiperVoice(ORUS_PIPER_VOICE_URI);
    expect(orus.voiceId).toBe("en_US-slaprf_orus-medium");
    expect(orus.name).toContain("Orus");
    const orusUrlsLocal = resolvePiperVoiceUrls(orus, "127.0.0.1");
    expect(orusUrlsLocal.modelUrls).toEqual([
      "https://huggingface.co/kaack/slaprf-voices/resolve/main/en_US-slaprf_orus-medium.onnx",
    ]);
    expect(orusUrlsLocal.configUrls).toEqual([
      "https://huggingface.co/kaack/slaprf-voices/resolve/main/en_US-slaprf_orus-medium.onnx.json",
    ]);
    const localOverrideUrls = resolvePiperVoiceUrls(
      { ...orus, localModelPath: "./voices/custom.onnx" },
      "127.0.0.1"
    );
    expect(localOverrideUrls.modelUrls[0]).toBe("./voices/custom.onnx");
    const orusUrlsProd = resolvePiperVoiceUrls(orus, "slaprf.app");
    expect(orusUrlsProd.modelUrls).toEqual([
      "https://huggingface.co/kaack/slaprf-voices/resolve/main/en_US-slaprf_orus-medium.onnx",
    ]);

    expect(PIPER_VOICES.map((v) => v.uri)).toEqual([
      ORUS_PIPER_VOICE_URI,
      FOLA_PIPER_VOICE_URI,
    ]);
    const legacyLessac = getPiperVoice("piper:en_US-lessac-medium");
    expect(legacyLessac.uri).toBe(ORUS_PIPER_VOICE_URI);
    const legacyRyan = getPiperVoice("piper:en_US-ryan-medium");
    expect(legacyRyan.uri).toBe(ORUS_PIPER_VOICE_URI);

    expect(prepareTextForPiper("Welcome to SlapRF · Vanover, 14.08 on IMD6")).toBe(
      "Welcome to Slap R F; Vanover; 14 point zero 8 on I M D 6"
    );
    expect(
      splitPiperClauses(
        prepareTextForPiper("Flight line call, Heat 2. Vanover, 14.08 … In less than five"),
        1.0
      )
    ).toEqual([
      { text: "Flight line call,", pauseAfterMs: 145 },
      { text: "Heat 2.", pauseAfterMs: 320 },
      { text: "Vanover,", pauseAfterMs: 145 },
      { text: "14 point zero 8.", pauseAfterMs: 1400 },
      { text: "In less than five.", pauseAfterMs: 0 },
    ]);

    // Verify 50 ms peak-relative clause-pause tightening trims studio room-tone (~0.009) valleys cleanly!
    const sr = 22050;
    const word1 = new Float32Array(Math.round(sr * 0.4)).fill(0.15);
    const gapRoomTone = new Float32Array(Math.round(sr * 0.24)).fill(0.009);
    const word2 = new Float32Array(Math.round(sr * 0.5)).fill(0.15);
    const raw = new Float32Array(word1.length + gapRoomTone.length + word2.length);
    raw.set(word1, 0);
    raw.set(gapRoomTone, word1.length);
    raw.set(word2, word1.length + gapRoomTone.length);

    const tightened = tightenPiperClausePauses(raw, sr, 50, false);
    const removedMs = ((raw.length - tightened.length) / sr) * 1000;
    expect(removedMs).toBeGreaterThan(175);
    expect(removedMs).toBeLessThan(205);

    // Verify trimPiperClauseEdges preserves quiet (~0.0038) 6.5 kHz trailing /s/ sibilants ("Pilots,")
    // after a loud vowel (0.22 peak -> ~0.14 mean abs) + 45 ms /t/ stop closure, while still trimming trailing silence.
    const vowelEnd = Math.round(sr * 0.42);
    const sibilantStart = Math.round(sr * 0.465);
    const sibilantEnd = Math.round(sr * 0.565);
    const totalLen = Math.round(sr * 0.78);
    const clausePcm = new Float32Array(totalLen);
    for (let i = 0; i < vowelEnd; i++) {
      clausePcm[i] = 0.22 * Math.sin((2 * Math.PI * 210 * i) / sr);
    }
    for (let i = sibilantStart; i < sibilantEnd; i++) {
      clausePcm[i] = 0.0058 * Math.sin((2 * Math.PI * 6500 * i) / sr);
    }
    const trimmedClause = trimPiperClauseEdges(clausePcm, sr, false, true);
    const trimmedDurMs = (trimmedClause.length / sr) * 1000;
    expect(trimmedDurMs).toBeGreaterThan(580);
    expect(trimmedDurMs).toBeLessThan(630);
  });

  it("gates creator voices behind the Creator Profile, Provenance & Voice License Agreement modal before downloading", async () => {
    installFakeSpeechAndAudio();
    clearAcceptedVoiceLicenses();
    // App Settings dropdown (PIPER_VOICES) only exposes Orus and Fola
    expect(PIPER_VOICES.map((v) => v.uri)).toEqual([ORUS_PIPER_VOICE_URI, FOLA_PIPER_VOICE_URI]);
    expect(readPreviewVoiceQuery("", "")).toBeNull();

    const sampleHostedLicenseMd = `---
version: "1.0"
creator: "Cotton McKnight"
avatar: "https://example.com/cotton-mcknight.png"
bio: "Play-by-play commentator on The Ocho, calling bold strategies and tight gate splits."
provenance_label: "github.com/example/the-ocho-voice"
provenance_url: "https://github.com/example/the-ocho-voice"
links:
  - label: "GitHub"
    url: "https://github.com/example/the-ocho-voice"
    kind: "github"
  - label: "theocho.example"
    url: "https://theocho.example"
    kind: "website"
  - label: "Patreon"
    url: "https://www.patreon.com/example"
    kind: "patreon"
---

## 1. Ownership and Vocal Likeness Rights
All vocal likeness rights remain the sole property of Cotton McKnight.

## 2. No Commercial Event Use Without Prior Written Agreement
You must not use this voice model inside SlapRF at any commercial event without prior written agreement.
- Paid-entry or ticketed spectator events;
> Incidental DVR audio during casual practice is permitted.
`;

    const parsedDoc = parseVoiceLicenseMarkdown(sampleHostedLicenseMd, "Creator Voice (Offline)");
    expect(parsedDoc.version).toBe("1.0");
    expect(parsedDoc.creator).toBe("Cotton McKnight");
    expect(parsedDoc.voiceLabel).toBe("Cotton McKnight (Offline)");
    expect(parsedDoc.creatorLinks?.length).toBe(3);
    expect(parsedDoc.sections.length).toBe(2);

    const fetchedLicenseUrls: string[] = [];
    const origFetch = window.fetch.bind(window);
    spyOn(window, "fetch").mockImplementation(async (...args: unknown[]) => {
      const url = String(args[0]);
      if (url.endsWith(".license.md")) {
        fetchedLicenseUrls.push(url);
        return new Response(sampleHostedLicenseMd, {
          status: 200,
          headers: { "Content-Type": "text/markdown; charset=utf-8" },
        });
      }
      return origFetch(args[0] as RequestInfo, args[1] as RequestInit | undefined);
    });

    const store = makeStore();
    const ann = new Announcer(store);
    const preloaded: string[] = [];
    spyOn(ann.piper, "preloadVoice").mockImplementation((...args: unknown[]) => {
      preloaded.push(String(args[0]));
      return Promise.resolve();
    });
    const spoken: Array<{ text: string; uri: string; rate: number }> = [];
    spyOn(ann.piper, "speak").mockImplementation(async (...args: unknown[]) => {
      spoken.push({
        text: String(args[0]),
        uri: String(args[1]),
        rate: Number(args[2]),
      });
    });

    // 1. Default /docs/announcer/ VoiceTester: renders "Text to speech" card + "Sample callouts" card,
    //    and lists only Orus and Fola under Studio Voices (Offline) by default (plus System default under OS voices)
    const defaultHost = mountHtml("<div></div>");
    const defaultTester = new VoiceTester(defaultHost, { piper: ann.piper, search: "", hash: "" });
    try {
      const cards = defaultHost.querySelectorAll(".card.card-flush");
      expect(cards.length).toBe(2);
      expect(cards[0]!.textContent).toContain("Text to speech");
      expect(cards[1]!.textContent).toContain("Sample callouts");

      const studioOpts = Array.from(
        defaultHost.querySelectorAll<HTMLOptionElement>(
          '[data-demo-voice] optgroup[label="Studio Voices (Offline)"] option'
        )
      ).map((o) => o.value);
      expect(studioOpts).toEqual([ORUS_PIPER_VOICE_URI, FOLA_PIPER_VOICE_URI]);

      const browserOpts = Array.from(
        defaultHost.querySelectorAll<HTMLOptionElement>(
          '[data-demo-voice] optgroup[label="Browser & OS Voices (English)"] option'
        )
      ).map((o) => o.value);
      expect(browserOpts).toContain("system");

      const sampleTexts = Array.from(
        defaultHost.querySelectorAll<HTMLButtonElement>("[data-demo-sample]")
      ).map((b) => b.dataset.demoSample);
      expect(sampleTexts).toContain("Pilots, arm your quads.");
      expect(sampleTexts).toContain("In less than 5");

      defaultHost.querySelector<HTMLButtonElement>("[data-demo-sample]")!.click();
      await new Promise((r) => window.setTimeout(r, 20));
      expect(spoken.length).toBe(1);
      expect(spoken[0]!.uri).toBe(ORUS_PIPER_VOICE_URI);
      expect(spoken[0]!.text).toBe("MeWo, 14.08");

      // While selected voice is downloading, Test voice + Sample callout buttons are disabled
      const dlSpy = spyOn(ann.piper, "getDownloadProgress").mockReturnValue(42);
      try {
        (defaultTester as unknown as { onStatusUpdate: () => void }).onStatusUpdate();
        expect(defaultHost.querySelector<HTMLButtonElement>('[data-action="test"]')!.disabled).toBe(
          true
        );
        expect(
          defaultHost.querySelector(".announcer-dl-note .slaprf-indeterminate-bar")
        ).not.toBeNull();
        expect(
          Array.from(defaultHost.querySelectorAll<HTMLButtonElement>("[data-demo-sample]")).every(
            (b) => b.disabled
          )
        ).toBe(true);
      } finally {
        dlSpy.mockReturnValue(null);
        (defaultTester as unknown as { onStatusUpdate: () => void }).onStatusUpdate();
      }
      expect(defaultHost.querySelector(".announcer-dl-note .slaprf-indeterminate-track")).toBeNull();
      expect(defaultHost.querySelector<HTMLButtonElement>('[data-action="test"]')!.disabled).toBe(
        false
      );
      expect(
        Array.from(defaultHost.querySelectorAll<HTMLButtonElement>("[data-demo-sample]")).every(
          (b) => !b.disabled
        )
      ).toBe(true);
    } finally {
      defaultTester.destroy();
    }

    // 2. ?voice=cotton dynamically loads en_US-cotton-medium, fetches hosted .license.md,
    //    adopts "Cotton McKnight (Offline)" in the dropdown, and opens the modal BEFORE downloading .onnx
    const demoVoiceUri = "piper:en_US-cotton-medium";
    expect(
      normalizeVoiceFolderUrl("https://github.com/example/voices/tree/main/slaprf")
    ).toBe("https://raw.githubusercontent.com/example/voices/main/slaprf");
    expect(normalizeVoiceFolderUrl("https://huggingface.co/kaack/slaprf-voices")).toBe(
      "https://huggingface.co/kaack/slaprf-voices/resolve/main"
    );
    spoken.length = 0;
    preloaded.length = 0;
    const guestHost = mountHtml("<div></div>");
    const guestTester = new VoiceTester(guestHost, {
      piper: ann.piper,
      search: "?voice=cotton",
      hash: "",
    });
    try {
      await new Promise((r) => window.setTimeout(r, 25));
      expect(preloaded.includes(demoVoiceUri)).toBe(false);
      expect(
        fetchedLicenseUrls.some((u) => u.endsWith("/en_US-cotton-medium.license.md"))
      ).toBe(true);
      const modal = document.querySelector<HTMLElement>("[data-voice-license-modal]");
      expect(modal).not.toBeNull();
      expect(modal!.textContent).toContain("Cotton McKnight");
      expect(modal!.textContent).toContain("theocho.example");
      expect(modal!.textContent).toContain("Patreon");
      expect(modal!.innerHTML).toContain("https://www.patreon.com/example");
      expect(modal!.textContent).toContain("github.com/example/the-ocho-voice");
      expect(modal!.textContent).toContain("No Commercial Event Use Without Prior Written Agreement");
      expect(modal!.querySelector("[data-vl-direct-download]")?.getAttribute("href")).toContain(
        "/en_US-cotton-medium.onnx"
      );
      expect(modal!.querySelector("[data-vl-license-file]")?.getAttribute("href")).toContain(
        "/en_US-cotton-medium.license.md"
      );
      const firstOpt = guestHost.querySelector<HTMLOptionElement>("[data-demo-voice] option")!;
      expect(firstOpt.textContent).toBe("Cotton McKnight (Offline)");

      // Clicking Cancel keeps Orus selected and starts zero downloads
      modal!.querySelector<HTMLButtonElement>("button[data-vl-cancel]")!.click();
      expect(document.querySelector("[data-voice-license-modal]")).toBeNull();
      expect(preloaded.includes(demoVoiceUri)).toBe(false);
      expect(guestHost.querySelector<HTMLSelectElement>("[data-demo-voice]")!.value).toBe(
        ORUS_PIPER_VOICE_URI
      );

      // Selecting Cotton McKnight from the dropdown re-opens the modal; clicking "I Agree & Download" starts download
      const sel = guestHost.querySelector<HTMLSelectElement>("[data-demo-voice]")!;
      sel.value = demoVoiceUri;
      sel.dispatchEvent(new Event("change", { bubbles: true }));
      await new Promise((r) => window.setTimeout(r, 25));
      const modal2 = document.querySelector<HTMLElement>("[data-voice-license-modal]");
      expect(modal2).not.toBeNull();
      expect(preloaded.includes(demoVoiceUri)).toBe(false);

      modal2!.querySelector<HTMLButtonElement>("[data-vl-agree]")!.click();
      await new Promise((r) => window.setTimeout(r, 20));
      expect(hasAcceptedVoiceLicense(getPiperVoice(demoVoiceUri))).toBe(true);
      expect(preloaded.includes(demoVoiceUri)).toBe(true);
      expect(guestHost.querySelector<HTMLSelectElement>("[data-demo-voice]")!.value).toBe(
        demoVoiceUri
      );

      // Sample phrase now speaks with Cotton McKnight voice, and "About & license" button is visible
      const licBtn = guestHost.querySelector<HTMLButtonElement>("[data-demo-view-license]")!;
      expect(licBtn.style.display).toBe("inline");
      guestHost.querySelector<HTMLButtonElement>("[data-demo-sample]")!.click();
      await new Promise((r) => window.setTimeout(r, 20));
      expect(spoken.length).toBe(1);
      expect(spoken[0]!.uri).toBe(demoVoiceUri);
    } finally {
      guestTester.destroy();
    }

    // 3. Creator-hosted GitHub folder + voiceId (?folder=https://github.com/example/voices/tree/main/pack&voice=en_US-custom-medium)
    //    resolves pack/en_US-custom-medium.{onnx,onnx.json,license.md} with zero repo-wide parsing
    spoken.length = 0;
    preloaded.length = 0;
    fetchedLicenseUrls.length = 0;
    clearAcceptedVoiceLicenses();
    const previewHost = mountHtml("<div></div>");
    const previewTester = new VoiceTester(previewHost, {
      piper: ann.piper,
      search: "?folder=https://github.com/example/voices/tree/main/pack&voice=en_US-custom-medium",
      hash: "",
    });
    try {
      await new Promise((r) => window.setTimeout(r, 25));
      const opts = Array.from(
        previewHost.querySelectorAll<HTMLOptionElement>(
          '[data-demo-voice] optgroup[label="Studio Voices (Offline)"] option'
        )
      ).map((o) => o.value);
      expect(opts[0]).toBe("piper:en_US-custom-medium");
      expect(opts.length).toBe(3);
      expect(
        fetchedLicenseUrls.includes(
          "https://raw.githubusercontent.com/example/voices/main/pack/en_US-custom-medium.license.md"
        )
      ).toBe(true);
      expect(preloaded.includes("piper:en_US-custom-medium")).toBe(false);

      const modal3 = document.querySelector<HTMLElement>("[data-voice-license-modal]");
      expect(modal3).not.toBeNull();
      modal3!.querySelector<HTMLButtonElement>("[data-vl-agree]")!.click();
      await new Promise((r) => window.setTimeout(r, 20));
      expect(preloaded.includes("piper:en_US-custom-medium")).toBe(true);

      previewHost.querySelector<HTMLButtonElement>("[data-demo-sample]")!.click();
      await new Promise((r) => window.setTimeout(r, 20));
      expect(spoken.length).toBe(1);
      expect(spoken[0]!.uri).toBe("piper:en_US-custom-medium");
    } finally {
      previewTester.destroy();
      clearAcceptedVoiceLicenses();
      ann.stop();
    }
  });

  it("downloads Orus in the background on startup and automatically switches to Orus when download completes", async () => {
    window.localStorage.removeItem("gate-timer.announcer");
    const rig = installFakeSpeechAndAudio();
    // Simulate Safari / iOS WebKit where only a basic OS voice ("Samantha") is present
    const samantha = {
      voiceURI: "com.apple.voice.compact.en-US.Samantha",
      name: "Samantha",
      lang: "en-US",
      localService: true,
      default: true,
    } as SpeechSynthesisVoice;
    spyOn(window.speechSynthesis, "getVoices").mockReturnValue([samantha]);

    let orusCached = false;
    let resolvePreload: (() => void) | null = null;
    const preloadedUris: string[] = [];

    const store = makeStore();
    const ann = new Announcer(store);
    spyOn(ann.piper, "isVoiceLoaded").mockImplementation(() => orusCached);
    spyOn(ann.piper, "isVoiceCached").mockImplementation(() => orusCached);
    spyOn(ann.piper, "preloadVoice").mockImplementation((...args: unknown[]) => {
      preloadedUris.push(String(args[0]));
      return new Promise<void>((resolve) => {
        resolvePreload = () => {
          orusCached = true;
          resolve();
        };
      });
    });
    const piperSpoken: string[] = [];
    spyOn(ann.piper, "speak").mockImplementation(async (...args: unknown[]) => {
      piperSpoken.push(String(args[0]));
    });

    try {
      // 1. Before Orus finishes downloading, activeVoiceURI uses instant OS voice ("system")
      expect(ann.settings.enabled).toBe(false);
      expect(ann.activeVoiceURI()).toBe("system");

      // Wait for the 120 ms startup background preload trigger (starts even while enabled=false!)
      await new Promise((r) => window.setTimeout(r, 150));
      expect(preloadedUris).toEqual([ORUS_PIPER_VOICE_URI]);

      // Turning Announcer on while Orus is still downloading speaks immediately via OS voice
      ann.update({ enabled: true });
      expect(rig.spokenTexts).toEqual(["Announcer on"]);
      rig.finishCurrentSpeech();
      await new Promise((r) => window.setTimeout(r, 100));

      // 2. The moment Orus finishes downloading, Announcer automatically switches to Orus!
      expect(resolvePreload).not.toBeNull();
      resolvePreload!();
      await new Promise((r) => window.setTimeout(r, 20));

      expect(ann.activeVoiceURI()).toBe(ORUS_PIPER_VOICE_URI);
      expect(ann.settings.voiceURI).toBe(ORUS_PIPER_VOICE_URI);

      // Next callout speaks using Orus neural voice
      ann.test("Vanover, 14.08");
      await new Promise((r) => window.setTimeout(r, 30));
      expect(piperSpoken).toEqual(["Vanover, 14.08"]);

      // 3. Explicitly choosing "System default (English)" sticks even when speechSynthesis.getVoices() is empty (Linux Chromium)
      spyOn(window.speechSynthesis, "getVoices").mockReturnValue([]);
      ann.update({ voiceURI: "system" });
      expect(ann.activeVoiceURI()).toBe("system");
      expect(ann.settings.voiceURI).toBe("system");
    } finally {
      ann.stop();
    }
  });

  it("PiperNeuralTts pre-phonemizes 0..99 words and synthesizes decimal laps as one unbroken phrase", async () => {
    expect(buildPiperNumberVocabWords().length).toBe(102);
    expect(splitLapNumberIntoVocabWords("14.")).toEqual(["14."]);
    expect(splitLapNumberIntoVocabWords("1.5.")).toEqual(["1.", "point.", "5."]);
    expect(splitLapNumberIntoVocabWords("1.67.")).toEqual(["1.", "point.", "6.", "7."]);
    expect(splitLapNumberIntoVocabWords("14 point zero 8.")).toEqual([
      "14.",
      "point.",
      "zero.",
      "8.",
    ]);
    expect(splitLapNumberIntoVocabWords("105.42.")).toBeNull();

    // Verify exact BOS(1)/PAD(0)/SPACE(3)/PERIOD(10)/EOS(2) phoneme ID concatenation
    const fakeVocab: Record<string, number[]> = {
      "1.": [1, 0, 35, 0, 120, 0, 102, 0, 26, 0, 10, 0, 2],
      "point.": [1, 0, 28, 0, 120, 0, 54, 0, 74, 0, 26, 0, 32, 0, 10, 0, 2],
      "6.": [1, 0, 31, 0, 120, 0, 74, 0, 23, 0, 31, 0, 10, 0, 2],
      "7.": [1, 0, 31, 0, 120, 0, 61, 0, 34, 0, 59, 0, 26, 0, 10, 0, 2],
    };
    const assembled = assembleNumericPhonemeIds("1.67.", (w) => fakeVocab[w]);
    expect(assembled).toEqual([
      1, 0,
      35, 0, 120, 0, 102, 0, 26, 0,
      3, 0,
      28, 0, 120, 0, 54, 0, 74, 0, 26, 0, 32, 0,
      3, 0,
      31, 0, 120, 0, 74, 0, 23, 0, 31, 0,
      3, 0,
      31, 0, 120, 0, 61, 0, 34, 0, 59, 0, 26, 0,
      10, 0, 2,
    ]);

    const piper = new PiperNeuralTts(() => {});
    const synthesizedClauses: string[] = [];
    let batchPhonemizeCalls = 0;

    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    const pAny = piper as any;
    pAny.getOpfsDir = async () => null;
    pAny.ensureVoiceSession = async () => ({
      voiceId: "en_US-slaprf_orus-medium",
      config: {
        audio: { sample_rate: 22050 },
        espeak: { voice: "en-us" },
        inference: { noise_scale: 0.667, length_scale: 1, noise_w: 0.8 },
      },
    });
    pAny.worker = {} as Worker;
    pAny.workerBroken = false;
    pAny.callWorker = (payload: { type?: string; normalizedText?: string }) => {
      if (payload.type === "phonemize-batch") {
        batchPhonemizeCalls++;
        return Promise.resolve({ type: "ok" });
      }
      synthesizedClauses.push(String(payload.normalizedText));
      const buf = new Float32Array(4410);
      buf.fill(0.15);
      return Promise.resolve({ sampleRate: 22050, pcmBuffer: buf.buffer });
    };

    // 1. Pre-warm pilot name + 102-word phoneme vocabulary + integer 1..25 PCM
    await piper.warmPhrases(["OneEye"], ORUS_PIPER_VOICE_URI, 1.0);
    await piper.warmNumberBank(ORUS_PIPER_VOICE_URI, 1.0);
    expect(batchPhonemizeCalls).toBe(1);
    expect(piper.isPhraseCached("OneEye, 14", ORUS_PIPER_VOICE_URI, 1.0)).toBe(true);

    synthesizedClauses.length = 0;

    const startedSources: Array<{ onended?: (() => void) | null; buffer?: { length: number } | null }> = [];
    const fakeCtx = {
      currentTime: 1.0,
      state: "running",
      destination: {},
      resume: async () => {},
      createGain: () => ({ gain: { value: 1 }, connect: (n: unknown) => n }),
      createBuffer: (_ch: number, len: number, sr: number) => {
        const data = new Float32Array(len);
        return { length: len, sampleRate: sr, duration: len / sr, getChannelData: () => data };
      },
      createBufferSource: () => {
        const src: {
          buffer: { length: number } | null;
          onended: (() => void) | null;
          connect: (n: unknown) => unknown;
          start: () => void;
          stop: () => void;
          disconnect: () => void;
        } = {
          buffer: null,
          onended: null,
          connect: (n: unknown) => n,
          start: () => {
            startedSources.push(src);
            src.onended?.();
          },
          stop: () => {},
          disconnect: () => {},
        };
        return src;
      },
    } as unknown as AudioContext;

    // Integer lap ("OneEye, 14") hits RAM PCM cache in 0 synthesis calls;
    // Decimal lap ("OneEye, 1.67") reuses cached "OneEye," and synthesizes "1.67." as ONE unbroken clause!
    await piper.speak("OneEye, 14", ORUS_PIPER_VOICE_URI, 1.0, 1.0, fakeCtx);
    await piper.speak("OneEye, 1.67", ORUS_PIPER_VOICE_URI, 1.0, 1.0, fakeCtx);

    expect(synthesizedClauses).toEqual(["1.67."]);
    expect(startedSources.length).toBe(2);
  });
});

function storeSnapshotMinimal(store: ReturnType<typeof makeStore>) {
  return {
    serverTimestampUs: store.serverTimestampUs,
    timingHardwareMode: store.timingHardwareMode,
    pilots: store.pilots,
    gates: store.nodes,
    timers: store.timers,
    laps: store.laps,
    crossings: store.crossings,
    filtered: store.filtered,
    summaries: store.summaries,
    rules: store.rules,
    simulatorRunning: store.simulatorRunning,
    raceArmed: store.raceArmed,
    laprfEmulatorStatus: store.laprfEmulator,
    raceState: store.raceState,
    eventState: store.eventState,
    practiceState: store.practiceState,
  };
}
