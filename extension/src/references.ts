import { ErrorCodes, ResponseError, type CancellationToken, type Location, type Position, type Range } from 'vscode-languageserver/node';
import { isDeclarationName, type ReferenceKind, type Span } from './core';
import { documentRange, type DocumentAnalysis } from './documents';
import type { ReferenceResolver, ResolvedReference } from './navigation';
import { workspaceThriftFiles } from './workspace';

type Target = Omit<ResolvedReference, 'span'> & { kind: ReferenceKind; range: Range };

function contains(span: Span, offset: number): boolean {
  return span.start < span.end && span.start <= offset && offset <= span.end;
}

export class ReferenceSearch {
  constructor(private readonly resolver: ReferenceResolver, private readonly cancellation: CancellationToken) {}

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
    if (!ref || ref.kind === 'value') return;
    const resolved = await this.resolver.resolve(scope, ref);
    if (typeof resolved === 'string') return;
    return { scope: resolved.scope, symbol: resolved.symbol, kind: ref.kind, range: documentRange(scope.document, resolved.span) };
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
    for (const uri of uris) {
      if (this.cancellation.isCancellationRequested) return [];
      const scope = await this.resolver.load(uri);
      if (!scope) continue;
      for (const ref of scope.analysis.references) {
        if (ref.kind !== target.kind || (ref.name !== target.symbol.name && ref.imported?.name !== target.symbol.name)) continue;
        const resolved = await this.resolver.resolve(scope, ref);
        if (typeof resolved === 'string' || resolved.scope !== target.scope || resolved.symbol !== target.symbol) continue;
        if (newName !== undefined && ref.name !== target.symbol.name) {
          const renamed = ref.name.slice(0, -target.symbol.name.length) + newName;
          if (scope.find(ref.kind, renamed)) throw new ResponseError(ErrorCodes.InvalidParams, `Renaming would shadow a reference to '${renamed}'.`);
        }
        result.push({ uri: scope.document.uri, range: documentRange(scope.document, resolved.span) });
      }
    }
    return this.cancellation.isCancellationRequested ? [] : result;
  }
}
