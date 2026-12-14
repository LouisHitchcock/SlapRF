import { closeCustomSelect, openCustomSelect } from "../core/custom_select";

export type UIControlKind =
  | "button"
  | "checkbox"
  | "radio"
  | "select"
  | "option"
  | "input"
  | "slider"
  | "tab"
  | "row"
  | "node"
  | "link";

export interface UISelectOptionInfo {
  value: string;
  label: string;
  selected?: boolean;
  disabled?: boolean;
}

export interface UIElementSnapshot {
  ref: string;
  kind: UIControlKind;
  label: string;
  context?: string;
  checked?: boolean;
  selected?: boolean;
  expanded?: boolean;
  disabled?: boolean;
  value?: string;
  valueText?: string;
  placeholder?: string;
  options?: UISelectOptionInfo[];
  optionCount?: number;
}

export interface UIInspectParams {
  scope?: "all" | "modal" | "main";
  query?: string;
  kind?: string;
  includeOptions?: boolean;
  limit?: number;
}

export interface UIInspectResult {
  ok: true;
  hash: string;
  activeModal?: string;
  openDropdown?: {
    label: string;
    value: string;
    options: UISelectOptionInfo[];
  };
  totalCount: number;
  returnedCount: number;
  elements: UIElementSnapshot[];
}

export type UIInteractOperation =
  | "click"
  | "toggle"
  | "set_checked"
  | "open_dropdown"
  | "close_dropdown"
  | "select_option"
  | "set_value"
  | "scroll_to";

export interface UIInteractParams {
  operation?: UIInteractOperation;
  ref?: string;
  target?: string;
  kind?: string;
  index?: number;
  checked?: boolean;
  option?: string;
  value?: string;
}

export interface UIInteractResult {
  ok: true;
  operation: UIInteractOperation;
  matched?: UIElementSnapshot;
  selectedOption?: UISelectOptionInfo;
  activeModal?: string;
  modalControls?: UIElementSnapshot[];
  openDropdown?: {
    label: string;
    value: string;
    options: UISelectOptionInfo[];
  };
}

interface IndexedControl {
  ref: string;
  el: HTMLElement;
  snapshot: UIElementSnapshot;
  aliases: string[];
  inModal: boolean;
  inPopover: boolean;
}

let refRegistry = new Map<string, HTMLElement>();
let refMetaRegistry = new Map<string, { aliases: string[]; kind: UIControlKind }>();

function collapseWhitespace(raw: string | null | undefined): string {
  return (raw ?? "").replace(/\s+/g, " ").trim();
}

function normalizeSearch(raw: string | null | undefined): string {
  return collapseWhitespace(raw).toLowerCase();
}

function tokenizeSearch(raw: string | null | undefined): string[] {
  return normalizeSearch(raw)
    .split(/[\s()[\]{}·•,:;/|]+/)
    .filter(Boolean);
}

function isElementVisible(el: Element | null): boolean {
  if (!el || !el.isConnected) return false;
  // For upgraded hidden `<select class="input">` inside `.custom-select-wrap`, check the wrapper's visibility.
  const startNode: Element =
    el instanceof HTMLSelectElement
      ? el.closest(".custom-select-wrap") ?? el
      : el instanceof HTMLInputElement && (el.type === "checkbox" || el.type === "radio")
        ? el.closest("label.switch, label") ?? el
        : el;

  let cur: Element | null = startNode;
  while (cur && cur !== document.documentElement) {
    if (cur instanceof HTMLElement) {
      if (cur.hidden || cur.hasAttribute("hidden")) return false;
      if (cur.getAttribute("aria-hidden") === "true") return false;
      if (cur.classList.contains("ai-orb-dock") || cur.classList.contains("is-closing")) {
        return false;
      }
      if (cur.style.display === "none" || cur.style.visibility === "hidden") {
        return false;
      }
      if (typeof window !== "undefined" && typeof window.getComputedStyle === "function") {
        const cs = window.getComputedStyle(cur);
        if (cs.display === "none" || cs.visibility === "hidden") {
          return false;
        }
      }
    }
    cur = cur.parentElement;
  }
  return true;
}

function findActiveModalRoot(): HTMLElement | null {
  if (typeof document === "undefined") return null;
  const candidates = Array.from(
    document.querySelectorAll<HTMLElement>(
      ".confirm-modal-backdrop:not(.is-closing), .slaprf-modal-backdrop:not(.is-closing), .rc-setup-view-wizard-overlay:not(.is-closing), [role='dialog']:not(.is-closing)"
    )
  ).filter((el) => isElementVisible(el));
  if (candidates.length === 0) return null;
  return candidates[candidates.length - 1];
}

function getModalTitle(modalEl: HTMLElement | null): string | undefined {
  if (!modalEl) return undefined;
  const heading = modalEl.querySelector<HTMLElement>(
    "h1, h2, h3, .slaprf-modal-title, .confirm-modal-title, [data-modal-title]"
  );
  const hText = collapseWhitespace(heading?.textContent);
  if (hText) return hText;
  const aria = collapseWhitespace(
    modalEl.getAttribute("aria-label") ||
      modalEl.querySelector("[role='dialog']")?.getAttribute("aria-label")
  );
  return aria || "Open Dialog";
}

