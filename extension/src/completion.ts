import { readdir, stat } from 'node:fs/promises';
import { dirname, isAbsolute, relative, resolve, sep } from 'node:path';
import { fileURLToPath } from 'node:url';
import { CompletionItemKind, CompletionItemTag, SymbolKind, type CancellationToken, type CompletionItem, type TextEdit } from 'vscode-languageserver/node';
import type { TextDocument } from 'vscode-languageserver-textdocument';
import type { CompletionQuery, CoreSymbol } from './core';
import { documentKey, documentRange, escapeIncludePath, includeEdit, includeFilePrefix, includePrefix, includePrefixesOverlap, type DocumentAnalysis, type DocumentStore } from './documents';
import { compatibleTypes, isRecord, referenceEntries, type ReferenceResolver, type ReferenceScope, type ResolvedReference } from './navigation';
import { isThriftFile } from './workspace';
import type { WorkspaceSymbols } from './workspace-symbols';
import { isDeprecatedResolved, type AnnotationFilter } from './metadata';
import { allowsStreamingContinuation, type ThriftDialect } from './diagnostics';
import { ValueDiagnostics } from './value-diagnostics';

const modernKeywords = new Set(['float', 'readonly', 'idempotent', 'stream', 'sink', 'performs', 'interaction', 'package']);
const symbolKinds: Partial<Record<CoreSymbol['kind'], CompletionItemKind>> = {
  typedef: CompletionItemKind.TypeParameter,
  enum: CompletionItemKind.Enum,
  const: CompletionItemKind.Constant,
  'enum-member': CompletionItemKind.EnumMember,
  struct: CompletionItemKind.Struct,
  union: CompletionItemKind.Struct,
  exception: CompletionItemKind.Class,
  service: CompletionItemKind.Interface,
  interaction: CompletionItemKind.Interface,
};

async function includePaths(
  source: TextDocument,
  offset: number,
  query: CompletionQuery,
  directories: readonly string[],
  cancellation: CancellationToken,
  thriftOnly: boolean,
): Promise<CompletionItem[]> {
  if (!source.uri.startsWith('file:')) return [];
  const prefix = query.prefix.replaceAll('\\', '/');
  const slash = prefix.lastIndexOf('/') + 1;
  const parent = prefix.slice(0, slash);
  const stem = prefix.slice(slash).toLowerCase();
  const roots = isAbsolute(parent) ? [parent] : [dirname(fileURLToPath(source.uri)), ...directories];
  const parents = new Set(roots.map((root) => resolve(root, parent)));
  const text = source.getText();
  const rawPrefix = text.slice(query.span.start, offset);
  const remaining = text.slice(offset, query.span.end);
  // Keep later components when completing a directory in the middle of a path.
  const separator = /\/|\\(?:\\|x(?:2[fF]|5[cC])|u00(?:2[fF]|5[cC]))/.exec(remaining);
  const end = separator ? offset + separator.index + separator[0].length : query.span.end;
  const range = documentRange(source, { start: query.span.start, end });
  if (range.start.line !== range.end.line) return [];
  const closed = text[query.span.end] === query.quote;
  const items = new Map<string, CompletionItem>();
  for (const directory of parents) {
    const entries = await readdir(directory, { withFileTypes: true }).catch(() => []);
    if (cancellation.isCancellationRequested) return [];
    for (const entry of entries) {
      if (!entry.name.toLowerCase().startsWith(stem)) continue;
      const target = entry.isSymbolicLink() ? await stat(resolve(directory, entry.name)).catch(() => undefined) : entry;
      if (cancellation.isCancellationRequested) return [];
      const folder = target?.isDirectory();
      if (!folder && (separator || !target?.isFile() || (thriftOnly && !isThriftFile(entry.name)))) continue;
      const label = `${parent}${entry.name}${folder ? '/' : ''}`;
      if (items.has(label)) continue;
      items.set(label, {
        label,
        kind: folder ? CompletionItemKind.Folder : CompletionItemKind.File,
        textEdit: { range, newText: escapeIncludePath(label, query.quote) + (!folder && !closed ? query.quote : '') },
        filterText: rawPrefix + escapeIncludePath(label.slice(prefix.length), query.quote),
        command: folder ? { command: 'editor.action.triggerSuggest', title: 'Complete Include Path' } : undefined,
      });
    }
  }
  return [...items.values()];
}

