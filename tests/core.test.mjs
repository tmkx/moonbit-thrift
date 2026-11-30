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
  assert.equal(diagnostics.length, 1);
  assert.equal(diagnostics[0].code, 'duplicate-enum-value');
  assert.equal(diagnostics[0].message, 'Duplicate enum value 9007199254740993.');
  assert.equal(source.slice(diagnostics[0].span.start, diagnostics[0].span.end), '+0x20000000000001');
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
  assert.ok(query('service API { oneway | }').keywords.includes('void'));
  assert.ok(query('service API { void get(|) }').keywords.includes('required'));
  assert.ok(query('service API { void get() th| }').keywords.includes('throws'));
  assert.ok(query('service API { void get() throws (1: |) }').keywords.includes('string'));
  assert.deepEqual(query('service API ex| {}').keywords, ['extends']);
  assert.equal(query('service API extends | {}').exclude, 'API');
  assert.equal(query('service API extends | {}').kind, 'service');

  for (const marked of ['// 中文 😀|', '# no|', '/* no|', 'struct User { 1: string na|me }', 'enum E { ME| }', 'const string text = "dir/|"', 'cpp_include "dir/|"']) {
    assert.equal(query(marked), null, marked);
  }
  const path = query('include "some dir/|unfinished.thrift"');
  assert.equal(path.kind, 'include');
  assert.equal(path.prefix, 'some dir/');
  assert.deepEqual(path.span, { start: 9, end: 35 });
  assert.equal(query("include 'unclosed|").prefix, 'unclosed');
});

test('partially typed Unicode documentation remains analyzable', () => {
  const source = '/** 用户 😀\n * Documentation.\n */\nstruct User { string name } // 字段 😀';
  for (let end = 0; end <= source.length; end++) {
    const prefix = source.slice(0, end);
    const analysis = JSON.parse(analyze(prefix));
    assertRanges(prefix, analysis.symbols);
    for (const comment of analysis.comments) {
      assert.ok(comment.span.start >= 0 && comment.span.end <= prefix.length);
      assert.equal(prefix.slice(comment.span.start, comment.span.end), comment.text);
    }
  }
});

test('all prefixes of a real IDL remain analyzable while typing', async () => {
  for (const path of ['types.thrift', 'service.thrift']) {
    const source = await readFile(new URL(`../examples/${path}`, import.meta.url), 'utf8');
    for (let end = 0; end <= source.length; end++) {
      const prefix = source.slice(0, end);
      const result = JSON.parse(analyze(prefix));
      assertRanges(prefix, result.symbols);
      for (const diagnostic of result.diagnostics) {
        assert.ok(diagnostic.span.start >= 0);
        assert.ok(diagnostic.span.end >= diagnostic.span.start);
        assert.ok(diagnostic.span.end <= prefix.length);
      }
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
