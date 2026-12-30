# Interleaf for Obsidian

Read Scripture in the public-domain Berean Standard Bible (BSB) alongside live `.leaf` annotations — 100% offline inside Obsidian, powered by the single-source Rust/WASM [`interleaf`](https://interleaf.bible) engine.

Your highlights, margin notes, cross-references, chains, smart rules, and reading logs live as plain-text `.leaf` files right inside your vault.

## Features

- **Dual View (BSB USFM Scripture | Raw `.leaf`):** Side-by-side book-style Bible reader (66 books, 1,189 chapters, 31,086 verses with full USFM headings, paragraphs, Psalm superscriptions, and hanging-indent poetry — bundled offline CC0) paired with chapter-scoped or full-file CodeMirror 6 `.leaf` source across a draggable crease divider. Click or select any verse/phrase to highlight, add a margin note, link a cross-reference, or mark a chapter read — updating your `.leaf` file live.
- **Offline `.leaf` Queries & Smart Rules:** Jump to any passage (`Rom 8:28`) or query your study and BSB text (`notes where tag #grace`, `where word "shepherd"`) locally via Rust WASM, with live computed `rule` highlights rendered directly on Scripture.
- **Canon Annotation Ledger:** Collapsible Book/Chapter grid picker (Old Testament, New Testament, Deuterocanon) and 3-tier Book -> Chapter -> Verse ledger with native Obsidian Markdown prose rendering, clickable Strong's links (`G2631`, `H2617`), quiet `#tags` wired into Obsidian tag search, and one-click `Verify` on AI-`proposed` entries.
- **Native CodeMirror 6 Source Mode:** Mounted directly on Obsidian's built-in CodeMirror 6 editor with viewport-windowed `.leaf` syntax highlighting, translucent color washes on `mark <style> "phrase"`, inline diagnostics + `Fix` actions, smart indentation, and live Rust IntelliSense.
- **Markdown Code Blocks:** Renders ```` ```leaf ```` and ```` ```interleaf ```` fenced blocks directly inside `.md` notes.
- **Open `.leaf` Library Compatible:** Drop any per-book or full-work `.leaf` file from [`dpshde/interleaf-library`](https://github.com/dpshde/interleaf-library) (24 validated packs including Matthew Henry, Calvin, Spurgeon's *Treasury of David*, Aquinas *Catena Aurea*, historic creeds, and 66-book TSK cross-references) into your vault to read alongside BSB Scripture or browse in Canon Ledger view.
- **Optional Remote Sync (`route.bible` / self-hosted Interleaf Worker):** Opt-in live sync against your personal Interleaf account using either **route.bible OAuth** (`obsidian://interleaf-auth`) or a scoped **User API Key** (`sv2.*`, minted in Interleaf **Sync → Integrations**, `account.route.bible`, or `interleaf token create`). Supports **Two-way sync** (WebSocket wakeups + focus `304` catch-up + deterministic Rust 3-way merge with OAuth or a `Write` API key) and **Pull only (read-only)** mode (auto-selected for `Read`-only API keys; keeps the synced file read-only with read-only raw `.leaf` inspection plus one-click Copy and Duplicate to an editable local copy so the mirror cannot drift).

## Commands

- **Create new .leaf file** — Creates a new `.leaf` file in the current folder and opens it in Source mode.
- **Toggle .leaf Dual view (Scripture + Source)** — Opens or closes side-by-side BSB USFM Scripture + chapter-scoped Raw `.leaf` view.
- **Open .leaf Query Creator** — Opens the visual Query Creator with live caret-anchored Rust Query IntelliSense, filter builder, live `Rule` pinning, and query-scoped Raw view.
- **Toggle .leaf Reading view / Source mode** — Switches the active `.leaf` pane between Scripture reader and Source mode (read-only on pull-only mirrors).
- **Duplicate .leaf to editable local copy** — Creates a sibling `<name> (copy).leaf` file and opens it in a new editable tab.
- **Copy .leaf source** — Copies the active `.leaf` file's raw source to the clipboard.
- **Format active .leaf file** — Canonicalizes and orders the active `.leaf` document via the Rust formatter.
- **Pull .leaf from route.bible** — Fetches the latest remote revision into your configured vault path.
- **Sync .leaf with route.bible** — Runs a full pull + 3-way merge + push sync.

## Network & Privacy Disclosure

- **Offline by default:** Core BSB Scripture text (CC0 1.0 Public Domain), `.leaf` viewing, editing, formatting, queries, smart rules, linting, and IntelliSense run 100% locally via the bundled WebAssembly engine with zero network calls.
- **Optional remote sync (opt-in only):** No network requests are made unless you explicitly sign in with **route.bible** or connect an **API key** under **Settings -> Interleaf -> Remote sync**. When enabled, the plugin communicates only with your configured origin (default `https://account.route.bible`, or any self-hosted Interleaf URL you enter) to authenticate and sync your `.leaf` file.
- **External Strong's links:** Clicking a Strong's concordance code (`G####` / `H####`) opens its lexicon page on `https://biblehub.com` in your browser.
- **Zero telemetry or ads:** This plugin collects no analytics, telemetry, or usage metrics, and displays no ads.

## Install

### Community Plugins / BRAT
Install **Interleaf** from Obsidian's Community Plugins directory (or add `dpshde/obsidian-interleaf` in BRAT).

### Build from source

Source lives in [`dpshde/interleaf`](https://github.com/dpshde/interleaf/tree/main/editors/obsidian) and is mirrored cleanly to [`dpshde/obsidian-interleaf`](https://github.com/dpshde/obsidian-interleaf) on each release:

```bash
bun install
bun run build
# Copy dist/{main.js,manifest.json,styles.css}
# into <your-vault>/.obsidian/plugins/interleaf/
```

## License

MIT — see [`LICENSE`](./LICENSE).
