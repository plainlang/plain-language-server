/**
 * Concept indexer for ***plain workspaces.
 *
 * This module is a direct port of the original VS Code `PreprocessingService`
 * from `plain/src/preprocessor.ts`. The behaviour (regexes, section logic,
 * how definitions are differentiated from usages) is intentionally identical
 * so that the LSP returns the same results the VS Code extension does.
 *
 * The only thing we strip out is the `vscode.*` API surface: scanning is
 * done with plain Node `fs`/`path`, logging is delegated to a caller-supplied
 * function, and there is no `OutputChannel`.
 */

import * as fs from 'fs';
import * as path from 'path';

// ---------------------------------------------------------------------------
// Types
// ---------------------------------------------------------------------------

export interface ConceptDefinition {
  /** The concept name, without the surrounding colons (e.g. `user_profile`). */
  concept: string;
  /** Absolute filesystem path to the `.plain` file containing the occurrence. */
  filePath: string;
  /** Zero-based line index. */
  line: number;
  /** Zero-based column index of the opening colon. */
  character: number;
  /** The line (or merged spec block) that contained the occurrence. */
  content?: string;
  /** Lowercased section name, or empty string if no section was active. */
  section?: string;
  /**
   * For a *definition*, the last line/character of its block — the declaration
   * line plus any indented continuation lines beneath it. Used to grey the
   * whole definition when it is unused.
   */
  endLine?: number;
  endCharacter?: number;
  /**
   * For a *usage*, every position at which this concept token appears within
   * the logical statement (the non-indented line plus its indented children).
   * The index keeps one entry per concept per statement (so hover / navigation
   * / rename see a statement once), but the undefined diagnostic flags every
   * occurrence. Includes the primary (line, character).
   */
  occurrences?: { line: number; character: number }[];
}

interface ConceptIndex {
  [conceptName: string]: ConceptDefinition[];
}

interface FileProcessingResult {
  filePath: string;
  definedConcepts: ConceptDefinition[];
  usedConcepts: ConceptDefinition[];
  semantics: FileSemantics;
  error?: string;
}

/**
 * Per-file semantic facts used for cross-file diagnostics (unused / undefined /
 * cyclic concepts). Kept separate from the occurrence indexes because they
 * describe relationships rather than locations.
 */
export interface FileSemantics {
  /** Edges `[a, b]`: concept `a`'s definition references concept `b`. */
  edges: Array<[string, string]>;
  /** Concepts actually *used* (referenced outside their own definition). */
  used: string[];
  /** Concept names listed in the `exported_concepts:` frontmatter key. */
  exported: string[];
  /** Concept names listed in the `required_concepts:` frontmatter key. */
  required: string[];
  /** File identifiers listed in the `import:` frontmatter key. */
  imports: string[];
}

const EMPTY_SEMANTICS: FileSemantics = {
  edges: [],
  used: [],
  exported: [],
  required: [],
  imports: [],
};

/** Aggregated, workspace-wide semantic model derived from every file. */
export interface SemanticAggregate {
  /** Every concept declared in a definitions section, anywhere. */
  definedNames: Set<string>;
  /** Every concept referenced outside its own definition, anywhere. */
  usedNames: Set<string>;
  /** Union of all `exported_concepts:`. */
  exportedNames: Set<string>;
  /** Union of all `required_concepts:`. */
  requiredNames: Set<string>;
  /** Reference graph: concept -> concepts its definition references. */
  graph: Map<string, Set<string>>;
}

export type Logger = (message: string) => void;

// ---------------------------------------------------------------------------
// Regexes
// ---------------------------------------------------------------------------

/**
 * Matches a `:identifier:` token anywhere in a string. Mirrors the Python
 * preprocessor regex: `:[+\-\.0-9A-Z_a-z]+:`.
 */
const CONCEPT_TOKEN_RE = /:[+\-.0-9A-Z_a-z]+:/g;

/** Matches a section marker line like `***definitions***`. */
const SECTION_HEADER_RE = /^\*\*\*[^*]+\*\*\*$/;

/**
 * Matches the start of a definition list item:
 *   `- :concept_a:, :concept_b:, :concept_c:`
 */
const DEFINITION_LINE_RE = /^-\s(:[^:]+:)(?:,\s*:[^:]+:)*/;

