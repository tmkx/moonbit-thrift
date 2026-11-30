import { ErrorCodes, ResponseError, type CancellationToken, type Location, type Position, type Range } from 'vscode-languageserver/node';
import { analyzeDocument, type CoreReference, type CoreSymbol, type Span } from './core';
import { documentKey, type DefinitionProvider, type DocumentAnalysis } from './navigation';
import { workspaceThriftFiles } from './workspace';

type Kind = CoreReference['kind'];
type Target = { scope: Scope; symbol: CoreSymbol; kind: Kind; range: Range };

function kindOf(symbol: CoreSymbol): Kind | undefined {
  if (symbol.kind === 'service') return 'service';
  if (['struct', 'union', 'exception', 'enum', 'typedef'].includes(symbol.kind)) return 'type';
}

function contains(span: Span, offset: number): boolean {
  return span.start < span.end && span.start <= offset && offset <= span.end;
}

function validName(name: string): boolean {
  return /^[A-Za-z_][A-Za-z0-9_]*$/.test(name) && !analyzeDocument(`struct ${name} {}`).diagnostics.length;
}

class Scope {
  readonly symbols = new Map<string, CoreSymbol>();
  readonly includes = new Map<string, Promise<Scope | undefined>>();
  directories?: Promise<string[]>;

  constructor(readonly loaded: DocumentAnalysis) {
    for (const symbol of loaded.analysis.symbols) {
      const kind = kindOf(symbol);
      if (!kind || symbol.name === '<missing>') continue;
      const key = `${kind}:${symbol.name}`;
      if (!this.symbols.has(key)) this.symbols.set(key, symbol);
    }
  }

  get uri(): string { return this.loaded.document.uri; }

  range(span: Span): Range {
    return { start: this.loaded.document.positionAt(span.start), end: this.loaded.document.positionAt(span.end) };
  }
}

export class ReferenceSearch {
  private readonly scopes = new Map<string, Scope>();

  constructor(
    private readonly definitions: DefinitionProvider,
    private readonly directoriesFor: (uri: string) => Promise<string[]>,
    private readonly cancellation: CancellationToken,
  ) {}

  private scopeFor(loaded: DocumentAnalysis): Scope {
    const key = documentKey(loaded.document.uri);
    let scope = this.scopes.get(key);
    if (!scope) this.scopes.set(key, scope = new Scope(loaded));
    return scope;
  }

  private async resolve(scope: Scope, ref: CoreReference): Promise<{ scope: Scope; symbol: CoreSymbol } | undefined> {
    const local = scope.symbols.get(`${ref.kind}:${ref.name}`);
    if (local) return { scope, symbol: local };
    if (!ref.imported) return;
    const { path, name } = ref.imported;
    let pending = scope.includes.get(path);
    if (!pending) {
      scope.directories ??= this.directoriesFor(scope.uri);
      pending = scope.directories.then(async (directories) => {
        const loaded = await this.definitions.resolveInclude(scope.loaded.document, path, directories, this.cancellation);
        return loaded ? this.scopeFor(loaded) : undefined;
      });
      scope.includes.set(path, pending);
    }
    const target = await pending;
    const symbol = target?.symbols.get(`${ref.kind}:${name}`);
    if (target && symbol) return { scope: target, symbol };
  }

  private nameSpan(ref: CoreReference, name: string): Span {
    return { start: ref.span.end - name.length, end: ref.span.end };
  }

  async target(loaded: DocumentAnalysis, position: Position): Promise<Target | undefined> {
    const scope = this.scopeFor(loaded);
    const offset = loaded.document.offsetAt(position);
    for (const symbol of loaded.analysis.symbols) {
      const kind = kindOf(symbol);
      if (kind && contains(symbol.selection, offset)) {
        return { scope, symbol, kind, range: scope.range(symbol.selection) };
      }
    }
    const ref = loaded.analysis.references.find((item) => contains(item.span, offset));
    if (!ref) return;
    const resolved = await this.resolve(scope, ref);
    if (!resolved) return;
    const span = this.nameSpan(ref, resolved.symbol.name);
    return { ...resolved, kind: ref.kind, range: scope.range(span) };
  }

  ensureRename(target: Target, name?: string): void {
    if (!validName(target.symbol.name)) throw new ResponseError(ErrorCodes.InvalidParams, 'Only simple Thrift declaration names can be renamed.');
    if (name !== undefined && !validName(name)) throw new ResponseError(ErrorCodes.InvalidParams, `'${name}' is not a valid Thrift declaration name.`);
    for (const symbol of target.scope.loaded.analysis.symbols) {
      if (symbol === target.symbol || symbol.kind === 'namespace' || symbol.kind === 'include') continue;
      if (symbol.name === target.symbol.name || symbol.name === name) {
        throw new ResponseError(ErrorCodes.InvalidParams, `Declaration '${symbol.name}' is ambiguous or already exists in this file.`);
      }
    }
  }

  async occurrences(target: Target, folders: readonly string[], opened: Iterable<string>, includeDeclaration: boolean, newName?: string): Promise<Location[]> {
    const uris = await workspaceThriftFiles(folders, [...opened, target.scope.uri], this.cancellation);
    const declaration = { uri: target.scope.uri, range: target.scope.range(target.symbol.selection) };
    const result: Location[] = includeDeclaration ? [declaration] : [];
    for (const uri of uris) {
      if (this.cancellation.isCancellationRequested) return [];
      let scope = this.scopes.get(documentKey(uri));
      if (!scope) {
        const loaded = await this.definitions.load(uri);
        if (!loaded) continue;
        scope = this.scopeFor(loaded);
      }
      for (const ref of scope.loaded.analysis.references) {
        if (ref.kind !== target.kind || (ref.name !== target.symbol.name && ref.imported?.name !== target.symbol.name)) continue;
        const resolved = await this.resolve(scope, ref);
        if (!resolved || resolved.scope !== target.scope || resolved.symbol !== target.symbol) continue;
        if (newName !== undefined && ref.name !== target.symbol.name) {
          const renamed = ref.name.slice(0, -target.symbol.name.length) + newName;
          if (scope.symbols.has(`${ref.kind}:${renamed}`)) throw new ResponseError(ErrorCodes.InvalidParams, `Renaming would shadow a reference to '${renamed}'.`);
        }
        result.push({ uri: scope.uri, range: scope.range(this.nameSpan(ref, target.symbol.name)) });
      }
    }
    return this.cancellation.isCancellationRequested ? [] : result;
  }
}
