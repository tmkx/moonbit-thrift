import type { CancellationToken } from 'vscode-languageserver/node';
import type { CoreDiagnostic, CoreReference, CoreSymbol, Span, ValueContext, ValueLiteral, ValueType } from './core';
import type { SemanticDiagnostic, ThriftDialect } from './diagnostics';
import { documentRange } from './documents';
import { compatibleTypes, isRecord, type ReferenceResolver, type ReferenceScope, type ResolvedReference, type ScopedType } from './navigation';

const integerBits = new Map([['i8', 8n], ['byte', 8n], ['i16', 16n], ['i32', 32n], ['i64', 64n]]);
const enumBits = 32n;
const uuid = '[0-9a-f]{8}-(?:[0-9a-f]{4}-){3}[0-9a-f]{12}';
const uuidLiteral = new RegExp('^(?:' + uuid + '|\\{' + uuid + '\\})$', 'i');

function integerValue(text: string, dialect: ThriftDialect): bigint | undefined {
  const parsed = /^([+-]?)(0[xX][0-9a-fA-F]+|0[bB][01]+|0o[0-7]+|\d+)$/.exec(text);
  if (!parsed) return;
  let digits = parsed[2];
  if ((dialect === 'apache' && /^0[bBoX]/.test(digits)) ||
      (dialect === 'thriftgo' && (/^0[bBX]/.test(digits) || (parsed[1] && /^0[ox]/.test(digits)))) ||
      (dialect === 'fbthrift' && digits.startsWith('0o'))) return;
  if ((dialect === 'fbthrift' || dialect === 'thriftgo') && /^0\d/.test(digits)) {
    if (!/^0[0-7]+$/.test(digits)) return;
    digits = '0o' + digits.slice(1);
  }
  const magnitude = BigInt(digits);
  return parsed[1] === '-' ? -magnitude : magnitude;
}

function doubleValue(kind: string, text: string, dialect: ThriftDialect): number | undefined {
  if (kind === 'double') return Number(text);
  if (kind !== 'integer') return;
  const value = integerValue(text, dialect);
  if (value !== undefined) return Number(value);
}

function fitsInteger(value: bigint, bits: bigint): boolean {
  const limit = 1n << (bits - 1n);
  return value >= -limit && value < limit;
}

function displayType(type: ValueType): string {
  return type.args.length ? `${type.name}<${type.args.map(displayType).join(', ')}>` : type.name;
}

function isEnum(symbol?: CoreSymbol): boolean {
  return symbol?.kind === 'enum' && symbol.detail !== 'senum';
}

async function checkEnumMember(
  resolver: ReferenceResolver, dialect: ThriftDialect, ref: CoreReference, value: ResolvedReference, expected?: ScopedType,
): Promise<CoreDiagnostic | undefined> {
  if (value.symbol.kind !== 'enum-member' || !expected) return;
  const { type, declaration } = expected;
  if (declaration && isEnum(declaration.symbol)) {
    const member = declaration.symbol.children.find(({ name }) => name === value.symbol.name);
    if (!member || !await resolver.sameDeclaration(value, { scope: declaration.scope, symbol: member })) {
      return { code: 'value-type-mismatch', message: `Expected a member of enum '${declaration.symbol.name}', got '${ref.name}'.`, span: ref.span };
    }
  } else if (isRecord(declaration?.symbol) || declaration?.symbol.detail === 'senum' ||
      (!declaration && (type.args.length || ['string', 'binary', 'uuid', 'slist'].includes(type.name)))) {
    return { code: 'value-type-mismatch', message: `Expected a ${displayType(type)} value, got enum member '${ref.name}'.`, span: ref.span };
  }
  const number = value.symbol.enum_value;
  if (declaration || number == null) return;
  const bits = integerBits.get(type.name);
  if (bits !== undefined && !fitsInteger(BigInt(number), bits)) {
    return { code: 'integer-out-of-range', message: `Enum member '${ref.name}' is out of range for ${type.name}.`, span: ref.span };
  }
  if (dialect === 'fbthrift' && type.name === 'float' && Math.fround(number) !== number) {
    return { code: 'lossy-integer-conversion', message: `Enum member '${ref.name}' cannot be represented exactly as float.`, span: ref.span };
  }
}