/** Strict concept-name validation. Matches the Python preprocessor. */
const VALID_CONCEPT_RE = /^:[+\-.0-9A-Z_a-z]+:$/;

const IGNORED_DIRS = new Set([
  'node_modules',
  '.git',
  'dist',
  'build',
  'out',
  '.vscode',
]);

// ---------------------------------------------------------------------------
// Helpers
// ---------------------------------------------------------------------------

function shouldIgnoreDirectory(name: string): boolean {
  return IGNORED_DIRS.has(name) || name.startsWith('.');
}

/** Recursively collect every `.plain` file rooted at `dirPath`. */
function scanDirectory(dirPath: string): string[] {
  const out: string[] = [];
  let entries: fs.Dirent[];
  try {
    entries = fs.readdirSync(dirPath, { withFileTypes: true });
  } catch {
    return out;
  }
  for (const entry of entries) {
    const full = path.join(dirPath, entry.name);
    if (entry.isDirectory()) {
      if (!shouldIgnoreDirectory(entry.name)) {
        out.push(...scanDirectory(full));
      }
    } else if (entry.isFile() && entry.name.endsWith('.plain')) {
      out.push(full);
    }
  }
  return out;
}

/**
 * Walk a file's contents and pull out every concept occurrence used in spec
 * text. A "logical statement" is a non-indented line together with all the
 * indented continuation lines beneath it (an indented block is part of its
 * parent list item). Concepts are collected per statement and reported once
 * each — so a concept mentioned several times within the same statement yields
 * a single usage — but each is attributed to the actual line and column where
 * it first appears, so navigation lands on the concept itself.
 */
function extractUsedConcepts(
  filePath: string,
  content: string,
): ConceptDefinition[] {
  const concepts: ConceptDefinition[] = [];
  const lines = content.split('\n');
  let currentSection = '';

  // The lines making up the current logical statement, plus the section it
  // belongs to. Flushed when a new statement starts, a section changes, or the
  // file ends.
  let block: { lineIndex: number; text: string }[] = [];
  let blockSection = '';

  const flushBlock = (): void => {
    if (block.length === 0) return;
    const blockText = block.map((entry) => entry.text).join('\n');
    // One index entry per concept per statement (first occurrence wins), but
    // every position is recorded on `occurrences` so the undefined diagnostic
    // can flag each one.
    const byConcept = new Map<string, ConceptDefinition>();
    for (const { lineIndex, text } of block) {
      CONCEPT_TOKEN_RE.lastIndex = 0;
      let match: RegExpExecArray | null;
      while ((match = CONCEPT_TOKEN_RE.exec(text)) !== null) {
        const conceptName = match[0].slice(1, -1);
        const existing = byConcept.get(conceptName);
        if (existing) {
          existing.occurrences!.push({ line: lineIndex, character: match.index });
          continue;
        }
        byConcept.set(conceptName, {
          concept: conceptName,
          filePath,
          line: lineIndex,
          character: match.index,
          content: blockText,
          section: blockSection,
          occurrences: [{ line: lineIndex, character: match.index }],
        });
      }
    }
    for (const concept of byConcept.values()) {
      concepts.push(concept);
    }
    block = [];
  };

  for (let lineIndex = 0; lineIndex < lines.length; lineIndex++) {
    const line = lines[lineIndex];
    const trimmedLine = line.trim();

    if (SECTION_HEADER_RE.test(trimmedLine)) {
      flushBlock();
      currentSection = trimmedLine.replace(/\*/g, '').toLowerCase().trim();
      continue;
    }

    const hasIndentation = /^\s+/.test(line);
    if (hasIndentation) {
      // Continuation of the current statement. If there is no parent line
      // (an indented line opens the block), it still forms its own statement.
      if (block.length === 0) blockSection = currentSection;
      block.push({ lineIndex, text: line });
      continue;
    }

    // A non-indented line ends the previous statement and starts a new one.
    flushBlock();
    blockSection = currentSection;
    block.push({ lineIndex, text: line });
  }
  flushBlock();

  return concepts;
}

/**
 * Walk a file and pull out concept *definitions*: bullet items under
 * `***definitions***` of the form `- :concept_a:, :concept_b:`.
 */
