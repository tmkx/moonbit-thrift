import { readFile, readdir } from 'node:fs/promises';
import { dirname, join, posix } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import type { CancellationToken, LocationLink, Position } from 'vscode-languageserver/node';
import { TextDocument } from 'vscode-languageserver-textdocument';
import type { CoreSymbol } from '../core';
import { documentRange, type DocumentAnalysis } from '../documents';
import { containingWorkspaceRoot } from '../workspace';
import { GoFile, type GoFunction } from './go';

interface Project { root: string; module: string }
interface Target { file: GoFile; fn: GoFunction }
const httpMethods = new Set(['get', 'post', 'put', 'patch', 'delete', 'head', 'options']);

async function projectFor(uri: string, folders: readonly string[]): Promise<Project | undefined> {
  if (!uri.startsWith('file:')) return;
  const path = fileURLToPath(uri);
  const boundary = containingWorkspaceRoot(path, folders);
  for (let root = dirname(path); ; root = dirname(root)) {
    const text = await readFile(join(root, 'go.mod'), 'utf8').catch(() => undefined);
    if (text !== undefined) {
      const module = text.match(/^module\s+(\S+)/m)?.[1];
      return module && /(?:github\.com\/cloudwego|code\.byted\.org\/middleware)\/hertz\b/.test(text) ? { root, module } : undefined;
    }
    if (root === boundary || root === dirname(root)) return;
  }
}

class HertzProject {
  private readonly files = new Map<string, GoFile | undefined>();
  private readonly packages = new Map<string, GoFile[]>();

  constructor(
    private readonly project: Project,
    private readonly cancellation: CancellationToken,
    private readonly openDocument: (uri: string) => TextDocument | undefined,
  ) {}

  private async load(path: string): Promise<GoFile | undefined> {
    if (this.cancellation.isCancellationRequested) return;
    if (this.files.has(path)) return this.files.get(path);
    const uri = pathToFileURL(path).href;
    const opened = this.openDocument(uri);
    const text = opened?.getText() ?? await readFile(path, 'utf8').catch(() => undefined);
    const file = text === undefined ? undefined : new GoFile(opened ?? TextDocument.create(uri, 'go', 0, text));
    this.files.set(path, file);
    return file;
  }

  private async packageFiles(directory: string): Promise<GoFile[]> {
    const cached = this.packages.get(directory);
    if (cached) return cached;
    const entries = await readdir(directory, { withFileTypes: true }).catch(() => []);
    const files: GoFile[] = [];
    for (const entry of entries) {
      if (this.cancellation.isCancellationRequested) break;
      if (!entry.isFile() || !entry.name.endsWith('.go') || entry.name.endsWith('_test.go')) continue;
      const file = await this.load(join(directory, entry.name));
      if (file) files.push(file);
    }
    this.packages.set(directory, files);
    return files;
  }

  private directory(file: GoFile, importPath?: string): string | undefined {
    if (!importPath) return dirname(fileURLToPath(file.document.uri));
    if (importPath === this.project.module) return this.project.root;
    if (importPath.startsWith(this.project.module + '/')) return join(this.project.root, importPath.slice(this.project.module.length + 1));
  }

  private async functions(directory: string, name: string): Promise<Target[]> {
    return (await this.packageFiles(directory)).flatMap((file) => {
      const fn = file.functions.get(name);
      return fn ? [{ file, fn }] : [];
    });
  }

