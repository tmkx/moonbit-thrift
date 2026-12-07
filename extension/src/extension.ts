import * as vscode from 'vscode';
import type { Location, Position } from 'vscode-languageserver/node';
import {
  FileChangeType,
  LanguageClient,
  TransportKind,
  type LanguageClientOptions,
  type ServerOptions,
} from 'vscode-languageclient/node';

let client: LanguageClient | undefined;

function editorLocation({ uri, range: { start, end } }: Location): vscode.Location {
  return new vscode.Location(vscode.Uri.parse(uri), new vscode.Range(start.line, start.character, end.line, end.character));
}

export async function activate(context: vscode.ExtensionContext): Promise<void> {
  const serverModule = context.asAbsolutePath('dist/server.cjs');
  const serverOptions: ServerOptions = {
    run: { module: serverModule, transport: TransportKind.ipc },
    debug: {
      module: serverModule,
      transport: TransportKind.ipc,
      options: { execArgv: ['--nolazy', '--inspect=6009'] },
    },
  };
  // Directory create/delete events are needed when the watcher reports only the moved directory.
  const watcher = vscode.workspace.createFileSystemWatcher('**/*');
  context.subscriptions.push(watcher);
  const clientOptions: LanguageClientOptions = {
    documentSelector: [{ language: 'thrift', scheme: 'file' }, { language: 'thrift', scheme: 'untitled' }],
    initializationOptions: () => ({
      includePaths: vscode.workspace.getConfiguration('moonbitThrift').get<string[]>('includePaths', []),
      serviceCodeLens: vscode.workspace.getConfiguration('moonbitThrift').get<boolean>('codeLens.serviceImplementations', true),
      hertzNavigation: vscode.workspace.getConfiguration('moonbitThrift').get<boolean>('hertz.navigation', true),
      dialect: vscode.workspace.getConfiguration('moonbitThrift').get<string>('dialect', 'compatible'),
      compiler: vscode.workspace.getConfiguration('moonbitThrift').get('compiler'),
      workspaceFileEvents: true,
    }),
    synchronize: { fileEvents: watcher },
    middleware: { workspace: {
      didChangeWatchedFile: async (event, next) => {
        if (event.type !== FileChangeType.Changed || event.uri.toLowerCase().endsWith('.thrift')) await next(event);
      },
    } },
  };
  client = new LanguageClient('moonbitThrift', 'MoonBit Thrift', serverOptions, clientOptions);
  await client.start();
  const compilerOutput = vscode.window.createOutputChannel('MoonBit Thrift Compiler');
  const compilerStatus = vscode.window.createStatusBarItem(vscode.StatusBarAlignment.Left, 20);
  context.subscriptions.push(compilerOutput, compilerStatus);
  type CompilerResult = { files: number; diagnosedFiles: number; diagnostics: number; configured: boolean; failed?: string; cancelled?: boolean };
  const reportCompiler = (result: CompilerResult | undefined, workspace = false): void => {
    compilerStatus.hide();
    if (result?.cancelled) return;
    if (!result?.configured) {
      void vscode.window.showInformationMessage('No Thrift compiler is configured. Set moonbitThrift.compiler.path first.');
      return;
    }
    const scope = workspace ? 'workspace' : 'file';
    const message = `Thrift compiler checked ${result.files} ${result.files === 1 ? 'file' : 'files'}; found ${result.diagnostics} diagnostics in ${result.diagnosedFiles} files.`;
    compilerOutput.appendLine(`[${new Date().toISOString()}] ${message}`);
    if (result.failed) {
      compilerOutput.appendLine(`Thrift compiler failed for the ${scope}:\n${result.failed}`);
      compilerOutput.show(true);
      void vscode.window.showWarningMessage('Thrift compiler failed. See MoonBit Thrift Compiler output for details.');
    } else {
      void vscode.window.showInformationMessage(message);
    }
  };
  context.subscriptions.push(vscode.commands.registerCommand('moonbitThrift.validateWorkspace', () =>
    vscode.window.withProgress({ location: vscode.ProgressLocation.Notification, title: 'Validating Thrift workspace…', cancellable: true }, async (_progress, token) => {
      const result = await client?.sendRequest<{ files: number; diagnostics: number; cancelled?: boolean }>('moonbitThrift/validateWorkspace', {}, token);
      if (result && !result.cancelled && !token.isCancellationRequested) {
        void vscode.window.showInformationMessage(`Validated ${result.files} Thrift files; found ${result.diagnostics} diagnostics.`);
      }
    })));
  context.subscriptions.push(vscode.commands.registerCommand('moonbitThrift.organizeIncludes', async () => {
    const editor = vscode.window.activeTextEditor;
    if (!editor || editor.document.languageId !== 'thrift') return;
    const version = editor.document.version;
    const edits = await client?.sendRequest<{ range: vscode.Range; newText: string }[]>('moonbitThrift/organizeIncludes', { uri: editor.document.uri.toString() });
    if (!edits?.length || editor.document.isClosed || editor.document.version !== version) return;
    const workspaceEdit = new vscode.WorkspaceEdit();
    for (const edit of edits) workspaceEdit.replace(editor.document.uri, new vscode.Range(edit.range.start, edit.range.end), edit.newText);
    await vscode.workspace.applyEdit(workspaceEdit);
  }));
  context.subscriptions.push(vscode.commands.registerCommand('moonbitThrift.runCompiler', async () => {
    const editor = vscode.window.activeTextEditor;
    if (!editor || editor.document.languageId !== 'thrift') return;
    compilerStatus.text = '$(sync~spin) Thrift compiler';
    compilerStatus.show();
    try {
      reportCompiler(await client?.sendRequest<CompilerResult>('moonbitThrift/runCompiler', { uri: editor.document.uri.toString() }));
    } finally {
      compilerStatus.hide();
    }
  }));
  context.subscriptions.push(vscode.commands.registerCommand('moonbitThrift.validateWorkspaceWithCompiler', () =>
    vscode.window.withProgress({ location: vscode.ProgressLocation.Notification, title: 'Running Thrift compiler for workspace…', cancellable: true }, async (_progress, token) => {
      compilerStatus.text = '$(sync~spin) Thrift compiler workspace';
      compilerStatus.show();
      try {
        const result = await client?.sendRequest<CompilerResult>('moonbitThrift/validateWorkspaceWithCompiler', {}, token);
        if (!token.isCancellationRequested) reportCompiler(result, true);
      } finally {
        compilerStatus.hide();
      }
    })));
  context.subscriptions.push(vscode.commands.registerCommand('moonbitThrift.showServiceImplementations',
    (uri: string, position: Position, locations: Location[]) => vscode.commands.executeCommand('editor.action.showReferences',
      vscode.Uri.parse(uri), new vscode.Position(position.line, position.character), locations.map(editorLocation))));
  context.subscriptions.push(vscode.commands.registerCommand('moonbitThrift.goToThriftDefinition', async () => {
    const editor = vscode.window.activeTextEditor;
    const range = editor && editor.document.getWordRangeAtPosition(editor.selection.active);
    if (!editor || !range) return;
    const locations = await client?.sendRequest<Location[]>('moonbitThrift/generatedDefinition', {
      uri: editor.document.uri.toString(), name: editor.document.getText(range),
    });
    if (!locations?.length) {
      void vscode.window.showInformationMessage('No mapped Thrift declaration was found. Configure moonbitThrift.generatedSources.mappings for generated source roots.');
      return;
    }
    const targets = locations.map(editorLocation);
    let target = targets[0];
    if (targets.length > 1) {
      const picked = await vscode.window.showQuickPick(targets.map((location) => ({
        label: vscode.workspace.asRelativePath(location.uri), description: `${location.range.start.line + 1}:${location.range.start.character + 1}`, location,
      })), { placeHolder: 'Select a Thrift declaration' });
      if (!picked) return;
      target = picked.location;
    }
    const document = await vscode.workspace.openTextDocument(target.uri);
    const targetEditor = await vscode.window.showTextDocument(document);
    targetEditor.selection = new vscode.Selection(target.range.start, target.range.start);
    targetEditor.revealRange(target.range, vscode.TextEditorRevealType.InCenterIfOutsideViewport);
  }));
}

export async function deactivate(): Promise<void> {
  await client?.stop();
  client = undefined;
}
