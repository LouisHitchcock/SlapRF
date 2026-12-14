import { dispatchRacesTopBarCommand, replaceAppHash, Router, setAnalyticsScope } from "../core/router";
import { TopBar } from "../layout/TopBar";
import { Announcer } from "../services/announcer";
import { PracticeReviewTab } from "../views/live/PracticeReviewTab";
import { PracticeView } from "../views/PracticeView";
import { PilotSlotsEditor } from "../widgets/PilotSlotsEditor";
import { ScopedTrackWorkspace } from "../widgets/ScopedTrackWorkspace";
import { focusAnalyticsPilotForScope, PilotView } from "../views/PilotView";
import {
  computeBinPackedControlLayout,
  formatHeatClockDisplay,
  RacesView,
} from "../views/RacesView";
import {
  describe,
  expect,
  flushMicrotasks,
  it,
  makeCrossing,
  makeEventPilot,
  makeGate,
  makeHeat,
  makeLap,
  makeMockApiClient,
  makePilot,
  makePracticeSession,
  makeRaceSetupConfig,
  makeRaceState,
  makeRound,
  makeSeat,
  makeSectorSplit,
  makeStage,
  makeStore,
  mountHtml,
} from "./harness";

function buildTwoStageConfiguredRace(overrides: Parameters<typeof makeRaceState>[0] = {}) {
  const s1 = makeStage(1, {
    id: "stage-1",
    index: 1,
    title: "Qualifying",
    format: "qualifying",
    status: "active",
    prerequisitesMet: true,
  });
  const s2 = makeStage(2, {
    id: "stage-2",
    index: 2,
    title: "Main Bracket",
    format: "double_elimination",
    status: "pending",
    prerequisitesMet: false,
  });
  const r1 = makeRound("q-r1", {
    stageIndex: 1,
    round: 1,
    column: 1,
    bracketLane: "winners",
    stageFormat: "qualifying",
    title: "Qualifying Rd 1",
  });
  const r2 = makeRound("de-r1", {
    stageIndex: 2,
    round: 1,
    column: 1,
    bracketLane: "winners",
    stageFormat: "double_elimination",
    title: "Upper Rd 1",
  });
  const h1 = makeHeat("Q1-H1", {
    id: "Q1-H1",
    shortLabel: "Q1-H1",
    title: "Qualifying Heat 1",
    roundId: "q-r1",
    stageIndex: 1,
    stageFormat: "qualifying",
    state: "finished",
    seats: [
      makeSeat(0, 1, { position: 1, lapsCompleted: 3, totalTimeSec: 36.4, bestConsecutive3Sec: 36.4 }),
      makeSeat(1, 2, { position: 2, lapsCompleted: 3, totalTimeSec: 38.1, bestConsecutive3Sec: 38.1 }),
      makeSeat(2, 3, { position: 3, lapsCompleted: 3, totalTimeSec: 40.2, bestConsecutive3Sec: 40.2 }),
      makeSeat(3, 4, { position: 4, lapsCompleted: 2, totalTimeSec: 29.0 }),
    ],
  });
  const h2 = makeHeat("Q1-H2", {
    id: "Q1-H2",
    shortLabel: "Q1-H2",
    title: "Qualifying Heat 2",
    roundId: "q-r1",
    stageIndex: 1,
    stageFormat: "qualifying",
    state: "staged",
  });
  const h3 = makeHeat("W1-H1", {
    id: "W1-H1",
    shortLabel: "W1-H1",
    title: "Upper Heat 1",
    roundId: "de-r1",
    stageIndex: 2,
    stageFormat: "double_elimination",
    state: "waiting",
  });

  return makeRaceState({
    raceId: "race-brawl",
    lifecycle: "active",
    emergencyStopped: false,
    mode: "race",
    generated: true,
    config: makeRaceSetupConfig({
      eventName: "Friday Night Brawl",
      structure: "qualifying_then_bracket",
      mainFormat: "double_elimination",
    }),
    roster: [1, 2, 3, 4].map((i) => makeEventPilot(i)),
    stages: [s1, s2],
    stageConnections: [
      {
        id: "sc-1-2",
        fromStageId: "stage-1",
        toStageId: "stage-2",
        fromStageIndex: 1,
        toStageIndex: 2,
        mode: "top",
        count: 4,
      },
    ],
    rounds: [r1, r2],
    connections: [],
    activeStageIndex: 1,
    totalStages: 2,
    activeHeatId: "Q1-H1",
    nextReadyHeatId: "Q1-H2",
    heats: [h1, h2, h3],
    ...overrides,
  });
}

describe("views/RacesView — Directory, Per-Canvas Lock State & Race Control Hierarchy", () => {
  it("filters Races directory by search query, lifecycle status pills, and tags", () => {
    window.history.replaceState(null, "", "/#/races");
    const rActive = buildTwoStageConfiguredRace({
      raceId: "race-1",
      lifecycle: "active",
      tags: ["Outdoor", "Season 4"],
      config: makeRaceSetupConfig({ eventName: "Summer Nationals" }),
    });
    const rDraft = makeRaceState({
      raceId: "race-2",
      lifecycle: "draft",
      generated: false,
      heats: [],
      tags: ["Indoor"],
      config: makeRaceSetupConfig({ eventName: "Whoop Wednesday" }),
    });
    const rDone = makeRaceState({
      raceId: "race-3",
      lifecycle: "completed",
      isComplete: true,
      tags: [],
      config: makeRaceSetupConfig({ eventName: " Autumn Classic " }),
    });

    const store = makeStore({
      raceState: rActive,
      eventState: {
        initialized: true,
        activeRaceId: "race-1",
        races: [rActive, rDraft, rDone],
      },
    });
    const { api } = makeMockApiClient(store);
    const root = mountHtml(`<div id="races-host"></div>`);
    const view = new RacesView(root.querySelector("#races-host")!, store, api);

    try {
      expect(root.querySelectorAll("tbody tr[data-race-row]")).toHaveLength(3);

      // Filter by status = done (completed)
      root.querySelector<HTMLButtonElement>("[data-race-dir-status='done']")!.click();
      let rows = root.querySelectorAll<HTMLElement>("tbody tr[data-race-row]");
      expect(rows).toHaveLength(1);
      expect(rows[0].dataset.raceRow).toBe("race-3");

      // Reset status to All, filter by tag "#Indoor" via search input
      root.querySelector<HTMLButtonElement>("[data-race-dir-status='all']")!.click();
      const searchInput = root.querySelector<HTMLInputElement>("[data-race-dir-search]")!;
      searchInput.value = "#Indoor";
      searchInput.dispatchEvent(new Event("input", { bubbles: true }));
      rows = root.querySelectorAll<HTMLElement>("tbody tr[data-race-row]");
      expect(rows).toHaveLength(1);
      expect(rows[0].dataset.raceRow).toBe("race-2");

      // Clear filter via Clear button and filter by name via search input
      root.querySelector<HTMLButtonElement>("[data-tag-filter='__reset_all__']")!.click();
      const nextSearchInput = root.querySelector<HTMLInputElement>("[data-race-dir-search]")!;
      nextSearchInput.value = "nationals";
      nextSearchInput.dispatchEvent(new Event("input", { bubbles: true }));
      rows = root.querySelectorAll<HTMLElement>("tbody tr[data-race-row]");
      expect(rows).toHaveLength(1);
      expect(rows[0].dataset.raceRow).toBe("race-1");
    } finally {
      view.destroy();
    }
  });

  it("renders Control and Review as standard responsive pages (no whiteboard) while keeping Configure canvas lock states independent", async () => {
    window.history.replaceState(null, "", "/#/races/friday-night-brawl/control");
    const race = buildTwoStageConfiguredRace();
    const store = makeStore({
      raceState: race,
      eventState: {
        initialized: true,
        activeRaceId: race.raceId!,
        races: [race],
      },
    });
    const { api } = makeMockApiClient(store);
    const root = mountHtml(`<div id="races-host"></div>`);
    const view = new RacesView(root.querySelector("#races-host")!, store, api);
    await flushMicrotasks();

    try {
      // 1. Control renders as a standard page (.races-page) without whiteboard lock or FAB speed-dial
      const ctrlPage = root.querySelector<HTMLElement>("[data-rc-page='control']")!;
      expect(ctrlPage).not.toBeNull();
      expect(root.querySelector(".races-canvas")).toBeNull();
      expect(root.querySelector("[data-rc-ui='toggle-lock']")).toBeNull();
      expect(ctrlPage.dataset.mobileCtrlView).toBe("live");

      // Mobile Control section switcher updates active section to Standings
      root.querySelector<HTMLButtonElement>("[data-mobile-ctrl-nav='standings']")!.click();
      expect(
        root.querySelector<HTMLElement>("[data-rc-page='control']")!.dataset.mobileCtrlView
      ).toBe("standings");

      // 2. Navigate to unified Configure canvas -> defaults to UNLOCKED and shows '+' FAB menu
      dispatchRacesTopBarCommand({ type: "set-tab", tab: "format" });

      const lockBtnFormat = root.querySelector<HTMLButtonElement>("[data-rc-ui='toggle-lock']")!;
      expect(lockBtnFormat.classList.contains("is-active")).toBe(false);
      const fabFormat = root.querySelector<HTMLElement>(".rc-fab-menu")!;
      expect(fabFormat).not.toBeNull();
      expect(fabFormat.hasAttribute("hidden")).toBe(false);

      // Lock unified Configure canvas explicitly -> hides '+' FAB
      lockBtnFormat.click();
      expect(
        root.querySelector<HTMLButtonElement>("[data-rc-ui='toggle-lock']")!.classList.contains("is-active")
      ).toBe(true);
      expect(root.querySelector<HTMLElement>(".rc-fab-menu")!.hasAttribute("hidden")).toBe(true);

      // 3. Switch to Review -> also a standard page (.races-page) without whiteboard controls!
      dispatchRacesTopBarCommand({ type: "set-tab", tab: "review" });
      const revPage = root.querySelector<HTMLElement>("[data-rc-page='review']")!;
      expect(revPage).not.toBeNull();
      expect(root.querySelector(".races-canvas")).toBeNull();
      expect(root.querySelector("[data-rc-ui='toggle-lock']")).toBeNull();

      // 4. Switch back to Configure -> remembers Configure canvas was LOCKED!
      dispatchRacesTopBarCommand({ type: "set-tab", tab: "format" });
      expect(
        root.querySelector<HTMLButtonElement>("[data-rc-ui='toggle-lock']")!.classList.contains("is-active")
      ).toBe(true);
    } finally {
      view.destroy();
    }
  });

  it("renders streamlined Option A Race Control with header lifecycle switch, pinned bottom-left golden-path primary button, voice-gated announce play button, and Format stage menu overrides", async () => {
    window.history.replaceState(null, "", "/#/races/friday-night-brawl/control");
    const baseRace = buildTwoStageConfiguredRace();
    // Q1-H1 confirmed (1/2 in Stage 1) and Q1-H2 finished (in Review)
    const race = buildTwoStageConfiguredRace({
      activeHeatId: "Q1-H2",
      nextReadyHeatId: "",
      heats: baseRace.heats.map((h) => {
        if (h.id === "Q1-H1") return { ...h, state: "confirmed" };
        if (h.id === "Q1-H2") return { ...h, order: 2, state: "finished" };
        return h;
      }),
    });
    const store = makeStore({
      simulatorRunning: true,
      raceState: race,
      eventState: {
        initialized: true,
        activeRaceId: race.raceId!,
        races: [race],
      },
    });
    const announcer = new Announcer(store);
    Object.defineProperty(announcer, "supported", { value: true, configurable: true });
    announcer.update({ enabled: true });

    const { api, calls } = makeMockApiClient(store);
    const root = mountHtml(`<div id="races-host"></div>`);
    const view = new RacesView(root.querySelector("#races-host")!, store, api, announcer);
    await flushMicrotasks();
    calls.length = 0;

    try {
      const cockpit = () => root.querySelector<HTMLElement>("[data-canvas-panel='cockpit']")!;
      expect(cockpit()).not.toBeNull();

      // Header holds heat shortLabel badge + Close Stage button + 3-way Race Lifecycle switch (no .race-state-pill, no Sim speed)
      const headerEl = cockpit().querySelector<HTMLElement>(".rc-panel-header")!;
      expect(headerEl.querySelectorAll(".race-state-pill")).toHaveLength(0);
      expect(headerEl.textContent).toContain("Q1-H2");
      expect(headerEl.querySelector("[data-race-act='close-stage-modal']")).not.toBeNull();
      expect(headerEl.querySelector(".rc-lifecycle-seg")).not.toBeNull();
      // Megaphone lap-callouts toggle sits inside .race-clock-row right before [data-race-clock], defaulting ON for qualifiers
      const clockRow = cockpit().querySelector<HTMLElement>(".race-clock-row")!;
      expect(clockRow).not.toBeNull();
      const lapCalloutsBtn = clockRow.querySelector<HTMLButtonElement>("[data-toggle-race-lap-callouts]")!;
      expect(lapCalloutsBtn).not.toBeNull();
      expect(lapCalloutsBtn.nextElementSibling?.hasAttribute("data-race-clock")).toBe(true);
      expect(lapCalloutsBtn.getAttribute("aria-pressed")).toBe("true");
      expect(cockpit().querySelector("[data-sim-speed]")).toBeNull();
      expect(cockpit().querySelector("[data-stage-ctrl]")).toBeNull();

      // While race is Active and heat Q1-H2 is "finished" (Review), inner pill shows "Review"
      // and bottom-left primary slot FIRST button is "Confirm Heat", with "Re-run Heat" second
      const innerPillActive = cockpit().querySelector<HTMLElement>(".race-cockpit-title-row .race-state-pill")!;
      expect(innerPillActive.textContent?.trim()).toBe("Review");
      expect(innerPillActive.classList.contains("is-review")).toBe(true);

      const transportBtns = Array.from(
        cockpit().querySelectorAll<HTMLButtonElement>(".race-transport-bar > button")
      );
      expect(transportBtns[0]?.classList.contains("race-btn-primary-slot")).toBe(true);
      expect(transportBtns[0]?.getAttribute("data-ctrl")).toBe("confirm");
      expect(transportBtns[0]?.querySelector(".rc-lbl-full")?.textContent?.trim()).toBe("Confirm Heat");
      expect(transportBtns[1]?.getAttribute("data-ctrl")).toBe("reset");
      expect(transportBtns[1]?.querySelector(".rc-lbl-full")?.textContent?.trim()).toBe("Re-run Heat");

      // Announcer Play button is visible when master announcer is enabled, and disappears when disabled
      expect(cockpit().querySelector("[data-announce-speak]")).not.toBeNull();
      announcer.update({ enabled: false });
      expect(cockpit().querySelector("[data-announce-speak]")).toBeNull();
      announcer.update({ enabled: true });
      expect(cockpit().querySelector("[data-announce-speak]")).not.toBeNull();

      // Flight Line penalty header uses the larger 19px hammer SVG
      const heatlinePanel = root.querySelector<HTMLElement>("[data-canvas-panel='heatline']");
      expect(heatlinePanel).not.toBeNull();
      const penHeadSvg = heatlinePanel!.querySelector("th.col-pen svg");
      expect(penHeadSvg?.getAttribute("width")).toBe("19");

      // Active segment in header is pressed; clicking "Paused" dispatches pause_race via eventAction
      const liveHeaderEl = cockpit().querySelector<HTMLElement>(".rc-panel-header")!;
      const activeBtn = liveHeaderEl.querySelector<HTMLButtonElement>(
        ".is-active[data-race-act='lifecycle-direct']"
      )!;
      expect(activeBtn).not.toBeNull();
      expect(activeBtn.textContent?.trim()).toBe("Active");

      liveHeaderEl.querySelector<HTMLButtonElement>("[data-lifecycle-act='pause_race']")!.click();
      await flushMicrotasks();
      expect(calls.some((c) => c.method === "eventAction")).toBe(true);

      // Simulate Emergency Stop state arriving from backend -> inner pill shows "Stopped", Emergency segment is active, Re-run Heat is hidden
      const emergencyRace = {
        ...race,
        lifecycle: "paused" as const,
        emergencyStopped: true,
        heats: race.heats.map((h) => (h.id === "Q1-H2" ? { ...h, state: "aborted" as const } : h)),
      };
      store.hydrate({
        ...storeSnapshotFrom(store),
        raceState: emergencyRace,
        eventState: { initialized: true, activeRaceId: emergencyRace.raceId!, races: [emergencyRace] },
      });

      expect(cockpit().querySelectorAll(".rc-panel-header .race-state-pill")).toHaveLength(0);
      const stoppedPill = cockpit().querySelector<HTMLElement>(".race-cockpit-title-row .race-state-pill")!;
      expect(stoppedPill.textContent?.trim()).toBe("Stopped");
      expect(stoppedPill.classList.contains("is-stopped")).toBe(true);
      expect(
        cockpit()
          .querySelector<HTMLElement>("[data-lifecycle-act='emergency_stop']")!
          .classList.contains("is-active")
      ).toBe(true);
      expect(cockpit().querySelector("[data-ctrl='reset']")).toBeNull();

      // Transition from Emergency -> Paused (non-emergency) -> "Stopped" clears immediately, and heat controls remain enabled so starting/re-running auto-activates or prompts preemption
      const pausedCleanRace = {
        ...race,
        lifecycle: "paused" as const,
        emergencyStopped: false,
      };
      store.hydrate({
        ...storeSnapshotFrom(store),
        raceState: pausedCleanRace,
        eventState: { initialized: true, activeRaceId: pausedCleanRace.raceId!, races: [pausedCleanRace] },
      });

      const pillAfterClear = cockpit().querySelector<HTMLElement>(".race-cockpit-title-row .race-state-pill")!;
      expect(pillAfterClear.textContent?.trim()).not.toBe("Stopped");
      expect(
        cockpit()
          .querySelector<HTMLElement>("[data-lifecycle-act='pause_race']")!
          .classList.contains("is-active")
      ).toBe(true);
      expect(cockpit().querySelector("[data-ctrl='reset']")).not.toBeNull();

      // Verify ready heat on a Paused race still enables "Start Heat" (auto-activating or prompting preemption)
      const pausedReadyRace = {
        ...pausedCleanRace,
        heats: race.heats.map((h) => (h.id === "Q1-H2" ? { ...h, state: "ready" as const } : h)),
      };
      store.hydrate({
        ...storeSnapshotFrom(store),
        raceState: pausedReadyRace,
        eventState: { initialized: true, activeRaceId: pausedReadyRace.raceId!, races: [pausedReadyRace] },
      });
      const pausedStartBtn = cockpit().querySelector<HTMLButtonElement>("[data-ctrl='start']")!;
      expect(pausedStartBtn).not.toBeNull();
      expect(pausedStartBtn.disabled).toBe(false);

      // Verify ready heat places "Start Heat" FIRST on bottom-left before "Stage Channels", and staged heat shows "Staged" pill
      const readyRace = {
        ...race,
        lifecycle: "active" as const,
        emergencyStopped: false,
        heats: race.heats.map((h) => (h.id === "Q1-H2" ? { ...h, state: "ready" as const } : h)),
      };
      store.hydrate({
        ...storeSnapshotFrom(store),
        raceState: readyRace,
        eventState: { initialized: true, activeRaceId: readyRace.raceId!, races: [readyRace] },
      });
      const readyBtns = Array.from(
        cockpit().querySelectorAll<HTMLButtonElement>(".race-transport-bar > button")
      );
      expect(readyBtns[0]?.getAttribute("data-ctrl")).toBe("start");
      expect(readyBtns[0]?.textContent?.trim()).toBe("Start Heat");

      const stagedRace = {
        ...readyRace,
        heats: readyRace.heats.map((h) => (h.id === "Q1-H2" ? { ...h, state: "staged" as const } : h)),
      };
      store.hydrate({
        ...storeSnapshotFrom(store),
        raceState: stagedRace,
        eventState: { initialized: true, activeRaceId: stagedRace.raceId!, races: [stagedRace] },
      });
      const stagedPill = cockpit().querySelector<HTMLElement>(".race-cockpit-title-row .race-state-pill")!;
      expect(stagedPill.textContent?.trim()).toBe("Staged");
      expect(stagedPill.classList.contains("is-staged")).toBe(true);

      // Clicking the jump-to-editor arrow button focuses the heat in the Configure editor tab
      const jumpBtn = cockpit().querySelector<HTMLButtonElement>("[data-race-act='focus-heat-graph']")!;
      expect(jumpBtn).not.toBeNull();
      jumpBtn.click();
      await flushMicrotasks();
      expect(window.location.hash).toBe("#/races/friday-night-brawl/format/stage-1");
    } finally {
      view.destroy();
      announcer.update({ enabled: false });
    }
  });

  it("keeps Flight Line rows stationary while marshal menu is open, preserves valid laps on single-lap scratch, and blocks queueing in-flight Open Qualifier pilots", async () => {
    window.history.replaceState(null, "", "/#/races/friday-night-brawl/control");
    const laps4 = [
      { crossingId: 10, lapNumber: 0, splitTimeSec: 0.9, cumulativeSec: 0.9, invalidated: false, manual: false },
      { crossingId: 11, lapNumber: 1, splitTimeSec: 11.2, cumulativeSec: 12.1, invalidated: false, manual: false },
      { crossingId: 12, lapNumber: 2, splitTimeSec: 11.4, cumulativeSec: 23.5, invalidated: false, manual: false },
      { crossingId: 13, lapNumber: 3, splitTimeSec: 11.1, cumulativeSec: 34.6, invalidated: false, manual: false },
    ];
    const baseRace = buildTwoStageConfiguredRace({
      activeHeatId: "Q1-H1",
      heats: [
        makeHeat("Q1-H1", {
          id: "Q1-H1",
          shortLabel: "Q1-H1",
          title: "Round 1 Heat 1",
          roundId: "q-r1",
          stageIndex: 1,
          stageFormat: "single_elimination",
          targetLaps: 3,
          state: "finished",
          seats: [
            makeSeat(0, 1, { callsign: "ALPHA", status: "finished", position: 1, lapsCompleted: 3, totalTimeSec: 34.6, laps: laps4 }),
            makeSeat(1, 2, { callsign: "BRAVO", status: "finished", position: 2, lapsCompleted: 3, totalTimeSec: 36.2, laps: laps4 }),
            makeSeat(2, 3, { callsign: "CHARLIE", status: "dnf", statusOverridden: false, position: 3, lapsCompleted: 1, totalTimeSec: 12.1 }),
            makeSeat(3, 4, { callsign: "DELTA", status: "dns", statusOverridden: true, position: 0, lapsCompleted: 0 }),
          ],
        }),
      ],
    });

    const store = makeStore({
      raceState: baseRace,
      eventState: { initialized: true, activeRaceId: baseRace.raceId!, races: [baseRace] },
    });
    const announcer = new Announcer(store);
    const { api } = makeMockApiClient(store);
    const root = mountHtml(`<div id="races-host"></div>`);
    const view = new RacesView(root.querySelector("#races-host")!, store, api, announcer);
    await flushMicrotasks();

    try {
      const getRowCallsigns = () =>
        Array.from(root.querySelectorAll<HTMLElement>("[data-canvas-panel='heatline'] tr.race-seat-row .race-pilot-name strong")).map(
          (el) => el.textContent?.trim()
        );

      expect(getRowCallsigns()).toEqual(["ALPHA", "BRAVO", "CHARLIE", "DELTA"]);

      // 1. Open ALPHA's ☰ marshal menu, then toggle ALPHA across DNS (unranked) and DNF (pos 3) and DQ (unranked):
      // ALPHA's row MUST remain frozen in row index 0 the entire time the menu stays open!
      root.querySelector<HTMLButtonElement>("[data-marshal-menu-toggle='Q1-H1:1']")!.click();
      expect(root.querySelector(".rc-pill-swapper-popover")).not.toBeNull();

      const dnsRace = {
        ...baseRace,
        heats: baseRace.heats.map((h) => ({
          ...h,
          seats: h.seats.map((s) =>
            s.pilotSlotIndex === 1
              ? { ...s, status: "dns" as const, statusOverridden: true, position: 0, lapsCompleted: 0 }
              : s.pilotSlotIndex === 2
                ? { ...s, position: 1 }
                : s.pilotSlotIndex === 3
                  ? { ...s, position: 2 }
                  : s
          ),
        })),
      };
      store.hydrate({
        ...storeSnapshotFrom(store),
        raceState: dnsRace,
        eventState: { initialized: true, activeRaceId: dnsRace.raceId!, races: [dnsRace] },
      });
      expect(getRowCallsigns()).toEqual(["ALPHA", "BRAVO", "CHARLIE", "DELTA"]);
      expect(root.querySelector(".rc-pill-swapper-popover")).not.toBeNull();

      // Closing the menu keeps rows stationary (updating Pos badges in place without jumping rows!),
      // and clicking the header Sort button (`[data-sort-heat-rows]`) in `<th class="col-drag">` sorts by Pos!
      root.querySelector<HTMLButtonElement>("[data-marshal-menu-toggle='Q1-H1:1']")!.click();
      expect(root.querySelector(".rc-pill-swapper-popover")).toBeNull();
      expect(getRowCallsigns()).toEqual(["ALPHA", "BRAVO", "CHARLIE", "DELTA"]);

      const sortBtn = root.querySelector<HTMLButtonElement>(
        "[data-canvas-panel='heatline'] th.col-drag [data-sort-heat-rows='Q1-H1']"
      )!;
      expect(sortBtn).not.toBeNull();
      expect(sortBtn.closest("th")?.nextElementSibling?.textContent?.trim()).toBe("Pos");
      sortBtn.click();
      expect(getRowCallsigns()).toEqual(["BRAVO", "CHARLIE", "ALPHA", "DELTA"]);

      // 2. Single-lap scratch on ALPHA (status === "dnf", statusOverridden === false, 2/3 laps):
      // Renders "Incomplete" (NOT "Crashed Out") and keeps non-scratched lap chips enabled & valid!
      const singleScratchLaps = laps4.map((l) => (l.crossingId === 12 ? { ...l, invalidated: true, lapNumber: -1 } : l));
      const scratchRace = {
        ...baseRace,
        heats: baseRace.heats.map((h) => ({
          ...h,
          seats: h.seats.map((s) =>
            s.pilotSlotIndex === 1
              ? {
                  ...s,
                  status: "dnf" as const,
                  statusOverridden: false,
                  position: 2,
                  lapsCompleted: 2,
                  laps: singleScratchLaps,
                }
              : s.pilotSlotIndex === 2
                ? { ...s, position: 1 }
                : s
          ),
        })),
      };
      store.hydrate({
        ...storeSnapshotFrom(store),
        raceState: scratchRace,
        eventState: { initialized: true, activeRaceId: scratchRace.raceId!, races: [scratchRace] },
      });

      const alphaRow = Array.from(root.querySelectorAll<HTMLElement>("[data-canvas-panel='heatline'] tr.race-seat-row")).find(
        (tr) => tr.querySelector(".race-pilot-name strong")?.textContent?.trim() === "ALPHA"
      )!;
      expect(alphaRow.className).toContain("status-incomplete");
      expect(alphaRow.classList.contains("status-dnf")).toBe(false);
      expect(alphaRow.querySelector(".race-td-status .rc-lbl-full")?.textContent?.trim()).toBe("Incomplete");
      const alphaChips = Array.from(alphaRow.querySelectorAll<HTMLButtonElement>(".race-lap-chip"));
      expect(alphaChips.filter((c) => c.classList.contains("is-invalid"))).toHaveLength(1);
      expect(alphaChips.filter((c) => !c.disabled)).toHaveLength(3);

      // 3. Open Qualifier Flight Queue: pilots actively flying in a running heat show "Flying · OQ-1" and cannot be queued again
      const oqStage = makeStage(1, {
        id: "stage-1",
        index: 1,
        title: "Open Qualifier",
        format: "open_qualifier",
        status: "active",
      });
      const oqRace = makeRaceState({
        raceId: "race-oq",
        lifecycle: "active",
        generated: true,
        config: makeRaceSetupConfig({ eventName: "OQ Session", mainFormat: "open_qualifier" }),
        roster: [1, 2, 3].map((i) => makeEventPilot(i, { callsign: `PILOT${i}` })),
        stages: [oqStage],
        activeStageIndex: 1,
        totalStages: 1,
        activeHeatId: "OQ-1",
        heats: [
          makeHeat("OQ-1", {
            id: "OQ-1",
            shortLabel: "OQ-1",
            title: "Open Qualifier Heat 1",
            stageIndex: 1,
            stageFormat: "open_qualifier",
            state: "running",
            seats: [
              makeSeat(0, 1, { callsign: "PILOT1", status: "racing" }),
              makeSeat(1, 2, { callsign: "PILOT2", status: "racing" }),
            ],
          }),
        ],
      });
      store.hydrate({
        ...storeSnapshotFrom(store),
        raceState: oqRace,
        eventState: { initialized: true, activeRaceId: "race-oq", races: [oqRace] },
      });
      window.history.replaceState(null, "", "/#/races/oq-session/control");
      window.dispatchEvent(new HashChangeEvent("hashchange"));
      await flushMicrotasks();

      const queuePanel = root.querySelector<HTMLElement>("[data-canvas-panel='flightline']")!;
      expect(queuePanel).not.toBeNull();
      expect(queuePanel.textContent).toContain("Flying · OQ-1");
      // Only PILOT3 (not flying) has an enqueue button, and Queue All Ready shows (1)
      const enqueueBtns = queuePanel.querySelectorAll("[data-oq-act='enqueue']");
      expect(enqueueBtns).toHaveLength(1);
      expect(enqueueBtns[0]?.getAttribute("data-pilot-slot")).toBe("3");
      expect(queuePanel.querySelector("[data-oq-act='enqueue_all']")?.textContent).toContain("(1)");
    } finally {
      view.destroy();
    }
  });
});

