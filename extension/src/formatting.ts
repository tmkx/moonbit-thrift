import type { FormattingOptions } from 'vscode-languageserver/node';
import { formatPlan as planJson } from '../../.build/thrift-core.mjs';
import type { Span } from './core';

interface Lexeme {
  span: Span;
  comment: boolean;
  text: string;
}

interface FormatPlan {
  tokens: Omit<Lexeme, 'text'>[];
  breaks: number[];
  units: Span[];
  bodies: Span[];
  method_names: number[];
}

export interface FormatPreferences {
  maxLineLength: number;
  wrapParameters: 'preserve' | 'whenLong' | 'always';
  wrapCollections: 'preserve' | 'whenLong' | 'always';
  wrapAnnotations: 'preserve' | 'whenLong' | 'always';
}

const closing = new Map([['{', '}'], ['[', ']'], ['(', ')'], ['<', '>']]);
const closers = new Set(closing.values());
const tightBefore = new Set([')', ']', '}', '>', ',', ';', ':', '.', '<']);
const tightAfter = new Set(['(', '[', '{', '<', '.', '+', '-', '@']);

function needsSpace(left: Lexeme, right: Lexeme, methodNames: ReadonlySet<number>, source: string): boolean {
  if (left.comment || right.comment) return true;
  if (right.text === '(' && methodNames.has(left.span.end)) return false;
  if (right.text === '{') {
    const lineStart = Math.max(source.lastIndexOf('\n', right.span.start - 1), source.lastIndexOf('\r', right.span.start - 1)) + 1;
    if (/@[A-Za-z_]\w*(?:\s*\.\s*[A-Za-z_]\w*)*\s*$/.test(source.slice(lineStart, right.span.start))) return false;
  }
  return !tightBefore.has(right.text) && !tightAfter.has(left.text);
}

function render(source: string, options: FormattingOptions, preferences?: FormatPreferences) {
  const plan = JSON.parse(planJson(source)) as FormatPlan | null;
  if (!plan) return null;
  const tokens = plan.tokens.map((item) => ({ ...item, text: source.slice(item.span.start, item.span.end) }))
    .sort((a, b) => a.span.start - b.span.start);
  const pairs = new Map<number, number>();
  const stack: number[] = [];
  for (const [index, token] of tokens.entries()) {
    if (token.comment) continue;
    if (closing.has(token.text)) stack.push(index);
    else if (closers.has(token.text)) {
      const open = stack.pop();
      if (open !== undefined && closing.get(tokens[open].text) === token.text) pairs.set(open, index);
    }
  }
  const bodyOpen = new Set<number>();
  const bodyClose = new Set<number>();
  let index = 0;
  for (const body of plan.bodies) {
    while (index < tokens.length && tokens[index].span.start < body.end) {
      const open = index++;
      if (tokens[open].span.start < body.start || tokens[open].text !== '{' || tokens[open].comment) continue;
      const close = pairs.get(open);
      if (close !== undefined && close > open + 1) {
        bodyOpen.add(open);
        bodyClose.add(close);
      }
      break;
    }
  }
  const forcedBreaks = new Set<number>();
  const wrapped = new Set<number>();
  const whenLong: [number, number][] = [];
  const methodNames = new Set(plan.method_names);
  const breaks = new Set(plan.breaks);
  const eol = source.match(/\r\n|\r|\n/)?.[0] ?? '\n';
  const tabSize = Math.max(1, Math.min(32, options.tabSize));
  const indent = options.insertSpaces ? ' '.repeat(tabSize) : '\t';
  const maxLineLength = preferences?.maxLineLength ?? 100;
  const newlines = tokens.map((token, index) => index === 0 ? 0 :
    Math.min(2, source.slice(tokens[index - 1].span.end, token.span.start).match(/\r\n|\r|\n/g)?.length ?? 0));
  const spaces = tokens.map((token, index) => index > 0 && needsSpace(tokens[index - 1], token, methodNames, source));

  function wrapPair(open: number, close: number): void {
    const breakAfter = (index: number): void => {
      let next = index + 1;
      // A comment on the separator's line documents the preceding member.
      while (next < close && tokens[next].comment && !newlines[next]) next++;
      forcedBreaks.add(next);
    };
    wrapped.add(open);
    breakAfter(open);
    forcedBreaks.add(close);
    for (let item = open + 1; item < close; item++) {
      if (tokens[item].comment) continue;
      const nestedClose = pairs.get(item);
      if (nestedClose !== undefined) item = nestedClose;
      else if (tokens[item].text === ',' || tokens[item].text === ';') breakAfter(item);
    }
  }

  for (const [open, close] of pairs) {
    if (close <= open + 1 || bodyOpen.has(open)) continue;
    const left = tokens[open - 1];
    let wrapping = preferences?.wrapCollections;
    if (tokens[open].text === '(') {
      const parameters = left && (methodNames.has(left.span.end) || left.text === 'throws');
      wrapping = parameters ? preferences?.wrapParameters : preferences?.wrapAnnotations;
    }
    if (wrapping === 'always') wrapPair(open, close);
    if (wrapping === 'whenLong') whenLong.push([open, close]);
  }

  function layout() {
    const lineBreaks = tokens.map((token, index) => index === 0 ? 0 : newlines[index] ||
      Number(breaks.has(token.span.start) || forcedBreaks.has(index) || bodyClose.has(index) ||
        (bodyOpen.has(index - 1) && !token.comment)));
    const linesBefore: number[] = [];
    let line = 0;
    for (const [index, token] of tokens.entries()) {
      line += lineBreaks[index];
      linesBefore.push(line);
      if (/[\r\n]/.test(token.text)) line++;
    }
    const indentAfter = new Set<number>();
    const dedentBefore = new Set<number>();
    for (const [open, close] of pairs) {
      if (linesBefore[open] === linesBefore[close]) continue;
      indentAfter.add(open);
      dedentBefore.add(close);
    }

    const output: string[] = source.charCodeAt(0) === 0xfeff ? ['\uFEFF'] : [];
    const tokenRanges = new Map<number, Span>();
    const lineIndents: Span[] = [];
    const tokenLines: number[] = [];
    const widths = [0];
    let length = output[0]?.length ?? 0;
    function emit(text: string): void {
      output.push(text);
      length += text.length;
      if (!whenLong.length) return;
      for (const [index, part] of text.split(/\r\n|\r|\n/).entries()) {
        if (index > 0) widths.push(0);
        const row = widths.length - 1;
        if (part.includes('\t')) {
          for (let index = 0; index < part.length; index++) {
            widths[row] += part[index] === '\t' ? tabSize - widths[row] % tabSize : 1;
          }
        } else widths[row] += part.length;
      }
    }

    let depth = 0;
    for (const [index, token] of tokens.entries()) {
      if (dedentBefore.has(index)) depth--;
      const lineBreak = lineBreaks[index];
      if (lineBreak) {
        const indentation = indent.repeat(depth);
        emit(eol.repeat(lineBreak) + indentation);
        lineIndents.push({ start: length - indentation.length, end: length });
      } else if (spaces[index]) emit(' ');
      tokenLines.push(widths.length - 1);
      tokenRanges.set(token.span.start, { start: length, end: length + token.text.length });
      emit(token.text);
      if (indentAfter.has(index)) depth++;
    }
    if (tokens.length && (options.insertFinalNewline !== false || /[\r\n][ \t]*$/.test(source))) output.push(eol);
    return { result: output.join(''), tokenRanges, lineIndents, tokenLines, widths };
  }

  // Each pass adds breaks only. Recheck widths after indentation and nested
  // groups change so applying the formatter again produces no further edits.
  let rendered = layout();
  for (;;) {
    const { tokenLines, widths } = rendered;
    const overflowing = whenLong.filter(([open, close]) => !wrapped.has(open) &&
      widths.slice(tokenLines[open], tokenLines[close] + 1).some((width) => width > maxLineLength));
    if (!overflowing.length) break;
    for (const [open, close] of overflowing) wrapPair(open, close);
    rendered = layout();
  }
  const { result, tokenRanges, lineIndents } = rendered;
  return result !== source && planJson(result) !== 'null' ? { result, tokens, tokenRanges, lineIndents, units: plan.units } : null;
}

