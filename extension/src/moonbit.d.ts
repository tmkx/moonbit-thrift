declare module '*.mjs' {
  /** Returns JSON containing diagnostics and symbols with UTF-16 offsets. */
  export function analyze(source: string): string;
}
