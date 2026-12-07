///|
priv enum NumberDialect {
  Compatible
  Apache
  Thriftgo
  Fbthrift
}

///|
priv struct Parser {
  source : String
  tokens : Array[Token]
  diagnostics : Array[Diagnostic]
  includes : Array[Include]
  cpp_includes : Array[Include]
  references : Array[Reference]
  value_literals : Array[ValueLiteral]
  comments : Array[Comment]
  namespaces : Map[String, String]
  probe : CompletionProbe?
  check_semantics : Bool
  apache_field_ids : Bool
  number_dialect : NumberDialect
  mut comment_cursor : Int32
  mut cursor : Int32
  mut last_end : Int32
}

///|
fn Parser::current(self : Parser) -> Token {
  self.tokens[self.cursor]
}

///|
fn Parser::at(self : Parser, text : String) -> Bool {
  self.current().text == text
}

///|
fn Parser::eof(self : Parser) -> Bool {
  self.current().kind == Eof
}

///|
fn Parser::bump(self : Parser) -> Token {
  let token = self.current()
  if token.kind != Eof {
    self.cursor += 1
    self.last_end = token.span.end
  }
  token
}

///|
fn Parser::take(self : Parser, text : String) -> Bool {
  if self.at(text) {
    ignore(self.bump())
    true
  } else {
    false
  }
}

///|
fn Parser::error(self : Parser, code : String, message : String) -> Unit {
  self.complete(Blocked)
  self.diagnostics.push({
    code,
    message,
    span: self.current().span,
    severity: None,
  })
}

///|
fn Parser::expect(self : Parser, text : String) -> Bool {
  if self.take(text) {
    true
  } else {
    self.error("expected-token", "Expected '\{text}'.")
    false
  }
}

///|
let definition_keywords : Array[String] = [
  "include", "cpp_include", "package", "namespace", "typedef", "const", "enum", "struct",
  "union", "exception", "service", "interaction", "senum", "php_namespace", "xsd_namespace",
]

///|
let primitive_types : Array[String] = [
  "bool", "byte", "i8", "i16", "i32", "i64", "double", "string", "binary", "uuid",
  "slist",
]

///|
fn is_definition(text : String) -> Bool {
  definition_keywords.contains(text)
}

///|
fn is_reserved(text : String) -> Bool {
  is_definition(text) ||
  primitive_types.contains(text) ||
  (match text {
    "list"
    | "set"
    | "map"
    | "void"
    | "oneway"
    | "readonly"
    | "idempotent"
    | "extends"
    | "performs"
    | "stream"
    | "sink"
    | "throws"
    | "required"
    | "optional"
    | "true"
    | "false"
    | "cpp_type"
    | "xsd_all"
    | "xsd_optional"
    | "xsd_nillable"
    | "xsd_attrs" => true
    _ => false
  })
}

///|
fn Parser::identifier(self : Parser) -> Token {
  let token = self.current()
  if token.kind == Ident && !is_reserved(token.text) {
    self.bump()
  } else {
    self.missing_identifier()
  }
}

///|
fn Parser::missing_identifier(self : Parser) -> Token {
  self.error("expected-identifier", "Expected an identifier.")
  let start = self.current().span.start
  { kind: Ident, text: "<missing>", span: { start, end: start, }, }
}

///|
// Apache Thrift gives FieldName its own keyword alternatives. These do not
// apply to declaration names, types, or annotation keys.
fn is_field_keyword(text : String) -> Bool {
  match text {
    "namespace"
    | "cpp_include"
    | "include"
    | "void"
    | "bool"
    | "byte"
    | "i8"
    | "i16"
    | "i32"
    | "i64"
    | "double"
    | "string"
    | "binary"
    | "uuid"
    | "slist"
    | "senum"
    | "php_namespace"
    | "xsd_namespace"
    | "map"
    | "list"
    | "set"
    | "oneway"
    | "readonly"
    | "idempotent"
    | "package"
    | "interaction"
    | "performs"
    | "stream"
    | "sink"
    | "async"
    | "typedef"
    | "struct"
    | "union"
    | "exception"
    | "extends"
    | "throws"
    | "service"
    | "enum"
    | "const"
    | "required"
    | "optional" => true
    _ => false
  }
}

