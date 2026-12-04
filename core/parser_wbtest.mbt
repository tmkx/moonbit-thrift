///|
test "all declaration forms and hierarchical symbols" {
  let source =
    #|include "types.thrift"
    #|cpp_include "types.h"
    #|namespace * example.common
    #|namespace py.twisted example.async
    #|typedef map<string, list<i64>> Index
    #|const i64 MAX = 9223372036854775807
    #|enum State { UNKNOWN = 0, READY = 1 }
    #|struct User { 1: required i64 id; 2: optional State state = State.UNKNOWN }
    #|union Result { 1: User user, 2: string error }
    #|exception Failure { 1: string message }
    #|service Api extends base.Api {
    #|  User find(1: i64 id) throws (1: Failure failure),
    #|  oneway void ping()
    #|}
  let result = analyze(source)
  assert_eq(result.diagnostics.length(), 0)
  assert_eq(result.symbols.length(), 11)
  assert_eq(result.symbols[4].detail, "map<string, list<i64>>")
  assert_eq(result.symbols[7].children[0].name, "id")
  assert_eq(result.symbols[10].children[0].children[0].kind, "parameter")
  assert_eq(result.symbols[10].children[0].children[1].kind, "throw")
}

///|
test "typed syntax tree retains container types" {
  let result = parse("struct X { 1: map<string, list<set<i64>>> values }")
  assert_eq(result.diagnostics.length(), 0)
  assert_eq(result.nodes[0].kind, Struct)
  assert_eq(
    result.nodes[0].children[0].type_,
    Some(Map(Named("string"), List(Set(Named("i64"))))),
  )
}

///|
test "modern packages interactions performs and streaming methods" {
  let source =
    #|@scope.Program
    #|package "example.dev/chat"
    #|exception Failure {}
    #|struct Message {}
    #|struct Ack {}
    #|interaction Chat {
    #|  readonly stream<Message throws (1: Failure failure)> subscribe(1: i64 cursor)
    #|}
    #|service Api {
    #|  performs Chat;
    #|  idempotent Message, sink<Message throws (1: Failure input), Ack>, stream<Message> sync()
    #|}
  let result = analyze(source)
  assert_eq(result.diagnostics.length(), 0)
  assert_eq(result.symbols[0].kind, "package")
  assert_eq(result.symbols[4].kind, "interaction")
  assert_eq(result.symbols[4].children[0].detail, "stream<Message>")
  assert_eq(
    result.symbols[4].children[0].children.map(fn(child) { child.kind }),
    ["throw", "parameter"],
  )
  assert_eq(result.symbols[5].children[0].kind, "performs")
  assert_eq(
    result.symbols[5].children[1].detail,
    "Message, sink<Message, Ack>, stream<Message>",
  )
  assert_eq(
    result.references.map(fn(reference) { (reference.kind, reference.name) }),
    [
      ("type", "scope.Program"),
      ("type", "Message"),
      ("type", "Failure"),
      ("type", "Chat"),
      ("type", "Message"),
      ("type", "Message"),
      ("type", "Failure"),
      ("type", "Ack"),
      ("type", "Message"),
    ],
  )
}

///|
test "Apache FieldName keyword alternatives work after a field type" {
  let names = [
    "namespace", "cpp_include", "include", "void", "bool", "byte", "i8", "i16", "i32",
    "i64", "double", "string", "binary", "uuid", "map", "list", "set", "oneway",
    "async", "typedef", "struct", "union", "exception", "extends", "throws", "service",
    "enum", "const", "required", "optional",
  ]
  let source = StringBuilder()
  source.write_string("struct Keywords {\n")
  for i in 0..<names.length() {
    source.write_string("  \{i + 1}: optional string \{names[i]},\n")
  }
  source.write_string("}")
  let result = analyze(source.to_string())
  assert_eq(result.diagnostics.length(), 0)
  assert_eq(result.symbols[0].children.map(fn(field) { field.name }), names)
}

