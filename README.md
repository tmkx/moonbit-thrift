# MoonBit Thrift

A VS Code extension for Thrift, with its core language logic written in MoonBit. The current version provides syntax highlighting, live syntax diagnostics, a document outline, and common code snippets.

## Features

- Parses `include`, `cpp_include`, `namespace`, `typedef`, `const`, `enum`, `struct`, `union`, `exception`, and `service` declarations.
- Supports primitive types, nested containers, field defaults, method parameters, `throws`, `extends`, `oneway`, and traditional annotations.
- Handles all three comment styles, single- and double-quoted strings, floating-point numbers, hexadecimal integers, and legacy `cpp_type` / XSD syntax.
- Recovers from incomplete code to preserve subsequent fields and declarations in the outline where possible.
- Uses UTF-16 source ranges, with support for Chinese text, emoji, BOM, and CRLF.
- Displays declarations, fields, enum members, methods, parameters, and exception parameters in the outline.

This is the initial version of the language support. Includes and qualified type names are currently parsed without resolving symbols across files. Type checking, go to definition, intelligent completion, formatting, find references, and rename are planned for future versions. Traditional parenthesized annotations are supported; structured `@Annotation` syntax is planned as part of future dialect support.

## Installation

Install MoonBit Thrift in VS Code and open a `.thrift` file to enable syntax highlighting, diagnostics, snippets, and the document outline. If you have a VSIX package, use **Extensions: Install from VSIX...** in the Command Palette to install it.

The extension bundles the MoonBit core compiled to JavaScript. Users do not need to install MoonBit or a separate Node.js runtime.

## Roadmap

The next priorities are cross-file symbol resolution, go to definition, hover information, and type completion. Formatting, find references, and rename are also planned.

## Contributing

See [CONTRIBUTING.md](CONTRIBUTING.md) for local setup, testing, packaging, and architecture details.

## License

MIT
