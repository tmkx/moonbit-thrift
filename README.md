# MoonBit Thrift

A VS Code extension for Thrift, with its core language logic written in MoonBit. The current version provides syntax highlighting, live diagnostics, documentation on hover, go to definition, intelligent completion, a document outline, and common code snippets.

## Features

- Parses `include`, `cpp_include`, `package`, `namespace`, `typedef`, `const`, `enum`, `struct`, `union`, `exception`, `service`, and `interaction` declarations.
- Supports primitive types, nested containers, field defaults, method parameters, `throws`, `extends`, `performs`, `oneway`, `readonly`, `idempotent`, streaming and sink returns, and traditional annotations.
- Highlights service method names, including signatures with qualified return types, nested containers, multiline declarations, and RPC annotations.
- Uses consistent custom type highlighting for return types, parameters, record fields, and nested container types.
- Handles all three comment styles, single- and double-quoted strings, floating-point numbers, hexadecimal integers, and legacy `cpp_type` / XSD syntax. The default `compatible` profile also accepts binary integers and explicit `0o` octal constants and enum values. It interprets integers written with a leading zero and no radix prefix as decimal.
- Recovers from incomplete code to preserve subsequent fields and declarations in the outline where possible.
- Flags duplicates, missing includes, unresolved type and service references, and non-exception types in `throws` as you edit.
- Uses UTF-16 source ranges, with support for Chinese text, emoji, BOM, and CRLF.
- Displays declarations, fields, enum members, methods, parameters, and exception parameters in the outline.
- Navigates include paths and type references, including service request and response structs, typedefs, nested container types, exception types, and service inheritance.
- Resolves types in included files and follows unsaved changes in open documents.
- Parses declaration and field comments and displays their documentation on hover, including through references to types in included files.
- Completes keywords, primitive and container types, local and included types, service base names, and include paths.
- Resolves constants and enum members in value expressions for completion, definition jumps, hover, and diagnostics.
- Adds semantic highlighting for resolved declarations and references, inferred field ID and enum value hints, and service type hierarchies.
- Suggests conservative spelling corrections for unresolved symbols and unknown record fields.
- Offers compatible, Apache Thrift, thriftgo, and fbthrift diagnostic profiles, unused-include cleanup, canonically resolved deprecated metadata, configurable wrapping, and optional external compiler diagnostics.

The parser and highlighter support modern fbthrift syntax including `package`, `interaction`, `performs`, `readonly`, `idempotent`, `stream`, and `sink`, plus legacy `senum`, `slist`, `php_namespace`, and `xsd_namespace`. They also support structured `@Annotation` and `@module.Annotation{key = value}` before declarations and members. Traditional parenthesized annotations are unchanged. For structured annotations, use completion or auto-import on the annotation name, Go to Definition to open its declaration, and completion inside `{…}` for field names. The annotation must resolve to a record. The extension checks unknown and duplicate fields, repeated annotations, field values, and fbthrift annotation scopes such as `Struct`, `Field`, and `Function`; composed scope annotations marked with `Transitive` are followed. In the `fbthrift` profile, scope markers must come from the canonical `facebook.com/thrift/annotation` package and custom annotations without a declared scope get a warning. Unknown annotation names and annotations used on an unsupported target are reported. Legacy `slist` values are checked as lists of strings, and `senum` values offer their declared strings as completion candidates and participate in value type checking.

## Installation

Install MoonBit Thrift in VS Code Desktop 1.91 or later and open a `.thrift` file to enable syntax highlighting, diagnostics, snippets, and the document outline. If you have a VSIX package, use **Extensions: Install from VSIX...** in the Command Palette to install it.

The extension bundles the MoonBit core compiled to JavaScript. Users do not need to install MoonBit or a separate Node.js runtime.

## Documentation on Hover

Hover over a struct name, a field name, or a referenced type to see its declaration and documentation:

```thrift
/**
 * A user record.
 */
struct User {
  // Display name.
  1: optional string name,
}
```

The parser supports `/** ... */`, `/* ... */`, `//`, `///`, and `#` comments. Adjacent leading comment groups belong to the following declaration or field; a blank line separates a comment group from that declaration. Comments on the same line after a declaration belong to the preceding declaration or field. Paragraphs, Markdown emphasis, and code indentation are preserved while comment markers and common indentation are removed.

