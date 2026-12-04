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
  let counts : Map[String, Int32] = Map([])
  fn open(close : String, start : Int32) {
    openings.push((close, start))
    counts[close] = counts.get(close).unwrap_or(0) + 1
  }
  for index in 0..<tokens.length() {
    let token = tokens[index]
    match token.text {
      "{" => open("}", token.span.start)
      "[" => open("]", token.span.start)
      "(" => open(")", token.span.start)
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
        open(">", start)
      }
      "}" | "]" | ")" | ">" if counts.get(token.text).unwrap_or(0) > 0 =>
        // Recover at a matching opener while ignoring stray closers.
        while openings.pop() is Some((close, start)) {
          counts[close] = counts[close] - 1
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
  let mut first_line : Span? = None
  let mut last_end = 0
  fn finish_line_group() {
    if first_line is Some(first) && first.end < last_end {
      spans.push({
        span: { start: first.start, end: last_end, },
        comment: true,
      })
    }
  }
  for comment in comments {
    let span = comment.span
    if comment.kind != "block" && comment_owns_line(source, span.start) {
      if first_line is None || !whitespace_gap(source, last_end, span.start, 1) {
        finish_line_group()
        first_line = Some(span)
      }
      last_end = span.end
    } else {
      finish_line_group()
      first_line = None
      if comment.kind == "block" {
        spans.push({ span, comment: true, })
      }
    }
  }
  finish_line_group()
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
