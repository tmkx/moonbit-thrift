import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { once } from 'node:events';
import { fileURLToPath } from 'node:url';
import test from 'node:test';
import { createMessageConnection, StreamMessageReader, StreamMessageWriter } from 'vscode-jsonrpc/node';

async function startServer(t) {
  const child = spawn(process.execPath, [fileURLToPath(new URL('../dist/server.cjs', import.meta.url)), '--stdio'], {
    stdio: ['pipe', 'pipe', 'pipe'],
  });
  let stderr = '';
  child.stderr.on('data', (chunk) => { stderr += chunk; });
  const connection = createMessageConnection(new StreamMessageReader(child.stdout), new StreamMessageWriter(child.stdin));
  connection.listen();
  const messages = [];
  const waiters = new Set();
  connection.onNotification('textDocument/publishDiagnostics', (params) => {
    messages.push(params);
    for (const waiter of waiters) waiter(params);
  });
  function diagnostics(predicate) {
    const previous = messages.find(predicate);
    if (previous) return Promise.resolve(previous);
    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => {
        waiters.delete(listener);
        reject(new Error(`Timed out waiting for diagnostics. Server stderr: ${stderr}`));
      }, 5000);
      const listener = (params) => {
        if (predicate(params)) {
          clearTimeout(timer);
          waiters.delete(listener);
          resolve(params);
        }
      };
      waiters.add(listener);
    });
  }
  t.after(async () => {
    const exited = once(child, 'exit');
    const killTimer = setTimeout(() => child.kill(), 2000);
    try {
      await connection.sendRequest('shutdown');
      await connection.sendNotification('exit');
      await exited;
    } finally {
      clearTimeout(killTimer);
      connection.dispose();
      if (child.exitCode === null) child.kill();
    }
    assert.equal(stderr, '');
    assert.equal(child.exitCode, 0);
  });
  const initialized = await connection.sendRequest('initialize', {
    processId: process.pid,
    rootUri: null,
    capabilities: {
      general: { positionEncodings: ['utf-8', 'utf-16'] },
      textDocument: { documentSymbol: { hierarchicalDocumentSymbolSupport: true } },
    },
  });
  assert.equal(initialized.capabilities.positionEncoding, 'utf-16');
  await connection.sendNotification('initialized', {});
  return { connection, diagnostics };
}

test('LSP lifecycle: diagnose edits, serve fresh outline, recover, and clear on close', { timeout: 15000 }, async (t) => {
  const { connection, diagnostics } = await startServer(t);
  const uri = 'file:///tmp/moonbit-thrift-lsp-test.thrift';
  const source = '// 中文 😀\r\nstruct User {\r\n  1: string name\r\n}\r\n';
  await connection.sendNotification('textDocument/didOpen', {
    textDocument: { uri, languageId: 'thrift', version: 1, text: source },
  });
  assert.deepEqual((await diagnostics((item) => item.uri === uri && item.version === 1)).diagnostics, []);
  const symbols = await connection.sendRequest('textDocument/documentSymbol', { textDocument: { uri } });
  assert.equal(symbols[0].name, 'User');
  assert.equal(symbols[0].kind, 23);
  assert.deepEqual(symbols[0].selectionRange, { start: { line: 1, character: 7 }, end: { line: 1, character: 11 } });
  assert.equal(symbols[0].children[0].name, 'name');

  // Incremental edits are applied by TextDocument before entering the MoonBit core.
  await connection.sendNotification('textDocument/didChange', {
    textDocument: { uri, version: 2 },
    contentChanges: [{ range: { start: { line: 3, character: 0 }, end: { line: 3, character: 1 } }, text: '' }],
  });
  const broken = await diagnostics((item) => item.version === 2);
  assert.ok(broken.diagnostics.some((item) => item.message === "Expected '}'."));
  assert.ok(broken.diagnostics.every((item) => item.source === 'moonbit-thrift'));

  await connection.sendNotification('textDocument/didChange', {
    textDocument: { uri, version: 3 },
    contentChanges: [{ text: 'struct Renamed { 1: i64 id }' }],
  });
  const renamed = await connection.sendRequest('textDocument/documentSymbol', { textDocument: { uri } });
  assert.equal(renamed[0].name, 'Renamed');
  assert.deepEqual((await diagnostics((item) => item.version === 3)).diagnostics, []);

  await connection.sendNotification('textDocument/didClose', { textDocument: { uri } });
  assert.deepEqual((await diagnostics((item) => item.uri === uri && item.version === undefined)).diagnostics, []);
  assert.deepEqual(await connection.sendRequest('textDocument/documentSymbol', { textDocument: { uri } }), []);
});

test('LSP publishes only the latest version after rapid edits and handles untitled documents', { timeout: 15000 }, async (t) => {
  const { connection, diagnostics } = await startServer(t);
  const uri = 'untitled:Untitled-1';
  await connection.sendNotification('textDocument/didOpen', { textDocument: { uri, languageId: 'thrift', version: 1, text: '' } });
  await diagnostics((item) => item.version === 1);
  await connection.sendNotification('textDocument/didChange', { textDocument: { uri, version: 2 }, contentChanges: [{ text: 'struct Broken {' }] });
  await connection.sendNotification('textDocument/didChange', { textDocument: { uri, version: 3 }, contentChanges: [{ text: 'struct Ready {}' }] });
  assert.deepEqual((await diagnostics((item) => item.version === 3)).diagnostics, []);
  const symbols = await connection.sendRequest('textDocument/documentSymbol', { textDocument: { uri } });
  assert.equal(symbols[0].name, 'Ready');
});
