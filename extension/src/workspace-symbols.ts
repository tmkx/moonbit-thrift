import { stat } from 'node:fs/promises';
import { fileURLToPath } from 'node:url';
import { CancellationTokenSource, FileChangeType, SymbolKind, SymbolTag, type CancellationToken, type DocumentSymbol, type FileEvent, type SymbolInformation, type Position, type SelectionRange } from 'vscode-languageserver/node';
import type { TextDocument } from 'vscode-languageserver-textdocument';
import { selectionFor, type Analysis, type CoreSymbol, type ReferenceKind, type Span } from './core';
import { documentKey, documentRange, physicalDocumentKey, type DocumentStore, type DocumentAnalysis } from './documents';
import { isThriftFile, isWorkspacePath, workspaceThriftFiles } from './workspace';
import { isDeprecatedResolved } from './metadata';
import type { ReferenceResolver } from './navigation';

const symbolKinds: Record<CoreSymbol['kind'], SymbolKind> = {
  include: SymbolKind.File,
  package: SymbolKind.Package,
  namespace: SymbolKind.Namespace,
  typedef: SymbolKind.TypeParameter,
  const: SymbolKind.Constant,
  enum: SymbolKind.Enum,
  'enum-member': SymbolKind.EnumMember,
  struct: SymbolKind.Struct,
  union: SymbolKind.Struct,
  exception: SymbolKind.Class,
  service: SymbolKind.Interface,
  interaction: SymbolKind.Interface,
  performs: SymbolKind.Event,
  method: SymbolKind.Method,
  field: SymbolKind.Field,
  parameter: SymbolKind.Variable,
  throw: SymbolKind.Variable,
};

async function documentSymbol(source: DocumentAnalysis, symbol: CoreSymbol, resolver: ReferenceResolver): Promise<DocumentSymbol> {
  const { document } = source;
  return {
    name: symbol.kind === 'package' ? symbol.string_value || 'package' : symbol.name,
    detail: symbol.detail,
    kind: symbolKinds[symbol.kind],
    range: documentRange(document, symbol.span),
    selectionRange: documentRange(document, symbol.selection),
    tags: await isDeprecatedResolved(source, symbol, resolver) ? [SymbolTag.Deprecated] : undefined,
    children: await Promise.all(symbol.children.map((child) => documentSymbol(source, child, resolver))),
  };
}

export async function documentSymbols(source: DocumentAnalysis, resolver: ReferenceResolver, hierarchical: boolean): Promise<DocumentSymbol[] | SymbolInformation[]> {
  const symbols = await Promise.all(source.analysis.symbols.map((symbol) => documentSymbol(source, symbol, resolver)));
  if (hierarchical) return symbols;

  const flat: SymbolInformation[] = [];
  function append(nodes: DocumentSymbol[], containerName?: string): void {
    for (const { name, kind, tags, selectionRange, children } of nodes) {
      flat.push({ name, kind, tags, containerName, location: { uri: source.document.uri, range: selectionRange } });
      if (children?.length) append(children, name);
    }
  }
  append(symbols);
  return flat;
}

export function documentSelectionRanges({ document, analysis }: DocumentAnalysis, positions: Position[]): SelectionRange[] {
  const text = document.getText();
  const spans: Span[] = [{ start: 0, end: text.length }];
  function addSymbol(symbol: CoreSymbol): void {
    spans.push(symbol.selection, symbol.span);
    for (const child of symbol.children) addSymbol(child);
  }
  for (const symbol of analysis.symbols) addSymbol(symbol);
  for (const include of [...analysis.includes, ...analysis.cpp_includes]) spans.push(include.span);
  for (const { span } of analysis.comments) spans.push(span);
  spans.push(...selectionFor(text));
  for (const literal of analysis.value_literals) {
    spans.push(literal.span);
    for (const field of literal.fields ?? []) {
      spans.push(field.span);
      if (text[field.span.start] === '"' || text[field.span.start] === "'") {
        spans.push({ start: field.span.start + 1, end: field.span.end - 1 });
      }
    }
  }
  for (const ref of analysis.references) {
    spans.push(ref.span);
    if (ref.imported) spans.push(ref.imported.prefix_span, ref.imported.name_span);
    // Qualified names may contain comments. Select each real identifier and the
    // suffix it starts, while keeping the intervening trivia in enclosing ranges.
    for (const match of text.slice(ref.span.start, ref.span.end).matchAll(/[A-Za-z_]\w*/g)) {
      const start = ref.span.start + match.index;
      if (analysis.comments.some(({ span }) => span.start <= start && start < span.end)) continue;
      spans.push({ start, end: start + match[0].length }, { start, end: ref.span.end });
    }
  }
  return positions.map((position) => {
    const offset = document.offsetAt(position);
    const candidates = spans.filter(({ start, end }) => start < end && start <= offset && offset <= end)
      .sort((a, b) => (b.end - b.start) - (a.end - a.start) || a.start - b.start);
    let result: SelectionRange | undefined;
    let outer: Span | undefined;
    for (const span of candidates) {
      if (outer && (span.start < outer.start || span.end > outer.end || (span.start === outer.start && span.end === outer.end))) continue;
      result = { range: documentRange(document, span), parent: result };
      outer = span;
    }
    return result ?? { range: { start: position, end: position } };
  });
}

