import { Component, Menu, Notice, TextFileView, WorkspaceLeaf, setIcon } from "obsidian";
import type { InterleafEngine, MarkStyle, OrderMode } from "interleaf";
import { extractScopedLeafSlice, type BsbCorpus } from "./bsb-usfm.js";
import { createInitialNavState, renderCanonPreview, type CanonNavState } from "./canon-preview.js";
import { displayActor, normalizeActorSetting, todayIso } from "./engine.js";
import { RawLeafEditor } from "./raw-editor.js";
import {
  isReadOnlySyncedFile,
  nextDuplicateLeafPath,
  type RemoteSyncStateSnapshot,
} from "./remote-sync-core.js";
import {
  createInitialScriptureState,
  renderScriptureReader,
  type ScriptureNavState,
} from "./scripture-reader.js";
import type { InterleafSettings, LeafViewMode } from "./settings.js";

export const LEAF_VIEW_TYPE = "interleaf-leaf-view";

const MIN_SPLIT_WIDTH = 600;
const MIN_SPLIT_RATIO = 0.28;
const MAX_SPLIT_RATIO = 0.72;
const DEFAULT_SPLIT_RATIO = 0.5;
const LIVE_PREVIEW_DEBOUNCE_MS = 140;

export type RawPaneScope = "chapter" | "all" | "query";

export interface LeafViewHost {
  readonly settings: InterleafSettings;
  ensureEngine(): Promise<InterleafEngine>;
  ensureBsbCorpus(): Promise<BsbCorpus>;
  getRemoteSyncState(): RemoteSyncStateSnapshot;
  subscribeRemoteSync(fn: (snap: RemoteSyncStateSnapshot) => void): () => void;
  pullRemoteLeaf(): Promise<void>;
  syncRemoteLeaf(): Promise<void>;
}

export class LeafFileView extends TextFileView {
  private readonly host: LeafViewHost;
  private engine: InterleafEngine | null = null;
  private bsbCorpus: BsbCorpus | null = null;
  private mode: LeafViewMode;
  private rawScope: RawPaneScope = "chapter";
  private activeRawQuery = "";
  private splitRatio = DEFAULT_SPLIT_RATIO;

  private splitActionEl: HTMLElement | null = null;
  private modeActionEl: HTMLElement | null = null;
  private copyActionEl: HTMLElement | null = null;
  private duplicateActionEl: HTMLElement | null = null;
  private actionsAdded = false;

  private workspaceEl!: HTMLDivElement;
  private readerPaneEl!: HTMLDivElement;
  private readingWrapEl!: HTMLDivElement;
  private previewViewEl!: HTMLDivElement;
  private sizerEl!: HTMLDivElement;
  private dividerEl!: HTMLDivElement;
  private sourcePaneEl!: HTMLDivElement;
  private rawScopeBarEl!: HTMLDivElement;
  private sourceWrapEl!: HTMLDivElement;

  private rawEditor: RawLeafEditor | null = null;
  private renderComponent: Component | null = null;
  private unsubRemoteSync: (() => void) | null = null;
  private resizeObserver: ResizeObserver | null = null;
  private liveRenderTimer: number | null = null;

  private ledgerState: CanonNavState = createInitialNavState();
  private scriptureState: ScriptureNavState = createInitialScriptureState();

  private lastKnownData = "";
  private lastReadOnly = false;
  private isNarrow = false;
  private renderSeq = 0;

  constructor(leaf: WorkspaceLeaf, host: LeafViewHost) {
    super(leaf);
    this.host = host;
    this.mode = host.settings.defaultViewMode;
  }

  getViewType(): string {
    return LEAF_VIEW_TYPE;
  }

  getDisplayText(): string {
    return this.file?.basename ?? "Interleaf";
  }

  getIcon(): string {
    return "book-open";
  }

  isReadOnly(): boolean {
    return isReadOnlySyncedFile(this.file?.path, this.host.getRemoteSyncState());
  }

  getViewMode(): LeafViewMode {
    return this.mode;
  }