function extractRowDescriptor(tr: HTMLTableRowElement): { shortId: string; summary: string; aliases: string[] } {
  const aliases: string[] = [];
  const cells = Array.from(tr.querySelectorAll<HTMLTableCellElement>(":scope > td, :scope > th"));
  const cellTexts: string[] = [];
  for (const td of cells.slice(0, 4)) {
    // Strip action buttons from cell summary text
    const clone = td.cloneNode(true) as HTMLElement;
    clone.querySelectorAll("button, .lap-delete-btn, .practice-review-actions").forEach((n) => n.remove());
    const txt = collapseWhitespace(clone.textContent);
    if (txt && txt !== "—") {
      cellTexts.push(txt);
    }
  }
  let shortId = cellTexts[0] || "";
  const lapMatch = /^l?(\d+)$/i.exec(shortId);
  if (
    lapMatch &&
    (tr.hasAttribute("data-review-lap-row") ||
      tr.hasAttribute("data-lap-row") ||
      tr.hasAttribute("data-live-lap-row"))
  ) {
    const num = lapMatch[1];
    shortId = `Lap ${num}`;
    aliases.push(`Lap ${num}`, `L${num}`, `#${num}`);
  } else if (/^L(\d+)\b/i.test(shortId)) {
    const m = /^L(\d+)\b/i.exec(shortId)!;
    aliases.push(`Lap ${m[1]}`, `L${m[1]}`, `#${m[1]}`);
  }
  const summary = cellTexts.slice(0, 3).join(" · ") || collapseWhitespace(tr.getAttribute("title")) || "Row";
  if (shortId) aliases.push(shortId);
  if (summary) aliases.push(summary);
  return { shortId: shortId || summary, summary, aliases };
}

function resolveContextLabel(el: HTMLElement): string | undefined {
  if (el.closest(".custom-select-popover")) {
    return "Open Dropdown";
  }
  const modal = el.closest<HTMLElement>(
    ".confirm-modal-backdrop:not(.is-closing), .slaprf-modal-backdrop:not(.is-closing), [role='dialog']:not(.is-closing)"
  );
  if (modal) {
    const title = getModalTitle(modal);
    return title ? `Modal: ${title}` : "Modal";
  }
  const tr = el.closest("tr");
  if (tr && tr !== el) {
    const desc = extractRowDescriptor(tr);
    if (desc.shortId) {
      const card = tr.closest<HTMLElement>("section.card, .card, [data-section]");
      const cardHeading = collapseWhitespace(
        card?.querySelector<HTMLElement>("h1, h2, h3, .card-title")?.textContent
      );
      return cardHeading ? `${cardHeading} · ${desc.shortId}` : desc.shortId;
    }
  }
  const section = el.closest<HTMLElement>(
    "[data-round-node], [data-heat-card], section.card, .card, [data-section], header.topbar, nav"
  );
  if (!section) return undefined;
  if (section.matches("header.topbar")) return "TopBar";
  const heading = section.querySelector<HTMLElement>(
    ":scope > header h1, :scope > header h2, :scope > header h3, :scope > .card-head h2, :scope > .card-head h3, h2, h3, .dte-round-title"
  );
  const hText = collapseWhitespace(heading?.textContent);
  if (hText) return hText;
  const aria = collapseWhitespace(section.getAttribute("aria-label"));
  if (aria) return aria;
  const ds = collapseWhitespace(section.getAttribute("data-section"));
  return ds || undefined;
}

function extractCleanText(el: HTMLElement): string {
  const clone = el.cloneNode(true) as HTMLElement;
  // Remove hidden native selects, SVGs, and nested independent checkbox badges when reading outer button labels
  clone.querySelectorAll("svg, style, script, select").forEach((n) => n.remove());
  if (el.matches("[data-race-sig-pilot], [data-practice-sig-pilot]")) {
    clone.querySelectorAll("[data-sig-pilot-check]").forEach((n) => n.remove());
  }
  return collapseWhitespace(clone.textContent);
}

function extractInputOrSelectLabel(el: HTMLElement): { label: string; aliases: string[] } {
  const aliases: string[] = [];
  const push = (v: string | null | undefined): void => {
    const c = collapseWhitespace(v);
    if (c && !aliases.includes(c)) aliases.push(c);
  };

  push(el.getAttribute("aria-label"));
  const labelledBy = el.getAttribute("aria-labelledby");
  if (labelledBy && typeof document !== "undefined") {
    for (const id of labelledBy.split(/\s+/)) {
      push(document.getElementById(id)?.textContent);
    }
  }
  if (el.id && typeof document !== "undefined") {
    const forLbl = document.querySelector<HTMLLabelElement>(`label[for="${CSS.escape(el.id)}"]`);
    push(forLbl?.textContent);
  }
  const parentLabel = el.closest("label");
  if (parentLabel) {
    const clone = parentLabel.cloneNode(true) as HTMLElement;
    clone.querySelectorAll("select, input, textarea, .custom-select-wrap, svg").forEach((n) => n.remove());
    push(clone.textContent);
  }
  const optRow = el.closest<HTMLElement>(".option-row, .form-row, .field, .setting-row, .kv-row");
  if (optRow) {
    const titleEl = optRow.querySelector<HTMLElement>(
      ".option-title, .field-label, .form-label, label:not(.switch)"
    );
    if (titleEl && !titleEl.contains(el)) {
      const clone = titleEl.cloneNode(true) as HTMLElement;
      clone.querySelectorAll("select, input, textarea, .custom-select-wrap, svg").forEach((n) => n.remove());
      push(clone.textContent);
    }
  }
  push(el.getAttribute("title"));
  if (el instanceof HTMLInputElement || el instanceof HTMLTextAreaElement) {
    push(el.placeholder);
  }
  push(el.getAttribute("name"));
  push(el.id);

  return {
    label: aliases[0] || (el instanceof HTMLSelectElement ? "Dropdown" : "Control"),
    aliases,
  };
}

