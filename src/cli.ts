#!/usr/bin/env node
/**
 * Executable entry point. The actual server lives in `./server.js`; this
 * thin shebang wrapper exists so `npm`/`pnpm`/`yarn` can install a binary
 * called `plain-language-server` that Zed (and other LSP-aware editors)
 * can locate via `worktree.which("plain-language-server")`.
 */
require('./server');
