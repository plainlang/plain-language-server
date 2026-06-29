/**
 * Rename handler.
 *
 * The original VS Code rename provider works in two phases:
 *   1. `prepareRename` validates that the symbol under the cursor is a known
 *      concept and returns the range that should be highlighted for inline
 *      editing.
 *   2. `provideRenameEdits` produces a `WorkspaceEdit` covering every
 *      usage of that concept. Crucially, it edits ONLY the concept name
 *      between the colons, never the colons themselves.
 *
 * Note: as in the original, only USAGES are renamed - the bullet under
 * `***definitions***` is left untouched. (The original behaviour is to call
 * `findConceptUsage`, not definition+usage.) This is preserved verbatim so
 * the LSP behaves identically to the VS Code extension.
 */

import {
  Position,
  Range,
  ResponseError,
  TextEdit,
  WorkspaceEdit,
} from 'vscode-languageserver';
import { URI } from 'vscode-uri';
import { ConceptDefinition, PreprocessingService } from './indexer';
import { getWordAtPosition } from './util';

const VALID_NEW_NAME_RE = /^[+\-.0-9A-Z_a-z]+$/;

export interface PrepareRenameContext {
  uri: string;
  text: string;
  position: Position;
}

export function providePrepareRename(
  ctx: PrepareRenameContext,
  indexer: PreprocessingService,
): { range: Range; placeholder: string } | ResponseError {
  const wordInfo = getWordAtPosition(ctx.text, ctx.position);
  if (!wordInfo) {
    return new ResponseError(0, 'No symbol found at this position');
  }
  const { word, range } = wordInfo;

  const definitions = indexer.findConceptDefinition(word);
  const usages = indexer.findConceptUsage(word);
  if (definitions.length === 0 && usages.length === 0) {
    return new ResponseError(0, `No concept found with name '${word}'`);
  }

  return { range, placeholder: word };
}

export interface RenameContext {
  uri: string;
  text: string;
  position: Position;
  newName: string;
}

export function provideRenameEdits(
  ctx: RenameContext,
  indexer: PreprocessingService,
): WorkspaceEdit | ResponseError | undefined {
  const wordInfo = getWordAtPosition(ctx.text, ctx.position);
  if (!wordInfo) return undefined;
  const oldName = wordInfo.word;

  if (!VALID_NEW_NAME_RE.test(ctx.newName)) {
    return new ResponseError(
      0,
      'Invalid concept name. Use only letters, numbers, dots, hyphens, plus signs, and underscores.',
    );
  }

  const usages = indexer.findConceptUsage(oldName);
  if (usages.length === 0) return undefined;

  const changes: { [uri: string]: TextEdit[] } = {};
  for (const occurrence of usages) {
    const uri = URI.file(occurrence.filePath).toString();
    const edit = renameEditFor(occurrence, oldName, ctx.newName);
    (changes[uri] ??= []).push(edit);
  }

  return { changes };
}

function renameEditFor(
  occurrence: ConceptDefinition,
  oldName: string,
  newName: string,
): TextEdit {
  return {
    range: {
      // +1 skips the opening colon; replacement covers only the name.
      start: {
        line: occurrence.line,
        character: occurrence.character + 1,
      },
      end: {
        line: occurrence.line,
        character: occurrence.character + 1 + oldName.length,
      },
    },
    newText: newName,
  };
}
