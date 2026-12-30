import type {
  BookMeta,
  InterleafEngine,
  MarkArtifact,
  MarkStyle,
  NoteArtifact,
  ParsedDocument,
  ReadArtifact,
  XrefArtifact,
} from "interleaf";
import { isAiProposed } from "./engine.js";

/**
 * Lazy-loaded, 100% offline CC0 Berean Standard Bible (BSB) full-canon USFM pack
 * (66 Protestant books, 1,189 chapters, 31,086 verses with true `\s1`, `\s2`, `\ms`,
 * `\d`/`\qa`, `\p`, `\q1`/`\q2`/`\qr`, `\b`, and `\li1`/`\li2` structure).
 *
 * Injected at build time as `__INTERLEAF_BSB_USFM_GZ_B64__` by `editors/obsidian/build.mjs`
 * and decompressed on demand (~20 ms once per session, 0 ms at Obsidian startup).
 */

declare const __INTERLEAF_BSB_USFM_GZ_B64__: string;

export type BsbBlockKind =
  | "major"
  | "heading"
  | "subheading"
  | "superscription"
  | "blank"
  | "para"
  | "q1"
  | "q2"
  | "qr"
  | "l1"
  | "l2";

export interface BsbSegment {
  readonly verse: number | null;
  readonly continuation: boolean;
  readonly ref: string | null;
  readonly text: string;
}

export interface BsbBlock {
  readonly kind: BsbBlockKind;
  readonly text?: string;
  readonly verse?: number | null;
  readonly segments?: readonly BsbSegment[];
}

export interface BsbChapter {
  readonly book: string;
  readonly chapter: number;
  readonly key: string;
  readonly blocks: readonly BsbBlock[];
  readonly verseTexts: ReadonlyMap<number, string>;
}

export interface BsbCorpus {
  readonly chapterCount: number;
  readonly verseCount: number;
  hasChapter(book: string, chapter: number): boolean;
  getChapter(book: string, chapter: number): BsbChapter | null;
  getVerseText(book: string, chapter: number, verse: number): string | null;
  toWasmCorpusTsv(): string;
}

function parseChapterLines(book: string, chapter: number, key: string, rawLines: readonly string[]): BsbChapter {
  const blocks: BsbBlock[] = [];
  const verseParts = new Map<number, string[]>();

  const appendVerseText = (v: number, txt: string): void => {
    const arr = verseParts.get(v);
    if (arr) arr.push(txt);
    else verseParts.set(v, [txt]);
  };

  for (const line of rawLines) {
    if (line === "B") {
      blocks.push({ kind: "blank" });
      continue;
    }
    const tab = line.indexOf("\t");
    if (tab <= 0) continue;
    const tag = line.slice(0, tab);
    const rest = line.slice(tab + 1);

    if (tag === "M") {
      blocks.push({ kind: "major", text: rest });
    } else if (tag === "H") {
      blocks.push({ kind: "heading", text: rest });
    } else if (tag === "h") {
      blocks.push({ kind: "subheading", text: rest });
    } else if (tag === "D") {
      const tab2 = rest.indexOf("\t");
      const vStr = tab2 >= 0 ? rest.slice(0, tab2) : "";
      const txt = tab2 >= 0 ? rest.slice(tab2 + 1) : rest;
      const vNum = vStr ? Number.parseInt(vStr, 10) : null;
      const verse = vNum !== null && Number.isFinite(vNum) ? vNum : null;
      blocks.push({ kind: "superscription", verse, text: txt });
      if (verse !== null && txt) appendVerseText(verse, txt);
    } else {
      const kind: BsbBlockKind =
        tag === "Q1"
          ? "q1"
          : tag === "Q2"
            ? "q2"
            : tag === "QR"
              ? "qr"
              : tag === "L1"
                ? "l1"
                : tag === "L2"
                  ? "l2"
                  : "para";
      const parts = rest.split("\t");
      const segments: BsbSegment[] = [];
      for (let i = 0; i + 1 < parts.length; i += 2) {
        const tok = parts[i];
        const text = parts[i + 1];
        if (!text) continue;
        const continuation = tok.startsWith("~");
        const rawNum = continuation ? tok.slice(1) : tok;
        const parsedNum = rawNum ? Number.parseInt(rawNum, 10) : Number.NaN;
        const verse = Number.isFinite(parsedNum) && parsedNum > 0 ? parsedNum : null;
        const ref = verse !== null ? `${book}.${chapter}.${verse}` : null;
        segments.push({ verse, continuation, ref, text });
        if (verse !== null) appendVerseText(verse, text);
      }
      if (segments.length > 0) {
        blocks.push({ kind, segments });
      }
    }
  }

  const verseTexts = new Map<number, string>();
  for (const [v, parts] of verseParts) {
    verseTexts.set(v, parts.join(" "));
  }
  return { book, chapter, key, blocks, verseTexts };
}

