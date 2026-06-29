/**
 * Plain Language Server - entry point.
 *
 * This module wires together:
 *   - The standard LSP connection (stdio by default).
 *   - The `PreprocessingService` workspace indexer.
 *   - The hover / definition / rename handlers.
 *
 * The server reports the capabilities it actually implements, then listens
 * for `textDocument/{didOpen,didChange,didSave,didClose}` and
 * `workspace/{didCreateFiles,didDeleteFiles,didRenameFiles}` to keep the
 * concept index in sync. A debounce buffers rapid keystrokes so we don't
 * re-index on every character.
 */

import {
  createConnection,
  ProposedFeatures,
  TextDocuments,
  TextDocumentSyncKind,
  WorkspaceFolder,
} from 'vscode-languageserver/node';
import { TextDocument } from 'vscode-languageserver-textdocument';
import { URI } from 'vscode-uri';

import { PreprocessingService } from './indexer';
import { provideDefinition } from './definition';
import { provideHover } from './hover';
import { providePrepareRename, provideRenameEdits } from './rename';

const connection = createConnection(ProposedFeatures.all);
const documents = new TextDocuments(TextDocument);

const indexer = new PreprocessingService((msg) => connection.console.log(msg));

// ---------------------------------------------------------------------------
// Lifecycle
// ---------------------------------------------------------------------------

connection.onInitialize((params) => {
  const folders: WorkspaceFolder[] =
    params.workspaceFolders ??
    (params.rootUri ? [{ uri: params.rootUri, name: '' }] : []);
  const roots = folders.map((f) => URI.parse(f.uri).fsPath);
  indexer.setWorkspaceRoots(roots);

  return {
    capabilities: {
      textDocumentSync: {
        openClose: true,
        change: TextDocumentSyncKind.Incremental,
        save: { includeText: false },
      },
      definitionProvider: true,
      hoverProvider: true,
      renameProvider: { prepareProvider: true },
      workspace: {
        workspaceFolders: {
          supported: true,
          changeNotifications: true,
        },
      },
    },
  };
});

connection.onInitialized(() => {
  // Index in the background; don't block initialisation.
  indexer.initialize().catch((err) => {
    connection.console.error(`Initial indexing failed: ${String(err)}`);
  });

  connection.workspace.onDidChangeWorkspaceFolders((event) => {
    const current = event.added.map((f) => URI.parse(f.uri).fsPath);
    indexer.setWorkspaceRoots(current);
    indexer.rebuildIndex().catch((err) => {
      connection.console.error(`Rebuild after folder change failed: ${err}`);
    });
  });
});

// ---------------------------------------------------------------------------
// Document tracking - keep the indexer in sync with open buffers
// ---------------------------------------------------------------------------

const reindexTimers = new Map<string, NodeJS.Timeout>();
const REINDEX_DEBOUNCE_MS = 500;

function scheduleReindex(filePath: string): void {
  const existing = reindexTimers.get(filePath);
  if (existing) clearTimeout(existing);
  const handle = setTimeout(() => {
    reindexTimers.delete(filePath);
    indexer.processFileUpdate(filePath).catch((err) => {
      connection.console.error(`Re-index of ${filePath} failed: ${err}`);
    });
  }, REINDEX_DEBOUNCE_MS);
  reindexTimers.set(filePath, handle);
}

documents.onDidOpen((change) => {
  const filePath = URI.parse(change.document.uri).fsPath;
  indexer.setOpenFileContent(filePath, change.document.getText());
  scheduleReindex(filePath);
});

documents.onDidChangeContent((change) => {
  const filePath = URI.parse(change.document.uri).fsPath;
  indexer.setOpenFileContent(filePath, change.document.getText());
  scheduleReindex(filePath);
});

documents.onDidClose((change) => {
  const filePath = URI.parse(change.document.uri).fsPath;
  indexer.clearOpenFileContent(filePath);
  scheduleReindex(filePath);
});

// ---------------------------------------------------------------------------
// Feature handlers
// ---------------------------------------------------------------------------

function withDocument<T>(
  uri: string,
  fn: (text: string) => T | undefined,
): T | undefined {
  const doc = documents.get(uri);
  if (!doc) return undefined;
  return fn(doc.getText());
}

connection.onDefinition((params) =>
  withDocument(params.textDocument.uri, (text) =>
    provideDefinition(
      { uri: params.textDocument.uri, text, position: params.position },
      indexer,
    ),
  ),
);

connection.onHover((params) =>
  withDocument(params.textDocument.uri, (text) =>
    provideHover(
      { uri: params.textDocument.uri, text, position: params.position },
      indexer,
    ),
  ),
);

connection.onPrepareRename((params) =>
  withDocument(params.textDocument.uri, (text) =>
    providePrepareRename(
      { uri: params.textDocument.uri, text, position: params.position },
      indexer,
    ),
  ),
);

connection.onRenameRequest((params) =>
  withDocument(params.textDocument.uri, (text) =>
    provideRenameEdits(
      {
        uri: params.textDocument.uri,
        text,
        position: params.position,
        newName: params.newName,
      },
      indexer,
    ),
  ),
);

// ---------------------------------------------------------------------------
// Start
// ---------------------------------------------------------------------------

documents.listen(connection);
connection.listen();
