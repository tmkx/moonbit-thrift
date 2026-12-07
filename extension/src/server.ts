import { readFile, stat } from 'node:fs/promises';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { basename, extname, resolve } from 'node:path';
import {
  CancellationTokenSource,
  CodeActionKind,
  CodeLensRefreshRequest,
  createConnection,
  FileChangeType,
  DidChangeConfigurationNotification,
  DiagnosticSeverity,
  FoldingRangeKind,
  FileOperationPatternKind,
  MarkupKind,
  MessageType,
  ShowMessageNotification,
  SymbolKind,
  PositionEncodingKind,
  ProposedFeatures,
  TextDocuments,
  TextDocumentSyncKind,
  type FoldingRange,
  type CodeAction,
  type CodeLens,
  type CancellationToken,
  type Position,
  type TextEdit,
  type Diagnostic,
  type Location,
  type SymbolInformation,
} from 'vscode-languageserver/node';
import { TextDocument } from 'vscode-languageserver-textdocument';
import { version } from '../../package.json';
import { complete, completeImports, supportsModernThrift } from './completion';
import { foldingFor, isInteractionFactoryReference, queryCompletion } from './core';
import { IncludeDependencies, validateReferences, type SemanticDiagnostic, type ThriftDialect } from './diagnostics';
import { DocumentStore, documentKey, documentRange, includeDirectories, physicalDocumentKey } from './documents';
import { planFileRename } from './file-rename';
import { formatDocument, formatSelection, type FormatPreferences } from './formatting';
import { Navigation, ReferenceResolver } from './navigation';
import { hertzDefinition, hertzMethodAt } from './hertz/navigation';
import { annotationScopeFilter } from './metadata';
import { isFixableDiagnostic, quickFixes } from './quick-fixes';
import { organizeIncludes } from './includes';
import { ReferenceSearch } from './references';
import { semanticTokenModifiers, semanticTokenTypes, semanticTokens, inlayHints } from './semantic';
import { ServiceHierarchy } from './service-hierarchy';
import { documentSelectionRanges, documentSymbols, WorkspaceSymbols } from './workspace-symbols';
import { containingWorkspaceRoot, isThriftFile, isWorkspacePath, workspaceThriftFiles } from './workspace';
import { compile, compilerIncludeDirectories, mergeCompilerDiagnostics, type CompilerConfiguration } from './compiler';

const connection = createConnection(ProposedFeatures.all);
const documents = new TextDocuments(TextDocument);
const openFiles = new Map<string, string>();
let openFilesRevision = 0;
const workspaceSymbols = new WorkspaceSymbols();
interface DiagnosticTask {
  timer?: ReturnType<typeof setTimeout>;
  cancellation: CancellationTokenSource;
}
const pending = new Map<string, DiagnosticTask>();
const workspaceDiagnosticUris = new Set<string>();
const languageDiagnostics = new Map<string, Diagnostic[]>();
const compilerDiagnostics = new Map<string, Diagnostic[]>();
const compilerTargetPaths = new Map<string, string>();
const compilerRuns = new Map<string, Map<string, Diagnostic[]>>();
const compilerRunInputs = new Map<string, CompilerInput>();
const justOpened = new WeakSet<TextDocument>();
const compilerOpenChecks = new WeakMap<TextDocument, Promise<void>>();
interface CompilerTask {
  invalidatedTargets: Set<string>;
  removedPrefixes: Set<string>;
  cancellation: CancellationTokenSource;
  parentSubscription?: { dispose(): void };
  configuration?: string;
  input?: CompilerInput;
}
interface CompilerInput {
  configuration: string;
  startedAt: number;
  stamps: Map<string, string | undefined>;
}
const compilerTasks = new Map<string, CompilerTask>();
let compilerConfigurationRevision = 0;
let workspaceCompilerValidation: CancellationTokenSource | undefined;
const compilerDependencies = new IncludeDependencies((source, target) => {
  void invalidateCompilerDiskChange(target, source);
});
const compilerReportDependencies = new IncludeDependencies((_uri, target) => {
  void invalidateCompilerDiskChange(target);
});
let workspaceDiagnosticsEnabled = false;
let activeValidation: { uris: Set<string>; cancellation: CancellationTokenSource; reconcileDirectories: boolean } | undefined;
let workspaceDiagnosticsRefresh: CancellationTokenSource | undefined;
const dependencies = new IncludeDependencies((uri) => {
  scheduleDiagnostics(uri);
  scheduleCodeLensRefresh();
});
const store = new DocumentStore((uri) => documents.get(uri) ?? documents.get(openFiles.get(documentKey(uri)) ?? uri));
const navigation = new Navigation(store, configuredDirectories);
let workspaceFolders: string[] = [];
let initialIncludePaths: string[] = [];
let initialServiceCodeLens = true;
let initialHertzNavigation = true;
let initialDialect: ThriftDialect = 'compatible';
let initialCompiler: CompilerConfiguration | undefined;
let supportsConfiguration = false;
let supportsConfigurationChanges = false;
let supportsCodeLensRefresh = false;
const serviceCodeLensDocuments = new Set<string>();
const codeLensDependencies = new IncludeDependencies(() => scheduleCodeLensRefresh());
const codeLensScans = new WeakMap<TextDocument, Set<string>>();
let codeLensRefreshTimer: ReturnType<typeof setTimeout> | undefined;
let supportsDefinitionLinks = false;
let supportsTypeDefinitionLinks = false;
let supportsHierarchicalDocumentSymbols = false;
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

function configuredDialect(settings: { dialect?: unknown } | undefined): ThriftDialect {
  return settings?.dialect === 'apache' || settings?.dialect === 'thriftgo' || settings?.dialect === 'fbthrift'
    ? settings.dialect : 'compatible';
}

async function diagnosticSettingsFor(uri: string) {
  if (!supportsConfiguration) return { dialect: initialDialect, includePaths: initialIncludePaths };
  const settings = await connection.workspace.getConfiguration({ scopeUri: uri, section: 'moonbitThrift' });
  return { dialect: configuredDialect(settings), includePaths: configuredPaths(settings) };
}

function cachedDiagnosticSettings(): typeof diagnosticSettingsFor {
  const cache = new Map<string, ReturnType<typeof diagnosticSettingsFor>>();
  return (uri) => {
    let settings = cache.get(uri);
    if (!settings) cache.set(uri, settings = diagnosticSettingsFor(uri));
    return settings;
  };
}

async function dialectFor(uri: string): Promise<ThriftDialect> {
  return (await diagnosticSettingsFor(uri)).dialect;
}

async function loadForDialect(uri: string, dialect: ThriftDialect) {
  const loaded = await store.load(uri);
  return loaded && dialect !== 'compatible'
    ? { document: loaded.document, analysis: store.analyze(loaded.document, dialect) } : loaded;
}

function formatPreferences(settings: { formatting?: { maxLineLength?: unknown; wrapParameters?: unknown; wrapCollections?: unknown; wrapAnnotations?: unknown } } | undefined): FormatPreferences {
  const width = settings?.formatting?.maxLineLength;
  const wrap = settings?.formatting?.wrapParameters;
  const collections = settings?.formatting?.wrapCollections;
  const annotations = settings?.formatting?.wrapAnnotations;
  return {
    maxLineLength: typeof width === 'number' ? Math.max(40, Math.min(500, width)) : 100,
    wrapParameters: wrap === 'always' || wrap === 'whenLong' ? wrap : 'preserve',
    wrapCollections: collections === 'always' || collections === 'whenLong' ? collections : 'preserve',
    wrapAnnotations: annotations === 'always' || annotations === 'whenLong' ? annotations : 'preserve',
  };
}

function compilerConfiguration(settings: { compiler?: Record<string, unknown> } | undefined): CompilerConfiguration | undefined {
  const compiler = settings?.compiler;
  if (!compiler || typeof compiler.path !== 'string' || !compiler.path.trim()) return;
  return {
    path: compiler.path,
    arguments: Array.isArray(compiler.arguments) ? compiler.arguments.filter((item): item is string => typeof item === 'string') : ['${file}'],
    cwd: typeof compiler.cwd === 'string' && compiler.cwd ? compiler.cwd : undefined,
    timeout: typeof compiler.timeout === 'number' ? Math.max(1000, Math.min(120_000, compiler.timeout)) : 15_000,
    outputFormat: compiler.outputFormat === 'text' || compiler.outputFormat === 'json' ? compiler.outputFormat : 'auto',
    outputPattern: typeof compiler.outputPattern === 'string' && compiler.outputPattern ? compiler.outputPattern : undefined,
  };
}

function compilerConfigurationKey(configuration: CompilerConfiguration | undefined): string {
  return configuration ? JSON.stringify(configuration) : '';
}

