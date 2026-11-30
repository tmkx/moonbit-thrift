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
  function diagnostics(predicate, after = 0) {
    const previous = messages.slice(after).find(predicate);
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
      textDocument: { documentSymbol: { hierarchicalDocumentSymbolSupport: true }, definition: { linkSupport: true }, hover: { contentFormat: ['markdown', 'plaintext'] } },
    },
    ...initialize,
  });
  assert.equal(initialized.capabilities.positionEncoding, 'utf-16');
  assert.equal(initialized.capabilities.definitionProvider, true);
  assert.equal(initialized.capabilities.hoverProvider, true);
  assert.deepEqual(initialized.capabilities.completionProvider.triggerCharacters, ['.', '/', '"', "'"]);
  await connection.sendNotification('initialized', {});
  return { connection, diagnostics, nextDiagnostics: (predicate) => diagnostics(predicate, messages.length) };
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

test('LSP highlights duplicate fields and clears diagnostics after an incremental edit', { timeout: 15000 }, async (t) => {
  const { connection, diagnostics } = await startServer(t);
  const uri = 'untitled:duplicate-fields';
  const source = '\uFEFFstruct Item {\r\n  1: string name,\r\n  /* 中文 😀 */ +0x1: string name,\r\n}\r\n';
  await open(connection, uri, source);
  const result = (await diagnostics((item) => item.uri === uri && item.version === 1)).diagnostics;
  const id = position(source, '+0x1');
  const name = position(source, 'name,\r\n}');
  const idRange = { start: id, end: { ...id, character: id.character + '+0x1'.length } };
  const nameRange = { start: name, end: { ...name, character: name.character + 'name'.length } };
  assert.deepEqual(result.map(({ code, range }) => ({ code, range })), [
    { code: 'duplicate-field-id', range: idRange },
    { code: 'duplicate-field-name', range: nameRange },
  ]);
  assert.ok(result.every((item) => item.source === 'moonbit-thrift' && item.severity === 1));
  await connection.sendNotification('textDocument/didChange', {
    textDocument: { uri, version: 2 },
    contentChanges: [{ range: nameRange, text: 'other' }, { range: idRange, text: '2' }],
  });
  assert.deepEqual((await diagnostics((item) => item.uri === uri && item.version === 2)).diagnostics, []);
});

