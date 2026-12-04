# Contributing to MoonBit Thrift

This guide covers local development, testing, packaging, and the implementation architecture.

## Prerequisites

Development requires Node.js 22 or later, VS Code 1.91 or later, and the [MoonBit toolchain](https://docs.moonbitlang.com/en/latest/toolchain/index.html).

This project has been verified with `moonc v1.0.0-rc1+3c0520448` and `moon 0.1.20261126`. Run the tests again when upgrading the toolchain.

## Local Setup

Run the following commands from the repository root:

```sh
npm ci
npm run build
```

The build compiles the MoonBit core to JavaScript and bundles the VS Code extension and language server into `dist/`.

## Testing

| Command | Checks |
| --- | --- |
| `npm run check` | MoonBit formatting and types, and TypeScript types |
| `npm run test:core` | MoonBit lexer and parser tests |
| `npm run test:grammar` | Thrift syntax highlighting using the actual TextMate and Oniguruma tokenizer |
| `npm test` | Formatting and types, MoonBit core tests, compiled JavaScript tests, TextMate grammar tests, and LSP integration tests |
| `npm run test:extension` | Builds and installs the VSIX, then tests activation, outline, diagnostics, navigation, hover, and completion in VS Code |

The LSP tests start the actual language server over stdio. They focus on request and response behavior, document versions and cleanup, configuration, and cross-file changes. The MoonBit tests cover grammar, error recovery, and documentation ownership. The extension host smoke test checks that VS Code activates the extension and wires up the editor providers.

The extension host tests install the VSIX into an isolated VS Code profile and launch a temporary window. Set `VSCODE_TEST_VERSION` to a version such as `1.91.0` or `stable` to select a download, or `VSCODE_EXECUTABLE_PATH` to use a specific executable. By default, the runner uses an installed copy on macOS if available and downloads stable VS Code otherwise.

The grammar tests verify method names, field IDs and requiredness, enum members, constant names, typedef aliases, and modern fbthrift package, interaction, performs, stream, and sink syntax using the actual TextMate tokenizer. They cover multiline signatures and type expressions, and check that comments, strings, and annotation keys are not mistaken for method names. The tokenizer packages are development dependencies; VS Code supplies the tokenizer at runtime.

On pull requests and pushes to `master`, GitHub Actions runs `npm test`, builds one VSIX, and installs that package on both VS Code 1.91.0 and the latest stable version. A passing workflow uploads the tested package as `moonbit-thrift-vsix`. Marketplace publishing is a separate step.

## Debugging in VS Code

Open the repository in VS Code, press **F5**, and select **Run MoonBit Thrift**. This builds the extension and opens `examples/` in a new Extension Development Host window.

Open `types.thrift` or `service.thrift` to inspect the Outline. Remove a closing brace to see diagnostics in the Problems panel and observe how the parser recovers.

## Building and Installing a Local VSIX

Build the package and install it into your local VS Code instance:

```sh
npm run package
code --install-extension dist/moonbit-thrift.vsix
```

`npm run package` rebuilds the extension and generates `dist/moonbit-thrift.vsix`. You can also install that file using **Extensions: Install from VSIX...** in the VS Code Command Palette.

## Architecture

```text
VS Code extension (TypeScript)
  └─ LanguageClient ── LSP / IPC ── Language server (TypeScript / Node.js)
                                      └─ MoonBit core compiled to JavaScript
                                           ├─ Lexer: tokens with UTF-16 spans
                                           ├─ Parser: typed syntax nodes and recovery
                                           └─ Analysis: diagnostics, symbols, documentation, and navigation
```

| Path | Responsibility |
| --- | --- |
| `core/` | MoonBit lexer, parser, comment attachment, type expressions, diagnostics, outline, and hover metadata |
| `bridge/` | Exports analysis and navigation functions to JavaScript |
| `extension/src/` | VS Code lifecycle, LSP, document synchronization, file loading, and position conversion |
| `syntaxes/`, `snippets/` | TextMate syntax highlighting and code snippets |
| `scripts/` | MoonBit builds, JavaScript artifact copying, and esbuild bundling |
| `tests/`, `core/*_wbtest.mbt` | Core and LSP regression tests |

### Core Interface

`parser.mbt` owns token traversal, type and value parsing, and the parse entry point. `declarations.mbt` owns declaration and member grammar, including fbthrift packages, interactions, performs clauses, method and field qualifiers, and streaming return types. `analyze(source: string): string` returns JSON containing `diagnostics`, `symbols`, `includes`, `references`, and `comments`; the core marks symbols that can be referenced as a type, interaction, or service. All ranges use UTF-16 offsets, with an inclusive `start` and an exclusive `end`. The TypeScript document store converts these offsets to LSP positions.

`definitionQuery(analysisJson, offset)` finds an include, type, or service reference at the cursor and returns a local declaration or a query for an included file. `definitionTarget(symbolsJson, name, kind)` resolves that query against the target file's declarations. Both functions return a JSON object or `null`. `values.mbt` records value references and literals. Their context carries the declared type and the path to each container element, map key or value, or named record field. The TypeScript resolver follows typedefs along that path for diagnostics, navigation, and completion. Structured annotation keys reuse record field paths and literal diagnostics after the annotation resolves to a record. `diagnostics.ts` also resolves annotation declarations, validates their target scopes, and follows fbthrift scope annotations marked with `Transitive`. The value validator uses initializer spans to follow constant references without reparsing, and bounds traversal of cycles and deeply shared values.

`hoverQuery(analysisJson, offset)` identifies a declaration or type reference and returns its signature and documentation, or a query for an included file. `hoverTarget(symbolsJson, name, kind)` resolves that query to the target declaration's hover content. Both functions return a JSON object or `null`. The TypeScript layer formats the content as Markdown or plaintext according to client capabilities.

Internal syntax trees and enums stay within the MoonBit core. Integer literals, including 64-bit values, are retained as source tokens without conversion to JavaScript numbers. String literal metadata stores decoded content for comparing keys through constant references. Selection ranges reuse lexer tokens and delimiter spans, including nested generic types. Type-family comparison in the shared resolver is used by container diagnostics and value completion; numeric value and range checks remain in the value validator.

Field names use a separate parser rule matching Apache Thrift's `FieldName` keyword alternatives. Names such as `namespace`, `struct`, and `required` are valid in that context. Declaration names, type names, and annotation keys retain their own keyword restrictions. Recovery recognizes a following record or service declaration so a missing field name does not consume that declaration's keyword.

### Document Analysis

The language server caches analysis results by document version. After an edit, it waits 120 ms before parsing the latest document. Closing a document normally releases its cache and clears its diagnostics. After **Thrift: Validate Workspace**, unopened workspace files are loaded from disk and keep published diagnostics; watched create, change, and delete events keep that validated set current.

This version reparses entire files and limits recursive nesting of types, constants, and XSD fields to 128 levels to handle malformed input.

`parse` returns syntax diagnostics only. `analyze` additionally checks duplicates and integer bounds while parsing each declaration or member list. Field IDs and enum values are checked as exact integers. Diagnostics point to the original literal or, for an implicit enum value that overflows, to the member name. The MoonBit analysis never loads included files. It infers omitted field IDs using thriftgo's previous-ID-plus-one rule, starting at 1 independently in each field or argument list. Malformed fields suspend inference until a valid explicit ID resets it.

The language server uses the core's include prefixes and typedef, return, `throws`, and `performs` type spans to validate references. It resolves direct includes through the same loader as definition and hover, and follows typedef chains for typed values, to check whether a `throws` type is an exception, and to check whether a `performs` target is an interaction. Dialect-specific checks stay in `diagnostics.ts`, so the compatible parser does not impose fbthrift rules on Apache Thrift or thriftgo files. Missing includes get one diagnostic at the path rather than a second error at every dependent reference. Untitled buffers have no include search directory, so paths and their qualified references are left unverified.

For each open file, the server watches the include candidates it actually attempts to load, including missing candidates that could later take precedence. It shares file watches between dependents and releases them when no open file needs them. Changes to an open editor buffer, watched files on disk, or include path configuration schedule a new diagnostic pass and cancel superseded passes.

### Comment Preservation and Attachment

The lexer retains comments separately from syntax tokens. Each comment stores its kind, exact source text including delimiters, and a UTF-16 span. `SyntaxNode.documentation` and `Symbol.documentation` contain normalized documentation strings; undocumented nodes use an empty string.

The parser attaches adjacent leading comments to declarations and members, and same-line trailing comments to the preceding declaration or member. Blank lines break leading comment attachment. Comments inside type expressions, constant values, or strings do not become declaration documentation. A monotonic comment cursor prevents comments from leaking into subsequent declarations.

Normalization removes delimiters, conventional `*` margins, and common indentation. It preserves paragraphs, Markdown emphasis, and relative code indentation, and converts line endings to LF. Raw comments retain their original text and positions for future tooling.

### Syntax Highlighting

Syntax coloring uses `syntaxes/thrift.tmLanguage.json` independently of the MoonBit language server. The grammar enters a service body, consumes the return type and its type parameters or annotations, then assigns `entity.name.function.thrift` to the method name. Balanced parenthesis and brace contexts handle parameters, defaults, and annotations. Record fields use separate contexts from enums and map values.

Custom type references use `entity.name.type.thrift` in returns, parameters, record fields, streaming and sink types, and nested containers. Field signature rules consume the type and field name separately, so parameter names and annotation keys do not inherit the type scope. Primitive keywords are matched as whole identifiers to keep qualified names such as `string.Reply` in the custom type scope. Interaction bodies reuse service-method highlighting, and performs targets receive their own type scope.

### Definition Navigation

`documents.ts` owns the document caches and file loading. It prefers open editor buffers, including unsaved changes, and caches by buffer identity and version so a reopened file does not reuse the previous buffer. Unopened files are reread when requested, and their analysis is reused when the contents have not changed. The disk analysis cache holds at most 64 files. In `navigation.ts`, definition and hover use the MoonBit cursor queries; diagnostics, references, and quick fixes share a request-scoped resolver that reuses declaration lookups and include results.

Include resolution first searches the including file's directory, then the directories configured in `moonbitThrift.includePaths`. Relative configured paths use the containing workspace folder. References use the included filename as their prefix, independent of `namespace` declarations.

Typedef references navigate to the alias declaration. Navigating the alias's underlying type continues to its definition, including across files. This loads files on demand without recursively traversing include graphs, so cyclic includes do not cause recursive loading.

### Build and Packaging

The build reads the bridge artifact path from `moon build --output-json`, copies it to `.build/thrift-core.mjs`, and bundles it with the language server as `dist/server.cjs`.

The VSIX includes the extension resources, two JavaScript bundles, and license notices for the bundled dependencies. The README serves as the extension description; local development instructions belong in this guide.

### Completion

The MoonBit core parses up to the completion position with an artificial end-of-file token. The first grammar rule that reaches it determines which keywords or symbol kinds are valid there. The core also returns the UTF-16 replacement span, so accepting a suggestion in the middle of a name replaces the full name without leaving a suffix.

The language server gets local candidates from the full document analysis and loads directly included files using the same resolver as definition and hover. Path completion lists directories and `.thrift` files using the including directory and configured include paths; `cpp_include` accepts other file extensions. Structured annotation completion filters candidates to declarations whose underlying type is record-shaped.

Auto-import completion shares the workspace symbol index. Types, interactions, services, annotations, and values are filtered by the grammar position that requested them. VS Code sends watched file events so the server can refresh changed files and moved directories without rescanning the workspace on every request. Open buffers override indexed disk symbols. A later search reconciles the index if the last full scan was at least 30 seconds ago, covering paths where watchers may miss changes. Clients that do not supply file events scan on demand. The scanner follows symlinked directories and deduplicates their real paths to prevent cycles. Include, type, service, value, and record-field reference searches use indexed candidates, then resolve the actual references from current source. Rename still scans the workspace independently of the index.

### Workspace Commands

The extension client implements **Thrift: Validate Workspace** by sending `moonbitThrift/validateWorkspace`; the server scans workspace Thrift files in bounded batches, publishes diagnostics for unopened documents, and retains their URIs for incremental watcher updates and workspace-folder reconciliation. **Thrift: Organize Includes** sends `moonbitThrift/organizeIncludes` for the active document. The same implementation serves `source.organizeImports` and optional save edits. `includes.ts` only rewrites consecutive groups whose full lines are plain includes, sorting paths and removing same-prefix duplicates and resolved unused entries while preserving commented, unresolved, and ambiguous includes.

`compiler.ts` runs only an explicitly configured executable after save or an explicit compiler command and translates conventional, JSON, or configured-regex output into diagnostics. Runs are versioned and cancellable; superseded, failed, deleted, or disabled sources cannot retain stale diagnostics. Compiler diagnostics are tracked per invocation source so one file's validation does not erase another's results. Generated-source navigation is a custom command rather than a broad definition provider: explicit generated/IDL root mappings constrain the lookup, language profiles map generated names, and the existing workspace-symbol index avoids rescanning every IDL file or taking over another language extension's navigation.
