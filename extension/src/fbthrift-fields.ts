import type { CancellationToken } from 'vscode-languageserver/node';
import type { CoreSymbol, Span } from './core';
import type { SemanticDiagnostic } from './diagnostics';
import { documentRange } from './documents';
import { annotationTarget, isCanonicalAnnotationPackage } from './metadata';
import { isRecord, type ReferenceResolver, type ReferenceScope, type ResolvedReference } from './navigation';

export type FieldAnnotations = Map<CoreSymbol, { mixin?: Span; exceptionMessage?: Span }>;

type ScopedSymbol = Pick<ResolvedReference, 'scope' | 'symbol'>;

export function recordFieldAnnotation(annotations: FieldAnnotations, field: CoreSymbol, name: string, span: Span): void {
  if (field.kind !== 'field' || (name !== 'Mixin' && name !== 'ExceptionMessage')) return;
  let entry = annotations.get(field);
  if (!entry) annotations.set(field, entry = {});
  if (name === 'Mixin') entry.mixin ??= span;
  else entry.exceptionMessage ??= span;
}

export async function validateFbthriftFields(
  root: ReferenceScope, annotations: FieldAnnotations, resolver: ReferenceResolver, cancellation: CancellationToken,
): Promise<SemanticDiagnostic[]> {
  if (!annotations.size) return [];
  const diagnostics: SemanticDiagnostic[] = [];
  const scopes = new Map([[root, Promise.resolve(annotations)]]);
  const mixinTypes = new Map<CoreSymbol, Promise<ScopedSymbol | undefined>>();

  function annotationsFor(scope: ReferenceScope): Promise<FieldAnnotations> {
    let pending = scopes.get(scope);
    if (!pending) {
      pending = (async () => {
        const found: FieldAnnotations = new Map();
        for (const reference of scope.analysis.references) {
          if (cancellation.isCancellationRequested) break;
          if (!reference.annotation) continue;
          const field = annotationTarget(scope.analysis, reference.span);
          if (field?.kind !== 'field') continue;
          const binding = await resolver.resolve(scope, reference);
          if (typeof binding === 'string') continue;
          const declaration = await resolver.underlyingDeclaration(binding);
          if (typeof declaration !== 'string' && isRecord(declaration.symbol) && isCanonicalAnnotationPackage(declaration.scope)) {
            recordFieldAnnotation(found, field, declaration.symbol.name, reference.span);
          }
        }
        return found;
      })();
      scopes.set(scope, pending);
    }
    return pending;
  }

  function mixinType(scope: ReferenceScope, field: CoreSymbol): Promise<ScopedSymbol | undefined> {
    let pending = mixinTypes.get(field);
    if (!pending) {
      pending = resolver.declaredType(scope, field).then((type) => {
        const target = type?.declaration;
        if (target?.symbol.kind === 'struct' || target?.symbol.kind === 'union') return target;
        if (scope === root && type) diagnostics.push({
          code: 'invalid-mixin-type', message: '@thrift.Mixin requires a struct or union field.',
          span: field.type_span ?? field.selection,
        });
      });
      mixinTypes.set(field, pending);
    }
    return pending;
  }

  async function mixedFields(start: ScopedSymbol, owner: CoreSymbol): Promise<Map<string, ScopedSymbol>> {
    const result = new Map<string, ScopedSymbol>();
    const seen = new Set([owner]);
    const pending = [start];
    while (pending.length && !cancellation.isCancellationRequested) {
      const { scope, symbol } = pending.pop()!;
      if (seen.has(symbol)) continue;
      seen.add(symbol);
      const annotated = await annotationsFor(scope);
      for (const field of symbol.children) {
        if (field.name !== '<missing>' && !result.has(field.name)) result.set(field.name, { scope, symbol: field });
        if (symbol.kind === 'union' || field.qualifier === 'optional' || !annotated.get(field)?.mixin) continue;
        const target = await mixinType(scope, field);
        if (target) pending.push(target);
      }
    }
    return result;
  }

  for (const owner of root.analysis.symbols) {
    if (cancellation.isCancellationRequested) return [];
    if (!isRecord(owner) || !owner.children.some((field) => annotations.has(field))) continue;
    let message: CoreSymbol | undefined;
    const visible = new Map<string, { origin: ScopedSymbol; mixed: boolean }>();
    const add = (origin: ScopedSymbol, at: CoreSymbol, mixed: boolean) => {
      const name = origin.symbol.name;
      if (name === '<missing>') return;
      const previous = visible.get(name);
      if (!previous) {
        visible.set(name, { origin, mixed });
      } else if (mixed || previous.mixed) {
        diagnostics.push({
          code: 'mixin-field-conflict', message: `Field '${name}' conflicts with a field exposed by @thrift.Mixin.`, span: at.selection,
          relatedInformation: [{
            location: { uri: previous.origin.scope.document.uri,
              range: documentRange(previous.origin.scope.document, previous.origin.symbol.selection) },
            message: `First declaration of '${name}'.`,
          }],
        });
      }
    };
    for (const field of owner.children) {
      if (cancellation.isCancellationRequested) return [];
      add({ scope: root, symbol: field }, field, false);
      const { mixin, exceptionMessage } = annotations.get(field) ?? {};
      if (mixin) {
        const target = await mixinType(root, field);
        if (owner.kind === 'union') diagnostics.push({
          code: 'mixin-in-union', message: 'Unions cannot contain @thrift.Mixin fields.', span: mixin,
        });
        else if (field.qualifier === 'optional') diagnostics.push({
          code: 'optional-mixin', message: '@thrift.Mixin fields cannot be optional.', span: field.qualifier_span ?? mixin,
        });
        else if (target) for (const origin of (await mixedFields(target, owner)).values()) add(origin, field, true);
      }
      if (!exceptionMessage) continue;
      if (owner.kind !== 'exception') {
        diagnostics.push({ code: 'exception-message-outside-exception',
          message: '@thrift.ExceptionMessage is only allowed on exception fields.', span: exceptionMessage });
        continue;
      }
      if (message) diagnostics.push({
        code: 'duplicate-exception-message', message: 'An exception can have only one @thrift.ExceptionMessage field.', span: exceptionMessage,
        relatedInformation: [{
          location: { uri: root.document.uri, range: documentRange(root.document, message.selection) },
          message: 'First exception message field.',
        }],
      });
      else message = field;
      const type = await resolver.declaredType(root, field);
      if (type && (type.declaration || (type.type.name !== 'string' && type.type.name !== 'binary'))) diagnostics.push({
        code: 'invalid-exception-message-type', message: '@thrift.ExceptionMessage requires a string or binary field.',
        span: field.type_span ?? exceptionMessage,
      });
    }
  }
  return diagnostics;
}
