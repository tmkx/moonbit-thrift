///|
fn reference_offset(source : String, needle : String) -> Int32 {
  source.find(needle).unwrap()
}

///|
test "include and all type reference sites retain precise ranges" {
  let source =
    #|include "dir/types.THRIFT"
    #|typedef types.Req ReqAlias
    #|struct Local { 1: list<types.Resp> replies }
    #|service Api extends types.Base {
    #|  types.Resp execute(1: ReqAlias req) throws (1: types.Error problem)
    #|}
    #|// types.Nope
    #|const string TEXT = "types.Nope"
  let analysis = analyze(source)
  assert_eq(analysis.diagnostics.length(), 0)
  assert_eq(analysis.includes.length(), 1)
  assert_eq(analysis.includes[0].prefix, "types")
  assert_eq(analysis.references.length(), 6)
  assert_eq(analysis.references[2].kind, "service")
  for reference in analysis.references {
    assert_eq(
      source[reference.span.start:reference.span.end].to_owned(),
      reference.name,
    )
  }
  let include_ = analysis.includes[0]
  assert_eq(
    source[include_.span.start:include_.span.end].to_owned(),
    "dir/types.THRIFT",
  )
}

///|
test "include query navigates the literal rather than the keyword" {
  let source = "include 'dir/types.thrift'"
  let analysis = analyze(source)
  assert_eq(definition_query(analysis, 0), None)
  let query = definition_query(analysis, reference_offset(source, "types")).unwrap()
  assert_eq(query.kind, "include")
  assert_eq(query.path, Some("dir/types.thrift"))
}

///|
test "local request and response types resolve to their declarations" {
  let source = "struct Req { 1: i32 id } struct Resp {} service Api { Resp execute(1: Req req) } enum State { READY }"
  let analysis = analyze(source)
  let request = definition_query(analysis, reference_offset(source, "Req req")).unwrap()
  let response = definition_query(
    analysis,
    reference_offset(source, "Resp execute"),
  ).unwrap()
  let declaration = definition_query(
    analysis,
    reference_offset(source, "struct Req") + "struct ".length(),
  ).unwrap()
  for (owner, child) in [(0, 0), (3, 0)] {
    let symbol = analysis.symbols[owner].children[child]
    let query = definition_query(analysis, symbol.selection.start).unwrap()
    assert_eq(query.origin, symbol.selection)
    assert_eq(
      query.target,
      Some({ span: symbol.span, selection: symbol.selection, }),
    )
  }
  assert_eq(declaration.origin, analysis.symbols[0].selection)
  assert_eq(
    declaration.target.unwrap().selection,
    analysis.symbols[0].selection,
  )
  assert_eq(request.path, None)
  assert_eq(request.target.unwrap().selection, analysis.symbols[0].selection)
  assert_eq(
    definition_query(analysis, reference_offset(source, "Req req") + 3).unwrap().target,
    request.target,
  )
  assert_eq(response.target.unwrap().selection, analysis.symbols[1].selection)
  assert_eq(
    definition_query(analysis, reference_offset(source, "execute")),
    None,
  )
}

///|
test "imported references navigate separately on the prefix and type name" {
  let source = "include \"../types.thrift\" service Api { types.Resp execute(1: types.Req req) }"
  let analysis = analyze(source)
  let prefix_start = reference_offset(source, "types.Req")
  let prefix = definition_query(analysis, prefix_start + 1).unwrap()
  assert_eq(prefix.path, Some("../types.thrift"))
  assert_eq(prefix.kind, "include")
  assert_eq(prefix.origin, { start: prefix_start, end: prefix_start + 5, })
  let type_start = prefix_start + 6
  let query = definition_query(analysis, type_start).unwrap()
  assert_eq(query.path, Some("../types.thrift"))
  assert_eq(query.kind, "type")
  assert_eq(query.name, "Req")
  assert_eq(query.origin, { start: type_start, end: type_start + 3, })
  assert_eq(definition_query(analysis, type_start + 3), Some(query))
  assert_eq(query.target, None)
  let imported = analyze("struct Req {} struct Resp {}")
  assert_eq(
    definition_target(imported.symbols, query.name, query.kind).unwrap().selection,
    imported.symbols[0].selection,
  )
}

