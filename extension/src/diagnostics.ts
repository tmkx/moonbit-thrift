import { unwatchFile, watchFile, type StatsListener } from 'node:fs';
import { fileURLToPath } from 'node:url';
import type { CancellationToken, DiagnosticRelatedInformation } from 'vscode-languageserver/node';
import type { CoreDiagnostic, CoreReference, CoreSymbol } from './core';
import { documentKey, documentRange, type DocumentAnalysis } from './documents';
import { isRecord, type ReferenceResolver, type ReferenceScope, type ResolvedReference } from './navigation';
import { declarationCycles } from './declaration-cycles';
import { ValueDiagnostics } from './value-diagnostics';

export interface SemanticDiagnostic extends CoreDiagnostic {
  relatedInformation?: DiagnosticRelatedInformation[];
}

interface ServiceDeclaration {
  scope: ReferenceScope;
  symbol: CoreSymbol;
}

interface MethodDeclaration {
  service: ServiceDeclaration;
  method: CoreSymbol;
}

type AnnotationScope = 'Program' | 'Struct' | 'Union' | 'Exception' | 'ThrownException' | 'Field' |
  'Typedef' | 'Service' | 'Interaction' | 'Function' | 'FunctionParameter' | 'EnumValue' | 'Const' | 'Enum';

const annotationTargetScopes: Partial<Record<CoreSymbol['kind'], AnnotationScope>> = {
  package: 'Program',
  struct: 'Struct', union: 'Union', exception: 'Exception', field: 'Field', typedef: 'Typedef',
  service: 'Service', interaction: 'Interaction', method: 'Function', parameter: 'FunctionParameter', throw: 'ThrownException',
  enum: 'Enum', 'enum-member': 'EnumValue', const: 'Const',
};

function annotationTarget(scope: ReferenceScope, reference: CoreReference): CoreSymbol | undefined {
  let target: CoreSymbol | undefined;
  const visit = (symbols: readonly CoreSymbol[]): void => {
    for (const symbol of symbols) {
      if (symbol.span.start > reference.span.start || symbol.span.end < reference.span.end) continue;
      if (symbol.selection.start >= reference.span.end) target = symbol;
      visit(symbol.children);
    }
  };
  visit(scope.analysis.symbols);
  return target;
}

function annotationsOn(scope: ReferenceScope, symbol: CoreSymbol): CoreReference[] {
  return scope.analysis.references.filter((reference) => reference.annotation && annotationTarget(scope, reference) === symbol);
}

async function annotationScopeInfo(
  target: ResolvedReference,
  resolver: ReferenceResolver,
  cancellation: CancellationToken,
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
      if (name === 'Transitive') {
        transitive = true;
        continue;
      }
      if (Object.values(annotationTargetScopes).includes(name as AnnotationScope) || name === 'Program') {
        scopes.add(name as AnnotationScope);
        continue;
      }
      const inherited = await annotationScopeInfo(declaration, resolver, cancellation, active);
      if (inherited.transitive) for (const scope of inherited.scopes) scopes.add(scope);
    }
  } finally {
    active.delete(target.symbol);
  }
  return { scopes, transitive };
}

