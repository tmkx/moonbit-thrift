import {
  CancellationTokenSource,
  CodeActionKind,
  createConnection,
  DidChangeConfigurationNotification,
  DiagnosticSeverity,
  FoldingRangeKind,
  MarkupKind,
  PositionEncodingKind,
  ProposedFeatures,
  SymbolKind,
  TextDocuments,
  TextDocumentSyncKind,
  type DocumentSymbol,
  type FoldingRange,
  type Range,
  type CancellationToken,
  type TextEdit,
} from 'vscode-languageserver/node';
import { TextDocument } from 'vscode-languageserver-textdocument';
import { complete } from './completion';
import { analyzeDocument, foldingFor, queryCompletion, type Analysis, type CoreSymbol } from './core';
import { IncludeDependencies, validateReferences } from './diagnostics';
import { formatDocument } from './formatting';
import { DefinitionProvider, documentKey, includeDirectories } from './navigation';
import { quickFixes } from './quick-fixes';
import { ReferenceSearch } from './references';
import { WorkspaceSymbols } from './workspace-symbols';

const connection = createConnection(ProposedFeatures.all);
const documents = new TextDocuments(TextDocument);
const openFiles = new Map<string, string>();
const cache = new Map<string, { version: number; analysis: Analysis }>();
const workspaceSymbols = new WorkspaceSymbols();
const pending = new Map<string, { timer: ReturnType<typeof setTimeout>; cancellation: CancellationTokenSource }>();
const dependencies = new IncludeDependencies(scheduleDiagnostics);
const definitions = new DefinitionProvider((uri) => documents.get(uri) ?? documents.get(openFiles.get(documentKey(uri)) ?? uri), analysisFor);
let workspaceFolders: string[] = [];
let initialIncludePaths: string[] = [];
let supportsConfiguration = false;
let supportsConfigurationChanges = false;
let supportsDefinitionLinks = false;
let supportsVersionedEdits = false;
let supportsWorkspaceFolders = false;
let lineFoldingOnly = false;
let foldingLimit: number | undefined;
let hoverMarkup: MarkupKind = MarkupKind.PlainText;

function configuredPaths(settings: { includePaths?: unknown } | undefined): string[] {
  return Array.isArray(settings?.includePaths) ? settings.includePaths.filter((path): path is string => typeof path === 'string') : [];
}

connection.onInitialize((params) => {
  workspaceFolders = params.workspaceFolders?.map((folder) => folder.uri) ?? (params.rootUri ? [params.rootUri] : []);
  initialIncludePaths = configuredPaths(params.initializationOptions);
  supportsConfiguration = params.capabilities.workspace?.configuration === true;
  supportsConfigurationChanges = params.capabilities.workspace?.didChangeConfiguration?.dynamicRegistration === true;
  supportsDefinitionLinks = params.capabilities.textDocument?.definition?.linkSupport === true;
  supportsVersionedEdits = params.capabilities.workspace?.workspaceEdit?.documentChanges === true;
  supportsWorkspaceFolders = params.capabilities.workspace?.workspaceFolders === true;
  lineFoldingOnly = params.capabilities.textDocument?.foldingRange?.lineFoldingOnly === true;
  foldingLimit = params.capabilities.textDocument?.foldingRange?.rangeLimit;
  hoverMarkup = params.capabilities.textDocument?.hover?.contentFormat?.includes(MarkupKind.Markdown) ? MarkupKind.Markdown : MarkupKind.PlainText;
  return {
    capabilities: {
      positionEncoding: PositionEncodingKind.UTF16,
      textDocumentSync: { openClose: true, change: TextDocumentSyncKind.Incremental },
      documentSymbolProvider: { label: 'MoonBit Thrift' },
      workspaceSymbolProvider: true,
      definitionProvider: true,
      referencesProvider: true,
      renameProvider: { prepareProvider: true },
      foldingRangeProvider: true,
      documentFormattingProvider: true,
      codeActionProvider: { codeActionKinds: [CodeActionKind.QuickFix] },
      hoverProvider: true,
      completionProvider: { triggerCharacters: ['.', '/', '"', "'"] },
      workspace: { workspaceFolders: { supported: true, changeNotifications: true } },
    },
    serverInfo: { name: 'MoonBit Thrift', version: '0.0.0' },
  };
});

