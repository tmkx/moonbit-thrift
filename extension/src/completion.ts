import { readdir, stat } from 'node:fs/promises';
import { dirname, isAbsolute, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { CompletionItemKind, type CancellationToken, type CompletionItem } from 'vscode-languageserver/node';
import type { TextDocument } from 'vscode-languageserver-textdocument';
import type { Analysis, CompletionQuery, CoreSymbol } from './core';
import type { DefinitionProvider } from './navigation';

const symbolKinds: Partial<Record<CoreSymbol['kind'], CompletionItemKind>> = {
  typedef: CompletionItemKind.TypeParameter,
  enum: CompletionItemKind.Enum,
  struct: CompletionItemKind.Struct,
  union: CompletionItemKind.Struct,
  exception: CompletionItemKind.Class,
  service: CompletionItemKind.Interface,
};

function escapePath(path: string, quote: string): string {
  return path.replaceAll('\\', '\\\\').replaceAll(quote, `\\${quote}`)
    .replaceAll('\n', '\\n').replaceAll('\r', '\\r').replaceAll('\t', '\\t');
}

async function includePaths(
  source: TextDocument,
  offset: number,
  query: CompletionQuery,
  directories: readonly string[],
  cancellation: CancellationToken,
): Promise<CompletionItem[]> {
  if (!source.uri.startsWith('file:')) return [];
  const prefix = query.prefix.replaceAll('\\', '/');
  const slash = prefix.lastIndexOf('/') + 1;
  const parent = prefix.slice(0, slash);
  const stem = prefix.slice(slash).toLowerCase();
  const roots = isAbsolute(parent) ? [parent] : [dirname(fileURLToPath(source.uri)), ...directories];
  const parents = new Set(roots.map((root) => resolve(root, parent)));
  const range = { start: source.positionAt(query.span.start), end: source.positionAt(query.span.end) };
  const rawPrefix = source.getText().slice(query.span.start, offset);
  const items = new Map<string, CompletionItem>();
  for (const directory of parents) {
    const entries = await readdir(directory, { withFileTypes: true }).catch(() => []);
    if (cancellation.isCancellationRequested) return [];
    for (const entry of entries) {
      if (!entry.name.toLowerCase().startsWith(stem)) continue;
      const target = entry.isSymbolicLink() ? await stat(resolve(directory, entry.name)).catch(() => undefined) : entry;
      if (cancellation.isCancellationRequested) return [];
      const folder = target?.isDirectory();
      if (!folder && (!target?.isFile() || !entry.name.endsWith('.thrift'))) continue;
      const label = `${parent}${entry.name}${folder ? '/' : ''}`;
      if (items.has(label)) continue;
      items.set(label, {
        label,
        kind: folder ? CompletionItemKind.Folder : CompletionItemKind.File,
        textEdit: { range, newText: escapePath(label, query.quote) },
        filterText: rawPrefix + escapePath(label.slice(prefix.length), query.quote),
        command: folder ? { command: 'editor.action.triggerSuggest', title: 'Complete Include Path' } : undefined,
      });
    }
  }
  return [...items.values()];
}

export async function complete(
  source: TextDocument,
  offset: number,
  query: CompletionQuery,
  analysisFor: (document: TextDocument) => Analysis,
  definitions: DefinitionProvider,
  directories: readonly string[],
  cancellation: CancellationToken,
): Promise<CompletionItem[]> {
  if (query.kind === 'include') return includePaths(source, offset, query, directories, cancellation);
  const range = { start: source.positionAt(query.span.start), end: source.positionAt(query.span.end) };
  const prefix = query.prefix.toLowerCase();
  const items = new Map<string, CompletionItem>();
  function add(label: string, kind: CompletionItemKind, documentation?: string): void {
    if (!label.toLowerCase().startsWith(prefix) || items.has(label)) return;
    items.set(label, { label, kind, documentation, textEdit: { range, newText: label } });
  }
  for (const keyword of query.keywords) add(keyword, CompletionItemKind.Keyword);
  if (query.kind === 'keyword') return [...items.values()];

  function addSymbols(symbols: CoreSymbol[], qualifier = ''): void {
    for (const symbol of symbols) {
      const kind = symbolKinds[symbol.kind];
      if (kind === undefined || (query.kind === 'service') !== (symbol.kind === 'service')) continue;
      if (symbol.name === '<missing>' || (!qualifier && symbol.name === query.exclude)) continue;
      add(qualifier + symbol.name, kind, symbol.documentation || undefined);
    }
  }
  const analysis = analysisFor(source);
  addSymbols(analysis.symbols);
  // Navigation cannot resolve a prefix shared by different include paths.
  const includes = new Map<string, string | null>();
  for (const include of analysis.includes) {
    const previous = includes.get(include.prefix);
    includes.set(include.prefix, previous === undefined || previous === include.path ? include.path : null);
  }
  for (const [name, path] of includes) {
    const qualifier = `${name}.`;
    const candidate = qualifier.toLowerCase();
    if (!path || (!candidate.startsWith(prefix) && !prefix.startsWith(candidate))) continue;
    const target = await definitions.includedAnalysis(source, path, directories, cancellation);
    if (cancellation.isCancellationRequested) return [];
    if (target) addSymbols(target.symbols, qualifier);
  }
  return [...items.values()];
}
