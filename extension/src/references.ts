import { DocumentHighlightKind, ErrorCodes, ResponseError, type CancellationToken, type DocumentHighlight, type Location, type Position, type Range } from 'vscode-languageserver/node';
import { isDeclarationName, isFieldName, type CoreSymbol, type ReferenceKind, type Span } from './core';
import { documentKey, documentRange, type DocumentAnalysis } from './documents';
import { enumMemberSpan, enumOwner, enumQualifier, fieldKeyAt, fieldKeyNameSpan, fieldKeyReplacement, isRecord, type ReferenceResolver, type ReferenceScope, type ResolvedReference } from './navigation';
import { workspaceThriftFiles } from './workspace';

type Target = Omit<ResolvedReference, 'span'> & { kind: ReferenceKind | 'field'; range: Range; owner?: CoreSymbol };
type Occurrence = Location & { replacement?: string };

function contains(span: Span, offset: number): boolean {
  return span.start < span.end && span.start <= offset && offset <= span.end;
}

function conflict(name: string): never {
  throw new ResponseError(ErrorCodes.InvalidParams, `Renaming would shadow a reference to '${name}'.`);
}

export class ReferenceSearch {
  constructor(private readonly resolver: ReferenceResolver, private readonly cancellation: CancellationToken) {}

  async target(loaded: DocumentAnalysis, position: Position): Promise<Target | undefined> {
    const scope = this.resolver.scope(loaded);
    const offset = loaded.document.offsetAt(position);
    for (const symbol of loaded.analysis.symbols) {
      const kind = symbol.reference_kind;
      if (kind && contains(symbol.selection, offset)) {
        return { scope, symbol, kind, range: documentRange(scope.document, symbol.selection) };
      }
      const childKind = isRecord(symbol) ? 'field' : symbol.kind === 'enum' && symbol.detail !== 'senum' ? 'value' : undefined;
      if (!childKind || !contains(symbol.span, offset)) continue;
      const child = symbol.children.find((item) => contains(item.selection, offset));
      if (child) return { scope, symbol: child, kind: childKind, owner: symbol, range: documentRange(scope.document, child.selection) };
    }
    const fieldKey = fieldKeyAt(loaded.analysis.value_literals, offset);
    if (fieldKey) {
      const record = await this.resolver.recordFor(scope, fieldKey.context);
      if (record) {
        const symbol = record.symbol.children.find((field) => field.name === fieldKey.key.name);
        if (!symbol) return;
        const span = fieldKeyNameSpan(scope.document, fieldKey.key.span);
        return { scope: record.scope, symbol, kind: 'field', owner: record.symbol, range: documentRange(scope.document, span) };
      }
    }
    const ref = loaded.analysis.references.find((item) => contains(item.span, offset));
    if (!ref) return;
    const resolved = await this.resolver.resolve(scope, ref);
    if (typeof resolved === 'string') return;
    const owner = resolved.symbol.kind === 'enum-member' ? enumOwner(resolved) : undefined;
    const qualifier = enumQualifier(ref, resolved, owner);
    if (qualifier && contains(qualifier.span, offset)) {
      return { scope: qualifier.scope, symbol: qualifier.symbol, kind: 'type', range: documentRange(scope.document, qualifier.span) };
    }
    const span = owner ? enumMemberSpan(ref, resolved.symbol) : resolved.span;
    if (!contains(span, offset)) return;
    return { scope: resolved.scope, symbol: resolved.symbol, kind: ref.kind, owner, range: documentRange(scope.document, span) };
  }