async function qualifiedEnumName(
  source: DocumentAnalysis, query: CompletionQuery, target: ResolvedReference, resolver: ReferenceResolver,
): Promise<{ name: string; include?: TextEdit } | undefined> {
  const scope = resolver.scope(source);
  if (await resolver.sameScope(scope, target.scope)) return { name: target.symbol.name };
  for (const prefix of scope.includesByPrefix.keys()) {
    const name = `${prefix}.${target.symbol.name}`;
    if (scope.includePrefixFor(`${name}.`) !== prefix) continue;
    const included = await resolver.prefixTarget(scope, prefix);
    if (typeof included !== 'string' && await resolver.sameScope(included, target.scope)) return { name };
  }
  const uri = target.scope.document.uri;
  if (!source.document.uri.startsWith('file:') || !uri.startsWith('file:')) return;
  const path = fileURLToPath(uri);
  const prefix = includeFilePrefix(path);
  if (!includePrefix.test(prefix) || source.analysis.includes.some((entry) => includePrefixesOverlap(entry.prefix, prefix))) return;
  const from = dirname(fileURLToPath(source.document.uri));
  const include = includeEdit(source, relative(from, path).split(sep).join('/'));
  if (source.document.offsetAt(include.range.start) < query.span.start) return { name: `${prefix}.${target.symbol.name}`, include };
}

