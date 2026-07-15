/**
 * Folding ranges for .plain files: each `***section***` header folds the whole
 * section, from the header down to its last non-blank line (i.e. up to the next
 * header or end of file), like collapsing a Markdown heading.
 *
 * NOTE: as of this writing Zed does not request `textDocument/foldingRange`
 * (zed-industries/zed#28091) — it folds via tree-sitter — so this benefits
 * VS Code / Cursor (which have their own port) and any other LSP client that
 * does consume folding ranges.
 */

import { FoldingRange } from 'vscode-languageserver';

const SECTION_HEADER = /^\*\*\*[^*]+\*\*\*$/;

export function computeFoldingRanges(text: string): FoldingRange[] {
  const lines = text.split('\n');
  const ranges: FoldingRange[] = [];
  let sectionStart = -1;
  let lastContent = -1;

  const flush = () => {
    if (sectionStart !== -1 && lastContent > sectionStart) {
      ranges.push(FoldingRange.create(sectionStart, lastContent));
    }
  };

  for (let i = 0; i < lines.length; i++) {
    const trimmed = lines[i].trim();
    if (SECTION_HEADER.test(trimmed)) {
      flush();
      sectionStart = i;
      lastContent = i;
    } else if (sectionStart !== -1 && trimmed !== '') {
      lastContent = i;
    }
  }
  flush();

  return ranges;
}
