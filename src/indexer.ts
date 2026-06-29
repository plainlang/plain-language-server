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
}

interface ConceptIndex {
  [conceptName: string]: ConceptDefinition[];
}

interface FileProcessingResult {
  filePath: string;
  definedConcepts: ConceptDefinition[];
  usedConcepts: ConceptDefinition[];
  error?: string;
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
 * Walk a file's contents and pull out every concept occurrence that appears
 * in prose (i.e. NOT in a `***definitions***` list). Adjacent indented lines
 * are merged with their preceding non-indented line so multi-line spec
 * paragraphs are attributed to their starting line, matching the original
 * preprocessor exactly.
 */
function extractUsedConcepts(
  filePath: string,
  content: string,
): ConceptDefinition[] {
  const concepts: ConceptDefinition[] = [];
  const lines = content.split('\n');
  let currentSection = '';
  let prevSpecText = '';
  let currentLineIndex = 0;

  for (let lineIndex = 0; lineIndex < lines.length; lineIndex++) {
    const line = lines[lineIndex];
    const trimmedLine = line.trim();

    if (SECTION_HEADER_RE.test(trimmedLine)) {
      currentSection = trimmedLine.replace(/\*/g, '').toLowerCase().trim();
      continue;
    }

    const hasIndentation = /^\s+/.test(line);
    if (hasIndentation) {
      prevSpecText += line + '\n';
      continue;
    } else {
      prevSpecText = line;
      currentLineIndex = lineIndex;
    }

    const seen = new Set<string>();
    let match: RegExpExecArray | null;
    CONCEPT_TOKEN_RE.lastIndex = 0;
    while ((match = CONCEPT_TOKEN_RE.exec(prevSpecText)) !== null) {
      const conceptName = match[0].slice(1, -1);
      if (seen.has(conceptName)) {
        continue;
      }
      seen.add(conceptName);
      concepts.push({
        concept: conceptName,
        filePath,
        line: currentLineIndex,
        character: match.index,
        content: prevSpecText,
        section: currentSection,
      });
    }

    prevSpecText = '';
  }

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

    const definitionMatch = trimmedLine.match(DEFINITION_LINE_RE);
    if (!definitionMatch) {
      continue;
    }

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
      });
    }
  }

  return concepts;
}

function processFile(filePath: string, log: Logger): FileProcessingResult {
  try {
    const content = fs.readFileSync(filePath, 'utf8');
    return {
      filePath,
      definedConcepts: extractDefinedConcepts(filePath, content),
      usedConcepts: extractUsedConcepts(filePath, content),
    };
  } catch (error) {
    log(`Error processing file ${filePath}: ${String(error)}`);
    return {
      filePath,
      definedConcepts: [],
      usedConcepts: [],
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
  }
}
