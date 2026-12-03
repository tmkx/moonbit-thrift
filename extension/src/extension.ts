import * as vscode from 'vscode';
import {
  FileChangeType,
  LanguageClient,
  TransportKind,
  type LanguageClientOptions,
  type ServerOptions,
} from 'vscode-languageclient/node';

let client: LanguageClient | undefined;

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
  context.subscriptions.push(vscode.commands.registerCommand('moonbitThrift.validateWorkspace', () =>
    vscode.window.withProgress({ location: vscode.ProgressLocation.Notification, title: 'Validating Thrift workspace…', cancellable: true }, async (_progress, token) => {
      const result = await client?.sendRequest<{ files: number; diagnostics: number }>('moonbitThrift/validateWorkspace', {}, token);
      if (result) void vscode.window.showInformationMessage(`Validated ${result.files} Thrift files; found ${result.diagnostics} diagnostics.`);
    })));
  context.subscriptions.push(vscode.commands.registerCommand('moonbitThrift.organizeIncludes', async () => {
    const editor = vscode.window.activeTextEditor;
    if (!editor || editor.document.languageId !== 'thrift') return;
    const edits = await client?.sendRequest<{ range: vscode.Range; newText: string }[]>('moonbitThrift/organizeIncludes', { uri: editor.document.uri.toString() });
    if (!edits?.length) return;
    const workspaceEdit = new vscode.WorkspaceEdit();
    for (const edit of edits) workspaceEdit.replace(editor.document.uri, new vscode.Range(edit.range.start, edit.range.end), edit.newText);
    await vscode.workspace.applyEdit(workspaceEdit);
  }));
}

export async function deactivate(): Promise<void> {
  await client?.stop();
  client = undefined;
}
