import { getAndroidBridge, isIosHostApp } from "../core/android_bridge";
import { setWakeLockEnabled } from "../core/wake_lock";
import { capabilitiesSnapshot, isServerDisconnectedLockout } from "../services/capabilities";
import {
  enterThresholdAt,
  exitThresholdAt,
  gateRulesAt,
  hasAnyBeepOnCrossConfigured,
  isAiDetectorActive,
  pilotGateRulesAt,
  resolveCrossingBeepMode,
} from "../state/selectors";
import { AppStore } from "../state/store";
import {
  GateCrossingEvent,
  LapRecord,
  RaceAnnouncement,
  TimerTelemetryFrame,
} from "../types/models";
import {
  ensureCrossingBeepGestureUnlock,
  playShortCrossingBeep,
  warmCrossingBeepAudio,
} from "./crossing_beep";
import { sharedLapRFLink } from "./laprf_hardware_link";
import {
  DEFAULT_PIPER_VOICE_URI,
  getPiperVoice,
  isLegacyStockPiperURI,
  isPiperVoiceURI,
  PIPER_VOICES,
  PiperNeuralTts,
  PiperVoiceDescriptor,
} from "./piper_tts";
import { hasAcceptedVoiceLicense } from "./voice_license";
import { sharedFPVGateLink } from "./fpvgate_hardware_link";
import { sharedRHLink } from "./rh_hardware_link";
import { usbPool } from "./timer_console";

export interface AnnouncerPrefs {
  enabled: boolean;
  qualifierLapCallouts: boolean;
  raceLapCallouts: boolean;
  keepScreenAwake: boolean;
  voiceURI: string;
  voiceExplicit?: boolean;
  rate: number;
  volume: number;
  testPhrase?: string;
}

export function isQualifierStageFormat(stageFormat?: string): boolean {
  return stageFormat === "qualifying" || stageFormat === "open_qualifier";
}

export function resolveHeatStageFormat(
  heat: { stageFormat?: string; roundId?: string } | null | undefined,
  race?: { rounds?: Array<{ id: string; stageFormat?: string }> } | null
): string {
  if (!heat) return "";
  if (heat.stageFormat) return heat.stageFormat;
  if (heat.roundId && race?.rounds) {
    const rnd = race.rounds.find((r) => r.id === heat.roundId);
    if (rnd?.stageFormat) return rnd.stageFormat;
  }
  return "";
}

const STORAGE_KEY = "gate-timer.announcer";
const LEADER_STORAGE_KEY = "gate-timer.announcer-leader";
const LEADER_CHANNEL_NAME = "slaprf.announcer.leader";
const LEADER_HEARTBEAT_MS = 2500;
const LEADER_TTL_MS = 12_000;
let nextAnnouncerTabSeq = 1;

interface AnnouncerLeaderLease {
  tabId: string;
  claimedAt: number;
  beatAt: number;
  visible: boolean;
}
const PREFERRED_DEFAULT_VOICE = "Google US English";
export const ANDROID_SYSTEM_VOICE_URI = "android:system";
const ANDROID_SYSTEM_VOICE: SpeechSynthesisVoice = {
  voiceURI: ANDROID_SYSTEM_VOICE_URI,
  name: "Android System Voice",
  lang: "en-US",
  localService: true,
  default: true,
};
const IOS_SYSTEM_VOICE: SpeechSynthesisVoice = {
  voiceURI: ANDROID_SYSTEM_VOICE_URI,
  name: "iOS System Voice",
  lang: "en-US",
  localService: true,
  default: true,
};
const DEFAULT_PREFS: AnnouncerPrefs = {
  enabled: false,
  qualifierLapCallouts: true,
  raceLapCallouts: false,
  keepScreenAwake: true,
  voiceURI: PREFERRED_DEFAULT_VOICE,
  rate: 1.0,
  volume: 1,
  testPhrase: "",
};

/** Drop queued callouts older than this — a stale lap time is worse than none. */
const STALE_AFTER_MS = 8000;

/**
 * Chrome clips the start of an utterance spoken straight after speechSynthesis.cancel(),
 * so wait this long after cancelling before speaking again.
 */
const AFTER_CANCEL_MS = 120;
const BETWEEN_CALLOUTS_MS = 80;

/**
 * Level of the keep-awake tone: about −80 dBFS, far below anything audible through a PA,
 * but enough that Windows, Bluetooth and USB audio don't power the output down between
 * callouts (which is what swallows the first syllable of the pilot's name).
 */
const KEEP_AWAKE_GAIN = 0.0001;

/** Baylands Park / Bay Area inside-joke quips spoken when the track has been quiet for a while. */
const IDLE_EASTER_EGG_QUIPS = [
  "I am a member!",
  "Who crashed now...?",
  "Is the track clear?",
  "The geese don't even flinch anymore.",
  "Those geese have more track time than we do.",
];

/**
 * Rare quiet-track easter egg window: 3 to 7 minutes (180–420 s) of zero gate activity
 * while Timing and Announcer are on. Fires at most once per lull (requires real gate
 * activity before arming again) so it stays a genuine "wait, what did it just say?!" moment.
 */
const IDLE_MIN_MS = 3 * 60_000;
const IDLE_MAX_MS = 7 * 60_000;

/** "VANOVER" → "Vanover": stops some voices from spelling all-caps callsigns letter by letter. */
export function spokenName(callsign: string, phoneticName?: string): string {
  const phonetic = phoneticName?.trim();
  if (phonetic) return phonetic;
  const s = callsign.trim();
  if (!s) return s;
  // Preserve mixed-case names (e.g. "MeWo", "FreeLove") so TTS pronounces word boundaries naturally.
  if (s !== s.toUpperCase()) return s;
  return s.charAt(0).toUpperCase() + s.slice(1).toLowerCase();
}

/** The whole callout: "Vanover, 14.08" (or "14.8" for `.80`, "14" for `.00`). */
export function lapCallout(callsign: string, lapTimeSec: number, phoneticName?: string): string {
  const formatted = lapTimeSec.toFixed(2).replace(/\.?0+$/, "");
  return `${spokenName(callsign, phoneticName)}, ${formatted}`;
}

/**
 * Expands compact heat short codes (`Q1-H2`, `W1-H1`, `L1-H1`, `C-H1`, `CTA-H1`, `GF-H1`, `OQ-H1`)
 * and abbreviated round titles (`Qualifying R2 · Q2-1`) into natural spoken English for TTS callouts
 * while keeping on-screen mobile labels compact.
 */
export function formatSpokenHeatLabel(heat: {
  shortLabel?: string;
  title?: string;
  id?: string;
}): string {
  const code = (heat.shortLabel || heat.id || "").trim().replace(/^S\d+-/i, "");
  let m: RegExpExecArray | null;
  if ((m = /^Q(\d+)-H?(\d+)$/i.exec(code))) {
    return `Qualifying Round ${m[1]}, Heat ${m[2]}`;
  }
  if ((m = /^(?:F\d+-)?CTA-[GH]?(\d+)$/i.exec(code))) {
    return `Chase the Ace, Heat ${m[1]}`;
  }
  if ((m = /^(?:F\d+-)?GF-H?(\d+)$/i.exec(code))) {
    return Number(m[1]) > 1 ? `Grand Final, Heat ${m[1]}` : "Grand Final";
  }
  const rawTitle = (heat.title || "").trim();
  if ((m = /^(Semi|Quarter)-?Finals?\s*[·—-]\s*Heat\s+(\d+)/i.exec(rawTitle))) {
    const kind = m[1].toLowerCase() === "quarter" ? "Quarterfinal" : "Semifinal";
    return `${kind}, Heat ${m[2]}`;
  }
  if (/^Semifinals?$|^Semi-Finals?$/i.test(rawTitle)) {
    return "Semifinal";
  }
  if (/^Quarterfinals?$|^Quarter-Finals?$/i.test(rawTitle)) {
    return "Quarterfinal";
  }
  if ((m = /^W(\d+)-H?(\d+)$/i.exec(code))) {
    return `Winners Round ${m[1]}, Heat ${m[2]}`;
  }
  if ((m = /^L(\d+)-H?(\d+)$/i.exec(code))) {
    return `Redemption Round ${m[1]}, Heat ${m[2]}`;
  }
  if ((m = /^SF-H?(\d+)$/i.exec(code))) {
    return `Semifinal, Heat ${m[1]}`;
  }
  if ((m = /^(OQ|ZQ)-H?(\d+)$/i.exec(code))) {
    const prefixName = m[1].toUpperCase() === "ZQ" ? "Zippy Q" : "Open Qualifier";
    return `${prefixName}, Heat ${m[2]}`;
  }
  if ((m = /^([A-H])(\d+)?-H(\d+)$/i.exec(code)) || (m = /^([A-H])(1)-(\d+)$/i.exec(code))) {
    const div = m[1].toUpperCase();
    const rnd = m[2] && Number(m[2]) > 1 ? ` Round ${m[2]},` : "";
    return Number(m[3]) > 1 ? `${div} Main,${rnd} Heat ${m[3]}` : `${div} Main${rnd.replace(/,$/, "")}`;
  }
  if ((m = /^R(\d+)-H?(\d+)$/i.exec(code))) {
    return `Round ${m[1]}, Heat ${m[2]}`;
  }
  const fallbackTitle = (rawTitle || code).trim();
  return fallbackTitle
    .replace(/\bQualifying\s+R(\d+)\b/gi, "Qualifying Round $1")
    .replace(/\bWinners\s+R(\d+)\b/gi, "Winners Round $1")
    .replace(/\b(?:Redemption|Losers)\s+R(\d+)\b/gi, "Redemption Round $1")
    .replace(/\s*·\s*/g, ", ");
}

/**
 * Speaks pilot name and lap time each time a lap is completed at the start / finish gate,
 * using the browser's built-in speech synthesis (works offline). Runs for the whole app,
 * independent of whichever view is on screen.
 */
export class Announcer {
  public readonly piper: PiperNeuralTts;
  private readonly store: AppStore;
  private prefs: AnnouncerPrefs;
  private readonly listeners = new Set<() => void>();
  private queue: Array<{ text: string; queuedAt: number; slotIndex?: number; maxAgeMs?: number }> = [];
  private current: SpeechSynthesisUtterance | null = null;
  private readonly liveUtterances = new Set<SpeechSynthesisUtterance>();
  private neuralSpeaking = false;
  private utteranceToken = 0;
  /** No speaking before this time (ms since epoch) — see AFTER_CANCEL_MS. */
  private holdUntil = 0;
  private holdTimer = 0;
  private idleTimer = 0;
  private quipSpokenInCurrentLull = false;
  private lastQuipIdx = -1;
  private lastSimMode: boolean | null = null;
  private lastRaceArmed: boolean | null = null;
  private timingConnArmed = false;
  private lastTimingConnected: boolean | null = null;
  private lastTimingHwMode: string | null = null;
  private timingConnReseedUntilMs = 0;
  private timingConnTimer = 0;
  private unloading = false;
  private readonly unsubscribers: Array<() => void> = [];
  /** Inaudible tone that keeps the audio output awake while the announcer is on. */
  private keepAwake: AudioContext | null = null;
  private airhornBuffer: AudioBuffer | null = null;
  private airhornLoading: Promise<AudioBuffer | null> | null = null;
  private gestureUnlockBound = false;
  private unbindGestureUnlock: (() => void) | null = null;
  private utteranceWatchdog = 0;
  private voicePollTimer = 0;
  private folaAutoTimer = 0;
  private stopped = false;
  private currentStarted = false;
  private blockedByAutoplay = false;
  private lastUnspokenEntry: { text: string; queuedAt: number; slotIndex?: number; maxAgeMs?: number } | null = null;
  private readonly tabId: string;
  private myClaimedAt = 0;
  private observedLeader: AnnouncerLeaderLease | null = null;
  private leaderChannel: BroadcastChannel | null = null;
  private leaderBeatTimer = 0;

