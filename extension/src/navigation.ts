import type { CancellationToken, LocationLink, Position, Range } from 'vscode-languageserver/node';
import type { TextDocument } from 'vscode-languageserver-textdocument';
import { findDefinition, findHover, queryDefinition, queryHover, type CoreReference, type CoreSymbol, type HoverContent, type ReferenceKind, type Span, type ValueContext, type ValueLiteral, type ValueType } from './core';
import { documentKey, documentRange, type DocumentAnalysis, type DocumentStore } from './documents';

function contains(span: Span, offset: number): boolean {
  return span.start < span.end && span.start <= offset && offset <= span.end;
}

export function fieldKeyAt(literals: ValueLiteral[], offset: number) {
  for (const literal of literals) {
    if (!contains(literal.span, offset)) continue;
    const key = literal.fields?.find((field) => contains(field.span, offset));
    if (key) return { key, context: literal.context };
  }
}

export function fieldKeyNameSpan(document: TextDocument, span: Span): Span {
  const quote = document.getText()[span.start];
  return quote === '"' || quote === "'" ? { start: span.start + 1, end: span.end - 1 } : span;
}

interface ValueTarget {
  document: TextDocument;
  origin: Span;
  span: Span;
  selection: Span;
  symbol?: CoreSymbol;
}

const fileStart = { start: 0, end: 0 };

export class Navigation {
  constructor(
    private readonly store: DocumentStore,
    private readonly configuredDirectories: (uri: string) => Promise<readonly string[]>,
  ) {}

