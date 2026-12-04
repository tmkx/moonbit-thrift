import type { Stats } from 'node:fs';
import { lstat, readlink, stat } from 'node:fs/promises';
import { basename, dirname, isAbsolute, relative, resolve, sep } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import type { CancellationToken, FileRename, TextEdit } from 'vscode-languageserver/node';
import type { Span } from './core';
import { documentKey, documentRange, escapeIncludePath, includeCandidateUris, includeFilePrefix, includePrefix, includePrefixesOverlap, type DocumentAnalysis } from './documents';
import type { ReferenceResolver, ReferenceScope } from './navigation';
import { isThriftFile, workspaceThriftFiles } from './workspace';

type RenamePlan = { edits: Map<string, TextEdit[]> } | { conflict: string };

interface Move {
  old: string;
  next: string;
  directory: boolean;
  info: Stats;
}

type Endpoint = 'old' | 'next';

function pathName(path: string): string {
  return path.slice(Math.max(path.lastIndexOf('/'), path.lastIndexOf('\\')) + 1);
}

function editPrefix({ document, analysis }: DocumentAnalysis, span: Span, previous: string, next: string): TextEdit[] | undefined {
  const text = document.getText();
  const whole = { range: documentRange(document, span), newText: next };
  if (text.slice(span.start, span.end) === previous) return [whole];

  const segments: { name: string; span: Span }[] = [];
  let offset = span.start;
  function collect(end: number): void {
    for (const match of text.slice(offset, end).matchAll(/[A-Za-z_]\w*/g)) {
      const start = offset + match.index;
      segments.push({ name: match[0], span: { start, end: start + match[0].length } });
    }
  }
  for (const { span: comment } of analysis.comments) {
    if (comment.end <= offset) continue;
    if (comment.start >= span.end) break;
    collect(comment.start);
    offset = comment.end;
  }
  collect(span.end);
  if (segments.map(({ name }) => name).join('.') !== previous) return;
  const replacements = next.split('.');
  // Replacing the whole prefix is safe only when there are no comments to preserve.
  if (segments.length !== replacements.length) return offset === span.start ? [whole] : undefined;
  return segments.flatMap(({ name, span }, index) => name === replacements[index] ? [] : [{
    range: documentRange(document, span), newText: replacements[index],
  }]);
}

function insideWorkspace(path: string, folders: readonly string[]): boolean {
  return folders.some((uri) => {
    if (!uri.startsWith('file:')) return false;
    const inner = relative(fileURLToPath(uri), path);
    return inner !== '..' && !inner.startsWith(`..${sep}`) && !isAbsolute(inner);
  });
}

function covers(move: Move, side: Endpoint, uri: string): boolean {
  return uri === move[side] || (move.directory && uri.startsWith(`${move[side]}/`));
}