describe("views/PracticeView, PilotView & TopBar Integration", () => {
  it("prompts to pause an ongoing race when starting a Practice session in PracticeView, then dispatches practiceAction on confirm", async () => {
    replaceAppHash("#/practice");
    const activeRace = buildTwoStageConfiguredRace({
      raceId: "race-live",
      lifecycle: "active",
      emergencyStopped: false,
    });
    const session = makePracticeSession("prac-1", {
      name: "Morning Warmup",
      active: false,
      tags: ["5-inch"],
    });
    const store = makeStore({
      raceState: activeRace,
      eventState: {
        initialized: true,
        activeRaceId: "race-live",
        races: [activeRace],
      },
      practiceState: {
        initialized: true,
        activeSessionId: "",
        selectedSessionId: "prac-1",
        sessions: [session],
      },
    });
    const { api, calls } = makeMockApiClient(store);
    const root = mountHtml(`<div id="live-host"></div>`);
    const view = new PracticeView(root.querySelector("#live-host")!, store, api);

    try {
      expect(root.textContent).toContain("Morning Warmup");
      const openBtn = root.querySelector<HTMLButtonElement>("[data-practice-act='open-session']")!;
      expect(openBtn).not.toBeNull();
      openBtn.click();
      await flushMicrotasks();

      const startBtn = root.querySelector<HTMLButtonElement>("[data-practice-act='start-session']")!;
      expect(startBtn).not.toBeNull();

      // Clicking Start while a race is ongoing opens ConfirmPreemptModal instead of immediately starting
      startBtn.click();
      const modal = document.querySelector<HTMLElement>(".slaprf-modal-backdrop");
      expect(modal).not.toBeNull();
      expect(modal!.textContent).toContain("Friday Night Brawl");
      expect(calls.filter((c) => c.method === "practiceAction")).toHaveLength(0);

      // Confirming preempt modal invokes practiceAction
      modal!.querySelector<HTMLButtonElement>("[data-preempt-ok]")!.click();
      await flushMicrotasks();
      expect(calls.some((c) => c.method === "practiceAction")).toBe(true);
    } finally {
      view.destroy();
    }
  });

  it("mounts PilotView scoped analytics and renders personal best, consistency, lap comparison, and section splits", () => {
    const laps = [
      makeLap(1, 1, 1, 12.8, {
        isBestLap: false,
        sectors: [
          makeSectorSplit(0, 1, 2, 4.3),
          makeSectorSplit(1, 2, 3, 4.4),
          makeSectorSplit(2, 3, 1, 4.1),
        ],
      }),
      makeLap(2, 1, 2, 12.1, {
        isBestLap: true,
        sectors: [
          makeSectorSplit(0, 1, 2, 4.0, { badge: "BEST" }),
          makeSectorSplit(1, 2, 3, 4.1, { badge: "BEST" }),
          makeSectorSplit(2, 3, 1, 4.0, { badge: "BEST" }),
        ],
      }),
      makeLap(3, 1, 3, 12.4, {
        isBestLap: false,
        sectors: [
          makeSectorSplit(0, 1, 2, 4.1),
          makeSectorSplit(1, 2, 3, 4.3, { deltaToBestSec: 0.2 }),
          makeSectorSplit(2, 3, 1, 4.0),
        ],
      }),
    ];
    const session = makePracticeSession("prac-analytics", {
      name: "Track Day",
      active: true,
      laps,
    });
    const store = makeStore({
      pilots: [makePilot(1, { callsign: "Vortex" }), makePilot(2, { callsign: "Blaze" })],
      gates: [makeGate(1), makeGate(2), makeGate(3)],
      laps,
      practiceState: {
        initialized: true,
        activeSessionId: "prac-analytics",
        selectedSessionId: "prac-analytics",
        sessions: [session],
      },
    });

    setAnalyticsScope({ kind: "practice", id: "prac-analytics" });
    focusAnalyticsPilotForScope("practice", "prac-analytics", 1);
    window.history.replaceState(null, "", "/#/pilot/practices/track-day");

    const root = mountHtml(`<div id="pilot-host"></div>`);
    const view = new PilotView(root.querySelector("#pilot-host")!, store);

    try {
      expect(root.textContent).toContain("Vortex");
      expect(root.textContent).toContain("12.10");
      expect(root.querySelector("[data-slot='compare']")?.innerHTML.length).toBeGreaterThan(20);
      expect(root.querySelector("[data-slot='section-stats']")?.innerHTML.length).toBeGreaterThan(20);
    } finally {
      view.destroy();
    }
  });

  it("mounts TopBar with Router + Announcer and updates breadcrumbs on route navigation", () => {
    window.history.replaceState(null, "", "/#/races");
    const store = makeStore();
    const { api } = makeMockApiClient(store);
    const router = new Router();
    const announcer = new Announcer(store);
    const root = mountHtml(`<header id="topbar-host" style="width:1280px"></header>`);
    const topbar = new TopBar(root.querySelector("#topbar-host")!, store, api, router, announcer);

    try {
      expect(root.textContent).toContain("Race");

      router.navigateSection("pilots");
      window.dispatchEvent(new HashChangeEvent("hashchange"));
      expect(window.location.hash).toContain("#/pilots");
      expect(root.textContent).toContain("Pilots");
    } finally {
      topbar.destroy();
      router.clearListeners();
      announcer.update({ enabled: false });
    }
  });

  it("supports clickable all-laps modal with neon-green consecutive-3, hammer penalty cycling, 4-way status dropdown, Re-run Heat modal, Close Stage modal, and Open Qualifier fair rotation + Away queue", async () => {
    window.localStorage.setItem(
      "slaprf.races.controlLayout.v2",
      JSON.stringify({
        controlPanels: {
          cockpit: { x: 0, y: 0, visible: true, collapsed: false, zIndex: 950, userMoved: false },
          heatline: { x: 0, y: 214, visible: true, collapsed: false, zIndex: 960, userMoved: false },
        },
      })
    );
    window.history.replaceState(null, "", "/#/races/oq-friday/control");

    const sevenLaps = [
      { crossingId: 101, lapNumber: 0, splitTimeSec: 1.4, timestampUs: 1_400_000 },
      { crossingId: 102, lapNumber: 1, splitTimeSec: 13.5, timestampUs: 14_900_000 },
      { crossingId: 103, lapNumber: 2, splitTimeSec: 11.2, timestampUs: 26_100_000 },
      { crossingId: 104, lapNumber: 3, splitTimeSec: 11.1, timestampUs: 37_200_000 },
      { crossingId: 105, lapNumber: 4, splitTimeSec: 11.3, timestampUs: 48_500_000 },
      { crossingId: 106, lapNumber: 5, splitTimeSec: 12.8, timestampUs: 61_300_000 },
      { crossingId: 107, lapNumber: 6, splitTimeSec: 12.9, timestampUs: 74_200_000 },
    ];

    const oqRace = buildTwoStageConfiguredRace({
      raceId: "oq-1",
      lifecycle: "active",
      activeStageIndex: 1,
      activeHeatId: "OQ-H2",
      config: {
        ...buildTwoStageConfiguredRace().config,
        eventName: "OQ Friday",
        format: "open_qualifier",
        qualifyingMetric: "consecutive_3",
      },
      stages: [
        {
          id: "stg-oq",
          index: 1,
          title: "Open Qualifier",
          format: "open_qualifier",
          status: "active",
          order: 1,
          prerequisitesMet: true,
          settings: { qualifyingMetric: "consecutive_3", maxPacksPerPilot: 0 },
        },
        {
          id: "stg-finals",
          index: 2,
          title: "Top 4 Finals",
          format: "single_elimination",
          status: "pending",
          order: 2,
          prerequisitesMet: false,
        },
      ],
      stageConnections: [
        {
          id: "sc-1-2",
          fromStageId: "stg-oq",
          toStageId: "stg-finals",
          fromStageIndex: 1,
          toStageIndex: 2,
          rule: "top_n",
          count: 4,
        },
      ],
      roster: [
        { slotIndex: 1, callsign: "Alpha", color: "#38bdf8", seed: 1, checkedIn: true, attendance: "active" },
        { slotIndex: 2, callsign: "Bravo", color: "#f472b6", seed: 2, checkedIn: true, attendance: "active" },
        { slotIndex: 3, callsign: "Charlie", color: "#fbbf24", seed: 3, checkedIn: true, attendance: "away" },
      ],
      heats: [
        {
          id: "OQ-H1",
          stageIndex: 1,
          stageFormat: "open_qualifier",
          roundNumber: 1,
          heatNumber: 1,
          order: 1,
          title: "OQ Heat 1",
          shortLabel: "OQ-H1",
          state: "confirmed",
          startMode: "staggered",
          targetLaps: 0,
          timeLimitSec: 120,
          elapsedSec: 120,
          expectedWinners: 0,
          seats: [
            {
              seatIndex: 0,
              pilotSlotIndex: 1,
              callsign: "Alpha",
              color: "#38bdf8",
              channel: 1,
              frequencyMhz: 5658,
              status: "finished",
              position: 1,
              lapsCompleted: 6,
              totalTimeSec: 74.2,
              bestLapSec: 11.1,
              penaltySec: 0,
              laps: sevenLaps,
            },
          ],
        },
        {
          id: "OQ-H2",
          stageIndex: 1,
          stageFormat: "open_qualifier",
          roundNumber: 1,
          heatNumber: 2,
          order: 2,
          title: "OQ Heat 2",
          shortLabel: "OQ-H2",
          state: "finished",
          startMode: "staggered",
          targetLaps: 0,
          timeLimitSec: 120,
          elapsedSec: 90,
          expectedWinners: 0,
          seats: [
            {
              seatIndex: 0,
              pilotSlotIndex: 1,
              callsign: "Alpha",
              color: "#38bdf8",
              channel: 1,
              frequencyMhz: 5658,
              status: "finished",
              position: 1,
              lapsCompleted: 6,
              totalTimeSec: 74.2,
              bestLapSec: 11.1,
              penaltySec: 0,
              laps: sevenLaps,
            },
          ],
        },
      ],
    });

    const store = makeStore({
      simulatorRunning: true,
      raceState: oqRace,
      eventState: {
        initialized: true,
        activeRaceId: "oq-1",
        races: [oqRace],
      },
    });
    const announcer = new Announcer(store);
    announcer.update({ enabled: true, qualifierLapCallouts: true });
    const { api, calls } = makeMockApiClient(store);
    const root = mountHtml(`<div id="races-oq-host"></div>`);
    const view = new RacesView(root.querySelector("#races-oq-host")!, store, api, announcer);
    await flushMicrotasks();
    calls.length = 0;

    try {
      // 1. Inflated stored z-indices (950/960) are normalized back into compact range (< 50)
      const cockpitPanel = root.querySelector<HTMLElement>("[data-canvas-panel='cockpit']")!;
      expect(Number(cockpitPanel.style.zIndex)).toBeLessThan(50);

      // 2. Open Qualifier Flight Queue has All | Queued | Flying | Away filter bar (no "X active" badge),
      //    rotates Bravo (0 heats flown) ABOVE Alpha (just flew OQ-H1 & OQ-H2),
      //    and places Charlie (marked Away) in the bottom Away section with a "Ready" button
      const fqPanel = root.querySelector<HTMLElement>("[data-canvas-panel='flightline']")!;
      expect(fqPanel.querySelector(".rc-panel-header")?.textContent).not.toContain("active");
      const fqFilterBtns = Array.from(
        fqPanel.querySelectorAll<HTMLButtonElement>("[data-oq-queue-filter]")
      );
      expect(fqFilterBtns.map((b) => b.textContent?.trim())).toEqual([
        "All",
        "Queued",
        "Flying",
        "Away",
      ]);

      const oqBox = root.querySelector<HTMLElement>("[data-open-qual-flightline='1']")!;
      expect(oqBox).not.toBeNull();
      const oqRows = Array.from(oqBox.querySelectorAll<HTMLElement>("[data-oq-pilot-slot]"));
      expect(oqRows.map((r) => Number(r.dataset.oqPilotSlot))).toEqual([2, 1, 3]);
      expect(oqRows[0].querySelector("[data-att-status='away']")).not.toBeNull();
      expect(oqRows[2].dataset.oqAwayRow).toBe("1");
      expect(oqRows[2].querySelector("[data-att-status='active']")?.textContent?.trim()).toBe("Ready");

      // Filtering Flight Queue by "Away" hides active rows and shows Charlie
      fqPanel.querySelector<HTMLButtonElement>("[data-oq-queue-filter='away']")!.click();
      const oqRowsAfterAway = Array.from(
        root.querySelectorAll<HTMLElement>("[data-open-qual-flightline='1'] [data-oq-pilot-slot]")
      );
      expect(oqRowsAfterAway.filter((r) => !r.hidden).map((r) => Number(r.dataset.oqPilotSlot))).toEqual([3]);
      root.querySelector<HTMLButtonElement>("[data-oq-queue-filter='all']")!.click();

      // 3. Flight Line drops trailing Controls column in favor of thin leading drag-handle column,
      //    hammer penalty cell cycles penalty on click, and Status column opens 4-way pill-swapper dropdown
      const heatline = root.querySelector<HTMLElement>("[data-canvas-panel='heatline']")!;
      expect(heatline.querySelector(".race-marshal-more-btn")).toBeNull();
      expect(heatline.querySelector(".race-edit-laps-btn")).toBeNull();
      expect(heatline.querySelector("th.race-th-marshal")).toBeNull();
      expect(heatline.querySelector("td.race-td-controls")).toBeNull();
      expect(heatline.querySelector("td.col-drag [data-seat-drag-handle]")).not.toBeNull();

      const penBtn = heatline.querySelector<HTMLButtonElement>("td.col-pen .race-pen-hammer-btn")!;
      expect(penBtn).not.toBeNull();
      penBtn.click();
      await flushMicrotasks();
      expect(calls.some((c) => c.method === "raceMarshal" && (c.args[0] as { penaltySec?: number }).penaltySec === 5)).toBe(true);

      const statusTrigger = heatline.querySelector<HTMLButtonElement>("td.race-td-status .race-status-trigger")!;
      expect(statusTrigger).not.toBeNull();
      expect(statusTrigger.classList.contains("race-state-pill")).toBe(true);
      statusTrigger.click();
      const statusItems = Array.from(
        root.querySelectorAll<HTMLButtonElement>(".is-status-popover .rc-pill-swapper-option")
      );
      expect(statusItems.map((el) => el.getAttribute("data-marshal"))).toEqual([
        "set_dns",
        "set_dnf",
        "set_dq",
      ]);
      expect(statusItems[1].textContent?.trim()).toBe("Crashed Out");
      statusItems[1].click(); // Crashed Out
      await flushMicrotasks();
      expect(calls.some((c) => c.method === "raceMarshal" && (c.args[0] as { action?: string }).action === "set_dnf")).toBe(true);

      // 4. Clicking the NASCAR checkered flag button in Lap Timings opens the RSSI & Lap Timings Editor directly
      //    with Best 3-Lap (33.60s), neon-green .is-best-consec pins on L2, L3, L4 (11.2 + 11.1 + 11.3 = 33.60s),
      //    and neon-green .is-best-consec-time on their split times in the bottom table
      const flagBtn = root.querySelector<HTMLButtonElement>(".race-lap-flag-btn[data-open-lap-editor='1']")!;
      expect(flagBtn).not.toBeNull();
      flagBtn.click();
      const lapEdModal = document.querySelector<HTMLElement>(".lap-editor-modal")!;
      expect(lapEdModal).not.toBeNull();
      expect(lapEdModal.querySelector(".lap-ed-metrics-strip")?.textContent).toContain("33.60s");
      const consecPinIds = Array.from(
        lapEdModal.querySelectorAll<SVGGElement>("g.lap-ed-pin.is-best-consec")
      ).map((g) => Number(g.getAttribute("data-crossing-pin")));
      expect(consecPinIds).toEqual([103, 104, 105]);
      const consecSplitTexts = Array.from(
        lapEdModal.querySelectorAll<HTMLElement>(".lap-ed-table .is-best-consec-time")
      ).map((el) => el.textContent?.trim());
      expect(consecSplitTexts).toEqual(["11.20s", "11.10s", "11.30s"]);
      // Clicking Cross Out inside the RSSI editor stages the crossing toggle and Save commits it
      document.querySelector<HTMLButtonElement>("[data-lap-ed-toggle='103']")!.click();
      document.querySelector<HTMLButtonElement>("[data-lap-ed-save]")!.click();
      await flushMicrotasks();
      await flushMicrotasks();
      expect(calls.some((c) => c.method === "raceMarshal" && (c.args[0] as { crossingId?: number }).crossingId === 103)).toBe(true);
      document.querySelector<HTMLButtonElement>("[data-lap-ed-close]")!.click();
      expect(document.querySelector(".lap-editor-modal")).toBeNull();

      // 5. Clicking Re-run Heat opens a proper ConfirmModal (no inline confirm span inside cockpit)
      const rerunBtn = root.querySelector<HTMLButtonElement>("[data-ctrl='reset']")!;
      rerunBtn.click();
      expect(root.querySelector(".race-inline-confirm")).toBeNull();
      const rerunModal = document.querySelector<HTMLElement>(".slaprf-modal-backdrop")!;
      expect(rerunModal).not.toBeNull();
      expect(rerunModal.textContent).toContain("Re-run OQ-H2?");
      rerunModal.querySelector<HTMLButtonElement>("[data-modal-cancel]")!.click();

      // 6. Clicking Close Stage opens context-dependent Open Qualifier Close Stage modal explaining Stage 2 seeding
      const closeStageBtn = root.querySelector<HTMLButtonElement>("[data-race-act='close-stage-modal']")!;
      expect(closeStageBtn.disabled).toBe(false);
      closeStageBtn.click();
      const closeModal = document.querySelector<HTMLElement>(".slaprf-modal-backdrop")!;
      expect(closeModal).not.toBeNull();
      expect(closeModal.textContent).toContain("Close Open Qualifier");
      expect(closeModal.textContent).toContain("Stage 2: Top 4 Finals");
      closeModal.querySelector<HTMLButtonElement>("[data-modal-confirm]")!.click();
      await flushMicrotasks();
      expect(calls.some((c) => c.method === "stageControl" && c.args[0] === "complete_stage_early")).toBe(true);
    } finally {
      view.destroy();
      announcer.update({ enabled: false });
      document.querySelectorAll(".slaprf-modal-backdrop").forEach((el) => el.remove());
    }
  });

  it("covers countdown clock, 2-col bin-packing, All signal pill, schedule subtitle removal, and Review status dropdown + grayed-out confirmed rows", async () => {
    // 1. Countdown clock when timeLimitSec > 0, count-up when unlimited
    expect(formatHeatClockDisplay({ elapsedSec: 30.0, timeLimitSec: 120 })).toBe("01:30.0");
    expect(formatHeatClockDisplay({ elapsedSec: 125.0, timeLimitSec: 120 })).toBe("00:00.0");
    expect(formatHeatClockDisplay({ elapsedSec: 42.5, timeLimitSec: 0 })).toBe("00:42.5");

    // 2. 2-column bin-packing order for Open Qualifier (2w, 2w, 1w|1w, 2w, 2w)
    const packedOq = computeBinPackedControlLayout([
      { id: "cockpit", span: 2, visible: true, userMoved: false, x: 0, y: 0, width: 1180, height: 260 },
      { id: "heatline", span: 2, visible: true, userMoved: false, x: 0, y: 0, width: 1180, height: 348 },
      { id: "flightline", span: 1, visible: true, userMoved: false, x: 0, y: 0, width: 578, height: 360 },
      { id: "schedule", span: 1, visible: true, userMoved: false, x: 0, y: 0, width: 578, height: 360 },
      { id: "pilots", span: 1, visible: false, userMoved: false, x: 0, y: 0, width: 400, height: 360 },
      { id: "standings", span: 2, visible: true, userMoved: false, x: 0, y: 0, width: 1180, height: 360 },
      { id: "signals", span: 2, visible: true, userMoved: false, x: 0, y: 0, width: 1180, height: 420 },
    ]);
    expect(packedOq.cockpit).toEqual({ x: 64, y: 72 });
    expect(packedOq.heatline).toEqual({ x: 64, y: 354 });
    expect(packedOq.flightline).toEqual({ x: 64, y: 724 });
    expect(packedOq.schedule).toEqual({ x: 666, y: 724 });
    expect(packedOq.standings).toEqual({ x: 64, y: 1106 });
    expect(packedOq.signals).toEqual({ x: 64, y: 1488 });

    // 3. Control & Review UI verification
    const hConfirmed = makeHeat("Q1-1", {
      order: 1,
      shortLabel: "Q1-1",
      title: "Qualifying Round 1 · Heat 1",
      state: "confirmed",
      canUnlock: true,
      timeLimitSec: 120,
      elapsedSec: 45,
      executedAtMs: 1700000000000,
      seats: [
        makeSeat(1, 1, { callsign: "Alpha", channel: 1, status: "finished", position: 1 }),
        makeSeat(2, 2, { callsign: "Bravo", channel: 3, status: "finished", position: 2 }),
      ],
    });
    const hRunning = makeHeat("Q1-2", {
      order: 2,
      shortLabel: "Q1-2",
      title: "Qualifying Round 1 · Heat 2",
      state: "running",
      timeLimitSec: 120,
      elapsedSec: 25,
      seats: [
        makeSeat(1, 1, { callsign: "Alpha", channel: 1, status: "racing" }),
        makeSeat(2, 2, { callsign: "Bravo", channel: 3, status: "racing" }),
      ],
    });
    const race = makeRaceState({
      raceId: "batch12-race",
      generated: true,
      mode: "race",
      lifecycle: "active",
      activeStageIndex: 1,
      activeHeatId: "Q1-2",
      config: makeRaceSetupConfig({ eventName: "Batch 12 Cup" }),
      stages: [makeStage(1, { format: "qualifying", status: "active" })],
      heats: [hConfirmed, hRunning],
    });

    const store = makeStore({
      pilots: [makePilot(1, { callsign: "Alpha" }), makePilot(2, { callsign: "Bravo" })],
      gates: [makeGate(1)],
      raceState: race,
      eventState: {
        initialized: true,
        activeRaceId: "batch12-race",
        races: [race],
      },
    });
    const { api, calls } = makeMockApiClient(store);
    const announcer = new Announcer(store);
    window.history.replaceState(null, "", "/#/races/batch-12-cup/control");

    const root = mountHtml(`<div id="batch12-host" style="width:1440px;height:900px"></div>`);
    const view = new RacesView(root.querySelector("#batch12-host")!, store, api, announcer);
    await flushMicrotasks();
    calls.length = 0;

    try {
      // Countdown clock displays 01:35.0 (120 - 25) instead of 00:25.0
      const clockText = root.querySelector<HTMLElement>("[data-race-clock]")?.textContent ?? "";
      expect(clockText).toBe("01:35.0");

      // Signal panel offers an "All" pill alongside individual pilot pills (first pilot active by default)
      const allSigPill = root.querySelector<HTMLButtonElement>('[data-race-sig-pilot="all"]');
      expect(allSigPill).not.toBeNull();
      expect(allSigPill!.classList.contains("is-active")).toBe(false);
      const firstSigPill = root.querySelector<HTMLButtonElement>('[data-race-sig-pilot="1"]');
      expect(firstSigPill).not.toBeNull();
      expect(firstSigPill!.classList.contains("is-active")).toBe(true);

      // Schedule panel does NOT render .rc-sched-sub under Q1-1
      const schedPanel = root.querySelector<HTMLElement>('[data-canvas-panel="schedule"]');
      expect(schedPanel).not.toBeNull();
      expect(schedPanel!.querySelector(".rc-sched-sub")).toBeNull();

      // While Q1-2 is running, pilot Status pill is "Racing", and overriding to DNS then reopening offers "Racing" (set_racing)
      const liveStatusTrigger = root.querySelector<HTMLButtonElement>(
        '[data-canvas-panel="heatline"] td.race-td-status .race-status-trigger'
      )!;
      expect(liveStatusTrigger.querySelector(".rc-lbl-full")?.textContent?.trim()).toBe("Racing");
      liveStatusTrigger.click();
      const liveStatusOpts = Array.from(
        root.querySelectorAll<HTMLButtonElement>(".is-status-popover .rc-pill-swapper-option")
      );
      expect(liveStatusOpts.map((el) => el.getAttribute("data-marshal"))).toEqual([
        "set_dns",
        "set_dnf",
        "set_dq",
      ]);
      liveStatusTrigger.click();

      // Switch to Review tab -> Confirmed heat table has .is-confirmed-locked, Executed Heats has a plain Status pill (no dropdown), and Heat Review has a sideways Review | Confirmed toggle
      root.querySelector<HTMLElement>('[data-race-tab="review"]')!.click();
      await flushMicrotasks();

      const reviewHeatPanel = root.querySelector<HTMLElement>('[data-canvas-panel="review_heat"]')!;
      expect(reviewHeatPanel.querySelector(".race-heat-table.is-confirmed-locked")).not.toBeNull();
      expect(reviewHeatPanel.querySelector('[data-ctrl="confirm"]')).toBeNull();

      const execTable = root.querySelector<HTMLElement>(".rc-executed-heats-table")!;
      expect(execTable).not.toBeNull();
      expect(execTable.querySelectorAll("thead th").length).toBe(4);
      expect(execTable.querySelector("[data-toggle-review-status-menu]")).toBeNull();
      expect(execTable.querySelector("button.race-state-pill")).toBeNull();
      const plainStatusPill = execTable.querySelector<HTMLElement>("span.race-state-pill");
      expect(plainStatusPill?.textContent).toContain("Confirmed");

      // Toggle sideways switcher in Heat Review from "Confirmed" -> "Review" -> calls raceControl("unlock", "Q1-1")
      const statusToggle = reviewHeatPanel.querySelector<HTMLElement>("[data-review-status-toggle]")!;
      expect(statusToggle).not.toBeNull();
      const confirmSegBtn = statusToggle.querySelector<HTMLButtonElement>('[data-set-review-status="confirm"]')!;
      const reviewSegBtn = statusToggle.querySelector<HTMLButtonElement>('[data-set-review-status="unlock"]')!;
      expect(confirmSegBtn.classList.contains("is-active")).toBe(true);
      expect(reviewSegBtn.classList.contains("is-active")).toBe(false);

      reviewSegBtn.click();
      await flushMicrotasks();
      expect(calls.some((c) => c.method === "raceControl" && c.args[0] === "unlock" && c.args[1] === "Q1-1")).toBe(true);
    } finally {
      view.destroy();
      announcer.update({ enabled: false });
    }
  });

  it("displays a normal 5s -> 0s countdown to the race controller and shows Beeped @ Xs once the randomized horn fires", async () => {
    const countdownHeat = makeHeat("Q1-1", {
      order: 1,
      state: "countdown",
      countdownDurationSec: 5,
      countdownRemainingSec: 3.8,
      timeLimitSec: 120,
      targetLaps: 3,
    });
    const race = makeRaceState({
      raceId: "cd-race",
      mode: "race",
      lifecycle: "active",
      activeHeatId: "Q1-1",
      heats: [countdownHeat],
    });
    race.config.eventName = "Countdown Cup";
    race.config.countdownSec = 5;

    const store = makeStore({
      pilots: [makePilot(1, { callsign: "Alpha" }), makePilot(2, { callsign: "Bravo" })],
      gates: [makeGate(1)],
      raceState: race,
      eventState: {
        initialized: true,
        activeRaceId: "cd-race",
        races: [race],
      },
    });
    const { api, calls } = makeMockApiClient(store);
    const announcer = new Announcer(store);
    window.history.replaceState(null, "", "/#/races/countdown-cup/control");

    const root = mountHtml(`<div id="cd-race-host" style="width:1440px;height:900px"></div>`);
    const view = new RacesView(root.querySelector("#cd-race-host")!, store, api, announcer);
    await flushMicrotasks();

    try {
      const clockText = root.querySelector<HTMLElement>("[data-race-clock]")?.textContent ?? "";
      expect(/^00:03\.[78]$/.test(clockText)).toBe(true);
      expect(root.querySelector<HTMLElement>("[data-race-clock-sub]")?.textContent).toBe("");
      expect(root.querySelector("[data-race-beep-pill]")).toBeNull();

      // Verify arming pause state holds clock at 00:05.0 ("Arming quads…") before countdown begins
      const armingHeat = {
        ...countdownHeat,
        countdownRemainingSec: 5,
        countdownArmRemainingSec: 3.5,
      };
      store.ingestRace({ ...race, heats: [armingHeat] });
      await flushMicrotasks();
      expect(root.querySelector<HTMLElement>("[data-race-clock]")?.textContent).toBe("00:05.0");
      expect(root.querySelector<HTMLElement>("[data-race-clock-sub]")?.textContent).toBe(
        "Arming quads…"
      );

      // Simulate start horn firing early at 1.4s remaining on the 5s -> 0s countdown:
      // Zero "Beeped @" pill is shown — race controller simply observes the clock directly.
      const runningHeat = {
        ...countdownHeat,
        state: "running" as const,
        countdownRemainingSec: 0,
        countdownArmRemainingSec: 0,
        countdownBeeped: true,
        countdownBeepAtSec: 1.4,
        elapsedSec: 0.2,
      };
      const runningRace = { ...race, heats: [runningHeat] };
      store.ingestRace(runningRace);
      await flushMicrotasks();

      expect(root.querySelector("[data-race-beep-pill]")).toBeNull();

      // Verify loud-horn button is disabled when Announcer is OFF, and speaks "Lap announcements off" / "Lap announcements on" when ON
      const spokenTexts: string[] = [];
      const origSpeak = window.speechSynthesis?.speak?.bind(window.speechSynthesis);
      if (window.speechSynthesis) {
        window.speechSynthesis.speak = ((utt: SpeechSynthesisUtterance) => {
          spokenTexts.push(utt.text);
        }) as typeof window.speechSynthesis.speak;
      }
      try {
        const getHornBtn = () => root.querySelector<HTMLButtonElement>("[data-toggle-race-lap-callouts]")!;
        announcer.update({ enabled: false });
        await flushMicrotasks();
        expect(getHornBtn().disabled).toBe(true);

        const stageFmt = getHornBtn().dataset.toggleRaceLapCallouts || "";
        announcer.update({
          enabled: true,
          qualifierLapCallouts: true,
          raceLapCallouts: true,
        });
        await flushMicrotasks();
        expect(getHornBtn().disabled).toBe(false);
        expect(announcer.isLapCalloutsActiveForStage(stageFmt)).toBe(true);

        getHornBtn().click();
        expect(announcer.isLapCalloutsActiveForStage(stageFmt)).toBe(false);
        expect(document.body.textContent).toContain("Lap timing announcements off");

        getHornBtn().click();
        expect(announcer.isLapCalloutsActiveForStage(stageFmt)).toBe(true);
        expect(document.body.textContent).toContain("Lap timing announcements on");
      } finally {
        if (window.speechSynthesis && origSpeak) {
          window.speechSynthesis.speak = origSpeak;
        }
      }
    } finally {
      view.destroy();
      announcer.update({ enabled: false });
    }
  });

  it("counts down smoothly in Race Control when no timing hardware or telemetry stream is active", async () => {
    const origPerfNow = performance.now.bind(performance);
    let fakePerfMs = 50_000;
    performance.now = () => fakePerfMs;

    const countdownHeat = makeHeat("W1-1", {
      order: 1,
      state: "countdown",
      countdownDurationSec: 5,
      countdownRemainingSec: 5,
      countdownStartUs: 10_000_000,
      timeLimitSec: 120,
      targetLaps: 3,
    });
    const race = makeRaceState({
      raceId: "offline-clock-race",
      mode: "race",
      lifecycle: "active",
      activeHeatId: "W1-1",
      heats: [countdownHeat],
    });

    const store = makeStore({
      simulatorRunning: false,
      serverTimestampUs: 10_000_000,
      pilots: [makePilot(1, { callsign: "Alpha" })],
      gates: [],
      timers: [],
      raceState: race,
      eventState: {
        initialized: true,
        activeRaceId: "offline-clock-race",
        races: [race],
      },
    });
    const { api } = makeMockApiClient(store);
    window.history.replaceState(null, "", "/#/races/offline-clock-race/control");

    const root = mountHtml(`<div id="offline-clock-host" style="width:1440px;height:900px"></div>`);
    const view = new RacesView(root.querySelector("#offline-clock-host")!, store, api);
    await flushMicrotasks();

    try {
      expect(root.querySelector<HTMLElement>("[data-race-clock]")?.textContent).toBe("00:05.0");

      // Advance 1.6s of wall time with zero telemetry packets and zero /v1/status polls
      fakePerfMs += 1_600;
      (view as unknown as { updateLiveClockDom: () => void }).updateLiveClockDom();
      expect(root.querySelector<HTMLElement>("[data-race-clock]")?.textContent).toBe("00:03.4");

      // Transition to running heat via WebSocket race push carrying serverTimestampUs
      const runningHeat = {
        ...countdownHeat,
        state: "running" as const,
        countdownRemainingSec: 0,
        startToneUs: 13_500_000,
        elapsedSec: 0,
      };
      store.ingestRace({ ...race, heats: [runningHeat] }, null, null, 13_500_000);
      await flushMicrotasks();
      expect(root.querySelector<HTMLElement>("[data-race-clock]")?.textContent).toBe("02:00.0");

      // Advance 4.3s of wall time with zero telemetry packets -> counts down to 01:55.7
      fakePerfMs += 4_300;
      (view as unknown as { updateLiveClockDom: () => void }).updateLiveClockDom();
      expect(root.querySelector<HTMLElement>("[data-race-clock]")?.textContent).toBe("01:55.7");
    } finally {
      performance.now = origPerfNow;
      view.destroy();
    }
  });

  it("keeps Review & Flight Line rows stationary when laps/positions change and re-sorts via the header arrow before Pos", async () => {
    const hDone = makeHeat("Q1-1", {
      order: 1,
      shortLabel: "Q1-1",
      state: "finished",
      executedAtMs: 1700000000000,
      targetLaps: 2,
      seats: [
        makeSeat(1, 1, {
          callsign: "Alpha",
          channel: 1,
          status: "finished",
          position: 1,
          lapsCompleted: 2,
          lapTimesMs: [10000, 10200],
        }),
        makeSeat(2, 2, {
          callsign: "Bravo",
          channel: 3,
          status: "finished",
          position: 2,
          lapsCompleted: 2,
          lapTimesMs: [11000, 11200],
        }),
      ],
    });
    const race = makeRaceState({
      raceId: "sort-race",
      generated: true,
      mode: "race",
      lifecycle: "active",
      activeStageIndex: 1,
      activeHeatId: "Q1-1",
      config: makeRaceSetupConfig({ eventName: "Sort Cup" }),
      stages: [makeStage(1, { format: "qualifying", status: "active" })],
      heats: [hDone],
    });

    const store = makeStore({
      pilots: [makePilot(1, { callsign: "Alpha" }), makePilot(2, { callsign: "Bravo" })],
      gates: [makeGate(1)],
      raceState: race,
      eventState: {
        initialized: true,
        activeRaceId: "sort-race",
        races: [race],
      },
    });
    const { api, calls } = makeMockApiClient(store);
    const announcer = new Announcer(store);
    window.history.replaceState(null, "", "/#/races/sort-cup/review");

    const root = mountHtml(`<div id="sort-race-host" style="width:1440px;height:900px"></div>`);
    const view = new RacesView(root.querySelector("#sort-race-host")!, store, api, announcer);
    await flushMicrotasks();

    try {
      const getReviewRowCallsigns = () =>
        Array.from(
          root.querySelectorAll<HTMLElement>('[data-canvas-panel="review_heat"] tbody tr[data-seat-index]')
        ).map((tr) => tr.querySelector(".race-pilot-name strong")?.textContent?.trim() ?? "");
      const getReviewRowPositions = () =>
        Array.from(
          root.querySelectorAll<HTMLElement>('[data-canvas-panel="review_heat"] tbody tr[data-seat-index] td.col-pos')
        ).map((td) => td.textContent?.trim() ?? "");

      expect(getReviewRowCallsigns()).toEqual(["Alpha", "Bravo"]);
      expect(getReviewRowPositions()).toEqual(["1", "2"]);

      // Simulate crossing out a lap on Alpha so Bravo becomes Pos 1 and Alpha becomes Pos 2:
      // Rows must stay stationary (Alpha still top row, Bravo second row) while Pos updates in place!
      const hAfterCrossOut = {
        ...hDone,
        seats: [
          {
            ...hDone.seats[0],
            position: 2,
            lapsCompleted: 1,
            lapTimesMs: [10000],
            invalidatedLaps: [{ lapIndex: 2, lapTimeMs: 10200 }],
          },
          {
            ...hDone.seats[1],
            position: 1,
          },
        ],
      };
      store.ingestRace({ ...race, heats: [hAfterCrossOut] });
      await flushMicrotasks();

      expect(getReviewRowCallsigns()).toEqual(["Alpha", "Bravo"]);
      expect(getReviewRowPositions()).toEqual(["2", "1"]);

      // Clicking the sort arrow in the first header column (before Pos) re-sorts rows by Pos (1, 2)
      const sortBtn = root.querySelector<HTMLButtonElement>(
        '[data-canvas-panel="review_heat"] thead th.col-drag [data-sort-heat-rows="Q1-1"][data-sort-table-scope="review"]'
      )!;
      expect(sortBtn).not.toBeNull();
      sortBtn.click();
      await flushMicrotasks();

      expect(getReviewRowCallsigns()).toEqual(["Bravo", "Alpha"]);
      expect(getReviewRowPositions()).toEqual(["1", "2"]);
    } finally {
      view.destroy();
      announcer.update({ enabled: false });
    }
  });

  it("dispatches reopen_race from Race Control header when tournament is completed and unlocks controls", async () => {
    window.localStorage.setItem(
      "slaprf.races.controlLayout.v2",
      JSON.stringify({
        controlPanels: {
          cockpit: { x: 0, y: 0, visible: true, collapsed: false, zIndex: 950, userMoved: false },
          heatline: { x: 0, y: 214, visible: true, collapsed: false, zIndex: 960, userMoved: false },
        },
      })
    );
    location.hash = "#/races/friday-night/control";

    const gfRound = makeRound("gf-r1", {
      stageIndex: 2,
      round: 1,
      column: 1,
      bracketLane: "finals",
      stageFormat: "single_elimination",
      title: "Grand Final",
    });
    const gfHeat = makeHeat("GF-1", {
      id: "GF-1",
      roundId: "gf-r1",
      stageIndex: 2,
      stageFormat: "single_elimination",
      bracketLane: "finals",
      order: 1,
      title: "Grand Final",
      shortLabel: "GF-1",
      state: "confirmed",
      canUnlock: true,
      targetLaps: 3,
      seats: [
        makeSeat(0, 1, {
          callsign: "Alpha",
          channel: 1,
          status: "finished",
          position: 1,
          lapsCompleted: 3,
        }),
      ],
    });
    const completedRace = buildTwoStageConfiguredRace({
      raceId: "race-done-1",
      generated: true,
      mode: "race",
      lifecycle: "completed",
      isComplete: true,
      activeStageIndex: 2,
      activeHeatId: "GF-1",
      config: makeRaceSetupConfig({ eventName: "Friday Night" }),
      stages: [
        makeStage(1, { id: "stage-1", index: 1, title: "Qualifying", format: "qualifying", status: "completed", prerequisitesMet: true }),
        makeStage(2, { id: "stage-2", index: 2, title: "Finals", format: "single_elimination", status: "completed", prerequisitesMet: true }),
      ],
      rounds: [gfRound],
      heats: [gfHeat],
    });
    const store = makeStore({
      practiceState: { initialized: true, activeSessionId: "", selectedSessionId: "", sessions: [] },
      raceState: completedRace,
      eventState: {
        initialized: true,
        activeRaceId: "race-done-1",
        races: [completedRace],
      },
    });
    const { api } = makeMockApiClient(store);
    const origEventAction = api.eventAction.bind(api);
    let reopenPayload: Record<string, unknown> | null = null;
    api.eventAction = async (payload) => {
      if (payload.action !== "race_lifecycle" || payload.lifecycleAction !== "reopen_race") {
        return origEventAction(payload);
      }
      reopenPayload = payload as unknown as Record<string, unknown>;
      const reopened = {
        ...completedRace,
        lifecycle: "active" as const,
        isComplete: false,
        stages: [
          completedRace.stages[0],
          { ...completedRace.stages[1], status: "active" as const },
        ],
        heats: [
          {
            ...completedRace.heats[0],
            state: "finished" as const,
            canUnlock: false,
          },
        ],
      };
      store.hydrate({
        ...storeSnapshotFrom(store),
        raceState: reopened,
        eventState: {
          initialized: true,
          activeRaceId: "race-done-1",
          races: [reopened],
        },
      });
    };
    const announcer = new Announcer(store);
    announcer.update({ enabled: false });

    const root = mountHtml(`<div id="races-reopen-host" style="width:1440px;height:900px"></div>`);
    const view = new RacesView(root.querySelector("#races-reopen-host")!, store, api, announcer);
    await flushMicrotasks();

    try {
      const reopenBtn = root.querySelector<HTMLButtonElement>(
        '[data-canvas-panel="cockpit"] [data-race-act="lifecycle-direct"][data-lifecycle-act="reopen_race"]'
      );
      expect(reopenBtn).not.toBeNull();
      reopenBtn!.click();
      await flushMicrotasks();

      expect(reopenPayload?.["action"]).toBe("race_lifecycle");
      expect(reopenPayload?.["raceId"]).toBe("race-done-1");
      expect(reopenPayload?.["lifecycleAction"]).toBe("reopen_race");
      expect(
        root.querySelector('[data-canvas-panel="cockpit"] [data-ctrl="confirm"][data-heat-id="GF-1"]')
      ).not.toBeNull();
      expect(
        root.querySelector('[data-canvas-panel="cockpit"] [data-ctrl="reset"][data-heat-id="GF-1"]')
      ).not.toBeNull();
    } finally {
      view.destroy();
    }
  });

  it("renders Race Control status notice box above bottom bar when progression is blocked or paused, and keeps confirmed strip accurate", async () => {
    location.hash = "#/races/oq-notice-test/control";
    const makeOqRace = (overrides?: Partial<ReturnType<typeof buildTwoStageConfiguredRace>>) =>
      buildTwoStageConfiguredRace({
        raceId: "oq-notice-1",
        lifecycle: "active",
        activeStageIndex: 1,
        activeHeatId: "OQ-H1",
        nextReadyHeatId: "",
        config: {
          ...buildTwoStageConfiguredRace().config,
          eventName: "OQ Notice Test",
        },
        stages: [
          {
            id: "stg-oq",
            index: 1,
            title: "Open Qualifier",
            format: "open_qualifier",
            status: "active",
            order: 1,
            prerequisitesMet: true,
          },
        ],
        stageConnections: [],
        roster: [
          { slotIndex: 1, callsign: "Alpha", color: "#38bdf8", seed: 1, checkedIn: true, attendance: "active" },
          { slotIndex: 2, callsign: "Bravo", color: "#f472b6", seed: 2, checkedIn: true, attendance: "active" },
        ],
        heats: [
          {
            id: "OQ-H1",
            stageIndex: 1,
            stageFormat: "open_qualifier",
            roundNumber: 1,
            heatNumber: 1,
            order: 1,
            title: "OQ Heat 1",
            shortLabel: "OQ-H1",
            state: "confirmed",
            startMode: "staggered",
            targetLaps: 0,
            timeLimitSec: 120,
            elapsedSec: 120,
            expectedWinners: 0,
            seats: [
              {
                seatIndex: 0,
                pilotSlotIndex: 1,
                callsign: "Alpha",
                color: "#38bdf8",
                channel: 1,
                frequencyMhz: 5658,
                status: "finished",
                position: 1,
                lapsCompleted: 5,
                totalTimeSec: 60.0,
                bestLapSec: 11.5,
                penaltySec: 0,
                laps: [],
              },
            ],
          },
        ],
        ...overrides,
      });

    const initialRace = makeOqRace();
    const store = makeStore({
      simulatorRunning: true,
      raceState: initialRace,
      eventState: {
        initialized: true,
        activeRaceId: "oq-notice-1",
        races: [initialRace],
      },
    });
    const announcer = new Announcer(store);
    announcer.update({ enabled: false });
    const { api } = makeMockApiClient(store);
    const root = mountHtml(`<div id="races-oq-notice-host" style="width:1440px;height:900px"></div>`);
    const view = new RacesView(root.querySelector("#races-oq-notice-host")!, store, api, announcer);
    await flushMicrotasks();

    const hydrateRace = (nextRace: ReturnType<typeof makeOqRace>) => {
      store.hydrate({
        ...storeSnapshotFrom(store),
        raceState: nextRace,
        eventState: {
          initialized: true,
          activeRaceId: "oq-notice-1",
          races: [nextRace],
        },
      });
    };

    try {
      const cockpit = () => root.querySelector<HTMLElement>('[data-canvas-panel="cockpit"]')!;

      // 1. Open Qualifier confirmed with no queued heats:
      //    - Notice box appears directly above .race-cockpit-bottom with info icon + "Please queue up more pilots..."
      //    - Right-hand controller strip does NOT claim "click Next Heat"
      const noticeOqEmpty = cockpit().querySelector<HTMLElement>("[data-race-cockpit-notice]");
      expect(noticeOqEmpty).not.toBeNull();
      expect(noticeOqEmpty!.nextElementSibling?.classList.contains("race-cockpit-bottom")).toBe(true);
      expect(noticeOqEmpty!.querySelector(".race-cockpit-notice-icon svg")).not.toBeNull();
      expect(noticeOqEmpty!.textContent).toContain("Please queue up more pilots");
      const rightStripOqEmpty = cockpit().querySelector<HTMLElement>("[data-race-controller-strip]")!;
      expect(rightStripOqEmpty.textContent).toContain("waiting for pilots to be queued");
      expect(rightStripOqEmpty.textContent).not.toContain("Next Heat");

      // 2. When a next heat IS queued (OQ-H2 staged), notice box disappears and Next Heat + accurate strip appear
      hydrateRace(
        makeOqRace({
          nextReadyHeatId: "OQ-H2",
          heats: [
            ...initialRace.heats,
            {
              ...initialRace.heats[0],
              id: "OQ-H2",
              heatNumber: 2,
              order: 2,
              title: "OQ Heat 2",
              shortLabel: "OQ-H2",
              state: "staged",
            },
          ],
        })
      );
      const placeholderNotice = cockpit().querySelector<HTMLElement>("[data-race-cockpit-notice]");
      expect(placeholderNotice).not.toBeNull();
      expect(placeholderNotice!.classList.contains("is-placeholder")).toBe(true);
      const nextHeatBtn = cockpit().querySelector<HTMLButtonElement>("[data-load-next-ready='1']");
      expect(nextHeatBtn).not.toBeNull();
      expect(nextHeatBtn!.disabled).toBe(false);
      // Complete Qualifier button lives in Race Control transport bar (not in Flight Queue)
      const completeInCockpit = cockpit().querySelector<HTMLButtonElement>("[data-oq-act='complete_qualifier']");
      const completeInFlightQueue = root.querySelector("[data-open-qual-flightline] [data-oq-act='complete_qualifier']");
      expect(completeInCockpit).not.toBeNull();
      expect(completeInFlightQueue).toBeNull();
      expect(cockpit().querySelector("[data-race-controller-strip]")?.textContent).toContain("Next Heat");

      // 3. When race is paused, notice box tells director to mark the race as Active
      hydrateRace(
        makeOqRace({
          lifecycle: "paused",
          statusReason: "Race paused",
          activeHeatId: "OQ-H2",
          heats: [
            initialRace.heats[0],
            {
              ...initialRace.heats[0],
              id: "OQ-H2",
              heatNumber: 2,
              order: 2,
              title: "OQ Heat 2",
              shortLabel: "OQ-H2",
              state: "staged",
            },
          ],
        })
      );
      const pausedNotice = cockpit().querySelector<HTMLElement>("[data-race-cockpit-notice]");
      expect(pausedNotice).not.toBeNull();
      expect(pausedNotice!.textContent).toContain("mark the race as Active above to continue running heats");

      // 4. When stage is closed early in a multi-stage race (Stage 2 disconnected), notice box says stage is closed + Reopen Stage button appears
      hydrateRace(
        makeOqRace({
          lifecycle: "active",
          stages: [
            {
              id: "stg-oq",
              index: 1,
              title: "Open Qualifier",
              format: "open_qualifier",
              status: "completed",
              completedEarly: true,
              order: 1,
              prerequisitesMet: true,
            },
            {
              id: "stg-s2",
              index: 2,
              title: "Finals",
              format: "single_elimination",
              status: "pending",
              dangling: true,
              order: 2,
              prerequisitesMet: false,
            },
          ],
        })
      );
      const closedStageNotice = cockpit().querySelector<HTMLElement>("[data-race-cockpit-notice]");
      expect(closedStageNotice).not.toBeNull();
      expect(closedStageNotice!.textContent).toContain("This race is completed");
      expect(closedStageNotice!.textContent).toContain("Reopen Race");
      expect(cockpit().querySelector("[data-stage-ctrl='reopen_stage_early']")).not.toBeNull();
    } finally {
      view.destroy();
    }
  });
});

