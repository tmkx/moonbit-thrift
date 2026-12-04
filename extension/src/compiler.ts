import { execFile, type ExecFileException } from 'node:child_process';
import { stat } from 'node:fs/promises';
import { dirname, resolve } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { DiagnosticSeverity, type CancellationToken, type Diagnostic, type Position } from 'vscode-languageserver/node';
import { documentKey } from './documents';

export interface CompilerConfiguration {
  path: string;
  arguments: string[];
  cwd?: string;
  timeout: number;
  outputFormat: 'auto' | 'text' | 'json';
  outputPattern?: string;
}

function expand(value: string, file: string, workspace: string): string {
  return value.replace(/\$\{(file|workspaceFolder)\}/g, (_, name) => name === 'file' ? file : workspace);
}

function compilerInvocation(uri: string, configuration: CompilerConfiguration, workspaceFolder: string) {
  const file = fileURLToPath(uri);
  return {
    cwd: configuration.cwd ? expand(configuration.cwd, file, workspaceFolder) : dirname(file),
    executable: expand(configuration.path, file, workspaceFolder),
    args: configuration.arguments.map((argument) => expand(argument, file, workspaceFolder)),
  };
}

export function compilerIncludeDirectories(uri: string, configuration: CompilerConfiguration, workspaceFolder: string): string[] {
  const { cwd, args } = compilerInvocation(uri, configuration, workspaceFolder);
  const directories: string[] = [];
  for (let index = 0; index < args.length && args[index] !== '--'; index++) {
    const arg = args[index];
    const path = arg === '-I' || arg === '--include-dir' ? args[++index]
      : arg.startsWith('-I') ? arg.slice(2)
      : arg.startsWith('--include-dir=') ? arg.slice('--include-dir='.length) : undefined;
    if (path) directories.push(resolve(cwd, path));
  }
  return directories;
}

