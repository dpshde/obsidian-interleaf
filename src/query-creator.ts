import { setIcon } from "obsidian";
import type {
  BookMeta,
  IntelliSenseItem,
  InterleafEngine,
  MarkStyle,
  ParsedDocument,
} from "interleaf";
import { normalizeActorSetting, todayIso } from "./engine.js";
import {
  QUERY_GROUP_FIELDS,
  QUERY_MARK_STYLES,
  QUERY_TARGETS,
  applyQueryCompletion,
  buildQueryFilterOptions,
  extractDocQueryMeta,
  setQueryGroupBy,
  setQueryTarget,
  toggleQueryClause,
} from "./query-helpers.js";

export interface QueryCreatorState {
  text: string;
  cursor: number;
  completeIndex: number;
  filterOpen: boolean;
  filterSearch: string;
}

export function createInitialQueryCreatorState(): QueryCreatorState {
  return {
    text: "",
    cursor: 0,
    completeIndex: 0,
    filterOpen: false,
    filterSearch: "",
  };
}

export interface MountQueryCreatorOptions {
  readonly container: HTMLElement;
  readonly engine: InterleafEngine;
  readonly source: string;
  readonly doc: ParsedDocument;
  readonly bookMap: ReadonlyMap<string, BookMeta>;
  readonly activeActor: string;
  readonly readOnly: boolean;
  readonly canScopeRaw: boolean;
  readonly state: QueryCreatorState;
  readonly onJumpRef: (canonicalRef: string) => void;
  readonly onClose: () => void;
  readonly onPinRule?: (whereExpr: string, style: MarkStyle, queryText: string) => void;
  readonly onOpenInRaw?: (queryText: string) => void;
}

/**
 * Interactive `.leaf` Query Creator + live caret-anchored Rust Query IntelliSense,
 * mirroring Web's Omnibox token bar, searchable filter builder, gentle `guideQuery`
 * suggestions, live `Rule` pinning, and Query-scoped Raw view handoff.
 */