  constructor(store: AppStore) {
    this.store = store;
    this.tabId = `tab-${Date.now().toString(36)}-${nextAnnouncerTabSeq++}-${Math.random().toString(36).slice(2, 7)}`;
    this.prefs = loadPrefs();
    this.initAudioLeaderElection();
    const caps = capabilitiesSnapshot();
    if (caps.probed && caps.demoMode && !hasSavedPrefs()) {
      this.prefs.enabled = true;
    }
    setWakeLockEnabled(this.prefs.keepScreenAwake !== false);
    this.piper = new PiperNeuralTts(() => {
      this.maybeAutoPromoteToFola();
      this.warmActivePilotNames();
      this.notify();
    });
    if (typeof window !== "undefined" && "speechSynthesis" in window) {
      try {
        if (speechSynthesis.speaking || speechSynthesis.pending) {
          speechSynthesis.cancel();
        }
      } catch {
        // ignore startup cancel errors
      }
    }
    if (this.prefs.enabled) {
      this.bindGestureAudioUnlock();
      if (Boolean(getAndroidBridge())) {
        this.wakeAudio();
        warmCrossingBeepAudio();
      }
      if (isPiperVoiceURI(this.prefs.voiceURI)) {
        void this.piper.preloadVoice(this.activeVoiceURI()).catch(() => undefined);
      }
      this.resetIdleTimer();
    }
    this.scheduleBackgroundFolaUpgrade();
    if (store.hasHydrated) {
      this.lastSimMode = store.simulatorRunning;
      this.lastTimingHwMode = store.timingHardwareMode;
      const initSt = this.evaluateTimingSystemState();
      this.lastTimingConnected = initSt === "pending" ? null : initSt === "connected";
      this.timingConnArmed = true;
    }
    if (typeof window !== "undefined") {
      const onUnload = () => {
        this.unloading = true;
        window.clearTimeout(this.timingConnTimer);
        this.timingConnTimer = 0;
        this.releaseAudioLeadership();
      };
      window.addEventListener("pagehide", onUnload);
      window.addEventListener("beforeunload", onUnload);
      this.unsubscribers.push(() => {
        window.removeEventListener("pagehide", onUnload);
        window.removeEventListener("beforeunload", onUnload);
      });
    }
    this.unsubscribers.push(usbPool.onChange(() => this.scheduleTimingConnCheck()));
    this.unsubscribers.push(sharedLapRFLink.onChange(() => this.scheduleTimingConnCheck()));
    this.unsubscribers.push(sharedRHLink.onChange(() => this.scheduleTimingConnCheck()));
    this.unsubscribers.push(sharedFPVGateLink.onChange(() => this.scheduleTimingConnCheck()));

    this.unsubscribers.push(store.onLapRecorded((lap) => this.onLap(lap)));
    this.unsubscribers.push(store.onGateCrossing((ev) => this.onCrossingBeep(ev)));
    this.unsubscribers.push(store.onStartGateDetected((ev) => this.onStartPass(ev)));
    this.unsubscribers.push(store.onRaceAnnouncement((ann) => this.onRaceAnnouncement(ann)));
    this.unsubscribers.push(store.onTelemetryFrame((frame) => this.onTelemetryBeep(frame)));
    this.unsubscribers.push(
      store.onPackSealed((lapCount, nextName) => {
        if (this.prefs.enabled && this.isPassiveAudioLeader()) {
          this.say(
            `Pack saved, ${lapCount} ${lapCount === 1 ? "lap" : "laps"}. ${nextName} armed`,
            false,
            false
          );
        }
      })
    );
    this.unsubscribers.push(
      store.subscribe(["config", "rules", "practice", "race", "ml"], () => {
        this.beepConfigDirty = true;
        if (this.store.mlStatus?.config?.detectorMode === "ai") {
          this.telemetryBeepStates.clear();
        }
        const nextCfg = this.resolveBeepScope();
        if (hasAnyBeepOnCrossConfigured(nextCfg.scopedStore)) {
          ensureCrossingBeepGestureUnlock();
          warmCrossingBeepAudio();
        }
        const hwChanged =
          this.lastTimingHwMode !== null && this.lastTimingHwMode !== this.store.timingHardwareMode;
        this.lastTimingHwMode = this.store.timingHardwareMode;
        if (hwChanged) {
          this.silenceTimingConnForModeSwitch();
        } else {
          this.scheduleTimingConnCheck();
        }
        this.warmActivePilotNames();
        this.notify();
      })
    );
    this.unsubscribers.push(
      store.subscribe(["crossings"], () => {
        this.quipSpokenInCurrentLull = false;
        this.resetIdleTimer();
      })
    );
    this.unsubscribers.push(
      store.subscribe(["status"], () => {
        const simChanged = this.lastSimMode !== null && this.lastSimMode !== this.store.simulatorRunning;
        const armedChanged = this.lastRaceArmed !== null && this.lastRaceArmed !== this.store.raceArmed;
        const hwChanged =
          this.lastTimingHwMode !== null && this.lastTimingHwMode !== this.store.timingHardwareMode;
        if (simChanged || armedChanged || hwChanged) {
          this.beepConfigDirty = true;
          this.clearCrossingAndStartLocks();
        }
        if (simChanged) {
          this.clear();
        }
        this.lastSimMode = this.store.simulatorRunning;
        this.lastRaceArmed = this.store.raceArmed;
        this.lastTimingHwMode = this.store.timingHardwareMode;
        if (simChanged || hwChanged) {
          this.silenceTimingConnForModeSwitch();
        } else {
          this.scheduleTimingConnCheck();
        }
        if (simChanged || armedChanged) {
          this.resetIdleTimer();
        }
      })
    );
    if ("speechSynthesis" in window) {
      const checkVoicesReady = () => {
        if (this.prefs.enabled) {
          const activeURI = this.activeVoiceURI();
          if (isPiperVoiceURI(activeURI)) {
            void this.piper.preloadVoice(activeURI).catch(() => undefined);
          }
        }
        this.notify();
      };
      speechSynthesis.addEventListener("voiceschanged", checkVoicesReady);
      // Prime speechSynthesis at boot: Chrome only starts fetching its network "Google ..."
      // voices after the first getVoices() call, and may populate local OS voices first before
      // adding remote Google voices a moment later.
      const initialList = speechSynthesis.getVoices();
      const hasTargetVoice = (list: SpeechSynthesisVoice[]) =>
        list.some(
          (v) =>
            !v.localService ||
            v.voiceURI === this.prefs.voiceURI ||
            v.name.toLowerCase() === (this.prefs.voiceURI || PREFERRED_DEFAULT_VOICE).toLowerCase()
        );
      if (!hasTargetVoice(initialList)) {
        let polls = 0;
        this.voicePollTimer = window.setInterval(() => {
          polls++;
          const list = speechSynthesis.getVoices();
          if (hasTargetVoice(list) || polls >= 10) {
            window.clearInterval(this.voicePollTimer);
            this.voicePollTimer = 0;
            checkVoicesReady();
          }
        }, 300);
      }
    }
  }

  public get supported(): boolean {
    return true;
  }

  public get settings(): AnnouncerPrefs {
    return this.prefs;
  }

  public voices(): SpeechSynthesisVoice[] {
    const nativeVoice = getAndroidBridge()
      ? [isIosHostApp() ? IOS_SYSTEM_VOICE : ANDROID_SYSTEM_VOICE]
      : [];
    if (!("speechSynthesis" in window)) return nativeVoice;
    const all = speechSynthesis.getVoices();
    const english = all.filter((v) => /^en(?:[-_]|$)/i.test(v.lang));
    const base = english.length > 0 ? english : all;
    return nativeVoice.length > 0 ? [...nativeVoice, ...base] : base;
  }

  public piperVoices(): PiperVoiceDescriptor[] {
    return PIPER_VOICES;
  }

  /**
   * Pre-synthesizes active pilot callsigns first and then warms the `0 .. 99` number bank
   * (`"0." .. "99."`, `"0 point," .. "99 point,"`, `"zero 1." .. "zero 9."`) so lap callouts
   * ("<PilotName>, <LapTime>") assemble 100% from cached PCM with zero runtime synthesis.
   */
  public warmActivePilotNames(): void {
    if (this.stopped || !this.prefs.enabled) return;
    const activeURI = this.activeVoiceURI();
    if (!isPiperVoiceURI(activeURI) || !this.piper.isVoiceLoaded(activeURI)) {
      return;
    }
    const names = new Set<string>();
    for (const p of this.store.pilots) {
      if (!p.enabled && (p.channel ?? 0) <= 0) continue;
      const clean = spokenName(p.callsign, p.phoneticName);
      if (clean) {
        names.add(clean);
      }
    }
    const warmPilotPromise =
      names.size > 0
        ? this.piper.warmPhrases([...names], activeURI, this.prefs.rate, true)
        : Promise.resolve();
    void warmPilotPromise
      .then(() => {
        if (!this.stopped && this.prefs.enabled) {
          return this.piper.warmNumberBank(activeURI, this.prefs.rate, true);
        }
      })
      .catch(() => undefined);
  }

  private maybeAutoPromoteToFola(): void {
    if (this.stopped || this.prefs.voiceExplicit || this.prefs.voiceURI === DEFAULT_PIPER_VOICE_URI) {
      return;
    }
    if (
      this.piper.isVoiceLoaded(DEFAULT_PIPER_VOICE_URI) ||
      this.piper.isVoiceCached(DEFAULT_PIPER_VOICE_URI)
    ) {
      this.prefs = { ...this.prefs, voiceURI: DEFAULT_PIPER_VOICE_URI };
      this.persistPrefs();
    }
  }

  private scheduleBackgroundFolaUpgrade(): void {
    if (typeof window === "undefined" || this.stopped) return;
    window.clearTimeout(this.folaAutoTimer);
    this.folaAutoTimer = 0;
    if (this.prefs.voiceExplicit) return;
    if (this.prefs.voiceURI === DEFAULT_PIPER_VOICE_URI) {
      void this.piper.preloadVoice(DEFAULT_PIPER_VOICE_URI).catch(() => undefined);
      return;
    }
    if (
      this.piper.isVoiceLoaded(DEFAULT_PIPER_VOICE_URI) ||
      this.piper.isVoiceCached(DEFAULT_PIPER_VOICE_URI)
    ) {
      this.maybeAutoPromoteToFola();
      this.notify();
      return;
    }
    this.folaAutoTimer = window.setTimeout(() => {
      this.folaAutoTimer = 0;
      if (this.stopped || this.prefs.voiceExplicit) return;
      void this.piper
        .preloadVoice(DEFAULT_PIPER_VOICE_URI)
        .then(() => {
          if (this.stopped || this.prefs.voiceExplicit) return;
          this.maybeAutoPromoteToFola();
          this.notify();
        })
        .catch(() => undefined);
    }, 120);
  }

  private persistPrefs(): void {
    const serialized = JSON.stringify(this.prefs);
    try {
      localStorage.setItem(STORAGE_KEY, serialized);
    } catch {
      // ignore storage errors
    }
    try {
      getAndroidBridge()?.setStringPref?.(STORAGE_KEY, serialized);
    } catch {
      // ignore bridge errors
    }
  }

  /**
   * Resolves the active voice URI:
   * 1. If the user selected (or auto-upgraded to) a built-in Piper voice (`piper:...`), use it
   *    (upgrading un-explicit previous defaults to `DEFAULT_PIPER_VOICE_URI` once cached).
   * 2. If `DEFAULT_PIPER_VOICE_URI` (`Orus`) is already cached/loaded in OPFS and the user hasn't
   *    explicitly chosen an OS voice, use `Orus`.
   * 3. While `Orus` is still downloading in the background (or if the user explicitly selected an
   *    OS/browser voice), use the best available platform voice (`Android/iOS System Voice`,
   *    `Google US English`, or `system`) so speech is instant with zero startup stall.
   */
  public activeVoiceURI(): string {
    if (
      !this.prefs.voiceExplicit &&
      (this.piper.isVoiceLoaded(DEFAULT_PIPER_VOICE_URI) ||
        this.piper.isVoiceCached(DEFAULT_PIPER_VOICE_URI))
    ) {
      return DEFAULT_PIPER_VOICE_URI;
    }
    if (isPiperVoiceURI(this.prefs.voiceURI)) {
      const desc = getPiperVoice(this.prefs.voiceURI);
      if (hasAcceptedVoiceLicense(desc)) {
        return desc.uri;
      }
      return DEFAULT_PIPER_VOICE_URI;
    }
    if (getAndroidBridge()) {
      if (
        !this.prefs.voiceURI ||
        this.prefs.voiceURI === ANDROID_SYSTEM_VOICE_URI ||
        this.prefs.voiceURI === "system" ||
        this.prefs.voiceURI === PREFERRED_DEFAULT_VOICE
      ) {
        return ANDROID_SYSTEM_VOICE_URI;
      }
    }
    const list = this.voices();
    if (this.prefs.voiceURI === "system" && (list.length > 0 || Boolean(this.prefs.voiceExplicit))) {
      return "system";
    }
    const targetURI = this.prefs.voiceURI || PREFERRED_DEFAULT_VOICE;
    const match =
      list.find((v) => v.voiceURI === targetURI) ??
      list.find((v) => v.name.toLowerCase() === targetURI.toLowerCase());
    const online = typeof navigator === "undefined" ? true : navigator.onLine !== false;
    if (match && (match.localService || online)) {
      return match.voiceURI;
    }
    if (list.length > 0) {
      return "system";
    }
    return DEFAULT_PIPER_VOICE_URI;
  }

  /**
   * Resolves a browser SpeechSynthesisVoice (used when a browser voice is active, or as an
   * instant local fallback if the neural model is still downloading on the very first callout).
   */
  public resolveVoice(): SpeechSynthesisVoice | undefined {
    const list = this.voices();
    if (list.length === 0) return undefined;

    if (this.prefs.voiceURI && this.prefs.voiceURI !== "system") {
      const targetURI = this.prefs.voiceURI;
      const match =
        list.find((v) => v.voiceURI === targetURI) ??
        list.find((v) => v.name.toLowerCase() === targetURI.toLowerCase());

      const online = typeof navigator === "undefined" ? true : navigator.onLine !== false;
      if (match && (match.localService || online)) {
        return match;
      }
    }

    return (
      list.find((v) => v.default && /^en/i.test(v.lang)) ??
      list.find((v) => v.localService && /^en[-_]US/i.test(v.lang)) ??
      list.find((v) => /^en/i.test(v.lang)) ??
      list[0]
    );
  }

