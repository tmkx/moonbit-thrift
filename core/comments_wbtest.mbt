///|
test "block documentation preserves paragraphs and code indentation" {
  let source =
    #|/**
    #| * A user record.
    #| *
    #| *     i64 id
    #| *
    #| * Additional details.
    #| */
    #|struct User {}
  let parsed = parse(source)
  assert_eq(parsed.diagnostics.length(), 0)
  assert_eq(
    parsed.nodes[0].documentation,
    "A user record.\n\n    i64 id\n\nAdditional details.",
  )
  assert_eq(parsed.comments.length(), 1)
  let comment = parsed.comments[0]
  assert_eq(comment.kind, "block")
  assert_eq(
    source[comment.span.start:comment.span.end].to_owned(),
    comment.text,
  )
  assert_true(comment.text.has_prefix("/**"))
}

///|
test "plain block comments normalize common indentation" {
  let source = "/*\n    A record.\n      Extra indentation.\n*/\nstruct User {}"
  assert_eq(
    analyze(source).symbols[0].documentation,
    "A record.\n  Extra indentation.",
  )
  assert_eq(
    analyze("/* Single line. */ struct User {}").symbols[0].documentation,
    "Single line.",
  )
  assert_eq(analyze("/**/ struct Empty {}").symbols[0].documentation, "")
}

///|
test "Markdown emphasis is not mistaken for a block comment margin" {
  assert_eq(
    analyze("/** **Important** payload. */ struct User {}").symbols[0].documentation,
    "**Important** payload.",
  )
  assert_eq(
    analyze("/**\n    **Important** payload.\n*/\nstruct User {}").symbols[0].documentation,
    "**Important** payload.",
  )
  assert_eq(
    analyze("/**\n * **Important** payload.\n */\nstruct User {}").symbols[0].documentation,
    "**Important** payload.",
  )
}

///|
test "consecutive slash and hash comments preserve empty documentation lines" {
  let source = "// A user record.\n//\n/// Further details.\n# Hash details.\nstruct User {}"
  assert_eq(
    analyze(source).symbols[0].documentation,
    "A user record.\n\nFurther details.\nHash details.",
  )
  assert_eq(analyze(source).comments.length(), 4)
}

///|
test "blank lines separate comments from declarations and comment groups" {
  assert_eq(
    analyze("/** File header. */\n\nstruct User {}").symbols[0].documentation,
    "",
  )
  let source = "// File header.\n\n// User documentation.\nstruct User {}"
  assert_eq(analyze(source).symbols[0].documentation, "User documentation.")
  let fields = analyze(
    "struct User {\n// Detached field note.\n\n1: string name\n}",
  )
  assert_eq(fields.symbols[0].children[0].documentation, "")
}

///|
test "struct and field comments have separate ownership" {
  let source =
    #|/** User documentation. */
    #|struct User {
    #|  /** Identifier documentation. */
    #|  1: i64 id,
    #|  // Name documentation.
    #|  2: string name,
    #|  // Detached body footer.
    #|}
    #|struct Next {}
  let analysis = analyze(source)
  assert_eq(analysis.symbols[0].documentation, "User documentation.")
  assert_eq(
    analysis.symbols[0].children[0].documentation,
    "Identifier documentation.",
  )
  assert_eq(
    analysis.symbols[0].children[1].documentation,
    "Name documentation.",
  )
  assert_eq(analysis.symbols[1].documentation, "")
}

///|
test "same-line trailing comments attach to the preceding field or declaration" {
  let source =
    #|struct User {
    #|  1: i64 id, // Identifier.
    #|  2: string name # Display name.
    #|} // User record.
    #|struct Next {}
  let analysis = analyze(source)
  assert_eq(analysis.symbols[0].children[0].documentation, "Identifier.")
  assert_eq(analysis.symbols[0].children[1].documentation, "Display name.")
  assert_eq(analysis.symbols[0].documentation, "User record.")
  assert_eq(analysis.symbols[1].documentation, "")
}

///|
test "trailing comments before separators retain their declaration ownership" {
  let analysis = analyze(
    "struct User { 1: i64 id /* Identifier. */, 2: string name } /* User record. */;",
  )
  assert_eq(analysis.symbols[0].documentation, "User record.")
  assert_eq(analysis.symbols[0].children[0].documentation, "Identifier.")
  assert_eq(analysis.symbols[0].children[1].documentation, "")
}

///|
test "leading and trailing documentation combine without leaking" {
  let source = "// Record summary.\nstruct User {} /* More details. */\n/** Next summary. */\nstruct Next {}"
  let analysis = analyze(source)
  assert_eq(analysis.symbols[0].documentation, "Record summary.\nMore details.")
  assert_eq(analysis.symbols[1].documentation, "Next summary.")
  let inline_field = analyze("struct User { /** Identifier. */ 1: i64 id }")
  assert_eq(inline_field.symbols[0].children[0].documentation, "Identifier.")
}