connection.onInitialized(() => {
  if (supportsConfigurationChanges) {
    void connection.client.register(DidChangeConfigurationNotification.type, { section: 'moonbitThrift.includePaths' }).catch((error) => {
      connection.console.warn(`Failed to subscribe to include path changes: ${String(error)}`);
    });
  }
  if (supportsWorkspaceFolders) connection.workspace.onDidChangeWorkspaceFolders(({ added, removed }) => {
    const removedUris = new Set(removed.map((folder) => folder.uri));
    workspaceFolders = [...new Set([...workspaceFolders.filter((uri) => !removedUris.has(uri)), ...added.map((folder) => folder.uri)])];
    refreshDiagnostics();
  });
});

function analysisFor(document: TextDocument): Analysis {
  const previous = cache.get(document.uri);
  if (previous?.version === document.version) return previous.analysis;
  const analysis = analyzeDocument(document.getText());
  cache.set(document.uri, { version: document.version, analysis });
  return analysis;
}

function range(document: TextDocument, span: { start: number; end: number }): Range {
  return { start: document.positionAt(span.start), end: document.positionAt(span.end) };
}

const symbolKinds: Record<CoreSymbol['kind'], SymbolKind> = {
  include: SymbolKind.File,
  namespace: SymbolKind.Namespace,
  typedef: SymbolKind.TypeParameter,
  const: SymbolKind.Constant,
  enum: SymbolKind.Enum,
  'enum-member': SymbolKind.EnumMember,
  struct: SymbolKind.Struct,
  union: SymbolKind.Struct,
  exception: SymbolKind.Class,
  service: SymbolKind.Interface,
  method: SymbolKind.Method,
  field: SymbolKind.Field,
  parameter: SymbolKind.Variable,
  throw: SymbolKind.Variable,
};

function documentSymbol(document: TextDocument, symbol: CoreSymbol): DocumentSymbol {
  return {
    name: symbol.name,
    detail: symbol.detail,
    kind: symbolKinds[symbol.kind],
    range: range(document, symbol.span),
    selectionRange: range(document, symbol.selection),
    children: symbol.children.map((child) => documentSymbol(document, child)),
  };
}

function clearPending(uri: string): void {
  const task = pending.get(uri);
  if (!task) return;
  clearTimeout(task.timer);
  task.cancellation.cancel();
  task.cancellation.dispose();
  pending.delete(uri);
}

function scheduleDiagnostics(uri: string): void {
  clearPending(uri);
  const cancellation = new CancellationTokenSource();
  const timer = setTimeout(() => {
    const document = documents.get(uri);
    if (!document) {
      clearPending(uri);
      return;
    }
    void publishDiagnostics(document, cancellation.token).finally(() => {
      if (pending.get(uri)?.cancellation !== cancellation) return;
      pending.delete(uri);
      cancellation.dispose();
    });
  }, 120);
  pending.set(uri, { timer, cancellation });
}

function refreshDiagnostics(): void {
  for (const uri of documents.keys()) scheduleDiagnostics(uri);
}

connection.onDidChangeConfiguration(({ settings }) => {
  if (!supportsConfiguration && settings?.moonbitThrift) initialIncludePaths = configuredPaths(settings.moonbitThrift);
  refreshDiagnostics();
});

async function publishDiagnostics(document: TextDocument, cancellation: CancellationToken): Promise<void> {
  const version = document.version;
  const current = () => !cancellation.isCancellationRequested && documents.get(document.uri)?.version === version;
  const candidates = new Set<string>();
  try {
    const analysis = analysisFor(document);
    const semantic = await validateReferences({ document, analysis }, definitions, configuredDirectories, (uri) => {
      if (!current()) return;
      candidates.add(uri);
      dependencies.watch(document.uri, uri);
    }, cancellation);
    if (!current()) return;
    dependencies.keep(document.uri, candidates);
    void connection.sendDiagnostics({
      uri: document.uri,
      version,
      diagnostics: [...analysis.diagnostics, ...semantic].map((diagnostic) => ({
        range: range(document, diagnostic.span),
        message: diagnostic.message,
        severity: DiagnosticSeverity.Error,
        code: diagnostic.code,
        source: 'moonbit-thrift',
      })),
    });
  } catch (error) {
    if (!current()) return;
    dependencies.keep(document.uri, candidates);
    connection.console.error(`Failed to analyze ${document.uri}: ${String(error)}`);
    void connection.sendDiagnostics({
      uri: document.uri,
      version,
      diagnostics: [{
        range: { start: { line: 0, character: 0 }, end: { line: 0, character: 0 } },
        severity: DiagnosticSeverity.Error,
        source: 'moonbit-thrift',
        code: 'analysis-failed',
        message: 'Thrift analysis failed. See the MoonBit Thrift output for details.',
      }],
    });
  }
}

