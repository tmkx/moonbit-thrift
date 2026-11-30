///|
#derive(@json.ToJson)
priv struct FoldingSpan {
  span : Span
  comment : Bool
}

///|
pub fn folding_spans_json(source : String) -> String {
  let (tokens, _, comments) = lex(source)
  let spans : Array[FoldingSpan] = []
  let openings : Array[(String, Int32)] = []
  for token in tokens {
    match token.text {
      "{" => openings.push(("}", token.span.start))
      "[" => openings.push(("]", token.span.start))
      "(" => openings.push((")", token.span.start))
      "}" | "]" | ")" =>
        // Drop unmatched inner openings so a malformed entry cannot swallow later blocks.
        while openings.pop() is Some((close, start)) {
          if close == token.text {
            spans.push({
              span: { start, end: token.span.end, },
              comment: false,
            })
            break
          }
        }
      _ => ()
    }
  }
  for comment in comments {
    if comment.kind == "block" {
      spans.push({ span: comment.span, comment: true, })
    }
  }
  @json.to_json(spans).stringify()
}