async function collectMoves(files: FileRename[], folders: readonly string[], cancellation: CancellationToken): Promise<Move[] | { conflict: string }> {
  const moves: Move[] = [];
  for (const { oldUri, newUri } of files) {
    if (cancellation.isCancellationRequested) return [];
    if (!oldUri.startsWith('file:') || !newUri.startsWith('file:')) continue;
    const oldPath = resolve(fileURLToPath(oldUri));
    const newPath = resolve(fileURLToPath(newUri));
    const old = documentKey(pathToFileURL(oldPath).href);
    const next = documentKey(pathToFileURL(newPath).href);
    const oldInside = insideWorkspace(oldPath, folders);
    const newInside = insideWorkspace(newPath, folders);
    if (old === next || (!oldInside && !newInside)) continue;
    if (!oldInside || !newInside) {
      if (files.length > 1) return { conflict: 'the batch includes a move outside the workspace' };
      continue;
    }
    const info = await lstat(oldPath).catch(() => undefined);
    if (!info) {
      if (files.length > 1) return { conflict: `the source '${basename(oldPath)}' no longer exists` };
      continue;
    }
    const target = info.isSymbolicLink() ? await stat(oldPath).catch(() => undefined) : info;
    const directory = target?.isDirectory() === true;
    if (!directory) {
      if (!target?.isFile()) continue;
      if (isThriftFile(oldPath) && !isThriftFile(newPath)) {
        if (files.length > 1) return { conflict: `'${basename(newPath)}' does not retain the .thrift extension` };
        continue;
      }
    }
    if (!moves.some((move) => move.old === old && move.next === next)) moves.push({ old, next, directory, info });
  }

  // Some clients report children as well as the directory that already moves them.
  const distinct = moves.filter((move) => !moves.some((parent) => parent !== move && parent.directory &&
    move.old.startsWith(`${parent.old}/`) && move.next === parent.next + move.old.slice(parent.old.length)));
  for (const [i, move] of distinct.entries()) {
    if (cancellation.isCancellationRequested) return [];
    const destination = fileURLToPath(move.next);
    const name = basename(destination);
    if (covers(move, 'old', move.next) || covers(move, 'next', move.old) || distinct.slice(0, i).some((other) =>
      covers(other, 'old', move.old) || covers(move, 'old', other.old) ||
      covers(other, 'next', move.next) || covers(move, 'next', other.next))) {
      return { conflict: `the move to '${name}' overlaps another source or destination` };
    }
    if (!move.directory && isThriftFile(fileURLToPath(move.old)) &&
        basename(fileURLToPath(move.old)) !== name && !includePrefix.test(includeFilePrefix(name))) {
      return { conflict: `'${includeFilePrefix(name)}' is not a valid Thrift include prefix` };
    }
    const existing = await lstat(destination).catch(() => undefined);
    if (existing && (existing.dev !== move.info.dev || existing.ino !== move.info.ino) &&
      !distinct.some((other) => covers(other, 'old', move.next))) {
      return { conflict: `the destination '${name}' already exists` };
    }
  }
  return distinct;
}

