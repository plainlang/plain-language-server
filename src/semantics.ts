/**
 * Cross-file (workspace-wide) diagnostics for ***plain concepts:
 *
 *  - **unused**   — a concept is defined but never referenced. Reported as a
 *                   Hint tagged Unnecessary (rendered greyed-out, like an
 *                   unused variable). Concepts listed in `exported_concepts:`
 *                   are exempt (they are used by importers).
 *  - **undefined** — a concept is referenced but not declared anywhere in the
 *                   workspace (nor listed in `required_concepts:`). An error.
 *  - **cyclic**   — concept definitions reference each other in a cycle
 *                   (`:A:` -> `:B:` -> `:A:`). An error on each concept in the
 *                   cycle.
 *
 * These require the whole-workspace index, so the server recomputes and
 * re-publishes them for every open document whenever the index changes.
 */

import {
  Diagnostic,
  DiagnosticSeverity,
  DiagnosticTag,
} from 'vscode-languageserver';
import { PreprocessingService } from './indexer';
import { BUILTIN_CONCEPTS, builtinCapitalizationMatch } from './builtins';

export const DIAGNOSTIC_SOURCE = 'plain';
export const CODE_UNUSED = 'concept-unused';
export const CODE_UNDEFINED = 'concept-undefined';
export const CODE_CYCLIC = 'concept-cyclic';
export const CODE_DID_YOU_MEAN = 'concept-did-you-mean';

/**
 * Finds every concept that participates in a reference cycle and returns, for
 * each, a representative cycle path starting and ending at that concept
 * (e.g. `['a', 'b', 'a']`). Only edges between defined concepts are followed.
 */
function detectCycles(
  graph: Map<string, Set<string>>,
  definedNames: Set<string>,
): Map<string, string[]> {
  const inCycle = new Map<string, string[]>();
  const color = new Map<string, number>(); // 1 = on stack, 2 = done
  const stack: string[] = [];

  const visit = (node: string): void => {
    color.set(node, 1);
    stack.push(node);
    for (const next of graph.get(node) ?? []) {
      if (!definedNames.has(next)) continue;
      if (color.get(next) === 1) {
        // Back-edge: the cycle is stack[indexOf(next) .. end].
        const cycle = stack.slice(stack.indexOf(next));
        for (let i = 0; i < cycle.length; i++) {
          const member = cycle[i];
          if (!inCycle.has(member)) {
            const rotated = [...cycle.slice(i), ...cycle.slice(0, i), member];
            inCycle.set(member, rotated);
          }
        }
      } else if (color.get(next) !== 2) {
        visit(next);
      }
    }
    stack.pop();
    color.set(node, 2);
  };

  for (const node of definedNames) {
    if (!color.get(node)) visit(node);
  }
  return inCycle;
}

/** `:name:` -> a range covering the whole token on its line. */
function tokenRange(line: number, character: number, name: string) {
  return {
    start: { line, character },
    end: { line, character: character + name.length + 2 },
  };
}

/**
 * Computes the unused / undefined / cyclic diagnostics for a single file, using
 * the workspace-wide model held by the indexer.
 */
export function computeSemanticDiagnostics(
  indexer: PreprocessingService,
  filePath: string,
): Diagnostic[] {
  const agg = indexer.getSemanticAggregate();
  const diagnostics: Diagnostic[] = [];
  const cycles = detectCycles(agg.graph, agg.definedNames);

  // --- unused & cyclic: anchored at declaration sites in this file ---
  for (const site of indexer.definitionSitesInFile(filePath)) {
    const name = site.concept;

    const cyclePath = cycles.get(name);
    if (cyclePath) {
      diagnostics.push({
        range: tokenRange(site.line, site.character, name),
        severity: DiagnosticSeverity.Error,
        source: DIAGNOSTIC_SOURCE,
        code: CODE_CYCLIC,
        message: `Cyclic concept definition: ${cyclePath
          .map((c) => `:${c}:`)
          .join(' → ')}.`,
      });
      continue; // a concept in a cycle is inherently "used", not unused
    }

    // Wrong capitalization of a built-in, e.g. declaring `:implementation:`.
    const builtinMatch = builtinCapitalizationMatch(name);
    if (builtinMatch) {
      diagnostics.push({
        range: tokenRange(site.line, site.character, name),
        severity: DiagnosticSeverity.Warning,
        source: DIAGNOSTIC_SOURCE,
        code: CODE_DID_YOU_MEAN,
        message: `:${name}: differs only in capitalization from the built-in concept :${builtinMatch}:. Did you mean :${builtinMatch}:?`,
      });
      continue;
    }

    const isUsed = agg.usedNames.has(name) || agg.exportedNames.has(name);
    if (!isUsed) {
      // Grey out the whole declaration line, like an unused statement.
      const declLine = site.content ?? '';
      const range = declLine
        ? {
            start: { line: site.line, character: 0 },
            end: { line: site.line, character: declLine.length },
          }
        : tokenRange(site.line, site.character, name);
      diagnostics.push({
        range,
        severity: DiagnosticSeverity.Hint,
        tags: [DiagnosticTag.Unnecessary],
        source: DIAGNOSTIC_SOURCE,
        code: CODE_UNUSED,
        message: `Concept :${name}: is defined but never used.`,
      });
    }
  }

  // --- undefined: anchored at usage sites in this file ---
  // A concept is "known" if defined anywhere in the workspace, listed in
  // `required_concepts:`, or provided by a resolvable `import:`. Concepts that
  // are still unknown (e.g. a typo, or an import that can't be resolved) are
  // flagged.
  const known = new Set<string>([
    ...BUILTIN_CONCEPTS.keys(),
    ...agg.definedNames,
    ...agg.requiredNames,
    ...indexer.importedConceptNames(filePath),
  ]);
  // Lowercased index of known names, for capitalization "did you mean" hints.
  const knownByLower = new Map<string, string>();
  for (const k of known) knownByLower.set(k.toLowerCase(), k);

  for (const site of indexer.usageSitesInFile(filePath)) {
    const name = site.concept;
    if (known.has(name)) continue;
    const suggestion = knownByLower.get(name.toLowerCase());
    diagnostics.push({
      range: tokenRange(site.line, site.character, name),
      severity: DiagnosticSeverity.Error,
      source: DIAGNOSTIC_SOURCE,
      code: CODE_UNDEFINED,
      message: suggestion
        ? `Concept :${name}: is used but never defined. Did you mean :${suggestion}:?`
        : `Concept :${name}: is used but never defined (missing concept definition).`,
    });
  }

  return diagnostics;
}