  /**
   * Toggles the master announcer from a TopBar button click. If the announcer was auto-enabled on
   * page load in Demo mode and browser autoplay blocked speech (`error: "not-allowed"`) before any
   * user gesture occurred, the first click wakes and announces `"Announcer on"` instead of muting.
   */
  public toggleEnabledFromGesture(): void {
    this.claimAudioLeadership(true);
    if (this.prefs.enabled && this.blockedByAutoplay) {
      this.blockedByAutoplay = false;
      this.update({ enabled: true });
      if (!getAndroidBridge() || isPiperVoiceURI(this.activeVoiceURI())) {
        this.wakeAudio();
      }
      this.say("Announcer on", true);
      return;
    }
    this.update({ enabled: !this.prefs.enabled });
  }

  /** Enabling must happen from a click the first time (browser autoplay policy). */
  public update(next: Partial<AnnouncerPrefs>): void {
    if (next.enabled !== undefined) {
      this.claimAudioLeadership(true);
    }
    const wasEnabled = this.prefs.enabled;
    const wasVoiceURI = this.prefs.voiceURI;
    if (next.enabled !== undefined) {
      this.blockedByAutoplay = false;
    }
    const wasQualLapCallouts = this.prefs.qualifierLapCallouts;
    const wasRaceLapCallouts = this.prefs.raceLapCallouts;
    const merged: AnnouncerPrefs = { ...this.prefs, ...next };
    if (next.voiceURI !== undefined && next.voiceExplicit === undefined) {
      merged.voiceExplicit = true;
    }
    this.prefs = sanitizePrefs(merged);
    if (next.voiceURI !== undefined && this.prefs.voiceURI !== wasVoiceURI) {
      this.clear();
    }
    this.persistPrefs();
    const liveHit = this.getLiveRunningRaceHeatContext();
    if (liveHit) {
      const isQual = isQualifierStageFormat(resolveHeatStageFormat(liveHit.heat, liveHit.race));
      const turnedOff = isQual
        ? wasQualLapCallouts && !this.prefs.qualifierLapCallouts
        : wasRaceLapCallouts && !this.prefs.raceLapCallouts;
      if (turnedOff) {
        this.queue = this.queue.filter((item) => item.slotIndex === undefined);
      }
    }
    if (next.keepScreenAwake !== undefined) {
      setWakeLockEnabled(this.prefs.keepScreenAwake !== false);
    }
    const activeURI = this.activeVoiceURI();
    if (isPiperVoiceURI(activeURI) && (this.prefs.enabled || next.voiceURI !== undefined)) {
      void this.piper
        .preloadVoice(activeURI)
        .then(() => this.warmActivePilotNames())
        .catch(() => undefined);
    }
    this.warmActivePilotNames();
    if (!wasEnabled && this.prefs.enabled) {
      if (!getAndroidBridge() || isPiperVoiceURI(activeURI)) {
        this.wakeAudio();
      }
      this.say("Announcer on", true, true);
    }
    if (wasEnabled && !this.prefs.enabled) {
      this.unbindGestureUnlock?.();
      this.say("Announcer off", true, true);
    }
    this.resetIdleTimer();
    this.notify();
  }

  public subscribe(fn: () => void): () => void {
    this.listeners.add(fn);
    return () => this.listeners.delete(fn);
  }

  public stop(): void {
    this.stopped = true;
    this.releaseAudioLeadership();
    this.prefs.enabled = false;
    this.unbindGestureUnlock?.();
    window.clearTimeout(this.folaAutoTimer);
    this.folaAutoTimer = 0;
    window.clearInterval(this.voicePollTimer);
    this.voicePollTimer = 0;
    window.clearTimeout(this.idleTimer);
    this.idleTimer = 0;
    window.clearTimeout(this.timingConnTimer);
    this.timingConnTimer = 0;
    this.timingConnArmed = false;
    while (this.unsubscribers.length > 0) {
      const unsub = this.unsubscribers.pop();
      try {
        unsub?.();
      } catch {
        // ignore unsubscribe errors
      }
    }
    this.clear();
    this.holdUntil = 0;
  }

  /**
   * Seeds the baseline timing hardware connection state after initial app boot / port restore
   * so already-connected hardware on page load does not trigger a spurious callout, while any
   * subsequent connect or disconnect announces "Timing system connected" / "Timing system disconnected".
   */
  public armTimingConnectionAnnouncements(): void {
    window.clearTimeout(this.timingConnTimer);
    this.timingConnTimer = 0;
    this.timingConnReseedUntilMs = 0;
    this.lastSimMode = this.store.simulatorRunning;
    this.lastTimingHwMode = this.store.timingHardwareMode;
    const st = this.evaluateTimingSystemState();
    this.lastTimingConnected = st === "pending" ? null : st === "connected";
    this.timingConnArmed = true;
    if (st === "pending") {
      this.scheduleTimingConnCheck();
    }
  }

  private evaluateTimingSystemState(): "connected" | "disconnected" | "pending" {
    if (isServerDisconnectedLockout()) {
      return "disconnected";
    }
    const hwMode = this.store.timingHardwareMode;
    if (hwMode === "rotorhazard" || hwMode === "rotorhazard_usb") {
      return sharedRHLink.snapshots(this.store).some((s) => s.connected)
        ? "connected"
        : "disconnected";
    }
    if (hwMode === "fpvgate" || hwMode === "fpvgate_usbnet" || hwMode === "fpvgate_usb") {
      return sharedFPVGateLink.snapshots(this.store).some((s) => s.connected)
        ? "connected"
        : "disconnected";
    }
    if (hwMode === "laprf" || hwMode === "laprf_usb") {
      return sharedLapRFLink.snapshots(this.store).some((s) => s.connected)
        ? "connected"
        : "disconnected";
    }
    const hasReadySlaprf = usbPool.slots.some((c) => {
      if (!c.connected || c.isOtherDevice || c.lastStatus?.emergencyMode) {
        return false;
      }
      const s = c.lastStatus;
      const cfg = c.lastConfig;
      return Boolean(
        s?.role === 1 || s?.role === 2 || cfg?.role === "hub" || cfg?.role === "spoke"
      );
    });
    if (hasReadySlaprf) {
      return "connected";
    }
    const hasProbingSlot = usbPool.slots.some(
      (c) =>
        c.connected &&
        !c.isOtherDevice &&
        !c.lastStatus?.emergencyMode &&
        !c.lastStatus &&
        !c.lastConfig
    );
    return hasProbingSlot ? "pending" : "disconnected";
  }

  private silenceTimingConnForModeSwitch(): void {
    window.clearTimeout(this.timingConnTimer);
    this.timingConnTimer = 0;
    this.lastTimingConnected = null;
    this.timingConnReseedUntilMs = Date.now() + 750;
    if (this.timingConnArmed && !this.unloading) {
      this.timingConnTimer = window.setTimeout(() => {
        this.timingConnTimer = 0;
        this.flushTimingConnCheck();
      }, 760);
    }
  }

  private scheduleTimingConnCheck(): void {
    if (!this.timingConnArmed || this.unloading) return;
    window.clearTimeout(this.timingConnTimer);
    const now = Date.now();
    const delayMs =
      this.timingConnReseedUntilMs > now
        ? Math.max(80, this.timingConnReseedUntilMs - now + 10)
        : 80;
    this.timingConnTimer = window.setTimeout(() => {
      this.timingConnTimer = 0;
      this.flushTimingConnCheck();
    }, delayMs);
  }

  private flushTimingConnCheck(): void {
    if (!this.timingConnArmed || this.unloading) return;
    const now = Date.now();
    if (this.timingConnReseedUntilMs > now) {
      this.scheduleTimingConnCheck();
      return;
    }
    const st = this.evaluateTimingSystemState();
    if (st === "pending") {
      this.timingConnTimer = window.setTimeout(() => {
        this.timingConnTimer = 0;
        this.flushTimingConnCheck();
      }, 90);
      return;
    }
    const cur = st === "connected";
    if (this.lastTimingConnected === null) {
      this.lastTimingConnected = cur;
      return;
    }
    if (cur === this.lastTimingConnected) {
      return;
    }
    this.lastTimingConnected = cur;
    if (!this.prefs.enabled || !this.isPassiveAudioLeader()) {
      return;
    }
    this.queue = this.queue.filter(
      (item) =>
        item.text !== "Timing system connected" && item.text !== "Timing system disconnected"
    );
    this.say(cur ? "Timing system connected" : "Timing system disconnected");
  }

  /** Restores the voice, speed, volume, and sample phrase to system defaults without changing the on/off toggle. */
  public resetVoiceDefaults(): void {
    this.update({
      voiceURI:
        this.piper.isVoiceLoaded(DEFAULT_PIPER_VOICE_URI) ||
        this.piper.isVoiceCached(DEFAULT_PIPER_VOICE_URI)
          ? DEFAULT_PIPER_VOICE_URI
          : PREFERRED_DEFAULT_VOICE,
      voiceExplicit: false,
      rate: 1.0,
      volume: 1.0,
      testPhrase: "",
    });
    this.scheduleBackgroundFolaUpgrade();
  }

  /** Reloads announcer preferences from `localStorage` (used after JSON import or wipe). */
  public reloadPrefs(): void {
    this.prefs = loadPrefs();
    setWakeLockEnabled(this.prefs.keepScreenAwake !== false);
    if (this.prefs.enabled) {
      this.bindGestureAudioUnlock();
    } else {
      this.clear();
      this.sleepAudio();
    }
    this.silenceTimingConnForModeSwitch();
    this.resetIdleTimer();
    this.notify();
  }

  public defaultTestPhrase(): string {
    const mewo = this.store.enabledPilots.find((p) => p.callsign === "MeWo");
    const pilot = mewo ?? this.store.enabledPilots[0];
    return lapCallout(pilot?.callsign ?? "MeWo", 14.08, pilot?.phoneticName);
  }

  public test(customPhrase?: string): void {
    this.claimAudioLeadership(true);
    this.wakeAudio();
    if (customPhrase !== undefined) {
      this.prefs = { ...this.prefs, testPhrase: customPhrase };
      localStorage.setItem(STORAGE_KEY, JSON.stringify(this.prefs));
    }
    const raw = (customPhrase ?? this.prefs.testPhrase ?? "").trim();
    this.say(raw || this.defaultTestPhrase(), true, true);
  }

  /** Speaks a controller message aloud immediately on explicit user click (waking audio & bypassing mute). */
  public speakImmediate(phrase: string): void {
    const clean = (phrase ?? "").trim();
    if (!clean) return;
    this.claimAudioLeadership(true);
    this.wakeAudio();
    this.say(clean, true, true);
  }

  /** Returns true when spoken lap-time callouts are currently active for the given stage format. */
  public isLapCalloutsActiveForStage(stageFormat?: string): boolean {
    if (!this.prefs.enabled) return false;
    return isQualifierStageFormat(stageFormat)
      ? this.prefs.qualifierLapCallouts !== false
      : Boolean(this.prefs.raceLapCallouts);
  }

  /** Toggles spoken lap-time callouts for the given stage format when the master announcer is enabled. */
  public toggleLapCalloutsForStage(stageFormat?: string): void {
    if (!this.prefs.enabled) {
      return;
    }
    this.claimAudioLeadership(true);
    const isQual = isQualifierStageFormat(stageFormat);
    const nextOn = isQual
      ? !(this.prefs.qualifierLapCallouts !== false)
      : !this.prefs.raceLapCallouts;
    if (isQual) {
      this.update({ qualifierLapCallouts: nextOn });
    } else {
      this.update({ raceLapCallouts: nextOn });
    }
    this.wakeAudio();
    this.say(nextOn ? "Lap timing announcements on" : "Lap timing announcements off", true);
  }

  private getLiveRunningRaceHeatContext() {
    if (Boolean(this.store.practiceState?.activeSessionId)) {
      return null;
    }
    const rs = this.store.raceState;
    if (
      rs &&
      rs.lifecycle !== "paused" &&
      rs.lifecycle !== "completed" &&
      rs.lifecycle !== "scrapped"
    ) {
      const heat = this.store.activeRaceHeat;
      if (heat && (heat.state === "countdown" || heat.state === "running")) {
        return { heat, race: rs };
      }
      const anyLive = rs.heats.find(
        (h) => h.state === "countdown" || h.state === "running"
      );
      if (anyLive) {
        return { heat: anyLive, race: rs };
      }
    }
    const ongoing = this.store.ongoingRace;
    if (
      ongoing &&
      ongoing.lifecycle !== "paused" &&
      ongoing.lifecycle !== "completed" &&
      ongoing.lifecycle !== "scrapped"
    ) {
      const ongoingHeat = ongoing.heats.find(
        (h) => h.state === "countdown" || h.state === "running"
      );
      if (ongoingHeat) {
        return { heat: ongoingHeat, race: ongoing };
      }
    }
    return null;
  }

