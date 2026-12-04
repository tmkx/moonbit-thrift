///|
priv enum CompletionSite {
  Blocked
  TopLevel
  Type
  FieldType
  ThrowType
  ReturnType
  ReturnContinuation(String)
  StreamingContinuation(Bool, Bool)
  MethodStart
  AfterParameters
  ServiceHeader
  ParentService(String)
  InteractionType
  IncludePath
  CppIncludePath
  AnnotationType
  NamespaceScope
  Value(ValueContext?)
  MapKey(ValueContext, Array[ValueField], Int32)
}

///|
priv struct CompletionProbe {
  mut site : CompletionSite?
}

///|
#derive(@json.ToJson)
priv struct CompletionQuery {
  kind : String
  keywords : Array[String]
  prefix : String
  qualifier : String?
  span : Span
  quote : String
  exclude : String
  value_context : ValueContext?
  used_fields : Array[String]?
  container_start : Int32?
  return_prefix : String?
}

///|
fn Parser::complete(self : Parser, site : CompletionSite) -> Unit {
  if self.probe is Some(probe) && probe.site is None && self.eof() {
    probe.site = Some(site)
  }
}

///|
fn is_completion_name_char(c : UInt16) -> Bool {
  let code = c.to_int()
  is_ident_start(code) || is_digit(code) || c == '.'
}

///|
fn completion_qualifier(
  before : Array[Token],
  dot_in_fragment : Bool,
) -> (String, Int32)? {
  let end = before.length() - (if dot_in_fragment { 0 } else { 1 })
  if end < 1 || (!dot_in_fragment && before[end].text != ".") {
    return None
  }
  let mut first = end - 1
  if before[first].kind != Ident || is_reserved(before[first].text) {
    return None
  }
  while first >= 2 &&
        before[first - 1].text == "." &&
        before[first - 2].kind == Ident &&
        !is_reserved(before[first - 2].text) {
    first -= 2
  }
  let qualifier = StringBuilder()
  for index in first..<end {
    qualifier.write_string(before[index].text)
  }
  qualifier.write_char('.')
  Some((qualifier.to_string(), first))
}