///|
test "typedef references jump to the alias declaration" {
  let source = "struct Req {} typedef Req ReqAlias service Api { void execute(1: ReqAlias req) }"
  let analysis = analyze(source)
  let query = definition_query(
    analysis,
    reference_offset(source, "ReqAlias req"),
  ).unwrap()
  assert_eq(query.target.unwrap().selection, analysis.symbols[1].selection)
  let underlying = definition_query(
    analysis,
    reference_offset(source, "Req ReqAlias"),
  ).unwrap()
  assert_eq(underlying.target.unwrap().selection, analysis.symbols[0].selection)
}

///|
test "unknown and primitive names never resolve to unrelated symbols" {
  let source = "const i32 Req = 1 service Api { void execute(1: Req req, 2: string text, 3: missing.Req unknown) }"
  let analysis = analyze(source)
  assert_eq(
    definition_query(analysis, reference_offset(source, "Req req")),
    None,
  )
  assert_eq(
    definition_query(analysis, reference_offset(source, "string text")),
    None,
  )
  assert_eq(
    definition_query(analysis, reference_offset(source, "missing.Req")),
    None,
  )
}

///|
test "service inheritance resolves only service definitions" {
  let source = "struct Base {} service Api extends Base {}"
  let analysis = analyze(source)
  assert_eq(
    definition_query(analysis, reference_offset(source, "extends Base") + 8),
    None,
  )
  let valid = analyze("service Base {} service Api extends Base {}")
  assert_eq(
    definition_target(valid.symbols, "Base", "service").unwrap().selection,
    valid.symbols[0].selection,
  )
}

///|
test "the longest include prefix has its own span, even with gaps around dots" {
  for prefix in ["a.b", "a . b"] {
    let source = "include \"a.thrift\" include \"dir/a.b.thrift\" service Api { \{prefix} /* 中文 😀 . */ . Resp execute() }"
    let analysis = analyze(source)
    let origin = reference_offset(source, prefix + " /*")
    let include_ = definition_query(analysis, origin + prefix.length() - 1).unwrap()
    assert_eq(include_.kind, "include")
    assert_eq(include_.path, Some("dir/a.b.thrift"))
    assert_eq(include_.origin, { start: origin, end: origin + prefix.length(), })
    let name = reference_offset(source, "Resp execute")
    let query = definition_query(analysis, name).unwrap()
    assert_eq(query.path, Some("dir/a.b.thrift"))
    assert_eq(query.name, "Resp")
    assert_eq(query.origin, { start: name, end: name + 4, })
    assert_eq(
      definition_query(analysis, reference_offset(source, "中文")),
      None,
    )
  }
}

///|
test "ambiguous include prefixes and cpp includes do not resolve types" {
  let duplicate = "include \"first/types.thrift\" include \"second/types.thrift\" service Api { types.Resp execute() }"
  assert_eq(
    definition_query(
      analyze(duplicate),
      reference_offset(duplicate, "types.Resp"),
    ),
    None,
  )
  let cpp = "cpp_include \"types.thrift\" service Api { types.Resp execute() }"
  assert_eq(analyze(cpp).includes.length(), 0)
  assert_eq(
    definition_query(analyze(cpp), reference_offset(cpp, "types.Resp")),
    None,
  )
}

///|
test "escaped include paths and unterminated strings" {
  let source = "include \"dir\\\\types.thrift\""
  let include_ = analyze(source).includes[0]
  assert_eq(include_.path, "dir\\types.thrift")
  assert_eq(include_.prefix, "types")
  assert_eq(analyze("include \"unfinished").includes.length(), 0)
}

///|
test "navigation JSON wrappers accept analyzed data and reject invalid input" {
  let source = "struct Req {} service Api { void execute(1: Req req) }"
  let json = definition_query_json(
    analyze_json(source),
    reference_offset(source, "Req req"),
  )
  assert_true(
    @json.parse(json[:])
    is { "name": "Req", "target": { "selection": _, .. }, .. },
  )
  assert_eq(definition_query_json("{}", 0), "null")
  assert_eq(definition_target_json("not JSON", "Req", "type"), "null")
}