Hovering over an RPC method name shows its signature, documentation, method qualifier, and exceptions. For streaming and sink returns, exceptions appear in the stage where they are declared. Hovering over a type reference shows documentation from its definition, including definitions in included files. Changes to comments in open, unsaved files are reflected immediately.

## Go to Definition

Press **F12** or use **Go to Definition** on an include path or a referenced type. You can also use Ctrl+click (Cmd+click on macOS).

```thrift
include "types.thrift"

service UserService {
  types.GetUserResponse getUser(1: types.GetUserRequest req)
}
```

The include path opens the referenced file. In `types.GetUserRequest`, use Go to Definition on `types` to open `types.thrift` at the top, or on `GetUserRequest` to jump to that declaration. The `types` prefix comes from the included filename without `.thrift`. Unqualified names resolve in the current file. Typedef references jump to the alias declaration; navigating its underlying type continues to that type's definition.

Includes are resolved relative to the including file first. For shared IDL directories, configure additional search paths in VS Code settings:

```json
{
  "moonbitThrift.includePaths": ["idl", "../shared/idl"]
}
```

Relative search paths are resolved against the workspace folder containing the current file. Absolute paths are also supported. An unresolved type name has no definition target, but its prefix can still open the included file if it exists.

## Go to Type Definition

Use **Go to Type Definition** on a type name, constant, enum member, RPC method name, field name, RPC parameter name (including `throws`), or typed record literal key. Method names use their return type, and enum members open the enclosing enum. The command follows `typedef` aliases to the final named declaration across included files. **Go to Definition** (F12) opens the referenced alias, constant, enum member, or field declaration directly. Built-in types, container types, and unresolved or cyclic aliases have no type-definition target.

## Go to Implementation

Use **Go to Implementation** on a service declaration or a service name in an `extends` clause to find services that inherit from it. Results include direct and indirect descendants in the workspace and open buffers, nearest first. This searches Thrift declarations, not generated source code.

On an RPC method name with a Hertz HTTP annotation or `api.handler_path`, **Go to Definition** (F12 or Ctrl/Cmd-click) and **Go to Implementation** can open the corresponding Go handler. Navigation finds the nearest Go module and uses `biz/handler` (or `handlerDir` in `.hertztool` or `.hz`). An explicit `api.handler_path` selects a subdirectory. Otherwise it searches Hertz's default service directory, based on `namespace go` or the IDL filename, and the handler root used by per-method generation. Method names follow Hertz's capitalization and underscore conversion, such as `get_items` → `GetItems`. Targets must have the conventional `func Method(ctx context.Context, c *app.RequestContext)` signature. Import aliases and multiline signatures are supported; filenames can differ from method names.

This is a convention-based lookup, independent of Go tooling. It does not infer HTTP route registrations or verify that a handler is registered. Arbitrary hand-maintained directories, handler names that differ from Hertz's naming convention, and signatures using local type aliases have no target. Locations are read on each request so saved edits are reflected. Set `moonbitThrift.hertz.navigation` to `false` to disable this optional feature. The setting is resource-scoped and enabled by default; ordinary Thrift navigation works independently.

Services also participate in VS Code's **Show Type Hierarchy** view. Supertypes follow the resolved `extends` declaration, while subtypes list direct children and can be expanded independently. A CodeLens above each service with at least one descendant shows its implementation count and opens the same descendant list. Set `moonbitThrift.codeLens.serviceImplementations` to `false` to hide these lenses.

For generated Java, Go, C++, Python, or other source, configure `moonbitThrift.generatedSources.mappings` with explicit `generatedRoot` and `thriftRoot` directories, then run **Thrift: Go to Definition from Generated Source** on a class or method name. The command uses the watched workspace-symbol index for workspace IDL directories. It refreshes external mapped directories on demand and reuses cached symbols for unchanged files. The optional `language` profile translates common generated service, client, processor, argument, and result names back to top-level declarations or their methods. `auto` infers the profile from the generated file extension. Multiple matches are shown in a picker.