  onPaneMenu(menu: Menu, source: string): void {
    super.onPaneMenu(menu, source);

    const readOnly = this.isReadOnly();
    menu.addSeparator();
    menu.addItem((item) =>
      item
        .setTitle(this.mode === "split" ? "Close dual view" : "Dual view (Scripture + .leaf)")
        .setIcon("columns")
        .onClick(() => this.toggleSplitView()),
    );
    menu.addItem((item) =>
      item
        .setTitle("Scripture reader")
        .setIcon("book-open")
        .onClick(() => this.setViewMode("reading")),
    );
    menu.addItem((item) =>
      item
        .setTitle("Annotation ledger")
        .setIcon("list")
        .onClick(() => this.setViewMode("ledger")),
    );
    menu.addItem((item) =>
      item
        .setTitle(readOnly ? "View .leaf source (read-only)" : "Edit .leaf source")
        .setIcon(readOnly ? "code" : "pencil")
        .onClick(() => this.setViewMode("source")),
    );
    menu.addSeparator();
    menu.addItem((item) =>
      item
        .setTitle("Duplicate to editable local copy")
        .setIcon("files")
        .onClick(() => void this.duplicateToLocalCopy()),
    );
    menu.addItem((item) =>
      item
        .setTitle("Copy .leaf source")
        .setIcon("copy")
        .onClick(() => void this.copySourceToClipboard()),
    );

    if (!readOnly) {
      menu.addSeparator();
      menu.addItem((item) =>
        item
          .setTitle("Format .leaf")
          .setIcon("wand-2")
          .onClick(() => void this.formatDocument()),
      );
      for (const [label, icon, orderMode] of [
        ["Order: Canonical (Gen–Rev)", "arrow-up-down", "canonical"],
        ["Order: Chronological", "calendar", "chronological"],
        ["Order: Recent first", "clock", "recent"],
      ] as const) {
        menu.addItem((item) =>
          item
            .setTitle(label)
            .setIcon(icon)
            .onClick(() => void this.orderDocument(orderMode)),
        );
      }
    }

    const remote = this.host.getRemoteSyncState();
    if (remote.connected) {
      menu.addSeparator();
      menu.addItem((item) =>
        item
          .setTitle("Pull from route.bible")
          .setIcon("cloud-download")
          .onClick(() => void this.host.pullRemoteLeaf()),
      );
      if (remote.mode === "two-way") {
        menu.addItem((item) =>
          item
            .setTitle("Sync with route.bible")
            .setIcon("refresh-cw")
            .onClick(() => void this.host.syncRemoteLeaf()),
        );
      }
    }
  }

  async onOpen(): Promise<void> {
    await super.onOpen();
    if (!this.actionsAdded) {
      this.actionsAdded = true;
      this.duplicateActionEl = this.addAction(
        "files",
        "Duplicate to editable local copy",
        () => void this.duplicateToLocalCopy(),
      );
      this.copyActionEl = this.addAction(
        "copy",
        "Copy .leaf source",
        () => void this.copySourceToClipboard(),
      );
      this.splitActionEl = this.addAction(
        "columns",
        "Dual view (Scripture + .leaf)",
        () => this.toggleSplitView(),
      );
      this.modeActionEl = this.addAction(
        "pencil",
        "Edit .leaf source",
        () => this.toggleViewMode(),
      );
    }

    this.contentEl.empty();
    this.contentEl.addClass("interleaf-view");

    this.workspaceEl = this.contentEl.createDiv({ cls: "interleaf-workspace" });
    this.readerPaneEl = this.workspaceEl.createDiv({ cls: "interleaf-reader-pane" });

    this.readingWrapEl = this.readerPaneEl.createDiv({ cls: "markdown-reading-view" });
    const readable = this.app.vault.getConfig?.("readableLineLength") !== false;
    this.previewViewEl = this.readingWrapEl.createDiv({
      cls: `markdown-preview-view markdown-rendered node-insert-event${readable ? " is-readable-line-width" : ""}`,
    });
    this.sizerEl = this.previewViewEl.createDiv({
      cls: "markdown-preview-sizer markdown-preview-section",
    });

    this.dividerEl = this.workspaceEl.createDiv({
      cls: "interleaf-split-divider",
      attr: { role: "separator", "aria-orientation": "vertical", title: "Drag to resize · Double-click to reset" },
    });
    this.bindSplitDividerDrag();

    this.sourcePaneEl = this.workspaceEl.createDiv({ cls: "interleaf-source-pane" });
    this.rawScopeBarEl = this.sourcePaneEl.createDiv({ cls: "interleaf-raw-scope-bar" });
    this.sourceWrapEl = this.sourcePaneEl.createDiv({ cls: "interleaf-source-host" });

    if (typeof ResizeObserver === "function") {
      this.resizeObserver = new ResizeObserver((entries) => {
        const w = entries[0]?.contentRect.width ?? 0;
        if (w <= 0) return;
        const nextNarrow = w < MIN_SPLIT_WIDTH;
        if (nextNarrow !== this.isNarrow) {
          this.isNarrow = nextNarrow;
          this.syncModeChrome();
        }
      });
      this.resizeObserver.observe(this.contentEl);
    }

    this.unsubRemoteSync?.();
    this.unsubRemoteSync = this.host.subscribeRemoteSync(() => this.syncReadOnlyState(true));
    if (typeof this.app.vault.on === "function") {
      this.registerEvent(
        this.app.vault.on("rename", (file) => {
          if (file === this.file) this.syncReadOnlyState(true);
        }),
      );
    }
    this.syncReadOnlyState(false);

    try {
      this.engine = await this.host.ensureEngine();
      if (this.mode === "split" || this.mode === "reading") {
        this.bsbCorpus = await this.host.ensureBsbCorpus();
      }
      this.syncReadOnlyState(false);
      this.renderActiveMode();
    } catch (err) {
      this.sizerEl.empty();
      this.sizerEl.createEl("pre", { text: err instanceof Error ? err.message : String(err) });
    }
  }

