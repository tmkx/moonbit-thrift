import { unwatchFile, watchFile, type StatsListener } from 'node:fs';
import { fileURLToPath } from 'node:url';
import type { CancellationToken } from 'vscode-languageserver/node';
import type { CoreDiagnostic, CoreReference, CoreSymbol } from './core';
import { documentKey, type DefinitionProvider, type DocumentAnalysis } from './navigation';

interface Scope extends DocumentAnalysis {
  types: Map<string, CoreSymbol>;
  services: Map<string, CoreSymbol>;
  references: Map<number, CoreReference>;
  includes: Map<string, Promise<Scope | undefined>>;
  directories?: Promise<string[]>;
}

interface ResolvedType {
  scope: Scope;
  symbol: CoreSymbol;
}

export async function validateReferences(
  source: DocumentAnalysis,
  definitions: DefinitionProvider,
  directoriesFor: (uri: string) => Promise<string[]>,
  onCandidate: (uri: string) => void,
  cancellation: CancellationToken,
): Promise<CoreDiagnostic[]> {
  const scopes = new Map<string, Scope>();
  function scopeFor(loaded: DocumentAnalysis): Scope {
    let scope = scopes.get(loaded.document.uri);
    if (scope) return scope;
    scope = {
      ...loaded,
      types: new Map(), services: new Map(),
      references: new Map(loaded.analysis.references.map((reference) => [reference.span.start, reference])),
      includes: new Map(),
    };
    for (const symbol of loaded.analysis.symbols) {
      const index = symbol.kind === 'service' ? scope.services
        : ['struct', 'union', 'exception', 'enum', 'typedef'].includes(symbol.kind) ? scope.types : null;
      if (index && !index.has(symbol.name)) index.set(symbol.name, symbol);
    }
    scopes.set(loaded.document.uri, scope);
    return scope;
  }

  function include(scope: Scope, path: string): Promise<Scope | undefined> {
    let pending = scope.includes.get(path);
    if (!pending) {
      scope.directories ??= directoriesFor(scope.document.uri);
      pending = scope.directories.then(async (directories) => {
        const loaded = await definitions.resolveInclude(scope.document, path, directories, cancellation, onCandidate);
        return loaded ? scopeFor(loaded) : undefined;
      });
      scope.includes.set(path, pending);
    }
    return pending;
  }

  // Null means the name is unknown; undefined means the include itself could not be read.
  async function resolve(scope: Scope, reference: CoreReference): Promise<ResolvedType | null | undefined> {
    const local = reference.kind === 'service' ? scope.services : scope.types;
    const symbol = local.get(reference.name);
    if (symbol) return { scope, symbol };
    if (!reference.imported) return null;
    const target = await include(scope, reference.imported.path);
    if (!target) return undefined;
    const symbols = reference.kind === 'service' ? target.services : target.types;
    const imported = symbols.get(reference.imported.name);
    return imported ? { scope: target, symbol: imported } : null;
  }

  async function isException(scope: Scope, symbol: CoreSymbol): Promise<boolean | undefined> {
    const seen = new Set<CoreSymbol>();
    while (!cancellation.isCancellationRequested) {
      if (!symbol.type_span) return undefined;
      const reference = scope.references.get(symbol.type_span.start);
      if (!reference) return false; // A primitive or container, not a named type.
      const target = await resolve(scope, reference);
      if (!target) return undefined;
      if (target.symbol.kind !== 'typedef') return target.symbol.kind === 'exception';
      if (seen.has(target.symbol)) return undefined;
      seen.add(target.symbol);
      ({ scope, symbol } = target);
    }
  }

  const root = scopeFor(source);
  const diagnostics: CoreDiagnostic[] = [];
  if (source.document.uri.startsWith('file:')) {
    for (const entry of root.analysis.includes) {
      if (cancellation.isCancellationRequested) return [];
      if (entry.path && !await include(root, entry.path)) {
        diagnostics.push({ code: 'unresolved-include', message: `Cannot find include '${entry.path}'.`, span: entry.span });
      }
    }
  }
  for (const reference of root.analysis.references) {
    if (cancellation.isCancellationRequested) return [];
    if (await resolve(root, reference) === null) {
      diagnostics.push({
        code: `unresolved-${reference.kind}`,
        message: `Cannot resolve ${reference.kind} '${reference.name}'.`,
        span: reference.span,
      });
    }
  }
  for (const service of root.analysis.symbols) {
    if (service.kind !== 'service') continue;
    for (const method of service.children) {
      for (const field of method.children) {
        if (cancellation.isCancellationRequested) return [];
        if (field.kind !== 'throw' || !field.type_span || await isException(root, field) !== false) continue;
        diagnostics.push({ code: 'invalid-throws-type', message: `'${field.detail}' is not an exception type.`, span: field.type_span });
      }
    }
  }
  return diagnostics;
}

interface Dependency {
  sources: Set<string>;
  listener: StatsListener;
}

export class IncludeDependencies {
  private readonly bySource = new Map<string, Set<string>>();
  private readonly byTarget = new Map<string, Dependency>();

  constructor(private readonly schedule: (uri: string) => void) {}

  watch(source: string, target: string): void {
    let targets = this.bySource.get(source);
    if (!targets) this.bySource.set(source, targets = new Set());
    if (targets.has(target)) return;
    targets.add(target);
    let dependency = this.byTarget.get(target);
    if (!dependency) {
      const listener: StatsListener = (current, previous) => {
        // A missing file can emit an initial zero-to-zero event; it did not change.
        if (current.nlink || previous.nlink) this.changed(target);
      };
      this.byTarget.set(target, dependency = { sources: new Set(), listener });
      // Watching the actual candidate also covers files outside the workspace and paths not yet created.
      watchFile(fileURLToPath(target), { interval: 750, persistent: false }, listener);
    }
    dependency.sources.add(source);
  }

  keep(source: string, current: ReadonlySet<string>): void {
    const targets = this.bySource.get(source);
    if (!targets) return;
    for (const target of targets) {
      if (current.has(target)) continue;
      targets.delete(target);
      const dependency = this.byTarget.get(target)!;
      dependency.sources.delete(source);
      if (!dependency.sources.size) {
        unwatchFile(fileURLToPath(target), dependency.listener);
        this.byTarget.delete(target);
      }
    }
    if (!targets.size) this.bySource.delete(source);
  }

  changed(uri: string): void {
    if (!uri.startsWith('file:')) return;
    const target = documentKey(uri);
    for (const dependent of this.byTarget.get(target)?.sources ?? []) {
      // Opening, editing, or closing a source already refreshes its own diagnostics.
      if (dependent !== uri) this.schedule(dependent);
    }
  }

  clear(): void {
    for (const source of this.bySource.keys()) this.keep(source, new Set());
  }
}
