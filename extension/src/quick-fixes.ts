import { basename, dirname, relative, sep } from 'node:path';
import { fileURLToPath } from 'node:url';
import { CodeActionKind, type CancellationToken, type CodeAction, type Diagnostic, type TextEdit } from 'vscode-languageserver/node';
import { isDeclarationName, isInteractionFactoryReference, type CoreSymbol, type Span } from './core';
import { documentEol, documentKey, documentRange, escapeIncludePath, includeEdit, includeFilePrefix, includePrefix, includePrefixesOverlap, qualifiedNameEdits, type DocumentAnalysis } from './documents';
import { compatibleTypes, fieldKeyReplacement, isRecord, qualifiedEnumName, referenceEntries, type ReferenceResolver, type ReferenceScope } from './navigation';
import { canIdentifyUnusedIncludes, redundantIncludeEdit } from './includes';
import { annotationScopeFilter } from './metadata';
import type { ThriftDialect } from './diagnostics';
import { ValueDiagnostics } from './value-diagnostics';
import { workspaceThriftFiles } from './workspace';

function edit({ document }: DocumentAnalysis, span: Span, newText: string): TextEdit {
  return { range: documentRange(document, span), newText };
}

export function isFixableDiagnostic(diagnostic: Diagnostic): boolean {
  return diagnostic.source === 'moonbit-thrift' && (diagnostic.code === 'unresolved-type' || diagnostic.code === 'unresolved-service' ||
    diagnostic.code === 'unresolved-value' || diagnostic.code === 'unresolved-annotation' || diagnostic.code === 'unresolved-include' || diagnostic.code === 'unknown-record-field' ||
    diagnostic.code === 'optional-rpc-parameter' || diagnostic.code === 'redundant-include' || diagnostic.code === 'unused-include' ||
    diagnostic.code === 'throws-field-qualifier' || diagnostic.code === 'unqualified-enum-value');
}

function editDistance(left: string, right: string): number {
  let previous = [...Array(right.length + 1).keys()];
  let twoBack: number[] | undefined;
  for (let i = 1; i <= left.length; i++) {
    const current = [i];
    for (let j = 1; j <= right.length; j++) {
      let distance = Math.min(previous[j] + 1, current[j - 1] + 1, previous[j - 1] + (left[i - 1] === right[j - 1] ? 0 : 1));
      if (twoBack && j > 1 && left[i - 1] === right[j - 2] && left[i - 2] === right[j - 1]) {
        distance = Math.min(distance, twoBack[j - 2] + 1);
      }
      current.push(distance);
    }
    twoBack = previous;
    previous = current;
  }
  return previous[right.length];
}

function closestName(name: string, names: Iterable<string>): string | undefined {
  const needle = name.toLowerCase();
  const limit = Math.max(1, Math.floor(needle.length / 3));
  let best: string | undefined;
  let distance = limit + 1;
  let ambiguous = false;
  for (const candidate of new Set(names)) {
    if (candidate === name || Math.abs(candidate.length - needle.length) > limit) continue;
    const current = editDistance(needle, candidate.toLowerCase());
    if (current < distance) {
      best = candidate;
      distance = current;
      ambiguous = false;
    } else if (current === distance) {
      ambiguous = true;
    }
  }
  return distance <= limit && !ambiguous ? best : undefined;
}