  async onClose(): Promise<void> {
    if (this.liveRenderTimer !== null) {
      window.clearTimeout(this.liveRenderTimer);
      this.liveRenderTimer = null;
    }
    this.resizeObserver?.disconnect();
    this.resizeObserver = null;
    this.unsubRemoteSync?.();
    this.unsubRemoteSync = null;
    this.unloadRenderComponent();
    this.rawEditor?.destroy();
    this.rawEditor = null;
    this.contentEl.empty();
    await super.onClose();
  }

  getViewData(): string {
    return this.data;
  }

  setViewData(data: string, clear: boolean): void {
    const normalized = data ?? "";
    const wasEmpty = !this.data.trim();
    const isEcho = !clear && normalized === this.lastKnownData;
    this.data = normalized;
    this.lastKnownData = normalized;

    if (clear) {
      this.mode = this.host.settings.defaultViewMode;
      this.ledgerState = createInitialNavState();
      this.scriptureState = createInitialScriptureState();
      this.unloadRenderComponent();
      this.rawEditor?.destroy();
      this.rawEditor = null;
    } else if (wasEmpty && normalized.trim().length > 0) {
      this.scriptureState.initialized = false;
    }

    const readOnlyChanged = this.syncReadOnlyState(false);
    if (isEcho && !readOnlyChanged) return;
    if (this.rawEditor) this.rawEditor.setValue(this.getRawEditorDisplayText());
    this.renderActiveMode();
  }

  clear(): void {
    this.data = "";
    this.lastKnownData = "";
    this.unloadRenderComponent();
    this.rawEditor?.destroy();
    this.rawEditor = null;
    this.sizerEl?.empty();
    this.sourceWrapEl?.empty();
  }

  toggleSplitView(): void {
    this.setViewMode(this.mode === "split" ? "reading" : "split");
  }

  toggleViewMode(): void {
    if (this.mode === "source" || this.mode === "split") {
      this.setViewMode("reading");
    } else {
      this.setViewMode("source");
    }
  }

  setViewMode(next: LeafViewMode): void {
    if (this.mode === next) return;
    this.mode = next;
    this.syncModeChrome();
    this.renderActiveMode();
    if (this.mode === "source") this.rawEditor?.focus();
  }

  openQueryCreator(): void {
    this.scriptureState.queryOpen = true;
    this.scriptureState.pickerOpen = false;
    if (this.mode === "source" || this.mode === "ledger") {
      this.mode = "split";
      this.syncModeChrome();
      this.renderActiveMode();
      return;
    }
    void this.renderScripturePane();
  }

