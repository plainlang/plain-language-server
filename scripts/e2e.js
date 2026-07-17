#!/usr/bin/env node
/**
 * Integration smoke test: spin up the server, point it at the fixtures
 * directory, then make hover / definition / rename requests against the
 * sample file. Asserts the responses look right.
 */

const { spawn } = require('child_process');
const path = require('path');
const fs = require('fs');
const { pathToFileURL } = require('url');

const ROOT = path.join(__dirname, 'fixtures');
const SAMPLE = path.join(ROOT, 'defs.plain');
const SAMPLE_URI = pathToFileURL(SAMPLE).href;
const SAMPLE_TEXT = fs.readFileSync(SAMPLE, 'utf8');

const BAD_SAMPLE = path.join(ROOT, 'bad-defs.plain');
const BAD_SAMPLE_URI = pathToFileURL(BAD_SAMPLE).href;
const BAD_SAMPLE_TEXT = fs.readFileSync(BAD_SAMPLE, 'utf8');

const FOLDED_SAMPLE = path.join(ROOT, 'folded.plain');
const FOLDED_SAMPLE_URI = pathToFileURL(FOLDED_SAMPLE).href;
const FOLDED_SAMPLE_TEXT = fs.readFileSync(FOLDED_SAMPLE, 'utf8');

const SEM_SAMPLE = path.join(ROOT, 'semantics.plain');
const SEM_SAMPLE_URI = pathToFileURL(SEM_SAMPLE).href;
const SEM_SAMPLE_TEXT = fs.readFileSync(SEM_SAMPLE, 'utf8');

const IMPORTS_SAMPLE = path.join(ROOT, 'imports.plain');
const IMPORTS_SAMPLE_URI = pathToFileURL(IMPORTS_SAMPLE).href;
const IMPORTS_SAMPLE_TEXT = fs.readFileSync(IMPORTS_SAMPLE, 'utf8');

const BUILTINS_SAMPLE = path.join(ROOT, 'builtins.plain');
const BUILTINS_SAMPLE_URI = pathToFileURL(BUILTINS_SAMPLE).href;
const BUILTINS_SAMPLE_TEXT = fs.readFileSync(BUILTINS_SAMPLE, 'utf8');

const SECTIONS_SAMPLE = path.join(ROOT, 'sections.plain');
const SECTIONS_SAMPLE_URI = pathToFileURL(SECTIONS_SAMPLE).href;
const SECTIONS_SAMPLE_TEXT = fs.readFileSync(SECTIONS_SAMPLE, 'utf8');

const ACCEPTANCE_SAMPLE = path.join(ROOT, 'acceptance.plain');
const ACCEPTANCE_SAMPLE_URI = pathToFileURL(ACCEPTANCE_SAMPLE).href;
const ACCEPTANCE_SAMPLE_TEXT = fs.readFileSync(ACCEPTANCE_SAMPLE, 'utf8');

const UNUSED_BLOCK_SAMPLE = path.join(ROOT, 'unused-block.plain');
const UNUSED_BLOCK_SAMPLE_URI = pathToFileURL(UNUSED_BLOCK_SAMPLE).href;
const UNUSED_BLOCK_SAMPLE_TEXT = fs.readFileSync(UNUSED_BLOCK_SAMPLE, 'utf8');

const DUPLICATE_SAMPLE = path.join(ROOT, 'duplicate.plain');
const DUPLICATE_SAMPLE_URI = pathToFileURL(DUPLICATE_SAMPLE).href;
const DUPLICATE_SAMPLE_TEXT = fs.readFileSync(DUPLICATE_SAMPLE, 'utf8');

const server = spawn(process.execPath, [
  path.join(__dirname, '..', 'out', 'cli.js'),
  '--stdio',
]);

let buf = Buffer.alloc(0);
let nextId = 1;
const pending = new Map();
// Latest diagnostics the server pushed for each document URI.
const diagnosticsByUri = new Map();

