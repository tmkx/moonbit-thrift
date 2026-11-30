///|
priv struct Parser {
  source : String
  tokens : Array[Token]
  diagnostics : Array[Diagnostic]
  includes : Array[Include]
  references : Array[Reference]
  comments : Array[Comment]
  probe : CompletionProbe?
  check_duplicates : Bool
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
  self.diagnostics.push({ code, message, span: self.current().span, })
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
  "include", "cpp_include", "namespace", "typedef", "const", "enum", "struct", "union",
  "exception", "service", "senum", "php_namespace", "xsd_namespace",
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
    | "extends"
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
    keyword == "service") ||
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
fn Parser::integer(self : Parser) -> IntegerLiteral? {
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
  let hex = token.text.has_prefix("0x") || token.text.has_prefix("0X")
  if hex {
    // The lexer already reports a hexadecimal prefix with no digits.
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
    })
    return None
  }
  Some({
    text: token.text,
    negative,
    hex,
    span: { start, end: token.span.end, },
  })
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
    self.annotations()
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
      self.annotations()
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
      self.annotations()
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
          })
        }
        self.annotations()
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
fn Parser::annotations(self : Parser) -> Unit {
  if !self.take("(") {
    return
  }
  while !self.eof() &&
        !self.at(")") &&
        !is_definition(self.current().text) &&
        !self.at("}") {
    let before = self.cursor
    ignore(self.qualified())
    if self.take("=") {
      self.string_literal()
    }
    self.separator()
    if self.cursor == before {
      ignore(self.bump())
    }
  }
  ignore(self.expect(")"))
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
    ignore(self.qualified())
    if self.take("{") {
      while !self.eof() &&
            !self.at("}") &&
            !self.at("@") &&
            (!is_definition(self.current().text) || self.structured_key()) {
        let before = self.cursor
        ignore(self.field_name())
        ignore(self.expect("="))
        self.const_value(0, structured=true)
        self.separator()
        if self.cursor == before {
          ignore(self.bump())
        }
      }
      ignore(self.expect("}"))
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
fn Parser::const_value(
  self : Parser,
  depth : Int32,
  structured~ : Bool = false,
) -> Unit {
  if depth > 128 {
    self.error("nesting-limit", "Constant nesting exceeds 128 levels.")
    return
  }
  let token = self.current()
  if self.take("[") {
    while !self.eof() &&
          !self.at("]") &&
          !self.at("}") &&
          !is_definition(self.current().text) {
      let before = self.cursor
      self.const_value(depth + 1, structured~)
      self.separator()
      if self.cursor == before {
        ignore(self.bump())
      }
    }
    ignore(self.expect("]"))
  } else if self.take("{") {
    while !self.eof() &&
          !self.at("}") &&
          (
            !is_definition(self.current().text) ||
            (structured && self.structured_key())
          ) {
      let before = self.cursor
      if structured && self.structured_key() {
        ignore(self.bump())
        ignore(self.bump())
      } else {
        self.const_value(depth + 1, structured~)
        ignore(self.expect(":"))
      }
      self.const_value(depth + 1, structured~)
      self.separator()
      if self.cursor == before {
        ignore(self.bump())
      }
    }
    ignore(self.expect("}"))
  } else if token.kind == Quoted ||
    token.kind == Number ||
    token.text == "true" ||
    token.text == "false" {
    ignore(self.bump())
  } else if self.take("-") || self.take("+") {
    if self.current().kind == Number {
      ignore(self.bump())
    } else {
      self.error("expected-number", "Expected a number after the sign.")
    }
  } else if token.kind == Ident && !is_reserved(token.text) {
    ignore(self.qualified())
  } else {
    self.error("expected-value", "Expected a constant value.")
  }
}

///|
fn Parser::node(
  self : Parser,
  kind : NodeKind,
  start : Int32,
  name : Token,
  type_ : TypeExpr?,
  children : Array[SyntaxNode],
  documentation~ : String = "",
  type_span~ : Span? = None,
) -> SyntaxNode {
  {
    kind,
    name: name.text,
    type_,
    type_span,
    span: { start, end: self.last_end.max(name.span.end).max(start), },
    selection: name.span,
    children,
    documentation: combined_documentation(
      documentation,
      self.trailing_documentation(),
    ),
  }
}

///|
fn Parser::field(
  self : Parser,
  kind : NodeKind,
  depth : Int32,
) -> (SyntaxNode, IntegerLiteral?) {
  let (start, documentation) = self.documented_start()
  let id = if self.current().kind == Number || self.at("-") || self.at("+") {
    let id = self.integer()
    if self.expect(":") {
      id
    } else {
      None
    }
  } else {
    None
  }
  self.complete(FieldType)
  if !self.take("required") {
    ignore(self.take("optional"))
  }
  let (type_, type_span) = if kind == Throw {
    self.root_type()
  } else {
    (self.type_expr(0), None)
  }
  let name = self.field_name()
  if self.take("=") {
    self.const_value(0)
  }
  ignore(self.take("xsd_optional"))
  ignore(self.take("xsd_nillable"))
  if self.take("xsd_attrs") {
    ignore(self.expect("{"))
    ignore(self.fields("}", Field, depth=depth + 1))
  }
  self.annotations()
  let documentation = self.documented_separator(documentation)
  (
    self.node(kind, start, name, Some(type_), [], documentation~, type_span~),
    id,
  )
}

///|
fn Parser::fields(
  self : Parser,
  close : String,
  kind : NodeKind,
  depth~ : Int32 = 0,
) -> Array[SyntaxNode] {
  let fields : Array[SyntaxNode] = []
  if depth > 128 {
    self.error("nesting-limit", "Field nesting exceeds 128 levels.")
    return fields
  }
  let names = self.duplicate_scope()
  let ids = self.duplicate_scope()
  while !self.eof() &&
        !self.at(close) &&
        !self.at("}") &&
        !is_definition(self.current().text) {
    let before = self.cursor
    let (field, id) = self.field(kind, depth)
    if field.name != "<missing>" {
      if !(field.type_ is Some(Invalid)) {
        self.check_number(ids, id, "duplicate-field-id", "field ID")
        self.check_name(
          names,
          field.name,
          field.selection,
          "duplicate-field-name",
          "field name",
        )
      }
      fields.push(field)
    }
    if self.cursor == before {
      ignore(self.bump())
    }
  }
  self.complete(FieldType)
  ignore(self.expect(close))
  fields
}

///|
fn Parser::parse_method(self : Parser) -> SyntaxNode {
  let (start, documentation) = self.documented_start()
  ignore(self.take("oneway"))
  self.complete(ReturnType)
  let type_ = if self.take("void") { Named("void") } else { self.type_expr(0) }
  let name = self.identifier()
  let children = if self.expect("(") { self.fields(")", Parameter) } else { [] }
  self.complete(AfterParameters)
  if self.take("throws") {
    if self.expect("(") {
      for node in self.fields(")", Throw) {
        children.push(node)
      }
    }
  }
  self.annotations()
  let documentation = self.documented_separator(documentation)
  self.node(Method, start, name, Some(type_), children, documentation~)
}

///|
fn Parser::definition(self : Parser) -> SyntaxNode? {
  let (start, documentation) = self.documented_start()
  let keyword = self.bump()
  match keyword.text {
    "include" | "cpp_include" => {
      if keyword.text == "include" {
        self.complete(IncludePath)
      }
      let path = self.current()
      self.string_literal()
      let documentation = self.documented_separator(documentation)
      if path.kind == Quoted {
        if keyword.text == "include" {
          if include_from_token(path) is Some(include_) {
            self.includes.push(include_)
          }
        }
        Some(self.node(Include, start, path, None, [], documentation~))
      } else {
        None
      }
    }
    "namespace" => {
      if !self.take("*") {
        ignore(self.qualified())
      }
      let name = self.qualified()
      self.annotations()
      let documentation = self.documented_separator(documentation)
      Some(self.node(Namespace, start, name, None, [], documentation~))
    }
    "php_namespace" | "xsd_namespace" => {
      let name = self.current()
      self.string_literal()
      let documentation = self.documented_separator(documentation)
      if name.kind == Quoted {
        Some(self.node(Namespace, start, name, None, [], documentation~))
      } else {
        None
      }
    }
    "typedef" => {
      let (type_, type_span) = self.root_type()
      let name = self.identifier()
      self.annotations()
      let documentation = self.documented_separator(documentation)
      Some(
        self.node(
          Typedef,
          start,
          name,
          Some(type_),
          [],
          documentation~,
          type_span~,
        ),
      )
    }
    "const" => {
      let type_ = self.type_expr(0)
      let name = self.identifier()
      ignore(self.expect("="))
      self.const_value(0)
      self.annotations()
      let documentation = self.documented_separator(documentation)
      Some(self.node(Const, start, name, Some(type_), [], documentation~))
    }
    "enum" | "senum" => {
      let string_enum = keyword.text == "senum"
      let name = self.identifier()
      let children : Array[SyntaxNode] = []
      if self.expect("{") {
        let names = self.duplicate_scope()
        let values = self.duplicate_scope()
        while !self.eof() &&
              !self.at("}") &&
              !is_definition(self.current().text) {
          let before = self.cursor
          let (entry_start, entry_documentation) = self.documented_start()
          let entry = if string_enum {
            let token = self.current()
            self.string_literal()
            if token.kind == Quoted {
              token
            } else {
              { ..token, text: "<missing>", }
            }
          } else {
            self.identifier()
          }
          let value = if !string_enum && self.take("=") {
            self.integer()
          } else {
            None
          }
          if entry.text != "<missing>" {
            self.check_name(
              names,
              entry.text,
              entry.span,
              "duplicate-enum-member",
              "enum member",
            )
            self.check_number(
              values, value, "duplicate-enum-value", "enum value",
            )
          }
          self.annotations()
          let entry_documentation = self.documented_separator(
            entry_documentation,
          )
          if entry.text != "<missing>" {
            children.push(
              self.node(
                EnumMember,
                entry_start,
                entry,
                None,
                [],
                documentation=entry_documentation,
              ),
            )
          }
          if self.cursor == before {
            ignore(self.bump())
          }
        }
        ignore(self.expect("}"))
      }
      self.annotations()
      let documentation = self.documented_separator(documentation)
      let kind = if string_enum { StringEnum } else { Enum }
      Some(self.node(kind, start, name, None, children, documentation~))
    }
    "struct" | "union" | "exception" => {
      let name = self.identifier()
      ignore(self.take("xsd_all"))
      let children = if self.expect("{") { self.fields("}", Field) } else { [] }
      self.annotations()
      let documentation = self.documented_separator(documentation)
      let kind = match keyword.text {
        "union" => NodeKind::Union
        "exception" => NodeKind::Exception
        _ => NodeKind::Struct
      }
      Some(self.node(kind, start, name, None, children, documentation~))
    }
    "service" => {
      let name = self.identifier()
      self.complete(ServiceHeader)
      let parent = if self.take("extends") {
        self.complete(ParentService(name.text))
        let base = self.qualified()
        if base.text != "<missing>" && !base.text.has_suffix(".") {
          self.references.push({
            name: base.text,
            kind: "service",
            span: base.span,
            imported: None,
          })
        }
        Some(Named(base.text))
      } else {
        None
      }
      let children : Array[SyntaxNode] = []
      if self.expect("{") {
        let names = self.duplicate_scope()
        while !self.eof() &&
              !self.at("}") &&
              !is_definition(self.current().text) {
          let before = self.cursor
          let operation = self.parse_method()
          if operation.name != "<missing>" {
            self.check_name(
              names,
              operation.name,
              operation.selection,
              "duplicate-method-name",
              "RPC method",
            )
            children.push(operation)
          }
          if self.cursor == before {
            ignore(self.bump())
          }
        }
        self.complete(MethodStart)
        ignore(self.expect("}"))
      }
      self.annotations()
      let documentation = self.documented_separator(documentation)
      Some(self.node(Service, start, name, parent, children, documentation~))
    }
    _ => {
      self.diagnostics.push({
        code: "unexpected-token",
        message: "Expected a Thrift declaration; found '\{keyword.text}'.",
        span: keyword.span,
      })
      None
    }
  }
}

///|
fn new_parser(
  source : String,
  tokens : Array[Token],
  diagnostics : Array[Diagnostic],
  comments : Array[Comment],
  probe~ : CompletionProbe? = None,
  check_duplicates~ : Bool = false,
) -> Parser {
  {
    source,
    tokens,
    diagnostics,
    includes: [],
    references: [],
    comments,
    probe,
    check_duplicates,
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
      if node.kind != Include && node.kind != Namespace {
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
  parse_document(source, check_duplicates=false)
}

///|
fn parse_document(source : String, check_duplicates~ : Bool) -> ParseResult {
  let (tokens, diagnostics, comments) = lex(source)
  let parser = new_parser(
    source,
    tokens,
    diagnostics,
    comments,
    check_duplicates~,
  )
  {
    nodes: parser.document(),
    diagnostics,
    includes: parser.includes,
    references: parser.references.map(fn(reference) {
      {
        ..reference,
        imported: imported_reference(source, parser.includes, reference),
      }
    }),
    comments,
  }
}
