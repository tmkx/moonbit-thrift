import { unwatchFile, watchFile, type StatsListener } from 'node:fs';
import { fileURLToPath } from 'node:url';
import type { CancellationToken, DiagnosticRelatedInformation } from 'vscode-languageserver/node';
import type { CoreDiagnostic, CoreReference, CoreSymbol, Span, ThriftDialect, ValueType } from './core';
import { documentKey, documentRange, type DocumentAnalysis } from './documents';
import { isRecord, type ReferenceResolver, type ReferenceScope, type ResolvedReference } from './navigation';
import { declarationCycles } from './declaration-cycles';
import { ValueDiagnostics } from './value-diagnostics';
import { annotationsOn, annotationScopeInfo, annotationTarget, annotationTargetScopes, isCanonicalAnnotationPackage } from './metadata';
import { canIdentifyUnusedIncludes, referencedInclude } from './includes';
import { recordFieldAnnotation, validateFbthriftFields, type FieldAnnotations } from './fbthrift-fields';

export interface SemanticDiagnostic extends CoreDiagnostic {
  relatedInformation?: DiagnosticRelatedInformation[];
}

export type { ThriftDialect } from './core';

export function allowsStreamingContinuation(dialect: ThriftDialect, afterVoid: boolean): boolean {
  return dialect !== 'fbthrift' || !afterVoid;
}

interface ServiceDeclaration {
  scope: ReferenceScope;
  symbol: CoreSymbol;
}

interface MethodDeclaration {
  service: ServiceDeclaration;
  method: CoreSymbol;
}

async function hasCanonicalAnnotation(
  scope: ReferenceScope,
  symbol: CoreSymbol,
  name: string,
  resolver: ReferenceResolver,
): Promise<boolean> {
  for (const reference of annotationsOn(scope, symbol)) {
    const resolved = await resolver.resolve(scope, reference);
    if (typeof resolved === 'string') continue;
    const declaration = await resolver.underlyingDeclaration(resolved);
    if (typeof declaration === 'string' || declaration.symbol.name !== name) continue;
    if (isCanonicalAnnotationPackage(declaration.scope)) return true;
  }
  return false;
}

function returnTypes(method: CoreSymbol): ValueType[] {
  if (!method.declared_type) return [];
  return method.declared_type.name === 'response' ? method.declared_type.args : [method.declared_type];
}

function fieldIdSpan(root: ReferenceScope, field: CoreSymbol): Span {
  const text = root.document.getText().slice(field.span.start, field.selection.start);
  const match = [...text.matchAll(/[+-]?(?:0[xX][0-9a-fA-F]+|0[bB][01]+|\d+)\s*:/g)].at(-1);
  if (!match) return field.span;
  const start = field.span.start + match.index;
  const end = start + match[0].search(/\s*:/);
  return { start, end };
}

