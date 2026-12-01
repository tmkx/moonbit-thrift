///|
#derive(@json.ToJson, @json.FromJson, Debug, Eq)
pub(all) struct Span {
  start : Int32
  end : Int32
}

///|
#derive(@json.ToJson, @json.FromJson, Debug, Eq)
pub(all) struct Diagnostic {
  code : String
  message : String
  span : Span
}

///|
#derive(@json.ToJson, @json.FromJson, Debug, Eq)
pub(all) struct Symbol {
  name : String
  kind : String
  reference_kind : String?
  detail : String
  span : Span
  selection : Span
  type_span : Span?
  children : Array[Symbol]
  documentation : String
}

///|
#derive(@json.ToJson, @json.FromJson, Debug, Eq)
pub(all) struct Comment {
  kind : String
  text : String
  span : Span
}

///|
#derive(@json.ToJson, @json.FromJson, Debug, Eq)
pub(all) struct Include {
  path : String
  prefix : String
  span : Span
}

///|
#derive(@json.ToJson, @json.FromJson, Debug, Eq)
pub(all) struct ImportedReference {
  path : String
  name : String
  prefix_span : Span
  name_span : Span
}

///|
#derive(@json.ToJson, @json.FromJson, Debug, Eq)
pub(all) struct Reference {
  name : String
  kind : String
  span : Span
  imported : ImportedReference?
  value_type : String?
  value_qualifier : Span?
}

///|
#derive(@json.ToJson, @json.FromJson, Debug, Eq)
pub(all) struct Analysis {
  diagnostics : Array[Diagnostic]
  symbols : Array[Symbol]
  includes : Array[Include]
  references : Array[Reference]
  comments : Array[Comment]
}

///|
pub fn analyze_json(source : String) -> String {
  @json.to_json(analyze(source)).stringify()
}

///|
pub fn analyze(source : String) -> Analysis {
  let parsed = parse_document(source, check_duplicates=true)
  {
    diagnostics: parsed.diagnostics,
    symbols: parsed.nodes.map(fn(node) { node.to_symbol() }),
    includes: parsed.includes,
    references: parsed.references,
    comments: parsed.comments,
  }
}
