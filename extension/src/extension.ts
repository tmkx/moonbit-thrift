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
}

export async function deactivate(): Promise<void> {
  await client?.stop();
  client = undefined;
}