  openRefInReader(rawRef: string): void {
    if (!this.engine) return;
    const parsed = this.engine.parseRef(rawRef);
    if (!parsed) return;
    const bookMeta = this.engine
      .booksCatalog()
      .find((b) => b.code === parsed.book && b.testament !== "DC");
    if (!bookMeta) {
      new Notice(`${this.engine.humanRefLabel(parsed.canonical)} is outside the 66-book BSB text.`);
      return;
    }
    const targetChapter = Math.max(1, Math.min(bookMeta.chapters, parsed.chapter ?? 1));
    const chapterChanged =
      this.scriptureState.book !== bookMeta.code || this.scriptureState.chapter !== targetChapter;
    this.scriptureState.book = bookMeta.code;
    this.scriptureState.chapter = targetChapter;
    this.scriptureState.initialized = true;
    this.scriptureState.pickerOpen = false;
    this.scriptureState.queryOpen = false;
    this.scriptureState.composerMode = "none";
    this.scriptureState.selectedQuote = null;
    this.scriptureState.focusVerse = parsed.verseStart;
    this.scriptureState.selectedRefs =
      parsed.verseStart !== null ? [...this.engine.expandRef(parsed.canonical)] : [];

    if (chapterChanged) this.previewViewEl.scrollTop = 0;

    if (this.mode === "source" || this.mode === "ledger") {
      this.mode = "split";
      this.syncModeChrome();
      this.renderActiveMode();
      return;
    }

    if (this.isSplitActive() && chapterChanged) {
      this.renderRawScopeBar();
      if (this.rawScope === "chapter") this.ensureRawEditor();
    }
    void this.renderScripturePane();
  }

  async copySourceToClipboard(): Promise<void> {
    const text = this.getViewData();
    try {
      if (typeof navigator !== "undefined" && navigator.clipboard?.writeText) {
        await navigator.clipboard.writeText(text);
        new Notice("Copied .leaf source to clipboard.");
        return;
      }
      throw new Error("Clipboard API unavailable");
    } catch (err) {
      new Notice(`Copy failed: ${err instanceof Error ? err.message : String(err)}`);
    }
  }

  async duplicateToLocalCopy(): Promise<string | null> {
    try {
      const copyPath = nextDuplicateLeafPath(this.file?.path, (candidate) =>
        Boolean(this.app.vault.getAbstractFileByPath(candidate)),
      );
      const created = await this.app.vault.create(copyPath, this.getViewData());
      const leaf = this.app.workspace.getLeaf("tab");
      await leaf.openFile(created);
      if (leaf.view instanceof LeafFileView) {
        leaf.view.setViewMode(this.mode);
      }
      new Notice(`Created editable local copy: ${copyPath}`);
      return copyPath;
    } catch (err) {
      new Notice(`Duplicate failed: ${err instanceof Error ? err.message : String(err)}`);
      return null;
    }
  }

  async formatDocument(): Promise<void> {
    if (this.isReadOnly()) return;
    try {
      const engine = await this.host.ensureEngine();
      this.engine = engine;
      const current = this.getViewData();
      const formatted = engine.format(current);
      if (formatted === current) {
        new Notice("Already canonically formatted.");
        return;
      }
      this.commitDocumentMutation(formatted);
    } catch (err) {
      new Notice(`Format failed: ${err instanceof Error ? err.message : String(err)}`);
    }
  }

  async orderDocument(orderMode: OrderMode): Promise<void> {
    if (this.isReadOnly()) return;
    try {
      const engine = await this.host.ensureEngine();
      this.engine = engine;
      const current = this.getViewData();
      const ordered = engine.order(current, orderMode);
      if (ordered === current) {
        new Notice(`Already ordered (${orderMode}).`);
        return;
      }
      this.commitDocumentMutation(ordered);
    } catch (err) {
      new Notice(`Order failed: ${err instanceof Error ? err.message : String(err)}`);
    }
  }

  private isSplitActive(): boolean {
    return this.mode === "split" && !this.isNarrow;
  }

  private isScopedRaw(): boolean {
    return this.isSplitActive() && (this.rawScope === "chapter" || (this.rawScope === "query" && this.activeRawQuery.length > 0));
  }

  private activeChapterRef(): string {
    return `${this.scriptureState.book}.${this.scriptureState.chapter}`;
  }

  private getRawEditorDisplayText(): string {
    if (!this.isScopedRaw() || !this.engine) return this.data;
    if (this.rawScope === "query") {
      return extractScopedLeafSlice(this.engine, this.data, "query", this.activeRawQuery).text;
    }
    return extractScopedLeafSlice(this.engine, this.data, "chapter", this.activeChapterRef()).text;
  }