export function parseBsbUsfmText(raw: string): BsbCorpus {
  const rawByChapter = new Map<string, string[]>();
  const parsedCache = new Map<string, BsbChapter>();
  let curLines: string[] | null = null;
  let verseCount = 0;

  let start = 0;
  const len = raw.length;
  while (start < len) {
    let end = raw.indexOf("\n", start);
    if (end < 0) end = len;
    const line = raw.slice(start, end);
    start = end + 1;
    if (!line) continue;
    if (line.startsWith("C\t")) {
      const key = line.slice(2);
      curLines = [];
      rawByChapter.set(key, curLines);
    } else if (curLines) {
      curLines.push(line);
    }
  }

  const getChapter = (book: string, chapter: number): BsbChapter | null => {
    const key = `${book.toUpperCase()}.${chapter}`;
    const cached = parsedCache.get(key);
    if (cached) return cached;
    const lines = rawByChapter.get(key);
    if (!lines) return null;
    const parsed = parseChapterLines(book.toUpperCase(), chapter, key, lines);
    parsedCache.set(key, parsed);
    return parsed;
  };

  let tsvCache: string | null = null;
  const toWasmCorpusTsv = (): string => {
    if (tsvCache !== null) return tsvCache;
    const rows: string[] = [];
    for (const key of rawByChapter.keys()) {
      const dot = key.indexOf(".");
      if (dot <= 0) continue;
      const book = key.slice(0, dot);
      const chapter = Number.parseInt(key.slice(dot + 1), 10);
      const ch = getChapter(book, chapter);
      if (!ch) continue;
      for (const [v, text] of ch.verseTexts) {
        rows.push(`${book}.${chapter}.${v}\t${text}`);
      }
    }
    verseCount = rows.length;
    tsvCache = rows.join("\n");
    return tsvCache;
  };

  // Count approximate verses quickly if needed; exact count populated when corpus TSV built
  verseCount = 31086;

  return {
    chapterCount: rawByChapter.size,
    get verseCount() {
      return verseCount;
    },
    hasChapter(book: string, chapter: number): boolean {
      return rawByChapter.has(`${book.toUpperCase()}.${chapter}`);
    },
    getChapter,
    getVerseText(book: string, chapter: number, verse: number): string | null {
      return getChapter(book, chapter)?.verseTexts.get(verse) ?? null;
    },
    toWasmCorpusTsv,
  };
}

let corpusPromise: Promise<BsbCorpus> | null = null;

export function loadBsbCorpus(): Promise<BsbCorpus> {
  if (!corpusPromise) {
    corpusPromise = (async () => {
      const b64 = typeof __INTERLEAF_BSB_USFM_GZ_B64__ === "string" ? __INTERLEAF_BSB_USFM_GZ_B64__ : "";
      if (!b64) {
        throw new Error("Embedded BSB USFM Scripture pack is missing from this build.");
      }
      const bin = atob(b64);
      const gz = new Uint8Array(bin.length);
      for (let i = 0; i < bin.length; i++) gz[i] = bin.charCodeAt(i);
      if (typeof DecompressionStream !== "function") {
        throw new Error("DecompressionStream is unavailable in this Obsidian runtime.");
      }
      const stream = new Blob([gz]).stream().pipeThrough(new DecompressionStream("gzip"));
      const text = await new Response(stream).text();
      return parseBsbUsfmText(text);
    })().catch((err) => {
      corpusPromise = null;
      throw err;
    });
  }
  return corpusPromise;
}