function send(method, params, isNotification = false) {
  const msg = { jsonrpc: '2.0', method, params };
  if (!isNotification) {
    msg.id = nextId++;
  }
  const json = JSON.stringify(msg);
  const header = `Content-Length: ${Buffer.byteLength(json, 'utf8')}\r\n\r\n`;
  server.stdin.write(header + json);
  if (!isNotification) {
    return new Promise((resolve) => pending.set(msg.id, resolve));
  }
}

server.stdout.on('data', (chunk) => {
  // LSP frames are byte-length-prefixed; parse on a Buffer so multi-byte UTF-8
  // in messages (e.g. "→") doesn't desync the stream.
  buf = Buffer.concat([buf, chunk]);
  while (true) {
    const headerEnd = buf.indexOf('\r\n\r\n');
    if (headerEnd === -1) return;
    const header = buf.slice(0, headerEnd).toString('ascii');
    const m = header.match(/Content-Length: (\d+)/);
    if (!m) return;
    const len = parseInt(m[1], 10);
    const bodyStart = headerEnd + 4;
    if (buf.length < bodyStart + len) return;
    const body = JSON.parse(buf.slice(bodyStart, bodyStart + len).toString('utf8'));
    buf = buf.slice(bodyStart + len);
    if (body.method === 'textDocument/publishDiagnostics') {
      diagnosticsByUri.set(body.params.uri, body.params.diagnostics);
    }
    if (body.id != null && pending.has(body.id)) {
      pending.get(body.id)(body);
      pending.delete(body.id);
    }
  }
});

server.stderr.on('data', (d) => process.stderr.write(d));

function assert(cond, msg) {
  if (!cond) {
    console.error('FAIL: ' + msg);
    server.kill();
    process.exit(1);
  } else {
    console.log('OK: ' + msg);
  }
}