  private bindSplitDividerDrag(): void {
    this.dividerEl.addEventListener("dblclick", () => {
      this.splitRatio = DEFAULT_SPLIT_RATIO;
      this.applySplitRatioStyle();
    });
    this.dividerEl.addEventListener("pointerdown", (ev) => {
      ev.preventDefault();
      const rect = this.workspaceEl.getBoundingClientRect();
      if (rect.width <= 0) return;
      this.dividerEl.addClass("is-dragging");
      const onMove = (moveEv: PointerEvent) => {
        const raw = (moveEv.clientX - rect.left) / rect.width;
        const clamped = Math.max(MIN_SPLIT_RATIO, Math.min(MAX_SPLIT_RATIO, raw));
        this.splitRatio = Math.abs(clamped - DEFAULT_SPLIT_RATIO) < 0.015 ? DEFAULT_SPLIT_RATIO : clamped;
        this.applySplitRatioStyle();
      };
      const onUp = () => {
        this.dividerEl.removeClass("is-dragging");
        window.removeEventListener("pointermove", onMove);
        window.removeEventListener("pointerup", onUp);
      };
      window.addEventListener("pointermove", onMove);
      window.addEventListener("pointerup", onUp);
    });
  }

  private applySplitRatioStyle(): void {
    if (!this.readerPaneEl) return;
    if (this.isSplitActive()) {
      this.readerPaneEl.style.flexBasis = `${(this.splitRatio * 100).toFixed(2)}%`;
    } else {
      this.readerPaneEl.style.flexBasis = "";
    }
  }

  private syncReadOnlyState(rerender: boolean): boolean {
    const readOnly = this.isReadOnly();
    const changed = readOnly !== this.lastReadOnly;
    this.lastReadOnly = readOnly;
    if (this.rawEditor && this.rawEditor.isReadOnly !== readOnly) {
      this.rawEditor.destroy();
      this.rawEditor = null;
    }
    this.syncModeChrome();
    if (rerender && changed && this.engine && this.readingWrapEl) {
      this.renderActiveMode();
    }
    return changed;
  }

  private syncModeChrome(): void {
    const readOnly = this.isReadOnly();
    const split = this.isSplitActive();
    const showReader = this.mode === "reading" || this.mode === "ledger" || this.mode === "split";
    const showSource = this.mode === "source" || split;

    if (this.workspaceEl) {
      this.workspaceEl.toggleClass("is-split", split);
    }
    if (this.readerPaneEl) this.readerPaneEl.hidden = !showReader;
    if (this.dividerEl) this.dividerEl.hidden = !split;
    if (this.sourcePaneEl) this.sourcePaneEl.hidden = !showSource;
    if (this.rawScopeBarEl) this.rawScopeBarEl.hidden = !split;
    this.applySplitRatioStyle();

    if (this.splitActionEl) {
      this.splitActionEl.toggleClass("is-active", this.mode === "split");
      this.splitActionEl.setAttribute(
        "aria-label",
        this.mode === "split" ? "Close dual view" : "Dual view (Scripture + .leaf)",
      );
    }
    if (this.modeActionEl) {
      const toSource = this.mode === "reading" || this.mode === "ledger";
      setIcon(this.modeActionEl, toSource ? (readOnly ? "code" : "pencil") : "book-open");
      this.modeActionEl.setAttribute(
        "aria-label",
        toSource
          ? readOnly
            ? "View .leaf source (read-only)"
            : "Edit .leaf source"
          : "Scripture reader",
      );
    }
    for (const el of [this.copyActionEl, this.duplicateActionEl]) {
      if (!el) continue;
      el.hidden = !readOnly;
      el.style.display = readOnly ? "" : "none";
      el.setAttribute("aria-hidden", String(!readOnly));
    }
    if (split) this.renderRawScopeBar();
  }

  private renderRawScopeBar(): void {
    if (!this.rawScopeBarEl) return;
    this.rawScopeBarEl.empty();

    const segGroup = this.rawScopeBarEl.createDiv({ cls: "il-raw-scope-group" });
    const chLabel = this.engine ? this.engine.humanRefLabel(this.activeChapterRef()) : this.activeChapterRef();

    for (const [scope, label] of [
      ["chapter", chLabel],
      ["all", "All"],
    ] as const) {
      const btn = segGroup.createEl("button", {
        cls: `il-raw-scope-btn${this.rawScope === scope ? " is-active" : ""}`,
        type: "button",
        text: label,
      });
      btn.addEventListener("click", () => {
        if (this.rawScope === scope) return;
        this.rawScope = scope;
        this.renderRawScopeBar();
        this.ensureRawEditor();
      });
    }

    if (this.rawScope === "query" && this.activeRawQuery) {
      const qTag = segGroup.createSpan({
        cls: "il-raw-scope-btn is-active is-query",
        attr: { title: this.activeRawQuery },
      });
      const shortQ =
        this.activeRawQuery.length > 28
          ? `${this.activeRawQuery.slice(0, 27)}…`
          : this.activeRawQuery;
      qTag.createSpan({ text: shortQ });
      const clearQ = qTag.createEl("button", {
        cls: "il-q-tok-x-btn",
        type: "button",
        text: "×",
        attr: { "aria-label": "Clear query scope", title: "Return to chapter scope" },
      });
      clearQ.addEventListener("click", () => {
        this.activeRawQuery = "";
        this.rawScope = "chapter";
        this.renderRawScopeBar();
        this.ensureRawEditor();
      });
    }

    if (this.isReadOnly()) {
      this.rawScopeBarEl.createSpan({ cls: "il-raw-ro-tag", text: "Read-only" });
    }
  }