function indexing(source: DocumentAnalysis): SymbolInformation[] {
  const { document, analysis } = source;
  const result: SymbolInformation[] = [];
  function add(symbol: CoreSymbol, containerName?: string): void {
    if (symbol.kind === 'include' || symbol.kind === 'package' || symbol.kind === 'namespace' || symbol.name === '<missing>') return;
    result.push({ name: symbol.name, kind: symbolKinds[symbol.kind], containerName,
      tags: symbol.deprecated ? [SymbolTag.Deprecated] : undefined,
      location: { uri: document.uri, range: documentRange(document, symbol.selection) } });
    for (const child of symbol.children) add(child, containerName ? `${containerName}.${symbol.name}` : symbol.name);
  }
  for (const symbol of analysis.symbols) add(symbol);
  return result;
}

function matches(name: string, query: string): boolean {
  let start = 0;
  for (const char of query) {
    const offset = name.indexOf(char, start);
    if (offset === -1) return false;
    start = offset + 1;
  }
  return true;
}

function referenceNames(analysis: Analysis): ReadonlySet<string> {
  const keys = new Set<string>();
  for (const ref of analysis.references) {
    for (const name of [ref.name, ref.imported?.name]) {
      if (!name) continue;
      keys.add(`${ref.kind}:${name}`);
      if (ref.kind === 'value') {
        const dot = name.lastIndexOf('.');
        if (dot >= 0) keys.add(`value:${name.slice(dot + 1)}`);
        // Qualified enum values also reference the enum type itself.
        if (!ref.value_qualifier) continue;
        for (let dot = name.indexOf('.'); dot > 0; dot = name.indexOf('.', dot + 1)) {
          keys.add(`type:${name.slice(0, dot)}`);
        }
      }
    }
  }
  for (const literal of analysis.value_literals) {
    for (const field of literal.fields ?? []) keys.add(`field:${field.name}`);
  }
  return keys;
}

type SymbolIndex = Map<string, {
  stamp: string;
  physical: string;
  symbols: SymbolInformation[];
  references: ReadonlySet<string>;
  hasIncludes: boolean;
}>;

interface WatchedIndex {
  folders: readonly string[];
  index: SymbolIndex;
  changes: Map<string, FileChangeType>;
  cancellation: CancellationTokenSource;
  scannedAt: number;
  refresh?: Promise<void>;
}

// Watchers may omit excluded directories or changes behind symlinks.
const rescanInterval = 30_000;
const scanBatchSize = 16;

function directoryPrefix(uri: string): string {
  return uri.endsWith('/') ? uri : `${uri}/`;
}

async function indexFile(index: SymbolIndex, uri: string, store: DocumentStore, cancellation: CancellationToken, force = false): Promise<void> {
  const info = await stat(fileURLToPath(uri)).catch(() => null);
  if (cancellation.isCancellationRequested) return;
  if (!info?.isFile()) {
    index.delete(uri);
    return;
  }
  const stamp = `${info.ino}:${info.size}:${info.mtimeMs}:${info.ctimeMs}`;
  if (!force && index.get(uri)?.stamp === stamp) return;
  const [loaded, physical] = await Promise.all([store.loadDisk(uri), physicalDocumentKey(uri)]);
  if (cancellation.isCancellationRequested) return;
  if (loaded) index.set(uri, {
    stamp,
    physical,
    symbols: indexing(loaded),
    references: referenceNames(loaded.analysis),
    hasIncludes: loaded.analysis.includes.length > 0,
  });
  else index.delete(uri);
}

async function scan(index: SymbolIndex, folders: readonly string[], store: DocumentStore, cancellation: CancellationToken, prefix = ''): Promise<void> {
  const files = await workspaceThriftFiles(folders, [], cancellation, true);
  if (cancellation.isCancellationRequested) return;
  const found = new Set(files);
  for (const uri of index.keys()) if (uri.startsWith(prefix) && !found.has(uri)) index.delete(uri);
  for (let i = 0; i < files.length && !cancellation.isCancellationRequested; i += scanBatchSize) {
    await Promise.all(files.slice(i, i + scanBatchSize).map((uri) => indexFile(index, uri, store, cancellation)));
  }
}