documents.onDidOpen(({ document }) => openFiles.set(documentKey(document.uri), document.uri));
documents.onDidChangeContent(({ document }) => {
  scheduleDiagnostics(document.uri);
  dependencies.changed(document.uri);
});
documents.onDidClose(({ document }) => {
  const key = documentKey(document.uri);
  if (openFiles.get(key) === document.uri) openFiles.delete(key);
  clearPending(document.uri);
  cache.delete(document.uri);
  dependencies.keep(document.uri, new Set());
  dependencies.changed(document.uri);
  void connection.sendDiagnostics({ uri: document.uri, diagnostics: [] });
});

connection.onWorkspaceSymbol(({ query }, cancellation) => workspaceSymbols.find(query, workspaceFolders, documents.keys(), definitions, cancellation));

connection.onFoldingRanges(({ textDocument }, cancellation) => {
  const document = documents.get(textDocument.uri);
  if (!document || cancellation.isCancellationRequested) return [];
  const entries = foldingFor(document.getText()).map(({ span, comment }) => ({ ...range(document, span), comment }));
  entries.sort((a, b) => a.start.line - b.start.line || a.start.character - b.start.character || b.end.line - a.end.line);
  const ranges: FoldingRange[] = [];
  const seen = new Set<number>();
  for (const { start, end, comment } of entries) {
    if (start.line >= end.line || (lineFoldingOnly && seen.has(start.line))) continue;
    seen.add(start.line);
    ranges.push({
      startLine: start.line,
      endLine: end.line,
      ...(lineFoldingOnly ? {} : { startCharacter: start.character, endCharacter: end.character }),
      kind: comment ? FoldingRangeKind.Comment : undefined,
    });
  }
  return foldingLimit === undefined ? ranges : ranges.slice(0, foldingLimit);
});

connection.onDocumentFormatting(({ textDocument, options }, cancellation) => {
  const document = documents.get(textDocument.uri);
  if (!document || cancellation.isCancellationRequested) return [];
  const source = document.getText();
  const formatted = formatDocument(source, options);
  return formatted === null || cancellation.isCancellationRequested ? [] : [{
    range: range(document, { start: 0, end: source.length }),
    newText: formatted,
  }];
});

connection.onDocumentSymbol(({ textDocument }) => {
  const document = documents.get(textDocument.uri);
  if (!document) return [];
  return analysisFor(document).symbols.map((symbol) => documentSymbol(document, symbol));
});

async function configuredDirectories(uri: string): Promise<string[]> {
  if (!uri.startsWith('file:')) return [];
  const paths = supportsConfiguration
    ? configuredPaths(await connection.workspace.getConfiguration({ scopeUri: uri, section: 'moonbitThrift' }))
    : initialIncludePaths;
  return includeDirectories(uri, workspaceFolders, paths);
}

async function directoriesFor(document: TextDocument, cancellation: CancellationToken): Promise<string[] | null> {
  const version = document.version;
  const directories = await configuredDirectories(document.uri);
  return documents.get(document.uri)?.version === version && !cancellation.isCancellationRequested ? directories : null;
}

connection.onDefinition(async ({ textDocument, position }, cancellation) => {
  const document = documents.get(textDocument.uri);
  if (!document) return [];
  const directories = await directoriesFor(document, cancellation);
  if (!directories) return [];
  const links = await definitions.definition(document, position, directories, cancellation);
  return supportsDefinitionLinks ? links : links.map((link) => ({ uri: link.targetUri, range: link.targetSelectionRange }));
});