///|
test "comments inside type expressions and string literals are not declaration docs" {
  let source = "struct User { 1: map</* Key type. */string, i32> values, 2: string text = \"// not a comment /* either */\" }"
  let analysis = analyze(source)
  assert_eq(analysis.diagnostics.length(), 0)
  assert_eq(analysis.comments.length(), 1)
  assert_eq(analysis.symbols[0].documentation, "")
  assert_eq(analysis.symbols[0].children[0].documentation, "")
  assert_eq(analysis.symbols[0].children[1].documentation, "")
}

///|
test "header comments belong to headers rather than the next struct" {
  let analysis = analyze(
    "// Namespace documentation.\nnamespace go example\nstruct User {}",
  )
  assert_eq(analysis.symbols[0].documentation, "Namespace documentation.")
  assert_eq(analysis.symbols[1].documentation, "")
}

///|
test "UTF-16 raw spans and line endings remain accurate" {
  let source = "\uFEFF/** 用户 😀 */\r\nstruct User {\r\n// 名称\r\nstring name\r\n}"
  let analysis = analyze(source)
  assert_eq(analysis.diagnostics.length(), 0)
  assert_eq(analysis.symbols[0].documentation, "用户 😀")
  assert_eq(analysis.symbols[0].children[0].documentation, "名称")
  for comment in analysis.comments {
    assert_eq(
      source[comment.span.start:comment.span.end].to_owned(),
      comment.text,
    )
  }
  assert_eq(
    analyze("// Old Mac line ending.\rstruct User {}").symbols[0].documentation,
    "Old Mac line ending.",
  )
}

///|
test "incomplete comments retain source and diagnostics" {
  let source = "struct User {} /* Unfinished documentation"
  let analysis = analyze(source)
  assert_eq(analysis.diagnostics[0].code, "unterminated-comment")
  assert_eq(analysis.comments[0].span.end, source.length())
  assert_eq(analysis.symbols[0].documentation, "Unfinished documentation")
}

///|
test "documentation attaches to sibling declarations and members consistently" {
  let source =
    #|/** State docs. */
    #|enum State {
    #|  // Ready docs.
    #|  READY = 1
    #|}
    #|/** Result docs. */
    #|union Result { string value }
    #|/** Failure docs. */
    #|exception Failure { string message }
    #|/** Service docs. */
    #|service Api {
    #|  /** Method docs. */
    #|  void ping()
    #|}
  let analysis = analyze(source)
  assert_eq(analysis.symbols[0].documentation, "State docs.")
  assert_eq(analysis.symbols[0].children[0].documentation, "Ready docs.")
  assert_eq(analysis.symbols[1].documentation, "Result docs.")
  assert_eq(analysis.symbols[2].documentation, "Failure docs.")
  assert_eq(analysis.symbols[3].documentation, "Service docs.")
  assert_eq(analysis.symbols[3].children[0].documentation, "Method docs.")
}

///|
test "hover queries display struct and field documentation at declarations and references" {
  let source = "// A user record.\nstruct User {\n// Display name.\nstring name\n}\nservice Api { User get() }"
  let analysis = analyze(source)
  let declaration = hover_query(analysis, source.find("User {").unwrap()).unwrap()
  assert_eq(declaration.content.unwrap().signature, "struct User")
  assert_eq(declaration.content.unwrap().documentation, "A user record.")
  let reference = hover_query(analysis, source.find("User get").unwrap()).unwrap()
  assert_eq(reference.content, declaration.content)
  let field = hover_query(analysis, source.find("string name").unwrap() + 7).unwrap()
  assert_eq(field.content.unwrap().signature, "string name")
  assert_eq(field.content.unwrap().documentation, "Display name.")
}

///|
test "hover queries resolve imported docs through the existing include rules" {
  let source = "include \"types.thrift\" service Api { types.User get() }"
  let query = hover_query(analyze(source), source.find("types.User").unwrap()).unwrap()
  assert_eq(query.path, Some("types.thrift"))
  assert_eq(query.name, "User")
  assert_eq(query.content, None)
  let imported = analyze("/** A user record. */ struct User {}")
  let json = hover_target_json(
    @json.to_json(imported.symbols).stringify(),
    "User",
    "type",
  )
  assert_true(
    @json.parse(json[:])
    is { "signature": "struct User", "documentation": "A user record.", .. },
  )
}

///|
test "hover JSON contract uses explicit null and ignores non-symbol positions" {
  let source = "/** Doc. */ struct User {} service Api { missing.User get() }"
  let json = hover_query_json(
    analyze_json(source),
    source.find("User {}").unwrap(),
  )
  assert_true(
    @json.parse(json[:])
    is { "path": Null, "content": { "documentation": "Doc.", .. }, .. },
  )
  assert_eq(hover_query_json(analyze_json(source), 1), "null")
  assert_eq(
    hover_query_json(analyze_json(source), source.find("missing.User").unwrap()),
    "null",
  )
  assert_eq(hover_query_json("{}", 0), "null")
  assert_eq(hover_target_json("invalid JSON", "User", "type"), "null")
}
