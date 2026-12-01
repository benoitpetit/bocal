# Bocal CLI npm package notices

The `bocal` npm package contains Bocal's CLI and the four internal Bocal runtime
modules as bundled npm dependencies. Bocal-authored code is MIT-licensed; the
package includes the repository `LICENSE` file. This notice identifies the
external runtime packages resolved by the pinned production dependency graph.
Each dependency retains its own package metadata and license files.

| Package | Version | Declared license | Source |
| --- | --- | --- | --- |
| `@modelcontextprotocol/core` | `2.4.0` | Apache-2.0 | <https://github.com/modelcontextprotocol/typescript-sdk> |
| `@modelcontextprotocol/server` | `2.4.0` | Apache-2.0 | <https://github.com/modelcontextprotocol/typescript-sdk> |
| `ajv` | `8.20.0` | MIT | <https://github.com/ajv-validator/ajv> |
| `fast-deep-equal` | `3.1.3` | MIT | <https://github.com/epoberezkin/fast-deep-equal> |
| `fast-uri` | `3.1.9` | BSD-3-Clause | <https://github.com/fastify/fast-uri> |
| `json-schema-traverse` | `1.0.0` | MIT | <https://github.com/epoberezkin/json-schema-traverse> |
| `require-from-string` | `2.0.2` | MIT | <https://github.com/floatdrop/require-from-string> |
| `unkernel` | `0.2.0-261128-df6d726` | MIT AND GPL-2.0-only | <https://github.com/pithings/unkernel/tree/df6d726178d9f37b141a8f3af5f355cc36590f67> |
| `zod` | `4.6.7` | MIT | <https://github.com/colinhacks/zod> |

`unkernel` is pinned as an npm runtime dependency and is also bundled into the
published `bocal` tarball by `scripts/package-npm-cli.mjs` (`bundleDependencies`).
The bundled copy includes its `LICENSE`, `LICENSE-MIT` and `THIRD-PARTY.md`.
Bocal's separate guest
image release has additional Alpine, Go-module, source-bundle and notice
requirements documented in the [image inventory](https://github.com/benoitpetit/bocal/blob/main/docs/licenses/unkernel/THIRD-PARTY.md).
These package inventories record declared metadata and notices; they are not a
legal opinion.
