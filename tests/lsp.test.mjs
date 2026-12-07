import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { EventEmitter, once } from 'node:events';
import { watch } from 'node:fs';
import { access, mkdir, mkdtemp, realpath, rename, rm, symlink, unlink, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import test from 'node:test';
import { TextDocument } from 'vscode-languageserver-textdocument';
import { CancellationTokenSource, createMessageConnection, StreamMessageReader, StreamMessageWriter } from 'vscode-jsonrpc/node';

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
  await connection.sendNotification('initialized', {});
  return { connection, capabilities: initialized.capabilities, diagnostics, published: messages, nextDiagnostics: (predicate) => diagnostics(predicate, messages.length) };
}

test('LSP lifecycle keeps the outline and diagnostics current across rapid edits and close', { timeout: 15000 }, async (t) => {
  const { connection, capabilities, diagnostics, published } = await startServer(t);
  assert.equal(capabilities.positionEncoding, 'utf-16');
  assert.equal(capabilities.definitionProvider, true);
  assert.equal(capabilities.selectionRangeProvider, true);
  assert.equal(capabilities.hoverProvider, true);
  assert.equal(capabilities.typeHierarchyProvider, true);
  assert.equal(capabilities.inlayHintProvider, true);
  assert.equal(capabilities.codeLensProvider.resolveProvider, true);
  assert.deepEqual(capabilities.semanticTokensProvider.legend.tokenTypes,
    ['type', 'enum', 'interface', 'parameter', 'variable', 'property', 'enumMember', 'method', 'namespace']);
  assert.deepEqual(capabilities.completionProvider.triggerCharacters, ['.', '/', '"', "'"]);
  const uri = 'untitled:lifecycle';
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
    contentChanges: [{ text: 'struct Intermediate {' }],
  });
  await connection.sendNotification('textDocument/didChange', {
    textDocument: { uri, version: 4 },
    contentChanges: [{ text: 'struct Renamed { 1: i64 id }' }],
  });
  const renamed = await connection.sendRequest('textDocument/documentSymbol', { textDocument: { uri } });
  assert.equal(renamed[0].name, 'Renamed');
  assert.deepEqual((await diagnostics((item) => item.version === 4)).diagnostics, []);

  await connection.sendNotification('textDocument/didClose', { textDocument: { uri } });
  assert.deepEqual((await diagnostics((item) => item.uri === uri && item.version === undefined)).diagnostics, []);
  assert.deepEqual(await connection.sendRequest('textDocument/documentSymbol', { textDocument: { uri } }), []);
  assert.deepEqual(published.map((item) => item.version), [1, 2, 4, undefined]);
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

