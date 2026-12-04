///|
fn value_type(type_ : TypeExpr) -> ValueType? {
  match type_ {
    Named(name) if !name.has_suffix(".") => Some({ name, args: [], })
    List(item) =>
      value_type(item).map(fn(item) { { name: "list", args: [item], } })
    Set(item) =>
      value_type(item).map(fn(item) { { name: "set", args: [item], } })
    Map(key, item) =>
      if value_type(key) is Some(key) && value_type(item) is Some(item) {
        Some({ name: "map", args: [key, item], })
      } else {
        None
      }
    Stream(item) =>
      value_type(item).map(fn(item) { { name: "stream", args: [item], } })
    Sink(item, final_) =>
      value_type(item).map(fn(item) {
        {
          name: "sink",
          args: match final_.bind(value_type) {
            Some(final_) => [item, final_]
            None => [item]
          },
        }
      })
    Response(items) => {
      let args : Array[ValueType] = []
      for item in items {
        match value_type(item) {
          Some(item) => args.push(item)
          None => return None
        }
      }
      Some({ name: "response", args, })
    }
    _ => None
  }
}

///|
fn value_context(type_ : TypeExpr) -> ValueContext? {
  value_type(type_).map(fn(root) {
    { root, path: [], annotation: None, initializer: None, }
  })
}

///|
fn value_child(context : ValueContext?, step : String) -> ValueContext? {
  context.map(fn(context) { { ..context, path: [..context.path, step], } })
}

///|
fn number_kind(text : String) -> String {
  if text.has_prefix("0x") || text.has_prefix("0X") {
    "integer"
  } else if text.contains(".") || text.contains("e") || text.contains("E") {
    "double"
  } else {
    "integer"
  }
}

///|
fn Parser::value_literal(
  self : Parser,
  context : ValueContext?,
  kind : String,
  start : Int32,
  text~ : String = "",
  bytes~ : Array[Int32]? = None,
  fields~ : Array[ValueField]? = None,
  non_field_keys~ : Array[Span]? = None,
  literal_keys~ : Array[LiteralKey]? = None,
  elements~ : Array[LiteralElement]? = None,
  incomplete~ : Bool? = None,
  outer_context~ : ValueContext? = None,
) -> Unit {
  if context is Some(context) {
    self.value_literals.push({
      context,
      outer_context,
      kind,
      span: { start, end: self.last_end, },
      text,
      bytes,
      fields,
      non_field_keys,
      literal_keys,
      elements,
      incomplete,
    })
  }
}

///|
fn value_field(token : Token, assignment~ : Bool? = None) -> ValueField? {
  let text = token.text
  let length = text.length()
  let name = if token.kind == Ident &&
    (assignment is Some(true) || !is_reserved(text)) {
    text
  } else if token.kind == Quoted &&
    length >= 2 &&
    text.code_unit_at(0) == text.code_unit_at(length - 1) {
    decode_string_content(text[1:length - 1].to_owned())
  } else {
    return None
  }
  Some({ name, span: token.span, assignment, })
}

///|
fn Parser::value_initializer(self : Parser, type_ : TypeExpr) -> Span? {
  let start = self.current().span.start
  let before = self.diagnostics.length()
  self.const_value(0, expected=value_context(type_))
  if self.last_end > start && self.diagnostics.length() == before {
    Some({ start, end: self.last_end, })
  } else {
    None
  }
}

///|
fn Parser::at_value_boundary(self : Parser) -> Bool {
  match self.current().text {
    ")" | "]" | "}" | "@" => true
    _ => self.eof()
  }
}

///|
fn Parser::starts_field_id(self : Parser) -> Bool {
  let index = self.cursor + (if self.at("-") || self.at("+") { 1 } else { 0 })
  index + 1 < self.tokens.length() &&
  self.tokens[index].kind == Number &&
  self.tokens[index + 1].text == ":"
}

