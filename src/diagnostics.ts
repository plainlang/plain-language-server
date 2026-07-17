/**
 * Diagnostics for ***plain documents.
 *
 * Currently enforces the strict syntax of `***definitions***` sections: every
 * list item must start with a concept definition, e.g. `- :Concept:`. Prose,
 * comments (`>`) and blank lines are valid content inside a definitions
 * section and are left untouched — only malformed list items are reported.
 *
 * This is the LSP-side twin of `plyn/src/diagnostics.ts` in the VS Code
 * extension; the rule and message are intentionally identical so both editors
 * behave the same.
 */

import { Diagnostic, DiagnosticSeverity } from 'vscode-languageserver';
import { getLines } from './util';

/** Matches a section marker line like `***definitions***`. */
const SECTION_HEADER_RE = /^\*\*\*[^*]+\*\*\*$/;

/**
 * A well-formed definitions list item starts with a concept token right after
 * the `- ` bullet, e.g. `- :Concept:` or `- :A:, :B:`. The concept-name class
 * mirrors the indexer: `[+\-.0-9A-Z_a-z]`.
 */
const VALID_DEFINITION_ITEM_RE = /^-\s+:[+\-.0-9A-Z_a-z]+:/;

export const DIAGNOSTIC_SOURCE = '***plain';
export const DEFINITIONS_ITEM_CODE = 'definitions-item-missing-concept';
export const UNKNOWN_SECTION_CODE = 'unknown-section';
export const ACCEPTANCE_TESTS_CODE = 'acceptance-tests-placement';

/**
 * Top-level section names (lowercased) — these appear at column 0. Mirrors
 * `tree-sitter-plain`'s `TOP_SECTION_NAMES`.
 */
const TOP_SECTIONS = [
  'definitions',
  'implementation reqs',
  'test reqs',
  'functional specs',
];

/**
 * `acceptance tests` is special: it is NOT a standalone section — it may only
 * appear indented under a functionality inside `***functional specs***`.
 */
const ACCEPTANCE_TESTS = 'acceptance tests';

/** All valid section names, used only for "did you mean" suggestions. */
const VALID_SECTIONS = [...TOP_SECTIONS, ACCEPTANCE_TESTS];

/**
 * Validates the `***definitions***` sections of a `.plain` document and returns
 * one diagnostic per malformed list item.
 */
export function computeDefinitionsDiagnostics(text: string): Diagnostic[] {
  const diagnostics: Diagnostic[] = [];
  const lines = getLines(text);
  let inDefinitionsSection = false;

  for (let lineIndex = 0; lineIndex < lines.length; lineIndex++) {
    const line = lines[lineIndex];
    const trimmed = line.trim();

    // Track which section we are in. Any header other than definitions ends
    // the definitions section.
    if (SECTION_HEADER_RE.test(trimmed)) {
      const section = trimmed.replace(/\*/g, '').toLowerCase().trim();
      inDefinitionsSection = section === 'definitions';
      continue;
    }

    if (!inDefinitionsSection) continue;

    // Only list items are subject to the rule; blank lines, comments (">")
    // and prose are valid content inside a definitions section.
    if (!trimmed.startsWith('-')) continue;

    // Nested sub-items (indented by more than one space) are free-form detail
    // lines under a definition — e.g. an attribute list — not new concept
    // declarations, so the rule does not apply to them.
    const indent = line.length - line.trimStart().length;
    if (indent > 1) continue;

    if (VALID_DEFINITION_ITEM_RE.test(trimmed)) continue;

    diagnostics.push({
      range: {
        start: { line: lineIndex, character: indent },
        end: { line: lineIndex, character: line.length },
      },
      severity: DiagnosticSeverity.Error,
      source: DIAGNOSTIC_SOURCE,
      code: DEFINITIONS_ITEM_CODE,
      message:
        'Invalid ***definitions*** syntax: every list item must start with a concept definition, e.g. "- :Concept:".',
    });
  }

  return diagnostics;
}

/** Levenshtein edit distance between two strings. */
function editDistance(a: string, b: string): number {
  const m = a.length;
  const n = b.length;
  const dp: number[] = Array.from({ length: n + 1 }, (_, j) => j);
  for (let i = 1; i <= m; i++) {
    let prev = dp[0];
    dp[0] = i;
    for (let j = 1; j <= n; j++) {
      const tmp = dp[j];
      dp[j] = Math.min(
        dp[j] + 1,
        dp[j - 1] + 1,
        prev + (a[i - 1] === b[j - 1] ? 0 : 1),
      );
      prev = tmp;
    }
  }
  return dp[n];
}

/** Closest valid section within a small edit distance, else undefined. */
function closestSection(name: string): string | undefined {
  let best: string | undefined;
  let bestDist = Infinity;
  for (const section of VALID_SECTIONS) {
    const d = editDistance(name, section);
    if (d < bestDist) {
      bestDist = d;
      best = section;
    }
  }
  return bestDist <= 3 ? best : undefined;
}

/**
 * Validates section headers: a `***...***` line whose name is not one of the
 * known sections is an error, with a "Did you mean" hint when it's a near-miss.
 */
export function computeSectionDiagnostics(text: string): Diagnostic[] {
  const diagnostics: Diagnostic[] = [];
  const lines = getLines(text);
  // The most recent column-0 (top-level) section header — used to validate the
  // placement of nested `acceptance tests`.
  let currentTopSection = '';

  for (let lineIndex = 0; lineIndex < lines.length; lineIndex++) {
    const line = lines[lineIndex];
    const trimmed = line.trim();
    if (!SECTION_HEADER_RE.test(trimmed)) continue;

    const name = trimmed.replace(/\*/g, '').trim();
    const lower = name.toLowerCase();
    const indent = line.length - line.trimStart().length;
    const range = {
      start: { line: lineIndex, character: indent },
      end: { line: lineIndex, character: line.length },
    };

    if (lower === ACCEPTANCE_TESTS) {
      // Must be indented under a functionality inside ***functional specs***;
      // never a standalone section. It does not change the top-level section.
      let message: string | undefined;
      if (indent === 0) {
        message =
          '***acceptance tests*** cannot be a standalone section — indent it under a functionality in ***functional specs***.';
      } else if (currentTopSection !== 'functional specs') {
        message =
          '***acceptance tests*** is only allowed indented under a functionality in ***functional specs***.';
      }
      if (message) {
        diagnostics.push({
          range,
          severity: DiagnosticSeverity.Error,
          source: DIAGNOSTIC_SOURCE,
          code: ACCEPTANCE_TESTS_CODE,
          message,
        });
      }
      continue;
    }

    if (indent === 0) currentTopSection = lower;

    if (!TOP_SECTIONS.includes(lower)) {
      const suggestion = closestSection(lower);
      diagnostics.push({
        range,
        severity: DiagnosticSeverity.Error,
        source: DIAGNOSTIC_SOURCE,
        code: UNKNOWN_SECTION_CODE,
        message: suggestion
          ? `Unknown section ***${name}***. Did you mean ***${suggestion}***?`
          : `Unknown section ***${name}***. Valid sections: ${VALID_SECTIONS.map((s) => `***${s}***`).join(', ')}.`,
      });
    }
  }

  return diagnostics;
}
