import { Component } from "../core/component";
import { esc } from "../core/format";
import { icons } from "../core/icons";
import { formatBandChannelShort } from "../core/vtx_channels";
import { practiceStats } from "../state/analysis";
import { AppStore } from "../state/store";
import { PilotSlot } from "../types/models";

const IDLE_REFRESH_MS = 5000;

export interface PilotPickerOptions {
  /** Currently selected slot; null means the "All" chip. */
  value: () => number | null;
  onSelect: (slotIndex: number | null) => void;
  /** Show an "All" chip before the pilots. */
  includeAll?: boolean;
  /** Optional predicate to display a custom-threshold pencil icon next to customized pilot chips. */
  hasCustomBadge?: (slotIndex: number) => boolean;
  /** Optional multi-select checkbox mode (used on Signals). */
  showCheckboxes?: () => boolean;
  isSlotChecked?: (slotIndex: number) => boolean;
  onToggleCheck?: (slotIndex: number) => void;
  /** Optional filter predicate (e.g. hiding disabled/unassigned pilots on Signals). */
  filterPilot?: (pilot: PilotSlot) => boolean;
}

/** Row of pilot chips. Used by the live view (with "All") and pilot analysis. */
export class PilotPicker extends Component {
  private readonly store: AppStore;
  private readonly opts: PilotPickerOptions;
  private readonly trackEl: HTMLElement;
  private readonly leftCueBtn: HTMLButtonElement;
  private readonly rightCueBtn: HTMLButtonElement;
  private renderedStructureSig = "";