export async function compile(
  uri: string,
  configuration: CompilerConfiguration,
  workspaceFolder: string,
  cancellation?: CancellationToken,
): Promise<{ diagnostics: Map<string, Diagnostic[]>; failed?: string }> {
  const { cwd, executable, args } = compilerInvocation(uri, configuration, workspaceFolder);
  const { streams, error } = await new Promise<{ streams: string[]; error: ExecFileException | null }>((done) => {
    const child = execFile(executable, args, { cwd, timeout: configuration.timeout, maxBuffer: 4 * 1024 * 1024 }, (error, stdout, stderr) => {
      subscription?.dispose();
      done({ streams: [stdout, stderr].filter(Boolean), error });
    });
    const subscription = cancellation?.onCancellationRequested(() => child.kill());
    if (cancellation?.isCancellationRequested) child.kill();
  });
  if (cancellation?.isCancellationRequested) return { diagnostics: new Map() };
  const output = streams.join('\n');
  if (error && (typeof error.code !== 'number' || error.killed)) {
    const reason = error.killed ? `Compiler terminated (${error.signal ?? 'timeout'}).` : error.message;
    throw new Error(output.trim() ? `${reason}\n${output}` : reason);
  }
  const diagnostics = new Map<string, Diagnostic[]>();
  const inputUri = documentKey(uri);
  const diagnosticUri = (file: string): string => documentKey(file.startsWith('file:') ? file : pathToFileURL(resolve(cwd, file)).href);
  const add = (entry: ParsedDiagnostic): void => {
    const uri = diagnosticUri(entry.file);
    const start = { line: Math.max(0, Math.trunc(entry.line ?? 1) - 1), character: Math.max(0, Math.trunc(entry.column ?? 1) - 1) };
    const end = entry.end && (entry.end.line > start.line || (entry.end.line === start.line && entry.end.character >= start.character))
      ? entry.end : { ...start, character: start.character + 1 };
    let entries = diagnostics.get(uri);
    if (!entries) diagnostics.set(uri, entries = []);
    entries.push({
      range: { start, end },
      message: entry.message.trim(), severity: diagnosticSeverity(entry.severity), source: 'thrift-compiler', code: 'external-compiler',
    });
  };
  const json = configuration.outputFormat !== 'text' ? streams.map(parseJsonDiagnostics) : [];
  for (const { entries } of json) for (const entry of entries) add(entry);
  const custom = configuration.outputPattern ? new RegExp(configuration.outputPattern) : undefined;
  const located = (line: string) => line.match(/^(.+?):(\d+)(?::(\d+))?:\s*(?:(error|fatal|warning|warn|note|info)\s*:\s*)?(.+)$/i)
    ?? line.match(/^\[(error|fatal|warning|warn|note|info)\]\s+(.+?):(\d+)(?::(\d+))?\s*:?\s*(.+)$/i);
  const globalFailure = /^\s*(?:\[(?:error|fatal|failure)\b|(?:error|fatal(?: error)?|failure|panic)\s*:)/i;
  const acceptText = configuration.outputFormat !== 'json' || !diagnostics.size;
  const textStreams = configuration.outputFormat === 'text' ? streams : streams.filter((stream) => !isJson(stream));
  const lines = textStreams.join('\n').split(/\r?\n/);
  let unlocatedFailure = json.some(({ unlocatedFailure }) => unlocatedFailure);
  for (let index = 0; index < lines.length; index++) {
    const line = lines[index];
    if (configuration.outputFormat !== 'text' && isJson(line)) continue;
    const groups = custom?.exec(line)?.groups;
    if (groups?.file && groups.message) {
      if (acceptText) add({ file: groups.file, line: number(groups.line), column: number(groups.column), severity: groups.severity, message: groups.message });
      continue;
    }
    const candidates = nativeDiagnostics(line);
    if (candidates.length) {
      if (!acceptText) continue;
      let entry = candidates[0];
      if (candidates.length > 1) {
        // A closing bracket may appear in either the path or the message.
        const input = candidates.find(({ file }) => diagnosticUri(file) === inputUri);
        if (input) entry = input;
        else {
          for (const candidate of candidates) {
            const candidateUri = diagnosticUri(candidate.file);
            if (!URL.canParse(candidateUri)) continue;
            const file = await stat(new URL(candidateUri)).catch(() => undefined);
            if (!file?.isFile()) continue;
            entry = candidate;
            break;
          }
        }
      }
      const header = entry.message;
      const next = lines[index + 1]?.trim();
      const hasBody = (!header || header.startsWith('(last token was ')) && next &&
        !globalFailure.test(next) && !nativeDiagnostics(next).length && !located(next) && !custom?.exec(next)?.groups?.file;
      add({ ...entry, message: hasBody ? next : header || 'Thrift compiler error.' });
      if (hasBody) index++;
      continue;
    }
    if (!acceptText) continue;
    const match = located(line);
    if (!match) {
      unlocatedFailure ||= globalFailure.test(line);
      continue;
    }
    if (match[1] && /^(?:error|fatal|warning|warn|note|info)$/i.test(match[1])) {
      add({ file: match[2], line: number(match[3]), column: number(match[4]), severity: match[1], message: match[5] });
    } else {
      add({ file: match[1], line: number(match[2]), column: number(match[3]), severity: match[4], message: match[5] });
    }
  }
  if (error && (!diagnostics.size || unlocatedFailure)) {
    const status = `Compiler exited with code ${error.code}.`;
    return { diagnostics, failed: output.trim() ? `${status}\n${output}` : status };
  }
  return { diagnostics };
}

function isJson(text: string): boolean {
  if (!/^\s*[[{]/.test(text)) return false;
  try { JSON.parse(text); return true; } catch { return false; }
}

export function mergeCompilerDiagnostics(target: Map<string, Diagnostic[]>, uri: string, entries: readonly Diagnostic[]): void {
  if (!entries.length) return;
  let diagnostics = target.get(uri);
  if (!diagnostics) target.set(uri, diagnostics = []);
  const key = ({ range, severity, message }: Diagnostic) => JSON.stringify([range, severity, message]);
  const seen = new Set(diagnostics.map(key));
  for (const entry of entries) {
    const identity = key(entry);
    if (seen.has(identity)) continue;
    seen.add(identity);
    diagnostics.push(entry);
  }
}

function number(value: unknown): number | undefined {
  const parsed = typeof value === 'number' ? value : typeof value === 'string' && value ? Number(value) : NaN;
  return Number.isFinite(parsed) ? parsed : undefined;
}

interface ParsedDiagnostic { file: string; line?: number; column?: number; end?: Position; severity?: string | number; message: string }

function nativeDiagnostics(line: string): ParsedDiagnostic[] {
  const match = /^\[(error|warning|failure|info|debug):(.+)$/i.exec(line);
  if (!match) return [];
  const [, severity, body] = match;
  const candidates: ParsedDiagnostic[] = [];
  for (const { index, 0: delimiter, 1: row } of body.matchAll(/(?::(\d+))?\]/g)) {
    const tail = body.slice(index + delimiter.length);
    if (!index || (!row && !/^[ \t]+\S/.test(tail))) continue;
    candidates.push({ file: body.slice(0, index), line: number(row), severity, message: tail.trimStart() });
  }
  return candidates;
}

function diagnosticSeverity(value: string | number | undefined): DiagnosticSeverity {
  switch (typeof value === 'string' ? value.toLowerCase() : value) {
    case 2: case 'warning': case 'warn': return DiagnosticSeverity.Warning;
    case 3: case 'information': case 'info': case 'note': return DiagnosticSeverity.Information;
    case 4: case 'hint': case 'debug': return DiagnosticSeverity.Hint;
    default: return DiagnosticSeverity.Error;
  }
}

function parseJsonDiagnostics(output: string): { entries: ParsedDiagnostic[]; unlocatedFailure: boolean } {
  let value: unknown;
  try {
    value = JSON.parse(output.trim());
  } catch {
    const lines = output.split(/\r?\n/).filter(Boolean);
    value = lines.flatMap((line) => {
      try {
        return [JSON.parse(line) as unknown];
      } catch {
        return [];
      }
    });
  }
  const pending: unknown[] = [value];
  const entries: ParsedDiagnostic[] = [];
  let unlocatedFailure = false;
  while (pending.length) {
    const item = pending.shift();
    if (Array.isArray(item)) {
      pending.push(...item);
      continue;
    }
    if (!item || typeof item !== 'object') continue;
    const entry = item as Record<string, unknown>;
    for (const key of ['diagnostics', 'errors', 'messages']) {
      if (Array.isArray(entry[key])) pending.push(entry[key]);
    }
    const location = entry.location && typeof entry.location === 'object' ? entry.location as Record<string, unknown> : undefined;
    const range = entry.range && typeof entry.range === 'object' ? entry.range as Record<string, unknown> : undefined;
    const startValue = entry.start ?? range?.start;
    const start = startValue && typeof startValue === 'object' ? startValue as Record<string, unknown> : undefined;
    const endValue = entry.end ?? range?.end;
    const end = endValue && typeof endValue === 'object' ? endValue as Record<string, unknown> : undefined;
    const endLine = number(end?.line);
    const endCharacter = number(end?.character);
    const file = entry.file ?? entry.path ?? entry.filename ?? entry.uri ?? location?.file ?? location?.path ?? location?.uri;
    const message = entry.message ?? entry.msg ?? entry.text;
    if (typeof message !== 'string') continue;
    if (typeof file !== 'string' || !file) {
      const level = entry.severity ?? entry.level ?? entry.kind;
      unlocatedFailure ||= level === 1 || (typeof level === 'string' && /^(?:error|fatal|failure)$/i.test(level));
      continue;
    }
    const oneBasedLine = number(entry.line ?? location?.line);
    const zeroBasedRow = number(entry.row ?? start?.line);
    const oneBasedColumn = number(entry.column ?? entry.col ?? location?.column);
    const zeroBasedCharacter = number(entry.character ?? start?.character);
    const severity = entry.severity ?? entry.level ?? entry.kind;
    entries.push({
      file,
      line: oneBasedLine ?? (zeroBasedRow === undefined ? undefined : zeroBasedRow + 1),
      column: oneBasedColumn ?? (zeroBasedCharacter === undefined ? undefined : zeroBasedCharacter + 1),
      end: endLine !== undefined && endCharacter !== undefined && Number.isInteger(endLine) && Number.isInteger(endCharacter) &&
        endLine >= 0 && endCharacter >= 0 ? { line: endLine, character: endCharacter } : undefined,
      severity: typeof severity === 'string' || typeof severity === 'number' ? severity : undefined,
      message,
    });
  }
  return { entries, unlocatedFailure };
}
