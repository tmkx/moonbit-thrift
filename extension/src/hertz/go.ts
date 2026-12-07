import { basename } from 'node:path';
import type { TextDocument } from 'vscode-languageserver-textdocument';
import type { Span } from '../core';

interface Token extends Span { text: string; value?: string }
export interface GoFunction { name: Token; parameters: Token[][]; start: number; end: number }

// Only the Go syntax needed to locate functions and read static Hertz routes.
// Comments and literals are tokens so their contents cannot become declarations.
export class GoFile {
  readonly tokens: Token[] = [];
  readonly pairs = new Map<number, number>();
  readonly imports = new Map<string, string>();
  readonly functions = new Map<string, GoFunction>();

  constructor(readonly document: TextDocument) {
    const pattern = /\/\/[^\r\n]*|\/\*[\s\S]*?(?:\*\/|$)|"(?:\\.|[^"\\])*"|`[^`]*`|'(?:\\.|[^'\\])*'|[A-Za-z_]\w*|:=|\.\.\.|[^\s]/g;
    const stack: number[] = [];
    for (const match of document.getText().matchAll(pattern)) {
      const text = match[0];
      if (text.startsWith('//') || text.startsWith('/*')) continue;
      let value: string | undefined;
      if (text.startsWith('`')) value = text.slice(1, -1);
      else if (text.startsWith('"')) {
        try { value = JSON.parse(text); } catch { /* Unsupported escaped Go string. */ }
      }
      const index = this.tokens.length;
      this.tokens.push({ text, value, start: match.index, end: match.index + text.length });
      if (['(', '[', '{'].includes(text)) stack.push(index);
      else if ([')', ']', '}'].includes(text)) {
        const open = stack.pop();
        if (open !== undefined && '([{'.indexOf(this.tokens[open].text) === ')]}'.indexOf(text)) this.pairs.set(open, index);
      }
    }
    for (let i = 0; i < this.tokens.length; i++) {
      if (this.at(i, 'import')) {
        const end = this.at(i + 1, '(') ? this.pairs.get(i + 1) : i + (this.tokens[i + 1]?.value === undefined ? 2 : 1);
        if (end !== undefined) for (let j = i + 1; j <= end; j++) {
          const path = this.tokens[j].value;
          if (!path) continue;
          const previous = this.tokens[j - 1].text;
          const alias = previous === 'import' || previous === '(' || this.tokens[j - 1].value !== undefined
            ? basename(path) : previous;
          this.imports.set(alias, path);
        }
      }
      if (!this.at(i, 'func') || !this.at(i + 2, '(')) continue;
      const close = this.pairs.get(i + 2);
      // Hertz handlers and registration functions have no return value.
      const end = close !== undefined && this.at(close + 1, '{') ? this.pairs.get(close + 1) : undefined;
      if (close === undefined || end === undefined) continue;
      const name = this.tokens[i + 1];
      this.functions.set(name.text, { name, parameters: this.arguments(i + 2), start: close + 2, end });
      i = end;
    }
  }

  at(index: number, text: string): boolean { return this.tokens[index]?.text === text; }

  arguments(open: number): Token[][] {
    const end = this.pairs.get(open);
    if (end === undefined) return [];
    const result: Token[][] = [];
    let start = open + 1;
    for (let i = start; i <= end; i++) {
      if (i === end || this.at(i, ',')) {
        if (start < i) result.push(this.tokens.slice(start, i));
        start = i + 1;
      } else i = this.pairs.get(i) ?? i;
    }
    return result;
  }

  reference(argument: Token[] | undefined): { name: string; importPath?: string } | undefined {
    if (!argument) return;
    if (argument[0]?.text === 'append') {
      const open = this.tokens.indexOf(argument[1]);
      return this.reference(this.arguments(open).at(-1));
    }
    if (argument.length === 1 && /^[A-Za-z_]\w*$/.test(argument[0].text)) return { name: argument[0].text };
    if (argument.length === 3 && argument[1].text === '.') {
      const importPath = this.imports.get(argument[0].text);
      if (importPath) return { name: argument[2].text, importPath };
    }
  }
}
