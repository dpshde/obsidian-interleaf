import { App, Component, MarkdownRenderer, Notice, setIcon } from "obsidian";
import type {
  Blame,
  BookMeta,
  InterleafEngine,
  MarkArtifact,
  MarkStyle,
  NoteArtifact,
  ParsedDocument,
  XrefArtifact,
} from "interleaf";
import {
  buildChapterAnnotationIndex,
  computePhraseHighlightRuns,
  stepChapter,
  type BsbBlock,
  type BsbChapter,
  type BsbCorpus,
  type BsbSegment,
} from "./bsb-usfm.js";
import { STRONGS_CODE_RE, displayActor, isAiProposed, strongsDefinitionUrl } from "./engine.js";
import {
  createInitialQueryCreatorState,
  mountQueryCreator,
  type QueryCreatorState,
} from "./query-creator.js";

export const MARK_STYLES: readonly MarkStyle[] = [
  "gold",
  "blue",
  "green",
  "pink",
  "purple",
  "orange",
  "underline",
];

export interface ScriptureNavState {
  book: string;
  chapter: number;
  initialized: boolean;
  pickerOpen: boolean;
  pickerTestament: "OT" | "NT";
  pickerBook: string | null;
  queryOpen: boolean;
  query: QueryCreatorState;
  selectedRefs: string[];
  selectedQuote: string | null;
  composerMode: "none" | "note" | "xref";
  focusVerse: number | null;
}

export function createInitialScriptureState(): ScriptureNavState {
  return {
    book: "ROM",
    chapter: 8,
    initialized: false,
    pickerOpen: false,
    pickerTestament: "NT",
    pickerBook: null,
    queryOpen: false,
    query: createInitialQueryCreatorState(),
    selectedRefs: [],
    selectedQuote: null,
    composerMode: "none",
    focusVerse: null,
  };
}

export interface RenderScriptureReaderOptions {
  readonly app: App;
  readonly engine: InterleafEngine;
  readonly corpus: BsbCorpus;
  readonly source: string;
  readonly doc: ParsedDocument;
  readonly container: HTMLElement;
  readonly sourcePath: string;
  readonly component: Component;
  readonly state: ScriptureNavState;
  readonly activeActor: string;
  readonly readOnly: boolean;
  readonly canScopeRaw: boolean;
  readonly isStale?: () => boolean;
  readonly onNavigate: (book: string, chapter: number, focusVerse?: number | null) => void;
  readonly onStateChange: () => void;
  readonly onOpenLedger: () => void;
  readonly onDuplicateCopy?: () => void;
  readonly onPinRule?: (whereExpr: string, style: MarkStyle, queryText: string) => void;
  readonly onOpenQueryInRaw?: (queryText: string) => void;
  readonly onApplyMark?: (ref: string, style: MarkStyle, quote: string | null) => void;
  readonly onAddNote?: (ref: string, text: string) => void;
  readonly onAddXref?: (fromRef: string, toRef: string) => void;
  readonly onToggleRead?: (chapterRef: string) => void;
  readonly onVerifyLine?: (line: number) => void;
  readonly onDeleteLines?: (startLine: number, endLine: number) => void;
}

function resolveFirstChapter(
  engine: InterleafEngine,
  doc: ParsedDocument,
  source: string,
  corpus: BsbCorpus,
): { book: string; chapter: number } {
  for (const a of doc.artifacts) {
    if (a.kind === "xref" && a.id.startsWith("chain:")) continue;
    const rawRef = a.kind === "xref" ? a.from : a.ref;
    const p = engine.parseRef(rawRef);
    if (p && p.chapter !== null && corpus.hasChapter(p.book, p.chapter)) {
      return { book: p.book, chapter: p.chapter };
    }
  }
  try {
    const first = engine.applyMutation({ op: "firstChapterInSource", source }).trim();
    const p = engine.parseRef(first);
    if (p && p.chapter !== null && corpus.hasChapter(p.book, p.chapter)) {
      return { book: p.book, chapter: p.chapter };
    }
  } catch {
    // Fall back to default
  }
  return { book: "ROM", chapter: 8 };
}

function openObsidianTagSearch(app: App, tag: string): void {
  const anyApp = app as unknown as {
    internalPlugins?: {
      getPluginById?: (id: string) => { instance?: { openGlobalSearch?: (q: string) => void } } | undefined;
    };
  };
  const query = tag.startsWith("#") ? `tag:${tag}` : `tag:#${tag}`;
  anyApp.internalPlugins?.getPluginById?.("global-search")?.instance?.openGlobalSearch?.(query);
}