  private onLap(lap: LapRecord): void {
    this.syncScopeResetIfNeeded();
    this.lastStartPassTsUs.delete(lap.slotIndex);

    const scopedStore = this.getActiveCrossingScopeStore();
    const startGate =
      scopedStore.nodes.find((n) => n.role === "START_FINISH") ?? scopedStore.nodes[0];
    const eff = startGate
      ? pilotGateRulesAt(scopedStore, startGate.gateId, lap.slotIndex)
      : scopedStore.rules;
    const minLapUs = Math.max(
      1_000_000,
      Math.round(((eff.minLapSec ?? 0) > 0 ? eff.minLapSec : 0) * 1_000_000)
    );
    const prevLap = this.lastAnnouncedLapBySlot.get(lap.slotIndex);
    const isSupersededSameLap =
      prevLap !== undefined &&
      prevLap.lapNumber === lap.lapNumber &&
      lap.completedAtUs > 0 &&
      prevLap.completedAtUs > 0 &&
      lap.completedAtUs + 1_000_000 >= prevLap.completedAtUs &&
      lap.completedAtUs - prevLap.completedAtUs < minLapUs;
    this.lastAnnouncedLapBySlot.set(lap.slotIndex, {
      lapNumber: lap.lapNumber,
      completedAtUs: lap.completedAtUs,
    });
    if (!this.isPassiveAudioLeader()) {
      return;
    }

    const liveHit = this.getLiveRunningRaceHeatContext();
    if (liveHit) {
      const { heat: liveHeat, race: liveRace } = liveHit;
      // During an active race heat, strictly handle crossings for pilots racing in that heat.
      const seat = liveHeat.seats.find(
        (s) => s.pilotSlotIndex === lap.slotIndex && s.status !== "dns" && s.status !== "dq"
      );
      if (!seat) return;
      if (!this.prefs.enabled) return;
      if (!isSupersededSameLap && !eff.beepOnCross) {
        this.playGatePassBeep(lap.slotIndex);
      }
      const stageFmt = resolveHeatStageFormat(liveHeat, liveRace);
      const allowLapCallout = isQualifierStageFormat(stageFmt)
        ? this.prefs.qualifierLapCallouts !== false
        : Boolean(this.prefs.raceLapCallouts);
      if (!allowLapCallout) return;
    }
    const pilot = this.store.pilot(lap.slotIndex);
    const callsign = pilot?.callsign ?? lap.callsign;
    const phrase = lapCallout(callsign, lap.lapTimeSec, pilot?.phoneticName);
    if (isSupersededSameLap) {
      // If the superseded lap callout is still queued, update it in place; otherwise avoid repeating.
      const queued = this.queue.find((item) => item.slotIndex === lap.slotIndex);
      if (queued) {
        queued.text = phrase;
      }
      return;
    }
    this.say(phrase, false, false, lap.slotIndex);
  }

  private beepConfigDirty = true;
  private lastBeepScopeResetKey = "";
  private cachedBeepScope: {
    active: boolean;
    scopedStore: AppStore;
    gatesByFrameTimerId: Map<
      number,
      {
        gateId: number;
        beepMode: "enter" | "peak" | "exit";
        minCrossingSec: number;
        pilots: Array<{
          slotIndex: number;
          rssiIdx: number;
          enterDbm: number;
          exitDbm: number;
          minLapUs: number;
        }>;
      }
    >;
  } | null = null;
  private readonly crossingBeepWallMs = new Map<string, number>();
  private readonly crossingBeepTsUs = new Map<string, number>();
  private readonly lastStartPassTsUs = new Map<number, number>();
  private readonly lastAnnouncedLapBySlot = new Map<
    number,
    { lapNumber: number; completedAtUs: number }
  >();
  private readonly telemetryBeepStates = new Map<
    string,
    {
      inGate: boolean;
      peakBeepFired: boolean;
      beepFiredSinceExit: boolean;
      awaitingRearm: boolean;
      enterTsUs: number;
      aboveEnterUs: number;
      aboveEnterAreaDbSec: number;
      peakRssi: number;
      peakTsUs: number;
      prevRssi: number;
      fallingStreak: number;
      lastExitUs: number;
      lastSampleTsUs: number;
      lastBeepTsUs: number;
      lastBeepMode: "enter" | "peak" | "exit" | "";
      lastAudioWallMs: number;
    }
  >();

  private clearCrossingAndStartLocks(): void {
    this.telemetryBeepStates.clear();
    this.crossingBeepWallMs.clear();
    this.crossingBeepTsUs.clear();
    this.lastStartPassTsUs.clear();
    this.lastAnnouncedLapBySlot.clear();
  }

  private syncScopeResetIfNeeded(): void {
    const detTag = isAiDetectorActive(this.store) ? "ai" : "cl";
    const liveHit = this.getLiveRunningRaceHeatContext();
    let scopeKey: string;
    if (liveHit) {
      let heatCrossCount = 0;
      for (const s of liveHit.heat.seats) {
        heatCrossCount += (s.crossings?.length ?? 0) + (s.splitCrossings?.length ?? 0);
      }
      scopeKey = `${detTag}:race:${liveHit.race.raceId}:${liveHit.heat.id}:${liveHit.heat.state}:${heatCrossCount === 0 ? "0" : "1"}`;
    } else {
      const pracSess = this.store.activePracticeSession ?? this.store.selectedPracticeSession;
      if (pracSess) {
        const empty = (pracSess.crossings?.length ?? 0) === 0 && (pracSess.laps?.length ?? 0) === 0;
        scopeKey = `${detTag}:prac:${pracSess.sessionId}:${empty ? "0" : "1"}`;
      } else {
        const empty = this.store.crossings.length === 0 && this.store.laps.length === 0;
        scopeKey = `${detTag}:global:${empty ? "0" : "1"}`;
      }
    }
    if (this.lastBeepScopeResetKey && this.lastBeepScopeResetKey !== scopeKey) {
      // Clear per-pilot minLap/start-pass lockouts whenever switching sessions/heats or clearing laps.
      const prevPrefix = this.lastBeepScopeResetKey.slice(0, -2);
      const nextPrefix = scopeKey.slice(0, -2);
      if (prevPrefix !== nextPrefix || scopeKey.endsWith(":0")) {
        this.clearCrossingAndStartLocks();
      }
    }
    this.lastBeepScopeResetKey = scopeKey;
  }

  private static isLockedByMinLap(lastTsUs: number, candidateTsUs: number, minLapUs: number): boolean {
    if (lastTsUs <= 0 || candidateTsUs <= 0 || minLapUs <= 0) return false;
    // Allow immediate recovery if the hardware/engine monotonic clock restarted backwards.
    if (candidateTsUs + 1_000_000 < lastTsUs) return false;
    return candidateTsUs - lastTsUs < minLapUs;
  }

  /**
   * Resolves the active scoped `AppStore` view (running race heat or active/selected practice session)
   * so `beepMode` inheritance and gate tones always match the active track.
   */
  private getActiveCrossingScopeStore(): AppStore {
    const liveHit = this.getLiveRunningRaceHeatContext();
    if (liveHit) {
      return this.store.forRaceWorkspace(() => liveHit.race);
    }
    const pracSess = this.store.activePracticeSession ?? this.store.selectedPracticeSession;
    if (pracSess) {
      return this.store.forPracticeTrackEditor(() => pracSess);
    }
    return this.store;
  }

  private resolveBeepScope() {
    this.syncScopeResetIfNeeded();
    if (!this.beepConfigDirty && this.cachedBeepScope) {
      return this.cachedBeepScope;
    }
    this.beepConfigDirty = false;
    const scopedStore = this.getActiveCrossingScopeStore();
    const gatesByFrameTimerId = new Map<
      number,
      {
        gateId: number;
        beepMode: "enter" | "peak" | "exit";
        minCrossingSec: number;
        pilots: Array<{
          slotIndex: number;
          rssiIdx: number;
          enterDbm: number;
          exitDbm: number;
          minLapUs: number;
        }>;
      }
    >();

    // In Simulator mode, mute telemetry beeps when "Timing off" (!raceArmed). On real hardware,
    // keep crossing beeps active during Practice walk-tests whenever beepMode is enabled.
    const liveHit = this.getLiveRunningRaceHeatContext();
    if (!liveHit && this.store.simulatorRunning && !this.store.raceArmed) {
      this.cachedBeepScope = { active: false, scopedStore, gatesByFrameTimerId };
      return this.cachedBeepScope;
    }
    if (!hasAnyBeepOnCrossConfigured(scopedStore)) {
      this.cachedBeepScope = { active: false, scopedStore, gatesByFrameTimerId };
      return this.cachedBeepScope;
    }

    let allowedSlots: Set<number> | null = null;
    if (liveHit) {
      allowedSlots = new Set(
        liveHit.heat.seats
          .filter((s) => s.pilotSlotIndex > 0 && s.status !== "dns" && s.status !== "dq")
          .map((s) => s.pilotSlotIndex)
      );
    } else {
      const pracSess = this.store.activePracticeSession ?? this.store.selectedPracticeSession;
      if (pracSess && pracSess.pilots.length > 0) {
        allowedSlots = new Set(
          pracSess.pilots.filter((p) => (p.channel ?? 0) > 0).map((p) => p.slotIndex)
        );
      }
    }

    const basePilots = this.store.pilots;
    for (const node of scopedStore.nodes) {
      const eff = gateRulesAt(scopedStore, node.gateId);
      const mode = resolveCrossingBeepMode(eff.beepMode, eff.beepOnCross);
      if (mode === "off") continue;
      const pilots: Array<{
        slotIndex: number;
        rssiIdx: number;
        enterDbm: number;
        exitDbm: number;
        minLapUs: number;
      }> = [];
      for (let i = 0; i < basePilots.length; i++) {
        const p = basePilots[i];
        if (allowedSlots ? !allowedSlots.has(p.slotIndex) : !p.enabled || p.channel <= 0) {
          continue;
        }
        const enterDbm = enterThresholdAt(scopedStore, node.gateId, p.slotIndex).dbm;
        const exitDbm = exitThresholdAt(scopedStore, node.gateId, p.slotIndex).dbm;
        const pilotEff = pilotGateRulesAt(scopedStore, node.gateId, p.slotIndex);
        const minLapUs = Math.max(
          250_000,
          Math.round((pilotEff.minLapSec > 0 ? pilotEff.minLapSec : 0) * 1_000_000)
        );
        pilots.push({ slotIndex: p.slotIndex, rssiIdx: i, enterDbm, exitDbm, minLapUs });
      }
      if (pilots.length === 0) continue;
      const minCrossingSec = eff.minCrossingSec > 0 ? eff.minCrossingSec : 0.12;
      const entry = { gateId: node.gateId, beepMode: mode, minCrossingSec, pilots };
      gatesByFrameTimerId.set(node.gateId, entry);
      if (node.assignedTimerId && !gatesByFrameTimerId.has(node.assignedTimerId)) {
        gatesByFrameTimerId.set(node.assignedTimerId, entry);
      }
    }

    this.cachedBeepScope = {
      active: gatesByFrameTimerId.size > 0,
      scopedStore,
      gatesByFrameTimerId,
    };
    return this.cachedBeepScope;
  }

