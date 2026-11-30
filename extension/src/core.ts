import { analyze } from '../../.build/thrift-core.mjs';

export interface Span {
  start: number;
  end: number;
}

export type SymbolKind =
  | 'include' | 'namespace' | 'typedef' | 'const' | 'enum' | 'enum-member'
  | 'struct' | 'union' | 'exception' | 'service' | 'method' | 'field'
  | 'parameter' | 'throw';

export interface CoreDiagnostic {
  code: string;
  message: string;
  span: Span;
}

export interface CoreSymbol {
  name: string;
  kind: SymbolKind;
  detail: string;
  span: Span;
  selection: Span;
  children: CoreSymbol[];
}

export interface Analysis {
  diagnostics: CoreDiagnostic[];
  symbols: CoreSymbol[];
}

export function analyzeDocument(source: string): Analysis {
  return JSON.parse(analyze(source)) as Analysis;
}