Java RPC method names and helpers such as `getStatus_args` and `getStatus_result` use the service name from the source filename or qualified helper name. Go methods such as `GetStatus` open the corresponding RPC, and constants such as `OrderState_READY` open the corresponding Thrift enum member.

## Intelligent Completion

Use **Trigger Suggest** to see keywords and types valid at the cursor. For example, in `list<...>` the extension suggests types, after `extends` it suggests services, after `performs` it suggests interactions, and in `throws` it suggests exceptions and typedefs that resolve to exceptions. Type `types.` to see declarations from an included `types.thrift`, including unsaved edits. Completion also works when whitespace or comments separate the parts of a qualified name; accepting a suggestion preserves that trivia.

Inside an `include` string, the opening quote or `/` triggers folder and `.thrift` file suggestions. `cpp_include` uses the same path roots but allows any file extension. The extension treats the Thrift extension case-insensitively, so files such as `MODEL.THRIFT` use the prefix `MODEL` everywhere. Language scopes such as `java`, `cpp`, and `py` are suggested after `namespace`. Completion searches relative to the current file and in `moonbitThrift.includePaths`. For a type, structured annotation, parent service, interaction, or top-level constant not yet imported, workspace suggestions show the source path. Accepting one inserts the qualified name and adds the corresponding `include`. Existing includes take precedence; conflicting include prefixes are not suggested. Typing a qualifier already declared by an `include` skips the workspace auto-import search. Explicitly qualified enum members such as `states.State.RE` can also suggest a member and add its missing include. In the fbthrift profile, enum completion inserts a qualified name. String-enum completion also works inside existing quotes. Value completion filters clearly incompatible types and omits the constant whose initializer is being edited.

## Semantic Highlighting and Inlay Hints

Semantic highlighting augments the TextMate grammar after symbols resolve. It distinguishes types, enums, services, constants, enum members, fields, parameters, methods, and include prefixes even when the same identifier spelling could have several roles. TextMate remains responsible for punctuation, literals, comments, keywords, and incomplete syntax.

Declarations marked with the canonical `Deprecated` structured annotation from the `facebook.com/thrift/annotation` package or a traditional `(deprecated)` annotation are tagged as deprecated in semantic highlighting, document and workspace symbols, and completion items, including workspace auto-imports. A user-defined annotation that merely has the same name is not treated as metadata.

Inlay hints show field IDs inferred by Thrift's previous-ID-plus-one rule and implicit enum values. Explicit IDs and values are not repeated.

## Constants and Enum Members

In `types.State.READY`, Go to Definition on `types` opens the included file, on `State` jumps to the enum, and on `READY` jumps to the member.

Thrift value expressions support navigation, hover, completion, and unresolved-reference diagnostics for constants and enum members. This applies to constant initializers, field defaults, and structured annotation values. For example, type `types.State.` to complete members of an enum in `types.thrift`, or use an unqualified member such as `READY` when the expected enum type is known, including through a typedef.

The extension leaves unknown bare names unverified where it cannot infer a value's context. It follows `typedef` aliases to infer enum members in list and set elements and map keys and values, including across files. When the expected enum is known, completion omits members of other enums. References to those members and non-integer literals such as strings are diagnosed; integer enum assignments remain supported within the signed 32-bit range. An enum member assigned to an integer must also fit that integer type. It cannot initialize a string, binary, UUID, record, or container value.

Record literals for structs, unions, and exceptions also suggest declared field names, including for included types and typedef aliases. Completion works both at a new key and inside an existing quoted key, adds a missing separator, and preserves comments around an existing `:` or structured-annotation `=`. Use Go to Definition on a key to jump to its field declaration, or hover to see the field's type and documentation.

## Diagnostics

The Problems panel reports duplicate declarations, field IDs and names, enum member names and values (including implicit values), and RPC method names. It also flags missing includes, unknown types and base services, and `throws` entries whose type does not resolve to an `exception`. Typedef aliases to exceptions are accepted. An `oneway` RPC with a non-`void` return type gets a warning; a nonempty `throws` clause is an error. Service inheritance cycles are reported at the participating `extends` references. Declaring an RPC with the same name as an inherited RPC is an error, even if the signatures differ. The diagnostic points at the new declaration and links to the nearest conflicting ancestor. Both checks work across included files. `typedef` cycles are reported at the participating alias references, including aliases nested inside containers. Recursive record fields are not treated as alias cycles.

