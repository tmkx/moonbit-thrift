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
fn decode_include_path(text : String) -> String {
  let length = text.length()
  let buffer = StringBuilder()
  let mut start = 0
  let mut i = 0
  while i < length {
    if text.code_unit_at(i) == '\\' && i + 1 < length {
      buffer.write_view(text[start:i])
      let escaped = text.code_unit_at(i + 1)
      match escaped {
        '\\' => buffer.write_char('\\')
        '\"' => buffer.write_char('\"')
        '\'' => buffer.write_char('\'')
        'n' => buffer.write_char('\n')
        'r' => buffer.write_char('\r')
        't' => buffer.write_char('\t')
        _ => buffer.write_view(text[i:i + 2])
      }
      i += 2
      start = i
    } else {
      i += 1
    }
  }
  buffer.write_view(text[start:])
  buffer.to_string()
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
  let path = decode_include_path(text[1:length - 1].to_owned())
  let mut basename_start = 0
  for j in 0..<path.length() {
    if path.code_unit_at(j) == '/' || path.code_unit_at(j) == '\\' {
      basename_start = j + 1
    }
  }
  let basename = path[basename_start:].to_owned()
  let prefix = if basename.has_suffix(".thrift") {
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
    if symbol.name != name {
      continue
    }
    let matches = if kind == "service" {
      symbol.kind == "service"
    } else if kind == "type" {
      match symbol.kind {
        "struct" | "union" | "exception" | "enum" | "typedef" => true
        _ => false
      }
    } else {
      false
    }
    if matches {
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
  for include_ in analysis.includes {
    if include_.span.contains(offset) {
      return Some({
        path: Some(include_.path),
        name: "",
        kind: "include",
        origin: include_.span,
        target: None,
      })
    }
  }
  for reference in analysis.references {
    if !reference.span.contains(offset) {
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
    return reference.imported.map(fn(imported) {
      {
        path: Some(imported.path),
        name: imported.name,
        kind: reference.kind,
        origin: reference.span,
        target: None,
      }
    })
  }
  None
}

///|
fn imported_reference(
  includes : Array[Include],
  name : String,
) -> ImportedReference? {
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
  if !ambiguous && best is Some(include_) {
    Some({ path: include_.path, name: name[prefix_length:].to_owned(), })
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