test('LSP accepts namespace fields and exposes their outline and documentation', { timeout: 15000 }, async (t) => {
  const { connection, diagnostics } = await startServer(t);
  const uri = 'untitled:marketplace-skill';
  const source = 'struct MarketplaceSkill {\n    1: required i64 id,\n    2: required string identifier,\n    /** Marketplace namespace. */\n    3: required string namespace,\n}';
  await open(connection, uri, source);
  assert.deepEqual((await diagnostics((item) => item.uri === uri && item.version === 1)).diagnostics, []);
  const symbols = await connection.sendRequest('textDocument/documentSymbol', { textDocument: { uri } });
  assert.equal(symbols.length, 1);
  assert.deepEqual(symbols[0].children.map((field) => field.name), ['id', 'identifier', 'namespace']);
  const result = await hover(connection, uri, source, 'string namespace', 7);
  assert.equal(result.contents.value, '```thrift\nstring namespace\n```\n\nMarketplace namespace.');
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

async function definition(connection, uri, source, needle, shift = 0) {
  const point = position(source, needle);
  point.character += shift;
  return connection.sendRequest('textDocument/definition', { textDocument: { uri }, position: point });
}

async function hover(connection, uri, source, needle, shift = 0) {
  const point = position(source, needle);
  point.character += shift;
  return connection.sendRequest('textDocument/hover', { textDocument: { uri }, position: point });
}

function assertTarget(result, uri, source, name) {
  assert.equal(result.length, 1);
  assert.equal(result[0].targetUri, uri);
  const start = position(source, name);
  assert.deepEqual(result[0].targetSelectionRange, { start, end: { ...start, character: start.character + name.length } });
}

async function completion(connection, uri, source, needle, shift = 0) {
  const point = position(source, needle);
  point.character += shift;
  return connection.sendRequest('textDocument/completion', { textDocument: { uri }, position: point });
}

test('LSP completes local and included types and filters service inheritance candidates', { timeout: 15000 }, async (t) => {
  const source = '// 中文 😀\r\ninclude "types.thrift"\r\ninclude "missing.thrift"\r\nstruct Local {}\r\nservice LocalBase {}\r\nservice Api extends types.Base {\r\n  list<types.Request> execute(1: Local input)\r\n}\r\n';
  const root = await fixture(t, { 'api.thrift': source, 'types.thrift': '// Request documentation.\nstruct Request {}\nexception Failure {}\nservice Base {}\nconst i32 COUNT = 1' });
  const uri = pathToFileURL(join(root, 'api.thrift')).href;
  const typesUri = pathToFileURL(join(root, 'types.thrift')).href;
  const { connection } = await startServer(t);
  await open(connection, uri, source);
  const labels = (items) => items.map((item) => item.label).sort();

  assert.deepEqual(labels(await completion(connection, uri, source, 'struct Local', 3)), ['struct']);
  const field = await completion(connection, uri, source, '1: Local', '1: '.length);
  for (const label of ['optional', 'string', 'Local', 'types.Request']) assert.ok(labels(field).includes(label), label);
  assert.ok(!labels(field).includes('LocalBase'));
  assert.deepEqual(labels(await completion(connection, uri, source, 'extends types.Base', 'extends '.length)), ['LocalBase', 'types.Base']);
  assert.deepEqual(labels(await completion(connection, uri, source, 'types.Base', 'types.'.length)), ['types.Base']);

  const suggestions = await completion(connection, uri, source, 'types.Request', 'types.'.length);
  assert.deepEqual(labels(suggestions), ['types.Failure', 'types.Request']);
  const request = suggestions.find((item) => item.label === 'types.Request');
  assert.equal(request.documentation, 'Request documentation.');
  const start = position(source, 'types.Request');
  assert.deepEqual(request.textEdit, { newText: 'types.Request', range: { start, end: { ...start, character: start.character + 'types.Request'.length } } });

  await open(connection, typesUri, 'struct Unsaved {}\nservice UnsavedBase {}');
  assert.deepEqual(labels(await completion(connection, uri, source, 'types.Request', 'types.'.length)), ['types.Unsaved']);
  assert.deepEqual(labels(await completion(connection, uri, source, 'types.Base', 'types.'.length)), ['types.UnsavedBase']);
});

test('LSP completes include paths from local and configured directories without changing quotes', { timeout: 15000 }, async (t) => {
  const source = `include "id"\ninclude 'idl/paStale.thrift'\ninclude "idl/"\n`;
  const root = await fixture(t, {
    'client/api.thrift': source,
    'client/idl/path.thrift': '',
    "client/idl/path'quoted.thrift": '',
    'client/idl/path.txt': '',
    'shared/idl/path.thrift': '',
    'shared/idl/other.thrift': '',
  });
  const uri = pathToFileURL(join(root, 'client/api.thrift')).href;
  const { connection } = await startServer(t, {
    workspaceFolders: [{ uri: pathToFileURL(root).href, name: 'workspace' }],
    initializationOptions: { includePaths: ['shared'] },
  });
  await open(connection, uri, source);
  const folders = await completion(connection, uri, source, 'id"', 2);
  assert.deepEqual(folders.map(({ label, kind }) => [label, kind]), [['idl/', 19]]);
  assert.equal(folders[0].command.command, 'editor.action.triggerSuggest');

  const filtered = await completion(connection, uri, source, 'idl/paStale.thrift', 'idl/pa'.length);
  assert.deepEqual(filtered.map((item) => item.label).sort(), ["idl/path'quoted.thrift", 'idl/path.thrift']);
  const escaped = filtered.find((item) => item.label.includes("'"));
  const start = position(source, 'idl/paStale.thrift');
  assert.deepEqual(escaped.textEdit, {
    newText: "idl/path\\'quoted.thrift",
    range: { start, end: { ...start, character: start.character + 'idl/paStale.thrift'.length } },
  });
  const all = await completion(connection, uri, source, 'idl/"', 'idl/'.length);
  assert.deepEqual(all.map((item) => item.label).sort(), ['idl/other.thrift', "idl/path'quoted.thrift", 'idl/path.thrift']);
});

test('LSP workspace symbols search unopened files and refresh disk and editor changes', { timeout: 15000 }, async (t) => {
  const root = await fixture(t, {
    'one/first.thrift': 'namespace go example\nstruct CustomerProfile {}',
    'two/second.thrift': 'service CustomerService { void hiddenMethod() }',
    'one/node_modules/vendor/ignored.thrift': 'struct CustomerIgnored {}',
  });
  const one = pathToFileURL(join(root, 'one')).href;
  const two = pathToFileURL(join(root, 'two')).href;
  const first = join(root, 'one', 'first.thrift');
  const firstUri = pathToFileURL(first).href;
  const { connection } = await startServer(t, { workspaceFolders: [{ name: 'one', uri: one }, { name: 'two', uri: two }] });
  const search = (query) => connection.sendRequest('workspace/symbol', { query });
  const found = await search('cstmer');
  assert.deepEqual(found.map(({ name }) => name), ['CustomerProfile', 'CustomerService']);
  assert.deepEqual(found[0].location, { uri: firstUri, range: { start: { line: 1, character: 7 }, end: { line: 1, character: 22 } } });
  assert.deepEqual(await search('hiddenMethod'), []);
  await writeFile(first, 'struct CustomerDisk {}');
  assert.deepEqual((await search('customer')).map(({ name }) => name), ['CustomerDisk', 'CustomerService']);
  await open(connection, firstUri, 'struct CustomerUnsaved {}');
  assert.deepEqual((await search('customer')).map(({ name }) => name), ['CustomerService', 'CustomerUnsaved']);
  await connection.sendNotification('textDocument/didClose', { textDocument: { uri: firstUri } });
  await unlink(first);
  await writeFile(join(root, 'one', 'new.thrift'), 'enum CustomerStatus { ACTIVE }');
  assert.deepEqual((await search('customer')).map(({ name }) => name), ['CustomerService', 'CustomerStatus']);
});

test('LSP finds and renames only references bound to the selected declaration', { timeout: 15000 }, async (t) => {
  const types = 'struct Entry {}\nstruct Taken {}\nstruct Holder { 1: Entry local }\nservice Base {}';
  const api = 'include "types.thrift"\nconst string TEXT = "types.Entry"\nservice Api extends types.Base { list<types.Entry> read() }';
  const other = 'struct Entry {} struct Other { 1: Entry unrelated }';
  const root = await fixture(t, { 'types.thrift': types, 'api.thrift': api, 'other.thrift': other });
  const toUri = (file) => pathToFileURL(join(root, file)).href;
  const uri = toUri('api.thrift');
  const { connection } = await startServer(t, {
    workspaceFolders: [{ uri: pathToFileURL(root).href, name: 'workspace' }],
    capabilities: { workspace: { workspaceEdit: { documentChanges: true } } },
  });
  const edited = api + '\nstruct Extra { 1: types.Entry buffered }';
  await open(connection, uri, edited, 4);
  const start = position(edited, 'Entry> read');
  const point = { textDocument: { uri }, position: start };
  const found = await connection.sendRequest('textDocument/references', { ...point, context: { includeDeclaration: false } });
  assert.deepEqual(found.map((item) => item.uri).sort(), [uri, uri, toUri('types.thrift')].sort());
  assert.deepEqual(await connection.sendRequest('textDocument/prepareRename', point), {
    placeholder: 'Entry', range: { start, end: { ...start, character: start.character + 'Entry'.length } },
  });
  const result = await connection.sendRequest('textDocument/rename', { ...point, newName: 'Record' });
  assert.equal(result.documentChanges.length, 2);
  for (const { textDocument, edits } of result.documentChanges) {
    assert.equal(edits.length, 2);
    assert.equal(textDocument.version, textDocument.uri === uri ? 4 : null);
    const content = textDocument.uri === uri ? edited : types;
    const lines = content.split('\n');
    for (const { range, newText } of edits) {
      assert.equal(lines[range.start.line].slice(range.start.character, range.end.character), 'Entry');
      assert.equal(newText, 'Record');
    }
  }
  await assert.rejects(connection.sendRequest('textDocument/rename', { ...point, newName: 'Taken' }), /already exists/);
  await assert.rejects(connection.sendRequest('textDocument/rename', { ...point, newName: 'struct' }), /not a valid/);
  const base = position(api, 'Base {');
  const service = await connection.sendRequest('textDocument/references', { textDocument: { uri }, position: base, context: { includeDeclaration: true } });
  assert.deepEqual(service.map((item) => item.uri), [toUri('types.thrift'), uri]);
});

test('LSP folds syntax blocks and comments without interpreting quoted delimiters', { timeout: 15000 }, async (t) => {
  const source = [
    '/* 中文 😀 {', ' * comment ]', ' */',
    'const list<string> TEXT = [', '  "(quoted}"', ']',
    'exception Error {}',
    'service Api {',
    '  void read(', '    1: string name', '  )',
    '  throws (', '    1: Error reason', '  )',
    '  (', '    marker', '  )',
    '}',
  ].join('\r\n');
  const uri = 'untitled:folding';
  const { connection } = await startServer(t);
  await open(connection, uri, source);
  const folds = await connection.sendRequest('textDocument/foldingRange', { textDocument: { uri } });
  assert.deepEqual(folds.map(({ startLine, endLine, kind }) => [startLine, endLine, kind]), [
    [0, 2, 'comment'], [3, 5, undefined], [7, 17, undefined], [8, 10, undefined], [11, 13, undefined], [14, 16, undefined],
  ]);
  assert.equal(folds[3].startCharacter, '  void read'.length);
  assert.equal(folds[3].endCharacter, '  )'.length);
});

test('LSP formats whole documents with stable indentation and preserves literals, comments and separators', { timeout: 15000 }, async (t) => {
  const source = [
    '\uFEFF# 中文 😀',
    'struct R{ 1 : map < string , list < i32 > > counts = {"a":[1,- 2]}, // keep comment',
    ' 2:string text="two  spaces";}',
    'service Api{void run ( 1:R value ) throws(1:Error err)}',
    'exception Error{}',
    '@meta.Tag{label = "Hi"}',
    'senum Choice{"yes","no"}',
  ].join('\r\n');
  const expected = [
    '\uFEFF# 中文 😀',
    'struct R {',
    '\t1: map<string, list<i32>> counts = {"a": [1, -2]}, // keep comment',
    '\t2: string text = "two  spaces";',
    '}',
    'service Api {',
    '\tvoid run(1: R value) throws (1: Error err)',
    '}',
    'exception Error {}',
    '@meta.Tag {label = "Hi"}',
    'senum Choice {',
    '\t"yes",',
    '\t"no"',
    '}',
    '',
  ].join('\r\n');
  const { connection } = await startServer(t);
  const uri = 'untitled:formatting';
  await open(connection, uri, source);
  const format = () => connection.sendRequest('textDocument/formatting', { textDocument: { uri }, options: { insertSpaces: false, tabSize: 4 } });
  const edits = await format();
  assert.equal(edits[0].newText, expected);
  assert.deepEqual(edits[0].range.start, { line: 0, character: 0 });
  assert.deepEqual(edits[0].range.end, { line: 6, character: 'senum Choice{"yes","no"}'.length });
  await connection.sendNotification('textDocument/didChange', { textDocument: { uri, version: 2 }, contentChanges: [{ text: expected }] });
  assert.deepEqual(await format(), []);
  await connection.sendNotification('textDocument/didChange', { textDocument: { uri, version: 3 }, contentChanges: [{ text: 'struct Broken { 1: list<' }] });
  assert.deepEqual(await format(), []);
});

test('LSP quick fixes add and qualify includes or create a declaration in the correct file', { timeout: 15000 }, async (t) => {
  const source = [
    'include "common.thrift" // keep',
    'struct Api { 1: Model value; 2: common.New extra }',
    'service Handler { void run() throws (1: LocalError fail) }',
  ].join('\r\n');
  const root = await fixture(t, {
    'api.thrift': source,
    'models/data.thrift': 'struct Model {}',
    'common.thrift': 'struct Existing {}\n',
  });
  const uri = pathToFileURL(join(root, 'api.thrift')).href;
  const common = pathToFileURL(join(root, 'common.thrift')).href;
  const { connection, diagnostics } = await startServer(t, { workspaceFolders: [{ uri: pathToFileURL(root).href, name: 'root' }] });
  await open(connection, uri, source);
  const published = await diagnostics((item) => item.uri === uri && item.version === 1);
  assert.deepEqual(published.diagnostics.map((item) => item.code), ['unresolved-type', 'unresolved-type', 'unresolved-type']);
  const actions = (diagnostic) => connection.sendRequest('textDocument/codeAction', { textDocument: { uri }, range: diagnostic.range, context: { diagnostics: [diagnostic], only: ['quickfix'] } });
  const [forModel, forNew, forError] = await Promise.all(published.diagnostics.map(actions));
  assert.deepEqual(forModel.map((item) => item.title), ["Add include 'models/data.thrift'", "Create struct 'Model'"]);
  assert.equal(forModel[0].isPreferred, true);
  assert.deepEqual(forModel[0].edit.changes[uri], [
    { range: { start: { line: 1, character: 0 }, end: { line: 1, character: 0 } }, newText: 'include "models/data.thrift"\r\n' },
    { range: published.diagnostics[0].range, newText: 'data.Model' },
  ]);
  assert.equal(forNew[0].title, "Create struct 'New'");
  assert.equal(forNew[0].edit.changes[common][0].newText, '\nstruct New {}\n');
  assert.equal(forError[0].title, "Create exception 'LocalError'");
  assert.equal(forError[0].edit.changes[uri][0].newText, '\r\n\r\nexception LocalError {}\r\n');
});

test('LSP diagnoses unresolved includes, type and service references, and non-exception throws', { timeout: 15000 }, async (t) => {
  const lines = [
    'include "missing.thrift"',
    'cpp_include "missing.h"',
    'include "types.thrift"',
    'struct Local { 1: types.Failure error, 2: uuid id }',
    'service Api extends types.Payload {',
    '  /* 中文 😀 */ types.Unknown send(1: list<Unknown> items) throws (',
    '    1: types.Payload issue, 2: i32 raw, 3: list<types.Failure> many,',
    '    4: types.Alias good, 5: missing.Ghost unavailable, 6: types.Loop cycle',
    '  )',
    '}',
  ];
  const source = lines.join('\r\n');
  const root = await fixture(t, { 'api.thrift': source, 'types.thrift': 'struct Payload {} exception Failure {} typedef Failure Alias typedef Loop Loop' });
  const uri = pathToFileURL(join(root, 'api.thrift')).href;
  const { connection, diagnostics } = await startServer(t);
  await open(connection, uri, source);
  const result = await diagnostics((item) => item.uri === uri && item.version === 1);
  const marked = result.diagnostics.map(({ code, range }) => [code, lines[range.start.line].slice(range.start.character, range.end.character)]);
  assert.deepEqual(marked, [
    ['unresolved-include', 'missing.thrift'],
    ['unresolved-service', 'types.Payload'],
    ['unresolved-type', 'types.Unknown'],
    ['unresolved-type', 'Unknown'],
    ['invalid-throws-type', 'types.Payload'],
    ['invalid-throws-type', 'i32'],
    ['invalid-throws-type', 'list<types.Failure>'],
  ]);
});

test('LSP refreshes throws diagnostics when a transitive typedef target changes in an open buffer', { timeout: 15000 }, async (t) => {
  const source = 'include "types.thrift" service Api { void run() throws (1: types.Alias failure) }';
  const root = await fixture(t, {
    'api.thrift': source,
    'types.thrift': 'include "shared!/cause.thrift" typedef cause.Cause Alias',
    'shared!/cause.thrift': 'exception Cause {}',
  });
  const uri = pathToFileURL(join(root, 'api.thrift')).href;
  // LSP clients can send an equivalent URI with additional character escaping.
  const cause = pathToFileURL(join(root, 'shared!/cause.thrift')).href.replace('shared!', 'shared%21');
  const { connection, diagnostics, nextDiagnostics } = await startServer(t);
  const isSource = (item) => item.uri === uri && item.version === 1;
  await open(connection, uri, source);
  assert.deepEqual((await diagnostics(isSource)).diagnostics, []);
  const changed = nextDiagnostics((item) => isSource(item) && item.diagnostics.length > 0);
  await open(connection, cause, 'exception Cause {}');
  await connection.sendNotification('textDocument/didChange', {
    textDocument: { uri: cause, version: 2 }, contentChanges: [{ text: 'struct Cause {}' }],
  });
  assert.deepEqual((await changed).diagnostics.map((item) => item.code), ['invalid-throws-type']);
  const restored = nextDiagnostics((item) => isSource(item) && item.diagnostics.length === 0);
  await connection.sendNotification('textDocument/didClose', { textDocument: { uri: cause } });
  await restored;
});

test('LSP refreshes missing includes, disk edits, and higher-priority include candidates', { timeout: 15000 }, async (t) => {
  const source = 'include "types.thrift" struct Api { 1: types.Payload body }';
  const root = await fixture(t, { 'workspace/api.thrift': source });
  const uri = pathToFileURL(join(root, 'workspace/api.thrift')).href;
  const shared = join(root, 'shared', 'types.thrift');
  const local = join(root, 'workspace', 'types.thrift');
  const { connection, diagnostics, nextDiagnostics } = await startServer(t, {
    workspaceFolders: [{ uri: pathToFileURL(join(root, 'workspace')).href, name: 'workspace' }],
    initializationOptions: { includePaths: ['../shared'] },
  });
  const isSource = (item) => item.uri === uri && item.version === 1;
  const expectNext = (codes) => nextDiagnostics((item) => isSource(item) && item.diagnostics.map((d) => d.code).join() === codes);
  await open(connection, uri, source);
  assert.deepEqual((await diagnostics(isSource)).diagnostics.map((item) => item.code), ['unresolved-include']);
  let refreshed = expectNext('');
  await mkdir(dirname(shared));
  await writeFile(shared, 'struct Payload {}');
  await refreshed;
  refreshed = expectNext('unresolved-type');
  await writeFile(local, 'struct Different {}');
  await refreshed;
  refreshed = expectNext('');
  await writeFile(local, 'struct Payload {}');
  await refreshed;
  refreshed = expectNext('unresolved-type');
  await writeFile(shared, 'struct Different {}');
  await unlink(local);
  await refreshed;
  refreshed = expectNext('unresolved-include');
  await unlink(shared);
  await refreshed;
});

test('LSP revalidates diagnostics when scoped include paths change', { timeout: 15000 }, async (t) => {
  const source = 'include "types.thrift" struct Api { 1: types.Payload body }';
  const root = await fixture(t, { 'workspace/api.thrift': source, 'shared/types.thrift': 'struct Payload {}' });
  const workspace = pathToFileURL(join(root, 'workspace')).href;
  const uri = pathToFileURL(join(root, 'workspace/api.thrift')).href;
  let paths = [];
  const { connection, diagnostics, nextDiagnostics } = await startServer(t, {
    workspaceFolders: [{ uri: workspace, name: 'workspace' }],
    capabilities: { workspace: { configuration: true } },
  }, ({ items }) => items.map(({ scopeUri }) => {
    assert.equal(scopeUri, uri);
    return { includePaths: paths };
  }));
  const isSource = (item) => item.uri === uri && item.version === 1;
  await open(connection, uri, source);
  assert.deepEqual((await diagnostics(isSource)).diagnostics.map((item) => item.code), ['unresolved-include']);
  const refreshed = nextDiagnostics((item) => isSource(item) && item.diagnostics.length === 0);
  paths = ['../shared'];
  await connection.sendNotification('workspace/didChangeConfiguration', { settings: null });
  await refreshed;
});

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
    const prefix = await definition(connection, uri, source, needle);
    assert.equal(prefix.length, 1);
    assert.equal(prefix[0].targetUri, targetUri);
    assert.deepEqual(prefix[0].targetSelectionRange, included[0].targetSelectionRange);
    const prefixStart = position(source, needle);
    assert.deepEqual(prefix[0].originSelectionRange, { start: prefixStart, end: { ...prefixStart, character: prefixStart.character + 'types'.length } });
    const result = await definition(connection, uri, source, needle, 'types.'.length);
    assertTarget(result, targetUri, target, name);
    const start = { ...prefixStart, character: prefixStart.character + 'types.'.length };
    assert.deepEqual(result[0].originSelectionRange, { start, end: { ...start, character: start.character + name.length } });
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
  assertTarget(await definition(connection, uri, source, 'types.Resp', 'types.'.length), targetUri, disk, 'Resp');
  const changed = '// changed on disk\n\nstruct Resp {}';
  await writeFile(targetPath, changed);
  assertTarget(await definition(connection, uri, source, 'types.Resp', 'types.'.length), targetUri, changed, 'Resp');
  const unsaved = '// unsaved\nstruct Resp {}';
  await open(connection, targetUri, unsaved);
  assertTarget(await definition(connection, uri, source, 'types.Resp', 'types.'.length), targetUri, unsaved, 'Resp');
  await connection.sendNotification('textDocument/didChange', { textDocument: { uri: targetUri, version: 2 }, contentChanges: [{ text: 'struct Renamed {}' }] });
  assert.deepEqual(await definition(connection, uri, source, 'types.Resp', 'types.'.length), []);
  const prefix = await definition(connection, uri, source, 'types.Resp');
  assert.equal(prefix[0].targetUri, targetUri);
  assert.deepEqual(prefix[0].targetSelectionRange.start, { line: 0, character: 0 });
  await connection.sendNotification('textDocument/didClose', { textDocument: { uri: targetUri } });
  assertTarget(await definition(connection, uri, source, 'types.Resp', 'types.'.length), targetUri, changed, 'Resp');
  await unlink(targetPath);
  assert.deepEqual(await definition(connection, uri, source, 'types.Resp', 'types.'.length), []);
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
  assertTarget(await definition(connection, uri, source, 'types.Resp', 'types.'.length), pathToFileURL(join(root, 'shared/types.thrift')).href, 'struct Resp {}', 'Resp');
  paths = [join(root, 'other')];
  assertTarget(await definition(connection, uri, source, 'types.Resp', 'types.'.length), pathToFileURL(join(root, 'other/types.thrift')).href, '// other\nstruct Resp {}', 'Resp');
});