async function reservedIds(
  root: ReferenceScope, symbol: CoreSymbol, resolver: ReferenceResolver, values: ValueDiagnostics,
): Promise<SemanticDiagnostic[]> {
  if (!isRecord(symbol) && symbol.kind !== 'enum') return [];
  const diagnostics: SemanticDiagnostic[] = [];
  const ids = new Set<bigint>();
  const ranges: [bigint, bigint][] = [];
  const fieldIds = symbol.kind !== 'enum';
  const minFieldId = -32768n;
  const maxFieldId = 32767n;
  const literals = root.analysis.value_literals;
  for (const reference of annotationsOn(root, symbol)) {
    const target = await resolver.resolve(root, reference);
    if (typeof target === 'string') continue;
    const declaration = await resolver.underlyingDeclaration(target);
    if (typeof declaration === 'string' || declaration.symbol.name !== 'ReserveIds' ||
        !isCanonicalAnnotationPackage(declaration.scope)) continue;
    const literal = literals.find(({ context, span }) => context.annotation && !context.path.length &&
      context.root.name === reference.name && span.start >= reference.span.end && span.end <= symbol.selection.start);
    for (const { key, value } of literal?.elements ?? []) {
      const field = literal?.fields?.find(({ span }) => span.start === key?.start);
      if (field?.name !== 'ids' && field?.name !== 'id_ranges') continue;
      const collection = await values.collectionAt(root, value, field.name === 'ids' ? 'list' : 'map');
      if (!collection) continue;
      const { scope, literal: initializer } = collection;
      const indirect = scope !== root || initializer.span.start !== value.start;
      const report = (code: string, message: string, span: Span) => diagnostics.push({
        code, message, span: indirect ? value : span,
        relatedInformation: indirect ? [{
          location: { uri: scope.document.uri, range: documentRange(scope.document, span) },
          message: 'The reserved ID or range is defined here.',
        }] : undefined,
      });
      for (const entry of initializer.elements ?? []) {
        const end = await values.integerAt(scope, entry.value);
        if (end === undefined) continue;
        if (field.name === 'ids') {
          ids.add(end);
          if (fieldIds && (end < minFieldId || end > maxFieldId)) {
            report('reserved-id-out-of-range', `Reserved field ID ${end} is outside ${minFieldId} to ${maxFieldId}.`, entry.value);
          }
        } else if (entry.key) {
          const start = await values.integerAt(scope, entry.key);
          if (start === undefined) continue;
          const span = { start: entry.key.start, end: entry.value.end };
          if (start >= end) {
            report('invalid-reserved-id-range', 'A reserved ID range must have its start below its end.', span);
            continue;
          }
          ranges.push([start, end]);
          if (fieldIds && (start < minFieldId || end > maxFieldId + 1n)) {
            report('reserved-id-out-of-range', `Reserved field ID range [${start}, ${end}) includes IDs outside ${minFieldId} to ${maxFieldId}.`, span);
          }
        }
      }
    }
  }
  for (const member of symbol.children) {
    const value = symbol.kind === 'enum' ? member.enum_value : member.field_id;
    if (value == null) continue;
    const id = BigInt(value);
    if (!ids.has(id) && !ranges.some(([start, end]) => start <= id && id < end)) continue;
    const type = symbol.kind === 'enum' ? 'Enum value' : 'Field ID';
    diagnostics.push({ code: 'reserved-id-use', message: `${type} ${id} is reserved by @thrift.ReserveIds.`,
      span: symbol.kind === 'enum' ? member.value_span ?? member.selection : member.implicit_value ? member.selection : fieldIdSpan(root, member) });
  }
  return diagnostics;
}