async function applyChange(index: SymbolIndex, uri: string, type: FileChangeType, store: DocumentStore, cancellation: CancellationToken): Promise<void> {
  const prefix = directoryPrefix(uri);
  if (type === FileChangeType.Deleted) {
    const physical = index.get(uri)?.physical;
    if (index.delete(uri)) {
      if (physical) for (const [alias, entry] of index) {
        if (entry.physical === physical) await indexFile(index, alias, store, cancellation);
      }
    } else {
      for (const entry of index.keys()) if (entry.startsWith(prefix)) index.delete(entry);
    }
    return;
  }
  const path = fileURLToPath(uri);
  if (type === FileChangeType.Created) {
    const info = await stat(path).catch(() => null);
    if (cancellation.isCancellationRequested) return;
    if (info?.isDirectory()) {
      index.delete(uri);
      await scan(index, [uri], store, cancellation, prefix);
      return;
    }
  }
  if (isThriftFile(path)) {
    const previous = index.get(uri)?.physical;
    await indexFile(index, uri, store, cancellation, true);
    const current = index.get(uri)?.physical;
    for (const [alias, entry] of index) {
      if (alias !== uri && (entry.physical === previous || entry.physical === current)) {
        await indexFile(index, alias, store, cancellation);
      }
    }
  }
}

async function refreshWatched(state: WatchedIndex, store: DocumentStore): Promise<void> {
  const { token } = state.cancellation;
  if (Date.now() - state.scannedAt >= rescanInterval) {
    state.changes.clear();
    await scan(state.index, state.folders, store, token);
    state.scannedAt = Date.now();
  }
  while (state.changes.size && !token.isCancellationRequested) {
    const batch = [...state.changes];
    state.changes.clear();
    for (const [uri, type] of batch) {
      if (token.isCancellationRequested) return;
      await applyChange(state.index, uri, type, store, token);
    }
  }
}

function updateWatched(state: WatchedIndex, store: DocumentStore): Promise<void> {
  // Do not cancel a shared refresh when a newer completion replaces this request.
  return state.refresh ??= refreshWatched(state, store).finally(() => { state.refresh = undefined; });
}

export class WorkspaceSymbols {
  private readonly index: SymbolIndex = new Map();
  private readonly mappedIndexes = new Map<string, SymbolIndex>();
  private watched?: WatchedIndex;

  hasDescendant(uri: string): boolean {
    const prefix = directoryPrefix(documentKey(uri));
    for (const index of [this.watched?.index, this.index]) {
      if (!index) continue;
      for (const file of index.keys()) if (file.startsWith(prefix)) return true;
    }
    return false;
  }

  watch(folders?: readonly string[]): void {
    this.watched?.cancellation.cancel();
    this.watched?.cancellation.dispose();
    this.watched = folders ? {
      folders, index: new Map(), changes: new Map(), cancellation: new CancellationTokenSource(), scannedAt: 0,
    } : undefined;
  }

  changed(changes: readonly FileEvent[]): void {
    const state = this.watched;
    if (!state) return;
    if (!state.refresh && Date.now() - state.scannedAt >= rescanInterval) {
      state.changes.clear();
      return; // The next search will scan the workspace anyway.
    }
    for (const { uri, type } of changes) {
      if (!uri.startsWith('file:')) continue;
      const path = fileURLToPath(uri);
      if ((type === FileChangeType.Changed && !isThriftFile(path)) || !isWorkspacePath(path, state.folders)) continue;
      const key = documentKey(uri);
      if (type === FileChangeType.Changed && state.changes.get(key) === FileChangeType.Created) continue;
      state.changes.delete(key);
      state.changes.set(key, type);
    }
  }

  async referenceFiles(kind: ReferenceKind | 'field', name: string, store: DocumentStore, cancellation: CancellationToken): Promise<string[] | undefined> {
    const watched = this.watched;
    if (!watched) return;
    if (cancellation.isCancellationRequested) return [];
    await updateWatched(watched, store);
    if (cancellation.isCancellationRequested) return [];
    if (watched !== this.watched) return;

    const key = `${kind}:${name}`;
    const candidates: string[] = [];
    // Include sources seed traversal into files that the workspace index cannot see.
    for (const [uri, entry] of watched.index) if (entry.hasIncludes || entry.references.has(key)) candidates.push(uri);
    return candidates.sort();
  }

  async includeFiles(store: DocumentStore, cancellation: CancellationToken): Promise<string[] | undefined> {
    const watched = this.watched;
    if (!watched) return;
    if (cancellation.isCancellationRequested) return [];
    await updateWatched(watched, store);
    if (cancellation.isCancellationRequested) return [];
    if (watched !== this.watched) return;

    // A file symlink can give the same destination a different basename.
    const candidates: string[] = [];
    for (const [candidate, entry] of watched.index) if (entry.hasIncludes) candidates.push(candidate);
    return candidates.sort();
  }

