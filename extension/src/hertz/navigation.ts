import { readFile, readdir } from 'node:fs/promises';
import { basename, dirname, join } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import type { CancellationToken, LocationLink, Position } from 'vscode-languageserver/node';
import { TextDocument } from 'vscode-languageserver-textdocument';
import { symbolAt, type CoreSymbol } from '../core';
import { documentRange, type DocumentAnalysis } from '../documents';
import { containingWorkspaceRoot } from '../workspace';
import { handlerSelection } from './go';

async function projectRoot(uri: string, folders: readonly string[]): Promise<string | undefined> {
  if (!uri.startsWith('file:')) return;
  const path = fileURLToPath(uri);
  const boundary = containingWorkspaceRoot(path, folders);
  for (let root = dirname(path); ; root = dirname(root)) {
    if (await readFile(join(root, 'go.mod'), 'utf8').catch(() => undefined) !== undefined) return root;
    if (root === boundary || root === dirname(root)) return;
  }
}

export function hertzMethodAt(source: DocumentAnalysis, position: Position): CoreSymbol | undefined {
  const method = symbolAt(source.analysis.symbols.filter(({ kind }) => kind === 'service'), source.document.offsetAt(position));
  return method?.kind === 'method' && method.annotations?.some(({ name, value }) => value != null &&
    (name === 'api.handler_path' || /^api\.(get|post|put|patch|delete|head|options|any)$/.test(name)))
    ? method : undefined;
}

export async function hertzDefinition(
  source: DocumentAnalysis, method: CoreSymbol, folders: readonly string[], cancellation: CancellationToken,
  openDocument: (uri: string) => TextDocument | undefined,
): Promise<LocationLink[]> {
  const handlerPath = method.annotations?.find(({ name }) => name === 'api.handler_path')?.value;
  if (cancellation.isCancellationRequested) return [];
  const root = await projectRoot(source.document.uri, folders);
  if (!root || cancellation.isCancellationRequested) return [];
  const settings = await readFile(join(root, '.hertztool'), 'utf8')
    .catch(() => readFile(join(root, '.hz'), 'utf8').catch(() => ''));
  const handlerDir = settings.match(/^handlerDir:[ \t]*(?:"([^"]*)"|'([^']*)'|([^\s#]+))/m)?.slice(1).find(Boolean) ?? 'biz/handler';
  const namespace = source.analysis.symbols.find(({ kind, namespace_scope }) => kind === 'namespace' && namespace_scope === 'go')?.name
    ?? basename(fileURLToPath(source.document.uri), '.thrift');
  // hz defaults: per-service handlers use the Go package, per-method handlers
  // without an output path use the handler root. Do not search arbitrary folders.
  const directories = [...new Set(handlerPath != null ? [join(root, handlerDir, handlerPath)]
    : [join(root, handlerDir, namespace.replaceAll('.', '/')), join(root, handlerDir)])];
  const links: LocationLink[] = [];
  for (const directory of directories) {
    const entries = await readdir(directory, { withFileTypes: true }).catch(() => []);
    for (const entry of entries) {
      if (cancellation.isCancellationRequested) return [];
      if (!entry.isFile() || !entry.name.endsWith('.go') || entry.name.endsWith('_test.go')) continue;
      const uri = pathToFileURL(join(directory, entry.name)).href;
      const opened = openDocument(uri);
      const text = opened?.getText() ?? await readFile(join(directory, entry.name), 'utf8').catch(() => undefined);
      if (text === undefined) continue;
      const span = handlerSelection(text, method.name);
      if (!span) continue;
      const document = opened ?? TextDocument.create(uri, 'go', 0, text);
      const selection = documentRange(document, span);
      links.push({
        originSelectionRange: documentRange(source.document, method.selection), targetUri: uri,
        targetRange: selection, targetSelectionRange: selection,
      });
    }
  }
  return cancellation.isCancellationRequested ? [] : links;
}