function checkable(symbol?: CoreSymbol): boolean {
  return !symbol || isRecord(symbol) || symbol.kind === 'enum';
}

function checkIntegerRange({ text, span }: ValueLiteral, bits: bigint, target: string, dialect: ThriftDialect): CoreDiagnostic | undefined {
  const value = integerValue(text, dialect);
  if (value !== undefined && !fitsInteger(value, bits)) {
    return { code: 'integer-out-of-range', message: `Integer literal is out of range for ${target}.`, span };
  }
}

function emptyContainerSource(literal: ValueLiteral, type: ValueType): string | undefined {
  if (literal.elements?.length !== 0 || (literal.context.initializer && !literal.context.path.length)) return;
  if (type.name === 'map' && literal.kind === 'list') return 'list';
  if ((type.name === 'list' || type.name === 'set') && literal.kind === 'map') return 'map';
}

function checkLiteral(literal: ValueLiteral, type: ValueType, declaration: CoreSymbol | undefined, dialect: ThriftDialect): CoreDiagnostic | undefined {
  const { span, text } = literal;
  const kind = literal.kind === 'boolean' && dialect !== 'fbthrift' ? 'integer' : literal.kind;
  if (declaration) {
    if (isRecord(declaration) && kind !== 'map') {
      return { code: 'value-type-mismatch', message: `Expected a record literal for '${declaration.name}', got a ${kind} literal.`, span };
    }
    if (isEnum(declaration)) {
      // Integers are accepted, but enum values are written as signed 32-bit integers.
      if (kind === 'integer') return checkIntegerRange(literal, enumBits, `enum '${declaration.name}'`, dialect);
      return { code: 'value-type-mismatch', message: `Expected an enum member or integer for '${declaration.name}', got a ${kind} literal.`, span };
    }
    if (declaration.kind === 'enum' && declaration.detail === 'senum') {
      if (kind === 'string') return;
      return { code: 'value-type-mismatch', message: `Expected a string value for senum '${declaration.name}', got a ${kind} literal.`, span };
    }
    return;
  }
  let matches: boolean;
  const bits = integerBits.get(type.name);
  if (bits !== undefined && kind === 'integer') return checkIntegerRange(literal, bits, type.name, dialect);
  switch (type.name) {
    case 'byte': case 'i8': case 'i16': case 'i32': case 'i64':
      matches = kind === 'integer'; break;
    case 'bool': matches = kind === 'integer' || kind === 'boolean'; break;
    case 'float': case 'double': {
      const number = doubleValue(kind, text, dialect);
      if (number !== undefined) {
        const converted = type.name === 'float' ? Math.fround(number) : number;
        if (!Number.isFinite(converted)) {
          return { code: `${type.name}-out-of-range`, message: `Numeric literal is out of range for ${type.name}.`, span };
        }
        if (dialect === 'fbthrift' && kind === 'integer' && BigInt(converted) !== integerValue(text, dialect)) {
          return { code: 'lossy-integer-conversion', message: `Integer literal cannot be represented exactly as ${type.name}.`, span };
        }
      }
      matches = number !== undefined;
      break;
    }
    case 'uuid':
      if (kind === 'string' && !uuidLiteral.test(literal.text)) {
        return { code: 'invalid-uuid', message: 'Expected a UUID in 8-4-4-4-12 hexadecimal format.', span };
      }
      matches = kind === 'string'; break;
    case 'string': case 'binary':
      matches = kind === 'string'; break;
    case 'list': case 'set': case 'slist': matches = kind === 'list'; break;
    case 'map': matches = kind === 'map'; break;
    default: return;
  }
  if (!matches) {
    if (dialect === 'fbthrift' && emptyContainerSource(literal, type)) return;
    return { code: 'value-type-mismatch', message: `Expected a ${displayType(type)} value, got a ${kind} literal.`, span };
  }
}

interface ScopedContext {
  scope: ReferenceScope;
  context: ValueContext;
}

type ValueEntry = { span: Span; context: ValueContext } & ({ literal: ValueLiteral } | { reference: CoreReference });

type ScalarInput = { kind: string; text: string; bytes?: number[] | null; span: Span };

