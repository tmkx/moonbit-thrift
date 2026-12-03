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
  required_span~ : Span? = None,
  value_span~ : Span? = None,
) -> SyntaxNode {
  {
    kind,
    name: name.text,
    type_,
    type_span,
    required_span,
    value_span,
    field_id: None,
    enum_value: None,
    implicit_value: None,
    oneway: None,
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
  if kind != Throw {
    self.complete(FieldType)
  }
  let required = self.current().span
  let required_span = if self.take("required") {
    Some(required)
  } else {
    if self.take("optional") && kind == Parameter && self.check_semantics {
      self.diagnostics.push({
        code: "optional-rpc-parameter",
        message: "The optional keyword is ignored for RPC parameters.",
        span: required,
        severity: Some("warning"),
      })
    }
    None
  }
  let (type_, type_span) = if kind == Throw {
    self.complete(ThrowType)
    self.root_type()
  } else {
    (self.type_expr(0), None)
  }
  let name = self.field_name()
  let value_span = if self.take("=") {
    self.value_initializer(type_)
  } else {
    None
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
    self.node(
      kind,
      start,
      name,
      Some(type_),
      [],
      documentation~,
      type_span~,
      required_span~,
      value_span~,
    ),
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
  let mut next_id = Some(1N)
  while !self.eof() &&
        !self.at(close) &&
        !self.at("}") &&
        !is_definition(self.current().text) {
    let before = self.cursor
    let explicit_id = self.current().kind == Number ||
      self.at("-") ||
      self.at("+")
    let (field, id) = self.field(kind, depth)
    if field.name != "<missing>" {
      let mut field_id = None
      if !(field.type_ is Some(Invalid)) {
        let value = if explicit_id {
          id.bind(fn(id) { id.value() })
        } else {
          next_id
        }
        next_id = value.map(fn(value) { value + 1N })
        if value is Some(value) && value >= -2147483648N && value <= 2147483647N {
          field_id = Some(value.to_int())
        }
        if self.check_semantics && value is Some(value) {
          let span = match id {
            Some(id) => id.span
            None => field.selection
          }
          self.check_number(ids, value, span, "duplicate-field-id", "field ID")
          if value < -32768N || value > 32767N {
            self.diagnostics.push({
              code: "field-id-out-of-range",
              message: "Field IDs must fit in the signed 16-bit range (-32768..32767).",
              span,
              severity: Some("warning"),
            })
          }
        }
        self.check_name(
          names,
          field.name,
          field.selection,
          "duplicate-field-name",
          "field name",
        )
      } else {
        next_id = None
      }
      fields.push({
        ..field,
        field_id,
        implicit_value: field_id.map(fn(_) { !explicit_id }),
      })
    } else {
      next_id = None
    }
    if self.cursor == before {
      ignore(self.bump())
    }
  }
  self.complete(if kind == Throw { ThrowType } else { FieldType })
  ignore(self.expect(close))
  fields
}

///|
fn Parser::parse_method(self : Parser) -> SyntaxNode {
  let (start, documentation) = self.documented_start()
  let is_oneway = self.take("oneway")
  self.complete(ReturnType)
  let (type_, nonvoid_return) = if self.take("void") {
    (Named("void"), None)
  } else if is_oneway {
    self.root_type()
  } else {
    (self.type_expr(0), None)
  }
  let name = self.identifier()
  let children = if self.expect("(") { self.fields(")", Parameter) } else { [] }
  self.complete(AfterParameters)
  let throws_start = self.current().span.start
  let mut throws_clause = None
  if self.take("throws") && self.expect("(") {
    let before = self.diagnostics.length()
    let exceptions = self.fields(")", Throw)
    if is_oneway &&
      !exceptions.is_empty() &&
      !self.diagnostics[before:].any(fn(diagnostic) {
        diagnostic.severity != Some("warning")
      }) {
      throws_clause = Some({ start: throws_start, end: self.last_end, })
    }
    for exception_ in exceptions {
      children.push(exception_)
    }
  }
  self.annotations()
  let documentation = self.documented_separator(documentation)
  let node = self.node(
    Method,
    start,
    name,
    Some(type_),
    children,
    documentation~,
  )
  if is_oneway {
    { ..node, oneway: Some({ nonvoid_return, throws_clause, }), }
  } else {
    node
  }
}

///|
fn Parser::check_enum_value(
  self : Parser,
  values : @hashset.HashSet[@bigint.BigInt]?,
  value : @bigint.BigInt,
  span : Span,
  explicit~ : Bool,
) -> @bigint.BigInt? {
  let out_of_range = value < -2147483648N || value > 2147483647N
  if explicit || !out_of_range {
    self.check_number(values, value, span, "duplicate-enum-value", "enum value")
  }
  if out_of_range {
    self.diagnostics.push({
      code: "enum-value-out-of-range",
      message: "Enum values must fit in the signed 32-bit range (-2147483648..2147483647).",
      span,
      severity: None,
    })
    None
  } else {
    Some(value + 1N)
  }
}

///|
fn Parser::definition(self : Parser) -> SyntaxNode? {
  let (start, documentation) = self.documented_start()
  let keyword = self.bump()
  match keyword.text {
    "include" | "cpp_include" => {
      self.complete(
        if keyword.text == "include" {
          IncludePath
        } else {
          CppIncludePath
        },
      )
      let path = self.current()
      self.string_literal()
      let documentation = self.documented_separator(documentation)
      if path.kind == Quoted {
        if keyword.text == "include" {
          if include_from_token(path) is Some(include_) {
            self.includes.push(include_)
          }
        } else if include_from_token(path) is Some(include_) {
          self.cpp_includes.push(include_)
        }
        Some(self.node(Include, start, path, None, [], documentation~))
      } else {
        None
      }
    }
    "namespace" => {
      let before = self.diagnostics.length()
      self.complete(NamespaceScope)
      let scope = if self.at("*") { self.bump() } else { self.qualified() }
      let name = self.qualified()
      self.annotations()
      if self.check_semantics && self.diagnostics.length() == before {
        match self.namespaces.get(scope.text) {
          Some(first) if first != name.text =>
            self.diagnostics.push({
              code: "conflicting-namespace",
              message: "Namespace for '\{scope.text}' was already declared as '\{first}'.",
              span: name.span,
              severity: Some("warning"),
            })
          Some(_) => ()
          None => self.namespaces[scope.text] = name.text
        }
      }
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
      let has_initializer = self.expect("=")
      let initializer = self.value_initializer(type_)
      let value_span = if has_initializer { initializer } else { None }
      self.annotations()
      let documentation = self.documented_separator(documentation)
      Some(
        self.node(
          Const,
          start,
          name,
          Some(type_),
          [],
          documentation~,
          value_span~,
        ),
      )
    }
    "enum" | "senum" => {
      let string_enum = keyword.text == "senum"
      let name = self.identifier()
      let children : Array[SyntaxNode] = []
      if self.expect("{") {
        let names = self.duplicate_scope()
        let values = self.duplicate_scope()
        let mut next_value = if !string_enum && self.check_semantics {
          Some(0N)
        } else {
          None
        }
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
          let has_value = !string_enum && self.take("=")
          let literal = if has_value {
            self.integer(allow_octal=true)
          } else {
            None
          }
          let mut enum_value = None
          if entry.text != "<missing>" {
            self.check_name(
              names,
              entry.text,
              entry.span,
              "duplicate-enum-member",
              "enum member",
            )
            // An invalid explicit value leaves implicit successors unknown.
            let value = if !self.check_semantics {
              None
            } else if has_value {
              literal.bind(fn(literal) { literal.value() })
            } else {
              next_value
            }
            next_value = if value is Some(value) {
              let span = match literal {
                Some(literal) => literal.span
                None => entry.span
              }
              let next = self.check_enum_value(
                values,
                value,
                span,
                explicit=has_value,
              )
              if next is Some(_) {
                enum_value = Some(value.to_int())
              }
              next
            } else {
              None
            }
          } else {
            next_value = None
          }
          self.annotations()
          let entry_documentation = self.documented_separator(
            entry_documentation,
          )
          if entry.text != "<missing>" {
            let child = self.node(
              EnumMember,
              entry_start,
              entry,
              None,
              [],
              documentation=entry_documentation,
            )
            children.push({
              ..child,
              enum_value,
              implicit_value: enum_value.map(fn(_) { !has_value }),
            })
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
      let (parent, type_span) = if self.take("extends") {
        self.complete(ParentService(name.text))
        let base = self.qualified()
        if base.text != "<missing>" && !base.text.has_suffix(".") {
          self.references.push({
            name: base.text,
            kind: "service",
            span: base.span,
            imported: None,
            value_context: None,
            value_qualifier: None,
            annotation: None,
          })
          (Some(Named(base.text)), Some(base.span))
        } else {
          (Some(Named(base.text)), None)
        }
      } else {
        (None, None)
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
      Some(
        self.node(
          Service,
          start,
          name,
          parent,
          children,
          documentation~,
          type_span~,
        ),
      )
    }
    _ => {
      self.diagnostics.push({
        code: "unexpected-token",
        message: "Expected a Thrift declaration; found '\{keyword.text}'.",
        span: keyword.span,
        severity: None,
      })
      None
    }
  }
}
