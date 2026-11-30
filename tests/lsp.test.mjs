import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { once } from 'node:events';
import { mkdir, mkdtemp, rm, unlink, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import test from 'node:test';
import { createMessageConnection, StreamMessageReader, StreamMessageWriter } from 'vscode-jsonrpc/node';

async function startServer(t, initialize = {}, configuration) {
  const child = spawn(process.execPath, [fileURLToPath(new URL('../dist/server.cjs', import.meta.url)), '--stdio'], {
    stdio: ['pipe', 'pipe', 'pipe'],
  });
  let stderr = '';
  child.stderr.on('data', (chunk) => { stderr += chunk; });
  const connection = createMessageConnection(new StreamMessageReader(child.stdout), new StreamMessageWriter(child.stdin));
  if (configuration) connection.onRequest('workspace/configuration', configuration);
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
      textDocument: { documentSymbol: { hierarchicalDocumentSymbolSupport: true }, definition: { linkSupport: true } },
    },
    ...initialize,
  });
  assert.equal(initialized.capabilities.positionEncoding, 'utf-16');
  assert.equal(initialized.capabilities.definitionProvider, true);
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

async function fixture(t, files) {
  const directory = await mkdtemp(join(tmpdir(), 'mbt-nav-'));
  t.after(() => rm(directory, { recursive: true, force: true }));
  for (const [path, text] of Object.entries(files)) {
    const destination = join(directory, path);
    await mkdir(dirname(destination), { recursive: true });
    await writeFile(destination, text);
  }
  return directory;
}

function position(source, needle) {
  const offset = source.indexOf(needle);
  assert.ok(offset >= 0, `Missing test reference: ${needle}`);
  const lines = source.slice(0, offset).split(/\r\n|\r|\n/);
  return { line: lines.length - 1, character: lines.at(-1).length };
}

async function open(connection, uri, text, version = 1) {
  await connection.sendNotification('textDocument/didOpen', { textDocument: { uri, languageId: 'thrift', version, text } });
}

async function definition(connection, uri, source, needle) {
  return connection.sendRequest('textDocument/definition', { textDocument: { uri }, position: position(source, needle) });
}

function assertTarget(result, uri, source, name) {
  assert.equal(result.length, 1);
  assert.equal(result[0].targetUri, uri);
  const start = position(source, name);
  assert.deepEqual(result[0].targetSelectionRange, { start, end: { ...start, character: start.character + name.length } });
}

test('LSP definitions cover local req/resp, typedefs, nested containers, throws, and inheritance', { timeout: 15000 }, async (t) => {
  const { connection } = await startServer(t);
  const uri = 'untitled:local-types';
  const source = '// 中文 😀\r\nstruct Req {}\r\nstruct Resp {}\r\ntypedef Req ReqAlias\r\nexception Failure {}\r\nservice Base {}\r\nservice Api extends Base { Resp execute(1: Req req, 2: ReqAlias alias, 3: list<Req> batch) throws (1: Failure failure) }\r\nconst string TEXT = "Resp Req"';
  await open(connection, uri, source);
  for (const [needle, name] of [['Resp execute', 'Resp'], ['Req req', 'Req'], ['ReqAlias alias', 'ReqAlias'], ['Req> batch', 'Req'], ['Failure failure', 'Failure'], ['Base { Resp', 'Base'], ['Req ReqAlias', 'Req']]) {
    assertTarget(await definition(connection, uri, source, needle), uri, source, name);
  }
  const end = position(source, 'Req req');
  end.character += 3;
  assertTarget(await connection.sendRequest('textDocument/definition', { textDocument: { uri }, position: end }), uri, source, 'Req');
  assert.deepEqual(await definition(connection, uri, source, 'execute'), []);
  assert.deepEqual(await definition(connection, uri, source, '"Resp Req"'), []);
});

test('LSP includes and imported req/resp resolve unopened files with spaces and UTF-16 ranges', { timeout: 15000 }, async (t) => {
  const target = '// 中文 😀\r\nstruct Req {}\r\nstruct Resp {}\r\nexception Failure {}\r\nservice Base {}';
  const source = 'include "shared space/types.thrift"\nservice Api extends types.Base { list<types.Resp> execute(1: map<string, types.Req> req) throws (1: types.Failure failure) }';
  const root = await fixture(t, { 'service.thrift': source, 'shared space/types.thrift': target });
  const uri = pathToFileURL(join(root, 'service.thrift')).href;
  const targetUri = pathToFileURL(join(root, 'shared space/types.thrift')).href;
  const { connection } = await startServer(t);
  await open(connection, uri, source);
  const included = await definition(connection, uri, source, 'shared space/types.thrift');
  assert.equal(included[0].targetUri, targetUri);
  assert.deepEqual(included[0].targetSelectionRange.start, { line: 0, character: 0 });
  assert.deepEqual(await definition(connection, uri, source, 'include'), []);
  for (const name of ['Req', 'Resp', 'Failure', 'Base']) {
    const needle = `types.${name}`;
    const result = await definition(connection, uri, source, needle);
    assertTarget(result, targetUri, target, name);
    const start = position(source, needle);
    assert.deepEqual(result[0].originSelectionRange, { start, end: { ...start, character: start.character + needle.length } });
  }
});

