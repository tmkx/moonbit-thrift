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

test('compiled definition and hover exports preserve the JSON boundary', () => {
  const source = 'struct Req {} service Api { void execute(1: Req req) }';
  const analysis = analyze(source);
  const query = JSON.parse(definitionQuery(analysis, source.indexOf('Req req')));
  assert.equal(query.name, 'Req');
  assert.equal(query.path, null);
  assert.deepEqual(query.target.selection, { start: 7, end: 10 });
  assert.deepEqual(JSON.parse(definitionTarget(JSON.stringify(JSON.parse(analysis).symbols), 'Req', 'type')), query.target);
  assert.equal(JSON.parse(definitionQuery(analysis, source.indexOf('execute'))), null);
  const hovered = JSON.parse(hoverQuery(analysis, source.indexOf('Req req')));
  assert.equal(hovered.path, null);
  assert.deepEqual(hovered.content, { signature: 'struct Req', documentation: '' });
  assert.deepEqual(JSON.parse(hoverTarget(JSON.stringify(JSON.parse(analysis).symbols), 'Req', 'type')), hovered.content);
  for (const query of [definitionQuery, hoverQuery]) assert.equal(JSON.parse(query('{}', 0)), null);
  for (const target of [definitionTarget, hoverTarget]) assert.equal(JSON.parse(target('invalid JSON', 'Req', 'type')), null);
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

test('compiled completion preserves UTF-16 spans, value contexts, and null results', () => {
  function query(marked) {
    const offset = marked.indexOf('|');
    return JSON.parse(completionQuery(marked.replace('|', ''), offset));
  }
  const top = query('// 中文 😀\r\nstr|uct User {}');
  assert.equal(top.kind, 'keyword');
  assert.equal(top.prefix, 'str');
  assert.deepEqual(top.span, { start: '// 中文 😀\r\n'.length, end: '// 中文 😀\r\nstruct'.length });
  const mapKey = query('const ValueByKey M = { KE|Y: "v" }');
  assert.deepEqual(mapKey.value_context, { root: { name: 'ValueByKey', args: [] }, path: ['key'] });
  assert.equal(query('// 中文 😀|'), null);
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