async function serviceInheritance(root: ReferenceScope, resolver: ReferenceResolver, cancellation: CancellationToken): Promise<SemanticDiagnostic[]> {
  const diagnostics: SemanticDiagnostic[] = [];
  const checked = new Set<CoreSymbol>();
  const bases: ServiceDeclaration[] = [];
  const derived = new Map<CoreSymbol, ServiceDeclaration[]>();
  for (const service of root.analysis.symbols) {
    if (cancellation.isCancellationRequested) return [];
    if (service.kind !== 'service' || checked.has(service)) continue;
    let scope = root;
    let symbol = service;
    const path: (ServiceDeclaration & { parent: CoreReference })[] = [];
    const positions = new Map<CoreSymbol, number>();
    while (!cancellation.isCancellationRequested && !checked.has(symbol)) {
      const cycleStart = positions.get(symbol);
      if (cycleStart !== undefined) {
        const cycle = path.slice(cycleStart);
        for (const [index, edge] of cycle.entries()) {
          if (edge.scope !== root) continue;
          const names = [edge.symbol.name];
          const shown = Math.min(cycle.length, 12);
          for (let i = 0; i < shown; i++) names.push(cycle[(index + i) % cycle.length].parent.name);
          if (shown < cycle.length) names.push('…', edge.symbol.name);
          diagnostics.push({
            code: 'cyclic-service-inheritance',
            message: `Cyclic service inheritance: ${names.join(' → ')}.`,
            span: edge.parent.span,
          });
        }
        break;
      }
      const parent = scope.serviceParent(symbol);
      if (!parent) {
        // An incomplete extends clause has no reference, but still has a base name in detail.
        if (!symbol.type_span && symbol.detail === 'service') bases.push({ scope, symbol });
        checked.add(symbol);
        break;
      }
      positions.set(symbol, path.length);
      path.push({ scope, symbol, parent });
      const resolved = await resolver.resolve(scope, parent);
      if (typeof resolved === 'string') break;
      let children = derived.get(resolved.symbol);
      if (!children) derived.set(resolved.symbol, children = []);
      children.push({ scope, symbol });
      ({ scope, symbol } = resolved);
    }
    for (const { symbol } of path) checked.add(symbol);
  }

  // Walk from services without an extends clause, so cyclic or unresolved chains are skipped.
  // Keep only the nearest declaration of each method on the current branch.
  const methods = new Map<string, MethodDeclaration>();
  const pending: ({ service: ServiceDeclaration } | { restore: Map<string, MethodDeclaration | undefined> })[] = bases.map((service) => ({ service }));
  while (pending.length) {
    if (cancellation.isCancellationRequested) return [];
    const next = pending.pop()!;
    if ('restore' in next) {
      for (const [name, previous] of next.restore) {
        if (previous) methods.set(name, previous);
        else methods.delete(name);
      }
      continue;
    }
    const { service } = next;
    const restore = new Map<string, MethodDeclaration | undefined>();
    for (const method of service.symbol.children) {
      const { name } = method;
      if (restore.has(name)) continue; // The core already reports duplicates within this service.
      const inherited = methods.get(name);
      restore.set(name, inherited);
      methods.set(name, { service, method });
      if (!inherited || service.scope !== root) continue;
      const ancestor = inherited.service.symbol.name;
      const document = inherited.service.scope.document;
      diagnostics.push({
        code: 'duplicate-inherited-method-name',
        message: `RPC method '${name}' conflicts with an inherited method from service '${ancestor}'.`,
        span: method.selection,
        relatedInformation: [{
          location: { uri: document.uri, range: documentRange(document, inherited.method.selection) },
          message: `Inherited RPC method '${ancestor}.${name}' declared here.`,
        }],
      });
    }
    pending.push({ restore });
    for (const child of derived.get(service.symbol) ?? []) pending.push({ service: child });
  }
  return diagnostics.sort((a, b) => a.span.start - b.span.start);
}

function unionFields({ document }: DocumentAnalysis, union: CoreSymbol): SemanticDiagnostic[] {
  const diagnostics: SemanticDiagnostic[] = [];
  let firstDefault: CoreSymbol | undefined;
  for (const field of union.children) {
    if (field.required_span) {
      diagnostics.push({
        code: 'union-required-field',
        message: `Union members are implicitly optional; 'required' is ignored.`,
        span: field.required_span,
        severity: 'warning',
      });
    }
    if (!field.value_span) continue;
    if (firstDefault?.value_span) {
      diagnostics.push({
        code: 'union-multiple-defaults',
        message: `Union '${union.name}' can have only one default value.`,
        span: field.value_span,
        relatedInformation: [{
          location: { uri: document.uri, range: documentRange(document, firstDefault.value_span) },
          message: `The first default value is on '${firstDefault.name}'.`,
        }],
      });
    } else {
      firstDefault = field;
    }
  }
  return diagnostics;
}