  async includeReferences(
    loaded: DocumentAnalysis, position: Position, folders: readonly string[], opened: Iterable<string>,
    indexed?: (target: string) => Promise<readonly string[] | undefined>,
  ): Promise<Location[] | undefined> {
    const offset = loaded.document.offsetAt(position);
    const scope = this.resolver.scope(loaded);
    const selected = loaded.analysis.includes.find((include) => contains(include.span, offset));
    let target: ReferenceScope | undefined;
    if (selected) {
      target = await this.resolver.include(scope, selected.path);
    } else {
      const ref = loaded.analysis.references.find((item) => item.imported && contains(item.imported.prefix_span, offset));
      if (!ref?.imported) return undefined;
      const resolved = await this.resolver.resolve(scope, ref);
      // A local qualified name may take precedence over the include prefix.
      if (typeof resolved !== 'string' && resolved.span !== ref.imported.name_span) return undefined;
      const included = await this.resolver.importedScope(scope, ref);
      if (typeof included !== 'string') target = included;
    }
    if (!target || this.cancellation.isCancellationRequested) return [];
    const key = documentKey(target.document.uri);
    const result: Location[] = [];
    const candidates = await indexed?.(target.document.uri);
    const local = [...opened, target.document.uri];
    const uris = candidates
      ? [...new Map([...local, ...candidates].map((uri) => [documentKey(uri), uri])).values()]
      : await workspaceThriftFiles(folders, local, this.cancellation);
    for (const uri of uris) {
      if (this.cancellation.isCancellationRequested) return [];
      const scope = await this.resolver.load(uri);
      if (!scope) continue;
      for (const include of scope.analysis.includes) {
        if (this.cancellation.isCancellationRequested) return [];
        const resolved = await this.resolver.include(scope, include.path);
        if (resolved && documentKey(resolved.document.uri) === key) {
          result.push({ uri: scope.document.uri, range: documentRange(scope.document, include.span) });
        }
      }
    }
    return this.cancellation.isCancellationRequested ? [] : result.sort((a, b) => a.uri.localeCompare(b.uri) ||
      a.range.start.line - b.range.start.line || a.range.start.character - b.range.start.character);
  }

  async derivedServices(
    loaded: DocumentAnalysis, position: Position, folders: readonly string[], opened: Iterable<string>,
    indexed?: (name: string) => Promise<readonly string[] | undefined>,
  ): Promise<Location[]> {
    const target = await this.target(loaded, position);
    if (target?.kind !== 'service' || this.cancellation.isCancellationRequested) return [];
    const { document } = loaded;
    const origin = { start: document.offsetAt(target.range.start), end: document.offsetAt(target.range.end) };
    if (!contains(origin, document.offsetAt(position))) return [];

    // A service has at most one parent. Cache its distance to the selected base,
    // using -1 for chains that terminate elsewhere or enter an unrelated cycle.
    const distances = new Map<CoreSymbol, number>([[target.symbol, 0]]);
    const distanceToBase = async (scope: ReferenceScope, symbol: CoreSymbol): Promise<number> => {
      const trail = new Set<CoreSymbol>();
      let distance = -1;
      while (!this.cancellation.isCancellationRequested) {
        const known = distances.get(symbol);
        if (known !== undefined) {
          distance = known;
          break;
        }
        if (trail.has(symbol)) break;
        trail.add(symbol);
        const parent = scope.serviceParent(symbol);
        if (!parent) break;
        const resolved = await this.resolver.resolve(scope, parent);
        if (typeof resolved === 'string') break;
        ({ scope, symbol } = resolved);
      }
      for (const item of [...trail].reverse()) distances.set(item, distance < 0 ? -1 : ++distance);
      return distance;
    };

    const result: { location: Location; distance: number }[] = [];
    const candidates = await indexed?.(target.symbol.name);
    const local = [...opened, target.scope.document.uri];
    const uris = candidates
      ? [...new Map([...local, ...candidates].map((uri) => [documentKey(uri), uri])).values()]
      : await workspaceThriftFiles(folders, local, this.cancellation);
    for (const uri of uris) {
      if (this.cancellation.isCancellationRequested) return [];
      const scope = await this.resolver.load(uri);
      if (!scope) continue;
      for (const symbol of scope.analysis.symbols) {
        if (symbol.kind !== 'service' || symbol.name === '<missing>' || !symbol.type_span || symbol === target.symbol) continue;
        const distance = await distanceToBase(scope, symbol);
        if (distance > 0) result.push({ location: { uri: scope.document.uri, range: documentRange(scope.document, symbol.selection) }, distance });
      }
    }
    return this.cancellation.isCancellationRequested ? [] : result.sort((a, b) => a.distance - b.distance ||
      a.location.uri.localeCompare(b.location.uri) || a.location.range.start.line - b.location.range.start.line ||
      a.location.range.start.character - b.location.range.start.character).map(({ location }) => location);
  }