  async find(
    query: string | ReadonlySet<string>,
    folders: readonly string[],
    opened: Iterable<string>,
    store: DocumentStore,
    cancellation: CancellationToken,
    { resolver, prefix = false, extraMatches }: {
      resolver?: ReferenceResolver; prefix?: boolean; extraMatches?: (symbol: SymbolInformation) => boolean;
    } = {},
  ): Promise<SymbolInformation[]> {
    const watched = this.watched;
    const indexes: SymbolIndex[] = [];
    const mapped = typeof query !== 'string';
    if (watched && (!mapped || folders.some((uri) => isWorkspacePath(fileURLToPath(uri), watched.folders)))) {
      await updateWatched(watched, store);
      indexes.push(watched.index);
    }
    if (mapped) {
      for (const folder of folders) {
        if (cancellation.isCancellationRequested) return [];
        if (watched && isWorkspacePath(fileURLToPath(folder), watched.folders)) continue;
        let index = this.mappedIndexes.get(folder);
        if (!index) this.mappedIndexes.set(folder, index = new Map());
        // The workspace watcher does not cover external directories. Refresh
        // their inventory on demand and reuse entries with unchanged stamps.
        await scan(index, [folder], store, cancellation);
        indexes.push(index);
      }
    } else {
      if (!watched) {
        await scan(this.index, folders, store, cancellation);
        indexes.push(this.index);
      }
    }
    if (cancellation.isCancellationRequested || watched !== this.watched) return [];

    const open = new Map<string, { physical: string; symbols: SymbolInformation[] }>();
    const openPaths = new Set<string>();
    const inScope = (uri: string) => !mapped || (uri.startsWith('file:') && isWorkspacePath(fileURLToPath(uri), folders));
    for (const uri of opened) {
      const loaded = store.loadOpen(uri);
      if (!loaded) continue;
      const physical = await physicalDocumentKey(uri);
      openPaths.add(physical);
      if (inScope(uri)) open.set(documentKey(uri), { physical, symbols: indexing(loaded) });
    }
    const result: SymbolInformation[] = [];
    const needle = typeof query === 'string' ? query.trim().toLowerCase() : '';
    const dot = needle.lastIndexOf('.');
    const views = new Map<string, string[]>();
    const add = async (uri: string, physical: string, symbols: SymbolInformation[]) => {
      const matching = symbols.filter((symbol) => typeof query !== 'string' ? query.has(symbol.name) || extraMatches?.(symbol)
        : prefix ? symbol.name.toLowerCase().startsWith(needle)
        : dot >= 0 && symbol.containerName
        ? matches(symbol.containerName.toLowerCase(), needle.slice(0, dot)) && matches(symbol.name.toLowerCase(), needle.slice(dot + 1))
        : matches(symbol.name.toLowerCase(), needle));
      if (!matching.length) return;
      if (!prefix && resolver) {
        const peers = views.get(physical) ?? [];
        if (peers.length) {
          const scope = await resolver.load(uri);
          if (scope) for (const peer of peers) {
            const candidate = await resolver.load(peer);
            if (candidate && await resolver.sameScope(scope, candidate)) return;
          }
        }
        peers.push(uri);
        views.set(physical, peers);
      }
      for (const symbol of matching) result.push({ ...symbol });
    };
    for (const [uri, { physical, symbols }] of open) await add(uri, physical, symbols);
    const seen = new Set(open.keys());
    for (const index of indexes) {
      for (const [uri, { physical, symbols }] of index) {
        if (cancellation.isCancellationRequested) return [];
        if (seen.has(uri) || !inScope(uri)) continue;
        seen.add(uri);
        const view = openPaths.has(physical) ? await store.load(uri) : undefined;
        await add(uri, physical, view ? indexing(view) : symbols);
      }
    }
    result.sort((a, b) => a.name.localeCompare(b.name) || a.location.uri.localeCompare(b.location.uri));
    if (resolver) await Promise.all(result.map(async (information) => {
      if (cancellation.isCancellationRequested || information.tags?.includes(SymbolTag.Deprecated)) return;
      const target = await resolver.load(information.location.uri);
      if (!target) return;
      const offset = target.document.offsetAt(information.location.range.start);
      const find = (symbols: readonly CoreSymbol[]): CoreSymbol | undefined => {
        for (const symbol of symbols) {
          if (symbol.selection.start === offset) return symbol;
          const child = find(symbol.children);
          if (child) return child;
        }
      };
      const symbol = find(target.analysis.symbols);
      if (symbol && await isDeprecatedResolved(target, symbol, resolver)) information.tags = [SymbolTag.Deprecated];
    }));
    return result;
  }

  clear(): void {
    this.watch();
    this.index.clear();
    this.mappedIndexes.clear();
  }
}