interface ValueComparison {
  active: Set<CoreSymbol>;
  remaining: number;
  intern(value: readonly (string | number)[]): number;
}

async function checkEntry(
  resolver: ReferenceResolver, dialect: ThriftDialect, entry: ValueEntry, expected: ScopedType, value?: ResolvedReference,
): Promise<CoreDiagnostic | undefined> {
  if ('literal' in entry) return checkLiteral(entry.literal, expected.type, expected.declaration?.symbol, dialect);
  if (value) return checkEnumMember(resolver, dialect, entry.reference, value, expected);
}

function atPath({ scope, context }: ScopedContext, path: ValueContext['path']): ScopedContext {
  return path.length ? { scope, context: { ...context, path: [...context.path, ...path] } } : { scope, context };
}

function hasSyntaxError(scope: ReferenceScope, range: Span): boolean {
  return scope.analysis.diagnostics.some(({ span }) => span.start < range.end && span.end > range.start);
}

export class ValueDiagnostics {
  private readonly byScope = new Map<ReferenceScope, ValueEntry[]>();

  constructor(
    private readonly resolver: ReferenceResolver,
    private readonly cancellation: CancellationToken,
    private readonly dialect: ThriftDialect,
  ) {}

  async acceptsFieldReplacement(scope: ReferenceScope, literal: ValueLiteral,
    field: { name: string; span: Span }, replacement: string): Promise<boolean> {
    const range = literal.elements?.find(({ key }) => key?.start === field.span.start && key.end === field.span.end)?.value;
    if (!range) return true;
    const position = literal.context.path.length;
    for (const entry of this.entries(scope)) {
      if (this.cancellation.isCancellationRequested) return false;
      if (entry.span.start < range.start) continue;
      if (entry.span.start >= range.end) break;
      const original = 'literal' in entry ? entry.literal.outer_context ?? entry.context : entry.context;
      if (original.path[position] !== 'field:' + field.name) continue;
      const context: ValueContext = { ...original, path: [...original.path] };
      context.path[position] = `field:${replacement}`;
      const expected = await this.resolver.expectedType(scope, context);
      if (!expected) continue;
      if ('literal' in entry) {
        if (entry.literal.outer_context) {
          const actual = await this.resolver.expectedType(scope, entry.literal.context);
          if (actual && await compatibleTypes(this.resolver, expected, actual) === false) return false;
        }
        if (checkLiteral(entry.literal, expected.type, expected.declaration?.symbol, this.dialect)) return false;
      } else {
        const ref = { ...entry.reference, value_context: context };
        const value = await this.resolver.resolve(scope, ref);
        if (typeof value !== 'string') {
          const problem = await this.reference(scope, ref, value);
          if (problem && problem.severity !== 'warning') return false;
        }
      }
    }
    return true;
  }

  async integerAt(scope: ReferenceScope, span: Span): Promise<bigint | undefined> {
    const entry = this.entryAt(scope, span);
    if (!entry || hasSyntaxError(scope, span)) return;
    const input = 'literal' in entry ? entry.literal : { kind: 'reference', text: entry.reference.name, span };
    const value = await this.scalar(scope, input);
    return value?.kind === 'integer' ? integerValue(value.text, this.dialect) : undefined;
  }

  async collectionAt(scope: ReferenceScope, span: Span, kind: 'list' | 'map'): Promise<{
    scope: ReferenceScope; literal: ValueLiteral;
  } | undefined> {
    const visited = new Set<CoreSymbol>();
    while (!this.cancellation.isCancellationRequested) {
      const entry = this.entryAt(scope, span);
      if (!entry) return;
      if ('literal' in entry) {
        if (entry.literal.kind === kind && !entry.literal.outer_context) return { scope, literal: entry.literal };
        return;
      }
      const target = await this.resolver.resolve(scope, entry.reference);
      if (typeof target === 'string') return;
      const { symbol } = target;
      if (symbol.kind !== 'const' || !symbol.value_span || visited.has(symbol) || visited.size >= 128) return;
      const expected = await this.resolver.expectedType(scope, entry.context);
      const actual = await this.resolver.declaredType(target.scope, symbol);
      if (!actual || actual.type.name !== kind || (expected && await compatibleTypes(this.resolver, expected, actual) === false)) return;
      visited.add(symbol);
      scope = target.scope;
      span = symbol.value_span;
    }
  }

