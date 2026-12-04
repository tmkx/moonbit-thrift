import { SymbolKind, type CancellationToken, type Position, type TypeHierarchyItem } from 'vscode-languageserver/node';
import type { CoreSymbol } from './core';
import { documentKey, documentRange, type DocumentAnalysis, type DocumentStore } from './documents';
import { ReferenceResolver, type ReferenceScope } from './navigation';
import { ReferenceSearch } from './references';
import { workspaceThriftFiles } from './workspace';
import type { WorkspaceSymbols } from './workspace-symbols';

export class ServiceHierarchy {
  constructor(
    private readonly store: DocumentStore,
    private readonly resolver: ReferenceResolver,
    private readonly workspace: WorkspaceSymbols,
    private readonly folders: readonly string[],
    private readonly opened: Iterable<string>,
    private readonly cancellation: CancellationToken,
  ) {}

  private item(scope: ReferenceScope, symbol: CoreSymbol): TypeHierarchyItem {
    return {
      name: symbol.name, kind: SymbolKind.Interface, uri: scope.document.uri,
      range: documentRange(scope.document, symbol.span), selectionRange: documentRange(scope.document, symbol.selection),
    };
  }

  private async target(item: TypeHierarchyItem): Promise<{ scope: ReferenceScope; symbol: CoreSymbol } | undefined> {
    const scope = await this.resolver.load(item.uri);
    if (!scope) return;
    const [symbol, duplicate] = scope.analysis.symbols.filter((candidate) => candidate.kind === 'service' && candidate.name === item.name);
    if (symbol && !duplicate) return { scope, symbol };
  }

  async prepare(source: DocumentAnalysis, position: Position): Promise<TypeHierarchyItem[]> {
    const target = await new ReferenceSearch(this.resolver, this.cancellation).target(source, position);
    return target?.kind === 'service' ? [this.item(target.scope, target.symbol)] : [];
  }

  async supertypes(item: TypeHierarchyItem): Promise<TypeHierarchyItem[]> {
    const target = await this.target(item);
    if (!target || this.cancellation.isCancellationRequested) return [];
    const parent = target.scope.serviceParent(target.symbol);
    if (!parent) return [];
    const resolved = await this.resolver.resolve(target.scope, parent);
    return typeof resolved === 'string' ? [] : [this.item(resolved.scope, resolved.symbol)];
  }

  async subtypes(item: TypeHierarchyItem): Promise<TypeHierarchyItem[]> {
    const target = await this.target(item);
    if (!target || this.cancellation.isCancellationRequested) return [];
    const indexed = await this.workspace.referenceFiles('service', target.symbol.name, this.store, this.cancellation);
    const local = [...this.opened, target.scope.document.uri];
    const uris = indexed
      ? [...new Map([...local, ...indexed].map((uri) => [documentKey(uri), uri])).values()]
      : await workspaceThriftFiles(this.folders, local, this.cancellation, true);
    const result: TypeHierarchyItem[] = [];
    for (const uri of await this.resolver.reachableUris(uris)) {
      if (this.cancellation.isCancellationRequested) return [];
      const scope = await this.resolver.load(uri);
      if (!scope) continue;
      for (const symbol of scope.analysis.symbols) {
        if (symbol.kind !== 'service' || symbol === target.symbol) continue;
        const parent = scope.serviceParent(symbol);
        if (!parent) continue;
        const resolved = await this.resolver.resolve(scope, parent);
        if (typeof resolved !== 'string' && await this.resolver.sameDeclaration(resolved, target)) result.push(this.item(scope, symbol));
      }
    }
    const unique = await new ReferenceSearch(this.resolver, this.cancellation).distinctLocations(result);
    return unique.sort((a, b) => a.name.localeCompare(b.name) || a.uri.localeCompare(b.uri));
  }
}
