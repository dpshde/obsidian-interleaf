import {
  App,
  Notice,
  PluginSettingTab,
  Setting,
  type Plugin,
  type SettingDefinitionItem,
} from "obsidian";
import type { InterleafEngine } from "interleaf";
import { displayActor, normalizeActorSetting } from "./engine.js";
import {
  DEFAULT_REMOTE_ORIGIN,
  DEFAULT_REMOTE_SYNC_CONFIG,
  formatAuthKindLabel,
  normalizeRemoteOrigin,
  normalizeRemoteSyncConfig,
  normalizeSyncedVaultPath,
  scopesAllowWrite,
  type RemoteSyncConfig,
  type RemoteSyncMode,
  type RemoteSyncStateSnapshot,
} from "./remote-sync-core.js";

export type LeafViewMode = "split" | "reading" | "ledger" | "source";

export interface InterleafSettings {
  actor: string;
  defaultViewMode: LeafViewMode;
  remoteSync: RemoteSyncConfig;
}

export const DEFAULT_SETTINGS: InterleafSettings = {
  actor: "human:reader",
  defaultViewMode: "split",
  remoteSync: { ...DEFAULT_REMOTE_SYNC_CONFIG },
};

const COPY = {
  authorName: "Author",
  authorDesc: "Name stamped on new .leaf files and verified AI notes.",
  authorPlaceholder: "Dylan Shade",
  defaultViewName: "Default view",
  defaultViewDesc: "How .leaf files open (Dual view falls back to Scripture reader on narrow panes).",
  defaultViewOptions: {
    split: "Dual view (Scripture + .leaf)",
    reading: "Scripture reader",
    ledger: "Annotation ledger",
    source: "Source mode",
  },
  syncHeading: "Remote sync",
  accountNameDisconnected: "route.bible",
  accountNameConnected: "Account",
  accountDescDisconnected: "Sign in with route.bible for two-way live sync.",
  patName: "API key",
  patDesc:
    "Paste an API key from Interleaf (Sync → Integrations) or account.route.bible. Read keys stay read-only; Write keys sync two-way.",
  patPlaceholder: "API key",
  syncModeName: "Sync mode",
  syncModeDescWritable:
    "Two-way merges edits across devices. Pull only keeps this file read-only so it never drifts.",
  syncModeDescReadOnly:
    "Read-only API key — use a Write key or sign in with route.bible for two-way sync.",
  vaultPathName: "Synced .leaf file",
  vaultPathDesc: "Vault file kept in sync with route.bible (e.g. study.leaf).",
  advancedHeading: "Advanced",
  originName: "Sync server",
  originDesc: "Leave blank unless you self-host Interleaf.",
} as const;

export interface InterleafSettingsHost extends Plugin {
  settings: InterleafSettings;
  ensureEngine(): Promise<InterleafEngine>;
  saveSettings(): Promise<void>;
  getRemoteSyncState(): RemoteSyncStateSnapshot;
  subscribeRemoteSync(fn: (snap: RemoteSyncStateSnapshot) => void): () => void;
  startRemoteOAuthSignIn(): Promise<void>;
  connectRemoteWithToken(
    token: string,
  ): Promise<{ ok: boolean; mode?: RemoteSyncMode; canWrite?: boolean; error?: string }>;
  signOutRemote(): Promise<void>;
  pullRemoteLeaf(): Promise<void>;
  syncRemoteLeaf(): Promise<void>;
  openSyncedLeafFile(): Promise<void>;
  restartRemoteSync(): void;
  clearRemoteSyncBase(): Promise<void>;
}

export function mergeSettings(raw: unknown): InterleafSettings {
  if (!raw || typeof raw !== "object") {
    return { ...DEFAULT_SETTINGS, remoteSync: { ...DEFAULT_REMOTE_SYNC_CONFIG } };
  }
  const rec = raw as Record<string, unknown>;
  const mode = rec.defaultViewMode;
  const defaultViewMode: LeafViewMode =
    mode === "source" || mode === "raw"
      ? "source"
      : mode === "reading"
        ? "reading"
        : mode === "ledger"
          ? "ledger"
          : "split";
  return {
    actor: typeof rec.actor === "string" && rec.actor.trim() ? rec.actor.trim() : DEFAULT_SETTINGS.actor,
    defaultViewMode,
    remoteSync: normalizeRemoteSyncConfig(rec.remoteSync),
  };
}

export function formatActorInputValue(actor: string): string {
  const trimmed = actor.trim();
  if (!trimmed || trimmed === DEFAULT_SETTINGS.actor) return "";
  return displayActor(trimmed);
}