(async () => {
  await send('initialize', {
    processId: process.pid,
    rootUri: pathToFileURL(ROOT).href,
    capabilities: {},
    workspaceFolders: [{ uri: pathToFileURL(ROOT).href, name: 'fixtures' }],
  });
  send('initialized', {}, true);

  send(
    'textDocument/didOpen',
    {
      textDocument: {
        uri: SAMPLE_URI,
        languageId: 'plain',
        version: 1,
        text: SAMPLE_TEXT,
      },
    },
    true,
  );

  // Wait for the debounced reindex (500ms) to settle.
  await new Promise((r) => setTimeout(r, 800));

  // 1. Definition: cursor on `:user_profile:` USAGE (line 15, the
  //    implementation reqs sentence) should jump to the DEFINITION on line 10.
  const defResp = await send('textDocument/definition', {
    textDocument: { uri: SAMPLE_URI },
    position: { line: 15, character: 5 }, // inside "user_profile"
  });
  const defs = defResp.result ?? [];
  assert(defs.length === 1, `definition returns one location (got ${defs.length})`);
  assert(defs[0].range.start.line === 10, `definition lands on line 10 (got ${defs[0].range.start.line})`);

  // 2. Definition: cursor on the DEFINITION bullet of `:user_profile:` returns
  //    its USAGES, excluding the concept's own declaration line (line 10) — a
  //    declaration is not a usage.
  const fromDefResp = await send('textDocument/definition', {
    textDocument: { uri: SAMPLE_URI },
    position: { line: 10, character: 4 }, // "user_profile" inside ":user_profile:"
  });
  const fromDefs = fromDefResp.result ?? [];
  assert(fromDefs.length >= 1, `from-definition returns usages (got ${fromDefs.length})`);
  const usageLines = fromDefs.map((d) => d.range.start.line).sort();
  assert(usageLines.includes(15), `usage list includes line 15 (got ${JSON.stringify(usageLines)})`);
  assert(
    !usageLines.includes(10),
    `the concept's own declaration line is not listed as a usage (got ${JSON.stringify(usageLines)})`,
  );

  // 3. Hover on a USAGE: the header labels the cursor location ("Used
  //    concept"), and the body lists where it is *defined*. Matches the
  //    original VS Code provider verbatim.
  const hoverResp = await send('textDocument/hover', {
    textDocument: { uri: SAMPLE_URI },
    position: { line: 15, character: 5 },
  });
  const hoverValue = hoverResp.result?.contents?.value ?? '';
  assert(hoverValue.includes('Used concept'), 'hover labels usage as "Used concept"');
  assert(hoverValue.includes('Defined in'), 'hover body points at the definition file');
  assert(hoverValue.includes('user_profile'), 'hover mentions the concept name');

  // 4. PrepareRename should succeed on a known concept.
  const prepResp = await send('textDocument/prepareRename', {
    textDocument: { uri: SAMPLE_URI },
    position: { line: 15, character: 5 },
  });
  assert(prepResp.result, 'prepareRename returns a range');
  assert(prepResp.result.placeholder === 'user_profile', 'placeholder is user_profile');

  // 5. Rename: should produce one TextEdit covering ONLY the concept name on
  //    line 15 (definitions intentionally not touched - matches original).
  const renameResp = await send('textDocument/rename', {
    textDocument: { uri: SAMPLE_URI },
    position: { line: 15, character: 5 },
    newName: 'customer_profile',
  });
  const edits = renameResp.result?.changes?.[SAMPLE_URI] ?? [];
  assert(edits.length >= 1, `rename produces edits (got ${edits.length})`);
  for (const e of edits) {
    assert(e.newText === 'customer_profile', 'newText is customer_profile');
    assert(
      e.range.end.character - e.range.start.character === 'user_profile'.length,
      'rename range covers only the concept name, not the colons',
    );
  }
  const renamedLines = edits.map((e) => e.range.start.line).sort();
  assert(
    renamedLines.includes(15),
    `rename edits include line 15 (got ${JSON.stringify(renamedLines)})`,
  );

  // 6. Diagnostics: the valid sample published no problems on open.
  const sampleDiags = diagnosticsByUri.get(SAMPLE_URI) ?? [];
  assert(
    sampleDiags.length === 0,
    `valid file has no diagnostics (got ${JSON.stringify(sampleDiags)})`,
  );

  // 7. Diagnostics: a definitions section with a non-concept list item reports
  //    exactly one error, on the offending line, and leaves prose/comments be.
  send(
    'textDocument/didOpen',
    {
      textDocument: {
        uri: BAD_SAMPLE_URI,
        languageId: 'plain',
        version: 1,
        text: BAD_SAMPLE_TEXT,
      },
    },
    true,
  );
  // Diagnostics publish synchronously on didOpen; give the notification a beat.
  await new Promise((r) => setTimeout(r, 300));

  const badDiags = diagnosticsByUri.get(BAD_SAMPLE_URI) ?? [];
  const badSyntax = badDiags.filter(
    (d) => d.code === 'definitions-item-missing-concept',
  );
  assert(
    badSyntax.length === 1,
    `malformed definitions file reports one syntax diagnostic (got ${badSyntax.length})`,
  );
  assert(
    badSyntax[0]?.range.start.line === 7,
    `syntax diagnostic lands on the bad list item, line 7 (got ${badSyntax[0]?.range.start.line})`,
  );
  assert(
    badSyntax[0]?.source === '***plain',
    'syntax diagnostic carries the ***plain source',
  );

  // 8. Folded usages: a concept used only on an indented sub-line is still
  //    indexed as a usage of the parent statement. From the definition of
  //    `:folded_concept:` (line 2), go-to-definition returns its usages, which
  //    must include the indented functional-specs line (line 7).
  send(
    'textDocument/didOpen',
    {
      textDocument: {
        uri: FOLDED_SAMPLE_URI,
        languageId: 'plain',
        version: 1,
        text: FOLDED_SAMPLE_TEXT,
      },
    },
    true,
  );
  await new Promise((r) => setTimeout(r, 800));

  const foldedResp = await send('textDocument/definition', {
    textDocument: { uri: FOLDED_SAMPLE_URI },
    position: { line: 2, character: 5 }, // inside ":folded_concept:" definition
  });
  const foldedUsages = (foldedResp.result ?? []).map((d) => d.range.start.line);
  assert(
    foldedUsages.includes(7),
    `indented usage on line 7 is indexed (got ${JSON.stringify(foldedUsages)})`,
  );

  // 9. Semantic diagnostics: unused (Hint/Unnecessary), undefined (Error) and
  //    cyclic (Error) concepts. LSP severities: Error=1, Hint=4; tag
  //    Unnecessary=1.
  send(
    'textDocument/didOpen',
    {
      textDocument: {
        uri: SEM_SAMPLE_URI,
        languageId: 'plain',
        version: 1,
        text: SEM_SAMPLE_TEXT,
      },
    },
    true,
  );
  await new Promise((r) => setTimeout(r, 800));

  const semDiags = diagnosticsByUri.get(SEM_SAMPLE_URI) ?? [];
  const byCode = (code) => semDiags.filter((d) => d.code === code);

  const unused = byCode('concept-unused');
  assert(
    unused.length === 1 && unused[0].range.start.line === 3,
    `unused concept flagged on line 3 (got ${JSON.stringify(unused.map((d) => d.range.start.line))})`,
  );
  assert(
    unused[0]?.severity === 4 && (unused[0]?.tags ?? []).includes(1),
    'unused concept is a Hint tagged Unnecessary',
  );
  const unusedLineLen = SEM_SAMPLE_TEXT.split('\n')[3].length;
  assert(
    unused[0]?.range.start.character === 0 &&
      unused[0]?.range.end.character === unusedLineLen,
    `unused hint spans the whole line (got ${unused[0]?.range.start.character}..${unused[0]?.range.end.character}, line len ${unusedLineLen})`,
  );

  const undef = byCode('concept-undefined');
  const undefLines = undef
    .map((d) => d.range.start.line)
    .sort((a, b) => a - b);
  // sem_missing once on line 9, and sem_missing2 flagged at EVERY occurrence:
  // twice on its statement line (10) and once on the indented child (11).
  assert(
    undef.length === 4 &&
      JSON.stringify(undefLines) === JSON.stringify([9, 10, 10, 11]),
    `every undefined occurrence flagged, incl. repeats within one statement (got ${JSON.stringify(undefLines)})`,
  );
  assert(undef[0]?.severity === 1, 'undefined concept is an error');

  const cyclic = byCode('concept-cyclic');
  const cyclicLines = cyclic.map((d) => d.range.start.line).sort((a, b) => a - b);
  assert(
    cyclic.length === 2 && cyclicLines[0] === 4 && cyclicLines[1] === 5,
    `cyclic concepts flagged on lines 4 and 5 (got ${JSON.stringify(cyclicLines)})`,
  );
  assert(
    cyclic.every((d) => d.severity === 1),
    'cyclic concept is an error',
  );

  // 9b. Hover on a defined-but-unused concept's declaration returns nothing —
  //     the concept's own declaration line must NOT be reported as a "usage".
  const unusedHover = await send('textDocument/hover', {
    textDocument: { uri: SEM_SAMPLE_URI },
    position: { line: 3, character: 6 }, // inside ":sem_unused:"
  });
  assert(
    unusedHover.result == null,
    `hover on an unused concept's definition shows no bogus usage (got ${JSON.stringify(unusedHover.result)})`,
  );

  // 10. Import resolution: a concept provided by a resolvable import is NOT
  //     flagged, but a genuine typo in the same file still IS.
  send(
    'textDocument/didOpen',
    {
      textDocument: {
        uri: IMPORTS_SAMPLE_URI,
        languageId: 'plain',
        version: 1,
        text: IMPORTS_SAMPLE_TEXT,
      },
    },
    true,
  );
  await new Promise((r) => setTimeout(r, 800));

  const importDiags = diagnosticsByUri.get(IMPORTS_SAMPLE_URI) ?? [];
  const importUndef = importDiags.filter((d) => d.code === 'concept-undefined');
  assert(
    importUndef.length === 1 && /genuinely_missing/.test(importUndef[0].message),
    `only the genuine typo is flagged, not the imported concept (got ${JSON.stringify(importUndef.map((d) => d.message))})`,
  );

  // 11. Built-in concepts: hover shows a description box; wrong capitalization
  //     gets a "did you mean" suggestion (as a definition and as a usage).
  send(
    'textDocument/didOpen',
    {
      textDocument: {
        uri: BUILTINS_SAMPLE_URI,
        languageId: 'plain',
        version: 1,
        text: BUILTINS_SAMPLE_TEXT,
      },
    },
    true,
  );
  await new Promise((r) => setTimeout(r, 800));

  const builtinsDiags = diagnosticsByUri.get(BUILTINS_SAMPLE_URI) ?? [];
  const dym = builtinsDiags.filter((d) => d.code === 'concept-did-you-mean');
  assert(
    dym.length === 1 &&
      dym[0].range.start.line === 2 &&
      /:Implementation:/.test(dym[0].message),
    `wrong-capitalization definition suggests :Implementation: (got ${JSON.stringify(dym.map((d) => d.message))})`,
  );
  assert(dym[0]?.severity === 2, 'did-you-mean is a warning');

  const undefDym = builtinsDiags.filter(
    (d) => d.code === 'concept-undefined' && /Did you mean :ConformanceTests:/.test(d.message),
  );
  assert(
    undefDym.length === 1,
    `mis-capitalized usage suggests :ConformanceTests: (got ${JSON.stringify(builtinsDiags.filter((d) => d.code === 'concept-undefined').map((d) => d.message))})`,
  );

  const hoverBuiltin = await send('textDocument/hover', {
    textDocument: { uri: BUILTINS_SAMPLE_URI },
    position: { line: 6, character: 12 }, // inside ":Implementation:"
  });
  const hv = hoverBuiltin.result?.contents?.value ?? '';
  assert(
    /built-in concept/.test(hv) && /system implementing/.test(hv),
    `hover on a built-in shows its description (got ${JSON.stringify(hv)})`,
  );

  // 12. Folding: each ***section*** folds from its header to its last content
  //     line. defs.plain has ***definitions*** (line 8, content to line 11) and
  //     ***implementation reqs*** (line 13, content to line 15).
  const foldResp = await send('textDocument/foldingRange', {
    textDocument: { uri: SAMPLE_URI },
  });
  const folds = foldResp.result ?? [];
  const foldStarts = folds.map((f) => f.startLine).sort((a, b) => a - b);
  assert(
    foldStarts.includes(8) && foldStarts.includes(13),
    `sections fold at their headers (got ${JSON.stringify(folds)})`,
  );
  const defsFold = folds.find((f) => f.startLine === 8);
  assert(
    defsFold && defsFold.endLine === 11,
    `definitions section folds through its last content line (got ${JSON.stringify(defsFold)})`,
  );

  // 13. Unknown section headers are errors, with a "did you mean" for typos.
  send(
    'textDocument/didOpen',
    {
      textDocument: {
        uri: SECTIONS_SAMPLE_URI,
        languageId: 'plain',
        version: 1,
        text: SECTIONS_SAMPLE_TEXT,
      },
    },
    true,
  );
  await new Promise((r) => setTimeout(r, 800));

  const sectionDiags = (diagnosticsByUri.get(SECTIONS_SAMPLE_URI) ?? []).filter(
    (d) => d.code === 'unknown-section',
  );
  const sectionLines = sectionDiags.map((d) => d.range.start.line).sort((a, b) => a - b);
  assert(
    sectionDiags.length === 2 && sectionLines[0] === 4 && sectionLines[1] === 8,
    `unknown sections flagged on lines 4 and 8 (got ${JSON.stringify(sectionLines)})`,
  );
  const denitions = sectionDiags.find((d) => d.range.start.line === 4);
  assert(
    /Did you mean \*\*\*definitions\*\*\*/.test(denitions?.message ?? ''),
    `typo'd section suggests ***definitions*** (got ${JSON.stringify(denitions?.message)})`,
  );
  const unknown = sectionDiags.find((d) => d.range.start.line === 8);
  assert(
    /Unknown section \*\*\*section\*\*\*/.test(unknown?.message ?? '') &&
      !/Did you mean/.test(unknown?.message ?? ''),
    `unrecognizable section is flagged without a bogus suggestion (got ${JSON.stringify(unknown?.message)})`,
  );

  // 14. ***acceptance tests*** placement: valid only when indented under a
  //     ***functional specs*** functionality. Standalone (line 15) and under a
  //     non-functional-specs section (line 12) are errors; the valid nested one
  //     (line 5) is not.
  send(
    'textDocument/didOpen',
    {
      textDocument: {
        uri: ACCEPTANCE_SAMPLE_URI,
        languageId: 'plain',
        version: 1,
        text: ACCEPTANCE_SAMPLE_TEXT,
      },
    },
    true,
  );
  await new Promise((r) => setTimeout(r, 800));

  const accDiags = (diagnosticsByUri.get(ACCEPTANCE_SAMPLE_URI) ?? []).filter(
    (d) => d.code === 'acceptance-tests-placement',
  );
  const accLines = accDiags.map((d) => d.range.start.line).sort((a, b) => a - b);
  assert(
    accDiags.length === 2 && accLines[0] === 12 && accLines[1] === 15,
    `acceptance tests flagged on lines 12 & 15, not the valid nested one on line 5 (got ${JSON.stringify(accLines)})`,
  );
  const standalone = accDiags.find((d) => d.range.start.line === 15);
  assert(
    /standalone/.test(standalone?.message ?? ''),
    `standalone acceptance tests message (got ${JSON.stringify(standalone?.message)})`,
  );
  const wrongParent = accDiags.find((d) => d.range.start.line === 12);
  assert(
    /functional specs/.test(wrongParent?.message ?? ''),
    `acceptance tests under wrong section points to functional specs (got ${JSON.stringify(wrongParent?.message)})`,
  );

  // 15. Unused greying spans a multi-line definition (declaration + indented
  //     continuation lines), not just the first line. `:ub_unused:` is defined
  //     on lines 2-4; the hint must cover the whole block.
  send(
    'textDocument/didOpen',
    {
      textDocument: {
        uri: UNUSED_BLOCK_SAMPLE_URI,
        languageId: 'plain',
        version: 1,
        text: UNUSED_BLOCK_SAMPLE_TEXT,
      },
    },
    true,
  );
  await new Promise((r) => setTimeout(r, 800));

  const ubUnused = (diagnosticsByUri.get(UNUSED_BLOCK_SAMPLE_URI) ?? []).filter(
    (d) => d.code === 'concept-unused',
  );
  assert(
    ubUnused.length === 1 && ubUnused[0].range.start.line === 2,
    `one unused concept starting at line 2 (got ${JSON.stringify(ubUnused.map((d) => d.range.start.line))})`,
  );
  assert(
    ubUnused[0].range.end.line === 4,
    `unused hint spans the whole definition block through line 4 (got end line ${ubUnused[0]?.range.end.line})`,
  );

  // 16. A concept defined more than once is an error on each declaration.
  //     `:dup_concept:` is declared on lines 2 and 3; `:dup_ok:` (line 4) is not.
  send(
    'textDocument/didOpen',
    {
      textDocument: {
        uri: DUPLICATE_SAMPLE_URI,
        languageId: 'plain',
        version: 1,
        text: DUPLICATE_SAMPLE_TEXT,
      },
    },
    true,
  );
  await new Promise((r) => setTimeout(r, 800));

  const dupDiags = (diagnosticsByUri.get(DUPLICATE_SAMPLE_URI) ?? []).filter(
    (d) => d.code === 'concept-duplicate-definition',
  );
  const dupLines = dupDiags.map((d) => d.range.start.line).sort((a, b) => a - b);
  assert(
    dupDiags.length === 2 && dupLines[0] === 2 && dupLines[1] === 3,
    `both duplicate declarations flagged on lines 2 & 3, dup_ok/clarified not flagged (got ${JSON.stringify(dupLines)})`,
  );
  assert(
    /defined more than once/.test(dupDiags[0]?.message ?? ''),
    `duplicate message (got ${JSON.stringify(dupDiags[0]?.message)})`,
  );

  console.log('\nAll assertions passed.');
  server.kill();
  process.exit(0);
})();
