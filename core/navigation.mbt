///|
#derive(@json.ToJson, Debug, Eq)
pub(all) struct DefinitionTarget {
  span : Span
  selection : Span
}

///|
#derive(Debug, Eq)
pub(all) struct DefinitionQuery {
  path : String?
  name : String
  kind : String
  origin : Span
  target : DefinitionTarget?
}

///|
fn Span::contains(self : Span, offset : Int32) -> Bool {
  // Ranges stay half open; a keyboard cursor at a token's end can still navigate it.
  self.start < self.end && self.start <= offset && offset <= self.end
}

///|
fn decode_string_content(text : String) -> String {
  decode_literal(text).0
}

///|
fn decode_literal(text : String) -> (String, Array[Int32]?) {
  if !text.contains_code_unit('\\') {
    return (text, None)
  }
  let length = text.length()
  let buffer = StringBuilder()
  let bytes : Array[Byte] = []
  let mut byte_mode = false
  fn flush() {
    if !buffer.is_empty() {
      for byte in @utf8.encode(buffer.to_string()).iter() {
        bytes.push(byte)
      }
      buffer.reset()
    }
  }
  let mut start = 0
  let mut i = 0
  while i < length {
    if text.code_unit_at(i).to_int() == 92 && i + 1 < length {
      buffer.write_view(text[start:i])
      let (escape, end) = read_escape(text, i)
      match escape {
        Common(ch) | Unicode(ch) => buffer.write_char(ch)
        HexByte(byte) => {
          byte_mode = true
          flush()
          bytes.push(byte.to_byte())
        }
        ContinuedLine => ()
        Preserved | InvalidEscape => buffer.write_view(text[i:end])
      }
      i = end
      start = i
    } else {
      i += 1
    }
  }
  buffer.write_view(text[start:])
  if !byte_mode {
    return (buffer.to_string(), None)
  }
  flush()
  let encoded = Bytes::from_array(bytes[:])
  // Keep non-UTF-8 byte literals distinct in equality checks.
  try @utf8.decode(encoded[:]) catch {
    _ =>
      (
        @utf8.decode_lossy(encoded[:]),
        Some(bytes.map(fn(byte) { byte.to_int() })),
      )
  } noraise {
    decoded => (decoded, None)
  }
}

///|
fn include_from_token(token : Token) -> Include? {
  let text = token.text
  let length = text.length()
  if length < 2 || text.code_unit_at(0) != text.code_unit_at(length - 1) {
    return None
  }
  let mut before_quote = length - 2
  while before_quote > 0 && text.code_unit_at(before_quote) == '\\' {
    before_quote -= 1
  }
  if (length - 2 - before_quote) % 2 != 0 {
    return None
  }
  let path = decode_string_content(text[1:length - 1].to_owned())
  let mut basename_start = 0
  for j in 0..<path.length() {
    if path.code_unit_at(j) == '/' || path.code_unit_at(j) == '\\' {
      basename_start = j + 1
    }
  }
  let basename = path[basename_start:].to_owned()
  let prefix = if basename.to_lower().has_suffix(".thrift") {
    basename[:basename.length() - 7].to_owned()
  } else {
    basename
  }
  Some({
    path,
    prefix,
    span: { start: token.span.start + 1, end: token.span.end - 1, },
  })
}

///|
fn definition_symbol(
  symbols : Array[Symbol],
  name : String,
  kind : String,
) -> Symbol? {
  for symbol in symbols {
    if symbol.name == name && symbol.reference_kind == Some(kind) {
      return Some(symbol)
    }
  }
  None
}

///|
pub fn definition_target(
  symbols : Array[Symbol],
  name : String,
  kind : String,
) -> DefinitionTarget? {
  match definition_symbol(symbols, name, kind) {
    None => None
    Some(symbol) => Some({ span: symbol.span, selection: symbol.selection, })
  }
}

///|
pub fn definition_query(
  analysis : Analysis,
  offset : Int32,
) -> DefinitionQuery? {
  navigation_query(analysis, offset, split_imported=true)
}

///|
fn include_query(path : String, origin : Span) -> DefinitionQuery {
  { path: Some(path), name: "", kind: "include", origin, target: None, }
}