export async function complete(
  source: DocumentAnalysis,
  offset: number,
  query: CompletionQuery,
  resolver: ReferenceResolver,
  directories: readonly string[],
  cancellation: CancellationToken,
  { allowAnnotation, dialect }: { allowAnnotation?: AnnotationFilter; dialect: ThriftDialect },
): Promise<CompletionItem[]> {
  const { document } = source;
  if (!allowsStreamingContinuation(dialect, query.kind === 'void-streaming-continuation')) return [];
  if (query.kind === 'include' || query.kind === 'cpp-include') {
    return includePaths(document, offset, query, directories, cancellation, query.kind === 'include');
  }
  const range = documentRange(document, query.span);
  // LSP completion edits must stay on the line that contains the cursor.
  if (range.start.line !== range.end.line) return [];
  const prefix = query.prefix.toLowerCase();
  const scope = resolver.scope(source);
  const values = new ValueDiagnostics(resolver, cancellation, dialect);
  if (query.kind === 'map-key' && query.value_context) {
    const { path, annotation, initializer } = query.value_context;
    const parent = await resolver.expectedType(scope, { ...query.value_context, path: path.slice(0, -1) });
    const declaration = parent?.declaration;
    if (declaration && isRecord(declaration.symbol)) {
      const record = declaration.symbol;
      const text = document.getText();
      const rawPrefix = text.slice(query.span.start, offset);
      const closed = !!query.quote && text[query.span.end] === query.quote;
      let next = query.span.end + (closed ? 1 : 0);
      for (const { span } of source.analysis.comments) {
        if (span.end <= next) continue;
        if (span.start < next || !/^\s*$/.test(text.slice(next, span.start))) break;
        next = span.end;
      }
      const separator = text.slice(next).match(/^\s*([:=])/)?.[1];
      const assignment = (initializer && path.length === 1) || (annotation && (path.length === 1 || separator === '='));
      if (assignment && query.quote) return [];
      const hasSeparator = separator === (assignment ? '=' : ':');
      const keyRange = query.quote && closed && !hasSeparator
        ? documentRange(document, { start: query.span.start, end: query.span.end + 1 })
        : range;
      const used = new Set(query.used_fields);
      const literal = source.analysis.value_literals.find(({ kind, span }) => kind === 'map' && span.start === query.container_start);
      for (const field of literal?.fields ?? []) {
        if (field.span.end <= query.span.start || field.span.start >= query.span.end) used.add(field.name);
      }
      if (record.kind === 'union' && record.children.some(({ name }) => used.has(name))) return [];
      const fields = record.children.filter((field) => field.name !== '<missing>' && !used.has(field.name) && field.name.toLowerCase().startsWith(prefix));
      return Promise.all(fields.map(async (field) => ({
        label: field.name,
        kind: CompletionItemKind.Field,
        detail: field.detail,
        documentation: field.documentation || undefined,
        tags: await isDeprecatedResolved(declaration.scope, field, resolver) ? [CompletionItemTag.Deprecated] : undefined,
        filterText: query.quote ? rawPrefix + field.name.slice(query.prefix.length) : undefined,
        textEdit: { range: keyRange, newText: assignment
          ? field.name + (hasSeparator ? '' : ' = ')
          : query.quote
            ? field.name + (closed && hasSeparator ? '' : query.quote) + (hasSeparator ? '' : ': ')
            : JSON.stringify(field.name) + (hasSeparator ? '' : ': ') },
      })));
    }
  }
  const queryKind = query.kind === 'map-key' ? 'value'
    : ['exception', 'annotation', 'interaction', 'initializer'].includes(query.kind) ? 'type' : query.kind;
  const items = new Map<string, CompletionItem>();
  const accepts = (label: string, match = label) => match.toLowerCase().startsWith(prefix) && !items.has(label) &&
    (!query.qualifier || label.startsWith(query.qualifier));
  function add(label: string, kind: CompletionItemKind, documentation?: string, deprecated = false, match?: string, include?: TextEdit): void {
    if (!accepts(label, match)) return;
    const newText = label.slice(query.qualifier?.length ?? 0);
    items.set(label, { label, kind, documentation, tags: deprecated ? [CompletionItemTag.Deprecated] : undefined,
      filterText: query.qualifier ? newText : match, textEdit: { range, newText }, additionalTextEdits: include ? [include] : undefined });
  }
  const expected = queryKind === 'value' || query.kind === 'initializer' ? await resolver.expectedType(scope, query.value_context) : undefined;
  const expectedDeclaration = expected?.declaration;
  const symbol = expectedDeclaration?.symbol;
  if (query.quote) {
    if (symbol?.kind !== 'enum' || symbol.detail !== 'senum' || !expectedDeclaration) return [];
    const text = document.getText();
    const closed = text[query.span.end] === query.quote;
    const rawPrefix = text.slice(query.span.start, offset);
    for (const member of symbol.children) {
      const value = member.string_value;
      if (value == null || !accepts(member.name, value)) continue;
      if (cancellation.isCancellationRequested) return [];
      const newText = escapeIncludePath(value, query.quote) + (closed ? '' : query.quote);
      const deprecated = await isDeprecatedResolved(expectedDeclaration.scope, member, resolver);
      items.set(member.name, { label: member.name, kind: CompletionItemKind.EnumMember, documentation: member.documentation || undefined,
        filterText: rawPrefix + escapeIncludePath(value.slice(query.prefix.length), query.quote),
        textEdit: { range, newText }, tags: deprecated ? [CompletionItemTag.Deprecated] : undefined });
    }
    return [...items.values()];
  }
  for (const keyword of query.keywords) {
    if ((!supportsModernThrift(dialect) && modernKeywords.has(keyword)) || (keyword === 'float' && scope.find('type', 'float'))) continue;
    if (queryKind === 'value' && expected && (keyword === 'true' || keyword === 'false') &&
        (expected.declaration || (dialect === 'fbthrift' ? expected.type.name !== 'bool'
          : !['bool', 'byte', 'i8', 'i16', 'i32', 'i64', 'float', 'double'].includes(expected.type.name)))) continue;
    add(keyword, CompletionItemKind.Keyword);
  }
  if (queryKind === 'keyword' || queryKind === 'namespace') return [...items.values()];
  if (queryKind === 'value' && !expected && query.value_context?.path.includes('key')) return [];
  const expectedEnum = symbol?.kind === 'enum' && symbol.detail !== 'senum' ? symbol : undefined;
  if (queryKind === 'value' && expectedDeclaration && symbol?.kind === 'enum' && !prefix.includes('.')) {
    const requireQualifier = dialect === 'fbthrift' && expectedEnum !== undefined;
    const qualified = requireQualifier ? await qualifiedEnumName(source, query, expectedDeclaration, resolver) : undefined;
    for (const member of symbol.children) {
      if (cancellation.isCancellationRequested) return [];
      if (requireQualifier && !qualified) break;
      const label = qualified ? `${qualified.name}.${member.name}` : member.name;
      if (accepts(label, member.name)) add(label, CompletionItemKind.EnumMember, member.documentation || undefined,
        await isDeprecatedResolved(expectedDeclaration.scope, member, resolver), qualified ? member.name : undefined, qualified?.include);
    }
  }

  async function addSymbols(target: ReferenceScope, qualifier = ''): Promise<void> {
    const includePrefix = qualifier.slice(0, -1);
    for (const entry of referenceEntries(target.analysis.symbols)) {
      if (cancellation.isCancellationRequested) return;
      const kind = symbolKinds[entry.symbol.kind];
      if (kind === undefined || entry.kind !== queryKind || (!qualifier && entry.name === query.exclude)) continue;
      const label = qualifier + entry.name;
      if (!accepts(label) || (qualifier && (scope.find(entry.kind, label) || scope.includePrefixFor(label) !== includePrefix))) continue;
      if (query.kind === 'annotation') {
        const declaration = await resolver.underlyingDeclaration({ scope: target, symbol: entry.symbol, span: entry.symbol.selection });
        if (typeof declaration === 'string' || !isRecord(declaration.symbol)) continue;
        if (allowAnnotation && !await allowAnnotation(declaration)) continue;
      }
      if (query.kind === 'interaction' && entry.symbol.kind !== 'interaction') continue;
      if (query.kind === 'initializer' && !await resolver.acceptsInitializerType(target, entry.symbol, expected)) continue;
      if (entry.enumOwner && expectedEnum && expectedDeclaration &&
          !await resolver.sameDeclaration({ scope: target, symbol: entry.enumOwner }, expectedDeclaration)) continue;
      if (queryKind === 'value' && expected) {
        const actual = entry.enumOwner
          ? { scope: target, type: { name: entry.enumOwner.name, args: [] }, declaration: { scope: target, symbol: entry.enumOwner, span: entry.enumOwner.selection } }
          : await resolver.declaredType(target, entry.symbol);
        if (actual && await compatibleTypes(resolver, expected, actual) === false) continue;
        const problem = await values.reference(scope, { kind: 'value', name: label, span: query.span, value_context: query.value_context },
          { scope: target, symbol: entry.symbol, span: entry.symbol.selection });
        if (problem && problem.severity !== 'warning') continue;
      }
      if (query.kind === 'exception' && !await resolver.isExceptionType(target, entry.symbol)) continue;
      add(label, kind, entry.symbol.documentation || undefined, await isDeprecatedResolved(target, entry.symbol, resolver));
    }
  }
  await addSymbols(scope);
  for (const name of scope.includesByPrefix.keys()) {
    const qualifier = `${name}.`;
    const candidate = qualifier.toLowerCase();
    if (!candidate.startsWith(prefix) && !prefix.startsWith(candidate)) continue;
    const target = await resolver.prefixTarget(scope, name);
    if (cancellation.isCancellationRequested) return [];
    if (typeof target !== 'string') await addSymbols(target, qualifier);
  }
  return [...items.values()];
}

