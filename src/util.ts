/**
 * Helpers shared by the three LSP feature handlers.
 */

import { Position, Range } from 'vscode-languageserver';

/**
 * Characters that may appear in a ***plain concept name. Mirrors the Python
 * regex `[+\-\.0-9A-Z_a-z]`.
 */
const WORD_CHAR_RE = /[+\-.0-9A-Z_a-z]/;

const SECTION_HEADER_RE = /^\*\*\*[^*]+\*\*\*$/;
const DEFINITION_LINE_RE = /^-\s(:[^:]+:)(?:,\s*:[^:]+:)*/;

/** Split a document body into an array of lines (without their newline). */
export function getLines(text: string): string[] {
  return text.split('\n');
}

/** Returns the `lineIndex`-th line of the document, or `''` if out of range. */
export function getLine(text: string, lineIndex: number): string {
  const lines = getLines(text);
  return lineIndex >= 0 && lineIndex < lines.length ? lines[lineIndex] : '';
}

/**
 * Extracts the concept-name word at the given position, using the ***plain
 * concept-character class. Returns `undefined` if the character under the
 * cursor is not a valid concept character.
 */
export function getWordAtPosition(
  text: string,
  position: Position,
): { word: string; range: Range } | undefined {
  const line = getLine(text, position.line);
  if (!line) return undefined;

  let start = position.character;
  let end = position.character;

  // If the cursor sits *on* the closing colon of `:foo:`, step one char back
  // so we land on the last word char. Otherwise an exact click on the colon
  // would yield no word.
  if (start === line.length || !WORD_CHAR_RE.test(line[start] ?? '')) {
    if (start > 0 && WORD_CHAR_RE.test(line[start - 1] ?? '')) {
      start -= 1;
      end = start;
    } else {
      return undefined;
    }
  }

  while (start > 0 && WORD_CHAR_RE.test(line[start - 1])) {
    start -= 1;
  }
  while (end < line.length && WORD_CHAR_RE.test(line[end])) {
    end += 1;
  }
  if (start === end) return undefined;

  return {
    word: line.slice(start, end),
    range: {
      start: { line: position.line, character: start },
      end: { line: position.line, character: end },
    },
  };
}

/**
 * Returns true when `position` lies inside a `***definitions***` bullet of
 * the form `- :concept_a:, :concept_b:` AND the word under the cursor is
 * one of those concept names. Mirrors the original VS Code logic.
 */
export function isConceptDefinitionPosition(
  text: string,
  position: Position,
  word: string,
): boolean {
  const lines = getLines(text);
  let inDefinitionsSection = false;

  // Walk backwards from the current line until we hit a section header.
  for (let i = position.line; i >= 0; i--) {
    const trimmed = (lines[i] ?? '').trim();
    if (SECTION_HEADER_RE.test(trimmed)) {
      const section = trimmed.replace(/\*/g, '').toLowerCase().trim();
      inDefinitionsSection = section === 'definitions';
      break;
    }
  }
  if (!inDefinitionsSection) return false;

  const currentLine = lines[position.line] ?? '';
  const trimmed = currentLine.trim();
  const definitionMatch = trimmed.match(DEFINITION_LINE_RE);
  if (!definitionMatch) return false;

  const candidates = definitionMatch[0].match(/:([^:]+):/g) ?? [];
  return candidates.some((c) => c.slice(1, -1) === word);
}

/**
 * Returns true when `position` is inside the frontmatter `--- ... ---` block.
 */
export function isInFrontmatter(text: string, position: Position): boolean {
  const lines = getLines(text);
  let openingLine = -1;
  for (let i = 0; i <= position.line && i < lines.length; i++) {
    if (lines[i].trim() === '---') {
      if (openingLine === -1) {
        openingLine = i;
      } else {
        // We found the closing fence at or before our line, so we are NOT in
        // frontmatter unless our position is strictly between the two.
        return position.line > openingLine && position.line < i;
      }
    }
  }
  if (openingLine === -1) return false;

  // Opening found, but no closing yet seen at or before position.line. Look
  // ahead for the closing fence; if found anywhere after, we are inside.
  for (let i = position.line + 1; i < lines.length; i++) {
    if (lines[i].trim() === '---') {
      return position.line > openingLine;
    }
  }
  return false;
}

/**
 * Inside the frontmatter, return the most recently seen key (`import`,
 * `requires`, etc.) above `position`. Returns an empty string when none was
 * found before the cursor.
 */
export function currentFrontmatterKey(
  text: string,
  position: Position,
): string {
  const lines = getLines(text);
  const keyRe =
    /^(import|requires|description|required_concepts|exported_concepts):/;
  for (let i = position.line; i >= 0; i--) {
    const trimmed = (lines[i] ?? '').trim();
    if (trimmed === '---') break;
    const match = trimmed.match(keyRe);
    if (match) return match[1];
  }
  return '';
}

/** Plain-file identifier validation, used for import/requires lookups. */
export function isPlainFileIdentifier(word: string): boolean {
  return /^[a-zA-Z_][a-zA-Z0-9_]*$/.test(word);
}
