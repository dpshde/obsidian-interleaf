import type { InterleafEngine } from "interleaf";

export type RemoteSyncMode = "off" | "pull" | "two-way";
export type SyncPhase =
  | "disconnected"
  | "connecting"
  | "live"
  | "pulling"
  | "pushing"
  | "reconnecting"
  | "error";

export interface RemoteSyncConfig {
  mode: RemoteSyncMode;
  origin: string;
  vaultPath: string;
  accessToken: string;
  refreshToken: string;
  expiresAt: number | null;
  userId: string;
  userName: string;
  authKind: "oauth" | "pat" | "";
  scopes: string[];
  lastRev: number;
}

export interface RemoteSyncStateSnapshot {
  readonly phase: SyncPhase;
  readonly connected: boolean;
  readonly mode: RemoteSyncMode;
  readonly authKind: "oauth" | "pat" | "";
  readonly canWrite: boolean;
  readonly userName: string;
  readonly rev: number;
  readonly vaultPath: string;
  readonly origin: string;
  readonly lastError: string | null;
  readonly lastSyncedAt: number | null;
}

export interface ReconcileLeafDecision {
  readonly nextLocal: string;
  readonly writeLocal: boolean;
  readonly pushRemote: boolean;
  readonly nextBase: string;
}

export const DEFAULT_REMOTE_ORIGIN = "https://account.route.bible";
export const OBSIDIAN_OAUTH_CLIENT_ID = "interleaf-obsidian";
export const OBSIDIAN_OAUTH_REDIRECT_URI = "obsidian://interleaf-auth";
export const OBSIDIAN_OAUTH_SCOPES = "read leaf:write";

export const DEFAULT_REMOTE_SYNC_CONFIG: RemoteSyncConfig = {
  mode: "off",
  origin: DEFAULT_REMOTE_ORIGIN,
  vaultPath: "study.leaf",
  accessToken: "",
  refreshToken: "",
  expiresAt: null,
  userId: "",
  userName: "",
  authKind: "",
  scopes: [],
  lastRev: 0,
};

export function scopesAllowWrite(scopes: readonly string[]): boolean {
  if (scopes.length === 0) return true;
  return scopes.includes("*") || scopes.includes("leaf:write");
}

export function resolveSyncModeForScopes(
  prevMode: RemoteSyncMode,
  scopes: readonly string[],
): RemoteSyncMode {
  if (!scopesAllowWrite(scopes)) {
    return prevMode === "off" || prevMode === "two-way" ? "pull" : prevMode;
  }
  return prevMode === "off" ? "two-way" : prevMode;
}

export function formatAuthKindLabel(authKind: "oauth" | "pat" | "", canWrite: boolean): string {
  if (authKind === "oauth") return "route.bible OAuth";
  if (authKind === "pat") return canWrite ? "API key" : "API key (read-only)";
  return "";
}

export function isReadOnlySyncedFile(
  filePath: string | null | undefined,
  snap: Pick<RemoteSyncStateSnapshot, "connected" | "mode" | "canWrite" | "vaultPath">,
): boolean {
  if (!filePath || !snap.connected || snap.mode === "off") return false;
  if (snap.mode !== "pull" && snap.canWrite) return false;
  return normalizeSyncedVaultPath(filePath) === normalizeSyncedVaultPath(snap.vaultPath);
}

export function nextDuplicateLeafPath(
  sourcePath: string | null | undefined,
  exists: (candidate: string) => boolean,
): string {
  const normalized = normalizeSyncedVaultPath(sourcePath);
  const slash = normalized.lastIndexOf("/");
  const prefix = slash >= 0 ? normalized.slice(0, slash + 1) : "";
  const fileName = slash >= 0 ? normalized.slice(slash + 1) : normalized;
  const stem = fileName.replace(/\.leaf$/i, "") || "study";
  let candidate = `${prefix}${stem} (copy).leaf`;
  for (let i = 2; exists(candidate); i++) {
    candidate = `${prefix}${stem} (copy ${i}).leaf`;
  }
  return candidate;
}

export function normalizeLineEndings(text: string): string {
  return text.replace(/\r\n/g, "\n").trim();
}

export function normalizeRemoteOrigin(raw: string | null | undefined): string {
  const trimmed = (raw ?? "").trim().replace(/\/+$/, "");
  if (!trimmed) return DEFAULT_REMOTE_ORIGIN;
  return /^https?:\/\//i.test(trimmed) ? trimmed : `https://${trimmed}`;
}

export function normalizeSyncedVaultPath(raw: string | null | undefined): string {
  const trimmed = (raw ?? "")
    .trim()
    .replace(/\\/g, "/")
    .replace(/\/+/g, "/")
    .replace(/^\/+|\/+$/g, "");
  if (!trimmed) return "study.leaf";
  return trimmed.toLowerCase().endsWith(".leaf") ? trimmed : `${trimmed}.leaf`;
}