  private commitDocumentMutation(nextSource: string): void {
    if (this.isReadOnly()) return;
    this.data = nextSource;
    this.lastKnownData = nextSource;
    if (this.rawEditor && !this.rawEditor.isReadOnly) {
      this.rawEditor.setValue(this.getRawEditorDisplayText());
    }
    this.requestSave();
    if (this.mode === "reading" || this.mode === "split") {
      void this.renderScripturePane();
    } else if (this.mode === "ledger") {
      void this.renderLedgerPane();
    }
  }

  private renderActiveMode(): void {
    if (!this.engine || !this.readingWrapEl) return;
    this.syncModeChrome();

    if (this.mode === "source") {
      this.ensureRawEditor();
      return;
    }

    if (this.mode === "ledger") {
      this.destroyRawEditor();
      void this.renderLedgerPane();
      return;
    }

    if (this.isSplitActive()) {
      void this.renderScripturePane().then(() => {
        if (this.isSplitActive()) {
          this.renderRawScopeBar();
          this.ensureRawEditor();
        }
      });
      return;
    }

    // Single-pane Scripture reader (or narrow fallback for split)
    this.destroyRawEditor();
    void this.renderScripturePane();
  }

  private destroyRawEditor(): void {
    if (this.rawEditor) {
      this.rawEditor.destroy();
      this.rawEditor = null;
    }
  }

  private ensureRawEditor(): void {
    const readOnly = this.isReadOnly();
    const displayText = this.getRawEditorDisplayText();

    if (readOnly && this.isScopedRaw() && !displayText.trim()) {
      this.destroyRawEditor();
      this.sourceWrapEl.empty();
      const empty = this.sourceWrapEl.createDiv({ cls: "il-raw-empty" });
      const scopeLabel =
        this.rawScope === "query"
          ? `query “${this.activeRawQuery}”`
          : this.engine
            ? this.engine.humanRefLabel(this.activeChapterRef())
            : this.activeChapterRef();
      empty.createDiv({ cls: "il-raw-empty-msg", text: `No annotations in ${scopeLabel} yet.` });
      const allBtn = empty.createEl("button", {
        cls: "il-dock-btn",
        type: "button",
        text: "Show all",
      });
      allBtn.addEventListener("click", () => {
        this.rawScope = "all";
        this.renderRawScopeBar();
        this.ensureRawEditor();
      });
      return;
    }

    if (this.rawEditor && this.rawEditor.isReadOnly === readOnly) {
      this.rawEditor.setValue(displayText);
      return;
    }
    this.destroyRawEditor();
    this.sourceWrapEl.empty();
    this.rawEditor = new RawLeafEditor({
      container: this.sourceWrapEl,
      initialValue: displayText,
      readableLineLength: !this.isSplitActive() && this.app.vault.getConfig?.("readableLineLength") !== false,
      showLineNumbers: Boolean(this.app.vault.getConfig?.("showLineNumber")),
      readOnly,
      getEngine: () => this.engine,
      getActor: () => this.host.settings.actor,
      onRefClick: (canonicalRef, ev) => {
        // In Dual View (or any read-only Source view), plain click jumps the reader.
        // In full-width editable Source mode, require Cmd/Ctrl+Click so normal caret placement stays uninterrupted.
        if (this.mode === "source" && !this.isReadOnly() && !ev.metaKey && !ev.ctrlKey) return;
        this.openRefInReader(canonicalRef);
      },
      onChange: (editedText) => {
        if (this.isReadOnly()) return;
        let nextFull = editedText;
        if (this.isScopedRaw() && this.engine) {
          try {
            nextFull = this.engine.applyMutation({
              op: "spliceScopedScript",
              source: this.data,
              scopeKind: this.rawScope === "query" ? "query" : "chapter",
              scopeRef: this.rawScope === "query" ? this.activeRawQuery : this.activeChapterRef(),
              editedText,
              activeTranslation: "BSB",
            });
          } catch {
            // Mid-edit invalid syntax in slice: wait for next valid edit before splicing
            return;
          }
        }
        this.data = nextFull;
        this.lastKnownData = nextFull;
        this.requestSave();

        if (this.isSplitActive()) {
          if (this.liveRenderTimer !== null) window.clearTimeout(this.liveRenderTimer);
          this.liveRenderTimer = window.setTimeout(() => {
            this.liveRenderTimer = null;
            if (this.isSplitActive()) void this.renderScripturePane();
          }, LIVE_PREVIEW_DEBOUNCE_MS);
        }
      },
    });
  }