export async function quickFixes(
  source: DocumentAnalysis,
  selected: Diagnostic[],
  folders: readonly string[],
  opened: Iterable<string>,
  resolver: ReferenceResolver,
  cancellation: CancellationToken,
  dialect: ThriftDialect,
): Promise<CodeAction[]> {
  const actions: CodeAction[] = [];
  const scope = resolver.scope(source);
  const { analysis, document } = scope;
  const values = new ValueDiagnostics(resolver, cancellation, dialect);
  const rpcThrows = analysis.symbols
    .filter(({ kind }) => kind === 'service' || kind === 'interaction')
    .flatMap(({ children }) => children.flatMap((method) => method.children))
    .filter(({ kind }) => kind === 'throw');
  let files: Promise<string[]> | undefined;
  for (const diagnostic of selected) {
    if (cancellation.isCancellationRequested) return [];
    if (!isFixableDiagnostic(diagnostic)) continue;
    const start = document.offsetAt(diagnostic.range.start);
    const end = document.offsetAt(diagnostic.range.end);
    if (diagnostic.code === 'redundant-include' || diagnostic.code === 'unused-include') {
      if (diagnostic.code === 'unused-include' && !canIdentifyUnusedIncludes(source)) continue;
      const removal = redundantIncludeEdit(source, { start, end });
      if (removal) actions.push({ title: diagnostic.code === 'unused-include' ? 'Remove unused include' : 'Remove redundant include', kind: CodeActionKind.QuickFix, diagnostics: [diagnostic], isPreferred: true,
        edit: { changes: { [document.uri]: [removal] } } });
      continue;
    }
    if (diagnostic.code === 'optional-rpc-parameter' || diagnostic.code === 'throws-field-qualifier') {
      const active = diagnostic.code === 'throws-field-qualifier'
        ? rpcThrows.some(({ qualifier_span }) => qualifier_span?.start === start && qualifier_span.end === end)
        : analysis.diagnostics.some((item) => item.code === diagnostic.code && item.span.start === start && item.span.end === end);
      if (!active) continue;
      const text = document.getText();
      let removeEnd = end;
      while (text[removeEnd] === ' ' || text[removeEnd] === '\t') removeEnd++;
      actions.push({ title: diagnostic.code === 'throws-field-qualifier' ? 'Remove field qualifier' : 'Remove ignored optional keyword', kind: CodeActionKind.QuickFix, diagnostics: [diagnostic], isPreferred: true,
        edit: { changes: { [document.uri]: [edit(source, { start, end: removeEnd }, '')] } } });
      continue;
    }
    if (diagnostic.code === 'unresolved-include') {
      const entry = analysis.includes.find(({ span }) => span.start === start && span.end === end);
      if (!entry || !entry.path || !document.uri.startsWith('file:')) continue;
      const { targets } = await resolver.includeTargets(scope, entry.prefix);
      if (targets.size > 1) continue;
      const existing = targets.keys().next().value;
      const members = analysis.references.flatMap(({ imported, kind, name }) =>
        imported && name.slice(0, -imported.name.length - 1) === entry.prefix && !scope.find(kind, name)
          ? [{ kind, name: imported.name }] : []);
      const name = entry.path.slice(Math.max(entry.path.lastIndexOf('/'), entry.path.lastIndexOf('\\')) + 1);
      const from = dirname(fileURLToPath(document.uri));
      files ??= workspaceThriftFiles(folders, opened, cancellation);
      const candidates: CodeAction[] = [];
      const matching: CodeAction[] = [];
      for (const uri of await files) {
        if (cancellation.isCancellationRequested) return [];
        if (!uri.startsWith('file:') || documentKey(uri) === documentKey(document.uri)) continue;
        const path = fileURLToPath(uri);
        if (basename(path) !== name) continue;
        const replacement = relative(from, path).split(sep).join('/');
        const target = await resolver.include(scope, replacement);
        if (!target || documentKey(target.document.uri) !== documentKey(uri)) continue;
        if (existing && !await resolver.sameScope(existing, target)) continue;
        const quote = document.getText()[entry.span.start - 1] || '"';
        const action: CodeAction = {
          title: `Change include to '${replacement}'`, kind: CodeActionKind.QuickFix, diagnostics: [diagnostic],
          edit: { changes: { [document.uri]: [edit(source, entry.span, escapeIncludePath(replacement, quote))] } },
        };
        candidates.push(action);
        if (members.every(({ kind, name }) => target.find(kind, name))) matching.push(action);
      }
      if (matching.length === 1) matching[0].isPreferred = true;
      actions.push(...candidates);
      continue;
    }
    if (diagnostic.code === 'unknown-record-field') {
      const literal = analysis.value_literals.find(({ fields }) => fields?.some(({ span }) => span.start === start && span.end === end));
      const field = literal?.fields?.find(({ span }) => span.start === start && span.end === end);
      const record = literal && await resolver.recordFor(scope, literal.context);
      const occupied = new Set(literal?.fields?.filter((key) => key !== field).map(({ name }) => name));
      if (record?.symbol.kind === 'union' && record.symbol.children.some(({ name }) => occupied.has(name))) continue;
      const replacement = field && record && closestName(field.name,
        record.symbol.children.map(({ name }) => name).filter((name) => !occupied.has(name)));
      if (literal && field && replacement && await values.acceptsFieldReplacement(scope, literal, field, replacement)) {
        const { span, text } = fieldKeyReplacement(document, field, replacement);
        actions.push({
          title: `Change to '${replacement}'`, kind: CodeActionKind.QuickFix, diagnostics: [diagnostic], isPreferred: true,
          edit: { changes: { [document.uri]: [edit(source, span, text)] } },
        });
      }
      continue;
    }
    const ref = scope.referenceStartingAt(start);
    if (!ref || ref.span.end !== end) continue;
    const qualifyEnum = diagnostic.code === 'unqualified-enum-value';
    const unresolvedCode = ref.annotation ? 'unresolved-annotation' : `unresolved-${ref.kind}`;
    if (!qualifyEnum && (diagnostic.code !== unresolvedCode || scope.find(ref.kind, ref.name))) continue;
    const action = (title: string, target: DocumentAnalysis, edits: TextEdit[]): CodeAction => ({
      title, kind: CodeActionKind.QuickFix, diagnostics: [diagnostic],
      edit: { changes: { [resolver.editorDocument(target.document).uri]: edits } },
    });
    const expected = await resolver.expectedType(scope, ref.value_context);
    const candidates: CodeAction[] = [];
    const expectedEnum = expected?.declaration;
    if (ref.kind === 'value' && !ref.name.includes('.') && expectedEnum?.symbol.kind === 'enum' && expectedEnum.symbol.detail !== 'senum') {
      const names = expectedEnum.symbol.children.map(({ name }) => name).filter((name) => name !== '<missing>');
      const member = qualifyEnum ? names.find((name) => name === ref.name) : closestName(ref.name, names);
      if (member) {
        const qualifier = dialect === 'fbthrift' ? await qualifiedEnumName(source, start, expectedEnum, resolver) : undefined;
        if (qualifier || dialect !== 'fbthrift') {
          const replacement = qualifier ? `${qualifier.name}.${member}` : member;
          const edits = [edit(source, ref.span, replacement)];
          if (qualifier?.include) edits.push(qualifier.include);
          const title = qualifyEnum ? `Qualify enum value as '${replacement}'` : `Change to '${replacement}'`;
          candidates.push(action(title, source, edits));
        }
      }
    }
    if (qualifyEnum) {
      if (candidates.length) actions.push({ ...candidates[0], isPreferred: true });
      continue;
    }
    const createIn = ref.imported ? await resolver.importedScope(scope, ref) : scope;
    if (typeof createIn === 'string') continue;
    const isThrow = rpcThrows.some(({ type_span }) => type_span?.start === start);
    const isPerforms = analysis.symbols.some((symbol) => symbol.kind === 'service' &&
      symbol.children.some((child) => child.kind === 'performs' && child.type_span?.start === start));
    const interaction = isPerforms || isInteractionFactoryReference(analysis, start);
    const declaration = ref.kind === 'service' ? 'service' : interaction ? 'interaction' : isThrow ? 'exception' : 'struct';
    const allowAnnotation = ref.annotation && annotationScopeFilter(source, ref.span, resolver, cancellation, dialect);
    const canUse = async (target: ReferenceScope, symbol: CoreSymbol): Promise<boolean> => {
      if (ref.initializer) return (dialect === 'compatible' || dialect === 'fbthrift') &&
        resolver.acceptsInitializerType(target, symbol, expected);
      if (isThrow && await resolver.isExceptionType(target, symbol) !== true) return false;
      if (interaction && symbol.kind !== 'interaction') return false;
      if (expected) {
        const actual = symbol.kind === 'const' ? await resolver.declaredType(target, symbol) : undefined;
        if (actual && await compatibleTypes(resolver, expected, actual) === false) return false;
        if (await values.reference(scope, ref, { scope: target, symbol, span: ref.span })) return false;
      }
      if (!ref.annotation) return true;
      const declaration = await resolver.underlyingDeclaration({ scope: target, symbol, span: ref.span });
      return typeof declaration !== 'string' && isRecord(declaration.symbol) &&
        (!allowAnnotation || await allowAnnotation(declaration));
    };
    const name = ref.imported?.name ?? ref.name;
    const suggest = async (target: ReferenceScope, qualifier = ''): Promise<void> => {
      const imported = target === createIn ? ref.imported : undefined;
      const prefix = imported ? ref.name.slice(0, -imported.name.length) : qualifier;
      const includePrefix = prefix.slice(0, -1);
      const names: string[] = [];
      for (const entry of referenceEntries(target.analysis.symbols)) {
        if (entry.kind !== ref.kind) continue;
        const qualified = prefix + entry.name;
        if (prefix && (scope.find(entry.kind, qualified) || scope.includePrefixFor(qualified) !== includePrefix)) continue;
        if (await canUse(target, entry.symbol)) names.push(entry.name);
      }
      const replacement = closestName(name, names);
      if (!replacement) return;
      const span = imported?.name_span ?? ref.span;
      const value = qualifier + replacement;
      const edits = qualifiedNameEdits(source, span, name, value);
      if (edits?.length) candidates.push(action(`Change to '${value}'`, source, edits));
    };
    if (createIn) await suggest(createIn);
    if (!ref.imported && document.uri.startsWith('file:')) {
      const qualified = ref.name.includes('.');
      // Prefer an already included declaration before scanning the workspace for another file.
      for (const prefix of scope.includesByPrefix.keys()) {
        if (qualified || !includePrefix.test(prefix)) continue;
        const target = await resolver.prefixTarget(scope, prefix);
        const symbol = typeof target !== 'string' && target.find(ref.kind, ref.name);
        if (typeof target !== 'string' && symbol && await canUse(target, symbol)) {
          const qualifiedName = `${prefix}.${ref.name}`;
          if (!scope.find(ref.kind, qualifiedName) && !candidates.some((item) => item.title === `Use '${qualifiedName}'`)) {
            candidates.push(action(`Use '${qualifiedName}'`, source, [edit(source, ref.span, qualifiedName)]));
          }
        }
        if (typeof target !== 'string') await suggest(target, `${prefix}.`);
      }
      const from = dirname(fileURLToPath(document.uri));
      files ??= workspaceThriftFiles(folders, opened, cancellation);
      for (const uri of await files) {
        if (cancellation.isCancellationRequested) return [];
        if (!uri.startsWith('file:') || documentKey(uri) === documentKey(document.uri)) continue;
        const path = fileURLToPath(uri);
        const prefix = includeFilePrefix(path);
        if (!includePrefix.test(prefix) || analysis.includes.some((entry) => includePrefixesOverlap(entry.prefix, prefix))) continue;
        if (qualified && !ref.name.startsWith(`${prefix}.`)) continue;
        const member = qualified ? ref.name.slice(prefix.length + 1) : ref.name;
        const replacement = `${prefix}.${member}`;
        if (scope.find(ref.kind, replacement)) continue;
        const target = await resolver.load(uri);
        const symbol = target?.find(ref.kind, member);
        if (!target || !symbol || !await canUse(target, symbol)) continue;
        const include = relative(from, path).split(sep).join('/');
        const edits = [includeEdit(source, include)];
        if (!qualified) edits.push(edit(source, ref.span, replacement));
        candidates.push(action(`Add include '${include}'`, source, edits));
      }
    }
    if (candidates.length === 1) candidates[0].isPreferred = true;
    actions.push(...candidates);
    if (ref.kind !== 'value' && (!ref.initializer || (!expected && (dialect === 'compatible' || dialect === 'fbthrift'))) &&
        createIn && isDeclarationName(name) && !createIn.analysis.symbols.some((symbol) => symbol.kind !== 'namespace' && symbol.kind !== 'include' && symbol.name === name)) {
      const text = createIn.document.getText();
      const newline = documentEol(text);
      const separator = text.length ? (/[\r\n]$/.test(text) ? newline : newline + newline) : '';
      const create = action(`Create ${declaration} '${name}'`, createIn, [edit(createIn, { start: text.length, end: text.length }, `${separator}${declaration} ${name} {}${newline}`)]);
      create.isPreferred = candidates.length === 0;
      actions.push(create);
    }
  }
  return cancellation.isCancellationRequested ? [] : actions;
}
