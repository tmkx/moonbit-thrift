import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import test from 'node:test';
import { analyze, definitionQuery, definitionTarget } from '../.build/thrift-core.mjs';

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
