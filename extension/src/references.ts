import { ErrorCodes, ResponseError, type CancellationToken, type Location, type Position, type Range } from 'vscode-languageserver/node';
import { isDeclarationName, type CoreReference, type ReferenceKind, type Span } from './core';
import { documentRange, type DocumentAnalysis } from './documents';
import type { ReferenceResolver, ReferenceScope, ResolvedReference } from './navigation';
import { workspaceThriftFiles } from './workspace';

type Target = Omit<ResolvedReference, 'span'> & { kind: ReferenceKind; range: Range };

function contains(span: Span, offset: number): boolean {
  return span.start < span.end && span.start <= offset && offset <= span.end;
}

export class ReferenceSearch {
  constructor(private readonly resolver: ReferenceResolver, private readonly cancellation: CancellationToken) {}

  private async enumQualifier(scope: ReferenceScope, ref: CoreReference): Promise<ResolvedReference | undefined> {
    if (!ref.value_qualifier) return;
    const member = await this.resolver.resolve(scope, ref);
    if (typeof member === 'string' || member.symbol.kind !== 'enum-member') return;
    const imported = ref.imported;
    const name = imported && member.span === imported.name_span ? imported.name : ref.name;
    const symbol = member.scope.find('type', name.slice(0, name.lastIndexOf('.')));
    if (symbol?.kind !== 'enum' || !symbol.children.includes(member.symbol)) return;
    return { scope: member.scope, symbol, span: { start: member.span.start, end: ref.value_qualifier.end } };
  }

  async target(loaded: DocumentAnalysis, position: Position): Promise<Target | undefined> {
    const scope = this.resolver.scope(loaded);
    const offset = loaded.document.offsetAt(position);
    for (const symbol of loaded.analysis.symbols) {
      const kind = symbol.reference_kind;
      if (kind && kind !== 'value' && contains(symbol.selection, offset)) {
        return { scope, symbol, kind, range: documentRange(scope.document, symbol.selection) };
      }
    }
    const ref = loaded.analysis.references.find((item) => contains(item.span, offset));
    if (!ref) return;
    const resolved = ref.kind === 'value' ? await this.enumQualifier(scope, ref) : await this.resolver.resolve(scope, ref);
    if (!resolved || typeof resolved === 'string' || (ref.kind === 'value' && !contains(resolved.span, offset))) return;
    const kind = resolved.symbol.reference_kind;
    if (kind) return { scope: resolved.scope, symbol: resolved.symbol, kind, range: documentRange(scope.document, resolved.span) };
  }

  ensureRename(target: Target, name?: string): void {
    if (!isDeclarationName(target.symbol.name)) throw new ResponseError(ErrorCodes.InvalidParams, 'Only simple Thrift declaration names can be renamed.');
    if (name !== undefined && !isDeclarationName(name)) throw new ResponseError(ErrorCodes.InvalidParams, `'${name}' is not a valid Thrift declaration name.`);
    for (const symbol of target.scope.analysis.symbols) {
      if (symbol === target.symbol || symbol.kind === 'namespace' || symbol.kind === 'include') continue;
      if (symbol.name === target.symbol.name || symbol.name === name) {
        throw new ResponseError(ErrorCodes.InvalidParams, `Declaration '${symbol.name}' is ambiguous or already exists in this file.`);
      }
    }
  }

  async occurrences(target: Target, folders: readonly string[], opened: Iterable<string>, includeDeclaration: boolean, newName?: string): Promise<Location[]> {
    const uris = await workspaceThriftFiles(folders, [...opened, target.scope.document.uri], this.cancellation);
    const declaration = { uri: target.scope.document.uri, range: documentRange(target.scope.document, target.symbol.selection) };
    const result: Location[] = includeDeclaration ? [declaration] : [];
    const name = target.symbol.name;
    const enumPrefix = target.symbol.kind === 'enum' ? `${name}.` : undefined;
    const newEnumValues = enumPrefix && target.symbol.detail !== 'senum' && newName !== undefined && newName !== name
      ? new Set(target.symbol.children.map((member) => `${newName}.${member.name}`))
      : undefined;
    for (const uri of uris) {
      if (this.cancellation.isCancellationRequested) return [];
      const scope = await this.resolver.load(uri);
      if (!scope) continue;
      for (const ref of scope.analysis.references) {
        const imported = ref.imported;
        if (scope === target.scope && ref.kind === 'value' && imported && newEnumValues?.has(ref.name)) {
          const existing = await this.resolver.resolve(scope, ref);
          // A newly named local member would take precedence over this existing import.
          if (typeof existing !== 'string' && existing.span === imported.name_span) {
            throw new ResponseError(ErrorCodes.InvalidParams, `Renaming would change '${ref.name}' from an imported value to a local enum member.`);
          }
        }
        const qualifier = enumPrefix && ref.kind === 'value' &&
          (ref.name.startsWith(enumPrefix) || imported?.name.startsWith(enumPrefix));
        if (!qualifier && (ref.kind !== target.kind || (ref.name !== name && imported?.name !== name))) continue;
        const resolved = qualifier ? await this.enumQualifier(scope, ref) : await this.resolver.resolve(scope, ref);
        if (!resolved || typeof resolved === 'string' || resolved.scope !== target.scope || resolved.symbol !== target.symbol) continue;
        if (newName !== undefined && newName !== name && imported && resolved.span.start === imported.name_span.start) {
          const prefix = ref.name.slice(0, -imported.name.length);
          const renamed = prefix + newName + imported.name.slice(name.length);
          const shadowed = scope.find(ref.kind, renamed) ||
            (qualifier && scope.analysis.includes.some((entry) => entry.prefix === prefix + newName));
          if (shadowed) throw new ResponseError(ErrorCodes.InvalidParams, `Renaming would shadow a reference to '${renamed}'.`);
        }
        result.push({ uri: scope.document.uri, range: documentRange(scope.document, resolved.span) });
      }
    }
    return this.cancellation.isCancellationRequested ? [] : result;
  }
}
