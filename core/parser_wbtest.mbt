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
}

///|
test "incomplete service preserves subsequent declarations" {
  let result = analyze("service Api { void ping(1: i32 id\nstruct Next {}")
  assert_true(result.diagnostics.length() > 0)
  assert_eq(result.symbols[0].name, "Api")
  assert_eq(result.symbols[1].name, "Next")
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
