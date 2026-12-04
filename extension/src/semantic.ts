import {
  InlayHintKind,
  SemanticTokensBuilder,
  type CancellationToken,
  type InlayHint,
  type Range,
  type SemanticTokens,
} from 'vscode-languageserver/node';
import type { TextDocument } from 'vscode-languageserver-textdocument';
import type { CoreSymbol, Span } from './core';
import { documentRange, type DocumentAnalysis } from './documents';
import { referencedInclude } from './includes';
import { enumMemberSpan, enumOwner, enumQualifier, fieldKeyNameSpan, type ReferenceResolver } from './navigation';
import { isDeprecatedResolved } from './metadata';

export const semanticTokenTypes = ['type', 'enum', 'interface', 'parameter', 'variable', 'property', 'enumMember', 'method', 'namespace'] as const;
export const semanticTokenModifiers = ['declaration', 'readonly', 'deprecated'] as const;

type TokenType = typeof semanticTokenTypes[number];
type TokenModifier = typeof semanticTokenModifiers[number];
interface Token { span: Span; type: TokenType; modifiers: TokenModifier[] }

function symbolToken(symbol: CoreSymbol): { type: TokenType; modifiers?: TokenModifier[] } | undefined {
  switch (symbol.kind) {
    case 'typedef': case 'struct': case 'union': case 'exception': return { type: 'type' };
    case 'enum': return { type: 'enum', modifiers: symbol.detail === 'senum' ? ['deprecated'] : undefined };
    case 'service': case 'interaction': return { type: 'interface' };
    case 'performs': return { type: 'interface' };
    case 'method': return { type: 'method' };
    case 'field': case 'throw': return { type: 'property' };
    case 'parameter': return { type: 'parameter' };
    case 'const': return { type: 'variable', modifiers: ['readonly'] };
    case 'enum-member': return { type: 'enumMember', modifiers: ['readonly'] };
    case 'namespace': return { type: 'namespace' };
  }
}

function identifiers(document: TextDocument, span: Span): Span[] {
  const result: Span[] = [];
  for (const match of document.getText(documentRange(document, span)).matchAll(/[A-Za-z_]\w*/g)) {
    const start = span.start + match.index;
    result.push({ start, end: start + match[0].length });
  }
  return result;
}

export async function semanticTokens(
  source: DocumentAnalysis,
  resolver: ReferenceResolver,
  cancellation: CancellationToken,
): Promise<SemanticTokens> {
  const { document, analysis } = source;
  const scope = resolver.scope(source);
  const tokens = new Map<string, Token>();
  const { comments } = analysis;
  const inComment = (span: Span): boolean => {
    let low = 0;
    let high = comments.length;
    while (low < high) {
      const mid = (low + high) >>> 1;
      if (comments[mid].span.end <= span.start) low = mid + 1;
      else high = mid;
    }
    return low < comments.length && comments[low].span.start < span.end;
  };
  const add = (span: Span, type: TokenType, modifiers: TokenModifier[] = []) => {
    for (const identifier of identifiers(document, span)) {
      if (inComment(identifier)) continue;
      tokens.set(`${identifier.start}:${identifier.end}`, { span: identifier, type, modifiers });
    }
  };
  const addSymbol = async (scope: DocumentAnalysis, symbol: CoreSymbol, span: Span, declaration = false): Promise<void> => {
    const token = symbolToken(symbol);
    if (!token) return;
    const modifiers: TokenModifier[] = declaration ? ['declaration'] : [];
    if (token.modifiers) modifiers.push(...token.modifiers);
    if (!modifiers.includes('deprecated') && await isDeprecatedResolved(scope, symbol, resolver)) modifiers.push('deprecated');
    add(span, token.type, modifiers);
  };
  const declarations = async (symbols: CoreSymbol[]): Promise<void> => {
    for (const symbol of symbols) {
      await addSymbol(source, symbol, symbol.selection, true);
      await declarations(symbol.children);
    }
  };
  await declarations(analysis.symbols);

  for (const ref of analysis.references) {
    if (cancellation.isCancellationRequested) return { data: [] };
    const resolved = await resolver.resolve(scope, ref);
    if (typeof resolved !== 'string') {
      const { scope: target, symbol, span } = resolved;
      if (symbol.kind === 'enum-member') {
        await addSymbol(target, symbol, enumMemberSpan(ref, symbol));
        if (ref.value_qualifier) {
          const qualifier = enumQualifier(ref, resolved, enumOwner(resolved));
          if (qualifier) await addSymbol(qualifier.scope, qualifier.symbol, qualifier.span);
        }
      } else {
        await addSymbol(target, symbol, span);
      }
    }
    if (ref.imported && referencedInclude(ref, resolved)) add(ref.imported.prefix_span, 'namespace');
  }
  for (const literal of analysis.value_literals) {
    if (cancellation.isCancellationRequested) return { data: [] };
    if (!literal.fields) continue;
    const record = await resolver.recordFor(scope, literal.context);
    if (!record) continue;
    for (const field of literal.fields) {
      const symbol = record.symbol.children.find(({ name }) => name === field.name);
      if (symbol) await addSymbol(record.scope, symbol, fieldKeyNameSpan(document, field.span));
    }
  }

  const builder = new SemanticTokensBuilder();
  const typeIndex = new Map(semanticTokenTypes.map((type, index) => [type, index]));
  const modifierIndex = new Map(semanticTokenModifiers.map((modifier, index) => [modifier, index]));
  for (const token of [...tokens.values()].sort((a, b) => a.span.start - b.span.start || a.span.end - b.span.end)) {
    const start = document.positionAt(token.span.start);
    const end = document.positionAt(token.span.end);
    if (start.line !== end.line || end.character <= start.character) continue;
    const modifiers = token.modifiers.reduce((bits, modifier) => bits | (1 << modifierIndex.get(modifier)!), 0);
    builder.push(start.line, start.character, end.character - start.character, typeIndex.get(token.type)!, modifiers);
  }
  return builder.build();
}

export function inlayHints({ document, analysis }: DocumentAnalysis, range: Range): InlayHint[] {
  const result: InlayHint[] = [];
  const start = document.offsetAt(range.start);
  const end = document.offsetAt(range.end);
  const visit = (symbols: CoreSymbol[]) => {
    for (const symbol of symbols) {
      if (symbol.implicit_value) {
        const fieldStart = (symbol.qualifier_span ?? symbol.type_span)?.start;
        if (symbol.field_id != null && fieldStart !== undefined && start <= fieldStart && fieldStart <= end) {
          result.push({
            position: document.positionAt(fieldStart), label: `${symbol.field_id}:`, kind: InlayHintKind.Parameter,
            paddingRight: true, tooltip: 'Implicit Thrift field ID',
          });
        }
        const enumEnd = symbol.selection.end;
        if (symbol.enum_value != null && start <= enumEnd && enumEnd <= end) {
          result.push({
            position: document.positionAt(enumEnd), label: ` = ${symbol.enum_value}`, kind: InlayHintKind.Parameter,
            paddingLeft: true, tooltip: 'Implicit Thrift enum value',
          });
        }
      }
      visit(symbol.children);
    }
  };
  visit(analysis.symbols);
  return result;
}