  /**
   * Real-time zero-latency gate crossing sonification on incoming C1-smoothed telemetry frames:
   * - `"enter"`: single beep the instant RSSI crosses above `enterThreshold`.
   * - `"peak"`: single beep right as the RSSI crest turns the corner over the gate and begins dropping away.
   * - `"exit"`: single beep the instant RSSI drops below `exitThreshold`.
   * Enforces strict once-per-gate-arming hysteresis (must drop to `exitThreshold` before re-arming
   * after a beep) and suppresses any repeat beep on the same `(gateId, slotIndex)` inside `minLapSec`.
   */
  private onTelemetryBeep(frame: TimerTelemetryFrame): void {
    if (!this.isPassiveAudioLeader()) {
      return;
    }
    // In AI detector mode (on real hardware), `enterDbm`/`exitDbm` Classic thresholds are inactive;
    // let authoritative AI `GateCrossingEvent`s (`onCrossingBeep`) drive 100% of crossing beeps so
    // passes peaking near/below Classic `enterDbm + 4.2 dB` (e.g. -55..-65 dBm on 25mW) never go silent!
    if (isAiDetectorActive(this.store)) {
      return;
    }
    const cfg = this.resolveBeepScope();
    if (!cfg.active) return;
    const gateCfg = cfg.gatesByFrameTimerId.get(frame.timerId);
    if (!gateCfg) return;

    const tsUs = frame.timestampUs;
    const nowMs = typeof performance !== "undefined" ? performance.now() : Date.now();
    const vol = this.prefs.volume > 0 ? this.prefs.volume : 0.9;

    for (let i = 0; i < gateCfg.pilots.length; i++) {
      const p = gateCfg.pilots[i];
      const s = frame.rssi[p.rssiIdx];
      const key = `${gateCfg.gateId}:${p.slotIndex}`;
      let st = this.telemetryBeepStates.get(key);
      if (!st) {
        st = {
          inGate: false,
          peakBeepFired: false,
          beepFiredSinceExit: false,
          awaitingRearm: false,
          enterTsUs: 0,
          aboveEnterUs: 0,
          aboveEnterAreaDbSec: 0,
          peakRssi: -127,
          peakTsUs: 0,
          prevRssi: -127,
          fallingStreak: 0,
          lastExitUs: 0,
          lastSampleTsUs: 0,
          lastBeepTsUs: 0,
          lastBeepMode: gateCfg.beepMode,
          lastAudioWallMs: 0,
        };
        this.telemetryBeepStates.set(key, st);
      } else if (st.lastBeepMode !== gateCfg.beepMode) {
        // User changed beepMode in Timing Rules: clear minLap cooldown so bench walk-tests sound immediately.
        st.lastBeepMode = gateCfg.beepMode;
        st.lastBeepTsUs = 0;
        st.beepFiredSinceExit = false;
        this.crossingBeepTsUs.delete(key);
      }

      if (s === undefined || s <= -120) {
        st.inGate = false;
        st.peakBeepFired = false;
        st.beepFiredSinceExit = false;
        st.awaitingRearm = false;
        continue;
      }
      if (
        st.lastSampleTsUs > 0 &&
        (tsUs < st.lastSampleTsUs || tsUs - st.lastSampleTsUs > 350_000)
      ) {
        if (tsUs + 1_000_000 < st.lastSampleTsUs) {
          st.lastBeepTsUs = 0;
          this.crossingBeepTsUs.delete(key);
        }
        st.inGate = false;
        st.peakBeepFired = false;
        st.beepFiredSinceExit = false;
        st.awaitingRearm = false;
      }
      const dtUs =
        st.lastSampleTsUs > 0 && tsUs > st.lastSampleTsUs
          ? Math.min(tsUs - st.lastSampleTsUs, 120_000)
          : 0;
      st.lastSampleTsUs = tsUs;

      const enterDbm = p.enterDbm;
      const effExit =
        p.exitDbm === 0 || p.exitDbm > enterDbm - 2 ? enterDbm - 2 : p.exitDbm;

      if (s <= effExit) {
        st.beepFiredSinceExit = false;
      }

      if (!st.inGate) {
        if (st.awaitingRearm) {
          // Once a beep has already sounded during this presence, require a full drop below `effExit`
          // before re-arming; only un-beeped shallow approach ripples may re-arm mid-valley.
          const rearmed = st.beepFiredSinceExit
            ? s <= effExit
            : s <= effExit ||
              (s <= enterDbm - 3 && tsUs >= st.lastExitUs + 600_000) ||
              (s < enterDbm && tsUs >= st.lastExitUs + 2_500_000);
          if (!rearmed) continue;
          st.awaitingRearm = false;
        }
        const lockedOut = st.lastExitUs > 0 && tsUs <= st.lastExitUs + 250_000;
        if (s >= enterDbm && !lockedOut) {
          st.inGate = true;
          st.peakBeepFired = false;
          st.enterTsUs = tsUs;
          st.aboveEnterUs = 0;
          st.aboveEnterAreaDbSec = 0;
          st.peakRssi = s;
          st.peakTsUs = tsUs;
          st.prevRssi = s;
          st.fallingStreak = 0;
          if (
            gateCfg.beepMode === "enter" &&
            !st.beepFiredSinceExit &&
            !Announcer.isLockedByMinLap(st.lastBeepTsUs, tsUs, p.minLapUs)
          ) {
            st.beepFiredSinceExit = true;
            st.lastBeepTsUs = tsUs;
            this.crossingBeepTsUs.set(key, tsUs);
            st.lastAudioWallMs = nowMs;
            playShortCrossingBeep(cfg.scopedStore, gateCfg.gateId, vol);
          }
        }
        continue;
      }

      if (dtUs > 0) {
        if (s >= enterDbm) {
          st.aboveEnterUs += dtUs;
        }
        if (s > enterDbm || st.prevRssi > enterDbm) {
          const h0 = Math.max(0, st.prevRssi - enterDbm);
          const h1 = Math.max(0, s - enterDbm);
          st.aboveEnterAreaDbSec += 0.5 * (h0 + h1) * (dtUs / 1_000_000);
        }
      }

      if (s >= st.peakRssi) {
        st.peakRssi = s;
        st.peakTsUs = tsUs;
        st.fallingStreak = 0;
      } else if (s <= st.prevRssi - 0.05) {
        st.fallingStreak++;
      } else if (s > st.prevRssi + 0.2) {
        st.fallingStreak = 0;
      }
      st.prevRssi = s;

      const minCrossSec = gateCfg.minCrossingSec;
      const hasGenuinePassEnergy =
        (st.peakRssi >= enterDbm + 4.2 &&
          st.aboveEnterUs >= Math.max(80_000, minCrossSec * 650_000)) ||
        (st.aboveEnterUs >= Math.max(120_000, minCrossSec * 1_000_000) &&
          st.aboveEnterAreaDbSec >= Math.max(0.18, minCrossSec * 1.5));

      // In "peak" mode, trigger right as the genuine pass crest turns the corner over the gate and starts dropping away.
      if (gateCfg.beepMode === "peak" && !st.peakBeepFired && !st.beepFiredSinceExit && hasGenuinePassEnergy) {
        const riseAboveEnter = Math.max(0, st.peakRssi - enterDbm);
        const peakDropDb = Math.min(2.2, Math.max(1.2, riseAboveEnter * 0.28));
        const droppedFromPeak = st.peakRssi - s;
        const confirmedFall = st.fallingStreak >= 2 || tsUs - st.peakTsUs >= 35_000;
        if (droppedFromPeak >= peakDropDb && confirmedFall) {
          st.peakBeepFired = true;
          if (!Announcer.isLockedByMinLap(st.lastBeepTsUs, st.peakTsUs, p.minLapUs)) {
            st.beepFiredSinceExit = true;
            st.lastBeepTsUs = st.peakTsUs;
            this.crossingBeepTsUs.set(key, st.peakTsUs);
            st.lastAudioWallMs = nowMs;
            playShortCrossingBeep(cfg.scopedStore, gateCfg.gateId, vol);
          }
        }
      }

      const exitedBelow = s <= effExit;
      const exitedValley =
        !exitedBelow &&
        !st.beepFiredSinceExit &&
        s <= enterDbm - 3 &&
        st.peakRssi - s >= 10 &&
        tsUs >= st.peakTsUs + 500_000;
      if (exitedBelow || exitedValley) {
        const hadBeepBeforeExit = st.beepFiredSinceExit;
        st.inGate = false;
        st.lastExitUs = tsUs;
        st.awaitingRearm = !exitedBelow;
        const exitRefTsUs = st.peakTsUs > 0 ? st.peakTsUs : tsUs;
        if (
          gateCfg.beepMode === "exit" &&
          !hadBeepBeforeExit &&
          !Announcer.isLockedByMinLap(st.lastBeepTsUs, exitRefTsUs, p.minLapUs)
        ) {
          st.lastBeepTsUs = exitRefTsUs;
          this.crossingBeepTsUs.set(key, exitRefTsUs);
          st.lastAudioWallMs = nowMs;
          playShortCrossingBeep(cfg.scopedStore, gateCfg.gateId, vol);
        } else if (
          gateCfg.beepMode === "peak" &&
          !st.peakBeepFired &&
          !hadBeepBeforeExit &&
          hasGenuinePassEnergy
        ) {
          st.peakBeepFired = true;
          if (!Announcer.isLockedByMinLap(st.lastBeepTsUs, exitRefTsUs, p.minLapUs)) {
            st.lastBeepTsUs = exitRefTsUs;
            this.crossingBeepTsUs.set(key, exitRefTsUs);
            st.lastAudioWallMs = nowMs;
            playShortCrossingBeep(cfg.scopedStore, gateCfg.gateId, vol);
          }
        }
        if (exitedBelow) {
          st.beepFiredSinceExit = false;
        }
      } else if (tsUs - st.enterTsUs > 8_000_000) {
        if (
          !st.beepFiredSinceExit &&
          st.peakRssi >= enterDbm + 3 &&
          s <= enterDbm - 2 &&
          st.peakRssi - s >= 6
        ) {
          st.inGate = false;
          st.lastExitUs = tsUs;
          st.awaitingRearm = true;
          const exitRefTsUs = st.peakTsUs > 0 ? st.peakTsUs : tsUs;
          if (
            gateCfg.beepMode === "exit" &&
            !Announcer.isLockedByMinLap(st.lastBeepTsUs, exitRefTsUs, p.minLapUs)
          ) {
            st.beepFiredSinceExit = true;
            st.lastBeepTsUs = exitRefTsUs;
            this.crossingBeepTsUs.set(key, exitRefTsUs);
            st.lastAudioWallMs = nowMs;
            playShortCrossingBeep(cfg.scopedStore, gateCfg.gateId, vol);
          }
        } else if (!st.beepFiredSinceExit) {
          st.inGate = false;
        }
      }
    }
  }

  /**
   * Authoritative crossing beep for AI detector mode and pass-only external hardware (e.g. LapRF 8-Way
   * or RotorHazard), plus safety fallback when Classic client-side telemetry did not already sound.
   */
  private onCrossingBeep(ev: GateCrossingEvent): void {
    if (ev.invalidReason || !this.isPassiveAudioLeader()) return;
    this.syncScopeResetIfNeeded();
    const scopedStore = this.getActiveCrossingScopeStore();
    const eff = pilotGateRulesAt(scopedStore, ev.gateId, ev.slotIndex);
    if (!eff.beepOnCross || eff.beepMode === "off") return;
    const nowMs = typeof performance !== "undefined" ? performance.now() : Date.now();
    const key = `${ev.gateId}:${ev.slotIndex}`;
    const minLapUs = Math.max(
      450_000,
      Math.round((eff.minLapSec > 0 ? eff.minLapSec : 0) * 1_000_000)
    );
    const lastCrossWall = this.crossingBeepWallMs.get(key) ?? -1e9;
    if (nowMs - lastCrossWall < 450) {
      return;
    }
    const st = this.telemetryBeepStates.get(key);
    const prevBeepTsUs = Math.max(
      this.crossingBeepTsUs.get(key) ?? 0,
      st?.lastBeepTsUs ?? 0
    );
    if (ev.timestampUs > 0 && Announcer.isLockedByMinLap(prevBeepTsUs, ev.timestampUs, minLapUs)) {
      return;
    }
    const isAiMode = isAiDetectorActive(this.store);
    if (!isAiMode) {
      if (st && (st.peakBeepFired || (st.lastAudioWallMs > 0 && nowMs - st.lastAudioWallMs < 3000))) {
        return;
      }
      if (st) {
        st.peakBeepFired = true;
        st.beepFiredSinceExit = true;
        if (ev.timestampUs > 0) {
          st.lastBeepTsUs = ev.timestampUs;
        }
        st.lastAudioWallMs = nowMs;
      }
    }
    const liveHit = this.getLiveRunningRaceHeatContext();
    if (liveHit) {
      const inHeat = liveHit.heat.seats.some(
        (s) => s.pilotSlotIndex === ev.slotIndex && s.status !== "dns" && s.status !== "dq"
      );
      if (!inHeat) return;
    }
    this.crossingBeepWallMs.set(key, nowMs);
    if (ev.timestampUs > 0) {
      this.crossingBeepTsUs.set(key, ev.timestampUs);
    }
    const vol = this.prefs.volume > 0 ? this.prefs.volume : 0.9;
    playShortCrossingBeep(scopedStore, ev.gateId, vol);
  }

  /**
   * When a pilot crosses the Start/Finish gate with no previous start pass to compare against
   * (initial holeshot or first pass after reset/timeout), call out just their name in practice,
   * or play an instant gate-pass confirmation beep during a live race heat.
   * Deduplicates within `minLapSec` so a dual-peak / pre-start takeoff bump superseded by the
   * stronger takeoff pass `< minLapSec` later never announces the pilot's name twice.
   */
  private onStartPass(ev: GateCrossingEvent): void {
    this.syncScopeResetIfNeeded();
    const scopedStore = this.getActiveCrossingScopeStore();
    const eff = pilotGateRulesAt(scopedStore, ev.gateId, ev.slotIndex);
    const minLapUs = Math.max(
      1_000_000,
      Math.round((eff.minLapSec > 0 ? eff.minLapSec : 0) * 1_000_000)
    );
    const prevStartUs = this.lastStartPassTsUs.get(ev.slotIndex) ?? 0;
    if (ev.timestampUs > 0 && Announcer.isLockedByMinLap(prevStartUs, ev.timestampUs, minLapUs)) {
      // Anchor to the superseded start timestamp while suppressing the duplicate name callout.
      this.lastStartPassTsUs.set(ev.slotIndex, ev.timestampUs);
      return;
    }
    if (ev.timestampUs > 0) {
      this.lastStartPassTsUs.set(ev.slotIndex, ev.timestampUs);
    }
    if (!this.isPassiveAudioLeader()) {
      return;
    }

    const liveHit = this.getLiveRunningRaceHeatContext();
    if (liveHit) {
      if (!this.prefs.enabled) return;
      // Avoid double-beeping if `beepOnCross` already played the high-priority synthetic beep.
      if (eff.beepOnCross) return;
      const inHeat = liveHit.heat.seats.some(
        (s) => s.pilotSlotIndex === ev.slotIndex && s.status !== "dns" && s.status !== "dq"
      );
      if (inHeat) {
        this.playGatePassBeep(ev.slotIndex);
      }
      return;
    }
    const pilot = this.store.pilot(ev.slotIndex);
    const callsign = pilot?.callsign ?? ev.callsign;
    this.say(spokenName(callsign, pilot?.phoneticName), false, false, ev.slotIndex);
  }

