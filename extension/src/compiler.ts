import { execFile } from 'node:child_process';
import { dirname, isAbsolute, resolve } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { DiagnosticSeverity, type Diagnostic } from 'vscode-languageserver/node';
import type { TextDocument } from 'vscode-languageserver-textdocument';

export interface CompilerConfiguration {
  path: string;
  arguments: string[];
  cwd?: string;
  timeout: number;
}

function expand(value: string, file: string, workspace: string): string {
  return value.replaceAll('${file}', file).replaceAll('${workspaceFolder}', workspace);
}

export async function compile(
  document: TextDocument,
  configuration: CompilerConfiguration,
  workspaceFolder: string,
): Promise<Map<string, Diagnostic[]>> {
  if (!document.uri.startsWith('file:')) return new Map();
  const file = fileURLToPath(document.uri);
  const cwd = configuration.cwd ? expand(configuration.cwd, file, workspaceFolder) : dirname(file);
  const executable = expand(configuration.path, file, workspaceFolder);
  const args = configuration.arguments.map((argument) => expand(argument, file, workspaceFolder));
  const output = await new Promise<string>((done, reject) => {
    execFile(executable, args, { cwd, timeout: configuration.timeout, maxBuffer: 4 * 1024 * 1024 }, (error, stdout, stderr) => {
      const text = `${stdout}\n${stderr}`;
      if (error && !text.trim()) reject(error);
      else done(text);
    });
  });
  const diagnostics = new Map<string, Diagnostic[]>();
  for (const line of output.split(/\r?\n/)) {
    const match = line.match(/^(.+?):(\d+)(?::(\d+))?:\s*(?:(error|fatal|warning|note)\s*:\s*)?(.+)$/i);
    if (!match) continue;
    const path = isAbsolute(match[1]) ? match[1] : resolve(cwd, match[1]);
    const uri = pathToFileURL(path).href;
    const row = Math.max(0, Number(match[2]) - 1);
    const column = Math.max(0, Number(match[3] ?? 1) - 1);
    const severity = match[4]?.toLowerCase() === 'warning' || match[4]?.toLowerCase() === 'note'
      ? DiagnosticSeverity.Warning : DiagnosticSeverity.Error;
    let entries = diagnostics.get(uri);
    if (!entries) diagnostics.set(uri, entries = []);
    entries.push({
      range: { start: { line: row, character: column }, end: { line: row, character: column + 1 } },
      message: match[5].trim(), severity, source: 'thrift-compiler', code: 'external-compiler',
    });
  }
  return diagnostics;
}