export async function validateReferences(
  source: DocumentAnalysis,
  resolver: ReferenceResolver,
  cancellation: CancellationToken,
): Promise<SemanticDiagnostic[]> {
  const root = resolver.scope(source);
  const values = new ValueDiagnostics(resolver, cancellation);
  const diagnostics: SemanticDiagnostic[] = [];
  if (source.document.uri.startsWith('file:')) {
    const included = new Map<string, typeof root.analysis.includes[number]>();
    for (const entry of root.analysis.includes) {
      if (cancellation.isCancellationRequested) return [];
      const target = entry.path ? await resolver.include(root, entry.path) : undefined;
      if (entry.path && !target) {
        diagnostics.push({ code: 'unresolved-include', message: `Cannot find include '${entry.path}'.`, span: entry.span });
      } else if (target) {
        const key = `${entry.prefix}:${documentKey(target.document.uri)}`;
        const first = included.get(key);
        if (first && (await resolver.includeTargets(root, entry.prefix)).targets.size === 1) {
          diagnostics.push({
            code: 'redundant-include',
            message: `Include '${entry.path}' is redundant; the same file is already included as '${first.path}'.`,
            span: entry.span,
            severity: 'warning',
            relatedInformation: [{
              location: { uri: source.document.uri, range: documentRange(source.document, first.span) },
              message: 'First include of this file.',
            }],
          });
        } else {
          included.set(key, entry);
        }
      }
    }
  }
  for (const [prefix, paths] of root.includesByPrefix) {
    if (paths.size < 2) continue;
    const { targets } = await resolver.includeTargets(root, prefix);
    if (targets.size < 2) continue;
    const [first, second] = targets.values();
    for (const entry of targets.values()) {
      if (cancellation.isCancellationRequested) return [];
      const other = entry === first ? second : first;
      diagnostics.push({
        code: 'ambiguous-include-prefix',
        message: `Include '${entry.path}' and '${other.path}' both use the prefix '${prefix}'.`,
        span: entry.span,
        relatedInformation: [{
          location: { uri: source.document.uri, range: documentRange(source.document, other.span) },
          message: `Conflicting include '${other.path}' is declared here.`,
        }],
      });
    }
  }
  for (const reference of root.analysis.references) {
    if (cancellation.isCancellationRequested) return [];
    const resolved = await resolver.resolve(root, reference);
    if (resolved === 'unresolved') {
      diagnostics.push({
        code: reference.annotation ? 'unresolved-annotation' : `unresolved-${reference.kind}`,
        message: reference.annotation
          ? `Cannot resolve annotation '${reference.name}'.`
          : `Cannot resolve ${reference.kind} '${reference.name}'.`,
        span: reference.span,
      });
    } else if (reference.annotation && typeof resolved !== 'string') {
      const declaration = await resolver.underlyingDeclaration(resolved);
      if (typeof declaration === 'string' || !isRecord(declaration.symbol)) {
        diagnostics.push({
          code: 'invalid-annotation-type',
          message: `Annotation '${reference.name}' must resolve to a struct, union, or exception.`,
          span: reference.span,
        });
        continue;
      }
      const target = annotationTarget(root, reference);
      const targetScope = target && annotationTargetScopes[target.kind];
      if (target && targetScope) {
        const allowed = await annotationScopeInfo(declaration, resolver, cancellation);
        if (allowed.scopes.size && !allowed.scopes.has(targetScope)) {
          diagnostics.push({
            code: 'invalid-annotation-scope',
            message: `Annotation '${reference.name}' cannot be applied to a ${target.kind}; allowed scopes: ${[...allowed.scopes].join(', ')}.`,
            span: reference.span,
          });
        }
      }
    } else if (typeof resolved !== 'string' && root.analysis.symbols.some((symbol) => symbol.kind === 'service' &&
      symbol.children.some((child) => child.kind === 'performs' && child.type_span?.start === reference.span.start)) &&
      resolved.symbol.kind !== 'interaction') {
      diagnostics.push({
        code: 'invalid-performs-type',
        message: `'${reference.name}' is not an interaction.`,
        span: reference.span,
      });
    } else if (typeof resolved !== 'string' && reference.kind === 'value') {
      const diagnostic = await values.reference(root, reference, resolved);
      if (diagnostic) diagnostics.push(diagnostic);
    }
  }
  for (const literal of root.analysis.value_literals) {
    if (cancellation.isCancellationRequested) return [];
    diagnostics.push(...await values.literal(root, literal));
  }
  for (const symbol of root.analysis.symbols) {
    if (cancellation.isCancellationRequested) return [];
    if (symbol.kind === 'union') diagnostics.push(...unionFields(root, symbol));
    if (symbol.kind !== 'service') continue;
    for (const method of symbol.children) {
      if (cancellation.isCancellationRequested) return [];
      const oneway = method.oneway;
      if (oneway?.nonvoid_return) {
        diagnostics.push({ code: 'oneway-nonvoid-return', message: 'Oneway methods should return void.', span: oneway.nonvoid_return, severity: 'warning' });
      }
      if (oneway?.throws_clause) {
        diagnostics.push({ code: 'oneway-throws', message: 'Oneway methods cannot throw exceptions.', span: oneway.throws_clause });
      }
      for (const field of method.children) {
        if (cancellation.isCancellationRequested) return [];
        if (field.kind !== 'throw' || !field.type_span || await resolver.isExceptionType(root, field) !== false) continue;
        diagnostics.push({ code: 'invalid-throws-type', message: `'${field.detail}' is not an exception type.`, span: field.type_span });
      }
    }
  }
  diagnostics.push(...await serviceInheritance(root, resolver, cancellation));
  diagnostics.push(...await declarationCycles(root, 'typedef', resolver, cancellation));
  diagnostics.push(...await declarationCycles(root, 'const', resolver, cancellation));
  return diagnostics;
}

