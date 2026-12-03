import type { CancellationToken } from 'vscode-languageserver/node';
import type { CoreDiagnostic, CoreReference, CoreSymbol, Span, ValueContext, ValueLiteral, ValueType } from './core';
import { isRecord, type ReferenceResolver, type ReferenceScope, type ResolvedReference } from './navigation';

const integerBits = new Map([['i8', 8n], ['byte', 8n], ['i16', 16n], ['i32', 32n], ['i64', 64n]]);

function displayType(type: ValueType): string {
  return type.args.length ? `${type.name}<${type.args.map(displayType).join(', ')}>` : type.name;
}

function checkLiteral(literal: ValueLiteral, type: ValueType, declaration?: CoreSymbol): CoreDiagnostic | undefined {
  const { kind, span } = literal;
  if (declaration) {
    if (isRecord(declaration) && kind !== 'map') {
      return { code: 'value-type-mismatch', message: `Expected a record literal for '${declaration.name}', got a ${kind} literal.`, span };
    }
    return;
  }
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

interface ScopedContext {
  scope: ReferenceScope;
  context: ValueContext;
}

type ValueEntry = { span: Span; context: ValueContext } & ({ literal: ValueLiteral } | { reference: CoreReference });

function atPath({ scope, context }: ScopedContext, path: ValueContext['path']): ScopedContext {
  return path.length ? { scope, context: { ...context, path: [...context.path, ...path] } } : { scope, context };
}

function hasSyntaxError(scope: ReferenceScope, range: Span): boolean {
  return scope.analysis.diagnostics.some(({ span }) => span.start < range.end && span.end > range.start);
}

export class ValueDiagnostics {
  private readonly byScope = new Map<ReferenceScope, ValueEntry[]>();

  constructor(private readonly resolver: ReferenceResolver, private readonly cancellation: CancellationToken) {}

  private entries(scope: ReferenceScope): ValueEntry[] {
    let entries = this.byScope.get(scope);
    if (!entries) {
      entries = scope.analysis.value_literals.map((literal) => ({ span: literal.span, context: literal.context, literal }));
      for (const reference of scope.analysis.references) {
        if (reference.kind !== 'value' || !reference.value_context) continue;
        entries.push({ span: reference.span, context: reference.value_context, reference });
      }
      entries.sort((a, b) => a.span.start - b.span.start || b.span.end - a.span.end);
      this.byScope.set(scope, entries);
    }
    return entries;
  }

  async literal(scope: ReferenceScope, literal: ValueLiteral): Promise<CoreDiagnostic[]> {
    if (hasSyntaxError(scope, literal.span)) return [];
    const expected = await this.resolver.expectedType(scope, literal.context);
    if (!expected) return [];
    const record = expected.declaration?.symbol;
    const diagnostic = checkLiteral(literal, expected.type, record);
    if (diagnostic) return [diagnostic];
    if (!isRecord(record) || !literal.fields) return [];
    const known = new Set(record.children.map((field) => field.name));
    const seen = new Set<string>();
    const diagnostics: CoreDiagnostic[] = (literal.non_field_keys ?? []).map((span) => ({
      code: 'invalid-record-key', message: `Keys in ${record.name} literals must be field names.`, span,
    }));
    for (const { name, span } of literal.fields) {
      if (seen.has(name)) {
        diagnostics.push({ code: 'duplicate-record-field', message: `Duplicate field '${name}' in ${record.name} literal.`, span });
      } else if (!known.has(name)) {
        diagnostics.push({ code: 'unknown-record-field', message: `${record.name} has no field '${name}'.`, span });
      }
      seen.add(name);
    }
    return diagnostics.sort((a, b) => a.span.start - b.span.start);
  }

  async reference(scope: ReferenceScope, ref: CoreReference, value: ResolvedReference): Promise<CoreDiagnostic | undefined> {
    if (value.symbol.kind !== 'const' || !ref.value_context) return;
    const active = new Set<CoreSymbol>();
    let remaining = 4096;
    const visit = async (value: ResolvedReference, destination: ScopedContext, producers: ScopedContext[]): Promise<CoreDiagnostic | undefined> => {
      const { scope, symbol } = value;
      const span = symbol.value_span;
      if (symbol.kind !== 'const' || !span || active.has(symbol) || active.size >= 128 || !remaining ||
          hasSyntaxError(scope, span) || this.cancellation.isCancellationRequested) return;
      const entries = this.entries(scope);
      let start = 0;
      let end = entries.length;
      while (start < end) {
        const mid = (start + end) >>> 1;
        if (entries[mid].span.start < span.start) start = mid + 1;
        else end = mid;
      }
      active.add(symbol);
      try {
        for (let i = start; i < entries.length && entries[i].span.start < span.end; i++) {
          if (!remaining || this.cancellation.isCancellationRequested) return;
          remaining--;
          const entry = entries[i];
          const path = entry.context.path;
          const target = atPath(destination, path);
          const expected = await this.resolver.expectedType(target.scope, target.context);
          const declaration = expected?.declaration?.symbol;
          if (!expected || (declaration && !isRecord(declaration))) continue;
          const origins = [...producers.map((producer) => atPath(producer, path)), { scope, context: entry.context }];
          if ('reference' in entry) {
            const resolved = await this.resolver.resolve(scope, entry.reference);
            if (typeof resolved !== 'string') {
              const problem = await visit(resolved, target, origins);
              if (problem) return problem;
            }
            continue;
          }
          const problem = checkLiteral(entry.literal, expected.type, declaration);
          if (!problem) continue;
          // Do not echo a mismatch already present in the source or an intermediate assignment.
          let valid = true;
          for (const origin of origins) {
            const original = await this.resolver.expectedType(origin.scope, origin.context);
            const originalDeclaration = original?.declaration?.symbol;
            if (!original || (originalDeclaration && !isRecord(originalDeclaration)) || checkLiteral(entry.literal, original.type, originalDeclaration)) {
              valid = false;
              break;
            }
          }
          if (valid) return problem;
        }
      } finally {
        active.delete(symbol);
      }
    };
    const problem = await visit(value, { scope, context: ref.value_context }, []);
    if (problem) return { ...problem, span: ref.span, message: `Constant '${ref.name}': ${problem.message}` };
  }
}