///|
fn Parser::starts_record_declaration(self : Parser) -> Bool {
  let keyword = self.current().text
  if !(keyword == "struct" ||
    keyword == "union" ||
    keyword == "exception" ||
    keyword == "enum" ||
    keyword == "senum" ||
    keyword == "service" ||
    keyword == "interaction") ||
    self.cursor + 2 >= self.tokens.length() {
    return false
  }
  let name = self.tokens[self.cursor + 1]
  if name.kind != Ident || is_reserved(name.text) {
    return false
  }
  let next = self.tokens[self.cursor + 2].text
  if next == "{" {
    return true
  }
  if next == "xsd_all" &&
    keyword != "service" &&
    keyword != "enum" &&
    keyword != "interaction" &&
    self.cursor + 3 < self.tokens.length() {
    return self.tokens[self.cursor + 3].text == "{"
  }
  if keyword == "service" &&
    next == "extends" &&
    self.cursor + 4 < self.tokens.length() {
    let parent = self.tokens[self.cursor + 3]
    return parent.kind == Ident &&
      !is_reserved(parent.text) &&
      self.tokens[self.cursor + 4].text == "{"
  }
  false
}

///|
fn Parser::field_name(self : Parser) -> Token {
  let token = self.current()
  if token.kind == Ident &&
    (!is_reserved(token.text) || is_field_keyword(token.text)) &&
    !self.starts_record_declaration() {
    self.bump()
  } else {
    self.missing_identifier()
  }
}

///|
fn Parser::qualified(self : Parser) -> Token {
  let first = self.identifier()
  if first.text == "<missing>" {
    return first
  }
  let mut name = first.text
  let mut end = first.span.end
  while self.take(".") {
    let dot_end = self.last_end
    let part = self.identifier()
    if part.text == "<missing>" {
      name = name + "."
      end = dot_end
      break
    }
    name = name + "." + part.text
    end = part.span.end
  }
  { kind: Ident, text: name, span: { start: first.span.start, end, }, }
}

///|
fn Parser::separator(self : Parser) -> Unit {
  if !self.take(",") {
    ignore(self.take(";"))
  }
}

///|
fn Parser::check_integer_dialect(
  self : Parser,
  token : Token,
  span : Span,
  field_id~ : Bool = false,
) -> Bool {
  let text = token.text
  let binary = text.has_prefix("0b") || text.has_prefix("0B")
  let octal = text.has_prefix("0o")
  let hex = text.has_prefix("0x") || text.has_prefix("0X")
  let message = match self.number_dialect {
    Apache if binary || octal || text.has_prefix("0X") =>
      "Apache Thrift integers use decimal or a lowercase '0x' prefix."
    Thriftgo if binary || text.has_prefix("0X") =>
      "thriftgo integers use decimal or octal digits, '0o', or '0x'."
    Thriftgo if field_id && (octal || hex) =>
      "thriftgo field IDs must be decimal."
    Thriftgo if (octal || hex) && span.start != token.span.start =>
      "thriftgo does not accept a sign before '0o' or '0x'."
    Thriftgo if !field_id &&
      text.has_prefix("0") &&
      !octal &&
      !hex &&
      (text.contains("8") || text.contains("9")) =>
      "Expected only octal digits (0–7) after a leading zero."
    _ => return true
  }
  self.diagnostics.push({
    code: "invalid-number",
    message,
    span,
    severity: None,
  })
  false
}