function extractDefinedConcepts(
  filePath: string,
  content: string,
): ConceptDefinition[] {
  const concepts: ConceptDefinition[] = [];
  const lines = content.split('\n');

  let inDefinitionsSection = false;
  let currentSection = '';

  for (let lineIndex = 0; lineIndex < lines.length; lineIndex++) {
    const line = lines[lineIndex];
    const trimmedLine = line.trim();

    if (SECTION_HEADER_RE.test(trimmedLine)) {
      currentSection = trimmedLine.replace(/\*/g, '').toLowerCase().trim();
      inDefinitionsSection = currentSection === 'definitions';
      continue;
    }

    if (!inDefinitionsSection) {
      continue;
    }

    // Nested sub-items (indented by more than one space) are free-form detail
    // lines that further clarify the preceding declaration — not new concept
    // declarations. Skip them so a concept isn't recorded as defined twice.
    const firstNonWs = line.search(/\S/);
    if (firstNonWs > 1) {
      continue;
    }

    const definitionMatch = trimmedLine.match(DEFINITION_LINE_RE);
    if (!definitionMatch) {
      continue;
    }

    // The definition block spans the declaration line plus every indented,
    // non-blank continuation line beneath it (e.g. an attribute list).
    let endLine = lineIndex;
    for (let j = lineIndex + 1; j < lines.length; j++) {
      if (/^\s+\S/.test(lines[j])) {
        endLine = j;
      } else {
        break;
      }
    }
    const endCharacter = lines[endLine].length;

    const candidates = definitionMatch[0].match(/:([^:]+):/g) ?? [];
    for (const candidate of candidates) {
      if (!VALID_CONCEPT_RE.test(candidate)) {
        continue;
      }
      const conceptName = candidate.slice(1, -1);
      // `indexOf` on the *original* (non-trimmed) line so the column is
      // accurate even when the bullet is indented.
      const character = line.indexOf(candidate);
      concepts.push({
        concept: conceptName,
        filePath,
        line: lineIndex,
        character,
        content: line,
        section: currentSection,
        endLine,
        endCharacter,
      });
    }
  }

  return concepts;
}