  private onRaceAnnouncement(ann: RaceAnnouncement): void {
    if (!this.prefs.enabled || !this.isPassiveAudioLeader()) return;
    const pilot = ann.slotIndex ? this.store.pilot(ann.slotIndex) : undefined;
    const name = ann.callsign ? spokenName(ann.callsign, pilot?.phoneticName) : "";
    switch (ann.kind) {
      case "countdown_start":
        this.say("Pilots, arm your quads", true);
        break;
      case "countdown_prompt": {
        const sec = ann.countdownSec && ann.countdownSec > 0 ? ann.countdownSec : 5;
        this.say(`In less than ${sec}`, false);
        break;
      }
      case "countdown_cancel":
        this.clear();
        break;
      case "start_horn":
        this.clear();
        this.playLongStartBeep();
        break;
      case "holeshot":
        if (name) {
          this.say(`Holeshot ${name}`);
        }
        break;
      case "pilot_last_lap":
        if (name) {
          const pending =
            ann.slotIndex !== undefined
              ? this.queue.find((item) => item.slotIndex === ann.slotIndex)
              : undefined;
          if (pending && !pending.text.toLowerCase().includes("last lap")) {
            pending.text = `${pending.text}, last lap`;
          } else {
            this.say(`${name}, last lap`, false, false, ann.slotIndex);
          }
        }
        break;
      case "pilot_finished": {
        const activeHeat = this.store.activeRaceHeat;
        const isCompetitive =
          ann.competitive !== undefined
            ? ann.competitive
            : Boolean(
                activeHeat &&
                  activeHeat.startMode === "heads_up" &&
                  activeHeat.stageFormat !== "qualifying" &&
                  activeHeat.stageFormat !== "open_qualifier"
              );
        if (isCompetitive && ann.position === 1) {
          if (ann.slotIndex !== undefined) {
            this.queue = this.queue.filter((item) => item.slotIndex !== ann.slotIndex);
          }
          this.playWinnerHorn();
          this.holdUntil = Math.max(this.holdUntil, Date.now() + 660);
          if (name) {
            this.say(`${name} finishes 1st`, false, false, ann.slotIndex, true);
          }
          break;
        }
        const ord =
          ann.position === 1
            ? "1st"
            : ann.position === 2
              ? "2nd"
              : ann.position === 3
                ? "3rd"
                : ann.position && ann.position > 3
                  ? `${ann.position}th`
                  : "";
        if (name) {
          this.say(
            isCompetitive && ord ? `${name} finishes ${ord}` : `${name} finished`,
            false,
            false,
            ann.slotIndex
          );
        }
        break;
      }
      case "pilot_dnf":
        if (name) {
          this.say(`${name} is out`, false, false, ann.slotIndex);
        }
        break;
      case "overtime":
        this.clear();
        this.playHeatEndAirhorn();
        window.setTimeout(() => {
          this.say("Time expired, finish your lap and land");
        }, 1650);
        break;
      case "heat_finished":
        if (ann.timedOut) {
          this.clear();
        }
        if (ann.hornAlreadySounded) {
          this.say("Heat complete");
        } else {
          this.playHeatEndAirhorn();
          window.setTimeout(() => {
            this.say(ann.timedOut ? "Time expired, land safely" : "Race complete, land safely");
          }, 1650);
        }
        break;
      case "emergency_stop":
        this.playTone(523.25, 0.25, 0.38);
        this.say("Emergency stop! Land immediately!", true);
        break;
      case "champion":
        if (name) {
          this.say(`${name} wins the tournament!`);
        }
        break;
    }
  }

  /** Crisp ~140 ms Start/Finish gate-pass confirmation pip during live race heats. */
  private playGatePassBeep(slotIndex = 1): void {
    const slotIdx = Math.max(0, Math.min(7, (slotIndex || 1) - 1));
    const freqHz = 1046.5 * Math.pow(2, (slotIdx * 35) / 1200);
    const clampedVol = Math.max(0.08, Math.min(1, this.prefs.volume > 0 ? this.prefs.volume : 0.9));
    const androidBridge = getAndroidBridge();
    if (androidBridge && typeof androidBridge.playBeep === "function") {
      try {
        androidBridge.playBeep(freqHz, 140, clampedVol);
        return;
      } catch {
        // Fall back to WebAudio if bridge call fails
      }
    }
    this.wakeAudio();
    const ctx = this.keepAwake;
    if (!ctx) return;
    try {
      const now = ctx.currentTime;
      const dur = 0.14;
      const sustainEnd = now + dur - 0.025;
      const vol = clampedVol * 0.3;

      const g = ctx.createGain();
      g.gain.setValueAtTime(0.0001, now);
      g.gain.linearRampToValueAtTime(vol, now + 0.006);
      g.gain.setValueAtTime(vol, sustainEnd);
      g.gain.exponentialRampToValueAtTime(0.0001, now + dur);
      g.connect(ctx.destination);

      const osc = ctx.createOscillator();
      osc.type = "sine";
      osc.frequency.setValueAtTime(freqHz, now);
      osc.connect(g);
      osc.start(now);
      osc.stop(now + dur + 0.02);
    } catch {
      // Ignore AudioContext scheduling errors
    }
  }

  private playTone(freqHz: number, durationSec: number, gainPeak = 0.25): void {
    this.wakeAudio();
    const ctx = this.keepAwake;
    if (!ctx) return;
    try {
      const now = ctx.currentTime;
      const osc = ctx.createOscillator();
      const g = ctx.createGain();
      osc.type = "triangle";
      osc.frequency.setValueAtTime(freqHz, now);
      const vol = Math.max(0.02, Math.min(1, this.prefs.volume)) * gainPeak;
      g.gain.setValueAtTime(0.0001, now);
      g.gain.exponentialRampToValueAtTime(vol, now + 0.012);
      g.gain.exponentialRampToValueAtTime(0.0001, now + durationSec);
      osc.connect(g).connect(ctx.destination);
      osc.start(now);
      osc.stop(now + durationSec + 0.02);
    } catch {
      // Ignore AudioContext scheduling errors
    }
  }

  /** Bold, sustained ~0.95s race start beep so pilots on the line never miss the horn. */
  private playLongStartBeep(): void {
    this.wakeAudio();
    const ctx = this.keepAwake;
    if (!ctx) return;
    try {
      const now = ctx.currentTime;
      const baseVol = Math.max(0.04, Math.min(1, this.prefs.volume));
      const master = ctx.createGain();
      master.gain.setValueAtTime(0.0001, now);
      master.gain.linearRampToValueAtTime(baseVol * 0.42, now + 0.015);
      master.gain.setValueAtTime(baseVol * 0.42, now + 0.88);
      master.gain.exponentialRampToValueAtTime(0.0001, now + 0.96);
      master.connect(ctx.destination);

      const osc1 = ctx.createOscillator();
      osc1.type = "sawtooth";
      osc1.frequency.setValueAtTime(987.77, now);
      const filter = ctx.createBiquadFilter();
      filter.type = "lowpass";
      filter.frequency.setValueAtTime(2400, now);
      osc1.connect(filter).connect(master);

      const osc2 = ctx.createOscillator();
      osc2.type = "triangle";
      osc2.frequency.setValueAtTime(987.77, now);
      osc2.connect(master);

      osc1.start(now);
      osc2.start(now);
      osc1.stop(now + 0.98);
      osc2.stop(now + 0.98);
    } catch {
      // Ignore AudioContext scheduling errors
    }
  }

  /** Celebratory dual-hit stadium horn for the 1st-place finisher in competitive heats, followed by their finish callout. */
  private playWinnerHorn(): void {
    this.wakeAudio();
    const ctx = this.keepAwake;
    if (!ctx) return;
    try {
      const now = ctx.currentTime;
      const baseVol = Math.max(0.04, Math.min(1, this.prefs.volume));
      const notes = [
        { start: 0.0, dur: 0.14, freqs: [523.25, 659.25, 783.99] },
        { start: 0.18, dur: 0.46, freqs: [587.33, 739.99, 880.0] },
      ];
      for (const n of notes) {
        const t0 = now + n.start;
        const g = ctx.createGain();
        g.gain.setValueAtTime(0.0001, t0);
        g.gain.linearRampToValueAtTime(baseVol * 0.22, t0 + 0.018);
        g.gain.setValueAtTime(baseVol * 0.20, t0 + Math.max(0.03, n.dur - 0.07));
        g.gain.exponentialRampToValueAtTime(0.0001, t0 + n.dur);

        const lpf = ctx.createBiquadFilter();
        lpf.type = "lowpass";
        lpf.frequency.setValueAtTime(2200, t0);
        lpf.connect(g).connect(ctx.destination);

        for (const f of n.freqs) {
          const osc = ctx.createOscillator();
          osc.type = "sawtooth";
          osc.frequency.setValueAtTime(f, t0);
          osc.connect(lpf);
          osc.start(t0);
          osc.stop(t0 + n.dur + 0.02);
        }
      }
    } catch {
      // Ignore AudioContext scheduling errors
    }
  }

  /**
   * Plays the recorded airhorn sample (`./sounds/airhorn.wav`, ~1.61 s) when a heat finishes
   * on time expiration, enters overtime, or is manually stopped.
   */
  public playHeatEndAirhorn(): void {
    this.wakeAudio();
    const ctx = this.keepAwake;
    if (!ctx) return;
    const playBuf = (buf: AudioBuffer) => {
      try {
        const src = ctx.createBufferSource();
        const gain = ctx.createGain();
        src.buffer = buf;
        // Sample peak is ~0.58; 1.45x brings 100% volume to ~0.84 peak without clipping.
        const baseVol = Math.max(0.06, Math.min(1, this.prefs.volume));
        gain.gain.setValueAtTime(baseVol * 1.45, ctx.currentTime);
        src.connect(gain).connect(ctx.destination);
        src.start();
      } catch {
        // Ignore AudioContext scheduling errors
      }
    };
    if (this.airhornBuffer) {
      playBuf(this.airhornBuffer);
      return;
    }
    void this.ensureAirhornBuffer(ctx).then((buf) => {
      if (buf) playBuf(buf);
    });
  }

  private ensureAirhornBuffer(ctx: AudioContext): Promise<AudioBuffer | null> {
    if (this.airhornBuffer) return Promise.resolve(this.airhornBuffer);
    if (this.airhornLoading) return this.airhornLoading;
    this.airhornLoading = fetch("./sounds/airhorn.wav")
      .then((res) => {
        if (!res.ok) throw new Error(`HTTP ${res.status}`);
        return res.arrayBuffer();
      })
      .then((raw) => ctx.decodeAudioData(raw))
      .then((buf) => {
        this.airhornBuffer = buf;
        return buf;
      })
      .catch(() => {
        this.airhornLoading = null;
        return null;
      });
    return this.airhornLoading;
  }

  // ---- speech queue --------------------------------------------------------

  private say(
    text: string,
    interrupt = false,
    force = false,
    slotIndex?: number,
    priorityFront = false
  ): void {
    if ((!this.prefs.enabled && !force) || !this.supported) return;
    if (interrupt) this.clear();
    // If a newer lap/crossing arrives for a pilot who still has an unspoken callout waiting in the
    // queue, replace the older queued callout so we never announce two laps back-to-back for the same pilot.
    if (slotIndex !== undefined) {
      this.queue = this.queue.filter((item) => item.slotIndex !== slotIndex);
    }
    const maxAgeMs =
      force || priorityFront ? 45_000 : Math.max(STALE_AFTER_MS, text.length * 160);
    const entry = { text, queuedAt: Date.now(), slotIndex, maxAgeMs };
    if (priorityFront) {
      this.queue.unshift(entry);
    } else {
      this.queue.push(entry);
    }
    this.resetIdleTimer();
    this.pump();
  }

  private resetIdleTimer(): void {
    window.clearTimeout(this.idleTimer);
    this.idleTimer = 0;
    if (
      !this.prefs.enabled ||
      !this.store.raceArmed ||
      !this.supported ||
      this.quipSpokenInCurrentLull
    ) {
      return;
    }
    const delayMs = IDLE_MIN_MS + Math.floor(Math.random() * (IDLE_MAX_MS - IDLE_MIN_MS));
    this.idleTimer = window.setTimeout(() => this.speakIdleQuip(), delayMs);
  }

  private speakIdleQuip(): void {
    this.idleTimer = 0;
    if (
      !this.prefs.enabled ||
      !this.isPassiveAudioLeader() ||
      !this.store.raceArmed ||
      !this.supported ||
      this.quipSpokenInCurrentLull
    ) {
      return;
    }
    this.quipSpokenInCurrentLull = true;
    let idx = Math.floor(Math.random() * IDLE_EASTER_EGG_QUIPS.length);
    if (IDLE_EASTER_EGG_QUIPS.length > 1 && idx === this.lastQuipIdx) {
      idx = (idx + 1) % IDLE_EASTER_EGG_QUIPS.length;
    }
    this.lastQuipIdx = idx;
    this.say(IDLE_EASTER_EGG_QUIPS[idx]);
  }

  private clear(): void {
    this.queue = [];
    const hadBrowserUtterance = this.current !== null;
    this.current = null;
    this.currentStarted = false;
    this.lastUnspokenEntry = null;
    this.liveUtterances.clear();
    this.neuralSpeaking = false;
    this.utteranceToken++;
    this.holdUntil = 0;
    window.clearTimeout(this.utteranceWatchdog);
    this.utteranceWatchdog = 0;
    window.clearTimeout(this.holdTimer);
    this.holdTimer = 0;
    this.piper.stop();
    const androidBridge = getAndroidBridge();
    if (androidBridge) {
      androidBridge.stopSpeech();
      if (hadBrowserUtterance) {
        this.holdUntil = Date.now() + AFTER_CANCEL_MS;
      }
    }
    if ("speechSynthesis" in window) {
      if (speechSynthesis.paused) {
        speechSynthesis.resume();
      }
      const usingBrowserSpeech = hadBrowserUtterance || !isPiperVoiceURI(this.activeVoiceURI());
      if (usingBrowserSpeech && (hadBrowserUtterance || speechSynthesis.speaking || speechSynthesis.pending)) {
        speechSynthesis.cancel();
        this.holdUntil = Date.now() + AFTER_CANCEL_MS;
      }
    }
  }