connection.onInitialize((params) => {
  workspaceFolders = params.workspaceFolders?.map((folder) => folder.uri) ?? (params.rootUri ? [params.rootUri] : []);
  initialIncludePaths = configuredPaths(params.initializationOptions);
  initialServiceCodeLens = params.initializationOptions?.serviceCodeLens !== false;
  initialHertzNavigation = params.initializationOptions?.hertzNavigation !== false;
  initialDialect = configuredDialect(params.initializationOptions);
  initialCompiler = compilerConfiguration(params.initializationOptions);
  workspaceFileEvents = params.initializationOptions?.workspaceFileEvents === true;
  if (workspaceFileEvents) workspaceSymbols.watch(workspaceFolders);
  supportsConfiguration = params.capabilities.workspace?.configuration === true;
  supportsConfigurationChanges = params.capabilities.workspace?.didChangeConfiguration?.dynamicRegistration === true;
  supportsCodeLensRefresh = params.capabilities.workspace?.codeLens?.refreshSupport === true;
  supportsDefinitionLinks = params.capabilities.textDocument?.definition?.linkSupport === true;
  supportsTypeDefinitionLinks = params.capabilities.textDocument?.typeDefinition?.linkSupport === true;
  supportsDiagnosticRelatedInformation = params.capabilities.textDocument?.publishDiagnostics?.relatedInformation === true;
  supportsHierarchicalDocumentSymbols = params.capabilities.textDocument?.documentSymbol?.hierarchicalDocumentSymbolSupport === true;
  supportsVersionedEdits = params.capabilities.workspace?.workspaceEdit?.documentChanges === true;
  supportsWorkspaceFolders = params.capabilities.workspace?.workspaceFolders === true;
  lineFoldingOnly = params.capabilities.textDocument?.foldingRange?.lineFoldingOnly === true;
  foldingLimit = params.capabilities.textDocument?.foldingRange?.rangeLimit;
  hoverMarkup = params.capabilities.textDocument?.hover?.contentFormat?.includes(MarkupKind.Markdown) ? MarkupKind.Markdown : MarkupKind.PlainText;
  return {
    capabilities: {
      positionEncoding: PositionEncodingKind.UTF16,
      textDocumentSync: { openClose: true, change: TextDocumentSyncKind.Incremental, willSaveWaitUntil: true, save: true },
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
      codeActionProvider: { codeActionKinds: [CodeActionKind.QuickFix, CodeActionKind.SourceOrganizeImports] },
      hoverProvider: true,
      completionProvider: { triggerCharacters: ['.', '/', '"', "'"] },
      workspace: {
        workspaceFolders: { supported: true, changeNotifications: true },
        fileOperations: params.capabilities.workspace?.fileOperations?.willRename ? {
          willRename: { filters: [
            { scheme: 'file', pattern: { glob: '**/*', matches: FileOperationPatternKind.file } },
            { scheme: 'file', pattern: { glob: '**/*', matches: FileOperationPatternKind.folder } },
          ] },
        } : undefined,
      },
    },
    serverInfo: { name: 'MoonBit Thrift', version },
  };
});