///|
test "keyword field names apply to unions, exceptions, parameters, and throws" {
  let source =
    #|struct Payload { 1: string namespace }
    #|union Result { 1: string include }
    #|exception Failure { 1: string throws }
    #|service Api {
    #|  void invoke(1: string namespace, 2: Payload struct) throws (1: Failure namespace)
    #|}
  let result = analyze(source)
  assert_eq(result.diagnostics.length(), 0)
  assert_eq(result.symbols[1].children[0].name, "include")
  assert_eq(result.symbols[2].children[0].name, "throws")
  assert_eq(
    result.symbols[3].children[0].children.map(fn(field) { field.name }),
    ["namespace", "struct", "namespace"],
  )
}

///|
test "FieldName keyword exceptions remain rejected and declaration names stay strict" {
  for
    name in [
      "cpp_type", "xsd_all", "xsd_optional", "xsd_nillable", "xsd_attrs", "true",
      "false",
    ] {
    assert_true(
      analyze("struct Invalid { 1: string \{name} }").diagnostics.length() > 0,
    )
  }
  assert_true(analyze("struct namespace {}").diagnostics.length() > 0)
  assert_true(analyze("typedef i32 namespace").diagnostics.length() > 0)
  assert_eq(
    analyze("namespace go example\nstruct Valid { string namespace }").diagnostics.length(),
    0,
  )
}

///|
test "keyword field names do not swallow following declarations during recovery" {
  for
    declaration in [
      "struct Good { i32 id }", "union Good { i32 id }", "exception Good { string message }",
      "enum Good { VALUE = 0 }", "service Good extends base.Api { void ping() }",
    ] {
    let result = analyze("struct Broken { 1: string\n\{declaration}")
    assert_true(result.diagnostics.length() > 0)
    assert_eq(result.symbols.length(), 2)
    assert_eq(result.symbols[1].name, "Good")
  }
}

///|
test "keyword field names allow omitted separators and multiline names" {
  let result = analyze(
    "struct User {} struct Holder { string struct User value string\nnamespace }",
  )
  assert_eq(result.diagnostics.length(), 0)
  assert_eq(result.symbols[1].children.map(fn(field) { field.name }), [
    "struct", "value", "namespace",
  ])
}

///|
test "constants, comments, strings, and annotations" {
  let source =
    #|# hash comment
    #|// line comment
    #|/* block comment */
    #|const map<string, list<double>> VALUES = {"a": [1.2, -2e3, +.5]}
    #|const string TEXT = 'escaped \' quote'
    #|const bool ENABLED = true
    #|const i32 HEX = 0xFF
    #|struct X {
    #|  1: string name = "中文 😀" (api.name = "name"),
    #|  2: list<i32> values = [1; 2; 3],
    #|} (description = "sample", marker)
  assert_eq(analyze(source).diagnostics.length(), 0)
}

///|
test "legacy cpp and xsd syntax" {
  let source =
    #|typedef map cpp_type "Index" <string, i64> Index
    #|typedef list<i32> cpp_type "std::vector<int32_t>" Integers
    #|struct X xsd_all {
    #|  1: string name xsd_optional xsd_nillable xsd_attrs { 1: i32 id }
    #|}
  assert_eq(analyze(source).diagnostics.length(), 0)
}

///|
test "empty document and optional separators" {
  assert_eq(analyze("").diagnostics.length(), 0)
  assert_eq(analyze("struct A {} struct B {};").symbols.length(), 2)
  assert_eq(analyze("struct A { string a i32 b }").diagnostics.length(), 0)
}

///|
test "missing closing brace preserves the next declaration" {
  let result = analyze(
    "struct Broken { 1: string name\nstruct Good { 1: i32 id }",
  )
  assert_true(result.diagnostics.length() > 0)
  assert_eq(result.symbols.length(), 2)
  assert_eq(result.symbols[0].children[0].name, "name")
  assert_eq(result.symbols[1].name, "Good")
}

