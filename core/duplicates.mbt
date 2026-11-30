///|
priv struct IntegerLiteral {
  text : String
  negative : Bool
  hex : Bool
  span : Span
}

///|
fn[K : Hash + Eq] Parser::duplicate_scope(
  self : Parser,
) -> @hashset.HashSet[K]? {
  if self.check_duplicates {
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
    })
  }
}

///|
fn Parser::check_number(
  self : Parser,
  scope : @hashset.HashSet[@bigint.BigInt]?,
  literal : IntegerLiteral?,
  code : String,
  subject : String,
) -> Unit {
  guard scope is Some(seen) && literal is Some(literal) else { return }
  // Compare values rather than spellings, without losing precision in JS.
  let value = try {
    if literal.hex {
      @string.parse_bigint(literal.text[2:], radix=16)
    } else {
      @string.parse_bigint(literal.text[:])
    }
  } catch {
    _ => return
  }
  let value = if literal.negative { -value } else { value }
  if !seen.insert_and_check(value) {
    self.diagnostics.push({
      code,
      message: "Duplicate \{subject} \{value}.",
      span: literal.span,
    })
  }
}
