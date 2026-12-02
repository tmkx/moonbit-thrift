import { unwatchFile, watchFile, type StatsListener } from 'node:fs';
import { fileURLToPath } from 'node:url';
import type { CancellationToken } from 'vscode-languageserver/node';
import type { CoreDiagnostic, CoreSymbol, ValueLiteral, ValueType } from './core';
import { documentKey, type DocumentAnalysis } from './documents';
import type { ReferenceResolver, ReferenceScope } from './navigation';

const integerBits = new Map([['i8', 8n], ['byte', 8n], ['i16', 16n], ['i32', 32n], ['i64', 64n]]);

function displayType(type: ValueType): string {
  return type.args.length ? `${type.name}<${type.args.map(displayType).join(', ')}>` : type.name;
}

function checkLiteral(literal: ValueLiteral, type: ValueType): CoreDiagnostic | undefined {
  const { kind, span } = literal;
  let matches: boolean;
  const bits = integerBits.get(type.name);
  if (bits !== undefined && kind === 'integer') {
    const number = /^([+-]?)(0[xX][0-9a-fA-F]+|\d+)$/.exec(literal.text);
    if (!number) return;
    const magnitude = BigInt(number[2]);
    const limit = 1n << (bits - 1n);
    if (number[1] === '-' ? magnitude > limit : magnitude >= limit) {
      return { code: 'integer-out-of-range', message: `Integer literal is out of range for ${type.name}.`, span };
    }
    return;
  }
  switch (type.name) {
    case 'byte': case 'i8': case 'i16': case 'i32': case 'i64': case 'bool':
      matches = kind === 'integer'; break;
    case 'double': matches = kind === 'integer' || kind === 'double'; break;
    case 'string': case 'binary': case 'uuid':
      matches = kind === 'string'; break;
    case 'list': case 'set': matches = kind === 'list'; break;
    case 'map': matches = kind === 'map'; break;
    default: return;
  }
  if (!matches) {
    return { code: 'value-type-mismatch', message: `Expected a ${displayType(type)} value, got a ${kind} literal.`, span };
  }
}

export async function validateReferences(
  source: DocumentAnalysis,
  resolver: ReferenceResolver,
  cancellation: CancellationToken,
): Promise<CoreDiagnostic[]> {
  async function isException(scope: ReferenceScope, symbol: CoreSymbol): Promise<boolean | undefined> {
    if (!symbol.type_span) return undefined;
    const target = await resolver.underlyingType(scope, scope.referenceStartingAt(symbol.type_span.start));
    if (target === 'unverified') return undefined;
    return target !== 'builtin' && target.symbol.kind === 'exception';
  }

  const root = resolver.scope(source);
  const diagnostics: CoreDiagnostic[] = [];
  if (source.document.uri.startsWith('file:')) {
    for (const entry of root.analysis.includes) {
      if (cancellation.isCancellationRequested) return [];
      if (entry.path && !await resolver.include(root, entry.path)) {
        diagnostics.push({ code: 'unresolved-include', message: `Cannot find include '${entry.path}'.`, span: entry.span });
      }
    }
  }
  for (const reference of root.analysis.references) {
    if (cancellation.isCancellationRequested) return [];
    if (await resolver.resolve(root, reference) === 'unresolved') {
      diagnostics.push({
        code: `unresolved-${reference.kind}`,
        message: `Cannot resolve ${reference.kind} '${reference.name}'.`,
        span: reference.span,
      });
    }
  }
  for (const literal of root.analysis.value_literals) {
    if (cancellation.isCancellationRequested) return [];
    if (root.analysis.diagnostics.some(({ span }) => span.start < literal.span.end && span.end > literal.span.start)) continue;
    const expected = await resolver.expectedType(root, literal.context);
    if (!expected || expected.declaration) continue;
    const diagnostic = checkLiteral(literal, expected.type);
    if (diagnostic) diagnostics.push(diagnostic);
  }
  for (const service of root.analysis.symbols) {
    if (service.kind !== 'service') continue;
    for (const method of service.children) {
      for (const field of method.children) {
        if (cancellation.isCancellationRequested) return [];
        if (field.kind !== 'throw' || !field.type_span || await isException(root, field) !== false) continue;
        diagnostics.push({ code: 'invalid-throws-type', message: `'${field.detail}' is not an exception type.`, span: field.type_span });
      }
    }
  }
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