  async handler(method: CoreSymbol): Promise<Target[]> {
    const handlerPath = method.annotations?.find(({ name }) => name === 'api.handler_path')?.value;
    if (handlerPath != null) {
      const settings = await readFile(join(this.project.root, '.hertztool'), 'utf8').catch(() => '');
      const handlerDir = settings.match(/^handlerDir:\s*"([^"]+)"/m)?.[1] ?? 'biz/handler';
      const targets = await this.functions(join(this.project.root, handlerDir, handlerPath), method.name);
      if (targets.length) return targets;
    }
    const routes = new Set((method.annotations ?? []).flatMap(({ name, value }) =>
      name.startsWith('api.') && httpMethods.has(name.slice(4)) && value != null ? [name.slice(4).toUpperCase() + ' ' + value] : []));
    if (!routes.size) return [];
    const result: Target[] = [];
    const entries = await readdir(this.project.root).catch(() => []);
    for (const name of entries.filter((name) => /^router.*\.go$/.test(name) && !name.endsWith('_test.go'))) {
      const file = await this.load(join(this.project.root, name));
      if (!file) continue;
      for (const fn of file.functions.values()) {
        const root = fn.parameters.find((parameter) => {
          const alias = parameter.slice(1).map(({ text }) => text).join('').match(/^\*(\w+)\.Hertz$/)?.[1];
          return alias && file.imports.get(alias) === 'github.com/cloudwego/hertz/pkg/app/server';
        });
        if (root) await this.routes({ file, fn }, new Map([[root[0].text, '/']]), routes, result, new Set());
      }
    }
    return result;
  }

  // Follow literal Group paths and calls passing RouterGroups. Unknown expressions
  // stay unresolved; no Go execution, type inference, or whole-workspace index.
  private async routes(target: Target, groups: Map<string, string>, wanted: Set<string>, result: Target[], active: Set<GoFunction>): Promise<void> {
    const { file, fn } = target;
    if (active.has(fn) || this.cancellation.isCancellationRequested) return;
    const next = new Set([...active, fn]);
    for (let i = fn.start; i < fn.end && !this.cancellation.isCancellationRequested; i++) {
      const token = file.tokens[i];
      if (file.at(i + 1, ':=') && file.at(i + 3, '.') && file.at(i + 4, 'Group') && file.at(i + 5, '(')) {
        const parent = groups.get(file.tokens[i + 2].text);
        const args = file.arguments(i + 5);
        const path = args[0]?.length === 1 ? args[0][0].value : undefined;
        groups.delete(token.text);
        if (parent !== undefined && path !== undefined) groups.set(token.text, posix.join(parent, path));
      }
      if (file.at(i + 1, '.') && httpMethods.has(file.tokens[i + 2]?.text.toLowerCase()) && file.at(i + 3, '(')) {
        const base = groups.get(token.text);
        const args = file.arguments(i + 3);
        const path = args[0]?.length === 1 ? args[0][0].value : undefined;
        if (base !== undefined && path !== undefined && wanted.has(file.tokens[i + 2].text + ' ' + posix.join(base, path))) {
          const handler = file.reference(args.at(-1));
          const directory = handler && this.directory(file, handler.importPath);
          if (handler && directory) result.push(...await this.functions(directory, handler.name));
        }
        i = file.pairs.get(i + 3) ?? i;
        continue;
      }
      const qualified = file.at(i + 1, '.');
      const open = i + (qualified ? 3 : 1);
      if (!file.at(open, '(')) continue;
      const args = file.arguments(open);
      if (!args.some((arg) => arg.length === 1 && groups.has(arg[0].text))) continue;
      const reference = file.reference(file.tokens.slice(i, open));
      const directory = reference && this.directory(file, reference.importPath);
      if (!directory) continue;
      const callees = await this.functions(directory, reference.name);
      for (const callee of callees) {
        const passed = new Map<string, string>();
        for (let j = 0; j < args.length; j++) {
          const base = args[j].length === 1 ? groups.get(args[j][0].text) : undefined;
          const parameter = callee.fn.parameters[j]?.[0].text;
          if (base !== undefined && parameter) passed.set(parameter, base);
        }
        await this.routes(callee, passed, wanted, result, next);
      }
      i = file.pairs.get(open) ?? i;
    }
  }
}

export function hertzMethodAt(source: DocumentAnalysis, position: Position): CoreSymbol | undefined {
  const offset = source.document.offsetAt(position);
  const method = source.analysis.symbols.filter(({ kind }) => kind === 'service').flatMap(({ children }) => children)
    .find(({ kind, selection }) => kind === 'method' && selection.start <= offset && offset <= selection.end);
  return method?.annotations?.some(({ name, value }) => value != null &&
    (name === 'api.handler_path' || (name.startsWith('api.') && httpMethods.has(name.slice(4))))) ? method : undefined;
}

export async function hertzDefinition(
  source: TextDocument, method: CoreSymbol, folders: readonly string[], cancellation: CancellationToken,
  openDocument: (uri: string) => TextDocument | undefined,
): Promise<LocationLink[]> {
  const project = await projectFor(source.uri, folders);
  if (!project || cancellation.isCancellationRequested) return [];
  const targets = await new HertzProject(project, cancellation, openDocument).handler(method);
  const links = new Map<string, LocationLink>();
  for (const { file, fn } of targets) {
    const selection = documentRange(file.document, fn.name);
    links.set(file.document.uri + ':' + fn.name.start, {
      originSelectionRange: documentRange(source, method.selection), targetUri: file.document.uri,
      targetRange: selection, targetSelectionRange: selection,
    });
  }
  return cancellation.isCancellationRequested ? [] : [...links.values()];
}
