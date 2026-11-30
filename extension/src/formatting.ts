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
  bodies: Span[];
  method_names: number[];
}

const closing = new Map([['{', '}'], ['[', ']'], ['(', ')'], ['<', '>']]);
const closers = new Set(closing.values());
const tightBefore = new Set([')', ']', '}', '>', ',', ';', ':', '.', '<']);
const tightAfter = new Set(['(', '[', '{', '<', '.', '+', '-', '@']);

function needsSpace(left: Lexeme, right: Lexeme, methodNames: ReadonlySet<number>): boolean {
  if (left.comment || right.comment) return true;
  if (right.text === '(' && methodNames.has(left.span.end)) return false;
  return !tightBefore.has(right.text) && !tightAfter.has(left.text);
}

export function formatDocument(source: string, options: FormattingOptions): string | null {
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
  const indentAfter = new Set<number>();
  const dedentBefore = new Set<number>();
  for (const [open, close] of pairs) {
    if (bodyOpen.has(open) || /[\r\n]/.test(source.slice(tokens[open].span.end, tokens[close].span.start))) {
      indentAfter.add(open);
      dedentBefore.add(close);
    }
  }
  const breaks = new Set(plan.breaks);
  const methodNames = new Set(plan.method_names);
  const eol = source.match(/\r\n|\r|\n/)?.[0] ?? '\n';
  const tabSize = Math.max(1, Math.min(32, options.tabSize));
  const indent = options.insertSpaces ? ' '.repeat(tabSize) : '\t';
  const output: string[] = source.charCodeAt(0) === 0xfeff ? ['\uFEFF'] : [];
  let depth = 0;
  for (const [index, token] of tokens.entries()) {
    if (dedentBefore.has(index)) depth--;
    const left = tokens[index - 1];
    if (left) {
      const gap = source.slice(left.span.end, token.span.start);
      const newlines = gap.match(/\r\n|\r|\n/g)?.length ?? 0;
      const wrap = breaks.has(token.span.start) || bodyClose.has(index) || (bodyOpen.has(index - 1) && !token.comment);
      if (newlines !== 0 || wrap) output.push(eol.repeat(Math.min(2, Math.max(1, newlines))), indent.repeat(depth));
      else if (needsSpace(left, token, methodNames)) output.push(' ');
    }
    output.push(token.text);
    if (indentAfter.has(index)) depth++;
  }
  if (tokens.length && (options.insertFinalNewline !== false || /[\r\n][ \t]*$/.test(source))) output.push(eol);
  const result = output.join('');
  return result !== source && planJson(result) !== 'null' ? result : null;
}