/** Strip quotes, brackets and surrounding colons from a frontmatter list item. */
function cleanConceptName(raw: string): string {
  return raw
    .trim()
    .replace(/^\[|\]$/g, '')
    .replace(/^["']|["']$/g, '')
    .replace(/^:+|:+$/g, '')
    .trim();
}

/**
 * Reads a list-valued frontmatter key (`exported_concepts:` /
 * `required_concepts:`) and returns the concept names it lists. Handles both
 * the block form (`key:` then `- name` / `- :name:` lines) and the inline form
 * (`key: [":App:", other]`).
 */
function parseFrontmatterList(lines: string[], key: string): string[] {
  if (!lines[0] || lines[0].trim() !== '---') return [];
  let end = -1;
  for (let i = 1; i < lines.length; i++) {
    if (lines[i].trim() === '---') {
      end = i;
      break;
    }
  }
  if (end === -1) return [];

  const names: string[] = [];
  const keyRe = new RegExp(`^${key}\\s*:(.*)$`);
  for (let i = 1; i < end; i++) {
    const match = lines[i].match(keyRe);
    if (!match) continue;
    const rest = match[1].trim();
    if (rest) {
      // Inline list: `[":App:", other]` or a bare single value.
      for (const part of rest.replace(/^\[|\]$/g, '').split(',')) {
        const name = cleanConceptName(part);
        if (name) names.push(name);
      }
    } else {
      // Block list: subsequent indented `- item` lines until the next key.
      for (let j = i + 1; j < end; j++) {
        if (/^\s*-\s+/.test(lines[j])) {
          const name = cleanConceptName(lines[j].replace(/^\s*-\s+/, ''));
          if (name) names.push(name);
        } else if (/^\S/.test(lines[j])) {
          break;
        }
      }
    }
  }
  return names;
}

/**
 * Extracts the semantic relationships from a file: which concept each
 * definition references (for cycle detection and "used" tracking), which
 * concepts are actually used, and the exported/required frontmatter lists.
 * Uses the same statement-folding rule as {@link extractUsedConcepts}.
 */
function extractSemantics(filePath: string, content: string): FileSemantics {
  const lines = content.split('\n');
  const edges: Array<[string, string]> = [];
  const used = new Set<string>();

  // Skip the frontmatter block so keys like `import:` and even a
  // `exported_concepts: [":App:"]` token are not mistaken for spec usage.
  let fmEnd = -1;
  if (lines[0] && lines[0].trim() === '---') {
    for (let i = 1; i < lines.length; i++) {
      if (lines[i].trim() === '---') {
        fmEnd = i;
        break;
      }
    }
  }

  let currentSection = '';
  let block: { lineIndex: number; text: string }[] = [];
  let blockSection = '';

  const flush = (): void => {
    if (block.length === 0) return;
    const declared: string[] = [];
    if (blockSection === 'definitions') {
      const declMatch = block[0].text.trim().match(DEFINITION_LINE_RE);
      if (declMatch) {
        for (const candidate of declMatch[0].match(/:([^:]+):/g) ?? []) {
          if (VALID_CONCEPT_RE.test(candidate)) {
            declared.push(candidate.slice(1, -1));
          }
        }
      }
    }
    const all = new Set<string>();
    for (const { text } of block) {
      CONCEPT_TOKEN_RE.lastIndex = 0;
      let match: RegExpExecArray | null;
      while ((match = CONCEPT_TOKEN_RE.exec(text)) !== null) {
        all.add(match[0].slice(1, -1));
      }
    }
    if (blockSection === 'definitions') {
      // Concepts referenced by (but not co-declared in) this definition.
      const refs = [...all].filter((name) => !declared.includes(name));
      for (const from of declared) {
        for (const to of refs) edges.push([from, to]);
      }
      for (const to of refs) used.add(to);
    } else {
      for (const name of all) used.add(name);
    }
    block = [];
  };

  for (let i = 0; i < lines.length; i++) {
    if (i <= fmEnd) continue;
    const line = lines[i];
    const trimmed = line.trim();
    if (SECTION_HEADER_RE.test(trimmed)) {
      flush();
      currentSection = trimmed.replace(/\*/g, '').toLowerCase().trim();
      continue;
    }
    if (/^\s+/.test(line)) {
      if (block.length === 0) blockSection = currentSection;
      block.push({ lineIndex: i, text: line });
      continue;
    }
    flush();
    blockSection = currentSection;
    block.push({ lineIndex: i, text: line });
  }
  flush();

  return {
    edges,
    used: [...used],
    exported: parseFrontmatterList(lines, 'exported_concepts'),
    required: parseFrontmatterList(lines, 'required_concepts'),
    imports: parseFrontmatterList(lines, 'import'),
  };
}

/** Concept names a file declares (in definitions) or exports. */
function definedAndExportedNames(content: string): string[] {
  const names = new Set<string>();
  for (const concept of extractDefinedConcepts('', content)) {
    names.add(concept.concept);
  }
  for (const name of parseFrontmatterList(content.split('\n'), 'exported_concepts')) {
    names.add(name);
  }
  return [...names];
}

/** Folders (relative to a file) searched when resolving an `import:` entry. */
const IMPORT_SEARCH_FOLDERS = ['', 'template', 'templates', 'imports'];

function processFile(filePath: string, log: Logger): FileProcessingResult {
  try {
    const content = fs.readFileSync(filePath, 'utf8');
    return {
      filePath,
      definedConcepts: extractDefinedConcepts(filePath, content),
      usedConcepts: extractUsedConcepts(filePath, content),
      semantics: extractSemantics(filePath, content),
    };
  } catch (error) {
    log(`Error processing file ${filePath}: ${String(error)}`);
    return {
      filePath,
      definedConcepts: [],
      usedConcepts: [],
      semantics: EMPTY_SEMANTICS,
      error: String(error),
    };
  }
}

// ---------------------------------------------------------------------------
// Public service
// ---------------------------------------------------------------------------

/**
 * Maintains an in-memory index of concept definitions and usages across all
 * `.plain` files in one or more workspace roots. Supports full rebuilds,
 * single-file refresh (for save/change events), and lookup by concept name.
 */
export class PreprocessingService {
  private definedConceptIndex: ConceptIndex = {};
  private usedConceptIndex: ConceptIndex = {};
  /** Per-file semantic facts, keyed by absolute path. */
  private fileSemantics = new Map<string, FileSemantics>();
  private workspaceRoots: string[] = [];
  /** In-memory overrides for files whose buffer is open in the editor. */
  private openFiles = new Map<string, string>();
  private isIndexing = false;

  constructor(private log: Logger = () => {}) {}

  setWorkspaceRoots(roots: string[]): void {
    // Strip duplicates while preserving order.
    this.workspaceRoots = Array.from(new Set(roots.filter(Boolean)));
  }

  /**
   * Records the latest in-memory content for an open `.plain` file. The
   * indexer will use this content instead of reading from disk when the path
   * matches.
   */
  setOpenFileContent(filePath: string, content: string): void {
    this.openFiles.set(filePath, content);
  }

  clearOpenFileContent(filePath: string): void {
    this.openFiles.delete(filePath);
  }

  async initialize(): Promise<void> {
    this.log('Starting preprocessing: scanning workspace for .plain files...');
    await this.rebuildIndex();
  }

  async rebuildIndex(): Promise<void> {
    if (this.isIndexing) {
      this.log('Indexing already in progress, skipping...');
      return;
    }
    this.isIndexing = true;
    this.definedConceptIndex = {};
    this.usedConceptIndex = {};
    this.fileSemantics.clear();

    try {
      const files = this.collectPlainFiles();
      if (files.length === 0) {
        this.log('No .plain files found in workspace.');
        return;
      }

      const results: FileProcessingResult[] = [];
      for (const filePath of files) {
        results.push(this.processFileWithOverlay(filePath));
      }
      this.applyResults(results);

      const totalConcepts = Object.keys(this.definedConceptIndex).length;
      this.log(
        `Preprocessing complete: indexed ${totalConcepts} unique concepts from ${files.length} files`,
      );
    } catch (error) {
      this.log(`Error during preprocessing: ${String(error)}`);
    } finally {
      this.isIndexing = false;
    }
  }

  /**
   * Re-index a single file, replacing any previously stored concepts from it
   * with the latest contents.
   */
  async processFileUpdate(filePath: string): Promise<void> {
    if (!filePath.endsWith('.plain')) {
      return;
    }
    this.removeConceptsFromFile(filePath);
    const result = this.processFileWithOverlay(filePath);
    this.applyResults([result]);
  }

  findConceptDefinition(conceptName: string): ConceptDefinition[] {
    return this.definedConceptIndex[conceptName] ?? [];
  }

  findConceptUsage(conceptName: string): ConceptDefinition[] {
    return this.usedConceptIndex[conceptName] ?? [];
  }

  /**
   * Usages of a concept EXCLUDING occurrences on its own declaration line(s).
   * `usedConceptIndex` records every `:concept:` token, including the one on a
   * concept's `- :concept:` declaration line (rename needs that). For hover /
   * go-to-definition ("where is this *used*") the concept's own declaration is
   * not a usage, so filter it out.
   */
  findConceptUsageExcludingDefinition(conceptName: string): ConceptDefinition[] {
    const usages = this.usedConceptIndex[conceptName] ?? [];
    const defs = this.definedConceptIndex[conceptName] ?? [];
    if (defs.length === 0) return usages;
    const declLines = new Set(defs.map((d) => `${d.filePath} ${d.line}`));
    return usages.filter((u) => !declLines.has(`${u.filePath} ${u.line}`));
  }

  // -------------------------------------------------------------------------
  // Internals
  // -------------------------------------------------------------------------

  private collectPlainFiles(): string[] {
    const out: string[] = [];
    for (const root of this.workspaceRoots) {
      out.push(...scanDirectory(root));
    }
    // Open files might live outside the workspace roots (e.g. user opened a
    // single .plain file); index those too so hover/definition still works.
    for (const filePath of this.openFiles.keys()) {
      if (!out.includes(filePath)) {
        out.push(filePath);
      }
    }
    return out;
  }

  private processFileWithOverlay(filePath: string): FileProcessingResult {
    const overlay = this.openFiles.get(filePath);
    if (overlay !== undefined) {
      return {
        filePath,
        definedConcepts: extractDefinedConcepts(filePath, overlay),
        usedConcepts: extractUsedConcepts(filePath, overlay),
        semantics: extractSemantics(filePath, overlay),
      };
    }
    return processFile(filePath, this.log);
  }

  private applyResults(results: FileProcessingResult[]): void {
    for (const result of results) {
      if (result.error) continue;
      for (const concept of result.definedConcepts) {
        (this.definedConceptIndex[concept.concept] ??= []).push(concept);
      }
      for (const concept of result.usedConcepts) {
        (this.usedConceptIndex[concept.concept] ??= []).push(concept);
      }
      this.fileSemantics.set(result.filePath, result.semantics);
    }
  }

  private removeConceptsFromFile(filePath: string): void {
    for (const map of [this.definedConceptIndex, this.usedConceptIndex]) {
      for (const conceptName of Object.keys(map)) {
        map[conceptName] = map[conceptName].filter(
          (c) => c.filePath !== filePath,
        );
        if (map[conceptName].length === 0) {
          delete map[conceptName];
        }
      }
    }
    this.fileSemantics.delete(filePath);
  }

  // -------------------------------------------------------------------------
  // Semantic model accessors (used by cross-file diagnostics)
  // -------------------------------------------------------------------------

  /** True if the concept is declared in a definitions section anywhere. */
  isConceptDefined(conceptName: string): boolean {
    return this.definedConceptIndex[conceptName] !== undefined;
  }

  /** True if the file declares any `import:` entries in its frontmatter. */
  fileHasImports(filePath: string): boolean {
    return (this.fileSemantics.get(filePath)?.imports.length ?? 0) > 0;
  }

  /**
   * Concept names provided by a file's resolved `import:` entries. Each import
   * is resolved to `<identifier>.plain` in the file's directory or a
   * template/templates/imports subfolder; the concepts it declares or exports
   * are then treated as known. (Imports that live inside the workspace are also
   * covered by the global index; this additionally handles imports on disk but
   * outside the scanned roots.)
   */
  importedConceptNames(filePath: string): Set<string> {
    const result = new Set<string>();
    const semantics = this.fileSemantics.get(filePath);
    if (!semantics) return result;

    const dir = path.dirname(filePath);
    for (const entry of semantics.imports) {
      const fileName = entry.endsWith('.plain') ? entry : `${entry}.plain`;
      for (const folder of IMPORT_SEARCH_FOLDERS) {
        const candidate = path.join(dir, folder, fileName);
        try {
          if (fs.statSync(candidate).isFile()) {
            const content = fs.readFileSync(candidate, 'utf8');
            for (const name of definedAndExportedNames(content)) result.add(name);
            break;
          }
        } catch {
          // Not found at this location; try the next search folder.
        }
      }
    }
    return result;
  }

  /** Declaration sites of concepts declared in the given file. */
  definitionSitesInFile(filePath: string): ConceptDefinition[] {
    const sites: ConceptDefinition[] = [];
    for (const occurrences of Object.values(this.definedConceptIndex)) {
      for (const site of occurrences) {
        if (site.filePath === filePath) sites.push(site);
      }
    }
    return sites;
  }

  /** Concept usage sites (occurrences) in the given file. */
  usageSitesInFile(filePath: string): ConceptDefinition[] {
    const sites: ConceptDefinition[] = [];
    for (const occurrences of Object.values(this.usedConceptIndex)) {
      for (const site of occurrences) {
        if (site.filePath === filePath) sites.push(site);
      }
    }
    return sites;
  }

  /** Builds the workspace-wide semantic model from every indexed file. */
  getSemanticAggregate(): SemanticAggregate {
    const usedNames = new Set<string>();
    const exportedNames = new Set<string>();
    const requiredNames = new Set<string>();
    const graph = new Map<string, Set<string>>();

    for (const semantics of this.fileSemantics.values()) {
      for (const name of semantics.used) usedNames.add(name);
      for (const name of semantics.exported) exportedNames.add(name);
      for (const name of semantics.required) requiredNames.add(name);
      for (const [from, to] of semantics.edges) {
        (graph.get(from) ?? graph.set(from, new Set()).get(from)!).add(to);
      }
    }

    return {
      definedNames: new Set(Object.keys(this.definedConceptIndex)),
      usedNames,
      exportedNames,
      requiredNames,
      graph,
    };
  }
}