interface Dependency {
  sources: Set<string>;
  listener: StatsListener;
}

export class IncludeDependencies {
  private readonly bySource = new Map<string, Set<string>>();
  private readonly byTarget = new Map<string, Dependency>();

  constructor(private readonly schedule: (uri: string) => void) {}

  watch(source: string, target: string): void {
    let targets = this.bySource.get(source);
    if (!targets) this.bySource.set(source, targets = new Set());
    if (targets.has(target)) return;
    targets.add(target);
    let dependency = this.byTarget.get(target);
    if (!dependency) {
      const listener: StatsListener = (current, previous) => {
        // A missing file can emit an initial zero-to-zero event; it did not change.
        if (current.nlink || previous.nlink) this.changed(target);
      };
      this.byTarget.set(target, dependency = { sources: new Set(), listener });
      // Watching the actual candidate also covers files outside the workspace and paths not yet created.
      watchFile(fileURLToPath(target), { interval: 750, persistent: false }, listener);
    }
    dependency.sources.add(source);
  }

  keep(source: string, current: ReadonlySet<string>): void {
    const targets = this.bySource.get(source);
    if (!targets) return;
    for (const target of targets) {
      if (current.has(target)) continue;
      targets.delete(target);
      const dependency = this.byTarget.get(target)!;
      dependency.sources.delete(source);
      if (!dependency.sources.size) {
        unwatchFile(fileURLToPath(target), dependency.listener);
        this.byTarget.delete(target);
      }
    }
    if (!targets.size) this.bySource.delete(source);
  }

  changed(uri: string): void {
    if (!uri.startsWith('file:')) return;
    const target = documentKey(uri);
    for (const dependent of this.byTarget.get(target)?.sources ?? []) {
      // Opening, editing, or closing a source already refreshes its own diagnostics.
      if (dependent !== uri) this.schedule(dependent);
    }
  }

  clear(): void {
    for (const source of this.bySource.keys()) this.keep(source, new Set());
  }
}
