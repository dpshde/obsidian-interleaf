import type {
  IntelliSenseItem,
  InterleafEngine,
  MarkStyle,
  ParsedDocument,
} from "interleaf";

export const QUERY_TARGETS = [
  "verses",
  "notes",
  "marks",
  "xrefs",
  "reads",
  "chapters",
  "artifacts",
  "chains",
  "drafts",
] as const;

export const QUERY_GROUP_FIELDS = ["book", "chapter", "by", "rel", "tag", "style", "plan", "date"] as const;

export const QUERY_MARK_STYLES: readonly MarkStyle[] = [
  "gold",
  "blue",
  "green",
  "pink",
  "purple",
  "orange",
  "underline",
];

export interface DocQueryMeta {
  readonly tags: readonly string[];
  readonly actors: readonly string[];
  readonly plans: readonly string[];
}

export interface QueryFilterOption {
  readonly category: "Target" | "Filter" | "Style" | "Tag" | "Passage" | "Group";
  readonly label: string;
  readonly detail: string;
  readonly kind: "target" | "clause" | "group";
  readonly value: string;
  readonly defaultTarget?: string;
}

/**
 * Extracts unique `#tags`, `by` actors, and reading plans from the parsed `.leaf`
 * document to feed directly into single-source Rust Query IntelliSense & `guideQuery`.
 */
export function extractDocQueryMeta(doc: ParsedDocument): DocQueryMeta {
  const tags = new Set<string>();
  const actors = new Set<string>();
  const plans = new Set<string>();

  if (doc.header.by) actors.add(doc.header.by);
  for (const a of doc.artifacts) {
    if (a.blame?.by) actors.add(a.blame.by);
    if (a.kind === "mark" || a.kind === "note") {
      for (const t of a.tags) tags.add(t);
    } else if (a.kind === "read" && a.plan) {
      plans.add(a.plan);
    }
  }
  for (const r of doc.rules) {
    if (r.blame?.by) actors.add(r.blame.by);
    for (const t of [...r.tags, ...r.applyTags]) tags.add(t);
  }
  for (const c of doc.chains) {
    if (c.blame?.by) actors.add(c.blame.by);
  }

  return {
    tags: [...tags].sort((a, b) => a.localeCompare(b)),
    actors: [...actors].sort((a, b) => a.localeCompare(b)),
    plans: [...plans].sort((a, b) => a.localeCompare(b)),
  };
}

/**
 * Applies a single-source Rust `IntelliSenseItem` to the current query string and
 * computes the next caret position (placing the caret inside empty `""` quotes if inserted).
 */
export function applyQueryCompletion(
  text: string,
  item: Pick<IntelliSenseItem, "replaceStart" | "replaceEnd" | "insertText" | "caretOffset">,
): { readonly text: string; readonly cursor: number } {
  const len = text.length;
  const from = Math.max(0, Math.min(len, item.replaceStart));
  const to = Math.max(from, Math.min(len, item.replaceEnd));
  const next = text.slice(0, from) + item.insertText + text.slice(to);
  let cursor =
    typeof item.caretOffset === "number" && Number.isFinite(item.caretOffset)
      ? Math.max(0, Math.min(next.length, item.caretOffset))
      : from + item.insertText.length;
  if (item.insertText.endsWith('""') && cursor === from + item.insertText.length) {
    cursor -= 1;
  }
  return { text: next, cursor };
}

function rebuildStructuredQuery(parts: {
  readonly target: string;
  readonly clauses: readonly string[];
  readonly groupBy: string | null;
  readonly orderBy: { readonly field: string; readonly direction: "asc" | "desc" } | null;
  readonly limit: number | null;
}): string {
  const segments: string[] = [parts.target];
  if (parts.clauses.length > 0) {
    segments.push(`where ${parts.clauses.join(" and ")}`);
  }
  if (parts.groupBy) {
    segments.push(`group by ${parts.groupBy}`);
  }
  if (parts.orderBy) {
    segments.push(`order by ${parts.orderBy.field} ${parts.orderBy.direction}`);
  }
  if (parts.limit !== null) {
    segments.push(`limit ${parts.limit}`);
  }
  return segments.join(" ");
}