export function normalizeRemoteSyncConfig(raw: unknown): RemoteSyncConfig {
  if (!raw || typeof raw !== "object") return { ...DEFAULT_REMOTE_SYNC_CONFIG };
  const rec = raw as Record<string, unknown>;
  const mode: RemoteSyncMode =
    rec.mode === "pull" || rec.mode === "two-way" || rec.mode === "off" ? rec.mode : "off";
  const authKind = rec.authKind === "oauth" || rec.authKind === "pat" ? rec.authKind : "";
  const scopes = Array.isArray(rec.scopes)
    ? rec.scopes.filter((s): s is string => typeof s === "string" && s.trim().length > 0)
    : [];
  return {
    mode,
    origin: normalizeRemoteOrigin(typeof rec.origin === "string" ? rec.origin : DEFAULT_REMOTE_ORIGIN),
    vaultPath: normalizeSyncedVaultPath(typeof rec.vaultPath === "string" ? rec.vaultPath : "study.leaf"),
    accessToken: typeof rec.accessToken === "string" ? rec.accessToken.trim() : "",
    refreshToken: typeof rec.refreshToken === "string" ? rec.refreshToken.trim() : "",
    expiresAt: typeof rec.expiresAt === "number" && Number.isFinite(rec.expiresAt) ? rec.expiresAt : null,
    userId: typeof rec.userId === "string" ? rec.userId.trim() : "",
    userName: typeof rec.userName === "string" ? rec.userName.trim() : "",
    authKind,
    scopes,
    lastRev: typeof rec.lastRev === "number" && Number.isFinite(rec.lastRev) ? rec.lastRev : 0,
  };
}

export function parseEtagRev(etag: string | null): number {
  if (!etag) return 0;
  const m = /^(?:W\/)?"?(\d+)"?$/.exec(etag.trim());
  const n = m ? Number(m[1]) : 0;
  return Number.isSafeInteger(n) && n >= 0 ? n : 0;
}

export function buildObsidianAuthorizeUrl(origin: string, challenge: string, state: string): string {
  const u = new URL("/oauth/authorize", normalizeRemoteOrigin(origin));
  u.searchParams.set("client_id", OBSIDIAN_OAUTH_CLIENT_ID);
  u.searchParams.set("redirect_uri", OBSIDIAN_OAUTH_REDIRECT_URI);
  u.searchParams.set("response_type", "code");
  u.searchParams.set("scope", OBSIDIAN_OAUTH_SCOPES);
  u.searchParams.set("code_challenge", challenge);
  u.searchParams.set("code_challenge_method", "S256");
  u.searchParams.set("state", state);
  return u.toString();
}

/**
 * Pure reconciliation step backed by single-source Rust WASM (`engine.mergeForSync`).
 * - `"pull"` mirrors remote DO state without pushing.
 * - `"two-way"` fast-forwards untouched local files and 3-way merges diverged edits.
 */
export function reconcileRemoteLeafText(
  engine: InterleafEngine,
  params: {
    readonly mode: RemoteSyncMode;
    readonly localSource: string | null;
    readonly remoteSource: string;
    readonly baseSource: string | null;
  },
): ReconcileLeafDecision {
  const { mode, localSource, remoteSource, baseSource } = params;
  const remoteNorm = normalizeLineEndings(remoteSource);

  if (localSource === null || normalizeLineEndings(localSource).length === 0) {
    return {
      nextLocal: remoteSource,
      writeLocal: localSource === null || normalizeLineEndings(localSource) !== remoteNorm,
      pushRemote: false,
      nextBase: remoteSource,
    };
  }

  const localNorm = normalizeLineEndings(localSource);
  if (mode === "pull") {
    return { nextLocal: remoteSource, writeLocal: localNorm !== remoteNorm, pushRemote: false, nextBase: remoteSource };
  }
  if (localNorm === remoteNorm) {
    return { nextLocal: localSource, writeLocal: false, pushRemote: false, nextBase: remoteSource };
  }
  if (baseSource !== null && localNorm === normalizeLineEndings(baseSource)) {
    return { nextLocal: remoteSource, writeLocal: true, pushRemote: false, nextBase: remoteSource };
  }

  const mergedText = engine.mergeForSync(localSource, remoteSource, baseSource).merged;
  const mergedNorm = normalizeLineEndings(mergedText);
  return {
    nextLocal: mergedText,
    writeLocal: mergedNorm !== localNorm,
    pushRemote: mergedNorm !== remoteNorm,
    nextBase: remoteSource,
  };
}