async function dialectDiagnostics(
  root: ReferenceScope,
  resolver: ReferenceResolver,
  dialect: ThriftDialect,
  cancellation: CancellationToken,
): Promise<SemanticDiagnostic[]> {
  if (dialect === 'compatible') return [];
  const diagnostics: SemanticDiagnostic[] = [];
  const modern = dialect === 'fbthrift';
  if (dialect === 'apache' || modern) {
    for (const { span, extended } of root.analysis.string_escapes ?? []) {
      if (!extended || !modern) diagnostics.push({
        code: 'invalid-string-escape', message: 'Invalid string escape for ' + dialect + '.', span,
      });
    }
  }
  const packageSymbols = root.analysis.symbols.filter((symbol) => symbol.kind === 'package');
  if (!modern) {
    for (const symbol of packageSymbols) diagnostics.push({
      code: 'unsupported-package', message: `The ${dialect} dialect does not support package declarations.`, span: symbol.span,
    });
    if (dialect === 'thriftgo' && !root.analysis.symbols.some((symbol) => symbol.namespace_scope === 'go')) {
      diagnostics.push({
        code: 'missing-go-namespace', severity: 'warning',
        message: 'The thriftgo dialect should declare a Go namespace.', span: { start: 0, end: 0 },
      });
    }
  } else if (!packageSymbols.length) {
    diagnostics.push({
      code: 'missing-package', severity: 'warning',
      message: 'The fbthrift dialect should declare a non-empty package.', span: { start: 0, end: 0 },
    });
  } else {
    for (const symbol of packageSymbols) {
      const packageName = symbol.string_value;
      if (!packageName || packageName === ';') {
        diagnostics.push({ code: 'empty-package', severity: 'warning', message: 'The fbthrift package must not be empty.', span: symbol.selection });
        continue;
      }
      const slash = packageName.indexOf('/');
      const domain = slash < 0 ? packageName : packageName.slice(0, slash);
      const path = slash < 0 ? '' : packageName.slice(slash + 1);
      const validDomain = domain.includes('.') && domain.split('.').every((part) => /^[a-z0-9]+$/.test(part));
      const validPath = path.split('/').every((part) => /^[a-z0-9_]+$/.test(part));
      if (!validDomain || !validPath) diagnostics.push({
        code: 'invalid-package', message: 'The fbthrift package must use a valid universal name such as example.com/project/module.', span: symbol.selection,
      });
    }
  }
  for (const symbol of root.analysis.symbols) {
    if (cancellation.isCancellationRequested) return [];
    if (!modern && symbol.kind === 'interaction') diagnostics.push({
      code: 'unsupported-interaction', message: `The ${dialect} dialect does not support interactions.`, span: symbol.selection,
    });
    if (modern && symbol.kind === 'enum' && symbol.detail !== 'senum') {
      for (const member of symbol.children) {
        if (member.implicit_value) diagnostics.push({
          code: 'missing-enum-value', message: 'The fbthrift dialect requires an explicit enum value.', span: member.selection,
        });
      }
    }
    if (symbol.kind !== 'struct' && symbol.kind !== 'union' && symbol.kind !== 'exception' &&
        symbol.kind !== 'service' && symbol.kind !== 'interaction') continue;
    const fields = symbol.kind === 'service' || symbol.kind === 'interaction'
      ? symbol.children.flatMap((method) => method.children)
      : symbol.children;
    for (const field of fields) {
      if (!modern) continue;
      if (field.field_id === undefined || field.field_id === null || field.implicit_value) {
        diagnostics.push({ code: 'missing-field-id', message: 'The fbthrift dialect requires an explicit field ID.', span: field.selection });
      } else if (field.field_id === 0) {
        diagnostics.push({ code: 'invalid-field-id', message: 'Field ID 0 is not allowed by fbthrift.', span: fieldIdSpan(root, field) });
      } else if (field.field_id < -32) {
        diagnostics.push({ code: 'reserved-field-id', message: 'Field IDs below -32 are reserved by fbthrift.', span: fieldIdSpan(root, field) });
      }
      if (field.kind === 'throw' && field.qualifier_span) diagnostics.push({
        code: 'throws-field-qualifier', message: `The '${field.qualifier}' qualifier is not allowed in a throws clause.`, span: field.qualifier_span,
      });
      if (field.kind === 'field' && symbol.kind !== 'union' && field.qualifier === 'required' && field.qualifier_span &&
          !await hasCanonicalAnnotation(root, field, 'AllowUnsafeRequiredFieldQualifier', resolver)) diagnostics.push({
        code: 'deprecated-required-field', severity: 'warning',
        message: "The 'required' qualifier is deprecated and ignored by most language implementations.", span: field.qualifier_span,
      });
      if (field.kind === 'field' && field.value_span && symbol.kind === 'union' &&
          !await hasCanonicalAnnotation(root, field, 'AllowUnsafeUnionFieldCustomDefaultValue', resolver)) diagnostics.push({
        code: 'union-field-default', severity: 'warning',
        message: 'Union fields are implicitly optional and should not have custom default values.', span: field.value_span,
      });
      if (field.kind === 'field' && field.value_span && symbol.kind !== 'union' && field.qualifier === 'optional' &&
          !await hasCanonicalAnnotation(root, field, 'AllowUnsafeOptionalCustomDefaultValue', resolver)) diagnostics.push({
        code: 'optional-field-default', severity: 'warning',
        message: 'Optional fields should not have custom default values in fbthrift.', span: field.value_span,
      });
    }
    if (symbol.kind !== 'service' && symbol.kind !== 'interaction') continue;
    for (const method of symbol.children) {
      if (method.kind === 'performs') {
        if (!modern) diagnostics.push({ code: 'unsupported-performs', message: `The ${dialect} dialect does not support performs.`, span: method.span });
        else if (symbol.kind === 'interaction') diagnostics.push({
          code: 'performs-in-interaction', message: 'An interaction cannot contain a performs declaration.', span: method.span,
        });
        continue;
      }
      if (!modern && method.qualifier && method.qualifier !== 'oneway' && method.qualifier_span) diagnostics.push({
        code: 'unsupported-method-qualifier', message: `The ${dialect} dialect does not support the '${method.qualifier}' qualifier.`, span: method.qualifier_span,
      });
      const returns = returnTypes(method);
      const streaming = returns.filter((type) => type.name === 'stream' || type.name === 'sink');
      if (!modern && streaming.length && method.type_span) diagnostics.push({
        code: 'unsupported-streaming-return', message: `The ${dialect} dialect does not support stream or sink returns.`, span: method.type_span,
      });
      if (!modern) continue;
      const streams = returns.filter((type) => type.name === 'stream');
      const sinks = returns.filter((type) => type.name === 'sink');
      const voidIndex = returns.findIndex(({ name }) => name === 'void');
      if (streaming.length && !allowsStreamingContinuation(dialect, voidIndex >= 0)) {
        const span = method.type_span ?? method.selection;
        diagnostics.push({
          code: 'invalid-void-initial-response', message: 'An initial response for an RPC stream or sink cannot be void.',
          span: voidIndex === 0 ? { start: span.start, end: span.start + 'void'.length } : span,
        });
      }
      const order = returns.map((type) => type.name);
      if (streams.length > 1 || sinks.length > 1 ||
          (streams.length && order.at(-1) !== 'stream') ||
          (sinks.length && order.indexOf('sink') > order.indexOf('stream') && streams.length)) {
        diagnostics.push({ code: 'invalid-streaming-order', message: 'RPC returns may contain at most one sink followed by at most one final stream.', span: method.type_span ?? method.selection });
      }
      for (const sink of sinks) {
        const bidirectional = streams.length > 0;
        if ((!bidirectional && sink.args.length < 2) || (bidirectional && sink.args.length > 1)) diagnostics.push({
          code: 'invalid-sink-final-response',
          message: bidirectional ? 'A bidirectional sink must not declare a final response.' : 'A sink must declare a final response.',
          span: method.type_span ?? method.selection,
        });
      }
      const responses: { type: ValueType; interactionAllowed: boolean }[] = [];
      for (const [index, type] of returns.entries()) {
        if (type.name === 'stream' && type.args[0]) responses.push({ type: type.args[0], interactionAllowed: false });
        else if (type.name === 'sink' && type.args[1]) responses.push({ type: type.args[1], interactionAllowed: false });
        else if (type.name !== 'sink' && type.name !== 'void') responses.push({ type, interactionAllowed: symbol.kind === 'service' && index === 0 });
      }
      for (const { type, interactionAllowed } of responses) {
        const resolved = await resolver.resolveType(root, type);
        if (resolved?.declaration?.symbol.kind === 'exception') diagnostics.push({
          code: 'exception-return-type', message: 'Exceptions cannot be used as RPC return types.', span: method.type_span ?? method.selection,
        });
        if (resolved?.declaration?.symbol.kind === 'interaction' && !interactionAllowed) diagnostics.push({
          code: 'nested-interaction-return', message: 'An interaction cannot return another interaction.', span: method.type_span ?? method.selection,
        });
      }
    }
  }
  if (modern) {
    const scope = resolver.scope(root);
    for (const reference of root.analysis.references) {
      if (cancellation.isCancellationRequested) return [];
      if (reference.annotation || reference.kind !== 'value' || reference.name.includes('.')) continue;
      const resolved = await resolver.resolve(scope, reference);
      if (typeof resolved !== 'string' && resolved.symbol.kind === 'enum-member') diagnostics.push({
        code: 'unqualified-enum-value', severity: 'warning',
        message: `Unqualified enum value '${reference.name}' is deprecated in fbthrift; qualify it with its enum name.`, span: reference.span,
      });
    }
  }
  return diagnostics;
}