function collectSemanticDataAliases(el: HTMLElement): string[] {
  const extra: string[] = [];
  const push = (s: string): void => {
    const c = collapseWhitespace(s);
    if (c && !extra.includes(c)) extra.push(c);
  };

  if (el.hasAttribute("data-lap-ed-add-break")) {
    push("Add Break");
    push("Insert Break");
    push("Break");
  }
  if (el.hasAttribute("data-lap-ed-auto-label")) {
    push("Auto-Label");
    push("Auto Label");
    push("Auto-label pack crosses");
  }
  if (el.hasAttribute("data-lap-ed-close")) {
    push("Close");
    push("Close RSSI Editor");
  }
  if (el.hasAttribute("data-lap-ed-unlock")) {
    push("Unlock");
  }
  if (el.hasAttribute("data-lap-ed-add-mode") || el.getAttribute("data-act") === "add-crossing") {
    push("Add Crossing");
    push("Add Pass");
  }
  if (el.hasAttribute("data-lap-ed-save")) {
    push("Save");
  }
  if (el.hasAttribute("data-lap-ed-discard")) {
    push("Discard");
  }
  if (el.hasAttribute("data-review-open-editor")) {
    push("Open RSSI");
    push("RSSI Editor");
  }
  const act = el.getAttribute("data-action") || el.getAttribute("data-race-act") || "";
  if (act === "clear-pilot-laps" || act === "reset-laps") {
    push("Clear Laps");
    push("Clear All Laps");
    push("Reset Laps");
  }
  if (act === "select-topology-slot") {
    const slotIdx = el.getAttribute("data-slot-index");
    if (slotIdx === "0") {
      push("Hub");
      push("H1");
      push("Select Hub");
    } else if (slotIdx) {
      push(`T${slotIdx}`);
      push(`Timer ${slotIdx}`);
    }
  }
  if (act === "toggle-identify") {
    push("Identify");
    push("Identify Timer");
  }
  const sigPilot = el.getAttribute("data-race-sig-pilot") || el.getAttribute("data-practice-sig-pilot");
  if (sigPilot === "all") {
    push("All");
    push("Select All");
    push("All Pilots");
  }
  const axisAct = el.getAttribute("data-axis-act");
  if (axisAct === "auto-x") push("Auto X");
  if (axisAct === "auto-y") push("Auto Y");

  const pickSetupView = el.getAttribute("data-pick-setup-view");
  if (pickSetupView === "graph") {
    push("Visual Nodes");
    push("Graph");
    push("DAG");
  } else if (pickSetupView === "table") {
    push("Table Format");
    push("Table");
  }
  if (el.hasAttribute("data-setup-view-confirm")) {
    push("Continue with Visual Nodes");
    push("Continue");
  }

  // Also add humanized words from `data-action` / `data-race-act` if non-empty
  if (act) {
    push(act.replace(/[-_:]+/g, " "));
  }
  return extra;
}

function readSelectOptions(selectEl: HTMLSelectElement): UISelectOptionInfo[] {
  return Array.from(selectEl.options).map((opt) => ({
    value: opt.value,
    label: collapseWhitespace(opt.textContent || opt.label) || opt.value,
    ...(opt.selected || opt.value === selectEl.value ? { selected: true } : {}),
    ...(opt.disabled ? { disabled: true } : {}),
  }));
}

function detectOpenDropdownInfo(): UIInspectResult["openDropdown"] | undefined {
  if (typeof document === "undefined") return undefined;
  const openSel = document.querySelector<HTMLSelectElement>("select.is-custom-open");
  if (openSel) {
    const { label } = extractInputOrSelectLabel(openSel);
    return {
      label,
      value: openSel.value,
      options: readSelectOptions(openSel),
    };
  }
  const popover = document.querySelector<HTMLElement>(".custom-select-popover");
  if (!popover || !isElementVisible(popover)) return undefined;
  const opts: UISelectOptionInfo[] = Array.from(
    popover.querySelectorAll<HTMLButtonElement>("[role='option'], .custom-select-option")
  ).map((btn) => ({
    value: btn.dataset.optValue ?? "",
    label: collapseWhitespace(btn.textContent),
    ...(btn.classList.contains("is-selected") || btn.getAttribute("aria-selected") === "true"
      ? { selected: true }
      : {}),
    ...(btn.disabled ? { disabled: true } : {}),
  }));
  return {
    label: "Open Dropdown",
    value: opts.find((o) => o.selected)?.value ?? "",
    options: opts,
  };
}

