///|
#derive(@json.ToJson, Debug, Eq)
pub(all) struct HoverContent {
  signature : String
  documentation : String
}

///|
#derive(Debug, Eq)
pub(all) struct HoverQuery {
  path : String?
  name : String
  kind : String
  origin : Span
  content : HoverContent?
}

///|
fn Symbol::hover_content(self : Symbol) -> HoverContent {
  let signature = match self.kind {
    "field" | "parameter" | "throw" => self.detail + " " + self.name
    "typedef" | "const" => self.kind + " " + self.detail + " " + self.name
    "method" => {
      let parameters = []
      let exceptions = []
      for child in self.children {
        let field = "\{child.detail} \{child.name}"
        if child.kind == "throw" &&
          self.type_span
          .map(fn(span) { child.span.start >= span.end })
          .unwrap_or(true) {
          exceptions.push(field)
        } else if child.kind == "parameter" {
          parameters.push(field)
        }
      }
      let prefix = self.qualifier
        .map(fn(qualifier) { qualifier + " " })
        .unwrap_or("")
      let throws = if exceptions.is_empty() {
        ""
      } else {
        " throws (\{exceptions.join(", ")})"
      }
      let return_type = self.return_signature.unwrap_or(self.detail)
      "\{prefix}\{return_type} \{self.name}(\{parameters.join(", ")})\{throws}"
    }
    "enum-member" => self.name
    "enum" if self.detail == "senum" => "senum " + self.name
    "service" =>
      if self.detail == "service" {
        "service " + self.name
      } else {
        "service " + self.name + " extends " + self.detail
      }
    _ => self.kind + " " + self.name
  }
  { signature, documentation: self.documentation, }
}

///|
fn symbol_at(symbols : Array[Symbol], offset : Int32) -> Symbol? {
  for symbol in symbols {
    if symbol.kind != "include" &&
      symbol.kind != "namespace" &&
      symbol.selection.contains(offset) {
      return Some(symbol)
    }
    if symbol.span.contains(offset) {
      if symbol_at(symbol.children, offset) is Some(child) {
        return Some(child)
      }
    }
  }
  None
}

///|
pub fn hover_query(analysis : Analysis, offset : Int32) -> HoverQuery? {
  if symbol_at(analysis.symbols, offset) is Some(symbol) {
    return Some({
      path: None,
      name: symbol.name,
      kind: "symbol",
      origin: symbol.selection,
      content: Some(symbol.hover_content()),
    })
  }
  match navigation_query(analysis, offset, split_imported=false) {
    None => None
    Some(query) => {
      if query.kind == "include" {
        return None
      }
      let content = if query.path is None {
        match definition_symbol(analysis.symbols, query.name, query.kind) {
          None => None
          Some(symbol) => Some(symbol.hover_content())
        }
      } else {
        None
      }
      Some({
        path: query.path,
        name: query.name,
        kind: query.kind,
        origin: query.origin,
        content,
      })
    }
  }
}

///|
pub fn hover_query_json(analysis_json : String, offset : Int32) -> String {
  let analysis : Analysis = @json.from_json(@json.parse(analysis_json[:])) catch {
    _ => return "null"
  }
  match hover_query(analysis, offset) {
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
        "content": match query.content {
          None => @json.null
          Some(content) => @json.to_json(content)
        },
      }).stringify()
  }
}

///|
pub fn hover_target_json(
  symbols_json : String,
  name : String,
  kind : String,
) -> String {
  let symbols : Array[Symbol] = @json.from_json(@json.parse(symbols_json[:])) catch {
    _ => return "null"
  }
  match definition_symbol(symbols, name, kind) {
    None => "null"
    Some(symbol) => @json.to_json(symbol.hover_content()).stringify()
  }
}