  ensureRename(target: Target, name?: string): void {
    const simple = target.kind === 'field' ? /^[A-Za-z_]\w*$/.test(target.symbol.name) : isDeclarationName(target.symbol.name);
    if (!simple) throw new ResponseError(ErrorCodes.InvalidParams, 'Only simple Thrift declaration names can be renamed.');
    if (target.owner && target.scope.analysis.symbols.some((symbol) => symbol !== target.owner && symbol.reference_kind && symbol.name === target.owner?.name)) {
      throw new ResponseError(ErrorCodes.InvalidParams, `Owner '${target.owner.name}' is ambiguous.`);
    }
    if (name !== undefined) {
      const isField = target.kind === 'field';
      if (!(isField ? isFieldName(name) : isDeclarationName(name))) {
        throw new ResponseError(ErrorCodes.InvalidParams, `'${name}' is not a valid Thrift ${isField ? 'field' : 'declaration'} name.`);
      }
    }
    const siblings = target.owner?.children ?? target.scope.analysis.symbols;
    for (const symbol of siblings) {
      if (symbol === target.symbol || symbol.kind === 'namespace' || symbol.kind === 'include') continue;
      if (symbol.name === target.symbol.name || symbol.name === name) {
        throw new ResponseError(ErrorCodes.InvalidParams, `Declaration '${symbol.name}' is ambiguous or already exists in this scope.`);
      }
    }
    if (target.owner?.kind === 'enum' && name !== undefined && name !== target.symbol.name && target.scope.find('value', `${target.owner.name}.${name}`)) {
      conflict(`${target.owner.name}.${name}`);
    }
  }

  async highlights(source: DocumentAnalysis, position: Position): Promise<DocumentHighlight[]> {
    const target = await this.target(source, position);
    if (!target || this.cancellation.isCancellationRequested) return [];
    const { document } = source;
    const origin = { start: document.offsetAt(target.range.start), end: document.offsetAt(target.range.end) };
    if (!contains(origin, document.offsetAt(position))) return [];

    const locations = await this.occurrencesIn(target, [document.uri], false);
    if (this.cancellation.isCancellationRequested) return [];
    const highlights: DocumentHighlight[] = locations.map(({ range }) => ({ range, kind: DocumentHighlightKind.Read }));
    if (target.scope === this.resolver.scope(source)) {
      highlights.push({ range: documentRange(document, target.symbol.selection), kind: DocumentHighlightKind.Write });
    }
    return highlights.sort((a, b) => a.range.start.line - b.range.start.line || a.range.start.character - b.range.start.character);
  }

  async occurrences(
    target: Target, folders: readonly string[], opened: Iterable<string>, includeDeclaration: boolean,
    { newName, candidates }: { newName?: string; candidates?: readonly string[] } = {},
  ): Promise<Occurrence[]> {
    const local = [...opened, target.scope.document.uri];
    // Rename must not omit a file just because its watcher event has not arrived.
    const uris = newName === undefined && candidates
      ? [...new Map([...local, ...candidates].map((uri) => [documentKey(uri), uri])).values()]
      : await workspaceThriftFiles(folders, local, this.cancellation);
    return this.occurrencesIn(target, uris, includeDeclaration, newName);
  }

