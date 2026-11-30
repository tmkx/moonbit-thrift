///|
fn comment_lines(text : String) -> Array[String] {
  let lines : Array[String] = []
  let mut start = 0
  let mut i = 0
  while i < text.length() {
    if text.code_unit_at(i) == '\r' || text.code_unit_at(i) == '\n' {
      lines.push(text[start:i].to_owned())
      if text.code_unit_at(i) == '\r' &&
        i + 1 < text.length() &&
        text.code_unit_at(i + 1) == '\n' {
        i += 1
      }
      i += 1
      start = i
    } else {
      i += 1
    }
  }
  lines.push(text[start:].to_owned())
  lines
}

///|
fn render_comment_lines(lines : Array[String]) -> String {
  let mut first = 0
  let mut last = lines.length()
  while first < last && lines[first].trim().length() == 0 {
    first += 1
  }
  while last > first && lines[last - 1].trim().length() == 0 {
    last -= 1
  }
  let buffer = StringBuilder()
  for i in first..<last {
    if i > first {
      buffer.write_char('\n')
    }
    buffer.write_view(lines[i].trim_end())
  }
  buffer.to_string()
}

///|
fn join_documentation(parts : Array[String]) -> String {
  if parts.all(fn(part) { part.length() == 0 }) {
    return ""
  }
  let buffer = StringBuilder()
  for i in 0..<parts.length() {
    if i > 0 {
      buffer.write_char('\n')
    }
    buffer.write_string(parts[i])
  }
  render_comment_lines(comment_lines(buffer.to_string()))
}

///|
fn indentation(line : String) -> Int32 {
  let mut i = 0
  while i < line.length() &&
        (line.code_unit_at(i) == ' ' || line.code_unit_at(i) == '\t') {
    i += 1
  }
  i
}

///|
fn Comment::documentation(self : Comment) -> String {
  if self.kind != "block" {
    let prefix = if self.kind == "hash" {
      1
    } else if self.text.has_prefix("///") {
      3
    } else {
      2
    }
    let body = self.text[prefix:].to_owned()
    let start = if body.length() > 0 &&
      (body.code_unit_at(0) == ' ' || body.code_unit_at(0) == '\t') {
      1
    } else {
      0
    }
    return body[start:].trim_end().to_owned()
  }
  let end = if self.text.has_suffix("*/") {
    self.text.length() - 2
  } else {
    self.text.length()
  }
  let start = (if self.text.has_prefix("/**") { 3 } else { 2 }).min(end)
  let body = self.text[start:end].to_owned()
  let inline_first = body.length() > 0 &&
    body.code_unit_at(0) != '\r' &&
    body.code_unit_at(0) != '\n'
  let lines = comment_lines(body)
  for i in 0..<lines.length() {
    let trimmed = lines[i].trim_start()
    let margin_star = trimmed.has_prefix("*") &&
      (
        trimmed.length() == 1 ||
        trimmed.code_unit_at(1) == ' ' ||
        trimmed.code_unit_at(1) == '\t'
      )
    if margin_star && !(inline_first && i == 0) {
      let content = trimmed[1:]
      let prefix = if content.length() > 0 &&
        (content.code_unit_at(0) == ' ' || content.code_unit_at(0) == '\t') {
        1
      } else {
        0
      }
      lines[i] = content[prefix:].to_owned()
    }
  }
  if inline_first {
    lines[0] = lines[0].trim_start().to_owned()
  }
  let from = if inline_first { 1 } else { 0 }
  let mut margin = body.length()
  for i in from..<lines.length() {
    if lines[i].trim().length() > 0 {
      margin = margin.min(indentation(lines[i]))
    }
  }
  for i in from..<lines.length() {
    if lines[i].trim().length() == 0 {
      lines[i] = ""
    } else {
      lines[i] = lines[i][margin.min(lines[i].length()):].to_owned()
    }
  }
  render_comment_lines(lines)
}

///|
fn whitespace_gap(
  source : String,
  start : Int32,
  end : Int32,
  max_newlines : Int32,
) -> Bool {
  if start > end {
    return false
  }
  let mut newlines = 0
  let mut i = start
  while i < end {
    let unit = source.code_unit_at(i)
    if unit == '\r' || unit == '\n' {
      newlines += 1
      if unit == '\r' && i + 1 < end && source.code_unit_at(i + 1) == '\n' {
        i += 1
      }
    } else if unit != ' ' && unit != '\t' && unit.to_int() != 0xFEFF {
      return false
    }
    if newlines > max_newlines {
      return false
    }
    i += 1
  }
  true
}

///|
fn comment_owns_line(source : String, start : Int32) -> Bool {
  let mut i = start
  while i > 0 {
    i -= 1
    let unit = source.code_unit_at(i)
    if unit == '\r' || unit == '\n' {
      return true
    }
    if unit != ' ' && unit != '\t' && unit.to_int() != 0xFEFF {
      return false
    }
  }
  true
}

///|
fn Parser::leading_documentation(self : Parser, offset : Int32) -> String {
  if self.comment_cursor >= self.comments.length() {
    return ""
  }
  let previous_end = if self.cursor > 0 {
    self.tokens[self.cursor - 1].span.end
  } else {
    0
  }
  let parts : Array[String] = []
  let mut end = previous_end
  while self.comment_cursor < self.comments.length() &&
        self.comments[self.comment_cursor].span.end <= offset {
    let comment = self.comments[self.comment_cursor]
    self.comment_cursor += 1
    if comment.span.start < previous_end ||
      (
        comment.kind != "block" &&
        !comment_owns_line(self.source, comment.span.start)
      ) {
      parts.clear()
      end = comment.span.end
      continue
    }
    if !whitespace_gap(self.source, end, comment.span.start, 1) {
      parts.clear()
    }
    parts.push(comment.documentation())
    end = comment.span.end
  }
  if !whitespace_gap(self.source, end, offset, 1) {
    parts.clear()
  }
  join_documentation(parts)
}

///|
fn Parser::trailing_documentation(self : Parser) -> String {
  if self.comment_cursor >= self.comments.length() {
    return ""
  }
  let parts : Array[String] = []
  let mut end = self.last_end
  while self.comment_cursor < self.comments.length() &&
        self.comments[self.comment_cursor].span.end <= end {
    self.comment_cursor += 1
  }
  while self.comment_cursor < self.comments.length() {
    let comment = self.comments[self.comment_cursor]
    if comment.span.end > self.current().span.start ||
      !whitespace_gap(self.source, end, comment.span.start, 0) {
      break
    }
    self.comment_cursor += 1
    parts.push(comment.documentation())
    end = comment.span.end
  }
  join_documentation(parts)
}

///|
fn combined_documentation(leading : String, trailing : String) -> String {
  if leading.length() == 0 {
    trailing
  } else if trailing.length() == 0 {
    leading
  } else {
    join_documentation([leading, trailing])
  }
}

///|
fn Parser::documented_separator(
  self : Parser,
  documentation : String,
) -> String {
  let documentation = combined_documentation(
    documentation,
    self.trailing_documentation(),
  )
  self.separator()
  documentation
}
