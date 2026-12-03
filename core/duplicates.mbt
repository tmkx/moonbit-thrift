///|
priv struct IntegerLiteral {
  text : String
  negative : Bool
  radix : Int32
  span : Span
}

///|
fn IntegerLiteral::value(self : IntegerLiteral) -> @bigint.BigInt? {
  // Normalize spellings without losing precision in JS.
  let value = try {
    if self.radix == 10 {
      @string.parse_bigint(self.text[:])
    } else {
      @string.parse_bigint(self.text[2:], radix=self.radix)
    }
  } catch {
    _ => return None
  }
  Some(if self.negative { -value } else { value })
}

///|
fn[K : Hash + Eq] Parser::duplicate_scope(
  self : Parser,
) -> @hashset.HashSet[K]? {
  if self.check_semantics {
    Some(@hashset.from_array([]))
  } else {
    None
  }
}

///|
fn Parser::check_name(
  self : Parser,
  scope : @hashset.HashSet[String]?,
  name : String,
  span : Span,
  code : String,
  subject : String,
) -> Unit {
  if scope is Some(seen) && name != "<missing>" && !seen.insert_and_check(name) {
    self.diagnostics.push({
      code,
      message: "Duplicate \{subject} '\{name}'.",
      span,
      severity: None,
    })
  }
}

///|
fn Parser::check_number(
  self : Parser,
  scope : @hashset.HashSet[@bigint.BigInt]?,
  value : @bigint.BigInt,
  span : Span,
  code : String,
  subject : String,
) -> Unit {
  if scope is Some(seen) && !seen.insert_and_check(value) {
    self.diagnostics.push({
      code,
      message: "Duplicate \{subject} \{value}.",
      span,
      severity: None,
    })
  }
}