Enum values outside the signed 32-bit range are errors, including implicit values that overflow after incrementing the previous member. Explicit or inferred field IDs outside the signed 16-bit range get a warning in records, RPC parameters, and `throws` entries. Conflicting `namespace` values for the same scope get a warning; `namespace *` can still coexist with a language-specific namespace. For thriftgo compatibility, omitted field IDs start at 1 and continue from the previous ID plus one, including after an explicit ID. Duplicate checks include these inferred IDs in records, RPC parameters, and `throws` lists. Malformed fields suspend inference until a valid explicit ID resets it. An `optional` RPC parameter gets a warning because the keyword is ignored; a Quick Fix removes the keyword while preserving comments.

Constant initializers and field defaults are checked for primitive literal types, UUID format, signed integer bounds, the finite ranges of `float` and `double`, and the shapes and contents of `list`, `set`, and `map` literals. When a value comes from a constant reference, the extension checks both its declared scalar type and underlying value, including across files and through chains of constants. This catches invalid boolean-to-number and binary-to-string references without rejecting Thrift's accepted direct boolean literals, numeric conversions, or string-to-binary references. Referenced container types are compared as well, so incompatible element types are diagnosed even for empty containers. Numeric conversions still use the existing value and range checks. Diagnostics point at the incompatible literal or reference. Unresolved types are not checked further. Constant cycles are reported only at references that participate in the cycle, including inside containers and across files. `struct`, `union`, and `exception` values must be record literals (`{...}`), including through typedefs and inside containers. Record literals report invalid, unknown, and duplicate keys and check each known field value against its declared type. Field keys may be quoted strings or bare names; omitted fields are not diagnosed. In `map` literals with string, binary, signed integer, double, boolean, or enum keys, duplicate keys are marked and linked to the first occurrence. Equivalent spellings such as `1` and `0x1` count as the same key, as do enum members and integer literals with the same value. Double keys are compared as 64-bit floating-point values, so `1`, `1.0`, and `1.0e0` are equal. Boolean keys treat `true` and `1`, and `false` and `0`, as equivalent. Named `const` keys are resolved through local and included declarations and constant chains before comparison. Cyclic or invalid keys stay unverified.

Include diagnostics use the same search paths as navigation and refresh when an included file changes on disk or in an unsaved editor. If an include cannot be found, its path is flagged. When a prefix resolves to different files, such as `a/common.thrift` and `b/common.thrift`, diagnostics point to the conflicting paths and link them together. Path spellings and symlinks share one destination when they resolve to the same file, document contents, and relative include context. Include errors appear on the directives.

Live diagnostics cover open files. Run **Thrift: Validate Workspace** from the Command Palette to validate unopened `.thrift` files as well. Those diagnostics remain available after editors close and stay current when tracked files or directories are created, changed, moved, or deleted for the rest of the language-server session. Workspace-folder and configuration changes revalidate the complete retained set. Running the command again reconciles the complete workspace and reports the number of files and diagnostics.

A record-typed constant cannot be assigned to a different record type, even if the two records have identical fields. This also applies to record types inside lists, sets, and maps. Typedefs of the same record remain compatible.

A `union` member marked `required` gets a warning because union members are implicitly optional. A `union` may give only one member a default value; diagnostics on extra defaults link back to the first one. In a union literal, assigning more than one distinct declared member warns on each extra member and links to the first. Empty literals are allowed.

The `fbthrift` profile warns about repeated set elements and map entries that repeat the same key and value. Reusing a map key for a different value is an error. These checks follow typed constants across includes and link each duplicate to the first occurrence. The profile also resolves constants used for `ids` and `id_ranges` in `@thrift.ReserveIds`, checks the signed 16-bit bounds for reserved field IDs, and treats range ends as exclusive. It requires explicit enum values and `void` returns for `oneway` RPCs, and validates the canonical `@thrift.Box`, `@thrift.InternBox`, `@thrift.Mixin`, and `@thrift.ExceptionMessage` field annotations. Union fields must be unqualified. Mixin conflicts are checked through typedefs and nested mixins, including across files.

