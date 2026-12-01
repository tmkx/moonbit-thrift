import { readFile, stat } from 'node:fs/promises';
import { dirname, isAbsolute, relative, resolve, sep } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { TextDocument } from 'vscode-languageserver-textdocument';
import type { CancellationToken, Range } from 'vscode-languageserver/node';
import { analyzeDocument, type Analysis, type Span } from './core';

export function documentRange(document: TextDocument, span: Span): Range {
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

export class DocumentStore {
  private readonly open = new WeakMap<TextDocument, { version: number; analysis: Analysis }>();
  private readonly disk = new Map<string, DocumentAnalysis>();

  constructor(private readonly openDocument: (uri: string) => TextDocument | undefined) {}

  analyze(document: TextDocument): Analysis {
    const previous = this.open.get(document);
    if (previous?.version === document.version) return previous.analysis;
    const analysis = analyzeDocument(document.getText());
    this.open.set(document, { version: document.version, analysis });
    return analysis;
  }

  isCurrent(document: TextDocument, version: number, cancellation: CancellationToken): boolean {
    return !cancellation.isCancellationRequested && document.version === version && this.openDocument(document.uri) === document;
  }

  async load(uri: string): Promise<DocumentAnalysis | null> {
    let opened = this.openDocument(uri);
    if (opened) return { document: opened, analysis: this.analyze(opened) };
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
    if (opened) return { document: opened, analysis: this.analyze(opened) };
    const previous = this.disk.get(uri);
    if (previous?.document.getText() === text) return previous;
    const document = TextDocument.create(uri, 'thrift', 0, text);
    const result = { document, analysis: analyzeDocument(text) };
    this.disk.delete(uri);
    this.disk.set(uri, result);
    if (this.disk.size > 64) this.disk.delete(this.disk.keys().next().value!);
    return result;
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

  clear(): void {
    this.disk.clear();
  }
}
