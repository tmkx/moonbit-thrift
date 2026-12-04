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
  const wrappedOpen = new Set<number>();
  const wrappedClose = new Set<number>();
  const maxLineLength = preferences?.maxLineLength ?? 100;
  const methodNames = new Set(plan.method_names);
  const lineWidth = (open: number, close: number): number => {
    const start = Math.max(source.lastIndexOf('\n', tokens[open].span.start - 1), source.lastIndexOf('\r', tokens[open].span.start - 1)) + 1;
    return Math.max(...source.slice(start, tokens[close].span.end).split(/\r?\n|\r/).map((line) => line.length));
  };
  for (const [open, close] of pairs) {
    if (close <= open + 1 || bodyOpen.has(open)) continue;
    const left = tokens[open - 1];
    let wrapping: FormatPreferences['wrapParameters'] = 'preserve';
    if (tokens[open].text === '(' && left && (methodNames.has(left.span.end) || left.text === 'throws')) {
      wrapping = preferences?.wrapParameters ?? 'preserve';
    } else if (tokens[open].text === '(') {
      wrapping = preferences?.wrapAnnotations ?? 'preserve';
    } else if (tokens[open].text === '<' || tokens[open].text === '[' || tokens[open].text === '{') {
      wrapping = preferences?.wrapCollections ?? 'preserve';
    }
    if (wrapping !== 'preserve' && (wrapping === 'always' || lineWidth(open, close) > maxLineLength)) {
      wrappedOpen.add(open);
      wrappedClose.add(close);
      forcedBreaks.add(open + 1);
      forcedBreaks.add(close);
      let depth = 0;
      for (let item = open + 1; item < close; item++) {
        if (closing.has(tokens[item].text)) depth++;
        else if (closers.has(tokens[item].text)) depth--;
        else if ((tokens[item].text === ',' || tokens[item].text === ';') && depth === 0 && item + 1 < close) forcedBreaks.add(item + 1);
      }
    }
  }
  const indentAfter = new Set<number>();
  const dedentBefore = new Set<number>();
  for (const [open, close] of pairs) {
    if (bodyOpen.has(open) || wrappedOpen.has(open) || /[\r\n]/.test(source.slice(tokens[open].span.end, tokens[close].span.start))) {
      indentAfter.add(open);
      dedentBefore.add(close);
    }
  }
  const breaks = new Set(plan.breaks);
  const eol = source.match(/\r\n|\r|\n/)?.[0] ?? '\n';
  const tabSize = Math.max(1, Math.min(32, options.tabSize));
  const indent = options.insertSpaces ? ' '.repeat(tabSize) : '\t';
  const output: string[] = source.charCodeAt(0) === 0xfeff ? ['\uFEFF'] : [];
  const tokenRanges = new Map<number, Span>();
  let length = output[0]?.length ?? 0;
  function emit(text: string): void {
    output.push(text);
    length += text.length;
  }
  let depth = 0;
  for (const [index, token] of tokens.entries()) {
    if (dedentBefore.has(index)) depth--;
    const left = tokens[index - 1];
    if (left) {
      const gap = source.slice(left.span.end, token.span.start);
      const newlines = gap.match(/\r\n|\r|\n/g)?.length ?? 0;
      const wrap = breaks.has(token.span.start) || forcedBreaks.has(index) || bodyClose.has(index) || wrappedClose.has(index) ||
        ((bodyOpen.has(index - 1) || wrappedOpen.has(index - 1)) && !token.comment);
      if (newlines !== 0 || wrap) emit(eol.repeat(Math.min(2, Math.max(1, newlines))) + indent.repeat(depth));
      else if (needsSpace(left, token, methodNames, source)) emit(' ');
    }
    tokenRanges.set(token.span.start, { start: length, end: length + token.text.length });
    emit(token.text);
    if (indentAfter.has(index)) depth++;
  }
  if (tokens.length && (options.insertFinalNewline !== false || /[\r\n][ \t]*$/.test(source))) output.push(eol);
  const result = output.join('');
  return result !== source && planJson(result) !== 'null' ? { result, tokens, tokenRanges, units: plan.units } : null;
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
  for (const unit of formatted.units) {
    if (unit.start < covered || unit.end > selection.end) continue;
    const first = formatted.tokenRanges.get(unit.start);
    const last = formatted.tokenRanges.get(tokenEnds.get(unit.end) ?? -1);
    if (!first || !last) continue;
    const originalLine = lineIndentStart(source, unit.start);
    const formattedLine = lineIndentStart(formatted.result, first.start);
    const includeIndent = originalLine >= selection.start && (originalLine === 0 || /[\r\n]/.test(source[originalLine - 1]));
    const span = { start: includeIndent ? originalLine : unit.start, end: unit.end };
    const newText = formatted.result.slice(includeIndent ? formattedLine : first.start, last.end);
    if (source.slice(span.start, span.end) !== newText) edits.push({ span, newText });
    covered = unit.end;
  }
  return edits;
}