///|
fn navigation_query(
  analysis : Analysis,
  offset : Int32,
  split_imported~ : Bool,
) -> DefinitionQuery? {
  for include_ in analysis.includes {
    if include_.span.contains(offset) {
      return Some(include_query(include_.path, include_.span))
    }
  }
  for include_ in analysis.cpp_includes {
    if include_.span.contains(offset) {
      return Some(include_query(include_.path, include_.span))
    }
  }
  for reference in analysis.references {
    if reference.kind == "value" || !reference.span.contains(offset) {
      continue
    }
    if definition_target(analysis.symbols, reference.name, reference.kind)
      is Some(target) {
      return Some({
        path: None,
        name: reference.name,
        kind: reference.kind,
        origin: reference.span,
        target: Some(target),
      })
    }
    guard reference.imported is Some(imported) &&
      imported.ambiguous != Some(true) else {
      return None
    }
    let origin = if !split_imported {
      reference.span
    } else if imported.prefix_span.contains(offset) {
      return Some(include_query(imported.path, imported.prefix_span))
    } else if imported.name_span.contains(offset) {
      imported.name_span
    } else {
      return None
    }
    return Some({
      path: Some(imported.path),
      name: imported.name,
      kind: reference.kind,
      origin,
      target: None,
    })
  }
  for symbol in analysis.symbols {
    if symbol.reference_kind is Some(kind) && symbol.selection.contains(offset) {
      let target = { span: symbol.span, selection: symbol.selection, }
      return Some({
        path: None,
        name: symbol.name,
        kind,
        origin: symbol.selection,
        target: Some(target),
      })
    }
    let child_kind = match symbol.kind {
      "struct" | "union" | "exception" => Some("field")
      "enum" if symbol.detail != "senum" => Some("value")
      _ => None
    }
    if child_kind is Some(kind) {
      for child in symbol.children {
        if child.selection.contains(offset) {
          return Some({
            path: None,
            name: child.name,
            kind,
            origin: child.selection,
            target: Some({ span: child.span, selection: child.selection, }),
          })
        }
      }
    }
  }
  None
}

///|
fn imported_spans(
  source : String,
  reference : Reference,
  dot : Int32,
) -> (Span, Span)? {
  let { start, end, } = reference.span
  if end - start == reference.name.length() {
    return Some(
      ({ start, end: start + dot, }, { start: start + dot + 1, end, }),
    )
  }
  // The parser joins qualified names across whitespace and comments. Find the
  // separator in the original tokens when those gaps change the source offsets.
  let (tokens, _, _) = lex(source[start:end].to_owned())
  let mut offset = 0
  let mut previous_end = 0
  for index in 0..<tokens.length() {
    let token = tokens[index]
    let length = token.text.length()
    if dot < offset + length {
      let local_dot = dot - offset
      let prefix_end = if local_dot == 0 {
        previous_end
      } else {
        token.span.start + local_dot
      }
      let name_start = if local_dot + 1 == length {
        tokens[index + 1].span.start
      } else {
        token.span.start + local_dot + 1
      }
      return Some(
        (
          { start, end: start + prefix_end, },
          { start: start + name_start, end, },
        ),
      )
    }
    offset += length
    previous_end = token.span.end
  }
  None
}

///|
fn value_qualifier(source : String, reference : Reference) -> Span? {
  if reference.kind == "value" &&
    reference.name.rev_find_code_unit('.') is Some(dot) &&
    imported_spans(source, reference, dot) is Some((qualifier, _)) {
    Some(qualifier)
  } else {
    None
  }
}

///|
fn imported_reference(
  source : String,
  includes : Array[Include],
  reference : Reference,
) -> ImportedReference? {
  let name = reference.name
  if !name.contains(".") {
    return None
  }
  let mut best : Include? = None
  let mut prefix_length = 0
  let mut ambiguous = false
  for include_ in includes {
    let prefix = include_.prefix + "."
    if name.has_prefix(prefix) {
      if prefix.length() > prefix_length {
        best = Some(include_)
        prefix_length = prefix.length()
        ambiguous = false
      } else if prefix.length() == prefix_length {
        if best is Some(previous) && previous.path != include_.path {
          ambiguous = true
        }
      }
    }
  }
  if best is Some(include_) &&
    imported_spans(source, reference, prefix_length - 1)
    is Some((prefix_span, name_span)) {
    Some({
      path: include_.path,
      name: name[prefix_length:].to_owned(),
      prefix_span,
      name_span,
      ambiguous: if ambiguous {
        Some(true)
      } else {
        None
      },
    })
  } else {
    None
  }
}

///|
pub fn definition_query_json(analysis_json : String, offset : Int32) -> String {
  let analysis : Analysis = @json.from_json(@json.parse(analysis_json[:])) catch {
    _ => return "null"
  }
  match definition_query(analysis, offset) {
    None => "null"
    Some(query) =>
      @json.Json::object({
        "path": match query.path {
          None => @json.null
          Some(path) => @json.Json::string(path)
        },
        "name": @json.Json::string(query.name),
        "kind": @json.Json::string(query.kind),
        "origin": @json.to_json(query.origin),
        "target": match query.target {
          None => @json.null
          Some(target) => @json.to_json(target)
        },
      }).stringify()
  }
}

///|
pub fn definition_target_json(
  symbols_json : String,
  name : String,
  kind : String,
) -> String {
  let symbols : Array[Symbol] = @json.from_json(@json.parse(symbols_json[:])) catch {
    _ => return "null"
  }
  match definition_target(symbols, name, kind) {
    None => "null"
    Some(target) => @json.to_json(target).stringify()
  }
}
