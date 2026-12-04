declare module '*.mjs' {
  /** Returns JSON containing diagnostics and symbols with UTF-16 offsets. */
  export function analyze(source: string): string;
  export function analyzeApache(source: string): string;
  export function analyzeFbthrift(source: string): string;
  export function analyzeThriftgo(source: string): string;
  export function completionQuery(source: string, offset: number): string;
  export function foldingSpans(source: string): string;
  export function selectionSpans(source: string): string;
  export function formatPlan(source: string): string;
  export function definitionQuery(analysisJson: string, offset: number): string;
  export function definitionTarget(symbolsJson: string, name: string, kind: string): string;
  export function hoverQuery(analysisJson: string, offset: number): string;
  export function hoverTarget(symbolsJson: string, name: string, kind: string): string;
}
