import type { Stats } from 'node:fs';
import { lstat, stat } from 'node:fs/promises';
import { basename, dirname, isAbsolute, relative, resolve, sep } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import type { CancellationToken, FileRename, TextEdit } from 'vscode-languageserver/node';
import type { Span } from './core';
import { documentKey, documentRange, escapeIncludePath, includeCandidateUris, includePrefix, includePrefixesOverlap, type DocumentAnalysis } from './documents';
import type { ReferenceResolver } from './navigation';
import { workspaceThriftFiles } from './workspace';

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

function prefixFor(path: string): string {
  const name = pathName(path);
  return name.endsWith('.thrift') ? name.slice(0, -'.thrift'.length) : name;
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
    const directory = info.isDirectory();
    if (!directory) {
      if (!oldPath.endsWith('.thrift') ||
          !(info.isFile() || (info.isSymbolicLink() && (await stat(oldPath).catch(() => undefined))?.isFile()))) continue;
      if (!newPath.endsWith('.thrift')) {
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
    if (!move.directory && basename(fileURLToPath(move.old)) !== name && !includePrefix.test(prefixFor(name))) {
      return { conflict: `'${prefixFor(name)}' is not a valid Thrift include prefix` };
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

  // Look through the final layout without touching either the files or the editor buffers.
  async function afterRename(uri: string, path: string, directories: readonly string[]): Promise<string | undefined> {
    for (const candidate of includeCandidateUris(uri, path, directories)) {
      if (cancellation.isCancellationRequested) return;
      const original = translate(candidate, 'next');
      if (original ? await resolver.load(original) : !translate(candidate, 'old') && await resolver.load(candidate)) return candidate;
    }
  }

  const movedDirectories = moves.filter((move) => move.directory).map((move) => move.old);
  const movedFiles = await workspaceThriftFiles(movedDirectories, moves.filter((move) => !move.directory).map((move) => move.old), cancellation);
  if (!movedFiles.length || cancellation.isCancellationRequested) return;
  const names = new Set(moves.flatMap((move) => [basename(fileURLToPath(move.old)), basename(fileURLToPath(move.next))]));
  const edits = new Map<string, TextEdit[]>();
  for (const uri of await workspaceThriftFiles(folders, [...opened, ...movedFiles], cancellation)) {
    if (cancellation.isCancellationRequested) return;
    if (!uri.startsWith('file:')) continue;
    const scope = await resolver.load(uri);
    if (!scope) continue;
    const { document, analysis } = scope;
    const movedSource = translate(documentKey(document.uri), 'old');
    const sourceUri = movedSource ?? document.uri;
    let directories: Promise<readonly string[]> | undefined;
    const resolveAfter = async (path: string): Promise<string | undefined> => {
      directories ??= resolver.includePathsFor(scope, sourceUri);
      return afterRename(sourceUri, path, await directories);
    };
    const updated = new Map<string, { path: string; prefix: string; target: string }>();
    const prefixChanges = new Map<string, { old: string; next: string }>();
    const changes: TextEdit[] = [];
    for (const include of analysis.includes) {
      if (cancellation.isCancellationRequested) return;
      const name = pathName(include.path);
      if (!movedSource) {
        if (!movedDirectories.length && !names.has(name)) continue;
        const candidates = includeCandidateUris(document.uri, include.path, await resolver.includePathsFor(scope));
        if (!candidates.some((candidate) => translate(candidate, 'old') || translate(candidate, 'next'))) continue;
      }
      const current = await resolver.include(scope, include.path);
      if (!current) continue;
      const destination = documentKey(current.document.uri);
      const movedTarget = translate(destination, 'old');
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
      const prefix = prefixFor(path);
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
    if (changes.length) edits.set(document.uri, changes);
  }
  return cancellation.isCancellationRequested ? undefined : { edits };
}
