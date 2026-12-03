///|
#derive(@json.ToJson)
priv struct FormatToken {
  span : Span
  comment : Bool
}

///|
#derive(@json.ToJson)
priv struct FormatPlan {
  tokens : Array[FormatToken]
  breaks : Array[Int32]
  units : Array[Span]
  bodies : Array[Span]
  method_names : Array[Int32]
}

///|
pub fn format_plan_json(source : String) -> String {
  let (tokens, diagnostics, comments) = lex(source)
  let parser = new_parser(source, tokens, diagnostics, comments)
  let nodes = parser.document()
  if !diagnostics.is_empty() {
    return "null"
  }
  let plan : FormatPlan = {
    tokens: [],
    breaks: [],
    units: [],
    bodies: [],
    method_names: [],
  }
  for token in tokens {
    if token.kind != Eof {
      plan.tokens.push({ span: token.span, comment: false, })
    }
  }
  for comment in comments {
    plan.tokens.push({ span: comment.span, comment: true, })
  }
  for node in nodes {
    plan.breaks.push(node.span.start)
    plan.units.push(node.span)
    match node.kind {
      Struct | Union | Exception | Enum | StringEnum | Service | Interaction => {
        plan.bodies.push({ start: node.selection.end, end: node.span.end, })
        for child in node.children {
          plan.breaks.push(child.span.start)
          plan.units.push(child.span)
          if child.kind == Method {
            plan.method_names.push(child.selection.end)
          }
        }
      }
      _ => ()
    }
  }
  @json.to_json(plan).stringify()
}
