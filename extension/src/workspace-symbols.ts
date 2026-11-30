import { stat } from 'node:fs/promises';
import { fileURLToPath } from 'node:url';
import { SymbolKind, type CancellationToken, type SymbolInformation } from 'vscode-languageserver/node';
import type { CoreSymbol } from './core';
import { documentKey, type DefinitionProvider, type DocumentAnalysis } from './navigation';
import { workspaceThriftFiles } from './workspace';

const kinds: Partial<Record<CoreSymbol['kind'], SymbolKind>> = {
  typedef: SymbolKind.TypeParameter,
  const: SymbolKind.Constant,
  enum: SymbolKind.Enum,
  struct: SymbolKind.Struct,
  union: SymbolKind.Struct,
  exception: SymbolKind.Class,
  service: SymbolKind.Interface,
};

function indexing({ document, analysis }: DocumentAnalysis): SymbolInformation[] {
  return analysis.symbols.flatMap((symbol) => {
    const kind = kinds[symbol.kind];
    if (kind === undefined || symbol.name === '<missing>') return [];
    const start = document.positionAt(symbol.selection.start);
    const end = document.positionAt(symbol.selection.end);
    return [{ name: symbol.name, kind, location: { uri: document.uri, range: { start, end } } }];
  });
}

function matches(name: string, query: string): boolean {
  let start = 0;
  for (const char of query) {
    const offset = name.indexOf(char, start);
    if (offset === -1) return false;
    start = offset + 1;
  }
  return true;
}

export class WorkspaceSymbols {
  private readonly index = new Map<string, { stamp: string; symbols: SymbolInformation[] }>();

  async find(
    query: string,
    folders: readonly string[],
    opened: Iterable<string>,
    definitions: DefinitionProvider,
    cancellation: CancellationToken,
  ): Promise<SymbolInformation[]> {
    const open = new Set([...opened].map(documentKey));
    const files = await workspaceThriftFiles(folders, open, cancellation);
    const found = new Set(files.map(documentKey));
    const result: SymbolInformation[] = [];
    const needle = query.trim().toLowerCase();
    for (const uri of files) {
      if (cancellation.isCancellationRequested) return [];
      const key = documentKey(uri);
      let symbols: SymbolInformation[];
      if (open.has(key)) {
        const loaded = await definitions.load(uri);
        symbols = loaded ? indexing(loaded) : [];
      } else {
        const info = await stat(fileURLToPath(uri)).catch(() => null);
        if (!info?.isFile()) continue;
        const stamp = `${info.ino}:${info.size}:${info.mtimeMs}:${info.ctimeMs}`;
        const cached = this.index.get(key);
        if (cached?.stamp === stamp) {
          symbols = cached.symbols;
        } else {
          const loaded = await definitions.load(uri);
          if (!loaded || cancellation.isCancellationRequested) continue;
          symbols = indexing(loaded);
          this.index.set(key, { stamp, symbols });
        }
      }
      result.push(...symbols.filter((symbol) => matches(symbol.name.toLowerCase(), needle)));
    }
    if (cancellation.isCancellationRequested) return [];
    for (const uri of this.index.keys()) if (!found.has(uri)) this.index.delete(uri);
    return result.sort((a, b) => a.name.localeCompare(b.name) || a.location.uri.localeCompare(b.location.uri));
  }

  clear(): void {
    this.index.clear();
  }
}