async function validateBoxAnnotation(
  root: ReferenceScope, field: CoreSymbol, name: 'Box' | 'InternBox', span: Span, resolver: ReferenceResolver,
): Promise<SemanticDiagnostic[]> {
  if (name === 'Box') {
    if (field.qualifier === 'optional' || root.analysis.symbols.some((symbol) => symbol.kind === 'union' && symbol.children.includes(field))) return [];
    return [{ code: 'box-requires-optional', message: '@thrift.Box fields must be optional outside a union.', span }];
  }
  const diagnostics: SemanticDiagnostic[] = [];
  const type = await resolver.declaredType(root, field);
  if (type && type.declaration?.symbol.kind !== 'struct' && type.declaration?.symbol.kind !== 'union') diagnostics.push({
    code: 'intern-box-type', message: '@thrift.InternBox requires a struct or union field.', span: field.type_span ?? span,
  });
  if (field.qualifier_span) diagnostics.push({
    code: 'intern-box-qualifier', message: '@thrift.InternBox requires an unqualified or terse field.', span: field.qualifier_span,
  });
  if (field.value_span) diagnostics.push({
    code: 'intern-box-default', message: '@thrift.InternBox fields cannot have a custom default.', span: field.value_span,
  });
  return diagnostics;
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
      const name = method.kind === 'performs' ? `create${method.name}` : method.name;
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

function unionFields({ document }: DocumentAnalysis, union: CoreSymbol, dialect: ThriftDialect): SemanticDiagnostic[] {
  const diagnostics: SemanticDiagnostic[] = [];
  let firstDefault: CoreSymbol | undefined;
  for (const field of union.children) {
    if (dialect === 'fbthrift' && field.qualifier_span) {
      diagnostics.push({
        code: 'union-field-qualifier', message: `Remove the '${field.qualifier}' qualifier from this union field.`,
        span: field.qualifier_span,
      });
    } else if (field.required_span) {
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
  dialect: ThriftDialect = 'compatible',
): Promise<SemanticDiagnostic[]> {
  const root = resolver.scope(source);
  const values = new ValueDiagnostics(resolver, cancellation, dialect);
  const diagnostics: SemanticDiagnostic[] = [];
  const annotationApplications = new Map<CoreSymbol, ResolvedReference[]>();
  const fieldAnnotations: FieldAnnotations = new Map();
  const performs = new Set(root.analysis.symbols.flatMap(({ children }) =>
    children.flatMap(({ kind, type_span }) => kind === 'performs' && type_span ? [type_span.start] : [])));
  const resolvedIncludes = new Set<string>();
  const redundantIncludes = new Set<number>();
  const usedIncludes = new Set<string>();
  if (source.document.uri.startsWith('file:')) {
    const included = new Map<string, typeof root.analysis.includes[number]>();
    for (const entry of root.analysis.includes) {
      if (cancellation.isCancellationRequested) return [];
      const target = entry.path ? await resolver.include(root, entry.path) : undefined;
      if (entry.path && !target) {
        diagnostics.push({ code: 'unresolved-include', message: `Cannot find include '${entry.path}'.`, span: entry.span });
      } else if (target) {
        resolvedIncludes.add(entry.path);
        const aliases = (root.includesByPrefix.get(entry.prefix)?.size ?? 0) > 1;
        const identity = aliases ? await resolver.includeIdentity(target) : documentKey(target.document.uri);
        const key = `${entry.prefix}:${identity}`;
        const first = included.get(key);
        if (first && (await resolver.includeTargets(root, entry.prefix)).targets.size === 1) {
          redundantIncludes.add(entry.span.start);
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
    const usedPath = referencedInclude(reference, resolved);
    if (usedPath) usedIncludes.add(usedPath);
    if (resolved === 'unresolved') {
      if (reference.kind === 'type' && reference.name === 'float' && !reference.annotation && !performs.has(reference.span.start)) {
        if (dialect === 'apache' || dialect === 'thriftgo') diagnostics.push({
          code: 'unsupported-float', message: `The ${dialect} dialect does not support the primitive type 'float'.`, span: reference.span,
        });
        continue;
      }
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
      const target = annotationTarget(root.analysis, reference.span);
      const targetScope = target && annotationTargetScopes[target.kind];
      if (target && targetScope) {
        let applications = annotationApplications.get(target);
        if (!applications) annotationApplications.set(target, applications = []);
        for (const application of applications) {
          if (!await resolver.sameDeclaration(application, declaration)) continue;
          diagnostics.push({
            code: 'duplicate-annotation', message: `Annotation '${reference.name}' is applied more than once.`, span: reference.span,
          });
          break;
        }
        const annotationName = declaration.symbol.name;
        const canonical = isCanonicalAnnotationPackage(declaration.scope);
        if (dialect === 'fbthrift' && canonical) recordFieldAnnotation(fieldAnnotations, target, annotationName, reference.span);
        applications.push(declaration);
        const allowed = await annotationScopeInfo(declaration, resolver, cancellation, dialect);
        if (allowed.scopes.size && !allowed.scopes.has(targetScope)) {
          diagnostics.push({
            code: 'invalid-annotation-scope',
            message: `Annotation '${reference.name}' cannot be applied to a ${target.kind}; allowed scopes: ${[...allowed.scopes].join(', ')}.`,
            span: reference.span,
          });
        } else if (dialect === 'fbthrift' && canonical && target.kind === 'field' && (annotationName === 'Box' || annotationName === 'InternBox')) {
          const other = annotationName === 'Box' ? 'InternBox' : 'Box';
          if (applications.some(({ scope, symbol }) => symbol.name === other && isCanonicalAnnotationPackage(scope))) diagnostics.push({
            code: 'conflicting-box-annotations', message: '@thrift.Box and @thrift.InternBox cannot be used together.', span: reference.span,
          });
          diagnostics.push(...await validateBoxAnnotation(root, target, annotationName, reference.span, resolver));
        } else if (dialect === 'fbthrift' && !allowed.scopes.size && !canonical) {
          diagnostics.push({
            code: 'missing-annotation-scope',
            message: `Annotation '${reference.name}' does not declare an fbthrift annotation scope.`,
            span: reference.span,
            severity: 'warning',
          });
        }
      }
    } else if (typeof resolved !== 'string' && performs.has(reference.span.start) && resolved.symbol.kind !== 'interaction') {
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
  if (canIdentifyUnusedIncludes(source)) {
    for (const entry of root.analysis.includes) {
      const group = root.includesByPrefix.get(entry.prefix);
      if (group?.size !== 1 || !resolvedIncludes.has(entry.path) || redundantIncludes.has(entry.span.start) || usedIncludes.has(entry.path)) continue;
      diagnostics.push({ code: 'unused-include', message: `Include '${entry.path}' is not used.`, span: entry.span, severity: 'warning' });
    }
  }
  for (const literal of root.analysis.value_literals) {
    if (cancellation.isCancellationRequested) return [];
    diagnostics.push(...await values.literal(root, literal));
  }
  for (const symbol of root.analysis.symbols) {
    if (cancellation.isCancellationRequested) return [];
    if (dialect === 'fbthrift') diagnostics.push(...await reservedIds(root, symbol, resolver, values));
    if (symbol.kind === 'union') diagnostics.push(...unionFields(root, symbol, dialect));
    if (symbol.kind !== 'service' && symbol.kind !== 'interaction') continue;
    for (const method of symbol.children) {
      if (cancellation.isCancellationRequested) return [];
      const [first, response] = returnTypes(method);
      if (response && response.name !== 'stream' && response.name !== 'sink') {
        const span = method.type_span ?? method.selection;
        if (dialect === 'apache' || dialect === 'thriftgo') {
          diagnostics.push({ code: 'unsupported-interaction-factory', message: `The ${dialect} dialect does not support interaction factory responses.`, span });
        } else {
          const resolved = await resolver.resolveType(root, first);
          if (resolved && resolved.declaration?.symbol.kind !== 'interaction') diagnostics.push({
            code: 'invalid-interaction-factory', message: 'An RPC with a separate response type must begin with an interaction name.',
            span: root.referenceStartingAt(span.start)?.span ?? span,
          });
        }
      }
      const oneway = method.oneway;
      if (oneway?.nonvoid_return) {
        diagnostics.push({
          code: 'oneway-nonvoid-return', message: dialect === 'fbthrift' ? 'Oneway methods must return void.' : 'Oneway methods should return void.',
          span: oneway.nonvoid_return, severity: dialect === 'fbthrift' ? undefined : 'warning',
        });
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
  diagnostics.push(...await validateFbthriftFields(root, fieldAnnotations, resolver, cancellation));
  diagnostics.push(...await declarationCycles(root, 'typedef', resolver, cancellation));
  diagnostics.push(...await declarationCycles(root, 'const', resolver, cancellation));
  diagnostics.push(...await dialectDiagnostics(root, resolver, dialect, cancellation));
  return diagnostics;
}

interface Dependency {
  sources: Set<string>;
  listener: StatsListener;
}

export class IncludeDependencies {
  private readonly bySource = new Map<string, Set<string>>();
  private readonly byTarget = new Map<string, Dependency>();

  constructor(private readonly schedule: (source: string, target: string) => void) {}

  watch(source: string, target: string): void {
    let targets = this.bySource.get(source);
    if (!targets) this.bySource.set(source, targets = new Set());
    if (targets.has(target)) return;
    targets.add(target);
    let dependency = this.byTarget.get(target);
    if (!dependency) {
      const listener: StatsListener = (current, previous) => {
        // A missing file can emit an initial zero-to-zero event; it did not change.
        if (current.nlink || previous.nlink) this.changed(target, true);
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

  changed(uri: string, includeSource = false): void {
    if (!uri.startsWith('file:')) return;
    const target = documentKey(uri);
    for (const dependent of this.byTarget.get(target)?.sources ?? []) {
      // Opening, editing, or closing a source already refreshes its own diagnostics.
      if (includeSource || dependent !== target) this.schedule(dependent, target);
    }
  }

  clear(): void {
    for (const source of this.bySource.keys()) this.keep(source, new Set());
  }
}