///|
fn completion_query(source : String, offset : Int32) -> CompletionQuery? {
  if offset < 0 || offset > source.length() {
    return None
  }
  let (tokens, diagnostics, comments) = lex(source)
  for comment in comments {
    if comment.span.start <= offset &&
      (
        offset < comment.span.end ||
        (
          offset == comment.span.end &&
          (
            comment.kind != "block" ||
            diagnostics.any(fn(d) {
              d.code == "unterminated-comment" && d.span == comment.span
            })
          )
        )
      ) {
      return None
    }
  }
  let mut start = offset
  let mut end = offset
  let mut quote = ""
  for token in tokens {
    if token.span.start > offset {
      break
    }
    if token.kind == Quoted && token.span.start < offset {
      let open = diagnostics.any(fn(d) {
        d.code == "unterminated-string" && d.span == token.span
      })
      let content_end = if open { token.span.end } else { token.span.end - 1 }
      if offset <= content_end {
        start = token.span.start + 1
        end = content_end
        quote = source[token.span.start:start].to_owned()
        break
      }
    }
    if offset <= token.span.end &&
      (token.kind == Ident || (token.text == "." && token.span.start < offset)) {
      // The lexer separates a trailing dot until the next identifier is typed.
      while start > 0 && is_completion_name_char(source.code_unit_at(start - 1)) {
        start -= 1
      }
      while end < source.length() &&
            is_completion_name_char(source.code_unit_at(end)) {
        end += 1
      }
      break
    }
  }
  let mut cut = if quote == "" { start } else { start - 1 }
  let before : Array[Token] = []
  for token in tokens {
    if token.kind == Eof || token.span.end > cut {
      break
    }
    before.push(token)
  }
  let mut qualifier = None
  if quote == "" {
    let dot_in_fragment = start < offset && source.code_unit_at(start) == '.'
    if completion_qualifier(before, dot_in_fragment) is Some((name, first)) {
      // Probe before the entire name, but leave the existing qualifier and trivia intact.
      cut = before[first].span.start
      before.truncate(first)
      if dot_in_fragment {
        start += 1
      }
      qualifier = Some(name)
    }
  }
  // Parse as if the completion text and everything after it had not been typed.
  // The first grammar rule to reach this artificial EOF owns the cursor.
  before.push({ kind: Eof, text: "", span: { start: cut, end: cut, }, })
  let probe : CompletionProbe = { site: None, }
  let parser = new_parser(source, before, [], [], probe=Some(probe))
  let nodes = parser.document()
  let value_exclude = nodes
    .last()
    .map(fn(node) { if node.kind == Const { node.name } else { "" } })
    .unwrap_or("")
  let span = { start, end, }
  let prefix = qualifier.unwrap_or("") + source[start:offset].to_owned()
  let mut initializer = false
  if quote == "" && end > cut {
    for token in tokens {
      if token.span.start >= end {
        initializer = token.text == "{"
        break
      }
    }
  }
  if probe.site is Some(MapKey(value_context, fields, container_start)) {
    return Some({
      kind: if initializer {
        "initializer"
      } else {
        "map-key"
      },
      keywords: if initializer {
        []
      } else {
        ["true", "false"]
      },
      prefix: if quote == "" {
        prefix
      } else {
        decode_string_content(prefix)
      },
      qualifier,
      span,
      quote,
      exclude: value_exclude,
      value_context: Some(value_context),
      used_fields: Some(fields.map(fn(field) { field.name })),
      container_start: Some(container_start),
      return_prefix: None,
    })
  }
  if probe.site is Some(Value(value_context)) {
    if quote != "" {
      match value_context {
        None => return None
        Some(context) if primitive_types.contains(context.root.name) =>
          return None
        _ => ()
      }
    }
    return Some({
      kind: if initializer {
        "initializer"
      } else {
        "value"
      },
      keywords: if quote == "" && !initializer {
        ["true", "false"]
      } else {
        []
      },
      prefix: if quote == "" {
        prefix
      } else {
        decode_string_content(prefix)
      },
      qualifier,
      span,
      quote,
      exclude: value_exclude,
      value_context,
      used_fields: None,
      container_start: None,
      return_prefix: None,
    })
  }
  if quote != "" {
    return if probe.site is Some(IncludePath) ||
      probe.site is Some(CppIncludePath) {
      Some({
        kind: if probe.site is Some(CppIncludePath) {
          "cpp-include"
        } else {
          "include"
        },
        keywords: [],
        prefix: decode_string_content(prefix),
        qualifier: None,
        span,
        quote,
        exclude: "",
        value_context: None,
        used_fields: None,
        container_start: None,
        return_prefix: None,
      })
    } else {
      None
    }
  }
  let (kind, extra, exclude) = match probe.site {
    Some(TopLevel) => ("keyword", definition_keywords, "")
    Some(ServiceHeader) => ("keyword", ["extends"], "")
    Some(ParentService(name)) => ("service", [], name)
    Some(InteractionType) => ("interaction", [], "")
    Some(AnnotationType) => ("annotation", [], "")
    Some(NamespaceScope) =>
      (
        "namespace",
        [
          "*", "c_glib", "cpp", "csharp", "d", "dart", "delphi", "erl", "go", "haxe",
          "java", "js", "kotlin", "lua", "netstd", "perl", "php", "py", "py.twisted",
          "rb", "rs", "st", "swift", "xml",
        ],
        "",
      )
    Some(Type) => ("type", [], "")
    Some(FieldType) => ("type", ["required", "optional"], "")
    Some(ThrowType) => ("exception", [], "")
    Some(ReturnType) => ("type", ["void", "stream", "sink"], "")
    Some(ReturnContinuation(_)) =>
      ("return-continuation", ["void", "stream", "sink"], "")
    Some(StreamingContinuation(after_void, after_sink)) =>
      (
        if after_void {
          "void-streaming-continuation"
        } else {
          "keyword"
        },
        if after_sink {
          ["stream"]
        } else {
          ["stream", "sink"]
        },
        "",
      )
    Some(MethodStart) =>
      (
        "type",
        [
          "void", "oneway", "readonly", "idempotent", "stream", "sink", "performs",
        ],
        "",
      )
    Some(AfterParameters) =>
      (
        "type",
        [
          "void", "oneway", "readonly", "idempotent", "stream", "sink", "performs",
          "throws",
        ],
        "",
      )
    _ => return None
  }
  let keywords = if kind == "type" || kind == "return-continuation" {
    [..primitive_types, "float", "list", "set", "map", ..extra]
  } else {
    extra
  }
  Some({
    kind,
    keywords,
    prefix,
    qualifier,
    span,
    quote,
    exclude,
    value_context: None,
    used_fields: None,
    container_start: None,
    return_prefix: match probe.site {
      Some(ReturnContinuation(name)) => Some(name)
      _ => None
    },
  })
}

///|
pub fn completion_query_json(source : String, offset : Int32) -> String {
  match completion_query(source, offset) {
    Some(query) => @json.to_json(query).stringify()
    None => "null"
  }
}