  private enumMembership(value: Pick<ValueLiteral, 'kind' | 'text' | 'span'>, symbol?: CoreSymbol): CoreDiagnostic | undefined {
    if (this.dialect !== 'fbthrift' || !symbol || !isEnum(symbol) || value.kind !== 'integer') return;
    const number = integerValue(value.text, this.dialect);
    if (number === undefined || symbol.children.some(({ enum_value }) => enum_value != null && BigInt(enum_value) === number)) return;
    return { code: 'unknown-enum-value', message: `Enum '${symbol.name}' has no member with value ${number}.`,
      span: value.span, severity: 'warning' };
  }

  private entries(scope: ReferenceScope): ValueEntry[] {
    let entries = this.byScope.get(scope);
    if (!entries) {
      entries = scope.analysis.value_literals.filter((literal) => !literal.incomplete)
        .map((literal) => ({ span: literal.span, context: literal.context, literal }));
      for (const reference of scope.analysis.references) {
        if (reference.kind !== 'value' || !reference.value_context) continue;
        entries.push({ span: reference.span, context: reference.value_context, reference });
      }
      entries.sort((a, b) => a.span.start - b.span.start || b.span.end - a.span.end);
      this.byScope.set(scope, entries);
    }
    return entries;
  }

  private entryAt(scope: ReferenceScope, span: Span): ValueEntry | undefined {
    const entries = this.entries(scope);
    let start = 0;
    let end = entries.length;
    while (start < end) {
      const mid = (start + end) >>> 1;
      if (entries[mid].span.start < span.start) start = mid + 1;
      else end = mid;
    }
    for (let index = start; entries[index]?.span.start === span.start; index++) {
      if (entries[index].span.end === span.end) return entries[index];
    }
  }

  private async scalar(
    scope: ReferenceScope, key: ScalarInput, active = new Set<CoreSymbol>(),
  ): Promise<(Pick<ValueLiteral, 'kind' | 'text' | 'bytes'> & { member?: ResolvedReference; declared?: ScopedType }) | undefined> {
    if (this.cancellation.isCancellationRequested) return;
    if (key.kind === 'string' || key.kind === 'integer' || key.kind === 'double' || key.kind === 'boolean') {
      return { kind: key.kind, text: key.text, bytes: key.bytes };
    }
    const ref = scope.referenceStartingAt(key.span.start);
    if (!ref || ref.kind !== 'value' || ref.span.end !== key.span.end) return;
    const resolved = await this.resolver.resolve(scope, ref);
    if (typeof resolved === 'string') return;
    const { symbol } = resolved;
    if (symbol.kind === 'enum-member' && symbol.enum_value != null) {
      return { kind: 'integer', text: String(symbol.enum_value), member: resolved };
    }
    if (symbol.kind !== 'const' || !symbol.value_span || active.has(symbol) || active.size >= 128 || hasSyntaxError(resolved.scope, symbol.value_span)) return;
    const entry = this.entryAt(resolved.scope, symbol.value_span);
    const expected = await this.resolver.declaredType(resolved.scope, symbol);
    if (!entry || !expected || !checkable(expected.declaration?.symbol)) return;
    active.add(symbol);
    try {
      const source = 'literal' in entry ? entry.literal : { kind: 'reference', text: entry.reference.name, span: entry.span };
      const scalar = await this.scalar(resolved.scope, source, active);
      if (!scalar || checkLiteral({ ...scalar, span: entry.span, context: entry.context }, expected.type, expected.declaration?.symbol, this.dialect)) return;
      if (scalar.member && await checkEnumMember(this.resolver, this.dialect, { name: ref.name, kind: 'value', span: entry.span }, scalar.member, expected)) return;
      return { ...scalar, declared: expected };
    } finally {
      active.delete(symbol);
    }
  }