describe("PracticeView two-step lap deletion and per-pilot lap clearing", () => {
  it("scratches a lap first to reveal inline delete, renumbers on delete, and clears all laps for the selected pilot on desktop and mobile", async () => {
    const pilots = [
      makePilot(1, { callsign: "FAERRY", channel: 1, enabled: true }),
      makePilot(2, { callsign: "NOVA", channel: 2, enabled: true }),
    ];
    const gates = [
      makeGate(1, { name: "Start/Finish", trackOrder: 1 }),
      makeGate(2, { name: "Split-S", trackOrder: 2 }),
    ];
    const laps = [
      makeLap(101, 1, 1, 14.5, {
        callsign: "FAERRY",
        isBestLap: false,
        deltaToBest: 3.3,
        sectors: [
          makeSectorSplit(0, 1, 2, 7.2),
          makeSectorSplit(1, 2, 1, 7.3),
        ],
      }),
      makeLap(102, 1, 2, 11.2, {
        callsign: "FAERRY",
        isBestLap: true,
        deltaToBest: 0,
        sectors: [
          makeSectorSplit(0, 1, 2, 5.5, { badge: "OVERALL_BEST" }),
          makeSectorSplit(1, 2, 1, 5.7, { badge: "OVERALL_BEST" }),
        ],
      }),
      makeLap(103, 1, 3, 12.8, {
        callsign: "FAERRY",
        isBestLap: false,
        deltaToBest: 1.6,
        sectors: [
          makeSectorSplit(0, 1, 2, 6.3),
          makeSectorSplit(1, 2, 1, 6.5),
        ],
      }),
      makeLap(201, 2, 1, 12.1, {
        callsign: "NOVA",
        isBestLap: true,
        deltaToBest: 0,
        sectors: [
          makeSectorSplit(0, 1, 2, 6.0, { badge: "PERSONAL_BEST" }),
          makeSectorSplit(1, 2, 1, 6.1, { badge: "PERSONAL_BEST" }),
        ],
      }),
    ];
    const sess = makePracticeSession("prac-del-1", {
      name: "Evening Practice",
      active: true,
      trackInitialized: true,
      trackSnapshot: gates,
      pilots: [
        { slotIndex: 1, channel: 1 },
        { slotIndex: 2, channel: 2 },
      ],
      laps: structuredClone(laps),
    });
    replaceAppHash("#/practice");
    const store = makeStore({
      pilots,
      gates,
      laps: structuredClone(laps),
      practiceState: {
        initialized: true,
        activeSessionId: "prac-del-1",
        selectedSessionId: "prac-del-1",
        sessions: [sess],
      },
    });
    const { api, calls } = makeMockApiClient(store);

    const root = mountHtml('<div id="prac-del-root"></div>');
    const host = root.querySelector<HTMLElement>("#prac-del-root")!;
    const view = new PracticeView(host, store, api);
    view.onActivate();
    await flushMicrotasks();

    try {
      host.querySelector<HTMLButtonElement>("[data-practice-act='open-session']")!.click();
      await flushMicrotasks();

      // Switch to Practice -> Laps tab (mounts PilotPanel/PilotLaps for Desktop AND mobile sectors table for Mobile)
      host.querySelector<HTMLButtonElement>("[data-practice-mobile-tab='laps']")!.click();
      await flushMicrotasks();
      await new Promise((r) =>
        window.requestAnimationFrame(() => window.requestAnimationFrame(() => r(null)))
      );

      // 1. Desktop PilotLaps: fixed-width columns, no clear-all icon in Lap <th>, and normal valid rows hide [data-practice-delete-lap]
      const desktopTable = host.querySelector<HTMLElement>(".practice-laps-table")!;
      expect(desktopTable).not.toBeNull();
      expect(desktopTable.querySelector("[data-practice-clear-pilot-laps]")).toBeNull();
      expect(desktopTable.querySelector("th.col-lap-num")).not.toBeNull();
      expect(desktopTable.querySelector("th.col-lap-time")).not.toBeNull();
      expect(desktopTable.querySelector("th.col-vs-best")).not.toBeNull();
      expect(desktopTable.querySelector("[data-practice-delete-lap]")).toBeNull();

      // 2. Step 1 of two-step delete: click Lap 2 (lapId 102) -> scratches it AND reveals inline delete button
      const lap102Toggle = desktopTable.querySelector<HTMLButtonElement>(
        "button.lap-num-toggle[data-practice-toggle-lap='102']"
      )!;
      expect(lap102Toggle).not.toBeNull();
      lap102Toggle.click();
      await flushMicrotasks();

      const scratchedRow = desktopTable.querySelector<HTMLElement>("tr[data-lap-row='102']")!;
      expect(scratchedRow.classList.contains("is-invalidated")).toBe(true);
      const inlineDelBtn = scratchedRow.querySelector<HTMLButtonElement>(
        "button.lap-delete-btn[data-practice-delete-lap='102']"
      );
      expect(inlineDelBtn).not.toBeNull();
      expect(
        calls.some(
          (c) =>
            c.method === "practiceAction" &&
            (c.args[0] as { action?: string; lapId?: number })?.action === "toggle_session_lap" &&
            (c.args[0] as { lapId?: number })?.lapId === 102
        )
      ).toBe(true);

      // 3. Step 2 of two-step delete: click inline delete button -> removes lapId 102, renumbers remaining Pilot 1 laps 1..2, promotes 12.8s to PB
      inlineDelBtn!.click();
      await flushMicrotasks();

      expect(desktopTable.querySelector("tr[data-lap-row='102']")).toBeNull();
      const p1Remaining = store.selectedPracticeSession!.laps.filter((l) => l.slotIndex === 1);
      expect(p1Remaining.map((l) => ({ id: l.lapId, num: l.lapNumber, best: l.isBestLap }))).toEqual([
        { id: 101, num: 1, best: false },
        { id: 103, num: 2, best: true },
      ]);
      expect(
        calls.some(
          (c) =>
            c.method === "practiceAction" &&
            (c.args[0] as { action?: string; lapId?: number })?.action === "delete_session_lap" &&
            (c.args[0] as { lapId?: number })?.lapId === 102
        )
      ).toBe(true);

      // 4. Mobile Laps table (.practice-sectors-table): also enforces two-step delete AND header clear-all button
      const mobileTable = host.querySelector<HTMLElement>(".practice-sectors-table")!;
      expect(mobileTable).not.toBeNull();
      expect(mobileTable.querySelector("[data-practice-delete-lap]")).toBeNull();

      // Scratch lap 101 on mobile -> delete icon appears; click again on lap number -> restores and hides delete icon
      mobileTable
        .querySelector<HTMLButtonElement>("button.lap-num-toggle[data-practice-toggle-lap='101']")!
        .click();
      await flushMicrotasks();
      expect(
        host.querySelector(".practice-sectors-table [data-practice-delete-lap='101']")
      ).not.toBeNull();

      host
        .querySelector<HTMLButtonElement>(
          ".practice-sectors-table button.lap-num-toggle[data-practice-toggle-lap='101']"
        )!
        .click();
      await flushMicrotasks();
      expect(
        host.querySelector(".practice-sectors-table [data-practice-delete-lap='101']")
      ).toBeNull();
      expect(
        host.querySelector(".practice-sectors-table [data-practice-clear-pilot-laps]")
      ).toBeNull();
      expect(host.querySelector(".practice-sectors-table th.col-mobile-lap-num")).not.toBeNull();
      expect(host.querySelector(".practice-sectors-table th.col-lap-time")).not.toBeNull();
      expect(host.querySelector(".practice-sectors-table th.col-vs-best")).not.toBeNull();
    } finally {
      document.querySelectorAll(".slaprf-modal-backdrop").forEach((m) => m.remove());
      view.destroy();
    }
  });

  it("displays >3 sections in Practice Laps with sideways inner-section scrolling, chevrons, and hidden scrollbars", async () => {
    const pilots = [makePilot(1, { callsign: "FAERRY", channel: 1, enabled: true })];
    const gates = [
      makeGate(1, { name: "Start", trackOrder: 1 }),
      makeGate(2, { name: "Split-S", trackOrder: 2 }),
      makeGate(3, { name: "Corkscrew", trackOrder: 3 }),
      makeGate(4, { name: "Ladder", trackOrder: 4 }),
      makeGate(5, { name: "FinishSweep", trackOrder: 5 }),
    ];
    const laps = [
      makeLap(301, 1, 1, 18.45, {
        callsign: "FAERRY",
        isBestLap: true,
        deltaToBest: 0,
        sectors: [
          makeSectorSplit(0, 1, 2, 3.51, { badge: "OVERALL_BEST" }),
          makeSectorSplit(1, 2, 3, 3.62, { badge: "PERSONAL_BEST" }),
          makeSectorSplit(2, 3, 4, 3.74),
          makeSectorSplit(3, 4, 5, 3.81),
          makeSectorSplit(4, 5, 1, 3.77),
        ],
      }),
    ];
    const sess = makePracticeSession("prac-sec-5", {
      name: "5-Section Track",
      active: true,
      trackInitialized: true,
      trackSnapshot: gates,
      pilots: [{ slotIndex: 1, channel: 1 }],
      laps: structuredClone(laps),
    });
    replaceAppHash("#/practice");
    const store = makeStore({
      pilots,
      gates,
      laps: structuredClone(laps),
      practiceState: {
        initialized: true,
        activeSessionId: "prac-sec-5",
        selectedSessionId: "prac-sec-5",
        sessions: [sess],
      },
    });
    const { api, calls } = makeMockApiClient(store);

    const root = mountHtml('<div id="prac-sec-scroll-root" style="width:960px"></div>');
    const host = root.querySelector<HTMLElement>("#prac-sec-scroll-root")!;
    const view = new PracticeView(host, store, api);
    view.onActivate();
    await flushMicrotasks();

    try {
      host.querySelector<HTMLButtonElement>("[data-practice-act='open-session']")!.click();
      await flushMicrotasks();
      host.querySelector<HTMLButtonElement>("[data-practice-mobile-tab='laps']")!.click();
      await flushMicrotasks();
      await new Promise((r) =>
        window.requestAnimationFrame(() => window.requestAnimationFrame(() => r(null)))
      );

      // 1. Desktop PilotLaps: fits all 5 sections inline on wide viewports without forced horizontal scroll
      const desktopShell = host.querySelector<HTMLElement>(
        ".practice-laps-card .laps-inner-scroll-shell"
      )!;
      expect(desktopShell).not.toBeNull();
      expect(desktopShell.classList.contains("has-sector-overflow")).toBe(false);
      expect(desktopShell.querySelectorAll("th.col-sector").length).toBe(5);
      expect(
        window.getComputedStyle(desktopShell.querySelector<HTMLElement>("th.col-lap-num")!).position
      ).toBe("sticky");
      expect(
        window.getComputedStyle(desktopShell.querySelector<HTMLElement>("th.col-lap-time")!).position
      ).toBe("sticky");

      const desktopLeftCue = desktopShell.querySelector<HTMLButtonElement>(".laps-sec-cue.is-left")!;
      const desktopRightCue = desktopShell.querySelector<HTMLButtonElement>(".laps-sec-cue.is-right")!;
      expect(desktopLeftCue.hidden).toBe(true);
      expect(desktopRightCue.hidden).toBe(true);
      expect(
        desktopShell.querySelector("tr[data-lap-row='301']")!.classList.contains("is-invalidated")
      ).toBe(false);
      expect(calls.some((c) => c.method === "practiceAction")).toBe(false);

      // 2. Mobile Laps picker & sectors table: all 5 sections checked by default (no 3-section cap)
      const mobileHost = host.querySelector<HTMLElement>("[data-slot='mobile-sectors']")!;
      mobileHost.style.setProperty("display", "flex", "important");
      mobileHost.style.flexDirection = "column";
      mobileHost.style.width = "380px";
      await new Promise((r) => window.requestAnimationFrame(() => window.requestAnimationFrame(() => r(null))));

      const checkRows = Array.from(
        mobileHost.querySelectorAll<HTMLButtonElement>("[data-practice-sector-toggle]")
      );
      expect(checkRows.length).toBe(5);
      expect(checkRows.every((btn) => btn.getAttribute("aria-checked") === "true")).toBe(true);
      expect(checkRows.every((btn) => !btn.disabled)).toBe(true);

      const mobileShell = mobileHost.querySelector<HTMLElement>(".laps-inner-scroll-shell")!;
      const mobileVp = mobileShell.querySelector<HTMLElement>(".laps-inner-scroll-viewport")!;
      const mobileLeftCue = mobileShell.querySelector<HTMLButtonElement>(".laps-sec-cue.is-left")!;
      const mobileRightCue = mobileShell.querySelector<HTMLButtonElement>(".laps-sec-cue.is-right")!;
      expect(mobileShell.classList.contains("has-sector-overflow")).toBe(true);
      expect(mobileShell.querySelectorAll("th.col-mobile-sector").length).toBe(5);
      expect(mobileLeftCue.hidden).toBe(true);
      expect(mobileRightCue.hidden).toBe(false);

      mobileRightCue.click();
      await flushMicrotasks();
      expect(mobileVp.scrollLeft).toBeGreaterThan(0);
      expect(mobileLeftCue.hidden).toBe(false);

      // Unchecking 2 sections down to 3 disables overflow and hides both chevrons
      checkRows[3].click();
      mobileHost.querySelectorAll<HTMLButtonElement>("[data-practice-sector-toggle]")[4].click();
      await flushMicrotasks();
      const updatedMobileShell = mobileHost.querySelector<HTMLElement>(".laps-inner-scroll-shell")!;
      expect(updatedMobileShell.querySelectorAll("th.col-mobile-sector").length).toBe(3);
      expect(updatedMobileShell.classList.contains("has-sector-overflow")).toBe(false);
      expect(
        updatedMobileShell.querySelector<HTMLButtonElement>(".laps-sec-cue.is-left")!.hidden
      ).toBe(true);
      expect(
        updatedMobileShell.querySelector<HTMLButtonElement>(".laps-sec-cue.is-right")!.hidden
      ).toBe(true);

      // 3. Mobile KPI + Clear Pilot Laps strip & Desktop Clear Pilot Laps button
      const desktopClearBtn = host.querySelector<HTMLButtonElement>(
        '.practice-laps-card [data-action="clear-pilot-laps"]'
      )!;
      expect(desktopClearBtn).not.toBeNull();
      expect(desktopClearBtn.disabled).toBe(false);

      const mobileStrip = mobileHost.querySelector<HTMLElement>(".practice-mobile-laps-strip")!;
      expect(mobileStrip).not.toBeNull();
      const pillarLabels = Array.from(
        mobileStrip.querySelectorAll<HTMLElement>(".practice-mobile-pillar-label")
      ).map((el) => el.textContent?.trim());
      expect(pillarLabels).toEqual(["Last lap", "Fastest", "Average", "Consistency"]);

      const mobileClearBtn = mobileStrip.querySelector<HTMLButtonElement>(
        "[data-practice-clear-pilot-laps='1']"
      )!;
      expect(mobileClearBtn).not.toBeNull();
      expect(mobileClearBtn.disabled).toBe(false);

      const mobileCardBefore = mobileHost.querySelector<HTMLElement>(
        ".practice-sectors-table-card"
      )!;
      const heightWithLaps = Math.round(mobileCardBefore.getBoundingClientRect().height);
      expect(heightWithLaps >= 200).toBe(true);

      mobileClearBtn.click();
      await flushMicrotasks();
      const confirmBtn = document.querySelector<HTMLButtonElement>(
        ".slaprf-modal-backdrop [data-modal-confirm]"
      )!;
      expect(confirmBtn).not.toBeNull();
      confirmBtn.click();
      await flushMicrotasks();

      const clearCall = calls.find(
        (c) =>
          c.method === "practiceAction" &&
          (c.args[0] as { action?: string })?.action === "clear_pilot_laps"
      );
      expect(clearCall).toBeDefined();
      expect(clearCall!.args[0]).toEqual({
        action: "clear_pilot_laps",
        sessionId: "prac-sec-5",
        slotIndex: 1,
      });
      expect(
        mobileHost.querySelector<HTMLButtonElement>("[data-practice-clear-pilot-laps='1']")!
          .disabled
      ).toBe(true);
      const mobileCardAfter = mobileHost.querySelector<HTMLElement>(
        ".practice-sectors-table-card"
      )!;
      const heightWhenEmpty = Math.round(mobileCardAfter.getBoundingClientRect().height);
      expect(heightWhenEmpty).toBe(heightWithLaps);

      // 4. Crossing the Start/Finish gate flips Pillar 1 from "Last lap" into live "Lap 1" clock
      //    AND immediately prepends the in-progress Lap 1 row even with 0 completed laps
      expect(
        mobileHost.querySelector<HTMLElement>("[data-mobile-lap-clock-label]")!.textContent?.trim()
      ).toBe("Last lap");
      expect(mobileHost.querySelector("tr[data-live-lap-row]")).toBeNull();

      // Re-check all 5 mobile sections (re-query after each click since renderMobileSectorsPanel updates host.innerHTML)
      for (;;) {
        const unchecked = mobileHost.querySelector<HTMLButtonElement>(
          '[data-practice-sector-toggle][aria-checked="false"]'
        );
        if (!unchecked) break;
        unchecked.click();
      }
      await flushMicrotasks();

      store.ingestCrossing(
        makeCrossing(401, 1, 1, 305_000_000, { isStartFinish: true, startedLap: true })
      );
      store.ingestTelemetry({ timerId: 1, seqNum: 1, timestampUs: 308_400_000, rssi: [-80] });
      await new Promise((r) => window.setTimeout(r, 120));
      const clockPillar = mobileHost.querySelector<HTMLElement>("[data-mobile-lap-clock-pillar]")!;
      expect(clockPillar.classList.contains("is-live")).toBe(true);
      const clockLabelEl = clockPillar.querySelector<HTMLElement>("[data-mobile-lap-clock-label]")!;
      const fastestLabelEl = mobileHost.querySelectorAll<HTMLElement>(
        ".practice-mobile-pillar-label"
      )[1]!;
      expect(clockLabelEl.textContent?.trim()).toBe("Lap 1");
      expect(clockLabelEl.children.length).toBe(0);
      expect(window.getComputedStyle(clockLabelEl).color).toBe(
        window.getComputedStyle(fastestLabelEl).color
      );
      expect(window.getComputedStyle(clockLabelEl).textAlign).toBe("center");
      expect(window.getComputedStyle(fastestLabelEl).textAlign).toBe("center");
      const clockValEl = clockPillar.querySelector<HTMLElement>("[data-mobile-lap-clock-val]")!;
      expect(window.getComputedStyle(clockValEl).textAlign).toBe("center");
      expect(clockValEl.textContent?.startsWith("00:03.")).toBe(true);
      expect(
        mobileHost.querySelector<HTMLButtonElement>("[data-practice-clear-pilot-laps='1']")!
          .disabled
      ).toBe(false);

      // Both mobile and desktop tables immediately show in-progress Lap 1 row (bright white number, no green LED)
      const mobileLiveRow1 = mobileHost.querySelector<HTMLTableRowElement>(
        "tr[data-live-lap-row='1']"
      )!;
      const desktopLiveRow1 = host.querySelector<HTMLTableRowElement>(
        ".practice-laps-card tr[data-live-lap-row='1']"
      )!;
      expect(mobileLiveRow1).not.toBeNull();
      expect(desktopLiveRow1).not.toBeNull();
      expect(mobileLiveRow1.querySelector(".lap-num-live")!.children.length).toBe(0);
      expect(desktopLiveRow1.querySelector(".lap-num-live")!.children.length).toBe(0);
      expect(
        mobileLiveRow1
          .querySelectorAll<HTMLElement>("td.col-mobile-sector")
          .length
      ).toBe(5);
      expect(
        mobileLiveRow1.querySelector<HTMLElement>("td.col-lap-time")!.textContent?.trim()
      ).toBe("···");
      expect(
        mobileLiveRow1.querySelector<HTMLElement>("td.col-vs-best")!.textContent?.trim()
      ).toBe("·");

      // 5. Progressive section splits fill in cell-by-cell as pilot crosses T1 (gate 2) and T2 (gate 3)
      store.ingestCrossing(makeCrossing(402, 2, 1, 308_510_000));
      store.ingestCrossing(makeCrossing(403, 3, 1, 312_130_000));
      await flushMicrotasks();

      const mobileCellsMid = Array.from(
        mobileHost.querySelectorAll<HTMLElement>("tr[data-live-lap-row='1'] td.col-mobile-sector")
      ).map((td) => td.textContent?.trim());
      expect(mobileCellsMid).toEqual(["3.510", "3.620", "···", "·", "·"]);

      const desktopCellsMid = Array.from(
        host.querySelectorAll<HTMLElement>(
          ".practice-laps-card tr[data-live-lap-row='1'] td.col-sector"
        )
      ).map((td) => td.textContent?.trim());
      expect(desktopCellsMid).toEqual(["3.510", "3.620", "···", "·", "·"]);

      // 6. Completing Lap 1 (even when exit telemetry is 650 ms ahead of peak timestamp, and crossing arrives 45 ms before lap!)
      //    fills in S5 + Lap time + vs best in place with ZERO blanking flash, holds ~1.1 s, then clears and inserts below
      store.ingestCrossing(makeCrossing(404, 4, 1, 315_600_000));
      store.ingestCrossing(makeCrossing(405, 5, 1, 319_200_000));
      store.ingestTelemetry({ timerId: 1, seqNum: 2, timestampUs: 323_650_000, rssi: [-82] });
      store.ingestCrossing(makeCrossing(406, 1, 1, 323_000_000, { isStartFinish: true }));
      await flushMicrotasks();

      // Right after "crossing" arrives (BEFORE "lap" arrives!), Row #1 already shows 18.000 & 3.800 — NEVER blanks to "···"!
      const preLapRowMobile = mobileHost.querySelector<HTMLTableRowElement>(
        "tr.is-in-progress[data-live-lap-row='1']"
      )!;
      expect(preLapRowMobile).not.toBeNull();
      expect(
        Array.from(preLapRowMobile.querySelectorAll<HTMLElement>("td.col-mobile-sector")).map(
          (td) => td.textContent?.trim()
        )
      ).toEqual(["3.510", "3.620", "3.470", "3.600", "3.800"]);
      expect(
        preLapRowMobile.querySelector<HTMLElement>("td.col-lap-time")!.textContent?.trim()
      ).toBe("18.000");

      await new Promise((r) => window.setTimeout(r, 45));
      store.ingestLap({
        lapId: 501,
        slotIndex: 1,
        callsign: "Maverick",
        lapNumber: 1,
        lapTimeSec: 18.0,
        deltaToBest: 0,
        completedAtUs: 323_000_000,
        isBestLap: true,
        sectors: [
          { sectorIndex: 0, fromGateId: 1, toGateId: 2, label: "S1", splitSeconds: 3.51, deltaToBestSec: 0, exitSpeedMph: 45, badge: "OVERALL_BEST" },
          { sectorIndex: 1, fromGateId: 2, toGateId: 3, label: "S2", splitSeconds: 3.62, deltaToBestSec: 0, exitSpeedMph: 44, badge: "OVERALL_BEST" },
          { sectorIndex: 2, fromGateId: 3, toGateId: 4, label: "S3", splitSeconds: 3.47, deltaToBestSec: 0, exitSpeedMph: 46, badge: "OVERALL_BEST" },
          { sectorIndex: 3, fromGateId: 4, toGateId: 5, label: "S4", splitSeconds: 3.6, deltaToBestSec: 0, exitSpeedMph: 45, badge: "OVERALL_BEST" },
          { sectorIndex: 4, fromGateId: 5, toGateId: 1, label: "S5", splitSeconds: 3.8, deltaToBestSec: 0, exitSpeedMph: 47, badge: "OVERALL_BEST" },
        ],
      });
      await flushMicrotasks();

      // Immediately on finish (<1.1 s hold), Row #1 STAYS tr.is-in-progress[data-live-lap-row='1'] (zero style flash!)
      // with S5 + Lap time + vs best filled in, while history row 501 has NOT been inserted below yet!
      const heldLiveRowMobile = mobileHost.querySelector<HTMLTableRowElement>(
        "tr.is-in-progress[data-live-lap-row='1']"
      )!;
      const heldLiveRowDesktop = host.querySelector<HTMLTableRowElement>(
        ".practice-laps-card tr.is-in-progress[data-live-lap-row='1']"
      )!;
      expect(heldLiveRowMobile).not.toBeNull();
      expect(heldLiveRowDesktop).not.toBeNull();
      expect(mobileHost.querySelector("tbody")!.firstElementChild).toBe(heldLiveRowMobile);
      expect(
        Array.from(heldLiveRowMobile.querySelectorAll<HTMLElement>("td.col-mobile-sector")).map(
          (td) => td.textContent?.trim()
        )
      ).toEqual(["3.510", "3.620", "3.470", "3.600", "3.800"]);
      expect(
        heldLiveRowMobile.querySelector<HTMLElement>("td.col-lap-time")!.textContent?.trim()
      ).toBe("18.000");
      expect(
        heldLiveRowMobile.querySelector<HTMLElement>("td.col-vs-best")!.textContent?.trim()
      ).toBe("best");
      expect(mobileHost.querySelector("tr[data-lap-row='501']")).toBeNull();
      expect(host.querySelector(".practice-laps-card tr[data-lap-row='501']")).toBeNull();
      expect(mobileHost.querySelector("tr[data-live-lap-row='2']")).toBeNull();

      // After the ~1.1 s hold expires, Row #1 stays tr.is-in-progress and clears to Lap 2 while Lap 1 inserts below at Row #2
      await new Promise((r) => window.setTimeout(r, 1180));
      const completedRowMobile = mobileHost.querySelector<HTMLTableRowElement>(
        "tr[data-lap-row='501']"
      )!;
      expect(completedRowMobile).not.toBeNull();
      expect(
        mobileHost.querySelector("tbody")!.firstElementChild?.getAttribute("data-live-lap-row")
      ).toBe("2");
      expect(
        mobileHost
          .querySelector<HTMLElement>("tr[data-live-lap-row='2'] td.col-lap-time")!
          .textContent?.trim()
      ).toBe("···");
      expect(
        host.querySelector(".practice-laps-card tbody")!.firstElementChild?.getAttribute("data-live-lap-row")
      ).toBe("2");
      expect(host.querySelector(".practice-laps-card tr[data-lap-row='501']")).not.toBeNull();

      // Live lap number left-aligns with completed lap numbers; sector headers center while split digits stay right-aligned
      const mobileLiveNumRect = mobileHost
        .querySelector<HTMLElement>("tr[data-live-lap-row='2'] .lap-num-live")!
        .getBoundingClientRect();
      const mobileDoneNumRect = completedRowMobile
        .querySelector<HTMLElement>(".lap-num-toggle")!
        .getBoundingClientRect();
      expect(Math.round(mobileLiveNumRect.left)).toBe(Math.round(mobileDoneNumRect.left));

      const desktopLiveNumRect = host
        .querySelector<HTMLElement>(".practice-laps-card tr[data-live-lap-row='2'] .lap-num-live")!
        .getBoundingClientRect();
      const desktopDoneNumRect = host
        .querySelector<HTMLElement>(".practice-laps-card tr[data-lap-row='501'] .lap-num-toggle")!
        .getBoundingClientRect();
      expect(Math.round(desktopLiveNumRect.left)).toBe(Math.round(desktopDoneNumRect.left));

      const desktopS1Th = host.querySelector<HTMLElement>(
        ".practice-laps-card th.col-sector"
      )!;
      const desktopS1Td = host.querySelector<HTMLElement>(
        ".practice-laps-card tr[data-lap-row='501'] td.col-sector"
      )!;
      const desktopS1Split = desktopS1Td.querySelector<HTMLElement>(".split")!;
      expect(window.getComputedStyle(desktopS1Th).textAlign).toBe("center");
      expect(window.getComputedStyle(desktopS1Td).textAlign).toBe("center");
      expect(window.getComputedStyle(desktopS1Split).textAlign).toBe("right");

      // 7. Full lap history (>20 laps) renders all early laps without truncating at 20
      for (let n = 2; n <= 25; n++) {
        store.ingestLap({
          lapId: 500 + n,
          slotIndex: 1,
          callsign: "Maverick",
          lapNumber: n,
          lapTimeSec: 18.0 + n * 0.05,
          deltaToBest: n * 0.05,
          completedAtUs: 323_000_000 + n * 18_000_000,
          isBestLap: false,
          sectors: [],
        });
      }
      await flushMicrotasks();
      expect(mobileHost.querySelectorAll("tr[data-lap-row]").length).toBe(25);
      expect(host.querySelectorAll(".practice-laps-card tr[data-lap-row]").length).toBe(25);
      expect(mobileHost.querySelector("tr[data-lap-row='501']")).not.toBeNull();
      expect(host.querySelector(".practice-laps-card tr[data-lap-row='501']")).not.toBeNull();

      // 8. Fastest section splits AND fastest total Lap time use unified neon .split-best pill (matching Fastest KPI color, no purple/emerald mismatch)
      const fastestKpiVal = mobileHost.querySelectorAll<HTMLElement>(
        ".practice-mobile-pillar-val"
      )[1]!;
      const mobileBestSecPill = mobileHost.querySelector<HTMLElement>(
        "tr[data-lap-row='501'] td.col-mobile-sector .split-best"
      )!;
      const mobileBestLapPill = mobileHost.querySelector<HTMLElement>(
        "tr[data-lap-row='501'] td.col-lap-time .split-best"
      )!;
      const desktopBestSecPill = host.querySelector<HTMLElement>(
        ".practice-laps-card tr[data-lap-row='501'] td.col-sector .split-best"
      )!;
      const desktopBestLapPill = host.querySelector<HTMLElement>(
        ".practice-laps-card tr[data-lap-row='501'] td.col-lap-time .split-best"
      )!;
      expect(mobileBestSecPill).not.toBeNull();
      expect(mobileBestLapPill).not.toBeNull();
      expect(desktopBestSecPill).not.toBeNull();
      expect(desktopBestLapPill).not.toBeNull();
      const kpiColor = window.getComputedStyle(fastestKpiVal).color;
      expect(window.getComputedStyle(mobileBestSecPill).color).toBe(kpiColor);
      expect(window.getComputedStyle(mobileBestLapPill).color).toBe(kpiColor);
      expect(window.getComputedStyle(desktopBestSecPill).color).toBe(kpiColor);
      expect(window.getComputedStyle(desktopBestLapPill).color).toBe(kpiColor);
      expect(window.getComputedStyle(mobileBestLapPill).backgroundColor).not.toBe(
        "rgba(0, 0, 0, 0)"
      );
      expect(mobileHost.querySelector(".split-purple, .split-good")).toBeNull();
      expect(host.querySelector(".practice-laps-card .split-purple, .practice-laps-card .split-good")).toBeNull();
    } finally {
      document.querySelectorAll(".slaprf-modal-backdrop").forEach((m) => m.remove());
      view.destroy();
    }
  });
});