export function formatDocument(source: string, options: FormattingOptions, preferences?: FormatPreferences): string | null {
  return render(source, options, preferences)?.result ?? null;
}

function lineIndentStart(source: string, offset: number): number {
  let start = offset;
  while (start > 0 && (source[start - 1] === ' ' || source[start - 1] === '\t')) start--;
  return start === 0 || source[start - 1] === '\n' || source[start - 1] === '\r' ? start : offset;
}

export function formatSelection(source: string, selection: Span, options: FormattingOptions, preferences?: FormatPreferences): { span: Span; newText: string }[] {
  const formatted = render(source, options, preferences);
  if (!formatted) return [];
  const tokenEnds = new Map(formatted.tokens.map((token) => [token.span.end, token.span.start]));
  const edits: { span: Span; newText: string }[] = [];
  let covered = selection.start;
  let indentIndex = 0;
  for (const unit of formatted.units) {
    if (unit.start < covered || unit.end > selection.end) continue;
    const first = formatted.tokenRanges.get(unit.start);
    const last = formatted.tokenRanges.get(tokenEnds.get(unit.end) ?? -1);
    if (!first || !last) continue;
    const originalLine = lineIndentStart(source, unit.start);
    const formattedLine = lineIndentStart(formatted.result, first.start);
    const includeIndent = originalLine >= selection.start && (originalLine === 0 || /[\r\n]/.test(source[originalLine - 1]));
    const span = { start: includeIndent ? originalLine : unit.start, end: unit.end };
    let newText = formatted.result.slice(includeIndent ? formattedLine : first.start, last.end);
    if (!includeIndent && originalLine < unit.start) {
      const originalIndent = source.slice(originalLine, unit.start);
      const baseIndent = first.start - formattedLine;
      if (originalIndent !== formatted.result.slice(formattedLine, first.start)) {
        // Rebase only formatter-inserted whitespace. Multiline tokens are copied verbatim.
        const chunks: string[] = [];
        let start = first.start;
        for (; indentIndex < formatted.lineIndents.length; indentIndex++) {
          const indentation = formatted.lineIndents[indentIndex];
          if (indentation.end <= first.start) continue;
          if (indentation.end >= last.end) break;
          if (indentation.end - indentation.start < baseIndent) continue;
          chunks.push(formatted.result.slice(start, indentation.start), originalIndent);
          start = indentation.start + baseIndent;
        }
        chunks.push(formatted.result.slice(start, last.end));
        newText = chunks.join('');
      }
    }
    if (source.slice(span.start, span.end) !== newText) edits.push({ span, newText });
    covered = unit.end;
  }
  return edits;
}
