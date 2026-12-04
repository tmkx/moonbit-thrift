///|
#derive(Debug, Eq)
enum TokenKind {
  Ident
  Number
  Quoted
  Punctuation
  Eof
}

///|
#derive(Debug, Eq)
struct Token {
  kind : TokenKind
  text : String
  span : Span
}

///|
fn is_ident_start(c : Int32) -> Bool {
  (c >= 65 && c <= 90) || (c >= 97 && c <= 122) || c == 95
}

///|
fn is_digit(c : Int32) -> Bool {
  c >= 48 && c <= 57
}

///|
fn is_hex(c : Int32) -> Bool {
  is_digit(c) || (c >= 65 && c <= 70) || (c >= 97 && c <= 102)
}

///|
priv enum Escape {
  Common(Char)
  HexByte(Int32)
  Unicode(Char)
  ContinuedLine
  Preserved
  InvalidEscape
}

///|
fn read_escape(source : String, start : Int32) -> (Escape, Int32) {
  let end = start + 2
  let code = source.code_unit_at(start + 1)
  match code {
    '\\' => (Common('\\'), end)
    '"' => (Common('"'), end)
    '\'' => (Common('\''), end)
    'n' => (Common('\n'), end)
    'r' => (Common('\r'), end)
    't' => (Common('\t'), end)
    '\n' => (ContinuedLine, end)
    '\r' if end < source.length() && source.code_unit_at(end) == '\n' =>
      (ContinuedLine, end + 1)
    'x' | 'u' => {
      let digits = if code == 'x' { 2 } else { 4 }
      let mut value = 0
      let mut index = end
      while index < end + digits && index < source.length() {
        let digit = source.code_unit_at(index).to_int()
        if !is_hex(digit) {
          break
        }
        let numeric = if is_digit(digit) {
          digit - 48
        } else {
          (digit | 32) - 87
        }
        value = value * 16 + numeric
        index += 1
      }
      if index < end + digits ||
        (code == 'u' && value >= 0xD800 && value <= 0xDFFF) {
        (InvalidEscape, index)
      } else if code == 'x' {
        (HexByte(value), index)
      } else {
        (Unicode(value.to_char().unwrap()), index)
      }
    }
    _ if code >= 'A' && code <= 'Z' => (Preserved, end)
    _ => (InvalidEscape, end)
  }
}

