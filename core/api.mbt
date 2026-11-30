///|
#derive(@json.ToJson, Debug, Eq)
pub(all) struct Span {
  start : Int32
  end : Int32
}

///|
#derive(@json.ToJson, Debug, Eq)
pub(all) struct Diagnostic {
  code : String
  message : String
  span : Span
}

///|
#derive(@json.ToJson, Debug, Eq)
pub(all) struct Symbol {
  name : String
  kind : String
  detail : String
  span : Span
  selection : Span
  children : Array[Symbol]
}

///|
#derive(@json.ToJson, Debug, Eq)
pub(all) struct Analysis {
  diagnostics : Array[Diagnostic]
  symbols : Array[Symbol]
}

///|
pub fn analyze_json(source : String) -> String {
  @json.to_json(analyze(source)).stringify()
}

///|
pub fn analyze(source : String) -> Analysis {
  let parsed = parse(source)
  {
    diagnostics: parsed.diagnostics,
    symbols: parsed.nodes.map(fn(node) { node.to_symbol() }),
  }
}
