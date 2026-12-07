import { readdir, realpath, stat } from 'node:fs/promises';
import { extname, join, sep } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import type { CancellationToken } from 'vscode-languageserver/node';
import { documentKey, workspaceRoot } from './documents';

const ignored = new Set(['.git', '.hg', '.svn', 'node_modules']);

export function isThriftFile(path: string): boolean {
  return extname(path).toLowerCase() === '.thrift';
}

export function isWorkspacePath(path: string, folders: readonly string[]): boolean {
  return containingWorkspaceRoot(path, folders) !== undefined;
}

export function containingWorkspaceRoot(path: string, folders: readonly string[]): string | undefined {
  return workspaceRoot(path, folders, (local) => !local.split(sep).some((part) => ignored.has(part)));
}

export async function referenceFiles(
  folders: readonly string[], opened: Iterable<string>, cancellation: CancellationToken, indexed?: readonly string[],
): Promise<string[]> {
  if (!indexed) return workspaceThriftFiles(folders, opened, cancellation, true);
  if (cancellation.isCancellationRequested) return [];
  return [...new Map([...opened, ...indexed].map((uri) => [documentKey(uri), uri])).values()];
}

export async function workspaceThriftFiles(
  folders: readonly string[],
  opened: Iterable<string>,
  cancellation: CancellationToken,
  aliasViews = false,
): Promise<string[]> {
  const files = new Map<string, string>();
  for (const uri of opened) files.set(documentKey(uri), uri);
  const pending = folders.filter((uri) => uri.startsWith('file:'))
    .map((uri) => ({ directory: fileURLToPath(uri), ancestors: new Set<string>() }));
  const visited = new Set<string>();
  while (pending.length && !cancellation.isCancellationRequested) {
    const { directory, ancestors } = pending.pop()!;
    const identity = await realpath(directory).catch(() => undefined);
    const key = aliasViews ? directory : identity;
    if (!identity || !key || visited.has(key) || ancestors.has(identity)) continue;
    visited.add(key);
    const nextAncestors = aliasViews ? new Set([...ancestors, identity]) : ancestors;
    const entries = await readdir(directory, { withFileTypes: true }).catch(() => []);
    for (const entry of entries) {
      const path = join(directory, entry.name);
      const target = entry.isSymbolicLink() ? await stat(path).catch(() => undefined) : entry;
      if (target?.isDirectory() && !ignored.has(entry.name)) pending.push({ directory: path, ancestors: nextAncestors });
      if (!target?.isFile() || !isThriftFile(entry.name)) continue;
      const uri = pathToFileURL(path).href;
      const key = documentKey(uri);
      if (!files.has(key)) files.set(key, uri);
    }
  }
  return cancellation.isCancellationRequested ? [] : [...files.values()];
}
