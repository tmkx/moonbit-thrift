import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import { createRequire } from 'node:module';
import test, { after } from 'node:test';
import textmate from 'vscode-textmate';
import oniguruma from 'vscode-oniguruma';

const require = createRequire(import.meta.url);
const wasm = await readFile(require.resolve('vscode-oniguruma/release/onig.wasm'));
await oniguruma.loadWASM(wasm.buffer.slice(wasm.byteOffset, wasm.byteOffset + wasm.byteLength));
const raw = await readFile(new URL('../syntaxes/thrift.tmLanguage.json', import.meta.url), 'utf8');
const registry = new textmate.Registry({
  onigLib: Promise.resolve({
    createOnigScanner: (patterns) => new oniguruma.OnigScanner(patterns),
    createOnigString: (text) => new oniguruma.OnigString(text),
  }),
  loadGrammar: async (scope) => scope === 'source.thrift' ? textmate.parseRawGrammar(raw, 'thrift.tmLanguage.json') : null,
});
const grammar = await registry.loadGrammar('source.thrift');
after(() => registry.dispose());

function scopesAt(source, needle) {
  const offset = source.indexOf(needle);
  assert.ok(offset >= 0, `Missing test token: ${needle}`);
  const prefix = source.slice(0, offset).split(/\r\n|\r|\n/);
  const lineNumber = prefix.length - 1;
  const character = prefix.at(-1).length;
  let stack = textmate.INITIAL;
  const lines = source.split(/\r\n|\r|\n/);
  for (let i = 0; i <= lineNumber; i++) {
    const result = grammar.tokenizeLine(lines[i], stack);
    stack = result.ruleStack;
    if (i === lineNumber) {
      return result.tokens.find((token) => token.startIndex <= character && character < token.endIndex)?.scopes ?? [];
    }
  }
  return [];
}

function assertMethod(source, needle) {
  const scopes = scopesAt(source, needle);
  assert.ok(scopes.includes('entity.name.function.thrift'), `Missing method scope for ${needle}: ${scopes.join(', ')}`);
}

function assertNotMethod(source, needle) {
  assert.ok(!scopesAt(source, needle).includes('entity.name.function.thrift'), `Unexpected method scope for ${needle}`);
}

test('TextMate highlights the supplied namespaced RPC method with annotations', () => {
  const source = 'service AgentService {\n    thread.ListThreadsV1Resp ListThreadsV1(1: thread.ListThreadsV1Req request) (api.get = "/v1/threads", api.handler_path = "v1/thread", api.category = "Thread");\n}';
  assertMethod(source, 'ListThreadsV1(');
  assert.ok(scopesAt(source, 'AgentService').includes('entity.name.type.thrift'));
  assert.ok(scopesAt(source, 'thread.ListThreadsV1Resp').includes('entity.name.type.thrift'));
  assert.ok(scopesAt(source, 'thread.ListThreadsV1Req').includes('entity.name.type.thrift'));
  assert.ok(!scopesAt(source, 'request)').includes('entity.name.type.thrift'));
  for (const needle of ['api.get', 'api.handler_path', 'api.category']) assert.ok(!scopesAt(source, needle).includes('entity.name.type.thrift'));
  for (const needle of ['thread.ListThreadsV1Req', 'request)', 'api.get', 'api.handler_path', '/v1/threads']) assertNotMethod(source, needle);
});

test('TextMate highlights multiline method names, containers, and oneway methods', () => {
  const source = 'service Api extends base.Api\n{\n  oneway\n  void\n  /* A ping method. */\n  ping\n  ()\n  map<string, list<thread.Reply>>\n  listReplies\n  (1: string request)\n  string.Reply namedPrefix()\n}';
  for (const needle of ['ping\n', 'listReplies\n', 'namedPrefix(']) assertMethod(source, needle);
  assert.ok(scopesAt(source, 'oneway').includes('keyword.control.thrift'));
  assertNotMethod(source, 'thread.Reply');
});

test('TextMate skips return-type annotations, cpp types, comments, and quoted method-like text', () => {
  const source = 'service Api {\n  list<thread.Reply> cpp_type "std::vector<Fake()>"\n  decorated /* Ignore() */ (1: string name (api.name = "Fake()")) (api.get = "FalseMethod()");\n  thread.Resp (cpp.name = "FakeType()") typedAnnotation()\n}';
  assertMethod(source, 'decorated');
  assertMethod(source, 'typedAnnotation(');
  for (const needle of ['cpp_type', 'Fake()', 'Ignore()', 'name (', 'api.name', 'FalseMethod()', 'FakeType()']) assertNotMethod(source, needle);
});

