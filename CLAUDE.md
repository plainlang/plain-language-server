# CLAUDE.md

Guidance for Claude Code when working in this repository.

## What this is

`plain-language-server` is an editor-agnostic [LSP](https://microsoft.github.io/language-server-protocol/)
implementation for the **`***plain`** spec-driven language. It provides hover,
go-to-definition, rename, and diagnostics over stdio. It is the engine behind
the **plyn** editor extensions (Zed installs it from npm; VS Code / Cursor ship
their own port — see below).

## Sibling repo: `plyn` (keep in sync — IMPORTANT)

The same language intelligence ships **twice** and the two are deliberate ports
of each other:

- **This repo** — the LSP server (used by `plyn/zed/`).
- **`../plyn`** — the VS Code / Cursor extension; the same features run
  in-process against the `vscode` API.

**Rule: any change to language *behaviour* — indexing, diagnostics, hover,
go-to-definition, rename, the concept regexes, or the built-in concept list —
must be made in BOTH repos in the same change, and must not drift.** File map:

| plain-language-server (LSP) | plyn (VS Code) |
|---|---|
| `src/indexer.ts` | `src/preprocessor.ts` |
| `src/diagnostics.ts` (syntax) + `src/semantics.ts` (cross-file) | `src/diagnostics.ts` |
| `src/hover.ts` | `src/hover_provider.ts` |
| `src/definition.ts` | `src/definition_provider.ts` |
| `src/rename.ts` | `src/rename_provider.ts` |
| `src/folding.ts` | `src/folding_provider.ts` |
| `src/builtins.ts` | `src/builtins.ts` |

**Folding:** this server implements `textDocument/foldingRange` (fold each
`***section***`) for LSP clients that consume it. In Zed this is the ONLY path
that works — Zed has no `folds.scm` support and its indent-based folding won't
fold non-indented section content — but Zed requests folding ranges only when
the user sets `"languages": { "***plain": { "document_folding_ranges": "on" } }`
in their `settings.json` (it defaults off; the extension cannot preset it).

**Third repo:** the language also has a tree-sitter grammar,
[`tree-sitter-plain`](https://github.com/plainlang/tree-sitter-plain), which
powers syntax highlighting (and structural features) in the Zed extension. This
server doesn't use it, but grammar/highlighting changes belong there — see
`../plyn/CLAUDE.md` for the maintenance flow (edit `grammar.js`, regenerate,
bump the `rev` SHA in `plyn/zed/extension.toml`).

## Build & test

```bash
npm run build          # tsc -p . → out/  (entry: out/cli.js)
node scripts/smoke.js  # LSP initialize handshake
node scripts/e2e.js    # hover / definition / rename / diagnostics vs scripts/fixtures/
```

This repo holds the **only real test harness** across the two projects — after
any behaviour change, keep `e2e.js` green and add fixtures + assertions for new
behaviour. The e2e stdio parser is byte-length aware on purpose: LSP framing
uses `Content-Length` in bytes and diagnostic messages may contain multi-byte
characters (e.g. `→`), so parse frames on a `Buffer`, not a string.

**Build gotcha:** run `npm run build` from this repo's own root. A `cd` inside a
compound shell command persists, so building right after `cd`-ing into `../plyn`
silently recompiles the wrong project.

## Behaviour reference

Diagnostics, the definition↔usage inversion, and the built-in concepts
(`:Implementation:`, `:ConformanceTests:`, `:AcceptanceTests:`, `:UnitTests:`)
are documented in detail in `../plyn/CLAUDE.md` — the rules are identical here.
Built-ins are always known (never undefined), must not be declared in
`***definitions***`, and hover shows a fixed description; the registry lives in
`src/builtins.ts` (mirror edits to `../plyn/src/builtins.ts`).
