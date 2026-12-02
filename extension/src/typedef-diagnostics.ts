import type { CancellationToken } from 'vscode-languageserver/node';
import type { CoreDiagnostic, CoreReference, CoreSymbol } from './core';
import type { ReferenceResolver, ReferenceScope } from './navigation';

interface Alias {
  scope: ReferenceScope;
  symbol: CoreSymbol;
  outgoing: { reference: CoreReference; target: Alias }[];
  incoming: Alias[];
}

function isAlias(symbol: CoreSymbol): boolean {
  return symbol.kind === 'typedef' && symbol.name !== '<missing>' && !!symbol.type_span && !!symbol.declared_type;
}

function aliasReferences(scope: ReferenceScope): Map<CoreSymbol, CoreReference[]> {
  const references = scope.analysis.references.filter((reference) => reference.kind === 'type' && !reference.annotation)
    .sort((a, b) => a.span.start - b.span.start);
  const byAlias = new Map<CoreSymbol, CoreReference[]>();
  let index = 0;
  for (const symbol of scope.analysis.symbols) {
    if (!isAlias(symbol) || !symbol.type_span) continue;
    const { start, end } = symbol.type_span;
    while (index < references.length && references[index].span.start < start) index++;
    const first = index;
    while (index < references.length && references[index].span.end <= end) index++;
    byAlias.set(symbol, references.slice(first, index));
  }
  return byAlias;
}

function components(graph: Alias[], cancellation: CancellationToken): Map<Alias, Alias> {
  // Iterative Kosaraju traversal keeps long alias chains off the JS call stack.
  const visited = new Set<Alias>();
  const order: Alias[] = [];
  for (const alias of graph) {
    if (visited.has(alias)) continue;
    visited.add(alias);
    const stack = [{ alias, next: 0 }];
    while (stack.length && !cancellation.isCancellationRequested) {
      const entry = stack.at(-1)!;
      const edge = entry.alias.outgoing[entry.next++];
      if (!edge) {
        order.push(entry.alias);
        stack.pop();
      } else if (!visited.has(edge.target)) {
        visited.add(edge.target);
        stack.push({ alias: edge.target, next: 0 });
      }
    }
    if (cancellation.isCancellationRequested) return new Map();
  }

  const result = new Map<Alias, Alias>();
  for (let i = order.length - 1; i >= 0; i--) {
    if (cancellation.isCancellationRequested) return new Map();
    const root = order[i];
    if (result.has(root)) continue;
    result.set(root, root);
    const stack = [root];
    while (stack.length && !cancellation.isCancellationRequested) {
      for (const incoming of stack.pop()!.incoming) {
        if (result.has(incoming)) continue;
        result.set(incoming, root);
        stack.push(incoming);
      }
    }
  }
  return result;
}

export async function typedefCycles(root: ReferenceScope, resolver: ReferenceResolver, cancellation: CancellationToken): Promise<CoreDiagnostic[]> {
  const graph: Alias[] = [];
  const bySymbol = new Map<CoreSymbol, Alias>();
  const byScope = new Map<ReferenceScope, Map<CoreSymbol, CoreReference[]>>();
  function node(scope: ReferenceScope, symbol: CoreSymbol): Alias {
    let alias = bySymbol.get(symbol);
    if (!alias) {
      alias = { scope, symbol, outgoing: [], incoming: [] };
      bySymbol.set(symbol, alias);
      graph.push(alias);
    }
    return alias;
  }

  for (const symbol of root.analysis.symbols) if (isAlias(symbol)) node(root, symbol);
  for (let i = 0; i < graph.length; i++) {
    if (cancellation.isCancellationRequested) return [];
    const alias = graph[i];
    let references = byScope.get(alias.scope);
    if (!references) byScope.set(alias.scope, references = aliasReferences(alias.scope));
    for (const reference of references.get(alias.symbol) ?? []) {
      if (cancellation.isCancellationRequested) return [];
      const resolved = await resolver.resolve(alias.scope, reference);
      if (typeof resolved === 'string' || !isAlias(resolved.symbol)) continue;
      const target = node(resolved.scope, resolved.symbol);
      alias.outgoing.push({ reference, target });
      target.incoming.push(alias);
    }
  }

  const groups = components(graph, cancellation);
  if (cancellation.isCancellationRequested) return [];
  return graph.flatMap((alias) => alias.scope === root ? alias.outgoing.flatMap(({ reference, target }) =>
    groups.get(alias) === groups.get(target) ? [{
      code: 'cyclic-typedef',
      message: `Cyclic typedef: '${alias.symbol.name}' depends on '${reference.name}', which refers back to it.`,
      span: reference.span,
    }] : [],
  ) : []);
}