test('TextMate keeps struct fields and their annotations out of method scopes', () => {
  const source = 'struct LocalType {}\nstruct Fields {\n  1: string namespace (api.name = "NotMethod()"),\n  string service LocalType\n  value\n  2: map<string, string> defaults = {"key": "value"},\n}\nservice Api { void ping() }\nstruct After { string name }\nconst string AFTER = "ping()";';
  for (const needle of ['namespace (', 'service LocalType', 'value\n', 'NotMethod()', 'name }']) assertNotMethod(source, needle);
  assertMethod(source, 'ping() }');
  assert.ok(!scopesAt(source, 'AFTER').includes('meta.service.thrift'));
  assert.ok(!scopesAt(source, 'AFTER').includes('meta.function.signature.thrift'));
});

test('TextMate handles nested defaults, throws, Unicode comments, and several service blocks', () => {
  const source = '// 中文 😀\r\nservice A {\r\n  list<map<string, Reply>> first(1: map<string, string> input = {"key": "value"}) throws (1: Failure error) (api.get = "first()");\r\n  void second()\r\n}\r\nservice B { void third() }';
  for (const needle of ['first(1:', 'second()', 'third()']) assertMethod(source, needle);
  for (const needle of ['input =', 'error)', 'api.get', 'first()"']) assertNotMethod(source, needle);
});

test('TextMate preserves service context when header keywords and names span lines', () => {
  const source = 'service\n/* service header */\nAgentService\nextends base.Api\n{\n  thread.Resp\n  // Before the method name.\n  fetch\n  (1: thread.Req request)\n}';
  assert.ok(scopesAt(source, 'AgentService').includes('entity.name.type.thrift'));
  assertMethod(source, 'fetch\n');
  assertNotMethod(source, 'request)');
});

test('TextMate gives local, qualified, and container field types the same type scope as returns', () => {
  const source = 'struct Req {}\nstruct Resp {}\nstruct Envelope {\n  1: Req local_request,\n  2: thread.Req qualified_request,\n  3: list<string.Reply> replies,\n  4: map<string, set<Resp>> nested,\n  5: thread.Req (api.type = "Request") annotated_request,\n  6: string namespace (api.name = "Namespace"),\n}\nservice Api {\n  Resp execute(1: Req request, 2: map<string, list<thread.Resp>> result_map) throws (1: thread.Failure failure)\n}';
  for (const needle of ['Req local_request', 'thread.Req qualified_request', 'string.Reply', 'Resp>>', 'thread.Req (api.type', 'Resp execute', 'Req request', 'thread.Resp', 'thread.Failure']) {
    assert.ok(scopesAt(source, needle).includes('entity.name.type.thrift'), `Missing type scope: ${needle}`);
  }
  for (const needle of ['local_request,', 'qualified_request,', 'replies,', 'nested,', 'annotated_request,', 'namespace (', 'request,', 'result_map)', 'failure)', 'api.type', 'api.name']) {
    assert.ok(!scopesAt(source, needle).includes('entity.name.type.thrift'), `Non-type marked as type: ${needle}`);
  }
});

test('TextMate separates field IDs, requiredness, types, and names in records and RPCs', () => {
  const source = [
    'struct Envelope {',
    '  -0xA : required // required field',
    '    string title,',
    '  2: optional list<thread.Item> items,',
    '  3: string required,',
    '  4: string namespace,',
    '  5: optional.Entry custom,',
    '  6: map<i32, string> values = {7: "optional"},',
    '  7: list<float> samples,',
    '}',
    'service Api {',
    '  void fetch(1: required thread.Request request) throws (2: optional legacy.Failure failure)',
    '}',
  ].join('\n');
  assert.ok(scopesAt(source, '-0xA').includes('constant.numeric.integer.field-id.thrift'));
  for (const needle of ['required //', 'optional list', 'required thread.Request', 'optional legacy.Failure']) {
    assert.ok(scopesAt(source, needle).includes('keyword.other.requiredness.thrift'), `Missing requiredness for ${needle}`);
  }
  assert.ok(scopesAt(source, 'string title').includes('storage.type.thrift'));
  assert.ok(scopesAt(source, 'float>').includes('storage.type.thrift'));
  for (const needle of ['title,', 'items,', 'required,', 'namespace,', 'request)', 'failure)']) {
    assert.ok(scopesAt(source, needle).includes('variable.other.property.thrift'), `Missing field name scope for ${needle}`);
  }
  assert.ok(scopesAt(source, 'optional.Entry').includes('entity.name.type.thrift'));
  assert.ok(!scopesAt(source, '7:').includes('constant.numeric.integer.field-id.thrift'));
  assertMethod(source, 'fetch(');
});