  constructor(el: HTMLElement, store: AppStore, opts?: Partial<PilotPickerOptions>) {
    super(el);
    this.store = store;
    this.opts = {
      value: opts?.value ?? (() => store.selectedPilot),
      onSelect: opts?.onSelect ?? ((slot) => slot !== null && store.selectPilot(slot)),
      includeAll: opts?.includeAll ?? false,
      hasCustomBadge: opts?.hasCustomBadge,
      showCheckboxes: opts?.showCheckboxes,
      isSlotChecked: opts?.isSlotChecked,
      onToggleCheck: opts?.onToggleCheck,
      filterPilot: opts?.filterPilot,
    };
    el.classList.add("pilot-picker-shell");
    el.innerHTML = `
      <button type="button" class="pilot-picker-cue is-left" data-pilot-scroll="-1" aria-label="Scroll pilots left" title="More pilots left" hidden>${icons.chevronLeft(14)}</button>
      <div class="pilot-picker" role="tablist" aria-label="Pilot" data-pilot-track></div>
      <button type="button" class="pilot-picker-cue is-right" data-pilot-scroll="1" aria-label="Scroll pilots right" title="More pilots right" hidden>${icons.chevronRight(14)}</button>`;

    this.trackEl = el.querySelector<HTMLElement>("[data-pilot-track]")!;
    this.leftCueBtn = el.querySelector<HTMLButtonElement>('[data-pilot-scroll="-1"]')!;
    this.rightCueBtn = el.querySelector<HTMLButtonElement>('[data-pilot-scroll="1"]')!;

    let activePointerId: number | null = null;
    let downX = 0;
    let downY = 0;
    let downScrollLeft = 0;
    let lastX = 0;
    let lastMoveTime = 0;
    let velocityX = 0;
    let draggedDuringPointer = false;
    let suppressNextClick = false;
    let momentumRaf = 0;

    const cancelMomentum = () => {
      if (momentumRaf) {
        window.cancelAnimationFrame(momentumRaf);
        momentumRaf = 0;
      }
      this.trackEl.classList.remove("is-dragging");
    };

    const startMomentum = () => {
      if (Math.abs(velocityX) < 0.12) return;
      let lastFrameTime = performance.now();
      const step = (now: number) => {
        const dt = Math.min(32, Math.max(1, now - lastFrameTime));
        lastFrameTime = now;
        const delta = velocityX * dt;
        const prev = this.trackEl.scrollLeft;
        this.trackEl.scrollLeft -= delta;
        // Smooth inertial decay (~0.95 per 16ms frame)
        velocityX *= Math.pow(0.95, dt / 16);
        if (Math.abs(velocityX) >= 0.05 && Math.abs(this.trackEl.scrollLeft - prev) > 0.08) {
          momentumRaf = window.requestAnimationFrame(step);
        } else {
          momentumRaf = 0;
        }
      };
      momentumRaf = window.requestAnimationFrame(step);
    };

    let clearSuppressTimer = 0;

    this.listen(el, "pointerdown", (e: PointerEvent) => {
      if (e.button !== 0 && e.pointerType === "mouse") return;
      if (e.pointerType === "touch") return;
      if ((e.target as HTMLElement).closest("[data-pilot-scroll]")) return;
      if (clearSuppressTimer) {
        window.clearTimeout(clearSuppressTimer);
        clearSuppressTimer = 0;
      }
      cancelMomentum();
      activePointerId = e.pointerId;
      downX = e.clientX;
      downY = e.clientY;
      lastX = e.clientX;
      lastMoveTime = performance.now();
      velocityX = 0;
      downScrollLeft = this.trackEl.scrollLeft;
      draggedDuringPointer = false;
      suppressNextClick = false;
    });

    const onWindowPointerMove = (e: PointerEvent) => {
      if (activePointerId === null || e.pointerId !== activePointerId) return;
      const dxTotal = e.clientX - downX;
      const dyTotal = e.clientY - downY;
      if (!draggedDuringPointer) {
        if (Math.abs(dxTotal) > 6 && Math.abs(dxTotal) >= Math.abs(dyTotal)) {
          draggedDuringPointer = true;
          suppressNextClick = true;
          this.trackEl.classList.add("is-dragging");
        }
      }
      if (draggedDuringPointer) {
        const now = performance.now();
        const dt = Math.max(1, now - lastMoveTime);
        const stepDx = e.clientX - lastX;
        const instVel = stepDx / dt;
        velocityX = velocityX * 0.35 + instVel * 0.65;
        lastX = e.clientX;
        lastMoveTime = now;
        this.trackEl.scrollLeft = downScrollLeft - dxTotal;
      }
    };

    const onWindowPointerUp = (e: PointerEvent) => {
      if (activePointerId === null || e.pointerId !== activePointerId) return;
      activePointerId = null;
      this.trackEl.classList.remove("is-dragging");
      if (draggedDuringPointer) {
        if (performance.now() - lastMoveTime > 75) {
          velocityX = 0;
        }
        startMomentum();
        if (clearSuppressTimer) window.clearTimeout(clearSuppressTimer);
        clearSuppressTimer = window.setTimeout(() => {
          suppressNextClick = false;
          draggedDuringPointer = false;
          clearSuppressTimer = 0;
        }, 50);
      } else {
        suppressNextClick = false;
        draggedDuringPointer = false;
      }
    };

    window.addEventListener("pointermove", onWindowPointerMove, { passive: true });
    window.addEventListener("pointerup", onWindowPointerUp, { passive: true });
    window.addEventListener("pointercancel", onWindowPointerUp, { passive: true });
    this.onDispose(() => {
      cancelMomentum();
      window.removeEventListener("pointermove", onWindowPointerMove);
      window.removeEventListener("pointerup", onWindowPointerUp);
      window.removeEventListener("pointercancel", onWindowPointerUp);
    });

    const handleSelect = (e: Event) => {
      const scrollBtn = (e.target as HTMLElement).closest<HTMLButtonElement>("[data-pilot-scroll]");
      if (scrollBtn) {
        e.preventDefault();
        e.stopPropagation();
        cancelMomentum();
        const dir = Number(scrollBtn.dataset.pilotScroll) || 1;
        this.trackEl.scrollBy({
          left: dir * Math.max(140, Math.round(this.trackEl.clientWidth * 0.68)),
          behavior: "smooth",
        });
        return;
      }
      if (suppressNextClick || draggedDuringPointer) {
        suppressNextClick = false;
        draggedDuringPointer = false;
        e.preventDefault();
        e.stopPropagation();
        return;
      }
      const chk = (e.target as HTMLElement).closest<HTMLElement>("[data-sig-pilot-check]");
      if (chk) {
        e.stopPropagation();
        const slot = Number(chk.dataset.sigPilotCheck);
        if (slot > 0) {
          this.opts.onToggleCheck?.(slot);
        }
        return;
      }
      const chip = (e.target as HTMLElement).closest<HTMLElement>("[data-pilot]");
      if (!chip) return;
      const v = chip.dataset.pilot;
      this.opts.onSelect(v === "all" ? null : Number(v));
      const maxScroll = this.trackEl.scrollWidth - this.trackEl.clientWidth;
      if (maxScroll > 0) {
        const trackRect = this.trackEl.getBoundingClientRect();
        const chipRect = chip.getBoundingClientRect();
        const pad = 28;
        let targetLeft = this.trackEl.scrollLeft;
        if (chipRect.left < trackRect.left + pad) {
          targetLeft += chipRect.left - (trackRect.left + pad);
        } else if (chipRect.right > trackRect.right - pad) {
          targetLeft += chipRect.right - (trackRect.right - pad);
        }
        targetLeft = Math.max(0, Math.min(maxScroll, targetLeft));
        try {
          this.trackEl.scrollTo({ left: targetLeft, behavior: "smooth" });
        } catch {
          this.trackEl.scrollLeft = targetLeft;
        }
      }
    };
    this.listen(el, "click", handleSelect);
    let scrollCueRaf = 0;
    this.trackEl.addEventListener(
      "scroll",
      () => {
        if (scrollCueRaf) return;
        scrollCueRaf = window.requestAnimationFrame(() => {
          scrollCueRaf = 0;
          this.syncScrollCues();
        });
      },
      { passive: true }
    );
    const onResize = () => this.syncScrollCues();
    window.addEventListener("resize", onResize);
    this.onDispose(() => window.removeEventListener("resize", onResize));
    if (typeof ResizeObserver !== "undefined") {
      const ro = new ResizeObserver(() => this.syncScrollCues());
      ro.observe(this.trackEl);
      this.onDispose(() => ro.disconnect());
    }
    this.onDispose(store.subscribe(["config", "selection", "laps", "crossings", "practice"], () => this.render()));
    const timer = window.setInterval(() => this.render(), IDLE_REFRESH_MS);
    this.onDispose(() => window.clearInterval(timer));
    this.render();
  }

