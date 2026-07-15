#!/usr/bin/env node
/**
 * Minimal smoke test for the LSP. Spawns the server, sends an
 * `initialize` request and prints the response. Exits 0 on success.
 */

const { spawn } = require('child_process');
const path = require('path');

const server = spawn(process.execPath, [
  path.join(__dirname, '..', 'out', 'cli.js'),
  '--stdio',
]);

function sendRequest(req) {
  const json = JSON.stringify(req);
  const header = `Content-Length: ${Buffer.byteLength(json, 'utf8')}\r\n\r\n`;
  server.stdin.write(header + json);
}

let buf = '';
server.stdout.on('data', (chunk) => {
  buf += chunk.toString();
  while (true) {
    const match = buf.match(/Content-Length: (\d+)\r\n\r\n/);
    if (!match) return;
    const len = parseInt(match[1], 10);
    const headerEnd = (match.index ?? 0) + match[0].length;
    if (buf.length < headerEnd + len) return;
    const body = buf.slice(headerEnd, headerEnd + len);
    buf = buf.slice(headerEnd + len);
    const msg = JSON.parse(body);
    if (msg.id === 1) {
      const caps = msg.result.capabilities;
      const ok =
        caps.definitionProvider === true &&
        caps.hoverProvider === true &&
        caps.renameProvider &&
        caps.renameProvider.prepareProvider === true &&
        caps.foldingRangeProvider === true;
      console.log(JSON.stringify(caps, null, 2));
      server.kill();
      process.exit(ok ? 0 : 1);
    }
  }
});

server.stderr.on('data', (d) => process.stderr.write(d));

sendRequest({
  jsonrpc: '2.0',
  id: 1,
  method: 'initialize',
  params: {
    processId: process.pid,
    rootUri: null,
    capabilities: {},
    workspaceFolders: null,
  },
});
