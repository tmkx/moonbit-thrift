import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import test from 'node:test';
import { analyze, completionQuery, definitionQuery, definitionTarget, hoverQuery, hoverTarget } from '../.build/thrift-core.mjs';

function assertRanges(source, symbols, parent = { start: 0, end: source.length }) {
  for (const symbol of symbols) {
    assert.ok(symbol.span.start >= parent.start && symbol.span.end <= parent.end);
    assert.ok(symbol.span.start <= symbol.selection.start && symbol.selection.end <= symbol.span.end);
    assert.equal(source.slice(symbol.selection.start, symbol.selection.end), symbol.name === '<missing>' ? '' : symbol.name);
    assertRanges(source, symbol.children, symbol.span);
  }
}

test('compiled MoonBit analyzes sample IDLs without syntax errors', async () => {
  for (const path of ['types.thrift', 'service.thrift']) {
    const source = await readFile(new URL(`../examples/${path}`, import.meta.url), 'utf8');
    const result = JSON.parse(analyze(source));
    assert.deepEqual(result.diagnostics, []);
    assert.ok(result.symbols.length > 0);
    assertRanges(source, result.symbols);
  }
});

test('compiled navigation exports return objects or null rather than MoonBit option representations', () => {
  const source = 'struct Req {} service Api { void execute(1: Req req) }';
  const analysis = analyze(source);
  const query = JSON.parse(definitionQuery(analysis, source.indexOf('Req req')));
  assert.equal(query.name, 'Req');
  assert.equal(query.path, null);
  assert.deepEqual(query.target.selection, { start: 7, end: 10 });
  assert.deepEqual(JSON.parse(definitionTarget(JSON.stringify(JSON.parse(analysis).symbols), 'Req', 'type')), query.target);
  assert.equal(JSON.parse(definitionQuery(analysis, source.indexOf('execute'))), null);
});

test('legacy annotations preserve decoded values, ownership, ranges, and deprecation', () => {
  const source = [
    'struct Req { 1: string name (api.query = "name") } (description = "record", marker)',
    'service Api {',
    '  Req fetch(1: Req req (parameter = "only")) (',
    '    api.get = "/v1/items", api.handler_path = \'v1/it\\x65ms\', deprecated = "false"',
    '  )',
    '} (service_note = "api")',
  ].join('\n');
  const { symbols, diagnostics } = JSON.parse(analyze(source));
  assert.deepEqual(diagnostics, []);
  const entries = (symbol) => symbol.annotations.map(({ name, value }) => [name, value ?? null]);
  assert.deepEqual(entries(symbols[0]), [['description', 'record'], ['marker', null]]);
  assert.deepEqual(entries(symbols[0].children[0]), [['api.query', 'name']]);
  const method = symbols[1].children[0];
  assert.deepEqual(entries(method), [['api.get', '/v1/items'], ['api.handler_path', 'v1/items'], ['deprecated', 'false']]);
  assert.deepEqual(entries(method.children[0]), [['parameter', 'only']]);
  assert.deepEqual(entries(symbols[1]), [['service_note', 'api']]);
  assert.equal(method.deprecated, true);
  for (const symbol of [symbols[0], ...symbols[0].children, symbols[1], method, ...method.children]) {
    for (const annotation of symbol.annotations) {
      assert.ok(annotation.span.start >= symbol.span.start && annotation.span.end <= symbol.span.end);
      assert.ok(source.slice(annotation.span.start, annotation.span.end).startsWith(annotation.name));
    }
  }
});

test('JS FFI preserves UTF-16 spans and large integer source', () => {
  const source = '// 中文 😀\r\nconst i64 MAX = 9223372036854775807\r\nstruct User { 1: string name }';
  const result = JSON.parse(analyze(source));
  assert.deepEqual(result.diagnostics, []);
  assert.equal(result.symbols[0].name, 'MAX');
  assert.equal(result.symbols[1].selection.start, source.indexOf('User'));
  assertRanges(source, result.symbols);
});