Set `moonbitThrift.dialect` to `compatible` (the default), `apache`, `thriftgo`, or `fbthrift`. The default accepts the supported union of common syntax. Apache and thriftgo profiles report modern constructs they do not support, while thriftgo also recommends a Go namespace. The `compatible` and `fbthrift` profiles support the primitive type `float`. The fbthrift profile decodes hexadecimal byte and Unicode escapes in string literals, including paths and map keys. Apache mode reports escapes that its compiler rejects. The fbthrift profile additionally checks package universal names, explicit field IDs, reserved and zero IDs, deprecated `required` fields, unsafe optional and union defaults, unqualified enum values, qualifiers in `throws`, exception and nested-interaction returns, `performs` inside interactions, and stream/sink ordering and final-response rules. Canonical `AllowUnsafe…` annotations suppress the corresponding field-policy warning.

The `apache` profile uses Apache Thrift's default field numbering. Implicit IDs count down from `-1` in each field list. Explicit positive IDs leave that sequence intact, and explicit nonpositive IDs receive a warning.

The `apache` profile accepts decimal and `0x` hexadecimal integers. The `thriftgo` profile interprets leading zeros as octal in constants and enum values and accepts explicit `0o` octal there. Thriftgo field IDs are decimal.

To add the real compiler as a second validation layer, set `moonbitThrift.compiler.path` and optionally `arguments`, `cwd`, and `timeout`. The arguments and working directory support `${file}` and `${workspaceFolder}` placeholders. The compiler runs after save, or explicitly through **Thrift: Run Configured Compiler** and **Thrift: Validate Workspace with Configured Compiler**. Diagnostics refer to saved content. Changes to the compiler input or diagnostic target clear stale results, including watched edits made outside VS Code. The workspace command reports the number of files compiled, the number of files with diagnostics, and the number of distinct diagnostics. For command failures without a source location, see **MoonBit Thrift Compiler** in the Output panel. `compiler.outputFormat` accepts conventional text, native Apache Thrift messages, or common JSON diagnostic objects. Use `compiler.outputPattern` to parse custom text through named `file`, `line`, `column`, `severity`, and `message` groups.

Changing workspace folders or settings cancels an active workspace compiler run. When a compiler reports the real path of a symlinked file, diagnostics go to open editor views whose contents match the saved file. Structured JSON diagnostics can supply a zero-based `range` and LSP severity values.

## Workspace Symbols

Use **Go to Symbol in Workspace** to find Thrift declarations, fields, enum members, RPC methods, parameters, and `throws` entries, even in files you have not opened. Child symbols display their containing declaration hierarchy. Queries such as `State.READY` and `Api.run` restrict the search to that owner and member; nested parameters also accept `Api.run.input`. The search includes all workspace folders, symlinked directories, and open Thrift buffers. Real paths are deduplicated so symlink cycles terminate. Open buffers take precedence over disk content, and new searches pick up file additions, edits, and deletions.

## Find References and Rename

With VS Code's occurrence highlighting enabled, placing the cursor on a type, service, constant, enum member, or record field highlights that symbol in the current file. In `types.State.READY`, `types` highlights its include path and other uses of the prefix, while `State` and `READY` highlight separately. The extension does not highlight unrelated symbols that happen to have the same name. Workspace reference searches use indexed include, type, service, value, and field candidates, then resolve every candidate before returning it; rename deliberately retains a full safety scan.

Use **Find All References** on an `include` path or the include prefix in a qualified name to list direct includes of the same resolved file in workspace files and open buffers. Paths that resolve to different files are not grouped together, even when the filenames match. This search is read-only; **Rename Symbol** on the include prefix does not rename the referenced declaration.

