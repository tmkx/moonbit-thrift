import { readdir } from 'node:fs/promises';
import { extname, join } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import type { CancellationToken } from 'vscode-languageserver/node';
import { documentKey } from './navigation';

const ignored = new Set(['.git', '.hg', '.svn', 'node_modules']);

export async function workspaceThriftFiles(
  folders: readonly string[],
  opened: Iterable<string>,
  cancellation: CancellationToken,
): Promise<string[]> {
  const files = new Map<string, string>();
  for (const uri of opened) files.set(documentKey(uri), uri);
  const pending = folders.filter((uri) => uri.startsWith('file:')).map((uri) => fileURLToPath(uri));
  const visited = new Set<string>();
  while (pending.length && !cancellation.isCancellationRequested) {
    const directory = pending.pop()!;
    if (visited.has(directory)) continue;
    visited.add(directory);
    const entries = await readdir(directory, { withFileTypes: true }).catch(() => []);
    for (const entry of entries) {
      const path = join(directory, entry.name);
      if (entry.isDirectory() && !ignored.has(entry.name)) pending.push(path);
      if ((!entry.isFile() && !entry.isSymbolicLink()) || extname(entry.name).toLowerCase() !== '.thrift') continue;
      const uri = pathToFileURL(path).href;
      const key = documentKey(uri);
      if (!files.has(key)) files.set(key, uri);
    }
  }
  return cancellation.isCancellationRequested ? [] : [...files.values()];
}
