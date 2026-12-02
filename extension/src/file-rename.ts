import { stat } from 'node:fs/promises';
import { basename, dirname, isAbsolute, relative, sep } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import type { CancellationToken, FileRename, TextEdit } from 'vscode-languageserver/node';
import { documentKey, documentRange, escapeIncludePath, includeCandidateUris, includePrefix } from './documents';
import type { ReferenceResolver } from './navigation';
import { workspaceThriftFiles } from './workspace';

type RenamePlan = { edits: Map<string, TextEdit[]> } | { conflict: string };

function pathName(path: string): string {
  return path.slice(Math.max(path.lastIndexOf('/'), path.lastIndexOf('\\')) + 1);
}

function insideWorkspace(path: string, folders: readonly string[]): boolean {
  return folders.some((uri) => {
    if (!uri.startsWith('file:')) return false;
    const inner = relative(fileURLToPath(uri), path);
    return inner !== '..' && !inner.startsWith(`..${sep}`) && !isAbsolute(inner);
  });
}

export async function planFileRename(
  files: FileRename[],
  folders: readonly string[],
  opened: Iterable<string>,
  resolver: ReferenceResolver,
  cancellation: CancellationToken,
): Promise<RenamePlan | undefined> {
  if (files.length !== 1 || cancellation.isCancellationRequested) return;
  const { oldUri, newUri } = files[0];
  if (!oldUri.startsWith('file:') || !newUri.startsWith('file:')) return;
  const oldPath = fileURLToPath(oldUri);
  const newPath = fileURLToPath(newUri);
  const oldKey = documentKey(oldUri);
  const newKey = documentKey(newUri);
  const oldName = basename(oldPath);
  const newName = basename(newPath);
  if (!oldName.endsWith('.thrift') || !newName.endsWith('.thrift') || oldKey === newKey ||
      !insideWorkspace(oldPath, folders) || !insideWorkspace(newPath, folders)) return;
  const moving = documentKey(pathToFileURL(dirname(oldPath)).href) !== documentKey(pathToFileURL(dirname(newPath)).href);
  const renaming = oldName !== newName;
  const oldFile = await stat(oldPath).catch(() => undefined);
  if (!oldFile?.isFile()) return;
  const newFile = await stat(newPath).catch(() => undefined);
  if (newFile && (newFile.dev !== oldFile.dev || newFile.ino !== oldFile.ino)) return { conflict: `the destination '${newName}' already exists` };
  const alias = basename(newPath, '.thrift');
  if (renaming && !includePrefix.test(alias)) return { conflict: `'${alias}' is not a valid Thrift include prefix` };

  // Resolve prospective paths with the original search order, replacing the old
  // file with the new one without touching either file on disk.
  async function afterRename(uri: string, path: string, directories: readonly string[]): Promise<string | undefined> {
    for (const candidate of includeCandidateUris(uri, path, directories)) {
      if (cancellation.isCancellationRequested) return;
      if (candidate === newKey) return newKey;
      if (candidate !== oldKey && await resolver.load(candidate)) return candidate;
    }
  }

  const edits = new Map<string, TextEdit[]>();
  for (const uri of await workspaceThriftFiles(folders, [...opened, oldUri], cancellation)) {
    if (cancellation.isCancellationRequested) return;
    if (!uri.startsWith('file:')) continue;
    const scope = await resolver.load(uri);
    if (!scope) continue;
    const { document, analysis } = scope;
    const moved = moving && documentKey(document.uri) === oldKey;
    const sourceUri = moved ? newUri : document.uri;
    let directories: Promise<readonly string[]> | undefined;
    const resolveAfter = async (path: string): Promise<string | undefined> => {
      directories ??= resolver.includePathsFor(scope, sourceUri);
      return afterRename(sourceUri, path, await directories);
    };
    const paths = new Set<string>();
    const changes: TextEdit[] = [];
    for (const include of analysis.includes) {
      if (cancellation.isCancellationRequested) return;
      const name = pathName(include.path);
      if (!moved && name !== oldName && name !== newName) continue;
      const current = await resolver.include(scope, include.path);
      const destination = current && documentKey(current.document.uri);
      if (destination && (destination === oldKey || moved)) {
        const expected = destination === oldKey ? newKey : destination;
        let path = destination === oldKey ? include.path.slice(0, include.path.length - name.length) + newName : include.path;
        if (await resolveAfter(path) !== expected) {
          const target = fileURLToPath(expected);
          path = (isAbsolute(include.path.replaceAll('\\', sep)) ? target : relative(dirname(fileURLToPath(sourceUri)), target)).split(sep).join('/');
          if (await resolveAfter(path) !== expected) return { conflict: `the new path cannot be resolved in '${document.uri}'` };
        }
        if (path !== include.path) {
          const quote = document.getText()[include.span.start - 1];
          changes.push({ range: documentRange(document, include.span), newText: escapeIncludePath(path, quote) });
        }
        if (renaming && destination === oldKey) paths.add(include.path);
      } else if (name === newName && destination && await resolveAfter(include.path) === newKey) {
        return { conflict: `'${include.path}' would resolve to a different file in '${document.uri}'` };
      }
    }
    if (paths.size && analysis.includes.some((entry) => !paths.has(entry.path) &&
      (entry.prefix === alias || entry.prefix.startsWith(`${alias}.`) || alias.startsWith(`${entry.prefix}.`)))) {
      return { conflict: `include prefix '${alias}' conflicts with another include in '${document.uri}'` };
    }
    for (const ref of analysis.references) {
      if (cancellation.isCancellationRequested) return;
      const imported = ref.imported;
      if (!imported || !paths.has(imported.path)) continue;
      const current = await resolver.resolve(scope, ref);
      if (typeof current === 'string' ? current !== 'unresolved' : current.span !== imported.name_span) continue;
      const qualified = `${alias}.${imported.name}`;
      if (scope.find(ref.kind, qualified)) return { conflict: `'${qualified}' already names a local declaration in '${document.uri}'` };
      const range = documentRange(document, imported.prefix_span);
      if (document.getText(range) !== basename(oldPath, '.thrift')) {
        return { conflict: `a qualified prefix in '${document.uri}' contains whitespace or comments` };
      }
      changes.push({ range, newText: alias });
    }
    if (changes.length) edits.set(document.uri, changes);
  }
  return cancellation.isCancellationRequested ? undefined : { edits };
}
