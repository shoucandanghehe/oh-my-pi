# tree-sitter-python (vendored)

Vendored [tree-sitter-python](https://github.com/tree-sitter/tree-sitter-python)
0.25.0 from crates.io (commit `293fdc02038ee2bf0e2e206711b69c90ac0d413f`).
MIT licensed; see `LICENSE`.

`grammar.js` includes the grammar change from upstream
[PR #366](https://github.com/tree-sitter/tree-sitter-python/pull/366) for
PEP 696 type parameter defaults in classes, functions and type aliases.
Remove this patch once the released grammar supports these declarations.

Regenerate `src/grammar.json`, `src/node-types.json` and `src/parser.c` here
with the same CLI version as the published parser:

```sh
bunx tree-sitter-cli@0.25.9 generate --js-runtime bun
```

`Cargo.toml` uses the workspace's tree-sitter version for tests and disables
publishing. `BUILD.bazel` and `rustfmt.toml` follow the vendored Go grammar.