function scanInteractiveControls(includeOptions = true): IndexedControl[] {
  if (typeof document === "undefined" || !document.body) return [];

  const activeModal = findActiveModalRoot();
  const seen = new Set<HTMLElement>();
  const controls: IndexedControl[] = [];
  let seq = 0;
  const nextRef = (): string => {
    seq += 1;
    return `e${seq}`;
  };

  const addControl = (
    el: HTMLElement,
    kind: UIControlKind,
    snapshotFields: Omit<UIElementSnapshot, "ref" | "kind">,
    aliases: string[]
  ): void => {
    if (seen.has(el)) return;
    if (!isElementVisible(el)) return;
    seen.add(el);

    const ref = nextRef();
    const inPopover = Boolean(el.closest(".custom-select-popover"));
    const inModal = Boolean(
      activeModal && (activeModal === el || activeModal.contains(el))
    );
    const allAliases = Array.from(
      new Set(
        [snapshotFields.label, ...aliases, ...collectSemanticDataAliases(el)]
          .map((a) => collapseWhitespace(a))
          .filter(Boolean)
      )
    );
    const snapshot: UIElementSnapshot = {
      ref,
      kind,
      ...snapshotFields,
    };
    controls.push({
      ref,
      el,
      snapshot,
      aliases: allAliases,
      inModal,
      inPopover,
    });
  };

  // 1. Currently open custom dropdown options (highest priority if a menu is open!)
  const openPopover = document.querySelector<HTMLElement>(".custom-select-popover");
  if (openPopover && isElementVisible(openPopover)) {
    for (const optBtn of Array.from(
      openPopover.querySelectorAll<HTMLButtonElement>("[role='option'], .custom-select-option")
    )) {
      const text = collapseWhitespace(optBtn.textContent);
      const val = optBtn.dataset.optValue ?? text;
      const selected =
        optBtn.classList.contains("is-selected") || optBtn.getAttribute("aria-selected") === "true";
      addControl(
        optBtn,
        "option",
        {
          label: text || val,
          context: "Open Dropdown",
          value: val,
          ...(selected ? { selected: true } : {}),
          ...(optBtn.disabled ? { disabled: true } : {}),
        },
        [text, val]
      );
    }
  }

  //Selector scan order: active modal first (if open), then document body
  const roots: HTMLElement[] = [];
  if (activeModal) roots.push(activeModal);
  roots.push(document.body);

  for (const root of roots) {
    // 2. Dropdown `<select>` controls (including those wrapped by `.custom-select-wrap`)
    for (const sel of Array.from(root.querySelectorAll<HTMLSelectElement>("select"))) {
      if (seen.has(sel)) continue;
      const { label, aliases } = extractInputOrSelectLabel(sel);
      const opts = readSelectOptions(sel);
      const selectedOpt = opts.find((o) => o.selected) ?? opts[0];
      const valueText = selectedOpt?.label ?? sel.value;
      const expanded = sel.classList.contains("is-custom-open");
      addControl(
        sel,
        "select",
        {
          label,
          context: resolveContextLabel(sel),
          value: sel.value,
          valueText,
          ...(expanded ? { expanded: true } : {}),
          ...(sel.disabled ? { disabled: true } : {}),
          optionCount: opts.length,
          ...(includeOptions ? { options: opts.slice(0, 60) } : {}),
        },
        [...aliases, valueText]
      );
    }

    // 3. Checkboxes, switches & radios (native `<input>` and custom `[role="checkbox"]` / `[role="switch"]`)
    for (const cb of Array.from(
      root.querySelectorAll<HTMLElement>(
        "input[type='checkbox'], input[type='radio'], [role='checkbox'], [role='switch']"
      )
    )) {
      if (seen.has(cb)) continue;
      const isNative = cb instanceof HTMLInputElement;
      const kind: UIControlKind = isNative && cb.type === "radio" ? "radio" : "checkbox";
      const checked = isNative ? cb.checked : cb.getAttribute("aria-checked") === "true";
      const disabled = isNative
        ? cb.disabled
        : cb.hasAttribute("disabled") || cb.getAttribute("aria-disabled") === "true";

      let label = "";
      let aliases: string[] = [];
      if (isNative) {
        const extracted = extractInputOrSelectLabel(cb);
        label = extracted.label;
        aliases = extracted.aliases;
      } else {
        const aria = collapseWhitespace(cb.getAttribute("aria-label"));
        const title = collapseWhitespace(cb.getAttribute("title"));
        const txt = extractCleanText(cb);
        label = aria || title || txt || "Checkbox";
        aliases = [aria, title, txt].filter(Boolean);
        const tr = cb.closest("tr");
        if (tr) {
          const rowDesc = extractRowDescriptor(tr);
          aliases.push(...rowDesc.aliases);
        }
      }
      addControl(
        cb,
        kind,
        {
          label,
          context: resolveContextLabel(cb),
          checked,
          ...(disabled ? { disabled: true } : {}),
        },
        aliases
      );
    }

    // 4. Text/number/search/range inputs & textareas
    for (const inp of Array.from(
      root.querySelectorAll<HTMLInputElement | HTMLTextAreaElement>(
        "input:not([type='hidden']):not([type='checkbox']):not([type='radio']):not([type='button']):not([type='submit']):not([type='reset']), textarea"
      )
    )) {
      if (seen.has(inp)) continue;
      const { label, aliases } = extractInputOrSelectLabel(inp);
      const isRange = inp instanceof HTMLInputElement && inp.type === "range";
      addControl(
        inp,
        isRange ? "slider" : "input",
        {
          label,
          context: resolveContextLabel(inp),
          value: inp.value,
          ...(inp.placeholder ? { placeholder: inp.placeholder } : {}),
          ...(inp.disabled ? { disabled: true } : {}),
        },
        aliases
      );
    }

    // 5. Clickable buttons, tabs, topology cards, links, and interactive table rows
    const clickableSelector = [
      "button:not(.custom-select-trigger):not(.custom-select-option)",
      "a[href]",
      "[role='tab']",
      "[role='button']",
      "[role='menuitem']",
      "summary",
      "[data-action]",
      "[data-race-act]",
      "tr[data-review-lap-row]",
      "tr[data-lap-ed-row]",
    ].join(", ");

    for (const el of Array.from(root.querySelectorAll<HTMLElement>(clickableSelector))) {
      if (seen.has(el)) continue;
      if (el.closest(".custom-select-popover")) continue;
      // Skip outer `tr[data-practice-toggle-lap]` when its inner `[role="checkbox"][data-practice-toggle-lap]` is already indexed
      if (
        el instanceof HTMLTableRowElement &&
        el.hasAttribute("data-practice-toggle-lap") &&
        el.querySelector("[data-practice-toggle-lap]")
      ) {
        continue;
      }

      const role = (el.getAttribute("role") || "").toLowerCase();
      let kind: UIControlKind = "button";
      if (el instanceof HTMLTableRowElement) {
        kind = "row";
      } else if (role === "tab") {
        kind = "tab";
      } else if (el instanceof HTMLAnchorElement) {
        kind = "link";
      } else if (el.getAttribute("data-action") === "select-topology-slot") {
        kind = "node";
      }

      const aliases: string[] = [];
      let label = "";

      if (el instanceof HTMLTableRowElement) {
        const desc = extractRowDescriptor(el);
        label = desc.summary;
        aliases.push(...desc.aliases);
      } else {
        const aria = collapseWhitespace(el.getAttribute("aria-label"));
        const title = collapseWhitespace(el.getAttribute("title"));
        const txt = extractCleanText(el);
        label = txt || aria || title || collapseWhitespace(el.getAttribute("data-action")) || "Button";
        if (txt) aliases.push(txt);
        if (aria) aliases.push(aria);
        if (title) aliases.push(title);

        // Qualify generic row action buttons (like "RSSI" or "Scratch lap" inside a lap table row)
        const tr = el.closest("tr");
        if (tr) {
          const desc = extractRowDescriptor(tr);
          if (desc.shortId) {
            const normLbl = label.toLowerCase();
            const normShort = desc.shortId.toLowerCase();
            if (!normLbl.includes(normShort)) {
              const qualified = `${label} (${desc.shortId})`;
              aliases.push(qualified);
              for (const ra of desc.aliases) {
                aliases.push(`${label} (${ra})`);
                aliases.push(`${label} ${ra}`);
                aliases.push(`${ra} ${label}`);
              }
              label = qualified;
            }
          }
        }
      }

      const disabled =
        (el instanceof HTMLButtonElement && el.disabled) ||
        el.hasAttribute("disabled") ||
        el.getAttribute("aria-disabled") === "true";
      const selected =
        el.getAttribute("aria-selected") === "true" ||
        el.getAttribute("aria-pressed") === "true" ||
        el.getAttribute("aria-current") === "page" ||
        el.classList.contains("is-active") ||
        el.classList.contains("is-selected");
      const expandedAttr = el.getAttribute("aria-expanded");
      const expanded =
        expandedAttr === "true" ? true : expandedAttr === "false" ? false : undefined;

      addControl(
        el,
        kind,
        {
          label,
          context: resolveContextLabel(el),
          ...(selected ? { selected: true } : {}),
          ...(expanded !== undefined ? { expanded } : {}),
          ...(disabled ? { disabled: true } : {}),
        },
        aliases
      );
    }
  }

  // Persist live ref map for subsequent `interactWithLiveUI({ ref: "e..." })` calls
  const nextRefs = new Map<string, HTMLElement>();
  const nextMeta = new Map<string, { aliases: string[]; kind: UIControlKind }>();
  for (const c of controls) {
    nextRefs.set(c.ref, c.el);
    nextMeta.set(c.ref, { aliases: c.aliases, kind: c.snapshot.kind });
  }
  refRegistry = nextRefs;
  refMetaRegistry = nextMeta;

  return controls;
}