  private unloadRenderComponent(): void {
    if (this.renderComponent) {
      this.renderComponent.unload();
      this.renderComponent = null;
    }
  }

  private async renderScripturePane(): Promise<void> {
    const engine = this.engine;
    if (!engine) return;
    if (!this.bsbCorpus) {
      try {
        this.bsbCorpus = await this.host.ensureBsbCorpus();
      } catch (err) {
        this.sizerEl.empty();
        this.sizerEl.createEl("pre", { text: err instanceof Error ? err.message : String(err) });
        return;
      }
    }
    const seq = ++this.renderSeq;
    const prevScroll = this.previewViewEl.scrollTop;

    this.unloadRenderComponent();
    const comp = new Component();
    comp.load();
    this.renderComponent = comp;

    const readOnly = this.isReadOnly();
    await renderScriptureReader({
      app: this.app,
      engine,
      corpus: this.bsbCorpus,
      source: this.data,
      doc: engine.parse(this.data),
      container: this.sizerEl,
      sourcePath: this.file?.path ?? "",
      component: comp,
      state: this.scriptureState,
      activeActor: this.host.settings.actor,
      readOnly,
      canScopeRaw: !this.isNarrow,
      isStale: () => seq !== this.renderSeq,
      onNavigate: (book, chapter, focusVerse) => {
        const chapterChanged =
          this.scriptureState.book !== book || this.scriptureState.chapter !== chapter;
        this.scriptureState.book = book;
        this.scriptureState.chapter = chapter;
        this.scriptureState.focusVerse = focusVerse ?? null;
        if (chapterChanged) this.previewViewEl.scrollTop = 0;
        if (this.isSplitActive()) {
          this.renderRawScopeBar();
          if (this.rawScope === "chapter") {
            this.ensureRawEditor();
          }
        }
        void this.renderScripturePane();
      },
      onStateChange: () => void this.renderScripturePane(),
      onOpenLedger: () => this.setViewMode("ledger"),
      onDuplicateCopy: readOnly ? () => void this.duplicateToLocalCopy() : undefined,
      onPinRule: readOnly ? undefined : (whereExpr, style, queryText) => this.pinQueryAsRule(whereExpr, style, queryText),
      onOpenQueryInRaw: (queryText) => {
        this.activeRawQuery = queryText;
        this.rawScope = "query";
        this.scriptureState.queryOpen = false;
        if (this.mode !== "split") {
          this.mode = "split";
          this.syncModeChrome();
          this.renderActiveMode();
          return;
        }
        this.renderRawScopeBar();
        this.ensureRawEditor();
        void this.renderScripturePane();
      },
      onApplyMark: readOnly ? undefined : (ref, style, quote) => this.applyMark(ref, style, quote),
      onAddNote: readOnly ? undefined : (ref, text) => this.addNote(ref, text),
      onAddXref: readOnly ? undefined : (fromRef, toRef) => this.addXref(fromRef, toRef),
      onToggleRead: readOnly ? undefined : (chRef) => this.toggleRead(chRef),
      onVerifyLine: readOnly ? undefined : (line) => this.verifyLine(line),
      onDeleteLines: readOnly ? undefined : (start, end) => this.deleteLines(start, end),
    });

    if (seq === this.renderSeq && this.scriptureState.focusVerse === null) {
      this.previewViewEl.scrollTop = prevScroll;
    }
  }