  private async valueAt(
    source: TextDocument, offset: number, directories: readonly string[], cancellation: CancellationToken, splitPrefix: boolean,
  ): Promise<ValueTarget | null | undefined> {
    const analysis = this.store.analyze(source);
    const fieldKey = fieldKeyAt(analysis.value_literals, offset);
    const ref = analysis.references.find((item) => item.kind === 'value' && contains(item.span, offset));
    if (!fieldKey && !ref) return undefined;
    const resolver = new ReferenceResolver(this.store, (uri) => uri === source.uri ? Promise.resolve(directories) : this.configuredDirectories(uri), cancellation);
    const scope = resolver.scope({ document: source, analysis });
    if (fieldKey) {
      const record = await resolver.recordFor(scope, fieldKey.context);
      if (record) {
        const { key } = fieldKey;
        const symbol = record.symbol.children.find((field) => field.name === key.name);
        if (!symbol) return null;
        return { document: record.scope.document, origin: fieldKeyNameSpan(source, key.span), span: symbol.span, selection: symbol.selection, symbol };
      }
    }
    if (!ref) return undefined;
    const target = await resolver.resolve(scope, ref);
    const imported = ref.imported;
    if (splitPrefix && imported && (typeof target === 'string' || target.span === imported.name_span)) {
      if (contains(imported.prefix_span, offset)) {
        const included = await resolver.include(scope, imported.path);
        return included ? { document: included.document, origin: imported.prefix_span, span: fileStart, selection: fileStart } : null;
      }
      if (!contains(imported.name_span, offset)) return null;
    }
    if (typeof target === 'string') return null;
    const { symbol } = target;
    let origin = ref.span;
    if (splitPrefix && symbol.kind === 'enum-member') {
      const qualifier = enumQualifier(ref, target, enumOwner(target));
      if (qualifier && contains(qualifier.span, offset)) {
        const { symbol } = qualifier;
        return { document: qualifier.scope.document, origin: qualifier.span, span: symbol.span, selection: symbol.selection, symbol };
      }
      origin = enumMemberSpan(ref, symbol);
      if (!contains(origin, offset)) return null;
    } else if (splitPrefix) {
      origin = target.span;
    }
    return { document: target.scope.document, origin, span: symbol.span, selection: symbol.selection, symbol };
  }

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
    const offset = source.offsetAt(position);
    const value = await this.valueAt(source, offset, directories, cancellation, true);
    if (value !== undefined) {
      if (!value || !this.store.isCurrent(source, version, cancellation)) return [];
      return [{ originSelectionRange: documentRange(source, value.origin), targetUri: value.document.uri,
        targetRange: documentRange(value.document, value.span), targetSelectionRange: documentRange(value.document, value.selection) }];
    }
    const query = queryDefinition(this.store.analyze(source), offset);
    if (!query) return [];
    const destination = await this.destination(source, query.path, directories, cancellation);
    if (!destination) return [];
    const target = query.path === null ? query.target : query.kind === 'include'
      ? { span: fileStart, selection: fileStart }
      : findDefinition(destination.analysis, query.name, query.kind);
    if (!target || !this.store.isCurrent(source, version, cancellation)) return [];
    return [{
      originSelectionRange: documentRange(source, query.origin),
      targetUri: destination.document.uri,
      targetRange: documentRange(destination.document, target.span),
      targetSelectionRange: documentRange(destination.document, target.selection),
    }];
  }

  async typeDefinition(source: TextDocument, position: Position, cancellation: CancellationToken): Promise<LocationLink[]> {
    if (cancellation.isCancellationRequested) return [];
    const version = source.version;
    const offset = source.offsetAt(position);
    const analysis = this.store.analyze(source);
    const resolver = new ReferenceResolver(this.store, this.configuredDirectories, cancellation);
    const scope = resolver.scope({ document: source, analysis });
    const reference = analysis.references.find((ref) => ref.kind === 'type' && contains(ref.span, offset));
    let target: ResolvedReference;
    if (reference) {
      const resolved = await resolver.resolve(scope, reference);
      if (typeof resolved === 'string' || !contains(resolved.span, offset)) return [];
      target = resolved;
    } else {
      const symbol = analysis.symbols.find((item) => item.reference_kind === 'type' && contains(item.selection, offset));
      if (!symbol) return [];
      target = { scope, symbol, span: symbol.selection };
    }
    const underlying = await resolver.underlyingDeclaration(target);
    if (typeof underlying === 'string' || !this.store.isCurrent(source, version, cancellation)) return [];
    const { document } = underlying.scope;
    return [{
      originSelectionRange: documentRange(source, target.span),
      targetUri: document.uri,
      targetRange: documentRange(document, underlying.symbol.span),
      targetSelectionRange: documentRange(document, underlying.symbol.selection),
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
    const offset = source.offsetAt(position);
    const value = await this.valueAt(source, offset, directories, cancellation, false);
    if (value !== undefined) {
      if (!value?.symbol || !this.store.isCurrent(source, version, cancellation)) return null;
      const { symbol } = value;
      const signature = symbol.kind === 'const' ? `const ${symbol.detail} ${symbol.name}`
        : symbol.kind === 'field' ? `${symbol.detail} ${symbol.name}` : symbol.name;
      return { content: { signature, documentation: symbol.documentation }, range: documentRange(source, value.origin) };
    }
    const query = queryHover(this.store.analyze(source), offset);
    if (!query) return null;
    const destination = await this.destination(source, query.path, directories, cancellation);
    if (!destination) return null;
    const content = query.path === null ? query.content : findHover(destination.analysis, query.name, query.kind);
    if (!content || !this.store.isCurrent(source, version, cancellation)) return null;
    return { content, range: documentRange(source, query.origin) };
  }
}

export function* referenceEntries(symbols: CoreSymbol[]): Iterable<{ kind: ReferenceKind; name: string; symbol: CoreSymbol }> {
  for (const symbol of symbols) {
    if (symbol.name === '<missing>') continue;
    if (symbol.reference_kind) yield { kind: symbol.reference_kind, name: symbol.name, symbol };
    if (symbol.kind === 'enum' && symbol.detail !== 'senum') {
      for (const member of symbol.children) yield { kind: 'value', name: `${symbol.name}.${member.name}`, symbol: member };
    }
  }
}

type IncludeEntry = DocumentAnalysis['analysis']['includes'][number];

export class ReferenceScope implements DocumentAnalysis {
  private readonly declarations = new Map<string, CoreSymbol>();
  private references?: Map<number, CoreReference>;
  private typeReferences?: Map<string, CoreReference>;
  private includeGroups?: ReadonlyMap<string, ReadonlyMap<string, IncludeEntry>>;
  readonly includes = new Map<string, Promise<ReferenceScope | undefined>>();
  directories?: Promise<readonly string[]>;

  constructor(readonly document: TextDocument, readonly analysis: DocumentAnalysis['analysis']) {
    for (const { kind, name, symbol } of referenceEntries(analysis.symbols)) {
      const key = `${kind}:${name}`;
      if (!this.declarations.has(key)) this.declarations.set(key, symbol);
    }
  }

  find(kind: ReferenceKind, name: string): CoreSymbol | undefined {
    return this.declarations.get(`${kind}:${name}`);
  }

  get includesByPrefix(): ReadonlyMap<string, ReadonlyMap<string, IncludeEntry>> {
    if (!this.includeGroups) {
      const groups = new Map<string, Map<string, IncludeEntry>>();
      for (const entry of this.analysis.includes) {
        let paths = groups.get(entry.prefix);
        if (!paths) groups.set(entry.prefix, paths = new Map());
        if (!paths.has(entry.path)) paths.set(entry.path, entry);
      }
      this.includeGroups = groups;
    }
    return this.includeGroups;
  }

  hasAmbiguousInclude(name: string): boolean {
    // Match the longest declared prefix, just like the core's import resolution.
    for (let dot = name.lastIndexOf('.'); dot > 0; dot = name.lastIndexOf('.', dot - 1)) {
      const paths = this.includesByPrefix.get(name.slice(0, dot));
      if (paths) return paths.size > 1;
    }
    return false;
  }

  typeReference(name: string): CoreReference | undefined {
    this.typeReferences ??= new Map(this.analysis.references.filter((ref) => ref.kind === 'type').map((ref) => [ref.name, ref]));
    return this.typeReferences.get(name);
  }

  serviceParent(symbol: CoreSymbol): CoreReference | undefined {
    if (symbol.kind !== 'service' || !symbol.type_span) return;
    const parent = this.referenceStartingAt(symbol.type_span.start);
    return parent?.kind === 'service' ? parent : undefined;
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

export function isRecord(symbol: CoreSymbol | undefined): symbol is CoreSymbol & { kind: 'struct' | 'union' | 'exception' } {
  return symbol?.kind === 'struct' || symbol?.kind === 'union' || symbol?.kind === 'exception';
}

export function enumOwner(member: ResolvedReference): CoreSymbol | undefined {
  return member.scope.analysis.symbols.find((symbol) => symbol.kind === 'enum' && symbol.detail !== 'senum' && symbol.children.includes(member.symbol));
}

export function enumQualifier(ref: CoreReference, member: ResolvedReference, owner: CoreSymbol | undefined): ResolvedReference | undefined {
  if (!owner || !ref.value_qualifier) return;
  return { scope: member.scope, symbol: owner, span: { start: member.span.start, end: ref.value_qualifier.end } };
}

export function enumMemberSpan(ref: CoreReference, symbol: CoreSymbol): Span {
  return { start: ref.span.end - symbol.name.length, end: ref.span.end };
}

interface ScopedType {
  scope: ReferenceScope;
  type: ValueType;
  declaration?: ResolvedReference;
}

const builtinTypes = new Set(['bool', 'byte', 'i8', 'i16', 'i32', 'i64', 'double', 'string', 'binary', 'uuid', 'slist']);

// One operation sees the same document snapshot and include resolution throughout.
export class ReferenceResolver {
  private readonly scopes = new Map<string, ReferenceScope>();

  constructor(
    private readonly store: DocumentStore,
    private readonly directoriesFor: (uri: string) => Promise<readonly string[]>,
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

  includePathsFor(scope: ReferenceScope, uri = scope.document.uri): Promise<readonly string[]> {
    return uri === scope.document.uri ? (scope.directories ??= this.directoriesFor(uri)) : this.directoriesFor(uri);
  }

  include(scope: ReferenceScope, path: string): Promise<ReferenceScope | undefined> {
    let pending = scope.includes.get(path);
    if (!pending) {
      pending = this.includePathsFor(scope).then(async (directories) => {
        const loaded = await this.store.resolveInclude(scope.document, path, directories, this.cancellation, this.onCandidate);
        return loaded ? this.scope(loaded) : undefined;
      });
      scope.includes.set(path, pending);
    }
    return pending;
  }

  private async resolveType(scope: ReferenceScope, type: ValueType): Promise<ScopedType | undefined> {
    const seen = new Set<CoreSymbol>();
    while (!this.cancellation.isCancellationRequested) {
      if (type.args.length || builtinTypes.has(type.name)) return { scope, type };
      const ref = scope.typeReference(type.name);
      if (!ref) return;
      const target = await this.resolve(scope, ref);
      if (typeof target === 'string') return;
      const { symbol } = target;
      if (symbol.kind !== 'typedef') return { scope: target.scope, type, declaration: target };
      if (!symbol.declared_type || seen.has(symbol)) return;
      seen.add(symbol);
      scope = target.scope;
      type = symbol.declared_type;
    }
  }

  async underlyingDeclaration(target: ResolvedReference): Promise<ResolvedReference | 'builtin' | 'unverified'> {
    const { scope, symbol } = target;
    if (symbol.kind !== 'typedef') return target;
    if (!symbol.declared_type) return 'unverified';
    const found = await this.resolveType(scope, symbol.declared_type);
    return found ? found.declaration ?? 'builtin' : 'unverified';
  }

  async underlyingType(scope: ReferenceScope, ref: CoreReference | undefined): Promise<ResolvedReference | 'builtin' | 'unverified'> {
    if (!ref) return 'builtin';
    if (ref.kind !== 'type') return 'unverified';
    const target = await this.resolve(scope, ref);
    return typeof target === 'string' ? 'unverified' : this.underlyingDeclaration(target);
  }

  async expectedType(scope: ReferenceScope, context: ValueContext | null | undefined): Promise<ScopedType | undefined> {
    if (!context) return;
    let found = await this.resolveType(scope, context.root);
    if (!found || (context.annotation && !isRecord(found.declaration?.symbol))) return;
    for (const step of context.path) {
      const { name, args } = found.type;
      const record = found.declaration?.symbol;
      let inner: ValueType | null | undefined;
      if (step === 'item' && (name === 'list' || name === 'set')) {
        inner = args[0];
      } else if (name === 'map' && step !== 'item') {
        inner = args[step === 'key' ? 0 : 1];
      } else if (step.startsWith('field:') && isRecord(record)) {
        const fieldName = step.slice('field:'.length);
        inner = record.children.find((field) => field.name === fieldName)?.declared_type;
      }
      if (!inner) return;
      found = await this.resolveType(found.scope, inner);
      if (!found) return;
    }
    return found;
  }

  async recordFor(scope: ReferenceScope, context: ValueContext): Promise<ResolvedReference | undefined> {
    const record = (await this.expectedType(scope, context))?.declaration;
    return isRecord(record?.symbol) ? record : undefined;
  }

  async resolve(scope: ReferenceScope, ref: CoreReference): Promise<ResolvedReference | 'unresolved' | 'missing-include' | 'ambiguous-include' | 'unverified'> {
    let unresolved: 'unresolved' | 'unverified' = 'unresolved';
    if (ref.kind === 'value') {
      const mapKey = ref.value_context?.path.includes('key');
      if (mapKey || !ref.name.includes('.')) {
        const expected = await this.expectedType(scope, ref.value_context);
        if (!expected && mapKey) return 'unverified';
        if (!expected) unresolved = 'unverified';
        const enum_ = expected?.declaration;
        if (enum_?.symbol.kind === 'enum' && enum_.symbol.detail !== 'senum') {
          const member = enum_.scope.find('value', `${enum_.symbol.name}.${ref.name}`);
          if (member) return { scope: enum_.scope, symbol: member, span: ref.span };
        }
      }
    }
    const local = scope.find(ref.kind, ref.name);
    if (local) return { scope, symbol: local, span: ref.span };
    if (!ref.imported) return scope.hasAmbiguousInclude(ref.name) ? 'ambiguous-include' : unresolved;
    const target = await this.include(scope, ref.imported.path);
    if (!target) return 'missing-include';
    const symbol = target.find(ref.kind, ref.imported.name);
    return symbol ? { scope: target, symbol, span: ref.imported.name_span } : 'unresolved';
  }
}