export async function planFileRename(
  files: FileRename[],
  folders: readonly string[],
  opened: Iterable<string>,
  resolver: ReferenceResolver,
  cancellation: CancellationToken,
): Promise<RenamePlan | undefined> {
  const collected = await collectMoves(files, folders, cancellation);
  if (!Array.isArray(collected)) return collected;
  if (!collected.length || cancellation.isCancellationRequested) return;
  const moves = collected;

  function translate(uri: string, from: Endpoint): string | undefined {
    const move = moves.find((entry) => covers(entry, from, uri));
    return move && move[from === 'old' ? 'next' : 'old'] + uri.slice(move[from].length);
  }

  const directoryLinks: { move: Move; target: string }[] = [];
  for (const move of moves) {
    if (!move.directory || !move.info.isSymbolicLink()) continue;
    if (cancellation.isCancellationRequested) return;
    const oldPath = fileURLToPath(move.old);
    const nextPath = fileURLToPath(move.next);
    const link = await readlink(oldPath).catch(() => undefined);
    if (!link) return { conflict: `cannot read the directory symlink '${oldPath}'` };
    const target = (path: string) => documentKey(pathToFileURL(resolve(dirname(path), link)).href);
    const oldTarget = target(oldPath);
    const nextTarget = target(nextPath);
    if (nextTarget !== (translate(oldTarget, 'old') ?? oldTarget)) {
      return { conflict: `moving the directory symlink '${oldPath}' would change its target` };
    }
    directoryLinks.push({ move, target: nextTarget });
  }

  const physicalMoves = await Promise.all(moves.filter((move) => !move.info.isSymbolicLink())
    .map(async (move) => ({ ...move, old: await resolver.physicalKey(move.old) })));
  async function physicalMove(uri: string): Promise<{ old: string; next: string } | undefined> {
    if (!physicalMoves.length) return;
    const old = await resolver.physicalKey(uri);
    const move = physicalMoves.find((entry) => covers(entry, 'old', old));
    if (move) return { old, next: move.next + old.slice(move.old.length) };
  }

  // Look through the final layout without touching either the files or the editor buffers.
  async function afterRename(uri: string, path: string, directories: readonly string[]): Promise<string | undefined> {
    for (const candidate of includeCandidateUris(uri, path, directories)) {
      if (cancellation.isCancellationRequested) return;
      const original = translate(candidate, 'next');
      if (!original && translate(candidate, 'old')) continue;
      const previous = original ?? candidate;
      const moved = await physicalMove(previous);
      const directoryLink = directoryLinks.find(({ move }) => covers(move, 'next', candidate));
      const throughLink = directoryLink && directoryLink.target + candidate.slice(directoryLink.move.next.length);
      if (moved && candidate !== moved.next && throughLink !== moved.next) {
        // A retained symlink still points at the old location. A symlink that
        // moves with its relative target can stay in use.
        const link = original && await readlink(fileURLToPath(original)).catch(() => undefined);
        if (!link || isAbsolute(link) ||
            documentKey(pathToFileURL(resolve(dirname(fileURLToPath(throughLink ?? candidate)), link)).href) !== moved.next) continue;
      } else if (!directoryLink && original && dirname(fileURLToPath(original)) !== dirname(fileURLToPath(candidate))) {
        const link = await readlink(fileURLToPath(original)).catch(() => undefined);
        if (link && !isAbsolute(link) && resolve(dirname(fileURLToPath(original)), link) !==
            resolve(dirname(fileURLToPath(candidate)), link)) continue;
      }
      if (await resolver.load(previous)) return candidate;
    }
  }

  const movedDirectories = moves.filter((move) => move.directory).map((move) => move.old);
  const movedFiles = await workspaceThriftFiles(movedDirectories,
    moves.filter((move) => !move.directory && isThriftFile(fileURLToPath(move.old))).map((move) => move.old), cancellation, true);
  if (cancellation.isCancellationRequested) return;
  const plans = new Map<string, { uri: string; scope: ReferenceScope; changes: TextEdit[] }>();
  const roots = await workspaceThriftFiles(folders, [...opened, ...movedFiles], cancellation, true);
  for (const uri of await resolver.reachableUris(roots)) {
    if (cancellation.isCancellationRequested) return;
    if (!uri.startsWith('file:')) continue;
    const scope = await resolver.load(uri);
    if (!scope) continue;
    const { document, analysis } = scope;
    const movedSource = translate(documentKey(document.uri), 'old');
    // The move's original path owns edits to the moved file itself.
    if (!movedSource && await physicalMove(document.uri)) continue;
    const sourceUri = movedSource ?? document.uri;
    let directories: Promise<readonly string[]> | undefined;
    const resolveAfter = async (path: string): Promise<string | undefined> => {
      directories ??= resolver.includePathsFor(scope, sourceUri);
      return afterRename(sourceUri, path, await directories);
    };
    const updated = new Map<string, { path: string; prefix: string; target: string }>();
    const prefixChanges = new Map<string, { old: string; next: string }>();
    const changes: TextEdit[] = [];
    const cppIncludes = new Set(analysis.cpp_includes);
    for (const include of [...analysis.includes, ...cppIncludes]) {
      if (cancellation.isCancellationRequested) return;
      const name = pathName(include.path);
      if (!movedSource) {
        const candidates = includeCandidateUris(document.uri, include.path, await resolver.includePathsFor(scope));
        let affected = false;
        for (const candidate of candidates) {
          if (translate(candidate, 'old') || translate(candidate, 'next') || await physicalMove(candidate)) {
            affected = true;
            break;
          }
        }
        if (!affected) continue;
      }
      const current = await resolver.include(scope, include.path);
      if (!current) continue;
      const destination = documentKey(current.document.uri);
      let movedTarget = translate(destination, 'old');
      const alias = !movedTarget && await physicalMove(destination);
      if (alias && await resolveAfter(include.path) !== destination) {
        const original = translate(alias.next, 'next');
        const canonical = original && await resolver.load(original);
        if (!canonical || (!cppIncludes.has(include) && !await resolver.sameScope(current, canonical))) {
          return { conflict: "moving the target of '" + include.path + "' would change its relative include context in '" + document.uri + "'" };
        }
        movedTarget = alias.next;
      }
      if (!movedSource && !movedTarget) {
        if (await resolveAfter(include.path) !== destination) {
          return { conflict: `'${include.path}' would resolve to a different file in '${document.uri}'` };
        }
        continue;
      }
      const expected = movedTarget ?? destination;
      const target = fileURLToPath(expected);
      let path = movedTarget ? include.path.slice(0, include.path.length - name.length) + basename(target) : include.path;
      if (await resolveAfter(path) !== expected) {
        path = (isAbsolute(include.path.replaceAll('\\', sep)) ? target : relative(dirname(fileURLToPath(sourceUri)), target)).split(sep).join('/');
        if (await resolveAfter(path) !== expected) return { conflict: `the new path cannot be resolved in '${document.uri}'` };
      }
      if (path === include.path) continue;
      const quote = document.getText()[include.span.start - 1];
      changes.push({ range: documentRange(document, include.span), newText: escapeIncludePath(path, quote) });
      if (cppIncludes.has(include)) continue;
      const prefix = includeFilePrefix(path);
      updated.set(include.path, { path, prefix, target: expected });
      if (prefix !== include.prefix) prefixChanges.set(include.path, { old: include.prefix, next: prefix });
    }
    for (const [original, { next }] of prefixChanges) {
      const changed = updated.get(original)!;
      for (const entry of analysis.includes) {
        const rewrite = updated.get(entry.path);
        const final = rewrite ?? entry;
        if (final.path === changed.path || !includePrefixesOverlap(final.prefix, next)) continue;
        if ((rewrite?.target ?? await resolveAfter(final.path)) !== changed.target) {
          return { conflict: `include prefix '${next}' conflicts with another include in '${document.uri}'` };
        }
      }
    }
    for (const ref of analysis.references) {
      if (cancellation.isCancellationRequested) return;
      const imported = ref.imported;
      const prefix = imported && prefixChanges.get(imported.path);
      if (!imported || !prefix) continue;
      const current = await resolver.resolve(scope, ref);
      if (typeof current === 'string' ? current !== 'unresolved' : current.span !== imported.name_span) continue;
      const qualified = `${prefix.next}.${imported.name}`;
      if (scope.find(ref.kind, qualified)) return { conflict: `'${qualified}' already names a local declaration in '${document.uri}'` };
      const replacements = editPrefix(scope, imported.prefix_span, prefix.old, prefix.next);
      if (!replacements) return { conflict: `a qualified prefix in '${document.uri}' cannot be safely updated without changing its comments` };
      changes.push(...replacements);
    }
    const physical = await resolver.physicalKey(document.uri);
    const editorUri = resolver.editorDocument(document).uri;
    if (changes.length && editorUri !== document.uri) {
      const editor = await resolver.load(editorUri);
      if (movedSource || !editor || !await resolver.sameScope(scope, editor)) {
        return { conflict: "the open symlink view '" + editorUri + "' needs different edits before moving '" + document.uri + "'" };
      }
    }
    const previous = plans.get(physical);
    if (previous && (changes.length || previous.changes.length) &&
        (JSON.stringify(previous.changes) !== JSON.stringify(changes) || !await resolver.sameScope(previous.scope, scope))) {
      return { conflict: "'" + document.uri + "' needs different edits through its symlink paths" };
    }
    if (!previous || editorUri !== document.uri || resolver.isOpen(scope)) plans.set(physical, { uri: editorUri, scope, changes });
  }
  return cancellation.isCancellationRequested ? undefined : {
    edits: new Map([...plans.values()].filter(({ changes }) => changes.length).map(({ uri, changes }) => [uri, changes])),
  };
}