test('TextMate highlights const and typedef declarations without consuming their following values or declarations', () => {
  const source = [
    'typedef',
    '  map<string,',
    '    list<thread.Req>> ByTopic',
    'typedef thread.Resp Response',
    'const double SCALE = 1e3',
    'const map<i32, thread.Req> REQUESTS = {0x2A: VALUE, 0o17: VALUE}',
    'const string MULTILINE = "first' + '\\',
    'struct InsideDouble {}"',
    "const string SINGLE = 'first" + '\\',
    "struct InsideSingle {}'",
    'const string UNTERMINATED = "two backslashes' + '\\\\',
    'typedef i32',
    'struct Following {}',
  ].join('\n');
  for (const needle of ['ByTopic', 'Response']) assert.ok(scopesAt(source, needle).includes('entity.name.type.alias.thrift'));
  for (const needle of ['SCALE', 'REQUESTS']) assert.ok(scopesAt(source, needle).includes('variable.other.constant.thrift'));
  for (const needle of ['map<string', 'double SCALE']) assert.ok(scopesAt(source, needle).includes('storage.type.thrift'));
  for (const needle of ['thread.Req>>', 'thread.Resp Response', 'thread.Req> REQUESTS']) assert.ok(scopesAt(source, needle).includes('entity.name.type.thrift'));
  assert.ok(scopesAt(source, '1e3').includes('constant.numeric.thrift'));
  assert.ok(scopesAt(source, '0x2A').includes('constant.numeric.thrift'));
  assert.ok(scopesAt(source, '0o17').includes('constant.numeric.thrift'));
  assert.ok(!scopesAt(source, 'VALUE').includes('variable.other.constant.thrift'));
  assert.ok(scopesAt(source, 'InsideDouble').includes('string.quoted.double.thrift'));
  assert.ok(scopesAt(source, 'InsideSingle').includes('string.quoted.single.thrift'));
  assert.ok(scopesAt(source, 'Following').includes('entity.name.type.thrift'));
  assert.ok(!scopesAt(source, 'Following').includes('meta.typedef.thrift'));
});

test('TextMate keeps primitive types, enum members, and map defaults out of custom type scopes', () => {
  const source = 'enum State { FIRST SECOND }\nstruct Req {}\nstruct Data {\n  1: string text,\n  2: map<string, i32> values = {Key.ONE: Value.ONE},\n}\nservice Api { string execute(1: string request, 2: string.Req qualified_request) (api.category = "State") }';
  for (const needle of ['string text', 'string execute', 'string request']) assert.ok(scopesAt(source, needle).includes('storage.type.thrift'));
  assert.ok(scopesAt(source, 'string.Req').includes('entity.name.type.thrift'));
  for (const member of ['FIRST', 'SECOND']) assert.ok(scopesAt(source, member).includes('variable.other.enummember.thrift'));
  for (const needle of ['FIRST', 'SECOND', 'Key.ONE', 'Value.ONE', 'api.category', 'request,', 'qualified_request)']) assert.ok(!scopesAt(source, needle).includes('entity.name.type.thrift'), `Non-type marked as type: ${needle}`);
});

test('TextMate highlights legacy types and does not mistake structured annotations for RPC methods', () => {
  const source = [
    'php_namespace "Legacy"',
    'xsd_namespace "urn:legacy"',
    'senum Color { "red" }',
    '@meta.Config{value = {id = 1}}',
    'struct Payload { 1: slist names }',
    'service Api {',
    '  @meta.Rpc{nested = {fake = "notAMethod()"}}',
    '  void run(@meta.Parameter 1: Payload input)',
    '}',
  ].join('\n');
  for (const keyword of ['php_namespace', 'xsd_namespace']) assert.ok(scopesAt(source, keyword).includes('keyword.control.thrift'));
  assert.ok(scopesAt(source, 'senum').includes('keyword.declaration.thrift'));
  assert.ok(scopesAt(source, 'red').includes('string.quoted.double.thrift'));
  assert.ok(scopesAt(source, 'slist').includes('storage.type.thrift'));
  for (const annotation of ['meta.Config', 'meta.Rpc', 'meta.Parameter']) {
    assert.ok(scopesAt(source, annotation).includes('entity.name.type.annotation.thrift'));
    assertNotMethod(source, annotation);
  }
  assertNotMethod(source, 'notAMethod');
  assertMethod(source, 'run(');
});

test('TextMate highlights packages interactions performs and streaming methods', () => {
  const source = [
    'package "example.dev/chat"',
    'struct Message {}',
    'interaction Chat {',
    '  readonly stream<Message> follow()',
    '}',
    'service Api {',
    '  performs Chat;',
    '  idempotent Message, sink<Message, Message>, stream<Message> sync()',
    '  Chat, /* initial response */ Message, stream<Message> start()',
    '}',
  ].join('\n');
  for (const keyword of ['package', 'interaction', 'performs', 'readonly', 'idempotent']) {
    assert.ok(scopesAt(source, keyword).includes('keyword.control.thrift') ||
      scopesAt(source, keyword).includes('keyword.declaration.thrift'), keyword);
  }
  for (const type of ['stream<Message', 'sink<Message']) assert.ok(scopesAt(source, type).includes('storage.type.thrift'));
  assert.ok(scopesAt(source, 'Chat;').includes('entity.name.type.thrift'));
  assertMethod(source, 'follow()');
  assertMethod(source, 'sync()');
  assertMethod(source, 'start()');
  assert.ok(scopesAt(source, 'Message, stream').includes('entity.name.type.thrift'));
  assertNotMethod(source, 'Message, sink');
});
