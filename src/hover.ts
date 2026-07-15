/**
 * Hover handler.
 *
 * When the cursor is on a concept name we produce a Markdown popup
 * summarising either where it is used (if the cursor is on a definition) or
 * where it is defined (otherwise), grouped by file and section.
 *
 * Mirrors `plain/src/hover_provider.ts`.
 */

import * as path from 'path';
import { Hover, MarkupKind, Position } from 'vscode-languageserver';
import { ConceptDefinition, PreprocessingService } from './indexer';
import { getWordAtPosition, isConceptDefinitionPosition } from './util';
import { BUILTIN_CONCEPTS } from './builtins';

export interface HoverContext {
  uri: string;
  text: string;
  position: Position;
}

export function provideHover(
  ctx: HoverContext,
  indexer: PreprocessingService,
): Hover | undefined {
  const wordInfo = getWordAtPosition(ctx.text, ctx.position);
  if (!wordInfo) return undefined;
  const { word, range } = wordInfo;

  // Built-in language concepts get a fixed description box.
  const builtinDescription = BUILTIN_CONCEPTS.get(word);
  if (builtinDescription) {
    return {
      contents: {
        kind: MarkupKind.Markdown,
        value: `**\`:${word}:\`** — built-in concept\n\n${builtinDescription}`,
      },
      range,
    };
  }

  const onDefinition = isConceptDefinitionPosition(
    ctx.text,
    ctx.position,
    word,
  );
  const concepts = onDefinition
    ? indexer.findConceptUsageExcludingDefinition(word)
    : indexer.findConceptDefinition(word);

  if (concepts.length === 0) return undefined;

  const md = renderHoverMarkdown(word, concepts, onDefinition);

  return {
    contents: { kind: MarkupKind.Markdown, value: md },
    range,
  };
}

function renderHoverMarkdown(
  word: string,
  concepts: ConceptDefinition[],
  onDefinition: boolean,
): string {
  const grouped = groupByFileBySection(concepts);

  const lines: string[] = [];
  lines.push(`**${onDefinition ? 'Defined' : 'Used'} concept: \`${word}\`**`);
  lines.push('');

  for (const filePath of Object.keys(grouped)) {
    const basename = path.basename(filePath, path.extname(filePath));
    lines.push(
      onDefinition
        ? `*Used in: \`${basename}\`*`
        : `*Defined in: \`${basename}\`*`,
    );
    lines.push('');

    for (const section of Object.keys(grouped[filePath])) {
      if (onDefinition && section) {
        lines.push('```plain');
        lines.push(`***${section}***`);
        lines.push('```');
      }
      for (const occurrence of grouped[filePath][section]) {
        const snippet = (occurrence.content ?? '').replace(/\s+$/g, '');
        if (snippet) {
          lines.push('```plain');
          lines.push(snippet);
          lines.push('```');
        }
      }
      lines.push('');
    }
  }

  return lines.join('\n');
}

function groupByFileBySection(
  concepts: ConceptDefinition[],
): { [file: string]: { [section: string]: ConceptDefinition[] } } {
  const out: { [file: string]: { [section: string]: ConceptDefinition[] } } =
    {};
  for (const c of concepts) {
    const section = c.section ?? '';
    if (!section) continue; // mirror VS Code: skip entries with no section
    (out[c.filePath] ??= {});
    (out[c.filePath][section] ??= []).push(c);
  }
  return out;
}