  private syncScrollCues(): void {
    const maxScroll = Math.max(0, this.trackEl.scrollWidth - this.trackEl.clientWidth);
    const canLeft = maxScroll > 4 && this.trackEl.scrollLeft > 4;
    const canRight = maxScroll > 4 && this.trackEl.scrollLeft < maxScroll - 4;
    this.leftCueBtn.hidden = !canLeft;
    this.rightCueBtn.hidden = !canRight;
    this.el.classList.toggle("can-scroll-left", canLeft);
    this.el.classList.toggle("can-scroll-right", canRight);
  }

  public refresh(): void {
    this.render();
  }

  private render(): void {
    const selected = this.opts.value();
    const rawEnabled = this.store.enabledPilots;
    const enabled = this.opts.filterPilot ? rawEnabled.filter(this.opts.filterPilot) : rawEnabled;
    const withChecks = Boolean(this.opts.showCheckboxes?.());
    const checkedSlots = withChecks
      ? enabled.filter((p) => Boolean(this.opts.isSlotChecked?.(p.slotIndex))).map((p) => p.slotIndex)
      : [];
    const customMask = enabled
      .map((p) => (this.opts.hasCustomBadge?.(p.slotIndex) ? "1" : "0"))
      .join("");
    const structureSig = `${this.opts.includeAll ? "all|" : ""}${withChecks ? `chk:${selected ?? "all"}:${checkedSlots.join(",")}|` : ""}${enabled.map((p) => p.slotIndex).join(",")}|${customMask}`;

    if (structureSig !== this.renderedStructureSig) {
      this.renderedStructureSig = structureSig;
      const isAllActive = withChecks
        ? checkedSlots.length === enabled.length && selected === null
        : selected === null;
      const all = this.opts.includeAll
        ? `<button class="pilot-chip pilot-chip-all ${isAllActive ? "is-active" : ""}" role="tab"
             aria-selected="${isAllActive}" data-pilot="all">
             <span class="pilot-chip-name">All</span>
           </button>`
        : "";
      const pilots = enabled
        .map((p) => {
          const isChecked = withChecks ? checkedSlots.includes(p.slotIndex) : p.slotIndex === selected;
          const active = withChecks ? !isAllActive && isChecked : p.slotIndex === selected;
          const dim = withChecks && !isAllActive && !isChecked;
          const s = practiceStats(this.store, p);
          const laps = s.laps.length;
          const chLabel = p.channel > 0 ? formatBandChannelShort(p.band, p.channel) : "";
          const hasCustom = Boolean(this.opts.hasCustomBadge?.(p.slotIndex));
          const checkHtml = withChecks
            ? `<span class="practice-sector-checkbox sig-pilot-check ${isChecked ? "is-checked" : ""}" data-sig-pilot-check="${p.slotIndex}" role="checkbox" aria-checked="${isChecked}" tabindex="0" title="${isChecked ? `Hide ${esc(p.callsign)} trace` : `Overlay ${esc(p.callsign)} trace`}" aria-label="Toggle ${esc(p.callsign)} trace"></span>`
            : "";
          return `
            <button class="pilot-chip ${active ? "is-active" : ""} ${dim ? "is-dim" : ""} ${s.onTrack ? "is-live" : ""}" role="tab" aria-selected="${active}" data-pilot="${p.slotIndex}" data-analytics-pilot-pill="${p.slotIndex}" style="--c:${p.color}">
              ${checkHtml}
              <span class="dot ${s.onTrack ? "is-live" : ""}"></span>
              <span class="pilot-chip-name">${esc(p.callsign)}</span>
              ${hasCustom ? `<span class="sig-pilot-custom-icon" title="Custom Enter / Exit thresholds" aria-label="Custom thresholds">${icons.pencil(11)}</span>` : ""}
              <span class="pilot-chip-chan mono">${esc(chLabel)}</span>
              <span class="pilot-chip-time">${laps} laps</span>
            </button>`;
        })
        .join("");
      this.trackEl.innerHTML = all + pilots;
      requestAnimationFrame(() => this.syncScrollCues());
      return;
    }

    const isAll = withChecks
      ? checkedSlots.length === enabled.length && selected === null
      : selected === null;
    const allBtn = this.trackEl.querySelector<HTMLButtonElement>('button[data-pilot="all"]');
    if (allBtn) {
      allBtn.classList.toggle("is-active", isAll);
      allBtn.setAttribute("aria-selected", String(isAll));
    }

    for (const p of enabled) {
      const btn = this.trackEl.querySelector<HTMLButtonElement>(`button[data-pilot="${p.slotIndex}"]`);
      if (!btn) continue;
      const isChecked = withChecks ? checkedSlots.includes(p.slotIndex) : p.slotIndex === selected;
      const active = withChecks ? !isAll && isChecked : p.slotIndex === selected;
      const dim = withChecks && !isAll && !isChecked;
      const s = practiceStats(this.store, p);
      const laps = s.laps.length;
      const chLabel = p.channel > 0 ? formatBandChannelShort(p.band, p.channel) : "";
      btn.classList.toggle("is-active", active);
      btn.classList.toggle("is-dim", dim);
      btn.classList.toggle("is-live", s.onTrack);
      btn.setAttribute("aria-selected", String(active));
      btn.style.setProperty("--c", p.color);
      const chk = btn.querySelector<HTMLElement>("[data-sig-pilot-check]");
      if (chk) {
        chk.classList.toggle("is-checked", isChecked);
        chk.setAttribute("aria-checked", String(isChecked));
      }
      const dot = btn.querySelector<HTMLElement>(".dot");
      if (dot) dot.classList.toggle("is-live", s.onTrack);
      const nameEl = btn.querySelector<HTMLElement>(".pilot-chip-name");
      if (nameEl && nameEl.textContent !== p.callsign) nameEl.textContent = p.callsign;
      const chanEl = btn.querySelector<HTMLElement>(".pilot-chip-chan");
      if (chanEl && chanEl.textContent !== chLabel) chanEl.textContent = chLabel;
      const timeEl = btn.querySelector<HTMLElement>(".pilot-chip-time");
      const timeText = `${laps} laps`;
      if (timeEl && timeEl.textContent !== timeText) timeEl.textContent = timeText;
    }
    this.syncScrollCues();
  }
}