///|
fn Parser::assignment_value(
  self : Parser,
  depth : Int32,
  start : Int32,
  context : ValueContext?,
  structured~ : Bool,
  outer_context~ : ValueContext? = None,
) -> Unit {
  let fields : Array[ValueField] = []
  let elements : Array[LiteralElement] = []
  while !self.at_value_boundary() &&
        (!is_definition(self.current().text) || self.structured_key()) {
    let before = self.cursor
    let field = self.field_name()
    let value = if self.expect("=") && field.text != "<missing>" {
      fields.push({
        name: field.text,
        span: field.span,
        assignment: Some(true),
      })
      value_child(context, "field:" + field.text)
    } else {
      None
    }
    let value_start = self.current().span.start
    let before_value = self.cursor
    self.const_value(depth, structured~, expected=value)
    if value is Some(_) && self.cursor > before_value {
      elements.push({
        key: Some(field.span),
        value: { start: value_start, end: self.last_end, },
      })
    }
    self.separator()
    if self.cursor == before {
      ignore(self.bump())
    }
  }
  if value_child(context, "key") is Some(key) {
    self.complete(MapKey(key, fields, start))
  }
  let closed = self.expect("}")
  if closed || self.eof() {
    self.value_literal(
      context,
      "map",
      start,
      fields=Some(fields),
      elements=Some(elements),
      incomplete=if closed { None } else { Some(true) },
      outer_context~,
    )
  }
}