export function mountQueryCreator(opts: MountQueryCreatorOptions): void {
  const {
    container,
    engine,
    source,
    doc,
    bookMap,
    activeActor,
    readOnly,
    canScopeRaw,
    state,
    onJumpRef,
    onClose,
    onPinRule,
    onOpenInRaw,
  } = opts;

  const actor = normalizeActorSetting(engine, activeActor);
  const docMeta = extractDocQueryMeta(doc);

  const box = container.createDiv({ cls: "il-query-drawer" });

  // 1. Input row (Query input + Filter Builder toggle + Clear/Close)
  const headRow = box.createDiv({ cls: "il-query-head" });
  const qInput = headRow.createEl("input", {
    cls: "il-query-input",
    type: "text",
    attr: {
      placeholder: 'Jump (Rom 8:28) or query (verses where word = "grace", notes where tag = #covenant)',
      value: state.text,
      spellcheck: "false",
    },
  });

  const filterBtn = headRow.createEl("button", {
    cls: `il-icon-btn${state.filterOpen ? " is-active" : ""}`,
    type: "button",
    attr: {
      "aria-label": "Toggle filter builder",
      "aria-pressed": String(state.filterOpen),
      title: "Build query visually (book, tag, style, blame, group)",
    },
  });
  setIcon(filterBtn, "filter");

  const clearBtn = headRow.createEl("button", {
    cls: "il-icon-btn",
    type: "button",
    attr: { "aria-label": "Clear query", title: "Clear query" },
  });
  setIcon(clearBtn, "x");

  // 2. Dynamic body containers (re-rendered smoothly without losing input focus!)
  const tokenBarEl = box.createDiv({ cls: "il-q-token-bar" });
  const filterWrapEl = box.createDiv({ cls: "il-q-filter-wrap" });
  const guideEl = box.createDiv({ cls: "il-q-guide" });
  const resultsEl = box.createDiv({ cls: "il-query-results" });

  let currentCompletions: readonly IntelliSenseItem[] = [];

  const fetchCompletions = (manual = false): readonly IntelliSenseItem[] => {
    try {
      const res = engine.completeLeaf({
        mode: "query",
        text: state.text,
        cursor: state.cursor,
        manual,
        todayIso: todayIso(),
        activeActor: actor,
        source,
        provider: {
          tags: docMeta.tags,
          actors: docMeta.actors,
          plans: docMeta.plans,
        },
      });
      return (res.items ?? []).slice(0, 6);
    } catch {
      return [];
    }
  };

  const setQueryAndFocus = (nextText: string, nextCursor?: number): void => {
    state.text = nextText;
    state.cursor = nextCursor ?? nextText.length;
    state.completeIndex = 0;
    qInput.value = nextText;
    renderDynamic(false);
    qInput.focus();
    try {
      qInput.setSelectionRange(state.cursor, state.cursor);
    } catch {
      // Ignore environments without setSelectionRange
    }
  };

  const acceptCompletionAt = (idx: number): boolean => {
    const picked = currentCompletions[idx];
    if (!picked) return false;
    const applied = applyQueryCompletion(state.text, picked);
    setQueryAndFocus(applied.text, applied.cursor);
    return true;
  };

  const renderFilterBuilder = (): void => {
    filterWrapEl.empty();
    filterWrapEl.hidden = !state.filterOpen;
    filterBtn.toggleClass("is-active", state.filterOpen);
    filterBtn.setAttribute("aria-pressed", String(state.filterOpen));
    if (!state.filterOpen) return;

    const searchInput = filterWrapEl.createEl("input", {
      cls: "il-q-filter-search",
      type: "text",
      attr: {
        placeholder: "Filter by book, tag, style, provenance, or group…",
        value: state.filterSearch,
      },
    });
    const chipGrid = filterWrapEl.createDiv({ cls: "il-q-filter-chips" });

    const drawChips = () => {
      chipGrid.empty();
      const options = buildQueryFilterOptions(engine, state.filterSearch, doc, actor);
      if (options.length === 0) {
        chipGrid.createDiv({ cls: "il-query-empty", text: "No matching filter options." });
        return;
      }
      for (const opt of options) {
        const btn = chipGrid.createEl("button", {
          cls: "il-q-filter-chip",
          type: "button",
          attr: { title: opt.detail },
        });
        btn.createSpan({ cls: "il-q-filter-cat", text: opt.category });
        btn.createSpan({ text: opt.label });
        btn.addEventListener("click", () => {
          if (opt.kind === "target") {
            setQueryAndFocus(setQueryTarget(engine, state.text, opt.value));
          } else if (opt.kind === "group") {
            setQueryAndFocus(setQueryGroupBy(engine, state.text, opt.value));
          } else {
            setQueryAndFocus(toggleQueryClause(engine, state.text, opt.value, opt.defaultTarget ?? "artifacts"));
          }
        });
      }
    };

    searchInput.addEventListener("input", () => {
      state.filterSearch = searchInput.value;
      drawChips();
    });
    searchInput.addEventListener("keydown", (ev) => {
      if (ev.key === "Escape") {
        state.filterOpen = false;
        renderFilterBuilder();
        qInput.focus();
      }
    });
    drawChips();
  };

  const renderDynamic = (manualComplete = false): void => {
    const raw = state.text;
    const trimmed = raw.trim();
    const closeLabel = trimmed.length > 0 ? "Clear query" : "Close query creator";
    clearBtn.setAttribute("aria-label", closeLabel);
    clearBtn.setAttribute("title", closeLabel);

    // Evaluate query & ref jump
    const parsedRef = trimmed ? engine.parseRef(trimmed) : null;
    const lifted = trimmed ? (engine.liftQuery(trimmed) ?? trimmed) : "";
    const parts = lifted ? engine.parseQueryParts(lifted) : null;
    const queryRes = lifted
      ? engine.query(source, lifted, { activeTranslation: "BSB", includeComputedRules: true })
      : null;

    // Fetch caret-anchored Rust IntelliSense
    currentCompletions = fetchCompletions(manualComplete);
    if (state.completeIndex >= currentCompletions.length) state.completeIndex = 0;

    const hasTokens = Boolean(parts?.isStructured);
    const isCompletedQuery =
      hasTokens && Boolean(queryRes?.ok && queryRes.items.length > 0) && !/\s$/.test(raw);
    const showCompletions =
      currentCompletions.length > 0 && (manualComplete || !isCompletedQuery);

    // A) Token Bar + Inline IntelliSense pills + Rule Pin + Raw Scope handoff
    tokenBarEl.empty();
    const canPinRule =
      !readOnly &&
      Boolean(onPinRule) &&
      Boolean(parts?.isStructured && parts.target === "verses" && parts.whereExpr.trim().length > 0) &&
      Boolean(queryRes?.ok && queryRes.items.length > 0);
    const canOpenRaw =
      canScopeRaw &&
      Boolean(onOpenInRaw) &&
      Boolean(parts?.isStructured) &&
      Boolean(queryRes?.ok && queryRes.items.length > 0);

    if (hasTokens || showCompletions) {
      tokenBarEl.hidden = false;
      if (parts && hasTokens) {
        const targetSelect = tokenBarEl.createEl("select", {
          cls: "il-q-tok-select",
          attr: { "aria-label": "Query target", title: "Choose what to query" },
        });
        for (const t of QUERY_TARGETS) {
          const optEl = targetSelect.createEl("option", { text: t, attr: { value: t } });
          if (t === parts.target) optEl.selected = true;
        }
        targetSelect.addEventListener("change", () => {
          setQueryAndFocus(setQueryTarget(engine, raw, targetSelect.value));
        });

        for (const clause of parts.clauses) {
          const chip = tokenBarEl.createEl("button", {
            cls: "il-q-tok-chip",
            type: "button",
            attr: { title: `Remove '${clause}'` },
          });
          chip.createSpan({ text: clause });
          chip.createSpan({ cls: "il-q-tok-x", text: "×" });
          chip.addEventListener("click", () => {
            setQueryAndFocus(toggleQueryClause(engine, raw, clause, parts.target));
          });
        }

        if (parts.groupBy) {
          const gbWrap = tokenBarEl.createSpan({ cls: "il-q-tok-chip is-group" });
          gbWrap.createSpan({ cls: "il-q-tok-field", text: "group:" });
          const gbSel = gbWrap.createEl("select", {
            cls: "il-q-tok-inline-select",
            attr: { "aria-label": "Group results by" },
          });
          const gOpts: string[] = [...QUERY_GROUP_FIELDS];
          if (!gOpts.includes(parts.groupBy)) gOpts.unshift(parts.groupBy);
          for (const g of gOpts) {
            const o = gbSel.createEl("option", { text: g, attr: { value: g } });
            if (g === parts.groupBy) o.selected = true;
          }
          gbSel.addEventListener("change", () => {
            setQueryAndFocus(setQueryGroupBy(engine, raw, gbSel.value, parts.target));
          });
          const gbX = gbWrap.createEl("button", {
            cls: "il-q-tok-x-btn",
            type: "button",
            text: "×",
            attr: { "aria-label": "Remove grouping", title: "Remove grouping" },
          });
          gbX.addEventListener("click", () => {
            setQueryAndFocus(setQueryGroupBy(engine, raw, null, parts.target));
          });
        }
      }

      if (hasTokens && showCompletions) {
        tokenBarEl.createSpan({ cls: "il-q-tok-sep", text: "›", attr: { "aria-hidden": "true" } });
      }

      if (showCompletions) {
        currentCompletions.forEach((item, idx) => {
          const pill = tokenBarEl.createEl("button", {
            cls: `il-q-sug-pill${idx === state.completeIndex ? " is-active" : ""}`,
            type: "button",
            attr: { title: item.detail || item.insertText },
          });
          pill.createSpan({ text: item.label });
          pill.addEventListener("mousedown", (ev) => {
            ev.preventDefault();
            acceptCompletionAt(idx);
          });
        });
      }

      if (canPinRule && parts && onPinRule) {
        const pinWrap = tokenBarEl.createDiv({
          cls: "il-q-pin-rule",
          attr: { title: `Save query as a live highlight rule (${queryRes?.items.length ?? 0} matches)` },
        });
        pinWrap.createSpan({ cls: "il-q-pin-lbl", text: "Rule" });
        for (const st of QUERY_MARK_STYLES) {
          const sw = pinWrap.createEl("button", {
            cls: `il-dock-swatch is-${st}`,
            type: "button",
            attr: { "aria-label": `Pin as ${st} rule`, title: `Save as live ${st} rule` },
          });
          sw.addEventListener("click", () => onPinRule(parts.whereExpr, st, lifted));
        }
      }

      if (canOpenRaw && onOpenInRaw) {
        const rawBtn = tokenBarEl.createEl("button", {
          cls: "il-q-raw-btn",
          type: "button",
          text: "Open in Raw",
          attr: { title: "Scope the Raw .leaf pane to this query" },
        });
        rawBtn.addEventListener("click", () => onOpenInRaw(lifted));
      }
    } else {
      tokenBarEl.hidden = true;
    }

    // B) Gentle Writing Guide (`engine.guideQuery`) when incomplete / error / 0 matches
    guideEl.empty();
    if (trimmed && !parsedRef && queryRes && (!queryRes.ok || queryRes.items.length === 0)) {
      try {
        const g = engine.guideQuery({
          query: lifted,
          error: queryRes.error ?? "",
          activeActor: actor,
          tags: docMeta.tags,
        });
        if (g.message || g.chips.length > 0 || g.lifted || g.normalized) {
          guideEl.hidden = false;
          if (g.message) guideEl.createDiv({ cls: "il-q-guide-msg", text: g.message });
          const chipRow = guideEl.createDiv({ cls: "il-q-guide-chips" });
          if (g.normalized) {
            const fix = chipRow.createEl("button", {
              cls: "il-q-guide-chip is-fix",
              type: "button",
              text: g.normalized.query,
              attr: { title: g.normalized.summary },
            });
            fix.addEventListener("click", () => setQueryAndFocus(g.normalized!.query));
          }
          if (g.lifted) {
            const lift = chipRow.createEl("button", {
              cls: "il-q-guide-chip",
              type: "button",
              text: g.lifted.label,
              attr: { title: g.lifted.query },
            });
            lift.addEventListener("click", () => setQueryAndFocus(g.lifted!.query));
          }
          for (const ch of g.chips.slice(0, 6)) {
            const b = chipRow.createEl("button", {
              cls: "il-q-guide-chip",
              type: "button",
              text: ch.label,
              attr: { title: ch.query },
            });
            b.addEventListener("click", () => setQueryAndFocus(ch.query));
          }
        } else {
          guideEl.hidden = true;
        }
      } catch {
        guideEl.hidden = true;
      }
    } else {
      guideEl.hidden = true;
    }

    // C) Live Results (Direct Ref Jump + Query Matches with optional group headings)
    resultsEl.empty();
    if (!trimmed) {
      // Starter recipes (1-click examples)
      const starters = resultsEl.createDiv({ cls: "il-q-starters" });
      for (const [label, q] of [
        ["Notes", "notes"],
        ["Highlights", "marks"],
        ["Cross-refs", "xrefs"],
        ["AI proposed", "artifacts where by = ai:* and verified = none"],
        ["Unread chapters", "chapters where has no read"],
        ['Search "shepherd"', 'verses where word = "shepherd"'],
      ] as const) {
        const sBtn = starters.createEl("button", {
          cls: "il-q-starter-chip",
          type: "button",
          text: label,
          attr: { title: q },
        });
        sBtn.addEventListener("click", () => setQueryAndFocus(q));
      }
      return;
    }

    if (parsedRef && bookMap.has(parsedRef.book)) {
      const jumpItem = resultsEl.createEl("button", {
        cls: "il-query-hit is-jump",
        type: "button",
      });
      jumpItem.createSpan({ cls: "il-query-hit-ref", text: engine.humanRefLabel(parsedRef.canonical) });
      jumpItem.createSpan({ cls: "il-query-hit-txt", text: "Open passage in BSB" });
      jumpItem.addEventListener("click", () => {
        onClose();
        onJumpRef(parsedRef.canonical);
      });
    }

    if (!queryRes || !queryRes.ok || queryRes.items.length === 0) return;

    const summary = resultsEl.createDiv({
      cls: "il-q-count",
      text: `${queryRes.total} ${queryRes.total === 1 ? "match" : "matches"}${queryRes.items.length < queryRes.total ? ` (showing ${queryRes.items.length})` : ""}`,
    });
    summary.setAttribute("aria-live", "polite");

    let lastGroup: string | null = null;
    for (const item of queryRes.items.slice(0, 40)) {
      if (queryRes.groupBy && item.groupKey && item.groupKey !== lastGroup) {
        lastGroup = item.groupKey;
        resultsEl.createDiv({ cls: "il-q-group-head", text: item.groupKey });
      }
      const hitBtn = resultsEl.createEl("button", { cls: "il-query-hit", type: "button" });
      if (item.style) {
        hitBtn.createSpan({ cls: `il-swatch is-${item.style}`, attr: { "aria-hidden": "true" } });
      }
      hitBtn.createSpan({ cls: "il-query-hit-ref", text: engine.humanRefLabel(item.ref) });
      hitBtn.createSpan({ cls: "il-query-hit-kind", text: item.kind });
      hitBtn.createSpan({ cls: "il-query-hit-txt", text: item.snippet || item.title });
      hitBtn.addEventListener("click", () => {
        onClose();
        onJumpRef(item.ref);
      });
    }
  };

  // Wire input & keyboard events
  filterBtn.addEventListener("click", () => {
    state.filterOpen = !state.filterOpen;
    renderFilterBuilder();
  });

  clearBtn.addEventListener("click", () => {
    if (state.text.trim().length > 0) {
      setQueryAndFocus("", 0);
    } else {
      onClose();
    }
  });

  qInput.addEventListener("input", () => {
    state.text = qInput.value;
    state.cursor = qInput.selectionStart ?? state.text.length;
    state.completeIndex = 0;
    renderDynamic(false);
  });

  qInput.addEventListener("click", () => {
    state.cursor = qInput.selectionStart ?? state.text.length;
    renderDynamic(false);
  });

  qInput.addEventListener("keyup", (ev) => {
    if (ev.key === "ArrowLeft" || ev.key === "ArrowRight" || ev.key === "Home" || ev.key === "End") {
      state.cursor = qInput.selectionStart ?? state.text.length;
      renderDynamic(false);
    }
  });

  qInput.addEventListener("keydown", (ev) => {
    if (ev.key === "Tab" && currentCompletions.length > 0) {
      ev.preventDefault();
      if (ev.shiftKey) {
        state.completeIndex = (state.completeIndex + 1) % currentCompletions.length;
        renderDynamic(true);
      } else {
        acceptCompletionAt(state.completeIndex);
      }
      return;
    }
    if ((ev.ctrlKey || ev.altKey) && ev.key === " ") {
      ev.preventDefault();
      renderDynamic(true);
      return;
    }
    if (ev.key === "Enter") {
      const trimmed = qInput.value.trim();
      const p = trimmed ? engine.parseRef(trimmed) : null;
      if (p && bookMap.has(p.book)) {
        ev.preventDefault();
        onClose();
        onJumpRef(p.canonical);
        return;
      }
      const lifted = trimmed ? (engine.liftQuery(trimmed) ?? trimmed) : "";
      const res = lifted
        ? engine.query(source, lifted, { activeTranslation: "BSB", includeComputedRules: true })
        : null;
      if (res?.ok && res.items.length > 0) {
        ev.preventDefault();
        onClose();
        onJumpRef(res.items[0].ref);
        return;
      }
      if (currentCompletions.length > 0) {
        ev.preventDefault();
        acceptCompletionAt(state.completeIndex);
      }
      return;
    }
    if (ev.key === "Escape") {
      ev.preventDefault();
      onClose();
    }
  });

  renderFilterBuilder();
  renderDynamic(false);
  window.setTimeout(() => {
    qInput.focus();
    try {
      qInput.setSelectionRange(state.cursor, state.cursor);
    } catch {
      // Ignore environments without setSelectionRange
    }
  }, 0);
}
