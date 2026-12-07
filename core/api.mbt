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
  severity : String?
}

///|
#derive(@json.ToJson, @json.FromJson, Debug, Eq)
pub(all) struct StringEscape {
  span : Span
  extended : Bool
}

///|
#derive(@json.ToJson, @json.FromJson, Debug, Eq)
pub(all) struct OnewayMethod {
  nonvoid_return : Span?
  throws_clause : Span?
}

///|
#derive(@json.ToJson, @json.FromJson, Debug, Eq)
pub(all) struct Annotation {
  name : String
  value : String?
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
  return_signature : String?
  required_span : Span?
  qualifier : String?
  qualifier_span : Span?
  namespace_scope : String?
  value_span : Span?
  deprecated : Bool?
  annotations : Array[Annotation]?
  declared_type : ValueType?
  field_id : Int32?
  enum_value : Int32?
  string_value : String?
  implicit_value : Bool?
  oneway : OnewayMethod?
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
  ambiguous : Bool?
}

///|
#derive(@json.ToJson, @json.FromJson, Debug, Eq)
pub(all) struct Reference {
  name : String
  kind : String
  span : Span
  imported : ImportedReference?
  value_context : ValueContext?
  value_qualifier : Span?
  annotation : Bool?
  initializer : Bool?
}

///|
#derive(@json.ToJson, @json.FromJson, Debug, Eq)
pub(all) struct ValueType {
  name : String
  args : Array[ValueType]
}

///|
#derive(@json.ToJson, @json.FromJson, Debug, Eq)
pub(all) struct ValueContext {
  root : ValueType
  path : Array[String]
  annotation : Bool?
  initializer : Bool?
}

///|
#derive(@json.ToJson, @json.FromJson, Debug, Eq)
pub(all) struct ValueField {
  name : String
  span : Span
  assignment : Bool?
}

///|
#derive(@json.ToJson, @json.FromJson, Debug, Eq)
pub(all) struct LiteralKey {
  kind : String
  text : String
  bytes : Array[Int32]?
  span : Span
}

///|
#derive(@json.ToJson, @json.FromJson, Debug, Eq)
pub(all) struct LiteralElement {
  key : Span?
  value : Span
}

///|
#derive(@json.ToJson, @json.FromJson, Debug, Eq)
pub(all) struct ValueLiteral {
  context : ValueContext
  outer_context : ValueContext?
  kind : String
  span : Span
  text : String
  bytes : Array[Int32]?
  fields : Array[ValueField]?
  non_field_keys : Array[Span]?
  literal_keys : Array[LiteralKey]?
  elements : Array[LiteralElement]?
  incomplete : Bool?
}

///|
#derive(@json.ToJson, @json.FromJson, Debug, Eq)
pub(all) struct Analysis {
  diagnostics : Array[Diagnostic]
  symbols : Array[Symbol]
  includes : Array[Include]
  cpp_includes : Array[Include]
  references : Array[Reference]
  value_literals : Array[ValueLiteral]
  comments : Array[Comment]
  string_escapes : Array[StringEscape]?
}

///|
pub fn analyze_json(
  source : String,
  apache_field_ids~ : Bool = false,
  fbthrift_numbers~ : Bool = false,
  thriftgo_numbers~ : Bool = false,
) -> String {
  @json.to_json(
    analyze(source, apache_field_ids~, fbthrift_numbers~, thriftgo_numbers~),
  ).stringify()
}

///|
pub fn analyze(
  source : String,
  apache_field_ids~ : Bool = false,
  fbthrift_numbers~ : Bool = false,
  thriftgo_numbers~ : Bool = false,
) -> Analysis {
  let parsed = parse_document(
    source,
    check_semantics=true,
    apache_field_ids~,
    fbthrift_numbers~,
    thriftgo_numbers~,
  )
  {
    diagnostics: parsed.diagnostics,
    symbols: parsed.nodes.map(fn(node) { node.to_symbol(source) }),
    includes: parsed.includes,
    cpp_includes: parsed.cpp_includes,
    references: parsed.references,
    value_literals: parsed.value_literals,
    comments: parsed.comments,
    string_escapes: if parsed.string_escapes.is_empty() {
      None
    } else {
      Some(parsed.string_escapes)
    },
  }
}