///|
test "incomplete container preserves subsequent fields" {
  let result = analyze("struct X { 1: map<string,\n2: i32 good\n}")
  assert_true(result.diagnostics.length() > 0)
  assert_eq(result.symbols[0].children.length(), 1)
  assert_eq(result.symbols[0].children[0].name, "good")
  let default_value = analyze(
    "struct X { 1: list<i32> broken = [1,\n+2: string good\n}",
  )
  assert_true(
    default_value.diagnostics.any(fn(item) { item.message == "Expected ']'." }),
  )
  assert_eq(default_value.symbols[0].children.map(fn(field) { field.name }), [
    "broken", "good",
  ])
}

///|
test "incomplete service preserves subsequent declarations" {
  let result = analyze("service Api { void ping(1: i32 id\nstruct Next {}")
  assert_true(result.diagnostics.length() > 0)
  assert_eq(result.symbols[0].name, "Api")
  assert_eq(result.symbols[1].name, "Next")
  let defaults =
    #|service Api {
    #|  void fromList(1: list<i32> items = [1)
    #|  void fromMap(1: map<i32, i32> items = {1: 2)
    #|  void fromRecord(1: Box item = Box {id = 1)
    #|  void next()
    #|}
  assert_eq(analyze(defaults).symbols[0].children.map(fn(rpc) { rpc.name }), [
    "fromList", "fromMap", "fromRecord", "next",
  ])
}

///|
test "missing names do not consume declaration keywords" {
  let result = analyze("typedef i32\nstruct Next {}")
  assert_true(result.diagnostics.length() > 0)
  assert_eq(result.symbols[1].name, "Next")
}

///|
test "qualified names may contain keyword components" {
  let result = analyze(
    "namespace go example.service\nstruct X { 1: common.struct name }",
  )
  assert_eq(result.diagnostics.length(), 0)
  assert_eq(result.symbols[0].name, "example.service")
  assert_eq(result.symbols[1].children[0].detail, "common.struct")
}

///|
test "incomplete qualified names retain their source selection" {
  let result = analyze("namespace go example.")
  assert_true(result.diagnostics.length() > 0)
  assert_eq(result.symbols[0].name, "example.")
  assert_eq(result.symbols[0].selection, { start: 13, end: 21, })
}

///|
test "strings recover at line boundaries" {
  let result = analyze("const string X = \"unterminated\nstruct Next {}")
  assert_eq(result.diagnostics[0].code, "unterminated-string")
  assert_eq(result.symbols[1].name, "Next")
}

///|
test "unterminated comments report the original source range" {
  let result = analyze("struct Good {}\n/* unfinished")
  assert_eq(result.symbols[0].name, "Good")
  assert_eq(result.diagnostics[0].code, "unterminated-comment")
  assert_eq(result.diagnostics[0].span.start, 15)
}

///|
test "UTF-16 spans with BOM, emoji, CRLF, and comments" {
  let source = "\uFEFF// 中文 😀\r\nstruct User { 1: string name }"
  let result = analyze(source)
  assert_eq(result.diagnostics.length(), 0)
  assert_eq(result.symbols[0].selection, { start: 18, end: 22, })
  assert_eq(
    source[result.symbols[0].selection.start:result.symbols[0].selection.end].to_owned(),
    "User",
  )
}

///|
test "unexpected emoji spans cover both UTF-16 code units" {
  let result = analyze("😀 struct Next {}")
  assert_eq(result.diagnostics[0].span, { start: 0, end: 2, })
  assert_eq(result.symbols[0].name, "Next")
}

