import { basename, dirname, relative, sep } from 'node:path';
import { fileURLToPath } from 'node:url';
import { CodeActionKind, type CancellationToken, type CodeAction, type Diagnostic, type TextEdit } from 'vscode-languageserver/node';
import { isDeclarationName, type CoreSymbol, type Span } from './core';
import { documentKey, documentRange, type DocumentAnalysis } from './documents';
import type { ReferenceResolver } from './navigation';
import { workspaceThriftFiles } from './workspace';

function edit({ document }: DocumentAnalysis, span: Span, newText: string): TextEdit {
  return { range: documentRange(document, span), newText };
}

function eol(text: string): string {
  return text.match(/\r\n|\r|\n/)?.[0] ?? '\n';
}

function includeEdit(source: DocumentAnalysis, path: string): TextEdit {
  const { document, analysis } = source;
  const text = document.getText();
  const newline = eol(text);
  const header = analysis.symbols.find((symbol) => symbol.kind !== 'namespace' && symbol.kind !== 'include');
  const last = analysis.symbols.filter((symbol) => symbol.kind === 'include' && (!header || symbol.span.start < header.span.start)).at(-1);
  const end = last ? document.positionAt(last.span.end) : null;
  const after = end ? document.offsetAt({ line: end.line + 1, character: 0 }) : 0;
  const append = after > 0 && (!header || after <= header.span.start);
  const start = append ? after : text.charCodeAt(0) === 0xfeff ? 1 : 0;
  const escaped = path.replaceAll('\\', '\\\\').replaceAll('"', '\\"').replaceAll('\r', '\\r').replaceAll('\n', '\\n').replaceAll('\t', '\\t');
  return edit(source, { start, end: start }, `include "${escaped}"${newline}${append ? '' : newline}`);
}

const includePrefix = /^[A-Za-z_]\w*(?:\.[A-Za-z_]\w*)*$/;

function canUse(symbol: CoreSymbol | undefined, isThrow: boolean): boolean {
  return !!symbol && (!isThrow || symbol.kind === 'exception');
}

export function isUnresolvedDiagnostic(diagnostic: Diagnostic): boolean {
  return diagnostic.source === 'moonbit-thrift' && (diagnostic.code === 'unresolved-type' || diagnostic.code === 'unresolved-service');
}

export async function quickFixes(
  source: DocumentAnalysis,
  selected: Diagnostic[],
  folders: readonly string[],
  opened: Iterable<string>,
  resolver: ReferenceResolver,
  cancellation: CancellationToken,
): Promise<CodeAction[]> {
  const actions: CodeAction[] = [];
  const scope = resolver.scope(source);
  const { analysis, document } = scope;
  let files: Promise<string[]> | undefined;
  for (const diagnostic of selected) {
    if (cancellation.isCancellationRequested) return [];
    if (!isUnresolvedDiagnostic(diagnostic)) continue;
    const start = document.offsetAt(diagnostic.range.start);
    const end = document.offsetAt(diagnostic.range.end);
    const ref = scope.referenceStartingAt(start);
    if (!ref || ref.span.end !== end || diagnostic.code !== `unresolved-${ref.kind}` || scope.find(ref.kind, ref.name)) continue;
    const isThrow = analysis.symbols.some((symbol) => symbol.kind === 'service' && symbol.children.some((method) =>
      method.children.some((field) => field.kind === 'throw' && field.type_span?.start === start)));
    const declaration = ref.kind === 'service' ? 'service' : isThrow ? 'exception' : 'struct';
    const candidates: CodeAction[] = [];
    const createIn = ref.imported
      ? await resolver.include(scope, ref.imported.path)
      : scope;
    const name = ref.imported?.name ?? ref.name;
    const action = (title: string, target: DocumentAnalysis, edits: TextEdit[]): CodeAction => ({
      title, kind: CodeActionKind.QuickFix, diagnostics: [diagnostic], edit: { changes: { [target.document.uri]: edits } },
    });
    if (!ref.imported && document.uri.startsWith('file:')) {
      const qualified = ref.name.includes('.');
      // Prefer an already included declaration before scanning the workspace for another file.
      for (const entry of analysis.includes) {
        if (qualified || !includePrefix.test(entry.prefix)) continue;
        if (analysis.includes.some((other) => other.prefix === entry.prefix && other.path !== entry.path)) continue;
        const target = await resolver.include(scope, entry.path);
        if (canUse(target?.find(ref.kind, ref.name), isThrow)) {
          const qualifiedName = `${entry.prefix}.${ref.name}`;
          if (!scope.find(ref.kind, qualifiedName) && !candidates.some((item) => item.title === `Use '${qualifiedName}'`)) {
            candidates.push(action(`Use '${qualifiedName}'`, source, [edit(source, ref.span, qualifiedName)]));
          }
        }
      }
      const from = dirname(fileURLToPath(document.uri));
      files ??= workspaceThriftFiles(folders, opened, cancellation);
      for (const uri of await files) {
        if (cancellation.isCancellationRequested) return [];
        if (!uri.startsWith('file:') || documentKey(uri) === documentKey(document.uri)) continue;
        const path = fileURLToPath(uri);
        const prefix = basename(path, '.thrift');
        if (!includePrefix.test(prefix) || analysis.includes.some((entry) => entry.prefix === prefix)) continue;
        if (qualified && !ref.name.startsWith(`${prefix}.`)) continue;
        const member = qualified ? ref.name.slice(prefix.length + 1) : ref.name;
        const replacement = `${prefix}.${member}`;
        if (scope.find(ref.kind, replacement)) continue;
        const target = await resolver.load(uri);
        if (!canUse(target?.find(ref.kind, member), isThrow)) continue;
        const include = relative(from, path).split(sep).join('/');
        const edits = [includeEdit(source, include)];
        if (!qualified) edits.push(edit(source, ref.span, replacement));
        candidates.push(action(`Add include '${include}'`, source, edits));
      }
    }
    if (candidates.length === 1) candidates[0].isPreferred = true;
    actions.push(...candidates);
    if (createIn && isDeclarationName(name) && !createIn.analysis.symbols.some((symbol) => symbol.kind !== 'namespace' && symbol.kind !== 'include' && symbol.name === name)) {
      const text = createIn.document.getText();
      const newline = eol(text);
      const separator = text.length ? (/[\r\n]$/.test(text) ? newline : newline + newline) : '';
      const create = action(`Create ${declaration} '${name}'`, createIn, [edit(createIn, { start: text.length, end: text.length }, `${separator}${declaration} ${name} {}${newline}`)]);
      create.isPreferred = candidates.length === 0;
      actions.push(create);
    }
  }
  return cancellation.isCancellationRequested ? [] : actions;
}