///|
// All source spans use UTF-16 code units, including on non-JS backends.
fn lex(
  source : String,
  string_escapes~ : Array[StringEscape]? = None,
  fbthrift_numbers~ : Bool = false,
) -> (Array[Token], Array[Diagnostic], Array[Comment]) {
  let tokens : Array[Token] = []
  let diagnostics : Array[Diagnostic] = []
  let comments : Array[Comment] = []
  let length = source.length()
  let mut i = 0
  while i < length {
    let start = i
    let c = source.code_unit_at(i).to_int()
    let next = if i + 1 < length {
      source.code_unit_at(i + 1).to_int()
    } else {
      -1
    }
    if c == 32 || c == 9 || c == 10 || c == 13 || c == 0xFEFF {
      i += 1
      continue
    }
    if c == 35 || (c == 47 && next == 47) {
      while i < length &&
            source.code_unit_at(i) != '\n' &&
            source.code_unit_at(i) != '\r' {
        i += 1
      }
      comments.push({
        kind: if c == 35 {
          "hash"
        } else {
          "line"
        },
        text: source[start:i].to_owned(),
        span: { start, end: i, },
      })
      continue
    }
    if c == 47 && next == 42 {
      i += 2
      let mut closed = false
      while i < length {
        if i + 1 < length &&
          source.code_unit_at(i) == '*' &&
          source.code_unit_at(i + 1) == '/' {
          i += 2
          closed = true
          break
        }
        i += 1
      }
      if !closed {
        diagnostics.push({
          code: "unterminated-comment",
          message: "Unterminated block comment; expected '*/'.",
          span: { start, end: i, },
          severity: None,
        })
      }
      comments.push({
        kind: "block",
        text: source[start:i].to_owned(),
        span: { start, end: i, },
      })
      continue
    }
    let kind = if is_ident_start(c) {
      i += 1
      while i < length {
        let unit = source.code_unit_at(i).to_int()
        let qualified_dot = unit == 46 &&
          i + 1 < length &&
          is_ident_start(source.code_unit_at(i + 1).to_int())
        if !is_ident_start(unit) && !is_digit(unit) && !qualified_dot {
          break
        }
        i += 1
      }
      TokenKind::Ident
    } else if is_digit(c) || (c == 46 && is_digit(next)) {
      i += 1
      if c == 48 && (next == 120 || next == 88) {
        i += 1
        let digits_start = i
        while i < length && is_hex(source.code_unit_at(i).to_int()) {
          i += 1
        }
        if i == digits_start {
          diagnostics.push({
            code: "invalid-number",
            message: "Expected hexadecimal digits after '0x'.",
            span: { start, end: i, },
            severity: None,
          })
        }
      } else if c == 48 && (next == 98 || next == 66) {
        i += 2
        let digits_start = i
        let mut invalid = false
        while i < length && is_digit(source.code_unit_at(i).to_int()) {
          if source.code_unit_at(i) > '1' {
            invalid = true
          }
          i += 1
        }
        if invalid || i == digits_start {
          diagnostics.push({
            code: "invalid-number",
            message: "Expected only binary digits (0–1) after '0b'.",
            span: { start, end: i, },
            severity: None,
          })
        }
      } else if c == 48 && next == 111 {
        i += 1
        let digits_start = i
        let mut invalid = false
        while i < length && is_digit(source.code_unit_at(i).to_int()) {
          if source.code_unit_at(i) > '7' {
            invalid = true
          }
          i += 1
        }
        if fbthrift_numbers || invalid || i == digits_start {
          diagnostics.push({
            code: "invalid-number",
            message: if fbthrift_numbers {
              "fbthrift octal literals use a leading zero without 'o'."
            } else {
              "Expected only octal digits (0–7) after '0o'."
            },
            span: { start, end: i, },
            severity: None,
          })
        }
      } else {
        while i < length && is_digit(source.code_unit_at(i).to_int()) {
          i += 1
        }
        if c != 46 && i < length && source.code_unit_at(i) == '.' {
          i += 1
          while i < length && is_digit(source.code_unit_at(i).to_int()) {
            i += 1
          }
        }
        if i < length &&
          (source.code_unit_at(i) == 'e' || source.code_unit_at(i) == 'E') {
          i += 1
          if i < length &&
            (source.code_unit_at(i) == '+' || source.code_unit_at(i) == '-') {
            i += 1
          }
          let digits_start = i
          while i < length && is_digit(source.code_unit_at(i).to_int()) {
            i += 1
          }
          if i == digits_start {
            diagnostics.push({
              code: "invalid-number",
              message: "Expected digits in the exponent.",
              span: { start, end: i, },
              severity: None,
            })
          }
        }
        if fbthrift_numbers && c == 48 && i > start + 1 {
          let token = source[start:i].to_owned()
          if !token.contains(".") &&
            !token.contains("e") &&
            !token.contains("E") &&
            (token.contains("8") || token.contains("9")) {
            diagnostics.push({
              code: "invalid-number",
              message: "Expected only octal digits (0–7) after a leading zero.",
              span: { start, end: i, },
              severity: None,
            })
          }
        }
      }
      TokenKind::Number
    } else if c == 34 || c == 39 {
      i += 1
      let mut closed = false
      while i < length {
        let unit = source.code_unit_at(i).to_int()
        if unit == c {
          i += 1
          closed = true
          break
        }
        if unit == 10 || unit == 13 {
          break
        }
        if unit == 92 && i + 1 < length {
          if source.code_unit_at(i + 1) == '\r' &&
            (i + 2 == length || source.code_unit_at(i + 2) != '\n') {
            break
          }
          let (escape, end) = read_escape(source, i)
          if string_escapes is Some(escapes) && !(escape is Common(_)) {
            escapes.push({
              span: { start: i, end, },
              extended: !(escape is InvalidEscape),
            })
          }
          i = end
        } else {
          i += 1
        }
      }
      if !closed {
        diagnostics.push({
          code: "unterminated-string",
          message: "Unterminated string literal.",
          span: { start, end: i, },
          severity: None,
        })
      }
      TokenKind::Quoted
    } else {
      i += 1
      // Keep an unexpected surrogate pair in one token for accurate diagnostics.
      if c >= 0xD800 && c <= 0xDBFF && next >= 0xDC00 && next <= 0xDFFF {
        i += 1
      }
      TokenKind::Punctuation
    }
    tokens.push({
      kind,
      text: source[start:i].to_owned(),
      span: { start, end: i, },
    })
  }
  tokens.push({ kind: Eof, text: "", span: { start: length, end: length, }, })
  (tokens, diagnostics, comments)
}