test('LSP typedef navigation works across cyclic includes without recursive file loading', { timeout: 15000 }, async (t) => {
  const a = 'include "b.thrift" struct Req {} service Api { void execute(1: b.ReqAlias req) }';
  const b = 'include "a.thrift" typedef a.Req ReqAlias';
  const root = await fixture(t, { 'a.thrift': a, 'b.thrift': b });
  const aUri = pathToFileURL(join(root, 'a.thrift')).href;
  const bUri = pathToFileURL(join(root, 'b.thrift')).href;
  const { connection } = await startServer(t);
  await open(connection, aUri, a);
  assertTarget(await definition(connection, aUri, a, 'b.ReqAlias', 'b.'.length), bUri, b, 'ReqAlias');
  await open(connection, bUri, b);
  assertTarget(await definition(connection, bUri, b, 'a.Req', 'a.'.length), aUri, a, 'Req');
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

test('LSP hover displays struct and field docs at declarations and type references', { timeout: 15000 }, async (t) => {
  const source = '/**\r\n * Payload documentation 😀.\r\n *\r\n * Additional details.\r\n */\r\nstruct Req {\r\n // Display name.\r\n string name\r\n}\r\nstruct Resp {}\r\nservice Api { Resp execute(1: Req req) }';
  const uri = 'untitled:documented-types';
  const { connection } = await startServer(t);
  await open(connection, uri, source);
  const declaration = await hover(connection, uri, source, 'Req {');
  assert.equal(declaration.contents.kind, 'markdown');
  assert.equal(declaration.contents.value, '```thrift\nstruct Req\n```\n\nPayload documentation 😀.\n\nAdditional details.');
  const reference = await hover(connection, uri, source, 'Req req');
  assert.deepEqual(reference.contents, declaration.contents);
  const start = position(source, 'Req req');
  assert.deepEqual(reference.range, { start, end: { ...start, character: start.character + 3 } });
  const field = await hover(connection, uri, source, 'string name', 7);
  assert.equal(field.contents.value, '```thrift\nstring name\n```\n\nDisplay name.');
  const response = await hover(connection, uri, source, 'Resp execute');
  assert.equal(response.contents.value, '```thrift\nstruct Resp\n```');
  assert.equal(await hover(connection, uri, source, 'Payload documentation'), null);
  assert.equal(await hover(connection, uri, source, 'string name'), null);
});

test('LSP hover refreshes imported struct comments from disk and unsaved buffers', { timeout: 15000 }, async (t) => {
  const source = 'include "types.thrift" service Api { void execute(1: types.Req req) }';
  const root = await fixture(t, { 'service.thrift': source, 'types.thrift': '/** Original payload. */\nstruct Req {}' });
  const uri = pathToFileURL(join(root, 'service.thrift')).href;
  const path = join(root, 'types.thrift');
  const targetUri = pathToFileURL(path).href;
  const { connection } = await startServer(t);
  await open(connection, uri, source);
  const original = await hover(connection, uri, source, 'types.Req');
  assert.ok(original.contents.value.includes('Original payload.'));
  await writeFile(path, '// Updated on disk.\nstruct Req {}');
  assert.ok((await hover(connection, uri, source, 'types.Req')).contents.value.includes('Updated on disk.'));
  await open(connection, targetUri, '/** Unsaved buffer. */\nstruct Req {}');
  assert.ok((await hover(connection, uri, source, 'types.Req')).contents.value.includes('Unsaved buffer.'));
  await connection.sendNotification('textDocument/didChange', { textDocument: { uri: targetUri, version: 2 }, contentChanges: [{ text: '// Revised buffer.\nstruct Req {}' }] });
  assert.ok((await hover(connection, uri, source, 'types.Req')).contents.value.includes('Revised buffer.'));
  await connection.sendNotification('textDocument/didClose', { textDocument: { uri: targetUri } });
  assert.ok((await hover(connection, uri, source, 'types.Req')).contents.value.includes('Updated on disk.'));
  await unlink(path);
  assert.equal(await hover(connection, uri, source, 'types.Req'), null);
});

test('LSP hover supports include search paths and plaintext clients', { timeout: 15000 }, async (t) => {
  const source = 'include "types.thrift" service Api { types.Req execute() }';
  const root = await fixture(t, { 'src/service.thrift': source, 'shared/types.thrift': '# Shared payload.\nstruct Req {}' });
  const uri = pathToFileURL(join(root, 'src/service.thrift')).href;
  const { connection } = await startServer(t, {
    workspaceFolders: [{ uri: pathToFileURL(root).href, name: 'workspace' }],
    initializationOptions: { includePaths: ['shared'] },
    capabilities: { textDocument: { hover: { contentFormat: ['plaintext'] } } },
  });
  await open(connection, uri, source);
  const result = await hover(connection, uri, source, 'types.Req');
  assert.deepEqual(result.contents, { kind: 'plaintext', value: 'struct Req\n\nShared payload.' });
  assert.equal(await hover(connection, uri, source, 'types.thrift'), null);
});

test('LSP hover keeps trailing and detached comments out of subsequent structs', { timeout: 15000 }, async (t) => {
  const source = 'struct First {} // First only.\n\n// Detached note.\n\nstruct Second {}\n// Attached note.\nstruct Third {}';
  const uri = 'untitled:comment-ownership';
  const { connection } = await startServer(t);
  await open(connection, uri, source);
  assert.ok((await hover(connection, uri, source, 'First {}')).contents.value.includes('First only.'));
  assert.equal((await hover(connection, uri, source, 'Second {}')).contents.value, '```thrift\nstruct Second\n```');
  assert.ok((await hover(connection, uri, source, 'Third {}')).contents.value.includes('Attached note.'));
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