export function formatOriginInputValue(origin: string): string {
  const normalized = normalizeRemoteOrigin(origin);
  return normalized === DEFAULT_REMOTE_ORIGIN ? "" : normalized;
}

export function formatSyncStatusLine(snap: RemoteSyncStateSnapshot): string {
  const status =
    snap.mode === "off"
      ? "Paused"
      : snap.phase === "live"
        ? "Live"
        : snap.phase === "pulling" || snap.phase === "pushing"
          ? "Syncing…"
          : snap.phase === "connecting"
            ? "Connecting…"
            : snap.phase === "reconnecting"
              ? "Reconnecting…"
              : snap.phase === "error"
                ? `Error: ${snap.lastError || "sync failed"}`
                : "Disconnected";
  return [snap.userName || "Personal", formatAuthKindLabel(snap.authKind, snap.canWrite), status]
    .filter(Boolean)
    .join(" · ");
}

function formatAccountDescription(snap: RemoteSyncStateSnapshot): string {
  if (snap.connected) return formatSyncStatusLine(snap);
  if (snap.lastError) return `Last error: ${snap.lastError}`;
  return COPY.accountDescDisconnected;
}

export class InterleafSettingTab extends PluginSettingTab {
  private readonly host: InterleafSettingsHost;
  private cleanupAccountSub: (() => void) | null = null;
  private patDraft = "";

  constructor(app: App, plugin: InterleafSettingsHost) {
    super(app, plugin);
    this.host = plugin;
  }

  /**
   * Declarative settings API (Obsidian 1.13+) so every Interleaf option is indexed in
   * Obsidian's settings search; `display()` below reuses the same renderers for 1.4–1.12.
   */
  getSettingDefinitions(): SettingDefinitionItem[] {
    const isConnected = () => this.host.getRemoteSyncState().connected;
    const refresh = () => this.update?.();
    return [
      {
        name: COPY.authorName,
        desc: COPY.authorDesc,
        aliases: ["actor", "blame", "provenance"],
        control: {
          type: "text",
          key: "actor",
          defaultValue: "",
          placeholder: COPY.authorPlaceholder,
        },
      },
      {
        name: COPY.defaultViewName,
        desc: COPY.defaultViewDesc,
        aliases: ["reading", "source", "mode"],
        control: {
          type: "dropdown",
          key: "defaultViewMode",
          defaultValue: DEFAULT_SETTINGS.defaultViewMode,
          options: COPY.defaultViewOptions,
        },
      },
      {
        type: "group",
        id: "remote-sync",
        heading: COPY.syncHeading,
        items: [
          {
            id: "remote-account",
            name: COPY.accountNameDisconnected,
            desc: COPY.accountDescDisconnected,
            aliases: ["sign in", "login", "oauth", "route.bible", "account"],
            render: (setting) => this.renderAccountSetting(setting, refresh),
          },
          {
            id: "remote-pat",
            name: COPY.patName,
            desc: COPY.patDesc,
            aliases: ["api key", "key", "token", "pat", "integrations"],
            visible: () => !isConnected(),
            render: (setting) => this.renderPatSetting(setting),
          },
          {
            id: "remote-sync-mode",
            name: COPY.syncModeName,
            desc: COPY.syncModeDescWritable,
            aliases: ["two-way", "pull", "read-only", "mirror"],
            visible: () => isConnected(),
            render: (setting) => this.renderSyncModeSetting(setting, refresh),
          },
          {
            id: "remote-vault-path",
            name: COPY.vaultPathName,
            desc: COPY.vaultPathDesc,
            aliases: ["path", "study.leaf"],
            visible: () => isConnected(),
            render: (setting) => this.renderVaultPathSetting(setting),
          },
        ],
      },
      {
        type: "group",
        id: "advanced",
        heading: COPY.advancedHeading,
        items: [
          {
            name: COPY.originName,
            desc: COPY.originDesc,
            aliases: ["origin", "url", "self-host", "server"],
            control: {
              type: "text",
              key: "remoteSync.origin",
              defaultValue: "",
              placeholder: DEFAULT_REMOTE_ORIGIN,
            },
          },
        ],
      },
    ];
  }

  getControlValue(key: string): unknown {
    switch (key) {
      case "actor":
        return formatActorInputValue(this.host.settings.actor);
      case "defaultViewMode":
        return this.host.settings.defaultViewMode;
      case "remoteSync.origin":
        return formatOriginInputValue(this.host.settings.remoteSync.origin);
      default:
        return undefined;
    }
  }

