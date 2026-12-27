---
'@contextvm/sdk': patch
---

Keep property and definition names like `title` when computing the CEP-15 schema hash. Before, a parameter called `title` was dropped, so tools with a different `title` type got the same `schemaHash`. The hash of such tools changes with this fix. Servers that set `schemaHash` by hand should compute it again.
