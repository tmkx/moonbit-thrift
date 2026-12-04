///|
#derive(@json.ToJson)
priv struct FoldingSpan {
  span : Span
  comment : Bool
}

///|
fn delimiter_spans(
  tokens : Array[Token],
  include_type_name~ : Bool = false,
) -> Array[Span] {
  let spans : Array[Span] = []
  let openings : Array[(String, Int32)] = []
  for index in 0..<tokens.length() {
    let token = tokens[index]
    match token.text {
      "{" => openings.push(("}", token.span.start))
      "[" => openings.push(("]", token.span.start))
      "(" => openings.push((")", token.span.start))
      "<" => {
        let previous = if index >= 3 &&
          tokens[index - 1].kind == Quoted &&
          tokens[index - 2].text == "cpp_type" {
          index - 3
        } else {
          index - 1
        }
        let start = if include_type_name &&
          previous >= 0 &&
          ["list", "set", "map"].contains(tokens[previous].text) {
          tokens[previous].span.start
        } else {
          token.span.start
        }
        openings.push((">", start))
      }
      "}" | "]" | ")" | ">" =>
        // Recover at the matching delimiter instead of swallowing later blocks.
        while openings.pop() is Some((close, start)) {
          if close == token.text {
            spans.push({ start, end: token.span.end, })
            break
          }
        }
      _ => ()
    }
  }
  spans
}

///|
pub fn folding_spans_json(source : String) -> String {
  let (tokens, _, comments) = lex(source)
  let spans : Array[FoldingSpan] = delimiter_spans(tokens).map(fn(span) {
    { span, comment: false, }
  })
  for comment in comments {
    if comment.kind == "block" {
      spans.push({ span: comment.span, comment: true, })
    }
  }
  @json.to_json(spans).stringify()
}

///|
pub fn selection_spans_json(source : String) -> String {
  let (tokens, _, _) = lex(source)
  let spans = delimiter_spans(tokens, include_type_name=true)
  for token in tokens {
    if token.kind == Ident || token.kind == Number || token.kind == Quoted {
      spans.push(token.span)
    }
  }
  @json.to_json(spans).stringify()
}