///|
fn Parser::const_value(
  self : Parser,
  depth : Int32,
  structured~ : Bool = false,
  expected~ : ValueContext? = None,
  bind~ : Bool = true,
) -> Unit {
  if depth > 128 {
    self.error("nesting-limit", "Constant nesting exceeds 128 levels.")
    return
  }
  let token = self.current()
  let start = token.span.start
  if bind {
    self.complete(Value(expected))
  }
  if self.take("[") {
    let item = value_child(expected, "item")
    let elements : Array[LiteralElement] = []
    while !self.at_value_boundary() &&
          !self.starts_field_id() &&
          !is_definition(self.current().text) {
      let before = self.cursor
      let start = self.current().span.start
      self.const_value(depth + 1, structured~, expected=item, bind~)
      if self.cursor > before {
        elements.push({ key: None, value: { start, end: self.last_end, }, })
      }
      self.separator()
      if self.cursor == before {
        ignore(self.bump())
      }
    }
    if bind {
      self.complete(Value(item))
    }
    if self.expect("]") {
      self.value_literal(expected, "list", start, elements=Some(elements))
    }
  } else if self.take("{") {
    let key = value_child(expected, "key")
    let value = value_child(expected, "value")
    // The resolver confirms the map type before treating a key as a value reference.
    let bind_key = bind && key is Some(_)
    let fields : Array[ValueField] = []
    let non_field_keys : Array[Span] = []
    let literal_keys : Array[LiteralKey] = []
    let elements : Array[LiteralElement] = []
    while !self.at_value_boundary() &&
          (
            !is_definition(self.current().text) ||
            (structured && self.structured_key())
          ) {
      let before = self.cursor
      let token = self.current()
      let mut key_span = token.span
      let field = if structured && self.structured_key() {
        let field = value_field(self.bump(), assignment=Some(true))
        ignore(self.bump())
        field
      } else {
        let first_literal = self.value_literals.length()
        let first_reference = self.references.length()
        self.const_value(depth + 1, structured~, expected=key, bind=bind_key)
        let field = if self.cursor == before + 1 {
          value_field(token)
        } else {
          None
        }
        let key_end = self.last_end
        key_span = { start: token.span.start, end: key_end, }
        if self.expect(":") {
          if token.kind == Quoted && field is Some(key) {
            literal_keys.push({
              kind: "string",
              text: key.name,
              bytes: if self.value_literals.length() == first_literal + 1 {
                self.value_literals[first_literal].bytes
              } else {
                None
              },
              span: key.span,
            })
          } else if token.text == "true" || token.text == "false" {
            literal_keys.push({
              kind: "boolean",
              text: if token.text == "true" {
                "1"
              } else {
                "0"
              },
              bytes: None,
              span: token.span,
            })
          } else if (
              token.kind == Number || token.text == "+" || token.text == "-"
            ) &&
            self.value_literals.length() == first_literal + 1 {
            let key = self.value_literals[first_literal]
            if key.kind == "integer" || key.kind == "double" {
              literal_keys.push({
                kind: key.kind,
                text: key.text,
                bytes: None,
                span: key.span,
              })
            }
          } else if self.references.length() == first_reference + 1 {
            let reference = self.references[first_reference]
            if reference.span.start == token.span.start &&
              reference.span.end == key_end {
              literal_keys.push({
                kind: "reference",
                text: reference.name,
                bytes: None,
                span: reference.span,
              })
            }
          }
          if field is None && key_end > token.span.start {
            non_field_keys.push({ start: token.span.start, end: key_end, })
          }
          field
        } else {
          None
        }
      }
      let value = if field is Some(field) {
        fields.push(field)
        value_child(expected, "field:" + field.name)
      } else {
        value
      }
      let start = self.current().span.start
      let before_value = self.cursor
      self.const_value(depth + 1, structured~, expected=value, bind~)
      if self.cursor > before_value {
        elements.push({
          key: Some(key_span),
          value: { start, end: self.last_end, },
        })
      }
      self.separator()
      if self.cursor == before {
        ignore(self.bump())
      }
    }
    if bind && key is Some(key) {
      self.complete(MapKey(key, fields, start))
    }
    let closed = self.expect("}")
    // Keep keys found before EOF for editing incomplete records.
    if closed || (self.eof() && self.last_end > start) {
      let invalid = if non_field_keys.is_empty() {
        None
      } else {
        Some(non_field_keys)
      }
      self.value_literal(
        expected,
        "map",
        start,
        fields=Some(fields),
        non_field_keys=invalid,
        elements=Some(elements),
        incomplete=if closed { None } else { Some(true) },
        literal_keys=if literal_keys.is_empty() {
          None
        } else {
          Some(literal_keys)
        },
      )
    }
  } else if token.kind == Quoted {
    ignore(self.bump())
    let length = token.text.length()
    let (text, bytes) = if length >= 2 &&
      token.text.code_unit_at(0) == token.text.code_unit_at(length - 1) {
      decode_literal(token.text[1:length - 1].to_owned())
    } else {
      ("", None)
    }
    self.value_literal(expected, "string", start, text~, bytes~)
  } else if token.kind == Number {
    ignore(self.bump())
    let kind = number_kind(token.text)
    if kind == "integer" {
      ignore(self.check_integer_dialect(token, token.span))
    }
    self.value_literal(expected, kind, start, text=token.text)
  } else if token.text == "true" || token.text == "false" {
    ignore(self.bump())
    self.value_literal(
      expected,
      "boolean",
      start,
      text=if token.text == "true" { "1" } else { "0" },
    )
  } else if self.take("-") || self.take("+") {
    if self.current().kind == Number {
      let number = self.bump()
      let kind = number_kind(number.text)
      if kind == "integer" {
        ignore(
          self.check_integer_dialect(number, { start, end: number.span.end, }),
        )
      }
      self.value_literal(expected, kind, start, text=token.text + number.text)
    } else {
      self.error("expected-number", "Expected a number after the sign.")
    }
  } else if token.kind == Ident && !is_reserved(token.text) {
    let name = self.qualified()
    if !name.text.has_suffix(".") && self.take("{") {
      self.references.push({
        name: name.text,
        kind: "type",
        span: name.span,
        imported: None,
        value_context: expected,
        value_qualifier: None,
        annotation: None,
        initializer: Some(true),
      })
      let context = value_context(Named(name.text)).map(fn(context) {
        { ..context, initializer: Some(true), }
      })
      self.assignment_value(
        depth + 1,
        start,
        context,
        structured~,
        outer_context=expected,
      )
    } else if bind && !name.text.has_suffix(".") {
      self.references.push({
        name: name.text,
        kind: "value",
        span: name.span,
        imported: None,
        value_context: expected,
        value_qualifier: None,
        annotation: None,
        initializer: None,
      })
    }
  } else {
    self.error("expected-value", "Expected a constant value.")
  }
}
