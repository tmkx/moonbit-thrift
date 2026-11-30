import { readFile, stat } from 'node:fs/promises';
import { dirname, isAbsolute, relative, resolve, sep } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { TextDocument } from 'vscode-languageserver-textdocument';
import type { CancellationToken, LocationLink, Position, Range } from 'vscode-languageserver/node';
import { analyzeDocument, findDefinition, findHover, queryDefinition, queryHover, type Analysis, type HoverContent, type Span } from './core';

function range(document: TextDocument, span: Span): Range {
  return { start: document.positionAt(span.start), end: document.positionAt(span.end) };
}

export function documentKey(uri: string): string {
  if (!uri.startsWith('file:')) return uri;
  try {
    const key = pathToFileURL(fileURLToPath(uri)).href;
    return process.platform === 'win32' ? key.replace(/^file:\/\/\/[A-Z]:/, (drive) => drive.toLowerCase()) : key;
  } catch {
    return uri;
  }
}

export function includeDirectories(uri: string, folders: readonly string[], paths: readonly string[]): string[] {
  if (!uri.startsWith('file:')) return [];
  const sourcePath = fileURLToPath(uri);
  const roots = folders.filter((folder) => folder.startsWith('file:')).map((folder) => fileURLToPath(folder));
  const root = roots.filter((folder) => {
    const path = relative(folder, sourcePath);
    return path !== '..' && !path.startsWith(`..${sep}`) && !isAbsolute(path);
  }).sort((a, b) => b.length - a.length)[0] ?? dirname(sourcePath);
  return paths.map((path) => resolve(root, path));
}

export interface DocumentAnalysis {
  document: TextDocument;
  analysis: Analysis;
}

export class DefinitionProvider {
  private readonly disk = new Map<string, DocumentAnalysis>();

  constructor(
    private readonly openDocument: (uri: string) => TextDocument | undefined,
    private readonly analysisFor: (document: TextDocument) => Analysis,
  ) {}

  private async load(uri: string): Promise<DocumentAnalysis | null> {
    let opened = this.openDocument(uri);
    if (opened) return { document: opened, analysis: this.analysisFor(opened) };
    let text: string;
    try {
      const path = fileURLToPath(uri);
      if (!(await stat(path)).isFile()) return null;
      text = await readFile(path, 'utf8');
    } catch {
      return null;
    }
    // An editor buffer may have opened while the disk read was in progress.
    opened = this.openDocument(uri);
    if (opened) return { document: opened, analysis: this.analysisFor(opened) };
    const previous = this.disk.get(uri);
    if (previous?.document.getText() === text) return previous;
    const document = TextDocument.create(uri, 'thrift', 0, text);
    const result = { document, analysis: analyzeDocument(text) };
    this.disk.delete(uri);
    this.disk.set(uri, result);
    if (this.disk.size > 64) this.disk.delete(this.disk.keys().next().value!);
    return result;
  }

  private async destination(
    source: TextDocument,
    path: string | null,
    directories: readonly string[],
    cancellation: CancellationToken,
  ): Promise<DocumentAnalysis | null> {
    if (cancellation.isCancellationRequested) return null;
    if (path === null) return { document: source, analysis: this.analysisFor(source) };
    return this.resolveInclude(source, path, directories, cancellation);
  }

  async resolveInclude(
    source: TextDocument,
    path: string,
    directories: readonly string[],
    cancellation: CancellationToken,
    onCandidate?: (uri: string) => void,
  ): Promise<DocumentAnalysis | null> {
    if (cancellation.isCancellationRequested || !source.uri.startsWith('file:') || !path || path.includes('\0')) return null;
    const includePath = path.replaceAll('\\', sep).replaceAll('/', sep);
    const candidates = isAbsolute(includePath) ? [includePath] : [
      resolve(dirname(fileURLToPath(source.uri)), includePath),
      ...directories.map((directory) => resolve(directory, includePath)),
    ];
    for (const candidate of new Set(candidates)) {
      const uri = documentKey(pathToFileURL(candidate).href);
      onCandidate?.(uri);
      const loaded = await this.load(uri);
      if (cancellation.isCancellationRequested) return null;
      if (loaded) return loaded;
    }
    return null;
  }

  async includedAnalysis(
    source: TextDocument,
    path: string,
    directories: readonly string[],
    cancellation: CancellationToken,
  ): Promise<Analysis | undefined> {
    return (await this.destination(source, path, directories, cancellation))?.analysis;
  }

  async definition(
    source: TextDocument,
    position: Position,
    directories: readonly string[],
    cancellation: CancellationToken,
  ): Promise<LocationLink[]> {
    if (cancellation.isCancellationRequested) return [];
    const version = source.version;
    const query = queryDefinition(this.analysisFor(source), source.offsetAt(position));
    if (!query) return [];
    const destination = await this.destination(source, query.path, directories, cancellation);
    if (!destination) return [];
    const target = query.path === null ? query.target : query.kind === 'include'
      ? { span: { start: 0, end: 0 }, selection: { start: 0, end: 0 } }
      : findDefinition(destination.analysis, query.name, query.kind);
    if (!target || cancellation.isCancellationRequested || this.openDocument(source.uri)?.version !== version) return [];
    return [{
      originSelectionRange: range(source, query.origin),
      targetUri: destination.document.uri,
      targetRange: range(destination.document, target.span),
      targetSelectionRange: range(destination.document, target.selection),
    }];
  }

  async hover(
    source: TextDocument,
    position: Position,
    directories: readonly string[],
    cancellation: CancellationToken,
  ): Promise<{ content: HoverContent; range: Range } | null> {
    if (cancellation.isCancellationRequested) return null;
    const version = source.version;
    const query = queryHover(this.analysisFor(source), source.offsetAt(position));
    if (!query) return null;
    const destination = await this.destination(source, query.path, directories, cancellation);
    if (!destination) return null;
    const content = query.path === null ? query.content : findHover(destination.analysis, query.name, query.kind);
    if (!content || cancellation.isCancellationRequested || this.openDocument(source.uri)?.version !== version) return null;
    return { content, range: range(source, query.origin) };
  }

  clear(): void {
    this.disk.clear();
  }
}