Use **Find All References** or **Rename Symbol** on types, services, constants, enum members, and record fields. With VS Code's default navigation settings, Command-clicking a top-level declaration, record field, or enum member opens its references because its definition is the declaration itself. This includes bound bare enum members and typed field keys in record literals and structured annotations. The extension checks workspace files and open Thrift buffers, resolving each reference before using it. Equivalent symlink paths share unsaved content and rename edits when their relative includes resolve the same way. Renaming an enum also updates its qualifier in references such as `types.State.READY`, without changing the member name. Renaming does not change include prefixes, comments, strings, or references to same-named declarations in other files. An enum rename is rejected if a newly qualified member would take precedence over an existing reference to an imported value. Field renames accept contextual field names such as `namespace` and `required`. If the new name requires quotes in a record literal, the rename adds them to bare keys while leaving structured annotation assignments unquoted.

## Rename or Move a Thrift File

When you rename or move `.thrift` files or directories containing them within the workspace using VS Code, the extension updates incoming `include` paths and checks relative includes inside moved files. For a batch, it resolves includes against the final layout of all moves. Qualified prefixes only change when a filename changes. When the number of prefix segments stays the same, the extension rewrites those segments without removing spaces or comments between them.

File moves can also update includes through symlinks when the new path preserves relative include resolution. If a conflicting destination or include would make the edits unsafe, the extension warns and returns no edits for the batch. It does not block the file operation itself. Changes made outside VS Code are not handled.

## Code Folding

Fold multiline declarations, RPC parameters, `throws` lists, generic type arguments, annotations, constant containers, block comments, and consecutive standalone `//` or `#` comments using the editor gutter. Delimiters inside strings or comments do not create fold regions. In line-only folding, code and enclosing delimiters that share the closing line stay visible.

## Expand Selection

Use VS Code's **Expand Selection** to select an identifier or basic type, its qualified reference, generic type or field, and the containing declaration. Nested value literals and syntax blocks form additional selection levels. For example, selecting `READY` expands through `State.READY`, `types.State.READY`, the surrounding container, and the constant declaration. Nested generic types also expand from `i32` through `map<string, i32>` and `list<map<string, i32>>` before selecting the field. Spaces and comments within those ranges are preserved.

## Formatting

Use **Format Document** to normalize indentation, spacing, and declaration and member line breaks, including interaction methods. **Format Selection** formats complete declarations or members wholly inside the selection without changing other text. The formatter respects VS Code’s tabs or spaces setting, preserves comments, string literals, and existing commas and semicolons, and leaves documents with syntax errors unchanged. Set `moonbitThrift.formatting.wrapParameters`, `wrapCollections`, and `wrapAnnotations` to `preserve`, `whenLong`, or `always`. With `whenLong`, `maxLineLength` checks the whole formatted line, including indentation and text after a group. Collection wrapping covers generic type arguments, collection and record values, and structured annotation bodies.

Use **Thrift: Organize Includes** or the standard `source.organizeImports` code action to sort consecutive groups of plain `include` lines and remove duplicate or resolved unused includes. Set `moonbitThrift.organizeIncludes.onSave` to `true` to apply the same edits before saving. Organizing preserves commented and ambiguous includes. It waits for a successful parse before editing includes.

## Quick Fixes

On an unresolved type or service, open **Quick Fix** to create the declaration or add an include for a matching workspace declaration. A missing include path can be replaced with any same-named Thrift file in the workspace; an unambiguous replacement is preferred. Misspelled local or already imported type, service, and value names offer a replacement only when there is one sufficiently close candidate. Unknown record fields use the same conservative rule. The extension qualifies an unqualified reference when needed and can reuse an existing include. It does not offer a new include when its prefix overlaps an existing one. Both quick fixes and auto-imports preserve detached file headers, existing include comments, and declaration documentation. Unresolved constants also offer include or qualification fixes. An exact qualified enum reference such as `states.State.READY` can add its missing include. Value fixes do not create placeholder declarations. In `throws`, it can use an exception or an alias to one, and creates an `exception` instead of a `struct` if you choose to create the missing type.

When the expected enum type is known, a misspelled bare member can be corrected to a member of that enum. In fbthrift mode, quick fixes also qualify bare enum members and add the defining file's include when needed and safe.

## Contributing

See [CONTRIBUTING.md](CONTRIBUTING.md) for local setup, testing, packaging, and architecture details.

## License

MIT
