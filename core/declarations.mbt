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
  qualifier~ : String? = None,
  qualifier_span~ : Span? = None,
  namespace_scope~ : String? = None,
  value_span~ : Span? = None,
  annotations~ : Array[Annotation] = [],
) -> SyntaxNode {
  {
    kind,
    name: name.text,
    type_,
    type_span,
    required_span,
    qualifier,
    qualifier_span,
    namespace_scope,
    value_span,
    annotations: if annotations.is_empty() {
      None
    } else {
      Some(annotations)
    },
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
) -> (SyntaxNode, Bool, IntegerLiteral?) {
  let (start, documentation) = self.documented_start()
  let explicit_id = self.current().kind == Number ||
    self.at("-") ||
    self.at("+")
  let id = if explicit_id {
    let id = self.integer(field_id=true)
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
  let qualifier_token = self.current()
  let (qualifier, qualifier_span) = if self.take("required") {
    (Some("required"), Some(qualifier_token.span))
  } else {
    let optional = self.take("optional")
    if optional && kind == Parameter && self.check_semantics {
      self.diagnostics.push({
        code: "optional-rpc-parameter",
        message: "The optional keyword is ignored for RPC parameters.",
        span: qualifier_token.span,
        severity: Some("warning"),
      })
    }
    if optional {
      (Some("optional"), Some(qualifier_token.span))
    } else {
      (None, None)
    }
  }
  if kind == Throw {
    self.complete(ThrowType)
  }
  let (type_, type_span) = self.root_type()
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
  let annotations = self.annotations()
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
      required_span=if qualifier == Some("required") {
        qualifier_span
      } else {
        None
      },
      qualifier~,
      qualifier_span~,
      value_span~,
      annotations~,
    ),
    explicit_id,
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
  let mut next_id = Some(if self.apache_field_ids { -1N } else { 1N })
  while !self.eof() &&
        !self.at(close) &&
        !self.at("}") &&
        !is_definition(self.current().text) {
    let before = self.cursor
    let (field, explicit_id, id) = self.field(kind, depth)
    if field.name != "<missing>" {
      let mut field_id = None
      if !(field.type_ is Some(Invalid)) {
        let specified = id.bind(fn(id) { id.value() })
        let mut value = if explicit_id { specified } else { next_id }
        if self.apache_field_ids {
          let nonpositive = specified is Some(number) && number <= 0N
          if nonpositive && id is Some(id) {
            if self.check_semantics {
              self.diagnostics.push({
                code: "apache-nonpositive-field-id",
                message: "Apache Thrift ignores nonpositive explicit field IDs by default.",
                span: id.span,
                severity: Some("warning"),
              })
            }
            value = next_id
          }
          if !explicit_id || nonpositive {
            next_id = value.map(fn(value) { value - 1N })
          }
        } else {
          next_id = value.map(fn(value) { value + 1N })
        }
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
fn Parser::streaming_type(self : Parser) -> (TypeExpr, Array[SyntaxNode]) {
  let keyword = self.bump()
  ignore(self.expect("<"))
  let item = self.type_expr(0)
  let children = if self.take("throws") && self.expect("(") {
    self.fields(")", Throw)
  } else {
    []
  }
  let final_ = if keyword.text == "sink" && self.take(",") {
    let value = self.type_expr(0)
    if self.take("throws") && self.expect("(") {
      for child in self.fields(")", Throw) {
        children.push(child)
      }
    }
    Some(value)
  } else {
    None
  }
  ignore(self.expect(">"))
  (
    if keyword.text == "stream" {
      Stream(item)
    } else {
      Sink(item, final_)
    },
    children,
  )
}

///|
fn Parser::return_clause(self : Parser) -> (TypeExpr, Array[SyntaxNode]) {
  let types : Array[TypeExpr] = []
  let children : Array[SyntaxNode] = []
  let first = self.current()
  let may_start_with_interaction = first.kind == Ident &&
    !is_reserved(first.text)
  if self.take("void") {
    types.push(Named("void"))
  } else if self.at("stream") || self.at("sink") {
    let (type_, nested) = self.streaming_type()
    types.push(type_)
    for child in nested {
      children.push(child)
    }
  } else {
    types.push(self.type_expr(0))
  }
  while self.take(",") {
    let permits_response = may_start_with_interaction &&
      types.length() == 1 &&
      types[0] is Named(_)
    if permits_response && types[0] is Named(name) {
      self.complete(ReturnContinuation(name))
    } else if !types.any(fn(type_) {
        type_ is Stream(_) || type_ is Sink(_, Some(_))
      }) {
      self.complete(
        StreamingContinuation(
          types[types.length() - 1] == Named("void"),
          types.any(fn(type_) { type_ is Sink(_, _) }),
        ),
      )
    } else {
      self.complete(Blocked)
    }
    if self.at("stream") || self.at("sink") {
      let (type_, nested) = self.streaming_type()
      types.push(type_)
      for child in nested {
        children.push(child)
      }
    } else if permits_response && !self.eof() {
      types.push(
        if self.take("void") {
          Named("void")
        } else {
          self.type_expr(0)
        },
      )
      if types[types.length() - 1] is Invalid {
        break
      }
    } else {
      self.error(
        "expected-streaming-type", "Expected a stream or sink return type.",
      )
      break
    }
  }
  (if types.length() == 1 { types[0] } else { Response(types) }, children)
}

///|
fn Parser::parse_method(self : Parser) -> SyntaxNode {
  let (start, documentation) = self.documented_start()
  let qualifier = self.current().text
  let qualifier_span = self.current().span
  let is_oneway = qualifier == "oneway"
  if is_oneway || qualifier == "readonly" || qualifier == "idempotent" {
    ignore(self.bump())
  }
  self.complete(ReturnType)
  let return_start = self.current().span.start
  let (type_, children) = self.return_clause()
  let return_span = { start: return_start, end: self.last_end, }
  let nonvoid_return = if is_oneway && type_ != Named("void") {
    Some({ start: return_start, end: self.last_end, })
  } else {
    None
  }
  let name = self.identifier()
  if self.expect("(") {
    for child in self.fields(")", Parameter) {
      children.push(child)
    }
  }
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
  let annotations = self.annotations()
  let documentation = self.documented_separator(documentation)
  let node = self.node(
    Method,
    start,
    name,
    Some(type_),
    children,
    documentation~,
    annotations~,
    type_span=Some(return_span),
    qualifier=if is_oneway ||
      qualifier == "readonly" ||
      qualifier == "idempotent" {
      Some(qualifier)
    } else {
      None
    },
    qualifier_span=if is_oneway ||
      qualifier == "readonly" ||
      qualifier == "idempotent" {
      Some(qualifier_span)
    } else {
      None
    },
  )
  if is_oneway {
    { ..node, oneway: Some({ nonvoid_return, throws_clause, }), }
  } else {
    node
  }
}

///|
fn Parser::parse_performs(self : Parser) -> SyntaxNode {
  let (start, documentation) = self.documented_start()
  ignore(self.take("performs"))
  self.complete(InteractionType)
  let name = self.qualified()
  if name.text != "<missing>" && !name.text.has_suffix(".") {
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
  self.separator()
  self.node(
    Performs,
    start,
    name,
    Some(Named(name.text)),
    [],
    documentation~,
    type_span=Some(name.span),
  )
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
    "package" => {
      let name = self.current()
      if name.kind == Quoted {
        self.string_literal()
      } else if !self.at(";") {
        self.error("expected-package", "Expected a package string or ';'.")
      }
      self.separator()
      let documentation = self.documented_separator(documentation)
      Some(self.node(Package, start, name, None, [], documentation~))
    }
    "namespace" => {
      let before = self.diagnostics.length()
      self.complete(NamespaceScope)
      let scope = if self.at("*") { self.bump() } else { self.qualified() }
      let name = self.qualified()
      let annotations = self.annotations()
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
      Some(
        self.node(
          Namespace,
          start,
          name,
          None,
          [],
          documentation~,
          annotations~,
          namespace_scope=Some(scope.text),
        ),
      )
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
      let annotations = self.annotations()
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
          annotations~,
        ),
      )
    }
    "const" => {
      let type_ = self.type_expr(0)
      let name = self.identifier()
      let has_initializer = self.expect("=")
      let initializer = self.value_initializer(type_)
      let value_span = if has_initializer { initializer } else { None }
      let annotations = self.annotations()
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
          annotations~,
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
            self.integer(field_id=false)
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
          let annotations = self.annotations()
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
              value_span=literal.map(fn(literal) { literal.span }),
              annotations~,
            )
            children.push({
              ..child,
              enum_value,
              implicit_value: if string_enum {
                None
              } else {
                Some(!has_value)
              },
            })
          }
          if self.cursor == before {
            ignore(self.bump())
          }
        }
        ignore(self.expect("}"))
      }
      let annotations = self.annotations()
      let documentation = self.documented_separator(documentation)
      let kind = if string_enum { StringEnum } else { Enum }
      Some(
        self.node(
          kind,
          start,
          name,
          None,
          children,
          documentation~,
          annotations~,
        ),
      )
    }
    "struct" | "union" | "exception" => {
      let name = self.identifier()
      ignore(self.take("xsd_all"))
      let children = if self.expect("{") { self.fields("}", Field) } else { [] }
      let annotations = self.annotations()
      let documentation = self.documented_separator(documentation)
      let kind = match keyword.text {
        "union" => NodeKind::Union
        "exception" => NodeKind::Exception
        _ => NodeKind::Struct
      }
      Some(
        self.node(
          kind,
          start,
          name,
          None,
          children,
          documentation~,
          annotations~,
        ),
      )
    }
    "service" | "interaction" => {
      let interaction = keyword.text == "interaction"
      let name = self.identifier()
      self.complete(ServiceHeader)
      let (parent, type_span) = if !interaction && self.take("extends") {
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
            initializer: None,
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
          let operation = if self.at("performs") {
            self.parse_performs()
          } else {
            self.parse_method()
          }
          if operation.name != "<missing>" {
            self.check_name(
              names,
              if operation.kind == Performs {
                "create" + operation.name
              } else {
                operation.name
              },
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
      let annotations = self.annotations()
      let documentation = self.documented_separator(documentation)
      Some(
        self.node(
          if interaction {
            Interaction
          } else {
            Service
          },
          start,
          name,
          parent,
          children,
          documentation~,
          type_span~,
          annotations~,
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
