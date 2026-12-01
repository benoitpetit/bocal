# Bocal 0.2 generated schemas

Every `*.json` file in this directory is generated from `@bocal/protocol` by
`pnpm schemas:generate`. `pnpm schemas:check` verifies them byte for byte and
fails on a missing, stale or extra file. Do not edit them by hand.

The documents use JSON Schema Draft 2020-12 plus a small set of Bocal-specific
keywords. A generic JSON Schema validator ignores those keywords, so a payload
that validates with a standard validator can still be refused by Bocal. Use the
reference validator exported by `@bocal/protocol` (`validateInput`,
`validateOutput`, `parseGspV02MessageBytes`).

| Keyword | Meaning |
| --- | --- |
| `x-bocal-max-utf8-bytes` | UTF-8 byte limit (not character count) on a string or on the aggregate keys and values of an object. |
| `x-bocal-max-properties` | Maximum number of object properties. |
| `x-bocal-max-detail-string-bytes` | Byte limit for each string detail value. |
| `x-bocal-env-policy` | Rejects malformed environment names and names reserved by the operator. |
| `x-bocal-guest-path` | Requires a canonical absolute path under `/workspace`; `"directory"` also accepts the workspace root. |
| `x-bocal-base64-canonical` | Requires canonical padded RFC 4648 base64. |
| `x-bocal-max-decoded-bytes` | Decoded byte limit for a canonical base64 string. |
| `x-bocal-frame-max-payload-bytes` | GSP frame payload bound (documentation of the uint32 length prefix). |
| `x-bocal-frame-length-prefix` | Wire framing format (`uint32-big-endian`). |

Errors from `validateInput` carry a stable `ErrorCode` (`PATH_DENIED` for path
violations, `QUOTA_EXCEEDED` for byte or property limits, `INVALID_ARGUMENT`
otherwise). `validateOutput` reports `INTERNAL`, and `parseGspV02MessageBytes`
reports `RUNTIME_LOST` for a message that fails these constraints.