export function inspectLiveUI(params: UIInspectParams = {}): UIInspectResult {
  const includeOptions = params.includeOptions !== false;
  const scope = params.scope ?? "all";
  const queryNorm = normalizeSearch(params.query);
  const kindNorm = normalizeSearch(params.kind);
  const limit = Math.max(1, Math.min(300, Number(params.limit) || 140));

  const activeModalEl = findActiveModalRoot();
  const activeModal = getModalTitle(activeModalEl);
  const allControls = scanInteractiveControls(includeOptions);

  const filtered = allControls.filter((c) => {
    if (scope === "modal" && !c.inModal && !c.inPopover) return false;
    if (scope === "main" && c.inModal) return false;
    if (kindNorm && c.snapshot.kind !== kindNorm) return false;
    if (queryNorm) {
      const hay = [
        c.snapshot.label,
        c.snapshot.context ?? "",
        c.snapshot.valueText ?? "",
        ...c.aliases,
      ]
        .join(" ")
        .toLowerCase();
      const tokens = tokenizeSearch(queryNorm);
      if (!tokens.every((t) => hay.includes(t))) return false;
    }
    return true;
  });

  const sliced = filtered.slice(0, limit).map((c) => c.snapshot);
  return {
    ok: true,
    hash: typeof window !== "undefined" ? window.location.hash : "",
    ...(activeModal ? { activeModal } : {}),
    ...(detectOpenDropdownInfo() ? { openDropdown: detectOpenDropdownInfo() } : {}),
    totalCount: filtered.length,
    returnedCount: sliced.length,
    elements: sliced,
  };
}