///|
test "analysis reports duplicate declarations, fields, enum members and methods" {
  let source =
    #|struct Item { -01: string namespace, -0x1: i32 namespace }
    #|typedef Item Item
    #|enum Mode { ZERO = -0, ZERO = +0x0, NEXT = 1 }
    #|service Api {
    #|  void run(1: i32 arg, +0X01: i32 arg) throws (1: Failure arg, 01: Failure err)
    #|  void run()
    #|}
    #|enum Mixed { A = 5, B, C = 6 }
    #|enum Implicit { A = 5, B = 4, C }
  assert_eq(parse(source).diagnostics.length(), 0)
  let result = analyze(source)
  assert_eq(
    result.diagnostics.map(fn(d) {
      (d.code, source[d.span.start:d.span.end].to_owned())
    }),
    [
      ("duplicate-field-id", "-0x1"),
      ("duplicate-field-name", "namespace"),
      ("duplicate-declaration", "Item"),
      ("duplicate-enum-member", "ZERO"),
      ("duplicate-enum-value", "+0x0"),
      ("duplicate-field-id", "+0X01"),
      ("duplicate-field-name", "arg"),
      ("duplicate-field-id", "01"),
      ("duplicate-method-name", "run"),
      ("duplicate-enum-value", "6"),
      ("duplicate-enum-value", "C"),
    ],
  )
  assert_eq(result.symbols[0].children.length(), 2)
  assert_eq(result.symbols[4].children.map(fn(child) { child.enum_value }), [
    Some(5),
    Some(6),
    Some(6),
  ])
}

///|
test "duplicate checks keep fields, methods, and enums in their own scopes" {
  let source =
    #|namespace go shared
    #|namespace java shared
    #|include "missing.thrift"
    #|include "missing.thrift"
    #|struct Item { 1: i32 name xsd_attrs { 1: i32 name }, string a, string b, 4: i32 Name }
    #|union U { 1: i32 name }
    #|exception Failure { 1: string name }
    #|enum State { FIRST, SECOND = 1 }
    #|enum OtherState { SECOND = 0 }
    #|service Api {
    #|  void run(1: i32 name) throws (1: Failure name)
    #|  void Run(1: i32 name) throws (1: Failure name)
    #|}
    #|service OtherApi extends Api { void run(1: i32 name) }
  assert_eq(analyze(source).diagnostics.length(), 0)
  let nested = analyze(
    "struct Item { 1: string name xsd_attrs { 1: i32 name, 1: i32 name } }",
  )
  assert_eq(nested.diagnostics.map(fn(d) { d.code }), [
    "duplicate-field-id", "duplicate-field-name",
  ])
  assert_eq(nested.symbols[0].children.length(), 1)
}

///|
test "implicit field IDs follow the previous ID and reset in each scope" {
  let source =
    #|struct Item { string first, 1: i32 repeated, 4: i32 pivot, string next, 5: bool repeated_again, 32767: i32 high, string overflow }
    #|union Choice { i32 first, 1: i32 repeated }
    #|exception Failure { string first, 1: string repeated }
    #|service Api { void run(i32 first, 1: i32 repeated) throws (Failure first, 1: Failure repeated) }
  assert_eq(parse(source).diagnostics.length(), 0)
  assert_eq(
    analyze(source).diagnostics.map(fn(d) {
      (d.code, source[d.span.start:d.span.end].to_owned())
    }),
    [
      ("duplicate-field-id", "1"),
      ("duplicate-field-id", "5"),
      ("field-id-out-of-range", "overflow"),
      ("duplicate-field-id", "1"),
      ("duplicate-field-id", "1"),
      ("duplicate-field-id", "1"),
      ("duplicate-field-id", "1"),
    ],
  )
  let implicit = "struct Backwards { 2: i32 before, 1: i32 reset, string repeated }"
  let result = analyze(implicit)
  assert_eq(
    result.diagnostics.map(fn(d) {
      (d.code, implicit[d.span.start:d.span.end].to_owned())
    }),
    [("duplicate-field-id", "repeated")],
  )
}

