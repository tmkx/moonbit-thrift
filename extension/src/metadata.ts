import type { CoreReference, CoreSymbol } from './core';
import type { DocumentAnalysis } from './documents';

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
  if (source.analysis.references.some((reference) => reference.annotation &&
      (reference.name === 'Deprecated' || reference.name.endsWith('.Deprecated')) &&
      annotationTarget(source.analysis, reference) === symbol)) return true;
  const trailingStart = Math.max(symbol.selection.end, ...symbol.children.map((child) => child.span.end));
  return /(?:^|[,;(\s])deprecated(?:\s*=|[,;)\s]|$)/i.test(source.document.getText().slice(trailingStart, symbol.span.end));
}