function scoreCandidate(c: IndexedControl, targetNorm: string, kindFilter: string, op: UIInteractOperation): number {
  if (kindFilter && c.snapshot.kind !== kindFilter) {
    return -1;
  }
  if ((op === "open_dropdown" || op === "select_option") && c.snapshot.kind !== "select" && c.snapshot.kind !== "option") {
    return -1;
  }
  if (op === "set_value" && c.snapshot.kind !== "input" && c.snapshot.kind !== "slider" && c.snapshot.kind !== "select") {
    return -1;
  }
  if (op === "set_checked" && c.snapshot.kind !== "checkbox" && c.snapshot.kind !== "radio") {
    return -1;
  }

  let best = -1;
  const tokens = tokenizeSearch(targetNorm);

  for (const alias of c.aliases) {
    const aNorm = normalizeSearch(alias);
    if (!aNorm) continue;
    const aTokens = tokenizeSearch(aNorm);
    if (aNorm === targetNorm) {
      best = Math.max(best, 1000 - Math.min(80, aNorm.length));
    } else if (aNorm.startsWith(targetNorm) || aNorm.endsWith(targetNorm)) {
      best = Math.max(best, 820 - Math.min(120, Math.abs(aNorm.length - targetNorm.length)));
    } else if (aNorm.includes(targetNorm)) {
      best = Math.max(best, 720 - Math.min(140, Math.abs(aNorm.length - targetNorm.length)));
    } else if (
      tokens.length > 1 &&
      tokens.every((t) => aTokens.some((at) => at === t || at.includes(t)))
    ) {
      best = Math.max(best, 640 - Math.min(120, aNorm.length));
    }
  }

  // Also check combined context + label for queries like "Lap 3 RSSI" or "Topology H1"
  const combinedTokens = tokenizeSearch(
    `${c.snapshot.context ?? ""} ${c.snapshot.label} ${c.aliases.join(" ")}`
  );
  if (
    best < 0 &&
    tokens.length > 0 &&
    tokens.every((t) => combinedTokens.some((ct) => ct === t || ct.includes(t)))
  ) {
    best = 520;
  }

  if (best < 0) return -1;

  // Prefer open dropdown popovers & active modal controls over background controls
  if (c.inPopover) best += 150;
  else if (c.inModal) best += 90;
  // Slightly prefer enabled controls over disabled ones when labels tie
  if (!c.snapshot.disabled) best += 15;
  return best;
}

function resolveTargetControl(
  controls: IndexedControl[],
  params: UIInteractParams,
  op: UIInteractOperation
): IndexedControl {
  const ref = collapseWhitespace(params.ref);
  if (ref) {
    const directInScan = controls.find((c) => c.ref === ref);
    if (directInScan) return directInScan;
    const cachedEl = refRegistry.get(ref);
    if (cachedEl && cachedEl.isConnected && isElementVisible(cachedEl)) {
      const matchByEl = controls.find((c) => c.el === cachedEl);
      if (matchByEl) return matchByEl;
    }
    const cachedMeta = refMetaRegistry.get(ref);
    if (cachedMeta && cachedMeta.aliases.length > 0) {
      const fallbackByAlias = controls.find(
        (c) =>
          c.snapshot.kind === cachedMeta.kind &&
          c.aliases.some((a) => cachedMeta.aliases.includes(a))
      );
      if (fallbackByAlias) return fallbackByAlias;
    }
    throw new Error(`UI element ref "${ref}" is no longer visible on screen. Call ui_control(action="inspect") to refresh element refs.`);
  }

  const targetNorm = normalizeSearch(params.target);
  const kindFilter = normalizeSearch(params.kind);

  if (!targetNorm) {
    if ((op === "select_option" || op === "close_dropdown") && typeof document !== "undefined") {
      const openSel = controls.find(
        (c) => c.snapshot.kind === "select" && c.el.classList.contains("is-custom-open")
      );
      if (openSel) return openSel;
    }
    if (kindFilter) {
      const byKind = controls.filter((c) => c.snapshot.kind === kindFilter);
      const idx = Math.max(0, (params.index ?? 1) - 1);
      if (byKind[idx]) return byKind[idx];
    }
    throw new Error(`Provide either "ref" (from ui_control inspect) or "target" (button/control label) for ${op}.`);
  }

  const scored = controls
    .map((c) => ({ c, score: scoreCandidate(c, targetNorm, kindFilter, op) }))
    .filter((x) => x.score >= 0)
    .sort((a, b) => b.score - a.score);

  if (scored.length === 0) {
    // Fallback for scroll_to: allow matching any visible heading or row text on the page
    if (op === "scroll_to" && typeof document !== "undefined") {
      const fallbackEl = Array.from(
        document.querySelectorAll<HTMLElement>("tr, h1, h2, h3, h4, section.card, .card, [data-section]")
      ).find((el) => isElementVisible(el) && normalizeSearch(el.textContent).includes(targetNorm));
      if (fallbackEl) {
        return {
          ref: "e0",
          el: fallbackEl,
          snapshot: {
            ref: "e0",
            kind: fallbackEl instanceof HTMLTableRowElement ? "row" : "node",
            label: collapseWhitespace(fallbackEl.textContent).slice(0, 96),
          },
          aliases: [],
          inModal: false,
          inPopover: false,
        };
      }
    }
    throw new Error(
      `Could not find a visible UI control matching "${params.target}". Call ui_control(action="inspect") to list visible controls on the current screen.`
    );
  }

  const idx = params.index && params.index > 1 ? Math.min(scored.length - 1, params.index - 1) : 0;
  return scored[idx].c;
}

