# plain-language-server

A [Language Server Protocol](https://microsoft.github.io/language-server-protocol/)
implementation for the **`***plain`** spec-driven language
([Codeplain](https://github.com/plainlang)). It provides **hover**,
**go-to-definition**, and **rename** for `.plain` files in any LSP-capable
editor.

It's the editor-agnostic engine behind the [**plyn**](https://github.com/plainlang/plyn)
editor extensions (Zed, VS Code, Cursor), but it speaks plain LSP over stdio, so
any client can use it.

## What it understands

`***plain` is a prose-heavy, line-oriented spec format. The server's only symbol
kind is a **concept** — a `:concept_name:` token. A concept is a *definition*
when it appears as a `- :name:` bullet inside the `***definitions***` section;
every other occurrence is a *usage*.

- **Hover** — shows where a concept is defined (or, on a definition, where it's used).
- **Go-to-definition** — jumps from a usage to its definition (and from a
  definition to its usages).
- **Rename** — renames a concept across the workspace.

Indexing is workspace-wide and kept in sync with open buffers.

## Install

```bash
npm install -g plain-language-server
```

This puts a `plain-language-server` binary on your `PATH`. Editors that bundle
the **plyn** extension install it automatically — you don't need to do this by
hand.

## Use from an editor

The server communicates over stdio:

```bash
plain-language-server --stdio
```

Point your editor's LSP client for `.plain` files at that command. For example,
in Zed (via the plyn extension) it's wired up automatically; for a manual setup,
configure a language server that runs `plain-language-server --stdio` for the
`plain` language.

## Development

```bash
npm install
npm run build          # tsc -p . → out/
```

Smoke / e2e checks (run after a build):

```bash
node scripts/smoke.js  # LSP initialize handshake
node scripts/e2e.js    # hover / go-to-definition / rename against scripts/fixtures/
```

The entry point is `out/cli.js` (a thin `#!/usr/bin/env node` wrapper around
`out/server.js`). Source lives in `src/`:

| File | Role |
|---|---|
| `server.ts` | LSP wiring + document sync |
| `indexer.ts` | workspace concept index |
| `hover.ts` | hover provider |
| `definition.ts` | go-to-definition |
| `rename.ts` | rename provider |
| `util.ts` | shared helpers |

## License

MIT
