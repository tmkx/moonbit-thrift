import { basename } from 'node:path';
import type { Span } from '../core';

interface Token extends Span { text: string; value?: string }

// Read only imports and the conventional Hertz handler signature. Keep comments
// and literals out of declarations, and skip bodies instead of interpreting Go.
export function handlerSelection(source: string, name: string): Span | undefined {
  const generatedName = name.replace(/[A-Za-z]/, (letter) => letter.toUpperCase())
    .replace(/_([a-z])/g, (_, letter: string) => letter.toUpperCase());
  const tokens: Token[] = [];
  const pairs = new Map<number, number>();
  const stack: number[] = [];
  const pattern = /\/\/[^\r\n]*|\/\*[\s\S]*?(?:\*\/|$)|"(?:\\.|[^"\\])*"|`[^`]*`|'(?:\\.|[^'\\])*'|[A-Za-z_]\w*|[^\s]/g;
  for (const match of source.matchAll(pattern)) {
    const text = match[0];
    if (text.startsWith('//') || text.startsWith('/*')) continue;
    let value: string | undefined;
    if (text.startsWith('`')) value = text.slice(1, -1);
    else if (text.startsWith('"')) {
      try { value = JSON.parse(text); } catch { /* Unsupported escaped Go string. */ }
    }
    const index = tokens.length;
    tokens.push({ text, value, start: match.index, end: match.index + text.length });
    if (['(', '[', '{'].includes(text)) stack.push(index);
    else if ([')', ']', '}'].includes(text)) {
      const open = stack.pop();
      if (open !== undefined && '([{'.indexOf(tokens[open].text) === ')]}'.indexOf(text)) pairs.set(open, index);
    }
  }
  const imports = new Map<string, string>();
  for (let i = 0; i < tokens.length; i++) {
    const token = tokens[i];
    if (token.text === '{') { i = pairs.get(i) ?? i; continue; }
    if (token.text === 'import') {
      const end = tokens[i + 1]?.text === '(' ? pairs.get(i + 1) : i + (tokens[i + 1]?.value === undefined ? 2 : 1);
      if (end === undefined) continue;
      for (let j = i + 1; j <= end; j++) {
        const path = tokens[j]?.value;
        if (!path) continue;
        const previous = tokens[j - 1].text;
        const alias = /^[A-Za-z_]\w*$/.test(previous) && previous !== 'import' ? previous : basename(path);
        imports.set(alias, path);
      }
      i = end;
      continue;
    }
    if (token.text !== 'func' || tokens[i + 1]?.text !== generatedName || tokens[i + 2]?.text !== '(') continue;
    const close = pairs.get(i + 2);
    if (close === undefined || tokens[close + 1]?.text !== '{') continue;
    const signature = tokens.slice(i + 3, close).map(({ text }) => text).join(' ');
    const aliases = /^\w+ (\w+) \. Context , \w+ \* (\w+) \. RequestContext(?: ,)?$/.exec(signature);
    if (aliases && imports.get(aliases[1]) === 'context' && imports.get(aliases[2]) === 'github.com/cloudwego/hertz/pkg/app') {
      const { start, end } = tokens[i + 1];
      return { start, end };
    }
  }
}