function scrollElementSmoothlyIntoView(el: HTMLElement): void {
  const scrollTarget: HTMLElement =
    el instanceof HTMLSelectElement
      ? (el.closest<HTMLElement>(".custom-select-wrap") ?? el)
      : el instanceof HTMLInputElement && (el.type === "checkbox" || el.type === "radio")
        ? (el.closest<HTMLElement>("label.switch, label") ?? el)
        : el;

  if (typeof scrollTarget.scrollIntoView === "function") {
    try {
      scrollTarget.scrollIntoView({ behavior: "smooth", block: "center", inline: "nearest" });
    } catch {
      scrollTarget.scrollIntoView();
    }
  }
}

function flashInteractionHighlight(el: HTMLElement): void {
  if (typeof window === "undefined") return;
  const visualTarget: HTMLElement =
    el instanceof HTMLSelectElement
      ? (el.closest<HTMLElement>(".custom-select-wrap") ?? el)
      : el instanceof HTMLInputElement && (el.type === "checkbox" || el.type === "radio")
        ? (el.closest<HTMLElement>("label.switch, label") ?? el)
        : el;
  const prevOutline = visualTarget.style.outline;
  const prevOffset = visualTarget.style.outlineOffset;
  visualTarget.style.outline = "2px solid var(--accent, #38bdf8)";
  visualTarget.style.outlineOffset = "2px";
  window.setTimeout(() => {
    if (!visualTarget.isConnected) return;
    visualTarget.style.outline = prevOutline;
    visualTarget.style.outlineOffset = prevOffset;
  }, 520);
}

function dispatchRealisticClick(el: HTMLElement): void {
  if (el instanceof HTMLInputElement && (el.type === "checkbox" || el.type === "radio")) {
    el.click();
    return;
  }
  const rect = typeof el.getBoundingClientRect === "function" ? el.getBoundingClientRect() : null;
  const clientX = rect ? rect.left + rect.width / 2 : 0;
  const clientY = rect ? rect.top + rect.height / 2 : 0;

  if (typeof PointerEvent === "function") {
    el.dispatchEvent(
      new PointerEvent("pointerdown", {
        bubbles: true,
        cancelable: true,
        composed: true,
        pointerId: 1,
        pointerType: "mouse",
        isPrimary: true,
        button: 0,
        buttons: 1,
        clientX,
        clientY,
      })
    );
  }
  if (typeof MouseEvent === "function") {
    el.dispatchEvent(
      new MouseEvent("mousedown", {
        bubbles: true,
        cancelable: true,
        composed: true,
        button: 0,
        buttons: 1,
        clientX,
        clientY,
      })
    );
  }
  if (typeof PointerEvent === "function") {
    el.dispatchEvent(
      new PointerEvent("pointerup", {
        bubbles: true,
        cancelable: true,
        composed: true,
        pointerId: 1,
        pointerType: "mouse",
        isPrimary: true,
        button: 0,
        buttons: 0,
        clientX,
        clientY,
      })
    );
  }
  if (typeof MouseEvent === "function") {
    el.dispatchEvent(
      new MouseEvent("mouseup", {
        bubbles: true,
        cancelable: true,
        composed: true,
        button: 0,
        buttons: 0,
        clientX,
        clientY,
      })
    );
  }
  el.click();
}

function selectOptionOnElement(selectEl: HTMLSelectElement, desiredRaw: string): UISelectOptionInfo {
  const desired = collapseWhitespace(desiredRaw);
  const desiredNorm = desired.toLowerCase();
  const options = Array.from(selectEl.options);
  if (options.length === 0) {
    throw new Error("Dropdown has no options available.");
  }

  let matched =
    options.find((o) => o.value === desired) ??
    options.find((o) => collapseWhitespace(o.textContent || o.label).toLowerCase() === desiredNorm) ??
    options.find((o) => o.value.toLowerCase() === desiredNorm) ??
    options.find((o) => collapseWhitespace(o.textContent || o.label).toLowerCase().includes(desiredNorm));

  if (!matched) {
    const available = options
      .slice(0, 16)
      .map((o) => `"${collapseWhitespace(o.textContent || o.label)}" (${o.value})`)
      .join(", ");
    throw new Error(`Option "${desired}" not found in dropdown. Available options: ${available}`);
  }
  if (matched.disabled) {
    throw new Error(`Option "${collapseWhitespace(matched.textContent || matched.label)}" is disabled.`);
  }

  const nextIdx = options.indexOf(matched);
  const changed = selectEl.selectedIndex !== nextIdx || selectEl.value !== matched.value;
  selectEl.selectedIndex = nextIdx;
  selectEl.value = matched.value;
  closeCustomSelect();
  if (changed) {
    selectEl.dispatchEvent(new Event("input", { bubbles: true }));
    selectEl.dispatchEvent(new Event("change", { bubbles: true }));
  }

  return {
    value: matched.value,
    label: collapseWhitespace(matched.textContent || matched.label) || matched.value,
    selected: true,
  };
}