  private async mapKeys(scope: ReferenceScope, literal: ValueLiteral): Promise<SemanticDiagnostic[]> {
    const keys = literal.literal_keys;
    if (!keys || keys.length < 2) return [];
    const expected = await this.resolver.expectedType(scope, { ...literal.context, path: [...literal.context.path, 'key'] });
    if (!expected) return [];
    const target = expected.declaration?.symbol;
    if (target ? !isEnum(target) : !integerBits.has(expected.type.name) &&
        !['bool', 'float', 'double', 'string', 'binary'].includes(expected.type.name)) return [];

    const diagnostics: SemanticDiagnostic[] = [];
    const seen = new Map<string | bigint | number, Span>();
    for (const key of keys) {
      if (this.cancellation.isCancellationRequested) return [];
      const value = await this.scalarKey(scope, key, expected, literal.context);
      if (value === undefined) continue;
      const { span } = key;
      const first = seen.get(value);
      if (!first) {
        seen.set(value, span);
        continue;
      }
      diagnostics.push({
        code: 'duplicate-map-key', message: 'Duplicate map key.', span,
        relatedInformation: [{
          location: { uri: scope.document.uri, range: documentRange(scope.document, first) },
          message: 'First use of this key.',
        }],
      });
    }
    return diagnostics;
  }

  private async scalarKey(scope: ReferenceScope, source: ScalarInput, expected: ScopedType, context: ValueContext) {
    const scalar = await this.scalar(scope, source);
    if (!scalar || (scalar.declared && await compatibleTypes(this.resolver, expected, scalar.declared) === false)) return;
    const { text } = scalar;
    const kind = scalar.kind === 'boolean' && this.dialect !== 'fbthrift' ? 'integer' : scalar.kind;
    const { span } = source;
    const { type, declaration } = expected;
    if (checkLiteral({ kind, text, span, context }, type, declaration?.symbol, this.dialect)) return;
    if (scalar.member && await checkEnumMember(this.resolver, this.dialect, { name: source.text, kind: 'value', span }, scalar.member, expected)) return;
    if (!declaration && type.name === 'bool') {
      const value = kind === 'integer' || kind === 'boolean' ? integerValue(text, this.dialect) : undefined;
      if (value === 0n || value === 1n) return value;
    } else if (!declaration && (type.name === 'float' || type.name === 'double')) {
      const value = doubleValue(kind, text, this.dialect);
      if (value !== undefined && Number.isFinite(value)) return type.name === 'float' ? Math.fround(value) : value;
    } else {
      const bits = isEnum(declaration?.symbol) ? enumBits : integerBits.get(type.name);
      if (bits === undefined) {
        if (kind === 'string') return JSON.stringify(scalar.bytes ?? text);
      } else {
        const value = kind === 'integer' ? integerValue(text, this.dialect) : undefined;
        if (value !== undefined && fitsInteger(value, bits)) return value;
      }
    }
  }

  private async valueIdentity(scope: ReferenceScope, span: Span, expected: ScopedType, comparison: ValueComparison): Promise<number | undefined> {
    if (comparison.remaining-- <= 0 || this.cancellation.isCancellationRequested) return;
    const entry = this.entryAt(scope, span);
    if (!entry) return;
    const { type, declaration } = expected;
    const record = declaration?.symbol;
    if (!isRecord(record) && !type.args.length && type.name !== 'slist') {
      const source = 'literal' in entry ? entry.literal : { kind: 'reference', text: entry.reference.name, span };
      const value = await this.scalarKey(scope, source, expected, entry.context);
      if (value !== undefined) return comparison.intern([typeof value, String(value)]);
      return;
    }
    if ('reference' in entry) {
      const resolved = await this.resolver.resolve(scope, entry.reference);
      if (typeof resolved === 'string') return;
      const { symbol } = resolved;
      const initializer = symbol.value_span;
      if (symbol.kind !== 'const' || !initializer || comparison.active.has(symbol) || comparison.active.size >= 128 ||
          hasSyntaxError(resolved.scope, initializer)) return;
      const actual = await this.resolver.declaredType(resolved.scope, symbol);
      if (!actual || await compatibleTypes(this.resolver, expected, actual) !== true) return;
      comparison.active.add(symbol);
      try {
        return await this.valueIdentity(resolved.scope, initializer, expected, comparison);
      } finally {
        comparison.active.delete(symbol);
      }
    }

    const literal = entry.literal;
    if (!literal.elements || checkLiteral(literal, type, record, this.dialect)) return;
    if (literal.context.initializer && !literal.context.path.length) {
      const actual = await this.resolver.expectedType(scope, literal.context);
      if (!actual || await compatibleTypes(this.resolver, expected, actual) !== true) return;
    }
    const parts: (string | number)[] = [isRecord(record) ? 'record' : type.name];
    const elementType = type.name === 'slist' ? { name: 'string', args: [] } : type.args[0];
    const first = elementType && await this.resolver.resolveType(expected.scope, elementType);
    const second = type.args[1] && await this.resolver.resolveType(expected.scope, type.args[1]);
    const fields = new Map(literal.fields?.map((field) => [field.span.start, field.name]));
    for (const { key, value } of literal.elements) {
      let valueType = first;
      if (isRecord(record)) {
        const field = key && fields.get(key.start);
        const declaration = record.children.find(({ name }) => name === field);
        if (!declaration || !declaration.declared_type) return;
        parts.push(declaration.name);
        valueType = await this.resolver.resolveType(expected.scope, declaration.declared_type);
      } else if (key) {
        if (!first || !second) return;
        const keyID = await this.valueIdentity(scope, key, first, comparison);
        if (keyID === undefined) return;
        parts.push(keyID);
        valueType = second;
      }
      if (!valueType) return;
      const identity = await this.valueIdentity(scope, value, valueType, comparison);
      if (identity === undefined) return;
      parts.push(identity);
    }
    return comparison.intern(parts);
  }