connection.onHover(async ({ textDocument, position }, cancellation) => {
  const document = documents.get(textDocument.uri);
  if (!document) return null;
  const directories = await directoriesFor(document, cancellation);
  if (!directories) return null;
  const info = await definitions.hover(document, position, directories, cancellation);
  if (!info) return null;
  const signature = hoverMarkup === MarkupKind.Markdown ? `\`\`\`thrift\n${info.content.signature}\n\`\`\`` : info.content.signature;
  const value = info.content.documentation ? `${signature}\n\n${info.content.documentation}` : signature;
  return { contents: { kind: hoverMarkup, value }, range: info.range };
});

connection.onCompletion(async ({ textDocument, position }, cancellation) => {
  const document = documents.get(textDocument.uri);
  if (!document || cancellation.isCancellationRequested) return [];
  const version = document.version;
  const offset = document.offsetAt(position);
  const query = queryCompletion(document.getText(), offset);
  if (!query) return [];
  const directories = query.kind === 'keyword' || !document.uri.startsWith('file:')
    ? []
    : await directoriesFor(document, cancellation);
  if (!directories) return [];
  const items = await complete(document, offset, query, analysisFor, definitions, directories, cancellation);
  return !cancellation.isCancellationRequested && documents.get(document.uri)?.version === version ? items : [];
});

connection.onReferences(async ({ textDocument, position, context }, cancellation) => {
  const document = documents.get(textDocument.uri);
  if (!document) return [];
  const search = new ReferenceSearch(definitions, configuredDirectories, cancellation);
  const target = await search.target({ document, analysis: analysisFor(document) }, position);
  return target ? search.occurrences(target, workspaceFolders, documents.keys(), context.includeDeclaration) : [];
});

connection.onPrepareRename(async ({ textDocument, position }, cancellation) => {
  const document = documents.get(textDocument.uri);
  if (!document) return null;
  const search = new ReferenceSearch(definitions, configuredDirectories, cancellation);
  const version = document.version;
  const target = await search.target({ document, analysis: analysisFor(document) }, position);
  if (!target || cancellation.isCancellationRequested || documents.get(document.uri)?.version !== version) return null;
  search.ensureRename(target);
  return { range: target.range, placeholder: target.symbol.name };
});

connection.onRenameRequest(async ({ textDocument, position, newName }, cancellation) => {
  const document = documents.get(textDocument.uri);
  if (!document) return null;
  const versions = new Map(documents.all().map((item) => [documentKey(item.uri), item.version]));
  const search = new ReferenceSearch(definitions, configuredDirectories, cancellation);
  const target = await search.target({ document, analysis: analysisFor(document) }, position);
  if (!target || cancellation.isCancellationRequested) return null;
  search.ensureRename(target, newName);
  const locations = await search.occurrences(target, workspaceFolders, documents.keys(), true, newName);
  if (cancellation.isCancellationRequested || documents.all().length !== versions.size ||
      documents.all().some((item) => versions.get(documentKey(item.uri)) !== item.version)) return null;
  const edits = new Map<string, TextEdit[]>();
  for (const { uri, range } of locations) {
    let documentEdits = edits.get(uri);
    if (!documentEdits) edits.set(uri, documentEdits = []);
    documentEdits.push({ range, newText: newName });
  }
  return supportsVersionedEdits
    ? { documentChanges: [...edits].map(([uri, edits]) => ({ textDocument: { uri, version: versions.get(documentKey(uri)) ?? null }, edits })) }
    : { changes: Object.fromEntries(edits) };
});

connection.onCodeAction(async ({ textDocument, context }, cancellation) => {
  if (context.only && !context.only.includes(CodeActionKind.QuickFix)) return [];
  const document = documents.get(textDocument.uri);
  if (!document || cancellation.isCancellationRequested || !context.diagnostics.some((item) =>
    item.source === 'moonbit-thrift' && (item.code === 'unresolved-type' || item.code === 'unresolved-service'))) return [];
  const version = document.version;
  const directories = await directoriesFor(document, cancellation);
  if (!directories) return [];
  const result = await quickFixes({ document, analysis: analysisFor(document) }, context.diagnostics, workspaceFolders, documents.keys(), definitions, directories, cancellation);
  return !cancellation.isCancellationRequested && documents.get(document.uri)?.version === version ? result : [];
});

connection.onShutdown(() => {
  for (const uri of pending.keys()) clearPending(uri);
  dependencies.clear();
  workspaceSymbols.clear();
  openFiles.clear();
  cache.clear();
  definitions.clear();
});

documents.listen(connection);
connection.listen();