async function flushUIDOMFrame(): Promise<void> {
  await Promise.resolve();
  if (typeof window !== "undefined") {
    await new Promise<void>((resolve) => window.setTimeout(resolve, 20));
  }
}

export async function interactWithLiveUI(params: UIInteractParams): Promise<UIInteractResult> {
  const op: UIInteractOperation = (params.operation || "click") as UIInteractOperation;

  if (op === "close_dropdown") {
    closeCustomSelect();
    await flushUIDOMFrame();
    return { ok: true, operation: op };
  }

  const controls = scanInteractiveControls(true);
  const target = resolveTargetControl(controls, params, op);
  const el = target.el;

  scrollElementSmoothlyIntoView(el);
  flashInteractionHighlight(el);

  let selectedOption: UISelectOptionInfo | undefined;

  switch (op) {
    case "scroll_to": {
      break;
    }
    case "open_dropdown": {
      if (!(el instanceof HTMLSelectElement)) {
        throw new Error(`Target "${target.snapshot.label}" is a ${target.snapshot.kind}, not a dropdown.`);
      }
      if (el.disabled) {
        throw new Error(`Dropdown "${target.snapshot.label}" is currently disabled.`);
      }
      if (!el.classList.contains("is-custom-open")) {
        openCustomSelect(el);
      }
      break;
    }
    case "select_option": {
      const choice = collapseWhitespace(params.option ?? params.value);
      if (!choice) {
        throw new Error(`Provide "option" (option text) or "value" when calling select_option.`);
      }
      if (el instanceof HTMLSelectElement) {
        if (el.disabled) {
          throw new Error(`Dropdown "${target.snapshot.label}" is currently disabled.`);
        }
        selectedOption = selectOptionOnElement(el, choice);
      } else if (target.snapshot.kind === "option") {
        dispatchRealisticClick(el);
        selectedOption = {
          value: target.snapshot.value ?? target.snapshot.label,
          label: target.snapshot.label,
          selected: true,
        };
      } else {
        throw new Error(`Target "${target.snapshot.label}" is not a dropdown.`);
      }
      break;
    }
    case "set_value": {
      const nextVal = params.value ?? params.option ?? "";
      if (el instanceof HTMLSelectElement) {
        selectedOption = selectOptionOnElement(el, String(nextVal));
      } else if (el instanceof HTMLInputElement || el instanceof HTMLTextAreaElement) {
        if (el.disabled) {
          throw new Error(`Input "${target.snapshot.label}" is currently disabled.`);
        }
        el.focus();
        el.value = String(nextVal);
        el.dispatchEvent(new Event("input", { bubbles: true }));
        el.dispatchEvent(new Event("change", { bubbles: true }));
      } else {
        throw new Error(`Target "${target.snapshot.label}" does not accept a text/numeric value.`);
      }
      break;
    }
    case "set_checked":
    case "toggle":
    case "click": {
      if (target.snapshot.disabled) {
        throw new Error(`Control "${target.snapshot.label}" is currently disabled.`);
      }
      if (el instanceof HTMLSelectElement) {
        if (!el.classList.contains("is-custom-open")) {
          openCustomSelect(el);
        } else {
          closeCustomSelect();
        }
        break;
      }
      const isCheckboxLike =
        (el instanceof HTMLInputElement && (el.type === "checkbox" || el.type === "radio")) ||
        el.getAttribute("role") === "checkbox" ||
        el.getAttribute("role") === "switch";

      if (isCheckboxLike && (op === "set_checked" || typeof params.checked === "boolean")) {
        const currentChecked =
          el instanceof HTMLInputElement ? el.checked : el.getAttribute("aria-checked") === "true";
        const desired = typeof params.checked === "boolean" ? params.checked : !currentChecked;
        if (currentChecked !== desired) {
          dispatchRealisticClick(el);
        }
      } else {
        dispatchRealisticClick(el);
      }
      break;
    }
    default:
      throw new Error(`Unsupported UI interaction operation "${String(op)}"`);
  }

  await flushUIDOMFrame();

  // Re-scan after DOM update so the caller gets fresh state, any newly opened modal, or open dropdown options!
  const refreshedControls = scanInteractiveControls(true);
  const refreshedMatch =
    refreshedControls.find((c) => c.el === el)?.snapshot ?? target.snapshot;
  const activeModalEl = findActiveModalRoot();
  const activeModal = getModalTitle(activeModalEl);
  const modalControls = activeModalEl
    ? refreshedControls.filter((c) => c.inModal).slice(0, 25).map((c) => c.snapshot)
    : undefined;
  const openDropdown = detectOpenDropdownInfo();

  return {
    ok: true,
    operation: op,
    matched: refreshedMatch,
    ...(selectedOption ? { selectedOption } : {}),
    ...(activeModal ? { activeModal, modalControls } : {}),
    ...(openDropdown ? { openDropdown } : {}),
  };
}