test('compiled duplicate checks compare exact integer values', () => {
  const source = 'enum E { A = 9007199254740992, B = 9007199254740993, C = +0x20000000000001 }';
  const { diagnostics } = JSON.parse(analyze(source));
  assert.deepEqual(diagnostics.map(({ code, span }) => [code, source.slice(span.start, span.end)]), [
    ['enum-value-out-of-range', '9007199254740992'],
    ['enum-value-out-of-range', '9007199254740993'],
    ['duplicate-enum-value', '+0x20000000000001'],
    ['enum-value-out-of-range', '+0x20000000000001'],
  ]);
  assert.equal(diagnostics[2].message, 'Duplicate enum value 9007199254740993.');
});

test('compiled reference metadata distinguishes complete imports and the roots of throws types', () => {
  const source = 'include "other.thrift"\ninclude "types.inner.thrift"\ntypedef types.inner.Err Alias\nservice Api { void run() throws (1: list<Alias> errs, 2: Alias err) }\nstruct Draft { 1: other. }';
  const { symbols, references } = JSON.parse(analyze(source));
  const { path, name, prefix_span, name_span } = references[0].imported;
  assert.equal(path, 'types.inner.thrift');
  assert.equal(name, 'Err');
  assert.equal(source.slice(prefix_span.start, prefix_span.end), 'types.inner');
  assert.equal(source.slice(name_span.start, name_span.end), 'Err');
  assert.ok(!references.some((reference) => reference.name === 'other.'));
  const typeText = ({ type_span: { start, end } }) => source.slice(start, end);
  assert.equal(typeText(symbols[2]), 'types.inner.Err');
  assert.deepEqual(symbols[3].children[0].children.map(typeText), ['list<Alias>', 'Alias']);
});

test('compiled comment metadata and hover exports preserve documentation and raw source', () => {
  const source = '/**\r\n * A user record 😀.\r\n */\r\nstruct User {\r\n // Display name.\r\n string name\r\n}\r\nservice Api { User get() }';
  const serialized = analyze(source);
  const analysis = JSON.parse(serialized);
  assert.equal(analysis.symbols[0].documentation, 'A user record 😀.');
  assert.equal(analysis.symbols[0].children[0].documentation, 'Display name.');
  for (const comment of analysis.comments) assert.equal(source.slice(comment.span.start, comment.span.end), comment.text);
  const query = JSON.parse(hoverQuery(serialized, source.indexOf('User get')));
  assert.equal(query.path, null);
  assert.deepEqual(query.content, { signature: 'struct User', documentation: 'A user record 😀.' });
  assert.deepEqual(JSON.parse(hoverTarget(JSON.stringify(analysis.symbols), 'User', 'type')), query.content);
  assert.equal(JSON.parse(hoverQuery(serialized, source.indexOf('user record'))), null);
});