  private async collectionDuplicates(scope: ReferenceScope, literal: ValueLiteral, expected: ScopedType): Promise<SemanticDiagnostic[]> {
    const elements = literal.elements;
    if (!elements || elements.length < 2) return [];
    const { type } = expected;
    const map = type.name === 'map';
    const keyType = await this.resolver.resolveType(expected.scope, type.args[0]);
    const valueType = map ? await this.resolver.resolveType(expected.scope, type.args[1]) : undefined;
    if (!keyType || (map && !valueType)) return [];

    // Intern child identities so nested values can be compared without expanding
    // their representation at every level, especially across shared constants.
    const identities = new Map<string, number>();
    const identity = (span: Span, type: ScopedType) => this.valueIdentity(scope, span, type, {
      active: new Set(),
      remaining: 4096,
      intern(parts) {
        const key = JSON.stringify(parts);
        const found = identities.get(key);
        if (found !== undefined) return found;
        const id = identities.size;
        identities.set(key, id);
        return id;
      },
    });
    const diagnostics: SemanticDiagnostic[] = [];
    const seen = new Map<number, { span: Span; value: Span }>();
    for (const element of elements) {
      if (this.cancellation.isCancellationRequested) return [];
      const span = element.key ?? element.value;
      const id = await identity(span, keyType);
      if (id === undefined) continue;
      const first = seen.get(id);
      if (!first) {
        seen.set(id, { span, value: element.value });
        continue;
      }
      let severity: 'warning' | undefined = 'warning';
      if (valueType) {
        const original = await identity(first.value, valueType);
        const repeated = await identity(element.value, valueType);
        if (original === undefined || repeated === undefined) continue;
        if (original !== repeated) severity = undefined;
      }
      diagnostics.push({
        code: map ? 'duplicate-map-key' : 'duplicate-set-element',
        message: map ? 'Duplicate map key.' : 'Duplicate set element.',
        severity,
        span,
        relatedInformation: [{
          location: { uri: scope.document.uri, range: documentRange(scope.document, first.span) },
          message: map ? 'First use of this key.' : 'First use of this element.',
        }],
      });
    }
    return diagnostics;
  }