  private async renderLedgerPane(): Promise<void> {
    const engine = this.engine;
    if (!engine) return;
    const seq = ++this.renderSeq;
    const prevScroll = this.previewViewEl.scrollTop;

    this.unloadRenderComponent();
    const comp = new Component();
    comp.load();
    this.renderComponent = comp;

    const readOnly = this.isReadOnly();
    await renderCanonPreview({
      app: this.app,
      engine,
      doc: engine.parse(this.data),
      container: this.sizerEl,
      sourcePath: this.file?.path ?? "",
      fallbackTitle: this.getDisplayText(),
      component: comp,
      navState: this.ledgerState,
      isStale: () => seq !== this.renderSeq,
      onStateChange: () => void this.renderLedgerPane(),
      onVerifyLine: readOnly ? undefined : (line) => this.verifyLine(line),
      onSwitchToSource: readOnly ? undefined : () => this.setViewMode("source"),
    });

    if (seq === this.renderSeq) {
      this.previewViewEl.scrollTop = prevScroll;
    }
  }

  private applyMark(ref: string, style: MarkStyle, quote: string | null): void {
    if (!this.engine || this.isReadOnly()) return;
    const actor = normalizeActorSetting(this.engine, this.host.settings.actor);
    const next = quote
      ? this.engine.applyMutation({
          op: "applyGuiPhraseMark",
          source: this.getViewData(),
          ref,
          style,
          phrase: quote,
          actor,
          tr: "BSB",
          date: todayIso(),
        })
      : this.engine.applyMutation({
          op: "applyGuiMark",
          source: this.getViewData(),
          ref,
          style,
          actor,
          date: todayIso(),
        });
    if (next !== this.getViewData()) this.commitDocumentMutation(next);
  }

  private addNote(ref: string, text: string): void {
    if (!this.engine || this.isReadOnly()) return;
    const lines = text.split(/\r?\n/);
    const stmt =
      lines.length === 1 && !lines[0].includes('"')
        ? `note "${lines[0]}" [date ${todayIso()}]`
        : `note: [date ${todayIso()}]\n${lines.map((l) => `  ${l}`).join("\n")}`;
    const next = this.engine.applyMutation({
      op: "insertIntoRefBlock",
      source: this.getViewData(),
      ref,
      stmt,
    });
    if (next !== this.getViewData()) this.commitDocumentMutation(next);
  }

  private addXref(fromRef: string, toRef: string): void {
    if (!this.engine || this.isReadOnly()) return;
    const actor = normalizeActorSetting(this.engine, this.host.settings.actor);
    const next = this.engine.applyMutation({
      op: "applyGuiXref",
      source: this.getViewData(),
      anchorRef: fromRef,
      targetRef: toRef,
      actor,
      bidirectional: true,
      rel: "see",
      date: todayIso(),
    });
    if (next !== this.getViewData()) this.commitDocumentMutation(next);
  }

  private toggleRead(chapterRef: string): void {
    if (!this.engine || this.isReadOnly()) return;
    const actor = normalizeActorSetting(this.engine, this.host.settings.actor);
    const next = this.engine.applyMutation({
      op: "applyGuiRead",
      source: this.getViewData(),
      ref: chapterRef,
      date: todayIso(),
      actor,
    });
    if (next !== this.getViewData()) this.commitDocumentMutation(next);
  }

  private verifyLine(lineNum: number): void {
    if (!this.engine || this.isReadOnly()) return;
    const verifier = normalizeActorSetting(this.engine, this.host.settings.actor);
    const next = this.engine.applyMutation({
      op: "verifyLine",
      source: this.getViewData(),
      lineNum,
      verifier,
      date: todayIso(),
    });
    if (next !== this.getViewData()) {
      this.commitDocumentMutation(next);
      new Notice(`Verified as ${displayActor(verifier)}.`);
    }
  }

  private pinQueryAsRule(whereExpr: string, style: MarkStyle, queryText: string): void {
    if (!this.engine || this.isReadOnly()) return;
    const actor = normalizeActorSetting(this.engine, this.host.settings.actor);
    const ruleName = whereExpr.replace(/\s+/g, " ").trim().slice(0, 48) || queryText.slice(0, 48);
    const next = this.engine.applyMutation({
      op: "applyRule",
      source: this.getViewData(),
      ruleName,
      whereExpr,
      style,
      actor,
    });
    if (next !== this.getViewData()) {
      this.commitDocumentMutation(next);
      new Notice(`Saved live ${style} rule: "${ruleName}"`);
    }
  }

  private deleteLines(startLine: number, endLine: number): void {
    if (!this.engine || this.isReadOnly()) return;
    const next = this.engine.applyMutation({
      op: "deleteLines",
      source: this.getViewData(),
      startLine,
      endLine,
    });
    if (next !== this.getViewData()) this.commitDocumentMutation(next);
  }
}
