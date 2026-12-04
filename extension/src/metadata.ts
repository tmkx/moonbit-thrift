import type { CoreReference, CoreSymbol } from './core';
import type { DocumentAnalysis } from './documents';
import type { ReferenceResolver } from './navigation';

export function annotationTarget(analysis: DocumentAnalysis['analysis'], reference: CoreReference): CoreSymbol | undefined {
  let target: CoreSymbol | undefined;
  const visit = (symbols: readonly CoreSymbol[]): void => {
    for (const symbol of symbols) {
      if (symbol.span.start > reference.span.start || symbol.span.end < reference.span.end) continue;
      if (symbol.selection.start >= reference.span.end) target = symbol;
      visit(symbol.children);
    }
  };
  visit(analysis.symbols);
  return target;
}

export function isDeprecated(source: DocumentAnalysis, symbol: CoreSymbol): boolean {
  const trailingStart = Math.max(symbol.selection.end, ...symbol.children.map((child) => child.span.end));
  return /(?:^|[,;(\s])deprecated(?:\s*=|[,;)\s]|$)/i.test(source.document.getText().slice(trailingStart, symbol.span.end));
}

export async function isDeprecatedResolved(
  source: DocumentAnalysis,
  symbol: CoreSymbol,
  resolver: ReferenceResolver,
): Promise<boolean> {
  if (isDeprecated(source, symbol)) return true;
  const scope = resolver.scope(source);
  for (const reference of source.analysis.references) {
    if (!reference.annotation || annotationTarget(source.analysis, reference) !== symbol) continue;
    const resolved = await resolver.resolve(scope, reference);
    if (typeof resolved === 'string') continue;
    const declaration = await resolver.underlyingDeclaration(resolved);
    if (typeof declaration === 'string' || declaration.symbol.name !== 'Deprecated') continue;
    const packageName = declaration.scope.analysis.symbols.find((candidate) => candidate.kind === 'package')?.name
      .replace(/^(?:"|')|(?:"|')$/g, '');
    if (packageName === 'facebook.com/thrift/annotation') return true;
  }
  return false;
}