  async literal(scope: ReferenceScope, literal: ValueLiteral): Promise<SemanticDiagnostic[]> {
    if (literal.incomplete || hasSyntaxError(scope, literal.span)) return [];
    const diagnostics: SemanticDiagnostic[] = [];
    if (literal.context.initializer && !literal.context.path.length) {
      const actual = await this.resolver.resolveType(scope, literal.context.root);
      const span = scope.referenceStartingAt(literal.span.start)?.span ?? literal.span;
      if (this.dialect === 'apache' || this.dialect === 'thriftgo') return [{
        code: 'unsupported-typed-initializer', message: `The ${this.dialect} dialect does not support typed record initializers.`, span,
      }];
      if (!actual) return [];
      if (!isRecord(actual.declaration?.symbol)) return [{
        code: 'invalid-initializer-type',
        message: `Initializer type '${literal.context.root.name}' must resolve to a struct, union, or exception.`, span,
      }];
      const outer = await this.resolver.expectedType(scope, literal.outer_context);
      if (outer && await compatibleTypes(this.resolver, outer, actual) === false) diagnostics.push({
        code: 'value-type-mismatch',
        message: `Expected ${displayType(outer.type)}, got an initializer for '${literal.context.root.name}'.`, span,
      });
    }
    const expected = await this.resolver.expectedType(scope, literal.context);
    if (!expected) return [];
    const record = expected.declaration?.symbol;
    const diagnostic = checkLiteral(literal, expected.type, record, this.dialect) ?? this.enumMembership(literal, record);
    if (diagnostic) return [diagnostic];
    const converted = !record && this.dialect === 'fbthrift' && emptyContainerSource(literal, expected.type);
    if (converted) return [{
      code: 'empty-container-conversion', severity: 'warning', span: literal.span,
      message: `Converting empty ${converted} to '${expected.type.name}'.`,
    }];
    if (!record && expected.type.name === 'map' && literal.kind === 'map') {
      return this.dialect === 'fbthrift' ? this.collectionDuplicates(scope, literal, expected) : this.mapKeys(scope, literal);
    }
    if (!record && expected.type.name === 'set' && literal.kind === 'list' && this.dialect === 'fbthrift') {
      return this.collectionDuplicates(scope, literal, expected);
    }
    if (!isRecord(record) || !literal.fields) return [];
    const known = new Set(record.children.map((field) => field.name));
    const seen = new Set<string>();
    let firstMember: { name: string; span: Span } | undefined;
    for (const span of literal.non_field_keys ?? []) diagnostics.push({
      code: 'invalid-record-key', message: `Keys in ${record.name} literals must be field names.`, span,
    });
    for (const field of literal.fields) {
      const { name, span } = field;
      if (seen.has(name)) {
        diagnostics.push({ code: 'duplicate-record-field', message: `Duplicate field '${name}' in ${record.name} literal.`, span });
      } else if (!known.has(name)) {
        diagnostics.push({ code: 'unknown-record-field', message: `${record.name} has no field '${name}'.`, span });
      } else if (record.kind === 'union') {
        if (firstMember) {
          diagnostics.push({
            code: 'union-multiple-members', message: `Union '${record.name}' can set only one member.`, span,
            severity: this.dialect === 'fbthrift' ? undefined : 'warning',
            relatedInformation: [{
              location: { uri: scope.document.uri, range: documentRange(scope.document, firstMember.span) },
              message: `Member '${firstMember.name}' is already set here.`,
            }],
          });
        } else {
          firstMember = field;
        }
      }
      seen.add(name);
    }
    return diagnostics.sort((a, b) => a.span.start - b.span.start);
  }

  private async differentRecords(
    expected: ScopedType, actual: ScopedType, seen = new Map<ValueType, Set<ValueType>>(),
  ): Promise<[ResolvedReference, ResolvedReference] | undefined> {
    const target = expected.declaration;
    const source = actual.declaration;
    if (target && source && isRecord(target.symbol) && isRecord(source.symbol) &&
        !await this.resolver.sameDeclaration(target, source)) return [target, source];
    if (!expected.type.args.length || expected.type.name !== actual.type.name || expected.type.args.length !== actual.type.args.length) return;
    // Container aliases can revisit the same pair through a cycle or shared subtypes.
    let peers = seen.get(expected.type);
    if (!peers) seen.set(expected.type, peers = new Set());
    if (peers.has(actual.type)) return;
    peers.add(actual.type);
    for (const [index, arg] of expected.type.args.entries()) {
      if (this.cancellation.isCancellationRequested) return;
      const expectedArg = await this.resolver.resolveType(expected.scope, arg);
      const actualArg = await this.resolver.resolveType(actual.scope, actual.type.args[index]);
      if (!expectedArg || !actualArg) continue;
      const mismatch = await this.differentRecords(expectedArg, actualArg, seen);
      if (mismatch) return mismatch;
    }
  }

