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

const server = spawn(process.execPath, [
  path.join(__dirname, '..', 'out', 'cli.js'),
  '--stdio',
]);

let buf = '';
let nextId = 1;
const pending = new Map();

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
  buf += chunk.toString();
  while (true) {
    const m = buf.match(/Content-Length: (\d+)\r\n\r\n/);
    if (!m) return;
    const len = parseInt(m[1], 10);
    const start = m.index + m[0].length;
    if (buf.length < start + len) return;
    const body = JSON.parse(buf.slice(start, start + len));
    buf = buf.slice(start + len);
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

  // 2. Definition: cursor on the DEFINITION bullet of `:user_profile:` should
  //    return its USAGES. The original VS Code preprocessor regex also
  //    captures `:user_profile:` inside the definition bullet itself as a
  //    "usage", so we expect both the bullet line and line 15. Faithful to
  //    the original behaviour.
  const fromDefResp = await send('textDocument/definition', {
    textDocument: { uri: SAMPLE_URI },
    position: { line: 10, character: 4 }, // "user_profile" inside ":user_profile:"
  });
  const fromDefs = fromDefResp.result ?? [];
  assert(fromDefs.length >= 1, `from-definition returns usages (got ${fromDefs.length})`);
  const usageLines = fromDefs.map((d) => d.range.start.line).sort();
  assert(usageLines.includes(15), `usage list includes line 15 (got ${JSON.stringify(usageLines)})`);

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

  console.log('\nAll assertions passed.');
  server.kill();
  process.exit(0);
})();
