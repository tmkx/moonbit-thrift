import {
  CancellationTokenSource,
  CodeActionKind,
  createConnection,
  FileChangeType,
  DidChangeConfigurationNotification,
  DiagnosticSeverity,
  FoldingRangeKind,
  FileOperationPatternKind,
  MarkupKind,
  MessageType,
  ShowMessageNotification,
  PositionEncodingKind,
  ProposedFeatures,
  TextDocuments,
  TextDocumentSyncKind,
  type FoldingRange,
  type CodeLens,
  type CancellationToken,
  type Position,
  type TextEdit,
} from 'vscode-languageserver/node';
import { TextDocument } from 'vscode-languageserver-textdocument';
import { complete, completeImports } from './completion';
import { foldingFor, queryCompletion } from './core';
import { IncludeDependencies, validateReferences, type SemanticDiagnostic } from './diagnostics';
import { DocumentStore, documentKey, documentRange, includeDirectories } from './documents';
import { planFileRename } from './file-rename';
import { formatDocument, formatSelection } from './formatting';
import { Navigation, ReferenceResolver } from './navigation';
import { isFixableDiagnostic, quickFixes } from './quick-fixes';
import { ReferenceSearch } from './references';
import { semanticTokenModifiers, semanticTokenTypes, semanticTokens, inlayHints } from './semantic';
import { ServiceHierarchy } from './service-hierarchy';
import { documentSelectionRanges, documentSymbols, WorkspaceSymbols } from './workspace-symbols';

const connection = createConnection(ProposedFeatures.all);
const documents = new TextDocuments(TextDocument);
const openFiles = new Map<string, string>();
const workspaceSymbols = new WorkspaceSymbols();
const pending = new Map<string, { timer: ReturnType<typeof setTimeout>; cancellation: CancellationTokenSource }>();
const dependencies = new IncludeDependencies(scheduleDiagnostics);
const store = new DocumentStore((uri) => documents.get(uri) ?? documents.get(openFiles.get(documentKey(uri)) ?? uri));
const navigation = new Navigation(store, configuredDirectories);
let workspaceFolders: string[] = [];
let initialIncludePaths: string[] = [];
let supportsConfiguration = false;
let supportsConfigurationChanges = false;
let supportsDefinitionLinks = false;
let supportsTypeDefinitionLinks = false;
let supportsDiagnosticRelatedInformation = false;
let supportsVersionedEdits = false;
let supportsWorkspaceFolders = false;
let workspaceFileEvents = false;
let lineFoldingOnly = false;
let foldingLimit: number | undefined;
let hoverMarkup: MarkupKind = MarkupKind.PlainText;

function configuredPaths(settings: { includePaths?: unknown } | undefined): string[] {
  return Array.isArray(settings?.includePaths) ? settings.includePaths.filter((path): path is string => typeof path === 'string') : [];
}

