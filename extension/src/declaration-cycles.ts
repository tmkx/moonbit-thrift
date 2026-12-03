import type { CancellationToken } from 'vscode-languageserver/node';
import type { CoreDiagnostic, CoreReference, CoreSymbol, Span } from './core';
import type { ReferenceResolver, ReferenceScope } from './navigation';

type DeclarationKind = 'typedef' | 'const';

interface Declaration {
  scope: ReferenceScope;
  symbol: CoreSymbol;
  outgoing: { reference: CoreReference; target: Declaration }[];
  incoming: Declaration[];
}

function dependencySpan(symbol: CoreSymbol, kind: DeclarationKind): Span | undefined {
  if (symbol.kind !== kind || symbol.name === '<missing>') return;
  if (kind === 'typedef') return symbol.declared_type ? symbol.type_span ?? undefined : undefined;
  return symbol.value_span ?? undefined;
}

function dependencyReferences(scope: ReferenceScope, kind: DeclarationKind): Map<CoreSymbol, CoreReference[]> {
  const referenceKind = kind === 'typedef' ? 'type' : 'value';
  const references = scope.analysis.references.filter((reference) => reference.kind === referenceKind && !reference.annotation)
    .sort((a, b) => a.span.start - b.span.start);
  const byDeclaration = new Map<CoreSymbol, CoreReference[]>();
  let index = 0;
  for (const symbol of scope.analysis.symbols) {
    const span = dependencySpan(symbol, kind);
    if (!span) continue;
    while (index < references.length && references[index].span.start < span.start) index++;
    const first = index;
    while (index < references.length && references[index].span.end <= span.end) index++;
    byDeclaration.set(symbol, references.slice(first, index));
  }
  return byDeclaration;
}

function components(graph: Declaration[], cancellation: CancellationToken): Map<Declaration, Declaration> {
  // Iterative Kosaraju traversal keeps long dependency chains off the JS call stack.
  const visited = new Set<Declaration>();
  const order: Declaration[] = [];
  for (const declaration of graph) {
    if (visited.has(declaration)) continue;
    visited.add(declaration);
    const stack = [{ declaration, next: 0 }];
    while (stack.length && !cancellation.isCancellationRequested) {
      const entry = stack.at(-1)!;
      const edge = entry.declaration.outgoing[entry.next++];
      if (!edge) {
        order.push(entry.declaration);
        stack.pop();
      } else if (!visited.has(edge.target)) {
        visited.add(edge.target);
        stack.push({ declaration: edge.target, next: 0 });
      }
    }
    if (cancellation.isCancellationRequested) return new Map();
  }

  const result = new Map<Declaration, Declaration>();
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

export async function declarationCycles(
  root: ReferenceScope, kind: DeclarationKind, resolver: ReferenceResolver, cancellation: CancellationToken,
): Promise<CoreDiagnostic[]> {
  const graph: Declaration[] = [];
  const bySymbol = new Map<CoreSymbol, Declaration>();
  const byScope = new Map<ReferenceScope, Map<CoreSymbol, CoreReference[]>>();
  function node(scope: ReferenceScope, symbol: CoreSymbol): Declaration {
    let declaration = bySymbol.get(symbol);
    if (!declaration) {
      declaration = { scope, symbol, outgoing: [], incoming: [] };
      bySymbol.set(symbol, declaration);
      graph.push(declaration);
    }
    return declaration;
  }

  for (const symbol of root.analysis.symbols) if (dependencySpan(symbol, kind)) node(root, symbol);
  for (let i = 0; i < graph.length; i++) {
    if (cancellation.isCancellationRequested) return [];
    const declaration = graph[i];
    let references = byScope.get(declaration.scope);
    if (!references) byScope.set(declaration.scope, references = dependencyReferences(declaration.scope, kind));
    for (const reference of references.get(declaration.symbol) ?? []) {
      if (cancellation.isCancellationRequested) return [];
      const resolved = await resolver.resolve(declaration.scope, reference);
      if (typeof resolved === 'string' || !dependencySpan(resolved.symbol, kind)) continue;
      const target = node(resolved.scope, resolved.symbol);
      declaration.outgoing.push({ reference, target });
      target.incoming.push(declaration);
    }
  }

  const groups = components(graph, cancellation);
  if (cancellation.isCancellationRequested) return [];
  const subject = kind === 'typedef' ? 'typedef' : 'constant';
  return graph.flatMap((declaration) => declaration.scope === root ? declaration.outgoing.flatMap(({ reference, target }) =>
    groups.get(declaration) === groups.get(target) ? [{
      code: `cyclic-${subject}`,
      message: `Cyclic ${subject}: '${declaration.symbol.name}' depends on '${reference.name}', which refers back to it.`,
      span: reference.span,
    }] : [],
  ) : []);
}