export interface VerseAnnotations {
  readonly wholeMarks: MarkArtifact[];
  readonly phraseMarks: MarkArtifact[];
  readonly notes: NoteArtifact[];
  readonly xrefs: XrefArtifact[];
}

export interface ChapterAnnotationIndex {
  readonly chapterMarks: MarkArtifact[];
  readonly chapterNotes: NoteArtifact[];
  readonly chapterXrefs: XrefArtifact[];
  readonly chapterReads: ReadArtifact[];
  readonly byVerse: ReadonlyMap<number, VerseAnnotations>;
  readonly annotatedBooks: ReadonlySet<string>;
  readonly annotatedChapters: ReadonlySet<string>;
  readonly readChapters: ReadonlySet<string>;
}

export interface TextHighlightRun {
  readonly text: string;
  readonly style: MarkStyle | null;
  readonly aiProposed: boolean;
}

export function stepChapter(
  catalog: readonly BookMeta[],
  book: string,
  chapter: number,
  delta: -1 | 1,
): { readonly book: string; readonly chapter: number } | null {
  const protestant = catalog.filter((b) => b.testament !== "DC");
  const idx = protestant.findIndex((b) => b.code === book);
  if (idx < 0) return null;
  const cur = protestant[idx];
  const nextCh = chapter + delta;
  if (nextCh >= 1 && nextCh <= cur.chapters) {
    return { book: cur.code, chapter: nextCh };
  }
  const nextBookIdx = idx + delta;
  if (nextBookIdx < 0 || nextBookIdx >= protestant.length) return null;
  const nextBook = protestant[nextBookIdx];
  return {
    book: nextBook.code,
    chapter: delta > 0 ? 1 : nextBook.chapters,
  };
}

export function computePhraseHighlightRuns(
  text: string,
  phraseMarks: readonly MarkArtifact[],
  engine: InterleafEngine,
): TextHighlightRun[] {
  if (!text || phraseMarks.length === 0) {
    return text ? [{ text, style: null, aiProposed: false }] : [];
  }
  const hits: { start: number; end: number; style: MarkStyle; aiProposed: boolean }[] = [];
  for (const m of phraseMarks) {
    if (!m.quote) continue;
    const spans = engine.findPhraseSpans(text, m.quote, true);
    for (const sp of spans) {
      if (sp.end > sp.start && sp.start >= 0 && sp.end <= text.length) {
        hits.push({
          start: sp.start,
          end: sp.end,
          style: m.style,
          aiProposed: isAiProposed(m.blame),
        });
      }
    }
  }
  if (hits.length === 0) return [{ text, style: null, aiProposed: false }];

  hits.sort((a, b) => a.start - b.start || b.end - a.end);
  const runs: TextHighlightRun[] = [];
  let cursor = 0;
  for (const h of hits) {
    const from = Math.max(cursor, h.start);
    if (from >= h.end) continue;
    if (from > cursor) {
      runs.push({ text: text.slice(cursor, from), style: null, aiProposed: false });
    }
    runs.push({ text: text.slice(from, h.end), style: h.style, aiProposed: h.aiProposed });
    cursor = h.end;
  }
  if (cursor < text.length) {
    runs.push({ text: text.slice(cursor), style: null, aiProposed: false });
  }
  return runs;
}