///|
test "namespace warnings only compare distinct values for the same scope" {
  let source =
    #|namespace * fallback
    #|namespace go first
    #|namespace java second
    #|namespace go first
    #|namespace go company.second
    #|namespace go
  let result = analyze(source)
  let conflicts = result.diagnostics.filter(fn(d) {
    d.code == "conflicting-namespace"
  })
  assert_eq(
    conflicts.map(fn(d) {
      (source[d.span.start:d.span.end].to_owned(), d.severity, d.message)
    }),
    [
      (
        "company.second",
        Some("warning"),
        "Namespace for 'go' was already declared as 'first'.",
      ),
    ],
  )
}

///|
test "analysis checks exact enum bounds and follows implicit values until overflow" {
  let source =
    #|enum Bounds { LOW = -0x80000000, NEXT, HIGH = +0x7FFFFFFF }
    #|enum Explicit { ABOVE = 2147483648, BELOW = -2147483649, HUGE = 0x100000000000000000000, UNVERIFIED }
    #|enum Steps { BEFORE = 2147483646, LIMIT, OVERFLOW, NO_REPEAT, RESET = 0, SAFE, HIGH = 0x7fffffff, OVERFLOW_AGAIN }
    #|enum Independent { FIRST }
    #|senum Legacy { "2147483648" }
  assert_eq(parse(source).diagnostics.length(), 0)
  assert_eq(
    analyze(source).diagnostics.map(fn(d) {
      (d.code, source[d.span.start:d.span.end].to_owned())
    }),
    [
      ("enum-value-out-of-range", "2147483648"),
      ("enum-value-out-of-range", "-2147483649"),
      ("enum-value-out-of-range", "0x100000000000000000000"),
      ("enum-value-out-of-range", "OVERFLOW"),
      ("duplicate-enum-value", "0x7fffffff"),
      ("enum-value-out-of-range", "OVERFLOW_AGAIN"),
    ],
  )
  let draft = analyze(
    "enum Draft { HIGH = 2147483647, INCOMPLETE = , UNVERIFIED }",
  )
  assert_eq(draft.diagnostics.map(fn(d) { d.code }), ["expected-integer"])
}

///|
test "explicit octal values do not change decimal or field ID rules" {
  let source =
    #|enum Mode { START = 0o10, NEXT, REPEATED = 9, DECIMAL = 010 }
    #|const i32 OCTAL = 0o17
    #|struct Item { 0o11: i32 rejected, 9: i32 kept }
    #|const i32 BAD = 0o18
  let result = analyze(source)
  assert_eq(
    result.diagnostics.map(fn(d) {
      (d.code, source[d.span.start:d.span.end].to_owned())
    }),
    [
      ("invalid-number", "0o18"),
      ("duplicate-enum-value", "9"),
      ("expected-integer", "0o11"),
    ],
  )
  assert_eq(result.symbols[0].children.map(fn(child) { child.enum_value }), [
    Some(8),
    Some(9),
    Some(9),
    Some(10),
  ])
}

///|
test "malformed integer positions do not cause duplicate IDs during recovery" {
  let result = analyze(
    (
      #|struct Item {
      #|  1: string
      #|  1: i32 present,
      #|  0x: string bad_hex1,
      #|  0x: string bad_hex2,
      #|  2.5: string fraction1,
      #|  2.5: string fraction2,
      #|  3 i32 no_colon,
      #|  3: i32 with_colon,
      #|}
      #|enum Mode { = 1, PRESENT = 1 }
      #|struct Next {}
    ),
  )
  assert_true(result.diagnostics.any(fn(d) { d.code == "expected-integer" }))
  assert_true(result.diagnostics.any(fn(d) { d.code == "invalid-number" }))
  assert_false(
    result.diagnostics.any(fn(d) { d.code.has_prefix("duplicate-") }),
  )
  assert_eq(result.symbols[2].name, "Next")
}

///|
test "integer positions reject fractional values" {
  assert_eq(
    analyze("enum E { VALUE = 1.5 }").diagnostics[0].code,
    "expected-integer",
  )
  assert_eq(
    analyze("struct X { 1e2: string name }").diagnostics[0].code,
    "expected-integer",
  )
}