connection.onInitialize((params) => {
  workspaceFolders = params.workspaceFolders?.map((folder) => folder.uri) ?? (params.rootUri ? [params.rootUri] : []);
  initialIncludePaths = configuredPaths(params.initializationOptions);
  workspaceFileEvents = params.initializationOptions?.workspaceFileEvents === true;
  if (workspaceFileEvents) workspaceSymbols.watch(workspaceFolders);
  supportsConfiguration = params.capabilities.workspace?.configuration === true;
  supportsConfigurationChanges = params.capabilities.workspace?.didChangeConfiguration?.dynamicRegistration === true;
  supportsDefinitionLinks = params.capabilities.textDocument?.definition?.linkSupport === true;
  supportsTypeDefinitionLinks = params.capabilities.textDocument?.typeDefinition?.linkSupport === true;
  supportsDiagnosticRelatedInformation = params.capabilities.textDocument?.publishDiagnostics?.relatedInformation === true;
  supportsVersionedEdits = params.capabilities.workspace?.workspaceEdit?.documentChanges === true;
  supportsWorkspaceFolders = params.capabilities.workspace?.workspaceFolders === true;
  lineFoldingOnly = params.capabilities.textDocument?.foldingRange?.lineFoldingOnly === true;
  foldingLimit = params.capabilities.textDocument?.foldingRange?.rangeLimit;
  hoverMarkup = params.capabilities.textDocument?.hover?.contentFormat?.includes(MarkupKind.Markdown) ? MarkupKind.Markdown : MarkupKind.PlainText;
  return {
    capabilities: {
      positionEncoding: PositionEncodingKind.UTF16,
      textDocumentSync: { openClose: true, change: TextDocumentSyncKind.Incremental },
      selectionRangeProvider: true,
      documentSymbolProvider: { label: 'MoonBit Thrift' },
      workspaceSymbolProvider: true,
      documentHighlightProvider: true,
      semanticTokensProvider: { legend: { tokenTypes: [...semanticTokenTypes], tokenModifiers: [...semanticTokenModifiers] }, full: true },
      inlayHintProvider: true,
      typeHierarchyProvider: true,
      codeLensProvider: { resolveProvider: true },
      definitionProvider: true,
      typeDefinitionProvider: true,
      implementationProvider: true,
      referencesProvider: true,
      renameProvider: { prepareProvider: true },
      foldingRangeProvider: true,
      documentFormattingProvider: true,
      documentRangeFormattingProvider: true,
      codeActionProvider: { codeActionKinds: [CodeActionKind.QuickFix] },
      hoverProvider: true,
      completionProvider: { triggerCharacters: ['.', '/', '"', "'"] },
      workspace: {
        workspaceFolders: { supported: true, changeNotifications: true },
        fileOperations: params.capabilities.workspace?.fileOperations?.willRename ? {
          willRename: { filters: [
            { scheme: 'file', pattern: { glob: '**/*.thrift', matches: FileOperationPatternKind.file, options: { ignoreCase: true } } },
            { scheme: 'file', pattern: { glob: '**/*', matches: FileOperationPatternKind.folder } },
          ] },
        } : undefined,
      },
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
    if (workspaceFileEvents) workspaceSymbols.watch(workspaceFolders);
    refreshDiagnostics();
  });
});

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
  const current = () => store.isCurrent(document, version, cancellation);
  const candidates = new Set<string>();
  const resolver = new ReferenceResolver(store, configuredDirectories, cancellation, (uri) => {
    if (!current()) return;
    candidates.add(uri);
    dependencies.watch(document.uri, uri);
  });
  try {
    const analysis = store.analyze(document);
    const semantic = await validateReferences({ document, analysis }, resolver, cancellation);
    if (!current()) return;
    dependencies.keep(document.uri, candidates);
    void connection.sendDiagnostics({
      uri: document.uri,
      version,
      diagnostics: [...analysis.diagnostics, ...semantic].map((diagnostic: SemanticDiagnostic) => ({
        range: documentRange(document, diagnostic.span),
        message: diagnostic.message,
        severity: diagnostic.severity === 'warning' ? DiagnosticSeverity.Warning : DiagnosticSeverity.Error,
        code: diagnostic.code,
        source: 'moonbit-thrift',
        relatedInformation: supportsDiagnosticRelatedInformation ? diagnostic.relatedInformation : undefined,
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
  dependencies.keep(document.uri, new Set());
  dependencies.changed(document.uri);
  workspaceSymbols.changed([{ uri: document.uri, type: FileChangeType.Changed }]);
  void connection.sendDiagnostics({ uri: document.uri, diagnostics: [] });
});

connection.onDidChangeWatchedFiles(({ changes }) => workspaceSymbols.changed(changes));

connection.onWorkspaceSymbol(({ query }, cancellation) => workspaceSymbols.find(query, workspaceFolders, documents.keys(), store, cancellation));

function hasCodeAfterFold(document: TextDocument, end: Position): boolean {
  let tail = document.getText({ start: end, end: { line: end.line + 1, character: 0 } });
  for (;;) {
    tail = tail.replace(/^[\s,;)\]}>]+/, '');
    if (!tail || tail.startsWith('//') || tail.startsWith('#')) return false;
    if (!tail.startsWith('/*')) return true;
    const close = tail.indexOf('*/', 2);
    if (close < 0) return false;
    tail = tail.slice(close + 2);
  }
}

connection.onFoldingRanges(({ textDocument }, cancellation) => {
  const document = documents.get(textDocument.uri);
  if (!document || cancellation.isCancellationRequested) return [];
  const entries = foldingFor(document.getText()).map(({ span, comment }) => ({ ...documentRange(document, span), comment }));
  entries.sort((a, b) => a.start.line - b.start.line || a.start.character - b.start.character || b.end.line - a.end.line);
  const ranges: FoldingRange[] = [];
  const seen = new Set<number>();
  for (const { start, end, comment } of entries) {
    if (start.line >= end.line || (lineFoldingOnly && seen.has(start.line))) continue;
    const endLine = lineFoldingOnly && hasCodeAfterFold(document, end) ? end.line - 1 : end.line;
    if (start.line >= endLine) continue;
    seen.add(start.line);
    ranges.push({
      startLine: start.line,
      endLine,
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
    range: documentRange(document, { start: 0, end: source.length }),
    newText: formatted,
  }];
});

connection.onDocumentRangeFormatting(({ textDocument, range, options }, cancellation) => {
  const document = documents.get(textDocument.uri);
  if (!document || cancellation.isCancellationRequested) return [];
  const selection = { start: document.offsetAt(range.start), end: document.offsetAt(range.end) };
  return formatSelection(document.getText(), selection, options).map(({ span, newText }) => ({ range: documentRange(document, span), newText }));
});

connection.onDocumentSymbol(({ textDocument }) => {
  const document = documents.get(textDocument.uri);
  if (!document) return [];
  return documentSymbols({ document, analysis: store.analyze(document) });
});

connection.onSelectionRanges(({ textDocument, positions }, cancellation) => {
  const document = documents.get(textDocument.uri);
  if (!document || cancellation.isCancellationRequested) return [];
  return documentSelectionRanges({ document, analysis: store.analyze(document) }, positions);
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
  return store.isCurrent(document, version, cancellation) ? directories : null;
}

connection.onDefinition(async ({ textDocument, position }, cancellation) => {
  const document = documents.get(textDocument.uri);
  if (!document) return [];
  const directories = await directoriesFor(document, cancellation);
  if (!directories) return [];
  const links = await navigation.definition(document, position, directories, cancellation);
  return supportsDefinitionLinks ? links : links.map((link) => ({ uri: link.targetUri, range: link.targetSelectionRange }));
});

connection.onTypeDefinition(async ({ textDocument, position }, cancellation) => {
  const document = documents.get(textDocument.uri);
  if (!document) return [];
  const links = await navigation.typeDefinition(document, position, cancellation);
  return supportsTypeDefinitionLinks ? links : links.map((link) => ({ uri: link.targetUri, range: link.targetSelectionRange }));
});

connection.onHover(async ({ textDocument, position }, cancellation) => {
  const document = documents.get(textDocument.uri);
  if (!document) return null;
  const directories = await directoriesFor(document, cancellation);
  if (!directories) return null;
  const info = await navigation.hover(document, position, directories, cancellation);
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
  const directories = query.kind === 'include' || query.kind === 'cpp-include' ? await directoriesFor(document, cancellation) : [];
  if (!directories) return [];
  const resolver = new ReferenceResolver(store, configuredDirectories, cancellation);
  const source = { document, analysis: store.analyze(document) };
  const items = await complete(source, offset, query, resolver, directories, cancellation);
  if (!store.isCurrent(document, version, cancellation)) return [];
  const imported = await completeImports(source, query, workspaceSymbols, workspaceFolders, documents.keys(), store, resolver, cancellation);
  return store.isCurrent(document, version, cancellation) ? [...items, ...imported] : [];
});

function referenceSearch(cancellation: CancellationToken): ReferenceSearch {
  return new ReferenceSearch(new ReferenceResolver(store, configuredDirectories, cancellation), cancellation);
}

connection.onDocumentHighlight(async ({ textDocument, position }, cancellation) => {
  const document = documents.get(textDocument.uri);
  if (!document || cancellation.isCancellationRequested) return [];
  const version = document.version;
  const highlights = await referenceSearch(cancellation).highlights({ document, analysis: store.analyze(document) }, position);
  return store.isCurrent(document, version, cancellation) ? highlights : [];
});

connection.languages.semanticTokens.on(async ({ textDocument }, cancellation) => {
  const document = documents.get(textDocument.uri);
  if (!document || cancellation.isCancellationRequested) return { data: [] };
  const version = document.version;
  const resolver = new ReferenceResolver(store, configuredDirectories, cancellation);
  const result = await semanticTokens({ document, analysis: store.analyze(document) }, resolver, cancellation);
  return store.isCurrent(document, version, cancellation) ? result : { data: [] };
});

connection.languages.inlayHint.on(({ textDocument, range }, cancellation) => {
  const document = documents.get(textDocument.uri);
  if (!document || cancellation.isCancellationRequested) return [];
  return inlayHints({ document, analysis: store.analyze(document) }, range);
});

function serviceHierarchy(cancellation: CancellationToken): ServiceHierarchy {
  const resolver = new ReferenceResolver(store, configuredDirectories, cancellation);
  return new ServiceHierarchy(store, resolver, workspaceSymbols, workspaceFolders, documents.keys(), cancellation);
}

connection.languages.typeHierarchy.onPrepare(({ textDocument, position }, cancellation) => {
  const document = documents.get(textDocument.uri);
  if (!document || cancellation.isCancellationRequested) return [];
  return serviceHierarchy(cancellation).prepare({ document, analysis: store.analyze(document) }, position);
});

connection.languages.typeHierarchy.onSupertypes(({ item }, cancellation) => serviceHierarchy(cancellation).supertypes(item));
connection.languages.typeHierarchy.onSubtypes(({ item }, cancellation) => serviceHierarchy(cancellation).subtypes(item));

connection.onCodeLens(({ textDocument }) => {
  const document = documents.get(textDocument.uri);
  if (!document) return [];
  return store.analyze(document).symbols.filter(({ kind }) => kind === 'service').map((symbol): CodeLens => ({
    range: documentRange(document, symbol.selection),
    data: { uri: document.uri, position: document.positionAt(symbol.selection.start), version: document.version },
  }));
});

connection.onCodeLensResolve(async (lens, cancellation) => {
  const data = lens.data as { uri?: string; position?: Position; version?: number } | undefined;
  const document = data?.uri ? documents.get(data.uri) : undefined;
  if (!document || !data?.position || document.version !== data.version || cancellation.isCancellationRequested) return lens;
  const locations = await referenceSearch(cancellation).derivedServices(
    { document, analysis: store.analyze(document) }, data.position, workspaceFolders, documents.keys(),
    (name) => workspaceSymbols.referenceFiles('service', name, store, cancellation),
  );
  if (!store.isCurrent(document, data.version, cancellation)) return lens;
  return {
    ...lens,
    command: {
      title: locations.length === 1 ? '1 implementation' : `${locations.length} implementations`,
      command: 'editor.action.showReferences', arguments: [document.uri, data.position, locations],
    },
  };
});

connection.onImplementation(async ({ textDocument, position }, cancellation) => {
  const document = documents.get(textDocument.uri);
  if (!document || cancellation.isCancellationRequested) return [];
  const version = document.version;
  const locations = await referenceSearch(cancellation).derivedServices(
    { document, analysis: store.analyze(document) }, position, workspaceFolders, documents.keys(),
    (name) => workspaceSymbols.referenceFiles('service', name, store, cancellation),
  );
  return store.isCurrent(document, version, cancellation) ? locations : [];
});

connection.onReferences(async ({ textDocument, position, context }, cancellation) => {
  const document = documents.get(textDocument.uri);
  if (!document) return [];
  const version = document.version;
  const search = referenceSearch(cancellation);
  const source = { document, analysis: store.analyze(document) };
  const includes = await search.includeReferences(
    source, position, workspaceFolders, documents.keys(),
    (target) => workspaceSymbols.includeFiles(target, store, cancellation),
  );
  if (includes !== undefined) return store.isCurrent(document, version, cancellation) ? includes : [];
  const target = await search.target(source, position);
  if (!target || !store.isCurrent(document, version, cancellation)) return [];
  const candidates = await workspaceSymbols.referenceFiles(target.kind, target.symbol.name, store, cancellation);
  const locations = await search.occurrences(target, workspaceFolders, documents.keys(), context.includeDeclaration, { candidates });
  return store.isCurrent(document, version, cancellation) ? locations : [];
});

connection.onPrepareRename(async ({ textDocument, position }, cancellation) => {
  const document = documents.get(textDocument.uri);
  if (!document) return null;
  const search = referenceSearch(cancellation);
  const version = document.version;
  const target = await search.target({ document, analysis: store.analyze(document) }, position);
  if (!target || !store.isCurrent(document, version, cancellation)) return null;
  search.ensureRename(target);
  return { range: target.range, placeholder: target.symbol.name };
});

function documentVersions(): Map<string, number> {
  return new Map(documents.all().map((item) => [documentKey(item.uri), item.version]));
}

function versionsAreCurrent(versions: ReadonlyMap<string, number>): boolean {
  return documents.all().length === versions.size && documents.all().every((item) => versions.get(documentKey(item.uri)) === item.version);
}

function workspaceEdit(edits: Map<string, TextEdit[]>, versions: ReadonlyMap<string, number>) {
  return supportsVersionedEdits
    ? { documentChanges: [...edits].map(([uri, edits]) => ({ textDocument: { uri, version: versions.get(documentKey(uri)) ?? null }, edits })) }
    : { changes: Object.fromEntries(edits) };
}

connection.workspace.onWillRenameFiles(async ({ files }, cancellation) => {
  const versions = documentVersions();
  const resolver = new ReferenceResolver(store, configuredDirectories, cancellation);
  const plan = await planFileRename(files, workspaceFolders, documents.keys(), resolver, cancellation);
  if (!plan || cancellation.isCancellationRequested || !versionsAreCurrent(versions)) return null;
  if ('conflict' in plan) {
    void connection.sendNotification(ShowMessageNotification.type, { type: MessageType.Warning, message: `Thrift references were not updated: ${plan.conflict}.` });
    return null;
  }
  return plan.edits.size ? workspaceEdit(plan.edits, versions) : null;
});

connection.onRenameRequest(async ({ textDocument, position, newName }, cancellation) => {
  const document = documents.get(textDocument.uri);
  if (!document) return null;
  const versions = documentVersions();
  const search = referenceSearch(cancellation);
  const target = await search.target({ document, analysis: store.analyze(document) }, position);
  if (!target || cancellation.isCancellationRequested) return null;
  search.ensureRename(target, newName);
  const locations = await search.occurrences(target, workspaceFolders, documents.keys(), true, { newName });
  if (cancellation.isCancellationRequested || !versionsAreCurrent(versions)) return null;
  const edits = new Map<string, TextEdit[]>();
  for (const { uri, range, replacement } of locations) {
    let documentEdits = edits.get(uri);
    if (!documentEdits) edits.set(uri, documentEdits = []);
    documentEdits.push({ range, newText: replacement ?? newName });
  }
  return workspaceEdit(edits, versions);
});

connection.onCodeAction(async ({ textDocument, context }, cancellation) => {
  if (context.only && !context.only.includes(CodeActionKind.QuickFix)) return [];
  const document = documents.get(textDocument.uri);
  if (!document || cancellation.isCancellationRequested || !context.diagnostics.some(isFixableDiagnostic)) return [];
  const version = document.version;
  const resolver = new ReferenceResolver(store, configuredDirectories, cancellation);
  const result = await quickFixes({ document, analysis: store.analyze(document) }, context.diagnostics, workspaceFolders, documents.keys(), resolver, cancellation);
  return store.isCurrent(document, version, cancellation) ? result : [];
});

connection.onShutdown(() => {
  for (const uri of pending.keys()) clearPending(uri);
  dependencies.clear();
  workspaceSymbols.clear();
  openFiles.clear();
  store.clear();
});

documents.listen(connection);
connection.listen();