export function setQueryTarget(
  engine: InterleafEngine,
  rawQuery: string,
  nextTarget: string,
): string {
  const trimmed = rawQuery.trim();
  const lifted = trimmed ? (engine.liftQuery(trimmed) ?? trimmed) : "";
  const parts = lifted ? engine.parseQueryParts(lifted) : null;
  if (!parts || !parts.isStructured) return nextTarget;
  return rebuildStructuredQuery({
    target: nextTarget,
    clauses: parts.clauses,
    groupBy: parts.groupBy,
    orderBy: parts.orderBy,
    limit: parts.limit,
  });
}

export function toggleQueryClause(
  engine: InterleafEngine,
  rawQuery: string,
  clause: string,
  defaultTarget = "artifacts",
): string {
  const cleanClause = clause.trim();
  if (!cleanClause) return rawQuery;
  const trimmed = rawQuery.trim();
  const lifted = trimmed ? (engine.liftQuery(trimmed) ?? trimmed) : "";
  const parts = lifted ? engine.parseQueryParts(lifted) : null;
  const lowerTarget = cleanClause.toLowerCase();

  if (!parts || !parts.isStructured) {
    return `${defaultTarget} where ${cleanClause}`;
  }

  const existingIdx = parts.clauses.findIndex((c) => c.trim().toLowerCase() === lowerTarget);
  const nextClauses =
    existingIdx >= 0
      ? parts.clauses.filter((_, idx) => idx !== existingIdx)
      : [...parts.clauses, cleanClause];

  return rebuildStructuredQuery({
    target: parts.target,
    clauses: nextClauses,
    groupBy: parts.groupBy,
    orderBy: parts.orderBy,
    limit: parts.limit,
  });
}

export function setQueryGroupBy(
  engine: InterleafEngine,
  rawQuery: string,
  groupBy: string | null,
  defaultTarget = "artifacts",
): string {
  const trimmed = rawQuery.trim();
  const lifted = trimmed ? (engine.liftQuery(trimmed) ?? trimmed) : "";
  const parts = lifted ? engine.parseQueryParts(lifted) : null;
  if (!parts || !parts.isStructured) {
    return groupBy ? `${defaultTarget} group by ${groupBy}` : trimmed;
  }
  return rebuildStructuredQuery({
    target: parts.target,
    clauses: parts.clauses,
    groupBy: groupBy && parts.groupBy === groupBy ? null : groupBy,
    orderBy: parts.orderBy,
    limit: parts.limit,
  });
}

/**
 * Builds searchable filter options for the visual Query Creator using single-source
 * Rust `booksCatalog()` plus tags/actors present in the open `.leaf` file.
 */