  private async occurrencesIn(target: Target, uris: readonly string[], includeDeclaration: boolean, newName?: string): Promise<Occurrence[]> {
    const declaration = { uri: target.scope.document.uri, range: documentRange(target.scope.document, target.symbol.selection) };
    const result: Occurrence[] = includeDeclaration ? [declaration] : [];
    const name = target.symbol.name;
    if (newName === name) newName = undefined;
    const quoteBareField = target.kind === 'field' && newName !== undefined && !isDeclarationName(newName);
    const enumPrefix = target.symbol.kind === 'enum' ? `${name}.` : undefined;
    const renamedMember = target.owner?.kind === 'enum' && newName !== undefined ? `${target.owner.name}.${newName}` : undefined;
    const newEnumValues = enumPrefix && target.symbol.detail !== 'senum' && newName !== undefined
      ? new Set(target.symbol.children.map((member) => `${newName}.${member.name}`))
      : new Set(renamedMember ? [renamedMember] : []);
    for (const uri of uris) {
      if (this.cancellation.isCancellationRequested) return [];
      const scope = await this.resolver.load(uri);
      if (!scope) continue;
      if (target.kind === 'field') {
        for (const literal of scope.analysis.value_literals) {
          if (this.cancellation.isCancellationRequested) return [];
          const keys = literal.fields?.filter((key) => key.name === name || key.name === newName);
          if (!keys?.length) continue;
          const record = await this.resolver.recordFor(scope, literal.context);
          if (record?.scope !== target.scope || record.symbol !== target.owner) continue;
          for (const key of keys) {
            if (key.name !== name) conflict(key.name);
            const replacement = newName === undefined ? undefined : fieldKeyReplacement(scope.document, key, newName, quoteBareField);
            const span = replacement?.span ?? fieldKeyNameSpan(scope.document, key.span);
            result.push({ uri: scope.document.uri, range: documentRange(scope.document, span), replacement: replacement?.text });
          }
        }
        continue;
      }
      for (const ref of scope.analysis.references) {
        if (this.cancellation.isCancellationRequested) return [];
        const imported = ref.imported;
        if (scope === target.scope && ref.kind === 'value' && imported && newEnumValues.has(ref.name)) {
          const existing = await this.resolver.resolve(scope, ref);
          if (typeof existing !== 'string' && existing.span === imported.name_span) {
            throw new ResponseError(ErrorCodes.InvalidParams, `Renaming would change '${ref.name}' from an imported value to a local enum member.`);
          }
        }
        if (target.owner?.kind === 'enum' && ref.kind === 'value' && ref.name === newName) {
          const expected = (await this.resolver.expectedType(scope, ref.value_context))?.declaration;
          if (expected?.scope === target.scope && expected.symbol === target.owner) {
            const existing = await this.resolver.resolve(scope, ref);
            if (typeof existing !== 'string') conflict(ref.name);
          }
        }
        const qualifier = enumPrefix && ref.kind === 'value' &&
          (ref.name.startsWith(enumPrefix) || imported?.name.startsWith(enumPrefix));
        const member = target.symbol.kind === 'enum-member';
        if (!qualifier && (ref.kind !== target.kind ||
          (ref.name !== name && imported?.name !== name && !(member && ref.name.endsWith(`.${name}`))))) continue;
        let resolved = await this.resolver.resolve(scope, ref);
        if (typeof resolved === 'string') continue;
        if (qualifier) {
          const owner = resolved.symbol.kind === 'enum-member' ? enumOwner(resolved) : undefined;
          const ownerRef = enumQualifier(ref, resolved, owner);
          if (!ownerRef) continue;
          resolved = ownerRef;
        }
        if (resolved.scope !== target.scope || resolved.symbol !== target.symbol) continue;
        if (newName !== undefined) {
          if (imported && resolved.span.start === imported.name_span.start) {
            const prefix = ref.name.slice(0, -imported.name.length);
            const renamed = member ? ref.name.slice(0, -name.length) + newName : prefix + newName + imported.name.slice(name.length);
            if (scope.find(ref.kind, renamed) || (qualifier && scope.analysis.includes.some((entry) => entry.prefix === prefix + newName))) conflict(renamed);
          } else if (target.symbol.kind === 'const' && ref.name === name) {
            const expected = (await this.resolver.expectedType(scope, ref.value_context))?.declaration;
            if (expected?.symbol.kind === 'enum' && expected.symbol.detail !== 'senum' &&
                expected.scope.find('value', `${expected.symbol.name}.${newName}`)) conflict(newName);
          }
        }
        const span = member ? enumMemberSpan(ref, target.symbol) : resolved.span;
        result.push({ uri: scope.document.uri, range: documentRange(scope.document, span) });
      }
    }
    return this.cancellation.isCancellationRequested ? [] : result;
  }
}
