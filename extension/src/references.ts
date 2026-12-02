import { ErrorCodes, ResponseError, type CancellationToken, type Location, type Position, type Range } from 'vscode-languageserver/node';
import { isDeclarationName, type CoreReference, type CoreSymbol, type ReferenceKind, type Span } from './core';
import { documentRange, type DocumentAnalysis } from './documents';
import { fieldKeyAt, fieldKeyNameSpan, isRecord, type ReferenceResolver, type ReferenceScope, type ResolvedReference } from './navigation';
import { workspaceThriftFiles } from './workspace';

type Target = Omit<ResolvedReference, 'span'> & { kind: ReferenceKind | 'field'; range: Range; owner?: CoreSymbol };

function contains(span: Span, offset: number): boolean {
  return span.start < span.end && span.start <= offset && offset <= span.end;
}

function memberSpan(ref: CoreReference, symbol: CoreSymbol): Span {
  return { start: ref.span.end - symbol.name.length, end: ref.span.end };
}

function conflict(name: string): never {
  throw new ResponseError(ErrorCodes.InvalidParams, `Renaming would shadow a reference to '${name}'.`);
}

export class ReferenceSearch {
  constructor(private readonly resolver: ReferenceResolver, private readonly cancellation: CancellationToken) {}

  private enumOwner(member: ResolvedReference): CoreSymbol | undefined {
    return member.scope.analysis.symbols.find((symbol) => symbol.kind === 'enum' && symbol.detail !== 'senum' && symbol.children.includes(member.symbol));
  }

  private enumQualifier(ref: CoreReference, member: ResolvedReference, owner: CoreSymbol | undefined): ResolvedReference | undefined {
    if (!owner || !ref.value_qualifier) return;
    return { scope: member.scope, symbol: owner, span: { start: member.span.start, end: ref.value_qualifier.end } };
  }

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
    const owner = resolved.symbol.kind === 'enum-member' ? this.enumOwner(resolved) : undefined;
    const qualifier = this.enumQualifier(ref, resolved, owner);
    if (qualifier && contains(qualifier.span, offset)) {
      return { scope: qualifier.scope, symbol: qualifier.symbol, kind: 'type', range: documentRange(scope.document, qualifier.span) };
    }
    const span = owner ? memberSpan(ref, resolved.symbol) : resolved.span;
    if (ref.kind === 'value' && !contains(span, offset)) return;
    return { scope: resolved.scope, symbol: resolved.symbol, kind: ref.kind, owner, range: documentRange(scope.document, span) };
  }

  ensureRename(target: Target, name?: string): void {
    const simple = target.kind === 'field' ? /^[A-Za-z_]\w*$/.test(target.symbol.name) : isDeclarationName(target.symbol.name);
    if (!simple) throw new ResponseError(ErrorCodes.InvalidParams, 'Only simple Thrift declaration names can be renamed.');
    if (target.owner && target.scope.analysis.symbols.some((symbol) => symbol !== target.owner && symbol.reference_kind && symbol.name === target.owner?.name)) {
      throw new ResponseError(ErrorCodes.InvalidParams, `Owner '${target.owner.name}' is ambiguous.`);
    }
    if (name !== undefined && !isDeclarationName(name)) throw new ResponseError(ErrorCodes.InvalidParams, `'${name}' is not a valid Thrift declaration name.`);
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

  async occurrences(target: Target, folders: readonly string[], opened: Iterable<string>, includeDeclaration: boolean, newName?: string): Promise<Location[]> {
    const uris = await workspaceThriftFiles(folders, [...opened, target.scope.document.uri], this.cancellation);
    const declaration = { uri: target.scope.document.uri, range: documentRange(target.scope.document, target.symbol.selection) };
    const result: Location[] = includeDeclaration ? [declaration] : [];
    const name = target.symbol.name;
    if (newName === name) newName = undefined;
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
          const keys = literal.fields?.filter((key) => key.name === name || key.name === newName);
          if (!keys?.length) continue;
          const record = await this.resolver.recordFor(scope, literal.context);
          if (record?.scope !== target.scope || record.symbol !== target.owner) continue;
          for (const key of keys) {
            if (key.name !== name) conflict(key.name);
            result.push({ uri: scope.document.uri, range: documentRange(scope.document, fieldKeyNameSpan(scope.document, key.span)) });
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
          const owner = resolved.symbol.kind === 'enum-member' ? this.enumOwner(resolved) : undefined;
          const ownerRef = this.enumQualifier(ref, resolved, owner);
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
        const span = member ? memberSpan(ref, target.symbol) : resolved.span;
        result.push({ uri: scope.document.uri, range: documentRange(scope.document, span) });
      }
    }
    return this.cancellation.isCancellationRequested ? [] : result;
  }
}