connection.onInitialized(() => {
  if (supportsConfigurationChanges) {
    void connection.client.register(DidChangeConfigurationNotification.type, { section: 'moonbitThrift' }).catch((error) => {
      connection.console.warn(`Failed to subscribe to MoonBit Thrift configuration changes: ${String(error)}`);
    });
  }
  if (supportsWorkspaceFolders) connection.workspace.onDidChangeWorkspaceFolders(({ added, removed }) => {
    const previousFolders = workspaceFolders;
    const removedUris = new Set(removed.map((folder) => folder.uri));
    workspaceFolders = [...new Set([...workspaceFolders.filter((uri) => !removedUris.has(uri)), ...added.map((folder) => folder.uri)])];
    cancelWorkspaceValidation();
    workspaceCompilerValidation?.cancel();
    for (const uri of new Set([...compilerTasks.keys(), ...compilerRuns.keys()])) {
      const path = fileURLToPath(uri);
      if (containingWorkspaceRoot(path, previousFolders) !== containingWorkspaceRoot(path, workspaceFolders)) clearCompilerRun(uri);
    }
    for (const uri of workspaceDiagnosticUris) if (!isWorkspaceThriftUri(uri)) clearWorkspaceDiagnostics(uri);
    if (workspaceFileEvents) workspaceSymbols.watch(workspaceFolders);
    void reconcileWorkspaceDiagnostics();
    scheduleCodeLensRefresh();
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

function startDiagnosticTask(uri: string): DiagnosticTask {
  clearPending(uri);
  const task: DiagnosticTask = { cancellation: new CancellationTokenSource() };
  pending.set(uri, task);
  return task;
}

async function runDiagnosticTask(
  uri: string, task: DiagnosticTask, parent?: CancellationToken, settingsFor?: typeof diagnosticSettingsFor,
): Promise<number> {
  const { cancellation } = task;
  const subscription = parent?.onCancellationRequested(() => cancellation.cancel());
  try {
    if (parent?.isCancellationRequested || cancellation.token.isCancellationRequested) return 0;
    const opened = documents.get(uri);
    const document = opened ?? (workspaceDiagnosticUris.has(uri) || activeValidation?.uris.has(uri)
      ? (await store.loadDisk(uri))?.document : undefined);
    if (cancellation.token.isCancellationRequested || pending.get(uri) !== task) return 0;
    if (!document) {
      clearWorkspaceDiagnostics(uri);
      return 0;
    }
    return await publishDiagnostics(document, !!opened, cancellation.token, settingsFor);
  } finally {
    subscription?.dispose();
    if (pending.get(uri) === task) pending.delete(uri);
    cancellation.dispose();
  }
}

function scheduleDiagnostics(uri: string): void {
  const task = startDiagnosticTask(uri);
  task.timer = setTimeout(() => void runDiagnosticTask(uri, task), 120);
}

function scheduleCodeLensRefresh(force = false): void {
  if (!supportsCodeLensRefresh || (!force && !serviceCodeLensDocuments.size)) return;
  clearTimeout(codeLensRefreshTimer);
  codeLensRefreshTimer = setTimeout(() => {
    codeLensRefreshTimer = undefined;
    void connection.sendRequest(CodeLensRefreshRequest.type).catch((error) => {
      connection.console.warn(`Failed to refresh CodeLens: ${String(error)}`);
    });
  }, 120);
}

function clearWorkspaceDiagnostics(uri: string): void {
  if (!workspaceDiagnosticUris.delete(uri)) return;
  clearPending(uri);
  dependencies.keep(uri, new Set());
  if (documents.get(uri)) {
    scheduleDiagnostics(uri);
  } else {
    languageDiagnostics.delete(uri);
    void connection.sendDiagnostics({ uri, diagnostics: compilerDiagnostics.get(documentKey(uri)) ?? [] });
  }
}

function refreshDiagnostics(): void {
  for (const uri of new Set([...documents.keys(), ...workspaceDiagnosticUris])) scheduleDiagnostics(uri);
}

async function reconcileWorkspaceDiagnostics(): Promise<void> {
  if (!workspaceDiagnosticsEnabled) {
    refreshDiagnostics();
    return;
  }
  workspaceDiagnosticsRefresh?.cancel();
  workspaceDiagnosticsRefresh?.dispose();
  const refresh = new CancellationTokenSource();
  workspaceDiagnosticsRefresh = refresh;
  const files = await workspaceThriftFiles(workspaceFolders, documents.keys(), refresh.token);
  if (refresh.token.isCancellationRequested || workspaceDiagnosticsRefresh !== refresh) return;
  const found = new Set(files.filter(isWorkspaceThriftUri));
  for (const uri of workspaceDiagnosticUris) {
    if (found.has(uri)) continue;
    clearWorkspaceDiagnostics(uri);
  }
  for (const uri of found) workspaceDiagnosticUris.add(uri);
  refreshDiagnostics();
  workspaceDiagnosticsRefresh = undefined;
  refresh.dispose();
}

connection.onDidChangeConfiguration(({ settings }) => {
  cancelWorkspaceValidation();
  workspaceCompilerValidation?.cancel();
  const previousCompiler = initialCompiler;
  if (!supportsConfiguration && settings?.moonbitThrift) {
    initialIncludePaths = configuredPaths(settings.moonbitThrift);
    initialServiceCodeLens = settings.moonbitThrift.codeLens?.serviceImplementations !== false;
    initialHertzNavigation = settings.moonbitThrift.hertz?.navigation !== false;
    initialDialect = configuredDialect(settings.moonbitThrift);
    initialCompiler = compilerConfiguration(settings.moonbitThrift);
  }
  if (supportsConfiguration) void reconcileCompilerConfigurations();
  else if (compilerConfigurationKey(previousCompiler) !== compilerConfigurationKey(initialCompiler)) clearCompilerDiagnostics();
  refreshDiagnostics();
  scheduleCodeLensRefresh(true);
});

async function publishDiagnostics(
  document: TextDocument, opened: boolean, cancellation: CancellationToken, settingsFor = cachedDiagnosticSettings(),
): Promise<number> {
  const version = document.version;
  const current = () => !cancellation.isCancellationRequested && (opened
    ? store.isCurrent(document, version, cancellation)
    : !documents.get(document.uri));
  const currentSnapshot = async () => {
    if (!current()) return false;
    if (opened) return true;
    const disk = await store.loadDisk(document.uri);
    if (!current()) return false;
    if (disk?.document.getText() === document.getText()) return true;
    scheduleDiagnostics(document.uri);
    return false;
  };
  const candidates = new Set<string>();
  let dialect = initialDialect;
  const directoriesFor = async (uri: string) => uri.startsWith('file:')
    ? includeDirectories(uri, workspaceFolders, (await settingsFor(uri)).includePaths) : [];
  const resolver = new ReferenceResolver(store, directoriesFor, cancellation, (uri) => {
    if (!current()) return;
    candidates.add(uri);
    dependencies.watch(document.uri, uri);
  }, (uri) => loadForDialect(uri, dialect));
  try {
    const compilerCheck = compilerOpenChecks.get(document);
    if (compilerCheck) await compilerCheck;
    if (!current()) return 0;
    ({ dialect } = await settingsFor(document.uri));
    if (!current()) return 0;
    const analysis = store.analyze(document, dialect);
    const semantic = await validateReferences({ document, analysis }, resolver, cancellation, dialect);
    if (!await currentSnapshot() || !current()) return 0;
    dependencies.keep(document.uri, candidates);
    const diagnostics = [...analysis.diagnostics, ...semantic].map((diagnostic: SemanticDiagnostic): Diagnostic => ({
        range: documentRange(document, diagnostic.span),
        message: diagnostic.message,
        severity: diagnostic.severity === 'warning' ? DiagnosticSeverity.Warning : DiagnosticSeverity.Error,
        code: diagnostic.code,
        source: 'moonbit-thrift',
        relatedInformation: supportsDiagnosticRelatedInformation ? diagnostic.relatedInformation : undefined,
      }));
    languageDiagnostics.set(document.uri, diagnostics);
    void connection.sendDiagnostics({ uri: document.uri, version: opened ? version : undefined,
      diagnostics: [...diagnostics, ...(compilerDiagnostics.get(documentKey(document.uri)) ?? [])] });
    return analysis.diagnostics.length + semantic.length;
  } catch (error) {
    if (!await currentSnapshot() || !current()) return 0;
    dependencies.keep(document.uri, candidates);
    connection.console.error(`Failed to analyze ${document.uri}: ${String(error)}`);
    const diagnostics: Diagnostic[] = [{
        range: { start: { line: 0, character: 0 }, end: { line: 0, character: 0 } },
        severity: DiagnosticSeverity.Error,
        source: 'moonbit-thrift',
        code: 'analysis-failed',
        message: 'Thrift analysis failed. See the MoonBit Thrift output for details.',
      }];
    languageDiagnostics.set(document.uri, diagnostics);
    void connection.sendDiagnostics({ uri: document.uri, version: opened ? version : undefined,
      diagnostics: [...diagnostics, ...(compilerDiagnostics.get(documentKey(document.uri)) ?? [])] });
    return 1;
  }
}

function isWorkspaceThriftUri(uri: string): boolean {
  if (!uri.startsWith('file:')) return false;
  const path = fileURLToPath(uri);
  return isThriftFile(path) && isWorkspacePath(path, workspaceFolders);
}

documents.onDidOpen(({ document }) => {
  const uri = documentKey(document.uri);
  openFiles.set(uri, document.uri);
  if (uri.startsWith('file:')) openFilesRevision++;
  store.opened(document);
  justOpened.add(document);
  if (uri.startsWith('file:') && compilerDiagnostics.size) {
    const version = document.version;
    compilerOpenChecks.set(document, reconcileOpenedCompilerDiagnostics(document, uri, version).finally(() => {
      compilerOpenChecks.delete(document);
    }));
  }
  if (workspaceDiagnosticsEnabled && isWorkspaceThriftUri(document.uri)) workspaceDiagnosticUris.add(document.uri);
});
function refreshIncludeDependents(uri: string): void {
  dependencies.changed(uri);
  if (uri.startsWith('file:')) void physicalDocumentKey(uri).then((physical) => {
    if (physical !== documentKey(uri)) dependencies.changed(physical);
  });
}

documents.onDidChangeContent(({ document }) => {
  languageDiagnostics.delete(document.uri);
  // TextDocuments emits a content event for both didOpen and didChange.
  if (!justOpened.delete(document)) {
    const uri = documentKey(document.uri);
    clearCompilerRun(uri);
    clearCompilerTarget(uri);
  }
  scheduleDiagnostics(document.uri);
  refreshIncludeDependents(document.uri);
  scheduleCodeLensRefresh();
});
documents.onDidClose(({ document }) => {
  const key = documentKey(document.uri);
  if (openFiles.get(key) === document.uri) openFiles.delete(key);
  if (key.startsWith('file:')) openFilesRevision++;
  store.closed(document);
  clearPending(document.uri);
  dependencies.keep(document.uri, new Set());
  refreshIncludeDependents(document.uri);
  workspaceSymbols.changed([{ uri: document.uri, type: FileChangeType.Changed }]);
  serviceCodeLensDocuments.delete(document.uri);
  codeLensDependencies.keep(document.uri, new Set());
  scheduleCodeLensRefresh();
  if (workspaceDiagnosticUris.has(document.uri)) scheduleDiagnostics(document.uri);
  else {
    languageDiagnostics.delete(document.uri);
    void connection.sendDiagnostics({ uri: document.uri, diagnostics: compilerDiagnostics.get(documentKey(document.uri)) ?? [] });
  }
});

documents.onDidSave(({ document }) => {
  if (document.uri.startsWith('file:')) void invalidateCompilerDiskChange(documentKey(document.uri));
  void runCompiler(document.uri);
});

interface CompilerAttempt {
  files: number;
  configured: boolean;
  entries?: Map<string, Diagnostic[]>;
  failed?: string;
  cancelled?: boolean;
}

function compilerSummary({ files, configured, entries, failed, cancelled }: CompilerAttempt) {
  return { files, configured, diagnosedFiles: entries?.size ?? 0,
    diagnostics: entries ? [...entries.values()].reduce((sum, items) => sum + items.length, 0) : 0, failed, cancelled };
}

async function matchesCompilerInput(document: TextDocument, uri: string): Promise<boolean> {
  return matchesCompilerText(document, await readFile(fileURLToPath(uri), 'utf8').catch(() => undefined));
}

function matchesCompilerText(document: TextDocument, saved: string | undefined): boolean {
  const text = document.getText();
  return saved === text || (saved?.charCodeAt(0) === 0xfeff && saved.slice(1) === text);
}

async function reconcileOpenedCompilerDiagnostics(document: TextDocument, uri: string, version: number): Promise<void> {
  const physical = await physicalDocumentKey(uri);
  if (![...compilerTargetPaths.values()].includes(physical)) return;
  const matches = await matchesCompilerInput(document, uri);
  if (documents.get(document.uri) !== document || document.version !== version) return;
  if (!matches) {
    clearCompilerRun(uri);
    clearCompilerTarget(uri);
  }
  // Reuse reports for the same disk content and remove closed path spellings.
  const peers = [...compilerTargetPaths].filter(([target, path]) => target !== uri && path === physical).map(([target]) => target);
  const affected = new Set<string>();
  for (const run of compilerRuns.values()) {
    for (const target of peers) {
      const items = run.get(target);
      if (!items) continue;
      if (!openFiles.has(target)) {
        run.delete(target);
        affected.add(target);
      }
      if (!matches) continue;
      mergeCompilerDiagnostics(run, uri, items);
      compilerTargetPaths.set(uri, physical);
      affected.add(uri);
    }
  }
  refreshCompilerDiagnostics(affected);
}

async function compilerDiagnosticViews(target: string, physical: string): Promise<{ document: TextDocument; version: number }[] | undefined> {
  const opened = await store.openDocumentsForPhysicalPath(physical);
  if (!opened.length) return;
  const saved = await readFile(fileURLToPath(target), 'utf8').catch(() => undefined);
  return opened.filter((document) => matchesCompilerText(document, saved)).map((document) => ({ document, version: document.version }));
}

async function compilerDiskState(uri: string): Promise<{ stamp: string; changedAt: number } | undefined> {
  const info = await stat(fileURLToPath(uri)).catch(() => undefined);
  if (info) return { stamp: `${info.dev}:${info.ino}:${info.size}:${info.mtimeMs}:${info.ctimeMs}`,
    changedAt: Math.max(info.mtimeMs, info.ctimeMs) };
}

async function runCompiler(resource: string, parent?: CancellationToken): Promise<CompilerAttempt> {
  if (!resource.startsWith('file:') || parent?.isCancellationRequested) return { files: 0, configured: false };
  const uri = documentKey(resource);
  const previousTask = compilerTasks.get(uri);
  previousTask?.cancellation.cancel();
  const cancellation = new CancellationTokenSource();
  const parentSubscription = parent?.onCancellationRequested(() => cancellation.cancel());
  const task: CompilerTask = { invalidatedTargets: new Set(), removedPrefixes: new Set(), cancellation, parentSubscription };
  compilerTasks.set(uri, task);
  const revision = compilerConfigurationRevision;
  const current = () => compilerTasks.get(uri) === task && !cancellation.token.isCancellationRequested;
  let files = 0;
  try {
    const settings = supportsConfiguration
      ? await connection.workspace.getConfiguration({ scopeUri: resource, section: 'moonbitThrift' })
      : undefined;
    if (!current() || revision !== compilerConfigurationRevision) return { files, configured: false, cancelled: true };
    const configuration = supportsConfiguration ? compilerConfiguration(settings) : initialCompiler;
    if (!configuration) {
      clearCompilerResult(uri);
      return { files, configured: false };
    }
    task.configuration = compilerConfigurationKey(configuration);
    const path = fileURLToPath(uri);
    const workspace = containingWorkspaceRoot(path, workspaceFolders) ?? fileURLToPath(new URL('.', uri));
    const input = task.input = { configuration: task.configuration, stamps: new Map<string, string | undefined>(), startedAt: Date.now() };
    const directories = [
      ...compilerIncludeDirectories(uri, configuration, workspace),
      ...includeDirectories(uri, workspaceFolders, supportsConfiguration ? configuredPaths(settings) : initialIncludePaths),
    ];
    const remember = (target: string, stamp?: string) => {
      if (!current() || input.stamps.has(target)) return;
      input.stamps.set(target, stamp);
      compilerDependencies.watch(uri, target);
    };
    const resolver = new ReferenceResolver(store, async () => directories, cancellation.token, undefined, async (target) => {
      const state = await compilerDiskState(target);
      remember(target, state?.stamp);
      const loaded = await store.loadDisk(target);
      if (loaded) remember(await resolver.physicalKey(target), state?.stamp);
      return loaded;
    });
    await resolver.reachableUris([uri]);
    if (!current() || revision !== compilerConfigurationRevision) return { files, configured: true, cancelled: true };
    input.startedAt = Date.now();
    files = 1;
    const { diagnostics: result, failed: compilerFailure } = await compile(uri, configuration, workspace, cancellation.token);
    if (!current()) return { files, configured: true, cancelled: true };

    // Compiler ranges refer to disk content. Check opened targets, including
    // included files, and invalidate any targets edited while this run was active.
    const reports: { target: string; physical: string; diagnostics: Diagnostic[] }[] = [];
    for (const [target, diagnostics] of result) {
      if (!current()) return { files, configured: true, cancelled: true };
      if (compilerTargetInvalidated(task, target)) continue;
      if (target !== uri && ((await compilerDiskState(target))?.changedAt ?? 0) >= input.startedAt + 1) continue;
      reports.push({ target, physical: await resolver.physicalKey(target), diagnostics });
    }
    for (const [target, stamp] of input.stamps) {
      if (!current()) return { files, configured: true, cancelled: true };
      if ((await compilerDiskState(target))?.stamp !== stamp) {
        if (current()) clearCompilerResult(uri);
        return { files, configured: true, cancelled: true };
      }
    }
    if (!current()) return { files, configured: true, cancelled: true };
    let openRevision: number;
    let views: Awaited<ReturnType<typeof compilerDiagnosticViews>>[];
    do {
      openRevision = openFilesRevision;
      views = await Promise.all(reports.map(({ target, physical }) => compilerDiagnosticViews(target, physical)));
      if (!current()) return { files, configured: true, cancelled: true };
    } while (openRevision !== openFilesRevision);
    const entries = new Map<string, Diagnostic[]>();
    const published = new Map<string, Diagnostic[]>();
    const closedTargets = new Map<string, string>();
    for (const [index, { target, physical, diagnostics }] of reports.entries()) {
      if (compilerTargetInvalidated(task, target) || compilerTargetInvalidated(task, physical)) continue;
      const opened = views[index];
      if (!opened && !closedTargets.has(physical)) closedTargets.set(physical, target);
      const targets = opened?.filter(({ document, version }) => store.isCurrent(document, version, cancellation.token))
        .map(({ document }) => documentKey(document.uri)) ?? [closedTargets.get(physical)!];
      for (const display of targets) {
        if (compilerTargetInvalidated(task, display)) continue;
        mergeCompilerDiagnostics(published, display, diagnostics);
        mergeCompilerDiagnostics(entries, physical, diagnostics);
        compilerTargetPaths.set(display, physical);
      }
    }
    const previous = compilerRuns.get(uri);
    compilerRuns.set(uri, published);
    compilerRunInputs.set(uri, input);
    refreshCompilerDiagnostics(new Set([...(previous?.keys() ?? []), ...published.keys()]));
    const failed = compilerFailure && `${fileURLToPath(uri)}\n${compilerFailure}`;
    if (failed) connection.console.warn(`Failed to run the configured Thrift compiler: ${failed}`);
    return { files, configured: true, entries, failed };
  } catch (error) {
    if (!current() || (!files && revision !== compilerConfigurationRevision)) return { files, configured: true, cancelled: true };
    clearCompilerResult(uri);
    const failed = `${fileURLToPath(uri)}\n${error instanceof Error ? error.message : String(error)}`;
    connection.console.warn(`Failed to run the configured Thrift compiler: ${failed}`);
    return { files, configured: true, failed };
  } finally {
    if (compilerTasks.get(uri) === task) {
      compilerTasks.delete(uri);
      keepCompilerDependencies(uri);
    }
    parentSubscription?.dispose();
    cancellation.dispose();
  }
}

function compilerTargetInvalidated(task: CompilerTask, uri: string): boolean {
  if (task.invalidatedTargets.has(uri)) return true;
  for (const prefix of task.removedPrefixes) if (uri.startsWith(prefix)) return true;
  return false;
}

function keepCompilerDependencies(uri: string): void {
  compilerDependencies.keep(uri, new Set([
    ...(compilerRunInputs.get(uri)?.stamps.keys() ?? []),
    ...(compilerTasks.get(uri)?.input?.stamps.keys() ?? []),
  ]));
}

function cancelCompilerTask(uri: string): void {
  const task = compilerTasks.get(uri);
  task?.cancellation.cancel();
  task?.cancellation.dispose();
  task?.parentSubscription?.dispose();
  compilerTasks.delete(uri);
  keepCompilerDependencies(uri);
}

function clearCompilerRun(uri: string): void {
  cancelCompilerTask(uri);
  clearCompilerResult(uri);
}

function clearCompilerResult(uri: string): void {
  const previous = compilerRuns.get(uri);
  compilerRunInputs.delete(uri);
  keepCompilerDependencies(uri);
  if (!previous) return;
  compilerRuns.delete(uri);
  refreshCompilerDiagnostics(new Set(previous.keys()));
}

function clearCompilerTarget(uri: string): void {
  for (const task of compilerTasks.values()) task.invalidatedTargets.add(uri);
  let changed = compilerDiagnostics.has(uri);
  for (const run of compilerRuns.values()) changed = run.delete(uri) || changed;
  if (changed) refreshCompilerDiagnostics(new Set([uri]));
}

async function invalidateCompilerDiskChange(uri: string, onlySource?: string): Promise<void> {
  if (!compilerTasks.size && !compilerRuns.size) return;
  const sources = onlySource ? [onlySource] : new Set([...compilerTasks.keys(), ...compilerRuns.keys()]);
  const snapshots = [...sources].map((source) => {
    const task = compilerTasks.get(source);
    return { source, task, taskInput: task?.input, previous: compilerRunInputs.get(source) };
  });
  const [state, physical] = await Promise.all([compilerDiskState(uri), physicalDocumentKey(uri)]);
  for (const { source, task, taskInput, previous } of snapshots) {
    if (task && taskInput && compilerTasks.get(source) === task) {
      if (taskInput.stamps.has(uri)) {
        if (taskInput.stamps.get(uri) !== state?.stamp) cancelCompilerTask(source);
      } else if (!state || state.changedAt >= taskInput.startedAt + 1) {
        task.invalidatedTargets.add(uri);
        task.invalidatedTargets.add(physical);
      }
    }
    const input = compilerRunInputs.get(source);
    if (!input || (input !== previous && input !== taskInput)) continue;
    if (input.stamps.has(uri)) {
      if (input.stamps.get(uri) !== state?.stamp) clearCompilerResult(source);
    } else if (!state || state.changedAt >= input.startedAt + 1) {
      const run = compilerRuns.get(source);
      const removed = new Set<string>();
      for (const target of run?.keys() ?? []) {
        if (uri !== target && compilerTargetPaths.get(target) !== physical) continue;
        run?.delete(target);
        removed.add(target);
      }
      refreshCompilerDiagnostics(removed);
    }
  }
}

function clearRemovedCompilerPaths(uri: string): void {
  const prefix = uri.endsWith('/') ? uri : `${uri}/`;
  const removed = (candidate: string) => candidate === uri || candidate.startsWith(prefix);
  const removedInput = (source: string, input?: CompilerInput) => removed(source) ||
    !!input && [...input.stamps].some(([target, stamp]) => stamp !== undefined && removed(target));
  for (const [source, task] of compilerTasks) {
    if (removedInput(source, task.input)) cancelCompilerTask(source);
    else {
      task.invalidatedTargets.add(uri);
      task.removedPrefixes.add(prefix);
    }
  }
  const affected = new Set<string>();
  for (const [source, diagnostics] of compilerRuns) {
    if (removedInput(source, compilerRunInputs.get(source))) {
      compilerRuns.delete(source);
      compilerRunInputs.delete(source);
      keepCompilerDependencies(source);
      for (const target of diagnostics.keys()) affected.add(target);
      continue;
    }
    for (const target of diagnostics.keys()) {
      if (removed(target) || removed(compilerTargetPaths.get(target) ?? target)) {
        diagnostics.delete(target);
        affected.add(target);
      }
    }
  }
  for (const uri of affected) {
    if (removed(uri) && !openFiles.has(uri)) languageDiagnostics.delete(uri);
  }
  refreshCompilerDiagnostics(affected);
}

async function reconcileCompilerConfigurations(): Promise<void> {
  const revision = ++compilerConfigurationRevision;
  const uris = new Set([...compilerRuns.keys(), ...compilerTasks.keys()]);
  for (const uri of uris) {
    const task = compilerTasks.get(uri);
    const input = compilerRunInputs.get(uri);
    const settings = await connection.workspace.getConfiguration({ scopeUri: uri, section: 'moonbitThrift' });
    if (revision !== compilerConfigurationRevision) return;
    const key = compilerConfigurationKey(compilerConfiguration(settings));
    if (task?.configuration !== undefined && task === compilerTasks.get(uri) && task.configuration !== key) task.cancellation.cancel();
    const current = compilerRunInputs.get(uri);
    if (current && (current === input || current === task?.input) && current.configuration !== key) clearCompilerResult(uri);
  }
}

function clearCompilerDiagnostics(): void {
  for (const task of compilerTasks.values()) {
    task.cancellation.cancel();
    task.cancellation.dispose();
    task.parentSubscription?.dispose();
  }
  compilerTasks.clear();
  const uris = new Set(compilerDiagnostics.keys());
  for (const run of compilerRuns.values()) for (const uri of run.keys()) uris.add(uri);
  compilerRuns.clear();
  compilerRunInputs.clear();
  compilerDependencies.clear();
  compilerReportDependencies.clear();
  compilerDiagnostics.clear();
  refreshCompilerDiagnostics(uris);
}

function refreshCompilerDiagnostics(uris: ReadonlySet<string>): void {
  for (const uri of uris) {
    const merged = new Map<string, Diagnostic[]>();
    const physical = compilerTargetPaths.get(uri) ?? uri;
    const targets = new Set<string>();
    for (const [source, run] of compilerRuns) {
      const entries = run.get(uri);
      if (!entries) continue;
      mergeCompilerDiagnostics(merged, uri, entries);
      // Compiler inputs are already watched. Some tools report on other files.
      const inputs = compilerRunInputs.get(source)?.stamps;
      if (!inputs?.has(uri)) targets.add(uri);
      if (!inputs?.has(physical)) targets.add(physical);
    }
    for (const target of targets) compilerReportDependencies.watch(uri, target);
    compilerReportDependencies.keep(uri, targets);
    const diagnostics = merged.get(uri);
    if (diagnostics) compilerDiagnostics.set(uri, diagnostics);
    else {
      compilerDiagnostics.delete(uri);
      compilerTargetPaths.delete(uri);
    }
    const resource = openFiles.get(uri) ?? uri;
    const document = documents.get(resource);
    if (document && compilerOpenChecks.has(document)) continue;
    void connection.sendDiagnostics({ uri: resource, version: document?.version,
      diagnostics: [...(languageDiagnostics.get(resource) ?? []), ...(diagnostics ?? [])] });
  }
}

connection.onDidChangeWatchedFiles(async ({ changes }) => {
  workspaceSymbols.changed(changes);
  const fileChanges = changes.filter(({ uri }) => uri.startsWith('file:')).map((change) => {
    const path = fileURLToPath(change.uri);
    return { ...change, path, thrift: isThriftFile(path) };
  });
  const directoryChanges = Promise.all(fileChanges.map(async ({ uri, path, type }) => {
    if (type === FileChangeType.Created) return (await stat(path).catch(() => undefined))?.isDirectory() === true;
    if (type !== FileChangeType.Deleted) return false;
    const prefix = documentKey(uri).replace(/\/?$/, '/');
    return workspaceSymbols.hasDescendant(uri) ||
      [...workspaceDiagnosticUris, ...(activeValidation?.uris ?? []), ...documents.keys()].some((file) => documentKey(file).startsWith(prefix));
  }));
  for (const { uri, type, thrift } of fileChanges) {
    if (type === FileChangeType.Deleted) clearRemovedCompilerPaths(documentKey(uri));
    else if (thrift) void invalidateCompilerDiskChange(documentKey(uri));
    refreshIncludeDependents(uri);
  }
  const directories = await directoryChanges;
  for (const [index, { uri, type, thrift }] of fileChanges.entries()) {
    if (directories[index] || !thrift) continue;
    scheduleCodeLensRefresh();
    if (type === FileChangeType.Deleted && workspaceDiagnosticUris.has(uri)) {
      clearWorkspaceDiagnostics(uri);
    } else if (type === FileChangeType.Created && isWorkspaceThriftUri(uri) && (workspaceDiagnosticsEnabled || activeValidation)) {
      if (workspaceDiagnosticsEnabled) workspaceDiagnosticUris.add(uri);
      activeValidation?.uris.add(uri);
      scheduleDiagnostics(uri);
    } else if (workspaceDiagnosticUris.has(uri) || activeValidation?.uris.has(uri)) {
      scheduleDiagnostics(uri);
    }
    if (type === FileChangeType.Deleted) activeValidation?.uris.delete(uri);
  }
  if (directories.some(Boolean)) {
    scheduleCodeLensRefresh();
    if (activeValidation) activeValidation.reconcileDirectories = true;
    else if (workspaceDiagnosticsEnabled) void reconcileWorkspaceDiagnostics();
  }
});

function cancelWorkspaceValidation(): void {
  const validation = activeValidation;
  if (!validation) return;
  activeValidation = undefined;
  validation.cancellation.cancel();
  for (const uri of validation.uris) {
    if (workspaceDiagnosticUris.has(uri) || documents.get(uri)) {
      if (pending.get(uri)?.cancellation.token.isCancellationRequested) scheduleDiagnostics(uri);
      continue;
    }
    clearPending(uri);
    dependencies.keep(uri, new Set());
    if (languageDiagnostics.delete(uri)) void connection.sendDiagnostics({ uri, diagnostics: compilerDiagnostics.get(documentKey(uri)) ?? [] });
  }
  if (validation.reconcileDirectories && workspaceDiagnosticsEnabled) void reconcileWorkspaceDiagnostics();
}

connection.onRequest('moonbitThrift/validateWorkspace', async (_params, parent) => {
  const cancelled = { files: 0, diagnostics: 0, cancelled: true };
  if (parent.isCancellationRequested) return cancelled;
  cancelWorkspaceValidation();
  const cancellation = new CancellationTokenSource();
  const found = new Set<string>();
  const settingsFor = cachedDiagnosticSettings();
  const validation = activeValidation = { uris: found, cancellation, reconcileDirectories: false };
  const subscription = parent.onCancellationRequested(() => {
    if (activeValidation === validation) cancelWorkspaceValidation();
  });
  try {
    const files = (await workspaceThriftFiles(workspaceFolders, documents.keys(), cancellation.token)).filter(isWorkspaceThriftUri);
    if (cancellation.token.isCancellationRequested) return cancelled;
    for (const uri of files) found.add(uri);
    let diagnostics = 0;
    for (let index = 0; index < files.length && !cancellation.token.isCancellationRequested; index += 8) {
      const batch = files.slice(index, index + 8);
      diagnostics += (await Promise.all(batch.map((uri) => found.has(uri)
        ? runDiagnosticTask(uri, startDiagnosticTask(uri), cancellation.token, settingsFor) : 0))).reduce((sum, count) => sum + count, 0);
    }
    if (cancellation.token.isCancellationRequested) return cancelled;
    activeValidation = undefined;
    workspaceDiagnosticsEnabled = true;
    for (const uri of workspaceDiagnosticUris) if (!found.has(uri)) clearWorkspaceDiagnostics(uri);
    for (const uri of found) workspaceDiagnosticUris.add(uri);
    if (validation.reconcileDirectories) void reconcileWorkspaceDiagnostics();
    return { files: files.length, diagnostics };
  } finally {
    if (activeValidation === validation) cancelWorkspaceValidation();
    subscription.dispose();
    cancellation.dispose();
  }
});

connection.onRequest('moonbitThrift/runCompiler', async ({ uri }: { uri: string }, cancellation) =>
  compilerSummary(await runCompiler(uri, cancellation)));

connection.onRequest('moonbitThrift/validateWorkspaceWithCompiler', async (_params, parent) => {
  const cancelled = compilerSummary({ files: 0, configured: false, cancelled: true });
  if (parent.isCancellationRequested) return cancelled;
  workspaceCompilerValidation?.cancel();
  const validation = workspaceCompilerValidation = new CancellationTokenSource();
  const cancellation = validation.token;
  const subscription = parent.onCancellationRequested(() => validation.cancel());
  try {
    const files = (await workspaceThriftFiles(workspaceFolders, documents.keys(), cancellation)).filter(isWorkspaceThriftUri);
    const entries = new Map<string, Diagnostic[]>();
    let compiledFiles = 0;
    let configured = false;
    const failures: string[] = [];
    for (let index = 0; index < files.length && !cancellation.isCancellationRequested; index += 4) {
      const results = await Promise.all(files.slice(index, index + 4).map((uri) => runCompiler(uri, cancellation)));
      if (results.some(({ cancelled }) => cancelled)) return cancelled;
      for (const result of results) {
        compiledFiles += result.files;
        configured ||= result.configured;
        if (result.failed) failures.push(result.failed);
        for (const [uri, diagnostics] of result.entries ?? []) mergeCompilerDiagnostics(entries, uri, diagnostics);
      }
    }
    if (cancellation.isCancellationRequested) return cancelled;
    return compilerSummary({ files: compiledFiles, configured, entries, failed: failures.length ? failures.join('\n\n') : undefined });
  } finally {
    if (workspaceCompilerValidation === validation) workspaceCompilerValidation = undefined;
    subscription.dispose();
    validation.dispose();
  }
});

async function organizeCurrentIncludes(
  document: TextDocument, version: number, cancellation: CancellationToken, settingsFor = cachedDiagnosticSettings(),
): Promise<TextEdit[]> {
  if (!store.isCurrent(document, version, cancellation)) return [];
  const { dialect } = await settingsFor(document.uri);
  if (!store.isCurrent(document, version, cancellation)) return [];
  const resolver = new ReferenceResolver(store, (uri) => configuredDirectories(uri, settingsFor), cancellation, undefined,
    (uri) => loadForDialect(uri, dialect));
  const edits = await organizeIncludes({ document, analysis: store.analyze(document, dialect) }, resolver, cancellation);
  return store.isCurrent(document, version, cancellation) ? edits : [];
}

connection.onRequest('moonbitThrift/organizeIncludes', ({ uri }: { uri: string }, cancellation) => {
  const document = documents.get(uri);
  return document ? organizeCurrentIncludes(document, document.version, cancellation) : [];
});

documents.onWillSaveWaitUntil(async ({ document }, cancellation) => {
  const version = document.version;
  const enabled = supportsConfiguration
    ? await connection.workspace.getConfiguration({ scopeUri: document.uri, section: 'moonbitThrift.organizeIncludes.onSave' }) === true
    : false;
  return enabled ? organizeCurrentIncludes(document, version, cancellation) : [];
});

connection.onWorkspaceSymbol(({ query }, cancellation) => {
  const resolver = new ReferenceResolver(store, configuredDirectories, cancellation);
  return workspaceSymbols.find(query, workspaceFolders, documents.keys(), store, cancellation, { resolver });
});

type GeneratedLanguage = 'auto' | 'java' | 'go' | 'cpp' | 'python';
interface GeneratedCandidate { name: string; container?: string; fallbackContainer?: string; topLevel?: boolean; kind?: SymbolKind }

// Apache's Go generator uses these initialisms unless configured to ignore them.
const goInitialisms = new Set('API ASCII CPU CSS DNS EOF GUID HTML HTTP HTTPS ID IP JSON LHS QPS RAM RHS RPC SLA SMTP SSH TCP TLS TTL UDP UI UID UUID URI URL UTF8 VM XML XSRF XSS'.split(' '));

function goExportedName(name: string, initialisms: boolean, helper = false): string {
  let result = name[0].toUpperCase() + name.slice(1);
  const capitalizeInitialism = (index: number) => {
    if (!initialisms) return;
    const end = result.indexOf('_', index);
    const word = result.slice(index, end < 0 ? result.length : end).toUpperCase();
    if (goInitialisms.has(word)) result = result.slice(0, index) + word + result.slice(index + word.length);
  };
  capitalizeInitialism(0);
  for (let index = 1; index < result.length - 1; index++) {
    if (result[index] !== '_') continue;
    if (/[a-z]/.test(result[index + 1])) {
      result = result.slice(0, index) + result[index + 1].toUpperCase() + result.slice(index + 2);
    }
    capitalizeInitialism(index);
  }
  return /^(?:New|IsSet)/.test(result) || (!helper && /(?:Args|Result)$/.test(result)) ? result + '_' : result;
}

function generatedGoMethod(name: string, symbol: SymbolInformation): boolean {
  if (symbol.kind !== SymbolKind.Method || !symbol.containerName) return false;
  if ([true, false].some((initialisms) => goExportedName(symbol.name, initialisms, true) === name)) return true;
  const suffix = name.endsWith('Args') ? '_args' : name.endsWith('Result') ? '_result' : undefined;
  if (!suffix) return false;
  const service = symbol.containerName;
  const helper = symbol.name + suffix;
  return [true, false].some((initialisms) => goExportedName(service, initialisms) + goExportedName(helper, initialisms, true) === name);
}

function generatedGoSymbol(name: string, symbol: SymbolInformation): boolean {
  if (symbol.containerName) {
    const owner = symbol.containerName;
    if (symbol.kind === SymbolKind.EnumMember) {
      return [true, false].some((initialisms) => name === `${goExportedName(owner, initialisms)}_${symbol.name}`);
    }
    return generatedGoMethod(name, symbol);
  }
  return [true, false].some((initialisms) => {
    const exported = goExportedName(symbol.name, initialisms);
    if (name === exported) return true;
    if (symbol.kind === SymbolKind.Interface) return ['Client', 'Processor', 'Handler'].some((suffix) =>
      name === exported + suffix || name === 'New' + exported + suffix);
    return (symbol.kind === SymbolKind.Struct || symbol.kind === SymbolKind.Class) && name === 'New' + exported;
  });
}

function generatedLanguage(path: string, configured: unknown): GeneratedLanguage {
  if (configured === 'java' || configured === 'go' || configured === 'cpp' || configured === 'python') return configured;
  const extension = extname(path).toLowerCase();
  if (extension === '.java' || extension === '.kt') return 'java';
  if (extension === '.go') return 'go';
  if (extension === '.cc' || extension === '.cpp' || extension === '.cxx' || extension === '.h' || extension === '.hpp') return 'cpp';
  if (extension === '.py' || extension === '.pyi') return 'python';
  return 'auto';
}

function javaServiceName(name: string): string {
  return name.replace(/(?:Service|Client|Handler|Processor|Iface)$/, '');
}

function generatedCandidates(name: string, language: GeneratedLanguage, sourcePath: string): GeneratedCandidate[] {
  const result: GeneratedCandidate[] = [{ name }];
  const addTopLevel = (candidate: string | undefined): void => {
    if (candidate && candidate !== name) result.push({ name: candidate, topLevel: true });
  };
  const addMethod = (container: string | undefined, method: string | undefined): void => {
    if (container && method) result.push({ name: method[0].toLowerCase() + method.slice(1), container, kind: SymbolKind.Method });
  };
  const common = name.replace(/(?:Service|Client|Handler|Processor|Iface|Async|Future|Args|Result)$/, '');
  addTopLevel(common);
  if (language === 'java' || language === 'auto') {
    const parts = name.split('$');
    const nested = parts.at(-1);
    addTopLevel(nested?.replace(/(?:Service|Client|Handler|Processor|Iface|Args|Result)$/, ''));
    const helper = nested?.match(/^([A-Za-z_]\w*)_(?:args|result)$/);
    if (helper) {
      const container = parts.length > 1 ? parts[0] : basename(sourcePath, extname(sourcePath));
      const fallback = javaServiceName(container);
      result.unshift({
        name: helper[1], kind: SymbolKind.Method, container,
        fallbackContainer: fallback && fallback !== container ? fallback : undefined,
      });
    }
    const method = name.match(/^(.+?)([A-Z][A-Za-z0-9]*?)(?:Args|Result)$/);
    addMethod(method?.[1], method?.[2]);
  }
  if (language === 'go' || language === 'auto') {
    addTopLevel(name.replace(/^New/, '').replace(/(?:Client|Processor|Handler)$/, ''));
    const method = name.match(/^(.+?)[_.]([A-Za-z][A-Za-z0-9]*?)[_.](?:args|result)$/i);
    addMethod(method?.[1], method?.[2]);
  }
  if (language === 'cpp' || language === 'python' || language === 'auto') {
    addTopLevel(name.replace(/(?:SvIf|AsyncClient|CobClient|Client|Processor|Handler)$/, ''));
    const method = name.match(/^(.+?)[_.]([A-Za-z][A-Za-z0-9]*?)[_.](?:args|result)$/i);
    addMethod(method?.[1], method?.[2]);
  }
  return result.filter((candidate, index) => result.findIndex((other) =>
    other.name === candidate.name && other.container === candidate.container && other.topLevel === candidate.topLevel &&
    other.kind === candidate.kind && other.fallbackContainer === candidate.fallbackContainer) === index);
}

connection.onRequest('moonbitThrift/generatedDefinition', async ({ uri, name }: { uri: string; name: string }, cancellation): Promise<Location[]> => {
  if (!uri.startsWith('file:') || !name || cancellation.isCancellationRequested) return [];
  const settings = supportsConfiguration
    ? await connection.workspace.getConfiguration({ scopeUri: uri, section: 'moonbitThrift.generatedSources' })
    : undefined;
  const mappings = Array.isArray(settings?.mappings) ? settings.mappings : [];
  const sourcePath = fileURLToPath(uri);
  const workspacePath = containingWorkspaceRoot(sourcePath, workspaceFolders);
  const roots: { uri: string; language: GeneratedLanguage }[] = [];
  for (const mapping of mappings) {
    if (!mapping || typeof mapping.generatedRoot !== 'string' || typeof mapping.thriftRoot !== 'string') continue;
    const generatedRoot = resolve(workspacePath ?? '', mapping.generatedRoot);
    if (!isWorkspacePath(sourcePath, [pathToFileURL(generatedRoot).href])) continue;
    roots.push({
      uri: pathToFileURL(resolve(workspacePath ?? '', mapping.thriftRoot)).href,
      language: generatedLanguage(sourcePath, mapping.language),
    });
  }
  if (!roots.length) return [];
  const lookups = roots.map((root) => ({ ...root, candidates: generatedCandidates(name, root.language, sourcePath) }));
  const go = (language: GeneratedLanguage) => language === 'go' || language === 'auto';
  const extraMatches = lookups.some(({ language }) => go(language)) ? (symbol: SymbolInformation) => generatedGoSymbol(name, symbol) : undefined;
  const symbols = await workspaceSymbols.find(new Set(lookups.flatMap(({ candidates }) => candidates.map(({ name }) => name))),
    [...new Set(roots.map((root) => root.uri))], documents.keys(), store, cancellation, { extraMatches });
  const javaRoots = roots.filter(({ language }) => language === 'java').map(({ uri }) => uri);
  let javaOwner: string | undefined;
  if (javaRoots.length && /^[A-Za-z_]\w*$/.test(name) && !/_(?:args|result)$/.test(name)) {
    const methods = symbols.filter((symbol) => symbol.kind === SymbolKind.Method && symbol.name === name &&
      symbol.location.uri.startsWith('file:') && isWorkspacePath(fileURLToPath(symbol.location.uri), javaRoots));
    const filename = basename(sourcePath, extname(sourcePath));
    javaOwner = [filename, javaServiceName(filename)].find((owner) => methods.some(({ containerName }) => containerName === owner));
  }
  const result: Location[] = [];
  const seen = new Set<string>();
  for (const root of lookups) {
    const accept = (matches: (symbol: SymbolInformation) => boolean): boolean => {
      let matched = false;
      for (const symbol of symbols) {
        if (!symbol.location.uri.startsWith('file:') || !isWorkspacePath(fileURLToPath(symbol.location.uri), [root.uri]) ||
            !matches(symbol)) continue;
        if (root.language === 'java' && javaOwner && symbol.kind === SymbolKind.Method && symbol.name === name &&
            symbol.containerName !== javaOwner) continue;
        matched = true;
        const key = `${symbol.location.uri}:${symbol.location.range.start.line}:${symbol.location.range.start.character}`;
        if (seen.has(key)) continue;
        seen.add(key);
        result.push(symbol.location);
      }
      return matched;
    };
    for (const candidate of root.candidates) {
      const match = (container?: string) => (symbol: SymbolInformation) => symbol.name === candidate.name &&
        (!candidate.kind || symbol.kind === candidate.kind) && (!candidate.topLevel || symbol.containerName === undefined) &&
        (!container || symbol.containerName?.split('.').at(-1) === container);
      if (!accept(match(candidate.container)) && candidate.fallbackContainer) accept(match(candidate.fallbackContainer));
    }
    if (extraMatches && go(root.language)) accept(extraMatches);
  }
  return result;
});

function hasCodeAfterFold(document: TextDocument, end: Position): boolean {
  let tail = document.getText({ start: end, end: { line: end.line + 1, character: 0 } });
  for (;;) {
    tail = tail.replace(/^[\s,;]+/, '');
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

connection.onDocumentFormatting(async ({ textDocument, options }, cancellation) => {
  const document = documents.get(textDocument.uri);
  if (!document || cancellation.isCancellationRequested) return [];
  const version = document.version;
  const settings = supportsConfiguration
    ? await connection.workspace.getConfiguration({ scopeUri: document.uri, section: 'moonbitThrift' })
    : undefined;
  if (!store.isCurrent(document, version, cancellation)) return [];
  const source = document.getText();
  const formatted = formatDocument(source, options, formatPreferences(settings));
  return formatted === null ? [] : [{
    range: documentRange(document, { start: 0, end: source.length }),
    newText: formatted,
  }];
});

connection.onDocumentRangeFormatting(async ({ textDocument, range, options }, cancellation) => {
  const document = documents.get(textDocument.uri);
  if (!document || cancellation.isCancellationRequested) return [];
  const version = document.version;
  const settings = supportsConfiguration
    ? await connection.workspace.getConfiguration({ scopeUri: document.uri, section: 'moonbitThrift' })
    : undefined;
  if (!store.isCurrent(document, version, cancellation)) return [];
  const selection = { start: document.offsetAt(range.start), end: document.offsetAt(range.end) };
  return formatSelection(document.getText(), selection, options, formatPreferences(settings))
    .map(({ span, newText }) => ({ range: documentRange(document, span), newText }));
});

connection.onDocumentSymbol(async ({ textDocument }, cancellation) => {
  const document = documents.get(textDocument.uri);
  if (!document || cancellation.isCancellationRequested) return [];
  const version = document.version;
  const resolver = new ReferenceResolver(store, configuredDirectories, cancellation);
  const symbols = await documentSymbols({ document, analysis: store.analyze(document) }, resolver, supportsHierarchicalDocumentSymbols);
  return store.isCurrent(document, version, cancellation) ? symbols : [];
});

connection.onSelectionRanges(({ textDocument, positions }, cancellation) => {
  const document = documents.get(textDocument.uri);
  if (!document || cancellation.isCancellationRequested) return [];
  return documentSelectionRanges({ document, analysis: store.analyze(document) }, positions);
});

async function configuredDirectories(uri: string, settingsFor = diagnosticSettingsFor): Promise<string[]> {
  if (!uri.startsWith('file:')) return [];
  return includeDirectories(uri, workspaceFolders, (await settingsFor(uri)).includePaths);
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
  let links = await navigation.definition(document, position, directories, cancellation);
  if (!links.length) links = await hertzLinks(document, position, cancellation);
  return supportsDefinitionLinks ? links : links.map((link) => ({ uri: link.targetUri, range: link.targetSelectionRange }));
});

async function hertzLinks(document: TextDocument, position: Position, cancellation: CancellationToken) {
  const source = { document, analysis: store.analyze(document) };
  const method = hertzMethodAt(source, position);
  if (!method || cancellation.isCancellationRequested) return [];
  const version = document.version;
  const enabled = supportsConfiguration
    ? await connection.workspace.getConfiguration({ scopeUri: document.uri, section: 'moonbitThrift.hertz.navigation' }) !== false
    : initialHertzNavigation;
  if (!enabled || !store.isCurrent(document, version, cancellation)) return [];
  const links = await hertzDefinition(source, method, workspaceFolders, cancellation, (uri) => documents.get(uri));
  return store.isCurrent(document, version, cancellation) ? links : [];
}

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
  let { signature } = info.content;
  if (hoverMarkup === MarkupKind.Markdown) {
    let length = 3;
    for (const match of signature.matchAll(/`+/g)) length = Math.max(length, match[0].length + 1);
    const fence = '`'.repeat(length);
    signature = `${fence}thrift\n${signature}\n${fence}`;
  }
  const value = info.content.documentation ? `${signature}\n\n${info.content.documentation}` : signature;
  return { contents: { kind: hoverMarkup, value }, range: info.range };
});

connection.onCompletion(async ({ textDocument, position }, cancellation) => {
  const document = documents.get(textDocument.uri);
  if (!document || cancellation.isCancellationRequested) return [];
  const version = document.version;
  const offset = document.offsetAt(position);
  let query = queryCompletion(document.getText(), offset);
  if (!query) return [];
  const directories = query.kind === 'include' || query.kind === 'cpp-include' ? await directoriesFor(document, cancellation) : [];
  if (!directories) return [];
  const dialect = query.kind === 'type' || query.kind === 'annotation' || query.kind === 'value' ||
      query.kind === 'map-key' || query.kind === 'keyword' || query.kind === 'void-streaming-continuation' ||
      query.kind === 'return-continuation' || query.kind === 'interaction' || query.kind === 'initializer'
    ? await dialectFor(document.uri) : initialDialect;
  const resolver = new ReferenceResolver(store, configuredDirectories, cancellation, undefined, (uri) => loadForDialect(uri, dialect));
  const source = { document, analysis: store.analyze(document, dialect) };
  if (query.kind === 'type') {
    const { span: selection } = query;
    const ref = source.analysis.references.find(({ span }) => span.start <= selection.start && span.end >= selection.end);
    if (ref && isInteractionFactoryReference(source.analysis, ref.span.start)) query = { ...query, kind: 'interaction', keywords: [] };
  }
  if ((query.kind === 'interaction' || query.kind === 'initializer') && !supportsModernThrift(dialect)) return [];
  if (query.kind === 'return-continuation') {
    const first = query.return_prefix && supportsModernThrift(dialect)
      ? await resolver.resolveType(resolver.scope(source), { name: query.return_prefix, args: [] }) : undefined;
    query = first?.declaration?.symbol.kind === 'interaction'
      ? { ...query, kind: 'type' }
      : { ...query, kind: 'keyword', keywords: ['stream', 'sink'] };
  }
  const allowAnnotation = query.kind === 'annotation'
    ? annotationScopeFilter(source, query.span, resolver, cancellation, dialect)
    : undefined;
  if (!store.isCurrent(document, version, cancellation)) return [];
  const items = await complete(source, offset, query, resolver, directories, cancellation, { allowAnnotation, dialect });
  if (!store.isCurrent(document, version, cancellation)) return [];
  const imported = await completeImports(source, query, workspaceSymbols, workspaceFolders, documents.keys(), store, resolver, cancellation, dialect, allowAnnotation);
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

connection.languages.inlayHint.on(async ({ textDocument, range }, cancellation) => {
  const document = documents.get(textDocument.uri);
  if (!document || cancellation.isCancellationRequested) return [];
  const version = document.version;
  const dialect = await dialectFor(document.uri);
  if (!store.isCurrent(document, version, cancellation)) return [];
  return inlayHints({ document, analysis: store.analyze(document, dialect) }, range);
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

connection.onCodeLens(async ({ textDocument }) => {
  const document = documents.get(textDocument.uri);
  if (!document) return [];
  const version = document.version;
  const enabled = supportsConfiguration
    ? await connection.workspace.getConfiguration({ scopeUri: document.uri, section: 'moonbitThrift.codeLens.serviceImplementations' }) !== false
    : initialServiceCodeLens;
  if (documents.get(document.uri) !== document || document.version !== version) return [];
  const services = enabled ? store.analyze(document).symbols.filter(({ kind }) => kind === 'service') : [];
  if (services.length) serviceCodeLensDocuments.add(document.uri);
  else {
    serviceCodeLensDocuments.delete(document.uri);
    codeLensDependencies.keep(document.uri, new Set());
  }
  return services.map((symbol): CodeLens => ({
    range: documentRange(document, symbol.selection),
    data: { uri: document.uri, position: document.positionAt(symbol.selection.start), version: document.version },
  }));
});

connection.onCodeLensResolve(async (lens, cancellation) => {
  const data = lens.data as { uri?: string; position?: Position; version?: number } | undefined;
  const document = data?.uri ? documents.get(data.uri) : undefined;
  if (!document || !data?.position || document.version !== data.version || cancellation.isCancellationRequested) return lens;
  const version = document.version;
  const candidates = new Set<string>();
  codeLensScans.set(document, candidates);
  const watching = () => supportsCodeLensRefresh && serviceCodeLensDocuments.has(document.uri) &&
    store.isCurrent(document, version, cancellation);
  const resolver = new ReferenceResolver(store, configuredDirectories, cancellation, (target) => {
    if (!watching()) return;
    const path = fileURLToPath(target);
    if (workspaceFileEvents && isThriftFile(path) && isWorkspacePath(path, workspaceFolders)) return;
    candidates.add(target);
    codeLensDependencies.watch(document.uri, target);
  });
  const locations = await new ReferenceSearch(resolver, cancellation).derivedServices(
    { document, analysis: store.analyze(document) }, data.position, workspaceFolders, documents.keys(),
    (name) => workspaceSymbols.referenceFiles('service', name, store, cancellation),
  );
  if (!store.isCurrent(document, version, cancellation)) return lens;
  if (watching() && codeLensScans.get(document) === candidates) codeLensDependencies.keep(document.uri, candidates);
  if (!locations.length) return { ...lens, command: undefined };
  return {
    ...lens,
    command: {
      title: locations.length === 1 ? '1 implementation' : `${locations.length} implementations`,
      command: 'moonbitThrift.showServiceImplementations', arguments: [document.uri, data.position, locations],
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
  if (!store.isCurrent(document, version, cancellation)) return [];
  if (locations.length) return locations;
  return (await hertzLinks(document, position, cancellation)).map((link) => ({ uri: link.targetUri, range: link.targetSelectionRange }));
});

connection.onReferences(async ({ textDocument, position, context }, cancellation) => {
  const document = documents.get(textDocument.uri);
  if (!document) return [];
  const version = document.version;
  const search = referenceSearch(cancellation);
  const source = { document, analysis: store.analyze(document) };
  const includes = await search.includeReferences(
    source, position, workspaceFolders, documents.keys(),
    () => workspaceSymbols.includeFiles(store, cancellation),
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

type DocumentSnapshots = ReadonlyMap<string, { document: TextDocument; version: number }>;

function documentSnapshots(): DocumentSnapshots {
  return new Map(documents.all().map((document) => [document.uri, { document, version: document.version }]));
}

function snapshotsAreCurrent(snapshots: DocumentSnapshots, cancellation: CancellationToken): boolean {
  return !cancellation.isCancellationRequested && documents.keys().length === snapshots.size &&
    [...snapshots.values()].every(({ document, version }) => store.isCurrent(document, version, cancellation));
}

function workspaceEdit(edits: Map<string, TextEdit[]>, snapshots: DocumentSnapshots) {
  return supportsVersionedEdits
    ? { documentChanges: [...edits].map(([uri, edits]) => {
      const snapshot = snapshots.get(uri) ?? snapshots.get(openFiles.get(documentKey(uri)) ?? uri);
      return { textDocument: { uri, version: snapshot?.version ?? null }, edits };
    }) }
    : { changes: Object.fromEntries(edits) };
}

connection.workspace.onWillRenameFiles(async ({ files }, cancellation) => {
  const snapshots = documentSnapshots();
  const resolver = new ReferenceResolver(store, configuredDirectories, cancellation);
  const plan = await planFileRename(files, workspaceFolders, documents.keys(), resolver, cancellation);
  if (!plan || !snapshotsAreCurrent(snapshots, cancellation)) return null;
  if ('conflict' in plan) {
    void connection.sendNotification(ShowMessageNotification.type, { type: MessageType.Warning, message: `Thrift references were not updated: ${plan.conflict}.` });
    return null;
  }
  return plan.edits.size && await resolver.diskEditsAreCurrent(plan.edits.keys()) && snapshotsAreCurrent(snapshots, cancellation)
    ? workspaceEdit(plan.edits, snapshots) : null;
});

connection.onRenameRequest(async ({ textDocument, position, newName }, cancellation) => {
  const document = documents.get(textDocument.uri);
  if (!document) return null;
  const version = document.version;
  const snapshots = documentSnapshots();
  const resolver = new ReferenceResolver(store, configuredDirectories, cancellation);
  const search = new ReferenceSearch(resolver, cancellation);
  const target = await search.target({ document, analysis: store.analyze(document) }, position);
  if (!target || !store.isCurrent(document, version, cancellation)) return null;
  search.ensureRename(target, newName);
  const locations = await search.occurrences(target, workspaceFolders, documents.keys(), true, { newName });
  if (!snapshotsAreCurrent(snapshots, cancellation)) return null;
  const edits = new Map<string, TextEdit[]>();
  for (const { uri, range, replacement } of locations) {
    let documentEdits = edits.get(uri);
    if (!documentEdits) edits.set(uri, documentEdits = []);
    documentEdits.push({ range, newText: replacement ?? newName });
  }
  if (!await resolver.diskEditsAreCurrent(edits.keys()) || !snapshotsAreCurrent(snapshots, cancellation)) return null;
  return workspaceEdit(edits, snapshots);
});

connection.onCodeAction(async ({ textDocument, context }, cancellation) => {
  const document = documents.get(textDocument.uri);
  if (!document || cancellation.isCancellationRequested) return [];
  const requested = (kind: CodeActionKind) => context.only?.some((filter) => !filter || kind === filter || kind.startsWith(`${filter}.`));
  const organize = requested(CodeActionKind.SourceOrganizeImports);
  const selected = !context.only || requested(CodeActionKind.QuickFix) ? context.diagnostics.filter(isFixableDiagnostic) : [];
  if (!organize && !selected.length) return [];
  const version = document.version;
  const snapshots = documentSnapshots();
  const settingsFor = cachedDiagnosticSettings();
  const result: CodeAction[] = [];
  if (organize) {
    const edits = await organizeCurrentIncludes(document, version, cancellation, settingsFor);
    if (!store.isCurrent(document, version, cancellation)) return [];
    if (edits.length) result.push({
      title: 'Organize Thrift includes', kind: CodeActionKind.SourceOrganizeImports,
      edit: workspaceEdit(new Map([[document.uri, edits]]), snapshots),
    });
  }
  if (!selected.length) return result;
  const { dialect } = await settingsFor(document.uri);
  if (!store.isCurrent(document, version, cancellation)) return [];
  const resolver = new ReferenceResolver(store, (uri) => configuredDirectories(uri, settingsFor), cancellation, undefined,
    (uri) => loadForDialect(uri, dialect));
  const source = { document, analysis: store.analyze(document, dialect) };
  const diagnostics = [...source.analysis.diagnostics, ...await validateReferences(source, resolver, cancellation, dialect)];
  if (!store.isCurrent(document, version, cancellation)) return [];
  const current = selected.filter((diagnostic) => {
    const start = document.offsetAt(diagnostic.range.start);
    const end = document.offsetAt(diagnostic.range.end);
    return diagnostics.some(({ code, message, span }) =>
      code === diagnostic.code && message === diagnostic.message && span.start === start && span.end === end);
  });
  if (!current.length) return result;
  const actions = await quickFixes(source, current, workspaceFolders, documents.keys(), resolver, cancellation, dialect);
  for (const action of actions) {
    const changes = action.edit?.changes;
    if (!changes) result.push(action);
    else if (await resolver.diskEditsAreCurrent(Object.keys(changes))) {
      result.push({ ...action, edit: workspaceEdit(new Map(Object.entries(changes)), snapshots) });
    }
  }
  return snapshotsAreCurrent(snapshots, cancellation) ? result : [];
});

connection.onShutdown(() => {
  workspaceCompilerValidation?.cancel();
  clearTimeout(codeLensRefreshTimer);
  for (const uri of pending.keys()) clearPending(uri);
  dependencies.clear();
  codeLensDependencies.clear();
  workspaceSymbols.clear();
  openFiles.clear();
  languageDiagnostics.clear();
  clearCompilerDiagnostics();
  store.clear();
});

documents.listen(connection);
connection.listen();
