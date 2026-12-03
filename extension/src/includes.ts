import type { CancellationToken, TextEdit } from 'vscode-languageserver/node';
import { documentEol, documentKey, documentRange, type DocumentAnalysis } from './documents';
import type { ReferenceResolver } from './navigation';

interface IncludeLine {
  line: number;
  path: string;
  prefix: string;
  text: string;
  identity: string;
  used: boolean;
}

export async function organizeIncludes(
  source: DocumentAnalysis,
  resolver: ReferenceResolver,
  cancellation: CancellationToken,
): Promise<TextEdit[]> {
  const { document, analysis } = source;
  const newline = documentEol(document.getText());
  const scope = resolver.scope(source);
  const usedPaths = new Set(analysis.references.map((reference) => reference.imported?.path).filter((path): path is string => !!path));
  const lines: IncludeLine[] = [];
  for (const entry of analysis.includes) {
    if (cancellation.isCancellationRequested) return [];
    const line = document.positionAt(entry.span.start).line;
    const start = { line, character: 0 };
    const end = line + 1 < document.lineCount ? { line: line + 1, character: 0 } : document.positionAt(document.getText().length);
    const text = document.getText({ start, end });
    const statement = text.replace(/[\r\n]+$/, '').trim();
    if (!/^include\s+(["']).*\1\s*;?$/.test(statement)) continue;
    const target = await resolver.include(scope, entry.path);
    const identity = target ? `${entry.prefix}:${documentKey(target.document.uri)}` : `${entry.prefix}:path:${entry.path}`;
    const ambiguous = (scope.includesByPrefix.get(entry.prefix)?.size ?? 0) > 1;
    lines.push({ line, path: entry.path, prefix: entry.prefix, text, identity, used: !target || ambiguous || usedPaths.has(entry.path) });
  }

  const edits: TextEdit[] = [];
  for (let start = 0; start < lines.length;) {
    let end = start + 1;
    while (end < lines.length && lines[end].line === lines[end - 1].line + 1) end++;
    const group = lines.slice(start, end);
    const seen = new Set<string>();
    const organized = group.filter(({ identity, used }) => {
      if (!used) return false;
      if (seen.has(identity)) return false;
      seen.add(identity);
      return true;
    }).sort((left, right) => left.path.localeCompare(right.path) || left.text.localeCompare(right.text));
    const original = group.map(({ text }) => text).join('');
    const replacement = organized.map(({ text }) => text.replace(/[\r\n]+$/, '')).join(newline) +
      (/[\r\n]$/.test(group.at(-1)!.text) ? newline : '');
    if (original !== replacement) {
      const first = { line: group[0].line, character: 0 };
      const afterLine = group.at(-1)!.line + 1;
      const after = afterLine < document.lineCount ? { line: afterLine, character: 0 } : document.positionAt(document.getText().length);
      edits.push({ range: { start: first, end: after }, newText: replacement });
    }
    start = end;
  }
  return edits.sort((left, right) => document.offsetAt(right.range.start) - document.offsetAt(left.range.start));
}

export function redundantIncludeEdit(source: DocumentAnalysis, span: { start: number; end: number }): TextEdit | undefined {
  const { document, analysis } = source;
  const line = document.positionAt(span.start).line;
  const start = { line, character: 0 };
  const end = line + 1 < document.lineCount ? { line: line + 1, character: 0 } : document.positionAt(document.getText().length);
  const text = document.getText({ start, end });
  if (/^\s*include\s+(["']).*\1\s*;?\s*(?:\r?\n)?$/.test(text)) return { range: { start, end }, newText: '' };
  const symbol = analysis.symbols.find((item) => item.kind === 'include' && item.selection.start <= span.start && item.selection.end >= span.end);
  return symbol ? { range: documentRange(document, symbol.span), newText: '' } : undefined;
}
