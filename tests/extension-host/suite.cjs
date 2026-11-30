const assert = require('node:assert/strict');
const vscode = require('vscode');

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
  await extension.activate();
  assert.ok(extension.isActive);
  const document = await vscode.workspace.openTextDocument({
    language: 'thrift',
    content: '// 中文 😀\r\nstruct User {\r\n  1: string name\r\n}',
  });
  await vscode.window.showTextDocument(document);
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
  console.log('Extension host smoke test passed: activation, outline, edit diagnostics, and recovery.');
  await vscode.commands.executeCommand('workbench.action.revertAndCloseActiveEditor');
};
