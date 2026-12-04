import type { CancellationToken } from 'vscode-languageserver/node';
import type { CoreReference, CoreSymbol, Span } from './core';
import type { DocumentAnalysis } from './documents';
import { isRecord, type ReferenceResolver, type ReferenceScope, type ResolvedReference } from './navigation';
import type { ThriftDialect } from './diagnostics';

export function annotationTarget(analysis: DocumentAnalysis['analysis'], span: Span): CoreSymbol | undefined {
  let target: CoreSymbol | undefined;
  const visit = (symbols: readonly CoreSymbol[]): void => {
    for (const symbol of symbols) {
      if (symbol.span.start > span.start || symbol.span.end < span.end) continue;
      if (symbol.selection.start >= span.end) target = symbol;
      visit(symbol.children);
    }
  };
  visit(analysis.symbols);
  return target;
}

type AnnotationScope = 'Program' | 'Struct' | 'Union' | 'Exception' | 'ThrownException' | 'Field' |
  'Typedef' | 'Service' | 'Interaction' | 'Function' | 'FunctionParameter' | 'EnumValue' | 'Const' | 'Enum';

export const annotationTargetScopes: Partial<Record<CoreSymbol['kind'], AnnotationScope>> = {
  package: 'Program',
  struct: 'Struct', union: 'Union', exception: 'Exception', field: 'Field', typedef: 'Typedef',
  service: 'Service', interaction: 'Interaction', method: 'Function', parameter: 'FunctionParameter', throw: 'ThrownException',
  enum: 'Enum', 'enum-member': 'EnumValue', const: 'Const',
};

export function annotationsOn(scope: ReferenceScope, symbol: CoreSymbol): CoreReference[] {
  return scope.analysis.references.filter((reference) => reference.annotation && annotationTarget(scope.analysis, reference.span) === symbol);
}

export async function annotationScopeInfo(
  target: ResolvedReference,
  resolver: ReferenceResolver,
  cancellation: CancellationToken,
  dialect: ThriftDialect,
  active = new Set<CoreSymbol>(),
): Promise<{ scopes: Set<AnnotationScope>; transitive: boolean }> {
  const scopes = new Set<AnnotationScope>();
  let transitive = false;
  if (active.has(target.symbol) || active.size >= 64) return { scopes, transitive };
  active.add(target.symbol);
  try {
    for (const reference of annotationsOn(target.scope, target.symbol)) {
      if (cancellation.isCancellationRequested) break;
      const resolved = await resolver.resolve(target.scope, reference);
      if (typeof resolved === 'string') continue;
      const declaration = await resolver.underlyingDeclaration(resolved);
      if (typeof declaration === 'string' || !isRecord(declaration.symbol)) continue;
      const name = declaration.symbol.name as AnnotationScope | 'Transitive';
      const packageSymbol = declaration.scope.analysis.symbols.find((symbol) => symbol.kind === 'package');
      const packageName = packageSymbol?.name.replace(/^(?:"|')|(?:"|')$/g, '');
      const scopeMarker = dialect !== 'fbthrift' || packageName === 'facebook.com/thrift/annotation';
      if (scopeMarker && name === 'Transitive') {
        transitive = true;
        continue;
      }
      if (scopeMarker && (Object.values(annotationTargetScopes).includes(name as AnnotationScope) || name === 'Program')) {
        scopes.add(name as AnnotationScope);
        continue;
      }
      const inherited = await annotationScopeInfo(declaration, resolver, cancellation, dialect, active);
      if (inherited.transitive) for (const scope of inherited.scopes) scopes.add(scope);
    }
  } finally {
    active.delete(target.symbol);
  }
  return { scopes, transitive };
}

export type AnnotationFilter = (declaration: ResolvedReference) => Promise<boolean>;

export function annotationCompletionFilter(
  source: DocumentAnalysis, span: Span, resolver: ReferenceResolver, cancellation: CancellationToken, dialect: ThriftDialect,
): AnnotationFilter | undefined {
  const target = annotationTarget(source.analysis, span);
  const scope = target && annotationTargetScopes[target.kind];
  if (!scope) return;
  return async (declaration) => {
    const { scopes } = await annotationScopeInfo(declaration, resolver, cancellation, dialect);
    return !scopes.size || scopes.has(scope);
  };
}

export async function isDeprecatedResolved(
  source: DocumentAnalysis,
  symbol: CoreSymbol,
  resolver: ReferenceResolver,
): Promise<boolean> {
  if (symbol.deprecated) return true;
  const scope = resolver.scope(source);
  for (const reference of source.analysis.references) {
    if (!reference.annotation || annotationTarget(source.analysis, reference.span) !== symbol) continue;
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
