import type { CancellationToken, TextEdit } from 'vscode-languageserver/node';
import type { CoreReference, Span } from './core';
import { documentEol, documentKey, documentRange, type DocumentAnalysis } from './documents';
import type { ReferenceResolver, ResolvedReference } from './navigation';

interface IncludeLine {
  line: number;
  path: string;
  text: string;
  identity: string;
  used: boolean;
}

export function canIdentifyUnusedIncludes({ analysis }: DocumentAnalysis): boolean {
  return analysis.diagnostics.every(({ severity }) => severity === 'warning');
}

export function referencedInclude(reference: CoreReference, resolved: ResolvedReference | string): string | undefined {
  const imported = reference.imported;
  // A qualified spelling can still bind to a local enum member. Keep imports
  // for unresolved references so organizing cannot discard a potential fix.
  if (imported && (typeof resolved === 'string' || resolved.span === imported.name_span)) return imported.path;
}

function plainIncludeLine(source: DocumentAnalysis, span: Span) {
  const { document, analysis } = source;
  const line = document.positionAt(span.start).line;
  const start = { line, character: 0 };
  const end = line + 1 < document.lineCount ? { line: line + 1, character: 0 } : document.positionAt(document.getText().length);
  const before = document.getText().slice(document.offsetAt(start), span.start);
  const after = document.getText().slice(span.end, document.offsetAt(end));
  const quote = /^[ \t]*include[ \t]+(["'])$/.exec(before)?.[1];
  if (!quote || !after.startsWith(quote) || !/^[ \t]*;?[ \t]*(?:\r\n|\r|\n)?$/.test(after.slice(1))) return;
  const symbol = analysis.symbols.find((item) => item.kind === 'include' && item.selection.start === span.start - 1);
  if (!symbol || symbol.documentation || symbol.span.start < document.offsetAt(start) || document.positionAt(span.end).line !== line) return;
  return { line, range: { start, end }, text: document.getText({ start, end }) };
}

export async function organizeIncludes(
  source: DocumentAnalysis,
  resolver: ReferenceResolver,
  cancellation: CancellationToken,
): Promise<TextEdit[]> {
  const { document, analysis } = source;
  if (!canIdentifyUnusedIncludes(source)) return [];
  const newline = documentEol(document.getText());
  const scope = resolver.scope(source);
  const usedPaths = new Set<string>();
  for (const reference of analysis.references) {
    if (cancellation.isCancellationRequested) return [];
    if (!reference.imported) continue;
    const path = referencedInclude(reference, await resolver.resolve(scope, reference));
    if (path) usedPaths.add(path);
  }
  const lines: IncludeLine[] = [];
  for (const entry of analysis.includes) {
    if (cancellation.isCancellationRequested) return [];
    const line = plainIncludeLine(source, entry.span);
    if (!line) continue;
    const target = await resolver.include(scope, entry.path);
    const aliases = (scope.includesByPrefix.get(entry.prefix)?.size ?? 0) > 1;
    const group = aliases ? await resolver.includeTargets(scope, entry.prefix) : undefined;
    const ambiguous = !!group && (group.missing || group.targets.size > 1);
    const identity = target && !ambiguous
      ? `${entry.prefix}:${aliases ? await resolver.includeIdentity(target) : documentKey(target.document.uri)}`
      : `${entry.prefix}:path:${entry.path}`;
    lines.push({ line: line.line, path: entry.path, text: line.text, identity, used: !target || ambiguous || usedPaths.has(entry.path) });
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
      (organized.length && /[\r\n]$/.test(group.at(-1)!.text) ? newline : '');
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

export function redundantIncludeEdit(source: DocumentAnalysis, span: Span): TextEdit | undefined {
  const { document, analysis } = source;
  if (!analysis.includes.some((entry) => entry.span.start === span.start && entry.span.end === span.end)) return;
  const line = plainIncludeLine(source, span);
  if (line) return { range: line.range, newText: '' };
  const symbol = analysis.symbols.find((item) => item.kind === 'include' && item.selection.start <= span.start && item.selection.end >= span.end);
  if (!symbol || symbol.documentation || document.getText()[symbol.span.start] === '@' ||
      analysis.comments.some(({ span }) => span.start < symbol.span.end && span.end > symbol.span.start)) return;
  return { range: documentRange(document, symbol.span), newText: '' };
}