  async setControlValue(key: string, value: unknown): Promise<void> {
    const str = typeof value === "string" ? value : "";
    switch (key) {
      case "actor":
        await this.updateActor(str);
        return;
      case "defaultViewMode":
        this.host.settings.defaultViewMode =
          str === "source" || str === "reading" || str === "ledger" || str === "split"
            ? str
            : "split";
        await this.host.saveSettings();
        return;
      case "remoteSync.origin": {
        const nextOrigin = normalizeRemoteOrigin(str);
        if (nextOrigin !== this.host.settings.remoteSync.origin) {
          this.host.settings.remoteSync.origin = nextOrigin;
          await this.host.saveSettings();
          if (this.host.settings.remoteSync.accessToken) this.host.restartRemoteSync();
        }
        return;
      }
    }
  }

  private async updateActor(value: string): Promise<void> {
    try {
      const engine = await this.host.ensureEngine();
      this.host.settings.actor = normalizeActorSetting(engine, value);
    } catch {
      this.host.settings.actor = value.trim() || DEFAULT_SETTINGS.actor;
    }
    await this.host.saveSettings();
  }

  private async updateSyncMode(raw: string): Promise<void> {
    let nextMode: RemoteSyncMode = raw === "two-way" || raw === "pull" ? raw : "off";
    if (
      nextMode === "two-way" &&
      this.host.settings.remoteSync.accessToken &&
      !scopesAllowWrite(this.host.settings.remoteSync.scopes)
    ) {
      nextMode = "pull";
    }
    if (nextMode === this.host.settings.remoteSync.mode) return;
    this.host.settings.remoteSync.mode = nextMode;
    await this.host.saveSettings();
    this.host.restartRemoteSync();
  }

  private renderAccountSetting(setting: Setting, onRefresh: () => void): () => void {
    const snap = this.host.getRemoteSyncState();
    const wasConnected = snap.connected;
    const wasCanWrite = snap.canWrite;
    const wasMode = snap.mode;

    setting.setName(snap.connected ? COPY.accountNameConnected : COPY.accountNameDisconnected);
    setting.setDesc(formatAccountDescription(snap));

    if (snap.connected) {
      setting
        .addButton((btn) =>
          btn
            .setButtonText(snap.mode === "two-way" ? "Sync now" : "Pull now")
            .setCta()
            .onClick(async () => {
              btn.setDisabled(true);
              try {
                if (this.host.settings.remoteSync.mode === "two-way") await this.host.syncRemoteLeaf();
                else await this.host.pullRemoteLeaf();
              } finally {
                btn.setDisabled(false);
              }
            }),
        )
        .addButton((btn) =>
          btn
            .setButtonText(snap.authKind === "pat" ? "Disconnect" : "Sign out")
            .setWarning()
            .onClick(async () => {
              const wasPat = snap.authKind === "pat";
              await this.host.signOutRemote();
              new Notice(
                wasPat
                  ? "Disconnected API key. Local .leaf file kept."
                  : "Signed out of route.bible. Local .leaf file kept.",
              );
            }),
        );
    } else {
      setting.addButton((btn) =>
        btn
          .setButtonText("Sign in")
          .setCta()
          .onClick(() => void this.host.startRemoteOAuthSignIn()),
      );
    }

    let refreshTimer: number | null = null;
    const unsub = this.host.subscribeRemoteSync((next) => {
      if (!setting.settingEl.isConnected) return;
      if (next.connected !== wasConnected || next.canWrite !== wasCanWrite || next.mode !== wasMode) {
        if (refreshTimer === null) {
          refreshTimer = window.setTimeout(() => {
            refreshTimer = null;
            if (setting.settingEl.isConnected) onRefresh();
          }, 0);
        }
        return;
      }
      setting.descEl.setText(formatAccountDescription(next));
    });

    return () => {
      unsub();
      if (refreshTimer !== null) {
        window.clearTimeout(refreshTimer);
        refreshTimer = null;
      }
    };
  }

