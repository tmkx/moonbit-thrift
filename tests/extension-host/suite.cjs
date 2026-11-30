const assert = require('node:assert/strict');
const vscode = require('vscode');
const { mkdtemp, rm, writeFile } = require('node:fs/promises');
const { tmpdir } = require('node:os');
const { join } = require('node:path');

async function waitUntil(check, message) {
  const deadline = Date.now() + 10000;
  while (Date.now() < deadline) {
    if (await check()) return;
    await new Promise((resolve) => setTimeout(resolve, 50));
  }
  throw new Error(message);
}

exports.run = async () => {
  const extension = vscode.extensions.getExtension('tmkx.moonbit-thrift');
  assert.ok(extension, 'The extension is discovered by VS Code.');
  const document = await vscode.workspace.openTextDocument({
    language: 'thrift',
    content: '// 中文 😀\r\nstruct User {\r\n  1: string name\r\n}',
  });
  await vscode.window.showTextDocument(document);
  await waitUntil(() => extension.isActive, 'The extension did not activate automatically for Thrift.');
  let symbols;
  await waitUntil(async () => {
    symbols = await vscode.commands.executeCommand('vscode.executeDocumentSymbolProvider', document.uri);
    return symbols?.[0]?.name === 'User';
  }, 'The VS Code outline did not receive MoonBit symbols.');
  assert.equal(symbols[0].selectionRange.start.line, 1);
  assert.equal(symbols[0].selectionRange.start.character, 7);
  assert.equal(symbols[0].children[0].name, 'name');

  const edit = new vscode.WorkspaceEdit();
  edit.delete(document.uri, new vscode.Range(3, 0, 3, 1));
  assert.ok(await vscode.workspace.applyEdit(edit));
  await waitUntil(() => vscode.languages.getDiagnostics(document.uri).some((item) => item.source === 'moonbit-thrift' && item.message === "Expected '}'."), 'The VS Code Problems panel did not receive a syntax diagnostic.');

  const fix = new vscode.WorkspaceEdit();
  fix.insert(document.uri, new vscode.Position(3, 0), '}');
  assert.ok(await vscode.workspace.applyEdit(fix));
  await waitUntil(() => vscode.languages.getDiagnostics(document.uri).length === 0, 'The syntax diagnostic did not clear after fixing the document.');
  await vscode.commands.executeCommand('workbench.action.revertAndCloseActiveEditor');

  const directory = await mkdtemp(join(tmpdir(), 'mbt-nav-'));
  try {
    const source = 'include "types.thrift"\nservice Api { types.Resp execute(1: types.Req req) }';
    await writeFile(join(directory, 'service.thrift'), source);
    await writeFile(join(directory, 'types.thrift'), '// 中文 😀\r\nstruct Req {}\r\nstruct Resp {}');
    const service = await vscode.workspace.openTextDocument(vscode.Uri.file(join(directory, 'service.thrift')));
    await vscode.window.showTextDocument(service);
    const targetUri = vscode.Uri.file(join(directory, 'types.thrift'));
    for (const [needle, line] of [['types.thrift', 0], ['types.Req', 1], ['types.Resp', 2]]) {
      let targets;
      await waitUntil(async () => {
        targets = await vscode.commands.executeCommand('vscode.executeDefinitionProvider', service.uri, service.positionAt(source.indexOf(needle)));
        return targets?.length > 0;
      }, `No definition found for ${needle}.`);
      assert.equal((targets[0].targetUri ?? targets[0].uri).toString(), targetUri.toString());
      const selection = targets[0].targetSelectionRange ?? targets[0].range;
      assert.equal(selection.start.line, line);
      assert.equal(selection.start.character, line === 0 ? 0 : 7);
    }
    const target = await vscode.workspace.openTextDocument(targetUri);
    const edit = new vscode.WorkspaceEdit();
    edit.insert(targetUri, new vscode.Position(0, 0), '// unsaved\n');
    assert.ok(await vscode.workspace.applyEdit(edit));
    await waitUntil(async () => {
      const targets = await vscode.commands.executeCommand('vscode.executeDefinitionProvider', service.uri, service.positionAt(source.indexOf('types.Resp')));
      return (targets?.[0]?.targetSelectionRange ?? targets?.[0]?.range)?.start.line === 3;
    }, 'Definition navigation did not follow unsaved target changes.');
    await vscode.window.showTextDocument(target);
    await vscode.commands.executeCommand('workbench.action.revertAndCloseActiveEditor');
    await vscode.window.showTextDocument(service);
    await vscode.commands.executeCommand('workbench.action.revertAndCloseActiveEditor');
    console.log('Extension host smoke test passed: automatic activation, outline, diagnostics, include navigation, and req/resp definitions.');
  } finally {
    await rm(directory, { recursive: true, force: true });
  }
};