test('LSP warns on out-of-range explicit field IDs without changing existing errors', { timeout: 15000 }, async (t) => {
  const lines = [
    'exception Failure { -0x8001: string reason }',
    'struct Request {',
    '  /* 中文 😀 */ +0X8000: i32 wide,',
    '  65537: i32 wraps, 1: i32 valid,',
    '  -32768: i32 low, 32767: i32 high, -1: i32 legacy,',
    '  i32 implicit,',
    '}',
    'union Choice { 65536: i32 count }',
    'service Api {',
    '  oneway void send(+32768: Request req) throws (9223372036854775809: Failure issue)',
    '}',
  ];
  const uri = 'untitled:field-id-bounds.thrift';
  const { connection, diagnostics } = await startServer(t);
  await open(connection, uri, lines.join('\r\n'));
  const { diagnostics: found } = await diagnostics((item) => item.uri === uri && item.version === 1);
  assert.deepEqual(found.filter(({ code }) => code === 'field-id-out-of-range').map(({ range: { start, end }, severity }) =>
    [lines[start.line].slice(start.character, end.character), severity]), [
    ['-0x8001', 2], ['+0X8000', 2], ['65537', 2], ['65536', 2], ['+32768', 2], ['9223372036854775809', 2],
  ]);
  assert.deepEqual(found.filter(({ code }) => code !== 'field-id-out-of-range').map(({ code, severity }) => [code, severity]), [['oneway-throws', 1]]);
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

test('LSP checks implicit field IDs and fixes ignored optional RPC parameters', { timeout: 15000 }, async (t) => {
  const source = [
    'exception Failure {}',
    'struct Item { string first, 1: i32 collision, 32767: i32 high, string overflow }',
    'union Choice { i32 first, 1: i32 collision }',
    'exception Clash { string first, 1: string collision }',
    'service Api { void run(i32 first, 1: i32 collision, optional /* retain */ string argument) throws (Failure first, 1: Failure collision) }',
    'struct Ordinary { 1: optional string name }',
  ].join('\r\n');
  const uri = 'untitled:implicit-fields';
  const { connection, diagnostics } = await startServer(t);
  await open(connection, uri, source);
  const document = TextDocument.create(uri, 'thrift', 1, source);
  const found = (await diagnostics((item) => item.uri === uri && item.version === 1)).diagnostics;
  assert.deepEqual(found.map(({ code, severity, range }) => [code, severity, document.getText(range)]), [
    ['duplicate-field-id', 1, '1'], ['field-id-out-of-range', 2, 'overflow'],
    ['duplicate-field-id', 1, '1'], ['duplicate-field-id', 1, '1'], ['duplicate-field-id', 1, '1'],
    ['optional-rpc-parameter', 2, 'optional'], ['duplicate-field-id', 1, '1'],
  ]);
  const warning = found.find(({ code }) => code === 'optional-rpc-parameter');
  const [fix] = await connection.sendRequest('textDocument/codeAction', { textDocument: { uri }, range: warning.range, context: { diagnostics: [warning], only: ['quickfix'] } });
  assert.equal(fix.isPreferred, true);
  const updated = TextDocument.applyEdits(document, fix.edit.changes[uri]);
  assert.equal(updated, source.replace('optional /* retain */', '/* retain */'));
  await connection.sendNotification('textDocument/didChange', { textDocument: { uri, version: 2 }, contentChanges: [{ text: updated }] });
  assert.ok((await diagnostics((item) => item.uri === uri && item.version === 2)).diagnostics.every(({ code }) => code !== 'optional-rpc-parameter'));
  assert.deepEqual(await connection.sendRequest('textDocument/codeAction', { textDocument: { uri }, range: warning.range, context: { diagnostics: [warning] } }), []);
});

test('LSP returns semantic classifications and inferred numeric hints', { timeout: 15000 }, async (t) => {
  const source = [
    'include "types.model.thrift"',
    'include "Local.thrift"',
    'enum Local { FIRST, FIXED = 5, NEXT }',
    'struct Request { string first, 4: types /* comment words */ .model.User fixed, string next }',
    'struct Annotated {',
    '  @Local.Tag',
    '  optional list<string> labels',
    '}',
    'const types.model.State DEFAULT = types.model /* another comment */ .State.READY',
    'const i32 SHADOWED = Local.FIRST',
    'const types.model.User RECORD = {"name": "Alice", "active": "yes"}',
    'const map<string, string> MAP = {"name": "Ordinary map key"}',
  ].join('\n');
  const types = 'struct User { 1: string name (deprecated), 2: string active }\nenum State { READY } (deprecated)';
  const root = await fixture(t, { 'api.thrift': source, 'types.model.thrift': types, 'Local.thrift': 'const i32 FIRST = 10\nstruct Tag {}' });
  const uri = pathToFileURL(join(root, 'api.thrift')).href;
  const { connection, capabilities } = await startServer(t);
  await open(connection, uri, source);
  const document = TextDocument.create(uri, 'thrift', 1, source);
  const semantic = await connection.sendRequest('textDocument/semanticTokens/full', { textDocument: { uri } });
  const names = capabilities.semanticTokensProvider.legend.tokenTypes;
  const modifiers = capabilities.semanticTokensProvider.legend.tokenModifiers;
  const decoded = [];
  let line = 0;
  let character = 0;
  for (let i = 0; i < semantic.data.length; i += 5) {
    line += semantic.data[i];
    character = semantic.data[i] ? semantic.data[i + 1] : character + semantic.data[i + 1];
    const start = { line, character };
    const end = { line, character: character + semantic.data[i + 2] };
    decoded.push({
      text: document.getText({ start, end }), line, type: names[semantic.data[i + 3]],
      modifiers: modifiers.filter((_, index) => semantic.data[i + 4] & (1 << index)),
    });
  }
  assert.ok(decoded.some(({ text, type }) => text === 'types' && type === 'namespace'));
  assert.ok(decoded.some(({ text, type }) => text === 'User' && type === 'type'));
  assert.ok(decoded.some(({ text, type, modifiers: values }) => text === 'DEFAULT' && type === 'variable' && values.includes('readonly')));
  const enumValueLine = position(source, 'DEFAULT').line;
  assert.deepEqual(decoded.filter(({ line }) => line === enumValueLine).slice(-4).map(({ text, type, modifiers }) => [text, type, modifiers]), [
    ['types', 'namespace', []], ['model', 'namespace', []], ['State', 'enum', ['deprecated']], ['READY', 'enumMember', ['readonly']],
  ]);
  assert.deepEqual(decoded.filter(({ line, type }) => line === position(source, 'RECORD').line && type === 'property').map(({ text, modifiers }) =>
    [text, modifiers]), [['name', ['deprecated']], ['active', []]]);
  assert.ok(!decoded.some(({ line, type }) => line === position(source, 'MAP =').line && type === 'property'));
  assert.deepEqual(decoded.filter(({ line, text }) => line === position(source, 'SHADOWED').line && (text === 'Local' || text === 'FIRST'))
    .map(({ text, type }) => [text, type]), [['Local', 'enum'], ['FIRST', 'enumMember']]);
  assert.ok(decoded.every(({ text }) => !['comment', 'words', 'another'].includes(text)));

  const hints = (start, end) => connection.sendRequest('textDocument/inlayHint', { textDocument: { uri }, range: { start, end } });
  const allHints = await hints({ line: 0, character: 0 }, document.positionAt(source.length));
  assert.deepEqual(allHints.map(({ label }) => label), [' = 0', ' = 6', '1:', '5:', '1:']);
  const member = position(source, 'FIRST, FIXED');
  assert.deepEqual(await hints(member, { ...member, character: member.character + 1 }), []);
  const field = position(source, 'optional list<string>');
  assert.deepEqual(allHints.at(-1).position, field);
  assert.deepEqual(await hints(position(source, '@Local.Tag'), { ...field, character: 0 }), []);
  assert.deepEqual(await hints(field, { ...field, character: field.character + 1 }), [allHints.at(-1)]);
});

test('LSP completes local and included types and filters service inheritance candidates', { timeout: 15000 }, async (t) => {
  const source = '// 中文 😀\r\ninclude "types.thrift"\r\ninclude "missing.thrift"\r\nstruct Local {}\r\nservice LocalBase {}\r\nservice Api extends types.Base {\r\n  list<types.Request> execute(1: Local input, 2: types /* keep */ . ReStale second)\r\n}\r\n';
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
  const spaced = await completion(connection, uri, source, 'ReStale', 2);
  assert.deepEqual(labels(spaced), ['types.Request']);
  assert.equal(spaced[0].filterText, 'Request');
  assert.equal(TextDocument.applyEdits(TextDocument.create(uri, 'thrift', 1, source), [spaced[0].textEdit]), source.replace('ReStale', 'Request'));

  await open(connection, typesUri, 'struct Unsaved {}\nservice UnsavedBase {}');
  assert.deepEqual(labels(await completion(connection, uri, source, 'types.Request', 'types.'.length)), ['types.Unsaved']);
  assert.deepEqual(labels(await completion(connection, uri, source, 'types.Base', 'types.'.length)), ['types.UnsavedBase']);
});

test('LSP resolves constants and enum members for definition, hover, diagnostics, and completion', { timeout: 15000 }, async (t) => {
  const target = [
    '// Request limit.',
    'const i32 LIMIT = 50',
    'enum State {',
    '  // Ready to process.',
    '  READY = 1,',
    '}',
    'typedef State Alias',
  ].join('\n');
  const source = [
    'include "shared/types.thrift"',
    'include "missing.thrift"',
    'enum Local { OPEN = 1 }',
    'const i32 CAP = types.LIMIT',
    'const Local LOCAL = Local.OPEN',
    'typedef types.Alias Status',
    'const Status BARE = READY',
    'const types.State QUALIFIED = types.State.READY',
    'const types.State SPACED = types /* include */ . State /* enum */ . READY',
    'const list<Status> STATES = [READY]',
    'const map<i32, Status> BY_ID = {CAP: READY}',
    'struct Model { 1: Status state = types.State.UNKNOWN; 2: i32 cap = MissingLimit }',
    'const Model MODEL = {state: types.State.READY}',
    'const i32 EXTERNAL = missing.LIMIT',
    'const MissingType UNVERIFIED = BARE',
    '@meta.Tag{state = types.State.READY, dialect = NotKnownHere} struct Tagged {}',
  ].join('\n');
  const root = await fixture(t, { 'api.thrift': source, 'shared/types.thrift': target });
  const uri = pathToFileURL(join(root, 'api.thrift')).href;
  const importedUri = pathToFileURL(join(root, 'shared/types.thrift')).href;
  const { connection, diagnostics, nextDiagnostics } = await startServer(t);
  await open(connection, uri, source);
  const current = (item) => item.uri === uri && item.version === 1;
  const result = await diagnostics(current);
  assert.deepEqual(result.diagnostics.map(({ code, message }) => [code, message]), [
    ['unresolved-include', "Cannot find include 'missing.thrift'."],
    ['unresolved-value', "Cannot resolve value 'types.State.UNKNOWN'."],
    ['unresolved-value', "Cannot resolve value 'MissingLimit'."],
    ['unresolved-type', "Cannot resolve type 'MissingType'."],
    ['unresolved-annotation', "Cannot resolve annotation 'meta.Tag'."],
  ]);
  const find = (needle, shift) => definition(connection, uri, source, needle, shift);
  assertTarget(await find('struct Model', 'struct '.length), uri, source, 'Model');
  assertTarget(await find('OPEN = 1'), uri, source, 'OPEN');
  assertTarget(await find('state = types.State.UNKNOWN'), uri, source, 'state');
  assertTarget(await find('types.LIMIT', 'types.'.length), importedUri, target, 'LIMIT');
  assertTarget(await find('CAP:'), uri, source, 'CAP');
  assertTarget(await find('BARE = READY', 'BARE = '.length), importedUri, target, 'READY');
  assertTarget(await find('Local.OPEN'), uri, source, 'Local');
  assertTarget(await find('Local.OPEN', 'Local.'.length), uri, source, 'OPEN');
  const parts = ['types.State.READY', 'types /* include */ . State /* enum */ . READY'];
  for (const value of parts) {
    for (const part of ['State', 'READY']) {
      const shift = value.indexOf(part);
      const links = await find(value, shift);
      assertTarget(links, importedUri, target, part);
      const base = position(source, value);
      assert.deepEqual(links[0].originSelectionRange, {
        start: { ...base, character: base.character + shift },
        end: { ...base, character: base.character + shift + part.length },
      });
    }
  }
  const prefix = await find('types.State.READY');
  assert.equal(prefix[0].targetUri, importedUri);
  assert.deepEqual(prefix[0].targetSelectionRange.start, { line: 0, character: 0 });
  assert.ok((await hover(connection, uri, source, 'types.LIMIT')).contents.value.includes('Request limit.'));
  assert.ok((await hover(connection, uri, source, 'types.State.READY')).contents.value.includes('Ready to process.'));

  const qualified = await completion(connection, uri, source, 'types.State.READY', 'types.State.'.length);
  assert.deepEqual(qualified.map((item) => item.label), ['types.State.READY']);
  const spaced = await completion(connection, uri, source, 'State /* enum */ . READY', 'State /* enum */ . RE'.length);
  assert.deepEqual(spaced.map(({ label, textEdit }) => [label, textEdit.newText]), [['types.State.READY', 'READY']]);
  const bare = await completion(connection, uri, source, 'STATES = [READY]', 'STATES = ['.length);
  assert.equal(bare.find(({ label }) => label === 'READY').kind, 20);
  assert.equal(bare.find(({ label }) => label === 'CAP').kind, 21);
  assert.ok(!bare.some(({ label }) => label === 'Local' || label === 'types.State'));

  const refreshed = nextDiagnostics((item) => current(item) && item.diagnostics.some((entry) => entry.message.includes("'READY'")));
  await open(connection, importedUri, target.replace('  READY', '  RENAMED'));
  assert.ok((await refreshed).diagnostics.some(({ code }) => code === 'unresolved-value'));
});

test('LSP checks literals and resolves enum members inside cross-file container typedefs', { timeout: 15000 }, async (t) => {
  const types = [
    'enum State { READY = 1 }',
    'typedef i8 Tiny',
    'typedef list<State> States',
    'typedef map<Tiny, States> StateMap',
  ].join('\n');
  const lines = [
    'include "types.thrift"',
    'const i32 TEXT = "abc"',
    'const types.Tiny SMALL = +0x80',
    'const i64 HUGE = - /* sign */ 9223372036854775809',
    'const i64 MIN = -9223372036854775808',
    'const bool ENABLED = 1',
    'const double RATIO = 2',
    'struct Req { 1: list<i32> ids = [1, "x"]; 2: set<i16> flags = [0x8000] }',
    'const types.StateMap INITIAL = {"bad key": [READY], 1: "not a list"}',
    'const types.States ALIAS = [READY]',
    'const Unknown UNVERIFIED = ["v"]',
    'const Req RECORD = {ids: [1]}',
    'const list<i32> WRONG_CONTAINER = {1: 2}',
    'const double OVERFLOW = 1e400',
    'const list<double> RANGES = [-1.0e400, 1e-400, 1e300, 9007199254740993]',
    'const i8 OCTAL = 0o177',
    'const i8 OCTAL_TOO_WIDE = +0o200',
  ];
  const text = lines.join('\n');
  const root = await fixture(t, { 'types.thrift': types, 'api.thrift': text });
  const uri = pathToFileURL(join(root, 'api.thrift')).href;
  const typesUri = pathToFileURL(join(root, 'types.thrift')).href;
  const { connection, diagnostics, nextDiagnostics } = await startServer(t);
  await open(connection, uri, text);
  const current = (message) => message.uri === uri && message.version === 1;
  const found = (await diagnostics(current)).diagnostics;
  assert.deepEqual(found.map(({ code, range: { start, end } }) => [code, lines[start.line].slice(start.character, end.character)]), [
    ['unresolved-type', 'Unknown'],
    ['value-type-mismatch', '"abc"'],
    ['integer-out-of-range', '+0x80'],
    ['integer-out-of-range', '- /* sign */ 9223372036854775809'],
    ['value-type-mismatch', '"x"'],
    ['integer-out-of-range', '0x8000'],
    ['value-type-mismatch', '"bad key"'],
    ['value-type-mismatch', '"not a list"'],
    ['value-type-mismatch', '{1: 2}'],
    ['double-out-of-range', '1e400'],
    ['double-out-of-range', '-1.0e400'],
    ['integer-out-of-range', '+0o200'],
  ]);
  const target = await definition(connection, uri, text, '[READY]', 1);
  assertTarget(target, typesUri, types, 'READY');
  const completionItems = await completion(connection, uri, text, 'ALIAS = [READY]', 'ALIAS = ['.length);
  assert.ok(completionItems.some(({ label }) => label === 'READY'));
  const fields = await completion(connection, uri, text, 'ids: [1]', 'i'.length);
  assert.deepEqual(fields.map(({ label, textEdit }) => [label, textEdit.newText]), [['ids', '"ids"']]);

  const refreshed = nextDiagnostics((message) => current(message) && message.diagnostics.length === found.length - 1);
  await open(connection, typesUri, types.replace('typedef i8 Tiny', 'typedef i16 Tiny'));
  assert.equal((await refreshed).diagnostics.some((item) => item.range.start.line === 2), false);
});

test('LSP checks resolved enum member ownership and preserves integer compatibility', { timeout: 15000 }, async (t) => {
  const lines = [
    'include "types.thrift"',
    'include "other.thrift"',
    'const types.State FOREIGN = other.Mode.READY',
    'const types.State REPEATED = FOREIGN',
    'const types.State TRANSITIVE = other.DEFAULT',
    'const types.State TEXT = other.TEXT',
    'const list<types.State> NESTED = [other.Mode.OFF, "READY", READY, 1]',
    'struct Request { 1: types.State mode = 3.5 }',
    'const map<types.State, i32> BY_STATE = {other.Mode.OFF: 1}',
    'const types.State MATCHED = types.DEFAULT',
    'const types.State INTEGER = +0x1',
    'const types.Flavor LEGACY = "vanilla"',
    'const i32 NUMERIC = other.Mode.OFF',
    'const types.State QUALIFIED = types.Mode.READY',
    'const string BAD_TEXT = types.Mode.READY',
    'const list<i32> BAD_ITEMS = other.Mode.OFF',
    'const string VIA_NUMBER = NUMERIC',
    'const string NO_ECHO = BAD_TEXT',
    'const types.State TOO_HIGH = +0x80000000',
    'const i64 WIDE = 2147483648',
    'const types.State FROM_INTEGER = WIDE',
    'struct Bounds { 1: types.State state = -2147483649 }',
    'const list<types.State> FIT = [-2147483648, 2147483647]',
    'const i8 SMALL = types.Mode.BIG',
    'const list<i16> SMALL_LIST = [types.Mode.LOW]',
    'const i16 WIDE_ENOUGH = types.Mode.BIG',
    'const i8 INDIRECT = WIDE_ENOUGH',
  ];
  const source = lines.join('\r\n');
  const root = await fixture(t, {
    'api.thrift': source,
    'types.thrift': 'enum Mode { READY = 1, BIG = 128, LOW = -32769 }\ntypedef Mode State\nconst Mode DEFAULT = READY\nsenum Flavor { "vanilla" }',
    'other.thrift': 'enum Mode { READY = 1, OFF = 2 }\nconst Mode DEFAULT = OFF\nconst string TEXT = "READY"',
  });
  const uri = pathToFileURL(join(root, 'api.thrift')).href;
  const { connection, diagnostics } = await startServer(t);
  await open(connection, uri, source);
  const { diagnostics: found } = await diagnostics((event) => event.uri === uri && event.version === 1);
  assert.deepEqual(found.map(({ code, range: { start, end } }) => [code, start.line, lines[start.line].slice(start.character, end.character)]), [
    ['value-type-mismatch', 2, 'other.Mode.READY'],
    ['value-type-mismatch', 4, 'other.DEFAULT'],
    ['value-type-mismatch', 5, 'other.TEXT'],
    ['value-type-mismatch', 6, 'other.Mode.OFF'],
    ['value-type-mismatch', 8, 'other.Mode.OFF'],
    ['value-type-mismatch', 14, 'types.Mode.READY'],
    ['value-type-mismatch', 15, 'other.Mode.OFF'],
    ['value-type-mismatch', 16, 'NUMERIC'],
    ['integer-out-of-range', 20, 'WIDE'],
    ['integer-out-of-range', 23, 'types.Mode.BIG'],
    ['integer-out-of-range', 24, 'types.Mode.LOW'],
    ['integer-out-of-range', 26, 'WIDE_ENOUGH'],
    ['value-type-mismatch', 6, '"READY"'],
    ['value-type-mismatch', 7, '3.5'],
    ['integer-out-of-range', 18, '+0x80000000'],
    ['integer-out-of-range', 21, '-2147483649'],
  ]);
  assert.match(found[0].message, /Expected a member of enum 'Mode'/);

  const labels = async (needle, shift) => (await completion(connection, uri, source, needle, shift)).map(({ label }) => label);
  assert.deepEqual(await labels('other.Mode.READY', 'other.Mode.R'.length), []);
  assert.deepEqual(await labels('types.Mode.READY', 'types.Mode.R'.length), ['types.Mode.READY']);
  assert.deepEqual(await labels('types.DEFAULT', 'types.D'.length), ['types.DEFAULT']);
  assert.deepEqual(await labels('NUMERIC = other.Mode.OFF', 'NUMERIC = other.Mode.O'.length), ['other.Mode.OFF']);
  assert.ok(!(await labels('NESTED = [other.Mode.OFF', 'NESTED = [other.'.length)).includes('other.Mode.OFF'));
});

test('LSP diagnoses equal map keys at their repeated occurrences', { timeout: 15000 }, async (t) => {
  const lines = [
    'include "maps.thrift"',
    `const maps.ByName TEXT = {"a\\t": 1, 'a\\t': 2, "a\\t": 3}`,
    'const maps.ById NUMBERS = {1: 1, + /* 中文 😀 */ 0x1: 2, 9007199254740992: 3, 9007199254740993: 4, +0x20000000000001: 5}',
    `const list<maps.ByName> NESTED = [{"x": 1}, {"x": 2, 'x': 3}]`,
    'const string KEY = "same"',
    'const maps.ByName CONSTANT_KEYS = {KEY: 1, KEY: 2}',
    'const map<i8, i32> TOO_WIDE = {128: 1, 0x80: 2}',
    'enum LocalMode { READY = 6 }',
    'const maps.ByMode ENUMS = {maps.Mode.READY: 1, READY: 2, 0x6: 3, maps.Mode.START: 4, LocalMode.READY: 5}',
    'const maps.ByFlag FLAGS = {true: 1, +0x1: 2, false: 3, -0: 4}',
    'const maps.ByDouble DOUBLES = {1: 1, 1.0: 2, 1.0e0: 3, -0.0: 4, 0: 5, 1.5: 6}',
    `const map<binary, i32> BYTES = {"same": 1, 'same': 2, "different": 3}`,
    'const i32 KEY_ID = maps.NUMBER_ALIAS',
    'const maps.ById REFERENCES = {1: 1, KEY_ID: 2, maps.NUMBER_ALIAS: 3}',
    'const maps.ByName STRINGS = {"same": 1, maps.TEXT: 2}',
    'const maps.ByDouble REALS = {1.0: 1, maps.NUMBER_ALIAS: 2}',
    'const maps.ByMode MODES = {maps.Mode.READY: 1, maps.DEFAULT_MODE: 2}',
    'const maps.ByFlag BOOLEANS = {true: 1, maps.TRUE: 2}',
    'const i32 LOOP = LOOP',
    'const map<i32, i32> UNVERIFIED = {LOOP: 1, LOOP: 2}',
  ];
  const source = lines.join('\r\n');
  const root = await fixture(t, {
    'api.thrift': source,
    'maps.thrift': [
      'typedef string Name', 'typedef i64 Id', 'typedef map<Name, i32> ByName', 'typedef map<Id, i32> ById',
      'enum Mode { START = 5, READY }', 'typedef Mode KeyMode', 'typedef map<KeyMode, i32> ByMode',
      'typedef bool Flag', 'typedef map<Flag, i32> ByFlag',
      'typedef double Ratio', 'typedef map<Ratio, i32> ByDouble',
      'const i32 NUMBER = 1', 'const i32 NUMBER_ALIAS = NUMBER', 'const string TEXT = "same"',
      'const Mode DEFAULT_MODE = READY', 'const bool TRUE = true',
    ].join('\n'),
  });
  const uri = pathToFileURL(join(root, 'api.thrift')).href;
  const { connection, diagnostics } = await startServer(t, {
    capabilities: { textDocument: { publishDiagnostics: { relatedInformation: true } } },
  });
  await open(connection, uri, source);
  const { diagnostics: found } = await diagnostics((event) => event.uri === uri && event.version === 1);
  const text = ({ start, end }) => lines[start.line].slice(start.character, end.character);
  assert.deepEqual(found.map(({ code, range }) => [code, text(range)]), [
    ['value-type-mismatch', 'LocalMode.READY'],
    ['duplicate-map-key', "'a\\t'"],
    ['duplicate-map-key', '"a\\t"'],
    ['duplicate-map-key', '+ /* 中文 😀 */ 0x1'],
    ['duplicate-map-key', '+0x20000000000001'],
    ['duplicate-map-key', "'x'"],
    ['duplicate-map-key', 'KEY'],
    ['integer-out-of-range', '128'],
    ['integer-out-of-range', '0x80'],
    ['duplicate-map-key', 'READY'],
    ['duplicate-map-key', '0x6'],
    ['duplicate-map-key', '+0x1'],
    ['duplicate-map-key', '-0'],
    ['duplicate-map-key', '1.0'],
    ['duplicate-map-key', '1.0e0'],
    ['duplicate-map-key', '0'],
    ['duplicate-map-key', "'same'"],
    ['duplicate-map-key', 'KEY_ID'], ['duplicate-map-key', 'maps.NUMBER_ALIAS'],
    ['duplicate-map-key', 'maps.TEXT'], ['duplicate-map-key', 'maps.NUMBER_ALIAS'],
    ['duplicate-map-key', 'maps.DEFAULT_MODE'], ['duplicate-map-key', 'maps.TRUE'],
    ['cyclic-constant', 'LOOP'],
  ]);
  assert.deepEqual(found.filter(({ code }) => code === 'duplicate-map-key').map(({ relatedInformation: [{ location }] }) => [location.uri, text(location.range)]),
    ['"a\\t"', '"a\\t"', '1', '9007199254740993', '"x"', 'KEY', 'maps.Mode.READY', 'maps.Mode.READY', 'true', 'false', '1', '1', '-0.0', '"same"', '1', '1', '"same"', '1.0', 'maps.Mode.READY', 'true'].map((key) => [uri, key]));
});

test('LSP checks the actual value of referenced constants across includes', { timeout: 15000 }, async (t) => {
  const raw = [
    'const string TEXT = "abc"',
    'const binary DATA = "abc"',
    'const bool FLAG = true',
    'const i32 WIDE = 128',
    'const list<i32> NUMBERS = [42, WIDE]',
  ].join('\n');
  const bridge = [
    'include "deps/raw.thrift"',
    'const string TEXT = raw.TEXT',
    'const binary DATA = raw.DATA',
    'const bool FLAG = raw.FLAG',
    'const i32 CHAIN = raw.WIDE',
    'const list<i32> VALUES = raw.NUMBERS',
  ].join('\n');
  const lines = [
    'include "bridge.thrift"',
    'const i32 LIMIT = bridge.TEXT',
    'const i8 NO_REPEAT = LIMIT',
    'const i32 SAFE = 42',
    'const i8 SMALL = SAFE',
    'struct Req { 1: i8 limit = bridge.CHAIN }',
    'const list<i8> IDS = bridge.VALUES',
    'const list<list<i8>> NESTED = [bridge.VALUES]',
    'const string CYCLIC = CYCLIC',
    'const i32 NOT_VERIFIED = CYCLIC',
    'const i32 FROM_BOOL = bridge.FLAG',
    'const string FROM_BINARY = bridge.DATA',
    'const i32 BOOLEAN_LITERAL = true',
    'const binary FROM_STRING = bridge.TEXT',
    'const map<i32, i32> FLAG_KEYS = {bridge.FLAG: 1, 1: 2}',
  ];
  const source = lines.join('\n');
  const root = await fixture(t, { 'api.thrift': source, 'bridge.thrift': bridge, 'deps/raw.thrift': raw });
  const uri = pathToFileURL(join(root, 'api.thrift')).href;
  const rawUri = pathToFileURL(join(root, 'deps/raw.thrift')).href;
  const { connection, diagnostics, nextDiagnostics } = await startServer(t);
  await open(connection, uri, source);
  const current = (message) => message.uri === uri && message.version === 1;
  const found = (await diagnostics(current)).diagnostics;
  const observed = (items) => items.map(({ code, range: { start, end } }) => [code, lines[start.line].slice(start.character, end.character)]);
  assert.deepEqual(observed(found), [
    ['value-type-mismatch', 'bridge.TEXT'],
    ['integer-out-of-range', 'bridge.CHAIN'],
    ['integer-out-of-range', 'bridge.VALUES'],
    ['integer-out-of-range', 'bridge.VALUES'],
    ['value-type-mismatch', 'bridge.FLAG'],
    ['value-type-mismatch', 'bridge.DATA'],
    ['value-type-mismatch', 'bridge.FLAG'],
    ['cyclic-constant', 'CYCLIC'],
  ]);
  const updated = nextDiagnostics((message) => current(message) && message.diagnostics.length === 5);
  await open(connection, rawUri, raw.replace('WIDE = 128', 'WIDE = 127'));
  assert.deepEqual(observed((await updated).diagnostics), [
    ['value-type-mismatch', 'bridge.TEXT'], ['value-type-mismatch', 'bridge.FLAG'],
    ['value-type-mismatch', 'bridge.DATA'], ['value-type-mismatch', 'bridge.FLAG'],
    ['cyclic-constant', 'CYCLIC'],
  ]);
});

test('LSP checks declared container types even for empty referenced values', { timeout: 15000 }, async (t) => {
  const values = [
    'enum A { READY }', 'enum B { READY }',
    'const list<i32> INTS = []', 'const list<i32> ALIAS = INTS',
    'typedef list<A> Modes', 'const Modes ENUMS = []',
    'const list<i32> SMALL = [7]',
  ].join('\n');
  const source = [
    'include "values.thrift"',
    'const list<string> TEXT = values.INTS',
    'struct Item { 1: list<string> names = values.INTS, 2: list<values.B> modes = values.ENUMS }',
    'const list<values.B> FOREIGN = values.ENUMS',
    'const list<list<string>> NESTED = [values.INTS]',
    'const list<list<i32>> VALID = [values.INTS]',
    'const list<i8> NARROW = values.SMALL',
    'const list<string> INDIRECT = values.ALIAS',
    'const list<string> NO_ECHO = TEXT',
    'const map<string, list<values.B>> DEEP = {"key": values.ENUMS}',
  ].join('\r\n');
  const root = await fixture(t, { 'api.thrift': source, 'values.thrift': values });
  const uri = pathToFileURL(join(root, 'api.thrift')).href;
  const { connection, diagnostics, nextDiagnostics } = await startServer(t);
  await open(connection, uri, source);
  const document = TextDocument.create(uri, 'thrift', 1, source);
  const found = (await diagnostics((item) => item.uri === uri && item.version === 1)).diagnostics;
  assert.deepEqual(found.map(({ code, range }) => [code, document.getText(range)]), [
    ['value-type-mismatch', 'values.INTS'], ['value-type-mismatch', 'values.INTS'],
    ['value-type-mismatch', 'values.ENUMS'], ['value-type-mismatch', 'values.ENUMS'],
    ['value-type-mismatch', 'values.INTS'], ['value-type-mismatch', 'values.ALIAS'],
    ['value-type-mismatch', 'values.ENUMS'],
  ]);
  const refreshed = nextDiagnostics((item) => item.uri === uri && item.diagnostics.length === 4);
  await open(connection, pathToFileURL(join(root, 'values.thrift')).href, values.replace('const Modes ENUMS', 'const list<B> ENUMS'));
  assert.equal((await refreshed).diagnostics.length, 4);
});

test('LSP checks, completes, and navigates record keys without treating map keys as fields', { timeout: 15000 }, async (t) => {
  const types = [
    'include "scope.thrift"',
    'enum Mode { READY = 1 }',
    'struct Config {',
    '  // Retry count.',
    '  1: i32 retries;',
    '  @scope.Deprecated 2: Mode mode;',
    '  3: required string name',
    '}',
    'typedef Config Alias',
  ].join('\n');
  const lines = [
    'include "shared/types.thrift"',
    'const types.Alias INVALID = {"retreis": 3, "retries": "three", retries: 2}',
    'const list<types.Alias> NESTED = [{"retries": 1, "mode": READY}, {"retries": 2}]',
    'const map<string, i32> ORDINARY = {"retreis": 3, "retries": "three"}',
    'struct Job { 1: types.Alias defaults = {"retries": "bad default"} }',
    'const Unknown UNRESOLVED = {"typo": "unknown type"}',
    'const types.Alias EMPTY = {}',
    'const string MAP_KEY = "slug"',
    'const map<string, i32> MAP = {MAP_KEY: 1}',
  ];
  const text = lines.join('\n');
  const root = await fixture(t, {
    'api.thrift': text,
    'shared/types.thrift': types,
    'shared/scope.thrift': 'package "facebook.com/thrift/annotation"\nstruct Deprecated {}',
  });
  const uri = pathToFileURL(join(root, 'api.thrift')).href;
  const typesUri = pathToFileURL(join(root, 'shared/types.thrift')).href;
  const { connection, diagnostics } = await startServer(t);
  await open(connection, uri, text);
  const { diagnostics: found } = await diagnostics((entry) => entry.uri === uri && entry.version === 1);
  assert.deepEqual(found.map(({ code, range: { start, end } }) => [code, lines[start.line].slice(start.character, end.character)]), [
    ['unresolved-type', 'Unknown'],
    ['value-type-mismatch', '"three"'],
    ['unknown-record-field', '"retreis"'],
    ['duplicate-record-field', 'retries'],
    ['value-type-mismatch', '"three"'],
    ['value-type-mismatch', '"bad default"'],
  ]);
  assertTarget(await definition(connection, uri, text, 'READY'), typesUri, types, 'READY');
  const fieldLinks = await definition(connection, uri, text, '"retries": 1', 2);
  assertTarget(fieldLinks, typesUri, types, 'retries');
  const [target] = fieldLinks;
  const keyStart = position(text, 'retries": 1');
  const keyRange = { start: keyStart, end: { ...keyStart, character: keyStart.character + 'retries'.length } };
  assert.deepEqual(target.originSelectionRange, keyRange);
  const help = await hover(connection, uri, text, '"retries": 1', 2);
  assert.deepEqual(help.range, keyRange);
  assert.equal(help.contents.value, '```thrift\ni32 retries\n```\n\nRetry count.');
  assertTarget(await definition(connection, uri, text, 'retries: 2'), typesUri, types, 'retries');
  assert.deepEqual(await definition(connection, uri, text, '"retreis": 3', 2), []);
  const mapKey = 'ORDINARY = {"retreis": 3, "retries"';
  assert.deepEqual(await definition(connection, uri, text, mapKey, mapKey.lastIndexOf('retries')), []);
  assertTarget(await definition(connection, uri, text, '{MAP_KEY: 1}', 1), uri, text, 'MAP_KEY');
  const field = await completion(connection, uri, text, '"mode": READY', '"mo'.length);
  assert.deepEqual(field.map(({ label, kind, detail, tags, textEdit: { newText, range } }) => [label, kind, detail, tags, newText, lines[range.start.line].slice(range.start.character, range.end.character)]), [
    ['mode', 5, 'Mode', [1], 'mode', 'mode'],
  ]);
  const remaining = await completion(connection, uri, text, '"mode": READY', 1);
  assert.ok(remaining.some((item) => item.label === 'name'));
  assert.ok(!remaining.some((item) => item.label === 'retries'));
  const empty = await completion(connection, uri, text, 'EMPTY = {}', 'EMPTY = {'.length);
  assert.equal(empty.find((item) => item.label === 'retries').textEdit.newText, '"retries": ');
  const map = await completion(connection, uri, text, 'ORDINARY = {"retreis"', 'ORDINARY = {"ret'.length);
  assert.deepEqual(map, []);
});

test('LSP requires record-shaped values through aliases, containers, and constant references', { timeout: 15000 }, async (t) => {
  const types = [
    'struct Payload { 1: required i32 id }',
    'typedef Payload Alias',
    'exception Failure {}',
    'union Choice { 1: i32 id, 2: string label }',
    'const Alias ORIGINAL = {id: 1}',
    'typedef list<Alias> Sequence',
    'const Sequence ORIGINALS = [{id: 1}]',
    'const list<i32> EMPTY_LIST = []',
    'const list<list<i32>> LAYERS = [[8]]',
  ].join('\n');
  const lines = [
    'include "shared/types.thrift"',
    'const types.Alias FROM_CONST = types.EMPTY_LIST',
    'const list<types.Alias> FROM_CONTAINER = types.LAYERS',
    'const types.Alias WRONG = []',
    'const list<types.Alias> NESTED = [{"id": 1}, 3]',
    'struct Call { 1: types.Failure failure = "nope" }',
    'const types.Choice WRONG_CHOICE = 8',
    'const types.Alias NO_REPEAT = WRONG',
    'const types.Alias GOOD = {"id": 2}',
    'const types.Alias EMPTY = {}',
    'const types.Alias COPY = GOOD',
    'const Missing BROKEN = []',
    'const types.Alias BAD_KEYS = {/* 中文 😀 */ 1: 3, ["id"]: 3, true: 3, id: 3}',
    'const list<types.Alias> NESTED_KEYS = [{+2: 3}]',
    'const map<i32, i32> NUMERIC_MAP = {1: 3}',
    'struct Payload { 1: i32 id }',
    'typedef types.Alias Same',
    'const Same MATCH = types.ORIGINAL',
    'const Payload CLASH = types.ORIGINAL',
    'const list<Payload> NOMINAL = [MATCH]',
    'const list<Payload> WRONG_SEQUENCE = types.ORIGINALS',
    'const list<list<Payload>> WRONG_NESTED = [types.ORIGINALS]',
    'const list<list<Same>> SAME_NESTED = [types.ORIGINALS]',
    'typedef types.Choice ChoiceAlias',
    'const list<ChoiceAlias> CHOICES = [{id: 1, "label": "two", "id": 2, typo: 3}, {}, {label: "one"}]',
  ];
  const source = lines.join('\r\n');
  const root = await fixture(t, { 'api.thrift': source, 'shared/types.thrift': types });
  const uri = pathToFileURL(join(root, 'api.thrift')).href;
  const { connection, diagnostics } = await startServer(t, {
    capabilities: { textDocument: { publishDiagnostics: { relatedInformation: true } } },
  });
  await open(connection, uri, source);
  const { diagnostics: found } = await diagnostics((entry) => entry.uri === uri && entry.version === 1);
  assert.deepEqual(found.map(({ code, range: { start, end } }) => [code, lines[start.line].slice(start.character, end.character)]), [
    ['value-type-mismatch', 'types.EMPTY_LIST'],
    ['value-type-mismatch', 'types.LAYERS'],
    ['unresolved-type', 'Missing'],
    ['value-type-mismatch', 'types.ORIGINAL'],
    ['value-type-mismatch', 'MATCH'],
    ['value-type-mismatch', 'types.ORIGINALS'],
    ['value-type-mismatch', 'types.ORIGINALS'],
    ['value-type-mismatch', '[]'],
    ['value-type-mismatch', '3'],
    ['value-type-mismatch', '"nope"'],
    ['value-type-mismatch', '8'],
    ['invalid-record-key', '1'],
    ['invalid-record-key', '["id"]'],
    ['invalid-record-key', 'true'],
    ['invalid-record-key', '+2'],
    ['union-multiple-members', '"label"'],
    ['duplicate-record-field', '"id"'],
    ['unknown-record-field', 'typo'],
  ]);
  assert.match(found[0].message, /Expected a record literal for 'Payload'/);
  const clash = found.find((item) => item.message.includes("constant 'types.ORIGINAL'"));
  const typesUri = pathToFileURL(join(root, 'shared/types.thrift')).href;
  assert.deepEqual(clash.relatedInformation.map(({ location }) => location.uri), [uri, typesUri]);
  const multiple = found.find(({ code }) => code === 'union-multiple-members');
  assert.equal(multiple.severity, 2);
  const first = position(source, 'id: 1, "label"');
  assert.deepEqual(multiple.relatedInformation[0].location, {
    uri, range: { start: first, end: { ...first, character: first.character + 2 } },
  });
});

test('LSP resolves structured annotations and validates their known fields', { timeout: 15000 }, async (t) => {
  const meta = [
    'enum Mode { READY = 1 }',
    'struct Options { 1: i32 attempts }',
    'struct Config { 1: i32 retries; 2: Mode mode; 3: Options nested }',
    'typedef i32 Opaque',
  ].join('\n');
  const lines = [
    'include "shared/meta.thrift"',
    '@meta.Config{retreis = 3, retries = "three", retries = 2, mode = READY, nested = {attempts = "wrong"}}',
    'struct Feature {} (legacy.name = "untouched")',
    '@meta.Config{} struct Empty {}',
    '@vendor.External{unknown = "allowed", unknown = 42} struct Foreign {}',
    '@meta.Opaque{untyped = "allowed"} struct Untyped {}',
  ];
  const text = lines.join('\n');
  const root = await fixture(t, { 'api.thrift': text, 'shared/meta.thrift': meta });
  const uri = pathToFileURL(join(root, 'api.thrift')).href;
  const metaUri = pathToFileURL(join(root, 'shared/meta.thrift')).href;
  const { connection, diagnostics } = await startServer(t);
  await open(connection, uri, text);
  const { diagnostics: found } = await diagnostics((entry) => entry.uri === uri && entry.version === 1);
  assert.deepEqual(found.map(({ code, range: { start, end } }) => [code, lines[start.line].slice(start.character, end.character)]), [
    ['unresolved-annotation', 'vendor.External'],
    ['invalid-annotation-type', 'meta.Opaque'],
    ['value-type-mismatch', '"three"'],
    ['value-type-mismatch', '"wrong"'],
    ['unknown-record-field', 'retreis'],
    ['duplicate-record-field', 'retries'],
  ]);
  assertTarget(await definition(connection, uri, text, '@meta.Config', '@meta.'.length), metaUri, meta, 'Config');
  const [prefix] = await definition(connection, uri, text, '@meta.Config', 1);
  assert.equal(prefix.targetUri, metaUri);
  assert.deepEqual(prefix.targetSelectionRange.start, { line: 0, character: 0 });
  assertTarget(await definition(connection, uri, text, 'retries = "three"'), metaUri, meta, 'retries');
  assertTarget(await definition(connection, uri, text, 'READY'), metaUri, meta, 'READY');
  assert.deepEqual(await definition(connection, uri, text, '@vendor.External', '@vendor.'.length), []);

  const typed = await completion(connection, uri, text, 'mode = READY', 2);
  assert.deepEqual(typed.map(({ label, textEdit }) => [label, textEdit.newText]), [['mode', 'mode']]);
  const empty = await completion(connection, uri, text, '@meta.Config{}', '@meta.Config{'.length);
  assert.equal(empty.find((item) => item.label === 'retries').textEdit.newText, 'retries = ');
  assert.deepEqual(await completion(connection, uri, text, '@vendor.External{unknown', '@vendor.External{'.length), []);
});

test('LSP completes record keys without duplicating quotes or commented separators', { timeout: 15000 }, async (t) => {
  const source = [
    'struct Config { 1: string name, 2: string option }',
    'const Config CLOSED = {"na"}',
    'const Config ESCAPED = {"\\u006ea": "x"}',
    'const Config COMMENTED = {na /* keep */ : "x"}',
    '@Config{na /* keep */ = "x"} struct Annotated {}',
    '@Config{na = "x", option = "y"} struct WithOption {}',
    'const Config LATER = {"": "x", "option": "y"',
  ].join('\n');
  const uri = 'untitled:record-key-completion';
  const { connection } = await startServer(t);
  await open(connection, uri, source);
  const completeName = async (needle, shift) => (await completion(connection, uri, source, needle, shift)).find(({ label }) => label === 'name').textEdit;
  const apply = (edit) => TextDocument.applyEdits(TextDocument.create(uri, 'thrift', 1, source), [edit]);
  assert.match(apply(await completeName('"na"', 3)), /CLOSED = \{"name": \}/);
  const escaped = '"\\u006ea';
  const [escapedKey] = await completion(connection, uri, source, escaped, escaped.length);
  assert.equal(escapedKey.filterText, '\\u006eame');
  assert.ok(apply(escapedKey.textEdit).includes('ESCAPED = {"name": "x"}'));
  assert.match(apply(await completeName('na \/\* keep \*\/ :', 2)), /COMMENTED = \{"name" \/\* keep \*\/ : "x"\}/);
  assert.match(apply(await completeName('@Config{na', '@Config{na'.length)), /@Config\{name \/\* keep \*\/ = "x"\}/);
  assert.deepEqual((await completion(connection, uri, source, '@Config{na =', '@Config{'.length)).map(({ label }) => label), ['name']);
  assert.deepEqual((await completion(connection, uri, source, 'LATER = {""', 'LATER = {"'.length)).map(({ label }) => label), ['name']);
});

test('LSP completes include paths from local and configured directories without losing suffixes or quotes', { timeout: 15000 }, async (t) => {
  const escapedPath = 'id\\u002fpath.thrift';
  const continuedPath = 'idl/pa\\' + '\n' + 'th.thrift';
  const source = `include "id"\ninclude 'idl/paStale.thrift'\ninclude "idl/"\ninclude "id/path.thrift"\ninclude "${escapedPath}"\ninclude "${continuedPath}"\ninclude 'idl/pa`;
  const root = await fixture(t, {
    'client/api.thrift': source,
    'client/idl/path.thrift': '',
    'client/idl/UPPER.THRIFT': '',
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
  assert.deepEqual(all.map((item) => item.label).sort(), ['idl/other.thrift', "idl/path'quoted.thrift", 'idl/path.thrift', 'idl/UPPER.THRIFT'].sort());
  const apply = (edit) => TextDocument.applyEdits(TextDocument.create(uri, 'thrift', 1, source), [edit]);
  for (const path of ['id/path.thrift', escapedPath]) {
    const [folder] = await completion(connection, uri, source, path, 'id'.length);
    assert.equal(apply(folder.textEdit), source.replace(`"${path}"`, '"idl/path.thrift"'));
  }
  assert.deepEqual(await completion(connection, uri, source, continuedPath, 'idl/pa'.length), []);
  const point = TextDocument.create(uri, 'thrift', 1, source).positionAt(source.length);
  const incomplete = await connection.sendRequest('textDocument/completion', { textDocument: { uri }, position: point });
  const file = incomplete.find(({ label }) => label === 'idl/path.thrift');
  assert.ok(apply(file.textEdit).endsWith("include 'idl/path.thrift'"));
});

test('LSP completes annotation names, namespaces, and C++ include paths', { timeout: 15000 }, async (t) => {
  const source = [
    'include "meta.thrift"',
    '@meta.Con struct Applied {}',
    'namespace ja example.api',
    'cpp_include "native/header.h"',
  ].join('\n');
  const auto = '@Conf struct AutoAnnotated {}';
  const root = await fixture(t, {
    'api.thrift': source,
    'auto.thrift': auto,
    'meta.thrift': 'struct Config { 1: string name }\nenum Choice { A }',
    'native/header.h': '',
    'native/helpers.hpp': '',
  });
  const uri = pathToFileURL(join(root, 'api.thrift')).href;
  const autoUri = pathToFileURL(join(root, 'auto.thrift')).href;
  const { connection } = await startServer(t, { rootUri: pathToFileURL(root).href });
  await open(connection, uri, source);
  const annotation = await completion(connection, uri, source, '@meta.Con', '@meta.Con'.length);
  assert.deepEqual(annotation.map(({ label }) => label), ['meta.Config']);
  const namespace = await completion(connection, uri, source, 'namespace ja', 'namespace ja'.length);
  assert.ok(namespace.some(({ label }) => label === 'java'));
  const headers = await completion(connection, uri, source, 'native/header.h', 'native/he'.length);
  assert.deepEqual(headers.map(({ label }) => label).sort(), ['native/header.h', 'native/helpers.hpp']);
  const [header] = await definition(connection, uri, source, 'native/header.h');
  assert.equal(header.targetUri, pathToFileURL(join(root, 'native/header.h')).href);
  assert.deepEqual(header.targetSelectionRange.start, { line: 0, character: 0 });

  await open(connection, autoUri, auto);
  const imported = (await completion(connection, autoUri, auto, '@Conf', '@Conf'.length)).filter(({ additionalTextEdits }) => additionalTextEdits);
  assert.deepEqual(imported.map(({ label, detail }) => [label, detail]), [['meta.Config', 'Add include "meta.thrift"']]);
});

test('LSP validates and completes legacy slist and senum values', { timeout: 15000 }, async (t) => {
  const source = [
    'senum Flavor { "vanilla", "chocolate", "cafe\'s" }',
    'enum Numeric { READY = 1 }',
    'const Flavor GOOD = "vanilla"',
    'const Flavor BAD = 1',
    'const Flavor NEXT = ',
    'const slist NAMES = ["ok", 1]',
    'const Flavor WRONG_FLAVOR = Numeric.READY',
    'const slist WRONG_NAMES = Numeric.READY',
    'const list<i32> NUMBERS = NAMES',
    'const list<Flavor> ITEMS = ["ch"]',
    "const Flavor SINGLE = 'caf'",
  ].join('\n');
  const uri = 'untitled:legacy-values';
  const { connection, diagnostics } = await startServer(t);
  await open(connection, uri, source);
  const document = TextDocument.create(uri, 'thrift', 1, source);
  const found = (await diagnostics((item) => item.uri === uri)).diagnostics;
  assert.deepEqual(found.filter(({ code }) => code === 'value-type-mismatch').map(({ range }) => document.getText(range)).sort(),
    ['1', '1', 'NAMES', 'Numeric.READY', 'Numeric.READY']);
  const values = await completion(connection, uri, source, 'const Flavor NEXT = ', 'const Flavor NEXT = '.length);
  assert.deepEqual(values.map(({ label }) => label).filter((label) => label.startsWith('"')), ['"vanilla"', '"chocolate"', '"cafe\'s"']);
  for (const [prefix, text, result] of [
    ['"ch"', 'chocolate', 'ITEMS = ["chocolate"]'],
    ["'caf'", "cafe\\'s", "SINGLE = 'cafe\\'s'"],
  ]) {
    const [match, ...rest] = await completion(connection, uri, source, prefix, prefix.length - 1);
    assert.deepEqual(rest, []);
    assert.equal(match.textEdit.newText, text);
    assert.ok(TextDocument.applyEdits(document, [match.textEdit]).includes(result));
  }
});

test('LSP offers conservative typo fixes for symbols and record fields', { timeout: 15000 }, async (t) => {
  const source = [
    'include "meta.thrift"',
    'include "meta.Region.thrift"',
    'struct Config { 1: string retryCount, 2: string namespace }',
    'const i32 LIMIT = 1',
    'struct Use { 1: Confg local; 2: meta.Confg imported }',
    'const i32 CURRENT = LIMTI',
    'const i32 ENUM = meta.State /* keep qualifier */ .REAY',
    'const list<meta.State> STATES = [RAEDY]',
    'const i32 SHADOWED = meta.Regio.ACTVE',
    'const Config BAD = {"retrCount": "x", namespce: "name"}',
    'const Config OCCUPIED = {"retryCount": "x", "retryCont": "y"}',
    'union Choice { 1: i32 count, 2: string name }',
    'const Choice CHOICE = {"count": 1, "nam": "x"}',
    'const Choice BAD_VALUE = {"cout": "text"}',
    'service Api { MissingSession, i32 start() }',
  ].join('\n');
  const root = await fixture(t, {
    'api.thrift': source, 'meta.thrift': 'struct Config {}\nenum State { READY }\nenum Region { ACTIVE }',
    'meta.Region.thrift': 'const i32 ACTIVE = 10',
  });
  const uri = pathToFileURL(join(root, 'api.thrift')).href;
  const { connection, diagnostics } = await startServer(t);
  await open(connection, uri, source);
  const document = TextDocument.create(uri, 'thrift', 1, source);
  const found = (await diagnostics((item) => item.uri === uri)).diagnostics;
  const actions = async (text, code) => {
    const diagnostic = found.find((item) => item.code === code && document.getText(item.range) === text);
    assert.ok(diagnostic, `Missing ${code} for ${text}`);
    return connection.sendRequest('textDocument/codeAction', {
      textDocument: { uri }, range: diagnostic.range, context: { diagnostics: [diagnostic], only: ['quickfix'] },
    });
  };
  assert.ok((await actions('Confg', 'unresolved-type')).some(({ title }) => title === "Change to 'Config'"));
  const imported = await actions('meta.Confg', 'unresolved-type');
  assert.equal(TextDocument.applyEdits(document, imported.find(({ title }) => title === "Change to 'Config'").edit.changes[uri]),
    source.replace('meta.Confg', 'meta.Config'));
  assert.ok((await actions('LIMTI', 'unresolved-value')).some(({ title }) => title === "Change to 'LIMIT'"));
  const [bareEnum] = await actions('RAEDY', 'unresolved-value');
  assert.equal(bareEnum.isPreferred, true);
  assert.equal(TextDocument.applyEdits(document, bareEnum.edit.changes[uri]), source.replace('[RAEDY]', '[READY]'));
  const [enumFix] = await actions('meta.State /* keep qualifier */ .REAY', 'unresolved-value');
  assert.equal(TextDocument.applyEdits(document, enumFix.edit.changes[uri]), source.replace('.REAY', '.READY'));
  assert.deepEqual(await actions('meta.Regio.ACTVE', 'unresolved-value'), []);
  const [field] = await actions('"retrCount"', 'unknown-record-field');
  assert.equal(field.title, "Change to 'retryCount'");
  assert.equal(TextDocument.applyEdits(document, field.edit.changes[uri]), source.replace('retrCount', 'retryCount'));
  const [keyword] = await actions('namespce', 'unknown-record-field');
  assert.equal(TextDocument.applyEdits(document, keyword.edit.changes[uri]), source.replace('namespce', '"namespace"'));
  assert.deepEqual(await actions('"retryCont"', 'unknown-record-field'), []);
  assert.deepEqual(await actions('"nam"', 'unknown-record-field'), []);
  assert.deepEqual(await actions('"cout"', 'unknown-record-field'), []);
  assert.deepEqual((await actions('MissingSession', 'unresolved-type')).map(({ title }) => title),
    ["Create interaction 'MissingSession'"]);
});

test('LSP resolves uppercase Thrift extensions without changing the include prefix', { timeout: 15000 }, async (t) => {
  const source = 'include "MODEL.THRIFT"\nstruct Request { 1: MODEL.User user }';
  const model = 'struct User {}';
  const root = await fixture(t, { 'api.thrift': source, 'MODEL.THRIFT': model });
  const uri = pathToFileURL(join(root, 'api.thrift')).href;
  const modelUri = pathToFileURL(join(root, 'MODEL.THRIFT')).href;
  const { connection, diagnostics } = await startServer(t);
  await open(connection, uri, source);
  assert.deepEqual((await diagnostics((item) => item.uri === uri)).diagnostics, []);
  assertTarget(await definition(connection, uri, source, 'MODEL.User', 'MODEL.'.length), modelUri, model, 'User');
});

test('LSP completes unimported types and parent services with include edits', { timeout: 15000 }, async (t) => {
  const existing = 'package "example.dev/api"\ninclude "existing.thrift" /* Used by generators.\n * Keep this note with the include.\n */\n';
  const text = existing + 'struct Api { 1: GetUserRequest request }\nservice Derived extends BaseApi {}';
  const root = await fixture(t, {
    'api.thrift': text, 'existing.thrift': 'struct Existing {}',
    'models/user.thrift': 'struct GetUserRequest {}', 'other/user.thrift': 'struct GetUserRequest {}',
    'services/base.thrift': 'service BaseApi {} struct BaseApiOptions {}',
  });
  const uri = pathToFileURL(join(root, 'api.thrift')).href;
  const { connection, diagnostics } = await startServer(t, { rootUri: pathToFileURL(root).href });
  await open(connection, uri, text);
  const imports = (await completion(connection, uri, text, 'GetUserRequest', 'GetUser'.length)).filter((item) => item.additionalTextEdits);
  assert.deepEqual(imports.map(({ label, detail }) => [label, detail]), [
    ['user.GetUserRequest', 'Add include "models/user.thrift"'], ['user.GetUserRequest', 'Add include "other/user.thrift"'],
  ]);
  const service = (await completion(connection, uri, text, 'BaseApi', 'Base'.length)).filter((item) => item.additionalTextEdits);
  assert.deepEqual(service.map((item) => item.label), ['base.BaseApi']);
  const document = TextDocument.create(uri, 'thrift', 1, text);
  const updated = TextDocument.applyEdits(document, [...imports[0].additionalTextEdits, imports[0].textEdit]);
  assert.equal(updated, existing + 'include "models/user.thrift"\nstruct Api { 1: user.GetUserRequest request }\nservice Derived extends BaseApi {}');
  const initial = await diagnostics((item) => item.uri === uri && item.version === 1);
  const unresolved = initial.diagnostics.find(({ range }) => document.getText(range) === 'GetUserRequest');
  const actions = await connection.sendRequest('textDocument/codeAction', {
    textDocument: { uri }, range: unresolved.range, context: { diagnostics: [unresolved] },
  });
  assert.equal(TextDocument.applyEdits(document, actions.find(({ title }) => title === "Add include 'models/user.thrift'").edit.changes[uri]), updated);
  await connection.sendNotification('textDocument/didChange', { textDocument: { uri, version: 2 }, contentChanges: [{ text: updated }] });
  assert.deepEqual((await diagnostics((item) => item.uri === uri && item.version === 2)).diagnostics.map((item) => item.code), ['unresolved-service', 'unused-include']);

  const headerUri = pathToFileURL(join(root, 'header.thrift')).href;
  const header = '\uFEFF/* Copyright Example */\r\n// SPDX-License-Identifier: MIT\r\n\r\n';
  const docs = '/** Request documentation. */\r\n';
  const headerSource = header + docs + 'struct Api { 1: GetUserRequest request }';
  await open(connection, headerUri, headerSource);
  const headerItems = await completion(connection, headerUri, headerSource, 'GetUserRequest', 'GetUser'.length);
  const candidate = headerItems.find(({ detail }) => detail === 'Add include "models/user.thrift"');
  const headerDoc = TextDocument.create(headerUri, 'thrift', 1, headerSource);
  assert.equal(TextDocument.applyEdits(headerDoc, [...candidate.additionalTextEdits, candidate.textEdit]),
    header + 'include "models/user.thrift"\r\n\r\n' + docs + 'struct Api { 1: user.GetUserRequest request }');
  const { diagnostics: [missing] } = await diagnostics((item) => item.uri === headerUri && item.version === 1);
  const fixes = await connection.sendRequest('textDocument/codeAction', {
    textDocument: { uri: headerUri }, range: missing.range, context: { diagnostics: [missing] },
  });
  assert.deepEqual(fixes.find(({ title }) => title === "Add include 'models/user.thrift'").edit.changes[headerUri][0], candidate.additionalTextEdits[0]);

  const packageLine = 'package "example.dev/api"\r\n';
  const packageSource = header + packageLine + docs + 'struct Api { 1: GetUserRequest request }';
  await connection.sendNotification('textDocument/didChange', { textDocument: { uri: headerUri, version: 2 }, contentChanges: [{ text: packageSource }] });
  const packageItems = await completion(connection, headerUri, packageSource, 'GetUserRequest', 'GetUser'.length);
  const packageCandidate = packageItems.find(({ detail }) => detail === 'Add include "models/user.thrift"');
  assert.equal(TextDocument.applyEdits(TextDocument.create(headerUri, 'thrift', 2, packageSource),
    [...packageCandidate.additionalTextEdits, packageCandidate.textEdit]),
    header + packageLine + 'include "models/user.thrift"\r\n' + docs + 'struct Api { 1: user.GetUserRequest request }');

  await writeFile(join(root, 'USER.thrift'), 'struct GetUserRequest {}');
  const reused = await completion(connection, uri, updated, 'user.GetUserRequest', 'user.Get'.length);
  assert.deepEqual(reused.map(({ label, additionalTextEdits }) => [label, additionalTextEdits]), [['user.GetUserRequest', undefined]]);
  const qualified = updated.replace('user.GetUserRequest', 'USER /* keep */.GetUserRequest');
  await connection.sendNotification('textDocument/didChange', { textDocument: { uri, version: 3 }, contentChanges: [{ text: qualified }] });
  const unknown = await completion(connection, uri, qualified, 'GetUserRequest', 'Get'.length);
  assert.deepEqual(unknown.filter((item) => item.additionalTextEdits).map(({ label, textEdit }) => [label, textEdit.newText]), [['USER.GetUserRequest', 'GetUserRequest']]);
});

test('LSP imports constants and fixes exact qualified value references', { timeout: 15000 }, async (t) => {
  const source = [
    'include "common.thrift"',
    'enum Shadow { DEFAULT_LIMIT }',
    'enum common { SHADOWED_LIMIT }',
    'const i32 BARE = DEFAULT_LIMIT',
    'const i32 QUALIFIED = values.DEFAULT_LIMIT',
    'const i32 INCLUDED = CURRENT_LIMIT',
    'const i32 MEMBER = states.State.READY',
    'const i32 UNKNOWN = NO_SUCH_VALUE',
    'const i32 BARE_MEMBER = READY',
    'const string SHADOWED = common.SHADOWED_LIMI',
    'const string BARE_SHADOWED = SHADOWED_LIMI',
    'const map<i32, i32> BY_LIMIT = {DEFAULT_LIMIT: 1}',
    'const common.Record RECORD = {DEFAULT_LIMIT: 1}',
  ].join('\r\n');
  const root = await fixture(t, {
    'api.thrift': source,
    'common.thrift': 'const i32 CURRENT_LIMIT = 3\nconst string SHADOWED_LIMIT = "external"\nstruct Record { 1: i32 field }',
    'Shadow.thrift': 'const i32 DEFAULT_LIMIT = 5',
    'one/values.thrift': 'const i32 DEFAULT_LIMIT = 10\nstruct DEFAULT_TYPE {}',
    'two/values.thrift': 'const i32 DEFAULT_LIMIT = 20',
    'incompatible.thrift': 'const string DEFAULT_LIMIT = "slow"\nconst string CURRENT_LIMIT = "slow"',
    'states.thrift': 'enum State { READY }',
  });
  const uri = pathToFileURL(join(root, 'api.thrift')).href;
  const { connection, diagnostics } = await startServer(t, { rootUri: pathToFileURL(root).href });
  await open(connection, uri, source);
  const imports = async (needle, shift) => (await completion(connection, uri, source, needle, shift)).filter(({ additionalTextEdits }) => additionalTextEdits);
  const bare = await imports('BARE = DEFAULT_LIMIT', 'BARE = DEFAULT'.length);
  assert.deepEqual(bare.map(({ label, kind, detail }) => [label, kind, detail]), [
    ['values.DEFAULT_LIMIT', 21, 'Add include "one/values.thrift"'],
    ['values.DEFAULT_LIMIT', 21, 'Add include "two/values.thrift"'],
  ]);
  const qualified = await imports('values.DEFAULT_LIMIT', 'values.DEFAULT'.length);
  assert.deepEqual(qualified.map(({ label }) => label), ['values.DEFAULT_LIMIT', 'values.DEFAULT_LIMIT']);
  assert.equal((await imports('BY_LIMIT = {DEFAULT_LIMIT', 'BY_LIMIT = {DEFAULT'.length)).length, 2);
  assert.deepEqual(await imports('RECORD = {DEFAULT_LIMIT', 'RECORD = {DEFAULT'.length), []);
  assert.deepEqual(await imports('BARE_MEMBER = READY', 'BARE_MEMBER = RE'.length), []);
  const shadowed = 'SHADOWED = common.SHADOWED_LIMI';
  assert.deepEqual(await completion(connection, uri, source, shadowed, shadowed.length), []);

  const found = (await diagnostics((item) => item.uri === uri && item.version === 1)).diagnostics;
  const document = TextDocument.create(uri, 'thrift', 1, source);
  const fixes = async (text) => {
    const diagnostic = found.find(({ code, range }) => code === 'unresolved-value' && document.getText(range) === text);
    assert.ok(diagnostic, 'Missing unresolved value diagnostic for ' + text);
    return connection.sendRequest('textDocument/codeAction', { textDocument: { uri }, range: diagnostic.range, context: { diagnostics: [diagnostic] } });
  };
  const bareFixes = await fixes('DEFAULT_LIMIT');
  assert.deepEqual(bareFixes.map(({ title }) => title).sort(), ["Add include 'one/values.thrift'", "Add include 'two/values.thrift'"]);
  assert.equal(TextDocument.applyEdits(document, bareFixes.find(({ title }) => title === "Add include 'one/values.thrift'").edit.changes[uri]),
    TextDocument.applyEdits(document, [...bare[0].additionalTextEdits, bare[0].textEdit]));
  const qualifiedFixes = await fixes('values.DEFAULT_LIMIT');
  assert.ok(qualifiedFixes.every(({ edit }) => edit.changes[uri].length === 1));
  const [included] = await fixes('CURRENT_LIMIT');
  assert.equal(included.title, "Use 'common.CURRENT_LIMIT'");
  const [member] = await fixes('states.State.READY');
  assert.equal(member.title, "Add include 'states.thrift'");
  assert.deepEqual(await fixes('NO_SUCH_VALUE'), []);
  assert.deepEqual(await fixes('common.SHADOWED_LIMI'), []);
  assert.deepEqual(await fixes('SHADOWED_LIMI'), []);

  const imported = source.replace('include "common.thrift"', 'include "common.thrift"\r\ninclude "one/values.thrift"');
  await connection.sendNotification('textDocument/didChange', { textDocument: { uri, version: 2 }, contentChanges: [{ text: imported }] });
  const reused = await completion(connection, uri, imported, 'values.DEFAULT_LIMIT', 'values.DEFAULT'.length);
  assert.deepEqual(reused.map(({ label, additionalTextEdits }) => [label, additionalTextEdits]), [['values.DEFAULT_LIMIT', undefined]]);
});

test('LSP filters value completions and imports explicitly qualified enum members', { timeout: 15000 }, async (t) => {
  const source = [
    'include "known.thrift"', 'include "known.State.thrift"', 'enum Local { READY }',
    'const i32 NUMBER = 1', 'const string TEXT = "hello"', 'const bool FLAG = true',
    'const i32 SELF = SE', 'const string NEW_TEXT = ',
    'const list<i32> NUMS = []', 'const list<string> TEXTS = []',
    'const list<string> OUTPUT = TE',
    'const i32 EXTERNAL = states /* keep */ . State /* member */ . RE',
    'const Local WRONG_ENUM = states.State.RE', 'const i32 BARE = RE',
    'const i64 LIMIT_GOOD = 100', 'const i64 LIMIT_LARGE = 300', 'const byte LIMIT = LIM',
    'const byte REMOTE_LIMIT = NU',
    'const i32 SHADOWED = known.State.RE',
  ].join('\r\n');
  const root = await fixture(t, {
    'api.thrift': source,
    'known.thrift': 'const i32 INCLUDED_NUMBER = 1\nconst string INCLUDED_TEXT = "text"\nconst list<i32> INCLUDED_NUMBERS = []\nenum State { READY }',
    'known.State.thrift': '// Longer prefix.\nconst i32 READY = 10',
    'one/states.thrift': 'enum State { READY }', 'two/states.thrift': 'enum State { READY }',
    'limits.thrift': 'const i64 NUMBER_GOOD = 1\nconst i64 NUMBER_TOO_BIG = 512',
  });
  const uri = pathToFileURL(join(root, 'api.thrift')).href;
  const { connection } = await startServer(t, { rootUri: pathToFileURL(root).href });
  await open(connection, uri, source);
  const items = (needle, shift = needle.length) => completion(connection, uri, source, needle, shift);
  assert.ok(!(await items('SELF = SE')).some(({ label }) => label === 'SELF'));
  assert.deepEqual((await items('NEW_TEXT = ')).map(({ label }) => label).sort(), ['TEXT', 'known.INCLUDED_TEXT']);
  assert.deepEqual((await items('OUTPUT = TE')).map(({ label }) => label), ['TEXTS']);
  const candidates = (await items('EXTERNAL = states /* keep */ . State /* member */ . RE')).filter(({ additionalTextEdits }) => additionalTextEdits);
  assert.deepEqual(candidates.map(({ label, kind, detail }) => [label, kind, detail]), [
    ['states.State.READY', 20, 'Add include "one/states.thrift"'],
    ['states.State.READY', 20, 'Add include "two/states.thrift"'],
  ]);
  const document = TextDocument.create(uri, 'thrift', 1, source);
  const updated = TextDocument.applyEdits(document, [...candidates[0].additionalTextEdits, candidates[0].textEdit]);
  assert.ok(updated.includes('State /* member */ . READY'));
  assert.ok(updated.includes('include "one/states.thrift"'));
  assert.deepEqual((await items('WRONG_ENUM = states.State.RE')).filter(({ additionalTextEdits }) => additionalTextEdits), []);
  assert.deepEqual((await items('BARE = RE')).filter(({ additionalTextEdits }) => additionalTextEdits), []);
  assert.deepEqual((await items('LIMIT = LIM')).map(({ label }) => label), ['LIMIT_GOOD']);
  assert.deepEqual((await items('REMOTE_LIMIT = NU')).map(({ label }) => label).sort(), ['NUMBER', 'limits.NUMBER_GOOD']);
  assert.deepEqual((await items('SHADOWED = known.State.RE')).map(({ label, kind, documentation }) => [label, kind, documentation]),
    [['known.State.READY', 21, 'Longer prefix.']]);
});

test('LSP workspace symbols search unopened files and refresh disk and editor changes', { timeout: 15000 }, async (t) => {
  const root = await fixture(t, {
    'one/first.thrift': 'namespace go example\nstruct CustomerProfile {}',
    'two/second.thrift': 'service CustomerService { void hiddenMethod(1: i32 input) }',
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
  const [method] = await search('hiddenMethod');
  assert.deepEqual([method.name, method.kind, method.containerName], ['hiddenMethod', 6, 'CustomerService']);
  assert.deepEqual((await search('CustomerService.hiddenMethod')).map(({ name }) => name), ['hiddenMethod']);
  assert.deepEqual((await search('CustomerService.hiddenMethod.input')).map(({ name }) => name), ['input']);
  const [parameter] = await search('input');
  assert.deepEqual([parameter.name, parameter.kind, parameter.containerName], ['input', 13, 'CustomerService.hiddenMethod']);
  await writeFile(first, 'struct CustomerDisk {}');
  assert.deepEqual((await search('customer')).map(({ name }) => name), ['CustomerDisk', 'CustomerService']);
  await open(connection, firstUri, 'struct CustomerUnsaved {}');
  assert.deepEqual((await search('customer')).map(({ name }) => name), ['CustomerService', 'CustomerUnsaved']);
  await connection.sendNotification('textDocument/didClose', { textDocument: { uri: firstUri } });
  await unlink(first);
  await writeFile(join(root, 'one', 'new.thrift'), 'enum CustomerStatus { ACTIVE }');
  assert.deepEqual((await search('customer')).map(({ name }) => name), ['CustomerService', 'CustomerStatus']);
  assert.deepEqual((await search('ACTIVE')).map(({ name, containerName }) => [name, containerName]), [['ACTIVE', 'CustomerStatus']]);
  assert.deepEqual((await search('CustomerStatus.ACTIVE')).map(({ name }) => name), ['ACTIVE']);
});

test('LSP discovers Thrift files through symlinked directories without following cycles', { timeout: 15000 }, async (t) => {
  const source = 'struct Use { 1: Linked value }';
  const root = await fixture(t, { 'api.thrift': source });
  const external = await mkdtemp(join(tmpdir(), 'mbt-linked-'));
  t.after(() => rm(external, { recursive: true, force: true }));
  await writeFile(join(external, 'types.thrift'), 'struct Linked {}');
  await symlink(external, join(root, 'vendor'), 'dir');
  await symlink(root, join(root, 'cycle'), 'dir');
  const uri = pathToFileURL(join(root, 'api.thrift')).href;
  const linked = pathToFileURL(join(root, 'vendor/types.thrift')).href;
  const { connection } = await startServer(t, { rootUri: pathToFileURL(root).href });
  await open(connection, uri, source);
  const symbols = await connection.sendRequest('workspace/symbol', { query: 'Linked' });
  assert.deepEqual(symbols.map(({ name, location }) => [name, location.uri]), [['Linked', linked]]);
  const imports = (await completion(connection, uri, source, 'Linked value', 'Linked'.length)).filter(({ additionalTextEdits }) => additionalTextEdits);
  assert.deepEqual(imports.map(({ label, detail }) => [label, detail]), [['types.Linked', 'Add include "vendor/types.thrift"']]);
});

test('LSP keeps directory aliases with different include bindings and rejects shared edits', { timeout: 15000 }, async (t) => {
  const declaration = 'struct Payload {}';
  const root = await fixture(t, {
    'a/model/api.thrift': 'include "../types.thrift"\nstruct Api { 1: types.Payload item }',
    'a/types.thrift': declaration, 'z/types.thrift': declaration,
  });
  await symlink('../a/model', join(root, 'z/link'));
  const uri = (file) => pathToFileURL(join(root, file)).href;
  const { connection } = await startServer(t, { rootUri: uri('.'), initializationOptions: { workspaceFileEvents: true } });
  for (const directory of ['a', 'z']) {
    const resource = uri(directory + '/types.thrift');
    await open(connection, resource, declaration);
    const point = { textDocument: { uri: resource }, position: position(declaration, 'Payload') };
    const found = await connection.sendRequest('textDocument/references', { ...point, context: { includeDeclaration: false } });
    assert.deepEqual(found.map(({ uri }) => uri), [uri(directory === 'a' ? 'a/model/api.thrift' : 'z/link/api.thrift')]);
    await assert.rejects(connection.sendRequest('textDocument/rename', { ...point, newName: 'Request' }), /different contents or include resolution/);
  }
});

test('LSP reuses the workspace index and refreshes watched files and moved directories', { timeout: 15000 }, async (t) => {
  const source = 'struct Api { 1: Indexed request }';
  const root = await fixture(t, {
    'ws/api.thrift': source,
    'ws/idl/model.thrift': 'struct IndexedInitial {}',
    'extra/model.thrift': 'struct IndexedOutside {}',
  });
  const uri = (path) => pathToFileURL(join(root, path)).href;
  const workspace = { name: 'ws', uri: uri('ws') };
  const extra = { name: 'extra', uri: uri('extra') };
  const api = uri('ws/api.thrift');
  const model = uri('ws/idl/model.thrift');
  const { connection } = await startServer(t, {
    workspaceFolders: [workspace], initializationOptions: { workspaceFileEvents: true },
    capabilities: { workspace: { workspaceFolders: true } },
  });
  await open(connection, api, source);
  const search = async () => (await connection.sendRequest('workspace/symbol', { query: 'Indexed' })).map(({ name, location }) => [name, location.uri]);
  const imports = async () => (await completion(connection, api, source, 'Indexed', 'Indexed'.length))
    .filter((item) => item.additionalTextEdits).map(({ label, detail }) => [label, detail]);
  const changes = (...files) => connection.sendNotification('workspace/didChangeWatchedFiles', {
    changes: files.map(([path, type]) => ({ uri: uri(path), type })),
  });
  assert.deepEqual(await search(), [['IndexedInitial', model]]);
  await writeFile(join(root, 'ws/idl/model.thrift'), 'struct IndexedDisk {}');
  await changes(['ws/idl/model.thrift', 2]);
  assert.deepEqual(await imports(), [['model.IndexedDisk', 'Add include "idl/model.thrift"']]);
  await open(connection, model, 'struct IndexedUnsaved {}');
  assert.deepEqual(await imports(), [['model.IndexedUnsaved', 'Add include "idl/model.thrift"']]);
  await writeFile(join(root, 'ws/idl/model.thrift'), 'struct IndexedSaved {}');
  await connection.sendNotification('textDocument/didClose', { textDocument: { uri: model } });
  assert.deepEqual(await search(), [['IndexedSaved', model]]);

  await rename(join(root, 'ws/idl'), join(root, 'ws/moved'));
  await changes(['ws/idl', 3], ['ws/moved', 1]);
  assert.deepEqual(await search(), [['IndexedSaved', uri('ws/moved/model.thrift')]]);
  assert.deepEqual(await imports(), [['model.IndexedSaved', 'Add include "moved/model.thrift"']]);
  await unlink(join(root, 'ws/moved/model.thrift'));
  await writeFile(join(root, 'ws/moved/new.thrift'), 'struct IndexedNew {}');
  await changes(['ws/moved/model.thrift', 3], ['ws/moved/new.thrift', 1]);
  assert.deepEqual(await search(), [['IndexedNew', uri('ws/moved/new.thrift')]]);

  await connection.sendNotification('workspace/didChangeWorkspaceFolders', { event: { added: [extra], removed: [workspace] } });
  assert.deepEqual(await search(), [['IndexedOutside', uri('extra/model.thrift')]]);
});

test('LSP indexes type, service, value, field, and include reference candidates without trusting them for rename', { timeout: 15000 }, async (t) => {
  const shared = 'struct Payload { 1: i32 count }\nservice Base {}\nenum State { READY }\nconst i32 LIMIT = 1';
  const include = 'include "types/schema.thrift"\n';
  const api = `${include}struct Use { 1: schema /* gap */ . Payload body }\nservice Child extends schema.Base {}\nconst i32 LIMIT_USE = schema.LIMIT\nconst schema.Payload VALUE = {"count": 1}`;
  const alias = `${include}const i32 DEFAULT = schema.State.READY`;
  const buffer = `${include}@schema.Payload{} struct Buffer {}`;
  const candidate = `${include}struct New { 1: schema.Payload body }`;
  const root = await fixture(t, {
    'workspace/types/schema.thrift': shared, 'workspace/api.thrift': api, 'workspace/enums.thrift': alias, 'workspace/buffer.thrift': 'struct Buffer {}',
    'workspace/other/schema.thrift': shared,
    'workspace/other/api.thrift': 'include "schema.thrift"\nstruct Use { 1: schema.Payload body }\nservice Child extends schema.Base {}',
    'workspace/gateway.thrift': 'include "../outside/entry.thrift"',
    'outside/entry.thrift': 'include "worker.thrift"',
    'outside/worker.thrift': 'include "entry.thrift"\ninclude "../workspace/types/schema.thrift"\nstruct Worker { 1: schema.Payload body }',
  });
  const workspace = join(root, 'workspace');
  const uri = (path) => pathToFileURL(join(workspace, path)).href;
  const worker = uri('../outside/worker.thrift');
  const target = uri('types/schema.thrift');
  const { connection } = await startServer(t, { rootUri: pathToFileURL(workspace).href, initializationOptions: { workspaceFileEvents: true } });
  await open(connection, target, shared);
  const point = (name) => ({ textDocument: { uri: target }, position: position(shared, name) });
  const references = async (name) => (await connection.sendRequest('textDocument/references', {
    ...point(name), context: { includeDeclaration: false },
  })).map((item) => item.uri).sort();
  assert.deepEqual(await references('Payload'), [worker, uri('api.thrift'), uri('api.thrift')]);
  assert.deepEqual(await references('Base'), [uri('api.thrift')]);
  assert.deepEqual(await references('State'), [uri('enums.thrift')]);
  assert.deepEqual(await references('LIMIT'), [uri('api.thrift')]);
  assert.deepEqual(await references('count'), [uri('api.thrift')]);

  await open(connection, uri('buffer.thrift'), buffer);
  assert.deepEqual(await references('Payload'), [worker, uri('api.thrift'), uri('api.thrift'), uri('buffer.thrift')]);
  await writeFile(join(workspace, 'new.thrift'), candidate);
  const renamed = await connection.sendRequest('textDocument/rename', { ...point('Payload'), newName: 'Request' });
  assert.deepEqual(renamed.changes[uri('new.thrift')].map((edit) => edit.newText), ['Request']);
  assert.deepEqual(renamed.changes[worker].map((edit) => edit.newText), ['Request']);
  assert.deepEqual(await references('Payload'), [worker, uri('api.thrift'), uri('api.thrift'), uri('buffer.thrift')]);
  await connection.sendNotification('workspace/didChangeWatchedFiles', { changes: [{ uri: uri('new.thrift'), type: 1 }] });
  assert.deepEqual(await references('Payload'), [worker, uri('api.thrift'), uri('api.thrift'), uri('buffer.thrift'), uri('new.thrift')]);
  await writeFile(join(workspace, 'api.thrift'), api.replace('schema /* gap */ . Payload', 'i32'));
  await connection.sendNotification('workspace/didChangeWatchedFiles', { changes: [{ uri: uri('api.thrift'), type: 2 }] });
  assert.deepEqual(await references('Payload'), [worker, uri('api.thrift'), uri('buffer.thrift'), uri('new.thrift')]);
});

test('LSP finds and renames only references bound to the selected declaration', { timeout: 15000 }, async (t) => {
  const types = 'struct Entry {}\nstruct Taken {}\nstruct Holder { 1: Entry local }\nservice Base {}';
  const api = 'include "types.thrift"\nconst string TEXT = "types.Entry"\nservice Api extends types.Base { list<types.Entry> read() }';
  const other = 'struct Entry {} struct Other { 1: Entry unrelated }';
  const root = await fixture(t, { 'types.thrift': types, 'api.thrift': api, 'other.thrift': other, 'gate.thrift': 'include "types.thrift"' });
  const toUri = (file) => pathToFileURL(join(root, file)).href;
  const uri = toUri('api.thrift');
  let entered = Promise.withResolvers();
  let release = Promise.withResolvers();
  let pause = false;
  const { connection } = await startServer(t, {
    workspaceFolders: [{ uri: pathToFileURL(root).href, name: 'workspace' }],
    capabilities: { workspace: { configuration: true, workspaceEdit: { documentChanges: true } } },
  }, async ({ items }) => {
    if (pause && items.some(({ scopeUri }) => scopeUri === toUri('gate.thrift'))) {
      entered.resolve();
      await release.promise;
    }
    return items.map(() => ({}));
  });
  const edited = api + '\nstruct Extra { 1: types /* comment */ . Entry buffered }';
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
  const typesUri = toUri('types.thrift');
  await open(connection, typesUri, types);
  pause = true;
  const staleRename = connection.sendRequest('textDocument/rename', { ...point, newName: 'Record' });
  try {
    await entered.promise;
    await connection.sendNotification('textDocument/didClose', { textDocument: { uri: typesUri } });
    await open(connection, typesUri, '// Reopened\n' + types);
    await connection.sendRequest('textDocument/documentSymbol', { textDocument: { uri: typesUri } });
  } finally {
    release.resolve();
  }
  assert.equal(await staleRename, null);
  const gate = join(root, 'gate.thrift');
  const consumer = 'include "types.thrift"\nstruct Gate { 1: types.Entry value }';
  await writeFile(gate, consumer);
  entered = Promise.withResolvers();
  release = Promise.withResolvers();
  const staleDiskRename = connection.sendRequest('textDocument/rename', { ...point, newName: 'Record' });
  try {
    await entered.promise;
    await writeFile(gate, '// Changed on disk\n' + consumer);
  } finally {
    release.resolve();
  }
  assert.equal(await staleDiskRename, null);
});

test('LSP highlights only references to the selected symbol in the current document', { timeout: 15000 }, async (t) => {
  const lines = [
    'include "types.thrift"',
    'struct Payload { 1: i32 id }',
    'enum State { READY }',
    'struct Request {',
    '  1: Payload local,',
    '  /* 中文 😀 */ 2: list<types.Payload> remote,',
    '  3: types /* gap */ . Payload another,',
    '}',
    'const State LOCAL = State.READY',
    'const types.State REMOTE = types.State.READY',
    'const types.State BARE = READY',
    'const types.Payload FIRST = {"id": 1}',
    'const types.Payload SECOND = {"id": 2}',
    'const Payload THIRD = {"id": 3}',
    '// Payload State READY id',
  ];
  const source = lines.join('\r\n');
  const types = 'struct Payload { 1: i32 id }\nenum State { READY }\nconst State OWN = READY';
  const root = await fixture(t, { 'api.thrift': source, 'types.thrift': types });
  const uri = pathToFileURL(join(root, 'api.thrift')).href;
  const { connection, capabilities } = await startServer(t, { rootUri: pathToFileURL(root).href });
  assert.equal(capabilities.documentHighlightProvider, true);
  await open(connection, uri, source);
  const highlight = (line, needle) => {
    const character = lines[line].indexOf(needle);
    assert.notEqual(character, -1);
    return connection.sendRequest('textDocument/documentHighlight', { textDocument: { uri }, position: { line, character } });
  };
  const mark = (line, text, kind = 2, last = false) => {
    const character = last ? lines[line].lastIndexOf(text) : lines[line].indexOf(text);
    assert.notEqual(character, -1);
    return { kind, range: { start: { line, character }, end: { line, character: character + text.length } } };
  };
  assert.deepEqual(await highlight(1, 'Payload'), [mark(1, 'Payload', 3), mark(4, 'Payload'), mark(13, 'Payload')]);
  assert.deepEqual(await highlight(5, 'Payload'), [5, 6, 11, 12].map((line) => mark(line, 'Payload')));
  assert.deepEqual(await highlight(9, 'State.READY'), [mark(9, 'State'), mark(9, 'State', 2, true), mark(10, 'State')]);
  assert.deepEqual(await highlight(9, 'READY'), [mark(9, 'READY'), mark(10, 'READY')]);
  assert.deepEqual(await highlight(2, 'READY'), [mark(2, 'READY', 3), mark(8, 'READY')]);
  assert.deepEqual(await highlight(11, 'id"'), [mark(11, 'id'), mark(12, 'id')]);
  assert.deepEqual(await highlight(1, 'id'), [mark(1, 'id', 3), mark(13, 'id')]);
  assert.deepEqual(await highlight(6, 'types /* gap */'), [
    mark(0, 'types.thrift', 3), mark(5, 'types'), mark(6, 'types'), mark(9, 'types'), mark(9, 'types', 2, true),
    ...[10, 11, 12].map((line) => mark(line, 'types')),
  ]);
  assert.deepEqual(await highlight(6, 'gap'), []);
  assert.deepEqual(await highlight(14, 'Payload'), []);
});

test('LSP renames enum qualifiers without changing include prefixes, members, or other enums', { timeout: 15000 }, async (t) => {
  const types = [
    'include "Captured.thrift"',
    'include "RunState.thrift"',
    'enum State { READY = 1 }',
    'const State DEFAULT = State.READY',
    'const State BARE = READY',
    'const i32 EXTERNAL = Captured.READY',
    'const i32 UNRELATED = RunState.OTHER',
  ].join('\n');
  const api = [
    'include "types.thrift"',
    'include "types.Blocked.thrift"',
    'enum State { READY = 2 }',
    'const State LOCAL = State.READY',
    'const types.State REMOTE = types /* include */ . State /* enum */ . READY',
    'const i32 NUMERIC = types.State.READY',
    'const string TEXT = "types.State.READY"',
  ].join('\n');
  const root = await fixture(t, {
    'types.thrift': types, 'api.thrift': api, 'types.Blocked.thrift': 'const i32 READY = 3',
    'Captured.thrift': 'const i32 READY = 99', 'RunState.thrift': 'const i32 OTHER = 100',
  });
  const toUri = (file) => pathToFileURL(join(root, file)).href;
  const sources = new Map([[toUri('types.thrift'), types], [toUri('api.thrift'), api]]);
  const { connection, diagnostics } = await startServer(t, {
    workspaceFolders: [{ uri: pathToFileURL(root).href, name: 'workspace' }],
    capabilities: { workspace: { workspaceEdit: { documentChanges: true } } },
  });
  for (const [uri, text] of sources) await open(connection, uri, text);
  for (const uri of sources.keys()) {
    const codes = (await diagnostics((item) => item.uri === uri && item.version === 1)).diagnostics.map(({ code }) => code);
    assert.deepEqual(codes, uri.endsWith('/api.thrift') ? ['unused-include'] : []);
  }
  const uri = toUri('api.thrift');
  const start = position(api, 'State /* enum */');
  const point = { textDocument: { uri }, position: start };
  assert.deepEqual(await connection.sendRequest('textDocument/prepareRename', point), {
    placeholder: 'State', range: { start, end: { ...start, character: start.character + 'State'.length } },
  });
  assert.equal(await connection.sendRequest('textDocument/prepareRename', { ...point, position: position(api, 'types /* include */') }), null);
  const member = await connection.sendRequest('textDocument/prepareRename', { ...point, position: position(api, 'READY\nconst i32 NUMERIC') });
  assert.equal(member.placeholder, 'READY');
  const found = await connection.sendRequest('textDocument/references', { ...point, context: { includeDeclaration: false } });
  assert.deepEqual(found.map((item) => [item.uri, item.range.start.line]).sort(), [
    [uri, 4], [uri, 4], [uri, 5], [toUri('types.thrift'), 3], [toUri('types.thrift'), 3], [toUri('types.thrift'), 4],
  ].sort());
  await assert.rejects(connection.sendRequest('textDocument/rename', { ...point, newName: 'Blocked' }), /shadow a reference/);
  await assert.rejects(connection.sendRequest('textDocument/rename', { ...point, newName: 'Captured' }), /change 'Captured\.READY' from an imported value/);
  const { documentChanges } = await connection.sendRequest('textDocument/rename', { ...point, newName: 'RunState' });
  const expected = new Map([
    [toUri('types.thrift'), types.replaceAll(/\bState\b/g, 'RunState')],
    [uri, api.replace('const types.State REMOTE = types /* include */ . State', 'const types.RunState REMOTE = types /* include */ . RunState')
      .replace('NUMERIC = types.State.READY', 'NUMERIC = types.RunState.READY')],
  ]);
  assert.equal(documentChanges.length, expected.size);
  for (const { textDocument, edits } of documentChanges) {
    const lines = sources.get(textDocument.uri).split('\n');
    for (const { range: { start, end }, newText } of edits.toSorted((a, b) => b.range.start.line - a.range.start.line || b.range.start.character - a.range.start.character)) {
      assert.equal(start.line, end.line);
      const line = lines[start.line];
      assert.equal(line.slice(start.character, end.character), 'State');
      lines[start.line] = line.slice(0, start.character) + newText + line.slice(end.character);
    }
    const text = lines.join('\n');
    assert.equal(text, expected.get(textDocument.uri));
    await connection.sendNotification('textDocument/didChange', {
      textDocument: { uri: textDocument.uri, version: 2 }, contentChanges: [{ text }],
    });
  }
  for (const uri of expected.keys()) {
    const codes = (await diagnostics((item) => item.uri === uri && item.version === 2)).diagnostics.map(({ code }) => code);
    assert.deepEqual(codes, uri.endsWith('/api.thrift') ? ['unused-include'] : []);
  }
  const typesUri = toUri('types.thrift');
  const [unrelated] = await definition(connection, typesUri, expected.get(typesUri), 'RunState.OTHER', 'RunState.'.length);
  assert.equal(unrelated.uri, toUri('RunState.thrift'));
});

test('LSP finds and safely renames constants, enum members, and record fields', { timeout: 15000 }, async (t) => {
  const types = [
    'enum State { READY = 1, IDLE = 2 }',
    'const string TOKEN = "x"',
    'struct Config { 1: string name; 2: State mode; 3: string kept }',
    'struct Envelope { 1: Config nested }',
    'const State DEFAULT = State.READY',
  ].join('\n');
  const api = [
    'include "types.thrift"',
    'enum State { READY = 0 }',
    'struct Config { 1: string name }',
    'const State LOCAL = State.READY',
    'const types.State FULL = types.State /* keep */ . READY',
    'const types.State BARE = READY',
    'const string TEXT = types.TOKEN',
    'const types.Config OBJECT = {"name": types.TOKEN, "mode": READY}',
    'const types.Config BARE_KEY = {name: "bare"}',
    'const Config OTHER = {"name": "local"}',
    'const map<string, string> MAP = {"name": "ordinary"}',
    'const i32 CAPTURE = 3',
    'const types.State EXISTING = CAPTURE',
    '@types.Config{name = types.TOKEN} struct Marker {}',
    '@types.Envelope{nested = {name /* keep */ : "nested"}} struct Wrapper {}',
  ].join('\n');
  const root = await fixture(t, { 'api.thrift': api, 'types.thrift': types });
  const uri = pathToFileURL(join(root, 'api.thrift')).href;
  const typesUri = pathToFileURL(join(root, 'types.thrift')).href;
  const texts = new Map([[uri, api], [typesUri, types]]);
  const { connection, diagnostics } = await startServer(t, { rootUri: pathToFileURL(root).href });
  await open(connection, uri, api);
  function point(needle, shift = 0) {
    const start = position(api, needle);
    return { textDocument: { uri }, position: { ...start, character: start.character + shift } };
  }
  const member = point('READY\nconst types.State BARE');
  const field = point('"name": types.TOKEN', 2);
  const constant = point('types.TOKEN', 'types.'.length);
  const references = (point) => connection.sendRequest('textDocument/references', { ...point, context: { includeDeclaration: false } });
  const rename = (point, newName) => connection.sendRequest('textDocument/rename', { ...point, newName });
  assert.equal((await references(member)).length, 4);
  assert.equal((await references(field)).length, 4);
  assert.equal((await references(constant)).length, 3);
  await assert.rejects(rename(member, 'CAPTURE'), /shadow a reference/);
  await assert.rejects(rename(point('CAPTURE = 3'), 'READY'), /shadow a reference/);
  await assert.rejects(rename(field, 'kept'), /already exists/);
  await assert.rejects(rename(field, 'true'), /not a valid Thrift field name/);
  await assert.rejects(rename(constant, 'namespace'), /not a valid Thrift declaration name/);

  const apply = ({ changes }, uri) => TextDocument.applyEdits(TextDocument.create(uri, 'thrift', 1, texts.get(uri)), changes[uri]);
  const memberEdits = await rename(member, 'AVAILABLE');
  assert.equal(apply(memberEdits, typesUri), types.replaceAll('READY', 'AVAILABLE'));
  assert.equal(apply(memberEdits, uri), api.replace('/* keep */ . READY', '/* keep */ . AVAILABLE')
    .replace('BARE = READY', 'BARE = AVAILABLE').replace('"mode": READY', '"mode": AVAILABLE'));
  const fieldEdits = await rename(field, 'title');
  assert.equal(apply(fieldEdits, typesUri), types.replace('string name', 'string title'));
  assert.equal(apply(fieldEdits, uri), api.replace('"name": types.TOKEN', '"title": types.TOKEN').replace('{name = types.TOKEN}', '{title = types.TOKEN}')
    .replace('{name: "bare"}', '{title: "bare"}').replace('name /* keep */', 'title /* keep */'));
  const constantEdits = await rename(constant, 'KEY');
  assert.equal(apply(constantEdits, typesUri), types.replace('TOKEN', 'KEY'));
  assert.equal(apply(constantEdits, uri), api.replaceAll('types.TOKEN', 'types.KEY'));

  const keywordEdits = await rename(field, 'namespace');
  const renamedTypes = apply(keywordEdits, typesUri);
  const renamedApi = apply(keywordEdits, uri);
  assert.equal(renamedTypes, types.replace('string name', 'string namespace'));
  assert.equal(renamedApi, api.replace('"name": types.TOKEN', '"namespace": types.TOKEN').replace('{name = types.TOKEN}', '{namespace = types.TOKEN}')
    .replace('{name: "bare"}', '{"namespace": "bare"}').replace('name /* keep */', '"namespace" /* keep */'));
  await open(connection, typesUri, renamedTypes, 2);
  await connection.sendNotification('textDocument/didChange', {
    textDocument: { uri, version: 2 }, contentChanges: [{ text: renamedApi }],
  });
  assert.deepEqual((await diagnostics((entry) => entry.uri === uri && entry.version === 2)).diagnostics, []);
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
    'typedef map<', '  string,', '  list<', '    i32', '  >', '> Index',
    'struct Editing {', '  1: string> strayCloser', '  2: list<', '    i32', '  > items', '}',
    'struct Comments {', '  1: i32 old // trailing', '  /// First', '  # Second', '',
    '  // Third', '  // Fourth', '  2: i32 next', '  # Standalone', '}',
  ].join('\r\n');
  const uri = 'untitled:folding';
  const { connection } = await startServer(t);
  await open(connection, uri, source);
  const folds = await connection.sendRequest('textDocument/foldingRange', { textDocument: { uri } });
  assert.deepEqual(folds.map(({ startLine, endLine, kind }) => [startLine, endLine, kind]), [
    [0, 2, 'comment'], [3, 5, undefined], [7, 17, undefined], [8, 10, undefined], [11, 13, undefined], [14, 16, undefined],
    [18, 23, undefined], [20, 22, undefined],
    [24, 29, undefined], [26, 28, undefined], [30, 39, undefined], [32, 33, 'comment'], [35, 36, 'comment'],
  ]);
  assert.equal(folds[3].startCharacter, '  void read'.length);
  assert.equal(folds[3].endCharacter, '  )'.length);
  assert.equal(folds[6].startCharacter, 'typedef map'.length);
  const group = folds.find(({ startLine }) => startLine === 32);
  assert.equal(group.startCharacter, 2);
  assert.equal(group.endCharacter, '  # Second'.length);
});

test('LSP line-only folds leave following code and enclosing delimiters visible on a shared line', { timeout: 15000 }, async (t) => {
  const uri = 'untitled:line-folding';
  const source = [
    'struct First {', '  1: i32 first', '} /* separator */ struct Second {',
    '  1: i32 second', '} // trailing comment',
    '/* Multiline', ' */ struct Third {', '  1: i32 third', '};',
    'service End {', '  void next(', '    1: i32 arg', '  ) }',
  ].join('\r\n');
  const { connection } = await startServer(t, {
    capabilities: { textDocument: { foldingRange: { lineFoldingOnly: true } } },
  });
  await open(connection, uri, source);
  assert.deepEqual(await connection.sendRequest('textDocument/foldingRange', { textDocument: { uri } }), [
    { startLine: 0, endLine: 1 }, { startLine: 2, endLine: 4 }, { startLine: 6, endLine: 8 },
    { startLine: 9, endLine: 12 }, { startLine: 10, endLine: 11 },
  ]);
});

test('LSP expands selection through qualified names, values and declarations', async (t) => {
  const source = [
    '// 中文 😀',
    'include "types.thrift"',
    'struct Box { 1: list<types.State> states }',
    'const Box DATA = {"states": [types /* keep */ . State.READY]}',
    'service Api { void run(1: Box input) }',
    'struct Types { 1: list<map<string, i32>> nested, 2: string text = "fake <i32>" }',
    'struct {}',
  ].join('\r\n');
  const uri = 'untitled:selection';
  const { connection } = await startServer(t);
  await open(connection, uri, source);
  const document = TextDocument.create(uri, 'thrift', 1, source);
  const points = ['READY', 'states }', '"states"', 'input)', 'i32>>', 'struct {}'].map((needle) => {
    const point = position(source, needle);
    if (needle === '"states"') point.character++;
    if (needle === 'struct {}') point.character += 'struct '.length;
    return point;
  });
  const selections = await connection.sendRequest('textDocument/selectionRange', { textDocument: { uri }, positions: points });
  const texts = (selection, point) => {
    const result = [];
    let previous;
    for (let item = selection; item; item = item.parent) {
      const start = document.offsetAt(item.range.start);
      const end = document.offsetAt(item.range.end);
      assert.ok(start <= document.offsetAt(point) && document.offsetAt(point) <= end);
      if (previous) assert.ok(start <= previous.start && end >= previous.end && (start < previous.start || end > previous.end));
      result.push(document.getText(item.range));
      previous = { start, end };
    }
    return result;
  };
  assert.deepEqual(selections.map((selection, index) => texts(selection, points[index])), [
    ['READY', 'State.READY', 'types /* keep */ . State.READY', '[types /* keep */ . State.READY]', '{"states": [types /* keep */ . State.READY]}', 'const Box DATA = {"states": [types /* keep */ . State.READY]}', source],
    ['states', '1: list<types.State> states', '{ 1: list<types.State> states }', 'struct Box { 1: list<types.State> states }', source],
    ['states', '"states"', '{"states": [types /* keep */ . State.READY]}', 'const Box DATA = {"states": [types /* keep */ . State.READY]}', source],
    ['input', '1: Box input', '(1: Box input)', 'void run(1: Box input)', '{ void run(1: Box input) }', 'service Api { void run(1: Box input) }', source],
    ['i32', 'map<string, i32>', 'list<map<string, i32>>', '1: list<map<string, i32>> nested,', '{ 1: list<map<string, i32>> nested, 2: string text = "fake <i32>" }', 'struct Types { 1: list<map<string, i32>> nested, 2: string text = "fake <i32>" }', source],
    ['{}', 'struct {}', source],
  ]);
});

test('LSP formats complete selected members without editing surrounding text', { timeout: 15000 }, async (t) => {
  const text = [
    'struct Untouched{1:i32 x}',
    'service Api {',
    '  void fetch (1:string arg)',
    '  void other(1 : i32 x)',
    '  void multi (',
    '       /* Keep',
    '       this comment verbatim. */',
    '       1:string input',
    '       )',
    '}',
    '',
  ].join('\r\n');
  const uri = 'untitled:range.thrift';
  const { connection } = await startServer(t);
  await open(connection, uri, text);
  const format = (start, end) => connection.sendRequest('textDocument/rangeFormatting', {
    textDocument: { uri }, range: { start, end }, options: { tabSize: 4, insertSpaces: true },
  });
  const edits = await format({ line: 2, character: 0 }, { line: 3, character: 0 });
  assert.equal(edits.length, 1);
  assert.equal(TextDocument.applyEdits(TextDocument.create(uri, 'thrift', 1, text), edits),
    text.replace('  void fetch (1:string arg)', '    void fetch(1: string arg)'));
  assert.deepEqual(await format({ line: 2, character: 4 }, { line: 2, character: 15 }), []);
  const partial = await format(position(text, 'void multi'), { line: 8, character: 8 });
  assert.equal(partial.length, 1);
  assert.equal(TextDocument.applyEdits(TextDocument.create(uri, 'thrift', 1, text), partial), text.replace(
    'void multi (\r\n       /* Keep\r\n       this comment verbatim. */\r\n       1:string input\r\n       )',
    'void multi(\r\n      /* Keep\r\n       this comment verbatim. */\r\n      1: string input\r\n  )'));
});

test('LSP formats whole documents with stable indentation and preserves literals, comments and separators', { timeout: 15000 }, async (t) => {
  const source = [
    '\uFEFF# 中文 😀',
    'struct R{ 1 : map < string , list < i32 > > counts = {"a":[1,- 2]}, // keep comment',
    ' 2:string text="two  spaces";}',
    'service Api{void run ( 1:R value ) throws(1:Error err)}',
    'interaction Chat{stream<R> follow ( 1:i64 cursor )}',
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
    'interaction Chat {',
    '\tstream<R> follow(1: i64 cursor)',
    '}',
    'exception Error {}',
    '@meta.Tag{label = "Hi"}',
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
  assert.deepEqual(edits[0].range.end, { line: 7, character: 'senum Choice{"yes","no"}'.length });
  await connection.sendNotification('textDocument/didChange', { textDocument: { uri, version: 2 }, contentChanges: [{ text: expected }] });
  assert.deepEqual(await format(), []);
  await connection.sendNotification('textDocument/didChange', { textDocument: { uri, version: 3 }, contentChanges: [{ text: 'struct Broken { 1: list<' }] });
  assert.deepEqual(await format(), []);
});

test('LSP quick fixes add and qualify includes or create a declaration in the correct file', { timeout: 15000 }, async (t) => {
  const source = [
    'include "common.thrift" // keep',
    'const i32 CURRENT = common.v2.ACTIVE',
    'struct Api { 1: Model value; 2: common.New extra }',
    'exception LocalFailure {}',
    'service Handler { void run() throws (1: LocalError fail, 2: RemoteErrorAlias remote, 3: WorkspaceError imported) }',
  ].join('\r\n');
  const root = await fixture(t, {
    'api.thrift': source,
    'models/data.thrift': 'struct Model {}',
    'models/common.v2.thrift': 'struct Model {}\nconst i32 ACTIVE = 2',
    'models/errors.thrift': 'include "../common.thrift"\ntypedef common.RemoteErrorAlias WorkspaceError\ntypedef common.Existing WorkspaceErrorRecord',
    'common.thrift': 'struct Existing {}\nenum v2 { ACTIVE = 1 }\nexception Failure {}\ntypedef Failure RemoteErrorAlias\ntypedef Existing RemoteInvalid\n',
  });
  const uri = pathToFileURL(join(root, 'api.thrift')).href;
  const common = pathToFileURL(join(root, 'common.thrift')).href;
  const { connection, diagnostics } = await startServer(t, { workspaceFolders: [{ uri: pathToFileURL(root).href, name: 'root' }] });
  await open(connection, uri, source);
  const published = await diagnostics((item) => item.uri === uri && item.version === 1);
  assert.deepEqual(published.diagnostics.map((item) => item.code), Array(5).fill('unresolved-type'));
  const actions = (diagnostic) => connection.sendRequest('textDocument/codeAction', { textDocument: { uri }, range: diagnostic.range, context: { diagnostics: [diagnostic], only: ['quickfix'] } });
  const [forModel, forNew, forError, forAlias, forImport] = await Promise.all(published.diagnostics.map(actions));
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
  assert.equal(forAlias[0].title, "Use 'common.RemoteErrorAlias'");
  assert.equal(forAlias[0].isPreferred, true);
  assert.equal(forImport[0].title, "Add include 'models/errors.thrift'");
  assert.equal(forImport[0].edit.changes[uri][1].newText, 'errors.WorkspaceError');

  const labels = async (needle, shift = 0) => (await completion(connection, uri, source, needle, shift)).map(({ label }) => label);
  assert.deepEqual(await labels('LocalError fail'), ['LocalFailure', 'common.Failure', 'common.RemoteErrorAlias']);
  assert.deepEqual(await labels('WorkspaceError imported', 'WorkspaceError'.length), ['errors.WorkspaceError']);
});

test('LSP quick fixes replace missing include paths with same-named workspace files', { timeout: 15000 }, async (t) => {
  const source = "include 'old/types.thrift'\ninclude \"old/common.thrift\"\ninclude \"new/common.thrift\"";
  const root = await fixture(t, {
    'api.thrift': source,
    'new/types.thrift': 'struct User {}',
    'other/types.thrift': 'struct Other {}',
    'new/common.thrift': 'struct Common {}',
    'other/common.thrift': 'struct Different {}',
  });
  const uri = pathToFileURL(join(root, 'api.thrift')).href;
  const { connection, diagnostics } = await startServer(t, { workspaceFolders: [{ uri: pathToFileURL(root).href, name: 'root' }] });
  await open(connection, uri, source);
  const found = (await diagnostics((item) => item.uri === uri)).diagnostics;
  assert.deepEqual(found.map(({ code }) => code), ['unresolved-include', 'unresolved-include']);
  const actions = (diagnostic) => connection.sendRequest('textDocument/codeAction', {
    textDocument: { uri }, range: diagnostic.range, context: { diagnostics: [diagnostic], only: ['quickfix'] },
  });
  const types = await actions(found[0]);
  assert.deepEqual(types.map(({ title }) => title).sort(), ["Change include to 'new/types.thrift'", "Change include to 'other/types.thrift'"]);
  assert.ok(types.every(({ isPreferred }) => isPreferred === undefined));
  assert.deepEqual(types.map(({ edit }) => edit.changes[uri][0].newText).sort(), ['new/types.thrift', 'other/types.thrift']);
  const commonFixes = await actions(found[1]);
  assert.equal(commonFixes.length, 1);
  const [common] = commonFixes;
  assert.equal(common.title, "Change include to 'new/common.thrift'");
  assert.equal(common.isPreferred, true);
  assert.equal(common.edit.changes[uri][0].newText, 'new/common.thrift');

  const qualified = source + '\nstruct Api { 1: types.User user }';
  await connection.sendNotification('textDocument/didChange', { textDocument: { uri, version: 2 }, contentChanges: [{ text: qualified }] });
  const current = (await diagnostics((item) => item.uri === uri && item.version === 2)).diagnostics;
  const ranked = await actions(current.find(({ code, message }) => code === 'unresolved-include' && message.includes('old/types.thrift')));
  assert.equal(ranked.length, 2);
  assert.deepEqual(ranked.filter(({ isPreferred }) => isPreferred).map(({ title }) => title), ["Change include to 'new/types.thrift'"]);
});

test('LSP diagnoses oneway RPCs at the correct severity and span', { timeout: 15000 }, async (t) => {
  const lines = [
    'exception Failure {}',
    'struct NotException {}',
    'service Api {',
    '  oneway list<i32> ping()',
    '  oneway void notify() throws (',
    '    1: Failure failure',
    '  )',
    '  oneway void empty() throws ()',
    '  oneway void valid()',
    '  void mayThrow() throws (1: Failure failure)',
    '  void invalidThrows() throws (1: NotException other)',
    '  oneway void draft() throws (1: Failure failure',
    '}',
  ];
  const source = lines.join('\r\n');
  const uri = 'untitled:oneway.thrift';
  const { connection, diagnostics } = await startServer(t);
  await open(connection, uri, source);
  const { diagnostics: found } = await diagnostics((item) => item.uri === uri && item.version === 1);
  assert.deepEqual(found.map(({ code, severity }) => [code, severity]), [
    ['expected-token', 1], ['oneway-nonvoid-return', 2], ['oneway-throws', 1], ['invalid-throws-type', 1],
  ]);
  const type = position(source, 'list<i32>');
  assert.deepEqual(found[1].range, { start: type, end: { ...type, character: type.character + 'list<i32>'.length } });
  assert.deepEqual(found[2].range, { start: position(source, 'throws ('), end: { line: 6, character: lines[6].length } });
});

test('LSP warns on required union members and links extra defaults to the first', { timeout: 15000 }, async (t) => {
  const lines = [
    'union Choice {',
    '  /* 中文 😀 */ 1: required i32 number = 1,',
    '  2: optional string text = "second",',
    '  3: list<i32> items = [3, 4],',
    '}',
    'union Single { 1: string text = "only", 2: optional i32 number }',
    'struct Ordinary { 1: required i32 number = 1, 2: string text = "allowed" }',
    'union Draft { 1: i32 incomplete = , 2: i32 complete = 3 }',
  ];
  const source = lines.join('\r\n');
  const uri = 'untitled:union-fields.thrift';
  const { connection, diagnostics } = await startServer(t, {
    capabilities: { textDocument: { publishDiagnostics: { relatedInformation: true } } },
  });
  await open(connection, uri, source);
  const forVersion = async (version) => (await diagnostics((item) => item.uri === uri && item.version === version)).diagnostics;
  const found = await forVersion(1);
  const marked = ({ start, end }) => lines[start.line].slice(start.character, end.character);
  assert.deepEqual(found.map(({ code, severity }) => [code, severity]), [
    ['expected-value', 1], ['union-required-field', 2], ['union-multiple-defaults', 1], ['union-multiple-defaults', 1],
  ]);
  assert.deepEqual(found.slice(1).map(({ range }) => marked(range)), ['required', '"second"', '[3, 4]']);
  const firstDefaultStart = position(source, '1,\r\n');
  for (const { relatedInformation } of found.slice(2)) {
    assert.deepEqual(relatedInformation?.[0]?.location, {
      uri, range: { start: firstDefaultStart, end: { ...firstDefaultStart, character: firstDefaultStart.character + 1 } },
    });
  }
  const edited = source.replace('required i32 number', 'i32 number').replace(' = "second"', '').replace(' = [3, 4]', '');
  await connection.sendNotification('textDocument/didChange', {
    textDocument: { uri, version: 2 }, contentChanges: [{ text: edited }],
  });
  assert.deepEqual((await forVersion(2)).map(({ code }) => code), ['expected-value']);
});

test('LSP safely updates bound references before a same-directory Thrift file rename', { timeout: 15000 }, async (t) => {
  const disk = '// Unsaved buffer supplies the includes and declarations.';
  const source = [
    "include 'types.thrift'",
    'include "other/occupied.thrift"',
    'cpp_include "native/api.h"',
    'struct Request { 1: types /* keep */ . User input }',
    'const i32 LIMIT = types.LIMIT',
    'const string TEXT = "types.User"',
  ].join('\n');
  const nested = 'include "../shared/./types.thrift"\nstruct Peer { 1: types.User user }';
  const external = 'include "../workspace/shared/types.thrift"\nstruct External { 1: types.User user }';
  const root = await fixture(t, {
    'workspace/api.thrift': disk, 'workspace/nested/peer.thrift': nested,
    'workspace/shared/types.thrift': 'struct User {}\nconst i32 LIMIT = 1',
    'workspace/models.thrift': 'struct User {}',
    'workspace/fallback/capture.thrift': 'struct Fallback {}',
    'workspace/nested/capture-use.thrift': 'include "capture.thrift"',
    'workspace/other/occupied.thrift': 'struct Unrelated {}',
    'workspace/other/types.thrift': 'struct User {}',
    'workspace/other/peer.thrift': 'include "types.thrift"\nstruct Other { 1: types.User sameName }',
    'workspace/gate.thrift': 'include "../external/bridge.thrift"',
    'workspace/native/api.h': '#pragma once',
    'external/bridge.thrift': 'include "peer.thrift"',
    'external/peer.thrift': external,
  });
  const workspace = join(root, 'workspace');
  const toUri = (path) => pathToFileURL(join(workspace, path)).href;
  const uri = toUri('api.thrift');
  const peerUri = toUri('nested/peer.thrift');
  const externalUri = toUri('../external/peer.thrift');
  const oldUri = toUri('shared/types.thrift');
  const newUri = toUri('shared/models.thrift');
  const { connection, capabilities, diagnostics } = await startServer(t, {
    rootUri: pathToFileURL(workspace).href, initializationOptions: { includePaths: ['shared', 'fallback'] },
    capabilities: { workspace: { fileOperations: { willRename: true }, workspaceEdit: { documentChanges: true } } },
  });
  assert.deepEqual(capabilities.workspace.fileOperations.willRename.filters, [
    { scheme: 'file', pattern: { glob: '**/*', matches: 'file' } },
    { scheme: 'file', pattern: { glob: '**/*', matches: 'folder' } },
  ]);
  await open(connection, uri, source, 4);
  for (const [oldPath, newPath, expected] of [
    ['native/api.h', 'native/schema.h', 'native/schema.h'], ['native', 'headers', 'headers/api.h'],
  ]) {
    const edits = await connection.sendRequest('workspace/willRenameFiles', { files: [{ oldUri: toUri(oldPath), newUri: toUri(newPath) }] });
    assert.deepEqual(edits.documentChanges.map(({ textDocument, edits }) => [textDocument.uri, ...edits.map(({ newText }) => newText)]),
      [[uri, expected]]);
  }
  const request = (newUri) => connection.sendRequest('workspace/willRenameFiles', { files: [{ oldUri, newUri }] });
  const messages = [];
  connection.onNotification('window/showMessage', (message) => messages.push(message));
  assert.equal(await request(toUri('shared/occupied.thrift')), null);
  assert.ok(messages.some(({ type, message }) => type === 2 && message.includes("include prefix 'occupied'")));
  assert.equal(await request(toUri('../outside/models.thrift')), null);
  assert.equal(await request(toUri('shared/capture.thrift')), null);
  assert.ok(messages.some(({ message }) => message.includes("'capture.thrift' would resolve to a different file")));

  const { documentChanges } = await request(newUri);
  assert.deepEqual(documentChanges.map(({ textDocument }) => textDocument).sort((a, b) => a.uri.localeCompare(b.uri)), [
    { uri: externalUri, version: null }, { uri, version: 4 }, { uri: peerUri, version: null },
  ]);
  const files = new Map(documentChanges.map(({ textDocument, edits }) => {
    const old = textDocument.uri === uri ? source : textDocument.uri === externalUri ? external : nested;
    const doc = TextDocument.create(textDocument.uri, 'thrift', textDocument.version ?? 0, old);
    return [textDocument.uri, TextDocument.applyEdits(doc, edits)];
  }));
  const rewritten = source.replace("'types.thrift'", "'shared/models.thrift'").replace('types /* keep */', 'models /* keep */').replace('types.LIMIT', 'models.LIMIT');
  assert.equal(files.get(uri), rewritten);
  assert.equal(files.get(peerUri), nested.replace('../shared/./types.thrift', '../shared/./models.thrift').replace('types.User', 'models.User'));
  assert.equal(files.get(externalUri), external.replace('/types.thrift', '/models.thrift').replace('types.User', 'models.User'));
  await rename(join(workspace, 'shared/types.thrift'), join(workspace, 'shared/models.thrift'));
  await connection.sendNotification('textDocument/didChange', { textDocument: { uri, version: 5 }, contentChanges: [{ text: rewritten }] });
  assert.deepEqual((await diagnostics((item) => item.uri === uri && item.version === 5)).diagnostics.map(({ code }) => code), ['unused-include']);
  const result = await definition(connection, uri, rewritten, 'User input');
  assert.equal(result[0].uri, newUri);
});

test('LSP renames dotted Thrift include prefixes without editing their comments', { timeout: 15000 }, async (t) => {
  const source = 'include "v1.types.thrift"\r\nstruct Api { 1: v1 /* retain v1 */ . types.Payload data }';
  const peer = 'include "v1.types.thrift"\nstruct Peer { 1: v1.types.Payload data }';
  const root = await fixture(t, { 'api.thrift': source, 'peer.thrift': peer, 'v1.types.thrift': 'struct Payload {}' });
  const uriFor = (name) => pathToFileURL(join(root, name)).href;
  const uri = uriFor('api.thrift');
  const { connection, diagnostics } = await startServer(t, {
    rootUri: pathToFileURL(root).href,
    capabilities: { workspace: { fileOperations: { willRename: true } } },
  });
  const messages = [];
  connection.onNotification('window/showMessage', ({ message }) => messages.push(message));
  await open(connection, uri, source);
  const comment = { textDocument: { uri }, position: position(source, 'retain v1') };
  assert.deepEqual(await connection.sendRequest('textDocument/definition', comment), []);
  assert.equal(await connection.sendRequest('textDocument/hover', comment), null);
  assert.deepEqual(await connection.sendRequest('textDocument/references', { ...comment, context: { includeDeclaration: false } }), []);
  const request = (name) => connection.sendRequest('workspace/willRenameFiles', {
    files: [{ oldUri: uriFor('v1.types.thrift'), newUri: uriFor(name) }],
  });
  assert.equal(await request('v2.thrift'), null);
  assert.ok(messages.some((message) => message.includes('without changing its comments')));
  const { changes } = await request('v2.models.thrift');
  const apply = (name, text) => TextDocument.applyEdits(TextDocument.create(uriFor(name), 'thrift', 1, text), changes[uriFor(name)]);
  const rewritten = apply('api.thrift', source);
  assert.equal(rewritten, 'include "v2.models.thrift"\r\nstruct Api { 1: v2 /* retain v1 */ . models.Payload data }');
  assert.equal(apply('peer.thrift', peer), peer.replaceAll('v1.types', 'v2.models'));
  await rename(join(root, 'v1.types.thrift'), join(root, 'v2.models.thrift'));
  await connection.sendNotification('textDocument/didChange', { textDocument: { uri, version: 2 }, contentChanges: [{ text: rewritten }] });
  assert.deepEqual((await diagnostics((item) => item.uri === uri && item.version === 2)).diagnostics, []);
});

test('LSP preserves incoming and outgoing includes when moving a Thrift file', { timeout: 15000 }, async (t) => {
  const source = 'include "shared/types.thrift"\nstruct Api { 1: types.User user }';
  const buffer = 'include "base.thrift"\ninclude "ids.thrift"\nstruct User { 1: base.Id id; 2: ids.Id tenant }';
  const root = await fixture(t, {
    'api.thrift': source, 'shared/types.thrift': '// Unsaved type file', 'shared/base.thrift': 'typedef i64 Id',
    'by-domain/base.thrift': 'typedef string Id',
    'legacy/ids.thrift': 'typedef i32 Id', 'new-imports/ids.thrift': 'typedef string Id',
  });
  const toUri = (path) => pathToFileURL(join(root, path)).href;
  const uri = toUri('api.thrift');
  const oldUri = toUri('shared/types.thrift');
  const newUri = toUri('by-domain/types.thrift');
  const { connection, diagnostics } = await startServer(t, {
    rootUri: pathToFileURL(root).href,
    capabilities: { workspace: { configuration: true, fileOperations: { willRename: true }, workspaceEdit: { documentChanges: true } } },
  }, ({ items }) => items.map(({ scopeUri }) => ({ includePaths: scopeUri === oldUri ? ['legacy'] : scopeUri === newUri ? ['new-imports'] : [] })));
  await open(connection, uri, source);
  await open(connection, oldUri, buffer, 4);
  const { documentChanges } = await connection.sendRequest('workspace/willRenameFiles', { files: [{ oldUri, newUri }] });
  assert.deepEqual(documentChanges.map(({ textDocument }) => textDocument).sort((a, b) => a.uri.localeCompare(b.uri)), [
    { uri, version: 1 }, { uri: oldUri, version: 4 },
  ]);
  const files = new Map(documentChanges.map(({ textDocument, edits }) => {
    const text = textDocument.uri === oldUri ? buffer : source;
    return [textDocument.uri, TextDocument.applyEdits(TextDocument.create(textDocument.uri, 'thrift', textDocument.version, text), edits)];
  }));
  assert.equal(files.get(uri), source.replace('shared/types.thrift', 'by-domain/types.thrift'));
  assert.equal(files.get(oldUri), buffer.replace('"base.thrift"', '"../shared/base.thrift"').replace('"ids.thrift"', '"../legacy/ids.thrift"'));

  await rename(join(root, 'shared/types.thrift'), join(root, 'by-domain/types.thrift'));
  await connection.sendNotification('textDocument/didClose', { textDocument: { uri: oldUri } });
  await open(connection, newUri, files.get(oldUri));
  await connection.sendNotification('textDocument/didChange', { textDocument: { uri, version: 2 }, contentChanges: [{ text: files.get(uri) }] });
  assert.deepEqual((await diagnostics((item) => item.uri === uri && item.version === 2)).diagnostics, []);
  assert.deepEqual((await diagnostics((item) => item.uri === newUri && item.version === 1)).diagnostics, []);
  assert.equal((await definition(connection, uri, files.get(uri), 'User user'))[0].uri, newUri);
  assert.equal((await definition(connection, newUri, files.get(oldUri), 'Id id'))[0].uri, toUri('shared/base.thrift'));
  assert.equal((await definition(connection, newUri, files.get(oldUri), 'Id tenant'))[0].uri, toUri('legacy/ids.thrift'));
});

test('LSP plans directory and file moves together and rejects conflicting batches', { timeout: 15000 }, async (t) => {
  const source = 'include "models/item.thrift"\ninclude "legacy/state.thrift"\nstruct Api { 1: item.Item item, 2: state.Status state }';
  const item = 'include "id.thrift"\ninclude "../legacy/state.thrift"\ninclude "../common.thrift"\nstruct Item { 1: id.Id id, 2: state.Status state }';
  const state = 'include "../models/id.thrift"\nstruct Status { 1: id.Id id }';
  const root = await fixture(t, {
    'api.thrift': source, 'models/item.thrift': item, 'models/id.thrift': 'typedef i64 Id',
    'legacy/state.thrift': state, 'common.thrift': 'struct Common {}', 'archive/domain/marker': '',
  });
  const uri = (path) => pathToFileURL(join(root, path)).href;
  const { connection, diagnostics } = await startServer(t, {
    rootUri: pathToFileURL(root).href,
    capabilities: { workspace: { fileOperations: { willRename: true }, workspaceEdit: { documentChanges: true } } },
  });
  await open(connection, uri('api.thrift'), source);
  const move = (stateName) => connection.sendRequest('workspace/willRenameFiles', { files: [
    { oldUri: uri('models'), newUri: uri('archive/domain/models') },
    { oldUri: uri('legacy/state.thrift'), newUri: uri(`archive/${stateName}.thrift`) },
  ] });
  const messages = [];
  connection.onNotification('window/showMessage', ({ message }) => messages.push(message));
  assert.equal(await move('item'), null);
  assert.ok(messages.some((message) => message.includes("include prefix 'item'")));

  const { documentChanges } = await move('state_v2');
  const original = new Map([[uri('api.thrift'), source], [uri('models/item.thrift'), item], [uri('legacy/state.thrift'), state]]);
  const next = new Map(documentChanges.map(({ textDocument, edits }) => [textDocument.uri, TextDocument.applyEdits(
    TextDocument.create(textDocument.uri, 'thrift', textDocument.version ?? 0, original.get(textDocument.uri)), edits,
  )]));
  assert.deepEqual(next, new Map([
    [uri('api.thrift'), source.replace('models/item.thrift', 'archive/domain/models/item.thrift').replace('legacy/state.thrift', 'archive/state_v2.thrift').replace('state.Status', 'state_v2.Status')],
    [uri('models/item.thrift'), item.replace('../legacy/state.thrift', '../../state_v2.thrift').replace('../common.thrift', '../../../common.thrift').replace('state.Status', 'state_v2.Status')],
    [uri('legacy/state.thrift'), state.replace('../models/id.thrift', 'domain/models/id.thrift')],
  ]));
  await rename(join(root, 'models'), join(root, 'archive/domain/models'));
  await rename(join(root, 'legacy/state.thrift'), join(root, 'archive/state_v2.thrift'));
  await open(connection, uri('archive/domain/models/item.thrift'), next.get(uri('models/item.thrift')));
  await open(connection, uri('archive/state_v2.thrift'), next.get(uri('legacy/state.thrift')));
  await connection.sendNotification('textDocument/didChange', {
    textDocument: { uri: uri('api.thrift'), version: 2 }, contentChanges: [{ text: next.get(uri('api.thrift')) }],
  });
  for (const [path, version] of [['api.thrift', 2], ['archive/domain/models/item.thrift', 1], ['archive/state_v2.thrift', 1]]) {
    const codes = (await diagnostics((event) => event.uri === uri(path) && event.version === version)).diagnostics.map(({ code }) => code);
    assert.ok(codes.every((code) => code === 'unused-include'));
  }
});

test('LSP renames a directory symlink and rejects moves that change include resolution', { timeout: 15000 }, async (t) => {
  const source = 'include "alias/types.thrift"\nstruct Api { 1: types.Payload data }';
  const model = 'include "../common.thrift"\nstruct Payload { 1: common.Data data }';
  const root = await fixture(t, {
    'api.thrift': source, 'models/payload.thrift': model,
    'common.thrift': 'struct Data {}', 'nested/common.thrift': 'struct Data { 1: i32 different }',
  });
  await symlink('payload.thrift', join(root, 'models/types.thrift'), 'file');
  await symlink('models', join(root, 'alias'), 'dir');
  const uri = (path) => pathToFileURL(join(root, path)).href;
  const { connection, diagnostics } = await startServer(t, { rootUri: uri('') });
  await open(connection, uri('api.thrift'), source);
  const move = (old, next) => connection.sendRequest('workspace/willRenameFiles', { files: [{ oldUri: uri(old), newUri: uri(next) }] });
  const messages = [];
  connection.onNotification('window/showMessage', ({ message }) => messages.push(message));
  assert.equal(await move('alias', 'nested/other'), null);
  assert.match(messages.at(-1), /would change its target/);
  await symlink(join(root, 'models'), join(root, 'absolute'), 'dir');
  assert.equal(await move('absolute', 'nested/other'), null);
  assert.match(messages.at(-1), /needs different edits through its symlink paths/);

  const { changes } = await move('alias', 'renamed');
  assert.deepEqual(Object.keys(changes), [uri('api.thrift')]);
  const updated = TextDocument.applyEdits(TextDocument.create(uri('api.thrift'), 'thrift', 1, source), changes[uri('api.thrift')]);
  assert.equal(updated, source.replace('alias/types.thrift', 'renamed/types.thrift'));
  await rename(join(root, 'alias'), join(root, 'renamed'));
  await connection.sendNotification('textDocument/didChange', {
    textDocument: { uri: uri('api.thrift'), version: 2 }, contentChanges: [{ text: updated }],
  });
  assert.deepEqual((await diagnostics(({ uri: resource, version }) => resource === uri('api.thrift') && version === 2)).diagnostics, []);
  assert.equal((await definition(connection, uri('api.thrift'), updated, 'renamed/types.thrift'))[0].targetUri, uri('renamed/types.thrift'));
});

test('LSP finds includes by resolved file without counting indirect or C++ includes', { timeout: 15000 }, async (t) => {
  const source = [
    'include "shared/types.thrift"',
    'include "absent.thrift"',
    'struct Uses { 1: types.Shared item }',
    'typedef types.Unknown Unresolved',
    'enum types { ACTIVE }',
    'const i32 LOCAL = types.ACTIVE',
  ].join('\n');
  const root = await fixture(t, {
    'api.thrift': source,
    'shared/types.thrift': 'struct Shared {}',
    'another/types.thrift': 'struct Other {}',
    'another/shadowed.thrift': 'include "types.thrift"',
    'nested/configured.thrift': 'include "types.thrift"',
    'nested/relative.thrift': 'include "../shared/./types.thrift"',
    'nested/unsaved.thrift': '// will add include',
    'transitive.thrift': 'include "api.thrift"',
    'cpp.thrift': 'cpp_include "shared/types.thrift"',
  });
  const toUri = (path) => pathToFileURL(join(root, path)).href;
  const uri = toUri('api.thrift');
  const unsaved = toUri('nested/unsaved.thrift');
  const { connection } = await startServer(t, {
    rootUri: pathToFileURL(root).href, initializationOptions: { includePaths: ['shared'], workspaceFileEvents: true },
  });
  await open(connection, uri, source);
  const point = { textDocument: { uri }, position: position(source, 'shared/types.thrift') };
  const search = (point) => connection.sendRequest('textDocument/references', { ...point, context: { includeDeclaration: false } });
  function includeLocation(path, literal) {
    const start = { line: 0, character: 'include "'.length };
    return { uri: toUri(path), range: { start, end: { ...start, character: start.character + literal.length } } };
  }
  const expected = [
    includeLocation('api.thrift', 'shared/types.thrift'),
    includeLocation('nested/configured.thrift', 'types.thrift'),
    includeLocation('nested/relative.thrift', '../shared/./types.thrift'),
  ];
  assert.deepEqual(await search(point), expected);
  await open(connection, unsaved, 'include "../shared/types.thrift"');
  assert.deepEqual(await search(point), [...expected, includeLocation('nested/unsaved.thrift', '../shared/types.thrift')]);
  await connection.sendNotification('textDocument/didClose', { textDocument: { uri: unsaved } });
  assert.deepEqual(await search(point), expected);
  assert.deepEqual(await search({ ...point, position: position(source, 'absent.thrift') }), []);
  assert.equal(await connection.sendRequest('textDocument/prepareRename', point), null);
  const prefix = { ...point, position: position(source, 'types.Shared') };
  assert.deepEqual(await search(prefix), expected);
  const document = TextDocument.create(uri, 'thrift', 1, source);
  const highlight = async (point) => (await connection.sendRequest('textDocument/documentHighlight', point))
    .map(({ range, kind }) => [range.start.line, document.getText(range), kind]);
  const includeHighlights = [[0, 'shared/types.thrift', 3], [2, 'types', 2], [3, 'types', 2]];
  assert.deepEqual(await highlight(point), includeHighlights);
  assert.deepEqual(await highlight(prefix), includeHighlights);
  assert.equal(await connection.sendRequest('textDocument/prepareRename', prefix), null);
  assert.equal(await connection.sendRequest('textDocument/rename', { ...prefix, newName: 'Renamed' }), null);
  const type = { ...point, position: position(source, 'Shared item') };
  assert.equal((await connection.sendRequest('textDocument/prepareRename', type)).placeholder, 'Shared');
  const local = { ...point, position: position(source, 'types.ACTIVE') };
  assert.equal((await connection.sendRequest('textDocument/prepareRename', local)).placeholder, 'types');
  assert.deepEqual(await highlight(local), [[4, 'types', 3], [5, 'types', 2]]);
});

test('LSP finds direct and indirect service implementations by resolved inheritance', { timeout: 15000 }, async (t) => {
  const base = 'service Base {}\nstruct Data {}';
  const api = [
    'include "shared/base.thrift"',
    'include "other/different.thrift"',
    'service Direct extends base.Base {}',
    'service Indirect extends Direct {}',
    'service Unrelated extends different.Base {}',
    'service Broken extends Missing {}',
    'service LoopA extends LoopB {}',
    'service LoopB extends LoopA {}',
  ].join('\n');
  const nested = 'include "api.thrift"\nservice Nested extends api.Direct {}';
  const external = 'include "../workspace/api.thrift"\nservice External {}';
  const root = await fixture(t, {
    'workspace/api.thrift': api, 'workspace/shared/base.thrift': base, 'workspace/other/different.thrift': 'service Base {}',
    'workspace/nested.thrift': nested, 'workspace/gate.thrift': 'include "../external/child.thrift"',
    'external/child.thrift': external,
  });
  const workspace = join(root, 'workspace');
  await symlink('api.thrift', join(workspace, 'alias.thrift'));
  const toUri = (path) => pathToFileURL(join(workspace, path)).href;
  const uri = toUri('api.thrift');
  const baseUri = toUri('shared/base.thrift');
  const { connection, capabilities } = await startServer(t, {
    rootUri: pathToFileURL(workspace).href, capabilities: { workspace: { codeLens: { refreshSupport: true } } },
    initializationOptions: { workspaceFileEvents: true },
  });
  const refreshes = new EventEmitter();
  connection.onRequest('workspace/codeLens/refresh', () => { refreshes.emit('refresh'); });
  assert.equal(capabilities.implementationProvider, true);
  assert.equal(capabilities.typeHierarchyProvider, true);
  await open(connection, baseUri, base);
  await open(connection, uri, api);
  const implementations = (uri, source, needle, shift = 0) => {
    const start = position(source, needle);
    return connection.sendRequest('textDocument/implementation', { textDocument: { uri }, position: { ...start, character: start.character + shift } });
  };
  const location = (uri, source, name) => {
    const start = position(source, `${name} extends`);
    return { uri, range: { start, end: { ...start, character: start.character + name.length } } };
  };
  const expected = [location(uri, api, 'Direct'), location(uri, api, 'Indirect'), location(toUri('nested.thrift'), nested, 'Nested')];
  assert.deepEqual(await implementations(baseUri, base, 'Base'), expected);
  assert.deepEqual(await implementations(uri, api, 'base.Base', 'base.'.length), expected);
  assert.deepEqual(await implementations(uri, api, 'base.Base'), []);
  assert.deepEqual(await implementations(uri, api, 'LoopA extends'), [location(uri, api, 'LoopB')]);
  assert.deepEqual(await implementations(baseUri, base, 'Data'), []);

  const [baseItem] = await connection.sendRequest('textDocument/prepareTypeHierarchy', {
    textDocument: { uri: baseUri }, position: position(base, 'Base'),
  });
  const children = await connection.sendRequest('typeHierarchy/subtypes', { item: baseItem });
  assert.deepEqual(children.map(({ name }) => name), ['Direct']);
  const [directItem] = await connection.sendRequest('textDocument/prepareTypeHierarchy', {
    textDocument: { uri }, position: position(api, 'Direct extends'),
  });
  const parents = await connection.sendRequest('typeHierarchy/supertypes', { item: directItem });
  assert.deepEqual(parents.map(({ name, uri }) => [name, uri]), [['Base', baseUri]]);
  const [lens] = await connection.sendRequest('textDocument/codeLens', { textDocument: { uri: baseUri } });
  const resolvedLens = await connection.sendRequest('codeLens/resolve', lens);
  assert.equal(resolvedLens.command.title, '3 implementations');
  assert.equal(resolvedLens.command.command, 'moonbitThrift.showServiceImplementations');
  assert.deepEqual(resolvedLens.command.arguments[2], expected);
  const diskRefresh = once(refreshes, 'refresh', { signal: AbortSignal.timeout(5000) });
  await writeFile(join(workspace, 'nested.thrift'), nested.replace('api.Direct', 'api.Unrelated'));
  await connection.sendNotification('workspace/didChangeWatchedFiles', { changes: [{ uri: toUri('nested.thrift'), type: 2 }] });
  await diskRefresh;
  assert.equal((await connection.sendRequest('codeLens/resolve', resolvedLens)).command.title, '2 implementations');
  const externalRefresh = once(refreshes, 'refresh', { signal: AbortSignal.timeout(5000) });
  await writeFile(join(root, 'external/child.thrift'), external.replace('External {}', 'External extends api.Direct {}'));
  await externalRefresh;
  assert.equal((await connection.sendRequest('codeLens/resolve', resolvedLens)).command.title, '3 implementations');

  const refresh = once(refreshes, 'refresh', { signal: AbortSignal.timeout(5000) });
  await connection.sendNotification('textDocument/didChange', {
    textDocument: { uri, version: 2 }, contentChanges: [{ text: api.replace(' extends base.Base', '') }],
  });
  await refresh;
  assert.equal((await connection.sendRequest('codeLens/resolve', resolvedLens)).command, undefined);
  assert.deepEqual(await implementations(baseUri, base, 'Base'), []);
  await connection.sendNotification('workspace/didChangeConfiguration', {
    settings: { moonbitThrift: { codeLens: { serviceImplementations: false } } },
  });
  assert.deepEqual(await connection.sendRequest('textDocument/codeLens', { textDocument: { uri: baseUri } }), []);
  await connection.sendNotification('textDocument/didChange', {
    textDocument: { uri, version: 3 }, contentChanges: [{ text: '// Insert a header\n' + api }],
  });
  assert.deepEqual((await connection.sendRequest('typeHierarchy/supertypes', { item: directItem }))
    .map(({ name, uri }) => [name, uri]), [['Base', baseUri]]);
  await connection.sendNotification('textDocument/didChange', {
    textDocument: { uri, version: 4 }, contentChanges: [{ text: api.replace('service Direct extends base.Base', 'service Intruder extends different.Base') }],
  });
  assert.deepEqual(await connection.sendRequest('typeHierarchy/supertypes', { item: directItem }), []);
});

test('LSP reports service inheritance cycles at extends references and refreshes transitive edits', { timeout: 15000 }, async (t) => {
  const lines = [
    'include "shared/b.thrift"',
    'service Tail extends A {}',
    'service A extends b.B {}',
    'service Self extends Self {}',
    'service LocalA extends LocalB {}',
    'service LocalB extends LocalA {}',
    'service Missing extends Ghost {}',
    'service Parent {}',
    'service Healthy extends Parent {}',
  ];
  const source = lines.join('\n');
  const b = 'include "c.thrift"\nservice B extends c.C {}';
  const c = 'include "../api.thrift"\nservice C extends api.A {}';
  const root = await fixture(t, { 'api.thrift': source, 'shared/b.thrift': b, 'shared/c.thrift': c });
  const uri = pathToFileURL(join(root, 'api.thrift')).href;
  const cUri = pathToFileURL(join(root, 'shared/c.thrift')).href;
  const { connection, diagnostics, nextDiagnostics } = await startServer(t);
  await open(connection, uri, source);
  const current = (event) => event.uri === uri && event.version === 1;
  const { diagnostics: found } = await diagnostics(current);
  assert.deepEqual(found.map(({ code, range: { start, end }, message }) => [code, start.line, lines[start.line].slice(start.character, end.character), message]), [
    ['unresolved-service', 6, 'Ghost', "Cannot resolve service 'Ghost'."],
    ['cyclic-service-inheritance', 2, 'b.B', 'Cyclic service inheritance: A → b.B → c.C → api.A.'],
    ['cyclic-service-inheritance', 3, 'Self', 'Cyclic service inheritance: Self → Self.'],
    ['cyclic-service-inheritance', 4, 'LocalB', 'Cyclic service inheritance: LocalA → LocalB → LocalA.'],
    ['cyclic-service-inheritance', 5, 'LocalA', 'Cyclic service inheritance: LocalB → LocalA → LocalB.'],
  ]);
  const crossFile = (item) => item.code === 'cyclic-service-inheritance' && item.range.start.line === 2;
  const cleared = nextDiagnostics((event) => current(event) && !event.diagnostics.some(crossFile));
  await open(connection, cUri, c.replace(' extends api.A', ''));
  assert.deepEqual((await cleared).diagnostics, found.filter((item) => !crossFile(item)));
  const restored = nextDiagnostics((event) => current(event) && event.diagnostics.some(crossFile));
  await connection.sendNotification('textDocument/didClose', { textDocument: { uri: cUri } });
  assert.deepEqual((await restored).diagnostics, found);
});

test('LSP reports inherited RPC name conflicts and refreshes transitive declarations', { timeout: 15000 }, async (t) => {
  const source = [
    'include "shared/middle.thrift"',
    'include "missing.thrift"',
    'service Direct extends Local { i32 direct() }',
    'service Local { void direct() }',
    'service ThroughLocal extends Direct { void direct() }',
    'service Api extends middle.Middle { /* 中文 😀 */ i32 ping(); void ping() }',
    'service Sibling extends middle.Middle { void unique() }',
    'service OtherSibling extends middle.Middle { void unique() }',
    'service LoopA extends LoopB { void blocked() }',
    'service LoopB extends LoopA { void blocked() }',
    'service LoopTail extends LoopA { void blocked() }',
    'service Broken extends Unknown { void blocked() }',
    'service UnresolvedTail extends Broken { void blocked() }',
    'service Missing extends missing.Base { void blocked() }',
    'service MissingTail extends Missing { void blocked() }',
    'service Incomplete extends middle. { void blocked() }',
    'service IncompleteTail extends Incomplete { void blocked() }',
  ].join('\r\n');
  const middle = 'include "base.thrift"\nservice Middle extends base.Base {}';
  const base = 'service Base { /* 中文 😀 */ void ping() }';
  const root = await fixture(t, { 'api.thrift': source, 'shared/middle.thrift': middle, 'shared/base.thrift': base });
  const uri = pathToFileURL(join(root, 'api.thrift')).href;
  const baseUri = pathToFileURL(join(root, 'shared/base.thrift')).href;
  const { connection, diagnostics, nextDiagnostics } = await startServer(t, {
    capabilities: { textDocument: { publishDiagnostics: { relatedInformation: true } } },
  });
  const rangeOf = (text, needle, prefix, name) => {
    const start = position(text, needle);
    start.character += prefix.length;
    return { start, end: { ...start, character: start.character + name.length } };
  };
  const current = (event) => event.uri === uri && event.version === 1;
  const code = 'duplicate-inherited-method-name';
  const conflicts = (event) => event.diagnostics.filter((item) => item.code === code);
  const expected = (name, range, ancestor, location) => ({
    code, range, severity: 1, source: 'moonbit-thrift',
    message: `RPC method '${name}' conflicts with an inherited method from service '${ancestor}'.`,
    relatedInformation: [{ location, message: `Inherited RPC method '${ancestor}.${name}' declared here.` }],
  });
  const direct = (text, needle, prefix) => rangeOf(text, needle, prefix, 'direct');
  const baseMethod = (text) => rangeOf(text, 'ping()', '', 'ping');
  const local = [
    expected('direct', direct(source, 'i32 direct()', 'i32 '), 'Local', { uri, range: direct(source, 'void direct()', 'void ') }),
    expected('direct', direct(source, 'Direct { void direct()', 'Direct { void '), 'Direct', { uri, range: direct(source, 'i32 direct()', 'i32 ') }),
  ];
  const crossFile = (text) => expected('ping', rangeOf(source, 'ping()', '', 'ping'), 'Base', { uri: baseUri, range: baseMethod(text) });
  await open(connection, uri, source);
  const found = await diagnostics(current);
  assert.deepEqual(conflicts(found), [...local, crossFile(base)]);
  assert.equal(found.diagnostics.filter((item) => item.code === 'duplicate-method-name').length, 1);

  const cleared = nextDiagnostics((event) => current(event) && conflicts(event).length === local.length);
  await open(connection, baseUri, 'service Base { void pong() }');
  assert.deepEqual(conflicts(await cleared), local);
  const edited = `// Unsaved line\n${base}`;
  const refreshed = nextDiagnostics((event) => current(event) && conflicts(event).length === local.length + 1);
  await connection.sendNotification('textDocument/didChange', {
    textDocument: { uri: baseUri, version: 2 }, contentChanges: [{ text: edited }],
  });
  assert.deepEqual(conflicts(await refreshed), [...local, crossFile(edited)]);
  const restored = nextDiagnostics(current);
  await connection.sendNotification('textDocument/didClose', { textDocument: { uri: baseUri } });
  assert.deepEqual(conflicts(await restored), conflicts(found));
});

test('LSP detects only typedef references that participate in an alias cycle', { timeout: 15000 }, async (t) => {
  const lines = [
    'include "shared/aliases.thrift"',
    'typedef Self Self',
    'typedef list<Nested> Nested',
    'typedef map<LocalB, list<Leaf>> LocalA',
    'typedef LocalA LocalB',
    'typedef LocalA Tail',
    'typedef Node Leaf',
    'struct Node { 1: optional list<Leaf> children }',
    'typedef aliases.Remote Cross',
    'typedef Missing Unresolved',
    'const Nested BASE = []',
    'const Nested COPY = BASE',
  ];
  const source = lines.join('\n');
  const dependency = 'include "../api.thrift"\ntypedef set<api.Cross> Remote';
  const root = await fixture(t, { 'api.thrift': source, 'shared/aliases.thrift': dependency });
  const toUri = (path) => pathToFileURL(join(root, path)).href;
  const uri = toUri('api.thrift');
  const { connection, diagnostics, nextDiagnostics } = await startServer(t);
  await open(connection, uri, source);
  const current = (event) => event.uri === uri && event.version === 1;
  const found = (await diagnostics(current)).diagnostics;
  assert.deepEqual(found.map(({ code, range: { start, end } }) => [code, start.line, lines[start.line].slice(start.character, end.character)]), [
    ['unresolved-type', 9, 'Missing'],
    ['cyclic-typedef', 1, 'Self'],
    ['cyclic-typedef', 2, 'Nested'],
    ['cyclic-typedef', 3, 'LocalB'],
    ['cyclic-typedef', 4, 'LocalA'],
    ['cyclic-typedef', 8, 'aliases.Remote'],
  ]);
  const crossFile = (item) => item.code === 'cyclic-typedef' && item.range.start.line === 8;
  const cleared = nextDiagnostics((event) => current(event) && !event.diagnostics.some(crossFile));
  await open(connection, toUri('shared/aliases.thrift'), dependency.replace('api.Cross', 'i32'));
  assert.deepEqual((await cleared).diagnostics, found.filter((item) => !crossFile(item)));
});

test('LSP diagnoses only constant references participating in cycles and refreshes transitive edits', { timeout: 15000 }, async (t) => {
  const lines = [
    'include "deps/bridge.thrift"',
    'const i32 A = B',
    'const i32 B = A',
    'const i32 TAIL = A',
    'struct Node { 1: optional Node next, 2: optional i32 seed }',
    'const Node SELF = {"seed": SAFE, "next": SELF}',
    'const Node OUTER = {"next": SELF}',
    'const i32 CROSS = bridge.LINK',
    'const i32 CROSS_TAIL = CROSS',
    'const i32 SAFE = 3',
  ];
  const source = lines.join('\r\n');
  const bridge = 'include "leaf.thrift"\nconst i32 LINK = leaf.LINK';
  const leaf = 'include "../api.thrift"\nconst i32 LINK = api.CROSS';
  const root = await fixture(t, { 'api.thrift': source, 'deps/bridge.thrift': bridge, 'deps/leaf.thrift': leaf });
  const toUri = (path) => pathToFileURL(join(root, path)).href;
  const uri = toUri('api.thrift');
  const { connection, diagnostics, nextDiagnostics } = await startServer(t);
  await open(connection, uri, source);
  const current = (event) => event.uri === uri && event.version === 1;
  const { diagnostics: found } = await diagnostics(current);
  assert.deepEqual(found.map(({ code, range: { start, end } }) => [code, start.line, lines[start.line].slice(start.character, end.character)]), [
    ['cyclic-constant', 1, 'B'],
    ['cyclic-constant', 2, 'A'],
    ['cyclic-constant', 5, 'SELF'],
    ['cyclic-constant', 7, 'bridge.LINK'],
  ]);
  const leafUri = toUri('deps/leaf.thrift');
  const stable = found.slice(0, -1);
  const cleared = nextDiagnostics((event) => current(event) && event.diagnostics.length === stable.length);
  await open(connection, leafUri, leaf.replace('api.CROSS', '42'));
  assert.deepEqual((await cleared).diagnostics, stable);
  const restored = nextDiagnostics((event) => current(event) && event.diagnostics.length === found.length);
  await connection.sendNotification('textDocument/didClose', { textDocument: { uri: leafUri } });
  assert.deepEqual((await restored).diagnostics, found);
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

test('LSP treats multiple spellings of the same include as one destination', { timeout: 15000 }, async (t) => {
  const types = 'include "base.thrift"\n// Main payload.\nstruct Payload { 1: base.Data data }\nconst i32 COUNT = 42';
  const root = await fixture(t, {
    'api.thrift': '', 'shared/types.thrift': types, 'other/types.thrift': 'struct Payload {}',
    'shared/base.thrift': 'include "../up.thrift"\nstruct Data { 1: up.Marker marker }',
    'other/base.thrift': 'struct Data { 1: string path }',
    'up.thrift': 'struct Marker {}', 'other/up.thrift': 'struct Marker { 1: string path }',
  });
  const uri = (path) => pathToFileURL(join(root, path)).href;
  const api = uri('api.thrift');
  const shared = uri('shared/types.thrift');
  const source = [
    'include "shared/types.thrift"', 'include "./shared/types.thrift"', 'include "types.thrift"',
    `include "${join(root, 'shared/types.thrift').replaceAll('\\', '/')}"`,
    'struct Api { 1: types.Payload payload }', 'const i32 TOTAL = types.COUNT',
  ].join('\n');
  const { connection, diagnostics } = await startServer(t, {
    rootUri: pathToFileURL(root).href, initializationOptions: { includePaths: ['shared'] },
  });
  await open(connection, api, source);
  const codes = async (version) => (await diagnostics((event) => event.uri === api && event.version === version)).diagnostics.map((item) => item.code);
  assert.deepEqual(await codes(1), ['redundant-include', 'redundant-include', 'redundant-include']);
  assertTarget(await definition(connection, api, source, 'types.Payload', 'types.'.length), shared, types, 'Payload');
  assertTarget(await definition(connection, api, source, 'types.COUNT', 'types.'.length), shared, types, 'COUNT');
  assert.equal((await definition(connection, api, source, 'types.Payload'))[0].targetUri, shared);
  assert.match((await hover(connection, api, source, 'types.Payload')).contents.value, /Main payload/);
  assert.deepEqual((await completion(connection, api, source, 'types.Payload', 'types.Pa'.length)).map((item) => item.label), ['types.Payload']);
  const plan = await connection.sendRequest('workspace/willRenameFiles', { files: [{ oldUri: shared, newUri: uri('shared/model.thrift') }] });
  const rewritten = TextDocument.applyEdits(TextDocument.create(api, 'thrift', 1, source), plan.changes[api]);
  assert.equal(rewritten, source.replaceAll('types.thrift', 'model.thrift').replaceAll('types.Payload', 'model.Payload').replaceAll('types.COUNT', 'model.COUNT'));

  const edited = `include "other/types.thrift"\n${source}`;
  await connection.sendNotification('textDocument/didChange', { textDocument: { uri: api, version: 2 }, contentChanges: [{ text: edited }] });
  assert.deepEqual(await codes(2), ['ambiguous-include-prefix', 'ambiguous-include-prefix']);
  assert.deepEqual(await definition(connection, api, edited, 'types.Payload', 'types.'.length), []);

  await symlink(join(root, 'shared'), join(root, 'linked'), 'dir');
  const alias = source.replace('include "./shared/types.thrift"', 'include "linked/types.thrift"');
  await connection.sendNotification('textDocument/didChange', { textDocument: { uri: api, version: 3 }, contentChanges: [{ text: alias }] });
  assert.deepEqual(await codes(3), ['redundant-include', 'redundant-include', 'redundant-include']);
  assertTarget(await definition(connection, api, alias, 'types.Payload', 'types.'.length), shared, types, 'Payload');
  assert.equal((await definition(connection, api, alias, 'linked/types.thrift', 8))[0].targetUri, uri('linked/types.thrift'));

  await symlink(join(root, 'shared/types.thrift'), join(root, 'other/model.thrift'), 'file');
  // Both includes use the model prefix and point to one file, with different
  // lexical parent directories for its own include of base.thrift.
  const moved = 'include "shared/model.thrift"\ninclude "other/model.thrift"\nstruct Api { 1: model.Payload data }';
  await symlink(join(root, 'shared/types.thrift'), join(root, 'shared/model.thrift'), 'file');
  await connection.sendNotification('textDocument/didChange', { textDocument: { uri: api, version: 4 }, contentChanges: [{ text: moved }] });
  assert.deepEqual(await codes(4), ['ambiguous-include-prefix', 'ambiguous-include-prefix']);

  await symlink(join(root, 'shared'), join(root, 'other/linked'), 'dir');
  const transitive = 'include "shared/types.thrift"\ninclude "other/linked/types.thrift"\nstruct Api { 1: types.Payload data }';
  await connection.sendNotification('textDocument/didChange', { textDocument: { uri: api, version: 5 }, contentChanges: [{ text: transitive }] });
  assert.deepEqual(await codes(5), ['ambiguous-include-prefix', 'ambiguous-include-prefix']);
  const warning = Promise.withResolvers();
  connection.onNotification('window/showMessage', ({ message }) => warning.resolve(message));
  assert.equal(await connection.sendRequest('workspace/willRenameFiles', {
    files: [{ oldUri: shared, newUri: uri('shared/renamed.thrift') }],
  }), null);
  assert.match(await warning.promise, /relative include context/);
});

test('LSP shares unsaved IDL and rename edits across equivalent symlink paths', { timeout: 15000 }, async (t) => {
  const model = 'struct Payload {}';
  const direct = 'include "models/model.thrift"\nstruct Direct { 1: model.Payload item }';
  const linked = 'include "models/linked.thrift"\nstruct Linked { 1: linked.Payload item }';
  const annotations = 'include "models/model.thrift"\ninclude "models/linked.thrift"\n@model.Payload @linked.Payload struct Annotated {}';
  const root = await fixture(t, {
    'models/model.thrift': model, 'direct.thrift': direct, 'linked.thrift': linked, 'annotations.thrift': annotations,
  });
  await symlink(join(root, 'models/model.thrift'), join(root, 'models/linked.thrift'), 'file');
  const uri = (path) => pathToFileURL(join(root, path)).href;
  const target = uri('models/model.thrift');
  const targetAlias = uri('models/linked.thrift');
  const directUri = uri('direct.thrift');
  const linkedUri = uri('linked.thrift');
  const { connection, diagnostics, nextDiagnostics } = await startServer(t, {
    rootUri: pathToFileURL(root).href, initializationOptions: { workspaceFileEvents: true },
  });
  await open(connection, target, model);
  await open(connection, directUri, direct);
  const symbols = () => connection.sendRequest('workspace/symbol', { query: 'Payload' });
  assert.deepEqual((await symbols()).map(({ location }) => location.uri), [target]);
  const query = (uri, source, name) => ({ textDocument: { uri }, position: position(source, name) });
  const references = async (point) =>
    (await connection.sendRequest('textDocument/references', { ...point, context: { includeDeclaration: false } })).map(({ uri }) => uri).sort();
  const annotationUri = uri('annotations.thrift');
  const referencing = [annotationUri, annotationUri, directUri, linkedUri];
  assert.deepEqual(await references(query(target, model, 'Payload')), referencing);
  assert.deepEqual(await references(query(directUri, direct, 'models/model.thrift')), referencing);
  await open(connection, linkedUri, linked);
  assertTarget(await definition(connection, linkedUri, linked, 'Payload'), target, model, 'Payload');
  const rename = () => connection.sendRequest('textDocument/rename', {
    ...query(linkedUri, linked, 'Payload'), newName: 'Renamed',
  });
  const { changes } = await rename();
  assert.deepEqual(Object.keys(changes).sort(), [directUri, linkedUri, target, uri('annotations.thrift')].sort());
  assert.equal(changes[target][0].newText, 'Renamed');
  assert.deepEqual((await diagnostics((item) => item.uri === linkedUri)).diagnostics, []);
  await symlink(join(root, 'linked.thrift'), join(root, 'linked-copy.thrift'), 'file');
  const moved = await connection.sendRequest('workspace/willRenameFiles', {
    files: [{ oldUri: target, newUri: uri('models/renamed.thrift') }],
  });
  assert.equal(moved.changes[uri('linked-copy.thrift')], undefined);
  for (const [consumer, source, prefix] of [[linkedUri, linked, 'linked'], [directUri, direct, 'model']]) {
    assert.equal(TextDocument.applyEdits(TextDocument.create(consumer, 'thrift', 1, source), moved.changes[consumer]),
      source.replace(prefix + '.thrift', 'renamed.thrift').replace(prefix + '.Payload', 'renamed.Payload'));
  }
  await open(connection, uri('annotations.thrift'), annotations);
  assert.deepEqual((await diagnostics((item) => item.uri === uri('annotations.thrift'))).diagnostics.map(({ code }) => code), ['duplicate-annotation']);
  const refreshed = nextDiagnostics((item) => item.uri === linkedUri && item.diagnostics.some(({ code }) => code === 'unresolved-type'));
  await connection.sendNotification('textDocument/didChange', {
    textDocument: { uri: target, version: 2 }, contentChanges: [{ text: 'struct Unsaved {}' }],
  });
  const { diagnostics: [missing] } = await refreshed;
  assert.deepEqual(await symbols(), []);
  assert.deepEqual(await definition(connection, linkedUri, linked, 'Payload'), []);
  assert.equal((await definition(connection, linkedUri, linked, 'linked.Payload'))[0].targetUri, targetAlias);
  const actions = await connection.sendRequest('textDocument/codeAction', {
    textDocument: { uri: linkedUri }, range: missing.range, context: { diagnostics: [missing] },
  });
  const create = actions.find(({ title }) => title === "Create struct 'Payload'");
  assert.deepEqual(Object.keys(create.edit.changes), [target]);
  await open(connection, targetAlias, model);
  assertTarget(await definition(connection, linkedUri, linked, 'Payload'), targetAlias, model, 'Payload');
  await assert.rejects(rename(), /different contents or include resolution/);
});

test('LSP points ambiguous include prefixes at their paths instead of at their uses', { timeout: 15000 }, async (t) => {
  const lines = [
    'include "a/common.thrift"',
    '/* 中文 😀 */ include "b/common.thrift"',
    'include "a/common.thrift"',
    'include "typed/common.special.thrift"',
    'include "absent/missing.thrift"',
    'include "a/unused.thrift"',
    'include "b/unused.thrift"',
    'cpp_include "native/common.h"',
    'struct Api {',
    '  1: common.User ambiguous,',
    '  2: common.special.User specific,',
    '  3: common.special.Unknown unknown,',
    '  4: missing.User missing,',
    '}',
    'service Remote extends common.Parent {}',
    'const i32 TOTAL = common.COUNT',
  ];
  const source = lines.join('\r\n');
  const common = 'struct User {} service Parent {} const i32 COUNT = 1';
  const root = await fixture(t, {
    'api.thrift': source, 'a/common.thrift': common, 'b/common.thrift': common,
    'typed/common.special.thrift': 'struct User {}', 'a/unused.thrift': '', 'b/unused.thrift': '',
  });
  const uri = pathToFileURL(join(root, 'api.thrift')).href;
  const { connection, diagnostics } = await startServer(t, {
    capabilities: { textDocument: { publishDiagnostics: { relatedInformation: true } } },
  });
  const result = async (version) => (await diagnostics((event) => event.uri === uri && event.version === version)).diagnostics;
  await open(connection, uri, source);
  const marked = (range) => lines[range.start.line].slice(range.start.character, range.end.character);
  const found = await result(1);
  assert.deepEqual(found.map(({ code, range, relatedInformation }) => [code, marked(range), relatedInformation?.map(({ location }) => {
    assert.equal(location.uri, uri);
    return marked(location.range);
  })]), [
    ['unresolved-include', 'absent/missing.thrift', undefined],
    ['ambiguous-include-prefix', 'a/common.thrift', ['b/common.thrift']],
    ['ambiguous-include-prefix', 'b/common.thrift', ['a/common.thrift']],
    ['ambiguous-include-prefix', 'a/unused.thrift', ['b/unused.thrift']],
    ['ambiguous-include-prefix', 'b/unused.thrift', ['a/unused.thrift']],
    ['unresolved-type', 'common.special.Unknown', undefined],
  ]);
  assert.deepEqual(await definition(connection, uri, source, 'common.User', 'common.'.length), []);
  const edited = lines.filter((_, line) => line !== 1 && line !== 6).join('\r\n');
  await connection.sendNotification('textDocument/didChange', {
    textDocument: { uri, version: 2 }, contentChanges: [{ text: edited }],
  });
  assert.deepEqual((await result(2)).map(({ code }) => code), ['redundant-include', 'unresolved-include', 'unresolved-type', 'unused-include']);
  assert.equal((await definition(connection, uri, edited, 'common.User', 'common.'.length))[0].uri,
    pathToFileURL(join(root, 'a/common.thrift')).href);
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
  const shared = 'struct Payload {}';
  const alternative = '// Other include root.\nstruct Payload {}';
  const root = await fixture(t, { 'workspace/src/api.thrift': source, 'shared/types.thrift': shared, 'other/types.thrift': alternative });
  const workspace = pathToFileURL(join(root, 'workspace')).href;
  const sharedRoot = pathToFileURL(join(root, 'shared')).href;
  const uri = pathToFileURL(join(root, 'workspace/src/api.thrift')).href;
  let paths = [];
  const { connection, diagnostics, nextDiagnostics } = await startServer(t, {
    workspaceFolders: [{ uri: workspace, name: 'workspace' }, { uri: sharedRoot, name: 'shared' }],
    capabilities: { workspace: { configuration: true }, textDocument: { definition: { linkSupport: true } } },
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
  assertTarget(await definition(connection, uri, source, 'types.Payload', 'types.'.length), pathToFileURL(join(root, 'shared/types.thrift')).href, shared, 'Payload');
  paths = [join(root, 'other')];
  assertTarget(await definition(connection, uri, source, 'types.Payload', 'types.'.length), pathToFileURL(join(root, 'other/types.thrift')).href, alternative, 'Payload');
});

test('LSP validates structured annotation types and transitive scopes', { timeout: 15000 }, async (t) => {
  const scope = [
    'struct Struct {}', 'struct Field {}', 'struct Transitive {}',
    '@Struct @Field @Transitive struct Definition {}',
    '@Definition struct Anywhere { 1: string value }',
    '@Struct struct StructOnly {}',
    'enum NotAnnotation { VALUE }',
  ].join('\n');
  const source = [
    'include "scope.thrift"',
    '@scope.Missing struct MissingTarget {}',
    '@scope.NotAnnotation struct WrongType {}',
    '@scope.Anywhere struct Good {}',
    'struct Holder {',
    '  @scope.StructOnly 1: string wrong,',
    '  @scope.Anywhere 2: string good,',
    '}',
  ].join('\n');
  const root = await fixture(t, { 'api.thrift': source, 'scope.thrift': scope });
  const uri = pathToFileURL(join(root, 'api.thrift')).href;
  const scopeUri = pathToFileURL(join(root, 'scope.thrift')).href;
  const { connection, diagnostics } = await startServer(t);
  await open(connection, uri, source);
  const found = (await diagnostics((item) => item.uri === uri && item.version === 1)).diagnostics;
  assert.deepEqual(found.map(({ code }) => code), ['unresolved-annotation', 'invalid-annotation-type', 'invalid-annotation-scope']);
  assert.ok(found[2].message.includes('allowed scopes: Struct'));
  const fixes = await connection.sendRequest('textDocument/codeAction', {
    textDocument: { uri }, range: found[0].range, context: { diagnostics: [found[0]], only: ['quickfix'] },
  });
  const create = fixes.find(({ title }) => title === "Create struct 'Missing'");
  assert.ok(create);
  assert.ok(create.edit.changes[scopeUri][0].newText.includes('struct Missing {}'));
});

test('LSP filters local and auto-imported annotations by the application scope', { timeout: 15000 }, async (t) => {
  const source = [
    'package "example.dev/api"',
    'include "scope.thrift"',
    '@scope.Struct struct MarkStruct {}',
    '@scope.Field struct MarkField {}',
    'struct Holder { @Mark 1: string field }',
    '@Mark struct TopLevel {}',
    '@MarkFeld struct Misspelling {}',
    '@MarkStruc struct ValidCandidate {}',
    '@MarkExternalField struct ExternalWrong {}',
  ].join('\n');
  const annotations = [
    'package "example.dev/annotations"',
    'include "scope.thrift"',
    '@scope.Struct struct MarkExternalStruct {}',
    '@scope.Field struct MarkExternalField {}',
  ].join('\n');
  const root = await fixture(t, {
    'api.thrift': source,
    'external.thrift': annotations,
    'scope.thrift': 'package "facebook.com/thrift/annotation"\nstruct Field {}\nstruct Struct {}',
  });
  const uri = pathToFileURL(join(root, 'api.thrift')).href;
  const { connection, diagnostics } = await startServer(t, {
    rootUri: pathToFileURL(root).href,
    capabilities: { workspace: { configuration: true } },
  }, ({ items }) => items.map(() => ({ dialect: 'fbthrift' })));
  await open(connection, uri, source);
  const labels = async (needle, shift) => (await completion(connection, uri, source, needle, shift)).map(({ label }) => label).sort();
  assert.deepEqual(await labels('@Mark 1:', 5), ['MarkField', 'external.MarkExternalField']);
  assert.deepEqual(await labels('@Mark struct', 5), ['MarkStruct', 'external.MarkExternalStruct']);
  const document = TextDocument.create(uri, 'thrift', 1, source);
  const listed = (await diagnostics((item) => item.uri === uri)).diagnostics;
  for (const [name, expected] of [
    ['MarkFeld', ["Create struct 'MarkFeld'"]],
    ['MarkStruc', ["Change to 'MarkStruct'", "Create struct 'MarkStruc'"]],
    ['MarkExternalField', ["Create struct 'MarkExternalField'"]],
  ]) {
    const diagnostic = listed.find(({ code, range }) => code === 'unresolved-annotation' && document.getText(range) === name);
    const actions = await connection.sendRequest('textDocument/codeAction', {
      textDocument: { uri }, range: diagnostic.range, context: { diagnostics: [diagnostic] },
    });
    assert.deepEqual(actions.map(({ title }) => title), expected);
  }
});

test('LSP validates unopened workspace files on demand', { timeout: 15000 }, async (t) => {
  const root = await fixture(t, {
    'good.thrift': 'struct Good {}',
    'nested/bad.thrift': 'struct Bad { 1: Missing value }',
  });
  const bad = pathToFileURL(join(root, 'nested/bad.thrift')).href;
  const { connection, diagnostics } = await startServer(t, {
    workspaceFolders: [{ uri: pathToFileURL(root).href, name: 'workspace' }],
  });
  const result = await connection.sendRequest('moonbitThrift/validateWorkspace', {});
  assert.equal(result.files, 2);
  assert.equal(result.diagnostics, 1);
  const published = await diagnostics((item) => item.uri === bad && item.version === undefined);
  assert.deepEqual(published.diagnostics.map(({ code }) => code), ['unresolved-type']);

  const added = pathToFileURL(join(root, 'added.thrift')).href;
  await writeFile(join(root, 'added.thrift'), 'struct Added { 1: Missing value }');
  await connection.sendNotification('workspace/didChangeWatchedFiles', { changes: [{ uri: added, type: 1 }] });
  const addedDiagnostics = await diagnostics((item) => item.uri === added && item.version === undefined);
  assert.deepEqual(addedDiagnostics.diagnostics.map(({ code }) => code), ['unresolved-type']);
});

test('LSP supports modern interactions performs and streaming returns', { timeout: 15000 }, async (t) => {
  const source = [
    'package "example.dev/chat"',
    'exception Failure {}',
    'struct Message {}',
    'interaction Chat { readonly stream<Message throws (1: Failure issue)> follow() }',
    'service Api {',
    '  performs Chat;',
    '  void Chat()',
    '  readonly Message, sink<Message, Message>, stream<Message> sync()',
    '  idempotent sink<Message throws (1: Failure sending), Message throws (1: Failure finishing)> publish() throws (1: Failure opening)',
    '}',
    'service Invalid { performs Message; }',
    'service LocalFactory { performs Chat; void createChat() }',
    'service FactoryBase { performs Chat; }',
    'service FactoryChild extends FactoryBase { void createChat() }',
  ].join('\n');
  const uri = 'untitled:modern-thrift';
  const { connection, diagnostics } = await startServer(t);
  await open(connection, uri, source);
  const found = (await diagnostics((item) => item.uri === uri && item.version === 1)).diagnostics;
  const doc = TextDocument.create(uri, 'thrift', 1, source);
  assert.deepEqual(found.map(({ code, range }) => [code, doc.getText(range)]), [
    ['duplicate-method-name', 'createChat'], ['invalid-performs-type', 'Message'], ['duplicate-inherited-method-name', 'createChat'],
  ]);
  const symbols = await connection.sendRequest('textDocument/documentSymbol', { textDocument: { uri } });
  assert.deepEqual(symbols.map(({ name }) => name), [
    'example.dev/chat', 'Failure', 'Message', 'Chat', 'Api', 'Invalid', 'LocalFactory', 'FactoryBase', 'FactoryChild',
  ]);
  assert.equal(symbols[3].children[0].detail, 'stream<Message>');
  assert.equal(symbols[4].children[0].kind, 24);
  assert.match((await hover(connection, uri, source, 'follow()')).contents.value,
    /readonly stream<Message throws \(1: Failure issue\)> follow\(\)/);
  assert.match((await hover(connection, uri, source, 'publish()')).contents.value,
    /idempotent sink<Message throws \(1: Failure sending\), Message throws \(1: Failure finishing\)> publish\(\) throws \(Failure opening\)/);
  assertTarget(await definition(connection, uri, source, 'Chat;'), uri, source, 'Chat');
  const items = await completion(connection, uri, source, 'Chat;', 2);
  assert.ok(items.some(({ label }) => label === 'Chat'));
  const lenses = await connection.sendRequest('textDocument/codeLens', { textDocument: { uri } });
  const resolved = await connection.sendRequest('codeLens/resolve', lenses[0]);
  assert.equal(resolved.command, undefined);
});

test('LSP diagnoses and organizes redundant includes conservatively', { timeout: 15000 }, async (t) => {
  const source = 'include "z.thrift"\ninclude "./z.thrift"\ninclude "a.thrift"\nstruct Use { 1: z.Z value }\n';
  const root = await fixture(t, {
    'api.thrift': source, 'z.thrift': 'struct Z {}', 'a.thrift': 'struct A {}', 'State.thrift': 'const i32 READY = 2',
  });
  const uri = pathToFileURL(join(root, 'api.thrift')).href;
  let dialect = 'compatible';
  const { connection, diagnostics } = await startServer(t, {
    capabilities: { workspace: { configuration: true, workspaceEdit: { documentChanges: true } } },
  },
    ({ items }) => items.map(({ section }) => section === 'moonbitThrift.organizeIncludes.onSave' ? true : { dialect }));
  await open(connection, uri, source);
  const found = (await diagnostics((item) => item.uri === uri && item.version === 1)).diagnostics;
  assert.deepEqual(found.map(({ code }) => code), ['redundant-include', 'unused-include']);
  const fixes = (items) => connection.sendRequest('textDocument/codeAction', {
    textDocument: { uri }, range: items[0].range, context: { diagnostics: items, only: ['quickfix'] },
  });
  const [fix] = await fixes(found);
  assert.equal(fix.title, 'Remove redundant include');
  const document = TextDocument.create(uri, 'thrift', 1, source);
  const [change] = fix.edit.documentChanges;
  assert.deepEqual(change.textDocument, { uri, version: 1 });
  assert.ok(!TextDocument.applyEdits(document, change.edits).includes('./z.thrift'));
  const edits = await connection.sendRequest('moonbitThrift/organizeIncludes', { uri });
  assert.equal(TextDocument.applyEdits(document, edits),
    'include "z.thrift"\nstruct Use { 1: z.Z value }\n');
  const nowUsed = source.replace('z.Z value', 'z.Z value, 2: a.A second');
  await connection.sendNotification('textDocument/didChange', { textDocument: { uri, version: 2 }, contentChanges: [{ text: nowUsed }] });
  assert.deepEqual(await fixes([found[1]]), []);
  const preserve = [
    'include "a.thrift" // The "default" import.',
    '// Keep the following import.',
    'include "z.thrift"',
    'struct Other {}',
  ].join('\n');
  const organize = () => connection.sendRequest('moonbitThrift/organizeIncludes', { uri });
  const organizeOnSave = () => connection.sendRequest('textDocument/willSaveWaitUntil', { textDocument: { uri }, reason: 1 });
  for (const [index, text] of [preserve, 'include "z.thrift"\nstruct Use { 1: z. }'].entries()) {
    const version = index + 3;
    await connection.sendNotification('textDocument/didChange', { textDocument: { uri, version }, contentChanges: [{ text }] });
    assert.deepEqual(await organize(), []);
    assert.deepEqual(await organizeOnSave(), []);
    if (index === 1) {
      const report = await diagnostics((item) => item.uri === uri && item.version === version);
      assert.ok(report.diagnostics.some(({ code }) => code === 'expected-identifier'));
      assert.ok(!report.diagnostics.some(({ code }) => code === 'unused-include'));
    }
  }
  const shadowed = 'include "State.thrift"\nenum State { READY = 1 }\nconst i32 LOCAL = State.READY';
  await connection.sendNotification('textDocument/didChange', { textDocument: { uri, version: 5 }, contentChanges: [{ text: shadowed }] });
  assert.deepEqual((await diagnostics((item) => item.version === 5 && item.uri === uri)).diagnostics.map(({ code }) => code), ['unused-include']);
  for (const organizeIncludes of [organize, organizeOnSave]) {
    assert.equal(TextDocument.applyEdits(TextDocument.create(uri, 'thrift', 5, shadowed), await organizeIncludes()),
      shadowed.slice(shadowed.indexOf('\n') + 1));
  }
  const annotated = '@Keep\ninclude "a.thrift"\nstruct Keep {}';
  await connection.sendNotification('textDocument/didChange', { textDocument: { uri, version: 6 }, contentChanges: [{ text: annotated }] });
  const report = await diagnostics((item) => item.uri === uri && item.version === 6);
  assert.deepEqual(report.diagnostics.map(({ code }) => code), ['unused-include']);
  assert.deepEqual(await organize(), []);
  assert.deepEqual(await organizeOnSave(), []);
  assert.deepEqual(await fixes(report.diagnostics), []);

  dialect = 'fbthrift';
  const invalid = 'include "a.thrift"\npackage "example.com/api"\nconst i32 PORT = 0o10';
  await connection.sendNotification('textDocument/didChange', { textDocument: { uri, version: 7 }, contentChanges: [{ text: invalid }] });
  const strict = await diagnostics((item) => item.uri === uri && item.version === 7);
  assert.deepEqual(strict.diagnostics.map(({ code }) => code), ['invalid-number']);
  const organizeAction = () => connection.sendRequest('textDocument/codeAction', {
    textDocument: { uri }, range: strict.diagnostics[0].range, context: { diagnostics: [], only: ['source.organizeImports'] },
  });
  assert.deepEqual(await Promise.all([organize(), organizeOnSave(), organizeAction()]), [[], [], []]);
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

test('LSP definitions and hover share the latest included file or open buffer', { timeout: 15000 }, async (t) => {
  const source = 'include "types.thrift" service Api { types.Resp execute() }';
  const disk = 'struct Resp {}';
  const root = await fixture(t, { 'service.thrift': source, 'types.thrift': disk });
  const uri = pathToFileURL(join(root, 'service.thrift')).href;
  const targetPath = join(root, 'types.thrift');
  const targetUri = pathToFileURL(targetPath).href;
  const { connection } = await startServer(t);
  await open(connection, uri, source);
  assertTarget(await definition(connection, uri, source, 'types.Resp', 'types.'.length), targetUri, disk, 'Resp');
  const changed = '// changed on disk\n// Still attached to the declaration.\nstruct Resp {}';
  await writeFile(targetPath, changed);
  assertTarget(await definition(connection, uri, source, 'types.Resp', 'types.'.length), targetUri, changed, 'Resp');
  assert.ok((await hover(connection, uri, source, 'types.Resp')).contents.value.includes('changed on disk'));
  const unsaved = '// unsaved\nstruct Resp {}';
  await open(connection, targetUri, unsaved);
  assertTarget(await definition(connection, uri, source, 'types.Resp', 'types.'.length), targetUri, unsaved, 'Resp');
  assert.ok((await hover(connection, uri, source, 'types.Resp')).contents.value.includes('unsaved'));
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

test('LSP type definition follows typedef chains without changing ordinary definition', { timeout: 15000 }, async (t) => {
  const source = [
    'include "layers/alias.thrift"',
    'include "model.thrift"',
    'struct Local {}',
    'typedef Local LocalAlias',
    'typedef i32 Id',
    'typedef list<Local> Batch',
    'typedef LoopB LoopA',
    'typedef LoopA LoopB',
    'typedef Missing Broken',
    'struct Holder {',
    '  /* 中文 😀 */ 1: alias /* prefix gap */ . PublicRequest request,',
    '  2: alias.PublicMode mode,',
    '  3: LocalAlias local, 4: Id id, 5: Batch items, 6: LoopA loop, 7: Broken broken,',
    '}',
    'exception Failure {}',
    'service Api { void execute(1: alias.PublicRequest input) throws (1: Failure issue) }',
    'const Holder SAMPLE = {"request": {}, mode: ACTIVE}',
    'const map<string, Local> PLAIN = {"request": {}}',
    'const alias.PublicMode MODE_KEY = ACTIVE',
    'const model.Mode QUALIFIED = model.Mode.ACTIVE',
    'const map<alias.PublicMode, string> BY_MODE = { MODE_KEY: "ok" }',
    'const alias.PublicRequest DEFAULT = {}',
    'const alias.PublicRequest COPY = DEFAULT',
    'const alias.PublicRequest IMPORTED_COPY = alias.DEFAULT',
    'service Factory { alias.PublicRequest make() }',
    'senum Flavor { "vanilla" }',
  ].join('\r\n');
  const alias = 'include "../model.thrift"\ntypedef model.Inner PublicRequest\ntypedef model.Mode PublicMode\nconst PublicRequest DEFAULT = {}';
  const model = 'struct Request {}\nstruct Replacement {}\nenum Mode { ACTIVE }\ntypedef Request Inner';
  const root = await fixture(t, { 'api.thrift': source, 'layers/alias.thrift': alias, 'model.thrift': model });
  const toUri = (path) => pathToFileURL(join(root, path)).href;
  const uri = toUri('api.thrift');
  const modelUri = toUri('model.thrift');
  const { connection, capabilities } = await startServer(t, {
    capabilities: { textDocument: { definition: { linkSupport: true }, typeDefinition: { linkSupport: true } } },
  });
  assert.equal(capabilities.typeDefinitionProvider, true);
  await open(connection, uri, source);
  const typeDefinition = (needle, shift = 0) => {
    const point = position(source, needle);
    return connection.sendRequest('textDocument/typeDefinition', {
      textDocument: { uri }, position: { ...point, character: point.character + shift },
    });
  };
  assertTarget(await definition(connection, uri, source, 'PublicRequest'), toUri('layers/alias.thrift'), alias, 'PublicRequest');
  const request = await typeDefinition('PublicRequest');
  assertTarget(request, modelUri, model, 'Request');
  const start = position(source, 'PublicRequest');
  assert.deepEqual(request[0].originSelectionRange, { start, end: { ...start, character: start.character + 'PublicRequest'.length } });
  assertTarget(await typeDefinition('PublicMode'), modelUri, model, 'Mode');
  assertTarget(await typeDefinition('LocalAlias local'), uri, source, 'Local');
  assertTarget(await typeDefinition('LocalAlias\r\n'), uri, source, 'Local');
  for (const [needle, name, shift = 0] of [['request,', 'request'], ['input)', 'input'], ['"request": {},', 'request', 1]]) {
    const result = await typeDefinition(needle, shift);
    assertTarget(result, modelUri, model, 'Request');
    const point = position(source, needle);
    const start = { ...point, character: point.character + shift };
    assert.deepEqual(result[0].originSelectionRange, { start, end: { ...start, character: start.character + name.length } });
  }
  assertTarget(await typeDefinition('mode: ACTIVE'), modelUri, model, 'Mode');
  assertTarget(await typeDefinition('MODE_KEY = ACTIVE', 'MODE_KEY = '.length), modelUri, model, 'Mode');
  const qualified = await typeDefinition('model.Mode.ACTIVE', 'model.Mode.'.length);
  assertTarget(qualified, modelUri, model, 'Mode');
  const qualifier = position(source, 'model.Mode.ACTIVE');
  const member = { ...qualifier, character: qualifier.character + 'model.Mode.'.length };
  assert.deepEqual(qualified[0].originSelectionRange, {
    start: member, end: { ...member, character: member.character + 'ACTIVE'.length },
  });
  const onMember = position(model, 'ACTIVE');
  await open(connection, modelUri, model);
  assertTarget(await connection.sendRequest('textDocument/typeDefinition', {
    textDocument: { uri: modelUri }, position: onMember,
  }), modelUri, model, 'Mode');
  assertTarget(await typeDefinition('MODE_KEY:'), modelUri, model, 'Mode');
  assertTarget(await typeDefinition('issue)'), uri, source, 'Failure');
  assertTarget(await typeDefinition('DEFAULT ='), modelUri, model, 'Request');
  assertTarget(await definition(connection, uri, source, 'COPY = DEFAULT', 'COPY = '.length), uri, source, 'DEFAULT');
  assertTarget(await typeDefinition('COPY = DEFAULT', 'COPY = '.length), modelUri, model, 'Request');
  assertTarget(await typeDefinition('alias.DEFAULT', 'alias.'.length), modelUri, model, 'Request');
  const [prefix] = await typeDefinition('alias.DEFAULT');
  assert.equal(prefix.targetUri, toUri('layers/alias.thrift'));
  assert.deepEqual(prefix.targetSelectionRange.start, { line: 0, character: 0 });
  assertTarget(await typeDefinition('make()'), modelUri, model, 'Request');
  assertTarget(await typeDefinition('"vanilla"', 1), uri, source, 'Flavor');
  assert.deepEqual(await typeDefinition('execute('), []);
  assert.deepEqual(await typeDefinition('PLAIN ='), []);
  assertTarget(await definition(connection, uri, source, '"request": {},', 1), uri, source, 'request');
  for (const needle of ['alias /* prefix gap', 'prefix gap', 'i32 Id', 'Id id', 'id, 5', 'items,', 'loop,', 'broken,', '"request": {}}']) {
    assert.deepEqual(await typeDefinition(needle), []);
  }
  const edited = model.replace('typedef Request Inner', 'typedef Replacement Inner');
  await connection.sendNotification('textDocument/didChange', {
    textDocument: { uri: modelUri, version: 2 }, contentChanges: [{ text: edited }],
  });
  assertTarget(await typeDefinition('input)'), modelUri, edited, 'Replacement');
  assertTarget(await typeDefinition('DEFAULT ='), modelUri, edited, 'Replacement');
  assertTarget(await typeDefinition('make()'), modelUri, edited, 'Replacement');
});

test('LSP supports flat document symbols and definitions without location links', { timeout: 15000 }, async (t) => {
  const source = 'struct Req {} include "missing.thrift" service Api { void execute(1: Req req, 2: missing.Resp resp, 3: other.Req other, 4: string text) }';
  const root = await fixture(t, { 'service.thrift': source });
  const uri = pathToFileURL(join(root, 'service.thrift')).href;
  const { connection } = await startServer(t, { capabilities: {} });
  await open(connection, uri, source);
  const result = await definition(connection, uri, source, 'Req req');
  assert.deepEqual(result, [{ uri, range: { start: { line: 0, character: 7 }, end: { line: 0, character: 10 } } }]);
  assert.deepEqual(await connection.sendRequest('textDocument/typeDefinition', { textDocument: { uri }, position: position(source, 'Req req') }), result);
  for (const needle of ['missing.thrift', 'missing.Resp', 'other.Req', 'string text']) assert.deepEqual(await definition(connection, uri, source, needle), []);
  const document = TextDocument.create(uri, 'thrift', 1, source);
  const symbols = await connection.sendRequest('textDocument/documentSymbol', { textDocument: { uri } });
  assert.deepEqual(symbols.filter(({ name }) => ['Req', 'execute', 'req'].includes(name)).map(({ name, containerName, location }) =>
    [name, containerName, location?.uri, location && document.getText(location.range)]), [
    ['Req', undefined, uri, 'Req'], ['execute', 'Api', uri, 'execute'], ['req', 'execute', uri, 'req'],
  ]);
});

test('LSP hover displays documentation and RPC signatures', { timeout: 15000 }, async (t) => {
  const source = [
    '/**',
    ' * Payload documentation 😀.',
    ' *',
    ' * Additional details.',
    ' */',
    'struct Req {',
    ' // Display name.',
    ' string name',
    '}',
    'struct Resp {}',
    'exception Failure {}',
    'service Api {',
    ' // Run the request.',
    ' Resp execute(1: Req req, 2: list<i32> ids) throws (1: Failure issue)',
    ' oneway void ping()',
    '}',
  ].join('\r\n');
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
  const method = await hover(connection, uri, source, 'execute(');
  assert.equal(method.contents.value, '```thrift\nResp execute(Req req, list<i32> ids) throws (Failure issue)\n```\n\nRun the request.');
  assert.equal((await hover(connection, uri, source, 'ping()')).contents.value, '```thrift\noneway void ping()\n```');
  assert.equal(await hover(connection, uri, source, 'Payload documentation'), null);
  assert.equal(await hover(connection, uri, source, 'string name'), null);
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

test('LSP applies strict fbthrift diagnostics without changing the compatible default', { timeout: 15000 }, async (t) => {
  const source = [
    'package "example.dev/api"',
    'exception Failure {}',
    'interaction Chat { performs Chat; Chat nested() }',
    'struct Fields { 0: i32 zero, -33: i32 reserved, i32 implicit }',
    'service Api {',
    '  Failure failed()',
    '  stream<i32>, sink<i32> wrongOrder()',
    '  sink<i32> missingFinal()',
    '  i32, sink<i32, i32>, stream<i32> bidirectional()',
    '  i32, sink<i32>, stream<i32> validBidirectional()',
    '  Chat, void start()',
    '  Chat, i32 startWithId()',
    '  Chat, Fields, stream<i32> startWithStream()',
    '  void, stream<i32> invalidInitialResponse()',
    '  void call(1: i32 value) throws (1: optional Failure issue)',
    '}',
    'enum State { READY = 1; LARGE = 16777217 }',
    'const State UNKNOWN = 17',
    'const State KNOWN = 1',
    'const float LOSSY_ENUM = State.LARGE',
    'const State ENUM_VALUE = State.LARGE',
    'const float LOSSY_ENUM_REFERENCE = ENUM_VALUE',
    'union Choice { 1: i32 number, 2: string label }',
    'const Choice MULTIPLE = {"number": 1, "label": "two"}',
    'const i32 BOOL_AS_INT = true',
    'const bool NUMBER_AS_BOOL = 0',
    'const float LOSSY_FLOAT = 16777217',
    'const float EXACT_FLOAT = 16777216',
    'const double LOSSY_DOUBLE = 9007199254740993',
    'const double EXACT_DOUBLE = 9007199254740992',
    'const i64 INTEGER = 16777217',
    'const float LOSSY_REFERENCE = INTEGER',
    'const list<i32> EMPTY_LIST = {}',
    'const set<i32> EMPTY_SET = {}',
    'const map<i32, string> EMPTY_MAP = []',
    'const list<i32> NONEMPTY_LIST = {1: 1}',
  ].join('\n');
  const compatibleUri = 'untitled:dialect-compatible';
  const compatible = await startServer(t);
  await open(compatible.connection, compatibleUri, source);
  assert.deepEqual((await compatible.diagnostics((item) => item.uri === compatibleUri)).diagnostics
    .map(({ code, severity }) => [code, severity]), [
    ['union-multiple-members', 2], ...Array.from({ length: 4 }, () => ['value-type-mismatch', 1]),
  ]);

  const uri = 'untitled:dialect-fbthrift';
  const strict = await startServer(t, { capabilities: { workspace: { configuration: true } } },
    ({ items }) => items.map(() => ({ dialect: 'fbthrift' })));
  const strictSource = source.replace('Chat nested()', 'Chat nested(); void run() throws (1: Missing cause)')
    .replace('  Failure failed()', '  Failure failed()\n  Fields, i32 invalidFactory()\n  Chat, void, stream<i32> invalidFactoryVoid()');
  await open(strict.connection, uri, strictSource);
  const found = (await strict.diagnostics((item) => item.uri === uri)).diagnostics;
  const codes = found.map(({ code }) => code);
  for (const code of ['invalid-field-id', 'reserved-field-id', 'missing-field-id', 'exception-return-type',
    'nested-interaction-return', 'performs-in-interaction', 'invalid-streaming-order', 'invalid-sink-final-response',
    'invalid-void-initial-response', 'invalid-interaction-factory', 'throws-field-qualifier']) {
    assert.ok(codes.includes(code), `Missing ${code}: ${codes.join(', ')}`);
  }
  const fixesFor = (code) => {
    const diagnostic = found.find((item) => item.code === code);
    return strict.connection.sendRequest('textDocument/codeAction', {
      textDocument: { uri }, range: diagnostic.range, context: { diagnostics: [diagnostic], only: ['quickfix'] },
    });
  };
  const document = TextDocument.create(uri, 'thrift', 1, strictSource);
  assert.deepEqual(found.filter(({ code }) => ['unknown-enum-value', 'union-multiple-members'].includes(code))
    .map(({ code, severity, range }) => [code, severity, document.getText(range)]), [
    ['unknown-enum-value', 2, '17'], ['union-multiple-members', 1, '"label"'],
  ]);
  assert.deepEqual(found.filter(({ code }) => ['value-type-mismatch', 'lossy-integer-conversion', 'empty-container-conversion'].includes(code))
    .map(({ code, severity, range }) => [code, severity, document.getText(range)]), [
    ['lossy-integer-conversion', 1, 'State.LARGE'],
    ['lossy-integer-conversion', 1, 'ENUM_VALUE'],
    ['lossy-integer-conversion', 1, 'INTEGER'],
    ['value-type-mismatch', 1, 'true'],
    ['lossy-integer-conversion', 1, '16777217'],
    ['lossy-integer-conversion', 1, '9007199254740993'],
    ['empty-container-conversion', 2, '{}'],
    ['empty-container-conversion', 2, '{}'],
    ['empty-container-conversion', 2, '[]'],
    ['value-type-mismatch', 1, '{1: 1}'],
  ]);
  assert.deepEqual(found.filter(({ range }) => document.getText().split('\n')[range.start.line].includes('startWith')), []);
  assert.equal(found.filter(({ code }) => code === 'invalid-void-initial-response').length, 2);
  const factory = await completion(strict.connection, uri, strictSource, 'Chat, Fields', 'Chat, Fi'.length);
  assert.deepEqual(factory.map(({ label }) => label), ['Fields']);
  const ordinary = await completion(strict.connection, uri, strictSource, 'Fields, i32', 'Fields, i'.length);
  assert.deepEqual(ordinary.map(({ label }) => label), []);
  const integerBoolean = await completion(strict.connection, uri, strictSource, '= true', '= tr'.length);
  assert.deepEqual(integerBoolean.map(({ label }) => label), []);
  assert.deepEqual(await completion(strict.connection, uri, strictSource, 'void, stream', 'void, str'.length), []);
  const compatibleStream = await completion(compatible.connection, compatibleUri, source, 'void, stream', 'void, str'.length);
  assert.deepEqual(compatibleStream.map(({ label }) => label), ['stream']);
  const afterResponse = await completion(strict.connection, uri, strictSource, 'i32, sink<i32>, stream', 'i32, sink<i32>, str'.length);
  assert.deepEqual(afterResponse.map(({ label }) => label), ['stream']);
  const [qualifier] = await fixesFor('throws-field-qualifier');
  assert.equal(qualifier.title, 'Remove field qualifier');
  assert.ok(TextDocument.applyEdits(document, qualifier.edit.changes[uri]).includes('throws (1: Failure issue)'));
  const [exception] = await fixesFor('unresolved-type');
  assert.equal(exception.title, "Create exception 'Missing'");
  assert.ok(TextDocument.applyEdits(document, exception.edit.changes[uri]).includes('exception Missing {}'));
});

test('fbthrift binds typed record initializers and their nested field values', { timeout: 15000 }, async (t) => {
  const types = [
    'package "example.dev/types"',
    'enum State { READY = 1 }',
    'struct Config { 1: string name; 2: State state }',
    'typedef Config Settings',
  ].join('\n');
  const source = [
    'package "example.dev/api"',
    'include "types.thrift"',
    'struct Other {}',
    'const list<types.Config> VALID = [types.Settings{name = "sample", state = types.State.READY}]',
    'const list<types.Config> COPY = VALID',
    'const Other WRONG = types.Config{name = "sample"}',
    'const types.State INVALID = types.State{}',
    'const list<types.Config> BAD = [types.Config{name = 2, state = 17}]',
    'const types.Config MISSPELLED = types.Setting{}',
    'const types.Config WRONG_IMPORT = OnlyEnum{}',
    'const types.Config AUTO_IMPORT = Ext{}',
    'union Choice { 1: i32 count; 2: string label }',
    'const Choice UNION = Choice{count = 1, }',
  ].join('\n');
  const root = await fixture(t, {
    'api.thrift': source, 'types.thrift': types, 'wrong.thrift': 'enum OnlyEnum { VALUE }',
    'aliases.thrift': 'include "types.thrift"\ntypedef types.Config ExternalConfig',
  });
  const uri = pathToFileURL(join(root, 'api.thrift')).href;
  const typesUri = pathToFileURL(join(root, 'types.thrift')).href;
  const { connection, diagnostics } = await startServer(t, {
    rootUri: pathToFileURL(root).href, initializationOptions: { dialect: 'fbthrift' },
  });
  await open(connection, uri, source);
  const document = TextDocument.create(uri, 'thrift', 1, source);
  const { diagnostics: found } = await diagnostics((item) => item.uri === uri && item.version === 1);
  assert.deepEqual(found.map(({ code, severity, range }) => [code, severity, document.getText(range)]), [
    ['unresolved-type', 1, 'types.Setting'],
    ['unresolved-type', 1, 'OnlyEnum'],
    ['unresolved-type', 1, 'Ext'],
    ['value-type-mismatch', 1, 'types.Config'],
    ['invalid-initializer-type', 1, 'types.State'],
    ['value-type-mismatch', 1, '2'],
    ['unknown-enum-value', 2, '17'],
  ]);
  const [prefix] = await definition(connection, uri, source, 'types.Settings{');
  const [alias] = await definition(connection, uri, source, 'types.Settings{', 'types.'.length);
  const [field] = await definition(connection, uri, source, 'name = "sample"');
  assert.deepEqual([prefix.targetUri, prefix.targetSelectionRange.start], [typesUri, { line: 0, character: 0 }]);
  assert.deepEqual([alias.targetUri, alias.targetSelectionRange.start], [typesUri, position(types, 'Settings')]);
  assert.deepEqual([field.targetUri, field.targetSelectionRange.start], [typesUri, position(types, 'name')]);
  const [fieldCompletion] = await completion(connection, uri, source, 'Settings{name', 'Settings{na'.length);
  assert.equal(fieldCompletion.textEdit.newText, 'name');
  const values = await completion(connection, uri, source, 'state = types.State.READY', 'state = types.State.RE'.length);
  assert.deepEqual(values.map(({ label }) => label), ['types.State.READY']);
  const [constructor] = await completion(connection, uri, source, 'types.Setting{', 'types.Setting'.length);
  assert.match(TextDocument.applyEdits(document, [constructor.textEdit]), /MISSPELLED = types.Settings\{\}/);
  const [autoImport] = await completion(connection, uri, source, 'Ext{', 'Ext'.length);
  assert.equal(autoImport.label, 'aliases.ExternalConfig');
  assert.match(TextDocument.applyEdits(document, [...autoImport.additionalTextEdits, autoImport.textEdit]),
    /AUTO_IMPORT = aliases.ExternalConfig\{\}/);
  const fixes = (name) => {
    const diagnostic = found.find(({ code, range }) => code === 'unresolved-type' && document.getText(range) === name);
    return connection.sendRequest('textDocument/codeAction', {
      textDocument: { uri }, range: diagnostic.range, context: { diagnostics: [diagnostic], only: ['quickfix'] },
    });
  };
  assert.deepEqual((await fixes('types.Setting')).map(({ title, isPreferred }) => [title, isPreferred]), [["Change to 'Settings'", true]]);
  assert.deepEqual(await fixes('OnlyEnum'), []);
  assert.deepEqual(await completion(connection, uri, source, 'count = 1, }', 'count = 1, '.length), []);
  const [unionMember] = await completion(connection, uri, source, 'Choice{count', 'Choice{co'.length);
  assert.equal(unionMember.textEdit.newText, 'count');
  const edit = await connection.sendRequest('textDocument/rename', {
    textDocument: { uri }, position: position(source, 'name = "sample"'), newName: 'label',
  });
  assert.equal(edit.changes[typesUri].length, 1);
  assert.equal(edit.changes[uri].length, 3);
  assert.equal(TextDocument.applyEdits(document, edit.changes[uri]), source.replaceAll('name =', 'label ='));
});

test('LSP validates canonical annotation scopes and propagates deprecated metadata', { timeout: 15000 }, async (t) => {
  const scope = [
    'package "facebook.com/thrift/annotation"',
    'struct Struct {}',
    'struct Deprecated {}',
    'struct Transitive {}',
  ].join('\n');
  const annotations = [
    'package "example.dev/annotations"',
    'include "scope.thrift"',
    '@scope.Struct struct StructOnly {}',
    '@scope.Struct @scope.Transitive struct Usage {}',
    '@Usage struct Composed {}',
    'struct NoScope {}',
    '@scope.Deprecated @scope.Struct struct Old {}',
  ].join('\n');
  const source = [
    'include "annotations.thrift"',
    '@annotations.StructOnly @annotations.StructOnly struct Duplicate {}',
    '@annotations.NoScope struct MissingScope {}',
    '@annotations.Composed struct Valid {}',
    'struct Invalid { @annotations.Composed 1: i32 field }',
    'struct Use { 1: annotations.Old old }',
    'struct Legacy {} (deprecated)',
  ].join('\n');
  const root = await fixture(t, { 'scope.thrift': scope, 'annotations.thrift': annotations, 'api.thrift': source });
  const uri = pathToFileURL(join(root, 'api.thrift')).href;
  const annotationUri = pathToFileURL(join(root, 'annotations.thrift')).href;
  const { connection, diagnostics, capabilities } = await startServer(t, {
    workspaceFolders: [{ uri: pathToFileURL(root).href, name: 'workspace' }],
    capabilities: { workspace: { configuration: true } },
  }, ({ items }) => items.map(() => ({ dialect: 'fbthrift' })));
  await open(connection, uri, source);
  const found = (await diagnostics((item) => item.uri === uri)).diagnostics;
  assert.ok(found.some(({ code }) => code === 'duplicate-annotation'));
  assert.ok(found.some(({ code, severity }) => code === 'missing-annotation-scope' && severity === 2));
  assert.deepEqual(found.filter(({ message }) => message.includes('annotations.Composed')).map(({ code }) => code),
    ['invalid-annotation-scope']);
  const symbols = await connection.sendRequest('textDocument/documentSymbol', { textDocument: { uri } });
  assert.deepEqual(symbols.find(({ name }) => name === 'Legacy').tags, [1]);
  const semantic = await connection.sendRequest('textDocument/semanticTokens/full', { textDocument: { uri } });
  const deprecatedBit = 1 << capabilities.semanticTokensProvider.legend.tokenModifiers.indexOf('deprecated');
  assert.ok(semantic.data.some((value, index) => index % 5 === 4 && (value & deprecatedBit)));
  const workspace = await connection.sendRequest('workspace/symbol', { query: 'Old' });
  assert.deepEqual(workspace.find(({ location }) => location.uri === annotationUri).tags, [1]);
  const items = await completion(connection, uri, source, 'annotations.Old', 'annotations.O'.length);
  assert.deepEqual(items.find(({ label }) => label === 'annotations.Old').tags, [1]);
});

test('LSP offers standard organize imports and configurable parameter wrapping', { timeout: 15000 }, async (t) => {
  const source = 'include "unused.thrift"\ninclude "used.thrift"\nservice Api { void call(1: used.Payload first, // First parameter.\n2: string second) }';
  const root = await fixture(t, { 'api.thrift': source, 'unused.thrift': 'struct Unused {}', 'used.thrift': 'struct Payload {}' });
  const uri = pathToFileURL(join(root, 'api.thrift')).href;
  const { connection, diagnostics } = await startServer(t, {
    capabilities: { workspace: { configuration: true } },
  }, ({ items }) => items.map(({ section }) => section === 'moonbitThrift'
    ? { formatting: { wrapParameters: 'always', maxLineLength: 100 } }
    : false));
  await open(connection, uri, source);
  const found = (await diagnostics((item) => item.uri === uri)).diagnostics;
  assert.ok(found.some(({ code }) => code === 'unused-include'));
  const codeActions = (only) => connection.sendRequest('textDocument/codeAction', {
    textDocument: { uri }, range: { start: { line: 0, character: 0 }, end: { line: 3, character: 0 } },
    context: { diagnostics: found, only },
  });
  const actions = await codeActions(['source.organizeImports']);
  assert.equal(actions.length, 1);
  assert.deepEqual((await codeActions(['source', 'quickfix'])).map(({ kind }) => kind).sort(), ['quickfix', 'source.organizeImports']);
  assert.deepEqual(await codeActions(['source.organizeImports.custom']), []);
  const organized = TextDocument.applyEdits(TextDocument.create(uri, 'thrift', 1, source), actions[0].edit.changes[uri]);
  assert.ok(!organized.includes('unused.thrift'));
  const edits = await connection.sendRequest('textDocument/formatting', { textDocument: { uri }, options: { insertSpaces: true, tabSize: 2 } });
  const formatted = TextDocument.applyEdits(TextDocument.create(uri, 'thrift', 1, source), edits);
  assert.ok(formatted.includes('void call(\n'));
  assert.ok(formatted.includes('first, // First parameter.\n'));
  assert.ok(formatted.includes('\n    2: string second\n'));
  await connection.sendNotification('textDocument/didChange', { textDocument: { uri, version: 2 }, contentChanges: [{ text: formatted }] });
  assert.match((await hover(connection, uri, formatted, 'first,')).contents.value, /First parameter/);
  assert.doesNotMatch((await hover(connection, uri, formatted, 'second')).contents.value, /First parameter/);
});

test('LSP refreshes unopened diagnostics for directory changes only when needed', { timeout: 15000 }, async (t) => {
  const root = await fixture(t, { 'first/bad.thrift': 'struct Bad { 1: Missing value }', 'second/good.thrift': 'struct Good {}' });
  const first = { uri: pathToFileURL(join(root, 'first')).href, name: 'first' };
  const second = { uri: pathToFileURL(join(root, 'second')).href, name: 'second' };
  const bad = pathToFileURL(join(root, 'first/bad.thrift')).href;
  const blocked = Promise.withResolvers();
  const release = Promise.withResolvers();
  let pause = false;
  const { connection, diagnostics, published, nextDiagnostics } = await startServer(t, {
    workspaceFolders: [first], capabilities: { workspace: { configuration: true, workspaceFolders: true } },
  }, async ({ items }) => {
    if (pause && items.some(({ scopeUri }) => scopeUri === bad)) {
      pause = false;
      blocked.resolve();
      await release.promise;
    }
    return items.map(() => ({}));
  });
  await connection.sendRequest('moonbitThrift/validateWorkspace', {});
  await diagnostics((item) => item.uri === bad && item.diagnostics.some(({ code }) => code === 'unresolved-type'));
  pause = true;
  const running = connection.sendRequest('moonbitThrift/validateWorkspace', {});
  try {
    await blocked.promise;
    const cleared = diagnostics((item) => item.uri === bad && item.diagnostics.length === 0);
    await connection.sendNotification('workspace/didChangeWorkspaceFolders', { event: { added: [second], removed: [first] } });
    await cleared;
  } finally {
    release.resolve();
  }
  assert.deepEqual(await running, { files: 0, diagnostics: 0, cancelled: true });
  assert.deepEqual(published.filter(({ uri }) => uri === bad).map(({ diagnostics }) => diagnostics.map(({ code }) => code)),
    [['unresolved-type'], []]);
  const directory = join(root, 'second/new.thrift');
  await mkdir(directory);
  const added = pathToFileURL(join(directory, 'bad.thrift')).href;
  await writeFile(join(directory, 'bad.thrift'), 'struct Added { 1: Missing value }');
  await connection.sendNotification('workspace/didChangeWatchedFiles', { changes: [{ uri: pathToFileURL(directory).href, type: 1 }] });
  assert.deepEqual((await diagnostics((item) => item.uri === added)).diagnostics.map(({ code }) => code), ['unresolved-type']);
  await connection.sendRequest('moonbitThrift/validateWorkspace', {});
  const generated = join(directory, 'report.txt');
  const count = published.length;
  await writeFile(generated, 'output');
  await connection.sendNotification('workspace/didChangeWatchedFiles', { changes: [{ uri: pathToFileURL(generated).href, type: 1 }] });
  await new Promise((resolve) => setTimeout(resolve, 230));
  assert.equal(published.length, count);
  const clearedOnDelete = nextDiagnostics((item) => item.uri === added && item.diagnostics.length === 0);
  await rm(directory, { recursive: true });
  await connection.sendNotification('workspace/didChangeWatchedFiles', { changes: [{ uri: pathToFileURL(directory).href, type: 3 }] });
  await clearedOnDelete;
  assert.ok(!published.some((item) => item.uri === pathToFileURL(directory).href));
});

test('LSP discards a workspace diagnostic task superseded by a disk change', { timeout: 15000 }, async (t) => {
  const root = await fixture(t, { 'model.thrift': 'struct Model { 1: Missing value }' });
  const file = join(root, 'model.thrift');
  const uri = pathToFileURL(file).href;
  let blocked = Promise.withResolvers();
  let release = Promise.withResolvers();
  let first = true;
  const { connection, published, nextDiagnostics } = await startServer(t, {
    rootUri: pathToFileURL(root).href, capabilities: { workspace: { configuration: true } },
  }, async ({ items }) => {
    if (first && items.some(({ scopeUri }) => scopeUri === uri)) {
      first = false;
      blocked.resolve();
      await release.promise;
    }
    return items.map(() => ({}));
  });
  const cancel = new CancellationTokenSource();
  const cancelled = connection.sendRequest('moonbitThrift/validateWorkspace', {}, cancel.token);
  await blocked.promise;
  cancel.cancel();
  await connection.sendRequest('textDocument/documentSymbol', { textDocument: { uri } });
  release.resolve();
  assert.deepEqual(await cancelled, { files: 0, diagnostics: 0, cancelled: true });
  cancel.dispose();
  await connection.sendNotification('workspace/didChangeWatchedFiles', { changes: [{ uri, type: 2 }] });
  await new Promise((resolve) => setTimeout(resolve, 230));
  assert.equal(published.length, 0);
  blocked = Promise.withResolvers();
  release = Promise.withResolvers();
  first = true;
  const validation = connection.sendRequest('moonbitThrift/validateWorkspace', {});
  const addedFolder = join(root, 'incoming');
  const addedPath = join(addedFolder, 'extra.thrift');
  const addedUri = pathToFileURL(addedPath).href;
  const added = nextDiagnostics((item) => item.uri === addedUri && item.diagnostics.some(({ code }) => code === 'unresolved-type'));
  try {
    await blocked.promise;
    await mkdir(addedFolder);
    await writeFile(addedPath, 'struct Extra { 1: Missing value }');
    await writeFile(file, 'struct Model {}');
    const clean = nextDiagnostics((item) => item.uri === uri && !item.diagnostics.length);
    await connection.sendNotification('workspace/didChangeWatchedFiles', { changes: [
      { uri: pathToFileURL(addedFolder).href, type: 1 }, { uri, type: 2 },
    ] });
    await clean;
  } finally {
    release.resolve();
  }
  assert.deepEqual(await validation, { files: 1, diagnostics: 0 });
  await added;
  assert.ok(published.filter((item) => item.uri === uri).every((item) => !item.diagnostics.length));
});

test('LSP maps configured compiler output and generated symbols back to Thrift', { timeout: 15000 }, async (t) => {
  const source = [
    'service Customer { void fetch() }',
    'service Other { void fetch() }',
    'service order_api { string get_id() }',
    'struct http_request {}',
    'enum order_state { READY = 1 }',
  ].join('\n');
  const root = await fixture(t, {
    'project/workspace/idl/api.thrift': source,
    'project/workspace/generated/CustomerService.java': 'class CustomerService {}',
    'external/api.thrift': 'struct SharedModel {}',
    'compiler.mjs': 'process.stderr.write(`${process.argv[2]}:1:9: warning: ${process.argv[3]}\\n`); process.exitCode = 1;',
  });
  const workspace = join(root, 'project/workspace');
  const thrift = pathToFileURL(join(workspace, 'idl/api.thrift')).href;
  const generated = pathToFileURL(join(workspace, 'generated/CustomerService.java')).href;
  const configuration = {
    compiler: { path: process.execPath, arguments: [join(root, 'compiler.mjs'), '${file}', '${workspaceFolder}'] },
    generatedSources: { mappings: [{ generatedRoot: 'generated', thriftRoot: 'idl' }, { generatedRoot: 'generated', thriftRoot: join(root, 'external') }] },
  };
  const { connection, diagnostics } = await startServer(t, {
    workspaceFolders: [
      { uri: pathToFileURL(join(root, 'project')).href, name: 'outer' },
      { uri: pathToFileURL(workspace).href, name: 'workspace' },
    ],
    initializationOptions: { workspaceFileEvents: true },
    capabilities: { workspace: { configuration: true } },
  }, ({ items }) => items.map(({ section }) => section === 'moonbitThrift.generatedSources' ? configuration.generatedSources : configuration));
  await open(connection, thrift, source);
  await diagnostics((item) => item.uri === thrift && item.version === 1);
  await connection.sendNotification('textDocument/didSave', { textDocument: { uri: thrift } });
  const compiled = await diagnostics((item) => item.uri === thrift && item.diagnostics.some(({ source }) => source === 'thrift-compiler'));
  assert.deepEqual(compiled.diagnostics.filter(({ source }) => source === 'thrift-compiler').map(({ severity, message }) => [severity, message]),
    [[2, workspace]]);
  const locations = await connection.sendRequest('moonbitThrift/generatedDefinition', { uri: generated, name: 'CustomerService' });
  assert.equal(locations.length, 1);
  assert.equal(locations[0].uri, thrift);
  const methodLocations = await connection.sendRequest('moonbitThrift/generatedDefinition', {
    uri: pathToFileURL(join(workspace, 'generated/customer.go')).href, name: 'Customer_fetch_args',
  });
  assert.equal(methodLocations.length, 1);
  assert.equal(methodLocations[0].uri, thrift);
  assert.equal(methodLocations[0].range.start.character, 'service Customer { void '.length);
  for (const name of ['fetch', 'fetch_args', 'Customer$Processor$fetch_result']) {
    assert.deepEqual(await connection.sendRequest('moonbitThrift/generatedDefinition', { uri: generated, name }), methodLocations);
  }
  for (const [name, method] of [
    ['CustomerFetchArgs', 'fetch'], ['OrderAPIGetIDResult', 'get_id'], ['GetID', 'get_id'], ['HTTPRequest', 'http_request'],
    ['NewHTTPRequest', 'http_request'], ['OrderState_READY', 'READY'],
  ]) {
    const found = await connection.sendRequest('moonbitThrift/generatedDefinition', {
      uri: pathToFileURL(join(workspace, 'generated/customer.go')).href, name,
    });
    assert.equal(found.length, 1);
    assert.equal(found[0].uri, thrift);
    assert.equal(TextDocument.create(thrift, 'thrift', 1, source).getText(found[0].range), method);
  }
  const generatedDefinition = (name) => connection.sendRequest('moonbitThrift/generatedDefinition', { uri: generated, name });
  const external = join(root, 'external/api.thrift');
  assert.equal((await generatedDefinition('SharedModel'))[0]?.uri, pathToFileURL(external).href);
  await writeFile(external, 'struct UpdatedModel {}');
  assert.deepEqual(await generatedDefinition('SharedModel'), []);
  assert.equal((await generatedDefinition('UpdatedModel'))[0]?.uri, pathToFileURL(external).href);
});

test('workspace validation excludes open Thrift files outside configured folders', { timeout: 15000 }, async (t) => {
  const root = await fixture(t, { 'workspace/inside.thrift': 'struct Inside {}', 'outside.thrift': 'struct Outside { 1: Missing value }' });
  const workspace = pathToFileURL(join(root, 'workspace')).href;
  const outside = pathToFileURL(join(root, 'outside.thrift')).href;
  const { connection, diagnostics } = await startServer(t, { workspaceFolders: [{ uri: workspace, name: 'workspace' }] });
  await open(connection, outside, 'struct Outside { 1: Missing value }');
  await diagnostics((item) => item.uri === outside);
  assert.deepEqual(await connection.sendRequest('moonbitThrift/validateWorkspace', {}), { files: 1, diagnostics: 0 });
});

test('workspace validation applies scoped include paths on each scan', { timeout: 15000 }, async (t) => {
  const paths = {
    'services/first.thrift': 'include "base.thrift"\nservice First extends base.Base {}',
    'services/second.thrift': 'include "first.thrift"\nservice Second extends first.First {}',
    'services/third.thrift': 'include "second.thrift"\nservice Third extends second.Second {}',
    'idl/base.thrift': 'service Base {}',
    'other/base.thrift': 'service Other {}',
  };
  const root = await fixture(t, paths);
  const uri = (path) => pathToFileURL(join(root, path)).href;
  let includePath = 'idl';
  const { connection, nextDiagnostics } = await startServer(t, {
    rootUri: uri(''), capabilities: { workspace: { configuration: true } },
  }, ({ items }) => items.map(({ scopeUri }) => {
    return { includePaths: scopeUri === uri('services/first.thrift') ? [includePath] : [] };
  }));
  const validate = () => connection.sendRequest('moonbitThrift/validateWorkspace', {});
  assert.deepEqual(await validate(), { files: 5, diagnostics: 0 });
  includePath = 'other';
  const unresolved = nextDiagnostics(({ uri: resource, diagnostics }) =>
    resource === uri('services/first.thrift') && diagnostics.some(({ code }) => code === 'unresolved-service'));
  assert.deepEqual(await validate(), { files: 5, diagnostics: 1 });
  await unresolved;
});

test('workspace compiler validation stops when workspace folders change', { timeout: 15000 }, async (t) => {
  const root = await fixture(t, { 'old/api.thrift': 'struct Api {}', 'next/model.thrift': 'struct Model {}' });
  const uri = (path) => pathToFileURL(join(root, path)).href;
  const old = { uri: uri('old'), name: 'old' };
  const next = { uri: uri('next'), name: 'next' };
  const api = uri('old/api.thrift');
  const waiting = Promise.withResolvers();
  const release = Promise.withResolvers();
  let hold = false;
  const { connection, nextDiagnostics, published } = await startServer(t, {
    workspaceFolders: [old], capabilities: { workspace: { configuration: true, workspaceFolders: true } },
  }, async ({ items }) => {
    const paused = hold && items.some(({ scopeUri }) => scopeUri === api);
    if (paused) {
      hold = false;
      waiting.resolve();
      await release.promise;
    }
    return items.map(() => ({ compiler: { path: process.execPath, arguments: [
      '-e', 'console.error(process.argv[1] + ":1:1: warning: " + process.argv[2])', '${file}', paused ? 'obsolete' : 'current',
    ] } }));
  });
  assert.equal((await connection.sendRequest('moonbitThrift/runCompiler', { uri: api })).diagnostics, 1);
  hold = true;
  const validate = () => connection.sendRequest('moonbitThrift/validateWorkspaceWithCompiler', {});
  const stale = validate();
  try {
    await waiting.promise;
    const cleared = nextDiagnostics((item) => item.uri === api && !item.diagnostics.length);
    await connection.sendNotification('workspace/didChangeWorkspaceFolders', { event: { added: [next], removed: [old] } });
    await cleared;
  } finally {
    release.resolve();
  }
  assert.deepEqual(await stale, { files: 0, configured: false, diagnosedFiles: 0, diagnostics: 0, cancelled: true });
  assert.deepEqual(await validate(), { files: 1, configured: true, diagnosedFiles: 1, diagnostics: 1 });
  assert.deepEqual(published.map(({ uri, diagnostics }) => [uri, ...diagnostics.map(({ message }) => message)]),
    [[api, 'current'], [api], [uri('next/model.thrift'), 'current']]);
});

test('compiler startup discards configuration requested before a change', { timeout: 15000 }, async (t) => {
  const root = await fixture(t, { 'api.thrift': 'struct Api {}' });
  const file = join(root, 'api.thrift');
  const uri = pathToFileURL(file).href;
  const obsoleteMarker = join(root, 'obsolete');
  const settings = (message, marker = '') => ({
    compiler: { path: process.execPath, arguments: [
      '-e', [
        'if (process.argv[3]) require("node:fs").writeFileSync(process.argv[3], "")',
        'console.error(process.argv[1] + ":1:1: warning: " + process.argv[2])',
      ].join('\n'), file, message, marker,
    ] },
  });
  let attempt;
  const { connection, published } = await startServer(t, {
    rootUri: pathToFileURL(root).href, capabilities: { workspace: { configuration: true } },
  }, async ({ items }) => {
    if (attempt && !attempt.waiting) {
      attempt.waiting = true;
      attempt.started.resolve();
      await attempt.release.promise;
      return items.map(() => settings('obsolete compiler ran', obsoleteMarker));
    }
    attempt?.reconciled.resolve();
    return items.map(() => settings('current compiler ran'));
  });
  const run = () => connection.sendRequest('moonbitThrift/runCompiler', { uri });
  for (const request of [run, () => connection.sendRequest('moonbitThrift/validateWorkspaceWithCompiler', {})]) {
    attempt = { started: Promise.withResolvers(), release: Promise.withResolvers(), reconciled: Promise.withResolvers(), waiting: false };
    const obsolete = request();
    try {
      await attempt.started.promise;
      await connection.sendNotification('workspace/didChangeConfiguration', { settings: null });
      await attempt.reconciled.promise;
    } finally {
      attempt.release.resolve();
    }
    assert.deepEqual(await obsolete, { files: 0, configured: false, diagnosedFiles: 0, diagnostics: 0, cancelled: true });
    await assert.rejects(access(obsoleteMarker), { code: 'ENOENT' });
  }
  attempt = undefined;
  assert.equal((await run()).diagnostics, 1);
  assert.deepEqual(published.flatMap(({ diagnostics }) => diagnostics.map(({ message }) => message)), ['current compiler ran']);
});

test('compiler diagnostics follow the saved text across open symlink views', { timeout: 15000 }, async (t) => {
  const source = 'struct Saved {}';
  const root = await fixture(t, { 'physical/api.thrift': source });
  await symlink('physical', join(root, 'alias'), 'dir');
  await symlink('physical', join(root, 'clean'), 'dir');
  const uri = (path) => pathToFileURL(join(root, path)).href;
  const physical = pathToFileURL(await realpath(join(root, 'physical/api.thrift'))).href;
  const dirty = uri('alias/api.thrift');
  const clean = uri('clean/api.thrift');
  const { connection, diagnostics, published, nextDiagnostics } = await startServer(t, {
    rootUri: uri(''), initializationOptions: { compiler: { path: process.execPath, arguments: [
      '-e', [
        'const file = process.argv[1]',
        'for (const path of [require("node:fs").realpathSync(file), file])',
        '  console.error(path + ":1:8: warning: saved file")',
      ].join('\n'), '${file}',
    ] } },
  });
  const hasReport = (item) => item.diagnostics.some(({ source }) => source === 'thrift-compiler');
  const run = (resource) => connection.sendRequest('moonbitThrift/runCompiler', { uri: resource });
  assert.equal((await run(uri('physical/api.thrift'))).diagnosedFiles, 1);
  await diagnostics((item) => item.uri === physical && hasReport(item));
  const cleared = nextDiagnostics((item) => item.uri === physical && !hasReport(item));
  await open(connection, dirty, 'struct DirtyBuffer {}');
  await cleared;
  assert.equal((await run(dirty)).diagnostics, 0);
  await open(connection, clean, source);
  const shown = nextDiagnostics((item) => item.uri === clean && item.version === 1 && hasReport(item));
  assert.deepEqual(await run(dirty), { files: 1, configured: true, diagnosedFiles: 1, diagnostics: 1 });
  assert.equal((await shown).diagnostics.length, 1);
  assert.ok(!published.some((item) => item.uri === dirty && hasReport(item)));
  const clearedOnEdit = nextDiagnostics((item) => item.uri === clean && item.version === 2 && !hasReport(item));
  await connection.sendNotification('textDocument/didChange', {
    textDocument: { uri: clean, version: 2 }, contentChanges: [{ text: 'struct AlsoDirty {}' }],
  });
  await clearedOnEdit;
});

test('compiler runs cancel stale saves, clear failed results, and accept JSON diagnostics', { timeout: 20000 }, async (t) => {
  const root = await fixture(t, {
    'api.thrift': 'struct Api {}',
    'race.mjs': [
      "import { existsSync, writeFileSync } from 'node:fs';",
      'const first = !existsSync(process.argv[2]);',
      "if (first) writeFileSync(process.argv[2], 'started');",
      "setTimeout(() => process.stderr.write(`${process.argv[3]}:1:1: warning: ${first ? 'old' : 'new'} result\\n`), first ? 600 : 10);",
    ].join('\n'),
    'json.mjs': [
      'const file = process.argv[2]',
      'const start = { line: 0, character: 7 }',
      'console.log(JSON.stringify({ diagnostics: [',
      '  { file, range: { start, end: { line: 0, character: 10 } }, severity: 3, message: "json information" },',
      '  { file, start, end: { line: 0, character: 2 }, severity: 4, message: "json hint" },',
      '  { file, line: 1, column: 2, severity: "warning", message: "json warning" },',
      '] }))',
    ].join('\n'),
    'pattern.mjs': "process.stdout.write(`WARN ${process.argv[2]}(2,3): patterned result\\n`);",
  });
  const uri = pathToFileURL(join(root, 'api.thrift')).href;
  let compiler = { path: process.execPath, arguments: [join(root, 'race.mjs'), join(root, 'started'), '${file}'] };
  const pendingConfiguration = Promise.withResolvers();
  const releaseConfiguration = Promise.withResolvers();
  let holdConfiguration = false;
  const { connection, diagnostics, nextDiagnostics, published } = await startServer(t, {
    workspaceFolders: [{ uri: pathToFileURL(root).href, name: 'workspace' }],
    capabilities: { workspace: { configuration: true } },
  }, async ({ items }) => {
    const snapshot = compiler;
    if (holdConfiguration) {
      holdConfiguration = false;
      pendingConfiguration.resolve();
      await releaseConfiguration.promise;
    }
    return items.map(() => ({ compiler: snapshot }));
  });
  await open(connection, uri, 'struct Api {}');
  await diagnostics((item) => item.uri === uri && item.version === 1);
  await connection.sendNotification('textDocument/didSave', { textDocument: { uri } });
  await new Promise((resolve) => setTimeout(resolve, 200));
  await connection.sendNotification('textDocument/didSave', { textDocument: { uri } });
  const latest = await diagnostics((item) => item.uri === uri && item.diagnostics.some(({ message }) => message === 'new result'));
  assert.ok(!latest.diagnostics.some(({ message }) => message === 'old result'));

  compiler = { path: process.execPath, arguments: [join(root, 'json.mjs'), '${file}'], outputFormat: 'json' };
  await connection.sendNotification('workspace/didChangeConfiguration', { settings: null });
  const result = await connection.sendRequest('moonbitThrift/runCompiler', { uri });
  assert.deepEqual(result, { files: 1, diagnosedFiles: 1, diagnostics: 3, configured: true });
  const json = await diagnostics((item) => item.uri === uri && item.diagnostics.some(({ message }) => message === 'json information'));
  assert.deepEqual(json.diagnostics.map(({ severity, range }) => [severity, range.start.character, range.end.character]),
    [[3, 7, 10], [4, 7, 8], [2, 1, 2]]);

  compiler = {
    path: process.execPath,
    arguments: [join(root, 'pattern.mjs'), '${file}'],
    outputFormat: 'text',
    outputPattern: '^(?<severity>WARN) (?<file>.+)\\((?<line>\\d+),(?<column>\\d+)\\): (?<message>.+)$',
  };
  await connection.sendNotification('workspace/didChangeConfiguration', { settings: null });
  assert.equal((await connection.sendRequest('moonbitThrift/runCompiler', { uri })).diagnostics, 1);
  const patterned = await diagnostics((item) => item.uri === uri && item.diagnostics.some(({ message }) => message === 'patterned result'));
  assert.deepEqual(patterned.diagnostics.find(({ message }) => message === 'patterned result').range.start, { line: 1, character: 2 });

  holdConfiguration = true;
  await connection.sendNotification('workspace/didChangeConfiguration', { settings: null });
  await pendingConfiguration.promise;
  try {
    compiler = { path: process.execPath, outputFormat: 'auto', arguments: ['-e', [
      'const file = process.argv[1]',
      'console.log(JSON.stringify({file, line: 1, severity: "warning", message: "JSON warning"}))',
      'console.error(file + ":2:1: error: native stderr error")',
      'console.error("fatal: generator cannot create output directory")',
      'process.exitCode = 2',
    ].join(';'), '${file}'] };
    await connection.sendNotification('workspace/didChangeConfiguration', { settings: null });
    const combined = await connection.sendRequest('moonbitThrift/runCompiler', { uri });
    assert.equal(combined.diagnostics, 2);
    assert.match(combined.failed, /exited with code 2[^]*cannot create output directory/);
  } finally {
    releaseConfiguration.resolve();
  }
  await new Promise((resolve) => setTimeout(resolve, 230));
  assert.deepEqual(published.at(-1).diagnostics.map(({ message, severity }) => [message, severity]),
    [['JSON warning', 2], ['native stderr error', 1]]);

  compiler = { ...compiler, outputFormat: 'json' };
  await connection.sendNotification('workspace/didChangeConfiguration', { settings: null });
  const jsonWithFailure = await connection.sendRequest('moonbitThrift/runCompiler', { uri });
  assert.equal(jsonWithFailure.diagnostics, 1);
  assert.match(jsonWithFailure.failed, /exited with code 2[^]*cannot create output directory/);
  assert.deepEqual(published.at(-1).diagnostics.map(({ message }) => message), ['JSON warning']);

  const cleared = nextDiagnostics((item) => item.uri === uri && !item.diagnostics.some(({ source }) => source === 'thrift-compiler'));
  compiler = undefined;
  await connection.sendNotification('workspace/didChangeConfiguration', { settings: null });
  await cleared;
});

test('compiler workspace deduplicates disk diagnostics and reports unlocated failures', { timeout: 15000 }, async (t) => {
  const firstPath = 'first [model] $& ${workspaceFolder}.thrift';
  const root = await fixture(t, { [firstPath]: 'struct First {}', 'shared.thrift': 'struct Shared {}' });
  const uri = pathToFileURL(join(root, 'shared.thrift')).href;
  const first = pathToFileURL(join(root, firstPath)).href;
  let compiler = {
    path: process.execPath,
    arguments: ['-e', 'process.stderr.write(process.argv[1] + ":1:1: warning: shared warning\\n")', join(root, 'shared.thrift')],
  };
  const { connection, diagnostics, nextDiagnostics, published } = await startServer(t, {
    rootUri: pathToFileURL(root).href, capabilities: { workspace: { configuration: true } },
  }, ({ items }) => items.map(() => ({ compiler })));
  const validate = () => connection.sendRequest('moonbitThrift/validateWorkspaceWithCompiler', {});
  assert.deepEqual(await validate(), { files: 2, diagnosedFiles: 1, diagnostics: 1, configured: true });
  assert.deepEqual(published.filter((item) => item.uri === uri).at(-1).diagnostics.map(({ message }) => message), ['shared warning']);

  const diskSource = 'struct Reloaded {}';
  const clearedOnDisk = nextDiagnostics((item) => item.uri === uri && !item.diagnostics.length);
  await writeFile(join(root, 'shared.thrift'), diskSource);
  await connection.sendNotification('workspace/didChangeWatchedFiles', { changes: [{ uri, type: 2 }] });
  await clearedOnDisk;
  assert.deepEqual(await validate(), { files: 2, diagnosedFiles: 1, diagnostics: 1, configured: true });

  await open(connection, uri, diskSource);
  const opened = await diagnostics((item) => item.uri === uri && item.version === 1);
  assert.deepEqual(opened.diagnostics.map(({ message }) => message), ['shared warning']);
  const cleared = nextDiagnostics((item) => item.uri === uri && item.version === 2 && !item.diagnostics.length);
  await connection.sendNotification('textDocument/didChange', { textDocument: { uri, version: 2 }, contentChanges: [{ text: 'struct Edited {}' }] });
  await cleared;
  assert.deepEqual(await validate(), { files: 2, diagnosedFiles: 0, diagnostics: 0, configured: true });

  const peerPath = 'included [model] copy.thrift';
  await writeFile(join(root, peerPath), 'struct Included {}');
  compiler.arguments = ['-e', [
    'const fs = require("node:fs")',
    'if (!fs.existsSync(process.argv[1]) || fs.realpathSync(process.argv[2]) !== process.cwd()) { console.error("fatal: Invalid compiler paths"); process.exit(1); }',
    'console.error("[ERROR:" + process.argv[1] + ":1] (last token was \'}\')")',
    'console.error("syntax error")',
    'console.error("[WARNING:" + process.argv[1] + ":1] deprecated construct")',
    'console.error("[INFO:" + process.argv[1] + ":1] compiler information")',
    'console.error("[DEBUG:" + process.argv[1] + ":1] compiler detail")',
    'console.error("[WARNING] " + process.argv[1] + ":1:2: bracketed warning")',
    'console.error("[ERROR:" + process.argv[1] + "] file-level error [context:7]")',
    'console.error("[INFO:" + process.argv[3] + "] included file [context:8]")',
    'process.exitCode = 1',
  ].join(';'), '${file}', '${workspaceFolder}', peerPath];
  assert.equal((await connection.sendRequest('moonbitThrift/runCompiler', { uri: first })).diagnostics, 7);
  const native = published.filter((item) => item.uri === first).at(-1).diagnostics;
  assert.deepEqual(native.map(({ message, severity }) => [message, severity]), [
    ['syntax error', 1], ['deprecated construct', 2], ['compiler information', 3], ['compiler detail', 4],
    ['bracketed warning', 2], ['file-level error [context:7]', 1],
  ]);
  assert.deepEqual(native.find(({ message }) => message === 'bracketed warning').range.start, { line: 0, character: 1 });
  const peerUri = pathToFileURL(join(root, peerPath)).href;
  assert.equal(published.filter((item) => item.uri === peerUri).at(-1)?.diagnostics[0].message, 'included file [context:8]');

  compiler.arguments = ['-e', 'process.stderr.write("[ERROR: configuration is invalid]"); process.exitCode = 1;'];
  const failed = await connection.sendRequest('moonbitThrift/runCompiler', { uri: first });
  assert.match(failed.failed, /exited with code 1[^]*configuration is invalid/);
  assert.equal(failed.diagnostics, 0);

  compiler.arguments = ['-e', [
    'console.error("[WARNING:" + process.argv[1] + ":1]")',
    'console.error("fatal: invalid configuration")',
    'process.exitCode = 1',
  ].join(';'), '${file}'];
  const global = await connection.sendRequest('moonbitThrift/runCompiler', { uri: first });
  assert.match(global.failed, /exited with code 1[^]*invalid configuration/);
  assert.equal(global.diagnostics, 1);

  await open(connection, first, 'struct First {}');
  await diagnostics((item) => item.uri === first && item.version === 1);
  compiler.arguments = ['-e', [
    "require('node:fs').writeFileSync(process.argv[1], '')",
    'setTimeout(() => process.stderr.write(process.argv[2] + ":1:1: warning: old saved version\\n"), 1000)',
  ].join(';'), join(root, 'started'), join(root, firstPath)];
  const watcher = watch(root, { persistent: false });
  t.after(() => watcher.close());
  const started = once(watcher, 'change');
  const running = connection.sendRequest('moonbitThrift/runCompiler', { uri: first });
  assert.equal((await started)[1], 'started');
  await writeFile(join(root, firstPath), 'struct NewVersion {}');
  await connection.sendNotification('workspace/didChangeWatchedFiles', { changes: [{ uri: first, type: 2 }] });
  assert.equal((await running).cancelled, true);
  assert.ok(!published.some((item) => item.uri === first && item.diagnostics.some(({ message }) => message === 'old saved version')));
});

test('compiler results track transitive includes on disk outside the workspace', { timeout: 15000 }, async (t) => {
  const dependency = 'struct Value {}';
  const root = await fixture(t, {
    'workspace/root.thrift': 'include "middle.thrift"\nstruct Root {}',
    'outside/middle.thrift': 'include "dependency.thrift"',
    'outside/dependency.thrift': dependency,
    'outside/report.txt': 'external file\n',
    'compiler.mjs': [
      'import { writeFileSync, existsSync } from "node:fs";',
      'const [file, flags, report, started, release] = process.argv.slice(2);',
      'if (started) {',
      '  writeFileSync(started, "");',
      '  while (!existsSync(release)) await new Promise(resolve => setTimeout(resolve, 20));',
      '}',
      'process.stderr.write(file + ":2:1: warning: compiler snapshot\\n");',
      'process.stderr.write(report + ":1:1: warning: external diagnostic\\n");',
    ].join('\n'),
  });
  const source = pathToFileURL(join(root, 'workspace/root.thrift')).href;
  const dependencyPath = join(root, 'outside/dependency.thrift');
  const dependencyUri = pathToFileURL(dependencyPath).href;
  const reportPath = join(root, 'outside/report.txt');
  const reportUri = pathToFileURL(reportPath).href;
  let compiler = { path: process.execPath, arguments: [join(root, 'compiler.mjs'), '${file}', '--include-dir=' + join(root, 'outside'), reportPath] };
  const { connection, published, nextDiagnostics } = await startServer(t, {
    rootUri: pathToFileURL(join(root, 'workspace')).href, capabilities: { workspace: { configuration: true } },
  }, ({ items }) => items.map(() => ({ compiler })));
  const run = () => connection.sendRequest('moonbitThrift/runCompiler', { uri: source });
  const hasCompilerDiagnostic = (item) => item.uri === source && item.diagnostics.some(({ source }) => source === 'thrift-compiler');
  const warned = nextDiagnostics(hasCompilerDiagnostic);
  assert.equal((await run()).diagnostics, 2);
  await warned;
  assert.deepEqual(published.find((item) => item.uri === reportUri).diagnostics.map(({ message }) => message), ['external diagnostic']);
  const clearedReport = nextDiagnostics((item) => item.uri === reportUri && !item.diagnostics.length);
  await writeFile(reportPath, 'changed externally\n');
  await clearedReport;
  assert.ok(hasCompilerDiagnostic(published.filter((item) => item.uri === source).at(-1)));

  await open(connection, dependencyUri, dependency);
  await connection.sendNotification('textDocument/didChange', {
    textDocument: { uri: dependencyUri, version: 2 }, contentChanges: [{ text: 'struct Unsaved {}' }],
  });
  assert.equal((await run()).diagnostics, 2);
  const cleared = nextDiagnostics((item) => item.uri === source && !hasCompilerDiagnostic(item));
  await writeFile(dependencyPath, 'struct Saved {}');
  await cleared;

  const release = join(root, 'release');
  compiler = { ...compiler, arguments: [...compiler.arguments, join(root, 'started'), release] };
  const watcher = watch(root, { persistent: false });
  t.after(() => watcher.close());
  const started = once(watcher, 'change');
  const running = run();
  assert.equal((await started)[1], 'started');
  const firstNewReport = published.length;
  await writeFile(dependencyPath, 'struct NewerSaved {}');
  await connection.sendNotification('workspace/didChangeWatchedFiles', { changes: [{ uri: dependencyUri, type: 2 }] });
  await writeFile(release, '');
  assert.equal((await running).cancelled, true);
  assert.ok(!published.slice(firstNewReport).some(hasCompilerDiagnostic));
});

test('compiler diagnostics follow directory deletion across independent runs', { timeout: 15000 }, async (t) => {
  const root = await fixture(t, {
    'source dir/model.thrift': 'struct Model {}',
    'source dir copy/keep.thrift': 'struct Keep {}',
  });
  const folder = join(root, 'source dir');
  const removed = join(folder, 'model.thrift');
  const kept = join(root, 'source dir copy/keep.thrift');
  const removedUri = pathToFileURL(removed).href;
  const keptUri = pathToFileURL(kept).href;
  const script = [
    'const [file, removed, kept, mode, marker, release] = process.argv.slice(1);',
    'const warn = (uri, text) => process.stderr.write(uri + ":1:1: warning: " + text + "\\n");',
    'if (mode === "late") {',
    '  const fs = require("node:fs");',
    '  fs.writeFileSync(marker, "");',
    '  const timer = setInterval(() => {',
    '    if (!fs.existsSync(release)) return;',
    '    clearInterval(timer);',
    '    warn(removed, "late removed target");',
    '  }, 20);',
    '} else {',
    '  warn(removed, file === removed ? "removed source" : "removed target");',
    '  warn(kept, file === removed ? "from removed source" : "keep");',
    '}',
  ].join('\n');
  let compiler = { path: process.execPath, arguments: ['-e', script, '${file}', removed, kept] };
  const { connection, nextDiagnostics, published } = await startServer(t, {
    rootUri: pathToFileURL(root).href,
    capabilities: { workspace: { configuration: true } },
  }, ({ items }) => items.map(() => ({ compiler })));
  await connection.sendRequest('moonbitThrift/validateWorkspaceWithCompiler', {});
  const messages = (uri) => published.filter((item) => item.uri === uri).at(-1)?.diagnostics.map(({ message }) => message).sort();
  assert.deepEqual(messages(removedUri), ['removed source', 'removed target']);
  assert.deepEqual(messages(keptUri), ['from removed source', 'keep']);

  const release = join(root, 'release');
  compiler = { ...compiler, arguments: [...compiler.arguments, 'late', join(root, 'started'), release] };
  const watcher = watch(root, { persistent: false });
  t.after(() => watcher.close());
  const started = once(watcher, 'change');
  const running = connection.sendRequest('moonbitThrift/runCompiler', { uri: keptUri });
  assert.equal((await started)[1], 'started');
  const cleared = nextDiagnostics((item) => item.uri === removedUri && item.diagnostics.length === 0);
  const retained = nextDiagnostics((item) => item.uri === keptUri && item.diagnostics.some(({ message }) => message === 'keep') && item.diagnostics.length === 1);
  const moved = join(root, 'moved');
  await rename(folder, moved);
  await connection.sendNotification('workspace/didChangeWatchedFiles', { changes: [
    { uri: pathToFileURL(folder).href, type: 3 }, { uri: pathToFileURL(moved).href, type: 1 },
  ] });
  await Promise.all([cleared, retained]);
  await writeFile(release, '');
  assert.equal((await running).diagnostics, 0);
  assert.deepEqual(messages(removedUri), []);
});

test('fbthrift compares typed collection values and resolves reserved IDs across files', { timeout: 15000 }, async (t) => {
  const shared = [
    'package "example.dev/shared"',
    'const i32 NUMBER = 1',
    'const list<i32> VALUES = [NUMBER, 2]',
    'const map<i32, i32> RANGES = {START: LIMIT, 25: 24, 32767: 32768, -32769: -32768}',
    'const i32 START = 10',
    'const i32 LIMIT = 15',
    'const list<i32> IDS = [NUMBER, 32768]',
    'const list<i32> ALIAS = IDS',
    'typedef i32 Number',
    'typedef map<Number, Number> Counts',
    'const Counts COUNT_A = {1: 2}',
    'const Counts COUNT_B = {1: 2}',
  ].join('\n');
  const source = [
    'package "example.dev/api"',
    'include "shared.thrift"',
    'include "thrift.thrift"',
    'typedef set<i32> Numbers',
    'const Numbers DUPLICATE_SET = [shared.NUMBER, 0x1, 2]',
    'const set<list<i32>> NESTED_SET = [shared.VALUES, [1, 2], [2, 1]]',
    'const map<i32, list<i32>> DUPLICATE_KEYS = {1: shared.VALUES, 0x1: [1, 2], +1: [2, 1]}',
    'const map<i32, shared.Counts> ALIASED_KEYS = {1: shared.COUNT_A, 0x1: shared.COUNT_B, +1: {1: 3}}',
    'struct Value { 1: i32 field }',
    'const map<string, Value> RECORDS = {"key": {field: 1}, \'key\': {"field": 1}, "key": {field: 2}}',
    'const list<i32> NOT_A_SET = [1, 1]',
    'const map<i32, string> RADIX = {010: "first", 0b1000: "second"}',
    'const i32 INVALID_OCTAL = 09',
    '@thrift.ReserveIds{ids = [shared.NUMBER]} struct Payload { 1: i32 reserved; 2: i32 permitted }',
    '@thrift.ReserveIds{id_ranges = {10: 15}} enum Status { RESERVED = 016; PERMITTED = 15 }',
    '@thrift.ReserveIds{ids = shared.ALIAS, id_ranges = shared.RANGES}',
    'struct Named { 1: i32 fromList; 14: i32 fromRange; 15: i32 permitted; 32767: i32 maximum }',
    '@thrift.ReserveIds{ids = shared.IDS} enum Wide { RESERVED = 32768 }',
    '@thrift.ReserveIds{ids = [-32769]} struct OutOfRange {}',
  ].join('\n');
  const root = await fixture(t, {
    'api.thrift': source, 'shared.thrift': shared,
    'thrift.thrift': 'package "facebook.com/thrift/annotation"\nstruct ReserveIds { 1: list<i32> ids; 2: map<i32, i32> id_ranges }',
  });
  const uri = pathToFileURL(join(root, 'api.thrift')).href;
  const { connection, diagnostics } = await startServer(t, {
    capabilities: { workspace: { configuration: true }, textDocument: { publishDiagnostics: { relatedInformation: true } } },
  }, ({ items }) => items.map(() => ({ dialect: 'fbthrift' })));
  await open(connection, uri, source);
  const document = TextDocument.create(uri, 'thrift', 1, source);
  const { diagnostics: found } = await diagnostics((item) => item.uri === uri && item.version === 1);
  const sharedUri = pathToFileURL(join(root, 'shared.thrift')).href;
  const sharedDocument = TextDocument.create(sharedUri, 'thrift', 0, shared);
  assert.deepEqual(found.map(({ code, severity, range, relatedInformation }) => {
    const location = relatedInformation?.[0]?.location;
    return [code, severity, document.getText(range),
      location && (location.uri === sharedUri ? sharedDocument : document).getText(location.range)];
  }), [
    ['invalid-number', 1, '09', undefined],
    ['duplicate-set-element', 2, '0x1', 'shared.NUMBER'],
    ['duplicate-set-element', 2, '[1, 2]', 'shared.VALUES'],
    ['duplicate-map-key', 2, '0x1', '1'],
    ['duplicate-map-key', 1, '+1', '1'],
    ['duplicate-map-key', 2, '0x1', '1'],
    ['duplicate-map-key', 1, '+1', '1'],
    ['duplicate-map-key', 2, "'key'", '"key"'],
    ['duplicate-map-key', 1, '"key"', '"key"'],
    ['duplicate-map-key', 1, '0b1000', '010'],
    ['reserved-id-use', 1, '1', undefined],
    ['reserved-id-use', 1, '016', undefined],
    ['reserved-id-out-of-range', 1, 'shared.ALIAS', '32768'],
    ['invalid-reserved-id-range', 1, 'shared.RANGES', '25: 24'],
    ['reserved-id-out-of-range', 1, 'shared.RANGES', '-32769: -32768'],
    ['reserved-id-use', 1, '1', undefined],
    ['reserved-id-use', 1, '14', undefined],
    ['reserved-id-use', 1, '32767', undefined],
    ['reserved-id-use', 1, '32768', undefined],
    ['reserved-id-out-of-range', 1, '-32769', undefined],
  ]);
});

test('dialect profiles validate packages, field policies, enum qualification, and thriftgo namespaces', { timeout: 15000 }, async (t) => {
  const source = [
    'package "example.dev/api"',
    'enum State { READY }',
    'const State CURRENT = READY',
    'struct Item { 1: required i32 id, 2: optional string label = "x" }',
    'union Choice { 1: i32 number = 1 }',
    'const float RATE = 1.25',
    'const float OVERFLOW = 1e40',
    'const list<float> INVALID = ["bad"]',
    'service Stream { i32, stream<i32> read() }',
    'service Duplex { sink<i32>, stream<i32> read() }',
  ].join('\n');
  const uri = 'untitled:dialect-policies';
  const strict = await startServer(t, { capabilities: { workspace: { configuration: true } } },
    ({ items }) => items.map(() => ({ dialect: 'fbthrift' })));
  await open(strict.connection, uri, source);
  const codes = (await strict.diagnostics((item) => item.uri === uri)).diagnostics.map(({ code }) => code);
  for (const code of ['deprecated-required-field', 'optional-field-default', 'union-field-default', 'unqualified-enum-value', 'missing-enum-value']) {
    assert.ok(codes.includes(code), `Missing ${code}: ${codes.join(', ')}`);
  }

  assert.deepEqual(codes.filter((code) => ['unresolved-type', 'value-type-mismatch', 'float-out-of-range'].includes(code)),
    ['float-out-of-range', 'value-type-mismatch']);
  assert.deepEqual((await completion(strict.connection, uri, source, 'float RATE', 3)).map(({ label }) => label), ['float']);
  const [ready] = await completion(strict.connection, uri, source, '= READY', '= RE'.length);
  assert.equal(ready.textEdit.newText, 'State.READY');
  assert.deepEqual((await completion(strict.connection, uri, source, 'i32, stream', 'i32, str'.length)).map(({ label }) => label), ['stream']);
  assert.deepEqual((await completion(strict.connection, uri, source, 'sink<i32>, stream', 'sink<i32>, '.length)).map(({ label }) => label), ['stream']);

  const missing = 'untitled:missing-package';
  await open(strict.connection, missing, 'struct MissingPackage {}');
  assert.ok((await strict.diagnostics((item) => item.uri === missing)).diagnostics.some(({ code }) => code === 'missing-package'));
  for (const [index, [name, invalid]] of [['example.com/_private', false], ['example.com/Upper.Name', true], ['ex-ample.com/path', true]].entries()) {
    const uri = `untitled:package-${index}`;
    await open(strict.connection, uri, `package "${name}"\nstruct Item {}`);
    assert.equal((await strict.diagnostics((item) => item.uri === uri)).diagnostics.some(({ code }) => code === 'invalid-package'), invalid);
  }

  const thriftgo = await startServer(t, { capabilities: { workspace: { configuration: true } } },
    ({ items }) => items.map(() => ({ dialect: 'thriftgo' })));
  await open(thriftgo.connection, 'untitled:thriftgo', 'struct GoType {}');
  assert.ok((await thriftgo.diagnostics((item) => item.uri === 'untitled:thriftgo')).diagnostics.some(({ code }) => code === 'missing-go-namespace'));
  const commentedGo = 'untitled:thriftgo-comment';
  await open(thriftgo.connection, commentedGo, 'namespace /* note */ go example\nstruct GoType {}');
  assert.deepEqual((await thriftgo.diagnostics((item) => item.uri === commentedGo)).diagnostics, []);
  const goNumbers = 'untitled:thriftgo-numbers';
  const goSource = [
    'namespace go example',
    'const i8 OCTAL = 0177',
    'const i64 INVALID_DIGIT = 09',
    'const i64 INVALID_PREFIX = 0b1010',
    'const i64 INVALID_SIGN = -0o10',
    'const i64 HEX = 0x10',
    'const map<i32, i32> VALUES = {010: 1, 8: 2}',
    'enum Flags { OCTAL = 010; EXPLICIT_OCTAL = 0o10; DECIMAL = 8; INVALID_DIGIT = 08; INVALID_PREFIX = 0b11 }',
    'struct Fields { 010: i32 decimal; 10: i32 alsoDecimal; +08: i32 eight; 0b10: i32 binary; 0x10: i32 hex; 0o10: i32 octal }',
  ].join('\n');
  await open(thriftgo.connection, goNumbers, goSource);
  const marked = async (server, uri, source) => {
    const document = TextDocument.create(uri, 'thrift', 1, source);
    return (await server.diagnostics((item) => item.uri === uri)).diagnostics.map(({ code, range }) => [code, document.getText(range)]);
  };
  assert.deepEqual(await marked(thriftgo, goNumbers, goSource), [
    ['invalid-number', '09'], ['invalid-number', '0b1010'], ['invalid-number', '-0o10'],
    ['duplicate-enum-value', '0o10'], ['duplicate-enum-value', '8'],
    ['invalid-number', '08'], ['invalid-number', '0b11'],
    ['duplicate-field-id', '10'], ['invalid-number', '0b10'], ['invalid-number', '0x10'], ['invalid-number', '0o10'],
    ['duplicate-map-key', '8'],
  ]);
  const apache = await startServer(t, { capabilities: { workspace: { configuration: true } } },
    ({ items }) => items.map(() => ({ dialect: 'apache' })));
  const apacheUri = 'untitled:apache';
  await open(apache.connection, apacheUri,
    'struct ApacheType { string first, 1: i32 positive, string second, -4: i32 legacy, string finalField }\n' +
    'service Api { void run(i32 first, 1: i32 explicitArg, i32 last) }');
  const apacheFound = (await apache.diagnostics((item) => item.uri === apacheUri)).diagnostics;
  assert.deepEqual(apacheFound.map(({ code }) => code), ['apache-nonpositive-field-id']);
  const hints = await apache.connection.sendRequest('textDocument/inlayHint', {
    textDocument: { uri: apacheUri }, range: { start: { line: 0, character: 0 }, end: { line: 3, character: 0 } },
  });
  assert.deepEqual(hints.map(({ label }) => label), ['-1:', '-2:', '-4:', '-1:', '-2:']);
  const apacheNumbers = 'untitled:apache-numbers';
  const apacheSource = [
    'const i32 INVALID_BINARY = 0b1010',
    'const i32 INVALID_OCTAL = 0o10',
    'const i32 HEX = -0x10',
    'const i32 LEADING_ZERO = 09',
    'enum Flags { DECIMAL = 010; TEN = 10; INVALID = 0b11 }',
    'struct Fields { 0x1: i32 hex; 0b10: i32 binary }',
  ].join('\n');
  await open(apache.connection, apacheNumbers, apacheSource);
  assert.deepEqual(await marked(apache, apacheNumbers, apacheSource), [
    ['invalid-number', '0b1010'], ['invalid-number', '0o10'], ['duplicate-enum-value', '10'],
    ['invalid-number', '0b11'], ['invalid-number', '0b10'],
  ]);
  const floating = 'const float VALUE = 1';
  await open(apache.connection, 'untitled:apache-float', floating);
  assert.deepEqual((await apache.diagnostics((item) => item.uri === 'untitled:apache-float')).diagnostics.map(({ code }) => code), ['unsupported-float']);
  assert.deepEqual(await completion(apache.connection, 'untitled:apache-float', floating, 'float', 3), []);
  await open(apache.connection, 'untitled:apache-named-float', 'struct float {}\nstruct Holder { 1: float value }');
  assert.deepEqual((await apache.diagnostics((item) => item.uri === 'untitled:apache-named-float')).diagnostics, []);
  const apacheCompletion = 'service Api { per }';
  await open(apache.connection, 'untitled:apache-rpc-completion', apacheCompletion);
  assert.deepEqual(await completion(apache.connection, 'untitled:apache-rpc-completion', apacheCompletion, 'per', 3), []);
});

test('fbthrift validates canonical boxing annotations and rejects non-void oneway RPCs', { timeout: 15000 }, async (t) => {
  const source = [
    'package "example.dev/api"',
    'include "thrift.thrift"',
    'struct Payload {}',
    'typedef Payload Alias',
    'struct Fields {',
    '  @thrift.Box 1: Payload needsOptional',
    '  @thrift.Box 2: optional Payload validBox',
    '  @thrift.InternBox 3: optional i32 badInternBox = 3',
    '  @thrift.InternBox 4: Alias validInternBox',
    '  @thrift.Box @thrift.InternBox 5: optional Payload conflicting',
    '}',
    'union Choice { @thrift.Box 1: Payload validUnionBox }',
    'enum State { INVALID = 0b02; IMPLICIT; EXPLICIT = 2 }',
    'service Api { oneway i32 wrong(); oneway void valid(); }',
  ].join('\n');
  const root = await fixture(t, {
    'api.thrift': source,
    'thrift.thrift': 'package "facebook.com/thrift/annotation"\nstruct Box {}\nstruct InternBox {}',
  });
  const uri = pathToFileURL(join(root, 'api.thrift')).href;
  const { connection, diagnostics } = await startServer(t, {
    initializationOptions: { dialect: 'fbthrift' },
  });
  await open(connection, uri, source);
  const doc = TextDocument.create(uri, 'thrift', 1, source);
  const marked = (await diagnostics((event) => event.uri === uri)).diagnostics.map(({ code, severity, range }) =>
    [code, severity, doc.getText(range)]);
  assert.deepEqual(marked.filter(([code]) => /box|oneway|missing-enum-value/.test(code)), [
    ['box-requires-optional', 1, 'thrift.Box'],
    ['intern-box-type', 1, 'i32'],
    ['intern-box-qualifier', 1, 'optional'],
    ['intern-box-default', 1, '3'],
    ['conflicting-box-annotations', 1, 'thrift.InternBox'],
    ['intern-box-qualifier', 1, 'optional'],
    ['oneway-nonvoid-return', 1, 'i32'],
    ['missing-enum-value', 1, 'IMPLICIT'],
  ]);
});

test('fbthrift checks transitive mixins, exception messages and strict field annotations', { timeout: 15000 }, async (t) => {
  const shared = [
    'package "example.dev/shared"',
    'include "thrift.thrift"',
    'struct Leaf { 1: string shared }',
    'typedef Leaf LeafAlias',
    'struct Middle { @thrift.Mixin 1: LeafAlias leaf }',
    'typedef Middle Mixed',
  ].join('\n');
  const source = [
    'package "example.dev/api"',
    'include "thrift.thrift"',
    'include "shared.thrift"',
    'struct Outer { @thrift.Mixin 1: shared.Mixed middle; 2: string shared }',
    'struct BadMixin { @thrift.Mixin 1: optional i32 number }',
    'union Choice { @thrift.Mixin 1: shared.Leaf leaf; 2: optional i32 opt; 3: required string req }',
    'struct Plain { @thrift.ExceptionMessage 1: string text }',
    'exception Bad { @thrift.ExceptionMessage 1: i32 code; @thrift.ExceptionMessage 2: string text }',
    'typedef binary MessageText',
    'exception Valid { @thrift.ExceptionMessage 1: MessageText text }',
    'struct Writes { @thrift.TerseWrite 1: optional i32 qualified; @thrift.TerseWrite 2: i32 valid }',
    'union TerseUnion { @thrift.TerseWrite 1: i32 data }',
    'struct Defaults {',
    '  @thrift.AllowUnsafeOptionalCustomDefaultValue 1: optional i32 noDefault',
    '  @thrift.AllowUnsafeOptionalCustomDefaultValue 2: optional i32 valid = 1',
    '  @thrift.AllowUnsafeUnionFieldCustomDefaultValue 3: i32 wrongOwner = 1',
    '}',
    'union AllowedDefault { @thrift.AllowUnsafeUnionFieldCustomDefaultValue 1: i32 value = 1 }',
  ].join('\n');
  const root = await fixture(t, {
    'api.thrift': source, 'shared.thrift': shared,
    'thrift.thrift': [
      'package "facebook.com/thrift/annotation"', 'struct Mixin {}', 'struct ExceptionMessage {}', 'struct TerseWrite {}',
      'struct AllowUnsafeOptionalCustomDefaultValue {}', 'struct AllowUnsafeUnionFieldCustomDefaultValue {}',
    ].join('\n'),
  });
  const uri = pathToFileURL(join(root, 'api.thrift')).href;
  const { connection, diagnostics } = await startServer(t, {
    initializationOptions: { dialect: 'fbthrift' }, capabilities: { textDocument: { publishDiagnostics: { relatedInformation: true } } },
  });
  await open(connection, uri, source);
  const found = (await diagnostics((event) => event.uri === uri)).diagnostics;
  const doc = TextDocument.create(uri, 'thrift', 1, source);
  const actual = found.map(({ code, severity, range }) => [code, severity, doc.getText(range)]);
  assert.deepEqual(actual, [
    ['union-field-qualifier', 1, 'optional'], ['union-field-qualifier', 1, 'required'],
    ['mixin-field-conflict', 1, 'shared'], ['invalid-mixin-type', 1, 'i32'], ['optional-mixin', 1, 'optional'],
    ['mixin-in-union', 1, 'thrift.Mixin'], ['exception-message-outside-exception', 1, 'thrift.ExceptionMessage'],
    ['invalid-exception-message-type', 1, 'i32'], ['duplicate-exception-message', 1, 'thrift.ExceptionMessage'],
    ['invalid-terse-write', 1, 'thrift.TerseWrite'], ['invalid-terse-write', 1, 'thrift.TerseWrite'],
    ['invalid-optional-default-annotation', 1, 'thrift.AllowUnsafeOptionalCustomDefaultValue'],
    ['invalid-union-default-annotation', 1, 'thrift.AllowUnsafeUnionFieldCustomDefaultValue'],
  ]);
  const [conflict] = found.find(({ code }) => code === 'mixin-field-conflict').relatedInformation;
  const sharedUri = pathToFileURL(join(root, 'shared.thrift')).href;
  assert.equal(conflict.location.uri, sharedUri);
  assert.equal(TextDocument.create(sharedUri, 'thrift', 0, shared).getText(conflict.location.range), 'shared');
});

test('LSP decodes compiler escapes and validates UUID values including references', { timeout: 15000 }, async (t) => {
  const fb = [
    'package "example.dev\\u002Fapi"',
    'include "ty\\u0070es.thrift"',
    'const i32 VALUE = types.VALUE',
    'const map<string, i32> UNICODE = {"\\u0061": 1, "a": 1, "\\xC3\\xA9": 2, "é": 2}',
    'const map<binary, i32> OCTETS = {"\\xff": 1, "\\xfe": 1, "�": 1, "\\xff": 1}',
    'const string BAD = "\\uD800"',
    'const string CONTINUED = "first\\\nsecond"',
  ].join('\n');
  const apache = [
    'typedef uuid Identifier',
    'const string BAD = "not-a-uuid"',
    'const Identifier INVALID = BAD',
    'const list<Identifier> MANY = ["bad", "{01234567-89AB-CDEF-0123-456789ABCDEF}"]',
    'const string HEX = "\\u0061"',
    'const string WRONG = "\\q"',
  ].join('\n');
  const root = await fixture(t, { 'fb.thrift': fb, 'apache.thrift': apache, 'types.thrift': 'const i32 VALUE = 1' });
  const uri = (path) => pathToFileURL(join(root, path)).href;
  const { connection, diagnostics } = await startServer(t, {
    rootUri: pathToFileURL(root).href,
    capabilities: { workspace: { configuration: true }, textDocument: { definition: { linkSupport: true } } },
  }, ({ items }) => items.map(({ scopeUri }) => ({ dialect: scopeUri === uri('apache.thrift') ? 'apache' : 'fbthrift' })));
  const inspect = async (path, source) => {
    await open(connection, uri(path), source);
    const document = TextDocument.create(uri(path), 'thrift', 1, source);
    return (await diagnostics((item) => item.uri === uri(path))).diagnostics.map(({ code, range }) => [code, document.getText(range)]);
  };
  assert.deepEqual(await inspect('fb.thrift', fb), [
    ['duplicate-map-key', '"a"'], ['duplicate-map-key', '"é"'], ['duplicate-map-key', '"\\xff"'],
    ['invalid-string-escape', '\\uD800'],
  ]);
  const outline = await connection.sendRequest('textDocument/documentSymbol', { textDocument: { uri: uri('fb.thrift') } });
  assert.equal(outline[0].name, 'example.dev/api');
  assertTarget(await definition(connection, uri('fb.thrift'), fb, 'types.VALUE', 'types.'.length), uri('types.thrift'), 'const i32 VALUE = 1', 'VALUE');
  const textDocument = { uri: uri('fb.thrift') };
  await connection.sendNotification('textDocument/didChange', { textDocument: { ...textDocument, version: 2 }, contentChanges: [{ text: 'package ""' }] });
  assert.equal((await connection.sendRequest('textDocument/documentSymbol', { textDocument }))[0].name, 'package');
  assert.deepEqual(await inspect('apache.thrift', apache), [
    ['invalid-uuid', 'BAD'], ['invalid-uuid', '"bad"'], ['invalid-string-escape', '\\u0061'], ['invalid-string-escape', '\\q'],
  ]);
});

test('LSP completes qualified fbthrift enum values and auto-imports interactions', { timeout: 15000 }, async (t) => {
  const source = [
    'package "example.dev/api"',
    'include "types.thrift"',
    'include "types.Shadowed.thrift"',
    'include "aliases.thrift"',
    'const types.State CURRENT = RE',
    'const types.Shadowed CAPTURED = LO',
    'const aliases.Status TRANSITIVE = OP',
    'const aliases.Status BARE = OPEN',
    'const types.Shadowed BARE_CAPTURED = LOST',
    'const aliases.Status MISSPELLED = OPN',
    'service Api { performs Rem; }',
    'service Child extends Rem {}',
  ].join('\n');
  const root = await fixture(t, {
    'api.thrift': source,
    'types.thrift': 'enum State { READY }\nenum Shadowed { LOST }',
    'types.Shadowed.thrift': 'const i32 LOST = 1',
    'aliases.thrift': 'include "transitive.thrift"\ntypedef transitive.Mode Status',
    'transitive.thrift': 'enum Mode { OPEN }',
    'rooms.thrift': 'interaction RemoteRoom {}\nservice RemoteService {}',
  });
  const uri = pathToFileURL(join(root, 'api.thrift')).href;
  const { connection, diagnostics } = await startServer(t, {
    rootUri: pathToFileURL(root).href, initializationOptions: { dialect: 'fbthrift' },
  });
  await open(connection, uri, source);
  const completeAt = (needle) => completion(connection, uri, source, needle, needle.length);
  const document = TextDocument.create(uri, 'thrift', 1, source);
  const [direct, ...otherValues] = await completeAt('CURRENT = RE');
  assert.deepEqual(otherValues, []);
  assert.equal(direct.textEdit.newText, 'types.State.READY');
  assert.equal(direct.additionalTextEdits, undefined);
  assert.deepEqual(await completeAt('CAPTURED = LO'), []);
  const [transitive] = await completeAt('TRANSITIVE = OP');
  assert.equal(transitive.textEdit.newText, 'transitive.Mode.OPEN');
  const applied = TextDocument.applyEdits(document, [...transitive.additionalTextEdits, transitive.textEdit]);
  assert.ok(applied.includes('include "transitive.thrift"'));
  assert.ok(applied.includes('TRANSITIVE = transitive.Mode.OPEN'));
  const found = (await diagnostics((item) => item.uri === uri)).diagnostics;
  const withInclude = source.replace('include "aliases.thrift"', 'include "aliases.thrift"\ninclude "transitive.thrift"');
  for (const [code, name, constant] of [['unqualified-enum-value', 'OPEN', 'BARE'], ['unresolved-value', 'OPN', 'MISSPELLED']]) {
    const diagnostic = found.find(({ code: id, range }) => id === code && document.getText(range) === name);
    assert.ok(diagnostic);
    const [fix] = await connection.sendRequest('textDocument/codeAction', {
      textDocument: { uri }, range: diagnostic.range, context: { diagnostics: [diagnostic] },
    });
    assert.equal(fix.isPreferred, true);
    assert.equal(TextDocument.applyEdits(document, fix.edit.changes[uri]),
      withInclude.replace(`${constant} = ${name}`, `${constant} = transitive.Mode.OPEN`));
  }
  const captured = found.find(({ code, range }) => code === 'unqualified-enum-value' && document.getText(range) === 'LOST');
  assert.ok(captured);
  assert.deepEqual(await connection.sendRequest('textDocument/codeAction', {
    textDocument: { uri }, range: captured.range, context: { diagnostics: [captured] },
  }), []);

  const interactions = await completeAt('performs Rem');
  assert.deepEqual(interactions.map(({ label }) => label), ['rooms.RemoteRoom']);
  assert.ok(TextDocument.applyEdits(document, [...interactions[0].additionalTextEdits, interactions[0].textEdit])
    .includes('performs rooms.RemoteRoom;'));
  assert.deepEqual((await completeAt('extends Rem')).map(({ label }) => label), ['rooms.RemoteService']);
});

test('deprecated metadata resolves the canonical annotation and reaches auto-import completion', { timeout: 15000 }, async (t) => {
  const fakeSource = [
    'include "fake.thrift"',
    '@fake.Deprecated struct NotOld {}',
    'const string Literal = " deprecated "',
    'struct Note {} (note = " deprecated ")',
    'struct Legacy {} (deprecated = "Use another type")',
    'enum State { STALE (deprecated), STABLE }',
    'const State CURRENT = ST',
  ].join('\n');
  const root = await fixture(t, {
    'scope.thrift': 'package "facebook.com/thrift/annotation"\nstruct Deprecated {}',
    'annotations.thrift': 'package "example.dev/annotations"\ninclude "scope.thrift"\n@scope.Deprecated struct Old {}',
    'fake.thrift': 'package "evil.example/annotations"\nstruct Deprecated {}',
    'fake-use.thrift': fakeSource,
    'auto.thrift': 'struct Auto { 1: Ol value }',
  });
  const fake = pathToFileURL(join(root, 'fake-use.thrift')).href;
  const auto = pathToFileURL(join(root, 'auto.thrift')).href;
  const { connection, diagnostics } = await startServer(t, {
    workspaceFolders: [{ uri: pathToFileURL(root).href, name: 'workspace' }],
    capabilities: { workspace: { configuration: true } },
  }, ({ items }) => items.map(() => ({})));
  await open(connection, fake, fakeSource);
  await diagnostics((item) => item.uri === fake);
  const symbols = await connection.sendRequest('textDocument/documentSymbol', { textDocument: { uri: fake } });
  assert.deepEqual(symbols.filter(({ tags }) => tags?.includes(1)).map(({ name, containerName }) => [name, containerName]),
    [['Legacy', undefined], ['STALE', 'State']]);
  const workspace = await connection.sendRequest('workspace/symbol', { query: 'NotOld' });
  assert.equal(workspace.find(({ name }) => name === 'NotOld').tags, undefined);
  const members = await completion(connection, fake, fakeSource, '= ST', '= ST'.length);
  assert.deepEqual(members.filter(({ label }) => !label.includes('.')).map(({ label, tags }) => [label, tags ?? []]),
    [['STALE', [1]], ['STABLE', []]]);

  const source = 'struct Auto { 1: Ol value }';
  await open(connection, auto, source);
  await diagnostics((item) => item.uri === auto);
  const items = await completion(connection, auto, source, 'Ol', 2);
  assert.deepEqual(items.find(({ label }) => label === 'annotations.Old').tags, [1]);
});

test('formatter wraps full long signatures, type arguments, and structured annotation bodies', { timeout: 15000 }, async (t) => {
  const source = [
    '@meta.Info{owner = "a very long owner name", reason = "a very long reason"} struct Annotated {}',
    'typedef map<string, list<VeryLongElementType>> LongIndex',
    'service Api {',
    'void longMethodName(1: string variable)',
    '}',
    'struct Record {',
    '  1: map<string, i32> veryLongNameForAFieldThatOverflows',
    '}',
  ].join('\n');
  const uri = 'untitled:format-wraps';
  const { connection } = await startServer(t, { capabilities: { workspace: { configuration: true } } },
    ({ items }) => items.map(() => ({ formatting: {
      maxLineLength: 40, wrapParameters: 'whenLong', wrapCollections: 'whenLong', wrapAnnotations: 'whenLong',
    } })));
  await open(connection, uri, source);
  const format = () => connection.sendRequest('textDocument/formatting', {
    textDocument: { uri }, options: { insertSpaces: false, tabSize: 4 },
  });
  const edits = await format();
  const formatted = TextDocument.applyEdits(TextDocument.create(uri, 'thrift', 1, source), edits);
  assert.ok(formatted.includes('@meta.Info{\n'));
  assert.ok(formatted.includes('map<\n'));
  assert.ok(formatted.includes('longMethodName(\n'));
  assert.ok(formatted.includes('1: map<\n'));
  await connection.sendNotification('textDocument/didChange', { textDocument: { uri, version: 2 }, contentChanges: [{ text: formatted }] });
  assert.deepEqual(await format(), []);
});

test('formatting discards edits when the document changes during configuration lookup', { timeout: 15000 }, async (t) => {
  const uri = 'untitled:format-versions';
  let gate;
  const { connection, diagnostics } = await startServer(t, { capabilities: { workspace: { configuration: true } } }, async ({ items }) => {
    if (gate) {
      const { started, release } = gate;
      gate = undefined;
      started.resolve();
      await release.promise;
    }
    return items.map(() => ({}));
  });
  await open(connection, uri, 'struct First{1:i32 field}');
  const request = { textDocument: { uri }, options: { insertSpaces: true, tabSize: 2 } };
  const methods = [
    ['textDocument/formatting', request],
    ['textDocument/rangeFormatting', { ...request, range: { start: { line: 0, character: 0 }, end: { line: 1, character: 0 } } }],
  ];
  for (const [index, [method, params]] of methods.entries()) {
    const version = index + 1;
    await diagnostics((item) => item.uri === uri && item.version === version);
    const started = Promise.withResolvers();
    const release = Promise.withResolvers();
    gate = { started, release };
    const pending = connection.sendRequest(method, params);
    await started.promise;
    await connection.sendNotification('textDocument/didChange', {
      textDocument: { uri, version: version + 1 }, contentChanges: [{ text: `struct Edited${version}{1:i64 changed}` }],
    });
    release.resolve();
    assert.deepEqual(await pending, []);
  }
});

test('LSP Hertz navigation finds generated handlers independently of filenames and preserves Thrift navigation', { timeout: 15000 }, async (t) => {
  const source = 'struct Req {}\nservice Api { Req Fetch(1: Req req) (api.get = "/items", api.handler_path = "v1/items") }';
  const signature = 'Fetch(\nctx stdctx.Context,\nc *hertzapp.RequestContext,\n)';
  const handler = '// func Fetch() {}\npackage items\nimport (stdctx "context"; hertzapp "github.com/cloudwego/hertz/pkg/app") // 中文 😀\nfunc ' + signature + ' {}\n';
  const root = await fixture(t, {
    'project/go.mod': 'module example.com/app\nrequire github.com/cloudwego/hertz v0.10.0\n',
    'project/.hertztool': 'handlerDir: "handlers"\n',
    'project/idl/api.thrift': source,
    'project/handlers/v1/items/custom_name.go': handler,
    'other/go.mod': 'module example.com/other\nrequire github.com/cloudwego/hertz v0.10.0\n',
    'other/handlers/v1/items/fetch.go': 'package items\nfunc Fetch() {}',
  });
  const uri = pathToFileURL(join(root, 'project/idl/api.thrift')).href;
  const toUri = (path) => pathToFileURL(join(root, 'project', path)).href;
  const { connection } = await startServer(t, {
    rootUri: pathToFileURL(root).href,
    capabilities: { textDocument: { definition: { linkSupport: true }, typeDefinition: { linkSupport: true } } },
  });
  await open(connection, uri, source);
  const links = await definition(connection, uri, source, 'Fetch');
  assert.equal(links.length, 1);
  assert.equal(links[0].targetUri, toUri('handlers/v1/items/custom_name.go'));
  assert.deepEqual(links[0].targetSelectionRange.start, { line: 3, character: 5 });
  assert.deepEqual(links[0].originSelectionRange.start, position(source, 'Fetch'));
  assertTarget(await definition(connection, uri, source, 'Req req'), uri, source, 'Req');
  assertTarget(await connection.sendRequest('textDocument/typeDefinition', { textDocument: { uri }, position: position(source, 'Fetch') }), uri, source, 'Req');
  assert.deepEqual(await connection.sendRequest('textDocument/implementation', { textDocument: { uri }, position: position(source, 'Fetch') }),
    [{ uri: links[0].targetUri, range: links[0].targetSelectionRange }]);
  const moved = '\n\n' + handler;
  await writeFile(join(root, 'project/handlers/v1/items/custom_name.go'), moved);
  assert.deepEqual((await definition(connection, uri, source, 'Fetch'))[0].targetSelectionRange.start, { line: 5, character: 5 });
  await writeFile(join(root, 'project/handlers/v1/items/custom_name.go'), moved.replace(signature, 'Fetch()'));
  assert.deepEqual(await definition(connection, uri, source, 'Fetch'), []);
  await rm(join(root, 'project/handlers/v1/items/custom_name.go'));
  assert.deepEqual(await definition(connection, uri, source, 'Fetch'), []);
});

test('LSP Hertz navigation does not infer manually registered handler directories', { timeout: 15000 }, async (t) => {
  const source = 'service Api { void Fetch() (api.get = "/items") }';
  const root = await fixture(t, {
    'go.mod': 'module example.com/app\nrequire github.com/cloudwego/hertz v0.10.0\n',
    'idl/api.thrift': source,
    'router.go': 'package main\nimport ("github.com/cloudwego/hertz/pkg/app/server"; handlers "example.com/app/biz/handler/items")\nfunc register(r *server.Hertz) { r.GET("/items", handlers.Fetch) }',
    'biz/handler/items/fetch.go': 'package items\nimport ("context"; "github.com/cloudwego/hertz/pkg/app")\nfunc Fetch(ctx context.Context, c *app.RequestContext) {}',
  });
  const uri = pathToFileURL(join(root, 'idl/api.thrift')).href;
  const { connection } = await startServer(t, { rootUri: pathToFileURL(root).href });
  await open(connection, uri, source);
  assert.deepEqual(await definition(connection, uri, source, 'Fetch'), []);
  assert.deepEqual(await connection.sendRequest('textDocument/implementation', { textDocument: { uri }, position: position(source, 'Fetch') }), []);
});

test('LSP Hertz navigation supports default service and method directories without handler paths', { timeout: 15000 }, async (t) => {
  const source = 'namespace go api.v1\nservice Api { void get_items() (api.get = "/items") void rootCall() (api.post = "/root") }';
  const noNamespace = 'service Api { void file_call() (api.get = "/files") }';
  const handler = (name) => `package handlers\nimport ("context"; "github.com/cloudwego/hertz/pkg/app")\nfunc ${name}(ctx context.Context, c *app.RequestContext) {}`;
  const root = await fixture(t, {
    'go.mod': 'module example.com/app\nrequire github.com/cloudwego/hertz v0.10.0\n',
    '.hz': 'hz version: v0.9.8\nhandlerDir: handlers\n',
    'idl/api.thrift': source, 'idl/no_namespace.thrift': noNamespace,
    'handlers/api/v1/service.go': handler('GetItems'),
    'handlers/method.go': handler('RootCall'),
    'handlers/no_namespace/service.go': handler('FileCall'),
    'handlers/other/service.go': handler('GetItems'),
  });
  const toUri = (path) => pathToFileURL(join(root, path)).href;
  const uri = toUri('idl/api.thrift');
  const { connection } = await startServer(t, { rootUri: toUri('') });
  await open(connection, uri, source);
  assertTarget(await definition(connection, uri, source, 'get_items'), toUri('handlers/api/v1/service.go'), handler('GetItems'), 'GetItems');
  assertTarget(await definition(connection, uri, source, 'rootCall'), toUri('handlers/method.go'), handler('RootCall'), 'RootCall');
  await open(connection, toUri('idl/no_namespace.thrift'), noNamespace);
  assertTarget(await definition(connection, toUri('idl/no_namespace.thrift'), noNamespace, 'file_call'),
    toUri('handlers/no_namespace/service.go'), handler('FileCall'), 'FileCall');
});

test('LSP Hertz navigation can be disabled at initialization and by resource configuration', { timeout: 15000 }, async (t) => {
  const source = 'struct Req {} service Api { Req Fetch() (api.handler_path = "items") }';
  const root = await fixture(t, {
    'go.mod': 'module example.com/app\nrequire github.com/cloudwego/hertz v0.10.0\n',
    'idl/api.thrift': source, 'biz/handler/items/fetch.go': 'package items\nimport ("context"; "github.com/cloudwego/hertz/pkg/app")\nfunc Fetch(ctx context.Context, c *app.RequestContext) {}',
  });
  const uri = pathToFileURL(join(root, 'idl/api.thrift')).href;
  const { connection: disabled } = await startServer(t, { rootUri: pathToFileURL(root).href, initializationOptions: { hertzNavigation: false } });
  await open(disabled, uri, source);
  assert.deepEqual(await definition(disabled, uri, source, 'Fetch'), []);
  await disabled.sendNotification('workspace/didChangeConfiguration', { settings: { moonbitThrift: { hertz: { navigation: true } } } });
  assert.equal((await definition(disabled, uri, source, 'Fetch')).length, 1);
  let enabled = false;
  const { connection } = await startServer(t, {
    rootUri: pathToFileURL(root).href, capabilities: { workspace: { configuration: true } },
  }, ({ items }) => items.map(({ section, scopeUri }) => {
    assert.equal(scopeUri, uri);
    return section === 'moonbitThrift.hertz.navigation' ? enabled : {};
  }));
  await open(connection, uri, source);
  assert.deepEqual(await definition(connection, uri, source, 'Fetch'), []);
  enabled = true;
  assert.equal((await definition(connection, uri, source, 'Fetch')).length, 1);
  enabled = false;
  assert.deepEqual(await connection.sendRequest('textDocument/implementation', { textDocument: { uri }, position: position(source, 'Fetch') }), []);
});
