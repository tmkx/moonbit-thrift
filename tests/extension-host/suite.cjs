const assert = require('node:assert/strict');
const vscode = require('vscode');
const { mkdir, mkdtemp, realpath, rm, writeFile } = require('node:fs/promises');
const { dirname, join } = require('node:path');

async function waitUntil(check, message) {
  const deadline = Date.now() + 10000;
  while (Date.now() < deadline) {
    if (await check()) return;
    await new Promise((resolve) => setTimeout(resolve, 50));
  }
  throw new Error(message);
}

async function hoverText(document, offset) {
  const hovers = await vscode.commands.executeCommand('vscode.executeHoverProvider', document.uri, document.positionAt(offset));
  return (hovers ?? []).flatMap((hover) => hover.contents).map((content) => typeof content === 'string' ? content : content.value).join('\n');
}

exports.run = async () => {
  const extension = vscode.extensions.getExtension('tmk.moonbit-thrift');
  assert.ok(extension, 'The packaged extension is discovered by VS Code.');
  assert.equal(dirname(await realpath(extension.extensionPath)), await realpath(process.env.MOONBIT_THRIFT_TEST_EXTENSIONS));
  assert.equal(extension.packageJSON.version, process.env.MOONBIT_THRIFT_TEST_VERSION);
  const document = await vscode.workspace.openTextDocument({
    language: 'thrift',
    content: '// 中文 😀\r\nstruct User {\r\n  /** Display name. */\r\n  1: string name\r\n  /** Marketplace namespace. */\r\n  2: string namespace\r\n}',
  });
  await vscode.window.showTextDocument(document);
  await waitUntil(() => extension.isActive, 'The extension did not activate automatically for Thrift.');
  let symbols;
  await waitUntil(async () => {
    symbols = await vscode.commands.executeCommand('vscode.executeDocumentSymbolProvider', document.uri);
    return symbols?.[0]?.name === 'User';
  }, 'The VS Code outline did not receive MoonBit symbols.');
  assert.deepEqual(symbols[0].children.map((field) => field.name), ['name', 'namespace']);
  const fieldPosition = document.positionAt(document.getText().indexOf('string name') + 'string '.length);
  const self = await vscode.commands.executeCommand('vscode.executeDefinitionProvider', document.uri, fieldPosition);
  assert.equal(document.getText(self[0].targetSelectionRange ?? self[0].range), 'name');
  const [selection] = await vscode.commands.executeCommand('vscode.executeSelectionRangeProvider', document.uri, [fieldPosition]);
  assert.equal(document.getText(selection.range), 'name');
  assert.ok(document.getText(selection.parent.range).includes('1: string name'));

  await vscode.commands.executeCommand('workbench.action.revertAndCloseActiveEditor');

  const directory = await mkdtemp(join(vscode.workspace.workspaceFolders[0].uri.fsPath, 'mbt-nav-'));
  try {
    const source = 'include "types.thrift"\nservice Api extends types.Base { types.Resp execute(1: types.Req req) }\nconst i32 BATCH = types.LIMIT\nconst types.Req DEFAULT = {}\nconst types.Req COPY = DEFAULT\nservice Child extends Api {}';
    await writeFile(join(directory, 'service.thrift'), source);
    const types = '// 中文 😀\r\ninclude "base.thrift"\r\nstruct Req { 1: base.Id id }\r\nstruct Resp {} // Response documentation.\r\nconst i32 LIMIT = 50\r\nservice Base {}';
    await writeFile(join(directory, 'base.thrift'), 'typedef i64 Id');
    await writeFile(join(directory, 'types.thrift'), types);
    const service = await vscode.workspace.openTextDocument(vscode.Uri.file(join(directory, 'service.thrift')));
    assert.equal(service.languageId, 'thrift');
    await vscode.window.showTextDocument(service);
    const targetUri = vscode.Uri.file(join(directory, 'types.thrift'));
    for (const [needle, shift, line, character] of [['types.Req', 0, 0, 0], ['types.Req', 'types.'.length, 2, 7], ['types.LIMIT', 'types.'.length, 4, 10]]) {
      let targets;
      await waitUntil(async () => {
        targets = await vscode.commands.executeCommand('vscode.executeDefinitionProvider', service.uri, service.positionAt(source.indexOf(needle) + shift));
        return targets?.length > 0;
      }, `No definition found for ${needle}.`);
      assert.equal((targets[0].targetUri ?? targets[0].uri).toString(), targetUri.toString());
      const selection = targets[0].targetSelectionRange ?? targets[0].range;
      assert.equal(selection.start.line, line);
      assert.equal(selection.start.character, character);
    }
    const implementations = await vscode.commands.executeCommand('vscode.executeImplementationProvider', service.uri, service.positionAt(source.indexOf('Api')));
    assert.equal(implementations.length, 1);
    assert.equal(implementations[0].uri.toString(), service.uri.toString());
    assert.equal(service.getText(implementations[0].range), 'Child');
    const includes = await vscode.commands.executeCommand('vscode.executeReferenceProvider', service.uri, service.positionAt(source.indexOf('types.thrift')));
    assert.equal(includes.length, 1);
    assert.equal(includes[0].uri.toString(), service.uri.toString());
    assert.equal(service.getText(includes[0].range), 'types.thrift');
    await waitUntil(async () => (await hoverText(service, source.indexOf('types.Resp'))).includes('Response documentation.'), 'Imported response documentation did not appear on hover.');
    assert.ok((await hoverText(service, source.indexOf('execute('))).includes('types.Resp execute(types.Req req)'));
    const typeOffset = source.indexOf('types.Req');
    const suggestions = await vscode.commands.executeCommand('vscode.executeCompletionItemProvider', service.uri, service.positionAt(typeOffset + 'types.'.length), '.');
    const request = suggestions?.items.find((item) => (typeof item.label === 'string' ? item.label : item.label.label) === 'types.Req');
    assert.ok(request, 'VS Code did not receive the imported type completion.');
    const replacement = request.range.replacing ?? request.range;
    assert.equal(service.getText(replacement), 'types.Req');
    const highlights = await vscode.commands.executeCommand('vscode.executeDocumentHighlights', service.uri, service.positionAt(typeOffset + 'types.'.length));
    assert.deepEqual(highlights?.map(({ range }) => service.getText(range)), ['Req', 'Req', 'Req']);
    const target = await vscode.workspace.openTextDocument(targetUri);
    const typeDefinitions = await vscode.commands.executeCommand('vscode.executeTypeDefinitionProvider', service.uri, service.positionAt(source.indexOf('req)')));
    assert.equal(typeDefinitions?.length, 1);
    assert.equal((typeDefinitions[0].targetUri ?? typeDefinitions[0].uri).toString(), targetUri.toString());
    assert.equal(target.getText(typeDefinitions[0].targetSelectionRange ?? typeDefinitions[0].range), 'Req');
    for (const [needle, name, shift = 0] of [['DEFAULT =', 'Req'], ['COPY = DEFAULT', 'Req', 'COPY = '.length], ['execute(', 'Resp']]) {
      const definitions = await vscode.commands.executeCommand('vscode.executeTypeDefinitionProvider', service.uri, service.positionAt(source.indexOf(needle) + shift));
      assert.equal(target.getText(definitions[0].targetSelectionRange ?? definitions[0].range), name);
    }

    const edit = new vscode.WorkspaceEdit();
    const response = types.indexOf('struct Resp') + 'struct '.length;
    edit.replace(target.uri, new vscode.Range(target.positionAt(response), target.positionAt(response + 'Resp'.length)), 'Renamed');
    edit.insert(target.uri, target.positionAt(types.length - 1), ' void execute() ');
    assert.ok(await vscode.workspace.applyEdit(edit));
    await waitUntil(() => vscode.languages.getDiagnostics(service.uri).some((item) => item.code === 'unresolved-type' && service.getText(item.range) === 'types.Resp'), 'An unsaved include edit did not update the dependent file diagnostics.');
    const conflict = vscode.languages.getDiagnostics(service.uri).find((item) => item.code === 'duplicate-inherited-method-name');
    assert.ok(conflict, 'An unsaved parent service edit did not produce an RPC conflict.');
    assert.equal(service.getText(conflict.range), 'execute');
    const related = conflict.relatedInformation?.[0];
    assert.equal(related?.location.uri.toString(), targetUri.toString());
    assert.equal(target.getText(related.location.range), 'execute');
    await vscode.window.showTextDocument(target);
    await vscode.commands.executeCommand('workbench.action.revertAndCloseActiveEditor');
    await waitUntil(() => vscode.languages.getDiagnostics(service.uri).length === 0, 'The dependent file diagnostic did not clear after reverting the include.');
    const workspaceSymbols = (name) => vscode.commands.executeCommand('vscode.executeWorkspaceSymbolProvider', name);
    assert.ok((await workspaceSymbols('Resp')).some((symbol) => symbol.name === 'Resp'));
    assert.ok((await workspaceSymbols('Api.execute')).some((symbol) => symbol.name === 'execute' && symbol.containerName === 'Api'));
    await writeFile(join(directory, 'watched.thrift'), 'struct WatcherDiscovered {}');
    await waitUntil(async () => (await workspaceSymbols('WatcherDiscovered')).some((symbol) => symbol.name === 'WatcherDiscovered'),
      'VS Code did not refresh the workspace index after a disk file was added.');
    const generatedUri = vscode.Uri.file(join(directory, 'Resp.java'));
    await writeFile(generatedUri.fsPath, 'class Resp {}');
    await vscode.workspace.getConfiguration('moonbitThrift', generatedUri).update('generatedSources.mappings',
      [{ generatedRoot: directory, thriftRoot: directory }], vscode.ConfigurationTarget.Workspace);
    const generated = await vscode.window.showTextDocument(await vscode.workspace.openTextDocument(generatedUri));
    generated.selection = new vscode.Selection(0, 7, 0, 7);
    await vscode.commands.executeCommand('moonbitThrift.goToThriftDefinition');
    assert.equal(vscode.window.activeTextEditor.document.uri.toString(), targetUri.toString());
    assert.ok(vscode.window.activeTextEditor.selection.active.isEqual(new vscode.Position(3, 7)));
    await mkdir(join(directory, 'nested'));
    const movedUri = vscode.Uri.file(join(directory, 'nested', 'definitions.thrift'));
    const move = new vscode.WorkspaceEdit();
    move.renameFile(targetUri, movedUri);
    assert.ok(await vscode.workspace.applyEdit(move));
    assert.equal(service.getText(), source.replace('types.thrift', 'nested/definitions.thrift').replaceAll('types.', 'definitions.'));
    const moved = await vscode.workspace.openTextDocument(movedUri);
    assert.equal(moved.getText(), types.replace('"base.thrift"', '"../base.thrift"'));
    await mkdir(join(directory, 'outer'));
    const folderMove = new vscode.WorkspaceEdit();
    folderMove.renameFile(vscode.Uri.file(join(directory, 'nested')), vscode.Uri.file(join(directory, 'outer', 'deeper')));
    assert.ok(await vscode.workspace.applyEdit(folderMove));
    assert.equal(service.getText(), source.replace('types.thrift', 'outer/deeper/definitions.thrift').replaceAll('types.', 'definitions.'));
    const relocated = await vscode.workspace.openTextDocument(vscode.Uri.file(join(directory, 'outer', 'deeper', 'definitions.thrift')));
    assert.equal(relocated.getText(), types.replace('"base.thrift"', '"../../base.thrift"'));
    await vscode.window.showTextDocument(service);
    let implementationLens;
    await waitUntil(async () => {
      const lenses = await vscode.commands.executeCommand('vscode.executeCodeLensProvider', service.uri, 20);
      implementationLens = lenses?.find((item) => item.command?.title === '1 implementation');
      return !!implementationLens;
    }, 'The service implementation CodeLens did not resolve.');
    await vscode.commands.executeCommand(implementationLens.command.command, ...implementationLens.command.arguments);
    await vscode.commands.executeCommand('closeReferenceSearch');
    await vscode.commands.executeCommand('workbench.action.revertAndCloseActiveEditor');
    console.log(`VS Code ${vscode.version} VSIX smoke test passed: activation, outline, definition, hover, completion, and dependent diagnostics.`);
  } finally {
    await rm(directory, { recursive: true, force: true });
  }
};