function storeSnapshotFrom(store: ReturnType<typeof makeStore>) {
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

describe("PracticeView — AI Training, Pack Loop & Fast Pack Triage", () => {
  it("switches to AI Training mode, toggles detector & pack loop, and triages borderline events", async () => {
    const store = makeStore();
    const p1 = makePilot(1, { callsign: "OneEye", band: 1, channel: 7, frequencyMhz: 5880 });
    const g1 = makeGate(1, { name: "H1", timerLabel: "H1", role: "START_FINISH", trackOrder: 0 });
    const g2 = makeGate(2, { name: "T1", timerLabel: "T1", role: "SECTOR_GATE", trackOrder: 1 });
    const pack1 = makePracticeSession("pack-1", {
      name: "Pack 1",
      active: false,
      tags: ["ai-pack"],
      pilots: [
        {
          slotIndex: 1,
          callsign: "OneEye",
          color: "#ef4444",
          band: 1,
          channel: 7,
          frequencyMhz: 5880,
        },
      ],
      trackInitialized: true,
      trackSnapshot: [g1, g2],
      laps: [
        // Intentionally out-of-chronological array order to verify Review & RSSI Editor sort by completedAtUs!
        { ...makeLap(2, 1, 2, 11.8), completedAtUs: 129_200_000 }, // Started at 117.4s -> 95s (1m 35s) landing break after L1!
        { ...makeLap(1, 1, 1, 12.4), completedAtUs: 22_400_000 },
      ],
      breaks: [{ breakId: 77, slotIndex: 1, timestampUs: 60_000_000 }],
      crossings: [
        makeCrossing(10, 1, 1, 10_000_000),
        makeCrossing(11, 1, 1, 22_400_000),
        makeCrossing(12, 1, 1, 117_400_000),
        makeCrossing(13, 1, 1, 129_200_000),
      ],
      filtered: [
        {
          timestampUs: 15_800_000,
          gateId: 2,
          slotIndex: 1,
          callsign: "OneEye",
          reason: "OUT_OF_ORDER",
          detail: "T1 out of track order",
          peakRssiDbm: -64.2,
        },
      ],
      traceSampleCount: 400,
      traceDurationSec: 25.0,
    });

    store.hydrate({
      ...storeSnapshotFrom(store),
      pilots: [p1],
      gates: [g1, g2],
      practiceState: {
        initialized: true,
        activeSessionId: "",
        selectedSessionId: "pack-1",
        sessions: [pack1],
      },
      mlStatus: {
        config: { detectorMode: "classic", activeModelId: "ai-base-v0", liveTuneEnabled: true },
        training: { running: false, epoch: 28, totalEpochs: 28, loss: 0.018, completedModelId: "ai-base-v1" },
        models: [
          {
            modelId: "ai-base-v1",
            name: "Pack 1 Model",
            version: 1,
            createdAt: "2026-11-24T00:00:00Z",
            builtIn: false,
            ready: false,
            epochsTrained: 28,
            sourceSessionIds: ["pack-1"],
            trainPacks: 1,
            valPacks: 1,
            trainPasses: 24,
            trainDurationMs: 120,
            finalLoss: 0.018,
            aiMetrics: {
              totalPasses: 16,
              detectedPasses: 16,
              missedPasses: 0,
              falseTriggers: 0,
              precision: 1,
              recall: 1,
              f1: 1,
              meanJitterMs: 11,
            },
            classicMetrics: {
              totalPasses: 16,
              detectedPasses: 15,
              missedPasses: 1,
              falseTriggers: 1,
              precision: 0.9375,
              recall: 0.9375,
              f1: 0.9375,
              meanJitterMs: 18,
            },
          },
          {
            modelId: "ai-base-v0",
            name: "SlapRF Base",
            version: 0,
            createdAt: "2026-11-24T00:00:00Z",
            builtIn: true,
            ready: true,
            epochsTrained: 18,
            trainPacks: 10,
            valPacks: 4,
            trainPasses: 48,
            trainDurationMs: 60,
            finalLoss: 0.024,
            aiMetrics: {
              totalPasses: 16,
              detectedPasses: 16,
              missedPasses: 0,
              falseTriggers: 0,
              precision: 1,
              recall: 1,
              f1: 1,
              meanJitterMs: 11.5,
            },
            classicMetrics: {
              totalPasses: 16,
              detectedPasses: 15,
              missedPasses: 1,
              falseTriggers: 1,
              precision: 0.9375,
              recall: 0.9375,
              f1: 0.9375,
              meanJitterMs: 18.2,
            },
          },
        ],
        verifiedPacks: 0,
        unverifiedPacks: 1,
        totalRecordedPacks: 1,
        verifiedPasses: 0,
        storageBytes: 65536,
        liveTunes: [],
        teacher: {
          activePackId: "qwen3-1.7b-q4_k_m",
          ready: false,
          packs: [
            {
              packId: "qwen3-1.7b-q4_k_m",
              name: "Qwen3 1.7B (Recommended)",
              description: "Best accuracy",
              sizeBytes: 1107409472,
              recommended: true,
              installed: false,
            },
            {
              packId: "qwen3-0.6b-q4_k_m",
              name: "Qwen3 0.6B Lite",
              description: "Lite",
              sizeBytes: 396705472,
              installed: false,
            },
          ],
          download: {
            running: false,
            downloadedBytes: 0,
            totalBytes: 0,
            percent: 0,
          },
        },
      },
    });
    store.setSessionTrace("pack-1", [
      { timerId: 1, seqNum: 1, timestampUs: 9_500_000, rssi: [-55, -127], batteryMv: 4100, noiseFloorDbm: -91 },
      { timerId: 2, seqNum: 1, timestampUs: 15_800_000, rssi: [-64.2, -127], batteryMv: 4100, noiseFloorDbm: -91 },
    ]);

    replaceAppHash("#/practice/pack-1");
    const root = mountHtml(`<div id="prac-host"></div><div id="track-ws-host"></div>`);
    const host = root.querySelector<HTMLElement>("#prac-host")!;
    const trackWsHost = root.querySelector<HTMLElement>("#track-ws-host")!;
    const mock = makeMockApiClient(store);
    const view = new PracticeView(host, store, mock.api);
    const trackWorkspace = new ScopedTrackWorkspace(trackWsHost, store, mock.api);
    try {
      await flushMicrotasks();

      // 1. Crossing Detector sits in its own compact single-row [data-slot="detector"] card outside [data-slot="rules"]
      trackWsHost.style.width = "380px";
      const detectorSlot = trackWsHost.querySelector<HTMLElement>('[data-slot="detector"]')!;
      const rulesSlot = trackWsHost.querySelector<HTMLElement>('[data-slot="rules"]')!;
      expect(detectorSlot).not.toBeNull();
      expect(rulesSlot.querySelector("[data-ml-detector-mode]")).toBeNull();
      expect(Math.round(detectorSlot.getBoundingClientRect().height)).toBeLessThanOrEqual(48);

      const rulesAiBtnBefore = detectorSlot.querySelector<HTMLButtonElement>(
        '[data-ml-detector-mode="ai"]'
      )!;
      expect(rulesAiBtnBefore).not.toBeNull();
      expect(rulesAiBtnBefore.disabled).toBe(false);

      // Verify zigzag break separator row appears between L2 and L1 in BOTH desktop & mobile Practice Laps tables (95s = 1m 35s gap)
      host.querySelector<HTMLButtonElement>('[data-practice-mobile-tab="laps"]')!.click();
      await flushMicrotasks();
      const desktopBreakRow = host.querySelector<HTMLElement>(
        ".practice-laps-table [data-lap-break-row]"
      )!;
      expect(desktopBreakRow).not.toBeNull();
      expect(desktopBreakRow.textContent ?? "").toContain("Break · 1m 35s");
      const mobileBreakRow = host.querySelector<HTMLElement>(
        ".practice-sectors-table [data-lap-break-row]"
      )!;
      expect(mobileBreakRow).not.toBeNull();
      expect(mobileBreakRow.textContent ?? "").toContain("Break · 1m 35s");

      // 2. Switch to Practice Review tab -> inspect recorded laps & open on-demand RSSI Editor modal
      const reviewTabBtn = host.querySelector<HTMLButtonElement>(
        '[data-practice-mobile-tab="review"]'
      )!;
      expect(reviewTabBtn).not.toBeNull();
      reviewTabBtn.click();
      await flushMicrotasks();

      const reviewPane = host.querySelector<HTMLElement>('[data-slot="mobile-review"]')!;
      const pickerRow = host.querySelector<HTMLElement>(".practice-picker-row")!;
      expect(pickerRow.textContent ?? "").toContain("OneEye");
      expect(reviewPane.querySelector(".rc-panel-header")).toBeNull();
      expect(reviewPane.textContent ?? "").toContain("L1");
      // L1 & L2 missed T1 (`sectors.length < 2`), so Review shows an amber warning icon (`[data-missed-timers]`) next to the lap without tinting the row red!
      const missedRow = reviewPane.querySelector<HTMLElement>(".practice-review-row.is-missed-timers")!;
      const missedIcon = missedRow?.querySelector<HTMLElement>("[data-missed-timers]")!;
      expect(missedIcon).not.toBeNull();
      expect(getComputedStyle(missedRow).backgroundColor).toBe("rgba(0, 0, 0, 0)");
      expect(missedIcon.querySelector("svg")?.getAttribute("width")).toBe("16");
      const reviewBreakRow = reviewPane.querySelector<HTMLElement>("[data-lap-break-row]")!;
      expect(reviewBreakRow).not.toBeNull();
      expect(reviewBreakRow.textContent ?? "").toContain("Break · 1m 35s");
      expect(reviewBreakRow.querySelector('[data-delete-break-id="77"]')).not.toBeNull();
      const reviewLapOrder = Array.from(
        reviewPane.querySelectorAll<HTMLElement>("[data-review-lap-row]")
      ).map((r) => r.getAttribute("data-review-lap-row"));
      expect(reviewLapOrder).toEqual(["2", "1"]);

      const fakeBackBtn = document.createElement("button");
      fakeBackBtn.className = "topbar-back-btn";
      fakeBackBtn.setAttribute("data-action", "practice-back");
      root.appendChild(fakeBackBtn);

      const lapRssiBtn = reviewPane.querySelector<HTMLButtonElement>(
        '[data-review-open-lap-rssi="1"]'
      )!;
      expect(lapRssiBtn).not.toBeNull();
      lapRssiBtn.click();
      await flushMicrotasks();

      const editorModal = document.body.querySelector<HTMLElement>(".lap-editor-modal")!;
      expect(editorModal).not.toBeNull();
      expect(editorModal.classList.contains("is-practice-signals-editor")).toBe(true);
      expect(editorModal.querySelector(".slaprf-modal-head")?.textContent ?? "").toContain(
        "OneEye (R7)"
      );
      expect(editorModal.querySelector(".slaprf-modal-head")?.textContent ?? "").toContain("L1");
      // No `AI v2` chip; `<` (`prev-lap`) on left, square `reset-view` in center, `>` (`next-lap`) on right!
      expect(editorModal.querySelector("[data-slot='ai-chip']")).toBeNull();
      expect(editorModal.querySelector("[data-lap-ed-lap-select]")).toBeNull();
      expect(editorModal.querySelector(".scope-root.is-lap-locked")).not.toBeNull();
      expect(editorModal.querySelector(".scope-canvas")).not.toBeNull();
      expect(editorModal.querySelector<HTMLElement>(".scope-transport")!.hidden).toBe(true);
      const prevLapBtn = editorModal.querySelector<HTMLButtonElement>(
        '[data-slot="chart-left-actions"] [data-act="prev-lap"]'
      )!;
      const centerResetBtn = editorModal.querySelector<HTMLButtonElement>(
        '[data-slot="chart-center-actions"] [data-act="reset-view"]'
      )!;
      const nextLapBtn = editorModal.querySelector<HTMLButtonElement>(
        '[data-slot="chart-right-actions"] [data-act="next-lap"]'
      )!;
      expect(prevLapBtn).not.toBeNull();
      expect(prevLapBtn.disabled).toBe(true); // On L1 (first lap)
      expect(centerResetBtn).not.toBeNull();
      expect(nextLapBtn).not.toBeNull();
      expect(nextLapBtn.disabled).toBe(false);

      // Step L1 -> L2 via `next-lap`, then back L2 -> L1 via `prev-lap`
      nextLapBtn.click();
      await flushMicrotasks();
      expect(editorModal.querySelector(".slaprf-modal-head")?.textContent ?? "").toContain("L2");
      expect(prevLapBtn.disabled).toBe(false);
      expect(nextLapBtn.disabled).toBe(true);
      prevLapBtn.click();
      await flushMicrotasks();
      expect(editorModal.querySelector(".slaprf-modal-head")?.textContent ?? "").toContain("L1");

      const allTimersRow = editorModal.querySelector<HTMLButtonElement>('[data-focus="all"]')!;
      expect(allTimersRow).not.toBeNull();
      expect(allTimersRow.classList.contains("is-focus")).toBe(true);
      expect(editorModal.querySelector('[data-focus="1"]')).not.toBeNull();
      expect(editorModal.querySelector('[data-focus="2"]')).not.toBeNull();

      // Select timer T1 (`[data-focus="2"]`) -> reveals Signals `[ + ]` + `[ lock ]` overlay actions without opening Fine-Tune drawer!
      editorModal.querySelector<HTMLButtonElement>('[data-focus="2"]')!.click();
      await flushMicrotasks();
      expect(editorModal.querySelector<HTMLElement>('[data-slot="tune-drawer"]')?.hidden).toBe(true);
      expect(editorModal.querySelector('[data-tune-gate]')).toBeNull();
      const overlayActions = editorModal.querySelector<HTMLElement>('[data-slot="chart-actions"]')!;
      expect(overlayActions.hidden).toBe(false);
      expect(
        editorModal.querySelector<HTMLButtonElement>('[data-act="add-crossing"]')!.disabled
      ).toBe(true);
      editorModal.querySelector<HTMLButtonElement>('[data-act="toggle-chart-lock"]')!.click();
      await flushMicrotasks();
      const addCrossBtn = editorModal.querySelector<HTMLButtonElement>(
        '[data-act="add-crossing"]'
      )!;
      expect(addCrossBtn.disabled).toBe(false);
      addCrossBtn.click();
      await flushMicrotasks();
      expect(mock.calls.some((c) => c.method === "addCrossing")).toBe(true);

      // Break button in modal header inserts a manual break inside the visible window
      const addBreakBtn = document.body.querySelector<HTMLButtonElement>(
        ".lap-editor-modal [data-lap-ed-add-break]"
      )!;
      expect(addBreakBtn).not.toBeNull();
      addBreakBtn.click();
      await flushMicrotasks();
      expect(mock.calls.some((c) => c.method === "addBreak")).toBe(true);

      // Auto-Label runs track-order sequence auto-labeling immediately without requiring a 1.1 GB GGUF download
      const autoLabelBtn = document.body.querySelector<HTMLButtonElement>(
        ".lap-editor-modal [data-lap-ed-auto-label]"
      )!;
      expect(autoLabelBtn).not.toBeNull();
      autoLabelBtn.click();
      await flushMicrotasks();
      await flushMicrotasks();
      expect(mock.calls.some((c) => c.method === "downloadMLTeacherPack")).toBe(false);
      expect(
        mock.calls.some(
          (c) =>
            c.method === "labelPracticeSession" &&
            (c.args[1] as { dryRun?: boolean; startUs?: number; endUs?: number })?.dryRun === false &&
            ((c.args[1] as { startUs?: number })?.startUs ?? 0) > 0 &&
            ((c.args[1] as { endUs?: number })?.endUs ?? 0) >
              ((c.args[1] as { startUs?: number })?.startUs ?? 0)
        )
      ).toBe(true);

      // Clicking mobile TopBar `< Back` closes the RSSI editor modal and stays in the Practice session
      fakeBackBtn.click();
      await flushMicrotasks();
      expect(document.body.querySelector(".lap-editor-modal")).toBeNull();

      // 3. Inside the Practice session, switch to the concise AI tab
      const aiTabBtn = host.querySelector<HTMLButtonElement>(
        '[data-practice-mobile-tab="ai"]'
      )!;
      expect(aiTabBtn).not.toBeNull();
      expect(aiTabBtn.textContent?.trim()).toBe("AI Training");
      aiTabBtn.click();
      await flushMicrotasks();

      const aiPane = host.querySelector<HTMLElement>('[data-slot="mobile-ai"]')!;
      expect(aiPane.textContent ?? "").not.toContain("AI Training");
      expect(aiPane.textContent ?? "").toContain("Pack 1 Model");
      expect(aiPane.querySelector("[data-ai-teacher-setup]")).not.toBeNull();
      aiPane.querySelector<HTMLButtonElement>('[data-ai-act="download-teacher"]')!.click();
      await flushMicrotasks();
      await flushMicrotasks();
      expect(mock.calls.some((c) => c.method === "downloadMLTeacherPack")).toBe(true);
      expect(aiPane.querySelector("[data-ai-teacher-ready]")).not.toBeNull();
      expect(aiPane.querySelector<HTMLInputElement>("[data-ai-auto-label]")?.checked).toBe(true);

      // 4. Fine-Tune mode shows non-editable model field with pencil button to rename on blur!
      expect(host.querySelector("[data-ai-readonly-field]")).not.toBeNull();
      host.querySelector<HTMLButtonElement>('[data-ai-act="edit-model-name"]')!.click();
      await flushMicrotasks();
      const renameInput = host.querySelector<HTMLInputElement>("[data-ai-rename-input]")!;
      expect(renameInput).not.toBeNull();
      renameInput.value = "Indoor Track Model";
      renameInput.dispatchEvent(new Event("input", { bubbles: true }));
      renameInput.dispatchEvent(new FocusEvent("focusout", { bubbles: true }));
      await flushMicrotasks();
      expect(store.mlStatus.models[0].name).toBe("Indoor Track Model");
      expect(host.querySelector("[data-ai-readonly-field]")?.textContent ?? "").toContain(
        "Indoor Track Model"
      );

      // Clicking Fine-Tune immediately shows progress & switches button to Cancel synchronously!
      const trainMoreBtn = host.querySelector<HTMLButtonElement>('[data-ai-act="train-more"]')!;
      expect(trainMoreBtn).not.toBeNull();
      expect(trainMoreBtn.classList.contains("btn-primary")).toBe(false);
      expect(trainMoreBtn.textContent?.trim()).toBe("Fine-Tune");
      trainMoreBtn.click();
      expect(host.querySelector("[data-ai-progress]")).not.toBeNull();
      expect(host.querySelector('[data-ai-act="cancel-training"]')).not.toBeNull();
      await flushMicrotasks();
      expect(
        mock.calls.some(
          (c) =>
            c.method === "startMLTraining" &&
            (c.args[0] as { baseModelId?: string; targetModelId?: string })?.baseModelId ===
              "ai-base-v1" &&
            !(c.args[0] as { targetModelId?: string })?.targetModelId
        )
      ).toBe(true);

      // 4. Add a new untrained model via the top Search / + Add bar -> Training Box shows Base model selector (`Empty` -> `Train`, or another model -> `Fine-Tune`)!
      const searchInput = host.querySelector<HTMLInputElement>("[data-ai-search-input]")!;
      const addModelBtn = host.querySelector<HTMLButtonElement>('[data-ai-act="create-model"]')!;
      const listHostEl = host.querySelector<HTMLElement>("[data-ai-models-list-host]")!;
      const listHeightUnfiltered = Math.round(listHostEl.getBoundingClientRect().height);
      expect(searchInput).not.toBeNull();
      expect(addModelBtn.disabled).toBe(true);
      searchInput.value = "Outdoor Gate";
      searchInput.dispatchEvent(new Event("input", { bubbles: true }));
      expect(Math.round(listHostEl.getBoundingClientRect().height)).toBe(listHeightUnfiltered);
      expect(addModelBtn.disabled).toBe(false);
      addModelBtn.click();
      await flushMicrotasks();

      const untrainedModel = store.mlStatus.models.find((m) => m.name === "Outdoor Gate")!;
      expect(untrainedModel).toBeDefined();
      expect(untrainedModel.epochsTrained).toBe(0);
      expect(
        host.querySelector<HTMLElement>("[data-ai-training-box]")?.dataset.modelState
      ).toBe("untrained");
      const baseModelSelect = host.querySelector<HTMLSelectElement>("[data-ai-base-model]")!;
      expect(baseModelSelect).not.toBeNull();
      expect(baseModelSelect.value).toBe("");
      expect(host.querySelector('[data-ai-act="train-more"]')).toBeNull();
      expect(host.querySelector(".ai-scorecard-box")).toBeNull();
      const trainFreshBtn = host.querySelector<HTMLButtonElement>('[data-ai-act="train-fresh"]')!;
      expect(trainFreshBtn.textContent?.trim()).toBe("Train");
      trainFreshBtn.click();
      await flushMicrotasks();
      expect(
        mock.calls.some(
          (c) =>
            c.method === "startMLTraining" &&
            (c.args[0] as { targetModelId?: string; baseModelId?: string })?.targetModelId ===
              untrainedModel.modelId &&
            (c.args[0] as { baseModelId?: string })?.baseModelId === ""
        )
      ).toBe(true);

      // Picking a trained model in Base model switches the untrained model's action to `Fine-Tune`!
      const baseSelectAfter = host.querySelector<HTMLSelectElement>("[data-ai-base-model]")!;
      baseSelectAfter.value = "ai-base-v0";
      baseSelectAfter.dispatchEvent(new Event("change", { bubbles: true }));
      expect(host.querySelector('[data-ai-act="train-fresh"]')).toBeNull();
      const untrainedFineTuneBtn = host.querySelector<HTMLButtonElement>('[data-ai-act="train-more"]')!;
      expect(untrainedFineTuneBtn.textContent?.trim()).toBe("Fine-Tune");
      untrainedFineTuneBtn.click();
      await flushMicrotasks();
      expect(
        mock.calls.some(
          (c) =>
            c.method === "startMLTraining" &&
            (c.args[0] as { targetModelId?: string; baseModelId?: string })?.targetModelId ===
              untrainedModel.modelId &&
            (c.args[0] as { baseModelId?: string })?.baseModelId === "ai-base-v0"
        )
      ).toBe(true);

      // Select trained `ai-base-v1` -> Training Box switches to Trained (`Fine-Tune` + DSP/AI metrics table, no Base model dropdown)
      host
        .querySelector<HTMLButtonElement>('[data-ai-act="focus-model"][data-model-id="ai-base-v1"]')!
        .click();
      await flushMicrotasks();
      expect(
        host.querySelector<HTMLElement>("[data-ai-training-box]")?.dataset.modelState
      ).toBe("trained");
      expect(host.querySelector("[data-ai-base-model]")).toBeNull();
      expect(host.querySelector('[data-ai-act="train-fresh"]')).toBeNull();

      // 5. Shipped 1P model (`ai-base-v0` / "SlapRF Base") cannot be deleted or renamed, and fine-tuning it creates & auto-selects "SlapRF Base FT"!
      expect(
        host.querySelector('[data-ai-act="delete-model"][data-model-id="ai-base-v0"]')
      ).toBeNull();
      expect(
        host.querySelector('[data-ai-act="delete-model"][data-model-id="ai-base-v1"]')
      ).not.toBeNull();

      const boxBefore = host.querySelector<HTMLElement>(".ai-scorecard-box")!.getBoundingClientRect();
      const col2Before = host.querySelector<HTMLElement>(".ai-scorecard-table th:nth-child(2)")!.getBoundingClientRect();

      host
        .querySelector<HTMLButtonElement>('[data-ai-act="focus-model"][data-model-id="ai-base-v0"]')!
        .click();
      await flushMicrotasks();

      const boxAfter = host.querySelector<HTMLElement>(".ai-scorecard-box")!.getBoundingClientRect();
      const col2After = host.querySelector<HTMLElement>(".ai-scorecard-table th:nth-child(2)")!.getBoundingClientRect();
      expect(Math.round(boxAfter.height)).toBe(Math.round(boxBefore.height));
      expect(Math.round(col2After.left)).toBe(Math.round(col2Before.left));
      expect(Math.round(col2After.width)).toBe(Math.round(col2Before.width));

      expect(host.querySelector('[data-ai-act="edit-model-name"]')).toBeNull();
      expect(host.querySelector("[data-ai-readonly-field]")?.textContent ?? "").toContain("1P");
      expect(host.querySelector('[data-ai-act="use-model"]')).toBeNull();
      host.querySelector<HTMLButtonElement>('[data-ai-act="train-more"]')!.click();
      await flushMicrotasks();
      expect(
        mock.calls.some(
          (c) =>
            c.method === "startMLTraining" &&
            (c.args[0] as { baseModelId?: string; targetModelId?: string })?.baseModelId ===
              "ai-base-v0" &&
            !(c.args[0] as { targetModelId?: string })?.targetModelId
        )
      ).toBe(true);

      // Simulate backend finishing fine-tune -> creates new `mdl-ft-1` ("SlapRF Base FT") and auto-selects it while keeping `ai-base-v0` untouched!
      store.ingestMLStatus({
        ...store.mlStatus,
        training: {
          running: false,
          epoch: 40,
          totalEpochs: 40,
          loss: 0.0112,
          message: "Trained SlapRF Base FT",
          completedModelId: "mdl-ft-1",
        },
        models: [
          {
            ...store.mlStatus.models.find((m) => m.modelId === "ai-base-v0")!,
            modelId: "mdl-ft-1",
            name: "SlapRF Base FT",
            version: 9,
            builtIn: false,
            ready: true,
            epochsTrained: 58,
          },
          ...store.mlStatus.models,
        ],
      });
      await flushMicrotasks();
      expect(host.querySelector("[data-ai-readonly-field]")?.textContent ?? "").toContain(
        "SlapRF Base FT"
      );
      expect(host.querySelector('[data-ai-act="edit-model-name"]')).not.toBeNull();
      expect(
        host.querySelector('[data-ai-act="focus-model"][data-model-id="ai-base-v0"]')
      ).not.toBeNull();

      // 6. Switch to AI detector from the Track Crossing Detector card!
      const rulesAiBtnAfter = detectorSlot.querySelector<HTMLButtonElement>(
        '[data-ml-detector-mode="ai"]'
      )!;
      rulesAiBtnAfter.click();
      await flushMicrotasks();
      expect(store.mlStatus.config.detectorMode).toBe("ai");
      expect(detectorSlot.querySelector("[data-ml-model-select]")).not.toBeNull();
      expect(Math.round(detectorSlot.getBoundingClientRect().height)).toBeLessThanOrEqual(48);
    } finally {
      trackWorkspace.destroy();
      view.destroy();
    }
  });

  it("renders multi-timer .rfbin RSSI curves in active Practice sessions even after host restart", async () => {
    const store = makeStore();
    const p1 = makePilot(1, { callsign: "OneEye", band: 1, channel: 7, frequencyMhz: 5880 });
    const g1 = makeGate(1, { name: "H1", timerLabel: "H1", role: "START_FINISH", trackOrder: 0 });
    const g2 = makeGate(2, { name: "T1", timerLabel: "T1", role: "SECTOR_GATE", trackOrder: 1 });
    // Reproduce 70-hour monotonic timestamps (`252,820s`) on an ACTIVE session (`active: true`)
    const lapStartUs = 252_808_000_000;
    const lapEndUs = 252_820_400_000;
    const activeSess = makePracticeSession("active-pack", {
      name: "Session 2",
      active: true,
      pilots: [{ slotIndex: 1, callsign: "OneEye", color: "#ef4444", band: 1, channel: 7, frequencyMhz: 5880 }],
      trackInitialized: true,
      trackSnapshot: [g1, g2],
      laps: [{ ...makeLap(31, 1, 1, 12.4), completedAtUs: lapEndUs }],
      crossings: [
        makeCrossing(101, 1, 1, lapStartUs),
        makeCrossing(102, 2, 1, lapStartUs + 6_100_000),
        makeCrossing(103, 1, 1, lapEndUs),
      ],
    });
    store.hydrate({
      ...storeSnapshotFrom(store),
      pilots: [p1],
      gates: [g1, g2],
      practiceState: {
        initialized: true,
        activeSessionId: "active-pack",
        selectedSessionId: "active-pack",
        sessions: [activeSess],
      },
    });
    // Seed `.rfbin` trace at `252,808s .. 252,821s` AND post-restart frames (`2s`) to verify sorting + active lookup!
    const traceFrames = [];
    for (let step = 0; step < 30; step++) {
      const ts = lapStartUs + step * 450_000;
      traceFrames.push(
        { timerId: 1, seqNum: step + 1, timestampUs: ts, rssi: [-54 - (step % 5), -127], batteryMv: 4100, noiseFloorDbm: -91 },
        { timerId: 2, seqNum: step + 1, timestampUs: ts, rssi: [-61 - (step % 4), -127], batteryMv: 4100, noiseFloorDbm: -91 }
      );
    }
    traceFrames.push({ timerId: 1, seqNum: 99, timestampUs: 2_000_000, rssi: [-91, -127], batteryMv: 4100, noiseFloorDbm: -91 });
    store.setSessionTrace("active-pack", traceFrames);

    replaceAppHash("#/practice/active-pack");
    const root = mountHtml(`<div id="prac-active-host"></div>`);
    const host = root.querySelector<HTMLElement>("#prac-active-host")!;
    const mock = makeMockApiClient(store);
    const view = new PracticeView(host, store, mock.api);
    try {
      await flushMicrotasks();
      host.querySelector<HTMLButtonElement>('[data-practice-mobile-tab="review"]')!.click();
      await flushMicrotasks();
      host.querySelector<HTMLButtonElement>('[data-review-open-lap-rssi="31"]')!.click();
      await flushMicrotasks();

      const modal = document.body.querySelector<HTMLElement>(".lap-editor-modal")!;
      expect(modal).not.toBeNull();
      // Both H1 and T1 timer rows in `PilotRssiChart`'s `.channel-legend` display real `.rfbin` dBm readings!
      const h1Dbm = modal.querySelector<HTMLElement>('[data-focus="1"] .channel-dbm')?.textContent ?? "";
      const t1Dbm = modal.querySelector<HTMLElement>('[data-focus="2"] .channel-dbm')?.textContent ?? "";
      expect(h1Dbm).toContain("-5");
      expect(t1Dbm).toContain("-6");
      const reviewView = store.forPracticeSessionReview(() =>
        store.practiceSessions.find((s) => s.sessionId === "active-pack")
      );
      expect(reviewView.historyFor(1).length).toBeGreaterThanOrEqual(30);
      expect(reviewView.historyFor(2).length).toBeGreaterThanOrEqual(30);
      modal.querySelector<HTMLButtonElement>("[data-lap-ed-close]")!.click();
    } finally {
      view.destroy();
    }
  });

  it("steps Next/Prev cleanly across duplicate legacy lapIds and mid-window H1 lap splits", async () => {
    const store = makeStore();
    const p1 = makePilot(1, { callsign: "OneEye", band: 1, channel: 7, frequencyMhz: 5880 });
    const g1 = makeGate(1, { name: "H1", timerLabel: "H1", role: "START_FINISH", trackOrder: 0 });
    const g2 = makeGate(2, { name: "T1", timerLabel: "T1", role: "SECTOR_GATE", trackOrder: 1 });
    const verifySess = makePracticeSession("verify-dup", {
      name: "25mW Verification",
      active: false,
      pilots: [{ slotIndex: 1, callsign: "OneEye", color: "#ef4444", band: 1, channel: 7, frequencyMhz: 5880 }],
      trackInitialized: true,
      trackSnapshot: [g1, g2],
      laps: [
        { ...makeLap(124, 1, 1, 12.14), completedAtUs: 22_140_000 },
        { ...makeLap(124, 1, 2, 13.79), completedAtUs: 35_930_000 }, // Legacy duplicate lapId with L1!
        { ...makeLap(125, 1, 3, 26.0), completedAtUs: 61_930_000 },  // Merged 26s two-lap span [35.93s .. 61.93s]
      ],
      crossings: [],
    });
    store.hydrate({
      ...storeSnapshotFrom(store),
      pilots: [p1],
      gates: [g1, g2],
      practiceState: {
        initialized: true,
        activeSessionId: "",
        selectedSessionId: "verify-dup",
        sessions: [verifySess],
      },
    });
    store.setSessionTrace("verify-dup", [
      { timerId: 1, seqNum: 1, timestampUs: 10_000_000, rssi: [-55, -127], batteryMv: 4100, noiseFloorDbm: -91 },
      { timerId: 1, seqNum: 2, timestampUs: 62_000_000, rssi: [-55, -127], batteryMv: 4100, noiseFloorDbm: -91 },
    ]);

    replaceAppHash("#/practice/verify-dup");
    const root = mountHtml(`<div id="prac-dup-host"></div>`);
    const host = root.querySelector<HTMLElement>("#prac-dup-host")!;
    const mock = makeMockApiClient(store);
    const view = new PracticeView(host, store, mock.api);
    try {
      await flushMicrotasks();
      host.querySelector<HTMLButtonElement>('[data-practice-mobile-tab="review"]')!.click();
      await flushMicrotasks();

      // Click L1 (bottom row in reverse-chronological table)
      const rssiBtns = Array.from(host.querySelectorAll<HTMLButtonElement>("[data-review-open-lap-rssi]"));
      expect(rssiBtns.length).toBe(3);
      rssiBtns[2].click(); // L1
      await flushMicrotasks();

      const modal = document.body.querySelector<HTMLElement>(".lap-editor-modal")!;
      const nextBtn = modal.querySelector<HTMLButtonElement>('[data-act="next-lap"]')!;
      const prevBtn = modal.querySelector<HTMLButtonElement>('[data-act="prev-lap"]')!;
      expect(modal.querySelector(".slaprf-modal-head")?.textContent ?? "").toContain("L1");

      // Next from L1 -> L2 -> L3 even though L1 and L2 both had lapId=124!
      nextBtn.click();
      await flushMicrotasks();
      expect(modal.querySelector(".slaprf-modal-head")?.textContent ?? "").toContain("L2");

      nextBtn.click();
      await flushMicrotasks();
      expect(modal.querySelector(".slaprf-modal-head")?.textContent ?? "").toContain("L3");

      // Simulate splitting merged L3 [35.93s..61.93s] into L3 [35.93s..48.93s] (new lapId=126) + L4 [48.93s..61.93s] (kept old lapId=125)
      store.ingestPractice({
        initialized: true,
        activeSessionId: "",
        selectedSessionId: "verify-dup",
        sessions: [
          {
            ...verifySess,
            laps: [
              verifySess.laps[0],
              verifySess.laps[1],
              { ...makeLap(126, 1, 3, 13.0), completedAtUs: 48_930_000 },
              { ...makeLap(125, 1, 4, 13.0), completedAtUs: 61_930_000 },
            ],
          },
        ],
      });
      await flushMicrotasks();

      // Stays on first split half (L3), and clicking Next visits second split half (L4) without skipping!
      expect(modal.querySelector(".slaprf-modal-head")?.textContent ?? "").toContain("L3");
      expect(nextBtn.disabled).toBe(false);
      nextBtn.click();
      await flushMicrotasks();
      expect(modal.querySelector(".slaprf-modal-head")?.textContent ?? "").toContain("L4");
      expect(prevBtn.disabled).toBe(false);

      modal.querySelector<HTMLButtonElement>("[data-lap-ed-close]")!.click();
    } finally {
      view.destroy();
    }
  });

  it("force-refreshes Practice session RSSI trace when an empty trace was cached before flying and pausing", async () => {
    const store = makeStore();
    const p1 = makePilot(1, { callsign: "OneEye", band: 1, channel: 7, frequencyMhz: 5880 });
    const g1 = makeGate(1, { name: "H1", timerLabel: "H1", role: "START_FINISH", trackOrder: 0 });
    const emptySess = makePracticeSession("v3-fresh", {
      name: "25mW V3",
      active: false,
      pilots: [{ slotIndex: 1, callsign: "OneEye", color: "#ef4444", band: 1, channel: 7, frequencyMhz: 5880 }],
      trackInitialized: true,
      trackSnapshot: [g1],
      laps: [],
      crossings: [],
    });
    store.hydrate({
      ...storeSnapshotFrom(store),
      pilots: [p1],
      gates: [g1],
      practiceState: {
        initialized: true,
        activeSessionId: "",
        selectedSessionId: "v3-fresh",
        sessions: [emptySess],
      },
    });
    // Simulate empty trace cached before `action=start`
    store.setSessionTrace("v3-fresh", []);
    expect(store.hasSessionTrace("v3-fresh")).toBe(true);
    expect(store.sessionTraceNeedsRefresh(store.selectedPracticeSession)).toBe(false);

    // Pilot flies L1 and pauses (`active: false`)
    store.ingestPractice({
      initialized: true,
      activeSessionId: "",
      selectedSessionId: "v3-fresh",
      sessions: [
        {
          ...emptySess,
          active: false,
          paused: true,
          traceSampleCount: 145285,
          laps: [{ ...makeLap(201, 1, 1, 11.42), completedAtUs: 327_209_000_000 }],
          crossings: [
            {
              eventId: 1,
              gateId: 1,
              gateName: "H1",
              isStartFinish: true,
              slotIndex: 1,
              callsign: "OneEye",
              frequencyMhz: 5880,
              peakRssiDbm: -52,
              timestampUs: 327_197_580_000,
              laprfPeakHeight: 1800,
              beamwidthMs: 300,
              estimatedSpeedMph: 20,
              holdMs: 400,
              aboveEnterMs: 200,
              aboveEnterAreaDbSec: 2,
              passAreaDbSec: 3,
              passingNumber: 1,
            },
            {
              eventId: 2,
              gateId: 1,
              gateName: "H1",
              isStartFinish: true,
              slotIndex: 1,
              callsign: "OneEye",
              frequencyMhz: 5880,
              peakRssiDbm: -51,
              timestampUs: 327_209_000_000,
              laprfPeakHeight: 1850,
              beamwidthMs: 300,
              estimatedSpeedMph: 20,
              holdMs: 400,
              aboveEnterMs: 200,
              aboveEnterAreaDbSec: 2,
              passAreaDbSec: 3,
              passingNumber: 2,
            },
          ],
        },
      ],
    });
    expect(store.sessionTraceNeedsRefresh(store.selectedPracticeSession)).toBe(true);

    replaceAppHash("#/practice/v3-fresh");
    const root = mountHtml(`<div id="prac-stale-trace-host"></div>`);
    const host = root.querySelector<HTMLElement>("#prac-stale-trace-host")!;
    const mock = makeMockApiClient(store);
    const view = new PracticeView(host, store, mock.api);
    try {
      await flushMicrotasks();
      mock.calls.length = 0;

      host.querySelector<HTMLButtonElement>('[data-practice-mobile-tab="review"]')!.click();
      await flushMicrotasks();
      host.querySelector<HTMLButtonElement>("[data-review-open-lap-rssi]")!.click();
      await flushMicrotasks();

      const refreshCalls = mock.calls.filter(
        (c) => c.method === "ensurePracticeSessionTrace" && c.args[0] === "v3-fresh" && c.args[1] === true
      );
      expect(refreshCalls.length).toBeGreaterThanOrEqual(1);
      document.body.querySelector<HTMLButtonElement>("[data-lap-ed-close]")?.click();
    } finally {
      view.destroy();
    }
  });

  it("renders unified Run tab first, LIVE jump bar, + Add Heat round button order, + Add Qualifying Round, CTA auto-spawn note, and Finals structure switcher", async () => {
    const q1h1 = makeHeat("Q1-1", {
      order: 1,
      roundId: "r-q1",
      round: 1,
      column: 1,
      bracketLane: "qualifying",
      stageIndex: 1,
      stageFormat: "qualifying",
      shortLabel: "Q1-H1",
      title: "Qualifying R1 · Heat 1",
      state: "running",
      timeLimitSec: 120,
      elapsedSec: 20,
      seats: [
        makeSeat(1, 1, { callsign: "Alpha", channel: 1, status: "racing" }),
        makeSeat(2, 2, { callsign: "Bravo", channel: 3, status: "racing" }),
      ],
    });
    const q2h1 = makeHeat("Q2-1", {
      order: 2,
      roundId: "r-q2",
      round: 2,
      column: 2,
      bracketLane: "qualifying",
      stageIndex: 1,
      stageFormat: "qualifying",
      shortLabel: "Q2-H1",
      title: "Qualifying R2 · Heat 1",
      state: "waiting",
      timeLimitSec: 120,
      seats: [
        makeSeat(1, 1, { callsign: "Alpha", channel: 1 }),
        makeSeat(2, 2, { callsign: "Bravo", channel: 3 }),
      ],
    });
    const cta1 = makeHeat("CTA-1", {
      order: 3,
      roundId: "r-finals",
      round: 1,
      column: 3,
      bracketLane: "finals",
      stageIndex: 1,
      stageFormat: "chase_the_ace",
      shortLabel: "CTA-H1",
      title: "Chase the Ace · Heat 1",
      state: "waiting",
      targetLaps: 3,
      timeLimitSec: 120,
      seats: [makeSeat(1, 0, { sourceLabel: "Qual #1" }), makeSeat(2, 0, { sourceLabel: "Qual #2" })],
    });

    const race = makeRaceState({
      raceId: "club-ux-race",
      templateId: "qual_chase_the_ace",
      generated: true,
      mode: "race",
      lifecycle: "active",
      activeStageIndex: 1,
      activeHeatId: "Q1-1",
      config: makeRaceSetupConfig({
        eventName: "Club UX Race",
        qualifyingRounds: 2,
        finalsFormat: "chase_the_ace",
        aceWinsRequired: 2,
      }),
      stages: [
        makeStage(1, {
          format: "chase_the_ace",
          status: "active",
          settings: {
            pilotsPerHeat: 4,
            seatChannels: [1, 3, 5, 8],
            targetLaps: 3,
            timeLimitSec: 120,
            qualifyingRounds: 2,
            qualifyingMetric: "consecutive_3",
            qualifyingLineupMode: "fixed",
            finalsFormat: "chase_the_ace",
            aceWinsRequired: 2,
          },
        }),
      ],
      rounds: [
        {
          id: "r-q1",
          stageIndex: 1,
          round: 1,
          column: 1,
          bracketLane: "qualifying",
          title: "Qualifying R1",
          stageFormat: "qualifying",
          targetLaps: 0,
          timeLimitSec: 120,
        },
        {
          id: "r-q2",
          stageIndex: 1,
          round: 2,
          column: 2,
          bracketLane: "qualifying",
          title: "Qualifying R2",
          stageFormat: "qualifying",
          targetLaps: 0,
          timeLimitSec: 120,
        },
        {
          id: "r-finals",
          stageIndex: 1,
          round: 1,
          column: 3,
          bracketLane: "finals",
          title: "Finals",
          stageFormat: "chase_the_ace",
          finalsFormat: "chase_the_ace",
          aceWinsRequired: 2,
          targetLaps: 3,
          timeLimitSec: 120,
        },
      ],
      connections: [
        { id: "c-q1", stageIndex: 1, fromRoundId: "r-q1", toRoundId: "r-finals", mode: "standings_top", count: 4 },
        { id: "c-q2", stageIndex: 1, fromRoundId: "r-q2", toRoundId: "r-finals", mode: "standings_top", count: 4 },
      ],
      heats: [q1h1, q2h1, cta1],
    });

    const store = makeStore({
      pilots: [makePilot(1, { callsign: "Alpha" }), makePilot(2, { callsign: "Bravo" })],
      gates: [makeGate(1)],
      raceState: race,
      eventState: {
        initialized: true,
        activeRaceId: "club-ux-race",
        races: [race],
      },
    });
    const { api, calls } = makeMockApiClient(store);
    const announcer = new Announcer(store);
    replaceAppHash("#/races/club-ux-race/setup");

    const root = mountHtml(`<div id="club-ux-host" style="width:1440px;height:900px"></div>`);
    const view = new RacesView(root.querySelector("#club-ux-host")!, store, api, announcer);
    await flushMicrotasks();
    calls.length = 0;

    try {
      // 1. Workspace tabs follow chronological race-day order: Setup -> Track -> Pilots -> Run
      const tabLabels = Array.from(
        root.querySelectorAll<HTMLElement>(".rc-topleft-seg > button")
      ).map((b) => b.textContent?.trim());
      expect(tabLabels.slice(0, 4)).toEqual(["Setup", "Track", "Pilots", "Run"]);

      // Ensure Graph Setup view is active
      root.querySelector<HTMLButtonElement>('[data-setup-view="graph"]')?.click();
      await flushMicrotasks();

      // 2. Viewing Setup while Q1-H1 is running shows the 1-click LIVE jump strip with SVG arrow icon
      const liveJumpBar = root.querySelector<HTMLElement>('[data-ws-live-jump="race"]');
      expect(liveJumpBar).not.toBeNull();
      expect(liveJumpBar?.textContent).toContain("Q1-H1");
      expect(liveJumpBar?.querySelector(".ws-live-jump-arrow svg")).not.toBeNull();

      // 3. Round card header buttons follow exact [+ Add Heat] [Delete] [Hamburger] order
      const q2Node = root.querySelector<HTMLElement>('[data-round-node="r-q2"]')!;
      expect(q2Node).not.toBeNull();
      const headBtns = Array.from(q2Node.querySelectorAll<HTMLButtonElement>(".bkt-round-head-btns > button"));
      expect(headBtns.map((b) => b.className.split(" ")[0])).toEqual([
        "bkt-node-add-heat-btn",
        "bkt-node-delete-btn",
        "bkt-node-hamburger",
      ]);

      // 4. Last Qualifying round card offers 1-click + Add Qualifying Round
      const addQualRoundBtn = q2Node.querySelector<HTMLButtonElement>(
        '[data-bkt-action="add_qualifying_round"]'
      );
      expect(addQualRoundBtn).not.toBeNull();
      addQualRoundBtn!.click();
      await flushMicrotasks();
      expect(
        calls.some(
          (c) =>
            c.method === "bracketEdit" &&
            (c.args[0] as { action?: string }).action === "add_qualifying_round"
        )
      ).toBe(true);

      // 5. Finals card exposes the 1-click Finals participation pill AND CTA-H1 shows the auto-spawn note
      const finalsNode = root.querySelector<HTMLElement>('[data-round-node="r-finals"]')!;
      expect(finalsNode.querySelector('[data-bkt-action="open_finals_structure_menu"]')).not.toBeNull();
      expect(finalsNode.querySelector("[data-cta-spawn-note]")?.textContent).toContain("CTA-H2");

      // 6. Centered Setup View Wizard ("Visual Nodes" vs "Table Format") always opens until "Remember my choice" is checked,
      //    while the right-side callout bubble shows only once and never reappears after dismissal.
      window.localStorage.removeItem("slaprf.rc.setupViewRemembered.v1");
      window.localStorage.removeItem("slaprf.rc.setupSwitcherBubbleSeen.v2");
      (view as unknown as { maybeShowSetupViewIntroCoachmark: () => void }).maybeShowSetupViewIntroCoachmark();
      const wizOv = document.querySelector<HTMLElement>(".rc-setup-view-wizard-overlay[data-setup-view-wizard]");
      expect(wizOv).not.toBeNull();
      expect(wizOv!.textContent).toContain("How would you like to configure this race?");
      expect(wizOv!.textContent).toContain("Visual Nodes");
      expect(wizOv!.textContent).toContain("Table Format");
      expect(wizOv!.textContent).toContain("Remember my choice");

      // Confirm WITHOUT checking "Remember my choice" -> switches view & shows callout bubble once
      wizOv!.querySelector<HTMLButtonElement>('[data-pick-setup-view="table"]')!.click();
      wizOv!.querySelector<HTMLButtonElement>("[data-setup-view-confirm]")!.click();
      expect(document.querySelector(".rc-setup-view-wizard-overlay")).toBeNull();
      expect(window.localStorage.getItem("slaprf.rc.setupViewRemembered.v1")).toBeNull();

      const tourOv = document.querySelector<HTMLElement>(".rc-setup-tour-overlay[data-setup-view-coachmark]");
      expect(tourOv).not.toBeNull();
      expect(tourOv!.querySelector(".rc-setup-tour-backdrop")).not.toBeNull();
      expect(tourOv!.querySelector(".rc-setup-tour-bubble")).not.toBeNull();
      expect(tourOv!.querySelector('[data-setup-intro-act="switch-other"]')).toBeNull();
      expect(tourOv!.textContent).toContain("click right here anytime");
      tourOv!.querySelector<HTMLButtonElement>('[data-setup-intro-act="dismiss"]')!.click();
      expect(document.querySelector(".rc-setup-tour-overlay")).toBeNull();
      expect(window.localStorage.getItem("slaprf.rc.setupViewRemembered.v1")).toBeNull();
      expect(window.localStorage.getItem("slaprf.rc.setupSwitcherBubbleSeen.v2")).toBe("1");

      // Prompting again still opens the wizard, and confirming does NOT re-show the dismissed callout bubble!
      (view as unknown as { maybeShowSetupViewIntroCoachmark: () => void }).maybeShowSetupViewIntroCoachmark();
      const wizOv2 = document.querySelector<HTMLElement>(".rc-setup-view-wizard-overlay[data-setup-view-wizard]")!;
      expect(wizOv2).not.toBeNull();
      const rememberCb = wizOv2.querySelector<HTMLInputElement>("[data-setup-view-remember]")!;
      rememberCb.checked = true;
      rememberCb.dispatchEvent(new Event("change", { bubbles: true }));
      wizOv2.querySelector<HTMLButtonElement>("[data-setup-view-confirm]")!.click();
      expect(window.localStorage.getItem("slaprf.rc.setupViewRemembered.v1")).toBe("1");
      expect(document.querySelector(".rc-setup-tour-overlay")).toBeNull();

      // 7. Pilots Roster search/add input disables credential autofill and omits "Go to Run" header button
      root.querySelector<HTMLButtonElement>('[data-race-tab="pilots"]')?.click();
      await flushMicrotasks();
      const pilotsInput = root.querySelector<HTMLInputElement>('input[data-race-field="pilots-search"]');
      expect(pilotsInput).not.toBeNull();
      expect(pilotsInput!.getAttribute("autocomplete")).toBe("off");
      expect(pilotsInput!.getAttribute("data-lpignore")).toBe("true");
      expect(pilotsInput!.getAttribute("data-1p-ignore")).toBe("true");
      expect(pilotsInput!.getAttribute("data-form-type")).toBe("other");
      expect(
        root.querySelector('[data-canvas-panel="pilots"] .rc-panel-header [data-mobile-ctrl-nav="live"]')
      ).toBeNull();

      // 8. Race Control preserves the exact hovered Finish Heat button DOM node across live lap crossings
      root.querySelector<HTMLButtonElement>('[data-mobile-ctrl-nav="live"]')?.click();
      await flushMicrotasks();
      const stopBtnBefore = root.querySelector<HTMLButtonElement>('button[data-ctrl="stop"]');
      expect(stopBtnBefore).not.toBeNull();
      const nextRace = structuredClone(store.raceState);
      nextRace.heats[0].seats[0].lapsCompleted = 2;
      nextRace.heats[0].seats[0].totalTimeSec = 26.4;
      nextRace.heats[0].seats[0].laps = [
        { lapNumber: 1, splitTimeSec: 13.1, elapsedSec: 13.1, crossingId: 101 },
        { lapNumber: 2, splitTimeSec: 13.3, elapsedSec: 26.4, crossingId: 102 },
      ];
      store.hydrate({
        ...storeSnapshotFrom(store),
        raceState: nextRace,
        eventState: {
          initialized: true,
          activeRaceId: "club-ux-race",
          races: [nextRace],
        },
      });
      await flushMicrotasks();
      const stopBtnAfter = root.querySelector<HTMLButtonElement>('button[data-ctrl="stop"]');
      expect(stopBtnAfter).toBe(stopBtnBefore);
      expect(root.querySelector('[data-canvas-panel="heatline"]')?.textContent).toContain("13.3");
    } finally {
      view.destroy();
      announcer.update({ enabled: false });
      document.querySelectorAll(".slaprf-modal-backdrop, .bkt-wire-drop-menu, .rc-setup-tour-overlay, .rc-setup-view-wizard-overlay").forEach((el) => el.remove());
    }
  });

  it("renders generated Open Qualifier heats in both Graph and Table Setup views and selects next ready heat on close", async () => {
    window.localStorage.setItem("slaprf.rc.setupViewRemembered.v1", "1");
    window.localStorage.setItem("slaprf.rc.desktopSetupView.v1", "graph");
    replaceAppHash("#/races/oq-demo/setup");

    const oqSeats = [
      makeSeat(1, 1, "Alpha", 1, { color: "#38bdf8" }),
      makeSeat(2, 2, "Bravo", 3, { color: "#fb923c" }),
    ];
    const oqRace = makeRaceState({
      raceId: "oq-demo",
      templateId: "open_qualifier",
      generated: true,
      lifecycle: "active",
      totalStages: 1,
      activeStageIndex: 1,
      activeHeatId: "OQ-1",
      nextReadyHeatId: "OQ-2",
      roster: [
        makeEventPilot(1, "Alpha", { checkedIn: true, attendance: "active" }),
        makeEventPilot(2, "Bravo", { checkedIn: true, attendance: "active" }),
      ],
      stages: [
        makeStage(1, {
          id: "stg-oq-1",
          index: 1,
          title: "Open Qualifier",
          format: "open_qualifier",
          status: "active",
          prerequisitesMet: true,
          totalHeats: 3,
          confirmedHeats: 1,
        }),
      ],
      rounds: [
        makeRound("stage1-open-qual", {
          stageIndex: 1,
          round: 1,
          column: 1,
          bracketLane: "open_qual",
          title: "Open Qualifier",
          stageFormat: "open_qualifier",
          startMode: "staggered",
          targetLaps: 3,
          timeLimitSec: 120,
        }),
        makeRound("r-finals", {
          stageIndex: 1,
          round: 2,
          column: 2,
          bracketLane: "finals",
          title: "Finals",
          stageFormat: "single_final",
          finalsFormat: "single_final",
          startMode: "heads_up",
          targetLaps: 3,
          timeLimitSec: 120,
        }),
      ],
      connections: [
        {
          id: "c-pilots-oq",
          stageIndex: 1,
          fromRoundId: "__pilots_in_s1__",
          toRoundId: "stage1-open-qual",
          mode: "pilots_in",
        },
        {
          id: "c-oq-fin",
          stageIndex: 1,
          fromRoundId: "stage1-open-qual",
          toRoundId: "r-finals",
          mode: "standings_top",
          count: 4,
          seedStart: 1,
          seedEnd: 4,
        },
      ],
      heats: [
        makeHeat("OQ-1", {
          roundId: "stage1-open-qual",
          stageIndex: 1,
          stageName: "Open Qualifier",
          stageFormat: "open_qualifier",
          round: 1,
          column: 1,
          order: 1,
          bracketLane: "open_qual",
          title: "Open Qualifier · Heat 1",
          shortLabel: "OQ-H1",
          startMode: "staggered",
          state: "confirmed",
          seats: structuredClone(oqSeats),
        }),
        makeHeat("OQ-2", {
          roundId: "stage1-open-qual",
          stageIndex: 1,
          stageName: "Open Qualifier",
          stageFormat: "open_qualifier",
          round: 1,
          column: 1,
          order: 2,
          bracketLane: "open_qual",
          title: "Open Qualifier · Heat 2",
          shortLabel: "OQ-H2",
          startMode: "staggered",
          state: "ready",
          seats: structuredClone(oqSeats),
        }),
        makeHeat("FIN-1", {
          roundId: "r-finals",
          stageIndex: 1,
          stageName: "Finals",
          stageFormat: "single_final",
          round: 2,
          column: 2,
          order: 3,
          bracketLane: "finals",
          title: "Finals",
          shortLabel: "FIN-H1",
          startMode: "heads_up",
          state: "waiting",
          seats: structuredClone(oqSeats),
        }),
      ],
    });

    const store = makeStore({
      pilots: [makePilot(1, { callsign: "Alpha" }), makePilot(2, { callsign: "Bravo" })],
      gates: [makeGate(1)],
      raceState: oqRace,
      eventState: {
        initialized: true,
        activeRaceId: "oq-demo",
        races: [oqRace],
      },
    });
    const { api, calls } = makeMockApiClient(store);
    (api as unknown as Record<string, unknown>).bracketEdit = async (payload: Record<string, unknown>) => {
      calls.push({ method: "bracketEdit", args: [payload] });
      if (payload.action === "seed_connection_now") {
        const seeded = structuredClone(store.raceState);
        seeded.nextReadyHeatId = "FIN-1";
        seeded.activeHeatId = "FIN-1";
        seeded.heats[2].state = "ready";
        store.hydrate({
          ...storeSnapshotFrom(store),
          raceState: seeded,
          eventState: {
            initialized: true,
            activeRaceId: "oq-demo",
            races: [seeded],
          },
        });
        return seeded;
      }
      return store.raceState;
    };

    const announcer = new Announcer(store);
    announcer.update({ enabled: false });
    const root = mountHtml('<div id="oq-ux-host" style="width:1440px;height:900px"></div>');
    const view = new RacesView(root.querySelector("#oq-ux-host")!, store, api, announcer);
    await flushMicrotasks();

    try {
      // Open Qualifier node in Graph view displays both generated heats (OQ-H1 and OQ-H2)
      const oqNode = root.querySelector<HTMLElement>('[data-round-node="stage1-open-qual"]');
      expect(oqNode).not.toBeNull();
      expect(oqNode!.querySelectorAll("[data-heat-card]").length).toBe(2);
      expect(oqNode!.textContent).toContain("OQ-H1");
      expect(oqNode!.textContent).toContain("OQ-H2");

      // Switching to Table view also displays both generated Open Qualifier heats
      root.querySelector<HTMLButtonElement>('[data-setup-view="table"]')?.click();
      await flushMicrotasks();
      const oqCol = root.querySelector<HTMLElement>('[data-dte-round-col="stage1-open-qual"]');
      expect(oqCol).not.toBeNull();
      expect(oqCol!.querySelectorAll(".dte-heat-card").length).toBe(2);
      expect(oqCol!.textContent).toContain("OQ-H1");
      expect(oqCol!.textContent).toContain("OQ-H2");

      // Closing Open Qualifier & Seeding Finals calls api.raceControl("select", "FIN-1", "oq-demo") without error
      root.querySelector<HTMLButtonElement>('[data-mobile-ctrl-nav="live"]')?.click();
      await flushMicrotasks();
      const closeQualBtn = root.querySelector<HTMLButtonElement>('[data-oq-act="complete_qualifier"], [data-stage-ctrl="complete"]');
      expect(closeQualBtn).not.toBeNull();
      closeQualBtn!.click();
      await flushMicrotasks();
      const confirmBtn = document.querySelector<HTMLButtonElement>(
        ".slaprf-modal-backdrop [data-modal-confirm]"
      );
      expect(confirmBtn).not.toBeNull();
      confirmBtn!.click();
      await flushMicrotasks();
      await flushMicrotasks();
      expect(
        calls.some(
          (c) => c.method === "raceControl" && c.args[0] === "select" && c.args[1] === "FIN-1"
        )
      ).toBe(true);
      expect(document.body.textContent).not.toContain("marshalControl");
    } finally {
      view.destroy();
      announcer.update({ enabled: false });
      document.querySelectorAll(".slaprf-modal-backdrop").forEach((el) => el.remove());
    }
  });

  it("switches Pilots Roster filters in-place without border flash, isolates non-credential forms, enforces Maximum heats per pilot UI, and allows deleting pilots with <=2 in roster", async () => {
    window.localStorage.setItem("slaprf.races.setup_view.v1", "graph");
    window.localStorage.setItem("slaprf.races.setup_view_chosen.v1", "1");
    window.localStorage.setItem("slaprf.races.graph_spotlight_seen.v1", "1");

    const q1h1 = makeHeat("Q1-1", {
      order: 1,
      roundId: "s1-c1-qualifying",
      round: 1,
      column: 1,
      bracketLane: "qualifying",
      stageIndex: 1,
      stageFormat: "qualifying",
      shortLabel: "Q1-H1",
      title: "Qualifying R1",
      state: "confirmed",
      seats: [makeSeat(1, 1, { callsign: "Alpha", channel: 1, status: "finished" })],
    });
    const q2h1 = makeHeat("Q2-1", {
      order: 2,
      roundId: "s1-c2-qualifying",
      round: 2,
      column: 2,
      bracketLane: "qualifying",
      stageIndex: 1,
      stageFormat: "qualifying",
      shortLabel: "Q2-H1",
      title: "Qualifying R2",
      state: "confirmed",
      seats: [makeSeat(1, 1, { callsign: "Alpha", channel: 1, status: "finished" })],
    });
    const q3h1 = makeHeat("Q3-1", {
      order: 3,
      roundId: "s1-c3-qualifying",
      round: 3,
      column: 3,
      bracketLane: "qualifying",
      stageIndex: 1,
      stageFormat: "qualifying",
      shortLabel: "Q3-H1",
      title: "Qualifying R3",
      state: "ready",
      seats: [
        makeSeat(1, 2, { callsign: "Bravo", channel: 1 }),
        makeSeat(2, 0, { channel: 3 }),
      ],
    });

    const race = makeRaceState({
      mode: "race",
      raceId: "qual-cap",
      slug: "qual-cap",
      templateId: "qual_single_elim",
      lifecycle: "running",
      generated: true,
      activeStageIndex: 1,
      activeHeatId: "Q3-1",
      config: makeRaceSetupConfig({
        eventName: "Saturday Club Qualifier",
        qualifyingRounds: 3,
        maxPacksPerPilot: 2,
      }),
      roster: [
        makeEventPilot(1, { callsign: "Alpha", checkedIn: true, attendance: "active" }),
        makeEventPilot(2, { callsign: "Bravo", checkedIn: true, attendance: "active" }),
        makeEventPilot(3, { callsign: "Charlie", checkedIn: false, attendance: "active" }),
        makeEventPilot(4, { callsign: "Delta", checkedIn: true, attendance: "away" }),
      ],
      stages: [
        makeStage(1, {
          id: "stage-1",
          title: "Qualifying",
          format: "qualifying",
          status: "live",
          settings: {
            pilotsPerHeat: 4,
            seatChannels: [1, 3, 5, 8],
            targetLaps: 0,
            timeLimitSec: 120,
            qualifyingRounds: 3,
            qualifyingMetric: "consecutive_3",
            maxPacksPerPilot: 2,
            pointsRounds: 3,
            finalsFormat: "single_final",
            aceWinsRequired: 2,
            winnersAdvantageAce: false,
          },
        }),
      ],
      rounds: [
        makeRound("s1-c1-qualifying", { stageIndex: 1, round: 1, column: 1, bracketLane: "qualifying", title: "Qualifying R1", stageFormat: "qualifying", seedSource: "all_active_pilots" }),
        makeRound("s1-c2-qualifying", { stageIndex: 1, round: 2, column: 2, bracketLane: "qualifying", title: "Qualifying R2", stageFormat: "qualifying" }),
        makeRound("s1-c3-qualifying", { stageIndex: 1, round: 3, column: 3, bracketLane: "qualifying", title: "Qualifying R3", stageFormat: "qualifying" }),
      ],
      connections: [
        { id: "c-q1-q2", stageIndex: 1, fromRoundId: "s1-c1-qualifying", toRoundId: "s1-c2-qualifying", mode: "all_pilots", count: 0 },
        { id: "c-q2-q3", stageIndex: 1, fromRoundId: "s1-c2-qualifying", toRoundId: "s1-c3-qualifying", mode: "all_pilots", count: 0 },
      ],
      heats: [q1h1, q2h1, q3h1],
    });

    const store = makeStore({
      pilots: [
        makePilot(1, { callsign: "Alpha" }),
        makePilot(2, { callsign: "Bravo" }),
      ],
      gates: [makeGate(1)],
      raceState: race,
      eventState: { initialized: true, activeRaceId: "qual-cap", races: [race] },
    });
    replaceAppHash("#/races/qual-cap/edit");
    const { api, calls } = makeMockApiClient(store);
    const announcer = new Announcer(store);
    announcer.update({ enabled: false });

    const root = mountHtml('<div id="qual-cap-host" style="width:1440px;height:900px"></div><div id="dir-del-host"></div>');
    const view = new RacesView(root.querySelector("#qual-cap-host")!, store, api, announcer);
    const dirEditor = new PilotSlotsEditor(root.querySelector("#dir-del-host")!, store, api);
    await flushMicrotasks();

    try {
      // 1. Pilot Roster node in Graph view keeps exact DOM node reference & selected class across ALL/IN/FREE/OUT clicks
      const pilotsNodeBefore = root.querySelector<HTMLElement>('[data-round-node="stage1-pilots-in"]');
      expect(pilotsNodeBefore).not.toBeNull();
      const searchForm = pilotsNodeBefore!.querySelector("form[data-non-credential-form]");
      expect(searchForm).not.toBeNull();
      expect(searchForm!.querySelectorAll('input[type="password"]').length).toBe(0);

      for (const f of ["in", "unseated", "out", "all"] as const) {
        const btn = pilotsNodeBefore!.querySelector<HTMLButtonElement>(
          `[data-bkt-ui="pilots-node-filter"][data-filter="${f}"]`
        )!;
        btn.dispatchEvent(new PointerEvent("pointerdown", { bubbles: true, button: 0 }));
        btn.click();
        expect(root.querySelector('[data-round-node="stage1-pilots-in"]')).toBe(pilotsNodeBefore);
        expect(pilotsNodeBefore!.classList.contains("is-selected-node")).toBe(true);
        expect(btn.classList.contains("is-active")).toBe(true);
      }

      // 2. Q3-H1 open seat dropdown marks Alpha (2/2 heats) disabled with "(Max 2 heats)"
      const openSeatTrigger = root.querySelector<HTMLButtonElement>(
        '[data-bkt-seat-heat="Q3-1"][data-bkt-seat-idx="2"]'
      );
      expect(openSeatTrigger).not.toBeNull();
      openSeatTrigger!.click();
      await flushMicrotasks();
      const alphaOpt = document.querySelector<HTMLButtonElement>(
        '.rc-cselect-popover [data-cselect-option="pilot:1"]'
      );
      expect(alphaOpt).not.toBeNull();
      expect(alphaOpt!.disabled).toBe(true);
      expect(alphaOpt!.textContent).toContain("(Max 2 heats)");

      // 3. Qualifying settings modal displays "Maximum heats per pilot" (never "packs")
      root.querySelector<HTMLButtonElement>('button[data-bkt-action="open_qual_stage_settings"]')?.click();
      await flushMicrotasks();
      const modalText = document.querySelector(".slaprf-modal-backdrop")?.textContent ?? "";
      expect(modalText).toContain("Maximum heats per pilot");
      expect(modalText.toLowerCase()).not.toContain("packs");

      // 4. PilotSlotsEditor (#/pilots) enables delete button even when only 2 pilots exist in roster
      const delBtns = root.querySelectorAll<HTMLButtonElement>("#dir-del-host [data-remove-pilot]");
      expect(delBtns.length).toBe(2);
      expect(delBtns[0].disabled).toBe(false);
      expect(delBtns[1].disabled).toBe(false);
    } finally {
      dirEditor.destroy();
      view.destroy();
      announcer.update({ enabled: false });
      document.querySelectorAll(".slaprf-modal-backdrop, .rc-cselect-popover").forEach((el) => el.remove());
    }
  });

  it("keeps .races-page-topbar centered without horizontal overflow or chevron when switching between Run and Review", async () => {
    const race = buildTwoStageConfiguredRace({
      raceId: "topbar-sym",
      activeHeatId: "Q1-H1",
    });
    const store = makeStore({
      pilots: [1, 2, 3, 4].map((i) => makePilot(i)),
      gates: [makeGate(1)],
      raceState: race,
      eventState: { initialized: true, activeRaceId: "topbar-sym", races: [race] },
    });
    replaceAppHash("#/races/topbar-sym/live");
    const { api, calls } = makeMockApiClient(store);
    const announcer = new Announcer(store);
    announcer.update({ enabled: false });
    const root = mountHtml('<div id="topbar-sym-host" style="width:1129px;height:771px"></div>');
    const view = new RacesView(root.querySelector("#topbar-sym-host")!, store, api, announcer);
    await flushMicrotasks();
    try {
      const measureNav = () => {
        const left = root.querySelector<HTMLElement>("#topbar-sym-host .races-page-topbar > .rc-topbar-side.is-left")!;
        const right = root.querySelector<HTMLElement>("#topbar-sym-host .races-page-topbar > .rc-topbar-side.is-right")!;
        const seg = root.querySelector<HTMLElement>("#topbar-sym-host .races-page-topbar .rc-topleft-seg")!;
        const wrap = root.querySelector<HTMLElement>("#topbar-sym-host .races-page-topbar .rc-topleft-scroll-wrap")!;
        return {
          leftW: Math.round(left.getBoundingClientRect().width),
          rightW: Math.round(right.getBoundingClientRect().width),
          segX: Math.round(seg.getBoundingClientRect().x),
          overflowPx: seg.scrollWidth - seg.clientWidth,
          canRight: wrap.classList.contains("can-scroll-right"),
        };
      };

      const onRun = measureNav();
      expect(Math.abs(onRun.leftW - onRun.rightW)).toBeLessThanOrEqual(2);
      expect(onRun.overflowPx).toBeLessThanOrEqual(1);
      expect(onRun.canRight).toBe(false);

      root.querySelector<HTMLButtonElement>('#topbar-sym-host .rc-topleft-seg [data-race-tab="review"]')!.click();
      await flushMicrotasks();
      expect(root.querySelector("#topbar-sym-host .ws-standby-bar, #topbar-sym-host .ws-live-jump-bar")).not.toBeNull();

      const onReview = measureNav();
      expect(Math.abs(onReview.leftW - onReview.rightW)).toBeLessThanOrEqual(2);
      expect(Math.abs(onReview.segX - onRun.segX)).toBeLessThanOrEqual(2);
      expect(onReview.overflowPx).toBeLessThanOrEqual(1);
      expect(onReview.canRight).toBe(false);
    } finally {
      view.destroy();
      announcer.update({ enabled: false });
    }
  });

  it("keeps Practice Review table column widths constant when scratching or restoring a lap", async () => {
    const sess = makePracticeSession("prac-review-cols", {
      name: "Column Stability Session",
      active: true,
      pilots: [makeEventPilot(1, { callsign: "FAERRY", checkedIn: true })],
      laps: [
        makeLap(1, 1, 1, 11.42, { completedAtUs: 20_000_000, isBestLap: true }),
        makeLap(2, 1, 2, 11.98, { completedAtUs: 35_000_000, isBestLap: false, invalidated: false }),
      ],
    });
    const store = makeStore({
      pilots: [makePilot(1, { callsign: "FAERRY" })],
      gates: [makeGate(1)],
      practiceState: { initialized: true, activeSessionId: "prac-review-cols", sessions: [sess] },
    });
    const { api } = makeMockApiClient(store);
    const root = mountHtml('<div id="prac-review-host" style="width:1120px;height:760px"></div>');
    const view = new PracticeReviewTab(root.querySelector("#prac-review-host")!, store, api);
    await flushMicrotasks();
    try {
      const colRects = () =>
        Array.from(root.querySelectorAll<HTMLElement>("#prac-review-host .practice-review-table thead th")).map((th) => {
          const r = th.getBoundingClientRect();
          return { x: Math.round(r.x), w: Math.round(r.width) };
        });

      const before = colRects();
      expect(before.length).toBe(5);
      expect(root.querySelector("#prac-review-host .practice-review-table")?.textContent ?? "").not.toContain("Scratched");

      // Scratch lap 2 -> "vs Best" cell changes from "+0.560" to "Scratched"
      const scratchBtn = root.querySelector<HTMLButtonElement>('#prac-review-host button[data-review-toggle-lap="2"]');
      expect(scratchBtn).not.toBeNull();
      store.togglePracticeLap(2);
      await flushMicrotasks();
      expect(root.querySelector("#prac-review-host .practice-review-table")?.textContent ?? "").toContain("Scratched");

      const after = colRects();
      expect(after).toEqual(before);
    } finally {
      view.destroy();
    }
  });

  it("vertically centers Flight Line status pill labels inside .race-state-pill", async () => {
    location.hash = "#/races/pill-center-test/control";
    const race = buildTwoStageConfiguredRace({
      raceId: "pill-center-test",
      lifecycle: "active",
      activeStageIndex: 1,
      activeHeatId: "R1-H1",
      nextReadyHeatId: "",
    });
    race.heats[0]!.state = "running";
    race.heats[0]!.seats[0]!.status = "racing";
    race.heats[0]!.seats[1]!.status = "finished";

    const store = makeStore({
      pilots: [makePilot(1, { callsign: "FAERRY" }), makePilot(2, { callsign: "MeWo" })],
      gates: [makeGate(1)],
      raceState: race,
      eventState: { initialized: true, activeRaceId: "pill-center-test", races: [race] },
    });
    const { api, calls } = makeMockApiClient(store);
    const announcer = new Announcer(store);
    announcer.update({ enabled: false });
    const root = mountHtml('<div id="pill-center-host" style="width:1360px;height:820px"></div>');
    const view = new RacesView(root.querySelector("#pill-center-host")!, store, api, announcer);
    await flushMicrotasks();
    try {
      const pills = Array.from(
        root.querySelectorAll<HTMLElement>(
          '#pill-center-host [data-canvas-panel="heatline"] .race-state-pill.is-table-status-pill'
        )
      );
      expect(pills.length).toBeGreaterThanOrEqual(2);
      for (const pill of pills) {
        const lbl = pill.querySelector<HTMLElement>(".rc-lbl-full");
        expect(lbl).not.toBeNull();
        const pr = pill.getBoundingClientRect();
        const lr = lbl!.getBoundingClientRect();
        const topGap = lr.top - pr.top;
        const bottomGap = pr.bottom - lr.bottom;
        expect(Math.abs(topGap - bottomGap)).toBeLessThanOrEqual(1.5);
        const cs = getComputedStyle(lbl!);
        expect(cs.getPropertyValue("text-box-trim") || cs.lineHeight).toBeTruthy();
      }
    } finally {
      view.destroy();
    }
  });

  it("keeps HeatLapEditorModal outer height constant when deleting or adding laps and scrolls excess rows inside .lap-ed-table-wrap", async () => {
    location.hash = "#/races/lap-ed-fixed-h/control";
    const race = buildTwoStageConfiguredRace({
      raceId: "lap-ed-fixed-h",
      lifecycle: "active",
      activeStageIndex: 1,
      activeHeatId: "R1-H1",
      nextReadyHeatId: "",
    });
    const heat = race.heats[0]!;
    heat.state = "finished";
    heat.startToneUs = 1_000_000;
    heat.seats[0]!.status = "finished";
    heat.seats[0]!.lapsCompleted = 2;
    heat.seats[0]!.crossings = [
      { crossingId: 101, timestampUs: 1_800_000, peakRssiDbm: -42 },
      { crossingId: 102, timestampUs: 13_200_000, peakRssiDbm: -40 },
      { crossingId: 103, timestampUs: 24_700_000, peakRssiDbm: -41 },
    ];
    heat.seats[0]!.laps = [
      { crossingId: 101, lapNumber: 0, splitTimeSec: 0.8, cumulativeSec: 0.8, raceElapsedSec: 0.8, invalidated: false },
      { crossingId: 102, lapNumber: 1, splitTimeSec: 11.4, cumulativeSec: 12.2, raceElapsedSec: 12.2, invalidated: false },
      { crossingId: 103, lapNumber: 2, splitTimeSec: 11.5, cumulativeSec: 23.7, raceElapsedSec: 23.7, invalidated: false },
    ];

    const store = makeStore({
      pilots: [makePilot(1, { callsign: "FAERRY" }), makePilot(2, { callsign: "MeWo" })],
      gates: [makeGate(1)],
      raceState: race,
      eventState: { initialized: true, activeRaceId: "lap-ed-fixed-h", races: [race] },
    });
    const { api, calls } = makeMockApiClient(store);
    const announcer = new Announcer(store);
    announcer.update({ enabled: false });
    const root = mountHtml('<div id="lap-ed-fixed-host" style="width:1360px;height:820px"></div>');
    const view = new RacesView(root.querySelector("#lap-ed-fixed-host")!, store, api, announcer);
    await flushMicrotasks();
    try {
      const openBtn = root.querySelector<HTMLButtonElement>(
        '#lap-ed-fixed-host [data-canvas-panel="heatline"] button[data-open-lap-editor]'
      );
      expect(openBtn).not.toBeNull();
      openBtn!.click();
      await flushMicrotasks();

      const modalH = (): number =>
        Math.round(document.querySelector<HTMLElement>(".lap-editor-modal")!.getBoundingClientRect().height);

      const hInitial = modalH();
      expect(hInitial).toBeGreaterThan(400);

      // Delete a crossing -> modal height stays identical
      document.querySelector<HTMLButtonElement>("button[data-lap-ed-delete]")!.click();
      expect(modalH()).toBe(hInitial);

      // Add 8 crossings via Add Crossing -> modal height stays identical and .lap-ed-table-wrap scrolls
      for (let i = 0; i < 8; i++) {
        document.querySelector<HTMLButtonElement>("button[data-lap-ed-add-mode]")!.click();
        const svg = document.querySelector<SVGSVGElement>("[data-lap-ed-svg]")!;
        const r = svg.getBoundingClientRect();
        svg.dispatchEvent(
          new PointerEvent("pointerdown", {
            bubbles: true,
            button: 0,
            pointerType: "mouse",
            clientX: r.left + r.width * (0.25 + i * 0.07),
            clientY: r.top + r.height * 0.5,
          })
        );
      }
      expect(modalH()).toBe(hInitial);
      const wrap = document.querySelector<HTMLElement>(".lap-editor-modal .lap-ed-table-wrap")!;
      expect(wrap.scrollHeight).toBeGreaterThan(wrap.clientHeight);

      // Verify live Signals PilotRssiChart keeps Enter/Exit threshold readouts & controls active when detectorMode === "ai"
      document.querySelector<HTMLButtonElement>("button[data-lap-ed-close]")?.click();
      store.ingestMLStatus({
        ...store.mlStatus,
        config: { ...store.mlStatus.config, detectorMode: "ai", activeModelId: "ai-base-v0" },
      });
      root.querySelector<HTMLButtonElement>('#lap-ed-fixed-host [data-mobile-ctrl-nav="signals"]')?.click();
      await flushMicrotasks();
      const sigPanel = root.querySelector<HTMLElement>('#lap-ed-fixed-host [data-canvas-panel="signals"]');
      expect(sigPanel).not.toBeNull();
      expect((sigPanel!.textContent ?? "").includes("Enter & Exit thresholds")).toBe(true);
      sigPanel!.querySelector<HTMLButtonElement>('[data-gate-chip="1"]')?.click();
      await flushMicrotasks();
      expect((sigPanel!.textContent ?? "").includes("Enter -")).toBe(true);

      // Select "All" pilots pill -> shows all pilots & dragging Enter applies thresholds to EVERY pilot!
      const allPilotsPill = sigPanel!.querySelector<HTMLButtonElement>('.rc-signals-pilot-bar [data-race-sig-pilot="all"]');
      expect(allPilotsPill).not.toBeNull();
      allPilotsPill!.click();
      await flushMicrotasks();
      expect(sigPanel!.textContent ?? "").toContain("(All 4 pilots): Enter -");

      await new Promise((r) => window.requestAnimationFrame(() => r(undefined)));
      const sigChart = (view as unknown as {
        raceSignalsChart: {
          endUs: number | null;
          tags: Array<{ gateId: number; kind: "enter" | "exit"; x: number; y: number; w: number }>;
        };
      }).raceSignalsChart;
      expect(sigChart.endUs).toBeNull(); // Stays live without pausing!
      const enterTag = sigChart.tags.find((t) => t.gateId === 1 && t.kind === "enter");
      expect(enterTag).toBeDefined();
      const chartHost = sigPanel!.querySelector<HTMLElement>('[data-slot="chart"]')!;
      const cRect = chartHost.getBoundingClientRect();
      const hx = enterTag!.x + enterTag!.w * 0.5;
      const hy = enterTag!.y + 9;
      const thrCallsBefore = calls.filter((c) => c.method === "setGateThresholds").length;
      chartHost.dispatchEvent(
        new PointerEvent("pointerdown", {
          bubbles: true,
          button: 0,
          clientX: cRect.left + hx,
          clientY: cRect.top + hy,
          pointerId: 11,
          pointerType: "mouse",
        })
      );
      chartHost.dispatchEvent(
        new PointerEvent("pointermove", {
          bubbles: true,
          clientX: cRect.left + hx,
          clientY: cRect.top + hy - 28,
          pointerId: 11,
          pointerType: "mouse",
        })
      );
      chartHost.dispatchEvent(
        new PointerEvent("pointerup", {
          bubbles: true,
          clientX: cRect.left + hx,
          clientY: cRect.top + hy - 28,
          pointerId: 11,
          pointerType: "mouse",
        })
      );
      await flushMicrotasks();
      const thrCallsAfter = calls.filter((c) => c.method === "setGateThresholds");
      expect(thrCallsAfter.length).toBe(thrCallsBefore + 1);
      const batch = thrCallsAfter[thrCallsAfter.length - 1]!.args[0] as Array<{
        gateId: number;
        slotIndex: number;
        enterDbm: number;
      }>;
      expect(batch.length).toBe(1);
      expect(batch[0]!.slotIndex).toBe(0); // Gate-wide All pilots!
    } finally {
      document.querySelector<HTMLButtonElement>("button[data-lap-ed-close]")?.click();
      view.destroy();
    }
  });

  it("switches cleanly between All and individual pilot pills in Practice Signals, hides red crossings on All, and overrides all flying pilots on threshold drag", async () => {
    location.hash = "#/practice/indoor-whoop-pack";
    const p1 = makePilot(9, { callsign: "FPV6", band: 1, channel: 1, frequencyMhz: 5658, color: "#38bdf8" });
    const p2 = makePilot(12, { callsign: "Ricky", band: 1, channel: 8, frequencyMhz: 5917, color: "#f59e0b" });
    const p3 = makePilot(15, { callsign: "Faerry", band: 1, channel: 4, frequencyMhz: 5769, color: "#a3e635" });
    const g1 = makeGate(1, {
      name: "H1",
      timerLabel: "H1",
      role: "START_FINISH",
      enterThresholds: [-55, -57, -56],
      exitThresholds: [-76, -62, -66],
    });
    const sess = makePracticeSession("indoor-pack", {
      name: "Indoor Whoop Pack",
      active: true,
      pilots: [
        { slotIndex: 9, callsign: "FPV6", color: "#38bdf8", band: 1, channel: 1, frequencyMhz: 5658 },
        { slotIndex: 12, callsign: "Ricky", color: "#f59e0b", band: 1, channel: 8, frequencyMhz: 5917 },
        { slotIndex: 15, callsign: "Faerry", color: "#a3e635", band: 1, channel: 4, frequencyMhz: 5769 },
      ],
      trackInitialized: true,
      trackSnapshot: [g1],
      crossings: [
        { eventId: 501, gateId: 1, slotIndex: 9, callsign: "FPV6", timestampUs: 8_000_000, peakRssiDbm: -42, estimatedSpeedMph: 20, startedLap: true },
        { eventId: 502, gateId: 1, slotIndex: 12, callsign: "Ricky", timestampUs: 9_000_000, peakRssiDbm: -44, estimatedSpeedMph: 22, startedLap: true },
        { eventId: 503, gateId: 1, slotIndex: 12, callsign: "Ricky", timestampUs: 10_500_000, peakRssiDbm: -54, estimatedSpeedMph: 15, invalidReason: "MIN_LAP", invalidDetail: "too soon" },
      ],
      filtered: [
        { gateId: 1, slotIndex: 12, timestampUs: 11_200_000, peakRssiDbm: -55, reason: "MIN_LAP", detail: "Lap would be 2.2s" },
      ],
    });
    const store = makeStore();
    store.hydrate({
      ...storeSnapshotFrom(store),
      pilots: [p1, p2, p3],
      gates: [g1],
      crossings: sess.crossings,
      filtered: sess.filtered ?? [],
      practiceState: {
        initialized: true,
        activeSessionId: "indoor-pack",
        selectedSessionId: "indoor-pack",
        sessions: [sess],
      },
    });
    const { api, calls } = makeMockApiClient(store);
    const root = mountHtml('<div id="prac-sig-all-host" style="width:1360px;height:820px"></div>');
    const host = root.querySelector<HTMLElement>("#prac-sig-all-host")!;
    const view = new PracticeView(host, store, api);
    try {
      await flushMicrotasks();
      host.querySelector<HTMLButtonElement>('[data-practice-mobile-tab="signals"]')!.click();
      await flushMicrotasks();

      const sigHost = host.querySelector<HTMLElement>('[data-slot="mobile-signals"]')!;
      const chartRef = () =>
        (view as unknown as {
          practiceSignalsChart: {
            isMultiPilotMode: boolean;
            activePilotSlot: number;
            passes: (from: number, to: number) => Array<{ counted: boolean; title: string }>;
            tags: Array<{ gateId: number; kind: "enter" | "exit"; x: number; y: number; w: number }>;
          };
        }).practiceSignalsChart;

      // Default single-pilot mode on Ricky (click Ricky -> click All -> click Ricky directly back!)
      sigHost.querySelector<HTMLButtonElement>('[data-practice-sig-pilot="12"]')!.click();
      await flushMicrotasks();
      expect(chartRef().isMultiPilotMode).toBe(false);
      expect(chartRef().activePilotSlot).toBe(12);
      // Individual pilot pill DOES show red rejected crossings
      expect(chartRef().passes(0, 20_000_000).some((m) => !m.counted)).toBe(true);

      // Click All -> genuinely stays in multi-pilot mode (not reset by ensureSinglePilotFocusForMobileTab!)
      sigHost.querySelector<HTMLButtonElement>('[data-practice-sig-pilot="all"]')!.click();
      await flushMicrotasks();
      expect(chartRef().isMultiPilotMode).toBe(true);
      // All mode shows ONLY positive counted crossings (zero red crossings!)
      const allPasses = chartRef().passes(0, 20_000_000);
      expect(allPasses.length).toBe(2);
      expect(allPasses.every((m) => m.counted)).toBe(true);

      // Click directly back onto Ricky (12) without needing to click FPV6 (9) first!
      sigHost.querySelector<HTMLButtonElement>('[data-practice-sig-pilot="12"]')!.click();
      await flushMicrotasks();
      expect(chartRef().isMultiPilotMode).toBe(false);
      expect(chartRef().activePilotSlot).toBe(12);

      // Switch back to All, focus H1, and drag Enter WHILE LIVE (without pausing or unlocking!) -> overrides ALL pilots (slotIndex=0)!
      sigHost.querySelector<HTMLButtonElement>('[data-practice-sig-pilot="all"]')!.click();
      await flushMicrotasks();
      sigHost.querySelector<HTMLButtonElement>('[data-gate-chip="1"]')!.click();
      await new Promise((r) => window.requestAnimationFrame(() => r(undefined)));
      expect(sigHost.textContent ?? "").toContain("H1 (All 3 pilots): Enter -");
      expect((chartRef() as unknown as { endUs: number | null }).endUs).toBeNull();
      const enterTag = chartRef().tags.find((t) => t.gateId === 1 && t.kind === "enter")!;
      expect(enterTag).toBeDefined();
      const chartBox = sigHost.querySelector<HTMLElement>('[data-slot="chart"]')!;
      const cRect = chartBox.getBoundingClientRect();
      const hx = enterTag.x + enterTag.w * 0.5;
      const hy = enterTag.y + 9;
      const beforeCount = calls.filter((c) => c.method === "setGateThresholds").length;
      chartBox.dispatchEvent(new PointerEvent("pointerdown", { bubbles: true, button: 0, clientX: cRect.left + hx, clientY: cRect.top + hy, pointerId: 21, pointerType: "mouse" }));
      chartBox.dispatchEvent(new PointerEvent("pointermove", { bubbles: true, clientX: cRect.left + hx, clientY: cRect.top + hy - 24, pointerId: 21, pointerType: "mouse" }));
      chartBox.dispatchEvent(new PointerEvent("pointerup", { bubbles: true, clientX: cRect.left + hx, clientY: cRect.top + hy - 24, pointerId: 21, pointerType: "mouse" }));
      await flushMicrotasks();
      expect((chartRef() as unknown as { endUs: number | null }).endUs).toBeNull(); // Still live after drag!
      const thrCalls = calls.filter((c) => c.method === "setGateThresholds");
      expect(thrCalls.length).toBe(beforeCount + 1);
      const updates = thrCalls[thrCalls.length - 1]!.args[0] as Array<{ slotIndex: number; enterDbm: number; exitDbm?: number }>;
      expect(updates.length).toBe(1);
      expect(updates[0]!.slotIndex).toBe(0); // Gate-wide All pilots!

      // On "All" (3 pilots: FPV6=9, Ricky=12, Faerry=15), all 3 pilot checkboxes are checked.
      // Unchecking Faerry=15 leaves FPV6=9 and Ricky=12 checked ("2 selected pilots").
      const check9 = sigHost.querySelector<HTMLElement>('[data-practice-sig-pilot="9"] [data-sig-pilot-check="9"]')!;
      const check12 = sigHost.querySelector<HTMLElement>('[data-practice-sig-pilot="12"] [data-sig-pilot-check="12"]')!;
      const check15 = sigHost.querySelector<HTMLElement>('[data-practice-sig-pilot="15"] [data-sig-pilot-check="15"]')!;
      const dot9 = sigHost.querySelector<HTMLElement>('[data-practice-sig-pilot="9"] .dot')!;
      expect(check9).not.toBeNull();
      expect(dot9).not.toBeNull();
      expect(check9.getAttribute("aria-checked")).toBe("true");
      expect(check12.getAttribute("aria-checked")).toBe("true");
      expect(check15.getAttribute("aria-checked")).toBe("true");
      // Checkbox sits strictly to the left of the colored dot when visible
      const check9Rect = check9.getBoundingClientRect();
      const dot9Rect = dot9.getBoundingClientRect();
      if (check9Rect.width > 0) {
        expect(check9Rect.right <= dot9Rect.left).toBe(true);
      }
      check15.click();
      await flushMicrotasks();
      expect(check9.getAttribute("aria-checked")).toBe("true");
      expect(check12.getAttribute("aria-checked")).toBe("true");
      expect(check15.getAttribute("aria-checked")).toBe("false");
      expect(chartRef().isMultiPilotMode).toBe(true);
      expect(sigHost.textContent ?? "").toContain("H1 (2 selected pilots): Enter -");

      // Drag Enter while those 2 pilots are checked -> updates ONLY slotIndex 9 and 12 (NOT 0 and NOT 15)!
      await new Promise((r) => window.requestAnimationFrame(() => r(undefined)));
      const subsetTag = chartRef().tags.find((t) => t.gateId === 1 && t.kind === "enter")!;
      const subsetBefore = calls.filter((c) => c.method === "setGateThresholds").length;
      const sx = subsetTag.x + subsetTag.w * 0.5;
      const sy = subsetTag.y + 9;
      chartBox.dispatchEvent(new PointerEvent("pointerdown", { bubbles: true, button: 0, clientX: cRect.left + sx, clientY: cRect.top + sy, pointerId: 22, pointerType: "mouse" }));
      chartBox.dispatchEvent(new PointerEvent("pointermove", { bubbles: true, clientX: cRect.left + sx, clientY: cRect.top + sy - 18, pointerId: 22, pointerType: "mouse" }));
      chartBox.dispatchEvent(new PointerEvent("pointerup", { bubbles: true, clientX: cRect.left + sx, clientY: cRect.top + sy - 18, pointerId: 22, pointerType: "mouse" }));
      await flushMicrotasks();
      const subsetCalls = calls.filter((c) => c.method === "setGateThresholds");
      expect(subsetCalls.length).toBe(subsetBefore + 1);
      const subsetUpdates = subsetCalls[subsetCalls.length - 1]!.args[0] as Array<{ slotIndex: number; enterDbm: number }>;
      expect(subsetUpdates.map((u) => u.slotIndex)).toEqual([9, 12]);

      // Simulate server snapshot with Global (-44 / -58) + Ricky (slot 12, pos 1) customized (-50 / -62):
      // Ricky's pilot pill shows `.sig-pilot-custom-icon` pencil, FPV6 does NOT, and Ricky's view offers "Reset to All"!
      const g1Custom = makeGate(1, {
        name: "H1",
        timerLabel: "H1",
        role: "START_FINISH",
        globalEnterThreshold: -44,
        globalExitThreshold: -58,
        globalThresholdsPinned: true,
        enterThresholds: [0, -50, 0],
        exitThresholds: [0, -62, 0],
        pilotCustomThresholds: [false, true, false],
      });
      sess.trackSnapshot = [g1Custom];
      store.hydrate({
        ...storeSnapshotFrom(store),
        pilots: [p1, p2, p3],
        gates: [g1Custom],
        crossings: sess.crossings,
        filtered: sess.filtered ?? [],
        practiceState: {
          initialized: true,
          activeSessionId: "indoor-pack",
          selectedSessionId: "indoor-pack",
          sessions: [sess],
        },
      });
      await flushMicrotasks();

      const rickyPill = sigHost.querySelector<HTMLElement>('[data-practice-sig-pilot="12"]')!;
      const fpv6Pill = sigHost.querySelector<HTMLElement>('[data-practice-sig-pilot="9"]')!;
      expect(rickyPill.querySelector(".sig-pilot-custom-icon")).not.toBeNull();
      expect(fpv6Pill.querySelector(".sig-pilot-custom-icon")).toBeNull();

      // Open Ricky's pill -> shows (custom) and "Reset to All" button; clicking it sends slotIndex=12 enterDbm=0!
      rickyPill.click();
      await flushMicrotasks();
      expect(sigHost.textContent ?? "").toContain("H1: Enter -50 / Exit -62 dBm (custom)");
      const resetToAllBtn = sigHost.querySelector<HTMLButtonElement>('[data-calib="reset"]');
      expect(resetToAllBtn).not.toBeNull();
      expect(resetToAllBtn!.textContent ?? "").toContain("Reset to All");
      const beforeResetCount = calls.filter((c) => c.method === "setGateThresholds").length;
      resetToAllBtn!.click();
      await flushMicrotasks();
      const resetCalls = calls.filter((c) => c.method === "setGateThresholds");
      expect(resetCalls.length).toBe(beforeResetCount + 1);
      const resetBatch = resetCalls[resetCalls.length - 1]!.args[0] as Array<{ slotIndex: number; enterDbm: number; exitDbm?: number }>;
      expect(resetBatch).toEqual([{ gateId: 1, slotIndex: 12, enterDbm: 0, exitDbm: 0 }]);
    } finally {
      view.destroy();
    }
  });

  it("hides disabled track pilots (unassigned channel=0 or toggled off with historical laps) from Signals pills", async () => {
    location.hash = "#/practice/session-1";
    const p1 = makePilot(1, { callsign: "Din", enabled: true, band: 1, channel: 1, frequencyMhz: 5658, color: "#ef4444" });
    const p2 = makePilot(2, { callsign: "Morbid", enabled: true, band: 1, channel: 2, frequencyMhz: 5695, color: "#3b82f6" });
    const p3 = makePilot(3, { callsign: "Ramon", enabled: false, band: 1, channel: 0, frequencyMhz: 0, color: "#10b981" });
    const p4 = makePilot(4, { callsign: "OneEye", enabled: false, band: 1, channel: 3, frequencyMhz: 5732, color: "#f59e0b" });
    const g1 = makeGate(1, { name: "H1", timerLabel: "H1", role: "START_FINISH" });

    const sess = makePracticeSession("session-468605-3", {
      name: "Session 1",
      active: true,
      pilots: [
        { slotIndex: 1, callsign: "Din", color: "#ef4444", band: 1, channel: 1, frequencyMhz: 5658 },
        { slotIndex: 2, callsign: "Morbid", color: "#3b82f6", band: 1, channel: 2, frequencyMhz: 5695 },
        { slotIndex: 3, callsign: "Ramon", color: "#10b981", band: 1, channel: 0, frequencyMhz: 0 },
      ],
      trackInitialized: true,
      trackSnapshot: [g1],
      laps: [
        makeLap(1, 1, 12.4, { callsign: "Din" }),
        makeLap(2, 4, 11.8, { callsign: "OneEye" }),
      ],
      crossings: [
        makeCrossing(1, 1, 1, { callsign: "Din", frequencyMhz: 5658 }),
        makeCrossing(2, 1, 3, { callsign: "Ramon", frequencyMhz: 5695 }),
        makeCrossing(3, 1, 4, { callsign: "OneEye", frequencyMhz: 5732 }),
      ],
    });

    const store = makeStore();
    store.hydrate({
      ...storeSnapshotFrom(store),
      pilots: [p1, p2, p3, p4],
      gates: [g1],
      laps: sess.laps,
      crossings: sess.crossings,
      practiceState: {
        initialized: true,
        activeSessionId: "session-468605-3",
        selectedSessionId: "session-468605-3",
        sessions: [sess],
      },
    });

    const { api } = makeMockApiClient(store);
    const root = mountHtml('<div id="prac-sig-disabled-host" style="width:1360px;height:820px"></div>');
    const host = root.querySelector<HTMLElement>("#prac-sig-disabled-host")!;
    const view = new PracticeView(host, store, api);
    try {
      await flushMicrotasks();
      host.querySelector<HTMLButtonElement>('[data-practice-mobile-tab="signals"]')!.click();
      await flushMicrotasks();

      const sigHost = host.querySelector<HTMLElement>('[data-slot="mobile-signals"]')!;
      const sigPillSlots = Array.from(
        sigHost.querySelectorAll<HTMLButtonElement>("[data-practice-sig-pilot]")
      ).map((b) => b.dataset.practiceSigPilot);
      expect(sigPillSlots).toEqual(["all", "1", "2"]);
      expect(sigHost.querySelector('[data-practice-sig-pilot="all"] .mono.note')?.textContent?.trim()).toBe("2");

      // Mobile PilotPicker on Signals tab also excludes disabled slots 3 and 4
      const pickerHost = host.querySelector<HTMLElement>('[data-slot="picker"]')!;
      const mobilePickerSlots = Array.from(
        pickerHost.querySelectorAll<HTMLButtonElement>("button[data-pilot]")
      ).map((b) => b.dataset.pilot);
      expect(mobilePickerSlots).toEqual(["all", "1", "2"]);

      // Select Morbid (slot 2), then disable Morbid on the track (channel=0) -> pill 2 disappears and selection falls back to Din (slot 1)
      sigHost.querySelector<HTMLButtonElement>('[data-practice-sig-pilot="2"]')!.click();
      await flushMicrotasks();
      const updatedSess = {
        ...sess,
        pilots: [
          { slotIndex: 1, callsign: "Din", color: "#ef4444", band: 1, channel: 1, frequencyMhz: 5658 },
          { slotIndex: 2, callsign: "Morbid", color: "#3b82f6", band: 1, channel: 0, frequencyMhz: 0 },
          { slotIndex: 3, callsign: "Ramon", color: "#10b981", band: 1, channel: 0, frequencyMhz: 0 },
        ],
      };
      store.hydrate({
        ...storeSnapshotFrom(store),
        pilots: [p1, { ...p2, enabled: false, channel: 0, frequencyMhz: 0 }, p3, p4],
        gates: [g1],
        laps: sess.laps,
        crossings: sess.crossings,
        practiceState: {
          initialized: true,
          activeSessionId: "session-468605-3",
          selectedSessionId: "session-468605-3",
          sessions: [updatedSess],
        },
      });
      await flushMicrotasks();

      const afterSlots = Array.from(
        sigHost.querySelectorAll<HTMLButtonElement>("[data-practice-sig-pilot]")
      ).map((b) => b.dataset.practiceSigPilot);
      expect(afterSlots).toEqual(["all", "1"]);
      expect(
        sigHost.querySelector<HTMLButtonElement>('[data-practice-sig-pilot="1"]')?.classList.contains("is-active")
      ).toBe(true);
    } finally {
      view.destroy();
    }
  });
});
