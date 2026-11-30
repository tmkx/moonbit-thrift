import {
  createConnection,
  DiagnosticSeverity,
  PositionEncodingKind,
  ProposedFeatures,
  SymbolKind,
  TextDocuments,
  TextDocumentSyncKind,
  type DocumentSymbol,
  type Range,
} from 'vscode-languageserver/node';
import { TextDocument } from 'vscode-languageserver-textdocument';
import { analyzeDocument, type Analysis, type CoreSymbol } from './core';
import { DefinitionProvider, includeDirectories } from './navigation';

const connection = createConnection(ProposedFeatures.all);
const documents = new TextDocuments(TextDocument);
const cache = new Map<string, { version: number; analysis: Analysis }>();
const pending = new Map<string, ReturnType<typeof setTimeout>>();
const definitions = new DefinitionProvider((uri) => documents.get(uri), analysisFor);
let workspaceFolders: string[] = [];
let initialIncludePaths: string[] = [];
let supportsConfiguration = false;
let supportsDefinitionLinks = false;
let supportsWorkspaceFolders = false;

function configuredPaths(settings: { includePaths?: unknown } | undefined): string[] {
  return Array.isArray(settings?.includePaths) ? settings.includePaths.filter((path): path is string => typeof path === 'string') : [];
}

connection.onInitialize((params) => {
  workspaceFolders = params.workspaceFolders?.map((folder) => folder.uri) ?? (params.rootUri ? [params.rootUri] : []);
  initialIncludePaths = configuredPaths(params.initializationOptions);
  supportsConfiguration = params.capabilities.workspace?.configuration === true;
  supportsDefinitionLinks = params.capabilities.textDocument?.definition?.linkSupport === true;
  supportsWorkspaceFolders = params.capabilities.workspace?.workspaceFolders === true;
  return {
    capabilities: {
      positionEncoding: PositionEncodingKind.UTF16,
      textDocumentSync: { openClose: true, change: TextDocumentSyncKind.Incremental },
      documentSymbolProvider: { label: 'MoonBit Thrift' },
      definitionProvider: true,
      workspace: { workspaceFolders: { supported: true, changeNotifications: true } },
    },
    serverInfo: { name: 'MoonBit Thrift', version: '0.0.0' },
  };
});

connection.onInitialized(() => {
  if (supportsWorkspaceFolders) connection.workspace.onDidChangeWorkspaceFolders(({ added, removed }) => {
    const removedUris = new Set(removed.map((folder) => folder.uri));
    workspaceFolders = [...new Set([...workspaceFolders.filter((uri) => !removedUris.has(uri)), ...added.map((folder) => folder.uri)])];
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
  const timer = pending.get(uri);
  if (timer) clearTimeout(timer);
  pending.delete(uri);
}

function publishDiagnostics(document: TextDocument): void {
  try {
    const analysis = analysisFor(document);
    void connection.sendDiagnostics({
      uri: document.uri,
      version: document.version,
      diagnostics: analysis.diagnostics.map((diagnostic) => ({
        range: range(document, diagnostic.span),
        message: diagnostic.message,
        severity: DiagnosticSeverity.Error,
        code: diagnostic.code,
        source: 'moonbit-thrift',
      })),
    });
  } catch (error) {
    connection.console.error(`Failed to analyze ${document.uri}: ${String(error)}`);
    void connection.sendDiagnostics({
      uri: document.uri,
      version: document.version,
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

documents.onDidOpen(({ document }) => publishDiagnostics(document));
documents.onDidChangeContent(({ document }) => {
  if (cache.get(document.uri)?.version === document.version) return;
  clearPending(document.uri);
  // Parse the latest document after a short pause; never publish an older version.
  pending.set(document.uri, setTimeout(() => {
    pending.delete(document.uri);
    const latest = documents.get(document.uri);
    if (latest) publishDiagnostics(latest);
  }, 120));
});
documents.onDidClose(({ document }) => {
  clearPending(document.uri);
  cache.delete(document.uri);
  void connection.sendDiagnostics({ uri: document.uri, diagnostics: [] });
});

connection.onDocumentSymbol(({ textDocument }) => {
  const document = documents.get(textDocument.uri);
  if (!document) return [];
  return analysisFor(document).symbols.map((symbol) => documentSymbol(document, symbol));
});

connection.onDefinition(async ({ textDocument, position }, cancellation) => {
  const document = documents.get(textDocument.uri);
  if (!document) return [];
  const version = document.version;
  const paths = supportsConfiguration
    ? configuredPaths(await connection.workspace.getConfiguration({ scopeUri: document.uri, section: 'moonbitThrift' }))
    : initialIncludePaths;
  if (documents.get(document.uri)?.version !== version || cancellation.isCancellationRequested) return [];
  const links = await definitions.definition(document, position, includeDirectories(document.uri, workspaceFolders, paths), cancellation);
  return supportsDefinitionLinks ? links : links.map((link) => ({ uri: link.targetUri, range: link.targetSelectionRange }));
});

connection.onShutdown(() => {
  for (const uri of pending.keys()) clearPending(uri);
  cache.clear();
  definitions.clear();
});

documents.listen(connection);
connection.listen();