  /** Speak queued callouts one at a time, skipping any that went stale while waiting. */
  private pump(): void {
    if (this.current || this.neuralSpeaking) return;
    const wait = this.holdUntil - Date.now();
    if (wait > 0) {
      window.clearTimeout(this.holdTimer);
      this.holdTimer = window.setTimeout(() => this.pump(), wait);
      return;
    }
    let next = this.queue.shift();
    while (next && Date.now() - next.queuedAt > (next.maxAgeMs ?? STALE_AFTER_MS)) next = this.queue.shift();
    if (!next) return;

    const maxAgeMs = next.maxAgeMs ?? STALE_AFTER_MS;
    const activeURI = this.activeVoiceURI();
    if (!getAndroidBridge() || isPiperVoiceURI(activeURI)) {
      this.wakeAudio();
    }

    if (isPiperVoiceURI(activeURI) && this.keepAwake) {
      const piperReady = this.piper.isVoiceLoaded(activeURI);
      const piperCached = this.piper.isVoiceCached(activeURI);
      if (!piperReady) {
        void this.piper.preloadVoice(activeURI).catch(() => undefined);
      }
      // Only fall back to OS/browser TTS if a time-critical live pilot lap arrives while a
      // brand-new uncached neural model is still downloading over the network. Explicit actions
      // (Test voice, Announcer on/off, heat callouts) and cached/loaded voices always wait for
      // AudioContext.resume() and speak with the selected neural voice.
      const liveLapWhileUncached =
        next.slotIndex !== undefined &&
        !piperReady &&
        !piperCached &&
        ("speechSynthesis" in window || Boolean(getAndroidBridge())) &&
        this.voices().length > 0;
      if (!liveLapWhileUncached) {
        const ctx = this.keepAwake;
        const token = ++this.utteranceToken;
        this.neuralSpeaking = true;
        const finishNeural = () => {
          if (this.utteranceToken !== token) return;
          this.neuralSpeaking = false;
          if (!this.prefs.enabled && this.queue.length === 0) {
            this.sleepAudio();
            return;
          }
          this.holdUntil = Math.max(this.holdUntil, Date.now() + BETWEEN_CALLOUTS_MS);
          this.pump();
        };

        void (async () => {
          const hasNativePcm = typeof getAndroidBridge()?.playPcm16Base64 === "function";
          if (ctx.state !== "running" && !hasNativePcm) {
            await ctx.resume().catch(() => undefined);
          }
          if (this.utteranceToken !== token) return;
          if (ctx.state !== "running" && !hasNativePcm) {
            this.neuralSpeaking = false;
            if (Boolean(getAndroidBridge())) {
              this.speakBrowserUtterance(next.text, next);
              return;
            }
            this.blockedByAutoplay = true;
            this.lastUnspokenEntry = next;
            this.bindGestureAudioUnlock();
            return;
          }
          await this.piper.speak(
            next.text,
            activeURI,
            this.prefs.rate,
            this.prefs.volume,
            ctx,
            next.queuedAt,
            maxAgeMs
          );
          finishNeural();
        })().catch(() => {
          if (this.utteranceToken !== token) return;
          this.neuralSpeaking = false;
          if (Date.now() - next!.queuedAt <= maxAgeMs) {
            this.speakBrowserUtterance(next!.text, next!);
          } else {
            this.pump();
          }
        });
        return;
      }
    }

    this.speakBrowserUtterance(next.text, next);
  }

  private isNativeSpeechSpeak(): boolean {
    if (typeof window === "undefined" || !("speechSynthesis" in window)) return false;
    if (typeof speechSynthesis.speak !== "function") return false;
    try {
      return Function.prototype.toString.call(speechSynthesis.speak).includes("[native code]");
    } catch {
      return false;
    }
  }

  private speakBrowserUtterance(
    text: string,
    entry?: { text: string; queuedAt: number; slotIndex?: number; maxAgeMs?: number }
  ): void {
    const cleaned = text
      .replace(/\s*·\s*/g, ", ")
      .replace(/\b(\d+)\.00\b/g, "$1")
      .replace(/\b(\d+)\.([1-9])0\b/g, "$1.$2");

    const androidBridge = getAndroidBridge();
    const activeURI = this.activeVoiceURI();
    const iosNative = isIosHostApp();
    if (
      androidBridge &&
      (iosNative || activeURI === ANDROID_SYSTEM_VOICE_URI || !("speechSynthesis" in window))
    ) {
      const token = ++this.utteranceToken;
      const flushIdle = !this.neuralSpeaking && this.queue.length === 0;
      this.neuralSpeaking = true;
      const startedAt = Date.now();
      const maxDurationMs = Math.max(12_000, cleaned.length * 220);
      if (iosNative) {
        const iosVoice = isPiperVoiceURI(activeURI) ? "system" : activeURI;
        androidBridge.speak(cleaned, this.prefs.rate, this.prefs.volume, flushIdle, iosVoice);
      } else {
        androidBridge.speak(cleaned, this.prefs.rate, this.prefs.volume, flushIdle);
      }

      const pollDone = () => {
        if (this.utteranceToken !== token) return;
        const elapsed = Date.now() - startedAt;
        // Give Android TTS ~180ms to transition into speaking state before checking isSpeaking().
        if (elapsed >= 180 && (!androidBridge.isSpeaking() || elapsed >= maxDurationMs)) {
          this.neuralSpeaking = false;
          if (!this.prefs.enabled && this.queue.length === 0) {
            this.sleepAudio();
            return;
          }
          this.holdUntil = Math.max(this.holdUntil, Date.now() + BETWEEN_CALLOUTS_MS);
          this.pump();
          return;
        }
        this.utteranceWatchdog = window.setTimeout(pollDone, 100);
      };
      window.clearTimeout(this.utteranceWatchdog);
      this.utteranceWatchdog = window.setTimeout(pollDone, 180);
      return;
    }

    if (!("speechSynthesis" in window)) return;
    const utterance = new SpeechSynthesisUtterance(cleaned);
    // Keep a strong reference until onend/onerror so V8 GC never collects long multi-pilot utterances mid-speech!
    this.liveUtterances.add(utterance);
    const voice = this.resolveVoice();
    if (voice) {
      try {
        utterance.voice = voice;
      } catch {
        // Ignore non-native SpeechSynthesisVoice mocks in headless test environments
      }
      if (voice.lang) {
        utterance.lang = voice.lang;
      }
    } else {
      utterance.lang = "en-US";
    }
    utterance.rate = this.prefs.rate;
    utterance.volume = this.prefs.volume;

    const done = (didSpeak = true) => {
      this.liveUtterances.delete(utterance);
      if (this.current !== utterance) return; // superseded by clear()
      window.clearTimeout(this.utteranceWatchdog);
      this.utteranceWatchdog = 0;
      this.current = null;
      this.currentStarted = false;
      if (!this.prefs.enabled && this.queue.length === 0) {
        this.sleepAudio();
        return;
      }
      if (didSpeak) {
        // Back-to-back callouts (a pack crossing together) also clip on some Windows voices
        // when started the instant the previous one ends; a short breath avoids it.
        this.holdUntil = Math.max(this.holdUntil, Date.now() + BETWEEN_CALLOUTS_MS);
      }
      this.pump();
    };

    const fullWatchdogMs = Math.max(24_000, cleaned.length * 240);
    const onWatchdog = () => {
      if (this.current === utterance) {
        const spoke = this.currentStarted;
        if (!spoke && entry) {
          const maxAge = entry.maxAgeMs ?? STALE_AFTER_MS;
          if (Date.now() - entry.queuedAt <= maxAge) {
            this.lastUnspokenEntry = entry;
          }
        }
        if (!spoke && this.prefs.enabled) {
          this.bindGestureAudioUnlock();
        }
        if ("speechSynthesis" in window) {
          try {
            speechSynthesis.cancel();
          } catch {
            // ignore cancel error
          }
        }
        done(spoke);
      }
    };

    utterance.onstart = () => {
      if (this.current !== utterance) return;
      this.currentStarted = true;
      this.blockedByAutoplay = false;
      this.lastUnspokenEntry = null;
      window.clearTimeout(this.utteranceWatchdog);
      this.utteranceWatchdog = window.setTimeout(onWatchdog, fullWatchdogMs);
    };
    utterance.onend = () => done(true);
    utterance.onerror = (ev) => {
      const spoke = this.currentStarted;
      const errCode = (ev as { error?: string })?.error;
      if (!spoke || errCode === "not-allowed" || errCode === "audio-busy") {
        if (errCode === "not-allowed") {
          this.blockedByAutoplay = true;
        }
        if (entry) {
          const maxAge = entry.maxAgeMs ?? STALE_AFTER_MS;
          if (Date.now() - entry.queuedAt <= maxAge) {
            this.lastUnspokenEntry = entry;
          }
        }
        if (this.prefs.enabled) {
          this.bindGestureAudioUnlock();
        }
      }
      done(spoke);
    };
    this.current = utterance;
    this.currentStarted = false;
    window.clearTimeout(this.utteranceWatchdog);
    const initialWatchdogMs = this.isNativeSpeechSpeak() ? 1500 : fullWatchdogMs;
    this.utteranceWatchdog = window.setTimeout(onWatchdog, initialWatchdogMs);
    if (speechSynthesis.paused) {
      speechSynthesis.resume();
    }
    speechSynthesis.speak(utterance);
  }

  private notify(): void {
    this.listeners.forEach((fn) => fn());
  }

  /**
   * Play an inaudible tone for as long as the announcer is on. Many audio paths (Windows
   * power saving, Bluetooth speakers, USB interfaces into a PA) go to sleep after a second or
   * two of silence and take a few hundred ms to wake — long enough to eat the start of
   * "Vanover". Must be called from a user gesture the first time.
   */
  public wakeAudio(): void {
    const Ctx = window.AudioContext ?? (window as unknown as { webkitAudioContext?: typeof AudioContext }).webkitAudioContext;
    if (!Ctx) return;
    if (!this.keepAwake) {
      let ctx: AudioContext;
      try {
        ctx = new Ctx({ latencyHint: "interactive" });
      } catch {
        ctx = new Ctx();
      }
      const tone = ctx.createOscillator();
      const gain = ctx.createGain();
      tone.frequency.value = 440;
      gain.gain.value = KEEP_AWAKE_GAIN;
      tone.connect(gain).connect(ctx.destination);
      tone.start();
      this.keepAwake = ctx;
    }
    void this.keepAwake.resume();
    void this.ensureAirhornBuffer(this.keepAwake);
  }

  private sleepAudio(): void {
    void this.keepAwake?.suspend();
  }

  /**
   * When the announcer is restored as enabled across a page reload (or starts enabled in Demo mode),
   * browsers block `AudioContext` and `speechSynthesis.speak()` (`error: "not-allowed"`) until the
   * first user activation gesture (`click`, `pointerup`, `touchend`, `keydown`).
   * Bind a listener so the first gesture unlocks both `AudioContext` and `speechSynthesis` and
   * immediately speaks any pending callout.
   */
  private bindGestureAudioUnlock(): void {
    if (this.gestureUnlockBound || typeof window === "undefined") return;
    this.gestureUnlockBound = true;
    const onPointerDown = () => {
      if (this.prefs.enabled) {
        this.wakeAudio();
      }
    };
    const cleanupListeners = () => {
      window.removeEventListener("pointerdown", onPointerDown, true);
      window.removeEventListener("pointerup", unlock, true);
      window.removeEventListener("click", unlock, true);
      window.removeEventListener("touchend", unlock, true);
      window.removeEventListener("keydown", unlock, true);
      this.gestureUnlockBound = false;
      this.unbindGestureUnlock = null;
    };
    const unlock = (ev?: Event) => {
      const targetEl = ev && ev.target instanceof Element ? ev.target : null;
      if (this.blockedByAutoplay && targetEl?.closest?.('[data-action="announcer"]')) {
        return;
      }
      cleanupListeners();
      this.blockedByAutoplay = false;
      this.claimAudioLeadership(true);
      if (!this.prefs.enabled) return;
      this.wakeAudio();

      if (this.current && !this.currentStarted && this.isNativeSpeechSpeak()) {
        window.clearTimeout(this.utteranceWatchdog);
        this.utteranceWatchdog = 0;
        this.liveUtterances.delete(this.current);
        this.current = null;
        this.currentStarted = false;
        this.holdUntil = 0;
        try {
          speechSynthesis.cancel();
        } catch {
          // ignore cancel errors
        }
      }

      if (this.lastUnspokenEntry) {
        const entry = this.lastUnspokenEntry;
        this.lastUnspokenEntry = null;
        const maxAge = entry.maxAgeMs ?? STALE_AFTER_MS;
        if (Date.now() - entry.queuedAt <= maxAge) {
          if (entry.slotIndex !== undefined) {
            this.queue = this.queue.filter((q) => q.slotIndex !== entry.slotIndex);
          }
          if (!this.queue.some((q) => q.text === entry.text)) {
            this.queue.unshift(entry);
          }
        }
      }

      if (this.queue.length > 0 && !this.current && !this.neuralSpeaking) {
        this.holdUntil = 0;
        this.pump();
      } else if ("speechSynthesis" in window && !this.current && this.isNativeSpeechSpeak()) {
        try {
          if (speechSynthesis.paused) {
            speechSynthesis.resume();
          }
          const prime = new SpeechSynthesisUtterance(" ");
          prime.volume = 0;
          prime.rate = 1.6;
          speechSynthesis.speak(prime);
        } catch {
          // ignore prime errors
        }
      }
    };
    this.unbindGestureUnlock = cleanupListeners;
    window.addEventListener("pointerdown", onPointerDown, true);
    window.addEventListener("pointerup", unlock, true);
    window.addEventListener("click", unlock, true);
    window.addEventListener("touchend", unlock, true);
    window.addEventListener("keydown", unlock, true);
  }