  async reference(scope: ReferenceScope, ref: CoreReference, value: ResolvedReference): Promise<SemanticDiagnostic | undefined> {
    if (!ref.value_context) return;
    if (value.symbol.kind === 'enum-member') {
      return checkEnumMember(this.resolver, this.dialect, ref, value, await this.resolver.expectedType(scope, ref.value_context));
    }
    if (value.symbol.kind !== 'const' || !value.symbol.value_span || hasSyntaxError(value.scope, value.symbol.value_span)) return;
    const expected = await this.resolver.expectedType(scope, ref.value_context);
    let membership: CoreDiagnostic | undefined;
    if (expected) {
      const actual = await this.resolver.declaredType(value.scope, value.symbol);
      const mismatch = actual && await this.differentRecords(expected, actual);
      if (mismatch) {
        return {
          code: 'value-type-mismatch',
          message: `Expected record type '${mismatch[0].symbol.name}', but constant '${ref.name}' has a different record type ('${mismatch[1].symbol.name}').`,
          span: ref.span,
          relatedInformation: mismatch.map(({ scope, symbol }, index) => ({
            location: { uri: scope.document.uri, range: documentRange(scope.document, symbol.selection) },
            message: index === 0 ? 'Expected record type is declared here.' : 'Actual record type is declared here.',
          })),
        };
      }
      let verifiedScalar = false;
      if (actual && !expected.type.args.length && !isRecord(expected.declaration?.symbol)) {
        const entry = this.entryAt(value.scope, value.symbol.value_span);
        if (entry) {
          const source = 'literal' in entry ? entry.literal : { kind: 'reference', text: entry.reference.name, span: entry.span };
          const scalar = await this.scalar(value.scope, source);
          verifiedScalar = !!scalar;
          if (scalar) membership = this.enumMembership({ ...scalar, span: ref.span }, expected.declaration?.symbol);
        }
      }
      if (actual && (expected.type.args.length || verifiedScalar) && await compatibleTypes(this.resolver, expected, actual) === false) {
        return { code: 'value-type-mismatch', span: ref.span,
          message: `Expected ${displayType(expected.type)}, but constant '${ref.name}' has incompatible type ${displayType(actual.type)}.` };
      }
    }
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
          // An explicit type establishes a new context for its descendants.
          const context = 'literal' in entry ? entry.literal.outer_context ?? entry.context : entry.context;
          if (context.initializer) continue;
          const path = context.path;
          const target = atPath(destination, path);
          const expected = await this.resolver.expectedType(target.scope, target.context);
          if (!expected || !checkable(expected.declaration?.symbol)) continue;
          const origins = [...producers.map((producer) => atPath(producer, path)), { scope, context }];
          const resolved = 'reference' in entry ? await this.resolver.resolve(scope, entry.reference) : undefined;
          if (typeof resolved === 'string') continue;
          if (resolved?.symbol.kind === 'const') {
            const actual = await this.resolver.declaredType(resolved.scope, resolved.symbol);
            if (actual && expected.type.args.length && await compatibleTypes(this.resolver, expected, actual) === false) {
              let valid = true;
              for (const origin of origins) {
                const original = await this.resolver.expectedType(origin.scope, origin.context);
                if (!original || await compatibleTypes(this.resolver, original, actual) !== true) { valid = false; break; }
              }
              if (valid) return { code: 'value-type-mismatch', span: entry.span,
                message: `Expected ${displayType(expected.type)}, got constant '${resolved.symbol.name}' with type ${displayType(actual.type)}.` };
              continue;
            }
            const problem = await visit(resolved, target, origins);
            if (problem) return problem;
            continue;
          }
          const problem = await checkEntry(this.resolver, this.dialect, entry, expected, resolved);
          if (!problem) continue;
          // Do not echo a mismatch already present in the source or an intermediate assignment.
          let valid = true;
          for (const origin of origins) {
            const original = await this.resolver.expectedType(origin.scope, origin.context);
            if (!original || !checkable(original.declaration?.symbol) || await checkEntry(this.resolver, this.dialect, entry, original, resolved)) {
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
    return membership;
  }
}