export function buildChapterAnnotationIndex(
  engine: InterleafEngine,
  doc: ParsedDocument,
  book: string,
  chapter: number,
  ruleMarks: readonly MarkArtifact[] = [],
): ChapterAnnotationIndex {
  const chapterKey = `${book}.${chapter}`;
  const chapterMarks: MarkArtifact[] = [];
  const chapterNotes: NoteArtifact[] = [];
  const chapterXrefs: XrefArtifact[] = [];
  const chapterReads: ReadArtifact[] = [];
  const byVerse = new Map<number, VerseAnnotations>();
  const annotatedBooks = new Set<string>();
  const annotatedChapters = new Set<string>();
  const readChapters = new Set<string>();

  const ensureVerse = (v: number): VerseAnnotations => {
    let bucket = byVerse.get(v);
    if (!bucket) {
      bucket = { wholeMarks: [], phraseMarks: [], notes: [], xrefs: [] };
      byVerse.set(v, bucket);
    }
    return bucket;
  };

  const recordLocation = (rawRef: string, isRead: boolean): void => {
    const p = engine.parseRef(rawRef);
    if (!p) return;
    annotatedBooks.add(p.book);
    if (p.chapter !== null) {
      const key = `${p.book}.${p.chapter}`;
      annotatedChapters.add(key);
      if (isRead) readChapters.add(key);
    }
  };

  const attachMark = (m: MarkArtifact): void => {
    recordLocation(m.ref, false);
    if (!engine.refInScope(m.ref, chapterKey)) return;
    const p = engine.parseRef(m.ref);
    if (!p) return;
    if (p.verseStart === null && (p.endChapter === null || p.endChapter === p.chapter)) {
      chapterMarks.push(m);
      return;
    }
    for (const vRef of engine.expandRef(m.ref)) {
      if (!vRef.startsWith(`${chapterKey}.`)) continue;
      const vNum = Number.parseInt(vRef.slice(chapterKey.length + 1), 10);
      if (!Number.isFinite(vNum)) continue;
      const bucket = ensureVerse(vNum);
      if (m.quote) bucket.phraseMarks.push(m);
      else bucket.wholeMarks.push(m);
    }
  };

  for (const a of doc.artifacts) {
    if (a.kind === "mark") {
      attachMark(a);
    } else if (a.kind === "read") {
      recordLocation(a.ref, true);
      if (engine.refInScope(a.ref, chapterKey)) chapterReads.push(a);
    } else if (a.kind === "note") {
      recordLocation(a.ref, false);
      if (!engine.refInScope(a.ref, chapterKey)) continue;
      const p = engine.parseRef(a.ref);
      if (!p) continue;
      if (p.verseStart === null) {
        chapterNotes.push(a);
      } else {
        const anchorV = p.chapter === chapter ? p.verseStart : 1;
        ensureVerse(anchorV).notes.push(a);
      }
    } else if (a.kind === "xref") {
      if (a.id.startsWith("chain:")) continue;
      recordLocation(a.from, false);
      if (!engine.refInScope(a.from, chapterKey)) continue;
      const p = engine.parseRef(a.from);
      if (!p) continue;
      if (p.verseStart === null) {
        chapterXrefs.push(a);
      } else {
        const anchorV = p.chapter === chapter ? p.verseStart : 1;
        ensureVerse(anchorV).xrefs.push(a);
      }
    }
  }

  for (const rm of ruleMarks) {
    attachMark(rm);
  }

  return {
    chapterMarks,
    chapterNotes,
    chapterXrefs,
    chapterReads,
    byVerse,
    annotatedBooks,
    annotatedChapters,
    readChapters,
  };
}

export interface ExtractedChapterSlice {
  readonly text: string;
  readonly blockCount: number;
}

/**
 * Unwraps the JSON `{ text, lineMap, blockCount }` payload returned by Rust WASM
 * `applyMutation({ op: "extractScopedScript", ... })` for chapter or query scopes.
 */
export function extractScopedLeafSlice(
  engine: InterleafEngine,
  source: string,
  scopeKind: "chapter" | "query",
  scopeRef: string,
): ExtractedChapterSlice {
  try {
    const raw = engine.applyMutation({
      op: "extractScopedScript",
      source,
      scopeKind,
      scopeRef,
      activeTranslation: "BSB",
      includeHeader: false,
    });
    const parsed = JSON.parse(raw) as { text?: unknown; blockCount?: unknown };
    return {
      text: typeof parsed.text === "string" ? parsed.text : "",
      blockCount: typeof parsed.blockCount === "number" ? parsed.blockCount : 0,
    };
  } catch {
    return { text: "", blockCount: 0 };
  }
}

export function extractChapterLeafSlice(
  engine: InterleafEngine,
  source: string,
  chapterRef: string,
): ExtractedChapterSlice {
  return extractScopedLeafSlice(engine, source, "chapter", chapterRef);
}