function enhanceNoteLinks(
  container: HTMLElement,
  engine: InterleafEngine,
  onJumpRef: (ref: string) => void,
): void {
  const anchors = container.querySelectorAll<HTMLElement>("a.internal-link");
  anchors.forEach((el) => {
    const href = el.getAttribute("data-href") || el.getAttribute("href") || "";
    const parsed = engine.parseRef(href);
    if (!parsed) return;
    el.setText(engine.humanRefLabel(parsed.canonical));
    el.addClass("il-ref-link");
    el.addEventListener("click", (ev) => {
      ev.preventDefault();
      ev.stopPropagation();
      onJumpRef(parsed.canonical);
    });
  });

  // Turn bare Strong's codes into lexicon links inside text nodes
  const walker = activeDocument.createTreeWalker(container, 4);
  const textNodes: Text[] = [];
  let node: Node | null;
  while ((node = walker.nextNode())) {
    if (node.parentElement?.closest("a, code, pre")) continue;
    if (node.nodeValue && STRONGS_CODE_RE.test(node.nodeValue)) textNodes.push(node as Text);
  }
  for (const tn of textNodes) {
    const val = tn.nodeValue ?? "";
    const re = new RegExp(STRONGS_CODE_RE.source, "g");
    const frag = createFragment();
    let last = 0;
    let m: RegExpExecArray | null;
    while ((m = re.exec(val)) !== null) {
      if (m.index > last) frag.append(activeDocument.createTextNode(val.slice(last, m.index)));
      const code = m[1].toUpperCase();
      frag.append(
        createEl("a", {
          cls: "il-strongs",
          text: code,
          attr: {
            href: strongsDefinitionUrl(code) ?? "#",
            target: "_blank",
            rel: "noopener noreferrer",
            title: `Open Strong's ${code} definition`,
          },
        }),
      );
      last = m.index + m[0].length;
    }
    if (last < val.length) frag.append(activeDocument.createTextNode(val.slice(last)));
    tn.parentNode?.replaceChild(frag, tn);
  }
}

function appendProvenancePill(
  parent: HTMLElement,
  blame: Blame | undefined,
  headerBy: string | null,
  line: number,
  onVerifyLine?: (line: number) => void,
): void {
  if (!blame) return;
  if (isAiProposed(blame)) {
    const pill = parent.createSpan({ cls: "il-ai-pill" });
    pill.createSpan({ text: `${blame.by} · proposed` });
    if (onVerifyLine) {
      const btn = pill.createEl("button", {
        cls: "il-verify-btn",
        type: "button",
        text: "Verify",
      });
      btn.addEventListener("click", (ev) => {
        ev.preventDefault();
        ev.stopPropagation();
        onVerifyLine(line);
      });
    }
    return;
  }
  if (blame.verifiedBy && (blame.actorKind === "ai" || blame.actorKind === "tool" || blame.via)) {
    parent.createSpan({
      cls: "il-prov-verified",
      text: `${blame.by} · verified ${displayActor(blame.verifiedBy)}`,
    });
    return;
  }
  if (blame.by && blame.by !== headerBy && blame.by !== "human:anonymous") {
    parent.createSpan({ cls: "il-prov-muted", text: displayActor(blame.by) });
  }
}

function resolveSelectedCanonicalRef(engine: InterleafEngine, refs: readonly string[]): string {
  if (refs.length === 0) return "";
  if (refs.length === 1) return refs[0];
  return engine.buildVerseRange(refs[0], refs[refs.length - 1]).canonical;
}

