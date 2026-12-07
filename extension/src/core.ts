import { analyze, analyzeApache, analyzeFbthrift, analyzeThriftgo, completionQuery, definitionQuery, definitionTarget, foldingSpans, selectionSpans, hoverQuery, hoverTarget } from '../../.build/thrift-core.mjs';

export type ThriftDialect = 'compatible' | 'apache' | 'thriftgo' | 'fbthrift';

export function foldingFor(source: string): { span: Span; comment: boolean }[] {
  return JSON.parse(foldingSpans(source));
}

export function selectionFor(source: string): Span[] {
  return JSON.parse(selectionSpans(source));
}

export interface Span {
  start: number;
  end: number;
}

export function contains(span: Span, offset: number): boolean {
  // Include the token's end so a keyboard cursor can navigate it.
  return span.start < span.end && span.start <= offset && offset <= span.end;
}

export function symbolAt(symbols: readonly CoreSymbol[], offset: number): CoreSymbol | undefined {
  for (const symbol of symbols) {
    if (contains(symbol.selection, offset)) return symbol;
    if (contains(symbol.span, offset)) {
      const child = symbolAt(symbol.children, offset);
      if (child) return child;
    }
  }
}

export type SymbolKind =
  | 'include' | 'package' | 'namespace' | 'typedef' | 'const' | 'enum' | 'enum-member'
  | 'struct' | 'union' | 'exception' | 'service' | 'interaction' | 'performs' | 'method' | 'field'
  | 'parameter' | 'throw';

export interface CoreDiagnostic {
  code: string;
  message: string;
  span: Span;
  severity?: 'warning';
}

export type ReferenceKind = 'type' | 'service' | 'value';

export interface CoreSymbol {
  name: string;
  kind: SymbolKind;
  reference_kind?: ReferenceKind | null;
  detail: string;
  span: Span;
  selection: Span;
  type_span?: Span | null;
  return_signature?: string | null;
  required_span?: Span | null;
  qualifier?: string | null;
  qualifier_span?: Span | null;
  namespace_scope?: string | null;
  value_span?: Span | null;
  deprecated?: boolean | null;
  annotations?: { name: string; value?: string | null; span: Span }[] | null;
  declared_type?: ValueType | null;
  field_id?: number | null;
  enum_value?: number | null;
  string_value?: string | null;
  implicit_value?: boolean | null;
  oneway?: { nonvoid_return?: Span; throws_clause?: Span };
  children: CoreSymbol[];
  documentation: string;
}

export interface CoreReference {
  name: string;
  kind: ReferenceKind;
  span: Span;
  imported?: { path: string; name: string; prefix_span: Span; name_span: Span; ambiguous?: boolean } | null;
  value_context?: ValueContext | null;
  value_qualifier?: Span | null;
  annotation?: boolean;
  initializer?: boolean;
}

export interface ValueType {
  name: string;
  args: ValueType[];
}

export interface ValueContext {
  root: ValueType;
  path: ('item' | 'key' | 'value' | `field:${string}`)[];
  annotation?: boolean;
  initializer?: boolean;
}

export interface ValueLiteral {
  context: ValueContext;
  outer_context?: ValueContext | null;
  kind: 'integer' | 'boolean' | 'double' | 'string' | 'list' | 'map';
  span: Span;
  text: string;
  bytes?: number[] | null;
  fields?: { name: string; span: Span; assignment?: boolean }[] | null;
  non_field_keys?: Span[] | null;
  literal_keys?: { kind: 'string' | 'integer' | 'double' | 'boolean' | 'reference'; text: string; bytes?: number[] | null; span: Span }[] | null;
  elements?: { key?: Span | null; value: Span }[] | null;
  incomplete?: boolean | null;
}

export interface Analysis {
  diagnostics: CoreDiagnostic[];
  symbols: CoreSymbol[];
  includes: { path: string; prefix: string; span: Span }[];
  cpp_includes: { path: string; prefix: string; span: Span }[];
  references: CoreReference[];
  value_literals: ValueLiteral[];
  comments: { kind: 'line' | 'hash' | 'block'; text: string; span: Span }[];
  string_escapes?: { span: Span; extended: boolean }[] | null;
}

export function isInteractionFactoryReference(analysis: Analysis, start: number): boolean {
  return analysis.symbols.some((symbol) => symbol.kind === 'service' && symbol.children.some((method) => {
    const type = method.declared_type;
    const response = type?.name === 'response' && type.args[1];
    return method.type_span?.start === start && !!response && response.name !== 'stream' && response.name !== 'sink';
  }));
}

export interface DefinitionTarget {
  span: Span;
  selection: Span;
}

export interface DefinitionQuery {
  path: string | null;
  name: string;
  kind: 'include' | ReferenceKind | 'field';
  origin: Span;
  target: DefinitionTarget | null;
}

export interface HoverContent {
  signature: string;
  documentation: string;
}

export interface HoverQuery {
  path: string | null;
  name: string;
  kind: string;
  origin: Span;
  content: HoverContent | null;
}

export interface CompletionQuery {
  kind: 'keyword' | 'void-streaming-continuation' | 'return-continuation' | 'initializer' | ReferenceKind |
    'include' | 'cpp-include' | 'map-key' | 'exception' | 'annotation' | 'interaction' | 'namespace';
  keywords: string[];
  prefix: string;
  qualifier?: string | null;
  span: Span;
  quote: string;
  exclude: string;
  value_context?: ValueContext | null;
  used_fields?: string[] | null;
  container_start?: number | null;
  return_prefix?: string | null;
}

const analyzers = { compatible: analyze, apache: analyzeApache, fbthrift: analyzeFbthrift, thriftgo: analyzeThriftgo };

export function analyzeDocument(source: string, dialect: ThriftDialect = 'compatible'): Analysis {
  return JSON.parse(analyzers[dialect](source)) as Analysis;
}

export function isDeclarationName(name: string): boolean {
  return /^[A-Za-z_][A-Za-z0-9_]*$/.test(name) && !analyzeDocument(`struct ${name} {}`).diagnostics.length;
}

export function isFieldName(name: string): boolean {
  return /^[A-Za-z_][A-Za-z0-9_]*$/.test(name) && !analyzeDocument(`struct Record { 1: string ${name} }`).diagnostics.length;
}

export function queryCompletion(source: string, offset: number): CompletionQuery | null {
  return JSON.parse(completionQuery(source, offset));
}

export function queryDefinition(analysis: Analysis, offset: number): DefinitionQuery | null {
  return JSON.parse(definitionQuery(JSON.stringify(analysis), offset));
}

export function findDefinition(analysis: Analysis, name: string, kind: string): DefinitionTarget | null {
  return JSON.parse(definitionTarget(JSON.stringify(analysis.symbols), name, kind));
}

export function queryHover(analysis: Analysis, offset: number): HoverQuery | null {
  return JSON.parse(hoverQuery(JSON.stringify(analysis), offset));
}

export function findHover(analysis: Analysis, name: string, kind: string): HoverContent | null {
  return JSON.parse(hoverTarget(JSON.stringify(analysis.symbols), name, kind));
}
