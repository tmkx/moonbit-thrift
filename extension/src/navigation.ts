import type { CancellationToken, LocationLink, Position, Range } from 'vscode-languageserver/node';
import type { TextDocument } from 'vscode-languageserver-textdocument';
import { findDefinition, findHover, queryDefinition, queryHover, type CoreReference, type CoreSymbol, type HoverContent, type ReferenceKind, type Span } from './core';
import { documentKey, documentRange, type DocumentAnalysis, type DocumentStore } from './documents';

export class Navigation {
  constructor(private readonly store: DocumentStore) {}

  private destination(source: TextDocument, path: string | null, directories: readonly string[], cancellation: CancellationToken): Promise<DocumentAnalysis | null> {
    return path === null
      ? Promise.resolve({ document: source, analysis: this.store.analyze(source) })
      : this.store.resolveInclude(source, path, directories, cancellation);
  }

  async definition(
    source: TextDocument,
    position: Position,
    directories: readonly string[],
    cancellation: CancellationToken,
  ): Promise<LocationLink[]> {
    if (cancellation.isCancellationRequested) return [];
    const version = source.version;
    const query = queryDefinition(this.store.analyze(source), source.offsetAt(position));
    if (!query) return [];
    const destination = await this.destination(source, query.path, directories, cancellation);
    if (!destination) return [];
    const target = query.path === null ? query.target : query.kind === 'include'
      ? { span: { start: 0, end: 0 }, selection: { start: 0, end: 0 } }
      : findDefinition(destination.analysis, query.name, query.kind);
    if (!target || !this.store.isCurrent(source, version, cancellation)) return [];
    return [{
      originSelectionRange: documentRange(source, query.origin),
      targetUri: destination.document.uri,
      targetRange: documentRange(destination.document, target.span),
      targetSelectionRange: documentRange(destination.document, target.selection),
    }];
  }

  async hover(
    source: TextDocument,
    position: Position,
    directories: readonly string[],
    cancellation: CancellationToken,
  ): Promise<{ content: HoverContent; range: Range } | null> {
    if (cancellation.isCancellationRequested) return null;
    const version = source.version;
    const query = queryHover(this.store.analyze(source), source.offsetAt(position));
    if (!query) return null;
    const destination = await this.destination(source, query.path, directories, cancellation);
    if (!destination) return null;
    const content = query.path === null ? query.content : findHover(destination.analysis, query.name, query.kind);
    if (!content || !this.store.isCurrent(source, version, cancellation)) return null;
    return { content, range: documentRange(source, query.origin) };
  }
}

export class ReferenceScope implements DocumentAnalysis {
  private readonly declarations = new Map<string, CoreSymbol>();
  private references?: Map<number, CoreReference>;
  readonly includes = new Map<string, Promise<ReferenceScope | undefined>>();
  directories?: Promise<string[]>;

  constructor(readonly document: TextDocument, readonly analysis: DocumentAnalysis['analysis']) {
    for (const symbol of analysis.symbols) {
      if (!symbol.reference_kind || symbol.name === '<missing>') continue;
      const key = `${symbol.reference_kind}:${symbol.name}`;
      if (!this.declarations.has(key)) this.declarations.set(key, symbol);
    }
  }

  find(kind: ReferenceKind, name: string): CoreSymbol | undefined {
    return this.declarations.get(`${kind}:${name}`);
  }

  referenceStartingAt(offset: number): CoreReference | undefined {
    this.references ??= new Map(this.analysis.references.map((ref) => [ref.span.start, ref]));
    return this.references.get(offset);
  }
}

export interface ResolvedReference {
  scope: ReferenceScope;
  symbol: CoreSymbol;
  span: Span;
}

// One operation sees the same document snapshot and include resolution throughout.
export class ReferenceResolver {
  private readonly scopes = new Map<string, ReferenceScope>();

  constructor(
    private readonly store: DocumentStore,
    private readonly directoriesFor: (uri: string) => Promise<string[]>,
    private readonly cancellation: CancellationToken,
    private readonly onCandidate?: (uri: string) => void,
  ) {}

  scope({ document, analysis }: DocumentAnalysis): ReferenceScope {
    const key = documentKey(document.uri);
    let scope = this.scopes.get(key);
    if (!scope) this.scopes.set(key, scope = new ReferenceScope(document, analysis));
    return scope;
  }

  async load(uri: string): Promise<ReferenceScope | undefined> {
    const scope = this.scopes.get(documentKey(uri));
    if (scope) return scope;
    const loaded = await this.store.load(uri);
    return loaded ? this.scope(loaded) : undefined;
  }

  include(scope: ReferenceScope, path: string): Promise<ReferenceScope | undefined> {
    let pending = scope.includes.get(path);
    if (!pending) {
      scope.directories ??= this.directoriesFor(scope.document.uri);
      pending = scope.directories.then(async (directories) => {
        const loaded = await this.store.resolveInclude(scope.document, path, directories, this.cancellation, this.onCandidate);
        return loaded ? this.scope(loaded) : undefined;
      });
      scope.includes.set(path, pending);
    }
    return pending;
  }

  async resolve(scope: ReferenceScope, ref: CoreReference): Promise<ResolvedReference | 'unresolved' | 'missing-include'> {
    const local = scope.find(ref.kind, ref.name);
    if (local) return { scope, symbol: local, span: ref.span };
    if (!ref.imported) return 'unresolved';
    const target = await this.include(scope, ref.imported.path);
    if (!target) return 'missing-include';
    const symbol = target.find(ref.kind, ref.imported.name);
    return symbol ? { scope: target, symbol, span: ref.imported.name_span } : 'unresolved';
  }
}