///|
test "malformed numeric literals" {
  assert_eq(
    analyze("const double X = 1e+").diagnostics[0].code,
    "invalid-number",
  )
  assert_eq(analyze("const i32 X = 0x").diagnostics[0].code, "invalid-number")
}

///|
test "deep type nesting reports a diagnostic without crashing" {
  let prefix = StringBuilder()
  for _ in 0..<160 {
    prefix.write_string("list<")
  }
  let source = "typedef " +
    prefix.to_string() +
    "i32" +
    String::make(160, '>') +
    " Deep"
  let result = analyze(source)
  assert_true(
    result.diagnostics.any(fn(diagnostic) { diagnostic.code == "nesting-limit" }),
  )
}

///|
test "constant nesting is bounded" {
  let source = "const list<i32> X = " +
    String::make(160, '[') +
    "0" +
    String::make(160, ']')
  assert_true(
    analyze(source).diagnostics.any(fn(diagnostic) {
      diagnostic.code == "nesting-limit"
    }),
  )
}

///|
test "JSON export escapes user source and exposes a stable schema" {
  let result = @json.parse(analyze_json("struct User { string name }")[:])
  assert_true(
    result is { "diagnostics": [], "symbols": [{ "name": "User", .. }], .. },
  )
}

///|
test "legacy string enums, slist, and string namespace directives" {
  let source =
    #|php_namespace 'example.php'
    #|xsd_namespace "urn:example"
    #|senum Color { "red", 'green' }
    #|struct Payload { 1: slist names; 2: Color color }
  let analysis = analyze(source)
  assert_eq(analysis.diagnostics.length(), 0)
  assert_eq(analysis.symbols.map(fn(symbol) { symbol.kind }), [
    "namespace", "namespace", "enum", "struct",
  ])
  assert_eq(analysis.symbols[2].detail, "senum")
  assert_eq(analysis.symbols[2].children.map(fn(symbol) { symbol.name }), [
    "\"red\"", "'green'",
  ])
  assert_eq(analysis.symbols[3].children[0].detail, "slist")
  assert_true(
    definition_query(analysis, analysis.references[0].span.start) is Some(_),
  )
}

///|
test "structured annotations accept nested values and leave declaration documentation intact" {
  let source =
    #|/** Payload documentation. */
    #|@meta.Config{nested = {limit = 3, list = [1, 2]}, paths = {"key": "value"}}
    #|@meta.Marker
    #|struct Payload {
    #|  @meta.Field{enabled = true}
    #|  1: string name,
    #|}
    #|enum Status { @meta.Entry ACCEPTED = 1 }
    #|service Api {
    #|  @meta.Method{value = Status.ACCEPTED}
    #|  void run(@meta.Input 1: Payload value) (legacy.name = "run")
    #|}
  let analysis = analyze(source)
  assert_eq(analysis.diagnostics.length(), 0)
  assert_eq(analysis.symbols[0].documentation, "Payload documentation.")
  assert_eq(analysis.symbols[0].children[0].name, "name")
  assert_eq(analysis.symbols[1].children[0].name, "ACCEPTED")
  assert_eq(analysis.symbols[2].children[0].name, "run")
  assert_eq(
    analysis.references
    .filter(fn(reference) { reference.annotation == Some(true) })
    .map(fn(reference) { reference.name }),
    [
      "meta.Config", "meta.Marker", "meta.Field", "meta.Entry", "meta.Method", "meta.Input",
    ],
  )
  assert_eq(
    analysis.references
    .filter(fn(reference) { reference.annotation is None })
    .map(fn(reference) { (reference.kind, reference.name) }),
    [("value", "Status.ACCEPTED"), ("type", "Payload")],
  )
}

///|
test "incomplete structured annotation preserves the next declaration" {
  let analysis = analyze("@meta.Tag{enabled = true\nstruct Next {}")
  assert_true(
    analysis.diagnostics.any(fn(item) { item.code == "expected-token" }),
  )
  assert_eq(analysis.symbols[0].name, "Next")
}