///|
fn Parser::integer(self : Parser, field_id~ : Bool) -> IntegerLiteral? {
  let start = self.current().span.start
  let negative = self.take("-")
  if !negative {
    ignore(self.take("+"))
  }
  let token = self.current()
  if token.kind != Number {
    self.error("expected-integer", "Expected an integer literal.")
    return None
  }
  ignore(self.bump())
  let span = { start, end: token.span.end, }
  if number_kind(token.text) == "integer" &&
    !self.check_integer_dialect(token, span, field_id~) {
    return None
  }
  let radix = if token.text.has_prefix("0x") || token.text.has_prefix("0X") {
    16
  } else if token.text.has_prefix("0b") || token.text.has_prefix("0B") {
    2
  } else if token.text.has_prefix("0o") {
    if field_id {
      self.diagnostics.push({
        code: "expected-integer",
        message: "Octal literals are not supported for field IDs.",
        span,
        severity: None,
      })
      return None
    }
    8
  } else {
    10
  }
  if radix != 10 {
    // The lexer already reports a radix prefix with no digits.
    if token.text.length() == 2 {
      return None
    }
  } else if token.text.contains(".") ||
    token.text.contains("e") ||
    token.text.contains("E") {
    self.diagnostics.push({
      code: "expected-integer",
      message: "Expected an integer literal.",
      span: token.span,
      severity: None,
    })
    return None
  }
  if (
      self.number_dialect is Fbthrift ||
      (!field_id && self.number_dialect is Thriftgo)
    ) &&
    radix == 10 &&
    token.text.length() > 1 &&
    token.text.has_prefix("0") {
    Some({ text: "0o" + token.text[1:].to_owned(), negative, radix: 8, span, })
  } else {
    Some({ text: token.text, negative, radix, span, })
  }
}

///|
fn Parser::type_expr(self : Parser, depth : Int32) -> TypeExpr {
  if depth > 128 {
    self.error("nesting-limit", "Type nesting exceeds 128 levels.")
    return Invalid
  }
  self.complete(Type)
  let token = self.current()
  if primitive_types.contains(token.text) {
    ignore(self.bump())
    ignore(self.annotations())
    return Named(token.text)
  }
  match token.text {
    "list" | "set" => {
      ignore(self.bump())
      if self.take("cpp_type") {
        self.string_literal()
      }
      ignore(self.expect("<"))
      let item = self.type_expr(depth + 1)
      ignore(self.expect(">"))
      if self.take("cpp_type") {
        self.string_literal()
      }
      ignore(self.annotations())
      if token.text == "list" {
        List(item)
      } else {
        Set(item)
      }
    }
    "map" => {
      ignore(self.bump())
      if self.take("cpp_type") {
        self.string_literal()
      }
      ignore(self.expect("<"))
      let key = self.type_expr(depth + 1)
      ignore(self.expect(","))
      let value = self.type_expr(depth + 1)
      ignore(self.expect(">"))
      ignore(self.annotations())
      Map(key, value)
    }
    _ =>
      if token.kind == Ident && !is_reserved(token.text) {
        let name = self.qualified()
        if !name.text.has_suffix(".") {
          self.references.push({
            name: name.text,
            kind: "type",
            span: name.span,
            imported: None,
            value_context: None,
            value_qualifier: None,
            annotation: None,
            initializer: None,
          })
        }
        ignore(self.annotations())
        Named(name.text)
      } else {
        self.error("expected-type", "Expected a Thrift type.")
        Invalid
      }
  }
}

///|
fn Parser::root_type(self : Parser) -> (TypeExpr, Span?) {
  let start = self.current().span
  let before = self.diagnostics.length()
  let type_ = self.type_expr(0)
  let span = if self.diagnostics.length() != before || type_ is Invalid {
    None
  } else if type_ is Named(_) {
    match self.references.last() {
      Some(reference) if reference.span.start == start.start =>
        Some(reference.span)
      _ => Some(start)
    }
  } else {
    Some({ start: start.start, end: self.last_end, })
  }
  (type_, span)
}

///|
fn Parser::string_literal(self : Parser) -> Unit {
  if self.current().kind == Quoted {
    ignore(self.bump())
  } else {
    self.error("expected-string", "Expected a string literal.")
  }
}

///|
fn Parser::annotations(self : Parser) -> Array[Annotation] {
  if !self.take("(") {
    return []
  }
  let annotations : Array[Annotation] = []
  while !self.eof() &&
        !self.at(")") &&
        !is_definition(self.current().text) &&
        !self.at("}") {
    let before = self.cursor
    let key = self.qualified()
    let value = if self.take("=") {
      let token = self.current()
      self.string_literal()
      if token.kind == Quoted && token.text.length() >= 2 {
        Some(
          decode_string_content(
            token.text[1:token.text.length() - 1].to_owned(),
          ),
        )
      } else {
        None
      }
    } else {
      None
    }
    if key.text != "<missing>" {
      annotations.push({
        name: key.text,
        value,
        span: { start: key.span.start, end: self.last_end, },
      })
    }
    self.separator()
    if self.cursor == before {
      ignore(self.bump())
    }
  }
  if self.expect(")") {
    annotations
  } else {
    []
  }
}