export function buildQueryFilterOptions(
  engine: InterleafEngine,
  search: string,
  doc: ParsedDocument,
  activeActor: string,
): QueryFilterOption[] {
  const q = search.trim().toLowerCase();
  const meta = extractDocQueryMeta(doc);
  const all: QueryFilterOption[] = [
    // Common study filters (canonical `.leaf` query syntax matching Web Omnibox)
    { category: "Filter", label: "AI proposed", detail: "by = ai:* and verified = none", kind: "clause", value: "by = ai:* and verified = none", defaultTarget: "artifacts" },
    { category: "Filter", label: "Trusted / verified", detail: "trusted = true", kind: "clause", value: "trusted = true", defaultTarget: "artifacts" },
    { category: "Filter", label: "By me", detail: `by = ${activeActor}`, kind: "clause", value: `by = ${activeActor}`, defaultTarget: "artifacts" },
    { category: "Filter", label: "Has note", detail: "has note", kind: "clause", value: "has note", defaultTarget: "verses" },
    { category: "Filter", label: "Has highlight", detail: "has mark", kind: "clause", value: "has mark", defaultTarget: "verses" },
    { category: "Filter", label: "Has cross-ref", detail: "has xref", kind: "clause", value: "has xref", defaultTarget: "verses" },
    { category: "Filter", label: "Has question", detail: "has question", kind: "clause", value: "has question", defaultTarget: "notes" },
    { category: "Filter", label: "Unread chapters", detail: "has no read", kind: "clause", value: "has no read", defaultTarget: "chapters" },
    { category: "Filter", label: "NT → OT links", detail: "NT -> OT", kind: "clause", value: "NT -> OT", defaultTarget: "xrefs" },
    { category: "Filter", label: "OT → NT links", detail: "OT -> NT", kind: "clause", value: "OT -> NT", defaultTarget: "xrefs" },
    // Targets
    ...QUERY_TARGETS.map((t): QueryFilterOption => ({
      category: "Target",
      label: t,
      detail: `Query ${t}`,
      kind: "target",
      value: t,
    })),
    // Highlight styles
    ...QUERY_MARK_STYLES.map((st): QueryFilterOption => ({
      category: "Style",
      label: `style = ${st}`,
      detail: `Highlights styled ${st}`,
      kind: "clause",
      value: `style = ${st}`,
      defaultTarget: "marks",
    })),
    // Document tags
    ...meta.tags.map((tag): QueryFilterOption => ({
      category: "Tag",
      label: tag,
      detail: `tag = ${tag}`,
      kind: "clause",
      value: `tag = ${tag}`,
      defaultTarget: "artifacts",
    })),
    // Testament & section scopes
    { category: "Passage", label: "Old Testament", detail: "ref in OT", kind: "clause", value: "ref in OT", defaultTarget: "verses" },
    { category: "Passage", label: "New Testament", detail: "ref in NT", kind: "clause", value: "ref in NT", defaultTarget: "verses" },
    ...(["Torah", "Wisdom", "Prophets", "Gospels", "Epistles"] as const).map(
      (sec): QueryFilterOption => ({
        category: "Passage",
        label: sec,
        detail: `ref in ${sec}`,
        kind: "clause",
        value: `ref in ${sec}`,
        defaultTarget: "verses",
      }),
    ),
    // All 66 Protestant books from Rust booksCatalog()
    ...engine
      .booksCatalog()
      .filter((b) => b.testament !== "DC")
      .map(
        (b): QueryFilterOption => ({
          category: "Passage",
          label: b.name,
          detail: `ref in ${b.code}`,
          kind: "clause",
          value: `ref in ${b.code}`,
          defaultTarget: "verses",
        }),
      ),
    // Grouping
    ...QUERY_GROUP_FIELDS.map(
      (g): QueryFilterOption => ({
        category: "Group",
        label: `group by ${g}`,
        detail: `Group matches by ${g}`,
        kind: "group",
        value: g,
      }),
    ),
  ];

  if (!q) {
    // Show concise curated starter set when search is empty (all 66 books appear as you type!)
    return all.filter(
      (opt) =>
        opt.category === "Filter" ||
        opt.category === "Style" ||
        opt.category === "Tag" ||
        opt.category === "Group" ||
        (opt.category === "Passage" &&
          (opt.value === "ref in OT" ||
            opt.value === "ref in NT" ||
            opt.value === "ref in Torah" ||
            opt.value === "ref in Wisdom" ||
            opt.value === "ref in Prophets" ||
            opt.value === "ref in Gospels" ||
            opt.value === "ref in Epistles")),
    ).slice(0, 28);
  }

  return all
    .filter(
      (opt) =>
        opt.label.toLowerCase().includes(q) ||
        opt.detail.toLowerCase().includes(q) ||
        opt.value.toLowerCase().includes(q) ||
        opt.category.toLowerCase().includes(q),
    )
    .slice(0, 20);
}
