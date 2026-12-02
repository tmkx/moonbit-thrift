import { readdir, stat } from 'node:fs/promises';
import { basename, dirname, isAbsolute, relative, resolve, sep } from 'node:path';
import { fileURLToPath } from 'node:url';
import { CompletionItemKind, SymbolKind, type CancellationToken, type CompletionItem } from 'vscode-languageserver/node';
import type { TextDocument } from 'vscode-languageserver-textdocument';
import type { CompletionQuery, CoreSymbol } from './core';
import { documentKey, documentRange, includeEdit, includePrefix, type DocumentAnalysis, type DocumentStore } from './documents';
import { isRecord, referenceEntries, type ReferenceResolver } from './navigation';
import type { WorkspaceSymbols } from './workspace-symbols';

const symbolKinds: Partial<Record<CoreSymbol['kind'], CompletionItemKind>> = {
  typedef: CompletionItemKind.TypeParameter,
  enum: CompletionItemKind.Enum,
  const: CompletionItemKind.Constant,
  'enum-member': CompletionItemKind.EnumMember,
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
  const range = documentRange(source, query.span);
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
  source: DocumentAnalysis,
  offset: number,
  query: CompletionQuery,
  resolver: ReferenceResolver,
  directories: readonly string[],
  cancellation: CancellationToken,
): Promise<CompletionItem[]> {
  const { document, analysis } = source;
  if (query.kind === 'include') return includePaths(document, offset, query, directories, cancellation);
  const range = documentRange(document, query.span);
  const prefix = query.prefix.toLowerCase();
  const scope = resolver.scope(source);
  if (query.kind === 'map-key' && query.value_context) {
    const { path, annotation } = query.value_context;
    const parent = await resolver.expectedType(scope, { ...query.value_context, path: path.slice(0, -1) });
    const record = parent?.declaration?.symbol;
    if (isRecord(record)) {
      const rest = document.getText().slice(query.span.end);
      const annotationKey = annotation && (path.length === 1 || /^\s*=/.test(rest));
      if (annotationKey && query.quote) return [];
      const used = new Set(query.used_fields);
      return record.children.filter((field) => field.name !== '<missing>' && !used.has(field.name) && field.name.toLowerCase().startsWith(prefix)).map((field) => ({
        label: field.name,
        kind: CompletionItemKind.Field,
        detail: field.detail,
        documentation: field.documentation || undefined,
        textEdit: { range, newText: annotationKey
          ? field.name + (/^\s*=/.test(rest) ? '' : ' = ')
          : query.quote
            ? field.name + (rest.startsWith(query.quote) ? '' : `${query.quote}: `)
            : JSON.stringify(field.name) + (/^\s*:/.test(rest) ? '' : ': ') },
      }));
    }
    if (query.quote) return [];
  }
  const queryKind = query.kind === 'map-key' ? 'value' : query.kind;
  const items = new Map<string, CompletionItem>();
  function add(label: string, kind: CompletionItemKind, documentation?: string): void {
    if (!label.toLowerCase().startsWith(prefix) || items.has(label)) return;
    items.set(label, { label, kind, documentation, textEdit: { range, newText: label } });
  }
  for (const keyword of query.keywords) add(keyword, CompletionItemKind.Keyword);
  if (queryKind === 'keyword') return [...items.values()];

  function addSymbols(symbols: CoreSymbol[], qualifier = ''): void {
    for (const entry of referenceEntries(symbols)) {
      const kind = symbolKinds[entry.symbol.kind];
      if (kind === undefined || entry.kind !== queryKind || (!qualifier && entry.name === query.exclude)) continue;
      add(qualifier + entry.name, kind, entry.symbol.documentation || undefined);
    }
  }
  if (queryKind === 'value' && (!prefix.includes('.') || query.value_context?.path.includes('key'))) {
    const expected = await resolver.expectedType(scope, query.value_context);
    if (!expected && query.value_context?.path.includes('key')) return [];
    const symbol = expected?.declaration?.symbol;
    if (!prefix.includes('.') && symbol?.kind === 'enum' && symbol.detail !== 'senum') {
      for (const member of symbol.children) add(member.name, CompletionItemKind.EnumMember, member.documentation || undefined);
    }
  }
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
    const target = await resolver.include(scope, path);
    if (cancellation.isCancellationRequested) return [];
    if (target) addSymbols(target.analysis.symbols, qualifier);
  }
  return [...items.values()];
}

const importable = new Map<SymbolKind, CompletionItemKind>([
  [SymbolKind.Struct, CompletionItemKind.Struct], [SymbolKind.Enum, CompletionItemKind.Enum],
  [SymbolKind.Class, CompletionItemKind.Class], [SymbolKind.TypeParameter, CompletionItemKind.TypeParameter],
  [SymbolKind.Interface, CompletionItemKind.Interface],
]);

export async function completeImports(
  source: DocumentAnalysis,
  query: CompletionQuery,
  workspace: WorkspaceSymbols,
  folders: readonly string[],
  opened: Iterable<string>,
  store: DocumentStore,
  cancellation: CancellationToken,
): Promise<CompletionItem[]> {
  const { document, analysis } = source;
  if ((query.kind !== 'type' && query.kind !== 'service') || !document.uri.startsWith('file:') || query.prefix.length < 2) return [];
  const prefix = query.prefix.toLowerCase();
  const dot = prefix.lastIndexOf('.');
  const needle = prefix.slice(dot + 1);
  const symbols = await workspace.find(needle, folders, opened, store, cancellation);
  const range = documentRange(document, query.span);
  const from = dirname(fileURLToPath(document.uri));
  const candidates: CompletionItem[] = [];
  const seen = new Set<string>();
  for (const symbol of symbols) {
    if (cancellation.isCancellationRequested) return [];
    const kind = importable.get(symbol.kind);
    const uri = symbol.location.uri;
    if (kind === undefined || (query.kind === 'service') !== (symbol.kind === SymbolKind.Interface) || !uri.startsWith('file:') ||
        documentKey(uri) === documentKey(document.uri) || !symbol.name.toLowerCase().startsWith(needle)) continue;
    const path = fileURLToPath(uri);
    const alias = basename(path, '.thrift');
    if (!includePrefix.test(alias) || analysis.includes.some(({ prefix }) => prefix === alias || prefix.startsWith(`${alias}.`) || alias.startsWith(`${prefix}.`))) continue;
    const label = `${alias}.${symbol.name}`;
    if (dot >= 0 && !label.toLowerCase().startsWith(prefix)) continue;
    if (analysis.symbols.some((item) => item.reference_kind === query.kind && item.name === label)) continue;
    const include = relative(from, path).split(sep).join('/');
    const key = `${include}:${label}`;
    if (seen.has(key)) continue;
    const includeChange = includeEdit(source, include);
    if (document.offsetAt(includeChange.range.start) >= query.span.start) continue;
    seen.add(key);
    candidates.push({
      label, kind, detail: `Add include "${include}"`, filterText: dot < 0 ? symbol.name : label,
      sortText: `~${symbol.name}:${include}`, textEdit: { range, newText: label }, additionalTextEdits: [includeChange],
    });
    if (candidates.length === 40) break;
  }
  return candidates;
}
