import { readFile, stat } from 'node:fs/promises';
import { dirname, isAbsolute, relative, resolve, sep } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { TextDocument } from 'vscode-languageserver-textdocument';
import type { CancellationToken, Range, TextEdit } from 'vscode-languageserver/node';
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

export function includeCandidateUris(uri: string, path: string, directories: readonly string[]): string[] {
  if (!uri.startsWith('file:') || !path || path.includes('\0')) return [];
  const includePath = path.replaceAll('\\', sep).replaceAll('/', sep);
  const candidates = isAbsolute(includePath) ? [includePath] : [
    resolve(dirname(fileURLToPath(uri)), includePath),
    ...directories.map((directory) => resolve(directory, includePath)),
  ];
  return [...new Set(candidates.map((candidate) => documentKey(pathToFileURL(candidate).href)))];
}

export function escapeIncludePath(path: string, quote: string): string {
  return path.replaceAll('\\', '\\\\').replaceAll(quote, `\\${quote}`)
    .replaceAll('\n', '\\n').replaceAll('\r', '\\r').replaceAll('\t', '\\t');
}

export interface DocumentAnalysis {
  document: TextDocument;
  analysis: Analysis;
}

export function documentEol(text: string): string {
  return text.match(/\r\n|\r|\n/)?.[0] ?? '\n';
}

function afterLeadingHeader(text: string, comments: Analysis['comments']): number {
  let start = text.charCodeAt(0) === 0xfeff ? 1 : 0;
  let end = start;
  for (const { span } of comments) {
    if (!/^[ \t\r\n]*$/.test(text.slice(end, span.start))) break;
    end = span.end;
    // A blank line separates a file header from documentation on the next declaration.
    const gap = /^[ \t]*(?:\r\n|\r(?!\n)|\n)(?:[ \t]*(?:\r\n|\r(?!\n)|\n))+/.exec(text.slice(end));
    if (gap) start = end + gap[0].length;
  }
  return start;
}

export function includeEdit(source: DocumentAnalysis, path: string): TextEdit {
  const { document, analysis } = source;
  const text = document.getText();
  const newline = documentEol(text);
  const header = analysis.symbols.find((symbol) => symbol.kind !== 'namespace' && symbol.kind !== 'include');
  const last = analysis.symbols.filter((symbol) => symbol.kind === 'include' && (!header || symbol.span.start < header.span.start)).at(-1);
  let end = last?.span.end ?? 0;
  if (last) {
    // A trailing block comment may end several lines after the include itself.
    for (const { span } of analysis.comments) {
      if (span.start < end) continue;
      if (!/^[ \t]*$/.test(text.slice(end, span.start))) break;
      end = span.end;
    }
  }
  const after = last ? document.offsetAt({ line: document.positionAt(end).line + 1, character: 0 }) : 0;
  const append = after > end && (!header || after <= header.span.start);
  const start = append ? after : afterLeadingHeader(text, analysis.comments);
  const escaped = escapeIncludePath(path, '"');
  return { range: documentRange(document, { start, end: start }), newText: `include "${escaped}"${newline}${append ? '' : newline}` };
}

export const includePrefix = /^[A-Za-z_]\w*(?:\.[A-Za-z_]\w*)*$/;

export function includeFilePrefix(path: string): string {
  const name = path.slice(Math.max(path.lastIndexOf('/'), path.lastIndexOf('\\')) + 1);
  return name.replace(/\.thrift$/i, '');
}

export function includePrefixesOverlap(a: string, b: string): boolean {
  return a === b || a.startsWith(`${b}.`) || b.startsWith(`${a}.`);
}

export class DocumentStore {
  private readonly open = new WeakMap<TextDocument, { version: number; standard?: Analysis; apache?: Analysis }>();
  private readonly disk = new Map<string, DocumentAnalysis>();

  constructor(private readonly openDocument: (uri: string) => TextDocument | undefined) {}

  analyze(document: TextDocument, apacheFieldIds = false): Analysis {
    let cache = this.open.get(document);
    if (cache?.version !== document.version) this.open.set(document, cache = { version: document.version });
    const key = apacheFieldIds ? 'apache' : 'standard';
    return cache[key] ??= analyzeDocument(document.getText(), apacheFieldIds);
  }

  isCurrent(document: TextDocument, version: number, cancellation: CancellationToken): boolean {
    return !cancellation.isCancellationRequested && document.version === version && this.openDocument(document.uri) === document;
  }

  loadOpen(uri: string): DocumentAnalysis | null {
    const document = this.openDocument(uri);
    return document ? { document, analysis: this.analyze(document) } : null;
  }

  async load(uri: string): Promise<DocumentAnalysis | null> {
    const opened = this.loadOpen(uri);
    if (opened) return opened;
    const disk = await this.loadDisk(uri);
    // An editor buffer may have opened while the disk read was in progress.
    return this.loadOpen(uri) ?? disk;
  }

  async loadDisk(uri: string): Promise<DocumentAnalysis | null> {
    let text: string;
    try {
      const path = fileURLToPath(uri);
      if (!(await stat(path)).isFile()) return null;
      text = await readFile(path, 'utf8');
    } catch {
      return null;
    }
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
    if (cancellation.isCancellationRequested) return null;
    for (const uri of includeCandidateUris(source.uri, path, directories)) {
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
