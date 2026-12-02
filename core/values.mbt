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
    _ => None
  }
}

///|
fn value_context(type_ : TypeExpr) -> ValueContext? {
  value_type(type_).map(fn(root) { { root, path: [], } })
}

///|
fn value_child(context : ValueContext?, step : String) -> ValueContext? {
  context.map(fn(context) {
    { root: context.root, path: [..context.path, step], }
  })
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
) -> Unit {
  if context is Some(context) {
    self.value_literals.push({
      context,
      kind,
      span: { start, end: self.last_end, },
      text,
    })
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
    while !self.eof() &&
          !self.at("]") &&
          !self.at("}") &&
          !is_definition(self.current().text) {
      let before = self.cursor
      self.const_value(depth + 1, structured~, expected=item, bind~)
      self.separator()
      if self.cursor == before {
        ignore(self.bump())
      }
    }
    if bind {
      self.complete(Value(item))
    }
    if self.expect("]") {
      self.value_literal(expected, "list", start)
    }
  } else if self.take("{") {
    let key = value_child(expected, "key")
    let value = value_child(expected, "value")
    // The resolver confirms the map type before treating a key as a value reference.
    let bind_key = bind && key is Some(_)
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
        self.const_value(depth + 1, structured~, expected=key, bind=bind_key)
        ignore(self.expect(":"))
      }
      self.const_value(depth + 1, structured~, expected=value, bind~)
      self.separator()
      if self.cursor == before {
        ignore(self.bump())
      }
    }
    if bind_key {
      self.complete(Value(key))
    }
    if self.expect("}") {
      self.value_literal(expected, "map", start)
    }
  } else if token.kind == Quoted {
    ignore(self.bump())
    self.value_literal(expected, "string", start)
  } else if token.kind == Number {
    ignore(self.bump())
    self.value_literal(
      expected,
      number_kind(token.text),
      start,
      text=token.text,
    )
  } else if token.text == "true" || token.text == "false" {
    ignore(self.bump())
    self.value_literal(
      expected,
      "integer",
      start,
      text=if token.text == "true" { "1" } else { "0" },
    )
  } else if self.take("-") || self.take("+") {
    if self.current().kind == Number {
      let number = self.bump()
      self.value_literal(
        expected,
        number_kind(number.text),
        start,
        text=token.text + number.text,
      )
    } else {
      self.error("expected-number", "Expected a number after the sign.")
    }
  } else if token.kind == Ident && !is_reserved(token.text) {
    let name = self.qualified()
    if bind && !name.text.has_suffix(".") {
      self.references.push({
        name: name.text,
        kind: "value",
        span: name.span,
        imported: None,
        value_context: expected,
        value_qualifier: None,
      })
    }
  } else {
    self.error("expected-value", "Expected a constant value.")
  }
}
