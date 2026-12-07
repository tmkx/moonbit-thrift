///|
#derive(Debug, Eq)
pub(all) enum TypeExpr {
  Named(String)
  List(TypeExpr)
  Set(TypeExpr)
  Map(TypeExpr, TypeExpr)
  Stream(TypeExpr)
  Sink(TypeExpr, TypeExpr?)
  Response(Array[TypeExpr])
  Invalid
}

///|
fn TypeExpr::display(self : TypeExpr) -> String {
  match self {
    Named(name) => name
    List(item) => "list<\{item.display()}>"
    Set(item) => "set<\{item.display()}>"
    Map(key, value) => "map<\{key.display()}, \{value.display()}>"
    Stream(item) => "stream<\{item.display()}>"
    Sink(item, Some(final_)) => "sink<\{item.display()}, \{final_.display()}>"
    Sink(item, None) => "sink<\{item.display()}>"
    Response(items) => items.map(fn(item) { item.display() }).join(", ")
    Invalid => "?"
  }
}

///|
#derive(Debug, Eq)
pub(all) enum NodeKind {
  Include
  Package
  Namespace
  Typedef
  Const
  Enum
  StringEnum
  EnumMember
  Struct
  Union
  Exception
  Service
  Interaction
  Performs
  Method
  Field
  Parameter
  Throw
}

///|
fn NodeKind::label(self : NodeKind) -> String {
  match self {
    Include => "include"
    Package => "package"
    Namespace => "namespace"
    Typedef => "typedef"
    Const => "const"
    Enum | StringEnum => "enum"
    EnumMember => "enum-member"
    Struct => "struct"
    Union => "union"
    Exception => "exception"
    Service => "service"
    Interaction => "interaction"
    Performs => "performs"
    Method => "method"
    Field => "field"
    Parameter => "parameter"
    Throw => "throw"
  }
}

///|
#derive(Debug, Eq)
pub(all) struct SyntaxNode {
  kind : NodeKind
  name : String
  type_ : TypeExpr?
  type_span : Span?
  required_span : Span?
  qualifier : String?
  qualifier_span : Span?
  namespace_scope : String?
  value_span : Span?
  annotations : Array[Annotation]?
  field_id : Int32?
  enum_value : Int32?
  implicit_value : Bool?
  oneway : OnewayMethod?
  span : Span
  selection : Span
  children : Array[SyntaxNode]
  documentation : String
}

///|
fn SyntaxNode::to_symbol(
  self : SyntaxNode,
  source : String,
  string_enum_member~ : Bool = false,
) -> Symbol {
  {
    name: self.name,
    kind: self.kind.label(),
    reference_kind: match self.kind {
      Struct | Union | Exception | Enum | StringEnum | Typedef => Some("type")
      Service => Some("service")
      Interaction => Some("type")
      Const => Some("value")
      _ => None
    },
    detail: if self.kind == StringEnum {
      "senum"
    } else {
      match self.type_ {
        Some(type_) => type_.display()
        None => self.kind.label()
      }
    },
    span: self.span,
    selection: self.selection,
    type_span: self.type_span,
    return_signature: match self.type_span {
      Some(span) if self.kind == Method &&
        self.children.any(fn(child) {
          child.kind == Throw && child.span.start < span.end
        }) => Some(source[span.start:span.end].to_owned())
      _ => None
    },
    required_span: self.required_span,
    qualifier: self.qualifier,
    qualifier_span: self.qualifier_span,
    namespace_scope: self.namespace_scope,
    value_span: self.value_span,
    deprecated: if self.annotations is Some(annotations) &&
      annotations.any(fn(annotation) {
        annotation.name.to_lower() == "deprecated"
      }) {
      Some(true)
    } else {
      None
    },
    annotations: self.annotations,
    field_id: self.field_id,
    enum_value: self.enum_value,
    string_value: if (string_enum_member || self.kind == Package) &&
      self.name.length() >= 2 &&
      self.name.code_unit_at(0) ==
      self.name.code_unit_at(self.name.length() - 1) {
      Some(
        decode_string_content(self.name[1:self.name.length() - 1].to_owned()),
      )
    } else {
      None
    },
    implicit_value: self.implicit_value,
    oneway: self.oneway,
    declared_type: match self.kind {
      Typedef if self.type_span is Some(_) => self.type_.bind(value_type)
      Const | Field | Parameter | Throw | Method => self.type_.bind(value_type)
      _ => None
    },
    children: self.children.map(fn(child) {
      child.to_symbol(source, string_enum_member=self.kind == StringEnum)
    }),
    documentation: self.documentation,
  }
}

///|
#derive(Debug, Eq)
pub(all) struct ParseResult {
  nodes : Array[SyntaxNode]
  diagnostics : Array[Diagnostic]
  includes : Array[Include]
  cpp_includes : Array[Include]
  references : Array[Reference]
  value_literals : Array[ValueLiteral]
  comments : Array[Comment]
  string_escapes : Array[StringEscape]
}
