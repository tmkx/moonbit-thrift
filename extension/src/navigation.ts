import { realpath } from 'node:fs/promises';
import { basename, dirname, isAbsolute, relative, sep } from 'node:path';
import { fileURLToPath } from 'node:url';
import type { CancellationToken, LocationLink, Position, Range, TextEdit } from 'vscode-languageserver/node';
import type { TextDocument } from 'vscode-languageserver-textdocument';
import { findDefinition, findHover, isDeclarationName, queryDefinition, queryHover, type CoreReference, type CoreSymbol, type HoverContent, type ReferenceKind, type Span, type ValueContext, type ValueLiteral, type ValueType } from './core';
import { documentKey, documentRange, includeCandidateUris, includeEdit, includeFilePrefix, includePrefix, includePrefixesOverlap, isCommentAt, physicalDocumentKey, type DocumentAnalysis, type DocumentStore } from './documents';

function contains(span: Span, offset: number): boolean {
  return span.start < span.end && span.start <= offset && offset <= span.end;
}

function symbolAt(symbols: CoreSymbol[], offset: number): CoreSymbol | undefined {
  for (const symbol of symbols) {
    if (contains(symbol.selection, offset)) return symbol;
    if (contains(symbol.span, offset)) {
      const child = symbolAt(symbol.children, offset);
      if (child) return child;
    }
  }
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

export function fieldKeyReplacement(
  document: TextDocument, key: { span: Span; assignment?: boolean }, name: string, quoteBare = !isDeclarationName(name),
) {
  const span = fieldKeyNameSpan(document, key.span);
  const text = !key.assignment && span === key.span && quoteBare ? JSON.stringify(name) : name;
  return { span, text };
}

interface ReferenceTarget {
  document: TextDocument;
  origin: Span;
  span: Span;
  selection: Span;
  symbol?: CoreSymbol;
  hover?: HoverContent;
}

const fileStart = { start: 0, end: 0 };

export class Navigation {
  constructor(
    private readonly store: DocumentStore,
    private readonly configuredDirectories: (uri: string) => Promise<readonly string[]>,
  ) {}

  private async referenceAt(
    source: TextDocument, offset: number, directories: readonly string[], cancellation: CancellationToken, splitPrefix: boolean,
  ): Promise<ReferenceTarget | null | undefined> {
    const analysis = this.store.analyze(source);
    if (isCommentAt(analysis, offset)) return null;
    const fieldKey = fieldKeyAt(analysis.value_literals, offset);
    // The core handles ordinary type queries, but cannot compare include destinations on disk.
    const ref = analysis.references.find((item) => (item.kind === 'value' || item.imported?.ambiguous) && contains(item.span, offset));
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
        const included = await resolver.importedScope(scope, ref);
        return typeof included !== 'string' ? { document: included.document, origin: imported.prefix_span, span: fileStart, selection: fileStart } : null;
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
    const hover = ref.kind === 'value' ? undefined : findHover(target.scope.analysis, symbol.name, ref.kind) ?? undefined;
    return { document: target.scope.document, origin, span: symbol.span, selection: symbol.selection, symbol, hover };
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
    const value = await this.referenceAt(source, offset, directories, cancellation, true);
    if (value !== undefined) {
      if (!value || !this.store.isCurrent(source, version, cancellation)) return [];
      const targetUri = (value.symbol ? this.store.editorDocument(value.document) : value.document).uri;
      return [{ originSelectionRange: documentRange(source, value.origin), targetUri,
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
      targetUri: (query.kind === 'include' ? destination.document : this.store.editorDocument(destination.document)).uri,
      targetRange: documentRange(destination.document, target.span),
      targetSelectionRange: documentRange(destination.document, target.selection),
    }];
  }

  async typeDefinition(source: TextDocument, position: Position, cancellation: CancellationToken): Promise<LocationLink[]> {
    if (cancellation.isCancellationRequested) return [];
    const version = source.version;
    const offset = source.offsetAt(position);
    const analysis = this.store.analyze(source);
    if (isCommentAt(analysis, offset)) return [];
    const resolver = new ReferenceResolver(this.store, this.configuredDirectories, cancellation);
    const scope = resolver.scope({ document: source, analysis });
    const reference = analysis.references.find((ref) => ref.kind === 'type' && contains(ref.span, offset));
    let origin: Span;
    let target: ResolvedReference | 'builtin' | 'unverified' | undefined;
    if (reference) {
      const resolved = await resolver.resolve(scope, reference);
      if (typeof resolved === 'string' || !contains(resolved.span, offset)) return [];
      origin = resolved.span;
      target = await resolver.underlyingDeclaration(resolved);
    } else {
      const fieldKey = fieldKeyAt(analysis.value_literals, offset);
      const record = fieldKey && await resolver.recordFor(scope, fieldKey.context);
      if (fieldKey && record) {
        const field = record.symbol.children.find(({ name }) => name === fieldKey.key.name);
        if (!field) return [];
        origin = fieldKeyNameSpan(source, fieldKey.key.span);
        target = (await resolver.declaredType(record.scope, field))?.declaration;
      } else {
        const valueReference = analysis.references.find((ref) => ref.kind === 'value' && contains(ref.span, offset));
        if (valueReference) {
          const value = await resolver.resolve(scope, valueReference);
          const imported = valueReference.imported;
          if (imported && (typeof value === 'string' || value.span === imported.name_span) && contains(imported.prefix_span, offset)) {
            const included = await resolver.importedScope(scope, valueReference);
            if (typeof included === 'string' || !this.store.isCurrent(source, version, cancellation)) return [];
            return [{ originSelectionRange: documentRange(source, imported.prefix_span), targetUri: included.document.uri,
              targetRange: documentRange(included.document, fileStart), targetSelectionRange: documentRange(included.document, fileStart) }];
          }
          if (typeof value === 'string') return [];
          const owner = enumOwner(value);
          if (owner) {
            const qualifier = enumQualifier(valueReference, value, owner);
            origin = qualifier && contains(qualifier.span, offset) ? qualifier.span : enumMemberSpan(valueReference, value.symbol);
            if (!contains(origin, offset)) return [];
            target = { scope: value.scope, symbol: owner, span: owner.selection };
          } else {
            if (value.symbol.kind !== 'const' || !contains(value.span, offset)) return [];
            origin = value.span;
            target = (await resolver.declaredType(value.scope, value.symbol))?.declaration;
          }
        } else {
          const symbol = symbolAt(analysis.symbols, offset);
          if (!symbol) return [];
          origin = symbol.selection;
          if (symbol.reference_kind === 'type') {
            target = await resolver.underlyingDeclaration({ scope, symbol, span: origin });
          } else if (symbol.kind === 'enum-member') {
            const owner = enumOwner({ scope, symbol, span: origin });
            if (owner) target = { scope, symbol: owner, span: owner.selection };
          } else if (symbol.kind === 'field' || symbol.kind === 'parameter' || symbol.kind === 'throw' || symbol.kind === 'const' || symbol.kind === 'method') {
            target = (await resolver.declaredType(scope, symbol))?.declaration;
          }
        }
      }
    }
    if (!target || typeof target === 'string' || !this.store.isCurrent(source, version, cancellation)) return [];
    const { document } = target.scope;
    return [{
      originSelectionRange: documentRange(source, origin),
      targetUri: this.store.editorDocument(document).uri,
      targetRange: documentRange(document, target.symbol.span),
      targetSelectionRange: documentRange(document, target.symbol.selection),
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
    const value = await this.referenceAt(source, offset, directories, cancellation, false);
    if (value !== undefined) {
      if (!value?.symbol || !this.store.isCurrent(source, version, cancellation)) return null;
      const { symbol } = value;
      const signature = symbol.kind === 'const' ? `const ${symbol.detail} ${symbol.name}`
        : symbol.kind === 'field' ? `${symbol.detail} ${symbol.name}` : symbol.name;
      return { content: value.hover ?? { signature, documentation: symbol.documentation }, range: documentRange(source, value.origin) };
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

export function* referenceEntries(symbols: CoreSymbol[]): Iterable<{ kind: ReferenceKind; name: string; symbol: CoreSymbol; enumOwner?: CoreSymbol }> {
  for (const symbol of symbols) {
    if (symbol.name === '<missing>') continue;
    if (symbol.reference_kind) yield { kind: symbol.reference_kind, name: symbol.name, symbol };
    if (symbol.kind === 'enum' && symbol.detail !== 'senum') {
      for (const member of symbol.children) yield { kind: 'value', name: `${symbol.name}.${member.name}`, symbol: member, enumOwner: symbol };
    }
  }
}

type IncludeEntry = DocumentAnalysis['analysis']['includes'][number];
type IncludeTargets = { targets: ReadonlyMap<ReferenceScope, IncludeEntry>; missing: boolean };
type IncludeTarget = ReferenceScope | 'ambiguous-include' | 'missing-include';

export class ReferenceScope implements DocumentAnalysis {
  private readonly declarations = new Map<string, CoreSymbol>();
  private references?: Map<number, CoreReference>;
  private typeReferences?: Map<string, CoreReference>;
  private includeGroups?: ReadonlyMap<string, ReadonlyMap<string, IncludeEntry>>;
  readonly includes = new Map<string, Promise<ReferenceScope | undefined>>();
  readonly resolvedPrefixes = new Map<string, Promise<IncludeTargets>>();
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

  includePrefixFor(name: string): string | undefined {
    // Match the parser's longest-prefix rule for names proposed by editor features.
    for (let dot = name.lastIndexOf('.'); dot > 0; dot = name.lastIndexOf('.', dot - 1)) {
      const prefix = name.slice(0, dot);
      if (this.includesByPrefix.has(prefix)) return prefix;
    }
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
  return member.scope.analysis.symbols.find((symbol) => symbol.kind === 'enum' && symbol.children.includes(member.symbol));
}

export function enumQualifier(ref: CoreReference, member: ResolvedReference, owner: CoreSymbol | undefined): ResolvedReference | undefined {
  if (!owner || !ref.value_qualifier) return;
  return { scope: member.scope, symbol: owner, span: { start: member.span.start, end: ref.value_qualifier.end } };
}

export function enumMemberSpan(ref: CoreReference, symbol: CoreSymbol): Span {
  return { start: ref.span.end - symbol.name.length, end: ref.span.end };
}

export async function qualifiedEnumName(
  source: DocumentAnalysis, offset: number, target: ResolvedReference, resolver: ReferenceResolver,
): Promise<{ name: string; include?: TextEdit } | undefined> {
  const scope = resolver.scope(source);
  if (await resolver.sameScope(scope, target.scope)) return { name: target.symbol.name };
  for (const prefix of scope.includesByPrefix.keys()) {
    const name = `${prefix}.${target.symbol.name}`;
    if (scope.includePrefixFor(`${name}.`) !== prefix) continue;
    const included = await resolver.prefixTarget(scope, prefix);
    if (typeof included !== 'string' && await resolver.sameScope(included, target.scope)) return { name };
  }
  const uri = target.scope.document.uri;
  if (!source.document.uri.startsWith('file:') || !uri.startsWith('file:')) return;
  const path = fileURLToPath(uri);
  const prefix = includeFilePrefix(path);
  if (!includePrefix.test(prefix) || source.analysis.includes.some((entry) => includePrefixesOverlap(entry.prefix, prefix))) return;
  const from = dirname(fileURLToPath(source.document.uri));
  const include = includeEdit(source, relative(from, path).split(sep).join('/'));
  if (source.document.offsetAt(include.range.start) < offset) return { name: `${prefix}.${target.symbol.name}`, include };
}

export interface ScopedType {
  scope: ReferenceScope;
  type: ValueType;
  declaration?: ResolvedReference;
}

// Compare known type families; numeric conversions still depend on the actual
// constant value and its range. Unknown or cyclic types stay unverified.
export async function compatibleTypes(
  resolver: ReferenceResolver, expected: ScopedType, actual: ScopedType,
  comparisons = new Map<ValueType, Map<ValueType, boolean | undefined>>(),
): Promise<boolean | undefined> {
  const left = expected.declaration?.symbol;
  const right = actual.declaration?.symbol;
  if (isRecord(left) || isRecord(right)) {
    return isRecord(left) && isRecord(right) && resolver.sameDeclaration(expected.declaration!, actual.declaration!);
  }
  if (left?.kind === 'enum' && left.detail !== 'senum' && right?.kind === 'enum' && right.detail !== 'senum') {
    return resolver.sameDeclaration(expected.declaration!, actual.declaration!);
  }
  if (!left && !right && expected.type.name === 'string' && actual.type.name === 'binary') return false;
  const family = (type: ScopedType): string | undefined => {
    const symbol = type.declaration?.symbol;
    if (symbol?.kind === 'enum') return symbol.detail === 'senum' ? 'text' : 'number';
    if (symbol) return;
    const name = type.type.name;
    if (name === 'bool') return 'boolean';
    if (['byte', 'i8', 'i16', 'i32', 'i64', 'float', 'double'].includes(name)) return 'number';
    if (['string', 'binary', 'uuid'].includes(name)) return 'text';
    if (name === 'list' || name === 'set' || name === 'slist') return 'sequence';
    if (name === 'map') return 'map';
  };
  const expectedFamily = family(expected);
  const actualFamily = family(actual);
  if (!expectedFamily || !actualFamily) return;
  if (expectedFamily !== actualFamily) return false;
  const args = (type: ValueType) => type.name === 'slist' ? [{ name: 'string', args: [] }] : type.args;
  const expectedArgs = args(expected.type);
  const actualArgs = args(actual.type);
  if (expectedArgs.length !== actualArgs.length) return false;
  let peers = comparisons.get(expected.type);
  if (peers?.has(actual.type)) return peers.get(actual.type);
  if (!peers) {
    if (comparisons.size >= 128) return;
    comparisons.set(expected.type, peers = new Map());
  }
  // A recursive comparison stays unknown. Sibling positions reuse the finished result.
  peers.set(actual.type, undefined);
  let result: boolean | undefined = true;
  for (const [index, arg] of expectedArgs.entries()) {
    const left = await resolver.resolveType(expected.scope, arg);
    const right = await resolver.resolveType(actual.scope, actualArgs[index]);
    const matches = left && right ? await compatibleTypes(resolver, left, right, comparisons) : undefined;
    if (matches === false) {
      result = false;
      break;
    }
    if (matches === undefined) result = undefined;
  }
  peers.set(actual.type, result);
  return result;
}

const builtinTypes = new Set(['bool', 'byte', 'i8', 'i16', 'i32', 'i64', 'double', 'string', 'binary', 'uuid', 'slist']);

// One operation sees the same document snapshot and include resolution throughout.
export class ReferenceResolver {
  private readonly scopes = new Map<string, ReferenceScope>();
  private readonly includeIdentities = new WeakMap<ReferenceScope, Promise<string>>();
  private readonly physicalFiles = new Map<string, Promise<string>>();

  constructor(
    private readonly store: DocumentStore,
    private readonly directoriesFor: (uri: string) => Promise<readonly string[]>,
    private readonly cancellation: CancellationToken,
    private readonly onCandidate?: (uri: string) => void,
    private readonly loadDocument = (uri: string) => store.load(uri),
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
    const loaded = await this.loadDocument(uri);
    return loaded ? this.scope(loaded) : undefined;
  }

  includePathsFor(scope: ReferenceScope, uri = scope.document.uri): Promise<readonly string[]> {
    return uri === scope.document.uri ? (scope.directories ??= this.directoriesFor(uri)) : this.directoriesFor(uri);
  }

  physicalKey(uri: string): Promise<string> {
    const key = documentKey(uri);
    let physical = this.physicalFiles.get(key);
    if (!physical) this.physicalFiles.set(key, physical = physicalDocumentKey(key));
    return physical;
  }

  loadedScopes(): Iterable<ReferenceScope> {
    return this.scopes.values();
  }

  async diskEditsAreCurrent(uris: Iterable<string>): Promise<boolean> {
    for (const uri of uris) {
      if (this.cancellation.isCancellationRequested) return false;
      if (this.store.loadOpen(uri)) continue;
      const key = documentKey(uri);
      const document = this.scopes.get(key)?.document;
      if (!document || await this.store.diskText(uri) !== document.getText()) return false;
      const physical = this.physicalFiles.get(key);
      if (physical && await physical !== await physicalDocumentKey(uri)) return false;
    }
    return !this.cancellation.isCancellationRequested;
  }

  async reachableUris(roots: Iterable<string>): Promise<string[]> {
    const uris = new Map<string, string>();
    for (const uri of roots) uris.set(documentKey(uri), uri);
    for (const uri of uris.values()) {
      if (this.cancellation.isCancellationRequested) return [];
      const scope = await this.load(uri);
      if (!scope) continue;
      for (const { path } of scope.analysis.includes) {
        const target = await this.include(scope, path);
        if (!target) continue;
        const uri = target.document.uri;
        const key = documentKey(uri);
        if (!uris.has(key)) uris.set(key, uri);
      }
    }
    return [...uris.values()];
  }

  isOpen(scope: ReferenceScope): boolean {
    return this.store.loadOpen(scope.document.uri)?.document === scope.document;
  }

  editorDocument(document: TextDocument): TextDocument {
    return this.store.editorDocument(document);
  }

  async sameScope(left: ReferenceScope, right: ReferenceScope, seen = new Map<ReferenceScope, Set<ReferenceScope>>()): Promise<boolean> {
    if (left === right) return true;
    if (await this.physicalKey(left.document.uri) !== await this.physicalKey(right.document.uri) ||
        left.document.getText() !== right.document.getText() ||
        await this.includeIdentity(left) !== await this.includeIdentity(right)) return false;
    let peers = seen.get(left);
    if (peers?.has(right)) return true;
    if (!peers) seen.set(left, peers = new Set());
    peers.add(right);
    for (const { path } of left.analysis.includes) {
      if (this.cancellation.isCancellationRequested) return false;
      if (!path || isAbsolute(path.replaceAll('\\', sep))) continue;
      const [a, b] = await Promise.all([this.include(left, path), this.include(right, path)]);
      if (a === b) continue;
      if (!a || !b || !await this.sameScope(a, b, seen)) return false;
    }
    return true;
  }

  async sameDeclaration(
    left: { scope: ReferenceScope; symbol: CoreSymbol }, right: { scope: ReferenceScope; symbol: CoreSymbol },
  ): Promise<boolean> {
    return left.scope === right.scope ? left.symbol === right.symbol
      : left.symbol.kind === right.symbol.kind && left.symbol.name === right.symbol.name &&
        left.symbol.selection.start === right.symbol.selection.start && left.symbol.selection.end === right.symbol.selection.end &&
        await this.sameScope(left.scope, right.scope);
  }

  include(scope: ReferenceScope, path: string): Promise<ReferenceScope | undefined> {
    let pending = scope.includes.get(path);
    if (!pending) {
      pending = this.includePathsFor(scope).then(async (directories) => {
        const loaded = await this.store.resolveInclude(scope.document, path, directories, this.cancellation, this.onCandidate, this.loadDocument);
        return loaded ? this.scope(loaded) : undefined;
      });
      scope.includes.set(path, pending);
    }
    return pending;
  }

  includeIdentity(scope: ReferenceScope): Promise<string> {
    let pending = this.includeIdentities.get(scope);
    if (!pending) {
      pending = (async () => {
        const uri = scope.document.uri;
        if (!uri.startsWith('file:')) return uri;
        const physical = await this.physicalKey(uri);
        const relative = scope.analysis.includes.filter(({ path }) => path && !isAbsolute(path.replaceAll('\\', sep)));
        if (!relative.length) return physical;
        const directories = await this.includePathsFor(scope);
        // Normalize the complete relative path before comparing its parent. Resolving
        // a symlinked directory first changes the meaning of paths containing '..'.
        const context = await Promise.all(relative.map(async ({ path }) => {
          const candidates = includeCandidateUris(uri, path, directories);
          const paths = await Promise.all(candidates.map(async (candidate) => {
            const file = fileURLToPath(candidate);
            const parent = dirname(file);
            const directory = await realpath(parent).catch(() => parent);
            return JSON.stringify([directory, basename(file)]);
          }));
          return [...new Set(paths)];
        }));
        return JSON.stringify([physical, context]);
      })();
      this.includeIdentities.set(scope, pending);
    }
    return pending;
  }

  includeTargets(scope: ReferenceScope, prefix: string): Promise<IncludeTargets> {
    let pending = scope.resolvedPrefixes.get(prefix);
    if (!pending) {
      pending = (async () => {
        const targets = new Map<ReferenceScope, IncludeEntry>();
        const paths = scope.includesByPrefix.get(prefix);
        const identities = new Map<string, ReferenceScope[]>();
        let missing = false;
        for (const entry of paths?.values() ?? []) {
          if (this.cancellation.isCancellationRequested) break;
          const target = await this.include(scope, entry.path);
          if (!target) {
            missing = true;
            continue;
          }
          if (targets.has(target)) continue;
          if (paths && paths.size > 1) {
            const identity = await this.physicalKey(target.document.uri);
            const equivalents = identities.get(identity) ?? [];
            let duplicate = false;
            for (const item of equivalents) {
              if (await this.sameScope(item, target)) { duplicate = true; break; }
            }
            if (duplicate) continue;
            equivalents.push(target);
            identities.set(identity, equivalents);
          }
          targets.set(target, entry);
        }
        return { targets, missing };
      })();
      scope.resolvedPrefixes.set(prefix, pending);
    }
    return pending;
  }

  async prefixTarget(scope: ReferenceScope, prefix: string): Promise<IncludeTarget> {
    const { targets, missing } = await this.includeTargets(scope, prefix);
    if (targets.size > 1) return 'ambiguous-include';
    return (missing ? undefined : targets.keys().next().value) ?? 'missing-include';
  }

  async importedScope(scope: ReferenceScope, ref: CoreReference): Promise<IncludeTarget> {
    const imported = ref.imported;
    if (!imported) return 'missing-include';
    if (!imported.ambiguous) return await this.include(scope, imported.path) ?? 'missing-include';
    return this.prefixTarget(scope, ref.name.slice(0, ref.name.length - imported.name.length - 1));
  }

  async resolveType(scope: ReferenceScope, type: ValueType): Promise<ScopedType | undefined> {
    const seen = new Set<CoreSymbol>();
    while (!this.cancellation.isCancellationRequested) {
      // Float is a primitive in fbthrift and can be a user-defined type in other dialects.
      if (type.args.length || builtinTypes.has(type.name) || (type.name === 'float' && !scope.find('type', type.name))) return { scope, type };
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

  async declaredType(scope: ReferenceScope, symbol: CoreSymbol): Promise<ScopedType | undefined> {
    if (symbol.declared_type) return this.resolveType(scope, symbol.declared_type);
  }

  async underlyingDeclaration(target: ResolvedReference): Promise<ResolvedReference | 'builtin' | 'unverified'> {
    const { scope, symbol } = target;
    if (symbol.kind !== 'typedef') return target;
    const found = await this.declaredType(scope, symbol);
    return found ? found.declaration ?? 'builtin' : 'unverified';
  }

  async isExceptionType(scope: ReferenceScope, symbol: CoreSymbol): Promise<boolean | undefined> {
    if (symbol.kind === 'exception') return true;
    if (symbol.kind !== 'typedef' && symbol.kind !== 'throw') return false;
    const type = await this.declaredType(scope, symbol);
    return type && type.declaration?.symbol.kind === 'exception';
  }

  async expectedType(scope: ReferenceScope, context: ValueContext | null | undefined): Promise<ScopedType | undefined> {
    if (!context) return;
    let found = await this.resolveType(scope, context.root);
    if (!found || ((context.annotation || context.initializer) && !isRecord(found.declaration?.symbol))) return;
    for (const step of context.path) {
      const { name, args } = found.type;
      const record = found.declaration?.symbol;
      let inner: ValueType | null | undefined;
      if (step === 'item' && (name === 'list' || name === 'set' || name === 'slist')) {
        inner = name === 'slist' ? { name: 'string', args: [] } : args[0];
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

  async acceptsInitializerType(scope: ReferenceScope, symbol: CoreSymbol, expected?: ScopedType): Promise<boolean> {
    const declaration = await this.underlyingDeclaration({ scope, symbol, span: symbol.selection });
    if (typeof declaration === 'string' || !isRecord(declaration.symbol)) return false;
    return !expected || (!!expected.declaration && await this.sameDeclaration(expected.declaration, declaration));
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
    if (!ref.imported) return unresolved;
    const target = await this.importedScope(scope, ref);
    if (typeof target === 'string') return target;
    const symbol = target.find(ref.kind, ref.imported.name);
    return symbol ? { scope: target, symbol, span: ref.imported.name_span } : 'unresolved';
  }
}