  // ---- multi-tab audio leader election ------------------------------------

  private isTabVisible(): boolean {
    if (typeof document === "undefined") return true;
    return document.visibilityState !== "hidden" && !document.hidden;
  }

  private parseLeaderLease(raw: unknown): AnnouncerLeaderLease | null {
    if (!raw || typeof raw !== "object") return null;
    const r = raw as Record<string, unknown>;
    if (
      typeof r.tabId !== "string" ||
      !r.tabId ||
      typeof r.claimedAt !== "number" ||
      typeof r.beatAt !== "number" ||
      !Number.isFinite(r.claimedAt) ||
      !Number.isFinite(r.beatAt)
    ) {
      return null;
    }
    return {
      tabId: r.tabId,
      claimedAt: r.claimedAt,
      beatAt: r.beatAt,
      visible: Boolean(r.visible),
    };
  }

  private readStoredLeader(): AnnouncerLeaderLease | null {
    try {
      const raw = localStorage.getItem(LEADER_STORAGE_KEY);
      if (!raw) return null;
      return this.parseLeaderLease(JSON.parse(raw));
    } catch {
      return null;
    }
  }

  private writeLeaderLease(lease: AnnouncerLeaderLease): void {
    this.observedLeader = lease;
    try {
      localStorage.setItem(LEADER_STORAGE_KEY, JSON.stringify(lease));
    } catch {
      // ignore storage quota / privacy errors
    }
  }

  private getEffectiveLeader(now = Date.now()): AnnouncerLeaderLease | null {
    const mem =
      this.observedLeader && now - this.observedLeader.beatAt <= LEADER_TTL_MS
        ? this.observedLeader
        : null;
    // Fast path: when our in-memory observed lease was refreshed recently (< 1.5s), skip localStorage JSON parsing at 50 Hz.
    if (mem && now - mem.beatAt < 1500) {
      return mem;
    }
    const stored = this.readStoredLeader();
    const validStored = stored && now - stored.beatAt <= LEADER_TTL_MS ? stored : null;
    if (!mem) {
      this.observedLeader = validStored;
      return validStored;
    }
    if (!validStored) {
      return mem;
    }
    const pick =
      validStored.claimedAt > mem.claimedAt ||
      (validStored.claimedAt === mem.claimedAt && validStored.beatAt >= mem.beatAt)
        ? validStored
        : mem;
    this.observedLeader = pick;
    return pick;
  }

  /**
   * Claims single-tab audio output leadership across all open SlapRF browser tabs on the same
   * origin so background `#/gatecam` or duplicate `#/practice` tabs never echo callouts or beeps.
   */
  public claimAudioLeadership(fromUserAction = false): void {
    if (this.stopped || this.unloading) return;
    const now = Date.now();
    const visible = this.isTabVisible() || fromUserAction;
    const cur = this.getEffectiveLeader(now);
    if (!fromUserAction && !visible && cur && cur.tabId !== this.tabId && cur.visible) {
      return;
    }
    this.myClaimedAt = Math.max(now, (cur?.claimedAt ?? 0) + 1);
    const lease: AnnouncerLeaderLease = {
      tabId: this.tabId,
      claimedAt: this.myClaimedAt,
      beatAt: now,
      visible,
    };
    this.writeLeaderLease(lease);
    try {
      this.leaderChannel?.postMessage({ type: "claim", lease });
    } catch {
      // ignore closed channel errors
    }
  }

  /**
   * Returns `true` for the single active leader tab responsible for speaking live callouts and
   * sounding crossing beeps. Refreshes the leader lease on incoming telemetry/events so leadership
   * stays pinned even when the user switches focus to another application while flying.
   */
  public isPassiveAudioLeader(): boolean {
    if (this.stopped || this.unloading) return false;
    const now = Date.now();
    const cur = this.getEffectiveLeader(now);
    if (!cur) {
      this.claimAudioLeadership(false);
      return true;
    }
    if (cur.tabId === this.tabId) {
      if (now - cur.beatAt >= 1500) {
        const refreshed: AnnouncerLeaderLease = {
          tabId: this.tabId,
          claimedAt: this.myClaimedAt || cur.claimedAt,
          beatAt: now,
          visible: this.isTabVisible(),
        };
        this.writeLeaderLease(refreshed);
        try {
          this.leaderChannel?.postMessage({ type: "beat", lease: refreshed });
        } catch {
          // ignore channel errors
        }
      }
      return true;
    }
    return false;
  }

  private initAudioLeaderElection(): void {
    if (typeof window === "undefined") return;
    const handleRemoteMessage = (data: unknown) => {
      if (this.stopped || this.unloading || !data || typeof data !== "object") return;
      const msg = data as { type?: string; tabId?: string; lease?: unknown };
      if ((msg.type === "claim" || msg.type === "beat") && msg.lease) {
        const lease = this.parseLeaderLease(msg.lease);
        if (!lease || lease.tabId === this.tabId) return;
        const cur = this.observedLeader;
        if (
          !cur ||
          lease.claimedAt > cur.claimedAt ||
          (lease.claimedAt === cur.claimedAt && lease.beatAt >= cur.beatAt)
        ) {
          this.observedLeader = lease;
          if (msg.type === "claim" && lease.claimedAt >= this.myClaimedAt) {
            this.clear();
          }
        }
      } else if (msg.type === "release" && typeof msg.tabId === "string") {
        if (this.observedLeader?.tabId === msg.tabId) {
          this.observedLeader = null;
        }
        if (this.isTabVisible()) {
          this.claimAudioLeadership(false);
        }
      }
    };

    if (typeof BroadcastChannel !== "undefined") {
      try {
        const ch = new BroadcastChannel(LEADER_CHANNEL_NAME);
        ch.onmessage = (ev) => handleRemoteMessage(ev.data);
        this.leaderChannel = ch;
      } catch {
        this.leaderChannel = null;
      }
    }

    const existing = this.getEffectiveLeader();
    if (!existing || this.isTabVisible()) {
      this.claimAudioLeadership(false);
    }

    const onFocusOrVisible = () => {
      if (this.stopped || this.unloading) return;
      if (this.isTabVisible()) {
        const cur = this.getEffectiveLeader();
        if (!cur || cur.tabId !== this.tabId || !cur.visible) {
          this.claimAudioLeadership(true);
        }
      }
    };
    const onUserInteract = () => {
      if (this.stopped || this.unloading) return;
      const cur = this.getEffectiveLeader();
      if (!cur || cur.tabId !== this.tabId) {
        this.claimAudioLeadership(true);
      }
    };
    const onStorage = (ev: StorageEvent) => {
      if (this.stopped || this.unloading) return;
      if (ev.key === LEADER_STORAGE_KEY) {
        if (!ev.newValue) {
          this.observedLeader = null;
          if (this.isTabVisible()) {
            this.claimAudioLeadership(false);
          }
          return;
        }
        try {
          const lease = this.parseLeaderLease(JSON.parse(ev.newValue));
          if (lease && lease.tabId !== this.tabId) {
            const wasLeader = !this.observedLeader || this.observedLeader.tabId === this.tabId;
            this.observedLeader = lease;
            if (wasLeader && lease.claimedAt >= this.myClaimedAt) {
              this.clear();
            }
          }
        } catch {
          // ignore malformed storage values
        }
      } else if (ev.key === STORAGE_KEY) {
        this.prefs = loadPrefs();
        if (!this.prefs.enabled) {
          this.clear();
          this.sleepAudio();
        }
        this.notify();
      }
    };

    window.addEventListener("focus", onFocusOrVisible);
    document.addEventListener("visibilitychange", onFocusOrVisible);
    window.addEventListener("pointerdown", onUserInteract, { capture: true, passive: true });
    window.addEventListener("keydown", onUserInteract, { capture: true, passive: true });
    window.addEventListener("storage", onStorage);

    this.leaderBeatTimer = window.setInterval(() => {
      if (this.stopped || this.unloading) return;
      const now = Date.now();
      const cur = this.getEffectiveLeader(now);
      if (!cur) {
        if (this.isTabVisible()) {
          this.claimAudioLeadership(false);
        }
        return;
      }
      if (cur.tabId === this.tabId) {
        const refreshed: AnnouncerLeaderLease = {
          tabId: this.tabId,
          claimedAt: this.myClaimedAt || cur.claimedAt,
          beatAt: now,
          visible: this.isTabVisible(),
        };
        this.writeLeaderLease(refreshed);
        try {
          this.leaderChannel?.postMessage({ type: "beat", lease: refreshed });
        } catch {
          // ignore channel errors
        }
      }
    }, LEADER_HEARTBEAT_MS);

    this.unsubscribers.push(() => {
      window.removeEventListener("focus", onFocusOrVisible);
      document.removeEventListener("visibilitychange", onFocusOrVisible);
      window.removeEventListener("pointerdown", onUserInteract, true);
      window.removeEventListener("keydown", onUserInteract, true);
      window.removeEventListener("storage", onStorage);
    });
  }

  private releaseAudioLeadership(): void {
    if (this.leaderBeatTimer) {
      window.clearInterval(this.leaderBeatTimer);
      this.leaderBeatTimer = 0;
    }
    const stored = this.readStoredLeader();
    if (stored && stored.tabId === this.tabId) {
      try {
        localStorage.removeItem(LEADER_STORAGE_KEY);
      } catch {
        // ignore storage errors
      }
    }
    if (this.observedLeader?.tabId === this.tabId) {
      this.observedLeader = null;
    }
    if (this.leaderChannel) {
      try {
        this.leaderChannel.postMessage({ type: "release", tabId: this.tabId });
      } catch {
        // ignore postMessage errors
      }
      try {
        this.leaderChannel.close();
      } catch {
        // ignore close errors
      }
      this.leaderChannel = null;
    }
  }
}

function sanitizePrefs(raw: unknown): AnnouncerPrefs {
  if (!raw || typeof raw !== "object") {
    return { ...DEFAULT_PREFS };
  }
  const obj = raw as Record<string, unknown>;
  const rateNum = typeof obj.rate === "number" ? obj.rate : Number(obj.rate);
  const volNum = typeof obj.volume === "number" ? obj.volume : Number(obj.volume);
  const rawVoice =
    typeof obj.voiceURI === "string" && obj.voiceURI.trim() !== ""
      ? obj.voiceURI.trim()
      : DEFAULT_PREFS.voiceURI;
  const normalizedVoice = isLegacyStockPiperURI(rawVoice) ? DEFAULT_PIPER_VOICE_URI : rawVoice;
  return {
    enabled: typeof obj.enabled === "boolean" ? obj.enabled : DEFAULT_PREFS.enabled,
    qualifierLapCallouts:
      typeof obj.qualifierLapCallouts === "boolean"
        ? obj.qualifierLapCallouts
        : DEFAULT_PREFS.qualifierLapCallouts,
    raceLapCallouts:
      typeof obj.raceLapCallouts === "boolean"
        ? obj.raceLapCallouts
        : DEFAULT_PREFS.raceLapCallouts,
    keepScreenAwake:
      typeof obj.keepScreenAwake === "boolean"
        ? obj.keepScreenAwake
        : DEFAULT_PREFS.keepScreenAwake,
    voiceURI: normalizedVoice,
    voiceExplicit:
      typeof obj.voiceExplicit === "boolean"
        ? obj.voiceExplicit
        : normalizedVoice === "system"
          ? true
          : undefined,
    rate:
      Number.isFinite(rateNum) && rateNum >= 0.8 && rateNum <= 1.6
        ? rateNum
        : DEFAULT_PREFS.rate,
    volume:
      Number.isFinite(volNum) && volNum >= 0 && volNum <= 1
        ? volNum
        : DEFAULT_PREFS.volume,
    testPhrase:
      typeof obj.testPhrase === "string" ? obj.testPhrase : DEFAULT_PREFS.testPhrase,
  };
}

function readRawAnnouncerPrefs(): string | null {
  try {
    const local = localStorage.getItem(STORAGE_KEY);
    if (local !== null && local !== "") {
      try {
        getAndroidBridge()?.setStringPref?.(STORAGE_KEY, local);
      } catch {
        // ignore bridge sync error
      }
      return local;
    }
  } catch {
    // ignore storage errors
  }
  try {
    const nativeVal = getAndroidBridge()?.getStringPref?.(STORAGE_KEY);
    if (nativeVal && nativeVal.trim() !== "") {
      try {
        localStorage.setItem(STORAGE_KEY, nativeVal);
      } catch {
        // ignore storage errors
      }
      return nativeVal;
    }
  } catch {
    // ignore bridge errors
  }
  return null;
}

function hasSavedPrefs(): boolean {
  return readRawAnnouncerPrefs() !== null;
}

function loadPrefs(): AnnouncerPrefs {
  try {
    const raw = readRawAnnouncerPrefs();
    return raw ? sanitizePrefs(JSON.parse(raw)) : { ...DEFAULT_PREFS };
  } catch {
    return { ...DEFAULT_PREFS };
  }
}
