/**
 * Go-to-definition handler.
 *
 * Strategy (mirrors the original VS Code provider exactly):
 *   1. If the cursor is on a concept name, return the LSP locations of every
 *      matching concept in the workspace. When the cursor sits on a
 *      definition bullet (under `***definitions***`), return *usages*
 *      instead so the user can quickly jump from a definition to where it
 *      is used.
 *   2. Otherwise, if the cursor is inside the frontmatter `import:` or
 *      `requires:` section, treat the identifier under the cursor as a
 *      filename and look it up in the same directory or any of the
 *      configured search paths (`template/`, `templates/`).
 */

import * as fs from 'fs';
import * as path from 'path';
import { Location, Position } from 'vscode-languageserver';
import { URI } from 'vscode-uri';
import { PreprocessingService } from './indexer';
import {
  currentFrontmatterKey,
  getWordAtPosition,
  isConceptDefinitionPosition,
  isInFrontmatter,
  isPlainFileIdentifier,
} from './util';

export interface DefinitionContext {
  uri: string;
  text: string;
  position: Position;
}

const DEFAULT_SEARCH_PATHS = ['template', 'templates', 'imports'];
const FILE_EXTENSION = '.plain';

export function provideDefinition(
  ctx: DefinitionContext,
  indexer: PreprocessingService,
): Location[] | undefined {
  const wordInfo = getWordAtPosition(ctx.text, ctx.position);
  if (!wordInfo) return undefined;
  const { word } = wordInfo;

  // --- 1. Concept lookup ---------------------------------------------------
  const isDefinitionSite = isConceptDefinitionPosition(
    ctx.text,
    ctx.position,
    word,
  );
  const matches = isDefinitionSite
    ? indexer.findConceptUsageExcludingDefinition(word)
    : indexer.findConceptDefinition(word);

  if (matches.length > 0) {
    return matches.map(
      (m): Location => ({
        uri: URI.file(m.filePath).toString(),
        range: {
          start: { line: m.line, character: m.character },
          end: { line: m.line, character: m.character + m.concept.length + 2 },
        },
      }),
    );
  }

  // --- 2. Fallback: import/requires file references ------------------------
  if (!isInFrontmatter(ctx.text, ctx.position)) return undefined;

  const section = currentFrontmatterKey(ctx.text, ctx.position);
  if (section !== 'import' && section !== 'requires') return undefined;

  if (!isPlainFileIdentifier(word)) return undefined;

  const currentPath = URI.parse(ctx.uri).fsPath;
  const targetFile = findPlainFile(currentPath, word);
  if (!targetFile) return undefined;

  return [
    {
      uri: URI.file(targetFile).toString(),
      range: {
        start: { line: 0, character: 0 },
        end: { line: 0, character: 0 },
      },
    },
  ];
}

function findPlainFile(
  currentFilePath: string,
  identifier: string,
): string | undefined {
  const currentDir = path.dirname(currentFilePath);
  const targetName = identifier + FILE_EXTENSION;

  const candidates = [
    path.join(currentDir, targetName),
    ...DEFAULT_SEARCH_PATHS.map((p) => path.join(currentDir, p, targetName)),
  ];

  for (const candidate of candidates) {
    if (fs.existsSync(candidate)) return candidate;
  }
  return undefined;
}