export async function renderScriptureReader(opts: RenderScriptureReaderOptions): Promise<void> {
  const {
    app,
    engine,
    corpus,
    source,
    doc,
    container,
    sourcePath,
    component,
    state,
    activeActor,
    readOnly,
    canScopeRaw,
    isStale,
    onNavigate,
    onStateChange,
    onOpenLedger,
    onDuplicateCopy,
    onPinRule,
    onOpenQueryInRaw,
    onApplyMark,
    onAddNote,
    onAddXref,
    onToggleRead,
    onVerifyLine,
    onDeleteLines,
  } = opts;

  const catalog = engine.booksCatalog();
  const protestantBooks = catalog.filter((b) => b.testament !== "DC");
  const bookMap = new Map<string, BookMeta>();
  for (const b of protestantBooks) bookMap.set(b.code, b);

  if (!state.initialized) {
    const first = resolveFirstChapter(engine, doc, source, corpus);
    state.book = first.book;
    state.chapter = first.chapter;
    state.pickerTestament = bookMap.get(first.book)?.testament === "OT" ? "OT" : "NT";
    state.initialized = true;
  }

  const bookMeta = bookMap.get(state.book) ?? protestantBooks[0];
  const chapterNum = Math.max(1, Math.min(bookMeta.chapters, state.chapter));
  state.book = bookMeta.code;
  state.chapter = chapterNum;

  const chapterData: BsbChapter | null = corpus.getChapter(bookMeta.code, chapterNum);
  let ruleMarks: readonly MarkArtifact[] = [];
  if (doc.rules.length > 0) {
    try {
      ruleMarks = engine.evaluateRules(source, { activeTranslation: "BSB" });
    } catch {
      ruleMarks = [];
    }
  }
  const index = buildChapterAnnotationIndex(engine, doc, bookMeta.code, chapterNum, ruleMarks);
  const chapterRef = `${bookMeta.code}.${chapterNum}`;

  const jumpToRef = (rawRef: string): void => {
    const p = engine.parseRef(rawRef);
    if (!p) return;
    const targetBook = bookMap.get(p.book);
    if (!targetBook) {
      new Notice(`${engine.humanRefLabel(p.canonical)} is outside the 66-book BSB text.`);
      return;
    }
    const targetCh = p.chapter ?? 1;
    state.pickerOpen = false;
    state.selectedRefs = [];
    state.selectedQuote = null;
    state.composerMode = "none";
    onNavigate(targetBook.code, targetCh, p.verseStart);
  };

  container.empty();
  const root = container.createDiv({ cls: "il-reader" });

  // 1. Whisper-quiet sticky chapter bar (icons over text, DESIGN.md §1)
  const bar = root.createDiv({ cls: "il-reader-bar" });
  const navGroup = bar.createDiv({ cls: "il-reader-nav" });

  const prevTarget = stepChapter(catalog, bookMeta.code, chapterNum, -1);
  const prevBtn = navGroup.createEl("button", {
    cls: "il-icon-btn",
    type: "button",
    attr: { "aria-label": "Previous chapter", title: "Previous chapter" },
  });
  setIcon(prevBtn, "chevron-left");
  if (!prevTarget) prevBtn.disabled = true;
  prevBtn.addEventListener("click", () => {
    if (prevTarget) onNavigate(prevTarget.book, prevTarget.chapter, null);
  });

  const pickerBtn = navGroup.createEl("button", {
    cls: `il-ch-picker-btn${state.pickerOpen ? " is-active" : ""}`,
    type: "button",
    attr: { "aria-expanded": String(state.pickerOpen), title: "Choose book & chapter" },
  });
  pickerBtn.createSpan({ text: `${bookMeta.name} ${chapterNum}` });
  const chev = pickerBtn.createSpan({ cls: "il-ch-picker-chev" });
  setIcon(chev, state.pickerOpen ? "chevron-up" : "chevron-down");
  pickerBtn.addEventListener("click", () => {
    state.pickerOpen = !state.pickerOpen;
    if (state.pickerOpen) {
      state.pickerTestament = bookMeta.testament === "OT" ? "OT" : "NT";
      state.pickerBook = bookMeta.code;
      state.queryOpen = false;
    }
    onStateChange();
  });

  const nextTarget = stepChapter(catalog, bookMeta.code, chapterNum, 1);
  const nextBtn = navGroup.createEl("button", {
    cls: "il-icon-btn",
    type: "button",
    attr: { "aria-label": "Next chapter", title: "Next chapter" },
  });
  setIcon(nextBtn, "chevron-right");
  if (!nextTarget) nextBtn.disabled = true;
  nextBtn.addEventListener("click", () => {
    if (nextTarget) onNavigate(nextTarget.book, nextTarget.chapter, null);
  });

  const toolsGroup = bar.createDiv({ cls: "il-reader-tools" });

  const isRead = index.chapterReads.length > 0;
  if (!readOnly || isRead) {
    const readBtn = toolsGroup.createEl("button", {
      cls: `il-tool-btn${isRead ? " is-read" : ""}`,
      type: "button",
      attr: {
        "aria-label": isRead ? "Chapter marked read" : "Mark chapter read",
        title: isRead
          ? `Read ${index.chapterReads[index.chapterReads.length - 1].date}`
          : "Mark chapter read",
      },
    });
    const checkIc = readBtn.createSpan({ cls: "il-btn-ic" });
    setIcon(checkIc, "check");
    readBtn.createSpan({ text: "Read" });
    if (readOnly) {
      readBtn.disabled = true;
    } else {
      readBtn.addEventListener("click", () => onToggleRead?.(chapterRef));
    }
  }

  const searchBtn = toolsGroup.createEl("button", {
    cls: `il-icon-btn${state.queryOpen ? " is-active" : ""}`,
    type: "button",
    attr: { "aria-label": "Query & jump", title: "Jump to passage or run .leaf query" },
  });
  setIcon(searchBtn, "search");
  searchBtn.addEventListener("click", () => {
    state.queryOpen = !state.queryOpen;
    if (state.queryOpen) state.pickerOpen = false;
    onStateChange();
  });

  const ledgerBtn = toolsGroup.createEl("button", {
    cls: "il-icon-btn",
    type: "button",
    attr: { "aria-label": "Annotation ledger", title: "Browse all notes & highlights (Canon Ledger)" },
  });
  setIcon(ledgerBtn, "list");
  ledgerBtn.addEventListener("click", () => onOpenLedger());

  // 2. Collapsible Book & Chapter picker
  if (state.pickerOpen) {
    const drawer = root.createDiv({ cls: "il-picker-drawer" });
    const tabs = drawer.createDiv({ cls: "il-picker-tabs" });
    for (const test of ["OT", "NT"] as const) {
      const tBtn = tabs.createEl("button", {
        cls: `il-picker-tab${state.pickerTestament === test ? " is-active" : ""}`,
        type: "button",
        text: test === "OT" ? "Old Testament" : "New Testament",
      });
      tBtn.addEventListener("click", () => {
        state.pickerTestament = test;
        state.pickerBook = null;
        onStateChange();
      });
    }

    const booksGrid = drawer.createDiv({ cls: "il-picker-books" });
    for (const b of protestantBooks.filter((x) => x.testament === state.pickerTestament)) {
      const isSelected = state.pickerBook === b.code;
      const isCurrent = b.code === bookMeta.code;
      const hasNotes = index.annotatedBooks.has(b.code);
      const bBtn = booksGrid.createEl("button", {
        cls: `il-picker-book${isSelected ? " is-selected" : ""}${isCurrent ? " is-current" : ""}${hasNotes ? " has-notes" : ""}`,
        type: "button",
        text: b.name,
      });
      bBtn.addEventListener("click", () => {
        if (b.chapters === 1) {
          state.pickerOpen = false;
          onNavigate(b.code, 1, null);
          return;
        }
        state.pickerBook = state.pickerBook === b.code ? null : b.code;
        onStateChange();
      });
    }

    const expandedMeta = state.pickerBook ? bookMap.get(state.pickerBook) : null;
    if (expandedMeta && expandedMeta.testament === state.pickerTestament) {
      const chGrid = drawer.createDiv({ cls: "il-picker-chapters" });
      for (let c = 1; c <= expandedMeta.chapters; c++) {
        const key = `${expandedMeta.code}.${c}`;
        const active = expandedMeta.code === bookMeta.code && c === chapterNum;
        const hasNotes = index.annotatedChapters.has(key);
        const isChRead = index.readChapters.has(key);
        const cBtn = chGrid.createEl("button", {
          cls: `il-picker-ch${active ? " is-active" : ""}${hasNotes ? " has-notes" : ""}${isChRead ? " is-read" : ""}`,
          type: "button",
          text: String(c),
        });
        cBtn.addEventListener("click", () => {
          state.pickerOpen = false;
          onNavigate(expandedMeta.code, c, null);
        });
      }
    }
  }

  // 3. Interactive .leaf Query Creator + live caret-anchored Rust Query IntelliSense
  if (state.queryOpen) {
    mountQueryCreator({
      container: root,
      engine,
      source,
      doc,
      bookMap,
      activeActor,
      readOnly,
      canScopeRaw,
      state: state.query,
      onJumpRef: (ref) => jumpToRef(ref),
      onClose: () => {
        state.queryOpen = false;
        onStateChange();
      },
      onPinRule: readOnly ? undefined : onPinRule,
      onOpenInRaw: onOpenQueryInRaw,
    });
  }

  // 4. Scripture Reading Column
  const page = root.createDiv({ cls: "il-scripture-page" });
  const header = page.createDiv({ cls: "il-scripture-head" });
  header.createEl("h1", {
    cls: "il-scripture-title",
    text: `${bookMeta.name} ${chapterNum}`,
  });
  header.createSpan({ cls: "il-scripture-tr", text: "BSB" });

  // Chapter-level notes & xrefs (e.g. @ROM.8)
  const mdTasks: Promise<void>[] = [];
  const renderMarginCard = (
    parent: HTMLElement,
    labelRef: string,
    notes: readonly NoteArtifact[],
    xrefs: readonly XrefArtifact[],
  ): void => {
    if (notes.length === 0 && xrefs.length === 0) return;
    const card = parent.createDiv({ cls: "il-margin-card" });

    for (const n of notes) {
      const row = card.createDiv({ cls: "il-margin-note" });
      const meta = row.createDiv({ cls: "il-margin-meta" });
      meta.createSpan({ cls: "il-margin-ref", text: labelRef });
      for (const tag of n.tags) {
        const a = meta.createEl("a", { cls: "il-quiet-tag", text: tag, attr: { href: tag } });
        a.addEventListener("click", (ev) => {
          ev.preventDefault();
          openObsidianTagSearch(app, tag);
        });
      }
      appendProvenancePill(meta, n.blame, doc.header.by, n.line, readOnly ? undefined : onVerifyLine);
      if (!readOnly && onDeleteLines) {
        const del = meta.createEl("button", {
          cls: "il-margin-del",
          type: "button",
          attr: { "aria-label": "Delete note", title: "Delete note" },
        });
        setIcon(del, "x");
        del.addEventListener("click", (ev) => {
          ev.preventDefault();
          onDeleteLines(n.line, n.endLine);
        });
      }
      const prose = row.createDiv({ cls: "il-margin-prose" });
      mdTasks.push(
        MarkdownRenderer.render(app, n.text, prose, sourcePath, component).then(() => {
          if (!isStale?.()) enhanceNoteLinks(prose, engine, jumpToRef);
        }),
      );
    }

    if (xrefs.length > 0) {
      const xRow = card.createDiv({ cls: "il-margin-xrefs" });
      xRow.createSpan({ cls: "il-margin-ref", text: labelRef });
      for (const x of xrefs) {
        const chip = xRow.createSpan({ cls: "il-margin-xref-chip" });
        const ic = chip.createSpan({ cls: "il-xref-ic" });
        setIcon(ic, x.bidirectional ? "arrow-left-right" : "arrow-right");
        const link = chip.createEl("a", {
          cls: "il-ref-link",
          text: engine.humanRefLabel(x.to),
          attr: { href: x.to },
        });
        link.addEventListener("click", (ev) => {
          ev.preventDefault();
          jumpToRef(x.to);
        });
        if (x.rel && x.rel !== "see") chip.createSpan({ cls: "il-xref-rel", text: x.rel });
        appendProvenancePill(chip, x.blame, doc.header.by, x.line, readOnly ? undefined : onVerifyLine);
        if (!readOnly && onDeleteLines) {
          const del = chip.createEl("button", {
            cls: "il-margin-del",
            type: "button",
            attr: { "aria-label": "Delete cross-reference", title: "Delete cross-reference" },
          });
          setIcon(del, "x");
          del.addEventListener("click", (ev) => {
            ev.preventDefault();
            onDeleteLines(x.line, x.endLine);
          });
        }
      }
    }
  };

  if (index.chapterNotes.length > 0 || index.chapterXrefs.length > 0) {
    renderMarginCard(page, `Ch. ${chapterNum}`, index.chapterNotes, index.chapterXrefs);
  }

  if (!chapterData) {
    page.createDiv({ cls: "il-empty-scope", text: `No BSB text available for ${bookMeta.name} ${chapterNum}.` });
  } else {
    const selectedSet = new Set(state.selectedRefs);
    const body = page.createDiv({ cls: "il-usfm-body" });
    const renderedNoteVerses = new Set<number>();

    const handleVerseClick = (ev: MouseEvent, ref: string, verseEl: HTMLElement): void => {
      // Check if user dragged a text phrase selection inside this verse
      const sel = typeof window !== "undefined" ? window.getSelection() : null;
      const selText = sel && !sel.isCollapsed ? sel.toString().trim() : "";
      if (selText && selText.length >= 2 && selText.length <= 240 && verseEl.contains(sel?.anchorNode ?? null)) {
        state.selectedRefs = [ref];
        state.selectedQuote = selText;
        state.composerMode = "none";
        onStateChange();
        return;
      }

      state.selectedQuote = null;
      if (ev.shiftKey && state.selectedRefs.length > 0) {
        const range = engine.buildVerseRange(state.selectedRefs[0], ref);
        state.selectedRefs = [...range.verses];
      } else if (state.selectedRefs.length === 1 && state.selectedRefs[0] === ref) {
        state.selectedRefs = [];
        state.composerMode = "none";
      } else {
        state.selectedRefs = [ref];
        state.composerMode = "none";
      }
      onStateChange();
    };

    const renderSegments = (parent: HTMLElement, segments: readonly BsbSegment[], blockVerses: Set<number>): void => {
      for (let i = 0; i < segments.length; i++) {
        const seg = segments[i];
        if (i > 0) parent.append(" ");
        const vAnn = seg.verse !== null ? index.byVerse.get(seg.verse) : undefined;
        if (seg.verse !== null) blockVerses.add(seg.verse);

        const wholeMark = vAnn?.wholeMarks[vAnn.wholeMarks.length - 1] ?? null;
        const hasNotesOrXrefs = Boolean(vAnn && (vAnn.notes.length > 0 || vAnn.xrefs.length > 0));
        const isSelected = Boolean(seg.ref && selectedSet.has(seg.ref));

        const clsParts = ["il-verse"];
        if (wholeMark) clsParts.push(`il-v-hl-${wholeMark.style}`);
        if (wholeMark && isAiProposed(wholeMark.blame)) clsParts.push("is-ai-proposed");
        if (isSelected) clsParts.push("is-selected");
        if (hasNotesOrXrefs) clsParts.push("has-ann");

        const vSpan = parent.createSpan({
          cls: clsParts.join(" "),
          attr: seg.ref ? { "data-ref": seg.ref, "data-verse": String(seg.verse) } : undefined,
        });

        if (seg.verse !== null && !seg.continuation) {
          vSpan.createEl("sup", {
            cls: `il-vnum${hasNotesOrXrefs ? " has-ann" : ""}`,
            text: String(seg.verse),
          });
        }

        const runs = vAnn?.phraseMarks.length
          ? computePhraseHighlightRuns(seg.text, vAnn.phraseMarks, engine)
          : [{ text: seg.text, style: null, aiProposed: false }];

        for (const run of runs) {
          if (run.style) {
            vSpan.createEl("mark", {
              cls: `il-hl-wash${run.aiProposed ? " is-ai-proposed" : ""}`,
              text: run.text,
              attr: { "data-il-style": run.style },
            });
          } else {
            vSpan.append(activeDocument.createTextNode(run.text));
          }
        }

        if (seg.ref) {
          const ref = seg.ref;
          vSpan.addEventListener("click", (ev) => handleVerseClick(ev, ref, vSpan));
        }
      }
    };

    const flushMarginsForVerses = (verses: Set<number>): void => {
      const sorted = [...verses].sort((a, b) => a - b);
      for (const v of sorted) {
        if (renderedNoteVerses.has(v)) continue;
        const ann = index.byVerse.get(v);
        if (!ann || (ann.notes.length === 0 && ann.xrefs.length === 0)) continue;
        renderedNoteVerses.add(v);
        renderMarginCard(body, `${chapterNum}:${v}`, ann.notes, ann.xrefs);
      }
    };

    const blocks = chapterData.blocks;
    let pendingPoetryVerses = new Set<number>();

    const isPoetryOrList = (b: BsbBlock | undefined): boolean =>
      Boolean(b && (b.kind === "q1" || b.kind === "q2" || b.kind === "qr" || b.kind === "l1" || b.kind === "l2"));

    for (let bi = 0; bi < blocks.length; bi++) {
      const b = blocks[bi];
      if (!isPoetryOrList(b) && pendingPoetryVerses.size > 0) {
        flushMarginsForVerses(pendingPoetryVerses);
        pendingPoetryVerses = new Set<number>();
      }

      if (b.kind === "major" && b.text) {
        body.createDiv({ cls: "il-usfm-major", text: b.text });
      } else if (b.kind === "heading" && b.text) {
        body.createEl("h3", { cls: "il-usfm-h1", text: b.text });
      } else if (b.kind === "subheading" && b.text) {
        body.createEl("h4", { cls: "il-usfm-h2", text: b.text });
      } else if (b.kind === "superscription" && b.text) {
        body.createDiv({ cls: "il-usfm-d", text: b.text });
      } else if (b.kind === "blank") {
        body.createDiv({ cls: "il-usfm-blank" });
      } else if (b.kind === "para" && b.segments) {
        const pEl = body.createEl("p", { cls: "il-usfm-p" });
        const pVerses = new Set<number>();
        renderSegments(pEl, b.segments, pVerses);
        flushMarginsForVerses(pVerses);
      } else if (isPoetryOrList(b) && b.segments) {
        const qEl = body.createDiv({ cls: `il-usfm-${b.kind}` });
        renderSegments(qEl, b.segments, pendingPoetryVerses);
      }
    }
    if (pendingPoetryVerses.size > 0) {
      flushMarginsForVerses(pendingPoetryVerses);
    }

    // Bottom prev/next chapter navigation
    const footNav = page.createDiv({ cls: "il-scripture-foot" });
    if (prevTarget) {
      const pMeta = bookMap.get(prevTarget.book);
      const bPrev = footNav.createEl("button", { cls: "il-foot-nav-btn", type: "button" });
      const ic = bPrev.createSpan({ cls: "il-btn-ic" });
      setIcon(ic, "chevron-left");
      bPrev.createSpan({ text: `${pMeta?.name ?? prevTarget.book} ${prevTarget.chapter}` });
      bPrev.addEventListener("click", () => onNavigate(prevTarget.book, prevTarget.chapter, null));
    } else {
      footNav.createSpan();
    }
    if (nextTarget) {
      const nMeta = bookMap.get(nextTarget.book);
      const bNext = footNav.createEl("button", { cls: "il-foot-nav-btn", type: "button" });
      bNext.createSpan({ text: `${nMeta?.name ?? nextTarget.book} ${nextTarget.chapter}` });
      const ic = bNext.createSpan({ cls: "il-btn-ic" });
      setIcon(ic, "chevron-right");
      bNext.addEventListener("click", () => onNavigate(nextTarget.book, nextTarget.chapter, null));
    }
  }

  // 5. Floating Verse Action Dock (highlights, +Note, +Xref, Copy)
  if (state.selectedRefs.length > 0) {
    const targetRef = resolveSelectedCanonicalRef(engine, state.selectedRefs);
    const dock = root.createDiv({ cls: "il-verse-dock" });
    const row = dock.createDiv({ cls: "il-verse-dock-row" });

    row.createSpan({
      cls: "il-verse-dock-ref",
      text: state.selectedQuote
        ? `${engine.humanRefLabel(targetRef)} · “${state.selectedQuote.slice(0, 26)}${state.selectedQuote.length > 26 ? "…" : ""}”`
        : engine.humanRefLabel(targetRef),
    });

    if (!readOnly && onApplyMark) {
      const swatches = row.createDiv({ cls: "il-dock-swatches" });
      for (const st of MARK_STYLES) {
        const sw = swatches.createEl("button", {
          cls: `il-dock-swatch is-${st}`,
          type: "button",
          attr: { "aria-label": `Highlight ${st}`, title: `Highlight ${st}` },
        });
        sw.addEventListener("click", () => {
          onApplyMark(targetRef, st, state.selectedQuote);
          state.selectedRefs = [];
          state.selectedQuote = null;
          state.composerMode = "none";
        });
      }

      const noteBtn = row.createEl("button", {
        cls: `il-dock-btn${state.composerMode === "note" ? " is-active" : ""}`,
        type: "button",
        text: "+ Note",
      });
      noteBtn.addEventListener("click", () => {
        state.composerMode = state.composerMode === "note" ? "none" : "note";
        onStateChange();
      });

      const xrefBtn = row.createEl("button", {
        cls: `il-dock-btn${state.composerMode === "xref" ? " is-active" : ""}`,
        type: "button",
        text: "+ Xref",
      });
      xrefBtn.addEventListener("click", () => {
        state.composerMode = state.composerMode === "xref" ? "none" : "xref";
        onStateChange();
      });
    }

    const copyBtn = row.createEl("button", {
      cls: "il-icon-btn",
      type: "button",
      attr: { "aria-label": "Copy passage", title: "Copy verse text" },
    });
    setIcon(copyBtn, "copy");
    copyBtn.addEventListener("click", () => {
      const texts = state.selectedRefs
        .map((r) => {
          const p = engine.parseRef(r);
          return p && p.chapter !== null && p.verseStart !== null
            ? corpus.getVerseText(p.book, p.chapter, p.verseStart)
            : null;
        })
        .filter((t): t is string => Boolean(t));
      const payload = `${engine.humanRefLabel(targetRef)} (BSB)\n${state.selectedQuote || texts.join(" ")}`;
      void navigator.clipboard?.writeText(payload).then(() => new Notice("Copied passage to clipboard."));
    });

    if (readOnly && onDuplicateCopy) {
      const dupBtn = row.createEl("button", {
        cls: "il-dock-btn",
        type: "button",
        text: "Duplicate to edit",
        attr: { title: "Create an editable local copy of this .leaf file" },
      });
      dupBtn.addEventListener("click", () => onDuplicateCopy());
    }

    const closeBtn = row.createEl("button", {
      cls: "il-icon-btn",
      type: "button",
      attr: { "aria-label": "Clear selection", title: "Close (Esc)" },
    });
    setIcon(closeBtn, "x");
    closeBtn.addEventListener("click", () => {
      state.selectedRefs = [];
      state.selectedQuote = null;
      state.composerMode = "none";
      onStateChange();
    });

    if (!readOnly && state.composerMode === "note" && onAddNote) {
      const comp = dock.createDiv({ cls: "il-dock-composer" });
      const ta = comp.createEl("textarea", {
        cls: "il-dock-textarea",
        attr: { rows: "2", placeholder: `Margin note on ${engine.humanRefLabel(targetRef)}…` },
      });
      const actions = comp.createDiv({ cls: "il-dock-composer-actions" });
      const saveBtn = actions.createEl("button", { cls: "il-dock-save", type: "button", text: "Save" });
      const commit = () => {
        const txt = ta.value.trim();
        if (!txt) return;
        onAddNote(targetRef, txt);
        state.selectedRefs = [];
        state.selectedQuote = null;
        state.composerMode = "none";
      };
      saveBtn.addEventListener("click", commit);
      ta.addEventListener("keydown", (ev) => {
        if ((ev.metaKey || ev.ctrlKey) && ev.key === "Enter") {
          ev.preventDefault();
          commit();
        } else if (ev.key === "Escape") {
          state.composerMode = "none";
          onStateChange();
        }
      });
      window.setTimeout(() => ta.focus(), 0);
    } else if (!readOnly && state.composerMode === "xref" && onAddXref) {
      const comp = dock.createDiv({ cls: "il-dock-composer is-inline" });
      const inp = comp.createEl("input", {
        cls: "il-dock-input",
        type: "text",
        attr: { placeholder: "Target reference (e.g. John 3:18, Gen 1:1)" },
      });
      const saveBtn = comp.createEl("button", { cls: "il-dock-save", type: "button", text: "Link" });
      const commit = () => {
        const parsed = engine.parseRef(inp.value.trim());
        if (!parsed) {
          new Notice("Enter a valid Bible reference (e.g. JHN 3:18).");
          return;
        }
        onAddXref(targetRef, parsed.canonical);
        state.selectedRefs = [];
        state.selectedQuote = null;
        state.composerMode = "none";
      };
      saveBtn.addEventListener("click", commit);
      inp.addEventListener("keydown", (ev) => {
        if (ev.key === "Enter") {
          ev.preventDefault();
          commit();
        } else if (ev.key === "Escape") {
          state.composerMode = "none";
          onStateChange();
        }
      });
      window.setTimeout(() => inp.focus(), 0);
    }
  }

  await Promise.all(mdTasks);

  // Scroll to target verse when jumping from xref / query
  if (state.focusVerse !== null && !isStale?.()) {
    const vEl = root.querySelector(`[data-verse="${state.focusVerse}"]`);
    state.focusVerse = null;
    if (vEl && typeof (vEl as HTMLElement).scrollIntoView === "function") {
      (vEl as HTMLElement).scrollIntoView({ block: "center", behavior: "smooth" });
    }
  }
}