///|
fn Parser::structured_key(self : Parser) -> Bool {
  self.current().kind == Ident &&
  self.cursor + 1 < self.tokens.length() &&
  self.tokens[self.cursor + 1].text == "="
}

///|
fn Parser::structured_annotations(self : Parser) -> Unit {
  while self.take("@") {
    self.complete(AnnotationType)
    let name = self.qualified()
    let context = if name.text != "<missing>" && !name.text.has_suffix(".") {
      self.references.push({
        name: name.text,
        kind: "type",
        span: name.span,
        imported: None,
        value_context: None,
        value_qualifier: None,
        annotation: Some(true),
        initializer: None,
      })
      value_context(Named(name.text)).map(fn(context) {
        { ..context, annotation: Some(true), }
      })
    } else {
      None
    }
    let start = self.current().span.start
    if self.take("{") {
      self.assignment_value(0, start, context, structured=true)
    }
  }
}

///|
fn Parser::documented_start(self : Parser) -> (Int32, String) {
  let start = self.current().span.start
  let documentation = self.leading_documentation(start)
  if !self.at("@") {
    return (start, documentation)
  }
  self.structured_annotations()
  (
    start,
    combined_documentation(
      documentation,
      self.leading_documentation(self.current().span.start),
    ),
  )
}

///|
fn new_parser(
  source : String,
  tokens : Array[Token],
  diagnostics : Array[Diagnostic],
  comments : Array[Comment],
  probe~ : CompletionProbe? = None,
  check_semantics~ : Bool = false,
  apache_field_ids~ : Bool = false,
  number_dialect~ : NumberDialect = Compatible,
) -> Parser {
  {
    source,
    tokens,
    diagnostics,
    includes: [],
    cpp_includes: [],
    references: [],
    value_literals: [],
    comments,
    namespaces: {},
    probe,
    check_semantics,
    apache_field_ids,
    number_dialect,
    comment_cursor: 0,
    cursor: 0,
    last_end: 0,
  }
}

///|
fn Parser::document(parser : Parser) -> Array[SyntaxNode] {
  let nodes : Array[SyntaxNode] = []
  let names = parser.duplicate_scope()
  while !parser.eof() {
    if parser.take(";") || parser.take(",") {
      continue
    }
    if parser.definition() is Some(node) {
      if node.kind != Include && node.kind != Package && node.kind != Namespace {
        parser.check_name(
          names,
          node.name,
          node.selection,
          "duplicate-declaration",
          "declaration",
        )
      }
      nodes.push(node)
    }
  }
  parser.complete(TopLevel)
  nodes
}

///|
pub fn parse(source : String) -> ParseResult {
  parse_document(source, check_semantics=false)
}

///|
fn parse_document(
  source : String,
  check_semantics~ : Bool,
  apache_field_ids~ : Bool = false,
  fbthrift_numbers~ : Bool = false,
  thriftgo_numbers~ : Bool = false,
) -> ParseResult {
  let string_escapes : Array[StringEscape] = []
  let (tokens, diagnostics, comments) = lex(
    source,
    string_escapes=Some(string_escapes),
    fbthrift_numbers~,
  )
  let number_dialect = if fbthrift_numbers {
    Fbthrift
  } else if thriftgo_numbers {
    Thriftgo
  } else if apache_field_ids {
    Apache
  } else {
    Compatible
  }
  let parser = new_parser(
    source,
    tokens,
    diagnostics,
    comments,
    check_semantics~,
    apache_field_ids~,
    number_dialect~,
  )
  {
    nodes: parser.document(),
    diagnostics,
    includes: parser.includes,
    cpp_includes: parser.cpp_includes,
    references: parser.references.map(fn(reference) {
      {
        ..reference,
        imported: imported_reference(source, parser.includes, reference),
        value_qualifier: value_qualifier(source, reference),
      }
    }),
    value_literals: parser.value_literals,
    comments,
    string_escapes,
  }
}