  private renderPatSetting(setting: Setting): void {
    let busy = false;
    const submit = async () => {
      if (busy) return;
      if (!this.patDraft) {
        new Notice("Paste an Interleaf API key first.");
        return;
      }
      busy = true;
      try {
        const res = await this.host.connectRemoteWithToken(this.patDraft);
        if (res.ok) {
          this.patDraft = "";
          new Notice(
            res.canWrite === false
              ? `Connected read-only (Pull only) → ${this.host.settings.remoteSync.vaultPath}`
              : `Connected via API key → ${this.host.settings.remoteSync.vaultPath}`,
          );
        } else {
          new Notice(res.error || "Could not connect with API key.");
        }
      } finally {
        busy = false;
      }
    };

    setting
      .setName(COPY.patName)
      .setDesc(COPY.patDesc)
      .addText((text) => {
        text.inputEl.type = "password";
        text
          .setPlaceholder(COPY.patPlaceholder)
          .setValue(this.patDraft)
          .onChange((value) => {
            this.patDraft = value.trim();
          });
        text.inputEl.addEventListener("keydown", (ev) => {
          if (ev.key === "Enter") {
            ev.preventDefault();
            void submit();
          }
        });
      })
      .addButton((btn) =>
        btn.setButtonText("Connect").onClick(async () => {
          btn.setDisabled(true);
          try {
            await submit();
          } finally {
            btn.setDisabled(false);
          }
        }),
      );
  }

  private renderSyncModeSetting(setting: Setting, onRefresh: () => void): void {
    const snap = this.host.getRemoteSyncState();
    const readOnlyKey = snap.connected && !snap.canWrite;
    const effectiveMode: RemoteSyncMode = readOnlyKey && snap.mode === "two-way" ? "pull" : snap.mode;

    setting
      .setName(COPY.syncModeName)
      .setDesc(readOnlyKey ? COPY.syncModeDescReadOnly : COPY.syncModeDescWritable)
      .addDropdown((dd) => {
        if (!readOnlyKey) dd.addOption("two-way", "Two-way sync");
        dd.addOption("pull", "Pull only (read-only)")
          .addOption("off", "Paused")
          .setValue(effectiveMode)
          .onChange(async (value) => {
            await this.updateSyncMode(value);
            onRefresh();
          });
      });
  }

  private renderVaultPathSetting(setting: Setting): void {
    setting
      .setName(COPY.vaultPathName)
      .setDesc(COPY.vaultPathDesc)
      .addText((text) =>
        text
          .setPlaceholder("study.leaf")
          .setValue(this.host.settings.remoteSync.vaultPath)
          .onChange(async (value) => {
            const nextPath = normalizeSyncedVaultPath(value);
            if (nextPath !== this.host.settings.remoteSync.vaultPath) {
              this.host.settings.remoteSync.vaultPath = nextPath;
              this.host.settings.remoteSync.lastRev = 0;
              await this.host.clearRemoteSyncBase();
              await this.host.saveSettings();
            }
          }),
      )
      .addButton((btn) =>
        btn.setButtonText("Open").onClick(() => void this.host.openSyncedLeafFile()),
      );
  }

  hide(): void {
    this.cleanupAccountSub?.();
    this.cleanupAccountSub = null;
    this.patDraft = "";
  }

  display(): void {
    const { containerEl } = this;
    containerEl.empty();
    this.cleanupAccountSub?.();
    this.cleanupAccountSub = null;

    const snap = this.host.getRemoteSyncState();
    const refresh = () => this.display();

    new Setting(containerEl)
      .setName(COPY.authorName)
      .setDesc(COPY.authorDesc)
      .addText((text) =>
        text
          .setPlaceholder(COPY.authorPlaceholder)
          .setValue(formatActorInputValue(this.host.settings.actor))
          .onChange(async (value) => this.updateActor(value)),
      );

    new Setting(containerEl)
      .setName(COPY.defaultViewName)
      .setDesc(COPY.defaultViewDesc)
      .addDropdown((dd) =>
        dd
          .addOption("split", COPY.defaultViewOptions.split)
          .addOption("reading", COPY.defaultViewOptions.reading)
          .addOption("ledger", COPY.defaultViewOptions.ledger)
          .addOption("source", COPY.defaultViewOptions.source)
          .setValue(this.host.settings.defaultViewMode)
          .onChange(async (value) => this.setControlValue("defaultViewMode", value)),
      );

    new Setting(containerEl).setName(COPY.syncHeading).setHeading();

    this.cleanupAccountSub = this.renderAccountSetting(new Setting(containerEl), refresh);

    if (snap.connected) {
      this.renderSyncModeSetting(new Setting(containerEl), refresh);
      this.renderVaultPathSetting(new Setting(containerEl));
    } else {
      this.renderPatSetting(new Setting(containerEl));
    }

    new Setting(containerEl).setName(COPY.advancedHeading).setHeading();

    new Setting(containerEl)
      .setName(COPY.originName)
      .setDesc(COPY.originDesc)
      .addText((text) =>
        text
          .setPlaceholder(DEFAULT_REMOTE_ORIGIN)
          .setValue(formatOriginInputValue(this.host.settings.remoteSync.origin))
          .onChange(async (value) => this.setControlValue("remoteSync.origin", value)),
      );
  }
}
