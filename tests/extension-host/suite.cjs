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

async function hoverText(document, offset) {
  const hovers = await vscode.commands.executeCommand('vscode.executeHoverProvider', document.uri, document.positionAt(offset));
  return (hovers ?? []).flatMap((hover) => hover.contents).map((content) => typeof content === 'string' ? content : content.value).join('\n');
}

exports.run = async () => {
  const extension = vscode.extensions.getExtension('tmkx.moonbit-thrift');
  assert.ok(extension, 'The extension is discovered by VS Code.');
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
  assert.equal(symbols[0].selectionRange.start.line, 1);
  assert.equal(symbols[0].selectionRange.start.character, 7);
  assert.equal(symbols[0].children[0].name, 'name');
  assert.equal(symbols[0].children[1].name, 'namespace');
  await waitUntil(async () => (await hoverText(document, document.getText().indexOf('User'))).includes('中文 😀'), 'Struct documentation did not appear on hover.');
  await waitUntil(async () => (await hoverText(document, document.getText().indexOf('string name') + 7)).includes('Display name.'), 'Field documentation did not appear on hover.');
  await waitUntil(async () => (await hoverText(document, document.getText().indexOf('string namespace') + 7)).includes('Marketplace namespace.'), 'Keyword field documentation did not appear on hover.');

  const fieldOffset = document.getText().indexOf('string namespace') + 'string '.length;
  async function replaceField(previous, name) {
    const edit = new vscode.WorkspaceEdit();
    edit.replace(document.uri, new vscode.Range(document.positionAt(fieldOffset), document.positionAt(fieldOffset + previous.length)), name);
    assert.ok(await vscode.workspace.applyEdit(edit));
  }
  await replaceField('namespace', 'name');
  await waitUntil(() => vscode.languages.getDiagnostics(document.uri).some((item) => item.code === 'duplicate-field-name' && document.getText(item.range) === 'name'), 'The VS Code Problems panel did not highlight the duplicate field name.');
  await replaceField('name', 'namespace');
  await waitUntil(() => vscode.languages.getDiagnostics(document.uri).length === 0, 'The duplicate diagnostic did not clear after renaming the field.');

  const edit = new vscode.WorkspaceEdit();
  const closingLine = document.lineCount - 1;
  edit.delete(document.uri, new vscode.Range(closingLine, 0, closingLine, 1));
  assert.ok(await vscode.workspace.applyEdit(edit));
  await waitUntil(() => vscode.languages.getDiagnostics(document.uri).some((item) => item.source === 'moonbit-thrift' && item.message === "Expected '}'."), 'The VS Code Problems panel did not receive a syntax diagnostic.');

  const fix = new vscode.WorkspaceEdit();
  fix.insert(document.uri, new vscode.Position(closingLine, 0), '}');
  assert.ok(await vscode.workspace.applyEdit(fix));
  await waitUntil(() => vscode.languages.getDiagnostics(document.uri).length === 0, 'The syntax diagnostic did not clear after fixing the document.');
  await vscode.commands.executeCommand('workbench.action.revertAndCloseActiveEditor');

  const directory = await mkdtemp(join(tmpdir(), 'mbt-nav-'));
  try {
    const source = 'include "types.thrift"\nservice Api { types.Resp execute(1: types.Req req) }';
    await writeFile(join(directory, 'service.thrift'), source);
    await writeFile(join(directory, 'types.thrift'), '// 中文 😀\r\nstruct Req {}\r\nstruct Resp {} // Response documentation.');
    const service = await vscode.workspace.openTextDocument(vscode.Uri.file(join(directory, 'service.thrift')));
    await vscode.window.showTextDocument(service);
    const targetUri = vscode.Uri.file(join(directory, 'types.thrift'));
    for (const [needle, shift, line] of [['types.thrift', 0, 0], ['types.Req', 0, 0], ['types.Req', 'types.'.length, 1], ['types.Resp', 'types.'.length, 2]]) {
      let targets;
      await waitUntil(async () => {
        targets = await vscode.commands.executeCommand('vscode.executeDefinitionProvider', service.uri, service.positionAt(source.indexOf(needle) + shift));
        return targets?.length > 0;
      }, `No definition found for ${needle}.`);
      assert.equal((targets[0].targetUri ?? targets[0].uri).toString(), targetUri.toString());
      const selection = targets[0].targetSelectionRange ?? targets[0].range;
      assert.equal(selection.start.line, line);
      assert.equal(selection.start.character, line === 0 ? 0 : 7);
    }
    await waitUntil(async () => (await hoverText(service, source.indexOf('types.Req'))).includes('中文 😀'), 'Imported request documentation did not appear on hover.');
    await waitUntil(async () => (await hoverText(service, source.indexOf('types.Resp'))).includes('Response documentation.'), 'Imported response documentation did not appear on hover.');
    const typeOffset = source.indexOf('types.Req');
    const suggestions = await vscode.commands.executeCommand('vscode.executeCompletionItemProvider', service.uri, service.positionAt(typeOffset + 'types.'.length), '.');
    const request = suggestions?.items.find((item) => (typeof item.label === 'string' ? item.label : item.label.label) === 'types.Req');
    assert.ok(request, 'VS Code did not receive the imported type completion.');
    const replacement = request.range.replacing ?? request.range;
    assert.equal(service.getText(replacement), 'types.Req');
    const target = await vscode.workspace.openTextDocument(targetUri);
    const edit = new vscode.WorkspaceEdit();
    edit.insert(targetUri, new vscode.Position(0, 0), '// unsaved\n');
    assert.ok(await vscode.workspace.applyEdit(edit));
    await waitUntil(async () => {
      const targets = await vscode.commands.executeCommand('vscode.executeDefinitionProvider', service.uri, service.positionAt(source.indexOf('types.Resp') + 'types.'.length));
      return (targets?.[0]?.targetSelectionRange ?? targets?.[0]?.range)?.start.line === 3;
    }, 'Definition navigation did not follow unsaved target changes.');
    const commentStart = target.getText().indexOf('Response documentation.');
    const commentEdit = new vscode.WorkspaceEdit();
    commentEdit.replace(targetUri, new vscode.Range(target.positionAt(commentStart), target.positionAt(commentStart + 'Response documentation.'.length)), 'Unsaved response documentation.');
    assert.ok(await vscode.workspace.applyEdit(commentEdit));
    await waitUntil(async () => (await hoverText(service, source.indexOf('types.Resp'))).includes('Unsaved response documentation.'), 'Hover did not follow unsaved comment changes.');
    const rename = new vscode.WorkspaceEdit();
    const response = target.getText().indexOf('struct Resp') + 'struct '.length;
    rename.replace(target.uri, new vscode.Range(target.positionAt(response), target.positionAt(response + 'Resp'.length)), 'Renamed');
    assert.ok(await vscode.workspace.applyEdit(rename));
    await waitUntil(() => vscode.languages.getDiagnostics(service.uri).some((item) => item.code === 'unresolved-type' && service.getText(item.range) === 'types.Resp'), 'An unsaved include edit did not update the dependent file diagnostics.');
    await vscode.window.showTextDocument(target);
    await vscode.commands.executeCommand('workbench.action.revertAndCloseActiveEditor');
    await waitUntil(() => vscode.languages.getDiagnostics(service.uri).length === 0, 'The dependent file diagnostic did not clear after reverting the include.');
    await vscode.window.showTextDocument(service);
    await vscode.commands.executeCommand('workbench.action.revertAndCloseActiveEditor');
    console.log('Extension host smoke test passed: automatic activation, outline, diagnostics, navigation, and struct documentation hover.');
  } finally {
    await rm(directory, { recursive: true, force: true });
  }
};