test('completion follows parser context and uses UTF-16 replacement spans', () => {
  function query(marked) {
    const offset = marked.indexOf('|');
    return JSON.parse(completionQuery(marked.replace('|', ''), offset));
  }
  const top = query('// 中文 😀\r\nstr|uct User {}');
  assert.equal(top.kind, 'keyword');
  assert.equal(top.prefix, 'str');
  assert.deepEqual(top.span, { start: '// 中文 😀\r\n'.length, end: '// 中文 😀\r\nstruct'.length });
  assert.ok(top.keywords.includes('struct'));
  assert.ok(!top.keywords.includes('string'));

  const field = query('struct User { 1: op|tional string name }');
  assert.equal(field.kind, 'type');
  assert.ok(field.keywords.includes('optional'));
  const nested = query('service API { list<map<string, types.|Request>> get() }');
  assert.equal(nested.prefix, 'types.');
  assert.equal('service API { list<map<string, types.Request>> get() }'.slice(nested.span.start, nested.span.end), 'types.Request');
  assert.ok(nested.keywords.includes('map'));
  assert.ok(!nested.keywords.includes('optional'));
  assert.equal(query('struct A { 1: types.| value }').prefix, 'types.');
  for (const marked of ['struct A { 1: types /* keep */ .| value }', 'struct A { 1: types . | value }']) {
    const spaced = query(marked);
    assert.equal(spaced.kind, 'type');
    assert.equal(spaced.prefix, 'types.');
    assert.equal(spaced.qualifier, 'types.');
    assert.deepEqual(spaced.span, { start: marked.indexOf('|'), end: marked.indexOf('|') });
  }
  assert.ok(query('service API { oneway | }').keywords.includes('void'));
  assert.ok(query('service API { void get(|) }').keywords.includes('required'));
  assert.ok(query('service API { void get() th| }').keywords.includes('throws'));
  const exception = query('service API { void get() throws (1: |) }');
  assert.equal(exception.kind, 'exception');
  assert.deepEqual(exception.keywords, []);
  assert.deepEqual(query('service API ex| {}').keywords, ['extends']);
  assert.equal(query('service API extends | {}').exclude, 'API');
  assert.equal(query('service API extends | {}').kind, 'service');

  for (const marked of ['// 中文 😀|', '# no|', '/* no|', 'struct User { 1: string na|me }', 'enum E { ME| }', 'const string text = "dir/|"']) {
    assert.equal(query(marked), null, marked);
  }
  const path = query('include "some dir/|unfinished.thrift"');
  assert.equal(path.kind, 'include');
  assert.equal(path.prefix, 'some dir/');
  assert.deepEqual(path.span, { start: 9, end: 35 });
  assert.equal(query("include 'unclosed|").prefix, 'unclosed');
  assert.equal(query('cpp_include "dir/|header.h"').kind, 'cpp-include');
  assert.equal(query('@meta.Con| struct User {}').kind, 'annotation');
  const namespace = query('namespace j|ava example.api');
  assert.equal(namespace.kind, 'namespace');
  assert.ok(namespace.keywords.includes('java'));
  const value = query('const list<Color> COLORS = [|]');
  assert.equal(value.kind, 'value');
  assert.deepEqual(value.value_context, { root: { name: 'list', args: [{ name: 'Color', args: [] }] }, path: ['item'] });
  const mapKey = query('const ValueByKey M = { KE|Y: "v" }');
  assert.deepEqual(mapKey.value_context, { root: { name: 'ValueByKey', args: [] }, path: ['key'] });
});

test('incomplete IDLs and Unicode comments retain valid ranges while typing', async () => {
  const sources = await Promise.all(['types.thrift', 'service.thrift'].map((path) => readFile(new URL(`../examples/${path}`, import.meta.url), 'utf8')));
  sources.push('/** 用户 😀\n * Documentation.\n */\nstruct User { string name } // 字段 😀');
  for (const source of sources) {
    for (let end = 0; end <= source.length; end++) {
      const prefix = source.slice(0, end);
      const { symbols, diagnostics, comments } = JSON.parse(analyze(prefix));
      assertRanges(prefix, symbols);
      for (const { span } of [...diagnostics, ...comments]) {
        assert.ok(span.start >= 0 && span.start <= span.end && span.end <= prefix.length);
      }
      for (const { span, text } of comments) assert.equal(prefix.slice(span.start, span.end), text);
    }
  }
});

test('deterministic malformed inputs terminate with valid ranges', () => {
  const pieces = ['struct', 'service', 'enum', 'list', 'map', 'string', 'i64', 'void', 'name', '(', ')', '{', '}', '[', ']', '<', '>', ':', '=', '1', ',', '"', '/', '😀', '\n'];
  let seed = 0x12345678;
  for (let iteration = 0; iteration < 300; iteration++) {
    const tokens = [];
    for (let i = 0; i < 40; i++) {
      seed = (Math.imul(seed, 1664525) + 1013904223) >>> 0;
      tokens.push(pieces[seed % pieces.length]);
    }
    const source = tokens.join(' ');
    const result = JSON.parse(analyze(source));
    assertRanges(source, result.symbols);
  }
});