test('LSP definitions use unsaved target buffers and refresh changed or deleted disk files', { timeout: 15000 }, async (t) => {
  const source = 'include "types.thrift" service Api { types.Resp execute() }';
  const disk = 'struct Resp {}';
  const root = await fixture(t, { 'service.thrift': source, 'types.thrift': disk });
  const uri = pathToFileURL(join(root, 'service.thrift')).href;
  const targetPath = join(root, 'types.thrift');
  const targetUri = pathToFileURL(targetPath).href;
  const { connection } = await startServer(t);
  await open(connection, uri, source);
  assertTarget(await definition(connection, uri, source, 'types.Resp'), targetUri, disk, 'Resp');
  const changed = '// changed on disk\n\nstruct Resp {}';
  await writeFile(targetPath, changed);
  assertTarget(await definition(connection, uri, source, 'types.Resp'), targetUri, changed, 'Resp');
  const unsaved = '// unsaved\nstruct Resp {}';
  await open(connection, targetUri, unsaved);
  assertTarget(await definition(connection, uri, source, 'types.Resp'), targetUri, unsaved, 'Resp');
  await connection.sendNotification('textDocument/didChange', { textDocument: { uri: targetUri, version: 2 }, contentChanges: [{ text: 'struct Renamed {}' }] });
  assert.deepEqual(await definition(connection, uri, source, 'types.Resp'), []);
  await connection.sendNotification('textDocument/didClose', { textDocument: { uri: targetUri } });
  assertTarget(await definition(connection, uri, source, 'types.Resp'), targetUri, changed, 'Resp');
  await unlink(targetPath);
  assert.deepEqual(await definition(connection, uri, source, 'types.Resp'), []);
  assert.deepEqual(await definition(connection, uri, source, 'types.thrift'), []);
});

test('LSP supports include paths scoped to the containing workspace and live configuration changes', { timeout: 15000 }, async (t) => {
  const source = 'include "types.thrift" service Api { types.Resp execute() }';
  const root = await fixture(t, { 'client/src/service.thrift': source, 'shared/types.thrift': 'struct Resp {}', 'other/types.thrift': '// other\nstruct Resp {}' });
  const uri = pathToFileURL(join(root, 'client/src/service.thrift')).href;
  let paths = ['../shared'];
  const { connection } = await startServer(t, {
    workspaceFolders: [{ uri: pathToFileURL(join(root, 'client')).href, name: 'client' }, { uri: pathToFileURL(join(root, 'shared')).href, name: 'shared' }],
    capabilities: { workspace: { configuration: true }, textDocument: { definition: { linkSupport: true } } },
  }, ({ items }) => {
    assert.equal(items[0].scopeUri, uri);
    return items.map(() => ({ includePaths: paths }));
  });
  await open(connection, uri, source);
  assertTarget(await definition(connection, uri, source, 'types.Resp'), pathToFileURL(join(root, 'shared/types.thrift')).href, 'struct Resp {}', 'Resp');
  paths = [join(root, 'other')];
  assertTarget(await definition(connection, uri, source, 'types.Resp'), pathToFileURL(join(root, 'other/types.thrift')).href, '// other\nstruct Resp {}', 'Resp');
});

test('LSP typedef navigation works across cyclic includes without recursive file loading', { timeout: 15000 }, async (t) => {
  const a = 'include "b.thrift" struct Req {} service Api { void execute(1: b.ReqAlias req) }';
  const b = 'include "a.thrift" typedef a.Req ReqAlias';
  const root = await fixture(t, { 'a.thrift': a, 'b.thrift': b });
  const aUri = pathToFileURL(join(root, 'a.thrift')).href;
  const bUri = pathToFileURL(join(root, 'b.thrift')).href;
  const { connection } = await startServer(t);
  await open(connection, aUri, a);
  assertTarget(await definition(connection, aUri, a, 'b.ReqAlias'), bUri, b, 'ReqAlias');
  await open(connection, bUri, b);
  assertTarget(await definition(connection, bUri, b, 'a.Req'), aUri, a, 'Req');
});

test('LSP gracefully ignores unresolved references and supports clients without definition links', { timeout: 15000 }, async (t) => {
  const source = 'struct Req {} include "missing.thrift" service Api { void execute(1: Req req, 2: missing.Resp resp, 3: other.Req other, 4: string text) }';
  const root = await fixture(t, { 'service.thrift': source });
  const uri = pathToFileURL(join(root, 'service.thrift')).href;
  const { connection } = await startServer(t, { capabilities: {} });
  await open(connection, uri, source);
  const result = await definition(connection, uri, source, 'Req req');
  assert.deepEqual(result, [{ uri, range: { start: { line: 0, character: 7 }, end: { line: 0, character: 10 } } }]);
  for (const needle of ['missing.thrift', 'missing.Resp', 'other.Req', 'string text']) assert.deepEqual(await definition(connection, uri, source, needle), []);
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