export function supportsModernThrift(dialect: ThriftDialect): boolean {
  return dialect === 'compatible' || dialect === 'fbthrift';
}

const importable = new Map<SymbolKind, CompletionItemKind>([
  [SymbolKind.Struct, CompletionItemKind.Struct], [SymbolKind.Enum, CompletionItemKind.Enum],
  [SymbolKind.Class, CompletionItemKind.Class], [SymbolKind.TypeParameter, CompletionItemKind.TypeParameter],
  [SymbolKind.Interface, CompletionItemKind.Interface], [SymbolKind.Constant, CompletionItemKind.Constant],
  [SymbolKind.EnumMember, CompletionItemKind.EnumMember],
]);

export async function completeImports(
  source: DocumentAnalysis,
  query: CompletionQuery,
  workspace: WorkspaceSymbols,
  folders: readonly string[],
  opened: Iterable<string>,
  store: DocumentStore,
  resolver: ReferenceResolver,
  cancellation: CancellationToken,
  dialect: ThriftDialect,
  allowAnnotation?: AnnotationFilter,
): Promise<CompletionItem[]> {
  const { document, analysis } = source;
  const referenceKind = ['exception', 'annotation', 'interaction', 'initializer'].includes(query.kind) ? 'type'
    : query.kind === 'map-key' && !query.quote ? 'value' : query.kind;
  if ((referenceKind !== 'type' && referenceKind !== 'service' && referenceKind !== 'value') || query.quote ||
      !document.uri.startsWith('file:') || query.prefix.length < 2) return [];
  const interfaceKind = query.kind === 'interaction' ? 'interaction' : referenceKind === 'service' ? 'service' : undefined;
  if (query.kind === 'map-key' && query.value_context) {
    const parent = await resolver.expectedType(resolver.scope(source), { ...query.value_context, path: query.value_context.path.slice(0, -1) });
    if (isRecord(parent?.declaration?.symbol)) return [];
  }
  if (analysis.includes.some(({ prefix }) => query.prefix.startsWith(`${prefix}.`))) return [];
  const prefix = query.prefix.toLowerCase();
  const dot = prefix.lastIndexOf('.');
  const needle = prefix.slice(dot + 1);
  const symbols = await workspace.find(needle, folders, opened, store, cancellation, { prefix: true });
  const range = documentRange(document, query.span);
  const from = dirname(fileURLToPath(document.uri));
  const scope = resolver.scope(source);
  const expected = referenceKind === 'value' || query.kind === 'initializer' ? await resolver.expectedType(scope, query.value_context) : undefined;
  const values = new ValueDiagnostics(resolver, cancellation, dialect);
  const candidates: CompletionItem[] = [];
  const seen = new Set<string>();
  for (const symbol of symbols) {
    if (cancellation.isCancellationRequested) return [];
    const kind = importable.get(symbol.kind);
    const uri = symbol.location.uri;
    const member = referenceKind === 'value' && symbol.kind === SymbolKind.EnumMember && symbol.containerName !== undefined;
    if (kind === undefined || (symbol.containerName !== undefined && !member) ||
        (referenceKind === 'value') !== (symbol.kind === SymbolKind.Constant || member) ||
        (interfaceKind !== undefined) !== (symbol.kind === SymbolKind.Interface) || !uri.startsWith('file:') ||
        documentKey(uri) === documentKey(document.uri)) continue;
    const path = fileURLToPath(uri);
    const alias = includeFilePrefix(path);
    if (!includePrefix.test(alias) || analysis.includes.some(({ prefix }) => includePrefixesOverlap(prefix, alias))) continue;
    const name = member ? `${symbol.containerName}.${symbol.name}` : symbol.name;
    const label = `${alias}.${name}`;
    if (member && !prefix.startsWith(`${alias}.${symbol.containerName}.`.toLowerCase())) continue;
    if ((dot >= 0 && !label.toLowerCase().startsWith(prefix)) || (query.qualifier && !label.startsWith(query.qualifier))) continue;
    if (scope.find(referenceKind, label)) continue;
    if (query.kind === 'exception' && symbol.kind !== SymbolKind.Class && symbol.kind !== SymbolKind.TypeParameter) continue;
    const include = relative(from, path).split(sep).join('/');
    const key = `${include}:${label}`;
    if (seen.has(key)) continue;
    const includeChange = includeEdit(source, include);
    if (document.offsetAt(includeChange.range.start) >= query.span.start) continue;
    const tagged = !!symbol.tags?.length;
    const needsDeclaration: boolean = referenceKind === 'value' || query.kind === 'exception' ||
      query.kind === 'annotation' || query.kind === 'initializer' || interfaceKind !== undefined;
    const target: ReferenceScope | undefined = needsDeclaration || !tagged ? await resolver.load(uri) : undefined;
    const declaration = target?.find(referenceKind, name);
    if (referenceKind === 'value') {
      if (!target || !declaration || (member ? declaration.kind !== 'enum-member' : declaration.kind !== 'const')) continue;
      if (expected) {
        const owner = member ? target.find('type', symbol.containerName!) : undefined;
        const actual = owner ? { scope: target, type: { name: owner.name, args: [] }, declaration: { scope: target, symbol: owner, span: owner.selection } }
          : await resolver.declaredType(target, declaration);
        if (actual && await compatibleTypes(resolver, expected, actual) === false) continue;
        const problem = await values.reference(scope, { kind: 'value', name: label, span: query.span, value_context: query.value_context },
          { scope: target, symbol: declaration, span: declaration.selection });
        if (problem && problem.severity !== 'warning') continue;
      }
    }
    if (query.kind === 'exception') {
      if (!target || !declaration || !await resolver.isExceptionType(target, declaration)) continue;
    }
    if (query.kind === 'annotation') {
      const resolved = target && declaration
        ? await resolver.underlyingDeclaration({ scope: target, symbol: declaration, span: declaration.selection }) : undefined;
      if (!resolved || typeof resolved === 'string' || !isRecord(resolved.symbol)) continue;
      if (allowAnnotation && !await allowAnnotation(resolved)) continue;
    }
    if (query.kind === 'initializer' && (!target || !declaration ||
        !await resolver.acceptsInitializerType(target, declaration, expected))) continue;
    if (interfaceKind && declaration?.kind !== interfaceKind) continue;
    seen.add(key);
    const newText = label.slice(query.qualifier?.length ?? 0);
    const deprecated = tagged || (!!target && !!declaration && await isDeprecatedResolved(target, declaration, resolver));
    candidates.push({
      label, kind, detail: `Add include "${include}"`, filterText: dot < 0 ? symbol.name : newText,
      sortText: `~${symbol.name}:${include}`, textEdit: { range, newText }, additionalTextEdits: [includeChange],
      tags: deprecated ? [CompletionItemTag.Deprecated] : undefined,
    });
    if (candidates.length === 40) break;
  }
  return candidates;
}
