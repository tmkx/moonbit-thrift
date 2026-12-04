import { readFile, realpath, stat } from 'node:fs/promises';
import { dirname, isAbsolute, relative, resolve, sep } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { TextDocument } from 'vscode-languageserver-textdocument';
import type { CancellationToken, Range, TextEdit } from 'vscode-languageserver/node';
import { analyzeDocument, type Analysis, type Span, type ThriftDialect } from './core';

export function documentRange(document: TextDocument, span: Span): Range {
  return { start: document.positionAt(span.start), end: document.positionAt(span.end) };
}

export function isCommentAt(analysis: Analysis, offset: number): boolean {
  return analysis.comments.some(({ span }) => span.start <= offset && offset < span.end);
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

export async function physicalDocumentKey(uri: string): Promise<string> {
  const key = documentKey(uri);
  if (!key.startsWith('file:')) return key;
  try {
    return documentKey(pathToFileURL(await realpath(fileURLToPath(key))).href);
  } catch {
    return key;
  }
}

export function workspaceRoot(path: string, folders: readonly string[], accepts = (_relativePath: string) => true): string | undefined {
  let root: string | undefined;
  for (const uri of folders) {
    if (!uri.startsWith('file:')) continue;
    const folder = resolve(fileURLToPath(uri));
    const local = relative(folder, path);
    if (local === '..' || local.startsWith(`..${sep}`) || isAbsolute(local) || !accepts(local)) continue;
    if (!root || folder.length > root.length) root = folder;
  }
  return root;
}

export function includeDirectories(uri: string, folders: readonly string[], paths: readonly string[]): string[] {
  if (!uri.startsWith('file:')) return [];
  const sourcePath = fileURLToPath(uri);
  const root = workspaceRoot(sourcePath, folders) ?? dirname(sourcePath);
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

export function qualifiedNameEdits({ document, analysis }: DocumentAnalysis, span: Span, previous: string, next: string): TextEdit[] | undefined {
  const text = document.getText();
  const whole = { range: documentRange(document, span), newText: next };
  if (text.slice(span.start, span.end) === previous) return [whole];

  const segments: { name: string; span: Span }[] = [];
  let offset = span.start;
  function collect(end: number): void {
    for (const match of text.slice(offset, end).matchAll(/[A-Za-z_]\w*/g)) {
      const start = offset + match.index;
      segments.push({ name: match[0], span: { start, end: start + match[0].length } });
    }
  }
  for (const { span: comment } of analysis.comments) {
    if (comment.end <= offset) continue;
    if (comment.start >= span.end) break;
    collect(comment.start);
    offset = comment.end;
  }
  collect(span.end);
  if (segments.map(({ name }) => name).join('.') !== previous) return;
  const replacements = next.split('.');
  // Changing the number of segments can discard comments between them.
  if (segments.length !== replacements.length) return offset === span.start ? [whole] : undefined;
  return segments.flatMap(({ name, span }, index) => name === replacements[index] ? [] : [{
    range: documentRange(document, span), newText: replacements[index],
  }]);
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
  const firstDeclaration = analysis.symbols.findIndex(({ kind }) => kind !== 'namespace' && kind !== 'include' && kind !== 'package');
  const headers = firstDeclaration < 0 ? analysis.symbols : analysis.symbols.slice(0, firstDeclaration);
  const last = headers.filter(({ kind }) => kind === 'include').at(-1) ?? headers.filter(({ kind }) => kind === 'package').at(-1);
  let end = last?.span.end ?? 0;
  if (last) {
    // A trailing block comment may end several lines after the directive.
    for (const { span } of analysis.comments) {
      if (span.start < end) continue;
      if (!/^[ \t]*$/.test(text.slice(end, span.start))) break;
      end = span.end;
    }
  }
  const after = last ? document.offsetAt({ line: document.positionAt(end).line + 1, character: 0 }) : 0;
  const declaration = analysis.symbols[firstDeclaration];
  const append = after > end && (!declaration || after <= declaration.span.start);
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
  private readonly open = new WeakMap<TextDocument, { version: number } & Partial<Record<ThriftDialect, Analysis>>>();
  private readonly openPaths = new Map<TextDocument, Promise<string>>();
  private aliases?: Promise<Map<string, TextDocument[]>>;
  private readonly aliasViews = new WeakMap<TextDocument, { version: number; documents: Map<string, TextDocument> }>();
  private readonly aliasSources = new WeakMap<TextDocument, TextDocument>();
  private readonly disk = new Map<string, DocumentAnalysis>();

  constructor(private readonly openDocument: (uri: string) => TextDocument | undefined) {}

  opened(document: TextDocument): void {
    if (!document.uri.startsWith('file:')) return;
    this.openPaths.set(document, physicalDocumentKey(document.uri));
    this.aliases = undefined;
  }

  closed(document: TextDocument): void {
    if (this.openPaths.delete(document)) this.aliases = undefined;
  }

  private openAliases() {
    return this.aliases ??= Promise.all([...this.openPaths].map(async ([document, path]) => [await path, document] as const))
      .then((entries) => {
        const aliases = new Map<string, TextDocument[]>();
        for (const [path, document] of entries) {
          let documents = aliases.get(path);
          if (!documents) aliases.set(path, documents = []);
          documents.push(document);
        }
        return aliases;
      });
  }

  async openDocumentsForPhysicalPath(physical: string): Promise<TextDocument[]> {
    if (!this.openPaths.size) return [];
    const candidates = (await this.openAliases()).get(physical) ?? [];
    const matches = await Promise.all(candidates.map(async (document) =>
      (documentKey(document.uri) === physical || await physicalDocumentKey(document.uri) === physical) && this.openPaths.has(document)));
    return candidates.filter((_, index) => matches[index]);
  }

  analyze(document: TextDocument, dialect: ThriftDialect = 'compatible'): Analysis {
    let cache = this.open.get(document);
    if (cache?.version !== document.version) this.open.set(document, cache = { version: document.version });
    return cache[dialect] ??= analyzeDocument(document.getText(), dialect);
  }

  isCurrent(document: TextDocument, version: number, cancellation: CancellationToken): boolean {
    return !cancellation.isCancellationRequested && document.version === version && this.openDocument(document.uri) === document;
  }

  editorDocument(document: TextDocument): TextDocument {
    return this.aliasSources.get(document) ?? document;
  }

  loadOpen(uri: string): DocumentAnalysis | null {
    const document = this.openDocument(uri);
    return document ? { document, analysis: this.analyze(document) } : null;
  }

  async load(uri: string): Promise<DocumentAnalysis | null> {
    const opened = this.loadOpen(uri);
    if (opened) return opened;
    if (uri.startsWith('file:') && this.openPaths.size) {
      const [physical, index] = await Promise.all([physicalDocumentKey(uri), this.openAliases()]);
      const aliases = index.get(physical)?.filter((document) => this.openPaths.has(document)) ?? [];
      const alias = aliases[0];
      if (alias && (documentKey(alias.uri) === physical || await physicalDocumentKey(alias.uri) === physical) &&
          this.openPaths.has(alias) && aliases.every((document) => !this.openPaths.has(document) || document.getText() === alias.getText())) {
        const exact = this.loadOpen(uri);
        if (exact) return exact;
        // Use the open text with a separate lexical document and symbol table.
        // Relative includes and the symbols they resolve can differ between paths.
        let views = this.aliasViews.get(alias);
        if (views?.version !== alias.version) this.aliasViews.set(alias, views = { version: alias.version, documents: new Map() });
        let document = views.documents.get(uri);
        if (!document) {
          document = TextDocument.create(uri, 'thrift', alias.version, alias.getText());
          this.aliasSources.set(document, alias);
          views.documents.set(uri, document);
          if (views.documents.size > 64) views.documents.delete(views.documents.keys().next().value!);
        }
        return { document, analysis: this.analyze(document) };
      }
    }
    const disk = await this.loadDisk(uri);
    // An editor buffer may have opened while the disk read was in progress.
    return this.loadOpen(uri) ?? disk;
  }

  async diskText(uri: string): Promise<string | undefined> {
    try {
      const path = fileURLToPath(uri);
      if ((await stat(path)).isFile()) return await readFile(path, 'utf8');
    } catch {
      return undefined;
    }
  }

  async loadDisk(uri: string): Promise<DocumentAnalysis | null> {
    const text = await this.diskText(uri);
    if (text === undefined) return null;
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
    load = (uri: string) => this.load(uri),
  ): Promise<DocumentAnalysis | null> {
    if (cancellation.isCancellationRequested) return null;
    for (const uri of includeCandidateUris(source.uri, path, directories)) {
      onCandidate?.(uri);
      const loaded = await load(uri);
      if (cancellation.isCancellationRequested) return null;
      if (loaded) {
        if (onCandidate) {
          const physical = await physicalDocumentKey(uri);
          if (cancellation.isCancellationRequested) return null;
          if (physical !== uri) onCandidate(physical);
        }
        return loaded;
      }
    }
    return null;
  }

  clear(): void {
    this.disk.clear();
    this.openPaths.clear();
    this.aliases = undefined;
  }
}
